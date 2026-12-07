import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { runShellCommand, type CommandResult } from './commandTools.js';
import { runGit } from './gitTools.js';
import { toWorkspaceRelative } from './pathUtils.js';
import type { ToolContext, ToolDefinition } from './types.js';

export interface MutantFinding {
  file: string;
  line: number;
  mutatorName: string;
  replacement?: string;
  status: 'Survived' | 'NoCoverage';
  potentiallyEquivalent?: boolean;
  equivalenceNote?: string;
}

export interface MutationTestReport {
  tool: 'stryker' | 'mutmut' | 'none';
  installed: boolean;
  targetFiles: string[];
  command?: string;
  mutationScorePercent: number | null;
  killedCount: number;
  survivedCount: number;
  noCoverageCount: number;
  timeoutCount: number;
  survivedMutants: MutantFinding[];
  note?: string;
}

function isMutatableSource(rel: string): boolean {
  const lower = rel.toLowerCase();
  if (
    /(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(test|spec)\.[jt]sx?$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$|_test\.py$|\.d\.ts$/i.test(lower)
  ) {
    return false;
  }
  return /\.(ts|tsx|js|jsx|mjs|cjs|py)$/i.test(rel);
}

export async function getChangedMutatableFiles(
  rootDir: string,
  diffBase = 'HEAD'
): Promise<string[]> {
  const files = new Set<string>();
  const diffRes = await runGit(['diff', '--name-only', diffBase], rootDir);
  if (diffRes.ok && diffRes.stdout.trim()) {
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const clean = line.trim();
      if (clean && isMutatableSource(clean)) {
        files.add(clean);
      }
    }
  }

  const statusRes = await runGit(['status', '--porcelain=v1'], rootDir);
  if (statusRes.ok && statusRes.stdout.trim()) {
    for (const sLine of statusRes.stdout.split(/\r?\n/)) {
      if (sLine.startsWith('?? ')) {
        const clean = sLine.slice(3).trim();
        if (clean && isMutatableSource(clean)) {
          files.add(clean);
        }
      }
    }
  }

  return [...files].sort();
}

export async function detectMutationEngine(
  rootDir: string,
  targetFiles: string[]
): Promise<{
  tool: 'stryker' | 'mutmut' | 'none';
  installed: boolean;
  command?: string;
  setupHint?: string;
}> {
  const jsFiles = targetFiles.filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(f));
  const pyFiles = targetFiles.filter((f) => f.endsWith('.py'));

  try {
    const rawPkg = await fs.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(rawPkg) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const hasStryker = Boolean(
      pkg.devDependencies?.['@stryker-mutator/core'] || pkg.dependencies?.['@stryker-mutator/core']
    );
    if (hasStryker && jsFiles.length > 0) {
      const mutateList = jsFiles.slice(0, 10).join(',');
      return {
        tool: 'stryker',
        installed: true,
        command: `npx stryker run -m "${mutateList}" --reporters json,clear-text`,
      };
    }
  } catch {
    // No package.json
  }

  for (const pyFile of ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt']) {
    try {
      const raw = await fs.readFile(path.join(rootDir, pyFile), 'utf8');
      if (/\bmutmut\b/i.test(raw) && pyFiles.length > 0) {
        return {
          tool: 'mutmut',
          installed: true,
          command: `mutmut run --paths-to-mutate "${pyFiles.slice(0, 10).join(',')}"`,
        };
      }
    } catch {
      // Next manifest
    }
  }

  const setupHint =
    pyFiles.length > 0 && jsFiles.length === 0
      ? 'Install mutmut (`pip install mutmut`) to run diff-scoped Python mutation testing.'
      : 'Install Stryker (`npm i -D @stryker-mutator/core`) to run diff-scoped JS/TS mutation testing.';

  return {
    tool: jsFiles.length > 0 ? 'stryker' : pyFiles.length > 0 ? 'mutmut' : 'none',
    installed: false,
    setupHint,
  };
}

interface StrykerReportJson {
  files?: Record<
    string,
    {
      mutants?: Array<{
        mutatorName?: string;
        replacement?: string;
        status?: string;
        location?: { start?: { line?: number } };
      }>;
    }
  >;
}

function checkEquivalentMutantPattern(mutatorName: string, replacement?: string): string | undefined {
  const rep = replacement ?? '';
  if (
    /!\s*\([^)]*(?:<=|>=|<|>)\s*[^)]*\)/.test(rep) ||
    (/BooleanLiteral|LogicalOperator|EqualityOperator/i.test(mutatorName) && /^!\(/.test(rep.trim()))
  ) {
    return 'Possible equivalent mutant (relational negation — check NaN/edge cases rather than assuming a missing test).';
  }
  return undefined;
}

