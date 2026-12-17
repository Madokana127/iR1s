import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
  utimes,
} from 'node:fs/promises';
import path from 'node:path';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { redactGroupIdForLog } from '../config/redact.js';
import type { StickerScope, StickersConfig } from '../config/schema.js';
import type { Platform, StickerSourceKind } from '../core/events.js';
import type { GateRandomSource } from '../core/gate.js';
import {
  MEDIA_IMAGE_CATEGORIES,
  STICKER_EMOTION_VOCABULARY,
  type MediaImageCategory,
  type StickerEmotion,
  type StickerRecord,
  type Store,
} from '../store/types.js';
import type { InboundMediaCache, MediaCacheLogEntry, MediaCachedEvent } from './cache.js';
import { extractGifFirstFrame } from './gif.js';
import {
  detectImageMagic,
  IMAGE_MAGIC_MIN_PREFIX_BYTES,
  type SupportedImageExt,
  type SupportedImageMime,
} from './magic.js';
import type { MediaVisionService, VisionDescribeResult } from './vision.js';

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const STICKER_FILE_PATTERN = /^([0-9a-f]{64})\.(jpg|png|gif|webp)$/;
const SUPPORTED_STICKER_EXT_SET: ReadonlySet<string> = new Set(['jpg', 'png', 'gif', 'webp']);
const VALID_MEDIA_CATEGORY_SET: ReadonlySet<string> = new Set(MEDIA_IMAGE_CATEGORIES);
const VALID_EMOTION_SET: ReadonlySet<string> = new Set(STICKER_EMOTION_VOCABULARY);
const DEFAULT_RANDOM: GateRandomSource = () => Math.random();

function isValidMediaCategory(
  category: MediaImageCategory | undefined,
): category is Exclude<MediaImageCategory, 'unknown'> {
  return category !== undefined && VALID_MEDIA_CATEGORY_SET.has(category);
}

function needsStickerEnrichment(
  record: StickerRecord,
  incomingEmotions?: readonly StickerEmotion[],
): boolean {
  if (record.category === 'unknown') {
    return true;
  }
  return (
    record.emotions.length === 0 &&
    incomingEmotions !== undefined &&
    normalizeStickerEmotions(incomingEmotions).length > 0
  );
}

function computeEnrichedStickerFields(
  existing: StickerRecord,
  update: {
    readonly caption: string | null;
    readonly category: MediaImageCategory;
    readonly emotions: readonly StickerEmotion[];
  },
): {
  readonly changed: boolean;
  readonly category: MediaImageCategory;
  readonly emotions: readonly StickerEmotion[];
  readonly caption: string | null;
} {
  const normalizedEmotions = normalizeStickerEmotions(update.emotions);
  const nextCategory: MediaImageCategory =
    existing.category === 'unknown' && isValidMediaCategory(update.category)
      ? update.category
      : existing.category;
  const categoryUpgraded = nextCategory !== existing.category;

  const nextEmotions: readonly StickerEmotion[] =
    normalizedEmotions.length > 0 &&
    (existing.emotions.length === 0 || (existing.category === 'unknown' && categoryUpgraded))
      ? normalizedEmotions
      : normalizeStickerEmotions(existing.emotions);
  const emotionsUpgraded =
    normalizedEmotions.length > 0 &&
    (existing.emotions.length === 0 ||
      (categoryUpgraded &&
        (nextEmotions.length !== existing.emotions.length ||
          nextEmotions.some((em, idx) => em !== existing.emotions[idx]))));

  const incomingCaption = update.caption !== null ? update.caption.trim() : '';
  const existingCaption = existing.caption !== null ? existing.caption.trim() : '';
  const shouldUpdateCaption =
    incomingCaption.length > 0 &&
    (categoryUpgraded ||
      emotionsUpgraded ||
      (nextCategory !== 'unknown' && existingCaption.length === 0)) &&
    incomingCaption !== existingCaption;
  const nextCaption = shouldUpdateCaption ? incomingCaption : existing.caption;

  return {
    changed: categoryUpgraded || emotionsUpgraded || shouldUpdateCaption,
    category: nextCategory,
    emotions: nextEmotions,
    caption: nextCaption,
  };
}

export function isSupportedStickerExt(ext: string): ext is SupportedImageExt {
  return SUPPORTED_STICKER_EXT_SET.has(ext);
}

