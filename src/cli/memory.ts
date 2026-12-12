import path from 'node:path';
import readlinePromises from 'node:readline/promises';
import { APP_SLUG, loadConfig } from '../config/index.js';
import type { Platform } from '../core/events.js';
import { sanitizeExtensionOutputText } from '../extensions/index.js';
import {
  DataDirLockError,
  SqliteStore,
  acquireDataDirLock,
  readMemorySnapshotReadOnly,
} from '../store/index.js';

export type MemoryCliAction = 'show' | 'forget';

const MEMORY_PLATFORMS: readonly Platform[] = ['sim', 'onebot11', 'qqbot'];
const HOUR_MS = 60 * 60 * 1000;

export interface MemoryInputStream extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
}

export interface MemoryCommandOptions {
  readonly action: MemoryCliAction;
  readonly botDir?: string;
  readonly configPath?: string;
  readonly groupId?: string;
  readonly platform?: string;
  readonly user?: string;
  readonly yes?: boolean;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly osPlatform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly isInteractive?: boolean;
  readonly input?: MemoryInputStream;
  readonly promptWrite?: (chunk: string) => void;
}

function formatSingleLineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeExtensionOutputText(raw, 240) || '未知错误';
}

function isMemoryPlatform(value: string): value is Platform {
  return (MEMORY_PLATFORMS as readonly string[]).includes(value);
}

function onOff(value: boolean): string {
  return value ? '开' : '关';
}

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
}

function safe(text: string, maxCodepoints = 240): string {
  return sanitizeExtensionOutputText(text, maxCodepoints);
}

