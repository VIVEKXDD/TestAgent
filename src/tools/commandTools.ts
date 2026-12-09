import { spawn } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { detectPromptInjectionSignals } from './promptGuard.js';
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
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      env: childEnv,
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

export interface DetectedRunner {
  directory: string;
  framework: string;
  command: string;
}

async function detectRunnerInDir(
  dir: string,
  relDir: string
): Promise<{ runner: DetectedRunner | null; diagnosticScripts: string[] }> {
  let entryNames: string[] = [];
  try {
    entryNames = await fs.readdir(dir);
  } catch {
    return { runner: null, diagnosticScripts: [] };
  }
  const entrySet = new Set(entryNames);
  const diagnosticScripts: string[] = [];

  if (entrySet.has('package.json')) {
    try {
      const raw = await fs.readFile(path.join(dir, 'package.json'), 'utf8');
      const pkg = JSON.parse(raw) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
      for (const scriptName of ['typecheck', 'lint', 'build']) {
        if (pkg.scripts?.[scriptName]) {
          diagnosticScripts.push(`npm run ${scriptName}`);
        }
      }
      const testScript = pkg.scripts?.test;
      if (testScript && !testScript.includes('no test specified')) {
        return { runner: { directory: relDir, framework: 'npm-script', command: 'npm test' }, diagnosticScripts };
      }
      if (pkg.devDependencies?.vitest) {
        return { runner: { directory: relDir, framework: 'vitest', command: 'npx vitest run' }, diagnosticScripts };
      }
      if (pkg.devDependencies?.jest) {
        return { runner: { directory: relDir, framework: 'jest', command: 'npx jest' }, diagnosticScripts };
      }
      if (
        pkg.devDependencies?.['@playwright/test'] ||
        entrySet.has('playwright.config.ts') ||
        entrySet.has('playwright.config.js') ||
        entrySet.has('playwright.config.mjs')
      ) {
        return {
          runner: { directory: relDir, framework: 'playwright', command: 'npx playwright test' },
          diagnosticScripts,
        };
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  if (entrySet.has('pytest.ini') || entrySet.has('pyproject.toml')) {
    return { runner: { directory: relDir, framework: 'pytest', command: 'pytest' }, diagnosticScripts };
  }
  if (entrySet.has('Cargo.toml')) {
    return { runner: { directory: relDir, framework: 'cargo', command: 'cargo test' }, diagnosticScripts };
  }
  if (entrySet.has('go.mod')) {
    return { runner: { directory: relDir, framework: 'go', command: 'go test ./...' }, diagnosticScripts };
  }
  if (entrySet.has('pom.xml')) {
    return { runner: { directory: relDir, framework: 'maven', command: 'mvn test' }, diagnosticScripts };
  }
  if (entrySet.has('build.gradle') || entrySet.has('build.gradle.kts')) {
    const cmd = entrySet.has('gradlew') || entrySet.has('gradlew.bat') ? './gradlew test' : 'gradle test';
    return { runner: { directory: relDir, framework: 'gradle', command: cmd }, diagnosticScripts };
  }
  if (entryNames.some((n) => /\.(csproj|sln)$/i.test(n))) {
    return { runner: { directory: relDir, framework: 'dotnet', command: 'dotnet test' }, diagnosticScripts };
  }
  if (entrySet.has('Gemfile')) {
    if (entrySet.has('spec')) {
      return { runner: { directory: relDir, framework: 'rspec', command: 'bundle exec rspec' }, diagnosticScripts };
    }
    if (entrySet.has('Rakefile')) {
      return { runner: { directory: relDir, framework: 'rake', command: 'bundle exec rake test' }, diagnosticScripts };
    }
  }
  if (entrySet.has('phpunit.xml') || entrySet.has('phpunit.xml.dist') || entrySet.has('composer.json')) {
    if (entrySet.has('phpunit.xml') || entrySet.has('phpunit.xml.dist')) {
      return { runner: { directory: relDir, framework: 'phpunit', command: 'vendor/bin/phpunit' }, diagnosticScripts };
    }
  }
  if (
    entrySet.has('playwright.config.ts') ||
    entrySet.has('playwright.config.js') ||
    entrySet.has('playwright.config.mjs')
  ) {
    return {
      runner: { directory: relDir, framework: 'playwright', command: 'npx playwright test' },
      diagnosticScripts,
    };
  }

  return { runner: null, diagnosticScripts };
}

const SCAN_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-test',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  '.nuxt',
  '.turbo',
  'target',
  'build',
  'coverage',
]);

async function collectSubprojectRunners(
  rootDir: string,
  currentDir: string,
  relDir: string,
  depth: number,
  maxDepth: number,
  runners: DetectedRunner[],
  diagnosticScripts: string[]
): Promise<void> {
  if (depth > maxDepth || runners.length >= 16) {
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SCAN_IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const childAbs = path.join(currentDir, entry.name);
    const childRel = relDir === '.' ? entry.name : `${relDir}/${entry.name}`;
    const check = await detectRunnerInDir(childAbs, childRel);
    if (check.runner) {
      runners.push(check.runner);
    }
    for (const script of check.diagnosticScripts) {
      if (script.startsWith('npm run ')) {
        const scriptName = script.slice('npm run '.length);
        diagnosticScripts.push(`npm --prefix ${childRel} run ${scriptName}`);
      } else {
        diagnosticScripts.push(script);
      }
    }
    await collectSubprojectRunners(rootDir, childAbs, childRel, depth + 1, maxDepth, runners, diagnosticScripts);
  }
}

function formatRunnerCommand(runner: DetectedRunner): string {
  if (runner.directory === '.') {
    return runner.command;
  }
  if (runner.command === 'npm test') {
    return `npm --prefix ${runner.directory} test`;
  }
  if (runner.command.startsWith('npx ')) {
    return `npm --prefix ${runner.directory} exec -- ${runner.command.slice(4)}`;
  }
  if (runner.command === 'pytest') {
    return `pytest ${runner.directory}`;
  }
  return runner.command;
}

export async function detectTestCommand(rootDir: string): Promise<{
  detected: boolean;
  framework: string;
  command: string | null;
  diagnosticScripts?: string[];
  runners?: DetectedRunner[];
  topLevelFiles?: string[];
}> {
  const rootCheck = await detectRunnerInDir(rootDir, '.');
  const monorepoRunners: DetectedRunner[] = [];
  const subDiagnosticScripts: string[] = [];

  await collectSubprojectRunners(rootDir, rootDir, '.', 1, 3, monorepoRunners, subDiagnosticScripts);
  const allDiagnosticScripts = [...new Set([...rootCheck.diagnosticScripts, ...subDiagnosticScripts])];

  if (rootCheck.runner) {
    return {
      detected: true,
      framework: rootCheck.runner.framework,
      command: rootCheck.runner.command,
      ...(allDiagnosticScripts.length > 0 ? { diagnosticScripts: allDiagnosticScripts } : {}),
      ...(monorepoRunners.length > 0 ? { runners: [rootCheck.runner, ...monorepoRunners] } : {}),
    };
  }

  if (monorepoRunners.length > 0) {
    return {
      detected: true,
      framework: 'monorepo',
      command: formatRunnerCommand(monorepoRunners[0]),
      ...(allDiagnosticScripts.length > 0 ? { diagnosticScripts: allDiagnosticScripts } : {}),
      runners: monorepoRunners,
    };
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

  return {
    detected: false,
    framework: 'unknown',
    command: null,
    ...(allDiagnosticScripts.length > 0 ? { diagnosticScripts: allDiagnosticScripts } : {}),
    topLevelFiles,
  };
}

const ZERO_FAILURE_FALSE_POSITIVE =
  /\b0\s+(?:failed|failing|errors?|failures?)\b|\b(?:fail|failed|errors?|failures?)\s*:\s*0\b|\bno\s+errors?\b/i;

const FAILURE_LINE_PATTERN =
  /(?:^|\s)(?:FAIL|FAILED|ERROR|not ok|✖|×|❯|●)(?:\s|$|:)|(?:AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|Traceback|--- FAIL:|error\[E\d+\]|\[ERROR\]|test\s+\S+\s+\.\.\.\s+FAILED|\bError:)/;

export function extractFailureHighlights(combinedOutput: string): string[] {
  const lines = combinedOutput.split(/\r?\n/);
  const highlights: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || ZERO_FAILURE_FALSE_POSITIVE.test(trimmed)) {
      continue;
    }
    if (FAILURE_LINE_PATTERN.test(trimmed)) {
      highlights.push(`L${i + 1}: ${trimmed}`);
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
      const combined = `${result.stdout}\n${result.stderr}`;
      const failureHighlights = passed ? [] : extractFailureHighlights(combined);
      const injectionWarnings = detectPromptInjectionSignals(combined);

      return {
        passed,
        ...result,
        failureHighlights,
        ...(injectionWarnings.length > 0 ? { promptInjectionWarnings: injectionWarnings } : {}),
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
