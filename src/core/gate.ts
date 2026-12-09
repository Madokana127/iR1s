import type {
  ActivityTierConfig,
  BehaviorActivity,
  BehaviorConfig,
  BehaviorMentionQuotaConfig,
} from '../config/index.js';
import type { Store } from '../store/index.js';
import {
  detectAddressing,
  detectAddressingSync,
  resolveReplyTargetMessageId,
  type AddressingResult,
} from './addressing.js';
import type { ChatMessage, Platform } from './events.js';

export interface GateClock {
  now(): number;
}

export type GateRandomSource = () => number;

export type GateAction = 'respond_now' | 'debounce' | 'skip';

export type GateDecisionReason =
  | 'direct_mention'
  | 'probability_hit'
  | 'probability_miss'
  | 'debounce_non_mention'
  | 'debounce_mention'
  | 'debounce_merged_mention'
  | 'debounce_window_active'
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
  readonly quotaConsumed?: boolean;
  readonly quotaScope?: 'user' | 'group' | 'global';
  readonly triggerMessage?: ChatMessage;
}

export interface PendingWindowSnapshot {
  readonly platform: Platform;
  readonly groupId: string;
  readonly openedAtMs: number;
  readonly debounceUntilMs: number;
  readonly hardDeadlineMs: number;
  readonly hasDirectMention: boolean;
  readonly hasWeakSignal: boolean;
  readonly mentionUserIds: readonly string[];
  readonly latestMessage: ChatMessage;
  readonly triggerMessage: ChatMessage;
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
  recentMessagesPerMinute: number;
  msSinceLastBotReply: number | null;
  cooldownMs: number;
  cooldownProbabilityFactor: number;
}

export interface ComputedProbability {
  readonly probability: number;
  readonly inCooldown: boolean;
  readonly activityFactor: number;
}

