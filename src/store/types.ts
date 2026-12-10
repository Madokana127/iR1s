import type { ChatMessage, Platform, Segment, StickerSourceKind } from '../core/events.js';

export const MEDIA_IMAGE_CATEGORIES = ['sticker', 'screenshot', 'photo', 'other'] as const;
export type MediaImageCategory = (typeof MEDIA_IMAGE_CATEGORIES)[number] | 'unknown';

export const STICKER_EMOTION_VOCABULARY = [
  'happy',
  'funny',
  'love',
  'sad',
  'angry',
  'shocked',
  'confused',
  'speechless',
  'awkward',
  'shy',
  'tired',
  'fear',
  'proud',
  'begging',
  'agree',
  'refuse',
  'neutral',
] as const;
export type StickerEmotion = (typeof STICKER_EMOTION_VOCABULARY)[number];

export type InsertMessageStatus = 'inserted' | 'duplicate';

export interface InsertMessageResult {
  readonly inserted: boolean;
  readonly status: InsertMessageStatus;
  readonly updated?: boolean;
  readonly revision?: number;
}

export interface RecallMessageParams {
  platform: Platform;
  groupId: string;
  messageId: string;
  operatorId?: string;
  recalledAt?: number;
}

export interface RecallMessageResult {
  readonly status: 'recalled' | 'already_recalled' | 'not_found';
  readonly recalled: boolean;
}

export interface UpdateMessageParams {
  platform: Platform;
  groupId: string;
  messageId: string;
  segments: Segment[];
  revision: number;
  timestamp?: number;
}

export interface UpdateMessageResult {
  readonly status: 'updated' | 'stale_revision' | 'recalled' | 'not_found';
  readonly updated: boolean;
  readonly revision?: number;
}

export interface GetMessageParams {
  platform: Platform;
  groupId: string;
  messageId: string;
}

export interface SearchTextOptions {
  groupId?: string;
  platform?: Platform;
  limit?: number;
}

export interface MediaRecord {
  hash: string;
  mime: string;
  size: number;
  localPath: string;
  caption: string | null;
  captionModel: string | null;
  category?: MediaImageCategory;
  emotions?: readonly string[];
  classificationAttemptedAt?: number;
  /** Unix epoch timestamp in milliseconds. */
  createdAt: number;
}

export interface UpsertMediaInput {
  hash: string;
  mime: string;
  size: number;
  localPath: string;
  caption?: string | null;
  captionModel?: string | null;
  category?: MediaImageCategory | null;
  emotions?: readonly string[] | null;
  classificationAttemptedAt?: number | null;
  /** Unix epoch timestamp in milliseconds. Defaults to current time on initial insert. */
  createdAt?: number;
}

export interface GetMediaAppearanceStatsOptions {
  readonly excludeBotsAndSelf?: boolean;
  readonly excludeSenderIds?: readonly string[];
}

export interface MediaAppearanceStats {
  readonly appearanceCount: number;
  readonly distinctSenderCount: number;
}

export interface StickerRecord {
  readonly hash: string;
  readonly mime: string;
  readonly ext: string;
  readonly size: number;
  readonly localPath: string;
  readonly caption: string | null;
  readonly category: MediaImageCategory;
  readonly emotions: readonly string[];
  readonly segmentType: 'image' | 'sticker';
  readonly sourceKind?: StickerSourceKind;
  readonly isAnimated: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly firstSeenPlatform: Platform;
  readonly firstSeenGroupId: string;
  readonly collectedAt: number;
  readonly lastUsedAt: number | null;
  readonly useCount: number;
}

export interface UpsertStickerInput {
  readonly hash: string;
  readonly mime: string;
  readonly ext: string;
  readonly size: number;
  readonly localPath: string;
  readonly caption?: string | null;
  readonly category?: MediaImageCategory | null;
  readonly emotions?: readonly string[];
  readonly segmentType: 'image' | 'sticker';
  readonly sourceKind?: StickerSourceKind;
  readonly isAnimated: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly platform: Platform;
  readonly groupId: string;
  readonly collectedAt?: number;
}

export interface EnrichStickerMetadataInput {
  readonly hash: string;
  readonly caption?: string | null;
  readonly category?: MediaImageCategory;
  readonly emotions?: readonly string[];
}

export interface ListStickersOptions {
  readonly platform?: Platform;
  readonly groupId?: string;
  readonly hashPrefix?: string;
  readonly limit?: number;
}

export interface StickerLibraryStats {
  readonly count: number;
  readonly totalBytes: number;
}

export interface BlockAndRemoveStickerResult {
  readonly removed: boolean;
  readonly sticker: StickerRecord | null;
}

export interface LinkMessageMediaParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly hash: string;
  readonly createdAt?: number;
}

export interface GetMessageMediaParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex?: number;
}

export interface ListMessageMediaParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
}

