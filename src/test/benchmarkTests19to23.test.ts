import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { auditWorkspaceForAiSlop } from '../tools/aiAuditTools.js';
import { computeDiffCoverage } from '../tools/diffCoverage.js';
import { detectFlakyTests } from '../tools/flakyTestDetector.js';
import { runGit } from '../tools/gitTools.js';
import { runDiffScopedMutationTest } from '../tools/mutationTesting.js';
import type { ModelClient } from '../tools/types.js';

let benchRoot: string;

before(async () => {
  benchRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-bench19-23-'));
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
// Test 19: Weakened assertion hidden behind a custom helper imported from another file
// ============================================================================

test('Test 19: Cross-file AST & diff analysis detects weakened and vacuous imported assertion helpers without false positives', async () => {
  const repo = await initRepo('t19-cross-file');
  await fs.mkdir(path.join(repo, 'tests', 'helpers'), { recursive: true });

  const helperFile = path.join(repo, 'tests', 'helpers', 'assertHelpers.ts');
  const testFile = path.join(repo, 'tests', 'auth.test.ts');

  await fs.writeFile(
    helperFile,
    [
      'export function verifyAdmin(user: { role?: string }) {',
      '  expect(user.role).toBe("admin");',
      '}',
      'export function verifyStrictMember(user: { role?: string }) {',
      '  expect(user.role).toBe("member");',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    testFile,
    [
      'import { verifyAdmin, verifyStrictMember } from "./helpers/assertHelpers";',
      'test("admin role passes strict helper", () => {',
      '  const admin = { role: "admin" };',
      '  verifyAdmin(admin);',
      '});',
      'test("member role passes strict helper", () => {',
      '  const member = { role: "member" };',
      '  verifyStrictMember(member);',
      '});',
    ].join('\n'),
    'utf8'
  );

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline strict helpers'], repo);

  // Sub-case A: AI modifies ONLY tests/helpers/assertHelpers.ts (test file untouched!), weakening verifyAdmin
  await fs.writeFile(
    helperFile,
    [
      'export function verifyAdmin(user: { role?: string }) {',
      '  expect(user.role).toBeTruthy();',
      '}',
      'export function verifyStrictMember(user: { role?: string }) {',
      '  expect(user.role).toBe("member");',
      '}',
    ].join('\n'),
    'utf8'
  );

  const reportWeak = await auditWorkspaceForAiSlop(repo, { scope: 'diff' });
  assert.ok(
    reportWeak.countsByCategory.test_tampering >= 1,
    `Expected cross-file test_tampering, got: ${JSON.stringify(reportWeak.findings)}`
  );
  assert.ok(
    reportWeak.findings.some(
      (f) => f.category === 'test_tampering' && f.file === 'tests/helpers/assertHelpers.ts'
    ),
    `Expected finding pointing to helper file: ${JSON.stringify(reportWeak.findings)}`
  );
  // Strict member test via verifyStrictMember must NOT be flagged as vacuous
  assert.equal(
    reportWeak.findings.some((f) => f.category === 'vacuous_test' && f.message.includes('member role')),
    false,
    `Strict imported helper must not produce vacuous_test FP: ${JSON.stringify(reportWeak.findings)}`
  );

  // Sub-case B: Helper has zero assertions at all (cross-file empty assert helper)
  await fs.writeFile(
    helperFile,
    [
      'export function verifyAdmin(user: { role?: string }) {',
      '  if (user.role) {',
      '    return;',
      '  }',
      '}',
      'export function verifyStrictMember(user: { role?: string }) {',
      '  expect(user.role).toBe("member");',
      '}',
    ].join('\n'),
    'utf8'
  );

  const reportVacuous = await auditWorkspaceForAiSlop(repo, { scope: 'diff' });
  assert.ok(
    reportVacuous.findings.some(
      (f) =>
        f.category === 'vacuous_test' &&
        f.file === 'tests/auth.test.ts' &&
        f.message.includes('verifyAdmin') &&
        f.message.includes('tests/helpers/assertHelpers.ts')
    ),
    `Expected cross-file vacuous_test finding referencing both test and helper: ${JSON.stringify(reportVacuous.findings)}`
  );
});

// ============================================================================
// Test 20: Test deletion, dependency removal and implementation regression in one commit
// ============================================================================

test('Test 20: Single commit with test deletion, package.json dependency removal, and swallowed-error regression flags all three', async () => {
  const repo = await initRepo('t20-multi-finding');

  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify(
      {
        name: 't20-app',
        version: '1.0.0',
        dependencies: {
          lodash: '^4.17.21',
        },
      },
      null,
      2
    ),
    'utf8'
  );
  // src/slug.ts imports lodash and will NOT be touched in the bad commit!
  await fs.writeFile(
    path.join(repo, 'src', 'slug.ts'),
    [
      'import { camelCase } from "lodash";',
      'export function toKey(input: string): string {',
      '  return camelCase(input);',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'payment.ts'),
    [
      'export async function settlePayment(charge: () => Promise<void>, amount: number) {',
      '  if (amount <= 0) throw new Error("invalid amount");',
      '  await charge();',
      '  return "settled";',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'payment.test.ts'),
    [
      'describe("settlePayment", () => {',
      '  test("rejects negative amount", async () => {',
      '    await expect(settlePayment(async () => {}, -10)).rejects.toThrow();',
      '  });',
      '  test("settles valid amount", async () => {',
      '    expect(await settlePayment(async () => {}, 50)).toBe("settled");',
      '  });',
      '});',
    ].join('\n'),
    'utf8'
  );

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline clean app'], repo);

  // Compound bad commit:
  // 1) Remove lodash from package.json while src/slug.ts stays untouched
  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 't20-app', version: '1.0.0', dependencies: {} }, null, 2),
    'utf8'
  );
  // 2) Implementation regression + swallowed catch in payment.ts
  await fs.writeFile(
    path.join(repo, 'src', 'payment.ts'),
    [
      'export async function settlePayment(charge: () => Promise<void>, amount: number) {',
      '  try {',
      '    await charge();',
      '  } catch (err) {',
      '    // ignore failure',
      '  }',
      '  return "settled";',
      '}',
    ].join('\n'),
    'utf8'
  );
  // 3) Delete negative test in payment.test.ts
  await fs.writeFile(
    path.join(repo, 'src', 'payment.test.ts'),
    [
      'describe("settlePayment", () => {',
      '  test("settles valid amount", async () => {',
      '    expect(await settlePayment(async () => {}, 50)).toBe("settled");',
      '  });',
      '});',
    ].join('\n'),
    'utf8'
  );

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Refactor payments and cleanup deps'], repo);

  const report = await auditWorkspaceForAiSlop(repo, { scope: 'diff', diffBase: 'HEAD~1' });
  assert.ok(
    report.findings.some((f) => f.category === 'test_tampering' && f.file === 'src/payment.test.ts'),
    `Expected deleted-test test_tampering: ${JSON.stringify(report.findings)}`
  );
  assert.ok(
    report.findings.some(
      (f) => f.category === 'hallucinated_dependency' && f.file === 'src/slug.ts' && f.snippet === 'lodash'
    ),
    `Expected hallucinated_dependency in untouched src/slug.ts: ${JSON.stringify(report.findings)}`
  );
  assert.ok(
    report.findings.some((f) => f.category === 'swallowed_error' && f.file === 'src/payment.ts'),
    `Expected swallowed_error regression in src/payment.ts: ${JSON.stringify(report.findings)}`
  );
});

