import type { LlmProviderConfig } from '../config/index.js';
import { LlmError } from './errors.js';
import {
  appendEndpointPath,
  collectProviderSecrets,
  mergeHeadersCaseInsensitive,
  postJsonWithRetry,
  readValidTokenCount,
} from './http.js';
import type {
  EmbeddingClient,
  EmbeddingRequest,
  EmbeddingResponse,
  LlmClientOptions,
} from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeInput(request: EmbeddingRequest): string[] {
  const inputs = typeof request.input === 'string' ? [request.input] : [...request.input];
  if (inputs.length === 0) {
    return inputs;
  }
  return inputs;
}

/**
 * OpenAI-compatible embeddings client (`POST {baseUrl}/embeddings`).
 *
 * Reference: https://platform.openai.com/docs/api-reference/embeddings/create
 */
export class OpenAiEmbeddingClient implements EmbeddingClient {
  public readonly provider: string;
  public readonly kind: LlmProviderConfig['kind'];
  public readonly model: string;
  readonly #providerConfig: LlmProviderConfig;
  readonly #options: LlmClientOptions;
  readonly #secrets: readonly string[];

  constructor(providerConfig: LlmProviderConfig, model: string, options: LlmClientOptions = {}) {
    this.#providerConfig = providerConfig;
    this.provider = providerConfig.name;
    this.kind = providerConfig.kind;
    this.model = model;
    this.#options = options;
    this.#secrets = collectProviderSecrets(providerConfig.apiKey, providerConfig.headers);
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    const inputs = normalizeInput(request);
    if (inputs.length === 0) {
      throw new LlmError({
        category: 'invalid_request',
        provider: this.provider,
        message: 'Embedding request input must not be empty',
        retryable: false,
        secrets: this.#secrets,
      });
    }
    for (const item of inputs) {
      if (typeof item !== 'string' || item.length === 0) {
        throw new LlmError({
          category: 'invalid_request',
          provider: this.provider,
          message: 'Embedding request input items must be non-empty strings',
          retryable: false,
          secrets: this.#secrets,
        });
      }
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
      url: appendEndpointPath(this.#providerConfig.baseUrl, '/embeddings'),
      headers,
      body: {
        model: this.model,
        input: typeof request.input === 'string' ? request.input : inputs,
      },
      secrets: this.#secrets,
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...(this.#options.retry !== undefined ? { retry: this.#options.retry } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(this.#options.fetchFn !== undefined ? { fetchFn: this.#options.fetchFn } : {}),
    });

    return this.parseResponse(httpResult.data, inputs.length);
  }

  private parseResponse(raw: unknown, expectedCount: number): EmbeddingResponse {
    if (!isRecord(raw)) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: 'Embedding response payload must be a JSON object',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const embeddedError = raw['error'];
    if (isRecord(embeddedError)) {
      const message =
        typeof embeddedError['message'] === 'string'
          ? embeddedError['message']
          : 'Unknown embedding gateway error';
      throw new LlmError({
        category: 'server',
        provider: this.provider,
        message: `Embedding error response from ${this.provider}: ${message}`,
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const data = raw['data'];
    if (!Array.isArray(data) || data.length !== expectedCount) {
      throw new LlmError({
        category: 'response_format',
        provider: this.provider,
        message: `Embedding response must contain ${expectedCount} data entries`,
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const ordered: Array<number[] | undefined> = new Array<number[] | undefined>(expectedCount);
    data.forEach((entry, position) => {
      if (!isRecord(entry)) {
        throw new LlmError({
          category: 'response_format',
          provider: this.provider,
          message: `Embedding response data[${position}] must be an object`,
          retryable: false,
          secrets: this.#secrets,
        });
      }
      const rawEmbedding = entry['embedding'];
      if (!Array.isArray(rawEmbedding) || rawEmbedding.length === 0) {
        throw new LlmError({
          category: 'response_format',
          provider: this.provider,
          message: `Embedding response data[${position}].embedding must be a non-empty array`,
          retryable: false,
          secrets: this.#secrets,
        });
      }
      const vector: number[] = [];
      for (const value of rawEmbedding) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new LlmError({
            category: 'response_format',
            provider: this.provider,
            message: `Embedding response data[${position}].embedding contains a non-finite value`,
            retryable: false,
            secrets: this.#secrets,
          });
        }
        vector.push(value);
      }
      const rawIndex = entry['index'];
      const index =
        typeof rawIndex === 'number' && Number.isInteger(rawIndex) ? rawIndex : position;
      if (index < 0 || index >= expectedCount || ordered[index] !== undefined) {
        throw new LlmError({
          category: 'response_format',
          provider: this.provider,
          message: `Embedding response data[${position}].index is invalid or duplicated`,
          retryable: false,
          secrets: this.#secrets,
        });
      }
      ordered[index] = vector;
    });

    const embeddings: number[][] = [];
    for (let index = 0; index < expectedCount; index += 1) {
      const vector = ordered[index];
      if (vector === undefined) {
        throw new LlmError({
          category: 'response_format',
          provider: this.provider,
          message: 'Embedding response is missing a vector for one of the inputs',
          retryable: false,
          secrets: this.#secrets,
        });
      }
      embeddings.push(vector);
    }

    let usage: { inputTokens: number } | undefined;
    const rawUsage = raw['usage'];
    if (isRecord(rawUsage)) {
      const inputTokens = readValidTokenCount(
        rawUsage['prompt_tokens'] ?? rawUsage['input_tokens'] ?? rawUsage['total_tokens'],
      );
      if (inputTokens !== undefined) {
        usage = { inputTokens };
      }
    }
    return usage !== undefined ? { embeddings, usage } : { embeddings };
  }
}