export function parseStrykerJsonReport(jsonText: string, rootDir: string): {
  mutationScorePercent: number | null;
  killedCount: number;
  survivedCount: number;
  noCoverageCount: number;
  timeoutCount: number;
  survivedMutants: MutantFinding[];
} {
  const parsed = JSON.parse(jsonText) as StrykerReportJson;
  let killedCount = 0;
  let survivedCount = 0;
  let noCoverageCount = 0;
  let timeoutCount = 0;
  const survivedMutants: MutantFinding[] = [];

  for (const [rawFile, fileData] of Object.entries(parsed.files ?? {})) {
    const file = path.isAbsolute(rawFile)
      ? toWorkspaceRelative(rootDir, rawFile)
      : rawFile.replace(/\\/g, '/').replace(/^\.\//, '');

    for (const m of fileData.mutants ?? []) {
      const status = m.status || '';
      if (status === 'Killed') {
        killedCount += 1;
      } else if (status === 'Timeout') {
        timeoutCount += 1;
      } else if (status === 'Survived' || status === 'NoCoverage') {
        if (status === 'Survived') survivedCount += 1;
        else noCoverageCount += 1;
        const eqNote = status === 'Survived' ? checkEquivalentMutantPattern(m.mutatorName || '', m.replacement) : undefined;
        survivedMutants.push({
          file,
          line: m.location?.start?.line ?? 1,
          mutatorName: m.mutatorName || 'Mutation',
          replacement: m.replacement,
          status,
          ...(eqNote ? { potentiallyEquivalent: true, equivalenceNote: eqNote } : {}),
        });
      }
    }
  }

  const detected = killedCount + timeoutCount;
  const total = detected + survivedCount + noCoverageCount;
  const mutationScorePercent = total > 0 ? Number(((detected / total) * 100).toFixed(1)) : null;

  return {
    mutationScorePercent,
    killedCount,
    survivedCount,
    noCoverageCount,
    timeoutCount,
    survivedMutants: survivedMutants.slice(0, 60),
  };
}

export function parseMutmutOutput(output: string): {
  killedCount: number;
  survivedCount: number;
  timeoutCount: number;
  survivedMutants: MutantFinding[];
  mutationScorePercent: number | null;
} {
  const survivedMutants: MutantFinding[] = [];
  let killedCount = 0;
  let survivedCount = 0;
  let timeoutCount = 0;

  const killedMatch = output.match(/Killed:\s*(\d+)/i);
  const survivedMatch = output.match(/Survived:\s*(\d+)/i);
  const timeoutMatch = output.match(/Timeout:\s*(\d+)/i);
  if (killedMatch) killedCount = Number(killedMatch[1]);
  if (survivedMatch) survivedCount = Number(survivedMatch[1]);
  if (timeoutMatch) timeoutCount = Number(timeoutMatch[1]);

  // Parse lines like: "src/calc.py:12 - Survived" or "survived: src/calc.py:12"
  for (const rawLine of output.split(/\r?\n/)) {
    const m = rawLine.match(/([a-zA-Z0-9_./\\-]+\.py):(\d+).*?\bSurvived\b/i);
    if (m) {
      survivedMutants.push({
        file: m[1].replace(/\\/g, '/'),
        line: Number(m[2]),
        mutatorName: 'mutmut',
        status: 'Survived',
      });
    }
  }

  const detected = killedCount + timeoutCount;
  const total = detected + survivedCount;
  const mutationScorePercent = total > 0 ? Number(((detected / total) * 100).toFixed(1)) : null;

  return {
    killedCount,
    survivedCount,
    timeoutCount,
    survivedMutants,
    mutationScorePercent,
  };
}

async function copyDirForIsolatedMutation(srcDir: string, destDir: string): Promise<void> {
  await fs.mkdir(destDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (['.git', 'node_modules', 'dist', 'out', 'out-test', '.venv', 'venv', '__pycache__'].includes(entry.name)) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      // Never follow or copy symlinks out of the workspace into the mutation sandbox
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirForIsolatedMutation(srcPath, destPath);
    } else {
      await fs.copyFile(srcPath, destPath);
    }
  }
}