async function defaultConfirmPrompt(
  question: string,
  input: NodeJS.ReadableStream,
  promptWrite: (chunk: string) => void,
): Promise<boolean> {
  promptWrite(question);
  const rl = readlinePromises.createInterface({
    input,
    terminal: false,
  });
  try {
    const answer = await rl.question('');
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

/**
 * `${APP_SLUG} memory show|forget`: inspect or clear stored group memory.
 *
 * `show` is strictly read-only and never acquires the data-dir lock, so it works while the bot
 * is running. `forget` is a write and therefore requires the bot to be stopped (data-dir lock).
 * Every summary/note/error string is sanitized before printing to avoid terminal injection.
 */
export async function runMemoryCommand(options: MemoryCommandOptions): Promise<number> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });

  if (options.botDir !== undefined && options.configPath !== undefined) {
    errorOut('[memory] --bot 与 --config (-c) 不能同时指定');
    return 1;
  }

  if (options.configPath !== undefined) {
    errorOut('[memory] memory 命令必须通过 --bot <目录> 指定独立 bot 目录，不支持 -c/--config');
    return 1;
  }

  if (options.botDir === undefined || options.botDir.trim().length === 0) {
    errorOut(
      `[memory] 缺少必填参数 --bot <目录>（用法: ${APP_SLUG} memory show --bot <目录> [--group <群ID>] [--platform <sim|onebot11|qqbot>] | ${APP_SLUG} memory forget --bot <目录> --group <群ID> [--platform ...] [--user <用户ID>] [--yes]）`,
    );
    return 1;
  }

  if (options.action === 'show') {
    if (options.yes === true) {
      errorOut('[memory] memory show 不支持 --yes 选项');
      return 1;
    }
    if (options.user !== undefined) {
      errorOut('[memory] memory show 不支持 --user 选项');
      return 1;
    }
    if (
      options.groupId !== undefined &&
      (options.groupId.length === 0 || options.groupId !== options.groupId.trim())
    ) {
      errorOut('[memory] 无效的 --group 参数：群 ID 不能为空或含首尾空白');
      return 1;
    }
  } else {
    if (options.groupId === undefined || options.groupId.trim().length === 0) {
      errorOut(
        `[memory] memory forget 必须提供非空的 --group <群ID>（用法: ${APP_SLUG} memory forget --bot <目录> --group <群ID> [--platform ...] [--user <用户ID>] [--yes]）`,
      );
      return 1;
    }
    if (options.groupId !== options.groupId.trim()) {
      errorOut('[memory] 无效的 --group 参数：群 ID 不能为空或含首尾空白');
      return 1;
    }
    if (
      options.user !== undefined &&
      (options.user.length === 0 || options.user !== options.user.trim())
    ) {
      errorOut('[memory] 无效的 --user 参数：用户 ID 不能为空或含首尾空白');
      return 1;
    }
  }

  if (options.platform !== undefined && !isMemoryPlatform(options.platform)) {
    errorOut('[memory] 无效的 --platform 参数：仅支持 sim | onebot11 | qqbot');
    return 1;
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const osPlatform = options.osPlatform ?? process.platform;
  const homeDir = options.homeDir;
  const now = options.now ?? (() => Date.now());

  let loadedConfig;
  try {
    loadedConfig = loadConfig({
      botDir: options.botDir,
      cwd,
      env,
      platform: osPlatform,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
  } catch (error: unknown) {
    errorOut(`[memory] 加载 bot 配置失败: ${formatSingleLineError(error)}`);
    return 1;
  }

  const dataDir = loadedConfig.config.store.dataDir;

  if (options.action === 'show') {
    const dbPath = path.join(dataDir, `${APP_SLUG}.db`);
    const hourStart = Math.floor(now() / HOUR_MS) * HOUR_MS;
    const snapshot = await readMemorySnapshotReadOnly(dbPath, {
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.groupId !== undefined ? { groupId: options.groupId } : {}),
      hourStart,
    });
    if (!snapshot.ok) {
      errorOut(`[memory] 无法读取记忆数据: ${safe(snapshot.reason)}`);
      return 1;
    }

    const memory = loadedConfig.config.memory;
    info(
      `记忆配置: 总开关 ${onOff(memory.enabled)}，成员备注 ${onOff(memory.profiles.enabled)}，隐私过滤 ${onOff(memory.privacyFilter)}，本小时已用 ${snapshot.hourlyUsedTokens} / 上限 ${memory.hourlyMaxTokens} token`,
    );

    if (snapshot.groups.length === 0) {
      info('暂无记忆数据');
      return 0;
    }

    for (const group of snapshot.groups) {
      const safePlatform = safe(group.platform, 32);
      const safeGroupId = safe(group.groupId, 64);
      info('');
      info(`群 ${safePlatform} / ${safeGroupId}`);

      const summary = group.summary;
      if (summary !== null && summary.summary.trim().length > 0) {
        info(
          `  摘要 (更新于 ${formatTimestamp(summary.updatedAt)}, coveredUntilId=${summary.coveredUntilId}): ${safe(summary.summary)}`,
        );
      } else if (summary !== null) {
        info(`  摘要: 无（已清空水位 coveredUntilId=${summary.coveredUntilId}）`);
      } else {
        info('  摘要: 无');
      }

      info(`  成员备注: ${group.notes.length} 条`);
      for (const note of group.notes) {
        info(`    - ${safe(note.userId, 64)}: ${safe(note.note)}`);
      }
      info(`  已退出成员: ${group.optedOutUserIds.length} 人`);
      if (options.groupId !== undefined) {
        for (const userId of group.optedOutUserIds) {
          info(`    - ${safe(userId, 64)}`);
        }
      }
    }
    return 0;
  }

  // options.action === 'forget'
  const groupId = options.groupId!;
  const platform: Platform =
    options.platform !== undefined ? options.platform : loadedConfig.config.adapter;
  const safePlatform = safe(platform, 32);
  const safeGroupId = safe(groupId, 64);
  const safeUser = options.user !== undefined ? safe(options.user, 64) : undefined;

  if (options.yes !== true) {
    const inputStream: MemoryInputStream = options.input ?? process.stdin;
    const interactive = options.isInteractive ?? Boolean(inputStream.isTTY);
    if (!interactive) {
      errorOut(
        '[memory] 非交互模式下执行 memory forget 必须显式传入 --yes（请先核对要清空的群与成员）',
      );
      return 1;
    }

    const target =
      safeUser !== undefined
        ? `成员 ${safeUser} 在群 ${safePlatform} / ${safeGroupId} 的备注并登记退出`
        : `群 ${safePlatform} / ${safeGroupId} 的摘要与全部成员备注`;
    const question = `确认清空${target}吗？[y/N]: `;
    const accepted =
      options.confirm !== undefined
        ? await options.confirm(question)
        : await defaultConfirmPrompt(
            question,
            inputStream,
            options.promptWrite ?? ((chunk: string) => process.stdout.write(chunk)),
          );
    if (!accepted) {
      info('已取消，未修改任何记忆');
      return 1;
    }
  }

  let lock;
  try {
    lock = await acquireDataDirLock(dataDir);
  } catch (error: unknown) {
    if (error instanceof DataDirLockError) {
      errorOut(`[memory] ${safe(error.message, 400)}`);
      errorOut('[memory] 提示：memory forget 需要先停止正在运行的 bot 进程');
      return 1;
    }
    errorOut(`[memory] 获取数据目录锁失败: ${formatSingleLineError(error)}`);
    return 1;
  }

  try {
    const dbPath = path.join(lock.dataDir, `${APP_SLUG}.db`);
    let store: SqliteStore | undefined;
    try {
      try {
        store = await SqliteStore.open({ path: dbPath });
      } catch (error: unknown) {
        errorOut(`[memory] 打开数据库失败: ${formatSingleLineError(error)}`);
        return 1;
      }

      try {
        if (options.user !== undefined) {
          const result = await store.forgetMemberMemory({
            platform,
            groupId,
            userId: options.user,
          });
          info(
            result.deletedNotes > 0
              ? `已删除成员 ${safeUser ?? ''} 的 ${result.deletedNotes} 条备注（群 ${safePlatform} / ${safeGroupId}），并登记为退出记忆（之后不会再记）。`
              : `未找到该成员的备注：已删除成员 ${safeUser ?? ''} 的 0 条备注（群 ${safePlatform} / ${safeGroupId}，请确认 --platform 与 --group 无误），并已登记为退出记忆（之后不会再记）。`,
          );
        } else {
          const result = await store.clearGroupMemory({
            platform,
            groupId,
            clearedAt: now(),
          });
          if (result.deletedSummary === 0 && result.deletedNotes === 0) {
            // Nothing was deleted: distinguish "the tombstone is already in place" from a typo
            // in --platform/--group (which would otherwise falsely report success).
            const summary =
              store.getGroupSummary !== undefined
                ? await store.getGroupSummary({ platform, groupId })
                : null;
            if (summary === null) {
              errorOut(
                `[memory] 未找到群 ${safePlatform} / ${safeGroupId} 可清空的记忆或消息记录（可能从未生成记忆，或 --platform / --group 不匹配）`,
              );
              return 1;
            }
            info(
              `群 ${safePlatform} / ${safeGroupId} 当前无已存摘要或备注，已更新清空水位（coveredUntilId=${summary.coveredUntilId}，摘要 0 条，备注 0 条）。`,
            );
            return 0;
          }
          info(
            `已清空群 ${safePlatform} / ${safeGroupId}：摘要 ${result.deletedSummary} 条，备注 ${result.deletedNotes} 条。`,
          );
        }
        return 0;
      } catch (error: unknown) {
        errorOut(`[memory] 修改记忆失败: ${formatSingleLineError(error)}`);
        return 1;
      }
    } finally {
      await store?.close().catch(() => undefined);
    }
  } finally {
    await lock.release().catch(() => undefined);
  }
}
