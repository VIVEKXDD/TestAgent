import * as vscode from 'vscode';
import { promptAndSaveApiKey, SidebarProvider } from './ui/sidebarProvider.js';

export function activate(context: vscode.ExtensionContext): void {
  const sidebarProvider = new SidebarProvider(context);

  context.subscriptions.push(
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
    vscode.commands.registerCommand('multiAgentCoder.runAndFixTests', async () => {
      await sidebarProvider.triggerPrompt(
        'Detect the test runner, run the test suite, and if any tests fail, diagnose the root cause and fix them.'
      );
    }),
    vscode.commands.registerCommand('multiAgentCoder.gitSummary', async () => {
      await sidebarProvider.triggerPrompt(
        'Inspect git status and diff, summarize the changes, and help me commit if ready.'
      );
    })
  );
}

export function deactivate(): void {
  // No-op
}
