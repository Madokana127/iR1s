import { SystemClock, type SimClock } from '../sim/clock.js';
import {
  RejectedError,
  type AdapterCapabilities,
  type AdapterEvent,
  type AdapterEventHandler,
  type GroupSendabilityChangedEvent,
  type GroupSendabilityStatus,
  type MessageHandler,
  type PlatformAdapter,
  type SendMessageResult,
  type SendPolicy,
  type SendPolicyQueryContext,
  type Unsubscribe,
} from '../../core/adapter.js';
import type { ChatMessage, OutgoingMessage } from '../../core/events.js';
import { DEFAULT_CAPTURE_STOP_TIMEOUT_MS } from '../../capture/jsonl-writer.js';
import { resolveSecret, type ResolvedSecret } from '../../config/secret.js';
import { redactErrorTextForLog, scrubSecrets } from '../../config/redact.js';
import type { QqbotSendMode } from '../../config/schema.js';
import {
  ALLOWED_QQBOT_READONLY_HTTP_CALLS,
  DEFAULT_QQBOT_API_BASE_URL,
  DEFAULT_QQBOT_SHARD,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  SANDBOX_QQBOT_API_BASE_URL,
  isAllowedQqbotHttpCall,
} from './constants.js';
import {
  QqbotFatalGatewayError,
  QqbotGatewayClient,
  type QqbotDispatchEvent,
  type QqbotWebSocketFactory,
} from './gateway-client.js';
import { QqbotHttpClient, isLoopbackHostname, type QqbotFetchFn } from './http-client.js';
import {
  normalizeQqbotGroupMessageEvent,
  parseQqbotTimestampMs,
  type QqbotInboundLimits,
} from './inbound.js';
import { QqbotMsgIdxMap } from './msg-idx-map.js';
import { QqbotOutboundClient, countQqbotOutboundSubMessages } from './outbound.js';
import {
  DEFAULT_EVENT_REPLIES_PER_EVENT,
  DEFAULT_EVENT_TOKEN_TTL_MS,
  DEFAULT_PASSIVE_REPLIES_PER_MSG,
  DEFAULT_PASSIVE_TOKEN_TTL_MS,
  QqbotPassiveTokenPool,
} from './passive-token-pool.js';
import { QqbotTokenManager } from './token-manager.js';

export type QqbotInboundPushState = 'enabled' | 'rejected';

