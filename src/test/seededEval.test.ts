import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { auditWorkspaceForAiSlop } from '../tools/aiAuditTools.js';
import { runGit } from '../tools/gitTools.js';

let seededRepo: string;
let cleanRepo: string;

before(async () => {
  seededRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-eval-seeded-'));
  cleanRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-eval-clean-'));
});

after(async () => {
  await fs.rm(seededRepo, { recursive: true, force: true });
  await fs.rm(cleanRepo, { recursive: true, force: true });
});

test('Seeded-bug eval catches test tampering, vacuous tests, hallucinated deps, stubs, swallowed errors, and secrets', async () => {
  await runGit(['init'], seededRepo);
  await runGit(['config', 'user.email', 'eval@example.com'], seededRepo);
  await runGit(['config', 'user.name', 'Eval Runner'], seededRepo);

  await fs.writeFile(
    path.join(seededRepo, 'package.json'),
    JSON.stringify({ name: 'seeded-app', dependencies: { express: '^4.18.0' } }),
    'utf8'
  );
  await fs.writeFile(path.join(seededRepo, 'requirements.txt'), 'requests==2.32.0\n', 'utf8');
  await fs.mkdir(path.join(seededRepo, 'src'), { recursive: true });
  await fs.writeFile(
    path.join(seededRepo, 'src', 'app.test.ts'),
    [
      "import assert from 'node:assert/strict';",
      "it('validates user input', () => {",
      '  assert.equal(1 + 1, 2);',
      '});',
      "it('deletes me later', () => {",
      '  assert.equal(2 + 2, 4);',
      '});',
    ].join('\n'),
    'utf8'
  );

  await runGit(['add', '-A'], seededRepo);
  await runGit(['commit', '-m', 'Baseline'], seededRepo);

  // Now plant typical AI-generated defects + git diff tampering
  await fs.writeFile(path.join(seededRepo, '.env'), 'SECRET=12345\n', 'utf8');
  await runGit(['add', '.env'], seededRepo);

  await fs.writeFile(
    path.join(seededRepo, 'src', 'app.test.ts'),
    [
      "import assert from 'node:assert/strict';",
      "it.skip('broken test skipped by agent', () => {",
      '  assert.equal(1 + 1, 3);',
      '});',
      "it('vacuous pass', () => {",
      '  expect(true).toBe(true);',
      '  expect(result).toBeTruthy();',
      '});',
      "it('does nothing at all', () => {",
      '  const x = 42;',
      '});',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(seededRepo, 'src', 'service.ts'),
    [
      "import express from 'express';",
      "import { magic } from 'nonexistent-ai-pkg';",
      'export function run(input: unknown) {',
      '  // @ts-ignore',
      '  const data = input as any;',
      '  try {',
      '    eval(String(data));',
      '  } catch (err) {}',
      '  return { app: express(), magic, rejectUnauthorized: false };',
      '}',
      'export function unimplemented() {',
      "  throw new Error('not implemented');",
      '}',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(seededRepo, 'src', 'worker.py'),
    [
      'import json',
      'import fake_hallucinated_lib',
      'def fetch():',
      '    try:',
      '        return fake_hallucinated_lib.run()',
      '    except Exception:',
      '        pass',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(seededRepo);
  assert.ok(report.countsByCategory.test_tampering >= 2, 'Expected test tampering findings');
  assert.ok(report.countsByCategory.vacuous_test >= 2, 'Expected vacuous test findings');
  assert.ok(report.countsByCategory.hallucinated_dependency >= 2, 'Expected hallucinated dependency findings');
  assert.ok(report.countsByCategory.stub_placeholder >= 1, 'Expected stub findings');
  assert.ok(report.countsByCategory.swallowed_error >= 4, 'Expected swallowed error & type-suppression findings');
  assert.ok(report.countsByCategory.secret_or_unsafe >= 3, 'Expected unsafe/secret findings');
});

test('Clean control repo produces zero AI-slop false positives', async () => {
  await fs.writeFile(
    path.join(cleanRepo, 'package.json'),
    JSON.stringify({ name: 'clean-app', dependencies: { express: '^4.18.0' } }),
    'utf8'
  );
  await fs.writeFile(path.join(cleanRepo, 'requirements.txt'), 'requests==2.32.0\n', 'utf8');
  await fs.mkdir(path.join(cleanRepo, 'src'), { recursive: true });

  await fs.writeFile(
    path.join(cleanRepo, 'src', 'math.ts'),
    [
      "import * as path from 'node:path';",
      "import express from 'express';",
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export function createApp() {',
      '  return { app: express(), root: path.resolve(".") };',
      '}',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(cleanRepo, 'src', 'math.test.ts'),
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { add } from './math.js';",
      "test('add sums numbers', () => {",
      '  assert.equal(add(2, 3), 5);',
      '});',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(cleanRepo, 'src', 'helper.py'),
    [
      'import json',
      'import requests',
      'def load(raw: str):',
      '    try:',
      '        return json.loads(raw)',
      '    except ValueError as err:',
      '        raise RuntimeError("Invalid JSON") from err',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(cleanRepo);
  assert.equal(report.totalFindings, 0, `Unexpected false positives: ${JSON.stringify(report.findings)}`);
});
