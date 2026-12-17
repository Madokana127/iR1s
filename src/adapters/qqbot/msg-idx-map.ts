export interface QqbotMsgIdxMapOptions {
  readonly maxEntriesPerGroup?: number;
  readonly ttlMs?: number;
  readonly maxGroups?: number;
  readonly pruneIntervalMs?: number;
  readonly pruneEveryNOps?: number;
}

interface MsgIdxEntry {
  readonly msgIdx: string;
  readonly messageId: string;
  readonly senderUserId?: string;
  readonly expiresAt: number;
}

interface GroupIdxBucket {
  readonly idxToMsg: Map<string, MsgIdxEntry>;
  readonly msgToIdx: Map<string, MsgIdxEntry>;
  lastPrunedAt: number;
  opsSincePrune: number;
}

export const DEFAULT_MSG_IDX_MAX_PER_GROUP = 2_000;
export const DEFAULT_MSG_IDX_TTL_MS = 2 * 60 * 60 * 1_000;
export const DEFAULT_MSG_IDX_MAX_GROUPS = 1_000;
export const DEFAULT_MSG_IDX_PRUNE_INTERVAL_MS = 60_000;
export const DEFAULT_MSG_IDX_PRUNE_OPS = 64;

/**
 * Per-group bounded, TTL-expiring bidirectional map between QQ Bot `msg_idx` (`REFIDX_...`)
 * and `messageId` (`ROBOT1.0_...`). Isolated strictly by `groupId`, with LRU group eviction,
 * empty bucket cleanup, and amortized expiry pruning.
 * Source: docs/qqbot-adapter-design.md §B.3 (2026-12-06)
 */
export class QqbotMsgIdxMap {
  private readonly maxEntriesPerGroup: number;
  private readonly ttlMs: number;
  private readonly maxGroups: number;
  private readonly pruneIntervalMs: number;
  private readonly pruneEveryNOps: number;
  private readonly buckets: Map<string, GroupIdxBucket> = new Map();
  private pruneScanCount = 0;

