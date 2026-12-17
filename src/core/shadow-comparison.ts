import type { BehaviorConfig, ShadowComparisonConfig } from '../config/index.js';
import type { AdapterEvent } from './adapter.js';
import type { ChatMessage, Platform } from './events.js';
import { SpeakGate, type GateDecision } from './gate.js';
import type { PersonaInterest } from './persona.js';

export type ShadowDecision = 'reply' | 'silence' | 'undecided';
export type ShadowMainDecision = 'reply' | 'silence';
export type ShadowUndecidedReason =
  | 'semantic_judgment_required'
  | 'recalled_before_decision'
  | 'shadow_error'
  | 'state_limit'
  | 'shadow_stopped_before_decision'
  | 'shadow_disabled_before_decision'
  | 'session_reset_before_decision';

export interface ShadowMainLogInput {
  readonly timestamp: number;
  readonly platform: Platform;
  readonly groupId: string;
  readonly kind: string;
  readonly data?: Readonly<Record<string, unknown>> | undefined;
}

export interface ShadowComparisonObserverOptions {
  readonly config: ShadowComparisonConfig;
  readonly behavior: BehaviorConfig;
  readonly selfUserId: string | (() => string);
  readonly personaAliases?: readonly string[] | (() => readonly string[]);
  readonly extraAliases?: readonly string[] | (() => readonly string[]);
  readonly personaInterests?: readonly PersonaInterest[] | (() => readonly PersonaInterest[]);
  readonly isGroupAllowed?: (platform: Platform, groupId: string) => boolean;
  /** Explicit programmatic enable override; defaults to `config.enabled`. */
  readonly enabled?: boolean;
}

export interface ShadowComparisonLimits {
  readonly maxGroups: number;
  readonly maxTrackedMessagesPerGroup: number;
  readonly maxOpportunitiesPerGroup: number;
  readonly maxPendingWindowsPerGroup: number;
  readonly maxInboundEventsPerMinute: number;
  readonly maxFlushStepsPerEvent: number;
}

export interface ShadowComparisonReport {
  readonly policy: 'm7-candidate-zero-model';
  readonly status: 'active' | 'disabled' | 'stopped';
  readonly limits: ShadowComparisonLimits;
  readonly modelCalls: number;
  readonly modelTokens: number;
  readonly groups: {
    readonly observed: number;
    readonly tracked: number;
    readonly limited: number;
  };
  readonly events: {
    readonly inboundMessages: number;
    readonly recalls: number;
    readonly ignored: number;
    readonly overloadDropped: number;
    readonly stateLimitDropped: number;
    readonly flushLimitHits: number;
    readonly coalescedNonTriggerMessages: number;
    readonly preSendReevaluations: number;
    readonly preSendSkips: number;
    readonly errors: number;
  };
  readonly candidateDecisions: {
    readonly reply: number;
    readonly silence: number;
    readonly undecided: number;
    readonly pending: number;
  };
  readonly undecidedReasons: Readonly<Record<string, number>>;
  readonly mainDecisions: {
    readonly reply: number;
    readonly silence: number;
    readonly ignored: number;
  };
  readonly alignment: {
    readonly comparablePairs: number;
    readonly candidateReplyMainSilence: number;
    readonly candidateSilenceMainReply: number;
    readonly bothReply: number;
    readonly bothSilence: number;
    readonly candidateUndecidedWithMain: number;
    readonly candidateOnly: number;
    readonly candidateUndecidedOnly: number;
    readonly mainOnly: number;
    readonly pendingWithoutMain: number;
    readonly unmatchedCandidateDecisions: number;
    readonly unmatchedMainDecisions: number;
  };
  readonly incrementalCost: {
    readonly candidateEvaluations: number;
    readonly flushSteps: number;
    readonly modelCalls: number;
    readonly modelTokens: number;
  };
  readonly latency: {
    readonly count: number;
    readonly totalDelayMs: number;
    readonly maxDelayMs: number;
    readonly averageDelayMs: number | null;
  };
  readonly state: {
    readonly groups: number;
    readonly messages: number;
    readonly opportunities: number;
  };
}

interface ShadowClockBox {
  nowMs: number;
}

interface ShadowCandidateOutcome {
  readonly decision: ShadowDecision;
  readonly reason: string;
  readonly decidedAtMs: number;
}

interface ShadowMainOutcome {
  readonly decision: ShadowMainDecision;
  readonly reason: string;
  readonly observedAtMs: number;
}

interface ShadowOpportunity {
  readonly messageId: string;
  readonly observedAtMs: number;
  candidate?: ShadowCandidateOutcome;
  main?: ShadowMainOutcome;
  windowKey?: string;
  coalesced?: boolean;
}

