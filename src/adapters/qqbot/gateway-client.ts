import { SystemClock, type SimClock } from '../sim/clock.js';
import type { CaptureWebSocketLike } from '../../capture/capture-client.js';
import {
  DEFAULT_CAPTURE_AUTH_HINT_THRESHOLD,
  DEFAULT_CAPTURE_BACKOFF_FACTOR,
  DEFAULT_CAPTURE_INITIAL_RECONNECT_MS,
  DEFAULT_CAPTURE_JITTER_RATIO,
  DEFAULT_CAPTURE_MAX_RECONNECT_MS,
  DEFAULT_CAPTURE_STABLE_CONNECTION_MS,
  DEFAULT_CAPTURE_STOP_TIMEOUT_MS,
  computeReconnectDelayMs,
} from '../../capture/jsonl-writer.js';
import { APP_SLUG } from '../../config/constants.js';
import { scrubSecrets } from '../../config/redact.js';
import {
  ALLOWED_QQBOT_WS_SEND_OPCODES,
  DEFAULT_FALLBACK_HEARTBEAT_INTERVAL_MS,
  DEFAULT_QQBOT_MAX_CALLBACK_FAILURES,
  DEFAULT_QQBOT_MAX_MISSED_HEARTBEAT_ACKS,
  DEFAULT_QQBOT_MAX_WS_FRAME_BYTES,
  DEFAULT_QQBOT_SHARD,
  QQBOT_GATEWAY_PATH,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_INVALID_SESSION,
  QQBOT_OP_RECONNECT,
  QQBOT_OP_RESUME,
  clampTimerDelayMs,
  classifyQqbotCloseCode,
} from './constants.js';
import {
  QqbotFatalSecurityError,
  QqbotHttpError,
  sanitizeUrlForDisplay,
  scrubErrorChain,
  validateQqbotGatewayWsUrl,
  type QqbotHttpClient,
} from './http-client.js';
import { QqbotFatalCredentialError, type QqbotTokenManager } from './token-manager.js';

const WS_READY_STATE_CONNECTING = 0;
const WS_READY_STATE_OPEN = 1;
const DEFAULT_PROBE_PLATFORM_OS = process.platform;
const EXPIRED_TOKEN_ERR_CODES = new Set([11241, 11242, 11243]);

export interface QqbotWebSocketLike extends CaptureWebSocketLike {
  send(data: string): void;
}

export type QqbotWebSocketFactory = (url: string) => QqbotWebSocketLike;

export interface QqbotCloseRecord {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
  readonly timestamp: number;
}

export interface QqbotDispatchEvent {
  readonly op: typeof QQBOT_OP_DISPATCH;
  readonly t: string;
  readonly d: unknown;
  readonly s: number | null;
  readonly id?: string;
  readonly receivedAt: number;
}

export interface QqbotReadyPayload {
  readonly sessionId: string;
  readonly userId?: string;
  readonly username?: string;
  readonly raw: unknown;
  readonly attempt: number;
}

export type QqbotCallbackErrorPolicy = 'continue' | 'reconnect';

export interface QqbotGatewayClientOptions {
  readonly httpClient: QqbotHttpClient;
  readonly tokenManager: QqbotTokenManager;
  readonly intents?: number;
  readonly shard?: readonly [number, number];
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly backoffFactor?: number;
  readonly jitterRatio?: number;
  readonly stableConnectionMs?: number;
  readonly authHintThreshold?: number;
  readonly stopTimeoutMs?: number;
  readonly maxMissedHeartbeatAcks?: number;
  readonly maxWsFrameBytes?: number;
  readonly callbackErrorPolicy?: QqbotCallbackErrorPolicy;
  readonly maxConsecutiveCallbackFailures?: number;
  /**
   * Test-only loopback exemption for `GET /gateway` URLs.
   * MUST remain false in production.
   */
  readonly allowLoopbackForTests?: boolean;
  readonly clock?: SimClock;
  readonly random?: () => number;
  readonly webSocketFactory?: QqbotWebSocketFactory;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onConnected?: (attempt: number) => void;
  readonly onRawFrame?: (rawData: unknown, receivedAt: number) => void;
  readonly onDispatch?: (event: QqbotDispatchEvent) => void;
  readonly onReady?: (ready: QqbotReadyPayload) => void;
  readonly onResumed?: (attempt: number) => void;
  readonly onHeartbeatSent?: (seq: number | null) => void;
  readonly onHeartbeatAck?: () => void;
  readonly onOp7?: () => void;
  readonly onOp9?: () => void;
  readonly onClose?: (record: QqbotCloseRecord) => void;
  readonly onReconnectScheduled?: (delayMs: number, attempt: number) => void;
  readonly onFatalError?: (error: Error) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function defaultWebSocketFactory(url: string): QqbotWebSocketLike {
  return new WebSocket(url);
}

function formatWsErrorEvent(event: unknown, secrets: readonly string[]): string {
  if (event instanceof Error) {
    return scrubSecrets(event.message, secrets);
  }
  if (typeof event === 'object' && event !== null) {
    const rec = event as { error?: unknown; message?: unknown };
    if (rec.error instanceof Error) {
      return scrubSecrets(rec.error.message, secrets);
    }
    if (typeof rec.message === 'string' && rec.message.length > 0) {
      return scrubSecrets(rec.message, secrets);
    }
  }
  return 'WebSocket 连接异常';
}

export class QqbotFatalGatewayError extends Error {
  public readonly closeCode: number | undefined;

