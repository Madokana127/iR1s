import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  QqbotAdapter,
  type QqbotFetchFn,
  type QqbotWebSocketFactory,
} from '../adapters/qqbot/index.js';
import {
  SimAdapter,
  SystemClock,
  type SimClock,
  type SimOutputWriter,
} from '../adapters/sim/index.js';
import {
  APP_SLUG,
  DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS,
  redactErrorTextForLog,
  redactGroupIdForLog,
  redactGroupKeyForLog,
  redactNicknameForLog,
  redactOpenIdsInText,
  redactUserIdForLog,
  resolveSecret,
  scrubSecrets,
  truncateTextForLog,
  type AdapterKind,
  type AppConfig,
  type LoggingConfig,
  type LoggingTimestampMode,
} from '../config/index.js';
import type { AdapterEvent, PlatformAdapter, Unsubscribe } from '../core/adapter.js';
import { AdminCommandHandler, parseAdminCommandFromMessage } from '../core/admin.js';
import { BudgetLedger } from '../core/budget.js';
import {
  extractPlainText,
  formatSenderDisplayName,
  type ChatMessage,
  type Platform,
} from '../core/events.js';
import { SpeakGate, type GateRandomSource } from '../core/gate.js';
import { loadPersona, type Persona } from '../core/persona.js';
import {
  createResponderFromConfig,
  type Responder,
  type ResponderTurnRecord,
} from '../core/responder.js';
import { DailySendLedger, SendScheduler } from '../core/send.js';
import { GroupSessionManager, type SessionLogEntry } from '../core/session.js';
import { loadExtensionProviders, type BuiltinProviderFactories } from '../extensions/index.js';
import {
  collectProviderSecrets,
  createLlmClientForSlot,
  resolveSlotProtocolMode,
  type LlmClient,
} from '../llm/index.js';
import {
  InboundMediaCache,
  MediaVisionService,
  StickerLibraryService,
  scrubMediaUrls,
  type MediaCacheLogEntry,
  type MediaDnsLookupFn,
  type StickerSelector,
} from '../media/index.js';
import { MemoryService, type MemoryGroupRef } from '../memory/index.js';
import {
  acquireDataDirLock,
  SqliteStore,
  type DataDirLockHandle,
  type Store,
} from '../store/index.js';
import {
  ToolAuditLogger,
  ToolRegistry,
  createDeepSeekSearchProvider,
  createTavilySearchProvider,
  createTranslateToolProvider,
  createWebSearchToolProvider,
  type SearchProvider,
} from '../tools/index.js';

/** Upper bound for the translate tool's output tokens (keeps one tool call cheap). */
const MAX_TRANSLATE_OUTPUT_TOKENS = 2_048;

/** A single memory job never gets a bigger output budget than this. */
const MEMORY_MAX_OUTPUT_TOKENS_CEILING = 1_024;

export interface MediaRuntimeTestOptions {
  /** @internal Test-only loopback media download allowance. */
  readonly allowLoopbackForTests?: boolean;
  /** @internal Test-only loopback port restriction for redirect tests. */
  readonly allowedLoopbackPortsForTests?: readonly number[];
  /** @internal Test-only DNS lookup override for rebinding tests. */
  readonly dnsLookupForTests?: MediaDnsLookupFn;
}

export interface QqbotRuntimeTestOptions {
  /** @internal Test-only direct AppSecret override. */
  readonly clientSecretForTests?: string;
  /** @internal Test-only API base URL override. */
  readonly unsafeApiBaseUrlForTests?: string;
  /** @internal Test-only loopback gateway allowance override. */
  readonly allowLoopbackGatewayForTests?: boolean;
  /** @internal Test-only fetch implementation. */
  readonly fetchFn?: QqbotFetchFn;
  /** @internal Test-only WebSocket factory. */
  readonly webSocketFactory?: QqbotWebSocketFactory;
}

export interface CreateRuntimeOptions {
  readonly config: AppConfig;
  readonly adapterKind?: AdapterKind;
  readonly adapter?: PlatformAdapter;
  readonly store?: Store;
  readonly llmClient?: LlmClient;
  readonly visionLlmClient?: LlmClient;
  readonly persona?: Persona;
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
  readonly verbose?: boolean;
  readonly showContent?: boolean;
  readonly cwd?: string;
  /** Bot directory used to locate `extensions.yaml`; when absent no extensions are loaded. */
  readonly botDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly simGroupId?: string;
  readonly simBotNickname?: string;
  readonly simScriptPath?: string;
  readonly simIntervalMs?: number;
  readonly simInput?: NodeJS.ReadableStream | null;
  readonly simOutput?: SimOutputWriter;
  readonly simEnableStdin?: boolean;
  readonly includeSimGroupInAllowlist?: boolean;
  readonly showInboundSequence?: boolean;
  readonly logWriter?: (line: string) => void;
  /**
   * Session log observer. Unless `showContent: true` (with `verbose: true`), secrets are
   * scrubbed, IDs (`groupId`, `data.messageId`, `data.triggerMessageId`, `data.userId`, and
   * inline OpenIDs in `detail`/`textPreview`/`plannedTexts`) are abbreviated, and `error`
   * `detail` plus `data.diagnostic` are redacted and truncated to `DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS`
   * (20 code points) via `redactErrorTextForLog` (deliberate privacy trade-off that is lossy for
   * library callers inspecting full error strings).
   */
  readonly onSessionLog?: (entry: SessionLogEntry) => void;
  /**
   * Responder turn observer. Unless `showContent: true` (with `verbose: true`), secrets are
   * scrubbed, `groupId`/`triggerMessageId` are abbreviated, and `diagnostic` (across all outcomes,
   * regardless of `firstOutcome`/`finalOutcome`) plus `violations[].detail` are redacted and
   * truncated to `DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS` (20 code points) via `redactErrorTextForLog`
   * (deliberate privacy trade-off that is lossy for library callers inspecting full diagnostics).
   */
  readonly onResponderLog?: (entry: ResponderTurnRecord) => void;
  readonly onAdminReplySettled?: (event: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly status: 'confirmed' | 'rejected' | 'unknown' | 'skipped';
    readonly persisted: boolean;
  }) => void;
  readonly onAdapterFatalError?: (error: Error) => void;
  /** Optional injected media cache instance (primarily for tests). */
  readonly mediaCache?: InboundMediaCache;
  /** Optional injected tool registry instance (primarily for tests). */
  readonly toolRegistry?: ToolRegistry;
  /** Optional injected search provider adapter (tests; real adapters land in a later block). */
  readonly searchProvider?: SearchProvider;
  /** @internal Test-only overrides for QqbotAdapter wiring in automated offline tests. */
  readonly qqbotTestOptions?: QqbotRuntimeTestOptions;
  /** @internal Test-only overrides for InboundMediaCache wiring in automated offline tests. */
  readonly mediaTestOptions?: MediaRuntimeTestOptions;
}

const GATE_REASON_LABELS: Readonly<Record<string, string>> = {
  direct_mention: '被点名(@/引用)',
  probability_hit: '概率命中',
  probability_miss: '概率未命中',
  debounce_non_mention: '闲聊防抖合并',
  debounce_mention: '点名防抖合并',
  debounce_merged_mention: '同用户点名合并',
  debounce_window_active: '防抖窗口进行中',
  history_backfill: '历史补拉消息',
  self_message: '机器人自身消息',
  not_admitted: '未入库/未接纳',
  duplicate_message: '重复推送跳过',
  blacklisted_user: '黑名单用户',
  known_bot: '已知机器人',
  group_not_allowed: '不在群白名单',
  group_not_sendable: '群已静音或不可发',
  group_rate_limit: '群每分钟频控',
  bot_reply_rate_limit: '对机器人回复频控',
  speaker_reply_loop_limit: '同发言者短时回复熔断',
  mention_quota_exceeded: '点名调用额度超限',
  budget_exhausted: '预算耗尽降级',
  daily_send_limit_reached: '达到全局每日发送上限',
  repetition_suppressed: '短时复读抑制',
  non_mention_disabled: '非点名已关闭',
  no_pending_window: '无待处理窗口',
};

const LOG_LEVEL_RANK: Readonly<Record<LoggingConfig['level'], number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

function scrubLogValue<T>(
  value: T,
  secrets: readonly string[],
  seen: WeakMap<object, unknown> = new WeakMap(),
): T {
  if (typeof value === 'string') {
    return scrubSecrets(value, secrets) as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value) as T;
  }
  if (value instanceof Error) {
    const scrubbedError = {
      name: scrubSecrets(value.name, secrets),
      message: scrubSecrets(value.message, secrets),
    };
    seen.set(value, scrubbedError);
    return scrubbedError as T;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) {
      out.push(scrubLogValue(item, secrets, seen));
    }
    return out as T;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) {
    out[k] = scrubLogValue(v, secrets, seen);
  }
  return out as T;
}

export {
  redactErrorTextForLog,
  redactGroupIdForLog,
  redactGroupKeyForLog,
  redactNicknameForLog,
  redactOpenIdsInText,
  redactUserIdForLog,
  truncateTextForLog,
};

function redactSessionDataForLog(
  platform: Platform,
  data: Readonly<Record<string, unknown>> | undefined,
  showContent: boolean,
): Readonly<Record<string, unknown>> | undefined {
  if (data === undefined || showContent) {
    return data;
  }
  let changed = false;
  const next: Record<string, unknown> = { ...data };
  if (platform !== 'sim') {
    for (const key of ['messageId', 'triggerMessageId', 'userId']) {
      const val = next[key];
      if (typeof val === 'string' && val.length > 0) {
        next[key] = redactUserIdForLog(val);
        changed = true;
      }
    }
    if (typeof next['textPreview'] === 'string') {
      const redactedPreview = redactOpenIdsInText(next['textPreview']);
      if (redactedPreview !== next['textPreview']) {
        next['textPreview'] = redactedPreview;
        changed = true;
      }
    }
    if (Array.isArray(next['plannedTexts'])) {
      next['plannedTexts'] = next['plannedTexts'].map((item: unknown) =>
        typeof item === 'string' ? redactOpenIdsInText(item) : item,
      );
      changed = true;
    }
  }
  if (typeof next['diagnostic'] === 'string') {
    next['diagnostic'] = redactErrorTextForLog(next['diagnostic'], false);
    changed = true;
  }
  return changed ? next : data;
}

