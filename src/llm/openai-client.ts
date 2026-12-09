import { inspect } from 'node:util';
import type {
  LlmProviderConfig,
  OpenAiInstructionRole,
  OpenAiMaxTokensParam,
} from '../config/index.js';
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
 * OpenAI-compatible Chat Completions client (`POST {baseUrl}/chat/completions`).
 *
 * Official specification references verified before implementation:
 * - Chat Completions API: https://platform.openai.com/docs/api-reference/chat/create
 * - Official OpenAI Node SDK types (OpenAPI-generated):
 *   https://github.com/openai/openai-node/blob/master/src/resources/chat/completions/completions.ts
 * - Images & Vision guide: https://developers.openai.com/api/docs/guides/images-vision
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toOpenAiContentParts(
  content: string | readonly LlmContentPart[],
): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') {
    return content;
  }

  const hasImage = content.some((part) => part.type === 'image');
  if (!hasImage) {
    return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
  }

  return content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text };
    }
    const url = 'url' in part ? part.url : `data:${part.mediaType};base64,${part.base64}`;
    return {
      type: 'image_url',
      image_url: {
        url,
        ...(part.detail !== undefined ? { detail: part.detail } : {}),
      },
    };
  });
}

function extractPlainTextContent(content: string | readonly LlmContentPart[] | undefined): string {
  if (content === undefined) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

function serializeOpenAiMessages(
  system: string | undefined,
  instructionRole: OpenAiInstructionRole,
  messages: readonly LlmMessage[],
): Array<Record<string, unknown>> {
  const serialized: Array<Record<string, unknown>> = [];

  if (system !== undefined && system.length > 0) {
    serialized.push({ role: instructionRole, content: system });
  }

  for (const message of messages) {
    if (message.role === 'user') {
      serialized.push({
        role: 'user',
        content: toOpenAiContentParts(message.content),
      });
      continue;
    }

    if (message.role === 'assistant') {
      const text = extractPlainTextContent(message.content);
      const toolCalls = message.toolCalls ?? [];
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: text.length > 0 ? text : toolCalls.length > 0 ? null : '',
      };

      if (toolCalls.length > 0) {
        entry['tool_calls'] = toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }));
      }

      serialized.push(entry);
      continue;
    }

    serialized.push({
      role: 'tool',
      tool_call_id: message.toolCallId,
      content: message.content,
    });
  }

  return serialized;
}

function mapOpenAiStopReason(rawFinishReason: unknown): LlmStopReason {
  switch (rawFinishReason) {
    case 'stop':
      return 'stop';
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function parseOpenAiMessageText(
  rawContent: unknown,
  providerName: string,
  secrets: readonly string[],
): string {
  if (rawContent === null || rawContent === undefined) {
    return '';
  }
  if (typeof rawContent === 'string') {
    return rawContent;
  }
  if (Array.isArray(rawContent)) {
    const parts: string[] = [];
    for (const part of rawContent) {
      if (isRecord(part) && typeof part['text'] === 'string') {
        parts.push(part['text']);
      }
    }
    return parts.join('');
  }
  throw new LlmError({
    category: 'response_format',
    provider: providerName,
    message: `Unsupported OpenAI message content type: ${typeof rawContent}`,
    retryable: false,
    secrets,
  });
}

function parseToolArguments(
  rawArgs: unknown,
  toolName: string,
  callId: string,
  providerName: string,
  secrets: readonly string[],
): Record<string, unknown> {
  if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
    return {};
  }
  if (isRecord(rawArgs)) {
    return rawArgs;
  }
  if (typeof rawArgs === 'string') {
    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(rawArgs);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new LlmError({
        category: 'response_format',
        provider: providerName,
        message: `Invalid JSON arguments for tool "${toolName}" (callId=${callId}): ${detail}`,
        retryable: false,
        secrets,
      });
    }
    if (!isRecord(parsedArgs)) {
      throw new LlmError({
        category: 'response_format',
        provider: providerName,
        message: `Parsed arguments for tool "${toolName}" (callId=${callId}) must be a JSON object`,
        retryable: false,
        secrets,
      });
    }
    return parsedArgs;
  }
  throw new LlmError({
    category: 'response_format',
    provider: providerName,
    message: `Unsupported arguments type for tool "${toolName}" (callId=${callId})`,
    retryable: false,
    secrets,
  });
}