export function resolveValidatedStickerPath(params: {
  readonly stickersDir: string;
  readonly hash: string;
  readonly ext: string;
}): string {
  if (!SHA256_HEX_PATTERN.test(params.hash)) {
    throw new Error('无效的表情包 SHA-256 哈希');
  }
  if (!isSupportedStickerExt(params.ext)) {
    throw new Error(`不支持的表情包扩展名: ${params.ext}`);
  }
  const resolvedDir = path.resolve(params.stickersDir);
  const expectedPath = path.resolve(resolvedDir, `${params.hash}.${params.ext}`);
  if (
    !isPathInsideDir(resolvedDir, expectedPath) ||
    path.dirname(expectedPath) !== resolvedDir ||
    STICKER_FILE_PATTERN.exec(path.basename(expectedPath))?.[1] !== params.hash
  ) {
    throw new Error('表情包文件路径超出表情目录范围');
  }
  return expectedPath;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isPathInsideDir(dirResolved: string, targetResolved: string): boolean {
  const normDir = process.platform === 'win32' ? dirResolved.toLowerCase() : dirResolved;
  const normTarget = process.platform === 'win32' ? targetResolved.toLowerCase() : targetResolved;
  const rel = path.relative(normDir, normTarget);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isPlatformStickerSubType(subType: string | number | undefined): boolean {
  if (subType === undefined) {
    return false;
  }
  if (subType === 1) {
    return true;
  }
  if (typeof subType === 'string') {
    const norm = subType.trim().toLowerCase();
    return norm === '1' || norm === 'sticker';
  }
  return false;
}

function normalizeStickerEmotions(raw: readonly string[] | undefined): readonly StickerEmotion[] {
  if (raw === undefined || raw.length === 0) {
    return [];
  }
  const seen = new Set<StickerEmotion>();
  for (const item of raw) {
    const norm = item.trim().toLowerCase();
    if (VALID_EMOTION_SET.has(norm)) {
      seen.add(norm as StickerEmotion);
    }
  }
  return [...seen];
}

export interface StickerCollectionContext {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly segmentType: 'image' | 'sticker';
  readonly sourceKind?: StickerSourceKind;
  readonly subType?: string | number;
  readonly hash: string;
  readonly mime: SupportedImageMime;
  readonly ext: SupportedImageExt;
  readonly isAnimated: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly size: number;
  readonly category: MediaImageCategory;
  readonly emotions: readonly StickerEmotion[];
  readonly appearanceCount: number;
  readonly distinctSenderCount: number;
  readonly isBot: boolean;
  readonly isSelf: boolean;
  readonly inAllowedGroups: boolean;
  readonly collectFromBots: boolean;
  readonly minAppearancesForStatic: number;
  readonly maxFileBytes: number;
}

export interface StickerCollectionDecision {
  readonly collect: boolean;
  readonly reason: string;
}

export interface StickerCollectionPolicy {
  evaluate(context: StickerCollectionContext): StickerCollectionDecision;
}

export class DefaultStickerCollectionPolicy implements StickerCollectionPolicy {
  evaluate(context: StickerCollectionContext): StickerCollectionDecision {
    if (!context.inAllowedGroups) {
      return { collect: false, reason: 'group_not_allowed' };
    }

    if (context.size > context.maxFileBytes) {
      return { collect: false, reason: 'size_exceeded' };
    }

    if (context.isSelf) {
      return { collect: false, reason: 'self_sender' };
    }

    if (context.isBot && !context.collectFromBots) {
      return {
        collect: false,
        reason: 'bot_sender',
      };
    }

    if (context.segmentType === 'sticker' || isPlatformStickerSubType(context.subType)) {
      return { collect: true, reason: 'platform_sticker' };
    }

    if (context.mime === 'image/gif' || context.isAnimated) {
      return { collect: true, reason: 'animated_gif' };
    }

    if (context.category === 'screenshot' || context.category === 'photo') {
      return { collect: false, reason: `rejected_category_${context.category}` };
    }

    if (context.category === 'other') {
      return { collect: false, reason: 'rejected_category_other' };
    }

    if (context.category !== 'sticker') {
      return { collect: false, reason: 'unknown_category' };
    }

    if (context.appearanceCount < context.minAppearancesForStatic) {
      return { collect: false, reason: 'insufficient_appearances' };
    }

    return { collect: true, reason: 'static_sticker_threshold_met' };
  }
}

export interface StickerReplacementCandidate {
  readonly hash: string;
  readonly mime: string;
  readonly ext: string;
  readonly size: number;
  readonly caption: string | null;
  readonly category: MediaImageCategory;
  readonly emotions: readonly string[];
  readonly collectedAt: number;
  readonly lastUsedAt: number | null;
  readonly useCount: number;
}

export interface StickerReplacementRequest {
  readonly candidates: readonly StickerReplacementCandidate[];
  readonly incomingSticker: {
    readonly hash: string;
    readonly size: number;
    readonly caption: string | null;
    readonly category: MediaImageCategory;
    readonly emotions: readonly string[];
  };
  readonly currentCount: number;
  readonly currentTotalBytes: number;
  readonly maxCount: number;
  readonly maxTotalBytes: number;
  readonly nowMs: number;
}

export interface StickerReplacementPolicy {
  selectEvictions(
    request: StickerReplacementRequest,
  ): Promise<readonly string[]> | readonly string[];
}

export class DefaultStickerReplacementPolicy implements StickerReplacementPolicy {
  selectEvictions(request: StickerReplacementRequest): readonly string[] {
    if (
      request.currentCount <= request.maxCount &&
      request.currentTotalBytes <= request.maxTotalBytes
    ) {
      return [];
    }

    const sorted = [...request.candidates].sort((a, b) => {
      const recencyA = a.lastUsedAt ?? a.collectedAt;
      const recencyB = b.lastUsedAt ?? b.collectedAt;
      if (recencyA !== recencyB) {
        return recencyA - recencyB;
      }
      if (a.useCount !== b.useCount) {
        return a.useCount - b.useCount;
      }
      if (a.collectedAt !== b.collectedAt) {
        return a.collectedAt - b.collectedAt;
      }
      return a.hash.localeCompare(b.hash);
    });

    const evicted: string[] = [];
    let count = request.currentCount;
    let totalBytes = request.currentTotalBytes;

    for (const candidate of sorted) {
      if (count <= request.maxCount && totalBytes <= request.maxTotalBytes) {
        break;
      }
      evicted.push(candidate.hash);
      count -= 1;
      totalBytes = Math.max(0, totalBytes - candidate.size);
    }

    return evicted;
  }
}

const EXPECTED_EXT_BY_MIME: Readonly<Record<string, SupportedImageExt>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

export interface StickerQuery {
  readonly platform?: Platform;
  readonly groupId?: string;
  readonly emotions?: readonly string[];
  readonly queryText?: string;
  readonly limit?: number;
  readonly scopeOverride?: StickerScope;
  readonly allowedMimes?: readonly SupportedImageMime[];
  readonly maxFileBytes?: number;
  readonly verifyMagicBytes?: boolean;
}

export interface SelectedSticker {
  readonly hash: string;
  readonly localPath: string;
  readonly mime: SupportedImageMime;
  readonly ext: SupportedImageExt;
  readonly size: number;
  readonly caption: string | null;
  readonly emotions: readonly StickerEmotion[];
  readonly score: number;
  readonly lastUsedAt: number | null;
  readonly useCount: number;
}

export interface StickerAvailableEmotionsQuery {
  readonly platform?: Platform;
  readonly groupId?: string;
  readonly scopeOverride?: StickerScope;
  readonly allowedMimes?: readonly SupportedImageMime[];
  readonly maxFileBytes?: number;
  readonly verifyMagicBytes?: boolean;
}

export interface StickerSelector {
  select(query: StickerQuery): Promise<readonly SelectedSticker[]>;
  markUsed(hash: string, usedAt?: number): Promise<boolean>;
  listAvailableEmotions?(query: StickerAvailableEmotionsQuery): Promise<readonly StickerEmotion[]>;
}

export interface DefaultStickerSelectorOptions {
  readonly stickersDir: string;
  readonly store: Store;
  readonly config: Pick<StickersConfig, 'scope' | 'cooldownMs' | 'recentPenaltyWindowMs'>;
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
}

export class DefaultStickerSelector implements StickerSelector {
  private readonly resolvedStickersDir: string;
  private readonly store: Store;
  private readonly config: Pick<StickersConfig, 'scope' | 'cooldownMs' | 'recentPenaltyWindowMs'>;
  private readonly clock: SimClock;
  private readonly random: GateRandomSource;

  constructor(options: DefaultStickerSelectorOptions) {
    this.resolvedStickersDir = path.resolve(options.stickersDir);
    this.store = options.store;
    this.config = options.config;
    this.clock = options.clock ?? new SystemClock();
    this.random = options.random ?? DEFAULT_RANDOM;
  }

  async select(query: StickerQuery): Promise<readonly SelectedSticker[]> {
    if (this.store.listStickers === undefined) {
      return [];
    }

    const effectiveScope = query.scopeOverride ?? this.config.scope;
    if (
      effectiveScope === 'group' &&
      (query.platform === undefined || query.groupId === undefined)
    ) {
      return [];
    }

    const candidates = await this.store.listStickers(
      effectiveScope === 'group' ? { platform: query.platform!, groupId: query.groupId! } : {},
    );

    if (candidates.length === 0) {
      return [];
    }

    const nowMs = this.clock.now();
    const requestedEmotions = normalizeStickerEmotions(query.emotions);
    const requestedEmotionSet = new Set<string>(requestedEmotions);
    const allowedMimeSet =
      query.allowedMimes !== undefined ? new Set<string>(query.allowedMimes) : null;
    const maxFileBytes = query.maxFileBytes;
    const verifyMagicBytes = query.verifyMagicBytes === true;
    const normalizedQueryText = query.queryText?.trim().toLowerCase() ?? '';
    const queryTerms =
      normalizedQueryText.length > 0
        ? normalizedQueryText.split(/\s+/).filter((t) => t.length > 0)
        : [];

    const scored: SelectedSticker[] = [];

    for (const record of candidates) {
      if (this.isInCooldown(record, nowMs)) {
        continue;
      }

      if (allowedMimeSet !== null) {
        if (!allowedMimeSet.has(record.mime)) {
          continue;
        }
        if (EXPECTED_EXT_BY_MIME[record.mime] !== record.ext) {
          continue;
        }
      }

      if (maxFileBytes !== undefined && record.size > maxFileBytes) {
        continue;
      }

      const recordEmotions = normalizeStickerEmotions(record.emotions);
      let baseScore = 1;
      if (requestedEmotionSet.size > 0) {
        let overlap = 0;
        for (const em of recordEmotions) {
          if (requestedEmotionSet.has(em)) {
            overlap += 1;
          }
        }
        if (overlap === 0) {
          continue;
        }
        baseScore = overlap / requestedEmotionSet.size;
      }

      if (queryTerms.length > 0 && record.caption !== null && record.caption.length > 0) {
        const lowerCaption = record.caption.toLowerCase();
        let textHits = 0;
        for (const term of queryTerms) {
          if (lowerCaption.includes(term)) {
            textHits += 1;
          }
        }
        if (textHits > 0) {
          baseScore += 0.25 * (textHits / queryTerms.length);
        }
      }

      const fileVerified = await this.verifyStickerFileOnDisk(record, {
        ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
        verifyMagicBytes,
      });
      if (fileVerified === null) {
        continue;
      }

      const recencyFactor = this.computeRecencyMultiplier(record, nowMs);
      const useCountFactor = 1 / (1 + 0.01 * Math.min(Math.max(0, record.useCount), 50));
      const rawRand = this.random();
      const clampedRand =
        Number.isFinite(rawRand) && rawRand >= 0 ? Math.min(rawRand, 0.999999) : 0;
      const jitter = clampedRand * 0.05;

      const score = baseScore * recencyFactor * useCountFactor + jitter;

      scored.push({
        hash: record.hash,
        localPath: fileVerified,
        mime: record.mime as SupportedImageMime,
        ext: record.ext as SupportedImageExt,
        size: record.size,
        caption: record.caption,
        emotions: recordEmotions,
        score,
        lastUsedAt: record.lastUsedAt,
        useCount: record.useCount,
      });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const aRecency = a.lastUsedAt ?? 0;
      const bRecency = b.lastUsedAt ?? 0;
      if (aRecency !== bRecency) {
        return aRecency - bRecency;
      }
      return a.hash.localeCompare(b.hash);
    });

    if (query.limit !== undefined && Number.isInteger(query.limit) && query.limit >= 0) {
      return scored.slice(0, query.limit);
    }

    return scored;
  }

  async listAvailableEmotions(
    query: StickerAvailableEmotionsQuery = {},
  ): Promise<readonly StickerEmotion[]> {
    if (this.store.listStickers === undefined) {
      return [];
    }

    const effectiveScope = query.scopeOverride ?? this.config.scope;
    if (
      effectiveScope === 'group' &&
      (query.platform === undefined || query.groupId === undefined)
    ) {
      return [];
    }

    const candidates = await this.store.listStickers(
      effectiveScope === 'group' ? { platform: query.platform!, groupId: query.groupId! } : {},
    );
    if (candidates.length === 0) {
      return [];
    }

    const nowMs = this.clock.now();
    const allowedMimeSet =
      query.allowedMimes !== undefined ? new Set<string>(query.allowedMimes) : null;
    const maxFileBytes = query.maxFileBytes;
    const verifyMagicBytes = query.verifyMagicBytes === true;
    const foundEmotions = new Set<StickerEmotion>();

    for (const record of candidates) {
      if (this.isInCooldown(record, nowMs)) {
        continue;
      }

      if (allowedMimeSet !== null) {
        if (!allowedMimeSet.has(record.mime)) {
          continue;
        }
        if (EXPECTED_EXT_BY_MIME[record.mime] !== record.ext) {
          continue;
        }
      }

      if (maxFileBytes !== undefined && record.size > maxFileBytes) {
        continue;
      }

      const recordEmotions = normalizeStickerEmotions(record.emotions);
      if (recordEmotions.length === 0) {
        continue;
      }

      const hasNewEmotion = recordEmotions.some((em) => !foundEmotions.has(em));
      if (!hasNewEmotion) {
        continue;
      }

      const fileVerified = await this.verifyStickerFileOnDisk(record, {
        ...(maxFileBytes !== undefined ? { maxFileBytes } : {}),
        verifyMagicBytes,
      });
      if (fileVerified === null) {
        continue;
      }

      for (const em of recordEmotions) {
        foundEmotions.add(em);
      }

      if (foundEmotions.size >= STICKER_EMOTION_VOCABULARY.length) {
        break;
      }
    }

    return STICKER_EMOTION_VOCABULARY.filter((em) => foundEmotions.has(em));
  }

  async markUsed(hash: string, usedAt: number = this.clock.now()): Promise<boolean> {
    if (this.store.markStickerUsed === undefined || !SHA256_HEX_PATTERN.test(hash)) {
      return false;
    }
    return this.store.markStickerUsed({ hash, usedAt });
  }

  private isInCooldown(record: StickerRecord, nowMs: number): boolean {
    if (record.lastUsedAt === null || this.config.cooldownMs <= 0) {
      return false;
    }
    if (nowMs < record.lastUsedAt) {
      return true;
    }
    return nowMs - record.lastUsedAt < this.config.cooldownMs;
  }

  private computeRecencyMultiplier(record: StickerRecord, nowMs: number): number {
    if (record.lastUsedAt === null || this.config.recentPenaltyWindowMs <= 0) {
      return 1;
    }
    const elapsed = Math.max(0, nowMs - record.lastUsedAt);
    if (elapsed >= this.config.recentPenaltyWindowMs) {
      return 1;
    }
    return 0.2 + 0.6 * (elapsed / this.config.recentPenaltyWindowMs);
  }

  private async verifyStickerFileOnDisk(
    record: StickerRecord,
    options?: { readonly maxFileBytes?: number; readonly verifyMagicBytes?: boolean },
  ): Promise<string | null> {
    try {
      const targetPath = resolveValidatedStickerPath({
        stickersDir: this.resolvedStickersDir,
        hash: record.hash,
        ext: record.ext,
      });
      const st = await lstat(targetPath);
      if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) {
        return null;
      }
      if (options?.maxFileBytes !== undefined && st.size > options.maxFileBytes) {
        return null;
      }
      const [realDir, realTarget] = await Promise.all([
        realpath(this.resolvedStickersDir),
        realpath(targetPath),
      ]);
      if (!isPathInsideDir(realDir, realTarget) || path.dirname(realTarget) !== realDir) {
        return null;
      }
      if (options?.verifyMagicBytes || options?.maxFileBytes !== undefined) {
        const openFlags =
          process.platform === 'win32'
            ? constants.O_RDONLY
            : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        const fh = await open(realTarget, openFlags);
        try {
          const fdStat = await fh.stat();
          if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.nlink > 1) {
            return null;
          }
          if (options.maxFileBytes !== undefined && fdStat.size > options.maxFileBytes) {
            return null;
          }
          if (options.verifyMagicBytes) {
            const prefixBuf = Buffer.allocUnsafe(IMAGE_MAGIC_MIN_PREFIX_BYTES);
            const { bytesRead } = await fh.read(prefixBuf, 0, prefixBuf.byteLength, 0);
            const magic = detectImageMagic(prefixBuf.subarray(0, bytesRead));
            if (magic === null || magic.mime !== record.mime || magic.ext !== record.ext) {
              return null;
            }
          }
        } finally {
          await fh.close().catch(() => undefined);
        }
      }
      return targetPath;
    } catch {
      return null;
    }
  }
}

