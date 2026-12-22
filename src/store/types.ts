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

export interface RecentMessagesInSessionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly limit: number;
  readonly sessionGeneration?: number;
}

export interface GetMessageInSessionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly sessionGeneration?: number;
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

export interface GetGroupSessionGenerationParams {
  readonly platform: Platform;
  readonly groupId: string;
}

export interface GroupSessionGenerationRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly generation: number;
  readonly lastResetMessageId: string | null;
  readonly updatedAt: number | null;
}

export interface ResetGroupSessionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly resetMessageId?: string;
  readonly updatedAt?: number;
}

export interface ResetGroupSessionResult {
  readonly platform: Platform;
  readonly groupId: string;
  readonly previousGeneration: number;
  readonly generation: number;
  readonly advanced: boolean;
  readonly lastResetMessageId: string | null;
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

/** Storage-layer hard cap for a group summary (product limit is lower). */
export const GROUP_SUMMARY_MAX_CHARS = 2000;

/** Storage-layer hard cap for a member note (product limit is lower). */
export const MEMBER_NOTE_MAX_CHARS = 1000;

/** Hours of hourly memory token usage kept on disk; older rows are pruned on write. */
export const MEMORY_USAGE_RETENTION_HOURS = 48;

export interface GetGroupSummaryParams {
  readonly platform: Platform;
  readonly groupId: string;
}

export interface GroupSummaryRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly summary: string;
  /** `messages.id` of the newest message already covered by `summary`. */
  readonly coveredUntilId: number;
  /** Unix epoch timestamp in milliseconds. */
  readonly updatedAt: number;
}

export interface UpsertGroupSummaryParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly summary: string;
  readonly coveredUntilId: number;
  /** Unix epoch timestamp in milliseconds (defaults to current time). */
  readonly updatedAt?: number;
}

export interface MemberNoteRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  readonly note: string;
  /** Unix epoch timestamp in milliseconds. */
  readonly updatedAt: number;
}

export interface UpsertMemberNoteParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  readonly note: string;
  /** Unix epoch timestamp in milliseconds (defaults to current time). */
  readonly updatedAt?: number;
}

export interface MemberRelationshipRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  /** Clamped familiarity score in [0, 1]. */
  readonly familiarityScore: number;
  readonly inboundInteractionCount: number;
  readonly outboundInteractionCount: number;
  readonly sharedTopicsCount: number;
  readonly lastInteractionAt: number;
  readonly updatedAt: number;
}

export interface GetMemberRelationshipParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
}

export interface UpsertMemberRelationshipParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  readonly familiarityScore: number;
  readonly inboundInteractionCount: number;
  readonly outboundInteractionCount: number;
  readonly sharedTopicsCount: number;
  readonly lastInteractionAt: number;
  readonly updatedAt: number;
}

export interface ListMemberRelationshipsParams {
  readonly platform: Platform;
  readonly groupId: string;
  /** When provided (including an empty list), only these user IDs are considered. */
  readonly userIds?: readonly string[];
}

export const REFLECTION_TRIGGER_REASONS = [
  'ignored_interjections',
  'topic_closed_speech',
  'repeated_errors',
] as const;
export type ReflectionTriggerReason = (typeof REFLECTION_TRIGGER_REASONS)[number];

export interface ReflectionRecord {
  readonly id: number;
  readonly platform: Platform;
  readonly groupId: string;
  readonly triggerReason: ReflectionTriggerReason;
  readonly suggestion: string;
  readonly expiresAt: number;
  readonly appliedCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface InsertReflectionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly triggerReason: ReflectionTriggerReason;
  readonly suggestion: string;
  readonly expiresAt: number;
  readonly appliedCount?: number;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}

export interface ListActiveReflectionsParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly nowMs: number;
  readonly limit?: number;
}

export interface IncrementReflectionAppliedCountParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly ids: readonly number[];
  readonly nowMs?: number;
}

export interface DeleteGroupReflectionsParams {
  readonly platform: Platform;
  readonly groupId: string;
}

/** Group-scoped memory read/list parameters, optionally narrowed to given user IDs. */
export interface MemoryGroupQueryParams {
  readonly platform: Platform;
  readonly groupId: string;
  /** When provided (including an empty list), only these user IDs are considered. */
  readonly userIds?: readonly string[];
}

export interface MemoryMemberParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
}

