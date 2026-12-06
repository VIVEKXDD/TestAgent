import { GeminiModelClient } from '../gemini/client.js';
import type { ModelClient } from '../tools/types.js';
import { OpenAICompatibleModelClient, probeLocalOpenAiEndpoint } from './openAiCompatibleClient.js';

export type ProviderMode = 'auto' | 'gemini' | 'ollama' | 'openai_compatible';

export interface ProviderConfigInput {
  provider: ProviderMode;
  geminiApiKey?: string;
  geminiModel: string;
  geminiSubagentModel: string;
  openAiApiKey?: string;
  openAiBaseUrl: string;
  openAiModel: string;
  localBaseUrl: string;
  localModel: string;
}

export type ResolvedProvider =
  | {
      ready: true;
      providerId: Exclude<ProviderMode, 'auto'>;
      providerLabel: string;
      model: string;
      subagentModel: string;
      client: ModelClient;
      cacheKey: string;
    }
  | {
      ready: false;
      providerId: ProviderMode;
      statusLabel: string;
      errorMessage: string;
    };

export async function resolveProvider(
  cfg: ProviderConfigInput,
  probeFn: typeof probeLocalOpenAiEndpoint = probeLocalOpenAiEndpoint
): Promise<ResolvedProvider> {
  const geminiKey = cfg.geminiApiKey?.trim();
  const openAiKey = cfg.openAiApiKey?.trim();

  const useGemini = (key: string): ResolvedProvider => ({
    ready: true,
    providerId: 'gemini',
    providerLabel: 'Gemini',
    model: cfg.geminiModel,
    subagentModel: cfg.geminiSubagentModel,
    client: new GeminiModelClient(key),
    cacheKey: `gemini|${key}|${cfg.geminiModel}|${cfg.geminiSubagentModel}`,
  });

  const useOpenAiCompatible = (label: string, baseUrl: string, model: string, apiKey?: string): ResolvedProvider => ({
    ready: true,
    providerId: 'openai_compatible',
    providerLabel: label,
    model,
    subagentModel: model,
    client: new OpenAICompatibleModelClient({
      baseUrl,
      apiKey,
      providerLabel: label,
    }),
    cacheKey: `openai|${baseUrl}|${apiKey ?? ''}|${model}`,
  });

  const tryLocalOllama = async (strictError: boolean): Promise<ResolvedProvider> => {
    const probe = await probeFn(cfg.localBaseUrl);
    if (!probe.reachable) {
      if (strictError) {
        return {
          ready: false,
          providerId: 'ollama',
          statusLabel: 'Local model offline',
          errorMessage: `Local model server not reachable at ${cfg.localBaseUrl}. Start Ollama (e.g. "ollama run ${cfg.localModel}") or add an API key.`,
        };
      }
      return {
        ready: false,
        providerId: 'auto',
        statusLabel: 'Set API Key or Start Local Model',
        errorMessage: `No API key configured and no local model server found at ${cfg.localBaseUrl}. Click "API Key" to enter your own key, or start Ollama locally (e.g. "ollama run ${cfg.localModel}").`,
      };
    }

    const chosenModel =
      probe.models.length === 0 || probe.models.includes(cfg.localModel)
        ? cfg.localModel
        : probe.models[0];

    return {
      ready: true,
      providerId: 'ollama',
      providerLabel: 'Local',
      model: chosenModel,
      subagentModel: chosenModel,
      client: new OpenAICompatibleModelClient({
        baseUrl: cfg.localBaseUrl,
        providerLabel: 'Local (Ollama)',
      }),
      cacheKey: `ollama|${cfg.localBaseUrl}|${chosenModel}`,
    };
  };

  if (cfg.provider === 'gemini') {
    if (!geminiKey) {
      return {
        ready: false,
        providerId: 'gemini',
        statusLabel: 'Set Gemini API Key',
        errorMessage: 'Gemini API key is not set. Click "API Key" to enter your key, or switch Provider to Local (Ollama).',
      };
    }
    return useGemini(geminiKey);
  }

  if (cfg.provider === 'ollama') {
    return tryLocalOllama(true);
  }

  if (cfg.provider === 'openai_compatible') {
    const isLocalHost = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(cfg.openAiBaseUrl);
    if (!openAiKey && !isLocalHost) {
      return {
        ready: false,
        providerId: 'openai_compatible',
        statusLabel: 'Set OpenAI-Compatible Key',
        errorMessage: `No API key configured for ${cfg.openAiBaseUrl}. Click "API Key" to set your key.`,
      };
    }
    return useOpenAiCompatible('OpenAI-Compatible', cfg.openAiBaseUrl, cfg.openAiModel, openAiKey);
  }

  // Auto mode: BYOK Gemini -> BYOK OpenAI-compatible -> Local Open-Source fallback
  if (geminiKey) {
    return useGemini(geminiKey);
  }
  if (openAiKey) {
    return useOpenAiCompatible('OpenAI-Compatible', cfg.openAiBaseUrl, cfg.openAiModel, openAiKey);
  }
  return tryLocalOllama(false);
}
