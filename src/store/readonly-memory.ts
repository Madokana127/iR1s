import { constants as fsConstants, existsSync, realpathSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isPlatform, type Platform } from '../core/events.js';
import type { GroupSummaryRecord, MemberNoteRecord } from './types.js';

export interface ReadMemorySnapshotOptions {
  /** Only return this platform's groups. */
  readonly platform?: Platform;
  /** Only return this group. */
  readonly groupId?: string;
  /** Epoch milliseconds of the hour whose memory usage should be reported. */
  readonly hourStart?: number;
  readonly busyTimeoutMs?: number;
}

export interface MemoryGroupSnapshot {
  readonly platform: Platform;
  readonly groupId: string;
  readonly summary: GroupSummaryRecord | null;
  readonly notes: readonly MemberNoteRecord[];
  readonly optedOutUserIds: readonly string[];
}

export type ReadOnlyMemorySnapshotResult =
  | {
      readonly ok: true;
      readonly groups: readonly MemoryGroupSnapshot[];
      readonly hourlyUsedTokens: number;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

const DEFAULT_READONLY_BUSY_TIMEOUT_MS = 500;
const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';
const SQLITE_HEADER_PROBE_BYTES = 20;
const MEMORY_TABLES = [
  'group_summaries',
  'member_notes',
  'memory_optout',
  'memory_usage',
  'embeddings',
] as const;

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireString(row: Record<string, SQLOutputValue>, field: string): string {
  const value = row[field];
  if (typeof value !== 'string') {
    throw new Error(`Expected string column "${field}", got ${typeof value}`);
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

function requirePlatform(row: Record<string, SQLOutputValue>): Platform {
  const value = row['platform'];
  if (!isPlatform(value)) {
    throw new Error(`Unexpected platform value: ${String(value)}`);
  }
  return value;
}

function rowToGroupSummary(row: Record<string, SQLOutputValue>): GroupSummaryRecord {
  return {
    platform: requirePlatform(row),
    groupId: requireString(row, 'group_id'),
    summary: requireString(row, 'summary'),
    coveredUntilId: requireNumber(row, 'covered_until_id'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

function rowToMemberNote(row: Record<string, SQLOutputValue>): MemberNoteRecord {
  return {
    platform: requirePlatform(row),
    groupId: requireString(row, 'group_id'),
    userId: requireString(row, 'user_id'),
    note: requireString(row, 'note'),
    updatedAt: requireNumber(row, 'updated_at'),
  };
}

async function probeSqliteWalHeaderOnly(
  filePath: string,
): Promise<{ readonly emptyFile: boolean; readonly isWalHeader: boolean }> {
  const nonBlockFlag = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | nonBlockFlag);
    const buf = Buffer.allocUnsafe(SQLITE_HEADER_PROBE_BYTES);
    let totalRead = 0;
    while (totalRead < SQLITE_HEADER_PROBE_BYTES) {
      const { bytesRead } = await handle.read(
        buf,
        totalRead,
        SQLITE_HEADER_PROBE_BYTES - totalRead,
        totalRead,
      );
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead === 0) {
      return { emptyFile: true, isWalHeader: false };
    }
    if (totalRead < SQLITE_HEADER_PROBE_BYTES) {
      return { emptyFile: false, isWalHeader: false };
    }
    const headerMagic = buf.subarray(0, SQLITE_HEADER_MAGIC.length).toString('ascii');
    if (headerMagic !== SQLITE_HEADER_MAGIC) {
      return { emptyFile: false, isWalHeader: false };
    }
    const isWalHeader = buf[18] === 2 || buf[19] === 2;
    return { emptyFile: false, isWalHeader };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Reads the memory tables strictly read-only without acquiring `data-dir-lock` or running
 * migrations. Uses the same safe open strategy as `readExtensionApprovalsReadOnly`: cleanly
 * closed WAL databases with no sidecar files are opened with `?immutable=1` so this never
 * creates `-wal`/`-shm` files. Missing file, empty file, pre-v14 schema, and unreadable
 * databases all degrade gracefully (`ok: true` with no data for the first three cases).
 */
export async function readMemorySnapshotReadOnly(
  dbPath: string,
  options: ReadMemorySnapshotOptions = {},
): Promise<ReadOnlyMemorySnapshotResult> {
  const rawTimeout = options.busyTimeoutMs ?? DEFAULT_READONLY_BUSY_TIMEOUT_MS;
  const busyTimeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout >= 0
      ? Math.floor(rawTimeout)
      : DEFAULT_READONLY_BUSY_TIMEOUT_MS;

  const resolvedPath = path.resolve(dbPath);

  let st;
  try {
    st = await stat(resolvedPath);
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: true, groups: [], hourlyUsedTokens: 0 };
    }
    return {
      ok: false,
      reason: `无法访问数据库文件 (${code ?? getErrorMessage(error)})`,
    };
  }

  if (!st.isFile()) {
    return { ok: false, reason: '数据库路径不是普通文件' };
  }

  const realDbPath = (() => {
    try {
      return realpathSync(resolvedPath);
    } catch {
      return resolvedPath;
    }
  })();

  const hasCompanionFiles =
    existsSync(`${realDbPath}-wal`) ||
    existsSync(`${realDbPath}-shm`) ||
    existsSync(`${realDbPath}-journal`);

  let openTarget: string = realDbPath;
  if (!hasCompanionFiles) {
    try {
      const probe = await probeSqliteWalHeaderOnly(realDbPath);
      if (probe.emptyFile) {
        return { ok: true, groups: [], hourlyUsedTokens: 0 };
      }
      if (probe.isWalHeader) {
        openTarget = `${pathToFileURL(realDbPath).href}?immutable=1`;
      }
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      return {
        ok: false,
        reason: `无法读取数据库文件 (${code ?? getErrorMessage(error)})`,
      };
    }
  }

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(openTarget, { readOnly: true, timeout: busyTimeoutMs });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

    const tablePlaceholders = MEMORY_TABLES.map(() => '?').join(', ');
    const tableRows = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tablePlaceholders})`,
      )
      .all(...MEMORY_TABLES);
    const presentTables = new Set(tableRows.map((row) => requireString(row, 'name')));
    if (MEMORY_TABLES.some((table) => !presentTables.has(table))) {
      // Pre-v14 database: no memory data yet is a successful, empty result.
      return { ok: true, groups: [], hourlyUsedTokens: 0 };
    }

    const filters: string[] = [];
    const filterParams: SQLInputValue[] = [];
    if (options.platform !== undefined) {
      filters.push('platform = ?');
      filterParams.push(options.platform);
    }
    if (options.groupId !== undefined) {
      filters.push('group_id = ?');
      filterParams.push(options.groupId);
    }
    const whereSql = filters.length > 0 ? ` WHERE ${filters.join(' AND ')}` : '';

    const keyRows = db
      .prepare(
        `
        SELECT platform, group_id FROM group_summaries${whereSql}
        UNION
        SELECT platform, group_id FROM member_notes${whereSql}
        UNION
        SELECT platform, group_id FROM memory_optout${whereSql}
        ORDER BY platform ASC, group_id ASC
      `,
      )
      .all(...filterParams, ...filterParams, ...filterParams);

    const summaryStatement = db.prepare(
      `
      SELECT platform, group_id, summary, covered_until_id, updated_at
      FROM group_summaries
      WHERE platform = ? AND group_id = ?
    `,
    );
    const notesStatement = db.prepare(
      `
      SELECT platform, group_id, user_id, note, updated_at
      FROM member_notes
      WHERE platform = ? AND group_id = ?
      ORDER BY user_id ASC
    `,
    );
    const optOutStatement = db.prepare(
      `
      SELECT user_id FROM memory_optout
      WHERE platform = ? AND group_id = ?
      ORDER BY user_id ASC
    `,
    );

    const groups: MemoryGroupSnapshot[] = keyRows.map((row) => {
      const platform = requirePlatform(row);
      const groupId = requireString(row, 'group_id');
      const summaryRow = summaryStatement.get(platform, groupId);
      const notes = notesStatement
        .all(platform, groupId)
        .map((noteRow) => rowToMemberNote(noteRow));
      const optedOutUserIds = optOutStatement
        .all(platform, groupId)
        .map((optOutRow) => requireString(optOutRow, 'user_id'));
      return {
        platform,
        groupId,
        summary: summaryRow === undefined ? null : rowToGroupSummary(summaryRow),
        notes,
        optedOutUserIds,
      };
    });

    let hourlyUsedTokens = 0;
    if (
      typeof options.hourStart === 'number' &&
      Number.isFinite(options.hourStart) &&
      options.hourStart >= 0
    ) {
      const usageRow = db
        .prepare('SELECT COALESCE(SUM(tokens), 0) AS tokens FROM memory_usage WHERE hour_start = ?')
        .get(Math.trunc(options.hourStart));
      hourlyUsedTokens = usageRow === undefined ? 0 : requireNumber(usageRow, 'tokens');
    }

    return { ok: true, groups, hourlyUsedTokens };
  } catch (error: unknown) {
    return { ok: false, reason: getErrorMessage(error) };
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        // Ignore close error on read-only inspection cleanup.
      }
    }
  }
}
