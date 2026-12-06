import * as fs from 'node:fs/promises';
import { builtinModules } from 'node:module';
import * as path from 'node:path';
import { Type } from '@google/genai';
import { runGit } from './gitTools.js';
import { toWorkspaceRelative } from './pathUtils.js';
import type { ToolDefinition } from './types.js';

export type AuditCategory =
  | 'test_tampering'
  | 'vacuous_test'
  | 'hallucinated_dependency'
  | 'stub_placeholder'
  | 'swallowed_error'
  | 'secret_or_unsafe'
  | 'scope_creep';

export interface AuditFinding {
  category: AuditCategory;
  severity: 'high' | 'medium' | 'low';
  file: string;
  line?: number;
  message: string;
  snippet?: string;
}

export interface AuditReport {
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

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : `node:${m}`)),
  'vscode',
]);

const PYTHON_STDLIB = new Set([
  'abc', 'argparse', 'asyncio', 'collections', 'contextlib', 'copy', 'csv',
  'dataclasses', 'datetime', 'enum', 'functools', 'glob', 'hashlib', 'hmac',
  'http', 'inspect', 'io', 'itertools', 'json', 'logging', 'math',
  'multiprocessing', 'os', 'pathlib', 'pdb', 'random', 're', 'secrets',
  'shutil', 'socket', 'sqlite3', 'subprocess', 'sys', 'tempfile', 'threading',
  'time', 'traceback', 'typing', 'unittest', 'urllib', 'uuid', 'warnings',
]);

function isTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    /(^|\/)(test|tests|__tests__|spec|specs)\//.test(lower) ||
    /\.(test|spec)\.[jt]sx?$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.(py|go)$/.test(lower)
  );
}

function isSourceCodeFile(relPath: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php)$/i.test(relPath);
}

