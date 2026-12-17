import type { PassiveReplyToken } from '../../core/adapter.js';
import { DEFAULT_QQBOT_EVENT_TOKEN_TTL_MS, DEFAULT_QQBOT_MAX_EVENT_REPLIES } from './constants.js';

/**
 * Official passive reply TTL is 60 minutes; keep 1-minute safety margin for clock skew.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html (read 2026-12-06)
 * Source: docs/qqbot-observed-shapes.md §5 (2026-12-06)
 */
export const DEFAULT_PASSIVE_TOKEN_TTL_MS = 59 * 60 * 1_000;

/**
 * Default per-msg_id passive reply limit is 5 (50 only when bot developer is group owner/admin).
 * Never rely on 50 by default.
 * Source: docs/qqbot-adapter-design.md §C.4 (2026-12-06)
 */
export const DEFAULT_PASSIVE_REPLIES_PER_MSG = 5;
export const DEFAULT_EVENT_TOKEN_TTL_MS = DEFAULT_QQBOT_EVENT_TOKEN_TTL_MS;
export const DEFAULT_EVENT_REPLIES_PER_EVENT = DEFAULT_QQBOT_MAX_EVENT_REPLIES;
export const DEFAULT_MAX_PASSIVE_TOKENS_PER_GROUP = 500;
export const DEFAULT_MAX_EVENT_TOKENS_PER_GROUP = 50;
export const DEFAULT_MAX_SEEN_MSG_IDS_PER_GROUP = 2_000;
export const DEFAULT_PASSIVE_POOL_MAX_GROUPS = 1_000;
export const DEFAULT_PASSIVE_POOL_PRUNE_INTERVAL_MS = 60_000;
export const DEFAULT_PASSIVE_POOL_PRUNE_OPS = 64;

export type PassiveTokenKind = 'msg_id' | 'event_id';

export type QqbotEventTokenSource = 'GROUP_ADD_ROBOT' | 'GROUP_MSG_RECEIVE' | 'INTERACTION_CREATE';

export interface QqbotPassiveTokenPoolOptions {
  readonly ttlMs?: number;
  readonly maxRepliesPerMsg?: number;
  /** [待实测] Conservative TTL for event_id credentials (defaults to 5 minutes). */
  readonly eventTtlMs?: number;
  /** [待实测] Conservative reply limit for event_id credentials (defaults to 1). */
  readonly maxRepliesPerEvent?: number;
  readonly maxTokensPerGroup?: number;
  readonly maxEventTokensPerGroup?: number;
  readonly maxSeenMsgIdsPerGroup?: number;
  readonly maxGroups?: number;
  readonly pruneIntervalMs?: number;
  readonly pruneEveryNOps?: number;
}

export interface PassiveTokenEntrySnapshot {
  readonly msgId: string;
  readonly groupId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly remainingUses: number;
  readonly nextSeq: number;
}

export interface EventTokenEntrySnapshot {
  readonly eventId: string;
  readonly groupId: string;
  readonly sourceEvent: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly remainingUses: number;
  readonly nextSeq: number;
}

interface InternalPassiveEntry {
  readonly msgId: string;
  readonly groupId: string;
  readonly senderUserId?: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  remainingUses: number;
  nextSeq: number;
  invalidated: boolean;
}

interface InternalEventEntry {
  readonly eventId: string;
  readonly groupId: string;
  readonly sourceEvent: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  remainingUses: number;
  nextSeq: number;
  invalidated: boolean;
}

interface GroupTokenBucket {
  readonly entries: Map<string, InternalPassiveEntry>;
  readonly eventEntries: Map<string, InternalEventEntry>;
  /** Tracks seen msg_id / event_id -> expiry timestamp for amortized cleanup. */
  readonly seenMsgIds: Map<string, number>;
  latestTriggerMsgId: string | null;
  latestEventId: string | null;
  lastPrunedAt: number;
  opsSincePrune: number;
}

/**
 * Per-group passive reply credential pool with strict trigger-message / event_id binding.
 *
 * Guarantees:
 * 1. Deduplicates inbound `msg_id` and `event_id`: checks active entries BEFORE seen set so
 *    duplicate pushes NEVER reset `nextSeq` or `remainingUses`.
 * 2. Never borrows credentials across messages or across groups.
 * 3. Supports `event_id` credentials (`GROUP_ADD_ROBOT`, `GROUP_MSG_RECEIVE`, `INTERACTION_CREATE`)
 *    when no `msg_id` credential is available for the group.
 * 4. Bounded per-group storage and bounded group count (LRU), empty bucket reclamation, and
 *    amortized expiry pruning.
 *
 * Source: docs/qqbot-adapter-design.md §C.4 (2026-12-06)
 */