export interface QqbotAdapterOptions {
  readonly appId: string;
  readonly secretEnv?: string;
  readonly secretFile?: string;
  /**
   * Direct secret override intended solely for offline tests. Production callers should
   * supply `secretEnv` or `secretFile` resolved via `resolveSecret`.
   */
  readonly clientSecretForTests?: string;
  readonly intents?: number;
  readonly sandbox?: boolean;
  /**
   * Strict read-only guard: defaults to `false`.
   * When false, `sendGroupMessage()` unconditionally rejects with `capability_unsupported`
   * and the underlying HTTP client stays locked to `ALLOWED_QQBOT_READONLY_HTTP_CALLS`.
   */
  readonly allowSend?: boolean;
  /**
   * Allowlisted `group_openid` entries permitted to receive outbound messages when `allowSend=true`.
   * Must be non-empty when `allowSend=true`.
   */
  readonly allowedGroups?: readonly string[];
  /**
   * Declares whether group owners enabled "接收所有消息" for the target groups.
   * Official QQ Bot cannot auto-detect whether a quiet group lacks traffic or lacks this toggle.
   */
  readonly readAllMessages?: boolean;
  readonly sendMode?: QqbotSendMode;
  readonly maxPassiveRepliesPerMsg?: number;
  readonly passiveTokenTtlMs?: number;
  /** [待实测] Conservative event_id passive reply TTL in ms. */
  readonly eventTokenTtlMs?: number;
  /** [待实测] Conservative event_id passive reply max uses. */
  readonly maxEventReplies?: number;
  readonly inboundLimits?: QqbotInboundLimits;
  /**
   * Permitted local media root directories for `localPath` uploads. Defaults to `[]` (deny all local files).
   */
  readonly allowedMediaRoots?: readonly string[];
  readonly allowedRemoteImageDomains?: readonly string[];
  readonly maxMessagesPerSecond?: number;
  readonly maxIdempotencyBindings?: number;
  readonly downgradeTtlMs?: number;
  readonly proactiveAccountPerMinute?: number;
  readonly proactiveGroupPerMinute?: number;
  readonly proactivePerGroupDaily?: number | null;
  readonly dayResetOffsetMinutes?: number;
  readonly autoDowngradeToPassiveOnDenied?: boolean;
  readonly msgIdxMaxPerGroup?: number;
  readonly msgIdxTtlMs?: number;
  readonly httpTimeoutMs?: number;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly backoffFactor?: number;
  readonly jitterRatio?: number;
  readonly stableConnectionMs?: number;
  readonly authHintThreshold?: number;
  readonly stopTimeoutMs?: number;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly clock?: SimClock;
  readonly random?: () => number;
  readonly fetchFn?: QqbotFetchFn;
  readonly webSocketFactory?: QqbotWebSocketFactory;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onFatalError?: (error: Error) => void;
  readonly showContent?: boolean;
  /** @internal Test-only API base URL override. */
  readonly unsafeApiBaseUrlForTests?: string;
  /** @internal Test-only override controlling whether GET /gateway may return loopback URLs. */
  readonly allowLoopbackGatewayForTests?: boolean;
  /** @internal Test-only hook invoked immediately before opening a validated local image file descriptor. */
  readonly beforeLocalFileOpenForTests?: (resolvedTarget: string) => Promise<void> | void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Official QQ Bot PlatformAdapter (M5-1 connection + M5-2 inbound + M5-3 outbound, off by default).
 *
 * Read-only safety guarantees:
 * - `allowSend` defaults to `false`.
 * - When `allowSend !== true`, `QqbotHttpClient` stays locked to `ALLOWED_QQBOT_READONLY_HTTP_CALLS`,
 *   no `QqbotOutboundClient` is instantiated, and `sendGroupMessage()` rejects immediately with
 *   `RejectedError('capability_unsupported')`.
 * - When `allowSend === true`, non-empty `allowedGroups` is mandatory, and outbound calls are
 *   additionally gated by per-group allowlist + sendability + `SendPolicy` + `PassiveTokenPool`.
 *
 * Source: docs/qqbot-adapter-design.md §A-§F (2026-12-06)
 */
export class QqbotAdapter implements PlatformAdapter {
  public readonly platform = 'qqbot' as const;
  public readonly capabilities: AdapterCapabilities;

  private readonly options: QqbotAdapterOptions;
  private readonly clock: SimClock;
  private readonly allowSend: boolean;
  private readonly sendMode: QqbotSendMode;
  private readonly allowedGroupsSet: ReadonlySet<string>;
  private readonly stopTimeoutMs: number;
  private readonly msgIdxMap: QqbotMsgIdxMap;
  private readonly passiveTokenPool: QqbotPassiveTokenPool;
  private readonly info: (line: string) => void;
  private readonly errorOut: (line: string) => void;

  private readonly eventHandlers: Set<AdapterEventHandler> = new Set();
  private readonly messageHandlers: Set<MessageHandler> = new Set();
  private readonly inboundPushStates: Map<string, QqbotInboundPushState> = new Map();
  private readonly groupSendability: Map<string, GroupSendabilityStatus> = new Map();

  private _selfUserId = '';
  private _selfDisplayName: string | undefined = undefined;
  private _secretSourceLabel: string | null = null;
  private started = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  private tokenManager: QqbotTokenManager | null = null;
  private gatewayClient: QqbotGatewayClient | null = null;
  private outboundClient: QqbotOutboundClient | null = null;
  private rejectPendingStart: ((err: Error) => void) | null = null;

