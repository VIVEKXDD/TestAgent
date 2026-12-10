import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { Content, FunctionDeclaration } from '@google/genai';
import { SlopOrchestrator } from '../slop/slopOrchestrator.js';
import * as testingSuite from '../testing/index.js';
import type { ModelClient, ModelTurnResult } from '../tools/types.js';

test('SlopOrchestrator exposes strictly sloppiness & read-only tools without testing/exec tools', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-slop-split-'));
  try {
    await fs.writeFile(path.join(tmp, 'index.ts'), 'export const a = 1;\n', 'utf8');
    const seenSubagentTools: string[][] = [];
    let turn = 0;

    const client: ModelClient = {
      async generateTurn(params: {
        model: string;
        systemInstruction: string;
        contents: Content[];
        tools: FunctionDeclaration[];
      }): Promise<ModelTurnResult> {
        if (params.systemInstruction.includes('focused coding subagent')) {
          seenSubagentTools.push(params.tools.map((t) => t.name ?? ''));
          return { text: 'Subagent clean.', functionCalls: [] };
        }
        const toolNames = params.tools.map((t) => t.name ?? '');
        assert.ok(toolNames.includes('audit_ai_slop'));
        assert.ok(toolNames.includes('map_product_surface'));
        assert.ok(toolNames.includes('git_diff'));
        assert.ok(!toolNames.includes('run_tests'));
        assert.ok(!toolNames.includes('detect_test_runner'));
        assert.ok(!toolNames.includes('check_diff_coverage'));
        assert.ok(!toolNames.includes('detect_flaky_tests'));
        assert.ok(!toolNames.includes('run_mutation_test'));
        assert.ok(!toolNames.includes('run_command'));

        turn += 1;
        if (turn === 1) {
          return {
            functionCalls: [
              {
                id: 'sub1',
                name: 'spawn_subagents',
                args: { tasks: [{ role: 'Slop Auditor', task: 'Check index.ts' }] },
              },
            ],
          };
        }
        return { text: 'Slop audit complete.', functionCalls: [] };
      },
    };

    const slop = new SlopOrchestrator({
      modelClient: client,
      model: 'mock',
      subagentModel: 'mock',
      rootDir: tmp,
      maxParallelSubagents: 1,
    });

    const exposed = slop.getExposedToolNames();
    assert.ok(exposed.includes('audit_ai_slop'));
    assert.ok(!exposed.includes('run_tests'));
    assert.ok(!exposed.includes('run_mutation_test'));

    const reply = await slop.handleMessage({ userPrompt: 'Audit slop.' });
    assert.equal(reply, 'Slop audit complete.');
    assert.equal(seenSubagentTools.length, 1);
    assert.ok(seenSubagentTools[0].includes('audit_ai_slop'));
    assert.ok(!seenSubagentTools[0].includes('run_tests'));
    assert.ok(!seenSubagentTools[0].includes('run_command'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Separated testing suite exports remain intact and decoupled from Sloppy package manifest', async () => {
  assert.equal(typeof testingSuite.CodingOrchestrator, 'function');
  assert.equal(typeof testingSuite.computeDiffCoverage, 'function');
  assert.equal(typeof testingSuite.detectFlakyTests, 'function');
  assert.equal(typeof testingSuite.runDiffScopedMutationTest, 'function');
  assert.equal(typeof testingSuite.detectTestCommand, 'function');

  const rootPkg = JSON.parse(
    await fs.readFile(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')
  ) as { contributes?: { commands?: Array<{ command: string }> } };
  const cmdIds = (rootPkg.contributes?.commands ?? []).map((c) => c.command);
  assert.ok(cmdIds.includes('multiAgentCoder.auditLastChanges'));
  assert.ok(cmdIds.includes('multiAgentCoder.runLocalScan'));
  assert.ok(cmdIds.includes('multiAgentCoder.deepSlopAudit'));
  assert.ok(!cmdIds.includes('multiAgentCoder.runAndReportTests'));
  assert.ok(!cmdIds.includes('multiAgentCoder.diffCoverage'));
  assert.ok(!cmdIds.includes('multiAgentCoder.detectFlakyTests'));
  assert.ok(!cmdIds.includes('multiAgentCoder.runMutationTests'));
});
