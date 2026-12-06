import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { GeminiModelClient } from '../gemini/client.js';
import type { ApprovalRequest } from '../tools/types.js';
import { getWebviewHtml } from './webviewHtml.js';

const SECRET_KEY = 'multiAgentCoder.geminiApiKey';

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
    return {
      model: cfg.get<string>('model') || 'gemini-3.5-flash-lite',
      subagentModel: cfg.get<string>('subagentModel') || 'gemini-3.5-flash-lite',
      maxParallelSubagents: cfg.get<number>('maxParallelSubagents', 4),
      autoApproveWrites: cfg.get<boolean>('autoApproveWrites', false),
      autoApproveTests: cfg.get<boolean>('autoApproveTests', false),
    };
  }

  private async getApiKey(): Promise<string | undefined> {
    const stored = await this.context.secrets.get(SECRET_KEY);
    return stored?.trim() || process.env.GEMINI_API_KEY?.trim() || undefined;
  }

  private async postState(): Promise<void> {
    if (!this.view) {
      return;
    }
    const apiKey = await this.getApiKey();
    const { model } = this.getConfig();
    await this.view.webview.postMessage({
      type: 'state',
      hasApiKey: Boolean(apiKey),
      model,
    });
  }

  private async requestApproval(req: ApprovalRequest): Promise<boolean> {
    const { autoApproveWrites, autoApproveTests } = this.getConfig();
    if (req.risk === 'write' && autoApproveWrites) {
      return true;
    }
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
        message: 'Open a project folder in VS Code first so the coding agent has a workspace.',
      });
      return;
    }

    const apiKey = await this.getApiKey();
    if (!apiKey) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Missing Gemini API key. Click "API Key" in the top bar or run "Coding Agents: Set Gemini API Key".',
      });
      return;
    }

    const cfg = this.getConfig();
    const cacheKey = `${folder.uri.fsPath}|${apiKey}|${cfg.model}|${cfg.subagentModel}|${cfg.maxParallelSubagents}`;
    if (!this.orchestrator || this.orchestratorKey !== cacheKey) {
      const client = new GeminiModelClient(apiKey);
      this.orchestrator = new CodingOrchestrator({
        modelClient: client,
        model: cfg.model,
        subagentModel: cfg.subagentModel,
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
  const input = await vscode.window.showInputBox({
    title: 'Set Gemini API Key',
    prompt: 'Enter your Google Gemini API key (stored securely in VS Code SecretStorage).',
    password: true,
    ignoreFocusOut: true,
  });
  if (input === undefined) {
    return false;
  }
  if (!input.trim()) {
    await context.secrets.delete(SECRET_KEY);
    vscode.window.showInformationMessage('Cleared stored Gemini API key.');
    return true;
  }
  await context.secrets.store(SECRET_KEY, input.trim());
  vscode.window.showInformationMessage('Gemini API key saved securely.');
  return true;
}
