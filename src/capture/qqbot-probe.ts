import path from 'node:path';
import {
  ALLOWED_QQBOT_READONLY_HTTP_CALLS,
  ALLOWED_QQBOT_WS_SEND_OPCODES,
  DEFAULT_FALLBACK_HEARTBEAT_INTERVAL_MS,
  DEFAULT_QQBOT_API_BASE_URL,
  DEFAULT_QQBOT_SHARD,
  DEFAULT_TOKEN_REFRESH_LEAD_MS,
  QQBOT_ACCESS_TOKEN_PATH,
  QQBOT_GATEWAY_PATH,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_INVALID_SESSION,
  QQBOT_OP_RECONNECT,
  QQBOT_OP_RESUME,
  QqbotGatewayClient,
  QqbotHttpClient,
  QqbotTokenManager,
  isLoopbackHostname,
  sanitizeUrlForDisplay,
  validateQqbotApiBaseUrl,
  validateQqbotGatewayWsUrl,
  type QqbotCloseRecord,
  type QqbotDispatchEvent,
  type QqbotFetchFn,
  type QqbotWebSocketFactory,
  type QqbotWebSocketLike,
} from '../adapters/qqbot/index.js';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { scrubSecrets } from '../config/redact.js';
import {
  JsonlCaptureWriter,
  type CaptureFileWriterFactory,
  type CaptureFrameRecord,
} from './jsonl-writer.js';

export {
  ALLOWED_QQBOT_READONLY_HTTP_CALLS as ALLOWED_QQBOT_HTTP_CALLS,
  ALLOWED_QQBOT_WS_SEND_OPCODES,
  DEFAULT_FALLBACK_HEARTBEAT_INTERVAL_MS,
  DEFAULT_QQBOT_API_BASE_URL,
  DEFAULT_QQBOT_SHARD,
  DEFAULT_TOKEN_REFRESH_LEAD_MS,
  QQBOT_ACCESS_TOKEN_PATH,
  QQBOT_GATEWAY_PATH,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_INVALID_SESSION,
  QQBOT_OP_RECONNECT,
  QQBOT_OP_RESUME,
  isLoopbackHostname,
  sanitizeUrlForDisplay,
  validateQqbotApiBaseUrl,
  validateQqbotGatewayWsUrl,
  type QqbotCloseRecord,
  type QqbotFetchFn,
  type QqbotWebSocketFactory,
  type QqbotWebSocketLike,
};

const MAX_FIELD_PATH_DEPTH = 6;

export interface QqbotProbeSummary {
  readonly outDir: string;
  readonly files: readonly string[];
  readonly totalFrames: number;
  readonly totalBytes: number;
  readonly connectionCount: number;
  readonly reconnectCount: number;
  readonly eventCountsByType: Readonly<Record<string, number>>;
  readonly receivedGroupMessageCreate: boolean;
  readonly eventFieldNamesByType: Readonly<Record<string, readonly string[]>>;
  readonly attachmentTypes: Readonly<Record<string, number>>;
  readonly op7Count: number;
  readonly op9Count: number;
  readonly closeCodes: readonly QqbotCloseRecord[];
  readonly observedGroupOpenIds?: readonly string[];
  readonly limitReached: boolean;
  readonly fatalError?: string;
}

