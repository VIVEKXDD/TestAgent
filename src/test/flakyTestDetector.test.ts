import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  detectFlakyTests,
  extractFailingTestNames,
  scanTestFlakinessSmells,
} from '../tools/flakyTestDetector.js';

let tempRoot: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-flaky-'));
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

test('extractFailingTestNames parses node, vitest/jest, pytest, go, and cargo failures', () => {
  const sample = [
    '✖ intermittent auth test (4.2ms)',
    '● Checkout › handles race condition',
    'FAILED tests/test_sync.py::test_retry - AssertionError',
    '--- FAIL: TestCacheExpiry (0.01s)',
    'test store::tests::concurrent_write ... FAILED',
  ].join('\n');

  const names = extractFailingTestNames(sample);
  assert.deepEqual(names, [
    'intermittent auth test',
    'Checkout › handles race condition',
    'tests/test_sync.py::test_retry',
    'TestCacheExpiry',
    'store::tests::concurrent_write',
  ]);
});

test('detectFlakyTests runs real intermittent test repeatedly and computes failure frequency', async () => {
  const proj = path.join(tempRoot, 'intermittent-proj');
  await fs.mkdir(proj, { recursive: true });

  await fs.writeFile(
    path.join(proj, 'flaky.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "import { test } from 'node:test';",
      "const counterFile = path.join(process.cwd(), '.run-count');",
      'const count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) + 1 : 1;',
      'fs.writeFileSync(counterFile, String(count), "utf8");',
      "test('sometimes fails on run 2', () => {",
      '  assert.notEqual(count, 2);',
      '});',
      "test('always passes', () => {",
      '  assert.equal(1 + 1, 2);',
      '});',
    ].join('\n'),
    'utf8'
  );

  const report = await detectFlakyTests({
    rootDir: proj,
    command: 'node --test flaky.test.mjs',
    runs: 3,
  });

  assert.ok(!('error' in report));
  assert.equal(report.runsExecuted, 3);
  assert.equal(report.passCount, 2);
  assert.equal(report.failCount, 1);
  assert.equal(report.overallFailureRatePercent, 33.3);
  assert.equal(report.isFlaky, true);
  assert.equal(report.flakyTests.length, 1);
  assert.equal(report.flakyTests[0]?.name, 'sometimes fails on run 2');
  assert.equal(report.flakyTests[0]?.failures, 1);
  assert.equal(report.flakyTests[0]?.failureRatePercent, 33.3);
});

test('detectFlakyTests detects order-dependent failures, respects approval denial, and finds timing/randomness smells', async () => {
  const smellDir = path.join(tempRoot, 'smells');
  await fs.mkdir(smellDir, { recursive: true });

  await fs.writeFile(
    path.join(smellDir, 'timing.test.ts'),
    [
      'it("uses real timeout and clock", async () => {',
      '  await new Promise((r) => setTimeout(r, 20));',
      '  const x = Date.now() + Math.random();',
      '  expect(x).toBeGreaterThan(0);',
      '});',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(smellDir, 'mocked.test.ts'),
    [
      'vi.useFakeTimers();',
      'it("uses fake timers safely", () => {',
      '  expect(Date.now()).toBeGreaterThan(0);',
      '});',
    ].join('\n'),
    'utf8'
  );

  const smells = await scanTestFlakinessSmells(smellDir);
  assert.ok(smells.some((s) => s.file === 'timing.test.ts' && s.kind === 'timing_dependent'));
  assert.ok(smells.some((s) => s.file === 'timing.test.ts' && s.kind === 'non_deterministic_clock_or_random'));
  assert.ok(!smells.some((s) => s.file === 'mocked.test.ts' && s.kind === 'non_deterministic_clock_or_random'));

  const denied = await detectFlakyTests({
    rootDir: smellDir,
    command: 'npm test',
    runs: 3,
    ctx: { rootDir: smellDir, agentId: 't', requestApproval: async () => false },
  });
  assert.ok('error' in denied);

  const orderReport = await detectFlakyTests({
    rootDir: smellDir,
    command: 'npm test',
    shuffleCommand: 'npm test -- --shuffle',
    runs: 2,
    execFn: async (cmd) => ({
      command: cmd,
      exitCode: cmd.includes('--shuffle') ? 1 : 0,
      timedOut: false,
      durationMs: 10,
      stdout: '',
      stderr: '',
    }),
  });
  assert.ok(!('error' in orderReport));
  assert.equal(orderReport.orderDependentDetected, true);
  assert.equal(orderReport.isFlaky, true);
});
