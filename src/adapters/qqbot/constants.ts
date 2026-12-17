/**
 * Official QQ Bot API base URL.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/api-call-guide.html (read 2026-12-06)
 */
export const DEFAULT_QQBOT_API_BASE_URL = 'https://api.bot.qq.com';

/**
 * Reserved sandbox QQ Bot API base URL.
 */
export const SANDBOX_QQBOT_API_BASE_URL = 'https://sandbox.api.sgroup.qq.com';

/**
 * Official token exchange endpoint (POST JSON { appId, clientSecret }).
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html (read 2026-12-06)
 */
export const QQBOT_ACCESS_TOKEN_PATH = '/app/getAppAccessToken';

/**
 * Official generic WebSocket gateway discovery endpoint (GET with Authorization: QQBot <token>).
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/openapi/wss/url_get.html (read 2026-12-06)
 */
export const QQBOT_GATEWAY_PATH = '/gateway';

/**
 * Strictly read-only HTTP endpoints allowed for probe / gateway discovery.
 */
export const ALLOWED_QQBOT_READONLY_HTTP_CALLS: ReadonlySet<string> = new Set([
  `POST ${QQBOT_ACCESS_TOKEN_PATH}`,
  `GET ${QQBOT_GATEWAY_PATH}`,
]);

/**
 * Official QQ Bot group message & rich-media upload paths.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html (read 2026-12-06)
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html (read 2026-12-06)
 */
export function buildQqbotGroupMessagesPath(groupOpenId: string): string {
  return `/v2/groups/${encodeURIComponent(groupOpenId)}/messages`;
}

export function buildQqbotGroupFilesPath(groupOpenId: string): string {
  return `/v2/groups/${encodeURIComponent(groupOpenId)}/files`;
}

