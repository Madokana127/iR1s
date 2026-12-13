import { lstat } from 'node:fs/promises';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import {
  APP_NAME,
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_HUMANIZE_CONFIG,
  DEFAULT_STICKERS_CONFIG,
  type AppConfig,
  type BehaviorActivity,
  type BehaviorConfig,
  type HumanizeConfig,
  type StickersConfig,
} from '../config/index.js';
import type { LlmClient } from '../llm/index.js';
import type { SelectedSticker, StickerSelector, SupportedImageMime } from '../media/index.js';
import { STICKER_EMOTION_VOCABULARY, type StickerEmotion, type Store } from '../store/index.js';
import type { ToolRegistry } from '../tools/index.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  GroupSendabilityStatus,
  PlatformAdapter,
  Unsubscribe,
} from './adapter.js';
import {
  detectAddressing,
  resolveReplyTargetMessageId,
  type AddressingResult,
} from './addressing.js';
import type { BudgetLedger } from './budget.js';
import {
  extractPlainText,
  type ChatMessage,
  type OutgoingMessage,
  type Platform,
  type Segment,
} from './events.js';
import type { MediaCaptionResolver } from './context.js';
import { SpeakGate, type GateDecision, type GateRandomSource } from './gate.js';
import { computeTypingDelayMs, humanizeReplies } from './humanize.js';
import type { Persona } from './persona.js';
import {
  Responder,
  buildOutgoingMessageFromReply,
  createResponderFromConfig,
  type ResponderTurnResult,
} from './responder.js';
import {
  DailySendLedger,
  SendScheduler,
  type LateSegmentSettlement,
  type PlannedSendSegment,
  type SendPlanResult,
  type SubmittedPlanHandle,
} from './send.js';

export type SessionState = 'idle' | 'debouncing' | 'thinking' | 'typing' | 'cooldown' | 'stopped';

export type SessionLogKind =
  | 'state_changed'
  | 'gate_decision'
  | 'turn_started'
  | 'tool_call'
  | 'responder_result'
  | 'replan_triggered'
  | 'plan_invalidated'
  | 'typing_scheduled'
  | 'segment_sent'
  | 'segment_failed'
  | 'turn_finished'
  | 'sendability_changed'
  | 'warning'
  | 'error';

export interface SessionLogEntry {
  readonly timestamp: number;
  readonly platform: Platform;
  readonly groupId: string;
  readonly kind: SessionLogKind;
  readonly state: SessionState;
  readonly turnId?: number;
  readonly planVersion?: number;
  readonly detail: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface GroupSessionSnapshot {
  readonly platform: Platform;
  readonly groupId: string;
  readonly state: SessionState;
  readonly sendable: boolean;
  readonly sendabilityStatus: GroupSendabilityStatus;
  readonly stopped: boolean;
  readonly activeTurnId: number | null;
  readonly activePlanVersion: number | null;
  readonly replanCount: number;
  readonly pendingSegmentsRemaining: number;
}

export interface GroupSessionOptions {
  readonly platform: Platform;
  readonly groupId: string;
  readonly selfUserId: string;
  readonly botNickname?: string;
  readonly selfDisplayName?: string | (() => string | undefined);
  readonly store: Store;
  readonly speakGate: SpeakGate;
  readonly responder: Pick<Responder, 'respond'>;
  readonly sendScheduler: SendScheduler;
  readonly budgetLedger?: BudgetLedger;
  readonly dailySendLedger?: DailySendLedger;
  readonly behavior?: BehaviorConfig;
  readonly humanize?: HumanizeConfig;
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
  readonly allowedAtUserIds?: ReadonlySet<string> | readonly string[];
  readonly groupMemberIds?: ReadonlySet<string> | readonly string[];
  readonly getMemberInfo?: PlatformAdapter['getMemberInfo'];
  readonly resolveMediaDescriptionsForTurn?: (params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly messages: readonly ChatMessage[];
    readonly triggerMessage: ChatMessage;
    readonly signal: AbortSignal;
  }) => Promise<MediaCaptionResolver | undefined>;
  readonly stickerSelector?: StickerSelector;
  readonly stickersConfig?: StickersConfig;
  readonly canSendImage?: boolean;
  readonly isReadOnlyDryRun?: boolean;
  readonly getLastStickerSentAtMs?: () => number | null;
  readonly onStickerSentConfirmed?: (timestampMs: number) => void;
  readonly degradeFixedReplyEnabled?: boolean;
  readonly onIdleOrActivity?: () => void;
  readonly onLog?: (entry: SessionLogEntry) => void;
}

interface PendingMentionEntry {
  message: ChatMessage;
  addressing: AddressingResult;
  arrivedDuringTurnId?: number;
}

interface PendingPersistEntry {
  readonly message: ChatMessage;
  retryExhausted: boolean;
}

interface PlannedStickerSegmentMeta {
  readonly hash: string;
  readonly localPath: string;
  readonly emotion: string;
  readonly caption: string | null;
}

interface ActiveTurn {
  readonly turnId: number;
  planVersion: number;
  replanCount: number;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly isProbeTurn: boolean;
  triggerMessage: ChatMessage;
  isDirectMention: boolean;
  newMessagesDuringThinking: number;
  newMessagesDuringTyping: number;
  relevantMessageIds: Set<string>;
  contextMessageIds: Set<string>;
  sentCountInTurn: number;
  readonly turnTimeoutController: AbortController;
  modelAbortController: AbortController | null;
  typingAbortController: AbortController | null;
  inFlightPlanHandle: SubmittedPlanHandle | null;
  inFlightReservationId: string | null;
  inFlightSendStartedAtMs: number | null;
  segments: readonly PlannedSendSegment[];
  segmentStickerMeta: Map<number, PlannedStickerSegmentMeta>;
  nextSegmentIndex: number;
  awaitingSegmentAck: boolean;
  pendingReplanAfterAck: boolean;
  pendingContextReplan: boolean;
  pendingTerminationAfterAck: boolean;
  hasUnknownOutcome: boolean;
  consumedMentionQuotaMessageIds: Set<string>;
  recordedBotReplyMessageIds: Set<string>;
  recordedSpeakerReplyUserIds: Set<string>;
  timedOut: boolean;
  terminationReason?: string;
  invalidated: boolean;
}

const REPLAN_MIN_PASSIVE_TTL_MARGIN_MS = 5_000;
const MAX_QQBOT_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024;
const STICKER_SEND_ALLOWED_MIMES_STATIC: readonly SupportedImageMime[] = [
  'image/jpeg',
  'image/png',
];
const STICKER_SEND_ALLOWED_MIMES_WITH_GIF: readonly SupportedImageMime[] = [
  'image/jpeg',
  'image/png',
  'image/gif',
];

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function formatErrorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Per-group conversation state machine (`idle -> debouncing -> thinking -> typing -> cooldown`).
 *
 * All state mutations, store reads/writes, gating, timer callbacks, model completions,
 * and send settlements pass through a single-writer serial queue per group with explicit
 * `turnId` and `planVersion` guards so late/stale results never leak out of order.
 */
export class GroupSession {
  public readonly platform: Platform;
  public readonly groupId: string;
  public readonly selfUserId: string;

  private readonly botNickname: string;
  private readonly selfDisplayNameSource: string | (() => string | undefined) | undefined;
  private readonly store: Store;
  private readonly speakGate: SpeakGate;
  private readonly responder: Pick<Responder, 'respond'>;
  private readonly sendScheduler: SendScheduler;
  private readonly budgetLedger: BudgetLedger | undefined;
  private readonly dailySendLedger: DailySendLedger | undefined;
  private readonly behavior: BehaviorConfig;
  private readonly humanizeConfig: HumanizeConfig;
  private readonly clock: SimClock;
  private readonly random: GateRandomSource;
  private readonly allowedAtUserIds: ReadonlySet<string> | readonly string[] | undefined;
  private readonly groupMemberIds: ReadonlySet<string> | readonly string[] | undefined;
  private readonly getMemberInfo: PlatformAdapter['getMemberInfo'] | undefined;
  private readonly resolveMediaDescriptionsForTurn:
    GroupSessionOptions['resolveMediaDescriptionsForTurn'] | undefined;
  private readonly stickerSelector: StickerSelector | undefined;
  private readonly stickersConfig: StickersConfig;
  private readonly canSendImage: boolean;
  private readonly isReadOnlyDryRun: boolean;
  private readonly getExternalLastStickerSentAtMs: (() => number | null) | undefined;
  private readonly onExternalStickerSentConfirmed: ((timestampMs: number) => void) | undefined;
  private localLastStickerSentAtMs: number | null = null;
  private readonly degradeFixedReplyEnabled: boolean;
  private readonly onIdleOrActivity: (() => void) | undefined;
  private readonly onLog: ((entry: SessionLogEntry) => void) | undefined;
  private readonly blacklistSet: ReadonlySet<string>;

  private state: SessionState = 'idle';
  private sendable = true;
  private platformSendable = true;
  private adminMuted = false;
  private activityOverride: BehaviorActivity | undefined = undefined;
  private sendabilityStatus: GroupSendabilityStatus = 'sendable';
  private lastSendabilityTimestamp: number | null = null;
  private unsendableProbeAtMs: number | null = null;
  private probeInFlight = false;
  private hydrating = false;
  private adminMutedExplicitlySet = false;
  private sendabilityExplicitlySet = false;
  private activityExplicitlySet = false;
  private stopped = false;
  private readonly stopAbortController = new AbortController();
  private stoppingPromise: Promise<void> | null = null;

  private nextTurnId = 0;
  private activeTurn: ActiveTurn | null = null;
  private contextMutationEpoch = 0;
  private lastActivityAtMs: number;
  private activeQueueTasks = 0;

  private readonly pendingRecallIds = new Map<string, number>();
  private readonly knownRecalledIds = new Set<string>();
  private readonly pendingMentions: PendingMentionEntry[] = [];
  private readonly pendingPersistMessages: PendingPersistEntry[] = [];

  private debounceToken = 0;
  private debounceFlushAtMs: number | null = null;
  private debounceAbortController: AbortController | null = null;