export class QqbotPassiveTokenPool {
  private readonly ttlMs: number;
  private readonly maxRepliesPerMsg: number;
  private readonly eventTtlMs: number;
  private readonly maxRepliesPerEvent: number;
  private readonly maxTokensPerGroup: number;
  private readonly maxEventTokensPerGroup: number;
  private readonly maxSeenMsgIdsPerGroup: number;
  private readonly maxGroups: number;
  private readonly pruneIntervalMs: number;
  private readonly pruneEveryNOps: number;
  private readonly buckets: Map<string, GroupTokenBucket> = new Map();
  private pruneScanCount = 0;

  constructor(options: QqbotPassiveTokenPoolOptions = {}) {
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_PASSIVE_TOKEN_TTL_MS);
    this.maxRepliesPerMsg = Math.max(
      1,
      options.maxRepliesPerMsg ?? DEFAULT_PASSIVE_REPLIES_PER_MSG,
    );
    this.eventTtlMs = Math.max(1, options.eventTtlMs ?? DEFAULT_EVENT_TOKEN_TTL_MS);
    this.maxRepliesPerEvent = Math.max(
      1,
      options.maxRepliesPerEvent ?? DEFAULT_EVENT_REPLIES_PER_EVENT,
    );
    this.maxTokensPerGroup = Math.max(
      1,
      options.maxTokensPerGroup ?? DEFAULT_MAX_PASSIVE_TOKENS_PER_GROUP,
    );
    this.maxEventTokensPerGroup = Math.max(
      1,
      options.maxEventTokensPerGroup ?? DEFAULT_MAX_EVENT_TOKENS_PER_GROUP,
    );
    this.maxSeenMsgIdsPerGroup = Math.max(
      this.maxTokensPerGroup,
      options.maxSeenMsgIdsPerGroup ?? DEFAULT_MAX_SEEN_MSG_IDS_PER_GROUP,
    );
    this.maxGroups = Math.max(1, options.maxGroups ?? DEFAULT_PASSIVE_POOL_MAX_GROUPS);
    const minTtl = Math.min(this.ttlMs, this.eventTtlMs);
    this.pruneIntervalMs = Math.max(
      1,
      options.pruneIntervalMs ??
        Math.min(DEFAULT_PASSIVE_POOL_PRUNE_INTERVAL_MS, Math.max(1, Math.floor(minTtl / 2))),
    );
    this.pruneEveryNOps = Math.max(1, options.pruneEveryNOps ?? DEFAULT_PASSIVE_POOL_PRUNE_OPS);
  }

  private touchBucket(groupId: string, bucket: GroupTokenBucket): void {
    this.buckets.delete(groupId);
    this.buckets.set(groupId, bucket);
  }

  private getOrCreateBucket(groupId: string, nowMs: number): GroupTokenBucket {
    const existing = this.buckets.get(groupId);
    if (existing !== undefined) {
      this.touchBucket(groupId, existing);
      return existing;
    }
    while (this.buckets.size >= this.maxGroups) {
      const lruGroup = this.buckets.keys().next().value;
      if (lruGroup === undefined) {
        break;
      }
      this.buckets.delete(lruGroup);
    }
    const bucket: GroupTokenBucket = {
      entries: new Map(),
      eventEntries: new Map(),
      seenMsgIds: new Map(),
      latestTriggerMsgId: null,
      latestEventId: null,
      lastPrunedAt: nowMs,
      opsSincePrune: 0,
    };
    this.buckets.set(groupId, bucket);
    return bucket;
  }

  private deleteIfEmpty(groupId: string, bucket: GroupTokenBucket): void {
    if (
      bucket.entries.size === 0 &&
      bucket.eventEntries.size === 0 &&
      bucket.seenMsgIds.size === 0
    ) {
      this.buckets.delete(groupId);
    }
  }

  private maybePruneBucket(groupId: string, bucket: GroupTokenBucket, nowMs: number): void {
    bucket.opsSincePrune += 1;
    if (
      bucket.opsSincePrune < this.pruneEveryNOps &&
      nowMs - bucket.lastPrunedAt < this.pruneIntervalMs
    ) {
      return;
    }
    this.pruneBucket(groupId, bucket, nowMs);
  }

  private addSeenId(bucket: GroupTokenBucket, id: string, expiresAt: number): void {
    if (bucket.seenMsgIds.has(id)) {
      return;
    }
    while (bucket.seenMsgIds.size >= this.maxSeenMsgIdsPerGroup) {
      let evictKey: string | undefined;
      for (const candidate of bucket.seenMsgIds.keys()) {
        if (!bucket.entries.has(candidate) && !bucket.eventEntries.has(candidate)) {
          evictKey = candidate;
          break;
        }
      }
      if (evictKey === undefined) {
        break;
      }
      bucket.seenMsgIds.delete(evictKey);
    }
    bucket.seenMsgIds.set(id, expiresAt);
  }

  private selectEntryToEvict(bucket: GroupTokenBucket, nowMs: number): string | undefined {
    let firstUnused: string | undefined;
    let firstAny: string | undefined;
    for (const [id, entry] of bucket.entries.entries()) {
      if (firstAny === undefined) {
        firstAny = id;
      }
      if (entry.invalidated || entry.expiresAt <= nowMs || entry.remainingUses <= 0) {
        return id;
      }
      if (firstUnused === undefined && entry.nextSeq === 1) {
        firstUnused = id;
      }
    }
    return firstUnused ?? firstAny;
  }

  /**
   * Checks whether `msgId` (or `eventId`) has already been seen for `groupId`.
   */
  hasSeenMessageId(groupId: string, msgId: string): boolean {
    const cleanGroup = groupId.trim();
    const cleanId = msgId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return false;
    }
    return (
      bucket.entries.has(cleanId) ||
      bucket.eventEntries.has(cleanId) ||
      bucket.seenMsgIds.has(cleanId)
    );
  }

  /**
   * Records an inbound `msg_id` if not already tracked in `entries` or `seenMsgIds`.
   * Returns `true` if newly registered, `false` if duplicate (without mutating existing state).
   */
  registerInboundMessage(params: {
    readonly groupId: string;
    readonly msgId: string;
    readonly senderUserId?: string;
    readonly eventTimestampMs?: number;
    readonly receivedAt: number;
    readonly isSelf?: boolean;
  }): boolean {
    const groupId = params.groupId.trim();
    const msgId = params.msgId.trim();
    if (groupId.length === 0 || msgId.length === 0) {
      return false;
    }

    const bucket = this.getOrCreateBucket(groupId, params.receivedAt);

    // Check active entries FIRST, then seenMsgIds, so duplicate deliveries NEVER reset state.
    if (bucket.entries.has(msgId) || bucket.seenMsgIds.has(msgId)) {
      return false;
    }

    this.maybePruneBucket(groupId, bucket, params.receivedAt);
    if (!this.buckets.has(groupId)) {
      this.buckets.set(groupId, bucket);
    }

    const baseTime =
      params.eventTimestampMs !== undefined && Number.isFinite(params.eventTimestampMs)
        ? Math.min(params.eventTimestampMs, params.receivedAt)
        : params.receivedAt;
    const expiresAt = baseTime + this.ttlMs;

    if (params.isSelf === true) {
      this.addSeenId(bucket, msgId, expiresAt);
      return true;
    }

    while (bucket.entries.size >= this.maxTokensPerGroup) {
      const victimKey = this.selectEntryToEvict(bucket, params.receivedAt);
      if (victimKey === undefined) {
        break;
      }
      bucket.entries.delete(victimKey);
      if (bucket.latestTriggerMsgId === victimKey) {
        bucket.latestTriggerMsgId = null;
      }
      if (this.maxSeenMsgIdsPerGroup <= this.maxTokensPerGroup) {
        bucket.seenMsgIds.delete(victimKey);
      }
    }

    const cleanSender = params.senderUserId?.trim();
    bucket.entries.set(msgId, {
      msgId,
      groupId,
      ...(cleanSender !== undefined && cleanSender.length > 0 ? { senderUserId: cleanSender } : {}),
      createdAt: params.receivedAt,
      expiresAt,
      remainingUses: this.maxRepliesPerMsg,
      nextSeq: 1,
      invalidated: false,
    });
    this.addSeenId(bucket, msgId, expiresAt);
    bucket.latestTriggerMsgId = msgId;
    return true;
  }

  /**
   * Registers an `event_id` credential from `GROUP_ADD_ROBOT`, `GROUP_MSG_RECEIVE`, or
   * `INTERACTION_CREATE` strictly scoped to `groupId`.
   */
  registerInboundEvent(params: {
    readonly groupId: string;
    readonly eventId: string;
    readonly sourceEvent: QqbotEventTokenSource | (string & {});
    readonly eventTimestampMs?: number;
    readonly receivedAt: number;
  }): boolean {
    const groupId = params.groupId.trim();
    const eventId = params.eventId.trim();
    if (groupId.length === 0 || eventId.length === 0) {
      return false;
    }

    const bucket = this.getOrCreateBucket(groupId, params.receivedAt);
    if (
      bucket.eventEntries.has(eventId) ||
      bucket.entries.has(eventId) ||
      bucket.seenMsgIds.has(eventId)
    ) {
      return false;
    }

    this.maybePruneBucket(groupId, bucket, params.receivedAt);
    if (!this.buckets.has(groupId)) {
      this.buckets.set(groupId, bucket);
    }

    while (bucket.eventEntries.size >= this.maxEventTokensPerGroup) {
      const oldestKey = bucket.eventEntries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      bucket.eventEntries.delete(oldestKey);
      if (bucket.latestEventId === oldestKey) {
        bucket.latestEventId = null;
      }
      if (this.maxSeenMsgIdsPerGroup <= this.maxTokensPerGroup) {
        bucket.seenMsgIds.delete(oldestKey);
      }
    }

    const baseTime =
      params.eventTimestampMs !== undefined && Number.isFinite(params.eventTimestampMs)
        ? Math.min(params.eventTimestampMs, params.receivedAt)
        : params.receivedAt;
    const expiresAt = baseTime + this.eventTtlMs;

    bucket.eventEntries.set(eventId, {
      eventId,
      groupId,
      sourceEvent: params.sourceEvent,
      createdAt: params.receivedAt,
      expiresAt,
      remainingUses: this.maxRepliesPerEvent,
      nextSeq: 1,
      invalidated: false,
    });
    this.addSeenId(bucket, eventId, expiresAt);
    bucket.latestEventId = eventId;
    return true;
  }

  markSuppressedId(params: {
    readonly groupId: string;
    readonly id: string;
    readonly receivedAt: number;
    readonly kind?: PassiveTokenKind;
  }): void {
    const groupId = params.groupId.trim();
    const id = params.id.trim();
    if (groupId.length === 0 || id.length === 0) {
      return;
    }
    const bucket = this.getOrCreateBucket(groupId, params.receivedAt);
    this.maybePruneBucket(groupId, bucket, params.receivedAt);
    if (!this.buckets.has(groupId)) {
      this.buckets.set(groupId, bucket);
    }
    const ttl = params.kind === 'event_id' ? this.eventTtlMs : this.ttlMs;
    this.addSeenId(bucket, id, params.receivedAt + ttl);
  }

  getTokenSenderUserId(groupId: string, triggerMsgId: string): string | undefined {
    const cleanGroup = groupId.trim();
    const cleanMsgId = triggerMsgId.trim();
    if (cleanGroup.length === 0 || cleanMsgId.length === 0) {
      return undefined;
    }
    return this.buckets.get(cleanGroup)?.entries.get(cleanMsgId)?.senderUserId;
  }

  /**
   * Returns the `msg_id` credential strictly bound to `triggerMsgId`, or `null` if missing/expired/exhausted.
   */
  getTokenForMessage(
    groupId: string,
    triggerMsgId: string,
    nowMs: number,
  ): PassiveReplyToken | null {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return null;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneBucket(cleanGroup, bucket, nowMs);

    const entry = bucket.entries.get(triggerMsgId.trim());
    if (entry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    if (entry.invalidated || entry.expiresAt <= nowMs || entry.remainingUses <= 0) {
      if (entry.expiresAt <= nowMs || entry.invalidated) {
        bucket.entries.delete(entry.msgId);
        if (bucket.latestTriggerMsgId === entry.msgId) {
          bucket.latestTriggerMsgId = null;
        }
        this.deleteIfEmpty(cleanGroup, bucket);
      }
      return null;
    }
    return {
      token: entry.msgId,
      expiresAt: entry.expiresAt,
      remainingUses: entry.remainingUses,
      kind: 'msg_id',
    };
  }

  /**
   * Returns the `event_id` credential strictly bound to `eventId` in `groupId`, or `null`.
   */
  getTokenForEvent(groupId: string, eventId: string, nowMs: number): PassiveReplyToken | null {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return null;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneBucket(cleanGroup, bucket, nowMs);

    const entry = bucket.eventEntries.get(eventId.trim());
    if (entry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    if (entry.invalidated || entry.expiresAt <= nowMs || entry.remainingUses <= 0) {
      if (entry.expiresAt <= nowMs || entry.invalidated) {
        bucket.eventEntries.delete(entry.eventId);
        if (bucket.latestEventId === entry.eventId) {
          bucket.latestEventId = null;
        }
        this.deleteIfEmpty(cleanGroup, bucket);
      }
      return null;
    }
    return {
      token: entry.eventId,
      expiresAt: entry.expiresAt,
      remainingUses: entry.remainingUses,
      kind: 'event_id',
    };
  }

  /**
   * Resolves either a `msg_id` or `event_id` credential strictly within `groupId`.
   */
  getToken(groupId: string, triggerToken: string, nowMs: number): PassiveReplyToken | null {
    return (
      this.getTokenForMessage(groupId, triggerToken, nowMs) ??
      this.getTokenForEvent(groupId, triggerToken, nowMs)
    );
  }

  /**
   * Returns the credential for the latest inbound trigger message in `groupId` if valid;
   * otherwise falls back to the latest valid `event_id` credential in the SAME `groupId`.
   * NEVER borrows credentials across groups or older messages.
   */
  getPolicyTokenForGroup(groupId: string, nowMs: number): PassiveReplyToken | null {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return null;
    }
    if (bucket.latestTriggerMsgId !== null) {
      const msgToken = this.getTokenForMessage(cleanGroup, bucket.latestTriggerMsgId, nowMs);
      if (msgToken !== null) {
        return msgToken;
      }
    }
    if (bucket.latestEventId !== null) {
      return this.getTokenForEvent(cleanGroup, bucket.latestEventId, nowMs);
    }
    return null;
  }

  getEntrySnapshot(
    groupId: string,
    triggerMsgId: string,
    nowMs: number,
  ): PassiveTokenEntrySnapshot | null {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return null;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneBucket(cleanGroup, bucket, nowMs);
    const entry = bucket.entries.get(triggerMsgId.trim());
    if (entry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    if (entry.invalidated || entry.expiresAt <= nowMs) {
      bucket.entries.delete(entry.msgId);
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    return {
      msgId: entry.msgId,
      groupId: entry.groupId,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      remainingUses: entry.remainingUses,
      nextSeq: entry.nextSeq,
    };
  }

  getEventEntrySnapshot(
    groupId: string,
    eventId: string,
    nowMs: number,
  ): EventTokenEntrySnapshot | null {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return null;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneBucket(cleanGroup, bucket, nowMs);
    const entry = bucket.eventEntries.get(eventId.trim());
    if (entry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    if (entry.invalidated || entry.expiresAt <= nowMs) {
      bucket.eventEntries.delete(entry.eventId);
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    return {
      eventId: entry.eventId,
      groupId: entry.groupId,
      sourceEvent: entry.sourceEvent,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      remainingUses: entry.remainingUses,
      nextSeq: entry.nextSeq,
    };
  }

  /**
   * Allocates the next `msg_seq` for `triggerToken` (`msg_id` or `event_id`) and decrements `remainingUses`.
   * Returns `null` if the bound credential is expired or exhausted (never borrows across messages or groups).
   */
  allocateSeqForMessage(
    groupId: string,
    triggerToken: string,
    nowMs: number,
  ): {
    readonly msgId: string;
    readonly eventId?: string;
    readonly tokenKind: PassiveTokenKind;
    readonly msgSeq: number;
    readonly remainingUses: number;
  } | null {
    const cleanGroup = groupId.trim();
    const cleanToken = triggerToken.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return null;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneBucket(cleanGroup, bucket, nowMs);

    const entry = bucket.entries.get(cleanToken);
    if (entry !== undefined) {
      if (entry.invalidated || entry.expiresAt <= nowMs || entry.remainingUses <= 0) {
        if (entry.invalidated || entry.expiresAt <= nowMs) {
          bucket.entries.delete(entry.msgId);
          this.deleteIfEmpty(cleanGroup, bucket);
        }
        return null;
      }
      const msgSeq = entry.nextSeq;
      entry.nextSeq += 1;
      entry.remainingUses -= 1;
      return {
        msgId: entry.msgId,
        tokenKind: 'msg_id',
        msgSeq,
        remainingUses: entry.remainingUses,
      };
    }

    const eventEntry = bucket.eventEntries.get(cleanToken);
    if (eventEntry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return null;
    }
    if (eventEntry.invalidated || eventEntry.expiresAt <= nowMs || eventEntry.remainingUses <= 0) {
      if (eventEntry.invalidated || eventEntry.expiresAt <= nowMs) {
        bucket.eventEntries.delete(eventEntry.eventId);
        this.deleteIfEmpty(cleanGroup, bucket);
      }
      return null;
    }
    const msgSeq = eventEntry.nextSeq;
    eventEntry.nextSeq += 1;
    eventEntry.remainingUses -= 1;
    return {
      msgId: eventEntry.eventId,
      eventId: eventEntry.eventId,
      tokenKind: 'event_id',
      msgSeq,
      remainingUses: eventEntry.remainingUses,
    };
  }

  invalidateToken(groupId: string, token: string): void {
    const cleanGroup = groupId.trim();
    const cleanToken = token.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return;
    }
    const entry = bucket.entries.get(cleanToken);
    if (entry !== undefined) {
      entry.invalidated = true;
      bucket.entries.delete(entry.msgId);
      if (bucket.latestTriggerMsgId === entry.msgId) {
        bucket.latestTriggerMsgId = null;
      }
    }
    const eventEntry = bucket.eventEntries.get(cleanToken);
    if (eventEntry !== undefined) {
      eventEntry.invalidated = true;
      bucket.eventEntries.delete(eventEntry.eventId);
      if (bucket.latestEventId === eventEntry.eventId) {
        bucket.latestEventId = null;
      }
    }
    this.deleteIfEmpty(cleanGroup, bucket);
  }

  invalidateGroup(groupId: string): void {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return;
    }
    for (const entry of bucket.entries.values()) {
      entry.invalidated = true;
    }
    bucket.entries.clear();
    for (const eventEntry of bucket.eventEntries.values()) {
      eventEntry.invalidated = true;
    }
    bucket.eventEntries.clear();
    bucket.latestTriggerMsgId = null;
    bucket.latestEventId = null;
    this.deleteIfEmpty(cleanGroup, bucket);
  }

  size(groupId: string, nowMs?: number): number {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return 0;
    }
    if (nowMs !== undefined) {
      this.maybePruneBucket(cleanGroup, bucket, nowMs);
    }
    return bucket.entries.size;
  }

  eventSize(groupId: string, nowMs?: number): number {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return 0;
    }
    if (nowMs !== undefined) {
      this.maybePruneBucket(cleanGroup, bucket, nowMs);
    }
    return bucket.eventEntries.size;
  }

  groupCount(): number {
    return this.buckets.size;
  }

  getPruneScanCount(): number {
    return this.pruneScanCount;
  }

  private pruneBucket(groupId: string, bucket: GroupTokenBucket, nowMs: number): void {
    this.pruneScanCount += 1;
    bucket.opsSincePrune = 0;
    bucket.lastPrunedAt = nowMs;

    for (const [id, entry] of bucket.entries.entries()) {
      if (entry.invalidated || entry.expiresAt <= nowMs) {
        bucket.entries.delete(id);
        if (bucket.latestTriggerMsgId === id) {
          bucket.latestTriggerMsgId = null;
        }
      }
    }
    for (const [id, entry] of bucket.eventEntries.entries()) {
      if (entry.invalidated || entry.expiresAt <= nowMs) {
        bucket.eventEntries.delete(id);
        if (bucket.latestEventId === id) {
          bucket.latestEventId = null;
        }
      }
    }
    for (const [id, exp] of bucket.seenMsgIds.entries()) {
      if (exp <= nowMs && !bucket.entries.has(id) && !bucket.eventEntries.has(id)) {
        bucket.seenMsgIds.delete(id);
      }
    }
    this.deleteIfEmpty(groupId, bucket);
  }
}
