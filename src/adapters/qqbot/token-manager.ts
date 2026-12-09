import { SystemClock, type SimClock } from '../sim/clock.js';
import { computeReconnectDelayMs } from '../../capture/jsonl-writer.js';
import { scrubSecrets } from '../../config/redact.js';
import {
  DEFAULT_MAX_EXPIRES_IN_SECONDS,
  DEFAULT_MIN_EXPIRES_IN_SECONDS,
  DEFAULT_MIN_REFRESH_RETRY_MS,
  DEFAULT_TOKEN_REFRESH_LEAD_MS,
  FATAL_QQBOT_TOKEN_ERROR_CODES,
  QQBOT_ACCESS_TOKEN_PATH,
  clampTimerDelayMs,
} from './constants.js';
import { QqbotFatalSecurityError, QqbotHttpError, type QqbotHttpClient } from './http-client.js';

export class QqbotFatalCredentialError extends Error {
  public readonly code: number | undefined;

  constructor(message: string, options?: { code?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'QqbotFatalCredentialError';
    this.code = options?.code;
  }
}

export const DEFAULT_MAX_CREDENTIAL_REFRESH_FAILURES = 3;

export interface QqbotTokenManagerOptions {
  readonly appId: string;
  readonly clientSecret: string;
  readonly httpClient: QqbotHttpClient;
  readonly clock?: SimClock;
  readonly random?: () => number;
  readonly initialRefreshRetryMs?: number;
  readonly maxRefreshRetryMs?: number;
  readonly refreshBackoffFactor?: number;
  readonly refreshJitterRatio?: number;
  readonly minExpiresInSeconds?: number;
  readonly maxExpiresInSeconds?: number;
  readonly maxCredentialRefreshFailures?: number;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onTokenRefreshed?: (expiresInSeconds: number) => void;
  readonly onFatalError?: (error: Error) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function parseExpiresInSeconds(raw: unknown): number {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim().length > 0
        ? Number(raw.trim())
        : NaN;
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error('getAppAccessToken 返回了无效的 expires_in');
  }
  return num;
}

function computeTokenRefreshLeadMs(expiresInMs: number): number {
  if (expiresInMs <= 0) {
    return 0;
  }
  return Math.min(DEFAULT_TOKEN_REFRESH_LEAD_MS, Math.floor(expiresInMs / 2));
}

/**
 * Manages Official QQ Bot AppAccessToken lifecycle:
 * - Concurrent callers share a single in-flight POST /app/getAppAccessToken request.
 * - Schedules proactive refresh inside the 60s renewal window before expires_in.
 * - Retries transient proactive refresh failures with exponential backoff + jitter.
 * - Guards against stale invalidations during concurrent token rotation.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html (read 2026-12-06)
 */
export class QqbotTokenManager {
  private readonly appId: string;
  private readonly clientSecret: string;
  private readonly httpClient: QqbotHttpClient;
  private readonly clock: SimClock;
  private readonly random: () => number;
  private readonly initialRefreshRetryMs: number;
  private readonly maxRefreshRetryMs: number;
  private readonly refreshBackoffFactor: number;
  private readonly refreshJitterRatio: number;
  private readonly minExpiresInSeconds: number;
  private readonly maxExpiresInSeconds: number;
  private readonly maxCredentialRefreshFailures: number;
  private readonly info: (line: string) => void;
  private readonly errorOut: (line: string) => void;
  private readonly onTokenRefreshed: ((expiresInSeconds: number) => void) | undefined;
  private readonly onFatalError: ((error: Error) => void) | undefined;

  private readonly secretSet: Set<string> = new Set();
  private stopped = false;
  private requestAbortController: AbortController = new AbortController();
  private refreshLoopAbortController: AbortController | null = null;

  private currentAccessToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private tokenRefreshAtMs = 0;
  private consecutiveRefreshFailures = 0;
  private consecutiveCredentialFailures = 0;
  private inFlightTokenFetch: Promise<string> | null = null;

