import type {
  ActivityTierConfig,
  BehaviorActivity,
  BehaviorConfig,
  BehaviorMentionQuotaConfig,
} from '../config/index.js';
import type { SemanticRetrievalService } from '../memory/semantic-retrieval.js';
import type { Store } from '../store/index.js';
import type {
  SocialDecisionRequest,
  SocialDecisionResult,
  SocialDecisionService,
} from './social-decision.js';
import {
  detectAddressing,
  detectAddressingSync,
  mergeBotAliases,
  resolveReplyTargetMessageId,
  type AddressingResult,
} from './addressing.js';
import {
  ConversationContinuationTracker,
  type BotQuestionThread,
  type ContinuationCandidate,
  type ContinuationCandidateReason,
  type ContinuationEvaluation,
  type ContinuationMatchStatus,
  type ContinuationNoneReason,
  type ContinuationStrongEvidence,
  type GroupContinuationSnapshot,
  type OpenHumanQuestion,
} from './continuation.js';
import { extractPlainText, type ChatMessage, type Platform } from './events.js';
import { GroupMoodTracker } from './mood.js';
import type { PersonaInterest } from './persona.js';
import {
  computeInterestMultiplier,
  computeOptionalParticipationAdjustment,
  normalizeConditionalRoll,
  type OptionalParticipationAdjustment,
} from './participation.js';
import {
  detectSemanticJudgmentNeed,
  hasAtAllDirection,
  isDirectedAtOtherMember,
} from './semantic-judge.js';
import {
  TOPIC_SCENARIO_PRIORITY,
  TopicTracker,
  classifyTopicScenario,
  computeDynamicScenarioWaitMs,
  type TopicResolution,
  type TopicScenario,
} from './timing.js';

export type {
  BotQuestionThread,
  ContinuationCandidate,
  ContinuationCandidateReason,
  ContinuationEvaluation,
  ContinuationMatchStatus,
  ContinuationNoneReason,
  ContinuationStrongEvidence,
  GroupContinuationSnapshot,
  OpenHumanQuestion,
};

export interface GateClock {
  now(): number;
}

export type GateRandomSource = () => number;

export type GateAction = 'respond_now' | 'debounce' | 'judge' | 'skip';

export type GateDecisionReason =
  | 'direct_mention'
  | 'strong_continuation'
  | 'semantic_judgment_needed'
  | 'probability_hit'
  | 'probability_miss'
  | 'debounce_non_mention'
  | 'debounce_mention'
  | 'debounce_merged_mention'
  | 'debounce_window_active'
  | 'already_handled_opportunity'
  | 'history_backfill'
  | 'self_message'
  | 'not_admitted'
  | 'duplicate_message'
  | 'blacklisted_user'
  | 'known_bot'
  | 'group_not_allowed'
  | 'group_not_sendable'
  | 'group_rate_limit'
  | 'bot_reply_rate_limit'
  | 'speaker_reply_loop_limit'
  | 'mention_quota_exceeded'
  | 'budget_exhausted'
  | 'repetition_suppressed'
  | 'non_mention_disabled'
  | 'no_pending_window';

export interface GateDecision {
  readonly action: GateAction;
  readonly reason: GateDecisionReason;
  readonly delayMs?: number;
  readonly flushAtMs?: number;
  readonly addressing?: AddressingResult;
  readonly probability?: number;
  readonly hasWeakSignal?: boolean;
  readonly hasUnansweredQuestion?: boolean;
  readonly hasAnsweredQuestion?: boolean;
  readonly quotaConsumed?: boolean;
  readonly quotaScope?: 'user' | 'group' | 'global';
  readonly triggerMessage?: ChatMessage;
  readonly continuation?: ContinuationEvaluation;
  readonly windowMessages?: readonly ChatMessage[];
  readonly candidateMessageIds?: readonly string[];
  readonly semanticThreads?: readonly BotQuestionThread[];
  readonly addressingByMessageId?: ReadonlyMap<string, AddressingResult>;
  readonly topicKey?: string;
  readonly scenario?: TopicScenario;
  readonly hasWaitedBefore?: boolean;
  readonly participation?: OptionalParticipationAdjustment;
  /** Conditional uniform draw in [0, 1) reused for single-sampling intent retention. */
  readonly optionalParticipationRoll?: number;
}

export interface PendingWindowSnapshot {
  readonly platform: Platform;
  readonly groupId: string;
  readonly openedAtMs: number;
  readonly debounceUntilMs: number;
  readonly hardDeadlineMs: number;
  readonly hasDirectMention: boolean;
  readonly hasWeakSignal: boolean;
  readonly hasStrongContinuation?: boolean;
  readonly hasUnansweredQuestion?: boolean;
  readonly hasAnsweredQuestion?: boolean;
  readonly mentionUserIds: readonly string[];
  readonly latestMessage: ChatMessage;
  readonly triggerMessage: ChatMessage;
  readonly continuation?: ContinuationEvaluation;
  readonly topicKey?: string;
  readonly scenario?: TopicScenario;
  readonly semanticWaitCount?: number;
}

export interface GroupActivityTrackerOptions {
  clock?: GateClock;
  /** Retention window for inbound message rate calculation (default: 300_000ms). */
  activityRetentionMs?: number;
  /** Retention window for bot outbound timestamps (default: 300_000ms). */
  botReplyRetentionMs?: number;
  /** Retention window for repetition signatures (default: 300_000ms). */
  signatureRetentionMs?: number;
}

interface SignatureEntry {
  timestamp: number;
  signature: string;
}

const DEFAULT_ACTIVITY_RETENTION_MS = 300_000;
const DEFAULT_RATE_WINDOW_MS = 60_000;
const SYSTEM_GATE_CLOCK: GateClock = { now: () => Date.now() };

function pruneTimestamps(timestamps: number[], cutoffExclusive: number): void {
  let removeCount = 0;
  while (removeCount < timestamps.length && (timestamps[removeCount] ?? 0) <= cutoffExclusive) {
    removeCount += 1;
  }
  if (removeCount > 0) {
    timestamps.splice(0, removeCount);
  }
}

function countInSlidingWindow(
  timestamps: readonly number[],
  windowMs: number,
  nowMs: number,
): number {
  if (windowMs <= 0) {
    return 0;
  }
  const cutoffExclusive = nowMs - windowMs;
  let count = 0;
  for (let i = timestamps.length - 1; i >= 0; i -= 1) {
    const ts = timestamps[i];
    if (ts === undefined || ts <= cutoffExclusive) {
      break;
    }
    if (ts <= nowMs) {
      count += 1;
    }
  }
  return count;
}

function countRateLimitWindow(
  timestamps: readonly number[],
  windowMs: number,
  nowMs: number,
): number {
  if (windowMs <= 0) {
    return 0;
  }
  const cutoffExclusive = nowMs - windowMs;
  let count = 0;
  // Full scan (no early break) so rolled-back/out-of-order entries never mask valid in-window hits.
  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = timestamps[i];
    if (ts !== undefined && ts > cutoffExclusive) {
      // Include timestamps ahead of nowMs so clock rollback conservatively over-blocks rather than relaxing.
      count += 1;
    }
  }
  return count;
}

function insertSortedAndPruneRateLimit(
  timestamps: number[],
  timestampMs: number,
  retentionWindowMs: number,
): void {
  timestamps.push(timestampMs);
  if (timestamps.length > 1 && (timestamps[timestamps.length - 2] ?? 0) > timestampMs) {
    timestamps.sort((a, b) => a - b);
  }
  if (retentionWindowMs > 0) {
    pruneTimestamps(timestamps, timestampMs - retentionWindowMs);
  }
}

function sweepAndGetBoundedRateBucket(
  map: Map<string, number[]>,
  key: string,
  maxKeys: number,
  nowMs: number,
  retentionWindowMs: number,
): number[] {
  const existing = map.get(key);
  if (existing !== undefined) {
    map.delete(key);
    map.set(key, existing);
    return existing;
  }

  if (map.size >= maxKeys) {
    const cutoffExclusive = nowMs - retentionWindowMs;
    for (const [candidateKey, list] of map.entries()) {
      pruneTimestamps(list, cutoffExclusive);
      if (list.length === 0) {
        map.delete(candidateKey);
      }
      if (map.size < maxKeys) {
        break;
      }
    }
    while (map.size >= maxKeys) {
      const oldestKey = map.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      map.delete(oldestKey);
    }
  }

  const created: number[] = [];
  map.set(key, created);
  return created;
}

/**
 * Tracks per-group recent inbound message rate, bot reply timestamps/cooldowns,
 * and short-term message signatures for repetition detection.
 */
export class GroupActivityTracker {
  private readonly clock: GateClock;
  private readonly activityRetentionMs: number;
  private readonly botReplyRetentionMs: number;
  private readonly signatureRetentionMs: number;

  private readonly inboundByKey = new Map<string, number[]>();
  private readonly botSentByKey = new Map<string, number[]>();
  private readonly lastBotReplyByKey = new Map<string, number>();
  private readonly signaturesByKey = new Map<string, SignatureEntry[]>();

  constructor(options: GroupActivityTrackerOptions = {}) {
    this.clock = options.clock ?? SYSTEM_GATE_CLOCK;
    this.activityRetentionMs = options.activityRetentionMs ?? DEFAULT_ACTIVITY_RETENTION_MS;
    this.botReplyRetentionMs = options.botReplyRetentionMs ?? DEFAULT_ACTIVITY_RETENTION_MS;
    this.signatureRetentionMs = options.signatureRetentionMs ?? DEFAULT_ACTIVITY_RETENTION_MS;
  }

  recordInboundMessage(groupKey: string, timestampMs: number = this.clock.now()): void {
    let list = this.inboundByKey.get(groupKey);
    if (list === undefined) {
      list = [];
      this.inboundByKey.set(groupKey, list);
    }
    list.push(timestampMs);
    if (list.length > 1 && (list[list.length - 2] ?? 0) > timestampMs) {
      list.sort((a, b) => a - b);
    }
    pruneTimestamps(list, timestampMs - this.activityRetentionMs);
  }

  recordBotReply(groupKey: string, timestampMs: number = this.clock.now()): void {
    this.recordBotSendAttempt(groupKey, timestampMs);

    const prevLast = this.lastBotReplyByKey.get(groupKey);
    if (prevLast === undefined || timestampMs > prevLast) {
      this.lastBotReplyByKey.set(groupKey, timestampMs);
    }
  }

  recordBotSendAttempt(groupKey: string, timestampMs: number = this.clock.now()): void {
    let list = this.botSentByKey.get(groupKey);
    if (list === undefined) {
      list = [];
      this.botSentByKey.set(groupKey, list);
    }
    list.push(timestampMs);
    if (list.length > 1 && (list[list.length - 2] ?? 0) > timestampMs) {
      list.sort((a, b) => a - b);
    }
    pruneTimestamps(list, timestampMs - this.botReplyRetentionMs);
  }

  recordSignature(
    groupKey: string,
    signature: string,
    timestampMs: number = this.clock.now(),
    retentionMs?: number,
  ): void {
    let entries = this.signaturesByKey.get(groupKey);
    if (entries === undefined) {
      entries = [];
      this.signaturesByKey.set(groupKey, entries);
    }
    entries.push({ timestamp: timestampMs, signature });
    const effectiveRetention = Math.max(this.signatureRetentionMs, retentionMs ?? 0);
    const cutoff = timestampMs - effectiveRetention;
    while (entries.length > 0 && (entries[0]?.timestamp ?? 0) <= cutoff) {
      entries.shift();
    }
  }

  getSignatureCount(
    groupKey: string,
    signature: string,
    windowMs: number,
    nowMs: number = this.clock.now(),
  ): number {
    if (windowMs <= 0) {
      return 0;
    }
    const entries = this.signaturesByKey.get(groupKey);
    if (entries === undefined || entries.length === 0) {
      return 0;
    }
    const cutoffExclusive = nowMs - windowMs;
    let count = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      if (!entry || entry.timestamp <= cutoffExclusive) {
        break;
      }
      if (entry.timestamp <= nowMs && entry.signature === signature) {
        count += 1;
      }
    }
    return count;
  }

  getLastBotReplyAt(groupKey: string): number | null {
    return this.lastBotReplyByKey.get(groupKey) ?? null;
  }

  getMsSinceLastBotReply(groupKey: string, nowMs: number = this.clock.now()): number | null {
    const last = this.lastBotReplyByKey.get(groupKey);
    if (last === undefined) {
      return null;
    }
    return Math.max(0, nowMs - last);
  }

  getBotMessageCountInWindow(
    groupKey: string,
    windowMs: number = DEFAULT_RATE_WINDOW_MS,
    nowMs: number = this.clock.now(),
  ): number {
    const list = this.botSentByKey.get(groupKey);
    return list !== undefined ? countInSlidingWindow(list, windowMs, nowMs) : 0;
  }

  getRecentMessageCount(
    groupKey: string,
    windowMs: number = DEFAULT_RATE_WINDOW_MS,
    nowMs: number = this.clock.now(),
  ): number {
    const list = this.inboundByKey.get(groupKey);
    return list !== undefined ? countInSlidingWindow(list, windowMs, nowMs) : 0;
  }

  /** Returns recent inbound message rate in messages per minute. */
  getGroupActivityRate(
    groupKey: string,
    windowMs: number = DEFAULT_RATE_WINDOW_MS,
    nowMs: number = this.clock.now(),
  ): number {
    if (windowMs <= 0) {
      return 0;
    }
    const count = this.getRecentMessageCount(groupKey, windowMs, nowMs);
    return count / (windowMs / 60_000);
  }

  resetGroup(groupKey: string): void {
    this.inboundByKey.delete(groupKey);
    this.botSentByKey.delete(groupKey);
    this.lastBotReplyByKey.delete(groupKey);
    this.signaturesByKey.delete(groupKey);
  }

  clear(): void {
    this.inboundByKey.clear();
    this.botSentByKey.clear();
    this.lastBotReplyByKey.clear();
    this.signaturesByKey.clear();
  }
}

export interface MentionQuotaTarget {
  platform?: Platform;
  groupId: string;
  userId: string;
}

export interface MentionQuotaCheckResult {
  readonly allowed: boolean;
  readonly exceededScope?: 'user' | 'group' | 'global';
  readonly remaining: {
    readonly user: number;
    readonly group: number;
    readonly global: number;
  };
}

export interface MentionQuotaConsumeResult extends MentionQuotaCheckResult {
  readonly consumed: boolean;
}

/**
 * Sliding-window mention call quota tracker enforcing per-user, per-group, and global limits.
 * Quota is deducted atomically only immediately prior to allowing a model call.
 */
export class MentionQuotaTracker {
  private readonly quota: BehaviorMentionQuotaConfig;
  private readonly clock: GateClock;
  private readonly globalTimestamps: number[] = [];
  private readonly groupTimestamps = new Map<string, number[]>();
  private readonly userTimestamps = new Map<string, number[]>();

  constructor(quota: BehaviorMentionQuotaConfig, clock: GateClock = SYSTEM_GATE_CLOCK) {
    this.quota = quota;
    this.clock = clock;
  }

  private resolveKeys(target: MentionQuotaTarget): { userKey: string; groupKey: string } {
    const prefix = target.platform !== undefined ? `${target.platform}:` : '';
    return {
      userKey: `${prefix}${target.userId}`,
      groupKey: `${prefix}${target.groupId}`,
    };
  }

  checkQuota(
    target: MentionQuotaTarget,
    nowMs: number = this.clock.now(),
  ): MentionQuotaCheckResult {
    const cutoffExclusive = nowMs - this.quota.windowMs;
    const { userKey, groupKey } = this.resolveKeys(target);

    pruneTimestamps(this.globalTimestamps, cutoffExclusive);
    const groupBucket = this.groupTimestamps.get(groupKey);
    if (groupBucket !== undefined) {
      pruneTimestamps(groupBucket, cutoffExclusive);
      if (groupBucket.length === 0) {
        this.groupTimestamps.delete(groupKey);
      }
    }
    const userBucket = this.userTimestamps.get(userKey);
    if (userBucket !== undefined) {
      pruneTimestamps(userBucket, cutoffExclusive);
      if (userBucket.length === 0) {
        this.userTimestamps.delete(userKey);
      }
    }

    const userUsed =
      userBucket !== undefined && userBucket.length > 0
        ? countRateLimitWindow(userBucket, this.quota.windowMs, nowMs)
        : 0;
    const groupUsed =
      groupBucket !== undefined && groupBucket.length > 0
        ? countRateLimitWindow(groupBucket, this.quota.windowMs, nowMs)
        : 0;
    const globalUsed = countRateLimitWindow(this.globalTimestamps, this.quota.windowMs, nowMs);

    const remaining = {
      user: Math.max(0, this.quota.perUser - userUsed),
      group: Math.max(0, this.quota.perGroup - groupUsed),
      global: Math.max(0, this.quota.global - globalUsed),
    };

    if (userUsed >= this.quota.perUser) {
      return { allowed: false, exceededScope: 'user', remaining };
    }
    if (groupUsed >= this.quota.perGroup) {
      return { allowed: false, exceededScope: 'group', remaining };
    }
    if (globalUsed >= this.quota.global) {
      return { allowed: false, exceededScope: 'global', remaining };
    }

    return { allowed: true, remaining };
  }

  tryConsume(
    target: MentionQuotaTarget,
    nowMs: number = this.clock.now(),
  ): MentionQuotaConsumeResult {
    const check = this.checkQuota(target, nowMs);
    if (!check.allowed) {
      return { ...check, consumed: false };
    }

    const { userKey, groupKey } = this.resolveKeys(target);
    insertSortedAndPruneRateLimit(this.globalTimestamps, nowMs, this.quota.windowMs);
    const groupBucket = sweepAndGetBoundedRateBucket(
      this.groupTimestamps,
      groupKey,
      MAX_BOT_REPLY_GROUP_KEYS,
      nowMs,
      this.quota.windowMs,
    );
    insertSortedAndPruneRateLimit(groupBucket, nowMs, this.quota.windowMs);
    const userBucket = sweepAndGetBoundedRateBucket(
      this.userTimestamps,
      userKey,
      MAX_SPEAKER_REPLY_KEYS,
      nowMs,
      this.quota.windowMs,
    );
    insertSortedAndPruneRateLimit(userBucket, nowMs, this.quota.windowMs);

    return {
      allowed: true,
      consumed: true,
      remaining: {
        user: Math.max(0, check.remaining.user - 1),
        group: Math.max(0, check.remaining.group - 1),
        global: Math.max(0, check.remaining.global - 1),
      },
    };
  }

  clear(): void {
    this.globalTimestamps.length = 0;
    this.groupTimestamps.clear();
    this.userTimestamps.clear();
  }
}

export interface MessageSignatureOptions {
  /** Include sender userId (e.g. for direct mentions so distinct callers are not conflated). */
  includeSender?: boolean;
}

/**
 * Builds a normalized signature for repetition/echo detection. Includes reply target and all
 * structured segment dimensions (returning null when a message carries only unidentifiable
 * media so distinct unnamed images never trigger false collisions).
 */