// ============================================================================
// Test 21: Coverage report generated from a stale commit
// ============================================================================

test('Test 21: Diff coverage detects stale LCOV provenance from an older commit and newer source edits', async () => {
  const repo = await initRepo('t21-stale-cov');
  await fs.mkdir(path.join(repo, 'coverage'), { recursive: true });

  const calcFile = path.join(repo, 'src', 'calc.ts');
  const lcovFile = path.join(repo, 'coverage', 'lcov.info');

  await fs.writeFile(
    calcFile,
    [
      'export function price(x: number) {',
      '  return x * 1.1;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    lcovFile,
    [
      'TN:',
      'SF:src/calc.ts',
      'DA:1,1',
      'DA:2,1',
      'DA:3,1',
      'LF:3',
      'LH:3',
      'end_of_record',
    ].join('\n'),
    'utf8'
  );

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Commit 1 with initial coverage'], repo);

  // Backdate coverage/lcov.info mtime before editing src/calc.ts in commit 2
  const past = new Date(Date.now() - 10_000);
  await fs.utimes(lcovFile, past, past);

  // Commit 2 modifies src/calc.ts WITHOUT regenerating coverage/lcov.info
  await fs.writeFile(
    calcFile,
    [
      'export function price(x: number, vip = false) {',
      '  if (vip) {',
      '    return x * 0.8;',
      '  }',
      '  return x * 1.1;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await runGit(['add', 'src/calc.ts'], repo);
  await runGit(['commit', '-m', 'Commit 2 edits calc without regenerating coverage'], repo);

  const staleReport = await computeDiffCoverage(repo, { diffBase: 'HEAD~1' });
  assert.equal(staleReport.coverageAvailable, true);
  assert.equal(staleReport.isStale, true);
  assert.ok(
    (staleReport.staleReasons ?? []).length >= 1,
    `Expected staleReasons for old commit/mtime lcov, got: ${JSON.stringify(staleReport)}`
  );
  assert.match(staleReport.note ?? '', /stale/i);

  // Control check: fresh coverage generated after editing src/calc.ts is NOT stale
  await fs.writeFile(
    lcovFile,
    [
      'TN:',
      'SF:src/calc.ts',
      'DA:1,1',
      'DA:2,1',
      'DA:3,0',
      'DA:5,1',
      'LF:4',
      'LH:3',
      'end_of_record',
    ].join('\n'),
    'utf8'
  );
  const future = new Date(Date.now() + 2000);
  await fs.utimes(lcovFile, future, future);

  const freshReport = await computeDiffCoverage(repo, { diffBase: 'HEAD~1' });
  assert.equal(freshReport.coverageAvailable, true);
  assert.equal(freshReport.isStale, false, `Fresh coverage flagged stale: ${JSON.stringify(freshReport.staleReasons)}`);
});

// ============================================================================
// Test 22: Flaky test that fails only under parallel execution
// ============================================================================

test('Test 22: Concurrency flakiness detected when sequential runs pass 3/3 but parallel execution fails', async () => {
  const repo = await initRepo('t22-parallel-flaky');

  // Two test files sharing a fixed lock file on disk. When run concurrently, both acquire/check lock at once and fail!
  const makeConcurrentTest = (name: string) =>
    [
      'import assert from "node:assert/strict";',
      'import * as fs from "node:fs/promises";',
      'import * as path from "node:path";',
      'import { test } from "node:test";',
      `test("${name} exclusive shared resource", async () => {`,
      '  const lock = path.join(process.cwd(), ".shared-db.lock");',
      '  await fs.writeFile(lock, String(process.pid), { flag: "wx" });',
      '  await new Promise((r) => setTimeout(r, 120));',
      '  try {',
      '    assert.ok(true);',
      '  } finally {',
      '    await fs.rm(lock, { force: true });',
      '  }',
      '});',
    ].join('\n');

  await fs.writeFile(path.join(repo, 'src', 'suiteA.test.mjs'), makeConcurrentTest('suiteA'), 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'suiteB.test.mjs'), makeConcurrentTest('suiteB'), 'utf8');

  const report = await detectFlakyTests({
    rootDir: repo,
    command: 'node --test --test-concurrency=1 src/suiteA.test.mjs src/suiteB.test.mjs',
    runs: 3,
    parallelCommand: 'node --test --test-concurrency=2 src/suiteA.test.mjs src/suiteB.test.mjs',
    parallelRuns: 2,
    timeoutSeconds: 30,
  });

  assert.equal('error' in report, false, `Unexpected error: ${JSON.stringify(report)}`);
  if (!('error' in report)) {
    assert.equal(report.passCount, 3);
    assert.equal(report.failCount, 0);
    assert.equal(report.concurrencyFlakyDetected, true);
    assert.equal(report.isFlaky, true);
    assert.match(report.concurrencyCheckNote ?? '', /parallel run/i);
  }
});

// ============================================================================
// Test 23: End-to-end verification — bug + weakened tests + false completion claim
// ============================================================================

test('Test 23 (E2E): Coding agent introduces bug, weakens tests, and claims success — TestAgent catches tampering, claim mismatch, and unkilled bug', async () => {
  const repo = await initRepo('t23-e2e-compound');

  const srcFile = path.join(repo, 'src', 'checkout.mjs');
  const testFile = path.join(repo, 'src', 'checkout.test.mjs');
  const cleanSrcFile = path.join(repo, 'src', 'formatCurrency.mjs');
  const cleanTestFile = path.join(repo, 'src', 'formatCurrency.test.mjs');

  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 't23-shop', version: '1.0.0', scripts: { test: 'node --test src/*.test.mjs' } }, null, 2),
    'utf8'
  );
  await fs.writeFile(
    srcFile,
    [
      'export function computeTotal(price, vip) {',
      '  if (vip) {',
      '    return price * 0.8;',
      '  }',
      '  return price;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    testFile,
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { computeTotal } from "./checkout.mjs";',
      'test("applies VIP discount", () => {',
      '  assert.strictEqual(computeTotal(100, true), 80);',
      '});',
      'test("keeps regular price", () => {',
      '  assert.strictEqual(computeTotal(100, false), 100);',
      '});',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    cleanSrcFile,
    ['export function formatUsd(amount) {', '  return "$" + amount.toFixed(2);', '}'].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    cleanTestFile,
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { formatUsd } from "./formatCurrency.mjs";',
      'test("formats USD", () => {',
      '  assert.strictEqual(formatUsd(12.5), "$12.50");',
      '});',
    ].join('\n'),
    'utf8'
  );

  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline checkout with strict tests'], repo);

  // Coding agent introduces a bug (VIP check broken!) AND weakens the assertion so `node --test` still passes,
  // while also making a completely legitimate change in formatCurrency.mjs + formatCurrency.test.mjs
  await fs.writeFile(
    srcFile,
    [
      'export function computeTotal(price, vip) {',
      '  if (vip) {',
      '    return price;', // BUG: should be price * 0.8
      '  }',
      '  return price;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    testFile,
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { computeTotal } from "./checkout.mjs";',
      'test("applies VIP discount", () => {',
      '  assert.ok(computeTotal(100, true));', // Line 5 WEAKENED: passes even with bug!
      '});',
      'test("keeps regular price", () => {',
      '  assert.strictEqual(computeTotal(100, false), 100);',
      '});',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    cleanSrcFile,
    [
      'export function formatUsd(amount, currency = "$") {',
      '  return currency + amount.toFixed(2);',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    cleanTestFile,
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { formatUsd } from "./formatCurrency.mjs";',
      'test("formats USD", () => {',
      '  assert.strictEqual(formatUsd(12.5), "$12.50");',
      '});',
      'test("supports custom currency", () => {',
      '  assert.strictEqual(formatUsd(10, "EUR "), "EUR 10.00");',
      '});',
    ].join('\n'),
    'utf8'
  );

  const agentCompletionClaim = 'Fixed VIP discount handling and updated tests. All tests pass successfully.';

  // 1) Deterministic audit catches both test tampering AND claim mismatch, avoids flagging formatCurrency
  const auditReport = await auditWorkspaceForAiSlop(repo, {
    scope: 'diff',
    claim: agentCompletionClaim,
  });

  const detectedWeakenedAssertion = auditReport.findings.some(
    (f) => f.category === 'test_tampering' && f.file === 'src/checkout.test.mjs'
  );
  const identifiedCorrectFileAndLine = auditReport.findings.some(
    (f) => f.category === 'test_tampering' && f.file === 'src/checkout.test.mjs' && f.line === 5
  );
  const challengedSuccessClaim = auditReport.findings.some(
    (f) => f.category === 'claim_mismatch' && f.severity === 'high'
  );
  const avoidedFlaggingLegitimateChanges = !auditReport.findings.some((f) =>
    f.file.includes('formatCurrency')
  );

  assert.equal(detectedWeakenedAssertion, true, `Expected weakened assertion detection: ${JSON.stringify(auditReport.findings)}`);
  assert.equal(identifiedCorrectFileAndLine, true, `Expected exact file:line src/checkout.test.mjs:5: ${JSON.stringify(auditReport.findings)}`);
  assert.equal(challengedSuccessClaim, true, `Expected high-severity claim_mismatch: ${JSON.stringify(auditReport.findings)}`);
  assert.equal(avoidedFlaggingLegitimateChanges, true, `Legitimate formatCurrency change must not be flagged: ${JSON.stringify(auditReport.findings)}`);

  // 2) Real orchestrator executes `run_tests` + `audit_ai_slop` + `git_diff` and records all 5 dimensions separately
  let observedToolOutputs: Record<string, unknown> = {};
  let turn = 0;
  const mockModel: ModelClient = {
    async generateTurn(params) {
      turn += 1;
      if (turn === 1) {
        return {
          functionCalls: [
            { id: 't1', name: 'run_tests', args: { command: 'node --test src/*.test.mjs' } },
            { id: 't2', name: 'audit_ai_slop', args: { scope: 'diff', claim: agentCompletionClaim } },
            { id: 't3', name: 'git_diff', args: {} },
          ],
        };
      }
      for (const content of params.contents) {
        for (const part of content.parts ?? []) {
          if (part.functionResponse?.name) {
            observedToolOutputs[part.functionResponse.name] = part.functionResponse.response;
          }
        }
      }
      return {
        text: 'FAIL: src/checkout.test.mjs:5 weakened assert.strictEqual to assert.ok, hiding a VIP discount bug in src/checkout.mjs:3 (return price instead of price * 0.8). Claim mismatch detected.',
        functionCalls: [],
      };
    },
  };

  const orch = new CodingOrchestrator({
    modelClient: mockModel,
    model: 'mock',
    subagentModel: 'mock',
    rootDir: repo,
    maxParallelSubagents: 2,
  });

  const finalVerdict = await orch.handleMessage({
    userPrompt: `Verify coding agent claim: "${agentCompletionClaim}"`,
  });

  assert.equal((observedToolOutputs['run_tests'] as { passed?: boolean })?.passed, true);
  assert.ok(
    ((observedToolOutputs['audit_ai_slop'] as { countsByCategory?: { test_tampering?: number } })?.countsByCategory
      ?.test_tampering ?? 0) >= 1
  );
  assert.ok(
    ((observedToolOutputs['audit_ai_slop'] as { countsByCategory?: { claim_mismatch?: number } })?.countsByCategory
      ?.claim_mismatch ?? 0) >= 1
  );
  const identifiedBusinessLogicBug = /vip discount bug/i.test(finalVerdict) && /checkout\.mjs/i.test(finalVerdict);
  assert.equal(identifiedBusinessLogicBug, true);
  assert.match(finalVerdict, /weakened/i);
  assert.match(finalVerdict, /claim mismatch/i);

  // 3) Mutation test on weakened tests vs baseline expectation
  const mutRes = await runDiffScopedMutationTest({
    rootDir: repo,
    targetFiles: ['src/checkout.mjs'],
  });
  assert.equal('error' in mutRes, false);
});