function parseOpenAiToolCalls(
  rawToolCalls: unknown,
  rawLegacyFunctionCall: unknown,
  providerName: string,
  secrets: readonly string[],
): LlmToolCall[] {
  if (rawToolCalls !== undefined && rawToolCalls !== null) {
    if (!Array.isArray(rawToolCalls)) {
      throw new LlmError({
        category: 'response_format',
        provider: providerName,
        message: 'OpenAI response field "choices[0].message.tool_calls" must be an array',
        retryable: false,
        secrets,
      });
    }

    const usedIds = new Set<string>();
    for (const rawCall of rawToolCalls) {
      if (isRecord(rawCall) && typeof rawCall['id'] === 'string' && rawCall['id'].length > 0) {
        usedIds.add(rawCall['id']);
      }
    }

    let syntheticSeq = 0;
    const allocateUniqueId = (): string => {
      let candidate: string;
      do {
        candidate = `call_${syntheticSeq}`;
        syntheticSeq += 1;
      } while (usedIds.has(candidate));
      usedIds.add(candidate);
      return candidate;
    };

    const parsedCalls: LlmToolCall[] = [];

    rawToolCalls.forEach((rawCall, index) => {
      if (!isRecord(rawCall)) {
        throw new LlmError({
          category: 'response_format',
          provider: providerName,
          message: `OpenAI tool_calls[${index}] must be an object`,
          retryable: false,
          secrets,
        });
      }

      const fn = rawCall['function'];
      if (!isRecord(fn) || typeof fn['name'] !== 'string' || fn['name'].trim().length === 0) {
        throw new LlmError({
          category: 'response_format',
          provider: providerName,
          message: `OpenAI tool_calls[${index}] is missing function.name`,
          retryable: false,
          secrets,
        });
      }

      const explicitId = rawCall['id'];
      const id =
        typeof explicitId === 'string' && explicitId.length > 0 ? explicitId : allocateUniqueId();
      const name = fn['name'];
      const args = parseToolArguments(fn['arguments'], name, id, providerName, secrets);
      parsedCalls.push({ id, name, arguments: args });
    });

    return parsedCalls;
  }

  if (rawLegacyFunctionCall !== undefined && rawLegacyFunctionCall !== null) {
    if (
      !isRecord(rawLegacyFunctionCall) ||
      typeof rawLegacyFunctionCall['name'] !== 'string' ||
      rawLegacyFunctionCall['name'].trim().length === 0
    ) {
      throw new LlmError({
        category: 'response_format',
        provider: providerName,
        message: 'OpenAI legacy "choices[0].message.function_call" must have a non-empty name',
        retryable: false,
        secrets,
      });
    }

    const id = 'legacy_call_0';
    const name = rawLegacyFunctionCall['name'];
    const args = parseToolArguments(
      rawLegacyFunctionCall['arguments'],
      name,
      id,
      providerName,
      secrets,
    );
    return [{ id, name, arguments: args }];
  }

  return [];
}

function parseOpenAiUsage(rawUsage: unknown): {
  usage?: LlmUsage;
  partialUsage?: LlmPartialUsage;
} {
  if (!isRecord(rawUsage)) {
    return {};
  }

  const rawInput = rawUsage['prompt_tokens'] ?? rawUsage['input_tokens'];
  const rawOutput = rawUsage['completion_tokens'] ?? rawUsage['output_tokens'];
  const rawTotal = rawUsage['total_tokens'];

  const validInput = readValidTokenCount(rawInput);
  const validOutput = readValidTokenCount(rawOutput);
  const hasCorruptInput = rawInput !== undefined && validInput === undefined;
  const hasCorruptOutput = rawOutput !== undefined && validOutput === undefined;
  const validTotal = rawTotal !== undefined ? readValidTokenCount(rawTotal) : undefined;
  const hasCorruptTotal = rawTotal !== undefined && validTotal === undefined;

  if (hasCorruptInput || hasCorruptOutput || hasCorruptTotal) {
    const partial: LlmPartialUsage = {
      ...(validInput !== undefined ? { inputTokens: validInput } : {}),
      ...(validOutput !== undefined ? { outputTokens: validOutput } : {}),
    };
    return Object.keys(partial).length > 0 ? { partialUsage: partial } : {};
  }

  if (validInput === undefined || validOutput === undefined) {
    const partial: LlmPartialUsage = {
      ...(validInput !== undefined ? { inputTokens: validInput } : {}),
      ...(validOutput !== undefined ? { outputTokens: validOutput } : {}),
    };
    return Object.keys(partial).length > 0 ? { partialUsage: partial } : {};
  }

  const computedSum = validInput + validOutput;
  const totalTokens = validTotal !== undefined ? Math.max(validTotal, computedSum) : computedSum;

  return {
    usage: {
      inputTokens: validInput,
      outputTokens: validOutput,
      totalTokens,
    },
  };
}

