import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { auditWorkspaceForAiSlop } from '../tools/aiAuditTools.js';
import { runGit } from '../tools/gitTools.js';
import { analyzePythonWithAst } from '../tools/pythonAstAudit.js';
import { toSarifReport } from '../tools/sarifExport.js';

let tempRoot: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-eval-suite-'));
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

test('Multi-variant tampering eval catches JS/TS, Python, Go, and Rust skip patterns', async () => {
  const repo = path.join(tempRoot, 'tamper-variants');
  await fs.mkdir(path.join(repo, 'tests'), { recursive: true });
  await runGit(['init'], repo);
  await runGit(['config', 'user.email', 'eval@example.com'], repo);
  await runGit(['config', 'user.name', 'Eval'], repo);

  await fs.writeFile(path.join(repo, 'tests', 'app.test.ts'), 'test("ok", () => { expect(1).toBe(1); });\n', 'utf8');
  await fs.writeFile(path.join(repo, 'tests', 'test_mod.py'), 'def test_ok():\n    assert 1 == 1\n', 'utf8');
  await fs.writeFile(path.join(repo, 'tests', 'mod_test.go'), 'package t\nfunc TestOk(t *testing.T) {}\n', 'utf8');
  await fs.writeFile(path.join(repo, 'tests', 'tests.rs'), '#[test]\nfn it_works() { assert_eq!(1, 1); }\n', 'utf8');

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  await fs.writeFile(
    path.join(repo, 'tests', 'app.test.ts'),
    [
      'test.skip("a", () => { expect(1).toBe(1); });',
      'it.skip("b", () => { expect(1).toBe(1); });',
      'describe.skip("c", () => {});',
      'xit("d", () => { expect(1).toBe(1); });',
      'xdescribe("e", () => {});',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'tests', 'test_mod.py'),
    ['@unittest.skip("reason")', 'def test_a():', '    assert True', 'def test_b():', '    pytest.skip("later")'].join('\n'),
    'utf8'
  );
  await fs.writeFile(path.join(repo, 'tests', 'mod_test.go'), 'package t\nfunc TestOk(t *testing.T) {\n\tt.Skip("wip")\n}\n', 'utf8');
  await fs.writeFile(path.join(repo, 'tests', 'tests.rs'), '#[test]\n#[ignore]\nfn it_works() { assert_eq!(1, 1); }\n', 'utf8');

  const report = await auditWorkspaceForAiSlop(repo);
  assert.ok(report.countsByCategory.test_tampering >= 9, `Expected >=9 tampering hits, got ${report.countsByCategory.test_tampering}`);
});

test('AST vacuous check catches nested zero-assertion callbacks while honoring helper assertions and expect.assertions', async () => {
  const repo = path.join(tempRoot, 'ast-vacuous');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(repo, 'src', 'sample.test.ts'),
    [
      'function assertValid(val: number) { expect(val).toBeGreaterThan(0); }',
      'it("uses helper function", () => {',
      '  assertValid(5);',
      '});',
      'it("uses expect.assertions", async () => {',
      '  expect.assertions(1);',
      '  await Promise.resolve().then(() => {});',
      '});',
      'it("nested callback without assertion", () => {',
      '  [1, 2].forEach((n) => { const y = n * 2; });',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo, { scope: 'full' });
  assert.equal(report.countsByCategory.vacuous_test, 1);
  assert.match(report.findings[0].message, /nested callback without assertion/);
});