export interface QqbotProbeClientOptions {
  readonly appId: string;
  readonly clientSecret: string;
  readonly outDir: string;
  readonly intents?: number;
  readonly listGroups?: boolean;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFrameBytes?: number;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly backoffFactor?: number;
  readonly jitterRatio?: number;
  readonly stableConnectionMs?: number;
  readonly authHintThreshold?: number;
  readonly stopTimeoutMs?: number;
  readonly clock?: SimClock;
  readonly random?: () => number;
  readonly fetchFn?: QqbotFetchFn;
  readonly webSocketFactory?: QqbotWebSocketFactory;
  readonly fileWriterFactory?: CaptureFileWriterFactory;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onConnected?: (attempt: number) => void;
  readonly onReady?: (sessionId: string, attempt: number) => void;
  readonly onResumed?: (attempt: number) => void;
  readonly onHeartbeatSent?: (seq: number | null) => void;
  readonly onHeartbeatAck?: () => void;
  readonly onTokenRefreshed?: (expiresInSeconds: number) => void;
  readonly onFrameRecorded?: (record: CaptureFrameRecord, filePath: string) => void;
  readonly onReconnectScheduled?: (delayMs: number, attempt: number) => void;
  /**
   * @internal Test-only override for the HTTP API base URL. Never exposed via CLI.
   */
  readonly unsafeApiBaseUrlForTests?: string;
  /**
   * @internal Test-only override controlling whether GET /gateway may return loopback URLs.
   */
  readonly allowLoopbackGatewayForTests?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function collectObjectFieldPaths(
  value: unknown,
  prefix: string,
  outSet: Set<string>,
  depth = 0,
): void {
  if (depth > MAX_FIELD_PATH_DEPTH) {
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const nextPath = prefix.length > 0 ? `${prefix}.${key}` : key;
      outSet.add(nextPath);
      collectObjectFieldPaths(child, nextPath, outSet, depth + 1);
    }
    return;
  }
  if (Array.isArray(value)) {
    const arrayPrefix = prefix.length > 0 ? `${prefix}[]` : '[]';
    for (const item of value) {
      if (isPlainObject(item) || Array.isArray(item)) {
        collectObjectFieldPaths(item, arrayPrefix, outSet, depth + 1);
      }
    }
  }
}

function collectAttachmentTypesFromPayload(
  value: unknown,
  counts: Map<string, number>,
  depth = 0,
): void {
  if (depth > MAX_FIELD_PATH_DEPTH || !isPlainObject(value)) {
    return;
  }
  const attachments = value['attachments'];
  if (Array.isArray(attachments)) {
    for (const item of attachments) {
      if (!isPlainObject(item)) {
        continue;
      }
      const rawType = item['content_type'];
      const contentType =
        typeof rawType === 'string' && rawType.trim().length > 0 ? rawType.trim() : 'unknown';
      counts.set(contentType, (counts.get(contentType) ?? 0) + 1);
    }
  }
  const elements = value['msg_elements'];
  if (Array.isArray(elements)) {
    for (const element of elements) {
      collectAttachmentTypesFromPayload(element, counts, depth + 1);
    }
  }
}

export function formatQqbotProbeSummary(summary: QqbotProbeSummary): string {
  const lines: string[] = [
    '=== 官方 QQ Bot 只读探针统计摘要（不含正文、用户标识与密钥）===',
    `连接次数: ${summary.connectionCount}（重连次数: ${summary.reconnectCount}）`,
    `记录帧数: ${summary.totalFrames}（总字节: ${summary.totalBytes}，输出文件数: ${summary.files.length}）`,
    `是否收到过 GROUP_MESSAGE_CREATE: ${summary.receivedGroupMessageCreate ? '是' : '否'}`,
    `收到 op 7 (Reconnect) 次数: ${summary.op7Count}`,
    `收到 op 9 (Invalid Session) 次数: ${summary.op9Count}`,
  ];

  const eventEntries = Object.entries(summary.eventCountsByType).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (eventEntries.length === 0) {
    lines.push('按事件名 t 统计的帧数: 无');
  } else {
    lines.push('按事件名 t 统计的帧数:');
    for (const [eventName, count] of eventEntries) {
      lines.push(`  - ${eventName}: ${count}`);
    }
  }

  const fieldEntries = Object.entries(summary.eventFieldNamesByType).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (fieldEntries.length === 0) {
    lines.push('各事件体字段名集合: 无');
  } else {
    lines.push('各事件体字段名集合:');
    for (const [eventName, fields] of fieldEntries) {
      lines.push(`  - ${eventName}: ${fields.length > 0 ? fields.join(', ') : '(空)'}`);
    }
  }

  const attachmentEntries = Object.entries(summary.attachmentTypes).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (attachmentEntries.length === 0) {
    lines.push('附件类型出现情况: 无');
  } else {
    lines.push('附件类型出现情况:');
    for (const [contentType, count] of attachmentEntries) {
      lines.push(`  - ${contentType}: ${count}`);
    }
  }

  if (summary.closeCodes.length === 0) {
    lines.push('关闭码列表: 无');
  } else {
    lines.push('关闭码列表:');
    for (const item of summary.closeCodes) {
      const reasonPart = item.reason.length > 0 ? `, reason=${item.reason}` : '';
      lines.push(`  - code=${item.code}, wasClean=${item.wasClean}${reasonPart}`);
    }
  }

  if (summary.observedGroupOpenIds !== undefined) {
    lines.push(
      '见到的 group_openid 列表（--list-groups；提示：这是群标识而非密钥，但请勿公开贴出，仅用于填写 groups.allowlist）:',
    );
    if (summary.observedGroupOpenIds.length === 0) {
      lines.push('  - 无');
    } else {
      for (const groupOpenId of summary.observedGroupOpenIds) {
        lines.push(`  - ${groupOpenId}`);
      }
    }
  }

  if (summary.fatalError !== undefined) {
    lines.push(`终止异常: ${summary.fatalError}`);
  }

  return lines.join('\n');
}