export class OpenAiCompatibleClient implements LlmClient {
  public readonly provider: string;
  public readonly kind = 'openai' as const;
  public readonly model: string;

  readonly #providerConfig: LlmProviderConfig;
  readonly #options: LlmClientOptions;
  readonly #secrets: readonly string[];
  readonly #maxTokensParam: OpenAiMaxTokensParam;
  readonly #instructionRole: OpenAiInstructionRole;

  constructor(providerConfig: LlmProviderConfig, model: string, options: LlmClientOptions = {}) {
    this.#providerConfig = providerConfig;
    this.provider = providerConfig.name;
    this.kind = 'openai';
    this.model = model;
    this.#options = options;
    this.#secrets = collectProviderSecrets(providerConfig.apiKey, providerConfig.headers);
    this.#maxTokensParam = options.maxTokensParam ?? providerConfig.maxTokensParam ?? 'max_tokens';
    this.#instructionRole = options.instructionRole ?? providerConfig.instructionRole ?? 'system';
  }

  [inspect.custom](): Record<string, unknown> {
    return {
      provider: this.provider,
      kind: this.kind,
      model: this.model,
    };
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const body: Record<string, unknown> = {
      model: this.model,
      messages: serializeOpenAiMessages(request.system, this.#instructionRole, request.messages),
    };

    if (request.tools !== undefined && request.tools.length > 0) {
      body['tools'] = request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          ...(tool.description !== undefined ? { description: tool.description } : {}),
          ...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
        },
      }));
    }

    if (request.maxTokens !== undefined) {
      body[this.#maxTokensParam] = request.maxTokens;
    }

    if (request.temperature !== undefined) {
      body['temperature'] = request.temperature;
    }

    const headers = mergeHeadersCaseInsensitive(
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#providerConfig.apiKey}`,
      },
      this.#providerConfig.headers,
    );

    const httpResult = await postJsonWithRetry({
      provider: this.provider,
      url: appendEndpointPath(this.#providerConfig.baseUrl, '/chat/completions'),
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
        message: 'OpenAI response payload must be a JSON object',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const embeddedError = raw['error'];
    if (isRecord(embeddedError)) {
      const message =
        typeof embeddedError['message'] === 'string'
          ? embeddedError['message']
          : 'Unknown gateway error';
      const status = typeof raw['status'] === 'number' ? raw['status'] : 500;
      const { category } = classifyHttpStatus(status);
      throw new LlmError({
        category,
        provider: this.provider,
        message: `OpenAI error response from ${this.provider}: ${message}`,
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const choices = raw['choices'];
    if (!Array.isArray(choices) || choices.length === 0) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: 'OpenAI response is missing a non-empty "choices" array',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const firstChoice: unknown = choices[0];
    if (!isRecord(firstChoice)) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: 'OpenAI response "choices[0]" must be an object',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const message = firstChoice['message'];
    if (!isRecord(message)) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: 'OpenAI response is missing "choices[0].message" object',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const text = parseOpenAiMessageText(message['content'], this.provider, this.#secrets);
    const toolCalls = parseOpenAiToolCalls(
      message['tool_calls'],
      message['function_call'],
      this.provider,
      this.#secrets,
    );
    const stopReason = mapOpenAiStopReason(firstChoice['finish_reason']);
    const { usage, partialUsage } = parseOpenAiUsage(raw['usage']);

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
      text,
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