  constructor(options: QqbotTokenManagerOptions) {
    const trimmedAppId = options.appId.trim();
    if (trimmedAppId.length === 0) {
      throw new QqbotFatalCredentialError('缺少有效的 AppID');
    }
    if (options.clientSecret.length === 0) {
      throw new QqbotFatalCredentialError('缺少有效的 AppSecret');
    }

    this.appId = trimmedAppId;
    this.clientSecret = options.clientSecret;
    this.registerSecret(options.clientSecret);
    this.httpClient = options.httpClient;
    this.clock = options.clock ?? new SystemClock();
    this.random = options.random ?? Math.random;
    this.initialRefreshRetryMs = clampTimerDelayMs(
      options.initialRefreshRetryMs ?? 1_000,
      DEFAULT_MIN_REFRESH_RETRY_MS,
    );
    this.maxRefreshRetryMs = clampTimerDelayMs(
      Math.max(this.initialRefreshRetryMs, options.maxRefreshRetryMs ?? 30_000),
      this.initialRefreshRetryMs,
    );
    this.refreshBackoffFactor = Math.max(1, options.refreshBackoffFactor ?? 2);
    this.refreshJitterRatio = Math.max(0, Math.min(1, options.refreshJitterRatio ?? 0.2));
    const minExp = Math.max(1, options.minExpiresInSeconds ?? DEFAULT_MIN_EXPIRES_IN_SECONDS);
    const maxExp = Math.max(minExp, options.maxExpiresInSeconds ?? DEFAULT_MAX_EXPIRES_IN_SECONDS);
    this.minExpiresInSeconds = minExp;
    this.maxExpiresInSeconds = maxExp;
    const rawMaxCredFailures = options.maxCredentialRefreshFailures;
    this.maxCredentialRefreshFailures =
      rawMaxCredFailures !== undefined &&
      Number.isSafeInteger(rawMaxCredFailures) &&
      rawMaxCredFailures >= 1
        ? rawMaxCredFailures
        : DEFAULT_MAX_CREDENTIAL_REFRESH_FAILURES;
    this.info = options.info ?? (() => undefined);
    this.errorOut = options.errorOut ?? (() => undefined);
    this.onTokenRefreshed = options.onTokenRefreshed;
    this.onFatalError = options.onFatalError;
  }

  registerSecret(value: string): void {
    if (value.length > 0) {
      this.secretSet.add(value);
      this.secretSet.add(encodeURIComponent(value));
    }
  }

  getSecrets(): string[] {
    return [...this.secretSet];
  }

  private safeInfo(line: string): void {
    this.info(scrubSecrets(line, this.getSecrets()));
  }

  private safeError(line: string): void {
    this.errorOut(scrubSecrets(line, this.getSecrets()));
  }

