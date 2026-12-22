import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import {
  deserializeSegments,
  extractPlainText,
  isPlatform,
  normalizeChatSender,
  serializeSegments,
  type ChatMessage,
  type ChatSender,
  type Platform,
  type StickerSourceKind,
} from '../core/events.js';
import { DEFAULT_MIGRATIONS, runMigrations, type Migration } from './migrations.js';
import {
  GROUP_SUMMARY_MAX_CHARS,
  MEDIA_IMAGE_CATEGORIES,
  MEMBER_NOTE_MAX_CHARS,
  MEMORY_USAGE_RETENTION_HOURS,
  REFLECTION_TRIGGER_REASONS,
  STICKER_EMOTION_VOCABULARY,
  type BlockAndRemoveStickerResult,
  type BudgetDaySummary,
  type BudgetGroupSummary,
  type BudgetUsageSnapshot,
  type ClearGroupMemoryParams,
  type ClearGroupMemoryResult,
  type CountMessagesAfterOptions,
  type DeleteGroupReflectionsParams,
  type EmbeddingRecord,
  type EnrichStickerMetadataInput,
  type ExtensionApprovalRecord,
  type ForgetMemberMemoryResult,
  type GetEmbeddingParams,
  type GetGroupSessionGenerationParams,
  type GetGroupStateParams,
  type GetGroupSummaryParams,
  type GetMediaAppearanceStatsOptions,
  type GetMemberRelationshipParams,
  type GetMessageInSessionParams,
  type GetMessageMediaParams,
  type GetMessageParams,
  type GroupSessionGenerationRecord,
  type GroupStateActivityOverride,
  type GroupStateRecord,
  type GroupStateSendabilityStatus,
  type GroupSummaryRecord,
  type IncrementReflectionAppliedCountParams,
  type InsertMessageResult,
  type InsertReflectionParams,
  type LinkMessageMediaParams,
  type ListActiveReflectionsParams,
  type ListMemberRelationshipsParams,
  type ListMessageMediaParams,
  type ListStickersOptions,
  type MediaAppearanceStats,
  type MediaImageCategory,
  type MediaRecord,
  type MemberNoteRecord,
  type MemberRelationshipRecord,
  type MemoryGroupQueryParams,
  type MemoryMemberParams,
  type MemoryOptOutRecord,
  type MessageMediaRecord,
  type MessageWithId,
  type RecallMessageParams,
  type RecallMessageResult,
  type RecentMessagesInSessionParams,
  type ReconcileStaleBudgetParams,
  type ReconcileStaleBudgetResult,
  type ReflectionRecord,
  type ReflectionTriggerReason,
  type RecordExtensionApprovalParams,
  type RefundDailySendSlotParams,
  type ReserveBudgetParams,
  type ReserveBudgetResult,
  type ResetGroupSessionParams,
  type ResetGroupSessionResult,
  type SearchEmbeddingsParams,
  type SearchTextOptions,
  type SettleBudgetParams,
  type StickerLibraryStats,
  type StickerRecord,
  type Store,
  type TryConsumeDailySendSlotParams,
  type TryConsumeDailySendSlotResult,
  type UpdateMessageParams,
  type UpdateMessageResult,
  type UpsertEmbeddingParams,
  type UpsertGroupSummaryParams,
  type UpsertMediaInput,
  type UpsertMemberNoteParams,
  type UpsertMemberRelationshipParams,
  type UpsertStickerInput,
} from './types.js';

/**
 * node:sqlite stability notes (verified against official Node.js documentation):
 * - Node v24.23.0 (https://nodejs.org/docs/latest-v24.x/api/sqlite.html):
 *   Stability 1.2 (Release candidate since v24.15.0; unflagged since v22.13.0 / v23.4.0).
 *   Primary class name in Node 24 / @types/node@^24 is `DatabaseSync`.
 * - Node v26.14.0 (https://nodejs.org/docs/latest-v26.x/api/sqlite.html):
 *   Stability 1.2 (Release candidate since v25.7.0). `Database` is the newer name and
 *   `DatabaseSync` remains exported as a backward-compatible alias (DEP0210).
 * - FTS5 support is not guaranteed by the API documentation text; runtime support
 *   (including trigram tokenizer) is verified by `doctor` and by migration v2.
 */

export interface SqliteStoreOptions {
  /** SQLite file path or ':memory:'. */
  path: string;
  /** SQLite busy_timeout in milliseconds (default: 5000). */
  busyTimeoutMs?: number;
  /** Optional custom migration list (defaults to DEFAULT_MIGRATIONS). */
  migrations?: readonly Migration[];
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_SEARCH_LIMIT = 20;
const DEFAULT_EMBEDDING_SEARCH_LIMIT = 20;
const DEFAULT_EMBEDDING_MIN_SIMILARITY = -1;

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function asPromise<T>(fn: () => T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error: unknown) {
    return Promise.reject(toError(error));
  }
}

const HOUR_MS = 60 * 60 * 1000;

function requireMemoryKey(value: string, field: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a string`);
  }
  if (value.length === 0) {
    throw new RangeError(`${field} must not be empty`);
  }
  return value;
}

function requirePlatformValue(value: Platform, field: string): Platform {
  if (!isPlatform(value)) {
    throw new TypeError(`${field} must be a valid platform`);
  }
  return value;
}

function requireEmbeddingContentHash(value: string): string {
  if (typeof value !== 'string') {
    throw new TypeError('contentHash must be a string');
  }
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new RangeError('contentHash must be a 64-character lowercase SHA-256 hex digest');
  }
  return value;
}

function requireBoundedText(value: string, field: string, maxChars: number): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${field} must be a string`);
  }
  const length = Array.from(value).length;
  if (length > maxChars) {
    throw new RangeError(`${field} must be at most ${maxChars} characters, got ${length}`);
  }
  return value;
}

function requireSafeNonNegativeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer, got ${value}`);
  }
  return value;
}

function userFilterSql(userIds: readonly string[] | undefined): string {
  if (userIds === undefined) {
    return '';
  }
  const placeholders = userIds.map(() => '?').join(', ');
  return ` AND user_id IN (${placeholders})`;
}

function rowToGroupSummary(row: Record<string, SQLOutputValue>): GroupSummaryRecord {
  return {
    platform: requirePlatformColumn(row),
    groupId: requireString(row, 'group_id'),
    summary: requireString(row, 'summary'),
    coveredUntilId: requireNumber(row, 'covered_until_id'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

function rowToMemberNote(row: Record<string, SQLOutputValue>): MemberNoteRecord {
  return {
    platform: requirePlatformColumn(row),
    groupId: requireString(row, 'group_id'),
    userId: requireString(row, 'user_id'),
    note: requireString(row, 'note'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

function rowToMemoryOptOut(row: Record<string, SQLOutputValue>): MemoryOptOutRecord {
  return {
    platform: requirePlatformColumn(row),
    groupId: requireString(row, 'group_id'),
    userId: requireString(row, 'user_id'),
    createdAt: requireNumber(row, 'created_at'),
  };
}

function rowToReflectionRecord(row: Record<string, SQLOutputValue>): ReflectionRecord {
  return {
    id: requireNumber(row, 'id'),
    platform: requirePlatformColumn(row),
    groupId: requireString(row, 'group_id'),
    triggerReason: requireReflectionTriggerReason(requireString(row, 'trigger_reason')),
    suggestion: requireString(row, 'suggestion'),
    expiresAt: requireNumber(row, 'expires_at'),
    appliedCount: requireNumber(row, 'applied_count'),
    createdAt: requireNumber(row, 'created_at'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

function requireReflectionTriggerReason(value: string): ReflectionTriggerReason {
  if ((REFLECTION_TRIGGER_REASONS as readonly string[]).includes(value)) {
    return value as ReflectionTriggerReason;
  }
  throw new RangeError(`triggerReason must be one of ${REFLECTION_TRIGGER_REASONS.join(', ')}`);
}

function rowToMemberRelationship(row: Record<string, SQLOutputValue>): MemberRelationshipRecord {
  return {
    platform: requirePlatformColumn(row),
    groupId: requireString(row, 'group_id'),
    userId: requireString(row, 'user_id'),
    familiarityScore: requireNumber(row, 'familiarity_score'),
    inboundInteractionCount: requireNumber(row, 'inbound_interaction_count'),
    outboundInteractionCount: requireNumber(row, 'outbound_interaction_count'),
    sharedTopicsCount: requireNumber(row, 'shared_topics_count'),
    lastInteractionAt: requireNumber(row, 'last_interaction_at'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

function requireString(row: Record<string, SQLOutputValue>, field: string): string {
  const value = row[field];
  if (typeof value !== 'string') {
    throw new Error(`Expected string column "${field}", got ${typeof value}`);
  }
  return value;
}

function requirePlatformColumn(row: Record<string, SQLOutputValue>): Platform {
  const raw = requireString(row, 'platform');
  if (!isPlatform(raw)) {
    throw new Error(`Invalid platform stored in database: ${raw}`);
  }
  return raw;
}

function optionalString(row: Record<string, SQLOutputValue>, field: string): string | null {
  const value = row[field];
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new Error(`Expected nullable string column "${field}", got ${typeof value}`);
  }
  return value;
}

function requireNumber(row: Record<string, SQLOutputValue>, field: string): number {
  const value = row[field];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  throw new Error(`Expected numeric column "${field}", got ${typeof value}`);
}

function normalizeStoredPersonaVersion(
  isSelf: boolean,
  personaVersion: string | undefined,
): string | null {
  if (!isSelf || personaVersion === undefined) {
    return null;
  }
  const trimmed = personaVersion.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeExplicitSelfGeneration(
  isSelf: boolean,
  sessionGeneration: number | undefined,
): number | null {
  if (!isSelf || sessionGeneration === undefined) {
    return null;
  }
  return requireSafeNonNegativeInteger(sessionGeneration, 'sessionGeneration');
}

function normalizeOptionalResetMessageId(resetMessageId: string | undefined): string | null {
  if (resetMessageId === undefined) {
    return null;
  }
  const trimmed = resetMessageId.trim();
  if (trimmed.length === 0) {
    throw new RangeError('resetMessageId must be a non-empty string');
  }
  return trimmed;
}

function rowToChatMessage(row: Record<string, SQLOutputValue>): ChatMessage {
  const rawPlatform = requireString(row, 'platform');
  if (!isPlatform(rawPlatform)) {
    throw new Error(`Invalid platform stored in database: ${rawPlatform}`);
  }

  const card = optionalString(row, 'sender_card');
  const senderIsBotRaw = row['sender_is_bot'];
  const senderIsBot =
    typeof senderIsBotRaw === 'number'
      ? senderIsBotRaw !== 0
      : typeof senderIsBotRaw === 'bigint'
        ? senderIsBotRaw !== 0n
        : false;
  const sender: ChatSender = {
    userId: requireString(row, 'sender_id'),
    nickname: requireString(row, 'sender_name'),
    ...(card !== null ? { card } : {}),
    ...(senderIsBot ? { isBot: true } : {}),
  };

  const replyTo = optionalString(row, 'reply_to');
  const isSelfValue = requireNumber(row, 'is_self');
  const isSelf = isSelfValue !== 0;
  const personaVersion = normalizeStoredPersonaVersion(
    isSelf,
    optionalString(row, 'persona_version') ?? undefined,
  );
  const sessionGenerationRaw = row['session_generation'];
  const sessionGeneration =
    typeof sessionGenerationRaw === 'number' &&
    Number.isSafeInteger(sessionGenerationRaw) &&
    sessionGenerationRaw >= 0
      ? sessionGenerationRaw
      : typeof sessionGenerationRaw === 'bigint' &&
          sessionGenerationRaw >= 0n &&
          sessionGenerationRaw <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(sessionGenerationRaw)
        : 0;
  const revision = requireNumber(row, 'revision');
  const recalledValue = requireNumber(row, 'recalled');
  const recalled = recalledValue !== 0;
  const recalledAtRaw = row['recalled_at'];
  const recalledAt =
    typeof recalledAtRaw === 'number' && Number.isFinite(recalledAtRaw)
      ? recalledAtRaw
      : typeof recalledAtRaw === 'bigint'
        ? Number(recalledAtRaw)
        : undefined;
  const recalledBy = optionalString(row, 'recalled_by');

  return {
    platform: rawPlatform,
    groupId: requireString(row, 'group_id'),
    messageId: requireString(row, 'message_id'),
    sender,
    timestamp: requireNumber(row, 'timestamp'),
    segments: deserializeSegments(requireString(row, 'segments_json')),
    ...(replyTo !== null ? { replyToMessageId: replyTo } : {}),
    isSelf,
    ...(personaVersion !== null ? { personaVersion } : {}),
    ...(sessionGeneration > 0 ? { sessionGeneration } : {}),
    ...(revision > 1 || recalled ? { revision } : {}),
    ...(recalled ? { recalled: true } : {}),
    ...(recalled && recalledAt !== undefined ? { recalledAt } : {}),
    ...(recalled && recalledBy !== null ? { recalledBy } : {}),
  };
}

function normalizeStoredCategory(raw: string | null): MediaImageCategory | undefined {
  if (raw === null) {
    return undefined;
  }
  if (raw === 'unknown' || (MEDIA_IMAGE_CATEGORIES as readonly string[]).includes(raw)) {
    return raw as MediaImageCategory;
  }
  return 'unknown';
}

function parseEmotionsJson(raw: string | null): string[] | undefined {
  if (raw === null) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

function rowToMediaRecord(row: Record<string, SQLOutputValue>): MediaRecord {
  const category = normalizeStoredCategory(optionalString(row, 'category'));
  const emotions = parseEmotionsJson(optionalString(row, 'emotions_json'));
  const rawAttemptedAt = row['classification_attempted_at'];
  const classificationAttemptedAt =
    typeof rawAttemptedAt === 'number' && Number.isFinite(rawAttemptedAt)
      ? rawAttemptedAt
      : typeof rawAttemptedAt === 'bigint'
        ? Number(rawAttemptedAt)
        : undefined;
  return {
    hash: requireString(row, 'hash'),
    mime: requireString(row, 'mime'),
    size: requireNumber(row, 'size'),
    localPath: requireString(row, 'local_path'),
    caption: optionalString(row, 'caption'),
    captionModel: optionalString(row, 'caption_model'),
    ...(category !== undefined ? { category } : {}),
    ...(emotions !== undefined ? { emotions } : {}),
    ...(classificationAttemptedAt !== undefined ? { classificationAttemptedAt } : {}),
    createdAt: requireNumber(row, 'created_at'),
  };
}

function rowToStickerRecord(row: Record<string, SQLOutputValue>): StickerRecord {
  const rawPlatform = requireString(row, 'first_seen_platform');
  if (!isPlatform(rawPlatform)) {
    throw new Error(`Invalid platform stored in stickers: ${rawPlatform}`);
  }
  const rawSegType = requireString(row, 'segment_type');
  const segmentType: 'image' | 'sticker' = rawSegType === 'sticker' ? 'sticker' : 'image';
  const rawSourceKind = optionalString(row, 'source_kind');
  const sourceKind: StickerSourceKind | undefined =
    rawSourceKind === 'image_sticker' ||
    rawSourceKind === 'market_face' ||
    rawSourceKind === 'local'
      ? rawSourceKind
      : undefined;
  const rawWidth = row['width'];
  const width =
    typeof rawWidth === 'number' && Number.isFinite(rawWidth)
      ? rawWidth
      : typeof rawWidth === 'bigint'
        ? Number(rawWidth)
        : undefined;
  const rawHeight = row['height'];
  const height =
    typeof rawHeight === 'number' && Number.isFinite(rawHeight)
      ? rawHeight
      : typeof rawHeight === 'bigint'
        ? Number(rawHeight)
        : undefined;
  const rawLastUsedAt = row['last_used_at'];
  const lastUsedAt =
    typeof rawLastUsedAt === 'number' && Number.isFinite(rawLastUsedAt)
      ? rawLastUsedAt
      : typeof rawLastUsedAt === 'bigint'
        ? Number(rawLastUsedAt)
        : null;

  return {
    hash: requireString(row, 'hash'),
    mime: requireString(row, 'mime'),
    ext: requireString(row, 'ext'),
    size: requireNumber(row, 'size'),
    localPath: requireString(row, 'local_path'),
    caption: optionalString(row, 'caption'),
    category: normalizeStoredCategory(optionalString(row, 'category')) ?? 'unknown',
    emotions: parseEmotionsJson(optionalString(row, 'emotions_json')) ?? [],
    segmentType,
    ...(sourceKind !== undefined ? { sourceKind } : {}),
    isAnimated: requireNumber(row, 'is_animated') !== 0,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    firstSeenPlatform: rawPlatform,
    firstSeenGroupId: requireString(row, 'first_seen_group_id'),
    collectedAt: requireNumber(row, 'collected_at'),
    lastUsedAt,
    useCount: requireNumber(row, 'use_count'),
  };
}

function rowToMessageMediaRecord(row: Record<string, SQLOutputValue>): MessageMediaRecord {
  const rawPlatform = requireString(row, 'platform');
  if (!isPlatform(rawPlatform)) {
    throw new Error(`Invalid platform stored in message_media: ${rawPlatform}`);
  }
  const mediaHash = optionalString(row, 'm_hash');
  const mCategory =
    mediaHash !== null ? normalizeStoredCategory(optionalString(row, 'm_category')) : undefined;
  const mEmotions =
    mediaHash !== null ? parseEmotionsJson(optionalString(row, 'm_emotions_json')) : undefined;
  const rawMAttemptedAt = row['m_classification_attempted_at'];
  const mClassificationAttemptedAt =
    mediaHash !== null && typeof rawMAttemptedAt === 'number' && Number.isFinite(rawMAttemptedAt)
      ? rawMAttemptedAt
      : mediaHash !== null && typeof rawMAttemptedAt === 'bigint'
        ? Number(rawMAttemptedAt)
        : undefined;
  const media =
    mediaHash !== null
      ? {
          hash: mediaHash,
          mime: requireString(row, 'm_mime'),
          size: requireNumber(row, 'm_size'),
          localPath: requireString(row, 'm_local_path'),
          caption: optionalString(row, 'm_caption'),
          captionModel: optionalString(row, 'm_caption_model'),
          ...(mCategory !== undefined ? { category: mCategory } : {}),
          ...(mEmotions !== undefined ? { emotions: mEmotions } : {}),
          ...(mClassificationAttemptedAt !== undefined
            ? { classificationAttemptedAt: mClassificationAttemptedAt }
            : {}),
          createdAt: requireNumber(row, 'm_created_at'),
        }
      : null;

  return {
    platform: rawPlatform,
    groupId: requireString(row, 'group_id'),
    messageId: requireString(row, 'message_id'),
    segmentIndex: requireNumber(row, 'segment_index'),
    hash: requireString(row, 'hash'),
    createdAt: requireNumber(row, 'created_at'),
    media,
  };
}

const FLOAT32_BYTE_LENGTH = Float32Array.BYTES_PER_ELEMENT;

function encodeEmbeddingVector(vector: Float32Array): Buffer {
  const buffer = Buffer.allocUnsafe(vector.length * FLOAT32_BYTE_LENGTH);
  let offset = 0;
  for (const value of vector) {
    buffer.writeFloatLE(value, offset);
    offset += FLOAT32_BYTE_LENGTH;
  }
  return buffer;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) {
    return Number.NaN;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) {
    return Number.NaN;
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function decodeEmbeddingVector(raw: SQLOutputValue | undefined): Float32Array | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (!(raw instanceof Uint8Array)) {
    throw new Error(`Expected BLOB column "vector_blob", got ${typeof raw}`);
  }
  if (raw.byteLength % FLOAT32_BYTE_LENGTH !== 0) {
    throw new Error(`Invalid embeddings.vector_blob byte length: ${raw.byteLength}`);
  }
  const buffer = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const vector = new Float32Array(raw.byteLength / FLOAT32_BYTE_LENGTH);
  for (let index = 0; index < vector.length; index += 1) {
    vector[index] = buffer.readFloatLE(index * FLOAT32_BYTE_LENGTH);
  }
  return vector;
}

function rowToEmbeddingRecord(row: Record<string, SQLOutputValue>): EmbeddingRecord {
  const rawDimensions = row['dimensions'];
  return {
    id: requireNumber(row, 'id'),
    platform: requirePlatformColumn(row),
    groupId: requireString(row, 'group_id'),
    contentHash: requireString(row, 'content_hash'),
    content: requireString(row, 'content'),
    vector: decodeEmbeddingVector(row['vector_blob']),
    model: optionalString(row, 'model'),
    dimensions:
      rawDimensions === null || rawDimensions === undefined
        ? null
        : requireNumber(row, 'dimensions'),
    createdAt: requireNumber(row, 'created_at'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

function escapeFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHAR_GLOBAL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const msg = error.message.toLowerCase();
  if (
    msg.includes('database is locked') ||
    msg.includes('database table is locked') ||
    msg.includes('sqlite_busy')
  ) {
    return true;
  }
  if ('errcode' in error && (error.errcode === 5 || error.errcode === 6)) {
    return true;
  }
  return false;
}

function sleepSync(ms: number): void {
  if (ms <= 0) {
    return;
  }
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

function configureConnectionOnce(
  db: DatabaseSync,
  busyTimeoutMs: number,
  migrations: readonly Migration[],
): void {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  db.exec('PRAGMA foreign_keys = ON');

  const modeRow = db.prepare('PRAGMA journal_mode').get();
  const currentMode =
    typeof modeRow?.['journal_mode'] === 'string' ? modeRow['journal_mode'].toLowerCase() : '';
  if (currentMode !== 'wal' && currentMode !== 'memory') {
    db.exec('PRAGMA journal_mode = WAL');
  }

  db.exec('PRAGMA synchronous = NORMAL');

  db.function('unicode_includes', { deterministic: true }, (haystack, needle) => {
    if (typeof haystack !== 'string' || typeof needle !== 'string') {
      return 0;
    }
    return haystack.toLowerCase().includes(needle.toLowerCase()) ? 1 : 0;
  });

  runMigrations(db, migrations);
}

function openAndInitSync(options: SqliteStoreOptions, busyTimeoutMs: number): DatabaseSync {
  const migrations = options.migrations ?? DEFAULT_MIGRATIONS;
  const deadline = Date.now() + busyTimeoutMs;
  let attempt = 0;

  while (true) {
    const db = new DatabaseSync(options.path, { timeout: busyTimeoutMs });
    try {
      configureConnectionOnce(db, busyTimeoutMs, migrations);
      return db;
    } catch (error: unknown) {
      try {
        db.close();
      } catch {
        // Ignore cleanup close error after initialization failure.
      }
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      attempt += 1;
      const backoffMs = Math.min(50, 5 * attempt, Math.max(1, deadline - Date.now()));
      sleepSync(backoffMs);
    }
  }
}

async function openAndInitAsync(
  options: SqliteStoreOptions,
  busyTimeoutMs: number,
): Promise<DatabaseSync> {
  const migrations = options.migrations ?? DEFAULT_MIGRATIONS;
  const deadline = Date.now() + busyTimeoutMs;
  let attempt = 0;

  while (true) {
    const db = new DatabaseSync(options.path, { timeout: busyTimeoutMs });
    try {
      configureConnectionOnce(db, busyTimeoutMs, migrations);
      return db;
    } catch (error: unknown) {
      try {
        db.close();
      } catch {
        // Ignore cleanup close error after initialization failure.
      }
      if (!isSqliteBusyError(error) || Date.now() >= deadline) {
        throw error;
      }
      attempt += 1;
      const backoffMs = Math.min(50, 5 * attempt, Math.max(1, deadline - Date.now()));
      await delay(backoffMs);
    }
  }
}

function validateStoreOptions(options: SqliteStoreOptions): number {
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError(`busyTimeoutMs must be a non-negative integer, got: ${busyTimeoutMs}`);
  }

  if (options.path !== ':memory:' && !options.path.startsWith('file::memory:')) {
    mkdirSync(path.dirname(path.resolve(options.path)), { recursive: true });
  }

  return busyTimeoutMs;
}

const INTERNAL_CONSTRUCT = Symbol('SqliteStore.internal');

function safeIncrementRevision(revision: number): number {
  return revision < Number.MAX_SAFE_INTEGER ? revision + 1 : Number.MAX_SAFE_INTEGER;
}

function extractAuthoritativeReplyTo(
  segments: readonly { type: string; messageId?: string }[],
  fallbackReplyTo?: string,
): string | null {
  for (const segment of segments) {
    if (
      segment.type === 'reply' &&
      typeof segment.messageId === 'string' &&
      segment.messageId.length > 0
    ) {
      return segment.messageId;
    }
  }
  return fallbackReplyTo ?? null;
}

export class SqliteStore implements Store {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(options: SqliteStoreOptions, internal?: { token: symbol; db: DatabaseSync }) {
    if (internal?.token === INTERNAL_CONSTRUCT) {
      this.db = internal.db;
      return;
    }

    const busyTimeoutMs = validateStoreOptions(options);
    this.db = openAndInitSync(options, busyTimeoutMs);
  }

  static async open(options: SqliteStoreOptions): Promise<SqliteStore> {
    const busyTimeoutMs = validateStoreOptions(options);
    const db = await openAndInitAsync(options, busyTimeoutMs);
    return new SqliteStore(options, { token: INTERNAL_CONSTRUCT, db });
  }

  insertMessage(message: ChatMessage): Promise<InsertMessageResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const normalizedSender = normalizeChatSender(message.sender);
        const recalled = message.recalled === true;
        const segments = recalled ? [] : message.segments;
        const segmentsJson = serializeSegments(segments);
        const textPlain = recalled
          ? ''
          : extractPlainText(segments).replace(UNSAFE_CONTROL_CHAR_GLOBAL_PATTERN, '');
        const replyTo = recalled
          ? null
          : extractAuthoritativeReplyTo(segments, message.replyToMessageId);
        const revision = message.revision ?? 1;
        if (!Number.isSafeInteger(revision) || revision < 1) {
          throw new RangeError(`message.revision must be a safe integer >= 1, got: ${revision}`);
        }
        const personaVersion = normalizeStoredPersonaVersion(
          message.isSelf,
          message.personaVersion,
        );
        const currentGeneration = this.readCurrentGroupGeneration(
          message.platform,
          message.groupId,
        );
        const explicitSelfGeneration = normalizeExplicitSelfGeneration(
          message.isSelf,
          message.sessionGeneration,
        );
        const targetSessionGeneration = explicitSelfGeneration ?? currentGeneration;

        const existing = this.db
          .prepare(
            `
            SELECT revision, recalled, has_created, is_self, persona_version, session_generation
            FROM messages
            WHERE platform = ? AND group_id = ? AND message_id = ?
          `,
          )
          .get(message.platform, message.groupId, message.messageId);

        if (existing === undefined) {
          this.db
            .prepare(
              `
              INSERT INTO messages (
                platform,
                group_id,
                message_id,
                sender_id,
                sender_name,
                sender_card,
                sender_is_bot,
                timestamp,
                segments_json,
                text_plain,
                reply_to,
                is_self,
                persona_version,
                session_generation,
                revision,
                recalled,
                recalled_at,
                recalled_by,
                has_created
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
            `,
            )
            .run(
              message.platform,
              message.groupId,
              message.messageId,
              normalizedSender.userId,
              normalizedSender.nickname,
              normalizedSender.card ?? null,
              normalizedSender.isBot === true ? 1 : 0,
              message.timestamp,
              segmentsJson,
              textPlain,
              replyTo,
              message.isSelf ? 1 : 0,
              personaVersion,
              targetSessionGeneration,
              revision,
              recalled ? 1 : 0,
              recalled ? (message.recalledAt ?? message.timestamp) : null,
              recalled ? (message.recalledBy ?? null) : null,
            );

          return { inserted: true, status: 'inserted' };
        }

        const existingRevision = requireNumber(existing, 'revision');
        const existingRecalled = requireNumber(existing, 'recalled') !== 0;
        const existingHasCreated = requireNumber(existing, 'has_created') !== 0;
        const existingIsSelf = requireNumber(existing, 'is_self') !== 0;
        const existingPersonaVersion = normalizeStoredPersonaVersion(
          existingIsSelf,
          optionalString(existing, 'persona_version') ?? undefined,
        );
        const existingSessionGeneration = requireSafeNonNegativeInteger(
          requireNumber(existing, 'session_generation'),
          'session_generation',
        );
        const mergedPlaceholderGeneration =
          explicitSelfGeneration !== null
            ? Math.min(existingSessionGeneration, explicitSelfGeneration)
            : existingSessionGeneration;
        const loweredExistingSelfGeneration =
          existingIsSelf &&
          explicitSelfGeneration !== null &&
          explicitSelfGeneration < existingSessionGeneration
            ? explicitSelfGeneration
            : existingSessionGeneration;

        if (existingRecalled) {
          if (!existingHasCreated) {
            const mergedRevision = Math.max(existingRevision, safeIncrementRevision(revision));
            this.db
              .prepare(
                `
                UPDATE messages
                SET
                  sender_id = ?,
                  sender_name = ?,
                  sender_card = ?,
                  sender_is_bot = ?,
                  timestamp = ?,
                  is_self = ?,
                  persona_version = ?,
                  session_generation = ?,
                  revision = ?,
                  has_created = 1
                WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 1
              `,
              )
              .run(
                normalizedSender.userId,
                normalizedSender.nickname,
                normalizedSender.card ?? null,
                normalizedSender.isBot === true ? 1 : 0,
                message.timestamp,
                message.isSelf ? 1 : 0,
                personaVersion,
                mergedPlaceholderGeneration,
                mergedRevision,
                message.platform,
                message.groupId,
                message.messageId,
              );
          } else if (loweredExistingSelfGeneration < existingSessionGeneration) {
            this.db
              .prepare(
                `
                UPDATE messages
                SET session_generation = ?
                WHERE platform = ? AND group_id = ? AND message_id = ?
                  AND is_self = 1 AND session_generation > ?
              `,
              )
              .run(
                loweredExistingSelfGeneration,
                message.platform,
                message.groupId,
                message.messageId,
                loweredExistingSelfGeneration,
              );
          }
          return { inserted: false, status: 'duplicate' };
        }

        if (recalled) {
          const nextRevision = Math.max(existingRevision, revision);
          const recalledSessionGeneration = !existingHasCreated
            ? mergedPlaceholderGeneration
            : loweredExistingSelfGeneration;
          this.db
            .prepare(
              `
              UPDATE messages
              SET
                segments_json = '[]',
                text_plain = '',
                reply_to = NULL,
                session_generation = ?,
                recalled = 1,
                recalled_at = ?,
                recalled_by = ?,
                revision = ?,
                has_created = 1
              WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 0
            `,
            )
            .run(
              recalledSessionGeneration,
              message.recalledAt ?? message.timestamp,
              message.recalledBy ?? null,
              nextRevision,
              message.platform,
              message.groupId,
              message.messageId,
            );
          return { inserted: false, status: 'duplicate' };
        }

        if (!existingHasCreated) {
          if (revision > existingRevision) {
            this.db
              .prepare(
                `
                UPDATE messages
                SET
                  sender_id = ?,
                  sender_name = ?,
                  sender_card = ?,
                  sender_is_bot = ?,
                  timestamp = ?,
                  segments_json = ?,
                  text_plain = ?,
                  reply_to = ?,
                  is_self = ?,
                  persona_version = ?,
                  session_generation = ?,
                  revision = ?,
                  has_created = 1
                WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 0
              `,
              )
              .run(
                normalizedSender.userId,
                normalizedSender.nickname,
                normalizedSender.card ?? null,
                normalizedSender.isBot === true ? 1 : 0,
                message.timestamp,
                segmentsJson,
                textPlain,
                replyTo,
                message.isSelf ? 1 : 0,
                personaVersion,
                mergedPlaceholderGeneration,
                revision,
                message.platform,
                message.groupId,
                message.messageId,
              );
          } else {
            this.db
              .prepare(
                `
                UPDATE messages
                SET
                  sender_id = ?,
                  sender_name = ?,
                  sender_card = ?,
                  sender_is_bot = ?,
                  timestamp = ?,
                  is_self = ?,
                  persona_version = ?,
                  session_generation = ?,
                  has_created = 1
                WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 0
              `,
              )
              .run(
                normalizedSender.userId,
                normalizedSender.nickname,
                normalizedSender.card ?? null,
                normalizedSender.isBot === true ? 1 : 0,
                message.timestamp,
                message.isSelf ? 1 : 0,
                personaVersion,
                mergedPlaceholderGeneration,
                message.platform,
                message.groupId,
                message.messageId,
              );
          }
          return { inserted: true, status: 'inserted' };
        }

        if (revision > existingRevision) {
          const mergedPersonaVersion = existingIsSelf
            ? (existingPersonaVersion ?? personaVersion)
            : null;
          this.db
            .prepare(
              `
              UPDATE messages
              SET
                segments_json = ?,
                text_plain = ?,
                reply_to = ?,
                revision = ?,
                persona_version = ?,
                session_generation = ?
              WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 0
            `,
            )
            .run(
              segmentsJson,
              textPlain,
              replyTo,
              revision,
              mergedPersonaVersion,
              loweredExistingSelfGeneration,
              message.platform,
              message.groupId,
              message.messageId,
            );
          return { inserted: false, status: 'duplicate', updated: true, revision };
        }

        const nextDuplicatePersonaVersion =
          existingIsSelf && existingPersonaVersion === null && personaVersion !== null
            ? personaVersion
            : existingPersonaVersion;
        if (
          existingIsSelf &&
          (nextDuplicatePersonaVersion !== existingPersonaVersion ||
            loweredExistingSelfGeneration < existingSessionGeneration)
        ) {
          this.db
            .prepare(
              `
              UPDATE messages
              SET persona_version = ?, session_generation = ?
              WHERE platform = ? AND group_id = ? AND message_id = ?
                AND is_self = 1 AND recalled = 0
            `,
            )
            .run(
              nextDuplicatePersonaVersion,
              loweredExistingSelfGeneration,
              message.platform,
              message.groupId,
              message.messageId,
            );
        }

        return { inserted: false, status: 'duplicate' };
      }),
    );
  }

  recallMessage(params: RecallMessageParams): Promise<RecallMessageResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const recalledAt = params.recalledAt ?? Date.now();
        const existing = this.db
          .prepare(
            `
            SELECT recalled, revision
            FROM messages
            WHERE platform = ? AND group_id = ? AND message_id = ?
          `,
          )
          .get(params.platform, params.groupId, params.messageId);

        if (existing === undefined) {
          const currentGeneration = this.readCurrentGroupGeneration(
            params.platform,
            params.groupId,
          );
          this.db
            .prepare(
              `
              INSERT INTO messages (
                platform,
                group_id,
                message_id,
                sender_id,
                sender_name,
                sender_card,
                timestamp,
                segments_json,
                text_plain,
                reply_to,
                is_self,
                session_generation,
                revision,
                recalled,
                recalled_at,
                recalled_by,
                has_created
              ) VALUES (?, ?, ?, '', '', NULL, ?, '[]', '', NULL, 0, ?, 2, 1, ?, ?, 0)
            `,
            )
            .run(
              params.platform,
              params.groupId,
              params.messageId,
              recalledAt,
              currentGeneration,
              recalledAt,
              params.operatorId ?? null,
            );
          return { status: 'recalled', recalled: true };
        }

        if (requireNumber(existing, 'recalled') !== 0) {
          return { status: 'already_recalled', recalled: true };
        }

        const currentRevision = requireNumber(existing, 'revision');
        const nextRevision = safeIncrementRevision(currentRevision);

        this.db
          .prepare(
            `
            UPDATE messages
            SET
              segments_json = '[]',
              text_plain = '',
              reply_to = NULL,
              recalled = 1,
              recalled_at = ?,
              recalled_by = ?,
              revision = ?
            WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 0
          `,
          )
          .run(
            recalledAt,
            params.operatorId ?? null,
            nextRevision,
            params.platform,
            params.groupId,
            params.messageId,
          );

        return { status: 'recalled', recalled: true };
      }),
    );
  }

  updateMessage(params: UpdateMessageParams): Promise<UpdateMessageResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (!Number.isSafeInteger(params.revision) || params.revision < 1) {
          throw new RangeError(`revision must be a safe integer >= 1, got: ${params.revision}`);
        }

        const segmentsJson = serializeSegments(params.segments);
        const textPlain = extractPlainText(params.segments).replace(
          UNSAFE_CONTROL_CHAR_GLOBAL_PATTERN,
          '',
        );
        const replyTo = extractAuthoritativeReplyTo(params.segments);

        const existing = this.db
          .prepare(
            `
            SELECT revision, recalled
            FROM messages
            WHERE platform = ? AND group_id = ? AND message_id = ?
          `,
          )
          .get(params.platform, params.groupId, params.messageId);

        if (existing === undefined) {
          const currentGeneration = this.readCurrentGroupGeneration(
            params.platform,
            params.groupId,
          );
          this.db
            .prepare(
              `
              INSERT INTO messages (
                platform,
                group_id,
                message_id,
                sender_id,
                sender_name,
                sender_card,
                timestamp,
                segments_json,
                text_plain,
                reply_to,
                is_self,
                session_generation,
                revision,
                recalled,
                recalled_at,
                recalled_by,
                has_created
              ) VALUES (?, ?, ?, '', '', NULL, ?, ?, ?, ?, 0, ?, ?, 0, NULL, NULL, 0)
            `,
            )
            .run(
              params.platform,
              params.groupId,
              params.messageId,
              params.timestamp ?? Date.now(),
              segmentsJson,
              textPlain,
              replyTo,
              currentGeneration,
              params.revision,
            );
          return { status: 'updated', updated: true, revision: params.revision };
        }

        const currentRevision = requireNumber(existing, 'revision');
        if (requireNumber(existing, 'recalled') !== 0) {
          return { status: 'recalled', updated: false, revision: currentRevision };
        }

        if (params.revision <= currentRevision) {
          return { status: 'stale_revision', updated: false, revision: currentRevision };
        }

        this.db
          .prepare(
            `
            UPDATE messages
            SET
              segments_json = ?,
              text_plain = ?,
              reply_to = ?,
              revision = ?
            WHERE platform = ? AND group_id = ? AND message_id = ? AND recalled = 0
          `,
          )
          .run(
            segmentsJson,
            textPlain,
            replyTo,
            params.revision,
            params.platform,
            params.groupId,
            params.messageId,
          );

        return { status: 'updated', updated: true, revision: params.revision };
      }),
    );
  }

  recentMessages(groupId: string, limit: number, platform?: Platform): Promise<ChatMessage[]> {
    return asPromise(() => {
      this.assertOpen();
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError(`limit must be a non-negative integer, got: ${limit}`);
      }
      if (limit === 0) {
        return [];
      }

      const rows =
        platform !== undefined
          ? this.db
              .prepare(
                `
                SELECT
                  platform, group_id, message_id, sender_id, sender_name, sender_card, sender_is_bot,
                  timestamp, segments_json, reply_to, is_self, persona_version, session_generation,
                  revision, recalled, recalled_at, recalled_by
                FROM messages
                WHERE group_id = ? AND platform = ?
                ORDER BY timestamp DESC, id DESC
                LIMIT ?
              `,
              )
              .all(groupId, platform, limit)
          : this.db
              .prepare(
                `
                SELECT
                  platform, group_id, message_id, sender_id, sender_name, sender_card, sender_is_bot,
                  timestamp, segments_json, reply_to, is_self, persona_version, session_generation,
                  revision, recalled, recalled_at, recalled_by
                FROM messages
                WHERE group_id = ?
                ORDER BY timestamp DESC, id DESC
                LIMIT ?
              `,
              )
              .all(groupId, limit);

      return rows.map((row) => rowToChatMessage(row)).reverse();
    });
  }

  getMessage(params: GetMessageParams): Promise<ChatMessage | null> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT
            platform, group_id, message_id, sender_id, sender_name, sender_card, sender_is_bot,
            timestamp, segments_json, reply_to, is_self, persona_version, session_generation,
            revision, recalled, recalled_at, recalled_by
          FROM messages
          WHERE platform = ? AND group_id = ? AND message_id = ?
        `,
        )
        .get(params.platform, params.groupId, params.messageId);

      return row !== undefined ? rowToChatMessage(row) : null;
    });
  }

  recentMessagesInSession(params: RecentMessagesInSessionParams): Promise<ChatMessage[]> {
    return asPromise(() => {
      this.assertOpen();
      if (!Number.isInteger(params.limit) || params.limit < 0) {
        throw new RangeError(`limit must be a non-negative integer, got: ${params.limit}`);
      }
      const targetGeneration =
        params.sessionGeneration !== undefined
          ? requireSafeNonNegativeInteger(params.sessionGeneration, 'sessionGeneration')
          : this.readCurrentGroupGeneration(params.platform, params.groupId);
      if (params.limit === 0) {
        return [];
      }
      const rows = this.db
        .prepare(
          `
          SELECT
            platform, group_id, message_id, sender_id, sender_name, sender_card, sender_is_bot,
            timestamp, segments_json, reply_to, is_self, persona_version, session_generation,
            revision, recalled, recalled_at, recalled_by
          FROM messages
          WHERE platform = ? AND group_id = ? AND session_generation = ?
          ORDER BY timestamp DESC, id DESC
          LIMIT ?
        `,
        )
        .all(params.platform, params.groupId, targetGeneration, params.limit);
      return rows.map((row) => rowToChatMessage(row)).reverse();
    });
  }

  getMessageInSession(params: GetMessageInSessionParams): Promise<ChatMessage | null> {
    return asPromise(() => {
      this.assertOpen();
      const targetGeneration =
        params.sessionGeneration !== undefined
          ? requireSafeNonNegativeInteger(params.sessionGeneration, 'sessionGeneration')
          : this.readCurrentGroupGeneration(params.platform, params.groupId);
      const row = this.db
        .prepare(
          `
          SELECT
            platform, group_id, message_id, sender_id, sender_name, sender_card, sender_is_bot,
            timestamp, segments_json, reply_to, is_self, persona_version, session_generation,
            revision, recalled, recalled_at, recalled_by
          FROM messages
          WHERE platform = ? AND group_id = ? AND message_id = ? AND session_generation = ?
        `,
        )
        .get(params.platform, params.groupId, params.messageId, targetGeneration);
      return row !== undefined ? rowToChatMessage(row) : null;
    });
  }

  searchText(query: string, options: SearchTextOptions = {}): Promise<ChatMessage[]> {
    return asPromise(() => {
      this.assertOpen();
      const limit = options.limit ?? DEFAULT_SEARCH_LIMIT;
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError(`limit must be a non-negative integer, got: ${limit}`);
      }
      if (limit === 0) {
        return [];
      }

      if (UNSAFE_CONTROL_CHAR_PATTERN.test(query)) {
        return [];
      }

      const terms = query
        .trim()
        .split(/\s+/)
        .filter((term) => term.length > 0);
      if (terms.length === 0) {
        return [];
      }

      const ftsTerms = terms.filter((term) => Array.from(term).length >= 3);
      const shortTerms = terms.filter((term) => Array.from(term).length < 3);

      const whereClauses: string[] = [];
      const params: SQLInputValue[] = [];

      let fromClause = 'FROM messages m';
      let orderByClause = 'ORDER BY m.timestamp DESC, m.id DESC';

      if (ftsTerms.length > 0) {
        fromClause = 'FROM messages m JOIN messages_fts ON messages_fts.rowid = m.id';
        whereClauses.push('messages_fts MATCH ?');
        params.push(ftsTerms.map(escapeFtsTerm).join(' '));
        orderByClause = 'ORDER BY bm25(messages_fts), m.timestamp DESC, m.id DESC';
      }

      for (const shortTerm of shortTerms) {
        whereClauses.push('unicode_includes(m.text_plain, ?) = 1');
        params.push(shortTerm);
      }

      if (options.groupId !== undefined) {
        whereClauses.push('m.group_id = ?');
        params.push(options.groupId);
      }

      if (options.platform !== undefined) {
        whereClauses.push('m.platform = ?');
        params.push(options.platform);
      }

      params.push(limit);

      const sql = `
        SELECT
          m.platform, m.group_id, m.message_id, m.sender_id, m.sender_name, m.sender_card, m.sender_is_bot,
          m.timestamp, m.segments_json, m.reply_to, m.is_self, m.persona_version, m.session_generation,
          m.revision, m.recalled, m.recalled_at, m.recalled_by
        ${fromClause}
        WHERE ${whereClauses.join(' AND ')}
        ${orderByClause}
        LIMIT ?
      `;

      const rows = this.db.prepare(sql).all(...params);
      return rows.map((row) => rowToChatMessage(row));
    });
  }

  upsertMedia(media: UpsertMediaInput): Promise<MediaRecord> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const createdAt = media.createdAt ?? Date.now();
        const hasCaption = media.caption !== undefined;
        const hasCaptionModel = media.captionModel !== undefined;
        const hasCategory = media.category !== undefined;
        const hasEmotions = media.emotions !== undefined;
        const hasClassificationAttemptedAt = media.classificationAttemptedAt !== undefined;
        const emotionsJson =
          media.emotions === undefined
            ? null
            : media.emotions === null
              ? null
              : JSON.stringify(media.emotions);

        this.db
          .prepare(
            `
            INSERT INTO media (
              hash, mime, size, local_path, caption, caption_model, category, emotions_json,
              classification_attempted_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(hash) DO UPDATE SET
              mime = excluded.mime,
              size = excluded.size,
              local_path = excluded.local_path,
              caption = CASE WHEN ? = 1 THEN excluded.caption ELSE media.caption END,
              caption_model = CASE WHEN ? = 1 THEN excluded.caption_model ELSE media.caption_model END,
              category = CASE WHEN ? = 1 THEN excluded.category ELSE media.category END,
              emotions_json = CASE WHEN ? = 1 THEN excluded.emotions_json ELSE media.emotions_json END,
              classification_attempted_at = CASE
                WHEN ? = 1 THEN excluded.classification_attempted_at
                ELSE media.classification_attempted_at
              END
          `,
          )
          .run(
            media.hash,
            media.mime,
            media.size,
            media.localPath,
            media.caption ?? null,
            media.captionModel ?? null,
            media.category ?? null,
            emotionsJson,
            media.classificationAttemptedAt ?? null,
            createdAt,
            hasCaption ? 1 : 0,
            hasCaptionModel ? 1 : 0,
            hasCategory ? 1 : 0,
            hasEmotions ? 1 : 0,
            hasClassificationAttemptedAt ? 1 : 0,
          );

        const row = this.db
          .prepare(
            `
            SELECT
              hash, mime, size, local_path, caption, caption_model, category, emotions_json,
              classification_attempted_at, created_at
            FROM media
            WHERE hash = ?
          `,
          )
          .get(media.hash);

        if (row === undefined) {
          throw new Error(`Failed to read back upserted media record: ${media.hash}`);
        }
        return rowToMediaRecord(row);
      }),
    );
  }

  getMedia(hash: string): Promise<MediaRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT
            hash, mime, size, local_path, caption, caption_model, category, emotions_json,
            classification_attempted_at, created_at
          FROM media
          WHERE hash = ?
        `,
        )
        .get(hash);

      return row !== undefined ? rowToMediaRecord(row) : null;
    });
  }

  upsertEmbedding(params: UpsertEmbeddingParams): Promise<EmbeddingRecord> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = requirePlatformValue(params.platform, 'platform');
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const content = requireMemoryKey(params.content, 'content');
        if (!(params.vector instanceof Float32Array)) {
          throw new TypeError('vector must be a Float32Array');
        }
        const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
        const vectorBlob = encodeEmbeddingVector(params.vector);
        const now = Date.now();
        const createdAt =
          params.createdAt === undefined
            ? now
            : requireSafeNonNegativeInteger(params.createdAt, 'createdAt');
        const updatedAt =
          params.updatedAt === undefined
            ? now
            : requireSafeNonNegativeInteger(params.updatedAt, 'updatedAt');

        this.db
          .prepare(
            `
            INSERT INTO embeddings (
              platform, group_id, content_hash, content, vector_blob, model, dimensions,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(platform, group_id, content_hash) DO UPDATE SET
              content = excluded.content,
              vector_blob = excluded.vector_blob,
              model = excluded.model,
              dimensions = excluded.dimensions,
              updated_at = excluded.updated_at
          `,
          )
          .run(
            platform,
            groupId,
            contentHash,
            content,
            vectorBlob,
            params.model ?? null,
            params.vector.length,
            createdAt,
            updatedAt,
          );

        const row = this.db
          .prepare(
            `
            SELECT
              id, platform, group_id, content_hash, content, vector_blob, model, dimensions,
              created_at, updated_at
            FROM embeddings
            WHERE platform = ? AND group_id = ? AND content_hash = ?
          `,
          )
          .get(platform, groupId, contentHash);
        if (row === undefined) {
          throw new Error(`Failed to read back upserted embedding record: ${contentHash}`);
        }
        return rowToEmbeddingRecord(row);
      }),
    );
  }

  getEmbedding(params: GetEmbeddingParams): Promise<EmbeddingRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      const contentHash = requireEmbeddingContentHash(params.contentHash);
      const row = this.db
        .prepare(
          `
          SELECT
            id, platform, group_id, content_hash, content, vector_blob, model, dimensions,
            created_at, updated_at
          FROM embeddings
          WHERE platform = ? AND group_id = ? AND content_hash = ?
        `,
        )
        .get(platform, groupId, contentHash);
      return row !== undefined ? rowToEmbeddingRecord(row) : null;
    });
  }

  searchEmbeddings(params: SearchEmbeddingsParams): Promise<readonly EmbeddingRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      if (!(params.queryVector instanceof Float32Array)) {
        throw new TypeError('queryVector must be a Float32Array');
      }
      const limit = params.limit ?? DEFAULT_EMBEDDING_SEARCH_LIMIT;
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError(`limit must be a non-negative integer, got: ${limit}`);
      }
      const minSimilarity = params.minSimilarity ?? DEFAULT_EMBEDDING_MIN_SIMILARITY;
      if (
        typeof minSimilarity !== 'number' ||
        !Number.isFinite(minSimilarity) ||
        minSimilarity < -1 ||
        minSimilarity > 1
      ) {
        throw new RangeError(
          `minSimilarity must be a finite number in [-1, 1], got: ${String(minSimilarity)}`,
        );
      }
      if (params.model !== undefined && params.model !== null && typeof params.model !== 'string') {
        throw new TypeError('model must be a string or null when provided');
      }
      if (limit === 0 || params.queryVector.length === 0) {
        return [];
      }

      const hasModelFilter = params.model !== undefined;
      const modelFilterSql =
        params.model === null ? ' AND model IS NULL' : hasModelFilter ? ' AND model = ?' : '';
      const modelFilterParams = hasModelFilter && params.model !== null ? [params.model] : [];
      const rows = this.db
        .prepare(
          `
          SELECT
            id, platform, group_id, content_hash, content, vector_blob, model, dimensions,
            created_at, updated_at
          FROM embeddings
          WHERE platform = ? AND group_id = ?${modelFilterSql}
          ORDER BY updated_at DESC, id DESC
        `,
        )
        .all(platform, groupId, ...modelFilterParams);

      const scored: { readonly record: EmbeddingRecord; readonly similarity: number }[] = [];
      for (const row of rows) {
        const record = rowToEmbeddingRecord(row);
        const vector = record.vector;
        if (vector === null || vector.length !== params.queryVector.length) {
          continue;
        }
        const similarity = cosineSimilarity(params.queryVector, vector);
        if (!Number.isFinite(similarity) || similarity < minSimilarity) {
          continue;
        }
        scored.push({ record, similarity });
      }
      scored.sort(
        (left, right) =>
          right.similarity - left.similarity ||
          right.record.updatedAt - left.record.updatedAt ||
          right.record.id - left.record.id,
      );
      return scored.slice(0, limit).map((entry) => entry.record);
    });
  }

  linkMessageMedia(params: LinkMessageMediaParams): Promise<void> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (!Number.isSafeInteger(params.segmentIndex) || params.segmentIndex < 0) {
          throw new RangeError(
            `segmentIndex must be a non-negative integer, got: ${params.segmentIndex}`,
          );
        }
        const createdAt = params.createdAt ?? Date.now();
        this.db
          .prepare(
            `
            INSERT INTO message_media (
              platform, group_id, message_id, segment_index, hash, created_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(platform, group_id, message_id, segment_index) DO UPDATE SET
              hash = excluded.hash
          `,
          )
          .run(
            params.platform,
            params.groupId,
            params.messageId,
            params.segmentIndex,
            params.hash,
            createdAt,
          );
      }),
    );
  }

  getMessageMedia(params: GetMessageMediaParams): Promise<MessageMediaRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      if (params.segmentIndex !== undefined) {
        if (!Number.isSafeInteger(params.segmentIndex) || params.segmentIndex < 0) {
          throw new RangeError(
            `segmentIndex must be a non-negative integer, got: ${params.segmentIndex}`,
          );
        }
        const row = this.db
          .prepare(
            `
            SELECT
              mm.platform, mm.group_id, mm.message_id, mm.segment_index, mm.hash, mm.created_at,
              m.hash AS m_hash, m.mime AS m_mime, m.size AS m_size, m.local_path AS m_local_path,
              m.caption AS m_caption, m.caption_model AS m_caption_model,
              m.category AS m_category, m.emotions_json AS m_emotions_json,
              m.classification_attempted_at AS m_classification_attempted_at,
              m.created_at AS m_created_at
            FROM message_media mm
            LEFT JOIN media m ON m.hash = mm.hash
            WHERE mm.platform = ? AND mm.group_id = ? AND mm.message_id = ? AND mm.segment_index = ?
          `,
          )
          .get(params.platform, params.groupId, params.messageId, params.segmentIndex);

        return row !== undefined ? rowToMessageMediaRecord(row) : null;
      }

      const row = this.db
        .prepare(
          `
          SELECT
            mm.platform, mm.group_id, mm.message_id, mm.segment_index, mm.hash, mm.created_at,
            m.hash AS m_hash, m.mime AS m_mime, m.size AS m_size, m.local_path AS m_local_path,
            m.caption AS m_caption, m.caption_model AS m_caption_model,
            m.category AS m_category, m.emotions_json AS m_emotions_json,
            m.classification_attempted_at AS m_classification_attempted_at,
            m.created_at AS m_created_at
          FROM message_media mm
          LEFT JOIN media m ON m.hash = mm.hash
          WHERE mm.platform = ? AND mm.group_id = ? AND mm.message_id = ?
          ORDER BY mm.segment_index ASC
          LIMIT 1
        `,
        )
        .get(params.platform, params.groupId, params.messageId);

      return row !== undefined ? rowToMessageMediaRecord(row) : null;
    });
  }

  listMessageMedia(params: ListMessageMediaParams): Promise<readonly MessageMediaRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const rows = this.db
        .prepare(
          `
          SELECT
            mm.platform, mm.group_id, mm.message_id, mm.segment_index, mm.hash, mm.created_at,
            m.hash AS m_hash, m.mime AS m_mime, m.size AS m_size, m.local_path AS m_local_path,
            m.caption AS m_caption, m.caption_model AS m_caption_model,
            m.category AS m_category, m.emotions_json AS m_emotions_json,
            m.classification_attempted_at AS m_classification_attempted_at,
            m.created_at AS m_created_at
          FROM message_media mm
          LEFT JOIN media m ON m.hash = mm.hash
          WHERE mm.platform = ? AND mm.group_id = ? AND mm.message_id = ?
          ORDER BY mm.segment_index ASC
        `,
        )
        .all(params.platform, params.groupId, params.messageId);

      return rows.map((row) => rowToMessageMediaRecord(row));
    });
  }

  deleteMedia(hash: string): Promise<boolean> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        this.db.prepare('DELETE FROM message_media WHERE hash = ?').run(hash);
        const res = this.db.prepare('DELETE FROM media WHERE hash = ?').run(hash);
        return res.changes > 0;
      }),
    );
  }

  getMediaAppearanceStats(
    hash: string,
    options?: GetMediaAppearanceStatsOptions,
  ): Promise<MediaAppearanceStats> {
    return asPromise(() => {
      this.assertOpen();
      const excludeBotsAndSelf = options?.excludeBotsAndSelf ?? true;
      const excludeSenders = new Set(
        (options?.excludeSenderIds ?? []).filter((id) => id.length > 0),
      );
      const botFilterClause = excludeBotsAndSelf ? 'AND m.is_self = 0 AND m.sender_is_bot = 0' : '';

      const rows = this.db
        .prepare(
          `
          SELECT mm.platform, mm.group_id, mm.message_id, m.sender_id
          FROM message_media mm
          JOIN messages m
            ON m.platform = mm.platform
           AND m.group_id = mm.group_id
           AND m.message_id = mm.message_id
          WHERE mm.hash = ?
            ${botFilterClause}
          GROUP BY mm.platform, mm.group_id, mm.message_id
        `,
        )
        .all(hash);

      let appearanceCount = 0;
      const distinctSenders = new Set<string>();
      for (const row of rows) {
        const senderId = requireString(row, 'sender_id');
        if (excludeSenders.has(senderId)) {
          continue;
        }
        appearanceCount += 1;
        distinctSenders.add(senderId);
      }

      return {
        appearanceCount,
        distinctSenderCount: distinctSenders.size,
      };
    });
  }

  upsertSticker(input: UpsertStickerInput): Promise<StickerRecord> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const collectedAt = input.collectedAt ?? Date.now();
        const hasCaption = input.caption !== undefined;
        const hasCategory = input.category !== undefined;
        const hasEmotions = input.emotions !== undefined;
        const emotionsJson = JSON.stringify(input.emotions ?? []);

        this.db
          .prepare(
            `
            INSERT INTO stickers (
              hash, mime, ext, size, local_path, caption, category, emotions_json,
              segment_type, source_kind, is_animated, width, height,
              first_seen_platform, first_seen_group_id, collected_at, last_used_at, use_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0)
            ON CONFLICT(hash) DO UPDATE SET
              mime = excluded.mime,
              ext = excluded.ext,
              size = excluded.size,
              local_path = excluded.local_path,
              caption = CASE
                WHEN ? = 1
                  AND excluded.caption IS NOT NULL
                  AND length(trim(excluded.caption)) > 0
                  AND NOT (
                    stickers.category IS NOT NULL
                    AND stickers.category != 'unknown'
                    AND (excluded.category IS NULL OR excluded.category = 'unknown')
                  )
                THEN excluded.caption
                ELSE stickers.caption
              END,
              category = CASE
                WHEN ? = 1
                  AND excluded.category IS NOT NULL
                  AND excluded.category != 'unknown'
                  AND (stickers.category IS NULL OR stickers.category = 'unknown')
                THEN excluded.category
                ELSE stickers.category
              END,
              emotions_json = CASE
                WHEN ? = 1
                  AND excluded.emotions_json != '[]'
                  AND (stickers.emotions_json = '[]' OR stickers.category IS NULL OR stickers.category = 'unknown')
                THEN excluded.emotions_json
                ELSE stickers.emotions_json
              END,
              is_animated = CASE WHEN excluded.is_animated = 1 THEN 1 ELSE stickers.is_animated END,
              width = COALESCE(excluded.width, stickers.width),
              height = COALESCE(excluded.height, stickers.height)
          `,
          )
          .run(
            input.hash,
            input.mime,
            input.ext,
            input.size,
            input.localPath,
            input.caption ?? null,
            input.category ?? null,
            emotionsJson,
            input.segmentType,
            input.sourceKind ?? null,
            input.isAnimated ? 1 : 0,
            input.width ?? null,
            input.height ?? null,
            input.platform,
            input.groupId,
            collectedAt,
            hasCaption ? 1 : 0,
            hasCategory ? 1 : 0,
            hasEmotions ? 1 : 0,
          );

        this.db
          .prepare(
            `
            INSERT INTO sticker_groups (hash, platform, group_id, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(hash, platform, group_id) DO UPDATE SET
              last_seen_at = MAX(sticker_groups.last_seen_at, excluded.last_seen_at)
          `,
          )
          .run(input.hash, input.platform, input.groupId, collectedAt, collectedAt);

        const row = this.db
          .prepare(
            `
            SELECT
              hash, mime, ext, size, local_path, caption, category, emotions_json,
              segment_type, source_kind, is_animated, width, height,
              first_seen_platform, first_seen_group_id, collected_at, last_used_at, use_count
            FROM stickers
            WHERE hash = ?
          `,
          )
          .get(input.hash);

        if (row === undefined) {
          throw new Error(`Failed to read back upserted sticker record: ${input.hash}`);
        }
        return rowToStickerRecord(row);
      }),
    );
  }

  enrichStickerMetadata(input: EnrichStickerMetadataInput): Promise<StickerRecord | null> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const blocked = this.db
          .prepare('SELECT 1 AS blocked FROM sticker_tombstones WHERE hash = ?')
          .get(input.hash);
        if (blocked !== undefined) {
          return null;
        }

        const existingRow = this.db
          .prepare(
            `
            SELECT
              hash, mime, ext, size, local_path, caption, category, emotions_json,
              segment_type, source_kind, is_animated, width, height,
              first_seen_platform, first_seen_group_id, collected_at, last_used_at, use_count
            FROM stickers
            WHERE hash = ?
          `,
          )
          .get(input.hash);
        if (existingRow === undefined) {
          return null;
        }

        const existing = rowToStickerRecord(existingRow);
        const incomingCategory =
          input.category !== undefined ? normalizeStoredCategory(input.category) : undefined;
        const nextCategory: MediaImageCategory =
          existing.category === 'unknown' &&
          incomingCategory !== undefined &&
          incomingCategory !== 'unknown'
            ? incomingCategory
            : existing.category;
        const categoryUpgraded = nextCategory !== existing.category;

        const validEmotionSet = new Set<string>(STICKER_EMOTION_VOCABULARY);
        const normalizedIncomingEmotions: string[] = [];
        if (input.emotions !== undefined) {
          const seen = new Set<string>();
          for (const raw of input.emotions) {
            const norm = raw.trim().toLowerCase();
            if (validEmotionSet.has(norm) && !seen.has(norm)) {
              seen.add(norm);
              normalizedIncomingEmotions.push(norm);
            }
          }
        }

        const nextEmotions: readonly string[] =
          normalizedIncomingEmotions.length > 0 &&
          (existing.emotions.length === 0 || (existing.category === 'unknown' && categoryUpgraded))
            ? normalizedIncomingEmotions
            : existing.emotions;
        const emotionsUpgraded =
          normalizedIncomingEmotions.length > 0 &&
          (existing.emotions.length === 0 ||
            (categoryUpgraded &&
              (nextEmotions.length !== existing.emotions.length ||
                nextEmotions.some((em, idx) => em !== existing.emotions[idx]))));

        const incomingCaption =
          input.caption !== undefined && input.caption !== null ? input.caption.trim() : '';
        const existingCaption = existing.caption !== null ? existing.caption.trim() : '';
        const shouldUpdateCaption =
          incomingCaption.length > 0 &&
          (categoryUpgraded ||
            emotionsUpgraded ||
            (nextCategory !== 'unknown' && existingCaption.length === 0)) &&
          incomingCaption !== existingCaption;
        const nextCaption = shouldUpdateCaption ? incomingCaption : existing.caption;

        if (!categoryUpgraded && !emotionsUpgraded && !shouldUpdateCaption) {
          return existing;
        }

        this.db
          .prepare(
            `
            UPDATE stickers
            SET caption = ?, category = ?, emotions_json = ?
            WHERE hash = ?
              AND NOT EXISTS (SELECT 1 FROM sticker_tombstones WHERE hash = ?)
          `,
          )
          .run(nextCaption, nextCategory, JSON.stringify(nextEmotions), input.hash, input.hash);

        const updatedRow = this.db
          .prepare(
            `
            SELECT
              hash, mime, ext, size, local_path, caption, category, emotions_json,
              segment_type, source_kind, is_animated, width, height,
              first_seen_platform, first_seen_group_id, collected_at, last_used_at, use_count
            FROM stickers
            WHERE hash = ?
          `,
          )
          .get(input.hash);

        return updatedRow !== undefined ? rowToStickerRecord(updatedRow) : null;
      }),
    );
  }

  addStickerGroup(params: {
    readonly hash: string;
    readonly platform: Platform;
    readonly groupId: string;
    readonly timestamp?: number;
  }): Promise<void> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const ts = params.timestamp ?? Date.now();
        this.db
          .prepare(
            `
            INSERT INTO sticker_groups (hash, platform, group_id, first_seen_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(hash, platform, group_id) DO UPDATE SET
              last_seen_at = MAX(sticker_groups.last_seen_at, excluded.last_seen_at)
          `,
          )
          .run(params.hash, params.platform, params.groupId, ts, ts);
      }),
    );
  }

  getSticker(hash: string): Promise<StickerRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT
            hash, mime, ext, size, local_path, caption, category, emotions_json,
            segment_type, source_kind, is_animated, width, height,
            first_seen_platform, first_seen_group_id, collected_at, last_used_at, use_count
          FROM stickers
          WHERE hash = ?
        `,
        )
        .get(hash);
      return row !== undefined ? rowToStickerRecord(row) : null;
    });
  }

  listStickers(options: ListStickersOptions = {}): Promise<readonly StickerRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const whereClauses: string[] = [];
      const params: SQLInputValue[] = [];
      let joinClause = '';

      if (options.platform !== undefined && options.groupId !== undefined) {
        joinClause =
          'JOIN sticker_groups sg ON sg.hash = s.hash AND sg.platform = ? AND sg.group_id = ?';
        params.push(options.platform, options.groupId);
      }

      if (options.hashPrefix !== undefined) {
        const prefix = options.hashPrefix.trim().toLowerCase();
        if (!/^[0-9a-f]+$/.test(prefix)) {
          return [];
        }
        const escaped = prefix.replace(/[\\%_]/g, '\\$&');
        whereClauses.push("s.hash LIKE ? ESCAPE '\\'");
        params.push(`${escaped}%`);
      }

      const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
      const limitSql =
        options.limit !== undefined && Number.isInteger(options.limit) && options.limit >= 0
          ? 'LIMIT ?'
          : '';
      if (limitSql.length > 0) {
        params.push(options.limit!);
      }

      const rows = this.db
        .prepare(
          `
          SELECT
            s.hash, s.mime, s.ext, s.size, s.local_path, s.caption, s.category, s.emotions_json,
            s.segment_type, s.source_kind, s.is_animated, s.width, s.height,
            s.first_seen_platform, s.first_seen_group_id, s.collected_at, s.last_used_at, s.use_count
          FROM stickers s
          ${joinClause}
          ${whereSql}
          ORDER BY s.collected_at DESC, s.hash ASC
          ${limitSql}
        `,
        )
        .all(...params);

      return rows.map((row) => rowToStickerRecord(row));
    });
  }

  getStickerLibraryStats(): Promise<StickerLibraryStats> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total_bytes FROM stickers')
        .get();
      return {
        count: row !== undefined ? requireNumber(row, 'cnt') : 0,
        totalBytes: row !== undefined ? requireNumber(row, 'total_bytes') : 0,
      };
    });
  }

  deleteStickers(hashes: readonly string[]): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (hashes.length === 0) {
          return 0;
        }
        const delGroups = this.db.prepare('DELETE FROM sticker_groups WHERE hash = ?');
        const delSticker = this.db.prepare('DELETE FROM stickers WHERE hash = ?');
        let deleted = 0;
        for (const hash of hashes) {
          delGroups.run(hash);
          const res = delSticker.run(hash);
          deleted += Number(res.changes);
        }
        return deleted;
      }),
    );
  }

  markStickerUsed(params: { readonly hash: string; readonly usedAt: number }): Promise<boolean> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const res = this.db
          .prepare(
            `
            UPDATE stickers
            SET last_used_at = CASE
              WHEN last_used_at IS NULL THEN ?
              ELSE MAX(last_used_at, ?)
            END,
            use_count = use_count + 1
            WHERE hash = ?
          `,
          )
          .run(params.usedAt, params.usedAt, params.hash);
        return res.changes > 0;
      }),
    );
  }

  isStickerBlocked(hash: string): Promise<boolean> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare('SELECT 1 AS blocked FROM sticker_tombstones WHERE hash = ?')
        .get(hash);
      return row !== undefined;
    });
  }

  blockAndRemoveSticker(params: {
    readonly hash: string;
    readonly removedAt: number;
    readonly reason?: string;
  }): Promise<BlockAndRemoveStickerResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const existingRow = this.db
          .prepare(
            `
            SELECT
              hash, mime, ext, size, local_path, caption, category, emotions_json,
              segment_type, source_kind, is_animated, width, height,
              first_seen_platform, first_seen_group_id, collected_at, last_used_at, use_count
            FROM stickers
            WHERE hash = ?
          `,
          )
          .get(params.hash);
        const sticker = existingRow !== undefined ? rowToStickerRecord(existingRow) : null;

        this.db.prepare('DELETE FROM sticker_groups WHERE hash = ?').run(params.hash);
        const delRes = this.db.prepare('DELETE FROM stickers WHERE hash = ?').run(params.hash);
        this.db
          .prepare(
            `
            INSERT INTO sticker_tombstones (hash, removed_at, reason)
            VALUES (?, ?, ?)
            ON CONFLICT(hash) DO UPDATE SET
              removed_at = excluded.removed_at,
              reason = excluded.reason
          `,
          )
          .run(params.hash, params.removedAt, params.reason ?? null);

        return {
          removed: delRes.changes > 0,
          sticker,
        };
      }),
    );
  }

  getBudgetUsage(dayKey: string, groupKey?: string): Promise<BudgetUsageSnapshot> {
    return asPromise(() => {
      this.assertOpen();
      return this.readBudgetSnapshotSync(dayKey, groupKey);
    });
  }

  getBudgetDaySummary(dayKey: string): Promise<BudgetDaySummary> {
    return asPromise(() => {
      this.assertOpen();
      const globalTotals = this.readScopeTotalsSync(dayKey, '__global__');
      const groupRows = this.db
        .prepare(
          `
          SELECT scope_key, used_tokens, reserved_tokens
          FROM budget_usage
          WHERE day_key = ? AND scope_key LIKE 'group:%'
          ORDER BY used_tokens DESC, scope_key ASC
        `,
        )
        .all(dayKey);

      const groups: BudgetGroupSummary[] = groupRows.map((row) => ({
        groupKey: requireString(row, 'scope_key').slice('group:'.length),
        usedTokens: requireNumber(row, 'used_tokens'),
        reservedTokens: requireNumber(row, 'reserved_tokens'),
      }));

      return {
        dayKey,
        globalUsedTokens: globalTotals.usedTokens,
        globalReservedTokens: globalTotals.reservedTokens,
        groups,
      };
    });
  }

  reserveBudget(params: ReserveBudgetParams): Promise<ReserveBudgetResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (!Number.isInteger(params.tokens) || params.tokens < 0) {
          throw new RangeError(
            `reserveBudget tokens must be a non-negative integer, got: ${params.tokens}`,
          );
        }
        if (!Number.isInteger(params.globalLimit) || params.globalLimit < 0) {
          throw new RangeError(
            `globalLimit must be a non-negative integer, got: ${params.globalLimit}`,
          );
        }
        if (
          params.groupLimit !== null &&
          (!Number.isInteger(params.groupLimit) || params.groupLimit < 0)
        ) {
          throw new RangeError(
            `groupLimit must be a non-negative integer or null, got: ${params.groupLimit}`,
          );
        }

        const groupScopeKey = `group:${params.groupKey}`;
        const globalTotals = this.readScopeTotalsSync(params.dayKey, '__global__');
        const groupTotals = this.readScopeTotalsSync(params.dayKey, groupScopeKey);

        const globalActive = globalTotals.usedTokens + globalTotals.reservedTokens;
        const groupActive = groupTotals.usedTokens + groupTotals.reservedTokens;

        const globalExceeded =
          params.tokens > 0
            ? globalActive + params.tokens > params.globalLimit
            : globalActive >= params.globalLimit;
        const groupExceeded =
          params.groupLimit === null
            ? false
            : params.tokens > 0
              ? groupActive + params.tokens > params.groupLimit
              : groupActive >= params.groupLimit;

        if (globalExceeded || groupExceeded) {
          const exhaustedScope: 'global' | 'group' | 'both' =
            globalExceeded && groupExceeded ? 'both' : globalExceeded ? 'global' : 'group';
          return {
            reserved: false,
            exhaustedScope,
            snapshot: {
              dayKey: params.dayKey,
              globalUsedTokens: globalTotals.usedTokens,
              globalReservedTokens: globalTotals.reservedTokens,
              groupUsedTokens: groupTotals.usedTokens,
              groupReservedTokens: groupTotals.reservedTokens,
            },
          };
        }

        this.db
          .prepare(
            `
            INSERT INTO budget_reservations (
              reservation_id, day_key, group_key, reserved_tokens, created_at, instance_id
            ) VALUES (?, ?, ?, ?, ?, ?)
          `,
          )
          .run(
            params.reservationId,
            params.dayKey,
            params.groupKey,
            params.tokens,
            params.timestamp,
            params.instanceId ?? null,
          );

        this.addScopeReservationSync(params.dayKey, '__global__', params.tokens, params.timestamp);
        this.addScopeReservationSync(params.dayKey, groupScopeKey, params.tokens, params.timestamp);

        return {
          reserved: true,
          snapshot: this.readBudgetSnapshotSync(params.dayKey, params.groupKey),
        };
      }),
    );
  }

  settleBudget(params: SettleBudgetParams): Promise<BudgetUsageSnapshot | null> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (!Number.isInteger(params.actualTokens) || params.actualTokens < 0) {
          throw new RangeError(
            `settleBudget actualTokens must be a non-negative integer, got: ${params.actualTokens}`,
          );
        }

        const existing = this.db
          .prepare(
            `
            SELECT day_key, group_key, reserved_tokens
            FROM budget_reservations
            WHERE reservation_id = ?
          `,
          )
          .get(params.reservationId);

        if (existing === undefined) {
          return null;
        }

        const dayKey = requireString(existing, 'day_key');
        const groupKey = requireString(existing, 'group_key');
        const reservedTokens = requireNumber(existing, 'reserved_tokens');
        const groupScopeKey = `group:${groupKey}`;

        this.db
          .prepare('DELETE FROM budget_reservations WHERE reservation_id = ?')
          .run(params.reservationId);

        this.settleScopeUsageSync(
          dayKey,
          '__global__',
          reservedTokens,
          params.actualTokens,
          params.timestamp,
        );
        this.settleScopeUsageSync(
          dayKey,
          groupScopeKey,
          reservedTokens,
          params.actualTokens,
          params.timestamp,
        );

        return this.readBudgetSnapshotSync(dayKey, groupKey);
      }),
    );
  }

  reconcileStaleBudgetReservations(
    params: ReconcileStaleBudgetParams,
  ): Promise<ReconcileStaleBudgetResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const rows =
          params.excludeInstanceId !== undefined
            ? this.db
                .prepare(
                  `
                  SELECT reservation_id, day_key, group_key, reserved_tokens
                  FROM budget_reservations
                  WHERE created_at < ? AND (instance_id IS NULL OR instance_id != ?)
                `,
                )
                .all(params.staleBeforeTimestamp, params.excludeInstanceId)
            : this.db
                .prepare(
                  `
                  SELECT reservation_id, day_key, group_key, reserved_tokens
                  FROM budget_reservations
                  WHERE created_at < ?
                `,
                )
                .all(params.staleBeforeTimestamp);

        if (rows.length === 0) {
          return {
            reconciledCount: 0,
            settledTokens: 0,
            reservationIds: [],
          };
        }

        const deleteStmt = this.db.prepare(
          'DELETE FROM budget_reservations WHERE reservation_id = ?',
        );
        const reservationIds: string[] = [];
        let settledTokens = 0;

        for (const row of rows) {
          const reservationId = requireString(row, 'reservation_id');
          const dayKey = requireString(row, 'day_key');
          const groupKey = requireString(row, 'group_key');
          const reservedTokens = requireNumber(row, 'reserved_tokens');
          const groupScopeKey = `group:${groupKey}`;

          deleteStmt.run(reservationId);
          this.settleScopeUsageSync(
            dayKey,
            '__global__',
            reservedTokens,
            reservedTokens,
            params.timestamp,
          );
          this.settleScopeUsageSync(
            dayKey,
            groupScopeKey,
            reservedTokens,
            reservedTokens,
            params.timestamp,
          );

          reservationIds.push(reservationId);
          settledTokens += reservedTokens;
        }

        return {
          reconciledCount: reservationIds.length,
          settledTokens,
          reservationIds,
        };
      }),
    );
  }

  private readScopeTotalsSync(
    dayKey: string,
    scopeKey: string,
  ): { usedTokens: number; reservedTokens: number } {
    const row = this.db
      .prepare(
        `
        SELECT used_tokens, reserved_tokens
        FROM budget_usage
        WHERE day_key = ? AND scope_key = ?
      `,
      )
      .get(dayKey, scopeKey);

    if (row === undefined) {
      return { usedTokens: 0, reservedTokens: 0 };
    }
    return {
      usedTokens: requireNumber(row, 'used_tokens'),
      reservedTokens: requireNumber(row, 'reserved_tokens'),
    };
  }

  private readBudgetSnapshotSync(dayKey: string, groupKey?: string): BudgetUsageSnapshot {
    const globalTotals = this.readScopeTotalsSync(dayKey, '__global__');
    const groupTotals =
      groupKey !== undefined
        ? this.readScopeTotalsSync(dayKey, `group:${groupKey}`)
        : { usedTokens: 0, reservedTokens: 0 };

    return {
      dayKey,
      globalUsedTokens: globalTotals.usedTokens,
      globalReservedTokens: globalTotals.reservedTokens,
      groupUsedTokens: groupTotals.usedTokens,
      groupReservedTokens: groupTotals.reservedTokens,
    };
  }

  private addScopeReservationSync(
    dayKey: string,
    scopeKey: string,
    tokens: number,
    timestamp: number,
  ): void {
    this.db
      .prepare(
        `
        INSERT INTO budget_usage (day_key, scope_key, used_tokens, reserved_tokens, updated_at)
        VALUES (?, ?, 0, ?, ?)
        ON CONFLICT(day_key, scope_key) DO UPDATE SET
          reserved_tokens = budget_usage.reserved_tokens + excluded.reserved_tokens,
          updated_at = excluded.updated_at
      `,
      )
      .run(dayKey, scopeKey, tokens, timestamp);
  }

  private settleScopeUsageSync(
    dayKey: string,
    scopeKey: string,
    reservedTokens: number,
    actualTokens: number,
    timestamp: number,
  ): void {
    this.db
      .prepare(
        `
        INSERT INTO budget_usage (day_key, scope_key, used_tokens, reserved_tokens, updated_at)
        VALUES (?, ?, ?, 0, ?)
        ON CONFLICT(day_key, scope_key) DO UPDATE SET
          reserved_tokens = MAX(0, budget_usage.reserved_tokens - ?),
          used_tokens = budget_usage.used_tokens + ?,
          updated_at = excluded.updated_at
      `,
      )
      .run(dayKey, scopeKey, actualTokens, timestamp, reservedTokens, actualTokens);
  }

  getGroupState(params: GetGroupStateParams): Promise<GroupStateRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT platform, group_id, admin_muted, sendability_status, last_sendability_timestamp, activity_override, updated_at
          FROM group_states
          WHERE platform = ? AND group_id = ?
        `,
        )
        .get(params.platform, params.groupId);

      if (row === undefined) {
        return null;
      }

      const rawPlatform = requireString(row, 'platform');
      if (!isPlatform(rawPlatform)) {
        throw new Error(`Invalid platform in group_states: ${rawPlatform}`);
      }
      const rawStatus = requireString(row, 'sendability_status');
      const sendabilityStatus: GroupStateSendabilityStatus =
        rawStatus === 'muted' || rawStatus === 'removed' ? rawStatus : 'sendable';
      const rawLastTs = row['last_sendability_timestamp'];
      const lastSendabilityTimestamp =
        typeof rawLastTs === 'number' && Number.isFinite(rawLastTs)
          ? rawLastTs
          : typeof rawLastTs === 'bigint'
            ? Number(rawLastTs)
            : null;
      const rawActivity = optionalString(row, 'activity_override');
      const activityOverride: GroupStateActivityOverride | null =
        rawActivity === 'quiet' || rawActivity === 'normal' || rawActivity === 'lively'
          ? rawActivity
          : null;

      return {
        platform: rawPlatform,
        groupId: requireString(row, 'group_id'),
        adminMuted: requireNumber(row, 'admin_muted') !== 0,
        sendabilityStatus,
        lastSendabilityTimestamp,
        activityOverride,
        updatedAt: requireNumber(row, 'updated_at'),
      };
    });
  }

  upsertGroupState(state: GroupStateRecord): Promise<void> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        this.db
          .prepare(
            `
            INSERT INTO group_states (
              platform, group_id, admin_muted, sendability_status,
              last_sendability_timestamp, activity_override, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(platform, group_id) DO UPDATE SET
              admin_muted = excluded.admin_muted,
              sendability_status = excluded.sendability_status,
              last_sendability_timestamp = excluded.last_sendability_timestamp,
              activity_override = excluded.activity_override,
              updated_at = excluded.updated_at
          `,
          )
          .run(
            state.platform,
            state.groupId,
            state.adminMuted ? 1 : 0,
            state.sendabilityStatus,
            state.lastSendabilityTimestamp,
            state.activityOverride,
            state.updatedAt,
          );
      }),
    );
  }

  getGroupSessionGeneration(
    params: GetGroupSessionGenerationParams,
  ): Promise<GroupSessionGenerationRecord> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT platform, group_id, generation, last_reset_message_id, updated_at
          FROM group_session_generations
          WHERE platform = ? AND group_id = ?
        `,
        )
        .get(params.platform, params.groupId);
      if (row === undefined) {
        return {
          platform: params.platform,
          groupId: params.groupId,
          generation: 0,
          lastResetMessageId: null,
          updatedAt: null,
        };
      }
      const rawPlatform = requireString(row, 'platform');
      if (!isPlatform(rawPlatform)) {
        throw new Error(`Invalid platform in group_session_generations: ${rawPlatform}`);
      }
      return {
        platform: rawPlatform,
        groupId: requireString(row, 'group_id'),
        generation: requireSafeNonNegativeInteger(requireNumber(row, 'generation'), 'generation'),
        lastResetMessageId: optionalString(row, 'last_reset_message_id'),
        updatedAt: requireSafeNonNegativeInteger(requireNumber(row, 'updated_at'), 'updated_at'),
      };
    });
  }

  resetGroupSession(params: ResetGroupSessionParams): Promise<ResetGroupSessionResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const normalizedResetMessageId = normalizeOptionalResetMessageId(params.resetMessageId);
        const updatedAt = requireSafeNonNegativeInteger(
          params.updatedAt ?? Date.now(),
          'updatedAt',
        );
        const existing = this.db
          .prepare(
            `
            SELECT generation, last_reset_message_id, updated_at
            FROM group_session_generations
            WHERE platform = ? AND group_id = ?
          `,
          )
          .get(params.platform, params.groupId);
        const previousGeneration =
          existing !== undefined
            ? requireSafeNonNegativeInteger(requireNumber(existing, 'generation'), 'generation')
            : 0;
        const currentLastResetMessageId =
          existing !== undefined ? optionalString(existing, 'last_reset_message_id') : null;
        const currentUpdatedAt =
          existing !== undefined
            ? requireSafeNonNegativeInteger(requireNumber(existing, 'updated_at'), 'updated_at')
            : updatedAt;

        if (normalizedResetMessageId !== null) {
          const existingReset = this.db
            .prepare(
              `
              SELECT generation
              FROM group_session_resets
              WHERE platform = ? AND group_id = ? AND message_id = ?
            `,
            )
            .get(params.platform, params.groupId, normalizedResetMessageId);
          if (
            existingReset !== undefined ||
            currentLastResetMessageId === normalizedResetMessageId
          ) {
            return {
              platform: params.platform,
              groupId: params.groupId,
              previousGeneration,
              generation: previousGeneration,
              advanced: false,
              lastResetMessageId: currentLastResetMessageId,
              updatedAt: currentUpdatedAt,
            };
          }
        }

        const nextGeneration = previousGeneration + 1;
        if (!Number.isSafeInteger(nextGeneration)) {
          throw new RangeError('group session generation overflow');
        }
        const nextLastResetMessageId = normalizedResetMessageId ?? currentLastResetMessageId;

        this.db
          .prepare(
            `
            INSERT INTO group_session_generations (
              platform, group_id, generation, last_reset_message_id, updated_at
            ) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(platform, group_id) DO UPDATE SET
              generation = excluded.generation,
              last_reset_message_id = excluded.last_reset_message_id,
              updated_at = excluded.updated_at
          `,
          )
          .run(params.platform, params.groupId, nextGeneration, nextLastResetMessageId, updatedAt);

        if (normalizedResetMessageId !== null) {
          this.db
            .prepare(
              `
              INSERT INTO group_session_resets (
                platform, group_id, message_id, generation, created_at
              ) VALUES (?, ?, ?, ?, ?)
            `,
            )
            .run(
              params.platform,
              params.groupId,
              normalizedResetMessageId,
              nextGeneration,
              updatedAt,
            );
        }

        return {
          platform: params.platform,
          groupId: params.groupId,
          previousGeneration,
          generation: nextGeneration,
          advanced: true,
          lastResetMessageId: nextLastResetMessageId,
          updatedAt,
        };
      }),
    );
  }

  getDailySendCount(dayKey: string): Promise<number> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare('SELECT sent_count FROM daily_send_counts WHERE day_key = ?')
        .get(dayKey);
      return row !== undefined ? requireNumber(row, 'sent_count') : 0;
    });
  }

  tryConsumeDailySendSlot(
    params: TryConsumeDailySendSlotParams,
  ): Promise<TryConsumeDailySendSlotResult> {
    const count =
      typeof params.count === 'number' && Number.isFinite(params.count) && params.count >= 0
        ? Math.floor(params.count)
        : 1;
    if (count === 0) {
      return asPromise(() => {
        this.assertOpen();
        const row = this.db
          .prepare('SELECT sent_count FROM daily_send_counts WHERE day_key = ?')
          .get(params.dayKey);
        const sentCount = row !== undefined ? requireNumber(row, 'sent_count') : 0;
        return {
          allowed: true,
          sentCount,
        };
      });
    }
    return asPromise(() =>
      this.withWriteTransaction(() => {
        this.db
          .prepare(
            `
            INSERT INTO daily_send_counts (day_key, sent_count, updated_at)
            VALUES (?, 0, ?)
            ON CONFLICT(day_key) DO NOTHING
          `,
          )
          .run(params.dayKey, params.timestamp);

        const updateRes = this.db
          .prepare(
            `
            UPDATE daily_send_counts
            SET sent_count = sent_count + ?, updated_at = ?
            WHERE day_key = ? AND sent_count + ? <= ?
          `,
          )
          .run(count, params.timestamp, params.dayKey, count, params.limit);

        const row = this.db
          .prepare('SELECT sent_count FROM daily_send_counts WHERE day_key = ?')
          .get(params.dayKey);
        const sentCount = row !== undefined ? requireNumber(row, 'sent_count') : 0;

        return {
          allowed: updateRes.changes === 1,
          sentCount,
        };
      }),
    );
  }

  refundDailySendSlot(params: RefundDailySendSlotParams): Promise<void> {
    const count =
      typeof params.count === 'number' && Number.isFinite(params.count) && params.count >= 0
        ? Math.floor(params.count)
        : 1;
    if (count === 0) {
      return asPromise(() => {
        this.assertOpen();
      });
    }
    return asPromise(() =>
      this.withWriteTransaction(() => {
        this.db
          .prepare(
            `
            UPDATE daily_send_counts
            SET sent_count = MAX(0, sent_count - ?), updated_at = ?
            WHERE day_key = ?
          `,
          )
          .run(count, params.timestamp, params.dayKey);
      }),
    );
  }

  recordExtensionApproval(params: RecordExtensionApprovalParams): Promise<ExtensionApprovalRecord> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (params.extensionId !== params.extensionId.trim()) {
          throw new RangeError('extensionId must not have leading or trailing whitespace');
        }
        if (params.extensionId.length === 0) {
          throw new RangeError('extensionId must not be empty');
        }
        if (params.manifestHash !== params.manifestHash.trim()) {
          throw new RangeError('manifestHash must not have leading or trailing whitespace');
        }
        if (params.manifestHash.length === 0) {
          throw new RangeError('manifestHash must not be empty');
        }
        const approvedAt = params.approvedAt ?? Date.now();
        if (!Number.isSafeInteger(approvedAt) || approvedAt < 0) {
          throw new RangeError(
            `approvedAt must be a non-negative safe integer, got: ${approvedAt}`,
          );
        }

        this.db
          .prepare(
            `
            INSERT INTO extension_approvals (extension_id, manifest_hash, approved_at)
            VALUES (?, ?, ?)
            ON CONFLICT(extension_id, manifest_hash) DO NOTHING
          `,
          )
          .run(params.extensionId, params.manifestHash, approvedAt);

        const row = this.db
          .prepare(
            `
            SELECT extension_id, manifest_hash, approved_at
            FROM extension_approvals
            WHERE extension_id = ? AND manifest_hash = ?
          `,
          )
          .get(params.extensionId, params.manifestHash);

        if (row === undefined) {
          throw new Error(`Failed to read back extension approval record: ${params.extensionId}`);
        }

        return {
          extensionId: requireString(row, 'extension_id'),
          manifestHash: requireString(row, 'manifest_hash'),
          approvedAt: requireNumber(row, 'approved_at'),
        };
      }),
    );
  }

  getExtensionApproval(
    extensionId: string,
    manifestHash: string,
  ): Promise<ExtensionApprovalRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      if (extensionId !== extensionId.trim()) {
        throw new RangeError('extensionId must not have leading or trailing whitespace');
      }
      if (manifestHash !== manifestHash.trim()) {
        throw new RangeError('manifestHash must not have leading or trailing whitespace');
      }
      if (extensionId.length === 0 || manifestHash.length === 0) {
        return null;
      }
      const row = this.db
        .prepare(
          `
          SELECT extension_id, manifest_hash, approved_at
          FROM extension_approvals
          WHERE extension_id = ? AND manifest_hash = ?
        `,
        )
        .get(extensionId, manifestHash);

      if (row === undefined) {
        return null;
      }

      return {
        extensionId: requireString(row, 'extension_id'),
        manifestHash: requireString(row, 'manifest_hash'),
        approvedAt: requireNumber(row, 'approved_at'),
      };
    });
  }

  listExtensionApprovals(extensionId?: string): Promise<readonly ExtensionApprovalRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      if (extensionId !== undefined && extensionId !== extensionId.trim()) {
        throw new RangeError('extensionId must not have leading or trailing whitespace');
      }
      const rows =
        extensionId !== undefined
          ? this.db
              .prepare(
                `
                SELECT extension_id, manifest_hash, approved_at
                FROM extension_approvals
                WHERE extension_id = ?
                ORDER BY approved_at DESC, extension_id ASC, manifest_hash ASC
              `,
              )
              .all(extensionId)
          : this.db
              .prepare(
                `
                SELECT extension_id, manifest_hash, approved_at
                FROM extension_approvals
                ORDER BY approved_at DESC, extension_id ASC, manifest_hash ASC
              `,
              )
              .all();

      return rows.map((row) => ({
        extensionId: requireString(row, 'extension_id'),
        manifestHash: requireString(row, 'manifest_hash'),
        approvedAt: requireNumber(row, 'approved_at'),
      }));
    });
  }

  revokeExtensionApprovals(extensionId: string): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        if (extensionId !== extensionId.trim()) {
          throw new RangeError('extensionId must not have leading or trailing whitespace');
        }
        if (extensionId.length === 0) {
          return 0;
        }
        const res = this.db
          .prepare('DELETE FROM extension_approvals WHERE extension_id = ?')
          .run(extensionId);
        return Number(res.changes);
      }),
    );
  }

  getGroupSummary(params: GetGroupSummaryParams): Promise<GroupSummaryRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT platform, group_id, summary, covered_until_id, updated_at
          FROM group_summaries
          WHERE platform = ? AND group_id = ?
        `,
        )
        .get(params.platform, params.groupId);

      return row === undefined ? null : rowToGroupSummary(row);
    });
  }

  upsertGroupSummary(params: UpsertGroupSummaryParams): Promise<GroupSummaryRecord> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = params.platform;
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const summary = requireBoundedText(params.summary, 'summary', GROUP_SUMMARY_MAX_CHARS);
        const coveredUntilId = requireSafeNonNegativeInteger(
          params.coveredUntilId,
          'coveredUntilId',
        );
        const updatedAt = requireSafeNonNegativeInteger(
          params.updatedAt ?? Date.now(),
          'updatedAt',
        );

        this.db
          .prepare(
            `
            INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(platform, group_id) DO UPDATE SET
              summary = excluded.summary,
              covered_until_id = excluded.covered_until_id,
              updated_at = excluded.updated_at
          `,
          )
          .run(platform, groupId, summary, coveredUntilId, updatedAt);

        return { platform, groupId, summary, coveredUntilId, updatedAt };
      }),
    );
  }

  listMemberNotes(params: MemoryGroupQueryParams): Promise<readonly MemberNoteRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const userIds = params.userIds;
      if (userIds !== undefined && userIds.length === 0) {
        return [];
      }
      const rows = this.db
        .prepare(
          `
          SELECT platform, group_id, user_id, note, updated_at
          FROM member_notes
          WHERE platform = ? AND group_id = ?${userFilterSql(userIds)}
          ORDER BY user_id ASC
        `,
        )
        .all(params.platform, params.groupId, ...(userIds ?? []));

      return rows.map((row) => rowToMemberNote(row));
    });
  }

  upsertMemberNote(params: UpsertMemberNoteParams): Promise<MemberNoteRecord | null> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = params.platform;
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const userId = requireMemoryKey(params.userId, 'userId');
        const note = requireBoundedText(params.note, 'note', MEMBER_NOTE_MAX_CHARS);
        const updatedAt = requireSafeNonNegativeInteger(
          params.updatedAt ?? Date.now(),
          'updatedAt',
        );

        // The opt-out check lives in the same statement: a member who ran /forget me while the
        // job was running must never get a note written back by that job.
        const result = this.db
          .prepare(
            `
            INSERT INTO member_notes (platform, group_id, user_id, note, updated_at)
            SELECT ?, ?, ?, ?, ?
            WHERE NOT EXISTS (
              SELECT 1 FROM memory_optout
              WHERE platform = ? AND group_id = ? AND user_id = ?
            )
            ON CONFLICT(platform, group_id, user_id) DO UPDATE SET
              note = excluded.note,
              updated_at = excluded.updated_at
          `,
          )
          .run(platform, groupId, userId, note, updatedAt, platform, groupId, userId);

        if (Number(result.changes) === 0) {
          return null;
        }

        return { platform, groupId, userId, note, updatedAt };
      }),
    );
  }

  isMemoryOptedOut(params: MemoryMemberParams): Promise<boolean> {
    return asPromise(() => {
      this.assertOpen();
      const row = this.db
        .prepare(
          `
          SELECT 1 AS opted_out
          FROM memory_optout
          WHERE platform = ? AND group_id = ? AND user_id = ?
        `,
        )
        .get(params.platform, params.groupId, params.userId);

      return row !== undefined;
    });
  }

  listMemoryOptOuts(params: MemoryGroupQueryParams): Promise<readonly MemoryOptOutRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const userIds = params.userIds;
      if (userIds !== undefined && userIds.length === 0) {
        return [];
      }
      const rows = this.db
        .prepare(
          `
          SELECT platform, group_id, user_id, created_at
          FROM memory_optout
          WHERE platform = ? AND group_id = ?${userFilterSql(userIds)}
          ORDER BY user_id ASC
        `,
        )
        .all(params.platform, params.groupId, ...(userIds ?? []));

      return rows.map((row) => rowToMemoryOptOut(row));
    });
  }

  forgetMemberMemory(params: MemoryMemberParams): Promise<ForgetMemberMemoryResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = params.platform;
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const userId = requireMemoryKey(params.userId, 'userId');

        const noteRow = this.db
          .prepare(
            'SELECT note FROM member_notes WHERE platform = ? AND group_id = ? AND user_id = ?',
          )
          .get(platform, groupId, userId);
        const noteText = noteRow === undefined ? null : requireString(noteRow, 'note');

        const deleted = this.db
          .prepare('DELETE FROM member_notes WHERE platform = ? AND group_id = ? AND user_id = ?')
          .run(platform, groupId, userId);

        this.db
          .prepare(
            'DELETE FROM member_relationships WHERE platform = ? AND group_id = ? AND user_id = ?',
          )
          .run(platform, groupId, userId);

        if (noteText !== null && noteText.length > 0) {
          const noteContentHash = createHash('sha256').update(noteText, 'utf8').digest('hex');
          this.db
            .prepare(
              'DELETE FROM embeddings WHERE platform = ? AND group_id = ? AND content_hash = ?',
            )
            .run(platform, groupId, noteContentHash);
        }

        this.db
          .prepare(
            `
            INSERT INTO memory_optout (platform, group_id, user_id, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(platform, group_id, user_id) DO NOTHING
          `,
          )
          .run(platform, groupId, userId, Date.now());

        return { deletedNotes: Number(deleted.changes) };
      }),
    );
  }

  rememberMember(params: MemoryMemberParams): Promise<boolean> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = params.platform;
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const userId = requireMemoryKey(params.userId, 'userId');

        const res = this.db
          .prepare('DELETE FROM memory_optout WHERE platform = ? AND group_id = ? AND user_id = ?')
          .run(platform, groupId, userId);

        return Number(res.changes) > 0;
      }),
    );
  }

  clearGroupMemory(params: ClearGroupMemoryParams): Promise<ClearGroupMemoryResult> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = params.platform;
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const clearedAt = requireSafeNonNegativeInteger(
          params.clearedAt ?? Date.now(),
          'clearedAt',
        );

        const existingRow = this.db
          .prepare(
            'SELECT summary, covered_until_id FROM group_summaries WHERE platform = ? AND group_id = ?',
          )
          .get(platform, groupId);
        const existingSummary =
          existingRow === undefined ? undefined : requireString(existingRow, 'summary');
        const existingCoveredUntilId =
          existingRow === undefined ? 0 : requireNumber(existingRow, 'covered_until_id');
        const deletedSummary =
          existingSummary !== undefined && existingSummary.trim().length > 0 ? 1 : 0;

        const notes = this.db
          .prepare('DELETE FROM member_notes WHERE platform = ? AND group_id = ?')
          .run(platform, groupId);

        this.db
          .prepare('DELETE FROM member_relationships WHERE platform = ? AND group_id = ?')
          .run(platform, groupId);

        this.db
          .prepare('DELETE FROM reflections WHERE platform = ? AND group_id = ?')
          .run(platform, groupId);

        this.db
          .prepare('DELETE FROM embeddings WHERE platform = ? AND group_id = ?')
          .run(platform, groupId);

        const maxRow = this.db
          .prepare(
            'SELECT COALESCE(MAX(id), 0) AS max_id FROM messages WHERE platform = ? AND group_id = ?',
          )
          .get(platform, groupId);
        const maxId = maxRow === undefined ? 0 : requireNumber(maxRow, 'max_id');

        if (maxId > 0) {
          // Keep a tombstone so the next job starts after the newest message instead of
          // re-summarizing history that was just forgotten.
          const watermark = Math.max(maxId, existingCoveredUntilId);
          this.db
            .prepare(
              `
              INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at)
              VALUES (?, ?, '', ?, ?)
              ON CONFLICT(platform, group_id) DO UPDATE SET
                summary = excluded.summary,
                covered_until_id = excluded.covered_until_id,
                updated_at = excluded.updated_at
            `,
            )
            .run(platform, groupId, watermark, clearedAt);
        } else {
          // No stored messages: nothing could be resurrected, so drop the row entirely.
          this.db
            .prepare('DELETE FROM group_summaries WHERE platform = ? AND group_id = ?')
            .run(platform, groupId);
        }

        return {
          deletedSummary,
          deletedNotes: Number(notes.changes),
        };
      }),
    );
  }

  pruneExpiredMemberNotes(cutoffMs: number): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const cutoff = requireSafeNonNegativeInteger(cutoffMs, 'cutoffMs');
        const expiredRows = this.db
          .prepare(
            `
            SELECT
              n.rowid AS note_rowid,
              n.platform AS platform,
              n.group_id AS group_id,
              n.note AS note
            FROM member_notes n
            LEFT JOIN (
              SELECT platform, group_id, sender_id, MAX(timestamp) AS latest_message_at
              FROM messages
              GROUP BY platform, group_id, sender_id
            ) m
              ON m.platform = n.platform
             AND m.group_id = n.group_id
             AND m.sender_id = n.user_id
            WHERE COALESCE(
              CASE
                WHEN m.latest_message_at IS NULL THEN n.pruned_last_activity_at
                WHEN n.pruned_last_activity_at IS NULL THEN m.latest_message_at
                ELSE MAX(m.latest_message_at, n.pruned_last_activity_at)
              END,
              n.updated_at
            ) < ?
          `,
          )
          .all(cutoff);

        const deleteNote = this.db.prepare('DELETE FROM member_notes WHERE rowid = ?');
        const deleteEmbedding = this.db.prepare(
          'DELETE FROM embeddings WHERE platform = ? AND group_id = ? AND content_hash = ?',
        );
        for (const row of expiredRows) {
          const rowId = requireNumber(row, 'note_rowid');
          const platform = requirePlatformColumn(row);
          const groupId = requireString(row, 'group_id');
          const note = requireString(row, 'note');
          deleteNote.run(rowId);
          if (note.length > 0) {
            const noteHash = createHash('sha256').update(note, 'utf8').digest('hex');
            deleteEmbedding.run(platform, groupId, noteHash);
          }
        }
        this.db
          .prepare(
            `
            DELETE FROM member_relationships
            WHERE last_interaction_at < ?
              AND NOT EXISTS (
                SELECT 1 FROM messages m
                WHERE m.platform = member_relationships.platform
                  AND m.group_id = member_relationships.group_id
                  AND m.sender_id = member_relationships.user_id
                  AND m.timestamp >= ?
              )
          `,
          )
          .run(cutoff, cutoff);
        return expiredRows.length;
      }),
    );
  }

  getMemberRelationship(
    params: GetMemberRelationshipParams,
  ): Promise<MemberRelationshipRecord | null> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      const userId = requireMemoryKey(params.userId, 'userId');
      const row = this.db
        .prepare(
          `
          SELECT
            platform, group_id, user_id, familiarity_score, inbound_interaction_count,
            outbound_interaction_count, shared_topics_count, last_interaction_at, updated_at
          FROM member_relationships
          WHERE platform = ? AND group_id = ? AND user_id = ?
        `,
        )
        .get(platform, groupId, userId);
      return row === undefined ? null : rowToMemberRelationship(row);
    });
  }

  upsertMemberRelationship(
    params: UpsertMemberRelationshipParams,
  ): Promise<MemberRelationshipRecord> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      const userId = requireMemoryKey(params.userId, 'userId');
      if (
        typeof params.familiarityScore !== 'number' ||
        !Number.isFinite(params.familiarityScore)
      ) {
        throw new RangeError(
          `familiarityScore must be a finite number, got: ${String(params.familiarityScore)}`,
        );
      }
      const familiarityScore = Math.min(1, Math.max(0, params.familiarityScore));
      const inboundInteractionCount = requireSafeNonNegativeInteger(
        params.inboundInteractionCount,
        'inboundInteractionCount',
      );
      const outboundInteractionCount = requireSafeNonNegativeInteger(
        params.outboundInteractionCount,
        'outboundInteractionCount',
      );
      const sharedTopicsCount = requireSafeNonNegativeInteger(
        params.sharedTopicsCount,
        'sharedTopicsCount',
      );
      const lastInteractionAt = requireSafeNonNegativeInteger(
        params.lastInteractionAt,
        'lastInteractionAt',
      );
      const updatedAt = requireSafeNonNegativeInteger(params.updatedAt, 'updatedAt');

      this.db
        .prepare(
          `
          INSERT INTO member_relationships (
            platform, group_id, user_id, familiarity_score, inbound_interaction_count,
            outbound_interaction_count, shared_topics_count, last_interaction_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(platform, group_id, user_id) DO UPDATE SET
            familiarity_score = excluded.familiarity_score,
            inbound_interaction_count = excluded.inbound_interaction_count,
            outbound_interaction_count = excluded.outbound_interaction_count,
            shared_topics_count = excluded.shared_topics_count,
            last_interaction_at = excluded.last_interaction_at,
            updated_at = excluded.updated_at
        `,
        )
        .run(
          platform,
          groupId,
          userId,
          familiarityScore,
          inboundInteractionCount,
          outboundInteractionCount,
          sharedTopicsCount,
          lastInteractionAt,
          updatedAt,
        );

      return {
        platform,
        groupId,
        userId,
        familiarityScore,
        inboundInteractionCount,
        outboundInteractionCount,
        sharedTopicsCount,
        lastInteractionAt,
        updatedAt,
      };
    });
  }

  listMemberRelationships(
    params: ListMemberRelationshipsParams,
  ): Promise<readonly MemberRelationshipRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      const userIds = params.userIds;
      if (userIds !== undefined && userIds.length === 0) {
        return [];
      }
      const validatedUserIds =
        userIds !== undefined ? userIds.map((id) => requireMemoryKey(id, 'userId')) : undefined;
      const rows = this.db
        .prepare(
          `
          SELECT
            platform, group_id, user_id, familiarity_score, inbound_interaction_count,
            outbound_interaction_count, shared_topics_count, last_interaction_at, updated_at
          FROM member_relationships
          WHERE platform = ? AND group_id = ?${userFilterSql(validatedUserIds)}
          ORDER BY updated_at DESC, user_id ASC
        `,
        )
        .all(platform, groupId, ...(validatedUserIds ?? []));
      return rows.map((row) => rowToMemberRelationship(row));
    });
  }

  deleteMemberRelationship(params: GetMemberRelationshipParams): Promise<boolean> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      const userId = requireMemoryKey(params.userId, 'userId');
      const result = this.db
        .prepare(
          'DELETE FROM member_relationships WHERE platform = ? AND group_id = ? AND user_id = ?',
        )
        .run(platform, groupId, userId);
      return Number(result.changes) > 0;
    });
  }

  insertReflection(params: InsertReflectionParams): Promise<ReflectionRecord> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = requirePlatformValue(params.platform, 'platform');
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const triggerReason = requireReflectionTriggerReason(params.triggerReason);
        if (typeof params.suggestion !== 'string') {
          throw new TypeError('suggestion must be a string');
        }
        if (params.suggestion.trim().length === 0) {
          throw new RangeError('suggestion must not be empty');
        }
        const expiresAt = requireSafeNonNegativeInteger(params.expiresAt, 'expiresAt');
        const appliedCount = requireSafeNonNegativeInteger(
          params.appliedCount ?? 0,
          'appliedCount',
        );
        const createdAt = requireSafeNonNegativeInteger(
          params.createdAt ?? Date.now(),
          'createdAt',
        );
        const updatedAt = requireSafeNonNegativeInteger(params.updatedAt ?? createdAt, 'updatedAt');

        const result = this.db
          .prepare(
            `
            INSERT INTO reflections (
              platform, group_id, trigger_reason, suggestion, expires_at,
              applied_count, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
          )
          .run(
            platform,
            groupId,
            triggerReason,
            params.suggestion,
            expiresAt,
            appliedCount,
            createdAt,
            updatedAt,
          );

        return {
          id: Number(result.lastInsertRowid),
          platform,
          groupId,
          triggerReason,
          suggestion: params.suggestion,
          expiresAt,
          appliedCount,
          createdAt,
          updatedAt,
        };
      }),
    );
  }

  listActiveReflections(params: ListActiveReflectionsParams): Promise<ReflectionRecord[]> {
    return asPromise(() => {
      this.assertOpen();
      const platform = requirePlatformValue(params.platform, 'platform');
      const groupId = requireMemoryKey(params.groupId, 'groupId');
      const nowMs = requireSafeNonNegativeInteger(params.nowMs, 'nowMs');
      const limit = params.limit ?? 10;
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError(`limit must be a non-negative integer, got: ${limit}`);
      }
      if (limit === 0) {
        return [];
      }
      const rows = this.db
        .prepare(
          `
          SELECT
            id, platform, group_id, trigger_reason, suggestion, expires_at,
            applied_count, created_at, updated_at
          FROM reflections
          WHERE platform = ? AND group_id = ? AND expires_at > ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `,
        )
        .all(platform, groupId, nowMs, limit);
      return rows.map((row) => rowToReflectionRecord(row));
    });
  }

  incrementReflectionAppliedCount(params: IncrementReflectionAppliedCountParams): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = requirePlatformValue(params.platform, 'platform');
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const rawIds: unknown = params.ids;
        if (!Array.isArray(rawIds)) {
          throw new TypeError('ids must be an array');
        }
        const ids = rawIds.map((rawId: unknown) => {
          if (typeof rawId !== 'number') {
            throw new TypeError('ids must contain numbers');
          }
          return requireSafeNonNegativeInteger(rawId, 'ids');
        });
        const nowMs = requireSafeNonNegativeInteger(params.nowMs ?? Date.now(), 'nowMs');
        if (ids.length === 0) {
          return 0;
        }
        const placeholders = ids.map(() => '?').join(', ');
        const result = this.db
          .prepare(
            `
            UPDATE reflections
            SET applied_count = applied_count + 1,
                updated_at = MAX(updated_at, ?)
            WHERE platform = ? AND group_id = ? AND expires_at > ?
              AND id IN (${placeholders})
          `,
          )
          .run(nowMs, platform, groupId, nowMs, ...ids);
        return Number(result.changes);
      }),
    );
  }

  pruneExpiredReflections(nowMs: number): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const now = requireSafeNonNegativeInteger(nowMs, 'nowMs');
        const result = this.db.prepare('DELETE FROM reflections WHERE expires_at <= ?').run(now);
        return Number(result.changes);
      }),
    );
  }

  deleteGroupReflections(params: DeleteGroupReflectionsParams): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const platform = requirePlatformValue(params.platform, 'platform');
        const groupId = requireMemoryKey(params.groupId, 'groupId');
        const result = this.db
          .prepare('DELETE FROM reflections WHERE platform = ? AND group_id = ?')
          .run(platform, groupId);
        return Number(result.changes);
      }),
    );
  }

  addMemoryUsage(hourStart: number, tokens: number): Promise<number> {
    return asPromise(() =>
      this.withWriteTransaction(() => {
        const hour = requireSafeNonNegativeInteger(hourStart, 'hourStart');
        const increment = requireSafeNonNegativeInteger(tokens, 'tokens');

        this.db
          .prepare(
            `
            INSERT INTO memory_usage (hour_start, tokens)
            VALUES (?, ?)
            ON CONFLICT(hour_start) DO UPDATE SET tokens = memory_usage.tokens + excluded.tokens
          `,
          )
          .run(hour, increment);

        this.db
          .prepare('DELETE FROM memory_usage WHERE hour_start < ?')
          .run(hour - MEMORY_USAGE_RETENTION_HOURS * HOUR_MS);

        const row = this.db
          .prepare('SELECT tokens FROM memory_usage WHERE hour_start = ?')
          .get(hour);

        return requireNumber(row ?? {}, 'tokens');
      }),
    );
  }

  getMemoryUsage(hourStart: number): Promise<number> {
    return asPromise(() => {
      this.assertOpen();
      const hour = requireSafeNonNegativeInteger(hourStart, 'hourStart');
      const row = this.db.prepare('SELECT tokens FROM memory_usage WHERE hour_start = ?').get(hour);

      return row === undefined ? 0 : requireNumber(row, 'tokens');
    });
  }

  countMessagesAfter(
    platform: Platform,
    groupId: string,
    afterId: number,
    options: CountMessagesAfterOptions = {},
  ): Promise<number> {
    return asPromise(() => {
      this.assertOpen();
      const after = requireSafeNonNegativeInteger(afterId, 'afterId');
      const excludeSelfSql = options.excludeSelf === true ? ' AND is_self = 0' : '';
      const row = this.db
        .prepare(
          `
          SELECT COUNT(*) AS cnt
          FROM messages
          WHERE platform = ? AND group_id = ? AND id > ?${excludeSelfSql}
        `,
        )
        .get(platform, groupId, after);

      return row === undefined ? 0 : requireNumber(row, 'cnt');
    });
  }

  listMessagesAfter(
    platform: Platform,
    groupId: string,
    afterId: number,
    limit: number,
  ): Promise<readonly MessageWithId[]> {
    return asPromise(() => {
      this.assertOpen();
      const after = requireSafeNonNegativeInteger(afterId, 'afterId');
      if (!Number.isInteger(limit) || limit < 0) {
        throw new RangeError(`limit must be a non-negative integer, got: ${limit}`);
      }
      if (limit === 0) {
        return [];
      }

      const rows = this.db
        .prepare(
          `
          SELECT
            id, platform, group_id, message_id, sender_id, sender_name, sender_card, sender_is_bot,
            timestamp, segments_json, reply_to, is_self, persona_version, session_generation,
            revision, recalled, recalled_at, recalled_by
          FROM messages
          WHERE platform = ? AND group_id = ? AND id > ?
          ORDER BY id ASC
          LIMIT ?
        `,
        )
        .all(platform, groupId, after, limit);

      return rows.map((row) => ({ id: requireNumber(row, 'id'), ...rowToChatMessage(row) }));
    });
  }

  close(): Promise<void> {
    return asPromise(() => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.db.close();
    });
  }
  /** Helper intended for diagnostics and tests (e.g. checking PRAGMA settings). */
  getJournalMode(): string {
    this.assertOpen();
    const row = this.db.prepare('PRAGMA journal_mode').get();
    return requireString(row ?? {}, 'journal_mode');
  }

  /** Helper intended for diagnostics and tests. */
  getBusyTimeoutMs(): number {
    this.assertOpen();
    const row = this.db.prepare('PRAGMA busy_timeout').get();
    return requireNumber(row ?? {}, 'timeout');
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error('SqliteStore is already closed');
    }
  }

  private readCurrentGroupGeneration(platform: Platform, groupId: string): number {
    const row = this.db
      .prepare(
        `
        SELECT generation
        FROM group_session_generations
        WHERE platform = ? AND group_id = ?
      `,
      )
      .get(platform, groupId);
    if (row === undefined) {
      return 0;
    }
    return requireSafeNonNegativeInteger(requireNumber(row, 'generation'), 'generation');
  }

  private withWriteTransaction<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error: unknown) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if transaction was already aborted by SQLite.
      }
      throw error;
    }
  }
}