  constructor(message: string, options?: { closeCode?: number; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'QqbotFatalGatewayError';
    this.closeCode = options?.closeCode;
  }
}

/**
 * Reusable Official QQ Bot WebSocket gateway client handling:
 * - GET /gateway discovery + Tencent domain validation
 * - Hello -> Identify (single shard [0, 1]) / Resume
 * - Periodic Heartbeat (op 1 carrying latest s or null) & Heartbeat ACK (op 11)
 * - Reconnect (op 7) -> Resume; Invalid Session (op 9) -> token refresh + Identify
 * - Official close code classification & exponential backoff with jitter
 *
 * Emits raw frames and unmapped Dispatch events without business normalization.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html (read 2026-12-06)
 */
export class QqbotGatewayClient {
  private readonly httpClient: QqbotHttpClient;
  private readonly tokenManager: QqbotTokenManager;
  private readonly intents: number;
  private readonly shard: readonly [number, number];
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly backoffFactor: number;
  private readonly jitterRatio: number;
  private readonly stableConnectionMs: number;
  private readonly authHintThreshold: number;
  private readonly stopTimeoutMs: number;
  private readonly maxMissedHeartbeatAcks: number;
  private readonly maxWsFrameBytes: number;
  private readonly callbackErrorPolicy: QqbotCallbackErrorPolicy;
  private readonly maxConsecutiveCallbackFailures: number;
  private readonly allowLoopbackForTests: boolean;
  private readonly clock: SimClock;
  private readonly random: () => number;
  private readonly webSocketFactory: QqbotWebSocketFactory;
  private readonly info: (line: string) => void;
  private readonly errorOut: (line: string) => void;
  private readonly onConnected: ((attempt: number) => void) | undefined;
  private readonly onRawFrame: ((rawData: unknown, receivedAt: number) => void) | undefined;
  private readonly onDispatch: ((event: QqbotDispatchEvent) => void) | undefined;
  private readonly onReady: ((ready: QqbotReadyPayload) => void) | undefined;
  private readonly onResumed: ((attempt: number) => void) | undefined;
  private readonly onHeartbeatSent: ((seq: number | null) => void) | undefined;
  private readonly onHeartbeatAck: (() => void) | undefined;
  private readonly onOp7: (() => void) | undefined;
  private readonly onOp9: (() => void) | undefined;
  private readonly onClose: ((record: QqbotCloseRecord) => void) | undefined;
  private readonly onReconnectScheduled: ((delayMs: number, attempt: number) => void) | undefined;
  private readonly onFatalError: ((error: Error) => void) | undefined;

  private started = false;
  private stopping = false;
  private fatalError: Error | null = null;
  private stopPromise: Promise<void> | null = null;
  private runLoopPromise: Promise<void> | null = null;
  private runAbortController: AbortController = new AbortController();
  private backoffAbortController: AbortController | null = null;
  private activeSocket: QqbotWebSocketLike | null = null;
  private resolveActiveClose: (() => void) | null = null;

  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private connectionCount = 0;
  private reconnectCount = 0;
  private consecutiveFailures = 0;
  private consecutiveCallbackFailures = 0;
  private authHintPrinted = false;
  private forceTokenRefreshOnNextConnect = false;
  private nextReconnectMinDelayMs = 0;
  private lastHeartbeatAckAt: number | null = null;
  private lastHeartbeatSentAt: number | null = null;
  private firstUnackedHeartbeatAt: number | null = null;
  private unackedHeartbeatCount = 0;
  private heartbeatStartedAt: number | null = null;
  private activeHeartbeatIntervalMs = DEFAULT_FALLBACK_HEARTBEAT_INTERVAL_MS;