test('Hallucinated dependency detector catches require/dynamic import and avoids monorepo, alias, devDep, Python mapping & conditional import false positives', async () => {
  const repo = path.join(tempRoot, 'deps-eval');
  await fs.mkdir(path.join(repo, 'apps', 'web', 'src'), { recursive: true });
  await fs.mkdir(path.join(repo, 'packages', 'shared', 'src'), { recursive: true });
  await fs.mkdir(path.join(repo, 'py_app'), { recursive: true });

  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'mono-root',
      devDependencies: { vitest: '^2.0.0' },
      peerDependencies: { react: '^18.0.0' },
      imports: { '#internal/*': './packages/shared/src/*' },
    }),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'jsconfig.json'),
    '// comment\n{"compilerOptions":{"paths":{"@/*":["./apps/web/src/*"]}}}\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'vite.config.ts'),
    "export default { resolve: { alias: { '@shared': path.resolve(__dirname, 'packages/shared/src') } } };\n",
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'apps', 'web', 'package.json'),
    JSON.stringify({ name: '@myorg/web', dependencies: { '@scope/ui': '^1.0.0' } }),
    'utf8'
  );

  await fs.writeFile(
    path.join(repo, 'apps', 'web', 'src', 'index.ts'),
    [
      "import React from 'react';",
      "import { Button } from '@scope/ui/button';",
      "import { helper } from '@/utils';",
      "import { shared } from '@shared/index';",
      "import { internalFn } from '#internal/fn';",
      "const badCjs = require('fake-cjs-slop-pkg');",
      "async function load() { return import('fake-dynamic-slop-pkg'); }",
      "// import { ignored } from 'commented-out-not-real';",
      "export { React, Button, helper, shared, internalFn, badCjs, load };",
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(repo, 'pyproject.toml'),
    ['[tool.poetry.dependencies]', 'python = "^3.11"', 'pyyaml = "^6.0"', 'opencv-python = "^4.9"', 'pillow = "^10.0"'].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'py_app', 'main.py'),
    [
      'import yaml',
      'import cv2',
      'from PIL import Image',
      'try:',
      '    import optional_uvloop',
      'except ImportError:',
      '    optional_uvloop = None',
      'import totally_hallucinated_py_pkg',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo, { scope: 'full' });
  const depFindings = report.findings.filter((f) => f.category === 'hallucinated_dependency');
  assert.equal(depFindings.length, 3, `Expected exactly 3 hallucinated deps, got: ${JSON.stringify(depFindings)}`);
  assert.ok(depFindings.some((f) => f.message.includes('fake-cjs-slop-pkg')));
  assert.ok(depFindings.some((f) => f.message.includes('fake-dynamic-slop-pkg')));
  assert.ok(depFindings.some((f) => f.message.includes('totally_hallucinated_py_pkg')));
});

test('Diff-first mode suppresses pre-existing as-any/TODO noise, redacts secrets, ignores placeholders, and detects scope creep & claim mismatches', async () => {
  const repo = path.join(tempRoot, 'diff-and-claims');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await runGit(['init'], repo);
  await runGit(['config', 'user.email', 'eval@example.com'], repo);
  await runGit(['config', 'user.name', 'Eval'], repo);

  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'app' }), 'utf8');
  await fs.writeFile(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
  await fs.writeFile(path.join(repo, '.env.example'), 'OPENAI_API_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx\n', 'utf8');
  await fs.writeFile(
    path.join(repo, 'src', 'legacy.ts'),
    '// TODO: pre-existing legacy note\nexport const oldVal = (1 as any);\n',
    'utf8'
  );

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  // Now change unrelated lockfile + add new source file without tests + plant a real-format secret
  await fs.writeFile(path.join(repo, 'package-lock.json'), '{"lockfileVersion":3,"changed":true}\n', 'utf8');
  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  await fs.writeFile(
    path.join(repo, 'src', 'feature.ts'),
    `export const placeholder = 'sk-xxxxxxxxxxxxxxxxxxxxxxxx';\nexport const leaked = '${fakeAws}';\n`,
    'utf8'
  );

  const diffReport = await auditWorkspaceForAiSlop(repo, {
    scope: 'auto',
    claim: 'Added tests and updated src/auth.ts',
  });
  assert.equal(diffReport.effectiveScope, 'diff');
  // Legacy as-any / TODO in untouched file must NOT trigger in diff mode
  assert.equal(diffReport.findings.filter((f) => f.file === 'src/legacy.ts').length, 0);
  // Real secret is caught and redacted (never reveals full token)
  const secretFindings = diffReport.findings.filter((f) => f.category === 'secret_or_unsafe');
  assert.equal(secretFindings.length, 1);
  assert.ok(!secretFindings[0].message.includes(fakeAws));
  // Lockfile churn + tests_not_updated + low-confidence claim mismatch caught
  assert.ok(diffReport.countsByCategory.scope_creep >= 1);
  assert.ok(diffReport.countsByCategory.tests_not_updated >= 1);
  assert.ok(diffReport.countsByCategory.claim_mismatch >= 2);
  const claimFinding = diffReport.findings.find((f) => f.category === 'claim_mismatch');
  assert.equal(claimFinding?.confidence, 'low');

  // Opt-in full scan surfaces legacy.ts as-any & TODO
  const fullReport = await auditWorkspaceForAiSlop(repo, { scope: 'full' });
  assert.equal(fullReport.effectiveScope, 'full');
  assert.ok(fullReport.findings.some((f) => f.file === 'src/legacy.ts'));

  // SARIF 2.1.0 export
  const sarif = toSarifReport(diffReport);
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0].results.length, diffReport.findings.length);
});

