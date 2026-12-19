export {
  AnthropicClient,
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  DEFAULT_ANTHROPIC_VERSION,
} from './anthropic-client.js';
export { OpenAiEmbeddingClient } from './embedding-client.js';
export {
  LlmError,
  classifyHttpStatus,
  type LlmErrorCategory,
  type LlmErrorOptions,
} from './errors.js';
export {
  createEmbeddingClientForSlot,
  createLlmClient,
  createLlmClientForSlot,
  createSlotClients,
  resolveSlotProtocolMode,
  type ChatSlotName,
  type LlmSlotName,
  type SlotClientBundle,
} from './factory.js';
export { appendEndpointPath, collectProviderSecrets, mergeHeadersCaseInsensitive } from './http.js';
export { OpenAiCompatibleClient } from './openai-client.js';
export type {
  EmbeddingClient,
  EmbeddingRequest,
  EmbeddingResponse,
  LlmAssistantMessage,
  LlmAttemptOutcome,
  LlmAttemptRecord,
  LlmChatRequest,
  LlmChatResponse,
  LlmClient,
  LlmClientOptions,
  LlmContentPart,
  LlmImageBase64Part,
  LlmImageMediaType,
  LlmImagePart,
  LlmImageUrlPart,
  LlmMessage,
  LlmPartialUsage,
  LlmRetryOptions,
  LlmStopReason,
  LlmTextPart,
  LlmToolCall,
  LlmToolDefinition,
  LlmToolMessage,
  LlmUsage,
  LlmUserMessage,
} from './types.js';