  constructor(options: QqbotMsgIdxMapOptions = {}) {
    this.maxEntriesPerGroup = Math.max(
      1,
      options.maxEntriesPerGroup ?? DEFAULT_MSG_IDX_MAX_PER_GROUP,
    );
    this.ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_MSG_IDX_TTL_MS);
    this.maxGroups = Math.max(1, options.maxGroups ?? DEFAULT_MSG_IDX_MAX_GROUPS);
    this.pruneIntervalMs = Math.max(
      1,
      options.pruneIntervalMs ??
        Math.min(DEFAULT_MSG_IDX_PRUNE_INTERVAL_MS, Math.max(1, Math.floor(this.ttlMs / 2))),
    );
    this.pruneEveryNOps = Math.max(1, options.pruneEveryNOps ?? DEFAULT_MSG_IDX_PRUNE_OPS);
  }

  private touchBucket(groupId: string, bucket: GroupIdxBucket): void {
    this.buckets.delete(groupId);
    this.buckets.set(groupId, bucket);
  }

  private getOrCreateBucket(groupId: string, nowMs: number): GroupIdxBucket {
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
    const bucket: GroupIdxBucket = {
      idxToMsg: new Map(),
      msgToIdx: new Map(),
      lastPrunedAt: nowMs,
      opsSincePrune: 0,
    };
    this.buckets.set(groupId, bucket);
    return bucket;
  }

  private deleteIfEmpty(groupId: string, bucket: GroupIdxBucket): void {
    if (bucket.idxToMsg.size === 0 && bucket.msgToIdx.size === 0) {
      this.buckets.delete(groupId);
    }
  }

  private maybePruneExpired(groupId: string, bucket: GroupIdxBucket, nowMs: number): void {
    bucket.opsSincePrune += 1;
    if (
      bucket.opsSincePrune < this.pruneEveryNOps &&
      nowMs - bucket.lastPrunedAt < this.pruneIntervalMs
    ) {
      return;
    }
    this.pruneExpired(groupId, bucket, nowMs);
  }

  set(
    groupId: string,
    msgIdx: string,
    messageId: string,
    nowMs: number,
    senderUserId?: string,
  ): void {
    const cleanGroup = groupId.trim();
    const cleanIdx = msgIdx.trim();
    const cleanMsgId = messageId.trim();
    const cleanSender = senderUserId?.trim();
    if (cleanGroup.length === 0 || cleanIdx.length === 0 || cleanMsgId.length === 0) {
      return;
    }

    const bucket = this.getOrCreateBucket(cleanGroup, nowMs);
    this.maybePruneExpired(cleanGroup, bucket, nowMs);
    // Re-ensure bucket is still tracked if maybePruneExpired emptied & deleted it
    if (!this.buckets.has(cleanGroup)) {
      this.buckets.set(cleanGroup, bucket);
    }

    const existingByIdx = bucket.idxToMsg.get(cleanIdx);
    if (existingByIdx !== undefined) {
      bucket.idxToMsg.delete(cleanIdx);
      bucket.msgToIdx.delete(existingByIdx.messageId);
    }
    const existingByMsg = bucket.msgToIdx.get(cleanMsgId);
    if (existingByMsg !== undefined) {
      bucket.msgToIdx.delete(cleanMsgId);
      bucket.idxToMsg.delete(existingByMsg.msgIdx);
    }

    while (bucket.idxToMsg.size >= this.maxEntriesPerGroup) {
      const oldestKey = bucket.idxToMsg.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldest = bucket.idxToMsg.get(oldestKey);
      bucket.idxToMsg.delete(oldestKey);
      if (oldest !== undefined) {
        bucket.msgToIdx.delete(oldest.messageId);
      }
    }

    const entry: MsgIdxEntry = {
      msgIdx: cleanIdx,
      messageId: cleanMsgId,
      ...(cleanSender !== undefined && cleanSender.length > 0 ? { senderUserId: cleanSender } : {}),
      expiresAt: nowMs + this.ttlMs,
    };
    bucket.idxToMsg.set(cleanIdx, entry);
    bucket.msgToIdx.set(cleanMsgId, entry);
  }

  getMessageId(groupId: string, msgIdx: string, nowMs: number): string | undefined {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return undefined;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneExpired(cleanGroup, bucket, nowMs);
    const entry = bucket.idxToMsg.get(msgIdx.trim());
    if (entry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return undefined;
    }
    if (entry.expiresAt <= nowMs) {
      bucket.idxToMsg.delete(entry.msgIdx);
      bucket.msgToIdx.delete(entry.messageId);
      this.deleteIfEmpty(cleanGroup, bucket);
      return undefined;
    }
    return entry.messageId;
  }

  getMsgIdx(groupId: string, messageId: string, nowMs: number): string | undefined {
    return this.getEntry(groupId, messageId, nowMs)?.msgIdx;
  }

  getEntry(
    groupId: string,
    messageId: string,
    nowMs: number,
  ): { readonly msgIdx: string; readonly senderUserId?: string } | undefined {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return undefined;
    }
    this.touchBucket(cleanGroup, bucket);
    this.maybePruneExpired(cleanGroup, bucket, nowMs);
    const entry = bucket.msgToIdx.get(messageId.trim());
    if (entry === undefined) {
      this.deleteIfEmpty(cleanGroup, bucket);
      return undefined;
    }
    if (entry.expiresAt <= nowMs) {
      bucket.idxToMsg.delete(entry.msgIdx);
      bucket.msgToIdx.delete(entry.messageId);
      this.deleteIfEmpty(cleanGroup, bucket);
      return undefined;
    }
    return {
      msgIdx: entry.msgIdx,
      ...(entry.senderUserId !== undefined ? { senderUserId: entry.senderUserId } : {}),
    };
  }

  clearGroup(groupId: string): void {
    const cleanGroup = groupId.trim();
    if (cleanGroup.length === 0) {
      return;
    }
    this.buckets.delete(cleanGroup);
  }

  size(groupId: string, nowMs?: number): number {
    const cleanGroup = groupId.trim();
    const bucket = this.buckets.get(cleanGroup);
    if (bucket === undefined) {
      return 0;
    }
    if (nowMs !== undefined) {
      this.maybePruneExpired(cleanGroup, bucket, nowMs);
    }
    return bucket.idxToMsg.size;
  }

  groupCount(): number {
    return this.buckets.size;
  }

  getPruneScanCount(): number {
    return this.pruneScanCount;
  }

  private pruneExpired(groupId: string, bucket: GroupIdxBucket, nowMs: number): void {
    this.pruneScanCount += 1;
    bucket.opsSincePrune = 0;
    bucket.lastPrunedAt = nowMs;
    for (const [key, entry] of bucket.idxToMsg.entries()) {
      if (entry.expiresAt <= nowMs) {
        bucket.idxToMsg.delete(key);
        bucket.msgToIdx.delete(entry.messageId);
      }
    }
    this.deleteIfEmpty(groupId, bucket);
  }
}