function redactResponderRecordForLog(
  entry: ResponderTurnRecord,
  showContent: boolean,
): ResponderTurnRecord {
  if (showContent) {
    return entry;
  }
  const nextGroupId = redactGroupIdForLog(entry.platform, entry.groupId, false);
  const nextTriggerId =
    entry.platform === 'sim' ? entry.triggerMessageId : redactUserIdForLog(entry.triggerMessageId);
  const nextDiagnostic =
    typeof entry.diagnostic === 'string'
      ? redactErrorTextForLog(entry.diagnostic, false)
      : undefined;
  const nextViolations =
    entry.violations !== undefined
      ? entry.violations.map((v) => ({
          ...v,
          detail: redactErrorTextForLog(v.detail, false),
        }))
      : undefined;
  return {
    ...entry,
    groupId: nextGroupId,
    triggerMessageId: nextTriggerId,
    ...(nextDiagnostic !== undefined ? { diagnostic: nextDiagnostic } : {}),
    ...(nextViolations !== undefined ? { violations: nextViolations } : {}),
  };
}

function redactSessionEntryForLog(entry: SessionLogEntry, showContent: boolean): SessionLogEntry {
  if (showContent) {
    return entry;
  }
  const nextGroupId = redactGroupIdForLog(entry.platform, entry.groupId, false);
  const nextDetail =
    entry.kind === 'error'
      ? redactErrorTextForLog(entry.detail, false)
      : entry.platform === 'sim'
        ? entry.detail
        : redactOpenIdsInText(entry.detail);
  const nextData = redactSessionDataForLog(entry.platform, entry.data, false);

  return {
    ...entry,
    groupId: nextGroupId,
    detail: nextDetail,
    ...(nextData !== undefined ? { data: nextData } : {}),
  };
}

const DEFAULT_MAX_IGNORED_GROUPS_LOGGED = 1_000;
const DEFAULT_IGNORED_GROUP_LOG_COOLDOWN_MS = 10 * 60_000;

function getSessionLogLevel(kind: SessionLogEntry['kind']): LoggingConfig['level'] {
  if (kind === 'error') {
    return 'error';
  }
  if (kind === 'warning') {
    return 'warn';
  }
  if (kind === 'tool_call') {
    return 'info';
  }
  return 'debug';
}

function formatJsonLogLine(params: {
  timestamp: number;
  level: LoggingConfig['level'];
  component: string;
  message: string;
  groupId?: string;
  data?: Readonly<Record<string, unknown>>;
}): string {
  return JSON.stringify({
    timestamp: params.timestamp,
    level: params.level,
    component: params.component,
    ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
    message: params.message,
    ...(params.data !== undefined ? { data: params.data } : {}),
  });
}

export function escapeControlCharsForPrettyLog(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => {
    switch (ch) {
      case '\r':
        return '\\r';
      case '\n':
        return '\\n';
      case '\t':
        return '\\t';
      case '\u2028':
        return '\\u2028';
      case '\u2029':
        return '\\u2029';
      default:
        return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
    }
  });
}

