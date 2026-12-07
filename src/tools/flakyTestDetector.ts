import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { detectTestCommand, runShellCommand, type CommandResult } from './commandTools.js';
import { toWorkspaceRelative } from './pathUtils.js';
import type { ToolContext, ToolDefinition } from './types.js';

export interface RunExecutionSummary {
  runIndex: number;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  failingTests: string[];
}

export interface FlakyTestDetail {
  name: string;
  failures: number;
  totalRuns: number;
  failureRatePercent: number;
}

export interface FlakySmell {
  file: string;
  line: number;
  kind: 'timing_dependent' | 'non_deterministic_clock_or_random' | 'shared_mutable_state';
  message: string;
  snippet: string;
}

export interface FlakyDetectionReport {
  command: string;
  runsExecuted: number;
  passCount: number;
  failCount: number;
  overallFailureRatePercent: number;
  isFlaky: boolean;
  flakyTests: FlakyTestDetail[];
  consistentFailures: string[];
  orderDependentDetected: boolean;
  orderCheckNote?: string;
  concurrencyFlakyDetected: boolean;
  concurrencyCheckNote?: string;
  runs: RunExecutionSummary[];
  smells: FlakySmell[];
}

export function extractFailingTestNames(output: string): string[] {
  const names = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    // node --test: ✖ test name (1.2ms) — ignore the "✖ failing tests:" section header
    const nodeMatch = line.match(/^✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/);
    if (nodeMatch) {
      const name = nodeMatch[1].trim();
      if (name && name.toLowerCase() !== 'failing tests:') {
        names.add(name);
      }
      continue;
    }

    // vitest / jest: × test name / ● suite › test name / ❯ file > test
    const vitestMatch = line.match(/^(?:×|●)\s+(.+)$/);
    if (vitestMatch) {
      names.add(vitestMatch[1].trim());
      continue;
    }

    // pytest: FAILED tests/test_a.py::test_foo - ...
    const pytestMatch = line.match(/^FAILED\s+([^\s]+)(?:\s+-\s+.*)?$/);
    if (pytestMatch) {
      names.add(pytestMatch[1].trim());
      continue;
    }

    // go test: --- FAIL: TestFoo (0.01s)
    const goMatch = line.match(/^---\s+FAIL:\s+([^\s(]+)/);
    if (goMatch) {
      names.add(goMatch[1].trim());
      continue;
    }

    // cargo test: test mod::test_name ... FAILED
    const cargoMatch = line.match(/^test\s+([^\s]+)\s+\.\.\.\s+FAILED$/);
    if (cargoMatch) {
      names.add(cargoMatch[1].trim());
    }
  }
  return [...names];
}

