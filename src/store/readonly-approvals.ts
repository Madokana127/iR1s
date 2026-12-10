import { constants as fsConstants, existsSync, realpathSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { ExtensionApprovalRecord } from './types.js';

export interface ReadExtensionApprovalsOptions {
  readonly extensionId?: string;
  readonly busyTimeoutMs?: number;
}

export type ReadOnlyExtensionApprovalsResult =
  | {
      readonly ok: true;
      readonly approvals: readonly ExtensionApprovalRecord[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

const DEFAULT_READONLY_BUSY_TIMEOUT_MS = 500;
const SQLITE_HEADER_MAGIC = 'SQLite format 3\0';
const SQLITE_HEADER_PROBE_BYTES = 20;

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
 * Reads `extension_approvals` rows strictly read-only without acquiring `data-dir-lock`
 * or running migrations. Never creates files when NO `-wal`/`-shm`/`-journal` sidecar
 * exists (cleanly closed WAL DBs use `?immutable=1`); note that if `-wal` exists without
 * `-shm`, a normal read-only SQLite open may still create the `-shm` shared-memory file.
 * Never throws on missing DB file, missing table (pre-v13), or corrupt/locked DBs.
 */
export async function readExtensionApprovalsReadOnly(
  dbPath: string,
  options: ReadExtensionApprovalsOptions = {},
): Promise<ReadOnlyExtensionApprovalsResult> {
  if (
    options.extensionId !== undefined &&
    (options.extensionId.length === 0 || options.extensionId !== options.extensionId.trim())
  ) {
    return { ok: false, reason: '无效的扩展 id 查询参数' };
  }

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
      return { ok: true, approvals: [] };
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
        return { ok: true, approvals: [] };
      }
      if (probe.isWalHeader) {
        // Cleanly closed WAL DB with no -wal/-shm/-journal companion files:
        // open immutable so SQLite never creates -wal/-shm sidecar files on read-only inspection.
        // Worst effect of racing with a starting bot is a stale/false "unapproved" in READ-ONLY
        // display; bot startup re-reads with a real connection and approve reads after taking the lock.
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
    db = new DatabaseSync(openTarget, {
      readOnly: true,
      timeout: busyTimeoutMs,
    });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);

    const tableRow = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'extension_approvals'",
      )
      .get();
    if (tableRow === undefined) {
      return { ok: true, approvals: [] };
    }

    const rows =
      options.extensionId !== undefined
        ? db
            .prepare(
              `
              SELECT extension_id, manifest_hash, approved_at
              FROM extension_approvals
              WHERE extension_id = ?
              ORDER BY approved_at DESC, extension_id ASC, manifest_hash ASC
            `,
            )
            .all(options.extensionId)
        : db
            .prepare(
              `
              SELECT extension_id, manifest_hash, approved_at
              FROM extension_approvals
              ORDER BY approved_at DESC, extension_id ASC, manifest_hash ASC
            `,
            )
            .all();

    const approvals: ExtensionApprovalRecord[] = rows.map((row) => ({
      extensionId: requireString(row, 'extension_id'),
      manifestHash: requireString(row, 'manifest_hash'),
      approvedAt: requireNumber(row, 'approved_at'),
    }));

    return { ok: true, approvals };
  } catch (error: unknown) {
    return {
      ok: false,
      reason: getErrorMessage(error),
    };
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

/**
 * Adapts a pre-loaded approval slice into `ResolveExtensionsOptions['listApprovals']`.
 */
export function toExtensionApprovalsListFn(
  approvals: readonly ExtensionApprovalRecord[],
): (extensionId: string) => Promise<readonly ExtensionApprovalRecord[]> {
  return (extensionId: string) =>
    Promise.resolve(approvals.filter((rec) => rec.extensionId === extensionId));
}