  private cooldownToken = 0;
  private cooldownAbortController: AbortController | null = null;
  private readonly turnIdleWaiters: Array<() => void> = [];

  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: GroupSessionOptions) {
    this.platform = options.platform;
    this.groupId = options.groupId;
    this.selfUserId = options.selfUserId;
    this.botNickname = options.botNickname ?? APP_NAME;
    this.selfDisplayNameSource = options.selfDisplayName;
    this.store = options.store;
    this.speakGate = options.speakGate;
    this.responder = options.responder;
    this.sendScheduler = options.sendScheduler;
    this.budgetLedger = options.budgetLedger;
    this.dailySendLedger = options.dailySendLedger ?? options.sendScheduler.getDailySendLedger();
    this.behavior = options.behavior ?? DEFAULT_BEHAVIOR_CONFIG;
    this.humanizeConfig = options.humanize ?? DEFAULT_HUMANIZE_CONFIG;
    this.clock = options.clock ?? new SystemClock();
    this.random = options.random ?? Math.random;
    this.allowedAtUserIds = options.allowedAtUserIds;
    this.groupMemberIds = options.groupMemberIds;
    this.getMemberInfo = options.getMemberInfo;
    this.resolveMediaDescriptionsForTurn = options.resolveMediaDescriptionsForTurn;
    this.stickerSelector = options.stickerSelector;
    this.stickersConfig = options.stickersConfig ?? DEFAULT_STICKERS_CONFIG;
    this.canSendImage = options.canSendImage ?? false;
    this.isReadOnlyDryRun = options.isReadOnlyDryRun ?? false;
    this.getExternalLastStickerSentAtMs = options.getLastStickerSentAtMs;
    this.onExternalStickerSentConfirmed = options.onStickerSentConfirmed;
    this.degradeFixedReplyEnabled = options.degradeFixedReplyEnabled ?? false;
    this.onIdleOrActivity = options.onIdleOrActivity;
    this.onLog = options.onLog;
    this.blacklistSet = new Set(this.behavior.blacklistUserIds);
    this.lastActivityAtMs = this.clock.now();
    if (this.store.getGroupState !== undefined) {
      this.hydrating = true;
      void this.enqueue(async () => {
        try {
          await this.hydrateGroupState();
        } finally {
          this.hydrating = false;
        }
      });
    }
  }

  getState(): SessionState {
    return this.state;
  }

  getActivityStatus(): {
    readonly activity: BehaviorActivity;
    readonly adminMuted: boolean;
    readonly platformSendable: boolean;
    readonly sendable: boolean;
    readonly state: SessionState;
    readonly recentInboundPerMinute: number;
    readonly botMessagesLastMinute: number;
  } {
    const key = `${this.platform}:${this.groupId}`;
    const nowMs = this.clock.now();
    const tracker = this.speakGate.getActivityTracker();
    return {
      activity: this.activityOverride ?? this.behavior.activity,
      adminMuted: this.adminMuted,
      platformSendable: this.platformSendable,
      sendable: this.sendable,
      state: this.state,
      recentInboundPerMinute: tracker.getRecentMessageCount(key, 60_000, nowMs),
      botMessagesLastMinute: tracker.getBotMessageCountInWindow(key, 60_000, nowMs),
    };
  }

  setAdminMuted(muted: boolean): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    this.lastActivityAtMs = this.clock.now();
    this.adminMutedExplicitlySet = true;
    this.adminMuted = muted;
    const nextSendable = this.platformSendable && !this.adminMuted;
    this.sendable = nextSendable;

    this.emitLog({
      kind: 'sendability_changed',
      detail: muted ? 'Group muted by admin command' : 'Group unmuted by admin command',
      ...(this.activeTurn !== null
        ? { turnId: this.activeTurn.turnId, planVersion: this.activeTurn.planVersion }
        : {}),
      data: { status: muted ? 'muted' : 'sendable', reason: 'admin_command', adminMuted: muted },
    });

    if (!nextSendable) {
      this.clearPendingPlansAndTimers('admin_muted');
    } else {
      this.onIdleOrActivity?.();
    }
    return this.enqueue(() => this.persistGroupState());
  }

  setActivityOverride(activity?: BehaviorActivity): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    this.lastActivityAtMs = this.clock.now();
    this.activityExplicitlySet = true;
    return this.enqueue(async () => {
      if (this.stopped) {
        return;
      }
      this.activityOverride = activity;
      await this.persistGroupState();
      this.onIdleOrActivity?.();
    });
  }

  getLastActivityAtMs(): number {
    return this.lastActivityAtMs;
  }

  private hasPersistentGroupState(): boolean {
    return this.store.getGroupState !== undefined && this.store.upsertGroupState !== undefined;
  }

  private hasModifiedOperationalState(): boolean {
    return this.adminMuted || !this.platformSendable || this.activityOverride !== undefined;
  }

  private isIdleReady(): boolean {
    return (
      !this.stopped &&
      !this.hydrating &&
      this.state === 'idle' &&
      this.activeTurn === null &&
      this.pendingMentions.length === 0 &&
      this.pendingPersistMessages.length === 0 &&
      this.activeQueueTasks === 0
    );
  }

  isIdleEvictable(): boolean {
    if (!this.isIdleReady()) {
      return false;
    }
    if (!this.hasModifiedOperationalState()) {
      return true;
    }
    return this.hasPersistentGroupState();
  }

  isEvictableForCapacity(nowMs: number, ttlMs: number): boolean {
    if (!this.isIdleReady()) {
      return false;
    }
    if (!this.hasModifiedOperationalState()) {
      return true;
    }
    if (!this.hasPersistentGroupState()) {
      return false;
    }
    return ttlMs > 0 ? nowMs - this.lastActivityAtMs >= ttlMs : true;
  }

  private async hydrateGroupState(): Promise<void> {
    if (this.stopped || this.store.getGroupState === undefined) {
      return;
    }
    try {
      const saved = await this.store.getGroupState({
        platform: this.platform,
        groupId: this.groupId,
      });
      if (saved === null || this.stopped) {
        return;
      }
      if (!this.adminMutedExplicitlySet) {
        this.adminMuted = saved.adminMuted;
      }
      if (
        !this.sendabilityExplicitlySet ||
        (saved.lastSendabilityTimestamp !== null &&
          (this.lastSendabilityTimestamp === null ||
            saved.lastSendabilityTimestamp > this.lastSendabilityTimestamp))
      ) {
        this.sendabilityStatus = saved.sendabilityStatus;
        this.platformSendable = saved.sendabilityStatus === 'sendable';
        this.lastSendabilityTimestamp = saved.lastSendabilityTimestamp;
        if (
          !this.platformSendable &&
          this.unsendableProbeAtMs === null &&
          this.behavior.unsendableProbeIntervalMs > 0
        ) {
          this.unsendableProbeAtMs = this.clock.now() + this.behavior.unsendableProbeIntervalMs;
        }
      }
      if (!this.activityExplicitlySet) {
        this.activityOverride = saved.activityOverride ?? undefined;
      }
      this.sendable = this.platformSendable && !this.adminMuted;
      if (!this.sendable) {
        this.clearPendingPlansAndTimers(
          this.adminMuted ? 'admin_muted' : `group_${this.sendabilityStatus}`,
        );
      }
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Failed to restore group state from Store: ${formatErrorDetail(error)}`,
        data: { phase: 'hydrate_group_state' },
      });
    }
  }

  private async persistGroupState(): Promise<void> {
    if (this.store.upsertGroupState === undefined) {
      return;
    }
    try {
      await this.store.upsertGroupState({
        platform: this.platform,
        groupId: this.groupId,
        adminMuted: this.adminMuted,
        sendabilityStatus: this.sendabilityStatus,
        lastSendabilityTimestamp: this.lastSendabilityTimestamp,
        activityOverride: this.activityOverride ?? null,
        updatedAt: this.clock.now(),
      });
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Failed to persist group state to Store: ${formatErrorDetail(error)}`,
        data: { phase: 'persist_group_state' },
      });
    }
  }

  getSnapshot(): GroupSessionSnapshot {
    const remaining =
      this.activeTurn !== null
        ? Math.max(0, this.activeTurn.segments.length - this.activeTurn.nextSegmentIndex)
        : 0;
    return {
      platform: this.platform,
      groupId: this.groupId,
      state: this.state,
      sendable: this.sendable,
      sendabilityStatus: this.sendabilityStatus,
      stopped: this.stopped,
      activeTurnId: this.activeTurn?.turnId ?? null,
      activePlanVersion: this.activeTurn?.planVersion ?? null,
      replanCount: this.activeTurn?.replanCount ?? 0,
      pendingSegmentsRemaining: remaining,
    };
  }

  handleEvent(event: AdapterEvent): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }
    this.lastActivityAtMs = this.clock.now();

    if (event.type === 'message.recalled') {
      if (event.platform !== this.platform || event.groupId !== this.groupId) {
        return Promise.resolve();
      }
      this.preemptOnRecall(event.messageId);
    } else if (event.type === 'group.sendabilityChanged') {
      if (event.platform !== this.platform || event.groupId !== this.groupId) {
        return Promise.resolve();
      }
      const accepted = this.preemptOnSendabilityChanged(
        event.status,
        event.reason,
        event.timestamp,
      );
      if (!accepted) {
        return Promise.resolve();
      }
      return this.enqueue(() => this.persistGroupState());
    }

    return this.enqueue(async () => {
      if (this.stopped) {
        return;
      }
      await this.processAdapterEvent(event);
    });
  }

  /**
   * Stops this group session immediately: forbids any new model/send initiation,
   * cancels all timers, aborts in-flight model calls, detaches scheduler waits,
   * and drains queued local steps up to `behavior.stopTimeoutMs`. Any already-dispatched
   * adapter send settles independently into Store via late-settlement accounting.
   */
  stop(): Promise<void> {
    if (this.stoppingPromise !== null) {
      return this.stoppingPromise;
    }

    this.stopped = true;
    this.stopAbortController.abort();
    this.cancelDebounceTimer();
    this.cancelCooldownTimer();
    this.clearPendingMentions();
    this.speakGate.clearWindow(this.groupId, this.platform);
    this.sendScheduler.abandonGroup(this.groupId, 'session_stopped');

    if (this.activeTurn !== null) {
      this.invalidateTurnExecution(this.activeTurn, 'session_stopped', { abandonInFlight: true });
      this.activeTurn.turnTimeoutController.abort();
      this.activeTurn = null;
    }
    this.probeInFlight = false;

    const prevState = this.state;
    this.state = 'stopped';
    this.notifyTurnIdleIfReady();
    this.emitLog({
      kind: 'state_changed',
      detail: `Session stopped from ${prevState}`,
      data: { from: prevState, to: 'stopped' },
    });

    const stopTimerController = new AbortController();
    const stopTimeoutMs = Math.max(1, this.behavior.stopTimeoutMs);
    const drainPromise = this.queueTail.catch(() => undefined);
    const timeoutPromise = this.clock
      .sleep(stopTimeoutMs, stopTimerController.signal)
      .catch(() => undefined);

    this.stoppingPromise = Promise.race([drainPromise, timeoutPromise]).then(() => {
      stopTimerController.abort();
    });
    return this.stoppingPromise;
  }

  /** Waits for currently queued serial event-loop items to settle (helpful for deterministic tests). */
  flushQueue(): Promise<void> {
    return this.queueTail;
  }

  /** Resolves once no active debounce/thinking/typing turn is running (idle, cooldown, or stopped). */
  async waitForTurnIdle(): Promise<void> {
    await this.queueTail;
    if (this.isTurnIdleState(this.state)) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.turnIdleWaiters.push(resolve);
    });
  }

  private isTurnIdleState(state: SessionState): boolean {
    return state === 'idle' || state === 'cooldown' || state === 'stopped';
  }

  private notifyTurnIdleIfReady(): void {
    if (!this.isTurnIdleState(this.state) || this.turnIdleWaiters.length === 0) {
      return;
    }
    while (this.turnIdleWaiters.length > 0) {
      const resolve = this.turnIdleWaiters.shift();
      resolve?.();
    }
  }

  private enqueue(task: () => Promise<void> | void): Promise<void> {
    const next = this.queueTail.then(async () => {
      this.activeQueueTasks += 1;
      try {
        await task();
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Unhandled queue error: ${formatErrorDetail(error)}`,
          data: { phase: 'queue' },
        });
      } finally {
        this.activeQueueTasks -= 1;
        this.lastActivityAtMs = this.clock.now();
        this.onIdleOrActivity?.();
      }
    });
    this.queueTail = next;
    return next;
  }

  private emitLog(params: {
    kind: SessionLogKind;
    detail: string;
    turnId?: number;
    planVersion?: number;
    data?: Readonly<Record<string, unknown>>;
  }): void {
    try {
      this.onLog?.({
        timestamp: this.clock.now(),
        platform: this.platform,
        groupId: this.groupId,
        kind: params.kind,
        state: this.state,
        ...(params.turnId !== undefined ? { turnId: params.turnId } : {}),
        ...(params.planVersion !== undefined ? { planVersion: params.planVersion } : {}),
        detail: params.detail,
        ...(params.data !== undefined ? { data: params.data } : {}),
      });
    } catch {
      // Never allow log hook failures to disrupt the group session state machine.
    }
  }

  private transitionState(nextState: SessionState, reason: string, turn?: ActiveTurn): void {
    if (this.stopped && nextState !== 'stopped') {
      return;
    }
    const prevState = this.state;
    if (prevState === nextState) {
      return;
    }
    this.state = nextState;
    this.notifyTurnIdleIfReady();
    this.onIdleOrActivity?.();
    this.emitLog({
      kind: 'state_changed',
      detail: `${prevState} -> ${nextState} (${reason})`,
      ...(turn !== undefined ? { turnId: turn.turnId, planVersion: turn.planVersion } : {}),
      data: { from: prevState, to: nextState, reason },
    });
  }

  private cancelDebounceTimer(): void {
    this.debounceToken += 1;
    this.debounceFlushAtMs = null;
    if (this.debounceAbortController !== null) {
      this.debounceAbortController.abort();
      this.debounceAbortController = null;
    }
  }

  private cancelCooldownTimer(): void {
    this.cooldownToken += 1;
    if (this.cooldownAbortController !== null) {
      this.cooldownAbortController.abort();
      this.cooldownAbortController = null;
    }
  }

  private invalidateTurnExecution(
    turn: ActiveTurn,
    reason: string,
    options: { abandonInFlight?: boolean } = {},
  ): void {
    turn.invalidated = true;
    turn.terminationReason = reason;
    turn.turnTimeoutController.abort();
    if (turn.modelAbortController !== null) {
      turn.modelAbortController.abort();
      turn.modelAbortController = null;
    }
    if (turn.typingAbortController !== null) {
      turn.typingAbortController.abort();
      turn.typingAbortController = null;
    }
    if (turn.inFlightPlanHandle !== null) {
      if (options.abandonInFlight === true) {
        turn.inFlightPlanHandle.abandon(reason);
      } else {
        turn.inFlightPlanHandle.cancel(reason);
      }
    }
  }

  private markRecalledId(messageId: string, pending: boolean): void {
    if (pending) {
      this.pendingRecallIds.set(messageId, (this.pendingRecallIds.get(messageId) ?? 0) + 1);
    }
    if (this.knownRecalledIds.size >= 1000 && !this.knownRecalledIds.has(messageId)) {
      const oldest = this.knownRecalledIds.values().next().value;
      if (oldest !== undefined) {
        this.knownRecalledIds.delete(oldest);
      }
    }
    this.knownRecalledIds.add(messageId);
  }

  private releasePendingRecallId(messageId: string): void {
    const count = this.pendingRecallIds.get(messageId);
    if (count === undefined) {
      return;
    }
    if (count <= 1) {
      this.pendingRecallIds.delete(messageId);
    } else {
      this.pendingRecallIds.set(messageId, count - 1);
    }
  }

  private isMessageKnownRecalled(messageId: string): boolean {
    return this.pendingRecallIds.has(messageId) || this.knownRecalledIds.has(messageId);
  }

  private enqueuePendingMention(
    message: ChatMessage,
    addressing: AddressingResult,
    arrivedDuringTurnId?: number,
  ): void {
    if (
      this.stopped ||
      this.isMessageKnownRecalled(message.messageId) ||
      !addressing.isDirectMention
    ) {
      return;
    }
    const existingIndex = this.pendingMentions.findIndex(
      (entry) => entry.message.sender.userId === message.sender.userId,
    );
    const item: PendingMentionEntry = {
      message,
      addressing,
      ...(arrivedDuringTurnId !== undefined ? { arrivedDuringTurnId } : {}),
    };
    if (existingIndex !== -1) {
      this.pendingMentions[existingIndex] = item;
    } else {
      this.pendingMentions.push(item);
    }
  }

  private removePendingMentionByMessageId(messageId: string): boolean {
    let removed = false;
    for (let i = this.pendingMentions.length - 1; i >= 0; i -= 1) {
      if (this.pendingMentions[i]?.message.messageId === messageId) {
        this.pendingMentions.splice(i, 1);
        removed = true;
      }
    }
    return removed;
  }

  private updatePendingMention(message: ChatMessage, addressing: AddressingResult): void {
    const index = this.pendingMentions.findIndex(
      (entry) => entry.message.messageId === message.messageId,
    );
    if (index === -1) {
      return;
    }
    if (
      message.recalled === true ||
      this.isMessageKnownRecalled(message.messageId) ||
      !addressing.isDirectMention
    ) {
      this.pendingMentions.splice(index, 1);
      return;
    }
    const existing = this.pendingMentions[index];
    this.pendingMentions[index] = {
      message,
      addressing,
      ...(existing?.arrivedDuringTurnId !== undefined
        ? { arrivedDuringTurnId: existing.arrivedDuringTurnId }
        : {}),
    };
  }

  private clearPendingMentions(): void {
    this.pendingMentions.length = 0;
  }

  private canAttemptProbeNow(nowMs: number): boolean {
    if (this.platform === 'qqbot') {
      return false;
    }
    return (
      !this.platformSendable &&
      !this.adminMuted &&
      !this.stopped &&
      !this.probeInFlight &&
      this.unsendableProbeAtMs !== null &&
      nowMs >= this.unsendableProbeAtMs
    );
  }

  private canTurnProceed(turn: ActiveTurn): boolean {
    return this.sendable || (turn.isProbeTurn && this.probeInFlight && !this.adminMuted);
  }

  private hasValidSendCredential(triggerMessageId?: string, idempotencyKey?: string): boolean {
    if (typeof this.sendScheduler.getQuotaStatus === 'function') {
      const hasContext = triggerMessageId !== undefined || idempotencyKey !== undefined;
      return this.sendScheduler.getQuotaStatus(
        this.groupId,
        hasContext
          ? {
              ...(triggerMessageId !== undefined ? { passiveToken: triggerMessageId } : {}),
              ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
            }
          : undefined,
      ).credentialValid;
    }
    return true;
  }

  private hasPassiveBudgetForReplan(triggerMessageId: string): {
    readonly allowed: boolean;
    readonly reason?: string;
  } {
    if (typeof this.sendScheduler.getQuotaStatus !== 'function') {
      return { allowed: true };
    }
    const quota = this.sendScheduler.getQuotaStatus(this.groupId, {
      passiveToken: triggerMessageId,
    });
    if (quota.sendPolicy.mode !== 'passive-only') {
      return { allowed: true };
    }
    const token = quota.sendPolicy.passiveToken;
    if (
      !quota.credentialValid ||
      token === undefined ||
      token === null ||
      (quota.credentialRemainingUses !== null && quota.credentialRemainingUses < 1) ||
      token.expiresAt - this.clock.now() < REPLAN_MIN_PASSIVE_TTL_MARGIN_MS
    ) {
      return { allowed: false, reason: 'insufficient_passive_budget_for_replan' };
    }
    return { allowed: true };
  }

  private isSubmittedPlanValid(
    turnId: number,
    planVersion: number,
    idempotencyKey?: string,
  ): boolean {
    if (this.stopped) {
      return false;
    }
    const turn = this.activeTurn;
    if (
      turn === null ||
      turn.turnId !== turnId ||
      turn.planVersion !== planVersion ||
      turn.invalidated ||
      turn.hasUnknownOutcome ||
      turn.pendingContextReplan ||
      turn.pendingReplanAfterAck ||
      turn.pendingTerminationAfterAck
    ) {
      return false;
    }
    if (!this.canTurnProceed(turn)) {
      return false;
    }
    if (this.clock.now() >= turn.deadlineMs) {
      return false;
    }
    if (!this.hasValidSendCredential(turn.triggerMessage.messageId, idempotencyKey)) {
      return false;
    }
    for (const id of turn.relevantMessageIds) {
      if (this.isMessageKnownRecalled(id)) {
        return false;
      }
    }
    for (const id of turn.contextMessageIds) {
      if (this.isMessageKnownRecalled(id)) {
        return false;
      }
    }
    return true;
  }

  private enqueuePendingPersist(botMsg: ChatMessage): void {
    if (this.pendingPersistMessages.some((entry) => entry.message.messageId === botMsg.messageId)) {
      return;
    }
    this.pendingPersistMessages.push({ message: botMsg, retryExhausted: false });
    const maxBuffer = Math.max(this.behavior.contextMessages * 2, 100);
    if (this.pendingPersistMessages.length > maxBuffer) {
      this.pendingPersistMessages.splice(0, this.pendingPersistMessages.length - maxBuffer);
    }
  }

  private removePendingPersist(messageId: string): void {
    for (let i = this.pendingPersistMessages.length - 1; i >= 0; i -= 1) {
      if (this.pendingPersistMessages[i]?.message.messageId === messageId) {
        this.pendingPersistMessages.splice(i, 1);
      }
    }
  }

  private async persistBotMessageWithRetries(
    botMsg: ChatMessage,
    turnId?: number,
    planVersion?: number,
  ): Promise<void> {
    this.enqueuePendingPersist(botMsg);
    const maxAttempts = 1 + Math.max(0, this.behavior.persistMaxRetries);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        await this.store.insertMessage(botMsg);
        this.removePendingPersist(botMsg.messageId);
        return;
      } catch (error: unknown) {
        if (attempt >= maxAttempts) {
          const entry = this.pendingPersistMessages.find(
            (item) => item.message.messageId === botMsg.messageId,
          );
          if (entry !== undefined) {
            entry.retryExhausted = true;
          }
          this.emitLog({
            kind: 'error',
            detail: `Failed to persist bot sent message after ${maxAttempts} attempts (retained in memory context): ${formatErrorDetail(error)}`,
            ...(turnId !== undefined ? { turnId } : {}),
            ...(planVersion !== undefined ? { planVersion } : {}),
            data: {
              phase: 'store_bot_message',
              messageId: botMsg.messageId,
              attempts: maxAttempts,
              retainedInMemory: true,
            },
          });
          return;
        }
      }
    }
  }

  private async loadMergedContextMessages(limit: number): Promise<ChatMessage[]> {
    const dbMessages = await this.store.recentMessages(this.groupId, limit, this.platform);
    const dbById = new Map<string, ChatMessage>();
    const redactedDbMessages = dbMessages.map((msg) => {
      dbById.set(msg.messageId, msg);
      if (msg.recalled !== true && this.pendingRecallIds.has(msg.messageId)) {
        return {
          platform: msg.platform,
          groupId: msg.groupId,
          messageId: msg.messageId,
          sender: msg.sender,
          timestamp: msg.timestamp,
          segments: [],
          isSelf: msg.isSelf,
          recalled: true,
          ...(msg.revision !== undefined ? { revision: msg.revision } : {}),
        };
      }
      return msg;
    });

    if (this.pendingPersistMessages.length === 0) {
      return redactedDbMessages;
    }

    const merged = [...redactedDbMessages];
    for (let i = this.pendingPersistMessages.length - 1; i >= 0; i -= 1) {
      const pending = this.pendingPersistMessages[i];
      if (!pending) {
        continue;
      }
      if (dbById.has(pending.message.messageId)) {
        this.pendingPersistMessages.splice(i, 1);
        continue;
      }
      if (!this.isMessageKnownRecalled(pending.message.messageId)) {
        merged.push(pending.message);
      }
    }

    if (merged.length === redactedDbMessages.length) {
      return redactedDbMessages;
    }

    merged.sort((a, b) => a.timestamp - b.timestamp);
    return merged.slice(-limit);
  }

  private isTriggerOrExplicitReplyRelevant(turn: ActiveTurn, messageId: string): boolean {
    if (turn.relevantMessageIds.has(messageId)) {
      return true;
    }
    for (let i = turn.nextSegmentIndex; i < turn.segments.length; i += 1) {
      if (turn.segments[i]?.message.replyTo === messageId) {
        return true;
      }
    }
    return false;
  }

  private preemptOnRecall(messageId: string): void {
    this.contextMutationEpoch += 1;
    this.markRecalledId(messageId, true);
    this.removePendingMentionByMessageId(messageId);

    if (this.state === 'debouncing') {
      const removeRes = this.speakGate.removePendingMessage(this.platform, this.groupId, messageId);
      if (removeRes.affected) {
        if (removeRes.cleared) {
          this.cancelDebounceTimer();
          this.emitLog({
            kind: 'plan_invalidated',
            detail: `Pending debounce cleared due to recalled message ${messageId}`,
            data: { reason: 'message_recalled', messageId },
          });
          this.transitionState('idle', 'trigger_recalled');
        } else if (removeRes.flushAtMs !== undefined) {
          this.scheduleDebounceTimer(removeRes.flushAtMs);
        }
      }
    }

    const turn = this.activeTurn;
    if (turn === null || turn.invalidated) {
      return;
    }

    const triggerOrReply = this.isTriggerOrExplicitReplyRelevant(turn, messageId);
    const inContext = turn.contextMessageIds.has(messageId);
    if (!triggerOrReply && !inContext) {
      return;
    }

    const isTrigger = turn.triggerMessage.messageId === messageId;
    const canReplanContext =
      !isTrigger &&
      this.behavior.contextInvalidationAction === 'replan' &&
      turn.replanCount === 0 &&
      !turn.hasUnknownOutcome;

    if (canReplanContext) {
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Plan v${turn.planVersion} invalidated for replan by recalled context message ${messageId}`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { reason: 'context_message_recalled', messageId },
      });
      turn.pendingContextReplan = true;
      turn.terminationReason = 'context_message_recalled';
      if (turn.modelAbortController !== null) {
        turn.modelAbortController.abort();
        turn.modelAbortController = null;
      }
      if (turn.typingAbortController !== null) {
        turn.typingAbortController.abort();
        turn.typingAbortController = null;
      }
      if (turn.inFlightPlanHandle !== null) {
        turn.inFlightPlanHandle.cancel('context_message_recalled');
      }
      if (turn.awaitingSegmentAck) {
        turn.pendingReplanAfterAck = true;
      }
      return;
    }

    const reason = triggerOrReply ? 'message_recalled' : 'context_message_recalled';
    this.emitLog({
      kind: 'plan_invalidated',
      detail: `Turn ${turn.turnId} invalidated by recalled message ${messageId}`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: { reason, messageId },
    });
    this.invalidateTurnExecution(turn, reason);
    if (turn.awaitingSegmentAck) {
      turn.pendingTerminationAfterAck = true;
    } else {
      this.completeAndClearTurnSync(turn, reason);
    }
  }

  private preemptOnSendabilityChanged(
    status: GroupSendabilityStatus,
    reason: string | undefined,
    timestamp: number,
  ): boolean {
    if (this.lastSendabilityTimestamp !== null && timestamp < this.lastSendabilityTimestamp) {
      this.emitLog({
        kind: 'sendability_changed',
        detail: `Ignored stale sendability status ${status} (ts=${timestamp} < ${this.lastSendabilityTimestamp})`,
        data: { status, reason: 'stale_sendability_ignored', timestamp },
      });
      return false;
    }

    this.sendabilityExplicitlySet = true;
    this.lastSendabilityTimestamp = timestamp;
    this.sendabilityStatus = status;
    this.platformSendable = status === 'sendable';
    const nextSendable = this.platformSendable && !this.adminMuted;
    this.sendable = nextSendable;

    if (this.platformSendable) {
      this.unsendableProbeAtMs = null;
      this.probeInFlight = false;
    } else {
      this.unsendableProbeAtMs =
        this.behavior.unsendableProbeIntervalMs > 0
          ? this.clock.now() + this.behavior.unsendableProbeIntervalMs
          : null;
      this.probeInFlight = false;
    }

    this.emitLog({
      kind: 'sendability_changed',
      detail: `Group sendability changed to ${status}${reason ? ` (${reason})` : ''}`,
      ...(this.activeTurn !== null
        ? { turnId: this.activeTurn.turnId, planVersion: this.activeTurn.planVersion }
        : {}),
      data: { status, timestamp, ...(reason !== undefined ? { reason } : {}) },
    });

    if (!nextSendable) {
      this.clearPendingPlansAndTimers(`group_${status}`);
    }
    return true;
  }

  private preemptOnTurnTimeout(turn: ActiveTurn): void {
    if (
      this.stopped ||
      this.activeTurn === null ||
      this.activeTurn.turnId !== turn.turnId ||
      turn.invalidated
    ) {
      return;
    }

    this.emitLog({
      kind: 'plan_invalidated',
      detail: `Turn ${turn.turnId} exceeded deadline (${this.behavior.turnTimeoutMs}ms)`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: { reason: 'turn_timeout' },
    });

    const hadInFlightAck = turn.awaitingSegmentAck;
    turn.timedOut = true;
    if (hadInFlightAck) {
      turn.hasUnknownOutcome = true;
      turn.awaitingSegmentAck = false;
      const inFlightStickerMeta = turn.segmentStickerMeta.get(turn.nextSegmentIndex);
      if (inFlightStickerMeta !== undefined) {
        this.recordGroupStickerSent(this.clock.now());
        this.emitStickerSendWarning(
          inFlightStickerMeta.hash.slice(0, 12),
          'turn_timeout',
          turn.turnId,
          turn.planVersion,
        );
      }
      if (turn.inFlightReservationId !== null) {
        this.speakGate.releaseBotMessageReservation({
          platform: this.platform,
          groupId: this.groupId,
          reservationId: turn.inFlightReservationId,
        });
        this.speakGate.recordBotSendAttempt(this.groupId, this.clock.now(), this.platform);
        turn.inFlightReservationId = null;
      }
      this.invalidateTurnExecution(turn, 'turn_timeout', { abandonInFlight: true });
      turn.inFlightPlanHandle = null;
      this.emitLog({
        kind: 'segment_failed',
        detail: `Segment ${turn.nextSegmentIndex} timed out awaiting receipt; marked unknown and released group`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { segmentIndex: turn.nextSegmentIndex, status: 'unknown', reason: 'turn_timeout' },
      });
    } else {
      this.invalidateTurnExecution(turn, 'turn_timeout');
    }

    const canDrain = this.completeAndClearTurnSync(turn, 'turn_timeout');
    if (canDrain && this.pendingMentions.length > 0) {
      void this.enqueue(() => this.drainPendingMentions());
    }
  }

  private async processAdapterEvent(event: AdapterEvent): Promise<void> {
    switch (event.type) {
      case 'message.created':
        if (event.message.platform !== this.platform || event.message.groupId !== this.groupId) {
          return;
        }
        await this.onMessageCreated(event.message);
        break;
      case 'message.recalled':
        if (event.platform !== this.platform || event.groupId !== this.groupId) {
          return;
        }
        await this.onMessageRecalled(event);
        break;
      case 'message.updated':
        if (event.platform !== this.platform || event.groupId !== this.groupId) {
          return;
        }
        await this.onMessageUpdated(event);
        break;
      case 'group.sendabilityChanged':
        break;
    }
  }

  private async isDailySendLimitExhausted(): Promise<boolean> {
    if (this.dailySendLedger === undefined) {
      return false;
    }
    try {
      return await this.dailySendLedger.isExhausted({
        platform: this.platform,
        groupId: this.groupId,
      });
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Failed to read daily send limit status: ${formatErrorDetail(error)}`,
        data: { phase: 'daily_send_limit_status' },
      });
      return false;
    }
  }

  private async getBudgetFlags(): Promise<{
    budgetExhausted: boolean;
    mentionBudgetExhausted: boolean;
  }> {
    if (this.budgetLedger === undefined) {
      return { budgetExhausted: false, mentionBudgetExhausted: false };
    }
    try {
      const status = await this.budgetLedger.getGroupStatus(this.groupId, this.platform);
      return {
        budgetExhausted: status.nonMentionExhausted,
        // If fixed_reply degrade is enabled, allow direct mentions through gate so responder
        // can enforce fixedReplyCooldownMs and return the rate-limited degrade decision.
        mentionBudgetExhausted: this.degradeFixedReplyEnabled ? false : status.hardLimitExhausted,
      };
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Failed to read budget status: ${formatErrorDetail(error)}`,
        data: { phase: 'budget_status' },
      });
      return { budgetExhausted: false, mentionBudgetExhausted: false };
    }
  }

  private async onMessageCreated(message: ChatMessage): Promise<void> {
    let inserted: boolean;
    let updatedExisting: boolean;
    try {
      const insertRes = await this.store.insertMessage(message);
      inserted = insertRes.inserted;
      updatedExisting = insertRes.updated === true;
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.insertMessage failed: ${formatErrorDetail(error)}`,
        data: { phase: 'store_insert', messageId: message.messageId },
      });
      return;
    }

    if (this.stopped) {
      return;
    }

    if (!inserted) {
      if (updatedExisting) {
        this.contextMutationEpoch += 1;
        await this.handleMessageUpdatedInStore(message.messageId);
        return;
      }
      if (
        this.platform === 'sim' &&
        message.isHistoryBackfill !== true &&
        !message.isSelf &&
        message.sender.userId !== this.selfUserId &&
        message.recalled !== true
      ) {
        this.emitLog({
          kind: 'gate_decision',
          detail: '重复推送跳过',
          data: {
            action: 'skip',
            reason: 'duplicate_message',
          },
        });
      }
      return;
    }

    if (
      message.isHistoryBackfill === true ||
      message.isSelf ||
      message.sender.userId === this.selfUserId
    ) {
      return;
    }

    // Always re-read the authoritative stored message (current revision / recalled tombstone)
    // so out-of-order edits arriving before create never trigger with stale segments.
    let authoritative = message;
    try {
      const stored = await this.store.getMessage({
        platform: message.platform,
        groupId: message.groupId,
        messageId: message.messageId,
      });
      if (stored !== null) {
        authoritative = stored;
      }
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.getMessage failed after insert: ${formatErrorDetail(error)}`,
        data: { phase: 'store_get_after_insert', messageId: message.messageId },
      });
    }

    if (this.stopped) {
      return;
    }

    // Only newly-admitted real-time non-recalled non-self messages participate in gating or turns.
    if (
      authoritative.recalled === true ||
      this.isMessageKnownRecalled(authoritative.messageId) ||
      authoritative.isHistoryBackfill === true ||
      authoritative.isSelf ||
      authoritative.sender.userId === this.selfUserId
    ) {
      return;
    }

    if (this.state === 'thinking' || this.state === 'typing') {
      await this.onInboundDuringActiveTurn(authoritative);
      return;
    }

    await this.evaluateGateForMessage(authoritative);
  }

  private async evaluateGateForMessage(message: ChatMessage): Promise<void> {
    if (
      this.stopped ||
      this.isMessageKnownRecalled(message.messageId) ||
      message.recalled === true
    ) {
      return;
    }

    const nowMs = this.clock.now();
    const probeEligible = this.canAttemptProbeNow(nowMs);
    const effectiveSendable = this.sendable || probeEligible;

    if (!effectiveSendable) {
      return;
    }

    if (!this.hasValidSendCredential(message.messageId)) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Gate skipped ${message.messageId} (invalid_passive_token)`,
        data: {
          action: 'skip',
          reason: 'invalid_passive_token',
          messageId: message.messageId,
        },
      });
      return;
    }

    if (await this.isDailySendLimitExhausted()) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Gate skipped ${message.messageId} (daily_send_limit_reached)`,
        data: {
          action: 'skip',
          reason: 'daily_send_limit_reached',
          messageId: message.messageId,
        },
      });
      return;
    }

    const budgetFlags = await this.getBudgetFlags();
    if (this.stopped || (!this.sendable && !this.canAttemptProbeNow(this.clock.now()))) {
      return;
    }

    const key = `${this.platform}:${this.groupId}`;
    const msSinceLastReply = this.speakGate
      .getActivityTracker()
      .getMsSinceLastBotReply(key, this.clock.now());
    const inCooldown =
      msSinceLastReply !== null &&
      this.behavior.cooldownMs > 0 &&
      msSinceLastReply < this.behavior.cooldownMs;

    let decision: GateDecision;
    try {
      decision = await this.speakGate.evaluateMessage({
        message,
        inserted: true,
        groupSendable: effectiveSendable,
        budgetExhausted: budgetFlags.budgetExhausted,
        mentionBudgetExhausted: budgetFlags.mentionBudgetExhausted,
        ...(this.activityOverride !== undefined ? { activityOverride: this.activityOverride } : {}),
        signal: this.stopAbortController.signal,
        canProceed: () =>
          !this.stopped &&
          (this.sendable || this.canAttemptProbeNow(this.clock.now())) &&
          this.hasValidSendCredential(message.messageId) &&
          !this.isMessageKnownRecalled(message.messageId),
      });
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `SpeakGate.evaluateMessage failed: ${formatErrorDetail(error)}`,
        data: { phase: 'gate_evaluate', messageId: message.messageId },
      });
      return;
    }

    this.emitLog({
      kind: 'gate_decision',
      detail: `Gate decided ${decision.action} (${decision.reason})`,
      data: {
        action: decision.action,
        reason: decision.reason,
        messageId: message.messageId,
        inCooldown,
        ...(decision.probability !== undefined ? { probability: decision.probability } : {}),
        ...(decision.delayMs !== undefined ? { delayMs: decision.delayMs } : {}),
        ...(decision.quotaScope !== undefined ? { quotaScope: decision.quotaScope } : {}),
      },
    });

    if (this.stopped) {
      return;
    }

    const stillAllowed = this.sendable || this.canAttemptProbeNow(this.clock.now());
    if (!stillAllowed) {
      return;
    }

    if (decision.action === 'skip') {
      return;
    }

    if (decision.action === 'debounce') {
      this.cancelCooldownTimer();
      this.transitionState('debouncing', decision.reason);
      const flushAtMs = decision.flushAtMs ?? this.clock.now() + (decision.delayMs ?? 0);
      this.scheduleDebounceTimer(flushAtMs);
      return;
    }

    // decision.action === 'respond_now'
    this.cancelDebounceTimer();
    this.cancelCooldownTimer();
    const triggerMessage = decision.triggerMessage ?? message;
    const isDirectMention = decision.addressing?.isDirectMention === true;
    await this.startNewTurn(
      triggerMessage,
      isDirectMention,
      !this.sendable && this.canAttemptProbeNow(this.clock.now()),
      decision.quotaConsumed === true,
    );
  }

  private scheduleDebounceTimer(flushAtMs: number): void {
    if (this.debounceFlushAtMs === flushAtMs && this.debounceAbortController !== null) {
      return;
    }
    this.cancelDebounceTimer();
    this.debounceFlushAtMs = flushAtMs;
    const token = this.debounceToken;
    const controller = new AbortController();
    this.debounceAbortController = controller;
    const delayMs = Math.max(0, flushAtMs - this.clock.now());

    void this.clock
      .sleep(delayMs, controller.signal)
      .then(() =>
        this.enqueue(async () => {
          if (this.stopped || this.state !== 'debouncing' || token !== this.debounceToken) {
            return;
          }
          this.debounceAbortController = null;
          this.debounceFlushAtMs = null;
          await this.onDebounceFlushed();
        }),
      )
      .catch((error: unknown) => {
        if (!isAbortError(error)) {
          this.emitLog({
            kind: 'error',
            detail: `Debounce timer error: ${formatErrorDetail(error)}`,
            data: { phase: 'debounce_timer' },
          });
        }
      });
  }

  private async onDebounceFlushed(): Promise<void> {
    const nowMs = this.clock.now();
    const probeEligible = this.canAttemptProbeNow(nowMs);
    const effectiveSendable = this.sendable || probeEligible;

    if (this.stopped || !effectiveSendable) {
      this.speakGate.clearWindow(this.groupId, this.platform);
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    const pendingTriggerId = this.speakGate.getPendingWindow(this.groupId, this.platform)
      ?.triggerMessage.messageId;
    if (!this.hasValidSendCredential(pendingTriggerId)) {
      this.speakGate.clearWindow(this.groupId, this.platform);
      this.emitLog({
        kind: 'gate_decision',
        detail: 'Window flush skipped (invalid_passive_token)',
        data: { action: 'skip', reason: 'invalid_passive_token' },
      });
      this.transitionState('idle', 'invalid_passive_token');
      return;
    }

    if (await this.isDailySendLimitExhausted()) {
      this.speakGate.clearWindow(this.groupId, this.platform);
      this.emitLog({
        kind: 'gate_decision',
        detail: 'Window flush skipped (daily_send_limit_reached)',
        data: { action: 'skip', reason: 'daily_send_limit_reached' },
      });
      this.transitionState('idle', 'daily_send_limit_reached');
      return;
    }

    const budgetFlags = await this.getBudgetFlags();
    if (this.stopped) {
      return;
    }
    const stillSendable = this.sendable || this.canAttemptProbeNow(this.clock.now());
    if (!stillSendable) {
      this.speakGate.clearWindow(this.groupId, this.platform);
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    const key = `${this.platform}:${this.groupId}`;
    const msSinceLastReply = this.speakGate
      .getActivityTracker()
      .getMsSinceLastBotReply(key, this.clock.now());
    const inCooldown =
      msSinceLastReply !== null &&
      this.behavior.cooldownMs > 0 &&
      msSinceLastReply < this.behavior.cooldownMs;

    const decision = this.speakGate.flushWindow(this.groupId, {
      platform: this.platform,
      groupSendable: stillSendable,
      budgetExhausted: budgetFlags.budgetExhausted,
      mentionBudgetExhausted: budgetFlags.mentionBudgetExhausted,
      ...(this.activityOverride !== undefined ? { activityOverride: this.activityOverride } : {}),
    });

    this.emitLog({
      kind: 'gate_decision',
      detail: `Window flush decided ${decision.action} (${decision.reason})`,
      data: {
        action: decision.action,
        reason: decision.reason,
        inCooldown,
        ...(decision.probability !== undefined ? { probability: decision.probability } : {}),
        ...(decision.quotaScope !== undefined ? { quotaScope: decision.quotaScope } : {}),
        ...(decision.triggerMessage !== undefined
          ? { triggerMessageId: decision.triggerMessage.messageId }
          : {}),
      },
    });

    if (this.stopped || (!this.sendable && !this.canAttemptProbeNow(this.clock.now()))) {
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    if (decision.action !== 'respond_now' || decision.triggerMessage === undefined) {
      this.transitionState('idle', decision.reason);
      await this.drainPendingMentions();
      return;
    }

    // Re-read authoritative message revision & re-verify addressing from Store before starting turn.
    let triggerMsg = decision.triggerMessage;
    try {
      const stored = await this.store.getMessage({
        platform: this.platform,
        groupId: this.groupId,
        messageId: triggerMsg.messageId,
      });
      if (stored !== null) {
        triggerMsg = stored;
      }
    } catch {
      // Proceed with snapshot if lookup failed.
    }

    if (
      this.stopped ||
      triggerMsg.recalled === true ||
      this.isMessageKnownRecalled(triggerMsg.messageId)
    ) {
      this.transitionState('idle', 'trigger_recalled');
      await this.drainPendingMentions();
      return;
    }

    let freshAddressing = decision.addressing;
    try {
      freshAddressing = await detectAddressing({
        message: triggerMsg,
        selfUserId: this.selfUserId,
        aliases: this.behavior.aliases,
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.store,
      });
    } catch {
      // Keep prior addressing if detection failed transiently.
    }

    if (this.stopped) {
      return;
    }

    const isProbe = !this.sendable && this.canAttemptProbeNow(this.clock.now());
    if (!this.sendable && !isProbe) {
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    if (!this.hasValidSendCredential(triggerMsg.messageId)) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Window flush trigger skipped (invalid_passive_token: ${triggerMsg.messageId})`,
        data: {
          action: 'skip',
          reason: 'invalid_passive_token',
          messageId: triggerMsg.messageId,
        },
      });
      this.transitionState('idle', 'invalid_passive_token');
      return;
    }

    await this.startNewTurn(
      triggerMsg,
      freshAddressing?.isDirectMention === true,
      isProbe,
      decision.quotaConsumed === true && decision.triggerMessage.messageId === triggerMsg.messageId,
    );
  }

  private checkReplanTriggerLimits(
    triggerMessage: ChatMessage,
    isDirectMention: boolean,
    turn: ActiveTurn,
    nowMs: number = this.clock.now(),
  ):
    | { readonly allowed: true }
    | {
        readonly allowed: false;
        readonly reason:
          'bot_reply_rate_limit' | 'speaker_reply_loop_limit' | 'mention_quota_exceeded';
        readonly quotaScope?: 'user' | 'group' | 'global';
      } {
    if (isDirectMention && this.speakGate.isBotSenderMessage(triggerMessage)) {
      if (
        !this.behavior.allowReplyToBots ||
        !this.speakGate.checkBotReplyRateLimit(this.platform, this.groupId, nowMs)
      ) {
        return { allowed: false, reason: 'bot_reply_rate_limit' };
      }
    }

    if (
      !this.speakGate.isHumanMentionExemptFromLoopBreaker(triggerMessage, isDirectMention) &&
      !this.speakGate.checkSpeakerReplyLoopBreaker(
        this.platform,
        this.groupId,
        triggerMessage.sender.userId,
        nowMs,
      )
    ) {
      return { allowed: false, reason: 'speaker_reply_loop_limit' };
    }

    if (isDirectMention && !turn.consumedMentionQuotaMessageIds.has(triggerMessage.messageId)) {
      const quota = this.speakGate.getMentionQuotaTrackerForMessage(triggerMessage).checkQuota(
        {
          platform: this.platform,
          groupId: this.groupId,
          userId: triggerMessage.sender.userId,
        },
        nowMs,
      );
      if (!quota.allowed) {
        return {
          allowed: false,
          reason: 'mention_quota_exceeded',
          ...(quota.exceededScope !== undefined ? { quotaScope: quota.exceededScope } : {}),
        };
      }
    }

    return { allowed: true };
  }

  private async onInboundDuringActiveTurn(message: ChatMessage): Promise<void> {
    const turn = this.activeTurn;
    if (
      turn === null ||
      turn.invalidated ||
      this.stopped ||
      !this.canTurnProceed(turn) ||
      message.recalled === true ||
      this.isMessageKnownRecalled(message.messageId)
    ) {
      return;
    }

    const isBotSender = this.speakGate.isBotSenderMessage(message);
    if (
      this.blacklistSet.has(message.sender.userId) ||
      (!this.behavior.allowReplyToBots && isBotSender)
    ) {
      return;
    }

    let addressing: AddressingResult;
    try {
      addressing = await detectAddressing({
        message,
        selfUserId: this.selfUserId,
        aliases: this.behavior.aliases,
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.store,
      });
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `detectAddressing failed during active turn: ${formatErrorDetail(error)}`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { phase: 'active_turn_addressing' },
      });
      addressing = {
        strength: 'none',
        isDirectMention: false,
        hasWeakSignal: false,
        signals: [],
        ignoredAsSelf: false,
        ignoredAsKnownBot: false,
      };
    }

    if (
      this.stopped ||
      turn.invalidated ||
      this.activeTurn?.turnId !== turn.turnId ||
      !this.canTurnProceed(turn) ||
      this.isMessageKnownRecalled(message.messageId)
    ) {
      return;
    }

    // Bot non-mention messages still enter store & context, but MUST NOT affect
    // active-turn new message counters or group activity rate.
    if (isBotSender && !addressing.isDirectMention) {
      return;
    }

    const groupKey = `${this.platform}:${this.groupId}`;
    this.speakGate.getActivityTracker().recordInboundMessage(groupKey, this.clock.now());

    if (addressing.isDirectMention) {
      const nowMs = this.clock.now();
      if (
        isBotSender &&
        !this.speakGate.checkBotReplyRateLimit(this.platform, this.groupId, nowMs)
      ) {
        this.emitLog({
          kind: 'gate_decision',
          detail: `Mid-turn bot mention skipped (bot_reply_rate_limit: ${message.messageId})`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: { action: 'skip', reason: 'bot_reply_rate_limit', messageId: message.messageId },
        });
        return;
      }
      if (
        !this.speakGate.isHumanMentionExemptFromLoopBreaker(message, true) &&
        !this.speakGate.checkSpeakerReplyLoopBreaker(
          this.platform,
          this.groupId,
          message.sender.userId,
          nowMs,
        )
      ) {
        this.emitLog({
          kind: 'gate_decision',
          detail: `Mid-turn mention skipped (speaker_reply_loop_limit: ${message.messageId})`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: {
            action: 'skip',
            reason: 'speaker_reply_loop_limit',
            messageId: message.messageId,
          },
        });
        return;
      }
      this.enqueuePendingMention(message, addressing, turn.turnId);
    }

    if (this.state === 'thinking') {
      turn.newMessagesDuringThinking += 1;
      return;
    }

    if (this.state === 'typing') {
      turn.newMessagesDuringTyping += 1;
      const thresholdHit = turn.newMessagesDuringTyping >= this.behavior.replanNewMessageThreshold;
      const shouldInvalidate = thresholdHit || addressing.isDirectMention;

      if (!shouldInvalidate) {
        return;
      }

      if (turn.replanCount === 0) {
        if (turn.hasUnknownOutcome) {
          return;
        }
        const nowMs = this.clock.now();
        if (addressing.isDirectMention) {
          const mentionQuota = this.speakGate.getMentionQuotaTrackerForMessage(message).checkQuota(
            {
              platform: this.platform,
              groupId: this.groupId,
              userId: message.sender.userId,
            },
            nowMs,
          );
          if (!mentionQuota.allowed) {
            if (!thresholdHit) {
              this.removePendingMentionByMessageId(message.messageId);
              return;
            }
            const origCheck = this.checkReplanTriggerLimits(
              turn.triggerMessage,
              turn.isDirectMention,
              turn,
              nowMs,
            );
            if (!origCheck.allowed) {
              return;
            }
          }
        } else {
          const origCheck = this.checkReplanTriggerLimits(
            turn.triggerMessage,
            turn.isDirectMention,
            turn,
            nowMs,
          );
          if (!origCheck.allowed) {
            return;
          }
        }

        const reason = addressing.isDirectMention
          ? 'mention_during_typing'
          : 'new_messages_during_typing';
        await this.triggerReplanFromTyping(turn, reason);
      } else {
        await this.invalidateSecondVersion(turn, 'second_plan_invalidated_during_typing');
      }
    }
  }

  private async startNewTurn(
    triggerMessage: ChatMessage,
    isDirectMention: boolean,
    isProbeTurn = false,
    quotaAlreadyConsumed = isDirectMention,
  ): Promise<void> {
    if (this.stopped || (!this.sendable && !isProbeTurn)) {
      return;
    }
    if (this.isMessageKnownRecalled(triggerMessage.messageId) || triggerMessage.recalled === true) {
      return;
    }

    this.cancelDebounceTimer();
    this.cancelCooldownTimer();

    const nowMs = this.clock.now();
    if (isProbeTurn) {
      this.probeInFlight = true;
      this.unsendableProbeAtMs =
        this.behavior.unsendableProbeIntervalMs > 0
          ? nowMs + this.behavior.unsendableProbeIntervalMs
          : null;
    }

    const turnId = this.nextTurnId + 1;
    this.nextTurnId = turnId;
    const deadlineMs = nowMs + this.behavior.turnTimeoutMs;

    const relevantMessageIds = new Set<string>([triggerMessage.messageId]);
    const triggerReplyTarget = resolveReplyTargetMessageId(triggerMessage);
    if (triggerReplyTarget !== undefined) {
      relevantMessageIds.add(triggerReplyTarget);
    }

    const consumedMentionQuotaMessageIds = new Set<string>();
    const recordedBotReplyMessageIds = new Set<string>();
    if (isDirectMention && quotaAlreadyConsumed) {
      consumedMentionQuotaMessageIds.add(triggerMessage.messageId);
      if (this.speakGate.isBotSenderMessage(triggerMessage)) {
        recordedBotReplyMessageIds.add(triggerMessage.messageId);
      }
    }

    const turn: ActiveTurn = {
      turnId,
      planVersion: 1,
      replanCount: 0,
      startedAtMs: nowMs,
      deadlineMs,
      isProbeTurn,
      triggerMessage,
      isDirectMention,
      newMessagesDuringThinking: 0,
      newMessagesDuringTyping: 0,
      relevantMessageIds,
      contextMessageIds: new Set<string>([triggerMessage.messageId]),
      sentCountInTurn: 0,
      turnTimeoutController: new AbortController(),
      modelAbortController: null,
      typingAbortController: null,
      inFlightPlanHandle: null,
      inFlightReservationId: null,
      inFlightSendStartedAtMs: null,
      segments: [],
      segmentStickerMeta: new Map<number, PlannedStickerSegmentMeta>(),
      nextSegmentIndex: 0,
      awaitingSegmentAck: false,
      pendingReplanAfterAck: false,
      pendingContextReplan: false,
      pendingTerminationAfterAck: false,
      hasUnknownOutcome: false,
      consumedMentionQuotaMessageIds,
      recordedBotReplyMessageIds,
      recordedSpeakerReplyUserIds: new Set<string>(),
      timedOut: false,
      invalidated: false,
    };

    this.activeTurn = turn;
    this.scheduleTurnDeadlineTimer(turn);
    this.transitionState('thinking', isDirectMention ? 'direct_mention' : 'gate_hit', turn);
    await this.launchResponderAttempt(turn, false);
  }

  private scheduleTurnDeadlineTimer(turn: ActiveTurn): void {
    const remainingMs = Math.max(0, turn.deadlineMs - this.clock.now());
    void this.clock
      .sleep(remainingMs, turn.turnTimeoutController.signal)
      .then(() => {
        this.preemptOnTurnTimeout(turn);
      })
      .catch((error: unknown) => {
        if (!isAbortError(error)) {
          this.emitLog({
            kind: 'error',
            detail: `Turn timeout timer error: ${formatErrorDetail(error)}`,
            turnId: turn.turnId,
            data: { phase: 'turn_timeout_timer' },
          });
        }
      });
  }

  private isStickerSendEnabled(): boolean {
    return (
      this.stickersConfig.enabled === true &&
      this.stickersConfig.send.enabled === true &&
      this.stickerSelector !== undefined &&
      this.canSendImage
    );
  }

  private getLastStickerSentAtMs(): number | null {
    return this.getExternalLastStickerSentAtMs !== undefined
      ? this.getExternalLastStickerSentAtMs()
      : this.localLastStickerSentAtMs;
  }

  private recordGroupStickerSent(timestampMs: number): void {
    this.localLastStickerSentAtMs =
      this.localLastStickerSentAtMs === null
        ? timestampMs
        : Math.max(this.localLastStickerSentAtMs, timestampMs);
    this.onExternalStickerSentConfirmed?.(timestampMs);
  }

  private isGroupStickerInCooldown(nowMs: number): boolean {
    const cooldownMs = this.stickersConfig.send.cooldownMs;
    if (cooldownMs <= 0) {
      return false;
    }
    const lastAt = this.getLastStickerSentAtMs();
    if (lastAt === null) {
      return false;
    }
    if (nowMs < lastAt) {
      return true;
    }
    return nowMs - lastAt < cooldownMs;
  }

  private getAllowedStickerMimes(): readonly SupportedImageMime[] {
    return this.stickersConfig.send.allowGif
      ? STICKER_SEND_ALLOWED_MIMES_WITH_GIF
      : STICKER_SEND_ALLOWED_MIMES_STATIC;
  }

  private getMaxStickerSendFileBytes(): number {
    return this.platform === 'qqbot'
      ? Math.min(this.stickersConfig.maxFileBytes, MAX_QQBOT_DIRECT_UPLOAD_BYTES)
      : this.stickersConfig.maxFileBytes;
  }

  private async computeAvailableStickerEmotions(): Promise<readonly StickerEmotion[]> {
    if (!this.isStickerSendEnabled() || this.stickerSelector === undefined) {
      return [];
    }
    if (this.isGroupStickerInCooldown(this.clock.now())) {
      return [];
    }
    try {
      const allowedMimes = this.getAllowedStickerMimes();
      const maxFileBytes = this.getMaxStickerSendFileBytes();
      if (this.stickerSelector.listAvailableEmotions !== undefined) {
        return await this.stickerSelector.listAvailableEmotions({
          platform: this.platform,
          groupId: this.groupId,
          allowedMimes,
          maxFileBytes,
          verifyMagicBytes: true,
        });
      }
      const candidates = await this.stickerSelector.select({
        platform: this.platform,
        groupId: this.groupId,
        allowedMimes,
        maxFileBytes,
        verifyMagicBytes: true,
      });
      if (candidates.length === 0) {
        return [];
      }
      const availableSet = new Set<StickerEmotion>();
      for (const candidate of candidates) {
        for (const em of candidate.emotions) {
          availableSet.add(em);
        }
      }
      return STICKER_EMOTION_VOCABULARY.filter((em) => availableSet.has(em));
    } catch {
      return [];
    }
  }

  private async selectStickerForEmotion(emotion: string): Promise<SelectedSticker | null> {
    if (!this.isStickerSendEnabled() || this.stickerSelector === undefined) {
      return null;
    }
    if (this.isGroupStickerInCooldown(this.clock.now())) {
      return null;
    }
    try {
      const matches = await this.stickerSelector.select({
        platform: this.platform,
        groupId: this.groupId,
        emotions: [emotion],
        allowedMimes: this.getAllowedStickerMimes(),
        maxFileBytes: this.getMaxStickerSendFileBytes(),
        verifyMagicBytes: true,
        limit: 1,
      });
      return matches[0] ?? null;
    } catch {
      return null;
    }
  }

  private async verifyStickerFileBeforeSend(localPath: string): Promise<boolean> {
    try {
      const st = await lstat(localPath);
      return st.isFile() && !st.isSymbolicLink() && st.size > 0;
    } catch {
      return false;
    }
  }

  private buildPersistedBotMessageSegments(
    plannedMessage: OutgoingMessage,
    stickerMeta?: PlannedStickerSegmentMeta,
  ): Segment[] {
    if (stickerMeta === undefined) {
      return [...plannedMessage.segments];
    }
    const stickerSummary = stickerMeta.caption?.trim() || stickerMeta.emotion;
    return [
      {
        type: 'image',
        localPath: stickerMeta.localPath,
        subType: 'sticker',
        ...(stickerSummary.length > 0 ? { summary: stickerSummary } : {}),
      },
    ];
  }

  private emitStickerSendWarning(
    sha256Prefix: string,
    failureReason: string,
    turnId?: number,
    planVersion?: number,
  ): void {
    this.emitLog({
      kind: 'warning',
      detail: `表情包发送失败，已丢弃 (sha256=${sha256Prefix}, reason=${failureReason})`,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(planVersion !== undefined ? { planVersion } : {}),
      data: {
        reason: 'sticker_send_failed',
        failureReason,
        sha256Prefix,
      },
    });
  }

  private async launchResponderAttempt(turn: ActiveTurn, isReplan: boolean): Promise<void> {
    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.hasUnknownOutcome ||
      this.activeTurn?.turnId !== turn.turnId
    ) {
      return;
    }

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    if (!this.hasValidSendCredential(turn.triggerMessage.messageId)) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Turn ${turn.turnId} silenced before LLM call (invalid_passive_token)`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { action: 'skip', reason: 'invalid_passive_token' },
      });
      await this.completeAndClearTurn(turn, 'invalid_passive_token');
      return;
    }

    if (await this.isDailySendLimitExhausted()) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Turn ${turn.turnId} silenced before LLM call (daily_send_limit_reached)`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { action: 'skip', reason: 'daily_send_limit_reached' },
      });
      await this.completeAndClearTurn(turn, 'daily_send_limit_reached');
      return;
    }

    if (
      isReplan &&
      turn.isDirectMention &&
      !turn.consumedMentionQuotaMessageIds.has(turn.triggerMessage.messageId)
    ) {
      const preQuota = this.speakGate
        .getMentionQuotaTrackerForMessage(turn.triggerMessage)
        .checkQuota(
          {
            platform: this.platform,
            groupId: this.groupId,
            userId: turn.triggerMessage.sender.userId,
          },
          this.clock.now(),
        );
      if (!preQuota.allowed) {
        this.emitLog({
          kind: 'gate_decision',
          detail: `Turn ${turn.turnId} replan skipped due to mention quota (${preQuota.exceededScope})`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: {
            action: 'skip',
            reason: 'mention_quota_exceeded',
            ...(preQuota.exceededScope !== undefined ? { quotaScope: preQuota.exceededScope } : {}),
          },
        });
        await this.completeAndClearTurn(turn, 'mention_quota_exceeded');
        return;
      }
    }

    this.emitLog({
      kind: 'turn_started',
      detail: isReplan
        ? `Turn ${turn.turnId} replanning v${turn.planVersion}`
        : `Turn ${turn.turnId} planning v${turn.planVersion}`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: {
        triggerMessageId: turn.triggerMessage.messageId,
        isDirectMention: turn.isDirectMention,
        replan: isReplan,
      },
    });

    const epochBeforeRead = this.contextMutationEpoch;
    let recentMessages: ChatMessage[];
    try {
      recentMessages = await this.loadMergedContextMessages(this.behavior.contextMessages);
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.recentMessages failed: ${formatErrorDetail(error)}`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { phase: 'load_context' },
      });
      await this.completeAndClearTurn(turn, 'store_error');
      return;
    }

    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      turn.hasUnknownOutcome ||
      this.activeTurn?.turnId !== turn.turnId
    ) {
      return;
    }

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    turn.contextMessageIds = new Set<string>([turn.triggerMessage.messageId]);
    for (const msg of recentMessages) {
      if (msg.recalled !== true) {
        turn.contextMessageIds.add(msg.messageId);
        if (this.isMessageKnownRecalled(msg.messageId)) {
          if (this.behavior.contextInvalidationAction === 'replan' && turn.replanCount === 0) {
            await this.startReplanAttempt(turn, 'context_message_recalled');
          } else {
            await this.completeAndClearTurn(turn, 'context_message_recalled');
          }
          return;
        }
      }
    }

    if (this.contextMutationEpoch !== epochBeforeRead) {
      try {
        recentMessages = await this.loadMergedContextMessages(this.behavior.contextMessages);
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Store.recentMessages failed after mutation: ${formatErrorDetail(error)}`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: { phase: 'load_context_refresh' },
        });
        await this.completeAndClearTurn(turn, 'store_error');
        return;
      }
      if (
        this.stopped ||
        !this.canTurnProceed(turn) ||
        turn.invalidated ||
        turn.pendingContextReplan ||
        turn.hasUnknownOutcome ||
        this.activeTurn?.turnId !== turn.turnId ||
        this.clock.now() >= turn.deadlineMs
      ) {
        if (this.clock.now() >= turn.deadlineMs && this.activeTurn?.turnId === turn.turnId) {
          await this.completeAndClearTurn(turn, 'turn_timeout');
        }
        return;
      }
      turn.contextMessageIds = new Set<string>([turn.triggerMessage.messageId]);
      for (const msg of recentMessages) {
        if (msg.recalled !== true) {
          turn.contextMessageIds.add(msg.messageId);
          if (this.isMessageKnownRecalled(msg.messageId)) {
            if (this.behavior.contextInvalidationAction === 'replan' && turn.replanCount === 0) {
              await this.startReplanAttempt(turn, 'context_message_recalled');
            } else {
              await this.completeAndClearTurn(turn, 'context_message_recalled');
            }
            return;
          }
        }
      }
    }

    const atPermissions = await this.resolveTurnAtPermissions(recentMessages, turn.triggerMessage);
    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      turn.hasUnknownOutcome ||
      this.activeTurn?.turnId !== turn.turnId
    ) {
      return;
    }

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    if (!this.hasValidSendCredential(turn.triggerMessage.messageId)) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Turn ${turn.turnId} silenced before model call (invalid_passive_token)`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { action: 'skip', reason: 'invalid_passive_token' },
      });
      await this.completeAndClearTurn(turn, 'invalid_passive_token');
      return;
    }

    if (
      isReplan &&
      turn.isDirectMention &&
      !turn.consumedMentionQuotaMessageIds.has(turn.triggerMessage.messageId)
    ) {
      const nowMs = this.clock.now();
      const consumed = this.speakGate
        .getMentionQuotaTrackerForMessage(turn.triggerMessage)
        .tryConsume(
          {
            platform: this.platform,
            groupId: this.groupId,
            userId: turn.triggerMessage.sender.userId,
          },
          nowMs,
        );
      if (!consumed.consumed) {
        this.emitLog({
          kind: 'gate_decision',
          detail: `Turn ${turn.turnId} replan rejected by mention quota (${consumed.exceededScope})`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: {
            action: 'skip',
            reason: 'mention_quota_exceeded',
            ...(consumed.exceededScope !== undefined ? { quotaScope: consumed.exceededScope } : {}),
          },
        });
        await this.completeAndClearTurn(turn, 'mention_quota_exceeded');
        return;
      }
      turn.consumedMentionQuotaMessageIds.add(turn.triggerMessage.messageId);
      if (
        this.speakGate.isBotSenderMessage(turn.triggerMessage) &&
        !turn.recordedBotReplyMessageIds.has(turn.triggerMessage.messageId)
      ) {
        turn.recordedBotReplyMessageIds.add(turn.triggerMessage.messageId);
        this.speakGate.recordBotReplyToBot(this.platform, this.groupId, nowMs);
      }
    }

    const modelController = new AbortController();
    turn.modelAbortController = modelController;
    const capturedTurnId = turn.turnId;
    const capturedVersion = turn.planVersion;

    const selfDisplayName =
      typeof this.selfDisplayNameSource === 'function'
        ? this.selfDisplayNameSource()
        : this.selfDisplayNameSource;

    void (async () => {
      let resolveMediaDescription: MediaCaptionResolver | undefined;
      if (this.resolveMediaDescriptionsForTurn !== undefined && !modelController.signal.aborted) {
        try {
          resolveMediaDescription = await this.resolveMediaDescriptionsForTurn({
            platform: this.platform,
            groupId: this.groupId,
            messages: recentMessages,
            triggerMessage: turn.triggerMessage,
            signal: modelController.signal,
          });
        } catch {
          resolveMediaDescription = undefined;
        }
      }

      const allowedStickerEmotions = modelController.signal.aborted
        ? []
        : await this.computeAvailableStickerEmotions();

      return this.responder.respond({
        platform: this.platform,
        groupId: this.groupId,
        selfUserId: this.selfUserId,
        ...(selfDisplayName !== undefined && selfDisplayName.trim().length > 0
          ? { selfDisplayName: selfDisplayName.trim() }
          : {}),
        messages: recentMessages,
        triggerMessage: turn.triggerMessage,
        turnId: `${turn.turnId}:v${turn.planVersion}`,
        isDirectMention: turn.isDirectMention,
        ...(atPermissions.allowedAtUserIds !== undefined
          ? { allowedAtUserIds: atPermissions.allowedAtUserIds }
          : {}),
        ...(atPermissions.groupMemberIds !== undefined
          ? { groupMemberIds: atPermissions.groupMemberIds }
          : {}),
        ...(allowedStickerEmotions.length > 0 ? { allowedStickerEmotions } : {}),
        ...(resolveMediaDescription !== undefined ? { resolveMediaDescription } : {}),
        signal: modelController.signal,
        onToolCall: (record) => {
          this.emitLog({
            kind: 'tool_call',
            detail: `${record.toolName} status=${record.status} (${record.durationMs}ms, ${record.resultBytes}B)`,
            turnId: capturedTurnId,
            planVersion: capturedVersion,
            data: {
              kind: 'tool_call',
              toolName: record.toolName,
              source: record.source,
              argsSummary: record.argsSummary,
              durationMs: record.durationMs,
              resultBytes: record.resultBytes,
              status: record.status,
              round: record.round,
              turnId: record.turnId,
            },
          });
        },
      });
    })()
      .then((result) =>
        this.enqueue(() => this.onModelCompleted(capturedTurnId, capturedVersion, result)),
      )
      .catch((error: unknown) =>
        this.enqueue(() => this.onModelFailed(capturedTurnId, capturedVersion, error)),
      );
  }

  private async onModelFailed(turnId: number, planVersion: number, error: unknown): Promise<void> {
    const turn = this.activeTurn;
    if (
      this.stopped ||
      turn === null ||
      turn.turnId !== turnId ||
      turn.planVersion !== planVersion ||
      turn.invalidated
    ) {
      return;
    }
    turn.modelAbortController = null;
    this.emitLog({
      kind: 'error',
      detail: `Responder rejected unexpectedly: ${formatErrorDetail(error)}`,
      turnId,
      planVersion,
      data: { phase: 'responder' },
    });
    await this.completeAndClearTurn(turn, 'responder_error');
  }

  private async onModelCompleted(
    turnId: number,
    planVersion: number,
    result: ResponderTurnResult,
  ): Promise<void> {
    const turn = this.activeTurn;
    if (
      this.stopped ||
      !this.canTurnProceed(turn ?? ({ isProbeTurn: false } as ActiveTurn)) ||
      this.state !== 'thinking' ||
      turn === null ||
      turn.turnId !== turnId ||
      turn.planVersion !== planVersion ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      turn.hasUnknownOutcome
    ) {
      return;
    }

    turn.modelAbortController = null;

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    let selectedSticker: SelectedSticker | null = null;
    if (result.outcome === 'send_messages' && result.stickerEmotion !== undefined) {
      selectedSticker = await this.selectStickerForEmotion(result.stickerEmotion);
      if (
        this.stopped ||
        !this.canTurnProceed(turn) ||
        turn.invalidated ||
        turn.pendingContextReplan ||
        this.activeTurn?.turnId !== turnId ||
        this.activeTurn.planVersion !== planVersion
      ) {
        return;
      }
      if (this.clock.now() >= turn.deadlineMs) {
        await this.completeAndClearTurn(turn, 'turn_timeout');
        return;
      }
    }

    const plannedTexts = [
      ...result.messages.map((m) => m.text),
      ...(selectedSticker !== null && result.stickerEmotion !== undefined
        ? [`[表情包 情绪=${result.stickerEmotion} sha256=${selectedSticker.hash.slice(0, 12)}]`]
        : result.stickerEmotion !== undefined
          ? [`[表情包 情绪=${result.stickerEmotion}]`]
          : []),
    ];
    const plannedMessageCount = result.messages.length + (selectedSticker !== null ? 1 : 0);

    this.emitLog({
      kind: 'responder_result',
      detail: `Responder returned ${result.outcome} (${plannedMessageCount} msgs)`,
      turnId,
      planVersion,
      data: {
        outcome: result.outcome,
        firstOutcome: result.firstOutcome,
        finalOutcome: result.finalOutcome,
        retried: result.retried,
        messageCount: plannedMessageCount,
        ...(plannedTexts.length > 0 ? { plannedTexts } : {}),
        ...(result.stickerEmotion !== undefined ? { stickerEmotion: result.stickerEmotion } : {}),
        ...(result.silenceReason !== undefined ? { silenceReason: result.silenceReason } : {}),
        ...(result.settledTokens !== undefined ? { settledTokens: result.settledTokens } : {}),
        ...(result.usage !== undefined ? { usage: result.usage } : {}),
        ...(result.degradeDecision !== undefined
          ? { degradeAction: result.degradeDecision.type }
          : {}),
        ...(result.diagnostic !== undefined ? { diagnostic: result.diagnostic } : {}),
        ...(result.ignoredInfoToolCalls !== undefined
          ? { ignoredInfoToolCalls: result.ignoredInfoToolCalls }
          : {}),
        ...(result.toolRounds !== undefined ? { toolRounds: result.toolRounds } : {}),
        ...(result.toolCalls !== undefined ? { toolCalls: result.toolCalls } : {}),
      },
    });

    if (result.outcome === 'budget_exhausted' && result.degradeDecision?.type === 'fixed_reply') {
      const fixedOutgoing = buildOutgoingMessageFromReply({ text: result.degradeDecision.text });
      turn.segments = [{ message: fixedOutgoing, delayMs: 0 }];
      turn.segmentStickerMeta.clear();
      turn.nextSegmentIndex = 0;
      this.transitionState('typing', 'budget_fixed_reply', turn);
      await this.submitNextTypingSegment(turn);
      return;
    }

    if (result.ignoredInfoToolCalls !== undefined && result.ignoredInfoToolCalls > 0) {
      this.emitLog({
        kind: 'warning',
        detail: `Ignored ${result.ignoredInfoToolCalls} info tool call(s) alongside terminal action`,
        turnId,
        planVersion,
        data: {
          reason: 'tool_call_ignored_with_terminal',
          ignoredInfoToolCalls: result.ignoredInfoToolCalls,
        },
      });
    }

    if (
      result.outcome !== 'send_messages' ||
      (result.messages.length === 0 && result.stickerEmotion === undefined)
    ) {
      await this.completeAndClearTurn(turn, result.outcome);
      return;
    }

    if (result.diagnostic !== undefined) {
      this.emitLog({
        kind: 'warning',
        detail: result.diagnostic,
        turnId,
        planVersion,
        data: { reason: result.diagnosticReason ?? 'sanitized_at_user_id' },
      });
    }

    if (result.stickerEmotion !== undefined && selectedSticker === null) {
      this.emitStickerSendWarning('none', 'no_available_sticker', turnId, planVersion);
    }

    // Check if any mention that arrived during THIS turn is still valid in Store
    const validPendingMention = await this.findFirstValidPendingMention({
      requireQuota: turn.replanCount === 0,
      arrivedDuringTurnId: turn.turnId,
    });
    if (
      this.stopped ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      this.activeTurn?.turnId !== turnId ||
      this.activeTurn.planVersion !== planVersion
    ) {
      return;
    }
    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    const thresholdHit = turn.newMessagesDuringThinking >= this.behavior.replanNewMessageThreshold;
    const staleDuringThinking = thresholdHit || validPendingMention !== null;

    if (staleDuringThinking) {
      if (turn.replanCount === 0) {
        if (validPendingMention !== null) {
          await this.startReplanAttempt(turn, 'mention_during_thinking');
          return;
        }
        // Non-mention threshold hit: verify mention quota (if unconsumed) + bot/loop limits consistently
        const limitCheck = this.checkReplanTriggerLimits(
          turn.triggerMessage,
          turn.isDirectMention,
          turn,
          this.clock.now(),
        );
        if (limitCheck.allowed) {
          await this.startReplanAttempt(turn, 'new_messages_during_thinking');
          return;
        }
        // Quota or rate limit exhausted -> keep v1 instead of bypassing limit
      } else {
        this.emitLog({
          kind: 'plan_invalidated',
          detail: `Second plan v${turn.planVersion} invalidated after thinking`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: { reason: 'second_plan_invalidated_during_thinking' },
        });
        await this.completeAndClearTurn(turn, 'second_plan_invalidated');
        return;
      }
    }

    const epochBeforeHumanize = this.contextMutationEpoch;
    let latestContext: ChatMessage[];
    try {
      latestContext = await this.loadMergedContextMessages(this.behavior.contextMessages);
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.recentMessages failed before humanize: ${formatErrorDetail(error)}`,
        turnId,
        planVersion,
        data: { phase: 'humanize_context' },
      });
      await this.completeAndClearTurn(turn, 'store_error');
      return;
    }

    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      this.activeTurn?.turnId !== turnId ||
      this.activeTurn.planVersion !== planVersion
    ) {
      return;
    }

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    for (const msg of latestContext) {
      if (msg.recalled !== true) {
        turn.contextMessageIds.add(msg.messageId);
      }
    }

    const atPermissions = await this.resolveTurnAtPermissions(latestContext, turn.triggerMessage);
    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      this.activeTurn?.turnId !== turnId ||
      this.activeTurn.planVersion !== planVersion
    ) {
      return;
    }

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    if (this.contextMutationEpoch !== epochBeforeHumanize) {
      for (const id of turn.contextMessageIds) {
        if (this.isMessageKnownRecalled(id)) {
          if (
            id !== turn.triggerMessage.messageId &&
            this.behavior.contextInvalidationAction === 'replan' &&
            turn.replanCount === 0
          ) {
            await this.startReplanAttempt(turn, 'context_message_recalled');
          } else {
            await this.completeAndClearTurn(turn, 'context_message_recalled');
          }
          return;
        }
      }
    }

    if (result.messages.length === 0 && selectedSticker === null) {
      await this.completeAndClearTurn(turn, 'no_sendable_sticker');
      return;
    }

    let textSegments: readonly PlannedSendSegment[] = [];
    if (result.messages.length > 0) {
      try {
        const textMaxMessages =
          selectedSticker !== null
            ? Math.max(1, this.behavior.maxReplyMessages - 1)
            : this.behavior.maxReplyMessages;
        const validationBase = {
          platform: this.platform,
          groupId: this.groupId,
          selfUserId: this.selfUserId,
          contextMessages: latestContext,
          ...(atPermissions.allowedAtUserIds !== undefined
            ? { allowedAtUserIds: atPermissions.allowedAtUserIds }
            : {}),
          ...(atPermissions.groupMemberIds !== undefined
            ? { groupMemberIds: atPermissions.groupMemberIds }
            : {}),
        };
        let humanized = humanizeReplies({
          items: result.messages,
          config: this.humanizeConfig,
          maxMessages: textMaxMessages,
          maxMessageChars: this.behavior.maxReplyChars,
          contextMessages: latestContext,
          triggerMessage: turn.triggerMessage,
          isDirectMention: turn.isDirectMention,
          random: this.random,
          stripInvalidAtUserId: true,
          validationContext: validationBase,
        });

        if (
          selectedSticker !== null &&
          humanized.policyRejected &&
          humanized.policyViolations.every((v) => v.kind === 'too_many_messages')
        ) {
          this.emitStickerSendWarning(
            selectedSticker.hash.slice(0, 12),
            'max_reply_messages_exceeded',
            turnId,
            planVersion,
          );
          selectedSticker = null;
          humanized = humanizeReplies({
            items: result.messages,
            config: this.humanizeConfig,
            maxMessages: this.behavior.maxReplyMessages,
            maxMessageChars: this.behavior.maxReplyChars,
            contextMessages: latestContext,
            triggerMessage: turn.triggerMessage,
            isDirectMention: turn.isDirectMention,
            random: this.random,
            stripInvalidAtUserId: true,
            validationContext: validationBase,
          });
        }

        if (humanized.strippedAtNotices !== undefined && humanized.strippedAtNotices.length > 0) {
          this.emitLog({
            kind: 'warning',
            detail: humanized.strippedAtNotices.join('; '),
            turnId,
            planVersion,
            data: { reason: 'stripped_post_segmentation_at_user_id' },
          });
        }

        if (humanized.policyRejected) {
          this.emitLog({
            kind: 'plan_invalidated',
            detail: `Post-segmentation policy rejected plan: ${humanized.policyViolations.map((v) => v.detail).join('; ')}`,
            turnId,
            planVersion,
            data: { reason: 'post_segmentation_policy_rejected' },
          });
          await this.completeAndClearTurn(turn, 'post_segmentation_policy_rejected');
          return;
        }

        textSegments = humanized.segments;
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `humanizeReplies failed: ${formatErrorDetail(error)}`,
          turnId,
          planVersion,
          data: { phase: 'humanize' },
        });
        await this.completeAndClearTurn(turn, 'humanize_error');
        return;
      }
    }

    turn.segmentStickerMeta.clear();
    let segments: readonly PlannedSendSegment[] = textSegments;
    if (selectedSticker !== null) {
      if (textSegments.length >= this.behavior.maxReplyMessages) {
        this.emitStickerSendWarning(
          selectedSticker.hash.slice(0, 12),
          'max_reply_messages_exceeded',
          turnId,
          planVersion,
        );
      } else {
        const stickerOutgoing: OutgoingMessage = {
          segments: [{ type: 'image', localPath: selectedSticker.localPath }],
        };
        const stickerDelayMs = computeTypingDelayMs(
          {
            index: textSegments.length,
            segments: stickerOutgoing.segments,
            isMediaOnly: true,
          },
          this.humanizeConfig,
        );
        turn.segmentStickerMeta.set(textSegments.length, {
          hash: selectedSticker.hash,
          localPath: selectedSticker.localPath,
          emotion: result.stickerEmotion!,
          caption: selectedSticker.caption,
        });
        segments = [...textSegments, { message: stickerOutgoing, delayMs: stickerDelayMs }];
      }
    }

    if (segments.length === 0) {
      await this.completeAndClearTurn(turn, 'dedup_all_dropped');
      return;
    }

    if (typeof this.sendScheduler.getQuotaStatus === 'function') {
      const quota = this.sendScheduler.getQuotaStatus(this.groupId, {
        passiveToken: turn.triggerMessage.messageId,
      });
      if (quota.sendPolicy.mode === 'passive-only') {
        if (
          !quota.credentialValid ||
          (quota.credentialRemainingUses !== null && quota.credentialRemainingUses < 1)
        ) {
          this.emitLog({
            kind: 'plan_invalidated',
            detail: `Turn ${turn.turnId} plan invalidated before typing (invalid_passive_token)`,
            turnId,
            planVersion,
            data: {
              reason: 'invalid_passive_token',
              triggerMessageId: turn.triggerMessage.messageId,
            },
          });
          await this.completeAndClearTurn(turn, 'invalid_passive_token');
          return;
        }
        if (quota.credentialRemainingUses !== null) {
          let totalSubMessages = 0;
          let keptCount = 0;
          for (const seg of segments) {
            const segSubCount = Math.max(
              1,
              typeof this.sendScheduler.countSegmentSubMessages === 'function'
                ? this.sendScheduler.countSegmentSubMessages(seg.message)
                : 1,
            );
            if (totalSubMessages + segSubCount > quota.credentialRemainingUses) {
              break;
            }
            totalSubMessages += segSubCount;
            keptCount += 1;
          }
          if (keptCount === 0) {
            for (const droppedSticker of turn.segmentStickerMeta.values()) {
              this.emitStickerSendWarning(
                droppedSticker.hash.slice(0, 12),
                'invalid_passive_token',
                turnId,
                planVersion,
              );
            }
            turn.segmentStickerMeta.clear();
            this.emitLog({
              kind: 'plan_invalidated',
              detail: `Turn ${turn.turnId} plan invalidated before typing (invalid_passive_token)`,
              turnId,
              planVersion,
              data: {
                reason: 'invalid_passive_token',
                triggerMessageId: turn.triggerMessage.messageId,
              },
            });
            await this.completeAndClearTurn(turn, 'invalid_passive_token');
            return;
          }
          if (keptCount < segments.length) {
            const originalCount = segments.length;
            segments = segments.slice(0, keptCount);
            for (const [segIdx, droppedSticker] of turn.segmentStickerMeta.entries()) {
              if (segIdx >= segments.length) {
                turn.segmentStickerMeta.delete(segIdx);
                this.emitStickerSendWarning(
                  droppedSticker.hash.slice(0, 12),
                  'passive_token_budget_truncated',
                  turnId,
                  planVersion,
                );
              }
            }
            this.emitLog({
              kind: 'warning',
              detail: `Turn ${turn.turnId} truncated reply segments from ${originalCount} to ${segments.length} due to passive remainingUses=${quota.credentialRemainingUses}`,
              turnId,
              planVersion,
              data: {
                reason: 'passive_token_budget_truncated',
                originalSegments: originalCount,
                keptSegments: segments.length,
                remainingUses: quota.credentialRemainingUses,
                triggerMessageId: turn.triggerMessage.messageId,
              },
            });
          }
        }
      }
    }

    for (const seg of segments) {
      if (seg.message.replyTo !== undefined) {
        turn.relevantMessageIds.add(seg.message.replyTo);
      }
    }

    turn.segments = segments;
    turn.nextSegmentIndex = 0;
    turn.newMessagesDuringTyping = 0;
    this.transitionState('typing', 'plan_ready', turn);
    await this.scheduleNextTypingSegment(turn);
  }

  private async findFirstValidPendingMention(options: {
    requireQuota: boolean;
    arrivedDuringTurnId?: number;
  }): Promise<PendingMentionEntry | null> {
    const nowMs = this.clock.now();
    for (let i = 0; i < this.pendingMentions.length;) {
      const candidate = this.pendingMentions[i];
      if (candidate === undefined) {
        this.pendingMentions.splice(i, 1);
        continue;
      }
      if (
        options.arrivedDuringTurnId !== undefined &&
        candidate.arrivedDuringTurnId !== options.arrivedDuringTurnId
      ) {
        i += 1;
        continue;
      }
      if (this.isMessageKnownRecalled(candidate.message.messageId)) {
        this.pendingMentions.splice(i, 1);
        continue;
      }
      let stored: ChatMessage | null;
      try {
        stored = await this.store.getMessage({
          platform: this.platform,
          groupId: this.groupId,
          messageId: candidate.message.messageId,
        });
      } catch {
        stored = candidate.message;
      }
      if (
        stored === null ||
        stored.recalled === true ||
        this.isMessageKnownRecalled(candidate.message.messageId)
      ) {
        this.pendingMentions.splice(i, 1);
        continue;
      }

      let addressing = candidate.addressing;
      try {
        addressing = await detectAddressing({
          message: stored,
          selfUserId: this.selfUserId,
          aliases: this.behavior.aliases,
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.behavior.allowReplyToBots,
          store: this.store,
        });
      } catch {
        // Keep cached addressing if lookup failed transiently.
      }
      if (!addressing.isDirectMention) {
        this.pendingMentions.splice(i, 1);
        continue;
      }
      candidate.message = stored;
      candidate.addressing = addressing;

      if (this.speakGate.isBotSenderMessage(stored)) {
        if (!this.behavior.allowReplyToBots) {
          this.pendingMentions.splice(i, 1);
          continue;
        }
        if (!this.speakGate.checkBotReplyRateLimit(this.platform, this.groupId, nowMs)) {
          this.emitLog({
            kind: 'gate_decision',
            detail: `Pending bot mention skipped (bot_reply_rate_limit: ${stored.messageId})`,
            data: { action: 'skip', reason: 'bot_reply_rate_limit', messageId: stored.messageId },
          });
          this.pendingMentions.splice(i, 1);
          continue;
        }
      }

      if (
        !this.speakGate.isHumanMentionExemptFromLoopBreaker(stored, true) &&
        !this.speakGate.checkSpeakerReplyLoopBreaker(
          this.platform,
          this.groupId,
          stored.sender.userId,
          nowMs,
        )
      ) {
        this.emitLog({
          kind: 'gate_decision',
          detail: `Pending mention skipped (speaker_reply_loop_limit: ${stored.messageId})`,
          data: {
            action: 'skip',
            reason: 'speaker_reply_loop_limit',
            messageId: stored.messageId,
          },
        });
        this.pendingMentions.splice(i, 1);
        continue;
      }

      if (options.requireQuota) {
        const quota = this.speakGate.getMentionQuotaTrackerForMessage(stored).checkQuota(
          {
            platform: this.platform,
            groupId: this.groupId,
            userId: stored.sender.userId,
          },
          nowMs,
        );
        if (!quota.allowed) {
          this.pendingMentions.splice(i, 1);
          continue;
        }
      }
      return candidate;
    }
    return null;
  }

  private async triggerReplanFromTyping(turn: ActiveTurn, reason: string): Promise<void> {
    if (turn.hasUnknownOutcome) {
      return;
    }
    if (turn.typingAbortController !== null) {
      turn.typingAbortController.abort();
      turn.typingAbortController = null;
    }

    if (turn.awaitingSegmentAck) {
      turn.pendingReplanAfterAck = true;
      turn.terminationReason = reason;
      turn.inFlightPlanHandle?.cancel(reason);
      return;
    }

    await this.startReplanAttempt(turn, reason);
  }

  private async invalidateSecondVersion(turn: ActiveTurn, reason: string): Promise<void> {
    this.emitLog({
      kind: 'plan_invalidated',
      detail: `Second plan v${turn.planVersion} invalidated (${reason})`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: { reason },
    });

    turn.invalidated = true;
    turn.terminationReason = reason;
    if (turn.typingAbortController !== null) {
      turn.typingAbortController.abort();
      turn.typingAbortController = null;
    }
    if (turn.inFlightPlanHandle !== null) {
      turn.inFlightPlanHandle.cancel(reason);
    }

    if (turn.awaitingSegmentAck) {
      turn.pendingTerminationAfterAck = true;
      return;
    }

    await this.completeAndClearTurn(turn, reason);
  }

  private async startReplanAttempt(turn: ActiveTurn, reason: string): Promise<void> {
    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.hasUnknownOutcome ||
      turn.replanCount >= 1
    ) {
      return;
    }

    let nextCandidate: PendingMentionEntry | null = null;
    if (reason === 'mention_during_thinking' || reason === 'mention_during_typing') {
      nextCandidate = await this.findFirstValidPendingMention({
        requireQuota: true,
        arrivedDuringTurnId: turn.turnId,
      });
      if (this.stopped || turn.invalidated || this.activeTurn?.turnId !== turn.turnId) {
        return;
      }
    }

    const targetTriggerMessage =
      nextCandidate !== null ? nextCandidate.message : turn.triggerMessage;
    const targetTriggerIsDirectMention = nextCandidate !== null ? true : turn.isDirectMention;
    const replanNowMs = this.clock.now();
    const limitCheck = this.checkReplanTriggerLimits(
      targetTriggerMessage,
      targetTriggerIsDirectMention,
      turn,
      replanNowMs,
    );
    if (!limitCheck.allowed) {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Turn ${turn.turnId} replan skipped (${limitCheck.reason}: ${targetTriggerMessage.messageId})`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: {
          action: 'skip',
          reason: limitCheck.reason,
          messageId: targetTriggerMessage.messageId,
          ...(limitCheck.quotaScope !== undefined ? { quotaScope: limitCheck.quotaScope } : {}),
        },
      });
      await this.completeAndClearTurn(turn, limitCheck.reason);
      return;
    }

    const replanBudget = this.hasPassiveBudgetForReplan(targetTriggerMessage.messageId);
    if (!replanBudget.allowed) {
      this.emitLog({
        kind: 'warning',
        detail: `Turn ${turn.turnId} skipped replan (${replanBudget.reason}): insufficient passive reply budget`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: {
          reason: replanBudget.reason,
          triggerMessageId: targetTriggerMessage.messageId,
          sentCountInTurn: turn.sentCountInTurn,
        },
      });
      await this.completeAndClearTurn(
        turn,
        replanBudget.reason ?? 'insufficient_passive_budget_for_replan',
      );
      return;
    }

    if (nextCandidate !== null) {
      const idx = this.pendingMentions.indexOf(nextCandidate);
      if (idx !== -1) {
        this.pendingMentions.splice(idx, 1);
      }
      turn.triggerMessage = nextCandidate.message;
      turn.isDirectMention = true;
      turn.relevantMessageIds.add(turn.triggerMessage.messageId);
      const replyTarget = resolveReplyTargetMessageId(turn.triggerMessage);
      if (replyTarget !== undefined) {
        turn.relevantMessageIds.add(replyTarget);
      }
    }

    const fromVersion = turn.planVersion;
    turn.replanCount += 1;
    turn.planVersion += 1;
    turn.segments = [];
    turn.segmentStickerMeta.clear();
    turn.nextSegmentIndex = 0;
    turn.newMessagesDuringThinking = 0;
    turn.newMessagesDuringTyping = 0;
    turn.pendingReplanAfterAck = false;
    turn.pendingContextReplan = false;

    this.emitLog({
      kind: 'replan_triggered',
      detail: `Replanning turn ${turn.turnId}: v${fromVersion} -> v${turn.planVersion} (${reason})`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: { fromVersion, toVersion: turn.planVersion, reason },
    });

    this.transitionState('thinking', `replan:${reason}`, turn);
    await this.launchResponderAttempt(turn, true);
  }

  private async scheduleNextTypingSegment(turn: ActiveTurn): Promise<void> {
    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      turn.hasUnknownOutcome ||
      this.state !== 'typing' ||
      this.activeTurn?.turnId !== turn.turnId
    ) {
      return;
    }

    const seg = turn.segments[turn.nextSegmentIndex];
    if (seg === undefined) {
      await this.completeAndClearTurn(turn, 'all_segments_sent');
      return;
    }

    const delayMs = Math.max(0, seg.delayMs ?? 0);
    if (this.clock.now() + delayMs >= turn.deadlineMs) {
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Typing delay exceeds turn ${turn.turnId} deadline`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { reason: 'turn_timeout_typing' },
      });
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    if (!this.hasValidSendCredential(turn.triggerMessage.messageId)) {
      await this.completeAndClearTurn(turn, 'invalid_passive_token');
      return;
    }

    if (delayMs === 0) {
      this.emitLog({
        kind: 'typing_scheduled',
        detail: `Segment ${turn.nextSegmentIndex + 1}/${turn.segments.length} delay 0ms`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: {
          segmentIndex: turn.nextSegmentIndex,
          totalSegments: turn.segments.length,
          delayMs: 0,
        },
      });
      await this.submitNextTypingSegment(turn);
      return;
    }

    this.emitLog({
      kind: 'typing_scheduled',
      detail: `Segment ${turn.nextSegmentIndex + 1}/${turn.segments.length} delay ${delayMs}ms`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: {
        segmentIndex: turn.nextSegmentIndex,
        totalSegments: turn.segments.length,
        delayMs,
      },
    });

    const typingController = new AbortController();
    turn.typingAbortController = typingController;
    const capturedTurnId = turn.turnId;
    const capturedVersion = turn.planVersion;
    const capturedIndex = turn.nextSegmentIndex;

    void this.clock
      .sleep(delayMs, typingController.signal)
      .then(() =>
        this.enqueue(async () => {
          const current = this.activeTurn;
          if (
            this.stopped ||
            this.state !== 'typing' ||
            current === null ||
            current.turnId !== capturedTurnId ||
            current.planVersion !== capturedVersion ||
            current.invalidated ||
            current.pendingContextReplan ||
            current.hasUnknownOutcome ||
            !this.canTurnProceed(current) ||
            current.nextSegmentIndex !== capturedIndex
          ) {
            return;
          }
          current.typingAbortController = null;
          await this.submitNextTypingSegment(current);
        }),
      )
      .catch((error: unknown) => {
        if (!isAbortError(error)) {
          this.emitLog({
            kind: 'error',
            detail: `Typing sleep error: ${formatErrorDetail(error)}`,
            turnId: capturedTurnId,
            planVersion: capturedVersion,
            data: { phase: 'typing_sleep' },
          });
        }
      });
  }

  private async submitNextTypingSegment(turn: ActiveTurn): Promise<void> {
    if (
      this.stopped ||
      !this.canTurnProceed(turn) ||
      turn.invalidated ||
      turn.pendingContextReplan ||
      turn.hasUnknownOutcome ||
      this.state !== 'typing' ||
      this.activeTurn?.turnId !== turn.turnId
    ) {
      return;
    }

    const seg = turn.segments[turn.nextSegmentIndex];
    if (seg === undefined) {
      await this.completeAndClearTurn(turn, 'all_segments_sent');
      return;
    }

    if (this.clock.now() >= turn.deadlineMs) {
      await this.completeAndClearTurn(turn, 'turn_timeout');
      return;
    }

    if (!this.hasValidSendCredential(turn.triggerMessage.messageId)) {
      await this.completeAndClearTurn(turn, 'invalid_passive_token');
      return;
    }

    if (!this.isSubmittedPlanValid(turn.turnId, turn.planVersion)) {
      await this.completeAndClearTurn(turn, 'plan_invalidated');
      return;
    }

    const capturedTurnId = turn.turnId;
    const capturedVersion = turn.planVersion;
    const capturedIndex = turn.nextSegmentIndex;
    const plannedMessage = seg.message;
    const stickerMeta = turn.segmentStickerMeta.get(capturedIndex);
    const reservationId = `${capturedTurnId}:${capturedVersion}:${capturedIndex}`;

    if (stickerMeta !== undefined) {
      const fileValid = await this.verifyStickerFileBeforeSend(stickerMeta.localPath);
      if (
        this.stopped ||
        !this.canTurnProceed(turn) ||
        turn.invalidated ||
        turn.pendingContextReplan ||
        turn.hasUnknownOutcome ||
        this.state !== 'typing' ||
        this.activeTurn?.turnId !== capturedTurnId ||
        this.activeTurn.planVersion !== capturedVersion ||
        turn.nextSegmentIndex !== capturedIndex
      ) {
        return;
      }
      if (this.clock.now() >= turn.deadlineMs) {
        await this.completeAndClearTurn(turn, 'turn_timeout');
        return;
      }
      if (!fileValid) {
        const hashPrefix = stickerMeta.hash.slice(0, 12);
        this.emitLog({
          kind: 'segment_failed',
          detail: `Segment ${capturedIndex} skipped (file_missing)`,
          turnId: capturedTurnId,
          planVersion: capturedVersion,
          data: {
            segmentIndex: capturedIndex,
            status: 'skipped',
            reason: 'file_missing',
            textPreview: `[表情包 情绪=${stickerMeta.emotion} sha256=${hashPrefix}]`,
          },
        });
        this.emitStickerSendWarning(hashPrefix, 'file_missing', capturedTurnId, capturedVersion);
        await this.completeAndClearTurn(turn, 'sticker_send_failed:file_missing');
        return;
      }
    }

    const sendStartedAtMs = this.clock.now();

    if (
      !this.speakGate.tryReserveBotMessageSlot({
        platform: this.platform,
        groupId: this.groupId,
        reservationId,
        timestampMs: sendStartedAtMs,
      })
    ) {
      const droppedCount = turn.segments.length - turn.nextSegmentIndex;
      turn.segments = turn.segments.slice(0, turn.nextSegmentIndex);
      for (const [segIdx, droppedSticker] of turn.segmentStickerMeta.entries()) {
        if (segIdx >= turn.nextSegmentIndex) {
          turn.segmentStickerMeta.delete(segIdx);
          this.emitStickerSendWarning(
            droppedSticker.hash.slice(0, 12),
            'group_rate_limit',
            capturedTurnId,
            capturedVersion,
          );
        }
      }
      this.emitLog({
        kind: 'segment_failed',
        detail: `Per-group minute rate limit (${this.behavior.maxBotMessagesPerMinute}/min) reached before segment ${capturedIndex}; truncated ${droppedCount} remaining segment(s)`,
        turnId: capturedTurnId,
        planVersion: capturedVersion,
        data: {
          segmentIndex: capturedIndex,
          status: 'skipped',
          reason: 'group_rate_limit',
          droppedSegments: droppedCount,
        },
      });
      await this.completeAndClearTurn(turn, 'group_rate_limit');
      return;
    }

    let handle: SubmittedPlanHandle;
    try {
      handle = this.sendScheduler.submitPlan({
        groupId: this.groupId,
        passiveToken: turn.triggerMessage.messageId,
        segments: [{ message: plannedMessage, delayMs: 0 }],
        expiresAtMs: turn.deadlineMs,
        validatePlan: (ctx) =>
          this.isSubmittedPlanValid(capturedTurnId, capturedVersion, ctx?.idempotencyKey),
        onLateSegmentSettlement: (settlement) => {
          this.handleLateSegmentSettlement(
            turn,
            capturedTurnId,
            capturedVersion,
            plannedMessage,
            reservationId,
            sendStartedAtMs,
            settlement,
            stickerMeta,
          );
        },
      });
    } catch (error: unknown) {
      this.speakGate.releaseBotMessageReservation({
        platform: this.platform,
        groupId: this.groupId,
        reservationId,
      });
      this.emitLog({
        kind: 'error',
        detail: `SendScheduler.submitPlan threw: ${formatErrorDetail(error)}`,
        turnId: capturedTurnId,
        planVersion: capturedVersion,
        data: { phase: 'submit_send', segmentIndex: capturedIndex },
      });
      await this.completeAndClearTurn(turn, 'send_submit_error');
      return;
    }

    turn.inFlightPlanHandle = handle;
    turn.inFlightReservationId = reservationId;
    turn.inFlightSendStartedAtMs = sendStartedAtMs;
    turn.awaitingSegmentAck = true;

    void handle.done
      .then((planResult) =>
        this.enqueue(() =>
          this.onSegmentSendSettled(
            turn,
            capturedTurnId,
            capturedVersion,
            capturedIndex,
            plannedMessage,
            reservationId,
            sendStartedAtMs,
            planResult,
            stickerMeta,
          ),
        ),
      )
      .catch((error: unknown) =>
        this.enqueue(async () => {
          this.speakGate.releaseBotMessageReservation({
            platform: this.platform,
            groupId: this.groupId,
            reservationId,
          });
          turn.awaitingSegmentAck = false;
          turn.inFlightPlanHandle = null;
          turn.inFlightReservationId = null;
          turn.inFlightSendStartedAtMs = null;
          this.emitLog({
            kind: 'error',
            detail: `Send plan promise rejected unexpectedly: ${formatErrorDetail(error)}`,
            turnId: capturedTurnId,
            planVersion: capturedVersion,
            data: { phase: 'send_done', segmentIndex: capturedIndex },
          });
          if (!this.stopped && this.activeTurn?.turnId === capturedTurnId) {
            await this.completeAndClearTurn(turn, 'send_unexpected_error');
          }
        }),
      );
  }

  private applyPlatformSendRejection(reason: 'muted' | 'removed', sendStartedAtMs: number): void {
    if (this.lastSendabilityTimestamp !== null && sendStartedAtMs < this.lastSendabilityTimestamp) {
      return;
    }
    this.sendabilityExplicitlySet = true;
    this.sendabilityStatus = reason;
    this.platformSendable = false;
    this.sendable = false;
    this.probeInFlight = false;
    this.unsendableProbeAtMs =
      this.behavior.unsendableProbeIntervalMs > 0
        ? this.clock.now() + this.behavior.unsendableProbeIntervalMs
        : null;

    this.emitLog({
      kind: 'sendability_changed',
      detail: `Group marked unsendable after adapter rejection (${reason})`,
      ...(this.activeTurn !== null
        ? { turnId: this.activeTurn.turnId, planVersion: this.activeTurn.planVersion }
        : {}),
      data: { status: reason, reason: `adapter_rejected:${reason}` },
    });

    this.clearPendingPlansAndTimers(`group_${reason}`);
    void this.persistGroupState();
  }

  private handleLateSegmentSettlement(
    turn: ActiveTurn,
    turnId: number,
    planVersion: number,
    plannedMessage: OutgoingMessage,
    reservationId: string,
    sendStartedAtMs: number,
    settlement: LateSegmentSettlement,
    stickerMeta?: PlannedStickerSegmentMeta,
  ): void {
    void this.enqueue(async () => {
      this.speakGate.releaseBotMessageReservation({
        platform: this.platform,
        groupId: this.groupId,
        reservationId,
      });

      if (settlement.status === 'confirmed') {
        const sentTimestamp = settlement.timestamp ?? this.clock.now();
        if (stickerMeta !== undefined) {
          this.recordGroupStickerSent(sentTimestamp);
          await this.stickerSelector?.markUsed(stickerMeta.hash, sentTimestamp).catch(() => false);
        }
        const botMsg: ChatMessage = {
          platform: this.platform,
          groupId: this.groupId,
          messageId: settlement.messageId,
          sender: {
            userId: this.selfUserId,
            nickname: this.botNickname,
          },
          timestamp: sentTimestamp,
          segments: this.buildPersistedBotMessageSegments(plannedMessage, stickerMeta),
          ...(plannedMessage.replyTo !== undefined
            ? { replyToMessageId: plannedMessage.replyTo }
            : {}),
          isSelf: true,
        };

        await this.persistBotMessageWithRetries(botMsg, turnId, planVersion);
        this.speakGate.recordBotMessageSent(this.groupId, sentTimestamp, this.platform);
        const lateSpeakerId = turn.triggerMessage.sender.userId;
        if (!turn.recordedSpeakerReplyUserIds.has(lateSpeakerId)) {
          turn.recordedSpeakerReplyUserIds.add(lateSpeakerId);
          this.speakGate.recordSpeakerReply(
            this.platform,
            this.groupId,
            lateSpeakerId,
            sentTimestamp,
          );
        }
        this.emitLog({
          kind: 'segment_sent',
          detail: `Late segment ${settlement.index} ack confirmed (${settlement.messageId})`,
          turnId,
          planVersion,
          data: {
            segmentIndex: settlement.index,
            messageId: settlement.messageId,
            status: 'confirmed',
            lateAck: true,
          },
        });
        return;
      }

      if (settlement.status === 'rejected') {
        if (!this.stopped && (settlement.reason === 'muted' || settlement.reason === 'removed')) {
          this.applyPlatformSendRejection(settlement.reason, sendStartedAtMs);
        }
        if (
          stickerMeta !== undefined &&
          !(settlement.reason === 'capability_unsupported' && this.isReadOnlyDryRun)
        ) {
          this.emitStickerSendWarning(
            stickerMeta.hash.slice(0, 12),
            settlement.reason,
            turnId,
            planVersion,
          );
        }
        this.emitLog({
          kind: 'segment_failed',
          detail: `Late segment ${settlement.index} rejected (${settlement.reason})`,
          turnId,
          planVersion,
          data: {
            segmentIndex: settlement.index,
            status: 'rejected',
            reason: settlement.reason,
            retryable: settlement.retryable,
            lateAck: true,
          },
        });
        return;
      }

      if (stickerMeta !== undefined) {
        this.recordGroupStickerSent(this.clock.now());
        this.emitStickerSendWarning(
          stickerMeta.hash.slice(0, 12),
          settlement.reason,
          turnId,
          planVersion,
        );
      }
      this.emitLog({
        kind: 'segment_failed',
        detail: `Late segment ${settlement.index} unknown (${settlement.reason})`,
        turnId,
        planVersion,
        data: {
          segmentIndex: settlement.index,
          status: 'unknown',
          reason: settlement.reason,
          lateAck: true,
        },
      });
    });
  }

  private async onSegmentSendSettled(
    turn: ActiveTurn,
    turnId: number,
    planVersion: number,
    segmentIndex: number,
    plannedMessage: OutgoingMessage,
    reservationId: string,
    sendStartedAtMs: number,
    planResult: SendPlanResult,
    stickerMeta?: PlannedStickerSegmentMeta,
  ): Promise<void> {
    this.speakGate.releaseBotMessageReservation({
      platform: this.platform,
      groupId: this.groupId,
      reservationId,
    });

    // If turn already detached/timed out (e.g. preemptOnTurnTimeout), do not double-process
    const stillActiveForThisSend =
      this.activeTurn?.turnId === turnId &&
      turn.inFlightPlanHandle?.planId === planResult.planId &&
      turn.awaitingSegmentAck;

    if (turn.inFlightPlanHandle?.planId === planResult.planId) {
      turn.inFlightPlanHandle = null;
      turn.inFlightReservationId = null;
      turn.inFlightSendStartedAtMs = null;
      turn.awaitingSegmentAck = false;
    }

    // If preemptOnTurnTimeout already detached this send as unknown, skip turn settlement here
    // (any actual late ack comes via onLateSegmentSettlement).
    if (!stillActiveForThisSend && !this.stopped && turn.timedOut === true) {
      return;
    }

    // Always settle an already-submitted request outcome into Store & gate tracker first,
    // even if stop() was called or the plan was invalidated while in-flight.
    const segOutcome = planResult.segments[0];
    let confirmed = false;

    if (segOutcome !== undefined) {
      if (segOutcome.status === 'confirmed') {
        confirmed = true;
        turn.sentCountInTurn += 1;
        const sentTimestamp = segOutcome.timestamp ?? this.clock.now();
        if (stickerMeta !== undefined) {
          this.recordGroupStickerSent(sentTimestamp);
          await this.stickerSelector?.markUsed(stickerMeta.hash, sentTimestamp).catch(() => false);
        }
        const botMsg: ChatMessage = {
          platform: this.platform,
          groupId: this.groupId,
          messageId: segOutcome.messageId,
          sender: {
            userId: this.selfUserId,
            nickname: this.botNickname,
          },
          timestamp: sentTimestamp,
          segments: this.buildPersistedBotMessageSegments(plannedMessage, stickerMeta),
          ...(plannedMessage.replyTo !== undefined
            ? { replyToMessageId: plannedMessage.replyTo }
            : {}),
          isSelf: true,
        };

        await this.persistBotMessageWithRetries(botMsg, turnId, planVersion);

        this.speakGate.recordBotMessageSent(this.groupId, sentTimestamp, this.platform);
        const speakerId = turn.triggerMessage.sender.userId;
        if (!turn.recordedSpeakerReplyUserIds.has(speakerId)) {
          turn.recordedSpeakerReplyUserIds.add(speakerId);
          this.speakGate.recordSpeakerReply(this.platform, this.groupId, speakerId, sentTimestamp);
        }

        if (turn.isProbeTurn && !this.platformSendable && !this.stopped) {
          this.sendabilityExplicitlySet = true;
          this.platformSendable = true;
          this.sendabilityStatus = 'sendable';
          this.sendable = !this.adminMuted;
          this.unsendableProbeAtMs = null;
          this.probeInFlight = false;
          this.emitLog({
            kind: 'sendability_changed',
            detail: 'Group sendability restored after successful probe',
            turnId,
            planVersion,
            data: { status: 'sendable', reason: 'probe_confirmed' },
          });
          await this.persistGroupState();
        }

        this.emitLog({
          kind: 'segment_sent',
          detail: `Segment ${segmentIndex} confirmed (${segOutcome.messageId})`,
          turnId,
          planVersion,
          data: {
            segmentIndex,
            messageId: segOutcome.messageId,
            status: 'confirmed',
          },
        });
      } else if (segOutcome.status === 'unknown') {
        turn.hasUnknownOutcome = true;
        turn.invalidated = true;
        turn.pendingReplanAfterAck = false;
        turn.pendingContextReplan = false;
        this.speakGate.recordBotSendAttempt(this.groupId, this.clock.now(), this.platform);
        if (stickerMeta !== undefined) {
          this.recordGroupStickerSent(this.clock.now());
          this.emitStickerSendWarning(
            stickerMeta.hash.slice(0, 12),
            segOutcome.reason,
            turnId,
            planVersion,
          );
        }
        this.emitLog({
          kind: 'segment_failed',
          detail: `Segment ${segmentIndex} send outcome unknown (${segOutcome.reason}); not retrying`,
          turnId,
          planVersion,
          data: { segmentIndex, status: 'unknown', reason: segOutcome.reason },
        });
      } else if (segOutcome.status === 'rejected') {
        if ((segOutcome.deliveredCount ?? 0) > 0) {
          this.speakGate.recordBotSendAttempt(this.groupId, this.clock.now(), this.platform);
        }
        const textPreview =
          stickerMeta !== undefined
            ? `[表情包 情绪=${stickerMeta.emotion} sha256=${stickerMeta.hash.slice(0, 12)}]`
            : extractPlainText(plannedMessage.segments);
        this.emitLog({
          kind: 'segment_failed',
          detail: `Segment ${segmentIndex} rejected (${segOutcome.reason})`,
          turnId,
          planVersion,
          data: {
            segmentIndex,
            status: 'rejected',
            reason: segOutcome.reason,
            retryable: segOutcome.retryable,
            ...(textPreview.length > 0 ? { textPreview } : {}),
          },
        });
        if (
          stickerMeta !== undefined &&
          !(segOutcome.reason === 'capability_unsupported' && this.isReadOnlyDryRun)
        ) {
          this.emitStickerSendWarning(
            stickerMeta.hash.slice(0, 12),
            segOutcome.reason,
            turnId,
            planVersion,
          );
        }
        if (!this.stopped && (segOutcome.reason === 'muted' || segOutcome.reason === 'removed')) {
          this.applyPlatformSendRejection(segOutcome.reason, sendStartedAtMs);
        }
      } else {
        if ((segOutcome.deliveredCount ?? 0) > 0) {
          this.speakGate.recordBotSendAttempt(this.groupId, this.clock.now(), this.platform);
        }
        const textPreview =
          stickerMeta !== undefined
            ? `[表情包 情绪=${stickerMeta.emotion} sha256=${stickerMeta.hash.slice(0, 12)}]`
            : extractPlainText(plannedMessage.segments);
        this.emitLog({
          kind: 'segment_failed',
          detail: `Segment ${segmentIndex} skipped (${segOutcome.skipReason})`,
          turnId,
          planVersion,
          data: {
            segmentIndex,
            status: 'skipped',
            reason: segOutcome.skipReason,
            ...(textPreview.length > 0 ? { textPreview } : {}),
          },
        });
      }
    }

    if (this.stopped) {
      if (this.activeTurn?.turnId === turnId) {
        turn.turnTimeoutController.abort();
        this.activeTurn = null;
      }
      return;
    }

    if (this.activeTurn === null || this.activeTurn.turnId !== turnId) {
      return;
    }

    if (turn.hasUnknownOutcome) {
      await this.completeAndClearTurn(turn, 'send_unknown');
      return;
    }

    if (turn.pendingTerminationAfterAck || turn.invalidated || !this.canTurnProceed(turn)) {
      await this.completeAndClearTurn(turn, turn.terminationReason ?? 'plan_invalidated');
      return;
    }

    if (turn.pendingReplanAfterAck || turn.pendingContextReplan) {
      if (turn.replanCount === 0) {
        await this.startReplanAttempt(turn, turn.terminationReason ?? 'replan_after_ack');
        return;
      }
      await this.completeAndClearTurn(turn, 'second_plan_invalidated');
      return;
    }

    if (this.state !== 'typing' || turn.planVersion !== planVersion) {
      return;
    }

    if (!confirmed) {
      const reason =
        segOutcome?.status === 'rejected' ? `send_rejected:${segOutcome.reason}` : 'send_skipped';
      await this.completeAndClearTurn(turn, reason);
      return;
    }

    turn.nextSegmentIndex += 1;
    if (turn.nextSegmentIndex >= turn.segments.length) {
      await this.completeAndClearTurn(turn, 'all_segments_sent');
      return;
    }

    await this.scheduleNextTypingSegment(turn);
  }

  private async onMessageRecalled(event: {
    messageId: string;
    operatorId?: string;
    timestamp: number;
  }): Promise<void> {
    try {
      await this.store.recallMessage({
        platform: this.platform,
        groupId: this.groupId,
        messageId: event.messageId,
        ...(event.operatorId !== undefined ? { operatorId: event.operatorId } : {}),
        recalledAt: event.timestamp,
      });
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.recallMessage failed: ${formatErrorDetail(error)}`,
        data: { phase: 'store_recall', messageId: event.messageId },
      });
    } finally {
      this.releasePendingRecallId(event.messageId);
    }

    if (this.stopped) {
      return;
    }

    const turn = this.activeTurn;
    if (
      turn !== null &&
      turn.pendingContextReplan &&
      !turn.awaitingSegmentAck &&
      !turn.invalidated &&
      !turn.hasUnknownOutcome
    ) {
      turn.pendingContextReplan = false;
      if (turn.replanCount === 0) {
        const limitCheck = this.checkReplanTriggerLimits(
          turn.triggerMessage,
          turn.isDirectMention,
          turn,
          this.clock.now(),
        );
        if (!limitCheck.allowed) {
          this.emitLog({
            kind: 'gate_decision',
            detail: `Turn ${turn.turnId} context recall replan skipped (${limitCheck.reason})`,
            turnId: turn.turnId,
            planVersion: turn.planVersion,
            data: {
              action: 'skip',
              reason: limitCheck.reason,
              messageId: turn.triggerMessage.messageId,
              ...(limitCheck.quotaScope !== undefined ? { quotaScope: limitCheck.quotaScope } : {}),
            },
          });
          await this.completeAndClearTurn(turn, limitCheck.reason);
          return;
        }
        await this.startReplanAttempt(turn, turn.terminationReason ?? 'context_message_recalled');
      } else {
        await this.completeAndClearTurn(turn, 'context_message_recalled');
      }
      return;
    }

    if (
      this.activeTurn === null &&
      !this.isBusyOrDebouncing() &&
      this.pendingMentions.length > 0 &&
      this.sendable
    ) {
      await this.drainPendingMentions();
    }
  }

  private async onMessageUpdated(event: {
    messageId: string;
    segments: ChatMessage['segments'];
    revision: number;
    timestamp: number;
  }): Promise<void> {
    let updateUpdated: boolean;
    try {
      const updateRes = await this.store.updateMessage({
        platform: this.platform,
        groupId: this.groupId,
        messageId: event.messageId,
        segments: event.segments,
        revision: event.revision,
        timestamp: event.timestamp,
      });
      updateUpdated = updateRes.updated;
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.updateMessage failed: ${formatErrorDetail(error)}`,
        data: { phase: 'store_update', messageId: event.messageId },
      });
      return;
    }

    if (this.stopped || !updateUpdated) {
      return;
    }

    this.contextMutationEpoch += 1;
    await this.handleMessageUpdatedInStore(event.messageId);
  }

  private async handleMessageUpdatedInStore(messageId: string): Promise<void> {
    if (this.stopped) {
      return;
    }

    let updatedMsg: ChatMessage | null;
    try {
      updatedMsg = await this.store.getMessage({
        platform: this.platform,
        groupId: this.groupId,
        messageId,
      });
    } catch {
      updatedMsg = null;
    }

    if (this.stopped) {
      return;
    }

    if (updatedMsg !== null) {
      try {
        const freshAddressing = await detectAddressing({
          message: updatedMsg,
          selfUserId: this.selfUserId,
          aliases: this.behavior.aliases,
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.behavior.allowReplyToBots,
          store: this.store,
        });
        this.updatePendingMention(updatedMsg, freshAddressing);
      } catch {
        // Keep existing queue state if addressing lookup fails transiently.
      }

      if (this.stopped) {
        return;
      }

      if (this.state === 'debouncing') {
        const refreshRes = await this.speakGate.refreshPendingMessage(updatedMsg);
        if (this.stopped) {
          return;
        }
        if (refreshRes.affected) {
          if (refreshRes.cleared) {
            this.cancelDebounceTimer();
            this.emitLog({
              kind: 'plan_invalidated',
              detail: `Pending debounce cleared due to updated message ${messageId}`,
              data: { reason: 'message_updated', messageId },
            });
            this.transitionState('idle', 'debounce_updated_cleared');
          } else if (refreshRes.flushAtMs !== undefined) {
            this.scheduleDebounceTimer(refreshRes.flushAtMs);
          }
        }
      }
    }

    const turn = this.activeTurn;
    if (turn === null || turn.invalidated) {
      return;
    }

    const triggerOrReply = this.isTriggerOrExplicitReplyRelevant(turn, messageId);
    const inContext = turn.contextMessageIds.has(messageId);
    if (!triggerOrReply && !inContext) {
      return;
    }

    const isTrigger = turn.triggerMessage.messageId === messageId;
    const canReplanContext =
      !isTrigger &&
      this.behavior.contextInvalidationAction === 'replan' &&
      turn.replanCount === 0 &&
      !turn.hasUnknownOutcome;

    if (canReplanContext) {
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Plan v${turn.planVersion} invalidated for replan by updated context message ${messageId}`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { reason: 'context_message_updated', messageId },
      });

      if (this.state === 'thinking') {
        if (turn.modelAbortController !== null) {
          turn.modelAbortController.abort();
          turn.modelAbortController = null;
        }
        const limitCheck = this.checkReplanTriggerLimits(
          turn.triggerMessage,
          turn.isDirectMention,
          turn,
          this.clock.now(),
        );
        if (!limitCheck.allowed) {
          this.emitLog({
            kind: 'gate_decision',
            detail: `Turn ${turn.turnId} context update replan skipped (${limitCheck.reason})`,
            turnId: turn.turnId,
            planVersion: turn.planVersion,
            data: {
              action: 'skip',
              reason: limitCheck.reason,
              messageId: turn.triggerMessage.messageId,
              ...(limitCheck.quotaScope !== undefined ? { quotaScope: limitCheck.quotaScope } : {}),
            },
          });
          await this.completeAndClearTurn(turn, limitCheck.reason);
          return;
        }
        await this.startReplanAttempt(turn, 'context_message_updated');
        return;
      }

      if (this.state === 'typing') {
        const limitCheck = this.checkReplanTriggerLimits(
          turn.triggerMessage,
          turn.isDirectMention,
          turn,
          this.clock.now(),
        );
        if (!limitCheck.allowed) {
          this.emitLog({
            kind: 'gate_decision',
            detail: `Turn ${turn.turnId} context update replan skipped (${limitCheck.reason})`,
            turnId: turn.turnId,
            planVersion: turn.planVersion,
            data: {
              action: 'skip',
              reason: limitCheck.reason,
              messageId: turn.triggerMessage.messageId,
              ...(limitCheck.quotaScope !== undefined ? { quotaScope: limitCheck.quotaScope } : {}),
            },
          });
          this.invalidateTurnExecution(turn, limitCheck.reason);
          if (turn.awaitingSegmentAck) {
            turn.pendingTerminationAfterAck = true;
          } else {
            await this.completeAndClearTurn(turn, limitCheck.reason);
          }
          return;
        }
        await this.triggerReplanFromTyping(turn, 'context_message_updated');
        return;
      }
    }

    this.emitLog({
      kind: 'plan_invalidated',
      detail: `Turn ${turn.turnId} invalidated by updated message ${messageId}`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: { reason: 'message_updated', messageId },
    });
    this.invalidateTurnExecution(turn, 'message_updated');
    if (!turn.awaitingSegmentAck) {
      await this.completeAndClearTurn(turn, 'message_updated');
    } else {
      turn.pendingTerminationAfterAck = true;
    }
  }

  private clearPendingPlansAndTimers(reason: string): void {
    this.speakGate.clearWindow(this.groupId, this.platform);
    this.cancelDebounceTimer();
    this.cancelCooldownTimer();
    this.clearPendingMentions();

    const turn = this.activeTurn;
    if (turn !== null) {
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Pending plan cleared (${reason})`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { reason },
      });
      this.invalidateTurnExecution(turn, reason);
      if (!turn.awaitingSegmentAck) {
        this.activeTurn = null;
        this.probeInFlight = false;
        this.transitionState('idle', reason);
      } else {
        turn.pendingTerminationAfterAck = true;
      }
    } else if (this.state !== 'stopped') {
      this.transitionState('idle', reason);
    }
  }

  private completeAndClearTurnSync(turn: ActiveTurn, reason: string): boolean {
    if (this.activeTurn?.turnId !== turn.turnId) {
      return false;
    }

    turn.turnTimeoutController.abort();
    if (turn.modelAbortController !== null) {
      turn.modelAbortController.abort();
      turn.modelAbortController = null;
    }
    if (turn.typingAbortController !== null) {
      turn.typingAbortController.abort();
      turn.typingAbortController = null;
    }

    const sentCount = turn.sentCountInTurn;
    const replanCount = turn.replanCount;

    this.activeTurn = null;
    this.probeInFlight = false;

    this.emitLog({
      kind: 'turn_finished',
      detail: `Turn ${turn.turnId} finished (${reason}, sent=${sentCount}, replans=${replanCount})`,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
      data: { reason, sentCount, replanCount },
    });

    if (this.stopped) {
      return false;
    }

    if (!this.sendable) {
      if (reason === 'group_muted' || reason === 'group_removed') {
        this.clearPendingMentions();
      }
      this.transitionState('idle', reason);
      return false;
    }

    if (sentCount > 0 && this.behavior.cooldownMs > 0) {
      this.enterCooldown(reason);
    } else {
      this.transitionState('idle', reason);
    }

    if (
      reason === 'group_muted' ||
      reason === 'group_removed' ||
      reason === 'admin_muted' ||
      reason === 'session_stopped'
    ) {
      this.clearPendingMentions();
      return false;
    }

    return true;
  }

  private async completeAndClearTurn(turn: ActiveTurn, reason: string): Promise<void> {
    const canDrain = this.completeAndClearTurnSync(turn, reason);
    if (!canDrain) {
      return;
    }
    await this.drainPendingMentions();
  }

  private isBusyOrDebouncing(): boolean {
    return this.state === 'debouncing' || this.state === 'thinking' || this.state === 'typing';
  }

  private async drainPendingMentions(): Promise<void> {
    while (
      this.pendingMentions.length > 0 &&
      !this.stopped &&
      this.sendable &&
      this.activeTurn === null &&
      !this.isBusyOrDebouncing()
    ) {
      const next = this.pendingMentions.shift();
      if (next === undefined) {
        break;
      }
      if (this.isMessageKnownRecalled(next.message.messageId)) {
        continue;
      }

      let stored: ChatMessage | null;
      try {
        stored = await this.store.getMessage({
          platform: this.platform,
          groupId: this.groupId,
          messageId: next.message.messageId,
        });
      } catch {
        stored = next.message;
      }

      if (this.stopped || !this.sendable || this.activeTurn !== null || this.isBusyOrDebouncing()) {
        break;
      }

      if (
        stored === null ||
        stored.recalled === true ||
        this.isMessageKnownRecalled(next.message.messageId)
      ) {
        continue;
      }

      let freshAddressing: AddressingResult;
      try {
        freshAddressing = await detectAddressing({
          message: stored,
          selfUserId: this.selfUserId,
          aliases: this.behavior.aliases,
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.behavior.allowReplyToBots,
          store: this.store,
        });
      } catch {
        freshAddressing = next.addressing;
      }

      if (this.stopped || !this.sendable || this.activeTurn !== null || this.isBusyOrDebouncing()) {
        break;
      }

      if (!freshAddressing.isDirectMention || this.isMessageKnownRecalled(stored.messageId)) {
        continue;
      }

      await this.evaluateGateForMessage(stored);
    }
  }

  private async resolveTurnAtPermissions(
    contextMessages: readonly ChatMessage[],
    triggerMessage: ChatMessage,
  ): Promise<{
    allowedAtUserIds?: ReadonlySet<string> | readonly string[];
    groupMemberIds?: ReadonlySet<string> | readonly string[];
  }> {
    if (this.allowedAtUserIds !== undefined && this.groupMemberIds !== undefined) {
      return {
        allowedAtUserIds: this.allowedAtUserIds,
        groupMemberIds: this.groupMemberIds,
      };
    }

    if (this.getMemberInfo === undefined) {
      // Fail closed: without verified group membership info, structural @ is denied by default.
      return {
        ...(this.allowedAtUserIds !== undefined ? { allowedAtUserIds: this.allowedAtUserIds } : {}),
        ...(this.groupMemberIds !== undefined ? { groupMemberIds: this.groupMemberIds } : {}),
      };
    }

    const candidates = new Set<string>();
    if (this.allowedAtUserIds !== undefined) {
      for (const userId of this.allowedAtUserIds) {
        if (userId !== this.selfUserId && userId !== 'all') {
          candidates.add(userId);
        }
      }
    } else {
      for (const msg of contextMessages) {
        if (
          msg.platform === this.platform &&
          msg.groupId === this.groupId &&
          !msg.isSelf &&
          msg.recalled !== true &&
          msg.sender.userId !== this.selfUserId
        ) {
          candidates.add(msg.sender.userId);
        }
      }
      if (
        triggerMessage.platform === this.platform &&
        triggerMessage.groupId === this.groupId &&
        !triggerMessage.isSelf &&
        triggerMessage.sender.userId !== this.selfUserId
      ) {
        candidates.add(triggerMessage.sender.userId);
      }
    }

    const explicitMemberFilter =
      this.groupMemberIds !== undefined ? new Set<string>(this.groupMemberIds) : null;
    const verifiedMembers = new Set<string>();

    for (const candidateId of candidates) {
      if (explicitMemberFilter !== null && !explicitMemberFilter.has(candidateId)) {
        continue;
      }
      try {
        const info = await this.getMemberInfo(this.groupId, candidateId);
        if (info !== null && info.groupId === this.groupId && info.userId === candidateId) {
          verifiedMembers.add(candidateId);
        }
      } catch {
        // Fail closed for individual member verification failures.
      }
    }

    return {
      allowedAtUserIds: this.allowedAtUserIds ?? verifiedMembers,
      groupMemberIds: this.groupMemberIds ?? verifiedMembers,
    };
  }

  private enterCooldown(reason: string): void {
    this.cancelCooldownTimer();
    this.transitionState('cooldown', reason);
    const token = this.cooldownToken;
    const controller = new AbortController();
    this.cooldownAbortController = controller;

    void this.clock
      .sleep(this.behavior.cooldownMs, controller.signal)
      .then(() =>
        this.enqueue(() => {
          if (this.stopped || this.state !== 'cooldown' || token !== this.cooldownToken) {
            return;
          }
          this.cooldownAbortController = null;
          this.transitionState('idle', 'cooldown_elapsed');
        }),
      )
      .catch((error: unknown) => {
        if (!isAbortError(error)) {
          this.emitLog({
            kind: 'error',
            detail: `Cooldown timer error: ${formatErrorDetail(error)}`,
            data: { phase: 'cooldown_timer' },
          });
        }
      });
  }
}

export interface GroupSessionManagerOptions {
  readonly adapter: Pick<
    PlatformAdapter,
    'platform' | 'selfUserId' | 'selfDisplayName' | 'onEvent' | 'getMemberInfo'
  > & { readonly capabilities?: Pick<AdapterCapabilities, 'canSendImage'> };
  readonly botNickname?: string;
  readonly store: Store;
  readonly speakGate: SpeakGate;
  readonly responder: Pick<Responder, 'respond'>;
  readonly sendScheduler: SendScheduler;
  readonly budgetLedger?: BudgetLedger;
  readonly dailySendLedger?: DailySendLedger;
  readonly behavior?: BehaviorConfig;
  readonly humanize?: HumanizeConfig;
  readonly allowedGroups?: readonly string[];
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
  readonly resolveMediaDescriptionsForTurn?: GroupSessionOptions['resolveMediaDescriptionsForTurn'];
  readonly stickerSelector?: StickerSelector;
  readonly stickersConfig?: StickersConfig;
  readonly isReadOnlyDryRun?: boolean;
  readonly degradeFixedReplyEnabled?: boolean;
  readonly onLog?: (entry: SessionLogEntry) => void;
}

/**
 * Routes adapter events across multiple concurrent groups to isolated per-group
 * `GroupSession` instances sharing the same Store, SpeakGate, BudgetLedger, and SendScheduler.
 */
export class GroupSessionManager {
  private readonly options: GroupSessionManagerOptions;
  private readonly clock: SimClock;
  private readonly allowedGroupsSet: ReadonlySet<string>;
  private readonly sessions = new Map<string, GroupSession>();
  private readonly lastStickerSentAtByGroup = new Map<string, number>();
  private readonly pendingDirectOps = new Set<Promise<void>>();
  private readonly pendingEvictingStops = new Set<Promise<void>>();
  private idleSweepController: AbortController | null = null;
  private unsubscribeAdapter: Unsubscribe | null = null;
  private stopped = false;
  private stoppingPromise: Promise<void> | null = null;

  constructor(options: GroupSessionManagerOptions) {
    this.options = options;
    this.clock = options.clock ?? new SystemClock();
    this.allowedGroupsSet = new Set(options.allowedGroups ?? []);
  }

  private getBehavior(): BehaviorConfig {
    return this.options.behavior ?? DEFAULT_BEHAVIOR_CONFIG;
  }

  start(): void {
    if (this.stopped) {
      throw new Error('GroupSessionManager has already been stopped');
    }
    if (this.unsubscribeAdapter !== null) {
      return;
    }
    this.unsubscribeAdapter = this.options.adapter.onEvent((event) => this.handleEvent(event));
  }

  getSession(groupId: string): GroupSession | undefined {
    return this.sessions.get(groupId);
  }

  listSessions(): GroupSession[] {
    return [...this.sessions.values()];
  }

  pruneIdleSessions(): number {
    const behavior = this.getBehavior();
    const nowMs = this.clock.now();
    let evicted = 0;

    if (behavior.sessionIdleTtlMs > 0) {
      for (const [groupId, session] of this.sessions.entries()) {
        if (
          session.isIdleEvictable() &&
          nowMs - session.getLastActivityAtMs() >= behavior.sessionIdleTtlMs
        ) {
          this.evictSession(groupId, session);
          evicted += 1;
        }
      }
    }

    return evicted;
  }

  private evictSession(groupId: string, session: GroupSession): void {
    this.sessions.delete(groupId);
    const stopOp = Promise.resolve()
      .then(() => session.stop())
      .catch(() => undefined)
      .finally(() => {
        this.pendingEvictingStops.delete(stopOp);
      });
    this.pendingEvictingStops.add(stopOp);
  }

  private emitCapacityWarning(groupId: string, maxSessions: number): void {
    this.options.onLog?.({
      timestamp: this.clock.now(),
      platform: this.options.adapter.platform,
      groupId,
      kind: 'warning',
      state: 'idle',
      detail: `会话数已达上限 (${maxSessions}) 且无可回收会话，无法为群 ${groupId} 创建新会话`,
      data: {
        reason: 'max_sessions_reached',
        maxSessions,
        activeSessions: this.sessions.size,
      },
    });
  }

  private evictForCapacity(protectGroupId?: string): boolean {
    const behavior = this.getBehavior();
    const maxSessions = behavior.maxSessions;
    const ttlMs = behavior.sessionIdleTtlMs;
    const nowMs = this.clock.now();
    this.pruneIdleSessions();
    if (this.sessions.size < maxSessions) {
      return true;
    }

    while (this.sessions.size >= maxSessions) {
      let oldestId: string | null = null;
      let oldestSession: GroupSession | null = null;
      let oldestTs = Number.POSITIVE_INFINITY;

      for (const [groupId, session] of this.sessions.entries()) {
        if (groupId === protectGroupId || !session.isEvictableForCapacity(nowMs, ttlMs)) {
          continue;
        }
        const ts = session.getLastActivityAtMs();
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestId = groupId;
          oldestSession = session;
        }
      }

      if (oldestId === null || oldestSession === null) {
        this.emitCapacityWarning(protectGroupId ?? 'unknown', maxSessions);
        return false;
      }
      this.evictSession(oldestId, oldestSession);
    }

    return true;
  }

  private scheduleIdleSweepTimer(): void {
    if (this.idleSweepController !== null) {
      this.idleSweepController.abort();
      this.idleSweepController = null;
    }
    if (this.stopped) {
      return;
    }
    const ttlMs = this.getBehavior().sessionIdleTtlMs;
    if (ttlMs <= 0 || this.sessions.size === 0) {
      return;
    }

    let earliestExpireAtMs = Number.POSITIVE_INFINITY;
    for (const session of this.sessions.values()) {
      if (session.isIdleEvictable()) {
        const expireAt = session.getLastActivityAtMs() + ttlMs;
        if (expireAt < earliestExpireAtMs) {
          earliestExpireAtMs = expireAt;
        }
      }
    }

    if (!Number.isFinite(earliestExpireAtMs)) {
      return;
    }

    const delayMs = Math.max(0, earliestExpireAtMs - this.clock.now());
    const controller = new AbortController();
    this.idleSweepController = controller;

    void this.clock
      .sleep(delayMs, controller.signal)
      .then(() => {
        if (this.idleSweepController === controller) {
          this.idleSweepController = null;
        }
        if (this.stopped) {
          return;
        }
        this.pruneIdleSessions();
        this.scheduleIdleSweepTimer();
      })
      .catch(() => {
        // Aborted when rescheduled or stopped.
      });
  }

  private trackDirectOp(op: Promise<unknown>): Promise<void> {
    const tracked = op
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.pendingDirectOps.delete(tracked);
      });
    this.pendingDirectOps.add(tracked);
    return tracked;
  }

  getOrCreateSession(groupId: string): GroupSession | null {
    if (this.stopped) {
      return null;
    }
    if (!this.allowedGroupsSet.has(groupId)) {
      return null;
    }
    let existing = this.sessions.get(groupId);
    if (existing !== undefined) {
      return existing;
    }

    if (!this.evictForCapacity(groupId)) {
      return null;
    }

    existing = new GroupSession({
      platform: this.options.adapter.platform,
      groupId,
      selfUserId: this.options.adapter.selfUserId,
      ...(this.options.botNickname !== undefined ? { botNickname: this.options.botNickname } : {}),
      selfDisplayName: () => this.options.adapter.selfDisplayName,
      store: this.options.store,
      speakGate: this.options.speakGate,
      responder: this.options.responder,
      sendScheduler: this.options.sendScheduler,
      ...(this.options.budgetLedger !== undefined
        ? { budgetLedger: this.options.budgetLedger }
        : {}),
      ...(this.options.dailySendLedger !== undefined
        ? { dailySendLedger: this.options.dailySendLedger }
        : {}),
      ...(this.options.behavior !== undefined ? { behavior: this.options.behavior } : {}),
      ...(this.options.humanize !== undefined ? { humanize: this.options.humanize } : {}),
      ...(this.options.clock !== undefined ? { clock: this.options.clock } : {}),
      ...(this.options.random !== undefined ? { random: this.options.random } : {}),
      ...(this.options.adapter.getMemberInfo !== undefined
        ? {
            getMemberInfo: (gid: string, uid: string) =>
              this.options.adapter.getMemberInfo!(gid, uid),
          }
        : {}),
      ...(this.options.resolveMediaDescriptionsForTurn !== undefined
        ? { resolveMediaDescriptionsForTurn: this.options.resolveMediaDescriptionsForTurn }
        : {}),
      ...(this.options.stickerSelector !== undefined
        ? { stickerSelector: this.options.stickerSelector }
        : {}),
      ...(this.options.stickersConfig !== undefined
        ? { stickersConfig: this.options.stickersConfig }
        : {}),
      canSendImage: this.options.adapter.capabilities?.canSendImage === true,
      ...(this.options.isReadOnlyDryRun !== undefined
        ? { isReadOnlyDryRun: this.options.isReadOnlyDryRun }
        : {}),
      getLastStickerSentAtMs: () => this.lastStickerSentAtByGroup.get(groupId) ?? null,
      onStickerSentConfirmed: (timestampMs: number) => {
        const prev = this.lastStickerSentAtByGroup.get(groupId);
        this.lastStickerSentAtByGroup.set(
          groupId,
          prev === undefined ? timestampMs : Math.max(prev, timestampMs),
        );
      },
      ...(this.options.degradeFixedReplyEnabled !== undefined
        ? { degradeFixedReplyEnabled: this.options.degradeFixedReplyEnabled }
        : {}),
      onIdleOrActivity: () => {
        this.scheduleIdleSweepTimer();
      },
      ...(this.options.onLog !== undefined ? { onLog: this.options.onLog } : {}),
    });
    this.sessions.set(groupId, existing);
    this.scheduleIdleSweepTimer();
    return existing;
  }

  async handleEvent(event: AdapterEvent): Promise<void> {
    if (this.stopped) {
      return;
    }
    const platform = event.type === 'message.created' ? event.message.platform : event.platform;
    const groupId = event.type === 'message.created' ? event.message.groupId : event.groupId;

    if (platform !== this.options.adapter.platform) {
      return;
    }
    if (!this.allowedGroupsSet.has(groupId)) {
      return;
    }

    // Backfill history and out-of-session recall/update events persist directly to Store
    // without allocating permanent in-memory GroupSession instances.
    if (!this.sessions.has(groupId)) {
      if (event.type === 'message.created' && event.message.isHistoryBackfill === true) {
        await this.trackDirectOp(this.options.store.insertMessage(event.message));
        return;
      }
      if (event.type === 'message.recalled') {
        await this.trackDirectOp(
          this.options.store.recallMessage({
            platform: event.platform,
            groupId: event.groupId,
            messageId: event.messageId,
            ...(event.operatorId !== undefined ? { operatorId: event.operatorId } : {}),
            recalledAt: event.timestamp,
          }),
        );
        return;
      }
      if (event.type === 'message.updated') {
        await this.trackDirectOp(
          this.options.store.updateMessage({
            platform: event.platform,
            groupId: event.groupId,
            messageId: event.messageId,
            segments: event.segments,
            revision: event.revision,
            timestamp: event.timestamp,
          }),
        );
        return;
      }
    }

    const session = this.getOrCreateSession(groupId);
    if (session === null) {
      if (event.type === 'message.created') {
        await this.trackDirectOp(this.options.store.insertMessage(event.message));
      } else if (
        event.type === 'group.sendabilityChanged' &&
        this.options.store.upsertGroupState !== undefined
      ) {
        await this.trackDirectOp(
          (async () => {
            const existing = await this.options.store.getGroupState?.({
              platform: event.platform,
              groupId: event.groupId,
            });
            if (
              existing !== null &&
              existing !== undefined &&
              existing.lastSendabilityTimestamp !== null &&
              event.timestamp < existing.lastSendabilityTimestamp
            ) {
              return;
            }
            await this.options.store.upsertGroupState!({
              platform: event.platform,
              groupId: event.groupId,
              adminMuted: existing?.adminMuted ?? false,
              sendabilityStatus: event.status,
              lastSendabilityTimestamp: event.timestamp,
              activityOverride: existing?.activityOverride ?? null,
              updatedAt: this.clock.now(),
            });
          })(),
        );
      }
      return;
    }
    await session.handleEvent(event);
    this.scheduleIdleSweepTimer();
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.flushQueue()));
  }

  async waitForAllIdle(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.waitForTurnIdle()));
  }

  stop(): Promise<void> {
    if (this.stoppingPromise !== null) {
      return this.stoppingPromise;
    }
    this.stopped = true;
    if (this.idleSweepController !== null) {
      this.idleSweepController.abort();
      this.idleSweepController = null;
    }
    if (this.unsubscribeAdapter !== null) {
      this.unsubscribeAdapter();
      this.unsubscribeAdapter = null;
    }
    this.options.sendScheduler.stop();

    const sessionsToStop = [...this.sessions.values()];
    const evictingToAwait = [...this.pendingEvictingStops];
    const directOpsToDrain = [...this.pendingDirectOps];
    const stopTimerController = new AbortController();
    const stopTimeoutMs = Math.max(1, this.getBehavior().stopTimeoutMs);

    const drainPromise = Promise.all([
      ...sessionsToStop.map((session) => session.stop()),
      ...evictingToAwait,
      ...directOpsToDrain,
    ]).then(() => undefined);

    const timeoutPromise = this.clock
      .sleep(stopTimeoutMs, stopTimerController.signal)
      .catch(() => undefined);

    this.stoppingPromise = Promise.race([drainPromise, timeoutPromise]).then(() => {
      stopTimerController.abort();
      this.sessions.clear();
    });
    return this.stoppingPromise;
  }
}

export function createGroupSessionManagerFromConfig(params: {
  config: AppConfig;
  adapter: PlatformAdapter;
  store: Store;
  llmClient: LlmClient;
  budgetLedger: BudgetLedger;
  persona?: Persona;
  stickerSelector?: StickerSelector;
  toolRegistry?: ToolRegistry;
  clock?: SimClock;
  random?: GateRandomSource;
  onLog?: (entry: SessionLogEntry) => void;
}): GroupSessionManager {
  const clock = params.clock ?? new SystemClock();
  const speakGate = new SpeakGate({
    selfUserId: params.adapter.selfUserId,
    behavior: params.config.behavior,
    allowedGroups: params.config.groups.allowlist,
    store: params.store,
    clock,
    ...(params.random !== undefined ? { random: params.random } : {}),
  });
  const responder = createResponderFromConfig({
    config: params.config,
    llmClient: params.llmClient,
    budgetLedger: params.budgetLedger,
    clock,
    ...(params.toolRegistry !== undefined ? { toolRegistry: params.toolRegistry } : {}),
    ...(params.persona !== undefined ? { persona: params.persona } : {}),
  });
  const sendScheduler = new SendScheduler({
    adapter: params.adapter,
    config: params.config.send,
    clock,
    dailySendLedger: new DailySendLedger({
      store: params.store,
      limit: params.config.send.dailyMaxMessages,
      dayResetOffsetMinutes: params.config.budget.dayResetOffsetMinutes,
      clock,
    }),
  });

  return new GroupSessionManager({
    adapter: params.adapter,
    ...(params.persona !== undefined ? { botNickname: params.persona.name } : {}),
    store: params.store,
    speakGate,
    responder,
    sendScheduler,
    budgetLedger: params.budgetLedger,
    dailySendLedger: sendScheduler.getDailySendLedger(),
    behavior: params.config.behavior,
    humanize: params.config.humanize,
    allowedGroups: params.config.groups.allowlist,
    clock,
    ...(params.random !== undefined ? { random: params.random } : {}),
    ...(params.stickerSelector !== undefined ? { stickerSelector: params.stickerSelector } : {}),
    stickersConfig: params.config.stickers,
    isReadOnlyDryRun: params.adapter.platform === 'qqbot' && !params.config.qqbot.allowSend,
    degradeFixedReplyEnabled: params.config.budget.degradeAction === 'fixed_reply',
    ...(params.onLog !== undefined ? { onLog: params.onLog } : {}),
  });
}
