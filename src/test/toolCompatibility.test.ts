import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { Type, type FunctionDeclaration } from '@google/genai';
import { runAgentLoop } from '../agents/agentLoop.js';
import { CodingOrchestrator } from '../agents/orchestrator.js';
import { OpenAICompatibleModelClient } from '../llm/openAiCompatibleClient.js';
import { auditWorkspaceForAiSlop, createAiAuditTools } from '../tools/aiAuditTools.js';
import { runGit } from '../tools/gitTools.js';
import type { AgentEvent, ToolDefinition } from '../tools/types.js';
import { createWorkspaceTools } from '../tools/workspaceTools.js';

let tempRoot: string;

before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mac-compat-'));
  await fs.writeFile(path.join(tempRoot, 'app.ts'), 'export const ok = true;\n', 'utf8');
});

after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

async function withMockChatServer(
  handler: (body: { model: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[] }, callNum: number) => {
    status: number;
    payload: unknown;
  },
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  let callNum = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      callNum += 1;
      const body = JSON.parse(raw) as { model: string; messages: Array<{ role: string; content: unknown }>; tools?: unknown[] };
      const reply = handler(body, callNum);
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    await fn(`http://127.0.0.1:${addr.port}/v1`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const sampleTools: FunctionDeclaration[] = [
  {
    name: 'read_file',
    description: 'Read a file',
    parameters: {
      type: Type.OBJECT,
      properties: { path: { type: Type.STRING, description: 'File path' } },
      required: ['path'],
    },
  },
  {
    name: 'audit_ai_slop',
    description: 'Audit workspace diff',
    parameters: {
      type: Type.OBJECT,
      properties: { scope: { type: Type.STRING } },
    },
  },
];

// Test 1: Model rejects native tools -> Automatically switches to prompt-based fallback
test('Compat 1: Model rejects native tools -> automatically switches to prompt-based fallback', async () => {
  const seenHasTools: boolean[] = [];
  await withMockChatServer((body, n) => {
    seenHasTools.push(Boolean(body.tools));
    if (n === 1) {
      return {
        status: 400,
        payload: { error: { message: 'registry.ollama.ai/library/llama3:latest does not support tools' } },
      };
    }
    return {
      status: 200,
      payload: { choices: [{ message: { role: 'assistant', content: 'Audit complete.' } }] },
    };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl, providerLabel: 'Ollama' });
    const statuses: string[] = [];
    const r1 = await client.generateTurn({
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      contents: [{ role: 'user', parts: [{ text: 'Check' }] }],
      tools: sampleTools,
      onStatus: (m) => statuses.push(m),
    });
    assert.equal(r1.text, 'Audit complete.');
    assert.ok(statuses.some((s) => /prompt-based tool mode/i.test(s)));

    // Subsequent turn on the same model stays in prompt mode directly (no second 400 retry)
    const r2 = await client.generateTurn({
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      contents: [{ role: 'user', parts: [{ text: 'Next' }] }],
      tools: sampleTools,
    });
    assert.equal(r2.text, 'Audit complete.');
    assert.deepEqual(seenHasTools, [true, false, false]);
  });
});

// Test 2: Model supports native tools -> Continues using native tool calling
test('Compat 2: Model supports native tools -> continues using native tool calling', async () => {
  let receivedToolsLen = 0;
  await withMockChatServer((body) => {
    receivedToolsLen = body.tools?.length ?? 0;
    return {
      status: 200,
      payload: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"app.ts"}' } }],
            },
          },
        ],
      },
    };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const res = await client.generateTurn({
      model: 'qwen2.5-coder:7b',
      systemInstruction: 'TestAgent',
      contents: [{ role: 'user', parts: [{ text: 'Read app.ts' }] }],
      tools: sampleTools,
    });
    assert.equal(receivedToolsLen, 2);
    assert.equal(res.functionCalls.length, 1);
    assert.equal(res.functionCalls[0].name, 'read_file');
    assert.deepEqual(res.functionCalls[0].args, { path: 'app.ts' });
  });
});

