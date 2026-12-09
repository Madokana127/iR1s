import { setTimeout as delay } from 'node:timers/promises';
import { extractHeaderSecretTokens, scrubSecrets } from '../config/index.js';
import { LlmError, classifyHttpStatus } from './errors.js';
import type { LlmAttemptOutcome, LlmAttemptRecord, LlmRetryOptions } from './types.js';

export const MAX_REASONABLE_TOKEN_COUNT = 1_000_000_000;

export function readValidTokenCount(value: unknown): number | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_REASONABLE_TOKEN_COUNT
  ) {
    return undefined;
  }
  return value;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_DELAY_MS = 10_000;

export interface HttpJsonPostParams {
  provider: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  secrets: readonly string[];
  timeoutMs?: number;
  retry?: LlmRetryOptions;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onBeforeRetryAttempt?: (
    nextAttempt: number,
    previousAttempt: LlmAttemptRecord,
  ) => Promise<void> | void;
}

export interface HttpJsonPostResult {
  readonly data: unknown;
  readonly attempts: number;
  readonly attemptRecords: readonly LlmAttemptRecord[];
}

export function collectProviderSecrets(
  apiKey: string,
  headers?: Readonly<Record<string, string>>,
): string[] {
  const secrets = new Set<string>();
  if (apiKey.length > 0) {
    secrets.add(apiKey);
  }
  if (headers !== undefined) {
    for (const [key, value] of Object.entries(headers)) {
      for (const token of extractHeaderSecretTokens(key, value)) {
        secrets.add(token);
      }
    }
  }
  return [...secrets];
}

export function appendEndpointPath(baseUrl: string, suffixPath: string): string {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const normalizedSuffix = suffixPath.startsWith('/') ? suffixPath : `/${suffixPath}`;
  parsed.pathname = `${basePath}${normalizedSuffix}`;
  return parsed.toString();
}

export function mergeHeadersCaseInsensitive(
  ...layers: Array<Readonly<Record<string, string>> | undefined>
): Record<string, string> {
  const map = new Map<string, { name: string; value: string }>();

  for (const layer of layers) {
    if (layer === undefined) {
      continue;
    }
    for (const [name, value] of Object.entries(layer)) {
      map.set(name.toLowerCase(), { name, value });
    }
  }

  const merged: Record<string, string> = {};
  for (const entry of map.values()) {
    merged[entry.name] = entry.value;
  }
  return merged;
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new Error('Aborted');
  }
  if (ms <= 0) {
    return;
  }
  await delay(ms, undefined, signal ? { signal } : undefined);
}

