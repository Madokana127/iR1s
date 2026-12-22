import { lstat } from 'node:fs/promises';
import { parseQqbotTimestampDetailed } from '../adapters/qqbot/inbound.js';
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
import type { SemanticRetrievalService } from '../memory/semantic-retrieval.js';
import type { SelectedSticker, StickerSelector, SupportedImageMime } from '../media/index.js';
import {
  STICKER_EMOTION_VOCABULARY,
  type ResetGroupSessionResult,
  type StickerEmotion,
  type Store,
} from '../store/index.js';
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
  mergeBotAliases,
  resolveReplyTargetMessageId,
  type AddressingResult,
} from './addressing.js';
import type { BudgetLedger } from './budget.js';
import {
  extractPlainText,
  isReliableDisplayName,
  type ChatMessage,
  type OutgoingMessage,
  type Platform,
  type Segment,
} from './events.js';
import { isStaleSelfPersonaMessage, type MediaCaptionResolver } from './context.js';
import {
  countExcludedStaleGenerationMessages,
  extractMessageTextSegments,
  selectRelevantContextMessages,
  selectSemanticJudgeContextMessages,
  type ContextIsolationCounts,
} from './context-selection.js';
import {
  SpeakGate,
  analyzeConversationQuestionState,
  isBotQuestionMessage,
  isHumanQuestionMessage,
  isPureNonAnswerMessage,
  sampleProbability,
  type BotQuestionThread,
  type ContinuationEvaluation,
  type ConversationQuestionState,
  type GateDecision,
  type GateRandomSource,
} from './gate.js';
import { matchPersonaInterests, shouldKeepIntentByRoll } from './participation.js';
import {
  createSemanticJudgeFromConfig,
  hasAtAllDirection,
  isDirectedAtOtherMember,
  SemanticJudge,
  type SemanticJudgeResult,
} from './semantic-judge.js';
import {
  applySocialDecisionToSemanticOutcome,
  createSocialDecisionFromConfig,
  socialDecisionTriggerForSemanticOutput,
  type SocialDecisionResult,
  type SocialDecisionTrigger,
} from './social-decision.js';
import {
  PreSendJudge,
  classifyInboundRelativeToTurn,
  detectDeterministicPeerAnswer,
  detectDeterministicPreSendClosure,
  normalizePlannedReplyTexts,
  type InboundTurnRelation,
  type TopicOpportunityStatus,
} from './timing.js';
import { computeTypingDelayMs, humanizeReplies } from './humanize.js';
import { DEFAULT_PERSONA, extractPersonaAliases, type Persona } from './persona.js';
import { computePersonaVersion } from './persona-state.js';
import type { BackgroundReflectionService } from './background-reflection.js';
import type { MoodDirective } from './mood.js';
import type { RelationshipDirective, SocialRelationshipService } from './social-relationship.js';
import {
  Responder,
  buildOutgoingMessageFromReply,
  createResponderFromConfig,
  isValidAtUserId,
  type PlannedReplyItem,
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

export const PRE_GATE_EXIT_REASONS = [
  'group_not_allowed',
  'session_stopped',
  'session_unavailable',
  'admin_command_handled',
  'duplicate_message',
  'updated_existing',
  'recalled_before_gate',
  'admin_muted',
  'platform_muted',
  'platform_removed',
  'admin_muted_and_unsendable',
  'hydration_failed',
] as const;

export type PreGateExitReason = (typeof PRE_GATE_EXIT_REASONS)[number];

export type SessionLogKind =
  | 'state_changed'
  | 'gate_decision'
  | 'pre_gate_exit'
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
  readonly sessionGeneration: number;
  readonly activeTurnId: number | null;
  readonly activePlanVersion: number | null;
  readonly replanCount: number;
  readonly pendingSegmentsRemaining: number;
}

export interface GroupSessionOptions {
  readonly platform: Platform;
  readonly groupId: string;
  readonly selfUserId: string;
  readonly botNickname?: string | (() => string);
  readonly selfDisplayName?: string | (() => string | undefined);
  readonly personaAliases?: readonly string[] | (() => readonly string[]);
  readonly persona?: Persona | (() => Persona);
  readonly refreshPersona?: () => Promise<unknown>;
  readonly store: Store;
  readonly speakGate: SpeakGate;
  readonly responder: Pick<Responder, 'respond'>;
  readonly sendScheduler: SendScheduler;
  readonly budgetLedger?: BudgetLedger;
  readonly dailySendLedger?: DailySendLedger;
  readonly semanticJudge?: SemanticJudge;
  readonly preSendJudge?: PreSendJudge;
  readonly semanticRetrieval?: SemanticRetrievalService;
  readonly socialRelationshipService?: SocialRelationshipService;
  readonly backgroundReflectionService?: BackgroundReflectionService;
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
  /** Optional diagnostic hook invoked after each persisted group-state hydration retry. */
  readonly onGroupStateHydrationRetry?: (info: { readonly recovered: boolean }) => void;
}

interface ContextLoadIsolationMetrics {
  excludedStaleGenerationMessages: number;
}

interface PendingMentionEntry {
  message: ChatMessage;
  addressing: AddressingResult;
  arrivedDuringTurnId?: number;
}

interface PendingContinuationEntry {
  message: ChatMessage;
  threadId?: string;
}

interface PreSendInboundEntry {
  message: ChatMessage;
  relation: Exclude<InboundTurnRelation, 'other_topic' | 'non_answer'>;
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
  readonly persona?: Persona;
  readonly personaVersion: string;
  readonly sessionGeneration: number;
  readonly selfDisplayName?: string;
  planVersion: number;
  replanCount: number;
  readonly startedAtMs: number;
  readonly deadlineMs: number;
  readonly isProbeTurn: boolean;
  triggerMessage: ChatMessage;
  isDirectMention: boolean;
  hasWeakSignal: boolean;
  isStrongContinuation: boolean;
  continuationQuestionMessageId?: string;
  continuationAnchorMessageIds: readonly string[];
  hasUnansweredQuestion: boolean;
  hasAnsweredQuestion: boolean;
  isPostResponse: boolean;
  newMessagesDuringThinking: number;
  newMessagesDuringTyping: number;
  relevantMessageIds: Set<string>;
  contextMessageIds: Set<string>;
  sentCountInTurn: number;
  sentMessageIdsInTurn: Set<string>;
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
  openedQuestionTriggers: Map<string, string>;
  timedOut: boolean;
  detachedOnReset: boolean;
  terminationReason?: string;
  invalidated: boolean;
  isSemanticContinuation?: boolean;
  topicKey?: string;
  continuationThreadId?: string;
  topicParticipantIds: Set<string>;
  topicMessageIds: Set<string>;
  coveredMessageIds: Set<string>;
  pendingPreSendMessages: PreSendInboundEntry[];
  checkedPreSendMessageIds: Set<string>;
  hasUncheckedPreSendInbound: boolean;
  inFlightSegmentDispatched: boolean;
  preSendFocus?: 'supplement' | 'correction' | 'followup';
  optionalParticipationRoll?: number;
  moodDirective?: MoodDirective;
  moodReplyRecorded?: boolean;
  relationshipReplyRecorded?: boolean;
  reflectionOutboundRecorded?: boolean;
  reflectionErrorRecorded?: boolean;
}

interface ActiveSemanticJudgment {
  readonly judgmentId: number;
  readonly sessionGeneration: number;
  readonly abortController: AbortController;
  readonly relevantMessageIds: ReadonlySet<string>;
  readonly candidateThreads: readonly BotQuestionThread[];
  readonly primaryTriggerMessage: ChatMessage;
  readonly isProbe: boolean;
  aborted: boolean;
  readonly topicKey?: string;
  readonly hasWaitedBefore: boolean;
  readonly windowMessages: readonly ChatMessage[];
  readonly participantIds: Set<string>;
  readonly sameTopicMessagesArrived: ChatMessage[];
}

const REPLAN_MIN_PASSIVE_TTL_MARGIN_MS = 5_000;
const MAX_QQBOT_DIRECT_UPLOAD_BYTES = 5 * 1024 * 1024;
const POST_RESPONSE_CONTEXT_MAX_MESSAGES = 8;
const POST_RESPONSE_CONTEXT_MAX_AGE_MS = 5 * 60_000;
const MAX_VERIFIED_SELF_DISPLAY_NAMES = 5;
/**
 * Minimum delay after a persisted group-state hydration failure before a new session event
 * may trigger one more hydration attempt. There is no timer; retries only happen on events.
 */
export const GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS = 30_000;

function participationLogFields(decision: GateDecision): Record<string, unknown> {
  if (decision.participation === undefined) {
    return {};
  }
  return {
    interestMultiplier: decision.participation.interestMultiplier,
    speechShareFactor: decision.participation.speechShareFactor,
    speechShare: decision.participation.speechShare,
    matchedInterests: [...decision.participation.matchedInterests],
  };
}

function evaluateContextQuestionState(
  messages: readonly ChatMessage[],
  triggerMessage: ChatMessage,
  selfUserId: string,
  knownBotIds: readonly string[],
  preserveParallelQuestions = false,
): ConversationQuestionState & { readonly triggerIsNonAnswer: boolean } {
  const ordered = [...messages];
  if (!ordered.some((m) => m.messageId === triggerMessage.messageId)) {
    ordered.push(triggerMessage);
  }
  ordered.sort((a, b) => a.timestamp - b.timestamp);

  const triggerIdx = ordered.findIndex((m) => m.messageId === triggerMessage.messageId);
  if (triggerIdx < 0) {
    return {
      hasUnansweredQuestion: false,
      hasAnsweredQuestion: false,
      hasExplicitHumanReply: false,
      activeQuestionAuthors: [],
      triggerIsNonAnswer: isPureNonAnswerMessage(triggerMessage),
    };
  }

  let startIdx = Math.max(0, triggerIdx - POST_RESPONSE_CONTEXT_MAX_MESSAGES + 1);
  for (let i = triggerIdx - 1; i >= startIdx; i -= 1) {
    const m = ordered[i];
    if (m !== undefined && (m.isSelf || m.sender.userId === selfUserId)) {
      startIdx = i + 1;
      break;
    }
  }

  const cutoffMs = triggerMessage.timestamp - POST_RESPONSE_CONTEXT_MAX_AGE_MS;
  const windowSlice = ordered
    .slice(startIdx, triggerIdx + 1)
    .filter((msg) => msg.timestamp >= cutoffMs);

  const state = analyzeConversationQuestionState(windowSlice, {
    selfUserId,
    knownBotIds,
    lookupMessages: ordered,
    preserveParallelQuestions,
  });

  return {
    ...state,
    triggerIsNonAnswer: isPureNonAnswerMessage(triggerMessage),
  };
}

function hasPriorResponseInContext(
  messages: readonly ChatMessage[],
  triggerMessage: ChatMessage,
  selfUserId: string,
  knownBotIds: readonly string[],
  preserveParallelQuestions = false,
): boolean {
  if (isHumanQuestionMessage(triggerMessage, selfUserId, knownBotIds)) {
    return false;
  }
  const state = evaluateContextQuestionState(
    messages,
    triggerMessage,
    selfUserId,
    knownBotIds,
    preserveParallelQuestions,
  );
  if (state.hasUnansweredQuestion) {
    return false;
  }
  if (state.hasAnsweredQuestion) {
    return true;
  }
  return !state.triggerIsNonAnswer && state.hasExplicitHumanReply;
}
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolvePersistedSendabilityTimestamp(record: {
  readonly sendabilityStatus: GroupSendabilityStatus;
  readonly lastSendabilityTimestamp: number | null;
  readonly updatedAt: number;
}): number | null {
  if (
    record.lastSendabilityTimestamp !== null &&
    Number.isFinite(record.lastSendabilityTimestamp)
  ) {
    return record.lastSendabilityTimestamp;
  }
  if (
    record.sendabilityStatus !== 'sendable' &&
    Number.isFinite(record.updatedAt) &&
    record.updatedAt > 0
  ) {
    return record.updatedAt;
  }
  return null;
}

function isPlatformTrueRejectionReason(reason: string | undefined): boolean {
  return (
    reason !== undefined && (reason.startsWith('qqbot_err_') || reason.startsWith('gateway_close_'))
  );
}

type SendabilityTransitionDecision =
  | {
      readonly accepted: false;
      readonly logStatus: GroupSendabilityStatus;
      readonly logReason:
        | 'stale_sendability_ignored'
        | 'untrusted_sendability_timestamp'
        | 'platform_muted_preserved';
    }
  | {
      readonly accepted: true;
      readonly nextStatus: GroupSendabilityStatus;
      readonly nextTimestamp: number;
      readonly preserveMutedOnRemoval: boolean;
    };

