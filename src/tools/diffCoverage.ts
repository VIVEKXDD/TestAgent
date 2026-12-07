import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { runShellCommand } from './commandTools.js';
import { runGit } from './gitTools.js';
import { toWorkspaceRelative } from './pathUtils.js';
import type { ToolContext, ToolDefinition } from './types.js';

export interface FileCoverageData {
  file: string;
  lineHits: Map<number, number>;
  uncoveredBranchLines: Set<number>;
  uncoveredFunctions: Array<{ name: string; line: number }>;
  totalTrackedLines: number;
  coveredTrackedLines: number;
}

export interface FileDiffCoverage {
  file: string;
  changedLinesTotal: number;
  changedLinesCovered: number;
  coveragePercent: number;
  uncoveredLines: number[];
  uncoveredBranchLines: number[];
  uncoveredFunctions: Array<{ name: string; line: number }>;
}

export interface DiffCoverageReport {
  coverageAvailable: boolean;
  coverageSource?: string;
  suggestedCoverageCommand?: string | null;
  diffBase: string;
  isStale?: boolean;
  staleReasons?: string[];
  totalChangedLines: number;
  coveredChangedLines: number;
  uncoveredChangedLines: number;
  diffCoveragePercent: number | null;
  overallCoveragePercent: number | null;
  baselineCoveragePercent?: number | null;
  coverageDeltaPercent?: number | null;
  coverageRegressed?: boolean;
  files: FileDiffCoverage[];
  note?: string;
}

function normalizeCoveragePath(rawPath: string, rootDir: string): string {
  const clean = rawPath.trim();
  if (path.isAbsolute(clean)) {
    return toWorkspaceRelative(rootDir, clean);
  }
  return clean.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function parseLcov(lcovText: string, rootDir: string): Map<string, FileCoverageData> {
  const result = new Map<string, FileCoverageData>();
  let current: FileCoverageData | null = null;
  const fnLines = new Map<string, number>();

  for (const rawLine of lcovText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('SF:')) {
      const file = normalizeCoveragePath(line.slice(3), rootDir);
      current = {
        file,
        lineHits: new Map(),
        uncoveredBranchLines: new Set(),
        uncoveredFunctions: [],
        totalTrackedLines: 0,
        coveredTrackedLines: 0,
      };
      fnLines.clear();
      continue;
    }

    if (!current) continue;

    if (line === 'end_of_record') {
      current.totalTrackedLines = current.lineHits.size;
      let covered = 0;
      for (const hits of current.lineHits.values()) {
        if (hits > 0) covered += 1;
      }
      current.coveredTrackedLines = covered;
      result.set(current.file, current);
      current = null;
      fnLines.clear();
      continue;
    }

    if (line.startsWith('FN:')) {
      const rest = line.slice(3);
      const comma = rest.indexOf(',');
      if (comma > 0) {
        const ln = Number(rest.slice(0, comma));
        const name = rest.slice(comma + 1);
        if (Number.isFinite(ln) && name) {
          fnLines.set(name, ln);
        }
      }
    } else if (line.startsWith('FNDA:')) {
      const rest = line.slice(5);
      const comma = rest.indexOf(',');
      if (comma > 0) {
        const hits = Number(rest.slice(0, comma));
        const name = rest.slice(comma + 1);
        if (hits === 0 && name) {
          const ln = fnLines.get(name) ?? 0;
          current.uncoveredFunctions.push({ name, line: ln });
        }
      }
    } else if (line.startsWith('DA:')) {
      const parts = line.slice(3).split(',');
      const ln = Number(parts[0]);
      const hits = Number(parts[1] ?? 0);
      if (Number.isFinite(ln)) {
        current.lineHits.set(ln, Math.max(current.lineHits.get(ln) ?? 0, hits));
      }
    } else if (line.startsWith('BRDA:')) {
      const parts = line.slice(5).split(',');
      const ln = Number(parts[0]);
      const taken = parts[3];
      if (Number.isFinite(ln) && (taken === '0' || taken === '-')) {
        current.uncoveredBranchLines.add(ln);
      }
    }
  }

  return result;
}

