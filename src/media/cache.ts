import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
  utimes,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { redactGroupIdForLog, redactUserIdForLog } from '../config/redact.js';
import type { MediaConfig } from '../config/schema.js';
import type {
  ChatMessage,
  ImageSegment,
  Platform,
  StickerSegment,
  StickerSourceKind,
} from '../core/events.js';
import type { Store } from '../store/types.js';
import {
  MediaDownloadError,
  downloadMediaImage,
  type MediaDnsLookupFn,
  type MediaDownloadErrorCode,
} from './downloader.js';
import { detectImageMagic, type SupportedImageExt, type SupportedImageMime } from './magic.js';
import { scrubMediaUrls } from './validator.js';

const DAY_MS = 24 * 60 * 60 * 1_000;
const ORPHAN_TMP_GRACE_MS = 10 * 60 * 1_000;
const MAX_IN_MEMORY_MESSAGE_CACHE = 2_000;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const CACHED_MEDIA_FILE_PATTERN = /^([0-9a-f]{64})\.(jpg|png|gif|webp)$/;
const SUPPORTED_CACHE_EXTENSIONS: readonly SupportedImageExt[] = ['png', 'jpg', 'gif', 'webp'];

export interface CachedImageMetadata {
  readonly hash: string;
  readonly mime: SupportedImageMime;
  readonly ext: SupportedImageExt;
  readonly size: number;
  readonly localPath: string;
  readonly createdAt: number;
}

export interface CachedImageData extends CachedImageMetadata {
  readonly bytes: Buffer;
}

export interface CachedMessageImageEntry extends CachedImageMetadata {
  readonly segmentIndex: number;
  readonly segmentType: 'image' | 'sticker';
}

export interface MessageImageQuery {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex?: number;
}

export type MediaIngestStatus =
  'cached' | 'duplicate' | 'skipped' | 'dropped' | 'failed' | 'aborted';

export interface MediaIngestResult {
  readonly status: MediaIngestStatus;
  readonly segmentIndex: number;
  readonly segmentType: 'image' | 'sticker';
  readonly hash?: string;
  readonly mime?: SupportedImageMime;
  readonly ext?: SupportedImageExt;
  readonly size?: number;
  readonly localPath?: string;
  readonly errorCode?: MediaDownloadErrorCode;
  readonly errorMessage?: string;
}

export interface MediaTaskHandle {
  readonly segmentIndex: number;
  readonly segmentType: 'image' | 'sticker';
  readonly promise: Promise<MediaIngestResult>;
}

export interface MediaCachedEvent {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly segmentType: 'image' | 'sticker';
  readonly hash: string;
  readonly mime: SupportedImageMime;
  readonly ext: SupportedImageExt;
  readonly size: number;
  readonly localPath: string;
  readonly deduplicated: boolean;
  readonly createdAt: number;
  readonly senderUserId?: string;
  readonly senderIsBot?: boolean;
  readonly isSelf?: boolean;
  readonly segmentSourceKind?: StickerSourceKind;
  readonly segmentSubType?: string | number;
  readonly segmentWidth?: number;
  readonly segmentHeight?: number;
}

export interface MediaCleanupResult {
  readonly deletedFiles: number;
  readonly freedBytes: number;
  readonly remainingFiles: number;
  readonly remainingBytes: number;
}

export interface MediaCacheStats {
  readonly activeDownloads: number;
  readonly queuedDownloads: number;
  readonly totalCachedFiles: number;
  readonly totalCachedBytes: number;
  readonly droppedCount: number;
  readonly failedCount: number;
  readonly deduplicatedCount: number;
}

export interface MediaCacheLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly message: string;
  readonly groupId?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface InboundMediaCacheOptions {
  readonly mediaDir: string;
  readonly config: MediaConfig;
  readonly store?: Store;
  readonly clock?: SimClock;
  readonly localBaseDir?: string;
  readonly showContent?: boolean;
  readonly onLog?: (entry: MediaCacheLogEntry) => void;
  /** @internal Test-only loopback HTTP/HTTPS allowance. Never enable in production. */
  readonly allowLoopbackForTests?: boolean;
  /** @internal Test-only loopback port allowlist when `allowLoopbackForTests` is `true`. */
  readonly allowedLoopbackPortsForTests?: readonly number[];
  /** @internal Test-only injectable DNS lookup function. */
  readonly dnsLookupForTests?: MediaDnsLookupFn;
}

type TaskSource =
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'local'; readonly rawPath: string; readonly baseDir: string };

interface QueuedMediaTask {
  readonly key: string;
  readonly messageKey: string;
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segmentIndex: number;
  readonly segmentType: 'image' | 'sticker';
  readonly source: TaskSource;
  readonly senderUserId?: string;
  readonly senderIsBot?: boolean;
  readonly isSelf?: boolean;
  readonly segmentSourceKind?: StickerSourceKind;
  readonly segmentSubType?: string | number;
  readonly segmentWidth?: number;
  readonly segmentHeight?: number;
  readonly resolve: (result: MediaIngestResult) => void;
  readonly promise: Promise<MediaIngestResult>;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function extFromMime(mime: string): SupportedImageExt | null {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return null;
  }
}

