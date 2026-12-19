import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { APP_SLUG } from '../config/constants.js';
import { isPlatform, type Platform } from '../core/events.js';
import { acquireDataDirLock, type DataDirLockOptions } from './data-dir-lock.js';
import type { GroupStateActivityOverride, GroupStateSendabilityStatus } from './types.js';

export const GROUP_RECOVERY_SUPPORTED_USER_VERSION = 18;
export const GROUP_SELECTOR_HEX_LENGTH = 16;

const SELECTOR_HASH_PREFIX = `${APP_SLUG}:group-selector:v1`;
const QQBOT_SELECTOR_PATTERN = /^qqbot:[0-9a-f]{16}$/;
const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const REQUIRED_TABLES = [
  'messages',
  'group_states',
  'group_session_generations',
  'budget_usage',
  'daily_send_counts',
  'group_summaries',
  'member_notes',
  'memory_optout',
  'memory_usage',
] as const;
const REQUIRED_GROUP_STATE_COLUMNS = [
  'platform',
  'group_id',
  'admin_muted',
  'sendability_status',
  'last_sendability_timestamp',
  'activity_override',
  'updated_at',
] as const;
const REQUIRED_MESSAGE_COLUMNS = ['platform', 'group_id', 'timestamp'] as const;

export type GroupRecoveryErrorReason =
  | 'invalid_selector'
  | 'invalid_timestamp'
  | 'db_unavailable'
  | 'sidecar_present'
  | 'unsupported_database'
  | 'group_not_found'
  | 'ambiguous_selector'
  | 'platform_muted'
  | 'already_sendable'
  | 'state_changed';

export class GroupRecoveryError extends Error {
  public readonly reason: GroupRecoveryErrorReason;

  constructor(reason: GroupRecoveryErrorReason) {
    super(`group_recovery:${reason}`);
    this.name = 'GroupRecoveryError';
    this.reason = reason;
  }
}

export interface GroupStatusEntry {
  readonly selector: string;
  readonly platform: Platform;
  readonly sendabilityStatus: GroupStateSendabilityStatus;
  readonly adminMuted: boolean;
  readonly lastSendabilityTimestamp: number | null;
  readonly activityOverride: GroupStateActivityOverride | null;
  readonly updatedAt: number;
  readonly messageCount: number;
  readonly latestMessageAt: number | null;
  readonly recoverable: boolean;
}

export interface GroupStatusSnapshot {
  readonly total: number;
  readonly recoverableCount: number;
  readonly groups: readonly GroupStatusEntry[];
}

export interface GroupRecoveryPreviewResult {
  readonly selector: string;
  readonly before: GroupStatusEntry;
  readonly plannedSendabilityStatus: 'sendable';
  readonly plannedLastSendabilityTimestamp: number;
  readonly plannedUpdatedAt: number;
}

export interface GroupRecoveryWriteResult {
  readonly selector: string;
  readonly before: GroupStatusEntry;
  readonly after: GroupStatusEntry;
}

export type GroupSelectorFn = (platform: Platform, groupId: string) => string;

export interface GroupRecoveryReadOptions {
  readonly computeSelector?: GroupSelectorFn;
}

export interface GroupRecoveryClockOptions extends GroupRecoveryReadOptions {
  readonly clock?: { now(): number };
}

export interface GroupRecoveryWriteOptions extends GroupRecoveryClockOptions {
  readonly lockOptions?: DataDirLockOptions;
}

interface InternalGroupStateRow {
  readonly platform: Platform;
  readonly groupId: string;
  readonly adminMuted: boolean;
  readonly sendabilityStatus: GroupStateSendabilityStatus;
  readonly lastSendabilityTimestamp: number | null;
  readonly activityOverride: GroupStateActivityOverride | null;
  readonly updatedAt: number;
}

interface MessageStats {
  readonly messageCount: number;
  readonly latestMessageAt: number | null;
}

export function formatGroupSelector(platform: Platform, groupId: string): string {
  const digest = createHash('sha256')
    .update(`${SELECTOR_HASH_PREFIX}\0${platform.length}:${platform}\0${groupId}`, 'utf8')
    .digest('hex')
    .slice(0, GROUP_SELECTOR_HEX_LENGTH);
  return `${platform}:${digest}`;
}

export function isValidQqbotGroupSelector(selector: string): boolean {
  return QQBOT_SELECTOR_PATTERN.test(selector);
}