export type StickerCollectStatus =
  | 'collected'
  | 'already_collected'
  | 'rejected'
  | 'blocked'
  | 'skipped'
  | 'unavailable'
  | 'invalid_image'
  | 'failed'
  | 'aborted';

export interface StickerCollectResult {
  readonly status: StickerCollectStatus;
  readonly hash: string;
  readonly reason?: string;
  readonly evictedHashes?: readonly string[];
}

export interface StickerLibraryStatsSnapshot {
  readonly activeTasks: number;
  readonly queuedTasks: number;
  readonly collectedCount: number;
  readonly deduplicatedCount: number;
  readonly rejectedCount: number;
  readonly blockedCount: number;
  readonly evictedCount: number;
  readonly failedCount: number;
}

export interface StickerLibraryServiceOptions {
  readonly stickersDir: string;
  readonly config: StickersConfig;
  readonly store: Store;
  readonly mediaCache: InboundMediaCache;
  readonly visionService?: MediaVisionService;
  readonly collectionPolicy?: StickerCollectionPolicy;
  readonly replacementPolicy?: StickerReplacementPolicy;
  readonly allowedGroups?: ReadonlySet<string> | readonly string[];
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly knownBotIds?: ReadonlySet<string> | readonly string[];
  readonly selfUserId?: string | (() => string);
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
  readonly showContent?: boolean;
  readonly onLog?: (entry: MediaCacheLogEntry) => void;
}

