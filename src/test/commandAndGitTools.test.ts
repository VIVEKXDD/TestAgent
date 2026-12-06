import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { detectTestCommand, extractFailureHighlights } from '../tools/commandTools.js';
import { createGitTools, parseGitPorcelain, runGit } from '../tools/gitTools.js';

let tempRepo: string;

before(async () => {
  tempRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-git-test-'));
});

after(async () => {
  await fs.rm(tempRepo, { recursive: true, force: true });
});

test('detectTestCommand identifies npm and pytest projects', async () => {
  const npmDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-npm-'));
  await fs.writeFile(
    path.join(npmDir, 'package.json'),
    JSON.stringify({ scripts: { test: 'node --test' } }),
    'utf8'
  );
  const npmDetected = await detectTestCommand(npmDir);
  assert.equal(npmDetected.detected, true);
  assert.equal(npmDetected.command, 'npm test');
  await fs.rm(npmDir, { recursive: true, force: true });

  const pyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-py-'));
  await fs.writeFile(path.join(pyDir, 'pytest.ini'), '[pytest]\n', 'utf8');
  const pyDetected = await detectTestCommand(pyDir);
  assert.equal(pyDetected.detected, true);
  assert.equal(pyDetected.command, 'pytest');
  await fs.rm(pyDir, { recursive: true, force: true });
});

test('extractFailureHighlights captures error and failure lines', () => {
  const sample = [
    'Running suite...',
    'PASS test_ok',
    'FAIL src/math.test.ts',
    'AssertionError: expected 4 to equal 5',
    'Done.',
  ].join('\n');
  const highlights = extractFailureHighlights(sample);
  assert.equal(highlights.length, 2);
  assert.match(highlights[0], /FAIL src\/math\.test\.ts/);
  assert.match(highlights[1], /AssertionError/);
});

test('parseGitPorcelain parses branch, staged, unstaged, and untracked files', () => {
  const parsed = parseGitPorcelain(
    ['## main...origin/main', 'M  staged.ts', ' M unstaged.ts', '?? new.ts'].join('\n')
  );
  assert.equal(parsed.branch, 'main...origin/main');
  assert.deepEqual(parsed.staged, ['M staged.ts']);
  assert.deepEqual(parsed.unstaged, ['M unstaged.ts']);
  assert.deepEqual(parsed.untracked, ['new.ts']);
});

test('git tools inspect status and gate commits behind user approval', async () => {
  await runGit(['init'], tempRepo);
  await runGit(['config', 'user.email', 'agent@example.com'], tempRepo);
  await runGit(['config', 'user.name', 'Test Agent'], tempRepo);
  await fs.writeFile(path.join(tempRepo, 'app.ts'), 'export const x = 1;\n', 'utf8');

  const tools = new Map(createGitTools().map((t) => [t.declaration.name!, t]));
  const status = await tools.get('git_status')!.execute({}, { rootDir: tempRepo, agentId: 'test' });
  assert.deepEqual(status.untracked, ['app.ts']);

  const declined = await tools.get('git_commit')!.execute(
    { message: 'Initial commit' },
    { rootDir: tempRepo, agentId: 'test', requestApproval: async () => false }
  );
  assert.match(String(declined.error), /declined/i);

  const committed = await tools.get('git_commit')!.execute(
    { message: 'Initial commit' },
    { rootDir: tempRepo, agentId: 'test', requestApproval: async () => true }
  );
  assert.equal(committed.committed, true);

  const log = await tools.get('git_log')!.execute({ limit: 5 }, { rootDir: tempRepo, agentId: 'test' });
  assert.equal((log.commits as string[]).length, 1);
  assert.match((log.commits as string[])[0], /Initial commit/);
});
