import { SystemClock, type SimClock } from '../sim/clock.js';
import { scrubSecrets } from '../../config/redact.js';
import {
  DEFAULT_QQBOT_API_BASE_URL,
  DEFAULT_QQBOT_HTTP_TIMEOUT_MS,
  DEFAULT_QQBOT_MAX_REQUEST_BYTES,
  DEFAULT_QQBOT_MAX_RESPONSE_BYTES,
  clampTimerDelayMs,
} from './constants.js';

export type QqbotFetchFn = typeof fetch;

export class QqbotFatalSecurityError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'QqbotFatalSecurityError';
  }
}

export type QqbotTransportErrorKind = 'timeout' | 'network';

export class QqbotTransportError extends Error {
  public readonly kind: QqbotTransportErrorKind;

  constructor(message: string, options: { kind: QqbotTransportErrorKind; cause?: unknown }) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'QqbotTransportError';
    this.kind = options.kind;
  }
}

export class QqbotHttpError extends Error {
  public readonly status: number;
  public readonly code: number | undefined;
  public readonly errCode: number | undefined;
  public readonly retryAfterMs: number | undefined;
  public readonly body: unknown;

  constructor(
    message: string,
    options: {
      status: number;
      code?: number;
      errCode?: number;
      retryAfterMs?: number;
      body?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'QqbotHttpError';
    this.status = options.status;
    this.code = options.code;
    this.errCode = options.errCode ?? options.code;
    this.retryAfterMs = options.retryAfterMs;
    this.body = options.body;
  }
}

export function parseRetryAfterHeader(
  rawHeader: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (rawHeader === null || rawHeader === undefined) {
    return undefined;
  }
  const trimmed = rawHeader.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds * 1_000));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.max(0, targetMs - nowMs);
  }
  return undefined;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

export function sanitizeUrlForDisplay(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
}

/**
 * Allowed official Tencent QQ Bot API and gateway hostnames.
 * Explicitly excludes documentation host `bot.q.qq.com`.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html (read 2026-12-06)
 * Source: docs/qqbot-observed-shapes.md §1 (2026-12-06)
 */
export function isAllowedQqbotApiHostname(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (host === 'api.bot.qq.com') {
    return true;
  }
  if (host === 'api.sgroup.qq.com' || host === 'sandbox.api.sgroup.qq.com') {
    return true;
  }
  return host.endsWith('.sgroup.qq.com') && host.length > '.sgroup.qq.com'.length;
}

export interface ValidateQqbotUrlOptions {
  /**
   * Test-only loopback exemption (`localhost`, `127.0.0.1`, `::1`).
   * MUST remain false in all production paths and for any server-supplied URL.
   */
  readonly allowLoopbackForTests?: boolean;
}

const REDACTED_BODY_KEYS = new Set([
  'access_token',
  'clientSecret',
  'client_secret',
  'appSecret',
  'app_secret',
  'raw_url',
]);

export function scrubErrorChain(
  error: unknown,
  secrets: readonly string[],
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): Error {
  if (!(error instanceof Error)) {
    return new Error(scrubSecrets(String(error), secrets));
  }
  if (depth >= 8 || seen.has(error)) {
    return new Error(scrubSecrets(error.message, secrets));
  }
  seen.add(error);
  const rawCause = (error as { cause?: unknown }).cause;
  const scrubbedCause =
    rawCause !== undefined ? scrubErrorChain(rawCause, secrets, seen, depth + 1) : undefined;
  const sanitized = new Error(
    scrubSecrets(error.message, secrets),
    scrubbedCause !== undefined ? { cause: scrubbedCause } : undefined,
  );
  sanitized.name = error.name;
  if (typeof error.stack === 'string') {
    sanitized.stack = scrubSecrets(error.stack, secrets);
  }
  return sanitized;
}

export function scrubUnknownValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return scrubSecrets(value, secrets);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknownValue(item, secrets, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (REDACTED_BODY_KEYS.has(k)) {
      out[k] = '[REDACTED]';
      continue;
    }
    out[k] = scrubUnknownValue(v, secrets, depth + 1);
  }
  return out;
}

