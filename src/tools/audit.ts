import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SimClock } from '../adapters/sim/clock.js';
import { scrubSecrets } from '../config/redact.js';
import type { ToolAuditRecord } from './types.js';

export const DEFAULT_TOOL_AUDIT_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_TOOL_AUDIT_MAX_ROTATED_FILES = 5;
export const DEFAULT_TOOL_AUDIT_MAX_QUEUE_SIZE = 256;
export const DEFAULT_TOOL_AUDIT_WRITE_TIMEOUT_MS = 2_000;
export const DEFAULT_TOOL_AUDIT_CLOSE_TIMEOUT_MS = 2_000;
export const DEFAULT_TOOL_AUDIT_OVERFLOW_REWARN_INTERVAL_MS = 60_000;

export interface ToolAuditClock {
  now(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface ToolAuditWriter {
  init?(filePath: string, signal: AbortSignal): Promise<number>;
  append(filePath: string, data: Buffer, signal: AbortSignal): Promise<void>;
  rotate?(filePath: string, maxRotatedFiles: number, signal: AbortSignal): Promise<void>;
}

export interface ToolAuditLoggerStats {
  readonly writtenCount: number;
  readonly droppedCount: number;
  readonly errorCount: number;
  readonly queueLength: number;
  readonly degraded: boolean;
  readonly inFlight: boolean;
  readonly closed: boolean;
}

export interface ToolAuditLoggerOptions {
  readonly filePath: string;
  readonly maxFileBytes?: number;
  readonly maxRotatedFiles?: number;
  readonly maxQueueSize?: number;
  readonly writeTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  /** While the queue stays full, repeat the overflow warning after this many ms (default 60000). */
  readonly overflowRewarnIntervalMs?: number;
  readonly secrets?: readonly string[];
  readonly clock?: SimClock | ToolAuditClock;
  readonly writer?: ToolAuditWriter;
  readonly onError?: (error: Error) => void;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

const SYSTEM_AUDIT_CLOCK: ToolAuditClock = {
  now: () => Date.now(),
  sleep: async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (ms <= 0) {
      return;
    }
    await delay(ms, undefined, signal ? { signal } : undefined);
  },
};

function sleepWithClock(clock: ToolAuditClock, ms: number, signal: AbortSignal): Promise<void> {
  if (typeof clock.sleep === 'function') {
    return clock.sleep(ms, signal);
  }
  return SYSTEM_AUDIT_CLOCK.sleep!(ms, signal);
}

function createFsToolAuditWriter(): ToolAuditWriter {
  return {
    async init(filePath: string): Promise<number> {
      await mkdir(path.dirname(filePath), { recursive: true });
      try {
        const st = await stat(filePath);
        return st.size;
      } catch (error: unknown) {
        if (getErrnoCode(error) === 'ENOENT') {
          return 0;
        }
        throw error;
      }
    },

    async rotate(filePath: string, maxRotatedFiles: number): Promise<void> {
      const oldestPath = `${filePath}.${maxRotatedFiles}`;
      await unlink(oldestPath).catch(() => undefined);

      for (let idx = maxRotatedFiles - 1; idx >= 1; idx -= 1) {
        const src = `${filePath}.${idx}`;
        const dst = `${filePath}.${idx + 1}`;
        try {
          await rename(src, dst);
        } catch (error: unknown) {
          if (getErrnoCode(error) !== 'ENOENT') {
            throw error;
          }
        }
      }

      try {
        await rename(filePath, `${filePath}.1`);
      } catch (error: unknown) {
        if (getErrnoCode(error) !== 'ENOENT') {
          throw error;
        }
      }
    },

    async append(filePath: string, buf: Buffer): Promise<void> {
      const handle = await open(filePath, 'a', 0o600);
      try {
        let offset = 0;
        while (offset < buf.byteLength) {
          const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset);
          if (bytesWritten <= 0) {
            throw new Error('Failed to write complete tool audit record');
          }
          offset += bytesWritten;
        }
      } finally {
        await handle.close();
      }
    },
  };
}

/**
 * Non-blocking, bounded-queue cross-platform JSONL audit logger for tool calls.
 * - `record()` is synchronous and never awaits file IO.
 * - Bounded in-memory queue drops overflow entries, counts drops, and warns once via `onError`.
 * - Single-write timeout transitions the logger to `degraded` state so hung writes do not
 *   accumulate queued work, and automatically recovers if the stuck write later settles.
 * - `flush()` / `close()` wait only up to a bounded timeout.
 */
export class ToolAuditLogger {
  public readonly filePath: string;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private readonly maxQueueSize: number;
  private readonly writeTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly overflowRewarnIntervalMs: number;
  private readonly secrets: readonly string[];
  private readonly clock: ToolAuditClock;
  private readonly writer: ToolAuditWriter;
  private readonly onError: ((error: Error) => void) | undefined;

