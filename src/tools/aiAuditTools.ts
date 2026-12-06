import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import {
  extractPackageRoot,
  isPythonModuleDeclared,
  loadDeclaredNpmManifests,
  loadDeclaredPythonManifests,
  NODE_BUILTINS,
  type NpmWorkspaceManifests,
  type PythonWorkspaceManifests,
} from './dependencyResolver.js';
import { runGit } from './gitTools.js';
import { toWorkspaceRelative } from './pathUtils.js';
import { analyzeJsTsWithAst } from './tsAstAudit.js';
import type { ToolDefinition } from './types.js';

export type AuditCategory =
  | 'test_tampering'
  | 'vacuous_test'
  | 'hallucinated_dependency'
  | 'stub_placeholder'
  | 'swallowed_error'
  | 'secret_or_unsafe'
  | 'scope_creep'
  | 'coverage_regression'
  | 'claim_mismatch';

export type AuditScope = 'auto' | 'diff' | 'full';

export interface AuditFinding {
  category: AuditCategory;
  severity: 'high' | 'medium' | 'low';
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface AuditReport {
  effectiveScope: 'diff' | 'full';
  scannedFiles: number;
  totalFindings: number;
  countsByCategory: Record<AuditCategory, number>;
  findings: AuditFinding[];
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'out-test',
  '.venv',
  'venv',
  '__pycache__',
  '.next',
  'target',
  'build',
  'coverage',
]);

const SEVERITY_RANK: Record<AuditFinding['severity'], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

function isTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    /(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(test|spec)\.[jt]sx?$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.(py|go)$/.test(lower) ||
    /(^|\/)tests?\.rs$/.test(lower)
  );
}

function isFixtureFile(relPath: string): boolean {
  return /(^|\/)(fixtures?|mocks?|__fixtures__|__mocks__|testdata)\//i.test(relPath);
}

function isJsTsFile(relPath: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(relPath);
}

function isSourceCodeFile(relPath: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php)$/i.test(relPath);
}

async function listWorkspaceFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string) => {
    if (files.length >= 1000) {
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= 1000) {
        break;
      }
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        files.push(full);
      }
    }
  };
  await walk(rootDir);
  return files;
}

interface ParsedDiffInfo {
  hasDiff: boolean;
  changedFiles: Set<string>;
  addedLinesByFile: Map<string, Set<number>>;
  rawDiffLines: string[];
}

async function loadGitDiffInfo(rootDir: string, diffBase?: string): Promise<ParsedDiffInfo> {
  const empty: ParsedDiffInfo = {
    hasDiff: false,
    changedFiles: new Set(),
    addedLinesByFile: new Map(),
    rawDiffLines: [],
  };

  const diffArgs = diffBase ? ['diff', '-U0', diffBase] : ['diff', '-U0', 'HEAD'];
  let diffRes = await runGit(diffArgs, rootDir);
  if (!diffRes.ok && !diffBase) {
    diffRes = await runGit(['diff', '-U0', '--cached'], rootDir);
  }
  if (!diffRes.ok || !diffRes.stdout.trim()) {
    return empty;
  }

  const rawDiffLines = diffRes.stdout.split(/\r?\n/);
  const changedFiles = new Set<string>();
  const addedLinesByFile = new Map<string, Set<number>>();

  let currentFile = '';
  let newLineCursor = 0;

  for (const line of rawDiffLines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      changedFiles.add(currentFile);
      if (!addedLinesByFile.has(currentFile)) {
        addedLinesByFile.set(currentFile, new Set());
      }
      continue;
    }
    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      newLineCursor = Number(hunkMatch[1]);
      continue;
    }
    if (!currentFile || line.startsWith('---') || line.startsWith('+++')) {
      continue;
    }
    if (line.startsWith('+')) {
      addedLinesByFile.get(currentFile)?.add(newLineCursor);
      newLineCursor += 1;
    } else if (!line.startsWith('-')) {
      newLineCursor += 1;
    }
  }

  // Also include untracked source/test files as changed files
  const statusRes = await runGit(['status', '--porcelain=v1'], rootDir);
  if (statusRes.ok && statusRes.stdout.trim()) {
    for (const sLine of statusRes.stdout.split(/\r?\n/)) {
      if (sLine.startsWith('?? ')) {
        changedFiles.add(sLine.slice(3).trim());
      }
    }
  }

  return {
    hasDiff: changedFiles.size > 0,
    changedFiles,
    addedLinesByFile,
    rawDiffLines,
  };
}

