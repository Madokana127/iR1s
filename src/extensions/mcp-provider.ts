import {
  Client,
  ProtocolError,
  SdkError,
  type CallToolResult,
  type SdkLogger,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { APP_SLUG, REDACTED_VALUE, scrubSecrets } from '../config/index.js';
import {
  sanitizeToolOutputText,
  truncateUtf8Bytes,
  type ToolCallContext,
  type ToolOutput,
  type ToolProvider,
  type ToolSpec,
} from '../tools/index.js';
import { isToolTimeoutAbortReason } from '../tools/types.js';
import {
  prepareExtensionLaunch,
  type PrepareExtensionLaunchOptions,
  type PrepareExtensionLaunchResult,
} from './launch.js';
import {
  formatQualifiedExtensionToolName,
  manifestToToolSpecs,
  type ExtensionManifest,
  type ExtensionToolManifest,
} from './manifest.js';
import { sanitizeExtensionOutputText } from './report.js';

export const DEFAULT_MCP_STARTUP_TIMEOUT_MS = 5_000;
export const DEFAULT_MCP_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_MCP_BACKOFF_BASE_MS = 1_000;
export const DEFAULT_MCP_BACKOFF_MAX_MS = 60_000;
export const DEFAULT_MCP_SHUTDOWN_GRACE_MS = 2_000;
export const MCP_STDIO_MAX_BUFFER_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_MCP_STDERR_TAIL_BYTES = 4_096;
export const DEFAULT_MCP_LOG_MAX_CHARS = 512;

/* eslint-disable no-control-regex */
const ANSI_OSC_PATTERN = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/g;
const ANSI_CSI_PATTERN = /(?:\u001B\[|\u009B)[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_TWO_CHAR_PATTERN = /\u001B[@-Z\\-_]/g;
/* eslint-enable no-control-regex */

const liveChildPids = new Set<number>();
let exitHookRegistered = false;

function killLiveChildrenOnProcessExit(): void {
  for (const pid of liveChildPids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore ESRCH / already exited
    }
  }
  liveChildPids.clear();
}

export function trackChildPidForExit(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  liveChildPids.add(pid);
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.on('exit', killLiveChildrenOnProcessExit);
  }
}

export function untrackChildPidForExit(pid: number): void {
  liveChildPids.delete(pid);
  if (liveChildPids.size === 0 && exitHookRegistered) {
    exitHookRegistered = false;
    process.off('exit', killLiveChildrenOnProcessExit);
  }
}

export function getTrackedChildPidCount(): number {
  return liveChildPids.size;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    return code === 'EPERM';
  }
}

function readClockMs(clock: SimClock): number {
  return typeof clock.monotonicNow === 'function' ? clock.monotonicNow() : clock.now();
}

function stripAnsiSequences(text: string): string {
  return text
    .toWellFormed()
    .replace(ANSI_OSC_PATTERN, '')
    .replace(ANSI_CSI_PATTERN, '')
    .replace(ANSI_ESC_TWO_CHAR_PATTERN, '');
}

function sanitizeServerTextForOutput(
  rawText: string,
  maxBytes: number,
  secrets: readonly string[],
): string {
  const preScrubbed = scrubSecrets(rawText.toWellFormed(), secrets);
  const parts = preScrubbed.split(REDACTED_VALUE);
  const stripped = parts.map((part) => stripAnsiSequences(part)).join(REDACTED_VALUE);
  return sanitizeToolOutputText(stripped, maxBytes, secrets);
}

function sanitizeServerTextForLog(
  rawText: string,
  secrets: readonly string[],
  maxChars: number = DEFAULT_MCP_LOG_MAX_CHARS,
): string {
  const preScrubbed = scrubSecrets(rawText.toWellFormed(), secrets);
  const singleLine = sanitizeExtensionOutputText(preScrubbed, maxChars);
  return scrubSecrets(singleLine, secrets);
}

