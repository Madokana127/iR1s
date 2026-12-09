import { setTimeout as delay } from 'node:timers/promises';

export interface SimClock {
  now(): number;
  monotonicNow?(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

export class SystemClock implements SimClock {
  now(): number {
    return Date.now();
  }

  monotonicNow(): number {
    return performance.now();
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError(signal);
    }
    if (ms <= 0) {
      return;
    }
    await delay(ms, undefined, signal ? { signal } : undefined);
  }
}

interface PendingWaiter {
  id: number;
  wakeAt: number;
  resolve: () => void;
  cleanup: () => void;
}

export class ManualClock implements SimClock {
  private currentTime: number;
  private monotonicTime: number;
  private nextId = 1;
  private readonly waiters: PendingWaiter[] = [];
  public readonly sleepHistory: number[] = [];

  constructor(initialTimeMs = 0) {
    this.currentTime = initialTimeMs;
    this.monotonicTime = initialTimeMs;
  }

  now(): number {
    return this.currentTime;
  }

  monotonicNow(): number {
    return this.monotonicTime;
  }

  get pendingCount(): number {
    return this.waiters.length;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal));
    }

    const duration = Math.max(0, ms);
    this.sleepHistory.push(duration);

    if (duration === 0) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve, reject) => {
      const id = this.nextId;
      this.nextId += 1;
      const wakeAt = this.currentTime + duration;

      const onAbort = (): void => {
        const index = this.waiters.findIndex((item) => item.id === id);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }
        reject(createAbortError(signal));
      };

      const cleanup = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      this.waiters.push({
        id,
        wakeAt,
        resolve,
        cleanup,
      });
    });
  }

  async flush(turns = 32): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  async advanceBy(ms: number): Promise<void> {
    if (ms < 0 || !Number.isFinite(ms)) {
      throw new RangeError(`advanceBy requires a non-negative finite duration, got: ${ms}`);
    }

    const targetTime = this.currentTime + ms;
    await this.flush();

    while (true) {
      const nextIndex = this.findNextWaiterIndex(targetTime);
      if (nextIndex === -1) {
        break;
      }

      const [waiter] = this.waiters.splice(nextIndex, 1);
      if (!waiter) {
        break;
      }

      const prev = this.currentTime;
      this.currentTime = Math.max(this.currentTime, waiter.wakeAt);
      this.monotonicTime += Math.max(0, this.currentTime - prev);
      waiter.cleanup();
      waiter.resolve();
      await this.flush();
    }

    const prevEnd = this.currentTime;
    this.currentTime = Math.max(this.currentTime, targetTime);
    this.monotonicTime += Math.max(0, this.currentTime - prevEnd);
    await this.flush();
  }

  async runAll(): Promise<void> {
    await this.flush();

    while (this.waiters.length > 0) {
      const nextIndex = this.findNextWaiterIndex(Number.POSITIVE_INFINITY);
      if (nextIndex === -1) {
        break;
      }

      const [waiter] = this.waiters.splice(nextIndex, 1);
      if (!waiter) {
        break;
      }

      const prev = this.currentTime;
      this.currentTime = Math.max(this.currentTime, waiter.wakeAt);
      this.monotonicTime += Math.max(0, this.currentTime - prev);
      waiter.cleanup();
      waiter.resolve();
      await this.flush();
    }
  }

  private findNextWaiterIndex(maxWakeAt: number): number {
    let bestIndex = -1;
    let bestWaiter: PendingWaiter | undefined;

    for (let i = 0; i < this.waiters.length; i += 1) {
      const candidate = this.waiters[i];
      if (!candidate || candidate.wakeAt > maxWakeAt) {
        continue;
      }

      if (
        bestWaiter === undefined ||
        candidate.wakeAt < bestWaiter.wakeAt ||
        (candidate.wakeAt === bestWaiter.wakeAt && candidate.id < bestWaiter.id)
      ) {
        bestIndex = i;
        bestWaiter = candidate;
      }
    }

    return bestIndex;
  }
}