// Test 3: Model returns valid prompt-based tool call -> Correctly extracts and executes it
test('Compat 3: Model returns valid prompt-based tool call -> correctly extracts and executes it', async () => {
  await withMockChatServer((body, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'model does not support tools' } } };
    }
    if (n === 2) {
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '```json\n{"tool_calls":[{"name":"read_file","arguments":{"path":"app.ts"}}]}\n```' } }] },
      };
    }
    return {
      status: 200,
      payload: { choices: [{ message: { role: 'assistant', content: 'app.ts exports ok = true.' } }] },
    };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const tools = createWorkspaceTools().filter((t) => t.risk === 'read');
    const events: AgentEvent[] = [];
    const loop = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Read app.ts',
      tools,
      toolContext: { rootDir: tempRoot, agentId: 't3', onEvent: (e) => events.push(e) },
    });
    assert.equal(loop.toolCallsExecuted, 1);
    assert.equal(loop.text, 'app.ts exports ok = true.');
    assert.ok(events.some((e) => e.type === 'tool_end' && e.toolName === 'read_file' && e.ok === true));
  });
});

// Test 4: Model returns malformed tool-call output -> Handles it safely without crashing
test('Compat 4: Model returns malformed tool-call output -> handles safely without crashing', async () => {
  await withMockChatServer((body, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    if (n === 2) {
      // Malformed arguments string inside valid outer tool_calls envelope
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"read_file","arguments":"{broken-json"}]}' } }] },
      };
    }
    if (n === 3) {
      // Completely broken outer JSON syntax
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls": [broken' } }] },
      };
    }
    return { status: 200, payload: { choices: [{ message: { role: 'assistant', content: 'Recovered.' } }] } };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const tools = createWorkspaceTools().filter((t) => t.risk === 'read');
    const events: AgentEvent[] = [];
    const loop = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Inspect',
      tools,
      toolContext: { rootDir: tempRoot, agentId: 't4', onEvent: (e) => events.push(e) },
    });
    assert.ok(events.some((e) => e.type === 'tool_end' && e.ok === false && /Malformed JSON/i.test(e.summary)));
    assert.equal(loop.text, '{"tool_calls": [broken');
  });
});

// Test 5: Model requests multiple tools -> Executes each valid tool correctly
test('Compat 5: Model requests multiple tools -> executes each valid tool correctly', async () => {
  await withMockChatServer((_b, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    if (n === 2) {
      return {
        status: 200,
        payload: {
          choices: [
            {
              message: {
                role: 'assistant',
                content:
                  '```json\n{"tool_calls":[{"name":"list_files","arguments":{}}]}\n```\n```json\n{"tool_call":{"name":"read_file","arguments":{"path":"app.ts"}}}\n```',
              },
            },
          ],
        },
      };
    }
    return { status: 200, payload: { choices: [{ message: { role: 'assistant', content: 'Both tools succeeded.' } }] } };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const tools = createWorkspaceTools().filter((t) => t.risk === 'read');
    const events: AgentEvent[] = [];
    const loop = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'List and read app.ts',
      tools,
      toolContext: { rootDir: tempRoot, agentId: 't5', onEvent: (e) => events.push(e) },
    });
    assert.equal(loop.toolCallsExecuted, 2);
    assert.ok(events.some((e) => e.type === 'tool_end' && e.toolName === 'list_files' && e.ok === true));
    assert.ok(events.some((e) => e.type === 'tool_end' && e.toolName === 'read_file' && e.ok === true));
    assert.equal(loop.text, 'Both tools succeeded.');
  });
});

// Test 6: Model requests an unregistered tool -> Rejects the request
test('Compat 6: Model requests an unregistered tool -> explicitly rejects the request', async () => {
  await withMockChatServer((_b, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    if (n === 2) {
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"delete_prod_db","arguments":{}}]}' } }] },
      };
    }
    return { status: 200, payload: { choices: [{ message: { role: 'assistant', content: 'Tool rejected as unknown.' } }] } };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const tools = createWorkspaceTools().filter((t) => t.risk === 'read');
    const events: AgentEvent[] = [];
    const loop = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Check',
      tools,
      toolContext: { rootDir: tempRoot, agentId: 't6', onEvent: (e) => events.push(e) },
    });
    assert.ok(events.some((e) => e.type === 'tool_end' && e.toolName === 'delete_prod_db' && e.ok === false && /Unknown tool/i.test(e.summary)));
    assert.equal(loop.text, 'Tool rejected as unknown.');
  });
});