export async function removeStickerFileFromDisk(params: {
  readonly stickersDir: string;
  readonly hash: string;
  readonly ext: string;
}): Promise<boolean> {
  const resolvedDir = path.resolve(params.stickersDir);
  const targetPath = resolveValidatedStickerPath(params);
  let st;
  try {
    st = await lstat(targetPath);
  } catch (err: unknown) {
    if (getErrnoCode(err) === 'ENOENT') {
      return false;
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('拒绝删除表情目录中的符号链接或非普通文件');
  }
  const [realDir, realTarget] = await Promise.all([realpath(resolvedDir), realpath(targetPath)]);
  if (!isPathInsideDir(realDir, realTarget) || path.dirname(realTarget) !== realDir) {
    throw new Error('解析后的表情包真实路径超出表情目录范围');
  }
  try {
    await unlink(targetPath);
    return true;
  } catch (err: unknown) {
    if (getErrnoCode(err) === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

export class StickerLibraryService implements StickerSelector {
  public readonly stickersDir: string;

  private readonly resolvedStickersDir: string;
  private readonly config: StickersConfig;
  private readonly store: Store;
  private readonly mediaCache: InboundMediaCache;
  private readonly visionService: MediaVisionService | undefined;
  private readonly collectionPolicy: StickerCollectionPolicy;
  private readonly replacementPolicy: StickerReplacementPolicy;
  private readonly selector: DefaultStickerSelector;
  private readonly allowedGroupsSet: ReadonlySet<string> | null;
  private readonly isGroupAllowedFn: ((groupId: string) => boolean) | undefined;
  private readonly knownBotIdsSet: ReadonlySet<string>;
  private readonly selfUserId: string | (() => string) | undefined;
  private readonly clock: SimClock;
  private readonly showContent: boolean;
  private readonly onLog: ((entry: MediaCacheLogEntry) => void) | undefined;

  private unsubscribeCached: (() => void) | null = null;
  private unsubscribeVision: (() => void) | null = null;
  private dirReadyPromise: Promise<void> | null = null;
  private persistTail: Promise<void> = Promise.resolve();
  private persistInFlight = false;
  private queuedPersistCount = 0;
  private pendingEviction = false;
  private warnedMissingEnrichmentSupport = false;
  private readonly pendingTasks = new Set<Promise<unknown>>();
  private started = false;
  private stopped = false;

  private collectedCount = 0;
  private deduplicatedCount = 0;
  private rejectedCount = 0;
  private blockedCount = 0;
  private evictedCount = 0;
  private failedCount = 0;

  constructor(options: StickerLibraryServiceOptions) {
    this.stickersDir = options.stickersDir;
    this.resolvedStickersDir = path.resolve(options.stickersDir);
    this.config = options.config;
    this.store = options.store;
    this.mediaCache = options.mediaCache;
    this.visionService = options.visionService;
    this.collectionPolicy = options.collectionPolicy ?? new DefaultStickerCollectionPolicy();
    this.replacementPolicy = options.replacementPolicy ?? new DefaultStickerReplacementPolicy();
    this.allowedGroupsSet =
      options.allowedGroups !== undefined ? new Set(options.allowedGroups) : null;
    this.isGroupAllowedFn = options.isGroupAllowed;
    this.knownBotIdsSet =
      options.knownBotIds !== undefined ? new Set(options.knownBotIds) : new Set();
    this.selfUserId = options.selfUserId;
    this.clock = options.clock ?? new SystemClock();
    this.showContent = options.showContent ?? false;
    this.onLog = options.onLog;

    this.selector = new DefaultStickerSelector({
      stickersDir: this.stickersDir,
      store: this.store,
      config: this.config,
      clock: this.clock,
      ...(options.random !== undefined ? { random: options.random } : {}),
    });
  }

  start(): Promise<void> {
    if (this.stopped) {
      throw new Error('StickerLibraryService is already stopped');
    }
    if (this.started) {
      return Promise.resolve();
    }
    this.started = true;
    if (this.config.enabled) {
      this.unsubscribeCached = this.mediaCache.onImageCached((event) => {
        this.handleImageCached(event);
      });
      if (this.visionService?.onVisionCompleted !== undefined) {
        this.unsubscribeVision = this.visionService.onVisionCompleted((result) => {
          this.handleVisionCompleted(result);
        });
      }
    }
    return this.serializePersist(async () => {
      await this.cleanupOrphanFiles();
      if (this.config.enabled && !this.stopped) {
        await this.enforceCapacityLocked();
      }
    }).then(
      () => undefined,
      () => undefined,
    );
  }

  async cleanupOrphanFiles(): Promise<number> {
    if (this.stopped || this.store.listStickers === undefined) {
      return 0;
    }

    let entries;
    try {
      entries = await readdir(this.resolvedStickersDir, { withFileTypes: true });
    } catch (err: unknown) {
      if (getErrnoCode(err) === 'ENOENT') {
        return 0;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.emitLog({
        level: 'warn',
        message: `启动清理表情目录读取失败: ${msg}`,
        data: { reason: 'sticker_startup_cleanup_readdir_failed' },
      });
      return 0;
    }

    let knownFiles: Set<string>;
    try {
      const [existingStickers, stats] = await Promise.all([
        this.store.listStickers({}),
        this.store.getStickerLibraryStats !== undefined
          ? this.store.getStickerLibraryStats()
          : Promise.resolve(undefined),
      ]);
      if (this.stopped) {
        return 0;
      }
      if (stats !== undefined && stats.count !== existingStickers.length) {
        this.emitLog({
          level: 'warn',
          message: `启动清理中止：表情列表数量 (${existingStickers.length}) 与库统计 (${stats.count}) 不一致`,
          data: {
            reason: 'sticker_startup_cleanup_count_mismatch',
            listCount: existingStickers.length,
            statsCount: stats.count,
          },
        });
        return 0;
      }
      knownFiles = new Set(existingStickers.map((item) => `${item.hash}.${item.ext}`));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emitLog({
        level: 'warn',
        message: `启动清理读取表情库记录失败: ${msg}`,
        data: { reason: 'sticker_startup_cleanup_store_failed' },
      });
      return 0;
    }

    let deletedCount = 0;
    for (const entry of entries) {
      if (this.stopped) {
        break;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }
      if (entry.name.startsWith('.tmp-')) {
        const tmpPath = path.join(this.resolvedStickersDir, entry.name);
        try {
          const st = await lstat(tmpPath);
          if (st.isFile() && !st.isSymbolicLink()) {
            await unlink(tmpPath);
            deletedCount += 1;
          }
        } catch {
          // Ignore transient race or permission failure during best-effort startup cleanup.
        }
        continue;
      }

      const match = STICKER_FILE_PATTERN.exec(entry.name);
      if (match === null || match[1] === undefined || match[2] === undefined) {
        continue;
      }
      if (knownFiles.has(entry.name)) {
        continue;
      }
      try {
        const removed = await removeStickerFileFromDisk({
          stickersDir: this.resolvedStickersDir,
          hash: match[1],
          ext: match[2],
        });
        if (removed) {
          deletedCount += 1;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.emitLog({
          level: 'warn',
          message: `启动清理孤儿表情文件失败 (sha256=${match[1].slice(0, 12)}): ${msg}`,
          data: {
            reason: 'sticker_startup_orphan_unlink_failed',
            sha256Prefix: match[1].slice(0, 12),
          },
        });
      }
    }

    if (deletedCount > 0) {
      this.emitLog({
        level: 'info',
        message: `启动清理了 ${deletedCount} 个未入库的孤儿表情文件`,
        data: { deletedCount },
      });
    }
    return deletedCount;
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.unsubscribeCached !== null) {
      this.unsubscribeCached();
      this.unsubscribeCached = null;
    }
    if (this.unsubscribeVision !== null) {
      this.unsubscribeVision();
      this.unsubscribeVision = null;
    }
    await this.flush();
  }

  async flush(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.allSettled([...this.pendingTasks]);
    }
    await this.persistTail.catch(() => undefined);
  }

  getSelector(): StickerSelector {
    return this.selector;
  }

  select(query: StickerQuery): Promise<readonly SelectedSticker[]> {
    return this.selector.select(query);
  }

  listAvailableEmotions(
    query: StickerAvailableEmotionsQuery = {},
  ): Promise<readonly StickerEmotion[]> {
    return this.selector.listAvailableEmotions(query);
  }

  markUsed(hash: string, usedAt?: number): Promise<boolean> {
    return this.selector.markUsed(hash, usedAt);
  }

  getStats(): StickerLibraryStatsSnapshot {
    const queuedTasks = this.queuedPersistCount;
    const activeTasks = Math.max(0, this.pendingTasks.size - queuedTasks);
    return {
      activeTasks,
      queuedTasks,
      collectedCount: this.collectedCount,
      deduplicatedCount: this.deduplicatedCount,
      rejectedCount: this.rejectedCount,
      blockedCount: this.blockedCount,
      evictedCount: this.evictedCount,
      failedCount: this.failedCount,
    };
  }

  private emitLog(entry: MediaCacheLogEntry): void {
    try {
      this.onLog?.(entry);
    } catch {
      // Isolate observer errors from sticker workers.
    }
  }

  private resolveCurrentSelfUserId(): string | undefined {
    if (this.selfUserId === undefined) {
      return undefined;
    }
    return typeof this.selfUserId === 'function' ? this.selfUserId() : this.selfUserId;
  }

  private handleImageCached(event: MediaCachedEvent): void {
    if (!this.config.enabled || this.stopped) {
      return;
    }
    const inFlightVision = this.visionService?.getInFlightPromise(event.hash);
    void this.enqueueEvent(event, inFlightVision);
  }

  private handleVisionCompleted(result: VisionDescribeResult): void {
    if (!this.config.enabled || this.stopped) {
      return;
    }
    if (result.status !== 'described' && result.status !== 'cache_hit') {
      return;
    }
    if (!SHA256_HEX_PATTERN.test(result.hash)) {
      return;
    }
    const category: MediaImageCategory = result.category ?? 'unknown';
    const emotions = normalizeStickerEmotions(result.emotions);
    if (!isValidMediaCategory(category) && emotions.length === 0) {
      return;
    }
    if (this.store.enrichStickerMetadata === undefined || this.store.getSticker === undefined) {
      this.warnMissingEnrichmentStoreMethodsIfNeeded();
      return;
    }

    const taskPromise = (async () => {
      const existing = await this.store.getSticker!(result.hash).catch(() => null);
      if (existing === null || !needsStickerEnrichment(existing, emotions)) {
        return;
      }
      const preview = computeEnrichedStickerFields(existing, {
        caption: result.caption ?? null,
        category,
        emotions,
      });
      if (!preview.changed) {
        return;
      }
      await this.serializePersist(() =>
        this.enrichExistingStickerLocked({
          hash: result.hash,
          caption: result.caption ?? null,
          category,
          emotions,
        }),
      );
    })()
      .catch(() => undefined)
      .finally(() => {
        this.pendingTasks.delete(taskPromise);
      });
    this.pendingTasks.add(taskPromise);
  }

  enqueueEvent(
    event: MediaCachedEvent,
    inFlightVision?: Promise<VisionDescribeResult>,
  ): Promise<StickerCollectResult> {
    if (!this.config.enabled || this.stopped) {
      return Promise.resolve({
        status: 'skipped',
        hash: event.hash,
        reason: 'disabled_or_stopped',
      });
    }
    const taskPromise = this.processEvent(event, inFlightVision).finally(() => {
      this.pendingTasks.delete(taskPromise);
    });
    this.pendingTasks.add(taskPromise);
    return taskPromise;
  }

  private async ensureStickersDirReady(): Promise<void> {
    if (this.dirReadyPromise === null) {
      this.dirReadyPromise = (async () => {
        await mkdir(this.resolvedStickersDir, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') {
          await chmod(this.resolvedStickersDir, 0o700);
        }
      })().catch((err) => {
        this.dirReadyPromise = null;
        throw err;
      });
    }
    await this.dirReadyPromise;
  }

  private async processEvent(
    event: MediaCachedEvent,
    inFlightVision?: Promise<VisionDescribeResult>,
  ): Promise<StickerCollectResult> {
    const hashPrefix = event.hash.slice(0, 12);
    const loggedGroupId = redactGroupIdForLog(event.platform, event.groupId, this.showContent);
    let attemptedEvictionInThisEvent = false;

    const retryPendingEvictionIfNeeded = async (): Promise<void> => {
      if (this.pendingEviction && !attemptedEvictionInThisEvent && !this.stopped) {
        attemptedEvictionInThisEvent = true;
        await this.serializePersist(() =>
          this.enforceCapacityLocked({ loggedGroupId, hashPrefix }),
        ).catch(() => undefined);
      }
    };

    try {
      if (this.stopped) {
        return { status: 'aborted', hash: event.hash };
      }

      if (!SHA256_HEX_PATTERN.test(event.hash)) {
        return { status: 'invalid_image', hash: event.hash, reason: 'invalid_hash' };
      }

      const inAllowedGroups =
        this.isGroupAllowedFn !== undefined
          ? this.isGroupAllowedFn(event.groupId)
          : this.allowedGroupsSet === null || this.allowedGroupsSet.has(event.groupId);
      const currentSelfId = this.resolveCurrentSelfUserId();
      const isSelf =
        event.isSelf === true ||
        (currentSelfId !== undefined && event.senderUserId === currentSelfId);
      const isBot =
        isSelf ||
        event.senderIsBot === true ||
        (event.senderUserId !== undefined && this.knownBotIdsSet.has(event.senderUserId));

      // Early group/bot checks before touching DB or vision
      if (!inAllowedGroups) {
        this.rejectedCount += 1;
        return { status: 'rejected', hash: event.hash, reason: 'group_not_allowed' };
      }

      if (isSelf) {
        this.rejectedCount += 1;
        return {
          status: 'rejected',
          hash: event.hash,
          reason: 'self_sender',
        };
      }

      if (isBot && !this.config.collectFromBots) {
        this.rejectedCount += 1;
        return {
          status: 'rejected',
          hash: event.hash,
          reason: 'bot_sender',
        };
      }

      // Blocked tombstones must never be re-collected
      if (this.store.isStickerBlocked !== undefined) {
        const blocked = await this.store.isStickerBlocked(event.hash);
        if (blocked) {
          this.blockedCount += 1;
          return { status: 'blocked', hash: event.hash, reason: 'tombstoned_blocked' };
        }
      }

      if (this.stopped) {
        return { status: 'aborted', hash: event.hash };
      }

      // Existing sticker: ensure group scope is recorded and enrich unknown/emotionless metadata if classification is now available
      if (this.store.getSticker !== undefined) {
        const existingSticker = await this.store.getSticker(event.hash);
        if (existingSticker !== null) {
          await this.store.addStickerGroup?.({
            hash: event.hash,
            platform: event.platform,
            groupId: event.groupId,
            timestamp: this.clock.now(),
          });
          this.deduplicatedCount += 1;

          if (needsStickerEnrichment(existingSticker)) {
            const resolved = await this.resolveClassificationForHash(
              event.hash,
              event.segmentType,
              inFlightVision,
            );
            if (this.stopped) {
              return { status: 'aborted', hash: event.hash };
            }
            if (isValidMediaCategory(resolved.category) || resolved.emotions.length > 0) {
              await this.serializePersist(() =>
                this.enrichExistingStickerLocked({
                  hash: event.hash,
                  caption: resolved.caption,
                  category: resolved.category,
                  emotions: resolved.emotions,
                }),
              );
            }
          }

          await retryPendingEvictionIfNeeded();
          return {
            status: 'already_collected',
            hash: event.hash,
            reason: 'already_in_library',
          };
        }
      } else {
        this.warnMissingEnrichmentStoreMethodsIfNeeded();
      }

      // Resolve classification from in-flight vision, cached media record, or vision enqueue
      const resolvedClassification = await this.resolveClassificationForHash(
        event.hash,
        event.segmentType,
        inFlightVision,
      );
      const category = resolvedClassification.category;
      const emotions = resolvedClassification.emotions;
      const caption = resolvedClassification.caption;

      if (this.stopped) {
        return { status: 'aborted', hash: event.hash };
      }

      // Read hash-verified bytes from mediaCache (never trusting raw localPath directly)
      const cachedBytes = await this.mediaCache.readCachedBytes(event.hash);
      if (cachedBytes === null) {
        return { status: 'unavailable', hash: event.hash, reason: 'cached_bytes_unavailable' };
      }

      let isAnimated = false;
      if (cachedBytes.mime === 'image/gif') {
        const gifRes = extractGifFirstFrame(cachedBytes.bytes);
        if (!gifRes.ok) {
          this.rejectedCount += 1;
          return { status: 'invalid_image', hash: event.hash, reason: gifRes.reason };
        }
        isAnimated = gifRes.isAnimated;
      }

      const excludeSenderIds = new Set<string>(this.knownBotIdsSet);
      if (currentSelfId !== undefined && currentSelfId.length > 0) {
        excludeSenderIds.add(currentSelfId);
      }
      let appearanceStats =
        this.store.getMediaAppearanceStats !== undefined
          ? await this.store.getMediaAppearanceStats(event.hash, {
              excludeBotsAndSelf: true,
              ...(excludeSenderIds.size > 0 ? { excludeSenderIds: [...excludeSenderIds] } : {}),
            })
          : { appearanceCount: 1, distinctSenderCount: event.senderUserId !== undefined ? 1 : 0 };

      if (
        this.store.getMediaAppearanceStats !== undefined &&
        this.store.getMessage !== undefined &&
        !isSelf &&
        (!isBot || this.config.collectFromBots)
      ) {
        const storedMessage = await this.store
          .getMessage({
            platform: event.platform,
            groupId: event.groupId,
            messageId: event.messageId,
          })
          .catch(() => undefined);
        if (storedMessage === null) {
          appearanceStats = {
            appearanceCount: appearanceStats.appearanceCount + 1,
            distinctSenderCount: Math.max(
              appearanceStats.distinctSenderCount,
              event.senderUserId !== undefined && event.senderUserId.length > 0 ? 1 : 0,
            ),
          };
        }
      }

      const policyContext: StickerCollectionContext = {
        platform: event.platform,
        groupId: event.groupId,
        messageId: event.messageId,
        segmentIndex: event.segmentIndex,
        segmentType: event.segmentType,
        ...(event.segmentSourceKind !== undefined ? { sourceKind: event.segmentSourceKind } : {}),
        ...(event.segmentSubType !== undefined ? { subType: event.segmentSubType } : {}),
        hash: cachedBytes.hash,
        mime: cachedBytes.mime,
        ext: cachedBytes.ext,
        isAnimated,
        ...(event.segmentWidth !== undefined ? { width: event.segmentWidth } : {}),
        ...(event.segmentHeight !== undefined ? { height: event.segmentHeight } : {}),
        size: cachedBytes.size,
        category,
        emotions,
        appearanceCount: appearanceStats.appearanceCount,
        distinctSenderCount: appearanceStats.distinctSenderCount,
        isBot,
        isSelf,
        inAllowedGroups,
        collectFromBots: this.config.collectFromBots,
        minAppearancesForStatic: this.config.minAppearancesForStatic,
        maxFileBytes: this.config.maxFileBytes,
      };

      const decision = this.collectionPolicy.evaluate(policyContext);
      if (!decision.collect) {
        this.rejectedCount += 1;
        await retryPendingEvictionIfNeeded();
        return { status: 'rejected', hash: event.hash, reason: decision.reason };
      }

      if (cachedBytes.size > this.config.maxTotalBytes) {
        this.rejectedCount += 1;
        await retryPendingEvictionIfNeeded();
        return { status: 'rejected', hash: event.hash, reason: 'exceeds_library_max_total_bytes' };
      }

      attemptedEvictionInThisEvent = true;
      return await this.serializePersist(() =>
        this.persistAndEnforceCapacity({
          event,
          bytes: cachedBytes.bytes,
          mime: cachedBytes.mime,
          ext: cachedBytes.ext,
          size: cachedBytes.size,
          caption,
          category,
          emotions,
          isAnimated,
          reason: decision.reason,
          loggedGroupId,
          hashPrefix,
        }),
      );
    } catch (error: unknown) {
      if (this.stopped) {
        return { status: 'aborted', hash: event.hash };
      }
      this.failedCount += 1;
      const msg = error instanceof Error ? error.message : String(error);
      this.emitLog({
        level: 'warn',
        groupId: loggedGroupId,
        message: `表情包收集失败 (sha256=${hashPrefix}): ${msg}`,
        data: { reason: 'sticker_collect_error', sha256Prefix: hashPrefix },
      });
      return { status: 'failed', hash: event.hash, reason: 'sticker_collect_error' };
    }
  }

  private async resolveClassificationForHash(
    hash: string,
    segmentType: 'image' | 'sticker',
    inFlightVision?: Promise<VisionDescribeResult>,
  ): Promise<{
    readonly caption: string | null;
    readonly category: MediaImageCategory;
    readonly emotions: readonly StickerEmotion[];
  }> {
    let category: MediaImageCategory = 'unknown';
    let emotions: readonly StickerEmotion[] = [];
    let caption: string | null = null;

    if (inFlightVision !== undefined) {
      const visionResult = await inFlightVision.catch(() => undefined);
      if (visionResult !== undefined) {
        if (visionResult.caption !== undefined) {
          caption = visionResult.caption;
        }
        if (visionResult.category !== undefined) {
          category = visionResult.category;
        }
        if (visionResult.emotions !== undefined) {
          emotions = normalizeStickerEmotions(visionResult.emotions);
        }
      }
      if (caption === null || category === 'unknown' || emotions.length === 0) {
        const mediaRow = await this.store.getMedia(hash).catch(() => null);
        if (mediaRow !== null) {
          if (caption === null && mediaRow.caption !== null) {
            caption = mediaRow.caption;
          }
          if (category === 'unknown' && mediaRow.category !== undefined) {
            category = mediaRow.category;
          }
          if (emotions.length === 0 && mediaRow.emotions !== undefined) {
            emotions = normalizeStickerEmotions(mediaRow.emotions);
          }
        }
      }
      return { caption, category, emotions };
    }

    if (this.visionService !== undefined) {
      const classificationEnabled = this.visionService.isStickerClassificationEnabled();
      const memCached = this.visionService.getCachedClassification(hash);
      if (memCached !== null && (!classificationEnabled || memCached.hasClassificationRecord)) {
        return {
          caption: memCached.caption,
          category: memCached.category,
          emotions: normalizeStickerEmotions(memCached.emotions),
        };
      }

      const mediaRow = await this.store.getMedia(hash).catch(() => null);
      if (
        mediaRow?.caption !== null &&
        mediaRow?.caption !== undefined &&
        (!classificationEnabled || mediaRow.category !== undefined)
      ) {
        return {
          caption: mediaRow.caption,
          category: mediaRow.category ?? 'unknown',
          emotions: normalizeStickerEmotions(mediaRow.emotions),
        };
      }

      if (this.visionService.isEnabled()) {
        const visionResult = await this.visionService
          .enqueueHash(hash, segmentType)
          .catch(() => undefined);
        if (visionResult !== undefined) {
          if (visionResult.caption !== undefined) {
            caption = visionResult.caption;
          }
          if (visionResult.category !== undefined) {
            category = visionResult.category;
          }
          if (visionResult.emotions !== undefined) {
            emotions = normalizeStickerEmotions(visionResult.emotions);
          }
        }
        if (caption === null || category === 'unknown' || emotions.length === 0) {
          const latestMediaRow = await this.store.getMedia(hash).catch(() => null);
          const fallbackRow = latestMediaRow ?? mediaRow;
          if (fallbackRow !== null) {
            if (caption === null && fallbackRow.caption !== null) {
              caption = fallbackRow.caption;
            }
            if (category === 'unknown' && fallbackRow.category !== undefined) {
              category = fallbackRow.category;
            }
            if (emotions.length === 0 && fallbackRow.emotions !== undefined) {
              emotions = normalizeStickerEmotions(fallbackRow.emotions);
            }
          }
        }
        return { caption, category, emotions };
      }

      if (mediaRow !== null) {
        return {
          caption: mediaRow.caption,
          category: mediaRow.category ?? 'unknown',
          emotions: normalizeStickerEmotions(mediaRow.emotions),
        };
      }
      if (memCached !== null) {
        return {
          caption: memCached.caption,
          category: memCached.category,
          emotions: normalizeStickerEmotions(memCached.emotions),
        };
      }
      return { caption, category, emotions };
    }

    const mediaRow = await this.store.getMedia(hash).catch(() => null);
    if (mediaRow !== null) {
      caption = mediaRow.caption;
      category = mediaRow.category ?? 'unknown';
      emotions = normalizeStickerEmotions(mediaRow.emotions);
    }
    return { caption, category, emotions };
  }

  private warnMissingEnrichmentStoreMethodsIfNeeded(): void {
    if (this.warnedMissingEnrichmentSupport) {
      return;
    }
    const missing: string[] = [];
    if (this.store.enrichStickerMetadata === undefined) {
      missing.push('enrichStickerMetadata');
    }
    if (this.store.getSticker === undefined) {
      missing.push('getSticker');
    }
    if (missing.length === 0) {
      return;
    }
    this.warnedMissingEnrichmentSupport = true;
    this.emitLog({
      level: 'warn',
      message: `表情库 Store 未实现 ${missing.join(' / ')}，已跳过已有表情元数据富化（仅记此一次告警）`,
      data: {
        reason: 'sticker_enrichment_store_unsupported',
        missingMethods: missing,
      },
    });
  }

  private async enrichExistingStickerLocked(params: {
    readonly hash: string;
    readonly caption: string | null;
    readonly category: MediaImageCategory;
    readonly emotions: readonly StickerEmotion[];
  }): Promise<boolean> {
    if (this.stopped) {
      return false;
    }
    if (this.store.enrichStickerMetadata === undefined || this.store.getSticker === undefined) {
      this.warnMissingEnrichmentStoreMethodsIfNeeded();
      return false;
    }

    if (this.store.isStickerBlocked !== undefined) {
      const blocked = await this.store.isStickerBlocked(params.hash);
      if (blocked) {
        return false;
      }
    }

    const existing = await this.store.getSticker(params.hash);
    if (existing === null || !needsStickerEnrichment(existing, params.emotions)) {
      return false;
    }

    const merged = computeEnrichedStickerFields(existing, {
      caption: params.caption,
      category: params.category,
      emotions: params.emotions,
    });
    if (!merged.changed) {
      return false;
    }

    const updated = await this.store.enrichStickerMetadata({
      hash: params.hash,
      caption: merged.caption,
      category: merged.category,
      emotions: merged.emotions,
    });

    if (updated === null) {
      return false;
    }

    const enrichedActually =
      updated.category !== existing.category ||
      updated.emotions.length !== existing.emotions.length ||
      updated.emotions.some((em, idx) => em !== existing.emotions[idx]) ||
      updated.caption !== existing.caption;
    if (enrichedActually) {
      const hashPrefix = params.hash.slice(0, 12);
      this.emitLog({
        level: 'debug',
        message: `已补全表情包分类与情绪 (sha256=${hashPrefix}, category=${updated.category}, emotions=${updated.emotions.length})`,
        data: {
          reason: 'sticker_metadata_enriched',
          sha256Prefix: hashPrefix,
          category: updated.category,
          emotionCount: updated.emotions.length,
        },
      });
    }
    return enrichedActually;
  }

  private serializePersist<T>(fn: () => Promise<T>): Promise<T> {
    const isQueued = this.persistInFlight;
    if (isQueued) {
      this.queuedPersistCount += 1;
    } else {
      this.persistInFlight = true;
    }

    let decremented = !isQueued;
    const run = this.persistTail
      .catch(() => undefined)
      .then(() => {
        if (!decremented) {
          decremented = true;
          this.queuedPersistCount = Math.max(0, this.queuedPersistCount - 1);
        }
        this.persistInFlight = true;
        return fn();
      })
      .finally(() => {
        if (!decremented) {
          decremented = true;
          this.queuedPersistCount = Math.max(0, this.queuedPersistCount - 1);
        }
        if (this.queuedPersistCount === 0) {
          this.persistInFlight = false;
        }
      });

    this.persistTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persistAndEnforceCapacity(params: {
    readonly event: MediaCachedEvent;
    readonly bytes: Buffer;
    readonly mime: SupportedImageMime;
    readonly ext: SupportedImageExt;
    readonly size: number;
    readonly caption: string | null;
    readonly category: MediaImageCategory;
    readonly emotions: readonly StickerEmotion[];
    readonly isAnimated: boolean;
    readonly reason: string;
    readonly loggedGroupId: string;
    readonly hashPrefix: string;
  }): Promise<StickerCollectResult> {
    if (this.stopped) {
      return { status: 'aborted', hash: params.event.hash };
    }

    // Re-check tombstone and existing sticker inside serialized lock
    if (this.store.isStickerBlocked !== undefined) {
      const blocked = await this.store.isStickerBlocked(params.event.hash);
      if (blocked) {
        this.blockedCount += 1;
        return { status: 'blocked', hash: params.event.hash, reason: 'tombstoned_blocked' };
      }
    }

    let effectiveCaption = params.caption;
    let effectiveCategory = params.category;
    let effectiveEmotions = params.emotions;
    if (effectiveCategory === 'unknown' || effectiveEmotions.length === 0) {
      const memCached = this.visionService?.getCachedClassification(params.event.hash);
      if (memCached !== null && memCached !== undefined) {
        if (
          effectiveCaption === null ||
          (effectiveCategory === 'unknown' && isValidMediaCategory(memCached.category))
        ) {
          effectiveCaption = memCached.caption;
        }
        if (effectiveCategory === 'unknown' && isValidMediaCategory(memCached.category)) {
          effectiveCategory = memCached.category;
        }
        if (effectiveEmotions.length === 0 && memCached.emotions.length > 0) {
          effectiveEmotions = normalizeStickerEmotions(memCached.emotions);
        }
      }
      if (effectiveCategory === 'unknown' || effectiveEmotions.length === 0) {
        const mediaRow = await this.store.getMedia(params.event.hash).catch(() => null);
        if (mediaRow !== null) {
          if (
            mediaRow.caption !== null &&
            (effectiveCaption === null ||
              (effectiveCategory === 'unknown' && isValidMediaCategory(mediaRow.category)))
          ) {
            effectiveCaption = mediaRow.caption;
          }
          if (effectiveCategory === 'unknown' && isValidMediaCategory(mediaRow.category)) {
            effectiveCategory = mediaRow.category;
          }
          if (effectiveEmotions.length === 0 && mediaRow.emotions !== undefined) {
            effectiveEmotions = normalizeStickerEmotions(mediaRow.emotions);
          }
        }
      }
    }

    if (this.store.getSticker !== undefined) {
      const existing = await this.store.getSticker(params.event.hash);
      if (existing !== null) {
        await this.store.addStickerGroup?.({
          hash: params.event.hash,
          platform: params.event.platform,
          groupId: params.event.groupId,
          timestamp: this.clock.now(),
        });
        this.deduplicatedCount += 1;
        if (
          needsStickerEnrichment(existing, effectiveEmotions) &&
          (isValidMediaCategory(effectiveCategory) || effectiveEmotions.length > 0)
        ) {
          await this.enrichExistingStickerLocked({
            hash: params.event.hash,
            caption: effectiveCaption,
            category: effectiveCategory,
            emotions: effectiveEmotions,
          });
        }
        return {
          status: 'already_collected',
          hash: params.event.hash,
          reason: 'already_in_library',
        };
      }
    }

    // 1. Write new sticker file atomically and persist to DB BEFORE evicting old stickers
    const destPath = await this.writeStickerFileAtomically(
      params.event.hash,
      params.ext,
      params.bytes,
    );
    if (this.stopped) {
      await unlink(destPath).catch(() => undefined);
      return { status: 'aborted', hash: params.event.hash };
    }

    const nowMs = this.clock.now();
    if (this.store.upsertSticker !== undefined) {
      try {
        await this.store.upsertSticker({
          hash: params.event.hash,
          mime: params.mime,
          ext: params.ext,
          size: params.size,
          localPath: destPath,
          caption: effectiveCaption,
          category: effectiveCategory,
          emotions: effectiveEmotions,
          segmentType: params.event.segmentType,
          ...(params.event.segmentSourceKind !== undefined
            ? { sourceKind: params.event.segmentSourceKind }
            : {}),
          isAnimated: params.isAnimated,
          ...(params.event.segmentWidth !== undefined ? { width: params.event.segmentWidth } : {}),
          ...(params.event.segmentHeight !== undefined
            ? { height: params.event.segmentHeight }
            : {}),
          platform: params.event.platform,
          groupId: params.event.groupId,
          collectedAt: nowMs,
        });
      } catch (err) {
        await unlink(destPath).catch(() => undefined);
        throw err;
      }
    }

    this.collectedCount += 1;

    // 2. Evict via replacement policy ONLY AFTER new sticker has been persisted successfully
    const evictedHashes = await this.enforceCapacityLocked({
      protectHash: params.event.hash,
      incomingSticker: {
        hash: params.event.hash,
        size: params.size,
        caption: effectiveCaption,
        category: effectiveCategory,
        emotions: effectiveEmotions,
      },
      loggedGroupId: params.loggedGroupId,
      hashPrefix: params.hashPrefix,
    });

    this.emitLog({
      level: 'debug',
      message: `已收录表情包 (sha256=${params.hashPrefix}, mime=${params.mime}, size=${params.size}, reason=${params.reason}, evicted=${evictedHashes.length})`,
      data: {
        sha256Prefix: params.hashPrefix,
        mime: params.mime,
        size: params.size,
        reason: params.reason,
        category: effectiveCategory,
        emotionCount: effectiveEmotions.length,
        evictedCount: evictedHashes.length,
      },
    });

    return {
      status: 'collected',
      hash: params.event.hash,
      reason: params.reason,
      ...(evictedHashes.length > 0 ? { evictedHashes } : {}),
    };
  }

  private async enforceCapacityLocked(params?: {
    readonly protectHash?: string;
    readonly incomingSticker?: StickerReplacementRequest['incomingSticker'];
    readonly loggedGroupId?: string;
    readonly hashPrefix?: string;
  }): Promise<string[]> {
    const evictedHashes: string[] = [];
    if (
      this.stopped ||
      this.store.listStickers === undefined ||
      this.store.getStickerLibraryStats === undefined ||
      this.store.deleteStickers === undefined
    ) {
      return evictedHashes;
    }

    try {
      const stats = await this.store.getStickerLibraryStats();
      if (stats.count <= this.config.maxCount && stats.totalBytes <= this.config.maxTotalBytes) {
        this.pendingEviction = false;
        return evictedHashes;
      }

      const allExisting = await this.store.listStickers({});
      const candidates: StickerReplacementCandidate[] = allExisting
        .filter((item) => params?.protectHash === undefined || item.hash !== params.protectHash)
        .map((item) => ({
          hash: item.hash,
          mime: item.mime,
          ext: item.ext,
          size: item.size,
          caption: item.caption,
          category: item.category,
          emotions: item.emotions,
          collectedAt: item.collectedAt,
          lastUsedAt: item.lastUsedAt,
          useCount: item.useCount,
        }));

      const victims = await this.replacementPolicy.selectEvictions({
        candidates,
        incomingSticker: params?.incomingSticker ?? {
          hash: '',
          size: 0,
          caption: null,
          category: 'unknown',
          emotions: [],
        },
        currentCount: stats.count,
        currentTotalBytes: stats.totalBytes,
        maxCount: this.config.maxCount,
        maxTotalBytes: this.config.maxTotalBytes,
        nowMs: this.clock.now(),
      });

      const filteredVictims = victims.filter(
        (h) => params?.protectHash === undefined || h !== params.protectHash,
      );
      if (filteredVictims.length > 0 && !this.stopped) {
        const victimSet = new Set(filteredVictims);
        const victimRecords = allExisting.filter((item) => victimSet.has(item.hash));
        await this.store.deleteStickers(filteredVictims);
        for (const victim of victimRecords) {
          try {
            await removeStickerFileFromDisk({
              stickersDir: this.resolvedStickersDir,
              hash: victim.hash,
              ext: victim.ext,
            });
          } catch (unlinkErr: unknown) {
            const unlinkMsg = unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr);
            this.emitLog({
              level: 'warn',
              ...(params?.loggedGroupId !== undefined ? { groupId: params.loggedGroupId } : {}),
              message: `淘汰旧表情文件删除失败，将在下次启动时清理 (sha256=${victim.hash.slice(0, 12)}): ${unlinkMsg}`,
              data: {
                reason: 'sticker_evict_unlink_failed',
                sha256Prefix: victim.hash.slice(0, 12),
              },
            });
          }
          evictedHashes.push(victim.hash);
          this.evictedCount += 1;
        }
      }
      this.pendingEviction = false;
    } catch (evictErr: unknown) {
      this.pendingEviction = true;
      const evictMsg = evictErr instanceof Error ? evictErr.message : String(evictErr);
      const prefixNote = params?.hashPrefix !== undefined ? ` (sha256=${params.hashPrefix})` : '';
      this.emitLog({
        level: 'warn',
        ...(params?.loggedGroupId !== undefined ? { groupId: params.loggedGroupId } : {}),
        message: `表情包淘汰执行失败${prefixNote}: ${evictMsg}`,
        data: {
          reason: 'sticker_evict_error',
          ...(params?.hashPrefix !== undefined ? { sha256Prefix: params.hashPrefix } : {}),
        },
      });
    }
    return evictedHashes;
  }

  private async writeStickerFileAtomically(
    hash: string,
    ext: SupportedImageExt,
    bytes: Buffer,
  ): Promise<string> {
    if (!SHA256_HEX_PATTERN.test(hash)) {
      throw new Error('Invalid sticker SHA-256 hash');
    }
    await this.ensureStickersDirReady();

    const finalPath = path.join(this.resolvedStickersDir, `${hash}.${ext}`);
    if (
      !isPathInsideDir(this.resolvedStickersDir, finalPath) ||
      path.dirname(finalPath) !== this.resolvedStickersDir
    ) {
      throw new Error('Unsafe sticker file path');
    }

    // Verify existing file hash if already present on disk
    try {
      const existingStat = await lstat(finalPath);
      if (
        existingStat.isFile() &&
        !existingStat.isSymbolicLink() &&
        existingStat.size === bytes.byteLength
      ) {
        const existingBytes = await this.readRegularFileSafe(finalPath, this.config.maxFileBytes);
        if (existingBytes !== null) {
          const existingHash = createHash('sha256').update(existingBytes).digest('hex');
          if (existingHash === hash) {
            return finalPath;
          }
        }
      }
    } catch {
      // Does not exist yet; write atomically below.
    }

    const tmpPath = path.join(this.resolvedStickersDir, `.tmp-${process.pid}-${randomUUID()}`);
    const nowDate = new Date(this.clock.now());
    let written = false;
    try {
      const fh = await open(tmpPath, 'wx', 0o600);
      try {
        await fh.writeFile(bytes);
      } finally {
        await fh.close();
      }
      if (process.platform !== 'win32') {
        await chmod(tmpPath, 0o600);
      }
      await utimes(tmpPath, nowDate, nowDate);
      await rename(tmpPath, finalPath);
      written = true;
    } finally {
      if (!written) {
        await unlink(tmpPath).catch(() => undefined);
      }
    }

    return finalPath;
  }

  private async readRegularFileSafe(filePath: string, maxBytes: number): Promise<Buffer | null> {
    let preLstat;
    try {
      preLstat = await lstat(filePath);
    } catch {
      return null;
    }
    if (!preLstat.isFile() || preLstat.isSymbolicLink()) {
      return null;
    }
    const openFlags =
      process.platform === 'win32'
        ? constants.O_RDONLY
        : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
    let fh;
    try {
      fh = await open(filePath, openFlags);
    } catch {
      return null;
    }
    try {
      const fdStat = await fh.stat();
      if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > maxBytes) {
        return null;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
      while (true) {
        const toRead = Math.min(buf.byteLength, maxBytes + 1 - total);
        const { bytesRead } = await fh.read(buf, 0, toRead, total);
        if (bytesRead === 0) {
          break;
        }
        total += bytesRead;
        if (total > maxBytes) {
          return null;
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks, total);
    } finally {
      await fh.close().catch(() => undefined);
    }
  }
}
