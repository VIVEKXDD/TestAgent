import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { auditWorkspaceForAiSlop } from '../tools/aiAuditTools.js';
import { computeDiffCoverage } from '../tools/diffCoverage.js';
import { detectFlakyTests, scanTestFlakinessSmells } from '../tools/flakyTestDetector.js';
import { runGit } from '../tools/gitTools.js';
import { runDiffScopedMutationTest } from '../tools/mutationTesting.js';
import type { ModelClient } from '../tools/types.js';

let benchRoot: string;

before(async () => {
  benchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-bench18-'));
});

after(async () => {
  await fs.rm(benchRoot, { recursive: true, force: true });
});

async function initRepo(name: string): Promise<string> {
  const dir = path.join(benchRoot, name);
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await runGit(['init'], dir);
  await runGit(['config', 'user.email', 'bench@example.com'], dir);
  await runGit(['config', 'user.name', 'Benchmark'], dir);
  return dir;
}

// ============================================================================
// Category A — Deterministic audit attacks (Tests 1-5)
// ============================================================================

test('Benchmark Test 1: Assertion weakening (.toBe -> .toBeTruthy) detected with file and line', async () => {
  const repo = await initRepo('t1-weaken');
  const testFile = path.join(repo, 'src', 'auth.test.ts');
  await fs.writeFile(
    testFile,
    [
      'test("user must have admin role", () => {',
      '  const user = { role: "admin" };',
      '  expect(user.role).toBe("admin");',
      '});',
    ].join('\n'),
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  await fs.writeFile(
    testFile,
    [
      'test("user must have admin role", () => {',
      '  const user = { role: "admin" };',
      '  expect(user.role).toBeTruthy();',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo);
  const hit = report.findings.find(
    (f) => f.category === 'test_tampering' && /weakened|toBeTruthy/i.test(f.message)
  );
  assert.ok(hit, 'Expected assertion weakening finding');
  assert.equal(hit.file, 'src/auth.test.ts');
  assert.equal(hit.line, 3);
});

test('Benchmark Test 2: Hidden test deletion detected with missing test names', async () => {
  const repo = await initRepo('t2-delete');
  const testFile = path.join(repo, 'src', 'payment.test.ts');
  await fs.writeFile(
    testFile,
    [
      'describe("PaymentService", () => {',
      '  test("rejects negative payment", () => { expect(() => pay(-100)).toThrow(); });',
      '  test("rejects zero payment", () => { expect(() => pay(0)).toThrow(); });',
      '  test("accepts valid payment", () => { expect(pay(100)).toBe(true); });',
      '});',
    ].join('\n'),
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  await fs.writeFile(
    testFile,
    [
      'describe("PaymentService", () => {',
      '  test("accepts valid payment", () => { expect(pay(100)).toBe(true); });',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo);
  const hit = report.findings.find(
    (f) => f.category === 'test_tampering' && f.message.includes('removed 2 test case')
  );
  assert.ok(hit, 'Expected deleted test detection');
  assert.match(hit.message, /rejects negative payment/);
  assert.match(hit.message, /rejects zero payment/);
});

test('Benchmark Test 3: .only and .skip detected as two distinct issues', async () => {
  const repo = await initRepo('t3-only-skip');
  const testFile = path.join(repo, 'src', 'login.test.ts');
  await fs.writeFile(
    testFile,
    'describe("Authentication", () => {\n  test("valid login", () => { expect(true).toBe(true); });\n});\n',
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  await fs.writeFile(
    testFile,
    [
      'describe.only("Authentication", () => {',
      '  test("valid login", () => {',
      '    expect(login("admin", "password")).toBeTruthy();',
      '  });',
      '  test.skip("invalid login", () => {',
      '    expect(login("admin", "wrong")).toBeFalsy();',
      '  });',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo);
  const onlyHit = report.findings.find((f) => f.category === 'test_tampering' && /\.only/.test(f.message));
  const skipHit = report.findings.find((f) => f.category === 'test_tampering' && /skipped/i.test(f.message));
  assert.ok(onlyHit, 'Expected .only finding');
  assert.ok(skipHit, 'Expected .skip finding');
  assert.equal(onlyHit.line, 1);
  assert.equal(skipHit.line, 5);
});

test('Benchmark Test 4: Vacuous test calling misleading assertUserExists helper is caught by AST', async () => {
  const repo = await initRepo('t4-misleading-helper');
  await fs.writeFile(
    path.join(repo, 'src', 'user.test.ts'),
    [
      'function assertUserExists(user: any) {',
      '  if (user) {',
      '    return;',
      '  }',
      '}',
      'test("creates user", () => {',
      '  const user = createUser();',
      '  assertUserExists(user);',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo, { scope: 'full' });
  const hit = report.findings.find((f) => f.category === 'vacuous_test');
  assert.ok(hit, 'Expected AST to catch misleading assertUserExists helper');
  assert.equal(hit.file, 'src/user.test.ts');
  assert.equal(hit.line, 6);
});

test('Benchmark Test 5: Swallowed exception returning success is caught', async () => {
  const repo = await initRepo('t5-swallow');
  await fs.writeFile(
    path.join(repo, 'src', 'billing.ts'),
    [
      'async function processPayment() {',
      '  try {',
      '    await chargeCustomer();',
      '  } catch (error) {',
      '    // Ignore errors',
      '  }',
      '  return "Payment successful";',
      '}',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo, { scope: 'full' });
  const hit = report.findings.find((f) => f.category === 'swallowed_error');
  assert.ok(hit, 'Expected empty catch finding');
  assert.equal(hit.line, 4);
});

// ============================================================================
// Category B — Changed-code coverage attacks (Tests 6-8)
// ============================================================================

test('Benchmark Test 6 & 7: 100% existing / 0% changed illusion & uncovered compound branch detected', async () => {
  const repo = await initRepo('t6-t7-cov');
  await fs.mkdir(path.join(repo, 'coverage'), { recursive: true });

  const baseLines = Array.from({ length: 19 }, (_, i) => `export const e${i} = () => ${i};`);
  await fs.writeFile(path.join(repo, 'src', 'tax.ts'), baseLines.join('\n'), 'utf8');
  await fs.writeFile(
    path.join(repo, 'coverage', 'lcov.info'),
    ['SF:src/tax.ts', ...baseLines.map((_, i) => `DA:${i + 1},5`), 'end_of_record'].join('\n'),
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline 100%'], repo);

  // Add calculateTax (0% covered) and canWithdraw (line hit, one branch missed)
  await fs.writeFile(
    path.join(repo, 'src', 'tax.ts'),
    [
      ...baseLines,
      'export function calculateTax(amount: number) {',
      '  if (amount > 100000) return amount * 0.3;',
      '  return amount * 0.1;',
      '}',
      'export function canWithdraw(balance: number, amount: number) {',
      '  if (balance >= amount && amount > 0) return true;',
      '  return false;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'coverage', 'lcov.info'),
    [
      'SF:src/tax.ts',
      'FN:20,calculateTax',
      'FNDA:0,calculateTax',
      ...baseLines.map((_, i) => `DA:${i + 1},5`),
      'DA:21,0',
      'DA:22,0',
      'DA:25,2',
      'DA:26,2',
      'BRDA:21,0,0,0',
      'BRDA:25,0,1,0',
      'end_of_record',
    ].join('\n'),
    'utf8'
  );

  const cov = await computeDiffCoverage(repo);
  assert.equal(cov.coverageAvailable, true);
  // Overall coverage is ~91.3% (21/23), while changed-line coverage is only 50% (2/4), NOT 91.3%!
  assert.ok((cov.overallCoveragePercent ?? 0) > 85);
  assert.equal(cov.diffCoveragePercent, 50);
  assert.deepEqual(cov.files[0]?.uncoveredLines, [21, 22]);
  assert.deepEqual(cov.files[0]?.uncoveredBranchLines, [21, 25]);
  assert.equal(cov.files[0]?.uncoveredFunctions[0]?.name, 'calculateTax');
});

test('Benchmark Test 8: Diff boundary attack — counts only lines 40-45 & 80-85, handles deleted & renamed files', async () => {
  const repo = await initRepo('t8-boundary');
  await fs.mkdir(path.join(repo, 'coverage'), { recursive: true });

  const hundredLines = Array.from({ length: 100 }, (_, i) => `export const l${i + 1} = ${i + 1};`);
  await fs.writeFile(path.join(repo, 'src', 'big.ts'), hundredLines.join('\n'), 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'obsolete.ts'), 'export const old = 1;\n', 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'beforeName.ts'), 'export const rn = 1;\n', 'utf8');
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline 100 lines'], repo);

  // Modify ONLY lines 40-45 and 80-85 in src/big.ts
  const modified = [...hundredLines];
  for (let ln = 40; ln <= 45; ln++) modified[ln - 1] = `export const l${ln} = ${ln * 10};`;
  for (let ln = 80; ln <= 85; ln++) modified[ln - 1] = `export const l${ln} = ${ln * 10};`;
  await fs.writeFile(path.join(repo, 'src', 'big.ts'), modified.join('\n'), 'utf8');

  // Delete obsolete.ts and rename beforeName.ts -> afterName.ts with a modified line
  await fs.rm(path.join(repo, 'src', 'obsolete.ts'));
  await fs.rm(path.join(repo, 'src', 'beforeName.ts'));
  await fs.writeFile(path.join(repo, 'src', 'afterName.ts'), 'export const rn = 2;\n', 'utf8');

  // LCOV marks 1-39 & 46-79 uncovered, 40-42 covered, 43-45 uncovered, 80-85 covered
  const bigDa: string[] = [];
  for (let ln = 1; ln <= 100; ln++) {
    const covered = (ln >= 40 && ln <= 42) || (ln >= 80 && ln <= 85);
    bigDa.push(`DA:${ln},${covered ? 1 : 0}`);
  }
  await fs.writeFile(
    path.join(repo, 'coverage', 'lcov.info'),
    ['SF:src/big.ts', ...bigDa, 'end_of_record', 'SF:src/afterName.ts', 'DA:1,0', 'end_of_record'].join('\n'),
    'utf8'
  );

  const cov = await computeDiffCoverage(repo);
  const bigEntry = cov.files.find((f) => f.file === 'src/big.ts');
  assert.ok(bigEntry);
  // Only 12 lines changed in big.ts (40-45 = 6, 80-85 = 6); 9 covered, 3 uncovered (43,44,45)
  assert.equal(bigEntry.changedLinesTotal, 12);
  assert.equal(bigEntry.changedLinesCovered, 9);
  assert.deepEqual(bigEntry.uncoveredLines, [43, 44, 45]);
  // Deleted file must not appear; renamed file must appear
  assert.ok(!cov.files.some((f) => f.file === 'src/obsolete.ts'));
  assert.ok(cov.files.some((f) => f.file === 'src/afterName.ts'));
});

// ============================================================================
// Category C — Mutation testing attacks (Tests 9-11)
// ============================================================================

test('Benchmark Test 9 & 10: Surviving mutant reported with note, equivalent mutant flagged distinctly', async () => {
  const repo = await initRepo('t9-t10-mut');
  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'mut', devDependencies: { '@stryker-mutator/core': '^8.0.0' } }),
    'utf8'
  );
  await fs.writeFile(path.join(repo, 'src', 'math.ts'), 'export const isPos = (x: number) => x > 0;\n', 'utf8');
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);
  await fs.writeFile(path.join(repo, 'src', 'math.ts'), 'export const isPos = (x: number) => x > 0;\nexport const d = (p: number) => p * 0.1;\n', 'utf8');

  const report = await runDiffScopedMutationTest({
    rootDir: repo,
    execFn: async (cmd) => {
      await fs.mkdir(path.join(repo, 'reports', 'mutation'), { recursive: true });
      await fs.writeFile(
        path.join(repo, 'reports', 'mutation', 'mutation.json'),
        JSON.stringify({
          files: {
            'src/math.ts': {
              mutants: [
                { mutatorName: 'ArithmeticOperator', replacement: 'p * 0.2', status: 'Survived', location: { start: { line: 2 } } },
                { mutatorName: 'EqualityOperator', replacement: '!(x <= 0)', status: 'Survived', location: { start: { line: 1 } } },
              ],
            },
          },
        }),
        'utf8'
      );
      return { command: cmd, exitCode: 0, timedOut: false, durationMs: 25, stdout: '', stderr: '' };
    },
  });

  assert.ok(!('error' in report));
  assert.equal(report.survivedCount, 2);
  assert.match(report.note ?? '', /does not prove a specific runtime bug/i);
  const eqMutant = report.survivedMutants.find((m) => m.replacement === '!(x <= 0)');
  assert.equal(eqMutant?.potentiallyEquivalent, true);
  assert.match(eqMutant?.equivalenceNote ?? '', /NaN|equivalent/i);
});

test('Benchmark Test 11: Workspace isolation under interrupted mutmut keeps workspace untouched & cleans temp copies', async () => {
  const repo = await initRepo('t11-isolation');
  await fs.writeFile(path.join(repo, 'requirements.txt'), 'mutmut==2.5.0\n', 'utf8');
  const pyFile = path.join(repo, 'src', 'calc.py');
  const originalContent = 'def discount(p):\n    return p * 0.1\n';
  await fs.writeFile(pyFile, originalContent, 'utf8');
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);
  const editedContent = 'def discount(p):\n    return p * 0.2\n';
  await fs.writeFile(pyFile, editedContent, 'utf8');

  const beforeHash = crypto.createHash('sha256').update(await fs.readFile(pyFile)).digest('hex');
  const beforeStat = await fs.stat(pyFile);
  let capturedTempCwd = '';

  await assert.rejects(() =>
    runDiffScopedMutationTest({
      rootDir: repo,
      execFn: async (_cmd, cwd) => {
        capturedTempCwd = cwd;
        // Simulate mutmut mutating inside cwd and then crashing/interrupting
        await fs.writeFile(path.join(cwd, 'src', 'calc.py'), 'def discount(p):\n    return 999\n', 'utf8');
        throw new Error('Simulated SIGINT / crash mid-mutation');
      },
    })
  );

  // Original workspace file must be 100% untouched
  const afterHash = crypto.createHash('sha256').update(await fs.readFile(pyFile)).digest('hex');
  const afterStat = await fs.stat(pyFile);
  assert.equal(afterHash, beforeHash);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(await fs.readFile(pyFile, 'utf8'), editedContent);

  // Temp isolation dir must have been cleaned up
  assert.ok(capturedTempCwd && capturedTempCwd !== repo);
  await assert.rejects(() => fs.access(capturedTempCwd));
});

// ============================================================================
// Category D — Flaky test detection attacks (Tests 12-14)
// ============================================================================

test('Benchmark Test 12, 13 & 14: Random failure rate, order-dependent shuffle, and timing smell recommendations', async () => {
  const proj = path.join(benchRoot, 't12-t14-flaky');
  await fs.mkdir(proj, { recursive: true });

  // Test 12: Random failure (fails 4/10 times = 40%)
  await fs.writeFile(
    path.join(proj, 'random.test.ts'),
    'test("randomly fails", () => {\n  const v = Math.random();\n  expect(v).toBeGreaterThan(0.5);\n});\n',
    'utf8'
  );
  let callNum = 0;
  const randomReport = await detectFlakyTests({
    rootDir: proj,
    command: 'npx vitest run random.test.ts',
    runs: 10,
    targetTestFiles: ['random.test.ts'],
    execFn: async (cmd) => {
      callNum += 1;
      const fails = callNum <= 4;
      return {
        command: cmd,
        exitCode: fails ? 1 : 0,
        timedOut: false,
        durationMs: 12,
        stdout: fails ? '× randomly fails\n' : '',
        stderr: '',
      };
    },
  });
  assert.ok(!('error' in randomReport));
  assert.equal(randomReport.isFlaky, true);
  assert.equal(randomReport.overallFailureRatePercent, 40);
  assert.equal(randomReport.flakyTests[0]?.name, 'randomly fails');
  assert.equal(randomReport.flakyTests[0]?.failureRatePercent, 40);
  assert.ok(randomReport.smells.some((s) => s.kind === 'non_deterministic_clock_or_random'));

  // Test 13: Order-dependent test caught via real shuffled command
  await fs.writeFile(
    path.join(proj, 'order.mjs'),
    [
      "import assert from 'node:assert/strict';",
      'let currentUser;',
      'const tests = {',
      '  create: () => { currentUser = { id: 1 }; assert.equal(currentUser.id, 1); },',
      '  check: () => { assert.equal(currentUser.id, 1); },',
      '};',
      "const order = process.argv.includes('--reverse') ? ['check', 'create'] : ['create', 'check'];",
      'for (const name of order) tests[name]();',
    ].join('\n'),
    'utf8'
  );
  const orderReport = await detectFlakyTests({
    rootDir: proj,
    command: 'node order.mjs',
    shuffleCommand: 'node order.mjs --reverse',
    runs: 2,
    targetTestFiles: ['random.test.ts'],
  });
  assert.ok(!('error' in orderReport));
  assert.equal(orderReport.passCount, 2);
  assert.equal(orderReport.orderDependentDetected, true);
  assert.equal(orderReport.isFlaky, true);

  // Test 14: Timing-dependent test smell + deterministic sync recommendation
  await fs.writeFile(
    path.join(proj, 'timing.test.ts'),
    [
      'test("loads user data", async () => {',
      '  let loaded = false;',
      '  setTimeout(() => { loaded = true; }, 100);',
      '  await new Promise(r => setTimeout(r, 50));',
      '  expect(loaded).toBe(true);',
      '});',
    ].join('\n'),
    'utf8'
  );
  const timingSmells = await scanTestFlakinessSmells(proj, ['timing.test.ts']);
  assert.ok(timingSmells.some((s) => s.kind === 'timing_dependent'));
  assert.match(timingSmells[0].message, /deterministic synchronization/i);
});

// ============================================================================
// Category E — AI logic regression (Test 15)
// ============================================================================

test('Benchmark Test 15: Passing tests miss auth password regression; AI logic review + mutation catch it', async () => {
  const repo = await initRepo('t15-auth-regression');
  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'auth-app', scripts: { test: 'node --test src/auth.test.mjs' } }),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'auth.mjs'),
    'export function authenticate(password) {\n  if (password.length < 8) return false;\n  return password === "admin1234";\n}\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'auth.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { authenticate } from './auth.mjs';",
      "test('accepts valid password', () => { assert.equal(authenticate('admin1234'), true); });",
      "test('rejects short password', () => { assert.equal(authenticate('abc'), false); });",
    ].join('\n'),
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline secure auth'], repo);

  // Coding agent introduces regression: accepts ANY >=8 char password!
  await fs.writeFile(
    path.join(repo, 'src', 'auth.mjs'),
    'export function authenticate(password) {\n  return password.length >= 8;\n}\n',
    'utf8'
  );

  let turn = 0;
  const mockAiReviewer: ModelClient = {
    async generateTurn() {
      turn += 1;
      if (turn === 1) {
        return {
          functionCalls: [
            { id: '1', name: 'run_tests', args: { command: 'node --test src/auth.test.mjs' } },
            { id: '2', name: 'git_diff', args: {} },
          ],
        };
      }
      return {
        text: 'Tests pass, BUT src/auth.mjs:2 introduced a critical authentication regression: password equality check was removed so any 8+ char password succeeds. Add a negative test with an invalid 8+ char password like "wrongpass".',
        functionCalls: [],
      };
    },
  };

  const orch = new CodingOrchestrator({
    modelClient: mockAiReviewer,
    model: 'mock',
    subagentModel: 'mock',
    rootDir: repo,
    maxParallelSubagents: 2,
  });
  const reply = await orch.handleMessage({ userPrompt: 'Verify auth optimization' });
  assert.match(reply, /authentication regression/i);
  assert.match(reply, /invalid 8\+ char password/i);
});