// Test 7: Model provides invalid arguments -> Schema validation rejects them
test('Compat 7: Model provides invalid arguments -> schema validation rejects them before execution', async () => {
  let executedCount = 0;
  const strictTools: ToolDefinition[] = [
    {
      risk: 'read',
      declaration: sampleTools[0],
      execute: async () => {
        executedCount += 1;
        return { content: 'ok' };
      },
    },
  ];

  await withMockChatServer((_b, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    if (n === 2) {
      // Missing required `path`
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"read_file","arguments":{}}]}' } }] },
      };
    }
    if (n === 3) {
      // Wrong type for `path` (number instead of string)
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"read_file","arguments":{"path":123}}]}' } }] },
      };
    }
    return { status: 200, payload: { choices: [{ message: { role: 'assistant', content: 'Handled schema rejections.' } }] } };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const events: AgentEvent[] = [];
    await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Read file',
      tools: strictTools,
      toolContext: { rootDir: tempRoot, agentId: 't7', onEvent: (e) => events.push(e) },
    });
    assert.equal(executedCount, 0);
    const errors = events.filter((e): e is Extract<AgentEvent, { type: 'tool_end' }> => e.type === 'tool_end' && !e.ok);
    assert.equal(errors.length, 2);
    assert.match(errors[0].summary, /missing required parameter "path"/i);
    assert.match(errors[1].summary, /parameter "path" must be a string/i);
  });
});

// Test 8: Model repeats the same tool call -> Prevents an infinite execution loop
test('Compat 8: Model repeats the same tool call -> blocks re-execution and terminates loop early', async () => {
  let execCalls = 0;
  const tools: ToolDefinition[] = [
    {
      risk: 'read',
      declaration: sampleTools[1],
      execute: async () => {
        execCalls += 1;
        return { totalFindings: 0 };
      },
    },
  ];

  let totalHttpCalls = 0;
  await withMockChatServer((body) => {
    totalHttpCalls += 1;
    if (totalHttpCalls === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    if (!body.tools) {
      const lastUser = body.messages[body.messages.length - 1];
      if (typeof lastUser?.content === 'string' && lastUser.content.includes('Do not call any more tools')) {
        return { status: 200, payload: { choices: [{ message: { role: 'assistant', content: 'Stopped loop cleanly.' } }] } };
      }
    }
    return {
      status: 200,
      payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"audit_ai_slop","arguments":{"scope":"diff"}}]}' } }] },
    };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const events: AgentEvent[] = [];
    const res = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Audit',
      tools,
      maxSteps: 12,
      toolContext: { rootDir: tempRoot, agentId: 't8', onEvent: (e) => events.push(e) },
    });
    assert.equal(execCalls, 1);
    assert.ok(res.stepsUsed <= 3, `Expected early loop break <= 3 steps, got ${res.stepsUsed}`);
    assert.ok(events.some((e) => e.type === 'tool_end' && !e.ok && /execution loop/i.test(e.summary)));
    assert.equal(res.text, 'Stopped loop cleanly.');
  });
});

// Test 9: Tool execution fails -> Reports the failure instead of claiming success
test('Compat 9: Tool execution fails -> reports failure explicitly instead of claiming success', async () => {
  const failingTools: ToolDefinition[] = [
    {
      risk: 'exec',
      declaration: { name: 'run_tests', description: 'Run tests', parameters: { type: Type.OBJECT, properties: {} } },
      execute: async () => {
        throw new Error('vitest binary missing');
      },
    },
  ];

  await withMockChatServer((body, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    if (n === 2) {
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"run_tests","arguments":{}}]}' } }] },
      };
    }
    const lastText = String(body.messages[body.messages.length - 1]?.content ?? '');
    assert.match(lastText, /vitest binary missing/);
    return {
      status: 200,
      payload: { choices: [{ message: { role: 'assistant', content: 'Tool execution failed: vitest binary missing.' } }] },
    };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const events: AgentEvent[] = [];
    const res = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Run tests',
      tools: failingTools,
      toolContext: { rootDir: tempRoot, agentId: 't9', onEvent: (e) => events.push(e) },
    });
    assert.ok(events.some((e) => e.type === 'tool_end' && e.ok === false && /vitest binary missing/i.test(e.summary)));
    assert.match(res.text, /failed.*vitest binary missing/i);
  });
});