function formatSdkLogArgs(args: readonly unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === 'string') {
        return arg;
      }
      if (arg instanceof Error) {
        return arg.message;
      }
      try {
        return JSON.stringify(arg) ?? String(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatNonTextContentPlaceholder(block: unknown, secrets: readonly string[]): string {
  if (!isPlainRecord(block) || typeof block['type'] !== 'string') {
    return '[非文本内容]';
  }
  const safeType = sanitizeServerTextForLog(block['type'], secrets, 32) || 'unknown';
  const rawMime = block['mimeType'];
  if (typeof rawMime === 'string' && rawMime.trim().length > 0) {
    const safeMime = sanitizeServerTextForLog(rawMime, secrets, 64);
    if (safeMime.length > 0) {
      return `[非文本内容: ${safeType} (${safeMime})]`;
    }
  }
  return `[非文本内容: ${safeType}]`;
}

function extractBoundedCallToolText(
  result: CallToolResult,
  maxBytes: number,
  secrets: readonly string[],
): string {
  const blocks = Array.isArray(result.content) ? result.content : [];
  if (blocks.length === 0) {
    return '';
  }

  const concatBudgetBytes = Math.max(256, maxBytes * 2);
  const parts: string[] = [];
  let accBytes = 0;

  for (const block of blocks) {
    if (accBytes >= concatBudgetBytes) {
      break;
    }

    let piece: string;
    if (isPlainRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
      const remaining = concatBudgetBytes - accBytes;
      const preScrubbed = scrubSecrets(block['text'].toWellFormed(), secrets);
      const boundedPiece = truncateUtf8Bytes(preScrubbed, remaining + 256);
      piece = boundedPiece.text;
    } else {
      piece = formatNonTextContentPlaceholder(block, secrets);
    }

    if (piece.length === 0) {
      continue;
    }
    const pieceBytes = Buffer.byteLength(piece, 'utf8');
    parts.push(piece);
    accBytes += pieceBytes + (parts.length > 1 ? 1 : 0);
  }

  return sanitizeServerTextForOutput(parts.join(' '), maxBytes, secrets);
}

class BoundedStderrBuffer {
  private buf: Buffer = Buffer.alloc(0);
  private totalBytes = 0;
  private truncated = false;

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer | string): void {
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (data.length === 0) {
      return;
    }
    this.totalBytes += data.length;
    if (data.length >= this.maxBytes) {
      this.buf = Buffer.from(data.subarray(data.length - this.maxBytes));
      this.truncated = true;
      return;
    }
    const combined = Buffer.concat([this.buf, data]);
    if (combined.length > this.maxBytes) {
      this.buf = Buffer.from(combined.subarray(combined.length - this.maxBytes));
      this.truncated = true;
    } else {
      this.buf = combined;
    }
  }

  getStats(): {
    readonly totalBytes: number;
    readonly tailBytes: number;
    readonly truncated: boolean;
  } {
    return {
      totalBytes: this.totalBytes,
      tailBytes: this.buf.length,
      truncated: this.truncated,
    };
  }

  readSanitized(secrets: readonly string[], maxChars: number): string {
    if (this.buf.length === 0) {
      return '';
    }
    const decoded = this.buf.toString('utf8').toWellFormed();
    return sanitizeServerTextForLog(decoded, secrets, maxChars);
  }
}

export type McpToolProviderLogEvent =
  | 'launch_failed'
  | 'starting'
  | 'started'
  | 'start_failed'
  | 'call_failed'
  | 'call_timeout'
  | 'call_cancelled'
  | 'protocol_error'
  | 'process_crashed'
  | 'idle_closed'
  | 'closed'
  | 'stderr'
  | 'sdk';

export interface McpToolProviderLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly extensionId: string;
  readonly event: McpToolProviderLogEvent;
  readonly message: string;
}

export interface McpToolProviderStatus {
  readonly state: 'idle' | 'starting' | 'ready' | 'closed';
  readonly available: boolean;
  readonly pid: number | null;
  readonly consecutiveFailures: number;
  readonly unhealthyUntilMs: number | null;
  readonly inFlightCalls: number;
  readonly totalStarts: number;
}

export interface McpToolProviderOptions {
  readonly manifest: ExtensionManifest;
  readonly extensionDir: string;
  readonly dataDir: string;
  readonly botDir?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly hostSecretEnvNames?: readonly string[];
  readonly knownSecrets?: readonly string[];
  readonly nodeVersion?: string;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly clock?: SimClock;
  readonly startupTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly shutdownGraceMs?: number;
  readonly maxBufferSize?: number;
  readonly maxStderrTailBytes?: number;
  readonly maxResultBytes?: number;
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly prepareLaunch?: (
    options: PrepareExtensionLaunchOptions,
  ) => Promise<PrepareExtensionLaunchResult>;
  readonly onLog?: (entry: McpToolProviderLogEntry) => void;
}

interface ActiveConnection {
  readonly id: number;
  readonly client: Client;
  readonly transport: StdioClientTransport;
  readonly stderrBuffer: BoundedStderrBuffer;
  readonly transportClosedPromise: Promise<void>;
  readonly resolveTransportClosed: () => void;
  startPromise: Promise<void> | null;
  pid: number | null;
  ready: boolean;
  broken: boolean;
  intentionalClose: boolean;
  failureRecorded: boolean;
  stderrFlushed: boolean;
  inFlightCalls: number;
  readonly activeCallControllers: Set<AbortController>;
  teardownPromise: Promise<void> | null;
}

interface StartupInFlight {
  readonly promise: Promise<
    | { readonly ok: true; readonly conn: ActiveConnection }
    | { readonly ok: false; readonly error: string }
  >;
  readonly abortController: AbortController;
}

async function unrefDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitForPidReap(
  pid: number,
  transportClosedPromise: Promise<void>,
  maxWaitMs = 2_000,
): Promise<void> {
  if (!isPidAlive(pid)) {
    return;
  }
  await Promise.race([transportClosedPromise, unrefDelay(250)]);
  const deadline = Date.now() + maxWaitMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await unrefDelay(5);
  }
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function buildCancelErrorText(): string {
  return 'Tool call cancelled';
}