export function formatVerboseTimestamp(
  timestampMs: number,
  mode: LoggingTimestampMode,
  baseTimestampMs: number,
  monotonicDeltaMs?: number,
): string {
  if (mode === 'off') {
    return '';
  }
  if (mode === 'relative') {
    const deltaMs = Math.max(0, monotonicDeltaMs ?? timestampMs - baseTimestampMs);
    return `+${(deltaMs / 1_000).toFixed(3)}s`;
  }
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function attachVerboseTimestampPrefix(
  prettyLine: string,
  timestampMs: number,
  mode: LoggingTimestampMode,
  baseTimestampMs: number,
  monotonicDeltaMs?: number,
): string {
  if (mode === 'off' || !prettyLine.startsWith('[verbose]')) {
    return prettyLine;
  }
  const prefix = formatVerboseTimestamp(timestampMs, mode, baseTimestampMs, monotonicDeltaMs);
  return prefix.length > 0 ? `${prefix} ${prettyLine}` : prettyLine;
}

function formatGateReason(reason: string): string {
  return GATE_REASON_LABELS[reason] ?? reason;
}

export function formatVerboseSessionLog(
  entry: SessionLogEntry,
  showContent = false,
): string | null {
  const data = entry.data ?? {};
  const gid = redactGroupIdForLog(entry.platform, entry.groupId, showContent);
  const safeDetail =
    entry.platform === 'sim' || showContent || entry.kind === 'error'
      ? entry.detail
      : redactOpenIdsInText(entry.detail);
  switch (entry.kind) {
    case 'gate_decision': {
      const action = typeof data['action'] === 'string' ? data['action'] : '';
      const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
      const prob = typeof data['probability'] === 'number' ? data['probability'] : undefined;
      const delayMs = typeof data['delayMs'] === 'number' ? data['delayMs'] : undefined;
      const inCooldown = data['inCooldown'] === true;
      const extras: string[] = [];
      if (inCooldown) {
        extras.push('处于冷却期');
      }
      if (prob !== undefined) {
        extras.push(`p=${prob.toFixed(3)}`);
      }
      if (delayMs !== undefined) {
        extras.push(`延迟=${delayMs}ms`);
      }
      const extraText = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      return `[verbose][gate][${gid}] ${action} | 原因=${formatGateReason(reason)}${extraText}`;
    }
    case 'tool_call': {
      const toolName = typeof data['toolName'] === 'string' ? data['toolName'] : 'unknown';
      const status = typeof data['status'] === 'string' ? data['status'] : 'unknown';
      const durationMs = typeof data['durationMs'] === 'number' ? data['durationMs'] : 0;
      const resultBytes = typeof data['resultBytes'] === 'number' ? data['resultBytes'] : 0;
      const round = typeof data['round'] === 'number' ? data['round'] : 0;
      return `[tool_call][${gid}] r${round} ${toolName} status=${status} (${durationMs}ms, ${resultBytes}B)`;
    }
    case 'responder_result': {
      const outcome = typeof data['outcome'] === 'string' ? data['outcome'] : '';
      const retried = data['retried'] === true;
      const firstOutcome =
        typeof data['firstOutcome'] === 'string' ? data['firstOutcome'] : outcome;
      const finalOutcome =
        typeof data['finalOutcome'] === 'string' ? data['finalOutcome'] : outcome;
      const messageCount = typeof data['messageCount'] === 'number' ? data['messageCount'] : 0;
      const silenceReason =
        typeof data['silenceReason'] === 'string' ? data['silenceReason'] : undefined;
      const settledTokens =
        typeof data['settledTokens'] === 'number' ? data['settledTokens'] : undefined;
      const diagnostic = typeof data['diagnostic'] === 'string' ? data['diagnostic'] : undefined;
      const retryNote = retried ? `, 重试:${firstOutcome}->${finalOutcome}` : '';

      if (outcome === 'stay_silent') {
        return `[verbose][responder][${gid}] 结局=保持沉默 (${silenceReason ?? '未说明'}${retryNote}, tokens=${settledTokens ?? '?'})`;
      }
      if (outcome === 'send_messages') {
        const plannedTexts = Array.isArray(data['plannedTexts'])
          ? data['plannedTexts'].filter((item): item is string => typeof item === 'string')
          : [];
        const previewSuffix =
          plannedTexts.length > 0 ? ` | 想说=${JSON.stringify(plannedTexts)}` : '';
        return `[verbose][responder][${gid}] 结局=准备发送 ${messageCount} 条 (tokens=${settledTokens ?? '?'}${retryNote})${previewSuffix}`;
      }
      return `[verbose][responder][${gid}] 结局=${outcome}${retryNote}${diagnostic ? ` | ${diagnostic}` : ''}`;
    }
    case 'typing_scheduled': {
      const idx = typeof data['segmentIndex'] === 'number' ? data['segmentIndex'] + 1 : 1;
      const total = typeof data['totalSegments'] === 'number' ? data['totalSegments'] : 1;
      const delayMs = typeof data['delayMs'] === 'number' ? data['delayMs'] : 0;
      return `[verbose][typing][${gid}] 第 ${idx}/${total} 条打字延迟 ${delayMs}ms`;
    }
    case 'replan_triggered':
      return `[verbose][session][${gid}] 触发重规划 v${entry.planVersion ?? '?'}: ${safeDetail}`;
    case 'plan_invalidated':
      return `[verbose][session][${gid}] 计划失效: ${safeDetail}`;
    case 'segment_failed': {
      const textPreview = typeof data['textPreview'] === 'string' ? data['textPreview'] : '';
      const previewSuffix =
        textPreview.length > 0 ? ` | 未发内容=${JSON.stringify(textPreview)}` : '';
      return `[verbose][send][${gid}] 发送未确认: ${safeDetail}${previewSuffix}`;
    }
    case 'sendability_changed':
      return `[verbose][session][${gid}] ${safeDetail}`;
    case 'warning':
      if (data['reason'] === 'sticker_send_failed') {
        return `[warn][stickers] ${safeDetail}`;
      }
      return `[warn][session][${gid}] ${safeDetail}`;
    case 'error':
      return `[verbose][error][${gid}] ${safeDetail}`;
    default:
      return null;
  }
}

export function createShutdownGuardedMediaStore(inner: Store): {
  readonly store: Store;
  markClosingAndDrain(): Promise<void>;
} {
  let closing = false;
  const inFlight = new Set<Promise<unknown>>();

  const track = <T>(fn: () => Promise<T>, onClosing: () => Promise<T>): Promise<T> => {
    if (closing) {
      return onClosing();
    }
    let op: Promise<T>;
    try {
      op = Promise.resolve(fn());
    } catch (err: unknown) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    inFlight.add(op);
    void op.then(
      () => inFlight.delete(op),
      () => inFlight.delete(op),
    );
    return op;
  };

  const rejectClosing = () => Promise.reject(new Error('Store is closing'));

  const guardedStore: Store = {
    insertMessage: (m) => track(() => inner.insertMessage(m), rejectClosing),
    recallMessage: (p) => track(() => inner.recallMessage(p), rejectClosing),
    updateMessage: (p) => track(() => inner.updateMessage(p), rejectClosing),
    recentMessages: (g, l, p) =>
      track(
        () => inner.recentMessages(g, l, p),
        () => Promise.resolve([]),
      ),
    getMessage: (p) =>
      track(
        () => inner.getMessage(p),
        () => Promise.resolve(null),
      ),
    searchText: (q, o) =>
      track(
        () => inner.searchText(q, o),
        () => Promise.resolve([]),
      ),
    upsertMedia: (m) => track(() => inner.upsertMedia(m), rejectClosing),
    getMedia: (h) =>
      track(
        () => inner.getMedia(h),
        () => Promise.resolve(null),
      ),
    ...(inner.linkMessageMedia !== undefined
      ? {
          linkMessageMedia: (p) =>
            track(
              () => inner.linkMessageMedia!(p),
              () => Promise.resolve(undefined),
            ),
        }
      : {}),
    ...(inner.getMessageMedia !== undefined
      ? {
          getMessageMedia: (p) =>
            track(
              () => inner.getMessageMedia!(p),
              () => Promise.resolve(null),
            ),
        }
      : {}),
    ...(inner.listMessageMedia !== undefined
      ? {
          listMessageMedia: (p) =>
            track(
              () => inner.listMessageMedia!(p),
              () => Promise.resolve([]),
            ),
        }
      : {}),
    ...(inner.deleteMedia !== undefined
      ? {
          deleteMedia: (h) =>
            track(
              () => inner.deleteMedia!(h),
              () => Promise.resolve(false),
            ),
        }
      : {}),
    ...(inner.getMediaAppearanceStats !== undefined
      ? {
          getMediaAppearanceStats: (h, opts) =>
            track(
              () => inner.getMediaAppearanceStats!(h, opts),
              () => Promise.resolve({ appearanceCount: 0, distinctSenderCount: 0 }),
            ),
        }
      : {}),
    ...(inner.upsertSticker !== undefined
      ? { upsertSticker: (s) => track(() => inner.upsertSticker!(s), rejectClosing) }
      : {}),
    ...(inner.enrichStickerMetadata !== undefined
      ? {
          enrichStickerMetadata: (p) => track(() => inner.enrichStickerMetadata!(p), rejectClosing),
        }
      : {}),
    ...(inner.addStickerGroup !== undefined
      ? {
          addStickerGroup: (p) =>
            track(
              () => inner.addStickerGroup!(p),
              () => Promise.resolve(undefined),
            ),
        }
      : {}),
    ...(inner.getSticker !== undefined
      ? {
          getSticker: (h) =>
            track(
              () => inner.getSticker!(h),
              () => Promise.resolve(null),
            ),
        }
      : {}),
    ...(inner.listStickers !== undefined
      ? {
          listStickers: (o) => track(() => inner.listStickers!(o), rejectClosing),
        }
      : {}),
    ...(inner.getStickerLibraryStats !== undefined
      ? {
          getStickerLibraryStats: () => track(() => inner.getStickerLibraryStats!(), rejectClosing),
        }
      : {}),
    ...(inner.deleteStickers !== undefined
      ? {
          deleteStickers: (hs) =>
            track(
              () => inner.deleteStickers!(hs),
              () => Promise.resolve(0),
            ),
        }
      : {}),
    ...(inner.markStickerUsed !== undefined
      ? {
          markStickerUsed: (p) =>
            track(
              () => inner.markStickerUsed!(p),
              () => Promise.resolve(false),
            ),
        }
      : {}),
    ...(inner.isStickerBlocked !== undefined
      ? {
          isStickerBlocked: (h) =>
            track(
              () => inner.isStickerBlocked!(h),
              () => Promise.resolve(false),
            ),
        }
      : {}),
    ...(inner.blockAndRemoveSticker !== undefined
      ? {
          blockAndRemoveSticker: (p) => track(() => inner.blockAndRemoveSticker!(p), rejectClosing),
        }
      : {}),
    getBudgetUsage: (d, g) => track(() => inner.getBudgetUsage(d, g), rejectClosing),
    getBudgetDaySummary: (d) => track(() => inner.getBudgetDaySummary(d), rejectClosing),
    reserveBudget: (p) => track(() => inner.reserveBudget(p), rejectClosing),
    settleBudget: (p) => track(() => inner.settleBudget(p), rejectClosing),
    reconcileStaleBudgetReservations: (p) =>
      track(() => inner.reconcileStaleBudgetReservations(p), rejectClosing),
    ...(inner.getGroupState !== undefined
      ? {
          getGroupState: (p) =>
            track(
              () => inner.getGroupState!(p),
              () => Promise.resolve(null),
            ),
        }
      : {}),
    ...(inner.upsertGroupState !== undefined
      ? { upsertGroupState: (s) => track(() => inner.upsertGroupState!(s), rejectClosing) }
      : {}),
    ...(inner.getDailySendCount !== undefined
      ? {
          getDailySendCount: (d) =>
            track(
              () => inner.getDailySendCount!(d),
              () => Promise.resolve(0),
            ),
        }
      : {}),
    ...(inner.tryConsumeDailySendSlot !== undefined
      ? {
          tryConsumeDailySendSlot: (p) =>
            track(() => inner.tryConsumeDailySendSlot!(p), rejectClosing),
        }
      : {}),
    ...(inner.refundDailySendSlot !== undefined
      ? {
          refundDailySendSlot: (p) =>
            track(
              () => inner.refundDailySendSlot!(p),
              () => Promise.resolve(undefined),
            ),
        }
      : {}),
    ...(inner.recordExtensionApproval !== undefined
      ? {
          recordExtensionApproval: (p) =>
            track(() => inner.recordExtensionApproval!(p), rejectClosing),
        }
      : {}),
    ...(inner.getExtensionApproval !== undefined
      ? {
          getExtensionApproval: (extensionId, manifestHash) =>
            track(
              () => inner.getExtensionApproval!(extensionId, manifestHash),
              () => Promise.resolve(null),
            ),
        }
      : {}),
    ...(inner.listExtensionApprovals !== undefined
      ? {
          listExtensionApprovals: (extensionId) =>
            track(
              () => inner.listExtensionApprovals!(extensionId),
              () => Promise.resolve([]),
            ),
        }
      : {}),
    ...(inner.revokeExtensionApprovals !== undefined
      ? {
          revokeExtensionApprovals: (extensionId) =>
            track(
              () => inner.revokeExtensionApprovals!(extensionId),
              () => Promise.resolve(0),
            ),
        }
      : {}),
    ...(inner.getGroupSummary !== undefined
      ? {
          getGroupSummary: (p) =>
            track(
              () => inner.getGroupSummary!(p),
              () => Promise.resolve(null),
            ),
        }
      : {}),
    ...(inner.upsertGroupSummary !== undefined
      ? { upsertGroupSummary: (p) => track(() => inner.upsertGroupSummary!(p), rejectClosing) }
      : {}),
    ...(inner.listMemberNotes !== undefined
      ? {
          listMemberNotes: (p) =>
            track(
              () => inner.listMemberNotes!(p),
              () => Promise.resolve([]),
            ),
        }
      : {}),
    ...(inner.upsertMemberNote !== undefined
      ? { upsertMemberNote: (p) => track(() => inner.upsertMemberNote!(p), rejectClosing) }
      : {}),
    ...(inner.isMemoryOptedOut !== undefined
      ? {
          isMemoryOptedOut: (p) =>
            track(
              () => inner.isMemoryOptedOut!(p),
              () => Promise.resolve(false),
            ),
        }
      : {}),
    ...(inner.listMemoryOptOuts !== undefined
      ? {
          listMemoryOptOuts: (p) =>
            track(
              () => inner.listMemoryOptOuts!(p),
              () => Promise.resolve([]),
            ),
        }
      : {}),
    ...(inner.forgetMemberMemory !== undefined
      ? { forgetMemberMemory: (p) => track(() => inner.forgetMemberMemory!(p), rejectClosing) }
      : {}),
    ...(inner.rememberMember !== undefined
      ? { rememberMember: (p) => track(() => inner.rememberMember!(p), rejectClosing) }
      : {}),
    ...(inner.clearGroupMemory !== undefined
      ? { clearGroupMemory: (p) => track(() => inner.clearGroupMemory!(p), rejectClosing) }
      : {}),
    ...(inner.pruneExpiredMemberNotes !== undefined
      ? {
          pruneExpiredMemberNotes: (cutoffMs) =>
            track(
              () => inner.pruneExpiredMemberNotes!(cutoffMs),
              () => Promise.resolve(0),
            ),
        }
      : {}),
    ...(inner.addMemoryUsage !== undefined
      ? {
          addMemoryUsage: (hourStart, tokens) =>
            track(() => inner.addMemoryUsage!(hourStart, tokens), rejectClosing),
        }
      : {}),
    ...(inner.getMemoryUsage !== undefined
      ? {
          getMemoryUsage: (hourStart) =>
            track(
              () => inner.getMemoryUsage!(hourStart),
              () => Promise.resolve(0),
            ),
        }
      : {}),
    ...(inner.countMessagesAfter !== undefined
      ? {
          countMessagesAfter: (platform, groupId, afterId, options) =>
            track(
              () => inner.countMessagesAfter!(platform, groupId, afterId, options),
              () => Promise.resolve(0),
            ),
        }
      : {}),
    ...(inner.listMessagesAfter !== undefined
      ? {
          listMessagesAfter: (platform, groupId, afterId, limit) =>
            track(
              () => inner.listMessagesAfter!(platform, groupId, afterId, limit),
              () => Promise.resolve([]),
            ),
        }
      : {}),
    close: () => Promise.resolve(),
  };

  return {
    store: guardedStore,
    async markClosingAndDrain(): Promise<void> {
      closing = true;
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
  };
}

async function resolveSearchApiKey(
  config: AppConfig,
  envForSecrets: NodeJS.ProcessEnv,
  options: Pick<CreateRuntimeOptions, 'cwd' | 'platform' | 'homeDir'>,
): Promise<{ readonly value?: string; readonly error?: string }> {
  const search = config.search;
  if (search === undefined) {
    return {};
  }
  if (search.secretFile !== undefined) {
    try {
      const resolved = await resolveSecret({
        filePath: search.secretFile,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env: envForSecrets,
        ...(options.platform !== undefined ? { platform: options.platform } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        label: '搜索服务 API Key',
      });
      return { value: resolved.value };
    } catch {
      return { error: '无法解析 search.secretFile' };
    }
  }
  if (search.secretEnv !== undefined) {
    const value = envForSecrets[search.secretEnv];
    if (typeof value === 'string' && value.trim().length > 0) {
      return { value };
    }
    return { error: 'search.secretEnv 指向的环境变量未设置或为空' };
  }
  return { error: '缺少搜索服务密钥配置' };
}

export class BotRuntime {
  public readonly config: AppConfig;
  public readonly persona: Persona;
  public readonly adapter: PlatformAdapter;
  public readonly store: Store;
  public readonly llmClient: LlmClient;
  public readonly visionLlmClient: LlmClient;
  public readonly budgetLedger: BudgetLedger;
  public readonly speakGate: SpeakGate;
  public readonly responder: Responder;
  public readonly sendScheduler: SendScheduler;
  public readonly sessionManager: GroupSessionManager;
  public readonly adminHandler: AdminCommandHandler;
  public readonly mediaCache: InboundMediaCache;
  public readonly visionService: MediaVisionService;
  public readonly memoryService: MemoryService | undefined;
  public readonly stickerLibrary: StickerLibraryService;
  public readonly stickerSelector: StickerSelector;
  public readonly toolRegistry: ToolRegistry;
  public readonly allowedGroups: readonly string[];
  public readonly implicitlyAllowedSimGroup: string | null;

  private readonly ownsStore: boolean;
  private readonly shutdownMediaStore: { markClosingAndDrain(): Promise<void> };
  private readonly dataDirLock: DataDirLockHandle | null;
  private readonly secrets: readonly string[];
  private readonly showContent: boolean;
  private readonly effectiveLogLevel: LoggingConfig['level'];
  private readonly logFormat: LoggingConfig['format'];
  private readonly logTimestampMode: LoggingTimestampMode;
  private readonly createdAtMs: number;
  private readonly createdMonotonicMs: number;
  private lastMonotonicMs: number;
  private readonly showInboundSequence: boolean;
  private readonly logWriter: (line: string) => void;
  private readonly onAdminReplySettled: CreateRuntimeOptions['onAdminReplySettled'];
  private readonly clock: SimClock;
  private readonly allowedGroupsSet: ReadonlySet<string>;
  private readonly ignoredGroupsLogged = new Map<string, number>();

  private unsubscribeAdapter: Unsubscribe | null = null;
  private eventQueueTail: Promise<void> = Promise.resolve();
  private started = false;
  private stoppingPromise: Promise<void> | null = null;

  private constructor(params: {
    config: AppConfig;
    persona: Persona;
    adapter: PlatformAdapter;
    store: Store;
    ownsStore: boolean;
    shutdownMediaStore: { markClosingAndDrain(): Promise<void> };
    dataDirLock: DataDirLockHandle | null;
    llmClient: LlmClient;
    visionLlmClient: LlmClient;
    budgetLedger: BudgetLedger;
    speakGate: SpeakGate;
    responder: Responder;
    sendScheduler: SendScheduler;
    sessionManager: GroupSessionManager;
    adminHandler: AdminCommandHandler;
    mediaCache: InboundMediaCache;
    visionService: MediaVisionService;
    memoryService: MemoryService | undefined;
    stickerLibrary: StickerLibraryService;
    toolRegistry: ToolRegistry;
    allowedGroups: readonly string[];
    implicitlyAllowedSimGroup: string | null;
    secrets: readonly string[];
    showContent: boolean;
    effectiveLogLevel: LoggingConfig['level'];
    logFormat: LoggingConfig['format'];
    logTimestampMode: LoggingTimestampMode;
    createdAtMs: number;
    createdMonotonicMs: number;
    showInboundSequence: boolean;
    logWriter: (line: string) => void;
    onAdminReplySettled?: CreateRuntimeOptions['onAdminReplySettled'];
    clock: SimClock;
  }) {
    this.config = params.config;
    this.persona = params.persona;
    this.adapter = params.adapter;
    this.store = params.store;
    this.ownsStore = params.ownsStore;
    this.shutdownMediaStore = params.shutdownMediaStore;
    this.dataDirLock = params.dataDirLock;
    this.llmClient = params.llmClient;
    this.visionLlmClient = params.visionLlmClient;
    this.budgetLedger = params.budgetLedger;
    this.speakGate = params.speakGate;
    this.responder = params.responder;
    this.sendScheduler = params.sendScheduler;
    this.sessionManager = params.sessionManager;
    this.adminHandler = params.adminHandler;
    this.mediaCache = params.mediaCache;
    this.visionService = params.visionService;
    this.memoryService = params.memoryService;
    this.stickerLibrary = params.stickerLibrary;
    this.stickerSelector = params.stickerLibrary.getSelector();
    this.toolRegistry = params.toolRegistry;
    this.allowedGroups = params.allowedGroups;
    this.allowedGroupsSet = new Set(params.allowedGroups);
    this.implicitlyAllowedSimGroup = params.implicitlyAllowedSimGroup;
    this.secrets = params.secrets;
    this.showContent = params.showContent;
    this.effectiveLogLevel = params.effectiveLogLevel;
    this.logFormat = params.logFormat;
    this.logTimestampMode = params.logTimestampMode;
    this.createdAtMs = params.createdAtMs;
    this.createdMonotonicMs = params.createdMonotonicMs;
    this.lastMonotonicMs = params.createdMonotonicMs;
    this.showInboundSequence = params.showInboundSequence;
    this.logWriter = params.logWriter;
    this.onAdminReplySettled = params.onAdminReplySettled;
    this.clock = params.clock;
  }

  static async create(options: CreateRuntimeOptions): Promise<BotRuntime> {
    const config = options.config;
    if (options.simGroupId !== undefined && options.simGroupId.trim().length === 0) {
      throw new Error('simGroupId must not be empty');
    }

    const clock = options.clock ?? new SystemClock();
    const persona = options.persona ?? (await loadPersona({ config }));
    const envForSecrets = options.env ?? process.env;
    const qqbotEnvSecret =
      config.qqbot.secretEnv !== undefined ? envForSecrets[config.qqbot.secretEnv] : undefined;
    let qqbotFileSecret: string | undefined;
    if (
      options.qqbotTestOptions?.clientSecretForTests === undefined &&
      config.qqbot.secretFile !== undefined
    ) {
      try {
        const resolved = await resolveSecret({
          filePath: config.qqbot.secretFile,
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          env: envForSecrets,
          ...(options.platform !== undefined ? { platform: options.platform } : {}),
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          label: 'QQ Bot AppSecret',
        });
        qqbotFileSecret = resolved.value;
      } catch {
        // Leave missing/invalid secretFile reporting to QqbotAdapter.start().
      }
    }
    const searchApiKey = await resolveSearchApiKey(config, envForSecrets, options);
    const searchSecretError = searchApiKey.error;
    const secrets = [
      ...config.llm.providers.flatMap((provider) =>
        collectProviderSecrets(provider.apiKey, provider.headers),
      ),
      ...(searchApiKey.value !== undefined ? [searchApiKey.value] : []),
      ...(typeof qqbotEnvSecret === 'string' && qqbotEnvSecret.length > 0 ? [qqbotEnvSecret] : []),
      ...(typeof qqbotFileSecret === 'string' && qqbotFileSecret.length > 0
        ? [qqbotFileSecret]
        : []),
      ...(options.qqbotTestOptions?.clientSecretForTests !== undefined
        ? [options.qqbotTestOptions.clientSecretForTests]
        : []),
    ];
    const verbose = options.verbose ?? false;
    const showContent = options.showContent ?? false;
    if (showContent && !verbose) {
      throw new Error('showContent 必须与 verbose: true 一起使用');
    }
    const effectiveLogLevel: LoggingConfig['level'] = verbose ? 'debug' : config.logging.level;
    const logFormat = config.logging.format;
    const logTimestampMode = config.logging.timestamp ?? 'time';
    const createdAtMs = clock.now();
    const createdMonotonicMs =
      typeof clock.monotonicNow === 'function' ? clock.monotonicNow() : createdAtMs;
    let lastMonotonicMs = createdMonotonicMs;
    const readMonotonicDeltaMs = (): number => {
      const current =
        typeof clock.monotonicNow === 'function'
          ? clock.monotonicNow()
          : Math.max(lastMonotonicMs, clock.now());
      if (current > lastMonotonicMs) {
        lastMonotonicMs = current;
      }
      return Math.max(0, lastMonotonicMs - createdMonotonicMs);
    };

    const rawLogWriter =
      options.logWriter ??
      ((line: string) => {
        console.log(line);
      });
    const safeLog = (line: string): void => {
      rawLogWriter(scrubSecrets(line, secrets));
    };
    const emitStructuredLog = (params: {
      level: LoggingConfig['level'];
      component: string;
      prettyLine: string;
      jsonMessage?: string;
      groupId?: string;
      data?: Readonly<Record<string, unknown>>;
      timestampMs?: number;
    }): void => {
      if (LOG_LEVEL_RANK[params.level] < LOG_LEVEL_RANK[effectiveLogLevel]) {
        return;
      }
      const ts = params.timestampMs ?? clock.now();
      if (logFormat === 'json') {
        const scrubbedData =
          params.data !== undefined ? scrubLogValue(params.data, secrets) : undefined;
        safeLog(
          formatJsonLogLine({
            timestamp: ts,
            level: params.level,
            component: params.component,
            message: scrubSecrets(params.jsonMessage ?? params.prettyLine, secrets),
            ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
            ...(scrubbedData !== undefined ? { data: scrubbedData } : {}),
          }),
        );
      } else {
        const safePretty = escapeControlCharsForPrettyLog(params.prettyLine);
        const monotonicDeltaMs =
          logTimestampMode === 'relative' ? readMonotonicDeltaMs() : undefined;
        safeLog(
          attachVerboseTimestampPrefix(
            safePretty,
            ts,
            logTimestampMode,
            createdAtMs,
            monotonicDeltaMs,
          ),
        );
      }
    };

    const ownsStore = options.store === undefined;
    let dataDirLock: DataDirLockHandle | null = null;
    let store: Store | null = null;
    try {
      if (options.store !== undefined) {
        store = options.store;
      } else {
        await mkdir(config.store.dataDir, { recursive: true });
        dataDirLock = await acquireDataDirLock(config.store.dataDir);
        if (dataDirLock.staleRecovered) {
          const prevPid =
            dataDirLock.staleOwner?.pid !== undefined
              ? `, 原进程 PID=${dataDirLock.staleOwner.pid}`
              : '';
          emitStructuredLog({
            level: 'warn',
            component: 'lock',
            prettyLine: `[runtime] 检测到陈旧数据目录锁 (${dataDirLock.lockPath}${prevPid})，已自动接管`,
            jsonMessage: '检测到陈旧数据目录锁，已自动接管',
            data: {
              lockPath: dataDirLock.lockPath,
              ...(dataDirLock.staleOwner?.pid !== undefined
                ? { stalePid: dataDirLock.staleOwner.pid }
                : {}),
              ...(dataDirLock.staleOwner?.instanceId !== undefined
                ? { staleInstanceId: dataDirLock.staleOwner.instanceId }
                : {}),
            },
          });
        }
        const dbPath = path.join(config.store.dataDir, `${APP_SLUG}.db`);
        store = await SqliteStore.open({ path: dbPath });
      }
      const llmClient = options.llmClient ?? createLlmClientForSlot(config, 'chat');
      const visionLlmClient =
        options.visionLlmClient ??
        (options.llmClient !== undefined
          ? options.llmClient
          : createLlmClientForSlot(config, 'vision'));
      const stickersDir = path.join(config.store.dataDir, 'stickers');
      const stickerSendEnabled = config.stickers.enabled && config.stickers.send.enabled;
      const qqbotAllowedMediaRoots = stickerSendEnabled
        ? [...new Set([...config.qqbot.allowedMediaRoots, stickersDir])]
        : config.qqbot.allowedMediaRoots;

      const simGroupId =
        options.simGroupId !== undefined ? options.simGroupId.trim() : 'sim-group-1';
      const adapterKind = options.adapterKind ?? config.adapter ?? 'sim';
      const adapter: PlatformAdapter =
        options.adapter ??
        (adapterKind === 'qqbot'
          ? new QqbotAdapter({
              appId: config.qqbot.appId,
              ...(config.qqbot.secretEnv !== undefined
                ? { secretEnv: config.qqbot.secretEnv }
                : {}),
              ...(config.qqbot.secretFile !== undefined
                ? { secretFile: config.qqbot.secretFile }
                : {}),
              intents: config.qqbot.intents,
              sandbox: config.qqbot.sandbox,
              allowSend: config.qqbot.allowSend,
              allowedGroups: config.groups.allowlist,
              readAllMessages: config.qqbot.readAllMessages,
              sendMode: config.qqbot.sendMode,
              maxPassiveRepliesPerMsg: config.qqbot.maxPassiveRepliesPerMsg,
              eventTokenTtlMs: config.qqbot.eventTokenTtlMs,
              maxEventReplies: config.qqbot.maxEventReplies,
              inboundLimits: {
                maxContentLength: config.qqbot.inboundMaxContentLength,
                maxAttachments: config.qqbot.inboundMaxAttachments,
                maxMsgElements: config.qqbot.inboundMaxMsgElements,
                maxFaceExtJsonBytes: config.qqbot.inboundMaxFaceExtJsonBytes,
              },
              allowedMediaRoots: qqbotAllowedMediaRoots,
              proactiveAccountPerMinute: config.qqbot.proactiveAccountPerMinute,
              proactiveGroupPerMinute: config.qqbot.proactiveGroupPerMinute,
              proactivePerGroupDaily: config.qqbot.proactivePerGroupDaily,
              dayResetOffsetMinutes: config.budget.dayResetOffsetMinutes,
              stopTimeoutMs: config.behavior.stopTimeoutMs,
              showContent,
              ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
              ...(options.env !== undefined ? { env: options.env } : {}),
              ...(options.platform !== undefined ? { platform: options.platform } : {}),
              ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
              clock,
              ...(options.random !== undefined ? { random: options.random } : {}),
              ...(options.qqbotTestOptions?.clientSecretForTests !== undefined
                ? { clientSecretForTests: options.qqbotTestOptions.clientSecretForTests }
                : {}),
              ...(options.qqbotTestOptions?.unsafeApiBaseUrlForTests !== undefined
                ? { unsafeApiBaseUrlForTests: options.qqbotTestOptions.unsafeApiBaseUrlForTests }
                : {}),
              ...(options.qqbotTestOptions?.allowLoopbackGatewayForTests !== undefined
                ? {
                    allowLoopbackGatewayForTests:
                      options.qqbotTestOptions.allowLoopbackGatewayForTests,
                  }
                : {}),
              ...(options.qqbotTestOptions?.fetchFn !== undefined
                ? { fetchFn: options.qqbotTestOptions.fetchFn }
                : {}),
              ...(options.qqbotTestOptions?.webSocketFactory !== undefined
                ? { webSocketFactory: options.qqbotTestOptions.webSocketFactory }
                : {}),
              info: (line) => {
                emitStructuredLog({
                  level: 'info',
                  component: 'qqbot',
                  prettyLine: line,
                  jsonMessage: line,
                });
              },
              errorOut: (line) => {
                emitStructuredLog({
                  level: 'error',
                  component: 'qqbot',
                  prettyLine: line,
                  jsonMessage: line,
                });
              },
              ...(options.onAdapterFatalError !== undefined
                ? { onFatalError: options.onAdapterFatalError }
                : {}),
            })
          : (() => {
              const customSimName = options.simBotNickname?.trim();
              const simDisplayName =
                customSimName !== undefined && customSimName.length > 0
                  ? customSimName
                  : persona.name;
              return new SimAdapter({
                groupId: simGroupId,
                botNickname: simDisplayName,
                extraBotMentions: [
                  ...new Set([persona.name, simDisplayName, ...config.behavior.aliases]),
                ],
                showMessageIndex: options.showInboundSequence ?? false,
                clock,
                enableStdin: options.simEnableStdin ?? options.simScriptPath === undefined,
                ...(options.simInput !== undefined ? { input: options.simInput } : {}),
                ...(options.simOutput !== undefined ? { output: options.simOutput } : {}),
                ...(options.simScriptPath !== undefined
                  ? { scriptPath: options.simScriptPath }
                  : {}),
                ...(options.simIntervalMs !== undefined
                  ? { defaultIntervalMs: options.simIntervalMs }
                  : {}),
                onError: (err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  emitStructuredLog({
                    level: 'error',
                    component: 'adapter',
                    prettyLine: `[runtime] 适配器错误: ${msg}`,
                    jsonMessage: msg,
                  });
                },
              });
            })());

      let allowedGroups = [...new Set(config.groups.allowlist)];
      let implicitlyAllowedSimGroup: string | null = null;
      if (
        options.includeSimGroupInAllowlist === true &&
        adapter.platform === 'sim' &&
        !allowedGroups.includes(simGroupId)
      ) {
        allowedGroups = [...allowedGroups, simGroupId];
        implicitlyAllowedSimGroup = simGroupId;
      }
      const allowedGroupsSet = new Set(allowedGroups);

      const onBudgetWarning = (warning: {
        readonly kind: string;
        readonly detail: string;
        readonly data?: Readonly<Record<string, unknown>>;
      }): void => {
        const rawGroupKey = warning.data?.['groupKey'];
        const safeGroupKey =
          typeof rawGroupKey === 'string'
            ? redactGroupKeyForLog(rawGroupKey, showContent)
            : undefined;
        let safeDetail = scrubSecrets(
          showContent ? warning.detail : redactOpenIdsInText(warning.detail),
          secrets,
        );
        if (
          !showContent &&
          typeof rawGroupKey === 'string' &&
          safeGroupKey !== undefined &&
          rawGroupKey.length > 0 &&
          safeGroupKey !== rawGroupKey
        ) {
          safeDetail = safeDetail.split(rawGroupKey).join(safeGroupKey);
        }
        let safeData =
          warning.data !== undefined ? scrubLogValue(warning.data, secrets) : undefined;
        if (
          safeData !== undefined &&
          !showContent &&
          typeof rawGroupKey === 'string' &&
          safeGroupKey !== undefined &&
          safeGroupKey !== rawGroupKey
        ) {
          safeData = { ...safeData, groupKey: safeGroupKey };
        }
        emitStructuredLog({
          level: 'warn',
          component: 'budget',
          prettyLine: `[runtime][budget] ${safeDetail}`,
          jsonMessage: safeDetail,
          ...(safeData !== undefined ? { data: safeData } : {}),
        });
      };

      const budgetLedger = new BudgetLedger({
        config: config.budget,
        store,
        clock,
        ...(dataDirLock !== null ? { instanceId: dataDirLock.instanceId } : {}),
        onWarning: onBudgetWarning,
      });

      const reconciled = await budgetLedger.reconcileStaleReservations();
      if (reconciled.reconciledCount > 0) {
        emitStructuredLog({
          level: 'info',
          component: 'budget',
          prettyLine: `[runtime] 启动对账结算了 ${reconciled.reconciledCount} 条陈旧预算预留（共 ${reconciled.settledTokens} tokens）`,
          data: {
            reconciledCount: reconciled.reconciledCount,
            settledTokens: reconciled.settledTokens,
            reservationIds: reconciled.reservationIds,
          },
        });
      }

      const speakGate = new SpeakGate({
        selfUserId: () => adapter.selfUserId,
        behavior: config.behavior,
        allowedGroups,
        store,
        clock,
        ...(options.random !== undefined ? { random: options.random } : {}),
      });

      const toolAuditLogger =
        options.toolRegistry === undefined
          ? new ToolAuditLogger({
              filePath: path.join(config.store.dataDir, 'tool-audit.jsonl'),
              secrets,
              clock,
              onError: (err) => {
                emitStructuredLog({
                  level: 'warn',
                  component: 'tools',
                  prettyLine: `[runtime][tools] 工具审计写入失败: ${err.message}`,
                  jsonMessage: `工具审计写入失败: ${err.message}`,
                });
              },
            })
          : undefined;
      const toolRegistry =
        options.toolRegistry ??
        new ToolRegistry({
          config: config.tools,
          clock,
          dayResetOffsetMinutes: config.budget.dayResetOffsetMinutes,
          secrets,
          ...(toolAuditLogger !== undefined ? { auditLogger: toolAuditLogger } : {}),
        });
      if (config.tools.enabled && resolveSlotProtocolMode(config, 'chat') === 'json') {
        emitStructuredLog({
          level: 'warn',
          component: 'tools',
          prettyLine:
            '[runtime][tools] tools.enabled=true，但 chat 槽位当前为 json 协议模式，第一阶段不开放信息类工具',
          jsonMessage:
            'tools.enabled=true，但 chat 槽位当前为 json 协议模式，第一阶段不开放信息类工具',
          data: { protocolMode: 'json', toolsEnabled: true },
        });
      }

      // Late-bound: the memory service is created after the responder (it needs the adapter's
      // final group list), and the provider must exist from the first turn.
      let memoryServiceRef: MemoryService | undefined = undefined;

      const scrubbedResponderLog = options.onResponderLog;
      const responder = createResponderFromConfig({
        config,
        llmClient,
        budgetLedger,
        clock,
        persona,
        secrets,
        toolRegistry,
        ...(config.memory.enabled
          ? {
              memoryProvider: (request) =>
                memoryServiceRef?.getInjection(request) ?? Promise.resolve(undefined),
            }
          : {}),
        ...(scrubbedResponderLog !== undefined
          ? {
              onLog: (entry: ResponderTurnRecord) => {
                scrubbedResponderLog(
                  redactResponderRecordForLog(scrubLogValue(entry, secrets), showContent),
                );
              },
            }
          : {}),
      });

      const dailySendLedger = new DailySendLedger({
        store,
        limit: config.send.dailyMaxMessages,
        dayResetOffsetMinutes: config.budget.dayResetOffsetMinutes,
        clock,
        onExhausted: (ev) => {
          const loggedGroupId =
            ev.groupId !== undefined
              ? redactGroupIdForLog(ev.platform ?? adapter.platform, ev.groupId, showContent)
              : undefined;
          emitStructuredLog({
            level: 'warn',
            component: 'send',
            prettyLine: `[runtime][send] 已达到全局每日发送条数上限 (${ev.sentCount}/${ev.limit} 条，dayKey=${ev.dayKey})，今日停止模型调用与发送`,
            jsonMessage: `已达到全局每日发送条数上限 (${ev.sentCount}/${ev.limit} 条，dayKey=${ev.dayKey})`,
            ...(loggedGroupId !== undefined ? { groupId: loggedGroupId } : {}),
            data: { dayKey: ev.dayKey, sentCount: ev.sentCount, limit: ev.limit },
          });
        },
      });

      const sendScheduler = new SendScheduler({
        adapter,
        config: config.send,
        clock,
        dailySendLedger,
      });

      const localMediaBaseDir =
        options.cwd ??
        (options.simScriptPath !== undefined
          ? path.dirname(path.resolve(options.simScriptPath))
          : process.cwd());

      const shutdownMediaStore = createShutdownGuardedMediaStore(store);

      if (options.botDir !== undefined && config.tools.enabled) {
        const hostSecretEnvNames = [
          ...config.llm.providers.flatMap((provider) =>
            typeof provider.apiKeyEnv === 'string' && provider.apiKeyEnv.length > 0
              ? [provider.apiKeyEnv]
              : [],
          ),
          ...(typeof config.qqbot.secretEnv === 'string' && config.qqbot.secretEnv.length > 0
            ? [config.qqbot.secretEnv]
            : []),
          ...(typeof config.search?.secretEnv === 'string' && config.search.secretEnv.length > 0
            ? [config.search.secretEnv]
            : []),
        ];
        const emitToolsLog = (
          level: LoggingConfig['level'],
          message: string,
          event?: string,
        ): void => {
          emitStructuredLog({
            level,
            component: 'tools',
            prettyLine: `[runtime][tools] ${message}`,
            jsonMessage: message,
            ...(event !== undefined ? { data: { event } } : {}),
          });
        };

        const builtinProviders: BuiltinProviderFactories = {
          'web-search': () => {
            const search = config.search;
            if (search === undefined) {
              return { kind: 'unavailable', reason: '未配置 search 配置节' };
            }
            if (searchSecretError !== undefined) {
              emitToolsLog(
                'warn',
                `搜索工具不可用: ${searchSecretError}`,
                'search_secret_unavailable',
              );
              return { kind: 'unavailable', reason: searchSecretError };
            }
            const searchApiKeyValue = searchApiKey.value;
            const searchProvider =
              options.searchProvider ??
              (searchApiKeyValue === undefined
                ? undefined
                : search.provider === 'tavily'
                  ? createTavilySearchProvider({ apiKey: searchApiKeyValue })
                  : search.provider === 'deepseek'
                    ? createDeepSeekSearchProvider({
                        apiKey: searchApiKeyValue,
                        budgetLedger,
                        ...(search.model !== undefined ? { model: search.model } : {}),
                        onLog: (entry) => {
                          emitToolsLog(entry.level, entry.message, `deepseek_${entry.event}`);
                        },
                      })
                    : undefined);
            if (searchProvider === undefined) {
              return {
                kind: 'unavailable',
                reason: `${search.provider} 搜索服务商适配尚未实现`,
              };
            }
            return {
              kind: 'available',
              provider: createWebSearchToolProvider({
                searchProvider,
                maxResults: search.maxResults,
                dailyMaxCalls: search.dailyMaxCalls,
                clock,
                dayResetOffsetMinutes: config.budget.dayResetOffsetMinutes,
              }),
            };
          },
          translate: () => {
            const translateSlot = config.llm.slots.translate;
            const maxOutputTokens = Math.min(
              translateSlot !== undefined
                ? translateSlot.maxOutputTokens
                : config.llm.slots.chat.maxOutputTokens,
              MAX_TRANSLATE_OUTPUT_TOKENS,
            );
            // Without a dedicated translate slot we reuse the chat client instance.
            const translateClient =
              translateSlot !== undefined ? createLlmClientForSlot(config, 'translate') : llmClient;
            return {
              kind: 'available',
              provider: createTranslateToolProvider({
                llmClient: translateClient,
                budgetLedger,
                maxOutputTokens,
                onLog: (entry) => {
                  emitToolsLog(entry.level, entry.message, `translate_${entry.event}`);
                },
              }),
            };
          },
        };

        await loadExtensionProviders({
          botDir: options.botDir,
          dataDir: config.store.dataDir,
          platform: adapter.platform,
          registry: toolRegistry,
          store: shutdownMediaStore.store,
          knownSecrets: secrets,
          hostSecretEnvNames,
          clock,
          builtinProviders,
          onLog: (entry) => {
            emitToolsLog(entry.level, entry.message);
          },
        });
      }

      const emitMediaLog = (entry: MediaCacheLogEntry): void => {
        const safeMsg = scrubSecrets(scrubMediaUrls(entry.message), secrets);
        const safeData = entry.data !== undefined ? scrubLogValue(entry.data, secrets) : undefined;
        const groupPrefix = entry.groupId !== undefined ? `[${entry.groupId}] ` : '';
        emitStructuredLog({
          level: entry.level,
          component: 'media',
          prettyLine: `[media]${groupPrefix} ${safeMsg}`.replace('] [', ']['),
          jsonMessage: safeMsg,
          ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
          ...(safeData !== undefined ? { data: safeData } : {}),
        });
      };

      const mediaCache =
        options.mediaCache ??
        new InboundMediaCache({
          mediaDir: path.join(config.store.dataDir, 'media'),
          config: config.media,
          store: shutdownMediaStore.store,
          clock,
          localBaseDir: localMediaBaseDir,
          showContent,
          ...(options.mediaTestOptions?.allowLoopbackForTests !== undefined
            ? { allowLoopbackForTests: options.mediaTestOptions.allowLoopbackForTests }
            : {}),
          ...(options.mediaTestOptions?.allowedLoopbackPortsForTests !== undefined
            ? {
                allowedLoopbackPortsForTests: options.mediaTestOptions.allowedLoopbackPortsForTests,
              }
            : {}),
          ...(options.mediaTestOptions?.dnsLookupForTests !== undefined
            ? { dnsLookupForTests: options.mediaTestOptions.dnsLookupForTests }
            : {}),
          onLog: emitMediaLog,
        });

      const visionBudgetLedger = new BudgetLedger({
        config: config.budget,
        store: shutdownMediaStore.store,
        clock,
        instanceId: budgetLedger.instanceId,
        onWarning: onBudgetWarning,
      });

      const visionService = new MediaVisionService({
        mediaCache,
        llmClient: visionLlmClient,
        visionSlotMaxOutputTokens: config.llm.slots.vision.maxOutputTokens,
        config: config.media.vision,
        enableStickerClassification: config.stickers.enabled,
        store: shutdownMediaStore.store,
        budgetLedger: visionBudgetLedger,
        clock,
        secrets,
        onLog: emitMediaLog,
      });

      const memoryService = !config.memory.enabled
        ? undefined
        : (() => {
            const memorySlot = config.llm.slots.memory;
            const memoryLlmClient =
              memorySlot !== undefined ? createLlmClientForSlot(config, 'memory') : llmClient;
            // The caller passes min(slot maxOutputTokens, 1024) so one job stays cheap.
            const memoryMaxOutputTokens = Math.min(
              memorySlot?.maxOutputTokens ?? config.llm.slots.chat.maxOutputTokens,
              MEMORY_MAX_OUTPUT_TOKENS_CEILING,
            );
            const memoryGroups: MemoryGroupRef[] = allowedGroups.map((groupId) => ({
              platform: adapter.platform,
              groupId,
            }));
            return new MemoryService({
              config: config.memory,
              store: shutdownMediaStore.store,
              llmClient: memoryLlmClient,
              budgetLedger,
              clock,
              groups: memoryGroups,
              maxOutputTokens: memoryMaxOutputTokens,
              secrets,
              onLog: (entry) => {
                const safeGroupId =
                  entry.groupId !== undefined
                    ? redactGroupIdForLog(
                        entry.platform ?? adapter.platform,
                        entry.groupId,
                        showContent,
                      )
                    : undefined;
                emitStructuredLog({
                  level: entry.level,
                  component: 'memory',
                  prettyLine:
                    safeGroupId !== undefined
                      ? `[memory][${safeGroupId}] ${entry.message}`
                      : `[memory] ${entry.message}`,
                  jsonMessage: entry.message,
                  ...(safeGroupId !== undefined ? { groupId: safeGroupId } : {}),
                });
              },
            });
          })();

      memoryServiceRef = memoryService;

      const stickerLibrary = new StickerLibraryService({
        stickersDir,
        config: config.stickers,
        store: shutdownMediaStore.store,
        mediaCache,
        visionService,
        allowedGroups,
        knownBotIds: config.behavior.knownBotIds,
        selfUserId: () => adapter.selfUserId,
        clock,
        ...(options.random !== undefined ? { random: options.random } : {}),
        showContent,
        onLog: emitMediaLog,
      });

      const scrubbedSessionLog = options.onSessionLog;
      const sessionManager = new GroupSessionManager({
        adapter,
        botNickname: persona.name,
        store,
        speakGate,
        responder,
        sendScheduler,
        budgetLedger,
        dailySendLedger,
        behavior: config.behavior,
        humanize: config.humanize,
        allowedGroups,
        clock,
        ...(options.random !== undefined ? { random: options.random } : {}),
        resolveMediaDescriptionsForTurn: ({ platform, groupId, messages, signal }) =>
          visionService.prepareDescriptionsForMessages({
            platform,
            groupId,
            messages,
            signal,
          }),
        stickerSelector: stickerLibrary.getSelector(),
        stickersConfig: config.stickers,
        isReadOnlyDryRun: adapter.platform === 'qqbot' && !config.qqbot.allowSend,
        degradeFixedReplyEnabled: config.budget.degradeAction === 'fixed_reply',
        onLog: (entry) => {
          const safeEntry = scrubLogValue(entry, secrets);
          const logEntry = redactSessionEntryForLog(safeEntry, showContent);
          scrubbedSessionLog?.(logEntry);
          const entryLevel = getSessionLogLevel(safeEntry.kind);
          if (LOG_LEVEL_RANK[entryLevel] < LOG_LEVEL_RANK[effectiveLogLevel]) {
            return;
          }
          const omitGroupId =
            logEntry.kind === 'warning' && logEntry.data?.['reason'] === 'sticker_send_failed';
          const loggedGroupId = omitGroupId
            ? undefined
            : redactGroupIdForLog(logEntry.platform, logEntry.groupId, showContent);
          const loggedData = redactSessionDataForLog(logEntry.platform, logEntry.data, showContent);
          const loggedDetail =
            logEntry.platform === 'sim' || showContent || logEntry.kind === 'error'
              ? logEntry.detail
              : redactOpenIdsInText(logEntry.detail);
          const line = formatVerboseSessionLog(logEntry, showContent);
          if (line !== null) {
            emitStructuredLog({
              level: entryLevel,
              component: omitGroupId ? 'stickers' : logEntry.kind,
              prettyLine: line,
              jsonMessage: loggedDetail,
              ...(loggedGroupId !== undefined ? { groupId: loggedGroupId } : {}),
              timestampMs: logEntry.timestamp,
              ...(loggedData !== undefined ? { data: loggedData } : {}),
            });
          } else if (logFormat === 'json') {
            emitStructuredLog({
              level: entryLevel,
              component: omitGroupId ? 'stickers' : logEntry.kind,
              prettyLine: loggedDetail,
              jsonMessage: loggedDetail,
              ...(loggedGroupId !== undefined ? { groupId: loggedGroupId } : {}),
              timestampMs: logEntry.timestamp,
              ...(loggedData !== undefined ? { data: loggedData } : {}),
            });
          }
        },
      });

      const adminHandler = new AdminCommandHandler({
        adminConfig: config.admin,
        budgetLedger,
        getSession: (groupId) => sessionManager.getOrCreateSession(groupId),
        selfUserId: () => adapter.selfUserId,
        isGroupAllowed: (groupId) => allowedGroupsSet.has(groupId),
        knownBotIds: config.behavior.knownBotIds,
        clock,
        ...(memoryService !== undefined
          ? {
              memory: {
                profilesEnabled: config.memory.profiles.enabled,
                forgetMember: (platform, groupId, userId) =>
                  memoryService.forgetMember(platform, groupId, userId),
                rememberMember: (platform, groupId, userId) =>
                  memoryService.rememberMember(platform, groupId, userId),
                clearGroup: (platform, groupId) => memoryService.clearGroup(platform, groupId),
                getCommandStatus: (statusParams) => memoryService.getCommandStatus(statusParams),
              },
            }
          : {}),
      });

      return new BotRuntime({
        config,
        persona,
        adapter,
        store,
        ownsStore,
        shutdownMediaStore,
        dataDirLock,
        llmClient,
        visionLlmClient,
        budgetLedger,
        speakGate,
        responder,
        sendScheduler,
        sessionManager,
        adminHandler,
        mediaCache,
        visionService,
        memoryService,
        stickerLibrary,
        toolRegistry,
        allowedGroups,
        implicitlyAllowedSimGroup,
        secrets,
        showContent,
        effectiveLogLevel,
        logFormat,
        logTimestampMode,
        createdAtMs,
        createdMonotonicMs,
        showInboundSequence: options.showInboundSequence ?? false,
        logWriter: safeLog,
        ...(options.onAdminReplySettled !== undefined
          ? { onAdminReplySettled: options.onAdminReplySettled }
          : {}),
        clock,
      });
    } catch (error) {
      if (ownsStore && store !== null) {
        await store.close().catch(() => undefined);
      }
      if (dataDirLock !== null) {
        await dataDirLock.release().catch(() => undefined);
      }
      throw error;
    }
  }

  async start(): Promise<void> {
    if (this.stoppingPromise !== null) {
      throw new Error('BotRuntime is already stopping or stopped');
    }
    if (this.started) {
      return;
    }
    this.started = true;

    this.visionService.start();
    this.memoryService?.start();
    await this.stickerLibrary.start();
    await this.mediaCache.start();
    this.unsubscribeAdapter = this.adapter.onEvent((event) => {
      this.enqueueEvent(event);
    });
    await this.adapter.start();
  }

  async flushEvents(): Promise<void> {
    await this.eventQueueTail;
    await this.sessionManager.flushAll();
  }

  async waitForSessionsIdle(): Promise<void> {
    while (true) {
      await this.eventQueueTail;
      await this.sessionManager.waitForAllIdle();
      // Re-check queueTail in case idle transition queued a follow-up mention or task.
      const snapshotBefore = this.eventQueueTail;
      await snapshotBefore;
      if (
        this.eventQueueTail === snapshotBefore &&
        this.sessionManager.listSessions().every((s) => {
          const st = s.getState();
          return st === 'idle' || st === 'cooldown' || st === 'stopped';
        })
      ) {
        break;
      }
    }
  }

  private shouldEmitLog(level: LoggingConfig['level']): boolean {
    return LOG_LEVEL_RANK[level] >= LOG_LEVEL_RANK[this.effectiveLogLevel];
  }

  private readMonotonicDeltaMs(): number {
    const current =
      typeof this.clock.monotonicNow === 'function'
        ? this.clock.monotonicNow()
        : Math.max(this.lastMonotonicMs, this.clock.now());
    if (current > this.lastMonotonicMs) {
      this.lastMonotonicMs = current;
    }
    return Math.max(0, this.lastMonotonicMs - this.createdMonotonicMs);
  }

  private emitLog(params: {
    level: LoggingConfig['level'];
    component: string;
    prettyLine: string;
    jsonMessage?: string;
    groupId?: string;
    data?: Readonly<Record<string, unknown>>;
    timestampMs?: number;
  }): void {
    if (!this.shouldEmitLog(params.level)) {
      return;
    }
    const ts = params.timestampMs ?? this.clock.now();
    if (this.logFormat === 'json') {
      const scrubbedData =
        params.data !== undefined ? scrubLogValue(params.data, this.secrets) : undefined;
      this.logWriter(
        formatJsonLogLine({
          timestamp: ts,
          level: params.level,
          component: params.component,
          message: scrubSecrets(params.jsonMessage ?? params.prettyLine, this.secrets),
          ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
          ...(scrubbedData !== undefined ? { data: scrubbedData } : {}),
        }),
      );
    } else {
      const safePretty = escapeControlCharsForPrettyLog(params.prettyLine);
      const monotonicDeltaMs =
        this.logTimestampMode === 'relative' ? this.readMonotonicDeltaMs() : undefined;
      this.logWriter(
        attachVerboseTimestampPrefix(
          safePretty,
          ts,
          this.logTimestampMode,
          this.createdAtMs,
          monotonicDeltaMs,
        ),
      );
    }
  }

  async stop(): Promise<void> {
    if (this.stoppingPromise !== null) {
      return this.stoppingPromise;
    }

    this.stoppingPromise = (async () => {
      if (this.unsubscribeAdapter !== null) {
        this.unsubscribeAdapter();
        this.unsubscribeAdapter = null;
      }

      const timeoutMs = Math.max(100, this.config.behavior.runtimeStopTimeoutMs);
      const timerCtrl = new AbortController();
      let timedOut = false;

      const drainWork = (async () => {
        const visionStopPromise = this.visionService.stop();
        // Start the memory stop together with the others, but await it last so an in-flight
        // job has settled its budget before the store is closed.
        const memoryStopPromise = this.memoryService?.stop() ?? Promise.resolve();
        const stickerStopPromise = this.stickerLibrary.stop();
        const mediaStopPromise = this.mediaCache.stop();
        await this.sessionManager.stop();
        await this.adapter.stop();
        await this.eventQueueTail;
        await this.toolRegistry.close();
        await mediaStopPromise;
        await visionStopPromise;
        await stickerStopPromise;
        await memoryStopPromise;
      })();
      // Ensure late rejection if timed out never surfaces as an unhandledRejection.
      drainWork.catch(() => undefined);

      const timeoutPromise = this.clock
        .sleep(timeoutMs, timerCtrl.signal)
        .then(() => {
          timedOut = true;
        })
        .catch(() => undefined);

      let stopError: unknown = null;
      let hasStopError = false;
      try {
        await Promise.race([drainWork, timeoutPromise]);
      } catch (err: unknown) {
        stopError = err;
        hasStopError = true;
      } finally {
        timerCtrl.abort();

        if (timedOut) {
          this.emitLog({
            level: 'warn',
            component: 'runtime',
            prettyLine: `[runtime] 停止超时 (${timeoutMs}ms)，强制收尾`,
            data: { timeoutMs },
          });
        }

        await this.shutdownMediaStore.markClosingAndDrain().catch(() => undefined);

        if (this.ownsStore) {
          await this.store.close().catch(() => undefined);
        }
        if (this.dataDirLock !== null) {
          await this.dataDirLock.release().catch(() => undefined);
        }
      }

      if (hasStopError) {
        throw stopError;
      }
    })();

    return this.stoppingPromise;
  }

  private enqueueEvent(event: AdapterEvent): void {
    if (this.stoppingPromise !== null) {
      return;
    }
    this.eventQueueTail = this.eventQueueTail.then(async () => {
      if (this.stoppingPromise !== null) {
        return;
      }
      try {
        await this.dispatchEvent(event);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        const safeMsg = redactErrorTextForLog(msg, this.showContent);
        this.emitLog({
          level: 'error',
          component: 'runtime',
          prettyLine: `[runtime] 事件处理异常: ${safeMsg}`,
          jsonMessage: safeMsg,
        });
      }
    });
  }

  private async dispatchEvent(event: AdapterEvent): Promise<void> {
    const groupId = event.type === 'message.created' ? event.message.groupId : event.groupId;
    const platform = event.type === 'message.created' ? event.message.platform : event.platform;
    if (!this.allowedGroupsSet.has(groupId)) {
      const nowMs = this.clock.now();
      const lastLoggedAt = this.ignoredGroupsLogged.get(groupId);
      if (
        this.shouldEmitLog('warn') &&
        (lastLoggedAt === undefined ||
          nowMs < lastLoggedAt ||
          nowMs - lastLoggedAt >= DEFAULT_IGNORED_GROUP_LOG_COOLDOWN_MS)
      ) {
        if (lastLoggedAt !== undefined) {
          this.ignoredGroupsLogged.delete(groupId);
        } else if (this.ignoredGroupsLogged.size >= DEFAULT_MAX_IGNORED_GROUPS_LOGGED) {
          const oldest = this.ignoredGroupsLogged.keys().next().value;
          if (oldest !== undefined) {
            this.ignoredGroupsLogged.delete(oldest);
          }
        }
        this.ignoredGroupsLogged.set(groupId, nowMs);
        const loggedGroupId = redactGroupIdForLog(platform, groupId, this.showContent);
        this.emitLog({
          level: 'warn',
          component: 'allowlist',
          prettyLine: `[runtime][allowlist][${loggedGroupId}] 群 ${loggedGroupId} 不在白名单，已忽略`,
          jsonMessage: `群 ${loggedGroupId} 不在白名单，已忽略`,
          groupId: loggedGroupId,
        });
      }
      return;
    }

    if (event.type === 'message.created') {
      const msg = event.message;
      if (
        !msg.isSelf &&
        msg.sender.userId !== this.adapter.selfUserId &&
        msg.isHistoryBackfill !== true &&
        msg.recalled !== true
      ) {
        this.mediaCache.enqueueMessage(msg);
      }
      if (this.showInboundSequence && !msg.isSelf && msg.isHistoryBackfill !== true) {
        const senderLabel = formatSenderDisplayName(msg.sender);
        const inboundText = extractPlainText(msg.segments);
        if (msg.platform === 'sim') {
          let seqLabel = msg.messageId;
          if (this.adapter.fetchHistory !== undefined) {
            try {
              const history = await this.adapter.fetchHistory(msg.groupId);
              const idx = history.findIndex((item) => item.messageId === msg.messageId);
              if (idx !== -1) {
                seqLabel = `#${idx + 1}`;
              } else if (history.length > 0) {
                seqLabel = `#${history.length}`;
              }
            } catch {
              // Fall back to raw messageId if adapter does not support fetchHistory.
            }
          }
          this.emitLog({
            level: 'info',
            component: 'sim_inbound',
            prettyLine: `[sim][${seqLabel}] ${senderLabel} (${msg.sender.userId}): ${inboundText}`,
            groupId: msg.groupId,
            data: { seqLabel, userId: msg.sender.userId, sender: senderLabel, text: inboundText },
          });
        } else {
          const senderDisplay = formatSenderDisplayName(msg.sender);
          const hasDisplayName = Boolean(msg.sender.card?.trim() || msg.sender.nickname?.trim());
          const loggedGroupId = redactGroupIdForLog(msg.platform, msg.groupId, this.showContent);
          const loggedMessageId = this.showContent
            ? msg.messageId
            : redactUserIdForLog(msg.messageId);
          const loggedUserId = this.showContent
            ? msg.sender.userId
            : redactUserIdForLog(msg.sender.userId);
          const loggedSender = this.showContent
            ? senderDisplay
            : hasDisplayName
              ? redactNicknameForLog(senderDisplay)
              : loggedUserId;
          const loggedText = this.showContent
            ? inboundText
            : truncateTextForLog(
                redactOpenIdsInText(inboundText),
                DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS,
              ).text;
          this.emitLog({
            level: 'debug',
            component: `${msg.platform}_inbound`,
            prettyLine: `[verbose][inbound][${loggedGroupId}] ${loggedSender} (${loggedUserId}, msg=${loggedMessageId}): ${loggedText}`,
            groupId: loggedGroupId,
            data: {
              messageId: loggedMessageId,
              userId: loggedUserId,
              sender: loggedSender,
              text: loggedText,
              redacted: !this.showContent,
            },
          });
        }
      }

      const parsedCmd = parseAdminCommandFromMessage(msg, {
        commandPrefix: this.config.admin.commandPrefix,
        selfUserId: this.adapter.selfUserId,
        ...(this.memoryService !== undefined ? { memoryCommands: true } : {}),
      });
      if (parsedCmd !== null && !msg.isSelf && msg.isHistoryBackfill !== true) {
        const loggedGroupId = redactGroupIdForLog(msg.platform, msg.groupId, this.showContent);
        let inserted: boolean;
        try {
          const res = await this.store.insertMessage(msg);
          inserted = res.inserted;
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          const safeDetail = redactErrorTextForLog(detail, this.showContent);
          this.emitLog({
            level: 'error',
            component: 'store',
            prettyLine: `[runtime] 入库失败: ${safeDetail}`,
            jsonMessage: safeDetail,
            groupId: loggedGroupId,
          });
          return;
        }

        const adminRes = await this.adminHandler.tryHandle(msg, { inserted });
        if (adminRes.handled) {
          if (adminRes.authorized !== true) {
            const loggedUserId =
              msg.platform !== 'sim' && !this.showContent
                ? redactUserIdForLog(msg.sender.userId)
                : msg.sender.userId;
            this.emitLog({
              level: 'debug',
              component: 'admin',
              prettyLine: `[verbose][admin][${loggedGroupId}] 拒绝未授权指令 ${parsedCmd.kind} (${msg.platform}:${loggedUserId})`,
              jsonMessage: `拒绝未授权指令 ${parsedCmd.kind}`,
              groupId: loggedGroupId,
              data: { command: parsedCmd.kind, platform: msg.platform, userId: loggedUserId },
            });
            return;
          }

          if (adminRes.sessionUnavailable === true) {
            this.emitLog({
              level: 'warn',
              component: 'admin',
              prettyLine: `[runtime][admin][${loggedGroupId}] 会话数已满，无法执行管理员指令 ${parsedCmd.kind}`,
              jsonMessage: `会话数已满，无法执行管理员指令 ${parsedCmd.kind}`,
              groupId: loggedGroupId,
              data: { command: parsedCmd.kind, reason: 'max_sessions_reached' },
            });
          }

          if (adminRes.replyText !== undefined) {
            await this.deliverAdminReply(msg, adminRes.replyText);
          }
          return;
        }
      }
    }

    await this.sessionManager.handleEvent(event);
  }

  private async deliverAdminReply(triggerMsg: ChatMessage, replyText: string): Promise<void> {
    if (this.stoppingPromise !== null) {
      return;
    }

    const outgoing = {
      replyTo: triggerMsg.messageId,
      segments: [{ type: 'text' as const, text: replyText }],
    };

    const handle = this.sendScheduler.submitPlan({
      groupId: triggerMsg.groupId,
      passiveToken: triggerMsg.messageId,
      segments: [{ message: outgoing, delayMs: 0 }],
    });
    const result = await handle.done;
    const first = result.segments[0];
    if (first?.status === 'confirmed') {
      const botMsg: ChatMessage = {
        platform: this.adapter.platform,
        groupId: triggerMsg.groupId,
        messageId: first.messageId,
        sender: {
          userId: this.adapter.selfUserId,
          nickname: this.persona.name,
        },
        timestamp: first.timestamp ?? this.clock.now(),
        segments: outgoing.segments,
        replyToMessageId: triggerMsg.messageId,
        isSelf: true,
      };
      const loggedGroupId = redactGroupIdForLog(
        this.adapter.platform,
        triggerMsg.groupId,
        this.showContent,
      );
      try {
        await this.store.insertMessage(botMsg);
        this.emitLog({
          level: 'debug',
          component: 'admin',
          prettyLine: `[verbose][admin][${loggedGroupId}] 回复已发送并入库`,
          jsonMessage: '管理员回复已发送并入库',
          groupId: loggedGroupId,
        });
        this.onAdminReplySettled?.({
          platform: this.adapter.platform,
          groupId: loggedGroupId,
          status: 'confirmed',
          persisted: true,
        });
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        const safeDetail = redactErrorTextForLog(detail, this.showContent);
        this.emitLog({
          level: 'error',
          component: 'admin',
          prettyLine: `[runtime] 管理员回复入库失败: ${safeDetail}`,
          jsonMessage: safeDetail,
          groupId: loggedGroupId,
        });
        this.onAdminReplySettled?.({
          platform: this.adapter.platform,
          groupId: loggedGroupId,
          status: 'confirmed',
          persisted: false,
        });
      }
    } else if (first !== undefined) {
      const loggedGroupId = redactGroupIdForLog(
        this.adapter.platform,
        triggerMsg.groupId,
        this.showContent,
      );
      this.emitLog({
        level: 'debug',
        component: 'admin',
        prettyLine: `[verbose][admin][${loggedGroupId}] 回复发送未确认: ${first.status}`,
        jsonMessage: `管理员回复发送未确认: ${first.status}`,
        groupId: loggedGroupId,
        data: { status: first.status },
      });
      this.onAdminReplySettled?.({
        platform: this.adapter.platform,
        groupId: loggedGroupId,
        status: first.status,
        persisted: false,
      });
    }
  }
}