function validateUrlCommon(
  rawUrl: string,
  label: string,
  options: ValidateQqbotUrlOptions,
): { readonly parsed: URL; readonly isLoopbackAllowed: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new QqbotFatalSecurityError(`无效的 ${label}: ${sanitizeUrlForDisplay(rawUrl)}`);
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new QqbotFatalSecurityError(`${label} 不得包含 URL 内嵌凭据`);
  }
  const normalizedHost = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (normalizedHost.length === 0 || normalizedHost.endsWith('.')) {
    throw new QqbotFatalSecurityError(`拒绝无效或含尾随点的域名 (${parsed.hostname})`);
  }
  if (normalizedHost.split('.').some((segment) => segment.startsWith('xn--'))) {
    throw new QqbotFatalSecurityError(`拒绝包含 IDN Punycode (xn--) 的域名 (${parsed.hostname})`);
  }
  if (options.allowLoopbackForTests === true && isLoopbackHostname(parsed.hostname)) {
    return { parsed, isLoopbackAllowed: true };
  }
  return { parsed, isLoopbackAllowed: false };
}

function assertDefaultPort(parsed: URL): void {
  if (parsed.port !== '') {
    throw new QqbotFatalSecurityError(`拒绝连接非默认端口 (${parsed.hostname}:${parsed.port})`);
  }
}

/**
 * Validates HTTP API base URLs so AppSecret / AccessToken are NEVER sent to non-HTTPS
 * external hosts or non-Tencent API hosts. Loopback http:// is allowed ONLY when tests
 * explicitly opt in via `allowLoopbackForTests: true`.
 */
export function validateQqbotApiBaseUrl(
  rawUrl: string,
  options: ValidateQqbotUrlOptions = {},
): URL {
  const { parsed, isLoopbackAllowed } = validateUrlCommon(rawUrl, 'QQ Bot API 基础地址', options);
  if (isLoopbackAllowed) {
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed;
    }
    throw new QqbotFatalSecurityError(
      `无效的本地测试 API 协议 (${parsed.protocol})，仅允许 http:// 或 https://`,
    );
  }
  if (parsed.protocol !== 'https:') {
    throw new QqbotFatalSecurityError(
      `拒绝向非 HTTPS 外部主机发送凭据 (${parsed.protocol}//${parsed.hostname})`,
    );
  }
  assertDefaultPort(parsed);
  if (!isAllowedQqbotApiHostname(parsed.hostname)) {
    throw new QqbotFatalSecurityError(`拒绝向非官方白名单域名发送凭据 (${parsed.hostname})`);
  }
  return parsed;
}

/**
 * Validates WebSocket gateway URLs returned by GET /gateway so tokens are NEVER sent over
 * unencrypted ws:// to external hosts, loopback hosts (unless explicit test override), or
 * non-Tencent gateway hosts.
 */
export function validateQqbotGatewayWsUrl(
  rawUrl: string,
  options: ValidateQqbotUrlOptions = {},
): URL {
  const { parsed, isLoopbackAllowed } = validateUrlCommon(rawUrl, '网关 WebSocket URL', options);
  if (isLoopbackAllowed) {
    if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
      return parsed;
    }
    throw new QqbotFatalSecurityError(
      `无效的本地测试网关协议 (${parsed.protocol})，仅允许 ws:// 或 wss://`,
    );
  }
  if (parsed.protocol !== 'wss:') {
    throw new QqbotFatalSecurityError(
      `拒绝通过非 WSS 协议连接外部网关主机 (${parsed.protocol}//${parsed.hostname})`,
    );
  }
  assertDefaultPort(parsed);
  if (!isAllowedQqbotApiHostname(parsed.hostname)) {
    throw new QqbotFatalSecurityError(`拒绝连接非官方白名单网关域名 (${parsed.hostname})`);
  }
  return parsed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

class QqbotResponseLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QqbotResponseLimitError';
  }
}

function collectSensitiveJsonStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value === null || value === undefined) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSensitiveJsonStrings(item, out, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (
        (k === 'raw_url' || k === 'access_token' || k === 'clientSecret') &&
        typeof v === 'string' &&
        v.length > 0
      ) {
        out.push(v);
      } else {
        collectSensitiveJsonStrings(v, out, depth + 1);
      }
    }
  }
}

