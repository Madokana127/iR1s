import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  stat,
  unlink,
  utimes,
} from 'node:fs/promises';
import path from 'node:path';
import { APP_SLUG } from '../config/constants.js';

export const DEFAULT_LOCK_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_LOCK_STALE_HEARTBEAT_MS = 60_000;

export interface DataDirLockPayload {
  readonly pid: number;
  readonly instanceId: string;
  readonly startedAt: number;
  readonly platform: NodeJS.Platform;
  readonly processStartTag?: string;
}

export interface DataDirLockOptions {
  readonly instanceId?: string;
  readonly pid?: number;
  readonly now?: () => number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly getProcessStartTag?: (pid: number) => string | undefined;
  readonly corruptGraceMs?: number;
  readonly reclaimStaleMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly staleHeartbeatMs?: number;
}

export interface DataDirLockHandle {
  readonly dataDir: string;
  readonly lockPath: string;
  readonly pid: number;
  readonly instanceId: string;
  readonly staleRecovered: boolean;
  readonly staleOwner?: Partial<DataDirLockPayload>;
  release(): Promise<void>;
}

export class DataDirLockError extends Error {
  public readonly dataDir: string;
  public readonly lockPath: string;
  public readonly ownerPid: number | undefined;
  public readonly ownerInstanceId: string | undefined;
  public readonly ownerStartedAt: number | undefined;

  constructor(params: {
    message: string;
    dataDir: string;
    lockPath: string;
    ownerPid?: number;
    ownerInstanceId?: string;
    ownerStartedAt?: number;
  }) {
    super(params.message);
    this.name = 'DataDirLockError';
    this.dataDir = params.dataDir;
    this.lockPath = params.lockPath;
    this.ownerPid = params.ownerPid;
    this.ownerInstanceId = params.ownerInstanceId;
    this.ownerStartedAt = params.ownerStartedAt;
  }
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Checks whether a process ID is currently alive on POSIX (macOS/Linux) and Windows.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ESRCH') {
      return false;
    }
    if (code === 'EPERM' || code === 'EACCES') {
      return true;
    }
    return true;
  }
}

/**
 * Reads an OS-level process start identifier when cheaply available (Linux `/proc/<pid>/stat`
 * field 22 `starttime`), returning `undefined` on platforms where synchronous lookup is not
 * available so stale detection falls back to lock heartbeat mtime expiration.
 */
export function getDefaultProcessStartTag(pid: number): string | undefined {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = raw.lastIndexOf(')');
    if (closeParen === -1) {
      return undefined;
    }
    const rest = raw
      .slice(closeParen + 1)
      .trim()
      .split(/\s+/);
    // After ')': field 3 is index 0; field 22 (starttime) is index 19.
    const startTimeTicks = rest[19];
    if (startTimeTicks && /^\d+$/.test(startTimeTicks)) {
      return `linux:${startTimeTicks}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseLockPayload(raw: string): Partial<DataDirLockPayload> | null {
  if (raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const rec = parsed as Record<string, unknown>;
    const pid =
      typeof rec['pid'] === 'number' && Number.isInteger(rec['pid']) ? rec['pid'] : undefined;
    const instanceId = typeof rec['instanceId'] === 'string' ? rec['instanceId'] : undefined;
    const startedAt =
      typeof rec['startedAt'] === 'number' && Number.isFinite(rec['startedAt'])
        ? rec['startedAt']
        : undefined;
    const platform =
      typeof rec['platform'] === 'string' ? (rec['platform'] as NodeJS.Platform) : undefined;
    const processStartTag =
      typeof rec['processStartTag'] === 'string' ? rec['processStartTag'] : undefined;
    return {
      ...(pid !== undefined ? { pid } : {}),
      ...(instanceId !== undefined ? { instanceId } : {}),
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(platform !== undefined ? { platform } : {}),
      ...(processStartTag !== undefined ? { processStartTag } : {}),
    };
  } catch {
    return null;
  }
}

async function createExclusiveFile(filePath: string, content: string): Promise<boolean> {
  try {
    const handle = await open(filePath, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
    return true;
  } catch (error: unknown) {
    if (getErrnoCode(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

const LINK_FALLBACK_ERRNO_CODES = new Set([
  'EPERM',
  'ENOSYS',
  'ENOTSUP',
  'EXDEV',
  'EACCES',
  'EMLINK',
  'EROFS',
]);

async function tryAcquireLockFileAtomically(params: {
  dataDir: string;
  lockPath: string;
  pid: number;
  instanceId: string;
  serialized: string;
}): Promise<boolean> {
  const { dataDir, lockPath, pid, instanceId, serialized } = params;
  const suffix = `${pid}.${instanceId.replace(/[^A-Za-z0-9_-]/g, '')}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = path.join(dataDir, `.${APP_SLUG}.lock.${suffix}.tmp`);

  const createdTmp = await createExclusiveFile(tmpPath, serialized);
  if (!createdTmp) {
    return createExclusiveFile(lockPath, serialized);
  }

  try {
    await link(tmpPath, lockPath);
    return true;
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'EEXIST') {
      return false;
    }
    if (code !== undefined && LINK_FALLBACK_ERRNO_CODES.has(code)) {
      return createExclusiveFile(lockPath, serialized);
    }
    throw error;
  } finally {
    await unlink(tmpPath).catch(() => undefined);
  }
}