function parseRetryAfterMs(headers: Headers): number | undefined {
  const retryAfterMsRaw = headers.get('retry-after-ms');
  if (retryAfterMsRaw !== null) {
    const parsedMs = Number(retryAfterMsRaw);
    if (Number.isFinite(parsedMs) && parsedMs >= 0) {
      return Math.ceil(parsedMs);
    }
  }

  const retryAfterRaw = headers.get('retry-after');
  if (retryAfterRaw !== null) {
    const seconds = Number(retryAfterRaw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    const targetMs = Date.parse(retryAfterRaw);
    if (Number.isFinite(targetMs)) {
      return Math.max(0, Math.ceil(targetMs - Date.now()));
    }
  }

  return undefined;
}

function computeExponentialBackoffMs(
  attemptIndex: number,
  options: Required<Pick<LlmRetryOptions, 'baseDelayMs' | 'maxDelayMs' | 'random'>>,
): number {
  const exponential = Math.min(options.maxDelayMs, options.baseDelayMs * 2 ** attemptIndex);
  return Math.round(exponential * (0.5 + 0.5 * options.random()));
}

function extractHttpErrorDetail(rawText: string, secrets: readonly string[]): string {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return 'empty response body';
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const nestedErr = record['error'];
      if (typeof nestedErr === 'object' && nestedErr !== null) {
        const msg = (nestedErr as Record<string, unknown>)['message'];
        if (typeof msg === 'string' && msg.length > 0) {
          const scrubbed = scrubSecrets(msg, secrets);
          return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}...` : scrubbed;
        }
      }
      if (typeof record['message'] === 'string' && record['message'].length > 0) {
        const scrubbed = scrubSecrets(record['message'], secrets);
        return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}...` : scrubbed;
      }
    }
  } catch {
    // Not JSON; scrub before truncating so secrets crossing the cutoff never leave prefixes behind.
  }

  const scrubbed = scrubSecrets(trimmed, secrets);
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}...` : scrubbed;
}

function classifyCaughtFetchOrReadError(
  error: unknown,
  provider: string,
  attempt: number,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
  secrets: readonly string[],
  priorRecords: readonly LlmAttemptRecord[],
): { llmError: LlmError; attemptOutcome: LlmAttemptOutcome; shouldRetry: boolean } {
  if (callerSignal?.aborted) {
    const record: LlmAttemptRecord = { attempt, outcome: 'cancelled', usage: 'unknown' };
    return {
      attemptOutcome: 'cancelled',
      llmError: new LlmError({
        category: 'cancelled',
        provider,
        message: 'LLM request was cancelled by caller',
        retryable: false,
        attempts: attempt,
        attemptRecords: [...priorRecords, record],
        secrets,
      }),
      shouldRetry: false,
    };
  }

  if (timeoutSignal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
    const record: LlmAttemptRecord = { attempt, outcome: 'timeout', usage: 'unknown' };
    return {
      attemptOutcome: 'timeout',
      llmError: new LlmError({
        category: 'timeout',
        provider,
        message: `LLM request timed out after ${timeoutMs}ms`,
        retryable: false,
        attempts: attempt,
        attemptRecords: [...priorRecords, record],
        secrets,
      }),
      shouldRetry: false,
    };
  }

  if (error instanceof Error && error.name === 'AbortError') {
    const record: LlmAttemptRecord = { attempt, outcome: 'cancelled', usage: 'unknown' };
    return {
      attemptOutcome: 'cancelled',
      llmError: new LlmError({
        category: 'cancelled',
        provider,
        message: 'LLM request was aborted',
        retryable: false,
        attempts: attempt,
        attemptRecords: [...priorRecords, record],
        secrets,
      }),
      shouldRetry: false,
    };
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  const record: LlmAttemptRecord = { attempt, outcome: 'failed', usage: 'unknown' };
  return {
    attemptOutcome: 'failed',
    llmError: new LlmError({
      category: 'server',
      provider,
      message: `Network request to ${provider} failed: ${rawMessage}`,
      retryable: true,
      attempts: attempt,
      attemptRecords: [...priorRecords, record],
      secrets,
    }),
    shouldRetry: true,
  };
}

export async function postJsonWithRetry(params: HttpJsonPostParams): Promise<HttpJsonPostResult> {
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = params.retry?.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = params.retry?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = params.retry?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const random = params.retry?.random ?? Math.random;
  const sleep = params.retry?.sleep ?? defaultSleep;
  const fetchFn = params.fetchFn ?? fetch;

  const totalMaxAttempts = 1 + maxRetries;
  const attemptRecords: LlmAttemptRecord[] = [];

  for (let attempt = 1; attempt <= totalMaxAttempts; attempt += 1) {
    if (params.signal?.aborted) {
      throw new LlmError({
        category: 'cancelled',
        provider: params.provider,
        message: 'LLM request was cancelled by caller',
        retryable: false,
        attempts: attempt - 1,
        attemptRecords,
        secrets: params.secrets,
      });
    }

    if (attempt > 1 && params.onBeforeRetryAttempt !== undefined) {
      const previousRecord = attemptRecords[attemptRecords.length - 1] ?? {
        attempt: attempt - 1,
        outcome: 'failed',
        usage: 'unknown',
      };
      try {
        await params.onBeforeRetryAttempt(attempt, previousRecord);
      } catch (error: unknown) {
        if (error instanceof LlmError) {
          throw new LlmError({
            category: error.category,
            provider: error.provider,
            message: error.message,
            retryable: false,
            attempts: attemptRecords.length,
            attemptRecords,
            ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
            ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
            secrets: params.secrets,
          });
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new LlmError({
          category: 'rate_limit',
          provider: params.provider,
          message,
          retryable: false,
          attempts: attemptRecords.length,
          attemptRecords,
          secrets: params.secrets,
        });
      }
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const requestSignal =
      params.signal !== undefined ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await fetchFn(params.url, {
        method: 'POST',
        headers: params.headers,
        body: JSON.stringify(params.body),
        redirect: 'manual',
        signal: requestSignal,
      });
    } catch (error: unknown) {
      const classified = classifyCaughtFetchOrReadError(
        error,
        params.provider,
        attempt,
        timeoutMs,
        params.signal,
        timeoutSignal,
        params.secrets,
        attemptRecords,
      );
      attemptRecords.push({
        attempt,
        outcome: classified.attemptOutcome,
        usage: 'unknown',
      });
      if (!classified.shouldRetry || attempt >= totalMaxAttempts) {
        throw classified.llmError;
      }

      const backoffMs = computeExponentialBackoffMs(attempt - 1, {
        baseDelayMs,
        maxDelayMs,
        random,
      });
      await waitBeforeRetry(
        backoffMs,
        params.provider,
        attempt,
        params.signal,
        params.secrets,
        sleep,
        attemptRecords,
      );
      continue;
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      attemptRecords.push({
        attempt,
        outcome: 'failed',
        statusCode: response.status,
        usage: 'unknown',
      });
      throw new LlmError({
        category: 'invalid_request',
        provider: params.provider,
        statusCode: response.status,
        retryable: false,
        attempts: attempt,
        attemptRecords,
        message: `Unexpected HTTP redirect (${response.status}) from ${params.provider}; redirects are disabled to protect credentials`,
        secrets: params.secrets,
      });
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (/\btext\/event-stream\b/i.test(contentType)) {
      await response.body?.cancel().catch(() => undefined);
      attemptRecords.push({
        attempt,
        outcome: 'failed',
        statusCode: response.status,
        usage: 'unknown',
      });
      throw new LlmError({
        category: 'response_format',
        provider: params.provider,
        statusCode: response.status,
        retryable: false,
        attempts: attempt,
        attemptRecords,
        message: `Streaming SSE response (text/event-stream) from ${params.provider} is not supported by non-streaming client`,
        secrets: params.secrets,
      });
    }

    let rawBody: string;
    try {
      rawBody = await response.text();
    } catch (error: unknown) {
      await response.body?.cancel().catch(() => undefined);
      const classified = classifyCaughtFetchOrReadError(
        error,
        params.provider,
        attempt,
        timeoutMs,
        params.signal,
        timeoutSignal,
        params.secrets,
        attemptRecords,
      );
      attemptRecords.push({
        attempt,
        outcome: classified.attemptOutcome,
        statusCode: response.status,
        usage: 'unknown',
      });
      if (!classified.shouldRetry || attempt >= totalMaxAttempts) {
        throw classified.llmError;
      }

      const backoffMs = computeExponentialBackoffMs(attempt - 1, {
        baseDelayMs,
        maxDelayMs,
        random,
      });
      await waitBeforeRetry(
        backoffMs,
        params.provider,
        attempt,
        params.signal,
        params.secrets,
        sleep,
        attemptRecords,
      );
      continue;
    }

    if (!response.ok) {
      const { category, retryable } = classifyHttpStatus(response.status);
      const retryAfterMs = parseRetryAfterMs(response.headers);
      const detail = extractHttpErrorDetail(rawBody, params.secrets);
      attemptRecords.push({
        attempt,
        outcome: 'failed',
        statusCode: response.status,
        usage: 'unknown',
      });

      if (retryAfterMs !== undefined && retryAfterMs > maxDelayMs) {
        throw new LlmError({
          category: response.status === 429 ? 'rate_limit' : category,
          provider: params.provider,
          statusCode: response.status,
          retryable: true,
          attempts: attempt,
          attemptRecords,
          retryAfterMs,
          message: `HTTP ${response.status} from ${params.provider}: Retry-After (${retryAfterMs}ms) exceeds maxDelayMs (${maxDelayMs}ms)`,
          secrets: params.secrets,
        });
      }

      const httpError = new LlmError({
        category,
        provider: params.provider,
        statusCode: response.status,
        retryable,
        attempts: attempt,
        attemptRecords,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        message: `HTTP ${response.status} from ${params.provider}: ${detail}`,
        secrets: params.secrets,
      });

      if (!retryable || attempt >= totalMaxAttempts) {
        throw httpError;
      }

      const backoffMs =
        retryAfterMs !== undefined
          ? Math.max(0, retryAfterMs)
          : computeExponentialBackoffMs(attempt - 1, {
              baseDelayMs,
              maxDelayMs,
              random,
            });
      await waitBeforeRetry(
        backoffMs,
        params.provider,
        attempt,
        params.signal,
        params.secrets,
        sleep,
        attemptRecords,
      );
      continue;
    }

    try {
      const data = JSON.parse(rawBody) as unknown;
      attemptRecords.push({
        attempt,
        outcome: 'succeeded',
        statusCode: response.status,
        usage: 'unknown',
      });
      return {
        data,
        attempts: attempt,
        attemptRecords,
      };
    } catch (error: unknown) {
      const parseDetail = error instanceof Error ? error.message : String(error);
      const scrubbed = scrubSecrets(rawBody, params.secrets);
      const snippet = scrubbed.length > 200 ? `${scrubbed.slice(0, 200)}...` : scrubbed;
      attemptRecords.push({
        attempt,
        outcome: 'failed',
        statusCode: response.status,
        usage: 'unknown',
      });
      throw new LlmError({
        category: 'response_format',
        provider: params.provider,
        statusCode: response.status,
        retryable: false,
        attempts: attempt,
        attemptRecords,
        message: `Invalid JSON response from ${params.provider}: ${parseDetail} (body: ${snippet})`,
        secrets: params.secrets,
      });
    }
  }

  throw new LlmError({
    category: 'server',
    provider: params.provider,
    message: `Exhausted retry attempts for ${params.provider}`,
    retryable: false,
    attempts: totalMaxAttempts,
    attemptRecords,
    secrets: params.secrets,
  });
}

async function waitBeforeRetry(
  delayMs: number,
  provider: string,
  attempt: number,
  signal: AbortSignal | undefined,
  secrets: readonly string[],
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>,
  attemptRecords: readonly LlmAttemptRecord[],
): Promise<void> {
  try {
    await sleep(delayMs, signal);
  } catch {
    throw new LlmError({
      category: 'cancelled',
      provider,
      message: 'LLM request was cancelled during retry backoff',
      retryable: false,
      attempts: attempt,
      attemptRecords,
      secrets,
    });
  }
}