export function computeMessageSignature(
  message: ChatMessage,
  options: MessageSignatureOptions = {},
): string | null {
  const parts: string[] = [];
  const replyTargetId = resolveReplyTargetMessageId(message);

  for (const segment of message.segments) {
    switch (segment.type) {
      case 'text': {
        const normalized = segment.text.trim().toLowerCase().replace(/\s+/g, ' ');
        if (normalized.length > 0) {
          parts.push(`t:${normalized}`);
        }
        break;
      }
      case 'at':
        parts.push(`at:${segment.userId}`);
        break;
      case 'face':
        parts.push(`face:${segment.faceId}`);
        break;
      case 'sticker': {
        const mediaId =
          segment.emojiId ?? segment.localPath ?? segment.file ?? segment.url ?? segment.summary;
        if (mediaId !== undefined && mediaId.trim().length > 0) {
          parts.push(`sticker:${mediaId.trim().toLowerCase()}`);
        }
        break;
      }
      case 'image': {
        const mediaId = segment.localPath ?? segment.file ?? segment.url ?? segment.summary;
        if (mediaId !== undefined && mediaId.trim().length > 0) {
          parts.push(`img:${mediaId.trim().toLowerCase()}`);
        }
        break;
      }
      case 'forward':
        if (segment.forwardId !== undefined) {
          parts.push(`fwd:${segment.forwardId}`);
        } else if (segment.nodes !== undefined && segment.nodes.length > 0) {
          parts.push(`fwd:nodes:${segment.nodes.length}`);
        }
        break;
      case 'unknown':
        if (segment.originalType !== undefined && segment.originalType.trim().length > 0) {
          parts.push(`unk:${segment.originalType.trim().toLowerCase()}`);
        }
        break;
      case 'reply':
        break;
    }
  }

  if (parts.length === 0) {
    return null;
  }

  if (replyTargetId !== undefined) {
    parts.unshift(`reply:${replyTargetId}`);
  }
  if (options.includeSender === true) {
    parts.unshift(`u:${message.sender.userId}`);
  }

  return parts.join('|');
}

export function resolveActivityTier(
  behavior: BehaviorConfig,
  override?: BehaviorActivity,
): ActivityTierConfig {
  const level = override ?? behavior.activity;
  return behavior.tiers[level];
}

export interface ComputeProbabilityParams {
  tier: ActivityTierConfig;
  hasWeakSignal: boolean;
  weakAliasBoost: number;
  hasUnansweredQuestion?: boolean;
  unansweredQuestionBoost?: number;
  allowQuestionBoost?: boolean;
  recentMessagesPerMinute: number;
  msSinceLastBotReply: number | null;
  cooldownMs: number;
  cooldownProbabilityFactor: number;
  interestMultiplier?: number;
  speechShareFactor?: number;
  /** Optional non-mention probability multiplier from the per-group mood tracker. */
  moodParticipationMultiplier?: number;
}

export interface ComputedProbability {
  readonly probability: number;
  readonly inCooldown: boolean;
  readonly activityFactor: number;
  readonly interestMultiplier?: number;
  readonly speechShareFactor?: number;
  readonly moodParticipationMultiplier?: number;
}

