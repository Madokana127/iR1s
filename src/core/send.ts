import { randomUUID } from 'node:crypto';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import type { SendConfig } from '../config/index.js';
import type { Store } from '../store/index.js';
import {
  RejectedError,
  UnknownOutcomeError,
  type PlatformAdapter,
  type SendMessageResult,
  type SendPolicy,
  type SendPolicyQueryContext,
} from './adapter.js';
import { computeBudgetDayKey } from './budget.js';
import type { OutgoingMessage, Platform } from './events.js';

export type SendClock = SimClock;

const RATE_WINDOW_MS = 60_000;
const DEFAULT_STALE_PLAN_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_ACK_TIMEOUT_MS = 15_000;
const MAX_GATE_WAIT_ITERATIONS = 10_000;

export function resolveEffectiveAccountPerMinute(config: SendConfig): number {
  if (!config.safeMode) {
    return config.accountPerMinute;
  }
  if (config.safeModeAccountPerMinute !== undefined) {
    return Math.min(config.accountPerMinute, config.safeModeAccountPerMinute);
  }
  return Math.max(1, Math.floor(config.accountPerMinute * 0.4));
}

export interface PlannedSendSegment {
  readonly message: OutgoingMessage;
  /** Optional simulated typing / spacing delay in ms before this segment is sent (default: 0). */
  readonly delayMs?: number;
}