const QQBOT_GROUP_MESSAGES_PATH_PATTERN = /^\/v2\/groups\/([^/?#]+)\/messages$/;
const QQBOT_GROUP_FILES_PATH_PATTERN = /^\/v2\/groups\/([^/?#]+)\/files$/;
const QQBOT_GROUP_OPENID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const QQBOT_MEMBER_OPENID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const QQBOT_FORBIDDEN_AT_ALL_MEMBER_IDS = new Set([
  'all',
  'everyone',
  '全体',
  '全体成员',
  '所有人',
]);

export function isValidQqbotGroupOpenId(value: unknown): value is string {
  return typeof value === 'string' && QQBOT_GROUP_OPENID_PATTERN.test(value);
}

/**
 * Validates that `value` matches an official QQ Bot `member_openid` shape (non-empty
 * alphanumeric/underscore/hyphen up to 128 chars, excluding numeric QQ numbers unless 32-char hex
 * and excluding `@all` tokens).
 */
export function isValidQqbotMemberOpenId(value: unknown): value is string {
  if (typeof value !== 'string' || !QQBOT_MEMBER_OPENID_PATTERN.test(value)) {
    return false;
  }
  if (/^\d+$/.test(value) && value.length !== 32) {
    return false;
  }
  return !QQBOT_FORBIDDEN_AT_ALL_MEMBER_IDS.has(value.trim().toLowerCase());
}

/**
 * Validates HTTP endpoint calls against strict read-only lock or allowlisted outbound group endpoints.
 */
export function isAllowedQqbotHttpCall(
  method: 'GET' | 'POST' | 'DELETE',
  endpointPath: string,
  options: {
    readonly allowSend: boolean;
    readonly allowedGroups?: ReadonlySet<string>;
    readonly allowAllGroups?: boolean;
  },
): boolean {
  const callKey = `${method} ${endpointPath}`;
  if (ALLOWED_QQBOT_READONLY_HTTP_CALLS.has(callKey)) {
    return true;
  }
  if (!options.allowSend || method !== 'POST') {
    return false;
  }
  const msgMatch = QQBOT_GROUP_MESSAGES_PATH_PATTERN.exec(endpointPath);
  const fileMatch = QQBOT_GROUP_FILES_PATH_PATTERN.exec(endpointPath);
  const rawGroupId = msgMatch?.[1] ?? fileMatch?.[1];
  if (rawGroupId === undefined || rawGroupId.length === 0) {
    return false;
  }
  let decodedGroupId: string;
  try {
    decodedGroupId = decodeURIComponent(rawGroupId).trim();
  } catch {
    return false;
  }
  if (decodedGroupId.length === 0) {
    return false;
  }
  if (
    options.allowAllGroups === true &&
    (!isValidQqbotGroupOpenId(decodedGroupId) || decodedGroupId !== rawGroupId)
  ) {
    return false;
  }
  if (options.allowedGroups !== undefined && !options.allowedGroups.has(decodedGroupId)) {
    return false;
  }
  return true;
}

/**
 * Official WebSocket OpCodes.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html (read 2026-12-06)
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html (read 2026-12-06)
 */
export const QQBOT_OP_DISPATCH = 0;
export const QQBOT_OP_HEARTBEAT = 1;
export const QQBOT_OP_IDENTIFY = 2;
export const QQBOT_OP_RESUME = 6;
export const QQBOT_OP_RECONNECT = 7;
export const QQBOT_OP_INVALID_SESSION = 9;
export const QQBOT_OP_HELLO = 10;
export const QQBOT_OP_HEARTBEAT_ACK = 11;

export const ALLOWED_QQBOT_WS_SEND_OPCODES: ReadonlySet<number> = new Set([
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_RESUME,
]);

/**
 * Group & C2C event intent bit (1 << 25 = 33554432).
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html (read 2026-12-06)
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/autogen/event/group_message_create.html (read 2026-12-06)
 */
export const QQBOT_INTENT_GROUP_AND_C2C_EVENT = 1 << 25;

export function formatQqbotIntentsSummary(intents: number): string {
  const names: string[] = [];
  if ((intents & QQBOT_INTENT_GROUP_AND_C2C_EVENT) !== 0) {
    names.push('GROUP_AND_C2C_EVENT(1<<25)');
  }
  const extraBits = intents & ~QQBOT_INTENT_GROUP_AND_C2C_EVENT;
  if (extraBits !== 0) {
    names.push(`EXTRA(0x${extraBits.toString(16)})`);
  }
  if (names.length === 0) {
    return `${intents} (未订阅任何事件)`;
  }
  return `${intents} [${names.join(' + ')}]`;
}

/**
 * Single-connection shard tuple [shard_id, num_shards] = [0, 1].
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html (read 2026-12-06)
 */
export const DEFAULT_QQBOT_SHARD: readonly [number, number] = [0, 1];

/**
 * Access token refresh lead time before expiration (50 seconds, inside the 60s renewal window).
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html (read 2026-12-06)
 */
export const DEFAULT_TOKEN_REFRESH_LEAD_MS = 50_000;
export const DEFAULT_MIN_EXPIRES_IN_SECONDS = 10;
export const DEFAULT_MAX_EXPIRES_IN_SECONDS = 86_400;
export const DEFAULT_MIN_REFRESH_RETRY_MS = 100;
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
export const DEFAULT_FALLBACK_HEARTBEAT_INTERVAL_MS = 45_000;
export const DEFAULT_QQBOT_MAX_MISSED_HEARTBEAT_ACKS = 2;
export const DEFAULT_QQBOT_MAX_CALLBACK_FAILURES = 5;
export const DEFAULT_QQBOT_MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_QQBOT_HTTP_TIMEOUT_MS = 12_000;

/**
 * Clamps timer delays into [minDelayMs, 2^31 - 1] so Node.js setTimeout never overflows
 * into 1ms hot loops and retries always keep a safe floor.
 */
export function clampTimerDelayMs(delayMs: number, minDelayMs = 1): number {
  const safeMin = Math.max(
    1,
    Math.min(MAX_TIMER_DELAY_MS, Number.isFinite(minDelayMs) ? Math.floor(minDelayMs) : 1),
  );
  if (Number.isNaN(delayMs)) {
    return safeMin;
  }
  if (!Number.isFinite(delayMs)) {
    return delayMs > 0 ? MAX_TIMER_DELAY_MS : safeMin;
  }
  return Math.max(safeMin, Math.min(MAX_TIMER_DELAY_MS, Math.floor(delayMs)));
}
export const DEFAULT_QQBOT_MAX_REQUEST_BYTES = 1024 * 1024;
export const DEFAULT_QQBOT_FILE_UPLOAD_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const DEFAULT_QQBOT_BINARY_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
export const DEFAULT_QQBOT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export const QQBOT_MSG_TYPE_TEXT = 0;
export const QQBOT_MSG_TYPE_MARKDOWN = 2;
export const QQBOT_MSG_TYPE_MEDIA = 7;
export const QQBOT_MEDIA_FILE_TYPE_IMAGE = 1;

export const DEFAULT_QQBOT_FILE_INFO_TTL_SAFETY_MARGIN_SECONDS = 15;
export const DEFAULT_QQBOT_FILE_CACHE_MAX_ENTRIES = 500;
export const DEFAULT_QQBOT_IDEMPOTENCY_BINDINGS_MAX = 2_000;
export const DEFAULT_QQBOT_PROACTIVE_BINDING_TTL_MS = 10 * 60 * 1_000;

/**
 * Conservative defaults below official proactive rate limits
 * (official: 30/min unverified or 60/min verified account-wide, 20/min/group, 1000/day/group).
 * Per-group daily proactive cap (`proactivePerGroupDaily`) defaults to `null` (disabled) per the
 * global-only non-rate limit rule; when `sendMode=free`, the official platform still enforces
 * 1000/day/group and rejects over-limit requests without retry while SendScheduler refunds the
 * daily send slot.
 * Source: docs/qqbot-adapter-design.md §C.3 (2026-12-06)
 */
export const DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE = 20;
export const DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE = 10;
export const DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY: number | null = null;
export const DEFAULT_QQBOT_DAY_RESET_OFFSET_MINUTES = 480;
/** Conservative local QPS limit below official 100 QPS endpoint cap. */
export const DEFAULT_QQBOT_PASSIVE_QPS_LIMIT = 50;
export const DEFAULT_QQBOT_DOWNGRADE_TTL_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_QQBOT_FILE_CACHE_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Conservative defaults for `event_id` passive reply tokens (e.g. GROUP_ADD_ROBOT,
 * GROUP_MSG_RECEIVE, INTERACTION_CREATE).
 * [待实测] Exact official TTL and max reply quota per event_id are not yet documented;
 * see docs/qqbot-adapter-design.md §C.1 / §G V7 / §I.5.
 */
export const DEFAULT_QQBOT_EVENT_TOKEN_TTL_MS = 5 * 60 * 1_000;
export const DEFAULT_QQBOT_MAX_EVENT_REPLIES = 1;

/**
 * Conservative inbound parsing limits to prevent quadratic tag scanning and oversized payload memory bloat.
 */
export const DEFAULT_QQBOT_INBOUND_MAX_CONTENT_LENGTH = 8_000;
export const DEFAULT_QQBOT_INBOUND_MAX_ATTACHMENTS = 20;
export const DEFAULT_QQBOT_INBOUND_MAX_MSG_ELEMENTS = 50;
export const DEFAULT_QQBOT_INBOUND_MAX_FACE_EXT_JSON_BYTES = 1_024;

/**
 * Outbound OpenAPI v2 error code classification sets.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_messages.post.html (read 2026-12-06)
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_groups_group_openid_files.post.html (read 2026-12-06)
 * Source: docs/qqbot-adapter-design.md §C.5 (2026-12-06)
 */
export const QQBOT_ERR_DEDUP = 40054005;
export const QQBOT_ERR_RETRYABLE_MEDIA_TRANSFER = 40034004;
export const QQBOT_ERR_PROACTIVE_UNSUPPORTED = 40034105;

export const QQBOT_ERR_MEDIA_INFO_INVALID_CODES: ReadonlySet<number> = new Set([304080]);
export const QQBOT_ERR_RETRYABLE_SERVER_CODES: ReadonlySet<number> = new Set([
  50055001, // 消息发送异常，请稍后重试
  50055006, // ARK消息发送异常，请稍后重试
]);
export const QQBOT_ERR_RETRYABLE_UPLOAD_CODES: ReadonlySet<number> = new Set([
  40034004, 850026, 850027, 40093001,
]);
export const QQBOT_ERR_CAPABILITY_UNSUPPORTED_CODES: ReadonlySet<number> = new Set([
  304004, // 无权限使用该ARK模板
  304036, // 无Markdown模板权限
  304064, // 订阅消息未授权
  40034105, // 主动消息发送失败，无权限
  40034127, // 无markdown模板权限
]);

export const QQBOT_ERR_PENDING_AUDIT_CODES: ReadonlySet<number> = new Set([304023, 304024]);
export const QQBOT_ERR_RATE_LIMIT_CODES: ReadonlySet<number> = new Set([
  40034100, 1100100, 304045, 610012, 610013, 40093002,
]);
export const QQBOT_ERR_RISK_CONTROL_CODES: ReadonlySet<number> = new Set([
  40034006, 304025, 1100101, 1100103, 3300006,
]);
export const QQBOT_ERR_MUTED_CODES: ReadonlySet<number> = new Set([40054002, 850018]);
export const QQBOT_ERR_REMOVED_CODES: ReadonlySet<number> = new Set([
  40034101, 40054003, 1100301, 1100104,
]);
export const QQBOT_ERR_INVALID_PASSIVE_TOKEN_CODES: ReadonlySet<number> = new Set([
  304103, 304026, 304027, 304028, 40034005, 40034024, 40034025, 40034026, 40034027, 40034128,
]);
export const QQBOT_ERR_REFRESHABLE_AUTH_CODES: ReadonlySet<number> = new Set([11241, 11242, 11243]);
export const QQBOT_ERR_FATAL_AUTH_CODES: ReadonlySet<number> = new Set([11251, 11261, 11265]);
export const QQBOT_ERR_INVALID_MESSAGE_CODES: ReadonlySet<number> = new Set([
  10000, 22006, 304061, 304080, 305007, 340069, 40034008, 40034009, 40034010, 40034011, 40034029,
  40034106, 40034108, 40034109, 40034124, 40054007, 40054010, 850019, 850031,
]);
export const QQBOT_ERR_OFFLINE_GATEWAY_CODES: ReadonlySet<number> = new Set([40054016, 304018]);

/**
 * Credential-related error codes documented by getAppAccessToken.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/access-token.html (read 2026-12-06)
 */
export const FATAL_QQBOT_TOKEN_ERROR_CODES: ReadonlySet<number> = new Set([100007, 100016, 10004]);

/**
 * Official WebSocket close code classification.
 * Source: https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/websocket.html (read 2026-12-06)
 */
export type QqbotCloseAction = 'resume' | 'identify' | 'fatal';

export interface QqbotCloseDisposition {
  readonly action: QqbotCloseAction;
  readonly summary: string;
}

const FATAL_CLOSE_DESCRIPTIONS: Readonly<Record<number, string>> = {
  4001: '无效的 opcode（请检查协议实现）',
  4002: '无效的 payload（请检查鉴权或心跳负载）',
  4010: '无效的 shard 分片参数',
  4011: '连接需要处理的 guild 过多，请合理分片',
  4012: '无效的网关版本',
  4013: '无效的 intent 参数',
  4014: 'intent 无权限（请检查开放平台事件订阅权限）',
  4914: '机器人已下架（仅允许连接沙箱环境，请断开连接检查环境）',
  4915: '机器人已封禁（不允许连接，请申请解封后再连接）',
};

const IDENTIFY_CLOSE_DESCRIPTIONS: Readonly<Record<number, string>> = {
  4006: '无效的 session_id（无法继续 Resume，将重新 Identify）',
  4007: 'seq 序号错误（无法继续 Resume，将重新 Identify）',
};

const RESUME_CLOSE_DESCRIPTIONS: Readonly<Record<number, string>> = {
  4008: '发送 payload 过快（将按退避后 Resume 重连）',
  4009: '连接过期（将重连并执行 Resume）',
};

/**
 * Classifies official QQ Bot WebSocket close codes per dev-prepare/event-emit/websocket.html.
 * Unlisted codes (e.g. 1000/1006/custom transport codes) default to 'resume' if a session
 * exists without guessing vendor-specific semantics.
 */
export function classifyQqbotCloseCode(code: number): QqbotCloseDisposition {
  const fatalDesc = FATAL_CLOSE_DESCRIPTIONS[code];
  if (fatalDesc !== undefined) {
    return { action: 'fatal', summary: fatalDesc };
  }
  const identifyDesc = IDENTIFY_CLOSE_DESCRIPTIONS[code];
  if (identifyDesc !== undefined) {
    return { action: 'identify', summary: identifyDesc };
  }
  if (code >= 4900 && code <= 4913) {
    return { action: 'identify', summary: '网关内部错误（将重新 Identify）' };
  }
  const resumeDesc = RESUME_CLOSE_DESCRIPTIONS[code];
  if (resumeDesc !== undefined) {
    return { action: 'resume', summary: resumeDesc };
  }
  return { action: 'resume', summary: '连接关闭' };
}
