import { GoogleGenAI, type Content, type FunctionDeclaration } from '@google/genai';
import type { ModelClient, ModelTurnResult } from '../tools/types.js';

export function parseRetryDelayMs(err: unknown): number | null {
  const text = err instanceof Error ? err.message : String(err);
  if (!/\b429\b|RESOURCE_EXHAUSTED|rate[- ]?limit/i.test(text)) {
    return null;
  }
  const secMatch = text.match(/retry(?:\s+in\s+|Delay["':\s]+)(\d+(?:\.\d+)?)s/i);
  if (secMatch) {
    return Math.min(Math.ceil(Number(secMatch[1]) * 1000) + 500, 30_000);
  }
  return 8_000;
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new Error('Agent run aborted.');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Agent run aborted.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  options?: {
    maxRetries?: number;
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  }
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 3;
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (err: unknown) {
      const delayMs = parseRetryDelayMs(err);
      if (delayMs === null || attempt >= maxRetries) {
        throw err;
      }
      attempt += 1;
      const waitMs = Math.min(delayMs * attempt, 30_000);
      options?.onStatus?.(`Rate limit reached — retrying in ${Math.ceil(waitMs / 1000)}s...`);
      await sleepWithAbort(waitMs, options?.signal);
    }
  }
}

export class GeminiModelClient implements ModelClient {
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    if (!apiKey.trim()) {
      throw new Error('Gemini API key is empty. Set it using "Coding Agents: Set Gemini API Key".');
    }
    this.ai = new GoogleGenAI({ apiKey: apiKey.trim() });
  }

  async generateTurn(params: {
    model: string;
    systemInstruction: string;
    contents: Content[];
    tools: FunctionDeclaration[];
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
  }): Promise<ModelTurnResult> {
    const response = await withRateLimitRetry(
      () =>
        this.ai.models.generateContent({
          model: params.model,
          contents: params.contents,
          config: {
            systemInstruction: params.systemInstruction,
            tools: params.tools.length > 0 ? [{ functionDeclarations: params.tools }] : undefined,
            abortSignal: params.signal,
          },
        }),
      {
        maxRetries: 3,
        signal: params.signal,
        onStatus: params.onStatus,
      }
    );

    return {
      text: response.text,
      functionCalls: response.functionCalls ?? [],
      rawContent: response.candidates?.[0]?.content,
    };
  }
}
