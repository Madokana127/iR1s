import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  APP_SLUG,
  envVarName,
  expandHomePath,
  loadConfig,
  resolveDefaultDataDir,
} from '../config/index.js';
import { sanitizeExtensionOutputText } from '../extensions/index.js';
import { removeStickerFileFromDisk } from '../media/index.js';
import { acquireDataDirLock, DataDirLockError, SqliteStore } from '../store/index.js';

export type StickersCliAction = 'list' | 'remove';

export interface StickersCommandOptions {
  readonly action: StickersCliAction;
  readonly hashPrefix?: string;
  readonly configPath?: string;
  readonly botDir?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
}

const HEX_HASH_PREFIX_PATTERN = /^[0-9a-f]{1,64}$/;
const STICKER_ORPHAN_FILE_PATTERN = /^([0-9a-f]{64})\.(jpg|png|gif|webp)$/;

function formatSingleLineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const collapsed = raw.replace(/[\r\n]+/g, ' ').trim();
  return collapsed.length > 0 ? collapsed : '未知错误';
}

async function findMatchingOrphanStickerFiles(
  stickersDir: string,
  hashPrefix: string,
): Promise<Array<{ readonly hash: string; readonly ext: string }>> {
  let entries;
  try {
    entries = await readdir(stickersDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const matches: Array<{ readonly hash: string; readonly ext: string }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) {
      continue;
    }
    const parsed = STICKER_ORPHAN_FILE_PATTERN.exec(entry.name);
    if (parsed === null || parsed[1] === undefined || parsed[2] === undefined) {
      continue;
    }
    if (parsed[1].startsWith(hashPrefix)) {
      matches.push({ hash: parsed[1], ext: parsed[2] });
    }
  }
  return matches;
}

