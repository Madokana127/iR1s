import { inspect } from 'node:util';
import type { LlmProviderConfig } from '../config/index.js';
import { LlmError, classifyHttpStatus } from './errors.js';
import {
  appendEndpointPath,
  collectProviderSecrets,
  mergeHeadersCaseInsensitive,
  postJsonWithRetry,
  readValidTokenCount,
  type HttpJsonPostResult,
} from './http.js';
import type {
  LlmAttemptRecord,
  LlmChatRequest,
  LlmChatResponse,
  LlmClient,
  LlmClientOptions,
  LlmContentPart,
  LlmMessage,
  LlmPartialUsage,
  LlmStopReason,
  LlmToolCall,
  LlmUsage,
} from './types.js';

/**
 * Anthropic Messages API client (`POST {baseUrl}/v1/messages`).
 *
 * Official specification references verified before implementation:
 * - Messages API docs: https://docs.anthropic.com/en/api/messages
 * - Official Anthropic TypeScript SDK types:
 *   https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/resources/messages/messages.ts
 *   https://github.com/anthropics/anthropic-sdk-typescript/blob/main/src/client.ts
 *   (Note: SDK main defaults `anthropic-version` to `2026-10-21`; this client defaults to
 *   `2023-06-01` for broad Anthropic and compatible gateway support, overridable via `provider.headers`.)
 */

export const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;
export const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toAnthropicContentBlocks(
  content: string | readonly LlmContentPart[],
): Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }

  return content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    if ('url' in part) {
      return {
        type: 'image',
        source: {
          type: 'url',
          url: part.url,
        },
      };
    }
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: part.mediaType,
        data: part.base64,
      },
    };
  });
}

function serializeAnthropicMessages(
  messages: readonly LlmMessage[],
): Array<Record<string, unknown>> {
  const serialized: Array<Record<string, unknown>> = [];

  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message) {
      continue;
    }

    if (message.role === 'user') {
      serialized.push({
        role: 'user',
        content: toAnthropicContentBlocks(message.content),
      });
      continue;
    }

    if (message.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = [];
      if (message.content !== undefined) {
        if (typeof message.content === 'string') {
          if (message.content.length > 0) {
            blocks.push({ type: 'text', text: message.content });
          }
        } else {
          for (const part of message.content) {
            if (part.type === 'text' && part.text.length > 0) {
              blocks.push({ type: 'text', text: part.text });
            }
          }
        }
      }

      if (message.toolCalls !== undefined) {
        for (const call of message.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: call.arguments,
          });
        }
      }

      serialized.push({
        role: 'assistant',
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
      });
      continue;
    }

    // Group consecutive tool messages into a single user message with tool_result blocks.
    const toolResultBlocks: Array<Record<string, unknown>> = [];
    let cursor = i;
    while (cursor < messages.length) {
      const current = messages[cursor];
      if (!current || current.role !== 'tool') {
        break;
      }
      toolResultBlocks.push({
        type: 'tool_result',
        tool_use_id: current.toolCallId,
        content: current.content,
        ...(current.isError !== undefined ? { is_error: current.isError } : {}),
      });
      cursor += 1;
    }
    i = cursor - 1;

    serialized.push({
      role: 'user',
      content: toolResultBlocks,
    });
  }

  return serialized;
}

