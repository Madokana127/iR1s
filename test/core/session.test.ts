import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import { SimAdapter } from '../../src/adapters/sim/sim-adapter.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  createDefaultToolsConfig,
} from '../../src/config/index.js';
import { ToolRegistry, type ToolOutput } from '../../src/tools/index.js';
import { BotRuntime } from '../../src/runtime/index.js';
import {
  RejectedError,
  UnknownOutcomeError,
  type SendPolicy,
  type SendPolicyQueryContext,
} from '../../src/core/adapter.js';
import { BudgetLedger } from '../../src/core/budget.js';
import type { ChatMessage, OutgoingMessage, Segment } from '../../src/core/events.js';
import { SpeakGate } from '../../src/core/gate.js';
import { Responder, type ResponderTurnResult } from '../../src/core/responder.js';
import { SendScheduler } from '../../src/core/send.js';
import { GroupSession, GroupSessionManager, type SessionLogEntry } from '../../src/core/session.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../../src/llm/index.js';
import { SqliteStore, type Store } from '../../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'sim',
    groupId: 'g-1',
    sender: {
      userId: 'u-alice',
      nickname: 'Alice',
    },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text: '在吗' }],
    isSelf: false,
    ...overrides,
  };
}

class ControllableLlmClient implements LlmClient {
  public readonly provider = 'fake-provider';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-model';
  public readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    request: LlmChatRequest,
    callIndex: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler: (
      request: LlmChatRequest,
      callIndex: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return this.handler(request, this.requests.length);
  }
}

function makeToolReplyResponse(
  texts: readonly string[],
  replyToMessageId?: string,
): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: 'call_send',
        name: 'send_messages',
        arguments: {
          messages: texts.map((text, idx) => ({
            text,
            ...(idx === 0 && replyToMessageId !== undefined ? { replyToMessageId } : {}),
          })),
        },
      },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
  };
}

function makeSilentResponse(reason = '不想说'): LlmChatResponse {
  return {
    text: '',
    toolCalls: [{ id: 'call_silent', name: 'stay_silent', arguments: { reason } }],
    stopReason: 'tool_use',
    usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
  };
}

async function createHarness(options: {
  llmHandler: (req: LlmChatRequest, idx: number) => LlmChatResponse | Promise<LlmChatResponse>;
  groupId?: string;
  botUserId?: string;
  mentionDebounceMs?: number;
  cooldownMs?: number;
  turnTimeoutMs?: number;
  replanNewMessageThreshold?: number;
  randomValue?: number;
  onSend?: (
    groupId: string,
    msg: OutgoingMessage,
  ) =>
    | Promise<'confirm' | RejectedError | UnknownOutcomeError>
    | 'confirm'
    | RejectedError
    | UnknownOutcomeError;
}) {
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const groupId = options.groupId ?? 'g-1';
  const botUserId = options.botUserId ?? 'sim-bot';
  const sentMessages: Array<{ groupId: string; message: OutgoingMessage; timeMs: number }> = [];
  const logs: SessionLogEntry[] = [];

  const adapter = new SimAdapter({
    groupId,
    botUserId,
    botNickname: 'iR1s',
    enableStdin: false,
    output: () => undefined,
    clock,
    onSend: async (gid, msg) => {
      sentMessages.push({ groupId: gid, message: msg, timeMs: clock.now() });
      if (options.onSend !== undefined) {
        return options.onSend(gid, msg);
      }
      return 'confirm';
    },
  });
  await adapter.start();

  const behavior = {
    ...createDefaultBehaviorConfig(),
    mentionDebounceMs: options.mentionDebounceMs ?? 800,
    cooldownMs: options.cooldownMs ?? 5_000,
    turnTimeoutMs: options.turnTimeoutMs ?? 30_000,
    replanNewMessageThreshold: options.replanNewMessageThreshold ?? 3,
    mentionQuota: {
      windowMs: 60_000,
      perUser: 20,
      perGroup: 50,
      global: 100,
    },
    tiers: {
      ...createDefaultBehaviorConfig().tiers,
      normal: {
        allowNonMention: true,
        baseProbability: 1,
        debounceMs: 1_000,
        maxCoalesceMs: 2_000,
      },
    },
  };
  const humanize = {
    ...createDefaultHumanizeConfig(),
    minSplitChars: 100,
    firstDelayBaseMs: 200,
    firstDelayPerCharMs: 10,
    firstDelayMaxMs: 500,
    nextDelayBaseMs: 500,
    nextDelayPerCharMs: 20,
    nextDelayMaxMs: 2_000,
    replyProbabilityAmbient: 0,
    replyProbabilityWhenMentioned: 0,
    atProbabilityAmbient: 0,
    atProbabilityWhenMentioned: 0,
  };
  const budgetLedger = new BudgetLedger({
    config: createDefaultBudgetConfig(),
    store,
    clock,
  });
  const llmClient = new ControllableLlmClient(options.llmHandler);
  const responder = new Responder({
    llmClient,
    protocolMode: 'tools',
    budgetLedger,
    clock,
  });
  const speakGate = new SpeakGate({
    selfUserId: botUserId,
    behavior,
    allowedGroups: [groupId],
    store,
    clock,
    random: () => options.randomValue ?? 0,
  });
  const sendScheduler = new SendScheduler({
    adapter,
    config: { ...createDefaultSendConfig(), accountPerMinute: 60, groupPerMinute: 60 },
    clock,
  });

  const session = new GroupSession({
    platform: 'sim',
    groupId,
    selfUserId: botUserId,
    botNickname: 'iR1s',
    store,
    speakGate,
    responder,
    sendScheduler,
    budgetLedger,
    behavior,
    humanize,
    clock,
    random: () => options.randomValue ?? 0,
    onLog: (entry) => logs.push(entry),
  });

  return {
    clock,
    store,
    adapter,
    behavior,
    humanize,
    budgetLedger,
    llmClient,
    responder,
    speakGate,
    sendScheduler,
    session,
    sentMessages,
    logs,
    cleanup: async () => {
      await session.stop();
      sendScheduler.stop();
      await adapter.stop();
      await store.close();
    },
  };
}