  async getValidToken(forceRefresh = false): Promise<string> {
    if (this.stopped) {
      throw new Error('QqbotTokenManager 已停止');
    }

    const now = this.clock.now();
    if (
      !forceRefresh &&
      this.currentAccessToken !== null &&
      now < this.tokenExpiresAtMs &&
      (now < this.tokenRefreshAtMs || this.consecutiveRefreshFailures > 0)
    ) {
      return this.currentAccessToken;
    }

    if (this.inFlightTokenFetch !== null) {
      return await this.inFlightTokenFetch;
    }

    // Cancel pending background sleep when caller explicitly triggers a refresh now.
    this.refreshLoopAbortController?.abort();
    this.refreshLoopAbortController = null;

    const promise = this.fetchFreshAccessToken();
    this.inFlightTokenFetch = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlightTokenFetch === promise) {
        this.inFlightTokenFetch = null;
      }
    }
  }

  /**
   * Invalidates cached token. When expectedToken is provided, only invalidates if the
   * active cached token still matches it (prevents wiping a newer token rotated in flight).
   */
  invalidate(expectedToken?: string): void {
    if (expectedToken !== undefined && this.currentAccessToken !== expectedToken) {
      return;
    }
    this.currentAccessToken = null;
    this.tokenExpiresAtMs = 0;
    this.tokenRefreshAtMs = 0;
    this.refreshLoopAbortController?.abort();
    this.refreshLoopAbortController = null;
  }

  stop(): void {
    this.stopped = true;
    this.requestAbortController.abort();
    this.refreshLoopAbortController?.abort();
    this.refreshLoopAbortController = null;
  }

  private async fetchFreshAccessToken(): Promise<string> {
    let data: unknown;
    try {
      data = await this.httpClient.requestJson('POST', QQBOT_ACCESS_TOKEN_PATH, {
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          appId: this.appId,
          clientSecret: this.clientSecret,
        }),
        signal: this.requestAbortController.signal,
      });
    } catch (error: unknown) {
      if (error instanceof QqbotHttpError) {
        const errCode = error.errCode ?? error.code;
        if (
          (errCode !== undefined && FATAL_QQBOT_TOKEN_ERROR_CODES.has(errCode)) ||
          error.status === 401 ||
          error.status === 403
        ) {
          throw new QqbotFatalCredentialError(
            `getAppAccessToken 鉴权失败 (HTTP ${error.status}${errCode !== undefined ? `, code=${errCode}` : ''}，请检查 AppID 与 AppSecret 是否正确)`,
            {
              ...(errCode !== undefined ? { code: errCode } : {}),
              cause: error,
            },
          );
        }
      }
      throw error;
    }

    if (!isPlainObject(data)) {
      throw new Error('getAppAccessToken 返回格式无效');
    }

    // Business errors may return HTTP 200 with non-zero `code`.
    // Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html (read 2026-12-06)
    const bizCode = data['code'];
    if (typeof bizCode === 'number' && bizCode !== 0) {
      const msg = `getAppAccessToken 返回业务错误码 code=${bizCode}`;
      if (FATAL_QQBOT_TOKEN_ERROR_CODES.has(bizCode)) {
        throw new QqbotFatalCredentialError(`${msg}（请检查 AppID 与 AppSecret 是否正确）`, {
          code: bizCode,
        });
      }
      throw new Error(msg);
    }

    const rawToken = data['access_token'];
    if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
      throw new Error('getAppAccessToken 未返回有效的 access_token');
    }
    const token = rawToken.trim();
    this.registerSecret(token);

    const rawExpiresInSeconds = parseExpiresInSeconds(data['expires_in']);
    const expiresInSeconds = Math.max(
      this.minExpiresInSeconds,
      Math.min(this.maxExpiresInSeconds, rawExpiresInSeconds),
    );
    if (expiresInSeconds !== rawExpiresInSeconds) {
      this.safeError(
        `[qqbot] 警告: AccessToken expires_in=${rawExpiresInSeconds}s 超出合理范围 [${this.minExpiresInSeconds}, ${this.maxExpiresInSeconds}]s，已钳制为 ${expiresInSeconds}s`,
      );
    }

    const now = this.clock.now();
    const expiresInMs = expiresInSeconds * 1000;
    const refreshLeadMs = computeTokenRefreshLeadMs(expiresInMs);
    const scheduledDelayMs = clampTimerDelayMs(expiresInMs - refreshLeadMs, 1);

    this.currentAccessToken = token;
    this.tokenExpiresAtMs = now + expiresInMs;
    this.tokenRefreshAtMs = now + scheduledDelayMs;
    this.consecutiveRefreshFailures = 0;
    this.consecutiveCredentialFailures = 0;

    if (!this.stopped) {
      this.scheduleProactiveRefresh(scheduledDelayMs);
    }
    this.onTokenRefreshed?.(expiresInSeconds);
    this.safeInfo(
      `[qqbot] 已获取 AccessToken（有效期 ${expiresInSeconds}s，将在到期前 ${Math.round(refreshLeadMs / 1000)}s 刷新）`,
    );

    return token;
  }

  private scheduleProactiveRefresh(delayMs: number): void {
    this.refreshLoopAbortController?.abort();
    const controller = new AbortController();
    this.refreshLoopAbortController = controller;

    void (async () => {
      let waitMs = clampTimerDelayMs(delayMs, 1);
      while (!this.stopped && !controller.signal.aborted) {
        try {
          await this.clock.sleep(waitMs, controller.signal);
        } catch (error: unknown) {
          if (isAbortError(error) || this.stopped || controller.signal.aborted) {
            return;
          }
          throw error;
        }
        if (this.stopped || controller.signal.aborted) {
          return;
        }

        if (this.inFlightTokenFetch !== null) {
          try {
            await this.inFlightTokenFetch;
            return;
          } catch {
            // Fall through to retry scheduling if the shared fetch failed.
          }
        }

        const promise = this.fetchFreshAccessToken();
        this.inFlightTokenFetch = promise;
        try {
          await promise;
          return;
        } catch (error: unknown) {
          if (isAbortError(error) || this.stopped || controller.signal.aborted) {
            return;
          }
          if (error instanceof QqbotFatalSecurityError) {
            this.safeError(`[qqbot] ${error.message}`);
            this.onFatalError?.(error);
            return;
          }
          if (error instanceof QqbotFatalCredentialError) {
            this.consecutiveCredentialFailures += 1;
            const nowMs = this.clock.now();
            const tokenExpired = this.currentAccessToken === null || nowMs >= this.tokenExpiresAtMs;
            if (
              tokenExpired ||
              this.consecutiveCredentialFailures >= this.maxCredentialRefreshFailures
            ) {
              this.safeError(
                `[qqbot] 定时刷新 AccessToken 鉴权失败并停止重试 (${this.consecutiveCredentialFailures}/${this.maxCredentialRefreshFailures}): ${error.message}`,
              );
              this.onFatalError?.(error);
              return;
            }
            const backoffMs = clampTimerDelayMs(
              computeReconnectDelayMs({
                initialDelayMs: this.initialRefreshRetryMs,
                maxDelayMs: this.maxRefreshRetryMs,
                backoffFactor: this.refreshBackoffFactor,
                jitterRatio: this.refreshJitterRatio,
                consecutiveFailures: this.consecutiveRefreshFailures,
                random: this.random,
              }),
              DEFAULT_MIN_REFRESH_RETRY_MS,
            );
            const remainingMs = Math.max(
              DEFAULT_MIN_REFRESH_RETRY_MS,
              this.tokenExpiresAtMs - nowMs,
            );
            waitMs = clampTimerDelayMs(
              Math.min(backoffMs, remainingMs),
              DEFAULT_MIN_REFRESH_RETRY_MS,
            );
            this.consecutiveRefreshFailures += 1;
            this.safeError(
              `[qqbot] 定时刷新 AccessToken 遇鉴权错误 (${this.consecutiveCredentialFailures}/${this.maxCredentialRefreshFailures}，当前令牌仍有效，将在 ${waitMs}ms 后复核): ${error.message}`,
            );
            continue;
          }
          // Do NOT reset `consecutiveCredentialFailures` on transient non-credential errors (e.g. HTTP 500
          // or network timeouts): a 500 does not prove credentials are valid, so alternating 401/500
          // responses must still accumulate toward `maxCredentialRefreshFailures` within this failing
          // refresh cycle. Only a successful `fetchFreshAccessToken()` resets the counter to 0.
          waitMs = clampTimerDelayMs(
            computeReconnectDelayMs({
              initialDelayMs: this.initialRefreshRetryMs,
              maxDelayMs: this.maxRefreshRetryMs,
              backoffFactor: this.refreshBackoffFactor,
              jitterRatio: this.refreshJitterRatio,
              consecutiveFailures: this.consecutiveRefreshFailures,
              random: this.random,
            }),
            DEFAULT_MIN_REFRESH_RETRY_MS,
          );
          this.consecutiveRefreshFailures += 1;
          const msg = error instanceof Error ? error.message : String(error);
          this.safeError(`[qqbot] 定时刷新 AccessToken 失败，将在 ${waitMs}ms 后重试: ${msg}`);
        } finally {
          if (this.inFlightTokenFetch === promise) {
            this.inFlightTokenFetch = null;
          }
        }
      }
    })();
  }
}