  private initialized = false;
  private closed = false;
  private degraded = false;
  private inFlight = false;
  private abandonPendingOnClose = false;
  private currentSize = 0;
  private writtenCount = 0;
  private droppedCount = 0;
  private errorCount = 0;
  private overflowWarned = false;
  private lastOverflowWarnAt: number | null = null;
  private degradedWarned = false;

  private readonly queue: Buffer[] = [];
  private drainScheduled = false;
  private readonly drainWaiters = new Set<() => void>();
  private activeWriteCtrl: AbortController | null = null;
  private activeWriteTimerCtrl: AbortController | null = null;

  constructor(options: ToolAuditLoggerOptions) {
    this.filePath = path.resolve(options.filePath);
    this.maxFileBytes = Math.max(128, options.maxFileBytes ?? DEFAULT_TOOL_AUDIT_MAX_FILE_BYTES);
    this.maxRotatedFiles = Math.max(
      1,
      options.maxRotatedFiles ?? DEFAULT_TOOL_AUDIT_MAX_ROTATED_FILES,
    );
    this.maxQueueSize = Math.max(
      1,
      Math.floor(options.maxQueueSize ?? DEFAULT_TOOL_AUDIT_MAX_QUEUE_SIZE),
    );
    this.writeTimeoutMs = Math.max(
      1,
      Math.floor(options.writeTimeoutMs ?? DEFAULT_TOOL_AUDIT_WRITE_TIMEOUT_MS),
    );
    this.closeTimeoutMs = Math.max(
      1,
      Math.floor(options.closeTimeoutMs ?? DEFAULT_TOOL_AUDIT_CLOSE_TIMEOUT_MS),
    );
    this.overflowRewarnIntervalMs = Math.max(
      1,
      Math.floor(
        options.overflowRewarnIntervalMs ?? DEFAULT_TOOL_AUDIT_OVERFLOW_REWARN_INTERVAL_MS,
      ),
    );
    this.secrets = options.secrets ?? [];
    this.clock = options.clock ?? SYSTEM_AUDIT_CLOCK;
    this.writer = options.writer ?? createFsToolAuditWriter();
    this.onError = options.onError;
  }

  getStats(): ToolAuditLoggerStats {
    return {
      writtenCount: this.writtenCount,
      droppedCount: this.droppedCount,
      errorCount: this.errorCount,
      queueLength: this.queue.length,
      degraded: this.degraded,
      inFlight: this.inFlight,
      closed: this.closed,
    };
  }

  record(entry: ToolAuditRecord, extraSecrets: readonly string[] = []): boolean {
    if (this.closed) {
      this.droppedCount += 1;
      return false;
    }

    const allSecrets = extraSecrets.length > 0 ? [...this.secrets, ...extraSecrets] : this.secrets;
    let buf: Buffer;
    try {
      const rawLine = JSON.stringify(entry);
      const safeLine = `${scrubSecrets(rawLine, allSecrets)}\n`;
      buf = Buffer.from(safeLine, 'utf8');
    } catch (error: unknown) {
      this.errorCount += 1;
      this.emitError(toError(error));
      return false;
    }