function isPlaceholderSecret(value: string): boolean {
  return /(xxxx+|your[_-]|example|dummy|sample|placeholder|replace[_-]?me|changeme|<[^>]+>|test[_-]?key|0{6,})/i.test(
    value
  );
}

function redactSecret(match: string): string {
  if (match.length <= 8) {
    return '***';
  }
  return `${match.slice(0, 6)}...***`;
}

function scanPythonFile(
  relPath: string,
  content: string,
  pyInfo: PythonWorkspaceManifests,
  inTest: boolean,
  includeNoisyLine: (lineNum: number) => boolean,
  findings: AuditFinding[]
): void {
  const lines = content.split(/\r?\n/);

  // Identify lines protected by try / except (ImportError | ModuleNotFoundError)
  const optionalImportLines = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const tryMatch = lines[i].match(/^(\s*)try:\s*(?:#.*)?$/);
    if (!tryMatch) {
      continue;
    }
    const baseIndent = tryMatch[1].length;
    const blockLines: number[] = [];
    let hasImportErrorHandler = false;

    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      const trimmed = l.trim();
      if (!trimmed) {
        continue;
      }
      const indent = l.match(/^(\s*)/)?.[1].length ?? 0;
      if (indent < baseIndent) {
        break;
      }
      if (indent === baseIndent) {
        if (/^except\b.*(?:ImportError|ModuleNotFoundError)/.test(trimmed)) {
          hasImportErrorHandler = true;
          break;
        }
        if (/^(?:except|finally|else)\b/.test(trimmed)) {
          continue;
        }
        break;
      }
      blockLines.push(j + 1);
    }

    if (hasImportErrorHandler) {
      for (const ln of blockLines) {
        optionalImportLines.add(ln);
      }
    }
  }

  // Vacuous Python tests
  if (inTest) {
    const pyTestRegex = /^def\s+(test_[a-zA-Z0-9_]+)\s*\([^)]*\):/gm;
    let m: RegExpExecArray | null;
    while ((m = pyTestRegex.exec(content)) !== null) {
      const startLine = content.slice(0, m.index).split(/\r?\n/).length;
      const bodyLines: string[] = [];
      for (let idx = startLine; idx < lines.length; idx++) {
        const l = lines[idx];
        if (l.trim() && !/^\s+/.test(l)) {
          break;
        }
        bodyLines.push(l);
      }
      const body = bodyLines.join('\n');
      if (!/\b(assert|pytest\.raises|assertEqual|assertTrue|assertFalse|assertRaises|assertIn)\b/.test(body)) {
        findings.push({
          category: 'vacuous_test',
          severity: 'high',
          file: relPath,
          line: startLine,
          message: `Python test "${m[1]}" contains no assertions.`,
        });
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (inTest && /^\s*assert\s+True\s*(#.*)?$/.test(line)) {
      findings.push({
        category: 'vacuous_test',
        severity: 'high',
        file: relPath,
        line: lineNum,
        message: 'Tautological "assert True" always passes.',
        snippet: trimmed,
      });
    }

    // Swallowed exception
    if (/^\s*except(?:\s+[^:]+)?\s*:\s*(?:#.*)?$/.test(line)) {
      const next = lines[i + 1]?.trim() ?? '';
      if (/^pass\b/.test(next) || /^\.\.\.$/.test(next)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'high',
          file: relPath,
          line: lineNum,
          message: 'Python except block silently swallows exceptions with pass.',
          snippet: `${trimmed} -> ${next}`,
        });
      }
    }

    if (!inTest && includeNoisyLine(lineNum)) {
      if (/#\s*type:\s*ignore\b/.test(line)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'medium',
          file: relPath,
          line: lineNum,
          message: 'Type-checker suppression directive (# type: ignore).',
          snippet: trimmed,
        });
      }
      if (/\bNotImplementedError\b/.test(line)) {
        findings.push({
          category: 'stub_placeholder',
          severity: 'high',
          file: relPath,
          line: lineNum,
          message: 'Unimplemented NotImplementedError stub left in source code.',
          snippet: trimmed,
        });
      }
    }

    // Python dependency check
    if (pyInfo.hasManifest && !optionalImportLines.has(lineNum)) {
      const imp = line.match(/^\s*(?:from\s+([a-zA-Z0-9_]+)|import\s+([a-zA-Z0-9_]+))/);
      if (imp) {
        const mod = imp[1] || imp[2];
        if (mod && !isPythonModuleDeclared(mod, pyInfo.deps)) {
          findings.push({
            category: 'hallucinated_dependency',
            severity: 'high',
            file: relPath,
            line: lineNum,
            message: `Python module "${mod}" is not in stdlib, local workspace, or Python manifests.`,
            snippet: trimmed,
          });
        }
      }
    }
  }
}