export interface MemoryOptOutRecord {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  /** Unix epoch timestamp in milliseconds. */
  readonly createdAt: number;
}

export interface ForgetMemberMemoryResult {
  /** Number of member notes deleted. */
  readonly deletedNotes: number;
}

export interface ClearGroupMemoryResult {
  /** Number of group summary rows deleted (0 or 1). */
  readonly deletedSummary: number;
  /** Number of member notes deleted for the group. */
  readonly deletedNotes: number;
}

/**
 * Clears one group's memory. When the group still has messages the store keeps an empty
 * tombstone summary whose `coveredUntilId` is the highest stored message ID, so a later
 * background job can never re-summarize history that was just forgotten.
 */
export interface ClearGroupMemoryParams extends GetGroupSummaryParams {
  /** Timestamp written to the tombstone row (defaults to `Date.now()`). */
  readonly clearedAt?: number;
}

export interface CountMessagesAfterOptions {
  /** When true, messages sent by the bot itself (`is_self = 1`) are not counted. */
  readonly excludeSelf?: boolean;
}

/** A stored chat message with its internal auto-increment row ID. */
export interface MessageWithId extends ChatMessage {
  /** `messages.id` (monotonic auto-increment). */
  readonly id: number;
}

export interface EmbeddingRecord {
  /** `embeddings.id` (monotonic auto-increment). */
  readonly id: number;
  readonly platform: Platform;
  readonly groupId: string;
  /** Lowercase hex SHA-256 digest of `content`. */
  readonly contentHash: string;
  readonly content: string;
  /** Decoded float32 vector, or null when the stored row has no vector blob. */
  readonly vector: Float32Array | null;
  readonly model: string | null;
  readonly dimensions: number | null;
  /** Unix epoch timestamp in milliseconds. */
  readonly createdAt: number;
  /** Unix epoch timestamp in milliseconds. */
  readonly updatedAt: number;
}

export interface UpsertEmbeddingParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly content: string;
  /** Vector encoded as little-endian float32 values into `vector_blob`. */
  readonly vector: Float32Array;
  readonly model?: string | null;
  /** Unix epoch timestamp in milliseconds. Defaults to current time on initial insert. */
  readonly createdAt?: number;
  /** Unix epoch timestamp in milliseconds. Defaults to current time. */
  readonly updatedAt?: number;
}

export interface GetEmbeddingParams {
  readonly platform: Platform;
  readonly groupId: string;
  /** Lowercase hex SHA-256 digest of the embedded content. */
  readonly contentHash: string;
}

