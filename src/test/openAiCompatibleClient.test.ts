import assert from 'node:assert/strict';
import * as http from 'node:http';
import { test } from 'node:test';
import { Type } from '@google/genai';
import {
  contentsToOpenAiMessages,
  OpenAICompatibleModelClient,
  toJsonSchema,
} from '../llm/openAiCompatibleClient.js';
import { resolveProvider } from '../llm/providerFactory.js';

test('toJsonSchema converts Gemini Schema types to lowercase JSON Schema', () => {
  const schema = toJsonSchema({
    type: Type.OBJECT,
    properties: {
      path: { type: Type.STRING, description: 'File path' },
      limit: { type: Type.INTEGER },
      items: { type: Type.ARRAY, items: { type: Type.STRING } },
    },
    required: ['path'],
  });

  assert.deepEqual(schema, {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path' },
      limit: { type: 'integer' },
      items: { type: 'array', items: { type: 'string' } },
    },
    required: ['path'],
  });
});

test('contentsToOpenAiMessages converts model tool calls and tool responses cleanly', () => {
  const messages = contentsToOpenAiMessages('Be concise.', [
    { role: 'user', parts: [{ text: 'Run tests' }] },
    {
      role: 'model',
      parts: [{ functionCall: { id: 'call_1', name: 'run_tests', args: { command: 'npm test' } } }],
    },
    {
      role: 'user',
      parts: [{ functionResponse: { id: 'call_1', name: 'run_tests', response: { passed: true } } }],
    },
  ]);

  assert.equal(messages.length, 4);
  assert.deepEqual(messages[0], { role: 'system', content: 'Be concise.' });
  assert.deepEqual(messages[1], { role: 'user', content: 'Run tests' });
  assert.equal(messages[2].role, 'assistant');
  assert.equal(messages[2].tool_calls?.[0].function.name, 'run_tests');
  assert.deepEqual(messages[3], {
    role: 'tool',
    tool_call_id: 'call_1',
    content: '{"passed":true}',
  });
});

test('OpenAICompatibleModelClient executes chat completions with tool calls against local HTTP endpoint', async () => {
  let receivedAuth: string | undefined;
  let receivedBody: Record<string, unknown> | undefined;

  const server = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization;
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => {
      receivedBody = JSON.parse(body) as Record<string, unknown>;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'tc_1',
                    type: 'function',
                    function: {
                      name: 'detect_test_runner',
                      arguments: '{}',
                    },
                  },
                ],
              },
            },
          ],
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  try {
    const client = new OpenAICompatibleModelClient({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      providerLabel: 'Local (Ollama)',
    });

    const turn = await client.generateTurn({
      model: 'qwen2.5-coder:7b',
      systemInstruction: 'TestAgent',
      contents: [{ role: 'user', parts: [{ text: 'Check tests' }] }],
      tools: [
        {
          name: 'detect_test_runner',
          description: 'Detect test framework',
          parameters: { type: Type.OBJECT, properties: {} },
        },
      ],
    });

    assert.equal(receivedAuth, undefined);
    assert.equal(receivedBody?.model, 'qwen2.5-coder:7b');
    assert.equal(turn.functionCalls.length, 1);
    assert.equal(turn.functionCalls[0].name, 'detect_test_runner');
    assert.equal(turn.functionCalls[0].id, 'tc_1');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('resolveProvider uses BYOK key first and falls back to local Ollama when no key is set', async () => {
  const baseCfg = {
    provider: 'auto' as const,
    geminiModel: 'gemini-3.5-flash-lite',
    geminiSubagentModel: 'gemini-3.5-flash-lite',
    openAiBaseUrl: 'https://api.openai.com/v1',
    openAiModel: 'gpt-4o-mini',
    localBaseUrl: 'http://localhost:11434/v1',
    localModel: 'qwen2.5-coder:7b',
  };

  const withGemini = await resolveProvider(
    { ...baseCfg, geminiApiKey: 'gm-test-key' },
    async () => ({ reachable: false, models: [] })
  );
  assert.equal(withGemini.ready, true);
  if (withGemini.ready) {
    assert.equal(withGemini.providerId, 'gemini');
  }

  const autoLocalFallback = await resolveProvider(baseCfg, async () => ({
    reachable: true,
    models: ['llama3.1:8b'],
  }));
  assert.equal(autoLocalFallback.ready, true);
  if (autoLocalFallback.ready) {
    assert.equal(autoLocalFallback.providerId, 'ollama');
    assert.equal(autoLocalFallback.model, 'llama3.1:8b');
  }

  const offline = await resolveProvider(baseCfg, async () => ({
    reachable: false,
    models: [],
  }));
  assert.equal(offline.ready, false);
  if (!offline.ready) {
    assert.match(offline.errorMessage, /Ollama/i);
  }
});

test('OpenAICompatibleModelClient falls back to prompt-based tools when model rejects native tools', async () => {
  let attempt = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      attempt += 1;
      const body = JSON.parse(raw) as { tools?: unknown[] };
      if (attempt === 1 && body.tools) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'registry.ollama.ai/library/llama3:latest does not support tools' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '{"tool_calls":[{"name":"git_diff","arguments":{}}]}',
              },
            },
          ],
        })
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  try {
    const client = new OpenAICompatibleModelClient({
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      providerLabel: 'Local (Ollama)',
    });
    const res = await client.generateTurn({
      model: 'llama3:latest',
      systemInstruction: 'TestAgent',
      contents: [{ role: 'user', parts: [{ text: 'Check diff' }] }],
      tools: [
        {
          name: 'git_diff',
          description: 'Show git diff',
          parameters: { type: Type.OBJECT, properties: {} },
        },
      ],
    });
    assert.equal(attempt, 2);
    assert.equal(res.functionCalls.length, 1);
    assert.equal(res.functionCalls[0].name, 'git_diff');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