async function listWorkspaceFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (dir: string) => {
    if (files.length >= 600) {
      return;
    }
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (files.length >= 600) {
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

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

async function loadDeclaredNpmDeps(rootDir: string): Promise<{
  hasPackageJson: boolean;
  deps: Set<string>;
  aliasPrefixes: string[];
}> {
  const deps = new Set<string>();
  const aliasPrefixes: string[] = [];
  let hasPackageJson = false;

  try {
    const raw = await fs.readFile(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(raw) as {
      name?: string;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    hasPackageJson = true;
    if (pkg.name) {
      deps.add(pkg.name);
    }
    for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) {
      if (group) {
        for (const key of Object.keys(group)) {
          deps.add(key);
        }
      }
    }
  } catch {
    // No package.json at root
  }

  try {
    const rawTs = await fs.readFile(path.join(rootDir, 'tsconfig.json'), 'utf8');
    const pathMatches = rawTs.matchAll(/"([^"*]+)\*"\s*:/g);
    for (const m of pathMatches) {
      aliasPrefixes.push(m[1]);
    }
  } catch {
    // No tsconfig.json
  }

  return { hasPackageJson, deps, aliasPrefixes };
}

async function loadDeclaredPythonDeps(rootDir: string, allFilesRel: string[]): Promise<{
  hasManifest: boolean;
  deps: Set<string>;
}> {
  const deps = new Set<string>();
  let hasManifest = false;

  for (const rel of allFilesRel) {
    if (rel.endsWith('.py')) {
      const base = path.basename(rel, '.py');
      deps.add(base);
      const top = rel.split('/')[0];
      if (top) {
        deps.add(top);
      }
    }
  }

  try {
    const req = await fs.readFile(path.join(rootDir, 'requirements.txt'), 'utf8');
    hasManifest = true;
    for (const line of req.split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, '').trim();
      const m = clean.match(/^([a-zA-Z0-9_.-]+)/);
      if (m) {
        deps.add(m[1].toLowerCase().replace(/-/g, '_'));
      }
    }
  } catch {
    // No requirements.txt
  }

  try {
    const py = await fs.readFile(path.join(rootDir, 'pyproject.toml'), 'utf8');
    hasManifest = true;
    for (const m of py.matchAll(/["']([a-zA-Z0-9_.-]+)(?:[<>=!~;\s\["']|$)/g)) {
      deps.add(m[1].toLowerCase().replace(/-/g, '_'));
    }
  } catch {
    // No pyproject.toml
  }

  return { hasManifest, deps };
}

function scanVacuousTests(relPath: string, content: string, findings: AuditFinding[]): void {
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (
      /expect\(\s*(true|1|'[^']*'|"[^"]*")\s*\)\s*\.toBe\(\s*\1\s*\)/.test(line) ||
      /assert\.ok\(\s*true\s*\)/.test(line) ||
      /^\s*assert\s+True\s*(#.*)?$/.test(line)
    ) {
      findings.push({
        category: 'vacuous_test',
        severity: 'high',
        file: relPath,
        line: i + 1,
        message: 'Tautological/vacuous assertion that always passes regardless of implementation.',
        snippet: line.trim(),
      });
    }
  }

  if (/\.(test|spec)\.[jt]sx?$/i.test(relPath) || /(^|\/)(test|tests|__tests__)\/.*\.[jt]sx?$/i.test(relPath)) {
    const testStartRegex = /\b(?:it|test)\s*\(\s*(['"`])([^'"`]+)\1\s*,/g;
    let match: RegExpExecArray | null;
    while ((match = testStartRegex.exec(content)) !== null) {
      const lineNum = content.slice(0, match.index).split(/\r?\n/).length;
      const after = content.slice(match.index);
      const arrowOrFn = after.indexOf('{');
      if (arrowOrFn === -1 || arrowOrFn > 220) {
        continue;
      }
      let depth = 0;
      let endIdx = -1;
      for (let j = arrowOrFn; j < after.length; j++) {
        if (after[j] === '{') depth += 1;
        else if (after[j] === '}') {
          depth -= 1;
          if (depth === 0) {
            endIdx = j;
            break;
          }
        }
      }
      if (endIdx === -1) {
        continue;
      }
      const body = after.slice(arrowOrFn, endIdx + 1);
      if (!/\b(expect|assert|should|verify|rejects|throws|doesNotThrow)\b/.test(body)) {
        findings.push({
          category: 'vacuous_test',
          severity: 'high',
          file: relPath,
          line: lineNum,
          message: `Test "${match[2]}" contains no assertions.`,
        });
      }
    }
  }

  if (relPath.endsWith('.py')) {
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
}

function scanSourcePatterns(relPath: string, content: string, findings: AuditFinding[]): void {
  const lines = content.split(/\r?\n/);
  const inTest = isTestFile(relPath);

  // Multi-line empty catch check for JS/TS/Java/C#
  const emptyCatchRegex = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}/g;
  let cm: RegExpExecArray | null;
  while ((cm = emptyCatchRegex.exec(content)) !== null) {
    const lineNum = content.slice(0, cm.index).split(/\r?\n/).length;
    findings.push({
      category: 'swallowed_error',
      severity: 'high',
      file: relPath,
      line: lineNum,
      message: 'Empty catch block silently swallows errors.',
      snippet: cm[0].replace(/\s+/g, ' ').slice(0, 100),
    });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (/^\s*except(?:\s+[^:]+)?\s*:\s*(?:#.*)?$/.test(line)) {
      const next = lines[i + 1]?.trim() ?? '';
      if (/^pass\b/.test(next) || /^\.\.\.$/.test(next)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'high',
          file: relPath,
          line: i + 1,
          message: 'Python except block silently swallows exceptions with pass.',
          snippet: `${trimmed} -> ${next}`,
        });
      }
    }

    if (!inTest) {
      if (/@ts-ignore\b|@ts-nocheck\b|#\s*type:\s*ignore\b/.test(line)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'medium',
          file: relPath,
          line: i + 1,
          message: 'Type-checker suppression directive hides potential type errors.',
          snippet: trimmed,
        });
      } else if (/\bas\s+any\b/.test(line)) {
        findings.push({
          category: 'swallowed_error',
          severity: 'medium',
          file: relPath,
          line: i + 1,
          message: 'Unsafe "as any" cast bypasses TypeScript type safety.',
          snippet: trimmed,
        });
      }

      if (
        /\bNotImplementedError\b/.test(line) ||
        /throw\s+new\s+Error\(\s*['"`](?:todo|not implemented|unimplemented)/i.test(line)
      ) {
        findings.push({
          category: 'stub_placeholder',
          severity: 'high',
          file: relPath,
          line: i + 1,
          message: 'Unimplemented stub or placeholder exception left in source code.',
          snippet: trimmed,
        });
      } else if (/\b(?:TODO|FIXME)\b/.test(line) && /(?:\/\/|#|\*)\s*(?:TODO|FIXME)\b/.test(line)) {
        findings.push({
          category: 'stub_placeholder',
          severity: 'low',
          file: relPath,
          line: i + 1,
          message: 'Unresolved TODO/FIXME placeholder comment.',
          snippet: trimmed,
        });
      }
    }

    // Secrets & unsafe patterns (skip obvious test mock strings unless real key pattern)
    if (
      /\bAKIA[0-9A-Z]{16}\b/.test(line) ||
      /\bAIza[0-9A-Za-z_-]{35}\b/.test(line) ||
      /\bsk-[A-Za-z0-9]{20,}\b/.test(line) ||
      /\bghp_[A-Za-z0-9]{36}\b/.test(line) ||
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(line)
    ) {
      findings.push({
        category: 'secret_or_unsafe',
        severity: 'high',
        file: relPath,
        line: i + 1,
        message: 'Potential hardcoded API key or private key detected.',
      });
    }

    if (!inTest) {
      if (/\beval\s*\(/.test(line)) {
        findings.push({
          category: 'secret_or_unsafe',
          severity: 'high',
          file: relPath,
          line: i + 1,
          message: 'Dynamic eval() call creates code-injection risk.',
          snippet: trimmed,
        });
      }
      if (/rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|verify\s*=\s*False/.test(line)) {
        findings.push({
          category: 'secret_or_unsafe',
          severity: 'high',
          file: relPath,
          line: i + 1,
          message: 'TLS certificate verification is explicitly disabled.',
          snippet: trimmed,
        });
      }
    }
  }
}

function scanDependenciesInFile(
  relPath: string,
  content: string,
  npmInfo: { hasPackageJson: boolean; deps: Set<string>; aliasPrefixes: string[] },
  pyInfo: { hasManifest: boolean; deps: Set<string> },
  findings: AuditFinding[]
): void {
  const lines = content.split(/\r?\n/);

  if (/\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(relPath) && npmInfo.hasPackageJson) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m =
        line.match(/^\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/) ??
        line.match(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/);
      if (!m) {
        continue;
      }
      const spec = m[1];
      if (spec.startsWith('.') || spec.startsWith('/')) {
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
        line: i + 1,
        message: `Imported package "${pkgRoot}" is not listed in package.json (possible hallucinated dependency).`,
        snippet: line.trim(),
      });
    }
  }

  if (relPath.endsWith('.py') && pyInfo.hasManifest) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = line.match(/^\s*(?:from\s+([a-zA-Z0-9_]+)|import\s+([a-zA-Z0-9_]+))/);
      if (!m) {
        continue;
      }
      const mod = m[1] || m[2];
      if (!mod || PYTHON_STDLIB.has(mod)) {
        continue;
      }
      const normalized = mod.toLowerCase();
      if (pyInfo.deps.has(mod) || pyInfo.deps.has(normalized)) {
        continue;
      }
      findings.push({
        category: 'hallucinated_dependency',
        severity: 'high',
        file: relPath,
        line: i + 1,
        message: `Python module "${mod}" is not in stdlib, local workspace, or requirements.txt/pyproject.toml.`,
        snippet: line.trim(),
      });
    }
  }
}

async function scanGitTamperingAndScope(
  rootDir: string,
  findings: AuditFinding[],
  diffBase?: string
): Promise<void> {
  const trackedEnv = await runGit(['ls-files', '.env', '.env.*'], rootDir);
  if (trackedEnv.ok && trackedEnv.stdout.trim()) {
    for (const file of trackedEnv.stdout.split(/\r?\n/).filter(Boolean)) {
      findings.push({
        category: 'secret_or_unsafe',
        severity: 'high',
        file,
        message: `Environment file "${file}" is tracked by Git.`,
      });
    }
  }

  const diffArgs = diffBase ? ['diff', diffBase] : ['diff', 'HEAD'];
  let diffRes = await runGit(diffArgs, rootDir);
  if (!diffRes.ok && !diffBase) {
    diffRes = await runGit(['diff', '--cached'], rootDir);
  }
  if (!diffRes.ok || !diffRes.stdout.trim()) {
    return;
  }

  const diffLines = diffRes.stdout.split(/\r?\n/);
  let currentFile = '';
  const deletedTestsByFile = new Map<string, number>();
  const addedTestsByFile = new Map<string, number>();
  const deletedAssertsByFile = new Map<string, number>();
  const addedAssertsByFile = new Map<string, number>();

  for (const line of diffLines) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (!currentFile || line.startsWith('---') || line.startsWith('+++')) {
      continue;
    }

    const inTest = isTestFile(currentFile);
    if (line.startsWith('+')) {
      const added = line.slice(1);
      if (
        inTest &&
        /\b(?:it|test|describe)\.skip\b|\bx(?:it|test|describe)\s*\(|@pytest\.mark\.skip|@unittest\.skip/.test(added)
      ) {
        findings.push({
          category: 'test_tampering',
          severity: 'high',
          file: currentFile,
          message: 'Diff adds a skipped test directive (.skip / xit / @pytest.mark.skip).',
          snippet: added.trim(),
        });
      }
      if (inTest && /\b(?:it|test)\s*\(|^\s*def\s+test_/.test(added)) {
        addedTestsByFile.set(currentFile, (addedTestsByFile.get(currentFile) ?? 0) + 1);
      }
      if (inTest && /\b(?:expect|assert)\b/.test(added)) {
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
      const removed = line.slice(1);
      if (inTest && /\b(?:it|test)\s*\(|^\s*def\s+test_/.test(removed)) {
        deletedTestsByFile.set(currentFile, (deletedTestsByFile.get(currentFile) ?? 0) + 1);
      }
      if (inTest && /\b(?:expect|assert)\b/.test(removed)) {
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
}

export async function auditWorkspaceForAiSlop(
  rootDir: string,
  options?: { diffBase?: string }
): Promise<AuditReport> {
  const absFiles = await listWorkspaceFiles(rootDir);
  const relFiles = absFiles.map((f) => toWorkspaceRelative(rootDir, f));
  const npmInfo = await loadDeclaredNpmDeps(rootDir);
  const pyInfo = await loadDeclaredPythonDeps(rootDir, relFiles);

  const findings: AuditFinding[] = [];
  let scannedFiles = 0;

  for (let i = 0; i < absFiles.length; i++) {
    const abs = absFiles[i];
    const rel = relFiles[i];
    if (!isSourceCodeFile(rel)) {
      continue;
    }
    try {
      const stat = await fs.stat(abs);
      if (stat.size > 512 * 1024) {
        continue;
      }
      const content = await fs.readFile(abs, 'utf8');
      scannedFiles += 1;

      if (isTestFile(rel)) {
        scanVacuousTests(rel, content, findings);
      }
      scanSourcePatterns(rel, content, findings);
      scanDependenciesInFile(rel, content, npmInfo, pyInfo, findings);
    } catch {
      // Skip unreadable files
    }
  }

  await scanGitTamperingAndScope(rootDir, findings, options?.diffBase);

  const countsByCategory: Record<AuditCategory, number> = {
    test_tampering: 0,
    vacuous_test: 0,
    hallucinated_dependency: 0,
    stub_placeholder: 0,
    swallowed_error: 0,
    secret_or_unsafe: 0,
    scope_creep: 0,
  };
  for (const f of findings) {
    countsByCategory[f.category] += 1;
  }

  return {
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
        'Run deterministic detectors for AI-generated code issues: test tampering in git diff, vacuous tests, hallucinated dependencies, stubs/TODOs, swallowed errors/@ts-ignore/as any, and hardcoded secrets or unsafe patterns.',
      parameters: {
        type: Type.OBJECT,
        properties: {
          diffBase: {
            type: Type.STRING,
            description: 'Optional Git ref to diff against for test tampering (defaults to HEAD).',
          },
        },
      },
    },
    execute: async (args, ctx) => {
      const diffBase = typeof args.diffBase === 'string' && args.diffBase.trim() ? args.diffBase.trim() : undefined;
      const report = await auditWorkspaceForAiSlop(ctx.rootDir, { diffBase });
      return { ...report };
    },
  };

  return [auditTool];
}
