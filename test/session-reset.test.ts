import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter, type SimSendOutcome } from '../src/adapters/sim/sim-adapter.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AppConfig,
} from '../src/config/index.js';
import { RejectedError } from '../src/core/adapter.js';
import {
  extractPlainText,
  type ChatMessage,
  type OutgoingMessage,
  type Platform,
} from '../src/core/events.js';
import { parsePersonaMarkdown } from '../src/core/persona.js';
import type { SessionLogEntry } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const ADMIN_USER_ID = 'sim-admin-primary';
const OTHER_USER_ID = 'sim-user-member';
const BOT_SENDER_ID = 'sim-known-bot';
const SELF_BOT_ID = 'sim-bot';

const TEST_PERSONA = parsePersonaMarkdown(
  ['# 小橘', '', '## 性格', '温和务实的群聊伙伴。', '', '## 说话风格', '简洁口语化。'].join('\n'),
  'session-reset-persona.md',
);

interface SentRecord {
  readonly groupId: string;
  readonly message: OutgoingMessage;
  readonly text: string;
  readonly timeMs: number;
}

interface AdminSettledEvent {
  readonly platform: Platform;
  readonly groupId: string;
  readonly status: 'confirmed' | 'rejected' | 'unknown' | 'skipped';
  readonly persisted: boolean;
}

function makeToolReply(index: number, texts: readonly string[]): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: `session-reset-call-${index}`,
        name: 'send_messages',
        arguments: {
          messages: texts.map((text) => ({ text })),
        },
      },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
  };
}

class RecordingLlmClient implements LlmClient {
  readonly provider = 'fake-session-reset';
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
    this.handler = handler ?? ((_request, index) => makeToolReply(index, [`正常回复-${index}`]));
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve(this.handler(request, this.requests.length));
  }
}

function extractRequestUserText(request: LlmChatRequest | undefined): string {
  expect(request).toBeDefined();
  const firstMessage = request?.messages[0]?.content;
  return typeof firstMessage === 'string' ? firstMessage : JSON.stringify(firstMessage ?? '');
}

