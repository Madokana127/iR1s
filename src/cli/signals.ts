import type { SimClock } from '../adapters/sim/clock.js';

export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const;
export const DEFAULT_STOP_SIGNAL_DEBOUNCE_MS = 1_000;

function readClockMs(clock: SimClock): number {
  return typeof clock.monotonicNow === 'function' ? clock.monotonicNow() : clock.now();
}

export interface StopSignalHandlerOptions {
  readonly clock: SimClock;
  readonly debounceMs?: number;
  readonly isStopping: () => boolean;
  readonly onFirstSignal: (signalName: string) => void;
  readonly onForceExitSignal: (signalName: string) => void;
  readonly forceExit: (code: number) => void;
}

/**
 * Creates an OS signal handler that initiates graceful stop on the first signal,
 * ignores duplicate signals arriving within the debounce window (e.g. wrapper
 * processes like `npx` or `timeout` re-forwarding a terminal signal), and force-exits
 * when a subsequent signal arrives after the window elapses.
 */
export function createStopSignalHandler(
  options: StopSignalHandlerOptions,
): (signalName: string) => void {
  const debounceMs = options.debounceMs ?? DEFAULT_STOP_SIGNAL_DEBOUNCE_MS;
  let firstSignalAtMs: number | null = null;

  return (signalName: string): void => {
    if (!options.isStopping()) {
      firstSignalAtMs = readClockMs(options.clock);
      options.onFirstSignal(signalName);
      return;
    }

    if (firstSignalAtMs !== null) {
      const elapsedMs = readClockMs(options.clock) - firstSignalAtMs;
      if (elapsedMs >= 0 && elapsedMs < debounceMs) {
        return;
      }
    }

    options.onForceExitSignal(signalName);
    options.forceExit(130);
  };
}