function readSafeInteger(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  if (
    typeof value === 'bigint' &&
    value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(value);
  }
  return null;
}

function readNonNegativeInteger(value: SQLOutputValue | undefined): number | null {
  const parsed = readSafeInteger(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function hasSqliteMagicHeader(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.allocUnsafe(SQLITE_HEADER_MAGIC.length);
    let offset = 0;
    while (offset < header.length) {
      const bytesRead = readSync(fd, header, offset, header.length - offset, offset);
      if (bytesRead === 0) {
        return false;
      }
      offset += bytesRead;
    }
    return header.toString('ascii') === SQLITE_HEADER_MAGIC;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        void 0;
      }
    }
  }
}

function resolveExistingDatabaseFile(dbPath: string): string {
  if (dbPath.trim().length === 0) {
    throw new GroupRecoveryError('db_unavailable');
  }
  let realPath: string;
  try {
    const initialStat = statSync(dbPath);
    if (!initialStat.isFile() || initialStat.size < SQLITE_HEADER_MAGIC.length) {
      throw new GroupRecoveryError('db_unavailable');
    }
    realPath = realpathSync(dbPath);
    const resolvedStat = statSync(realPath);
    if (!resolvedStat.isFile() || resolvedStat.size < SQLITE_HEADER_MAGIC.length) {
      throw new GroupRecoveryError('db_unavailable');
    }
  } catch (error: unknown) {
    if (error instanceof GroupRecoveryError) {
      throw error;
    }
    throw new GroupRecoveryError('db_unavailable');
  }

  if (!hasSqliteMagicHeader(realPath)) {
    throw new GroupRecoveryError('db_unavailable');
  }
  return realPath;
}

