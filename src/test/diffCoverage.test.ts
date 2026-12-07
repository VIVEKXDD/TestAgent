import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { detectTestCommand } from '../tools/commandTools.js';
import { computeDiffCoverage, parseIstanbulCoverageJson, parseLcov } from '../tools/diffCoverage.js';
import { runGit } from '../tools/gitTools.js';

let tempRoot: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-diffcov-'));
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

test('parseLcov and parseIstanbulCoverageJson extract line hits, uncovered functions, and uncovered branches', () => {
  const lcov = [
    'SF:src/pricing.ts',
    'FN:1,calculateDiscount',
    'FN:5,applyPromo',
    'FNDA:4,calculateDiscount',
    'FNDA:0,applyPromo',
    'DA:2,4',
    'DA:6,0',
    'DA:7,0',
    'BRDA:6,0,0,1',
    'BRDA:6,0,1,0',
    'end_of_record',
  ].join('\n');

  const parsedLcov = parseLcov(lcov, tempRoot);
  const entry = parsedLcov.get('src/pricing.ts');
  assert.ok(entry);
  assert.equal(entry.totalTrackedLines, 3);
  assert.equal(entry.coveredTrackedLines, 1);
  assert.equal(entry.uncoveredFunctions[0]?.name, 'applyPromo');
  assert.ok(entry.uncoveredBranchLines.has(6));

  const istanbul = JSON.stringify({
    'src/math.ts': {
      path: 'src/math.ts',
      statementMap: {
        '0': { start: { line: 2 }, end: { line: 2 } },
        '1': { start: { line: 5 }, end: { line: 5 } },
      },
      s: { '0': 2, '1': 0 },
      fnMap: { '0': { name: 'untestedFn', loc: { start: { line: 5 } } } },
      f: { '0': 0 },
      branchMap: { '0': { line: 5 } },
      b: { '0': [1, 0] },
    },
  });
  const parsedIst = parseIstanbulCoverageJson(istanbul, tempRoot);
  const math = parsedIst.get('src/math.ts');
  assert.ok(math);
  assert.equal(math.coveredTrackedLines, 1);
  assert.equal(math.uncoveredFunctions[0]?.name, 'untestedFn');
  assert.ok(math.uncoveredBranchLines.has(5));
});

test('computeDiffCoverage intersects git diff lines with LCOV and detects coverage regression vs baseline commit', async () => {
  const repo = path.join(tempRoot, 'cov-repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(path.join(repo, 'coverage'), { recursive: true });
  await runGit(['init'], repo);
  await runGit(['config', 'user.email', 'cov@example.com'], repo);
  await runGit(['config', 'user.name', 'Cov Test'], repo);

  await fs.writeFile(
    path.join(repo, 'src', 'pricing.ts'),
    ['export function calculateDiscount(price: number) {', '  return price * 0.1;', '}'].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'coverage', 'lcov.info'),
    ['SF:src/pricing.ts', 'FN:1,calculateDiscount', 'FNDA:3,calculateDiscount', 'DA:2,3', 'end_of_record'].join('\n'),
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline 100% coverage'], repo);

  // Now AI adds an untested function & uncovered branch lines
  await fs.writeFile(
    path.join(repo, 'src', 'pricing.ts'),
    [
      'export function calculateDiscount(price: number) {',
      '  return price * 0.1;',
      '}',
      'export function applyPromo(price: number, vip: boolean) {',
      '  if (vip) return price * 0.5;',
      '  return price;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'coverage', 'lcov.info'),
    [
      'SF:src/pricing.ts',
      'FN:1,calculateDiscount',
      'FN:4,applyPromo',
      'FNDA:3,calculateDiscount',
      'FNDA:0,applyPromo',
      'DA:2,3',
      'DA:5,0',
      'DA:6,0',
      'BRDA:5,0,0,0',
      'end_of_record',
    ].join('\n'),
    'utf8'
  );

  const report = await computeDiffCoverage(repo);
  assert.equal(report.coverageAvailable, true);
  assert.equal(report.totalChangedLines, 2);
  assert.equal(report.coveredChangedLines, 0);
  assert.equal(report.diffCoveragePercent, 0);
  assert.equal(report.baselineCoveragePercent, 100);
  assert.equal(report.coverageRegressed, true);
  assert.ok((report.coverageDeltaPercent ?? 0) < 0);
  assert.deepEqual(report.files[0]?.uncoveredLines, [5, 6]);
  assert.deepEqual(report.files[0]?.uncoveredBranchLines, [5]);
  assert.equal(report.files[0]?.uncoveredFunctions[0]?.name, 'applyPromo');
});

test('detectTestCommand detects Playwright config projects', async () => {
  const pwDir = path.join(tempRoot, 'pw-proj');
  await fs.mkdir(pwDir, { recursive: true });
  await fs.writeFile(path.join(pwDir, 'playwright.config.ts'), 'export default {};\n', 'utf8');

  const res = await detectTestCommand(pwDir);
  assert.equal(res.detected, true);
  assert.equal(res.framework, 'playwright');
  assert.equal(res.command, 'npx playwright test');
});
