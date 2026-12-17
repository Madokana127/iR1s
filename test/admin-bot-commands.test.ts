import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  APP_SLUG,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AppConfig,
} from '../src/config/index.js';
import { AdminCommandHandler, parseAdminCommandFromMessage } from '../src/core/admin.js';
import { BudgetLedger } from '../src/core/budget.js';
import { extractPlainText, type ChatMessage, type OutgoingMessage } from '../src/core/events.js';
import type { SessionLogEntry } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const GROUP_ID = 'g-admin-bot';
const SELF_BOT_ID = 'sim-bot';
const HUMAN_ADMIN_ID = 'sim-admin-botcmd';
const HUMAN_MEMBER_ID = 'sim-member-botcmd';
const BOT_ISBOT_ID = 'bot-platform-other';
const KNOWN_BOT_ID = 'bot-known-only';

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop();
    if (cleanup !== undefined) {
      await cleanup();
    }
  }
});

function createTempDir(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-admin-bot-`)));
  activeCleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

class RecordingLlmClient implements LlmClient {
  readonly provider = 'fake-admin-bot';
  readonly kind = 'openai' as const;
  readonly model = 'fake-chat';
  readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    request: LlmChatRequest,
    index: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler?: (
      request: LlmChatRequest,
      index: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler =
      handler ??
      ((_request, index) => ({
        text: '',
        toolCalls: [
          {
            id: `admin-bot-call-${index}`,
            name: 'send_messages',
            arguments: { messages: [{ text: `正常回复-${index}` }] },
          },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
      }));
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve(this.handler(request, this.requests.length));
  }
}

function isMemoryRequest(request: LlmChatRequest): boolean {
  return (request.system ?? '').includes('群聊记忆整理助手');
}

function makeMessage(params: {
  readonly messageId: string;
  readonly senderUserId: string;
  readonly senderNickname?: string;
  readonly isBot?: boolean;
  readonly isSelf?: boolean;
  readonly isHistoryBackfill?: boolean;
  readonly text: string;
  readonly mentionBot?: boolean;
  readonly replyToMessageId?: string;
  readonly timestamp?: number;
}): ChatMessage {
  const segments: ChatMessage['segments'] =
    params.mentionBot === true
      ? [
          { type: 'at', userId: SELF_BOT_ID, name: '机器人' },
          { type: 'text', text: ` ${params.text}` },
        ]
      : [{ type: 'text', text: params.text }];
  return {
    platform: 'sim',
    groupId: GROUP_ID,
    messageId: params.messageId,
    sender: {
      userId: params.senderUserId,
      nickname: params.senderNickname ?? '群友',
      ...(params.isBot === true ? { isBot: true } : {}),
    },
    timestamp: params.timestamp ?? BASE_TIME,
    segments,
    isSelf: params.isSelf ?? false,
    ...(params.replyToMessageId !== undefined ? { replyToMessageId: params.replyToMessageId } : {}),
    ...(params.isHistoryBackfill === true ? { isHistoryBackfill: true } : {}),
  };
}

function buildConfig(options: {
  readonly dataDir: string;
  readonly adminUsers?: readonly { readonly platform: 'sim'; readonly userId: string }[];
  readonly knownBotIds?: readonly string[];
  readonly allowReplyToBots?: boolean;
  readonly memoryEnabled?: boolean;
}): AppConfig {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
  const budgetDefaults = createDefaultBudgetConfig();
  const sendDefaults = createDefaultSendConfig();
  const tier = {
    allowNonMention: false,
    baseProbability: 0,
    debounceMs: 0,
    maxCoalesceMs: 0,
  };
  return createAppConfigWithDefaults({
    adapter: 'sim',
    llm: {
      providers: [
        {
          name: 'fake-admin-bot',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-admin-bot', model: 'fake-chat' },
        vision: { provider: 'fake-admin-bot', model: 'fake-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [GROUP_ID] },
    admin: {
      users: [
        ...(options.adminUsers ?? [
          { platform: 'sim' as const, userId: HUMAN_ADMIN_ID },
          { platform: 'sim' as const, userId: BOT_ISBOT_ID },
          { platform: 'sim' as const, userId: KNOWN_BOT_ID },
        ]),
      ],
      commandPrefix: '/',
    },
    budget: {
      ...budgetDefaults,
      dailyTokens: 100_000,
      perGroupDailyTokens: 100_000,
    },
    behavior: {
      ...behaviorDefaults,
      knownBotIds: [...(options.knownBotIds ?? [KNOWN_BOT_ID])],
      allowReplyToBots: options.allowReplyToBots ?? true,
      botReplyMaxPerMinute: 100,
      botReplyMaxPerHour: 100,
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: 16,
      tiers: {
        quiet: { ...tier },
        normal: { ...tier },
        lively: { ...tier },
      },
      conversationContinuation: {
        ...behaviorDefaults.conversationContinuation,
        enabled: false,
      },
      dynamicTiming: {
        ...behaviorDefaults.dynamicTiming,
        enabled: false,
      },
      semanticJudgment: {
        ...behaviorDefaults.semanticJudgment,
        enabled: false,
      },
    },
    humanize: {
      ...humanizeDefaults,
      enableSplit: false,
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
    },
    send: {
      ...sendDefaults,
      accountPerMinute: 1_000,
      groupPerMinute: 1_000,
      dailyMaxMessages: 10_000,
    },
    media: { enabled: false },
    memory:
      options.memoryEnabled === true
        ? {
            enabled: true,
            profiles: { enabled: true },
            summary: { minNewMessages: 10, minIntervalMinutes: 1 },
          }
        : { enabled: false, profiles: { enabled: false } },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  });
}

interface SentRecord {
  readonly groupId: string;
  readonly text: string;
}

interface Harness {
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly llm: RecordingLlmClient;
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly sent: SentRecord[];
  readonly logs: string[];
  readonly sessionLogs: SessionLogEntry[];
  emit(message: ChatMessage, options?: { readonly settle?: boolean }): Promise<void>;
}

async function settleRuntime(runtime: BotRuntime, clock: ManualClock): Promise<void> {
  for (let round = 0; round < 120; round += 1) {
    await runtime.flushEvents();
    await clock.advanceBy(0);
    await runtime.flushEvents();
    if (
      runtime.sessionManager.listSessions().every((session) => {
        const state = session.getState();
        return state === 'idle' || state === 'cooldown' || state === 'stopped';
      })
    ) {
      return;
    }
  }
  throw new Error('Timed out waiting for runtime sessions to settle');
}

async function createHarness(
  options: {
    readonly adminUsers?: readonly { readonly platform: 'sim'; readonly userId: string }[];
    readonly knownBotIds?: readonly string[];
    readonly allowReplyToBots?: boolean;
    readonly memoryEnabled?: boolean;
    readonly handler?: (
      request: LlmChatRequest,
      index: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>;
  } = {},
): Promise<Harness> {
  const tempDir = createTempDir();
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const llm = new RecordingLlmClient(options.handler);
  const sent: SentRecord[] = [];
  const logs: string[] = [];
  const sessionLogs: SessionLogEntry[] = [];
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: SELF_BOT_ID,
    botNickname: '阿橘',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (groupId: string, message: OutgoingMessage) => {
      sent.push({ groupId, text: extractPlainText(message.segments) });
      return 'confirm';
    },
  });
  const runtime = await BotRuntime.create({
    config: buildConfig({
      dataDir: tempDir,
      ...(options.adminUsers !== undefined ? { adminUsers: options.adminUsers } : {}),
      ...(options.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
      ...(options.allowReplyToBots !== undefined
        ? { allowReplyToBots: options.allowReplyToBots }
        : {}),
      ...(options.memoryEnabled !== undefined ? { memoryEnabled: options.memoryEnabled } : {}),
    }),
    adapter,
    store,
    llmClient: llm,
    clock,
    random: () => 0.1,
    logWriter: (line) => logs.push(line),
    onSessionLog: (entry) => sessionLogs.push(entry),
  });
  await runtime.start();
  activeCleanups.push(async () => {
    await runtime.stop();
    await store.close();
  });
  return {
    clock,
    store,
    llm,
    runtime,
    adapter,
    sent,
    logs,
    sessionLogs,
    async emit(message, emitOptions) {
      await adapter.emitEvent({ type: 'message.created', message });
      if (emitOptions?.settle === true) {
        await settleRuntime(runtime, clock);
      } else {
        await runtime.flushEvents();
      }
    },
  };
}

function preGateEntries(entries: readonly SessionLogEntry[]): SessionLogEntry[] {
  return entries.filter((entry) => entry.kind === 'pre_gate_exit');
}

describe('admin command source guards for robot and duplicate messages', () => {
  it('parses bare /status and @bot /status as the activity status command', () => {
    expect(
      parseAdminCommandFromMessage(
        makeMessage({
          messageId: 'parse-bare-status',
          senderUserId: HUMAN_MEMBER_ID,
          text: '/status',
        }),
      ),
    ).toEqual({ kind: 'activity' });
    expect(
      parseAdminCommandFromMessage(
        makeMessage({
          messageId: 'parse-mention-status',
          senderUserId: HUMAN_MEMBER_ID,
          text: '/status',
          mentionBot: true,
        }),
        { selfUserId: SELF_BOT_ID },
      ),
    ).toEqual({ kind: 'activity' });
  });

  it('returns handled unauthorized results for ignored-source commands of every kind and isAuthorized for duplicates', async () => {
    const handler = new AdminCommandHandler({
      adminConfig: {
        users: [
          { platform: 'sim', userId: HUMAN_ADMIN_ID },
          { platform: 'sim', userId: BOT_ISBOT_ID },
          { platform: 'sim', userId: KNOWN_BOT_ID },
        ],
        commandPrefix: '/',
      },
      budgetLedger: new BudgetLedger({
        config: createDefaultBudgetConfig(),
        clock: { now: () => BASE_TIME },
      }),
      getSession: () => null,
      selfUserId: SELF_BOT_ID,
      knownBotIds: [KNOWN_BOT_ID],
      clock: { now: () => BASE_TIME },
    });
    const commandCases = [
      { text: '/status', kind: 'activity' },
      { text: '/activity quiet', kind: 'activity' },
      { text: '/mute', kind: 'mute' },
      { text: '/unmute', kind: 'unmute' },
      { text: '/usage', kind: 'usage' },
      { text: '/new', kind: 'new_session' },
      { text: '/reload', kind: 'reload' },
      { text: '/persona', kind: 'persona' },
    ] as const;
    const ignoredSources = [
      {
        name: 'isBot',
        senderUserId: BOT_ISBOT_ID,
        senderNickname: '平台机器人',
        isBot: true,
      },
      {
        name: 'knownBotIds-only',
        senderUserId: KNOWN_BOT_ID,
        senderNickname: '已知机器人',
      },
      {
        name: 'self',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        isSelf: true,
      },
      {
        name: 'history-backfill',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        isHistoryBackfill: true,
      },
    ] as const;
    for (const source of ignoredSources) {
      for (const commandCase of commandCases) {
        const message = makeMessage({
          messageId: `ignored-${source.name}-${commandCase.kind}-${commandCase.text}`,
          senderUserId: source.senderUserId,
          senderNickname: source.senderNickname,
          text: commandCase.text,
          mentionBot: true,
          ...('isBot' in source ? { isBot: true } : {}),
          ...('isSelf' in source ? { isSelf: true } : {}),
          ...('isHistoryBackfill' in source ? { isHistoryBackfill: true } : {}),
        });
        const inserted = await handler.tryHandle(message, { inserted: true });
        expect(inserted).toMatchObject({
          matched: true,
          handled: true,
          authorized: false,
          command: commandCase.kind,
        });
        expect(inserted.replyText).toBeUndefined();
        const duplicate = await handler.tryHandle(message, { inserted: false });
        expect(duplicate).toMatchObject({
          matched: true,
          handled: true,
          authorized: false,
          command: commandCase.kind,
        });
        expect(duplicate.replyText).toBeUndefined();
      }
    }
    for (const commandCase of commandCases) {
      const adminDuplicate = await handler.tryHandle(
        makeMessage({
          messageId: `dup-admin-${commandCase.kind}-${commandCase.text}`,
          senderUserId: HUMAN_ADMIN_ID,
          senderNickname: '管理员',
          text: commandCase.text,
          mentionBot: true,
        }),
        { inserted: false },
      );
      expect(adminDuplicate).toEqual({
        matched: true,
        handled: true,
        authorized: true,
        command: commandCase.kind,
      });
      const memberDuplicate = await handler.tryHandle(
        makeMessage({
          messageId: `dup-member-${commandCase.kind}-${commandCase.text}`,
          senderUserId: HUMAN_MEMBER_ID,
          senderNickname: '群友甲',
          text: commandCase.text,
          mentionBot: true,
        }),
        { inserted: false },
      );
      expect(memberDuplicate).toEqual({
        matched: true,
        handled: true,
        authorized: false,
        command: commandCase.kind,
      });
    }
  });

  it('keeps ignored-source handling ahead of the non-allowed group guard at the handler layer', async () => {
    const disallowedGroupId = 'group-not-allowed';
    const handler = new AdminCommandHandler({
      adminConfig: {
        users: [
          { platform: 'sim', userId: HUMAN_ADMIN_ID },
          { platform: 'sim', userId: BOT_ISBOT_ID },
          { platform: 'sim', userId: KNOWN_BOT_ID },
        ],
        commandPrefix: '/',
      },
      budgetLedger: new BudgetLedger({
        config: createDefaultBudgetConfig(),
        clock: { now: () => BASE_TIME },
      }),
      getSession: () => null,
      selfUserId: SELF_BOT_ID,
      knownBotIds: [KNOWN_BOT_ID],
      isGroupAllowed: (groupId) => groupId === GROUP_ID,
      clock: { now: () => BASE_TIME },
    });
    const ignoredSources = [
      {
        name: 'isBot',
        senderUserId: BOT_ISBOT_ID,
        senderNickname: '平台机器人',
        isBot: true,
      },
      {
        name: 'knownBotIds-only',
        senderUserId: KNOWN_BOT_ID,
        senderNickname: '已知机器人',
      },
      {
        name: 'self',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        isSelf: true,
      },
      {
        name: 'history-backfill',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        isHistoryBackfill: true,
      },
    ] as const;
    const commandCases = [
      { text: '/status', kind: 'activity' },
      { text: '/new', kind: 'new_session' },
    ] as const;
    for (const source of ignoredSources) {
      for (const commandCase of commandCases) {
        for (const inserted of [true, false]) {
          const result = await handler.tryHandle(
            {
              ...makeMessage({
                messageId: `ignored-disallowed-${source.name}-${commandCase.kind}-${String(inserted)}`,
                senderUserId: source.senderUserId,
                senderNickname: source.senderNickname,
                text: commandCase.text,
                mentionBot: true,
                ...('isBot' in source ? { isBot: true } : {}),
                ...('isSelf' in source ? { isSelf: true } : {}),
                ...('isHistoryBackfill' in source ? { isHistoryBackfill: true } : {}),
              }),
              groupId: disallowedGroupId,
            },
            { inserted },
          );
          expect(result).toEqual({
            matched: true,
            handled: true,
            authorized: false,
            command: commandCase.kind,
          });
        }
      }
      const memberMemoryMessage = {
        ...makeMessage({
          messageId: `ignored-disallowed-member-memory-me-${source.name}`,
          senderUserId: source.senderUserId,
          senderNickname: source.senderNickname,
          text: '/memory me',
          mentionBot: true,
          ...('isBot' in source ? { isBot: true } : {}),
          ...('isSelf' in source ? { isSelf: true } : {}),
          ...('isHistoryBackfill' in source ? { isHistoryBackfill: true } : {}),
        }),
        groupId: disallowedGroupId,
      };
      const parsedMemberCommand = parseAdminCommandFromMessage(memberMemoryMessage, {
        commandPrefix: '/',
        selfUserId: SELF_BOT_ID,
        memoryCommands: true,
      });
      expect(parsedMemberCommand).toEqual({ kind: 'memory_me' });
      const memberMemoryResult = await handler.tryHandle(memberMemoryMessage, {
        inserted: true,
        parsed: parsedMemberCommand,
      });
      expect(memberMemoryResult).toEqual({ matched: false, handled: false });
    }
    for (const senderUserId of [HUMAN_ADMIN_ID, HUMAN_MEMBER_ID]) {
      const result = await handler.tryHandle(
        {
          ...makeMessage({
            messageId: `allowed-source-disallowed-group-${senderUserId}`,
            senderUserId,
            senderNickname: '成员',
            text: '/status',
            mentionBot: true,
          }),
          groupId: disallowedGroupId,
        },
        { inserted: true },
      );
      expect(result).toEqual({ matched: false, handled: false });
    }
  });

  it('routes @bot admin commands from isBot and knownBotIds robots through the admin exit without side effects', async () => {
    const harness = await createHarness();
    await harness.emit(
      makeMessage({
        messageId: 'human-admin-status-baseline',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        text: '/status',
        timestamp: harness.clock.now(),
      }),
      { settle: true },
    );
    expect(harness.llm.requests).toHaveLength(0);
    expect(
      harness.sent.map((entry) => entry.text).some((text) => text.includes('当前活跃度')),
    ).toBe(true);
    const session = harness.runtime.sessionManager.getSession(GROUP_ID);
    expect(session).toBeDefined();
    if (session === undefined) {
      throw new Error('expected admin /status to create the group session');
    }
    expect(session.getSessionGeneration()).toBe(0);
    const sentBaseline = harness.sent.length;
    const activityBefore = session.getActivityStatus();

    const senders = [
      {
        name: 'isBot',
        senderUserId: BOT_ISBOT_ID,
        senderNickname: '平台机器人',
        isBot: true,
      },
      {
        name: 'knownBotIds',
        senderUserId: KNOWN_BOT_ID,
        senderNickname: '已知机器人',
      },
    ] as const;
    const commands = [
      { text: '/status', kind: 'activity' },
      { text: '/mute', kind: 'mute' },
      { text: '/new', kind: 'new_session' },
    ] as const;
    let sequence = 0;
    for (const sender of senders) {
      for (const command of commands) {
        sequence += 1;
        const logsBefore = harness.sessionLogs.length;
        await harness.emit(
          makeMessage({
            messageId: `bot-command-${sequence}`,
            senderUserId: sender.senderUserId,
            senderNickname: sender.senderNickname,
            text: command.text,
            mentionBot: true,
            timestamp: harness.clock.now(),
            ...('isBot' in sender ? { isBot: true } : {}),
          }),
        );
        expect(harness.llm.requests).toHaveLength(0);
        expect(harness.sent).toHaveLength(sentBaseline);
        const preGates = preGateEntries(harness.sessionLogs.slice(logsBefore));
        expect(preGates).toHaveLength(1);
        expect(preGates[0]?.data).toEqual({ reason: 'admin_command_handled' });
        expect(preGates[0]?.detail).toBe('pre_gate_exit (admin_command_handled)');
      }
    }
    const sessionAfter = harness.runtime.sessionManager.getSession(GROUP_ID);
    expect(sessionAfter?.getSessionGeneration()).toBe(0);
    expect(sessionAfter?.getActivityStatus()).toMatchObject({
      adminMuted: false,
      platformSendable: true,
      sendable: true,
      activity: activityBefore.activity,
    });
    expect(sessionAfter?.getSnapshot()).toMatchObject({
      state: 'idle',
      sendable: true,
      sendabilityStatus: 'sendable',
    });
    const persisted = await harness.store.getGroupState({ platform: 'sim', groupId: GROUP_ID });
    expect(persisted?.adminMuted ?? false).toBe(false);
  });

  it('keeps repeated bot commands and first-insert failure variants on the admin path without execution or replies', async () => {
    const harness = await createHarness();
    await harness.emit(
      makeMessage({
        messageId: 'human-admin-status-dup-baseline',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        text: '/status',
        timestamp: harness.clock.now(),
      }),
      { settle: true },
    );
    const session = harness.runtime.sessionManager.getSession(GROUP_ID);
    expect(session).toBeDefined();
    if (session === undefined) {
      throw new Error('expected admin /status to create the group session');
    }
    const sentBaseline = harness.sent.length;

    const duplicateMessage = makeMessage({
      messageId: 'bot-duplicate-new',
      senderUserId: KNOWN_BOT_ID,
      senderNickname: '已知机器人',
      text: '/new',
      mentionBot: true,
      timestamp: harness.clock.now(),
    });
    const firstLogs = harness.sessionLogs.length;
    await harness.emit(duplicateMessage);
    expect(preGateEntries(harness.sessionLogs.slice(firstLogs))).toMatchObject([
      { data: { reason: 'admin_command_handled' } },
    ]);
    expect(session.getSessionGeneration()).toBe(0);
    expect(harness.sent).toHaveLength(sentBaseline);
    expect(harness.llm.requests).toHaveLength(0);
    let rows = await harness.store.recentMessages(GROUP_ID, 50, 'sim');
    expect(rows.filter((row) => row.messageId === duplicateMessage.messageId)).toHaveLength(1);

    const duplicateLogs = harness.sessionLogs.length;
    await harness.emit(duplicateMessage);
    expect(preGateEntries(harness.sessionLogs.slice(duplicateLogs))).toMatchObject([
      { data: { reason: 'admin_command_handled' } },
    ]);
    expect(session.getSessionGeneration()).toBe(0);
    expect(harness.sent).toHaveLength(sentBaseline);
    expect(harness.llm.requests).toHaveLength(0);
    rows = await harness.store.recentMessages(GROUP_ID, 50, 'sim');
    expect(rows.filter((row) => row.messageId === duplicateMessage.messageId)).toHaveLength(1);

    // First delivery where the store reports no insert (e.g. failed/duplicate persistence).
    const notInsertedMessage = makeMessage({
      messageId: 'bot-first-insert-false',
      senderUserId: BOT_ISBOT_ID,
      senderNickname: '平台机器人',
      isBot: true,
      text: '/mute',
      mentionBot: true,
      timestamp: harness.clock.now(),
    });
    const insertFalseSpy = vi
      .spyOn(harness.store, 'insertMessage')
      .mockResolvedValueOnce({ inserted: false, status: 'duplicate' });
    const notInsertedLogs = harness.sessionLogs.length;
    try {
      await harness.emit(notInsertedMessage);
    } finally {
      insertFalseSpy.mockRestore();
    }
    expect(preGateEntries(harness.sessionLogs.slice(notInsertedLogs))).toMatchObject([
      { data: { reason: 'admin_command_handled' } },
    ]);
    expect(session.getActivityStatus().adminMuted).toBe(false);
    expect(session.getSessionGeneration()).toBe(0);
    expect(harness.sent).toHaveLength(sentBaseline);
    expect(harness.llm.requests).toHaveLength(0);
    rows = await harness.store.recentMessages(GROUP_ID, 50, 'sim');
    expect(rows.some((row) => row.messageId === notInsertedMessage.messageId)).toBe(false);

    const retryLogs = harness.sessionLogs.length;
    await harness.emit(notInsertedMessage);
    expect(preGateEntries(harness.sessionLogs.slice(retryLogs))).toMatchObject([
      { data: { reason: 'admin_command_handled' } },
    ]);
    expect(session.getActivityStatus().adminMuted).toBe(false);
    expect(session.getSessionGeneration()).toBe(0);
    expect(harness.sent).toHaveLength(sentBaseline);
    expect(harness.llm.requests).toHaveLength(0);
    rows = await harness.store.recentMessages(GROUP_ID, 50, 'sim');
    expect(rows.filter((row) => row.messageId === notInsertedMessage.messageId)).toHaveLength(1);

    // First delivery where the store insert throws.
    const thrownMessage = makeMessage({
      messageId: 'bot-first-insert-throw',
      senderUserId: KNOWN_BOT_ID,
      senderNickname: '已知机器人',
      text: '/new',
      mentionBot: true,
      timestamp: harness.clock.now(),
    });
    const insertThrowSpy = vi
      .spyOn(harness.store, 'insertMessage')
      .mockRejectedValueOnce(new Error('synthetic insert failure'));
    try {
      await harness.emit(thrownMessage);
    } finally {
      insertThrowSpy.mockRestore();
    }
    expect(session.getSessionGeneration()).toBe(0);
    expect(harness.sent).toHaveLength(sentBaseline);
    expect(harness.llm.requests).toHaveLength(0);
    rows = await harness.store.recentMessages(GROUP_ID, 50, 'sim');
    expect(rows.some((row) => row.messageId === thrownMessage.messageId)).toBe(false);

    const retryAfterThrowLogs = harness.sessionLogs.length;
    await harness.emit(thrownMessage);
    expect(preGateEntries(harness.sessionLogs.slice(retryAfterThrowLogs))).toMatchObject([
      { data: { reason: 'admin_command_handled' } },
    ]);
    expect(session.getSessionGeneration()).toBe(0);
    expect(harness.sent).toHaveLength(sentBaseline);
    expect(harness.llm.requests).toHaveLength(0);
    rows = await harness.store.recentMessages(GROUP_ID, 50, 'sim');
    expect(rows.filter((row) => row.messageId === thrownMessage.messageId)).toHaveLength(1);
  });

  it('preserves unauthorized human rejection and normal execution for human admins', async () => {
    const harness = await createHarness({
      adminUsers: [{ platform: 'sim', userId: HUMAN_ADMIN_ID }],
    });
    await harness.emit(
      makeMessage({
        messageId: 'human-member-status',
        senderUserId: HUMAN_MEMBER_ID,
        senderNickname: '群友甲',
        text: '/status',
        mentionBot: true,
        timestamp: harness.clock.now(),
      }),
    );
    expect(harness.llm.requests).toHaveLength(0);
    expect(harness.sent).toHaveLength(0);
    expect(harness.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
    expect(preGateEntries(harness.sessionLogs)).toMatchObject([
      { data: { reason: 'admin_command_handled' } },
    ]);

    await harness.emit(
      makeMessage({
        messageId: 'human-admin-status',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        text: '/status',
        mentionBot: true,
        timestamp: harness.clock.now(),
      }),
    );
    expect(harness.llm.requests).toHaveLength(0);
    expect(harness.sent.at(-1)?.text).toContain('当前活跃度');
    const session = harness.runtime.sessionManager.getSession(GROUP_ID);
    expect(session).toBeDefined();
    if (session === undefined) {
      throw new Error('expected admin /status to create the group session');
    }
    expect(session.getSessionGeneration()).toBe(0);

    await harness.emit(
      makeMessage({
        messageId: 'human-admin-new',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        text: '/new',
        mentionBot: true,
        timestamp: harness.clock.now(),
      }),
    );
    expect(session.getSessionGeneration()).toBe(1);
    expect(harness.sent.at(-1)?.text).toContain('已重置本群短期会话');

    await harness.emit(
      makeMessage({
        messageId: 'human-admin-mute',
        senderUserId: HUMAN_ADMIN_ID,
        senderNickname: '管理员',
        text: '/mute',
        mentionBot: true,
        timestamp: harness.clock.now(),
      }),
    );
    expect(session.getActivityStatus().adminMuted).toBe(true);
    expect(session.getSnapshot().sendable).toBe(false);
    expect(harness.sent.at(-1)?.text).toContain('已静音本群');
    expect(harness.llm.requests).toHaveLength(0);
  });

  it('keeps non-command bot @ mentions governed by allowReplyToBots', async () => {
    const allowed = await createHarness({ allowReplyToBots: true });
    await allowed.emit(
      makeMessage({
        messageId: 'bot-non-command-isbot',
        senderUserId: BOT_ISBOT_ID,
        senderNickname: '平台机器人',
        isBot: true,
        text: '你好呀',
        mentionBot: true,
        timestamp: allowed.clock.now(),
      }),
      { settle: true },
    );
    expect(allowed.llm.requests).toHaveLength(1);
    expect(allowed.sent).toHaveLength(1);
    await allowed.emit(
      makeMessage({
        messageId: 'bot-non-command-known',
        senderUserId: KNOWN_BOT_ID,
        senderNickname: '已知机器人',
        text: '在吗',
        mentionBot: true,
        timestamp: allowed.clock.now(),
      }),
      { settle: true },
    );
    expect(allowed.llm.requests).toHaveLength(2);
    expect(allowed.sent).toHaveLength(2);
    expect(
      preGateEntries(allowed.sessionLogs).filter(
        (entry) => entry.data?.['reason'] === 'admin_command_handled',
      ),
    ).toHaveLength(0);

    const blocked = await createHarness({ allowReplyToBots: false });
    await blocked.emit(
      makeMessage({
        messageId: 'bot-non-command-blocked',
        senderUserId: BOT_ISBOT_ID,
        senderNickname: '平台机器人',
        isBot: true,
        text: '你好呀',
        mentionBot: true,
        timestamp: blocked.clock.now(),
      }),
      { settle: true },
    );
    expect(blocked.llm.requests).toHaveLength(0);
    expect(blocked.sent).toHaveLength(0);
  });

  it('keeps stored bot command messages labeled as robots in later chat_log and never as triggers', async () => {
    const harness = await createHarness();
    await harness.emit(
      makeMessage({
        messageId: 'bot-log-isbot',
        senderUserId: BOT_ISBOT_ID,
        senderNickname: '平台机器人',
        isBot: true,
        text: '/status',
        mentionBot: true,
        timestamp: harness.clock.now(),
      }),
    );
    await harness.emit(
      makeMessage({
        messageId: 'bot-log-known',
        senderUserId: KNOWN_BOT_ID,
        senderNickname: '已知机器人',
        text: '/mute',
        mentionBot: true,
        timestamp: harness.clock.now(),
      }),
    );
    expect(harness.llm.requests).toHaveLength(0);
    expect(harness.sent).toHaveLength(0);
    expect(
      preGateEntries(harness.sessionLogs).filter(
        (entry) => entry.data?.['reason'] === 'admin_command_handled',
      ),
    ).toHaveLength(2);

    await harness.clock.advanceBy(1_000);
    await harness.emit(
      makeMessage({
        messageId: 'human-trigger-after-bot-commands',
        senderUserId: HUMAN_MEMBER_ID,
        senderNickname: '群友甲',
        text: '请总结一下',
        mentionBot: true,
        replyToMessageId: 'bot-log-isbot',
        timestamp: harness.clock.now(),
      }),
      { settle: true },
    );
    expect(harness.llm.requests).toHaveLength(1);
    expect(harness.sent).toHaveLength(1);
    const firstRawContent = harness.llm.requests[0]?.messages[0]?.content;
    const firstUserText =
      typeof firstRawContent === 'string' ? firstRawContent : JSON.stringify(firstRawContent ?? '');
    expect(firstUserText).toContain('平台机器人(机器人)');
    expect(firstUserText).toContain('/status');

    await harness.clock.advanceBy(1_000);
    await harness.emit(
      makeMessage({
        messageId: 'human-trigger-known-bot-command',
        senderUserId: HUMAN_MEMBER_ID,
        senderNickname: '群友甲',
        text: '也总结一下',
        mentionBot: true,
        replyToMessageId: 'bot-log-known',
        timestamp: harness.clock.now(),
      }),
      { settle: true },
    );
    expect(harness.llm.requests).toHaveLength(2);
    expect(harness.sent).toHaveLength(2);
    const secondRawContent = harness.llm.requests[1]?.messages[0]?.content;
    const secondUserText =
      typeof secondRawContent === 'string'
        ? secondRawContent
        : JSON.stringify(secondRawContent ?? '');
    expect(secondUserText).toContain('已知机器人(机器人)');
    expect(secondUserText).toContain('/mute');
  });

  it('does not record bot command messages as member notes in memory jobs', async () => {
    const harness = await createHarness({
      memoryEnabled: true,
      handler: (request) => {
        if (isMemoryRequest(request)) {
          return {
            text: JSON.stringify({
              summary: '群聊摘要',
              notes: [
                { member: 'u1', note: '人类成员备注' },
                { member: 'u2', note: '机器人不应被记录' },
              ],
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 30, totalTokens: 110 },
          };
        }
        return {
          text: '',
          toolCalls: [
            {
              id: 'unexpected-chat-call',
              name: 'send_messages',
              arguments: { messages: [{ text: '不应回复' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
        };
      },
    });
    for (let index = 1; index <= 9; index += 1) {
      const command = index % 3 === 1 ? '/status' : index % 3 === 2 ? '/mute' : '/new';
      await harness.emit(
        makeMessage({
          messageId: `memory-bot-command-${index}`,
          senderUserId: BOT_ISBOT_ID,
          senderNickname: '平台机器人',
          isBot: true,
          text: command,
          mentionBot: true,
          timestamp: harness.clock.now(),
        }),
      );
    }
    await harness.emit(
      makeMessage({
        messageId: 'memory-human-member',
        senderUserId: HUMAN_MEMBER_ID,
        senderNickname: '群友甲',
        text: '我是人类成员，喜欢猫',
        timestamp: harness.clock.now(),
      }),
      { settle: true },
    );
    expect(harness.llm.requests.filter((request) => !isMemoryRequest(request))).toHaveLength(0);
    expect(harness.sent).toHaveLength(0);

    const runResult = await harness.runtime.memoryService!.runDueOnce();
    expect(runResult).toMatchObject({ ran: true, outcome: 'summary_written' });
    const memoryRequests = harness.llm.requests.filter(isMemoryRequest);
    expect(memoryRequests).toHaveLength(1);
    const rawPrompt = memoryRequests[0]?.messages[0]?.content;
    const promptText = typeof rawPrompt === 'string' ? rawPrompt : JSON.stringify(rawPrompt ?? '');
    expect(promptText).toContain('[机器人]');
    expect(promptText).toContain('/status');
    expect(promptText).toMatch(/\[u1\][^\n]*喜欢猫/);
    expect(promptText).not.toMatch(/\[u\d+\][^\n]*\/status/);

    const notes = await harness.store.listMemberNotes({
      platform: 'sim',
      groupId: GROUP_ID,
    });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ userId: HUMAN_MEMBER_ID, note: '人类成员备注' });
    expect(notes.some((note) => note.userId === BOT_ISBOT_ID)).toBe(false);
  });
});