interface IstanbulFileEntry {
  path?: string;
  statementMap?: Record<string, { start?: { line?: number }; end?: { line?: number } }>;
  s?: Record<string, number>;
  fnMap?: Record<string, { name?: string; decl?: { start?: { line?: number } }; loc?: { start?: { line?: number } } }>;
  f?: Record<string, number>;
  branchMap?: Record<string, { loc?: { start?: { line?: number } }; line?: number }>;
  b?: Record<string, number[]>;
}

export function parseIstanbulCoverageJson(jsonText: string, rootDir: string): Map<string, FileCoverageData> {
  const result = new Map<string, FileCoverageData>();
  const parsed = JSON.parse(jsonText) as Record<string, IstanbulFileEntry>;

  for (const [key, entry] of Object.entries(parsed)) {
    const file = normalizeCoveragePath(entry.path || key, rootDir);
    const lineHits = new Map<number, number>();
    const uncoveredBranchLines = new Set<number>();
    const uncoveredFunctions: Array<{ name: string; line: number }> = [];

    if (entry.statementMap && entry.s) {
      for (const [id, loc] of Object.entries(entry.statementMap)) {
        const hits = Number(entry.s[id] ?? 0);
        const start = loc.start?.line ?? 0;
        const end = loc.end?.line ?? start;
        for (let ln = start; ln <= end; ln++) {
          if (ln > 0) {
            lineHits.set(ln, Math.max(lineHits.get(ln) ?? 0, hits));
          }
        }
      }
    }

    if (entry.fnMap && entry.f) {
      for (const [id, fn] of Object.entries(entry.fnMap)) {
        if ((entry.f[id] ?? 0) === 0) {
          const ln = fn.decl?.start?.line ?? fn.loc?.start?.line ?? 0;
          uncoveredFunctions.push({ name: fn.name || '(anonymous)', line: ln });
        }
      }
    }

    if (entry.branchMap && entry.b) {
      for (const [id, br] of Object.entries(entry.branchMap)) {
        const counts = entry.b[id] ?? [];
        if (counts.some((c) => c === 0)) {
          const ln = br.line ?? br.loc?.start?.line ?? 0;
          if (ln > 0) {
            uncoveredBranchLines.add(ln);
          }
        }
      }
    }

    let coveredTrackedLines = 0;
    for (const hits of lineHits.values()) {
      if (hits > 0) coveredTrackedLines += 1;
    }

    result.set(file, {
      file,
      lineHits,
      uncoveredBranchLines,
      uncoveredFunctions,
      totalTrackedLines: lineHits.size,
      coveredTrackedLines,
    });
  }

  return result;
}

export async function findCoverageArtifact(rootDir: string): Promise<{ path: string; format: 'lcov' | 'istanbul' } | null> {
  const candidates: Array<{ rel: string; format: 'lcov' | 'istanbul' }> = [
    { rel: 'coverage/lcov.info', format: 'lcov' },
    { rel: 'lcov.info', format: 'lcov' },
    { rel: '.coverage.lcov', format: 'lcov' },
    { rel: 'coverage/coverage-final.json', format: 'istanbul' },
  ];
  for (const c of candidates) {
    try {
      await fs.access(path.join(rootDir, c.rel));
      return { path: c.rel, format: c.format };
    } catch {
      // Next candidate
    }
  }
  return null;
}

export async function detectCoverageCommand(rootDir: string): Promise<string | null> {
  try {
    const raw = await fs.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string>; devDependencies?: Record<string, string> };
    if (pkg.scripts?.coverage) {
      return 'npm run coverage';
    }
    if (pkg.devDependencies?.vitest || pkg.scripts?.test?.includes('vitest')) {
      return 'npx vitest run --coverage --coverage.reporter=lcov';
    }
    if (pkg.devDependencies?.jest || pkg.scripts?.test?.includes('jest')) {
      return 'npx jest --coverage --coverageReporters=lcov';
    }
    if (pkg.devDependencies?.c8) {
      return 'npx c8 --reporter=lcov npm test';
    }
  } catch {
    // Ignore
  }

  for (const pyMarker of ['pytest.ini', 'pyproject.toml']) {
    try {
      await fs.access(path.join(rootDir, pyMarker));
      return 'pytest --cov --cov-report=lcov:coverage/lcov.info';
    } catch {
      // Ignore
    }
  }

  return null;
}

