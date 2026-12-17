import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { SimClock } from '../sim/clock.js';
import {
  RejectedError,
  UnknownOutcomeError,
  type GroupSendabilityStatus,
  type PassiveReplyToken,
  type SendMessageResult,
} from '../../core/adapter.js';
import {
  isReliableDisplayName,
  type ImageSegment,
  type OutgoingMessage,
} from '../../core/events.js';
import {
  containsAtAllAttempt,
  isValidAtUserId,
  normalizePolicyDetectionCopy,
  sanitizeQqbotPlainText,
  validateQqbotInteractionText,
} from '../../core/responder.js';
import { redactGroupIdForLog, scrubSecrets } from '../../config/redact.js';
import type { QqbotSendMode } from '../../config/schema.js';
import {
  DEFAULT_QQBOT_BINARY_UPLOAD_MAX_BYTES,
  DEFAULT_QQBOT_DAY_RESET_OFFSET_MINUTES,
  DEFAULT_QQBOT_DOWNGRADE_TTL_MS,
  DEFAULT_QQBOT_FILE_CACHE_IDLE_TTL_MS,
  DEFAULT_QQBOT_FILE_CACHE_MAX_ENTRIES,
  DEFAULT_QQBOT_FILE_INFO_TTL_SAFETY_MARGIN_SECONDS,
  DEFAULT_QQBOT_FILE_UPLOAD_MAX_REQUEST_BYTES,
  DEFAULT_QQBOT_IDEMPOTENCY_BINDINGS_MAX,
  DEFAULT_QQBOT_PASSIVE_QPS_LIMIT,
  DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE,
  DEFAULT_QQBOT_PROACTIVE_BINDING_TTL_MS,
  DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY,
  DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE,
  QQBOT_ERR_CAPABILITY_UNSUPPORTED_CODES,
  QQBOT_ERR_DEDUP,
  QQBOT_ERR_FATAL_AUTH_CODES,
  QQBOT_ERR_INVALID_MESSAGE_CODES,
  QQBOT_ERR_INVALID_PASSIVE_TOKEN_CODES,
  QQBOT_ERR_MEDIA_INFO_INVALID_CODES,
  QQBOT_ERR_MUTED_CODES,
  QQBOT_ERR_OFFLINE_GATEWAY_CODES,
  QQBOT_ERR_PENDING_AUDIT_CODES,
  QQBOT_ERR_PROACTIVE_UNSUPPORTED,
  QQBOT_ERR_RATE_LIMIT_CODES,
  QQBOT_ERR_REFRESHABLE_AUTH_CODES,
  QQBOT_ERR_REMOVED_CODES,
  QQBOT_ERR_RETRYABLE_SERVER_CODES,
  QQBOT_ERR_RETRYABLE_UPLOAD_CODES,
  QQBOT_ERR_RISK_CONTROL_CODES,
  QQBOT_MEDIA_FILE_TYPE_IMAGE,
  QQBOT_MSG_TYPE_MARKDOWN,
  QQBOT_MSG_TYPE_MEDIA,
  QQBOT_MSG_TYPE_TEXT,
  buildQqbotGroupFilesPath,
  buildQqbotGroupMessagesPath,
  isValidQqbotGroupOpenId,
  isValidQqbotMemberOpenId,
} from './constants.js';
import {
  QqbotHttpError,
  QqbotTransportError,
  isLoopbackHostname,
  sanitizeQqbotResponseData,
  type QqbotHttpClient,
} from './http-client.js';
import { parseQqbotTimestampMs } from './inbound.js';
import type { QqbotMsgIdxMap } from './msg-idx-map.js';
import type { PassiveTokenKind, QqbotPassiveTokenPool } from './passive-token-pool.js';
import type { QqbotTokenManager } from './token-manager.js';

const RATE_WINDOW_MS = 60_000;
const QPS_WINDOW_MS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

class QqbotMediaCacheStaleError extends Error {
  constructor() {
    super('cached file_info rejected by platform');
    this.name = 'QqbotMediaCacheStaleError';
  }
}

type OutboundSubMessage =
  | { readonly kind: 'text'; readonly content: string; readonly replyTo?: string }
  | { readonly kind: 'markdown'; readonly markdownContent: string; readonly replyTo?: string }
  | { readonly kind: 'image'; readonly imageSeg: ImageSegment; readonly replyTo?: string };

interface IdempotencyBindingEntry {
  readonly key: string;
  readonly baseKey: string;
  readonly subCount: number;
  readonly groupId: string;
  readonly isPassive: boolean;
  readonly tokenKind?: PassiveTokenKind;
  readonly msgId?: string;
  readonly msgSeq?: number;
  readonly expiresAt: number;
  deliveryAttemptCount: number;
  invalidated: boolean;
  confirmedResult?: SendMessageResult;
}

interface CachedFileInfoEntry {
  readonly cacheKey: string;
  readonly fileInfo: string;
  readonly ttlSeconds: number;
  readonly fetchedAt: number;
  lastAccessedAt: number;
}

interface DailyCounter {
  dayKey: string;
  count: number;
}

export interface QqbotOutboundClientOptions {
  readonly httpClient: QqbotHttpClient;
  readonly tokenManager: QqbotTokenManager;
  readonly passiveTokenPool: QqbotPassiveTokenPool;
  readonly msgIdxMap: QqbotMsgIdxMap;
  readonly clock: SimClock;
  readonly sendMode: QqbotSendMode;
  readonly allowedGroups: ReadonlySet<string>;
  readonly allowAllGroups?: boolean;
  /**
   * Configured root directories permitted for `localPath` media reads.
   * Defaults to empty (`[]`), rejecting ALL local file reads by default.
   */
  readonly allowedMediaRoots?: readonly string[];
  /**
   * Optional allowlist of remote image hostnames permitted when uploading images via `url`.
   */
  readonly allowedRemoteImageDomains?: readonly string[];
  readonly maxMessagesPerSecond?: number;
  readonly maxIdempotencyBindings?: number;
  readonly downgradeTtlMs?: number;
  readonly proactiveAccountPerMinute?: number;
  readonly proactiveGroupPerMinute?: number;
  readonly proactivePerGroupDaily?: number | null;
  readonly dayResetOffsetMinutes?: number;
  readonly autoDowngradeToPassiveOnDenied?: boolean;
  readonly showContent?: boolean;
  readonly isStopping: () => boolean;
  readonly getSelfUserId?: () => string;
  readonly verifyGroupMemberOpenId?: (
    groupId: string,
    userId: string,
  ) => { readonly displayName?: string } | null;
  readonly getKnownSpeakerIds?: (groupId: string) => ReadonlySet<string>;
  readonly isKnownOtherBot?: (groupId: string, userId: string) => boolean;
  readonly getPassiveTokenSender?: (groupId: string, token: string) => string | undefined;
  readonly getGroupSendability: (groupId: string) => GroupSendabilityStatus;
  readonly onSendabilityChanged: (
    groupId: string,
    status: GroupSendabilityStatus,
    reason: string,
    timestamp: number,
  ) => void;
  readonly onGatewayOfflineError: () => void;
  readonly info: (line: string) => void;
  readonly errorOut: (line: string) => void;
  /** @internal Test-only hook invoked immediately before opening a validated local image file descriptor. */
  readonly beforeLocalFileOpenForTests?: (resolvedTarget: string) => Promise<void> | void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractTraceId(body: unknown): string | undefined {
  if (!isPlainObject(body)) {
    return undefined;
  }
  const raw = body['trace_id'] ?? body['traceId'];
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return String(raw);
  }
  return undefined;
}

function extractResponseErrorInfo(body: unknown): {
  readonly errCode?: number;
  readonly message?: string;
} {
  if (!isPlainObject(body)) {
    return {};
  }
  const rawErrCode = body['err_code'] ?? body['code'];
  const errCode =
    typeof rawErrCode === 'number' && Number.isFinite(rawErrCode) && rawErrCode !== 0
      ? rawErrCode
      : undefined;
  const message = asNonEmptyString(body['message']) ?? asNonEmptyString(body['msg']);
  return {
    ...(errCode !== undefined ? { errCode } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function computeDayKeyAndNextResetMs(
  nowMs: number,
  offsetMinutes: number,
): {
  readonly dayKey: string;
  readonly msUntilReset: number;
} {
  const offsetMs = offsetMinutes * 60_000;
  const shiftedMs = nowMs + offsetMs;
  const dayIndex = Math.floor(shiftedMs / DAY_MS);
  const nextResetShiftedMs = (dayIndex + 1) * DAY_MS;
  const msUntilReset = Math.max(1, nextResetShiftedMs - shiftedMs);
  const d = new Date(dayIndex * DAY_MS);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return {
    dayKey: `${yyyy}-${mm}-${dd}`,
    msUntilReset,
  };
}

function pruneSlidingWindow(timestamps: number[], nowMs: number): void {
  const cutoff = nowMs - RATE_WINDOW_MS;
  let removeCount = 0;
  while (removeCount < timestamps.length && (timestamps[removeCount] ?? 0) <= cutoff) {
    removeCount += 1;
  }
  if (removeCount > 0) {
    timestamps.splice(0, removeCount);
  }
}

function isPrivateOrReservedIpLiteral(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (isLoopbackHostname(host)) {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match !== null) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
    return true; // Reject all raw IPv4 literals for remote image fetch
  }
  if (host.includes(':')) {
    return true; // Reject all raw IPv6 literals
  }
  return false;
}

function validateRemoteImageUrl(
  rawUrl: string,
  allowedRemoteImageDomains?: readonly string[],
): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '图片 URL 格式无效',
    });
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '图片 URL 不得包含内嵌凭据',
    });
  }
  if (parsed.protocol !== 'https:') {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: `图片 URL 仅支持 HTTPS 协议 (${parsed.protocol})`,
    });
  }
  const host = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (host.length === 0 || host.endsWith('.')) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '图片 URL 域名无效',
    });
  }
  if (host.split('.').some((label) => label.startsWith('xn--'))) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '拒绝含 IDN Punycode (xn--) 的图片 URL 域名',
    });
  }
  if (isPrivateOrReservedIpLiteral(host)) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '拒绝使用回环或内网 IP 作为图片 URL',
    });
  }
  if (allowedRemoteImageDomains !== undefined && allowedRemoteImageDomains.length > 0) {
    const matched = allowedRemoteImageDomains.some((rawDomain) => {
      const domain = rawDomain.trim().toLowerCase().replace(/^\.+/, '');
      return domain.length > 0 && (host === domain || host.endsWith(`.${domain}`));
    });
    if (!matched) {
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message: `图片 URL 域名 (${host}) 不在 allowedRemoteImageDomains 白名单内`,
      });
    }
  }
  return parsed.toString();
}