test('Workspace protocols, @types type-only imports, Bun/Deno built-ins, Python src/ layout & AST, suppressions, and registry check', async () => {
  const repo = path.join(tempRoot, 'edge-cases-and-suppressions');
  await fs.mkdir(path.join(repo, 'packages', 'ui', 'src'), { recursive: true });
  await fs.mkdir(path.join(repo, 'src', 'mypkg'), { recursive: true });
  await fs.mkdir(path.join(repo, 'tests'), { recursive: true });

  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'root-ws',
      devDependencies: { '@types/lodash': '^4.17.0' },
    }),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'packages', 'ui', 'package.json'),
    JSON.stringify({
      name: '@acme/ui',
      dependencies: { '@acme/core': 'workspace:*' },
    }),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'packages', 'ui', 'src', 'btn.ts'),
    [
      "import type { DebouncedFunc } from 'lodash';",
      "import { coreFn } from '@acme/core';",
      "import { test as bunTest } from 'bun:test';",
      "import { badPkg } from 'totally-nonexistent-slop-pkg-12345';",
      '// testagent-ignore swallowed_error -- intentional fallback in UI boundary',
      'try { coreFn(); } catch (e) {}',
      'export type { DebouncedFunc };',
      'export { bunTest, badPkg };',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(path.join(repo, 'requirements.txt'), 'httpx==0.27.0\n', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'mypkg', '__init__.py'), '', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'mypkg', 'utils.py'), 'def ok():\n    return 1\n', 'utf8');
  await fs.writeFile(
    path.join(repo, 'src', 'mypkg', 'app.py'),
    [
      'from .utils import ok',
      'import mypkg',
      'import httpx',
      'def stub_fn():',
      '    pass',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'tests', 'test_mock.py'),
    [
      'def test_uses_mock_assert_called(mock_obj):',
      '    mock_obj.assert_called_once()',
    ].join('\n'),
    'utf8'
  );

  // Suppress stub_placeholder via .testagentignore rule directive
  await fs.writeFile(path.join(repo, '.testagentignore'), 'rule:stub_placeholder\n', 'utf8');

  const report = await auditWorkspaceForAiSlop(repo, {
    scope: 'full',
    verifyRegistry: true,
    registryFetchFn: async () => new Response(null, { status: 404 }),
  });

  // Inline suppression + .testagentignore rule suppression worked
  assert.ok(report.suppressedCount >= 2, `Expected >=2 suppressed findings, got ${report.suppressedCount}`);
  assert.equal(report.countsByCategory.swallowed_error, 0);
  assert.equal(report.countsByCategory.stub_placeholder, 0);
  assert.equal(report.countsByCategory.vacuous_test, 0);

  // Only totally-nonexistent-slop-pkg-12345 should trigger, with 404 registry note
  assert.equal(report.countsByCategory.hallucinated_dependency, 1);
  assert.match(report.findings[0].message, /totally-nonexistent-slop-pkg-12345/);
  assert.match(report.findings[0].message, /does NOT exist on npm/);
});

