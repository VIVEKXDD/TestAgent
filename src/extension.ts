import * as vscode from 'vscode';
import { promptAndSaveApiKey, selectProviderCommand, SidebarProvider } from './ui/sidebarProvider.js';

export function activate(context: vscode.ExtensionContext): void {
  const diagnostics = vscode.languages.createDiagnosticCollection('testagent');
  const sidebarProvider = new SidebarProvider(context, diagnostics);

  context.subscriptions.push(
    diagnostics,
    vscode.window.registerWebviewViewProvider(SidebarProvider.viewId, sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('multiAgentCoder.openChat', async () => {
      await vscode.commands.executeCommand('multiAgentCoder.sidebar.focus');
    }),
    vscode.commands.registerCommand('multiAgentCoder.setApiKey', async () => {
      const updated = await promptAndSaveApiKey(context);
      if (updated) {
        await sidebarProvider.refreshState();
      }
    }),
    vscode.commands.registerCommand('multiAgentCoder.selectProvider', async () => {
      const updated = await selectProviderCommand();
      if (updated) {
        await sidebarProvider.refreshState();
      }
    }),
    vscode.commands.registerCommand('multiAgentCoder.auditLastChanges', async () => {
      await sidebarProvider.auditLastAgentChanges();
    }),
    vscode.commands.registerCommand('multiAgentCoder.runLocalScan', async () => {
      await sidebarProvider.runFullRepoScan();
    }),
    vscode.commands.registerCommand('multiAgentCoder.deepSlopAudit', async () => {
      await sidebarProvider.triggerPrompt(
        'Spawn parallel read-only slop-audit subagents to deeply audit this repository for AI slop, swallowed errors, vacuous tests, subtle logic bugs, security/secret risks, and claim mismatches without modifying files.'
      );
    }),
    vscode.commands.registerCommand('multiAgentCoder.exportSarif', async () => {
      await sidebarProvider.exportLastAuditAsSarif();
    }),
    vscode.commands.registerCommand('multiAgentCoder.clearDiagnostics', () => {
      diagnostics.clear();
    }),
    vscode.commands.registerCommand('multiAgentCoder.gitSummary', async () => {
      await sidebarProvider.triggerPrompt(
        'Inspect git status and diff, summarize the current changes, and report any AI slop or code issues you spot without modifying files.'
      );
    })
  );
}

export function deactivate(): void {
  // No-op
}