function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<{ readonly aborted: false; readonly value: T } | { readonly aborted: true }> {
  if (signal === undefined) {
    return promise.then((value) => ({ aborted: false, value }));
  }
  if (signal.aborted) {
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve({ aborted: true });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve({ aborted: false, value });
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export class McpToolProvider implements ToolProvider {
  public readonly id: string;

  private readonly manifest: ExtensionManifest;
  private readonly specs: readonly ToolSpec[];
  private readonly toolManifestByQualifiedName = new Map<string, ExtensionToolManifest>();
  private readonly launchOptionsBase: Omit<PrepareExtensionLaunchOptions, 'manifest'>;
  private readonly knownSecrets: readonly string[];
  private readonly clock: SimClock;
  private readonly startupTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly shutdownGraceMs: number;
  private readonly maxBufferSize: number;
  private readonly maxStderrTailBytes: number;
  private readonly maxResultBytesCap: number | undefined;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly prepareLaunchFn: (
    options: PrepareExtensionLaunchOptions,
  ) => Promise<PrepareExtensionLaunchResult>;
  private readonly onLog: ((entry: McpToolProviderLogEntry) => void) | undefined;

  private nextConnId = 1;
  private totalStarts = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private activeConnection: ActiveConnection | null = null;
  private startupInFlight: StartupInFlight | null = null;
  private idleTimerController: AbortController | null = null;
  private readonly pendingTeardowns = new Set<Promise<void>>();
  private lastStderrSummary = '';

  private consecutiveFailures = 0;
  private unhealthyUntilMs: number | null = null;

  constructor(options: McpToolProviderOptions) {
    this.manifest = options.manifest;
    this.id = options.manifest.name;
    this.specs = Object.freeze(manifestToToolSpecs(options.manifest));

    for (const tool of options.manifest.tools) {
      const qualified = formatQualifiedExtensionToolName(options.manifest.name, tool.name);
      this.toolManifestByQualifiedName.set(qualified, tool);
    }

    this.knownSecrets = options.knownSecrets ?? [];
    this.launchOptionsBase = {
      extensionDir: options.extensionDir,
      dataDir: options.dataDir,
      ...(options.botDir !== undefined ? { botDir: options.botDir } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.hostSecretEnvNames !== undefined
        ? { hostSecretEnvNames: options.hostSecretEnvNames }
        : {}),
      knownSecrets: this.knownSecrets,
      ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
      ...(options.nodeExecPath !== undefined ? { nodeExecPath: options.nodeExecPath } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
    };

    this.clock = options.clock ?? new SystemClock();
    this.startupTimeoutMs = Math.max(
      1,
      Math.floor(options.startupTimeoutMs ?? DEFAULT_MCP_STARTUP_TIMEOUT_MS),
    );
    this.idleTimeoutMs = Math.max(
      0,
      Math.floor(options.idleTimeoutMs ?? DEFAULT_MCP_IDLE_TIMEOUT_MS),
    );
    this.backoffBaseMs = Math.max(
      1,
      Math.floor(options.backoffBaseMs ?? DEFAULT_MCP_BACKOFF_BASE_MS),
    );
    this.backoffMaxMs = Math.max(
      this.backoffBaseMs,
      Math.floor(options.backoffMaxMs ?? DEFAULT_MCP_BACKOFF_MAX_MS),
    );
    this.shutdownGraceMs = Math.max(
      0,
      Math.floor(options.shutdownGraceMs ?? DEFAULT_MCP_SHUTDOWN_GRACE_MS),
    );
    this.maxBufferSize = Math.min(
      MCP_STDIO_MAX_BUFFER_BYTES,
      Math.max(1024, Math.floor(options.maxBufferSize ?? MCP_STDIO_MAX_BUFFER_BYTES)),
    );
    this.maxStderrTailBytes = Math.max(
      256,
      Math.floor(options.maxStderrTailBytes ?? DEFAULT_MCP_STDERR_TAIL_BYTES),
    );
    this.maxResultBytesCap = options.maxResultBytes;
    this.clientName = options.clientName ?? APP_SLUG;
    this.clientVersion = options.clientVersion ?? '0.1.0';
    this.prepareLaunchFn = options.prepareLaunch ?? prepareExtensionLaunch;
    this.onLog = options.onLog;
  }

  listTools(): readonly ToolSpec[] {
    return this.specs;
  }

  isAvailable(): boolean {
    if (this.closed) {
      return false;
    }
    if (this.unhealthyUntilMs !== null) {
      return readClockMs(this.clock) >= this.unhealthyUntilMs;
    }
    return true;
  }

  getStatus(): McpToolProviderStatus {
    const conn = this.activeConnection;
    const state: McpToolProviderStatus['state'] = this.closed
      ? 'closed'
      : this.startupInFlight !== null
        ? 'starting'
        : conn !== null && conn.ready && !conn.broken
          ? 'ready'
          : 'idle';
    return {
      state,
      available: this.isAvailable(),
      pid: conn !== null && !conn.broken ? conn.pid : null,
      consecutiveFailures: this.consecutiveFailures,
      unhealthyUntilMs: this.unhealthyUntilMs,
      inFlightCalls: conn?.inFlightCalls ?? 0,
      totalStarts: this.totalStarts,
    };
  }

  getRecentStderr(): string {
    const conn = this.activeConnection;
    if (conn !== null) {
      const current = conn.stderrBuffer.readSanitized(this.knownSecrets, DEFAULT_MCP_LOG_MAX_CHARS);
      if (current.length > 0) {
        return current;
      }
    }
    return this.lastStderrSummary;
  }

  async waitForPendingTeardowns(): Promise<void> {
    if (this.pendingTeardowns.size === 0) {
      return;
    }
    await Promise.allSettled([...this.pendingTeardowns]);
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): Promise<ToolOutput> {
    const toolManifest = this.toolManifestByQualifiedName.get(name);
    if (toolManifest === undefined) {
      return {
        ok: false,
        error: `Unknown tool "${sanitizeServerTextForLog(name, this.knownSecrets, 64)}" for extension "${this.id}"`,
      };
    }

    const effectiveMaxResultBytes =
      this.maxResultBytesCap !== undefined
        ? Math.min(toolManifest.maxResultBytes, this.maxResultBytesCap)
        : toolManifest.maxResultBytes;

    if (ctx.signal.aborted) {
      return { ok: false, error: buildCancelErrorText() };
    }

    if (this.closed) {
      return { ok: false, error: `Extension "${this.id}" is closed` };
    }

    if (!this.isAvailable()) {
      return {
        ok: false,
        error: `Extension "${this.id}" is temporarily unavailable (backoff active)`,
      };
    }

    const startRes = await this.ensureStarted(ctx.signal);
    if (!startRes.ok) {
      return {
        ok: false,
        error: sanitizeServerTextForOutput(
          startRes.error,
          effectiveMaxResultBytes,
          this.knownSecrets,
        ),
      };
    }

    const conn = startRes.conn;
    if (this.closed || conn.broken || conn !== this.activeConnection) {
      return {
        ok: false,
        error: `Extension "${this.id}" connection became unavailable`,
      };
    }

    if (ctx.signal.aborted) {
      this.scheduleIdleTimerIfNeeded(conn);
      return { ok: false, error: buildCancelErrorText() };
    }

    this.cancelIdleTimer();
    conn.inFlightCalls += 1;

    const callController = new AbortController();
    conn.activeCallControllers.add(callController);
    const fallbackTimerCtrl = new AbortController();

    const signalState: { kind: 'none' | 'timeout' | 'cancelled' } = { kind: 'none' };
    const onCallerAbort = (): void => {
      if (isToolTimeoutAbortReason(ctx.signal.reason)) {
        signalState.kind = 'timeout';
        const timeoutErr = new Error(
          `Extension "${this.id}" tool "${toolManifest.name}" timed out`,
        );
        this.handleConnectionFailure(conn, 'call_timeout', timeoutErr, { forceImmediate: true });
        callController.abort(timeoutErr);
      } else {
        signalState.kind = 'cancelled';
        this.emitLog(
          'debug',
          'call_cancelled',
          `Tool "${toolManifest.name}" cancelled by turn signal`,
        );
        callController.abort(ctx.signal.reason);
      }
    };

    ctx.signal.addEventListener('abort', onCallerAbort, { once: true });

    // Local fallback timer in case provider.call() is invoked directly without ToolRegistry's timeout.
    const fallbackTimeoutPromise = this.clock
      .sleep(toolManifest.timeoutMs, fallbackTimerCtrl.signal)
      .then(
        () => {
          if (signalState.kind === 'none' && !callController.signal.aborted) {
            signalState.kind = 'timeout';
            const timeoutErr = new Error(
              `Extension "${this.id}" tool "${toolManifest.name}" timed out after ${toolManifest.timeoutMs}ms`,
            );
            this.handleConnectionFailure(conn, 'call_timeout', timeoutErr, {
              forceImmediate: true,
            });
            callController.abort(timeoutErr);
          }
        },
        () => undefined,
      );
    void fallbackTimeoutPromise;

    try {
      const result = await conn.client.callTool(
        {
          name: toolManifest.name,
          arguments: args,
        },
        {
          signal: callController.signal,
          timeout: Math.max(60_000, toolManifest.timeoutMs + 5_000),
        },
      );

      if (
        signalState.kind === 'cancelled' ||
        (ctx.signal.aborted && !isToolTimeoutAbortReason(ctx.signal.reason))
      ) {
        return { ok: false, error: buildCancelErrorText() };
      }

      if (signalState.kind === 'timeout' || conn.broken) {
        return {
          ok: false,
          error: `Extension "${this.id}" tool "${toolManifest.name}" failed due to timeout or connection loss`,
        };
      }

      const extracted = extractBoundedCallToolText(
        result,
        effectiveMaxResultBytes,
        this.knownSecrets,
      );

      if (result.isError === true) {
        return {
          ok: false,
          error: extracted.length > 0 ? extracted : 'MCP tool returned an error',
        };
      }

      this.recordSuccess();
      return {
        ok: true,
        text: extracted,
      };
    } catch (error: unknown) {
      if (
        signalState.kind === 'cancelled' ||
        (ctx.signal.aborted && !isToolTimeoutAbortReason(ctx.signal.reason))
      ) {
        return { ok: false, error: buildCancelErrorText() };
      }

      if (signalState.kind === 'timeout') {
        return {
          ok: false,
          error: sanitizeServerTextForOutput(
            `Tool "${toolManifest.name}" timed out`,
            effectiveMaxResultBytes,
            this.knownSecrets,
          ),
        };
      }

      const isProtocolOrTransportError =
        error instanceof ProtocolError ||
        error instanceof SdkError ||
        conn.broken ||
        !conn.intentionalClose;

      if (isProtocolOrTransportError && !conn.intentionalClose && !this.closed) {
        this.handleConnectionFailure(
          conn,
          error instanceof ProtocolError ? 'protocol_error' : 'call_failed',
          error instanceof Error ? error : new Error(String(error)),
          { forceImmediate: true },
        );
      }

      const rawErr = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: sanitizeServerTextForOutput(
          `MCP tool "${toolManifest.name}" failed: ${rawErr}`,
          effectiveMaxResultBytes,
          this.knownSecrets,
        ),
      };
    } finally {
      fallbackTimerCtrl.abort();
      ctx.signal.removeEventListener('abort', onCallerAbort);
      conn.activeCallControllers.delete(callController);
      conn.inFlightCalls = Math.max(0, conn.inFlightCalls - 1);
      if (conn === this.activeConnection && !conn.broken && !this.closed) {
        this.scheduleIdleTimerIfNeeded(conn);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closePromise !== null) {
      return this.closePromise;
    }

    this.closed = true;
    this.cancelIdleTimer();

    this.closePromise = (async () => {
      if (this.startupInFlight !== null) {
        this.startupInFlight.abortController.abort(new Error('Provider closing'));
        await this.startupInFlight.promise.catch(() => undefined);
      }

      const conn = this.activeConnection;
      this.activeConnection = null;
      if (conn !== null) {
        conn.intentionalClose = true;
        for (const ctrl of conn.activeCallControllers) {
          ctrl.abort(new Error('Provider closing'));
        }
        await this.startTeardown(conn, false);
      }

      await this.waitForPendingTeardowns();
      this.emitLog('info', 'closed', `Extension "${this.id}" closed`);
    })();

    return this.closePromise;
  }

  private recordFailure(): void {
    if (this.closed) {
      return;
    }
    this.consecutiveFailures += 1;
    const exponent = Math.min(30, this.consecutiveFailures - 1);
    const delayMs = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** exponent);
    this.unhealthyUntilMs = readClockMs(this.clock) + delayMs;
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.unhealthyUntilMs = null;
  }

  private emitLog(
    level: McpToolProviderLogEntry['level'],
    event: McpToolProviderLogEvent,
    rawMessage: string,
  ): void {
    if (this.onLog === undefined) {
      return;
    }
    const message = sanitizeServerTextForLog(
      rawMessage,
      this.knownSecrets,
      DEFAULT_MCP_LOG_MAX_CHARS,
    );
    try {
      this.onLog({
        level,
        extensionId: this.id,
        event,
        message,
      });
    } catch {
      // Isolate logger errors
    }
  }

  private emitSdkLog(level: 'debug' | 'warn', args: readonly unknown[]): void {
    const raw = formatSdkLogArgs(args);
    if (raw.length === 0) {
      return;
    }
    this.emitLog(level, 'sdk', raw);
  }

  private createSdkLogger(): SdkLogger {
    return {
      debug: (...args: unknown[]) => this.emitSdkLog('debug', args),
      warn: (...args: unknown[]) => this.emitSdkLog('warn', args),
    };
  }

  private cancelIdleTimer(): void {
    if (this.idleTimerController !== null) {
      this.idleTimerController.abort();
      this.idleTimerController = null;
    }
  }

  private scheduleIdleTimerIfNeeded(conn: ActiveConnection): void {
    if (
      this.idleTimeoutMs <= 0 ||
      this.closed ||
      conn.broken ||
      conn.intentionalClose ||
      conn.inFlightCalls > 0 ||
      this.activeConnection !== conn
    ) {
      return;
    }

    this.cancelIdleTimer();
    const ctrl = new AbortController();
    this.idleTimerController = ctrl;

    void this.clock.sleep(this.idleTimeoutMs, ctrl.signal).then(
      () => {
        if (
          ctrl.signal.aborted ||
          this.closed ||
          this.activeConnection !== conn ||
          conn.inFlightCalls > 0 ||
          conn.broken
        ) {
          return;
        }
        this.idleTimerController = null;
        this.activeConnection = null;
        conn.intentionalClose = true;
        this.emitLog('info', 'idle_closed', `Extension "${this.id}" closed after idle timeout`);
        void this.startTeardown(conn, false).catch(() => undefined);
      },
      () => undefined,
    );
  }

  private async ensureStarted(
    callerSignal: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly conn: ActiveConnection }
    | { readonly ok: false; readonly error: string }
  > {
    while (true) {
      if (this.closed) {
        return { ok: false, error: `Extension "${this.id}" is closed` };
      }
      if (callerSignal.aborted) {
        return { ok: false, error: buildCancelErrorText() };
      }

      const existing = this.activeConnection;
      if (existing !== null && existing.ready && !existing.broken) {
        this.cancelIdleTimer();
        return { ok: true, conn: existing };
      }

      if (this.startupInFlight !== null) {
        const raced = await raceWithSignal(this.startupInFlight.promise, callerSignal);
        if (raced.aborted) {
          return { ok: false, error: buildCancelErrorText() };
        }
        if (raced.value.ok) {
          if (raced.value.conn === this.activeConnection && !raced.value.conn.broken) {
            return raced.value;
          }
          // Connection broke right as startup finished; fail cleanly rather than double-starting.
          return { ok: false, error: `Extension "${this.id}" connection closed during startup` };
        }
        return raced.value;
      }

      if (this.pendingTeardowns.size > 0) {
        const racedTeardown = await raceWithSignal(this.waitForPendingTeardowns(), callerSignal);
        if (racedTeardown.aborted) {
          return { ok: false, error: buildCancelErrorText() };
        }
        continue;
      }

      if (!this.isAvailable()) {
        return {
          ok: false,
          error: `Extension "${this.id}" is temporarily unavailable (backoff active)`,
        };
      }

      const startup = this.beginStartup();
      this.startupInFlight = startup;
      const raced = await raceWithSignal(startup.promise, callerSignal);
      if (raced.aborted) {
        return { ok: false, error: buildCancelErrorText() };
      }
      return raced.value;
    }
  }

  private beginStartup(): StartupInFlight {
    const abortController = new AbortController();
    const timerCtrl = new AbortController();
    const startupTimeoutMessage = `MCP startup timed out after ${this.startupTimeoutMs}ms`;
    const launchPrepareTimeoutMessage = `${startupTimeoutMessage} during launch preparation (e.g. symlink scan)`;
    let timedOut = false;
    // The startup timer covers prepareLaunch() too: a hung launch must not keep close() pending.
    void this.clock.sleep(this.startupTimeoutMs, timerCtrl.signal).then(
      () => {
        timedOut = true;
        abortController.abort(new Error(startupTimeoutMessage));
      },
      () => undefined,
    );
    let resolveAborted!: () => void;
    const abortedPromise = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });
    const onAbort = (): void => {
      resolveAborted();
    };
    if (abortController.signal.aborted) {
      resolveAborted();
    } else {
      abortController.signal.addEventListener('abort', onAbort, { once: true });
    }

    const promise = (async (): Promise<
      | { readonly ok: true; readonly conn: ActiveConnection }
      | { readonly ok: false; readonly error: string }
    > => {
      try {
        if (this.closed || abortController.signal.aborted) {
          return { ok: false, error: `Extension "${this.id}" startup aborted` };
        }

        let launchOutcome:
          | { readonly kind: 'result'; readonly value: PrepareExtensionLaunchResult }
          | { readonly kind: 'aborted' };
        try {
          const launchPromise = Promise.resolve().then(() =>
            this.prepareLaunchFn({
              ...this.launchOptionsBase,
              manifest: this.manifest,
            }),
          );
          // A losing race leaves this promise running; its late rejection must stay swallowed.
          launchPromise.catch(() => undefined);
          launchOutcome = await Promise.race([
            launchPromise.then((value) => ({ kind: 'result' as const, value })),
            abortedPromise.then(() => ({ kind: 'aborted' as const })),
          ]);
        } catch (error: unknown) {
          if (this.closed) {
            return { ok: false, error: `Extension "${this.id}" closed during startup` };
          }
          if (timedOut) {
            this.emitLog('error', 'start_failed', launchPrepareTimeoutMessage);
            this.recordFailure();
            return {
              ok: false,
              error: `Extension "${this.id}" failed to start: ${launchPrepareTimeoutMessage}`,
            };
          }
          if (abortController.signal.aborted) {
            return { ok: false, error: `Extension "${this.id}" startup aborted` };
          }
          const reason = error instanceof Error ? error.message : String(error);
          this.emitLog('error', 'launch_failed', `启动准备失败: ${reason}`);
          this.recordFailure();
          return { ok: false, error: `Extension "${this.id}" failed to start: ${reason}` };
        }

        if (launchOutcome.kind === 'aborted') {
          if (this.closed) {
            return { ok: false, error: `Extension "${this.id}" closed during startup` };
          }
          if (timedOut) {
            this.emitLog('error', 'start_failed', launchPrepareTimeoutMessage);
            this.recordFailure();
            return {
              ok: false,
              error: `Extension "${this.id}" failed to start: ${launchPrepareTimeoutMessage}`,
            };
          }
          return { ok: false, error: `Extension "${this.id}" startup aborted` };
        }

        const launchResult = launchOutcome.value;

        if (this.closed) {
          return { ok: false, error: `Extension "${this.id}" closed during startup` };
        }
        if (abortController.signal.aborted) {
          return { ok: false, error: `Extension "${this.id}" startup aborted` };
        }

        if (!launchResult.ok) {
          const droppedSummary =
            launchResult.droppedEnvKeys.length > 0
              ? ` (droppedEnvKeys=${launchResult.droppedEnvKeys.join(',')})`
              : '';
          this.emitLog('error', 'launch_failed', `${launchResult.reason}${droppedSummary}`);
          this.recordFailure();
          return { ok: false, error: launchResult.reason };
        }

        if (launchResult.droppedEnvKeys.length > 0) {
          this.emitLog(
            'warn',
            'starting',
            `Extension "${this.id}" dropped sensitive env keys: ${launchResult.droppedEnvKeys.join(', ')}`,
          );
        } else {
          this.emitLog('debug', 'starting', `Starting MCP extension "${this.id}"`);
        }

        const transport = new StdioClientTransport({
          command: launchResult.command,
          args: [...launchResult.args],
          env: { ...launchResult.env },
          cwd: launchResult.cwd,
          stderr: 'pipe',
          maxBufferSize: this.maxBufferSize,
        });

        let resolveTransportClosed!: () => void;
        const transportClosedPromise = new Promise<void>((resolve) => {
          resolveTransportClosed = resolve;
        });

        const client = new Client(
          { name: this.clientName, version: this.clientVersion },
          {
            capabilities: {},
            logger: this.createSdkLogger(),
          },
        );

        const conn: ActiveConnection = {
          id: this.nextConnId++,
          client,
          transport,
          stderrBuffer: new BoundedStderrBuffer(this.maxStderrTailBytes),
          transportClosedPromise,
          resolveTransportClosed,
          startPromise: null,
          pid: null,
          ready: false,
          broken: false,
          intentionalClose: false,
          failureRecorded: false,
          stderrFlushed: false,
          inFlightCalls: 0,
          activeCallControllers: new Set(),
          teardownPromise: null,
        };

        this.totalStarts += 1;

        transport.stderr?.on('data', (chunk: Buffer | string) => {
          conn.stderrBuffer.append(chunk);
        });
        transport.stderr?.on('error', () => undefined);

        transport.onclose = () => {
          const trackedPid = conn.pid ?? transport.pid;
          if (trackedPid !== null) {
            untrackChildPidForExit(trackedPid);
          }
          conn.resolveTransportClosed();
          this.handleTransportClosed(conn);
        };

        const origStart = transport.start.bind(transport);
        const startPromise = (async () => {
          try {
            await origStart();
          } finally {
            if (transport.pid !== null) {
              conn.pid = transport.pid;
              trackChildPidForExit(transport.pid);
            }
          }
        })();
        conn.startPromise = startPromise;
        transport.start = () => startPromise;

        client.onerror = (error: Error) => {
          this.handleClientError(conn, error);
        };

        const connectPromise = client.connect(transport, {
          signal: abortController.signal,
          timeout: Math.max(60_000, this.startupTimeoutMs + 5_000),
        });
        // Prevent unhandledRejection if timeout/abort wins the race
        connectPromise.catch(() => undefined);

        try {
          await Promise.race([connectPromise, abortedPromise]);
          if (timedOut) {
            throw new Error(startupTimeoutMessage);
          }
          if (abortController.signal.aborted) {
            throw abortController.signal.reason instanceof Error
              ? abortController.signal.reason
              : new Error(startupTimeoutMessage);
          }
        } catch (error: unknown) {
          if (this.closed) {
            conn.intentionalClose = true;
            await this.startTeardown(conn, true);
            return { ok: false, error: `Extension "${this.id}" closed during startup` };
          }
          const failureErr = timedOut
            ? new Error(startupTimeoutMessage)
            : error instanceof Error
              ? error
              : new Error(String(error));
          this.handleConnectionFailure(conn, 'start_failed', failureErr, {
            forceImmediate: true,
          });
          await this.startTeardown(conn, true);
          return {
            ok: false,
            error: `Extension "${this.id}" failed to start: ${failureErr.message}`,
          };
        }

        if (this.closed || conn.broken || abortController.signal.aborted) {
          conn.intentionalClose = this.closed;
          await this.startTeardown(conn, true);
          return { ok: false, error: `Extension "${this.id}" startup did not complete` };
        }

        conn.ready = true;
        this.activeConnection = conn;
        const serverName = client.getServerVersion()?.name;
        const safeServerName =
          typeof serverName === 'string' && serverName.length > 0
            ? sanitizeServerTextForLog(serverName, this.knownSecrets, 64)
            : 'unknown';
        this.emitLog(
          'info',
          'started',
          `MCP extension "${this.id}" ready (server=${safeServerName})`,
        );
        // A caller that cancelled during startup leaves no one to arm the idle timer.
        this.scheduleIdleTimerIfNeeded(conn);
        return { ok: true, conn };
      } finally {
        timerCtrl.abort();
        abortController.signal.removeEventListener('abort', onAbort);
        if (this.startupInFlight?.abortController === abortController) {
          this.startupInFlight = null;
        }
      }
    })();

    return { promise, abortController };
  }

  private flushStderrToLog(conn: ActiveConnection): void {
    if (conn.stderrFlushed) {
      return;
    }
    conn.stderrFlushed = true;
    const stats = conn.stderrBuffer.getStats();
    if (stats.tailBytes === 0) {
      return;
    }
    const tail = conn.stderrBuffer.readSanitized(this.knownSecrets, DEFAULT_MCP_LOG_MAX_CHARS);
    if (tail.length === 0) {
      return;
    }
    this.lastStderrSummary = tail;
    const suffix = stats.truncated ? ` (truncated from ${stats.totalBytes}B)` : '';
    this.emitLog('warn', 'stderr', `stderr${suffix}: ${tail}`);
  }

  private handleClientError(conn: ActiveConnection, error: Error): void {
    if (conn.intentionalClose || this.closed || conn.broken) {
      return;
    }
    this.handleConnectionFailure(conn, 'protocol_error', error, { forceImmediate: true });
  }

  private handleTransportClosed(conn: ActiveConnection): void {
    this.flushStderrToLog(conn);
    if (this.activeConnection === conn) {
      this.activeConnection = null;
      this.cancelIdleTimer();
    }
    if (conn.intentionalClose || this.closed || conn.broken) {
      return;
    }
    this.handleConnectionFailure(
      conn,
      'process_crashed',
      new Error(`MCP server process for "${this.id}" exited unexpectedly`),
      { forceImmediate: true },
    );
  }

  private handleConnectionFailure(
    conn: ActiveConnection,
    event: McpToolProviderLogEvent,
    error: Error,
    options: { readonly forceImmediate: boolean },
  ): void {
    conn.broken = true;
    if (this.activeConnection === conn) {
      this.activeConnection = null;
      this.cancelIdleTimer();
    }

    if (!conn.failureRecorded && !conn.intentionalClose && !this.closed) {
      conn.failureRecorded = true;
      this.recordFailure();
    }

    for (const ctrl of conn.activeCallControllers) {
      ctrl.abort(error);
    }

    this.flushStderrToLog(conn);
    this.emitLog('error', event, error.message);
    void this.startTeardown(conn, options.forceImmediate).catch(() => undefined);
  }

  private startTeardown(conn: ActiveConnection, forceImmediate: boolean): Promise<void> {
    if (conn.teardownPromise !== null) {
      return conn.teardownPromise;
    }

    // terminateConnection() is guaranteed async, so its resolve/reject callback (and thus
    // this finally block) always runs after conn.teardownPromise has been assigned below.
    const teardown: Promise<void> = (async (): Promise<void> => {
      try {
        await this.terminateConnection(conn, forceImmediate);
      } finally {
        this.flushStderrToLog(conn);
        const finalPid = conn.pid ?? conn.transport.pid;
        if (finalPid !== null) {
          untrackChildPidForExit(finalPid);
        }
        // Self-reference through conn keeps the binding const-initialized before cleanup runs.
        if (conn.teardownPromise !== null) {
          this.pendingTeardowns.delete(conn.teardownPromise);
        }
      }
    })();

    conn.teardownPromise = teardown;
    this.pendingTeardowns.add(teardown);
    return teardown;
  }

  private async terminateConnection(
    conn: ActiveConnection,
    forceImmediate: boolean,
  ): Promise<void> {
    // Capture PID immediately if spawn already happened synchronously.
    if (conn.pid === null && conn.transport.pid !== null) {
      conn.pid = conn.transport.pid;
      trackChildPidForExit(conn.pid);
    }

    if (forceImmediate) {
      const earlyPid = conn.pid ?? conn.transport.pid;
      if (earlyPid !== null && isPidAlive(earlyPid)) {
        try {
          process.kill(earlyPid, 'SIGKILL');
        } catch (err: unknown) {
          if (getErrnoCode(err) !== 'ESRCH') {
            // Best-effort kill; still wait for start/exit below.
          }
        }
      }
    }

    if (conn.startPromise !== null) {
      await Promise.race([conn.startPromise.catch(() => undefined), unrefDelay(500)]);
      if (conn.pid === null && conn.transport.pid !== null) {
        conn.pid = conn.transport.pid;
        trackChildPidForExit(conn.pid);
      }
    }

    const pid = conn.pid ?? conn.transport.pid;

    if (forceImmediate) {
      if (pid !== null && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore ESRCH
        }
      }
      const sdkClose = conn.client.close().catch(() => undefined);
      if (pid !== null) {
        await waitForPidReap(pid, conn.transportClosedPromise);
      }
      destroyStderrStream(conn.transport);
      await Promise.race([sdkClose, unrefDelay(50)]);
      conn.resolveTransportClosed();
      return;
    }

    // Graceful close: stdin EOF -> shutdownGraceMs -> SIGTERM -> shutdownGraceMs -> SIGKILL -> reap.
    const sdkClose = conn.client.close().catch(() => undefined);

    if (pid === null) {
      await Promise.race([sdkClose, unrefDelay(this.shutdownGraceMs)]);
      destroyStderrStream(conn.transport);
      conn.resolveTransportClosed();
      return;
    }

    await Promise.race([conn.transportClosedPromise, unrefDelay(this.shutdownGraceMs)]);

    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Ignore ESRCH
      }
      await Promise.race([conn.transportClosedPromise, unrefDelay(this.shutdownGraceMs)]);
    }

    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore ESRCH
      }
      await waitForPidReap(pid, conn.transportClosedPromise);
    }

    destroyStderrStream(conn.transport);
    await Promise.race([sdkClose, unrefDelay(50)]);
    conn.resolveTransportClosed();
  }
}

function destroyStderrStream(transport: StdioClientTransport): void {
  const stderrStream = transport.stderr as { destroy?: () => void } | null;
  try {
    stderrStream?.destroy?.();
  } catch {
    // Ignore destroy errors
  }
}