function extractRawUrlMatches(rawText: string): string[] {
  const found: string[] = [];
  const pattern = /"raw_url"\s*:\s*"([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(rawText)) !== null) {
    if (match[1] !== undefined && match[1].length > 0) {
      found.push(match[1]);
    }
  }
  return found;
}

export function sanitizeQqbotResponseData(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeQqbotResponseData(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'raw_url') {
      continue;
    }
    out[k] = sanitizeQqbotResponseData(v, depth + 1);
  }
  return out;
}

async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const rawLength = response.headers?.get?.('content-length');
  if (rawLength !== null && rawLength !== undefined && rawLength.trim().length > 0) {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new QqbotResponseLimitError(`${label} 响应体过大 (${declared} > ${maxBytes} 字节)`);
    }
  }

  if (response.body === null || response.body === undefined) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new QqbotResponseLimitError(
        `${label} 响应体过大 (${ab.byteLength} > ${maxBytes} 字节)`,
      );
    }
    return Buffer.from(ab);
  }

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const chunk = result.value;
      if (chunk !== undefined) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new QqbotResponseLimitError(`${label} 响应体超过上限 (${maxBytes} 字节)`);
        }
        chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchBytesWithTimeout(params: {
  readonly fetchFn: QqbotFetchFn;
  readonly url: string;
  readonly init: RequestInit;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly label: string;
  readonly clock: SimClock;
  readonly getSecrets?: () => readonly string[];
  readonly externalSignal?: AbortSignal;
}): Promise<{ readonly response: Response; readonly bodyBytes: Buffer }> {
  const controller = new AbortController();
  let timedOut = false;
  const clampedTimeoutMs = clampTimerDelayMs(params.timeoutMs, 1);

  const onExternalAbort = (): void => {
    controller.abort(params.externalSignal?.reason);
  };
  if (params.externalSignal?.aborted) {
    controller.abort(params.externalSignal.reason);
  } else {
    params.externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timerAbort = new AbortController();
  void params.clock
    .sleep(clampedTimeoutMs, timerAbort.signal)
    .then(() => {
      timedOut = true;
      controller.abort(new Error(`${params.label} HTTP 请求超时 (${clampedTimeoutMs}ms)`));
    })
    .catch(() => undefined);

  try {
    const response = await params.fetchFn(params.url, {
      ...params.init,
      redirect: 'manual',
      signal: controller.signal,
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      throw new QqbotFatalSecurityError(
        `出于安全策略禁止跟随重定向 (${params.label} 返回 HTTP ${response.status})`,
      );
    }
    const bodyBytes = await readResponseBytesWithLimit(response, params.maxBytes, params.label);
    return { response, bodyBytes };
  } catch (error: unknown) {
    const secrets = params.getSecrets?.() ?? [];
    if (timedOut) {
      throw new QqbotTransportError(
        scrubSecrets(`${params.label} HTTP 请求超时 (${clampedTimeoutMs}ms)`, secrets),
        {
          kind: 'timeout',
          cause: scrubErrorChain(error, secrets),
        },
      );
    }
    if (
      isAbortError(error) ||
      error instanceof QqbotFatalSecurityError ||
      error instanceof QqbotResponseLimitError
    ) {
      throw error;
    }
    const scrubbedCause = scrubErrorChain(error, secrets);
    throw new QqbotTransportError(
      scrubSecrets(`${params.label} HTTP 网络或连接异常: ${scrubbedCause.message}`, secrets),
      {
        kind: 'network',
        cause: scrubbedCause,
      },
    );
  } finally {
    timerAbort.abort();
    params.externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export type QqbotEndpointValidator = (
  method: 'GET' | 'POST' | 'DELETE',
  endpointPath: string,
) => boolean;

export interface QqbotHttpClientOptions {
  readonly apiBaseUrl?: string;
  readonly allowedEndpoints?: ReadonlySet<string>;
  readonly endpointValidator?: QqbotEndpointValidator;
  readonly timeoutMs?: number;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly clock?: SimClock;
  readonly fetchFn?: QqbotFetchFn;
  readonly getSecrets?: () => readonly string[];
  /**
   * Test-only loopback exemption for `apiBaseUrl`. Never set in production.
   */
  readonly allowLoopbackForTests?: boolean;
}

export interface QqbotHttpRequestOptions {
  readonly accessToken?: string;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly maxRequestBytes?: number;
  readonly signal?: AbortSignal;
}

export interface QqbotHttpDetailedResponse {
  readonly status: number;
  readonly data: unknown;
  readonly retryAfterMs?: number;
}

/**
 * Restricted QQ Bot OpenAPI HTTP client.
 * Enforces HTTPS + Tencent API domain allowlist, disables redirects, limits request/response
 * byte sizes and timeouts, restricts Authorization headers strictly to allowlisted API hosts,
 * and checks optional endpoint allowlists (for read-only probe enforcement or allowlisted outbound).
 */
export class QqbotHttpClient {
  public readonly apiBaseUrl: string;
  private readonly baseParsed: URL;
  private readonly allowLoopbackForTests: boolean;
  private readonly allowedEndpoints: ReadonlySet<string> | undefined;
  private readonly endpointValidator: QqbotEndpointValidator | undefined;
  private readonly timeoutMs: number;
  private readonly maxRequestBytes: number;
  private readonly maxResponseBytes: number;
  private readonly clock: SimClock;
  private readonly fetchFn: QqbotFetchFn;
  private readonly getSecrets: () => readonly string[];

  constructor(options: QqbotHttpClientOptions = {}) {
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.baseParsed = validateQqbotApiBaseUrl(options.apiBaseUrl ?? DEFAULT_QQBOT_API_BASE_URL, {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    this.apiBaseUrl = this.baseParsed.toString().replace(/\/+$/, '');
    this.allowedEndpoints = options.allowedEndpoints;
    this.endpointValidator = options.endpointValidator;
    this.timeoutMs = clampTimerDelayMs(options.timeoutMs ?? DEFAULT_QQBOT_HTTP_TIMEOUT_MS, 1);
    this.maxRequestBytes = Math.max(1, options.maxRequestBytes ?? DEFAULT_QQBOT_MAX_REQUEST_BYTES);
    this.maxResponseBytes = Math.max(
      1,
      options.maxResponseBytes ?? DEFAULT_QQBOT_MAX_RESPONSE_BYTES,
    );
    this.clock = options.clock ?? new SystemClock();
    this.fetchFn = options.fetchFn ?? fetch;
    this.getSecrets = options.getSecrets ?? (() => []);
  }

  async requestJson(
    method: 'GET' | 'POST' | 'DELETE',
    endpointPath: string,
    options: QqbotHttpRequestOptions = {},
  ): Promise<unknown> {
    const detailed = await this.requestJsonDetailed(method, endpointPath, options);
    return detailed.data;
  }

  async requestJsonDetailed(
    method: 'GET' | 'POST' | 'DELETE',
    endpointPath: string,
    options: QqbotHttpRequestOptions = {},
  ): Promise<QqbotHttpDetailedResponse> {
    const callKey = `${method} ${endpointPath}`;
    if (this.allowedEndpoints !== undefined && !this.allowedEndpoints.has(callKey)) {
      throw new QqbotFatalSecurityError(`只读探针禁止调用接口: ${callKey}`);
    }
    if (this.endpointValidator !== undefined && !this.endpointValidator(method, endpointPath)) {
      throw new QqbotFatalSecurityError(`安全策略禁止调用接口: ${callKey}`);
    }

    const targetUrl = new URL(`${this.apiBaseUrl}${endpointPath}`);
    if (
      targetUrl.protocol !== this.baseParsed.protocol ||
      targetUrl.hostname !== this.baseParsed.hostname ||
      targetUrl.port !== this.baseParsed.port
    ) {
      throw new QqbotFatalSecurityError('请求地址与配置的基础地址不一致');
    }
    validateQqbotApiBaseUrl(targetUrl.toString(), {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });

    const effectiveMaxReqBytes = Math.max(1, options.maxRequestBytes ?? this.maxRequestBytes);
    if (options.body !== undefined) {
      const reqBytes = Buffer.byteLength(options.body, 'utf8');
      if (reqBytes > effectiveMaxReqBytes) {
        throw new QqbotFatalSecurityError(
          `${callKey} 请求体超过上限 (${reqBytes} > ${effectiveMaxReqBytes} 字节)`,
        );
      }
    }

    const headers: Record<string, string> = {
      ...(options.headers ?? {}),
    };
    if (options.accessToken !== undefined && options.accessToken.length > 0) {
      // Authorization header is only attached after validateQqbotApiBaseUrl succeeded above.
      headers['Authorization'] = `QQBot ${options.accessToken}`;
    }

    let response: Response;
    let bodyBuf: Buffer;
    try {
      const result = await fetchBytesWithTimeout({
        fetchFn: this.fetchFn,
        url: targetUrl.toString(),
        init: {
          method,
          headers,
          ...(options.body !== undefined ? { body: options.body } : {}),
        },
        timeoutMs: this.timeoutMs,
        maxBytes: this.maxResponseBytes,
        label: callKey,
        clock: this.clock,
        getSecrets: this.getSecrets,
        ...(options.signal !== undefined ? { externalSignal: options.signal } : {}),
      });
      response = result.response;
      bodyBuf = result.bodyBytes;
    } catch (error: unknown) {
      const secrets = this.getSecrets();
      if (isAbortError(error) || error instanceof QqbotFatalSecurityError) {
        throw error;
      }
      if (error instanceof QqbotTransportError) {
        const scrubbedCause = scrubErrorChain(error.cause ?? error, secrets);
        throw new QqbotTransportError(scrubSecrets(error.message, secrets), {
          kind: error.kind,
          cause: scrubbedCause,
        });
      }
      const scrubbedCause = scrubErrorChain(error, secrets);
      // Intentionally replace raw caught error in `cause` with scrubbed cause chain to prevent secret leaks.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(scrubSecrets(scrubbedCause.message, secrets), { cause: scrubbedCause });
    }

    const rawText = bodyBuf.toString('utf8');
    const retryAfterMs = parseRetryAfterHeader(
      response.headers?.get?.('retry-after'),
      this.clock.now(),
    );

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const extraSecrets = [...this.getSecrets(), ...extractRawUrlMatches(rawText)];
      const safeText = scrubSecrets(rawText, extraSecrets);
      if (!response.ok) {
        throw new QqbotHttpError(`${callKey} HTTP ${response.status}: ${safeText.slice(0, 200)}`, {
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        });
      }
      throw new Error(`${callKey} 返回了非 JSON 响应`);
    }

    const sensitiveInJson: string[] = [];
    collectSensitiveJsonStrings(parsed, sensitiveInJson);
    const sanitizedBody = sanitizeQqbotResponseData(parsed);

    if (!response.ok) {
      const allSecrets = [...this.getSecrets(), ...sensitiveInJson];
      const scrubbedErrorBody = scrubUnknownValue(sanitizedBody, allSecrets);
      const errCode =
        isPlainObject(scrubbedErrorBody) && typeof scrubbedErrorBody['err_code'] === 'number'
          ? scrubbedErrorBody['err_code']
          : isPlainObject(scrubbedErrorBody) && typeof scrubbedErrorBody['code'] === 'number'
            ? scrubbedErrorBody['code']
            : undefined;
      const code =
        isPlainObject(scrubbedErrorBody) && typeof scrubbedErrorBody['code'] === 'number'
          ? scrubbedErrorBody['code']
          : errCode;
      throw new QqbotHttpError(
        scrubSecrets(
          `${callKey} 请求失败 (HTTP ${response.status}${errCode !== undefined ? `, code=${errCode}` : ''})`,
          allSecrets,
        ),
        {
          status: response.status,
          ...(code !== undefined ? { code } : {}),
          ...(errCode !== undefined ? { errCode } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          body: scrubbedErrorBody,
        },
      );
    }

    return {
      status: response.status,
      data: sanitizedBody,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
}