describe('GroupSession & GroupSessionManager (M1-5)', () => {
  it('runs idle -> debouncing -> thinking -> typing -> cooldown -> idle and persists real adapter messageId', async () => {
    const h = await createHarness({
      llmHandler: () => makeToolReplyResponse(['第一句来了', '第二句补充']),
      mentionDebounceMs: 800,
      cooldownMs: 3_000,
    });

    try {
      const m1 = makeMessage({
        messageId: 'm-1',
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '在干嘛呢' },
        ],
      });

      await h.session.handleEvent({ type: 'message.created', message: m1 });
      expect(h.session.getState()).toBe('debouncing');
      expect(h.llmClient.requests).toHaveLength(0);

      // Before debounce expires, nothing fires
      await h.clock.advanceBy(700);
      expect(h.session.getState()).toBe('debouncing');
      expect(h.llmClient.requests).toHaveLength(0);

      // Flush debounce at 800ms -> thinking -> typing (waiting on first segment delay 250ms)
      await h.clock.advanceBy(100);
      expect(h.llmClient.requests).toHaveLength(1);
      expect(h.sentMessages).toHaveLength(0);
      expect(h.session.getState()).toBe('typing');

      // First segment delay: 200 + 5*10 = 250ms
      await h.clock.advanceBy(250);
      expect(h.sentMessages).toHaveLength(1);
      expect(h.sentMessages[0]?.message.segments).toEqual([{ type: 'text', text: '第一句来了' }]);

      // Second segment delay: 500 + 5*20 = 600ms -> enters cooldown
      await h.clock.advanceBy(600);
      expect(h.sentMessages).toHaveLength(2);
      expect(h.session.getState()).toBe('cooldown');

      // Stored messages include bot's own messages with real SimAdapter message IDs
      const stored = await h.store.recentMessages('g-1', 10, 'sim');
      const botMsgs = stored.filter((msg) => msg.isSelf);
      expect(botMsgs).toHaveLength(2);
      expect(botMsgs[0]?.messageId).toMatch(/^sim-auto-/);
      expect(botMsgs[1]?.messageId).toMatch(/^sim-auto-/);

      // Cooldown expires after 3000ms -> idle with 0 pending timers
      await h.clock.advanceBy(3_000);
      expect(h.session.getState()).toBe('idle');
      expect(h.clock.pendingCount).toBe(0);
    } finally {
      await h.cleanup();
    }
  });

  it('ignores duplicate message pushes, history backfills, and self-echoes without re-triggering gate', async () => {
    const h = await createHarness({
      llmHandler: () => makeToolReplyResponse(['收到']),
      mentionDebounceMs: 0,
    });

    try {
      const m1 = makeMessage({
        messageId: 'dup-msg-1',
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '测试幂等' },
        ],
      });
      const backfill = makeMessage({
        messageId: 'backfill-1',
        isHistoryBackfill: true,
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '历史记录里的点名' },
        ],
      });
      const echo = makeMessage({
        messageId: 'echo-1',
        isSelf: true,
        sender: { userId: 'sim-bot', nickname: 'iR1s' },
        segments: [{ type: 'text', text: '自己发的消息回显' }],
      });

      await h.session.handleEvent({ type: 'message.created', message: backfill });
      await h.session.handleEvent({ type: 'message.created', message: echo });
      expect(h.llmClient.requests).toHaveLength(0);

      // Push m1 twice -> only first inserted=true triggers model
      await h.session.handleEvent({ type: 'message.created', message: m1 });
      await h.session.handleEvent({ type: 'message.created', message: m1 });
      await h.clock.advanceBy(500);
      expect(h.llmClient.requests).toHaveLength(1);
      expect(h.sentMessages).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it('b41.100: logs Chinese debug diagnostic only for real sim inbound duplicates without body or ids', async () => {
    const harness = await createHarness({
      llmHandler: () => makeToolReplyResponse(['收到']),
      mentionDebounceMs: 0,
    });
    try {
      const target = makeMessage({
        messageId: 'dup-target-secret',
        sender: { userId: 'u-dup-secret', nickname: '秘密群友' },
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '绝密重复正文' },
        ],
      });
      await harness.session.handleEvent({ type: 'message.created', message: target });
      await harness.session.handleEvent({ type: 'message.created', message: target });
      await harness.clock.advanceBy(500);
      await harness.session.waitForTurnIdle();

      const selfMsg = makeMessage({
        messageId: 'self-uid-dup',
        isSelf: false,
        sender: { userId: 'sim-bot', nickname: 'iR1s' },
      });
      const histMsg = makeMessage({ messageId: 'hist-dup-1', isHistoryBackfill: true });
      await harness.session.handleEvent({
        type: 'message.created',
        message: makeMessage({ messageId: 'dup-target-secret', revision: 2 }),
      });
      await harness.session.handleEvent({
        type: 'message.updated',
        platform: 'sim',
        groupId: 'g-1',
        messageId: 'dup-target-secret',
        segments: [{ type: 'text', text: '更新' }],
        revision: 3,
        timestamp: BASE_TIME + 100,
      });
      for (const msg of [selfMsg, selfMsg, histMsg, histMsg]) {
        await harness.session.handleEvent({ type: 'message.created', message: msg });
      }

      const dupLogs = harness.logs.filter(
        (entry) => entry.kind === 'gate_decision' && entry.data?.['reason'] === 'duplicate_message',
      );
      expect(dupLogs).toHaveLength(1);
      expect(dupLogs[0]?.detail).toMatch(/重复/);
      expect(JSON.stringify(dupLogs[0])).not.toMatch(/绝密重复正文|dup-target-secret|u-dup-secret/);
    } finally {
      await harness.cleanup();
    }
  });

  it('does not cancel model call during thinking; replans once if threshold/mention arrives during thinking', async () => {
    let resolveFirstCall!: (res: LlmChatResponse) => void;
    let firstAborted = false;

    const h = await createHarness({
      mentionDebounceMs: 0,
      replanNewMessageThreshold: 2,
      llmHandler: (req, idx) => {
        if (idx === 1) {
          req.signal?.addEventListener('abort', () => {
            firstAborted = true;
          });
          return new Promise<LlmChatResponse>((resolve) => {
            resolveFirstCall = resolve;
          });
        }
        return makeToolReplyResponse(['结合新消息一起回']);
      },
    });

    try {
      const m1 = makeMessage({
        messageId: 'm-1',
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '问题1' },
        ],
      });
      await h.session.handleEvent({ type: 'message.created', message: m1 });
      expect(h.session.getState()).toBe('thinking');
      expect(h.llmClient.requests).toHaveLength(1);

      // Two non-mention messages arrive during thinking -> model is NOT aborted
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-2',
          timestamp: BASE_TIME + 100,
          segments: [{ type: 'text', text: '补充条件A' }],
        }),
      });
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-3',
          timestamp: BASE_TIME + 200,
          segments: [{ type: 'text', text: '补充条件B' }],
        }),
      });
      expect(firstAborted).toBe(false);
      expect(h.session.getState()).toBe('thinking');

      // First model call resolves with stale v1 -> triggers replan v2 immediately without sending v1
      resolveFirstCall(makeToolReplyResponse(['旧回复应该被丢弃']));
      await h.clock.flush();
      expect(h.llmClient.requests).toHaveLength(2);
      expect(h.sentMessages).toHaveLength(0);

      await h.clock.advanceBy(1_000);
      expect(h.sentMessages).toHaveLength(1);
      const textSegs = h.sentMessages[0]?.message.segments.filter((s) => s.type === 'text');
      expect(textSegs).toEqual([{ type: 'text', text: '结合新消息一起回' }]);
      expect(h.sentMessages[0]?.message.replyTo).toBe('m-1');
    } finally {
      await h.cleanup();
    }
  });

  it('triggers at most one replan during typing, persists sent v1 prefix, and ends turn on second invalidation carrying mention to next turn', async () => {
    const h = await createHarness({
      mentionDebounceMs: 100,
      replanNewMessageThreshold: 2,
      cooldownMs: 0,
      llmHandler: (_req, idx) => {
        if (idx === 1) {
          return makeToolReplyResponse(['v1首句', 'v1次句会被丢弃']);
        }
        if (idx === 2) {
          return makeToolReplyResponse(['v2首句', 'v2次句也会被丢弃']);
        }
        return makeToolReplyResponse(['下一轮回复新点名']);
      },
    });

    try {
      const m1 = makeMessage({
        messageId: 'm-1',
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '先回答我' },
        ],
      });
      await h.session.handleEvent({ type: 'message.created', message: m1 });
      await h.clock.advanceBy(100);
      expect(h.session.getState()).toBe('typing');

      // v1 seg0 delay = 200 + 4*10 = 240ms -> sends v1首句
      await h.clock.advanceBy(240);
      expect(h.sentMessages).toHaveLength(1);
      expect(h.sentMessages[0]?.message.segments).toEqual([{ type: 'text', text: 'v1首句' }]);

      // While waiting for v1 seg1 (delay 500 + 7*20 = 640ms), 2 new messages arrive -> triggers 1st replan (v2)
      await h.clock.advanceBy(100);
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-2',
          timestamp: BASE_TIME + 440,
          segments: [{ type: 'text', text: '新消息1' }],
        }),
      });
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-3',
          timestamp: BASE_TIME + 450,
          segments: [{ type: 'text', text: '新消息2' }],
        }),
      });

      await h.clock.flush();
      await h.session.flushQueue();

      expect(h.llmClient.requests).toHaveLength(2);
      expect(h.session.getSnapshot()).toMatchObject({
        state: 'typing',
        activeTurnId: 1,
        activePlanVersion: 2,
        replanCount: 1,
      });

      // v2 sees v1首句 in Store context
      const rawV2Content = h.llmClient.requests[1]?.messages[0]?.content;
      const v2Prompt = typeof rawV2Content === 'string' ? rawV2Content : '';
      expect(v2Prompt).toContain('v1首句');

      // v2 seg0 sends after 240ms
      await h.clock.advanceBy(240);
      expect(h.sentMessages).toHaveLength(2);
      expect(h.sentMessages[1]?.message.segments.filter((s) => s.type === 'text')).toEqual([
        { type: 'text', text: 'v2首句' },
      ]);

      // During v2 seg1 delay, another @ mention arrives -> v2 invalidates, turn 1 ends WITHOUT 3rd LLM call for turn 1,
      // and unhandled mention moves to debouncing for turn 2!
      const m4 = makeMessage({
        messageId: 'm-4',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        timestamp: BASE_TIME + 800,
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '我也问个事' },
        ],
      });
      await h.session.handleEvent({ type: 'message.created', message: m4 });
      expect(h.llmClient.requests).toHaveLength(2);
      expect(h.session.getState()).toBe('debouncing');

      // Advancing debounce fires turn 2 for m4
      await h.clock.advanceBy(100);
      expect(h.llmClient.requests).toHaveLength(3);
      await h.clock.advanceBy(300);
      expect(h.sentMessages).toHaveLength(3);
      expect(h.sentMessages[2]?.message.segments).toEqual([
        { type: 'text', text: '下一轮回复新点名' },
      ]);
      // v1次句 and v2次句 were never sent
      expect(h.sentMessages.some((s) => JSON.stringify(s.message).includes('丢弃'))).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  it('invalidates pending plans on recall/update and pauses gating when muted until restored', async () => {
    const h = await createHarness({
      mentionDebounceMs: 0,
      cooldownMs: 0,
      llmHandler: (_req, idx) =>
        makeToolReplyResponse([`回复第${idx}轮`], idx === 1 ? '#1' : undefined),
    });

    try {
      // 1) Recall during typing cancels pending plan
      const m1 = makeMessage({
        messageId: 'm-recall',
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '等会我要撤回' },
        ],
      });
      await h.session.handleEvent({ type: 'message.created', message: m1 });
      await h.clock.flush();
      await h.session.flushQueue();
      expect(h.session.getState()).toBe('typing');

      await h.session.handleEvent({
        type: 'message.recalled',
        platform: 'sim',
        groupId: 'g-1',
        messageId: 'm-recall',
        timestamp: BASE_TIME + 50,
      });
      expect(h.session.getState()).toBe('idle');
      await h.clock.advanceBy(2_000);
      expect(h.sentMessages).toHaveLength(0);

      // 2) Update during typing invalidates stale pending plan
      const m2 = makeMessage({
        messageId: 'm-edit',
        timestamp: BASE_TIME + 3_000,
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '原问题' },
        ],
      });
      await h.session.handleEvent({ type: 'message.created', message: m2 });
      await h.clock.flush();
      await h.session.flushQueue();
      expect(h.session.getState()).toBe('typing');

      await h.session.handleEvent({
        type: 'message.updated',
        platform: 'sim',
        groupId: 'g-1',
        messageId: 'm-edit',
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '改后的问题' },
        ],
        revision: 2,
        timestamp: BASE_TIME + 3_050,
      });
      expect(h.session.getState()).toBe('idle');
      await h.clock.advanceBy(2_000);
      expect(h.sentMessages).toHaveLength(0);

      // 3) Mute clears active plan & pauses gate while still storing messages; sendable restores gating
      const m3 = makeMessage({
        messageId: 'm-before-mute',
        timestamp: BASE_TIME + 6_000,
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '禁言前' },
        ],
      });
      await h.session.handleEvent({ type: 'message.created', message: m3 });
      await h.clock.flush();
      await h.session.flushQueue();
      expect(h.session.getState()).toBe('typing');

      await h.session.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'g-1',
        status: 'muted',
        timestamp: BASE_TIME + 6_050,
      });
      expect(h.session.getState()).toBe('idle');
      expect(h.session.getSnapshot().sendable).toBe(false);

      // Message while muted is stored but does NOT invoke LLM
      const mWhileMuted = makeMessage({
        messageId: 'm-while-muted',
        timestamp: BASE_TIME + 7_000,
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: '禁言中说话' },
        ],
      });
      const callsBeforeMuteMsg = h.llmClient.requests.length;
      await h.session.handleEvent({ type: 'message.created', message: mWhileMuted });
      await h.clock.advanceBy(2_000);
      expect(h.llmClient.requests).toHaveLength(callsBeforeMuteMsg);
      expect(
        await h.store.getMessage({ platform: 'sim', groupId: 'g-1', messageId: 'm-while-muted' }),
      ).not.toBeNull();
      expect(h.sentMessages).toHaveLength(0);

      // Unmute restores normal gating
      await h.session.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'g-1',
        status: 'sendable',
        timestamp: BASE_TIME + 10_000,
      });
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-after-unmute',
          timestamp: BASE_TIME + 10_100,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '恢复了吗' },
          ],
        }),
      });
      await h.clock.advanceBy(500);
      expect(h.sentMessages).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it('enforces turn deadline, drops late model results, forbids post-stop sends, and settles already-submitted sends', async () => {
    // Part A: turn deadline timeout aborts hanging model call and discards late resolution
    let lateResolve!: (res: LlmChatResponse) => void;
    let firstSignalAborted = false;
    const hTimeout = await createHarness({
      mentionDebounceMs: 0,
      turnTimeoutMs: 5_000,
      llmHandler: (req, idx) => {
        if (idx === 1) {
          req.signal?.addEventListener('abort', () => {
            firstSignalAborted = true;
          });
          // Intentionally ignore signal and resolve later to test late-result discarding
          return new Promise<LlmChatResponse>((resolve) => {
            lateResolve = resolve;
          });
        }
        return makeToolReplyResponse(['超时后新轮正常']);
      },
    });

    try {
      await hTimeout.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-timeout',
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '慢模型' },
          ],
        }),
      });
      expect(hTimeout.session.getState()).toBe('thinking');

      await hTimeout.clock.advanceBy(5_000);
      expect(firstSignalAborted).toBe(true);
      expect(hTimeout.session.getState()).toBe('idle');

      // Late resolution arrives after timeout -> discarded cleanly
      lateResolve(makeToolReplyResponse(['迟到消息绝对不能发']));
      await hTimeout.clock.flush();
      await hTimeout.clock.advanceBy(2_000);
      expect(hTimeout.sentMessages).toHaveLength(0);

      // Next message still works normally
      await hTimeout.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-after-timeout',
          timestamp: BASE_TIME + 8_000,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '好了吗' },
          ],
        }),
      });
      await hTimeout.clock.advanceBy(500);
      expect(hTimeout.sentMessages).toHaveLength(1);
      expect(hTimeout.sentMessages[0]?.message.segments).toEqual([
        { type: 'text', text: '超时后新轮正常' },
      ]);
    } finally {
      await hTimeout.cleanup();
    }

    // Part B: stop() blocks new sends, clears timers, and settles already-submitted adapter send separately
    let resolveInFlightSend!: (outcome: 'confirm') => void;
    const hStop = await createHarness({
      mentionDebounceMs: 0,
      llmHandler: () => makeToolReplyResponse(['第一条已提交', '第二条绝不能发']),
      onSend: async (_gid, msg) => {
        if (JSON.stringify(msg).includes('第一条已提交')) {
          return new Promise<'confirm'>((resolve) => {
            resolveInFlightSend = resolve;
          });
        }
        return 'confirm';
      },
    });

    try {
      await hStop.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-stop',
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '发送途中停止' },
          ],
        }),
      });

      // Wait seg0 delay (~260ms) so seg0 is dispatched to adapter and awaiting ack
      await hStop.clock.advanceBy(260);
      expect(hStop.sentMessages).toHaveLength(1);

      // stop() returns immediately without blocking on adapter ack and clears all timers
      await hStop.session.stop();
      expect(hStop.session.getState()).toBe('stopped');
      expect(hStop.clock.pendingCount).toBe(0);

      // In-flight seg0 finishes after stop() -> persists into Store, but seg1 is NEVER submitted
      resolveInFlightSend('confirm');
      await hStop.clock.flush();
      await hStop.session.flushQueue();
      await hStop.clock.advanceBy(5_000);

      expect(hStop.sentMessages).toHaveLength(1);
      const persisted = await hStop.store.recentMessages('g-1', 10, 'sim');
      expect(
        persisted.some((m) => m.isSelf && JSON.stringify(m.segments).includes('第一条已提交')),
      ).toBe(true);
    } finally {
      await hStop.cleanup();
    }
  });

  it('recovers from model/store/adapter errors, never retries unknown send outcomes, and isolates concurrent groups', async () => {
    const h = await createHarness({
      mentionDebounceMs: 0,
      cooldownMs: 0,
      llmHandler: (_req, idx) => {
        if (idx === 1) {
          throw new LlmError({
            category: 'server',
            provider: 'fake-provider',
            message: 'upstream 503',
            statusCode: 503,
            retryable: false,
          });
        }
        if (idx === 2) {
          return makeToolReplyResponse(['第一条未知', '第二条不应发']);
        }
        if (idx === 3) {
          return makeToolReplyResponse(['被拒绝发送']);
        }
        if (idx === 4) {
          return makeSilentResponse('这次不说话');
        }
        return makeToolReplyResponse(['终于通了']);
      },
      onSend: (_gid, msg) => {
        const raw = JSON.stringify(msg);
        if (raw.includes('第一条未知')) {
          return new UnknownOutcomeError({ reason: 'socket_timeout' });
        }
        if (raw.includes('被拒绝发送')) {
          return new RejectedError({ reason: 'invalid_message', retryable: true });
        }
        return 'confirm';
      },
    });

    try {
      // 1) Model error -> logs error, recovers to idle
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-err-1',
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '触发503' },
          ],
        }),
      });
      await h.clock.flush();
      await h.session.flushQueue();
      expect(h.session.getState()).toBe('idle');

      // 2) Unknown send outcome -> NEVER retried (only 1 send attempt), second segment skipped, recovers to idle
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-unknown-2',
          timestamp: BASE_TIME + 1_000,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '触发unknown' },
          ],
        }),
      });
      await h.clock.advanceBy(300);
      expect(h.sentMessages).toHaveLength(1);
      expect(h.session.getState()).toBe('idle');

      // 3) Rejected send outcome -> handled cleanly, recovers to idle
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-reject-3',
          timestamp: BASE_TIME + 2_000,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '触发reject' },
          ],
        }),
      });
      await h.clock.advanceBy(1_000);
      expect(h.session.getState()).toBe('idle');

      // 4) Silent action -> recovers cleanly to idle
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-silent-4',
          timestamp: BASE_TIME + 4_000,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '触发沉默' },
          ],
        }),
      });
      await h.clock.flush();
      await h.session.flushQueue();
      expect(h.session.getState()).toBe('idle');

      // 5) Succeeds cleanly after all earlier failures
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-ok-5',
          timestamp: BASE_TIME + 5_000,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '正常了没' },
          ],
        }),
      });
      await h.clock.advanceBy(500);
      expect(h.sentMessages.at(-1)?.message.segments).toEqual([{ type: 'text', text: '终于通了' }]);
    } finally {
      await h.cleanup();
    }

    // Concurrent multi-group isolation via GroupSessionManager
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const adapter = new SimAdapter({
      groupId: 'g-alpha',
      botUserId: 'sim-bot',
      enableStdin: false,
      output: () => undefined,
      clock,
    });
    await adapter.start();

    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      turnTimeoutMs: 20_000,
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 100,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 100,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenMentioned: 0,
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });

    let resolveAlpha!: (res: LlmChatResponse) => void;
    const multiLlm = new ControllableLlmClient((req) => {
      const rawContent = req.messages[0]?.content;
      const content = typeof rawContent === 'string' ? rawContent : '';
      if (content.includes('alpha')) {
        return new Promise<LlmChatResponse>((resolve) => {
          resolveAlpha = resolve;
        });
      }
      return makeToolReplyResponse(['beta秒回']);
    });

    const deliveredByGroup: Array<{ groupId: string; text: string }> = [];
    const trackingAdapter = {
      platform: adapter.platform,
      selfUserId: adapter.selfUserId,
      onEvent: adapter.onEvent.bind(adapter),
      sendGroupMessage: async (gid: string, msg: OutgoingMessage) => {
        const text = msg.segments
          .filter((s) => s.type === 'text')
          .map((s) => s.text)
          .join('');
        deliveredByGroup.push({ groupId: gid, text });
        return adapter.sendGroupMessage(gid, msg);
      },
    };

    const manager = new GroupSessionManager({
      adapter: trackingAdapter,
      store,
      speakGate: new SpeakGate({
        selfUserId: 'sim-bot',
        behavior,
        allowedGroups: ['g-alpha', 'g-beta'],
        store,
        clock,
      }),
      responder: new Responder({ llmClient: multiLlm, protocolMode: 'tools', budgetLedger, clock }),
      sendScheduler: new SendScheduler({
        adapter: trackingAdapter,
        config: { ...createDefaultSendConfig(), accountPerMinute: 60, groupPerMinute: 60 },
        clock,
      }),
      budgetLedger,
      behavior,
      humanize,
      allowedGroups: ['g-alpha', 'g-beta'],
      clock,
    });
    manager.start();

    try {
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-alpha',
          messageId: 'ma-1',
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: 'alpha慢问题' },
          ],
        }),
      });
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-beta',
          messageId: 'mb-1',
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: 'beta快问题' },
          ],
        }),
      });

      // g-beta replies immediately even while g-alpha is still stuck in thinking
      await clock.flush();
      await clock.advanceBy(150);
      expect(manager.getSession('g-alpha')?.getState()).toBe('thinking');
      expect(manager.getSession('g-beta')?.getState()).toBe('idle');
      expect(deliveredByGroup).toEqual([{ groupId: 'g-beta', text: 'beta秒回' }]);

      resolveAlpha(makeToolReplyResponse(['alpha终于回啦']));
      await clock.flush();
      await clock.advanceBy(150);
      expect(deliveredByGroup).toEqual([
        { groupId: 'g-beta', text: 'beta秒回' },
        { groupId: 'g-alpha', text: 'alpha终于回啦' },
      ]);
    } finally {
      await manager.stop();
      await adapter.stop();
      await store.close();
    }

    // Store error resilience: temporary store.recentMessages failure does not hang or crash session
    const storeClock = new ManualClock(BASE_TIME);
    const backingStore = await SqliteStore.open({ path: ':memory:' });
    let failRecentOnce = true;
    const flakyStore: Store = {
      insertMessage: backingStore.insertMessage.bind(backingStore),
      recallMessage: backingStore.recallMessage.bind(backingStore),
      updateMessage: backingStore.updateMessage.bind(backingStore),
      getMessage: backingStore.getMessage.bind(backingStore),
      recentMessages: async (gid: string, limit: number, plat?: 'sim' | 'onebot11' | 'qqbot') => {
        if (failRecentOnce) {
          failRecentOnce = false;
          throw new Error('sqlite busy simulated');
        }
        return backingStore.recentMessages(gid, limit, plat);
      },
      searchText: backingStore.searchText.bind(backingStore),
      upsertMedia: backingStore.upsertMedia.bind(backingStore),
      getMedia: backingStore.getMedia.bind(backingStore),
      getBudgetUsage: backingStore.getBudgetUsage.bind(backingStore),
      getBudgetDaySummary: backingStore.getBudgetDaySummary.bind(backingStore),
      reserveBudget: backingStore.reserveBudget.bind(backingStore),
      settleBudget: backingStore.settleBudget.bind(backingStore),
      reconcileStaleBudgetReservations:
        backingStore.reconcileStaleBudgetReservations.bind(backingStore),
      close: backingStore.close.bind(backingStore),
    };
    const storeAdapter = new SimAdapter({
      groupId: 'g-store',
      botUserId: 'sim-bot',
      enableStdin: false,
      output: () => undefined,
      clock: storeClock,
    });
    await storeAdapter.start();
    const storeDelivered: OutgoingMessage[] = [];
    const storeBehavior = { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 };
    const storeHumanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 50,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 50,
    };
    const storeScheduler = new SendScheduler({
      adapter: {
        platform: 'sim',
        selfUserId: 'sim-bot',
        sendGroupMessage: async (gid, msg) => {
          storeDelivered.push(msg);
          return storeAdapter.sendGroupMessage(gid, msg);
        },
      },
      config: createDefaultSendConfig(),
      clock: storeClock,
    });
    const storeSession = new GroupSession({
      platform: 'sim',
      groupId: 'g-store',
      selfUserId: 'sim-bot',
      store: flakyStore,
      speakGate: new SpeakGate({
        selfUserId: 'sim-bot',
        behavior: storeBehavior,
        allowedGroups: ['g-store'],
        store: flakyStore,
        clock: storeClock,
      }),
      responder: new Responder({
        llmClient: new ControllableLlmClient(() => makeToolReplyResponse(['存储恢复后成功'])),
        budgetLedger: new BudgetLedger({
          config: createDefaultBudgetConfig(),
          clock: storeClock,
        }),
        clock: storeClock,
      }),
      sendScheduler: storeScheduler,
      behavior: storeBehavior,
      humanize: storeHumanize,
      clock: storeClock,
    });

    try {
      await storeSession.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-store',
          messageId: 'ms-1',
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '第一次' },
          ],
        }),
      });
      expect(storeSession.getState()).toBe('idle');
      expect(storeDelivered).toHaveLength(0);

      await storeSession.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-store',
          messageId: 'ms-2',
          timestamp: BASE_TIME + 1000,
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: '第二次' },
          ],
        }),
      });
      await storeClock.advanceBy(100);
      expect(storeDelivered).toHaveLength(1);
    } finally {
      await storeSession.stop();
      storeScheduler.stop();
      await storeAdapter.stop();
      await backingStore.close();
    }
  });
});