export async function runDiffScopedMutationTest(options: {
  rootDir: string;
  diffBase?: string;
  targetFiles?: string[];
  timeoutSeconds?: number;
  ctx?: ToolContext;
  execFn?: (cmd: string, cwd: string, timeoutMs: number, signal?: AbortSignal) => Promise<CommandResult>;
}): Promise<MutationTestReport | { error: string }> {
  const targetFiles =
    options.targetFiles && options.targetFiles.length > 0
      ? options.targetFiles
      : await getChangedMutatableFiles(options.rootDir, options.diffBase || 'HEAD');

  if (targetFiles.length === 0) {
    return {
      tool: 'none',
      installed: false,
      targetFiles: [],
      mutationScorePercent: null,
      killedCount: 0,
      survivedCount: 0,
      noCoverageCount: 0,
      timeoutCount: 0,
      survivedMutants: [],
      note: 'No changed source files found in git diff to mutate.',
    };
  }

  const engine = await detectMutationEngine(options.rootDir, targetFiles);
  if (!engine.installed || !engine.command) {
    return {
      tool: engine.tool,
      installed: false,
      targetFiles,
      mutationScorePercent: null,
      killedCount: 0,
      survivedCount: 0,
      noCoverageCount: 0,
      timeoutCount: 0,
      survivedMutants: [],
      note: engine.setupHint,
    };
  }

  if (options.ctx?.requestApproval) {
    const approved = await options.ctx.requestApproval({
      id: `${options.ctx.agentId}-mutate-${Date.now()}`,
      toolName: 'run_mutation_test',
      risk: 'exec',
      summary: `Run diff-scoped ${engine.tool} mutation tests on ${targetFiles.length} changed file(s)`,
      details: `${engine.command}\nFiles: ${targetFiles.join(', ')}`,
    });
    if (!approved) {
      return { error: `User declined running mutation tests (${engine.command}).` };
    }
  }

  const timeoutMs = Math.min(Math.max(Number(options.timeoutSeconds ?? 180), 15), 600) * 1000;
  const runner = options.execFn ?? runShellCommand;

  if (engine.tool === 'mutmut') {
    // Isolate mutmut in a temp copy so it never mutates files in the user's real workspace
    const tempCopy = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-mutmut-'));
    try {
      await copyDirForIsolatedMutation(options.rootDir, tempCopy);
      const runRes = await runner(engine.command, tempCopy, timeoutMs, options.ctx?.signal);
      const resultsRes = await runner('mutmut results', tempCopy, 15_000, options.ctx?.signal);
      const parsed = parseMutmutOutput(`${runRes.stdout}\n${resultsRes.stdout}`);
      return {
        tool: 'mutmut',
        installed: true,
        targetFiles,
        command: engine.command,
        mutationScorePercent: parsed.mutationScorePercent,
        killedCount: parsed.killedCount,
        survivedCount: parsed.survivedCount,
        noCoverageCount: 0,
        timeoutCount: parsed.timeoutCount,
        survivedMutants: parsed.survivedMutants,
      };
    } finally {
      await fs.rm(tempCopy, { recursive: true, force: true });
    }
  }

  // Stryker runs its own isolated sandbox (.stryker-tmp) without modifying source files
  const strykerRes = await runner(engine.command, options.rootDir, timeoutMs, options.ctx?.signal);
  const reportPaths = [
    path.join(options.rootDir, 'reports', 'mutation', 'mutation.json'),
    path.join(options.rootDir, 'reports', 'mutation', 'mutation-report.json'),
  ];
  for (const rp of reportPaths) {
    try {
      const jsonText = await fs.readFile(rp, 'utf8');
      const parsed = parseStrykerJsonReport(jsonText, options.rootDir);
      return {
        tool: 'stryker',
        installed: true,
        targetFiles,
        command: engine.command,
        ...parsed,
        ...(parsed.survivedCount > 0
          ? {
              note: 'Surviving mutants show assertions did not constrain those mutations (verify for equivalent mutants; does not prove a specific runtime bug by itself).',
            }
          : {}),
      };
    } catch {
      // Try next path
    }
  }

  return {
    tool: 'stryker',
    installed: true,
    targetFiles,
    command: engine.command,
    mutationScorePercent: null,
    killedCount: 0,
    survivedCount: 0,
    noCoverageCount: 0,
    timeoutCount: 0,
    survivedMutants: [],
    note: `Stryker finished (exit code ${strykerRes.exitCode}) without a JSON report at reports/mutation/mutation.json.`,
  };
}

export function createMutationTestingTools(): ToolDefinition[] {
  const tool: ToolDefinition = {
    risk: 'exec',
    declaration: {
      name: 'run_mutation_test',
      description:
        'Run diff-scoped mutation testing (Stryker for JS/TS or mutmut in an isolated temp copy for Python) strictly on files changed in git diff to identify weak tests where mutants survive.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          diffBase: { type: Type.STRING, description: 'Git ref to diff against (defaults to HEAD).' },
          targetFiles: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Optional relative paths of source files to mutate instead of auto-detecting from git diff.',
          },
          timeoutSeconds: { type: Type.INTEGER, description: 'Timeout in seconds (default 180).' },
        },
      },
    },
    execute: async (args, ctx) => {
      const targetFiles = Array.isArray(args.targetFiles)
        ? args.targetFiles.map(String).filter(Boolean)
        : undefined;
      const report = await runDiffScopedMutationTest({
        rootDir: ctx.rootDir,
        diffBase: typeof args.diffBase === 'string' && args.diffBase.trim() ? args.diffBase.trim() : undefined,
        targetFiles,
        timeoutSeconds: typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : undefined,
        ctx,
      });
      return { ...report };
    },
  };

  return [tool];
}