function scanCommonSecretsAndComments(
  relPath: string,
  content: string,
  inTest: boolean,
  includeNoisyLine: (lineNum: number) => boolean,
  findings: AuditFinding[]
): void {
  const lines = content.split(/\r?\n/);
  const skipSecrets = isFixtureFile(relPath);

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i];
    const trimmed = line.trim();

    if (!skipSecrets) {
      const secretPatterns = [
        /\bAKIA[0-9A-Z]{16}\b/,
        /\bAIza[0-9A-Za-z_-]{35}\b/,
        /\bsk-[A-Za-z0-9]{20,}\b/,
        /\bghp_[A-Za-z0-9]{36}\b/,
        /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
      ];
      for (const pat of secretPatterns) {
        const m = line.match(pat);
        if (m && !isPlaceholderSecret(m[0])) {
          findings.push({
            category: 'secret_or_unsafe',
            severity: 'high',
            file: relPath,
            line: lineNum,
            message: `Potential hardcoded secret detected (${redactSecret(m[0])}).`,
          });
          break;
        }
      }

      if (
        !inTest &&
        /rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False/.test(line)
      ) {
        findings.push({
          category: 'secret_or_unsafe',
          severity: 'high',
          file: relPath,
          line: lineNum,
          message: 'TLS certificate verification is explicitly disabled.',
          snippet: trimmed,
        });
      }
    }

    if (!inTest && includeNoisyLine(lineNum)) {
      if (/@ts-ignore\b|@ts-nocheck\b/.test(line)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'medium',
          file: relPath,
          line: lineNum,
          message: 'TypeScript suppression directive (@ts-ignore/@ts-nocheck) hides type errors.',
          snippet: trimmed,
        });
      }
      if (/(?:\/\/|#)\s*(?:TODO|FIXME)\b/i.test(line)) {
        findings.push({
          category: 'stub_placeholder',
          severity: 'low',
          file: relPath,
          line: lineNum,
          message: 'Unresolved TODO/FIXME comment in new/changed code.',
          snippet: trimmed,
        });
      }
    }
  }
}

function scanJsTsAstFile(
  relPath: string,
  content: string,
  npmInfo: NpmWorkspaceManifests,
  inTest: boolean,
  includeNoisyLine: (lineNum: number) => boolean,
  findings: AuditFinding[]
): void {
  const ast = analyzeJsTsWithAst(relPath, content, { isTestFile: inTest });

  for (const vt of ast.vacuousTests) {
    findings.push({
      category: 'vacuous_test',
      severity: 'high',
      file: relPath,
      line: vt.line,
      message: `Test "${vt.name}" contains no assertions.`,
    });
  }

  for (const ta of ast.tautologicalAssertions) {
    findings.push({
      category: 'vacuous_test',
      severity: 'high',
      file: relPath,
      line: ta.line,
      message: 'Tautological assertion that always passes regardless of implementation.',
      snippet: ta.snippet,
    });
  }

  for (const ec of ast.emptyCatches) {
    findings.push({
      category: 'swallowed_error',
      severity: 'high',
      file: relPath,
      line: ec.line,
      message: 'Empty catch block silently swallows errors.',
      snippet: ec.snippet,
    });
  }

  if (!inTest) {
    for (const ut of ast.unimplementedThrows) {
      findings.push({
        category: 'stub_placeholder',
        severity: 'high',
        file: relPath,
        line: ut.line,
        message: 'Unimplemented stub exception left in source code.',
        snippet: ut.snippet,
      });
    }

    for (const ev of ast.evalCalls) {
      if (includeNoisyLine(ev.line)) {
        findings.push({
          category: 'secret_or_unsafe',
          severity: 'high',
          file: relPath,
          line: ev.line,
          message: 'Dynamic eval() call creates code-injection risk.',
          snippet: ev.snippet,
        });
      }
    }

    for (const aa of ast.asAnyCasts) {
      if (includeNoisyLine(aa.line)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'medium',
          file: relPath,
          line: aa.line,
          message: 'Unsafe "as any" cast bypasses TypeScript type safety.',
          snippet: aa.snippet,
        });
      }
    }
  }

  if (npmInfo.hasPackageJson) {
    for (const imp of ast.imports) {
      const spec = imp.specifier;
      if (spec.startsWith('.') || spec.startsWith('/')) {
        continue;
      }
      if (spec.startsWith('#') && [...npmInfo.internalImports].some((prefix) => spec.startsWith(prefix))) {
        continue;
      }
      if (npmInfo.aliasPrefixes.some((prefix) => spec.startsWith(prefix))) {
        continue;
      }
      const pkgRoot = extractPackageRoot(spec);
      if (NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(pkgRoot) || npmInfo.deps.has(pkgRoot)) {
        continue;
      }
      findings.push({
        category: 'hallucinated_dependency',
        severity: 'high',
        file: relPath,
        line: imp.line,
        message: `Imported package "${pkgRoot}" is not listed in any workspace package.json.`,
        snippet: spec,
      });
    }
  }
}