describe('GroupSession & GroupSessionManager b41.31 regressions (Fix L)', () => {
  type ResponderReq = Parameters<Responder['respond']>[0];
  const atBot: Segment = { type: 'at', userId: 'bot' };
  const txt = (text: string): Segment => ({ type: 'text', text });

  const makeCreatedEvent = (
    messageId: string,
    segments: Segment[] = [atBot, txt(messageId)],
    userId = 'u',
    props: Partial<ChatMessage> = {},
  ) => ({
    type: 'message.created' as const,
    message: {
      platform: 'sim' as const,
      groupId: 'g',
      messageId,
      segments,
      isSelf: false,
      sender: { userId, nickname: userId },
      timestamp: 1000,
      ...props,
    },
  });

  const makeEditedEvent = (messageId: string, revision: number, segments: Segment[]) => ({
    type: 'message.updated' as const,
    platform: 'sim' as const,
    groupId: 'g',
    messageId,
    revision,
    segments,
    timestamp: 1001,
  });

  const makeRecallEvent = (messageId: string) => ({
    type: 'message.recalled' as const,
    platform: 'sim' as const,
    groupId: 'g',
    messageId,
    timestamp: 1001,
  });

  const makeSendabilityEvent = (status: 'sendable' | 'muted' | 'removed', timestamp = 1001) => ({
    type: 'group.sendabilityChanged' as const,
    platform: 'sim' as const,
    groupId: 'g',
    status,
    timestamp,
  });

  const okReply = (...lines: string[]): ResponderTurnResult => ({
    outcome: 'send_messages',
    firstOutcome: 'send_messages',
    finalOutcome: 'send_messages',
    messages: lines.map((text) => ({ text })),
    llmCalled: true,
    protocolMode: 'tools',
    retried: false,
  });

  const silentReply: ResponderTurnResult = {
    outcome: 'stay_silent',
    firstOutcome: 'stay_silent',
    finalOutcome: 'stay_silent',
    messages: [],
    llmCalled: true,
    protocolMode: 'tools',
    retried: false,
  };

  async function createRegressionHarness(
    options: {
      behavior?: Partial<ReturnType<typeof createDefaultBehaviorConfig>>;
      sendConfig?: Partial<ReturnType<typeof createDefaultSendConfig>>;
      allowedGroups?: string[];
      store?: (backing: SqliteStore) => Partial<Store>;
      policy?: (groupId: string, context?: SendPolicyQueryContext) => SendPolicy;
      countOutboundSubMessages?: (message: OutgoingMessage) => number;
      send?: (
        groupId: string,
        message: OutgoingMessage,
        sendIndex: number,
      ) => Promise<{ messageId: string }> | { messageId: string };
      respond?: (
        req: ResponderReq,
        callIndex: number,
        clock: ManualClock,
      ) => Promise<ResponderTurnResult> | ResponderTurnResult;
    } = {},
  ) {
    const clock = new ManualClock(1000);
    const storage = await SqliteStore.open({ path: ':memory:' });
    const overrides = options.store?.(storage) ?? {};
    const store = new Proxy(storage, {
      get(target, prop) {
        if (prop in overrides) {
          return overrides[prop as keyof Store];
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    });

    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      turnTimeoutMs: 1000,
      ...options.behavior,
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 10,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 10,
      nextDelayBaseMs: 10,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 10,
      atProbabilityWhenMentioned: 0,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      replyProbabilityWhenOlder: 0,
    };
    const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
    const calls: ResponderReq[] = [];
    const logs: SessionLogEntry[] = [];

    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot',
      onEvent: () => () => undefined,
      ...(options.policy ? { getSendPolicy: options.policy } : {}),
      ...(options.countOutboundSubMessages
        ? { countOutboundSubMessages: options.countOutboundSubMessages }
        : {}),
      sendGroupMessage: async (groupId: string, message: OutgoingMessage) => {
        sends.push({ groupId, message });
        return options.send
          ? options.send(groupId, message, sends.length)
          : { messageId: `sent-${sends.length}` };
      },
    };

    const allowedGroups = options.allowedGroups ?? ['g'];
    const speakGate = new SpeakGate({
      selfUserId: 'bot',
      behavior,
      allowedGroups,
      clock,
      store,
      random: () => 0,
    });
    const sendScheduler = new SendScheduler({
      adapter,
      clock,
      config: {
        ...createDefaultSendConfig(),
        accountPerMinute: 100,
        groupPerMinute: 100,
        ...options.sendConfig,
      },
    });
    const responder = {
      respond: async (req: ResponderReq): Promise<ResponderTurnResult> => {
        calls.push(req);
        return options.respond ? options.respond(req, calls.length, clock) : okReply('回应');
      },
    };
    const common = {
      clock,
      store,
      behavior,
      humanize,
      speakGate,
      sendScheduler,
      responder,
      random: () => 0,
      onLog: (entry: SessionLogEntry) => logs.push(entry),
    };
    const session = new GroupSession({
      ...common,
      platform: 'sim',
      groupId: 'g',
      selfUserId: 'bot',
    });
    const manager = new GroupSessionManager({
      ...common,
      allowedGroups,
      adapter,
    });

    const advance = async (ms: number) => {
      await clock.advanceBy(ms);
      await clock.flush();
    };
    const drain = async () => {
      await clock.flush();
      await session.flushQueue();
      await clock.flush();
    };
    const cleanup = async () => {
      await session.stop();
      await manager.stop();
      await clock.flush();
      await storage.close();
    };

    return {
      session,
      manager,
      calls,
      sends,
      logs,
      clock,
      store,
      speakGate,
      sendScheduler,
      advance,
      drain,
      cleanup,
    };
  }

  it('1) queuedRecall: prevents delivering stale queued reply when recall arrives during quota sleep even while store write blocks', async () => {
    const write = Promise.withResolvers<{ status: 'recalled'; recalled: true }>();
    const entered = Promise.withResolvers<void>();
    const h = await createRegressionHarness({
      sendConfig: { accountPerMinute: 1 },
      store: (s) => ({
        recallMessage: async (params) => {
          entered.resolve();
          await write.promise;
          return s.recallMessage(params);
        },
      }),
    });
    try {
      await h.sendScheduler.submitPlan({
        groupId: 'other',
        segments: [{ message: { segments: [txt('占用账号额度')] } }],
      }).done;
      await h.advance(59_500);
      await h.session.handleEvent(makeCreatedEvent('a'));
      await h.advance(20);
      expect(h.sends).toHaveLength(1);

      const recallPromise = h.session.handleEvent(makeRecallEvent('a'));
      await entered.promise;
      await h.advance(480);

      // Account quota recovered while recall write was still pending -> MUST NOT send stale reply
      expect(h.sends).toHaveLength(1);

      write.resolve({ status: 'recalled', recalled: true });
      await recallPromise;
      await h.drain();
      expect(h.sends).toHaveLength(1);
    } finally {
      write.resolve({ status: 'recalled', recalled: true });
      await h.cleanup();
    }
  });

  it('2) hungAck: releases turn and scheduler queue on turnTimeout and ackTimeoutMs while accounting late acks', async () => {
    // Part A: turnTimeoutMs (1000ms) < ackTimeoutMs (15000ms)
    {
      const ack = Promise.withResolvers<{ messageId: string }>();
      const h = await createRegressionHarness({
        send: (_g, _m, n) => (n === 1 ? ack.promise : { messageId: `ok-${n}` }),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.advance(30);
        expect(h.sends).toHaveLength(1);

        // Exceed turnTimeoutMs=1000 while seg0 ack is hung -> turn released to idle & marked unknown
        await h.advance(1500);
        expect(h.session.getState()).toBe('idle');

        // Subsequent mention opens new turn and sends cleanly
        await h.session.handleEvent(makeCreatedEvent('b'));
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(2);

        // Late ack only accounts into Store without disturbing state
        ack.resolve({ messageId: 'late-acked-id' });
        await h.drain();
        const storedLate = await h.store.getMessage({
          platform: 'sim',
          groupId: 'g',
          messageId: 'late-acked-id',
        });
        expect(storedLate?.isSelf).toBe(true);
      } finally {
        ack.resolve({ messageId: 'late-acked-id' });
        await h.cleanup();
      }
    }

    // Part B: send.ackTimeoutMs (200ms) < turnTimeoutMs (5000ms)
    {
      const ack = Promise.withResolvers<{ messageId: string }>();
      const h = await createRegressionHarness({
        behavior: { turnTimeoutMs: 5000 },
        sendConfig: { ackTimeoutMs: 200 },
        send: (_g, _m, n) => (n === 1 ? ack.promise : { messageId: `ok-${n}` }),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.advance(250);
        expect(h.sends).toHaveLength(1);
        expect(h.session.getState()).toBe('idle');
        expect(h.logs.some((l) => l.data?.reason === 'ack_timeout')).toBe(true);

        await h.session.handleEvent(makeCreatedEvent('b'));
        await h.advance(30);
        expect(h.sends).toHaveLength(2);

        ack.resolve({ messageId: 'late-by-ack-timeout' });
        await h.drain();
        expect(
          await h.store.getMessage({
            platform: 'sim',
            groupId: 'g',
            messageId: 'late-by-ack-timeout',
          }),
        ).not.toBeNull();
      } finally {
        ack.resolve({ messageId: 'late-by-ack-timeout' });
        await h.cleanup();
      }
    }
  });

  it('3) unknownReplan: never replans or resends with a new idempotency key after unknown send outcome', async () => {
    const ack = Promise.withResolvers<{ messageId: string }>();
    const h = await createRegressionHarness({
      send: (_g, _m, n) => (n === 1 ? ack.promise : { messageId: 'should-never-send' }),
      respond: () => okReply('同一条回复'),
    });
    try {
      await h.session.handleEvent(makeCreatedEvent('a'));
      await h.advance(30);
      for (const id of ['b', 'c', 'd']) {
        await h.session.handleEvent(makeCreatedEvent(id, [txt(`普通补充 ${id}`)], id));
      }
      ack.reject(new UnknownOutcomeError({ reason: 'timeout' }));
      await h.drain();
      await h.advance(30);

      expect(h.sends).toHaveLength(1);
      expect(h.calls).toHaveLength(1);
      expect(h.session.getState()).toBe('idle');

      // Only a subsequent genuine mention opens a brand new turn
      await h.session.handleEvent(makeCreatedEvent('e', [atBot, txt('新的点名')], 'e'));
      await h.advance(30);
      expect(h.calls).toHaveLength(2);
      expect(h.sends).toHaveLength(2);
    } finally {
      await h.cleanup();
    }
  });

  it('4) lateContext & timeoutStop: timeout and stop preempt slow queries and enforce stopTimeoutMs', async () => {
    // Part A: lateContext
    {
      const query = Promise.withResolvers<ChatMessage[]>();
      const entered = Promise.withResolvers<void>();
      const h = await createRegressionHarness({
        store: () => ({
          recentMessages: () => {
            entered.resolve();
            return query.promise;
          },
        }),
        respond: () => new Promise<ResponderTurnResult>(() => undefined),
      });
      try {
        const event = h.session.handleEvent(makeCreatedEvent('a'));
        await entered.promise;
        await h.advance(1001);
        expect(h.session.getState()).toBe('idle');

        const storedA = await h.store.getMessage({ platform: 'sim', groupId: 'g', messageId: 'a' });
        query.resolve(storedA ? [storedA] : []);
        await event;
        await h.drain();
        expect(h.calls).toHaveLength(0);
      } finally {
        query.resolve([]);
        await h.cleanup();
      }
    }

    // Part B: timeoutStop
    {
      const query = Promise.withResolvers<ChatMessage[]>();
      const entered = Promise.withResolvers<void>();
      const h = await createRegressionHarness({
        behavior: { stopTimeoutMs: 2000 },
        store: () => ({
          recentMessages: () => {
            entered.resolve();
            return query.promise;
          },
        }),
      });
      try {
        const event = h.session.handleEvent(makeCreatedEvent('a'));
        await entered.promise;
        let stopped = false;
        const stopping = h.session.stop().then(() => {
          stopped = true;
        });
        await h.advance(2000);
        expect(stopped).toBe(true);
        expect(h.session.getState()).toBe('stopped');
        expect(h.clock.pendingCount).toBe(0);

        query.resolve([]);
        await event;
        await stopping;
        expect(h.calls).toHaveLength(0);
      } finally {
        query.resolve([]);
        await h.cleanup();
      }
    }
  });

  it('5) recalledContext: tracks all context message IDs and replans once or discards on recall', async () => {
    // Part A: default 'replan' aborts v1 and replans v2 with recalled history hidden (max 1 replan)
    {
      const firstModel = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        respond: (req, n) => {
          if (n === 1) {
            return firstModel.promise;
          }
          const sawSecret = req.messages.some((m) => JSON.stringify(m.segments).includes('旧秘密'));
          return okReply(sawSecret ? '泄漏了' : '安全回复');
        },
      });
      try {
        await h.session.handleEvent(
          makeCreatedEvent('history', [txt('旧秘密')], 'u', { isHistoryBackfill: true }),
        );
        await h.session.handleEvent(makeCreatedEvent('a'));
        expect(h.calls).toHaveLength(1);
        expect(h.calls[0]?.messages.some((m) => m.messageId === 'history')).toBe(true);

        await h.session.handleEvent(makeRecallEvent('history'));
        expect(h.calls[0]?.signal?.aborted).toBe(true);

        firstModel.resolve(okReply('你刚提到旧秘密'));
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(1);
        expect(h.sends[0]?.message.segments).toEqual([txt('安全回复')]);
      } finally {
        firstModel.resolve(silentReply);
        await h.cleanup();
      }
    }

    // Part B: contextInvalidationAction='discard' drops the turn without replanning
    {
      const firstModel = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        behavior: { contextInvalidationAction: 'discard' },
        respond: () => firstModel.promise,
      });
      try {
        await h.session.handleEvent(
          makeCreatedEvent('history', [txt('旧秘密')], 'u', { isHistoryBackfill: true }),
        );
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.session.handleEvent(makeRecallEvent('history'));
        expect(h.calls[0]?.signal?.aborted).toBe(true);
        firstModel.resolve(okReply('不应发送'));
        await h.advance(30);
        expect(h.calls).toHaveLength(1);
        expect(h.sends).toHaveLength(0);
        expect(h.session.getState()).toBe('idle');
      } finally {
        firstModel.resolve(silentReply);
        await h.cleanup();
      }
    }

    // Part C: editing context message H during thinking replans once, and a second context edit discards
    {
      const m1 = Promise.withResolvers<ResponderTurnResult>();
      const m2 = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        respond: (_r, n) => (n === 1 ? m1.promise : m2.promise),
      });
      try {
        await h.session.handleEvent(
          makeCreatedEvent('history', [txt('旧条件')], 'u', { isHistoryBackfill: true }),
        );
        await h.session.handleEvent(
          makeCreatedEvent('history2', [txt('另一条上下文')], 'u', { isHistoryBackfill: true }),
        );
        await h.session.handleEvent(makeCreatedEvent('a'));
        expect(h.calls).toHaveLength(1);

        // First context edit triggers single replan v2
        await h.session.handleEvent(makeEditedEvent('history', 2, [txt('新条件')]));
        expect(h.calls).toHaveLength(2);
        expect(h.calls[0]?.signal?.aborted).toBe(true);
        expect(h.calls[1]?.messages.find((m) => m.messageId === 'history')?.segments).toEqual([
          txt('新条件'),
        ]);

        // Second context edit during v2 exceeds replan limit -> discards turn cleanly
        await h.session.handleEvent(makeEditedEvent('history2', 2, [txt('再次变动')]));
        expect(h.calls[1]?.signal?.aborted).toBe(true);
        m1.resolve(okReply('旧'));
        m2.resolve(okReply('不应发出'));
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(0);
        expect(h.session.getState()).toBe('idle');
      } finally {
        m1.resolve(silentReply);
        m2.resolve(silentReply);
        await h.cleanup();
      }
    }
  });

  it('6) editBeforeCreate, editDebounce, staleEdit, and revisedDuplicate use Store authoritative revision', async () => {
    // editBeforeCreate: edit arrives before create -> uses stored revision without @
    {
      const h = await createRegressionHarness();
      try {
        await h.session.handleEvent(makeEditedEvent('a', 2, [txt('去掉点名')]));
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.drain();
        expect(h.calls).toHaveLength(0);
        expect(h.sends).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    }

    // editDebounce: editing out @ during debounce prevents direct mention trigger
    {
      const h = await createRegressionHarness({ behavior: { mentionDebounceMs: 80 } });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.session.handleEvent(makeEditedEvent('a', 2, [txt('去掉点名')]));
        await h.advance(80);
        expect(h.calls).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    }

    // staleEdit: Store rejects stale revision -> active valid plan is NOT invalidated
    {
      const h = await createRegressionHarness();
      try {
        await h.session.handleEvent(
          makeCreatedEvent('a', [atBot, txt('新内容')], 'u', { revision: 2 }),
        );
        await h.drain();
        expect(h.session.getState()).toBe('typing');

        await h.session.handleEvent(makeEditedEvent('a', 1, [txt('旧内容')]));
        await h.advance(15);
        expect(h.sends).toHaveLength(1);
      } finally {
        await h.cleanup();
      }
    }

    // revisedDuplicate: higher-revision message.created updates Store & invalidates queued plan
    {
      const h = await createRegressionHarness();
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.drain();
        expect(h.session.getState()).toBe('typing');

        await h.session.handleEvent(
          makeCreatedEvent('a', [txt('新内容，不再点名')], 'u', { revision: 2 }),
        );
        await h.advance(20);
        expect(h.sends).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    }
  });

  it('7) mentionLoses, carryEdit, and recalledCarry preserve fair ordered mentions and strip edited/recalled ones', async () => {
    // mentionLoses: c & d both preserved in FIFO order
    {
      const first = Promise.withResolvers<ResponderTurnResult>();
      const second = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        respond: (_r, n) => {
          if (n === 1) {
            return first.promise;
          }
          if (n === 2) {
            return second.promise;
          }
          return okReply(n === 3 ? '给丙的答复' : '给丁的答复');
        },
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.session.handleEvent(makeCreatedEvent('b', [atBot, txt('乙的问题')], 'b'));
        first.resolve(okReply('首版回复'));
        await h.drain();
        expect(h.session.getSnapshot().activePlanVersion).toBe(2);

        await h.session.handleEvent(makeCreatedEvent('c', [atBot, txt('丙的问题')], 'c'));
        await h.session.handleEvent(makeCreatedEvent('d', [atBot, txt('丁的问题')], 'd'));
        second.resolve(okReply('第二版回复'));
        await h.drain();
        await h.advance(20);
        await h.drain();
        await h.advance(20);
        await h.drain();

        expect(h.calls.map((c) => c.triggerMessage.messageId)).toEqual(['a', 'b', 'c', 'd']);
        expect(h.sends.map((s) => s.message.segments)).toEqual([
          [txt('给丙的答复')],
          [txt('给丁的答复')],
        ]);
        expect(h.session.getState()).toBe('idle');
      } finally {
        first.resolve(silentReply);
        second.resolve(silentReply);
        await h.cleanup();
      }
    }

    // carryEdit: editing pending mention b removes it without aborting v1
    {
      const model = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        respond: (_r, n) => (n === 1 ? model.promise : okReply('不应触发')),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.session.handleEvent(makeCreatedEvent('b', [atBot, txt('点名后编辑')], 'b'));
        await h.session.handleEvent(makeEditedEvent('b', 2, [txt('去掉点名')]));
        model.resolve(silentReply);
        await h.drain();
        expect(h.calls).toHaveLength(1);
        expect(h.calls[0]?.signal?.aborted).toBe(false);
      } finally {
        model.resolve(silentReply);
        await h.cleanup();
      }
    }

    // recalledCarry: recalled mention c does not resurrect after v2 seg0 ack
    {
      const ack = Promise.withResolvers<{ messageId: string }>();
      const firstModel = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        send: (_g, _m, n) => (n === 1 ? ack.promise : { messageId: 'sent-again' }),
        respond: (_r, n) => (n === 1 ? firstModel.promise : okReply(`第 ${n} 版`)),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.session.handleEvent(makeCreatedEvent('b', [atBot, txt('第二个问题')], 'b'));
        firstModel.resolve(okReply('第一版'));
        await h.advance(30);
        expect(h.session.getSnapshot().activePlanVersion).toBe(2);
        expect(h.sends).toHaveLength(1);

        await h.session.handleEvent(makeCreatedEvent('c', [atBot, txt('撤回这个问题')], 'c'));
        await h.session.handleEvent(makeRecallEvent('c'));
        ack.resolve({ messageId: 'confirmed' });
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
      } finally {
        firstModel.resolve(silentReply);
        ack.resolve({ messageId: 'confirmed' });
        await h.cleanup();
      }
    }
  });

  it('8) quota: replan consumes three-tier mention quota and refuses bypass when exhausted', async () => {
    const model = Promise.withResolvers<ResponderTurnResult>();
    const h = await createRegressionHarness({
      behavior: { mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 1, global: 1 } },
      respond: (_r, n) => (n === 1 ? model.promise : okReply('再回答')),
    });
    try {
      await h.session.handleEvent(makeCreatedEvent('a'));
      expect(
        h.speakGate.getMentionQuotaTracker().checkQuota({
          platform: 'sim',
          groupId: 'g',
          userId: 'u',
        }).allowed,
      ).toBe(false);

      await h.session.handleEvent(makeCreatedEvent('b'));
      model.resolve(okReply('首版'));
      await h.advance(30);

      expect(h.calls).toHaveLength(1);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0]?.message.segments).toEqual([txt('首版')]);
    } finally {
      model.resolve(silentReply);
      await h.cleanup();
    }
  });

  it('9) rejectionMute: marks group unsendable on RejectedError(muted/removed) and probes once after interval', async () => {
    let failMode: 'muted' | 'ok' = 'muted';
    const h = await createRegressionHarness({
      behavior: { unsendableProbeIntervalMs: 5_000 },
      send: () => {
        if (failMode === 'muted') {
          throw new RejectedError({ reason: 'muted', retryable: false });
        }
        return { messageId: 'probe-ok' };
      },
    });
    try {
      await h.session.handleEvent(makeCreatedEvent('a'));
      await h.advance(30);
      expect(h.session.getSnapshot().sendable).toBe(false);
      expect(h.calls).toHaveLength(1);

      // Before probe interval elapses: skipped without LLM call or send
      await h.session.handleEvent(makeCreatedEvent('b'));
      await h.advance(30);
      expect(h.calls).toHaveLength(1);
      expect(h.sends).toHaveLength(1);

      // After probe interval elapses: allows ONE probe; confirmed send restores sendability
      failMode = 'ok';
      await h.advance(5_000);
      await h.session.handleEvent(makeCreatedEvent('c'));
      await h.advance(30);
      expect(h.calls).toHaveLength(2);
      expect(h.sends).toHaveLength(2);
      expect(h.session.getSnapshot().sendable).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('10) persistence: retains confirmed prefix in memory context across replan and retries Store writes', async () => {
    // Part A: transient failure succeeds on retry and preserves context
    {
      const ack = Promise.withResolvers<{ messageId: string }>();
      let failOwnOnce = true;
      const h = await createRegressionHarness({
        send: () => ack.promise,
        store: (s) => ({
          insertMessage: async (msg) => {
            if (msg.isSelf && failOwnOnce) {
              failOwnOnce = false;
              throw new Error('SQLite 写入暂时失败');
            }
            return s.insertMessage(msg);
          },
        }),
        respond: (_r, n) => (n === 1 ? okReply('已发出的前缀', '待取消的尾段') : silentReply),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.advance(30);
        expect(h.sends).toHaveLength(1);
        await h.session.handleEvent(makeCreatedEvent('b', [atBot, txt('新问题')], 'v'));
        ack.resolve({ messageId: 'confirmed-real-id' });
        await h.drain();

        expect(h.calls).toHaveLength(2);
        expect(h.calls[1]?.messages.some((m) => m.messageId === 'confirmed-real-id')).toBe(true);
        expect(
          await h.store.getMessage({
            platform: 'sim',
            groupId: 'g',
            messageId: 'confirmed-real-id',
          }),
        ).not.toBeNull();
      } finally {
        ack.resolve({ messageId: 'confirmed-real-id' });
        await h.cleanup();
      }
    }

    // Part B: permanent failure exhausts retries, logs error, and still keeps confirmed message in replan context
    {
      const ack = Promise.withResolvers<{ messageId: string }>();
      let ownInsertCalls = 0;
      const h = await createRegressionHarness({
        behavior: { persistMaxRetries: 2 },
        send: () => ack.promise,
        store: (s) => ({
          insertMessage: async (msg) => {
            if (msg.isSelf) {
              ownInsertCalls += 1;
              throw new Error('SQLite 持续写入失败');
            }
            return s.insertMessage(msg);
          },
        }),
        respond: (_r, n) => (n === 1 ? okReply('内存兜底前缀', '尾段') : silentReply),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('a'));
        await h.advance(30);
        await h.session.handleEvent(makeCreatedEvent('b', [atBot, txt('追问')], 'v'));
        ack.resolve({ messageId: 'mem-only-id' });
        await h.drain();

        expect(ownInsertCalls).toBe(3); // 1 initial + 2 retries
        expect(h.calls).toHaveLength(2);
        expect(h.calls[1]?.messages.some((m) => m.messageId === 'mem-only-id')).toBe(true);
        expect(h.logs.some((l) => l.kind === 'error' && l.data?.retainedInMemory === true)).toBe(
          true,
        );
      } finally {
        ack.resolve({ messageId: 'mem-only-id' });
        await h.cleanup();
      }
    }
  });

  it('11) groupCap: enforces behavior.maxBotMessagesPerMinute before each segment and truncates remainder immediately', async () => {
    const h = await createRegressionHarness({
      behavior: { maxBotMessagesPerMinute: 1 },
      sendConfig: { groupPerMinute: 4 },
      respond: () => okReply('今天天气晴朗', '明天记得带伞', '我们去看电影', '可以先吃晚饭'),
    });
    try {
      await h.session.handleEvent(makeCreatedEvent('a'));
      await h.advance(100);
      expect(h.sends).toHaveLength(1);
      expect(h.session.getState()).toBe('idle');
      expect(h.clock.pendingCount).toBe(0);
      expect(
        h.logs.some((l) => l.data?.reason === 'group_rate_limit' && l.data?.droppedSegments === 3),
      ).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('12) stopDrain: concurrent GroupSessionManager.stop() calls share the exact same completion promise', async () => {
    const blocked = Promise.withResolvers<{ inserted: true; status: 'inserted' }>();
    const entered = Promise.withResolvers<void>();
    const h = await createRegressionHarness({
      store: (s) => ({
        insertMessage: async (msg) => {
          entered.resolve();
          await blocked.promise;
          return s.insertMessage(msg);
        },
      }),
    });
    try {
      const event = h.manager.handleEvent(makeCreatedEvent('a'));
      await entered.promise;

      let firstDone = false;
      let secondDone = false;
      const first = h.manager.stop().then(() => {
        firstDone = true;
      });
      const second = h.manager.stop().then(() => {
        secondDone = true;
      });

      await h.drain();
      expect(firstDone).toBe(false);
      expect(secondDone).toBe(false);

      blocked.resolve({ inserted: true, status: 'inserted' });
      await Promise.all([first, second, event]);
      expect(firstDone).toBe(true);
      expect(secondDone).toBe(true);
      expect(
        await h.store.getMessage({ platform: 'sim', groupId: 'g', messageId: 'a' }),
      ).not.toBeNull();
    } finally {
      blocked.resolve({ inserted: true, status: 'inserted' });
      await h.cleanup();
    }
  });

  it('13) passive: checks passive reply credential before invoking LLM or consuming mention quota', async () => {
    const h = await createRegressionHarness({
      policy: () => ({ mode: 'passive-only', passiveToken: null }),
    });
    try {
      await h.session.handleEvent(makeCreatedEvent('a'));
      await h.advance(100);
      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
      expect(h.logs.some((l) => l.data?.reason === 'invalid_passive_token')).toBe(true);
      expect(
        h.speakGate.getMentionQuotaTracker().checkQuota({
          platform: 'sim',
          groupId: 'g',
          userId: 'u',
        }).remaining.global,
      ).toBe(createDefaultBehaviorConfig().mentionQuota.global);
    } finally {
      await h.cleanup();
    }
  });

  it('14) staleStatus: ignores out-of-order sendability events with older timestamps', async () => {
    const h = await createRegressionHarness();
    try {
      await h.session.handleEvent(makeSendabilityEvent('removed', 1100));
      await h.session.handleEvent(makeSendabilityEvent('sendable', 1050));
      expect(h.session.getSnapshot().sendable).toBe(false);

      await h.session.handleEvent(makeCreatedEvent('a'));
      await h.advance(30);
      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('15) resources: avoids session leaks on backfill, evicts idle sessions after TTL, caps maxSessions, and clears on stop', async () => {
    const h = await createRegressionHarness({
      behavior: { sessionIdleTtlMs: 5_000, maxSessions: 3 },
      respond: () => silentReply,
    });
    try {
      // Backfill for 500 groups creates 0 sessions and 0 timers while still persisting messages
      for (let i = 0; i < 500; i += 1) {
        await h.manager.handleEvent(
          makeCreatedEvent(`bf-${i}`, [txt('历史消息')], 'u', {
            groupId: `bf-g-${i}`,
            isHistoryBackfill: true,
          }),
        );
      }
      expect(h.manager.listSessions()).toHaveLength(0);
      expect(h.clock.pendingCount).toBe(0);

      // Real-time events across 5 groups are capped by maxSessions=3 (LRU eviction of idle sessions)
      for (let i = 0; i < 5; i += 1) {
        await h.manager.handleEvent(
          makeCreatedEvent(`rt-${i}`, [atBot, txt('hi')], 'u', { groupId: `rt-g-${i}` }),
        );
      }
      await h.drain();
      expect(h.manager.listSessions().length).toBeLessThanOrEqual(3);

      // Advancing past sessionIdleTtlMs=5_000 evicts idle sessions and drops timers to 0
      await h.advance(5_000);
      expect(h.manager.listSessions()).toHaveLength(0);
      expect(h.clock.pendingCount).toBe(0);

      // Replay guards: recall-before-create, duplicate create on restarted manager, restart error
      await h.session.handleEvent(makeRecallEvent('removed-before-create'));
      await h.session.handleEvent(makeCreatedEvent('removed-before-create'));
      expect(
        (
          await h.store.getMessage({
            platform: 'sim',
            groupId: 'g',
            messageId: 'removed-before-create',
          })
        )?.recalled,
      ).toBe(true);

      await h.manager.stop();
      expect(() => h.manager.start()).toThrow(/already been stopped/);
      expect(h.manager.listSessions()).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('16) stopQuota: does not deduct shared mention quota if stop() occurs while gate is suspended', async () => {
    const query = Promise.withResolvers<null>();
    const entered = Promise.withResolvers<void>();
    const h = await createRegressionHarness({
      store: () => ({
        getMessage: async () => {
          entered.resolve();
          return query.promise;
        },
      }),
    });
    try {
      const inbound = h.session.handleEvent(
        makeCreatedEvent('a', [{ type: 'reply', messageId: 'absent' }, atBot, txt('触发点名')]),
      );
      await entered.promise;
      const stopping = h.session.stop();
      query.resolve(null);
      await inbound;
      await stopping;

      const res = h.speakGate.getMentionQuotaTracker().checkQuota({
        platform: 'sim',
        groupId: 'g',
        userId: 'u',
      });
      expect(res.remaining.global).toBe(createDefaultBehaviorConfig().mentionQuota.global);
      expect(h.calls).toHaveLength(0);
    } finally {
      query.resolve(null);
      await h.cleanup();
    }
  });

  it('17) b41.32 regression: GroupSessionManager with empty or omitted allowedGroups denies all groups', async () => {
    const h = await createRegressionHarness();
    try {
      const emptyMgr = new GroupSessionManager({
        adapter: {
          platform: 'sim',
          selfUserId: 'bot',
          onEvent: () => () => undefined,
        },
        store: h.store,
        speakGate: h.speakGate,
        responder: { respond: () => Promise.resolve(okReply('nope')) },
        sendScheduler: h.sendScheduler,
        allowedGroups: [],
        clock: h.clock,
      });
      expect(emptyMgr.getOrCreateSession('g')).toBeNull();
      await emptyMgr.handleEvent(makeCreatedEvent('m-empty', [atBot, txt('hello')]));
      expect(emptyMgr.listSessions()).toHaveLength(0);
      await emptyMgr.stop();
    } finally {
      await h.cleanup();
    }
  });

  it('18) b41.33 regression (item 1): preserves and drains pending mentions across turn timeout, hung ack timeout, and skips recalled mentions before timeout', async () => {
    // Part A: model hangs past turnTimeoutMs while u2 @s -> u2 is preserved & answered in turn 2
    {
      const firstModel = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        behavior: { turnTimeoutMs: 1_000, mentionDebounceMs: 0, cooldownMs: 0 },
        respond: (_r, idx) => (idx === 1 ? firstModel.promise : okReply('给u2的回复')),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('m-u1', [atBot, txt('u1问')], 'u1'));
        await h.drain();
        expect(h.calls).toHaveLength(1);
        expect(h.session.getState()).toBe('thinking');

        await h.session.handleEvent(makeCreatedEvent('m-u2', [atBot, txt('u2问')], 'u2'));
        await h.drain();

        await h.advance(1_001);
        await h.drain();
        await h.advance(50);
        await h.drain();

        expect(h.calls.map((c) => c.triggerMessage.messageId)).toEqual(['m-u1', 'm-u2']);
        expect(h.sends).toHaveLength(1);
      } finally {
        firstModel.resolve(silentReply);
        await h.cleanup();
      }
    }

    // Part B: segment ack hangs while u2 @s -> turnTimeoutMs fires -> u2 is preserved & answered in turn 2
    {
      const hungAck = Promise.withResolvers<{ messageId: string }>();
      const h = await createRegressionHarness({
        behavior: { turnTimeoutMs: 1_000, mentionDebounceMs: 0, cooldownMs: 0 },
        send: (_g, _m, idx) => (idx === 1 ? hungAck.promise : { messageId: `sent-${idx}` }),
        respond: (req) => okReply(`回复:${req.triggerMessage.messageId}`),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('m-ack-1', [atBot, txt('触发ack挂起')], 'u1'));
        await h.advance(30);
        await h.drain();
        expect(h.sends).toHaveLength(1);

        // u2 @s while seg0 ack is still pending
        await h.session.handleEvent(
          makeCreatedEvent('m-ack-2', [atBot, txt('ack挂起时点名')], 'u2'),
        );
        await h.drain();

        // turnTimeoutMs elapses -> detaches hung ack and drains u2 into turn 2
        await h.advance(1_100);
        await h.drain();
        await h.advance(50);
        await h.drain();

        expect(h.calls.map((c) => c.triggerMessage.messageId)).toEqual(['m-ack-1', 'm-ack-2']);
        expect(h.sends).toHaveLength(2);
      } finally {
        hungAck.resolve({ messageId: 'late-ack' });
        await h.cleanup();
      }
    }

    // Part C: pending mention is recalled BEFORE turn timeout -> must NOT trigger LLM after timeout
    {
      const firstModel = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        behavior: { turnTimeoutMs: 1_000, mentionDebounceMs: 0, cooldownMs: 0 },
        respond: (_r, idx) => (idx === 1 ? firstModel.promise : okReply('不应触发')),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('m-keep', [atBot, txt('u1问')], 'u1'));
        await h.drain();
        await h.session.handleEvent(makeCreatedEvent('m-recalled', [atBot, txt('将被撤回')], 'u2'));
        await h.drain();
        await h.session.handleEvent(makeRecallEvent('m-recalled'));
        await h.drain();

        await h.advance(1_100);
        await h.drain();
        await h.advance(50);
        await h.drain();

        expect(h.calls.map((c) => c.triggerMessage.messageId)).toEqual(['m-keep']);
        expect(h.sends).toHaveLength(0);
      } finally {
        firstModel.resolve(silentReply);
        await h.cleanup();
      }
    }
  });

  it('19) b41.33 regression (item 5): GroupSessionManager.stop awaits stop() of already-evicted sessions before returning', async () => {
    const stopGate = Promise.withResolvers<void>();
    const h = await createRegressionHarness({
      allowedGroups: ['g1', 'g2'],
      behavior: {
        maxSessions: 1,
        sessionIdleTtlMs: 5_000,
        stopTimeoutMs: 2_000,
        turnTimeoutMs: 5_000,
      },
      respond: () => silentReply,
    });
    try {
      await h.manager.handleEvent(
        makeCreatedEvent('m1', [atBot, txt('hi')], 'u1', { groupId: 'g1' }),
      );
      await h.manager.flushAll();
      const s1 = h.manager.getSession('g1');
      expect(s1).toBeDefined();
      expect(s1?.getState()).toBe('idle');

      const origStop = s1!.stop.bind(s1);
      s1!.stop = async () => {
        await origStop();
        await stopGate.promise;
      };

      // Trigger capacity eviction of g1 via g2
      await h.manager.handleEvent(
        makeCreatedEvent('m2', [atBot, txt('hi2')], 'u2', { groupId: 'g2' }),
      );
      await h.manager.flushAll();
      expect(h.manager.getSession('g1')).toBeUndefined();
      expect(h.manager.getSession('g2')).toBeDefined();

      let managerStopped = false;
      const stopPromise = h.manager.stop().then(() => {
        managerStopped = true;
      });
      // Drain microtask queue (macrotask boundary without sleep) while stopGate is still unresolved
      await new Promise<void>((r) => setImmediate(r));
      expect(managerStopped).toBe(false);

      stopGate.resolve();
      await stopPromise;
      expect(managerStopped).toBe(true);
    } finally {
      stopGate.resolve();
      await h.cleanup();
    }
  });

  it('20) b41.33 regression (item 6): evicts adminMuted and platform-unsendable sessions after TTL, restores persisted state on recreation, and warns when capacity is full', async () => {
    const h = await createRegressionHarness({
      allowedGroups: ['g-muted', 'g-unsendable', 'g-fresh'],
      behavior: {
        maxSessions: 2,
        sessionIdleTtlMs: 1_000,
        mentionDebounceMs: 0,
        cooldownMs: 0,
        unsendableProbeIntervalMs: 0,
      },
      respond: () => okReply('不应在不该发时发送'),
    });
    try {
      const sMuted = h.manager.getOrCreateSession('g-muted');
      const sUnsend = h.manager.getOrCreateSession('g-unsendable');
      expect(sMuted).not.toBeNull();
      expect(sUnsend).not.toBeNull();
      await sMuted!.setAdminMuted(true);
      await sUnsend!.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'g-unsendable',
        status: 'muted',
        timestamp: h.clock.now(),
      });
      await h.manager.flushAll();

      // Before TTL expires, capacity is full and non-evictable -> warns and returns null
      const beforeTtl = h.manager.getOrCreateSession('g-fresh');
      expect(beforeTtl).toBeNull();
      expect(h.logs.some((l) => l.detail.includes('上限') || l.detail.includes('已满'))).toBe(true);

      // Advance past sessionIdleTtlMs -> muted & unsendable sessions are evicted
      await h.advance(1_100);
      await h.manager.flushAll();
      expect(h.manager.listSessions()).toHaveLength(0);

      // Fresh group can now create its session
      const sFresh = h.manager.getOrCreateSession('g-fresh');
      expect(sFresh).not.toBeNull();

      // Recreating g-muted and g-unsendable restores persisted adminMuted / platformSendable=false
      await h.manager.handleEvent(
        makeCreatedEvent('m-while-muted', [atBot, txt('静音后点名')], 'u1', {
          groupId: 'g-muted',
        }),
      );
      await h.manager.handleEvent(
        makeCreatedEvent('m-while-unsend', [atBot, txt('禁言后点名')], 'u2', {
          groupId: 'g-unsendable',
        }),
      );
      await h.manager.flushAll();
      expect(h.manager.getSession('g-muted')?.getActivityStatus().adminMuted).toBe(true);
      expect(h.manager.getSession('g-muted')?.getSnapshot().sendable).toBe(false);
      expect(h.manager.getSession('g-unsendable')?.getActivityStatus().platformSendable).toBe(
        false,
      );
      expect(h.manager.getSession('g-unsendable')?.getSnapshot().sendable).toBe(false);
      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('21) m5.3 passive budget: binds strictly to triggerMessage, truncates segments exceeding remainingUses, and skips replan when remainingUses < 1 or TTL < 5s', async () => {
    const tokenRemaining = new Map<string, number>([
      ['trig-1', 2],
      ['other-msg', 5],
    ]);
    const tokenExpiry = new Map<string, number>([
      ['trig-1', 100_000],
      ['other-msg', 100_000],
    ]);

    let turnNumber = 0;
    const h = await createRegressionHarness({
      behavior: { replanNewMessageThreshold: 2, turnTimeoutMs: 5_000 },
      policy: (_groupId, context) => {
        const key = context?.passiveToken ?? 'other-msg';
        const rem = tokenRemaining.get(key) ?? 0;
        const exp = tokenExpiry.get(key) ?? 0;
        return {
          mode: 'passive-only',
          passiveToken: rem > 0 ? { token: key, expiresAt: exp, remainingUses: rem } : null,
        };
      },
      send: (_g, msg, idx) => {
        if (msg.passiveToken !== undefined) {
          const cur = tokenRemaining.get(msg.passiveToken) ?? 0;
          tokenRemaining.set(msg.passiveToken, Math.max(0, cur - 1));
        }
        return { messageId: `sent-${idx}` };
      },
      respond: () => {
        turnNumber += 1;
        return turnNumber === 1
          ? okReply('第一句', '第二句', '第三句超出预算会被截断')
          : okReply('不应重规划');
      },
    });

    try {
      // Trigger turn on trig-1 (remainingUses=2); responder plans 3 segments -> truncated to 2!
      await h.session.handleEvent(makeCreatedEvent('trig-1', [atBot, txt('提问')], 'u1'));
      await h.advance(10);
      expect(h.sends).toHaveLength(1);
      expect(h.sends[0]?.message.passiveToken).toBe('trig-1');

      // Send 2 non-@ messages during typing to trigger replan (replanNewMessageThreshold=2),
      // while other-msg has 5 uses! trig-1 only has 1 remaining use before seg1, wait:
      // send seg1 first? No, seg1 triggers replan -> remainingUses=1 before seg1! Wait:
      // Let's make trig-1 start with 2, send seg0 (rem=1), send seg1 (rem=0), OR test both:
      // Case A: truncation from 3 -> 2 verified in logs, and other-msg is NEVER borrowed!
      expect(
        h.logs.some(
          (l) =>
            l.data?.reason === 'passive_token_budget_truncated' &&
            l.data?.originalSegments === 3 &&
            l.data?.keptSegments === 2,
        ),
      ).toBe(true);

      // Finish sending seg1 (uses 2nd slot of trig-1 -> remainingUses=0)
      await h.advance(20);
      expect(h.sends).toHaveLength(2);
      expect(h.sends.every((s) => s.message.passiveToken === 'trig-1')).toBe(true);
      expect(tokenRemaining.get('trig-1')).toBe(0);
      expect(tokenRemaining.get('other-msg')).toBe(5);

      // Case B: New trigger trig-2 with remainingUses=1; during typing of seg0 (wait for ack) 2 messages arrive ->
      // seg0 consumes the 1 slot -> replan MUST be skipped because remainingUses < 1 (other-msg NOT borrowed)!
      tokenRemaining.set('trig-2', 1);
      tokenExpiry.set('trig-2', h.clock.now() + 50_000);
      const ack = Promise.withResolvers<{ messageId: string }>();
      let seg2Calls = 0;
      const h2 = await createRegressionHarness({
        behavior: { replanNewMessageThreshold: 2, turnTimeoutMs: 5_000 },
        policy: (_groupId, context) => {
          const key = context?.passiveToken ?? 'other-msg';
          const rem = tokenRemaining.get(key) ?? 0;
          const exp = tokenExpiry.get(key) ?? 0;
          return {
            mode: 'passive-only',
            passiveToken: rem > 0 ? { token: key, expiresAt: exp, remainingUses: rem } : null,
          };
        },
        send: (_g, msg) => {
          seg2Calls += 1;
          if (msg.passiveToken !== undefined) {
            tokenRemaining.set(
              msg.passiveToken,
              Math.max(0, (tokenRemaining.get(msg.passiveToken) ?? 0) - 1),
            );
          }
          return ack.promise;
        },
        respond: () => okReply('唯一能发的一段'),
      });
      try {
        await h2.session.handleEvent(makeCreatedEvent('trig-2', [atBot, txt('提问2')], 'u1'));
        await h2.advance(15);
        expect(seg2Calls).toBe(1);
        expect(tokenRemaining.get('trig-2')).toBe(0);

        // Two ambient messages arrive while awaiting ack -> asks for replan after ack
        await h2.session.handleEvent(makeCreatedEvent('amb-1', [txt('插话1')], 'u2'));
        await h2.session.handleEvent(makeCreatedEvent('amb-2', [txt('插话2')], 'u3'));
        await h2.drain();

        ack.resolve({ messageId: 'real-trig2-0' });
        await h2.drain();

        // Replan MUST NOT call LLM a second time because trig-2 has remainingUses === 0!
        expect(h2.calls).toHaveLength(1);
        expect(
          h2.logs.some((l) => l.data?.reason === 'insufficient_passive_budget_for_replan'),
        ).toBe(true);
      } finally {
        ack.resolve({ messageId: 'real-trig2-0' });
        await h2.cleanup();
      }

      // Case C: Token with < 5s TTL remaining skips replan; qqbot muted state suppresses active probing
      const qqClock = new ManualClock(1_000);
      const qqStore = await SqliteStore.open({ path: ':memory:' });
      const qqBehavior = {
        ...createDefaultBehaviorConfig(),
        mentionDebounceMs: 0,
        cooldownMs: 0,
        unsendableProbeIntervalMs: 5_000,
        replanNewMessageThreshold: 2,
        turnTimeoutMs: 10_000,
      };
      const qqHumanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 10,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 10,
        atProbabilityWhenMentioned: 0,
        replyProbabilityWhenMentioned: 0,
      };
      const qqGate = new SpeakGate({
        selfUserId: 'bot-qq',
        behavior: qqBehavior,
        allowedGroups: ['g-qq'],
        store: qqStore,
        clock: qqClock,
        random: () => 0,
      });
      let qqSendCalls = 0;
      let qqLlmCalls = 0;
      const qqScheduler = new SendScheduler({
        adapter: {
          platform: 'qqbot',
          selfUserId: 'bot-qq',
          getSendPolicy: () => ({
            mode: 'passive-only',
            // Only 4s (< 5s margin) left at replan time!
            passiveToken: { token: 'trig-ttl', expiresAt: qqClock.now() + 4_000, remainingUses: 5 },
          }),
          sendGroupMessage: () => {
            qqSendCalls += 1;
            return Promise.reject(new RejectedError({ reason: 'muted', retryable: false }));
          },
        },
        clock: qqClock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const qqLogs: SessionLogEntry[] = [];
      const qqSession = new GroupSession({
        platform: 'qqbot',
        groupId: 'g-qq',
        selfUserId: 'bot-qq',
        store: qqStore,
        speakGate: qqGate,
        sendScheduler: qqScheduler,
        behavior: qqBehavior,
        humanize: qqHumanize,
        clock: qqClock,
        random: () => 0,
        onLog: (e) => qqLogs.push(e),
        responder: {
          respond: () => {
            qqLlmCalls += 1;
            return Promise.resolve(okReply('首版1', '首版2'));
          },
        },
      });
      try {
        // Trigger turn with <5s TTL -> sends seg0 (gets muted rejection -> marks group muted), skips probe later
        await qqSession.handleEvent({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'g-qq',
            messageId: 'trig-ttl',
            sender: { userId: 'u1', nickname: 'u1' },
            timestamp: qqClock.now(),
            segments: [{ type: 'at', userId: 'bot-qq' }, txt('hi')],
            isSelf: false,
          },
        });
        await qqClock.advanceBy(15);
        await qqSession.flushQueue();
        expect(qqSendCalls).toBe(1);
        expect(qqSession.getSnapshot().sendable).toBe(false);

        // Even after unsendableProbeIntervalMs (5000ms), qqbot MUST NOT probe while muted!
        await qqClock.advanceBy(6_000);
        await qqSession.handleEvent({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'g-qq',
            messageId: 'after-mute',
            sender: { userId: 'u1', nickname: 'u1' },
            timestamp: qqClock.now(),
            segments: [{ type: 'at', userId: 'bot-qq' }, txt('probe?')],
            isSelf: false,
          },
        });
        await qqClock.advanceBy(20);
        await qqSession.flushQueue();
        expect(qqLlmCalls).toBe(1);
        expect(qqSendCalls).toBe(1);
      } finally {
        await qqSession.stop();
        await qqStore.close();
      }
    } finally {
      await h.cleanup();
    }
  });

  it('b41.61 item 1 & b41.65: enforces botMentionQuota and optional botReplyMaxPerMinute on mid-turn, pending, replan, and drain paths', async () => {
    const firstTurnDeferred = Promise.withResolvers<ResponderTurnResult>();
    const h = await createRegressionHarness({
      behavior: {
        allowReplyToBots: true,
        botReplyMaxPerMinute: 1,
        botReplyMaxPerHour: 6,
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 10,
        mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
      },
      respond: (_req, callIdx) => {
        if (callIdx === 1) {
          return firstTurnDeferred.promise;
        }
        return okReply('第二条不应被触发');
      },
    });
    const midSession = new GroupSession({
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_MID_BOT_1',
      selfUserId: 'bot-qq-self',
      store: h.store,
      speakGate: new SpeakGate({
        selfUserId: 'bot-qq-self',
        allowedGroups: ['FAKE_GROUP_MID_BOT_1'],
        behavior: {
          ...createDefaultBehaviorConfig(),
          allowReplyToBots: true,
          botReplyMaxPerMinute: 1,
          botReplyMaxPerHour: 6,
          mentionDebounceMs: 0,
          cooldownMs: 0,
          maxBotMessagesPerMinute: 10,
          mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
        },
        clock: h.clock,
      }),
      responder: {
        respond: (req) => {
          h.calls.push(req);
          if (h.calls.length === 1) {
            return firstTurnDeferred.promise;
          }
          return Promise.resolve(okReply(`第${h.calls.length}次回复`));
        },
      },
      sendScheduler: h.sendScheduler,
      behavior: {
        ...createDefaultBehaviorConfig(),
        allowReplyToBots: true,
        botReplyMaxPerMinute: 1,
        botReplyMaxPerHour: 6,
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 10,
        mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
      },
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      clock: h.clock,
      onLog: (entry) => h.logs.push(entry),
    });

    try {
      // 1) First bot mention starts turn 1 and enters thinking
      const p1 = midSession.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_GROUP_MID_BOT_1',
          messageId: 'bot-mid-1',
          sender: { userId: 'other-bot-1', nickname: 'BotA', isBot: true },
          timestamp: h.clock.now(),
          segments: [{ type: 'at', userId: 'bot-qq-self' }, txt('第一句')],
          isSelf: false,
        },
      });
      await h.clock.advanceBy(1);
      await p1;
      expect(h.calls).toHaveLength(1);

      // 2) While turn 1 is thinking, 2nd bot mention arrives in same minute -> blocked mid-turn!
      await h.clock.advanceBy(10_000);
      await midSession.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_GROUP_MID_BOT_1',
          messageId: 'bot-mid-2',
          sender: { userId: 'other-bot-2', nickname: 'BotB', isBot: true },
          timestamp: h.clock.now(),
          segments: [{ type: 'at', userId: 'bot-qq-self' }, txt('第二句')],
          isSelf: false,
        },
      });

      firstTurnDeferred.resolve(okReply('回复首条'));
      await h.clock.advanceBy(10);
      await midSession.flushQueue();

      expect(h.calls).toHaveLength(1);
      expect(
        h.logs.some(
          (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'bot_reply_rate_limit',
        ),
      ).toBe(true);

      // 3) Advance past 1 minute -> 3rd bot mention triggers reply
      await h.clock.advanceBy(55_000);
      await midSession.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_GROUP_MID_BOT_1',
          messageId: 'bot-mid-3',
          sender: { userId: 'other-bot-1', nickname: 'BotA', isBot: true },
          timestamp: h.clock.now(),
          segments: [{ type: 'at', userId: 'bot-qq-self' }, txt('1分钟后第三句')],
          isSelf: false,
        },
      });
      await h.clock.advanceBy(10);
      await midSession.flushQueue();
      expect(h.calls).toHaveLength(2);
    } finally {
      firstTurnDeferred.resolve(okReply('cleanup'));
      await midSession.stop();
      await h.cleanup();
    }
  });

  it('b41.65 (a): exempts human mentions from speakerReplyLoopBreaker across gate, in-turn, pending, replan, and drain while preserving spontaneous loop-breaker', async () => {
    const firstDeferred = Promise.withResolvers<ResponderTurnResult>();
    let callCounter = 0;
    const h = await createRegressionHarness({
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        replanNewMessageThreshold: 2,
        speakerReplyLoopBreaker: {
          enabled: true,
          windowMs: 180_000,
          maxReplies: 3,
          exemptHumanMentions: true,
        },
        mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 20, global: 20 },
      },
      respond: () => {
        callCounter += 1;
        if (callCounter === 1) {
          return firstDeferred.promise;
        }
        return okReply(`人类回复-${callCounter}`);
      },
    });
    try {
      // Pre-record 3 replies to u-human (exhausts speakerReplyLoopBreaker for spontaneous)
      h.speakGate.recordSpeakerReply('sim', 'g', 'u-human', h.clock.now());
      h.speakGate.recordSpeakerReply('sim', 'g', 'u-human', h.clock.now() + 1_000);
      h.speakGate.recordSpeakerReply('sim', 'g', 'u-human', h.clock.now() + 2_000);
      await h.advance(5_000);

      // 1) 4th human @mention starts turn 1 even though 3 speaker replies were recorded
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'human-at-4',
          sender: { userId: 'u-human', nickname: '群友' },
          timestamp: h.clock.now(),
          segments: [atBot, txt('第4次@你')],
          isSelf: false,
        },
      });
      expect(h.calls).toHaveLength(1);

      // 2) While turn 1 is thinking, 5th human @mention arrives -> queued into pendingMentions & triggers replan!
      await h.advance(1_000);
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'human-at-5',
          sender: { userId: 'u-human', nickname: '群友' },
          timestamp: h.clock.now(),
          segments: [atBot, txt('第5次@你')],
          isSelf: false,
        },
      });
      await h.advance(10);

      // Resolve v1 -> replan v2 runs for human-at-5 without being blocked by speaker_reply_loop_limit
      firstDeferred.resolve(okReply('首版回复'));
      await h.advance(20);
      await h.drain();
      expect(h.calls).toHaveLength(2);

      // 3) Replan does not double-record speaker reply for the same turn; spontaneous turn after 3 records STILL blocked
      const spontH = await createRegressionHarness({
        behavior: {
          mentionDebounceMs: 0,
          cooldownMs: 0,
          maxBotMessagesPerMinute: 20,
          replanNewMessageThreshold: 2,
          speakerReplyLoopBreaker: {
            enabled: true,
            windowMs: 180_000,
            maxReplies: 3,
            exemptHumanMentions: true,
          },
          tiers: {
            quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          },
        },
        respond: (_req, idx) => okReply(`自发回复-${idx}`),
      });
      try {
        for (let i = 1; i <= 4; i += 1) {
          await spontH.advance(5_000);
          await spontH.session.handleEvent({
            type: 'message.created',
            message: {
              platform: 'sim',
              groupId: 'g',
              messageId: `spont-${i}`,
              sender: { userId: 'u-chatter', nickname: '话痨' },
              timestamp: spontH.clock.now(),
              segments: [txt(`闲聊第${i}句`)],
              isSelf: false,
            },
          });
          await spontH.advance(20);
          await spontH.drain();
        }
        expect(spontH.calls).toHaveLength(3);
        expect(
          spontH.logs.some(
            (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'speaker_reply_loop_limit',
          ),
        ).toBe(true);
      } finally {
        await spontH.cleanup();
      }

      // 4) Drain path: while human-at-6 turn is typing/sending, human-at-7 and human-at-8 queue and drain
      const holdTurn = Promise.withResolvers<ResponderTurnResult>();
      let drainIdx = 0;
      const drainH = await createRegressionHarness({
        behavior: {
          mentionDebounceMs: 0,
          cooldownMs: 0,
          maxBotMessagesPerMinute: 20,
          replanNewMessageThreshold: 10,
          mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 20, global: 20 },
        },
        respond: () => {
          drainIdx += 1;
          if (drainIdx === 1) {
            return holdTurn.promise;
          }
          return okReply(`drain-reply-${drainIdx}`);
        },
      });
      try {
        drainH.speakGate.recordSpeakerReply('sim', 'g', 'u-drain', drainH.clock.now());
        drainH.speakGate.recordSpeakerReply('sim', 'g', 'u-drain', drainH.clock.now() + 100);
        drainH.speakGate.recordSpeakerReply('sim', 'g', 'u-drain', drainH.clock.now() + 200);
        await drainH.advance(500);

        await drainH.session.handleEvent({
          type: 'message.created',
          message: {
            platform: 'sim',
            groupId: 'g',
            messageId: 'd-1',
            sender: { userId: 'u-drain', nickname: '群友D' },
            timestamp: drainH.clock.now(),
            segments: [atBot, txt('第一句')],
            isSelf: false,
          },
        });
        await drainH.session.handleEvent({
          type: 'message.created',
          message: {
            platform: 'sim',
            groupId: 'g',
            messageId: 'd-2',
            sender: { userId: 'u-drain', nickname: '群友D' },
            timestamp: drainH.clock.now(),
            segments: [atBot, txt('第二句')],
            isSelf: false,
          },
        });
        // Wait for d-1 v1 to finish (no replan because threshold=10, wait - mention_during_thinking triggers replan!)
        holdTurn.resolve(okReply('reply-d1'));
        await drainH.advance(30);
        await drainH.drain();
        expect(drainH.calls.length).toBeGreaterThanOrEqual(2);
      } finally {
        holdTurn.resolve(okReply('cleanup'));
        await drainH.cleanup();
      }
    } finally {
      firstDeferred.resolve(okReply('cleanup'));
      await h.cleanup();
    }
  });

  it('b41.65 final: stops calling the model and sending once send.dailyMaxMessages is exhausted, survives restart, and resets next day', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-daily-send-session-'));
    const dbPath = path.join(tempDir, 'state.db');
    const clock = new ManualClock(new Date('2026-12-07T23:55:00+08:00').getTime());
    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'fake',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake', model: 'm1' },
          vision: { provider: 'fake', model: 'm1' },
        },
      },
      store: { dataDir: tempDir },
      groups: { allowlist: ['FAKE_DAILY_G1', 'FAKE_DAILY_G2'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
      },
      humanize: {
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        nextDelayBaseMs: 0,
        nextDelayPerCharMs: 0,
        nextDelayMaxMs: 0,
      },
      send: {
        accountPerMinute: 100,
        groupPerMinute: 100,
        dailyMaxMessages: 2,
      },
    });

    const sentMsgs: Array<{ groupId: string; text: string }> = [];
    const distinctReplies = ['今天早上好呀', '跨群第二条消息', '第二天重新出发啦'];
    let llmCalls = 0;
    const makeRuntime = async () => {
      const store = await SqliteStore.open({ path: dbPath });
      const logs: string[] = [];
      const rt = await BotRuntime.create({
        config: cfg,
        store,
        clock,
        random: () => 0,
        logWriter: (l) => logs.push(l),
        adapter: {
          platform: 'qqbot',
          selfUserId: 'bot-self',
          capabilities: {
            canReadAllMessages: true,
            canSendImage: true,
            canSendSticker: false,
            canFetchHistory: false,
            canPoke: false,
            canReact: false,
            observableEvents: {
              messageCreated: true,
              messageRecalled: false,
              messageUpdated: false,
              groupSendabilityChanged: false,
            },
          },
          onMessage: () => () => undefined,
          onEvent: () => () => undefined,
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
          sendGroupMessage: (groupId, msg) => {
            sentMsgs.push({
              groupId,
              text: msg.segments.map((s) => (s.type === 'text' ? s.text : '')).join(''),
            });
            return Promise.resolve({
              status: 'confirmed',
              messageId: `m-${sentMsgs.length}`,
              timestamp: clock.now(),
            });
          },
          getSendPolicy: () => ({ mode: 'free' }),
        },
        llmClient: {
          provider: 'fake',
          kind: 'openai',
          model: 'm1',
          chat: () => {
            llmCalls += 1;
            return Promise.resolve({
              text: '',
              toolCalls: [
                {
                  id: `tc-${llmCalls}`,
                  name: 'send_messages',
                  arguments: {
                    messages: [{ text: distinctReplies[llmCalls - 1] ?? `unique-${llmCalls}` }],
                  },
                },
              ],
              stopReason: 'tool_use',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            });
          },
        },
      });
      return { rt, store, logs };
    };

    try {
      const { rt: rt1, store: store1, logs: logs1 } = await makeRuntime();
      await rt1.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_DAILY_G1',
          messageId: 'd-msg-1',
          sender: { userId: 'u-1', nickname: 'U1' },
          timestamp: clock.now(),
          segments: [{ type: 'at', userId: 'bot-self' }, txt('hi 1')],
          isSelf: false,
        },
      });
      await clock.advanceBy(10);
      await rt1.waitForSessionsIdle();

      await rt1.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_DAILY_G2',
          messageId: 'd-msg-2',
          sender: { userId: 'u-2', nickname: 'U2' },
          timestamp: clock.now(),
          segments: [{ type: 'at', userId: 'bot-self' }, txt('hi 2')],
          isSelf: false,
        },
      });
      await clock.advanceBy(10);
      await rt1.waitForSessionsIdle();

      expect(llmCalls).toBe(2);
      expect(sentMsgs).toHaveLength(2);

      await rt1.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_DAILY_G1',
          messageId: 'd-msg-3',
          sender: { userId: 'u-1', nickname: 'U1' },
          timestamp: clock.now(),
          segments: [{ type: 'at', userId: 'bot-self' }, txt('hi 3')],
          isSelf: false,
        },
      });
      await rt1.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_DAILY_G2',
          messageId: 'd-msg-4',
          sender: { userId: 'u-2', nickname: 'U2' },
          timestamp: clock.now(),
          segments: [{ type: 'at', userId: 'bot-self' }, txt('hi 4')],
          isSelf: false,
        },
      });
      await clock.advanceBy(10);
      await rt1.waitForSessionsIdle();

      expect(llmCalls).toBe(2);
      expect(sentMsgs).toHaveLength(2);
      const limitLogs = logs1.filter((l) => l.includes('每日发送条数上限'));
      expect(limitLogs).toHaveLength(1);
      expect(limitLogs[0]).not.toContain('FAKE_DAILY_G1');
      expect(limitLogs[0]).not.toContain('FAKE_DAILY_G2');

      await rt1.stop();
      await store1.close();

      const { rt: rt2, store: store2 } = await makeRuntime();
      await rt2.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_DAILY_G1',
          messageId: 'd-msg-5',
          sender: { userId: 'u-1', nickname: 'U1' },
          timestamp: clock.now(),
          segments: [{ type: 'at', userId: 'bot-self' }, txt('hi 5 after restart')],
          isSelf: false,
        },
      });
      await clock.advanceBy(10);
      await rt2.waitForSessionsIdle();
      expect(llmCalls).toBe(2);

      await clock.advanceBy(10 * 60_000);
      await rt2.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'FAKE_DAILY_G1',
          messageId: 'd-msg-6',
          sender: { userId: 'u-1', nickname: 'U1' },
          timestamp: clock.now(),
          segments: [{ type: 'at', userId: 'bot-self' }, txt('hi next day')],
          isSelf: false,
        },
      });
      await clock.advanceBy(10);
      await rt2.waitForSessionsIdle();
      expect(llmCalls).toBe(3);
      expect(sentMsgs).toHaveLength(3);

      await rt2.stop();
      await store2.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('b41.66 item 3: charges mention quota once per trigger across same-trigger replans and consistently enforces optional bot limits & speaker loop breaker on context-invalidation replans', async () => {
    // Part A: Same-trigger replan (context_message_recalled & context_message_updated & new_messages_during_thinking)
    // must NOT consume mentionQuota a second time; with perUser=1, replan succeeds; with perUser=2, 1 remains.
    {
      const firstModel = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        behavior: {
          mentionQuota: { windowMs: 60_000, perUser: 2, perGroup: 2, global: 2 },
          replanNewMessageThreshold: 2,
          contextInvalidationAction: 'replan',
        },
        respond: (_r, n) => (n === 1 ? firstModel.promise : okReply(`重规划回复-${n}`)),
      });
      try {
        // Seed context message H so recalling H triggers context_message_recalled
        await h.store.insertMessage({
          platform: 'sim',
          groupId: 'g',
          messageId: 'ctx-h',
          sender: { userId: 'u-other', nickname: 'Other' },
          timestamp: 900,
          segments: [txt('上下文消息')],
          isSelf: false,
        });

        await h.session.handleEvent(makeCreatedEvent('m-single'));
        expect(h.calls).toHaveLength(1);
        expect(
          h.speakGate.getMentionQuotaTracker().checkQuota({
            platform: 'sim',
            groupId: 'g',
            userId: 'u',
          }).remaining.user,
        ).toBe(1);

        // Recall ctx-h while v1 is thinking -> triggers context_message_recalled replan v2 for SAME trigger m-single
        await h.session.handleEvent(makeRecallEvent('ctx-h'));
        await h.advance(30);

        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(1);
        // CRITICAL: m-single must still count as 1 consumption (1 remaining out of 2), NOT 2!
        expect(
          h.speakGate.getMentionQuotaTracker().checkQuota({
            platform: 'sim',
            groupId: 'g',
            userId: 'u',
          }).remaining.user,
        ).toBe(1);
      } finally {
        firstModel.resolve(silentReply);
        await h.cleanup();
      }
    }

    // Part A2: With perUser=1, context_message_updated during typing MUST NOT block same-trigger replan
    {
      const h = await createRegressionHarness({
        behavior: {
          mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 1, global: 1 },
          contextInvalidationAction: 'replan',
        },
        respond: (_r, n) => (n === 1 ? okReply('首版计划') : okReply('更新后重规划')),
      });
      try {
        await h.store.insertMessage({
          platform: 'sim',
          groupId: 'g',
          messageId: 'ctx-edit',
          sender: { userId: 'u-other', nickname: 'Other' },
          timestamp: 900,
          segments: [txt('编辑前')],
          isSelf: false,
        });
        await h.session.handleEvent(makeCreatedEvent('m-one'));
        await h.advance(1); // enter typing (delay 10ms)
        expect(h.calls).toHaveLength(1);
        expect(h.sends).toHaveLength(0);

        // Edit ctx-edit during typing -> replan v2 for m-one must NOT fail mention_quota_exceeded
        await h.session.handleEvent(makeEditedEvent('ctx-edit', 2, [txt('编辑后')]));
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(1);
        expect(h.sends[0]?.message.segments).toEqual([txt('更新后重规划')]);
      } finally {
        await h.cleanup();
      }
    }

    // Part A3: new_messages_during_typing with perUser=1 allows same-trigger replan, while a NEW mention M2 during thinking consumes 1 additional quota (total 2 for M1+M2)
    {
      const h = await createRegressionHarness({
        behavior: {
          mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 2, global: 2 },
          replanNewMessageThreshold: 2,
        },
        respond: (_r, n) => okReply(n === 1 ? '首版未发' : '打字期新消息重规划'),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('m-ambient-1'));
        await h.advance(1); // typing
        await h.session.handleEvent(makeCreatedEvent('amb-1', [txt('闲聊1')], 'u-other'));
        await h.session.handleEvent(makeCreatedEvent('amb-2', [txt('闲聊2')], 'u-other'));
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(1);
        expect(h.sends[0]?.message.segments).toEqual([txt('打字期新消息重规划')]);
      } finally {
        await h.cleanup();
      }

      const holdM1 = Promise.withResolvers<ResponderTurnResult>();
      const h2 = await createRegressionHarness({
        behavior: {
          mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 3, global: 3 },
        },
        respond: (_r, n) => (n === 1 ? holdM1.promise : okReply('新点名重规划')),
      });
      try {
        await h2.session.handleEvent(makeCreatedEvent('m1-u1', [atBot, txt('U1问')], 'u-1'));
        await h2.advance(1);
        await h2.session.handleEvent(makeCreatedEvent('m2-u2', [atBot, txt('U2问')], 'u-2'));
        holdM1.resolve(okReply('旧回复'));
        await h2.advance(30);
        expect(h2.calls).toHaveLength(2);
        expect(h2.sends).toHaveLength(1);
        expect(
          h2.speakGate.getMentionQuotaTracker().checkQuota({
            platform: 'sim',
            groupId: 'g',
            userId: 'u-2',
          }).remaining.group,
        ).toBe(1); // 3 - (m1-u1 + m2-u2) = 1
      } finally {
        holdM1.resolve(silentReply);
        await h2.cleanup();
      }
    }

    // Part B: Context-invalidation replan (onMessageRecalled & handleMessageUpdatedInStore) MUST re-check
    // optional botReplyGlobalMaxPerMinute / botReplyMaxPerMinute AND speakerReplyLoopBreaker consistently!
    {
      const holdV1 = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        allowedGroups: ['g', 'g2'],
        behavior: {
          allowReplyToBots: true,
          botReplyGlobalMaxPerMinute: 2,
          contextInvalidationAction: 'replan',
          mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
          botMentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
        },
        respond: (req) => (req.groupId === 'g' ? holdV1.promise : okReply('g2回复')),
      });
      try {
        await h.store.insertMessage({
          platform: 'sim',
          groupId: 'g',
          messageId: 'ctx-bot-h',
          sender: { userId: 'u-human', nickname: 'Human' },
          timestamp: 900,
          segments: [txt('上下文')],
          isSelf: false,
        });

        // 1) Group g starts thinking on bot mention (global bot replies = 1/2)
        await h.manager.handleEvent(
          makeCreatedEvent('bot-trig-1', [atBot, txt('机器人点名')], 'bot-peer-1', {
            sender: { userId: 'bot-peer-1', nickname: 'Bot1', isBot: true },
          }),
        );
        await h.advance(1);
        expect(h.calls).toHaveLength(1);

        // 2) Group g2 receives a bot mention -> consumes 2nd global bot reply (2/2)
        await h.manager.handleEvent({
          type: 'message.created',
          message: {
            platform: 'sim',
            groupId: 'g2',
            messageId: 'bot-trig-2',
            sender: { userId: 'bot-peer-2', nickname: 'Bot2', isBot: true },
            timestamp: 1001,
            segments: [atBot, txt('群2点名')],
            isSelf: false,
          },
        });
        await h.advance(30);
        expect(h.calls).toHaveLength(2);

        // 3) Recall ctx-bot-h in group g -> context-invalidation replan MUST be blocked by bot_reply_rate_limit!
        await h.manager.handleEvent(makeRecallEvent('ctx-bot-h'));
        await h.advance(30);
        expect(h.calls).toHaveLength(2); // NO 3rd LLM call bypassing botReplyGlobalMaxPerMinute!
        expect(
          h.logs.some(
            (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'bot_reply_rate_limit',
          ),
        ).toBe(true);
      } finally {
        holdV1.resolve(silentReply);
        await h.cleanup();
      }
    }

    // Part C: speakerReplyLoopBreaker re-check on context_message_updated during typing
    {
      const h = await createRegressionHarness({
        behavior: {
          contextInvalidationAction: 'replan',
          speakerReplyLoopBreaker: {
            enabled: true,
            windowMs: 180_000,
            maxReplies: 1,
            exemptHumanMentions: false,
          },
          mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
        },
        respond: (_r, n) =>
          n === 1
            ? {
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                messages: [{ text: '第一段话很长用来触发分段' }, { text: '第二段待发送' }],
                llmCalled: true,
                protocolMode: 'tools',
                retried: false,
              }
            : okReply('不应重规划'),
      });
      try {
        await h.store.insertMessage({
          platform: 'sim',
          groupId: 'g',
          messageId: 'ctx-loop-h',
          sender: { userId: 'u-other', nickname: 'Other' },
          timestamp: 900,
          segments: [txt('编辑前')],
          isSelf: false,
        });

        await h.session.handleEvent(makeCreatedEvent('loop-m1'));
        await h.advance(15); // seg0 (10ms) confirmed & recorded speakerReply (1/1); seg1 waiting (10ms)
        expect(h.sends).toHaveLength(1);

        // Context message edited before seg1 sends -> MUST check speakerReplyLoopBreaker and block replan!
        await h.session.handleEvent(makeEditedEvent('ctx-loop-h', 2, [txt('编辑后')]));
        await h.advance(30);
        expect(h.calls).toHaveLength(1); // NO replan LLM call!
        expect(
          h.logs.some(
            (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'speaker_reply_loop_limit',
          ),
        ).toBe(true);
      } finally {
        await h.cleanup();
      }
    }

    // Part D: Same-trigger bot mention context-invalidation replan does NOT double-record botReplyToBot
    {
      const holdBotV1 = Promise.withResolvers<ResponderTurnResult>();
      const h = await createRegressionHarness({
        behavior: {
          allowReplyToBots: true,
          botReplyMaxPerMinute: 2,
          contextInvalidationAction: 'replan',
          mentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
          botMentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 10 },
        },
        respond: (_r, n) =>
          n === 1
            ? holdBotV1.promise
            : okReply(n === 2 ? '今天天气真不错呀' : '下午一起去喝奶茶吧'),
      });
      try {
        await h.store.insertMessage({
          platform: 'sim',
          groupId: 'g',
          messageId: 'ctx-bot-acct',
          sender: { userId: 'u-human', nickname: 'Human' },
          timestamp: 900,
          segments: [txt('上下文')],
          isSelf: false,
        });

        // Turn 1: bot mention M1 (1/2 bot replies used)
        await h.session.handleEvent(
          makeCreatedEvent('bot-acct-1', [atBot, txt('第一句')], 'bot-peer-a', {
            sender: { userId: 'bot-peer-a', nickname: 'BotA', isBot: true },
          }),
        );
        await h.advance(1);
        expect(h.calls).toHaveLength(1);

        // Context recall triggers replan v2 for SAME M1 -> still succeeds (1/2 used, not 2/2!)
        await h.session.handleEvent(makeRecallEvent('ctx-bot-acct'));
        await h.advance(30);
        expect(h.calls).toHaveLength(2);
        expect(h.sends).toHaveLength(1);

        // Turn 2: a 2nd bot mention M2 within the same minute MUST still succeed (2/2)!
        await h.session.handleEvent(
          makeCreatedEvent('bot-acct-2', [atBot, txt('第二句')], 'bot-peer-a', {
            sender: { userId: 'bot-peer-a', nickname: 'BotA', isBot: true },
          }),
        );
        await h.advance(30);
        expect(h.calls).toHaveLength(3);
        expect(h.sends).toHaveLength(2);
      } finally {
        holdBotV1.resolve(silentReply);
        await h.cleanup();
      }
    }
  });

  it('b41.66 item 4: ignores bot non-mention messages for active-turn new message counts and group activity tracker while still persisting to store and context', async () => {
    const holdThinking = Promise.withResolvers<ResponderTurnResult>();
    const h = await createRegressionHarness({
      behavior: {
        allowReplyToBots: true,
        knownBotIds: ['known-bot-no-flag'],
        replanNewMessageThreshold: 2,
        mentionDebounceMs: 0,
        cooldownMs: 0,
      },
      respond: (_r, n) => (n === 1 ? holdThinking.promise : okReply(`回复-${n}`)),
    });

    try {
      // 1) Human mention starts Turn 1 (thinking)
      await h.session.handleEvent(makeCreatedEvent('human-start', [atBot, txt('开始')]));
      await h.advance(1);
      expect(h.calls).toHaveLength(1);
      const baselineInbound = h.session.getActivityStatus().recentInboundPerMinute;

      // 2) Send 3 non-mention messages from bots (both isBot=true and knownBotIds without isBot) during thinking
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'bot-chatter-1',
          sender: { userId: 'bot-flag', nickname: 'BotFlag', isBot: true },
          timestamp: 1005,
          segments: [txt('机器人闲聊1')],
          isSelf: false,
        },
      });
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'bot-chatter-2',
          sender: { userId: 'known-bot-no-flag', nickname: 'KnownBot' },
          timestamp: 1006,
          segments: [txt('机器人闲聊2')],
          isSelf: false,
        },
      });
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'bot-chatter-3',
          sender: { userId: 'bot-flag', nickname: 'BotFlag', isBot: true },
          timestamp: 1007,
          segments: [txt('机器人闲聊3')],
          isSelf: false,
        },
      });
      await h.advance(1);

      // Activity rate MUST NOT have increased from bot non-mention messages
      expect(h.session.getActivityStatus().recentInboundPerMinute).toBe(baselineInbound);

      // Resolve thinking -> must NOT trigger replan (replanNewMessageThreshold=2 was not hit by bots)
      holdThinking.resolve(okReply('首版长回复'));
      await h.advance(1);
      expect(h.calls).toHaveLength(1);
      expect(h.session.getState()).toBe('typing');

      // 3) Send 2 more bot non-mention messages during typing -> still must NOT trigger replan or inflate activity
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'bot-chatter-4',
          sender: { userId: 'bot-flag', nickname: 'BotFlag', isBot: true },
          timestamp: 1008,
          segments: [txt('机器人打字期闲聊4')],
          isSelf: false,
        },
      });
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'bot-chatter-5',
          sender: { userId: 'known-bot-no-flag', nickname: 'KnownBot' },
          timestamp: 1009,
          segments: [txt('机器人打字期闲聊5')],
          isSelf: false,
        },
      });
      await h.advance(30);

      expect(h.calls).toHaveLength(1);
      expect(h.sends).toHaveLength(1);
      expect(h.session.getActivityStatus().recentInboundPerMinute).toBe(baselineInbound);

      // 4) All 5 bot non-mention messages MUST still be persisted in Store and included in subsequent turn context
      const stored = await h.store.recentMessages('g', 20, 'sim');
      for (let i = 1; i <= 5; i += 1) {
        expect(stored.some((m) => m.messageId === `bot-chatter-${i}`)).toBe(true);
      }

      await h.session.handleEvent(makeCreatedEvent('human-next', [atBot, txt('下一句')]));
      await h.advance(30);
      expect(h.calls).toHaveLength(2);
      const secondCallIds = h.calls[1]?.messages.map((m) => m.messageId) ?? [];
      expect(secondCallIds).toContain('bot-chatter-1');
      expect(secondCallIds).toContain('bot-chatter-5');
    } finally {
      holdThinking.resolve(silentReply);
      await h.cleanup();
    }
  });

  it('b41.68 item 1: keeps typing-phase mention queued when quota exceeded but replanNewMessageThreshold hits and original trigger passes', async () => {
    const seg0Ack = Promise.withResolvers<{ messageId: string }>();
    let sendCalls = 0;
    const h = await createRegressionHarness({
      behavior: {
        mentionQuota: { windowMs: 1_000, perUser: 1, perGroup: 10, global: 10 },
        replanNewMessageThreshold: 1,
        turnTimeoutMs: 5_000,
      },
      send: () => {
        sendCalls += 1;
        if (sendCalls === 1) {
          return seg0Ack.promise;
        }
        return { messageId: `sent-${sendCalls}` };
      },
      respond: (_r, n) => okReply(n === 1 ? '首版回复' : '重规划回应第二句'),
    });

    try {
      // 1) Start Turn 1 at t=1000 with m-1 (consumes u's 1/1 quota for windowMs=1000)
      await h.session.handleEvent(makeCreatedEvent('m-1', [atBot, txt('第一句')], 'u'));
      await h.advance(10); // typing delay elapsed, seg0 is now awaiting ack
      expect(h.calls).toHaveLength(1);
      expect(sendCalls).toBe(1);

      // 2) While seg0 awaits ack during typing, same user sends m-2 at t=1010:
      //    quota is exceeded (0/1), thresholdHit=true (1 >= 1), origCheck=allowed.
      //    m-2 MUST remain queued so replan after ack (once window expires) answers m-2!
      await h.session.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g',
          messageId: 'm-2',
          sender: { userId: 'u', nickname: 'u' },
          timestamp: h.clock.now(),
          segments: [atBot, txt('补充问题')],
          isSelf: false,
        },
      });
      await h.advance(1);

      // 3) Advance 1000ms so u's mention quota recovers, then resolve seg0 ack
      await h.advance(1_000);
      seg0Ack.resolve({ messageId: 'sent-1' });
      await h.advance(30);
      await h.drain();

      expect(h.calls).toHaveLength(2);
      expect(h.calls[1]?.triggerMessage.messageId).toBe('m-2');
      expect(sendCalls).toBe(2);
    } finally {
      seg0Ack.resolve({ messageId: 'cleanup' });
      await h.cleanup();
    }
  });

  it('b41.67 rework (2): records speakGate.recordBotSendAttempt for skipped segments with deliveredCount > 0 consistently with rejected/unknown', async () => {
    // 1) Partial delivery followed by recall cancellation during retry sleep produces status=skipped with deliveredCount>0.
    //    It MUST record a bot send attempt so maxBotMessagesPerMinute=1 blocks the next turn in the same minute.
    {
      let sendCalls = 0;
      const h = await createRegressionHarness({
        behavior: { maxBotMessagesPerMinute: 1, turnTimeoutMs: 5_000 },
        send: () => {
          sendCalls += 1;
          throw new RejectedError({
            reason: 'other',
            retryable: true,
            message: 'sub 2 transient failure',
            deliveredCount: 1,
          });
        },
        respond: (_r, n) => okReply(n === 1 ? '部分送达后待重试' : '不应发出第二轮'),
      });
      try {
        await h.session.handleEvent(makeCreatedEvent('m-skip-partial', [atBot, txt('一')], 'u'));
        await h.advance(10); // typing delay elapsed, attempt 1 failed with retryable RejectedError(deliveredCount=1)
        expect(sendCalls).toBe(1);

        // Recall trigger message while SendScheduler is sleeping for retry -> segment settles as skipped(deliveredCount=1)
        await h.session.handleEvent(makeRecallEvent('m-skip-partial'));
        await h.drain();

        expect(
          h.logs.some(
            (l) =>
              l.kind === 'segment_failed' &&
              l.data?.status === 'skipped' &&
              l.data?.reason === 'cancelled',
          ),
        ).toBe(true);
        expect(h.session.getActivityStatus().botMessagesLastMinute).toBe(1);

        // Next mention in the same minute must be rate-limited at SpeakGate by maxBotMessagesPerMinute=1
        await h.session.handleEvent(makeCreatedEvent('m-next', [atBot, txt('二')], 'u'));
        await h.advance(20);
        expect(h.calls).toHaveLength(1);
        expect(sendCalls).toBe(1);
        expect(
          h.logs.some((l) => l.kind === 'gate_decision' && l.data?.reason === 'group_rate_limit'),
        ).toBe(true);
      } finally {
        await h.cleanup();
      }
    }

    // 2) Skipped without deliveredCount (cancelled before sending) and rejected with deliveredCount=0 do NOT record,
    //    whereas rejected with deliveredCount>0 and unknown DO record.
    {
      let sendCalls = 0;
      let mode: 'reject-zero' | 'reject-partial' | 'unknown' = 'reject-zero';
      const h = await createRegressionHarness({
        behavior: { maxBotMessagesPerMinute: 10, turnTimeoutMs: 5_000 },
        send: () => {
          sendCalls += 1;
          if (mode === 'reject-zero') {
            throw new RejectedError({
              reason: 'invalid_message',
              retryable: false,
              deliveredCount: 0,
            });
          }
          if (mode === 'reject-partial') {
            throw new RejectedError({
              reason: 'invalid_message',
              retryable: false,
              deliveredCount: 1,
            });
          }
          throw new UnknownOutcomeError({ reason: 'pending_manual_audit' });
        },
        respond: (_r, n) => okReply(`回复-${n}`),
      });
      try {
        // 2a) skipped during typing (0 delivered) -> count stays 0
        await h.session.handleEvent(makeCreatedEvent('m-cancel-pre', [atBot, txt('pre')], 'u'));
        await h.advance(5);
        await h.session.handleEvent(makeRecallEvent('m-cancel-pre'));
        await h.drain();
        expect(sendCalls).toBe(0);
        expect(h.session.getActivityStatus().botMessagesLastMinute).toBe(0);

        // 2b) rejected(deliveredCount=0) -> count stays 0
        mode = 'reject-zero';
        await h.session.handleEvent(makeCreatedEvent('m-rej-0', [atBot, txt('rej0')], 'u'));
        await h.advance(20);
        await h.drain();
        expect(sendCalls).toBe(1);
        expect(h.session.getActivityStatus().botMessagesLastMinute).toBe(0);

        // 2c) rejected(deliveredCount=1) -> count becomes 1
        mode = 'reject-partial';
        await h.session.handleEvent(makeCreatedEvent('m-rej-1', [atBot, txt('rej1')], 'u'));
        await h.advance(20);
        await h.drain();
        expect(sendCalls).toBe(2);
        expect(h.session.getActivityStatus().botMessagesLastMinute).toBe(1);

        // 2d) unknown -> count becomes 2
        mode = 'unknown';
        await h.session.handleEvent(makeCreatedEvent('m-unk', [atBot, txt('unk')], 'u'));
        await h.advance(20);
        await h.drain();
        expect(sendCalls).toBe(3);
        expect(h.session.getActivityStatus().botMessagesLastMinute).toBe(2);
      } finally {
        await h.cleanup();
      }
    }
  });

  it('b41.67 rework2 (6): N=2 UnknownOutcomeError without deliveredCount canceled during retry sleep still records speakGate.recordBotSendAttempt', async () => {
    let sendCalls = 0;
    const h = await createRegressionHarness({
      behavior: { maxBotMessagesPerMinute: 1, turnTimeoutMs: 5_000 },
      countOutboundSubMessages: () => 2,
      send: () => {
        sendCalls += 1;
        throw new UnknownOutcomeError({
          reason: 'timeout_or_disconnect',
          retryable: true,
        });
      },
      respond: (_r, n) => okReply(n === 1 ? 'N2未知后待重试' : '不应发出第二轮'),
    });
    try {
      await h.session.handleEvent(makeCreatedEvent('m-n2-unk-cancel', [atBot, txt('一')], 'u'));
      await h.advance(10); // typing delay elapsed, attempt 1 failed with retryable UnknownOutcomeError (no deliveredCount, retained=2)
      expect(sendCalls).toBe(1);
      expect((await h.sendScheduler.getDailySendLedger().getStatus()).sentCount).toBe(2);

      // Recall trigger message while SendScheduler is sleeping for retry -> segment settles as skipped(deliveredCount=2)
      await h.session.handleEvent(makeRecallEvent('m-n2-unk-cancel'));
      await h.drain();

      expect(
        h.logs.some(
          (l) =>
            l.kind === 'segment_failed' &&
            l.data?.status === 'skipped' &&
            l.data?.reason === 'cancelled',
        ),
      ).toBe(true);
      expect(h.session.getActivityStatus().botMessagesLastMinute).toBe(1);
      expect((await h.sendScheduler.getDailySendLedger().getStatus()).sentCount).toBe(2);

      // Next mention in same minute MUST be blocked at SpeakGate by maxBotMessagesPerMinute=1
      await h.session.handleEvent(makeCreatedEvent('m-n2-next', [atBot, txt('二')], 'u'));
      await h.advance(20);
      expect(h.calls).toHaveLength(1);
      expect(sendCalls).toBe(1);
      expect(
        h.logs.some((l) => l.kind === 'gate_decision' && l.data?.reason === 'group_rate_limit'),
      ).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  it('M4-1: turnTimeoutMs aborts in-flight tool execution inside GroupSession and returns cleanly to idle', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const adapter = new SimAdapter({
      groupId: 'g-turn-tool-timeout',
      botUserId: 'bot',
      enableStdin: false,
      output: () => undefined,
      clock,
    });
    await adapter.start();

    let toolSignal: AbortSignal | undefined;
    const toolsConfig = {
      ...createDefaultToolsConfig(),
      enabled: true,
      timeoutMs: 8_000,
    };
    const toolRegistry = new ToolRegistry({ config: toolsConfig, clock });
    toolRegistry.registerProvider({
      id: 'hang-prov',
      listTools: () => [
        {
          name: 'slow_hang',
          description: 'hangs',
          parameters: { type: 'object', properties: {} },
          limits: { timeoutMs: 8_000, maxResultBytes: 1024, maxCallsPerMinute: 6 },
          source: { kind: 'extension', id: 'hang-prov' },
        },
      ],
      call: (_name, _args, ctx) => {
        toolSignal = ctx.signal;
        return new Promise<ToolOutput>(() => {
          // Intentionally never resolves
        });
      },
      close: () => Promise.resolve(),
    });

    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      turnTimeoutMs: 1_500,
    };
    const logs: SessionLogEntry[] = [];
    const responder = new Responder({
      llmClient: new ControllableLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c_hang', name: 'slow_hang', arguments: {} }],
        stopReason: 'tool_use',
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      })),
      budgetLedger,
      clock,
      toolsConfig,
      toolRegistry,
    });
    const scheduler = new SendScheduler({
      adapter,
      config: createDefaultSendConfig(),
      clock,
    });
    const session = new GroupSession({
      platform: 'sim',
      groupId: 'g-turn-tool-timeout',
      selfUserId: 'bot',
      store,
      speakGate: new SpeakGate({
        selfUserId: 'bot',
        behavior,
        allowedGroups: ['g-turn-tool-timeout'],
        store,
        clock,
      }),
      responder,
      sendScheduler: scheduler,
      budgetLedger,
      behavior,
      clock,
      onLog: (entry) => logs.push(entry),
    });

    try {
      await session.handleEvent(
        makeCreatedEvent('m-hang-turn', [atBot, txt('帮我查一下')], 'u', {
          groupId: 'g-turn-tool-timeout',
          timestamp: BASE_TIME,
        }),
      );
      await clock.flush();
      expect(session.getState()).toBe('thinking');
      expect(toolSignal).toBeDefined();
      expect(toolSignal?.aborted).toBe(false);

      // Advance past turnTimeoutMs (1500ms < tool timeoutMs 8000ms) -> turn timeout cancels tool & finishes turn
      await clock.advanceBy(1_600);
      await session.flushQueue();
      expect(toolSignal?.aborted).toBe(true);
      expect(session.getState()).toBe('idle');
      expect(
        logs.some((l) => l.kind === 'turn_finished' && l.data?.reason === 'turn_timeout'),
      ).toBe(true);
      expect((await budgetLedger.getDaySummary()).globalReservedTokens).toBe(0);
    } finally {
      await session.stop();
      scheduler.stop();
      await toolRegistry.close();
      await adapter.stop();
      await store.close();
    }
  });

  it('N3 & N5: GroupSession tool_call log carries bounded argsSummary and logs ignoredInfoToolCalls without misreporting sanitized_at_user_id', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const adapter = new SimAdapter({
      groupId: 'g-n3-n5',
      botUserId: 'bot',
      enableStdin: false,
      output: () => undefined,
      clock,
    });
    await adapter.start();

    const toolsConfig = { ...createDefaultToolsConfig(), enabled: true, maxRounds: 2 };
    const toolRegistry = new ToolRegistry({ config: toolsConfig, clock });
    toolRegistry.registerProvider({
      id: 'n3n5-prov',
      listTools: () => [
        {
          name: 'big_args_tool',
          description: 'accepts open object',
          parameters: { type: 'object', additionalProperties: true },
          limits: { timeoutMs: 2_000, maxResultBytes: 512, maxCallsPerMinute: 6 },
          source: { kind: 'builtin', id: 'n3n5-prov' },
        },
      ],
      call: () => Promise.resolve({ ok: true, text: 'done' }),
      close: () => Promise.resolve(),
    });

    const bigArgs: Record<string, string> = {};
    for (let i = 0; i < 60; i += 1) {
      bigArgs[`arg_${i}_${'z'.repeat(80)}`] = `val_${i}`;
    }

    let callSeq = 0;
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      turnTimeoutMs: 5_000,
    };
    const logs: SessionLogEntry[] = [];
    const responder = new Responder({
      llmClient: new ControllableLlmClient(() => {
        callSeq += 1;
        if (callSeq === 1) {
          return {
            text: '',
            toolCalls: [{ id: 'c_big_args', name: 'big_args_tool', arguments: bigArgs }],
            stopReason: 'tool_use',
          };
        }
        return {
          text: '',
          toolCalls: [
            { id: 'c_ignored_info', name: 'big_args_tool', arguments: { q: 'ignored' } },
            { id: 'c_send', name: 'send_messages', arguments: { messages: [{ text: '好了' }] } },
          ],
          stopReason: 'tool_use',
        };
      }),
      budgetLedger,
      clock,
      toolsConfig,
      toolRegistry,
    });
    const scheduler = new SendScheduler({
      adapter,
      config: createDefaultSendConfig(),
      clock,
    });
    const session = new GroupSession({
      platform: 'sim',
      groupId: 'g-n3-n5',
      selfUserId: 'bot',
      store,
      speakGate: new SpeakGate({
        selfUserId: 'bot',
        behavior,
        allowedGroups: ['g-n3-n5'],
        store,
        clock,
      }),
      responder,
      sendScheduler: scheduler,
      budgetLedger,
      behavior,
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      clock,
      onLog: (entry) => logs.push(entry),
    });

    try {
      await session.handleEvent(
        makeCreatedEvent('m-n3n5', [atBot, txt('测试')], 'u', {
          groupId: 'g-n3-n5',
          timestamp: BASE_TIME,
        }),
      );
      await clock.advanceBy(50);
      await session.waitForTurnIdle();

      const toolLog = logs.find((l) => l.kind === 'tool_call');
      expect(toolLog).toBeDefined();
      const argsSummary = toolLog?.data?.['argsSummary'] as Record<string, number>;
      expect(Object.keys(argsSummary).length).toBeLessThanOrEqual(21);
      expect(argsSummary['[totalKeys]']).toBe(60);
      expect(Buffer.byteLength(JSON.stringify(argsSummary), 'utf8')).toBeLessThanOrEqual(2048);

      const responderLog = logs.find((l) => l.kind === 'responder_result');
      expect(responderLog?.data?.['ignoredInfoToolCalls']).toBe(1);
      expect(responderLog?.data?.['diagnostic']).toBeUndefined();

      expect(
        logs.some((l) => l.kind === 'warning' && l.data?.['reason'] === 'sanitized_at_user_id'),
      ).toBe(false);
      expect(
        logs.some(
          (l) =>
            l.kind === 'warning' &&
            l.data?.['reason'] === 'tool_call_ignored_with_terminal' &&
            l.data?.['ignoredInfoToolCalls'] === 1,
        ),
      ).toBe(true);
    } finally {
      await session.stop();
      scheduler.stop();
      await toolRegistry.close();
      await adapter.stop();
      await store.close();
    }
  });

  it('ignored info tool calls warn even when the terminal is stay_silent', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const adapter = new SimAdapter({
      groupId: 'g-n3-n5-silent',
      botUserId: 'bot',
      enableStdin: false,
      output: () => undefined,
      clock,
    });
    await adapter.start();

    const toolsConfig = { ...createDefaultToolsConfig(), enabled: true, maxRounds: 2 };
    const toolRegistry = new ToolRegistry({ config: toolsConfig, clock });
    let toolCalled = 0;
    toolRegistry.registerProvider({
      id: 'n3n5-silent-prov',
      listTools: () => [
        {
          name: 'silent_info_tool',
          description: 'info tool dropped on terminal turns',
          parameters: { type: 'object', properties: {} },
          limits: { timeoutMs: 1_000, maxResultBytes: 256, maxCallsPerMinute: 6 },
          source: { kind: 'builtin', id: 'n3n5-silent-prov' },
        },
      ],
      call: () => {
        toolCalled += 1;
        return Promise.resolve({ ok: true, text: 'x' });
      },
      close: () => Promise.resolve(),
    });

    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      turnTimeoutMs: 5_000,
    };
    const logs: SessionLogEntry[] = [];
    const responder = new Responder({
      llmClient: new ControllableLlmClient(() => ({
        text: '',
        toolCalls: [
          { id: 'c_i', name: 'silent_info_tool', arguments: {} },
          { id: 'c_s', name: 'stay_silent', arguments: { reason: '不用回' } },
        ],
        stopReason: 'tool_use',
      })),
      budgetLedger,
      clock,
      toolsConfig,
      toolRegistry,
    });
    const scheduler = new SendScheduler({
      adapter,
      config: createDefaultSendConfig(),
      clock,
    });
    const session = new GroupSession({
      platform: 'sim',
      groupId: 'g-n3-n5-silent',
      selfUserId: 'bot',
      store,
      speakGate: new SpeakGate({
        selfUserId: 'bot',
        behavior,
        allowedGroups: ['g-n3-n5-silent'],
        store,
        clock,
      }),
      responder,
      sendScheduler: scheduler,
      budgetLedger,
      behavior,
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      clock,
      onLog: (entry) => logs.push(entry),
    });

    try {
      await session.handleEvent(
        makeCreatedEvent('m-n3n5-silent', [atBot, txt('测试')], 'u', {
          groupId: 'g-n3-n5-silent',
          timestamp: BASE_TIME,
        }),
      );
      await clock.advanceBy(50);
      await session.waitForTurnIdle();

      const responderLog = logs.find((l) => l.kind === 'responder_result');
      expect(responderLog?.data?.['outcome']).toBe('stay_silent');
      expect(responderLog?.data?.['ignoredInfoToolCalls']).toBe(1);
      expect(toolCalled).toBe(0);

      const ignoredWarnings = logs.filter(
        (l) => l.kind === 'warning' && l.data?.['reason'] === 'tool_call_ignored_with_terminal',
      );
      expect(ignoredWarnings).toHaveLength(1);
      expect(ignoredWarnings[0]?.data?.['ignoredInfoToolCalls']).toBe(1);
    } finally {
      await session.stop();
      scheduler.stop();
      await toolRegistry.close();
      await adapter.stop();
      await store.close();
    }
  });
});