function mapAnthropicStopReason(rawStopReason: unknown): LlmStopReason {
  switch (rawStopReason) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'length';
    case 'tool_use':
      return 'tool_use';
    case 'refusal':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function parseAnthropicUsage(rawUsage: unknown): {
  usage?: LlmUsage;
  partialUsage?: LlmPartialUsage;
} {
  if (!isRecord(rawUsage)) {
    return {};
  }

  const rawUncached = rawUsage['input_tokens'];
  const rawCacheRead = rawUsage['cache_read_input_tokens'];
  const rawCacheCreate = rawUsage['cache_creation_input_tokens'];
  const rawOutput = rawUsage['output_tokens'];

  const validUncached = readValidTokenCount(rawUncached);
  const validCacheRead = rawCacheRead !== undefined ? readValidTokenCount(rawCacheRead) : undefined;
  const validCacheCreate =
    rawCacheCreate !== undefined ? readValidTokenCount(rawCacheCreate) : undefined;
  const validOutput = readValidTokenCount(rawOutput);

  const hasCorruptInput =
    (rawUncached !== undefined && validUncached === undefined) ||
    (rawCacheRead !== undefined && validCacheRead === undefined) ||
    (rawCacheCreate !== undefined && validCacheCreate === undefined);
  const hasCorruptOutput = rawOutput !== undefined && validOutput === undefined;

  const hasAnyValidInput =
    !hasCorruptInput &&
    (validUncached !== undefined || validCacheRead !== undefined || validCacheCreate !== undefined);

  let safeInputSum: number | undefined;
  if (hasAnyValidInput) {
    const candidate = (validUncached ?? 0) + (validCacheRead ?? 0) + (validCacheCreate ?? 0);
    if (readValidTokenCount(candidate) !== undefined) {
      safeInputSum = candidate;
    }
  }

  if (
    hasCorruptInput ||
    hasCorruptOutput ||
    safeInputSum === undefined ||
    validOutput === undefined
  ) {
    const partial: LlmPartialUsage = {
      ...(safeInputSum !== undefined ? { inputTokens: safeInputSum } : {}),
      ...(!hasCorruptOutput && validOutput !== undefined ? { outputTokens: validOutput } : {}),
    };
    return Object.keys(partial).length > 0 ? { partialUsage: partial } : {};
  }

  const baseInput = validUncached ?? 0;
  const hasCacheBreakdown = validCacheRead !== undefined || validCacheCreate !== undefined;

  return {
    usage: {
      inputTokens: safeInputSum,
      outputTokens: validOutput,
      totalTokens: safeInputSum + validOutput,
      ...(hasCacheBreakdown ? { uncachedInputTokens: baseInput } : {}),
      ...(validCacheRead !== undefined ? { cacheReadInputTokens: validCacheRead } : {}),
      ...(validCacheCreate !== undefined ? { cacheCreationInputTokens: validCacheCreate } : {}),
    },
  };
}

export class AnthropicClient implements LlmClient {
  public readonly provider: string;
  public readonly kind = 'anthropic' as const;
  public readonly model: string;

  readonly #providerConfig: LlmProviderConfig;
  readonly #options: LlmClientOptions;
  readonly #secrets: readonly string[];

  constructor(providerConfig: LlmProviderConfig, model: string, options: LlmClientOptions = {}) {
    this.#providerConfig = providerConfig;
    this.provider = providerConfig.name;
    this.kind = 'anthropic';
    this.model = model;
    this.#options = options;
    this.#secrets = collectProviderSecrets(providerConfig.apiKey, providerConfig.headers);
  }

  [inspect.custom](): Record<string, unknown> {
    return {
      provider: this.provider,
      kind: this.kind,
      model: this.model,
    };
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const maxTokens =
      request.maxTokens ?? this.#options.defaultAnthropicMaxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS;

    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: maxTokens,
      messages: serializeAnthropicMessages(request.messages),
    };

    if (request.system !== undefined && request.system.length > 0) {
      body['system'] = request.system;
    }

    if (request.temperature !== undefined) {
      body['temperature'] = request.temperature;
    }

    if (request.tools !== undefined && request.tools.length > 0) {
      body['tools'] = request.tools.map((tool) => ({
        name: tool.name,
        ...(tool.description !== undefined ? { description: tool.description } : {}),
        input_schema: tool.parameters ?? { type: 'object', properties: {} },
      }));
    }

    const headers = mergeHeadersCaseInsensitive(
      {
        'Content-Type': 'application/json',
        'x-api-key': this.#providerConfig.apiKey,
        'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
      },
      this.#providerConfig.headers,
    );

    const httpResult = await postJsonWithRetry({
      provider: this.provider,
      url: appendEndpointPath(this.#providerConfig.baseUrl, '/v1/messages'),
      headers,
      body,
      secrets: this.#secrets,
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...(this.#options.retry !== undefined ? { retry: this.#options.retry } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(this.#options.fetchFn !== undefined ? { fetchFn: this.#options.fetchFn } : {}),
      ...(request.onBeforeRetryAttempt !== undefined
        ? { onBeforeRetryAttempt: request.onBeforeRetryAttempt }
        : {}),
    });

    try {
      return this.parseResponse(httpResult);
    } catch (error: unknown) {
      if (error instanceof LlmError) {
        const failedRecords: LlmAttemptRecord[] = httpResult.attemptRecords.map((rec, idx) =>
          idx === httpResult.attemptRecords.length - 1
            ? { ...rec, outcome: 'failed', usage: 'unknown' }
            : rec,
        );
        throw new LlmError({
          category: error.category,
          provider: error.provider,
          message: error.message,
          retryable: error.retryable,
          attempts: httpResult.attempts,
          attemptRecords: failedRecords,
          ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          secrets: this.#secrets,
        });
      }
      throw error;
    }
  }

  private parseResponse(httpResult: HttpJsonPostResult): LlmChatResponse {
    const raw = httpResult.data;
    if (!isRecord(raw)) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: 'Anthropic response payload must be a JSON object',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    if (raw['type'] === 'error' || isRecord(raw['error'])) {
      const nested = isRecord(raw['error']) ? raw['error'] : raw;
      const message =
        typeof nested['message'] === 'string' ? nested['message'] : 'Unknown gateway error';
      const status = typeof raw['status'] === 'number' ? raw['status'] : 500;
      const { category } = classifyHttpStatus(status);
      throw new LlmError({
        category,
        provider: this.provider,
        message: `Anthropic error response from ${this.provider}: ${message}`,
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const content = raw['content'];
    if (!Array.isArray(content)) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: 'Anthropic response is missing "content" array',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const textParts: string[] = [];
    const toolCalls: LlmToolCall[] = [];

    content.forEach((block, index) => {
      if (!isRecord(block) || typeof block['type'] !== 'string') {
        throw new LlmError({
          category: 'response_format',
          provider: this.provider,
          message: `Anthropic content[${index}] must be an object with a string "type"`,
          retryable: false,
          secrets: this.#secrets,
        });
      }

      if (block['type'] === 'text') {
        if (typeof block['text'] !== 'string') {
          throw new LlmError({
            category: 'response_format',
            provider: this.provider,
            message: `Anthropic text block at content[${index}] is missing string "text"`,
            retryable: false,
            secrets: this.#secrets,
          });
        }
        textParts.push(block['text']);
        return;
      }

      if (block['type'] === 'tool_use') {
        const id = block['id'];
        const name = block['name'];
        const input = block['input'];

        if (typeof id !== 'string' || id.length === 0) {
          throw new LlmError({
            category: 'response_format',
            provider: this.provider,
            message: `Anthropic tool_use block at content[${index}] is missing "id"`,
            retryable: false,
            secrets: this.#secrets,
          });
        }

        if (typeof name !== 'string' || name.length === 0) {
          throw new LlmError({
            category: 'response_format',
            provider: this.provider,
            message: `Anthropic tool_use block at content[${index}] is missing "name"`,
            retryable: false,
            secrets: this.#secrets,
          });
        }

        let normalizedInput: Record<string, unknown>;
        if (input === undefined || input === null) {
          normalizedInput = {};
        } else if (isRecord(input)) {
          normalizedInput = input;
        } else {
          throw new LlmError({
            category: 'response_format',
            provider: this.provider,
            message: `Anthropic tool_use "${name}" (id=${id}) input must be a JSON object`,
            retryable: false,
            secrets: this.#secrets,
          });
        }

        toolCalls.push({ id, name, arguments: normalizedInput });
      }
    });

    const stopReason = mapAnthropicStopReason(raw['stop_reason']);
    const { usage, partialUsage } = parseAnthropicUsage(raw['usage']);

    const attemptRecords: LlmAttemptRecord[] = httpResult.attemptRecords.map((rec, idx) =>
      idx === httpResult.attemptRecords.length - 1
        ? {
            ...rec,
            usage: usage ?? 'unknown',
            ...(partialUsage !== undefined ? { partialUsage } : {}),
          }
        : rec,
    );

    return {
      text: textParts.join(''),
      toolCalls,
      stopReason,
      ...(usage !== undefined ? { usage } : {}),
      ...(partialUsage !== undefined ? { partialUsage } : {}),
      attempts: httpResult.attempts,
      attemptRecords,
      raw,
    };
  }
}