async function cleanupLeftoverLockArtifacts(params: {
  dataDir: string;
  nowMs: number;
  corruptGraceMs: number;
  reclaimStaleMs: number;
  isPidAlive: (pid: number) => boolean;
}): Promise<void> {
  const { dataDir, nowMs, corruptGraceMs, reclaimStaleMs, isPidAlive } = params;
  const tmpPrefix = `.${APP_SLUG}.lock.`;
  const reclaimName = `${APP_SLUG}.lock.reclaim`;

  let entries;
  try {
    entries = await readdir(dataDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (entry.name.startsWith(tmpPrefix) && entry.name.endsWith('.tmp')) {
      const fullPath = path.join(dataDir, entry.name);
      try {
        const st = await stat(fullPath);
        const rest = entry.name.slice(tmpPrefix.length);
        const pidPart = Number(rest.split('.')[0]);
        const deadPid = Number.isInteger(pidPart) && pidPart > 0 && !isPidAlive(pidPart);
        if (deadPid || nowMs - st.mtimeMs >= corruptGraceMs) {
          await unlink(fullPath).catch(() => undefined);
        }
      } catch {
        // Ignore race if another process already unlinked the file.
      }
    } else if (entry.name === reclaimName) {
      const fullPath = path.join(dataDir, entry.name);
      try {
        const st = await stat(fullPath);
        if (nowMs - st.mtimeMs >= reclaimStaleMs) {
          await unlink(fullPath).catch(() => undefined);
        }
      } catch {
        // Ignore race.
      }
    }
  }
}

interface LockInspection {
  readonly exists: boolean;
  readonly stale: boolean;
  readonly owner?: Partial<DataDirLockPayload>;
  readonly initializingOrCorrupt?: boolean;
  readonly staleReason?: string;
}

async function inspectExistingLock(params: {
  lockPath: string;
  nowMs: number;
  corruptGraceMs: number;
  staleHeartbeatMs: number;
  isPidAlive: (pid: number) => boolean;
  getProcessStartTag: (pid: number) => string | undefined;
}): Promise<LockInspection> {
  let raw: string;
  let mtimeMs: number;
  try {
    const [content, st] = await Promise.all([
      readFile(params.lockPath, 'utf8'),
      stat(params.lockPath),
    ]);
    raw = content;
    mtimeMs = st.mtimeMs;
  } catch (error: unknown) {
    if (getErrnoCode(error) === 'ENOENT') {
      return { exists: false, stale: false };
    }
    throw error;
  }

  const owner = parseLockPayload(raw);
  if (owner === null || owner.pid === undefined) {
    if (params.nowMs - mtimeMs < params.corruptGraceMs) {
      return { exists: true, stale: false, initializingOrCorrupt: true };
    }
    return {
      exists: true,
      stale: true,
      initializingOrCorrupt: true,
      staleReason: 'corrupt_timeout',
    };
  }

  const alive = params.isPidAlive(owner.pid);
  if (!alive) {
    return { exists: true, stale: true, owner, staleReason: 'pid_dead' };
  }

  if (owner.processStartTag !== undefined) {
    const currentTag = params.getProcessStartTag(owner.pid);
    if (currentTag !== undefined && currentTag !== owner.processStartTag) {
      return { exists: true, stale: true, owner, staleReason: 'pid_reused' };
    }
  }

  if (params.nowMs - mtimeMs > params.staleHeartbeatMs) {
    return { exists: true, stale: true, owner, staleReason: 'heartbeat_expired' };
  }

  return {
    exists: true,
    stale: false,
    owner,
  };
}

function buildLockConflictError(params: {
  dataDir: string;
  lockPath: string;
  owner?: Partial<DataDirLockPayload>;
  reason?: string;
}): DataDirLockError {
  const { dataDir, lockPath, owner, reason } = params;
  const ownerDescParts: string[] = [];
  if (owner?.pid !== undefined) {
    ownerDescParts.push(`PID=${owner.pid}`);
  }
  if (owner?.instanceId !== undefined) {
    ownerDescParts.push(`instanceId=${owner.instanceId}`);
  }
  if (owner?.startedAt !== undefined) {
    ownerDescParts.push(`startedAt=${new Date(owner.startedAt).toISOString()}`);
  }
  const ownerDesc =
    ownerDescParts.length > 0 ? ownerDescParts.join(', ') : (reason ?? '另一进程正在初始化或占用');
  return new DataDirLockError({
    message: `数据目录已被占用，拒绝启动（请确保一个进程只使用一个数据目录）: ${dataDir} [占用进程: ${ownerDesc}; 锁文件完整路径: ${lockPath}]。若确认没有别的 ${APP_SLUG} 进程在用该数据目录，可以手工删除该锁文件: ${lockPath}`,
    dataDir,
    lockPath,
    ...(owner?.pid !== undefined ? { ownerPid: owner.pid } : {}),
    ...(owner?.instanceId !== undefined ? { ownerInstanceId: owner.instanceId } : {}),
    ...(owner?.startedAt !== undefined ? { ownerStartedAt: owner.startedAt } : {}),
  });
}

/**
 * Acquires an exclusive process lock inside `dataDir` (`<APP_SLUG>.lock`).
 * Canonicalizes `dataDir` via `realpath`, records `startedAt` + process start tag,
 * refreshes lock mtime via heartbeat while held, cleans up crashed `.tmp`/`.reclaim`
 * artifacts, and detects stale locks by dead PID, recycled PID start tag, or expired mtime.
 */
export async function acquireDataDirLock(
  dataDir: string,
  options: DataDirLockOptions = {},
): Promise<DataDirLockHandle> {
  const initialResolvedDir = path.resolve(dataDir);
  await mkdir(initialResolvedDir, { recursive: true });
  const resolvedDir = await realpath(initialResolvedDir).catch(() => initialResolvedDir);

  const lockPath = path.join(resolvedDir, `${APP_SLUG}.lock`);
  const reclaimPath = `${lockPath}.reclaim`;
  const pid = options.pid ?? process.pid;
  const instanceId = options.instanceId ?? randomUUID();
  const now = options.now ?? (() => Date.now());
  const isPidAlive = options.isPidAlive ?? isProcessAlive;
  const getProcessStartTag = options.getProcessStartTag ?? getDefaultProcessStartTag;
  const corruptGraceMs = options.corruptGraceMs ?? 2_000;
  const reclaimStaleMs = options.reclaimStaleMs ?? 5_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_LOCK_HEARTBEAT_INTERVAL_MS;
  const staleHeartbeatMs = options.staleHeartbeatMs ?? DEFAULT_LOCK_STALE_HEARTBEAT_MS;

  await cleanupLeftoverLockArtifacts({
    dataDir: resolvedDir,
    nowMs: now(),
    corruptGraceMs,
    reclaimStaleMs,
    isPidAlive,
  });

  const processStartTag = getProcessStartTag(pid);
  const payload: DataDirLockPayload = {
    pid,
    instanceId,
    startedAt: now(),
    platform: process.platform,
    ...(processStartTag !== undefined ? { processStartTag } : {}),
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  let staleRecovered = false;
  let staleOwner: Partial<DataDirLockPayload> | undefined;

  const acquiredDirect = await tryAcquireLockFileAtomically({
    dataDir: resolvedDir,
    lockPath,
    pid,
    instanceId,
    serialized,
  });

  if (!acquiredDirect) {
    const initial = await inspectExistingLock({
      lockPath,
      nowMs: now(),
      corruptGraceMs,
      staleHeartbeatMs,
      isPidAlive,
      getProcessStartTag,
    });

    if (!initial.exists) {
      const retry = await tryAcquireLockFileAtomically({
        dataDir: resolvedDir,
        lockPath,
        pid,
        instanceId,
        serialized,
      });
      if (!retry) {
        const after = await inspectExistingLock({
          lockPath,
          nowMs: now(),
          corruptGraceMs,
          staleHeartbeatMs,
          isPidAlive,
          getProcessStartTag,
        });
        throw buildLockConflictError({
          dataDir: resolvedDir,
          lockPath,
          ...(after.owner !== undefined ? { owner: after.owner } : {}),
        });
      }
    } else if (!initial.stale) {
      throw buildLockConflictError({
        dataDir: resolvedDir,
        lockPath,
        ...(initial.owner !== undefined ? { owner: initial.owner } : {}),
        ...(initial.initializingOrCorrupt ? { reason: '锁文件正在写入或初始化' } : {}),
      });
    } else {
      let reclaimAcquired = await createExclusiveFile(reclaimPath, serialized);
      if (!reclaimAcquired) {
        try {
          const st = await stat(reclaimPath);
          if (now() - st.mtimeMs >= reclaimStaleMs) {
            await unlink(reclaimPath).catch(() => undefined);
            reclaimAcquired = await createExclusiveFile(reclaimPath, serialized);
          }
        } catch (error: unknown) {
          if (getErrnoCode(error) === 'ENOENT') {
            reclaimAcquired = await createExclusiveFile(reclaimPath, serialized);
          } else {
            throw error;
          }
        }
      }

      if (!reclaimAcquired) {
        throw buildLockConflictError({
          dataDir: resolvedDir,
          lockPath,
          ...(initial.owner !== undefined ? { owner: initial.owner } : {}),
          reason: '另一进程正在接管陈旧锁',
        });
      }

      try {
        const recheck = await inspectExistingLock({
          lockPath,
          nowMs: now(),
          corruptGraceMs,
          staleHeartbeatMs,
          isPidAlive,
          getProcessStartTag,
        });

        if (recheck.exists && !recheck.stale) {
          throw buildLockConflictError({
            dataDir: resolvedDir,
            lockPath,
            ...(recheck.owner !== undefined ? { owner: recheck.owner } : {}),
          });
        }

        if (recheck.exists && recheck.stale) {
          staleRecovered = true;
          staleOwner = recheck.owner ?? initial.owner;
          await unlink(lockPath).catch((err: unknown) => {
            if (getErrnoCode(err) !== 'ENOENT') {
              throw err;
            }
          });
        }

        const acquiredAfterReclaim = await tryAcquireLockFileAtomically({
          dataDir: resolvedDir,
          lockPath,
          pid,
          instanceId,
          serialized,
        });
        if (!acquiredAfterReclaim) {
          const raceCheck = await inspectExistingLock({
            lockPath,
            nowMs: now(),
            corruptGraceMs,
            staleHeartbeatMs,
            isPidAlive,
            getProcessStartTag,
          });
          throw buildLockConflictError({
            dataDir: resolvedDir,
            lockPath,
            ...(raceCheck.owner !== undefined ? { owner: raceCheck.owner } : {}),
          });
        }
      } finally {
        await unlink(reclaimPath).catch(() => undefined);
      }
    }
  }

  let released = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      if (released) {
        return;
      }
      const ts = new Date(now());
      void utimes(lockPath, ts, ts).catch(() => undefined);
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  const releaseSyncIfOwned = (): void => {
    if (released) {
      return;
    }
    released = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    try {
      const currentRaw = readFileSync(lockPath, 'utf8');
      const current = parseLockPayload(currentRaw);
      if (current?.instanceId === instanceId && current.pid === pid) {
        unlinkSync(lockPath);
      }
    } catch {
      // Lock file already missing or inaccessible on process exit.
    }
  };

  process.once('exit', releaseSyncIfOwned);

  return {
    dataDir: resolvedDir,
    lockPath,
    pid,
    instanceId,
    staleRecovered,
    ...(staleOwner !== undefined ? { staleOwner } : {}),
    async release(): Promise<void> {
      process.off('exit', releaseSyncIfOwned);
      if (released) {
        return;
      }
      released = true;
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      try {
        const currentRaw = await readFile(lockPath, 'utf8');
        const current = parseLockPayload(currentRaw);
        if (current?.instanceId === instanceId && current.pid === pid) {
          await unlink(lockPath);
        }
      } catch (error: unknown) {
        if (getErrnoCode(error) !== 'ENOENT') {
          throw error;
        }
      }
    },
  };
}