function buildResetConfig(options: {
  readonly dataDir: string;
  readonly allowlist?: readonly string[];
  readonly memoryEnabled?: boolean;
  readonly shadowEnabled?: boolean;
  readonly mentionDebounceMs?: number;
  readonly firstDelayBaseMs?: number;
  readonly nextDelayBaseMs?: number;
  readonly enableSplit?: boolean;
  readonly continuationEnabled?: boolean;
  readonly dailyMaxMessages?: number;
  readonly dailyTokens?: number;
  readonly maxBotMessagesPerMinute?: number;
  readonly maxSessions?: number;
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
    llm: {
      providers: [
        {
          name: 'fake-session-reset',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-session-reset', model: 'fake-chat' },
        vision: { provider: 'fake-session-reset', model: 'fake-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [...(options.allowlist ?? ['group-a', 'group-b'])] },
    admin: {
      users: [
        { platform: 'sim', userId: ADMIN_USER_ID },
        { platform: 'sim', userId: BOT_SENDER_ID },
      ],
      commandPrefix: '/',
    },
    budget: {
      ...budgetDefaults,
      dailyTokens: options.dailyTokens ?? 100_000,
      perGroupDailyTokens: options.dailyTokens ?? 100_000,
    },
    behavior: {
      ...behaviorDefaults,
      knownBotIds: [BOT_SENDER_ID],
      mentionDebounceMs: options.mentionDebounceMs ?? 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: options.maxBotMessagesPerMinute ?? 100,
      maxSessions: options.maxSessions ?? 16,
      tiers: {
        quiet: { ...tier },
        normal: { ...tier },
        lively: { ...tier },
      },
      conversationContinuation: {
        ...behaviorDefaults.conversationContinuation,
        enabled: options.continuationEnabled ?? false,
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
      enableSplit: options.enableSplit ?? false,
      firstDelayBaseMs: options.firstDelayBaseMs ?? 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: options.firstDelayBaseMs ?? 0,
      nextDelayBaseMs: options.nextDelayBaseMs ?? 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: options.nextDelayBaseMs ?? 0,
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
      dailyMaxMessages: options.dailyMaxMessages ?? 10_000,
    },
    media: { enabled: false },
    memory: {
      enabled: options.memoryEnabled ?? false,
      profiles: { enabled: options.memoryEnabled ?? false },
    },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: options.shadowEnabled ?? false },
  });
}

async function pumpRuntimeUntil(
  runtime: BotRuntime,
  clock: ManualClock,
  predicate: () => boolean,
  description: string,
  maxRounds = 60,
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await runtime.flushEvents();
    await clock.advanceBy(0);
    await runtime.flushEvents();
    await clock.advanceBy(0);
    if (predicate()) {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function settleRuntime(runtime: BotRuntime, clock: ManualClock): Promise<void> {
  await pumpRuntimeUntil(
    runtime,
    clock,
    () =>
      runtime.sessionManager.listSessions().every((session) => {
        const state = session.getState();
        return state === 'idle' || state === 'cooldown' || state === 'stopped';
      }),
    'all runtime sessions to settle',
  );
}

function makeSimMessage(
  overrides: Partial<ChatMessage> & {
    readonly groupId: string;
    readonly messageId: string;
    readonly timestamp: number;
  },
): ChatMessage {
  return {
    platform: 'sim',
    sender: { userId: OTHER_USER_ID, nickname: '甲' },
    segments: [{ type: 'text', text: '普通消息' }],
    isSelf: false,
    ...overrides,
  };
}

describe('M8-3 admin /new short-term session reset', () => {
  it('enforces auth, duplicate idempotency, cross-group isolation, same-timestamp & old quote filtering, file-backed restart, raw history and long-term memory preservation', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-session-reset-e2e-'));
    const dbPath = path.join(tempDir, 'ir1s.db');

    try {
      const clock = new ManualClock(BASE_TIME);
      const storeFirst = await SqliteStore.open({ path: dbPath });
      const sentFirst: SentRecord[] = [];
      const sessionLogsFirst: SessionLogEntry[] = [];
      const llmFirst = new RecordingLlmClient((request, index) => {
        const userText = extractRequestUserText(request);
        if (userText.includes('旧话题触发A')) {
          return makeToolReply(index, ['旧代A群机器回复_OLD_BOT_REPLY_A']);
        }
        if (userText.includes('旧话题触发B')) {
          return makeToolReply(index, ['旧代B群机器回复_OLD_BOT_REPLY_B']);
        }
        return makeToolReply(index, [`常规回复-${index}`]);
      });

      await storeFirst.upsertGroupSummary({
        platform: 'sim',
        groupId: 'group-a',
        summary: '长期摘要：A群核心服务部署在东京节点',
        coveredUntilId: 100,
        updatedAt: BASE_TIME - 5_000,
      });
      await storeFirst.upsertMemberNote({
        platform: 'sim',
        groupId: 'group-a',
        userId: OTHER_USER_ID,
        note: '长期备注：甲日常使用 MacBook Pro',
        updatedAt: BASE_TIME - 4_000,
      });

      const adapterFirst = new SimAdapter({
        groupId: 'group-a',
        botUserId: SELF_BOT_ID,
        botNickname: TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: (groupId, message) => {
          sentFirst.push({
            groupId,
            message,
            text: extractPlainText(message.segments),
            timeMs: clock.now(),
          });
          return 'confirm';
        },
      });

      const runtimeFirst = await BotRuntime.create({
        config: buildResetConfig({
          dataDir: tempDir,
          memoryEnabled: true,
          shadowEnabled: true,
        }),
        adapter: adapterFirst,
        store: storeFirst,
        llmClient: llmFirst,
        persona: TEST_PERSONA,
        clock,
        random: () => 0.1,
        verbose: false,
        logWriter: () => undefined,
        onSessionLog: (entry) => sessionLogsFirst.push(entry),
      });

      let botGen0MsgIdA = '';
      try {
        await runtimeFirst.start();

        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-gen0-mention',
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 旧话题触发A：秘密暗号_ALPHA_GEN0' },
            ],
          }),
        });
        await settleRuntime(runtimeFirst, clock);

        await clock.advanceBy(1_000);
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-b',
            messageId: 'gb-gen0-mention',
            sender: { userId: 'sim-user-beta', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 旧话题触发B：秘密暗号_BETA_GEN0' },
            ],
          }),
        });
        await settleRuntime(runtimeFirst, clock);
        expect(llmFirst.requests).toHaveLength(2);

        const storedGen0A = await storeFirst.recentMessages('group-a', 20, 'sim');
        const botReplyA = storedGen0A.find(
          (item) => item.isSelf && extractPlainText(item.segments).includes('OLD_BOT_REPLY_A'),
        );
        expect(botReplyA).toBeDefined();
        botGen0MsgIdA = botReplyA!.messageId;

        const sharedTimestamp = clock.now() + 1_000;
        await clock.advanceBy(1_000);
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-same-ts-before-new',
            timestamp: sharedTimestamp,
            segments: [{ type: 'text', text: '同时戳旧代正文_SAME_TS_OLD_A' }],
          }),
        });
        await settleRuntime(runtimeFirst, clock);

        const sentBeforeGuards = sentFirst.length;
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'unauth-new',
            sender: { userId: OTHER_USER_ID, nickname: '甲' },
            timestamp: sharedTimestamp,
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'spoof-nick-new',
            sender: { userId: 'sim-nick:admin', nickname: 'admin' },
            timestamp: sharedTimestamp,
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'bot-sender-new',
            sender: { userId: BOT_SENDER_ID, nickname: '友方机器人', isBot: true },
            timestamp: sharedTimestamp,
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'backfill-admin-new',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: sharedTimestamp,
            isHistoryBackfill: true,
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'extra-arg-admin-new',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: sharedTimestamp,
            segments: [{ type: 'text', text: '/new group-b' }],
          }),
        });
        await runtimeFirst.flushEvents();
        await settleRuntime(runtimeFirst, clock);

        expect(runtimeFirst.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(0);
        expect(sentFirst).toHaveLength(sentBeforeGuards);
        expect(llmFirst.requests).toHaveLength(2);

        const adminResetMessage = makeSimMessage({
          groupId: 'group-a',
          messageId: 'admin-new-cmd-1',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: sharedTimestamp,
          segments: [{ type: 'text', text: '/new' }],
        });
        await adapterFirst.emitEvent({ type: 'message.created', message: adminResetMessage });
        await runtimeFirst.flushEvents();

        expect(runtimeFirst.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(1);
        expect(runtimeFirst.sessionManager.getSession('group-b')?.getSessionGeneration()).toBe(0);
        expect(llmFirst.requests).toHaveLength(2);
        expect(sentFirst).toHaveLength(sentBeforeGuards + 1);
        expect(sentFirst[sentFirst.length - 1]?.text).toContain('已重置本群短期会话');

        const gen1AfterReset = await storeFirst.recentMessagesInSession({
          platform: 'sim',
          groupId: 'group-a',
          limit: 20,
        });
        expect(
          gen1AfterReset.some(
            (item) =>
              item.isSelf &&
              item.sessionGeneration === 1 &&
              extractPlainText(item.segments).includes('已重置本群短期会话'),
          ),
        ).toBe(true);

        await adapterFirst.emitEvent({ type: 'message.created', message: adminResetMessage });
        await runtimeFirst.flushEvents();
        expect(runtimeFirst.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(1);
        expect(sentFirst).toHaveLength(sentBeforeGuards + 1);
        expect(llmFirst.requests).toHaveLength(2);
        expect(
          sessionLogsFirst.some(
            (entry) =>
              entry.kind === 'pre_gate_exit' &&
              entry.groupId === 'group-a' &&
              entry.data?.['reason'] === 'duplicate_message',
          ),
        ).toBe(true);

        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-quote-old-bot-only',
            timestamp: sharedTimestamp,
            replyToMessageId: botGen0MsgIdA,
            segments: [
              { type: 'reply', messageId: botGen0MsgIdA },
              { type: 'text', text: '只引用旧代机器人不点名' },
            ],
          }),
        });
        await settleRuntime(runtimeFirst, clock);
        expect(llmFirst.requests).toHaveLength(2);

        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-same-ts-after-new',
            timestamp: sharedTimestamp,
            replyToMessageId: botGen0MsgIdA,
            segments: [
              { type: 'reply', messageId: botGen0MsgIdA },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 同时戳新代正文_SAME_TS_NEW_A' },
            ],
          }),
        });
        await settleRuntime(runtimeFirst, clock);

        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-quote-old-human-after-new',
            timestamp: sharedTimestamp + 100,
            replyToMessageId: 'ga-same-ts-before-new',
            segments: [
              { type: 'reply', messageId: 'ga-same-ts-before-new' },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 引用旧人类后新提问_GEN1_FOLLOWUP' },
            ],
          }),
        });
        await settleRuntime(runtimeFirst, clock);

        expect(llmFirst.requests).toHaveLength(4);
        for (const postResetReq of [llmFirst.requests[2], llmFirst.requests[3]]) {
          const userText = extractRequestUserText(postResetReq);
          expect(userText).not.toContain('ALPHA_GEN0');
          expect(userText).not.toContain('OLD_BOT_REPLY_A');
          expect(userText).not.toContain('SAME_TS_OLD_A');
          expect(userText).not.toContain('BETA_GEN0');
          expect(userText).toContain('SAME_TS_NEW_A');
          expect(userText).toContain('长期摘要：A群核心服务部署在东京节点');
          expect(userText).toContain('长期备注：甲日常使用 MacBook Pro');
        }

        await clock.advanceBy(1_000);
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-b',
            messageId: 'gb-gen0-followup',
            sender: { userId: 'sim-user-beta', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' B群继续旧会话' },
            ],
          }),
        });
        await settleRuntime(runtimeFirst, clock);

        expect(llmFirst.requests).toHaveLength(5);
        const groupBReqText = extractRequestUserText(llmFirst.requests[4]);
        expect(groupBReqText).toContain('BETA_GEN0');
        expect(groupBReqText).toContain('OLD_BOT_REPLY_B');
        expect(groupBReqText).not.toContain('SAME_TS_NEW_A');

        await clock.advanceBy(1_000);
        await adapterFirst.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'admin-new-cmd-2',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' /new' },
            ],
          }),
        });
        await runtimeFirst.flushEvents();
        expect(runtimeFirst.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(2);

        await adapterFirst.emitEvent({ type: 'message.created', message: adminResetMessage });
        await runtimeFirst.flushEvents();
        expect(runtimeFirst.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(2);
      } finally {
        await runtimeFirst.stop();
        await storeFirst.close();
      }

      const storeSecond = await SqliteStore.open({ path: dbPath });
      const sentSecond: SentRecord[] = [];
      const llmSecond = new RecordingLlmClient((_request, index) =>
        makeToolReply(index, [`重启后回复-${index}`]),
      );
      const adapterSecond = new SimAdapter({
        groupId: 'group-a',
        botUserId: SELF_BOT_ID,
        botNickname: TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: (groupId, message) => {
          sentSecond.push({
            groupId,
            message,
            text: extractPlainText(message.segments),
            timeMs: clock.now(),
          });
          return 'confirm';
        },
      });
      const runtimeSecond = await BotRuntime.create({
        config: buildResetConfig({
          dataDir: tempDir,
          memoryEnabled: true,
          maxSessions: 1,
        }),
        adapter: adapterSecond,
        store: storeSecond,
        llmClient: llmSecond,
        persona: TEST_PERSONA,
        clock,
        random: () => 0.1,
        verbose: false,
        logWriter: () => undefined,
      });

      try {
        await runtimeSecond.start();
        await clock.advanceBy(5_000);
        await adapterSecond.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-post-restart-gen2',
            timestamp: clock.now(),
            replyToMessageId: botGen0MsgIdA,
            segments: [
              { type: 'reply', messageId: botGen0MsgIdA },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 重启后新会话提问_RESTART_GEN2' },
            ],
          }),
        });
        await settleRuntime(runtimeSecond, clock);

        expect(runtimeSecond.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(2);
        expect(llmSecond.requests).toHaveLength(1);
        const restartTextA = extractRequestUserText(llmSecond.requests[0]);
        expect(restartTextA).toContain('RESTART_GEN2');
        expect(restartTextA).not.toContain('ALPHA_GEN0');
        expect(restartTextA).not.toContain('OLD_BOT_REPLY_A');
        expect(restartTextA).not.toContain('SAME_TS_OLD_A');
        expect(restartTextA).not.toContain('SAME_TS_NEW_A');
        expect(restartTextA).not.toContain('GEN1_FOLLOWUP');
        expect(restartTextA).toContain('长期摘要：A群核心服务部署在东京节点');
        expect(restartTextA).toContain('长期备注：甲日常使用 MacBook Pro');

        await clock.advanceBy(1_000);
        await adapterSecond.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-b',
            messageId: 'gb-post-restart-evict-a',
            sender: { userId: 'sim-user-beta', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 重启后B群顺便触发A群驱逐' },
            ],
          }),
        });
        await settleRuntime(runtimeSecond, clock);
        expect(runtimeSecond.sessionManager.getSession('group-a')).toBeUndefined();
        expect(extractRequestUserText(llmSecond.requests[1])).toContain('BETA_GEN0');

        await clock.advanceBy(1_000);
        await adapterSecond.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'ga-after-evict-rebuild',
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 驱逐重建后提问_REBUILT_GEN2' },
            ],
          }),
        });
        await settleRuntime(runtimeSecond, clock);

        expect(runtimeSecond.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(2);
        const rebuiltTextA = extractRequestUserText(llmSecond.requests[2]);
        expect(rebuiltTextA).toContain('RESTART_GEN2');
        expect(rebuiltTextA).toContain('REBUILT_GEN2');
        expect(rebuiltTextA).not.toContain('ALPHA_GEN0');
        expect(rebuiltTextA).not.toContain('SAME_TS_NEW_A');

        const fullRawHistoryA = await storeSecond.recentMessages('group-a', 50, 'sim');
        expect(fullRawHistoryA.some((item) => item.messageId === 'ga-gen0-mention')).toBe(true);
        expect(fullRawHistoryA.some((item) => item.messageId === botGen0MsgIdA)).toBe(true);
        expect(fullRawHistoryA.some((item) => item.messageId === 'ga-same-ts-before-new')).toBe(
          true,
        );
        expect(fullRawHistoryA.some((item) => item.messageId === 'ga-same-ts-after-new')).toBe(
          true,
        );
        expect(
          (await storeSecond.searchText('ALPHA_GEN0', { platform: 'sim', groupId: 'group-a' }))
            .length,
        ).toBe(1);
        expect(
          (await storeSecond.getGroupSummary({ platform: 'sim', groupId: 'group-a' }))?.summary,
        ).toBe('长期摘要：A群核心服务部署在东京节点');
        expect(
          (await storeSecond.listMemberNotes({ platform: 'sim', groupId: 'group-a' }))[0]?.note,
        ).toBe('长期备注：甲日常使用 MacBook Pro');
      } finally {
        await runtimeSecond.stop();
        await storeSecond.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('cancels pending debounce/thinking/typing plans on /new, isolates late in-flight ack while keeping history & rate limits, and fails safely on store error', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-session-reset-inflight-'));
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const sentRecords: SentRecord[] = [];
    const sessionLogs: SessionLogEntry[] = [];

    let holdThinking = Promise.withResolvers<LlmChatResponse>();
    let holdInFlightSend = Promise.withResolvers<SimSendOutcome>();
    let pauseNextBotSend = false;
    let llmCallMode: 'hold_think' | 'typing_two_seg' | 'inflight_two_seg' | 'normal' = 'normal';
    const capturedAbortSignals: Array<AbortSignal | undefined> = [];

    const llm = new RecordingLlmClient((request, index) => {
      capturedAbortSignals.push(request.signal);
      if (llmCallMode === 'hold_think') {
        return holdThinking.promise;
      }
      if (llmCallMode === 'typing_two_seg') {
        return makeToolReply(index, [
          '打字期第一段绝不能发_TYPING_SEG0',
          '打字期第二段_TYPING_SEG1',
        ]);
      }
      if (llmCallMode === 'inflight_two_seg') {
        return makeToolReply(index, [
          '旧回合在途确认问题_LATE_ACK_QUESTION？',
          '旧回合第二段绝不能发_STALE_SEG1',
        ]);
      }
      const userText = extractRequestUserText(request);
      if (userText.includes('触发内存后备回复')) {
        return makeToolReply(index, ['内存后备专用回复_FALLBACK_MEM_ONLY']);
      }
      if (userText.includes('GEN5_CLEAN')) {
        return makeToolReply(index, ['第五代干净回复_GEN5_REPLY']);
      }
      return makeToolReply(index, [`新代正常回应-${index}`]);
    });

    const adapter = new SimAdapter({
      groupId: 'group-a',
      botUserId: SELF_BOT_ID,
      botNickname: TEST_PERSONA.name,
      clock,
      enableStdin: false,
      output: () => undefined,
      onSend: (groupId, message) => {
        const text = extractPlainText(message.segments);
        sentRecords.push({ groupId, message, text, timeMs: clock.now() });
        if (pauseNextBotSend && text.includes('LATE_ACK_QUESTION')) {
          pauseNextBotSend = false;
          return holdInFlightSend.promise;
        }
        return 'confirm';
      },
    });

    const runtime = await BotRuntime.create({
      config: buildResetConfig({
        dataDir: tempDir,
        mentionDebounceMs: 1_000,
        firstDelayBaseMs: 500,
        nextDelayBaseMs: 500,
        enableSplit: true,
        continuationEnabled: true,
        maxBotMessagesPerMinute: 10,
      }),
      adapter,
      store,
      llmClient: llm,
      persona: TEST_PERSONA,
      clock,
      random: () => 0.1,
      verbose: false,
      logWriter: () => undefined,
      onSessionLog: (entry) => sessionLogs.push(entry),
    });

    try {
      await runtime.start();

      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'debounce-cancel-msg',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
            { type: 'text', text: ' 防抖期内被重置取消' },
          ],
        }),
      });
      await runtime.flushEvents();
      expect(runtime.sessionManager.getSession('group-a')?.getState()).toBe('debouncing');

      await clock.advanceBy(200);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'admin-new-debounce',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/new' }],
        }),
      });
      await clock.advanceBy(2_000);
      await settleRuntime(runtime, clock);

      expect(llm.requests).toHaveLength(0);
      expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(1);

      llmCallMode = 'hold_think';
      holdThinking = Promise.withResolvers<LlmChatResponse>();
      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'thinking-cancel-msg',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
            { type: 'text', text: ' 思考期被重置取消' },
          ],
        }),
      });
      await runtime.flushEvents();
      await clock.advanceBy(1_000);
      await pumpRuntimeUntil(
        runtime,
        clock,
        () =>
          llm.requests.length === 1 &&
          runtime.sessionManager.getSession('group-a')?.getState() === 'thinking',
        'session to enter thinking state',
      );

      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'admin-new-thinking',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/new' }],
        }),
      });
      await runtime.flushEvents();
      expect(capturedAbortSignals[0]?.aborted).toBe(true);
      expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(2);

      holdThinking.resolve(makeToolReply(1, ['思考期过期回复绝不能发_STALE_THINK']));
      await clock.advanceBy(2_000);
      await settleRuntime(runtime, clock);
      expect(sentRecords.some((item) => item.text.includes('STALE_THINK'))).toBe(false);

      llmCallMode = 'typing_two_seg';
      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'typing-cancel-msg',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
            { type: 'text', text: ' 打字期被重置取消' },
          ],
        }),
      });
      await runtime.flushEvents();
      await clock.advanceBy(1_000);
      await pumpRuntimeUntil(
        runtime,
        clock,
        () => runtime.sessionManager.getSession('group-a')?.getState() === 'typing',
        'session to enter typing state before dispatch',
      );

      await clock.advanceBy(200);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'admin-new-typing',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/new' }],
        }),
      });
      await clock.advanceBy(2_000);
      await settleRuntime(runtime, clock);
      expect(sentRecords.some((item) => item.text.includes('TYPING_SEG0'))).toBe(false);
      expect(sentRecords.some((item) => item.text.includes('TYPING_SEG1'))).toBe(false);
      expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(3);

      llmCallMode = 'inflight_two_seg';
      pauseNextBotSend = true;
      holdInFlightSend = Promise.withResolvers<SimSendOutcome>();
      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'inflight-send-msg',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
            { type: 'text', text: ' 触发在途发送' },
          ],
        }),
      });
      await runtime.flushEvents();
      await clock.advanceBy(1_000);
      await pumpRuntimeUntil(
        runtime,
        clock,
        () => runtime.sessionManager.getSession('group-a')?.getState() === 'typing',
        'session to enter typing state for in-flight send',
      );
      await clock.advanceBy(600);
      await pumpRuntimeUntil(
        runtime,
        clock,
        () => sentRecords.some((item) => item.text.includes('LATE_ACK_QUESTION')),
        'in-flight seg0 to reach adapter',
      );
      const botCountBeforeLateAck =
        runtime.sessionManager.getSession('group-a')?.getActivityStatus().botMessagesLastMinute ??
        0;
      const dayKey = new Date(clock.now() + 480 * 60_000).toISOString().slice(0, 10);
      const dailyCountBeforeLateAck = await store.getDailySendCount(dayKey);

      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'admin-new-inflight',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/new' }],
        }),
      });
      await runtime.flushEvents();
      expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(4);
      expect(runtime.sessionManager.getSession('group-a')?.getState()).toBe('idle');

      holdInFlightSend.resolve('confirm');
      await clock.advanceBy(2_000);
      await settleRuntime(runtime, clock);

      expect(sentRecords.some((item) => item.text.includes('STALE_SEG1'))).toBe(false);

      const fullStoredAfterLate = await store.recentMessages('group-a', 50, 'sim');
      const latePersisted = fullStoredAfterLate.find(
        (item) => item.isSelf && extractPlainText(item.segments).includes('LATE_ACK_QUESTION'),
      );
      expect(latePersisted).toBeDefined();
      expect(latePersisted?.sessionGeneration).toBe(3);

      const gen4Only = await store.recentMessagesInSession({
        platform: 'sim',
        groupId: 'group-a',
        limit: 20,
      });
      expect(gen4Only.some((item) => item.messageId === latePersisted?.messageId)).toBe(false);

      expect(
        runtime.sessionManager.getSession('group-a')?.getActivityStatus().botMessagesLastMinute,
      ).toBe(botCountBeforeLateAck + 1);
      expect(await store.getDailySendCount(dayKey)).toBe(dailyCountBeforeLateAck + 1);
      expect(runtime.speakGate.getOpenContinuationThreads('sim', 'group-a')).toEqual([]);
      expect(
        sessionLogs.some(
          (entry) =>
            entry.kind === 'segment_sent' &&
            entry.groupId === 'group-a' &&
            entry.data?.['lateAck'] === true &&
            entry.data?.['staleSessionGeneration'] === true,
        ),
      ).toBe(true);

      llmCallMode = 'normal';
      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'gen4-clean-mention',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
            { type: 'text', text: ' 新代提问_CLEAN_GEN4' },
          ],
        }),
      });
      await runtime.flushEvents();
      await clock.advanceBy(1_000);
      await pumpRuntimeUntil(
        runtime,
        clock,
        () => runtime.sessionManager.getSession('group-a')?.getState() === 'typing',
        'session to enter typing state for gen4 reply',
      );
      await clock.advanceBy(600);
      await settleRuntime(runtime, clock);

      const cleanGen4Req = llm.requests[llm.requests.length - 1];
      const cleanGen4UserText = extractRequestUserText(cleanGen4Req);
      expect(cleanGen4UserText).toContain('CLEAN_GEN4');
      expect(cleanGen4UserText).not.toContain('LATE_ACK_QUESTION');
      expect(cleanGen4UserText).not.toContain('触发在途发送');

      const originalInsertMessage = store.insertMessage.bind(store);
      let failSelfPersist = true;
      store.insertMessage = (message: ChatMessage) => {
        if (failSelfPersist && message.isSelf) {
          return Promise.reject(new Error('simulated transient bot persist failure'));
        }
        return originalInsertMessage(message);
      };
      try {
        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'gen4-mem-fallback-trigger',
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 触发内存后备回复' },
            ],
          }),
        });
        await runtime.flushEvents();
        await clock.advanceBy(1_000);
        await pumpRuntimeUntil(
          runtime,
          clock,
          () => runtime.sessionManager.getSession('group-a')?.getState() === 'typing',
          'session to enter typing for fallback persist turn',
        );
        await clock.advanceBy(600);
        await settleRuntime(runtime, clock);
      } finally {
        failSelfPersist = false;
        store.insertMessage = originalInsertMessage;
      }
      const fallbackReplyText = sentRecords[sentRecords.length - 1]?.text ?? '';
      expect(fallbackReplyText).toContain('FALLBACK_MEM_ONLY');

      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'admin-new-after-fallback',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/new' }],
        }),
      });
      await runtime.flushEvents();
      expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(5);
      expect(runtime.sessionManager.getSession('group-a')?.isIdleEvictable()).toBe(true);

      await adapter.emitEvent({
        type: 'message.created',
        message: makeSimMessage({
          groupId: 'group-a',
          messageId: 'gen5-after-fallback-reset',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
            { type: 'text', text: ' 新代确认无内存后备回流_GEN5_CLEAN' },
          ],
        }),
      });
      await runtime.flushEvents();
      await clock.advanceBy(1_000);
      await pumpRuntimeUntil(
        runtime,
        clock,
        () => runtime.sessionManager.getSession('group-a')?.getState() === 'typing',
        'session to enter typing for gen5 clean turn',
      );
      await clock.advanceBy(600);
      await settleRuntime(runtime, clock);
      const gen5UserText = extractRequestUserText(llm.requests[llm.requests.length - 1]);
      expect(gen5UserText).toContain('GEN5_CLEAN');
      expect(gen5UserText).not.toContain('FALLBACK_MEM_ONLY');
      expect(gen5UserText).not.toContain(fallbackReplyText);
      expect(gen5UserText).not.toContain('触发内存后备回复');

      const originalResetGroupSession = store.resetGroupSession.bind(store);
      store.resetGroupSession = () => Promise.reject(new Error('simulated reset store error'));
      const sentBeforeFailure = sentRecords.length;
      try {
        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'admin-new-fail',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await runtime.flushEvents();
      } finally {
        store.resetGroupSession = originalResetGroupSession;
      }

      expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(5);
      expect(sentRecords).toHaveLength(sentBeforeFailure + 1);
      expect(sentRecords[sentRecords.length - 1]?.text).toContain('重置本群短期会话失败');
    } finally {
      holdThinking.resolve(makeToolReply(99, ['cleanup']));
      holdInFlightSend.resolve('confirm');
      await runtime.stop();
      await store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves admin mute, platform removed, daily send cap, token budget, and read-only send protection across /new', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-session-reset-guards-'));
    try {
      const clock = new ManualClock(BASE_TIME);
      const store = await SqliteStore.open({ path: ':memory:' });
      const sentRecords: SentRecord[] = [];
      const adminSettled: AdminSettledEvent[] = [];
      const llm = new RecordingLlmClient((_request, index) =>
        makeToolReply(index, [`限额内回复-${index}`]),
      );
      const adapter = new SimAdapter({
        groupId: 'group-a',
        botUserId: SELF_BOT_ID,
        botNickname: TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: (groupId, message) => {
          sentRecords.push({
            groupId,
            message,
            text: extractPlainText(message.segments),
            timeMs: clock.now(),
          });
          return 'confirm';
        },
      });
      const runtime = await BotRuntime.create({
        config: buildResetConfig({
          dataDir: tempDir,
          allowlist: ['group-a', 'group-b', 'group-cap'],
          dailyMaxMessages: 2,
          dailyTokens: 10_000,
        }),
        adapter,
        store,
        llmClient: llm,
        persona: TEST_PERSONA,
        clock,
        random: () => 0.1,
        verbose: false,
        logWriter: () => undefined,
        onAdminReplySettled: (event) => adminSettled.push(event),
      });

      try {
        await runtime.start();

        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'admin-mute-a',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/mute' }],
          }),
        });
        await runtime.flushEvents();
        expect(runtime.sessionManager.getSession('group-a')?.getSnapshot().sendable).toBe(false);
        const sendsAfterMute = sentRecords.length;

        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'admin-new-muted-a',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await runtime.flushEvents();
        expect(runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(1);
        expect(runtime.sessionManager.getSession('group-a')?.getSnapshot().sendable).toBe(false);
        expect(sentRecords).toHaveLength(sendsAfterMute);
        expect(adminSettled[adminSettled.length - 1]).toMatchObject({
          groupId: 'group-a',
          status: 'skipped',
          persisted: false,
        });

        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-a',
            messageId: 'muted-mention-after-new',
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 静音后不能回复' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(llm.requests).toHaveLength(0);

        await adapter.emitEvent({
          type: 'group.sendabilityChanged',
          platform: 'sim',
          groupId: 'group-b',
          status: 'removed',
          reason: 'group_del_robot',
          timestamp: clock.now(),
        });
        await runtime.flushEvents();
        const sendsAfterRemoved = sentRecords.length;

        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-b',
            messageId: 'admin-new-removed-b',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await runtime.flushEvents();
        expect(runtime.sessionManager.getSession('group-b')?.getSessionGeneration()).toBe(1);
        expect(runtime.sessionManager.getSession('group-b')?.getSnapshot().sendabilityStatus).toBe(
          'removed',
        );
        expect(sentRecords).toHaveLength(sendsAfterRemoved);
        expect(adminSettled[adminSettled.length - 1]).toMatchObject({
          groupId: 'group-b',
          status: 'skipped',
          persisted: false,
        });

        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-cap',
            messageId: 'cap-mention-1',
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 消耗最后一条每日限额' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(llm.requests).toHaveLength(1);
        expect(sentRecords).toHaveLength(2);

        const budgetBeforeReset = await runtime.budgetLedger.getGroupStatus('group-cap', 'sim');
        expect(budgetBeforeReset.snapshot.globalUsedTokens).toBe(200);

        await adapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-cap',
            messageId: 'admin-new-daily-cap',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await runtime.flushEvents();

        expect(runtime.sessionManager.getSession('group-cap')?.getSessionGeneration()).toBe(1);
        expect(sentRecords).toHaveLength(2);
        expect(adminSettled[adminSettled.length - 1]).toMatchObject({
          groupId: 'group-cap',
          status: 'rejected',
          persisted: false,
        });
        const budgetAfterReset = await runtime.budgetLedger.getGroupStatus('group-cap', 'sim');
        expect(budgetAfterReset.snapshot.globalUsedTokens).toBe(200);
      } finally {
        await runtime.stop();
        await store.close();
      }

      const roStore = await SqliteStore.open({ path: ':memory:' });
      const roSettled: AdminSettledEvent[] = [];
      await roStore.upsertGroupState({
        platform: 'sim',
        groupId: 'group-persisted-muted',
        adminMuted: true,
        sendabilityStatus: 'sendable',
        lastSendabilityTimestamp: BASE_TIME,
        activityOverride: null,
        updatedAt: BASE_TIME,
      });
      let roSendAttempts = 0;
      const roAdapter = new SimAdapter({
        groupId: 'group-ro',
        botUserId: SELF_BOT_ID,
        botNickname: TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: () => {
          roSendAttempts += 1;
          return new RejectedError({
            reason: 'read_only',
            retryable: false,
            message: 'strict read-only mode',
          });
        },
      });
      const roRuntime = await BotRuntime.create({
        config: buildResetConfig({
          dataDir: tempDir,
          allowlist: ['group-ro', 'group-persisted-muted'],
        }),
        adapter: roAdapter,
        store: roStore,
        llmClient: new RecordingLlmClient(),
        persona: TEST_PERSONA,
        clock,
        random: () => 0.1,
        verbose: false,
        logWriter: () => undefined,
        onAdminReplySettled: (event) => roSettled.push(event),
      });
      try {
        await roRuntime.start();
        await roAdapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-persisted-muted',
            messageId: 'admin-new-persisted-muted',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await roRuntime.flushEvents();
        expect(
          roRuntime.sessionManager.getSession('group-persisted-muted')?.getSessionGeneration(),
        ).toBe(1);
        expect(
          roRuntime.sessionManager.getSession('group-persisted-muted')?.getSnapshot().sendable,
        ).toBe(false);
        expect(roSendAttempts).toBe(0);
        expect(roSettled).toEqual([
          {
            platform: 'sim',
            groupId: 'group-persisted-muted',
            status: 'skipped',
            persisted: false,
          },
        ]);

        await roAdapter.emitEvent({
          type: 'message.created',
          message: makeSimMessage({
            groupId: 'group-ro',
            messageId: 'admin-new-ro',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/new' }],
          }),
        });
        await roRuntime.flushEvents();

        expect(roRuntime.sessionManager.getSession('group-ro')?.getSessionGeneration()).toBe(1);
        expect(roSendAttempts).toBe(1);
        expect(roSettled[roSettled.length - 1]).toEqual({
          platform: 'sim',
          groupId: 'group-ro',
          status: 'rejected',
          persisted: false,
        });
      } finally {
        await roRuntime.stop();
        await roStore.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
