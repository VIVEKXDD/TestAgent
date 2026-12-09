import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { runAgentLoop } from '../agents/agentLoop.js';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { detectTestCommand } from '../tools/commandTools.js';
import { formatProductSurfaceContext, mapProductSurface } from '../tools/productSurfaceTools.js';
import type { ModelClient } from '../tools/types.js';
import { createWorkspaceTools } from '../tools/workspaceTools.js';

let tempRoot: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-product-surface-'));
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

test('mapProductSurface and detectTestCommand handle nested monorepos and real-world product bug signals', async () => {
  const repo = path.join(tempRoot, 'brandbid-like');
  await fs.mkdir(path.join(repo, 'brandbid', 'apps', 'web', 'src', 'app', 'api', 'checkout'), { recursive: true });
  await fs.mkdir(path.join(repo, 'brandbid', 'apps', 'web', 'src', 'components'), { recursive: true });
  await fs.mkdir(path.join(repo, 'brandbid', 'deploy', 'supabase', 'migrations'), { recursive: true });

  await fs.writeFile(
    path.join(repo, 'brandbid', 'apps', 'web', 'package.json'),
    JSON.stringify({
      name: 'web',
      scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' },
      dependencies: { next: '15.0.0', '@supabase/supabase-js': '2.0.0', stripe: '17.0.0' },
    }),
    'utf8'
  );

  await fs.writeFile(
    path.join(repo, 'brandbid', 'apps', 'web', 'src', 'app', 'api', 'checkout', 'route.ts'),
    [
      'export async function POST(req: Request) {',
      '  const { price, userId } = await req.json();',
      '  const { data } = await supabase.from("orders").insert({ price, userId });',
      '  return Response.json({ ok: true, data });',
      '}',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(repo, 'brandbid', 'apps', 'web', 'src', 'components', 'Catalog.tsx'),
    [
      "'use client';",
      'const adminKey = process.env.SUPABASE_SERVICE_ROLE_KEY;',
      'export const mockProducts = [{ id: 1, title: "Demo" }];',
      'export function Catalog() { return adminKey ? null : null; }',
    ].join('\n'),
    'utf8'
  );

  await fs.writeFile(
    path.join(repo, 'brandbid', 'deploy', 'supabase', 'migrations', '001_init.sql'),
    'CREATE TABLE public.orders (id uuid primary key, total numeric);\n',
    'utf8'
  );

  const detected = await detectTestCommand(repo);
  assert.equal(detected.detected, true);
  assert.equal(detected.framework, 'monorepo');
  assert.equal(detected.command, 'npm --prefix brandbid/apps/web test');
  assert.ok(detected.diagnosticScripts?.includes('npm --prefix brandbid/apps/web run typecheck'));

  const surface = await mapProductSurface(repo);
  assert.ok(surface.detectedStacks.includes('Next.js'));
  assert.ok(surface.detectedStacks.includes('Supabase'));
  assert.ok(surface.detectedStacks.includes('Stripe'));
  assert.ok(surface.apiRoutes.includes('brandbid/apps/web/src/app/api/checkout/route.ts'));
  assert.ok(surface.moneyOrCoreFiles.includes('brandbid/apps/web/src/app/api/checkout/route.ts'));
  assert.ok(surface.databaseAndMigrations.includes('brandbid/deploy/supabase/migrations/001_init.sql'));

  const categories = new Set(surface.productBugSignals.map((s) => s.category));
  assert.ok(categories.has('client_trusted_input'));
  assert.ok(categories.has('ignored_async_error'));
  assert.ok(categories.has('exposed_secret_in_client'));
  assert.ok(categories.has('mock_data_in_prod'));
  assert.ok(categories.has('missing_rls_policy'));
  assert.ok(categories.has('missing_critical_tests'));

  const formatted = formatProductSurfaceContext(surface);
  assert.match(formatted, /brandbid\/apps\/web\/src\/app\/api\/checkout\/route\.ts/);
});

test('runAgentLoop blocks lazy directory-only punt when requireInspectionBeforeAnswer is enabled', async () => {
  const repo = path.join(tempRoot, 'nudge-repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'pay.ts'), 'export const fee = 10;\n', 'utf8');

  let turn = 0;
  const mockClient: ModelClient = {
    async generateTurn(params) {
      turn += 1;
      if (turn === 1) {
        return {
          functionCalls: [{ id: 'c1', name: 'list_files', args: {} }],
        };
      }
      if (turn === 2) {
        return {
          text: 'The data appears to be a list of file paths. Please provide more context.',
          functionCalls: [],
        };
      }
      if (turn === 3) {
        const lastMsg = params.contents[params.contents.length - 1];
        const txt = lastMsg?.parts?.[0]?.text ?? '';
        assert.match(txt, /Do NOT stop at a file listing/i);
        return {
          functionCalls: [{ id: 'c2', name: 'read_file', args: { path: 'src/pay.ts' } }],
        };
      }
      return {
        text: 'Inspected src/pay.ts:1 and verified fee calculation.',
        functionCalls: [],
      };
    },
  };

  const result = await runAgentLoop({
    modelClient: mockClient,
    model: 'mock-ollama',
    systemInstruction: 'TestAgent',
    userPrompt: 'Audit this repo for bugs',
    tools: createWorkspaceTools().filter((t) => t.risk === 'read'),
    toolContext: { rootDir: repo, agentId: 'test-nudge' },
    requireInspectionBeforeAnswer: true,
  });

  assert.equal(turn, 4);
  assert.match(result.text, /src\/pay\.ts:1/);
});

test('CodingOrchestrator injects pre-scanned product surface context into Turn 1 system instruction', async () => {
  const repo = path.join(tempRoot, 'orch-surface');
  await fs.mkdir(path.join(repo, 'src', 'api'), { recursive: true });
  await fs.writeFile(
    path.join(repo, 'src', 'api', 'orders.ts'),
    'export async function createOrder(req: any) { const { total } = req.body; return total; }\n',
    'utf8'
  );

  let seenSystemInstruction = '';
  const mockClient: ModelClient = {
    async generateTurn(params) {
      seenSystemInstruction = params.systemInstruction;
      if (params.contents.length === 1) {
        return {
          functionCalls: [{ id: 'r1', name: 'read_file', args: { path: 'src/api/orders.ts' } }],
        };
      }
      return {
        text: 'Verified critical issue in src/api/orders.ts:1 — client-supplied total trusted directly.',
        functionCalls: [],
      };
    },
  };

  const orch = new CodingOrchestrator({
    modelClient: mockClient,
    model: 'qwen2.5-coder:7b',
    subagentModel: 'qwen2.5-coder:7b',
    rootDir: repo,
    maxParallelSubagents: 2,
  });

  const reply = await orch.handleMessage({ userPrompt: 'Find bugs in this product' });
  assert.match(seenSystemInstruction, /Pre-Scanned Product Surface/);
  assert.match(seenSystemInstruction, /src\/api\/orders\.ts/);
  assert.match(reply, /src\/api\/orders\.ts:1/);
});