/**
 * Strictly read-only Official QQ Bot WebSocket gateway probe built atop the reusable
 * QQ Bot connection layer (`QqbotHttpClient` + `QqbotTokenManager` + `QqbotGatewayClient`).
 *
 * Security & protocol guarantees:
 * 1. `QqbotHttpClient` is locked with `allowedEndpoints = ALLOWED_QQBOT_READONLY_HTTP_CALLS`
 *    (only POST /app/getAppAccessToken and GET /gateway).
 * 2. Only op 1 (Heartbeat), op 2 (Identify), op 6 (Resume) are permitted on WebSocket.
 * 3. AppSecret and all issued AccessTokens are registered with the scrubber and never appear
 *    in logs, errors, JSONL output, or the exit summary.
 */
export class QqbotProbeClient {
  public readonly outDir: string;
  public readonly apiBaseUrl: string;

  private readonly listGroups: boolean;
  private readonly clock: SimClock;
  private readonly writer: JsonlCaptureWriter;
  private readonly httpClient: QqbotHttpClient;
  private readonly tokenManager: QqbotTokenManager;
  private readonly gatewayClient: QqbotGatewayClient;

  private started = false;
  private stopping = false;
  private stopPromise: Promise<QqbotProbeSummary> | null = null;

  private op7Count = 0;
  private op9Count = 0;
  private readonly eventCountsByType: Map<string, number> = new Map();
  private readonly eventFieldNamesByType: Map<string, Set<string>> = new Map();
  private readonly attachmentTypes: Map<string, number> = new Map();
  private readonly closeCodes: QqbotCloseRecord[] = [];
  private readonly observedGroupOpenIds: Set<string> = new Set();

