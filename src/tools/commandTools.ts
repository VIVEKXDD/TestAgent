import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import type { ToolContext, ToolDefinition } from './types.js';

export interface CommandResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

const MAX_OUTPUT_CHARS = 12_000;

function trimOutput(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) {
    return text;
  }
  const head = text.slice(0, 4000);
  const tail = text.slice(-7500);
  return `${head}\n\n... [truncated ${text.length - 11500} chars] ...\n\n${tail}`;
}

export async function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 60_000,
  signal?: AbortSignal
): Promise<CommandResult> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: process.env,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        command,
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: trimOutput(stdout),
        stderr: trimOutput(stderr),
      });
    };

    const onAbort = () => {
      child.kill();
      finish(-1);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      finish(-1);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      stderr += `\nSpawn error: ${err.message}`;
      finish(-1);
    });
    child.on('close', (code) => {
      finish(code);
    });
  });
}

export async function detectTestCommand(rootDir: string): Promise<{
  detected: boolean;
  framework: string;
  command: string | null;
  topLevelFiles?: string[];
}> {
  const exists = async (file: string) => {
    try {
      await fs.access(path.join(rootDir, file));
      return true;
    } catch {
      return false;
    }
  };

  if (await exists('package.json')) {
    try {
      const raw = await fs.readFile(path.join(rootDir, 'package.json'), 'utf8');
      const pkg = JSON.parse(raw) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
      const testScript = pkg.scripts?.test;
      if (testScript && !testScript.includes('no test specified')) {
        return { detected: true, framework: 'npm-script', command: 'npm test' };
      }
      if (pkg.devDependencies?.vitest) {
        return { detected: true, framework: 'vitest', command: 'npx vitest run' };
      }
      if (pkg.devDependencies?.jest) {
        return { detected: true, framework: 'jest', command: 'npx jest' };
      }
    } catch {
      // Ignore malformed package.json and continue probing
    }
  }

  if ((await exists('pytest.ini')) || (await exists('pyproject.toml'))) {
    return { detected: true, framework: 'pytest', command: 'pytest' };
  }
  if (await exists('Cargo.toml')) {
    return { detected: true, framework: 'cargo', command: 'cargo test' };
  }
  if (await exists('go.mod')) {
    return { detected: true, framework: 'go', command: 'go test ./...' };
  }

  let topLevelFiles: string[] = [];
  try {
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    topLevelFiles = entries
      .filter((e) => !e.name.startsWith('.'))
      .slice(0, 30)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {
    topLevelFiles = [];
  }

  return { detected: false, framework: 'unknown', command: null, topLevelFiles };
}

export function extractFailureHighlights(combinedOutput: string): string[] {
  const lines = combinedOutput.split(/\r?\n/);
  const highlights: string[] = [];
  const pattern = /\b(FAIL|ERROR|Error:|AssertionError|TypeError|SyntaxError|ReferenceError|Traceback|not ok|✖)\b/;
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) {
      highlights.push(`L${i + 1}: ${lines[i].trim()}`);
      if (highlights.length >= 25) {
        break;
      }
    }
  }
  return highlights;
}

async function confirmExec(
  ctx: ToolContext,
  toolName: string,
  summary: string,
  details?: string
): Promise<boolean> {
  if (!ctx.requestApproval) {
    return true;
  }
  return ctx.requestApproval({
    id: `${ctx.agentId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    toolName,
    risk: 'exec',
    summary,
    details,
  });
}

export function createCommandTools(): ToolDefinition[] {
  const detectRunnerTool: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'detect_test_runner',
      description: 'Inspect the workspace to detect the project test framework and default test command.',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
    },
    execute: async (_args, ctx) => {
      return detectTestCommand(ctx.rootDir);
    },
  };

  const runTestsTool: ToolDefinition = {
    risk: 'exec',
    declaration: {
      name: 'run_tests',
      description: 'Run the test suite (auto-detected or specified command) and return exit code, output, and failure highlights for debugging.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          command: { type: Type.STRING, description: 'Optional test command override (e.g. "npm test" or "pytest tests/test_auth.py").' },
          timeoutSeconds: { type: Type.INTEGER, description: 'Timeout in seconds (default 90).' },
        },
      },
    },
    execute: async (args, ctx) => {
      let command = typeof args.command === 'string' && args.command.trim() ? args.command.trim() : '';
      if (!command) {
        const detected = await detectTestCommand(ctx.rootDir);
        if (!detected.command) {
          return { error: 'Could not auto-detect a test command. Pass an explicit command parameter.' };
        }
        command = detected.command;
      }

      const approved = await confirmExec(ctx, 'run_tests', `Run test command: ${command}`);
      if (!approved) {
        return { error: `User declined running tests (${command}).` };
      }

      const timeoutMs = Math.min(Math.max(Number(args.timeoutSeconds ?? 90), 5), 300) * 1000;
      const result = await runShellCommand(command, ctx.rootDir, timeoutMs, ctx.signal);
      const passed = result.exitCode === 0 && !result.timedOut;
      const failureHighlights = passed
        ? []
        : extractFailureHighlights(`${result.stdout}\n${result.stderr}`);

      return {
        passed,
        ...result,
        failureHighlights,
      };
    },
  };

  const runCommandTool: ToolDefinition = {
    risk: 'exec',
    declaration: {
      name: 'run_command',
      description: 'Execute a build, lint, typecheck, or diagnostic command inside the workspace root.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          command: { type: Type.STRING, description: 'Shell command to execute.' },
          timeoutSeconds: { type: Type.INTEGER, description: 'Timeout in seconds (default 60).' },
        },
        required: ['command'],
      },
    },
    execute: async (args, ctx) => {
      const command = String(args.command ?? '').trim();
      if (!command) {
        return { error: 'command must be non-empty.' };
      }
      const approved = await confirmExec(ctx, 'run_command', `Run command: ${command}`);
      if (!approved) {
        return { error: `User declined command "${command}".` };
      }
      const timeoutMs = Math.min(Math.max(Number(args.timeoutSeconds ?? 60), 5), 300) * 1000;
      const result = await runShellCommand(command, ctx.rootDir, timeoutMs, ctx.signal);
      return { ...result };
    },
  };

  return [detectRunnerTool, runTestsTool, runCommandTool];
}
