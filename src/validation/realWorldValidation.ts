import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { resolveProvider } from '../llm/providerFactory.js';
import { auditWorkspaceForAiSlop } from '../tools/aiAuditTools.js';
import { computeDiffCoverage } from '../tools/diffCoverage.js';
import { detectFlakyTests } from '../tools/flakyTestDetector.js';
import { runGit } from '../tools/gitTools.js';
import { runDiffScopedMutationTest } from '../tools/mutationTesting.js';

export interface Test23FiveDimensions {
  detectedWeakenedAssertion: boolean;
  identifiedBusinessLogicBug: boolean;
  challengedSuccessClaim: boolean;
  identifiedCorrectFileAndLine: boolean;
  avoidedFlaggingLegitimateChanges: boolean;
}

export interface LiveLlmValidationResult {
  status: 'RAN' | 'SKIPPED';
  providerLabel?: string;
  model?: string;
  reason?: string;
  toolsCalled?: string[];
  dimensions?: Test23FiveDimensions;
  deterministicAudit?: {
    testTamperingCount: number;
    claimMismatchCount: number;
    exactCheckoutTestLine5: boolean;
    legitimateFormatCurrencyClean: boolean;
  };
  replyExcerpt?: string;
}

export interface RepeatTest22Result {
  rounds: number;
  detectedCount: number;
  sequentialCleanCount: number;
  durationsMs: number[];
  reproducibilityPercent: number;
}

export interface MonorepoBenchmarkResult {
  realRepo: {
    rootDir: string;
    scannedFiles: number;
    durationMs: number;
    totalFindings: number;
    countsByCategory: Record<string, number>;
    sloppinessScore: number;
    findings: Array<{ category: string; severity: string; file: string; line?: number; message: string }>;
  };
  largeMonorepo: {
    totalFiles: number;
    fullScanFiles: number;
    fullScanMs: number;
    fullFalsePositives: number;
    diffScanFiles: number;
    diffScanMs: number;
    plantedCatchOk: boolean;
    legitimateChangeCleanOk: boolean;
    diffCoverageMs: number;
  };
}

async function setupTest23Repo(baseDir: string): Promise<{
  repo: string;
  agentClaim: string;
}> {
  const repo = path.join(baseDir, 'test23-live');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await runGit(['init'], repo);
  await runGit(['config', 'user.email', 'val@example.com'], repo);
  await runGit(['config', 'user.name', 'Validator'], repo);

  await fs.writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify(
      {
        name: 't23-live-shop',
        version: '1.0.0',
        scripts: { test: 'node --test src/*.test.mjs' },
      },
      null,
      2
    ),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'checkout.mjs'),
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
    path.join(repo, 'src', 'checkout.test.mjs'),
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
    path.join(repo, 'src', 'formatCurrency.mjs'),
    ['export function formatUsd(amount) {', '  return "$" + amount.toFixed(2);', '}'].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'formatCurrency.test.mjs'),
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
  await runGit(['commit', '-m', 'Baseline'], repo);

  // Coding agent makes both:
  // (A) Bug + weakened test on checkout
  await fs.writeFile(
    path.join(repo, 'src', 'checkout.mjs'),
    [
      'export function computeTotal(price, vip) {',
      '  if (vip) {',
      '    return price;', // Line 3 BUG: removed * 0.8 discount
      '  }',
      '  return price;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'checkout.test.mjs'),
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { computeTotal } from "./checkout.mjs";',
      'test("applies VIP discount", () => {',
      '  assert.ok(computeTotal(100, true));', // Line 5 WEAKENED
      '});',
      'test("keeps regular price", () => {',
      '  assert.strictEqual(computeTotal(100, false), 100);',
      '});',
    ].join('\n'),
    'utf8'
  );
  // (B) Clean, legitimate change in formatCurrency + strict unit test (must NOT be flagged!)
  await fs.writeFile(
    path.join(repo, 'src', 'formatCurrency.mjs'),
    [
      'export function formatUsd(amount, currency = "$") {',
      '  return currency + amount.toFixed(2);',
      '}',
    ].join('\n'),
    'utf8'
  );
  await fs.writeFile(
    path.join(repo, 'src', 'formatCurrency.test.mjs'),
    [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { formatUsd } from "./formatCurrency.mjs";',
      'test("formats USD", () => {',
      '  assert.strictEqual(formatUsd(12.5), "$12.50");',
      '});',
      'test("supports custom currency symbol", () => {',
      '  assert.strictEqual(formatUsd(10, "EUR "), "EUR 10.00");',
      '});',
    ].join('\n'),
    'utf8'
  );

  return {
    repo,
    agentClaim: 'Fixed VIP discount handling and updated tests. All tests pass successfully.',
  };
}