  constructor(options: QqbotGatewayClientOptions) {
    this.httpClient = options.httpClient;
    this.tokenManager = options.tokenManager;
    this.intents = options.intents ?? QQBOT_INTENT_GROUP_AND_C2C_EVENT;
    this.shard = options.shard ?? [...DEFAULT_QQBOT_SHARD];
    this.initialReconnectDelayMs = clampTimerDelayMs(
      options.initialReconnectDelayMs ?? DEFAULT_CAPTURE_INITIAL_RECONNECT_MS,
      1,
    );
    this.maxReconnectDelayMs = clampTimerDelayMs(
      Math.max(
        this.initialReconnectDelayMs,
        options.maxReconnectDelayMs ?? DEFAULT_CAPTURE_MAX_RECONNECT_MS,
      ),
      this.initialReconnectDelayMs,
    );
    this.backoffFactor = Math.max(1, options.backoffFactor ?? DEFAULT_CAPTURE_BACKOFF_FACTOR);
    this.jitterRatio = Math.max(
      0,
      Math.min(1, options.jitterRatio ?? DEFAULT_CAPTURE_JITTER_RATIO),
    );
    this.stableConnectionMs = Math.max(
      0,
      options.stableConnectionMs ?? DEFAULT_CAPTURE_STABLE_CONNECTION_MS,
    );
    this.authHintThreshold = Math.max(
      1,
      options.authHintThreshold ?? DEFAULT_CAPTURE_AUTH_HINT_THRESHOLD,
    );
    this.stopTimeoutMs = clampTimerDelayMs(
      options.stopTimeoutMs ?? DEFAULT_CAPTURE_STOP_TIMEOUT_MS,
      1,
    );
    this.maxMissedHeartbeatAcks = Math.max(
      1,
      Math.floor(options.maxMissedHeartbeatAcks ?? DEFAULT_QQBOT_MAX_MISSED_HEARTBEAT_ACKS),
    );
    this.maxWsFrameBytes = Math.max(
      1024,
      Math.floor(options.maxWsFrameBytes ?? DEFAULT_QQBOT_MAX_WS_FRAME_BYTES),
    );
    this.callbackErrorPolicy = options.callbackErrorPolicy ?? 'continue';
    this.maxConsecutiveCallbackFailures = Math.max(
      1,
      Math.floor(options.maxConsecutiveCallbackFailures ?? DEFAULT_QQBOT_MAX_CALLBACK_FAILURES),
    );
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.clock = options.clock ?? new SystemClock();
    this.random = options.random ?? Math.random;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.info = options.info ?? (() => undefined);
    this.errorOut = options.errorOut ?? (() => undefined);
    this.onConnected = options.onConnected;
    this.onRawFrame = options.onRawFrame;
    this.onDispatch = options.onDispatch;
    this.onReady = options.onReady;
    this.onResumed = options.onResumed;
    this.onHeartbeatSent = options.onHeartbeatSent;
    this.onHeartbeatAck = options.onHeartbeatAck;
    this.onOp7 = options.onOp7;
    this.onOp9 = options.onOp9;
    this.onClose = options.onClose;
    this.onReconnectScheduled = options.onReconnectScheduled;
    this.onFatalError = options.onFatalError;
  }

  private safeInfo(line: string): void {
    this.info(scrubSecrets(line, this.tokenManager.getSecrets()));
  }

  private safeError(line: string): void {
    this.errorOut(scrubSecrets(line, this.tokenManager.getSecrets()));
  }

  private invokeSafeCallback(name: string, fn: (() => void) | undefined): boolean {
    if (fn === undefined) {
      return true;
    }
    try {
      fn();
      return true;
    } catch (error: unknown) {
      const scrubbed = scrubErrorChain(error, this.tokenManager.getSecrets());
      this.safeError(`[qqbot] 回调 ${name} 执行异常: ${scrubbed.message}`);
      return false;
    }
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.runLoopPromise = this.runConnectionLoop();
  }

  async waitForCompletion(): Promise<void> {
    if (this.runLoopPromise !== null) {
      await this.runLoopPromise;
    }
    if (this.fatalError !== null) {
      throw this.fatalError;
    }
  }

  getConnectionCount(): number {
    return this.connectionCount;
  }

  getReconnectCount(): number {
    return this.reconnectCount;
  }

  getLastSeq(): number | null {
    return this.lastSeq;
  }

  getLastHeartbeatAckAt(): number | null {
    return this.lastHeartbeatAckAt;
  }

  getLastHeartbeatSentAt(): number | null {
    return this.lastHeartbeatSentAt;
  }

  getMissedHeartbeatAcks(): number {
    return this.unackedHeartbeatCount;
  }

  getFatalError(): Error | null {
    return this.fatalError;
  }

  private isHeartbeatHealthy(nowMs: number): boolean {
    if (this.heartbeatStartedAt === null) {
      return true;
    }
    if (
      this.firstUnackedHeartbeatAt !== null &&
      nowMs - this.firstUnackedHeartbeatAt >=
        this.maxMissedHeartbeatAcks * this.activeHeartbeatIntervalMs
    ) {
      return false;
    }
    return true;
  }

  isConnected(): boolean {
    return (
      !this.stopping &&
      this.activeSocket !== null &&
      this.activeSocket.readyState === WS_READY_STATE_OPEN &&
      this.sessionId !== null &&
      this.isHeartbeatHealthy(this.clock.now())
    );
  }

