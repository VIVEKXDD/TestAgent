import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { runGit } from '../tools/gitTools.js';
import {
  detectMutationEngine,
  getChangedMutatableFiles,
  parseMutmutOutput,
  parseStrykerJsonReport,
  runDiffScopedMutationTest,
} from '../tools/mutationTesting.js';

let tempRoot: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-mutate-'));
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

test('parseStrykerJsonReport and parseMutmutOutput extract mutation scores and survived mutants', () => {
  const strykerJson = JSON.stringify({
    files: {
      'src/discount.ts': {
        mutants: [
          { mutatorName: 'ArithmeticOperator', replacement: 'price * 0.2', status: 'Survived', location: { start: { line: 2 } } },
          { mutatorName: 'BlockStatement', replacement: '{}', status: 'Killed', location: { start: { line: 3 } } },
          { mutatorName: 'ConditionalExpression', replacement: 'true', status: 'NoCoverage', location: { start: { line: 5 } } },
        ],
      },
    },
  });

  const stryker = parseStrykerJsonReport(strykerJson, tempRoot);
  assert.equal(stryker.killedCount, 1);
  assert.equal(stryker.survivedCount, 1);
  assert.equal(stryker.noCoverageCount, 1);
  assert.equal(stryker.mutationScorePercent, 33.3);
  assert.equal(stryker.survivedMutants.length, 2);
  assert.equal(stryker.survivedMutants[0]?.file, 'src/discount.ts');
  assert.equal(stryker.survivedMutants[0]?.line, 2);

  const mutmut = parseMutmutOutput('Killed: 3\nSurvived: 1\nTimeout: 0\nsrc/calc.py:12 - Survived\n');
  assert.equal(mutmut.killedCount, 3);
  assert.equal(mutmut.survivedCount, 1);
  assert.equal(mutmut.mutationScorePercent, 75);
  assert.equal(mutmut.survivedMutants[0]?.file, 'src/calc.py');
  assert.equal(mutmut.survivedMutants[0]?.line, 12);

  // Verify real mutmut 3.x results + export-cicd-stats JSON format
  const mutmutV3 = parseMutmutOutput(
    '    calc.x_discount__mutmut_1: survived\n    calc.x_discount__mutmut_2: survived\n    calc.x_discount__mutmut_3: killed\n',
    JSON.stringify({ killed: 1, survived: 2, timeout: 0 })
  );
  assert.equal(mutmutV3.killedCount, 1);
  assert.equal(mutmutV3.survivedCount, 2);
  assert.equal(mutmutV3.mutationScorePercent, 33.3);
  assert.equal(mutmutV3.survivedMutants.length, 2);
  assert.equal(mutmutV3.survivedMutants[0]?.file, 'calc.py');
  assert.equal(mutmutV3.survivedMutants[0]?.mutatorName, 'calc.x_discount__mutmut_1');
});

test('getChangedMutatableFiles and runDiffScopedMutationTest scope Stryker to changed files and respect approval', async () => {
  const repo = path.join(tempRoot, 'stryker-repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await runGit(['init'], repo);
  await runGit(['config', 'user.email', 'mut@example.com'], repo);
  await runGit(['config', 'user.name', 'Mut Test'], repo);

  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'mut-app', devDependencies: { '@stryker-mutator/core': '^8.0.0' } }),
    'utf8'
  );
  await fs.writeFile(path.join(repo, 'src', 'discount.ts'), 'export const calc = (p: number) => p * 0.1;\n', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'discount.test.ts'), 'expect(1).toBe(1);\n', 'utf8');
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  // Change source + test file; only non-test source should be targeted
  await fs.writeFile(path.join(repo, 'src', 'discount.ts'), 'export const calc = (p: number) => p * 0.2;\n', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'discount.test.ts'), 'expect(2).toBe(2);\n', 'utf8');

  const changed = await getChangedMutatableFiles(repo);
  assert.deepEqual(changed, ['src/discount.ts']);

  const engine = await detectMutationEngine(repo, changed);
  assert.equal(engine.installed, true);
  assert.equal(engine.tool, 'stryker');
  assert.match(engine.command ?? '', /-m "src\/discount\.ts"/);

  const denied = await runDiffScopedMutationTest({
    rootDir: repo,
    ctx: { rootDir: repo, agentId: 'm', requestApproval: async () => false },
  });
  assert.ok('error' in denied);

  const ran = await runDiffScopedMutationTest({
    rootDir: repo,
    execFn: async (cmd) => {
      await fs.mkdir(path.join(repo, 'reports', 'mutation'), { recursive: true });
      await fs.writeFile(
        path.join(repo, 'reports', 'mutation', 'mutation.json'),
        JSON.stringify({
          files: {
            'src/discount.ts': {
              mutants: [
                { mutatorName: 'ArithmeticOperator', replacement: 'p * 0.5', status: 'Survived', location: { start: { line: 1 } } },
              ],
            },
          },
        }),
        'utf8'
      );
      return { command: cmd, exitCode: 0, timedOut: false, durationMs: 50, stdout: '', stderr: '' };
    },
  });

  assert.ok(!('error' in ran));
  assert.equal(ran.tool, 'stryker');
  assert.equal(ran.survivedCount, 1);
  assert.equal(ran.mutationScorePercent, 0);
  assert.equal(ran.survivedMutants[0]?.line, 1);
});

test('detectMutationEngine returns clean setup hint when Stryker/mutmut is not installed', async () => {
  const noMutDir = path.join(tempRoot, 'no-mut');
  await fs.mkdir(noMutDir, { recursive: true });
  await fs.writeFile(path.join(noMutDir, 'package.json'), JSON.stringify({ name: 'plain' }), 'utf8');

  const res = await detectMutationEngine(noMutDir, ['src/app.ts']);
  assert.equal(res.installed, false);
  assert.match(res.setupHint ?? '', /@stryker-mutator\/core/);
});
