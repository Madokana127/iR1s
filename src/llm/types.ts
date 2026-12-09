import type {
  LlmProviderKind,
  OpenAiInstructionRole,
  OpenAiMaxTokensParam,
} from '../config/index.js';

export type LlmImageMediaType =
  'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | (string & {});

export interface LlmTextPart {
  type: 'text';
  text: string;
}

export interface LlmImageUrlPart {
  type: 'image';
  url: string;
  detail?: 'auto' | 'low' | 'high';
}

export interface LlmImageBase64Part {
  type: 'image';
  base64: string;
  mediaType: LlmImageMediaType;
  detail?: 'auto' | 'low' | 'high';
}

export type LlmImagePart = LlmImageUrlPart | LlmImageBase64Part;

export type LlmContentPart = LlmTextPart | LlmImagePart;

export interface LlmToolDefinition {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmUserMessage {
  role: 'user';
  content: string | readonly LlmContentPart[];
}

export interface LlmAssistantMessage {
  role: 'assistant';
  content?: string | readonly LlmContentPart[];
  toolCalls?: readonly LlmToolCall[];
}

export interface LlmToolMessage {
  role: 'tool';
  toolCallId: string;
  content: string;
  isError?: boolean;
}

export type LlmMessage = LlmUserMessage | LlmAssistantMessage | LlmToolMessage;

export interface LlmPartialUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export type LlmAttemptOutcome = 'succeeded' | 'failed' | 'timeout' | 'cancelled';

export interface LlmAttemptRecord {
  readonly attempt: number;
  readonly outcome: LlmAttemptOutcome;
  readonly statusCode?: number;
  /** Reported usage for this attempt, or `'unknown'` when unavailable or invalid. */
  readonly usage: LlmUsage | 'unknown';
  readonly partialUsage?: LlmPartialUsage;
}

export interface LlmChatRequest {
  system?: string;
  messages: readonly LlmMessage[];
  tools?: readonly LlmToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /**
   * Optional hook invoked before dispatching transport retry attempt `>= 2`.
   * Callers can settle the failed previous attempt and reserve/gate the next HTTP attempt.
   */
  onBeforeRetryAttempt?: (
    nextAttempt: number,
    previousAttempt: LlmAttemptRecord,
  ) => Promise<void> | void;
}

export type LlmStopReason = 'stop' | 'length' | 'tool_use' | 'content_filter' | 'unknown';

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  uncachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export interface LlmChatResponse {
  text: string;
  toolCalls: LlmToolCall[];
  stopReason: LlmStopReason;
  usage?: LlmUsage;
  partialUsage?: LlmPartialUsage;
  attempts?: number;
  attemptRecords?: readonly LlmAttemptRecord[];
  raw?: unknown;
}

export interface LlmClient {
  readonly provider: string;
  readonly kind: LlmProviderKind;
  readonly model: string;
  chat(request: LlmChatRequest): Promise<LlmChatResponse>;
}

export interface EmbeddingRequest {
  input: string | readonly string[];
  signal?: AbortSignal;
}

export interface EmbeddingResponse {
  embeddings: number[][];
  usage?: {
    inputTokens: number;
  };
}

/** Embedding client contract reserved for future milestones (not implemented in M0). */
export interface EmbeddingClient {
  readonly provider: string;
  readonly kind: LlmProviderKind;
  readonly model: string;
  embed(request: EmbeddingRequest): Promise<EmbeddingResponse>;
}

export interface LlmRetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface LlmClientOptions {
  timeoutMs?: number;
  retry?: LlmRetryOptions;
  defaultAnthropicMaxTokens?: number;
  maxTokensParam?: OpenAiMaxTokensParam;
  instructionRole?: OpenAiInstructionRole;
  fetchFn?: typeof fetch;
}