function overallPercentFromMap(covMap: Map<string, FileCoverageData>): number | null {
  let total = 0;
  let covered = 0;
  for (const entry of covMap.values()) {
    total += entry.totalTrackedLines;
    covered += entry.coveredTrackedLines;
  }
  if (total === 0) return null;
  return Number(((covered / total) * 100).toFixed(1));
}

function isSourceNonTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (/(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) || /\.(test|spec)\.[jt]sx?$/.test(lower)) {
    return false;
  }
  if (/(^|\/)test_[^/]+\.py$|_test\.(py|go)$/.test(lower)) {
    return false;
  }
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php)$/i.test(relPath);
}

async function getChangedLinesByFile(rootDir: string, diffBase: string): Promise<Map<string, Set<number>>> {
  const changed = new Map<string, Set<number>>();
  const diffRes = await runGit(['diff', '-U0', diffBase], rootDir);

  if (diffRes.ok && diffRes.stdout.trim()) {
    let currentFile = '';
    let newLine = 0;
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice(6).trim();
        if (!changed.has(currentFile)) {
          changed.set(currentFile, new Set());
        }
        continue;
      }
      const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hunk) {
        newLine = Number(hunk[1]);
        continue;
      }
      if (!currentFile || line.startsWith('---') || line.startsWith('+++')) continue;
      if (line.startsWith('+')) {
        changed.get(currentFile)?.add(newLine);
        newLine += 1;
      } else if (!line.startsWith('-')) {
        newLine += 1;
      }
    }
  }

  const statusRes = await runGit(['status', '--porcelain=v1'], rootDir);
  if (statusRes.ok && statusRes.stdout.trim()) {
    for (const sLine of statusRes.stdout.split(/\r?\n/)) {
      if (!sLine.startsWith('?? ')) continue;
      const rel = sLine.slice(3).trim();
      if (!isSourceNonTestFile(rel)) continue;
      try {
        const content = await fs.readFile(path.join(rootDir, rel), 'utf8');
        const lineCount = content.split(/\r?\n/).length;
        const set = new Set<number>();
        for (let ln = 1; ln <= lineCount; ln++) set.add(ln);
        changed.set(rel, set);
      } catch {
        // Ignore
      }
    }
  }

  return changed;
}