function isPathInsideDir(dirResolved: string, targetResolved: string): boolean {
  const normDir = process.platform === 'win32' ? dirResolved.toLowerCase() : dirResolved;
  const normTarget = process.platform === 'win32' ? targetResolved.toLowerCase() : targetResolved;
  const rel = path.relative(normDir, normTarget);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function segmentTaskKey(
  platform: Platform,
  groupId: string,
  messageId: string,
  segmentIndex: number,
): string {
  return `${platform}\0${groupId}\0${messageId}\0${segmentIndex}`;
}

function messageScopeKey(platform: Platform, groupId: string, messageId: string): string {
  return `${platform}\0${groupId}\0${messageId}`;
}

/**
 * Bounded async inbound image/sticker downloader and SHA-256 content-addressed cache.
 *
 * Designed for both M3-1 (`b41.70`) and M3-2 (`b41.71` vision description):
 * - Enqueues inbound images/stickers asynchronously without blocking message handling
 * - Stores deduplicated verified images in `<dataDir>/media/<sha256>.<ext>` with `0o600` mode
 * - Supports `sim` local images through the same cache interface
 * - Exposes `getMessageImageWithBytes` / `readCachedBytes` / `onImageCached` for `b41.71`
 * - Enforces global cache size (`maxTotalBytes`) and retention (`retentionDays`) cleanup
 * - Scrubs URLs and `rkey` tokens from every log line and error
 */
export class InboundMediaCache {
  public readonly mediaDir: string;

  private readonly resolvedMediaDir: string;
  private readonly config: MediaConfig;
  private readonly store: Store | undefined;
  private readonly clock: SimClock;
  private readonly localBaseDir: string;
  private readonly showContent: boolean;
  private readonly onLog: ((entry: MediaCacheLogEntry) => void) | undefined;
  private readonly allowLoopbackForTests: boolean;
  private readonly allowedLoopbackPortsForTests: readonly number[] | undefined;
  private readonly dnsLookupForTests: MediaDnsLookupFn | undefined;

  private readonly pendingQueue: QueuedMediaTask[] = [];
  private readonly pendingByKey = new Map<string, QueuedMediaTask>();
  private readonly activeTasks = new Map<
    string,
    { task: QueuedMediaTask; controller: AbortController; done: Promise<void> }
  >();
  private readonly messageSegmentsCache = new Map<string, Map<number, CachedMessageImageEntry>>();
  private readonly cachedListeners = new Set<(event: MediaCachedEvent) => void>();

  private dirReadyPromise: Promise<void> | null = null;
  private cleanupTail: Promise<MediaCleanupResult> = Promise.resolve({
    deletedFiles: 0,
    freedBytes: 0,
    remainingFiles: 0,
    remainingBytes: 0,
  });
  private started = false;
  private stopped = false;
  private stopController = new AbortController();

  private totalCachedFiles = 0;
  private totalCachedBytes = 0;
  private droppedCount = 0;
  private failedCount = 0;
  private deduplicatedCount = 0;

  constructor(options: InboundMediaCacheOptions) {
    this.mediaDir = options.mediaDir;
    this.resolvedMediaDir = path.resolve(options.mediaDir);
    this.config = options.config;
    this.store = options.store;
    this.clock = options.clock ?? new SystemClock();
    this.localBaseDir = options.localBaseDir ?? process.cwd();
    this.showContent = options.showContent ?? false;
    this.onLog = options.onLog;
    this.allowLoopbackForTests = options.allowLoopbackForTests === true;
    this.allowedLoopbackPortsForTests = options.allowedLoopbackPortsForTests;
    this.dnsLookupForTests = options.dnsLookupForTests;
  }

  async start(): Promise<void> {
    if (this.stopped) {
      throw new Error('InboundMediaCache is already stopped');
    }
    if (this.started) {
      return;
    }
    this.started = true;
    if (!this.config.enabled) {
      return;
    }
    await this.ensureMediaDirReady();
    await this.cleanup(this.clock.now());
  }

  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.stopController.abort(new Error('media_cache_stopped'));

    while (this.pendingQueue.length > 0) {
      const queued = this.pendingQueue.shift()!;
      this.pendingByKey.delete(queued.key);
      queued.resolve({
        status: 'aborted',
        segmentIndex: queued.segmentIndex,
        segmentType: queued.segmentType,
      });
    }

    for (const active of this.activeTasks.values()) {
      active.controller.abort(new Error('media_cache_stopped'));
    }

    const activePromises = [...this.activeTasks.values()].map((entry) => entry.done);
    await Promise.allSettled(activePromises);
    await this.cleanupTail.catch(() => undefined);
  }

  onImageCached(listener: (event: MediaCachedEvent) => void): () => void {
    this.cachedListeners.add(listener);
    return () => {
      this.cachedListeners.delete(listener);
    };
  }

  getStats(): MediaCacheStats {
    return {
      activeDownloads: this.activeTasks.size,
      queuedDownloads: this.pendingQueue.length,
      totalCachedFiles: this.totalCachedFiles,
      totalCachedBytes: this.totalCachedBytes,
      droppedCount: this.droppedCount,
      failedCount: this.failedCount,
      deduplicatedCount: this.deduplicatedCount,
    };
  }

  /**
   * Asynchronously schedules download/caching for all image & sticker segments in `message`.
   * Returns immediately without awaiting network or disk I/O so message handling is never blocked.
   */
  enqueueMessage(message: ChatMessage): readonly MediaTaskHandle[] {
    if (
      !this.config.enabled ||
      this.stopped ||
      message.recalled === true ||
      message.isHistoryBackfill === true ||
      message.isSelf
    ) {
      return [];
    }

    const handles: MediaTaskHandle[] = [];
    message.segments.forEach((seg, index) => {
      if (seg.type !== 'image' && seg.type !== 'sticker') {
        return;
      }
      const handle = this.ingestSegment({
        platform: message.platform,
        groupId: message.groupId,
        messageId: message.messageId,
        segmentIndex: index,
        segment: seg,
        senderUserId: message.sender.userId,
        ...(message.sender.isBot !== undefined ? { senderIsBot: message.sender.isBot } : {}),
        isSelf: message.isSelf,
      });
      if (handle !== null) {
        handles.push(handle);
      }
    });
    return handles;
  }

  ingestSegment(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly messageId: string;
    readonly segmentIndex: number;
    readonly segment: ImageSegment | StickerSegment;
    readonly localBaseDir?: string;
    readonly senderUserId?: string;
    readonly senderIsBot?: boolean;
    readonly isSelf?: boolean;
  }): MediaTaskHandle | null {
    if (!this.config.enabled || this.stopped) {
      return null;
    }

    const source = this.resolveSegmentSource(
      params.platform,
      params.segment,
      params.localBaseDir ?? this.localBaseDir,
    );
    if (source === null) {
      return null;
    }

    const key = segmentTaskKey(
      params.platform,
      params.groupId,
      params.messageId,
      params.segmentIndex,
    );

    const existingActive = this.activeTasks.get(key);
    if (existingActive !== undefined) {
      return {
        segmentIndex: params.segmentIndex,
        segmentType: params.segment.type,
        promise: existingActive.task.promise,
      };
    }

    const existingQueued = this.pendingByKey.get(key);
    if (existingQueued !== undefined) {
      return {
        segmentIndex: params.segmentIndex,
        segmentType: params.segment.type,
        promise: existingQueued.promise,
      };
    }

    const msgKey = messageScopeKey(params.platform, params.groupId, params.messageId);
    const alreadyCached = this.messageSegmentsCache.get(msgKey)?.get(params.segmentIndex);
    if (alreadyCached !== undefined) {
      return {
        segmentIndex: params.segmentIndex,
        segmentType: alreadyCached.segmentType,
        promise: Promise.resolve({
          status: 'duplicate',
          segmentIndex: params.segmentIndex,
          segmentType: alreadyCached.segmentType,
          hash: alreadyCached.hash,
          mime: alreadyCached.mime,
          ext: alreadyCached.ext,
          size: alreadyCached.size,
          localPath: alreadyCached.localPath,
        }),
      };
    }

    let resolveTask!: (res: MediaIngestResult) => void;
    const promise = new Promise<MediaIngestResult>((resolve) => {
      resolveTask = resolve;
    });

    const segmentSourceKind =
      params.segment.type === 'sticker' ? params.segment.sourceKind : undefined;

    const task: QueuedMediaTask = {
      key,
      messageKey: msgKey,
      platform: params.platform,
      groupId: params.groupId,
      messageId: params.messageId,
      segmentIndex: params.segmentIndex,
      segmentType: params.segment.type,
      source,
      ...(params.senderUserId !== undefined ? { senderUserId: params.senderUserId } : {}),
      ...(params.senderIsBot !== undefined ? { senderIsBot: params.senderIsBot } : {}),
      ...(params.isSelf !== undefined ? { isSelf: params.isSelf } : {}),
      ...(segmentSourceKind !== undefined ? { segmentSourceKind } : {}),
      ...(params.segment.subType !== undefined ? { segmentSubType: params.segment.subType } : {}),
      ...(params.segment.width !== undefined ? { segmentWidth: params.segment.width } : {}),
      ...(params.segment.height !== undefined ? { segmentHeight: params.segment.height } : {}),
      resolve: resolveTask,
      promise,
    };

    if (this.activeTasks.size < this.config.maxConcurrency) {
      this.startTask(task);
    } else {
      while (this.pendingQueue.length >= this.config.maxQueueSize) {
        const dropped = this.pendingQueue.shift()!;
        this.pendingByKey.delete(dropped.key);
        this.droppedCount += 1;
        this.emitLog({
          level: 'warn',
          groupId: redactGroupIdForLog(dropped.platform, dropped.groupId, this.showContent),
          message: `下载队列已满 (上限=${this.config.maxQueueSize})，丢弃最旧图片任务 (msg=${this.formatMsgIdForLog(dropped.platform, dropped.messageId)}, seg=${dropped.segmentIndex})`,
          data: {
            reason: 'queue_overflow',
            maxQueueSize: this.config.maxQueueSize,
            segmentIndex: dropped.segmentIndex,
          },
        });
        dropped.resolve({
          status: 'dropped',
          segmentIndex: dropped.segmentIndex,
          segmentType: dropped.segmentType,
          errorMessage: '下载队列已满，已丢弃最旧任务',
        });
      }
      this.pendingQueue.push(task);
      this.pendingByKey.set(key, task);
    }

    return {
      segmentIndex: params.segmentIndex,
      segmentType: params.segment.type,
      promise,
    };
  }

  async flush(): Promise<void> {
    while (this.activeTasks.size > 0 || this.pendingQueue.length > 0) {
      const activePromises = [...this.activeTasks.values()].map((a) => a.done);
      if (activePromises.length === 0) {
        break;
      }
      await Promise.allSettled(activePromises);
    }
    await this.cleanupTail.catch(() => undefined);
  }

  async getMessageImage(
    query: MessageImageQuery,
    options: { readonly waitTimeoutMs?: number } = {},
  ): Promise<CachedImageMetadata | null> {
    if (options.waitTimeoutMs !== undefined && options.waitTimeoutMs > 0) {
      await this.waitForPendingTasks(query, options.waitTimeoutMs);
    }

    const msgKey = messageScopeKey(query.platform, query.groupId, query.messageId);
    const memMap = this.messageSegmentsCache.get(msgKey);
    if (memMap !== undefined && memMap.size > 0) {
      const candidate =
        query.segmentIndex !== undefined
          ? memMap.get(query.segmentIndex)
          : [...memMap.values()].sort((a, b) => a.segmentIndex - b.segmentIndex)[0];
      if (candidate !== undefined) {
        const verified = await this.verifyMetadataOnDisk(candidate);
        if (verified !== null) {
          return verified;
        }
        memMap.delete(candidate.segmentIndex);
      }
    }

    if (this.store?.getMessageMedia !== undefined) {
      try {
        const record = await this.store.getMessageMedia({
          platform: query.platform,
          groupId: query.groupId,
          messageId: query.messageId,
          ...(query.segmentIndex !== undefined ? { segmentIndex: query.segmentIndex } : {}),
        });
        if (record !== null && record.media !== null) {
          const ext = extFromMime(record.media.mime);
          if (ext !== null) {
            const candidate: CachedImageMetadata = {
              hash: record.media.hash,
              mime: record.media.mime as SupportedImageMime,
              ext,
              size: record.media.size,
              localPath: record.media.localPath,
              createdAt: record.media.createdAt,
            };
            const verified = await this.verifyMetadataOnDisk(candidate);
            if (verified !== null) {
              return verified;
            }
          }
        }
      } catch {
        return null;
      }
    }

    return null;
  }

  async getMessageImageWithBytes(
    query: MessageImageQuery,
    options: { readonly waitTimeoutMs?: number } = {},
  ): Promise<CachedImageData | null> {
    const meta = await this.getMessageImage(query, options);
    if (meta === null) {
      return null;
    }
    return this.readCachedBytes(meta.hash);
  }

  async getMessageImages(
    query: Omit<MessageImageQuery, 'segmentIndex'>,
    options: { readonly waitTimeoutMs?: number } = {},
  ): Promise<readonly CachedMessageImageEntry[]> {
    if (options.waitTimeoutMs !== undefined && options.waitTimeoutMs > 0) {
      await this.waitForPendingTasks(query, options.waitTimeoutMs);
    }

    const byIndex = new Map<number, CachedMessageImageEntry>();
    const msgKey = messageScopeKey(query.platform, query.groupId, query.messageId);
    const memMap = this.messageSegmentsCache.get(msgKey);
    if (memMap !== undefined) {
      for (const [idx, entry] of memMap.entries()) {
        const verified = await this.verifyMetadataOnDisk(entry);
        if (verified !== null) {
          byIndex.set(idx, entry);
        } else {
          memMap.delete(idx);
        }
      }
    }

    if (this.store?.listMessageMedia !== undefined) {
      try {
        const rows = await this.store.listMessageMedia(query);
        for (const row of rows) {
          if (byIndex.has(row.segmentIndex) || row.media === null) {
            continue;
          }
          const ext = extFromMime(row.media.mime);
          if (ext === null) {
            continue;
          }
          const meta: CachedImageMetadata = {
            hash: row.media.hash,
            mime: row.media.mime as SupportedImageMime,
            ext,
            size: row.media.size,
            localPath: row.media.localPath,
            createdAt: row.media.createdAt,
          };
          const verified = await this.verifyMetadataOnDisk(meta);
          if (verified !== null) {
            byIndex.set(row.segmentIndex, {
              ...verified,
              segmentIndex: row.segmentIndex,
              segmentType: 'image',
            });
          }
        }
      } catch {
        // Return whatever was verified in memory.
      }
    }

    return [...byIndex.values()].sort((a, b) => a.segmentIndex - b.segmentIndex);
  }

  async readCachedBytes(hash: string): Promise<CachedImageData | null> {
    if (!SHA256_HEX_PATTERN.test(hash)) {
      return null;
    }

    let candidatePath: string | null = null;
    let createdAt = this.clock.now();
    let expectedExt: SupportedImageExt | null = null;

    if (this.store !== undefined) {
      try {
        const media = await this.store.getMedia(hash);
        if (media !== null) {
          createdAt = media.createdAt;
          expectedExt = extFromMime(media.mime);
          const resolved = path.resolve(media.localPath);
          if (
            isPathInsideDir(this.resolvedMediaDir, resolved) &&
            path.dirname(resolved) === this.resolvedMediaDir
          ) {
            candidatePath = resolved;
          }
        }
      } catch {
        // Fall back to direct safe path check below.
      }
    }

    if (candidatePath === null) {
      const exts = expectedExt !== null ? [expectedExt] : SUPPORTED_CACHE_EXTENSIONS;
      for (const ext of exts) {
        const probe = path.join(this.resolvedMediaDir, `${hash}.${ext}`);
        try {
          const st = await lstat(probe);
          if (st.isFile() && !st.isSymbolicLink()) {
            candidatePath = probe;
            break;
          }
        } catch {
          // Try next extension.
        }
      }
    }

    if (candidatePath === null) {
      return null;
    }

    const baseName = path.basename(candidatePath);
    const match = CACHED_MEDIA_FILE_PATTERN.exec(baseName);
    if (match === null || match[1] !== hash) {
      return null;
    }

    const bytes = await this.readRegularFileSafe(candidatePath, this.config.maxFileBytes);
    if (bytes === null) {
      return null;
    }

    const magic = detectImageMagic(bytes);
    if (magic === null) {
      return null;
    }
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== hash) {
      return null;
    }

    return {
      hash,
      mime: magic.mime,
      ext: magic.ext,
      size: bytes.byteLength,
      localPath: candidatePath,
      createdAt,
      bytes,
    };
  }

  cleanup(nowMs: number = this.clock.now()): Promise<MediaCleanupResult> {
    this.cleanupTail = this.cleanupTail
      .catch(() => ({
        deletedFiles: 0,
        freedBytes: 0,
        remainingFiles: 0,
        remainingBytes: 0,
      }))
      .then(() => this.runCleanupSerial(nowMs));
    return this.cleanupTail;
  }

  private resolveSegmentSource(
    platform: Platform,
    segment: ImageSegment | StickerSegment,
    baseDir: string,
  ): TaskSource | null {
    const rawUrl = typeof segment.url === 'string' ? segment.url.trim() : '';
    if (rawUrl.length > 0) {
      return { kind: 'url', url: rawUrl };
    }
    if (platform === 'sim') {
      const rawLocal =
        typeof segment.localPath === 'string' && segment.localPath.trim().length > 0
          ? segment.localPath.trim()
          : typeof segment.file === 'string' && segment.file.trim().length > 0
            ? segment.file.trim()
            : '';
      if (rawLocal.length > 0) {
        return { kind: 'local', rawPath: rawLocal, baseDir };
      }
    }
    return null;
  }

  private formatMsgIdForLog(platform: Platform, messageId: string): string {
    if (platform === 'sim' || this.showContent) {
      return messageId;
    }
    return redactUserIdForLog(messageId);
  }

  private emitLog(entry: MediaCacheLogEntry): void {
    this.onLog?.(entry);
  }

  private async waitForPendingTasks(query: MessageImageQuery, timeoutMs: number): Promise<void> {
    const msgKey = messageScopeKey(query.platform, query.groupId, query.messageId);
    const matchingPromises: Promise<MediaIngestResult>[] = [];

    for (const active of this.activeTasks.values()) {
      if (
        active.task.messageKey === msgKey &&
        (query.segmentIndex === undefined || active.task.segmentIndex === query.segmentIndex)
      ) {
        matchingPromises.push(active.task.promise);
      }
    }
    for (const queued of this.pendingQueue) {
      if (
        queued.messageKey === msgKey &&
        (query.segmentIndex === undefined || queued.segmentIndex === query.segmentIndex)
      ) {
        matchingPromises.push(queued.promise);
      }
    }

    if (matchingPromises.length === 0) {
      return;
    }

    const timerCtrl = new AbortController();
    const waitAll = Promise.allSettled(matchingPromises).then(() => undefined);
    const waitTimeout = this.clock
      .sleep(Math.max(1, timeoutMs), timerCtrl.signal)
      .catch(() => undefined);
    await Promise.race([waitAll, waitTimeout]);
    timerCtrl.abort();
  }

  private startTask(task: QueuedMediaTask): void {
    const controller = new AbortController();
    const combinedSignal = AbortSignal.any([this.stopController.signal, controller.signal]);
    const done = this.executeTask(task, combinedSignal).finally(() => {
      this.activeTasks.delete(task.key);
      this.drainQueue();
    });
    this.activeTasks.set(task.key, { task, controller, done });
  }

  private drainQueue(): void {
    while (!this.stopped && this.activeTasks.size < this.config.maxConcurrency) {
      const next = this.pendingQueue.shift();
      if (next === undefined) {
        break;
      }
      this.pendingByKey.delete(next.key);
      this.startTask(next);
    }
  }

  private async executeTask(task: QueuedMediaTask, signal: AbortSignal): Promise<void> {
    const loggedGroupId = redactGroupIdForLog(task.platform, task.groupId, this.showContent);
    const loggedMsgId = this.formatMsgIdForLog(task.platform, task.messageId);

    if (this.stopped || signal.aborted) {
      task.resolve({
        status: 'aborted',
        segmentIndex: task.segmentIndex,
        segmentType: task.segmentType,
      });
      return;
    }

    try {
      const acquired =
        task.source.kind === 'url'
          ? await downloadMediaImage({
              url: task.source.url,
              allowedHosts: this.config.allowedHosts,
              maxFileBytes: this.config.maxFileBytes,
              timeoutMs: this.config.downloadTimeoutMs,
              maxRedirects: this.config.maxRedirects,
              clock: this.clock,
              signal,
              allowLoopbackForTests: this.allowLoopbackForTests,
              ...(this.allowedLoopbackPortsForTests !== undefined
                ? { allowedLoopbackPortsForTests: this.allowedLoopbackPortsForTests }
                : {}),
              ...(this.dnsLookupForTests !== undefined
                ? { dnsLookup: this.dnsLookupForTests }
                : {}),
            })
          : await this.readLocalSimImage(task.source.rawPath, task.source.baseDir, signal);

      if (this.stopped || signal.aborted) {
        task.resolve({
          status: 'aborted',
          segmentIndex: task.segmentIndex,
          segmentType: task.segmentType,
        });
        return;
      }

      const persisted = await this.persistVerifiedImage({
        task,
        bytes: acquired.bytes,
        mime: acquired.mime,
        ext: acquired.ext,
        sha256: acquired.sha256,
      });

      this.emitLog({
        level: 'debug',
        groupId: loggedGroupId,
        message: `图片已缓存 (msg=${loggedMsgId}, seg=${task.segmentIndex}, sha256=${acquired.sha256.slice(0, 12)}, size=${acquired.size}, dedup=${persisted.deduplicated})`,
        data: {
          segmentIndex: task.segmentIndex,
          segmentType: task.segmentType,
          sha256Prefix: acquired.sha256.slice(0, 12),
          mime: acquired.mime,
          size: acquired.size,
          deduplicated: persisted.deduplicated,
        },
      });

      task.resolve({
        status: persisted.deduplicated ? 'duplicate' : 'cached',
        segmentIndex: task.segmentIndex,
        segmentType: task.segmentType,
        hash: acquired.sha256,
        mime: acquired.mime,
        ext: acquired.ext,
        size: acquired.size,
        localPath: persisted.localPath,
      });
    } catch (error: unknown) {
      if (this.stopped || signal.aborted || isAbortError(error)) {
        task.resolve({
          status: 'aborted',
          segmentIndex: task.segmentIndex,
          segmentType: task.segmentType,
        });
        return;
      }
      if (error instanceof MediaDownloadError && error.code === 'aborted') {
        task.resolve({
          status: 'aborted',
          segmentIndex: task.segmentIndex,
          segmentType: task.segmentType,
        });
        return;
      }

      this.failedCount += 1;
      const knownUrls = task.source.kind === 'url' ? [task.source.url] : [];
      const errorCode: MediaDownloadErrorCode =
        error instanceof MediaDownloadError ? error.code : 'network_error';
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = scrubMediaUrls(rawMsg, knownUrls);

      this.emitLog({
        level: 'warn',
        groupId: loggedGroupId,
        message: `入站图片缓存失败 (msg=${loggedMsgId}, seg=${task.segmentIndex}, code=${errorCode}): ${safeMsg}`,
        data: {
          segmentIndex: task.segmentIndex,
          segmentType: task.segmentType,
          errorCode,
        },
      });

      task.resolve({
        status: 'failed',
        segmentIndex: task.segmentIndex,
        segmentType: task.segmentType,
        errorCode,
        errorMessage: safeMsg,
      });
    }
  }

  private async readLocalSimImage(
    rawPath: string,
    baseDir: string,
    signal: AbortSignal,
  ): Promise<{
    readonly bytes: Buffer;
    readonly mime: SupportedImageMime;
    readonly ext: SupportedImageExt;
    readonly sha256: string;
    readonly size: number;
  }> {
    if (signal.aborted) {
      throw new MediaDownloadError('aborted', '本地图片读取已取消');
    }
    for (let i = 0; i < rawPath.length; i += 1) {
      const code = rawPath.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        throw new MediaDownloadError('invalid_image', '本地图片路径包含非法控制字符');
      }
    }

    const resolvedPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(baseDir, rawPath);
    let st;
    try {
      st = await lstat(resolvedPath);
    } catch {
      throw new MediaDownloadError('invalid_image', '本地图片文件不存在或无法访问');
    }
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new MediaDownloadError('invalid_image', '本地图片路径不是常规文件');
    }
    if (st.size === 0) {
      throw new MediaDownloadError('invalid_image', '本地图片为空文件');
    }
    if (st.size > this.config.maxFileBytes) {
      throw new MediaDownloadError(
        'size_limit_exceeded',
        `本地图片大小超过上限 (${this.config.maxFileBytes} 字节)`,
      );
    }

    const bytes = await this.readRegularFileSafe(resolvedPath, this.config.maxFileBytes);
    if (bytes === null || bytes.byteLength === 0) {
      throw new MediaDownloadError('invalid_image', '读取本地图片失败');
    }
    const magic = detectImageMagic(bytes);
    if (magic === null) {
      throw new MediaDownloadError('invalid_image', '本地文件头校验失败：不是支持的图片格式');
    }
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      bytes,
      mime: magic.mime,
      ext: magic.ext,
      sha256,
      size: bytes.byteLength,
    };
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

    let fh: FileHandle;
    try {
      fh = await open(filePath, openFlags);
    } catch {
      return null;
    }

    try {
      const fdStat = await fh.stat();
      if (!fdStat.isFile()) {
        return null;
      }
      if (fdStat.size === 0 || fdStat.size > maxBytes) {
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

  private async verifyMetadataOnDisk(
    meta: CachedImageMetadata,
  ): Promise<CachedImageMetadata | null> {
    if (!SHA256_HEX_PATTERN.test(meta.hash)) {
      return null;
    }
    const resolved = path.resolve(meta.localPath);
    if (
      !isPathInsideDir(this.resolvedMediaDir, resolved) ||
      path.dirname(resolved) !== this.resolvedMediaDir
    ) {
      return null;
    }
    const match = CACHED_MEDIA_FILE_PATTERN.exec(path.basename(resolved));
    if (match === null || match[1] !== meta.hash) {
      return null;
    }
    try {
      const st = await lstat(resolved);
      if (
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.size === 0 ||
        st.size > this.config.maxFileBytes
      ) {
        return null;
      }
      return meta;
    } catch {
      return null;
    }
  }

  private async ensureMediaDirReady(): Promise<void> {
    if (this.dirReadyPromise === null) {
      this.dirReadyPromise = (async () => {
        await mkdir(this.resolvedMediaDir, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') {
          await chmod(this.resolvedMediaDir, 0o700);
        }
      })().catch((err) => {
        this.dirReadyPromise = null;
        throw err;
      });
    }
    await this.dirReadyPromise;
  }

  private async persistVerifiedImage(params: {
    readonly task: QueuedMediaTask;
    readonly bytes: Buffer;
    readonly mime: SupportedImageMime;
    readonly ext: SupportedImageExt;
    readonly sha256: string;
  }): Promise<{ readonly localPath: string; readonly deduplicated: boolean }> {
    if (!SHA256_HEX_PATTERN.test(params.sha256)) {
      throw new Error('Invalid SHA-256 hash');
    }
    await this.ensureMediaDirReady();

    const safeFileName = `${params.sha256}.${params.ext}`;
    const finalPath = path.join(this.resolvedMediaDir, safeFileName);
    if (path.dirname(finalPath) !== this.resolvedMediaDir) {
      throw new Error('Unsafe cache file path');
    }

    const nowMs = this.clock.now();
    const nowDate = new Date(nowMs);
    let deduplicated = false;

    try {
      const existingStat = await lstat(finalPath);
      if (
        existingStat.isFile() &&
        !existingStat.isSymbolicLink() &&
        existingStat.size === params.bytes.byteLength
      ) {
        const existingBytes = await this.readRegularFileSafe(finalPath, this.config.maxFileBytes);
        if (existingBytes !== null && existingBytes.byteLength === params.bytes.byteLength) {
          const existingHash = createHash('sha256').update(existingBytes).digest('hex');
          if (existingHash === params.sha256) {
            deduplicated = true;
          }
        }
      }
    } catch {
      // Does not exist yet; proceed to atomic write.
    }

    if (!deduplicated) {
      const tmpPath = path.join(this.resolvedMediaDir, `.tmp-${process.pid}-${randomUUID()}`);
      let written = false;
      try {
        const fh = await open(tmpPath, 'wx', 0o600);
        try {
          await fh.writeFile(params.bytes);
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
    } else {
      this.deduplicatedCount += 1;
    }

    let createdAt = nowMs;
    if (this.store !== undefined && !this.stopped) {
      try {
        const mediaRecord = await this.store.upsertMedia({
          hash: params.sha256,
          mime: params.mime,
          size: params.bytes.byteLength,
          localPath: finalPath,
          createdAt: nowMs,
        });
        createdAt = mediaRecord.createdAt;
        if (!this.stopped) {
          await this.store.linkMessageMedia?.({
            platform: params.task.platform,
            groupId: params.task.groupId,
            messageId: params.task.messageId,
            segmentIndex: params.task.segmentIndex,
            hash: params.sha256,
            createdAt: nowMs,
          });
        }
      } catch {
        // Ignore store error if runtime is shutting down.
      }
    }

    let segMap = this.messageSegmentsCache.get(params.task.messageKey);
    if (segMap !== undefined) {
      // Refresh LRU insertion order
      this.messageSegmentsCache.delete(params.task.messageKey);
    } else {
      segMap = new Map();
      if (this.messageSegmentsCache.size >= MAX_IN_MEMORY_MESSAGE_CACHE) {
        const oldestKey = this.messageSegmentsCache.keys().next().value;
        if (oldestKey !== undefined) {
          this.messageSegmentsCache.delete(oldestKey);
        }
      }
    }
    this.messageSegmentsCache.set(params.task.messageKey, segMap);
    segMap.set(params.task.segmentIndex, {
      segmentIndex: params.task.segmentIndex,
      segmentType: params.task.segmentType,
      hash: params.sha256,
      mime: params.mime,
      ext: params.ext,
      size: params.bytes.byteLength,
      localPath: finalPath,
      createdAt,
    });

    if (!deduplicated && !this.stopped) {
      await this.cleanup(nowMs);
    }

    const event: MediaCachedEvent = {
      platform: params.task.platform,
      groupId: params.task.groupId,
      messageId: params.task.messageId,
      segmentIndex: params.task.segmentIndex,
      segmentType: params.task.segmentType,
      hash: params.sha256,
      mime: params.mime,
      ext: params.ext,
      size: params.bytes.byteLength,
      localPath: finalPath,
      deduplicated,
      createdAt,
      ...(params.task.senderUserId !== undefined ? { senderUserId: params.task.senderUserId } : {}),
      ...(params.task.senderIsBot !== undefined ? { senderIsBot: params.task.senderIsBot } : {}),
      ...(params.task.isSelf !== undefined ? { isSelf: params.task.isSelf } : {}),
      ...(params.task.segmentSourceKind !== undefined
        ? { segmentSourceKind: params.task.segmentSourceKind }
        : {}),
      ...(params.task.segmentSubType !== undefined
        ? { segmentSubType: params.task.segmentSubType }
        : {}),
      ...(params.task.segmentWidth !== undefined ? { segmentWidth: params.task.segmentWidth } : {}),
      ...(params.task.segmentHeight !== undefined
        ? { segmentHeight: params.task.segmentHeight }
        : {}),
    };
    for (const listener of [...this.cachedListeners]) {
      try {
        listener(event);
      } catch {
        // Isolate observer errors from cache workers.
      }
    }

    return { localPath: finalPath, deduplicated };
  }

  private async runCleanupSerial(nowMs: number): Promise<MediaCleanupResult> {
    let entries;
    try {
      entries = await readdir(this.resolvedMediaDir, { withFileTypes: true });
    } catch (error: unknown) {
      if (getErrnoCode(error) === 'ENOENT') {
        this.totalCachedFiles = 0;
        this.totalCachedBytes = 0;
        return { deletedFiles: 0, freedBytes: 0, remainingFiles: 0, remainingBytes: 0 };
      }
      throw error;
    }

    const cachedFiles: Array<{
      readonly path: string;
      readonly hash: string;
      readonly size: number;
      readonly mtimeMs: number;
    }> = [];

    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(this.resolvedMediaDir, entry.name);
      if (entry.name.startsWith('.tmp-')) {
        try {
          const st = await stat(fullPath);
          if (nowMs - st.mtimeMs >= ORPHAN_TMP_GRACE_MS) {
            await unlink(fullPath).catch(() => undefined);
          }
        } catch {
          // Ignore race.
        }
        continue;
      }

      const match = CACHED_MEDIA_FILE_PATTERN.exec(entry.name);
      if (match === null || match[1] === undefined) {
        continue;
      }

      try {
        const st = await lstat(fullPath);
        if (!st.isFile() || st.isSymbolicLink()) {
          continue;
        }
        cachedFiles.push({
          path: fullPath,
          hash: match[1],
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // Ignore vanished file.
      }
    }

    const retentionMs = this.config.retentionDays * DAY_MS;
    const survivors: typeof cachedFiles = [];
    const deletedHashes = new Set<string>();
    let deletedFiles = 0;
    let freedBytes = 0;

    for (const file of cachedFiles) {
      if (nowMs - file.mtimeMs > retentionMs) {
        try {
          await unlink(file.path);
          deletedFiles += 1;
          freedBytes += file.size;
          deletedHashes.add(file.hash);
        } catch (err: unknown) {
          if (getErrnoCode(err) !== 'ENOENT') {
            survivors.push(file);
          }
        }
      } else {
        survivors.push(file);
      }
    }

    // Sort oldest mtime first for global maxTotalBytes eviction
    survivors.sort((a, b) => a.mtimeMs - b.mtimeMs || a.hash.localeCompare(b.hash));
    let remainingBytes = survivors.reduce((acc, f) => acc + f.size, 0);

    let keepStartIdx = 0;
    while (keepStartIdx < survivors.length && remainingBytes > this.config.maxTotalBytes) {
      const victim = survivors[keepStartIdx]!;
      keepStartIdx += 1;
      try {
        await unlink(victim.path);
        deletedFiles += 1;
        freedBytes += victim.size;
        remainingBytes -= victim.size;
        deletedHashes.add(victim.hash);
      } catch (err: unknown) {
        if (getErrnoCode(err) === 'ENOENT') {
          remainingBytes -= victim.size;
        }
      }
    }

    const remaining = survivors.slice(keepStartIdx);
    this.totalCachedFiles = remaining.length;
    this.totalCachedBytes = Math.max(0, remainingBytes);

    if (deletedHashes.size > 0) {
      for (const segMap of this.messageSegmentsCache.values()) {
        for (const [segIdx, item] of segMap.entries()) {
          if (deletedHashes.has(item.hash)) {
            segMap.delete(segIdx);
          }
        }
      }
      if (this.store?.deleteMedia !== undefined && !this.stopped) {
        for (const hash of deletedHashes) {
          if (this.stopped) {
            break;
          }
          await this.store.deleteMedia(hash).catch(() => undefined);
        }
      }
    }

    if (deletedFiles > 0) {
      this.emitLog({
        level: 'info',
        message: `自动清理媒体缓存：删除 ${deletedFiles} 个文件，释放 ${freedBytes} 字节，剩余 ${remaining.length} 个文件 (${this.totalCachedBytes} 字节)`,
        data: {
          deletedFiles,
          freedBytes,
          remainingFiles: remaining.length,
          remainingBytes: this.totalCachedBytes,
        },
      });
    }

    return {
      deletedFiles,
      freedBytes,
      remainingFiles: remaining.length,
      remainingBytes: this.totalCachedBytes,
    };
  }
}