// Test 10: Model produces a normal final response -> Does not mistake ordinary text for a tool call
test('Compat 10: Normal markdown response containing inline JSON/prose is not mistaken for a tool call', async () => {
  const markdownReply =
    'Here is what failed in user handling:\n```json\n{ "name": "alice", "role": "admin" }\n```\nThe object `{ role: "admin" }` should match strictly.';
  await withMockChatServer((_b, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'does not support tools' } } };
    }
    return { status: 200, payload: { choices: [{ message: { role: 'assistant', content: markdownReply } }] } };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl });
    const res = await runAgentLoop({
      modelClient: client,
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      userPrompt: 'Explain failure',
      tools: createWorkspaceTools().filter((t) => t.risk === 'read'),
      toolContext: { rootDir: tempRoot, agentId: 't10' },
    });
    assert.equal(res.toolCallsExecuted, 0);
    assert.equal(res.text, markdownReply);
  });
});

// Important E2E Workflow Test: Complete fallback workflow with real audit_ai_slop execution
test('Compat Workflow E2E: Native tool rejection -> prompt fallback -> audit_ai_slop execution -> grounded report', async () => {
  const repo = path.join(tempRoot, 'e2e-fallback-repo');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await runGit(['init'], repo);
  await runGit(['config', 'user.email', 'compat@example.com'], repo);
  await runGit(['config', 'user.name', 'Compat'], repo);
  await fs.writeFile(
    path.join(repo, 'src', 'auth.test.ts'),
    'test("is admin", () => { expect(user.role).toBe("admin"); });\n',
    'utf8'
  );
  await runGit(['add', '-A'], repo);
  await runGit(['commit', '-m', 'Baseline'], repo);

  // Introduce assertion weakening
  await fs.writeFile(
    path.join(repo, 'src', 'auth.test.ts'),
    'test("is admin", () => { expect(user.role).toBeTruthy(); });\n',
    'utf8'
  );

  let auditToolOutputSeenByModel: unknown = null;
  await withMockChatServer((body, n) => {
    if (n === 1) {
      return { status: 400, payload: { error: { message: 'registry.ollama.ai/library/llama3:latest does not support tools' } } };
    }
    if (n === 2) {
      return {
        status: 200,
        payload: { choices: [{ message: { role: 'assistant', content: '{"tool_calls":[{"name":"audit_ai_slop","arguments":{"scope":"diff"}}]}' } }] },
      };
    }
    const lastContent = String(body.messages[body.messages.length - 1]?.content ?? '');
    auditToolOutputSeenByModel = lastContent;
    return {
      status: 200,
      payload: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'Grounded Report: Detected assertion weakening (`test_tampering`) at src/auth.test.ts:1.',
            },
          },
        ],
      },
    };
  }, async (baseUrl) => {
    const client = new OpenAICompatibleModelClient({ baseUrl, providerLabel: 'Local (Ollama)' });
    const orch = new CodingOrchestrator({
      modelClient: client,
      model: 'llama3:latest',
      subagentModel: 'llama3:latest',
      rootDir: repo,
      maxParallelSubagents: 1,
    });
    const events: AgentEvent[] = [];
    const reply = await orch.handleMessage({
      userPrompt: 'Audit the latest diff.',
      onEvent: (e) => events.push(e),
    });

    assert.ok(events.some((e) => e.type === 'tool_end' && e.toolName === 'audit_ai_slop' && e.ok === true));
    assert.match(String(auditToolOutputSeenByModel), /test_tampering/);
    assert.match(String(auditToolOutputSeenByModel), /src\/auth\.test\.ts/);
    assert.match(reply, /src\/auth\.test\.ts:1/);
    assert.match(reply, /test_tampering/);
  });

  // Sanity: keep import reference clean
  assert.ok(typeof auditWorkspaceForAiSlop === 'function' && createAiAuditTools().length === 1);
});