export async function computeDiffCoverage(
  rootDir: string,
  options?: {
    diffBase?: string;
    coverageFile?: string;
    baselineCoverageFile?: string;
    runCoverage?: boolean;
    coverageCommand?: string;
    ctx?: ToolContext;
  }
): Promise<DiffCoverageReport> {
  const diffBase = options?.diffBase || 'HEAD';
  const suggestedCoverageCommand = await detectCoverageCommand(rootDir);

  if (options?.runCoverage) {
    const cmd = options.coverageCommand?.trim() || suggestedCoverageCommand;
    if (!cmd) {
      return {
        coverageAvailable: false,
        suggestedCoverageCommand: null,
        diffBase,
        totalChangedLines: 0,
        coveredChangedLines: 0,
        uncoveredChangedLines: 0,
        diffCoveragePercent: null,
        overallCoveragePercent: null,
        files: [],
        note: 'Could not auto-detect a coverage command. Provide coverageCommand or generate coverage/lcov.info.',
      };
    }

    if (options.ctx?.requestApproval) {
      const approved = await options.ctx.requestApproval({
        id: `${options.ctx.agentId}-cov-${Date.now()}`,
        toolName: 'check_diff_coverage',
        risk: 'exec',
        summary: `Run coverage command: ${cmd}`,
      });
      if (!approved) {
        return {
          coverageAvailable: false,
          suggestedCoverageCommand: cmd,
          diffBase,
          totalChangedLines: 0,
          coveredChangedLines: 0,
          uncoveredChangedLines: 0,
          diffCoveragePercent: null,
          overallCoveragePercent: null,
          files: [],
          note: `User declined running coverage command (${cmd}).`,
        };
      }
    }

    await runShellCommand(cmd, rootDir, 120_000, options.ctx?.signal);
  }

  let artifact: { path: string; format: 'lcov' | 'istanbul' } | null = null;
  if (options?.coverageFile) {
    const fmt = options.coverageFile.endsWith('.json') ? 'istanbul' : 'lcov';
    artifact = { path: options.coverageFile, format: fmt };
  } else {
    artifact = await findCoverageArtifact(rootDir);
  }

  if (!artifact) {
    return {
      coverageAvailable: false,
      suggestedCoverageCommand,
      diffBase,
      totalChangedLines: 0,
      coveredChangedLines: 0,
      uncoveredChangedLines: 0,
      diffCoveragePercent: null,
      overallCoveragePercent: null,
      files: [],
      note: suggestedCoverageCommand
        ? `No coverage report found (looked for coverage/lcov.info or coverage/coverage-final.json). Run "${suggestedCoverageCommand}" or pass runCoverage=true.`
        : 'No coverage report found (looked for coverage/lcov.info or coverage/coverage-final.json).',
    };
  }

  const covFullPath = path.join(rootDir, artifact.path);
  const [rawCov, covStat] = await Promise.all([
    fs.readFile(covFullPath, 'utf8'),
    fs.stat(covFullPath),
  ]);
  const covMap =
    artifact.format === 'istanbul'
      ? parseIstanbulCoverageJson(rawCov, rootDir)
      : parseLcov(rawCov, rootDir);

  const staleReasons: string[] = [];
  const [headCommitRes, covCommitRes, covStatusRes] = await Promise.all([
    runGit(['log', '-1', '--format=%H|%ct'], rootDir),
    runGit(['log', '-1', '--format=%H|%ct', '--', artifact.path], rootDir),
    runGit(['status', '--porcelain=v1', '--', artifact.path], rootDir),
  ]);

  if (
    headCommitRes.ok &&
    covCommitRes.ok &&
    covCommitRes.stdout.trim() &&
    covStatusRes.ok &&
    !covStatusRes.stdout.trim()
  ) {
    const [headHash, headEpochStr] = headCommitRes.stdout.trim().split('|');
    const [covHash, covEpochStr] = covCommitRes.stdout.trim().split('|');
    const headEpoch = Number(headEpochStr) || 0;
    const covEpoch = Number(covEpochStr) || 0;
    if (headHash && covHash && headHash !== covHash && headEpoch >= covEpoch) {
      staleReasons.push(
        `${artifact.path} was last committed at ${covHash.slice(0, 7)}, older than HEAD ${headHash.slice(0, 7)}.`
      );
    }
  }

  const overallCoveragePercent = overallPercentFromMap(covMap);

  let baselineCoveragePercent: number | null = null;
  let coverageDeltaPercent: number | null = null;
  let coverageRegressed: boolean | undefined;

  if (options?.baselineCoverageFile) {
    try {
      const baseRaw = await fs.readFile(path.join(rootDir, options.baselineCoverageFile), 'utf8');
      const baseMap = options.baselineCoverageFile.endsWith('.json')
        ? parseIstanbulCoverageJson(baseRaw, rootDir)
        : parseLcov(baseRaw, rootDir);
      baselineCoveragePercent = overallPercentFromMap(baseMap);
    } catch {
      // Ignore missing baseline
    }
  } else {
    const gitBaseCov = await runGit(['show', `${diffBase}:${artifact.path}`], rootDir);
    if (gitBaseCov.ok && gitBaseCov.stdout.trim()) {
      try {
        const baseMap =
          artifact.format === 'istanbul'
            ? parseIstanbulCoverageJson(gitBaseCov.stdout, rootDir)
            : parseLcov(gitBaseCov.stdout, rootDir);
        baselineCoveragePercent = overallPercentFromMap(baseMap);
      } catch {
        // Ignore malformed git baseline coverage
      }
    }
  }

  if (overallCoveragePercent !== null && baselineCoveragePercent !== null) {
    coverageDeltaPercent = Number((overallCoveragePercent - baselineCoveragePercent).toFixed(1));
    coverageRegressed = coverageDeltaPercent < 0;
  }

  const changedLinesMap = await getChangedLinesByFile(rootDir, diffBase);
  const files: FileDiffCoverage[] = [];
  let totalChangedLines = 0;
  let coveredChangedLines = 0;

  for (const [file, changedLines] of changedLinesMap.entries()) {
    if (!isSourceNonTestFile(file)) continue;
    try {
      const fileFullPath = path.join(rootDir, file);
      const [fileStat, fileContent] = await Promise.all([
        fs.stat(fileFullPath),
        fs.readFile(fileFullPath, 'utf8'),
      ]);
      if (fileStat.mtimeMs > covStat.mtimeMs + 50) {
        staleReasons.push(`${file} was modified after ${artifact.path} was generated.`);
      }
      const covForCheck = covMap.get(file);
      if (covForCheck && covForCheck.lineHits.size > 0) {
        const actualLineCount = fileContent.split(/\r?\n/).length;
        const maxCovLine = Math.max(...covForCheck.lineHits.keys());
        if (maxCovLine > actualLineCount) {
          staleReasons.push(
            `${file} has ${actualLineCount} lines, fewer than coverage line ${maxCovLine}.`
          );
        }
      }
    } catch {
      // Ignore deleted or unreadable files
    }
    const cov = covMap.get(file);
    if (!cov) continue;

    const trackedChanged: number[] = [];
    const uncoveredLines: number[] = [];
    let coveredHere = 0;

    for (const ln of [...changedLines].sort((a, b) => a - b)) {
      if (!cov.lineHits.has(ln)) continue;
      trackedChanged.push(ln);
      if ((cov.lineHits.get(ln) ?? 0) > 0) {
        coveredHere += 1;
      } else {
        uncoveredLines.push(ln);
      }
    }

    if (trackedChanged.length === 0) continue;

    const uncoveredBranchLines = [...cov.uncoveredBranchLines]
      .filter((ln) => changedLines.has(ln))
      .sort((a, b) => a - b);
    const uncoveredFunctions = cov.uncoveredFunctions.filter(
      (fn) => fn.line === 0 || changedLines.has(fn.line)
    );

    totalChangedLines += trackedChanged.length;
    coveredChangedLines += coveredHere;

    files.push({
      file,
      changedLinesTotal: trackedChanged.length,
      changedLinesCovered: coveredHere,
      coveragePercent: Number(((coveredHere / trackedChanged.length) * 100).toFixed(1)),
      uncoveredLines,
      uncoveredBranchLines,
      uncoveredFunctions,
    });
  }

  files.sort((a, b) => a.coveragePercent - b.coveragePercent);

  const uncoveredChangedLines = totalChangedLines - coveredChangedLines;
  const diffCoveragePercent =
    totalChangedLines > 0 ? Number(((coveredChangedLines / totalChangedLines) * 100).toFixed(1)) : null;

  const isStale = staleReasons.length > 0;
  return {
    coverageAvailable: true,
    coverageSource: artifact.path,
    suggestedCoverageCommand,
    diffBase,
    isStale,
    ...(isStale ? { staleReasons, note: `Coverage report may be stale: ${staleReasons.join(' ')}` } : {}),
    totalChangedLines,
    coveredChangedLines,
    uncoveredChangedLines,
    diffCoveragePercent,
    overallCoveragePercent,
    ...(baselineCoveragePercent !== null ? { baselineCoveragePercent } : {}),
    ...(coverageDeltaPercent !== null ? { coverageDeltaPercent, coverageRegressed } : {}),
    files,
  };
}