function evaluateSendabilityTransition(params: {
  readonly currentStatus: GroupSendabilityStatus;
  readonly currentTimestamp: number | null;
  readonly incomingStatus: GroupSendabilityStatus;
  readonly incomingReason: string | undefined;
  readonly incomingTimestamp: number;
  readonly incomingRaw?: unknown;
  readonly nowMs: number;
}): SendabilityTransitionDecision {
  const {
    currentStatus,
    currentTimestamp,
    incomingStatus,
    incomingReason,
    incomingTimestamp,
    incomingRaw,
    nowMs,
  } = params;
  const isGroupAddRobot = incomingStatus === 'sendable' && incomingReason === 'group_add_robot';
  const hasValidIncomingTimestamp = Number.isFinite(incomingTimestamp) && incomingTimestamp > 0;

  if (isGroupAddRobot) {
    if (!hasValidIncomingTimestamp) {
      return {
        accepted: false,
        logStatus: incomingStatus,
        logReason: 'untrusted_sendability_timestamp',
      };
    }
    if (isPlainRecord(incomingRaw)) {
      const parsedRaw = parseQqbotTimestampDetailed(incomingRaw['timestamp'], nowMs);
      if (parsedRaw.isFallback || parsedRaw.timestampMs !== incomingTimestamp) {
        return {
          accepted: false,
          logStatus: incomingStatus,
          logReason: 'untrusted_sendability_timestamp',
        };
      }
    }
    if (currentStatus === 'muted') {
      return {
        accepted: false,
        logStatus: 'muted',
        logReason: 'platform_muted_preserved',
      };
    }
    if (currentTimestamp !== null && incomingTimestamp <= currentTimestamp) {
      return {
        accepted: false,
        logStatus: incomingStatus,
        logReason: 'stale_sendability_ignored',
      };
    }
    return {
      accepted: true,
      nextStatus: 'sendable',
      nextTimestamp: incomingTimestamp,
      preserveMutedOnRemoval: false,
    };
  }

  if (incomingStatus === 'sendable') {
    if (!hasValidIncomingTimestamp) {
      return {
        accepted: false,
        logStatus: incomingStatus,
        logReason: 'untrusted_sendability_timestamp',
      };
    }
    if (currentTimestamp !== null && incomingTimestamp < currentTimestamp) {
      return {
        accepted: false,
        logStatus: incomingStatus,
        logReason: 'stale_sendability_ignored',
      };
    }
    return {
      accepted: true,
      nextStatus: 'sendable',
      nextTimestamp: incomingTimestamp,
      preserveMutedOnRemoval: false,
    };
  }

  const isRawFallbackRemoval =
    incomingStatus === 'removed' &&
    incomingReason === 'group_del_robot' &&
    isPlainRecord(incomingRaw) &&
    parseQqbotTimestampDetailed(incomingRaw['timestamp'], nowMs).isFallback;
  const isConservativeOverride =
    !hasValidIncomingTimestamp ||
    isRawFallbackRemoval ||
    isPlatformTrueRejectionReason(incomingReason);

  const baseTimestamp = hasValidIncomingTimestamp ? incomingTimestamp : nowMs;
  if (!isConservativeOverride && currentTimestamp !== null && baseTimestamp < currentTimestamp) {
    return {
      accepted: false,
      logStatus: incomingStatus,
      logReason: 'stale_sendability_ignored',
    };
  }

  const nextTimestamp =
    currentTimestamp !== null ? Math.max(baseTimestamp, currentTimestamp) : baseTimestamp;
  if (incomingStatus === 'removed' && currentStatus === 'muted') {
    return {
      accepted: true,
      nextStatus: 'muted',
      nextTimestamp,
      preserveMutedOnRemoval: true,
    };
  }

  return {
    accepted: true,
    nextStatus: incomingStatus,
    nextTimestamp,
    preserveMutedOnRemoval: false,
  };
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

  private readonly botNicknameSource: string | (() => string);
  private readonly selfDisplayNameSource: string | (() => string | undefined) | undefined;
  private readonly personaAliasesSource: readonly string[] | (() => readonly string[]);
  private readonly personaSource: Persona | (() => Persona) | undefined;
  private readonly refreshPersonaSource: (() => Promise<unknown>) | undefined;
  private personaRefreshedForCurrentTask = false;
  private readonly verifiedSelfDisplayNames: string[] = [];
  private readonly store: Store;
  private readonly speakGate: SpeakGate;
  private readonly responder: Pick<Responder, 'respond'>;
  private readonly sendScheduler: SendScheduler;
  private readonly budgetLedger: BudgetLedger | undefined;
  private readonly dailySendLedger: DailySendLedger | undefined;
  private readonly semanticJudge: SemanticJudge | undefined;
  private readonly semanticRetrieval: SemanticRetrievalService | undefined;
  private readonly socialRelationshipService: SocialRelationshipService | undefined;
  private readonly backgroundReflectionService: BackgroundReflectionService | undefined;
  private readonly preSendJudge: PreSendJudge | undefined;
  private readonly behavior: BehaviorConfig;
  private humanizeConfig: HumanizeConfig;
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
  private readonly onGroupStateHydrationRetry:
    ((info: { readonly recovered: boolean }) => void) | undefined;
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
  private hydrationPromise: Promise<void> = Promise.resolve();
  /**
   * True while persisted group-state hydration is failed and no later retry has succeeded.
   * Effective sendability stays false (no model turn, adapter send, or admin reply) until a
   * throttled retry succeeds.
   */
  private groupStateHydrationFailed = false;
  private groupStateHydrationFailedAtMs: number | null = null;
  private pendingQueuedSendabilityEvents = 0;
  private adminMutedExplicitlySet = false;
  private sendabilityExplicitlySet = false;
  private activityExplicitlySet = false;
  private stopped = false;
  private readonly stopAbortController = new AbortController();
  private stoppingPromise: Promise<void> | null = null;

  private nextTurnId = 0;
  private nextJudgmentId = 0;
  private sessionGeneration = 0;
  private sessionGenerationLoaded = false;
  private readonly inMemoryResetMessageIds = new Set<string>();
  private inMemoryLastResetMessageId: string | null = null;
  private inMemoryResetUpdatedAt: number | null = null;
  private activeTurn: ActiveTurn | null = null;
  private activeJudgment: ActiveSemanticJudgment | null = null;
  private contextMutationEpoch = 0;
  private lastActivityAtMs: number;
  private activeQueueTasks = 0;
  private pendingQueueTasks = 0;

  private readonly pendingRecallIds = new Map<string, number>();
  private readonly knownRecalledIds = new Set<string>();
  private readonly pendingMentions: PendingMentionEntry[] = [];
  private readonly pendingContinuations: PendingContinuationEntry[] = [];
  private readonly pendingDeferredInbound: ChatMessage[] = [];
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
    this.botNicknameSource = options.botNickname ?? APP_NAME;
    this.selfDisplayNameSource = options.selfDisplayName;
    this.personaAliasesSource =
      typeof options.personaAliases === 'function'
        ? options.personaAliases
        : options.personaAliases !== undefined
          ? [...options.personaAliases]
          : [];
    this.personaSource = options.persona;
    this.refreshPersonaSource = options.refreshPersona;
    this.store = options.store;
    this.speakGate = options.speakGate;
    this.responder = options.responder;
    this.sendScheduler = options.sendScheduler;
    this.budgetLedger = options.budgetLedger;
    this.dailySendLedger = options.dailySendLedger ?? options.sendScheduler.getDailySendLedger();
    this.semanticJudge = options.semanticJudge;
    this.semanticRetrieval = options.semanticRetrieval;
    this.socialRelationshipService = options.socialRelationshipService;
    this.backgroundReflectionService = options.backgroundReflectionService;
    this.behavior = options.behavior ?? DEFAULT_BEHAVIOR_CONFIG;
    if (options.preSendJudge !== undefined) {
      this.preSendJudge = options.preSendJudge;
    } else if (
      this.behavior.dynamicTiming.enabled &&
      this.behavior.dynamicTiming.preSendReevalEnabled &&
      this.behavior.dynamicTiming.preSendUseSemanticJudge &&
      this.semanticJudge !== undefined &&
      this.semanticJudge.isEnabled()
    ) {
      const deps = this.semanticJudge.getPreSendDependencies();
      this.preSendJudge = new PreSendJudge({
        config: deps.config,
        ...(deps.llmClient !== undefined ? { llmClient: deps.llmClient } : {}),
        budgetLedger: deps.budgetLedger,
        contextWindow: deps.contextWindow,
        slotMaxOutputTokens: deps.slotMaxOutputTokens,
        ...(deps.getSlotRuntimeConfig !== undefined
          ? { getSlotRuntimeConfig: deps.getSlotRuntimeConfig }
          : {}),
        clock: deps.clock,
        ...(deps.estimator !== undefined ? { estimator: deps.estimator } : {}),
        knownBotIds: deps.knownBotIds,
        checkGroupRateLimit: deps.checkGroupRateLimit,
      });
    } else {
      this.preSendJudge = undefined;
    }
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
    this.onGroupStateHydrationRetry = options.onGroupStateHydrationRetry;
    this.blacklistSet = new Set(this.behavior.blacklistUserIds);
    this.lastActivityAtMs = this.clock.now();
    if (
      this.store.getGroupState !== undefined ||
      this.store.getGroupSessionGeneration !== undefined
    ) {
      this.hydrating = true;
      this.hydrationPromise = this.enqueue(async () => {
        try {
          await this.hydrateGroupState();
          await this.hydrateSessionGeneration();
        } catch (error: unknown) {
          // enqueue() logs and swallows task errors; record conservatively so hydration
          // failure never leaves the session in the default sendable state.
          this.markGroupStateHydrationFailed();
          this.emitLog({
            kind: 'error',
            detail: `Failed to complete initial hydration: ${formatErrorDetail(error)}`,
            data: { phase: 'hydrate_group_state' },
          });
        } finally {
          this.hydrating = false;
        }
      });
    }
  }

  /**
   * Resolves after the initial persisted group-state and session-generation hydration attempt
   * finishes. It resolves even when hydration failed; callers must check
   * isGroupStateHydrationFailed() and treat a failed group-state hydration as unsendable.
   */
  waitForHydration(): Promise<void> {
    return this.hydrationPromise;
  }

  /** True while persisted group-state hydration is failed and not yet recovered by a retry. */
  isGroupStateHydrationFailed(): boolean {
    return this.groupStateHydrationFailed;
  }

  /**
   * Retries persisted group-state hydration when the last attempt failed and at least
   * GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS has elapsed. Safe to call on every new event;
   * runs through the session queue and is a no-op after success or before the interval.
   */
  retryGroupStateHydrationIfDue(): Promise<void> {
    if (!this.hasDueGroupStateHydrationRetry()) {
      return Promise.resolve();
    }
    return this.enqueue(() => this.performGroupStateHydrationRetry());
  }

  private computeSendable(): boolean {
    return !this.groupStateHydrationFailed && this.platformSendable && !this.adminMuted;
  }

  private hasDueGroupStateHydrationRetry(): boolean {
    if (
      !this.groupStateHydrationFailed ||
      this.stopped ||
      this.hydrating ||
      this.store.getGroupState === undefined ||
      this.groupStateHydrationFailedAtMs === null
    ) {
      return false;
    }
    return (
      this.clock.now() - this.groupStateHydrationFailedAtMs >=
      GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS
    );
  }

  private async performGroupStateHydrationRetry(): Promise<void> {
    if (!this.hasDueGroupStateHydrationRetry()) {
      return;
    }
    this.hydrating = true;
    let recovered: boolean | undefined;
    try {
      // A successful retry restores the normal sendability policy, including the probe
      // schedule for any removed/muted event accepted while hydration was failing;
      // canAttemptProbeNow() still gates probes by platform, admin mute, and interval.
      await this.hydrateGroupState();
      recovered = !this.groupStateHydrationFailed;
    } finally {
      this.hydrating = false;
    }
    if (recovered !== undefined) {
      try {
        this.onGroupStateHydrationRetry?.({ recovered });
      } catch {
        // Diagnostic callbacks must never alter hydration or sendability behavior.
      }
    }
  }

  private markGroupStateHydrationFailed(): void {
    this.groupStateHydrationFailed = true;
    this.groupStateHydrationFailedAtMs = this.clock.now();
    this.sendable = false;
  }

  getState(): SessionState {
    return this.state;
  }

  setHumanizeConfig(next: HumanizeConfig): void {
    this.humanizeConfig = next;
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
      platformSendable: this.platformSendable && !this.groupStateHydrationFailed,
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
    const nextSendable = this.computeSendable();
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
      this.speakGate.clearContinuationGroup(this.platform, this.groupId);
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

  getSessionGeneration(): number {
    return this.sessionGeneration;
  }

  resetShortTermSession(options?: {
    readonly resetMessageId?: string;
    readonly updatedAt?: number;
  }): Promise<ResetGroupSessionResult> {
    const fallbackUpdatedAt = options?.updatedAt ?? this.clock.now();
    if (this.stopped) {
      return Promise.resolve({
        platform: this.platform,
        groupId: this.groupId,
        previousGeneration: this.sessionGeneration,
        generation: this.sessionGeneration,
        advanced: false,
        lastResetMessageId: this.inMemoryLastResetMessageId,
        updatedAt: fallbackUpdatedAt,
      });
    }
    let outcome: ResetGroupSessionResult | undefined;
    return this.enqueue(async () => {
      const updatedAt = options?.updatedAt ?? this.clock.now();
      if (this.stopped) {
        outcome = {
          platform: this.platform,
          groupId: this.groupId,
          previousGeneration: this.sessionGeneration,
          generation: this.sessionGeneration,
          advanced: false,
          lastResetMessageId: this.inMemoryLastResetMessageId,
          updatedAt,
        };
        return;
      }
      let resetResult: ResetGroupSessionResult;
      if (this.store.resetGroupSession !== undefined) {
        resetResult = await this.store.resetGroupSession({
          platform: this.platform,
          groupId: this.groupId,
          ...(options?.resetMessageId !== undefined
            ? { resetMessageId: options.resetMessageId }
            : {}),
          updatedAt,
        });
        this.sessionGeneration = Math.max(this.sessionGeneration, resetResult.generation);
        this.sessionGenerationLoaded = true;
        if (!resetResult.advanced) {
          outcome = resetResult;
          return;
        }
      } else {
        const trimmedResetId = options?.resetMessageId?.trim();
        if (trimmedResetId !== undefined && trimmedResetId.length > 0) {
          if (this.inMemoryResetMessageIds.has(trimmedResetId)) {
            outcome = {
              platform: this.platform,
              groupId: this.groupId,
              previousGeneration: this.sessionGeneration,
              generation: this.sessionGeneration,
              advanced: false,
              lastResetMessageId: this.inMemoryLastResetMessageId,
              updatedAt: this.inMemoryResetUpdatedAt ?? updatedAt,
            };
            return;
          }
          this.inMemoryResetMessageIds.add(trimmedResetId);
          this.inMemoryLastResetMessageId = trimmedResetId;
        }
        const previousGeneration = this.sessionGeneration;
        this.sessionGeneration = previousGeneration + 1;
        this.sessionGenerationLoaded = true;
        this.inMemoryResetUpdatedAt = updatedAt;
        resetResult = {
          platform: this.platform,
          groupId: this.groupId,
          previousGeneration,
          generation: this.sessionGeneration,
          advanced: true,
          lastResetMessageId: this.inMemoryLastResetMessageId,
          updatedAt,
        };
      }

      this.lastActivityAtMs = this.clock.now();
      this.contextMutationEpoch += 1;
      this.speakGate.clearContinuationGroup(this.platform, this.groupId);
      this.clearPendingPlansAndTimers('session_reset', { abandonInFlight: true });
      for (let idx = this.pendingPersistMessages.length - 1; idx >= 0; idx -= 1) {
        const pendingEntry = this.pendingPersistMessages[idx];
        if (
          pendingEntry !== undefined &&
          pendingEntry.retryExhausted &&
          (pendingEntry.message.sessionGeneration ?? 0) < this.sessionGeneration
        ) {
          this.pendingPersistMessages.splice(idx, 1);
        }
      }
      this.onIdleOrActivity?.();
      outcome = resetResult;
    }).then(() => outcome!);
  }

  getLastActivityAtMs(): number {
    return this.lastActivityAtMs;
  }

  private hasPersistentGroupState(): boolean {
    return this.store.getGroupState !== undefined && this.store.upsertGroupState !== undefined;
  }

  private hasPersistentSessionGeneration(): boolean {
    return (
      this.store.getGroupSessionGeneration !== undefined &&
      this.store.resetGroupSession !== undefined
    );
  }

  /**
   * Whether in-memory operational state differs from defaults. Hydration failure is
   * intentionally not counted as modified state: an idle session whose hydration failed may
   * be evicted (including for capacity) and is recreated and re-hydrated on its next event,
   * which stays conservative because it cannot send while hydration is failed.
   */
  private hasModifiedOperationalState(): boolean {
    return this.adminMuted || !this.platformSendable || this.activityOverride !== undefined;
  }

  private isIdleReady(): boolean {
    return (
      !this.stopped &&
      !this.hydrating &&
      this.state === 'idle' &&
      this.activeTurn === null &&
      this.activeJudgment === null &&
      this.pendingMentions.length === 0 &&
      this.pendingContinuations.length === 0 &&
      this.pendingDeferredInbound.length === 0 &&
      (!this.behavior.dynamicTiming.enabled ||
        this.speakGate.getNextPendingFlushAtMs(this.groupId, this.platform) === null) &&
      this.pendingPersistMessages.length === 0 &&
      this.activeQueueTasks === 0 &&
      this.pendingQueueTasks === 0
    );
  }

  isIdleEvictable(): boolean {
    if (!this.isIdleReady()) {
      return false;
    }
    if (this.sessionGeneration > 0 && !this.hasPersistentSessionGeneration()) {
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
    if (this.sessionGeneration > 0 && !this.hasPersistentSessionGeneration()) {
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

  private async hydrateGroupState(): Promise<boolean> {
    if (this.stopped || this.store.getGroupState === undefined) {
      return true;
    }
    try {
      const saved = await this.store.getGroupState({
        platform: this.platform,
        groupId: this.groupId,
      });
      if (this.stopped) {
        return true;
      }
      this.groupStateHydrationFailed = false;
      this.groupStateHydrationFailedAtMs = null;
      if (saved === null) {
        this.sendable = this.computeSendable();
        return true;
      }
      if (!this.adminMutedExplicitlySet) {
        this.adminMuted = saved.adminMuted;
      }
      const savedSendabilityTimestamp = resolvePersistedSendabilityTimestamp(saved);
      if (
        !this.sendabilityExplicitlySet ||
        (savedSendabilityTimestamp !== null &&
          (this.lastSendabilityTimestamp === null ||
            savedSendabilityTimestamp > this.lastSendabilityTimestamp))
      ) {
        this.sendabilityStatus = saved.sendabilityStatus;
        this.platformSendable = saved.sendabilityStatus === 'sendable';
        this.lastSendabilityTimestamp = savedSendabilityTimestamp;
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
      this.sendable = this.computeSendable();
      if (!this.sendable) {
        this.clearPendingPlansAndTimers(
          this.adminMuted ? 'admin_muted' : `group_${this.sendabilityStatus}`,
        );
      }
      return true;
    } catch (error: unknown) {
      this.markGroupStateHydrationFailed();
      this.emitLog({
        kind: 'error',
        detail: `Failed to restore group state from Store: ${formatErrorDetail(error)}`,
        data: { phase: 'hydrate_group_state' },
      });
      return false;
    }
  }

  private async hydrateSessionGeneration(): Promise<void> {
    if (this.stopped || this.store.getGroupSessionGeneration === undefined) {
      return;
    }
    try {
      const record = await this.store.getGroupSessionGeneration({
        platform: this.platform,
        groupId: this.groupId,
      });
      if (this.stopped) {
        return;
      }
      this.sessionGeneration = Math.max(this.sessionGeneration, record.generation);
      this.sessionGenerationLoaded = true;
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Failed to restore group session generation from Store: ${formatErrorDetail(error)}`,
        data: { phase: 'hydrate_session_generation' },
      });
    }
  }

  private async resolveCurrentSessionGeneration(): Promise<number> {
    if (this.store.getGroupSessionGeneration === undefined) {
      return this.sessionGeneration;
    }
    if (this.sessionGenerationLoaded) {
      return this.sessionGeneration;
    }
    const record = await this.store.getGroupSessionGeneration({
      platform: this.platform,
      groupId: this.groupId,
    });
    this.sessionGeneration = Math.max(this.sessionGeneration, record.generation);
    this.sessionGenerationLoaded = true;
    return this.sessionGeneration;
  }

  private readSessionRecentMessages(
    limit: number,
    targetGeneration: number,
  ): Promise<ChatMessage[]> {
    if (
      (targetGeneration > 0 || this.sessionGeneration > 0) &&
      this.store.recentMessagesInSession !== undefined
    ) {
      return this.store.recentMessagesInSession({
        platform: this.platform,
        groupId: this.groupId,
        limit,
        sessionGeneration: targetGeneration,
      });
    }
    return this.store.recentMessages(this.groupId, limit, this.platform);
  }

  private readSessionMessage(
    messageId: string,
    targetGeneration: number,
  ): Promise<ChatMessage | null> {
    if (
      (targetGeneration > 0 || this.sessionGeneration > 0) &&
      this.store.getMessageInSession !== undefined
    ) {
      return this.store.getMessageInSession({
        platform: this.platform,
        groupId: this.groupId,
        messageId,
        sessionGeneration: targetGeneration,
      });
    }
    return this.store.getMessage({
      platform: this.platform,
      groupId: this.groupId,
      messageId,
    });
  }

  private matchMessageGeneration(
    message: ChatMessage | null,
    targetGeneration: number,
  ): ChatMessage | null {
    if (message === null || (message.sessionGeneration ?? 0) !== targetGeneration) {
      return null;
    }
    return message;
  }

  private createSessionScopedStore(targetGeneration: number): Pick<Store, 'getMessage'> {
    if (targetGeneration === 0 && this.sessionGeneration === 0) {
      return this.store;
    }
    if (this.store.getMessageInSession !== undefined) {
      const getMessageInSession = this.store.getMessageInSession.bind(this.store);
      return {
        getMessage: (params) =>
          getMessageInSession({
            platform: params.platform,
            groupId: params.groupId,
            messageId: params.messageId,
            sessionGeneration: targetGeneration,
          }),
      };
    }
    return {
      getMessage: async (params) => {
        const found = await this.store.getMessage(params);
        return this.matchMessageGeneration(found, targetGeneration);
      },
    };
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
      sessionGeneration: this.sessionGeneration,
      activeTurnId: this.activeTurn?.turnId ?? null,
      activePlanVersion: this.activeTurn?.planVersion ?? null,
      replanCount: this.activeTurn?.replanCount ?? 0,
      pendingSegmentsRemaining: remaining,
    };
  }

  getLastSendabilityTimestamp(): number | null {
    return this.lastSendabilityTimestamp;
  }

  handleEvent(event: AdapterEvent, options?: { readonly personaFresh?: boolean }): Promise<void> {
    if (this.stopped) {
      if (
        event.type === 'message.created' &&
        event.message.platform === this.platform &&
        event.message.groupId === this.groupId &&
        this.isRealtimeExternalMessage(event.message)
      ) {
        this.emitPreGateExit('session_stopped');
      }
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
      if (
        this.hydrating ||
        this.pendingQueuedSendabilityEvents > 0 ||
        this.hasDueGroupStateHydrationRetry()
      ) {
        this.pendingQueuedSendabilityEvents += 1;
        return this.enqueue(async () => {
          try {
            if (this.stopped) {
              return;
            }
            if (this.hasDueGroupStateHydrationRetry()) {
              await this.performGroupStateHydrationRetry();
            }
            const accepted = this.preemptOnSendabilityChanged(
              event.status,
              event.reason,
              event.timestamp,
              event.raw,
            );
            if (accepted) {
              await this.persistGroupState();
            }
          } finally {
            this.pendingQueuedSendabilityEvents -= 1;
          }
        });
      }
      const accepted = this.preemptOnSendabilityChanged(
        event.status,
        event.reason,
        event.timestamp,
        event.raw,
      );
      if (!accepted) {
        return Promise.resolve();
      }
      return this.enqueue(() => this.persistGroupState());
    }

    return this.enqueue(async () => {
      if (this.stopped) {
        if (
          event.type === 'message.created' &&
          event.message.platform === this.platform &&
          event.message.groupId === this.groupId &&
          this.isRealtimeExternalMessage(event.message)
        ) {
          this.emitPreGateExit('session_stopped');
        }
        return;
      }
      if (this.hasDueGroupStateHydrationRetry()) {
        await this.performGroupStateHydrationRetry();
      }
      await this.processAdapterEvent(event);
    }, options?.personaFresh === true);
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
    this.clearPendingContinuations();
    this.pendingDeferredInbound.length = 0;
    this.verifiedSelfDisplayNames.length = 0;
    this.speakGate.clearWindow(this.groupId, this.platform);
    this.sendScheduler.abandonGroup(this.groupId, 'session_stopped');

    if (this.activeTurn !== null) {
      this.invalidateTurnExecution(this.activeTurn, 'session_stopped', { abandonInFlight: true });
      this.activeTurn.turnTimeoutController.abort();
      this.activeTurn = null;
    }
    if (this.activeJudgment !== null) {
      this.activeJudgment.aborted = true;
      this.activeJudgment.abortController.abort('session_stopped');
      this.activeJudgment = null;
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

  private enqueue(task: () => Promise<void> | void, personaFresh = false): Promise<void> {
    this.pendingQueueTasks += 1;
    const next = this.queueTail.then(async () => {
      this.activeQueueTasks += 1;
      this.personaRefreshedForCurrentTask = personaFresh;
      try {
        await task();
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Unhandled queue error: ${formatErrorDetail(error)}`,
          data: { phase: 'queue' },
        });
      } finally {
        this.personaRefreshedForCurrentTask = false;
        this.activeQueueTasks -= 1;
        this.pendingQueueTasks -= 1;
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

  private isRealtimeExternalMessage(message: ChatMessage): boolean {
    return (
      message.isHistoryBackfill !== true &&
      !message.isSelf &&
      (this.selfUserId.length === 0 || message.sender.userId !== this.selfUserId)
    );
  }

  private classifyUnsendablePreGateReason(): PreGateExitReason {
    if (this.groupStateHydrationFailed) {
      return 'hydration_failed';
    }
    if (this.adminMuted && !this.platformSendable) {
      return 'admin_muted_and_unsendable';
    }
    if (this.adminMuted) {
      return 'admin_muted';
    }
    if (this.sendabilityStatus === 'removed') {
      return 'platform_removed';
    }
    return 'platform_muted';
  }

  private emitPreGateExit(reason: PreGateExitReason): void {
    this.emitLog({
      kind: 'pre_gate_exit',
      detail: `pre_gate_exit (${reason})`,
      data: { reason },
    });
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

  private recordVerifiedSelfDisplayName(message: ChatMessage): void {
    for (const seg of message.segments) {
      if (seg.type !== 'at') {
        continue;
      }
      const rawMention =
        typeof seg.raw === 'object' && seg.raw !== null && !Array.isArray(seg.raw)
          ? (seg.raw as Record<string, unknown>)['mention']
          : undefined;
      if (
        typeof rawMention !== 'object' ||
        rawMention === null ||
        Array.isArray(rawMention) ||
        (rawMention as Record<string, unknown>)['is_you'] !== true
      ) {
        continue;
      }
      const mentionRec = rawMention as Record<string, unknown>;
      for (const candidate of [mentionRec['member_nickname'], mentionRec['username'], seg.name]) {
        if (typeof candidate !== 'string') {
          continue;
        }
        const trimmed = candidate.trim();
        if (trimmed.length === 0) {
          continue;
        }
        const lower = trimmed.toLowerCase();
        const existingIdx = this.verifiedSelfDisplayNames.findIndex(
          (item) => item.toLowerCase() === lower,
        );
        if (existingIdx !== -1) {
          this.verifiedSelfDisplayNames.splice(existingIdx, 1);
        }
        this.verifiedSelfDisplayNames.push(trimmed);
        while (this.verifiedSelfDisplayNames.length > MAX_VERIFIED_SELF_DISPLAY_NAMES) {
          this.verifiedSelfDisplayNames.shift();
        }
      }
    }
  }

  private resolveBotNickname(): string {
    return typeof this.botNicknameSource === 'function'
      ? this.botNicknameSource()
      : this.botNicknameSource;
  }

  private resolveSelfDisplayName(): string | undefined {
    return typeof this.selfDisplayNameSource === 'function'
      ? this.selfDisplayNameSource()
      : this.selfDisplayNameSource;
  }

  private resolvePersonaAliases(): readonly string[] {
    return typeof this.personaAliasesSource === 'function'
      ? this.personaAliasesSource()
      : this.personaAliasesSource;
  }

  private resolvePersona(): Persona | undefined {
    const source = this.personaSource;
    if (source === undefined) {
      return undefined;
    }
    return typeof source === 'function' ? source() : source;
  }

  private resolveCurrentPersonaVersion(): string {
    return computePersonaVersion(this.resolvePersona() ?? DEFAULT_PERSONA);
  }

  private async refreshPersonaIfNeeded(): Promise<void> {
    if (this.personaRefreshedForCurrentTask) {
      return;
    }
    this.personaRefreshedForCurrentTask = true;
    if (this.refreshPersonaSource === undefined) {
      return;
    }
    try {
      await this.refreshPersonaSource();
    } catch {
      void 0;
    }
  }

  private getVerifiedDisplayNames(): string[] {
    const selfDisplayName = this.resolveSelfDisplayName();
    const cleanSelf = selfDisplayName?.trim();
    const includeSelfDisplayName =
      cleanSelf !== undefined &&
      cleanSelf.length > 0 &&
      (this.platform !== 'sim' || cleanSelf !== this.resolveBotNickname());
    return [...(includeSelfDisplayName ? [cleanSelf] : []), ...this.verifiedSelfDisplayNames];
  }

  private getMergedAliases(): string[] {
    return mergeBotAliases({
      manualAliases: this.behavior.aliases,
      personaAliases: this.resolvePersonaAliases(),
      verifiedDisplayNames: this.getVerifiedDisplayNames(),
    });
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

  private enqueuePendingContinuation(message: ChatMessage, threadId?: string): void {
    const existing = this.pendingContinuations.find(
      (item) => item.message.messageId === message.messageId,
    );
    if (existing !== undefined) {
      existing.message = message;
      if (threadId !== undefined) {
        existing.threadId = threadId;
      }
      return;
    }
    this.pendingContinuations.push({
      message,
      ...(threadId !== undefined ? { threadId } : {}),
    });
    const maxPending = Math.max(1, this.behavior.conversationContinuation.maxCandidatesPerGroup);
    while (this.pendingContinuations.length > maxPending) {
      this.pendingContinuations.shift();
    }
  }

  private findPendingContinuationByMessageId(
    messageId: string,
  ): PendingContinuationEntry | undefined {
    return this.pendingContinuations.find((item) => item.message.messageId === messageId);
  }

  private removePendingContinuationByMessageId(messageId: string): void {
    for (let i = this.pendingContinuations.length - 1; i >= 0; i -= 1) {
      if (this.pendingContinuations[i]?.message.messageId === messageId) {
        this.pendingContinuations.splice(i, 1);
      }
    }
  }

  private clearPendingContinuations(): void {
    this.pendingContinuations.length = 0;
  }

  private enqueuePendingDeferredInbound(message: ChatMessage): void {
    if (
      this.stopped ||
      this.isMessageKnownRecalled(message.messageId) ||
      message.recalled === true
    ) {
      return;
    }
    if (this.pendingDeferredInbound.some((item) => item.messageId === message.messageId)) {
      return;
    }
    this.pendingDeferredInbound.push(message);
    const maxDeferred = 64;
    if (this.pendingDeferredInbound.length > maxDeferred) {
      this.pendingDeferredInbound.shift();
    }
  }

  private removePendingDeferredByMessageId(messageId: string): void {
    for (let i = this.pendingDeferredInbound.length - 1; i >= 0; i -= 1) {
      if (this.pendingDeferredInbound[i]?.messageId === messageId) {
        this.pendingDeferredInbound.splice(i, 1);
      }
    }
  }

  private isContinuationEvidenceId(turn: ActiveTurn, messageId: string): boolean {
    if (!turn.isStrongContinuation && turn.isSemanticContinuation !== true) {
      return false;
    }
    if (turn.continuationQuestionMessageId === messageId) {
      return true;
    }
    if (turn.continuationAnchorMessageIds.includes(messageId)) {
      return true;
    }
    const triggerReply = resolveReplyTargetMessageId(turn.triggerMessage);
    return triggerReply !== undefined && triggerReply === messageId;
  }

  private hasRecalledContinuationEvidence(turn: ActiveTurn): boolean {
    if (!turn.isStrongContinuation && turn.isSemanticContinuation !== true) {
      return false;
    }
    if (
      turn.continuationQuestionMessageId !== undefined &&
      this.isMessageKnownRecalled(turn.continuationQuestionMessageId)
    ) {
      return true;
    }
    for (const anchorId of turn.continuationAnchorMessageIds) {
      if (this.isMessageKnownRecalled(anchorId)) {
        return true;
      }
    }
    const triggerReply = resolveReplyTargetMessageId(turn.triggerMessage);
    return triggerReply !== undefined && this.isMessageKnownRecalled(triggerReply);
  }

  private canAttemptProbeNow(nowMs: number): boolean {
    if (this.groupStateHydrationFailed) {
      return false;
    }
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
    return (
      turn.sessionGeneration === this.sessionGeneration &&
      (this.sendable || (turn.isProbeTurn && this.probeInFlight && !this.adminMuted))
    );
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
          const staleGeneration = (botMsg.sessionGeneration ?? 0) < this.sessionGeneration;
          if (staleGeneration) {
            this.removePendingPersist(botMsg.messageId);
          } else {
            const entry = this.pendingPersistMessages.find(
              (item) => item.message.messageId === botMsg.messageId,
            );
            if (entry !== undefined) {
              entry.retryExhausted = true;
            }
          }
          this.emitLog({
            kind: 'error',
            detail: staleGeneration
              ? `Failed to persist stale-generation bot sent message after ${maxAttempts} attempts: ${formatErrorDetail(error)}`
              : `Failed to persist bot sent message after ${maxAttempts} attempts (retained in memory context): ${formatErrorDetail(error)}`,
            ...(turnId !== undefined ? { turnId } : {}),
            ...(planVersion !== undefined ? { planVersion } : {}),
            data: {
              phase: 'store_bot_message',
              messageId: botMsg.messageId,
              attempts: maxAttempts,
              retainedInMemory: !staleGeneration,
            },
          });
          return;
        }
      }
    }
  }

  private loadContextWithQuotedTarget(
    limit: number,
    triggerMessage: ChatMessage,
    extraMessageIds: readonly string[] = [],
    targetGeneration?: number,
    loadMetrics?: ContextLoadIsolationMetrics,
  ): Promise<ChatMessage[]> {
    if (
      targetGeneration === undefined &&
      !this.sessionGenerationLoaded &&
      this.store.getGroupSessionGeneration !== undefined
    ) {
      return this.resolveCurrentSessionGeneration().then((resolvedGeneration) =>
        this.loadContextWithQuotedTarget(
          limit,
          triggerMessage,
          extraMessageIds,
          resolvedGeneration,
          loadMetrics,
        ),
      );
    }
    const generation = targetGeneration ?? this.sessionGeneration;
    const initialSeeds: string[] = [];
    const triggerReplyId = resolveReplyTargetMessageId(triggerMessage);
    if (triggerReplyId !== undefined && !this.isMessageKnownRecalled(triggerReplyId)) {
      initialSeeds.push(triggerReplyId);
    }
    for (const id of extraMessageIds) {
      if (id.length > 0 && !this.isMessageKnownRecalled(id)) {
        initialSeeds.push(id);
      }
    }
    if (initialSeeds.length === 0) {
      return this.loadMergedContextMessages(limit, generation, loadMetrics);
    }
    return this.loadMergedContextMessages(limit, generation, loadMetrics).then(async (recent) => {
      const existingById = new Map<string, ChatMessage>();
      for (const msg of recent) {
        existingById.set(msg.messageId, msg);
      }
      const extras: ChatMessage[] = [];
      const visited = new Set<string>([triggerMessage.messageId]);
      const queue: Array<{ id: string; depth: number }> = initialSeeds.map((id) => ({
        id,
        depth: 0,
      }));
      const maxExtraFetch = 6;
      const maxChainDepth = 3;

      while (queue.length > 0 && extras.length < maxExtraFetch) {
        const nextItem = queue.shift()!;
        const targetId = nextItem.id;
        if (visited.has(targetId) || this.isMessageKnownRecalled(targetId)) {
          continue;
        }
        visited.add(targetId);

        let resolved: ChatMessage | null = existingById.get(targetId) ?? null;
        if (resolved !== null) {
          if (resolved.recalled === true) {
            continue;
          }
        } else {
          try {
            let quoted = this.matchMessageGeneration(
              await this.readSessionMessage(targetId, generation),
              generation,
            );
            if (quoted === null) {
              const pendingMatch = this.pendingPersistMessages.find(
                (entry) =>
                  entry.message.messageId === targetId &&
                  (entry.message.sessionGeneration ?? 0) === generation,
              );
              if (pendingMatch !== undefined) {
                quoted = pendingMatch.message;
              }
            }
            if (
              quoted !== null &&
              quoted.platform === this.platform &&
              quoted.groupId === this.groupId &&
              quoted.recalled !== true &&
              !this.isMessageKnownRecalled(quoted.messageId)
            ) {
              extras.push(quoted);
              existingById.set(quoted.messageId, quoted);
              resolved = quoted;
            }
          } catch {
            void 0;
          }
        }

        if (resolved !== null && nextItem.depth + 1 < maxChainDepth) {
          const parentReplyId = resolveReplyTargetMessageId(resolved);
          if (
            parentReplyId !== undefined &&
            !visited.has(parentReplyId) &&
            !this.isMessageKnownRecalled(parentReplyId)
          ) {
            queue.push({ id: parentReplyId, depth: nextItem.depth + 1 });
          }
        }
      }
      if (extras.length === 0) {
        return recent;
      }
      const merged = [...extras, ...recent];
      merged.sort((left, right) => left.timestamp - right.timestamp);
      return merged;
    });
  }

  private collectKnownRecalledIdSet(): Set<string> {
    const recalled = new Set<string>(this.knownRecalledIds);
    for (const id of this.pendingRecallIds.keys()) {
      recalled.add(id);
    }
    return recalled;
  }

  private buildSenderDisplayNamesForKeptMentions(
    rawMessages: readonly ChatMessage[],
    keptMessages: readonly ChatMessage[],
    allowedAtUserIds?: ReadonlySet<string> | readonly string[],
  ): ReadonlyMap<string, string> | undefined {
    const keptAuthorIds = new Set<string>();
    const neededUserIds = new Set<string>();
    for (const msg of keptMessages) {
      keptAuthorIds.add(msg.sender.userId);
      for (const seg of msg.segments) {
        if (
          seg.type === 'at' &&
          seg.userId !== 'all' &&
          seg.userId !== this.selfUserId &&
          (seg.name === undefined || seg.name.trim().length === 0)
        ) {
          neededUserIds.add(seg.userId);
        }
      }
    }
    if (allowedAtUserIds !== undefined) {
      for (const uid of allowedAtUserIds) {
        if (uid.length > 0 && uid !== 'all' && uid !== this.selfUserId) {
          neededUserIds.add(uid);
        }
      }
    }
    if (neededUserIds.size === 0) {
      return undefined;
    }
    const map = new Map<string, string>();
    for (let i = rawMessages.length - 1; i >= 0; i -= 1) {
      const msg = rawMessages[i]!;
      if (msg.platform !== this.platform || msg.groupId !== this.groupId || msg.recalled === true) {
        continue;
      }
      if (!msg.isSelf && neededUserIds.has(msg.sender.userId)) {
        const key = `${this.platform}\0${msg.sender.userId}`;
        if (!map.has(key)) {
          const reliable =
            isReliableDisplayName(msg.sender.card, msg.sender.userId) ??
            isReliableDisplayName(msg.sender.nickname, msg.sender.userId);
          if (reliable !== undefined) {
            map.set(key, reliable);
          }
        }
      }
      for (const seg of msg.segments) {
        if (seg.type !== 'at' || !neededUserIds.has(seg.userId)) {
          continue;
        }
        const key = `${this.platform}\0${seg.userId}`;
        if (map.has(key)) {
          continue;
        }
        const reliableSeg = isReliableDisplayName(seg.name, seg.userId);
        if (reliableSeg !== undefined) {
          map.set(key, reliableSeg);
        }
      }
    }
    for (const keptId of keptAuthorIds) {
      if (allowedAtUserIds === undefined) {
        map.delete(`${this.platform}\0${keptId}`);
      }
    }
    return map.size > 0 ? map : undefined;
  }

  private filterSafeSessionFallbackMessages(
    rawMessages: readonly ChatMessage[],
    sessionGeneration: number,
    recalledIds: ReadonlySet<string>,
    requiredMessage?: ChatMessage,
  ): ChatMessage[] {
    const safe = rawMessages.filter(
      (msg) =>
        msg.platform === this.platform &&
        msg.groupId === this.groupId &&
        (msg.sessionGeneration ?? 0) === sessionGeneration &&
        msg.recalled !== true &&
        !recalledIds.has(msg.messageId),
    );
    if (
      requiredMessage !== undefined &&
      requiredMessage.platform === this.platform &&
      requiredMessage.groupId === this.groupId &&
      (requiredMessage.sessionGeneration ?? 0) === sessionGeneration &&
      requiredMessage.recalled !== true &&
      !recalledIds.has(requiredMessage.messageId) &&
      !safe.some((m) => m.messageId === requiredMessage.messageId)
    ) {
      safe.push(requiredMessage);
      safe.sort((a, b) => a.timestamp - b.timestamp);
    }
    return safe;
  }

  private selectContextForTurn(params: {
    readonly rawMessages: readonly ChatMessage[];
    readonly triggerMessage: ChatMessage;
    readonly sessionGeneration: number;
    readonly personaVersion: string;
    readonly anchorMessageIds?: readonly string[];
    readonly maxMessages?: number;
    readonly turnId?: number;
    readonly planVersion?: number;
  }): {
    readonly messages: readonly ChatMessage[];
    readonly pinnedMessageIds: readonly string[];
    readonly quotedTargets: readonly ChatMessage[];
    readonly usedFallback: boolean;
    readonly excludedStaleGenerationMessages: number;
    readonly excludedStalePersonaMessages: number;
  } {
    const recalledIds = this.collectKnownRecalledIdSet();
    const safeFallback = (): {
      readonly messages: readonly ChatMessage[];
      readonly pinnedMessageIds: readonly string[];
      readonly quotedTargets: readonly ChatMessage[];
      readonly usedFallback: boolean;
      readonly excludedStaleGenerationMessages: number;
      readonly excludedStalePersonaMessages: number;
    } => {
      const messages = this.filterSafeSessionFallbackMessages(
        params.rawMessages,
        params.sessionGeneration,
        recalledIds,
        params.triggerMessage,
      );
      return {
        messages,
        pinnedMessageIds: [
          params.triggerMessage.messageId,
          ...(params.anchorMessageIds ?? []),
        ].filter((id) => id.length > 0 && !recalledIds.has(id)),
        quotedTargets: [],
        usedFallback: true,
        excludedStaleGenerationMessages: countExcludedStaleGenerationMessages(params.rawMessages, {
          platform: this.platform,
          groupId: this.groupId,
          sessionGeneration: params.sessionGeneration,
          knownRecalledIds: recalledIds,
        }),
        excludedStalePersonaMessages: this.countStalePersonaSelfMessages(
          messages,
          params.personaVersion,
        ),
      };
    };

    try {
      const result = selectRelevantContextMessages(params.rawMessages, {
        platform: this.platform,
        groupId: this.groupId,
        triggerMessage: params.triggerMessage,
        sessionGeneration: params.sessionGeneration,
        nowMs: this.clock.now(),
        selfUserId: this.selfUserId,
        botAliases: this.getMergedAliases(),
        currentPersonaVersion: params.personaVersion,
        knownBotIds: this.behavior.knownBotIds,
        ...(params.anchorMessageIds !== undefined
          ? { anchorMessageIds: params.anchorMessageIds }
          : {}),
        knownRecalledIds: recalledIds,
        ...(params.maxMessages !== undefined ? { maxMessages: params.maxMessages } : {}),
      });

      const triggerExpected =
        params.triggerMessage.recalled !== true &&
        !recalledIds.has(params.triggerMessage.messageId);
      const valid =
        result.messages.length > 0 &&
        (!triggerExpected ||
          result.messages.some((m) => m.messageId === params.triggerMessage.messageId)) &&
        result.messages.every(
          (m) =>
            m.platform === this.platform &&
            m.groupId === this.groupId &&
            (m.sessionGeneration ?? 0) === params.sessionGeneration &&
            m.recalled !== true &&
            !recalledIds.has(m.messageId),
        );

      if (!valid) {
        this.emitLog({
          kind: 'warning',
          detail:
            'Time/topic context selection failed validation; falling back to session-scoped context',
          ...(params.turnId !== undefined ? { turnId: params.turnId } : {}),
          ...(params.planVersion !== undefined ? { planVersion: params.planVersion } : {}),
          data: { reason: 'context_selection_fallback' },
        });
        return safeFallback();
      }

      return {
        messages: result.messages,
        pinnedMessageIds: result.pinnedMessageIds,
        quotedTargets: result.quotedTargets,
        usedFallback: false,
        excludedStaleGenerationMessages: result.excludedStaleGenerationMessages,
        excludedStalePersonaMessages: result.excludedStalePersonaMessages,
      };
    } catch (error: unknown) {
      this.emitLog({
        kind: 'warning',
        detail: `Time/topic context selection threw (${formatErrorDetail(error)}); falling back to session-scoped context`,
        ...(params.turnId !== undefined ? { turnId: params.turnId } : {}),
        ...(params.planVersion !== undefined ? { planVersion: params.planVersion } : {}),
        data: { reason: 'context_selection_fallback' },
      });
      return safeFallback();
    }
  }

  private countStalePersonaSelfMessages(
    messages: readonly ChatMessage[],
    personaVersion: string,
  ): number {
    const staleIds = new Set<string>();
    for (const msg of messages) {
      if (msg.recalled === true) {
        continue;
      }
      const isSelf =
        msg.isSelf || (this.selfUserId.length > 0 && msg.sender.userId === this.selfUserId);
      if (
        isStaleSelfPersonaMessage(
          {
            isSelf,
            ...(msg.personaVersion !== undefined ? { personaVersion: msg.personaVersion } : {}),
          },
          personaVersion,
        )
      ) {
        staleIds.add(msg.messageId);
      }
    }
    return staleIds.size;
  }

  private selectContextForSemanticJudgment(params: {
    readonly rawMessages: readonly ChatMessage[];
    readonly windowMessages: readonly ChatMessage[];
    readonly candidateMessageIds: readonly string[];
    readonly sessionGeneration: number;
    readonly personaVersion: string;
    readonly anchorMessageIds?: readonly string[];
    readonly maxMessages?: number;
  }): readonly ChatMessage[] {
    const recalledIds = this.collectKnownRecalledIdSet();
    try {
      const selected = selectSemanticJudgeContextMessages(params.rawMessages, {
        platform: this.platform,
        groupId: this.groupId,
        windowMessages: params.windowMessages,
        candidateMessageIds: params.candidateMessageIds,
        sessionGeneration: params.sessionGeneration,
        nowMs: this.clock.now(),
        selfUserId: this.selfUserId,
        botAliases: this.getMergedAliases(),
        currentPersonaVersion: params.personaVersion,
        knownBotIds: this.behavior.knownBotIds,
        ...(params.anchorMessageIds !== undefined
          ? { anchorMessageIds: params.anchorMessageIds }
          : {}),
        knownRecalledIds: recalledIds,
        ...(params.maxMessages !== undefined ? { maxMessages: params.maxMessages } : {}),
      });
      const valid =
        selected.length > 0 &&
        params.candidateMessageIds.every((cid) => selected.some((m) => m.messageId === cid)) &&
        selected.every(
          (m) =>
            m.platform === this.platform &&
            m.groupId === this.groupId &&
            (m.sessionGeneration ?? 0) === params.sessionGeneration &&
            m.recalled !== true &&
            !recalledIds.has(m.messageId),
        );
      if (valid) {
        return selected;
      }
      this.emitLog({
        kind: 'warning',
        detail:
          'Semantic judge context selection failed validation; falling back to session-scoped context',
        data: { reason: 'semantic_context_selection_fallback' },
      });
    } catch (error: unknown) {
      this.emitLog({
        kind: 'warning',
        detail: `Semantic judge context selection threw (${formatErrorDetail(error)}); falling back to session-scoped context`,
        data: { reason: 'semantic_context_selection_fallback' },
      });
    }
    return this.filterSafeSessionFallbackMessages(
      params.rawMessages,
      params.sessionGeneration,
      recalledIds,
    );
  }

  private async loadMergedContextMessages(
    limit: number,
    targetGeneration?: number,
    loadMetrics?: ContextLoadIsolationMetrics,
  ): Promise<ChatMessage[]> {
    const generation =
      targetGeneration !== undefined
        ? targetGeneration
        : this.sessionGenerationLoaded || this.store.getGroupSessionGeneration === undefined
          ? this.sessionGeneration
          : await this.resolveCurrentSessionGeneration();
    const rawDbMessages = await this.readSessionRecentMessages(limit, generation);
    if (loadMetrics !== undefined) {
      const knownRecalledIds = this.collectKnownRecalledIdSet();
      const rawExcluded = countExcludedStaleGenerationMessages(rawDbMessages, {
        platform: this.platform,
        groupId: this.groupId,
        sessionGeneration: generation,
        knownRecalledIds,
      });
      let windowExcluded = 0;
      if (
        rawExcluded === 0 &&
        (generation > 0 || this.sessionGeneration > 0) &&
        this.store.recentMessagesInSession !== undefined
      ) {
        try {
          const rawWindow = await this.store.recentMessages(this.groupId, limit, this.platform);
          windowExcluded = countExcludedStaleGenerationMessages(rawWindow, {
            platform: this.platform,
            groupId: this.groupId,
            sessionGeneration: generation,
            knownRecalledIds,
          });
        } catch {
          windowExcluded = 0;
        }
      }
      loadMetrics.excludedStaleGenerationMessages += rawExcluded + windowExcluded;
    }
    const dbMessages = rawDbMessages.filter((msg) => (msg.sessionGeneration ?? 0) === generation);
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
          ...(msg.personaVersion !== undefined ? { personaVersion: msg.personaVersion } : {}),
          ...(msg.sessionGeneration !== undefined
            ? { sessionGeneration: msg.sessionGeneration }
            : {}),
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
      if (
        (pending.message.sessionGeneration ?? 0) === generation &&
        !this.isMessageKnownRecalled(pending.message.messageId)
      ) {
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
    this.removePendingContinuationByMessageId(messageId);
    this.removePendingDeferredByMessageId(messageId);
    this.speakGate.recordMessageRecalled(this.platform, this.groupId, messageId);

    if (this.state === 'debouncing' || this.behavior.dynamicTiming.enabled) {
      const removeRes = this.speakGate.removePendingMessage(this.platform, this.groupId, messageId);
      if (this.state === 'debouncing' && removeRes.affected) {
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

    const judgment = this.activeJudgment;
    if (judgment !== null && !judgment.aborted && judgment.relevantMessageIds.has(messageId)) {
      judgment.aborted = true;
      judgment.abortController.abort('message_recalled');
      this.activeJudgment = null;
      if (this.behavior.dynamicTiming.enabled) {
        for (const arrived of judgment.sameTopicMessagesArrived) {
          if (arrived.messageId !== messageId && !this.isMessageKnownRecalled(arrived.messageId)) {
            this.enqueuePendingDeferredInbound(arrived);
          }
        }
      }
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Semantic judgment ${judgment.judgmentId} invalidated by recalled message ${messageId}`,
        data: { reason: 'semantic_evidence_recalled', messageId },
      });
      this.transitionState('idle', 'semantic_evidence_recalled');
      this.scheduleRemainingGateWindows();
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
    const isContinuationEvidence = this.isContinuationEvidenceId(turn, messageId);
    const canReplanContext =
      !isTrigger &&
      !isContinuationEvidence &&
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

    const reason = isContinuationEvidence
      ? 'continuation_evidence_recalled'
      : triggerOrReply
        ? 'message_recalled'
        : 'context_message_recalled';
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
    raw?: unknown,
  ): boolean {
    const decision = evaluateSendabilityTransition({
      currentStatus: this.sendabilityStatus,
      currentTimestamp: this.lastSendabilityTimestamp,
      incomingStatus: status,
      incomingReason: reason,
      incomingTimestamp: timestamp,
      incomingRaw: raw,
      nowMs: this.clock.now(),
    });
    if (!decision.accepted) {
      this.emitLog({
        kind: 'sendability_changed',
        detail: `Ignored sendability status ${status} (${decision.logReason}, ts=${timestamp})`,
        data: { status: decision.logStatus, reason: decision.logReason, timestamp },
      });
      return false;
    }

    this.sendabilityExplicitlySet = true;
    this.lastSendabilityTimestamp = decision.nextTimestamp;
    this.sendabilityStatus = decision.nextStatus;
    this.platformSendable = decision.nextStatus === 'sendable';
    const nextSendable = this.computeSendable();
    this.sendable = nextSendable;

    if (this.platformSendable) {
      this.unsendableProbeAtMs = null;
      this.probeInFlight = false;
    } else {
      // Probe scheduling is kept for every accepted non-sendable status, including a removed
      // event accepted while hydration is failing. canAttemptProbeNow() blocks probes until
      // hydration recovers; afterwards the removed state follows the same existing probe
      // policy as any explicit sendability event (qqbot never probes, adminMuted blocks
      // probes, and the configured interval must elapse). Skipping probes only for
      // removed-after-recovery would change existing sendability behavior.
      this.unsendableProbeAtMs =
        this.behavior.unsendableProbeIntervalMs > 0
          ? this.clock.now() + this.behavior.unsendableProbeIntervalMs
          : null;
      this.probeInFlight = false;
    }

    this.emitLog({
      kind: 'sendability_changed',
      detail: decision.preserveMutedOnRemoval
        ? `Preserved platform muted status on removal${reason ? ` (${reason})` : ''}`
        : `Group sendability changed to ${decision.nextStatus}${reason ? ` (${reason})` : ''}`,
      ...(this.activeTurn !== null
        ? { turnId: this.activeTurn.turnId, planVersion: this.activeTurn.planVersion }
        : {}),
      data: {
        status: decision.nextStatus,
        timestamp: decision.nextTimestamp,
        ...(decision.preserveMutedOnRemoval
          ? { reason: 'platform_muted_preserved_on_removal' }
          : reason !== undefined
            ? { reason }
            : {}),
      },
    });

    if (!nextSendable) {
      this.speakGate.clearContinuationGroup(this.platform, this.groupId);
      this.clearPendingPlansAndTimers(`group_${decision.nextStatus}`);
    }
    if (status === 'removed') {
      this.verifiedSelfDisplayNames.length = 0;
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
    if (
      canDrain &&
      (this.pendingMentions.length > 0 ||
        this.pendingContinuations.length > 0 ||
        this.pendingDeferredInbound.length > 0 ||
        (this.behavior.dynamicTiming.enabled &&
          this.speakGate.getNextPendingFlushAtMs(this.groupId, this.platform) !== null))
    ) {
      void this.enqueue(async () => {
        await this.drainAndScheduleRemaining();
      });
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
    const messageToStore =
      this.store.resetGroupSession === undefined &&
      this.sessionGeneration > 0 &&
      message.sessionGeneration === undefined
        ? { ...message, sessionGeneration: this.sessionGeneration }
        : message;
    let inserted: boolean;
    let updatedExisting: boolean;
    try {
      const insertRes = await this.store.insertMessage(messageToStore);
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
      if (this.isRealtimeExternalMessage(message)) {
        this.emitPreGateExit('session_stopped');
      }
      return;
    }

    if (!inserted) {
      const realtimeExternal = this.isRealtimeExternalMessage(message);
      if (updatedExisting) {
        if (realtimeExternal) {
          this.emitPreGateExit(
            message.recalled === true ? 'recalled_before_gate' : 'updated_existing',
          );
        }
        this.contextMutationEpoch += 1;
        await this.handleMessageUpdatedInStore(message.messageId);
        return;
      }
      if (realtimeExternal && message.recalled !== true) {
        if (this.platform === 'sim') {
          this.emitLog({
            kind: 'gate_decision',
            detail: '重复推送跳过',
            data: {
              action: 'skip',
              reason: 'duplicate_message',
            },
          });
        } else {
          this.emitPreGateExit('duplicate_message');
        }
      } else if (realtimeExternal && message.recalled === true) {
        this.emitPreGateExit('recalled_before_gate');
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
      this.emitPreGateExit('session_stopped');
      return;
    }

    // Only newly-admitted real-time non-recalled non-self messages participate in gating or turns.
    if (authoritative.recalled === true || this.isMessageKnownRecalled(authoritative.messageId)) {
      this.emitPreGateExit('recalled_before_gate');
      return;
    }

    if (
      authoritative.isHistoryBackfill === true ||
      authoritative.isSelf ||
      authoritative.sender.userId === this.selfUserId
    ) {
      return;
    }

    let currentGeneration: number;
    if (this.sessionGenerationLoaded || this.store.getGroupSessionGeneration === undefined) {
      currentGeneration = this.sessionGeneration;
    } else {
      try {
        currentGeneration = await this.resolveCurrentSessionGeneration();
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Failed to resolve group session generation: ${formatErrorDetail(error)}`,
          data: { phase: 'resolve_session_generation', messageId: authoritative.messageId },
        });
        return;
      }
    }
    if ((authoritative.sessionGeneration ?? 0) < currentGeneration) {
      return;
    }

    this.recordVerifiedSelfDisplayName(authoritative);
    await this.recordMoodInboundMessage(authoritative);
    if (this.behavior.socialRelationships.enabled && this.socialRelationshipService !== undefined) {
      await this.recordSocialRelationshipInboundMessage(authoritative);
    }
    if (
      this.behavior.backgroundReflection.enabled &&
      this.backgroundReflectionService?.isEnabled() === true
    ) {
      await this.recordBackgroundReflectionInboundMessage(authoritative);
    }

    if (this.activeJudgment !== null && this.activeTurn === null) {
      await this.onInboundDuringSemanticJudgment(authoritative);
      return;
    }

    if (this.state === 'thinking' || this.state === 'typing') {
      await this.onInboundDuringActiveTurn(authoritative);
      return;
    }

    await this.evaluateGateForMessage(authoritative);
  }

  private async detectInboundAddressing(message: ChatMessage): Promise<AddressingResult> {
    try {
      return await detectAddressing({
        message,
        selfUserId: this.selfUserId,
        aliases: this.getMergedAliases(),
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.createSessionScopedStore(this.sessionGeneration),
      });
    } catch {
      return {
        strength: 'none',
        isDirectMention: false,
        hasWeakSignal: false,
        signals: [],
        ignoredAsSelf: false,
        ignoredAsKnownBot: false,
      };
    }
  }

  private async recordMoodInboundMessage(message: ChatMessage): Promise<void> {
    if (!this.behavior.moodAndEnergy.enabled) {
      return;
    }
    if (
      this.blacklistSet.has(message.sender.userId) ||
      this.speakGate.isBotSenderMessage(message)
    ) {
      return;
    }
    const addressing = await this.detectInboundAddressing(message);
    const directInteraction = addressing.isDirectMention;
    const engagedInteraction = !directInteraction && addressing.hasWeakSignal;
    this.speakGate.getMoodTracker().recordInboundMessage(this.platform, this.groupId, {
      nowMs: this.clock.now(),
      directInteraction,
      engagedInteraction,
    });
  }

  private async recordSocialRelationshipInboundMessage(message: ChatMessage): Promise<void> {
    const service = this.socialRelationshipService;
    if (
      service === undefined ||
      !this.behavior.socialRelationships.enabled ||
      this.blacklistSet.has(message.sender.userId) ||
      this.speakGate.isBotSenderMessage(message)
    ) {
      return;
    }
    try {
      const addressing = await this.detectInboundAddressing(message);
      const directInteraction = addressing.isDirectMention;
      const weakInteraction = !directInteraction && addressing.hasWeakSignal;
      const interests = (this.resolvePersona() ?? DEFAULT_PERSONA).interests;
      const sharedTopicMatched =
        matchPersonaInterests(extractPlainText(message.segments), interests).length > 0;
      if (!directInteraction && !weakInteraction && !sharedTopicMatched) {
        return;
      }
      await service.recordHumanToBotInteraction({
        platform: this.platform,
        groupId: this.groupId,
        userId: message.sender.userId,
        directInteraction,
        weakInteraction,
        sharedTopicMatched,
        ...(message.sender.isBot === true ? { isBot: true } : {}),
        nowMs: this.clock.now(),
      });
    } catch {
      // Relationship tracking must never disturb the main message pipeline.
    }
  }

  private async resolveRelationshipDirectiveForResponder(
    turn: ActiveTurn,
  ): Promise<RelationshipDirective | undefined> {
    const service = this.socialRelationshipService;
    if (service === undefined || !this.behavior.socialRelationships.enabled) {
      return undefined;
    }
    const sender = turn.triggerMessage.sender;
    if (
      sender.userId === this.selfUserId ||
      this.blacklistSet.has(sender.userId) ||
      this.speakGate.isBotSenderMessage(turn.triggerMessage)
    ) {
      return undefined;
    }
    try {
      return await service.getRelationshipDirective({
        platform: this.platform,
        groupId: this.groupId,
        userId: sender.userId,
        nowMs: this.clock.now(),
      });
    } catch {
      return undefined;
    }
  }

  private async recordSocialRelationshipOutboundReply(
    turn: ActiveTurn,
    sentTimestamp: number,
  ): Promise<void> {
    const service = this.socialRelationshipService;
    if (service === undefined || !this.behavior.socialRelationships.enabled) {
      return;
    }
    if (
      turn.isProbeTurn ||
      turn.relationshipReplyRecorded === true ||
      turn.sessionGeneration !== this.sessionGeneration
    ) {
      return;
    }
    const sender = turn.triggerMessage.sender;
    if (
      sender.userId === this.selfUserId ||
      this.blacklistSet.has(sender.userId) ||
      this.speakGate.isBotSenderMessage(turn.triggerMessage)
    ) {
      return;
    }
    turn.relationshipReplyRecorded = true;
    const interests = (this.resolvePersona() ?? DEFAULT_PERSONA).interests;
    const sharedTopicMatched =
      matchPersonaInterests(extractPlainText(turn.triggerMessage.segments), interests).length > 0;
    const nowMs = Number.isFinite(sentTimestamp) ? sentTimestamp : this.clock.now();
    try {
      await service.recordBotToHumanInteraction({
        platform: this.platform,
        groupId: this.groupId,
        targetUserId: sender.userId,
        sharedTopicMatched,
        countSharedTopic: false,
        ...(sender.isBot === true ? { isBot: true } : {}),
        nowMs,
      });
    } catch {
      // Relationship tracking must never disturb delivery confirmation.
    }
  }

  private async recordBackgroundReflectionInboundMessage(message: ChatMessage): Promise<void> {
    const service = this.backgroundReflectionService;
    if (service === undefined || !service.isEnabled()) {
      return;
    }
    if (
      message.recalled === true ||
      message.isSelf === true ||
      message.sender.userId === this.selfUserId ||
      message.sender.isBot === true ||
      this.blacklistSet.has(message.sender.userId) ||
      this.behavior.knownBotIds.includes(message.sender.userId) ||
      this.speakGate.isBotSenderMessage(message)
    ) {
      return;
    }
    try {
      const addressing = await this.detectInboundAddressing(message);
      const directInteraction = addressing.isDirectMention;
      const engagedInteraction = !directInteraction && addressing.hasWeakSignal;
      service.recordInboundMessage({
        platform: this.platform,
        groupId: this.groupId,
        directInteraction,
        engagedInteraction,
        text: extractPlainText(message.segments),
        nowMs: this.clock.now(),
      });
    } catch {
      // Reflection signals must never disturb the main message pipeline.
    }
  }

  private async loadReflectionSuggestionsForTurn(): Promise<readonly string[] | undefined> {
    const service = this.backgroundReflectionService;
    if (service === undefined || !service.isEnabled()) {
      return undefined;
    }
    try {
      const suggestions = await service.getSuggestionsForTurn({
        platform: this.platform,
        groupId: this.groupId,
        nowMs: this.clock.now(),
      });
      return suggestions.length > 0 ? suggestions : undefined;
    } catch {
      return undefined;
    }
  }

  private recordBackgroundReflectionOutboundReply(turn: ActiveTurn, sentTimestamp: number): void {
    const service = this.backgroundReflectionService;
    if (service === undefined || !service.isEnabled()) {
      return;
    }
    if (
      turn.isProbeTurn ||
      turn.reflectionOutboundRecorded === true ||
      turn.sessionGeneration !== this.sessionGeneration
    ) {
      return;
    }
    turn.reflectionOutboundRecorded = true;
    const isSpontaneous =
      !turn.isDirectMention && !turn.isStrongContinuation && turn.isSemanticContinuation !== true;
    const nowMs = Number.isFinite(sentTimestamp) ? sentTimestamp : this.clock.now();
    try {
      service.recordBotOutbound({
        platform: this.platform,
        groupId: this.groupId,
        isSpontaneous,
        nowMs,
      });
    } catch {
      // Reflection signals must never disturb delivery confirmation.
    }
  }

  private resolveReflectionTurnErrorKind(outcome: string): string | undefined {
    if (outcome === 'llm_error') {
      return 'llm_error';
    }
    if (
      outcome === 'invalid_output' ||
      outcome === 'parse_error' ||
      outcome === 'invalid_action' ||
      outcome === 'empty_output' ||
      outcome === 'plain_text_ignored' ||
      outcome === 'conflicting_actions' ||
      outcome === 'truncated' ||
      outcome === 'refused' ||
      outcome === 'policy_rejected'
    ) {
      return 'invalid_output';
    }
    return undefined;
  }

  private recordBackgroundReflectionTurnError(turn: ActiveTurn, errorKind: string): void {
    const service = this.backgroundReflectionService;
    if (service === undefined || !service.isEnabled()) {
      return;
    }
    if (turn.reflectionErrorRecorded === true) {
      return;
    }
    turn.reflectionErrorRecorded = true;
    try {
      service.recordTurnError({
        platform: this.platform,
        groupId: this.groupId,
        errorKind,
        nowMs: this.clock.now(),
      });
    } catch {
      // Reflection signals must never disturb the main turn flow.
    }
  }

  private resolveMoodDirectiveForResponder(nowMs: number): MoodDirective | undefined {
    if (!this.behavior.moodAndEnergy.enabled) {
      return undefined;
    }
    return this.speakGate
      .getMoodTracker()
      .evaluateMoodAdjustment(this.platform, this.groupId, nowMs).directive;
  }

  private recordMoodBotReply(turn: ActiveTurn, sentTimestamp: number): void {
    if (!this.behavior.moodAndEnergy.enabled) {
      return;
    }
    if (
      turn.isProbeTurn ||
      turn.moodReplyRecorded === true ||
      turn.sessionGeneration !== this.sessionGeneration
    ) {
      return;
    }
    turn.moodReplyRecorded = true;
    const isSpontaneous =
      !turn.isDirectMention && !turn.isStrongContinuation && turn.isSemanticContinuation !== true;
    const nowMs = Number.isFinite(sentTimestamp) ? sentTimestamp : this.clock.now();
    this.speakGate.getMoodTracker().recordBotReply(this.platform, this.groupId, {
      nowMs,
      isSpontaneous,
    });
  }

  private async evaluateGateForMessage(message: ChatMessage): Promise<void> {
    if (this.stopped) {
      this.emitPreGateExit('session_stopped');
      return;
    }

    await this.refreshPersonaIfNeeded();
    if (this.stopped) {
      this.emitPreGateExit('session_stopped');
      return;
    }

    if (this.isMessageKnownRecalled(message.messageId) || message.recalled === true) {
      this.emitPreGateExit('recalled_before_gate');
      return;
    }

    const nowMs = this.clock.now();
    const probeEligible = this.canAttemptProbeNow(nowMs);
    const effectiveSendable = this.sendable || probeEligible;

    if (!effectiveSendable) {
      this.emitPreGateExit(this.classifyUnsendablePreGateReason());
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
    if (this.stopped) {
      this.emitPreGateExit('session_stopped');
      return;
    }
    if (!this.sendable && !this.canAttemptProbeNow(this.clock.now())) {
      this.emitPreGateExit(this.classifyUnsendablePreGateReason());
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

    let currentGeneration: number;
    if (this.sessionGenerationLoaded || this.store.getGroupSessionGeneration === undefined) {
      currentGeneration = this.sessionGeneration;
    } else {
      try {
        currentGeneration = await this.resolveCurrentSessionGeneration();
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Failed to resolve group session generation before gate: ${formatErrorDetail(error)}`,
          data: { phase: 'gate_session_generation', messageId: message.messageId },
        });
        return;
      }
    }
    if ((message.sessionGeneration ?? 0) < currentGeneration) {
      return;
    }

    let decision: GateDecision;
    try {
      const extraAliases = this.getVerifiedDisplayNames();
      decision = await this.speakGate.evaluateMessage({
        message,
        inserted: true,
        ...(extraAliases.length > 0 ? { extraAliases } : {}),
        groupSendable: effectiveSendable,
        budgetExhausted: budgetFlags.budgetExhausted,
        mentionBudgetExhausted: budgetFlags.mentionBudgetExhausted,
        ...(this.activityOverride !== undefined ? { activityOverride: this.activityOverride } : {}),
        ...(this.activeTurn?.topicKey !== undefined
          ? { activeTurnTopicKey: this.activeTurn.topicKey }
          : {}),
        sessionGeneration: currentGeneration,
        signal: this.stopAbortController.signal,
        canProceed: () =>
          !this.stopped &&
          this.sessionGeneration === currentGeneration &&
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
        ...(decision.topicKey !== undefined ? { topicKey: decision.topicKey } : {}),
        ...(decision.scenario !== undefined ? { scenario: decision.scenario } : {}),
        ...participationLogFields(decision),
        ...(decision.continuation !== undefined
          ? {
              continuationStatus: decision.continuation.status,
              ...(decision.continuation.evidence !== undefined
                ? { continuationEvidence: decision.continuation.evidence }
                : {}),
              ...(decision.continuation.candidateReason !== undefined
                ? { continuationCandidateReason: decision.continuation.candidateReason }
                : {}),
              ...(decision.continuation.threadId !== undefined
                ? { continuationThreadId: decision.continuation.threadId }
                : {}),
            }
          : {}),
      },
    });

    if (this.stopped || this.sessionGeneration !== currentGeneration) {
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
      const earliestDynamic = this.behavior.dynamicTiming.enabled
        ? this.speakGate.getNextPendingFlushAtMs(this.groupId, this.platform)
        : null;
      const flushAtMs =
        earliestDynamic ?? decision.flushAtMs ?? this.clock.now() + (decision.delayMs ?? 0);
      this.scheduleDebounceTimer(flushAtMs);
      return;
    }

    if (decision.action === 'judge') {
      this.cancelDebounceTimer();
      this.cancelCooldownTimer();
      await this.startSemanticJudgment(decision);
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
      decision.hasUnansweredQuestion === true,
      decision.hasAnsweredQuestion === true,
      decision.hasWeakSignal === true || decision.addressing?.hasWeakSignal === true,
      !isDirectMention && decision.reason === 'strong_continuation'
        ? decision.continuation
        : undefined,
      false,
      decision.topicKey,
      undefined,
      decision.optionalParticipationRoll,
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
    const flushGeneration = this.sessionGeneration;
    const nowMs = this.clock.now();
    const probeEligible = this.canAttemptProbeNow(nowMs);
    const effectiveSendable = this.sendable || probeEligible;

    if (this.stopped || !effectiveSendable) {
      this.speakGate.clearWindow(this.groupId, this.platform);
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    await this.refreshPersonaIfNeeded();
    if (this.stopped || this.sessionGeneration !== flushGeneration) {
      this.speakGate.clearWindow(this.groupId, this.platform);
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    if (this.behavior.dynamicTiming.enabled) {
      const pendingWindows = this.speakGate.getPendingTopicWindows(this.groupId, this.platform);
      const dueCandidate =
        pendingWindows.find((w) => w.debounceUntilMs <= nowMs) ?? pendingWindows[0];
      if (dueCandidate === undefined) {
        this.transitionState('idle', 'no_pending_window');
        await this.drainAndScheduleRemaining();
        return;
      }
      if (!this.hasValidSendCredential(dueCandidate.triggerMessage.messageId)) {
        this.speakGate.flushWindow(this.groupId, {
          platform: this.platform,
          ...(dueCandidate.topicKey !== undefined ? { topicKey: dueCandidate.topicKey } : {}),
        });
        this.emitLog({
          kind: 'gate_decision',
          detail: 'Window flush skipped (invalid_passive_token)',
          data: { action: 'skip', reason: 'invalid_passive_token' },
        });
        this.transitionState('idle', 'invalid_passive_token');
        await this.drainAndScheduleRemaining();
        return;
      }
    } else {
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
    if (this.stopped || this.sessionGeneration !== flushGeneration) {
      return;
    }

    const budgetFlags = await this.getBudgetFlags();
    if (this.stopped || this.sessionGeneration !== flushGeneration) {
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

    const decision = this.behavior.dynamicTiming.enabled
      ? this.speakGate.flushNextReadyWindow(this.groupId, {
          platform: this.platform,
          groupSendable: stillSendable,
          budgetExhausted: budgetFlags.budgetExhausted,
          mentionBudgetExhausted: budgetFlags.mentionBudgetExhausted,
          ...(this.activityOverride !== undefined
            ? { activityOverride: this.activityOverride }
            : {}),
        })
      : this.speakGate.flushWindow(this.groupId, {
          platform: this.platform,
          groupSendable: stillSendable,
          budgetExhausted: budgetFlags.budgetExhausted,
          mentionBudgetExhausted: budgetFlags.mentionBudgetExhausted,
          ...(this.activityOverride !== undefined
            ? { activityOverride: this.activityOverride }
            : {}),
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
        ...(decision.topicKey !== undefined ? { topicKey: decision.topicKey } : {}),
        ...(decision.scenario !== undefined ? { scenario: decision.scenario } : {}),
        ...participationLogFields(decision),
        ...(decision.triggerMessage !== undefined
          ? { triggerMessageId: decision.triggerMessage.messageId }
          : {}),
        ...(decision.continuation !== undefined
          ? {
              continuationStatus: decision.continuation.status,
              ...(decision.continuation.evidence !== undefined
                ? { continuationEvidence: decision.continuation.evidence }
                : {}),
              ...(decision.continuation.candidateReason !== undefined
                ? { continuationCandidateReason: decision.continuation.candidateReason }
                : {}),
              ...(decision.continuation.threadId !== undefined
                ? { continuationThreadId: decision.continuation.threadId }
                : {}),
            }
          : {}),
      },
    });

    if (this.stopped || (!this.sendable && !this.canAttemptProbeNow(this.clock.now()))) {
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    if (decision.action === 'judge') {
      await this.startSemanticJudgment(decision);
      return;
    }

    if (decision.action !== 'respond_now' || decision.triggerMessage === undefined) {
      this.transitionState('idle', decision.reason);
      await this.drainAndScheduleRemaining();
      return;
    }

    // Re-read authoritative message revision & re-verify addressing from Store before starting turn.
    let triggerMsg = decision.triggerMessage;
    try {
      const stored = this.matchMessageGeneration(
        await this.readSessionMessage(triggerMsg.messageId, flushGeneration),
        flushGeneration,
      );
      if (stored === null) {
        if (this.store.getMessageInSession !== undefined) {
          this.transitionState('idle', 'session_reset');
          return;
        }
      } else {
        triggerMsg = stored;
      }
    } catch {
      if (this.store.getMessageInSession !== undefined) {
        this.transitionState('idle', 'store_error');
        return;
      }
    }

    if (
      this.stopped ||
      this.sessionGeneration !== flushGeneration ||
      triggerMsg.recalled === true ||
      this.isMessageKnownRecalled(triggerMsg.messageId)
    ) {
      this.transitionState('idle', 'trigger_recalled');
      await this.drainAndScheduleRemaining();
      return;
    }

    let freshAddressing = decision.addressing;
    try {
      freshAddressing = await detectAddressing({
        message: triggerMsg,
        selfUserId: this.selfUserId,
        aliases: this.getMergedAliases(),
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.createSessionScopedStore(flushGeneration),
      });
    } catch {
      // Keep prior addressing if detection failed transiently.
    }

    if (this.stopped || this.sessionGeneration !== flushGeneration) {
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
      await this.drainAndScheduleRemaining();
      return;
    }

    const isDirectMention = freshAddressing?.isDirectMention === true;
    const continuation =
      !isDirectMention && decision.reason === 'strong_continuation'
        ? decision.continuation
        : undefined;
    if (continuation !== undefined) {
      const evidenceRecalled =
        (continuation.questionMessageId !== undefined &&
          this.isMessageKnownRecalled(continuation.questionMessageId)) ||
        (continuation.anchorMessageIds?.some((id) => this.isMessageKnownRecalled(id)) ?? false) ||
        (() => {
          const replyId = resolveReplyTargetMessageId(triggerMsg);
          return replyId !== undefined && this.isMessageKnownRecalled(replyId);
        })();
      if (evidenceRecalled) {
        this.transitionState('idle', 'continuation_evidence_recalled');
        await this.drainAndScheduleRemaining();
        return;
      }
    }
    await this.startNewTurn(
      triggerMsg,
      isDirectMention,
      isProbe,
      decision.quotaConsumed === true && decision.triggerMessage.messageId === triggerMsg.messageId,
      decision.hasUnansweredQuestion === true,
      decision.hasAnsweredQuestion === true,
      decision.hasWeakSignal === true || freshAddressing?.hasWeakSignal === true,
      continuation,
      false,
      decision.topicKey,
      undefined,
      decision.optionalParticipationRoll,
    );
  }

  private async onInboundDuringSemanticJudgment(message: ChatMessage): Promise<void> {
    const judgment = this.activeJudgment;
    if (
      judgment === null ||
      judgment.aborted ||
      this.stopped ||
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
        aliases: this.getMergedAliases(),
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.createSessionScopedStore(judgment.sessionGeneration),
      });
    } catch {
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
      this.isMessageKnownRecalled(message.messageId) ||
      (!this.sendable && !this.canAttemptProbeNow(this.clock.now()))
    ) {
      return;
    }

    if (this.activeJudgment?.judgmentId !== judgment.judgmentId || judgment.aborted) {
      if (this.activeTurn !== null) {
        await this.onInboundDuringActiveTurn(message);
        return;
      }
      if (this.activeJudgment === null && !this.isBusyOrDebouncing()) {
        await this.evaluateGateForMessage(message);
      }
      return;
    }

    if (isBotSender && !addressing.isDirectMention) {
      return;
    }

    const groupKey = `${this.platform}:${this.groupId}`;
    this.speakGate.getActivityTracker().recordInboundMessage(groupKey, this.clock.now());

    if (addressing.isDirectMention) {
      if (this.behavior.dynamicTiming.enabled) {
        const relation = classifyInboundRelativeToTurn({
          message,
          addressing,
          ...(judgment.topicKey !== undefined ? { turnTopicKey: judgment.topicKey } : {}),
          turnTriggerMessage: judgment.primaryTriggerMessage,
          turnParticipantIds: judgment.participantIds,
          turnTopicMessageIds: judgment.relevantMessageIds,
          topicTracker: this.speakGate.getTopicTracker(),
          selfUserId: this.selfUserId,
          isHumanQuestion: false,
          isNonAnswer: false,
        });
        if (relation === 'other_topic') {
          this.enqueuePendingMention(message, addressing);
          return;
        }
      }
      judgment.aborted = true;
      judgment.abortController.abort('preempted_by_direct_mention');
      this.activeJudgment = null;
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Semantic judgment ${judgment.judgmentId} preempted by direct mention ${message.messageId}`,
        data: { reason: 'preempted_by_direct_mention', messageId: message.messageId },
      });
      this.transitionState('idle', 'preempted_by_direct_mention');
      await this.evaluateGateForMessage(message);
      if (
        !this.stopped &&
        this.sendable &&
        this.activeTurn === null &&
        this.activeJudgment === null &&
        !this.isBusyOrDebouncing()
      ) {
        await this.drainAndScheduleRemaining();
      }
      return;
    }

    if (this.behavior.dynamicTiming.enabled && !isBotSender) {
      const isNonAnswer = isPureNonAnswerMessage(message);
      const isHumanQ = isHumanQuestionMessage(message, this.selfUserId, this.behavior.knownBotIds);
      const relation = classifyInboundRelativeToTurn({
        message,
        addressing,
        ...(judgment.topicKey !== undefined ? { turnTopicKey: judgment.topicKey } : {}),
        turnTriggerMessage: judgment.primaryTriggerMessage,
        turnParticipantIds: judgment.participantIds,
        turnTopicMessageIds: judgment.relevantMessageIds,
        topicTracker: this.speakGate.getTopicTracker(),
        selfUserId: this.selfUserId,
        isHumanQuestion: isHumanQ,
        isNonAnswer,
      });
      if (relation === 'same_topic' || relation === 'ambiguous_for_topic') {
        if (relation === 'same_topic') {
          judgment.participantIds.add(message.sender.userId);
        }
        judgment.sameTopicMessagesArrived.push(message);
      } else if (relation === 'other_topic') {
        this.enqueuePendingDeferredInbound(message);
      }
      return;
    }

    if (this.behavior.conversationContinuation.enabled || this.behavior.semanticJudgment.enabled) {
      const cont = this.behavior.conversationContinuation.enabled
        ? this.speakGate.peekContinuation(message, addressing)
        : undefined;
      if (cont?.status === 'strong') {
        this.enqueuePendingContinuation(message, cont.threadId);
      } else if (
        this.behavior.semanticJudgment.enabled &&
        !isBotSender &&
        this.speakGate.isSemanticJudgmentCandidate(message, addressing, cont)
      ) {
        this.enqueuePendingContinuation(message, cont?.threadId);
      }
    }
  }

  private async startSemanticJudgment(decision: GateDecision): Promise<void> {
    const primaryTrigger = decision.triggerMessage;
    if (this.stopped || primaryTrigger === undefined) {
      this.transitionState('idle', 'semantic_no_trigger');
      await this.drainAndScheduleRemaining();
      return;
    }

    const nowMs = this.clock.now();
    const isProbe = !this.sendable && this.canAttemptProbeNow(nowMs);
    if (!this.sendable && !isProbe) {
      this.transitionState('idle', 'stopped_or_unsendable');
      return;
    }

    if (this.semanticJudge === undefined || !this.semanticJudge.isEnabled()) {
      this.emitLog({
        kind: 'gate_decision',
        detail: 'Semantic judgment skipped (semantic_judgment_unavailable)',
        data: { action: 'skip', reason: 'semantic_judgment_unavailable' },
      });
      this.transitionState('idle', 'semantic_judgment_unavailable');
      await this.drainPendingMentions();
      await this.drainPendingContinuations();
      return;
    }

    const windowMessages = (decision.windowMessages ?? [primaryTrigger]).filter(
      (msg) => msg.recalled !== true && !this.isMessageKnownRecalled(msg.messageId),
    );
    const candidateIds = (decision.candidateMessageIds ?? [primaryTrigger.messageId]).filter(
      (id) => !this.isMessageKnownRecalled(id),
    );
    if (windowMessages.length === 0 || candidateIds.length === 0) {
      this.transitionState('idle', 'semantic_evidence_recalled');
      await this.drainPendingMentions();
      await this.drainPendingContinuations();
      return;
    }

    if (!this.hasValidSendCredential(primaryTrigger.messageId)) {
      this.emitLog({
        kind: 'gate_decision',
        detail: 'Semantic judgment skipped (invalid_passive_token)',
        data: {
          action: 'skip',
          reason: 'invalid_passive_token',
          messageId: primaryTrigger.messageId,
        },
      });
      this.transitionState('idle', 'invalid_passive_token');
      return;
    }

    if (await this.isDailySendLimitExhausted()) {
      this.emitLog({
        kind: 'gate_decision',
        detail: 'Semantic judgment skipped (daily_send_limit_reached)',
        data: { action: 'skip', reason: 'daily_send_limit_reached' },
      });
      this.transitionState('idle', 'daily_send_limit_reached');
      return;
    }

    const budgetFlags = await this.getBudgetFlags();
    if (this.stopped) {
      return;
    }
    if (budgetFlags.budgetExhausted) {
      this.emitLog({
        kind: 'gate_decision',
        detail: 'Semantic judgment skipped (budget_exhausted)',
        data: { action: 'skip', reason: 'budget_exhausted' },
      });
      this.transitionState('idle', 'budget_exhausted');
      await this.drainPendingMentions();
      await this.drainPendingContinuations();
      return;
    }

    const candidateThreads = (decision.semanticThreads ?? []).filter(
      (t) =>
        !this.isMessageKnownRecalled(t.questionMessageId) &&
        !t.anchorMessageIds.some((aid) => this.isMessageKnownRecalled(aid)),
    );
    const extraThreadIds: string[] = [];
    for (const thread of candidateThreads) {
      extraThreadIds.push(thread.questionMessageId, ...thread.anchorMessageIds);
    }
    for (const wm of windowMessages) {
      const replyTarget = resolveReplyTargetMessageId(wm);
      if (replyTarget !== undefined) {
        extraThreadIds.push(replyTarget);
      }
    }

    const contextLimit = Math.max(
      this.behavior.contextMessages,
      this.behavior.semanticJudgment.maxContextMessages,
    );
    let judgmentSessionGeneration: number;
    if (this.sessionGenerationLoaded || this.store.getGroupSessionGeneration === undefined) {
      judgmentSessionGeneration = this.sessionGeneration;
    } else {
      try {
        judgmentSessionGeneration = await this.resolveCurrentSessionGeneration();
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Failed to resolve group session generation before semantic judgment: ${formatErrorDetail(error)}`,
          data: { phase: 'semantic_session_generation' },
        });
        this.transitionState('idle', 'semantic_store_error');
        return;
      }
    }
    const epochBeforeRead = this.contextMutationEpoch;
    let contextMessages: ChatMessage[];
    try {
      contextMessages = await this.loadContextWithQuotedTarget(
        contextLimit,
        primaryTrigger,
        extraThreadIds,
        judgmentSessionGeneration,
      );
    } catch (error: unknown) {
      this.emitLog({
        kind: 'error',
        detail: `Store.recentMessages failed before semantic judgment: ${formatErrorDetail(error)}`,
        data: { phase: 'semantic_load_context' },
      });
      this.transitionState('idle', 'semantic_store_error');
      await this.drainPendingMentions();
      await this.drainPendingContinuations();
      return;
    }

    if (
      this.contextMutationEpoch !== epochBeforeRead &&
      !this.stopped &&
      this.sessionGeneration === judgmentSessionGeneration &&
      this.activeTurn === null &&
      this.activeJudgment === null
    ) {
      try {
        contextMessages = await this.loadContextWithQuotedTarget(
          contextLimit,
          primaryTrigger,
          extraThreadIds,
          judgmentSessionGeneration,
        );
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Store.recentMessages failed after mutation before semantic judgment: ${formatErrorDetail(error)}`,
          data: { phase: 'semantic_load_context_refresh' },
        });
        this.transitionState('idle', 'semantic_store_error');
        await this.drainPendingMentions();
        await this.drainPendingContinuations();
        return;
      }
    }

    if (
      this.stopped ||
      this.sessionGeneration !== judgmentSessionGeneration ||
      this.activeTurn !== null ||
      this.activeJudgment !== null ||
      (!this.sendable && !this.canAttemptProbeNow(this.clock.now()))
    ) {
      return;
    }

    const remainingWindowMessages = windowMessages.filter(
      (wm) => wm.recalled !== true && !this.isMessageKnownRecalled(wm.messageId),
    );
    const remainingCandidateIds = candidateIds.filter((id) => !this.isMessageKnownRecalled(id));
    if (remainingWindowMessages.length === 0 || remainingCandidateIds.length === 0) {
      this.transitionState('idle', 'semantic_evidence_recalled');
      await this.drainAndScheduleRemaining();
      return;
    }

    const selfDisplayName = this.resolveSelfDisplayName();
    const botAliases = this.getMergedAliases();
    const currentPersonaVersion = this.resolveCurrentPersonaVersion();
    const selectedJudgeContext = this.selectContextForSemanticJudgment({
      rawMessages: contextMessages,
      windowMessages: remainingWindowMessages,
      candidateMessageIds: remainingCandidateIds,
      sessionGeneration: judgmentSessionGeneration,
      personaVersion: currentPersonaVersion,
      anchorMessageIds: extraThreadIds,
      maxMessages: contextLimit,
    });

    const relevantMessageIds = new Set<string>(remainingCandidateIds);
    for (const wm of remainingWindowMessages) {
      relevantMessageIds.add(wm.messageId);
    }
    for (const cm of selectedJudgeContext) {
      if (cm.recalled !== true && !this.isMessageKnownRecalled(cm.messageId)) {
        relevantMessageIds.add(cm.messageId);
      }
    }
    for (const thread of candidateThreads) {
      if (
        this.isMessageKnownRecalled(thread.questionMessageId) ||
        thread.anchorMessageIds.some((aid) => this.isMessageKnownRecalled(aid))
      ) {
        this.transitionState('idle', 'semantic_evidence_recalled');
        await this.drainPendingMentions();
        await this.drainPendingContinuations();
        return;
      }
      relevantMessageIds.add(thread.questionMessageId);
      for (const aid of thread.anchorMessageIds) {
        relevantMessageIds.add(aid);
      }
    }

    const judgmentId = this.nextJudgmentId + 1;
    this.nextJudgmentId = judgmentId;
    const abortController = new AbortController();
    const participantIds = new Set<string>();
    for (const wm of remainingWindowMessages) {
      if (!wm.isSelf && wm.sender.userId !== this.selfUserId) {
        participantIds.add(wm.sender.userId);
      }
    }
    const judgment: ActiveSemanticJudgment = {
      judgmentId,
      sessionGeneration: judgmentSessionGeneration,
      abortController,
      relevantMessageIds,
      candidateThreads,
      primaryTriggerMessage: primaryTrigger,
      isProbe,
      aborted: false,
      ...(decision.topicKey !== undefined ? { topicKey: decision.topicKey } : {}),
      hasWaitedBefore: decision.hasWaitedBefore === true,
      windowMessages: remainingWindowMessages,
      participantIds,
      sameTopicMessagesArrived: [],
    };
    this.activeJudgment = judgment;
    this.transitionState('thinking', 'semantic_judgment');

    const combinedSignal = AbortSignal.any([
      this.stopAbortController.signal,
      abortController.signal,
    ]);
    const addressingByMessageId = decision.addressingByMessageId;

    void this.semanticJudge
      .judge({
        platform: this.platform,
        groupId: this.groupId,
        selfUserId: this.selfUserId,
        botName:
          selfDisplayName !== undefined && selfDisplayName.trim().length > 0
            ? selfDisplayName.trim()
            : this.resolveBotNickname(),
        botAliases,
        currentPersonaVersion,
        sessionGeneration: judgmentSessionGeneration,
        contextMessages: selectedJudgeContext,
        windowMessages: remainingWindowMessages,
        candidateMessageIds: remainingCandidateIds,
        ...(addressingByMessageId !== undefined ? { addressingByMessageId } : {}),
        ...(candidateThreads.length > 0 ? { openThreads: candidateThreads } : {}),
        ...(decision.hasWaitedBefore === true ? { hasWaitedBefore: true } : {}),
        signal: combinedSignal,
      })
      .then((result) =>
        this.enqueue(() => this.onSemanticJudgmentCompleted(judgmentId, judgment, result)),
      )
      .catch(() =>
        this.enqueue(() =>
          this.onSemanticJudgmentCompleted(judgmentId, judgment, {
            ok: false,
            shouldRespondNow: false,
            failureReason: 'llm_error',
            llmCalled: false,
            windowMessageCount: remainingWindowMessages.length,
            candidateMessageCount: remainingCandidateIds.length,
          }),
        ),
      );
  }

  private async onSemanticJudgmentCompleted(
    judgmentId: number,
    judgment: ActiveSemanticJudgment,
    result: SemanticJudgeResult,
  ): Promise<void> {
    if (
      this.stopped ||
      this.state !== 'thinking' ||
      this.activeJudgment?.judgmentId !== judgmentId ||
      judgment.aborted ||
      judgment.sessionGeneration !== this.sessionGeneration
    ) {
      return;
    }

    this.activeJudgment = null;
    let socialTrigger: SocialDecisionTrigger | null = null;
    let socialResult: SocialDecisionResult | null = null;

    const logSemanticResult = (
      action: 'respond_now' | 'skip',
      reason: string,
      triggerMessageId?: string,
    ): void => {
      this.emitLog({
        kind: 'gate_decision',
        detail: `Semantic judgment decided ${action} (${reason})`,
        data: {
          action,
          reason,
          semanticJudgment: true,
          llmCalled: result.llmCalled,
          windowMessageCount: result.windowMessageCount,
          candidateMessageCount: result.candidateMessageCount,
          ...(result.settledTokens !== undefined ? { settledTokens: result.settledTokens } : {}),
          ...(result.usage !== undefined ? { usage: result.usage } : {}),
          ...(result.errorCategory !== undefined ? { errorCategory: result.errorCategory } : {}),
          ...(result.output !== undefined
            ? {
                semanticTarget: result.output.target,
                semanticTopicRelation: result.output.topicRelation,
                semanticEvidenceStrength: result.output.evidenceStrength,
                semanticIntent: result.output.intent,
                semanticDecision: result.output.decision,
              }
            : {}),
          ...(socialTrigger !== null ? { socialDecisionTrigger: socialTrigger } : {}),
          ...(socialResult !== null
            ? {
                socialDecisionOk: socialResult.ok,
                socialDecisionLlmCalled: socialResult.llmCalled,
                socialDecisionCached: socialResult.cached,
                ...(socialResult.output !== undefined
                  ? {
                      socialDecisionShouldParticipate: socialResult.output.shouldParticipate,
                      socialDecisionAction: socialResult.output.action,
                    }
                  : {}),
                ...(socialResult.failureReason !== undefined
                  ? { socialDecisionFailureReason: socialResult.failureReason }
                  : {}),
              }
            : {}),
          ...(triggerMessageId !== undefined ? { triggerMessageId } : {}),
        },
      });
    };

    const finishIdle = async (reason: string): Promise<void> => {
      this.transitionState('idle', reason);
      await this.drainAndScheduleRemaining();
    };

    if (this.behavior.socialDecision.enabled && result.ok && result.output !== undefined) {
      const trigger = socialDecisionTriggerForSemanticOutput(result.output);
      if (trigger !== null) {
        socialTrigger = trigger;
        const triggerMessage = result.resolvedTriggerMessage ?? judgment.primaryTriggerMessage;
        try {
          socialResult = await this.speakGate.evaluateSocialDecision({
            platform: this.platform,
            groupId: this.groupId,
            messageId: triggerMessage.messageId,
            selfUserId: this.selfUserId,
            botName: this.resolveSelfDisplayName() ?? this.resolveBotNickname(),
            trigger,
            triggerMessage,
            contextMessages: [...judgment.windowMessages, ...judgment.sameTopicMessagesArrived],
            semanticOutput: result.output,
            signal: this.stopAbortController.signal,
          });
        } catch {
          socialResult = null;
        }
        if (this.stopped || judgment.sessionGeneration !== this.sessionGeneration) {
          return;
        }
      }
    }
    const effectiveOutcome = applySocialDecisionToSemanticOutcome(result, socialResult);

    if (effectiveOutcome.action === 'silent') {
      logSemanticResult('skip', 'social_silent', judgment.primaryTriggerMessage.messageId);
      await finishIdle('social_silent');
      return;
    }

    if (this.behavior.dynamicTiming.enabled && effectiveOutcome.shouldWait) {
      const waitTarget = result.resolvedTriggerMessage ?? judgment.primaryTriggerMessage;
      const topicKey =
        judgment.topicKey ??
        this.speakGate
          .getTopicTracker()
          .getTopicKeyForMessage(this.platform, this.groupId, waitTarget.messageId) ??
        `msg:${waitTarget.messageId}`;
      const mergedMsgs: ChatMessage[] = [];
      const seenWaitIds = new Set<string>();
      for (const m of [...judgment.windowMessages, ...judgment.sameTopicMessagesArrived]) {
        if (
          m.recalled !== true &&
          !this.isMessageKnownRecalled(m.messageId) &&
          !seenWaitIds.has(m.messageId)
        ) {
          seenWaitIds.add(m.messageId);
          mergedMsgs.push(m);
        }
      }
      const hasClosure = judgment.sameTopicMessagesArrived.some((m) =>
        detectDeterministicPreSendClosure(m),
      );
      const nowWaitMs = this.clock.now();
      const waitCheck = this.speakGate
        .getTopicTracker()
        .canSemanticWait(this.platform, this.groupId, topicKey, nowWaitMs);
      const hasNewFragments =
        !judgment.hasWaitedBefore || judgment.sameTopicMessagesArrived.length > 0;
      if (!hasClosure && mergedMsgs.length > 0 && waitCheck.allowed && hasNewFragments) {
        const waitCount = this.speakGate
          .getTopicTracker()
          .recordSemanticWait(
            this.platform,
            this.groupId,
            topicKey,
            waitCheck.firstCandidateAtMs,
            nowWaitMs,
          );
        const targetWaitUntil = Math.min(
          waitCheck.hardDeadlineMs,
          nowWaitMs + this.behavior.dynamicTiming.semanticWaitMs,
        );
        const scheduledFlushAt = this.speakGate.scheduleSemanticWaitWindow({
          platform: this.platform,
          groupId: this.groupId,
          topicKey,
          messages: mergedMsgs,
          firstCandidateAtMs: waitCheck.firstCandidateAtMs,
          waitUntilMs: targetWaitUntil,
          semanticWaitCount: waitCount,
          ...(this.activityOverride !== undefined
            ? { activityOverride: this.activityOverride }
            : {}),
        });
        if (scheduledFlushAt !== null) {
          this.emitLog({
            kind: 'gate_decision',
            detail: `Semantic judgment scheduled topic wait (${topicKey}, wait#${waitCount})`,
            data: {
              action: 'debounce',
              reason: 'semantic_wait_scheduled',
              semanticJudgment: true,
              topicKey,
              delayMs: Math.max(0, scheduledFlushAt - nowWaitMs),
              waitCount,
              ...(result.settledTokens !== undefined
                ? { settledTokens: result.settledTokens }
                : {}),
              ...(result.usage !== undefined ? { usage: result.usage } : {}),
              ...(socialTrigger !== null ? { socialDecisionTrigger: socialTrigger } : {}),
              ...(socialResult !== null
                ? {
                    socialDecisionOk: socialResult.ok,
                    socialDecisionLlmCalled: socialResult.llmCalled,
                    socialDecisionCached: socialResult.cached,
                    ...(socialResult.output !== undefined
                      ? {
                          socialDecisionShouldParticipate: socialResult.output.shouldParticipate,
                          socialDecisionAction: socialResult.output.action,
                        }
                      : {}),
                    ...(socialResult.failureReason !== undefined
                      ? { socialDecisionFailureReason: socialResult.failureReason }
                      : {}),
                  }
                : {}),
            },
          });
          this.transitionState('idle', 'semantic_wait_scheduled');
          await this.drainAndScheduleRemaining();
          return;
        }
      }
      const exhaustedIds = mergedMsgs.map((m) => m.messageId);
      this.speakGate.getTopicTracker().markTopicHandled({
        platform: this.platform,
        groupId: this.groupId,
        topicKey,
        status: hasClosure ? 'topic_ended' : 'observed',
        messageIds: exhaustedIds,
        resolvedAtMs: nowWaitMs,
      });
      for (const id of exhaustedIds) {
        this.removePendingContinuationByMessageId(id);
      }
      const exhaustReason = hasClosure ? 'pre_send_topic_ended' : 'semantic_wait_exhausted';
      logSemanticResult('skip', exhaustReason, waitTarget.messageId);
      await finishIdle(exhaustReason);
      return;
    }

    const effectiveTriggerMessage =
      result.resolvedTriggerMessage ??
      (effectiveOutcome.action === 'respond' ? judgment.primaryTriggerMessage : undefined);
    if (!result.ok || !effectiveOutcome.shouldRespondNow || effectiveTriggerMessage === undefined) {
      const skipReason =
        result.failureReason !== undefined
          ? `semantic_${result.failureReason}`
          : result.output !== undefined
            ? `semantic_${result.output.decision}`
            : 'semantic_silent';
      if (this.behavior.dynamicTiming.enabled && result.ok) {
        const topicKey =
          judgment.topicKey ??
          this.speakGate
            .getTopicTracker()
            .getTopicKeyForMessage(
              this.platform,
              this.groupId,
              judgment.primaryTriggerMessage.messageId,
            );
        if (topicKey !== undefined) {
          const coveredIds = [
            ...judgment.windowMessages.map((m) => m.messageId),
            ...judgment.sameTopicMessagesArrived.map((m) => m.messageId),
          ];
          const status: Exclude<TopicOpportunityStatus, 'open'> =
            result.output?.decision === 'observe' ? 'observed' : 'silenced';
          this.speakGate.getTopicTracker().markTopicHandled({
            platform: this.platform,
            groupId: this.groupId,
            topicKey,
            status,
            messageIds: coveredIds,
            resolvedAtMs: this.clock.now(),
          });
          for (const id of coveredIds) {
            this.removePendingContinuationByMessageId(id);
          }
        }
      }
      logSemanticResult('skip', skipReason, judgment.primaryTriggerMessage.messageId);
      await finishIdle(skipReason);
      return;
    }

    let triggerMsg = effectiveTriggerMessage;
    if (this.isMessageKnownRecalled(triggerMsg.messageId) || triggerMsg.recalled === true) {
      logSemanticResult('skip', 'semantic_evidence_recalled', triggerMsg.messageId);
      await finishIdle('semantic_evidence_recalled');
      return;
    }

    try {
      const stored = this.matchMessageGeneration(
        await this.readSessionMessage(triggerMsg.messageId, judgment.sessionGeneration),
        judgment.sessionGeneration,
      );
      if (stored === null) {
        if (this.store.getMessageInSession !== undefined) {
          logSemanticResult('skip', 'session_reset', triggerMsg.messageId);
          await finishIdle('session_reset');
          return;
        }
      } else {
        triggerMsg = stored;
      }
    } catch {
      if (this.store.getMessageInSession !== undefined) {
        logSemanticResult('skip', 'store_error', triggerMsg.messageId);
        await finishIdle('store_error');
        return;
      }
    }

    if (
      this.stopped ||
      judgment.sessionGeneration !== this.sessionGeneration ||
      this.isMessageKnownRecalled(triggerMsg.messageId)
    ) {
      logSemanticResult('skip', 'semantic_evidence_recalled', triggerMsg.messageId);
      await finishIdle('semantic_evidence_recalled');
      return;
    }

    const nowMs = this.clock.now();
    const stillSendable = this.sendable || (judgment.isProbe && this.canAttemptProbeNow(nowMs));
    if (!stillSendable) {
      logSemanticResult('skip', 'group_not_sendable', triggerMsg.messageId);
      await finishIdle('stopped_or_unsendable');
      return;
    }

    if (!this.hasValidSendCredential(triggerMsg.messageId)) {
      logSemanticResult('skip', 'invalid_passive_token', triggerMsg.messageId);
      await finishIdle('invalid_passive_token');
      return;
    }

    if (await this.isDailySendLimitExhausted()) {
      logSemanticResult('skip', 'daily_send_limit_reached', triggerMsg.messageId);
      await finishIdle('daily_send_limit_reached');
      return;
    }

    const budgetFlags = await this.getBudgetFlags();
    if (this.stopped || judgment.sessionGeneration !== this.sessionGeneration) {
      return;
    }
    if (budgetFlags.budgetExhausted) {
      logSemanticResult('skip', 'budget_exhausted', triggerMsg.messageId);
      await finishIdle('budget_exhausted');
      return;
    }

    let freshAddressing: AddressingResult;
    try {
      freshAddressing = await detectAddressing({
        message: triggerMsg,
        selfUserId: this.selfUserId,
        aliases: this.getMergedAliases(),
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.createSessionScopedStore(judgment.sessionGeneration),
      });
    } catch {
      freshAddressing = {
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
      judgment.sessionGeneration !== this.sessionGeneration ||
      triggerMsg.recalled === true ||
      this.isMessageKnownRecalled(triggerMsg.messageId)
    ) {
      logSemanticResult('skip', 'semantic_evidence_recalled', triggerMsg.messageId);
      await finishIdle('semantic_evidence_recalled');
      return;
    }

    if (
      freshAddressing.ignoredAsSelf ||
      freshAddressing.ignoredAsKnownBot ||
      this.speakGate.isBotSenderMessage(triggerMsg) ||
      this.blacklistSet.has(triggerMsg.sender.userId) ||
      hasAtAllDirection(triggerMsg) ||
      isDirectedAtOtherMember(triggerMsg, freshAddressing, this.selfUserId)
    ) {
      logSemanticResult('skip', 'semantic_unreliable_evidence', triggerMsg.messageId);
      await finishIdle('semantic_unreliable_evidence');
      return;
    }

    if (
      !this.speakGate.checkSpeakerReplyLoopBreaker(
        this.platform,
        this.groupId,
        triggerMsg.sender.userId,
        nowMs,
      )
    ) {
      logSemanticResult('skip', 'speaker_reply_loop_limit', triggerMsg.messageId);
      await finishIdle('speaker_reply_loop_limit');
      return;
    }

    const matchedThread =
      result.output?.topicRelation === 'bot_thread_continuation'
        ? judgment.candidateThreads.find(
            (t) =>
              t.targetUserIds.includes(triggerMsg.sender.userId) &&
              !this.isMessageKnownRecalled(t.questionMessageId) &&
              !t.anchorMessageIds.some((aid) => this.isMessageKnownRecalled(aid)),
          )
        : undefined;
    if (
      result.output?.topicRelation === 'bot_thread_continuation' &&
      judgment.candidateThreads.some(
        (t) =>
          t.targetUserIds.includes(triggerMsg.sender.userId) &&
          (this.isMessageKnownRecalled(t.questionMessageId) ||
            t.anchorMessageIds.some((aid) => this.isMessageKnownRecalled(aid))),
      )
    ) {
      logSemanticResult('skip', 'continuation_evidence_recalled', triggerMsg.messageId);
      await finishIdle('continuation_evidence_recalled');
      return;
    }

    if (matchedThread !== undefined) {
      this.speakGate.resolveContinuationThread(this.platform, this.groupId, matchedThread.threadId);
    }

    logSemanticResult(
      'respond_now',
      effectiveOutcome.action === 'respond' ? 'social_respond' : 'semantic_respond_now',
      triggerMsg.messageId,
    );

    const judgmentTopicKey =
      judgment.topicKey ??
      (this.behavior.dynamicTiming.enabled
        ? this.speakGate
            .getTopicTracker()
            .getTopicKeyForMessage(this.platform, this.groupId, triggerMsg.messageId)
        : undefined);

    if (this.behavior.dynamicTiming.enabled && judgment.sameTopicMessagesArrived.length > 0) {
      const arrivedSameTopic = judgment.sameTopicMessagesArrived.filter(
        (m) => m.recalled !== true && !this.isMessageKnownRecalled(m.messageId),
      );
      const hasClosure = arrivedSameTopic.some((m) => detectDeterministicPreSendClosure(m));
      if (hasClosure) {
        if (judgmentTopicKey !== undefined) {
          this.speakGate.getTopicTracker().markTopicHandled({
            platform: this.platform,
            groupId: this.groupId,
            topicKey: judgmentTopicKey,
            status: 'topic_ended',
            messageIds: [
              ...judgment.windowMessages.map((m) => m.messageId),
              ...arrivedSameTopic.map((m) => m.messageId),
            ],
            resolvedAtMs: this.clock.now(),
          });
        }
        await finishIdle('pre_send_topic_ended');
        return;
      }
    }

    const semanticContinuation: ContinuationEvaluation | undefined =
      matchedThread !== undefined
        ? {
            status: 'strong',
            threadId: matchedThread.threadId,
            questionMessageId: matchedThread.questionMessageId,
            anchorMessageIds: matchedThread.anchorMessageIds,
          }
        : undefined;

    await this.startNewTurn(
      triggerMsg,
      freshAddressing.isDirectMention,
      !this.sendable && this.canAttemptProbeNow(this.clock.now()),
      false,
      false,
      false,
      freshAddressing.hasWeakSignal,
      semanticContinuation,
      true,
      judgmentTopicKey,
      [
        ...judgment.windowMessages.map((m) => m.messageId),
        ...judgment.sameTopicMessagesArrived.map((m) => m.messageId),
      ],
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
        aliases: this.getMergedAliases(),
        knownBotIds: this.behavior.knownBotIds,
        allowKnownBots: this.behavior.allowReplyToBots,
        store: this.createSessionScopedStore(turn.sessionGeneration),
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

    if (this.behavior.dynamicTiming.enabled) {
      await this.handleDynamicInboundDuringActiveTurn(turn, message, addressing, isBotSender);
      return;
    }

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
    } else if (
      this.behavior.conversationContinuation.enabled ||
      this.behavior.semanticJudgment.enabled
    ) {
      const cont = this.behavior.conversationContinuation.enabled
        ? this.speakGate.peekContinuation(message, addressing)
        : undefined;
      if (cont?.status === 'strong') {
        this.enqueuePendingContinuation(message, cont.threadId);
      } else if (
        this.behavior.semanticJudgment.enabled &&
        !isBotSender &&
        this.speakGate.isSemanticJudgmentCandidate(message, addressing, cont)
      ) {
        this.enqueuePendingContinuation(message, cont?.threadId);
      }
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
    hasUnansweredQuestion = false,
    hasAnsweredQuestion = false,
    hasWeakSignal = false,
    strongContinuation?: ContinuationEvaluation,
    isSemanticContinuation = false,
    topicKeyOverride?: string,
    initialCoveredMessageIds?: readonly string[],
    optionalParticipationRoll?: number,
  ): Promise<void> {
    if (this.stopped || (!this.sendable && !isProbeTurn)) {
      return;
    }
    if (this.isMessageKnownRecalled(triggerMessage.messageId) || triggerMessage.recalled === true) {
      return;
    }

    await this.refreshPersonaIfNeeded();
    if (this.stopped || (!this.sendable && !isProbeTurn)) {
      return;
    }
    if (this.isMessageKnownRecalled(triggerMessage.messageId) || triggerMessage.recalled) {
      return;
    }

    let turnSessionGeneration: number;
    if (this.sessionGenerationLoaded || this.store.getGroupSessionGeneration === undefined) {
      turnSessionGeneration = this.sessionGeneration;
    } else {
      try {
        turnSessionGeneration = await this.resolveCurrentSessionGeneration();
      } catch (error: unknown) {
        this.emitLog({
          kind: 'error',
          detail: `Failed to resolve group session generation before turn: ${formatErrorDetail(error)}`,
          data: { phase: 'turn_session_generation', messageId: triggerMessage.messageId },
        });
        return;
      }
    }
    if (this.stopped || (!this.sendable && !isProbeTurn)) {
      return;
    }
    if ((triggerMessage.sessionGeneration ?? 0) < turnSessionGeneration) {
      return;
    }

    const turnPersona = this.resolvePersona();
    const turnPersonaVersion = computePersonaVersion(turnPersona ?? DEFAULT_PERSONA);
    const turnSelfDisplayName = this.resolveSelfDisplayName();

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

    const isStrongContinuation =
      !isDirectMention &&
      !isSemanticContinuation &&
      strongContinuation !== undefined &&
      strongContinuation.status === 'strong';
    const hasContinuationLinks =
      !isDirectMention &&
      strongContinuation !== undefined &&
      strongContinuation.status === 'strong';
    const relevantMessageIds = new Set<string>([triggerMessage.messageId]);
    const triggerReplyTarget = resolveReplyTargetMessageId(triggerMessage);
    if (triggerReplyTarget !== undefined) {
      relevantMessageIds.add(triggerReplyTarget);
    }
    if (hasContinuationLinks) {
      if (strongContinuation.questionMessageId !== undefined) {
        relevantMessageIds.add(strongContinuation.questionMessageId);
      }
      for (const anchorId of strongContinuation.anchorMessageIds ?? []) {
        relevantMessageIds.add(anchorId);
      }
    }

    const resolvedTopicKey = this.behavior.dynamicTiming.enabled
      ? (topicKeyOverride ??
        this.speakGate
          .getTopicTracker()
          .getTopicKeyForMessage(this.platform, this.groupId, triggerMessage.messageId) ??
        `msg:${triggerMessage.messageId}`)
      : undefined;
    const topicParticipantIds = new Set<string>();
    if (!triggerMessage.isSelf && triggerMessage.sender.userId !== this.selfUserId) {
      topicParticipantIds.add(triggerMessage.sender.userId);
    }
    const topicMessageIds = new Set<string>(relevantMessageIds);
    const coveredMessageIds = new Set<string>(initialCoveredMessageIds ?? []);
    coveredMessageIds.add(triggerMessage.messageId);
    if (resolvedTopicKey !== undefined) {
      const rec = this.speakGate
        .getTopicTracker()
        .getTopic(this.platform, this.groupId, resolvedTopicKey);
      if (rec !== undefined) {
        for (const uid of rec.participantUserIds) {
          topicParticipantIds.add(uid);
        }
        for (const mid of rec.messageIds) {
          topicMessageIds.add(mid);
          coveredMessageIds.add(mid);
        }
      }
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
      ...(turnPersona !== undefined ? { persona: turnPersona } : {}),
      personaVersion: turnPersonaVersion,
      sessionGeneration: turnSessionGeneration,
      ...(turnSelfDisplayName !== undefined ? { selfDisplayName: turnSelfDisplayName } : {}),
      planVersion: 1,
      replanCount: 0,
      startedAtMs: nowMs,
      deadlineMs,
      isProbeTurn,
      triggerMessage,
      isDirectMention,
      hasWeakSignal,
      isStrongContinuation,
      ...(isSemanticContinuation ? { isSemanticContinuation: true } : {}),
      ...(hasContinuationLinks && strongContinuation.questionMessageId !== undefined
        ? { continuationQuestionMessageId: strongContinuation.questionMessageId }
        : {}),
      continuationAnchorMessageIds:
        hasContinuationLinks && strongContinuation.anchorMessageIds !== undefined
          ? [...strongContinuation.anchorMessageIds]
          : [],
      hasUnansweredQuestion,
      hasAnsweredQuestion,
      isPostResponse: false,
      ...(optionalParticipationRoll !== undefined ? { optionalParticipationRoll } : {}),
      newMessagesDuringThinking: 0,
      newMessagesDuringTyping: 0,
      relevantMessageIds,
      contextMessageIds: new Set<string>([triggerMessage.messageId]),
      sentCountInTurn: 0,
      sentMessageIdsInTurn: new Set<string>(),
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
      openedQuestionTriggers: new Map<string, string>(),
      timedOut: false,
      detachedOnReset: false,
      invalidated: false,
      ...(resolvedTopicKey !== undefined ? { topicKey: resolvedTopicKey } : {}),
      ...(hasContinuationLinks && strongContinuation.threadId !== undefined
        ? { continuationThreadId: strongContinuation.threadId }
        : {}),
      topicParticipantIds,
      topicMessageIds,
      coveredMessageIds,
      pendingPreSendMessages: [],
      checkedPreSendMessageIds: new Set<string>(),
      hasUncheckedPreSendInbound: false,
      inFlightSegmentDispatched: false,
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

    if (this.hasRecalledContinuationEvidence(turn)) {
      await this.completeAndClearTurn(turn, 'continuation_evidence_recalled');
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

    const extraContinuationIds = [
      ...(turn.continuationQuestionMessageId !== undefined
        ? [turn.continuationQuestionMessageId]
        : []),
      ...turn.continuationAnchorMessageIds,
    ];
    const buildSelectionAnchorIds = (rawMsgs: readonly ChatMessage[]): string[] => {
      const anchors = [
        ...extraContinuationIds,
        ...turn.sentMessageIdsInTurn,
        ...turn.pendingPreSendMessages
          .filter((entry) => entry.relation === 'same_topic')
          .map((entry) => entry.message.messageId),
      ];
      if (isReplan && !this.behavior.dynamicTiming.enabled) {
        for (const msg of rawMsgs) {
          if (
            msg.recalled !== true &&
            !this.isMessageKnownRecalled(msg.messageId) &&
            msg.timestamp > turn.triggerMessage.timestamp
          ) {
            anchors.push(msg.messageId);
          }
        }
      }
      return anchors;
    };
    const contextLoadMetrics: ContextLoadIsolationMetrics = {
      excludedStaleGenerationMessages: 0,
    };
    const epochBeforeRead = this.contextMutationEpoch;
    let rawRecentMessages: ChatMessage[];
    try {
      rawRecentMessages = await this.loadContextWithQuotedTarget(
        this.behavior.contextMessages,
        turn.triggerMessage,
        extraContinuationIds,
        turn.sessionGeneration,
        contextLoadMetrics,
      );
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

    let selectedContext = this.selectContextForTurn({
      rawMessages: rawRecentMessages,
      triggerMessage: turn.triggerMessage,
      sessionGeneration: turn.sessionGeneration,
      personaVersion: turn.personaVersion,
      anchorMessageIds: buildSelectionAnchorIds(rawRecentMessages),
      maxMessages: this.behavior.contextMessages,
      turnId: turn.turnId,
      planVersion: turn.planVersion,
    });
    let recentMessages: readonly ChatMessage[] = selectedContext.messages;

    turn.contextMessageIds = new Set<string>([turn.triggerMessage.messageId]);
    for (const msg of [...recentMessages, ...selectedContext.quotedTargets]) {
      if (msg.recalled !== true) {
        turn.contextMessageIds.add(msg.messageId);
        if (this.isMessageKnownRecalled(msg.messageId)) {
          if (
            msg.messageId !== turn.triggerMessage.messageId &&
            !this.isContinuationEvidenceId(turn, msg.messageId) &&
            this.behavior.contextInvalidationAction === 'replan' &&
            turn.replanCount === 0
          ) {
            await this.startReplanAttempt(turn, 'context_message_recalled');
          } else {
            await this.completeAndClearTurn(
              turn,
              this.isContinuationEvidenceId(turn, msg.messageId)
                ? 'continuation_evidence_recalled'
                : 'context_message_recalled',
            );
          }
          return;
        }
      }
    }

    if (this.contextMutationEpoch !== epochBeforeRead) {
      if (this.hasRecalledContinuationEvidence(turn)) {
        await this.completeAndClearTurn(turn, 'continuation_evidence_recalled');
        return;
      }
      try {
        contextLoadMetrics.excludedStaleGenerationMessages = 0;
        rawRecentMessages = await this.loadContextWithQuotedTarget(
          this.behavior.contextMessages,
          turn.triggerMessage,
          extraContinuationIds,
          turn.sessionGeneration,
          contextLoadMetrics,
        );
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
      if (this.hasRecalledContinuationEvidence(turn)) {
        await this.completeAndClearTurn(turn, 'continuation_evidence_recalled');
        return;
      }
      selectedContext = this.selectContextForTurn({
        rawMessages: rawRecentMessages,
        triggerMessage: turn.triggerMessage,
        sessionGeneration: turn.sessionGeneration,
        personaVersion: turn.personaVersion,
        anchorMessageIds: buildSelectionAnchorIds(rawRecentMessages),
        maxMessages: this.behavior.contextMessages,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
      });
      recentMessages = selectedContext.messages;
      turn.contextMessageIds = new Set<string>([turn.triggerMessage.messageId]);
      for (const msg of [...recentMessages, ...selectedContext.quotedTargets]) {
        if (msg.recalled !== true) {
          turn.contextMessageIds.add(msg.messageId);
          if (this.isMessageKnownRecalled(msg.messageId)) {
            if (
              msg.messageId !== turn.triggerMessage.messageId &&
              !this.isContinuationEvidenceId(turn, msg.messageId) &&
              this.behavior.contextInvalidationAction === 'replan' &&
              turn.replanCount === 0
            ) {
              await this.startReplanAttempt(turn, 'context_message_recalled');
            } else {
              await this.completeAndClearTurn(
                turn,
                this.isContinuationEvidenceId(turn, msg.messageId)
                  ? 'continuation_evidence_recalled'
                  : 'context_message_recalled',
              );
            }
            return;
          }
        }
      }
    }

    const atPermissions = this.needsDynamicMemberVerification()
      ? await this.resolveTurnAtPermissions(rawRecentMessages, turn.triggerMessage)
      : this.resolveStaticTurnAtPermissions();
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

    const selfDisplayName = turn.selfDisplayName ?? this.resolveSelfDisplayName();

    const preserveParallelQuestions = this.behavior.conversationContinuation.enabled;
    if (isReplan && !turn.isDirectMention && turn.hasUnansweredQuestion) {
      const latestMsg = rawRecentMessages[rawRecentMessages.length - 1] ?? turn.triggerMessage;
      const replanState = evaluateContextQuestionState(
        rawRecentMessages,
        latestMsg,
        this.selfUserId,
        this.behavior.knownBotIds,
        preserveParallelQuestions,
      );
      if (!replanState.hasUnansweredQuestion && replanState.hasAnsweredQuestion) {
        turn.hasUnansweredQuestion = false;
        turn.hasAnsweredQuestion = true;
      }
    }

    const isPostResponse =
      !turn.isDirectMention &&
      !turn.hasWeakSignal &&
      !turn.hasUnansweredQuestion &&
      !turn.isStrongContinuation &&
      turn.isSemanticContinuation !== true &&
      (turn.hasAnsweredQuestion ||
        hasPriorResponseInContext(
          rawRecentMessages,
          turn.triggerMessage,
          this.selfUserId,
          this.behavior.knownBotIds,
          preserveParallelQuestions,
        ));
    turn.isPostResponse = isPostResponse;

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

      const senderDisplayNames = this.buildSenderDisplayNamesForKeptMentions(
        rawRecentMessages,
        recentMessages,
        atPermissions.allowedAtUserIds,
      );
      const contextIsolation: ContextIsolationCounts = {
        excludedStaleGenerationMessages:
          contextLoadMetrics.excludedStaleGenerationMessages +
          selectedContext.excludedStaleGenerationMessages,
        excludedStalePersonaMessages: selectedContext.excludedStalePersonaMessages,
      };

      let semanticRecall: string | undefined;
      if (this.semanticRetrieval !== undefined && !modelController.signal.aborted) {
        try {
          semanticRecall = await this.semanticRetrieval.buildTopicRecallBlock({
            platform: this.platform,
            groupId: this.groupId,
            queryText: extractPlainText(turn.triggerMessage.segments),
            signal: modelController.signal,
          });
        } catch {
          semanticRecall = undefined;
        }
      }

      const moodDirective = this.resolveMoodDirectiveForResponder(this.clock.now());
      turn.moodDirective = moodDirective;
      const relationshipDirective =
        this.behavior.socialRelationships.enabled && this.socialRelationshipService !== undefined
          ? await this.resolveRelationshipDirectiveForResponder(turn)
          : undefined;
      const reflectionSuggestions =
        this.behavior.backgroundReflection.enabled &&
        this.backgroundReflectionService?.isEnabled() === true
          ? await this.loadReflectionSuggestionsForTurn()
          : undefined;
      return this.responder.respond({
        platform: this.platform,
        groupId: this.groupId,
        selfUserId: this.selfUserId,
        ...(selfDisplayName !== undefined && selfDisplayName.trim().length > 0
          ? { selfDisplayName: selfDisplayName.trim() }
          : {}),
        ...(turn.persona !== undefined ? { persona: turn.persona } : {}),
        personaVersion: turn.personaVersion,
        messages: recentMessages,
        triggerMessage: turn.triggerMessage,
        turnId: `${turn.turnId}:v${turn.planVersion}`,
        isDirectMention: turn.isDirectMention,
        ...(moodDirective !== undefined ? { moodDirective } : {}),
        ...(relationshipDirective !== undefined ? { relationshipDirective } : {}),
        ...(reflectionSuggestions !== undefined ? { reflectionSuggestions } : {}),
        contextIsolation,
        ...(isPostResponse ||
        turn.preSendFocus === 'supplement' ||
        turn.preSendFocus === 'correction'
          ? { isPostResponse: true }
          : {}),
        ...(turn.preSendFocus !== undefined ? { preSendFocus: turn.preSendFocus } : {}),
        ...(atPermissions.allowedAtUserIds !== undefined
          ? { allowedAtUserIds: atPermissions.allowedAtUserIds }
          : {}),
        ...(atPermissions.groupMemberIds !== undefined
          ? { groupMemberIds: atPermissions.groupMemberIds }
          : {}),
        ...(allowedStickerEmotions.length > 0 ? { allowedStickerEmotions } : {}),
        ...(resolveMediaDescription !== undefined ? { resolveMediaDescription } : {}),
        ...(selectedContext.pinnedMessageIds.length > 0
          ? { priorityMessageIds: selectedContext.pinnedMessageIds }
          : {}),
        ...(selectedContext.quotedTargets.length > 0
          ? { quotedTargets: selectedContext.quotedTargets }
          : {}),
        ...(senderDisplayNames !== undefined ? { senderDisplayNames } : {}),
        ...(semanticRecall !== undefined ? { semanticRecall } : {}),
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
    if (
      this.behavior.backgroundReflection.enabled &&
      this.backgroundReflectionService?.isEnabled() === true
    ) {
      this.recordBackgroundReflectionTurnError(turn, 'responder_error');
    }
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

    if (
      this.behavior.backgroundReflection.enabled &&
      this.backgroundReflectionService?.isEnabled() === true
    ) {
      const reflectionErrorKind = this.resolveReflectionTurnErrorKind(result.outcome);
      if (reflectionErrorKind !== undefined) {
        this.recordBackgroundReflectionTurnError(turn, reflectionErrorKind);
      } else if (this.clock.now() >= turn.deadlineMs) {
        this.recordBackgroundReflectionTurnError(turn, 'turn_timeout');
      }
    }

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
        ...(result.firstExplicitSilenceMarker === true ? { firstExplicitSilenceMarker: true } : {}),
        retried: result.retried,
        isDirectMention: turn.isDirectMention,
        protocolMode: result.protocolMode,
        ...(result.model !== undefined ? { model: result.model } : {}),
        messageCount: plannedMessageCount,
        ...(plannedTexts.length > 0 ? { plannedTexts } : {}),
        ...(result.intent !== undefined ? { intent: result.intent } : {}),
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

    if (
      !turn.isDirectMention &&
      !turn.hasWeakSignal &&
      !turn.hasUnansweredQuestion &&
      !turn.isStrongContinuation &&
      turn.isSemanticContinuation !== true &&
      turn.isPostResponse
    ) {
      const effectiveIntent = result.intent ?? 'agreement';
      const retentionProb = this.behavior.postResponseIntentRetention[effectiveIntent];
      const singleRollSampling = this.behavior.personaParticipation.enabled;
      const retained = singleRollSampling
        ? turn.optionalParticipationRoll !== undefined
          ? shouldKeepIntentByRoll(
              effectiveIntent,
              this.behavior.postResponseIntentRetention,
              turn.optionalParticipationRoll,
            )
          : retentionProb >= 1
        : sampleProbability(retentionProb, this.random);
      if (!retained) {
        this.emitLog({
          kind: 'gate_decision',
          detail: `Post-response intent retention dropped turn (${result.intent ?? 'missing->agreement'}, p=${retentionProb.toFixed(2)}${singleRollSampling ? ', single-roll' : ''})`,
          turnId,
          planVersion,
          data: {
            action: 'skip',
            reason: 'intent_retention_dropped',
            intent: result.intent ?? 'missing',
            effectiveIntent,
            probability: retentionProb,
            ...(singleRollSampling
              ? {
                  sampling: 'single_gate_roll',
                  ...(turn.optionalParticipationRoll !== undefined
                    ? { conditionalRoll: turn.optionalParticipationRoll }
                    : {}),
                }
              : {}),
          },
        });
        await this.completeAndClearTurn(turn, `intent_suppressed:${result.intent ?? 'missing'}`);
        return;
      }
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

    if (this.behavior.dynamicTiming.enabled) {
      if (this.behavior.dynamicTiming.preSendReevalEnabled && turn.hasUncheckedPreSendInbound) {
        const preSendOutcome = await this.evaluateActiveTurnPreSend(
          turn,
          'post_thinking',
          result.messages,
        );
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
        if (preSendOutcome.action === 'cancel') {
          turn.terminationReason = preSendOutcome.reason;
          await this.completeAndClearTurn(turn, preSendOutcome.reason);
          return;
        }
        if (preSendOutcome.action === 'replan') {
          turn.preSendFocus = preSendOutcome.focus;
          await this.startReplanAttempt(turn, preSendOutcome.reason);
          return;
        }
      }
    } else {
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

      const thresholdHit =
        turn.newMessagesDuringThinking >= this.behavior.replanNewMessageThreshold;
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
    }

    const extraContinuationIds = [
      ...(turn.continuationQuestionMessageId !== undefined
        ? [turn.continuationQuestionMessageId]
        : []),
      ...turn.continuationAnchorMessageIds,
    ];
    const epochBeforeHumanize = this.contextMutationEpoch;
    let latestContext: ChatMessage[];
    try {
      latestContext = await this.loadContextWithQuotedTarget(
        this.behavior.contextMessages,
        turn.triggerMessage,
        extraContinuationIds,
        turn.sessionGeneration,
      );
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

    const atPermissions = this.needsDynamicMemberVerification()
      ? await this.resolveTurnAtPermissions(latestContext, turn.triggerMessage)
      : this.resolveStaticTurnAtPermissions();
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

    if (this.hasRecalledContinuationEvidence(turn)) {
      await this.completeAndClearTurn(turn, 'continuation_evidence_recalled');
      return;
    }

    if (this.contextMutationEpoch !== epochBeforeHumanize) {
      for (const id of turn.contextMessageIds) {
        if (this.isMessageKnownRecalled(id)) {
          if (
            id !== turn.triggerMessage.messageId &&
            !this.isContinuationEvidenceId(turn, id) &&
            this.behavior.contextInvalidationAction === 'replan' &&
            turn.replanCount === 0
          ) {
            await this.startReplanAttempt(turn, 'context_message_recalled');
          } else {
            await this.completeAndClearTurn(
              turn,
              this.isContinuationEvidenceId(turn, id)
                ? 'continuation_evidence_recalled'
                : 'context_message_recalled',
            );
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
        const effectiveTurnMaxMessages = Math.max(
          1,
          Math.min(
            this.behavior.maxReplyMessages,
            turn.moodDirective?.maxMessages ?? this.behavior.maxReplyMessages,
          ),
        );
        const effectiveTurnMaxChars = Math.min(
          this.behavior.maxReplyChars,
          Math.max(
            20,
            Math.min(
              this.behavior.maxReplyChars,
              turn.moodDirective?.maxMessageChars ?? this.behavior.maxReplyChars,
            ),
          ),
        );
        const textMaxMessages =
          selectedSticker !== null
            ? Math.max(1, effectiveTurnMaxMessages - 1)
            : effectiveTurnMaxMessages;
        const validationBase = {
          platform: this.platform,
          groupId: this.groupId,
          selfUserId: this.selfUserId,
          triggerSenderUserId: turn.triggerMessage.sender.userId,
          knownBotIds: this.behavior.knownBotIds,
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
          maxMessageChars: effectiveTurnMaxChars,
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
            maxMessages: effectiveTurnMaxMessages,
            maxMessageChars: effectiveTurnMaxChars,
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
                ? this.sendScheduler.countSegmentSubMessages(seg.message, this.groupId)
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
        stored = this.matchMessageGeneration(
          await this.readSessionMessage(candidate.message.messageId, this.sessionGeneration),
          this.sessionGeneration,
        );
      } catch {
        stored = this.store.getMessageInSession !== undefined ? null : candidate.message;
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
          aliases: this.getMergedAliases(),
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.behavior.allowReplyToBots,
          store: this.createSessionScopedStore(this.sessionGeneration),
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
      const oldTriggerId = turn.triggerMessage.messageId;
      const oldTriggerReply = resolveReplyTargetMessageId(turn.triggerMessage);
      turn.relevantMessageIds.delete(oldTriggerId);
      if (oldTriggerReply !== undefined) {
        turn.relevantMessageIds.delete(oldTriggerReply);
      }
      if (turn.continuationQuestionMessageId !== undefined) {
        turn.relevantMessageIds.delete(turn.continuationQuestionMessageId);
      }
      for (const anchorId of turn.continuationAnchorMessageIds) {
        turn.relevantMessageIds.delete(anchorId);
      }
      delete turn.continuationQuestionMessageId;
      turn.continuationAnchorMessageIds = [];
      turn.isStrongContinuation = false;
      turn.hasWeakSignal = nextCandidate.addressing.hasWeakSignal;
      turn.hasUnansweredQuestion = false;
      turn.hasAnsweredQuestion = false;

      turn.triggerMessage = nextCandidate.message;
      turn.isDirectMention = true;
      turn.relevantMessageIds.add(turn.triggerMessage.messageId);
      const replyTarget = resolveReplyTargetMessageId(turn.triggerMessage);
      if (replyTarget !== undefined) {
        turn.relevantMessageIds.add(replyTarget);
      }
    } else if (this.hasRecalledContinuationEvidence(turn)) {
      await this.completeAndClearTurn(turn, 'continuation_evidence_recalled');
      return;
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
    turn.inFlightSegmentDispatched = false;
    if (this.behavior.dynamicTiming.enabled) {
      for (const entry of turn.pendingPreSendMessages) {
        turn.coveredMessageIds.add(entry.message.messageId);
        turn.topicMessageIds.add(entry.message.messageId);
      }
      turn.pendingPreSendMessages = [];
      turn.checkedPreSendMessageIds.clear();
      turn.hasUncheckedPreSendInbound = false;
    }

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

    if (
      this.behavior.dynamicTiming.enabled &&
      this.behavior.dynamicTiming.preSendReevalEnabled &&
      turn.hasUncheckedPreSendInbound
    ) {
      const preSendOutcome = await this.evaluateActiveTurnPreSend(turn, 'pre_submit');
      if (
        this.stopped ||
        !this.canTurnProceed(turn) ||
        turn.invalidated ||
        turn.pendingContextReplan ||
        turn.hasUnknownOutcome ||
        this.state !== 'typing' ||
        this.activeTurn?.turnId !== turn.turnId ||
        this.activeTurn.planVersion !== turn.planVersion
      ) {
        return;
      }
      if (preSendOutcome.action === 'cancel') {
        turn.terminationReason = preSendOutcome.reason;
        await this.completeAndClearTurn(turn, preSendOutcome.reason);
        return;
      }
      if (preSendOutcome.action === 'replan') {
        turn.preSendFocus = preSendOutcome.focus;
        await this.startReplanAttempt(turn, preSendOutcome.reason);
        return;
      }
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

    turn.inFlightSegmentDispatched = false;
    let handle: SubmittedPlanHandle;
    try {
      handle = this.sendScheduler.submitPlan({
        groupId: this.groupId,
        passiveToken: turn.triggerMessage.messageId,
        segments: [{ message: plannedMessage, delayMs: 0 }],
        expiresAtMs: turn.deadlineMs,
        validatePlan: (ctx) =>
          this.isSubmittedPlanValid(capturedTurnId, capturedVersion, ctx?.idempotencyKey),
        ...(this.behavior.dynamicTiming.enabled && this.behavior.dynamicTiming.preSendReevalEnabled
          ? {
              needsPreDispatchRecheck: () =>
                this.activeTurn?.turnId === capturedTurnId &&
                this.activeTurn.planVersion === capturedVersion &&
                (this.activeTurn.hasUncheckedPreSendInbound ||
                  this.pendingQueueTasks > 0 ||
                  this.activeQueueTasks > 0),
              beforeDispatchCheck: () =>
                this.runSerializedPreDispatchCheck(capturedTurnId, capturedVersion),
            }
          : {}),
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
    const nextStatus: GroupSendabilityStatus =
      reason === 'removed' && this.sendabilityStatus === 'muted' ? 'muted' : reason;
    if (!this.platformSendable && this.sendabilityStatus === nextStatus) {
      if (
        this.lastSendabilityTimestamp === null ||
        sendStartedAtMs > this.lastSendabilityTimestamp
      ) {
        this.lastSendabilityTimestamp = sendStartedAtMs;
        void this.persistGroupState();
      }
      if (reason === 'removed') {
        this.verifiedSelfDisplayNames.length = 0;
      }
      return;
    }
    this.sendabilityExplicitlySet = true;
    this.lastSendabilityTimestamp = sendStartedAtMs;
    this.sendabilityStatus = nextStatus;
    this.platformSendable = false;
    this.sendable = false;
    this.probeInFlight = false;
    this.unsendableProbeAtMs =
      this.behavior.unsendableProbeIntervalMs > 0
        ? this.clock.now() + this.behavior.unsendableProbeIntervalMs
        : null;

    this.emitLog({
      kind: 'sendability_changed',
      detail: `Group marked unsendable after adapter rejection (${nextStatus})`,
      ...(this.activeTurn !== null
        ? { turnId: this.activeTurn.turnId, planVersion: this.activeTurn.planVersion }
        : {}),
      data: { status: nextStatus, reason: `adapter_rejected:${reason}` },
    });

    this.clearPendingPlansAndTimers(`group_${nextStatus}`);
    if (reason === 'removed') {
      this.verifiedSelfDisplayNames.length = 0;
    }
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
            nickname: turn.persona?.name ?? this.resolveBotNickname(),
          },
          timestamp: sentTimestamp,
          segments: this.buildPersistedBotMessageSegments(plannedMessage, stickerMeta),
          ...(plannedMessage.replyTo !== undefined
            ? { replyToMessageId: plannedMessage.replyTo }
            : {}),
          isSelf: true,
          personaVersion: turn.personaVersion,
          sessionGeneration: turn.sessionGeneration,
        };

        await this.persistBotMessageWithRetries(botMsg, turnId, planVersion);
        this.speakGate.recordBotMessageSent(this.groupId, sentTimestamp, this.platform);
        this.recordMoodBotReply(turn, sentTimestamp);
        if (
          this.behavior.socialRelationships.enabled &&
          this.socialRelationshipService !== undefined
        ) {
          await this.recordSocialRelationshipOutboundReply(turn, sentTimestamp);
        }
        if (
          this.behavior.backgroundReflection.enabled &&
          this.backgroundReflectionService?.isEnabled() === true
        ) {
          this.recordBackgroundReflectionOutboundReply(turn, sentTimestamp);
        }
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
            ...(turn.sessionGeneration !== this.sessionGeneration
              ? { staleSessionGeneration: true }
              : {}),
          },
        });
        return;
      }

      if (settlement.status === 'rejected') {
        if (turn.detachedOnReset && !turn.timedOut && (settlement.deliveredCount ?? 0) > 0) {
          this.speakGate.recordBotSendAttempt(this.groupId, this.clock.now(), this.platform);
        }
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

      if (turn.detachedOnReset && !turn.timedOut) {
        this.speakGate.recordBotSendAttempt(this.groupId, this.clock.now(), this.platform);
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
    const firstOutcomeStatus = planResult.segments[0]?.status;
    const deferToLateSettlement = turn.detachedOnReset === true && firstOutcomeStatus === 'unknown';
    if (!deferToLateSettlement) {
      this.speakGate.releaseBotMessageReservation({
        platform: this.platform,
        groupId: this.groupId,
        reservationId,
      });
    }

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
      turn.inFlightSegmentDispatched = false;
    }

    // If preemptOnTurnTimeout already detached this send as unknown, skip turn settlement here
    // (any actual late ack comes via onLateSegmentSettlement).
    if (
      !stillActiveForThisSend &&
      !this.stopped &&
      (turn.timedOut === true || deferToLateSettlement)
    ) {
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
        turn.sentMessageIdsInTurn.add(segOutcome.messageId);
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
            nickname: turn.persona?.name ?? this.resolveBotNickname(),
          },
          timestamp: sentTimestamp,
          segments: this.buildPersistedBotMessageSegments(plannedMessage, stickerMeta),
          ...(plannedMessage.replyTo !== undefined
            ? { replyToMessageId: plannedMessage.replyTo }
            : {}),
          isSelf: true,
          personaVersion: turn.personaVersion,
          sessionGeneration: turn.sessionGeneration,
        };

        await this.persistBotMessageWithRetries(botMsg, turnId, planVersion);

        this.speakGate.recordBotMessageSent(this.groupId, sentTimestamp, this.platform);
        this.recordMoodBotReply(turn, sentTimestamp);
        if (
          this.behavior.socialRelationships.enabled &&
          this.socialRelationshipService !== undefined
        ) {
          await this.recordSocialRelationshipOutboundReply(turn, sentTimestamp);
        }
        if (
          this.behavior.backgroundReflection.enabled &&
          this.backgroundReflectionService?.isEnabled() === true
        ) {
          this.recordBackgroundReflectionOutboundReply(turn, sentTimestamp);
        }
        if (turn.sessionGeneration === this.sessionGeneration && !turn.invalidated) {
          await this.recordConfirmedBotMessageForContinuation({
            botMsg,
            plannedMessage,
            segmentIndex,
            turn,
            sentTimestamp,
          });
        }
        const speakerId = turn.triggerMessage.sender.userId;
        if (!turn.recordedSpeakerReplyUserIds.has(speakerId)) {
          turn.recordedSpeakerReplyUserIds.add(speakerId);
          this.speakGate.recordSpeakerReply(this.platform, this.groupId, speakerId, sentTimestamp);
        }

        if (turn.isProbeTurn && !this.platformSendable && !this.stopped) {
          this.sendabilityExplicitlySet = true;
          this.platformSendable = true;
          this.sendabilityStatus = 'sendable';
          this.lastSendabilityTimestamp =
            this.lastSendabilityTimestamp !== null
              ? Math.max(this.lastSendabilityTimestamp, sentTimestamp)
              : sentTimestamp;
          this.sendable = this.computeSendable();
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
            ...(turn.sessionGeneration !== this.sessionGeneration
              ? { staleSessionGeneration: true }
              : {}),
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
      (this.pendingMentions.length > 0 ||
        this.pendingContinuations.length > 0 ||
        this.pendingDeferredInbound.length > 0 ||
        (this.behavior.dynamicTiming.enabled &&
          this.speakGate.getNextPendingFlushAtMs(this.groupId, this.platform) !== null)) &&
      this.sendable
    ) {
      await this.drainAndScheduleRemaining();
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
      updatedMsg = this.matchMessageGeneration(
        await this.readSessionMessage(messageId, this.sessionGeneration),
        this.sessionGeneration,
      );
    } catch {
      updatedMsg = null;
    }

    if (this.stopped) {
      return;
    }

    if (updatedMsg !== null) {
      this.speakGate.recordMessageUpdated(updatedMsg);
      const queuedCont = this.findPendingContinuationByMessageId(updatedMsg.messageId);
      if (queuedCont !== undefined) {
        if (updatedMsg.recalled === true || this.isMessageKnownRecalled(updatedMsg.messageId)) {
          this.removePendingContinuationByMessageId(updatedMsg.messageId);
        } else {
          queuedCont.message = updatedMsg;
        }
      }
      try {
        const freshAddressing = await detectAddressing({
          message: updatedMsg,
          selfUserId: this.selfUserId,
          aliases: this.getMergedAliases(),
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.behavior.allowReplyToBots,
          store: this.createSessionScopedStore(this.sessionGeneration),
        });
        this.updatePendingMention(updatedMsg, freshAddressing);
        if (queuedCont !== undefined && !freshAddressing.isDirectMention) {
          const cont = this.behavior.conversationContinuation.enabled
            ? this.speakGate.peekContinuation(updatedMsg, freshAddressing)
            : undefined;
          const stillStrong = cont?.status === 'strong';
          const stillSemanticCandidate =
            this.behavior.semanticJudgment.enabled &&
            !this.speakGate.isBotSenderMessage(updatedMsg) &&
            this.speakGate.isSemanticJudgmentCandidate(updatedMsg, freshAddressing, cont);
          if (!stillStrong && !stillSemanticCandidate) {
            this.removePendingContinuationByMessageId(updatedMsg.messageId);
          } else if (cont?.threadId !== undefined) {
            queuedCont.threadId = cont.threadId;
          }
        }
      } catch {
        // Keep existing queue state if addressing lookup fails transiently.
      }

      if (this.stopped) {
        return;
      }

      if (this.state === 'debouncing') {
        const refreshRes = await this.speakGate.refreshPendingMessage(
          updatedMsg,
          this.getVerifiedDisplayNames(),
          this.sessionGeneration,
        );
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
      } else if (this.behavior.dynamicTiming.enabled) {
        await this.speakGate.refreshPendingMessage(
          updatedMsg,
          this.getVerifiedDisplayNames(),
          this.sessionGeneration,
        );
        if (this.stopped) {
          return;
        }
      }
    }

    const judgment = this.activeJudgment;
    let abortedJudgment = false;
    if (judgment !== null && !judgment.aborted && judgment.relevantMessageIds.has(messageId)) {
      judgment.aborted = true;
      judgment.abortController.abort('message_updated');
      this.activeJudgment = null;
      if (this.behavior.dynamicTiming.enabled) {
        for (const arrived of judgment.sameTopicMessagesArrived) {
          if (arrived.messageId !== messageId && !this.isMessageKnownRecalled(arrived.messageId)) {
            this.enqueuePendingDeferredInbound(arrived);
          }
        }
      }
      abortedJudgment = true;
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Semantic judgment ${judgment.judgmentId} invalidated by updated message ${messageId}`,
        data: { reason: 'message_updated', messageId },
      });
      this.transitionState('idle', 'message_updated');
    }

    const turn = this.activeTurn;
    if (turn === null || turn.invalidated) {
      if (
        abortedJudgment &&
        !this.stopped &&
        this.sendable &&
        this.activeTurn === null &&
        this.activeJudgment === null &&
        !this.isBusyOrDebouncing()
      ) {
        await this.drainAndScheduleRemaining();
      }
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

  private clearPendingPlansAndTimers(
    reason: string,
    options: { readonly abandonInFlight?: boolean } = {},
  ): void {
    this.speakGate.clearWindow(this.groupId, this.platform);
    this.cancelDebounceTimer();
    this.cancelCooldownTimer();
    this.clearPendingMentions();
    this.clearPendingContinuations();
    this.pendingDeferredInbound.length = 0;

    if (this.activeJudgment !== null) {
      this.activeJudgment.aborted = true;
      this.activeJudgment.abortController.abort(reason);
      this.activeJudgment = null;
    }

    const turn = this.activeTurn;
    if (turn !== null) {
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Pending plan cleared (${reason})`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { reason },
      });
      turn.pendingReplanAfterAck = false;
      turn.pendingContextReplan = false;
      const detachInFlight = turn.awaitingSegmentAck && options.abandonInFlight === true;
      if (detachInFlight) {
        turn.detachedOnReset = true;
        this.invalidateTurnExecution(turn, reason, { abandonInFlight: true });
        this.activeTurn = null;
        this.probeInFlight = false;
        this.transitionState('idle', reason);
      } else {
        this.invalidateTurnExecution(turn, reason);
        if (!turn.awaitingSegmentAck) {
          this.activeTurn = null;
          this.probeInFlight = false;
          this.transitionState('idle', reason);
        } else {
          turn.pendingTerminationAfterAck = true;
        }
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

    if (
      this.behavior.dynamicTiming.enabled &&
      turn.topicKey !== undefined &&
      turn.sessionGeneration === this.sessionGeneration
    ) {
      const coveredIds = new Set<string>(turn.coveredMessageIds);
      coveredIds.add(turn.triggerMessage.messageId);
      for (const relId of turn.relevantMessageIds) {
        coveredIds.add(relId);
      }
      for (const entry of turn.pendingPreSendMessages) {
        if (
          entry.relation === 'same_topic' ||
          turn.checkedPreSendMessageIds.has(entry.message.messageId)
        ) {
          coveredIds.add(entry.message.messageId);
        }
      }
      const status: Exclude<TopicOpportunityStatus, 'open'> =
        sentCount > 0
          ? 'bot_replied'
          : reason === 'pre_send_already_answered'
            ? 'already_answered'
            : reason === 'pre_send_topic_ended'
              ? 'topic_ended'
              : reason === 'pre_send_observe' ||
                  reason === 'pre_send_unconfirmed' ||
                  reason.endsWith('_replan_exhausted')
                ? 'observed'
                : 'silenced';
      this.speakGate.getTopicTracker().markTopicHandled({
        platform: this.platform,
        groupId: this.groupId,
        topicKey: turn.topicKey,
        status,
        messageIds: [...coveredIds],
        resolvedAtMs: this.clock.now(),
      });
      for (const id of coveredIds) {
        this.removePendingContinuationByMessageId(id);
      }
    }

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
        this.clearPendingContinuations();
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
      this.clearPendingContinuations();
      return false;
    }

    return true;
  }

  private async completeAndClearTurn(turn: ActiveTurn, reason: string): Promise<void> {
    const canDrain = this.completeAndClearTurnSync(turn, reason);
    if (!canDrain) {
      return;
    }
    await this.drainAndScheduleRemaining();
  }

  private async recordConfirmedBotMessageForContinuation(params: {
    readonly botMsg: ChatMessage;
    readonly plannedMessage: OutgoingMessage;
    readonly segmentIndex: number;
    readonly turn: ActiveTurn;
    readonly sentTimestamp: number;
  }): Promise<void> {
    if (params.turn.sessionGeneration !== this.sessionGeneration || params.turn.invalidated) {
      return;
    }
    if (this.behavior.dynamicTiming.enabled) {
      const targetIds: string[] = [];
      for (const seg of params.plannedMessage.segments) {
        if (seg.type === 'at' && seg.userId !== 'all' && seg.userId !== this.selfUserId) {
          targetIds.push(seg.userId);
        }
      }
      if (targetIds.length === 0 && !params.turn.triggerMessage.isSelf) {
        targetIds.push(params.turn.triggerMessage.sender.userId);
      }
      this.speakGate.getTopicTracker().registerBotMessageSent({
        platform: this.platform,
        groupId: this.groupId,
        message: params.botMsg,
        ...(params.turn.topicKey !== undefined ? { topicKey: params.turn.topicKey } : {}),
        targetUserIds: targetIds,
        nowMs: params.sentTimestamp,
      });
    }
    if (
      !this.behavior.conversationContinuation.enabled &&
      !this.behavior.semanticJudgment.enabled
    ) {
      return;
    }
    const { botMsg, plannedMessage, segmentIndex, turn, sentTimestamp } = params;

    const collectDirectAtTargets = (msg: OutgoingMessage): string[] => {
      const targets: string[] = [];
      for (const seg of msg.segments) {
        if (
          seg.type === 'at' &&
          seg.userId !== 'all' &&
          seg.userId !== this.selfUserId &&
          !this.speakGate.isKnownBotUserId(seg.userId)
        ) {
          targets.push(seg.userId);
        }
      }
      return targets;
    };

    const resolveReplyAuthor = async (
      replyId: string,
    ): Promise<{ userId: string; isBot: boolean; recalled: boolean } | null> => {
      if (replyId === turn.triggerMessage.messageId) {
        return {
          userId: turn.triggerMessage.sender.userId,
          isBot: this.speakGate.isBotSenderMessage(turn.triggerMessage),
          recalled: turn.triggerMessage.recalled === true || this.isMessageKnownRecalled(replyId),
        };
      }
      if (this.isMessageKnownRecalled(replyId)) {
        return { userId: '', isBot: false, recalled: true };
      }
      try {
        const stored = this.matchMessageGeneration(
          await this.readSessionMessage(replyId, turn.sessionGeneration),
          turn.sessionGeneration,
        );
        if (stored === null) {
          return null;
        }
        return {
          userId: stored.sender.userId,
          isBot: this.speakGate.isBotSenderMessage(stored),
          recalled: stored.recalled === true || this.isMessageKnownRecalled(replyId),
        };
      } catch {
        return null;
      }
    };

    for (const seg of plannedMessage.segments) {
      if (
        seg.type === 'at' &&
        seg.userId !== 'all' &&
        seg.userId !== this.selfUserId &&
        this.speakGate.isKnownBotUserId(seg.userId)
      ) {
        return;
      }
    }

    const targets = new Set<string>(collectDirectAtTargets(plannedMessage));
    const anchors = new Set<string>();

    if (plannedMessage.replyTo !== undefined) {
      const replyInfo = await resolveReplyAuthor(plannedMessage.replyTo);
      if (replyInfo !== null && !replyInfo.recalled) {
        if (replyInfo.isBot) {
          return;
        }
        if (replyInfo.userId.length > 0 && replyInfo.userId !== this.selfUserId) {
          targets.add(replyInfo.userId);
          anchors.add(plannedMessage.replyTo);
        }
      }
    }

    if (targets.size === 0 && segmentIndex > 0) {
      for (let i = 0; i < segmentIndex; i += 1) {
        const prevSeg = turn.segments[i]?.message;
        if (prevSeg === undefined) {
          continue;
        }
        for (const uid of collectDirectAtTargets(prevSeg)) {
          targets.add(uid);
        }
        if (prevSeg.replyTo !== undefined) {
          const prevReply = await resolveReplyAuthor(prevSeg.replyTo);
          if (prevReply !== null && !prevReply.recalled && !prevReply.isBot) {
            if (prevReply.userId.length > 0 && prevReply.userId !== this.selfUserId) {
              targets.add(prevReply.userId);
              anchors.add(prevSeg.replyTo);
            }
          }
        }
      }
    }

    if (targets.size === 0) {
      const triggerIsHuman =
        !turn.triggerMessage.isSelf &&
        turn.triggerMessage.sender.userId !== this.selfUserId &&
        !this.speakGate.isBotSenderMessage(turn.triggerMessage) &&
        turn.triggerMessage.recalled !== true &&
        !this.isMessageKnownRecalled(turn.triggerMessage.messageId);
      if (triggerIsHuman) {
        targets.add(turn.triggerMessage.sender.userId);
        anchors.add(turn.triggerMessage.messageId);
      }
    } else if (
      targets.has(turn.triggerMessage.sender.userId) &&
      turn.triggerMessage.recalled !== true &&
      !this.isMessageKnownRecalled(turn.triggerMessage.messageId)
    ) {
      anchors.add(turn.triggerMessage.messageId);
    }

    if (
      this.stopped ||
      targets.size === 0 ||
      turn.sessionGeneration !== this.sessionGeneration ||
      turn.invalidated
    ) {
      return;
    }

    if (this.behavior.semanticJudgment.enabled) {
      this.speakGate.recordRecentBotInteraction({
        platform: this.platform,
        groupId: this.groupId,
        message: botMsg,
        targetUserIds: [...targets],
        timestampMs: sentTimestamp,
      });
    }

    if (!this.behavior.conversationContinuation.enabled) {
      return;
    }

    const matchedQueued =
      plannedMessage.replyTo !== undefined
        ? this.findPendingContinuationByMessageId(plannedMessage.replyTo)
        : undefined;
    if (matchedQueued !== undefined) {
      this.removePendingContinuationByMessageId(matchedQueued.message.messageId);
    }

    const excludeThreadIds = new Set<string>();
    for (const [threadId, openingTriggerId] of turn.openedQuestionTriggers.entries()) {
      if (
        openingTriggerId === turn.triggerMessage.messageId &&
        (plannedMessage.replyTo === undefined || plannedMessage.replyTo === openingTriggerId)
      ) {
        excludeThreadIds.add(threadId);
      }
    }

    if (isBotQuestionMessage(botMsg)) {
      if (matchedQueued !== undefined && matchedQueued.threadId !== undefined) {
        this.speakGate.resolveContinuationByBotFollowUp({
          platform: this.platform,
          groupId: this.groupId,
          targetUserIds: [matchedQueued.message.sender.userId],
          threadIds: [matchedQueued.threadId],
          triggerTimestampMs: matchedQueued.message.timestamp,
          excludeThreadIds,
        });
      }
      const anchorTexts: string[] = [];
      if (
        anchors.has(turn.triggerMessage.messageId) &&
        turn.triggerMessage.recalled !== true &&
        !this.isMessageKnownRecalled(turn.triggerMessage.messageId)
      ) {
        const triggerText = extractMessageTextSegments(turn.triggerMessage);
        if (triggerText.length > 0) {
          anchorTexts.push(triggerText);
        }
      }
      const opened = this.speakGate.recordBotQuestionSent({
        platform: this.platform,
        groupId: this.groupId,
        message: botMsg,
        targetUserIds: [...targets],
        anchorMessageIds: [...anchors],
        ...(anchorTexts.length > 0 ? { anchorTexts } : {}),
        turnKey: `${turn.turnId}:v${turn.planVersion}`,
        timestampMs: sentTimestamp,
      });
      if (opened) {
        turn.openedQuestionTriggers.set(botMsg.messageId, turn.triggerMessage.messageId);
      }
    } else {
      const explicitThreadIds: string[] = [];
      const followUpTargets: string[] = [];
      if (matchedQueued !== undefined) {
        if (matchedQueued.threadId !== undefined) {
          explicitThreadIds.push(matchedQueued.threadId);
        }
        followUpTargets.push(matchedQueued.message.sender.userId);
      }
      if (!turn.triggerMessage.isSelf && !this.speakGate.isBotSenderMessage(turn.triggerMessage)) {
        const triggerSenderId = turn.triggerMessage.sender.userId;
        if (targets.has(triggerSenderId) && !followUpTargets.includes(triggerSenderId)) {
          followUpTargets.push(triggerSenderId);
        }
      }
      if (followUpTargets.length > 0) {
        const replyIds: string[] = [];
        if (plannedMessage.replyTo !== undefined) {
          replyIds.push(plannedMessage.replyTo);
        }
        const triggerReplyId = resolveReplyTargetMessageId(turn.triggerMessage);
        if (triggerReplyId !== undefined && !replyIds.includes(triggerReplyId)) {
          replyIds.push(triggerReplyId);
        }
        const triggerTs =
          matchedQueued !== undefined
            ? Math.max(matchedQueued.message.timestamp, turn.triggerMessage.timestamp)
            : turn.triggerMessage.timestamp;
        this.speakGate.resolveContinuationByBotFollowUp({
          platform: this.platform,
          groupId: this.groupId,
          targetUserIds: followUpTargets,
          ...(explicitThreadIds.length > 0 ? { threadIds: explicitThreadIds } : {}),
          ...(replyIds.length > 0 ? { replyToMessageIds: replyIds } : {}),
          triggerTimestampMs: triggerTs,
          excludeThreadIds,
        });
      }
    }
  }

  private async drainPendingContinuations(): Promise<void> {
    while (
      this.pendingContinuations.length > 0 &&
      !this.stopped &&
      this.sendable &&
      this.activeTurn === null &&
      this.activeJudgment === null &&
      !this.isBusyOrDebouncing()
    ) {
      const next = this.pendingContinuations.shift();
      if (next === undefined || this.isMessageKnownRecalled(next.message.messageId)) {
        continue;
      }
      let stored: ChatMessage | null;
      try {
        stored = this.matchMessageGeneration(
          await this.readSessionMessage(next.message.messageId, this.sessionGeneration),
          this.sessionGeneration,
        );
      } catch {
        stored = this.store.getMessageInSession !== undefined ? null : next.message;
      }
      if (
        this.stopped ||
        !this.sendable ||
        this.activeTurn !== null ||
        this.activeJudgment !== null ||
        this.isBusyOrDebouncing()
      ) {
        break;
      }
      if (
        stored === null ||
        stored.recalled === true ||
        this.isMessageKnownRecalled(next.message.messageId)
      ) {
        continue;
      }
      await this.evaluateGateForMessage(stored);
    }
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
      this.activeJudgment === null &&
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
        stored = this.matchMessageGeneration(
          await this.readSessionMessage(next.message.messageId, this.sessionGeneration),
          this.sessionGeneration,
        );
      } catch {
        stored = this.store.getMessageInSession !== undefined ? null : next.message;
      }

      if (
        this.stopped ||
        !this.sendable ||
        this.activeTurn !== null ||
        this.activeJudgment !== null ||
        this.isBusyOrDebouncing()
      ) {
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
          aliases: this.getMergedAliases(),
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.behavior.allowReplyToBots,
          store: this.createSessionScopedStore(this.sessionGeneration),
        });
      } catch {
        freshAddressing = next.addressing;
      }

      if (
        this.stopped ||
        !this.sendable ||
        this.activeTurn !== null ||
        this.activeJudgment !== null ||
        this.isBusyOrDebouncing()
      ) {
        break;
      }

      if (!freshAddressing.isDirectMention || this.isMessageKnownRecalled(stored.messageId)) {
        continue;
      }

      await this.evaluateGateForMessage(stored);
    }
  }

  private needsDynamicMemberVerification(): boolean {
    return (
      this.getMemberInfo !== undefined &&
      (this.allowedAtUserIds === undefined || this.groupMemberIds === undefined)
    );
  }

  private resolveStaticTurnAtPermissions(): {
    allowedAtUserIds?: ReadonlySet<string> | readonly string[];
    groupMemberIds?: ReadonlySet<string> | readonly string[];
  } {
    // Fail closed: without verified group membership info, structural @ is denied by default.
    return {
      ...(this.allowedAtUserIds !== undefined ? { allowedAtUserIds: this.allowedAtUserIds } : {}),
      ...(this.groupMemberIds !== undefined ? { groupMemberIds: this.groupMemberIds } : {}),
    };
  }

  private async resolveTurnAtPermissions(
    contextMessages: readonly ChatMessage[],
    triggerMessage: ChatMessage,
  ): Promise<{
    allowedAtUserIds?: ReadonlySet<string> | readonly string[];
    groupMemberIds?: ReadonlySet<string> | readonly string[];
  }> {
    if (!this.needsDynamicMemberVerification() || this.getMemberInfo === undefined) {
      return this.resolveStaticTurnAtPermissions();
    }

    const candidates = new Set<string>();
    const collectMessageCandidates = (msg: ChatMessage): void => {
      if (msg.platform !== this.platform || msg.groupId !== this.groupId || msg.recalled === true) {
        return;
      }
      if (!msg.isSelf && msg.sender.userId !== this.selfUserId) {
        candidates.add(msg.sender.userId);
      }
      for (const seg of msg.segments) {
        if (
          seg.type === 'at' &&
          seg.userId !== 'all' &&
          seg.userId !== this.selfUserId &&
          isValidAtUserId(seg.userId)
        ) {
          candidates.add(seg.userId);
        }
      }
    };

    if (this.allowedAtUserIds !== undefined) {
      for (const userId of this.allowedAtUserIds) {
        if (userId !== this.selfUserId && userId !== 'all') {
          candidates.add(userId);
        }
      }
    } else {
      for (const msg of contextMessages) {
        collectMessageCandidates(msg);
      }
      collectMessageCandidates(triggerMessage);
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

  private async handleDynamicInboundDuringActiveTurn(
    turn: ActiveTurn,
    message: ChatMessage,
    addressing: AddressingResult,
    isBotSender: boolean,
  ): Promise<void> {
    const isNonAnswer = isPureNonAnswerMessage(message);
    const isHumanQ = isHumanQuestionMessage(message, this.selfUserId, this.behavior.knownBotIds);
    const cont =
      !addressing.isDirectMention && this.behavior.conversationContinuation.enabled
        ? this.speakGate.peekContinuation(message, addressing)
        : undefined;
    const relation = classifyInboundRelativeToTurn({
      message,
      addressing,
      ...(turn.topicKey !== undefined ? { turnTopicKey: turn.topicKey } : {}),
      turnTriggerMessage: turn.triggerMessage,
      turnParticipantIds: turn.topicParticipantIds,
      turnTopicMessageIds: turn.topicMessageIds,
      ...(turn.continuationThreadId !== undefined
        ? { turnThreadId: turn.continuationThreadId }
        : {}),
      ...(cont !== undefined ? { continuation: cont } : {}),
      topicTracker: this.speakGate.getTopicTracker(),
      selfUserId: this.selfUserId,
      isHumanQuestion: isHumanQ,
      isNonAnswer,
    });

    if (relation === 'non_answer') {
      return;
    }

    if (relation === 'other_topic') {
      if (addressing.isDirectMention) {
        const nowMs = this.clock.now();
        if (
          isBotSender &&
          !this.speakGate.checkBotReplyRateLimit(this.platform, this.groupId, nowMs)
        ) {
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
          return;
        }
        this.enqueuePendingMention(message, addressing, turn.turnId);
      } else if (!isBotSender) {
        this.enqueuePendingDeferredInbound(message);
      }
      return;
    }

    if (isBotSender && !addressing.isDirectMention) {
      return;
    }

    if (relation === 'same_topic') {
      turn.topicParticipantIds.add(message.sender.userId);
      turn.topicMessageIds.add(message.messageId);
    }

    if (
      !turn.pendingPreSendMessages.some((entry) => entry.message.messageId === message.messageId)
    ) {
      turn.pendingPreSendMessages.push({ message, relation });
    }
    turn.hasUncheckedPreSendInbound = true;

    if (
      !this.behavior.dynamicTiming.preSendReevalEnabled ||
      this.state !== 'typing' ||
      turn.pendingTerminationAfterAck ||
      turn.pendingReplanAfterAck ||
      turn.pendingContextReplan
    ) {
      return;
    }

    if (turn.awaitingSegmentAck) {
      if (turn.inFlightSegmentDispatched) {
        if (addressing.isDirectMention && turn.replanCount >= 1) {
          this.enqueuePendingMention(message, addressing, turn.turnId);
        }
        return;
      }
      const outcome = await this.evaluateActiveTurnPreSend(turn, 'queued');
      if (
        this.stopped ||
        turn.invalidated ||
        this.activeTurn?.turnId !== turn.turnId ||
        !turn.awaitingSegmentAck
      ) {
        return;
      }
      if (outcome.action === 'cancel') {
        turn.pendingTerminationAfterAck = true;
        turn.terminationReason = outcome.reason;
        turn.inFlightPlanHandle?.cancel(outcome.reason);
      } else if (outcome.action === 'replan') {
        turn.pendingReplanAfterAck = true;
        turn.preSendFocus = outcome.focus;
        turn.terminationReason = outcome.reason;
        turn.inFlightPlanHandle?.cancel(outcome.reason);
      }
      return;
    }

    const outcome = await this.evaluateActiveTurnPreSend(turn, 'typing');
    if (
      this.stopped ||
      turn.invalidated ||
      this.activeTurn?.turnId !== turn.turnId ||
      this.state !== 'typing' ||
      turn.awaitingSegmentAck
    ) {
      return;
    }
    if (outcome.action === 'cancel') {
      if (turn.typingAbortController !== null) {
        turn.typingAbortController.abort();
        turn.typingAbortController = null;
      }
      turn.terminationReason = outcome.reason;
      await this.completeAndClearTurn(turn, outcome.reason);
    } else if (outcome.action === 'replan') {
      if (turn.typingAbortController !== null) {
        turn.typingAbortController.abort();
        turn.typingAbortController = null;
      }
      turn.preSendFocus = outcome.focus;
      await this.startReplanAttempt(turn, outcome.reason);
    }
  }

  private async evaluateActiveTurnPreSend(
    turn: ActiveTurn,
    stage: 'post_thinking' | 'typing' | 'queued' | 'pre_submit' | 'pre_dispatch',
    plannedReplyItems?: readonly PlannedReplyItem[],
  ): Promise<
    | { readonly action: 'proceed' }
    | { readonly action: 'cancel'; readonly reason: string }
    | {
        readonly action: 'replan';
        readonly reason: string;
        readonly focus: 'supplement' | 'correction' | 'followup';
      }
  > {
    const uncheckedEntries: PreSendInboundEntry[] = [];
    for (const entry of turn.pendingPreSendMessages) {
      const mid = entry.message.messageId;
      if (
        turn.checkedPreSendMessageIds.has(mid) ||
        this.isMessageKnownRecalled(mid) ||
        entry.message.recalled === true
      ) {
        continue;
      }
      let latestMsg = entry.message;
      try {
        const stored = this.matchMessageGeneration(
          await this.readSessionMessage(mid, turn.sessionGeneration),
          turn.sessionGeneration,
        );
        if (stored === null || stored.recalled === true || this.isMessageKnownRecalled(mid)) {
          continue;
        }
        latestMsg = stored;
      } catch {
        if (this.store.getMessageInSession !== undefined) {
          continue;
        }
      }
      uncheckedEntries.push({ message: latestMsg, relation: entry.relation });
    }

    if (
      this.stopped ||
      turn.invalidated ||
      this.activeTurn?.turnId !== turn.turnId ||
      !this.canTurnProceed(turn)
    ) {
      return { action: 'cancel', reason: turn.terminationReason ?? 'plan_invalidated' };
    }

    if (uncheckedEntries.length === 0) {
      turn.hasUncheckedPreSendInbound = false;
      return { action: 'proceed' };
    }

    const markChecked = (): void => {
      for (const e of uncheckedEntries) {
        turn.checkedPreSendMessageIds.add(e.message.messageId);
      }
      turn.hasUncheckedPreSendInbound = turn.pendingPreSendMessages.some(
        (e) =>
          !turn.checkedPreSendMessageIds.has(e.message.messageId) &&
          !this.isMessageKnownRecalled(e.message.messageId) &&
          e.message.recalled !== true,
      );
    };

    const sameTopicMsgs = uncheckedEntries
      .filter((e) => e.relation === 'same_topic')
      .map((e) => e.message);
    const ambiguousMsgs = uncheckedEntries
      .filter((e) => e.relation === 'ambiguous_for_topic')
      .map((e) => e.message);
    const allCandidateMsgs = uncheckedEntries.map((e) => e.message);

    if (sameTopicMsgs.some((m) => detectDeterministicPreSendClosure(m))) {
      this.emitLog({
        kind: 'plan_invalidated',
        detail: `Pre-send check (${stage}) cancelled turn ${turn.turnId}: topic ended`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: { action: 'skip', reason: 'pre_send_topic_ended', stage },
      });
      return { action: 'cancel', reason: 'pre_send_topic_ended' };
    }

    const deterministicPeerAnswered = detectDeterministicPeerAnswer({
      triggerMessage: turn.triggerMessage,
      newMessages: sameTopicMsgs,
      topicMessageIds: turn.topicMessageIds,
      selfUserId: this.selfUserId,
      knownBotIds: this.behavior.knownBotIds,
    });

    const canReplanNow = (): boolean => {
      if (turn.replanCount > 0 || turn.hasUnknownOutcome) {
        return false;
      }
      const nowMs = this.clock.now();
      if (nowMs >= turn.deadlineMs) {
        return false;
      }
      const limitCheck = this.checkReplanTriggerLimits(
        turn.triggerMessage,
        turn.isDirectMention,
        turn,
        nowMs,
      );
      if (!limitCheck.allowed) {
        return false;
      }
      return this.hasPassiveBudgetForReplan(turn.triggerMessage.messageId).allowed;
    };

    let semanticJudgeFailureReason: string | undefined;
    if (this.behavior.dynamicTiming.preSendUseSemanticJudge && this.preSendJudge?.isAvailable()) {
      const extraIds = [
        ...(turn.continuationQuestionMessageId !== undefined
          ? [turn.continuationQuestionMessageId]
          : []),
        ...turn.continuationAnchorMessageIds,
        ...turn.sentMessageIdsInTurn,
        ...allCandidateMsgs.map((m) => m.messageId),
      ];
      let rawContextMessages: ChatMessage[];
      try {
        rawContextMessages = await this.loadContextWithQuotedTarget(
          this.behavior.contextMessages,
          turn.triggerMessage,
          extraIds,
          turn.sessionGeneration,
        );
      } catch {
        rawContextMessages = [turn.triggerMessage];
      }
      const selectedPreSendContext = this.selectContextForTurn({
        rawMessages: rawContextMessages,
        triggerMessage: turn.triggerMessage,
        sessionGeneration: turn.sessionGeneration,
        personaVersion: turn.personaVersion,
        anchorMessageIds: extraIds,
        maxMessages: this.behavior.contextMessages,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
      });
      const contextMessages = selectedPreSendContext.messages;

      if (
        this.stopped ||
        turn.invalidated ||
        this.activeTurn?.turnId !== turn.turnId ||
        !this.canTurnProceed(turn)
      ) {
        return { action: 'cancel', reason: turn.terminationReason ?? 'plan_invalidated' };
      }

      const plannedTexts =
        plannedReplyItems !== undefined
          ? normalizePlannedReplyTexts(plannedReplyItems)
          : turn.segments
              .slice(turn.nextSegmentIndex)
              .map((s) => extractPlainText(s.message.segments).trim())
              .filter((t) => t.length > 0);

      const combinedSignal = AbortSignal.any([
        this.stopAbortController.signal,
        turn.turnTimeoutController.signal,
      ]);
      const judgeRes = await this.preSendJudge.evaluate({
        platform: this.platform,
        groupId: this.groupId,
        selfUserId: this.selfUserId,
        currentPersonaVersion: turn.personaVersion,
        triggerMessage: turn.triggerMessage,
        contextMessages,
        newMessages: allCandidateMsgs,
        plannedTexts,
        signal: combinedSignal,
      });

      if (
        this.stopped ||
        turn.invalidated ||
        this.activeTurn?.turnId !== turn.turnId ||
        !this.canTurnProceed(turn)
      ) {
        return { action: 'cancel', reason: turn.terminationReason ?? 'plan_invalidated' };
      }

      this.emitLog({
        kind: 'gate_decision',
        detail: `Pre-send judge (${stage}) decided ${judgeRes.status}${judgeRes.failureReason ? ` (${judgeRes.failureReason})` : ''}`,
        turnId: turn.turnId,
        planVersion: turn.planVersion,
        data: {
          action: judgeRes.status === 'still_valid' ? 'respond_now' : 'skip',
          reason: `pre_send_${judgeRes.status}`,
          stage,
          llmCalled: judgeRes.llmCalled,
          ...(judgeRes.failureReason !== undefined
            ? { failureReason: judgeRes.failureReason }
            : {}),
          ...(judgeRes.settledTokens !== undefined
            ? { settledTokens: judgeRes.settledTokens }
            : {}),
        },
      });

      if (judgeRes.ok) {
        if (judgeRes.status === 'still_valid') {
          markChecked();
          return { action: 'proceed' };
        }
        if (judgeRes.status === 'already_answered') {
          return { action: 'cancel', reason: 'pre_send_already_answered' };
        }
        if (judgeRes.status === 'topic_ended') {
          return { action: 'cancel', reason: 'pre_send_topic_ended' };
        }
        if (judgeRes.status === 'observe') {
          return { action: 'cancel', reason: 'pre_send_observe' };
        }
        if (judgeRes.status === 'needs_correction' || judgeRes.status === 'needs_supplement') {
          if (canReplanNow()) {
            return {
              action: 'replan',
              reason:
                judgeRes.status === 'needs_correction'
                  ? 'pre_send_needs_correction'
                  : 'pre_send_needs_supplement',
              focus: judgeRes.status === 'needs_correction' ? 'correction' : 'supplement',
            };
          }
          return {
            action: 'cancel',
            reason:
              judgeRes.status === 'needs_correction'
                ? 'pre_send_correction_replan_exhausted'
                : 'pre_send_supplement_replan_exhausted',
          };
        }
      } else {
        semanticJudgeFailureReason = judgeRes.failureReason ?? 'failed';
      }
    }

    if (deterministicPeerAnswered) {
      if (turn.isDirectMention && canReplanNow()) {
        return {
          action: 'replan',
          reason: 'pre_send_peer_reply_replan',
          focus: 'supplement',
        };
      }
      return { action: 'cancel', reason: 'pre_send_already_answered' };
    }

    const hasSenderFollowup = sameTopicMsgs.some(
      (m) => m.sender.userId === turn.triggerMessage.sender.userId,
    );
    const hasSameTopicPeerUpdate = sameTopicMsgs.some(
      (m) => m.sender.userId !== turn.triggerMessage.sender.userId,
    );

    if (semanticJudgeFailureReason !== undefined && semanticJudgeFailureReason !== 'not_eligible') {
      if (!turn.isDirectMention) {
        if (
          semanticJudgeFailureReason !== 'budget_exhausted' &&
          !hasSameTopicPeerUpdate &&
          ambiguousMsgs.length === 0 &&
          hasSenderFollowup &&
          canReplanNow()
        ) {
          return {
            action: 'replan',
            reason: 'pre_send_same_topic_followup',
            focus: 'followup',
          };
        }
        this.emitLog({
          kind: 'plan_invalidated',
          detail: `Pre-send check (${stage}) cancelled unconfirmed turn ${turn.turnId} (${semanticJudgeFailureReason})`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: {
            action: 'skip',
            reason: 'pre_send_unconfirmed',
            failureReason: semanticJudgeFailureReason,
            stage,
          },
        });
        return { action: 'cancel', reason: 'pre_send_unconfirmed' };
      }

      if (hasSameTopicPeerUpdate) {
        if (canReplanNow()) {
          return {
            action: 'replan',
            reason: 'pre_send_peer_reply_replan',
            focus: 'supplement',
          };
        }
        this.emitLog({
          kind: 'plan_invalidated',
          detail: `Pre-send check (${stage}) cancelled unconfirmed turn ${turn.turnId} (${semanticJudgeFailureReason})`,
          turnId: turn.turnId,
          planVersion: turn.planVersion,
          data: {
            action: 'skip',
            reason: 'pre_send_unconfirmed',
            failureReason: semanticJudgeFailureReason,
            stage,
          },
        });
        return { action: 'cancel', reason: 'pre_send_unconfirmed' };
      }
    }

    if (hasSenderFollowup && canReplanNow()) {
      return {
        action: 'replan',
        reason: 'pre_send_same_topic_followup',
        focus: 'followup',
      };
    }

    markChecked();
    return { action: 'proceed' };
  }

  private async runSerializedPreDispatchCheck(
    turnId: number,
    planVersion: number,
  ): Promise<boolean> {
    if (this.stopped || this.stopAbortController.signal.aborted) {
      return false;
    }
    const initialTurn = this.activeTurn;
    if (
      initialTurn === null ||
      initialTurn.turnId !== turnId ||
      initialTurn.planVersion !== planVersion ||
      !this.isSubmittedPlanValid(turnId, planVersion)
    ) {
      return false;
    }
    if (
      !initialTurn.hasUncheckedPreSendInbound &&
      this.pendingQueueTasks === 0 &&
      this.activeQueueTasks === 0
    ) {
      initialTurn.inFlightSegmentDispatched = true;
      return true;
    }

    let checkResult = false;
    const checkPromise = this.enqueue(async () => {
      const turn = this.activeTurn;
      if (
        this.stopped ||
        turn === null ||
        turn.turnId !== turnId ||
        turn.planVersion !== planVersion ||
        !this.isSubmittedPlanValid(turnId, planVersion)
      ) {
        checkResult = false;
        return;
      }
      if (turn.hasUncheckedPreSendInbound) {
        const outcome = await this.evaluateActiveTurnPreSend(turn, 'pre_dispatch');
        if (
          this.stopped ||
          turn.invalidated ||
          this.activeTurn?.turnId !== turnId ||
          this.activeTurn.planVersion !== planVersion
        ) {
          checkResult = false;
          return;
        }
        if (outcome.action === 'cancel') {
          turn.pendingTerminationAfterAck = true;
          turn.terminationReason = outcome.reason;
          checkResult = false;
          return;
        }
        if (outcome.action === 'replan') {
          turn.pendingReplanAfterAck = true;
          turn.preSendFocus = outcome.focus;
          turn.terminationReason = outcome.reason;
          checkResult = false;
          return;
        }
      }
      if (this.isSubmittedPlanValid(turnId, planVersion) && !turn.hasUncheckedPreSendInbound) {
        turn.inFlightSegmentDispatched = true;
        checkResult = true;
      } else {
        checkResult = false;
      }
    });

    const abortPromise = new Promise<void>((resolve) => {
      const combined = AbortSignal.any([
        this.stopAbortController.signal,
        initialTurn.turnTimeoutController.signal,
      ]);
      if (combined.aborted) {
        resolve();
        return;
      }
      combined.addEventListener('abort', () => resolve(), { once: true });
    });

    await Promise.race([checkPromise, abortPromise]);
    return !this.stopped && checkResult;
  }

  private async drainPendingDeferredInbound(): Promise<void> {
    while (
      this.pendingDeferredInbound.length > 0 &&
      !this.stopped &&
      this.sendable &&
      this.activeTurn === null &&
      this.activeJudgment === null
    ) {
      const next = this.pendingDeferredInbound.shift();
      if (next === undefined || this.isMessageKnownRecalled(next.messageId)) {
        continue;
      }
      let stored: ChatMessage | null;
      try {
        stored = this.matchMessageGeneration(
          await this.readSessionMessage(next.messageId, this.sessionGeneration),
          this.sessionGeneration,
        );
      } catch {
        stored = this.store.getMessageInSession !== undefined ? null : next;
      }
      if (
        this.stopped ||
        !this.sendable ||
        this.activeTurn !== null ||
        this.activeJudgment !== null
      ) {
        break;
      }
      if (
        stored === null ||
        stored.recalled === true ||
        this.isMessageKnownRecalled(next.messageId)
      ) {
        continue;
      }
      await this.evaluateGateForMessage(stored);
    }
  }

  private scheduleRemainingGateWindows(): void {
    if (
      !this.behavior.dynamicTiming.enabled ||
      this.stopped ||
      !this.sendable ||
      this.activeTurn !== null ||
      this.activeJudgment !== null ||
      this.state === 'debouncing'
    ) {
      return;
    }
    const nextFlushAt = this.speakGate.getNextPendingFlushAtMs(this.groupId, this.platform);
    if (nextFlushAt === null) {
      return;
    }
    this.cancelCooldownTimer();
    this.transitionState('debouncing', 'pending_topic_window');
    this.scheduleDebounceTimer(nextFlushAt);
  }

  private async drainAndScheduleRemaining(): Promise<void> {
    await this.drainPendingMentions();
    await this.drainPendingContinuations();
    await this.drainPendingDeferredInbound();
    this.scheduleRemainingGateWindows();
  }
}

export interface GroupSessionManagerOptions {
  readonly adapter: Pick<
    PlatformAdapter,
    'platform' | 'selfUserId' | 'selfDisplayName' | 'onEvent' | 'getMemberInfo'
  > & { readonly capabilities?: Pick<AdapterCapabilities, 'canSendImage'> };
  readonly botNickname?: string | (() => string);
  readonly personaAliases?: readonly string[] | (() => readonly string[]);
  readonly persona?: Persona | (() => Persona);
  readonly refreshPersona?: () => Promise<unknown>;
  readonly store: Store;
  readonly speakGate: SpeakGate;
  readonly responder: Pick<Responder, 'respond'>;
  readonly sendScheduler: SendScheduler;
  readonly budgetLedger?: BudgetLedger;
  readonly dailySendLedger?: DailySendLedger;
  readonly semanticJudge?: SemanticJudge;
  readonly preSendJudge?: PreSendJudge;
  readonly semanticRetrieval?: SemanticRetrievalService;
  readonly socialRelationshipService?: SocialRelationshipService;
  readonly backgroundReflectionService?: BackgroundReflectionService;
  readonly behavior?: BehaviorConfig;
  readonly humanize?: HumanizeConfig;
  readonly allowedGroups?: readonly string[];
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly isGroupKnown?: (groupId: string) => boolean;
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
  readonly resolveMediaDescriptionsForTurn?: GroupSessionOptions['resolveMediaDescriptionsForTurn'];
  readonly stickerSelector?: StickerSelector;
  readonly stickersConfig?: StickersConfig;
  readonly isReadOnlyDryRun?: boolean;
  readonly degradeFixedReplyEnabled?: boolean;
  readonly onLog?: (entry: SessionLogEntry) => void;
  /** Optional diagnostic hook invoked after each persisted group-state hydration retry. */
  readonly onGroupStateHydrationRetry?: (info: { readonly recovered: boolean }) => void;
}

/**
 * Routes adapter events across multiple concurrent groups to isolated per-group
 * `GroupSession` instances sharing the same Store, SpeakGate, BudgetLedger, and SendScheduler.
 */
export class GroupSessionManager {
  private readonly options: GroupSessionManagerOptions;
  private readonly clock: SimClock;
  private readonly allowedGroupsSet: ReadonlySet<string>;
  private humanizeConfig: HumanizeConfig;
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
    this.humanizeConfig = options.humanize ?? DEFAULT_HUMANIZE_CONFIG;
  }

  setHumanizeConfig(next: HumanizeConfig): void {
    this.humanizeConfig = next;
    for (const session of this.sessions.values()) {
      session.setHumanizeConfig(next);
    }
  }

  private isGroupAllowed(groupId: string): boolean {
    if (this.options.isGroupAllowed !== undefined) {
      return this.options.isGroupAllowed(groupId);
    }
    return this.allowedGroupsSet.has(groupId);
  }

  private isGroupKnown(groupId: string): boolean {
    if (this.options.isGroupKnown !== undefined) {
      return this.options.isGroupKnown(groupId);
    }
    return this.isGroupAllowed(groupId);
  }

  private getBehavior(): BehaviorConfig {
    return this.options.behavior ?? DEFAULT_BEHAVIOR_CONFIG;
  }

  private isRealtimeExternalCreatedEvent(
    event: AdapterEvent,
  ): event is Extract<AdapterEvent, { type: 'message.created' }> {
    if (event.type !== 'message.created') {
      return false;
    }
    const selfUserId = this.options.adapter.selfUserId;
    return (
      event.message.platform === this.options.adapter.platform &&
      event.message.isHistoryBackfill !== true &&
      !event.message.isSelf &&
      (selfUserId.length === 0 || event.message.sender.userId !== selfUserId)
    );
  }

  private emitPreGateExit(groupId: string, reason: PreGateExitReason): void {
    try {
      this.options.onLog?.({
        timestamp: this.clock.now(),
        platform: this.options.adapter.platform,
        groupId,
        kind: 'pre_gate_exit',
        state: this.stopped ? 'stopped' : 'idle',
        detail: `pre_gate_exit (${reason})`,
        data: { reason },
      });
    } catch {
      void 0;
    }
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

  private persistDirectSendabilityEvent(
    event: Extract<AdapterEvent, { type: 'group.sendabilityChanged' }>,
  ): Promise<void> {
    if (this.options.store.upsertGroupState === undefined) {
      return Promise.resolve();
    }
    return this.trackDirectOp(
      (async () => {
        const existing = await this.options.store.getGroupState?.({
          platform: event.platform,
          groupId: event.groupId,
        });
        const currentStatus = existing?.sendabilityStatus ?? 'sendable';
        const currentTimestamp =
          existing !== null && existing !== undefined
            ? resolvePersistedSendabilityTimestamp(existing)
            : null;
        const decision = evaluateSendabilityTransition({
          currentStatus,
          currentTimestamp,
          incomingStatus: event.status,
          incomingReason: event.reason,
          incomingTimestamp: event.timestamp,
          incomingRaw: event.raw,
          nowMs: this.clock.now(),
        });
        if (!decision.accepted) {
          return;
        }
        await this.options.store.upsertGroupState!({
          platform: event.platform,
          groupId: event.groupId,
          adminMuted: existing?.adminMuted ?? false,
          sendabilityStatus: decision.nextStatus,
          lastSendabilityTimestamp: decision.nextTimestamp,
          activityOverride: existing?.activityOverride ?? null,
          updatedAt: this.clock.now(),
        });
      })(),
    );
  }

  getOrCreateSession(groupId: string): GroupSession | null {
    if (this.stopped) {
      return null;
    }
    if (!this.isGroupAllowed(groupId)) {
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
      ...(this.options.personaAliases !== undefined
        ? { personaAliases: this.options.personaAliases }
        : {}),
      ...(this.options.persona !== undefined ? { persona: this.options.persona } : {}),
      ...(this.options.refreshPersona !== undefined
        ? { refreshPersona: this.options.refreshPersona }
        : {}),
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
      ...(this.options.semanticJudge !== undefined
        ? { semanticJudge: this.options.semanticJudge }
        : {}),
      ...(this.options.preSendJudge !== undefined
        ? { preSendJudge: this.options.preSendJudge }
        : {}),
      ...(this.options.semanticRetrieval !== undefined
        ? { semanticRetrieval: this.options.semanticRetrieval }
        : {}),
      ...(this.options.socialRelationshipService !== undefined
        ? { socialRelationshipService: this.options.socialRelationshipService }
        : {}),
      ...(this.options.backgroundReflectionService !== undefined
        ? { backgroundReflectionService: this.options.backgroundReflectionService }
        : {}),
      ...(this.options.behavior !== undefined ? { behavior: this.options.behavior } : {}),
      humanize: this.humanizeConfig,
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
      ...(this.options.onGroupStateHydrationRetry !== undefined
        ? { onGroupStateHydrationRetry: this.options.onGroupStateHydrationRetry }
        : {}),
    });
    this.sessions.set(groupId, existing);
    this.scheduleIdleSweepTimer();
    return existing;
  }

  async handleEvent(
    event: AdapterEvent,
    options?: { readonly personaFresh?: boolean },
  ): Promise<void> {
    if (this.stopped) {
      if (this.isRealtimeExternalCreatedEvent(event)) {
        this.emitPreGateExit(event.message.groupId, 'session_stopped');
      }
      return;
    }
    const platform = event.type === 'message.created' ? event.message.platform : event.platform;
    const groupId = event.type === 'message.created' ? event.message.groupId : event.groupId;

    if (platform !== this.options.adapter.platform) {
      return;
    }
    const allowed = this.isGroupAllowed(groupId);
    const existingSession = this.sessions.get(groupId);
    const isKnownRemoval =
      !allowed &&
      event.type === 'group.sendabilityChanged' &&
      event.status === 'removed' &&
      (existingSession !== undefined || this.isGroupKnown(groupId));
    if (!allowed && !isKnownRemoval) {
      if (this.isRealtimeExternalCreatedEvent(event)) {
        this.emitPreGateExit(event.message.groupId, 'group_not_allowed');
      }
      return;
    }

    if (isKnownRemoval) {
      if (existingSession !== undefined) {
        await existingSession.handleEvent(event, options);
        this.scheduleIdleSweepTimer();
        return;
      }
      await this.persistDirectSendabilityEvent(event);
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
        this.options.speakGate.recordMessageRecalled(
          event.platform,
          event.groupId,
          event.messageId,
        );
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
        if (this.isRealtimeExternalCreatedEvent(event)) {
          this.emitPreGateExit(event.message.groupId, 'session_unavailable');
        }
        await this.trackDirectOp(this.options.store.insertMessage(event.message));
      } else if (event.type === 'group.sendabilityChanged') {
        await this.persistDirectSendabilityEvent(event);
      }
      return;
    }
    await session.handleEvent(event, options);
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
  gateLlmClient?: LlmClient;
  semanticJudge?: SemanticJudge;
  budgetLedger: BudgetLedger;
  persona?: Persona;
  stickerSelector?: StickerSelector;
  toolRegistry?: ToolRegistry;
  clock?: SimClock;
  random?: GateRandomSource;
  onLog?: (entry: SessionLogEntry) => void;
}): GroupSessionManager {
  const clock = params.clock ?? new SystemClock();
  const dynamicCandidate = params.adapter as PlatformAdapter & {
    isAllowAllGroupsEnabled?: () => boolean;
    isGroupAllowed?: (groupId: string) => boolean;
    isGroupKnown?: (groupId: string) => boolean;
  };
  const useDynamicPolicy =
    params.adapter.platform === 'qqbot' &&
    params.config.qqbot.allowAllGroups &&
    typeof dynamicCandidate.isGroupAllowed === 'function' &&
    (dynamicCandidate.isAllowAllGroupsEnabled?.() ?? false);
  const isGroupAllowed = useDynamicPolicy
    ? (groupId: string) => dynamicCandidate.isGroupAllowed!(groupId)
    : undefined;
  const isGroupKnown =
    useDynamicPolicy && typeof dynamicCandidate.isGroupKnown === 'function'
      ? (groupId: string) => dynamicCandidate.isGroupKnown!(groupId)
      : undefined;

  const personaAliases = extractPersonaAliases(params.persona);
  const socialDecision = params.config.behavior.socialDecision.enabled
    ? createSocialDecisionFromConfig({
        config: params.config,
        llmClient: params.gateLlmClient ?? params.llmClient,
        clock,
      })
    : undefined;
  const speakGate = new SpeakGate({
    selfUserId: params.adapter.selfUserId,
    behavior: params.config.behavior,
    personaAliases,
    personaInterests: params.persona?.interests ?? [],
    ...(socialDecision !== undefined ? { socialDecision } : {}),
    extraAliases: () => {
      const name = params.adapter.selfDisplayName?.trim();
      if (name === undefined || name.length === 0) {
        return [];
      }
      if (
        params.adapter.platform === 'sim' &&
        params.persona !== undefined &&
        name === params.persona.name
      ) {
        return [];
      }
      return [name];
    },
    allowedGroups: params.config.groups.allowlist,
    ...(isGroupAllowed !== undefined ? { isGroupAllowed } : {}),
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

  const semanticJudge =
    params.semanticJudge ??
    (params.config.behavior.semanticJudgment.enabled
      ? createSemanticJudgeFromConfig({
          config: params.config,
          llmClient: params.gateLlmClient ?? params.llmClient,
          budgetLedger: params.budgetLedger,
          clock,
        })
      : undefined);

  return new GroupSessionManager({
    adapter: params.adapter,
    ...(params.persona !== undefined ? { botNickname: params.persona.name } : {}),
    personaAliases,
    ...(params.persona !== undefined ? { persona: params.persona } : {}),
    store: params.store,
    speakGate,
    responder,
    sendScheduler,
    budgetLedger: params.budgetLedger,
    dailySendLedger: sendScheduler.getDailySendLedger(),
    ...(semanticJudge !== undefined ? { semanticJudge } : {}),
    behavior: params.config.behavior,
    humanize: params.config.humanize,
    allowedGroups: params.config.groups.allowlist,
    ...(isGroupAllowed !== undefined ? { isGroupAllowed } : {}),
    ...(isGroupKnown !== undefined ? { isGroupKnown } : {}),
    clock,
    ...(params.random !== undefined ? { random: params.random } : {}),
    ...(params.stickerSelector !== undefined ? { stickerSelector: params.stickerSelector } : {}),
    stickersConfig: params.config.stickers,
    isReadOnlyDryRun: params.adapter.platform === 'qqbot' && !params.config.qqbot.allowSend,
    degradeFixedReplyEnabled: params.config.budget.degradeAction === 'fixed_reply',
    ...(params.onLog !== undefined ? { onLog: params.onLog } : {}),
  });
}