function assertNoSidecarFiles(realPath: string): void {
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${realPath}${suffix}`))) {
    throw new GroupRecoveryError('sidecar_present');
  }
}

function assertValidClockNow(clock?: { now(): number }): number {
  const nowMs = (clock ?? { now: () => Date.now() }).now();
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new GroupRecoveryError('invalid_timestamp');
  }
  return nowMs;
}

function assertSupportedDatabase(db: DatabaseSync): void {
  let version: number | null;
  try {
    version = readNonNegativeInteger(db.prepare('PRAGMA user_version').get()?.['user_version']);
  } catch {
    throw new GroupRecoveryError('db_unavailable');
  }

  if (version !== GROUP_RECOVERY_SUPPORTED_USER_VERSION) {
    throw new GroupRecoveryError('unsupported_database');
  }

  const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
  const tableRows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
    .all(...REQUIRED_TABLES);
  const presentTables = new Set(tableRows.map((row) => String(row['name'])));
  if (REQUIRED_TABLES.some((table) => !presentTables.has(table))) {
    throw new GroupRecoveryError('unsupported_database');
  }

  const groupStateColumns = db.prepare('PRAGMA table_info(group_states)').all();
  const groupStateColumnMap = new Map<string, number>();
  for (const col of groupStateColumns) {
    const name = col['name'];
    const pk = readNonNegativeInteger(col['pk']);
    if (typeof name !== 'string' || pk === null) {
      throw new GroupRecoveryError('unsupported_database');
    }
    groupStateColumnMap.set(name, pk);
  }
  if (REQUIRED_GROUP_STATE_COLUMNS.some((col) => !groupStateColumnMap.has(col))) {
    throw new GroupRecoveryError('unsupported_database');
  }
  const pkColumns = [...groupStateColumnMap.entries()]
    .filter(([, pk]) => pk > 0)
    .sort((left, right) => left[1] - right[1])
    .map(([name]) => name);
  if (pkColumns.length !== 2 || pkColumns[0] !== 'platform' || pkColumns[1] !== 'group_id') {
    throw new GroupRecoveryError('unsupported_database');
  }

  const messageColumns = db.prepare('PRAGMA table_info(messages)').all();
  const messageColumnNames = new Set(
    messageColumns
      .map((col) => col['name'])
      .filter((name): name is string => typeof name === 'string'),
  );
  if (REQUIRED_MESSAGE_COLUMNS.some((col) => !messageColumnNames.has(col))) {
    throw new GroupRecoveryError('unsupported_database');
  }
}

function parseGroupStateRow(row: Record<string, SQLOutputValue>): InternalGroupStateRow {
  const rawPlatform = row['platform'];
  if (!isPlatform(rawPlatform)) {
    throw new GroupRecoveryError('unsupported_database');
  }
  const rawGroupId = row['group_id'];
  if (typeof rawGroupId !== 'string' || rawGroupId.length === 0) {
    throw new GroupRecoveryError('unsupported_database');
  }
  const rawAdminMuted = readSafeInteger(row['admin_muted']);
  if (rawAdminMuted !== 0 && rawAdminMuted !== 1) {
    throw new GroupRecoveryError('unsupported_database');
  }
  const rawStatus = row['sendability_status'];
  if (rawStatus !== 'sendable' && rawStatus !== 'muted' && rawStatus !== 'removed') {
    throw new GroupRecoveryError('unsupported_database');
  }
  const rawLastTs = row['last_sendability_timestamp'];
  let lastSendabilityTimestamp: number | null;
  if (rawLastTs === null || rawLastTs === undefined) {
    lastSendabilityTimestamp = null;
  } else {
    const parsedLastTs = readSafeInteger(rawLastTs);
    if (parsedLastTs === null) {
      throw new GroupRecoveryError('unsupported_database');
    }
    lastSendabilityTimestamp = parsedLastTs;
  }
  const rawActivity = row['activity_override'];
  let activityOverride: GroupStateActivityOverride | null;
  if (rawActivity === null || rawActivity === undefined) {
    activityOverride = null;
  } else if (rawActivity === 'quiet' || rawActivity === 'normal' || rawActivity === 'lively') {
    activityOverride = rawActivity;
  } else {
    throw new GroupRecoveryError('unsupported_database');
  }
  const updatedAt = readSafeInteger(row['updated_at']);
  if (updatedAt === null) {
    throw new GroupRecoveryError('unsupported_database');
  }

  return {
    platform: rawPlatform,
    groupId: rawGroupId,
    adminMuted: rawAdminMuted === 1,
    sendabilityStatus: rawStatus,
    lastSendabilityTimestamp,
    activityOverride,
    updatedAt,
  };
}

function readMessageStatsForGroup(
  db: DatabaseSync,
  platform: Platform,
  groupId: string,
): MessageStats {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS message_count, MAX(timestamp) AS latest_message_at FROM messages WHERE platform = ? AND group_id = ?',
    )
    .get(platform, groupId);
  const messageCount = readNonNegativeInteger(row?.['message_count']);
  if (messageCount === null) {
    throw new GroupRecoveryError('unsupported_database');
  }
  if (messageCount === 0) {
    return { messageCount: 0, latestMessageAt: null };
  }
  const latestMessageAt = readSafeInteger(row?.['latest_message_at']);
  if (latestMessageAt === null) {
    throw new GroupRecoveryError('unsupported_database');
  }
  return { messageCount, latestMessageAt };
}

function toStatusEntry(
  row: InternalGroupStateRow,
  selector: string,
  stats: MessageStats,
): GroupStatusEntry {
  return {
    selector,
    platform: row.platform,
    sendabilityStatus: row.sendabilityStatus,
    adminMuted: row.adminMuted,
    lastSendabilityTimestamp: row.lastSendabilityTimestamp,
    activityOverride: row.activityOverride,
    updatedAt: row.updatedAt,
    messageCount: stats.messageCount,
    latestMessageAt: stats.latestMessageAt,
    recoverable: row.platform === 'qqbot' && row.sendabilityStatus === 'removed',
  };
}

function compareStatusEntries(left: GroupStatusEntry, right: GroupStatusEntry): number {
  const platformRank = (platform: Platform): number => (platform === 'qqbot' ? 0 : 1);
  const platformDiff = platformRank(left.platform) - platformRank(right.platform);
  if (platformDiff !== 0) {
    return platformDiff;
  }
  if (left.platform !== right.platform) {
    return left.platform < right.platform ? -1 : 1;
  }
  const statusRank = (status: GroupStateSendabilityStatus): number => {
    if (status === 'removed') {
      return 0;
    }
    if (status === 'muted') {
      return 1;
    }
    return 2;
  };
  const statusDiff = statusRank(left.sendabilityStatus) - statusRank(right.sendabilityStatus);
  if (statusDiff !== 0) {
    return statusDiff;
  }
  if (left.selector === right.selector) {
    return 0;
  }
  return left.selector < right.selector ? -1 : 1;
}

function findUniqueQqbotTarget(
  db: DatabaseSync,
  selector: string,
  computeSelector: GroupSelectorFn,
): InternalGroupStateRow {
  const rows = db
    .prepare(
      `SELECT platform, group_id, admin_muted, sendability_status, last_sendability_timestamp, activity_override, updated_at
       FROM group_states
       WHERE platform = 'qqbot'`,
    )
    .all();

  const matches: InternalGroupStateRow[] = [];
  for (const rawRow of rows) {
    const parsed = parseGroupStateRow(rawRow);
    if (computeSelector(parsed.platform, parsed.groupId) === selector) {
      matches.push(parsed);
    }
  }

  if (matches.length === 0) {
    throw new GroupRecoveryError('group_not_found');
  }
  if (matches.length > 1) {
    throw new GroupRecoveryError('ambiguous_selector');
  }
  return matches[0]!;
}

function assertTargetIsRecoverable(target: InternalGroupStateRow): void {
  if (target.sendabilityStatus === 'muted') {
    throw new GroupRecoveryError('platform_muted');
  }
  if (target.sendabilityStatus === 'sendable') {
    throw new GroupRecoveryError('already_sendable');
  }
  if (target.sendabilityStatus !== 'removed') {
    throw new GroupRecoveryError('unsupported_database');
  }
}

function computeNextRecoveryTimestamps(
  target: InternalGroupStateRow,
  nowMs: number,
): { readonly nextLastSendabilityTimestamp: number; readonly nextUpdatedAt: number } {
  const nextLastSendabilityTimestamp =
    target.lastSendabilityTimestamp !== null
      ? Math.max(nowMs, target.lastSendabilityTimestamp)
      : target.updatedAt > 0
        ? Math.max(nowMs, target.updatedAt)
        : nowMs;
  const nextUpdatedAt = Math.max(nowMs, target.updatedAt, target.lastSendabilityTimestamp ?? 0);
  return { nextLastSendabilityTimestamp, nextUpdatedAt };
}

function readTotalChanges(db: DatabaseSync): number {
  const row = db.prepare('SELECT total_changes() AS total_changes').get();
  const totalChanges = readNonNegativeInteger(row?.['total_changes']);
  if (totalChanges === null) {
    throw new GroupRecoveryError('state_changed');
  }
  return totalChanges;
}

function closeQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) {
    return;
  }
  try {
    db.close();
  } catch {
    void 0;
  }
}

async function settleQuietly(action: () => void | Promise<void>): Promise<void> {
  try {
    await action();
  } catch {
    void 0;
  }
}

export function inspectGroupStates(
  dbPath: string,
  options: GroupRecoveryReadOptions = {},
): GroupStatusSnapshot {
  const computeSelector = options.computeSelector ?? formatGroupSelector;
  const realPath = resolveExistingDatabaseFile(dbPath);
  assertNoSidecarFiles(realPath);

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`${pathToFileURL(realPath).href}?immutable=1`, { readOnly: true });
    assertSupportedDatabase(db);

    const rawRows = db
      .prepare(
        `SELECT platform, group_id, admin_muted, sendability_status, last_sendability_timestamp, activity_override, updated_at
         FROM group_states`,
      )
      .all();

    const seenSelectors = new Set<string>();
    const entries: GroupStatusEntry[] = [];

    for (const rawRow of rawRows) {
      const parsed = parseGroupStateRow(rawRow);
      const selector = computeSelector(parsed.platform, parsed.groupId);
      if (seenSelectors.has(selector)) {
        throw new GroupRecoveryError('ambiguous_selector');
      }
      seenSelectors.add(selector);
      const stats = readMessageStatsForGroup(db, parsed.platform, parsed.groupId);
      entries.push(toStatusEntry(parsed, selector, stats));
    }

    entries.sort(compareStatusEntries);
    const recoverableCount = entries.filter((entry) => entry.recoverable).length;
    return {
      total: entries.length,
      recoverableCount,
      groups: entries,
    };
  } finally {
    closeQuietly(db);
  }
}

export function previewGroupRecovery(
  dbPath: string,
  selector: string,
  options: GroupRecoveryClockOptions = {},
): GroupRecoveryPreviewResult {
  if (!isValidQqbotGroupSelector(selector)) {
    throw new GroupRecoveryError('invalid_selector');
  }
  const nowMs = assertValidClockNow(options.clock);
  const computeSelector = options.computeSelector ?? formatGroupSelector;
  const realPath = resolveExistingDatabaseFile(dbPath);
  assertNoSidecarFiles(realPath);

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`${pathToFileURL(realPath).href}?immutable=1`, { readOnly: true });
    assertSupportedDatabase(db);

    const target = findUniqueQqbotTarget(db, selector, computeSelector);
    assertTargetIsRecoverable(target);

    const stats = readMessageStatsForGroup(db, target.platform, target.groupId);
    const before = toStatusEntry(target, selector, stats);
    const { nextLastSendabilityTimestamp, nextUpdatedAt } = computeNextRecoveryTimestamps(
      target,
      nowMs,
    );

    return {
      selector,
      before,
      plannedSendabilityStatus: 'sendable',
      plannedLastSendabilityTimestamp: nextLastSendabilityTimestamp,
      plannedUpdatedAt: nextUpdatedAt,
    };
  } finally {
    closeQuietly(db);
  }
}

export async function recoverRemovedQqbotGroup(
  dbPath: string,
  selector: string,
  options: GroupRecoveryWriteOptions = {},
): Promise<GroupRecoveryWriteResult> {
  if (!isValidQqbotGroupSelector(selector)) {
    throw new GroupRecoveryError('invalid_selector');
  }
  const nowMs = assertValidClockNow(options.clock);
  const computeSelector = options.computeSelector ?? formatGroupSelector;
  const realPath = resolveExistingDatabaseFile(dbPath);
  const lock = await acquireDataDirLock(path.dirname(realPath), options.lockOptions);

  let db: DatabaseSync | undefined;
  let inTransaction = false;

  try {
    const lockedRealPath = resolveExistingDatabaseFile(realPath);
    if (lockedRealPath !== realPath) {
      throw new GroupRecoveryError('db_unavailable');
    }
    assertNoSidecarFiles(realPath);

    db = new DatabaseSync(`${pathToFileURL(realPath).href}?mode=rw`);
    db.exec('BEGIN IMMEDIATE');
    inTransaction = true;

    assertSupportedDatabase(db);

    const target = findUniqueQqbotTarget(db, selector, computeSelector);
    assertTargetIsRecoverable(target);

    const stats = readMessageStatsForGroup(db, target.platform, target.groupId);
    const before = toStatusEntry(target, selector, stats);
    const { nextLastSendabilityTimestamp, nextUpdatedAt } = computeNextRecoveryTimestamps(
      target,
      nowMs,
    );

    const totalChangesBefore = readTotalChanges(db);
    const updated = db
      .prepare(
        `UPDATE group_states
         SET sendability_status = 'sendable',
             last_sendability_timestamp = CASE
               WHEN last_sendability_timestamp IS NOT NULL THEN MAX(?, last_sendability_timestamp)
               WHEN updated_at > 0 THEN MAX(?, updated_at)
               ELSE ?
             END,
             updated_at = MAX(?, updated_at, COALESCE(last_sendability_timestamp, 0))
         WHERE platform = 'qqbot'
           AND group_id = ?
           AND sendability_status = 'removed'`,
      )
      .run(nowMs, nowMs, nowMs, nowMs, target.groupId);

    const totalChangesAfter = readTotalChanges(db);
    if (Number(updated.changes) !== 1 || totalChangesAfter - totalChangesBefore !== 1) {
      throw new GroupRecoveryError('state_changed');
    }

    const afterRaw = db
      .prepare(
        `SELECT platform, group_id, admin_muted, sendability_status, last_sendability_timestamp, activity_override, updated_at
         FROM group_states
         WHERE platform = 'qqbot' AND group_id = ?`,
      )
      .get(target.groupId);
    if (afterRaw === undefined) {
      throw new GroupRecoveryError('state_changed');
    }

    const afterParsed = parseGroupStateRow(afterRaw);
    if (
      afterParsed.sendabilityStatus !== 'sendable' ||
      afterParsed.adminMuted !== target.adminMuted ||
      afterParsed.activityOverride !== target.activityOverride ||
      afterParsed.lastSendabilityTimestamp !== nextLastSendabilityTimestamp ||
      afterParsed.updatedAt !== nextUpdatedAt
    ) {
      throw new GroupRecoveryError('state_changed');
    }

    db.exec('COMMIT');
    inTransaction = false;

    return {
      selector,
      before,
      after: toStatusEntry(afterParsed, selector, stats),
    };
  } catch (error: unknown) {
    if (inTransaction && db !== undefined) {
      await settleQuietly(() => db?.exec('ROLLBACK'));
    }
    throw error;
  } finally {
    await settleQuietly(() => db?.close());
    await settleQuietly(() => lock.release());
  }
}