function resolveStickersDataDir(options: StickersCommandOptions): string {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  if (options.configPath !== undefined || options.botDir !== undefined) {
    const loaded = loadConfig({
      ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      ...(options.botDir !== undefined ? { botDir: options.botDir } : {}),
      cwd,
      env,
      platform,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
    return loaded.config.store.dataDir;
  }

  const envConfigPath = env[envVarName('CONFIG')]?.trim();
  const hasAutoConfig =
    (envConfigPath !== undefined && envConfigPath.length > 0) ||
    existsSync(pathImpl.resolve(cwd, 'config.local.yaml')) ||
    existsSync(pathImpl.resolve(cwd, 'config.yaml'));

  if (hasAutoConfig) {
    const loaded = loadConfig({
      cwd,
      env,
      platform,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
    return loaded.config.store.dataDir;
  }

  const envDataDir = env[envVarName('DATA_DIR')]?.trim();
  if (envDataDir !== undefined && envDataDir.length > 0) {
    const expanded = expandHomePath(envDataDir, platform, homeDir);
    return pathImpl.isAbsolute(expanded) ? expanded : pathImpl.resolve(cwd, expanded);
  }

  return resolveDefaultDataDir({
    platform,
    env,
    ...(homeDir !== undefined ? { homeDir } : {}),
  });
}

export async function runStickersCommand(options: StickersCommandOptions): Promise<number> {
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
    errorOut('[stickers] --bot 与 --config (-c) 不能同时指定');
    return 1;
  }

  let normalizedPrefix: string | undefined;
  if (options.action === 'remove') {
    const raw = options.hashPrefix?.trim().toLowerCase() ?? '';
    if (!HEX_HASH_PREFIX_PATTERN.test(raw)) {
      errorOut('[stickers] remove 子命令需要有效的十六进制哈希前缀（1~64 位 [0-9a-f]）');
      return 1;
    }
    normalizedPrefix = raw;
  }

  let dataDir: string;
  try {
    dataDir = resolveStickersDataDir(options);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[stickers] 解析数据目录失败: ${msg}`);
    return 1;
  }

  let lock;
  try {
    lock = await acquireDataDirLock(dataDir);
  } catch (error: unknown) {
    if (error instanceof DataDirLockError) {
      errorOut(`[stickers] ${sanitizeExtensionOutputText(error.message, 400)}`);
      return 1;
    }
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[stickers] 获取数据目录锁失败: ${sanitizeExtensionOutputText(msg, 400)}`);
    return 1;
  }

  try {
    const dbPath = path.join(lock.dataDir, `${APP_SLUG}.db`);
    const stickersDir = path.join(lock.dataDir, 'stickers');
    let store: SqliteStore;
    try {
      store = await SqliteStore.open({ path: dbPath });
    } catch {
      errorOut(
        '[stickers] 打开数据库失败，请检查数据目录和数据库文件的读写权限，并确认数据库文件未损坏。',
      );
      return 1;
    }

    try {
      if (options.action === 'list') {
        const stats = await store.getStickerLibraryStats();
        const records = await store.listStickers({});
        info(`表情包库: 共 ${stats.count} 个，总计 ${stats.totalBytes} 字节`);
        for (const rec of records) {
          const hashShort = rec.hash.slice(0, 12);
          const animLabel = rec.isAnimated ? '动图' : '静图';
          const emotionsLabel = rec.emotions.length > 0 ? rec.emotions.join(',') : '-';
          const captionLabel =
            rec.caption !== null && rec.caption.length > 0 ? rec.caption : '无描述';
          info(
            `${hashShort} | ${rec.mime} | ${rec.size}B | ${animLabel} | 分类=${rec.category} | 情绪=${emotionsLabel} | 使用=${rec.useCount} | ${captionLabel}`,
          );
        }
        return 0;
      }

      const matches = await store.listStickers({ hashPrefix: normalizedPrefix! });
      if (matches.length === 0) {
        const orphanMatches = await findMatchingOrphanStickerFiles(stickersDir, normalizedPrefix!);
        if (orphanMatches.length === 0) {
          errorOut(`[stickers] 未找到匹配哈希前缀 "${normalizedPrefix}" 的表情包`);
          return 1;
        }
        if (orphanMatches.length > 1) {
          const preview = orphanMatches
            .slice(0, 5)
            .map((m) => m.hash.slice(0, 12))
            .join(', ');
          errorOut(
            `[stickers] 哈希前缀 "${normalizedPrefix}" 匹配到 ${orphanMatches.length} 个残留表情文件 (${preview})，请提供更长前缀`,
          );
          return 1;
        }
        const orphan = orphanMatches[0]!;
        const removedAt = (options.now ?? (() => Date.now()))();
        await store.blockAndRemoveSticker({
          hash: orphan.hash,
          removedAt,
          reason: 'cli_remove',
        });
        try {
          await removeStickerFileFromDisk({
            stickersDir,
            hash: orphan.hash,
            ext: orphan.ext,
          });
        } catch (err: unknown) {
          errorOut(
            `[stickers] 清理残留表情包文件失败 (${orphan.hash.slice(0, 12)}): ${formatSingleLineError(err)}`,
          );
          return 1;
        }
        info(`已清理残留表情包文件 ${orphan.hash.slice(0, 12)} 并阻止再次收录`);
        return 0;
      }
      if (matches.length > 1) {
        const preview = matches
          .slice(0, 5)
          .map((m) => m.hash.slice(0, 12))
          .join(', ');
        errorOut(
          `[stickers] 哈希前缀 "${normalizedPrefix}" 匹配到 ${matches.length} 个表情包 (${preview})，请提供更长前缀`,
        );
        return 1;
      }

      const target = matches[0]!;
      const removedAt = (options.now ?? (() => Date.now()))();
      await store.blockAndRemoveSticker({
        hash: target.hash,
        removedAt,
        reason: 'cli_remove',
      });
      try {
        await removeStickerFileFromDisk({
          stickersDir,
          hash: target.hash,
          ext: target.ext,
        });
      } catch (err: unknown) {
        errorOut(
          `[stickers] 已将表情包 ${target.hash.slice(0, 12)} 移出库并阻止再次收录，但删除文件失败: ${formatSingleLineError(err)}（修复后重跑 stickers remove 或下次启动时自动清理）`,
        );
        return 1;
      }
      info(`已移除表情包 ${target.hash.slice(0, 12)} 并阻止再次收录`);
      return 0;
    } catch (error: unknown) {
      errorOut(`[stickers] 操作失败: ${formatSingleLineError(error)}`);
      return 1;
    } finally {
      await store.close().catch(() => undefined);
    }
  } finally {
    await lock.release().catch(() => undefined);
  }
}