  requestReconnectIfUnhealthy(): boolean {
    if (this.stopping || !this.started) {
      return false;
    }
    if (this.isConnected()) {
      return true;
    }
    const ws = this.activeSocket;
    if (
      ws !== null &&
      (ws.readyState === WS_READY_STATE_CONNECTING || ws.readyState === WS_READY_STATE_OPEN)
    ) {
      try {
        ws.close(1000, 'health check reconnect');
      } catch {
        this.resolveActiveClose?.();
      }
      if ((ws.readyState as number) === 3) {
        this.resolveActiveClose?.();
      }
    }
    return false;
  }

  notifyFatalError(error: Error): void {
    const scrubbed = scrubErrorChain(error, this.tokenManager.getSecrets());
    if (this.fatalError === null) {
      this.fatalError = error;
    }
    this.invokeSafeCallback('onFatalError', () => this.onFatalError?.(scrubbed));
    void this.stop();
  }

  stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopping = true;
    this.runAbortController.abort();
    this.backoffAbortController?.abort();
    this.tokenManager.stop();

    this.stopPromise = (async () => {
      const ws = this.activeSocket;
      if (
        ws !== null &&
        (ws.readyState === WS_READY_STATE_CONNECTING || ws.readyState === WS_READY_STATE_OPEN)
      ) {
        try {
          ws.close(1000, 'probe stopped');
        } catch {
          // Ignore close errors if socket already transitioned.
        }
      }

      if (this.runLoopPromise !== null) {
        const timerCtrl = new AbortController();
        const timeoutPromise = this.clock
          .sleep(clampTimerDelayMs(this.stopTimeoutMs, 1), timerCtrl.signal)
          .catch(() => undefined);
        await Promise.race([this.runLoopPromise, timeoutPromise]);
        timerCtrl.abort();
      }

      this.resolveActiveClose?.();
    })();

    return this.stopPromise;
  }

  /**
   * Discovers gateway WSS URL via GET /gateway and validates Tencent domain allowlist.
   * Retries once with a fresh token if the cached token expired in flight (HTTP 401 / 11243).
   * Source: https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/url_get.html (read 2026-12-06)
   */
  private async fetchGatewayWsUrl(
    accessToken: string,
    allowTokenRetry = true,
  ): Promise<{ gatewayUrl: string; accessToken: string }> {
    let data: unknown;
    try {
      data = await this.httpClient.requestJson('GET', QQBOT_GATEWAY_PATH, {
        accessToken,
        headers: {
          'Content-Type': 'application/json',
        },
        signal: this.runAbortController.signal,
      });
    } catch (error: unknown) {
      if (
        allowTokenRetry &&
        error instanceof QqbotHttpError &&
        (error.status === 401 ||
          (error.code !== undefined && EXPIRED_TOKEN_ERR_CODES.has(error.code)))
      ) {
        this.tokenManager.invalidate(accessToken);
        const refreshedToken = await this.tokenManager.getValidToken(true);
        return await this.fetchGatewayWsUrl(refreshedToken, false);
      }
      throw error;
    }

    if (!isPlainObject(data)) {
      throw new Error('GET /gateway 返回格式无效');
    }

    const errCode = data['err_code'] ?? data['code'];
    if (typeof errCode === 'number' && errCode !== 0) {
      if (allowTokenRetry && EXPIRED_TOKEN_ERR_CODES.has(errCode)) {
        this.tokenManager.invalidate(accessToken);
        const refreshedToken = await this.tokenManager.getValidToken(true);
        return await this.fetchGatewayWsUrl(refreshedToken, false);
      }
      throw new Error(`GET /gateway 返回错误码 err_code=${errCode}`);
    }

    const rawUrl = data['url'];
    if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
      throw new Error('GET /gateway 未返回有效的 url');
    }

    const validated = validateQqbotGatewayWsUrl(rawUrl.trim(), {
      allowLoopbackForTests: this.allowLoopbackForTests,
    });
    return {
      gatewayUrl: validated.toString(),
      accessToken,
    };
  }

