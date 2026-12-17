import { randomUUID } from 'node:crypto';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import {
  RejectedError,
  UnknownOutcomeError,
  type AdapterCapabilities,
  type AdapterEvent,
  type AdapterEventHandler,
  type FetchHistoryOptions,
  type GroupMemberInfo,
  type GroupSendabilityStatus,
  type MessageHandler,
  type ObservableEventsCapabilities,
  type PlatformAdapter,
  type SendMessageResult,
  type SendPolicy,
  type Unsubscribe,
} from '../../core/adapter.js';
import {
  DEFAULT_SENDER_NICKNAME,
  abbreviateUserId,
  type ChatMessage,
  type ChatSender,
  type OutgoingMessage,
  type Segment,
} from '../../core/events.js';
import { SystemClock, type SimClock } from './clock.js';
import {
  SIM_NICK_USER_ID_PREFIX,
  formatSegmentsForSim,
  parseSimBodySegments,
  parseSimInputLine,
} from './parser.js';
import { loadJsonlScriptFile, type SimScriptEntry } from './script.js';

export type SimOutputWriter = (line: string) => void;

export interface SimReplayOptions {
  intervalMs?: number;
  signal?: AbortSignal;
}

export interface SimCapabilitiesOverride extends Partial<
  Omit<AdapterCapabilities, 'observableEvents'>
> {
  observableEvents?: Partial<ObservableEventsCapabilities>;
}

export type SimSendOutcome = 'confirm' | RejectedError | UnknownOutcomeError;

export interface SimAdapterOptions {
  groupId?: string;
  botUserId?: string;
  botNickname?: string | (() => string);
  extraBotMentions?: readonly string[] | (() => readonly string[]);
  refreshBotIdentity?: () => Promise<unknown>;
  showMessageIndex?: boolean;
  defaultNickname?: string;
  input?: NodeJS.ReadableStream | null;
  output?: SimOutputWriter | NodeJS.WritableStream;
  enableStdin?: boolean;
  scriptPath?: string;
  scriptEntries?: readonly SimScriptEntry[];
  defaultIntervalMs?: number;
  clock?: SimClock;
  capabilities?: SimCapabilitiesOverride;
  sendPolicy?: SendPolicy | ((groupId: string) => SendPolicy);
  onSend?: (groupId: string, message: OutgoingMessage) => SimSendOutcome | Promise<SimSendOutcome>;
  onError?: (error: unknown) => void;
}

const DEFAULT_OBSERVABLE_EVENTS: ObservableEventsCapabilities = {
  messageCreated: true,
  messageRecalled: true,
  messageUpdated: true,
  groupSendabilityChanged: true,
};

const DEFAULT_CAPABILITIES: AdapterCapabilities = {
  canReadAllMessages: true,
  canSendImage: true,
  canSendSticker: true,
  canFetchHistory: true,
  canPoke: true,
  canReact: true,
  observableEvents: DEFAULT_OBSERVABLE_EVENTS,
};

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function normalizeOutputWriter(
  output: SimOutputWriter | NodeJS.WritableStream | undefined,
): SimOutputWriter {
  if (typeof output === 'function') {
    return output;
  }
  if (output !== undefined) {
    return (line: string) => {
      output.write(`${line}\n`);
    };
  }
  return (line: string) => {
    console.log(line);
  };
}

export function deriveSimUserId(nickname: string): string {
  const sanitized = nickname
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return sanitized.length > 0
    ? `${SIM_NICK_USER_ID_PREFIX}${sanitized}`
    : `${SIM_NICK_USER_ID_PREFIX}anon`;
}

type SimAdapterState = 'idle' | 'starting' | 'running' | 'stopping';

function safeIncrementRevision(revision: number): number {
  return revision < Number.MAX_SAFE_INTEGER ? revision + 1 : Number.MAX_SAFE_INTEGER;
}

function extractReplyTargetFromSegments(
  segments: readonly Segment[],
  fallback?: string,
): string | undefined {
  for (const seg of segments) {
    if (seg.type === 'reply' && seg.messageId.length > 0) {
      return seg.messageId;
    }
  }
  return fallback;
}

export class SimAdapter implements PlatformAdapter {
  public readonly platform = 'sim' as const;
  public readonly selfUserId: string;
  public readonly capabilities: AdapterCapabilities;

  private readonly groupId: string;
  private readonly botNicknameSource: string | (() => string);
  private readonly extraBotMentionsSource: readonly string[] | (() => readonly string[]);
  private readonly refreshBotIdentityHook: (() => Promise<unknown>) | undefined;
  private readonly showMessageIndex: boolean;
  private readonly defaultNickname: string;
  private readonly inputStream: NodeJS.ReadableStream | null;
  private readonly writeOutput: SimOutputWriter;
  private readonly enableStdin: boolean;
  private readonly scriptPath: string | undefined;
  private readonly scriptEntries: readonly SimScriptEntry[] | undefined;
  private readonly defaultIntervalMs: number;
  private readonly clock: SimClock;
  private readonly onSendHook: SimAdapterOptions['onSend'];
  private readonly onError: (error: unknown) => void;

