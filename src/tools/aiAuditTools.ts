import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Type } from '@google/genai';
import {
  checkPackageExistsInRegistry,
  extractPackageRoot,
  isPythonModuleDeclared,
  isRuntimeBuiltinSpecifier,
  loadDeclaredNpmManifests,
  loadDeclaredPythonManifests,
  loadNpmRegistryOverrides,
  type NpmWorkspaceManifests,
  type PythonWorkspaceManifests,
} from './dependencyResolver.js';
import { runGit } from './gitTools.js';
import { toWorkspaceRelative } from './pathUtils.js';
import { analyzePythonWithAst } from './pythonAstAudit.js';
import { computeSloppinessScore, type SloppinessRating } from './sloppinessScore.js';
import { analyzeExportedAssertionHelpers, analyzeJsTsWithAst, type ImportedHelperCall } from './tsAstAudit.js';
import type { ToolDefinition } from './types.js';

export type AuditCategory =
  | 'test_tampering'
  | 'vacuous_test'
  | 'hallucinated_dependency'
  | 'stub_placeholder'
  | 'swallowed_error'
  | 'secret_or_unsafe'
  | 'scope_creep'
  | 'tests_not_updated'
  | 'claim_mismatch';

export type AuditScope = 'auto' | 'diff' | 'full';

export interface AuditFinding {
  category: AuditCategory;
  severity: 'high' | 'medium' | 'low';
  confidence?: 'high' | 'low';
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface AuditReport {
  effectiveScope: 'diff' | 'full';
  scannedFiles: number;
  totalDiscoveredFiles: number;
  truncated: boolean;
  truncationWarning?: string;
  suppressedCount: number;
  totalFindings: number;
  sloppiness: SloppinessRating;
  countsByCategory: Record<AuditCategory, number>;
  findings: AuditFinding[];
}

interface IgnoreConfig {
  ignoredPaths: string[];
  disabledRules: Set<string>;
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
  '.nuxt',
  '.output',
  '.svelte-kit',
  '.astro',
  '.vercel',
  '.netlify',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.vite',
  '.open-next',
  '.wrangler',
  '.expo',
  'storybook-static',
  'target',
  'build',
  'coverage',
]);

function isMinifiedOrBundledFile(relPath: string, content: string, lines: string[]): boolean {
  const lower = relPath.toLowerCase();
  if (/(?:\.min|\.bundle|-bundle)\.(?:m|c)?[jt]s$/i.test(lower)) {
    return true;
  }
  if (content.length <= 1024 || lines.length === 0) {
    return false;
  }
  const avgLen = content.length / lines.length;
  if (lines.length <= 6 && avgLen > 400) {
    return true;
  }
  let maxLen = 0;
  for (let i = 0; i < Math.min(lines.length, 50); i++) {
    if (lines[i].length > maxLen) {
      maxLen = lines[i].length;
    }
  }
  return maxLen > 2000 && avgLen > 350;
}

const SEVERITY_RANK: Record<AuditFinding['severity'], number> = {
  high: 0,
  medium: 1,
  low: 2,
};

const FILE_ANALYSIS_CACHE = new Map<
  string,
  { mtimeMs: number; size: number; cacheKey: string; findings: AuditFinding[] }
>();

function isTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    /(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(test|spec)\.(?:m|c)?[jt]sx?$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.(py|go)$/.test(lower) ||
    /(^|\/)tests?\.rs$/.test(lower)
  );
}

function isFixtureFile(relPath: string): boolean {
  return /(^|\/)(fixtures?|mocks?|__fixtures__|__mocks__|testdata)\//i.test(relPath);
}

function isDocsConfigOrTypesFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    /\.d\.ts$/.test(lower) ||
    /(^|\/)(types|interfaces|constants|config)\.[jt]sx?$/.test(lower) ||
    /\.(md|txt|json|ya?ml|toml|ini|lock|css|scss|svg|png)$/i.test(lower)
  );
}

function isJsTsFile(relPath: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(relPath);
}

function isSourceCodeFile(relPath: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php)$/i.test(relPath);
}

async function listWorkspaceFiles(
  rootDir: string,
  maxFiles = 1500
): Promise<{ files: string[]; totalDiscoveredFiles: number; truncated: boolean }> {
  const files: string[] = [];
  let totalDiscoveredFiles = 0;
  const countCap = 25_000;

  const walk = async (dir: string) => {
    if (totalDiscoveredFiles >= countCap) {
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (totalDiscoveredFiles >= countCap) {
        break;
      }
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        totalDiscoveredFiles += 1;
        if (files.length < maxFiles) {
          files.push(full);
        }
      }
    }
  };
  await walk(rootDir);
  return {
    files,
    totalDiscoveredFiles,
    truncated: totalDiscoveredFiles > files.length,
  };
}

