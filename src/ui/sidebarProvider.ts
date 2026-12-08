import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { resolveProvider, type ProviderMode } from '../llm/providerFactory.js';
import { auditWorkspaceForAiSlop, type AuditReport } from '../tools/aiAuditTools.js';
import { detectTestCommand } from '../tools/commandTools.js';
import { computeDiffCoverage } from '../tools/diffCoverage.js';
import { detectFlakyTests } from '../tools/flakyTestDetector.js';
import { runDiffScopedMutationTest } from '../tools/mutationTesting.js';
import { runGit } from '../tools/gitTools.js';
import { toSarifReport } from '../tools/sarifExport.js';
import type { ApprovalRequest } from '../tools/types.js';
import { resolveWorkspaceFilePath } from './fileLocationResolver.js';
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
  private lastAuditReport?: AuditReport;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly diagnostics: vscode.DiagnosticCollection
  ) {}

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
        case 'runLocalScan':
          await this.handleDeterministicLocalScan('full');
          break;
        case 'auditLastChanges':
          await this.auditLastAgentChanges();
          break;
        case 'copyText':
          await vscode.env.clipboard.writeText(String(msg.text ?? ''));
          break;
        case 'openFileLocation':
          await this.openFileLocation(
            String(msg.file ?? ''),
            Number(msg.line ?? 0),
            Number(msg.endLine ?? 0)
          );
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
      disabledRules: cfg.get<string[]>('disabledRules', []),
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

  private async openFileLocation(rawFile: string, line = 0, endLine = 0): Promise<void> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0 || !rawFile.trim()) {
      return;
    }
    const workspaceRoots = folders.map((f) => f.uri.fsPath);
    try {
      const outcome = await resolveWorkspaceFilePath(workspaceRoots, rawFile, {
        findFilesFallback: async (globPattern) => {
          const uris = await vscode.workspace.findFiles(
            globPattern,
            '**/{node_modules,.git,dist,out,out-test,.next,coverage,.venv,venv,__pycache__,target}/**',
            40
          );
          return uris.map((u) => u.fsPath);
        },
      });

      let targetAbsPath: string | undefined;
      if (outcome.status === 'resolved') {
        targetAbsPath = outcome.match.absPath;
      } else if (outcome.status === 'ambiguous') {
        const picked = await vscode.window.showQuickPick(
          outcome.candidates.map((c) => ({
            label: c.relPath,
            description: path.basename(c.rootDir),
            absPath: c.absPath,
          })),
          {
            title: `Multiple files match "${rawFile}". Select the file to open:`,
            ignoreFocusOut: true,
          }
        );
        targetAbsPath = picked?.absPath;
        if (!targetAbsPath) {
          return;
        }
      } else {
        vscode.window.showWarningMessage(outcome.reason);
        return;
      }

      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetAbsPath));
      const editor = await vscode.window.showTextDocument(doc, { preview: false });

      if (line > 0 && doc.lineCount > 0) {
        const startIdx = Math.min(Math.max(0, line - 1), doc.lineCount - 1);
        const endIdx =
          endLine >= line ? Math.min(endLine - 1, doc.lineCount - 1) : startIdx;
        const range = new vscode.Range(startIdx, 0, endIdx, doc.lineAt(endIdx).text.length);
        editor.selection = new vscode.Selection(range.start, range.end);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenter);

        const highlight = vscode.window.createTextEditorDecorationType({
          backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
          overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.findMatchForeground'),
          overviewRulerLane: vscode.OverviewRulerLane.Center,
          isWholeLine: true,
        });
        editor.setDecorations(highlight, [range]);
        setTimeout(() => highlight.dispose(), 3000);
      }
    } catch (err: unknown) {
      vscode.window.showWarningMessage(
        `Could not open "${rawFile}": ${err instanceof Error ? err.message : String(err)}`
      );
    }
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

  private publishDiagnostics(rootDir: string, report: AuditReport): void {
    this.diagnostics.clear();
    const grouped = new Map<string, vscode.Diagnostic[]>();

    for (const f of report.findings) {
      if (f.file.startsWith('(')) {
        continue;
      }
      const absPath = path.resolve(rootDir, f.file);
      const lineIdx = Math.max(0, (f.line ?? 1) - 1);
      const range = new vscode.Range(lineIdx, 0, lineIdx, 120);
      const severity =
        f.severity === 'high'
          ? vscode.DiagnosticSeverity.Error
          : f.severity === 'medium'
            ? vscode.DiagnosticSeverity.Warning
            : vscode.DiagnosticSeverity.Information;
      const diag = new vscode.Diagnostic(range, `[${f.category}] ${f.message}`, severity);
      diag.source = 'TestAgent';

      const list = grouped.get(absPath) ?? [];
      list.push(diag);
      grouped.set(absPath, list);
    }

    for (const [absPath, diags] of grouped.entries()) {
      this.diagnostics.set(vscode.Uri.file(absPath), diags);
    }
  }

  async auditLastAgentChanges(): Promise<void> {
    await vscode.commands.executeCommand('multiAgentCoder.sidebar.focus');
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Open a project folder in VS Code first so TestAgent has a workspace.',
      });
      return;
    }

    const status = await runGit(['status', '--porcelain=v1'], folder.uri.fsPath);
    const hasUncommitted = status.ok && status.stdout.trim().length > 0;
    const diffBase = hasUncommitted ? undefined : 'HEAD~1';
    await this.handleDeterministicLocalScan('diff', diffBase);
  }

  async runDiffCoverageCheck(): Promise<void> {
    await vscode.commands.executeCommand('multiAgentCoder.sidebar.focus');
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Open a project folder in VS Code first so TestAgent has a workspace.',
      });
      return;
    }

    await this.view?.webview.postMessage({ type: 'status', message: 'Checking changed-code coverage...' });
    try {
      let report = await computeDiffCoverage(folder.uri.fsPath);
      if (!report.coverageAvailable && report.suggestedCoverageCommand) {
        report = await computeDiffCoverage(folder.uri.fsPath, {
          runCoverage: true,
          ctx: {
            rootDir: folder.uri.fsPath,
            agentId: 'coverage',
            requestApproval: (req) => this.requestApproval(req),
          },
        });
      }

      const lines: string[] = [`### Changed-Code Coverage Report (base: \`${report.diffBase}\`)`, ''];
      if (!report.coverageAvailable) {
        lines.push(report.note || 'No coverage report available.');
      } else {
        lines.push(`- **Coverage Source:** \`${report.coverageSource}\``);
        lines.push(
          `- **Changed-Line Coverage:** ${
            report.diffCoveragePercent !== null
              ? `\`${report.diffCoveragePercent}%\` (${report.coveredChangedLines}/${report.totalChangedLines} changed lines covered)`
              : 'No tracked changed source lines'
          }`
        );
        if (report.overallCoveragePercent !== null) {
          const deltaStr =
            report.coverageDeltaPercent !== undefined && report.coverageDeltaPercent !== null
              ? ` (${report.coverageDeltaPercent >= 0 ? '+' : ''}${report.coverageDeltaPercent}% vs ${report.diffBase})`
              : '';
          lines.push(`- **Overall Coverage:** \`${report.overallCoveragePercent}%\`${deltaStr}`);
        }
        if (report.files.length > 0) {
          lines.push('', '#### Uncovered Changed Code');
          for (const f of report.files) {
            const firstLine = f.uncoveredLines[0] ?? 1;
            const loc = f.uncoveredLines.length > 0 ? `${f.file}:${firstLine}` : f.file;
            const fnPart =
              f.uncoveredFunctions.length > 0
                ? `; uncovered functions: ${f.uncoveredFunctions.map((fn) => `\`${fn.name}\``).join(', ')}`
                : '';
            const brPart =
              f.uncoveredBranchLines.length > 0
                ? `; uncovered branch lines: ${f.uncoveredBranchLines.slice(0, 6).join(', ')}`
                : '';
            lines.push(
              `- \`${loc}\` — **${f.coveragePercent}%** (${f.changedLinesCovered}/${f.changedLinesTotal} lines)${
                f.uncoveredLines.length > 0 ? ` — uncovered lines: ${f.uncoveredLines.slice(0, 12).join(', ')}` : ''
              }${fnPart}${brPart}`
            );
          }
        }
      }

      await this.view?.webview.postMessage({
        type: 'assistant_message',
        text: lines.join('\n'),
      });
    } catch (err: unknown) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async runFlakyTestCheck(): Promise<void> {
    await vscode.commands.executeCommand('multiAgentCoder.sidebar.focus');
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Open a project folder in VS Code first so TestAgent has a workspace.',
      });
      return;
    }

    await this.view?.webview.postMessage({ type: 'status', message: 'Running flaky test check...' });
    try {
      const report = await detectFlakyTests({
        rootDir: folder.uri.fsPath,
        runs: 3,
        ctx: {
          rootDir: folder.uri.fsPath,
          agentId: 'flaky-check',
          requestApproval: (req) => this.requestApproval(req),
          onEvent: (event) => {
            void this.view?.webview.postMessage(event);
          },
        },
      });

      if ('error' in report) {
        await this.view?.webview.postMessage({ type: 'error', message: report.error });
        return;
      }

      const lines: string[] = [
        `### Flaky Test Report (\`${report.command}\` — ${report.runsExecuted} runs)`,
        '',
        `- **Pass / Fail:** ${report.passCount} passed, ${report.failCount} failed (${report.overallFailureRatePercent}% failure rate)`,
        `- **Status:** ${report.isFlaky ? '**FLAKY BEHAVIOR DETECTED**' : 'Consistent across runs'}`,
      ];
      if (report.flakyTests.length > 0) {
        lines.push('', '#### Inconsistent Tests');
        for (const ft of report.flakyTests) {
          lines.push(`- \`${ft.name}\`: failed ${ft.failures}/${ft.totalRuns} runs (${ft.failureRatePercent}%)`);
        }
      }
      if (report.smells.length > 0) {
        lines.push('', '#### Timing & Non-Determinism Smells');
        for (const s of report.smells.slice(0, 20)) {
          lines.push(`- \`${s.file}:${s.line}\` [${s.kind}]: ${s.message}`);
        }
      }

      await this.view?.webview.postMessage({
        type: 'assistant_message',
        text: lines.join('\n'),
      });
    } catch (err: unknown) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async runMutationTestCheck(): Promise<void> {
    await vscode.commands.executeCommand('multiAgentCoder.sidebar.focus');
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Open a project folder in VS Code first so TestAgent has a workspace.',
      });
      return;
    }

    await this.view?.webview.postMessage({ type: 'status', message: 'Running diff-scoped mutation test...' });
    try {
      const report = await runDiffScopedMutationTest({
        rootDir: folder.uri.fsPath,
        ctx: {
          rootDir: folder.uri.fsPath,
          agentId: 'mutation',
          requestApproval: (req) => this.requestApproval(req),
        },
      });

      if ('error' in report) {
        await this.view?.webview.postMessage({ type: 'error', message: report.error });
        return;
      }

      const lines: string[] = [
        `### Diff-Scoped Mutation Test Report (\`${report.tool}\`)`,
        '',
        `- **Target Files:** ${report.targetFiles.length > 0 ? report.targetFiles.map((f) => `\`${f}\``).join(', ') : 'None'}`,
      ];
      if (!report.installed) {
        lines.push(`- **Status:** ${report.note || 'Mutation engine not installed.'}`);
      } else if (report.mutationScorePercent !== null) {
        lines.push(`- **Mutation Score:** \`${report.mutationScorePercent}%\``);
        lines.push(
          `- **Mutants:** ${report.killedCount} killed, ${report.survivedCount} survived, ${report.noCoverageCount} uncovered, ${report.timeoutCount} timed out`
        );
        if (report.survivedMutants.length > 0) {
          lines.push('', '#### Survived / Uncovered Mutants');
          for (const m of report.survivedMutants.slice(0, 30)) {
            lines.push(
              `- \`${m.file}:${m.line}\` **[${m.status}]** \`${m.mutatorName}\`${m.replacement ? ` (replacement: \`${m.replacement}\`)` : ''}`
            );
          }
        }
      } else if (report.note) {
        lines.push(`- **Note:** ${report.note}`);
      }

      await this.view?.webview.postMessage({
        type: 'assistant_message',
        text: lines.join('\n'),
      });
    } catch (err: unknown) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async exportLastAuditAsSarif(): Promise<void> {
    if (!this.lastAuditReport) {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        vscode.window.showWarningMessage('Open a workspace folder first to export a SARIF report.');
        return;
      }
      const cfg = this.getConfig();
      this.lastAuditReport = await auditWorkspaceForAiSlop(folder.uri.fsPath, {
        disabledRules: cfg.disabledRules,
      });
    }

    const folderUri = vscode.workspace.workspaceFolders?.[0]?.uri;
    const targetUri = await vscode.window.showSaveDialog({
      defaultUri: folderUri ? vscode.Uri.joinPath(folderUri, 'testagent-report.sarif.json') : undefined,
      filters: { 'SARIF JSON': ['sarif.json', 'json'] },
      title: 'Export TestAgent Audit as SARIF 2.1.0',
    });
    if (!targetUri) {
      return;
    }

    const sarif = toSarifReport(this.lastAuditReport);
    await fs.writeFile(targetUri.fsPath, JSON.stringify(sarif, null, 2), 'utf8');
    vscode.window.showInformationMessage(`Saved SARIF report to ${targetUri.fsPath}`);
  }

  private async handleDeterministicLocalScan(
    scope: 'auto' | 'diff' | 'full' = 'auto',
    diffBase?: string
  ): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: 'Open a project folder in VS Code first so TestAgent has a workspace.',
      });
      return;
    }

    await this.view?.webview.postMessage({ type: 'status', message: 'Running instant local audit (no AI)...' });
    try {
      const cfg = this.getConfig();
      const [runner, audit] = await Promise.all([
        detectTestCommand(folder.uri.fsPath),
        auditWorkspaceForAiSlop(folder.uri.fsPath, {
          scope,
          diffBase,
          disabledRules: cfg.disabledRules,
        }),
      ]);

      this.lastAuditReport = audit;
      this.publishDiagnostics(folder.uri.fsPath, audit);
      await this.view?.webview.postMessage({
        type: 'score_update',
        rating: {
          score: audit.sloppiness.score,
          cleanlinessScore: audit.sloppiness.cleanlinessScore,
          label: audit.sloppiness.label,
          meter: audit.sloppiness.meter,
        },
      });

      const lines: string[] = [
        `### Instant Local Audit Report (Zero-AI Scan — scope: \`${audit.effectiveScope}\`${diffBase ? `, base: \`${diffBase}\`` : ''})`,
        '',
        `- **Sloppiness Score:** \`${audit.sloppiness.score.toFixed(1)} / 10\` (**${audit.sloppiness.label}**)`,
        `- **Code Cleanliness:** \`${audit.sloppiness.cleanlinessScore.toFixed(1)} / 10\``,
        `- **Detected Test Runner:** ${runner.detected ? `\`${runner.command}\` (${runner.framework})` : 'None detected'}`,
      ];
      if (runner.diagnosticScripts && runner.diagnosticScripts.length > 0) {
        lines.push(`- **Diagnostic Scripts:** ${runner.diagnosticScripts.map((s) => `\`${s}\``).join(', ')}`);
      }
      lines.push(`- **Source Files Scanned:** ${audit.scannedFiles} (of ${audit.totalDiscoveredFiles} workspace files)`);
      if (audit.truncationWarning) {
        lines.push(`- **Partial Scan Warning:** ${audit.truncationWarning}`);
      }
      lines.push(
        `- **Total Issues Flagged:** ${audit.totalFindings} (published to Problems panel${audit.suppressedCount ? `, ${audit.suppressedCount} suppressed` : ''})`
      );
      if (audit.sloppiness.breakdown.length > 0) {
        const topParts = audit.sloppiness.breakdown
          .slice(0, 5)
          .map((b) => `\`${b.category}\` (${b.count}, +${b.points})`);
        lines.push(`- **Score Breakdown:** ${topParts.join(', ')}`);
      }
      lines.push('');

      if (audit.findings.length === 0) {
        lines.push('No test tampering, vacuous tests, hallucinated imports, stubs, swallowed errors, or unsafe patterns were detected.');
      } else {
        lines.push('#### Issues Found');
        for (const f of audit.findings.slice(0, 40)) {
          const loc = f.line ? `${f.file}:${f.line}` : f.file;
          const conf = f.confidence === 'low' ? ' *(low-confidence)*' : '';
          lines.push(`- **[${f.severity.toUpperCase()} / ${f.category}]** \`${loc}\`: ${f.message}${conf}`);
        }
        if (audit.findings.length > 40) {
          lines.push(`- ...and ${audit.findings.length - 40} more findings.`);
        }
      }

      await this.view?.webview.postMessage({
        type: 'assistant_message',
        text: lines.join('\n'),
      });
    } catch (err: unknown) {
      await this.view?.webview.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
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