  private readonly eventHandlers = new Set<AdapterEventHandler>();
  private readonly historyByGroup = new Map<string, ChatMessage[]>();
  private readonly historyHasCreated = new Set<string>();
  private readonly membersByGroup = new Map<string, Map<string, GroupMemberInfo>>();
  private readonly usedMessageIds = new Set<string>();
  private readonly groupSendability = new Map<string, GroupSendabilityStatus>();
  private readonly sendPolicyByGroup = new Map<string, SendPolicy>();
  private readonly consumedPassiveUses = new Map<string, number>();
  private readonly defaultSendPolicy: SendPolicy | ((groupId: string) => SendPolicy);
  private readonly queuedSendOutcomes: SimSendOutcome[] = [];

  private state: SimAdapterState = 'idle';
  private readonly runId = randomUUID();
  private messageSeq = 0;
  private lastEventAtMs: number | null = null;
  private abortController: AbortController | null = null;
  private rl: ReadlineInterface | null = null;
  private detachInputListeners: (() => void) | null = null;
  private replayPromise: Promise<void> | null = null;
  private inputClosePromise: Promise<void> | null = null;
  private dispatchQueue: Promise<void> = Promise.resolve();
  private identityRefreshedForNextEmission = false;

  constructor(options: SimAdapterOptions = {}) {
    this.groupId = options.groupId ?? 'sim-group-1';
    this.selfUserId = options.botUserId ?? 'sim-bot';
    this.botNicknameSource = options.botNickname ?? 'Bot';
    this.extraBotMentionsSource =
      typeof options.extraBotMentions === 'function'
        ? options.extraBotMentions
        : options.extraBotMentions !== undefined
          ? [...options.extraBotMentions]
          : [];
    this.refreshBotIdentityHook = options.refreshBotIdentity;
    this.showMessageIndex = options.showMessageIndex ?? false;
    this.defaultNickname = options.defaultNickname ?? '群友';
    this.enableStdin =
      options.enableStdin ??
      (options.scriptPath === undefined && options.scriptEntries === undefined);
    this.inputStream =
      options.input !== undefined ? options.input : this.enableStdin ? process.stdin : null;
    this.writeOutput = normalizeOutputWriter(options.output);
    this.scriptPath = options.scriptPath;
    this.scriptEntries = options.scriptEntries;
    this.defaultIntervalMs = options.defaultIntervalMs ?? 500;
    this.clock = options.clock ?? new SystemClock();
    this.defaultSendPolicy = options.sendPolicy ?? { mode: 'free' };
    this.onSendHook = options.onSend;
    this.onError =
      options.onError ??
      ((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[sim] error: ${message}`);
      });

    this.capabilities = {
      ...DEFAULT_CAPABILITIES,
      ...options.capabilities,
      observableEvents: {
        ...DEFAULT_OBSERVABLE_EVENTS,
        ...options.capabilities?.observableEvents,
      },
    };

    this.recordMember(this.groupId, {
      groupId: this.groupId,
      userId: this.selfUserId,
      nickname: this.resolveBotNickname(),
      role: 'member',
    });
  }

  get lifecycleSignal(): AbortSignal | undefined {
    return this.abortController?.signal;
  }

  setSendPolicy(groupId: string, policy: SendPolicy): void {
    this.sendPolicyByGroup.set(groupId, policy);
    const groupPrefix = `${groupId}\0`;
    for (const key of this.consumedPassiveUses.keys()) {
      if (key.startsWith(groupPrefix)) {
        this.consumedPassiveUses.delete(key);
      }
    }
  }

  getSendPolicy(groupId: string): SendPolicy {
    const explicit = this.sendPolicyByGroup.get(groupId);
    const rawPolicy =
      explicit !== undefined
        ? explicit
        : typeof this.defaultSendPolicy === 'function'
          ? this.defaultSendPolicy(groupId)
          : this.defaultSendPolicy;

    if (
      rawPolicy.mode !== 'passive-only' ||
      rawPolicy.passiveToken === undefined ||
      rawPolicy.passiveToken === null ||
      rawPolicy.passiveToken.remainingUses === undefined
    ) {
      return rawPolicy;
    }

    const usedCount =
      this.consumedPassiveUses.get(`${groupId}\0${rawPolicy.passiveToken.token}`) ?? 0;
    return {
      mode: 'passive-only',
      passiveToken: {
        ...rawPolicy.passiveToken,
        remainingUses: Math.max(0, rawPolicy.passiveToken.remainingUses - usedCount),
      },
    };
  }

  queueSendOutcome(outcome: SimSendOutcome): void {
    this.queuedSendOutcomes.push(outcome);
  }

  getGroupSendability(groupId: string): GroupSendabilityStatus {
    return this.groupSendability.get(groupId) ?? 'sendable';
  }

  private resolveBotNickname(): string {
    return typeof this.botNicknameSource === 'function'
      ? this.botNicknameSource()
      : this.botNicknameSource;
  }

  private resolveExtraBotMentions(): readonly string[] {
    return typeof this.extraBotMentionsSource === 'function'
      ? this.extraBotMentionsSource()
      : this.extraBotMentionsSource;
  }

  private async refreshBotIdentityIfNeeded(): Promise<boolean> {
    if (this.refreshBotIdentityHook === undefined) {
      return false;
    }
    try {
      await this.refreshBotIdentityHook();
      return true;
    } catch {
      return false;
    }
  }

  consumeBotIdentityRefresh(): boolean {
    const refreshed = this.identityRefreshedForNextEmission;
    this.identityRefreshedForNextEmission = false;
    return refreshed;
  }

  get selfDisplayName(): string {
    return this.resolveBotNickname();
  }

  async start(): Promise<void> {
    if (this.state !== 'idle') {
      throw new Error(`SimAdapter is already ${this.state}`);
    }

    // Register running/starting state and AbortController synchronously before any await
    // so parallel start() calls or stop() during file I/O are handled deterministically.
    this.state = 'starting';
    const controller = new AbortController();
    this.abortController = controller;

    let loadedScript: SimScriptEntry[] | undefined;
    try {
      loadedScript =
        this.scriptEntries !== undefined
          ? [...this.scriptEntries]
          : this.scriptPath !== undefined
            ? await loadJsonlScriptFile(this.scriptPath)
            : undefined;
    } catch (error: unknown) {
      if (this.abortController === controller) {
        this.abortController = null;
        this.state = 'idle';
      }
      throw error;
    }

    if (controller.signal.aborted || this.state !== 'starting') {
      return;
    }

    this.state = 'running';

    if (this.enableStdin && this.inputStream !== null) {
      this.attachStdinReader(this.inputStream);
    }

    if (loadedScript !== undefined) {
      this.replayPromise = this.replayScript(loadedScript, {
        intervalMs: this.defaultIntervalMs,
        signal: controller.signal,
      }).catch((error: unknown) => {
        if (!isAbortError(error)) {
          this.onError(error);
          throw error;
        }
      });
    }
  }

  async stop(): Promise<void> {
    if (this.state === 'idle') {
      return;
    }

    this.state = 'stopping';
    this.abortController?.abort();

    if (this.detachInputListeners !== null) {
      this.detachInputListeners();
      this.detachInputListeners = null;
    }

    if (this.rl !== null) {
      this.rl.close();
      this.rl = null;
    }

    if (
      this.inputStream !== null &&
      this.inputStream === process.stdin &&
      typeof (this.inputStream as NodeJS.ReadStream).pause === 'function'
    ) {
      (this.inputStream as NodeJS.ReadStream).pause();
    }

    if (this.replayPromise !== null) {
      try {
        await this.replayPromise;
      } catch (error: unknown) {
        if (!isAbortError(error)) {
          throw error;
        }
      } finally {
        this.replayPromise = null;
      }
    }

    await this.dispatchQueue;
    this.abortController = null;
    this.inputClosePromise = null;
    this.state = 'idle';
  }

  onEvent(handler: AdapterEventHandler): Unsubscribe {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onMessage(handler: MessageHandler): Unsubscribe {
    return this.onEvent(async (event) => {
      if (event.type === 'message.created') {
        await handler(event.message);
      }
    });
  }

  async waitForReplay(): Promise<void> {
    if (this.replayPromise !== null) {
      await this.replayPromise;
    }
    await this.dispatchQueue;
  }

  async waitForInputClose(): Promise<void> {
    if (this.inputClosePromise !== null) {
      await this.inputClosePromise;
    }
    await this.dispatchQueue;
  }

  async pushInputLine(line: string): Promise<ChatMessage | null> {
    if (line.trim().length === 0) {
      return null;
    }
    const refreshed = await this.refreshBotIdentityIfNeeded();
    const parsed = parseSimInputLine(line, {
      defaultNickname: this.defaultNickname,
      botUserId: this.selfUserId,
      botNickname: this.resolveBotNickname(),
      extraBotMentions: this.resolveExtraBotMentions(),
      resolveReplyTarget: (raw) => this.resolveReplyReference(this.groupId, raw),
    });
    if (parsed === null) {
      return null;
    }

    const message = this.buildInboundMessage({
      nickname: parsed.nickname,
      ...(parsed.userId !== undefined ? { userId: parsed.userId } : {}),
      segments: parsed.segments,
    });
    if (refreshed) {
      this.identityRefreshedForNextEmission = true;
    }
    try {
      await this.emitEvent({ type: 'message.created', message });
    } finally {
      this.identityRefreshedForNextEmission = false;
    }
    return message;
  }

  async replayScriptFile(filePath: string, options?: SimReplayOptions): Promise<void> {
    const entries = await loadJsonlScriptFile(filePath);
    await this.replayScript(entries, options);
  }

  async replayScript(
    entries: readonly SimScriptEntry[],
    options?: SimReplayOptions,
  ): Promise<void> {
    for (const entry of entries) {
      if (
        (entry.event === undefined || entry.event === 'message.created') &&
        entry.messageId !== undefined
      ) {
        this.usedMessageIds.add(entry.messageId);
      }
    }

    const fallbackInterval = options?.intervalMs ?? this.defaultIntervalMs;
    const internalSignal = this.abortController?.signal;
    const externalSignal = options?.signal;
    const signal =
      internalSignal !== undefined && externalSignal !== undefined
        ? AbortSignal.any([internalSignal, externalSignal])
        : (internalSignal ?? externalSignal);

    for (let i = 0; i < entries.length; i += 1) {
      if (this.state !== 'running' || signal?.aborted) {
        return;
      }

      const entry = entries[i];
      if (!entry) {
        continue;
      }

      const explicitDelay = entry.delayMs ?? entry.intervalMs;
      const waitMs = explicitDelay !== undefined ? explicitDelay : i === 0 ? 0 : fallbackInterval;

      if (waitMs > 0) {
        try {
          await this.clock.sleep(waitMs, signal);
        } catch (error: unknown) {
          if (signal?.aborted || isAbortError(error)) {
            return;
          }
          throw error;
        }
      }

      if (this.state !== 'running' || signal?.aborted) {
        return;
      }

      const refreshed = await this.refreshBotIdentityIfNeeded();
      if (this.state !== 'running' || signal?.aborted) {
        return;
      }

      const event = this.buildScriptEvent(entry);
      if (refreshed) {
        this.identityRefreshedForNextEmission = true;
      }
      try {
        await this.emitEvent(event);
      } finally {
        this.identityRefreshedForNextEmission = false;
      }
    }
  }

  async sendGroupMessage(groupId: string, message: OutgoingMessage): Promise<SendMessageResult> {
    if (this.state !== 'running') {
      throw new RejectedError({
        reason: 'other',
        retryable: false,
        message: 'SimAdapter is not running',
      });
    }

    const sendability = this.getGroupSendability(groupId);
    if (sendability === 'muted') {
      throw new RejectedError({
        reason: 'muted',
        retryable: false,
        message: `Group ${groupId} is muted`,
      });
    }
    if (sendability === 'removed') {
      throw new RejectedError({
        reason: 'removed',
        retryable: false,
        message: `Bot was removed from group ${groupId}`,
      });
    }

    const now = this.clock.now();
    const policy = this.getSendPolicy(groupId);
    let confirmedPassiveTokenKey: string | null = null;
    if (policy.mode === 'passive-only') {
      const activeToken = policy.passiveToken;
      if (
        activeToken === undefined ||
        activeToken === null ||
        activeToken.expiresAt <= now ||
        (activeToken.remainingUses !== undefined && activeToken.remainingUses <= 0) ||
        message.passiveToken === undefined ||
        message.passiveToken !== activeToken.token
      ) {
        throw new RejectedError({
          reason: 'invalid_passive_token',
          retryable: false,
          message: `Passive-only mode requires a valid non-expired passiveToken for group ${groupId}`,
        });
      }

      if (activeToken.remainingUses !== undefined) {
        confirmedPassiveTokenKey = `${groupId}\0${activeToken.token}`;
      }
    }

    const queuedOutcome = this.queuedSendOutcomes.shift();
    if (queuedOutcome instanceof RejectedError || queuedOutcome instanceof UnknownOutcomeError) {
      throw queuedOutcome;
    }

    const botNickname = this.resolveBotNickname();

    if (this.onSendHook !== undefined) {
      let hookOutcome: SimSendOutcome;
      try {
        hookOutcome = await this.onSendHook(groupId, message);
      } catch (error: unknown) {
        if (error instanceof RejectedError || error instanceof UnknownOutcomeError) {
          throw error;
        }
        throw new UnknownOutcomeError({
          reason: 'send_hook_error',
          message: error instanceof Error ? error.message : String(error),
          cause: error,
        });
      }
      if (hookOutcome instanceof RejectedError || hookOutcome instanceof UnknownOutcomeError) {
        throw hookOutcome;
      }
    }

    const delayMs = this.computeAndAdvanceEventDelay(now);
    const messageId = this.nextMessageId();

    const segments: Segment[] =
      message.replyTo !== undefined && !message.segments.some((seg) => seg.type === 'reply')
        ? [{ type: 'reply', messageId: message.replyTo }, ...message.segments]
        : [...message.segments];

    const formatted = formatSegmentsForSim(segments);
    const recorded: ChatMessage = {
      platform: this.platform,
      groupId,
      messageId,
      sender: {
        userId: this.selfUserId,
        nickname: botNickname,
      },
      timestamp: now,
      segments,
      ...(message.replyTo !== undefined ? { replyToMessageId: message.replyTo } : {}),
      isSelf: true,
    };

    try {
      const nextIndex = (this.historyByGroup.get(groupId)?.length ?? 0) + 1;
      const indexPrefix = this.showMessageIndex ? `[#${nextIndex}]` : '';
      this.writeOutput(
        `[sim]${indexPrefix}[${groupId}][+${delayMs}ms] ${botNickname}: ${formatted}`,
      );
    } catch (error: unknown) {
      if (error instanceof RejectedError) {
        throw error;
      }
      // Output callback may have emitted the message before throwing; persist to history
      // so history reflects emitted output while callers receive UnknownOutcomeError.
      this.recordMessage(recorded);
      throw error instanceof UnknownOutcomeError
        ? error
        : new UnknownOutcomeError({
            reason: 'output_callback_failed',
            message: error instanceof Error ? error.message : String(error),
            cause: error,
          });
    }

    this.recordMessage(recorded);
    if (confirmedPassiveTokenKey !== null) {
      const prevUsed = this.consumedPassiveUses.get(confirmedPassiveTokenKey) ?? 0;
      this.consumedPassiveUses.set(confirmedPassiveTokenKey, prevUsed + 1);
    }

    return {
      status: 'confirmed',
      messageId,
      timestamp: now,
    };
  }

  fetchHistory(groupId: string, options?: FetchHistoryOptions): Promise<ChatMessage[]> {
    if (!this.capabilities.canFetchHistory) {
      return Promise.reject(new Error('SimAdapter: fetchHistory is disabled by capabilities'));
    }

    const all = this.historyByGroup.get(groupId) ?? [];
    let endIndex = all.length;

    if (options?.beforeMessageId !== undefined) {
      const idx = all.findIndex((msg) => msg.messageId === options.beforeMessageId);
      endIndex = idx === -1 ? 0 : idx;
    }

    const slice = all.slice(0, endIndex);
    const limit = options?.limit;
    if (limit !== undefined && limit >= 0) {
      return Promise.resolve(slice.slice(Math.max(0, slice.length - limit)));
    }

    return Promise.resolve([...slice]);
  }

  getMemberInfo(groupId: string, userId: string): Promise<GroupMemberInfo | null> {
    const groupMembers = this.membersByGroup.get(groupId);
    const member = groupMembers?.get(userId);
    if (member !== undefined && groupMembers !== undefined && userId === this.selfUserId) {
      const nickname = this.resolveBotNickname();
      if (member.nickname !== nickname) {
        const updated = { ...member, nickname };
        groupMembers.set(userId, updated);
        return Promise.resolve(updated);
      }
    }
    return Promise.resolve(member ?? null);
  }

  poke(groupId: string, userId: string): Promise<void> {
    if (!this.capabilities.canPoke) {
      return Promise.reject(new Error('SimAdapter: poke is disabled by capabilities'));
    }

    const now = this.clock.now();
    const delayMs = this.computeAndAdvanceEventDelay(now);
    const member = this.membersByGroup.get(groupId)?.get(userId);
    const displayName =
      member?.card && member.card.trim().length > 0
        ? member.card
        : member?.nickname && member.nickname.trim().length > 0
          ? member.nickname
          : abbreviateUserId(userId);
    this.writeOutput(
      `[sim][${groupId}][+${delayMs}ms] * ${this.resolveBotNickname()} 戳了戳 ${displayName}`,
    );
    return Promise.resolve();
  }

  react(groupId: string, messageId: string, emojiId: string): Promise<void> {
    if (!this.capabilities.canReact) {
      return Promise.reject(new Error('SimAdapter: react is disabled by capabilities'));
    }

    const now = this.clock.now();
    const delayMs = this.computeAndAdvanceEventDelay(now);
    this.writeOutput(
      `[sim][${groupId}][+${delayMs}ms] * ${this.resolveBotNickname()} 对消息 ${messageId} 回应表情 ${emojiId}`,
    );
    return Promise.resolve();
  }

  private attachStdinReader(input: NodeJS.ReadableStream): void {
    const rl = createInterface({
      input,
      crlfDelay: Infinity,
      terminal: false,
    });
    this.rl = rl;

    const reportedErrors = new WeakSet<object>();
    const onStreamError = (error: unknown): void => {
      if (typeof error === 'object' && error !== null) {
        if (reportedErrors.has(error)) {
          return;
        }
        reportedErrors.add(error);
      }
      this.onError(error);
    };

    input.on('error', onStreamError);
    rl.on('error', onStreamError);

    this.detachInputListeners = () => {
      input.off('error', onStreamError);
      rl.off('error', onStreamError);
    };

    this.inputClosePromise = new Promise<void>((resolve) => {
      rl.on('line', (line: string) => {
        if (this.state !== 'running') {
          return;
        }
        this.dispatchQueue = this.dispatchQueue
          .then(async () => {
            if (this.state === 'running') {
              await this.pushInputLine(line);
            }
          })
          .catch((error: unknown) => {
            this.onError(error);
          });
      });

      rl.once('close', () => {
        this.detachInputListeners?.();
        this.detachInputListeners = null;
        if (this.rl === rl) {
          this.rl = null;
        }
        resolve();
      });
    });
  }

  private buildScriptEvent(entry: SimScriptEntry): AdapterEvent {
    const eventType = entry.event ?? 'message.created';
    const groupId = entry.groupId ?? this.groupId;
    const timestamp = entry.timestamp ?? this.clock.now();

    if (eventType === 'message.recalled') {
      const operatorId =
        entry.operatorId ??
        entry.userId ??
        (entry.nickname !== undefined ? deriveSimUserId(entry.nickname) : undefined);
      return {
        type: 'message.recalled',
        platform: this.platform,
        groupId,
        messageId: entry.messageId ?? '',
        ...(operatorId !== undefined ? { operatorId } : {}),
        timestamp,
      };
    }

    if (eventType === 'message.updated') {
      const segments =
        entry.segments !== undefined && entry.segments.length > 0
          ? [...entry.segments]
          : parseSimBodySegments(entry.text ?? '', {
              botUserId: this.selfUserId,
              botNickname: this.resolveBotNickname(),
              extraBotMentions: this.resolveExtraBotMentions(),
              resolveReplyTarget: (raw) => this.resolveReplyReference(groupId, raw),
            });
      const existing = this.historyByGroup
        .get(groupId)
        ?.find((item) => item.messageId === entry.messageId);
      const revision = entry.revision ?? (existing?.revision ?? 1) + 1;

      return {
        type: 'message.updated',
        platform: this.platform,
        groupId,
        messageId: entry.messageId ?? '',
        segments,
        revision,
        timestamp,
      };
    }

    if (eventType === 'group.sendabilityChanged') {
      return {
        type: 'group.sendabilityChanged',
        platform: this.platform,
        groupId,
        status: entry.status ?? 'sendable',
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...(entry.mutedUntil !== undefined ? { mutedUntil: entry.mutedUntil } : {}),
        timestamp,
      };
    }

    return {
      type: 'message.created',
      message: this.buildScriptMessage(entry),
    };
  }

  private buildScriptMessage(entry: SimScriptEntry): ChatMessage {
    const nickname = entry.sender?.nickname ?? entry.nickname ?? this.defaultNickname;
    const card = entry.sender?.card ?? entry.card;
    const isSelf = entry.isSelf ?? false;
    const isBot = entry.sender?.isBot ?? entry.isBot;
    const userId =
      entry.sender?.userId ??
      entry.userId ??
      (isSelf ? this.selfUserId : deriveSimUserId(nickname));

    let segments: Segment[];
    if (entry.segments !== undefined && entry.segments.length > 0) {
      segments = [...entry.segments];
    } else {
      const targetGroupId = entry.groupId ?? this.groupId;
      segments = parseSimBodySegments(entry.text ?? '', {
        botUserId: this.selfUserId,
        botNickname: this.resolveBotNickname(),
        extraBotMentions: this.resolveExtraBotMentions(),
        resolveReplyTarget: (raw) => this.resolveReplyReference(targetGroupId, raw),
      });
    }

    const replySegment = segments.find((seg) => seg.type === 'reply');
    const resolvedEntryReply =
      entry.replyToMessageId !== undefined
        ? (this.resolveReplyReference(entry.groupId ?? this.groupId, entry.replyToMessageId) ??
          entry.replyToMessageId)
        : undefined;
    const replyToMessageId = resolvedEntryReply ?? replySegment?.messageId;

    return this.buildInboundMessage({
      nickname,
      userId,
      ...(card !== undefined ? { card } : {}),
      ...(entry.groupId !== undefined ? { groupId: entry.groupId } : {}),
      ...(entry.messageId !== undefined ? { messageId: entry.messageId } : {}),
      ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      isSelf,
      ...(isBot !== undefined ? { isBot } : {}),
      ...(entry.isHistoryBackfill !== undefined
        ? { isHistoryBackfill: entry.isHistoryBackfill }
        : {}),
      ...(entry.revision !== undefined ? { revision: entry.revision } : {}),
      segments,
    });
  }

  private buildInboundMessage(params: {
    nickname: string;
    userId?: string;
    card?: string;
    groupId?: string;
    messageId?: string;
    timestamp?: number;
    replyToMessageId?: string;
    isSelf?: boolean;
    isBot?: boolean;
    isHistoryBackfill?: boolean;
    revision?: number;
    segments: Segment[];
  }): ChatMessage {
    const timestamp = params.timestamp ?? this.clock.now();
    const sender: ChatSender = {
      userId: params.userId ?? deriveSimUserId(params.nickname),
      nickname: params.nickname,
      ...(params.card !== undefined ? { card: params.card } : {}),
      ...(params.isBot !== undefined ? { isBot: params.isBot } : {}),
    };

    const replyToMessageId = extractReplyTargetFromSegments(
      params.segments,
      params.replyToMessageId,
    );
    const messageId = params.messageId ?? this.nextMessageId();
    this.usedMessageIds.add(messageId);

    return {
      platform: this.platform,
      groupId: params.groupId ?? this.groupId,
      messageId,
      sender,
      timestamp,
      segments: params.segments,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      isSelf: params.isSelf ?? false,
      ...(params.isHistoryBackfill !== undefined
        ? { isHistoryBackfill: params.isHistoryBackfill }
        : {}),
      ...(params.revision !== undefined ? { revision: params.revision } : {}),
    };
  }

  async emitEvent(event: AdapterEvent): Promise<void> {
    if (this.state !== 'running' || this.abortController?.signal.aborted) {
      return;
    }

    switch (event.type) {
      case 'message.created': {
        if (!this.capabilities.observableEvents.messageCreated) {
          return;
        }
        const msg = event.message;
        this.lastEventAtMs = msg.timestamp;
        this.recordMessage(msg);
        this.recordMember(msg.groupId, {
          groupId: msg.groupId,
          userId: msg.sender.userId,
          nickname: msg.sender.nickname ?? DEFAULT_SENDER_NICKNAME,
          ...(msg.sender.card !== undefined ? { card: msg.sender.card } : {}),
          role: 'member',
        });
        break;
      }
      case 'message.recalled': {
        if (!this.capabilities.observableEvents.messageRecalled) {
          return;
        }
        this.lastEventAtMs = event.timestamp;
        this.applyRecallToHistory(
          event.groupId,
          event.messageId,
          event.timestamp,
          event.operatorId,
        );
        break;
      }
      case 'message.updated': {
        if (!this.capabilities.observableEvents.messageUpdated) {
          return;
        }
        this.lastEventAtMs = event.timestamp;
        this.applyUpdateToHistory(
          event.groupId,
          event.messageId,
          event.segments,
          event.revision,
          event.timestamp,
        );
        break;
      }
      case 'group.sendabilityChanged': {
        if (!this.capabilities.observableEvents.groupSendabilityChanged) {
          return;
        }
        this.lastEventAtMs = event.timestamp;
        this.groupSendability.set(event.groupId, event.status);
        break;
      }
    }

    for (const handler of [...this.eventHandlers]) {
      if (this.state !== 'running' || this.abortController?.signal.aborted) {
        return;
      }
      try {
        await handler(event);
      } catch (error: unknown) {
        this.onError(error);
      }
    }
  }

  private applyRecallToHistory(
    groupId: string,
    messageId: string,
    recalledAt: number,
    operatorId?: string,
  ): void {
    this.usedMessageIds.add(messageId);
    let history = this.historyByGroup.get(groupId);
    if (history === undefined) {
      history = [];
      this.historyByGroup.set(groupId, history);
    }
    const index = history.findIndex((msg) => msg.messageId === messageId);
    if (index === -1) {
      history.push({
        platform: this.platform,
        groupId,
        messageId,
        sender: { userId: '', nickname: '' },
        timestamp: recalledAt,
        segments: [],
        isSelf: false,
        recalled: true,
        recalledAt,
        revision: 2,
        ...(operatorId !== undefined ? { recalledBy: operatorId } : {}),
      });
      return;
    }
    const current = history[index];
    if (!current || current.recalled) {
      return;
    }
    const recalledMessage: ChatMessage = {
      platform: current.platform,
      groupId: current.groupId,
      messageId: current.messageId,
      sender: current.sender,
      timestamp: current.timestamp,
      segments: [],
      isSelf: current.isSelf,
      ...(current.isHistoryBackfill !== undefined
        ? { isHistoryBackfill: current.isHistoryBackfill }
        : {}),
      recalled: true,
      recalledAt,
      revision: safeIncrementRevision(current.revision ?? 1),
      ...(operatorId !== undefined ? { recalledBy: operatorId } : {}),
    };
    history[index] = recalledMessage;
  }

  private applyUpdateToHistory(
    groupId: string,
    messageId: string,
    segments: Segment[],
    revision: number,
    timestamp: number,
  ): void {
    if (!Number.isSafeInteger(revision) || revision < 1) {
      return;
    }
    this.usedMessageIds.add(messageId);
    const replyToMessageId = extractReplyTargetFromSegments(segments);
    let history = this.historyByGroup.get(groupId);
    if (history === undefined) {
      history = [];
      this.historyByGroup.set(groupId, history);
    }
    const index = history.findIndex((msg) => msg.messageId === messageId);
    if (index === -1) {
      history.push({
        platform: this.platform,
        groupId,
        messageId,
        sender: { userId: '', nickname: '' },
        timestamp,
        segments: [...segments],
        ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
        isSelf: false,
        revision,
      });
      return;
    }
    const current = history[index];
    if (!current || current.recalled || revision <= (current.revision ?? 1)) {
      return;
    }
    const updated: ChatMessage = {
      platform: current.platform,
      groupId: current.groupId,
      messageId: current.messageId,
      sender: current.sender,
      timestamp: current.timestamp,
      segments: [...segments],
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      isSelf: current.isSelf,
      ...(current.isHistoryBackfill !== undefined
        ? { isHistoryBackfill: current.isHistoryBackfill }
        : {}),
      revision,
    };
    history[index] = updated;
  }

  private recordMessage(message: ChatMessage): void {
    this.usedMessageIds.add(message.messageId);
    const key = `${message.groupId}\0${message.messageId}`;
    const incomingRecalled = message.recalled === true;
    const incomingRevision = message.revision ?? 1;
    const normalizedReplyTo = incomingRecalled
      ? undefined
      : extractReplyTargetFromSegments(message.segments, message.replyToMessageId);
    const normalizedMessage: ChatMessage = {
      platform: message.platform,
      groupId: message.groupId,
      messageId: message.messageId,
      sender: message.sender,
      timestamp: message.timestamp,
      segments: incomingRecalled ? [] : [...message.segments],
      ...(normalizedReplyTo !== undefined ? { replyToMessageId: normalizedReplyTo } : {}),
      isSelf: message.isSelf,
      ...(message.isHistoryBackfill !== undefined
        ? { isHistoryBackfill: message.isHistoryBackfill }
        : {}),
      ...(message.revision !== undefined ? { revision: message.revision } : {}),
      ...(incomingRecalled ? { recalled: true } : {}),
      ...(incomingRecalled && message.recalledAt !== undefined
        ? { recalledAt: message.recalledAt }
        : {}),
      ...(incomingRecalled && message.recalledBy !== undefined
        ? { recalledBy: message.recalledBy }
        : {}),
    };

    let existing = this.historyByGroup.get(message.groupId);
    if (existing === undefined) {
      existing = [];
      this.historyByGroup.set(message.groupId, existing);
    }

    const index = existing.findIndex((item) => item.messageId === message.messageId);
    if (index === -1) {
      this.historyHasCreated.add(key);
      existing.push(normalizedMessage);
      return;
    }

    const current = existing[index];
    if (!current) {
      return;
    }

    const hasCreated = this.historyHasCreated.has(key);
    this.historyHasCreated.add(key);

    if (current.recalled) {
      if (!hasCreated) {
        existing[index] = {
          platform: current.platform,
          groupId: current.groupId,
          messageId: current.messageId,
          sender: normalizedMessage.sender,
          timestamp: normalizedMessage.timestamp,
          segments: [],
          isSelf: normalizedMessage.isSelf,
          recalled: true,
          ...(current.recalledAt !== undefined ? { recalledAt: current.recalledAt } : {}),
          ...(current.recalledBy !== undefined ? { recalledBy: current.recalledBy } : {}),
          revision: Math.max(current.revision ?? 2, safeIncrementRevision(incomingRevision)),
        };
      }
      return;
    }

    const currentRevision = current.revision ?? 1;
    if (incomingRecalled) {
      existing[index] = {
        platform: current.platform,
        groupId: current.groupId,
        messageId: current.messageId,
        sender: hasCreated ? current.sender : normalizedMessage.sender,
        timestamp: hasCreated ? current.timestamp : normalizedMessage.timestamp,
        segments: [],
        isSelf: hasCreated ? current.isSelf : normalizedMessage.isSelf,
        recalled: true,
        recalledAt: normalizedMessage.recalledAt ?? normalizedMessage.timestamp,
        ...(normalizedMessage.recalledBy !== undefined
          ? { recalledBy: normalizedMessage.recalledBy }
          : {}),
        revision: Math.max(currentRevision, incomingRevision),
      };
      return;
    }

    const preferIncomingContent = incomingRevision > currentRevision;
    const winningSegments = preferIncomingContent ? normalizedMessage.segments : current.segments;
    const winningReplyTo = preferIncomingContent
      ? normalizedMessage.replyToMessageId
      : current.replyToMessageId;
    const winningRevision = Math.max(currentRevision, incomingRevision);

    if (!hasCreated || preferIncomingContent) {
      existing[index] = {
        platform: current.platform,
        groupId: current.groupId,
        messageId: current.messageId,
        sender: hasCreated ? current.sender : normalizedMessage.sender,
        timestamp: hasCreated ? current.timestamp : normalizedMessage.timestamp,
        segments: [...winningSegments],
        ...(winningReplyTo !== undefined ? { replyToMessageId: winningReplyTo } : {}),
        isSelf: hasCreated ? current.isSelf : normalizedMessage.isSelf,
        ...(winningRevision > 1 ? { revision: winningRevision } : {}),
      };
    }
  }

  private recordMember(groupId: string, info: GroupMemberInfo): void {
    let members = this.membersByGroup.get(groupId);
    if (members === undefined) {
      members = new Map();
      this.membersByGroup.set(groupId, members);
    }
    members.set(info.userId, info);
  }

  private computeAndAdvanceEventDelay(now: number): number {
    const delayMs = this.lastEventAtMs !== null ? Math.max(0, now - this.lastEventAtMs) : 0;
    this.lastEventAtMs = now;
    return delayMs;
  }

  private resolveReplyReference(groupId: string, rawTarget: string): string | undefined {
    const trimmed = rawTarget.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const history = this.historyByGroup.get(groupId) ?? [];
    if (trimmed.startsWith('#')) {
      const idx = Number(trimmed.slice(1).trim());
      if (Number.isInteger(idx) && idx >= 1 && idx <= history.length) {
        return history[idx - 1]?.messageId;
      }
      return undefined;
    }
    if (/^\d+$/.test(trimmed)) {
      const direct = history.find((msg) => msg.messageId === trimmed);
      if (direct !== undefined) {
        return direct.messageId;
      }
      const idx = Number(trimmed);
      if (Number.isInteger(idx) && idx >= 1 && idx <= history.length) {
        return history[idx - 1]?.messageId;
      }
    }
    return trimmed;
  }

  private nextMessageId(): string {
    let candidate: string;
    do {
      this.messageSeq += 1;
      candidate = `sim-auto-${this.runId}-${this.messageSeq}`;
    } while (this.usedMessageIds.has(candidate));
    this.usedMessageIds.add(candidate);
    return candidate;
  }
}