function isTestFile(rel: string): boolean {
  const lower = rel.toLowerCase();
  return (
    /(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(test|spec)\.[jt]sx?$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.(py|go)$/.test(lower)
  );
}

export async function scanTestFlakinessSmells(
  rootDir: string,
  targetFiles?: string[]
): Promise<FlakySmell[]> {
  const smells: FlakySmell[] = [];
  const filesToScan: string[] = [];

  if (targetFiles && targetFiles.length > 0) {
    for (const rel of targetFiles) {
      filesToScan.push(path.resolve(rootDir, rel));
    }
  } else {
    const walk = async (dir: string) => {
      if (filesToScan.length >= 200) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (filesToScan.length >= 200) break;
        if (['node_modules', '.git', 'dist', 'out', 'out-test', '.venv', 'venv'].includes(entry.name)) {
          continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (isTestFile(toWorkspaceRelative(rootDir, full))) {
          filesToScan.push(full);
        }
      }
    };
    await walk(rootDir);
  }

  for (const abs of filesToScan) {
    try {
      const rel = toWorkspaceRelative(rootDir, abs);
      const content = await fs.readFile(abs, 'utf8');
      const hasFakeTimers = /\b(?:useFakeTimers|mock\.timers|freeze_time|freezegun|seed)\b/i.test(content);
      const lines = content.split(/\r?\n/);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (
          /\b(?:setTimeout|setInterval)\s*\(/.test(line) ||
          /\b(?:time\.sleep|asyncio\.sleep|Thread\.sleep)\s*\(/.test(line)
        ) {
          smells.push({
            file: rel,
            line: i + 1,
            kind: 'timing_dependent',
            message:
              'Real timer/sleep in test can cause timing-dependent flakiness. Use deterministic synchronization (fake timers, promises, or polling) instead of fixed waits.',
            snippet: trimmed.slice(0, 120),
          });
        }

        if (
          !hasFakeTimers &&
          /\b(?:Date\.now\s*\(|new\s+Date\s*\(\s*\)|Math\.random\s*\(|random\.random\s*\()/.test(line)
        ) {
          smells.push({
            file: rel,
            line: i + 1,
            kind: 'non_deterministic_clock_or_random',
            message: 'Unmocked wall-clock or random call in test can produce non-deterministic failures.',
            snippet: trimmed.slice(0, 120),
          });
        }
      }
    } catch {
      // Skip unreadable files
    }
  }

  return smells.slice(0, 60);
}

export async function detectFlakyTests(options: {
  rootDir: string;
  command?: string;
  runs?: number;
  shuffleCommand?: string;
  parallelCommand?: string;
  parallelRuns?: number;
  targetTestFiles?: string[];
  timeoutSeconds?: number;
  ctx?: ToolContext;
  execFn?: (cmd: string, cwd: string, timeoutMs: number, signal?: AbortSignal) => Promise<CommandResult>;
}): Promise<FlakyDetectionReport | { error: string }> {
  let command = options.command?.trim() || '';
  if (!command) {
    const detected = await detectTestCommand(options.rootDir);
    if (!detected.command) {
      return { error: 'Could not auto-detect a test command. Pass an explicit command parameter.' };
    }
    command = detected.command;
  }

  const runs = Math.min(Math.max(Number(options.runs ?? 3), 2), 10);
  const timeoutMs = Math.min(Math.max(Number(options.timeoutSeconds ?? 60), 5), 300) * 1000;

  if (options.ctx?.requestApproval) {
    const approved = await options.ctx.requestApproval({
      id: `${options.ctx.agentId}-flaky-${Date.now()}`,
      toolName: 'detect_flaky_tests',
      risk: 'exec',
      summary: `Run "${command}" ${runs} times to detect flaky tests`,
      details:
        [
          options.shuffleCommand ? `Order-shuffled run: ${options.shuffleCommand}` : '',
          options.parallelCommand ? `Parallel run: ${options.parallelCommand}` : '',
        ]
          .filter(Boolean)
          .join('; ') || undefined,
    });
    if (!approved) {
      return { error: `User declined running flaky test check (${command}).` };
    }
  }

  const runner = options.execFn ?? runShellCommand;
  const runSummaries: RunExecutionSummary[] = [];
  const failureCounts = new Map<string, number>();

  for (let i = 1; i <= runs; i++) {
    options.ctx?.onEvent?.({
      type: 'status',
      message: `Checking flakiness (run ${i}/${runs})...`,
    });
    const res = await runner(command, options.rootDir, timeoutMs, options.ctx?.signal);
    const passed = res.exitCode === 0 && !res.timedOut;
    const failingTests = passed ? [] : extractFailingTestNames(`${res.stdout}\n${res.stderr}`);
    for (const name of failingTests) {
      failureCounts.set(name, (failureCounts.get(name) ?? 0) + 1);
    }
    runSummaries.push({
      runIndex: i,
      passed,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      failingTests,
    });
  }

  const passCount = runSummaries.filter((r) => r.passed).length;
  const failCount = runs - passCount;
  const overallFailureRatePercent = Number(((failCount / runs) * 100).toFixed(1));

  const flakyTests: FlakyTestDetail[] = [];
  const consistentFailures: string[] = [];
  for (const [name, failures] of failureCounts.entries()) {
    if (failures < runs) {
      flakyTests.push({
        name,
        failures,
        totalRuns: runs,
        failureRatePercent: Number(((failures / runs) * 100).toFixed(1)),
      });
    } else {
      consistentFailures.push(name);
    }
  }
  flakyTests.sort((a, b) => b.failureRatePercent - a.failureRatePercent);

  let orderDependentDetected = false;
  let orderCheckNote: string | undefined;
  if (options.shuffleCommand?.trim()) {
    const shufRes = await runner(options.shuffleCommand.trim(), options.rootDir, timeoutMs, options.ctx?.signal);
    const shufPassed = shufRes.exitCode === 0 && !shufRes.timedOut;
    if (passCount === runs && !shufPassed) {
      orderDependentDetected = true;
      orderCheckNote = `Passed all ${runs} normal runs but failed under shuffled execution ("${options.shuffleCommand.trim()}").`;
    } else if (shufPassed) {
      orderCheckNote = `Order-shuffled run ("${options.shuffleCommand.trim()}") passed.`;
    } else {
      orderCheckNote = `Order-shuffled run ("${options.shuffleCommand.trim()}") failed.`;
    }
  }

  let concurrencyFlakyDetected = false;
  let concurrencyCheckNote: string | undefined;
  if (options.parallelCommand?.trim()) {
    const pCmd = options.parallelCommand.trim();
    const pRuns = Math.min(Math.max(Number(options.parallelRuns ?? 2), 1), 5);
    let pPass = 0;
    let pFail = 0;
    const pFailedTests = new Set<string>();
    for (let i = 0; i < pRuns; i++) {
      if (options.ctx?.signal?.aborted) break;
      const pRes = await runner(pCmd, options.rootDir, timeoutMs, options.ctx?.signal);
      const pPassed = pRes.exitCode === 0 && !pRes.timedOut;
      if (pPassed) {
        pPass += 1;
      } else {
        pFail += 1;
        for (const t of extractFailingTestNames(pRes.stdout + '\n' + pRes.stderr)) {
          pFailedTests.add(t);
        }
      }
    }
    if ((passCount === runs && pFail > 0) || (pPass > 0 && pFail > 0)) {
      concurrencyFlakyDetected = true;
      const detail = pFailedTests.size > 0 ? ` Failing: ${[...pFailedTests].slice(0, 5).join(', ')}.` : '';
      concurrencyCheckNote = `Passed ${passCount}/${runs} baseline runs but failed ${pFail}/${pRuns} parallel runs ("${pCmd}").${detail}`;
    } else if (pFail === 0) {
      concurrencyCheckNote = `All ${pRuns} parallel run(s) ("${pCmd}") passed.`;
    } else {
      concurrencyCheckNote = `Parallel run ("${pCmd}") failed consistently (${pFail}/${pRuns}).`;
    }
  }

  const smells = await scanTestFlakinessSmells(options.rootDir, options.targetTestFiles);
  const isFlaky =
    (passCount > 0 && failCount > 0) ||
    flakyTests.length > 0 ||
    orderDependentDetected ||
    concurrencyFlakyDetected;

  return {
    command,
    runsExecuted: runs,
    passCount,
    failCount,
    overallFailureRatePercent,
    isFlaky,
    flakyTests,
    consistentFailures,
    orderDependentDetected,
    ...(orderCheckNote ? { orderCheckNote } : {}),
    concurrencyFlakyDetected,
    ...(concurrencyCheckNote ? { concurrencyCheckNote } : {}),
    runs: runSummaries,
    smells,
  };
}

export function createFlakyTestTools(): ToolDefinition[] {
  const tool: ToolDefinition = {
    risk: 'exec',
    declaration: {
      name: 'detect_flaky_tests',
      description:
        'Run a test command repeatedly (default 3 times, up to 10) to detect inconsistent/flaky tests, failure frequency, optional order-dependent failures, and static timing/randomness smells in test files.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          command: { type: Type.STRING, description: 'Test command to repeat (auto-detected if omitted).' },
          runs: { type: Type.INTEGER, description: 'Number of repetitions (2-10, default 3).' },
          shuffleCommand: {
            type: Type.STRING,
            description: 'Optional randomized/shuffled test command to detect order-dependent tests.',
          },
          parallelCommand: {
            type: Type.STRING,
            description: 'Optional parallel/concurrent test command to detect race conditions or shared-state concurrency flakiness.',
          },
          parallelRuns: {
            type: Type.INTEGER,
            description: 'Number of parallel command repetitions (1-5, default 2).',
          },
          targetTestFiles: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Optional relative paths of test files to scan for timing/randomness smells.',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      const targetTestFiles = Array.isArray(args.targetTestFiles)
        ? args.targetTestFiles.map(String).filter(Boolean)
        : undefined;
      const report = await detectFlakyTests({
        rootDir: ctx.rootDir,
        command: typeof args.command === 'string' ? args.command : undefined,
        runs: typeof args.runs === 'number' ? args.runs : undefined,
        shuffleCommand: typeof args.shuffleCommand === 'string' ? args.shuffleCommand : undefined,
        parallelCommand: typeof args.parallelCommand === 'string' ? args.parallelCommand : undefined,
        parallelRuns: typeof args.parallelRuns === 'number' ? args.parallelRuns : undefined,
        targetTestFiles,
        ctx,
      });
      return { ...report };
    },
  };

  return [tool];
}