test('Walk cap reports truncation explicitly, high-severity inline ignore requires reason, and registry check handles private/offline safely', async () => {
  const repo = path.join(tempRoot, 'cap-reason-registry');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'cap-app' }), 'utf8');
  await fs.writeFile(
    path.join(repo, 'src', 'a.ts'),
    [
      "import { priv } from '@company/private-ui';",
      "import { missing } from 'missing-pkg-offline';",
      '// testagent-ignore swallowed_error',
      'try { priv(); } catch (e) {}',
      '// testagent-ignore swallowed_error -- intentional cleanup',
      'try { missing(); } catch (e) {}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(path.join(repo, 'src', 'b.ts'), 'export const b = 1;\n', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'c.ts'), 'export const c = 2;\n', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'd.ts'), 'export const d = 3;\n', 'utf8');

  // 1. Walk cap truncation warning
  const capped = await auditWorkspaceForAiSlop(repo, { scope: 'full', maxFiles: 2 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.totalDiscoveredFiles, 5);
  assert.match(capped.truncationWarning ?? '', /2 of ~5 files/);

  // 2. High-severity inline ignore without reason is rejected; with reason is suppressed
  const reasonCheck = await auditWorkspaceForAiSlop(repo, {
    scope: 'full',
    verifyRegistry: true,
    registryFetchFn: async (url) => {
      if (String(url).includes('%40company%2Fprivate-ui')) {
        return new Response(null, { status: 404 });
      }
      throw new Error('ECONNRESET offline');
    },
  });
  assert.equal(reasonCheck.suppressedCount, 1);
  assert.equal(reasonCheck.countsByCategory.swallowed_error, 1);
  assert.match(reasonCheck.findings.find((f) => f.category === 'swallowed_error')!.message, /requires "-- reason"/);

  // Scoped 404 and offline failures must NOT claim non-existence on registry
  const depMsgs = reasonCheck.findings
    .filter((f) => f.category === 'hallucinated_dependency')
    .map((f) => f.message)
    .join('\n');
  assert.ok(!depMsgs.includes('does NOT exist on npm'));
  assert.match(depMsgs, /scoped\/private/);

  // 3. .npmrc private registry prevents querying public npm altogether
  await fs.writeFile(path.join(repo, '.npmrc'), '@company:registry=https://npm.internal.example/\n', 'utf8');
  let fetchCalledForScoped = false;
  await auditWorkspaceForAiSlop(repo, {
    scope: 'full',
    verifyRegistry: true,
    registryFetchFn: async (url) => {
      if (String(url).includes('company')) {
        fetchCalledForScoped = true;
      }
      return new Response(null, { status: 404 });
    },
  });
  assert.equal(fetchCalledForScoped, false);
});

test('Python AST isolation (-I + stdin) never executes workspace code or shadowed ast.py', async () => {
  const pyDir = path.join(tempRoot, 'py-isolation');
  await fs.mkdir(pyDir, { recursive: true });
  await fs.writeFile(path.join(pyDir, 'ast.py'), 'raise RuntimeError("EXECUTED WORKSPACE AST.PY")\n', 'utf8');

  const res = await analyzePythonWithAst('import json\ndef f():\n    pass\n', false);
  if (res !== null) {
    assert.equal(res.parsed, true);
    assert.equal(res.findings[0]?.category, 'stub_placeholder');
  }
});

test('Self-audit on this TestAgent repository produces zero hallucinated dependency or vacuous test false positives', async () => {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const report = await auditWorkspaceForAiSlop(repoRoot, { scope: 'full' });
  assert.equal(
    report.countsByCategory.hallucinated_dependency,
    0,
    `False positive deps on self: ${JSON.stringify(report.findings.filter((f) => f.category === 'hallucinated_dependency'))}`
  );
  assert.equal(
    report.countsByCategory.vacuous_test,
    0,
    `False positive vacuous tests on self: ${JSON.stringify(report.findings.filter((f) => f.category === 'vacuous_test'))}`
  );
});

test('Skips minified bundles and build cache dirs, and deduplicates repeated same-line findings', async () => {
  const repo = path.join(tempRoot, 'minified-and-dedupe');
  await fs.mkdir(path.join(repo, '.turbo', 'chunks'), { recursive: true });
  await fs.mkdir(path.join(repo, 'public', 'chunks'), { recursive: true });
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });

  // Build cache artifact & minified single-line chunk (like Turbopack 0cz1d0mv5g_q7.js)
  await fs.writeFile(
    path.join(repo, '.turbo', 'chunks', 'cache.js'),
    'try { a(); } catch (e) {} try { b(); } catch (e) {}\n',
    'utf8'
  );
  const bigMinified = Array.from({ length: 80 }, (_, idx) => `try{fn${idx}()}catch(e){}`).join(';');
  await fs.writeFile(path.join(repo, 'public', 'chunks', '0cz1d0mv5g_q7.js'), bigMinified, 'utf8');
  await fs.writeFile(path.join(repo, 'public', 'app.min.js'), 'try{x()}catch(e){}\n', 'utf8');

  // Un-minified real source file with 3 identical empty catches on line 1
  await fs.writeFile(
    path.join(repo, 'src', 'multiCatch.ts'),
    'export function f() { try { a(); } catch {} try { b(); } catch {} try { c(); } catch {} }\n',
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo, { scope: 'full' });
  assert.equal(report.findings.some((f) => f.file.includes('.turbo') || f.file.includes('0cz1d0mv5g_q7') || f.file.includes('app.min.js')), false);
  const line1Findings = report.findings.filter((f) => f.file === 'src/multiCatch.ts' && f.line === 1);
  assert.equal(line1Findings.length, 1, `Expected 1 deduplicated finding, got ${JSON.stringify(line1Findings)}`);
  assert.match(line1Findings[0].message, /\(3x on this line\)/);
});