export function createDiffCoverageTools(): ToolDefinition[] {
  const tool: ToolDefinition = {
    risk: 'exec',
    declaration: {
      name: 'check_diff_coverage',
      description:
        'Check test coverage specifically on changed/added lines and functions in git diff using existing LCOV/Istanbul coverage reports (or optionally running a coverage command with user approval).',
      parameters: {
        type: Type.OBJECT,
        properties: {
          diffBase: { type: Type.STRING, description: 'Git ref to diff against (defaults to HEAD).' },
          coverageFile: { type: Type.STRING, description: 'Optional relative path to lcov.info or coverage-final.json.' },
          runCoverage: {
            type: Type.BOOLEAN,
            description: 'If true, runs the project coverage command first (requires user approval).',
          },
          coverageCommand: { type: Type.STRING, description: 'Optional override coverage command.' },
        },
      },
    },
    execute: async (args, ctx) => {
      const report = await computeDiffCoverage(ctx.rootDir, {
        diffBase: typeof args.diffBase === 'string' && args.diffBase.trim() ? args.diffBase.trim() : undefined,
        coverageFile:
          typeof args.coverageFile === 'string' && args.coverageFile.trim() ? args.coverageFile.trim() : undefined,
        runCoverage: Boolean(args.runCoverage),
        coverageCommand:
          typeof args.coverageCommand === 'string' && args.coverageCommand.trim()
            ? args.coverageCommand.trim()
            : undefined,
        ctx,
      });
      return { ...report };
    },
  };

  return [tool];
}