const QUESTION_FENCED_CODE_PATTERN = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
const QUESTION_INLINE_CODE_PATTERN = /`[^`\r\n]+`/g;
const QUESTION_URL_PATTERN = /\b(?:https?:\/\/|ftp:\/\/|www\.)\S+/gi;
const QUESTION_HAS_LETTER_PATTERN = /\p{L}/u;
const QUESTION_MARK_PATTERN = /[?？]/;
const QUESTION_ENDING_PARTICLE_PATTERN =
  /(?:吗|了没有|了没|没呀|没啊|到没|好了没|吃没|来没|看懂没|听懂没|明白没|收到没|搞定没|(?<![这那多么什怎])么)(?:[~～!！。.\s）)」』”]*)$/u;
const QUESTION_A_NOT_A_PATTERN =
  /(?<!不得|动|时)([\p{Script=Han}])不\1|(?:可不可以|知不知道|认不认识|算不算|值不值得|喜不喜欢|记不记得|愿不愿意|方不方便)/u;
const QUESTION_INTERROGATIVE_PATTERN =
  /(?:为什么|为啥|咋回事|怎么回事|怎么办|(?<![不没算])(?:怎么|咋)(?!样|了$|都行|都可以|不[过用管]|太|这么|那么)[\p{Script=Han}]{1,3}|(?<![不没])(?:怎么样|怎样)|(?<!无论|不管)如何)|(?<!没|不算|算不上|无论|不管|任凭|随便)(?:什么|啥)(?!都可以|都行|似的|一样|的)|(?<!不管|无论|随便|无论在|不管在)(?:哪里|哪儿|哪个|哪位|哪家|哪天|哪年|几岁|几点|(?<!这|那|前|后|过|好)几天|(?<!第|这|那|有)几号|(?<!没|过|没过|用不了)多久|(?<!没|差|差不)多少(?!有点|有些|还是|都|也)|多远|多贵|多长|多大)(?!都行|都可以)|(?:^|[，,；;\s])(?:请问|求问|想问|问一下|问下|打听一下)|(?:^|[，,；;\s])(?:谁|有人|有没有人)(?:知道|了解|懂|会|用过|玩过|去过|遇过|遇到过|见过|试过|在吗)|(?<![不没])(?:怎么了|咋了)(?:[~～!！。.\s]*)$/u;

const KEYCAP_EMOJI_PATTERN = /[0-9#*]\uFE0F?\u20E3/gu;
const NON_LEXICAL_FILLER_SPLIT_PATTERN =
  /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0E|\uFE0F|\u200D|\u20E3|[\s\p{P}\p{S}])+/u;
const PURE_LAUGHTER_TOKEN_STICKY =
  /(?:哈+[呀啊哦嘛啦呗]?|嘿{2,}[呀啊哦嘛啦]?|嘻{2,}[呀啊哦嘛啦]?|呵{2,}[呀啊哦嘛啦]?|咯{2,}[呀啊哦嘛啦]?|噗+(?:嗤+)?[呀啊哦嘛啦]?|笑死(?:我了|了|人了)?|笑不活了|笑喷(?:了)?|笑疯了|好笑死|乐死(?:我了|了)?|xswl|awsl|lol+|lmao+|rofl+|lmfao+|(?:ha)+h?|(?:he)+h?|(?:hi){2,}h?|(?:ho){2,}h?|h{3,}|w{3,}|xd+|233+)/iy;

export function isPureLaughterText(rawText: string): boolean {
  const chunks = rawText
    .replace(KEYCAP_EMOJI_PATTERN, ' ')
    .split(NON_LEXICAL_FILLER_SPLIT_PATTERN)
    .filter((chunk) => chunk.length > 0);
  if (chunks.length === 0) {
    return false;
  }
  for (const chunk of chunks) {
    let pos = 0;
    while (pos < chunk.length) {
      PURE_LAUGHTER_TOKEN_STICKY.lastIndex = pos;
      const match = PURE_LAUGHTER_TOKEN_STICKY.exec(chunk);
      if (match === null || match[0].length === 0) {
        return false;
      }
      pos += match[0].length;
    }
  }
  return true;
}

/**
 * Returns true when a message has no substantive textual content (e.g. pure sticker/face/image,
 * pure Unicode emoji, bare punctuation, or pure laughter such as "哈哈哈" / "笑死我了" / "2333").
 */
export function isPureNonAnswerMessage(message: ChatMessage): boolean {
  const rawText = message.segments
    .filter((seg): seg is Extract<ChatMessage['segments'][number], { type: 'text' }> => {
      return seg.type === 'text';
    })
    .map((seg) => seg.text)
    .join(' ')
    .trim();

  if (rawText.length === 0) {
    return true;
  }

  const chunks = rawText
    .replace(KEYCAP_EMOJI_PATTERN, ' ')
    .split(NON_LEXICAL_FILLER_SPLIT_PATTERN)
    .filter((chunk) => chunk.length > 0);
  if (chunks.length === 0) {
    return true;
  }

  return isPureLaughterText(rawText);
}

/**
 * Checks whether an ordinary non-recalled human message asks a question (explicit question mark
 * or Chinese interrogative pattern), excluding bots, self, quoted/replied-to-other messages,
 * `@other`/`@all` directed messages, URLs/code, pure laughter, and bare punctuation.
 */
export function isHumanQuestionMessage(
  message: ChatMessage,
  selfUserId?: string,
  knownBotIds?: ReadonlySet<string> | readonly string[],
): boolean {
  if (message.recalled === true || message.isSelf || message.isHistoryBackfill === true) {
    return false;
  }
  if (selfUserId !== undefined && selfUserId.length > 0 && message.sender.userId === selfUserId) {
    return false;
  }
  const knownBots =
    knownBotIds === undefined
      ? undefined
      : knownBotIds instanceof Set
        ? knownBotIds
        : new Set(knownBotIds);
  if (message.sender.isBot === true || (knownBots?.has(message.sender.userId) ?? false)) {
    return false;
  }
  if (resolveReplyTargetMessageId(message) !== undefined) {
    return false;
  }
  if (
    message.segments.some(
      (seg) =>
        (seg.type === 'unknown' && seg.originalType === 'external_reply') ||
        (seg.type === 'at' &&
          (selfUserId === undefined || selfUserId.length === 0 || seg.userId !== selfUserId)),
    )
  ) {
    return false;
  }

  const rawText = message.segments
    .filter((seg): seg is Extract<ChatMessage['segments'][number], { type: 'text' }> => {
      return seg.type === 'text';
    })
    .map((seg) => seg.text)
    .join(' ')
    .trim();
  if (rawText.length === 0 || rawText.startsWith('/')) {
    return false;
  }

  const cleaned = rawText
    .replace(QUESTION_FENCED_CODE_PATTERN, ' ')
    .replace(QUESTION_INLINE_CODE_PATTERN, ' ')
    .replace(QUESTION_URL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0 || !QUESTION_HAS_LETTER_PATTERN.test(cleaned)) {
    return false;
  }
  if (isPureLaughterText(cleaned)) {
    return false;
  }

  return isQuestionText(cleaned);
}

function isQuestionText(cleanedText: string): boolean {
  return (
    QUESTION_MARK_PATTERN.test(cleanedText) ||
    QUESTION_ENDING_PARTICLE_PATTERN.test(cleanedText) ||
    QUESTION_A_NOT_A_PATTERN.test(cleanedText) ||
    QUESTION_INTERROGATIVE_PATTERN.test(cleanedText)
  );
}

/**
 * Checks whether a confirmed bot message poses a question (punctuation or Chinese interrogative
 * syntax) without relying on hardcoded domain keywords.
 */
export function isBotQuestionMessage(message: ChatMessage): boolean {
  if (message.recalled === true || message.isHistoryBackfill === true || !message.isSelf) {
    return false;
  }
  const rawText = message.segments
    .filter((seg): seg is Extract<ChatMessage['segments'][number], { type: 'text' }> => {
      return seg.type === 'text';
    })
    .map((seg) => seg.text)
    .join(' ')
    .trim();
  if (rawText.length === 0 || rawText.startsWith('/')) {
    return false;
  }
  const cleaned = rawText
    .replace(QUESTION_FENCED_CODE_PATTERN, ' ')
    .replace(QUESTION_INLINE_CODE_PATTERN, ' ')
    .replace(QUESTION_URL_PATTERN, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0 || !QUESTION_HAS_LETTER_PATTERN.test(cleaned)) {
    return false;
  }
  if (isPureLaughterText(cleaned)) {
    return false;
  }
  return isQuestionText(cleaned);
}

export interface AnalyzeConversationQuestionStateOptions {
  readonly selfUserId?: string;
  readonly knownBotIds?: ReadonlySet<string> | readonly string[];
  /** Optional larger pool of messages used to resolve `replyToMessageId` authors. */
  readonly lookupMessages?: readonly ChatMessage[];
  /** Message IDs known to be direct mentions of the bot (never treated as peer questions). */
  readonly directMentionMessageIds?: ReadonlySet<string>;
  /** When true, unattributed plain messages never clear other users' open questions. */
  readonly preserveParallelQuestions?: boolean;
}

export interface ConversationQuestionState {
  readonly hasUnansweredQuestion: boolean;
  readonly hasAnsweredQuestion: boolean;
  readonly hasExplicitHumanReply: boolean;
  readonly activeQuestionAuthors: readonly string[];
}

function scopedLookupMessageKey(platform: Platform, groupId: string, messageId: string): string {
  return `${platform}\0${groupId}\0${messageId}`;
}

/**
 * Shared state evaluator used by both `SpeakGate` (debounce window) and `GroupSession` (context
 * & replan evaluation) so non-answers such as pure stickers/emojis, pure laughter, third-party
 * `@mentions`, and quotes to unrelated third parties never falsely cancel an unanswered human
 * question, while genuine replies quoting the questioner still resolve it accurately.
 */
export function analyzeConversationQuestionState(
  messages: readonly ChatMessage[],
  options: AnalyzeConversationQuestionStateOptions = {},
): ConversationQuestionState {
  const selfUserId = options.selfUserId ?? '';
  const preserveParallel = options.preserveParallelQuestions === true;
  const knownBots =
    options.knownBotIds === undefined
      ? new Set<string>()
      : options.knownBotIds instanceof Set
        ? options.knownBotIds
        : new Set(options.knownBotIds);

  const messagesById = new Map<string, ChatMessage>();
  for (const item of options.lookupMessages ?? messages) {
    if (item.recalled !== true) {
      messagesById.set(scopedLookupMessageKey(item.platform, item.groupId, item.messageId), item);
    }
  }
  for (const item of messages) {
    if (item.recalled !== true) {
      messagesById.set(scopedLookupMessageKey(item.platform, item.groupId, item.messageId), item);
    }
  }

  const unansweredByAuthor = new Map<string, ChatMessage>();
  const unansweredById = new Map<string, ChatMessage>();
  let hasAnsweredQuestion = false;
  let hasExplicitHumanReply = false;

  for (const msg of messages) {
    if (msg.recalled === true || msg.isSelf || msg.isHistoryBackfill === true) {
      continue;
    }
    if (selfUserId.length > 0 && msg.sender.userId === selfUserId) {
      continue;
    }
    if (msg.sender.isBot === true || knownBots.has(msg.sender.userId)) {
      continue;
    }

    const isDirectMention = options.directMentionMessageIds?.has(msg.messageId) === true;
    if (!isDirectMention && isHumanQuestionMessage(msg, selfUserId, knownBots)) {
      if (preserveParallel) {
        unansweredById.set(msg.messageId, msg);
      } else {
        unansweredByAuthor.set(msg.sender.userId, msg);
      }
      continue;
    }

    // Pure emoji / sticker / face / image / punctuation / laughter NEVER counts as answering or replying.
    if (isPureNonAnswerMessage(msg)) {
      continue;
    }

    const atUserIds: string[] = [];
    let hasExternalReply = false;
    for (const seg of msg.segments) {
      if (seg.type === 'at') {
        atUserIds.push(seg.userId);
      } else if (seg.type === 'unknown' && seg.originalType === 'external_reply') {
        hasExternalReply = true;
      }
    }
    const replyTargetId = resolveReplyTargetMessageId(msg);

    if (hasExternalReply) {
      if (preserveParallel ? unansweredById.size === 0 : unansweredByAuthor.size === 0) {
        hasExplicitHumanReply = true;
      }
      continue;
    }

    if (replyTargetId !== undefined) {
      const replyTarget = messagesById.get(
        scopedLookupMessageKey(msg.platform, msg.groupId, replyTargetId),
      );
      if (
        replyTarget !== undefined &&
        !replyTarget.isSelf &&
        (selfUserId.length === 0 || replyTarget.sender.userId !== selfUserId) &&
        replyTarget.sender.userId !== msg.sender.userId
      ) {
        if (replyTarget.sender.isBot !== true && !knownBots.has(replyTarget.sender.userId)) {
          hasExplicitHumanReply = true;
        }
        const targetAuthor = replyTarget.sender.userId;
        const targetsAnotherUserOnly = atUserIds.length > 0 && !atUserIds.includes(targetAuthor);
        if (!targetsAnotherUserOnly) {
          if (preserveParallel) {
            if (unansweredById.delete(replyTarget.messageId)) {
              hasAnsweredQuestion = true;
            }
          } else if (unansweredByAuthor.has(targetAuthor)) {
            unansweredByAuthor.delete(targetAuthor);
            hasAnsweredQuestion = true;
          }
        }
      }
      continue;
    }

    if (atUserIds.length > 0) {
      let answeredTargetedQuestion = false;
      if (preserveParallel) {
        const atTargetSet = new Set(atUserIds.filter((id) => id !== msg.sender.userId));
        for (const [qId, qMsg] of unansweredById.entries()) {
          if (atTargetSet.has(qMsg.sender.userId)) {
            unansweredById.delete(qId);
            answeredTargetedQuestion = true;
          }
        }
      } else {
        for (const atId of atUserIds) {
          if (atId !== msg.sender.userId && unansweredByAuthor.has(atId)) {
            unansweredByAuthor.delete(atId);
            answeredTargetedQuestion = true;
          }
        }
      }
      if (answeredTargetedQuestion) {
        hasAnsweredQuestion = true;
      }
      continue;
    }

    if (preserveParallel) {
      // Unattributed plain messages never wipe parallel open human questions under M7-1.
      continue;
    }

    // Plain unquoted substantive human message can answer open questions from other humans.
    let answeredPlain = false;
    for (const authorId of [...unansweredByAuthor.keys()]) {
      if (authorId !== msg.sender.userId) {
        unansweredByAuthor.delete(authorId);
        answeredPlain = true;
      }
    }
    if (answeredPlain) {
      hasAnsweredQuestion = true;
    }
  }

  if (preserveParallel) {
    const activeQuestionAuthors: string[] = [];
    const seenAuthors = new Set<string>();
    for (const qMsg of unansweredById.values()) {
      if (!seenAuthors.has(qMsg.sender.userId)) {
        seenAuthors.add(qMsg.sender.userId);
        activeQuestionAuthors.push(qMsg.sender.userId);
      }
    }
    return {
      hasUnansweredQuestion: unansweredById.size > 0,
      hasAnsweredQuestion,
      hasExplicitHumanReply,
      activeQuestionAuthors,
    };
  }

  return {
    hasUnansweredQuestion: unansweredByAuthor.size > 0,
    hasAnsweredQuestion,
    hasExplicitHumanReply,
    activeQuestionAuthors: [...unansweredByAuthor.keys()],
  };
}

export function computeNonMentionProbability(
  params: ComputeProbabilityParams,
): ComputedProbability {
  if (!params.tier.allowNonMention) {
    return { probability: 0, inCooldown: false, activityFactor: 1 };
  }

  const questionBoost =
    params.hasUnansweredQuestion === true && params.allowQuestionBoost !== false
      ? (params.unansweredQuestionBoost ?? 0)
      : 0;
  const base =
    params.tier.baseProbability +
    (params.hasWeakSignal ? params.weakAliasBoost : 0) +
    questionBoost;
  const activityFactor =
    params.recentMessagesPerMinute <= 4
      ? 1
      : Math.max(0.25, 1 / (1 + (params.recentMessagesPerMinute - 4) * 0.15));

  const inCooldown =
    params.msSinceLastBotReply !== null &&
    params.cooldownMs > 0 &&
    params.msSinceLastBotReply < params.cooldownMs;

  const cooldownFactor = inCooldown ? params.cooldownProbabilityFactor : 1;
  const interestMultiplier =
    params.interestMultiplier !== undefined && Number.isFinite(params.interestMultiplier)
      ? Math.max(0, params.interestMultiplier)
      : 1;
  const speechShareFactor =
    params.speechShareFactor !== undefined && Number.isFinite(params.speechShareFactor)
      ? Math.min(1, Math.max(0, params.speechShareFactor))
      : 1;
  const moodParticipationMultiplier =
    params.moodParticipationMultiplier !== undefined &&
    Number.isFinite(params.moodParticipationMultiplier)
      ? Math.min(1.45, Math.max(0.25, params.moodParticipationMultiplier))
      : 1;
  const raw =
    base *
    activityFactor *
    cooldownFactor *
    interestMultiplier *
    speechShareFactor *
    moodParticipationMultiplier;
  const probability = Math.min(1, Math.max(0, raw));

  return {
    probability,
    inCooldown,
    activityFactor,
    ...(params.interestMultiplier !== undefined ? { interestMultiplier } : {}),
    ...(params.speechShareFactor !== undefined ? { speechShareFactor } : {}),
    ...(params.moodParticipationMultiplier !== undefined ? { moodParticipationMultiplier } : {}),
  };
}

export function sampleProbability(
  probability: number,
  random: GateRandomSource = Math.random,
): boolean {
  if (probability <= 0) {
    return false;
  }
  if (probability >= 1) {
    return true;
  }
  return random() < probability;
}

export interface SpeakGateOptions {
  selfUserId: string | (() => string);
  behavior: BehaviorConfig;
  personaAliases?: readonly string[] | (() => readonly string[]);
  personaInterests?: readonly PersonaInterest[] | (() => readonly PersonaInterest[]);
  semanticRetrieval?: SemanticRetrievalService;
  socialDecision?: SocialDecisionService;
  moodTracker?: GroupMoodTracker;
  extraAliases?: readonly string[] | (() => readonly string[]);
  allowedGroups?: readonly string[];
  isGroupAllowed?: (groupId: string) => boolean;
  allowKnownBots?: boolean;
  store?: Pick<Store, 'getMessage'> & Partial<Pick<Store, 'getMessageInSession'>>;
  clock?: GateClock;
  random?: GateRandomSource;
  activityTracker?: GroupActivityTracker;
  mentionQuotaTracker?: MentionQuotaTracker;
  botMentionQuotaTracker?: MentionQuotaTracker;
}

export interface GateMessageInput {
  message: ChatMessage;
  /** From Store.insertMessage().inserted; strictly requires `true` so omitted/unadmitted events never trigger. */
  inserted?: boolean;
  replyTargetMessage?: ChatMessage | null;
  extraAliases?: readonly string[];
  groupSendable?: boolean;
  /** True when regular daily token budget is exhausted (degrades to mention-only). */
  budgetExhausted?: boolean;
  /** True when even the reserved mention budget is exhausted. */
  mentionBudgetExhausted?: boolean;
  activityOverride?: BehaviorActivity;
  /** Optional abort signal checked synchronously before consuming shared quotas. */
  signal?: AbortSignal;
  /** Optional live check evaluated synchronously before consuming shared quotas. */
  canProceed?: () => boolean;
  /** Optional active turn topic key passed by GroupSession for same-author fragment continuity. */
  activeTurnTopicKey?: string;
  sessionGeneration?: number;
}

export interface PendingWindowUpdateResult {
  readonly affected: boolean;
  readonly cleared: boolean;
  readonly hasDirectMention: boolean;
  readonly flushAtMs?: number;
}

export interface FlushWindowOptions {
  platform?: Platform;
  groupSendable?: boolean;
  budgetExhausted?: boolean;
  mentionBudgetExhausted?: boolean;
  activityOverride?: BehaviorActivity;
  topicKey?: string;
  onlyDue?: boolean;
}

interface PendingMentionCandidate {
  message: ChatMessage;
  addressing: AddressingResult;
  continuation?: ContinuationEvaluation;
}

interface PendingWindow {
  key: string;
  platform: Platform;
  groupId: string;
  openedAtMs: number;
  debounceUntilMs: number;
  hardDeadlineMs: number;
  hasDirectMention: boolean;
  hasWeakSignal: boolean;
  hasStrongContinuation: boolean;
  hasUnansweredQuestion: boolean;
  hasAnsweredQuestion: boolean;
  mentionUserIds: Set<string>;
  mentionCandidates: Map<string, PendingMentionCandidate>;
  entriesByMessageId: Map<string, PendingMentionCandidate>;
  latestMentionMessage?: ChatMessage;
  latestMentionAddressing?: AddressingResult;
  latestContinuationMessage?: ChatMessage;
  latestContinuationAddressing?: AddressingResult;
  latestContinuationEvaluation?: ContinuationEvaluation;
  latestMessage: ChatMessage;
  latestAddressing: AddressingResult;
  budgetExhaustedDuringWindow: boolean;
  activityOverride?: BehaviorActivity;
  topicKey?: string;
  scenario?: TopicScenario;
  firstCandidateAtMs?: number;
  semanticWaitCount?: number;
  hasWaitedBefore?: boolean;
}

const UNSCOPED_GROUP_PREFIX = '__unscoped__:';
const BOT_REPLY_MINUTE_WINDOW_MS = 60_000;
const BOT_REPLY_HOUR_WINDOW_MS = 3_600_000;
const MAX_BOT_REPLY_GROUP_KEYS = 2_000;
const MAX_SPEAKER_REPLY_KEYS = 10_000;
const MAX_RECENT_BOT_INTERACTIONS_PER_GROUP = 16;

interface RecentBotInteraction {
  readonly messageId: string;
  readonly timestampMs: number;
  readonly isQuestion: boolean;
  readonly targetUserIds: readonly string[];
}

export class SpeakGate {
  private readonly selfUserIdSource: string | (() => string);
  private readonly behavior: BehaviorConfig;
  private readonly personaAliasesSource: readonly string[] | (() => readonly string[]) | undefined;
  private readonly personaInterestsSource:
    readonly PersonaInterest[] | (() => readonly PersonaInterest[]) | undefined;
  private readonly semanticRetrieval: SemanticRetrievalService | undefined;
  private readonly socialDecision: SocialDecisionService | undefined;
  private readonly moodTracker: GroupMoodTracker;
  private readonly extraAliasesSource: readonly string[] | (() => readonly string[]) | undefined;
  private readonly allowedGroups: ReadonlySet<string>;
  private readonly isGroupAllowedFn: ((groupId: string) => boolean) | undefined;
  private readonly blacklistSet: ReadonlySet<string>;
  private readonly knownBotSet: ReadonlySet<string>;
  private readonly allowKnownBots: boolean;
  private readonly store:
    (Pick<Store, 'getMessage'> & Partial<Pick<Store, 'getMessageInSession'>>) | undefined;
  private readonly clock: GateClock;
  private readonly random: GateRandomSource;
  private readonly activityTracker: GroupActivityTracker;
  private readonly mentionQuotaTracker: MentionQuotaTracker;
  private readonly botMentionQuotaTracker: MentionQuotaTracker;
  private readonly continuationTracker: ConversationContinuationTracker;

  private readonly windows = new Map<string, PendingWindow>();
  private readonly topicWindowsByGroup = new Map<string, Map<string, PendingWindow>>();
  private readonly topicTracker: TopicTracker;
  private readonly platformsByGroupId = new Map<string, Set<Platform>>();
  private readonly lastPlatformByGroupId = new Map<string, Platform>();
  private readonly pendingBotSendReservations = new Map<string, Map<string, number>>();
  private readonly botReplyTimestampsByKey = new Map<string, number[]>();
  private readonly botReplyGlobalTimestamps: number[] = [];
  private readonly speakerReplyTimestampsByKey = new Map<string, number[]>();
  private readonly recentBotInteractionsByKey = new Map<string, RecentBotInteraction[]>();
  private readonly semanticInterestLabelsByMessageKey = new Map<string, readonly string[]>();

  constructor(options: SpeakGateOptions) {
    this.selfUserIdSource = options.selfUserId;
    this.behavior = options.behavior;
    this.personaAliasesSource = options.personaAliases;
    this.personaInterestsSource = options.personaInterests;
    this.semanticRetrieval = options.semanticRetrieval;
    this.socialDecision = options.socialDecision;
    this.extraAliasesSource = options.extraAliases;
    this.allowedGroups = new Set(options.allowedGroups ?? []);
    this.isGroupAllowedFn = options.isGroupAllowed;
    this.blacklistSet = new Set(options.behavior.blacklistUserIds);
    this.knownBotSet = new Set(options.behavior.knownBotIds);
    this.allowKnownBots = options.allowKnownBots ?? this.behavior.allowReplyToBots;
    this.store = options.store;
    this.clock = options.clock ?? SYSTEM_GATE_CLOCK;
    this.moodTracker =
      options.moodTracker ??
      new GroupMoodTracker({
        config: options.behavior.moodAndEnergy,
        clock: this.clock,
        maxReplyMessages: options.behavior.maxReplyMessages,
        maxReplyChars: options.behavior.maxReplyChars,
      });
    this.random = options.random ?? Math.random;
    this.activityTracker =
      options.activityTracker ??
      new GroupActivityTracker({
        clock: this.clock,
        activityRetentionMs: Math.max(
          DEFAULT_ACTIVITY_RETENTION_MS,
          this.behavior.personaParticipation.speechShareWindowMs,
        ),
        botReplyRetentionMs: Math.max(
          DEFAULT_ACTIVITY_RETENTION_MS,
          this.behavior.cooldownMs,
          DEFAULT_RATE_WINDOW_MS,
          this.behavior.personaParticipation.speechShareWindowMs,
        ),
        signatureRetentionMs: Math.max(DEFAULT_ACTIVITY_RETENTION_MS, this.behavior.repeatWindowMs),
      });
    this.mentionQuotaTracker =
      options.mentionQuotaTracker ??
      new MentionQuotaTracker(options.behavior.mentionQuota, this.clock);
    this.botMentionQuotaTracker =
      options.botMentionQuotaTracker ??
      new MentionQuotaTracker(options.behavior.botMentionQuota, this.clock);
    this.continuationTracker = new ConversationContinuationTracker(
      this.behavior.conversationContinuation,
    );
    this.topicTracker = new TopicTracker(this.behavior.dynamicTiming);
  }

  private isGroupAllowed(groupId: string): boolean {
    if (this.isGroupAllowedFn !== undefined) {
      return this.isGroupAllowedFn(groupId);
    }
    return this.allowedGroups.has(groupId);
  }

  isKnownBotUserId(userId: string): boolean {
    return this.knownBotSet.has(userId);
  }

  isBotSenderMessage(message: ChatMessage): boolean {
    return message.sender.isBot === true || this.knownBotSet.has(message.sender.userId);
  }

  isHumanMentionExemptFromLoopBreaker(message: ChatMessage, isDirectMention: boolean): boolean {
    return (
      this.behavior.speakerReplyLoopBreaker.exemptHumanMentions &&
      isDirectMention &&
      !this.isBotSenderMessage(message)
    );
  }

  /**
   * Checks per-group and global bot-reply rate limits when `allowReplyToBots` is enabled.
   *
   * Notes on edge cases (b41.65):
   * - Per-group limits (`botReplyMaxPerMinute`, `botReplyMaxPerHour`) and global ceilings
   *   (`botReplyGlobalMaxPerMinute`, `botReplyGlobalMaxPerHour`) remain configurable.
   * - Bot mentions also pass through `botMentionQuota` (`perUser`, `perGroup`, `global`).
   * - On limit hit, callers silently skip (`reason: 'bot_reply_rate_limit'`).
   * - On clock rollback, timestamps stay sorted and future timestamps count inside the sliding window.
   */
  checkBotReplyRateLimit(
    platform: Platform,
    groupId: string,
    nowMs: number = this.clock.now(),
  ): boolean {
    const globalMinuteLimit = this.behavior.botReplyGlobalMaxPerMinute;
    const globalHourLimit = this.behavior.botReplyGlobalMaxPerHour;
    const groupMinuteLimit = this.behavior.botReplyMaxPerMinute;
    const groupHourLimit = this.behavior.botReplyMaxPerHour;

    if (
      globalMinuteLimit === null &&
      globalHourLimit === null &&
      groupMinuteLimit === null &&
      groupHourLimit === null
    ) {
      return true;
    }

    if (globalMinuteLimit !== null || globalHourLimit !== null) {
      pruneTimestamps(this.botReplyGlobalTimestamps, nowMs - BOT_REPLY_HOUR_WINDOW_MS);
      if (
        (globalHourLimit !== null &&
          countRateLimitWindow(this.botReplyGlobalTimestamps, BOT_REPLY_HOUR_WINDOW_MS, nowMs) >=
            globalHourLimit) ||
        (globalMinuteLimit !== null &&
          countRateLimitWindow(this.botReplyGlobalTimestamps, BOT_REPLY_MINUTE_WINDOW_MS, nowMs) >=
            globalMinuteLimit)
      ) {
        return false;
      }
    }

    if (groupMinuteLimit === null && groupHourLimit === null) {
      return true;
    }

    const key = this.scopedKey(platform, groupId);
    const list = this.botReplyTimestampsByKey.get(key);
    if (list === undefined || list.length === 0) {
      return true;
    }

    pruneTimestamps(list, nowMs - BOT_REPLY_HOUR_WINDOW_MS);
    if (list.length === 0) {
      this.botReplyTimestampsByKey.delete(key);
      return true;
    }

    if (
      groupHourLimit !== null &&
      countRateLimitWindow(list, BOT_REPLY_HOUR_WINDOW_MS, nowMs) >= groupHourLimit
    ) {
      return false;
    }
    if (
      groupMinuteLimit !== null &&
      countRateLimitWindow(list, BOT_REPLY_MINUTE_WINDOW_MS, nowMs) >= groupMinuteLimit
    ) {
      return false;
    }
    return true;
  }

  recordBotReplyToBot(platform: Platform, groupId: string, nowMs: number = this.clock.now()): void {
    const hasGlobal =
      this.behavior.botReplyGlobalMaxPerMinute !== null ||
      this.behavior.botReplyGlobalMaxPerHour !== null;
    const hasGroup =
      this.behavior.botReplyMaxPerMinute !== null || this.behavior.botReplyMaxPerHour !== null;
    if (!hasGlobal && !hasGroup) {
      return;
    }
    if (hasGroup) {
      const key = this.scopedKey(platform, groupId);
      const list = sweepAndGetBoundedRateBucket(
        this.botReplyTimestampsByKey,
        key,
        MAX_BOT_REPLY_GROUP_KEYS,
        nowMs,
        BOT_REPLY_HOUR_WINDOW_MS,
      );
      insertSortedAndPruneRateLimit(list, nowMs, BOT_REPLY_HOUR_WINDOW_MS);
    }
    if (hasGlobal) {
      insertSortedAndPruneRateLimit(this.botReplyGlobalTimestamps, nowMs, BOT_REPLY_HOUR_WINDOW_MS);
    }
  }

  private speakerReplyKey(platform: Platform, groupId: string, userId: string): string {
    return `${platform}\0${groupId}\0${userId}`;
  }

  /**
   * Bot-agnostic loop-breaker (OFF by default): caps repeated spontaneous (and bot, or human
   * when `exemptHumanMentions=false`) reply turns to the same speaker within a sliding window.
   */
  checkSpeakerReplyLoopBreaker(
    platform: Platform,
    groupId: string,
    userId: string,
    nowMs: number = this.clock.now(),
  ): boolean {
    const cfg = this.behavior.speakerReplyLoopBreaker;
    if (!cfg.enabled) {
      return true;
    }
    const key = this.speakerReplyKey(platform, groupId, userId);
    const list = this.speakerReplyTimestampsByKey.get(key);
    if (list === undefined || list.length === 0) {
      return true;
    }
    pruneTimestamps(list, nowMs - cfg.windowMs);
    if (list.length === 0) {
      this.speakerReplyTimestampsByKey.delete(key);
      return true;
    }
    return countRateLimitWindow(list, cfg.windowMs, nowMs) < cfg.maxReplies;
  }

  recordSpeakerReply(
    platform: Platform,
    groupId: string,
    userId: string,
    nowMs: number = this.clock.now(),
  ): void {
    const cfg = this.behavior.speakerReplyLoopBreaker;
    if (!cfg.enabled) {
      return;
    }
    const key = this.speakerReplyKey(platform, groupId, userId);
    const list = sweepAndGetBoundedRateBucket(
      this.speakerReplyTimestampsByKey,
      key,
      MAX_SPEAKER_REPLY_KEYS,
      nowMs,
      cfg.windowMs,
    );
    insertSortedAndPruneRateLimit(list, nowMs, cfg.windowMs);
  }

  private getSelfUserId(): string {
    return typeof this.selfUserIdSource === 'function'
      ? this.selfUserIdSource()
      : this.selfUserIdSource;
  }

  private resolveAliases(inputExtra?: readonly string[]): string[] {
    const personaExtra =
      typeof this.personaAliasesSource === 'function'
        ? this.personaAliasesSource()
        : this.personaAliasesSource;
    const sourceExtra =
      typeof this.extraAliasesSource === 'function'
        ? this.extraAliasesSource()
        : this.extraAliasesSource;
    return mergeBotAliases({
      manualAliases: this.behavior.aliases,
      ...(personaExtra !== undefined ? { personaAliases: personaExtra } : {}),
      verifiedDisplayNames: [...(sourceExtra ?? []), ...(inputExtra ?? [])],
    });
  }

  private resolvePersonaInterests(): readonly PersonaInterest[] {
    const source = this.personaInterestsSource;
    return typeof source === 'function' ? source() : (source ?? []);
  }

  private isEligibleUnansweredQuestion(
    message: ChatMessage,
    addressing: AddressingResult,
  ): boolean {
    if (addressing.ignoredAsSelf || addressing.ignoredAsKnownBot || addressing.isDirectMention) {
      return false;
    }
    return isHumanQuestionMessage(message, this.getSelfUserId(), this.knownBotSet);
  }

  private recomputeWindowQuestionState(window: PendingWindow): void {
    const messages: ChatMessage[] = [];
    const directMentionIds = new Set<string>();
    for (const entry of window.entriesByMessageId.values()) {
      if (entry.message.recalled === true) {
        continue;
      }
      messages.push(entry.message);
      if (entry.addressing.isDirectMention) {
        directMentionIds.add(entry.message.messageId);
      }
    }
    const state = analyzeConversationQuestionState(messages, {
      selfUserId: this.getSelfUserId(),
      knownBotIds: this.knownBotSet,
      directMentionMessageIds: directMentionIds,
      preserveParallelQuestions: this.behavior.conversationContinuation.enabled,
    });
    window.hasUnansweredQuestion = state.hasUnansweredQuestion;
    window.hasAnsweredQuestion = state.hasAnsweredQuestion;
  }

  private recomputeWindowContinuationState(
    window: PendingWindow,
    nowMs: number,
    recordCandidates = false,
  ): void {
    window.hasStrongContinuation = false;
    delete window.latestContinuationMessage;
    delete window.latestContinuationAddressing;
    delete window.latestContinuationEvaluation;

    if (!this.continuationTracker.isEnabled()) {
      for (const entry of window.entriesByMessageId.values()) {
        delete entry.continuation;
      }
      return;
    }

    const selfUserId = this.getSelfUserId();
    const botAliases = this.resolveAliases();
    let latestCandidateEval: ContinuationEvaluation | undefined;
    let latestNonStrongEval: ContinuationEvaluation | undefined;
    for (const entry of window.entriesByMessageId.values()) {
      if (entry.message.recalled === true || entry.addressing.isDirectMention) {
        delete entry.continuation;
        continue;
      }
      const evaluation = this.continuationTracker.evaluateMessage({
        message: entry.message,
        addressing: entry.addressing,
        selfUserId,
        botAliases,
        isBotSender: this.isBotSenderMessage(entry.message),
        isNonAnswer: isPureNonAnswerMessage(entry.message),
        nowMs,
        recordCandidate: recordCandidates,
      });
      entry.continuation = evaluation;
      if (evaluation.status === 'strong') {
        window.hasStrongContinuation = true;
        window.latestContinuationMessage = entry.message;
        window.latestContinuationAddressing = entry.addressing;
        window.latestContinuationEvaluation = evaluation;
      } else if (!window.hasStrongContinuation) {
        latestNonStrongEval = evaluation;
        if (evaluation.status === 'candidate') {
          latestCandidateEval = evaluation;
        }
      }
    }
    if (!window.hasStrongContinuation) {
      const preferred = latestCandidateEval ?? latestNonStrongEval;
      if (preferred !== undefined) {
        window.latestContinuationEvaluation = preferred;
      }
    }
  }

  recordRecentBotInteraction(params: {
    platform: Platform;
    groupId: string;
    message: ChatMessage;
    targetUserIds: readonly string[];
    timestampMs?: number;
  }): void {
    if (!this.behavior.semanticJudgment.enabled) {
      return;
    }
    const nowMs = params.timestampMs ?? this.clock.now();
    const windowMs = this.behavior.semanticJudgment.recentBotWindowMs;
    const key = `${params.platform}\0${params.groupId}`;
    let list = this.recentBotInteractionsByKey.get(key);
    if (list !== undefined) {
      this.recentBotInteractionsByKey.delete(key);
      this.recentBotInteractionsByKey.set(key, list);
    } else {
      if (this.recentBotInteractionsByKey.size >= MAX_BOT_REPLY_GROUP_KEYS) {
        const oldest = this.recentBotInteractionsByKey.keys().next().value;
        if (oldest !== undefined) {
          this.recentBotInteractionsByKey.delete(oldest);
        }
      }
      list = [];
      this.recentBotInteractionsByKey.set(key, list);
    }
    const cutoff = nowMs - windowMs;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i];
      if (
        item === undefined ||
        item.timestampMs <= cutoff ||
        item.messageId === params.message.messageId
      ) {
        list.splice(i, 1);
      }
    }
    const selfUserId = this.getSelfUserId();
    const humanTargets = params.targetUserIds.filter(
      (uid) => uid.length > 0 && uid !== 'all' && uid !== selfUserId && !this.knownBotSet.has(uid),
    );
    list.push({
      messageId: params.message.messageId,
      timestampMs: nowMs,
      isQuestion: isBotQuestionMessage(params.message),
      targetUserIds: humanTargets,
    });
    if (list.length > MAX_RECENT_BOT_INTERACTIONS_PER_GROUP) {
      list.splice(0, list.length - MAX_RECENT_BOT_INTERACTIONS_PER_GROUP);
    }
  }

  private getRecentBotQuestionContext(
    platform: Platform,
    groupId: string,
    nowMs: number,
  ): { readonly hasRecentBotQuestion: boolean; readonly targetUserIds: Set<string> } {
    const key = `${platform}\0${groupId}`;
    const list = this.recentBotInteractionsByKey.get(key);
    if (list === undefined || list.length === 0) {
      return { hasRecentBotQuestion: false, targetUserIds: new Set() };
    }
    const cutoff = nowMs - this.behavior.semanticJudgment.recentBotWindowMs;
    let hasRecentBotQuestion = false;
    const targetUserIds = new Set<string>();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i];
      if (item === undefined || item.timestampMs <= cutoff) {
        list.splice(i, 1);
        continue;
      }
      if (item.isQuestion) {
        hasRecentBotQuestion = true;
        for (const uid of item.targetUserIds) {
          targetUserIds.add(uid);
        }
      }
    }
    if (list.length === 0) {
      this.recentBotInteractionsByKey.delete(key);
    }
    return { hasRecentBotQuestion, targetUserIds };
  }

  recordBotQuestionSent(params: {
    platform: Platform;
    groupId: string;
    message: ChatMessage;
    targetUserIds: readonly string[];
    anchorMessageIds?: readonly string[];
    anchorTexts?: readonly string[];
    turnKey?: string;
    timestampMs?: number;
  }): boolean {
    if (!this.continuationTracker.isEnabled() || !isBotQuestionMessage(params.message)) {
      return false;
    }
    const selfUserId = this.getSelfUserId();
    const humanTargets = params.targetUserIds.filter(
      (uid) => uid.length > 0 && uid !== 'all' && uid !== selfUserId && !this.knownBotSet.has(uid),
    );
    if (humanTargets.length === 0) {
      return false;
    }
    return this.continuationTracker.recordBotQuestionSent({
      platform: params.platform,
      groupId: params.groupId,
      message: params.message,
      targetUserIds: humanTargets,
      ...(params.anchorMessageIds !== undefined
        ? { anchorMessageIds: params.anchorMessageIds }
        : {}),
      ...(params.anchorTexts !== undefined ? { anchorTexts: params.anchorTexts } : {}),
      botAliases: this.resolveAliases(),
      ...(params.turnKey !== undefined ? { turnKey: params.turnKey } : {}),
      ...(params.timestampMs !== undefined ? { timestampMs: params.timestampMs } : {}),
      nowMs: this.clock.now(),
    });
  }

  resolveContinuationByBotFollowUp(params: {
    platform: Platform;
    groupId: string;
    targetUserIds?: readonly string[];
    threadIds?: readonly string[];
    replyToMessageId?: string;
    replyToMessageIds?: readonly string[];
    triggerTimestampMs: number;
    excludeThreadIds?: ReadonlySet<string>;
  }): number {
    return this.continuationTracker.resolveThreadsByBotFollowUp({
      ...params,
      nowMs: this.clock.now(),
    });
  }

  recordMessageRecalled(platform: Platform, groupId: string, messageId: string): boolean {
    if (this.behavior.dynamicTiming.enabled) {
      this.topicTracker.recordMessageRecalled(platform, groupId, messageId);
    }
    const recentKey = `${platform}\0${groupId}`;
    const recentList = this.recentBotInteractionsByKey.get(recentKey);
    if (recentList !== undefined) {
      for (let i = recentList.length - 1; i >= 0; i -= 1) {
        if (recentList[i]?.messageId === messageId) {
          recentList.splice(i, 1);
        }
      }
      if (recentList.length === 0) {
        this.recentBotInteractionsByKey.delete(recentKey);
      }
    }
    return this.continuationTracker.recordMessageRecalled(
      platform,
      groupId,
      messageId,
      this.clock.now(),
    );
  }

  recordMessageUpdated(message: ChatMessage): void {
    this.continuationTracker.recordMessageUpdated(message, this.clock.now());
  }

  clearContinuationGroup(platform: Platform, groupId: string): boolean {
    this.recentBotInteractionsByKey.delete(`${platform}\0${groupId}`);
    this.topicTracker.clearGroup(platform, groupId);
    this.moodTracker.resetGroup(platform, groupId);
    return this.continuationTracker.clearGroup(platform, groupId);
  }

  getMoodTracker(): GroupMoodTracker {
    return this.moodTracker;
  }

  getTopicTracker(): TopicTracker {
    return this.topicTracker;
  }

  getNextPendingFlushAtMs(groupId: string, platform?: Platform): number | null {
    if (!this.behavior.dynamicTiming.enabled) {
      const win = this.getPendingWindow(groupId, platform);
      return win !== null ? win.debounceUntilMs : null;
    }
    const groupKey = this.resolveDynamicGroupKey(groupId, platform);
    const groupTopics = groupKey !== undefined ? this.topicWindowsByGroup.get(groupKey) : undefined;
    if (groupTopics === undefined || groupTopics.size === 0) {
      return null;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const win of groupTopics.values()) {
      if (win.debounceUntilMs < earliest) {
        earliest = win.debounceUntilMs;
      }
    }
    return Number.isFinite(earliest) ? earliest : null;
  }

  getPendingTopicWindows(groupId: string, platform?: Platform): PendingWindowSnapshot[] {
    if (!this.behavior.dynamicTiming.enabled) {
      const single = this.getPendingWindow(groupId, platform);
      return single !== null ? [single] : [];
    }
    const groupKey = this.resolveDynamicGroupKey(groupId, platform);
    const groupTopics = groupKey !== undefined ? this.topicWindowsByGroup.get(groupKey) : undefined;
    if (groupTopics === undefined || groupTopics.size === 0) {
      return [];
    }
    return [...groupTopics.values()]
      .sort((a, b) => a.debounceUntilMs - b.debounceUntilMs || a.openedAtMs - b.openedAtMs)
      .map((win) => this.toPendingWindowSnapshot(win));
  }

  scheduleSemanticWaitWindow(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly topicKey: string;
    readonly messages: readonly ChatMessage[];
    readonly addressingByMessageId?: ReadonlyMap<string, AddressingResult>;
    readonly firstCandidateAtMs: number;
    readonly waitUntilMs: number;
    readonly semanticWaitCount: number;
    readonly activityOverride?: BehaviorActivity;
  }): number | null {
    if (!this.behavior.dynamicTiming.enabled || params.messages.length === 0) {
      return null;
    }
    const nowMs = this.clock.now();
    const groupKey = this.scopedKey(params.platform, params.groupId);
    this.registerGroupPlatform(params.groupId, params.platform);
    const groupTopics = this.getOrCreateDynamicGroupTopics(groupKey);
    const hardDeadlineMs =
      params.firstCandidateAtMs + this.behavior.dynamicTiming.maxTopicCoalesceMs;
    const debounceUntilMs = Math.min(hardDeadlineMs, Math.max(nowMs, params.waitUntilMs));

    const entriesByMessageId = new Map<string, PendingMentionCandidate>();
    let latestEntry: PendingMentionCandidate | undefined;
    let hasWeakSignal = false;
    for (const msg of params.messages) {
      if (msg.recalled === true) {
        continue;
      }
      const addressing =
        params.addressingByMessageId?.get(msg.messageId) ??
        detectAddressingSync({
          message: msg,
          selfUserId: this.getSelfUserId(),
          aliases: this.resolveAliases(),
          knownBotIds: this.behavior.knownBotIds,
          allowKnownBots: this.allowKnownBots,
        });
      hasWeakSignal ||= addressing.hasWeakSignal;
      const entry: PendingMentionCandidate = { message: msg, addressing };
      entriesByMessageId.set(msg.messageId, entry);
      latestEntry = entry;
    }
    if (latestEntry === undefined || entriesByMessageId.size === 0) {
      return null;
    }

    const window: PendingWindow = {
      key: groupKey,
      platform: params.platform,
      groupId: params.groupId,
      openedAtMs: params.firstCandidateAtMs,
      debounceUntilMs,
      hardDeadlineMs,
      hasDirectMention: false,
      hasWeakSignal,
      hasStrongContinuation: false,
      hasUnansweredQuestion: false,
      hasAnsweredQuestion: false,
      mentionUserIds: new Set(),
      mentionCandidates: new Map(),
      entriesByMessageId,
      latestMessage: latestEntry.message,
      latestAddressing: latestEntry.addressing,
      budgetExhaustedDuringWindow: false,
      ...(params.activityOverride !== undefined
        ? { activityOverride: params.activityOverride }
        : {}),
      topicKey: params.topicKey,
      scenario: 'semantic_wait',
      firstCandidateAtMs: params.firstCandidateAtMs,
      semanticWaitCount: params.semanticWaitCount,
      hasWaitedBefore: true,
    };
    this.recomputeWindowQuestionState(window);
    this.recomputeWindowContinuationState(window, nowMs, false);
    this.setDynamicTopicWindow(groupTopics, params.topicKey, window);
    return window.debounceUntilMs;
  }

  resolveContinuationThread(platform: Platform, groupId: string, threadId: string): boolean {
    return this.continuationTracker.resolveThread(platform, groupId, threadId, this.clock.now());
  }

  getOpenContinuationThreads(platform: Platform, groupId: string): readonly BotQuestionThread[] {
    if (!this.continuationTracker.isEnabled()) {
      return [];
    }
    return this.continuationTracker.getSnapshot(platform, groupId, this.clock.now()).openThreads;
  }

  isSemanticJudgmentCandidate(
    message: ChatMessage,
    addressing: AddressingResult,
    continuation?: ContinuationEvaluation,
  ): boolean {
    if (!this.behavior.semanticJudgment.enabled) {
      return false;
    }
    const nowMs = this.clock.now();
    const msSinceLastBotReply = this.getMsSinceLastBotReply(
      message.platform,
      message.groupId,
      nowMs,
    );
    const recentQuestion = this.getRecentBotQuestionContext(
      message.platform,
      message.groupId,
      nowMs,
    );
    const openThreads = this.getOpenContinuationThreads(message.platform, message.groupId);
    return detectSemanticJudgmentNeed({
      entries: [
        {
          message,
          addressing,
          ...(continuation !== undefined ? { continuation } : {}),
        },
      ],
      selfUserId: this.getSelfUserId(),
      msSinceLastBotReply,
      recentBotWindowMs: this.behavior.semanticJudgment.recentBotWindowMs,
      recentBotQuestionTargetUserIds: recentQuestion.targetUserIds,
      hasRecentBotQuestion: recentQuestion.hasRecentBotQuestion,
      openThreads,
    }).eligible;
  }

  peekContinuation(message: ChatMessage, addressing: AddressingResult): ContinuationEvaluation {
    return this.continuationTracker.evaluateMessage({
      message,
      addressing,
      selfUserId: this.getSelfUserId(),
      botAliases: this.resolveAliases(),
      isBotSender: this.isBotSenderMessage(message),
      isNonAnswer: isPureNonAnswerMessage(message),
      nowMs: this.clock.now(),
      recordCandidate: false,
    });
  }

  getContinuationSnapshot(platform: Platform, groupId: string): GroupContinuationSnapshot {
    return this.continuationTracker.getSnapshot(platform, groupId, this.clock.now());
  }

  getActivityTracker(): GroupActivityTracker {
    return this.activityTracker;
  }

  getMentionQuotaTracker(): MentionQuotaTracker {
    return this.mentionQuotaTracker;
  }

  getBotMentionQuotaTracker(): MentionQuotaTracker {
    return this.botMentionQuotaTracker;
  }

  getMentionQuotaTrackerForMessage(message: ChatMessage): MentionQuotaTracker {
    return this.isBotSenderMessage(message)
      ? this.botMentionQuotaTracker
      : this.mentionQuotaTracker;
  }

  private resolveAddressingStore(
    sessionGeneration?: number,
  ): Pick<Store, 'getMessage'> | undefined {
    const store = this.store;
    if (store === undefined) {
      return undefined;
    }
    if (sessionGeneration === undefined || sessionGeneration === 0) {
      return store;
    }
    if (store.getMessageInSession !== undefined) {
      return {
        getMessage: (params) =>
          store.getMessageInSession!({
            platform: params.platform,
            groupId: params.groupId,
            messageId: params.messageId,
            sessionGeneration,
          }),
      };
    }
    return {
      getMessage: async (params) => {
        const found = await store.getMessage(params);
        if (found === null || (found.sessionGeneration ?? 0) !== sessionGeneration) {
          return null;
        }
        return found;
      },
    };
  }

  async evaluateMessage(input: GateMessageInput): Promise<GateDecision> {
    const addressingStore = this.resolveAddressingStore(input.sessionGeneration);
    const addressing = await detectAddressing({
      message: input.message,
      selfUserId: this.getSelfUserId(),
      aliases: this.resolveAliases(input.extraAliases),
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(input.replyTargetMessage !== undefined
        ? { replyTargetMessage: input.replyTargetMessage }
        : {}),
      ...(addressingStore !== undefined ? { store: addressingStore } : {}),
    });

    if (!addressing.isDirectMention) {
      await this.prepareSemanticInterestMatches(input);
    }
    return this.evaluateWithAddressing(input, addressing);
  }

  /**
   * Runs the optional M9-3 social decision helper for an ambiguous M7 outcome.
   * Returns null when disabled/unavailable so callers keep the baseline gate decision.
   */
  async evaluateSocialDecision(
    params: SocialDecisionRequest,
  ): Promise<SocialDecisionResult | null> {
    if (!this.behavior.socialDecision.enabled || this.socialDecision === undefined) {
      return null;
    }
    return this.socialDecision.decide(params);
  }

  private async prepareSemanticInterestMatches(input: GateMessageInput): Promise<void> {
    const semanticRetrieval = this.semanticRetrieval;
    if (
      semanticRetrieval === undefined ||
      !semanticRetrieval.isFeatureEnabled('interestMatching') ||
      !this.behavior.personaParticipation.enabled ||
      input.signal?.aborted === true ||
      input.inserted !== true ||
      input.message.isHistoryBackfill === true ||
      input.message.isSelf ||
      input.message.sender.userId === this.getSelfUserId() ||
      input.groupSendable === false ||
      !this.isGroupAllowed(input.message.groupId) ||
      this.blacklistSet.has(input.message.sender.userId)
    ) {
      return;
    }
    const interests = this.resolvePersonaInterests();
    if (interests.length === 0) {
      return;
    }
    try {
      const labels = await semanticRetrieval.matchInterestLabels({
        messageText: extractPlainText(input.message.segments),
        interests,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      });
      if (labels.length > 0) {
        const messageKey = this.semanticInterestMessageKey(input.message);
        this.semanticInterestLabelsByMessageKey.set(messageKey, labels);
        if (this.semanticInterestLabelsByMessageKey.size > 1000) {
          const oldest = this.semanticInterestLabelsByMessageKey.keys().next().value;
          if (oldest !== undefined) {
            this.semanticInterestLabelsByMessageKey.delete(oldest);
          }
        }
      }
    } catch {
      // Semantic interest matching failures degrade to keyword matching.
    }
  }

  private semanticInterestMessageKey(message: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly messageId: string;
  }): string {
    return `${message.platform}:${message.groupId}:${message.messageId}`;
  }

  evaluateMessageSync(input: GateMessageInput): GateDecision {
    const addressing = detectAddressingSync({
      message: input.message,
      selfUserId: this.getSelfUserId(),
      aliases: this.resolveAliases(input.extraAliases),
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(input.replyTargetMessage !== undefined
        ? { replyTargetMessage: input.replyTargetMessage }
        : {}),
    });

    return this.evaluateWithAddressing(input, addressing);
  }

  flushWindow(groupId: string, options: FlushWindowOptions = {}): GateDecision {
    if (this.behavior.dynamicTiming.enabled) {
      return this.flushDynamicTopicWindow(groupId, options);
    }
    const windowKey = this.resolveWindowKey(groupId, options.platform);
    const window = windowKey !== undefined ? this.windows.get(windowKey) : undefined;
    if (window === undefined || windowKey === undefined) {
      return { action: 'skip', reason: 'no_pending_window' };
    }

    this.windows.delete(windowKey);
    return this.evaluateFlushedWindow(window, options);
  }

  flushNextReadyWindow(groupId: string, options: FlushWindowOptions = {}): GateDecision {
    return this.flushWindow(groupId, { ...options, onlyDue: true });
  }

  private flushDynamicTopicWindow(groupId: string, options: FlushWindowOptions): GateDecision {
    const groupKey = this.resolveDynamicGroupKey(groupId, options.platform);
    const groupTopics = groupKey !== undefined ? this.topicWindowsByGroup.get(groupKey) : undefined;
    if (groupTopics === undefined || groupTopics.size === 0 || groupKey === undefined) {
      return { action: 'skip', reason: 'no_pending_window' };
    }

    const nowMs = this.clock.now();
    if (options.groupSendable === false) {
      const fallbackWin = [...groupTopics.values()][0];
      this.topicWindowsByGroup.delete(groupKey);
      return {
        action: 'skip',
        reason: 'group_not_sendable',
        ...(fallbackWin !== undefined
          ? {
              addressing: fallbackWin.hasDirectMention
                ? fallbackWin.latestMentionAddressing
                : fallbackWin.latestAddressing,
              triggerMessage: fallbackWin.hasDirectMention
                ? fallbackWin.latestMentionMessage
                : fallbackWin.latestMessage,
              ...(fallbackWin.topicKey !== undefined ? { topicKey: fallbackWin.topicKey } : {}),
            }
          : {}),
      };
    }

    let selected: PendingWindow | undefined;
    if (options.topicKey !== undefined) {
      selected = groupTopics.get(options.topicKey);
    } else {
      const candidates = [...groupTopics.values()].filter(
        (win) => options.onlyDue !== true || win.debounceUntilMs <= nowMs,
      );
      candidates.sort((a, b) => {
        const pa = a.hasDirectMention ? 5 : TOPIC_SCENARIO_PRIORITY[a.scenario ?? 'ambient'];
        const pb = b.hasDirectMention ? 5 : TOPIC_SCENARIO_PRIORITY[b.scenario ?? 'ambient'];
        if (pa !== pb) {
          return pb - pa;
        }
        if (a.debounceUntilMs !== b.debounceUntilMs) {
          return a.debounceUntilMs - b.debounceUntilMs;
        }
        return a.openedAtMs - b.openedAtMs;
      });
      selected = candidates[0];
    }

    if (selected === undefined) {
      return { action: 'skip', reason: 'no_pending_window' };
    }

    const selectedKey = selected.topicKey ?? '';
    groupTopics.delete(selectedKey);
    if (groupTopics.size === 0) {
      this.topicWindowsByGroup.delete(groupKey);
    }
    return this.evaluateFlushedWindow(selected, options);
  }

  private evaluateFlushedWindow(window: PendingWindow, options: FlushWindowOptions): GateDecision {
    const nowMs = this.clock.now();
    const meta = {
      ...(window.topicKey !== undefined ? { topicKey: window.topicKey } : {}),
      ...(window.scenario !== undefined ? { scenario: window.scenario } : {}),
      ...(window.hasWaitedBefore === true ? { hasWaitedBefore: true } : {}),
    };

    if (options.groupSendable === false) {
      return {
        action: 'skip',
        reason: 'group_not_sendable',
        addressing: window.hasDirectMention
          ? window.latestMentionAddressing
          : window.latestAddressing,
        triggerMessage: window.hasDirectMention
          ? window.latestMentionMessage
          : window.latestMessage,
        ...meta,
      };
    }

    const botMsgsInLastMinute = this.getBotMessageCountInWindow(
      window.platform,
      window.groupId,
      DEFAULT_RATE_WINDOW_MS,
      nowMs,
    );
    if (botMsgsInLastMinute >= this.behavior.maxBotMessagesPerMinute) {
      return {
        action: 'skip',
        reason: 'group_rate_limit',
        addressing: window.hasDirectMention
          ? window.latestMentionAddressing
          : window.latestAddressing,
        triggerMessage: window.hasDirectMention
          ? window.latestMentionMessage
          : window.latestMessage,
        ...meta,
      };
    }

    if (window.hasDirectMention) {
      const candidates = [...window.mentionCandidates.values()].reverse();
      const fallbackMessage = window.latestMentionMessage ?? window.latestMessage;
      const fallbackAddressing = window.latestMentionAddressing ?? window.latestAddressing;

      if (options.mentionBudgetExhausted === true) {
        return {
          action: 'skip',
          reason: 'budget_exhausted',
          addressing: fallbackAddressing,
          triggerMessage: fallbackMessage,
          ...meta,
        };
      }

      let lastExceededScope: 'user' | 'group' | 'global' | undefined;
      let hitBotReplyRateLimit = false;
      let hitSpeakerLoopLimit = false;
      for (const candidate of candidates) {
        const isBot = this.isBotSenderMessage(candidate.message);
        if (isBot) {
          if (!this.allowKnownBots) {
            continue;
          }
          if (!this.checkBotReplyRateLimit(window.platform, window.groupId, nowMs)) {
            hitBotReplyRateLimit = true;
            continue;
          }
        }
        if (
          !this.isHumanMentionExemptFromLoopBreaker(candidate.message, true) &&
          !this.checkSpeakerReplyLoopBreaker(
            window.platform,
            window.groupId,
            candidate.message.sender.userId,
            nowMs,
          )
        ) {
          hitSpeakerLoopLimit = true;
          continue;
        }
        const quotaTracker = isBot ? this.botMentionQuotaTracker : this.mentionQuotaTracker;
        const consumed = quotaTracker.tryConsume(
          {
            platform: window.platform,
            groupId: window.groupId,
            userId: candidate.message.sender.userId,
          },
          nowMs,
        );
        if (consumed.consumed) {
          if (isBot) {
            this.recordBotReplyToBot(window.platform, window.groupId, nowMs);
          }
          if (this.continuationTracker.isEnabled()) {
            this.continuationTracker.resolveThreadsOnDirectReply({
              platform: window.platform,
              groupId: window.groupId,
              message: candidate.message,
              isNonAnswer: isPureNonAnswerMessage(candidate.message),
              nowMs,
            });
          }
          return {
            action: 'respond_now',
            reason: 'direct_mention',
            quotaConsumed: true,
            addressing: candidate.addressing,
            triggerMessage: candidate.message,
            ...meta,
          };
        }
        lastExceededScope = consumed.exceededScope;
        if (consumed.exceededScope !== 'user') {
          break;
        }
      }

      if (hitBotReplyRateLimit && lastExceededScope === undefined) {
        return {
          action: 'skip',
          reason: 'bot_reply_rate_limit',
          addressing: fallbackAddressing,
          triggerMessage: fallbackMessage,
          ...meta,
        };
      }

      if (hitSpeakerLoopLimit && lastExceededScope === undefined) {
        return {
          action: 'skip',
          reason: 'speaker_reply_loop_limit',
          addressing: fallbackAddressing,
          triggerMessage: fallbackMessage,
          ...meta,
        };
      }

      return {
        action: 'skip',
        reason: 'mention_quota_exceeded',
        ...(lastExceededScope !== undefined ? { quotaScope: lastExceededScope } : {}),
        addressing: fallbackAddressing,
        triggerMessage: fallbackMessage,
        ...meta,
      };
    }

    if (this.continuationTracker.isEnabled()) {
      this.recomputeWindowContinuationState(window, nowMs, false);
    }
    const triggerMessage =
      window.hasStrongContinuation && window.latestContinuationMessage !== undefined
        ? window.latestContinuationMessage
        : window.latestMessage;
    const addressing =
      window.hasStrongContinuation && window.latestContinuationAddressing !== undefined
        ? window.latestContinuationAddressing
        : window.latestAddressing;
    const continuation = window.latestContinuationEvaluation;

    if (options.budgetExhausted === true || window.budgetExhaustedDuringWindow) {
      return {
        action: 'skip',
        reason: 'budget_exhausted',
        addressing,
        triggerMessage,
        ...(continuation !== undefined ? { continuation } : {}),
        ...meta,
      };
    }

    const effectiveActivity =
      options.activityOverride ?? window.activityOverride ?? this.behavior.activity;
    const tier = resolveActivityTier(this.behavior, effectiveActivity);
    if (!tier.allowNonMention) {
      return {
        action: 'skip',
        reason: 'non_mention_disabled',
        probability: 0,
        addressing,
        triggerMessage,
        ...(continuation !== undefined ? { continuation } : {}),
        ...meta,
      };
    }

    if (
      window.hasStrongContinuation &&
      continuation?.status === 'strong' &&
      continuation.threadId !== undefined
    ) {
      if (
        !this.checkSpeakerReplyLoopBreaker(
          window.platform,
          window.groupId,
          triggerMessage.sender.userId,
          nowMs,
        )
      ) {
        return {
          action: 'skip',
          reason: 'speaker_reply_loop_limit',
          addressing,
          triggerMessage,
          continuation,
          ...meta,
        };
      }
      this.continuationTracker.resolveThread(
        window.platform,
        window.groupId,
        continuation.threadId,
        nowMs,
      );
      return {
        action: 'respond_now',
        reason: 'strong_continuation',
        continuation,
        ...(window.hasWeakSignal ? { hasWeakSignal: true } : {}),
        ...(window.hasUnansweredQuestion ? { hasUnansweredQuestion: true } : {}),
        ...(window.hasAnsweredQuestion ? { hasAnsweredQuestion: true } : {}),
        addressing,
        triggerMessage,
        ...meta,
      };
    }

    if (this.behavior.semanticJudgment.enabled) {
      const activeEntries = [...window.entriesByMessageId.values()].filter(
        (entry) =>
          entry.message.recalled !== true &&
          !entry.message.isSelf &&
          entry.message.sender.userId !== this.getSelfUserId() &&
          !this.isBotSenderMessage(entry.message) &&
          !entry.addressing.ignoredAsSelf &&
          !entry.addressing.ignoredAsKnownBot,
      );
      const semanticDecision = this.tryBuildSemanticJudgeDecision({
        platform: window.platform,
        groupId: window.groupId,
        entries: activeEntries,
        hasWeakSignal: window.hasWeakSignal,
        hasUnansweredQuestion: window.hasUnansweredQuestion,
        hasAnsweredQuestion: window.hasAnsweredQuestion,
        nowMs,
      });
      if (semanticDecision !== null) {
        return { ...semanticDecision, ...meta };
      }
    }

    if (
      !this.checkSpeakerReplyLoopBreaker(
        window.platform,
        window.groupId,
        triggerMessage.sender.userId,
        nowMs,
      )
    ) {
      return {
        action: 'skip',
        reason: 'speaker_reply_loop_limit',
        addressing,
        triggerMessage,
        ...(continuation !== undefined ? { continuation } : {}),
        ...meta,
      };
    }

    return {
      ...this.sampleNonMentionResponse({
        platform: window.platform,
        groupId: window.groupId,
        effectiveActivity,
        tier,
        hasWeakSignal: window.hasWeakSignal,
        hasUnansweredQuestion: window.hasUnansweredQuestion,
        hasAnsweredQuestion: window.hasAnsweredQuestion,
        nowMs,
        addressing,
        triggerMessage,
        ...(continuation !== undefined ? { continuation } : {}),
      }),
      ...meta,
    };
  }

  recordBotMessageSent(
    groupId: string,
    timestampMs: number = this.clock.now(),
    platform?: Platform,
  ): void {
    if (platform !== undefined) {
      this.registerGroupPlatform(groupId, platform);
      this.activityTracker.recordBotReply(this.scopedKey(platform, groupId), timestampMs);
      return;
    }

    const knownPlatforms = this.platformsByGroupId.get(groupId);
    if (knownPlatforms !== undefined && knownPlatforms.size > 0) {
      for (const knownPlatform of knownPlatforms) {
        this.activityTracker.recordBotReply(this.scopedKey(knownPlatform, groupId), timestampMs);
      }
      return;
    }

    this.activityTracker.recordBotReply(this.unscopedKey(groupId), timestampMs);
  }

  recordBotSendAttempt(
    groupId: string,
    timestampMs: number = this.clock.now(),
    platform?: Platform,
  ): void {
    if (platform !== undefined) {
      this.registerGroupPlatform(groupId, platform);
      this.activityTracker.recordBotSendAttempt(this.scopedKey(platform, groupId), timestampMs);
      return;
    }

    const knownPlatforms = this.platformsByGroupId.get(groupId);
    if (knownPlatforms !== undefined && knownPlatforms.size > 0) {
      for (const knownPlatform of knownPlatforms) {
        this.activityTracker.recordBotSendAttempt(
          this.scopedKey(knownPlatform, groupId),
          timestampMs,
        );
      }
      return;
    }

    this.activityTracker.recordBotSendAttempt(this.unscopedKey(groupId), timestampMs);
  }

  tryReserveBotMessageSlot(params: {
    platform: Platform;
    groupId: string;
    reservationId: string;
    timestampMs?: number;
  }): boolean {
    const nowMs = params.timestampMs ?? this.clock.now();
    this.registerGroupPlatform(params.groupId, params.platform);
    const count = this.getBotMessageCountInWindow(
      params.platform,
      params.groupId,
      DEFAULT_RATE_WINDOW_MS,
      nowMs,
    );
    if (count >= this.behavior.maxBotMessagesPerMinute) {
      return false;
    }

    const key = this.scopedKey(params.platform, params.groupId);
    let reservations = this.pendingBotSendReservations.get(key);
    if (reservations === undefined) {
      reservations = new Map();
      this.pendingBotSendReservations.set(key, reservations);
    }
    reservations.set(params.reservationId, nowMs);
    return true;
  }

  releaseBotMessageReservation(params: {
    platform: Platform;
    groupId: string;
    reservationId: string;
  }): boolean {
    const key = this.scopedKey(params.platform, params.groupId);
    const reservations = this.pendingBotSendReservations.get(key);
    if (reservations === undefined) {
      return false;
    }
    const deleted = reservations.delete(params.reservationId);
    if (reservations.size === 0) {
      this.pendingBotSendReservations.delete(key);
    }
    return deleted;
  }

  async refreshPendingMessage(
    message: ChatMessage,
    extraAliases?: readonly string[],
    sessionGeneration?: number,
  ): Promise<PendingWindowUpdateResult> {
    if (this.behavior.dynamicTiming.enabled) {
      return this.refreshDynamicPendingMessage(message, extraAliases, sessionGeneration);
    }
    const key = this.scopedKey(message.platform, message.groupId);
    const window = this.windows.get(key);
    if (window === undefined || !window.entriesByMessageId.has(message.messageId)) {
      return {
        affected: false,
        cleared: false,
        hasDirectMention: window?.hasDirectMention ?? false,
      };
    }

    if (message.recalled === true) {
      return this.removePendingMessage(message.platform, message.groupId, message.messageId);
    }

    const addressingStore = this.resolveAddressingStore(
      sessionGeneration ?? message.sessionGeneration,
    );
    const addressing = await detectAddressing({
      message,
      selfUserId: this.getSelfUserId(),
      aliases: this.resolveAliases(extraAliases),
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(addressingStore !== undefined ? { store: addressingStore } : {}),
    });

    // Re-check window existence after await
    const current = this.windows.get(key);
    if (current !== window || !current.entriesByMessageId.has(message.messageId)) {
      return {
        affected: false,
        cleared: false,
        hasDirectMention: current?.hasDirectMention ?? false,
      };
    }

    const nowMs = this.clock.now();
    this.continuationTracker.recordMessageUpdated(message, nowMs);
    current.entriesByMessageId.set(message.messageId, { message, addressing });
    return this.rebuildPendingWindow(current, nowMs);
  }

  removePendingMessage(
    platform: Platform,
    groupId: string,
    messageId: string,
  ): PendingWindowUpdateResult {
    const nowMs = this.clock.now();
    const continuationRemoved = this.continuationTracker.recordMessageRecalled(
      platform,
      groupId,
      messageId,
      nowMs,
    );
    if (this.behavior.dynamicTiming.enabled) {
      this.topicTracker.recordMessageRecalled(platform, groupId, messageId);
      return this.removeDynamicPendingMessage(
        platform,
        groupId,
        messageId,
        nowMs,
        continuationRemoved,
      );
    }
    const key = this.scopedKey(platform, groupId);
    const window = this.windows.get(key);
    if (window === undefined) {
      return {
        affected: false,
        cleared: false,
        hasDirectMention: false,
      };
    }
    if (!window.entriesByMessageId.has(messageId)) {
      if (continuationRemoved) {
        this.recomputeWindowContinuationState(window, nowMs, false);
      }
      return {
        affected: false,
        cleared: false,
        hasDirectMention: window.hasDirectMention,
      };
    }

    window.entriesByMessageId.delete(messageId);
    return this.rebuildPendingWindow(window, nowMs);
  }

  private rebuildPendingWindow(window: PendingWindow, nowMs: number): PendingWindowUpdateResult {
    if (window.entriesByMessageId.size === 0) {
      this.windows.delete(window.key);
      return { affected: true, cleared: true, hasDirectMention: false };
    }

    window.mentionUserIds.clear();
    window.mentionCandidates.clear();
    window.hasDirectMention = false;
    window.hasWeakSignal = false;
    delete window.latestMentionMessage;
    delete window.latestMentionAddressing;

    let latestEntry: PendingMentionCandidate | undefined;
    for (const entry of window.entriesByMessageId.values()) {
      latestEntry = entry;
      window.hasWeakSignal ||= entry.addressing.hasWeakSignal;
      if (entry.addressing.isDirectMention) {
        window.hasDirectMention = true;
        window.mentionUserIds.add(entry.message.sender.userId);
        window.mentionCandidates.delete(entry.message.sender.userId);
        window.mentionCandidates.set(entry.message.sender.userId, entry);
        window.latestMentionMessage = entry.message;
        window.latestMentionAddressing = entry.addressing;
      }
    }

    if (latestEntry === undefined) {
      this.windows.delete(window.key);
      return { affected: true, cleared: true, hasDirectMention: false };
    }

    window.latestMessage = latestEntry.message;
    window.latestAddressing = latestEntry.addressing;
    this.recomputeWindowQuestionState(window);
    this.recomputeWindowContinuationState(window, nowMs, false);

    if (window.hasDirectMention) {
      const mentionDeadline = window.openedAtMs + this.behavior.mentionDebounceMs;
      window.hardDeadlineMs = Math.min(window.hardDeadlineMs, mentionDeadline);
      window.debounceUntilMs = Math.min(window.debounceUntilMs, mentionDeadline);
      return {
        affected: true,
        cleared: false,
        hasDirectMention: true,
        flushAtMs: Math.max(nowMs, window.debounceUntilMs),
      };
    }

    const tier = resolveActivityTier(this.behavior, window.activityOverride);
    if (!tier.allowNonMention) {
      this.windows.delete(window.key);
      return { affected: true, cleared: true, hasDirectMention: false };
    }

    window.hardDeadlineMs = window.openedAtMs + tier.maxCoalesceMs;
    window.debounceUntilMs = Math.min(window.hardDeadlineMs, window.openedAtMs + tier.debounceMs);
    return {
      affected: true,
      cleared: false,
      hasDirectMention: false,
      flushAtMs: Math.max(nowMs, window.debounceUntilMs),
    };
  }

  clearWindow(groupId: string, platform?: Platform): boolean {
    const key = this.resolveWindowKey(groupId, platform);
    if (key === undefined) {
      return false;
    }
    const deletedLegacy = this.windows.delete(key);
    const deletedDynamic = this.topicWindowsByGroup.delete(key);
    return deletedLegacy || deletedDynamic;
  }

  getPendingWindow(groupId: string, platform?: Platform): PendingWindowSnapshot | null {
    if (this.behavior.dynamicTiming.enabled) {
      const list = this.getPendingTopicWindows(groupId, platform);
      return list[0] ?? null;
    }
    const key = this.resolveWindowKey(groupId, platform);
    const window = key !== undefined ? this.windows.get(key) : undefined;
    if (window === undefined) {
      return null;
    }
    return this.toPendingWindowSnapshot(window);
  }

  private toPendingWindowSnapshot(window: PendingWindow): PendingWindowSnapshot {
    return {
      platform: window.platform,
      groupId: window.groupId,
      openedAtMs: window.openedAtMs,
      debounceUntilMs: window.debounceUntilMs,
      hardDeadlineMs: window.hardDeadlineMs,
      hasDirectMention: window.hasDirectMention,
      hasWeakSignal: window.hasWeakSignal,
      hasStrongContinuation: window.hasStrongContinuation,
      hasUnansweredQuestion: window.hasUnansweredQuestion,
      hasAnsweredQuestion: window.hasAnsweredQuestion,
      mentionUserIds: [...window.mentionUserIds],
      latestMessage: window.latestMessage,
      triggerMessage: window.hasDirectMention
        ? (window.latestMentionMessage ?? window.latestMessage)
        : window.hasStrongContinuation && window.latestContinuationMessage !== undefined
          ? window.latestContinuationMessage
          : window.latestMessage,
      ...(window.latestContinuationEvaluation !== undefined
        ? { continuation: window.latestContinuationEvaluation }
        : {}),
      ...(window.topicKey !== undefined ? { topicKey: window.topicKey } : {}),
      ...(window.scenario !== undefined ? { scenario: window.scenario } : {}),
      ...(window.semanticWaitCount !== undefined
        ? { semanticWaitCount: window.semanticWaitCount }
        : {}),
    };
  }

  private evaluateWithAddressing(
    input: GateMessageInput,
    addressing: AddressingResult,
  ): GateDecision {
    const { message } = input;
    const nowMs = this.clock.now();
    const key = this.scopedKey(message.platform, message.groupId);
    this.registerGroupPlatform(message.groupId, message.platform);

    if (input.signal?.aborted || input.canProceed?.() === false) {
      return { action: 'skip', reason: 'not_admitted', addressing };
    }

    if (input.inserted !== true) {
      return {
        action: 'skip',
        reason: input.inserted === false ? 'duplicate_message' : 'not_admitted',
        addressing,
      };
    }

    if (message.isHistoryBackfill === true) {
      return { action: 'skip', reason: 'history_backfill', addressing };
    }

    if (
      addressing.ignoredAsSelf ||
      message.isSelf ||
      message.sender.userId === this.getSelfUserId()
    ) {
      return { action: 'skip', reason: 'self_message', addressing };
    }

    if (
      addressing.ignoredAsKnownBot ||
      (!this.allowKnownBots && this.isBotSenderMessage(message))
    ) {
      return { action: 'skip', reason: 'known_bot', addressing };
    }

    // Even when allowReplyToBots=true, bot messages NEVER trigger spontaneous (non-mention) replies.
    if (this.isBotSenderMessage(message) && !addressing.isDirectMention) {
      return { action: 'skip', reason: 'known_bot', addressing };
    }

    if (!this.isGroupAllowed(message.groupId)) {
      return { action: 'skip', reason: 'group_not_allowed', addressing };
    }

    if (input.groupSendable === false) {
      this.windows.delete(key);
      this.topicWindowsByGroup.delete(key);
      this.topicTracker.clearGroup(message.platform, message.groupId);
      return { action: 'skip', reason: 'group_not_sendable', addressing };
    }

    if (this.blacklistSet.has(message.sender.userId)) {
      return { action: 'skip', reason: 'blacklisted_user', addressing };
    }

    this.activityTracker.recordInboundMessage(key, nowMs);

    const signature = computeMessageSignature(message, {
      includeSender: addressing.isDirectMention,
    });
    if (signature !== null && this.behavior.repeatWindowMs > 0) {
      this.activityTracker.recordSignature(key, signature, nowMs, this.behavior.repeatWindowMs);
      const count = this.activityTracker.getSignatureCount(
        key,
        signature,
        this.behavior.repeatWindowMs,
        nowMs,
      );
      if (count >= this.behavior.repeatThreshold) {
        return { action: 'skip', reason: 'repetition_suppressed', addressing };
      }
    }

    const botMsgsInLastMinute = this.getBotMessageCountInWindow(
      message.platform,
      message.groupId,
      DEFAULT_RATE_WINDOW_MS,
      nowMs,
    );
    if (botMsgsInLastMinute >= this.behavior.maxBotMessagesPerMinute) {
      return { action: 'skip', reason: 'group_rate_limit', addressing };
    }

    if (
      !this.isHumanMentionExemptFromLoopBreaker(message, addressing.isDirectMention) &&
      !this.checkSpeakerReplyLoopBreaker(
        message.platform,
        message.groupId,
        message.sender.userId,
        nowMs,
      )
    ) {
      return {
        action: 'skip',
        reason: 'speaker_reply_loop_limit',
        addressing,
        triggerMessage: message,
      };
    }

    if (addressing.isDirectMention) {
      if (this.behavior.dynamicTiming.enabled) {
        const topicRes = this.topicTracker.resolveTopicForInbound({
          message,
          addressing,
          selfUserId: this.getSelfUserId(),
          isHumanQuestion: false,
          ...(input.activeTurnTopicKey !== undefined
            ? { activeTurnTopicKey: input.activeTurnTopicKey }
            : {}),
          openWindowTopicKeysByAuthor: this.getOpenWindowTopicKeysByAuthor(key),
          nowMs,
        });
        if (topicRes.isHandledOpportunity) {
          return {
            action: 'skip',
            reason: 'already_handled_opportunity',
            addressing,
            topicKey: topicRes.topicKey,
          };
        }
        return this.handleDynamicDirectMention(input, addressing, key, nowMs, topicRes);
      }
      return this.handleDirectMention(input, addressing, key, nowMs);
    }

    if (this.continuationTracker.isEnabled()) {
      if (isHumanQuestionMessage(message, this.getSelfUserId(), this.knownBotSet)) {
        this.continuationTracker.recordHumanQuestion(message, nowMs);
      } else {
        this.continuationTracker.recordHumanReplyAttribution({
          message,
          selfUserId: this.getSelfUserId(),
          isNonAnswer: isPureNonAnswerMessage(message),
          nowMs,
        });
      }
    }

    if (this.behavior.dynamicTiming.enabled) {
      const peekCont = this.continuationTracker.isEnabled()
        ? this.continuationTracker.evaluateMessage({
            message,
            addressing,
            selfUserId: this.getSelfUserId(),
            botAliases: this.resolveAliases(input.extraAliases),
            isBotSender: this.isBotSenderMessage(message),
            isNonAnswer: isPureNonAnswerMessage(message),
            nowMs,
            recordCandidate: false,
          })
        : undefined;
      const isHumanQ = isHumanQuestionMessage(message, this.getSelfUserId(), this.knownBotSet);
      const topicRes = this.topicTracker.resolveTopicForInbound({
        message,
        addressing,
        ...(peekCont !== undefined ? { continuation: peekCont } : {}),
        selfUserId: this.getSelfUserId(),
        isHumanQuestion: isHumanQ,
        ...(input.activeTurnTopicKey !== undefined
          ? { activeTurnTopicKey: input.activeTurnTopicKey }
          : {}),
        openWindowTopicKeysByAuthor: this.getOpenWindowTopicKeysByAuthor(key),
        nowMs,
      });
      if (topicRes.isHandledOpportunity || topicRes.suppressAsTailAck) {
        return {
          action: 'skip',
          reason: 'already_handled_opportunity',
          addressing,
          topicKey: topicRes.topicKey,
        };
      }
      return this.handleDynamicNonMention(input, addressing, key, nowMs, topicRes, isHumanQ);
    }

    return this.handleNonMention(input, addressing, key, nowMs);
  }

  private handleDirectMention(
    input: GateMessageInput,
    addressing: AddressingResult,
    key: string,
    nowMs: number,
  ): GateDecision {
    const { message } = input;
    if (input.mentionBudgetExhausted === true) {
      return { action: 'skip', reason: 'budget_exhausted', addressing, triggerMessage: message };
    }

    const existing = this.windows.get(key);
    const isMergedSameUser =
      existing !== undefined &&
      existing.hasDirectMention &&
      existing.mentionUserIds.has(message.sender.userId);

    if (isMergedSameUser) {
      existing.mentionCandidates.delete(message.sender.userId);
      existing.mentionCandidates.set(message.sender.userId, { message, addressing });
      existing.entriesByMessageId.set(message.messageId, { message, addressing });
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      existing.latestMentionMessage = message;
      existing.latestMentionAddressing = addressing;
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }

      const remainingDelay = Math.max(0, existing.debounceUntilMs - nowMs);
      if (remainingDelay === 0) {
        return this.flushWindow(message.groupId, {
          platform: message.platform,
          ...(input.groupSendable !== undefined ? { groupSendable: input.groupSendable } : {}),
          ...(input.budgetExhausted !== undefined
            ? { budgetExhausted: input.budgetExhausted }
            : {}),
          ...(input.mentionBudgetExhausted !== undefined
            ? { mentionBudgetExhausted: input.mentionBudgetExhausted }
            : {}),
          ...(input.activityOverride !== undefined
            ? { activityOverride: input.activityOverride }
            : {}),
        });
      }

      return {
        action: 'debounce',
        reason: 'debounce_merged_mention',
        delayMs: remainingDelay,
        flushAtMs: existing.debounceUntilMs,
        addressing,
      };
    }

    const isBot = this.isBotSenderMessage(message);
    if (isBot && !this.checkBotReplyRateLimit(message.platform, message.groupId, nowMs)) {
      return {
        action: 'skip',
        reason: 'bot_reply_rate_limit',
        addressing,
        triggerMessage: message,
      };
    }

    const quotaTracker = isBot ? this.botMentionQuotaTracker : this.mentionQuotaTracker;
    const quotaCheck = quotaTracker.checkQuota(
      {
        platform: message.platform,
        groupId: message.groupId,
        userId: message.sender.userId,
      },
      nowMs,
    );
    if (!quotaCheck.allowed) {
      return {
        action: 'skip',
        reason: 'mention_quota_exceeded',
        ...(quotaCheck.exceededScope !== undefined ? { quotaScope: quotaCheck.exceededScope } : {}),
        addressing,
        triggerMessage: message,
      };
    }

    const mentionDeadline = nowMs + this.behavior.mentionDebounceMs;
    if (existing !== undefined) {
      existing.debounceUntilMs = Math.min(existing.debounceUntilMs, mentionDeadline);
      existing.hardDeadlineMs = Math.min(existing.hardDeadlineMs, mentionDeadline);
      existing.hasDirectMention = true;
      existing.hasWeakSignal ||= addressing.hasWeakSignal;
      existing.mentionUserIds.add(message.sender.userId);
      existing.mentionCandidates.delete(message.sender.userId);
      existing.mentionCandidates.set(message.sender.userId, { message, addressing });
      existing.entriesByMessageId.set(message.messageId, { message, addressing });
      existing.latestMentionMessage = message;
      existing.latestMentionAddressing = addressing;
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }

      const delayMs = Math.max(0, existing.debounceUntilMs - nowMs);
      if (delayMs === 0) {
        return this.flushWindow(message.groupId, {
          platform: message.platform,
          ...(input.groupSendable !== undefined ? { groupSendable: input.groupSendable } : {}),
          ...(input.budgetExhausted !== undefined
            ? { budgetExhausted: input.budgetExhausted }
            : {}),
          ...(input.mentionBudgetExhausted !== undefined
            ? { mentionBudgetExhausted: input.mentionBudgetExhausted }
            : {}),
          ...(input.activityOverride !== undefined
            ? { activityOverride: input.activityOverride }
            : {}),
        });
      }

      return {
        action: 'debounce',
        reason: 'debounce_mention',
        delayMs,
        flushAtMs: existing.debounceUntilMs,
        addressing,
      };
    }

    if (this.behavior.mentionDebounceMs === 0) {
      if (input.signal?.aborted || input.canProceed?.() === false) {
        return { action: 'skip', reason: 'not_admitted', addressing };
      }
      const consumed = quotaTracker.tryConsume(
        {
          platform: message.platform,
          groupId: message.groupId,
          userId: message.sender.userId,
        },
        nowMs,
      );
      if (!consumed.consumed) {
        return {
          action: 'skip',
          reason: 'mention_quota_exceeded',
          ...(consumed.exceededScope !== undefined ? { quotaScope: consumed.exceededScope } : {}),
          addressing,
          triggerMessage: message,
        };
      }
      if (isBot) {
        this.recordBotReplyToBot(message.platform, message.groupId, nowMs);
      }
      if (this.continuationTracker.isEnabled()) {
        this.continuationTracker.resolveThreadsOnDirectReply({
          platform: message.platform,
          groupId: message.groupId,
          message,
          isNonAnswer: isPureNonAnswerMessage(message),
          nowMs,
        });
      }
      return {
        action: 'respond_now',
        reason: 'direct_mention',
        quotaConsumed: true,
        addressing,
        triggerMessage: message,
      };
    }

    const window: PendingWindow = {
      key,
      platform: message.platform,
      groupId: message.groupId,
      openedAtMs: nowMs,
      debounceUntilMs: mentionDeadline,
      hardDeadlineMs: mentionDeadline,
      hasDirectMention: true,
      hasWeakSignal: addressing.hasWeakSignal,
      hasStrongContinuation: false,
      hasUnansweredQuestion: false,
      hasAnsweredQuestion: false,
      mentionUserIds: new Set([message.sender.userId]),
      mentionCandidates: new Map([[message.sender.userId, { message, addressing }]]),
      entriesByMessageId: new Map([[message.messageId, { message, addressing }]]),
      latestMentionMessage: message,
      latestMentionAddressing: addressing,
      latestMessage: message,
      latestAddressing: addressing,
      budgetExhaustedDuringWindow: input.budgetExhausted === true,
      ...(input.activityOverride !== undefined ? { activityOverride: input.activityOverride } : {}),
    };
    this.windows.set(key, window);

    return {
      action: 'debounce',
      reason: 'debounce_mention',
      delayMs: this.behavior.mentionDebounceMs,
      flushAtMs: mentionDeadline,
      addressing,
    };
  }

  private handleNonMention(
    input: GateMessageInput,
    addressing: AddressingResult,
    key: string,
    nowMs: number,
  ): GateDecision {
    const { message } = input;
    const existing = this.windows.get(key);
    const tier = resolveActivityTier(this.behavior, input.activityOverride);

    if (input.budgetExhausted === true) {
      if (existing !== undefined && !existing.hasDirectMention) {
        existing.budgetExhaustedDuringWindow = true;
      }
      return { action: 'skip', reason: 'budget_exhausted', addressing };
    }

    if (!tier.allowNonMention) {
      return { action: 'skip', reason: 'non_mention_disabled', probability: 0, addressing };
    }

    const continuation = this.continuationTracker.isEnabled()
      ? this.continuationTracker.evaluateMessage({
          message,
          addressing,
          selfUserId: this.getSelfUserId(),
          botAliases: this.resolveAliases(input.extraAliases),
          isBotSender: this.isBotSenderMessage(message),
          isNonAnswer: isPureNonAnswerMessage(message),
          nowMs,
          recordCandidate: true,
        })
      : undefined;

    if (existing !== undefined) {
      existing.entriesByMessageId.set(message.messageId, {
        message,
        addressing,
        ...(continuation !== undefined ? { continuation } : {}),
      });
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      existing.hasWeakSignal ||= addressing.hasWeakSignal;
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }
      this.recomputeWindowQuestionState(existing);
      this.recomputeWindowContinuationState(existing, nowMs, false);

      if (existing.hasDirectMention) {
        return {
          action: 'debounce',
          reason: 'debounce_window_active',
          delayMs: Math.max(0, existing.debounceUntilMs - nowMs),
          flushAtMs: existing.debounceUntilMs,
          addressing,
          ...(continuation !== undefined ? { continuation } : {}),
        };
      }

      const candidateDeadline = nowMs + tier.debounceMs;
      existing.debounceUntilMs = Math.min(
        existing.hardDeadlineMs,
        Math.max(existing.debounceUntilMs, candidateDeadline),
      );

      const remainingDelay = Math.max(0, existing.debounceUntilMs - nowMs);
      if (remainingDelay === 0) {
        return this.flushWindow(message.groupId, {
          platform: message.platform,
          ...(input.groupSendable !== undefined ? { groupSendable: input.groupSendable } : {}),
          ...(input.budgetExhausted !== undefined
            ? { budgetExhausted: input.budgetExhausted }
            : {}),
          ...(input.activityOverride !== undefined
            ? { activityOverride: input.activityOverride }
            : {}),
        });
      }

      return {
        action: 'debounce',
        reason: 'debounce_non_mention',
        delayMs: remainingDelay,
        flushAtMs: existing.debounceUntilMs,
        addressing,
        ...(continuation !== undefined ? { continuation } : {}),
      };
    }

    const effectiveActivity = input.activityOverride ?? this.behavior.activity;
    const isUnansweredQuestion = this.isEligibleUnansweredQuestion(message, addressing);

    if (tier.debounceMs === 0) {
      if (continuation?.status === 'strong' && continuation.threadId !== undefined) {
        this.continuationTracker.resolveThread(
          message.platform,
          message.groupId,
          continuation.threadId,
          nowMs,
        );
        return {
          action: 'respond_now',
          reason: 'strong_continuation',
          continuation,
          ...(addressing.hasWeakSignal ? { hasWeakSignal: true } : {}),
          ...(isUnansweredQuestion ? { hasUnansweredQuestion: true } : {}),
          addressing,
          triggerMessage: message,
        };
      }
      if (this.behavior.semanticJudgment.enabled) {
        const semanticDecision = this.tryBuildSemanticJudgeDecision({
          platform: message.platform,
          groupId: message.groupId,
          entries: [
            {
              message,
              addressing,
              ...(continuation !== undefined ? { continuation } : {}),
            },
          ],
          hasWeakSignal: addressing.hasWeakSignal,
          hasUnansweredQuestion: isUnansweredQuestion,
          hasAnsweredQuestion: false,
          nowMs,
        });
        if (semanticDecision !== null) {
          return semanticDecision;
        }
      }
      return this.sampleNonMentionResponse({
        platform: message.platform,
        groupId: message.groupId,
        effectiveActivity,
        tier,
        hasWeakSignal: addressing.hasWeakSignal,
        hasUnansweredQuestion: isUnansweredQuestion,
        hasAnsweredQuestion: false,
        nowMs,
        addressing,
        triggerMessage: message,
        ...(continuation !== undefined ? { continuation } : {}),
      });
    }

    const debounceUntilMs = nowMs + tier.debounceMs;
    const hardDeadlineMs = nowMs + tier.maxCoalesceMs;

    this.windows.set(key, {
      key,
      platform: message.platform,
      groupId: message.groupId,
      openedAtMs: nowMs,
      debounceUntilMs,
      hardDeadlineMs,
      hasDirectMention: false,
      hasWeakSignal: addressing.hasWeakSignal,
      hasStrongContinuation: continuation?.status === 'strong',
      hasUnansweredQuestion: isUnansweredQuestion,
      hasAnsweredQuestion: false,
      mentionUserIds: new Set(),
      mentionCandidates: new Map(),
      entriesByMessageId: new Map([
        [
          message.messageId,
          {
            message,
            addressing,
            ...(continuation !== undefined ? { continuation } : {}),
          },
        ],
      ]),
      ...(continuation?.status === 'strong'
        ? {
            latestContinuationMessage: message,
            latestContinuationAddressing: addressing,
          }
        : {}),
      ...(continuation !== undefined ? { latestContinuationEvaluation: continuation } : {}),
      latestMessage: message,
      latestAddressing: addressing,
      budgetExhaustedDuringWindow: false,
      ...(input.activityOverride !== undefined ? { activityOverride: input.activityOverride } : {}),
    });

    return {
      action: 'debounce',
      reason: 'debounce_non_mention',
      delayMs: tier.debounceMs,
      flushAtMs: debounceUntilMs,
      addressing,
      ...(continuation !== undefined ? { continuation } : {}),
    };
  }

  private sampleNonMentionResponse(params: {
    platform: Platform;
    groupId: string;
    effectiveActivity: BehaviorActivity;
    tier: ActivityTierConfig;
    hasWeakSignal: boolean;
    hasUnansweredQuestion: boolean;
    hasAnsweredQuestion: boolean;
    nowMs: number;
    addressing: AddressingResult;
    triggerMessage: ChatMessage;
    continuation?: ContinuationEvaluation;
  }): GateDecision {
    const key = this.scopedKey(params.platform, params.groupId);
    const rate = this.activityTracker.getGroupActivityRate(
      key,
      DEFAULT_RATE_WINDOW_MS,
      params.nowMs,
    );
    const msSinceLastBotReply = this.getMsSinceLastBotReply(
      params.platform,
      params.groupId,
      params.nowMs,
    );

    const participationConfig = this.behavior.personaParticipation;
    let participation: OptionalParticipationAdjustment | undefined;
    if (participationConfig.enabled) {
      const windowMs = participationConfig.speechShareWindowMs;
      const unscopedKey = this.unscopedKey(params.groupId);
      const botRecentMessages =
        this.activityTracker.getBotMessageCountInWindow(key, windowMs, params.nowMs) +
        this.activityTracker.getBotMessageCountInWindow(unscopedKey, windowMs, params.nowMs);
      const humanRecentMessages =
        this.activityTracker.getRecentMessageCount(key, windowMs, params.nowMs) +
        this.activityTracker.getRecentMessageCount(unscopedKey, windowMs, params.nowMs);
      participation = computeOptionalParticipationAdjustment({
        messageText: extractPlainText(params.triggerMessage.segments),
        interests: this.resolvePersonaInterests(),
        botRecentMessages,
        humanRecentMessages,
        config: participationConfig,
      });
    }

    const semanticMessageKey = this.semanticInterestMessageKey(params.triggerMessage);
    const semanticLabels = this.semanticInterestLabelsByMessageKey.get(semanticMessageKey);
    if (semanticLabels !== undefined) {
      this.semanticInterestLabelsByMessageKey.delete(semanticMessageKey);
    }
    if (participation !== undefined && semanticLabels !== undefined && semanticLabels.length > 0) {
      const seen = new Set(participation.matchedInterests);
      const merged = [...participation.matchedInterests];
      for (const label of semanticLabels) {
        if (!seen.has(label)) {
          seen.add(label);
          merged.push(label);
        }
      }
      if (merged.length > participation.matchedInterests.length) {
        participation = {
          ...participation,
          matchedInterests: merged,
          interestMultiplier: computeInterestMultiplier(merged.length, participationConfig),
        };
      }
    }

    const { probability } = computeNonMentionProbability({
      tier: params.tier,
      hasWeakSignal: params.hasWeakSignal,
      weakAliasBoost: this.behavior.weakAliasBoost,
      hasUnansweredQuestion: params.hasUnansweredQuestion,
      unansweredQuestionBoost: this.behavior.unansweredQuestionBoost,
      allowQuestionBoost: params.effectiveActivity !== 'quiet',
      recentMessagesPerMinute: rate,
      msSinceLastBotReply,
      cooldownMs: this.behavior.cooldownMs,
      cooldownProbabilityFactor: this.behavior.cooldownProbabilityFactor,
      ...(participation !== undefined
        ? {
            interestMultiplier: participation.interestMultiplier,
            speechShareFactor: participation.speechShareFactor,
          }
        : {}),
      ...(this.behavior.moodAndEnergy.enabled
        ? {
            moodParticipationMultiplier: this.moodTracker.evaluateMoodAdjustment(
              params.platform,
              params.groupId,
              params.nowMs,
            ).participationMultiplier,
          }
        : {}),
    });

    let hit: boolean;
    let optionalParticipationRoll: number | undefined;
    if (participationConfig.enabled) {
      if (probability <= 0) {
        hit = false;
      } else {
        const rawRoll = this.random();
        const clampedRoll = Number.isFinite(rawRoll)
          ? Math.min(Math.max(rawRoll, 0), 1 - Number.EPSILON)
          : 0;
        hit = probability >= 1 || clampedRoll < probability;
        if (hit) {
          optionalParticipationRoll = normalizeConditionalRoll(clampedRoll, probability);
        }
      }
    } else {
      hit = sampleProbability(probability, this.random);
    }
    return {
      action: hit ? 'respond_now' : 'skip',
      reason: hit ? 'probability_hit' : 'probability_miss',
      probability,
      ...(participation !== undefined ? { participation } : {}),
      ...(optionalParticipationRoll !== undefined ? { optionalParticipationRoll } : {}),
      ...(params.hasWeakSignal ? { hasWeakSignal: true } : {}),
      ...(params.hasUnansweredQuestion ? { hasUnansweredQuestion: true } : {}),
      ...(params.hasAnsweredQuestion ? { hasAnsweredQuestion: true } : {}),
      addressing: params.addressing,
      triggerMessage: params.triggerMessage,
      ...(params.continuation !== undefined ? { continuation: params.continuation } : {}),
    };
  }

  private tryBuildSemanticJudgeDecision(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly entries: readonly PendingMentionCandidate[];
    readonly hasWeakSignal: boolean;
    readonly hasUnansweredQuestion: boolean;
    readonly hasAnsweredQuestion: boolean;
    readonly nowMs: number;
  }): GateDecision | null {
    if (params.entries.length === 0) {
      return null;
    }
    const selfUserId = this.getSelfUserId();
    const msSinceLastBotReply = this.getMsSinceLastBotReply(
      params.platform,
      params.groupId,
      params.nowMs,
    );
    const recentQuestion = this.getRecentBotQuestionContext(
      params.platform,
      params.groupId,
      params.nowMs,
    );
    const openThreads = this.getOpenContinuationThreads(params.platform, params.groupId);
    const need = detectSemanticJudgmentNeed({
      entries: params.entries,
      selfUserId,
      msSinceLastBotReply,
      recentBotWindowMs: this.behavior.semanticJudgment.recentBotWindowMs,
      recentBotQuestionTargetUserIds: recentQuestion.targetUserIds,
      hasRecentBotQuestion: recentQuestion.hasRecentBotQuestion,
      openThreads,
    });
    if (!need.eligible || need.primaryEntry === undefined) {
      return null;
    }

    const entryById = new Map<string, PendingMentionCandidate>();
    const addressingByMessageId = new Map<string, AddressingResult>();
    for (const entry of params.entries) {
      entryById.set(entry.message.messageId, entry);
      addressingByMessageId.set(entry.message.messageId, entry.addressing);
    }

    const expandedCandidateIds = [...need.candidateMessageIds];
    if (this.behavior.dynamicTiming.enabled) {
      const candidateSenders = new Set<string>();
      for (const msgId of need.candidateMessageIds) {
        const entry = entryById.get(msgId);
        if (entry !== undefined) {
          candidateSenders.add(entry.message.sender.userId);
        }
      }
      for (const entry of params.entries) {
        const msg = entry.message;
        if (
          !expandedCandidateIds.includes(msg.messageId) &&
          candidateSenders.has(msg.sender.userId) &&
          !isPureNonAnswerMessage(msg) &&
          !hasAtAllDirection(msg) &&
          !isDirectedAtOtherMember(msg, entry.addressing, selfUserId)
        ) {
          expandedCandidateIds.push(msg.messageId);
        }
      }
    }

    const loopAllowedCandidateIds = expandedCandidateIds.filter((msgId) => {
      const entry = entryById.get(msgId);
      return (
        entry !== undefined &&
        this.checkSpeakerReplyLoopBreaker(
          params.platform,
          params.groupId,
          entry.message.sender.userId,
          params.nowMs,
        )
      );
    });

    if (loopAllowedCandidateIds.length === 0) {
      return {
        action: 'skip',
        reason: 'speaker_reply_loop_limit',
        addressing: need.primaryEntry.addressing,
        triggerMessage: need.primaryEntry.message,
        ...(need.primaryContinuation !== undefined
          ? { continuation: need.primaryContinuation }
          : {}),
      };
    }

    let primaryId = loopAllowedCandidateIds.includes(need.primaryEntry.message.messageId)
      ? need.primaryEntry.message.messageId
      : loopAllowedCandidateIds[loopAllowedCandidateIds.length - 1]!;
    if (this.behavior.dynamicTiming.enabled) {
      const primarySender = need.primaryEntry.message.sender.userId;
      for (let i = loopAllowedCandidateIds.length - 1; i >= 0; i -= 1) {
        const cid = loopAllowedCandidateIds[i]!;
        const candEntry = entryById.get(cid);
        if (candEntry !== undefined && candEntry.message.sender.userId === primarySender) {
          primaryId = cid;
          break;
        }
      }
    }
    const primary = entryById.get(primaryId) ?? need.primaryEntry;

    return {
      action: 'judge',
      reason: 'semantic_judgment_needed',
      addressing: primary.addressing,
      triggerMessage: primary.message,
      windowMessages: params.entries.map((entry) => entry.message),
      candidateMessageIds: loopAllowedCandidateIds,
      addressingByMessageId,
      ...(primary.continuation !== undefined
        ? { continuation: primary.continuation }
        : need.primaryContinuation !== undefined
          ? { continuation: need.primaryContinuation }
          : {}),
      ...(need.relevantThreads.length > 0 ? { semanticThreads: need.relevantThreads } : {}),
      ...(params.hasWeakSignal ? { hasWeakSignal: true } : {}),
      ...(params.hasUnansweredQuestion ? { hasUnansweredQuestion: true } : {}),
      ...(params.hasAnsweredQuestion ? { hasAnsweredQuestion: true } : {}),
    };
  }

  private scopedKey(platform: Platform, groupId: string): string {
    return `${platform}:${groupId}`;
  }

  private unscopedKey(groupId: string): string {
    return `${UNSCOPED_GROUP_PREFIX}${groupId}`;
  }

  private registerGroupPlatform(groupId: string, platform: Platform): void {
    let set = this.platformsByGroupId.get(groupId);
    if (set === undefined) {
      set = new Set();
      this.platformsByGroupId.set(groupId, set);
    }
    set.add(platform);
    this.lastPlatformByGroupId.set(groupId, platform);
  }

  private resolveWindowKey(groupId: string, platform?: Platform): string | undefined {
    if (platform !== undefined) {
      return this.scopedKey(platform, groupId);
    }
    const lastPlatform = this.lastPlatformByGroupId.get(groupId);
    if (lastPlatform !== undefined) {
      const candidate = this.scopedKey(lastPlatform, groupId);
      if (this.windows.has(candidate)) {
        return candidate;
      }
    }
    for (const [key, win] of this.windows.entries()) {
      if (win.groupId === groupId) {
        return key;
      }
    }
    for (const [key, groupTopics] of this.topicWindowsByGroup.entries()) {
      for (const win of groupTopics.values()) {
        if (win.groupId === groupId) {
          return key;
        }
      }
    }
    return undefined;
  }

  private resolveDynamicGroupKey(groupId: string, platform?: Platform): string | undefined {
    if (platform !== undefined) {
      return this.scopedKey(platform, groupId);
    }
    const lastPlatform = this.lastPlatformByGroupId.get(groupId);
    if (lastPlatform !== undefined) {
      const candidate = this.scopedKey(lastPlatform, groupId);
      const map = this.topicWindowsByGroup.get(candidate);
      if (map !== undefined && map.size > 0) {
        return candidate;
      }
    }
    for (const [key, groupTopics] of this.topicWindowsByGroup.entries()) {
      for (const win of groupTopics.values()) {
        if (win.groupId === groupId) {
          return key;
        }
      }
    }
    return undefined;
  }

  private getOrCreateDynamicGroupTopics(groupKey: string): Map<string, PendingWindow> {
    let groupTopics = this.topicWindowsByGroup.get(groupKey);
    if (groupTopics === undefined) {
      groupTopics = new Map();
      this.topicWindowsByGroup.set(groupKey, groupTopics);
    }
    return groupTopics;
  }

  private setDynamicTopicWindow(
    groupTopics: Map<string, PendingWindow>,
    topicKey: string,
    window: PendingWindow,
  ): void {
    groupTopics.delete(topicKey);
    groupTopics.set(topicKey, window);
    const maxTopics = this.behavior.dynamicTiming.maxTrackedTopicsPerGroup;
    while (groupTopics.size > maxTopics) {
      let evictKey: string | undefined;
      for (const [k, win] of groupTopics.entries()) {
        if (k !== topicKey && !win.hasDirectMention && win.scenario === 'ambient') {
          evictKey = k;
          break;
        }
      }
      if (evictKey === undefined) {
        for (const [k, win] of groupTopics.entries()) {
          if (k !== topicKey && !win.hasDirectMention) {
            evictKey = k;
            break;
          }
        }
      }
      if (evictKey === undefined) {
        for (const k of groupTopics.keys()) {
          if (k !== topicKey) {
            evictKey = k;
            break;
          }
        }
      }
      if (evictKey === undefined) {
        break;
      }
      groupTopics.delete(evictKey);
    }
  }

  private getOpenWindowTopicKeysByAuthor(groupKey: string): Map<string, string> {
    const map = new Map<string, string>();
    const groupTopics = this.topicWindowsByGroup.get(groupKey);
    if (groupTopics === undefined) {
      return map;
    }
    for (const [topicKey, win] of groupTopics.entries()) {
      const firstEntry = win.entriesByMessageId.values().next().value;
      if (firstEntry !== undefined) {
        map.set(firstEntry.message.sender.userId, topicKey);
      }
    }
    return map;
  }

  private countSameAuthorEntries(window: PendingWindow, userId: string): number {
    let count = 0;
    for (const entry of window.entriesByMessageId.values()) {
      if (entry.message.recalled !== true && entry.message.sender.userId === userId) {
        count += 1;
      }
    }
    return count;
  }

  private handleDynamicDirectMention(
    input: GateMessageInput,
    addressing: AddressingResult,
    groupKey: string,
    nowMs: number,
    topicRes: TopicResolution,
  ): GateDecision {
    const { message } = input;
    if (input.mentionBudgetExhausted === true) {
      return {
        action: 'skip',
        reason: 'budget_exhausted',
        addressing,
        triggerMessage: message,
        topicKey: topicRes.topicKey,
        scenario: 'direct_mention',
      };
    }

    const groupTopics = this.topicWindowsByGroup.get(groupKey);
    const existing = groupTopics?.get(topicRes.topicKey);
    const isMergedSameUser =
      existing !== undefined &&
      existing.hasDirectMention &&
      existing.mentionUserIds.has(message.sender.userId);

    if (isMergedSameUser && existing !== undefined) {
      existing.mentionCandidates.delete(message.sender.userId);
      existing.mentionCandidates.set(message.sender.userId, { message, addressing });
      existing.entriesByMessageId.set(message.messageId, { message, addressing });
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      existing.latestMentionMessage = message;
      existing.latestMentionAddressing = addressing;
      existing.scenario = 'direct_mention';
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }

      const remainingDelay = Math.max(0, existing.debounceUntilMs - nowMs);
      if (remainingDelay === 0) {
        return this.flushWindow(message.groupId, {
          platform: message.platform,
          topicKey: topicRes.topicKey,
          ...(input.groupSendable !== undefined ? { groupSendable: input.groupSendable } : {}),
          ...(input.budgetExhausted !== undefined
            ? { budgetExhausted: input.budgetExhausted }
            : {}),
          ...(input.mentionBudgetExhausted !== undefined
            ? { mentionBudgetExhausted: input.mentionBudgetExhausted }
            : {}),
          ...(input.activityOverride !== undefined
            ? { activityOverride: input.activityOverride }
            : {}),
        });
      }

      return {
        action: 'debounce',
        reason: 'debounce_merged_mention',
        delayMs: remainingDelay,
        flushAtMs: existing.debounceUntilMs,
        addressing,
        topicKey: topicRes.topicKey,
        scenario: 'direct_mention',
      };
    }

    const isBot = this.isBotSenderMessage(message);
    if (isBot && !this.checkBotReplyRateLimit(message.platform, message.groupId, nowMs)) {
      return {
        action: 'skip',
        reason: 'bot_reply_rate_limit',
        addressing,
        triggerMessage: message,
        topicKey: topicRes.topicKey,
        scenario: 'direct_mention',
      };
    }

    const quotaTracker = isBot ? this.botMentionQuotaTracker : this.mentionQuotaTracker;
    const quotaCheck = quotaTracker.checkQuota(
      {
        platform: message.platform,
        groupId: message.groupId,
        userId: message.sender.userId,
      },
      nowMs,
    );
    if (!quotaCheck.allowed) {
      return {
        action: 'skip',
        reason: 'mention_quota_exceeded',
        ...(quotaCheck.exceededScope !== undefined ? { quotaScope: quotaCheck.exceededScope } : {}),
        addressing,
        triggerMessage: message,
        topicKey: topicRes.topicKey,
        scenario: 'direct_mention',
      };
    }

    const mentionWaitMs = Math.min(
      2_000,
      computeDynamicScenarioWaitMs('direct_mention', this.behavior.dynamicTiming),
    );
    const mentionDeadline = nowMs + mentionWaitMs;

    if (existing !== undefined) {
      existing.hardDeadlineMs = Math.min(
        existing.hardDeadlineMs,
        Math.max(existing.openedAtMs + mentionWaitMs, mentionDeadline),
      );
      existing.debounceUntilMs = Math.min(existing.hardDeadlineMs, mentionDeadline);
      existing.hasDirectMention = true;
      existing.hasWeakSignal ||= addressing.hasWeakSignal;
      existing.scenario = 'direct_mention';
      existing.mentionUserIds.add(message.sender.userId);
      existing.mentionCandidates.delete(message.sender.userId);
      existing.mentionCandidates.set(message.sender.userId, { message, addressing });
      existing.entriesByMessageId.set(message.messageId, { message, addressing });
      existing.latestMentionMessage = message;
      existing.latestMentionAddressing = addressing;
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }

      const delayMs = Math.max(0, existing.debounceUntilMs - nowMs);
      if (delayMs === 0) {
        return this.flushWindow(message.groupId, {
          platform: message.platform,
          topicKey: topicRes.topicKey,
          ...(input.groupSendable !== undefined ? { groupSendable: input.groupSendable } : {}),
          ...(input.budgetExhausted !== undefined
            ? { budgetExhausted: input.budgetExhausted }
            : {}),
          ...(input.mentionBudgetExhausted !== undefined
            ? { mentionBudgetExhausted: input.mentionBudgetExhausted }
            : {}),
          ...(input.activityOverride !== undefined
            ? { activityOverride: input.activityOverride }
            : {}),
        });
      }

      return {
        action: 'debounce',
        reason: 'debounce_mention',
        delayMs,
        flushAtMs: existing.debounceUntilMs,
        addressing,
        topicKey: topicRes.topicKey,
        scenario: 'direct_mention',
      };
    }

    if (mentionWaitMs === 0) {
      if (input.signal?.aborted || input.canProceed?.() === false) {
        return { action: 'skip', reason: 'not_admitted', addressing, topicKey: topicRes.topicKey };
      }
      const consumed = quotaTracker.tryConsume(
        {
          platform: message.platform,
          groupId: message.groupId,
          userId: message.sender.userId,
        },
        nowMs,
      );
      if (!consumed.consumed) {
        return {
          action: 'skip',
          reason: 'mention_quota_exceeded',
          ...(consumed.exceededScope !== undefined ? { quotaScope: consumed.exceededScope } : {}),
          addressing,
          triggerMessage: message,
          topicKey: topicRes.topicKey,
          scenario: 'direct_mention',
        };
      }
      if (isBot) {
        this.recordBotReplyToBot(message.platform, message.groupId, nowMs);
      }
      if (this.continuationTracker.isEnabled()) {
        this.continuationTracker.resolveThreadsOnDirectReply({
          platform: message.platform,
          groupId: message.groupId,
          message,
          isNonAnswer: isPureNonAnswerMessage(message),
          nowMs,
        });
      }
      return {
        action: 'respond_now',
        reason: 'direct_mention',
        quotaConsumed: true,
        addressing,
        triggerMessage: message,
        topicKey: topicRes.topicKey,
        scenario: 'direct_mention',
      };
    }

    const firstCandidateAtMs = topicRes.firstCandidateAtMs;
    const hardDeadlineMs = Math.min(
      mentionDeadline,
      firstCandidateAtMs + this.behavior.dynamicTiming.maxTopicCoalesceMs,
    );
    const debounceUntilMs = Math.min(hardDeadlineMs, mentionDeadline);
    const createdTopics = this.getOrCreateDynamicGroupTopics(groupKey);
    const window: PendingWindow = {
      key: groupKey,
      platform: message.platform,
      groupId: message.groupId,
      openedAtMs: firstCandidateAtMs,
      debounceUntilMs,
      hardDeadlineMs,
      hasDirectMention: true,
      hasWeakSignal: addressing.hasWeakSignal,
      hasStrongContinuation: false,
      hasUnansweredQuestion: false,
      hasAnsweredQuestion: false,
      mentionUserIds: new Set([message.sender.userId]),
      mentionCandidates: new Map([[message.sender.userId, { message, addressing }]]),
      entriesByMessageId: new Map([[message.messageId, { message, addressing }]]),
      latestMentionMessage: message,
      latestMentionAddressing: addressing,
      latestMessage: message,
      latestAddressing: addressing,
      budgetExhaustedDuringWindow: input.budgetExhausted === true,
      ...(input.activityOverride !== undefined ? { activityOverride: input.activityOverride } : {}),
      topicKey: topicRes.topicKey,
      scenario: 'direct_mention',
      firstCandidateAtMs,
    };
    this.setDynamicTopicWindow(createdTopics, topicRes.topicKey, window);

    return {
      action: 'debounce',
      reason: 'debounce_mention',
      delayMs: Math.max(0, debounceUntilMs - nowMs),
      flushAtMs: debounceUntilMs,
      addressing,
      topicKey: topicRes.topicKey,
      scenario: 'direct_mention',
    };
  }

  private handleDynamicNonMention(
    input: GateMessageInput,
    addressing: AddressingResult,
    groupKey: string,
    nowMs: number,
    topicRes: TopicResolution,
    isHumanQuestion: boolean,
  ): GateDecision {
    const { message } = input;
    const dt = this.behavior.dynamicTiming;
    const tier = resolveActivityTier(this.behavior, input.activityOverride);
    const groupTopics = this.topicWindowsByGroup.get(groupKey);
    const existing = groupTopics?.get(topicRes.topicKey);

    if (input.budgetExhausted === true) {
      if (existing !== undefined && !existing.hasDirectMention) {
        existing.budgetExhaustedDuringWindow = true;
      }
      return {
        action: 'skip',
        reason: 'budget_exhausted',
        addressing,
        topicKey: topicRes.topicKey,
      };
    }

    if (!tier.allowNonMention) {
      return {
        action: 'skip',
        reason: 'non_mention_disabled',
        probability: 0,
        addressing,
        topicKey: topicRes.topicKey,
      };
    }

    const continuation = this.continuationTracker.isEnabled()
      ? this.continuationTracker.evaluateMessage({
          message,
          addressing,
          selfUserId: this.getSelfUserId(),
          botAliases: this.resolveAliases(input.extraAliases),
          isBotSender: this.isBotSenderMessage(message),
          isNonAnswer: isPureNonAnswerMessage(message),
          nowMs,
          recordCandidate: true,
        })
      : undefined;

    const recentBotCtx = this.behavior.semanticJudgment.enabled
      ? this.getRecentBotQuestionContext(message.platform, message.groupId, nowMs)
      : undefined;
    const isRecentBotTarget = recentBotCtx?.targetUserIds.has(message.sender.userId) ?? false;

    if (existing !== undefined) {
      existing.entriesByMessageId.set(message.messageId, {
        message,
        addressing,
        ...(continuation !== undefined ? { continuation } : {}),
      });
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      existing.hasWeakSignal ||= addressing.hasWeakSignal;
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }
      this.recomputeWindowQuestionState(existing);
      this.recomputeWindowContinuationState(existing, nowMs, false);

      if (existing.hasDirectMention) {
        return {
          action: 'debounce',
          reason: 'debounce_window_active',
          delayMs: Math.max(0, existing.debounceUntilMs - nowMs),
          flushAtMs: existing.debounceUntilMs,
          addressing,
          topicKey: topicRes.topicKey,
          scenario: 'direct_mention',
          ...(continuation !== undefined ? { continuation } : {}),
        };
      }

      const sameAuthorCount = this.countSameAuthorEntries(existing, message.sender.userId);
      const nextScenario = classifyTopicScenario({
        message,
        addressing,
        ...(continuation !== undefined ? { continuation } : {}),
        isRecentBotTarget,
        isHumanQuestion,
        sameAuthorMessageCountInTopic: sameAuthorCount,
      });
      const waitMs = computeDynamicScenarioWaitMs(nextScenario, dt);
      const prevScenario = existing.scenario ?? 'ambient';
      const prevPriority = TOPIC_SCENARIO_PRIORITY[prevScenario];
      const nextPriority = TOPIC_SCENARIO_PRIORITY[nextScenario];
      const candidateDeadline = nowMs + waitMs;

      if (nextPriority > prevPriority) {
        existing.scenario = nextScenario;
        existing.debounceUntilMs = Math.min(existing.hardDeadlineMs, candidateDeadline);
      } else {
        if (prevScenario === 'ambient' && nextScenario === 'fragment') {
          existing.scenario = 'fragment';
        }
        existing.debounceUntilMs = Math.min(
          existing.hardDeadlineMs,
          Math.max(existing.debounceUntilMs, candidateDeadline),
        );
      }

      const remainingDelay = Math.max(0, existing.debounceUntilMs - nowMs);
      if (remainingDelay === 0) {
        return this.flushWindow(message.groupId, {
          platform: message.platform,
          topicKey: topicRes.topicKey,
          ...(input.groupSendable !== undefined ? { groupSendable: input.groupSendable } : {}),
          ...(input.budgetExhausted !== undefined
            ? { budgetExhausted: input.budgetExhausted }
            : {}),
          ...(input.activityOverride !== undefined
            ? { activityOverride: input.activityOverride }
            : {}),
        });
      }

      return {
        action: 'debounce',
        reason: 'debounce_non_mention',
        delayMs: remainingDelay,
        flushAtMs: existing.debounceUntilMs,
        addressing,
        topicKey: topicRes.topicKey,
        scenario: existing.scenario ?? nextScenario,
        ...(continuation !== undefined ? { continuation } : {}),
      };
    }

    const scenario = classifyTopicScenario({
      message,
      addressing,
      ...(continuation !== undefined ? { continuation } : {}),
      isRecentBotTarget,
      isHumanQuestion,
      sameAuthorMessageCountInTopic: 1,
    });
    const waitMs = computeDynamicScenarioWaitMs(scenario, dt);
    const firstCandidateAtMs = topicRes.firstCandidateAtMs;
    const hardDeadlineMs = firstCandidateAtMs + dt.maxTopicCoalesceMs;
    const debounceUntilMs = Math.min(hardDeadlineMs, nowMs + waitMs);
    const effectiveActivity = input.activityOverride ?? this.behavior.activity;

    if (debounceUntilMs <= nowMs) {
      if (continuation?.status === 'strong' && continuation.threadId !== undefined) {
        this.continuationTracker.resolveThread(
          message.platform,
          message.groupId,
          continuation.threadId,
          nowMs,
        );
        return {
          action: 'respond_now',
          reason: 'strong_continuation',
          continuation,
          ...(addressing.hasWeakSignal ? { hasWeakSignal: true } : {}),
          ...(isHumanQuestion ? { hasUnansweredQuestion: true } : {}),
          addressing,
          triggerMessage: message,
          topicKey: topicRes.topicKey,
          scenario,
        };
      }
      if (this.behavior.semanticJudgment.enabled) {
        const semanticDecision = this.tryBuildSemanticJudgeDecision({
          platform: message.platform,
          groupId: message.groupId,
          entries: [
            {
              message,
              addressing,
              ...(continuation !== undefined ? { continuation } : {}),
            },
          ],
          hasWeakSignal: addressing.hasWeakSignal,
          hasUnansweredQuestion: isHumanQuestion,
          hasAnsweredQuestion: false,
          nowMs,
        });
        if (semanticDecision !== null) {
          return {
            ...semanticDecision,
            topicKey: topicRes.topicKey,
            scenario,
          };
        }
      }
      return {
        ...this.sampleNonMentionResponse({
          platform: message.platform,
          groupId: message.groupId,
          effectiveActivity,
          tier,
          hasWeakSignal: addressing.hasWeakSignal,
          hasUnansweredQuestion: isHumanQuestion,
          hasAnsweredQuestion: false,
          nowMs,
          addressing,
          triggerMessage: message,
          ...(continuation !== undefined ? { continuation } : {}),
        }),
        topicKey: topicRes.topicKey,
        scenario,
      };
    }

    const createdTopics = this.getOrCreateDynamicGroupTopics(groupKey);
    const window: PendingWindow = {
      key: groupKey,
      platform: message.platform,
      groupId: message.groupId,
      openedAtMs: firstCandidateAtMs,
      debounceUntilMs,
      hardDeadlineMs,
      hasDirectMention: false,
      hasWeakSignal: addressing.hasWeakSignal,
      hasStrongContinuation: continuation?.status === 'strong',
      hasUnansweredQuestion: isHumanQuestion,
      hasAnsweredQuestion: false,
      mentionUserIds: new Set(),
      mentionCandidates: new Map(),
      entriesByMessageId: new Map([
        [
          message.messageId,
          {
            message,
            addressing,
            ...(continuation !== undefined ? { continuation } : {}),
          },
        ],
      ]),
      ...(continuation?.status === 'strong'
        ? {
            latestContinuationMessage: message,
            latestContinuationAddressing: addressing,
          }
        : {}),
      ...(continuation !== undefined ? { latestContinuationEvaluation: continuation } : {}),
      latestMessage: message,
      latestAddressing: addressing,
      budgetExhaustedDuringWindow: false,
      ...(input.activityOverride !== undefined ? { activityOverride: input.activityOverride } : {}),
      topicKey: topicRes.topicKey,
      scenario,
      firstCandidateAtMs,
    };
    this.setDynamicTopicWindow(createdTopics, topicRes.topicKey, window);

    return {
      action: 'debounce',
      reason: 'debounce_non_mention',
      delayMs: Math.max(0, debounceUntilMs - nowMs),
      flushAtMs: debounceUntilMs,
      addressing,
      topicKey: topicRes.topicKey,
      scenario,
      ...(continuation !== undefined ? { continuation } : {}),
    };
  }

  private async refreshDynamicPendingMessage(
    message: ChatMessage,
    extraAliases?: readonly string[],
    sessionGeneration?: number,
  ): Promise<PendingWindowUpdateResult> {
    const groupKey = this.scopedKey(message.platform, message.groupId);
    const groupTopics = this.topicWindowsByGroup.get(groupKey);
    if (groupTopics === undefined || groupTopics.size === 0) {
      return { affected: false, cleared: false, hasDirectMention: false };
    }
    let targetTopicKey: string | undefined;
    let targetWindow: PendingWindow | undefined;
    for (const [tKey, win] of groupTopics.entries()) {
      if (win.entriesByMessageId.has(message.messageId)) {
        targetTopicKey = tKey;
        targetWindow = win;
        break;
      }
    }
    if (targetWindow === undefined || targetTopicKey === undefined) {
      const nextSnap = this.getPendingWindow(message.groupId, message.platform);
      return {
        affected: false,
        cleared: false,
        hasDirectMention: nextSnap?.hasDirectMention ?? false,
      };
    }
    if (message.recalled === true) {
      return this.removePendingMessage(message.platform, message.groupId, message.messageId);
    }
    const addressingStore = this.resolveAddressingStore(
      sessionGeneration ?? message.sessionGeneration,
    );
    const addressing = await detectAddressing({
      message,
      selfUserId: this.getSelfUserId(),
      aliases: this.resolveAliases(extraAliases),
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(addressingStore !== undefined ? { store: addressingStore } : {}),
    });
    const currentGroupTopics = this.topicWindowsByGroup.get(groupKey);
    const currentWin = currentGroupTopics?.get(targetTopicKey);
    if (currentWin !== targetWindow || !currentWin.entriesByMessageId.has(message.messageId)) {
      const nextSnap = this.getPendingWindow(message.groupId, message.platform);
      return {
        affected: false,
        cleared: false,
        hasDirectMention: nextSnap?.hasDirectMention ?? false,
      };
    }
    const nowMs = this.clock.now();
    this.continuationTracker.recordMessageUpdated(message, nowMs);
    currentWin.entriesByMessageId.set(message.messageId, { message, addressing });
    return this.rebuildDynamicTopicWindow(groupKey, targetTopicKey, currentWin, nowMs);
  }

  private removeDynamicPendingMessage(
    platform: Platform,
    groupId: string,
    messageId: string,
    nowMs: number,
    continuationRemoved: boolean,
  ): PendingWindowUpdateResult {
    const groupKey = this.scopedKey(platform, groupId);
    const groupTopics = this.topicWindowsByGroup.get(groupKey);
    if (groupTopics === undefined || groupTopics.size === 0) {
      return { affected: false, cleared: false, hasDirectMention: false };
    }
    let affected = false;
    for (const [tKey, win] of [...groupTopics.entries()]) {
      if (win.entriesByMessageId.delete(messageId)) {
        affected = true;
        this.rebuildDynamicTopicWindow(groupKey, tKey, win, nowMs);
      } else if (continuationRemoved) {
        this.recomputeWindowContinuationState(win, nowMs, false);
      }
    }
    if (!affected) {
      const nextFlush = this.getNextPendingFlushAtMs(groupId, platform);
      const earliest = this.getPendingWindow(groupId, platform);
      return {
        affected: false,
        cleared: false,
        hasDirectMention: earliest?.hasDirectMention ?? false,
        ...(nextFlush !== null ? { flushAtMs: nextFlush } : {}),
      };
    }
    const remainingFlush = this.getNextPendingFlushAtMs(groupId, platform);
    const earliest = this.getPendingWindow(groupId, platform);
    if (remainingFlush === null) {
      return { affected: true, cleared: true, hasDirectMention: false };
    }
    return {
      affected: true,
      cleared: false,
      hasDirectMention: earliest?.hasDirectMention ?? false,
      flushAtMs: Math.max(nowMs, remainingFlush),
    };
  }

  private rebuildDynamicTopicWindow(
    groupKey: string,
    topicKey: string,
    window: PendingWindow,
    nowMs: number,
  ): PendingWindowUpdateResult {
    const groupTopics = this.topicWindowsByGroup.get(groupKey);
    const finishResult = (): PendingWindowUpdateResult => {
      const nextFlush = this.getNextPendingFlushAtMs(window.groupId, window.platform);
      const earliest = this.getPendingWindow(window.groupId, window.platform);
      if (nextFlush === null) {
        return { affected: true, cleared: true, hasDirectMention: false };
      }
      return {
        affected: true,
        cleared: false,
        hasDirectMention: earliest?.hasDirectMention ?? false,
        flushAtMs: Math.max(nowMs, nextFlush),
      };
    };

    if (window.entriesByMessageId.size === 0) {
      groupTopics?.delete(topicKey);
      if (groupTopics !== undefined && groupTopics.size === 0) {
        this.topicWindowsByGroup.delete(groupKey);
      }
      return finishResult();
    }

    window.mentionUserIds.clear();
    window.mentionCandidates.clear();
    window.hasDirectMention = false;
    window.hasWeakSignal = false;
    delete window.latestMentionMessage;
    delete window.latestMentionAddressing;

    let latestEntry: PendingMentionCandidate | undefined;
    for (const entry of window.entriesByMessageId.values()) {
      latestEntry = entry;
      window.hasWeakSignal ||= entry.addressing.hasWeakSignal;
      if (entry.addressing.isDirectMention) {
        window.hasDirectMention = true;
        window.mentionUserIds.add(entry.message.sender.userId);
        window.mentionCandidates.delete(entry.message.sender.userId);
        window.mentionCandidates.set(entry.message.sender.userId, entry);
        window.latestMentionMessage = entry.message;
        window.latestMentionAddressing = entry.addressing;
      }
    }

    if (latestEntry === undefined) {
      groupTopics?.delete(topicKey);
      if (groupTopics !== undefined && groupTopics.size === 0) {
        this.topicWindowsByGroup.delete(groupKey);
      }
      return finishResult();
    }

    window.latestMessage = latestEntry.message;
    window.latestAddressing = latestEntry.addressing;
    this.recomputeWindowQuestionState(window);
    this.recomputeWindowContinuationState(window, nowMs, false);

    const dt = this.behavior.dynamicTiming;
    const firstCandidateAtMs = window.firstCandidateAtMs ?? window.openedAtMs;
    if (window.hasDirectMention) {
      const waitMs = Math.min(2_000, computeDynamicScenarioWaitMs('direct_mention', dt));
      window.scenario = 'direct_mention';
      window.hardDeadlineMs = Math.min(
        window.hardDeadlineMs,
        firstCandidateAtMs + dt.maxTopicCoalesceMs,
      );
      window.debounceUntilMs = Math.min(window.hardDeadlineMs, window.openedAtMs + waitMs);
      return finishResult();
    }

    const tier = resolveActivityTier(this.behavior, window.activityOverride);
    if (!tier.allowNonMention) {
      groupTopics?.delete(topicKey);
      if (groupTopics !== undefined && groupTopics.size === 0) {
        this.topicWindowsByGroup.delete(groupKey);
      }
      return finishResult();
    }

    const isHumanQ = isHumanQuestionMessage(
      latestEntry.message,
      this.getSelfUserId(),
      this.knownBotSet,
    );
    const scenario =
      window.scenario === 'semantic_wait'
        ? 'semantic_wait'
        : classifyTopicScenario({
            message: latestEntry.message,
            addressing: latestEntry.addressing,
            ...(latestEntry.continuation !== undefined
              ? { continuation: latestEntry.continuation }
              : {}),
            isHumanQuestion: isHumanQ,
            sameAuthorMessageCountInTopic: this.countSameAuthorEntries(
              window,
              latestEntry.message.sender.userId,
            ),
          });
    window.scenario = scenario;
    window.hardDeadlineMs = firstCandidateAtMs + dt.maxTopicCoalesceMs;
    window.debounceUntilMs = Math.min(
      window.hardDeadlineMs,
      Math.max(
        window.debounceUntilMs,
        window.openedAtMs + computeDynamicScenarioWaitMs(scenario, dt),
      ),
    );
    return finishResult();
  }

  private getBotMessageCountInWindow(
    platform: Platform,
    groupId: string,
    windowMs: number,
    nowMs: number,
  ): number {
    const scoped = this.scopedKey(platform, groupId);
    const reservations = this.pendingBotSendReservations.get(scoped);
    let reservedCount = 0;
    if (reservations !== undefined) {
      const cutoffExclusive = nowMs - windowMs;
      for (const [id, ts] of reservations.entries()) {
        if (ts <= cutoffExclusive) {
          reservations.delete(id);
        } else if (ts <= nowMs) {
          reservedCount += 1;
        }
      }
      if (reservations.size === 0) {
        this.pendingBotSendReservations.delete(scoped);
      }
    }

    return (
      this.activityTracker.getBotMessageCountInWindow(scoped, windowMs, nowMs) +
      this.activityTracker.getBotMessageCountInWindow(this.unscopedKey(groupId), windowMs, nowMs) +
      reservedCount
    );
  }

  private getMsSinceLastBotReply(
    platform: Platform,
    groupId: string,
    nowMs: number,
  ): number | null {
    const scoped = this.activityTracker.getMsSinceLastBotReply(
      this.scopedKey(platform, groupId),
      nowMs,
    );
    const unscoped = this.activityTracker.getMsSinceLastBotReply(this.unscopedKey(groupId), nowMs);
    if (scoped === null) {
      return unscoped;
    }
    if (unscoped === null) {
      return scoped;
    }
    return Math.min(scoped, unscoped);
  }
}