function normalizeSlotCount(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

function normalizeDeliveredCount(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return fallback;
}

export type LateSegmentSettlement =
  | {
      readonly planId: string;
      readonly groupId: string;
      readonly index: number;
      readonly idempotencyKey: string;
      readonly status: 'confirmed';
      readonly messageId: string;
      readonly timestamp?: number;
      readonly deliveredCount?: number;
    }
  | {
      readonly planId: string;
      readonly groupId: string;
      readonly index: number;
      readonly idempotencyKey: string;
      readonly status: 'rejected';
      readonly reason: string;
      readonly retryable: boolean;
      readonly error: RejectedError;
      readonly deliveredCount?: number;
    }
  | {
      readonly planId: string;
      readonly groupId: string;
      readonly index: number;
      readonly idempotencyKey: string;
      readonly status: 'unknown';
      readonly reason: string;
      readonly error: UnknownOutcomeError;
      readonly deliveredCount?: number;
    };

export interface SendPlanInput {
  readonly planId?: string;
  readonly groupId: string;
  readonly segments: readonly PlannedSendSegment[];
  /** Absolute timestamp in ms after which remaining unsent segments become stale and are discarded. */
  readonly expiresAtMs?: number;
  /** Relative TTL in ms from submission time before the plan becomes stale (default: 30_000). */
  readonly staleAfterMs?: number;
  /**
   * Whether to wait when local account/group minute quota is temporarily full (default: true).
   * If false, rejects immediately with a local rate_limited RejectedError without pausing the account.
   */
  readonly waitForQuota?: boolean;
  /** Optional trigger-bound passive token hint passed to adapter.getSendPolicy(). */
  readonly passiveToken?: string;
  /** Max retries for retryable non-credential, non-rate-limit, non-unknown rejections (default: 1). */
  readonly maxRetryableRejections?: number;
  /** Max retries when adapter raises UnknownOutcomeError with retryable=true (default: 1). */
  readonly maxUnknownRetries?: number;
  /** Delay in ms before retrying a retryable non-rate-limit rejection (default: 250). */
  readonly retryDelayMs?: number;
  /** Optional max time in ms to wait for an already-dispatched adapter ack before settling as unknown. */
  readonly ackTimeoutMs?: number;
  /**
   * Live validity check invoked at plan start, after sleeping, and immediately prior to each
   * adapter send so invalidated/recalled plans never dispatch stale segments.
   */
  readonly validatePlan?: (context?: { readonly idempotencyKey?: string }) => boolean;
  /**
   * Optional async pre-dispatch hook invoked right before reserving send quota and calling
   * `adapter.sendGroupMessage` so M7-3 can evaluate same-topic messages arriving while queued.
   */
  readonly beforeDispatchCheck?: (context?: {
    readonly idempotencyKey?: string;
  }) => Promise<boolean>;
  /**
   * Optional synchronous dirty check evaluated after async daily-slot reservation to detect
   * messages that arrived during quota reservation and trigger a fresh `beforeDispatchCheck`.
   */
  readonly needsPreDispatchRecheck?: () => boolean;
  /** Callback invoked if an abandoned/timed-out adapter send eventually settles later. */
  readonly onLateSegmentSettlement?: (settlement: LateSegmentSettlement) => void;
}

export type SegmentSendOutcome =
  | {
      readonly index: number;
      readonly status: 'confirmed';
      readonly idempotencyKey: string;
      readonly messageId: string;
      readonly timestamp?: number;
      readonly deliveredCount?: number;
    }
  | {
      readonly index: number;
      readonly status: 'rejected';
      readonly idempotencyKey: string;
      readonly reason: string;
      readonly retryable: boolean;
      readonly error: RejectedError;
      readonly deliveredCount?: number;
    }
  | {
      readonly index: number;
      readonly status: 'unknown';
      readonly idempotencyKey: string;
      readonly reason: string;
      readonly error: UnknownOutcomeError;
      readonly deliveredCount?: number;
    }
  | {
      readonly index: number;
      readonly status: 'skipped';
      readonly idempotencyKey: string;
      readonly skipReason: 'cancelled' | 'discarded_stale' | 'aborted_after_previous_failure';
      readonly deliveredCount?: number;
    };

export type SendPlanOverallStatus =
  'confirmed' | 'partial' | 'rejected' | 'unknown' | 'cancelled' | 'discarded_stale';

export interface SendPlanResult {
  readonly planId: string;
  readonly groupId: string;
  readonly status: SendPlanOverallStatus;
  readonly sentCount: number;
  readonly totalCount: number;
  readonly deliveredCount?: number;
  readonly segments: readonly SegmentSendOutcome[];
  readonly failureReason?: string;
}

export interface SubmittedPlanHandle {
  readonly planId: string;
  readonly groupId: string;
  readonly done: Promise<SendPlanResult>;
  cancel(reason?: string): boolean;
  abandon(reason?: string): boolean;
}

export interface SendQuotaStatus {
  readonly accountPerMinute: number;
  readonly accountEffectiveLimit: number;
  readonly accountUsedInWindow: number;
  readonly accountRemaining: number;
  readonly safeMode: boolean;
  readonly groupPerMinute: number;
  readonly groupUsedInWindow: number;
  readonly groupRemaining: number;
  readonly paused: boolean;
  readonly pausedUntilMs: number | null;
  readonly pauseRemainingMs: number;
  readonly sendPolicy: SendPolicy;
  readonly credentialValid: boolean;
  readonly credentialRemainingUses: number | null;
}

export interface DailySendStatus {
  readonly dayKey: string;
  readonly sentCount: number;
  readonly limit: number;
  readonly remaining: number;
  readonly exhausted: boolean;
}

export interface DailySendExhaustedEvent {
  readonly dayKey: string;
  readonly sentCount: number;
  readonly limit: number;
  readonly platform?: Platform;
  readonly groupId?: string;
}

export interface DailySendLedgerOptions {
  readonly store?: Pick<
    Store,
    'getDailySendCount' | 'tryConsumeDailySendSlot' | 'refundDailySendSlot'
  >;
  readonly limit: number;
  readonly dayResetOffsetMinutes?: number;
  readonly clock?: SendClock;
  readonly onExhausted?: (event: DailySendExhaustedEvent) => void;
}

/**
 * Global daily outbound message counter shared across all groups.
 *
 * Counts every real send attempt dispatched toward the platform that was confirmed or has an
 * unknown outcome (each split segment is 1 message; definite `RejectedError` failures are
 * refunded). Persists in Store when available and resets at `dayResetOffsetMinutes`.
 */
export class DailySendLedger {
  private readonly store: DailySendLedgerOptions['store'];
  private readonly limit: number;
  private readonly dayResetOffsetMinutes: number;
  private readonly clock: SendClock;
  private readonly onExhausted: DailySendLedgerOptions['onExhausted'];
  private readonly memoryCounts = new Map<string, number>();
  private lastExhaustedLoggedDayKey: string | null = null;
  private opTail: Promise<void> = Promise.resolve();

  constructor(options: DailySendLedgerOptions) {
    this.store = options.store;
    this.limit = Math.max(1, Math.floor(options.limit));
    this.dayResetOffsetMinutes = options.dayResetOffsetMinutes ?? 480;
    this.clock = options.clock ?? new SystemClock();
    this.onExhausted = options.onExhausted;
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opTail.then(fn, fn);
    this.opTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  getLimit(): number {
    return this.limit;
  }

  getDayKey(nowMs: number = this.clock.now()): string {
    return computeBudgetDayKey(nowMs, this.dayResetOffsetMinutes);
  }

  private notifyExhaustedOnce(
    dayKey: string,
    sentCount: number,
    platform?: Platform,
    groupId?: string,
  ): void {
    if (this.lastExhaustedLoggedDayKey === dayKey) {
      return;
    }
    this.lastExhaustedLoggedDayKey = dayKey;
    try {
      this.onExhausted?.({
        dayKey,
        sentCount,
        limit: this.limit,
        ...(platform !== undefined ? { platform } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
      });
    } catch {
      // Never allow log hook failures to disrupt send scheduling.
    }
  }

  getStatus(params?: {
    nowMs?: number;
    platform?: Platform;
    groupId?: string;
  }): Promise<DailySendStatus> {
    return this.runSerialized(async () => {
      const nowMs = params?.nowMs ?? this.clock.now();
      const dayKey = this.getDayKey(nowMs);
      const sentCount =
        this.store?.getDailySendCount !== undefined
          ? await this.store.getDailySendCount(dayKey)
          : (this.memoryCounts.get(dayKey) ?? 0);
      const exhausted = sentCount >= this.limit;
      if (exhausted) {
        this.notifyExhaustedOnce(dayKey, sentCount, params?.platform, params?.groupId);
      }
      return {
        dayKey,
        sentCount,
        limit: this.limit,
        remaining: Math.max(0, this.limit - sentCount),
        exhausted,
      };
    });
  }

  async isExhausted(params?: {
    nowMs?: number;
    platform?: Platform;
    groupId?: string;
  }): Promise<boolean> {
    const status = await this.getStatus(params);
    return status.exhausted;
  }

  tryConsumeSlot(params?: {
    nowMs?: number;
    platform?: Platform;
    groupId?: string;
    count?: number;
  }): Promise<{
    readonly allowed: boolean;
    readonly dayKey: string;
    readonly sentCount: number;
    readonly limit: number;
  }> {
    return this.runSerialized(async () => {
      const nowMs = params?.nowMs ?? this.clock.now();
      const dayKey = this.getDayKey(nowMs);
      const count = normalizeSlotCount(params?.count, 1);
      let allowed: boolean;
      let sentCount: number;

      if (this.store?.tryConsumeDailySendSlot !== undefined) {
        const res = await this.store.tryConsumeDailySendSlot({
          dayKey,
          limit: this.limit,
          timestamp: nowMs,
          count,
        });
        allowed = res.allowed;
        sentCount = res.sentCount;
      } else {
        const current = this.memoryCounts.get(dayKey) ?? 0;
        if (current + count > this.limit) {
          allowed = false;
          sentCount = current;
        } else {
          sentCount = current + count;
          if (count > 0) {
            this.memoryCounts.set(dayKey, sentCount);
          }
          allowed = true;
        }
      }

      if (sentCount >= this.limit) {
        this.notifyExhaustedOnce(dayKey, sentCount, params?.platform, params?.groupId);
      }

      return {
        allowed,
        dayKey,
        sentCount,
        limit: this.limit,
      };
    });
  }

  recordConfirmedSlots(
    dayKey: string,
    count: number,
    params?: { nowMs?: number; platform?: Platform; groupId?: string },
  ): Promise<void> {
    const extraCount = normalizeSlotCount(count, 0);
    if (extraCount === 0) {
      return Promise.resolve();
    }
    return this.runSerialized(async () => {
      const nowMs = params?.nowMs ?? this.clock.now();
      let sentCount: number;
      if (this.store?.tryConsumeDailySendSlot !== undefined) {
        const res = await this.store.tryConsumeDailySendSlot({
          dayKey,
          limit: Number.MAX_SAFE_INTEGER,
          timestamp: nowMs,
          count: extraCount,
        });
        sentCount = res.sentCount;
      } else {
        sentCount = (this.memoryCounts.get(dayKey) ?? 0) + extraCount;
        this.memoryCounts.set(dayKey, sentCount);
      }
      if (sentCount >= this.limit) {
        this.notifyExhaustedOnce(dayKey, sentCount, params?.platform, params?.groupId);
      }
    });
  }

  refundSlot(dayKey: string, nowMs: number = this.clock.now(), count = 1): Promise<void> {
    const refundCount = normalizeSlotCount(count, 1);
    if (refundCount === 0) {
      return Promise.resolve();
    }
    return this.runSerialized(async () => {
      if (this.store?.refundDailySendSlot !== undefined) {
        await this.store.refundDailySendSlot({ dayKey, timestamp: nowMs, count: refundCount });
        return;
      }
      const current = this.memoryCounts.get(dayKey) ?? 0;
      if (current > 0) {
        this.memoryCounts.set(dayKey, Math.max(0, current - refundCount));
      }
    });
  }
}

export interface SendSchedulerOptions {
  adapter: Pick<
    PlatformAdapter,
    'platform' | 'selfUserId' | 'sendGroupMessage' | 'getSendPolicy' | 'countOutboundSubMessages'
  >;
  config: SendConfig;
  clock?: SendClock;
  idGenerator?: () => string;
  defaultStalePlanMs?: number;
  dailySendLedger?: DailySendLedger;
}

interface ActivePlanEntry {
  readonly planId: string;
  readonly groupId: string;
  readonly expiresAtMs: number;
  readonly controller: AbortController;
  readonly abandonController: AbortController;
  readonly passiveToken?: string;
  readonly validatePlan?: (context?: { readonly idempotencyKey?: string }) => boolean;
  readonly beforeDispatchCheck?: (context?: {
    readonly idempotencyKey?: string;
  }) => Promise<boolean>;
  readonly needsPreDispatchRecheck?: () => boolean;
  abortMode: 'none' | 'cancelled' | 'discarded_stale';
  abortReason?: string;
  abandoned: boolean;
  abandonReason?: string;
  settled: boolean;
}

function pruneSlidingWindow(timestamps: number[], nowMs: number): void {
  const cutoffExclusive = nowMs - RATE_WINDOW_MS;
  let removeCount = 0;
  while (removeCount < timestamps.length && (timestamps[removeCount] ?? 0) <= cutoffExclusive) {
    removeCount += 1;
  }
  if (removeCount > 0) {
    timestamps.splice(0, removeCount);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isPassiveCredentialValid(
  policy: SendPolicy,
  nowMs: number,
  requiredUses = 1,
): {
  valid: boolean;
  token?: string;
  remainingUses: number | null;
  reason?: string;
} {
  const neededUses = Math.max(1, Math.floor(requiredUses));
  if (policy.mode === 'free') {
    const passiveToken = policy.passiveToken;
    if (
      passiveToken !== undefined &&
      passiveToken !== null &&
      passiveToken.token.length > 0 &&
      passiveToken.expiresAt > nowMs &&
      (passiveToken.remainingUses === undefined || passiveToken.remainingUses >= neededUses)
    ) {
      return {
        valid: true,
        token: passiveToken.token,
        remainingUses: passiveToken.remainingUses ?? null,
      };
    }
    return { valid: true, remainingUses: null };
  }
  const passiveToken = policy.passiveToken;
  if (passiveToken === undefined || passiveToken === null || passiveToken.token.length === 0) {
    return {
      valid: false,
      remainingUses: 0,
      reason: 'Passive-only mode requires a passiveReplyToken, but none is available',
    };
  }
  if (passiveToken.expiresAt <= nowMs) {
    return {
      valid: false,
      remainingUses: 0,
      reason: 'Passive-only reply token is expired',
    };
  }
  if (passiveToken.remainingUses !== undefined && passiveToken.remainingUses < neededUses) {
    return {
      valid: false,
      remainingUses: passiveToken.remainingUses,
      reason:
        neededUses > 1 && passiveToken.remainingUses > 0
          ? `Passive-only reply token has insufficient remaining uses (need ${neededUses}, remaining ${passiveToken.remainingUses})`
          : 'Passive-only reply token has no remaining uses',
    };
  }
  return {
    valid: true,
    token: passiveToken.token,
    remainingUses: passiveToken.remainingUses ?? null,
  };
}

/**
 * Three-tier send scheduler enforcing:
 * 1) Account-wide rate limits across all groups (plus lower cap in safeMode)
 * 2) Per-group rate limits
 * 3) Adapter SendPolicy & expiring passive-reply credentials (rejects immediately without retry)
 *
 * Also handles 3-state send results (confirmed / rejected / unknown without retry),
 * rate-limit / risk-control pauses with stale plan eviction, per-segment stable idempotency keys,
 * and plan cancellation.
 */
export class SendScheduler {
  private readonly adapter: SendSchedulerOptions['adapter'];
  private readonly config: SendConfig;
  private readonly clock: SendClock;
  private readonly idGenerator: () => string;
  private readonly defaultStalePlanMs: number;
  private readonly dailySendLedger: DailySendLedger;

  private readonly accountTimestamps: number[] = [];
  private readonly groupTimestamps = new Map<string, number[]>();
  private readonly groupQueueTail = new Map<string, Promise<void>>();
  private readonly activePlans = new Map<string, ActivePlanEntry>();

  private pausedUntilMs: number | null = null;
  private stopped = false;

  constructor(options: SendSchedulerOptions) {
    this.adapter = options.adapter;
    this.config = options.config;
    this.clock = options.clock ?? new SystemClock();
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.defaultStalePlanMs = options.defaultStalePlanMs ?? DEFAULT_STALE_PLAN_MS;
    this.dailySendLedger =
      options.dailySendLedger ??
      new DailySendLedger({
        limit: options.config.dailyMaxMessages,
        clock: this.clock,
      });
  }

  getDailySendLedger(): DailySendLedger {
    return this.dailySendLedger;
  }

  countSegmentSubMessages(message: OutgoingMessage, groupId?: string): number {
    return this.estimateSubMessageCount(message, groupId) ?? 1;
  }

  private estimateSubMessageCount(message: OutgoingMessage, groupId?: string): number | undefined {
    if (this.adapter.countOutboundSubMessages === undefined) {
      return undefined;
    }
    try {
      const raw = this.adapter.countOutboundSubMessages(message, groupId);
      return normalizeSlotCount(raw, 0);
    } catch {
      return 0;
    }
  }

  getEffectiveAccountPerMinute(): number {
    return resolveEffectiveAccountPerMinute(this.config);
  }

  getQuotaStatus(groupId: string, context?: SendPolicyQueryContext): SendQuotaStatus {
    const nowMs = this.clock.now();
    pruneSlidingWindow(this.accountTimestamps, nowMs);
    const groupBucket = this.groupTimestamps.get(groupId);
    if (groupBucket !== undefined) {
      pruneSlidingWindow(groupBucket, nowMs);
    }

    const accountEffectiveLimit = this.getEffectiveAccountPerMinute();
    const accountUsedInWindow = this.accountTimestamps.length;
    const groupUsedInWindow = groupBucket?.length ?? 0;

    const pauseRemainingMs =
      this.pausedUntilMs !== null ? Math.max(0, this.pausedUntilMs - nowMs) : 0;
    const paused = pauseRemainingMs > 0;
    if (!paused) {
      this.pausedUntilMs = null;
    }

    const policy = this.readSendPolicy(groupId, context);
    const cred = isPassiveCredentialValid(policy, nowMs);

    return {
      accountPerMinute: this.config.accountPerMinute,
      accountEffectiveLimit,
      accountUsedInWindow,
      accountRemaining: Math.max(0, accountEffectiveLimit - accountUsedInWindow),
      safeMode: this.config.safeMode,
      groupPerMinute: this.config.groupPerMinute,
      groupUsedInWindow,
      groupRemaining: Math.max(0, this.config.groupPerMinute - groupUsedInWindow),
      paused,
      pausedUntilMs: paused ? this.pausedUntilMs : null,
      pauseRemainingMs,
      sendPolicy: policy,
      credentialValid: cred.valid,
      credentialRemainingUses: cred.remainingUses,
    };
  }

  submitPlan(input: SendPlanInput): SubmittedPlanHandle {
    const planId = input.planId ?? this.idGenerator();
    const nowMs = this.clock.now();
    const expiresAtMs =
      input.expiresAtMs ??
      nowMs + (input.staleAfterMs !== undefined ? input.staleAfterMs : this.defaultStalePlanMs);

    const entry: ActivePlanEntry = {
      planId,
      groupId: input.groupId,
      expiresAtMs,
      controller: new AbortController(),
      abandonController: new AbortController(),
      ...(input.passiveToken !== undefined ? { passiveToken: input.passiveToken } : {}),
      ...(input.validatePlan !== undefined ? { validatePlan: input.validatePlan } : {}),
      ...(input.beforeDispatchCheck !== undefined
        ? { beforeDispatchCheck: input.beforeDispatchCheck }
        : {}),
      ...(input.needsPreDispatchRecheck !== undefined
        ? { needsPreDispatchRecheck: input.needsPreDispatchRecheck }
        : {}),
      abortMode: 'none',
      abandoned: false,
      settled: false,
    };

    if (this.stopped) {
      return {
        planId,
        groupId: input.groupId,
        done: Promise.resolve(
          this.buildImmediateCancelledResult(planId, input, 'scheduler_stopped'),
        ),
        cancel: () => false,
        abandon: () => false,
      };
    }

    this.activePlans.set(planId, entry);

    const previousTail = this.groupQueueTail.get(input.groupId) ?? Promise.resolve();
    const donePromise = previousTail
      .catch(() => undefined)
      .then(() => this.executePlan(entry, input))
      .finally(() => {
        entry.settled = true;
        this.activePlans.delete(planId);
        if (this.groupQueueTail.get(input.groupId) === tailMarker) {
          this.groupQueueTail.delete(input.groupId);
        }
      });

    const tailMarker = donePromise.then(
      () => undefined,
      () => undefined,
    );
    this.groupQueueTail.set(input.groupId, tailMarker);

    return {
      planId,
      groupId: input.groupId,
      done: donePromise,
      cancel: (reason?: string) => this.cancelPlan(planId, reason),
      abandon: (reason?: string) => this.abandonPlan(planId, reason),
    };
  }

  cancelPlan(planId: string, reason = 'cancelled_by_caller'): boolean {
    const entry = this.activePlans.get(planId);
    if (entry === undefined || entry.settled || entry.abortMode !== 'none') {
      return false;
    }
    entry.abortMode = 'cancelled';
    entry.abortReason = reason;
    entry.controller.abort();
    return true;
  }

  abandonPlan(planId: string, reason = 'abandoned_by_caller'): boolean {
    const entry = this.activePlans.get(planId);
    if (entry === undefined || entry.settled || entry.abandoned) {
      return false;
    }
    entry.abandoned = true;
    entry.abandonReason = reason;
    if (entry.abortMode === 'none') {
      entry.abortMode = 'cancelled';
      entry.abortReason = reason;
    }
    entry.controller.abort();
    entry.abandonController.abort();
    return true;
  }

  cancelGroup(groupId: string, reason = 'group_cancelled'): number {
    let count = 0;
    for (const entry of this.activePlans.values()) {
      if (entry.groupId === groupId && !entry.settled && entry.abortMode === 'none') {
        entry.abortMode = 'cancelled';
        entry.abortReason = reason;
        entry.controller.abort();
        count += 1;
      }
    }
    return count;
  }

  abandonGroup(groupId: string, reason = 'group_abandoned'): number {
    let count = 0;
    for (const entry of this.activePlans.values()) {
      if (entry.groupId === groupId && !entry.settled && !entry.abandoned) {
        if (this.abandonPlan(entry.planId, reason)) {
          count += 1;
        }
      }
    }
    return count;
  }

  stop(): void {
    this.stopped = true;
    for (const entry of this.activePlans.values()) {
      if (!entry.settled) {
        this.abandonPlan(entry.planId, 'scheduler_stopped');
      }
    }
  }

  private readSendPolicy(groupId: string, context?: SendPolicyQueryContext): SendPolicy {
    return this.adapter.getSendPolicy?.(groupId, context) ?? { mode: 'free' };
  }

  private buildImmediateCancelledResult(
    planId: string,
    input: SendPlanInput,
    reason: string,
  ): SendPlanResult {
    return {
      planId,
      groupId: input.groupId,
      status: 'cancelled',
      sentCount: 0,
      totalCount: input.segments.length,
      deliveredCount: 0,
      segments: input.segments.map((seg, index) => ({
        index,
        status: 'skipped',
        idempotencyKey: seg.message.idempotencyKey ?? `${planId}:${index}`,
        skipReason: 'cancelled',
      })),
      failureReason: reason,
    };
  }

  private evictStalePlansOnRateLimit(pausedUntilMs: number, excludePlanId?: string): void {
    for (const entry of this.activePlans.values()) {
      if (entry.planId === excludePlanId || entry.settled || entry.abortMode !== 'none') {
        continue;
      }
      if (entry.expiresAtMs <= pausedUntilMs) {
        entry.abortMode = 'discarded_stale';
        entry.abortReason = 'rate_limit_pause';
        entry.controller.abort();
      }
    }
  }

  private isPlanValid(entry: ActivePlanEntry, idempotencyKey?: string): boolean {
    if (entry.abortMode !== 'none' || entry.abandoned || this.stopped) {
      return false;
    }
    if (entry.validatePlan !== undefined) {
      try {
        const valid =
          idempotencyKey !== undefined
            ? entry.validatePlan({ idempotencyKey })
            : entry.validatePlan();
        if (!valid) {
          entry.abortMode = 'cancelled';
          entry.abortReason = 'plan_invalidated';
          return false;
        }
      } catch {
        entry.abortMode = 'cancelled';
        entry.abortReason = 'plan_validation_error';
        return false;
      }
    }
    return true;
  }

  private resolveAbortSkipReason(entry: ActivePlanEntry): 'cancelled' | 'discarded_stale' {
    return entry.abortMode === 'discarded_stale' ? 'discarded_stale' : 'cancelled';
  }

  private async sleepAbortable(
    ms: number,
    entry: ActivePlanEntry,
    idempotencyKey?: string,
  ): Promise<boolean> {
    if (ms <= 0) {
      return this.isPlanValid(entry, idempotencyKey);
    }
    if (!this.isPlanValid(entry, idempotencyKey)) {
      return false;
    }
    try {
      await this.clock.sleep(ms, entry.controller.signal);
      return this.isPlanValid(entry, idempotencyKey);
    } catch (error: unknown) {
      if (isAbortError(error) || entry.controller.signal.aborted) {
        return false;
      }
      throw error;
    }
  }

  private awaitAdapterSend(params: {
    entry: ActivePlanEntry;
    segmentIndex: number;
    idempotencyKey: string;
    outgoing: OutgoingMessage;
    ackTimeoutMs: number;
    onLateSegmentSettlement?: (settlement: LateSegmentSettlement) => void;
  }): Promise<
    | { readonly kind: 'settled'; readonly result: SendMessageResult }
    | { readonly kind: 'rejected'; readonly error: unknown }
    | { readonly kind: 'timed_out'; readonly error: UnknownOutcomeError }
  > {
    const { entry, segmentIndex, idempotencyKey, outgoing, ackTimeoutMs, onLateSegmentSettlement } =
      params;

    let adapterPromise: Promise<SendMessageResult>;
    try {
      adapterPromise = this.adapter.sendGroupMessage(entry.groupId, outgoing);
    } catch (syncError: unknown) {
      return Promise.resolve({ kind: 'rejected', error: syncError });
    }

    return new Promise((resolve) => {
      let resolved = false;
      const ackController = new AbortController();

      const cleanup = (): void => {
        ackController.abort();
        entry.abandonController.signal.removeEventListener('abort', onAbandon);
      };

      const finishTimedOut = (reason: string): void => {
        if (resolved) {
          return;
        }
        resolved = true;
        cleanup();
        resolve({
          kind: 'timed_out',
          error: new UnknownOutcomeError({
            reason,
            message: `Message send outcome is unknown (${reason})`,
          }),
        });
      };

      const onAbandon = (): void => {
        finishTimedOut(entry.abandonReason ?? 'abandoned');
      };

      if (entry.abandonController.signal.aborted) {
        onAbandon();
      } else {
        entry.abandonController.signal.addEventListener('abort', onAbandon, { once: true });
      }

      if (!resolved) {
        void this.clock
          .sleep(ackTimeoutMs, ackController.signal)
          .then(() => {
            finishTimedOut('ack_timeout');
          })
          .catch(() => {
            // Aborted cleanly when adapter settled or abandoned.
          });
      }

      void adapterPromise.then(
        (res) => {
          if (!resolved) {
            resolved = true;
            cleanup();
            resolve({ kind: 'settled', result: res });
            return;
          }
          try {
            onLateSegmentSettlement?.({
              planId: entry.planId,
              groupId: entry.groupId,
              index: segmentIndex,
              idempotencyKey,
              status: 'confirmed',
              messageId: res.messageId,
              ...(res.timestamp !== undefined ? { timestamp: res.timestamp } : {}),
              ...(res.deliveredCount !== undefined
                ? { deliveredCount: normalizeDeliveredCount(res.deliveredCount, 1) }
                : {}),
            });
          } catch {
            // Never surface callback errors as unhandled promise rejections.
          }
        },
        (err: unknown) => {
          if (!resolved) {
            resolved = true;
            cleanup();
            resolve({ kind: 'rejected', error: err });
            return;
          }
          try {
            if (err instanceof RejectedError) {
              onLateSegmentSettlement?.({
                planId: entry.planId,
                groupId: entry.groupId,
                index: segmentIndex,
                idempotencyKey,
                status: 'rejected',
                reason: err.reason,
                retryable: err.retryable,
                error: err,
                ...(err.deliveredCount !== undefined ? { deliveredCount: err.deliveredCount } : {}),
              });
            } else if (err instanceof UnknownOutcomeError) {
              onLateSegmentSettlement?.({
                planId: entry.planId,
                groupId: entry.groupId,
                index: segmentIndex,
                idempotencyKey,
                status: 'unknown',
                reason: err.reason,
                error: err,
                ...(err.deliveredCount !== undefined ? { deliveredCount: err.deliveredCount } : {}),
              });
            } else {
              const wrapped = new UnknownOutcomeError({
                reason: 'unexpected_error',
                message: err instanceof Error ? err.message : String(err),
                cause: err,
              });
              onLateSegmentSettlement?.({
                planId: entry.planId,
                groupId: entry.groupId,
                index: segmentIndex,
                idempotencyKey,
                status: 'unknown',
                reason: wrapped.reason,
                error: wrapped,
              });
            }
          } catch {
            // Never surface callback errors as unhandled promise rejections.
          }
        },
      );
    });
  }

  private async acquireSendAttemptGate(params: {
    entry: ActivePlanEntry;
    segmentIndex: number;
    idempotencyKey: string;
    plannedPassiveToken?: string;
    requiredPassiveUses: number;
    slotsToReserve: number;
    confirmedInSegment: number;
    retainedUncertainInSegment: number;
    waitForQuota: boolean;
    sentCount: number;
    totalCount: number;
    totalDeliveredCount: number;
    outcomes: SegmentSendOutcome[];
    fillRemainingSkipped: (
      startIndex: number,
      reason: 'cancelled' | 'discarded_stale' | 'aborted_after_previous_failure',
      partialDeliveredForStart?: number,
    ) => void;
  }): Promise<
    | {
        ready: true;
        sendNowMs: number;
        dailySlotDayKey: string;
        reservedDailySlots: number;
        passiveToken?: string;
      }
    | { ready: false; result: SendPlanResult }
  > {
    const {
      entry,
      segmentIndex,
      idempotencyKey,
      plannedPassiveToken,
      requiredPassiveUses,
      slotsToReserve,
      confirmedInSegment,
      retainedUncertainInSegment,
      waitForQuota,
      sentCount,
      totalCount,
      totalDeliveredCount,
      outcomes,
      fillRemainingSkipped,
    } = params;
    const nonSettledSegmentDelivered = confirmedInSegment + retainedUncertainInSegment;
    const nonSettledPlanDelivered = totalDeliveredCount + retainedUncertainInSegment;
    const hasAnyDelivery = sentCount > 0 || nonSettledPlanDelivered > 0;

    let gateIterations = 0;
    while (true) {
      gateIterations += 1;
      if (gateIterations > MAX_GATE_WAIT_ITERATIONS) {
        throw new Error(
          `SendScheduler.acquireSendAttemptGate exceeded maximum iterations (${MAX_GATE_WAIT_ITERATIONS})`,
        );
      }
      const nowMs = this.clock.now();
      if (!this.isPlanValid(entry, idempotencyKey)) {
        const skipReason = this.resolveAbortSkipReason(entry);
        fillRemainingSkipped(segmentIndex, skipReason, nonSettledSegmentDelivered);
        return {
          ready: false,
          result: {
            planId: entry.planId,
            groupId: entry.groupId,
            status: skipReason,
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
          },
        };
      }

      if (nowMs >= entry.expiresAtMs) {
        fillRemainingSkipped(segmentIndex, 'discarded_stale', nonSettledSegmentDelivered);
        return {
          ready: false,
          result: {
            planId: entry.planId,
            groupId: entry.groupId,
            status: hasAnyDelivery ? 'partial' : 'discarded_stale',
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            failureReason: 'expired',
          },
        };
      }

      if (this.pausedUntilMs !== null && nowMs < this.pausedUntilMs) {
        if (!waitForQuota || entry.expiresAtMs <= this.pausedUntilMs) {
          fillRemainingSkipped(segmentIndex, 'discarded_stale', nonSettledSegmentDelivered);
          return {
            ready: false,
            result: {
              planId: entry.planId,
              groupId: entry.groupId,
              status: hasAnyDelivery ? 'partial' : 'discarded_stale',
              sentCount,
              totalCount,
              deliveredCount: nonSettledPlanDelivered,
              segments: outcomes,
              failureReason: 'rate_limit_pause',
            },
          };
        }
        const ok = await this.sleepAbortable(this.pausedUntilMs - nowMs, entry, idempotencyKey);
        if (!ok) {
          const skipReason = this.resolveAbortSkipReason(entry);
          fillRemainingSkipped(segmentIndex, skipReason, nonSettledSegmentDelivered);
          return {
            ready: false,
            result: {
              planId: entry.planId,
              groupId: entry.groupId,
              status: skipReason,
              sentCount,
              totalCount,
              deliveredCount: nonSettledPlanDelivered,
              segments: outcomes,
              ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
            },
          };
        }
        continue;
      }

      // Layer 3: credential check (passive-only must reject immediately without sleeping or retrying)
      const effectivePassiveToken = plannedPassiveToken ?? entry.passiveToken;
      const policy = this.readSendPolicy(entry.groupId, {
        idempotencyKey,
        ...(effectivePassiveToken !== undefined ? { passiveToken: effectivePassiveToken } : {}),
      });
      const cred = isPassiveCredentialValid(policy, nowMs, requiredPassiveUses);
      if (!cred.valid) {
        const credErr = new RejectedError({
          reason: 'invalid_passive_token',
          retryable: false,
          message: cred.reason ?? 'Invalid passive reply token',
          ...(nonSettledSegmentDelivered > 0 ? { deliveredCount: nonSettledSegmentDelivered } : {}),
        });
        outcomes.push({
          index: segmentIndex,
          status: 'rejected',
          idempotencyKey,
          reason: credErr.reason,
          retryable: false,
          error: credErr,
          ...(nonSettledSegmentDelivered > 0 ? { deliveredCount: nonSettledSegmentDelivered } : {}),
        });
        fillRemainingSkipped(segmentIndex + 1, 'aborted_after_previous_failure');
        return {
          ready: false,
          result: {
            planId: entry.planId,
            groupId: entry.groupId,
            status: hasAnyDelivery ? 'partial' : 'rejected',
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            failureReason: credErr.reason,
          },
        };
      }

      // Layers 1 & 2: account + per-group sliding windows
      pruneSlidingWindow(this.accountTimestamps, nowMs);
      let groupBucket = this.groupTimestamps.get(entry.groupId);
      if (groupBucket === undefined) {
        groupBucket = [];
        this.groupTimestamps.set(entry.groupId, groupBucket);
      }
      pruneSlidingWindow(groupBucket, nowMs);

      const accountLimit = this.getEffectiveAccountPerMinute();
      const accountFull = this.accountTimestamps.length >= accountLimit;
      const groupFull = groupBucket.length >= this.config.groupPerMinute;

      if (!accountFull && !groupFull) {
        if (entry.beforeDispatchCheck !== undefined) {
          let preOk: boolean;
          try {
            preOk = await entry.beforeDispatchCheck({ idempotencyKey });
          } catch {
            preOk = false;
          }
          if (!preOk) {
            if (entry.abortMode === 'none') {
              entry.abortMode = 'cancelled';
              entry.abortReason = entry.abortReason ?? 'pre_send_cancelled';
            }
            const skipReason = this.resolveAbortSkipReason(entry);
            fillRemainingSkipped(segmentIndex, skipReason, nonSettledSegmentDelivered);
            return {
              ready: false,
              result: {
                planId: entry.planId,
                groupId: entry.groupId,
                status: skipReason,
                sentCount,
                totalCount,
                deliveredCount: nonSettledPlanDelivered,
                segments: outcomes,
                ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
              },
            };
          }
          if (!this.isPlanValid(entry, idempotencyKey)) {
            const skipReason = this.resolveAbortSkipReason(entry);
            fillRemainingSkipped(segmentIndex, skipReason, nonSettledSegmentDelivered);
            return {
              ready: false,
              result: {
                planId: entry.planId,
                groupId: entry.groupId,
                status: skipReason,
                sentCount,
                totalCount,
                deliveredCount: nonSettledPlanDelivered,
                segments: outcomes,
                ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
              },
            };
          }
          const postCheckNow = this.clock.now();
          if (postCheckNow >= entry.expiresAtMs) {
            fillRemainingSkipped(segmentIndex, 'discarded_stale', nonSettledSegmentDelivered);
            return {
              ready: false,
              result: {
                planId: entry.planId,
                groupId: entry.groupId,
                status: hasAnyDelivery ? 'partial' : 'discarded_stale',
                sentCount,
                totalCount,
                deliveredCount: nonSettledPlanDelivered,
                segments: outcomes,
                failureReason: 'expired',
              },
            };
          }
          if (this.pausedUntilMs !== null && postCheckNow < this.pausedUntilMs) {
            continue;
          }
          pruneSlidingWindow(this.accountTimestamps, postCheckNow);
          pruneSlidingWindow(groupBucket, postCheckNow);
          if (
            this.accountTimestamps.length >= accountLimit ||
            groupBucket.length >= this.config.groupPerMinute
          ) {
            continue;
          }
        }

        const slotNowMs = this.clock.now();
        // Reserve global daily send slot(s) atomically across concurrent groups BEFORE consuming per-minute slots.
        const dailySlot = await this.dailySendLedger.tryConsumeSlot({
          nowMs: slotNowMs,
          platform: this.adapter.platform,
          groupId: entry.groupId,
          count: slotsToReserve,
        });
        if (!dailySlot.allowed) {
          const dailyErr = new RejectedError({
            reason: 'daily_send_limit',
            retryable: false,
            message: `已达到全局每日发送条数上限 (${dailySlot.limit} 条/天)`,
            ...(nonSettledSegmentDelivered > 0
              ? { deliveredCount: nonSettledSegmentDelivered }
              : {}),
          });
          outcomes.push({
            index: segmentIndex,
            status: 'rejected',
            idempotencyKey,
            reason: dailyErr.reason,
            retryable: false,
            error: dailyErr,
            ...(nonSettledSegmentDelivered > 0
              ? { deliveredCount: nonSettledSegmentDelivered }
              : {}),
          });
          fillRemainingSkipped(segmentIndex + 1, 'aborted_after_previous_failure');
          return {
            ready: false,
            result: {
              planId: entry.planId,
              groupId: entry.groupId,
              status: hasAnyDelivery ? 'partial' : 'rejected',
              sentCount,
              totalCount,
              deliveredCount: nonSettledPlanDelivered,
              segments: outcomes,
              failureReason: dailyErr.reason,
            },
          };
        }

        // Re-check live plan validity right before consuming per-minute quota and dispatching to adapter
        if (!this.isPlanValid(entry, idempotencyKey)) {
          await this.dailySendLedger.refundSlot(dailySlot.dayKey, this.clock.now(), slotsToReserve);
          const skipReason = this.resolveAbortSkipReason(entry);
          fillRemainingSkipped(segmentIndex, skipReason, nonSettledSegmentDelivered);
          return {
            ready: false,
            result: {
              planId: entry.planId,
              groupId: entry.groupId,
              status: skipReason,
              sentCount,
              totalCount,
              deliveredCount: nonSettledPlanDelivered,
              segments: outcomes,
              ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
            },
          };
        }
        if (entry.needsPreDispatchRecheck?.() === true) {
          await this.dailySendLedger.refundSlot(dailySlot.dayKey, this.clock.now(), slotsToReserve);
          continue;
        }
        // Consume quota slot synchronously before yielding to adapter call
        const dispatchNowMs = this.clock.now();
        this.accountTimestamps.push(dispatchNowMs);
        groupBucket.push(dispatchNowMs);
        return {
          ready: true,
          sendNowMs: dispatchNowMs,
          dailySlotDayKey: dailySlot.dayKey,
          reservedDailySlots: slotsToReserve,
          ...(cred.token !== undefined ? { passiveToken: cred.token } : {}),
        };
      }

      const accountNextMs = accountFull
        ? (this.accountTimestamps[0] ?? nowMs) + RATE_WINDOW_MS
        : nowMs;
      const groupNextMs = groupFull ? (groupBucket[0] ?? nowMs) + RATE_WINDOW_MS : nowMs;
      const nextSlotMs = Math.max(accountNextMs, groupNextMs);
      const waitMs = Math.max(1, nextSlotMs - nowMs);

      if (!waitForQuota) {
        const localLimitErr = new RejectedError({
          reason: 'rate_limited',
          retryable: true,
          retryAfterMs: waitMs,
          message: accountFull
            ? `Account rate limit reached (${accountLimit}/min)`
            : `Group rate limit reached (${this.config.groupPerMinute}/min)`,
          ...(nonSettledSegmentDelivered > 0 ? { deliveredCount: nonSettledSegmentDelivered } : {}),
        });
        outcomes.push({
          index: segmentIndex,
          status: 'rejected',
          idempotencyKey,
          reason: localLimitErr.reason,
          retryable: true,
          error: localLimitErr,
          ...(nonSettledSegmentDelivered > 0 ? { deliveredCount: nonSettledSegmentDelivered } : {}),
        });
        fillRemainingSkipped(segmentIndex + 1, 'aborted_after_previous_failure');
        return {
          ready: false,
          result: {
            planId: entry.planId,
            groupId: entry.groupId,
            status: hasAnyDelivery ? 'partial' : 'rejected',
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            failureReason: localLimitErr.reason,
          },
        };
      }

      if (nextSlotMs >= entry.expiresAtMs) {
        fillRemainingSkipped(segmentIndex, 'discarded_stale', nonSettledSegmentDelivered);
        return {
          ready: false,
          result: {
            planId: entry.planId,
            groupId: entry.groupId,
            status: hasAnyDelivery ? 'partial' : 'discarded_stale',
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            failureReason: 'quota_wait_exceeds_expiry',
          },
        };
      }

      const ok = await this.sleepAbortable(waitMs, entry, idempotencyKey);
      if (!ok) {
        const skipReason = this.resolveAbortSkipReason(entry);
        fillRemainingSkipped(segmentIndex, skipReason, nonSettledSegmentDelivered);
        return {
          ready: false,
          result: {
            planId: entry.planId,
            groupId: entry.groupId,
            status: skipReason,
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
          },
        };
      }
    }
  }

  private async executePlan(entry: ActivePlanEntry, input: SendPlanInput): Promise<SendPlanResult> {
    const outcomes: SegmentSendOutcome[] = [];
    const totalCount = input.segments.length;
    let sentCount = 0;
    let totalDeliveredCount = 0;

    if (totalCount === 0) {
      return {
        planId: entry.planId,
        groupId: entry.groupId,
        status: entry.abortMode === 'none' ? 'confirmed' : entry.abortMode,
        sentCount: 0,
        totalCount: 0,
        deliveredCount: 0,
        segments: [],
      };
    }

    const fillRemainingSkipped = (
      startIndex: number,
      skipReason: 'cancelled' | 'discarded_stale' | 'aborted_after_previous_failure',
      partialDeliveredForStart = 0,
    ): void => {
      for (let j = startIndex; j < totalCount; j += 1) {
        const seg = input.segments[j];
        const partial = j === startIndex ? partialDeliveredForStart : 0;
        outcomes.push({
          index: j,
          status: 'skipped',
          idempotencyKey: seg?.message.idempotencyKey ?? `${entry.planId}:${j}`,
          skipReason,
          ...(partial > 0 ? { deliveredCount: partial } : {}),
        });
      }
    };

    const initialNow = this.clock.now();
    if (!this.isPlanValid(entry)) {
      const skipReason = this.resolveAbortSkipReason(entry);
      fillRemainingSkipped(0, skipReason);
      return {
        planId: entry.planId,
        groupId: entry.groupId,
        status: skipReason,
        sentCount: 0,
        totalCount,
        deliveredCount: 0,
        segments: outcomes,
        ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
      };
    }

    if (initialNow >= entry.expiresAtMs) {
      fillRemainingSkipped(0, 'discarded_stale');
      return {
        planId: entry.planId,
        groupId: entry.groupId,
        status: 'discarded_stale',
        sentCount: 0,
        totalCount,
        deliveredCount: 0,
        segments: outcomes,
        failureReason: 'expired',
      };
    }

    // Immediate passive-only credential pre-check: reject immediately without sleeping or retrying
    // if no valid passive token exists (or lacks uses for first segment) at plan start.
    const firstSeg = input.segments[0];
    const firstIdempotencyKey = firstSeg?.message.idempotencyKey ?? `${entry.planId}:0`;
    const firstPassiveToken = firstSeg?.message.passiveToken ?? entry.passiveToken;
    const firstEstimatedCount =
      firstSeg !== undefined
        ? this.estimateSubMessageCount(firstSeg.message, entry.groupId)
        : undefined;
    const firstRequiredPassiveUses =
      firstEstimatedCount !== undefined ? Math.max(1, firstEstimatedCount) : 1;
    const initialPolicy = this.readSendPolicy(entry.groupId, {
      idempotencyKey: firstIdempotencyKey,
      ...(firstPassiveToken !== undefined ? { passiveToken: firstPassiveToken } : {}),
    });
    const initialCred = isPassiveCredentialValid(
      initialPolicy,
      initialNow,
      firstRequiredPassiveUses,
    );
    if (!initialCred.valid) {
      const credErr = new RejectedError({
        reason: 'invalid_passive_token',
        retryable: false,
        message: initialCred.reason ?? 'Invalid passive reply token',
      });
      outcomes.push({
        index: 0,
        status: 'rejected',
        idempotencyKey: firstIdempotencyKey,
        reason: credErr.reason,
        retryable: false,
        error: credErr,
      });
      fillRemainingSkipped(1, 'aborted_after_previous_failure');
      return {
        planId: entry.planId,
        groupId: entry.groupId,
        status: 'rejected',
        sentCount: 0,
        totalCount,
        deliveredCount: 0,
        segments: outcomes,
        failureReason: credErr.reason,
      };
    }

    const waitForQuota = input.waitForQuota ?? true;
    const maxRetryableRejections = input.maxRetryableRejections ?? 1;
    const maxUnknownRetries = input.maxUnknownRetries ?? 1;
    const retryDelayMs = input.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const ackTimeoutMs = Math.max(
      1,
      input.ackTimeoutMs ?? this.config.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS,
    );

    for (let i = 0; i < totalCount; i += 1) {
      const planned = input.segments[i];
      if (!planned) {
        continue;
      }
      const idempotencyKey = planned.message.idempotencyKey ?? `${entry.planId}:${i}`;
      const estimatedTotal = this.estimateSubMessageCount(planned.message, entry.groupId);
      let confirmedInSegment = 0;
      let retainedUncertainInSegment = 0;

      if ((planned.delayMs ?? 0) > 0) {
        const delayMs = planned.delayMs ?? 0;
        const ok = await this.sleepAbortable(delayMs, entry, idempotencyKey);
        if (!ok) {
          const skipReason = this.resolveAbortSkipReason(entry);
          fillRemainingSkipped(i, skipReason);
          return {
            planId: entry.planId,
            groupId: entry.groupId,
            status: skipReason,
            sentCount,
            totalCount,
            deliveredCount: totalDeliveredCount,
            segments: outcomes,
            ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
          };
        }
      }

      // Send attempt loop: EVERY attempt (initial and retries) passes through acquireSendAttemptGate.
      let attempt = 0;
      let unknownAttempt = 0;
      let loopIterations = 0;
      const maxLoopIterations =
        1 + Math.max(0, maxRetryableRejections) + Math.max(0, maxUnknownRetries);
      while (true) {
        loopIterations += 1;
        if (loopIterations > maxLoopIterations) {
          throw new Error(
            `SendScheduler.executePlan exceeded maximum retry iterations (${maxLoopIterations})`,
          );
        }
        const slotsToReserve =
          estimatedTotal !== undefined
            ? Math.max(0, estimatedTotal - confirmedInSegment - retainedUncertainInSegment)
            : Math.max(0, 1 - retainedUncertainInSegment);
        const requiredPassiveUses =
          estimatedTotal !== undefined
            ? Math.max(1, estimatedTotal - confirmedInSegment - retainedUncertainInSegment)
            : 1;

        const gate = await this.acquireSendAttemptGate({
          entry,
          segmentIndex: i,
          idempotencyKey,
          ...(planned.message.passiveToken !== undefined
            ? { plannedPassiveToken: planned.message.passiveToken }
            : {}),
          requiredPassiveUses,
          slotsToReserve,
          confirmedInSegment,
          retainedUncertainInSegment,
          waitForQuota,
          sentCount,
          totalCount,
          totalDeliveredCount,
          outcomes,
          fillRemainingSkipped,
        });
        if (!gate.ready) {
          return gate.result;
        }

        const outgoing: OutgoingMessage = {
          ...planned.message,
          idempotencyKey,
          ...(planned.message.passiveToken === undefined && gate.passiveToken !== undefined
            ? { passiveToken: gate.passiveToken }
            : {}),
        };

        const sendOutcome = await this.awaitAdapterSend({
          entry,
          segmentIndex: i,
          idempotencyKey,
          outgoing,
          ackTimeoutMs,
          ...(input.onLateSegmentSettlement !== undefined
            ? { onLateSegmentSettlement: input.onLateSegmentSettlement }
            : {}),
        });

        const reserved = gate.reservedDailySlots;

        if (sendOutcome.kind === 'settled') {
          const res = sendOutcome.result;
          const totalDelivered = normalizeDeliveredCount(res.deliveredCount, 1);
          const newlyConfirmed = Math.max(0, totalDelivered - confirmedInSegment);
          const available = retainedUncertainInSegment + reserved;
          if (newlyConfirmed < available) {
            await this.dailySendLedger.refundSlot(
              gate.dailySlotDayKey,
              this.clock.now(),
              available - newlyConfirmed,
            );
          } else if (newlyConfirmed > available) {
            await this.dailySendLedger.recordConfirmedSlots(
              gate.dailySlotDayKey,
              newlyConfirmed - available,
              {
                nowMs: this.clock.now(),
                platform: this.adapter.platform,
                groupId: entry.groupId,
              },
            );
          }
          totalDeliveredCount += newlyConfirmed;
          sentCount += 1;
          outcomes.push({
            index: i,
            status: 'confirmed',
            idempotencyKey,
            messageId: res.messageId,
            ...(res.timestamp !== undefined ? { timestamp: res.timestamp } : {}),
            deliveredCount: totalDelivered,
          });
          break;
        }

        if (sendOutcome.kind === 'timed_out') {
          // Unknown outcome from timeout/abandon: conservatively keep all reserved daily slots.
          outcomes.push({
            index: i,
            status: 'unknown',
            idempotencyKey,
            reason: sendOutcome.error.reason,
            error: sendOutcome.error,
            ...(confirmedInSegment > 0 ? { deliveredCount: confirmedInSegment } : {}),
          });
          fillRemainingSkipped(i + 1, 'aborted_after_previous_failure');
          return {
            planId: entry.planId,
            groupId: entry.groupId,
            status: sentCount > 0 || totalDeliveredCount > 0 ? 'partial' : 'unknown',
            sentCount,
            totalCount,
            deliveredCount: totalDeliveredCount,
            segments: outcomes,
            failureReason: sendOutcome.error.reason,
          };
        }

        const error: unknown = sendOutcome.error;
        if (error instanceof UnknownOutcomeError) {
          const available = retainedUncertainInSegment + reserved;
          if (error.deliveredCount !== undefined) {
            const totalDelivered = normalizeDeliveredCount(error.deliveredCount, 0);
            const newlyConfirmed = Math.max(0, totalDelivered - confirmedInSegment);
            // Retain newly confirmed sub-messages + 1 uncertain sub-message (or prior retained
            // uncertain slots if higher); refund only unattempted tail.
            const requiredForAttempt = Math.max(newlyConfirmed + 1, retainedUncertainInSegment);
            if (requiredForAttempt < available) {
              await this.dailySendLedger.refundSlot(
                gate.dailySlotDayKey,
                this.clock.now(),
                available - requiredForAttempt,
              );
            } else if (requiredForAttempt > available) {
              await this.dailySendLedger.recordConfirmedSlots(
                gate.dailySlotDayKey,
                requiredForAttempt - available,
                {
                  nowMs: this.clock.now(),
                  platform: this.adapter.platform,
                  groupId: entry.groupId,
                },
              );
            }
            confirmedInSegment += newlyConfirmed;
            totalDeliveredCount += newlyConfirmed;
            retainedUncertainInSegment = requiredForAttempt - newlyConfirmed;
          } else {
            retainedUncertainInSegment = available;
          }

          if (error.retryable === true && unknownAttempt < maxUnknownRetries) {
            unknownAttempt += 1;
            const ok = await this.sleepAbortable(retryDelayMs, entry, idempotencyKey);
            if (!ok) {
              const skipReason = this.resolveAbortSkipReason(entry);
              const nonSettledSegmentDelivered = confirmedInSegment + retainedUncertainInSegment;
              const nonSettledPlanDelivered = totalDeliveredCount + retainedUncertainInSegment;
              fillRemainingSkipped(i, skipReason, nonSettledSegmentDelivered);
              return {
                planId: entry.planId,
                groupId: entry.groupId,
                status: skipReason,
                sentCount,
                totalCount,
                deliveredCount: nonSettledPlanDelivered,
                segments: outcomes,
                ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
              };
            }
            continue;
          }

          outcomes.push({
            index: i,
            status: 'unknown',
            idempotencyKey,
            reason: error.reason,
            error,
            ...(confirmedInSegment > 0 ? { deliveredCount: confirmedInSegment } : {}),
          });
          fillRemainingSkipped(i + 1, 'aborted_after_previous_failure');
          return {
            planId: entry.planId,
            groupId: entry.groupId,
            status: sentCount > 0 || totalDeliveredCount > 0 ? 'partial' : 'unknown',
            sentCount,
            totalCount,
            deliveredCount: totalDeliveredCount,
            segments: outcomes,
            failureReason: error.reason,
          };
        }

        if (error instanceof RejectedError) {
          // Refund only unconfirmed slots while preserving any prior uncertain slots not covered
          // by newlyConfirmed; reconcile extra confirmed slots when deliveredCount > available.
          const totalDelivered = normalizeDeliveredCount(error.deliveredCount, 0);
          const newlyConfirmed = Math.max(0, totalDelivered - confirmedInSegment);
          const available = retainedUncertainInSegment + reserved;
          const requiredToKeep = Math.max(newlyConfirmed, retainedUncertainInSegment);
          if (requiredToKeep < available) {
            await this.dailySendLedger.refundSlot(
              gate.dailySlotDayKey,
              this.clock.now(),
              available - requiredToKeep,
            );
          } else if (requiredToKeep > available) {
            await this.dailySendLedger.recordConfirmedSlots(
              gate.dailySlotDayKey,
              requiredToKeep - available,
              {
                nowMs: this.clock.now(),
                platform: this.adapter.platform,
                groupId: entry.groupId,
              },
            );
          }
          confirmedInSegment += newlyConfirmed;
          totalDeliveredCount += newlyConfirmed;
          retainedUncertainInSegment = requiredToKeep - newlyConfirmed;
          const nonSettledSegmentDelivered = confirmedInSegment + retainedUncertainInSegment;
          const nonSettledPlanDelivered = totalDeliveredCount + retainedUncertainInSegment;
          const hasAnyNonSettledDelivery = sentCount > 0 || nonSettledPlanDelivered > 0;

          const isRateOrRisk = error.reason === 'rate_limited' || error.reason === 'risk_control';

          if (isRateOrRisk) {
            const pauseMs = error.retryAfterMs ?? this.config.pauseOnRateLimitMs;
            const afterSendMs = this.clock.now();
            const targetPausedUntil = afterSendMs + Math.max(0, pauseMs);
            this.pausedUntilMs =
              this.pausedUntilMs !== null
                ? Math.max(this.pausedUntilMs, targetPausedUntil)
                : targetPausedUntil;
            this.evictStalePlansOnRateLimit(this.pausedUntilMs, entry.planId);

            outcomes.push({
              index: i,
              status: 'rejected',
              idempotencyKey,
              reason: error.reason,
              retryable: error.retryable,
              error,
              ...(nonSettledSegmentDelivered > 0
                ? { deliveredCount: nonSettledSegmentDelivered }
                : {}),
            });
            fillRemainingSkipped(i + 1, 'discarded_stale');
            return {
              planId: entry.planId,
              groupId: entry.groupId,
              status: hasAnyNonSettledDelivery ? 'partial' : 'rejected',
              sentCount,
              totalCount,
              deliveredCount: nonSettledPlanDelivered,
              segments: outcomes,
              failureReason: error.reason,
            };
          }

          const canRetry =
            error.retryable &&
            error.reason !== 'invalid_passive_token' &&
            error.reason !== 'muted' &&
            error.reason !== 'removed' &&
            error.reason !== 'daily_send_limit' &&
            attempt < maxRetryableRejections;

          if (canRetry) {
            attempt += 1;
            const ok = await this.sleepAbortable(retryDelayMs, entry, idempotencyKey);
            if (!ok) {
              const skipReason = this.resolveAbortSkipReason(entry);
              fillRemainingSkipped(i, skipReason, nonSettledSegmentDelivered);
              return {
                planId: entry.planId,
                groupId: entry.groupId,
                status: skipReason,
                sentCount,
                totalCount,
                deliveredCount: nonSettledPlanDelivered,
                segments: outcomes,
                ...(entry.abortReason !== undefined ? { failureReason: entry.abortReason } : {}),
              };
            }
            continue;
          }

          outcomes.push({
            index: i,
            status: 'rejected',
            idempotencyKey,
            reason: error.reason,
            retryable: error.retryable,
            error,
            ...(nonSettledSegmentDelivered > 0
              ? { deliveredCount: nonSettledSegmentDelivered }
              : {}),
          });
          fillRemainingSkipped(i + 1, 'aborted_after_previous_failure');
          return {
            planId: entry.planId,
            groupId: entry.groupId,
            status: hasAnyNonSettledDelivery ? 'partial' : 'rejected',
            sentCount,
            totalCount,
            deliveredCount: nonSettledPlanDelivered,
            segments: outcomes,
            failureReason: error.reason,
          };
        }

        // Unexpected non-typed error: wrap as UnknownOutcomeError, keep reserved slots conservatively, NEVER retry.
        const wrappedUnknown = new UnknownOutcomeError({
          reason: 'unexpected_error',
          message: error instanceof Error ? error.message : String(error),
          cause: error,
          ...(confirmedInSegment > 0 ? { deliveredCount: confirmedInSegment } : {}),
        });
        outcomes.push({
          index: i,
          status: 'unknown',
          idempotencyKey,
          reason: wrappedUnknown.reason,
          error: wrappedUnknown,
          ...(confirmedInSegment > 0 ? { deliveredCount: confirmedInSegment } : {}),
        });
        fillRemainingSkipped(i + 1, 'aborted_after_previous_failure');
        return {
          planId: entry.planId,
          groupId: entry.groupId,
          status: sentCount > 0 || totalDeliveredCount > 0 ? 'partial' : 'unknown',
          sentCount,
          totalCount,
          deliveredCount: totalDeliveredCount,
          segments: outcomes,
          failureReason: wrappedUnknown.reason,
        };
      }
    }

    return {
      planId: entry.planId,
      groupId: entry.groupId,
      status: 'confirmed',
      sentCount,
      totalCount,
      deliveredCount: totalDeliveredCount,
      segments: outcomes,
    };
  }
}
