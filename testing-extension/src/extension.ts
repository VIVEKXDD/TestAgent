import * as vscode from 'vscode';
import { activateTestingExtension } from '../../src/testing/testingExtension.js';

export function activate(context: vscode.ExtensionContext): void {
  activateTestingExtension(context);
}

export function deactivate(): void {
  // No-op
}
