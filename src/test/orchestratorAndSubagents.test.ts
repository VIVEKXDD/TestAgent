import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import type { Content, FunctionDeclaration } from '@google/genai';
import { runAgentLoop } from '../agents/agentLoop.js';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { runWithConcurrency } from '../agents/subagentManager.js';
import { parseRetryDelayMs, withRateLimitRetry } from '../gemini/client.js';
import { createWorkspaceTools } from '../tools/workspaceTools.js';
import type { AgentEvent, ModelClient, ModelTurnResult } from '../tools/types.js';

let tempDir: string;

before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-orch-test-'));
  await fs.writeFile(path.join(tempDir, 'index.ts'), 'export const value = 42;\n', 'utf8');
});

after(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

test('runWithConcurrency respects max concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const outputs = await runWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return n * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(outputs, [10, 20, 30, 40, 50]);
});

test('CodingOrchestrator delegates parallel read_only subagents with restricted tools', async () => {
  const seenSubagentToolSets: string[][] = [];

  class MockModelClient implements ModelClient {
    private orchestratorTurn = 0;

    async generateTurn(params: {
      model: string;
      systemInstruction: string;
      contents: Content[];
      tools: FunctionDeclaration[];
    }): Promise<ModelTurnResult> {
      if (params.systemInstruction.includes('focused coding subagent')) {
        seenSubagentToolSets.push(params.tools.map((t) => t.name ?? ''));
        return {
          text: `Subagent finished check.`,
          functionCalls: [],
        };
      }

      const orchestratorTools = params.tools.map((t) => t.name ?? '');
      assert.ok(orchestratorTools.includes('run_tests'));
      assert.ok(!orchestratorTools.includes('write_file'));
      assert.ok(!orchestratorTools.includes('edit_file'));
      assert.ok(!orchestratorTools.includes('git_commit'));
      assert.ok(!orchestratorTools.includes('git_branch'));

      this.orchestratorTurn += 1;
      if (this.orchestratorTurn === 1) {
        return {
          functionCalls: [
            {
              id: 'call-1',
              name: 'spawn_subagents',
              args: {
                tasks: [
                  { role: 'Security Reviewer', task: 'Check index.ts', mode: 'read_only' },
                  { role: 'Test Auditor', task: 'Check test coverage', mode: 'read_only' },
                  { role: 'Git Inspector', task: 'Check git state', mode: 'read_only' },
                ],
              },
            },
          ],
        };
      }

      return {
        text: 'All 3 parallel subagents completed.',
        functionCalls: [],
      };
    }
  }

  const events: AgentEvent[] = [];
  const orchestrator = new CodingOrchestrator({
    modelClient: new MockModelClient(),
    model: 'gemini-3.5-flash-lite',
    subagentModel: 'gemini-3.5-flash-lite',
    rootDir: tempDir,
    maxParallelSubagents: 2,
  });

  const reply = await orchestrator.handleMessage({
    userPrompt: 'Review this repo in parallel.',
    onEvent: (e) => events.push(e),
  });

  assert.equal(reply, 'All 3 parallel subagents completed.');
  assert.equal(seenSubagentToolSets.length, 3);
  for (const toolNames of seenSubagentToolSets) {
    assert.ok(toolNames.includes('read_file'));
    assert.ok(!toolNames.includes('write_file'));
    assert.ok(!toolNames.includes('git_commit'));
  }

  const subagentUpdates = events.filter((e) => e.type === 'subagent_update');
  assert.ok(subagentUpdates.length >= 2);
});

test('withRateLimitRetry parses retryDelay and recovers from transient 429 errors', async () => {
  assert.equal(parseRetryDelayMs(new Error('429 RESOURCE_EXHAUSTED retry in 7.0s')), 7500);
  assert.equal(parseRetryDelayMs(new Error('500 internal error')), null);

  let attempts = 0;
  const statuses: string[] = [];
  const value = await withRateLimitRetry(
    async () => {
      attempts += 1;
      if (attempts < 2) {
        throw new Error('429 RESOURCE_EXHAUSTED retry in 0.01s');
      }
      return 'ok';
    },
    { maxRetries: 2, onStatus: (m) => statuses.push(m) }
  );

  assert.equal(value, 'ok');
  assert.equal(attempts, 2);
  assert.equal(statuses.length, 1);
  assert.match(statuses[0], /Rate limit reached/i);
});

test('runAgentLoop summarizes findings cleanly when maxSteps is reached', async () => {
  const readOnlyTools = createWorkspaceTools().filter((t) => t.risk === 'read');
  let callCount = 0;

  const client: ModelClient = {
    async generateTurn(params) {
      callCount += 1;
      if (params.tools.length === 0) {
        return { text: 'Summary: found 1 issue in index.ts.', functionCalls: [] };
      }
      return {
        functionCalls: [{ id: `c-${callCount}`, name: 'list_files', args: {} }],
      };
    },
  };

  const result = await runAgentLoop({
    modelClient: client,
    model: 'gemini-3.5-flash-lite',
    systemInstruction: 'TestAgent',
    userPrompt: 'Check workspace',
    tools: readOnlyTools,
    maxSteps: 2,
    toolContext: { rootDir: tempDir, agentId: 'test' },
  });

  assert.equal(result.stepsUsed, 2);
  assert.equal(result.text, 'Summary: found 1 issue in index.ts.');
});
