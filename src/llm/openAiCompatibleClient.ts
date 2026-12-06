import { Type, type Content, type FunctionCall, type FunctionDeclaration, type Schema } from '@google/genai';
import { withRateLimitRetry } from '../gemini/client.js';
import type { ModelClient, ModelTurnResult } from '../tools/types.js';

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
}

export interface OpenAiTool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

function mapSchemaType(type?: Type | string): string | undefined {
  if (!type) {
    return undefined;
  }
  switch (String(type).toUpperCase()) {
    case 'OBJECT':
      return 'object';
    case 'ARRAY':
      return 'array';
    case 'STRING':
      return 'string';
    case 'NUMBER':
      return 'number';
    case 'INTEGER':
      return 'integer';
    case 'BOOLEAN':
      return 'boolean';
    default:
      return String(type).toLowerCase();
  }
}

export function toJsonSchema(schema?: Schema): Record<string, unknown> | undefined {
  if (!schema) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  const mappedType = mapSchemaType(schema.type);
  if (mappedType) {
    out.type = mappedType;
  }
  if (schema.description) {
    out.description = schema.description;
  }
  if (schema.enum && schema.enum.length > 0) {
    out.enum = schema.enum;
  }
  if (schema.required && schema.required.length > 0) {
    out.required = schema.required;
  }
  if (schema.properties) {
    const props: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(schema.properties)) {
      props[key] = toJsonSchema(val);
    }
    out.properties = props;
  }
  if (schema.items) {
    out.items = toJsonSchema(schema.items);
  }
  return out;
}

export function toOpenAiTools(declarations: FunctionDeclaration[]): OpenAiTool[] {
  return declarations
    .filter((d) => Boolean(d.name))
    .map((d) => ({
      type: 'function',
      function: {
        name: d.name!,
        description: d.description,
        parameters: toJsonSchema(d.parameters) ?? { type: 'object', properties: {} },
      },
    }));
}

export function contentsToOpenAiMessages(
  systemInstruction: string,
  contents: Content[]
): OpenAiMessage[] {
  const messages: OpenAiMessage[] = [];
  if (systemInstruction.trim()) {
    messages.push({ role: 'system', content: systemInstruction });
  }

  let fallbackCallCounter = 0;

  for (const content of contents) {
    const parts = content.parts ?? [];
    const role = content.role === 'model' ? 'assistant' : 'user';

    if (role === 'assistant') {
      const textChunks: string[] = [];
      const toolCalls: NonNullable<OpenAiMessage['tool_calls']> = [];

      for (const part of parts) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          textChunks.push(part.text);
        }
        if (part.functionCall?.name) {
          fallbackCallCounter += 1;
          toolCalls.push({
            id: part.functionCall.id || `call_${fallbackCallCounter}`,
            type: 'function',
            function: {
              name: part.functionCall.name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            },
          });
        }
      }

      messages.push({
        role: 'assistant',
        content: textChunks.length > 0 ? textChunks.join('\n') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    const userTexts: string[] = [];
    for (const part of parts) {
      if (typeof part.text === 'string' && part.text.length > 0) {
        userTexts.push(part.text);
      }
      if (part.functionResponse) {
        if (userTexts.length > 0) {
          messages.push({ role: 'user', content: userTexts.join('\n') });
          userTexts.length = 0;
        }
        messages.push({
          role: 'tool',
          tool_call_id: part.functionResponse.id || `call_${fallbackCallCounter || 1}`,
          content: JSON.stringify(part.functionResponse.response ?? {}),
        });
      }
    }

    if (userTexts.length > 0) {
      messages.push({ role: 'user', content: userTexts.join('\n') });
    }
  }

  return messages;
}

export interface OpenAiCompatibleClientOptions {
  baseUrl: string;
  apiKey?: string;
  providerLabel?: string;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  error?: {
    message?: string;
  };
}

export class OpenAICompatibleModelClient implements ModelClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly providerLabel: string;

  constructor(options: OpenAiCompatibleClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey?.trim() || undefined;
    this.providerLabel = options.providerLabel ?? 'OpenAI-compatible';
  }

  async generateTurn(params: {
    model: string;
    systemInstruction: string;
    contents: Content[];
    tools: FunctionDeclaration[];
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  }): Promise<ModelTurnResult> {
    const endpoint = `${this.baseUrl}/chat/completions`;
    const body: Record<string, unknown> = {
      model: params.model,
      messages: contentsToOpenAiMessages(params.systemInstruction, params.contents),
    };
    if (params.tools.length > 0) {
      body.tools = toOpenAiTools(params.tools);
      body.tool_choice = 'auto';
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const data = await withRateLimitRetry(
      async () => {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: params.signal,
        });

        const rawText = await res.text();
        let parsed: ChatCompletionResponse | null = null;
        try {
          parsed = JSON.parse(rawText) as ChatCompletionResponse;
        } catch {
          parsed = null;
        }

        if (!res.ok) {
          const msg = parsed?.error?.message || rawText || `HTTP ${res.status}`;
          throw new Error(`${this.providerLabel} error (${res.status}): ${msg}`);
        }
        if (!parsed) {
          throw new Error(`${this.providerLabel} returned non-JSON response.`);
        }
        return parsed;
      },
      {
        maxRetries: 2,
        signal: params.signal,
        onStatus: params.onStatus,
      }
    );

    const message = data.choices?.[0]?.message;
    const text = typeof message?.content === 'string' ? message.content : undefined;
    const functionCalls: FunctionCall[] = [];
    const rawParts: NonNullable<Content['parts']> = [];

    if (text) {
      rawParts.push({ text });
    }

    if (Array.isArray(message?.tool_calls)) {
      for (let i = 0; i < message.tool_calls.length; i++) {
        const tc = message.tool_calls[i];
        const name = tc.function?.name;
        if (!name) {
          continue;
        }
        let args: Record<string, unknown> = {};
        if (tc.function?.arguments) {
          try {
            const parsedArgs = JSON.parse(tc.function.arguments);
            if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
              args = parsedArgs as Record<string, unknown>;
            } else {
              args = { __malformedJson: tc.function.arguments };
            }
          } catch {
            args = { __malformedJson: tc.function.arguments };
          }
        }
        const call: FunctionCall = {
          id: tc.id || `call_${Date.now()}_${i}`,
          name,
          args,
        };
        functionCalls.push(call);
        rawParts.push({ functionCall: call });
      }
    }

    return {
      text,
      functionCalls,
      rawContent: rawParts.length > 0 ? { role: 'model', parts: rawParts } : undefined,
    };
  }
}

export async function probeLocalOpenAiEndpoint(
  baseUrl: string,
  timeoutMs = 1500
): Promise<{ reachable: boolean; models: string[] }> {
  const normalized = baseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${normalized}/models`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      return { reachable: false, models: [] };
    }
    const data = (await res.json()) as { data?: Array<{ id?: string }> };
    const models = Array.isArray(data.data)
      ? data.data.map((m) => m.id).filter((id): id is string => Boolean(id))
      : [];
    return { reachable: true, models };
  } catch {
    return { reachable: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}