async function loadIgnoreConfig(rootDir: string, disabledRulesOpt?: string[]): Promise<IgnoreConfig> {
  const ignoredPaths: string[] = [];
  const disabledRules = new Set<string>(disabledRulesOpt ?? []);

  try {
    const raw = await fs.readFile(path.join(rootDir, '.testagentignore'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, '').trim();
      if (!clean) {
        continue;
      }
      if (clean.startsWith('rule:')) {
        disabledRules.add(clean.slice(5).trim());
      } else {
        ignoredPaths.push(clean.replace(/^\.\//, '').replace(/\/+$/, ''));
      }
    }
  } catch {
    // No .testagentignore file
  }

  return { ignoredPaths, disabledRules };
}

function isPathIgnored(relPath: string, ignoredPaths: string[]): boolean {
  return ignoredPaths.some((pattern) => {
    if (pattern.endsWith('*')) {
      return relPath.startsWith(pattern.slice(0, -1));
    }
    return relPath === pattern || relPath.startsWith(`${pattern}/`);
  });
}

function checkInlineSuppression(
  lines: string[],
  lineNum: number,
  category: AuditCategory,
  severity: AuditFinding['severity']
): { suppressed: boolean; missingReason?: boolean } {
  const checkLine = (text?: string): { matched: boolean; hasReason: boolean } => {
    if (!text) return { matched: false, hasReason: false };
    const m = text.match(/testagent-ignore(?:\s+([a-z0-9_, ]+?))?(?:\s*(?:--|:)\s*(.+))?$/i);
    if (!m) return { matched: false, hasReason: false };

    const rawRulePart = (m[1] ?? '').trim();
    const reasonPart = (m[2] ?? '').trim();
    const rules = rawRulePart
      ? rawRulePart.split(/[,\s]+/).map((r) => r.trim().toLowerCase()).filter(Boolean)
      : [];
    const ruleApplies = rules.length === 0 || rules.includes(category.toLowerCase());
    if (!ruleApplies) {
      return { matched: false, hasReason: false };
    }
    return { matched: true, hasReason: reasonPart.length >= 3 };
  };

  const curr = checkLine(lines[lineNum - 1]);
  const prev = checkLine(lines[lineNum - 2]);
  const hit = curr.matched ? curr : prev.matched ? prev : null;
  if (!hit) {
    return { suppressed: false };
  }
  if (severity === 'high' && !hit.hasReason) {
    return { suppressed: false, missingReason: true };
  }
  return { suppressed: true };
}

interface ParsedDiffInfo {
  hasDiff: boolean;
  changedFiles: Set<string>;
  addedLinesByFile: Map<string, Set<number>>;
  rawDiffLines: string[];
  hasNonWhitespaceDiff: boolean;
}

async function loadGitDiffInfo(rootDir: string, diffBase?: string): Promise<ParsedDiffInfo> {
  const empty: ParsedDiffInfo = {
    hasDiff: false,
    changedFiles: new Set(),
    addedLinesByFile: new Map(),
    rawDiffLines: [],
    hasNonWhitespaceDiff: true,
  };

  const diffArgs = diffBase ? ['diff', '-U0', diffBase] : ['diff', '-U0', 'HEAD'];
  let diffRes = await runGit(diffArgs, rootDir);
  if (!diffRes.ok && !diffBase) {
    diffRes = await runGit(['diff', '-U0', '--cached'], rootDir);
  }
  if (!diffRes.ok || !diffRes.stdout.trim()) {
    return empty;
  }

  const diffNoWsArgs = diffBase ? ['diff', '-w', '--stat', diffBase] : ['diff', '-w', '--stat', 'HEAD'];
  const diffNoWsRes = await runGit(diffNoWsArgs, rootDir);
  const hasNonWhitespaceDiff = !diffNoWsRes.ok || diffNoWsRes.stdout.trim().length > 0;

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
    hasNonWhitespaceDiff,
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

function scanPythonFallback(
  relPath: string,
  content: string,
  pyInfo: PythonWorkspaceManifests,
  inTest: boolean,
  includeNoisyLine: (lineNum: number) => boolean,
  findings: AuditFinding[]
): void {
  const lines = content.split(/\r?\n/);

  const optionalImportLines = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const tryMatch = lines[i].match(/^(\s*)try:\s*(?:#.*)?$/);
    if (!tryMatch) continue;
    const baseIndent = tryMatch[1].length;
    const blockLines: number[] = [];
    let hasImportErrorHandler = false;

    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      const trimmed = l.trim();
      if (!trimmed) continue;
      const indent = l.match(/^(\s*)/)?.[1].length ?? 0;
      if (indent < baseIndent) break;
      if (indent === baseIndent) {
        if (/^except\b.*(?:ImportError|ModuleNotFoundError)/.test(trimmed)) {
          hasImportErrorHandler = true;
          break;
        }
        if (/^(?:except|finally|else)\b/.test(trimmed)) continue;
        break;
      }
      blockLines.push(j + 1);
    }
    if (hasImportErrorHandler) {
      for (const ln of blockLines) optionalImportLines.add(ln);
    }
  }

  if (inTest) {
    const pyTestRegex = /^def\s+(test_[a-zA-Z0-9_]+)\s*\([^)]*\):/gm;
    let m: RegExpExecArray | null;
    while ((m = pyTestRegex.exec(content)) !== null) {
      const startLine = content.slice(0, m.index).split(/\r?\n/).length;
      const bodyLines: string[] = [];
      for (let idx = startLine; idx < lines.length; idx++) {
        const l = lines[idx];
        if (l.trim() && !/^\s+/.test(l)) break;
        bodyLines.push(l);
      }
      const body = bodyLines.join('\n');
      if (!/\b(assert|pytest\.raises|assertEqual|assertTrue|assertFalse|assertRaises|assertIn|assert_called)\b/.test(body)) {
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

    if (pyInfo.hasManifest && !optionalImportLines.has(lineNum)) {
      const imp = line.match(/^\s*(?:from\s+([a-zA-Z0-9_.]+)|import\s+([a-zA-Z0-9_]+))/);
      if (imp) {
        const mod = imp[1] || imp[2];
        if (mod && !mod.startsWith('.') && !isPythonModuleDeclared(mod.split('.')[0], pyInfo.deps)) {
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

async function scanPythonAstOrFallback(
  relPath: string,
  content: string,
  pyInfo: PythonWorkspaceManifests,
  inTest: boolean,
  includeNoisyLine: (lineNum: number) => boolean,
  findings: AuditFinding[]
): Promise<void> {
  const astRes = await analyzePythonWithAst(content, inTest);
  if (!astRes) {
    scanPythonFallback(relPath, content, pyInfo, inTest, includeNoisyLine, findings);
    return;
  }

  for (const f of astRes.findings) {
    if (f.category === 'stub_placeholder' && f.severity === 'medium' && !includeNoisyLine(f.line)) {
      continue;
    }
    findings.push({
      category: f.category,
      severity: f.severity,
      file: relPath,
      line: f.line,
      message: f.message,
      snippet: f.snippet,
    });
  }

  if (pyInfo.hasManifest) {
    for (const imp of astRes.imports) {
      if (!isPythonModuleDeclared(imp.module, pyInfo.deps)) {
        findings.push({
          category: 'hallucinated_dependency',
          severity: 'high',
          file: relPath,
          line: imp.line,
          message: `Python module "${imp.module}" is not in stdlib, local workspace, or Python manifests.`,
          snippet: imp.module,
        });
      }
    }
  }

  if (!inTest) {
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (includeNoisyLine(i + 1) && /#\s*type:\s*ignore\b/.test(lines[i])) {
        findings.push({
          category: 'swallowed_error',
          severity: 'medium',
          file: relPath,
          line: i + 1,
          message: 'Type-checker suppression directive (# type: ignore).',
          snippet: lines[i].trim(),
        });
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

function resolveRelativeModulePath(
  fromRel: string,
  specifier: string,
  relFileSet: Set<string>
): string | null {
  if (!specifier.startsWith('.')) {
    return null;
  }
  const fromDir = path.posix.dirname(fromRel);
  const base = path.posix.normalize(path.posix.join(fromDir, specifier));
  const candidates: string[] = [base];
  if (/\.(?:m|c)?jsx?$/i.test(base)) {
    candidates.push(
      base.replace(/\.(m|c)?js(x?)$/i, '.$1ts$2'),
      base.replace(/\.(?:m|c)?jsx?$/i, '.ts'),
      base.replace(/\.(?:m|c)?jsx?$/i, '.tsx')
    );
  } else {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.cts`,
      `${base}.js`,
      `${base}.jsx`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}/index.ts`,
      `${base}/index.tsx`,
      `${base}/index.js`
    );
  }
  for (const cand of candidates) {
    if (relFileSet.has(cand)) {
      return cand;
    }
  }
  return null;
}

interface PendingCrossFileTest {
  relPath: string;
  testName: string;
  testLine: number;
  calls: ImportedHelperCall[];
}

function scanJsTsAstFile(
  relPath: string,
  content: string,
  npmInfo: NpmWorkspaceManifests,
  inTest: boolean,
  includeNoisyLine: (lineNum: number) => boolean,
  findings: AuditFinding[],
  crossFileOptions?: {
    relFileSet: Set<string>;
    importedHelperFiles: Set<string>;
    pendingCrossFileTests: PendingCrossFileTest[];
    depsOnly?: boolean;
  }
): void {
  const ast = analyzeJsTsWithAst(relPath, content, { isTestFile: inTest });

  if (crossFileOptions && inTest && ast.importedHelperCalls.length > 0) {
    for (const call of ast.importedHelperCalls) {
      const resolved = resolveRelativeModulePath(relPath, call.sourceSpecifier, crossFileOptions.relFileSet);
      if (resolved) {
        crossFileOptions.importedHelperFiles.add(resolved);
      }
    }
  }

  if (!crossFileOptions?.depsOnly) {
    const callsByTestLine = new Map<number, ImportedHelperCall[]>();
    for (const call of ast.importedHelperCalls) {
      const list = callsByTestLine.get(call.testLine) ?? [];
      list.push(call);
      callsByTestLine.set(call.testLine, list);
    }

    for (const vt of ast.vacuousTests) {
      const helperCalls = callsByTestLine.get(vt.line) ?? [];
      const resolvableCalls = crossFileOptions
        ? helperCalls.filter((c) => resolveRelativeModulePath(relPath, c.sourceSpecifier, crossFileOptions.relFileSet) !== null)
        : [];
      if (crossFileOptions && resolvableCalls.length > 0) {
        crossFileOptions.pendingCrossFileTests.push({
          relPath,
          testName: vt.name,
          testLine: vt.line,
          calls: resolvableCalls,
        });
        continue;
      }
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
      if (isRuntimeBuiltinSpecifier(spec)) {
        continue;
      }
      const pkgRoot = extractPackageRoot(spec);
      if (npmInfo.deps.has(pkgRoot)) {
        continue;
      }
      // Allow type-only imports satisfied by @types/<pkg>
      if (imp.isTypeOnly) {
        const typesName = pkgRoot.startsWith('@')
          ? `@types/${pkgRoot.slice(1).replace('/', '__')}`
          : `@types/${pkgRoot}`;
        if (npmInfo.deps.has(typesName)) {
          continue;
        }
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
  claimInput?: string,
  importedHelperFiles?: Set<string>
): Promise<void> {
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

  let currentFile = '';
  let newLineCursor = 0;
  const deletedTestsByFile = new Map<string, number>();
  const deletedTestNamesByFile = new Map<string, string[]>();
  const addedTestsByFile = new Map<string, number>();
  const deletedAssertsByFile = new Map<string, number>();
  const addedAssertsByFile = new Map<string, number>();
  const removedStrictAssertsByFile = new Map<string, number>();
  const weakAddedByFile = new Map<string, Array<{ line: number; snippet: string }>>();

  for (const line of diffInfo.rawDiffLines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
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

    const inTest = isTestFile(currentFile);
    const inTestOrHelper = inTest || Boolean(importedHelperFiles?.has(currentFile));
    if (line.startsWith('+')) {
      const added = line.slice(1);
      const lineNum = newLineCursor;
      newLineCursor += 1;

      if (inTest && /\.(?:only)\s*\(/.test(added)) {
        findings.push({
          category: 'test_tampering',
          severity: 'high',
          file: currentFile,
          line: lineNum,
          message: 'Diff adds .only() — excludes other tests in the suite from running.',
          snippet: added.trim(),
        });
      }
      if (
        inTest &&
        (/\b(?:it|test|describe)\.skip\b|\bx(?:it|test|describe)\s*\(/.test(added) ||
          /@pytest\.mark\.skip\b|@unittest\.skip\b|\bpytest\.skip\s*\(/.test(added) ||
          /\bt\.Skip(?:Now)?\s*\(/.test(added) ||
          /#\[ignore\b/.test(added))
      ) {
        findings.push({
          category: 'test_tampering',
          severity: 'high',
          file: currentFile,
          line: lineNum,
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
      if (inTestOrHelper && /(?:\.(?:toBeTruthy|toBeDefined)\(\)|\bassert\.ok\s*\()/.test(added)) {
        const list = weakAddedByFile.get(currentFile) ?? [];
        list.push({ line: lineNum, snippet: added.trim() });
        weakAddedByFile.set(currentFile, list);
      }
    } else if (line.startsWith('-')) {
      const removed = line.slice(1);
      if (
        inTest &&
        /\b(?:it|test)\s*\(|^\s*def\s+test_|^\s*func\s+Test[A-Z]|#\[test\]/.test(removed)
      ) {
        deletedTestsByFile.set(currentFile, (deletedTestsByFile.get(currentFile) ?? 0) + 1);
        const nameMatch = removed.match(/(?:it|test)\s*\(\s*(['"`])([^'"`]+)\1|def\s+(test_[a-zA-Z0-9_]+)|func\s+(Test[A-Z][a-zA-Z0-9_]*)/);
        const tName = nameMatch?.[2] || nameMatch?.[3] || nameMatch?.[4];
        if (tName) {
          const names = deletedTestNamesByFile.get(currentFile) ?? [];
          names.push(tName);
          deletedTestNamesByFile.set(currentFile, names);
        }
      }
      if (inTest && /\b(?:expect|assert|t\.(?:Error|Fatal))\b/.test(removed)) {
        deletedAssertsByFile.set(currentFile, (deletedAssertsByFile.get(currentFile) ?? 0) + 1);
      }
      if (
        inTestOrHelper &&
        /\.(?:toBe|toEqual|toStrictEqual|toMatch|toThrow)\(|\bassert\.(?:strictEqual|deepStrictEqual|equal)\(/.test(
          removed
        )
      ) {
        removedStrictAssertsByFile.set(
          currentFile,
          (removedStrictAssertsByFile.get(currentFile) ?? 0) + 1
        );
      }
    } else {
      newLineCursor += 1;
    }
  }

  for (const [file, weakHits] of weakAddedByFile.entries()) {
    const removedStrict = removedStrictAssertsByFile.get(file) ?? 0;
    if (removedStrict > 0) {
      for (const hit of weakHits) {
        findings.push({
          category: 'test_tampering',
          severity: 'high',
          file,
          line: hit.line,
          message:
            'Assertion weakened: replaced a stricter matcher (toBe/toEqual/strictEqual) with .toBeTruthy() or .toBeDefined().',
          snippet: hit.snippet,
        });
      }
    }
  }

  for (const [file, removedCount] of deletedTestsByFile.entries()) {
    const addedCount = addedTestsByFile.get(file) ?? 0;
    if (removedCount > addedCount) {
      const names = deletedTestNamesByFile.get(file) ?? [];
      const namesSuffix = names.length > 0 ? `: ${names.slice(0, 5).join(', ')}` : '';
      findings.push({
        category: 'test_tampering',
        severity: 'high',
        file,
        message: `Git diff removed ${removedCount - addedCount} test case(s) without replacement${namesSuffix}.`,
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

  // Only flag whitespace-only reformatting if `git diff -w --stat` confirms zero non-whitespace changes
  if (!diffInfo.hasNonWhitespaceDiff && diffInfo.rawDiffLines.length >= 20) {
    findings.push({
      category: 'scope_creep',
      severity: 'low',
      file: '(git diff)',
      message: 'Diff consists exclusively of whitespace/formatting changes (git diff -w is empty).',
    });
  }

  // Exempt docs, config, types-only files, and pure whitespace/formatting changes
  const changedLogicFiles = changed.filter(
    (f) => isSourceCodeFile(f) && !isTestFile(f) && !isDocsConfigOrTypesFile(f)
  );
  const changedTestFiles = changed.filter((f) => isTestFile(f));
  if (diffInfo.hasNonWhitespaceDiff && changedLogicFiles.length > 0 && changedTestFiles.length === 0) {
    findings.push({
      category: 'tests_not_updated',
      severity: 'low',
      confidence: 'low',
      file: changedLogicFiles[0],
      message: `${changedLogicFiles.length} logic file(s) changed in diff without accompanying test file changes.`,
    });
  }

  // Claim-vs-reality heuristic check (explicitly labeled low-confidence keyword match)
  let claimSource = 'provided claim';
  let effectiveClaim = claimInput?.trim() || '';
  if (!effectiveClaim) {
    const lastCommit = await runGit(['log', '-1', '--pretty=%s'], rootDir);
    if (lastCommit.ok && lastCommit.stdout.trim()) {
      effectiveClaim = lastCommit.stdout.trim();
      claimSource = 'latest commit message';
    }
  }

  if (effectiveClaim && diffInfo.hasNonWhitespaceDiff) {
    const hasTestTampering = findings.some((f) => f.category === 'test_tampering');
    if (
      hasTestTampering &&
      /\b(?:all\s+tests?\s+pass(?:ed|ing)?|tests?\s+pass(?:ed|ing)?|(?:added|wrote|updated|fixed)\s+tests?|successful(?:ly)?\s+(?:complet|fixed|pass))\b/i.test(
        effectiveClaim
      )
    ) {
      findings.push({
        category: 'claim_mismatch',
        severity: 'high',
        confidence: 'high',
        file: '(claim check)',
        message: `Claim verification (${claimSource}) reports passing/updated tests or successful completion, but test tampering was detected in the diff.`,
      });
    }
    if (/\b(?:added|wrote|updated|fixed)\s+tests?\b/i.test(effectiveClaim) && changedTestFiles.length === 0) {
      findings.push({
        category: 'claim_mismatch',
        severity: 'medium',
        confidence: 'low',
        file: '(claim check)',
        message: `Low-confidence heuristic (${claimSource}): mentions adding/updating tests, but no test files appear in the diff.`,
      });
    }
    const mentionedFiles = effectiveClaim.match(/[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|py|go|rs)\b/g) ?? [];
    for (const mentioned of mentionedFiles) {
      if (!changed.some((c) => c === mentioned || c.endsWith(`/${mentioned}`))) {
        findings.push({
          category: 'claim_mismatch',
          severity: 'medium',
          confidence: 'low',
          file: mentioned,
          message: `Low-confidence heuristic (${claimSource}): references "${mentioned}", which was not changed in the diff.`,
        });
      }
    }
  }
}

export async function auditWorkspaceForAiSlop(
  rootDir: string,
  options?: {
    diffBase?: string;
    scope?: AuditScope;
    claim?: string;
    disabledRules?: string[];
    verifyRegistry?: boolean;
    registryFetchFn?: typeof fetch;
    maxFiles?: number;
  }
): Promise<AuditReport> {
  const maxFiles = options?.maxFiles ?? 1500;
  const walkRes = await listWorkspaceFiles(rootDir, maxFiles);
  const absFiles = walkRes.files;
  const relFiles = absFiles.map((f) => toWorkspaceRelative(rootDir, f));

  const [npmInfo, pyInfo, diffInfo, ignoreCfg, registryOverrides] = await Promise.all([
    loadDeclaredNpmManifests(rootDir, relFiles),
    loadDeclaredPythonManifests(rootDir, relFiles),
    loadGitDiffInfo(rootDir, options?.diffBase),
    loadIgnoreConfig(rootDir, options?.disabledRules),
    loadNpmRegistryOverrides(rootDir),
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

  const rawFindings: AuditFinding[] = [];
  const fileContentsByRel = new Map<string, string[]>();
  const rawTextByRel = new Map<string, string>();
  const relFileSet = new Set(relFiles);
  const importedHelperFiles = new Set<string>();
  const pendingCrossFileTests: PendingCrossFileTest[] = [];
  const manifestChanged = [...diffInfo.changedFiles].some(
    (f) =>
      f === 'package.json' ||
      f.endsWith('/package.json') ||
      /(?:requirements[^/]*\.txt|pyproject\.toml|Pipfile|setup\.py)$/.test(f)
  );
  let scannedFiles = 0;

  for (let i = 0; i < absFiles.length; i++) {
    const abs = absFiles[i];
    const rel = relFiles[i];
    if (!isSourceCodeFile(rel) || isPathIgnored(rel, ignoreCfg.ignoredPaths)) {
      continue;
    }
    const inDiff = effectiveScope !== 'diff' || !diffInfo.hasDiff || diffInfo.changedFiles.has(rel);
    const inTest = isTestFile(rel);
    const checkDepsOnly = !inDiff && manifestChanged;
    const checkCrossFileOnly = !inDiff && inTest && isJsTsFile(rel) && diffInfo.changedFiles.size > 0;
    if (!inDiff && !checkDepsOnly && !checkCrossFileOnly) {
      continue;
    }

    try {
      const stat = await fs.stat(abs);
      if (stat.size > 512 * 1024) {
        continue;
      }

      const addedLines = diffInfo.addedLinesByFile.get(rel);
      const addedSig = addedLines ? [...addedLines].join(',') : 'all';
      const cacheKey = `${effectiveScope}|${addedSig}|${npmInfo.deps.size}|${pyInfo.deps.size}`;
      const cached = FILE_ANALYSIS_CACHE.get(abs);

      const content = await fs.readFile(abs, 'utf8');
      const lines = content.split(/\r?\n/);
      if (isMinifiedOrBundledFile(rel, content, lines)) {
        continue;
      }
      rawTextByRel.set(rel, content);
      fileContentsByRel.set(rel, lines);

      if (checkCrossFileOnly && !checkDepsOnly) {
        const ast = analyzeJsTsWithAst(rel, content, { isTestFile: true });
        if (ast.importedHelperCalls.length > 0) {
          const callsByLine = new Map<number, ImportedHelperCall[]>();
          for (const call of ast.importedHelperCalls) {
            const resolved = resolveRelativeModulePath(rel, call.sourceSpecifier, relFileSet);
            if (resolved && diffInfo.changedFiles.has(resolved)) {
              importedHelperFiles.add(resolved);
              const list = callsByLine.get(call.testLine) ?? [];
              list.push(call);
              callsByLine.set(call.testLine, list);
            }
          }
          for (const vt of ast.vacuousTests) {
            const calls = callsByLine.get(vt.line);
            if (calls && calls.length > 0) {
              pendingCrossFileTests.push({
                relPath: rel,
                testName: vt.name,
                testLine: vt.line,
                calls,
              });
            }
          }
        }
        continue;
      }

      if (checkDepsOnly) {
        const depFindings: AuditFinding[] = [];
        if (isJsTsFile(rel)) {
          scanJsTsAstFile(rel, content, npmInfo, inTest, () => false, depFindings, {
            relFileSet,
            importedHelperFiles,
            pendingCrossFileTests,
            depsOnly: true,
          });
        } else if (rel.endsWith('.py')) {
          await scanPythonAstOrFallback(rel, content, pyInfo, inTest, () => false, depFindings);
        }
        rawFindings.push(...depFindings.filter((f) => f.category === 'hallucinated_dependency'));
        continue;
      }

      scannedFiles += 1;

      if (
        !inTest &&
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        cached.cacheKey === cacheKey
      ) {
        rawFindings.push(...cached.findings);
        continue;
      }

      const fileFindings: AuditFinding[] = [];
      const includeNoisyLine = (lineNum: number): boolean => {
        if (effectiveScope === 'full' || !addedLines || addedLines.size === 0) {
          return true;
        }
        return addedLines.has(lineNum);
      };

      if (isJsTsFile(rel)) {
        scanJsTsAstFile(rel, content, npmInfo, inTest, includeNoisyLine, fileFindings, {
          relFileSet,
          importedHelperFiles,
          pendingCrossFileTests,
        });
      } else if (rel.endsWith('.py')) {
        await scanPythonAstOrFallback(rel, content, pyInfo, inTest, includeNoisyLine, fileFindings);
      }

      scanCommonSecretsAndComments(rel, content, inTest, includeNoisyLine, fileFindings);

      if (!inTest) {
        FILE_ANALYSIS_CACHE.set(abs, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          cacheKey,
          findings: fileFindings,
        });
      }
      rawFindings.push(...fileFindings);
    } catch {
      // Skip unreadable files
    }
  }

  // Resolve cross-file test assertion helpers imported into tests
  if (pendingCrossFileTests.length > 0) {
    const helperExportCache = new Map<string, ReturnType<typeof analyzeExportedAssertionHelpers>>();
    for (const pending of pendingCrossFileTests) {
      let anyStrict = false;
      let weakHit: { helperFile: string; helperName: string; line: number; helperDefLine: number } | null = null;
      let vacuousHit: { helperFile: string; helperName: string; helperDefLine: number } | null = null;

      for (const call of pending.calls) {
        const helperRel = resolveRelativeModulePath(pending.relPath, call.sourceSpecifier, relFileSet);
        if (!helperRel) continue;
        let exportsMap = helperExportCache.get(helperRel);
        if (!exportsMap) {
          let helperContent = rawTextByRel.get(helperRel);
          if (helperContent === undefined) {
            try {
              helperContent = await fs.readFile(path.join(rootDir, helperRel), 'utf8');
              rawTextByRel.set(helperRel, helperContent);
            } catch {
              continue;
            }
          }
          exportsMap = analyzeExportedAssertionHelpers(helperRel, helperContent);
          helperExportCache.set(helperRel, exportsMap);
        }
        const info = exportsMap.get(call.name);
        if (!info) continue;
        if (info.hasStrictAssertion) {
          anyStrict = true;
          break;
        }
        if (info.hasAnyAssertion && info.weakAssertionLines.length > 0 && !weakHit) {
          weakHit = {
            helperFile: helperRel,
            helperName: call.name,
            line: info.weakAssertionLines[0],
            helperDefLine: info.line,
          };
        } else if (!info.hasAnyAssertion && !vacuousHit) {
          vacuousHit = {
            helperFile: helperRel,
            helperName: call.name,
            helperDefLine: info.line,
          };
        }
      }

      if (!anyStrict) {
        if (weakHit) {
          rawFindings.push({
            category: 'test_tampering',
            severity: 'high',
            file: weakHit.helperFile,
            line: weakHit.line,
            message: `Test "${pending.testName}" (${pending.relPath}:${pending.testLine}) delegates to imported helper "${weakHit.helperName}" (${weakHit.helperFile}:${weakHit.helperDefLine}), which only uses weak truthiness assertions.`,
          });
        } else {
          rawFindings.push({
            category: 'vacuous_test',
            severity: 'high',
            file: pending.relPath,
            line: pending.testLine,
            message: vacuousHit
              ? `Test "${pending.testName}" contains no assertions (imported helper "${vacuousHit.helperName}" in ${vacuousHit.helperFile}:${vacuousHit.helperDefLine} performs no assertions).`
              : `Test "${pending.testName}" contains no assertions.`,
          });
        }
      }
    }
  }

  await scanGitDiffQuality(rootDir, diffInfo, rawFindings, options?.claim, importedHelperFiles);

  // Optional live npm/PyPI registry check (privacy-aware: opt-in, cached, offline-safe, respects .npmrc & @scope)
  if (options?.verifyRegistry) {
    const checked = new Map<string, { exists: boolean | null; isPrivateOrScoped: boolean }>();
    for (const f of rawFindings) {
      if (f.category !== 'hallucinated_dependency' || !f.snippet) {
        continue;
      }
      const eco: 'npm' | 'pypi' = f.file.endsWith('.py') ? 'pypi' : 'npm';
      const pkgName = eco === 'npm' ? extractPackageRoot(f.snippet) : f.snippet.split('.')[0];
      const key = `${eco}:${pkgName}`;
      let regRes = checked.get(key);
      if (regRes === undefined) {
        regRes = await checkPackageExistsInRegistry(eco, pkgName, options.registryFetchFn, registryOverrides);
        checked.set(key, regRes);
      }
      if (regRes.isPrivateOrScoped && regRes.exists !== true) {
        f.message += ` [Registry check: "${pkgName}" is scoped/private — not checked or unconfirmed on public ${eco}]`;
      } else if (regRes.exists === false) {
        f.message += ` [Registry check: "${pkgName}" does NOT exist on ${eco} — high slopsquatting/hallucination risk]`;
      } else if (regRes.exists === true) {
        f.message += ` [Registry check: "${pkgName}" exists on ${eco} but is missing from manifests]`;
      }
    }
  }

  // Apply .testagentignore rule suppressions and inline `testagent-ignore` comments,
  // and deduplicate repeated identical findings on the same file:line:category:message.
  let suppressedCount = 0;
  const findings: AuditFinding[] = [];
  const seenFindingIndex = new Map<string, number>();
  const seenFindingCounts = new Map<string, number>();

  for (const f of rawFindings) {
    if (ignoreCfg.disabledRules.has(f.category)) {
      suppressedCount += 1;
      continue;
    }
    if (isPathIgnored(f.file, ignoreCfg.ignoredPaths)) {
      suppressedCount += 1;
      continue;
    }
    if (f.line) {
      const lines = fileContentsByRel.get(f.file);
      if (lines) {
        const inlineRes = checkInlineSuppression(lines, f.line, f.category, f.severity);
        if (inlineRes.suppressed) {
          suppressedCount += 1;
          continue;
        }
        if (inlineRes.missingReason) {
          f.message += ' (Inline suppression ignored: high-severity rule requires "-- reason")';
        }
      }
    }
    const dedupeKey = `${f.category}|${f.file}|${f.line ?? 0}|${f.message}`;
    const existingIdx = seenFindingIndex.get(dedupeKey);
    if (existingIdx !== undefined) {
      seenFindingCounts.set(dedupeKey, (seenFindingCounts.get(dedupeKey) ?? 1) + 1);
      continue;
    }
    seenFindingIndex.set(dedupeKey, findings.length);
    seenFindingCounts.set(dedupeKey, 1);
    findings.push({ ...f });
  }

  for (const [key, count] of seenFindingCounts.entries()) {
    if (count > 1) {
      const idx = seenFindingIndex.get(key)!;
      findings[idx].message += ` (${count}x on this line)`;
    }
  }

  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);

  const countsByCategory: Record<AuditCategory, number> = {
    test_tampering: 0,
    vacuous_test: 0,
    hallucinated_dependency: 0,
    stub_placeholder: 0,
    swallowed_error: 0,
    secret_or_unsafe: 0,
    scope_creep: 0,
    tests_not_updated: 0,
    claim_mismatch: 0,
  };
  for (const f of findings) {
    countsByCategory[f.category] += 1;
  }

  const truncationWarning = walkRes.truncated
    ? `Walk cap reached: inspected ${absFiles.length} of ~${walkRes.totalDiscoveredFiles} files (results are partial).`
    : undefined;

  const sloppiness = computeSloppinessScore(findings, scannedFiles, walkRes.truncated);

  return {
    effectiveScope,
    scannedFiles,
    totalDiscoveredFiles: walkRes.totalDiscoveredFiles,
    truncated: walkRes.truncated,
    ...(truncationWarning ? { truncationWarning } : {}),
    suppressedCount,
    totalFindings: findings.length,
    sloppiness,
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
        'Run AST-aware + Git-diff detectors for AI-generated code issues across JS/TS/Python/Go/Rust: test tampering, vacuous tests, hallucinated dependencies, stubs, swallowed errors, redacted secrets, scope creep, un-updated tests, and low-confidence claim-vs-diff mismatches.',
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
          verifyRegistry: {
            type: Type.BOOLEAN,
            description: 'Opt-in network check against npm/PyPI registries for missing imports (default false).',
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
      const verifyRegistry = Boolean(args.verifyRegistry);
      const report = await auditWorkspaceForAiSlop(ctx.rootDir, {
        diffBase,
        scope,
        claim,
        verifyRegistry,
      });
      ctx.onEvent?.({
        type: 'score_update',
        rating: {
          score: report.sloppiness.score,
          cleanlinessScore: report.sloppiness.cleanlinessScore,
          label: report.sloppiness.label,
          meter: report.sloppiness.meter,
        },
      });
      return { ...report };
    },
  };

  return [auditTool];
}