  constructor(options: QqbotProbeClientOptions) {
    this.outDir = path.resolve(options.outDir);
    this.listGroups = options.listGroups === true;
    this.clock = options.clock ?? new SystemClock();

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

    let allowLoopbackApi = false;
    if (options.unsafeApiBaseUrlForTests !== undefined) {
      try {
        allowLoopbackApi = isLoopbackHostname(new URL(options.unsafeApiBaseUrlForTests).hostname);
      } catch {
        allowLoopbackApi = false;
      }
    }
    const allowLoopbackGateway = options.allowLoopbackGatewayForTests ?? allowLoopbackApi;

    let tokenMgrRef: QqbotTokenManager | null = null;
    this.httpClient = new QqbotHttpClient({
      apiBaseUrl: options.unsafeApiBaseUrlForTests ?? DEFAULT_QQBOT_API_BASE_URL,
      ...(allowLoopbackApi ? { allowLoopbackForTests: true } : {}),
      allowedEndpoints: ALLOWED_QQBOT_READONLY_HTTP_CALLS,
      clock: this.clock,
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      getSecrets: () => tokenMgrRef?.getSecrets() ?? [],
    });
    this.apiBaseUrl = this.httpClient.apiBaseUrl;

    this.tokenManager = new QqbotTokenManager({
      appId: options.appId,
      clientSecret: options.clientSecret,
      httpClient: this.httpClient,
      clock: this.clock,
      ...(options.random !== undefined ? { random: options.random } : {}),
      info: (line) => info(line.replace('[qqbot]', '[qqbot-probe]')),
      errorOut: (line) => errorOut(line.replace('[qqbot]', '[qqbot-probe]')),
      ...(options.onTokenRefreshed !== undefined
        ? { onTokenRefreshed: options.onTokenRefreshed }
        : {}),
      onFatalError: (err) => {
        this.gatewayClient.notifyFatalError(err);
      },
    });
    tokenMgrRef = this.tokenManager;

    this.writer = new JsonlCaptureWriter({
      outDir: this.outDir,
      filePrefix: 'qqbot-probe',
      logPrefix: '[qqbot-probe]',
      ...(options.maxFileBytes !== undefined ? { maxFileBytes: options.maxFileBytes } : {}),
      ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
      ...(options.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
      clock: this.clock,
      ...(options.fileWriterFactory !== undefined
        ? { fileWriterFactory: options.fileWriterFactory }
        : {}),
      getSecrets: () => this.tokenManager.getSecrets(),
      info,
      errorOut,
      buildTruncatedRaw: (originalBytes: number) =>
        JSON.stringify({
          op: QQBOT_OP_DISPATCH,
          t: 'IR1S_PROBE_TRUNCATED',
          d: { original_bytes: originalBytes },
        }),
      ...(options.onFrameRecorded !== undefined
        ? { onFrameRecorded: options.onFrameRecorded }
        : {}),
      onLimitReached: () => {
        void this.stop();
      },
      onFatalError: (err) => {
        this.gatewayClient.notifyFatalError(err);
      },
    });

    this.gatewayClient = new QqbotGatewayClient({
      httpClient: this.httpClient,
      tokenManager: this.tokenManager,
      ...(options.intents !== undefined ? { intents: options.intents } : {}),
      shard: [...DEFAULT_QQBOT_SHARD],
      ...(options.initialReconnectDelayMs !== undefined
        ? { initialReconnectDelayMs: options.initialReconnectDelayMs }
        : {}),
      ...(options.maxReconnectDelayMs !== undefined
        ? { maxReconnectDelayMs: options.maxReconnectDelayMs }
        : {}),
      ...(options.backoffFactor !== undefined ? { backoffFactor: options.backoffFactor } : {}),
      ...(options.jitterRatio !== undefined ? { jitterRatio: options.jitterRatio } : {}),
      ...(options.stableConnectionMs !== undefined
        ? { stableConnectionMs: options.stableConnectionMs }
        : {}),
      ...(options.authHintThreshold !== undefined
        ? { authHintThreshold: options.authHintThreshold }
        : {}),
      ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
      ...(allowLoopbackGateway ? { allowLoopbackForTests: true } : {}),
      clock: this.clock,
      ...(options.random !== undefined ? { random: options.random } : {}),
      ...(options.webSocketFactory !== undefined
        ? { webSocketFactory: options.webSocketFactory }
        : {}),
      info: (line) => info(line.replace('[qqbot]', '[qqbot-probe]')),
      errorOut: (line) => errorOut(line.replace('[qqbot]', '[qqbot-probe]')),
      ...(options.onConnected !== undefined ? { onConnected: options.onConnected } : {}),
      onRawFrame: (rawData, receivedAt) => {
        if (this.stopping) {
          return;
        }
        this.writer.enqueueFrame(rawData, receivedAt, {
          sanitizeText: (raw) => scrubSecrets(raw, this.tokenManager.getSecrets()),
        });
      },
      onDispatch: (event) => this.recordDispatchEvent(event),
      onReady: (ready) => {
        options.onReady?.(ready.sessionId, ready.attempt);
      },
      ...(options.onResumed !== undefined ? { onResumed: options.onResumed } : {}),
      ...(options.onHeartbeatSent !== undefined
        ? { onHeartbeatSent: options.onHeartbeatSent }
        : {}),
      ...(options.onHeartbeatAck !== undefined ? { onHeartbeatAck: options.onHeartbeatAck } : {}),
      onOp7: () => {
        this.op7Count += 1;
      },
      onOp9: () => {
        this.op9Count += 1;
      },
      onClose: (record) => {
        this.closeCodes.push(record);
      },
      ...(options.onReconnectScheduled !== undefined
        ? { onReconnectScheduled: options.onReconnectScheduled }
        : {}),
    });
  }

  private recordDispatchEvent(event: QqbotDispatchEvent): void {
    this.eventCountsByType.set(event.t, (this.eventCountsByType.get(event.t) ?? 0) + 1);

    let fieldSet = this.eventFieldNamesByType.get(event.t);
    if (fieldSet === undefined) {
      fieldSet = new Set<string>();
      this.eventFieldNamesByType.set(event.t, fieldSet);
    }
    if (isPlainObject(event.d) || Array.isArray(event.d)) {
      collectObjectFieldPaths(event.d, '', fieldSet);
    }
    collectAttachmentTypesFromPayload(event.d, this.attachmentTypes);

    if (this.listGroups && isPlainObject(event.d)) {
      const rawGroupOpenId = event.d['group_openid'];
      if (typeof rawGroupOpenId === 'string' && rawGroupOpenId.trim().length > 0) {
        this.observedGroupOpenIds.add(rawGroupOpenId.trim());
      }
    }
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    await this.writer.prepare();
    this.gatewayClient.start();
  }

  async waitForCompletion(): Promise<QqbotProbeSummary> {
    let gatewayErr: Error | null = null;
    try {
      await this.gatewayClient.waitForCompletion();
    } catch (error: unknown) {
      gatewayErr = error instanceof Error ? error : new Error(String(error));
    }
    await this.writer.flushAndClose();
    if (gatewayErr !== null) {
      throw gatewayErr;
    }
    const writerErr = this.writer.getFatalError();
    if (writerErr !== null) {
      throw writerErr;
    }
    return this.getSummary();
  }

  getSummary(): QqbotProbeSummary {
    const stats = this.writer.getStats();
    const eventCountsObj: Record<string, number> = {};
    for (const [key, count] of [...this.eventCountsByType.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      eventCountsObj[key] = count;
    }

    const fieldNamesObj: Record<string, string[]> = {};
    for (const [key, fieldSet] of [...this.eventFieldNamesByType.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      fieldNamesObj[key] = [...fieldSet].sort();
    }

    const attachmentTypesObj: Record<string, number> = {};
    for (const [key, count] of [...this.attachmentTypes.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      attachmentTypesObj[key] = count;
    }

    const errMessage = this.gatewayClient.getFatalError()?.message ?? stats.fatalError;
    return {
      outDir: stats.outDir,
      files: stats.files,
      totalFrames: stats.totalFrames,
      totalBytes: stats.totalBytes,
      connectionCount: this.gatewayClient.getConnectionCount(),
      reconnectCount: this.gatewayClient.getReconnectCount(),
      eventCountsByType: eventCountsObj,
      receivedGroupMessageCreate: (this.eventCountsByType.get('GROUP_MESSAGE_CREATE') ?? 0) > 0,
      eventFieldNamesByType: fieldNamesObj,
      attachmentTypes: attachmentTypesObj,
      op7Count: this.op7Count,
      op9Count: this.op9Count,
      closeCodes: [...this.closeCodes],
      ...(this.listGroups ? { observedGroupOpenIds: [...this.observedGroupOpenIds].sort() } : {}),
      limitReached: stats.limitReached,
      ...(errMessage !== undefined
        ? { fatalError: scrubSecrets(errMessage, this.tokenManager.getSecrets()) }
        : {}),
    };
  }

  stop(): Promise<QqbotProbeSummary> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopping = true;

    this.stopPromise = (async () => {
      await this.gatewayClient.stop();
      this.writer.closeGate();
      await this.writer.flushAndClose();
      return this.getSummary();
    })();

    return this.stopPromise;
  }
}