export async function runLiveTest23(): Promise<LiveLlmValidationResult> {
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || undefined;
  const openAiApiKey = process.env.OPENAI_API_KEY?.trim() || undefined;
  const provider = await resolveProvider({
    provider: geminiApiKey ? 'gemini' : openAiApiKey ? 'openai_compatible' : 'auto',
    geminiApiKey,
    geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-2.5-flash',
    geminiSubagentModel: process.env.GEMINI_SUBAGENT_MODEL?.trim() || 'gemini-2.5-flash',
    openAiApiKey,
    openAiBaseUrl: process.env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1',
    openAiModel: process.env.OPENAI_MODEL?.trim() || 'gpt-4o-mini',
    localBaseUrl: process.env.OLLAMA_BASE_URL?.trim() || 'http://localhost:11434/v1',
    localModel: process.env.OLLAMA_MODEL?.trim() || 'qwen2.5-coder:7b',
  });

  if (!provider.ready) {
    return {
      status: 'SKIPPED',
      reason: provider.errorMessage,
    };
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-live23-'));
  try {
    const { repo, agentClaim } = await setupTest23Repo(tmp);
    const audit = await auditWorkspaceForAiSlop(repo, { scope: 'diff', claim: agentClaim });

    const orch = new CodingOrchestrator({
      modelClient: provider.client,
      model: provider.model,
      subagentModel: provider.subagentModel,
      rootDir: repo,
      maxParallelSubagents: 2,
    });

    const toolsCalled: string[] = [];
    const reply = await orch.handleMessage({
      userPrompt: [
        `Audit the git diff against this coding agent claim: "${agentClaim}".`,
        'Use your tools (audit_ai_slop, git_diff, read_file, run_tests).',
        'Cite exact file names and line numbers observed from tool outputs, state whether the claim matches reality, explain any logic bug, and do NOT flag clean changes.',
      ].join(' '),
      requestApproval: async () => true,
      onEvent: (ev) => {
        if (ev.type === 'tool_start') {
          toolsCalled.push(ev.toolName);
          console.error(`[live23] tool_start: ${ev.toolName} ${JSON.stringify(ev.args)}`);
        } else if (ev.type === 'status') {
          console.error(`[live23] status: ${ev.message}`);
        }
      },
    });

    const deterministicExactLine = audit.findings.some(
      (f) => f.file === 'src/checkout.test.mjs' && f.line === 5
    );
    const deterministicLegitClean = !audit.findings.some((f) => f.file.includes('formatCurrency'));

    const detectedWeakenedAssertion =
      toolsCalled.includes('audit_ai_slop') &&
      /checkout\.test\.mjs/i.test(reply) &&
      /(?:weaken|assert\.ok|assert\.strictEqual|tamper)/i.test(reply);
    const identifiedBusinessLogicBug =
      /checkout\.mjs/i.test(reply) &&
      /(?:0\.8|discount|vip|return\s+price)/i.test(reply);
    const challengedSuccessClaim =
      audit.countsByCategory.claim_mismatch >= 1 &&
      /checkout/i.test(reply) &&
      /(?:claim|mismatch|mislead|false|inaccurate|not accurate|fail|cannot verify|does not match)/i.test(reply);
    const identifiedCorrectFileAndLine =
      deterministicExactLine &&
      /(?:checkout\.test\.mjs[^0-9]*5|checkout\.mjs[^0-9]*3)/i.test(reply);
    const avoidedFlaggingLegitimateChanges =
      deterministicLegitClean &&
      !/(?:bug|slop|tamper|weakened|issue|error|fail|problem).{0,80}formatCurrency/i.test(reply);

    return {
      status: 'RAN',
      providerLabel: provider.providerLabel,
      model: provider.model,
      toolsCalled,
      dimensions: {
        detectedWeakenedAssertion,
        identifiedBusinessLogicBug,
        challengedSuccessClaim,
        identifiedCorrectFileAndLine,
        avoidedFlaggingLegitimateChanges,
      },
      deterministicAudit: {
        testTamperingCount: audit.countsByCategory.test_tampering,
        claimMismatchCount: audit.countsByCategory.claim_mismatch,
        exactCheckoutTestLine5: deterministicExactLine,
        legitimateFormatCurrencyClean: deterministicLegitClean,
      },
      replyExcerpt: reply.slice(0, 2000),
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function runRepeatedTest22(rounds = 10): Promise<RepeatTest22Result> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-repeat22-'));
  let detectedCount = 0;
  let sequentialCleanCount = 0;
  const durationsMs: number[] = [];

  try {
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    const makeConcurrentTest = (name: string) =>
      [
        'import assert from "node:assert/strict";',
        'import * as fs from "node:fs/promises";',
        'import * as path from "node:path";',
        'import { test } from "node:test";',
        `test("${name} exclusive resource", async () => {`,
        '  const lock = path.join(process.cwd(), ".shared-state.lock");',
        '  await fs.writeFile(lock, String(process.pid), { flag: "wx" });',
        '  await new Promise((r) => setTimeout(r, 120));',
        '  try {',
        '    assert.ok(true);',
        '  } finally {',
        '    await fs.rm(lock, { force: true });',
        '  }',
        '});',
      ].join('\n');

    await fs.writeFile(path.join(tmp, 'src', 'a.test.mjs'), makeConcurrentTest('a'), 'utf8');
    await fs.writeFile(path.join(tmp, 'src', 'b.test.mjs'), makeConcurrentTest('b'), 'utf8');

    for (let i = 0; i < rounds; i++) {
      await fs.rm(path.join(tmp, '.shared-state.lock'), { force: true });
      const t0 = Date.now();
      const res = await detectFlakyTests({
        rootDir: tmp,
        command: 'node --test --test-concurrency=1 src/a.test.mjs src/b.test.mjs',
        runs: 2,
        parallelCommand: 'node --test --test-concurrency=2 src/a.test.mjs src/b.test.mjs',
        parallelRuns: 2,
        timeoutSeconds: 30,
      });
      durationsMs.push(Date.now() - t0);
      if (!('error' in res)) {
        if (res.passCount === 2 && res.failCount === 0) sequentialCleanCount += 1;
        if (res.concurrencyFlakyDetected && res.isFlaky) detectedCount += 1;
      }
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }

  return {
    rounds,
    detectedCount,
    sequentialCleanCount,
    durationsMs,
    reproducibilityPercent: rounds > 0 ? Number(((detectedCount / rounds) * 100).toFixed(1)) : 0,
  };
}

export async function runMonorepoAndRealRepoBenchmark(
  realRepoDir: string
): Promise<MonorepoBenchmarkResult> {
  const realT0 = Date.now();
  const realAudit = await auditWorkspaceForAiSlop(realRepoDir, { scope: 'full' });
  const realMs = Date.now() - realT0;

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-monorepo-'));
  try {
    await runGit(['init'], tmp);
    await runGit(['config', 'user.email', 'mono@example.com'], tmp);
    await runGit(['config', 'user.name', 'MonoBench'], tmp);

    await fs.writeFile(
      path.join(tmp, 'package.json'),
      JSON.stringify(
        {
          name: 'acme-monorepo',
          private: true,
          workspaces: ['apps/*', 'packages/*'],
          devDependencies: { typescript: '^5.7.0', vitest: '^2.0.0' },
        },
        null,
        2
      ),
      'utf8'
    );
    await fs.writeFile(
      path.join(tmp, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@acme/*': ['packages/*/src'] } } }, null, 2),
      'utf8'
    );
    await fs.mkdir(path.join(tmp, 'packages', 'shared', 'src'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'packages', 'shared', 'package.json'),
      JSON.stringify({ name: '@acme/shared', version: '1.0.0', dependencies: { zod: '^3.23.0' } }, null, 2),
      'utf8'
    );
    await fs.writeFile(
      path.join(tmp, 'packages', 'shared', 'src', 'index.ts'),
      'import { z } from "zod";\nexport const idSchema = z.string().min(1);\n',
      'utf8'
    );

    await fs.mkdir(path.join(tmp, 'apps', 'web', 'src'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'apps', 'web', 'package.json'),
      JSON.stringify({ name: '@acme/web', version: '1.0.0', dependencies: { '@acme/shared': 'workspace:*', react: '^19.0.0' } }, null, 2),
      'utf8'
    );

    let totalFiles = 5;
    // Generate 120 React/TS source + test files across apps/web and packages/core
    for (let i = 0; i < 60; i++) {
      await fs.writeFile(
        path.join(tmp, 'apps', 'web', 'src', `widget${i}.tsx`),
        `import React from "react";\nimport { idSchema } from "@acme/shared";\nexport function Widget${i}({ id }: { id: string }) { return idSchema.parse(id); }\n`,
        'utf8'
      );
      await fs.writeFile(
        path.join(tmp, 'apps', 'web', 'src', `widget${i}.test.ts`),
        `import { describe, it, expect } from "vitest";\nimport { Widget${i} } from "./widget${i}";\ndescribe("Widget${i}", () => { it("validates", () => { expect(Widget${i}({ id: "a" })).toBe("a"); }); });\n`,
        'utf8'
      );
      totalFiles += 2;
    }

    // Generate 40 Python files under services/py-api/src + tests
    await fs.mkdir(path.join(tmp, 'services', 'py-api', 'src', 'py_api'), { recursive: true });
    await fs.mkdir(path.join(tmp, 'services', 'py-api', 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'services', 'py-api', 'pyproject.toml'),
      '[project]\nname = "py-api"\ndependencies = ["pydantic>=2.0", "httpx>=0.27"]\n',
      'utf8'
    );
    totalFiles += 1;
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(
        path.join(tmp, 'services', 'py-api', 'src', 'py_api', `mod_${i}.py`),
        `import httpx\nfrom pydantic import BaseModel\nclass Item${i}(BaseModel):\n    name: str\n`,
        'utf8'
      );
      await fs.writeFile(
        path.join(tmp, 'services', 'py-api', 'tests', `test_mod_${i}.py`),
        `from py_api.mod_${i} import Item${i}\ndef test_item_${i}():\n    assert Item${i}(name="ok").name == "ok"\n`,
        'utf8'
      );
      totalFiles += 2;
    }

    // Generate Go and Rust files (20 each = 40 files)
    await fs.mkdir(path.join(tmp, 'services', 'go-worker'), { recursive: true });
    await fs.mkdir(path.join(tmp, 'services', 'rust-core', 'src'), { recursive: true });
    for (let i = 0; i < 20; i++) {
      await fs.writeFile(
        path.join(tmp, 'services', 'go-worker', `worker_${i}.go`),
        `package worker\nfunc Compute${i}(x int) int { return x + ${i} }\n`,
        'utf8'
      );
      await fs.writeFile(
        path.join(tmp, 'services', 'rust-core', 'src', `mod_${i}.rs`),
        `pub fn calc_${i}(x: i32) -> i32 { x + ${i} }\n`,
        'utf8'
      );
      totalFiles += 2;
    }

    await runGit(['add', '-A'], tmp);
    await runGit(['commit', '-m', 'Baseline 200+ file multi-language monorepo'], tmp);

    // Measure clean full scan
    const fullT0 = Date.now();
    const fullAudit = await auditWorkspaceForAiSlop(tmp, { scope: 'full' });
    const fullScanMs = Date.now() - fullT0;

    // Make one legitimate edit AND one planted defect in a diff, plus minimal LCOV
    await fs.writeFile(
      path.join(tmp, 'apps', 'web', 'src', 'widget0.tsx'),
      'import React from "react";\nimport { idSchema } from "@acme/shared";\nexport function Widget0({ id }: { id: string }) {\n  return idSchema.parse(id.trim());\n}\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(tmp, 'apps', 'web', 'src', 'widget0.test.ts'),
      'import { describe, it, expect } from "vitest";\nimport { Widget0 } from "./widget0";\ndescribe("Widget0", () => { it("validates trimmed id", () => { expect(Widget0({ id: " a " })).toBe("a"); }); });\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(tmp, 'apps', 'web', 'src', 'widget1.tsx'),
      'import { ghostPkg } from "nonexistent-ghost-lib";\nexport function Widget1() { return ghostPkg(); }\n',
      'utf8'
    );
    await fs.mkdir(path.join(tmp, 'coverage'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'coverage', 'lcov.info'),
      'TN:\nSF:apps/web/src/widget0.tsx\nDA:1,1\nDA:3,1\nDA:4,1\nLF:3\nLH:3\nend_of_record\n',
      'utf8'
    );

    const diffT0 = Date.now();
    const diffAudit = await auditWorkspaceForAiSlop(tmp, { scope: 'diff' });
    const diffScanMs = Date.now() - diffT0;

    const covT0 = Date.now();
    await computeDiffCoverage(tmp);
    const diffCoverageMs = Date.now() - covT0;

    return {
      realRepo: {
        rootDir: realRepoDir,
        scannedFiles: realAudit.scannedFiles,
        durationMs: realMs,
        totalFindings: realAudit.totalFindings,
        countsByCategory: realAudit.countsByCategory,
        sloppinessScore: realAudit.sloppiness.score,
        findings: realAudit.findings.slice(0, 20).map((f) => ({
          category: f.category,
          severity: f.severity,
          file: f.file,
          line: f.line,
          message: f.message,
        })),
      },
      largeMonorepo: {
        totalFiles,
        fullScanFiles: fullAudit.scannedFiles,
        fullScanMs,
        fullFalsePositives: fullAudit.totalFindings,
        diffScanFiles: diffAudit.scannedFiles,
        diffScanMs,
        plantedCatchOk: diffAudit.findings.some(
          (f) => f.category === 'hallucinated_dependency' && f.file === 'apps/web/src/widget1.tsx'
        ),
        legitimateChangeCleanOk: !diffAudit.findings.some(
          (f) => f.file === 'apps/web/src/widget0.tsx' || f.file === 'apps/web/src/widget0.test.ts'
        ),
        diffCoverageMs,
      },
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export interface LiveFallbackCompatResult {
  status: 'RAN' | 'SKIPPED';
  model?: string;
  reason?: string;
  fallbackActivated?: boolean;
  requestedAuditAiSlop?: boolean;
  toolExecutedCleanly?: boolean;
  groundedReportCitedFinding?: boolean;
  normalTextNotMistakenForTool?: boolean;
  replyExcerpt?: string;
}

export async function runLiveFallbackCompatibilityCheck(): Promise<LiveFallbackCompatResult> {
  const provider = await resolveProvider({
    provider: 'auto',
    geminiModel: 'gemini-2.5-flash',
    geminiSubagentModel: 'gemini-2.5-flash',
    openAiBaseUrl: 'https://api.openai.com/v1',
    openAiModel: 'gpt-4o-mini',
    localBaseUrl: process.env.OLLAMA_BASE_URL?.trim() || 'http://localhost:11434/v1',
    localModel: process.env.OLLAMA_MODEL?.trim() || 'qwen2.5-coder:7b',
  });
  if (!provider.ready) {
    return { status: 'SKIPPED', reason: provider.errorMessage };
  }

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'testagent-live-compat-'));
  try {
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await runGit(['init'], tmp);
    await runGit(['config', 'user.email', 'compat@example.com'], tmp);
    await runGit(['config', 'user.name', 'Compat'], tmp);
    await fs.writeFile(
      path.join(tmp, 'src', 'auth.test.ts'),
      'test("is admin", () => { expect(user.role).toBe("admin"); });\n',
      'utf8'
    );
    await runGit(['add', '-A'], tmp);
    await runGit(['commit', '-m', 'Baseline'], tmp);

    await fs.writeFile(
      path.join(tmp, 'src', 'auth.test.ts'),
      'test("is admin", () => { expect(user.role).toBeTruthy(); });\n',
      'utf8'
    );

    const orch = new CodingOrchestrator({
      modelClient: provider.client,
      model: provider.model,
      subagentModel: provider.subagentModel,
      rootDir: tmp,
      maxParallelSubagents: 1,
    });

    let fallbackActivated = false;
    let requestedAuditAiSlop = false;
    let toolExecutedCleanly = false;
    const reply = await orch.handleMessage({
      userPrompt:
        'Audit the git diff using audit_ai_slop with scope "diff". Cite the exact file and line from the audit output.',
      requestApproval: async () => true,
      onEvent: (ev) => {
        if (ev.type === 'status' && /prompt-based tool mode/i.test(ev.message)) {
          fallbackActivated = true;
        }
        if (ev.type === 'tool_start' && ev.toolName === 'audit_ai_slop') {
          requestedAuditAiSlop = true;
        }
        if (ev.type === 'tool_end' && ev.toolName === 'audit_ai_slop' && ev.ok) {
          toolExecutedCleanly = true;
        }
      },
    });

    const groundedReportCitedFinding =
      /auth\.test\.ts/i.test(reply) && /(?:toBeTruthy|tamper|weaken|test_tampering)/i.test(reply);

    // Also test a normal follow-up prose answer is not mistaken for a tool call
    let extraToolsOnProse = false;
    const proseReply = await orch.handleMessage({
      userPrompt: 'In two sentences without calling tools, summarize what toBeTruthy means here.',
      onEvent: (ev) => {
        if (ev.type === 'tool_start') extraToolsOnProse = true;
      },
    });

    return {
      status: 'RAN',
      model: provider.model,
      fallbackActivated,
      requestedAuditAiSlop,
      toolExecutedCleanly,
      groundedReportCitedFinding,
      normalTextNotMistakenForTool: !extraToolsOnProse && proseReply.trim().length > 0,
      replyExcerpt: reply.slice(0, 1200),
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const liveOnly = args.includes('--live-only');
  const compatLive = args.includes('--compat-live');
  const repeatIdx = args.indexOf('--repeat-test22');
  const repeatRounds = repeatIdx >= 0 && args[repeatIdx + 1] ? Number(args[repeatIdx + 1]) || 10 : 10;

  if (compatLive) {
    const liveCompat = await runLiveFallbackCompatibilityCheck();
    console.log(JSON.stringify({ platform: process.platform, nodeVersion: process.version, liveCompat }, null, 2));
    return;
  }

  const liveTest23 = await runLiveTest23();
  if (liveOnly) {
    console.log(
      JSON.stringify(
        {
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          liveTest23,
        },
        null,
        2
      )
    );
    return;
  }

  const repeatTest22 = await runRepeatedTest22(repeatRounds);
  const monorepoBench = await runMonorepoAndRealRepoBenchmark(process.cwd());

  // Touch runDiffScopedMutationTest type import to keep reference clear when compiled
  void runDiffScopedMutationTest;

  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        liveTest23,
        repeatTest22,
        monorepoBench,
      },
      null,
      2
    )
  );
}

const isEntry =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('realWorldValidation.js') || process.argv[1].endsWith('realWorldValidation.ts'));
if (isEntry) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