export interface MessageMediaRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly hash: string;
  readonly createdAt: number;
  readonly media: MediaRecord | null;
}

export interface BudgetUsageSnapshot {
  readonly dayKey: string;
  readonly globalUsedTokens: number;
  readonly globalReservedTokens: number;
  readonly groupUsedTokens: number;
  readonly groupReservedTokens: number;
}

export interface BudgetGroupSummary {
  readonly groupKey: string;
  readonly usedTokens: number;
  readonly reservedTokens: number;
}

export interface BudgetDaySummary {
  readonly dayKey: string;
  readonly globalUsedTokens: number;
  readonly globalReservedTokens: number;
  readonly groups: readonly BudgetGroupSummary[];
}

export interface ReserveBudgetParams {
  readonly reservationId: string;
  readonly dayKey: string;
  readonly groupKey: string;
  readonly tokens: number;
  readonly globalLimit: number;
  readonly groupLimit: number | null;
  readonly timestamp: number;
  readonly instanceId?: string;
}

export interface ReconcileStaleBudgetParams {
  readonly staleBeforeTimestamp: number;
  readonly excludeInstanceId?: string;
  readonly timestamp: number;
}

export interface ReconcileStaleBudgetResult {
  readonly reconciledCount: number;
  readonly settledTokens: number;
  readonly reservationIds: readonly string[];
}

export interface ReserveBudgetResult {
  readonly reserved: boolean;
  readonly exhaustedScope?: 'global' | 'group' | 'both';
  readonly snapshot: BudgetUsageSnapshot;
}

export interface SettleBudgetParams {
  readonly reservationId: string;
  readonly actualTokens: number;
  readonly timestamp: number;
}

export type GroupStateSendabilityStatus = 'sendable' | 'muted' | 'removed';
export type GroupStateActivityOverride = 'quiet' | 'normal' | 'lively';

export interface GetGroupStateParams {
  readonly platform: Platform;
  readonly groupId: string;
}

export interface GroupStateRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly adminMuted: boolean;
  readonly sendabilityStatus: GroupStateSendabilityStatus;
  readonly lastSendabilityTimestamp: number | null;
  readonly activityOverride: GroupStateActivityOverride | null;
  readonly updatedAt: number;
}

export interface TryConsumeDailySendSlotParams {
  readonly dayKey: string;
  readonly limit: number;
  readonly timestamp: number;
  /** Number of platform sub-message slots to reserve atomically (defaults to 1). */
  readonly count?: number;
}

export interface TryConsumeDailySendSlotResult {
  readonly allowed: boolean;
  readonly sentCount: number;
}

export interface RefundDailySendSlotParams {
  readonly dayKey: string;
  readonly timestamp: number;
  /** Number of unconfirmed slots to refund (defaults to 1). */
  readonly count?: number;
}

export interface ExtensionApprovalRecord {
  readonly extensionId: string;
  readonly manifestHash: string;
  /** Unix epoch timestamp in milliseconds. */
  readonly approvedAt: number;
}

export interface RecordExtensionApprovalParams {
  readonly extensionId: string;
  readonly manifestHash: string;
  /** Unix epoch timestamp in milliseconds (defaults to current time). */
  readonly approvedAt?: number;
}

export interface Store {
  /** Idempotently inserts a chat message keyed by (platform, groupId, messageId). */
  insertMessage(message: ChatMessage): Promise<InsertMessageResult>;

  /** Writes a recall tombstone preserving message ID and clearing content. */
  recallMessage(params: RecallMessageParams): Promise<RecallMessageResult>;

  /** Updates message content if revision is strictly newer and message is not recalled. */
  updateMessage(params: UpdateMessageParams): Promise<UpdateMessageResult>;

  /**
   * Returns up to `limit` most recent messages for a group in chronological order
   * (oldest to newest within the returned window).
   */
  recentMessages(groupId: string, limit: number, platform?: Platform): Promise<ChatMessage[]>;

  /** Fetches a single message by (platform, groupId, messageId), or null if not found. */
  getMessage(params: GetMessageParams): Promise<ChatMessage | null>;

  /** Full-text search over message plain text (FTS5 trigram + short-term fallback). */
  searchText(query: string, options?: SearchTextOptions): Promise<ChatMessage[]>;

  /** Inserts or updates a media record keyed by content hash. */
  upsertMedia(media: UpsertMediaInput): Promise<MediaRecord>;

  /** Fetches a media record by content hash, or null if not found. */
  getMedia(hash: string): Promise<MediaRecord | null>;

  /** Links a chat message segment `(platform, groupId, messageId, segmentIndex)` to a media content hash. */
  linkMessageMedia?(params: LinkMessageMediaParams): Promise<void>;

  /** Looks up the linked media record for a message segment (or first image segment if `segmentIndex` is omitted). */
  getMessageMedia?(params: GetMessageMediaParams): Promise<MessageMediaRecord | null>;