export function computeNonMentionProbability(
  params: ComputeProbabilityParams,
): ComputedProbability {
  if (!params.tier.allowNonMention) {
    return { probability: 0, inCooldown: false, activityFactor: 1 };
  }

  const base = params.tier.baseProbability + (params.hasWeakSignal ? params.weakAliasBoost : 0);
  const activityFactor =
    params.recentMessagesPerMinute <= 4
      ? 1
      : Math.max(0.25, 1 / (1 + (params.recentMessagesPerMinute - 4) * 0.15));

  const inCooldown =
    params.msSinceLastBotReply !== null &&
    params.cooldownMs > 0 &&
    params.msSinceLastBotReply < params.cooldownMs;

  const cooldownFactor = inCooldown ? params.cooldownProbabilityFactor : 1;
  const raw = base * activityFactor * cooldownFactor;
  const probability = Math.min(1, Math.max(0, raw));

  return {
    probability,
    inCooldown,
    activityFactor,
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
  allowedGroups?: readonly string[];
  allowKnownBots?: boolean;
  store?: Pick<Store, 'getMessage'>;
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
}

interface PendingMentionCandidate {
  message: ChatMessage;
  addressing: AddressingResult;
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
  mentionUserIds: Set<string>;
  mentionCandidates: Map<string, PendingMentionCandidate>;
  entriesByMessageId: Map<string, PendingMentionCandidate>;
  latestMentionMessage?: ChatMessage;
  latestMentionAddressing?: AddressingResult;
  latestMessage: ChatMessage;
  latestAddressing: AddressingResult;
  budgetExhaustedDuringWindow: boolean;
  activityOverride?: BehaviorActivity;
}

const UNSCOPED_GROUP_PREFIX = '__unscoped__:';
const BOT_REPLY_MINUTE_WINDOW_MS = 60_000;
const BOT_REPLY_HOUR_WINDOW_MS = 3_600_000;
const MAX_BOT_REPLY_GROUP_KEYS = 2_000;
const MAX_SPEAKER_REPLY_KEYS = 10_000;

export class SpeakGate {
  private readonly selfUserIdSource: string | (() => string);
  private readonly behavior: BehaviorConfig;
  private readonly allowedGroups: ReadonlySet<string>;
  private readonly blacklistSet: ReadonlySet<string>;
  private readonly knownBotSet: ReadonlySet<string>;
  private readonly allowKnownBots: boolean;
  private readonly store: Pick<Store, 'getMessage'> | undefined;
  private readonly clock: GateClock;
  private readonly random: GateRandomSource;
  private readonly activityTracker: GroupActivityTracker;
  private readonly mentionQuotaTracker: MentionQuotaTracker;
  private readonly botMentionQuotaTracker: MentionQuotaTracker;

  private readonly windows = new Map<string, PendingWindow>();
  private readonly platformsByGroupId = new Map<string, Set<Platform>>();
  private readonly lastPlatformByGroupId = new Map<string, Platform>();
  private readonly pendingBotSendReservations = new Map<string, Map<string, number>>();
  private readonly botReplyTimestampsByKey = new Map<string, number[]>();
  private readonly botReplyGlobalTimestamps: number[] = [];
  private readonly speakerReplyTimestampsByKey = new Map<string, number[]>();

  constructor(options: SpeakGateOptions) {
    this.selfUserIdSource = options.selfUserId;
    this.behavior = options.behavior;
    this.allowedGroups = new Set(options.allowedGroups ?? []);
    this.blacklistSet = new Set(options.behavior.blacklistUserIds);
    this.knownBotSet = new Set(options.behavior.knownBotIds);
    this.allowKnownBots = options.allowKnownBots ?? this.behavior.allowReplyToBots;
    this.store = options.store;
    this.clock = options.clock ?? SYSTEM_GATE_CLOCK;
    this.random = options.random ?? Math.random;
    this.activityTracker =
      options.activityTracker ??
      new GroupActivityTracker({
        clock: this.clock,
        botReplyRetentionMs: Math.max(
          DEFAULT_ACTIVITY_RETENTION_MS,
          this.behavior.cooldownMs,
          DEFAULT_RATE_WINDOW_MS,
        ),
        signatureRetentionMs: Math.max(DEFAULT_ACTIVITY_RETENTION_MS, this.behavior.repeatWindowMs),
      });
    this.mentionQuotaTracker =
      options.mentionQuotaTracker ??
      new MentionQuotaTracker(options.behavior.mentionQuota, this.clock);
    this.botMentionQuotaTracker =
      options.botMentionQuotaTracker ??
      new MentionQuotaTracker(options.behavior.botMentionQuota, this.clock);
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

  async evaluateMessage(input: GateMessageInput): Promise<GateDecision> {
    const addressing = await detectAddressing({
      message: input.message,
      selfUserId: this.getSelfUserId(),
      aliases: this.behavior.aliases,
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(input.replyTargetMessage !== undefined
        ? { replyTargetMessage: input.replyTargetMessage }
        : {}),
      ...(this.store !== undefined ? { store: this.store } : {}),
    });

    return this.evaluateWithAddressing(input, addressing);
  }

  evaluateMessageSync(input: GateMessageInput): GateDecision {
    const addressing = detectAddressingSync({
      message: input.message,
      selfUserId: this.getSelfUserId(),
      aliases: this.behavior.aliases,
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(input.replyTargetMessage !== undefined
        ? { replyTargetMessage: input.replyTargetMessage }
        : {}),
    });

    return this.evaluateWithAddressing(input, addressing);
  }

  flushWindow(groupId: string, options: FlushWindowOptions = {}): GateDecision {
    const windowKey = this.resolveWindowKey(groupId, options.platform);
    const window = windowKey !== undefined ? this.windows.get(windowKey) : undefined;
    if (window === undefined || windowKey === undefined) {
      return { action: 'skip', reason: 'no_pending_window' };
    }

    this.windows.delete(windowKey);
    const nowMs = this.clock.now();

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
          return {
            action: 'respond_now',
            reason: 'direct_mention',
            quotaConsumed: true,
            addressing: candidate.addressing,
            triggerMessage: candidate.message,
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
        };
      }

      if (hitSpeakerLoopLimit && lastExceededScope === undefined) {
        return {
          action: 'skip',
          reason: 'speaker_reply_loop_limit',
          addressing: fallbackAddressing,
          triggerMessage: fallbackMessage,
        };
      }

      return {
        action: 'skip',
        reason: 'mention_quota_exceeded',
        ...(lastExceededScope !== undefined ? { quotaScope: lastExceededScope } : {}),
        addressing: fallbackAddressing,
        triggerMessage: fallbackMessage,
      };
    }

    const triggerMessage = window.latestMessage;
    const addressing = window.latestAddressing;

    if (options.budgetExhausted === true || window.budgetExhaustedDuringWindow) {
      return {
        action: 'skip',
        reason: 'budget_exhausted',
        addressing,
        triggerMessage,
      };
    }

    const tier = resolveActivityTier(
      this.behavior,
      options.activityOverride ?? window.activityOverride,
    );
    if (!tier.allowNonMention) {
      return {
        action: 'skip',
        reason: 'non_mention_disabled',
        probability: 0,
        addressing,
        triggerMessage,
      };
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
      };
    }

    return this.sampleNonMentionResponse({
      platform: window.platform,
      groupId: window.groupId,
      tier,
      hasWeakSignal: window.hasWeakSignal,
      nowMs,
      addressing,
      triggerMessage,
    });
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

  async refreshPendingMessage(message: ChatMessage): Promise<PendingWindowUpdateResult> {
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

    const addressing = await detectAddressing({
      message,
      selfUserId: this.getSelfUserId(),
      aliases: this.behavior.aliases,
      knownBotIds: this.behavior.knownBotIds,
      allowKnownBots: this.allowKnownBots,
      ...(this.store !== undefined ? { store: this.store } : {}),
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

    current.entriesByMessageId.set(message.messageId, { message, addressing });
    return this.rebuildPendingWindow(current, this.clock.now());
  }

  removePendingMessage(
    platform: Platform,
    groupId: string,
    messageId: string,
  ): PendingWindowUpdateResult {
    const key = this.scopedKey(platform, groupId);
    const window = this.windows.get(key);
    if (window === undefined || !window.entriesByMessageId.has(messageId)) {
      return {
        affected: false,
        cleared: false,
        hasDirectMention: window?.hasDirectMention ?? false,
      };
    }

    window.entriesByMessageId.delete(messageId);
    return this.rebuildPendingWindow(window, this.clock.now());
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
    return this.windows.delete(key);
  }

  getPendingWindow(groupId: string, platform?: Platform): PendingWindowSnapshot | null {
    const key = this.resolveWindowKey(groupId, platform);
    const window = key !== undefined ? this.windows.get(key) : undefined;
    if (window === undefined) {
      return null;
    }
    return {
      platform: window.platform,
      groupId: window.groupId,
      openedAtMs: window.openedAtMs,
      debounceUntilMs: window.debounceUntilMs,
      hardDeadlineMs: window.hardDeadlineMs,
      hasDirectMention: window.hasDirectMention,
      hasWeakSignal: window.hasWeakSignal,
      mentionUserIds: [...window.mentionUserIds],
      latestMessage: window.latestMessage,
      triggerMessage: window.hasDirectMention
        ? (window.latestMentionMessage ?? window.latestMessage)
        : window.latestMessage,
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

    if (!this.allowedGroups.has(message.groupId)) {
      return { action: 'skip', reason: 'group_not_allowed', addressing };
    }

    if (input.groupSendable === false) {
      this.windows.delete(key);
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
      return this.handleDirectMention(input, addressing, key, nowMs);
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

    if (existing !== undefined) {
      existing.entriesByMessageId.set(message.messageId, { message, addressing });
      existing.latestMessage = message;
      existing.latestAddressing = addressing;
      existing.hasWeakSignal ||= addressing.hasWeakSignal;
      if (input.activityOverride !== undefined) {
        existing.activityOverride = input.activityOverride;
      }

      if (existing.hasDirectMention) {
        return {
          action: 'debounce',
          reason: 'debounce_window_active',
          delayMs: Math.max(0, existing.debounceUntilMs - nowMs),
          flushAtMs: existing.debounceUntilMs,
          addressing,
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
      };
    }

    if (tier.debounceMs === 0) {
      return this.sampleNonMentionResponse({
        platform: message.platform,
        groupId: message.groupId,
        tier,
        hasWeakSignal: addressing.hasWeakSignal,
        nowMs,
        addressing,
        triggerMessage: message,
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
      mentionUserIds: new Set(),
      mentionCandidates: new Map(),
      entriesByMessageId: new Map([[message.messageId, { message, addressing }]]),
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
    };
  }

  private sampleNonMentionResponse(params: {
    platform: Platform;
    groupId: string;
    tier: ActivityTierConfig;
    hasWeakSignal: boolean;
    nowMs: number;
    addressing: AddressingResult;
    triggerMessage: ChatMessage;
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

    const { probability } = computeNonMentionProbability({
      tier: params.tier,
      hasWeakSignal: params.hasWeakSignal,
      weakAliasBoost: this.behavior.weakAliasBoost,
      recentMessagesPerMinute: rate,
      msSinceLastBotReply,
      cooldownMs: this.behavior.cooldownMs,
      cooldownProbabilityFactor: this.behavior.cooldownProbabilityFactor,
    });

    const hit = sampleProbability(probability, this.random);
    return {
      action: hit ? 'respond_now' : 'skip',
      reason: hit ? 'probability_hit' : 'probability_miss',
      probability,
      addressing: params.addressing,
      triggerMessage: params.triggerMessage,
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
    return undefined;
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