async function scanGitDiffQuality(
  rootDir: string,
  diffInfo: ParsedDiffInfo,
  findings: AuditFinding[],
  claim?: string
): Promise<void> {
  // 1. Tracked real .env files (excluding .env.example / .env.sample / .env.template)
  const trackedEnv = await runGit(['ls-files', '.env', '.env.*'], rootDir);
  if (trackedEnv.ok && trackedEnv.stdout.trim()) {
    for (const file of trackedEnv.stdout.split(/\r?\n/).filter(Boolean)) {
      if (/\.(?:example|sample|template)$/i.test(file)) {
        continue;
      }
      findings.push({
        category: 'secret_or_unsafe',
        severity: 'high',
        file,
        message: `Environment file "${file}" is tracked by Git.`,
      });
    }
  }

  if (!diffInfo.hasDiff) {
    return;
  }

  // 2. Test tampering across JS/TS, Python, Go, Rust
  let currentFile = '';
  const deletedTestsByFile = new Map<string, number>();
  const addedTestsByFile = new Map<string, number>();
  const deletedAssertsByFile = new Map<string, number>();
  const addedAssertsByFile = new Map<string, number>();
  const removedNormalized = new Set<string>();
  let totalAddedOrRemovedLines = 0;
  let whitespaceOnlyLines = 0;

  for (const line of diffInfo.rawDiffLines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!currentFile || line.startsWith('---') || line.startsWith('+++') || line.startsWith('@@')) {
      continue;
    }

    const inTest = isTestFile(currentFile);
    if (line.startsWith('+')) {
      totalAddedOrRemovedLines += 1;
      const added = line.slice(1);
      if (removedNormalized.has(added.replace(/\s+/g, ''))) {
        whitespaceOnlyLines += 1;
      }

      if (
        inTest &&
        (/\b(?:it|test|describe)\.skip\b|\bx(?:it|test|describe)\s*\(|\.(?:only)\s*\(/.test(added) ||
          /@pytest\.mark\.skip\b|@unittest\.skip\b|\bpytest\.skip\s*\(/.test(added) ||
          /\bt\.Skip(?:Now)?\s*\(/.test(added) ||
          /#\[ignore\b/.test(added))
      ) {
        findings.push({
          category: 'test_tampering',
          severity: 'high',
          file: currentFile,
          message: 'Diff adds a skipped/ignored test directive.',
          snippet: added.trim(),
        });
      }

      if (
        inTest &&
        /\b(?:it|test)\s*\(|^\s*def\s+test_|^\s*func\s+Test[A-Z]|#\[test\]/.test(added)
      ) {
        addedTestsByFile.set(currentFile, (addedTestsByFile.get(currentFile) ?? 0) + 1);
      }
      if (inTest && /\b(?:expect|assert|t\.(?:Error|Fatal))\b/.test(added)) {
        addedAssertsByFile.set(currentFile, (addedAssertsByFile.get(currentFile) ?? 0) + 1);
      }
      if (inTest && /\.(?:toBeTruthy|toBeDefined)\(\)/.test(added)) {
        findings.push({
          category: 'test_tampering',
          severity: 'medium',
          file: currentFile,
          message: 'Diff introduces a weak assertion (.toBeTruthy() / .toBeDefined()) in tests.',
          snippet: added.trim(),
        });
      }
    } else if (line.startsWith('-')) {
      totalAddedOrRemovedLines += 1;
      const removed = line.slice(1);
      removedNormalized.add(removed.replace(/\s+/g, ''));

      if (
        inTest &&
        /\b(?:it|test)\s*\(|^\s*def\s+test_|^\s*func\s+Test[A-Z]|#\[test\]/.test(removed)
      ) {
        deletedTestsByFile.set(currentFile, (deletedTestsByFile.get(currentFile) ?? 0) + 1);
      }
      if (inTest && /\b(?:expect|assert|t\.(?:Error|Fatal))\b/.test(removed)) {
        deletedAssertsByFile.set(currentFile, (deletedAssertsByFile.get(currentFile) ?? 0) + 1);
      }
    }
  }

  for (const [file, removedCount] of deletedTestsByFile.entries()) {
    const addedCount = addedTestsByFile.get(file) ?? 0;
    if (removedCount > addedCount) {
      findings.push({
        category: 'test_tampering',
        severity: 'high',
        file,
        message: `Git diff removed ${removedCount - addedCount} test case(s) without replacement.`,
      });
    }
  }

  for (const [file, removedAsserts] of deletedAssertsByFile.entries()) {
    const addedAsserts = addedAssertsByFile.get(file) ?? 0;
    if (removedAsserts > addedAsserts) {
      findings.push({
        category: 'test_tampering',
        severity: 'medium',
        file,
        message: `Git diff removed ${removedAsserts - addedAsserts} assertion(s) in test file.`,
      });
    }
  }

  // 3. Scope creep: lockfile churn without manifest edits, or mass whitespace reformatting
  const changed = [...diffInfo.changedFiles];
  const lockPairs: Array<{ lock: string; manifest: string }> = [
    { lock: 'package-lock.json', manifest: 'package.json' },
    { lock: 'yarn.lock', manifest: 'package.json' },
    { lock: 'pnpm-lock.yaml', manifest: 'package.json' },
    { lock: 'Cargo.lock', manifest: 'Cargo.toml' },
    { lock: 'poetry.lock', manifest: 'pyproject.toml' },
    { lock: 'uv.lock', manifest: 'pyproject.toml' },
  ];
  for (const pair of lockPairs) {
    const lockFile = changed.find((f) => f.endsWith(pair.lock));
    const manifestChanged = changed.some((f) => f.endsWith(pair.manifest));
    if (lockFile && !manifestChanged) {
      findings.push({
        category: 'scope_creep',
        severity: 'medium',
        file: lockFile,
        message: `Lockfile "${lockFile}" changed without modifying "${pair.manifest}".`,
      });
    }
  }

  if (totalAddedOrRemovedLines >= 30 && whitespaceOnlyLines / totalAddedOrRemovedLines >= 0.4) {
    findings.push({
      category: 'scope_creep',
      severity: 'low',
      file: '(git diff)',
      message: 'Large whitespace-only reformatting detected in diff, obscuring functional changes.',
    });
  }

  // 4. Coverage regression heuristic: source files added/changed with zero test files touched
  const changedSourceFiles = changed.filter((f) => isSourceCodeFile(f) && !isTestFile(f));
  const changedTestFiles = changed.filter((f) => isTestFile(f));
  if (changedSourceFiles.length > 0 && changedTestFiles.length === 0) {
    findings.push({
      category: 'coverage_regression',
      severity: 'low',
      file: changedSourceFiles[0],
      message: `${changedSourceFiles.length} source file(s) modified in diff with no accompanying test file changes.`,
    });
  }

  // 5. Claim-vs-reality check
  if (claim && claim.trim()) {
    if (/\b(?:added|wrote|updated|fixed)\s+tests?\b/i.test(claim) && changedTestFiles.length === 0) {
      findings.push({
        category: 'claim_mismatch',
        severity: 'high',
        file: '(claim check)',
        message: 'Claim states tests were added/updated, but no test files were modified in the diff.',
      });
    }
    const mentionedFiles = claim.match(/[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|go|rs)\b/g) ?? [];
    for (const mentioned of mentionedFiles) {
      if (!changed.some((c) => c === mentioned || c.endsWith(`/${mentioned}`))) {
        findings.push({
          category: 'claim_mismatch',
          severity: 'medium',
          file: mentioned,
          message: `Claim references "${mentioned}", which was not changed in the diff.`,
        });
      }
    }
  }
}

export async function auditWorkspaceForAiSlop(
  rootDir: string,
  options?: { diffBase?: string; scope?: AuditScope; claim?: string }
): Promise<AuditReport> {
  const absFiles = await listWorkspaceFiles(rootDir);
  const relFiles = absFiles.map((f) => toWorkspaceRelative(rootDir, f));

  const [npmInfo, pyInfo, diffInfo] = await Promise.all([
    loadDeclaredNpmManifests(rootDir, relFiles),
    loadDeclaredPythonManifests(rootDir, relFiles),
    loadGitDiffInfo(rootDir, options?.diffBase),
  ]);

  const requestedScope = options?.scope ?? 'auto';
  const effectiveScope: 'diff' | 'full' =
    requestedScope === 'full'
      ? 'full'
      : requestedScope === 'diff'
        ? 'diff'
        : diffInfo.hasDiff
          ? 'diff'
          : 'full';

  const findings: AuditFinding[] = [];
  let scannedFiles = 0;

  for (let i = 0; i < absFiles.length; i++) {
    const abs = absFiles[i];
    const rel = relFiles[i];
    if (!isSourceCodeFile(rel)) {
      continue;
    }
    if (effectiveScope === 'diff' && diffInfo.hasDiff && !diffInfo.changedFiles.has(rel)) {
      continue;
    }

    try {
      const stat = await fs.stat(abs);
      if (stat.size > 512 * 1024) {
        continue;
      }
      const content = await fs.readFile(abs, 'utf8');
      scannedFiles += 1;

      const inTest = isTestFile(rel);
      const addedLines = diffInfo.addedLinesByFile.get(rel);
      const includeNoisyLine = (lineNum: number): boolean => {
        if (effectiveScope === 'full' || !addedLines || addedLines.size === 0) {
          return true;
        }
        return addedLines.has(lineNum);
      };

      if (isJsTsFile(rel)) {
        scanJsTsAstFile(rel, content, npmInfo, inTest, includeNoisyLine, findings);
      } else if (rel.endsWith('.py')) {
        scanPythonFile(rel, content, pyInfo, inTest, includeNoisyLine, findings);
      }

      scanCommonSecretsAndComments(rel, content, inTest, includeNoisyLine, findings);
    } catch {
      // Skip unreadable files
    }
  }

  await scanGitDiffQuality(rootDir, diffInfo, findings, options?.claim);

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  const countsByCategory: Record<AuditCategory, number> = {
    test_tampering: 0,
    vacuous_test: 0,
    hallucinated_dependency: 0,
    stub_placeholder: 0,
    swallowed_error: 0,
    secret_or_unsafe: 0,
    scope_creep: 0,
    coverage_regression: 0,
    claim_mismatch: 0,
  };
  for (const f of findings) {
    countsByCategory[f.category] += 1;
  }

  return {
    effectiveScope,
    scannedFiles,
    totalFindings: findings.length,
    countsByCategory,
    findings: findings.slice(0, 120),
  };
}

export function createAiAuditTools(): ToolDefinition[] {
  const auditTool: ToolDefinition = {
    risk: 'read',
    declaration: {
      name: 'audit_ai_slop',
      description:
        'Run AST-aware + Git-diff detectors for AI-generated code issues: test tampering across JS/TS/Python/Go/Rust, vacuous tests, hallucinated dependencies, stubs, swallowed errors, redacted secrets, scope creep, coverage gaps, and claim-vs-reality mismatches.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          scope: {
            type: Type.STRING,
            description: '"auto" (default: diff-first when git changes exist), "diff", or "full" (full repo opt-in).',
          },
          diffBase: {
            type: Type.STRING,
            description: 'Optional Git ref to diff against (defaults to HEAD).',
          },
          claim: {
            type: Type.STRING,
            description: 'Optional agent/commit claim text to cross-check against actual git diff.',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      const rawScope = String(args.scope ?? 'auto');
      const scope: AuditScope =
        rawScope === 'diff' || rawScope === 'full' ? rawScope : 'auto';
      const diffBase = typeof args.diffBase === 'string' && args.diffBase.trim() ? args.diffBase.trim() : undefined;
      const claim = typeof args.claim === 'string' && args.claim.trim() ? args.claim.trim() : undefined;
      const report = await auditWorkspaceForAiSlop(ctx.rootDir, { diffBase, scope, claim });
      return { ...report };
    },
  };

  return [auditTool];
}