interface ShadowGroupState {
  readonly key: string;
  readonly platform: Platform;
  readonly groupId: string;
  readonly clockBox: ShadowClockBox;
  readonly gate: SpeakGate;
  readonly messages: Map<string, ChatMessage>;
  readonly opportunities: Map<string, ShadowOpportunity>;
  readonly inboundTimestamps: number[];
  readonly pendingWindowMembers: Map<string, Set<string>>;
}

const SHADOW_RANDOM_SEED = 0x51ad0e55;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function groupKey(platform: Platform, groupId: string): string {
  return `${platform}\u0000${groupId}`;
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function cloneMessage(message: ChatMessage): ChatMessage {
  return { ...message, sender: { ...message.sender }, segments: [...message.segments] };
}

function resolveReplyTargetId(message: ChatMessage): string | undefined {
  for (const segment of message.segments) {
    if (segment.type === 'reply' && isNonEmptyString(segment.messageId)) {
      return segment.messageId;
    }
  }
  return isNonEmptyString(message.replyToMessageId) ? message.replyToMessageId : undefined;
}

function shadowLimits(config: ShadowComparisonConfig): ShadowComparisonLimits {
  return {
    maxGroups: config.maxGroups,
    maxTrackedMessagesPerGroup: config.maxTrackedMessagesPerGroup,
    maxOpportunitiesPerGroup: config.maxOpportunitiesPerGroup,
    maxPendingWindowsPerGroup: config.maxPendingWindowsPerGroup,
    maxInboundEventsPerMinute: config.maxInboundEventsPerMinute,
    maxFlushStepsPerEvent: config.maxFlushStepsPerEvent,
  };
}

function buildCandidateBehavior(
  behavior: BehaviorConfig,
  config: ShadowComparisonConfig,
): BehaviorConfig {
  const boundedMessages = Math.max(1, config.maxTrackedMessagesPerGroup);
  const boundedWindows = Math.max(1, config.maxPendingWindowsPerGroup);
  const boundedGroups = Math.max(1, config.maxGroups);
  return {
    ...behavior,
    aliases: [...behavior.aliases],
    blacklistUserIds: [...behavior.blacklistUserIds],
    knownBotIds: [...behavior.knownBotIds],
    conversationContinuation: {
      ...behavior.conversationContinuation,
      enabled: true,
      maxGroups: Math.min(behavior.conversationContinuation.maxGroups, boundedGroups),
      maxThreadsPerGroup: Math.min(
        behavior.conversationContinuation.maxThreadsPerGroup,
        boundedWindows,
      ),
      maxCandidatesPerGroup: Math.min(
        behavior.conversationContinuation.maxCandidatesPerGroup,
        boundedMessages,
      ),
    },
    semanticJudgment: { ...behavior.semanticJudgment, enabled: true },
    dynamicTiming: {
      ...behavior.dynamicTiming,
      enabled: true,
      maxTrackedTopicsPerGroup: Math.min(
        behavior.dynamicTiming.maxTrackedTopicsPerGroup,
        boundedWindows,
      ),
      maxTrackedGroups: Math.min(behavior.dynamicTiming.maxTrackedGroups, boundedGroups),
    },
    personaParticipation: { ...behavior.personaParticipation, enabled: true },
    tiers: {
      quiet: { ...behavior.tiers.quiet },
      normal: { ...behavior.tiers.normal },
      lively: { ...behavior.tiers.lively },
    },
  };
}

function emptyAlignment(): ShadowComparisonReport['alignment'] {
  return {
    comparablePairs: 0,
    candidateReplyMainSilence: 0,
    candidateSilenceMainReply: 0,
    bothReply: 0,
    bothSilence: 0,
    candidateUndecidedWithMain: 0,
    candidateOnly: 0,
    candidateUndecidedOnly: 0,
    mainOnly: 0,
    pendingWithoutMain: 0,
    unmatchedCandidateDecisions: 0,
    unmatchedMainDecisions: 0,
  };
}

export function createDisabledShadowComparisonReport(
  config: ShadowComparisonConfig,
): ShadowComparisonReport {
  return {
    policy: 'm7-candidate-zero-model',
    status: 'disabled',
    limits: shadowLimits(config),
    modelCalls: 0,
    modelTokens: 0,
    groups: { observed: 0, tracked: 0, limited: 0 },
    events: {
      inboundMessages: 0,
      recalls: 0,
      ignored: 0,
      overloadDropped: 0,
      stateLimitDropped: 0,
      flushLimitHits: 0,
      coalescedNonTriggerMessages: 0,
      preSendReevaluations: 0,
      preSendSkips: 0,
      errors: 0,
    },
    candidateDecisions: { reply: 0, silence: 0, undecided: 0, pending: 0 },
    undecidedReasons: {},
    mainDecisions: { reply: 0, silence: 0, ignored: 0 },
    alignment: emptyAlignment(),
    incrementalCost: { candidateEvaluations: 0, flushSteps: 0, modelCalls: 0, modelTokens: 0 },
    latency: { count: 0, totalDelayMs: 0, maxDelayMs: 0, averageDelayMs: null },
    state: { groups: 0, messages: 0, opportunities: 0 },
  };
}

/**
 * Offline-safe, observation-only shadow comparison path.
 *
 * The observer accepts no adapter, LLM client, tool registry, memory service, budget ledger,
 * store, or main RNG. It runs an isolated candidate SpeakGate per bounded group with its own
 * virtual clock and deterministic RNG, never sends, never calls models/tools/memory, and never
 * writes persistent state. Semantic-dependent cases are reported as undecided, not as silence.
 */
export class ShadowComparisonObserver {
  private readonly config: ShadowComparisonConfig;
  private readonly limits: ShadowComparisonLimits;
  private readonly candidateBehavior: BehaviorConfig;
  private readonly selfUserIdSource: string | (() => string);
  private readonly personaAliasesSource: readonly string[] | (() => readonly string[]);
  private readonly extraAliasesSource: readonly string[] | (() => readonly string[]);
  private readonly personaInterestsSource:
    readonly PersonaInterest[] | (() => readonly PersonaInterest[]);
  private readonly isGroupAllowedFn: ((platform: Platform, groupId: string) => boolean) | undefined;
  private active: boolean;
  private stopped = false;
  private readonly states = new Map<string, ShadowGroupState>();
  private readonly undecidedReasonCounts = new Map<string, number>();

  private groupsObserved = 0;
  private groupsLimited = 0;
  private eventsInboundMessages = 0;
  private eventsRecalls = 0;
  private eventsIgnored = 0;
  private eventsOverloadDropped = 0;
  private eventsStateLimitDropped = 0;
  private eventsFlushLimitHits = 0;
  private eventsCoalescedNonTriggerMessages = 0;
  private eventsPreSendReevaluations = 0;
  private eventsPreSendSkips = 0;
  private eventsErrors = 0;
  private candidateReply = 0;
  private candidateSilence = 0;
  private candidateUndecided = 0;
  private mainReply = 0;
  private mainSilence = 0;
  private mainIgnored = 0;
  private comparablePairs = 0;
  private candidateReplyMainSilence = 0;
  private candidateSilenceMainReply = 0;
  private bothReply = 0;
  private bothSilence = 0;
  private candidateUndecidedWithMain = 0;
  private unmatchedCandidateDecisions = 0;
  private unmatchedMainDecisions = 0;
  private candidateEvaluations = 0;
  private flushSteps = 0;
  private latencyCount = 0;
  private latencyTotalMs = 0;
  private latencyMaxMs = 0;

  constructor(options: ShadowComparisonObserverOptions) {
    this.config = options.config;
    this.limits = shadowLimits(options.config);
    this.candidateBehavior = buildCandidateBehavior(options.behavior, options.config);
    this.selfUserIdSource = options.selfUserId;
    this.personaAliasesSource = options.personaAliases ?? [];
    this.extraAliasesSource = options.extraAliases ?? [];
    this.personaInterestsSource = options.personaInterests ?? [];
    this.isGroupAllowedFn = options.isGroupAllowed;
    this.active = options.enabled ?? options.config.enabled;
  }

  private resolveSelfUserId(): string {
    const value =
      typeof this.selfUserIdSource === 'function' ? this.selfUserIdSource() : this.selfUserIdSource;
    return typeof value === 'string' ? value : '';
  }

  private resolvePersonaAliases(): readonly string[] {
    return typeof this.personaAliasesSource === 'function'
      ? this.personaAliasesSource()
      : this.personaAliasesSource;
  }

  private resolveExtraAliases(): readonly string[] {
    return typeof this.extraAliasesSource === 'function'
      ? this.extraAliasesSource()
      : this.extraAliasesSource;
  }

  private resolvePersonaInterests(): readonly PersonaInterest[] {
    return typeof this.personaInterestsSource === 'function'
      ? this.personaInterestsSource()
      : this.personaInterestsSource;
  }

  isActive(): boolean {
    return this.active && !this.stopped;
  }

  observeEvent(event: AdapterEvent): void {
    if (!this.isActive()) {
      return;
    }
    try {
      if (event.type === 'message.created') {
        this.observeMessageCreated(event.message);
      } else if (event.type === 'message.recalled') {
        this.observeMessageRecalled(event);
      } else {
        this.eventsIgnored += 1;
      }
    } catch {
      this.eventsErrors += 1;
    }
  }

  observeMainLog(entry: ShadowMainLogInput): void {
    if (!this.isActive()) {
      return;
    }
    try {
      const data = isRecord(entry.data) ? entry.data : {};
      if (entry.kind === 'segment_sent') {
        if (
          data['status'] === 'confirmed' &&
          isNonEmptyString(data['messageId']) &&
          data['staleSessionGeneration'] !== true
        ) {
          this.trackSelfMessage(entry.platform, entry.groupId, data['messageId'], entry.timestamp);
        }
        return;
      }
      if (entry.kind !== 'gate_decision') {
        return;
      }
      const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
      if (reason.startsWith('pre_send_')) {
        this.eventsPreSendReevaluations += 1;
        if (data['action'] === 'skip') {
          this.eventsPreSendSkips += 1;
        }
        return;
      }
      const action = data['action'];
      if (action !== 'skip' && action !== 'respond_now') {
        return;
      }
      if (action === 'skip' && reason === 'no_pending_window') {
        return;
      }
      const messageId = isNonEmptyString(data['triggerMessageId'])
        ? data['triggerMessageId']
        : isNonEmptyString(data['messageId'])
          ? data['messageId']
          : undefined;
      if (messageId === undefined) {
        return;
      }
      const decision: ShadowMainDecision = action === 'respond_now' ? 'reply' : 'silence';
      if (decision === 'reply') {
        this.mainReply += 1;
      } else {
        this.mainSilence += 1;
      }
      const state = this.states.get(groupKey(entry.platform, entry.groupId));
      const opportunity = state?.opportunities.get(messageId);
      if (state === undefined || opportunity === undefined) {
        this.unmatchedMainDecisions += 1;
        this.mainIgnored += 1;
        return;
      }
      if (opportunity.main !== undefined) {
        this.mainIgnored += 1;
        return;
      }
      opportunity.main = { decision, reason, observedAtMs: entry.timestamp };
      this.finalizePair(state, opportunity);
    } catch {
      this.eventsErrors += 1;
    }
  }

  disable(reason: ShadowUndecidedReason = 'shadow_disabled_before_decision'): void {
    if (this.stopped || !this.active) {
      return;
    }
    this.finalizePending(reason);
    this.active = false;
  }

  resetGroup(platform: Platform, groupId: string): void {
    if (!this.isActive()) {
      return;
    }
    const state = this.states.get(groupKey(platform, groupId));
    if (state === undefined) {
      return;
    }
    try {
      this.finalizeStatePending(state, 'session_reset_before_decision');
      state.gate.clearWindow(groupId, platform);
      state.gate.clearContinuationGroup(platform, groupId);
      state.messages.clear();
    } catch {
      this.eventsErrors += 1;
    }
  }

  stop(nowMs?: number): void {
    if (this.stopped) {
      return;
    }
    if (this.active && nowMs !== undefined && Number.isFinite(nowMs)) {
      for (const state of this.states.values()) {
        try {
          this.flushDue(state, Math.max(state.clockBox.nowMs, nowMs));
        } catch {
          this.eventsErrors += 1;
        }
      }
    }
    this.finalizePending('shadow_stopped_before_decision');
    this.active = false;
    this.stopped = true;
  }

  getReport(): ShadowComparisonReport {
    let trackedMessages = 0;
    let trackedOpportunities = 0;
    let candidateOnly = 0;
    let candidateUndecidedOnly = 0;
    let mainOnly = 0;
    let pendingWithoutMain = 0;
    let pendingCandidate = 0;
    for (const state of this.states.values()) {
      trackedMessages += state.messages.size;
      trackedOpportunities += state.opportunities.size;
      for (const opportunity of state.opportunities.values()) {
        if (opportunity.coalesced === true) {
          if (opportunity.main !== undefined) {
            mainOnly += 1;
          }
          continue;
        }
        if (opportunity.candidate === undefined) {
          pendingCandidate += 1;
          if (opportunity.main !== undefined) {
            mainOnly += 1;
          } else {
            pendingWithoutMain += 1;
          }
          continue;
        }
        if (opportunity.candidate.decision === 'undecided') {
          candidateUndecidedOnly += 1;
        } else if (opportunity.main === undefined) {
          candidateOnly += 1;
        }
      }
    }
    const undecidedReasons = Object.fromEntries(
      [...this.undecidedReasonCounts.entries()].sort(([left], [right]) =>
        left.localeCompare(right),
      ),
    );
    return {
      policy: 'm7-candidate-zero-model',
      status: this.stopped ? 'stopped' : this.active ? 'active' : 'disabled',
      limits: this.limits,
      modelCalls: 0,
      modelTokens: 0,
      groups: {
        observed: this.groupsObserved,
        tracked: this.states.size,
        limited: this.groupsLimited,
      },
      events: {
        inboundMessages: this.eventsInboundMessages,
        recalls: this.eventsRecalls,
        ignored: this.eventsIgnored,
        overloadDropped: this.eventsOverloadDropped,
        stateLimitDropped: this.eventsStateLimitDropped,
        flushLimitHits: this.eventsFlushLimitHits,
        coalescedNonTriggerMessages: this.eventsCoalescedNonTriggerMessages,
        preSendReevaluations: this.eventsPreSendReevaluations,
        preSendSkips: this.eventsPreSendSkips,
        errors: this.eventsErrors,
      },
      candidateDecisions: {
        reply: this.candidateReply,
        silence: this.candidateSilence,
        undecided: this.candidateUndecided,
        pending: pendingCandidate,
      },
      undecidedReasons,
      mainDecisions: {
        reply: this.mainReply,
        silence: this.mainSilence,
        ignored: this.mainIgnored,
      },
      alignment: {
        comparablePairs: this.comparablePairs,
        candidateReplyMainSilence: this.candidateReplyMainSilence,
        candidateSilenceMainReply: this.candidateSilenceMainReply,
        bothReply: this.bothReply,
        bothSilence: this.bothSilence,
        candidateUndecidedWithMain: this.candidateUndecidedWithMain,
        candidateOnly,
        candidateUndecidedOnly,
        mainOnly,
        pendingWithoutMain,
        unmatchedCandidateDecisions: this.unmatchedCandidateDecisions,
        unmatchedMainDecisions: this.unmatchedMainDecisions,
      },
      incrementalCost: {
        candidateEvaluations: this.candidateEvaluations,
        flushSteps: this.flushSteps,
        modelCalls: 0,
        modelTokens: 0,
      },
      latency: {
        count: this.latencyCount,
        totalDelayMs: this.latencyTotalMs,
        maxDelayMs: this.latencyMaxMs,
        averageDelayMs: this.latencyCount === 0 ? null : this.latencyTotalMs / this.latencyCount,
      },
      state: {
        groups: this.states.size,
        messages: trackedMessages,
        opportunities: trackedOpportunities,
      },
    };
  }

  private observeMessageCreated(message: ChatMessage): void {
    const selfUserId = this.resolveSelfUserId();
    const isOwnMessage =
      message.isSelf === true || (selfUserId.length > 0 && message.sender.userId === selfUserId);
    if (message.isHistoryBackfill === true || message.recalled === true) {
      this.eventsIgnored += 1;
      return;
    }
    if (isOwnMessage) {
      this.trackSelfMessage(
        message.platform,
        message.groupId,
        message.messageId,
        message.timestamp,
      );
      this.eventsIgnored += 1;
      return;
    }
    if (!this.isGroupAllowed(message.platform, message.groupId)) {
      this.eventsIgnored += 1;
      return;
    }
    const state = this.getOrCreateState(message.platform, message.groupId);
    if (state === null) {
      return;
    }
    if (state.opportunities.has(message.messageId) || state.messages.has(message.messageId)) {
      this.eventsIgnored += 1;
      return;
    }
    const rawTime = Number.isFinite(message.timestamp) ? message.timestamp : state.clockBox.nowMs;
    const eventTime = Math.max(state.clockBox.nowMs, rawTime);
    this.eventsInboundMessages += 1;
    if (!this.recordInboundTimestamp(state, eventTime)) {
      return;
    }
    try {
      this.flushDue(state, eventTime);
      this.ensureOpportunity(state, message.messageId, eventTime);
      const replyTargetId = resolveReplyTargetId(message);
      const replyTarget =
        replyTargetId !== undefined ? state.messages.get(replyTargetId) : undefined;
      const cached = cloneMessage(message);
      this.trackMessage(state, message.messageId, cached);
      state.clockBox.nowMs = Math.max(state.clockBox.nowMs, eventTime);
      this.candidateEvaluations += 1;
      const decision = state.gate.evaluateMessageSync({
        message: cached,
        inserted: true,
        ...(replyTarget !== undefined ? { replyTargetMessage: replyTarget } : {}),
        groupSendable: true,
        budgetExhausted: false,
        mentionBudgetExhausted: false,
      });
      this.handleCandidateDecision(state, decision, message.messageId);
    } catch {
      this.eventsErrors += 1;
      const opportunity = state.opportunities.get(message.messageId);
      if (opportunity !== undefined && opportunity.candidate === undefined) {
        this.recordCandidate(state, opportunity, 'undecided', 'shadow_error');
      }
    }
  }

  private observeMessageRecalled(event: Extract<AdapterEvent, { type: 'message.recalled' }>): void {
    this.eventsRecalls += 1;
    if (!this.isGroupAllowed(event.platform, event.groupId)) {
      this.eventsIgnored += 1;
      return;
    }
    const state = this.states.get(groupKey(event.platform, event.groupId));
    if (state === undefined) {
      this.eventsIgnored += 1;
      return;
    }
    const rawTime = Number.isFinite(event.timestamp) ? event.timestamp : state.clockBox.nowMs;
    const eventTime = Math.max(state.clockBox.nowMs, rawTime);
    try {
      this.flushDue(state, eventTime);
      state.gate.removePendingMessage(event.platform, event.groupId, event.messageId);
      const cached = state.messages.get(event.messageId);
      if (cached !== undefined) {
        state.messages.set(event.messageId, {
          ...cached,
          recalled: true,
          recalledAt: eventTime,
          ...(event.operatorId !== undefined ? { recalledBy: event.operatorId } : {}),
        });
      }
      const opportunity = state.opportunities.get(event.messageId);
      if (
        opportunity !== undefined &&
        opportunity.candidate === undefined &&
        opportunity.coalesced !== true
      ) {
        this.recordCandidate(state, opportunity, 'undecided', 'recalled_before_decision');
      }
    } catch {
      this.eventsErrors += 1;
    }
  }

  private isGroupAllowed(platform: Platform, groupId: string): boolean {
    return this.isGroupAllowedFn === undefined || this.isGroupAllowedFn(platform, groupId);
  }

  private trackSelfMessage(
    platform: Platform,
    groupId: string,
    messageId: string,
    timestamp: number,
  ): void {
    if (!this.isGroupAllowed(platform, groupId)) {
      return;
    }
    const state = this.getOrCreateState(platform, groupId);
    if (state === null) {
      return;
    }
    const message: ChatMessage = {
      platform,
      groupId,
      messageId,
      sender: { userId: this.resolveSelfUserId(), nickname: '' },
      timestamp: Number.isFinite(timestamp) ? timestamp : state.clockBox.nowMs,
      segments: [],
      isSelf: true,
    };
    this.trackMessage(state, messageId, message);
  }

  private getOrCreateState(platform: Platform, groupId: string): ShadowGroupState | null {
    const key = groupKey(platform, groupId);
    const existing = this.states.get(key);
    if (existing !== undefined) {
      return existing;
    }
    if (this.states.size >= Math.max(1, this.limits.maxGroups)) {
      this.groupsLimited += 1;
      this.eventsOverloadDropped += 1;
      return null;
    }
    const clockBox: ShadowClockBox = { nowMs: 0 };
    const gate = new SpeakGate({
      selfUserId: () => this.resolveSelfUserId(),
      behavior: this.candidateBehavior,
      personaAliases: () => this.resolvePersonaAliases(),
      extraAliases: () => this.resolveExtraAliases(),
      personaInterests: () => this.resolvePersonaInterests(),
      allowedGroups: [groupId],
      clock: { now: () => clockBox.nowMs },
      random: createSeededRandom(SHADOW_RANDOM_SEED),
    });
    const state: ShadowGroupState = {
      key,
      platform,
      groupId,
      clockBox,
      gate,
      messages: new Map<string, ChatMessage>(),
      opportunities: new Map<string, ShadowOpportunity>(),
      inboundTimestamps: [],
      pendingWindowMembers: new Map<string, Set<string>>(),
    };
    this.states.set(key, state);
    this.groupsObserved += 1;
    return state;
  }

  private recordInboundTimestamp(state: ShadowGroupState, eventTime: number): boolean {
    const cutoff = eventTime - 60_000;
    while (state.inboundTimestamps.length > 0) {
      const oldest = state.inboundTimestamps[0];
      if (oldest === undefined || oldest >= cutoff) {
        break;
      }
      state.inboundTimestamps.shift();
    }
    if (state.inboundTimestamps.length >= Math.max(1, this.limits.maxInboundEventsPerMinute)) {
      this.eventsOverloadDropped += 1;
      return false;
    }
    state.inboundTimestamps.push(eventTime);
    return true;
  }

  private trackMessage(state: ShadowGroupState, messageId: string, message: ChatMessage): void {
    if (state.messages.has(messageId)) {
      state.messages.delete(messageId);
    }
    while (state.messages.size >= Math.max(1, this.limits.maxTrackedMessagesPerGroup)) {
      const oldest = state.messages.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      state.messages.delete(oldest);
    }
    state.messages.set(messageId, message);
  }

  private ensureOpportunity(
    state: ShadowGroupState,
    messageId: string,
    observedAtMs: number,
  ): void {
    while (state.opportunities.size >= Math.max(1, this.limits.maxOpportunitiesPerGroup)) {
      const oldestKey = state.opportunities.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const evicted = state.opportunities.get(oldestKey);
      if (evicted !== undefined) {
        if (evicted.coalesced !== true && evicted.candidate === undefined) {
          this.candidateUndecided += 1;
          this.addUndecidedReason('state_limit');
        }
        this.removePendingWindowMember(state, evicted);
      }
      state.opportunities.delete(oldestKey);
      this.eventsStateLimitDropped += 1;
    }
    state.opportunities.set(messageId, { messageId, observedAtMs });
  }

  private flushDue(state: ShadowGroupState, targetTime: number): void {
    let steps = 0;
    const maxSteps = Math.max(1, this.limits.maxFlushStepsPerEvent);
    while (steps < maxSteps) {
      const nextDue = state.gate.getNextPendingFlushAtMs(state.groupId, state.platform);
      if (nextDue === null || nextDue > targetTime) {
        break;
      }
      state.clockBox.nowMs = Math.max(state.clockBox.nowMs, nextDue);
      const decision = state.gate.flushNextReadyWindow(state.groupId, {
        platform: state.platform,
        groupSendable: true,
        budgetExhausted: false,
        mentionBudgetExhausted: false,
        onlyDue: true,
      });
      this.flushSteps += 1;
      steps += 1;
      if (decision.action === 'skip' && decision.reason === 'no_pending_window') {
        break;
      }
      this.handleCandidateDecision(state, decision, undefined, true);
    }
    const remainingDue = state.gate.getNextPendingFlushAtMs(state.groupId, state.platform);
    if (remainingDue !== null && remainingDue <= targetTime) {
      this.eventsFlushLimitHits += 1;
    }
    state.clockBox.nowMs = Math.max(state.clockBox.nowMs, targetTime);
  }

  private handleCandidateDecision(
    state: ShadowGroupState,
    decision: GateDecision,
    fallbackMessageId: string | undefined,
    fromFlush = false,
  ): void {
    if (decision.action === 'debounce') {
      const opportunity =
        fallbackMessageId !== undefined ? state.opportunities.get(fallbackMessageId) : undefined;
      if (
        opportunity !== undefined &&
        opportunity.candidate === undefined &&
        opportunity.coalesced !== true
      ) {
        this.addPendingWindowMember(state, opportunity, this.windowKeyForDecision(decision));
      }
      return;
    }
    if (decision.action === 'skip' && decision.reason === 'no_pending_window') {
      return;
    }
    const messageId = decision.triggerMessage?.messageId ?? fallbackMessageId;
    if (messageId === undefined) {
      return;
    }
    const windowKey = this.windowKeyForDecision(decision);
    const explicitTriggerId = decision.triggerMessage?.messageId;
    const shouldSettleWindow =
      fromFlush ||
      (explicitTriggerId !== undefined &&
        (explicitTriggerId !== fallbackMessageId || !this.isGateWindowPending(state, windowKey)));
    if (shouldSettleWindow) {
      this.settleWindowMembers(state, windowKey, messageId, fallbackMessageId);
    }
    const opportunity = state.opportunities.get(messageId);
    if (opportunity === undefined) {
      this.unmatchedCandidateDecisions += 1;
      return;
    }
    if (opportunity.candidate !== undefined || opportunity.coalesced === true) {
      return;
    }
    if (decision.action === 'respond_now') {
      this.recordCandidate(state, opportunity, 'reply', decision.reason);
    } else if (decision.action === 'skip') {
      this.recordCandidate(state, opportunity, 'silence', decision.reason);
    } else {
      this.recordCandidate(state, opportunity, 'undecided', 'semantic_judgment_required');
    }
  }

  private recordCandidate(
    state: ShadowGroupState,
    opportunity: ShadowOpportunity,
    decision: ShadowDecision,
    reason: string,
  ): void {
    this.removePendingWindowMember(state, opportunity);
    opportunity.candidate = { decision, reason, decidedAtMs: state.clockBox.nowMs };
    if (decision === 'reply') {
      this.candidateReply += 1;
    } else if (decision === 'silence') {
      this.candidateSilence += 1;
    } else {
      this.candidateUndecided += 1;
      this.addUndecidedReason(reason);
    }
    const delayMs = Math.max(0, state.clockBox.nowMs - opportunity.observedAtMs);
    this.latencyCount += 1;
    this.latencyTotalMs += delayMs;
    if (delayMs > this.latencyMaxMs) {
      this.latencyMaxMs = delayMs;
    }
    this.finalizePair(state, opportunity);
  }

  private finalizePair(state: ShadowGroupState, opportunity: ShadowOpportunity): void {
    if (opportunity.candidate === undefined || opportunity.main === undefined) {
      return;
    }
    if (opportunity.candidate.decision === 'undecided') {
      this.candidateUndecidedWithMain += 1;
    } else if (
      opportunity.candidate.decision === 'reply' &&
      opportunity.main.decision === 'silence'
    ) {
      this.comparablePairs += 1;
      this.candidateReplyMainSilence += 1;
    } else if (
      opportunity.candidate.decision === 'silence' &&
      opportunity.main.decision === 'reply'
    ) {
      this.comparablePairs += 1;
      this.candidateSilenceMainReply += 1;
    } else if (
      opportunity.candidate.decision === 'reply' &&
      opportunity.main.decision === 'reply'
    ) {
      this.comparablePairs += 1;
      this.bothReply += 1;
    } else if (
      opportunity.candidate.decision === 'silence' &&
      opportunity.main.decision === 'silence'
    ) {
      this.comparablePairs += 1;
      this.bothSilence += 1;
    }
    state.opportunities.delete(opportunity.messageId);
  }

  private finalizePending(reason: ShadowUndecidedReason): void {
    for (const state of this.states.values()) {
      this.finalizeStatePending(state, reason);
    }
  }

  private finalizeStatePending(state: ShadowGroupState, reason: ShadowUndecidedReason): void {
    const triggerByWindow = new Map<string, string>();
    for (const snapshot of state.gate.getPendingTopicWindows(state.groupId, state.platform)) {
      const key =
        typeof snapshot.topicKey === 'string' && snapshot.topicKey.length > 0
          ? snapshot.topicKey
          : '';
      if (!triggerByWindow.has(key)) {
        triggerByWindow.set(key, snapshot.triggerMessage.messageId);
      }
    }
    for (const windowKey of [...state.pendingWindowMembers.keys()]) {
      const triggerId = triggerByWindow.get(windowKey);
      if (triggerId === undefined) {
        continue;
      }
      this.settleWindowMembers(state, windowKey, triggerId);
      const triggerOpportunity = state.opportunities.get(triggerId);
      if (
        triggerOpportunity !== undefined &&
        triggerOpportunity.candidate === undefined &&
        triggerOpportunity.coalesced !== true
      ) {
        this.recordCandidate(state, triggerOpportunity, 'undecided', reason);
      }
    }
    for (const opportunity of [...state.opportunities.values()]) {
      if (opportunity.coalesced === true) {
        continue;
      }
      if (opportunity.candidate === undefined) {
        this.recordCandidate(state, opportunity, 'undecided', reason);
      }
    }
    state.pendingWindowMembers.clear();
  }

  private windowKeyForDecision(decision: GateDecision): string {
    return typeof decision.topicKey === 'string' && decision.topicKey.length > 0
      ? decision.topicKey
      : '';
  }

  private isGateWindowPending(state: ShadowGroupState, windowKey: string): boolean {
    return state.gate.getPendingTopicWindows(state.groupId, state.platform).some((snapshot) => {
      const key =
        typeof snapshot.topicKey === 'string' && snapshot.topicKey.length > 0
          ? snapshot.topicKey
          : '';
      return key === windowKey;
    });
  }

  private addPendingWindowMember(
    state: ShadowGroupState,
    opportunity: ShadowOpportunity,
    windowKey: string,
  ): void {
    opportunity.windowKey = windowKey;
    let members = state.pendingWindowMembers.get(windowKey);
    if (members === undefined) {
      members = new Set<string>();
      state.pendingWindowMembers.set(windowKey, members);
    }
    members.add(opportunity.messageId);
  }

  private removePendingWindowMember(state: ShadowGroupState, opportunity: ShadowOpportunity): void {
    const windowKey = opportunity.windowKey;
    if (windowKey === undefined) {
      return;
    }
    const members = state.pendingWindowMembers.get(windowKey);
    if (members !== undefined) {
      members.delete(opportunity.messageId);
      if (members.size === 0) {
        state.pendingWindowMembers.delete(windowKey);
      }
    }
    delete opportunity.windowKey;
  }

  private markCoalesced(state: ShadowGroupState, opportunity: ShadowOpportunity): void {
    if (opportunity.coalesced === true) {
      return;
    }
    this.removePendingWindowMember(state, opportunity);
    opportunity.coalesced = true;
    this.eventsCoalescedNonTriggerMessages += 1;
  }

  private settleWindowMembers(
    state: ShadowGroupState,
    windowKey: string,
    triggerMessageId: string,
    fallbackMessageId?: string,
  ): void {
    const members = state.pendingWindowMembers.get(windowKey);
    const memberIds = members !== undefined ? [...members] : [];
    if (fallbackMessageId !== undefined && !memberIds.includes(fallbackMessageId)) {
      memberIds.push(fallbackMessageId);
    }
    for (const id of memberIds) {
      const opportunity = state.opportunities.get(id);
      if (opportunity === undefined) {
        continue;
      }
      if (id === triggerMessageId) {
        if (opportunity.windowKey === windowKey) {
          delete opportunity.windowKey;
        }
        continue;
      }
      if (opportunity.candidate === undefined && opportunity.coalesced !== true) {
        this.markCoalesced(state, opportunity);
      } else if (opportunity.windowKey === windowKey) {
        delete opportunity.windowKey;
      }
    }
    state.pendingWindowMembers.delete(windowKey);
  }

  private addUndecidedReason(reason: string): void {
    this.undecidedReasonCounts.set(reason, (this.undecidedReasonCounts.get(reason) ?? 0) + 1);
  }
}