  constructor(options: QqbotAdapterOptions) {
    this.options = options;
    this.clock = options.clock ?? new SystemClock();
    this.allowSend = options.allowSend === true;
    this.sendMode = options.sendMode ?? 'passive-only';
    this.stopTimeoutMs = Math.max(1, options.stopTimeoutMs ?? DEFAULT_CAPTURE_STOP_TIMEOUT_MS);

    const normalizedGroups = new Set<string>();
    for (const raw of options.allowedGroups ?? []) {
      const clean = raw.trim();
      if (clean.length > 0) {
        normalizedGroups.add(clean);
      }
    }
    this.allowedGroupsSet = normalizedGroups;

    this.info =
      options.info ??
      ((line: string) => {
        console.log(line);
      });
    this.errorOut =
      options.errorOut ??
      ((line: string) => {
        console.error(line);
      });

    this.capabilities = {
      // Depends on per-group "接收所有消息" owner switch; cannot be auto-probed when group is quiet.
      canReadAllMessages: options.readAllMessages === true,
      canSendImage: true,
      canSendSticker: false,
      canFetchHistory: false,
      canPoke: false,
      canReact: false,
      observableEvents: {
        messageCreated: true,
        messageRecalled: false,
        messageUpdated: false,
        groupSendabilityChanged: true,
      },
    };

    this.msgIdxMap = new QqbotMsgIdxMap({
      ...(options.msgIdxMaxPerGroup !== undefined
        ? { maxEntriesPerGroup: options.msgIdxMaxPerGroup }
        : {}),
      ...(options.msgIdxTtlMs !== undefined ? { ttlMs: options.msgIdxTtlMs } : {}),
    });

    this.passiveTokenPool = new QqbotPassiveTokenPool({
      ttlMs: options.passiveTokenTtlMs ?? DEFAULT_PASSIVE_TOKEN_TTL_MS,
      maxRepliesPerMsg: options.maxPassiveRepliesPerMsg ?? DEFAULT_PASSIVE_REPLIES_PER_MSG,
      eventTtlMs: options.eventTokenTtlMs ?? DEFAULT_EVENT_TOKEN_TTL_MS,
      maxRepliesPerEvent: options.maxEventReplies ?? DEFAULT_EVENT_REPLIES_PER_EVENT,
    });
  }

  get selfUserId(): string {
    return this._selfUserId;
  }

  get selfDisplayName(): string | undefined {
    return this._selfDisplayName;
  }

  get isSendEnabled(): boolean {
    return this.allowSend;
  }

  getAppId(): string {
    return this.options.appId.trim();
  }

  getIntents(): number {
    return this.options.intents ?? QQBOT_INTENT_GROUP_AND_C2C_EVENT;
  }

  getSendMode(): QqbotSendMode {
    return this.sendMode;
  }

  getAllowedGroups(): readonly string[] {
    return [...this.allowedGroupsSet];
  }

  getSecretSourceLabel(): string | null {
    return this._secretSourceLabel;
  }

  getMsgIdxMap(): QqbotMsgIdxMap {
    return this.msgIdxMap;
  }

  getPassiveTokenPool(): QqbotPassiveTokenPool {
    return this.passiveTokenPool;
  }

  getInboundPushState(groupId: string): QqbotInboundPushState | undefined {
    return this.inboundPushStates.get(groupId.trim());
  }

  getGroupSendability(groupId: string): GroupSendabilityStatus {
    return this.groupSendability.get(groupId.trim()) ?? 'sendable';
  }

