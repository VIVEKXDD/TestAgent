import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { resolveProvider, type ProviderMode } from '../llm/providerFactory.js';
import type { ApprovalRequest } from '../tools/types.js';
import { getWebviewHtml } from './webviewHtml.js';

const GEMINI_SECRET_KEY = 'multiAgentCoder.geminiApiKey';
const OPENAI_SECRET_KEY = 'multiAgentCoder.openAiApiKey';

export class SidebarProvider implements vscode.WebviewViewProvider {
  public static readonly viewId = 'multiAgentCoder.sidebar';

  private view?: vscode.WebviewView;
  private orchestrator?: CodingOrchestrator;
  private orchestratorKey?: string;
  private activeAbort?: AbortController;
  private pendingApprovals = new Map<string, (approved: boolean) => void>();

  constructor(private readonly context: vscode.ExtensionContext) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.context.extensionUri],
    };

    const nonce = crypto.randomBytes(16).toString('hex');
    webviewView.webview.html = getWebviewHtml(nonce, webviewView.webview.cspSource);

    webviewView.webview.onDidReceiveMessage(async (msg: Record<string, unknown>) => {
      switch (msg.type) {
        case 'ready':
        case 'refreshState':
          await this.postState();
          break;
        case 'setApiKey':
          await vscode.commands.executeCommand('multiAgentCoder.setApiKey');
          await this.postState();
          break;
        case 'changeProvider': {
          const mode = String(msg.provider ?? 'auto') as ProviderMode;
          await vscode.workspace
            .getConfiguration('multiAgentCoder')
            .update('provider', mode, vscode.ConfigurationTarget.Global);
          this.orchestrator = undefined;
          this.orchestratorKey = undefined;
          await this.postState();
          break;
        }
        case 'newChat':
          this.activeAbort?.abort();
          this.orchestrator?.resetHistory();
          break;
        case 'stopRun':
          this.activeAbort?.abort();
          break;
        case 'approvalDecision': {
          const id = String(msg.id ?? '');
          const resolver = this.pendingApprovals.get(id);
          if (resolver) {
            this.pendingApprovals.delete(id);
            resolver(Boolean(msg.approved));
          }
          break;
        }
        case 'sendPrompt':
          await this.handleUserPrompt(String(msg.text ?? ''));
          break;
      }
    });
  }

  async refreshState(): Promise<void> {
    await this.postState();
  }

  async triggerPrompt(prompt: string): Promise<void> {
    await vscode.commands.executeCommand('multiAgentCoder.sidebar.focus');
    await this.handleUserPrompt(prompt);
  }

  private getConfig() {
    const cfg = vscode.workspace.getConfiguration('multiAgentCoder');
    const rawProvider = cfg.get<string>('provider', 'auto');
    const provider: ProviderMode =
      rawProvider === 'gemini' || rawProvider === 'ollama' || rawProvider === 'openai_compatible'
        ? rawProvider
        : 'auto';

    return {
      provider,
      model: cfg.get<string>('model') || 'gemini-3.5-flash-lite',
      subagentModel: cfg.get<string>('subagentModel') || 'gemini-3.5-flash-lite',
      localBaseUrl: cfg.get<string>('localBaseUrl') || 'http://localhost:11434/v1',
      localModel: cfg.get<string>('localModel') || 'qwen2.5-coder:7b',
      openAiBaseUrl: cfg.get<string>('openAiBaseUrl') || 'https://api.openai.com/v1',
      openAiModel: cfg.get<string>('openAiModel') || 'gpt-4o-mini',
      maxParallelSubagents: cfg.get<number>('maxParallelSubagents', 4),
      autoApproveTests: cfg.get<boolean>('autoApproveTests', false),
    };
  }

  private async getKeys(): Promise<{ geminiApiKey?: string; openAiApiKey?: string }> {
    const [geminiStored, openAiStored] = await Promise.all([
      this.context.secrets.get(GEMINI_SECRET_KEY),
      this.context.secrets.get(OPENAI_SECRET_KEY),
    ]);
    return {
      geminiApiKey: geminiStored?.trim() || process.env.GEMINI_API_KEY?.trim() || undefined,
      openAiApiKey: openAiStored?.trim() || process.env.OPENAI_API_KEY?.trim() || undefined,
    };
  }

  private async resolveActiveProvider() {
    const cfg = this.getConfig();
    const keys = await this.getKeys();
    const resolved = await resolveProvider({
      provider: cfg.provider,
      geminiApiKey: keys.geminiApiKey,
      geminiModel: cfg.model,
      geminiSubagentModel: cfg.subagentModel,
      openAiApiKey: keys.openAiApiKey,
      openAiBaseUrl: cfg.openAiBaseUrl,
      openAiModel: cfg.openAiModel,
      localBaseUrl: cfg.localBaseUrl,
      localModel: cfg.localModel,
    });
    return { cfg, resolved };
  }

  private async postState(): Promise<void> {
    if (!this.view) {
      return;
    }
    const { cfg, resolved } = await this.resolveActiveProvider();
    await this.view.webview.postMessage({
      type: 'state',
      provider: cfg.provider,
      ready: resolved.ready,
      statusLabel: resolved.ready
        ? `${resolved.providerLabel}: ${resolved.model}`
        : resolved.statusLabel,
    });
  }

  private async requestApproval(req: ApprovalRequest): Promise<boolean> {
    const { autoApproveTests } = this.getConfig();
    if (req.toolName === 'run_tests' && autoApproveTests) {
      return true;
    }
    if (!this.view) {
      return false;
    }

    await this.view.webview.postMessage({
      type: 'approval_request',
      request: req,
    });

    return new Promise<boolean>((resolve) => {
      this.pendingApprovals.set(req.id, resolve);
    });
  }

  private async handleUserPrompt(prompt: string): Promise<void> {
    const clean = prompt.trim();
    if (!clean) {
      return;
    }

    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Open a project folder in VS Code first so TestAgent has a workspace.',
      });
      return;
    }

    const { cfg, resolved } = await this.resolveActiveProvider();
    if (!resolved.ready) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: resolved.errorMessage,
      });
      return;
    }

    const cacheKey = `${folder.uri.fsPath}|${resolved.cacheKey}|${cfg.maxParallelSubagents}`;
    if (!this.orchestrator || this.orchestratorKey !== cacheKey) {
      this.orchestrator = new CodingOrchestrator({
        modelClient: resolved.client,
        model: resolved.model,
        subagentModel: resolved.subagentModel,
        rootDir: folder.uri.fsPath,
        maxParallelSubagents: cfg.maxParallelSubagents,
      });
      this.orchestratorKey = cacheKey;
    }

    this.activeAbort?.abort();
    const controller = new AbortController();
    this.activeAbort = controller;

    try {
      await this.orchestrator.handleMessage({
        userPrompt: clean,
        signal: controller.signal,
        requestApproval: (req) => this.requestApproval(req),
        onEvent: (event) => {
          void this.view?.webview.postMessage(event);
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      await this.view?.webview.postMessage({
        type: 'error',
        message,
      });
    } finally {
      if (this.activeAbort === controller) {
        this.activeAbort = undefined;
      }
    }
  }
}

export async function promptAndSaveApiKey(context: vscode.ExtensionContext): Promise<boolean> {
  const providerChoice = await vscode.window.showQuickPick(
    [
      { label: 'Google Gemini API Key', id: 'gemini' as const },
      { label: 'OpenAI-Compatible API Key (OpenAI / Groq / OpenRouter)', id: 'openai' as const },
    ],
    {
      title: 'Choose which API key to set (stored in VS Code SecretStorage)',
      ignoreFocusOut: true,
    }
  );
  if (!providerChoice) {
    return false;
  }

  const secretKey = providerChoice.id === 'gemini' ? GEMINI_SECRET_KEY : OPENAI_SECRET_KEY;
  const input = await vscode.window.showInputBox({
    title: `Set ${providerChoice.label}`,
    prompt: 'Paste your API key (leave empty and press Enter to clear the stored key).',
    password: true,
    ignoreFocusOut: true,
  });
  if (input === undefined) {
    return false;
  }
  if (!input.trim()) {
    await context.secrets.delete(secretKey);
    vscode.window.showInformationMessage(`Cleared stored ${providerChoice.label}.`);
    return true;
  }
  await context.secrets.store(secretKey, input.trim());
  vscode.window.showInformationMessage(`${providerChoice.label} saved securely.`);
  return true;
}

export async function selectProviderCommand(): Promise<boolean> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: 'Auto (BYOK -> Local Fallback)',
        description: 'Uses your Gemini/OpenAI key if set, otherwise falls back to local Ollama',
        mode: 'auto' as ProviderMode,
      },
      {
        label: 'Google Gemini (BYOK)',
        description: 'Requires your Gemini API key',
        mode: 'gemini' as ProviderMode,
      },
      {
        label: 'Local Open-Source Model (Ollama)',
        description: 'Runs offline via http://localhost:11434/v1 — no API key needed',
        mode: 'ollama' as ProviderMode,
      },
      {
        label: 'OpenAI-Compatible (BYOK / LM Studio / Groq / OpenRouter)',
        description: 'Configurable endpoint & model in multiAgentCoder.openAi*',
        mode: 'openai_compatible' as ProviderMode,
      },
    ],
    {
      title: 'Select AI Provider for TestAgent',
      ignoreFocusOut: true,
    }
  );
  if (!picked) {
    return false;
  }
  await vscode.workspace
    .getConfiguration('multiAgentCoder')
    .update('provider', picked.mode, vscode.ConfigurationTarget.Global);
  vscode.window.showInformationMessage(`TestAgent provider set to: ${picked.label}`);
  return true;
}
