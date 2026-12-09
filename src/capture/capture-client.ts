import path from 'node:path';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { scrubSecrets } from '../config/redact.js';
import {
  DEFAULT_CAPTURE_AUTH_HINT_THRESHOLD,
  DEFAULT_CAPTURE_BACKOFF_FACTOR,
  DEFAULT_CAPTURE_INITIAL_RECONNECT_MS,
  DEFAULT_CAPTURE_JITTER_RATIO,
  DEFAULT_CAPTURE_MAX_FILE_BYTES,
  DEFAULT_CAPTURE_MAX_FRAME_BYTES,
  DEFAULT_CAPTURE_MAX_RECONNECT_MS,
  DEFAULT_CAPTURE_MAX_TOTAL_BYTES,
  DEFAULT_CAPTURE_STABLE_CONNECTION_MS,
  DEFAULT_CAPTURE_STOP_TIMEOUT_MS,
  JsonlCaptureWriter,
  computeReconnectDelayMs,
  type CaptureBinaryFrameRecord,
  type CaptureFileWriter,
  type CaptureFileWriterFactory,
  type CaptureFrameRecord,
  type CaptureTextFrameRecord,
} from './jsonl-writer.js';

export {
  DEFAULT_CAPTURE_AUTH_HINT_THRESHOLD,
  DEFAULT_CAPTURE_BACKOFF_FACTOR,
  DEFAULT_CAPTURE_INITIAL_RECONNECT_MS,
  DEFAULT_CAPTURE_JITTER_RATIO,
  DEFAULT_CAPTURE_MAX_FILE_BYTES,
  DEFAULT_CAPTURE_MAX_FRAME_BYTES,
  DEFAULT_CAPTURE_MAX_RECONNECT_MS,
  DEFAULT_CAPTURE_MAX_TOTAL_BYTES,
  DEFAULT_CAPTURE_STABLE_CONNECTION_MS,
  DEFAULT_CAPTURE_STOP_TIMEOUT_MS,
  type CaptureBinaryFrameRecord,
  type CaptureFileWriter,
  type CaptureFileWriterFactory,
  type CaptureFrameRecord,
  type CaptureTextFrameRecord,
};

export type CaptureTokenMode = 'header' | 'query' | 'both';

export interface CaptureSummary {
  readonly outDir: string;
  readonly files: readonly string[];
  readonly totalFrames: number;
  readonly totalBytes: number;
  readonly reconnectCount: number;
  readonly limitReached: boolean;
  readonly fatalError?: string;
}

export interface CaptureWebSocketLike {
  binaryType: 'blob' | 'arraybuffer';
  readonly readyState: number;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(
    type: 'close',
    listener: (event: { code: number; reason: string; wasClean: boolean }) => void,
  ): void;
  close(code?: number, reason?: string): void;
}

export type CaptureWebSocketFactory = (
  url: string,
  options?: { headers?: Record<string, string> },
) => CaptureWebSocketLike;

export interface WsCaptureClientOptions {
  readonly wsUrl: string;
  readonly outDir: string;
  readonly token?: string;
  readonly tokenMode?: CaptureTokenMode;
  readonly tokenQueryParam?: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFrameBytes?: number;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly backoffFactor?: number;
  readonly jitterRatio?: number;
  readonly stableConnectionMs?: number;
  readonly authHintThreshold?: number;
  readonly stopTimeoutMs?: number;
  readonly clock?: SimClock;
  readonly random?: () => number;
  readonly webSocketFactory?: CaptureWebSocketFactory;
  readonly fileWriterFactory?: CaptureFileWriterFactory;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onConnected?: (attempt: number) => void;
  readonly onFrameRecorded?: (record: CaptureFrameRecord, filePath: string) => void;
  readonly onReconnectScheduled?: (delayMs: number, attempt: number) => void;
}