    if (this.degraded) {
      this.droppedCount += 1;
      if (!this.degradedWarned) {
        this.degradedWarned = true;
        this.emitError(new Error('Tool audit logger is degraded; dropping new audit records'));
      }
      return false;
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.droppedCount += 1;
      const now = this.clock.now();
      const shouldWarn =
        !this.overflowWarned ||
        this.lastOverflowWarnAt === null ||
        now - this.lastOverflowWarnAt >= this.overflowRewarnIntervalMs;
      if (shouldWarn) {
        this.overflowWarned = true;
        this.lastOverflowWarnAt = now;
        this.emitError(
          new Error(
            `Tool audit queue full (maxQueueSize=${this.maxQueueSize}); dropping new audit records`,
          ),
        );
      }
      return false;
    }

    this.queue.push(buf);
    this.scheduleDrain();
    return true;
  }

  async flush(timeoutMs?: number): Promise<void> {
    if ((!this.inFlight && this.queue.length === 0) || this.degraded) {
      return;
    }
    const effectiveTimeout = Math.max(0, Math.floor(timeoutMs ?? this.closeTimeoutMs));
    await this.waitForDrainOrTimeout(effectiveTimeout);
  }

  async close(timeoutMs?: number): Promise<void> {
    this.closed = true;
    if ((!this.inFlight && this.queue.length === 0) || this.degraded) {
      if (this.degraded) {
        this.abandonPendingOnClose = true;
        this.abandonQueuedRecords();
        this.activeWriteTimerCtrl?.abort();
        this.activeWriteCtrl?.abort();
      }
      return;
    }
    const effectiveTimeout = Math.max(0, Math.floor(timeoutMs ?? this.closeTimeoutMs));
    await this.waitForDrainOrTimeout(effectiveTimeout);
    if (this.inFlight || this.degraded) {
      this.abandonPendingOnClose = true;
      this.abandonQueuedRecords();
      this.activeWriteTimerCtrl?.abort();
      this.activeWriteCtrl?.abort();
    }
  }

  /** Drops every queued (not yet written) record, counting each one exactly once. */
  private abandonQueuedRecords(): void {
    if (this.queue.length > 0) {
      this.droppedCount += this.queue.length;
    }
    this.queue.length = 0;
    this.resetOverflowWarnState();
  }

  private resetOverflowWarnState(): void {
    this.overflowWarned = false;
    this.lastOverflowWarnAt = null;
  }

  private emitError(error: Error): void {
    try {
      this.onError?.(error);
    } catch {
      // Isolate observer callback errors
    }
  }