  /** Lists all linked media records for a message ordered by `segmentIndex`. */
  listMessageMedia?(params: ListMessageMediaParams): Promise<readonly MessageMediaRecord[]>;

  /** Deletes a media record and its message links by content hash (used when cache cleanup evicts files). */
  deleteMedia?(hash: string): Promise<boolean>;

  /** Returns distinct message appearance count and distinct sender count from message_media. */
  getMediaAppearanceStats?(
    hash: string,
    options?: GetMediaAppearanceStatsOptions,
  ): Promise<MediaAppearanceStats>;

  /** Inserts or updates a collected sticker and records its group appearance. */
  upsertSticker?(input: UpsertStickerInput): Promise<StickerRecord>;

  /** Enriches classification, emotions, and caption on an existing non-tombstoned sticker without downgrading valid metadata. */
  enrichStickerMetadata?(input: EnrichStickerMetadataInput): Promise<StickerRecord | null>;

  /** Records a group appearance for an existing collected sticker. */
  addStickerGroup?(params: {
    readonly hash: string;
    readonly platform: Platform;
    readonly groupId: string;
    readonly timestamp?: number;
  }): Promise<void>;

  /** Fetches a collected sticker by hash, or null if not found. */
  getSticker?(hash: string): Promise<StickerRecord | null>;

  /** Lists collected stickers, optionally filtered by group scope or hash prefix. */
  listStickers?(options?: ListStickersOptions): Promise<readonly StickerRecord[]>;

  /** Returns global sticker count and total bytes. */
  getStickerLibraryStats?(): Promise<StickerLibraryStats>;

  /** Deletes evicted stickers by hash (does NOT tombstone them). */
  deleteStickers?(hashes: readonly string[]): Promise<number>;

  /** Updates lastUsedAt and increments useCount for a collected sticker. */
  markStickerUsed?(params: { readonly hash: string; readonly usedAt: number }): Promise<boolean>;

  /** Checks whether a sticker hash was explicitly removed and blocked from re-collection. */
  isStickerBlocked?(hash: string): Promise<boolean>;

  /** Removes a sticker from the library and records a tombstone blocking re-collection. */
  blockAndRemoveSticker?(params: {
    readonly hash: string;
    readonly removedAt: number;
    readonly reason?: string;
  }): Promise<BlockAndRemoveStickerResult>;

  /** Reads daily global and optional per-group token usage/reservation totals. */
  getBudgetUsage(dayKey: string, groupKey?: string): Promise<BudgetUsageSnapshot>;

  /** Returns full daily global and per-group budget usage summary. */
  getBudgetDaySummary(dayKey: string): Promise<BudgetDaySummary>;

  /** Atomically reserves global and per-group daily tokens without overselling. */
  reserveBudget(params: ReserveBudgetParams): Promise<ReserveBudgetResult>;

  /** Idempotently settles a previously reserved token entry with actual usage. */
  settleBudget(params: SettleBudgetParams): Promise<BudgetUsageSnapshot | null>;

  /** Settles stale abandoned reservations pessimistically by their reserved token amounts. */
  reconcileStaleBudgetReservations(
    params: ReconcileStaleBudgetParams,
  ): Promise<ReconcileStaleBudgetResult>;

  /** Reads persisted group-level operational state (admin mute, sendability, activity override). */
  getGroupState?(params: GetGroupStateParams): Promise<GroupStateRecord | null>;

  /** Persists group-level operational state so evicted sessions restore seamlessly. */
  upsertGroupState?(state: GroupStateRecord): Promise<void>;

  /** Reads total real send attempts recorded for `dayKey`. */
  getDailySendCount?(dayKey: string): Promise<number>;

  /** Atomically reserves 1 send slot under `limit` for `dayKey`. */
  tryConsumeDailySendSlot?(
    params: TryConsumeDailySendSlotParams,
  ): Promise<TryConsumeDailySendSlotResult>;

  /** Decrements `sent_count` for `dayKey` (used only when an unreached local dry-run is refunded). */
  refundDailySendSlot?(params: RefundDailySendSlotParams): Promise<void>;

  /** Idempotently records user approval for `(extensionId, manifestHash)`. */
  recordExtensionApproval?(params: RecordExtensionApprovalParams): Promise<ExtensionApprovalRecord>;

  /** Fetches a single extension approval record by `(extensionId, manifestHash)`, or null if absent. */
  getExtensionApproval?(
    extensionId: string,
    manifestHash: string,
  ): Promise<ExtensionApprovalRecord | null>;

  /** Lists extension approval records, optionally filtered by `extensionId`. */
  listExtensionApprovals?(extensionId?: string): Promise<readonly ExtensionApprovalRecord[]>;

  /** Revokes all approval records for `extensionId` and returns the number of rows removed. */
  revokeExtensionApprovals?(extensionId: string): Promise<number>;

  /** Closes underlying storage resources. */
  close(): Promise<void>;
}