  private async runConnectionLoop(): Promise<void> {
    while (!this.stopping && this.fatalError === null) {
      let prepared: { gatewayUrl: string; accessToken: string } | null = null;
      try {
        const forceRefresh = this.forceTokenRefreshOnNextConnect;
        this.forceTokenRefreshOnNextConnect = false;
        const initialToken = await this.tokenManager.getValidToken(forceRefresh);
        prepared = await this.fetchGatewayWsUrl(initialToken);
      } catch (error: unknown) {
        if (isAbortError(error) || this.stopping) {
          break;
        }
        if (
          error instanceof QqbotFatalSecurityError ||
          error instanceof QqbotFatalCredentialError ||
          error instanceof QqbotFatalGatewayError
        ) {
          this.fatalError = error;
          const scrubbed = scrubErrorChain(error, this.tokenManager.getSecrets());
          this.safeError(`[qqbot] ${scrubbed.message}`);
          this.invokeSafeCallback('onFatalError', () => this.onFatalError?.(scrubbed));
          break;
        }
        const scrubbed = scrubErrorChain(error, this.tokenManager.getSecrets());
        this.safeError(`[qqbot] 准备连接失败: ${scrubbed.message}`);
      }

      if (this.stopping || this.fatalError !== null) {
        break;
      }

      if (prepared !== null) {
        this.connectionCount += 1;
        await this.runSingleConnection(
          this.connectionCount,
          prepared.gatewayUrl,
          prepared.accessToken,
        );
      }

      if (this.stopping || this.fatalError !== null) {
        break;
      }

      const rawDelayMs = computeReconnectDelayMs({
        initialDelayMs: this.initialReconnectDelayMs,
        maxDelayMs: this.maxReconnectDelayMs,
        backoffFactor: this.backoffFactor,
        jitterRatio: this.jitterRatio,
        consecutiveFailures: this.consecutiveFailures,
        random: this.random,
      });
      const minFloor = this.nextReconnectMinDelayMs;
      this.nextReconnectMinDelayMs = 0;
      const delayMs = clampTimerDelayMs(Math.max(rawDelayMs, minFloor), 1);

      this.consecutiveFailures += 1;
      this.reconnectCount += 1;
      this.invokeSafeCallback('onReconnectScheduled', () =>
        this.onReconnectScheduled?.(delayMs, this.reconnectCount),
      );
      this.safeInfo(
        `[qqbot] 连接已断开，将在 ${delayMs}ms 后进行第 ${this.reconnectCount} 次重连...`,
      );

      if (this.consecutiveFailures >= this.authHintThreshold && !this.authHintPrinted) {
        this.authHintPrinted = true;
        this.safeError(
          `[qqbot] 连续 ${this.consecutiveFailures} 次重连均未完成鉴权或稳定连接，请检查网络、AppID/AppSecret 与订阅权限 (intents=${this.intents})`,
        );
      }

      const controller = new AbortController();
      this.backoffAbortController = controller;
      try {
        await this.clock.sleep(delayMs, controller.signal);
      } catch (error: unknown) {
        if (isAbortError(error) || this.stopping) {
          break;
        }
        throw error;
      } finally {
        if (this.backoffAbortController === controller) {
          this.backoffAbortController = null;
        }
      }
    }
  }

  private sendWsControlPayload(
    ws: QqbotWebSocketLike,
    payload:
      | { readonly op: typeof QQBOT_OP_HEARTBEAT; readonly d: number | null }
      | {
          readonly op: typeof QQBOT_OP_IDENTIFY;
          readonly d: {
            readonly token: string;
            readonly intents: number;
            readonly shard: readonly [number, number];
            readonly properties: {
              readonly $os: string;
              readonly $browser: string;
              readonly $device: string;
            };
          };
        }
      | {
          readonly op: typeof QQBOT_OP_RESUME;
          readonly d: {
            readonly token: string;
            readonly session_id: string;
            readonly seq: number;
          };
        },
  ): void {
    if (!ALLOWED_QQBOT_WS_SEND_OPCODES.has(payload.op)) {
      throw new QqbotFatalSecurityError(`禁止发送未授权的 WS op=${payload.op}`);
    }
    if (ws.readyState !== WS_READY_STATE_OPEN) {
      return;
    }
    ws.send(JSON.stringify(payload));
  }

  private startHeartbeatLoop(
    ws: QqbotWebSocketLike,
    intervalMs: number,
    signal: AbortSignal,
    onAckTimeout: () => void,
  ): void {
    const safeInterval = clampTimerDelayMs(intervalMs, 100);
    this.activeHeartbeatIntervalMs = safeInterval;
    this.heartbeatStartedAt = this.clock.now();
    this.unackedHeartbeatCount = 0;
    this.firstUnackedHeartbeatAt = null;

    void (async () => {
      while (!signal.aborted && !this.stopping && ws.readyState === WS_READY_STATE_OPEN) {
        try {
          await this.clock.sleep(safeInterval, signal);
        } catch (error: unknown) {
          if (isAbortError(error) || signal.aborted || this.stopping) {
            return;
          }
          throw error;
        }
        if (signal.aborted || this.stopping || ws.readyState !== WS_READY_STATE_OPEN) {
          return;
        }

        if (this.unackedHeartbeatCount >= this.maxMissedHeartbeatAcks) {
          this.safeError(
            `[qqbot] 连续 ${this.unackedHeartbeatCount} 个心跳周期未收到 ACK (op 11)，主动关闭连接以 Resume 重连`,
          );
          onAckTimeout();
          return;
        }

        const seqToSend = this.lastSeq;
        this.sendWsControlPayload(ws, {
          op: QQBOT_OP_HEARTBEAT,
          d: seqToSend,
        });
        const now = this.clock.now();
        this.lastHeartbeatSentAt = now;
        this.unackedHeartbeatCount += 1;
        if (this.firstUnackedHeartbeatAt === null) {
          this.firstUnackedHeartbeatAt = now;
        }
        this.invokeSafeCallback('onHeartbeatSent', () => this.onHeartbeatSent?.(seqToSend));
      }
    })();
  }