  private notifyDrainWaiters(): void {
    if (this.drainWaiters.size === 0) {
      return;
    }
    const waiters = [...this.drainWaiters];
    this.drainWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  private async waitForDrainOrTimeout(timeoutMs: number): Promise<void> {
    if ((!this.inFlight && this.queue.length === 0) || this.degraded) {
      return;
    }
    if (timeoutMs <= 0) {
      return;
    }

    let wakeWaiter: (() => void) | undefined;
    const drainPromise = new Promise<void>((resolve) => {
      wakeWaiter = resolve;
      this.drainWaiters.add(resolve);
    });
    const timerCtrl = new AbortController();
    const timeoutPromise = sleepWithClock(this.clock, timeoutMs, timerCtrl.signal).catch(
      () => undefined,
    );

    try {
      await Promise.race([drainPromise, timeoutPromise]);
    } finally {
      timerCtrl.abort();
      if (wakeWaiter !== undefined) {
        this.drainWaiters.delete(wakeWaiter);
      }
    }
  }

  private scheduleDrain(): void {
    if (this.drainScheduled || this.inFlight || this.degraded) {
      return;
    }
    if (this.queue.length === 0) {
      return;
    }
    this.drainScheduled = true;
    queueMicrotask(() => {
      this.drainScheduled = false;
      void this.drainNext();
    });
  }

  private async performSingleWrite(buf: Buffer, signal: AbortSignal): Promise<void> {
    if (!this.initialized) {
      if (this.writer.init !== undefined) {
        this.currentSize = await this.writer.init(this.filePath, signal);
      } else {
        this.currentSize = 0;
      }
      this.initialized = true;
    }

    if (
      this.writer.rotate !== undefined &&
      this.currentSize > 0 &&
      this.currentSize + buf.byteLength > this.maxFileBytes
    ) {
      await this.writer.rotate(this.filePath, this.maxRotatedFiles, signal);
      this.currentSize = 0;
    }

    await this.writer.append(this.filePath, buf, signal);
    this.currentSize += buf.byteLength;
    this.writtenCount += 1;
  }

  private async drainNext(): Promise<void> {
    if (this.inFlight || this.degraded || this.abandonPendingOnClose) {
      return;
    }

    while (this.queue.length > 0 && !this.degraded && !this.abandonPendingOnClose) {
      const buf = this.queue.shift();
      if (buf === undefined) {
        break;
      }
      if (this.queue.length === 0) {
        // an overflow episode ends only once the queue is fully drained
        this.resetOverflowWarnState();
      }

      this.inFlight = true;
      const writeCtrl = new AbortController();
      const timerCtrl = new AbortController();
      this.activeWriteCtrl = writeCtrl;
      this.activeWriteTimerCtrl = timerCtrl;

      const writeOp = Promise.resolve().then(() => this.performSingleWrite(buf, writeCtrl.signal));
      const settledWrite = writeOp.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      const timeoutOp = sleepWithClock(this.clock, this.writeTimeoutMs, timerCtrl.signal).then(
        () => ({ timedOut: true as const }),
        () => ({ timedOut: false as const }),
      );

      const raceResult = await Promise.race([
        settledWrite.then((res) => ({ kind: 'write' as const, res })),
        timeoutOp.then((res) => ({ kind: 'timeout' as const, res })),
      ]);
      timerCtrl.abort();
      this.activeWriteTimerCtrl = null;

      if (raceResult.kind === 'write') {
        this.activeWriteCtrl = null;
        this.inFlight = false;
        if (!raceResult.res.ok) {
          this.errorCount += 1;
          this.emitError(toError(raceResult.res.error));
        }
        continue;
      }

      // Single write timed out -> enter degraded mode immediately without blocking flush/close or future tool calls
      if (raceResult.res.timedOut) {
        writeCtrl.abort();
        this.degraded = true;
        this.errorCount += 1;
        if (!this.degradedWarned) {
          this.degradedWarned = true;
          this.emitError(
            new Error(
              `Tool audit write timed out after ${this.writeTimeoutMs}ms; entering degraded mode`,
            ),
          );
        }
        this.notifyDrainWaiters();

        // Wait in background for the stuck write to eventually recover or fail (without blocking callers)
        const lateOutcome = await settledWrite;
        this.activeWriteCtrl = null;
        this.inFlight = false;
        this.degraded = false;
        this.degradedWarned = false;
        if (this.queue.length === 0) {
          // an overflow episode ends only once the queue is fully drained
          this.resetOverflowWarnState();
        }
        if (!lateOutcome.ok) {
          this.errorCount += 1;
          this.emitError(toError(lateOutcome.error));
        }
        if (this.abandonPendingOnClose || this.closed) {
          this.abandonQueuedRecords();
          this.notifyDrainWaiters();
          return;
        }
        continue;
      }

      // Timer aborted externally (e.g. close() abandoned wait); await settledWrite cleanly in background
      if (this.abandonPendingOnClose) {
        this.activeWriteCtrl = null;
        this.inFlight = false;
        this.abandonQueuedRecords();
        this.notifyDrainWaiters();
        void settledWrite.then(() => undefined);
        return;
      }
      const lateOutcome = await settledWrite;
      this.activeWriteCtrl = null;
      this.inFlight = false;
      if (!lateOutcome.ok) {
        this.errorCount += 1;
        this.emitError(toError(lateOutcome.error));
      }
    }

    if (this.queue.length === 0 && !this.inFlight) {
      this.notifyDrainWaiters();
    }
  }
}
