import * as vscode from 'vscode';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { resolveProvider, type ProviderMode } from '../llm/providerFactory.js';
import { computeDiffCoverage } from '../tools/diffCoverage.js';
import { detectFlakyTests } from '../tools/flakyTestDetector.js';
import { runDiffScopedMutationTest } from '../tools/mutationTesting.js';
import {
  formatDiffCoverageMarkdown,
  formatFlakyTestMarkdown,
  formatMutationTestMarkdown,
} from './testingReportFormatters.js';

/**
 * Separated VS Code entry point for the Testing Suite extension
 * (test runner, changed-code coverage, flaky test detector, and diff-scoped mutation testing).
 */
export function activateTestingExtension(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('TestAgent Suite');

  const showMarkdownReport = async (title: string, markdown: string) => {
    output.appendLine(`\n=== ${title} ===\n${markdown}`);
    const doc = await vscode.workspace.openTextDocument({ content: markdown, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: true });
  };

  const getRootDir = (): string | undefined => {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      vscode.window.showWarningMessage('Open a workspace folder first to run TestAgent Suite.');
      return undefined;
    }
    return folder.uri.fsPath;
  };

  const approveExec = async (summary: string): Promise<boolean> => {
    const choice = await vscode.window.showInformationMessage(summary, { modal: true }, 'Run');
    return choice === 'Run';
  };

  context.subscriptions.push(
    output,
    vscode.commands.registerCommand('testAgentSuite.runAndReportTests', async () => {
      const rootDir = getRootDir();
      if (!rootDir) return;
      const cfg = vscode.workspace.getConfiguration('testAgentSuite');
      const providerMode = cfg.get<ProviderMode>('provider', 'auto');
      const geminiKey =
        (await context.secrets.get('testAgentSuite.geminiApiKey'))?.trim() ||
        process.env.GEMINI_API_KEY?.trim();
      const openAiKey =
        (await context.secrets.get('testAgentSuite.openAiApiKey'))?.trim() ||
        process.env.OPENAI_API_KEY?.trim();
      const resolved = await resolveProvider({
        provider: providerMode,
        geminiApiKey: geminiKey,
        geminiModel: cfg.get<string>('model', 'gemini-3.5-flash-lite'),
        geminiSubagentModel: cfg.get<string>('subagentModel', 'gemini-3.5-flash-lite'),
        openAiApiKey: openAiKey,
        openAiBaseUrl: cfg.get<string>('openAiBaseUrl', 'https://api.openai.com/v1'),
        openAiModel: cfg.get<string>('openAiModel', 'gpt-4o-mini'),
        localBaseUrl: cfg.get<string>('localBaseUrl', 'http://localhost:11434/v1'),
        localModel: cfg.get<string>('localModel', 'qwen2.5-coder:7b'),
      });
      if (!resolved.ready) {
        vscode.window.showWarningMessage(resolved.errorMessage);
        return;
      }
      const orch = new CodingOrchestrator({
        modelClient: resolved.client,
        model: resolved.model,
        subagentModel: resolved.subagentModel,
        rootDir,
        maxParallelSubagents: cfg.get<number>('maxParallelSubagents', 4),
      });
      const reply = await orch.handleMessage({
        userPrompt:
          'Detect the test runner, run the test suite, inspect any failures, and report all issues without modifying any files.',
        requestApproval: (req) => approveExec(`${req.toolName}: ${req.summary}`),
      });
      await showMarkdownReport('Test Suite & Diagnostic Report', reply);
    }),
    vscode.commands.registerCommand('testAgentSuite.diffCoverage', async () => {
      const rootDir = getRootDir();
      if (!rootDir) return;
      let report = await computeDiffCoverage(rootDir);
      if (!report.coverageAvailable && report.suggestedCoverageCommand) {
        report = await computeDiffCoverage(rootDir, {
          runCoverage: true,
          ctx: {
            rootDir,
            agentId: 'testing-coverage',
            requestApproval: (req) => approveExec(req.summary),
          },
        });
      }
      await showMarkdownReport('Changed-Code Coverage', formatDiffCoverageMarkdown(report));
    }),
    vscode.commands.registerCommand('testAgentSuite.detectFlakyTests', async () => {
      const rootDir = getRootDir();
      if (!rootDir) return;
      const report = await detectFlakyTests({
        rootDir,
        runs: 3,
        ctx: {
          rootDir,
          agentId: 'testing-flaky',
          requestApproval: (req) => approveExec(req.summary),
        },
      });
      if ('error' in report) {
        vscode.window.showWarningMessage(report.error);
        return;
      }
      await showMarkdownReport('Flaky Test Report', formatFlakyTestMarkdown(report));
    }),
    vscode.commands.registerCommand('testAgentSuite.runMutationTests', async () => {
      const rootDir = getRootDir();
      if (!rootDir) return;
      const report = await runDiffScopedMutationTest({
        rootDir,
        ctx: {
          rootDir,
          agentId: 'testing-mutation',
          requestApproval: (req) => approveExec(req.summary),
        },
      });
      if ('error' in report) {
        vscode.window.showWarningMessage(report.error);
        return;
      }
      await showMarkdownReport('Mutation Test Report', formatMutationTestMarkdown(report));
    })
  );
}