const WS_READY_STATE_CONNECTING = 0;
const WS_READY_STATE_OPEN = 1;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function sanitizeWsDisplayUrl(rawUrl: string): string {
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

function collectWsUrlSecrets(rawUrl: string, token?: string): string[] {
  const secrets: string[] = [];
  if (token !== undefined && token.length > 0) {
    secrets.push(token, encodeURIComponent(token));
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username.length > 0) {
      secrets.push(parsed.username);
    }
    if (parsed.password.length > 0) {
      secrets.push(parsed.password);
    }
    if (parsed.search.length > 0) {
      secrets.push(parsed.search);
    }
    for (const value of parsed.searchParams.values()) {
      if (value.length > 0) {
        secrets.push(value, encodeURIComponent(value));
      }
    }
  } catch {
    const queryIdx = rawUrl.indexOf('?');
    if (queryIdx !== -1) {
      secrets.push(rawUrl.slice(queryIdx));
    }
  }
  return secrets;
}

export function validateWsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`无效的 WebSocket URL: ${sanitizeWsDisplayUrl(rawUrl)}`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`WebSocket URL 必须使用 ws:// 或 wss:// 协议，收到: ${parsed.protocol}`);
  }
  return parsed;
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

function isValidEventFrame(
  decoded:
    | { readonly frameType: 'text'; readonly raw: string }
    | { readonly frameType: 'binary'; readonly bytes: Buffer },
): boolean {
  if (decoded.frameType === 'binary') {
    return decoded.bytes.byteLength > 0;
  }
  const trimmed = decoded.raw.trim();
  if (trimmed.length === 0) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const rec = parsed as Record<string, unknown>;
    if (rec['status'] === 'failed') {
      return false;
    }
    if (
      typeof rec['retcode'] === 'number' &&
      rec['retcode'] !== 0 &&
      rec['post_type'] === undefined
    ) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

function defaultWebSocketFactory(
  url: string,
  options?: { headers?: Record<string, string> },
): CaptureWebSocketLike {
  const init = options?.headers !== undefined ? { headers: options.headers } : undefined;
  return init !== undefined ? new WebSocket(url, init) : new WebSocket(url);
}

/**
 * Strictly read-only OneBot 11 forward WebSocket event capture client.
 *
 * By construction this client contains NO frame-sending path (`ws.send` is never called);
 * it only opens the WebSocket, listens for inbound frames, persists them verbatim to
 * size-rotated JSONL files with short-write verification and session/frame size limits,
 * reconnects with exponential backoff on unstable/rejected connections, and exits cleanly.
 */
export class WsCaptureClient {
  public readonly displayUrl: string;
  public readonly outDir: string;

  private readonly connectUrl: string;
  private readonly connectHeaders: Record<string, string> | undefined;
  private readonly secrets: readonly string[];
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly backoffFactor: number;
  private readonly jitterRatio: number;
  private readonly stableConnectionMs: number;
  private readonly authHintThreshold: number;
  private readonly stopTimeoutMs: number;
  private readonly clock: SimClock;
  private readonly random: () => number;
  private readonly webSocketFactory: CaptureWebSocketFactory;
  private readonly info: (line: string) => void;
  private readonly errorOut: (line: string) => void;
  private readonly onConnected: ((attempt: number) => void) | undefined;
  private readonly onReconnectScheduled: ((delayMs: number, attempt: number) => void) | undefined;
  private readonly writer: JsonlCaptureWriter;

  private started = false;
  private stopping = false;
  private writeClosed = false;
  private stopPromise: Promise<CaptureSummary> | null = null;
  private runLoopPromise: Promise<void> | null = null;
  private backoffAbortController: AbortController | null = null;
  private activeSocket: CaptureWebSocketLike | null = null;
  private resolveActiveClose: (() => void) | null = null;

  private reconnectCount = 0;
  private consecutiveFailures = 0;
  private authHintPrinted = false;

  constructor(options: WsCaptureClientOptions) {
    const parsedUrl = validateWsUrl(options.wsUrl);
    const token = options.token;
    const tokenMode: CaptureTokenMode = options.tokenMode ?? 'header';
    const tokenQueryParam = options.tokenQueryParam?.trim() || 'access_token';

    if (
      token !== undefined &&
      token.length > 0 &&
      (tokenMode === 'query' || tokenMode === 'both')
    ) {
      parsedUrl.searchParams.set(tokenQueryParam, token);
    }

    this.connectUrl = parsedUrl.toString();
    this.displayUrl = sanitizeWsDisplayUrl(options.wsUrl);
    this.secrets = collectWsUrlSecrets(options.wsUrl, token);
    this.connectHeaders =
      token !== undefined && token.length > 0 && (tokenMode === 'header' || tokenMode === 'both')
        ? { Authorization: `Bearer ${token}` }
        : undefined;

    this.outDir = path.resolve(options.outDir);
    this.initialReconnectDelayMs = Math.max(
      1,
      options.initialReconnectDelayMs ?? DEFAULT_CAPTURE_INITIAL_RECONNECT_MS,
    );
    this.maxReconnectDelayMs = Math.max(
      this.initialReconnectDelayMs,
      options.maxReconnectDelayMs ?? DEFAULT_CAPTURE_MAX_RECONNECT_MS,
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
    this.stopTimeoutMs = Math.max(1, options.stopTimeoutMs ?? DEFAULT_CAPTURE_STOP_TIMEOUT_MS);
    this.clock = options.clock ?? new SystemClock();
    this.random = options.random ?? Math.random;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.info =
      options.info ??
      ((line: string) => {
        console.log(line);
      });
    this.errorOut =
      options.errorOut ??
      ((line: string) => {
        console.error(line);
      });
    this.onConnected = options.onConnected;
    this.onReconnectScheduled = options.onReconnectScheduled;

    this.writer = new JsonlCaptureWriter({
      outDir: this.outDir,
      filePrefix: 'capture',
      logPrefix: '[capture]',
      ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
      ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
      ...(options.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
      clock: this.clock,
      ...(options.fileWriterFactory !== undefined
        ? { fileWriterFactory: options.fileWriterFactory }
        : {}),
      getSecrets: () => this.secrets,
      info: this.info,
      errorOut: this.errorOut,
      ...(options.onFrameRecorded !== undefined
        ? { onFrameRecorded: options.onFrameRecorded }
        : {}),
      onLimitReached: () => {
        void this.stop();
      },
      onFatalError: () => {
        void this.stop();
      },
    });
  }

  private safeInfo(line: string): void {
    this.info(scrubSecrets(line, this.secrets));
  }

  private safeError(line: string): void {
    this.errorOut(scrubSecrets(line, this.secrets));
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    await this.writer.prepare();
    this.runLoopPromise = this.runConnectionLoop();
  }

  async waitForCompletion(): Promise<CaptureSummary> {
    if (this.runLoopPromise !== null) {
      await this.runLoopPromise;
    }
    await this.writer.flushAndClose();
    const fatalWriteError = this.writer.getFatalError();
    if (fatalWriteError !== null) {
      throw fatalWriteError;
    }
    return this.getSummary();
  }

  getSummary(): CaptureSummary {
    const stats = this.writer.getStats();
    return {
      outDir: stats.outDir,
      files: stats.files,
      totalFrames: stats.totalFrames,
      totalBytes: stats.totalBytes,
      reconnectCount: this.reconnectCount,
      limitReached: stats.limitReached,
      ...(stats.fatalError !== undefined ? { fatalError: stats.fatalError } : {}),
    };
  }

  stop(): Promise<CaptureSummary> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopping = true;
    this.backoffAbortController?.abort();

    this.stopPromise = (async () => {
      const ws = this.activeSocket;
      if (
        ws !== null &&
        (ws.readyState === WS_READY_STATE_CONNECTING || ws.readyState === WS_READY_STATE_OPEN)
      ) {
        try {
          ws.close(1000, 'capture stopped');
        } catch {
          // Ignore close errors if socket already transitioned.
        }
      }

      if (this.runLoopPromise !== null) {
        const timerCtrl = new AbortController();
        const timeoutPromise = this.clock
          .sleep(this.stopTimeoutMs, timerCtrl.signal)
          .catch(() => undefined);
        await Promise.race([this.runLoopPromise, timeoutPromise]);
        timerCtrl.abort();
      }

      // Close write gate BEFORE settling any lingering socket so late frames after
      // stop() timeout can never open new files or append after shutdown.
      this.writeClosed = true;
      this.writer.closeGate();
      this.resolveActiveClose?.();
      await this.writer.flushAndClose();
      return this.getSummary();
    })();

    return this.stopPromise;
  }

  private async runConnectionLoop(): Promise<void> {
    let connectionAttempt = 0;

    while (!this.stopping) {
      connectionAttempt += 1;
      await this.runSingleConnection(connectionAttempt);

      if (this.stopping) {
        break;
      }

      const delayMs = computeReconnectDelayMs({
        initialDelayMs: this.initialReconnectDelayMs,
        maxDelayMs: this.maxReconnectDelayMs,
        backoffFactor: this.backoffFactor,
        jitterRatio: this.jitterRatio,
        consecutiveFailures: this.consecutiveFailures,
        random: this.random,
      });

      this.consecutiveFailures += 1;
      this.reconnectCount += 1;
      this.onReconnectScheduled?.(delayMs, this.reconnectCount);
      this.safeInfo(
        `[capture] 连接已断开，将在 ${delayMs}ms 后进行第 ${this.reconnectCount} 次重连...`,
      );

      if (this.consecutiveFailures >= this.authHintThreshold && !this.authHintPrinted) {
        this.authHintPrinted = true;
        this.safeError(
          `[capture] 连续 ${this.consecutiveFailures} 次重连均未保持稳定或未收到有效事件，可能是鉴权令牌错误或被协议端拒绝，请检查 --ws 地址与令牌`,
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

  private runSingleConnection(attempt: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      let openedAt: number | null = null;
      let receivedValidFrame = false;
      let ws: CaptureWebSocketLike;

      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.activeSocket === ws) {
          this.activeSocket = null;
        }
        if (this.resolveActiveClose === finish) {
          this.resolveActiveClose = null;
        }
        resolve();
      };

      try {
        ws = this.webSocketFactory(
          this.connectUrl,
          this.connectHeaders !== undefined ? { headers: this.connectHeaders } : undefined,
        );
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        this.safeError(`[capture] 创建 WebSocket 失败 (${this.displayUrl}): ${detail}`);
        resolve();
        return;
      }

      ws.binaryType = 'arraybuffer';
      this.activeSocket = ws;
      this.resolveActiveClose = finish;

      ws.addEventListener('open', () => {
        openedAt = this.clock.now();
        this.safeInfo(`[capture] 已连接到 ${this.displayUrl}（严格只读模式）`);
        this.onConnected?.(attempt);
      });

      ws.addEventListener('message', (event) => {
        if (this.stopping || this.writeClosed) {
          return;
        }
        const receivedAt = this.clock.now();
        // Synchronously evaluate string/binary payloads so an immediate server close after
        // delivering a valid event frame still resets consecutiveFailures before scheduling backoff.
        if (typeof event.data === 'string') {
          if (isValidEventFrame({ frameType: 'text', raw: event.data })) {
            receivedValidFrame = true;
            this.consecutiveFailures = 0;
            this.authHintPrinted = false;
          }
        } else if (event.data instanceof ArrayBuffer) {
          if (event.data.byteLength > 0) {
            receivedValidFrame = true;
            this.consecutiveFailures = 0;
            this.authHintPrinted = false;
          }
        } else if (ArrayBuffer.isView(event.data) && event.data.byteLength > 0) {
          receivedValidFrame = true;
          this.consecutiveFailures = 0;
          this.authHintPrinted = false;
        }

        this.writer.enqueueFrame(event.data, receivedAt, {
          onDecoded: (decoded) => {
            if (isValidEventFrame(decoded)) {
              receivedValidFrame = true;
              this.consecutiveFailures = 0;
              this.authHintPrinted = false;
            }
          },
        });
      });

      ws.addEventListener('error', (event) => {
        if (!this.stopping) {
          this.safeError(`[capture] WebSocket 错误: ${formatWsErrorEvent(event, this.secrets)}`);
        }
      });

      ws.addEventListener('close', (event) => {
        const nowMs = this.clock.now();
        if (
          openedAt !== null &&
          (receivedValidFrame || nowMs - openedAt >= this.stableConnectionMs)
        ) {
          this.consecutiveFailures = 0;
          this.authHintPrinted = false;
        }
        if (!this.stopping) {
          this.safeInfo(
            `[capture] 连接关闭 (code=${event.code}, wasClean=${event.wasClean}${event.reason ? `, reason=${event.reason}` : ''})`,
          );
        }
        finish();
      });

      if (this.stopping) {
        try {
          ws.close(1000, 'capture stopped');
        } catch {
          finish();
        }
      }
    });
  }
}