export function detectImageMimeFromMagicBytes(bytes: Buffer): string | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.byteLength >= 6) {
    const sig6 = bytes.subarray(0, 6).toString('ascii');
    if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
      return 'image/gif';
    }
  }
  if (
    bytes.byteLength >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

function isPathInsideRoot(realRoot: string, realTarget: string): boolean {
  const normalizedRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const normalizedTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(normalizedRoot, normalizedTarget);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function readValidatedLocalImageFile(
  rawLocalPath: string,
  allowedMediaRoots: readonly string[],
  beforeOpenForTests?: (resolvedTarget: string) => Promise<void> | void,
): Promise<{ readonly bytes: Buffer; readonly fileName: string }> {
  if (allowedMediaRoots.length === 0) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '未配置允许读取的本地媒体根目录 (allowedMediaRoots 为空)，默认拒绝读取本地文件',
    });
  }

  for (let i = 0; i < rawLocalPath.length; i += 1) {
    const code = rawLocalPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '本地文件路径包含非法控制字符',
      });
    }
  }

  if (rawLocalPath.startsWith('\\\\') || rawLocalPath.startsWith('//')) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '拒绝 UNC 网络路径',
    });
  }

  if (
    process.platform !== 'win32' &&
    (/^[A-Za-z]:/.test(rawLocalPath) || rawLocalPath.includes('\\'))
  ) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '拒绝 Windows 盘符或反斜杠路径',
    });
  }

  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawLocalPath)) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '本地文件路径不允许包含 .. 目录穿越段',
    });
  }

  const resolvedRoots: string[] = [];
  for (const root of allowedMediaRoots) {
    const cleanRoot = root.trim();
    if (cleanRoot.length === 0) {
      continue;
    }
    try {
      resolvedRoots.push(await realpath(path.resolve(cleanRoot)));
    } catch {
      // Ignore missing root directories
    }
  }
  if (resolvedRoots.length === 0) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '配置的 allowedMediaRoots 目录均不可用，拒绝读取本地文件',
    });
  }

  const candidatePath = path.resolve(rawLocalPath);
  let parentReal: string;
  try {
    parentReal = await realpath(path.dirname(candidatePath));
  } catch (error: unknown) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: `无法解析待发送本地图片父目录: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  const baseName = path.basename(candidatePath);
  const targetInParent = path.join(parentReal, baseName);
  const withinAllowedRoot = resolvedRoots.some((realRoot) =>
    isPathInsideRoot(realRoot, targetInParent),
  );
  if (!withinAllowedRoot) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '本地图片路径越界或存在符号链接逃逸，不在 allowedMediaRoots 之内',
    });
  }

  // On Windows (where O_NOFOLLOW is not enforced by kernel open()), degrade to lstat + realpath
  // + fstat (dev/ino & nlink) verification on the opened handle.
  let preLstat;
  try {
    preLstat = await lstat(targetInParent);
  } catch (error: unknown) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: `无法读取待发送本地图片信息: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
  if (preLstat.isSymbolicLink()) {
    throw new RejectedError({
      reason: 'unauthorized',
      retryable: false,
      message: '拒绝符号链接本地图片路径，禁止跟随链接读取',
    });
  }

  if (beforeOpenForTests !== undefined) {
    await beforeOpenForTests(targetInParent);
  }

  const openFlags =
    process.platform === 'win32'
      ? constants.O_RDONLY
      : constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

  let fh: FileHandle;
  try {
    fh = await open(targetInParent, openFlags);
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === 'ELOOP') {
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message: '拒绝符号链接本地图片（原子打开检测到符号链接）',
        cause: error,
      });
    }
    if (code === 'EISDIR') {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '待发送本地路径不是常规文件',
        cause: error,
      });
    }
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: `无法打开待发送本地图片文件: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  let bytes: Buffer;
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '待发送本地路径不是常规文件',
      });
    }
    if (
      process.platform === 'win32' &&
      preLstat.ino !== 0 &&
      (fdStat.dev !== preLstat.dev || fdStat.ino !== preLstat.ino)
    ) {
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message: '待发送本地图片在检查后发生替换',
      });
    }
    if (fdStat.nlink > 1) {
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message: `拒绝读取硬链接本地图片 (nlink=${fdStat.nlink})`,
      });
    }
    if (fdStat.size === 0) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '待发送本地图片为空文件',
      });
    }
    if (fdStat.size > DEFAULT_QQBOT_BINARY_UPLOAD_MAX_BYTES) {
      throw new RejectedError({
        reason: 'capability_unsupported',
        retryable: false,
        message: `本地图片超过直传 5MB 上限 (${fdStat.size} 字节)，大于 5MB 的分片上传接口字段待实测`,
      });
    }

    const maxBytes = DEFAULT_QQBOT_BINARY_UPLOAD_MAX_BYTES;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));

    while (true) {
      const remainingAllowance = maxBytes + 1 - totalRead;
      const toRead = Math.min(chunkBuf.byteLength, remainingAllowance);
      const { bytesRead } = await fh.read(chunkBuf, 0, toRead, totalRead);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new RejectedError({
          reason: 'capability_unsupported',
          retryable: false,
          message: `本地图片超过直传 5MB 上限 (>${maxBytes} 字节)，大于 5MB 的分片上传接口字段待实测`,
        });
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    bytes = Buffer.concat(chunks, totalRead);
  } finally {
    await fh.close().catch(() => undefined);
  }

  if (bytes.byteLength === 0) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '待发送本地图片为空文件',
    });
  }

  if (detectImageMimeFromMagicBytes(bytes) === null) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '本地文件魔数校验失败：仅允许 PNG/JPEG/GIF/WebP/BMP 图片',
    });
  }

  return {
    bytes,
    fileName: baseName || 'image.png',
  };
}

const OUTBOUND_CQ_TAG_PATTERN = /\[CQ:[a-zA-Z0-9_-]+(?:,[^\]]*)?\]/i;

interface OutboundBuildContext {
  readonly groupId?: string;
  readonly nowMs?: number;
  readonly selfUserId?: string;
  readonly msgIdxMap?: QqbotMsgIdxMap;
  readonly verifyGroupMemberOpenId?: (
    groupId: string,
    userId: string,
  ) => { readonly displayName?: string } | null;
  readonly knownSpeakerIds?: ReadonlySet<string>;
  readonly isKnownOtherBot?: (groupId: string, userId: string) => boolean;
  readonly getPassiveTokenSender?: (groupId: string, token: string) => string | undefined;
  readonly strictVerification?: boolean;
}

function assertNoForbiddenQqControlInRawText(raw: string): void {
  if (raw.length === 0) {
    return;
  }
  if (containsAtAllAttempt(raw)) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '禁止在群消息中 @全体成员',
    });
  }
  const { normalized, collapsed } = normalizePolicyDetectionCopy(raw);
  if (OUTBOUND_CQ_TAG_PATTERN.test(normalized) || OUTBOUND_CQ_TAG_PATTERN.test(collapsed)) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '禁止在群消息中发送 CQ 控制标签',
    });
  }
}

function validateAndExtractAtTargetId(rawUserId: string): string {
  let hasInvalidChar = /[<>\s@]/.test(rawUserId);
  if (!hasInvalidChar) {
    for (let i = 0; i < rawUserId.length; i += 1) {
      const code = rawUserId.charCodeAt(i);
      if (code <= 0x1f || code === 0x7f) {
        hasInvalidChar = true;
        break;
      }
    }
  }
  if (hasInvalidChar) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: 'AT 目标 userId 包含非法字符（拒绝 <、>、@、空白或控制字符）',
    });
  }
  const uid = rawUserId.trim();
  if (uid.length === 0) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: 'AT 目标 userId 不能为空',
    });
  }
  if (!isValidAtUserId(uid)) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '禁止在群消息中 @全体成员或使用非合法 member_openid 格式的 AT 目标',
    });
  }
  return uid;
}

function buildOutboundSubMessages(
  message: OutgoingMessage,
  context: OutboundBuildContext = {},
): OutboundSubMessage[] {
  let explicitReplyTo = asNonEmptyString(message.replyTo);
  const passiveToken = asNonEmptyString(message.passiveToken);
  const selfUserId = context.selfUserId?.trim() ?? '';
  const knownRawIds = new Set<string>();
  if (selfUserId.length > 0) {
    knownRawIds.add(selfUserId);
  }
  if (context.groupId !== undefined && context.groupId.trim().length > 0) {
    knownRawIds.add(context.groupId.trim());
  }
  if (passiveToken !== undefined) {
    knownRawIds.add(passiveToken);
  }
  if (explicitReplyTo !== undefined) {
    knownRawIds.add(explicitReplyTo);
  }
  if (context.knownSpeakerIds !== undefined) {
    for (const id of context.knownSpeakerIds) {
      const clean = id.trim();
      if (clean.length > 0) {
        knownRawIds.add(clean);
      }
    }
  }

  // First pass: validate all segments, collect replyTo / atSegments, and block cross-segment @all / CQ smuggling
  const atUserIds: string[] = [];
  let rawWithAtBuffer = '';
  let rawWithoutAtBuffer = '';
  let hasImageSegment = false;

  const flushRawPrecheck = (): void => {
    assertNoForbiddenQqControlInRawText(rawWithAtBuffer);
    assertNoForbiddenQqControlInRawText(rawWithoutAtBuffer);
    rawWithAtBuffer = '';
    rawWithoutAtBuffer = '';
  };

  for (const seg of message.segments) {
    switch (seg.type) {
      case 'text': {
        assertNoForbiddenQqControlInRawText(seg.text);
        rawWithAtBuffer += seg.text;
        rawWithoutAtBuffer += seg.text;
        break;
      }
      case 'at': {
        const uid = validateAndExtractAtTargetId(seg.userId);
        atUserIds.push(uid);
        knownRawIds.add(uid);
        const rawMentionPreview =
          seg.name !== undefined && seg.name.trim().length > 0 ? `@${seg.name}` : `<@${uid}>`;
        rawWithAtBuffer += rawMentionPreview;
        break;
      }
      case 'face': {
        const label = asNonEmptyString(seg.name);
        const faceToken = label !== undefined ? `[表情:${label}]` : `[表情:${seg.faceId}]`;
        rawWithAtBuffer += faceToken;
        rawWithoutAtBuffer += faceToken;
        break;
      }
      case 'reply': {
        if (explicitReplyTo === undefined) {
          explicitReplyTo = asNonEmptyString(seg.messageId);
          if (explicitReplyTo !== undefined) {
            knownRawIds.add(explicitReplyTo);
          }
        }
        break;
      }
      case 'image': {
        hasImageSegment = true;
        flushRawPrecheck();
        break;
      }
      case 'sticker':
      case 'forward':
      case 'unknown':
        throw new RejectedError({
          reason: 'capability_unsupported',
          retryable: false,
          message: `官方 QQ Bot 不支持发送 ${seg.type} 类型消息段`,
        });
    }
  }
  flushRawPrecheck();

  // Branch A: Explicit directed interaction (`interaction: true`) -> controlled official Markdown `<qqbot-at-user />`
  if (message.interaction === true) {
    if (hasImageSegment) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '定向互动消息不支持混入图片段',
      });
    }
    if (atUserIds.length !== 1) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '定向互动消息必须且仅包含一个目标 member_openid',
      });
    }
    const targetUid = atUserIds[0]!;
    if (
      !isValidQqbotMemberOpenId(targetUid) ||
      (selfUserId.length > 0 && targetUid === selfUserId)
    ) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '定向互动目标不是有效的群成员 member_openid',
      });
    }
    if (context.strictVerification === true) {
      if (context.groupId === undefined || context.verifyGroupMemberOpenId === undefined) {
        throw new RejectedError({
          reason: 'invalid_message',
          retryable: false,
          message: '缺少同群成员核验上下文，拒绝发送定向互动消息',
        });
      }
      const verified = context.verifyGroupMemberOpenId(context.groupId, targetUid);
      if (verified === null) {
        throw new RejectedError({
          reason: 'invalid_message',
          retryable: false,
          message: '定向互动目标未通过同群有效真实 member_openid 核验，拒绝发送',
        });
      }
    }

    let commandBuffer = '';
    for (const seg of message.segments) {
      if (seg.type === 'text') {
        commandBuffer += seg.text;
      } else if (seg.type === 'face') {
        const label = asNonEmptyString(seg.name);
        commandBuffer += label !== undefined ? `[表情:${label}]` : `[表情:${seg.faceId}]`;
      }
    }
    const commandText = commandBuffer.trim();
    const interactionCheck = validateQqbotInteractionText(commandText, { knownRawIds });
    if (!interactionCheck.ok) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: interactionCheck.detail,
      });
    }

    return [
      {
        kind: 'markdown',
        markdownContent: `<qqbot-at-user id="${targetUid}" /> ${commandText}`,
        ...(explicitReplyTo !== undefined ? { replyTo: explicitReplyTo } : {}),
      },
    ];
  }

  // Branch B: Ordinary QQ group message -> native reply preferred, reliable nickname fallback, otherwise omit; never emit raw IDs or control tags
  const passiveTriggerSenderId =
    passiveToken !== undefined && context.groupId !== undefined
      ? (context.getPassiveTokenSender?.(context.groupId, passiveToken) ??
        (context.nowMs !== undefined
          ? context.msgIdxMap?.getEntry(context.groupId, passiveToken, context.nowMs)?.senderUserId
          : undefined))
      : undefined;
  if (
    context.strictVerification === true &&
    context.groupId !== undefined &&
    context.isKnownOtherBot !== undefined
  ) {
    for (const uid of atUserIds) {
      if (
        context.isKnownOtherBot(context.groupId, uid) &&
        (passiveToken === undefined ||
          passiveTriggerSenderId === undefined ||
          uid !== passiveTriggerSenderId)
      ) {
        throw new RejectedError({
          reason: 'invalid_message',
          retryable: false,
          message: '定向互动其他机器人必须显式设置 interaction=true，禁止降级为普通 @ 文本',
        });
      }
    }
  }

  let effectiveReplyTo = explicitReplyTo;
  let nativeQuoteTargetUserId: string | undefined;

  if (
    context.groupId !== undefined &&
    context.msgIdxMap !== undefined &&
    context.nowMs !== undefined
  ) {
    if (explicitReplyTo !== undefined) {
      const explicitEntry = context.msgIdxMap.getEntry(
        context.groupId,
        explicitReplyTo,
        context.nowMs,
      );
      if (explicitEntry !== undefined) {
        nativeQuoteTargetUserId = explicitEntry.senderUserId;
      }
    } else if (atUserIds.length === 1 && passiveToken !== undefined) {
      const passiveEntry = context.msgIdxMap.getEntry(context.groupId, passiveToken, context.nowMs);
      if (passiveEntry !== undefined && passiveEntry.senderUserId === atUserIds[0]) {
        effectiveReplyTo = passiveToken;
        nativeQuoteTargetUserId = passiveEntry.senderUserId;
      }
    }
  }

  const subMessages: OutboundSubMessage[] = [];
  let textBuffer = '';
  let needsSpaceBeforeNextText = false;
  let consumedNativeQuoteTarget = false;

  const appendPlainPiece = (piece: string, isMentionName = false): void => {
    if (piece.length === 0) {
      return;
    }
    if (isMentionName) {
      if (textBuffer.length > 0 && !/\s$/.test(textBuffer)) {
        textBuffer += ` ${piece}`;
      } else {
        textBuffer += piece;
      }
      needsSpaceBeforeNextText = true;
      return;
    }
    if (needsSpaceBeforeNextText && !/^\s/.test(piece)) {
      textBuffer += ` ${piece}`;
    } else {
      textBuffer += piece;
    }
    needsSpaceBeforeNextText = false;
  };

  const flushTextBuffer = (): void => {
    const raw = textBuffer;
    textBuffer = '';
    needsSpaceBeforeNextText = false;
    if (raw.trim().length === 0) {
      return;
    }
    assertNoForbiddenQqControlInRawText(raw);
    const sanitized = sanitizeQqbotPlainText(raw, { knownRawIds });
    if (sanitized.sawAtAll) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '禁止在群消息中 @全体成员',
      });
    }
    if (sanitized.text.length > 0) {
      subMessages.push({
        kind: 'text',
        content: sanitized.text,
      });
    }
  };

  for (const seg of message.segments) {
    switch (seg.type) {
      case 'text': {
        appendPlainPiece(seg.text);
        break;
      }
      case 'at': {
        const uid = seg.userId.trim();
        const isLeadingInBuffer = textBuffer.trim().length === 0;
        if (isLeadingInBuffer && !consumedNativeQuoteTarget && nativeQuoteTargetUserId === uid) {
          consumedNativeQuoteTarget = true;
          break;
        }
        const verified =
          context.groupId !== undefined && context.verifyGroupMemberOpenId !== undefined
            ? context.verifyGroupMemberOpenId(context.groupId, uid)
            : null;
        const reliableName = isReliableDisplayName(seg.name, uid) ?? verified?.displayName;
        if (reliableName !== undefined) {
          appendPlainPiece(`@${reliableName}`, true);
        }
        break;
      }
      case 'face': {
        const label = asNonEmptyString(seg.name);
        appendPlainPiece(label !== undefined ? `[表情:${label}]` : `[表情:${seg.faceId}]`);
        break;
      }
      case 'reply': {
        break;
      }
      case 'image': {
        flushTextBuffer();
        subMessages.push({
          kind: 'image',
          imageSeg: seg,
        });
        break;
      }
      case 'sticker':
      case 'forward':
      case 'unknown':
        break;
    }
  }

  flushTextBuffer();

  if (subMessages.length === 0) {
    throw new RejectedError({
      reason: 'invalid_message',
      retryable: false,
      message: '发送内容不能为空',
    });
  }

  if (effectiveReplyTo !== undefined && subMessages[0] !== undefined) {
    subMessages[0] = {
      ...subMessages[0],
      replyTo: effectiveReplyTo,
    };
  }

  return subMessages;
}

export function countQqbotOutboundSubMessages(message: OutgoingMessage): number {
  try {
    return buildOutboundSubMessages(message, { strictVerification: false }).length;
  } catch {
    return 0;
  }
}

/**
 * Outbound OpenAPI v2 sender for Official QQ Bot (`allowSend: true` only).
 *
 * Implements:
 * - Strict trigger-message `msg_id` binding & non-borrowing
 * - `idempotencyKey` -> `(msg_id, msg_seq)` binding & reuse across retries
 * - `40054005` dedup confirmation on retry vs collision error on first send
 * - `304023` / `304024` pending manual audit (`UnknownOutcomeError`, no retry, no pause)
 * - Two-step image upload (`POST /files` with `srv_send_msg: false` + `msg_type: 7`) & TTL cache
 * - Complete OpenAPI v2 error code mapping (C.5) & conservative proactive rate limits (C.3)
 */
export class QqbotOutboundClient {
  private readonly options: QqbotOutboundClientOptions;
  private readonly allowedMediaRoots: readonly string[];
  private readonly allowedRemoteImageDomains: readonly string[] | undefined;
  private readonly maxMessagesPerSecond: number;
  private readonly maxIdempotencyBindings: number;
  private readonly downgradeTtlMs: number;
  private readonly proactiveAccountPerMinute: number;
  private readonly proactiveGroupPerMinute: number;
  private readonly proactivePerGroupDaily: number | null;
  private readonly dayResetOffsetMinutes: number;

  private readonly idempotencyBindings = new Map<string, IdempotencyBindingEntry>();
  private readonly fileInfoCache = new Map<string, CachedFileInfoEntry>();
  private readonly downgradedGroups = new Map<string, number>();

  private readonly messageSendTimestamps: number[] = [];
  private readonly proactiveAccountTimestamps: number[] = [];
  private readonly proactiveGroupTimestamps = new Map<string, number[]>();
  private readonly proactiveGroupDailyCounts = new Map<string, DailyCounter>();

  private readonly inFlightByKey = new Map<string, Promise<SendMessageResult>>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private readonly inFlightControllers = new Set<AbortController>();
  private lastCacheCleanupAtMs = 0;

  constructor(options: QqbotOutboundClientOptions) {
    this.options = options;
    this.allowedMediaRoots = options.allowedMediaRoots ?? [];
    this.allowedRemoteImageDomains = options.allowedRemoteImageDomains;
    this.maxMessagesPerSecond = Math.max(
      1,
      options.maxMessagesPerSecond ?? DEFAULT_QQBOT_PASSIVE_QPS_LIMIT,
    );
    this.maxIdempotencyBindings = Math.max(
      1,
      options.maxIdempotencyBindings ?? DEFAULT_QQBOT_IDEMPOTENCY_BINDINGS_MAX,
    );
    this.downgradeTtlMs = Math.max(1, options.downgradeTtlMs ?? DEFAULT_QQBOT_DOWNGRADE_TTL_MS);
    this.proactiveAccountPerMinute = Math.max(
      1,
      options.proactiveAccountPerMinute ?? DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE,
    );
    this.proactiveGroupPerMinute = Math.max(
      1,
      options.proactiveGroupPerMinute ?? DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE,
    );
    const rawProactivePerGroupDaily =
      options.proactivePerGroupDaily !== undefined
        ? options.proactivePerGroupDaily
        : DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY;
    this.proactivePerGroupDaily =
      rawProactivePerGroupDaily !== null ? Math.max(1, rawProactivePerGroupDaily) : null;
    this.dayResetOffsetMinutes =
      options.dayResetOffsetMinutes ?? DEFAULT_QQBOT_DAY_RESET_OFFSET_MINUTES;
  }

  private safeInfo(line: string): void {
    this.options.info(scrubSecrets(line, this.options.tokenManager.getSecrets()));
  }

  private safeWarn(line: string): void {
    this.options.errorOut(scrubSecrets(line, this.options.tokenManager.getSecrets()));
  }

  private cleanupCachesByTime(nowMs: number): void {
    if (nowMs - this.lastCacheCleanupAtMs < 60_000) {
      return;
    }
    this.lastCacheCleanupAtMs = nowMs;
    for (const [gid, expiresAt] of this.downgradedGroups.entries()) {
      if (expiresAt <= nowMs) {
        this.downgradedGroups.delete(gid);
      }
    }
    for (const [key, entry] of this.fileInfoCache.entries()) {
      if (entry.ttlSeconds === 0) {
        if (nowMs - entry.lastAccessedAt >= DEFAULT_QQBOT_FILE_CACHE_IDLE_TTL_MS) {
          this.fileInfoCache.delete(key);
        }
      } else {
        const expiresAt =
          entry.fetchedAt +
          Math.max(0, entry.ttlSeconds - DEFAULT_QQBOT_FILE_INFO_TTL_SAFETY_MARGIN_SECONDS) * 1_000;
        if (nowMs >= expiresAt) {
          this.fileInfoCache.delete(key);
        }
      }
    }
  }

  getEffectiveSendMode(groupId: string): QqbotSendMode {
    const cleanGroup = groupId.trim();
    const downgradedUntil = this.downgradedGroups.get(cleanGroup);
    if (downgradedUntil !== undefined) {
      if (downgradedUntil > this.options.clock.now()) {
        return 'passive-only';
      }
      this.downgradedGroups.delete(cleanGroup);
    }
    return this.options.sendMode;
  }

  private buildSubMessagesForGroup(
    groupId: string,
    message: OutgoingMessage,
    nowMs: number,
  ): OutboundSubMessage[] {
    const cleanGroup = groupId.trim();
    return buildOutboundSubMessages(message, {
      groupId: cleanGroup,
      nowMs,
      ...(this.options.getSelfUserId !== undefined
        ? { selfUserId: this.options.getSelfUserId() }
        : {}),
      msgIdxMap: this.options.msgIdxMap,
      ...(this.options.verifyGroupMemberOpenId !== undefined
        ? { verifyGroupMemberOpenId: this.options.verifyGroupMemberOpenId }
        : {}),
      ...(this.options.getKnownSpeakerIds !== undefined
        ? { knownSpeakerIds: this.options.getKnownSpeakerIds(cleanGroup) }
        : {}),
      ...(this.options.isKnownOtherBot !== undefined
        ? { isKnownOtherBot: this.options.isKnownOtherBot }
        : {}),
      ...(this.options.getPassiveTokenSender !== undefined
        ? { getPassiveTokenSender: this.options.getPassiveTokenSender }
        : {}),
      strictVerification: true,
    });
  }

  countOutboundSubMessages(message: OutgoingMessage, groupId?: string): number {
    if (groupId !== undefined && groupId.trim().length > 0) {
      try {
        return this.buildSubMessagesForGroup(groupId, message, this.options.clock.now()).length;
      } catch {
        return 0;
      }
    }
    try {
      const staticSubs = buildOutboundSubMessages(message, { strictVerification: false });
      return staticSubs.length;
    } catch {
      return 0;
    }
  }

  /**
   * Returns a valid synthetic PassiveReplyToken when `idempotencyKey` ALREADY holds an active,
   * unexpired, non-invalidated `(msgId, msgSeq)` binding (so retries succeed even if `remainingUses`
   * reached 0 on the initial attempt). Supports both single and multi-submessage binding groups.
   */
  getActiveBindingPolicyToken(
    groupId: string,
    idempotencyKey: string,
    nowMs: number,
  ): PassiveReplyToken | null {
    this.pruneExpiredBindings(nowMs);
    const cleanGroup = groupId.trim();
    const binding = this.idempotencyBindings.get(idempotencyKey);
    if (binding !== undefined) {
      if (
        binding.groupId !== cleanGroup ||
        binding.invalidated ||
        !binding.isPassive ||
        binding.msgId === undefined ||
        binding.expiresAt <= nowMs
      ) {
        return null;
      }
      return {
        token: binding.msgId,
        expiresAt: binding.expiresAt,
        remainingUses: 1,
      };
    }

    let subCount: number | undefined;
    const firstSub = this.idempotencyBindings.get(`${idempotencyKey}#0`);
    if (firstSub !== undefined) {
      subCount = firstSub.subCount;
    } else {
      for (const candidate of this.idempotencyBindings.values()) {
        if (candidate.baseKey === idempotencyKey && candidate.subCount > 1) {
          subCount = candidate.subCount;
          break;
        }
      }
    }
    if (subCount === undefined || subCount <= 1) {
      return null;
    }

    let msgId: string | undefined;
    let minExpiresAt = Number.POSITIVE_INFINITY;
    let boundCount = 0;

    for (let idx = 0; idx < subCount; idx += 1) {
      const subBinding = this.idempotencyBindings.get(`${idempotencyKey}#${idx}`);
      if (subBinding === undefined) {
        continue;
      }
      if (
        subBinding.groupId !== cleanGroup ||
        subBinding.invalidated ||
        !subBinding.isPassive ||
        subBinding.msgId === undefined ||
        subBinding.expiresAt <= nowMs
      ) {
        return null;
      }
      if (msgId === undefined) {
        msgId = subBinding.msgId;
      } else if (msgId !== subBinding.msgId) {
        return null;
      }
      if (subBinding.expiresAt < minExpiresAt) {
        minExpiresAt = subBinding.expiresAt;
      }
      boundCount += 1;
    }

    if (boundCount === 0 || msgId === undefined || !Number.isFinite(minExpiresAt)) {
      return null;
    }

    const unboundCount = subCount - boundCount;
    if (unboundCount <= 0) {
      return {
        token: msgId,
        expiresAt: minExpiresAt,
        remainingUses: subCount,
      };
    }

    const poolToken = this.options.passiveTokenPool.getToken(cleanGroup, msgId, nowMs);
    if (poolToken === null || (poolToken.remainingUses ?? 0) < unboundCount) {
      return null;
    }
    return {
      token: msgId,
      expiresAt: Math.min(minExpiresAt, poolToken.expiresAt),
      remainingUses: boundCount + (poolToken.remainingUses ?? 0),
    };
  }

  invalidateBindingsForMsgId(groupId: string, msgId: string): void {
    const cleanGroup = groupId.trim();
    const cleanMsgId = msgId.trim();
    for (const entry of this.idempotencyBindings.values()) {
      if (entry.groupId === cleanGroup && entry.msgId === cleanMsgId) {
        entry.invalidated = true;
      }
    }
  }

  invalidateGroup(groupId: string): void {
    const cleanGroup = groupId.trim();
    if (cleanGroup.length === 0) {
      return;
    }
    for (const entry of this.idempotencyBindings.values()) {
      if (entry.groupId === cleanGroup) {
        entry.invalidated = true;
      }
    }
    this.downgradedGroups.delete(cleanGroup);
    const groupPrefix = `${cleanGroup}:`;
    for (const cacheKey of [...this.fileInfoCache.keys()]) {
      if (cacheKey.startsWith(groupPrefix)) {
        this.fileInfoCache.delete(cacheKey);
      }
    }
  }

  getInFlightCount(): number {
    return this.inFlightPromises.size;
  }

  async drainInFlightSends(timeoutMs: number): Promise<void> {
    if (this.inFlightPromises.size > 0) {
      const timerCtrl = new AbortController();
      const pending = Promise.allSettled([...this.inFlightPromises]).then(() => undefined);
      const wait = this.options.clock
        .sleep(Math.max(1, timeoutMs), timerCtrl.signal)
        .catch(() => undefined);
      await Promise.race([pending, wait]);
      timerCtrl.abort();
    }

    for (const ctrl of [...this.inFlightControllers]) {
      ctrl.abort(new Error('QQ Bot 适配器停机超时，中止在途发送请求'));
    }
    if (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
    }
  }

  async sendGroupMessage(groupId: string, message: OutgoingMessage): Promise<SendMessageResult> {
    const cleanGroupId = groupId.trim();
    if (this.options.isStopping()) {
      throw new RejectedError({
        reason: 'other',
        retryable: false,
        message: 'QQ Bot 适配器正在停止，拒绝新发送请求',
      });
    }
    const sendability = this.options.getGroupSendability(cleanGroupId);
    if (this.options.allowAllGroups === true && sendability === 'removed') {
      const safeGroup = redactGroupIdForLog(
        'qqbot',
        cleanGroupId,
        this.options.showContent ?? false,
      );
      throw new RejectedError({
        reason: 'removed',
        retryable: false,
        message: `机器人已不在群 ${safeGroup} 中，拒绝发送`,
      });
    }
    const groupValidForMode =
      this.options.allowAllGroups === true
        ? isValidQqbotGroupOpenId(cleanGroupId) && this.options.allowedGroups.has(cleanGroupId)
        : cleanGroupId.length > 0 && this.options.allowedGroups.has(cleanGroupId);
    if (!groupValidForMode) {
      const safeGroup =
        cleanGroupId.length > 0
          ? redactGroupIdForLog('qqbot', cleanGroupId, this.options.showContent ?? false)
          : '(empty)';
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message:
          this.options.allowAllGroups === true
            ? `群 ${safeGroup} 尚未收到网关有效群事件，拒绝发送`
            : `群 ${safeGroup} 不在 groups.allowlist 白名单内，拒绝发送`,
      });
    }

    const safeGroupId = redactGroupIdForLog(
      'qqbot',
      cleanGroupId,
      this.options.showContent ?? false,
    );
    if (sendability === 'muted') {
      throw new RejectedError({
        reason: 'muted',
        retryable: false,
        message: `群 ${safeGroupId} 当前处于禁言状态，禁止发送（含主动探测）`,
      });
    }
    if (sendability === 'removed') {
      throw new RejectedError({
        reason: 'removed',
        retryable: false,
        message: `机器人已不在群 ${safeGroupId} 中，拒绝发送`,
      });
    }

    const nowMs = this.options.clock.now();
    const subMessages = this.buildSubMessagesForGroup(cleanGroupId, message, nowMs);
    this.cleanupCachesByTime(nowMs);
    this.pruneExpiredBindings(nowMs);

    const explicitKey = asNonEmptyString(message.idempotencyKey);
    const flightKey = explicitKey !== undefined ? `${cleanGroupId}:${explicitKey}` : undefined;
    if (flightKey !== undefined) {
      const existingFlight = this.inFlightByKey.get(flightKey);
      if (existingFlight !== undefined) {
        return await existingFlight;
      }
    }

    const baseKey = explicitKey ?? `ephemeral:${randomUUID()}`;
    const subKeys = subMessages.map((_, idx) =>
      subMessages.length === 1 ? baseKey : `${baseKey}#${idx}`,
    );

    // Pre-check local QPS before allocating bindings/msg_seq (reserve 2 slots when cached media may need 304080 refresh resend)
    const remainingSubMessages = subMessages.filter(
      (_, idx) => this.idempotencyBindings.get(subKeys[idx]!)?.confirmedResult === undefined,
    );
    const upfrontQpsSlots = this.estimateRequiredQpsSlots(
      cleanGroupId,
      remainingSubMessages,
      nowMs,
    );
    this.assertMessageQpsAvailable(upfrontQpsSlots, nowMs);

    const effectiveMode = this.getEffectiveSendMode(cleanGroupId);
    const triggerMsgId = asNonEmptyString(message.passiveToken);

    // Pre-check passive credential budget upfront before any /files upload or /messages send.
    const neededNewBindings = subKeys.filter((k) => !this.idempotencyBindings.has(k)).length;
    let usePassiveForNew = false;

    if (effectiveMode === 'passive-only') {
      if (neededNewBindings > 0) {
        if (triggerMsgId === undefined) {
          throw new RejectedError({
            reason: 'invalid_passive_token',
            retryable: false,
            message: `passive-only 模式下必须绑定本轮触发消息 msg_id (group=${safeGroupId})`,
          });
        }
        const token = this.options.passiveTokenPool.getToken(cleanGroupId, triggerMsgId, nowMs);
        if (token === null || (token.remainingUses ?? 0) < neededNewBindings) {
          throw new RejectedError({
            reason: 'invalid_passive_token',
            retryable: false,
            message: `触发消息凭证不足或已过期 (group=${safeGroupId}, needed=${neededNewBindings}, available=${token?.remainingUses ?? 0})`,
          });
        }
        usePassiveForNew = true;
      }
    } else if (neededNewBindings > 0) {
      // free mode: prefer bound passive token if valid and has enough remaining uses;
      // otherwise omit msg_id and send as proactive message (subject to proactive limits).
      if (triggerMsgId !== undefined) {
        const token = this.options.passiveTokenPool.getToken(cleanGroupId, triggerMsgId, nowMs);
        if (token !== null && (token.remainingUses ?? 0) >= neededNewBindings) {
          usePassiveForNew = true;
        }
      }
      if (!usePassiveForNew) {
        this.assertProactiveQuotaAvailable(cleanGroupId, neededNewBindings, nowMs);
      }
    }

    // Validate any existing bindings before performing work
    for (const subKey of subKeys) {
      const existing = this.idempotencyBindings.get(subKey);
      if (existing !== undefined) {
        if (
          existing.groupId !== cleanGroupId ||
          existing.invalidated ||
          existing.expiresAt <= nowMs
        ) {
          throw new RejectedError({
            reason: 'invalid_passive_token',
            retryable: false,
            message: '绑定的被动回复凭证已失效或过期',
          });
        }
      }
    }

    const requestCtrl = new AbortController();
    this.inFlightControllers.add(requestCtrl);

    const execPromise = (async (): Promise<SendMessageResult> => {
      const results: SendMessageResult[] = [];

      try {
        for (let idx = 0; idx < subMessages.length; idx += 1) {
          const sub = subMessages[idx]!;
          const subKey = subKeys[idx]!;
          const existingBinding = this.idempotencyBindings.get(subKey);
          if (existingBinding?.confirmedResult !== undefined) {
            results.push(existingBinding.confirmedResult);
            continue;
          }

          if (this.options.isStopping()) {
            throw new RejectedError({
              reason: 'other',
              retryable: false,
              message: 'QQ Bot 适配器正在停止，取消发送',
            });
          }

          let uploadedCacheKey: string | undefined;
          let fileInfo: string | undefined;
          let fileInfoFromCache = false;
          if (sub.kind === 'image') {
            const uploaded = await this.ensureImageFileInfo(
              cleanGroupId,
              sub.imageSeg,
              requestCtrl.signal,
              false,
            );
            uploadedCacheKey = uploaded.cacheKey;
            fileInfo = uploaded.fileInfo;
            fileInfoFromCache = uploaded.fromCache;
            if (fileInfoFromCache) {
              // Reserve extra QPS slot for potential 304080 cache-refresh resend BEFORE consuming msg_seq.
              const remainingSubs = subMessages.length - 1 - idx;
              this.assertMessageQpsAvailable(2 + remainingSubs, this.options.clock.now());
            }
          }

          if (existingBinding === undefined) {
            const remainingSubs = subMessages.length - 1 - idx;
            this.assertMessageQpsAvailable(
              (fileInfoFromCache ? 2 : 1) + remainingSubs,
              this.options.clock.now(),
            );
          }

          const binding = this.acquireOrReuseBinding({
            subKey,
            baseKey,
            subCount: subMessages.length,
            groupId: cleanGroupId,
            usePassiveForNew,
            triggerMsgId,
          });

          let sentResult: SendMessageResult;
          try {
            sentResult = await this.sendSingleSubMessage({
              groupId: cleanGroupId,
              sub,
              binding,
              ...(fileInfo !== undefined ? { fileInfo } : {}),
              ...(uploadedCacheKey !== undefined ? { uploadedCacheKey } : {}),
              allowMediaCacheRetry: fileInfoFromCache,
              signal: requestCtrl.signal,
            });
          } catch (err: unknown) {
            if (err instanceof QqbotMediaCacheStaleError && sub.kind === 'image') {
              if (this.options.isStopping()) {
                throw new RejectedError({
                  reason: 'other',
                  retryable: false,
                  message: 'QQ Bot 适配器正在停止，取消媒体缓存刷新重传',
                });
              }
              if (uploadedCacheKey !== undefined) {
                this.fileInfoCache.delete(uploadedCacheKey);
              }
              const refreshed = await this.ensureImageFileInfo(
                cleanGroupId,
                sub.imageSeg,
                requestCtrl.signal,
                true,
              );
              if (this.options.isStopping()) {
                throw new RejectedError({
                  reason: 'other',
                  retryable: false,
                  message: 'QQ Bot 适配器正在停止，取消媒体缓存刷新重传',
                });
              }
              uploadedCacheKey = refreshed.cacheKey;
              fileInfo = refreshed.fileInfo;
              sentResult = await this.sendSingleSubMessage({
                groupId: cleanGroupId,
                sub,
                binding,
                fileInfo,
                uploadedCacheKey,
                allowMediaCacheRetry: false,
                signal: requestCtrl.signal,
              });
            } else {
              throw err;
            }
          }
          binding.confirmedResult = sentResult;
          results.push(sentResult);
        }
      } catch (err: unknown) {
        const deliveredCount = results.length;
        if (err instanceof RejectedError) {
          if (deliveredCount > 0) {
            throw new RejectedError({
              reason: err.reason,
              retryable: err.retryable,
              message: err.message,
              ...(err.retryAfterMs !== undefined ? { retryAfterMs: err.retryAfterMs } : {}),
              ...(err.raw !== undefined ? { raw: err.raw } : {}),
              ...(err.cause !== undefined ? { cause: err.cause } : {}),
              deliveredCount,
            });
          }
          throw err;
        }
        if (err instanceof UnknownOutcomeError) {
          if (deliveredCount > 0 || subMessages.length > 1) {
            throw new UnknownOutcomeError({
              reason: err.reason,
              retryable: err.retryable,
              message: err.message,
              ...(err.raw !== undefined ? { raw: err.raw } : {}),
              ...(err.cause !== undefined ? { cause: err.cause } : {}),
              deliveredCount,
            });
          }
          throw err;
        }
        throw err;
      }

      if (results.length === 1) {
        return results[0]!;
      }
      const last = results[results.length - 1]!;
      return {
        status: 'confirmed',
        messageId: last.messageId,
        ...(last.timestamp !== undefined ? { timestamp: last.timestamp } : {}),
        deliveredCount: results.length,
        raw: results.map((r) => r.raw),
      };
    })();

    if (flightKey !== undefined) {
      this.inFlightByKey.set(flightKey, execPromise);
    }
    const tracked = execPromise.then(
      () => undefined,
      () => undefined,
    );
    this.inFlightPromises.add(tracked);
    try {
      return await execPromise;
    } finally {
      if (flightKey !== undefined && this.inFlightByKey.get(flightKey) === execPromise) {
        this.inFlightByKey.delete(flightKey);
      }
      this.inFlightPromises.delete(tracked);
      this.inFlightControllers.delete(requestCtrl);
    }
  }

  private acquireOrReuseBinding(params: {
    readonly subKey: string;
    readonly baseKey: string;
    readonly subCount: number;
    readonly groupId: string;
    readonly usePassiveForNew: boolean;
    readonly triggerMsgId: string | undefined;
  }): IdempotencyBindingEntry {
    const nowMs = this.options.clock.now();
    const existing = this.idempotencyBindings.get(params.subKey);
    if (existing !== undefined) {
      if (
        existing.groupId !== params.groupId ||
        existing.invalidated ||
        existing.expiresAt <= nowMs
      ) {
        throw new RejectedError({
          reason: 'invalid_passive_token',
          retryable: false,
          message: '重用幂等键时发现被动凭证已失效或过期',
        });
      }
      return existing;
    }

    if (params.usePassiveForNew) {
      if (params.triggerMsgId === undefined) {
        throw new RejectedError({
          reason: 'invalid_passive_token',
          retryable: false,
          message: '缺少触发消息 msg_id，无法分配 msg_seq',
        });
      }
      this.ensureBindingCapacity(nowMs);
      const tokenInfo = this.options.passiveTokenPool.getToken(
        params.groupId,
        params.triggerMsgId,
        nowMs,
      );
      const allocated =
        tokenInfo !== null
          ? this.options.passiveTokenPool.allocateSeqForMessage(
              params.groupId,
              params.triggerMsgId,
              nowMs,
            )
          : null;
      if (tokenInfo === null || allocated === null) {
        throw new RejectedError({
          reason: 'invalid_passive_token',
          retryable: false,
          message: `触发消息 ${params.triggerMsgId} 凭证已耗尽或过期，拒绝跨消息借用`,
        });
      }
      const entry: IdempotencyBindingEntry = {
        key: params.subKey,
        baseKey: params.baseKey,
        subCount: params.subCount,
        groupId: params.groupId,
        isPassive: true,
        tokenKind: allocated.tokenKind,
        msgId: allocated.msgId,
        msgSeq: allocated.msgSeq,
        expiresAt: tokenInfo.expiresAt,
        deliveryAttemptCount: 0,
        invalidated: false,
      };
      this.saveBinding(entry, nowMs);
      return entry;
    }

    // Proactive send (free mode without passive msg_id)
    this.ensureBindingCapacity(nowMs);
    this.consumeProactiveQuotaSlot(params.groupId, nowMs);
    const entry: IdempotencyBindingEntry = {
      key: params.subKey,
      baseKey: params.baseKey,
      subCount: params.subCount,
      groupId: params.groupId,
      isPassive: false,
      expiresAt: nowMs + DEFAULT_QQBOT_PROACTIVE_BINDING_TTL_MS,
      deliveryAttemptCount: 0,
      invalidated: false,
    };
    this.saveBinding(entry, nowMs);
    return entry;
  }

  private hasActiveUnconfirmedSibling(baseKey: string, nowMs: number): boolean {
    for (const entry of this.idempotencyBindings.values()) {
      if (
        entry.baseKey === baseKey &&
        entry.confirmedResult === undefined &&
        !entry.invalidated &&
        entry.expiresAt > nowMs
      ) {
        return true;
      }
    }
    return false;
  }

  private ensureBindingCapacity(nowMs: number): void {
    this.pruneExpiredBindings(nowMs);
    while (this.idempotencyBindings.size >= this.maxIdempotencyBindings) {
      let evictKey: string | undefined;
      for (const [key, candidate] of this.idempotencyBindings.entries()) {
        // Prefer evicting confirmed entries whose entire multi-submessage group has settled.
        if (
          (candidate.confirmedResult !== undefined &&
            !this.hasActiveUnconfirmedSibling(candidate.baseKey, nowMs)) ||
          candidate.invalidated ||
          candidate.expiresAt <= nowMs
        ) {
          evictKey = key;
          break;
        }
      }
      if (evictKey === undefined) {
        for (const [key, candidate] of this.idempotencyBindings.entries()) {
          // NEVER evict unconfirmed, valid bindings (to avoid duplicate delivery on retry).
          if (
            candidate.confirmedResult !== undefined ||
            candidate.invalidated ||
            candidate.expiresAt <= nowMs
          ) {
            evictKey = key;
            break;
          }
        }
      }
      if (evictKey === undefined) {
        throw new RejectedError({
          reason: 'other',
          retryable: false,
          message: `在途未确认发送绑定表已满 (${this.maxIdempotencyBindings})，拒绝新绑定以防重复投递`,
        });
      }
      this.idempotencyBindings.delete(evictKey);
    }
  }

  private saveBinding(entry: IdempotencyBindingEntry, nowMs: number): void {
    if (!this.idempotencyBindings.has(entry.key)) {
      this.ensureBindingCapacity(nowMs);
    }
    this.idempotencyBindings.set(entry.key, entry);
  }

  private estimateRequiredQpsSlots(
    groupId: string,
    subMessages: readonly OutboundSubMessage[],
    nowMs: number,
  ): number {
    let total = 0;
    const groupPrefix = `${groupId}:`;
    let groupHasAnyValidCache = false;
    for (const [key, entry] of this.fileInfoCache.entries()) {
      if (!key.startsWith(groupPrefix)) {
        continue;
      }
      const valid =
        entry.ttlSeconds === 0 ||
        nowMs <
          entry.fetchedAt +
            Math.max(0, entry.ttlSeconds - DEFAULT_QQBOT_FILE_INFO_TTL_SAFETY_MARGIN_SECONDS) *
              1_000;
      if (valid) {
        groupHasAnyValidCache = true;
        break;
      }
    }

    for (const sub of subMessages) {
      if (sub.kind !== 'image') {
        total += 1;
        continue;
      }
      const remoteUrl = asNonEmptyString(sub.imageSeg.url);
      if (remoteUrl !== undefined) {
        let mayBeCached = false;
        try {
          const validatedUrl = validateRemoteImageUrl(remoteUrl, this.allowedRemoteImageDomains);
          const sha = createHash('sha256').update(`url:${validatedUrl}`).digest('hex');
          const cached = this.fileInfoCache.get(`${groupId}:${sha}`);
          if (cached !== undefined) {
            mayBeCached =
              cached.ttlSeconds === 0 ||
              nowMs <
                cached.fetchedAt +
                  Math.max(
                    0,
                    cached.ttlSeconds - DEFAULT_QQBOT_FILE_INFO_TTL_SAFETY_MARGIN_SECONDS,
                  ) *
                    1_000;
          }
        } catch {
          mayBeCached = false;
        }
        total += mayBeCached ? 2 : 1;
      } else {
        total += groupHasAnyValidCache ? 2 : 1;
      }
    }
    return total;
  }

  private assertMessageQpsAvailable(count: number, nowMs: number): void {
    const cutoff = nowMs - QPS_WINDOW_MS;
    let removeCount = 0;
    while (
      removeCount < this.messageSendTimestamps.length &&
      (this.messageSendTimestamps[removeCount] ?? 0) <= cutoff
    ) {
      removeCount += 1;
    }
    if (removeCount > 0) {
      this.messageSendTimestamps.splice(0, removeCount);
    }
    if (this.messageSendTimestamps.length + count > this.maxMessagesPerSecond) {
      const oldest = this.messageSendTimestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + QPS_WINDOW_MS - nowMs);
      throw new RejectedError({
        reason: 'rate_limited',
        retryable: false,
        retryAfterMs,
        message: `达到 QQ Bot 本地发送 QPS 保守上限 (${this.maxMessagesPerSecond}/s)`,
      });
    }
  }

  private consumeMessageQpsSlot(nowMs: number): void {
    this.assertMessageQpsAvailable(1, nowMs);
    this.messageSendTimestamps.push(nowMs);
  }

  private pruneExpiredBindings(nowMs: number): void {
    for (const [key, entry] of this.idempotencyBindings.entries()) {
      if (entry.expiresAt <= nowMs) {
        this.idempotencyBindings.delete(key);
      }
    }
  }

  private assertProactiveQuotaAvailable(groupId: string, count: number, nowMs: number): void {
    pruneSlidingWindow(this.proactiveAccountTimestamps, nowMs);
    if (this.proactiveAccountTimestamps.length + count > this.proactiveAccountPerMinute) {
      const oldest = this.proactiveAccountTimestamps[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + RATE_WINDOW_MS - nowMs);
      throw new RejectedError({
        reason: 'rate_limited',
        retryable: false,
        retryAfterMs,
        message: `达到 QQ Bot 主动消息账号级每分钟保守上限 (${this.proactiveAccountPerMinute}/min)`,
      });
    }

    let groupBucket = this.proactiveGroupTimestamps.get(groupId);
    if (groupBucket === undefined) {
      groupBucket = [];
      this.proactiveGroupTimestamps.set(groupId, groupBucket);
    }
    pruneSlidingWindow(groupBucket, nowMs);
    if (groupBucket.length + count > this.proactiveGroupPerMinute) {
      const oldest = groupBucket[0] ?? nowMs;
      const retryAfterMs = Math.max(1, oldest + RATE_WINDOW_MS - nowMs);
      throw new RejectedError({
        reason: 'rate_limited',
        retryable: false,
        retryAfterMs,
        message: `达到 QQ Bot 主动消息单群每分钟保守上限 (${this.proactiveGroupPerMinute}/min)`,
      });
    }

    if (this.proactivePerGroupDaily !== null) {
      const { dayKey, msUntilReset } = computeDayKeyAndNextResetMs(
        nowMs,
        this.dayResetOffsetMinutes,
      );
      const daily = this.proactiveGroupDailyCounts.get(groupId);
      const usedToday = daily !== undefined && daily.dayKey === dayKey ? daily.count : 0;
      if (usedToday + count > this.proactivePerGroupDaily) {
        throw new RejectedError({
          reason: 'rate_limited',
          retryable: false,
          retryAfterMs: msUntilReset,
          message: `达到 QQ Bot 主动消息单群每日保守上限 (${this.proactivePerGroupDaily}/day)`,
        });
      }
    }
  }

  private consumeProactiveQuotaSlot(groupId: string, nowMs: number): void {
    this.assertProactiveQuotaAvailable(groupId, 1, nowMs);

    this.proactiveAccountTimestamps.push(nowMs);
    let groupBucket = this.proactiveGroupTimestamps.get(groupId);
    if (groupBucket === undefined) {
      groupBucket = [];
      this.proactiveGroupTimestamps.set(groupId, groupBucket);
    }
    groupBucket.push(nowMs);

    if (this.proactivePerGroupDaily !== null) {
      const { dayKey } = computeDayKeyAndNextResetMs(nowMs, this.dayResetOffsetMinutes);
      const existingDaily = this.proactiveGroupDailyCounts.get(groupId);
      if (existingDaily === undefined || existingDaily.dayKey !== dayKey) {
        this.proactiveGroupDailyCounts.set(groupId, { dayKey, count: 1 });
      } else {
        existingDaily.count += 1;
      }
    }
  }

  private async ensureImageFileInfo(
    groupId: string,
    imageSeg: ImageSegment,
    signal: AbortSignal,
    forceRefresh = false,
  ): Promise<{
    readonly cacheKey: string;
    readonly fileInfo: string;
    readonly fromCache: boolean;
  }> {
    const nowMs = this.options.clock.now();
    this.cleanupCachesByTime(nowMs);
    let payloadBody: Record<string, unknown>;
    let sha256: string;

    const localPath = asNonEmptyString(imageSeg.localPath);
    const remoteUrl = asNonEmptyString(imageSeg.url);

    if (localPath !== undefined) {
      const validated = await readValidatedLocalImageFile(
        localPath,
        this.allowedMediaRoots,
        this.options.beforeLocalFileOpenForTests,
      );
      sha256 = createHash('sha256').update(validated.bytes).digest('hex');
      const fileName = asNonEmptyString(imageSeg.filename) ?? validated.fileName;
      payloadBody = {
        file_type: QQBOT_MEDIA_FILE_TYPE_IMAGE,
        file_name: fileName,
        file_data: validated.bytes.toString('base64'),
        srv_send_msg: false,
      };
    } else if (remoteUrl !== undefined) {
      const validatedUrl = validateRemoteImageUrl(remoteUrl, this.allowedRemoteImageDomains);
      sha256 = createHash('sha256').update(`url:${validatedUrl}`).digest('hex');
      payloadBody = {
        file_type: QQBOT_MEDIA_FILE_TYPE_IMAGE,
        url: validatedUrl,
        srv_send_msg: false,
      };
    } else {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: '图片消息段缺少 localPath 或 url',
      });
    }

    const cacheKey = `${groupId}:${sha256}`;
    if (!forceRefresh) {
      const cached = this.fileInfoCache.get(cacheKey);
      if (cached !== undefined) {
        const valid =
          cached.ttlSeconds === 0 ||
          nowMs <
            cached.fetchedAt +
              Math.max(0, cached.ttlSeconds - DEFAULT_QQBOT_FILE_INFO_TTL_SAFETY_MARGIN_SECONDS) *
                1_000;
        if (valid) {
          cached.lastAccessedAt = nowMs;
          return { cacheKey, fileInfo: cached.fileInfo, fromCache: true };
        }
        this.fileInfoCache.delete(cacheKey);
      }
    } else {
      this.fileInfoCache.delete(cacheKey);
    }

    const fileInfo = await this.uploadFileWithAuthRetry({
      groupId,
      bodyJson: JSON.stringify(payloadBody),
      signal,
    });

    if (fileInfo.ttlSeconds !== undefined) {
      while (this.fileInfoCache.size >= DEFAULT_QQBOT_FILE_CACHE_MAX_ENTRIES) {
        const oldestKey = this.fileInfoCache.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.fileInfoCache.delete(oldestKey);
      }
      const fetchedAt = this.options.clock.now();
      this.fileInfoCache.set(cacheKey, {
        cacheKey,
        fileInfo: fileInfo.fileInfo,
        ttlSeconds: fileInfo.ttlSeconds,
        fetchedAt,
        lastAccessedAt: fetchedAt,
      });
    }

    return { cacheKey, fileInfo: fileInfo.fileInfo, fromCache: false };
  }

  private async uploadFileWithAuthRetry(params: {
    readonly groupId: string;
    readonly bodyJson: string;
    readonly signal: AbortSignal;
    readonly allowAuthRetry?: boolean;
  }): Promise<{ readonly fileInfo: string; readonly ttlSeconds?: number }> {
    const allowAuthRetry = params.allowAuthRetry ?? true;
    const accessToken = await this.options.tokenManager.getValidToken();
    const endpoint = buildQqbotGroupFilesPath(params.groupId);

    try {
      const res = await this.options.httpClient.requestJsonDetailed('POST', endpoint, {
        accessToken,
        headers: { 'Content-Type': 'application/json' },
        body: params.bodyJson,
        maxRequestBytes: DEFAULT_QQBOT_FILE_UPLOAD_MAX_REQUEST_BYTES,
        signal: params.signal,
      });
      const sanitized = sanitizeQqbotResponseData(res.data);
      const errInfo = extractResponseErrorInfo(sanitized);
      if (errInfo.errCode !== undefined) {
        if (
          allowAuthRetry &&
          QQBOT_ERR_REFRESHABLE_AUTH_CODES.has(errInfo.errCode) &&
          !this.options.isStopping()
        ) {
          this.options.tokenManager.invalidate(accessToken);
          await this.options.tokenManager.getValidToken(true);
          return await this.uploadFileWithAuthRetry({ ...params, allowAuthRetry: false });
        }
        this.throwMappedUploadError({
          groupId: params.groupId,
          status: res.status,
          errCode: errInfo.errCode,
          ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
          body: sanitized,
          ...(errInfo.message !== undefined ? { message: errInfo.message } : {}),
        });
      }

      if (!isPlainObject(sanitized)) {
        throw new RejectedError({
          reason: 'other',
          retryable: false,
          message: 'POST /files 返回响应格式无效',
        });
      }
      const fileInfo = asNonEmptyString(sanitized['file_info']);
      if (fileInfo === undefined) {
        throw new RejectedError({
          reason: 'other',
          retryable: false,
          message: 'POST /files 未返回有效的 file_info',
          raw: sanitized,
        });
      }
      const rawTtl = sanitized['ttl'];
      const ttlSeconds =
        typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : undefined;
      return {
        fileInfo,
        ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      };
    } catch (error: unknown) {
      if (error instanceof RejectedError || error instanceof UnknownOutcomeError) {
        throw error;
      }
      if (isAbortError(error) || this.options.isStopping()) {
        throw new RejectedError({
          reason: 'other',
          retryable: false,
          message: '富媒体上传因适配器停止中止（未发送群消息）',
          cause: error,
        });
      }
      if (error instanceof QqbotTransportError) {
        // srv_send_msg=false: upload timeout/disconnect never sends a group message, so safe to retry when not stopping.
        throw new RejectedError({
          reason: 'other',
          retryable: !this.options.isStopping(),
          message: `富媒体上传超时或网络异常（未发送群消息）: ${scrubSecrets(error.message, this.options.tokenManager.getSecrets())}`,
          cause: error,
        });
      }
      if (error instanceof QqbotHttpError) {
        const errCode = error.errCode ?? extractResponseErrorInfo(error.body).errCode;
        if (
          allowAuthRetry &&
          (error.status === 401 ||
            (errCode !== undefined && QQBOT_ERR_REFRESHABLE_AUTH_CODES.has(errCode))) &&
          !this.options.isStopping()
        ) {
          this.options.tokenManager.invalidate(accessToken);
          await this.options.tokenManager.getValidToken(true);
          return await this.uploadFileWithAuthRetry({ ...params, allowAuthRetry: false });
        }
        this.throwMappedUploadError({
          groupId: params.groupId,
          status: error.status,
          ...(errCode !== undefined ? { errCode } : {}),
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          body: error.body,
          message: error.message,
          cause: error,
        });
      }
      throw new RejectedError({
        reason: 'other',
        retryable: false,
        message: scrubSecrets(
          error instanceof Error ? error.message : String(error),
          this.options.tokenManager.getSecrets(),
        ),
        cause: error,
      });
    }
  }

  private throwMappedUploadError(params: {
    readonly groupId: string;
    readonly status?: number;
    readonly errCode?: number;
    readonly retryAfterMs?: number;
    readonly body?: unknown;
    readonly message?: string;
    readonly cause?: unknown;
  }): never {
    const nowMs = this.options.clock.now();
    const { errCode, status } = params;
    const raw = sanitizeQqbotResponseData(params.body);

    if (errCode !== undefined && QQBOT_ERR_MUTED_CODES.has(errCode)) {
      this.options.onSendabilityChanged(params.groupId, 'muted', `qqbot_err_${errCode}`, nowMs);
      throw new RejectedError({
        reason: 'muted',
        retryable: false,
        message: `机器人或群被禁言 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_REMOVED_CODES.has(errCode)) {
      this.options.onSendabilityChanged(params.groupId, 'removed', `qqbot_err_${errCode}`, nowMs);
      throw new RejectedError({
        reason: 'removed',
        retryable: false,
        message: `非群成员或群已失效 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (status === 429 || (errCode !== undefined && QQBOT_ERR_RATE_LIMIT_CODES.has(errCode))) {
      throw new RejectedError({
        reason: 'rate_limited',
        retryable: false,
        ...(params.retryAfterMs !== undefined ? { retryAfterMs: params.retryAfterMs } : {}),
        message: `富媒体上传触发限频 (${errCode !== undefined ? `err_code=${errCode}` : `HTTP ${status}`})`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_RISK_CONTROL_CODES.has(errCode)) {
      throw new RejectedError({
        reason: 'risk_control',
        retryable: false,
        message: `富媒体上传触发安全/内容审查拒绝 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (
      status === 401 ||
      (errCode !== undefined &&
        (QQBOT_ERR_REFRESHABLE_AUTH_CODES.has(errCode) || QQBOT_ERR_FATAL_AUTH_CODES.has(errCode)))
    ) {
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message: `鉴权失败或应用被封禁 (${errCode !== undefined ? `err_code=${errCode}` : `HTTP ${status}`})`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_RETRYABLE_UPLOAD_CODES.has(errCode)) {
      throw new RejectedError({
        reason: 'other',
        retryable: !this.options.isStopping(),
        message: `富媒体上传遇到可重试平台错误，建议重试 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_CAPABILITY_UNSUPPORTED_CODES.has(errCode)) {
      throw new RejectedError({
        reason: 'capability_unsupported',
        retryable: false,
        message: `富媒体上传或消息类型无权限 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_INVALID_MESSAGE_CODES.has(errCode)) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: `富媒体参数错误 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (status === 504) {
      throw new RejectedError({
        reason: 'other',
        retryable: !this.options.isStopping(),
        message: '富媒体上传网关超时 (HTTP 504，未发送群消息)',
        raw,
        cause: params.cause,
      });
    }

    throw new RejectedError({
      reason: 'other',
      retryable: false,
      message: scrubSecrets(
        params.message ??
          `富媒体上传失败 (${errCode !== undefined ? `err_code=${errCode}` : `HTTP ${status ?? '?'}`})`,
        this.options.tokenManager.getSecrets(),
      ),
      raw,
      cause: params.cause,
    });
  }

  private async sendSingleSubMessage(params: {
    readonly groupId: string;
    readonly sub: OutboundSubMessage;
    readonly binding: IdempotencyBindingEntry;
    readonly fileInfo?: string;
    readonly uploadedCacheKey?: string;
    readonly allowMediaCacheRetry?: boolean;
    readonly signal: AbortSignal;
    readonly allowAuthRetry?: boolean;
  }): Promise<SendMessageResult> {
    const allowAuthRetry = params.allowAuthRetry ?? true;
    const allowMediaCacheRetry = params.allowMediaCacheRetry === true;
    const nowMs = this.options.clock.now();
    const { binding, sub } = params;

    const payload: Record<string, unknown> =
      sub.kind === 'text'
        ? {
            msg_type: QQBOT_MSG_TYPE_TEXT,
            content: sub.content,
          }
        : sub.kind === 'markdown'
          ? {
              msg_type: QQBOT_MSG_TYPE_MARKDOWN,
              markdown: { content: sub.markdownContent },
            }
          : {
              msg_type: QQBOT_MSG_TYPE_MEDIA,
              media: { file_info: params.fileInfo },
            };

    if (binding.isPassive && binding.msgId !== undefined && binding.msgSeq !== undefined) {
      if (binding.tokenKind === 'event_id') {
        payload['event_id'] = binding.msgId;
      } else {
        payload['msg_id'] = binding.msgId;
      }
      payload['msg_seq'] = binding.msgSeq;
    }

    if (sub.replyTo !== undefined) {
      const refIdx = this.options.msgIdxMap.getMsgIdx(params.groupId, sub.replyTo, nowMs);
      if (refIdx !== undefined) {
        payload['message_reference'] = { message_id: refIdx };
      }
    }

    this.consumeMessageQpsSlot(nowMs);
    const endpoint = buildQqbotGroupMessagesPath(params.groupId);
    const bodyJson = JSON.stringify(payload);
    const accessToken = await this.options.tokenManager.getValidToken();

    try {
      const res = await this.options.httpClient.requestJsonDetailed('POST', endpoint, {
        accessToken,
        headers: { 'Content-Type': 'application/json' },
        body: bodyJson,
        signal: params.signal,
      });

      const sanitized = sanitizeQqbotResponseData(res.data);
      const errInfo = extractResponseErrorInfo(sanitized);
      if (errInfo.errCode !== undefined) {
        if (
          allowAuthRetry &&
          QQBOT_ERR_REFRESHABLE_AUTH_CODES.has(errInfo.errCode) &&
          !this.options.isStopping()
        ) {
          this.options.tokenManager.invalidate(accessToken);
          await this.options.tokenManager.getValidToken(true);
          return await this.sendSingleSubMessage({ ...params, allowAuthRetry: false });
        }

        if (
          allowMediaCacheRetry &&
          sub.kind === 'image' &&
          QQBOT_ERR_MEDIA_INFO_INVALID_CODES.has(errInfo.errCode) &&
          !this.options.isStopping()
        ) {
          if (params.uploadedCacheKey !== undefined) {
            this.fileInfoCache.delete(params.uploadedCacheKey);
          }
          throw new QqbotMediaCacheStaleError();
        }

        const wasAttemptedBefore = binding.deliveryAttemptCount > 0;
        binding.deliveryAttemptCount += 1;

        return this.handleMessageApiError({
          groupId: params.groupId,
          binding,
          wasAttemptedBefore,
          ...(params.uploadedCacheKey !== undefined
            ? { uploadedCacheKey: params.uploadedCacheKey }
            : {}),
          status: res.status,
          errCode: errInfo.errCode,
          ...(res.retryAfterMs !== undefined ? { retryAfterMs: res.retryAfterMs } : {}),
          body: sanitized,
          ...(errInfo.message !== undefined ? { message: errInfo.message } : {}),
        });
      }

      binding.deliveryAttemptCount += 1;

      if (!isPlainObject(sanitized)) {
        throw new UnknownOutcomeError({
          reason: 'missing_message_id',
          retryable: binding.isPassive && !this.options.isStopping(),
          message: '发送群消息返回非对象响应，无法确认消息 ID',
          raw: sanitized,
        });
      }

      const sentId = asNonEmptyString(sanitized['id']);
      if (sentId === undefined) {
        throw new UnknownOutcomeError({
          reason: 'missing_message_id',
          retryable: binding.isPassive && !this.options.isStopping(),
          message: '发送群消息返回 HTTP 200 但缺失 id 字段',
          raw: sanitized,
        });
      }

      const extInfo = isPlainObject(sanitized['ext_info']) ? sanitized['ext_info'] : undefined;
      const refIdx = extInfo !== undefined ? asNonEmptyString(extInfo['ref_idx']) : undefined;
      const settledAtMs = this.options.clock.now();
      if (refIdx !== undefined) {
        const selfUid = this.options.getSelfUserId?.();
        this.options.msgIdxMap.set(params.groupId, refIdx, sentId, settledAtMs, selfUid);
      }

      const timestamp = parseQqbotTimestampMs(sanitized['timestamp'], settledAtMs);
      return {
        status: 'confirmed',
        messageId: sentId,
        timestamp,
        raw: sanitized,
      };
    } catch (error: unknown) {
      if (error instanceof RejectedError || error instanceof UnknownOutcomeError) {
        throw error;
      }
      if (isAbortError(error) || this.options.isStopping()) {
        binding.deliveryAttemptCount += 1;
        throw new UnknownOutcomeError({
          reason: 'stop_timeout',
          retryable: false,
          message: '发送请求因适配器停止中止，结果未知（不重试）',
          cause: error,
        });
      }
      if (error instanceof QqbotTransportError) {
        binding.deliveryAttemptCount += 1;
        throw new UnknownOutcomeError({
          reason: 'timeout_or_disconnect',
          retryable: binding.isPassive && !this.options.isStopping(),
          message: `发送请求超时或网络连接中断 (${scrubSecrets(error.message, this.options.tokenManager.getSecrets())})`,
          cause: error,
        });
      }
      if (error instanceof QqbotMediaCacheStaleError) {
        throw error;
      }
      if (error instanceof QqbotHttpError) {
        const errCode = error.errCode ?? extractResponseErrorInfo(error.body).errCode;
        if (
          allowAuthRetry &&
          (error.status === 401 ||
            (errCode !== undefined && QQBOT_ERR_REFRESHABLE_AUTH_CODES.has(errCode))) &&
          !this.options.isStopping()
        ) {
          // Gateway rejected auth BEFORE processing msg_id/msg_seq; do NOT increment deliveryAttemptCount.
          this.options.tokenManager.invalidate(accessToken);
          await this.options.tokenManager.getValidToken(true);
          return await this.sendSingleSubMessage({ ...params, allowAuthRetry: false });
        }

        if (
          allowMediaCacheRetry &&
          sub.kind === 'image' &&
          errCode !== undefined &&
          QQBOT_ERR_MEDIA_INFO_INVALID_CODES.has(errCode) &&
          !this.options.isStopping()
        ) {
          if (params.uploadedCacheKey !== undefined) {
            this.fileInfoCache.delete(params.uploadedCacheKey);
          }
          throw new QqbotMediaCacheStaleError();
        }

        const wasAttemptedBefore = binding.deliveryAttemptCount > 0;
        binding.deliveryAttemptCount += 1;

        return this.handleMessageApiError({
          groupId: params.groupId,
          binding,
          wasAttemptedBefore,
          ...(params.uploadedCacheKey !== undefined
            ? { uploadedCacheKey: params.uploadedCacheKey }
            : {}),
          status: error.status,
          ...(errCode !== undefined ? { errCode } : {}),
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          body: error.body,
          message: error.message,
          cause: error,
        });
      }

      binding.deliveryAttemptCount += 1;
      throw new RejectedError({
        reason: 'other',
        retryable: false,
        message: scrubSecrets(
          error instanceof Error ? error.message : String(error),
          this.options.tokenManager.getSecrets(),
        ),
        cause: error,
      });
    }
  }

  private handleMessageApiError(params: {
    readonly groupId: string;
    readonly binding: IdempotencyBindingEntry;
    readonly wasAttemptedBefore: boolean;
    readonly uploadedCacheKey?: string;
    readonly status: number;
    readonly errCode?: number;
    readonly retryAfterMs?: number;
    readonly body?: unknown;
    readonly message?: string;
    readonly cause?: unknown;
  }): SendMessageResult {
    const nowMs = this.options.clock.now();
    const { errCode, status, binding } = params;
    const raw = sanitizeQqbotResponseData(params.body);
    const loggedGroupId = redactGroupIdForLog(
      'qqbot',
      params.groupId,
      this.options.showContent ?? false,
    );

    // 1. 40054005 dedup check
    if (errCode === QQBOT_ERR_DEDUP) {
      if (params.wasAttemptedBefore && binding.isPassive && binding.msgId !== undefined) {
        const dedupId = `dedup:${binding.msgId}:${binding.msgSeq ?? 0}`;
        this.safeWarn(
          `[qqbot][warn] 幂等重试命中 40054005 去重 (group=${loggedGroupId}, msg_seq=${binding.msgSeq ?? '?'})，按已投递确认（无平台消息 ID 与 ref_idx）`,
        );
        return {
          status: 'confirmed',
          messageId: dedupId,
          timestamp: nowMs,
          raw,
        };
      }
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: `首次正常递增发送意外命中消息去重 (err_code=${QQBOT_ERR_DEDUP})`,
        raw,
        cause: params.cause,
      });
    }

    // 2. 304023 / 304024 pending manual audit (neither confirmed nor rejected; no retry, no pause)
    if (errCode !== undefined && QQBOT_ERR_PENDING_AUDIT_CODES.has(errCode)) {
      const traceId = extractTraceId(raw);
      this.safeWarn(
        `[qqbot][warn] 消息进入人工审核待审 (err_code=${errCode}, group=${loggedGroupId}${traceId !== undefined ? `, trace_id=${traceId}` : ''})；不重试、不暂停`,
      );
      throw new UnknownOutcomeError({
        reason: 'pending_manual_audit',
        retryable: false,
        message: `消息已受理等待人工审核 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 3. HTTP 504 timeout -> UnknownOutcomeError (idempotent retry allowed once when passive)
    if (status === 504) {
      throw new UnknownOutcomeError({
        reason: 'timeout_or_disconnect',
        retryable: binding.isPassive && !this.options.isStopping(),
        message: '发送消息返回网关超时 HTTP 504',
        raw,
        cause: params.cause,
      });
    }

    // Evict cached file_info on any non-dedup 4xx / media error for msg_type=7
    if (
      params.uploadedCacheKey !== undefined &&
      errCode !== QQBOT_ERR_DEDUP &&
      ((status >= 400 && status < 500) ||
        (errCode !== undefined &&
          (QQBOT_ERR_MEDIA_INFO_INVALID_CODES.has(errCode) ||
            QQBOT_ERR_RETRYABLE_UPLOAD_CODES.has(errCode) ||
            QQBOT_ERR_INVALID_MESSAGE_CODES.has(errCode))))
    ) {
      this.fileInfoCache.delete(params.uploadedCacheKey);
    }

    // 4. Retryable media transfer / server errors (50055001, 50055006, 40034004)
    // CRITICAL: Only retryable for passive sends carrying (msg_id, msg_seq) dedup protection;
    // proactive sends lack a platform dedup key and MUST NOT retry to prevent duplicate delivery.
    if (errCode !== undefined && QQBOT_ERR_RETRYABLE_UPLOAD_CODES.has(errCode)) {
      if (params.uploadedCacheKey !== undefined) {
        this.fileInfoCache.delete(params.uploadedCacheKey);
      }
      const allowRetry = binding.isPassive && !this.options.isStopping();
      throw new RejectedError({
        reason: 'other',
        retryable: allowRetry,
        message: allowRetry
          ? `富媒体信息转存失败，允许同序号幂等重试 (err_code=${errCode})`
          : `富媒体信息转存失败（主动发送无去重键或适配器已停止，不重试，err_code=${errCode}）`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_RETRYABLE_SERVER_CODES.has(errCode)) {
      const allowRetry = binding.isPassive && !this.options.isStopping();
      throw new RejectedError({
        reason: 'other',
        retryable: allowRetry,
        message: allowRetry
          ? `平台消息发送服务异常，允许同序号幂等重试 (err_code=${errCode})`
          : `平台消息发送服务异常（主动发送无去重键或适配器已停止，不重试，err_code=${errCode}）`,
        raw,
        cause: params.cause,
      });
    }

    // 5. Rate limits
    if (status === 429 || (errCode !== undefined && QQBOT_ERR_RATE_LIMIT_CODES.has(errCode))) {
      throw new RejectedError({
        reason: 'rate_limited',
        retryable: false,
        ...(params.retryAfterMs !== undefined ? { retryAfterMs: params.retryAfterMs } : {}),
        message: `发送触发平台限频 (${errCode !== undefined ? `err_code=${errCode}` : `HTTP ${status}`})`,
        raw,
        cause: params.cause,
      });
    }

    // 6. Risk control / content moderation
    if (errCode !== undefined && QQBOT_ERR_RISK_CONTROL_CODES.has(errCode)) {
      this.safeWarn(
        `[qqbot][warn] 消息发送触发内容违规或安全打击 (err_code=${errCode}, group=${loggedGroupId})`,
      );
      throw new RejectedError({
        reason: 'risk_control',
        retryable: false,
        message: `消息内容违规或触发安全打击 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 7. Muted
    if (errCode !== undefined && QQBOT_ERR_MUTED_CODES.has(errCode)) {
      this.options.onSendabilityChanged(params.groupId, 'muted', `qqbot_err_${errCode}`, nowMs);
      throw new RejectedError({
        reason: 'muted',
        retryable: false,
        message: `机器人在群内被禁言 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 8. Removed / invalid group
    if (errCode !== undefined && QQBOT_ERR_REMOVED_CODES.has(errCode)) {
      this.options.onSendabilityChanged(params.groupId, 'removed', `qqbot_err_${errCode}`, nowMs);
      throw new RejectedError({
        reason: 'removed',
        retryable: false,
        message: `机器人不在群内或群已失效 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 9. Invalid / expired passive token
    if (errCode !== undefined && QQBOT_ERR_INVALID_PASSIVE_TOKEN_CODES.has(errCode)) {
      if (binding.msgId !== undefined) {
        this.options.passiveTokenPool.invalidateToken(params.groupId, binding.msgId);
        this.invalidateBindingsForMsgId(params.groupId, binding.msgId);
      }
      throw new RejectedError({
        reason: 'invalid_passive_token',
        retryable: false,
        message: `被动回复凭证无效、过期或超次 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 10. Proactive message or template capability unsupported
    if (errCode === QQBOT_ERR_PROACTIVE_UNSUPPORTED) {
      if (this.options.autoDowngradeToPassiveOnDenied === true) {
        this.downgradedGroups.set(params.groupId, nowMs + this.downgradeTtlMs);
        this.safeWarn(
          `[qqbot][warn] 群 ${loggedGroupId} 主动消息无权限 (40034105)，已临时降级为 passive-only`,
        );
      }
      throw new RejectedError({
        reason: 'capability_unsupported',
        retryable: false,
        message: `当前群未开启主动消息权限 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }
    if (errCode !== undefined && QQBOT_ERR_CAPABILITY_UNSUPPORTED_CODES.has(errCode)) {
      throw new RejectedError({
        reason: 'capability_unsupported',
        retryable: false,
        message: `当前机器人缺少该消息类型（如 Markdown/模板/ARK）的平台权限 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 11. Unauthorized / auth errors (after 1 refresh retry or fatal code)
    if (
      status === 401 ||
      (errCode !== undefined &&
        (QQBOT_ERR_REFRESHABLE_AUTH_CODES.has(errCode) || QQBOT_ERR_FATAL_AUTH_CODES.has(errCode)))
    ) {
      throw new RejectedError({
        reason: 'unauthorized',
        retryable: false,
        message: `访问令牌无效或应用已被封禁 (${errCode !== undefined ? `err_code=${errCode}` : `HTTP ${status}`})`,
        raw,
        cause: params.cause,
      });
    }

    // 12. Invalid message parameters / length / URL restrictions
    if (errCode !== undefined && QQBOT_ERR_INVALID_MESSAGE_CODES.has(errCode)) {
      throw new RejectedError({
        reason: 'invalid_message',
        retryable: false,
        message: `消息内容或参数不合法 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 13. Bot offline / not connected to gateway
    if (errCode !== undefined && QQBOT_ERR_OFFLINE_GATEWAY_CODES.has(errCode)) {
      this.safeWarn(
        `[qqbot][warn] 发送接口提示机器人离线或未连上网关 (err_code=${errCode})，检查网关连接状态`,
      );
      this.options.onGatewayOfflineError();
      throw new RejectedError({
        reason: 'other',
        retryable: false,
        message: `机器人已下线或未连上网关 (err_code=${errCode})`,
        raw,
        cause: params.cause,
      });
    }

    // 14. Fallback for unlisted err_code or 4xx / 500 -> other, non-retryable
    throw new RejectedError({
      reason: 'other',
      retryable: false,
      message: scrubSecrets(
        params.message ??
          `发送群消息失败 (${errCode !== undefined ? `err_code=${errCode}` : `HTTP ${status}`})`,
        this.options.tokenManager.getSecrets(),
      ),
      raw,
      cause: params.cause,
    });
  }
}
