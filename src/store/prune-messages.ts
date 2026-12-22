import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { acquireDataDirLock } from './data-dir-lock.js';

export const PRUNE_MESSAGES_SUPPORTED_USER_VERSION = 20;
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const REQUIRED_TABLES = [
  'messages',
  'messages_fts',
  'message_media',
  'group_session_generations',
  'group_summaries',
  'member_notes',
  'memory_optout',
  'memory_usage',
] as const;
const REQUIRED_TRIGGER = 'messages_ad';

export interface MessagePruneCounts {
  readonly total: number;
  readonly older: number;
}

export type PruneMessagesStatus = 'cancelled' | 'empty' | 'deleted';

export interface PruneMessagesResult {
  readonly status: PruneMessagesStatus;
  readonly counts: MessagePruneCounts;
}

export type PruneMessagesErrorReason = 'invalid_cutoff' | 'unsupported_database' | 'count_mismatch';

export class PruneMessagesError extends Error {
  public readonly reason: PruneMessagesErrorReason;

  constructor(reason: PruneMessagesErrorReason) {
    super(`prune_messages:${reason}`);
    this.name = 'PruneMessagesError';
    this.reason = reason;
  }
}

function readCount(value: SQLOutputValue | undefined): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  return null;
}

export function readPruneCounts(db: DatabaseSync, cutoffMs: number): MessagePruneCounts {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS total, COUNT(CASE WHEN timestamp < ? THEN 1 END) AS older FROM messages',
    )
    .get(cutoffMs);
  const total = readCount(row?.['total']);
  const older = readCount(row?.['older']);
  if (total === null || older === null) {
    throw new PruneMessagesError('unsupported_database');
  }
  return { total, older };
}

function assertSupportedDatabase(db: DatabaseSync): void {
  const version = readCount(db.prepare('PRAGMA user_version').get()?.['user_version']);
  if (version !== PRUNE_MESSAGES_SUPPORTED_USER_VERSION) {
    throw new PruneMessagesError('unsupported_database');
  }
  const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
  const tableRows = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`)
    .all(...REQUIRED_TABLES);
  const presentTables = new Set(tableRows.map((row) => String(row['name'])));
  if (REQUIRED_TABLES.some((table) => !presentTables.has(table))) {
    throw new PruneMessagesError('unsupported_database');
  }
  const trigger = db
    .prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name = ?")
    .get(REQUIRED_TRIGGER);
  if (trigger === undefined || trigger['tbl_name'] !== 'messages') {
    throw new PruneMessagesError('unsupported_database');
  }
}

async function settleQuietly(action: () => void | Promise<void>): Promise<void> {
  try {
    await action();
  } catch {
    return;
  }
}

export async function pruneMessages(
  dbPath: string,
  cutoffMs: number,
  confirm: (counts: MessagePruneCounts) => Promise<boolean>,
): Promise<PruneMessagesResult> {
  if (!Number.isSafeInteger(cutoffMs)) {
    throw new PruneMessagesError('invalid_cutoff');
  }

  const resolvedPath = path.resolve(dbPath);
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${resolvedPath}${suffix}`))) {
    throw new PruneMessagesError('unsupported_database');
  }

  const lock = await acquireDataDirLock(path.dirname(resolvedPath));
  let db: DatabaseSync | undefined;

  try {
    if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${resolvedPath}${suffix}`))) {
      throw new PruneMessagesError('unsupported_database');
    }

    db = new DatabaseSync(`${pathToFileURL(resolvedPath).href}?mode=rw`);
    db.exec('BEGIN IMMEDIATE');
    assertSupportedDatabase(db);
    const counts = readPruneCounts(db, cutoffMs);

    if (counts.older === 0) {
      db.exec('COMMIT');
      return { status: 'empty', counts };
    }

    const accepted = await confirm({ ...counts });
    if (accepted !== true) {
      db.exec('ROLLBACK');
      return { status: 'cancelled', counts };
    }

    db.prepare(
      `UPDATE member_notes AS n
       SET pruned_last_activity_at = MAX(
         COALESCE(n.pruned_last_activity_at, 0),
         COALESCE((
           SELECT MAX(m.timestamp) FROM messages m
           WHERE m.platform = n.platform
             AND m.group_id = n.group_id
             AND m.sender_id = n.user_id
             AND m.timestamp < ?
         ), 0)
       )
       WHERE EXISTS (
         SELECT 1 FROM messages m
         WHERE m.platform = n.platform
           AND m.group_id = n.group_id
           AND m.sender_id = n.user_id
           AND m.timestamp < ?
       )`,
    ).run(cutoffMs, cutoffMs);

    db.prepare(
      `DELETE FROM message_media
       WHERE EXISTS (
         SELECT 1 FROM messages m
         WHERE m.platform = message_media.platform
           AND m.group_id = message_media.group_id
           AND m.message_id = message_media.message_id
           AND m.timestamp < ?
       )`,
    ).run(cutoffMs);

    const deleted = db.prepare('DELETE FROM messages WHERE timestamp < ?').run(cutoffMs);
    if (Number(deleted.changes) !== counts.older) {
      throw new PruneMessagesError('count_mismatch');
    }

    db.exec('COMMIT');
    return { status: 'deleted', counts };
  } catch (error: unknown) {
    if (db !== undefined) {
      await settleQuietly(() => db?.exec('ROLLBACK'));
    }
    throw error;
  } finally {
    await settleQuietly(() => db?.close());
    await settleQuietly(() => lock.release());
  }
}