export interface SearchEmbeddingsParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly queryVector: Float32Array;
  /** Maximum number of matches returned after cosine-similarity ranking (defaults to 20). */
  readonly limit?: number;
  /** Minimum cosine similarity in [-1, 1] (defaults to -1: no threshold). */
  readonly minSimilarity?: number;
  /**
   * Model filter: `undefined` disables filtering; `null` matches only rows with a NULL model;
   * a string matches only rows stored with that exact model.
   */
  readonly model?: string | null;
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

  recentMessagesInSession?(params: RecentMessagesInSessionParams): Promise<ChatMessage[]>;

  getMessageInSession?(params: GetMessageInSessionParams): Promise<ChatMessage | null>;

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

  getGroupSessionGeneration?(
    params: GetGroupSessionGenerationParams,
  ): Promise<GroupSessionGenerationRecord>;

  resetGroupSession?(params: ResetGroupSessionParams): Promise<ResetGroupSessionResult>;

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

  /** Reads the rolling summary for one group, or null when no summary exists. */
  getGroupSummary?(params: GetGroupSummaryParams): Promise<GroupSummaryRecord | null>;

  /** Inserts or replaces the rolling summary for one group and returns the stored record. */
  upsertGroupSummary?(params: UpsertGroupSummaryParams): Promise<GroupSummaryRecord>;

  /** Lists member notes for one group ordered by user ID, optionally filtered by `userIds`. */
  listMemberNotes?(params: MemoryGroupQueryParams): Promise<readonly MemberNoteRecord[]>;

  /**
   * Inserts or replaces the note for one member in one group and returns the stored record,
   * or null when the member has opted out of memory in that group (checked atomically).
   */
  upsertMemberNote?(params: UpsertMemberNoteParams): Promise<MemberNoteRecord | null>;

  /** Returns true when the member opted out of memory in that group. */
  isMemoryOptedOut?(params: MemoryMemberParams): Promise<boolean>;

  /** Lists opt-out records for one group ordered by user ID, optionally filtered by `userIds`. */
  listMemoryOptOuts?(params: MemoryGroupQueryParams): Promise<readonly MemoryOptOutRecord[]>;

  /**
   * Deletes the member's note and any group-scoped embedding for that note content, and
   * records the opt-out in one transaction.
   */
  forgetMemberMemory?(params: MemoryMemberParams): Promise<ForgetMemberMemoryResult>;

  /** Clears an opt-out record (the deleted note is not restored). Returns true when one existed. */
  rememberMember?(params: MemoryMemberParams): Promise<boolean>;

  /**
   * Deletes the group summary, all member notes and cached embeddings of the group in one
   * transaction (opt-outs stay). When the group still has messages an empty tombstone summary
   * keeps the covered watermark at the newest message ID so cleared history cannot be
   * summarized again.
   */
  clearGroupMemory?(params: ClearGroupMemoryParams): Promise<ClearGroupMemoryResult>;

  /**
   * Deletes member notes whose last activity is older than `cutoffMs`. Activity is the member's newest
   * message timestamp in that group, falling back to the note's `updated_at`. Returns rows deleted.
   */
  pruneExpiredMemberNotes?(cutoffMs: number): Promise<number>;

  /** Reads one per-group social relationship record, or null when absent. */
  getMemberRelationship?(
    params: GetMemberRelationshipParams,
  ): Promise<MemberRelationshipRecord | null>;

  /** Inserts or replaces one per-group social relationship record. */
  upsertMemberRelationship?(
    params: UpsertMemberRelationshipParams,
  ): Promise<MemberRelationshipRecord>;

  /** Lists per-group social relationship records, optionally filtered by `userIds`. */
  listMemberRelationships?(
    params: ListMemberRelationshipsParams,
  ): Promise<readonly MemberRelationshipRecord[]>;

  /** Deletes one per-group social relationship record and reports whether a row existed. */
  deleteMemberRelationship?(params: GetMemberRelationshipParams): Promise<boolean>;

  /** Inserts one time-limited behavior reflection suggestion for a group. */
  insertReflection?(params: InsertReflectionParams): Promise<ReflectionRecord>;

  /** Lists active (unexpired) reflection suggestions for one group, newest first. */
  listActiveReflections?(params: ListActiveReflectionsParams): Promise<ReflectionRecord[]>;

  /** Increments applied_count for active suggestions of one group and returns rows updated. */
  incrementReflectionAppliedCount?(params: IncrementReflectionAppliedCountParams): Promise<number>;

  /** Deletes expired reflection suggestions and returns rows deleted. */
  pruneExpiredReflections?(nowMs: number): Promise<number>;

  /** Deletes all reflection suggestions of one group and returns rows deleted. */
  deleteGroupReflections?(params: DeleteGroupReflectionsParams): Promise<number>;

  /** Adds hourly memory token usage (returns the accumulated total) and prunes old hourly rows. */
  addMemoryUsage?(hourStart: number, tokens: number): Promise<number>;

  /** Returns hourly memory token usage for `hourStart` (0 when absent). */
  getMemoryUsage?(hourStart: number): Promise<number>;

  /** Counts stored messages of a group with `messages.id > afterId`. */
  countMessagesAfter?(
    platform: Platform,
    groupId: string,
    afterId: number,
    options?: CountMessagesAfterOptions,
  ): Promise<number>;

  /** Lists stored messages of a group with `messages.id > afterId` in ascending ID order. */
  listMessagesAfter?(
    platform: Platform,
    groupId: string,
    afterId: number,
    limit: number,
  ): Promise<readonly MessageWithId[]>;

  /** Inserts or updates a group-scoped cached embedding keyed by the SHA-256 hash of `content`. */
  upsertEmbedding?(params: UpsertEmbeddingParams): Promise<EmbeddingRecord>;

  /** Fetches a group-scoped cached embedding by its SHA-256 content hash, or null when absent. */
  getEmbedding?(params: GetEmbeddingParams): Promise<EmbeddingRecord | null>;

  /** Ranks group-scoped embeddings by cosine similarity to `queryVector` and returns top-K. */
  searchEmbeddings?(params: SearchEmbeddingsParams): Promise<readonly EmbeddingRecord[]>;

  /** Closes underlying storage resources. */
  close(): Promise<void>;
}
