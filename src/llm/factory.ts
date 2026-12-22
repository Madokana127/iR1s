import {
  DEFAULT_LLM_PROTOCOL_MODE,
  type AppConfig,
  type LlmProtocolMode,
  type LlmProviderConfig,
} from '../config/index.js';
import { AnthropicClient } from './anthropic-client.js';
import { OpenAiEmbeddingClient } from './embedding-client.js';
import { LlmError } from './errors.js';
import { OpenAiCompatibleClient } from './openai-client.js';
import { SystemOneDecisionClient } from './systemone-client.js';
import type { EmbeddingClient, LlmClient, LlmClientOptions } from './types.js';

export type ChatSlotName = 'chat' | 'vision' | 'gate' | 'translate' | 'memory';
export type LlmSlotName = ChatSlotName | 'embedding';

export interface SlotClientBundle {
  chat: LlmClient;
  vision: LlmClient;
  gate?: LlmClient;
}

export function resolveSlotProtocolMode(
  config: Pick<AppConfig, 'llm'>,
  slot: ChatSlotName = 'chat',
): LlmProtocolMode {
  const slotConfig = config.llm.slots[slot];
  if (slotConfig?.protocolMode !== undefined) {
    return slotConfig.protocolMode;
  }
  const provider =
    slotConfig !== undefined
      ? config.llm.providers.find((item) => item.name === slotConfig.provider)
      : undefined;
  return provider?.protocolMode ?? DEFAULT_LLM_PROTOCOL_MODE;
}

export function createLlmClient(
  provider: LlmProviderConfig,
  model: string,
  options?: LlmClientOptions,
): LlmClient {
  if (provider.kind === 'openai') {
    return new OpenAiCompatibleClient(provider, model, options);
  }
  if (provider.kind === 'systemone') {
    return new SystemOneDecisionClient(provider, model, options);
  }
  return new AnthropicClient(provider, model, options);
}

export function createLlmClientForSlot(
  config: Pick<AppConfig, 'llm'>,
  slot: ChatSlotName,
  options?: LlmClientOptions,
): LlmClient {
  const slotConfig = config.llm.slots[slot];
  if (slotConfig === undefined) {
    throw new LlmError({
      category: 'invalid_request',
      provider: 'config',
      message: `LLM slot "${slot}" is not configured`,
      retryable: false,
    });
  }

  const provider = config.llm.providers.find((item) => item.name === slotConfig.provider);
  if (provider === undefined) {
    throw new LlmError({
      category: 'invalid_request',
      provider: slotConfig.provider,
      message: `Provider "${slotConfig.provider}" referenced by slot "${slot}" was not found`,
      retryable: false,
    });
  }

  if (provider.kind === 'systemone' && slot !== 'gate') {
    throw new LlmError({
      category: 'invalid_request',
      provider: provider.name,
      message: 'LLM provider kind "systemone" is only supported for the "gate" slot',
      retryable: false,
    });
  }

  const maxTokensParam =
    options?.maxTokensParam ?? slotConfig.maxTokensParam ?? provider.maxTokensParam;
  const instructionRole =
    options?.instructionRole ?? slotConfig.instructionRole ?? provider.instructionRole;

  const resolvedOptions: LlmClientOptions = {
    ...options,
    ...(maxTokensParam !== undefined ? { maxTokensParam } : {}),
    ...(instructionRole !== undefined ? { instructionRole } : {}),
  };

  return createLlmClient(provider, slotConfig.model, resolvedOptions);
}

export function createEmbeddingClientForSlot(
  config: Pick<AppConfig, 'llm'>,
  options?: LlmClientOptions,
): EmbeddingClient {
  const slotConfig = config.llm.slots.embedding;
  if (slotConfig === undefined) {
    throw new LlmError({
      category: 'invalid_request',
      provider: 'config',
      message: 'LLM slot "embedding" is not configured',
      retryable: false,
    });
  }
  const provider = config.llm.providers.find((item) => item.name === slotConfig.provider);
  if (provider === undefined) {
    throw new LlmError({
      category: 'invalid_request',
      provider: slotConfig.provider,
      message: `Provider "${slotConfig.provider}" referenced by slot "embedding" was not found`,
      retryable: false,
    });
  }
  if (provider.kind !== 'openai') {
    throw new LlmError({
      category: 'invalid_request',
      provider: provider.name,
      message: 'LLM slot "embedding" requires an OpenAI-compatible provider',
      retryable: false,
    });
  }
  return new OpenAiEmbeddingClient(provider, slotConfig.model, options);
}

export function createSlotClients(
  config: Pick<AppConfig, 'llm'>,
  options?: LlmClientOptions,
): SlotClientBundle {
  const chat = createLlmClientForSlot(config, 'chat', options);
  const vision = createLlmClientForSlot(config, 'vision', options);
  const gate =
    config.llm.slots.gate !== undefined
      ? createLlmClientForSlot(config, 'gate', options)
      : undefined;

  return {
    chat,
    vision,
    ...(gate !== undefined ? { gate } : {}),
  };
}