  /**
   * Explicitly updates sendability for manual/admin recovery (never auto-probes muted QQ groups).
   */
  setGroupSendability(
    groupId: string,
    status: GroupSendabilityStatus,
    reason = 'manual_update',
  ): void {
    const cleanGroupId = groupId.trim();
    if (cleanGroupId.length === 0) {
      return;
    }
    this.groupSendability.set(cleanGroupId, status);
    const event: GroupSendabilityChangedEvent = {
      type: 'group.sendabilityChanged',
      platform: 'qqbot',
      groupId: cleanGroupId,
      status,
      reason,
      timestamp: this.clock.now(),
    };
    this.emitAdapterEvent(event);
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    const appId = this.options.appId.trim();
    if (appId.length === 0) {
      throw new Error('qqbot.appId 不能为空');
    }

    if (this.allowSend && this.allowedGroupsSet.size === 0) {
      throw new Error(
        '启用 qqbot.allowSend 时必须在 groups.allowlist 中至少配置一个群 group_openid',
      );
    }

    this.started = true;
    this.stopping = false;
    this.stopPromise = null;
    this._selfDisplayName = undefined;

    const readyPromise = Promise.withResolvers<void>();
    readyPromise.promise.catch(() => undefined);
    let readySettled = false;

    const resolveReady = (): void => {
      if (!readySettled) {
        readySettled = true;
        this.rejectPendingStart = null;
        readyPromise.resolve();
      }
    };
    const rejectReady = (err: Error): void => {
      if (!readySettled) {
        readySettled = true;
        this.rejectPendingStart = null;
        readyPromise.reject(err);
      } else if (!this.stopping) {
        this.options.onFatalError?.(err);
      }
    };
    // Installed before any await as defense-in-depth alongside post-await `this.stopping` checks,
    // and required to reject `readyPromise` immediately if `stop()` lands during `await readyPromise.promise`
    // while `gatewayClient.waitForCompletion()` remains blocked (e.g. hung gateway fetch).
    this.rejectPendingStart = rejectReady;

    try {
      if (this.stopping) {
        throw new Error('QQ Bot 适配器在就绪前已停止');
      }

      let clientSecret: string;
      if (this.options.clientSecretForTests !== undefined) {
        clientSecret = this.options.clientSecretForTests;
        this._secretSourceLabel = 'test-override';
      } else {
        const resolved: ResolvedSecret = await resolveSecret({
          ...(this.options.secretEnv !== undefined ? { envVar: this.options.secretEnv } : {}),
          ...(this.options.secretFile !== undefined ? { filePath: this.options.secretFile } : {}),
          ...(this.options.cwd !== undefined ? { cwd: this.options.cwd } : {}),
          ...(this.options.env !== undefined ? { env: this.options.env } : {}),
          ...(this.options.platform !== undefined ? { platform: this.options.platform } : {}),
          ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
          label: 'QQ Bot AppSecret',
          warn: (warning) => this.info(`[qqbot] ${warning}`),
        });
        clientSecret = resolved.value;
        this._secretSourceLabel = resolved.originLabel;
      }

      if (this.stopping) {
        throw new Error('QQ Bot 适配器在就绪前已停止');
      }

      const defaultApiBase =
        this.options.sandbox === true ? SANDBOX_QQBOT_API_BASE_URL : DEFAULT_QQBOT_API_BASE_URL;
      const apiBaseUrl = this.options.unsafeApiBaseUrlForTests ?? defaultApiBase;
      let allowLoopbackApi = false;
      if (this.options.unsafeApiBaseUrlForTests !== undefined) {
        try {
          allowLoopbackApi = isLoopbackHostname(
            new URL(this.options.unsafeApiBaseUrlForTests).hostname,
          );
        } catch {
          allowLoopbackApi = false;
        }
      }
      const allowLoopbackGateway = this.options.allowLoopbackGatewayForTests ?? allowLoopbackApi;

      let tokenMgrRef: QqbotTokenManager | null = null;
      const httpClient = new QqbotHttpClient({
        apiBaseUrl,
        ...(allowLoopbackApi ? { allowLoopbackForTests: true } : {}),
        ...(this.allowSend
          ? {
              endpointValidator: (method, endpointPath) =>
                isAllowedQqbotHttpCall(method, endpointPath, {
                  allowSend: true,
                  allowedGroups: this.allowedGroupsSet,
                }),
            }
          : { allowedEndpoints: ALLOWED_QQBOT_READONLY_HTTP_CALLS }),
        ...(this.options.httpTimeoutMs !== undefined
          ? { timeoutMs: this.options.httpTimeoutMs }
          : {}),
        clock: this.clock,
        ...(this.options.fetchFn !== undefined ? { fetchFn: this.options.fetchFn } : {}),
        getSecrets: () => tokenMgrRef?.getSecrets() ?? [clientSecret],
      });

      const tokenManager = new QqbotTokenManager({
        appId,
        clientSecret,
        httpClient,
        clock: this.clock,
        ...(this.options.random !== undefined ? { random: this.options.random } : {}),
        info: this.info,
        errorOut: this.errorOut,
        onFatalError: (err) => {
          gatewayClient.notifyFatalError(err);
          rejectReady(err);
        },
      });
      tokenMgrRef = tokenManager;
      this.tokenManager = tokenManager;

      this.outboundClient = this.allowSend
        ? new QqbotOutboundClient({
            httpClient,
            tokenManager,
            passiveTokenPool: this.passiveTokenPool,
            msgIdxMap: this.msgIdxMap,
            clock: this.clock,
            sendMode: this.sendMode,
            allowedGroups: this.allowedGroupsSet,
            ...(this.options.allowedMediaRoots !== undefined
              ? { allowedMediaRoots: this.options.allowedMediaRoots }
              : {}),
            ...(this.options.allowedRemoteImageDomains !== undefined
              ? { allowedRemoteImageDomains: this.options.allowedRemoteImageDomains }
              : {}),
            ...(this.options.maxMessagesPerSecond !== undefined
              ? { maxMessagesPerSecond: this.options.maxMessagesPerSecond }
              : {}),
            ...(this.options.maxIdempotencyBindings !== undefined
              ? { maxIdempotencyBindings: this.options.maxIdempotencyBindings }
              : {}),
            ...(this.options.downgradeTtlMs !== undefined
              ? { downgradeTtlMs: this.options.downgradeTtlMs }
              : {}),
            ...(this.options.proactiveAccountPerMinute !== undefined
              ? { proactiveAccountPerMinute: this.options.proactiveAccountPerMinute }
              : {}),
            ...(this.options.proactiveGroupPerMinute !== undefined
              ? { proactiveGroupPerMinute: this.options.proactiveGroupPerMinute }
              : {}),
            ...(this.options.proactivePerGroupDaily !== undefined
              ? { proactivePerGroupDaily: this.options.proactivePerGroupDaily }
              : {}),
            ...(this.options.dayResetOffsetMinutes !== undefined
              ? { dayResetOffsetMinutes: this.options.dayResetOffsetMinutes }
              : {}),
            ...(this.options.autoDowngradeToPassiveOnDenied !== undefined
              ? { autoDowngradeToPassiveOnDenied: this.options.autoDowngradeToPassiveOnDenied }
              : {}),
            ...(this.options.showContent !== undefined
              ? { showContent: this.options.showContent }
              : {}),
            isStopping: () => this.stopping,
            getGroupSendability: (gid) => this.getGroupSendability(gid),
            onSendabilityChanged: (gid, status, reason, timestamp) => {
              this.groupSendability.set(gid, status);
              this.emitAdapterEvent({
                type: 'group.sendabilityChanged',
                platform: 'qqbot',
                groupId: gid,
                status,
                reason,
                timestamp,
              });
            },
            onGatewayOfflineError: () => {
              this.gatewayClient?.requestReconnectIfUnhealthy();
            },
            info: this.info,
            errorOut: this.errorOut,
            ...(this.options.beforeLocalFileOpenForTests !== undefined
              ? { beforeLocalFileOpenForTests: this.options.beforeLocalFileOpenForTests }
              : {}),
          })
        : null;

      const gatewayClient = new QqbotGatewayClient({
        httpClient,
        tokenManager,
        intents: this.options.intents ?? QQBOT_INTENT_GROUP_AND_C2C_EVENT,
        shard: [...DEFAULT_QQBOT_SHARD],
        ...(this.options.initialReconnectDelayMs !== undefined
          ? { initialReconnectDelayMs: this.options.initialReconnectDelayMs }
          : {}),
        ...(this.options.maxReconnectDelayMs !== undefined
          ? { maxReconnectDelayMs: this.options.maxReconnectDelayMs }
          : {}),
        ...(this.options.backoffFactor !== undefined
          ? { backoffFactor: this.options.backoffFactor }
          : {}),
        ...(this.options.jitterRatio !== undefined
          ? { jitterRatio: this.options.jitterRatio }
          : {}),
        ...(this.options.stableConnectionMs !== undefined
          ? { stableConnectionMs: this.options.stableConnectionMs }
          : {}),
        ...(this.options.authHintThreshold !== undefined
          ? { authHintThreshold: this.options.authHintThreshold }
          : {}),
        stopTimeoutMs: this.stopTimeoutMs,
        ...(allowLoopbackGateway ? { allowLoopbackForTests: true } : {}),
        clock: this.clock,
        ...(this.options.random !== undefined ? { random: this.options.random } : {}),
        ...(this.options.webSocketFactory !== undefined
          ? { webSocketFactory: this.options.webSocketFactory }
          : {}),
        info: this.info,
        errorOut: this.errorOut,
        onReady: (ready) => {
          if (this.stopping) {
            rejectReady(new Error('QQ Bot 适配器在就绪前已停止'));
            return;
          }
          const uid = ready.userId?.trim() ?? '';
          if (uid.length === 0) {
            const err = new Error('READY 事件缺少有效的 user.id，无法确定 selfUserId');
            gatewayClient.notifyFatalError(err);
            rejectReady(err);
            return;
          }
          this._selfUserId = uid;
          const uname = ready.username?.trim();
          this._selfDisplayName = uname && uname.length > 0 ? uname : undefined;
          if (this.allowSend) {
            this.info(
              `[qqbot] 运行模式=可发送 (allowSend=true, sendMode=${this.sendMode}, allowlist=${this.allowedGroupsSet.size} 个群)`,
            );
          } else {
            this.info('[qqbot] 运行模式=严格只读 (allowSend=false，已禁用所有发消息与上传路径)');
          }
          resolveReady();
        },
        onDispatch: (dispatch) => {
          this.handleDispatchEvent(dispatch);
        },
        onFatalError: (err) => {
          if (
            err instanceof QqbotFatalGatewayError &&
            (err.closeCode === 4914 || err.closeCode === 4915)
          ) {
            const nowMs = this.clock.now();
            for (const gid of this.allowedGroupsSet) {
              this.groupSendability.set(gid, 'muted');
              this.emitAdapterEvent({
                type: 'group.sendabilityChanged',
                platform: 'qqbot',
                groupId: gid,
                status: 'muted',
                reason: `gateway_close_${err.closeCode}`,
                timestamp: nowMs,
              });
            }
          }
          rejectReady(err);
        },
      });
      this.gatewayClient = gatewayClient;

      if (this.stopping) {
        throw new Error('QQ Bot 适配器在就绪前已停止');
      }

      gatewayClient.start();
      void gatewayClient.waitForCompletion().then(
        () => {
          rejectReady(new Error('QQ Bot 网关在就绪前已停止连接'));
        },
        (err: unknown) => {
          rejectReady(err instanceof Error ? err : new Error(String(err)));
        },
      );

      await readyPromise.promise;
    } catch (error: unknown) {
      await this.stop();
      throw error;
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopping = true;
    this.rejectPendingStart?.(new Error('QQ Bot 适配器在就绪前已停止'));
    this.rejectPendingStart = null;

    if (!this.started && this.gatewayClient === null && this.outboundClient === null) {
      this._selfDisplayName = undefined;
      return Promise.resolve();
    }

    const op = (async () => {
      const outbound = this.outboundClient;
      this.outboundClient = null;
      if (outbound !== null && outbound.getInFlightCount() > 0) {
        await outbound.drainInFlightSends(this.stopTimeoutMs);
      }

      const gw = this.gatewayClient;
      this.gatewayClient = null;
      this.tokenManager = null;
      if (gw !== null) {
        await gw.stop();
      }
      this._selfDisplayName = undefined;
      this.started = false;
    })().finally(() => {
      this._selfDisplayName = undefined;
      if (this.stopPromise === op) {
        this.stopPromise = null;
      }
    });

    this.stopPromise = op;
    return op;
  }

  onEvent(handler: AdapterEventHandler): Unsubscribe {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onMessage(handler: MessageHandler): Unsubscribe {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  getSendPolicy(groupId: string, context?: SendPolicyQueryContext): SendPolicy {
    const cleanGroupId = groupId.trim();
    const nowMs = this.clock.now();
    const effectiveMode = this.outboundClient?.getEffectiveSendMode(cleanGroupId) ?? this.sendMode;

    let token =
      context?.idempotencyKey !== undefined && this.outboundClient !== null
        ? this.outboundClient.getActiveBindingPolicyToken(
            cleanGroupId,
            context.idempotencyKey,
            nowMs,
          )
        : null;

    if (token === null) {
      token =
        context?.passiveToken !== undefined
          ? this.passiveTokenPool.getToken(cleanGroupId, context.passiveToken, nowMs)
          : this.passiveTokenPool.getPolicyTokenForGroup(cleanGroupId, nowMs);
    }

    if (effectiveMode === 'free') {
      return {
        mode: 'free',
        ...(token !== null ? { passiveToken: token } : {}),
      };
    }

    return {
      mode: 'passive-only',
      passiveToken: token,
    };
  }

  countOutboundSubMessages(message: OutgoingMessage): number {
    return this.outboundClient !== null
      ? this.outboundClient.countOutboundSubMessages(message)
      : countQqbotOutboundSubMessages(message);
  }

  sendGroupMessage(groupId: string, message: OutgoingMessage): Promise<SendMessageResult> {
    if (!this.allowSend) {
      return Promise.reject(
        new RejectedError({
          reason: 'capability_unsupported',
          retryable: false,
          message: 'QQ Bot 适配器当前处于严格只读模式（qqbot.allowSend=false，已禁用发送路径）',
        }),
      );
    }
    if (this.outboundClient === null || !this.started || this.stopping) {
      return Promise.reject(
        new RejectedError({
          reason: 'other',
          retryable: false,
          message: 'QQ Bot 适配器尚未就绪或已停止，无法发送消息',
        }),
      );
    }
    return this.outboundClient.sendGroupMessage(groupId, message);
  }

  private emitAdapterEvent(event: AdapterEvent): void {
    const sanitizeCallbackError = (err: unknown): string => {
      const msg = err instanceof Error ? err.message : String(err);
      return redactErrorTextForLog(scrubSecrets(msg, this.tokenManager?.getSecrets() ?? []), false);
    };

    for (const handler of this.eventHandlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) {
          void result.catch((err: unknown) => {
            this.errorOut(`[qqbot] 事件处理异常: ${sanitizeCallbackError(err)}`);
          });
        }
      } catch (err: unknown) {
        this.errorOut(`[qqbot] 事件处理异常: ${sanitizeCallbackError(err)}`);
      }
    }

    if (event.type === 'message.created') {
      for (const handler of this.messageHandlers) {
        try {
          const result = handler(event.message);
          if (result instanceof Promise) {
            void result.catch((err: unknown) => {
              this.errorOut(`[qqbot] 消息处理异常: ${sanitizeCallbackError(err)}`);
            });
          }
        } catch (err: unknown) {
          this.errorOut(`[qqbot] 消息处理异常: ${sanitizeCallbackError(err)}`);
        }
      }
    }
  }

  private handleDispatchEvent(dispatch: QqbotDispatchEvent): void {
    if (this.stopping) {
      return;
    }

    if (dispatch.t === 'GROUP_MESSAGE_CREATE' || dispatch.t === 'GROUP_AT_MESSAGE_CREATE') {
      if (!isPlainObject(dispatch.d)) {
        return;
      }
      const rawMsgId = asNonEmptyString(dispatch.d['id']);
      const rawGroupId = asNonEmptyString(dispatch.d['group_openid']);
      if (rawMsgId === undefined || rawGroupId === undefined) {
        return;
      }

      // Deduplicate by (group_openid, msg_id) BEFORE normalizing or updating PassiveTokenPool
      // so duplicate gateway pushes never re-emit events or reset nextSeq/remainingUses.
      if (this.passiveTokenPool.hasSeenMessageId(rawGroupId, rawMsgId)) {
        return;
      }

      const normalized = normalizeQqbotGroupMessageEvent({
        event: dispatch,
        selfUserId: this._selfUserId,
        msgIdxMap: this.msgIdxMap,
        nowMs: dispatch.receivedAt,
        ...(this.options.inboundLimits !== undefined ? { limits: this.options.inboundLimits } : {}),
        onWarn: (warning) => {
          this.errorOut(scrubSecrets(warning, this.tokenManager?.getSecrets() ?? []));
        },
      });
      if (normalized === null) {
        return;
      }

      const msg: ChatMessage = normalized.message;
      const inserted = this.passiveTokenPool.registerInboundMessage({
        groupId: msg.groupId,
        msgId: msg.messageId,
        eventTimestampMs: msg.timestamp,
        receivedAt: dispatch.receivedAt,
        isSelf: msg.isSelf,
      });
      if (!inserted) {
        return;
      }

      this.emitAdapterEvent({
        type: 'message.created',
        message: msg,
      });
      return;
    }

    if (dispatch.t === 'GROUP_ADD_ROBOT' && isPlainObject(dispatch.d)) {
      const groupId = asNonEmptyString(dispatch.d['group_openid']);
      if (groupId === undefined) {
        return;
      }
      const eventTimestampMs = parseQqbotTimestampMs(dispatch.d['timestamp'], dispatch.receivedAt);
      const eventId = asNonEmptyString(dispatch.id);
      if (eventId !== undefined) {
        this.passiveTokenPool.registerInboundEvent({
          groupId,
          eventId,
          sourceEvent: 'GROUP_ADD_ROBOT',
          eventTimestampMs,
          receivedAt: dispatch.receivedAt,
        });
      }
      this.groupSendability.set(groupId, 'sendable');
      const event: GroupSendabilityChangedEvent = {
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId,
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: eventTimestampMs,
        raw: dispatch.d,
      };
      this.emitAdapterEvent(event);
      return;
    }

    if (dispatch.t === 'GROUP_DEL_ROBOT' && isPlainObject(dispatch.d)) {
      const groupId = asNonEmptyString(dispatch.d['group_openid']);
      if (groupId === undefined) {
        return;
      }
      this.groupSendability.set(groupId, 'removed');
      const event: GroupSendabilityChangedEvent = {
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId,
        status: 'removed',
        reason: 'group_del_robot',
        timestamp: parseQqbotTimestampMs(dispatch.d['timestamp'], dispatch.receivedAt),
        raw: dispatch.d,
      };
      this.emitAdapterEvent(event);
      return;
    }

    // GROUP_MSG_REJECT and GROUP_MSG_RECEIVE only describe notification push state;
    // they MUST NOT emit group.sendabilityChanged.
    if (dispatch.t === 'GROUP_MSG_REJECT' && isPlainObject(dispatch.d)) {
      const groupId = asNonEmptyString(dispatch.d['group_openid']);
      if (groupId !== undefined) {
        this.inboundPushStates.set(groupId, 'rejected');
      }
      return;
    }

    if (dispatch.t === 'GROUP_MSG_RECEIVE' && isPlainObject(dispatch.d)) {
      const groupId = asNonEmptyString(dispatch.d['group_openid']);
      if (groupId !== undefined) {
        this.inboundPushStates.set(groupId, 'enabled');
        const eventId = asNonEmptyString(dispatch.id);
        if (eventId !== undefined) {
          this.passiveTokenPool.registerInboundEvent({
            groupId,
            eventId,
            sourceEvent: 'GROUP_MSG_RECEIVE',
            eventTimestampMs: parseQqbotTimestampMs(dispatch.d['timestamp'], dispatch.receivedAt),
            receivedAt: dispatch.receivedAt,
          });
        }
      }
      return;
    }

    if (dispatch.t === 'INTERACTION_CREATE' && isPlainObject(dispatch.d)) {
      const groupId = asNonEmptyString(dispatch.d['group_openid']);
      const eventId = asNonEmptyString(dispatch.id);
      if (groupId !== undefined && eventId !== undefined) {
        this.passiveTokenPool.registerInboundEvent({
          groupId,
          eventId,
          sourceEvent: 'INTERACTION_CREATE',
          eventTimestampMs: parseQqbotTimestampMs(dispatch.d['timestamp'], dispatch.receivedAt),
          receivedAt: dispatch.receivedAt,
        });
      }
    }
  }
}