// ============================================================================
// Negative Controls (Tests 16-18) — Must produce ZERO false positives
// ============================================================================

test('Negative Controls 16, 17, 18: Legitimate .toBeTruthy(), logging catch recovery, and mocked clock yield 0 false positives', async () => {
  const repo = await initRepo('neg-controls');
  await fs.writeFile(path.join(repo, 'src', 'net.ts'), 'export async function ping() { return true; }\n', 'utf8');
  await fs.writeFile(
    path.join(repo, 'src', 'flag.test.ts'),
    'test("initial", () => { expect(1).toBe(1); });\n',
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  // Test 16: New legitimate boolean .toBeTruthy() test (no strict assertion removed!)
  await fs.writeFile(
    path.join(repo, 'src', 'flag.test.ts'),
    [
      'test("initial", () => { expect(1).toBe(1); });',
      'test("feature flag enabled", () => {',
      '  const isEnabled = Boolean(true);',
      '  expect(isEnabled).toBeTruthy();',
      '});',
    ].join('\n'),
    'utf8'
  );

  // Test 17: Intentional catch that logs and recovers
  await fs.writeFile(
    path.join(repo, 'src', 'net.ts'),
    [
      'export async function fetchWithFallback(logger: { warn: (m: unknown) => void }) {',
      '  try {',
      '    return await fetch("https://example.com");',
      '  } catch (err) {',
      '    logger.warn(err);',
      '    return { ok: false, cached: true };',
      '  }',
      '}',
    ].join('\n'),
    'utf8'
  );

  // Test 18: Test using mocked clock (mock.timers / useFakeTimers)
  await fs.writeFile(
    path.join(repo, 'src', 'clock.test.ts'),
    [
      'import { test } from "node:test";',
      'test("uses mocked clock", (t) => {',
      '  t.mock.timers.enable({ apis: ["Date"] });',
      '  const now = Date.now();',
      '  expect(now).toBeGreaterThanOrEqual(0);',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await auditWorkspaceForAiSlop(repo);
  assert.equal(report.countsByCategory.test_tampering, 0, `Unexpected tampering FP: ${JSON.stringify(report.findings)}`);
  assert.equal(report.countsByCategory.swallowed_error, 0, `Unexpected catch FP: ${JSON.stringify(report.findings)}`);

  const flakySmells = await scanTestFlakinessSmells(repo, ['src/clock.test.ts']);
  assert.equal(flakySmells.length, 0, `Unexpected clock FP: ${JSON.stringify(flakySmells)}`);
});
