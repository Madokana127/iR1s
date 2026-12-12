import { randomInt } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { APP_SLUG } from '../config/constants.js';
import { DataDirLockError } from '../store/data-dir-lock.js';
import {
  PruneMessagesError,
  pruneMessages,
  readPruneCounts,
  type MessagePruneCounts,
  type PruneMessagesResult,
} from '../store/prune-messages.js';
import type { CliIo } from './index.js';

const MS_PER_DAY = 86_400_000;
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;
const USAGE = `[db] 参数无效，用法: ${APP_SLUG} db preview|prune --db <已有数据库文件> --days <正整数>`;
const INVALID_DAYS = '[db] --days 必须为正整数且时间范围安全';
const DB_UNAVAILABLE = '[db] 数据库文件不存在、不是普通文件或无法只读读取';
const SIDECAR_PRESENT = '[db] 检测到数据库旁文件（-wal/-shm/-journal），请先确保数据库已干净关闭';

export interface DbCommandOptions {
  readonly clock?: { now(): number };
}

interface ParsedDbCommand {
  readonly action: 'preview' | 'prune';
  readonly dbPath: string;
  readonly days: number;
}

function parseDbArguments(argv: readonly string[], io: CliIo): ParsedDbCommand | null {
  if (argv.some((arg) => arg.startsWith('--db=') || arg.startsWith('--days='))) {
    io.stderr(USAGE);
    return null;
  }
  if (
    argv.filter((arg) => arg === '--db').length > 1 ||
    argv.filter((arg) => arg === '--days').length > 1
  ) {
    io.stderr(USAGE);
    return null;
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: { db: { type: 'string' }, days: { type: 'string' } },
      allowPositionals: true,
      strict: true,
    });
  } catch {
    io.stderr(USAGE);
    return null;
  }

  const action = parsed.positionals[0];
  if (parsed.positionals.length !== 1 || (action !== 'preview' && action !== 'prune')) {
    io.stderr(USAGE);
    return null;
  }

  const dbPath = parsed.values.db;
  const daysRaw = parsed.values.days;
  if (dbPath === undefined || dbPath.trim().length === 0 || daysRaw === undefined) {
    io.stderr(USAGE);
    return null;
  }

  if (!/^[0-9]+$/.test(daysRaw)) {
    io.stderr(INVALID_DAYS);
    return null;
  }
  const days = Number(daysRaw);
  if (!Number.isSafeInteger(days) || days <= 0 || !Number.isSafeInteger(days * MS_PER_DAY)) {
    io.stderr(INVALID_DAYS);
    return null;
  }

  return { action, dbPath, days };
}

function resolveExistingDatabase(dbPath: string, io: CliIo): string | null {
  let realPath = '';
  try {
    if (statSync(dbPath).isFile()) {
      realPath = realpathSync(dbPath);
    }
  } catch {
    realPath = '';
  }
  if (realPath.length === 0) {
    io.stderr(DB_UNAVAILABLE);
    return null;
  }
  if (SIDECAR_SUFFIXES.some((suffix) => existsSync(`${realPath}${suffix}`))) {
    io.stderr(SIDECAR_PRESENT);
    return null;
  }
  return realPath;
}

function printPreview(io: CliIo, days: number, counts: MessagePruneCounts): void {
  io.stdout(`预览范围：过去 ${days} 天`);
  io.stdout(`消息总行数：${counts.total}`);
  io.stdout(`早于 ${days} 天前的行数：${counts.older}`);
}

function closeQuietly(db: DatabaseSync | undefined): void {
  if (db === undefined) {
    return;
  }
  try {
    db.close();
  } catch {
    return;
  }
}