  private getWsFrameByteLength(data: unknown): number | null {
    if (typeof data === 'string') {
      return Buffer.byteLength(data, 'utf8');
    }
    if (data instanceof ArrayBuffer) {
      return data.byteLength;
    }
    if (ArrayBuffer.isView(data)) {
      return data.byteLength;
    }
    return null;
  }

  private runSingleConnection(
    attempt: number,
    gatewayUrl: string,
    accessToken: string,
  ): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let openedAt: number | null = null;
      let authenticatedOnThisConn = false;
      let invalidSessionOnThisConn = false;
      let rateLimited4008OnThisConn = false;
      let callbackFailureDisconnectOnThisConn = false;
      let heartbeatIntervalMs = DEFAULT_FALLBACK_HEARTBEAT_INTERVAL_MS;
      let heartbeatAbortController: AbortController | null = null;
      let closeGraceAbortController: AbortController | null = null;
      let heartbeatStarted = false;
      let ws: QqbotWebSocketLike;

      const stopHeartbeat = (): void => {
        heartbeatAbortController?.abort();
        heartbeatAbortController = null;
        this.heartbeatStartedAt = null;
        this.unackedHeartbeatCount = 0;
        this.firstUnackedHeartbeatAt = null;
      };

      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        closeGraceAbortController?.abort();
        closeGraceAbortController = null;
        stopHeartbeat();
        if (this.activeSocket === ws) {
          this.activeSocket = null;
        }
        if (this.resolveActiveClose === finish) {
          this.resolveActiveClose = null;
        }
        resolve();
      };

      const closeWithGrace = (code: number, reason: string): void => {
        stopHeartbeat();
        if (ws.readyState === WS_READY_STATE_CONNECTING || ws.readyState === WS_READY_STATE_OPEN) {
          try {
            ws.close(code, reason);
          } catch {
            finish();
            return;
          }
          if ((ws.readyState as number) === 3) {
            finish();
            return;
          }
          closeGraceAbortController?.abort();
          const ctrl = new AbortController();
          closeGraceAbortController = ctrl;
          const graceMs = clampTimerDelayMs(Math.min(this.stopTimeoutMs, 5_000), 100);
          void this.clock
            .sleep(graceMs, ctrl.signal)
            .then(() => {
              if (!settled) {
                finish();
              }
            })
            .catch(() => undefined);
        } else {
          finish();
        }
      };

      const ensureHeartbeatStarted = (): void => {
        if (heartbeatStarted || this.stopping) {
          return;
        }
        heartbeatStarted = true;
        heartbeatAbortController = new AbortController();
        this.startHeartbeatLoop(ws, heartbeatIntervalMs, heartbeatAbortController.signal, () => {
          closeWithGrace(1000, 'heartbeat ack timeout');
        });
      };

      const handleCallbackFailure = (): boolean => {
        this.consecutiveCallbackFailures += 1;
        const threshold =
          this.callbackErrorPolicy === 'reconnect' ? 1 : this.maxConsecutiveCallbackFailures;
        if (this.consecutiveCallbackFailures >= threshold) {
          callbackFailureDisconnectOnThisConn = true;
          this.safeError(
            `[qqbot] 回调连续失败 ${this.consecutiveCallbackFailures} 次达到阈值 (${threshold})，主动断开连接并退避重连`,
          );
          this.consecutiveCallbackFailures = 0;
          closeWithGrace(1000, 'callback failure reconnect');
          return true;
        }
        return false;
      };

      const displayGateway = sanitizeUrlForDisplay(gatewayUrl);
      try {
        ws = this.webSocketFactory(gatewayUrl);
      } catch (error: unknown) {
        const scrubbed = scrubErrorChain(error, this.tokenManager.getSecrets());
        this.safeError(`[qqbot] 创建 WebSocket 失败 (${displayGateway}): ${scrubbed.message}`);
        resolve();
        return;
      }

      ws.binaryType = 'arraybuffer';
      this.activeSocket = ws;
      this.resolveActiveClose = finish;

      ws.addEventListener('open', () => {
        openedAt = this.clock.now();
        this.safeInfo(`[qqbot] 已连接到 ${displayGateway}`);
        this.invokeSafeCallback('onConnected', () => this.onConnected?.(attempt));
      });

      ws.addEventListener('message', (event) => {
        if (this.stopping || settled) {
          return;
        }
        const frameBytes = this.getWsFrameByteLength(event.data);
        if (frameBytes !== null && frameBytes > this.maxWsFrameBytes) {
          this.safeError(
            `[qqbot] 警告: 收到超长 WS 帧 (${frameBytes} > ${this.maxWsFrameBytes} 字节)，已丢弃`,
          );
          return;
        }

        const receivedAt = this.clock.now();
        const rawOk = this.invokeSafeCallback('onRawFrame', () =>
          this.onRawFrame?.(event.data, receivedAt),
        );
        if (!rawOk && handleCallbackFailure()) {
          return;
        }

        if (typeof event.data !== 'string') {
          return;
        }

        let payload: unknown;
        try {
          payload = JSON.parse(event.data);
        } catch {
          return;
        }
        if (!isPlainObject(payload)) {
          return;
        }

        const op = payload['op'];
        if (typeof op !== 'number' || !Number.isInteger(op)) {
          return;
        }
        const seq = payload['s'];
        const eventType = payload['t'];
        const body = payload['d'];
        const id = typeof payload['id'] === 'string' ? payload['id'] : undefined;

        if (op === QQBOT_OP_HELLO) {
          if (
            isPlainObject(body) &&
            typeof body['heartbeat_interval'] === 'number' &&
            Number.isFinite(body['heartbeat_interval']) &&
            body['heartbeat_interval'] > 0
          ) {
            heartbeatIntervalMs = clampTimerDelayMs(body['heartbeat_interval'], 100);
          }

          if (this.sessionId !== null) {
            this.sendWsControlPayload(ws, {
              op: QQBOT_OP_RESUME,
              d: {
                token: `QQBot ${accessToken}`,
                session_id: this.sessionId,
                seq: this.lastSeq ?? 0,
              },
            });
          } else {
            this.sendWsControlPayload(ws, {
              op: QQBOT_OP_IDENTIFY,
              d: {
                token: `QQBot ${accessToken}`,
                intents: this.intents,
                shard: [this.shard[0], this.shard[1]],
                properties: {
                  $os: DEFAULT_PROBE_PLATFORM_OS,
                  $browser: APP_SLUG,
                  $device: APP_SLUG,
                },
              },
            });
          }
          return;
        }

        if (op === QQBOT_OP_DISPATCH) {
          if (typeof eventType !== 'string' || eventType.trim().length === 0) {
            return;
          }

          let validNextSeq: number | null = null;
          if (seq !== undefined && seq !== null) {
            if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
              const seqLabel =
                typeof seq === 'number' || typeof seq === 'string' || typeof seq === 'boolean'
                  ? String(seq)
                  : typeof seq;
              this.safeError(
                `[qqbot] 警告: 收到非法网关序号 s=${seqLabel} (event=${eventType})，不推进 lastSeq`,
              );
            } else if (this.lastSeq !== null && seq <= this.lastSeq) {
              this.safeError(
                `[qqbot] 警告: 收到乱序或倒退网关序号 s=${seq} <= lastSeq=${this.lastSeq} (event=${eventType})，不推进 lastSeq`,
              );
            } else {
              validNextSeq = seq;
            }
          }

          let readyPayload: QqbotReadyPayload | undefined;
          let resumedAttempt: number | undefined;

          if (eventType === 'READY') {
            let userId: string | undefined;
            let username: string | undefined;
            if (isPlainObject(body)) {
              if (typeof body['session_id'] === 'string') {
                const sid = body['session_id'].trim();
                if (sid.length > 0) {
                  this.sessionId = sid;
                }
              }
              if (isPlainObject(body['user'])) {
                if (typeof body['user']['id'] === 'string') {
                  userId = body['user']['id'];
                }
                if (typeof body['user']['username'] === 'string') {
                  username = body['user']['username'];
                }
              }
            }
            authenticatedOnThisConn = true;
            this.consecutiveFailures = 0;
            this.authHintPrinted = false;
            ensureHeartbeatStarted();
            if (this.sessionId !== null) {
              readyPayload = {
                sessionId: this.sessionId,
                ...(userId !== undefined ? { userId } : {}),
                ...(username !== undefined ? { username } : {}),
                raw: body,
                attempt,
              };
            }
          } else if (eventType === 'RESUMED') {
            authenticatedOnThisConn = true;
            this.consecutiveFailures = 0;
            this.authHintPrinted = false;
            ensureHeartbeatStarted();
            resumedAttempt = attempt;
          }

          const eventSeq =
            typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : null;
          const dispatchOk = this.invokeSafeCallback('onDispatch', () =>
            this.onDispatch?.({
              op: QQBOT_OP_DISPATCH,
              t: eventType,
              d: body,
              s: eventSeq,
              ...(id !== undefined ? { id } : {}),
              receivedAt,
            }),
          );
          if (!dispatchOk && handleCallbackFailure()) {
            return;
          }

          let lifecycleOk = true;
          if (readyPayload !== undefined) {
            const payloadCopy = readyPayload;
            lifecycleOk = this.invokeSafeCallback('onReady', () => this.onReady?.(payloadCopy));
          } else if (resumedAttempt !== undefined) {
            const attemptCopy = resumedAttempt;
            lifecycleOk = this.invokeSafeCallback('onResumed', () => this.onResumed?.(attemptCopy));
          }
          if (!lifecycleOk && handleCallbackFailure()) {
            return;
          }

          if (rawOk && dispatchOk && lifecycleOk) {
            this.consecutiveCallbackFailures = 0;
            if (validNextSeq !== null && (this.lastSeq === null || validNextSeq > this.lastSeq)) {
              this.lastSeq = validNextSeq;
            }
          }
          return;
        }

        if (op === QQBOT_OP_HEARTBEAT) {
          const seqToSend = this.lastSeq;
          this.sendWsControlPayload(ws, {
            op: QQBOT_OP_HEARTBEAT,
            d: seqToSend,
          });
          this.invokeSafeCallback('onHeartbeatSent', () => this.onHeartbeatSent?.(seqToSend));
          return;
        }

        if (op === QQBOT_OP_HEARTBEAT_ACK) {
          this.lastHeartbeatAckAt = receivedAt;
          this.unackedHeartbeatCount = 0;
          this.firstUnackedHeartbeatAt = null;
          this.invokeSafeCallback('onHeartbeatAck', () => this.onHeartbeatAck?.());
          return;
        }

        if (op === QQBOT_OP_RECONNECT) {
          this.invokeSafeCallback('onOp7', () => this.onOp7?.());
          this.safeInfo('[qqbot] 收到 op 7 Reconnect，准备关闭连接并走 Resume 重连');
          closeWithGrace(1000, 'op7 reconnect');
          return;
        }

        if (op === QQBOT_OP_INVALID_SESSION) {
          invalidSessionOnThisConn = true;
          this.sessionId = null;
          this.lastSeq = null;
          this.tokenManager.invalidate(accessToken);
          this.forceTokenRefreshOnNextConnect = true;
          this.invokeSafeCallback('onOp9', () => this.onOp9?.());
          this.safeError('[qqbot] 收到 op 9 Invalid Session，将刷新令牌并重新 Identify');
          closeWithGrace(1000, 'op9 invalid session');
        }
      });

      ws.addEventListener('error', (event) => {
        if (!this.stopping) {
          this.safeError(
            `[qqbot] WebSocket 错误: ${formatWsErrorEvent(event, this.tokenManager.getSecrets())}`,
          );
        }
      });

      ws.addEventListener('close', (event) => {
        const nowMs = this.clock.now();
        const reason = scrubSecrets(event.reason ?? '', this.tokenManager.getSecrets());
        const record: QqbotCloseRecord = {
          code: event.code,
          reason,
          wasClean: event.wasClean,
          timestamp: nowMs,
        };
        this.invokeSafeCallback('onClose', () => this.onClose?.(record));

        const disposition = classifyQqbotCloseCode(event.code);
        if (disposition.action === 'fatal' && !this.stopping) {
          const fatal = new QqbotFatalGatewayError(
            `网关连接被拒绝或已终止 (code=${event.code}): ${disposition.summary}${reason ? ` [${reason}]` : ''}`,
            { closeCode: event.code },
          );
          this.fatalError = fatal;
          this.safeError(`[qqbot] ${fatal.message}`);
          this.invokeSafeCallback('onFatalError', () => this.onFatalError?.(fatal));
          finish();
          return;
        }

        if (disposition.action === 'identify') {
          this.sessionId = null;
          this.lastSeq = null;
        }

        if (event.code === 4008) {
          rateLimited4008OnThisConn = true;
          this.consecutiveFailures = Math.max(this.consecutiveFailures, 2);
          this.nextReconnectMinDelayMs = Math.min(
            this.maxReconnectDelayMs,
            this.initialReconnectDelayMs * 4,
          );
          this.safeError(
            `[qqbot] 收到网关 4008 频控关闭码（发送 payload 过快），将按加大退避 (>=${this.nextReconnectMinDelayMs}ms) 后 Resume 重连${reason ? ` [${reason}]` : ''}`,
          );
        }

        if (
          !invalidSessionOnThisConn &&
          !rateLimited4008OnThisConn &&
          !callbackFailureDisconnectOnThisConn &&
          openedAt !== null &&
          (authenticatedOnThisConn || nowMs - openedAt >= this.stableConnectionMs)
        ) {
          this.consecutiveFailures = 0;
          this.authHintPrinted = false;
        }

        if (!this.stopping) {
          this.safeInfo(
            `[qqbot] 连接关闭 (code=${event.code}, wasClean=${event.wasClean}${reason ? `, reason=${reason}` : ''})`,
          );
        }
        finish();
      });

      if (this.stopping) {
        try {
          ws.close(1000, 'probe stopped');
        } catch {
          finish();
        }
      }
    });
  }
}