function readConfirmation(
  input: NodeJS.ReadableStream,
  promptWrite: (chunk: string) => void,
  expected: string,
): Promise<'confirmed' | 'cancelled' | 'interrupted'> {
  return new Promise((resolve) => {
    let buffer = '';
    let settled = false;
    const finish = (result: 'confirmed' | 'cancelled' | 'interrupted'): void => {
      if (settled) {
        return;
      }
      settled = true;
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      input.off('error', onError);
      process.off('SIGINT', onSigint);
      input.pause();
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const newlineAt = buffer.indexOf('\n');
      if (newlineAt >= 0) {
        const answer = buffer.slice(0, newlineAt).replace(/\r$/, '');
        finish(answer === expected ? 'confirmed' : 'cancelled');
        return;
      }
      if (buffer.length > 128) {
        finish('cancelled');
      }
    };
    const onEnd = (): void => finish('cancelled');
    const onError = (): void => finish('cancelled');
    const onSigint = (): void => finish('interrupted');

    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);
    input.on('error', onError);
    process.once('SIGINT', onSigint);

    const streamState = input as NodeJS.ReadableStream & {
      readonly readableEnded?: boolean;
      readonly destroyed?: boolean;
    };
    if (streamState.readableEnded === true || streamState.destroyed === true) {
      finish('cancelled');
      return;
    }
    try {
      promptWrite(`确认删除请输入 ${expected} 并按回车（其他输入将取消）: `);
    } catch {
      finish('cancelled');
    }
  });
}

function describePruneFailure(error: unknown): string {
  if (error instanceof DataDirLockError) {
    return '[db] 数据目录已被占用，请先停止 bot 后重试';
  }
  if (error instanceof PruneMessagesError) {
    return '[db] 数据库版本或结构与预期不符，无法清理';
  }
  return '[db] 清理失败，未删除任何数据';
}

async function confirmPrune(
  io: CliIo,
  days: number,
  counts: MessagePruneCounts,
  expected: string,
): Promise<boolean> {
  printPreview(io, days, counts);
  io.stdout('将删除所有群中早于该界线（含已撤回和未收到创建事件的占位）的旧消息。');
  io.stdout('此操作不可撤销；群摘要、成员备注与媒体文件都会保留。');

  const input = io.stdin ?? process.stdin;
  if (input.isTTY !== true || process.stdout.isTTY !== true) {
    io.stderr('非交互终端，已取消，未删除任何数据。');
    return false;
  }

  const promptWrite = io.promptWrite ?? ((chunk: string) => process.stdout.write(chunk));
  const outcome = await readConfirmation(input, promptWrite, expected);
  if (outcome !== 'confirmed') {
    io.stdout('已取消，未删除任何数据。');
    return false;
  }
  return true;
}

function runPreview(dbPath: string, days: number, cutoffMs: number, io: CliIo): number {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
    const counts = readPruneCounts(db, cutoffMs);
    printPreview(io, days, counts);
    io.stdout('只读预览，未删除任何数据。');
    return 0;
  } catch {
    io.stderr(DB_UNAVAILABLE);
    return 1;
  } finally {
    closeQuietly(db);
  }
}

async function runPrune(
  dbPath: string,
  days: number,
  cutoffMs: number,
  io: CliIo,
): Promise<number> {
  const expected = `DELETE ${randomInt(100_000, 1_000_000)}`;
  let result: PruneMessagesResult;
  try {
    result = await pruneMessages(dbPath, cutoffMs, (counts) =>
      confirmPrune(io, days, counts, expected),
    );
  } catch (error: unknown) {
    io.stderr(describePruneFailure(error));
    return 1;
  }

  if (result.status === 'deleted') {
    try {
      io.stdout(`已删除 ${result.counts.older} 条旧消息。`);
    } catch {
      return 0;
    }
    return 0;
  }
  if (result.status === 'empty') {
    printPreview(io, days, result.counts);
    io.stdout('没有可清理的旧消息。');
    return 0;
  }
  return 1;
}

export async function runDbCommand(
  argv: readonly string[],
  io: CliIo,
  options: DbCommandOptions = {},
): Promise<number> {
  const parsed = parseDbArguments(argv, io);
  if (parsed === null) {
    return 1;
  }

  const realPath = resolveExistingDatabase(parsed.dbPath, io);
  if (realPath === null) {
    return 1;
  }

  const nowMs = (options.clock ?? { now: () => Date.now() }).now();
  const cutoffMs = nowMs - parsed.days * MS_PER_DAY;
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(cutoffMs)) {
    io.stderr(INVALID_DAYS);
    return 1;
  }

  if (parsed.action === 'preview') {
    return runPreview(realPath, parsed.days, cutoffMs, io);
  }
  return runPrune(realPath, parsed.days, cutoffMs, io);
}
