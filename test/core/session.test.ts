import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import { SimAdapter } from '../../src/adapters/sim/sim-adapter.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  createDefaultToolsConfig,
  type BehaviorConfig,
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
import {
  extractPlainText,
  type ChatMessage,
  type OutgoingMessage,
  type Segment,
} from '../../src/core/events.js';
import { SpeakGate } from '../../src/core/gate.js';
import {
  STALE_SELF_AUTHOR_LABEL,
  STALE_SELF_MESSAGE_PLACEHOLDER,
  STALE_SELF_REPLY_TARGET_LABEL,
} from '../../src/core/context.js';
import { parsePersonaMarkdown, type Persona } from '../../src/core/persona.js';
import { computePersonaVersion } from '../../src/core/persona-state.js';
import { SemanticJudge } from '../../src/core/semantic-judge.js';
import {
  Responder,
  markResolvedReplyTarget,
  type RespondTurnInput,
  type ResponderTurnResult,
  type ValidatedReplyItem,
} from '../../src/core/responder.js';
import { SendScheduler } from '../../src/core/send.js';
import {
  GroupSession,
  GroupSessionManager,
  PRE_GATE_EXIT_REASONS,
  type SessionLogEntry,
} from '../../src/core/session.js';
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
  retryProactivePlainText?: boolean;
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
    retryProactivePlainText: options.retryProactivePlainText ?? false,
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
    retryProactivePlainText: behavior.retryProactivePlainText,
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

  it('M8-2 forwards captured turn.personaVersion to PreSendJudge and isolates stale/legacy self messages in actual judge requests', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const personaA: Persona = parsePersonaMarkdown(
      ['# 小橘', '', '## 性格', '第一版傲娇猫娘。', '', '## 说话风格', '句尾带喵。'].join('\n'),
      'ps-a.md',
    );
    const personaB: Persona = parsePersonaMarkdown(
      ['# 小橘', '', '## 性格', '第二版冷静技术群友。', '', '## 说话风格', '简洁直白。'].join('\n'),
      'ps-b.md',
    );
    const versionA = computePersonaVersion(personaA);
    const versionB = computePersonaVersion(personaB);

    let activePersona: Persona = personaB;
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['小橘'],
      cooldownMs: 0,
      maxBotMessagesPerMinute: 20,
      semanticJudgment: {
        ...defaults.semanticJudgment,
        enabled: true,
        timeoutMs: 5_000,
        maxCallsPerMinute: 4,
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: true,
        directMentionWaitMs: 0,
        questionWaitMs: 0,
        preSendReevalEnabled: true,
        preSendUseSemanticJudge: true,
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 500,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 500,
    };
    const gateRequests: LlmChatRequest[] = [];
    const sends: OutgoingMessage[] = [];
    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot-m82-ps',
      onEvent: () => () => undefined,
      sendGroupMessage: (_gid: string, message: OutgoingMessage) => {
        sends.push(message);
        return Promise.resolve({ messageId: `ps-sent-${sends.length}`, timestamp: clock.now() });
      },
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const gateClient: LlmClient = {
      provider: 'fake-presend-session',
      kind: 'openai',
      model: 'gate-mini',
      chat: (req) => {
        gateRequests.push(req);
        return Promise.resolve({
          text: JSON.stringify({
            status: 'still_valid',
            evidenceStrength: 'strong',
            newInfoRelation: 'unrelated',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        });
      },
    };
    const semanticJudge = new SemanticJudge({
      config: behavior.semanticJudgment,
      llmClient: gateClient,
      budgetLedger,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'bot-m82-ps',
      behavior,
      allowedGroups: ['g-m82-ps'],
      clock,
      store,
      random: () => 0.01,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const manager = new GroupSessionManager({
      adapter,
      botNickname: () => activePersona.name,
      persona: () => activePersona,
      store,
      speakGate,
      semanticJudge,
      budgetLedger,
      responder: {
        respond: () =>
          Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: '新版计划回复：跑 lsof -i :8443 即可' }],
            llmCalled: true,
          }),
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      allowedGroups: ['g-m82-ps'],
      clock,
      random: () => 0.99,
    });
    try {
      await store.insertMessage({
        platform: 'sim',
        groupId: 'g-m82-ps',
        messageId: 'seed-human-port',
        sender: { userId: 'u-alice', nickname: '甲' },
        timestamp: BASE_TIME - 35_000,
        segments: [{ type: 'text', text: '端口 8443 启动时提示被占用，怎么排查？' }],
        isSelf: false,
      });
      await store.insertMessage({
        platform: 'sim',
        groupId: 'g-m82-ps',
        messageId: 'seed-legacy-self',
        sender: { userId: 'bot-m82-ps', nickname: '小橘' },
        timestamp: BASE_TIME - 30_000,
        segments: [{ type: 'text', text: '遗留旧自发言_SESSION_LEGACY_LEAK' }],
        isSelf: true,
      });
      await store.insertMessage({
        platform: 'sim',
        groupId: 'g-m82-ps',
        messageId: 'seed-v1-self',
        sender: { userId: 'bot-m82-ps', nickname: '小橘' },
        timestamp: BASE_TIME - 20_000,
        replyToMessageId: 'seed-human-port',
        segments: [{ type: 'text', text: '旧版猫娘自发言喵_SESSION_V1_LEAK' }],
        isSelf: true,
        personaVersion: versionA,
      });
      await store.insertMessage({
        platform: 'sim',
        groupId: 'g-m82-ps',
        messageId: 'seed-v2-self',
        sender: { userId: 'bot-m82-ps', nickname: '小橘' },
        timestamp: BASE_TIME - 10_000,
        segments: [
          { type: 'text', text: '当前版已确认回复_SESSION_V2_KEEP，端口 8443 可先核对进程' },
        ],
        isSelf: true,
        personaVersion: versionB,
      });

      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m82-ps',
          messageId: 'ps-sess-trig',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          replyToMessageId: 'seed-v1-self',
          segments: [{ type: 'text', text: '端口 8443 怎么查占用？' }],
        }),
      });
      await clock.flush();

      activePersona = personaA;
      await clock.advanceBy(100);
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m82-ps',
          messageId: 'ps-sess-new',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '刚泡了杯咖啡继续看' }],
        }),
      });
      await clock.advanceBy(1_000);
      await manager.waitForAllIdle();

      expect(gateRequests).toHaveLength(1);
      const userContent = gateRequests[0]!.messages[0]!.content;
      const prompt = typeof userContent === 'string' ? userContent : '';
      expect(prompt).not.toContain('SESSION_LEGACY_LEAK');
      expect(prompt).not.toContain('SESSION_V1_LEAK');
      expect(prompt).toContain(
        `${STALE_SELF_REPLY_TARGET_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(prompt).toContain('self(你/机器人): 当前版已确认回复_SESSION_V2_KEEP');
      expect(prompt).toContain('新版计划回复：跑 lsof -i :8443 即可');
      expect(prompt).toContain('端口 8443 怎么查占用？');
    } finally {
      await manager.stop();
      scheduler.stop();
      await store.close();
    }
  });
});

describe('b41.103 GroupSession post-response intent stratification, older quote lookup, and fail-closed @ verification', () => {
  it('applies postResponseIntentRetention (1 / 0.7 / 0.3) only to post-response turns with intent, exempting casual chat, unanswered questions, direct mentions, and missing intent', async () => {
    const setupTurn = async (options: {
      trigger: ChatMessage;
      priorMessages?: ChatMessage[];
      randomValue: number;
      intent?: 'correction' | 'supplement' | 'agreement';
      hasUnansweredQuestion?: boolean;
      overrideIntentRetention?: Partial<Record<'correction' | 'supplement' | 'agreement', number>>;
    }) => {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const debounceMs = options.hasUnansweredQuestion === true ? 50 : 0;
      const behavior = {
        ...createDefaultBehaviorConfig(),
        aliases: ['小鸢'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        tiers: {
          ...createDefaultBehaviorConfig().tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 1,
            debounceMs,
            maxCoalesceMs: debounceMs * 2,
          },
        },
        ...(options.overrideIntentRetention !== undefined
          ? {
              postResponseIntentRetention: {
                ...createDefaultBehaviorConfig().postResponseIntentRetention,
                ...options.overrideIntentRetention,
              },
            }
          : {}),
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      };
      const logs: SessionLogEntry[] = [];
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot',
        behavior,
        allowedGroups: ['g-intent'],
        clock,
        store: storage,
        random: () => 0, // always pass gate initial probability=1
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-intent',
        selfUserId: 'bot',
        store: storage,
        speakGate,
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '回复内容' }],
              ...(options.intent !== undefined ? { intent: options.intent } : {}),
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => options.randomValue,
        onLog: (e) => logs.push(e),
      });

      try {
        for (const pre of options.priorMessages ?? []) {
          await storage.insertMessage(pre);
        }
        await session.handleEvent({ type: 'message.created', message: options.trigger });
        await clock.advanceBy(100);
        await session.waitForTurnIdle();
        return { respondCalls, sends, logs };
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    };

    const qMsg = makeMessage({
      messageId: 'm-pre-q',
      groupId: 'g-intent',
      sender: { userId: 'u-alice', nickname: 'Alice' },
      timestamp: BASE_TIME - 5_000,
      segments: [{ type: 'text', text: '周末聚会几号呀？' }],
    });
    const ansMsg = makeMessage({
      messageId: 'm-post-ans',
      groupId: 'g-intent',
      sender: { userId: 'u-bob', nickname: 'Bob' },
      timestamp: BASE_TIME - 1_000,
      segments: [{ type: 'text', text: '周六晚上七点' }],
    });

    // Post-response agreement: prob=0.3 -> dropped at random=0.5 with single LLM call, kept at random=0.1
    const agreeDropped = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.5,
      intent: 'agreement',
    });
    expect(agreeDropped.respondCalls).toBe(1);
    expect(agreeDropped.sends).toHaveLength(0);
    expect(
      agreeDropped.logs.some(
        (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'intent_retention_dropped',
      ),
    ).toBe(true);

    const agreeKept = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.1,
      intent: 'agreement',
    });
    expect(agreeKept.respondCalls).toBe(1);
    expect(agreeKept.sends).toHaveLength(1);

    // Post-response supplement: prob=0.7 -> dropped at 0.8, kept at 0.5
    const suppDropped = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.8,
      intent: 'supplement',
    });
    expect(suppDropped.sends).toHaveLength(0);

    const suppKept = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.5,
      intent: 'supplement',
    });
    expect(suppKept.sends).toHaveLength(1);

    // Post-response correction: prob=1 -> always kept even at random=0.99
    const corrKept = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.99,
      intent: 'correction',
    });
    expect(corrKept.sends).toHaveLength(1);

    // Missing or unknown intent on post-response turn defaults to lowest 'agreement' tier (0.3 -> dropped at 0.5, kept at 0.1) without extra LLM calls
    const missingPostDropped = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.5,
    });
    expect(missingPostDropped.respondCalls).toBe(1);
    expect(missingPostDropped.sends).toHaveLength(0);
    expect(
      missingPostDropped.logs.some(
        (l) =>
          l.kind === 'gate_decision' &&
          l.data?.['reason'] === 'intent_retention_dropped' &&
          l.data?.['intent'] === 'missing' &&
          l.data?.['effectiveIntent'] === 'agreement',
      ),
    ).toBe(true);

    const missingPostKept = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.1,
    });
    expect(missingPostKept.respondCalls).toBe(1);
    expect(missingPostKept.sends).toHaveLength(1);

    const customAgreeFallbackDropped = await setupTurn({
      priorMessages: [qMsg],
      trigger: ansMsg,
      randomValue: 0.3,
      overrideIntentRetention: { agreement: 0.25 },
    });
    expect(customAgreeFallbackDropped.respondCalls).toBe(1);
    expect(customAgreeFallbackDropped.sends).toHaveLength(0);

    // Exemptions (random=0.99 still sends even when intent is missing or agreement):
    // 1) Direct mention
    const directMentionKept = await setupTurn({
      priorMessages: [qMsg],
      trigger: makeMessage({
        messageId: 'm-direct-agree',
        groupId: 'g-intent',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        timestamp: BASE_TIME,
        segments: [
          { type: 'at', userId: 'bot' },
          { type: 'text', text: '你也同意吧' },
        ],
      }),
      randomValue: 0.99,
    });
    expect(directMentionKept.sends).toHaveLength(1);

    // 2) Ordinary first casual message (not post-response)
    const ordinaryCasualKept = await setupTurn({
      priorMessages: [],
      trigger: makeMessage({
        messageId: 'm-casual-first',
        groupId: 'g-intent',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        timestamp: BASE_TIME,
        segments: [{ type: 'text', text: '今天天气真不错' }],
      }),
      randomValue: 0.99,
    });
    expect(ordinaryCasualKept.sends).toHaveLength(1);

    // 3) Unanswered human question in debounce window is exempt even when model omits intent or labels agreement
    const unansweredQuestionKept = await setupTurn({
      priorMessages: [],
      trigger: makeMessage({
        messageId: 'm-unanswered-ex',
        groupId: 'g-intent',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        timestamp: BASE_TIME,
        segments: [{ type: 'text', text: '这个脚本怎么跑呀？' }],
      }),
      hasUnansweredQuestion: true,
      randomValue: 0.99,
    });
    expect(unansweredQuestionKept.sends).toHaveLength(1);

    // 4) Weak alias call in post-response context is exempt from secondary suppression even when intent is missing
    const weakAliasPostKept = await setupTurn({
      priorMessages: [qMsg],
      trigger: makeMessage({
        messageId: 'm-weak-post',
        groupId: 'g-intent',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        timestamp: BASE_TIME,
        segments: [{ type: 'text', text: '小鸢，我也选周六吧' }],
      }),
      randomValue: 0.99,
    });
    expect(weakAliasPostKept.sends).toHaveLength(1);
  });

  it('b41.103: shares non-answer filtering between gate and session (emoji/laughter/@third/quote-third keep unanswered status while quoting asker resolves it) and rejects unverified interaction commands', async () => {
    const clock = new ManualClock(BASE_TIME);
    const storage = await SqliteStore.open({ path: ':memory:' });
    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      tiers: {
        ...createDefaultBehaviorConfig().tiers,
        normal: {
          allowNonMention: true,
          baseProbability: 0.14,
          debounceMs: 50,
          maxCoalesceMs: 200,
        },
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      atProbabilityWhenMentioned: 0,
      replyProbabilityWhenMentioned: 0,
    };
    const reqs: RespondTurnInput[] = [];
    const logs: SessionLogEntry[] = [];
    const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];

    let responderMode: 'normal_missing_intent' | 'bad_interaction' = 'normal_missing_intent';
    const adapter = {
      platform: 'qqbot' as const,
      selfUserId: 'bot-qq',
      onEvent: () => () => undefined,
      sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
        sends.push({ groupId, message });
        return Promise.resolve({ messageId: `sent-${sends.length}` });
      },
      getMemberInfo: (groupId: string, userId: string) =>
        Promise.resolve(
          groupId === 'g-shared' && userId === 'u-alice'
            ? { groupId, userId, nickname: 'Alice' }
            : null,
        ),
    };
    const speakGate = new SpeakGate({
      selfUserId: 'bot-qq',
      behavior,
      allowedGroups: ['g-shared'],
      clock,
      store: storage,
      random: () => 0.3, // passes boosted 0.44, skips 0.14
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const session = new GroupSession({
      platform: 'qqbot',
      groupId: 'g-shared',
      selfUserId: 'bot-qq',
      store: storage,
      speakGate,
      getMemberInfo: adapter.getMemberInfo,
      responder: {
        respond: (req): Promise<ResponderTurnResult> => {
          reqs.push(req);
          if (responderMode === 'bad_interaction') {
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '签到', atUserId: 'u-unverified-bot', interaction: true }],
              llmCalled: true,
            });
          }
          return Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: '我来回答' }],
            llmCalled: true,
          });
        },
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      clock,
      random: () => 0.99, // would drop any post-response turn, keeps unanswered question turns
      onLog: (e) => logs.push(e),
    });

    try {
      // 1) Question + pure emoji + pure laughter + @thirdParty + quoting third party
      //    Must STILL qualify as unanswered question (prob=0.44 > 0.30) and exempt from post-response suppression (random=0.99 sends!)
      await storage.insertMessage(
        makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-third-base',
          sender: { userId: 'u-third', nickname: 'Charlie' },
          timestamp: BASE_TIME - 10_000,
          segments: [{ type: 'text', text: '我出门了' }],
        }),
      );
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-q-open',
          sender: { userId: 'u-alice', nickname: 'Alice' },
          timestamp: BASE_TIME,
          segments: [{ type: 'text', text: '下午几点开会？' }],
        }),
      });
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-emoji-noise',
          sender: { userId: 'u-bob', nickname: 'Bob' },
          timestamp: BASE_TIME + 10,
          segments: [{ type: 'text', text: '😂😂' }],
        }),
      });
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-laugh-noise',
          sender: { userId: 'u-bob', nickname: 'Bob' },
          timestamp: BASE_TIME + 20,
          segments: [{ type: 'text', text: '哈哈哈 2333' }],
        }),
      });
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-at-third',
          sender: { userId: 'u-bob', nickname: 'Bob' },
          timestamp: BASE_TIME + 30,
          segments: [
            { type: 'at', userId: 'u-third', name: 'Charlie' },
            { type: 'text', text: '路上慢点' },
          ],
        }),
      });
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-quote-third',
          sender: { userId: 'u-bob', nickname: 'Bob' },
          replyToMessageId: 'm-third-base',
          timestamp: BASE_TIME + 40,
          segments: [
            { type: 'reply', messageId: 'm-third-base' },
            { type: 'text', text: '顺便带杯水' },
          ],
        }),
      });

      await clock.advanceBy(200);
      await session.waitForTurnIdle();
      expect(reqs).toHaveLength(1);
      expect(reqs[0]?.isPostResponse).toBeUndefined();
      expect(sends).toHaveLength(1);

      // 2) Quoting the original questioner with a substantive answer in the same window DOES cancel boost (0.14 < 0.30 -> probability_miss)
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-q-open-2',
          sender: { userId: 'u-alice', nickname: 'Alice' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '明天还要交周报吗？' }],
        }),
      });
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-quote-ans-2',
          sender: { userId: 'u-bob', nickname: 'Bob' },
          replyToMessageId: 'm-q-open-2',
          timestamp: clock.now() + 10,
          segments: [
            { type: 'reply', messageId: 'm-q-open-2' },
            { type: 'text', text: '要交，下午五点前发就行' },
          ],
        }),
      });
      await clock.advanceBy(200);
      await session.waitForTurnIdle();
      expect(
        logs.some(
          (l) =>
            l.kind === 'gate_decision' &&
            l.data?.['reason'] === 'probability_miss' &&
            l.data?.['triggerMessageId'] === 'm-quote-ans-2',
        ),
      ).toBe(true);

      // 3) Unverified interaction=true command is rejected by humanize/session policy and sends NOTHING
      responderMode = 'bad_interaction';
      const sendsBeforeBadInteraction = sends.length;
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-shared',
          messageId: 'm-bad-int-mention',
          sender: { userId: 'u-alice', nickname: 'Alice' },
          timestamp: BASE_TIME + 50_000,
          segments: [
            { type: 'at', userId: 'bot-qq', name: 'Bot' },
            { type: 'text', text: '去签个到' },
          ],
        }),
      });
      await clock.advanceBy(50);
      await session.waitForTurnIdle();
      expect(sends).toHaveLength(sendsBeforeBadInteraction);
      expect(
        logs.some(
          (l) =>
            l.kind === 'plan_invalidated' &&
            l.data?.['reason'] === 'post_segmentation_policy_rejected',
        ),
      ).toBe(true);
    } finally {
      await session.stop();
      scheduler.stop();
      await storage.close();
    }
  });

  it('loads older quoted message from Store beyond recent context window and enforces getMemberInfo fail-closed @ verification', async () => {
    const runQuotedTest = async (options: { withGetMemberInfo: boolean }) => {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const behavior = {
        ...createDefaultBehaviorConfig(),
        mentionDebounceMs: 0,
        cooldownMs: 0,
        contextMessages: 2,
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 0,
        replyProbabilityWhenMentioned: 0,
      };
      const reqs: RespondTurnInput[] = [];
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];

      const adapter = {
        platform: 'qqbot' as const,
        selfUserId: 'bot-qq',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `qq-sent-${sends.length}` });
        },
        ...(options.withGetMemberInfo
          ? {
              getMemberInfo: (groupId: string, userId: string) =>
                Promise.resolve(
                  groupId === 'g-qq' &&
                    (userId === 'u-bob' || userId === 'u-game-bot' || userId === 'u-alice')
                    ? {
                        groupId,
                        userId,
                        nickname:
                          userId === 'u-game-bot'
                            ? '游戏助手'
                            : userId === 'u-bob'
                              ? 'Bob'
                              : 'Alice',
                      }
                    : null,
                ),
            }
          : {}),
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-qq',
        behavior,
        allowedGroups: ['g-qq'],
        clock,
        store: storage,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'qqbot',
        groupId: 'g-qq',
        selfUserId: 'bot-qq',
        store: storage,
        speakGate,
        ...(options.withGetMemberInfo ? { getMemberInfo: adapter.getMemberInfo } : {}),
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            reqs.push(req);
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '帮你叫了', atUserId: 'u-bob' }],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
      });

      try {
        // Older quoted message mentioning human u-bob followed by >2 filler messages
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            platform: 'qqbot',
            groupId: 'g-qq',
            messageId: 'm-old-cmd',
            sender: { userId: 'u-alice', nickname: 'Alice' },
            timestamp: BASE_TIME - 40_000,
            segments: [
              {
                type: 'at',
                userId: 'u-bob',
                name: 'Bob',
              },
              { type: 'text', text: ' 看看这个' },
            ],
          }),
        });
        for (let i = 1; i <= 3; i += 1) {
          await session.handleEvent({
            type: 'message.created',
            message: makeMessage({
              platform: 'qqbot',
              groupId: 'g-qq',
              messageId: `m-filler-${i}`,
              sender: { userId: 'u-alice', nickname: 'Alice' },
              timestamp: BASE_TIME - 30_000 + i * 1_000,
              segments: [{ type: 'text', text: `闲聊 ${i}` }],
            }),
          });
        }
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            platform: 'qqbot',
            groupId: 'g-qq',
            messageId: 'm-invite-old',
            sender: { userId: 'u-alice', nickname: 'Alice' },
            replyToMessageId: 'm-old-cmd',
            timestamp: BASE_TIME,
            segments: [
              { type: 'reply', messageId: 'm-old-cmd' },
              { type: 'at', userId: 'bot-qq', name: 'Bot' },
              { type: 'text', text: ' 你也叫下Bob' },
            ],
          }),
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();
        return { reqs, sends };
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    };

    const verified = await runQuotedTest({ withGetMemberInfo: true });
    expect(verified.reqs).toHaveLength(1);
    expect(verified.reqs[0]?.messages.map((m) => m.messageId)).toContain('m-old-cmd');
    expect(verified.reqs[0]?.allowedAtUserIds).toEqual(new Set(['u-alice', 'u-bob']));
    expect(verified.sends[0]?.message.segments).toEqual([
      { type: 'at', userId: 'u-bob' },
      { type: 'text', text: '帮你叫了' },
    ]);

    // When getMemberInfo is undefined, fail closed: structural @ must be stripped instead of forging unverified @
    const failClosed = await runQuotedTest({ withGetMemberInfo: false });
    expect(failClosed.sends).toHaveLength(1);
    expect(failClosed.sends[0]?.message.segments).toEqual([{ type: 'text', text: '帮你叫了' }]);
  });

  it('b41.104: rejects non-trigger known bot atUserId when interaction is omitted or false before any strip fallback, while preserving trigger bot replies, valid interaction=true, and sim', async () => {
    const runScenario = async (params: {
      platform: 'qqbot' | 'sim';
      withGetMemberInfo: boolean;
      botSource: 'isBot' | 'mention_bot' | 'knownBotIds';
      triggerByBot?: boolean;
      replyItem: { text: string; atUserId: string; interaction?: boolean };
    }) => {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const behavior = {
        ...createDefaultBehaviorConfig(),
        mentionDebounceMs: 0,
        cooldownMs: 0,
        allowReplyToBots: true,
        ...(params.botSource === 'knownBotIds' ? { knownBotIds: ['u-game-bot'] } : {}),
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 0,
        replyProbabilityWhenMentioned: 0,
      };
      const logs: SessionLogEntry[] = [];
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const adapter = {
        platform: params.platform,
        selfUserId: 'bot-qq',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `sent-${sends.length}` });
        },
        ...(params.withGetMemberInfo
          ? {
              getMemberInfo: (groupId: string, userId: string) =>
                Promise.resolve(
                  groupId === 'g-104' && (userId === 'u-game-bot' || userId === 'u-alice')
                    ? { groupId, userId, nickname: userId === 'u-game-bot' ? '游戏助手' : 'Alice' }
                    : null,
                ),
            }
          : {}),
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-qq',
        behavior,
        allowedGroups: ['g-104'],
        clock,
        store: storage,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: params.platform,
        groupId: 'g-104',
        selfUserId: 'bot-qq',
        store: storage,
        speakGate,
        ...(params.withGetMemberInfo ? { getMemberInfo: adapter.getMemberInfo } : {}),
        responder: {
          respond: () =>
            Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [params.replyItem],
              llmCalled: true,
            }),
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        onLog: (e) => logs.push(e),
      });

      try {
        if (params.botSource === 'isBot') {
          await session.handleEvent({
            type: 'message.created',
            message: makeMessage({
              platform: params.platform,
              groupId: 'g-104',
              messageId: 'm-bot-1',
              sender: { userId: 'u-game-bot', nickname: '游戏助手', isBot: true },
              timestamp: BASE_TIME - 5_000,
              segments: [{ type: 'text', text: '签到完成' }],
            }),
          });
        } else if (params.botSource === 'mention_bot') {
          await session.handleEvent({
            type: 'message.created',
            message: makeMessage({
              platform: params.platform,
              groupId: 'g-104',
              messageId: 'm-mention-bot',
              sender: { userId: 'u-alice', nickname: 'Alice' },
              timestamp: BASE_TIME - 5_000,
              segments: [
                {
                  type: 'at',
                  userId: 'u-game-bot',
                  name: '游戏助手',
                  raw: { mention: { bot: true } },
                },
                { type: 'text', text: ' 签到' },
              ],
            }),
          });
        } else {
          await session.handleEvent({
            type: 'message.created',
            message: makeMessage({
              platform: params.platform,
              groupId: 'g-104',
              messageId: 'm-known-bot',
              sender: { userId: 'u-game-bot', nickname: '游戏助手' },
              timestamp: BASE_TIME - 5_000,
              segments: [{ type: 'text', text: '签到完成' }],
            }),
          });
        }

        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            platform: params.platform,
            groupId: 'g-104',
            messageId: 'm-trig',
            sender: params.triggerByBot
              ? { userId: 'u-game-bot', nickname: '游戏助手', isBot: true }
              : { userId: 'u-alice', nickname: 'Alice' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-qq', name: 'Bot' },
              { type: 'text', text: ' 来一下' },
            ],
          }),
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();
        return { sends, logs };
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    };

    // Omitted or false interaction on qqbot non-trigger known bot MUST reject (NEVER strip @ to bare text!)
    for (const botSource of ['isBot', 'mention_bot', 'knownBotIds'] as const) {
      for (const withGetMemberInfo of [true, false]) {
        for (const replyItem of [
          { text: '签到', atUserId: 'u-game-bot' },
          { text: '签到', atUserId: 'u-game-bot', interaction: false },
          { text: '早上好呀', atUserId: 'u-game-bot' },
        ]) {
          const rejected = await runScenario({
            platform: 'qqbot',
            withGetMemberInfo,
            botSource,
            replyItem,
          });
          expect(rejected.sends).toHaveLength(0);
          expect(
            rejected.logs.some(
              (l) =>
                l.kind === 'plan_invalidated' &&
                l.data?.['reason'] === 'post_segmentation_policy_rejected',
            ),
          ).toBe(true);
        }
      }
    }

    // Controls:
    // 1) Valid interaction: true with verified member succeeds
    const validInteraction = await runScenario({
      platform: 'qqbot',
      withGetMemberInfo: true,
      botSource: 'isBot',
      replyItem: { text: '签到', atUserId: 'u-game-bot', interaction: true },
    });
    expect(validInteraction.sends).toHaveLength(1);
    expect(validInteraction.sends[0]?.message.interaction).toBe(true);

    // 2) Trigger sender is the bot itself -> ordinary reply succeeds
    const triggerBotReply = await runScenario({
      platform: 'qqbot',
      withGetMemberInfo: true,
      botSource: 'isBot',
      triggerByBot: true,
      replyItem: { text: '收到啦', atUserId: 'u-game-bot' },
    });
    expect(triggerBotReply.sends).toHaveLength(1);

    // 3) sim platform remains unaffected
    const simOk = await runScenario({
      platform: 'sim',
      withGetMemberInfo: true,
      botSource: 'isBot',
      replyItem: { text: '签到', atUserId: 'u-game-bot' },
    });
    expect(simOk.sends).toHaveLength(1);
  });

  it('b41.105: GroupSession applies proactive plain-text retry end-to-end with outbound validation and skips standalone [SILENT]', async () => {
    let callNum = 0;
    const h = await createHarness({
      retryProactivePlainText: true,
      cooldownMs: 0,
      llmHandler: (_req, idx) => {
        callNum = idx;
        if (idx === 1) {
          return { text: '确实挺有意思的', toolCalls: [], stopReason: 'stop' };
        }
        if (idx === 2) {
          return makeToolReplyResponse(['确实挺有意思的']);
        }
        return { text: '[SILENT]', toolCalls: [], stopReason: 'stop' };
      },
    });

    try {
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-sess-pro-1',
          sender: { userId: 'u-alice', nickname: 'Alice' },
          segments: [{ type: 'text', text: '今天天气真不错' }],
          timestamp: BASE_TIME,
        }),
      });
      await h.clock.advanceBy(1_000);
      await h.clock.advanceBy(1_000);
      await h.session.waitForTurnIdle();

      expect(callNum).toBe(2);
      expect(h.sentMessages).toHaveLength(1);
      expect(h.sentMessages[0]?.message.segments).toEqual([
        { type: 'text', text: '确实挺有意思的' },
      ]);
      const responderLogs = h.logs.filter((l) => l.kind === 'responder_result');
      expect(responderLogs).toHaveLength(1);
      expect(responderLogs[0]?.data?.['firstExplicitSilenceMarker']).toBeUndefined();
      expect(responderLogs[0]?.data).toMatchObject({
        outcome: 'send_messages',
        firstOutcome: 'plain_text_ignored',
        finalOutcome: 'send_messages',
        retried: true,
        isDirectMention: false,
        protocolMode: 'tools',
      });

      // Turn 2: standalone [SILENT] -> no retry, no extra speech
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'm-sess-pro-2',
          sender: { userId: 'u-bob', nickname: 'Bob' },
          segments: [{ type: 'text', text: '大家晚安' }],
          timestamp: h.clock.now(),
        }),
      });
      await h.clock.advanceBy(1_000);
      await h.session.waitForTurnIdle();

      expect(callNum).toBe(3);
      expect(h.sentMessages).toHaveLength(1);
      const secondLog = h.logs.filter((l) => l.kind === 'responder_result')[1];
      expect(secondLog?.data).toMatchObject({
        outcome: 'plain_text_ignored',
        firstOutcome: 'plain_text_ignored',
        finalOutcome: 'plain_text_ignored',
        firstExplicitSilenceMarker: true,
        retried: false,
      });
    } finally {
      await h.cleanup();
    }
  });

  it('b41.106.1 (old path baseline): GroupSession drops 20s delayed continuation after bot question due to cooldown/sampling and post-response intent retention', async () => {
    const runOldSession = async (params: {
      gateRandomValues: readonly number[];
      sessionRandom: number;
      aliceAnswer: ChatMessage;
      extraPriorAfterBot?: ChatMessage[];
    }) => {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 30_000,
        cooldownProbabilityFactor: 0.2,
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 2_000,
            maxCoalesceMs: 6_000,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const logs: SessionLogEntry[] = [];
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      let respondCalls = 0;
      let gateRollIdx = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-old-sess'],
        clock,
        store: storage,
        random: () => {
          const v = params.gateRandomValues[gateRollIdx] ?? 0.5;
          gateRollIdx += 1;
          return v;
        },
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-old-sess',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice', 'u-bob', 'u-charlie'],
        groupMemberIds: ['u-alice', 'u-bob', 'u-charlie'],
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const firstItem = markResolvedReplyTarget(
                {
                  text: '用的什么系统？',
                  atUserId: 'u-alice',
                  replyToMessageId: 'old-sess-a0',
                },
                'old-sess-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [firstItem],
                llmCalled: true,
              });
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '那你试试检查下权限' }],
              intent: 'agreement',
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => params.sessionRandom,
        onLog: (entry) => logs.push(entry),
      });

      try {
        // Turn 1: Alice @mio -> mio confirms sending targeted question "用的什么系统？" at BASE_TIME
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-old-sess',
            messageId: 'old-sess-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();
        expect(sends).toHaveLength(1);

        for (const extra of params.extraPriorAfterBot ?? []) {
          await storage.insertMessage(extra);
        }

        // Bob interrupts talking about dinner at +5s
        await clock.advanceBy(5_000);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-old-sess',
            messageId: 'old-sess-yi',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '晚上去吃火锅吧' }],
          }),
        });
        await clock.advanceBy(2_000);
        await session.waitForTurnIdle();

        // 20s after mio's question, Alice answers (without @, quoting her anchor old-sess-a0 or using alias)
        await clock.advanceBy(13_000);
        await session.handleEvent({
          type: 'message.created',
          message: {
            ...params.aliceAnswer,
            timestamp: clock.now(),
          },
        });
        await clock.advanceBy(2_000);
        await session.waitForTurnIdle();

        return { respondCalls, sends, logs };
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    };

    // 1) Under normal random=0.5, Alice answering "mio，Mac，重启也没用" is skipped at gate due to cooldown attenuation
    const aliasBlocked = await runOldSession({
      gateRandomValues: [0.5, 0.5],
      sessionRandom: 0.5,
      aliceAnswer: makeMessage({
        groupId: 'g-old-sess',
        messageId: 'old-sess-a1-alias',
        sender: { userId: 'u-alice', nickname: '甲' },
        segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
      }),
    });
    expect(aliasBlocked.respondCalls).toBe(1);
    expect(aliasBlocked.sends).toHaveLength(1);
    expect(
      aliasBlocked.logs.some(
        (l) =>
          l.kind === 'gate_decision' &&
          l.data?.['reason'] === 'probability_miss' &&
          l.data?.['triggerMessageId'] === 'old-sess-a1-alias',
      ),
    ).toBe(true);

    // 2) Even if gate passes on Alice's turn (roll 0.5 for Bob, 0.001 for Alice), quoting her own anchor
    //    after Bob answered a peer question is dropped by postResponseIntentRetention (agreement=0.3 < 0.5)
    const peerQ = makeMessage({
      groupId: 'g-old-sess',
      messageId: 'old-sess-peer-q',
      sender: { userId: 'u-charlie', nickname: '丙' },
      timestamp: BASE_TIME + 3_000,
      segments: [{ type: 'text', text: '晚饭定几号桌？' }],
    });
    const peerA = makeMessage({
      groupId: 'g-old-sess',
      messageId: 'old-sess-peer-a',
      sender: { userId: 'u-bob', nickname: '乙' },
      replyToMessageId: 'old-sess-peer-q',
      timestamp: BASE_TIME + 4_000,
      segments: [
        { type: 'reply', messageId: 'old-sess-peer-q' },
        { type: 'text', text: '三号桌' },
      ],
    });
    const quoteIntentDropped = await runOldSession({
      gateRandomValues: [0.5, 0.001],
      sessionRandom: 0.5,
      extraPriorAfterBot: [peerQ, peerA],
      aliceAnswer: makeMessage({
        groupId: 'g-old-sess',
        messageId: 'old-sess-a1-quote',
        sender: { userId: 'u-alice', nickname: '甲' },
        replyToMessageId: 'old-sess-a0',
        segments: [
          { type: 'reply', messageId: 'old-sess-a0' },
          { type: 'text', text: 'Mac，重启也没用' },
        ],
      }),
    });
    expect(quoteIntentDropped.respondCalls).toBe(2);
    expect(quoteIntentDropped.sends).toHaveLength(1);
    expect(
      quoteIntentDropped.logs.some(
        (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'intent_retention_dropped',
      ),
    ).toBe(true);

    // 3) Contrast: Alice explicitly turns to ask Bob -> stays silent
    const turnToBob = await runOldSession({
      gateRandomValues: [0.5, 0.5],
      sessionRandom: 0.5,
      aliceAnswer: makeMessage({
        groupId: 'g-old-sess',
        messageId: 'old-sess-a1-turn-bob',
        sender: { userId: 'u-alice', nickname: '甲' },
        segments: [
          { type: 'at', userId: 'u-bob', name: '乙' },
          { type: 'text', text: '晚上去哪吃？' },
        ],
      }),
    });
    expect(turnToBob.respondCalls).toBe(1);
    expect(turnToBob.sends).toHaveLength(1);
  });

  it('b41.106.1 (M7-1 enabled): strong continuation skips sampling/cooldown/post-response while preserving boundaries and retaining ambiguous candidates', async () => {
    const createM7Session = async (opts?: {
      platform?: 'sim' | 'qqbot';
      groupId?: string;
      ttlMs?: number;
      allowNonMention?: boolean;
      gateRandom?: number;
      sessionRandom?: number;
      failFirstSend?: boolean;
      dailyBudgetTokens?: number;
      reservedForMentionsRatio?: number;
      knownBotIds?: string[];
      askQuestionUntilCall?: number;
      silenceAfterCall?: number;
    }) => {
      const platform = opts?.platform ?? 'sim';
      const groupId = opts?.groupId ?? 'g-m7';
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        knownBotIds: opts?.knownBotIds ?? [],
        mentionDebounceMs: 0,
        cooldownMs: 30_000,
        cooldownProbabilityFactor: 0.2,
        conversationContinuation: {
          ...defaults.conversationContinuation,
          enabled: true,
          ttlMs: opts?.ttlMs ?? 120_000,
        },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: opts?.allowNonMention ?? true,
            baseProbability: 0.14,
            debounceMs: 2_000,
            maxCoalesceMs: 6_000,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const logs: SessionLogEntry[] = [];
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const responderInputs: RespondTurnInput[] = [];
      let respondCalls = 0;

      const adapter = {
        platform,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (gid: string, message: OutgoingMessage) => {
          if (opts?.failFirstSend && sends.length === 0 && respondCalls === 1) {
            return Promise.reject(
              new RejectedError({ reason: 'other', retryable: false, message: 'send failed' }),
            );
          }
          sends.push({ groupId: gid, message });
          return Promise.resolve({ messageId: `sent-${sends.length}` });
        },
      };
      const budgetConfig = createDefaultBudgetConfig();
      const budgetLedger = new BudgetLedger({
        config: {
          ...budgetConfig,
          dailyTokens: opts?.dailyBudgetTokens ?? budgetConfig.dailyTokens,
          reservedForMentionsRatio:
            opts?.reservedForMentionsRatio ?? budgetConfig.reservedForMentionsRatio,
        },
        store: storage,
        clock,
      });
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: [groupId],
        clock,
        store: storage,
        random: () => opts?.gateRandom ?? 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform,
        groupId,
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        budgetLedger,
        allowedAtUserIds: ['u-alice', 'u-bob', 'u-charlie', 'u-other-bot'],
        groupMemberIds: ['u-alice', 'u-bob', 'u-charlie', 'u-other-bot'],
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            responderInputs.push(req);
            respondCalls += 1;
            const askUntil = opts?.askQuestionUntilCall ?? 1;
            if (respondCalls <= askUntil) {
              const targetUser =
                req.triggerMessage.sender.userId === 'u-other-bot' ? 'u-other-bot' : 'u-alice';
              const firstItem = markResolvedReplyTarget(
                {
                  text: '用的什么系统？',
                  atUserId: targetUser,
                  replyToMessageId: req.triggerMessage.messageId,
                },
                req.triggerMessage.messageId,
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [firstItem],
                llmCalled: true,
              });
            }
            if (opts?.silenceAfterCall !== undefined && respondCalls >= opts.silenceAfterCall) {
              return Promise.resolve({
                outcome: 'stay_silent',
                firstOutcome: 'stay_silent',
                finalOutcome: 'stay_silent',
                silenceReason: '不需要再插话',
                retried: false,
                protocolMode: 'tools',
                messages: [],
                llmCalled: true,
              });
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: 'Mac 重启没用可以看看权限日志' }],
              intent: 'agreement',
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => opts?.sessionRandom ?? 0.99,
        onLog: (entry) => logs.push(entry),
      });

      return {
        clock,
        storage,
        speakGate,
        budgetLedger,
        scheduler,
        session,
        logs,
        sends,
        responderInputs,
        getRespondCalls: () => respondCalls,
        cleanup: async () => {
          await session.stop();
          scheduler.stop();
          await storage.close();
        },
      };
    };

    // 1) Strong continuation via alias: Alice @mio -> bot asks -> Bob interrupts about dinner -> 20s later
    //    Alice replies "mio，Mac，重启也没用" -> skips random=0.99, cooldown, and post-response intent sampling,
    //    without forging isDirectMention or consuming mentionQuota!
    {
      const h = await createM7Session({ gateRandom: 0.99, sessionRandom: 0.99 });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.sends).toHaveLength(1);
        const quotaAfterFirst = h.speakGate
          .getMentionQuotaTracker()
          .checkQuota({ platform: 'sim', groupId: 'g-m7', userId: 'u-alice' }, h.clock.now());
        expect(quotaAfterFirst.remaining.user).toBe(59);

        // Bob interrupts at +5s
        await h.clock.advanceBy(5_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-yi-dinner',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '晚上吃什么火锅呀' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();

        // +20s from bot question: Alice replies using alias (NOT @bot)
        await h.clock.advanceBy(13_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-alias',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();

        expect(h.getRespondCalls()).toBe(2);
        expect(h.sends).toHaveLength(2);
        // Must NOT forge @ direct mention and must NOT consume mentionQuota
        expect(h.responderInputs[1]?.isDirectMention).toBe(false);
        expect(h.responderInputs[1]?.isPostResponse).toBeUndefined();
        const quotaAfterCont = h.speakGate
          .getMentionQuotaTracker()
          .checkQuota({ platform: 'sim', groupId: 'g-m7', userId: 'u-alice' }, h.clock.now());
        expect(quotaAfterCont.remaining.user).toBe(59);
        expect(
          h.logs.some(
            (l) =>
              l.kind === 'gate_decision' &&
              l.data?.['reason'] === 'strong_continuation' &&
              l.data?.['continuationEvidence'] === 'alias_with_open_question',
          ),
        ).toBe(true);
      } finally {
        await h.cleanup();
      }
    }

    // 2) Strong continuation via quoting anchor message m7-a0 (even when peer Q&A happened in between)
    {
      const h = await createM7Session({ gateRandom: 0.99, sessionRandom: 0.99 });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();

        await h.storage.insertMessage(
          makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-peer-q',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: h.clock.now() + 1_000,
            segments: [{ type: 'text', text: '晚饭定几号桌？' }],
          }),
        );
        await h.storage.insertMessage(
          makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-peer-a',
            sender: { userId: 'u-bob', nickname: '乙' },
            replyToMessageId: 'm7-peer-q',
            timestamp: h.clock.now() + 2_000,
            segments: [
              { type: 'reply', messageId: 'm7-peer-q' },
              { type: 'text', text: '三号桌' },
            ],
          }),
        );

        await h.clock.advanceBy(20_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-quote-anchor',
            sender: { userId: 'u-alice', nickname: '甲' },
            replyToMessageId: 'm7-a0',
            timestamp: h.clock.now(),
            segments: [
              { type: 'reply', messageId: 'm7-a0' },
              { type: 'text', text: 'Mac，重启也没用' },
            ],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();

        expect(h.getRespondCalls()).toBe(2);
        expect(h.sends).toHaveLength(2);
        expect(h.responderInputs[1]?.isDirectMention).toBe(false);
        expect(
          h.logs.some(
            (l) =>
              l.kind === 'gate_decision' &&
              l.data?.['reason'] === 'strong_continuation' &&
              l.data?.['continuationEvidence'] === 'reply_to_thread_anchor',
          ),
        ).toBe(true);
      } finally {
        await h.cleanup();
      }
    }

    // 3) Ambiguous plain answer (no @, no quote, no alias) MUST NOT falsely force-skip random/cooldown,
    //    and MUST retain candidate metadata for M7-2; explicit turn to Bob is NOT a candidate!
    {
      const h = await createM7Session({ gateRandom: 0.99, sessionRandom: 0.99 });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();

        await h.clock.advanceBy(20_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-ambiguous',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();

        // Does NOT bypass sampling (no LLM call!)
        expect(h.getRespondCalls()).toBe(1);
        expect(h.sends).toHaveLength(1);
        expect(
          h.logs.some(
            (l) =>
              l.kind === 'gate_decision' &&
              l.data?.['reason'] === 'probability_miss' &&
              l.data?.['continuationStatus'] === 'candidate',
          ),
        ).toBe(true);

        // Explicit turn to Bob is neither strong nor candidate
        await h.clock.advanceBy(3_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-turn-bob',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'u-bob', name: '乙' },
              { type: 'text', text: '晚上去哪吃？' },
            ],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(1);
        expect(
          h.logs.some(
            (l) =>
              l.kind === 'gate_decision' &&
              l.data?.['triggerMessageId'] === 'm7-a1-turn-bob' &&
              l.data?.['continuationStatus'] === 'none',
          ),
        ).toBe(true);
      } finally {
        await h.cleanup();
      }
    }

    // 4) Failed send NEVER opens a continuation thread
    {
      const h = await createM7Session({ failFirstSend: true, gateRandom: 0.99 });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.sends).toHaveLength(0);
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(0);

        await h.clock.advanceBy(20_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-after-fail',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(1);
        expect(h.sends).toHaveLength(0);
      } finally {
        await h.cleanup();
      }
    }

    // 5) Recall of bot question OR anchor invalidates thread; replay is skipped; TTL expiry stops continuation
    {
      const h = await createM7Session({ gateRandom: 0.99, ttlMs: 25_000 });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(1);

        // Replay of m7-a0 is ignored as duplicate
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我这边程序打不开' },
            ],
          }),
        });
        expect(h.getRespondCalls()).toBe(1);

        // Recall bot's question (sent-1) -> thread cleared immediately
        await h.session.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-m7',
          messageId: 'sent-1',
          timestamp: h.clock.now() + 1_000,
        });
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(0);

        await h.clock.advanceBy(10_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-after-recall',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(1);
      } finally {
        await h.cleanup();
      }
    }

    // 5b) Recall of anchor message AND TTL expiration in GroupSession invalidate continuation
    {
      const h = await createM7Session({ gateRandom: 0.99, ttlMs: 25_000, askQuestionUntilCall: 2 });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-anchor-rec',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(1);

        // Recalling anchor m7-anchor-rec removes the thread
        await h.session.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-m7',
          messageId: 'm7-anchor-rec',
          timestamp: h.clock.now() + 100,
        });
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(0);

        // Open a fresh thread, then expire it past ttlMs=25_000
        await h.clock.advanceBy(1_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-anchor-ttl',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '又报错了' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(1);

        await h.clock.advanceBy(26_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-after-ttl',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(2);
      } finally {
        await h.cleanup();
      }
    }

    // 6) Non-mention budget exhaustion blocks continuation (never consumes reserved mention budget!)
    {
      const h = await createM7Session({
        gateRandom: 0.99,
        dailyBudgetTokens: 1_000,
        reservedForMentionsRatio: 0.2, // non-mention ceiling = 800, mention ceiling = 1000
      });
      try {
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序报错' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();

        // Spend 800 tokens so regular non-mention budget is exhausted while 200 mention tokens remain
        const reserveRes = await h.budgetLedger.reserveForAttempt({
          platform: 'sim',
          groupId: 'g-m7',
          estimatedInputTokens: 400,
          maxOutputTokens: 200,
          isMention: true,
        });
        expect(reserveRes.allowed).toBe(true);
        if (reserveRes.allowed) {
          await h.budgetLedger.settleAttempt(reserveRes.reservation, {
            type: 'usage',
            usage: { inputTokens: 500, outputTokens: 300, totalTokens: 800 },
          });
        }

        await h.clock.advanceBy(20_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-budget-hit',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(1);
        expect(
          h.logs.some(
            (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'budget_exhausted',
          ),
        ).toBe(true);

        // True @mio direct mention CAN still consume reserved mention budget
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-real-at',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: 'Mac，重启也没用' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(2);
      } finally {
        await h.cleanup();
      }
    }

    // 7) Bot-to-bot protection & model stay_silent right preserved
    {
      const h = await createM7Session({
        gateRandom: 0.99,
        knownBotIds: ['u-other-bot'],
        askQuestionUntilCall: 2,
        silenceAfterCall: 3,
      });
      try {
        // Known bot @mio -> mio asks a question -> MUST NOT open a continuation thread for the bot
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0',
            sender: { userId: 'u-other-bot', nickname: 'OtherBot', isBot: true },
            timestamp: BASE_TIME,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '帮我看看' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(0);

        // Human @mio -> opens thread -> strong continuation reaches responder, which stays silent cleanly
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a0-human',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now() + 1_000,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序报错了' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.session.waitForTurnIdle();
        expect(h.speakGate.getContinuationSnapshot('sim', 'g-m7').openThreads).toHaveLength(1);

        // Known bot trying to hijack with alias is blocked as known_bot
        await h.clock.advanceBy(5_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-bot-hijack',
            sender: { userId: 'u-other-bot', nickname: 'OtherBot', isBot: true },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac' }],
          }),
        });
        expect(
          h.logs.some((l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'known_bot'),
        ).toBe(true);

        // Human strong continuation calls responder -> responder chooses stay_silent -> 0 extra sends
        await h.clock.advanceBy(15_000);
        await h.session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-m7',
            messageId: 'm7-a1-silent',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio，我自己查到了' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.session.waitForTurnIdle();
        expect(h.getRespondCalls()).toBe(3);
        expect(h.sends).toHaveLength(2);
      } finally {
        await h.cleanup();
      }
    }
  });

  it('b41.106.1 (M7-1 enabled): handles multi-bubble questions, scrolled question context loading, and GroupSessionManager cross-group isolation', async () => {
    const clock = new ManualClock(BASE_TIME);
    const storage = await SqliteStore.open({ path: ':memory:' });
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['mio'],
      mentionDebounceMs: 0,
      maxBotMessagesPerMinute: 10,
      cooldownMs: 30_000,
      cooldownProbabilityFactor: 0.2,
      contextMessages: 3, // Small window so b1 scrolls out before Alice answers!
      conversationContinuation: {
        ...defaults.conversationContinuation,
        enabled: true,
        ttlMs: 120_000,
      },
      tiers: {
        ...defaults.tiers,
        normal: {
          allowNonMention: true,
          baseProbability: 0.14,
          debounceMs: 1_000,
          maxCoalesceMs: 3_000,
        },
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      atProbabilityWhenMentioned: 1,
      replyProbabilityWhenMentioned: 1,
    };

    const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
    const reqs: RespondTurnInput[] = [];
    let respondCalls = 0;

    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot-mio',
      onEvent: () => () => undefined,
      sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
        sends.push({ groupId, message });
        return Promise.resolve({ messageId: `mgr-sent-${sends.length}` });
      },
    };
    const speakGate = new SpeakGate({
      selfUserId: 'bot-mio',
      behavior,
      allowedGroups: ['g-alpha', 'g-beta'],
      clock,
      store: storage,
      random: () => 0.99,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const manager = new GroupSessionManager({
      adapter,
      botNickname: 'mio',
      store: storage,
      speakGate,
      responder: {
        respond: (req): Promise<ResponderTurnResult> => {
          reqs.push(req);
          respondCalls += 1;
          if (respondCalls === 1) {
            // Multi-bubble reply: bubble 0 has @/replyTo, bubble 1 is the question (inherits target),
            // bubble 2 is a non-question reminder (must NOT resolve same-turn bubble 1!)
            const b0 = markResolvedReplyTarget(
              { text: '收到啦', atUserId: 'u-alice', replyToMessageId: 'mgr-a0' },
              'mgr-a0',
            ) as ValidatedReplyItem;
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [b0, { text: '你用的什么系统？' }, { text: '方便看下报错截图' }],
              llmCalled: true,
            });
          }
          return Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: '收到，我查一下 Mac 兼容性' }],
            llmCalled: true,
          });
        },
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      allowedGroups: ['g-alpha', 'g-beta'],
      clock,
      random: () => 0.99,
    });

    try {
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-alpha',
          messageId: 'mgr-a0',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: BASE_TIME,
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '我程序崩溃了' },
          ],
        }),
      });
      await clock.advanceBy(50);
      await manager.waitForAllIdle();
      expect(sends).toHaveLength(3);

      // Bubble 1 (mgr-sent-2) opened the thread, and bubble 2 (non-question) did NOT close it!
      const alphaSnap = speakGate.getContinuationSnapshot('sim', 'g-alpha');
      expect(alphaSnap.openThreads).toHaveLength(1);
      expect(alphaSnap.openThreads[0]?.questionMessageId).toBe('mgr-sent-2');

      // 4 unrelated messages in g-alpha push mgr-sent-2 past contextMessages=3
      for (let i = 1; i <= 4; i += 1) {
        await clock.advanceBy(3_000);
        await manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: `mgr-noise-${i}`,
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: `闲聊消息 ${i}` }],
          }),
        });
      }
      await clock.advanceBy(2_000);
      await manager.waitForAllIdle();

      // Same user speaking in g-beta must NOT trigger g-alpha's thread
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-beta',
          messageId: 'mgr-beta-alias',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
        }),
      });
      await clock.advanceBy(1_500);
      await manager.waitForAllIdle();
      expect(respondCalls).toBe(1);

      // Alice answers in g-alpha -> triggers strong continuation and still loads scrolled mgr-sent-2 into context!
      await clock.advanceBy(5_000);
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-alpha',
          messageId: 'mgr-a1-answer',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
        }),
      });
      await clock.advanceBy(1_500);
      await manager.waitForAllIdle();

      expect(respondCalls).toBe(2);
      expect(sends).toHaveLength(4);
      expect(reqs[1]?.messages.some((m) => m.messageId === 'mgr-sent-2')).toBe(true);
    } finally {
      await manager.stop();
      scheduler.stop();
      await storage.close();
    }
  });

  it('b41.106.1 (M7-1 repair): SpeakGate window & GroupSession context/replan preserve same-author parallel questions against unrelated chat', async () => {
    // 1) Real SpeakGate window + GroupSession context (session.ts:2853) + replan context (session.ts:2836):
    //    Same author asks q1 and q2; Bob quotes ONLY q1; Charlie sends unrelated chat.
    //    q2 MUST remain unanswered so both SpeakGate (random=0.3) and GroupSession (random=0.99, intent='agreement') respond!
    {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        cooldownMs: 0,
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 2_000,
            maxCoalesceMs: 6_000,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `par-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-par-sess'],
        clock,
        store: storage,
        random: () => 0.3, // passes boosted 0.44 (q2 still open), fails 0.14 (if q2 falsely cleared)
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-par-sess',
        selfUserId: 'bot-mio',
        store: storage,
        speakGate,
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '另一个配置文件问题看这里' }],
              intent: 'agreement',
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99, // would drop if GroupSession thought all questions were answered (isPostResponse=true)
      });

      try {
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-par-sess',
            messageId: 'par-s-q1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '日志在哪查看？' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-par-sess',
            messageId: 'par-s-q2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() + 100,
            segments: [{ type: 'text', text: '环境变量怎么配置？' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-par-sess',
            messageId: 'par-s-ans-q1',
            sender: { userId: 'u-bob', nickname: '乙' },
            replyToMessageId: 'par-s-q1',
            timestamp: clock.now() + 200,
            segments: [
              { type: 'reply', messageId: 'par-s-q1' },
              { type: 'text', text: '日志在 logs 目录' },
            ],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-par-sess',
            messageId: 'par-s-unrelated',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: clock.now() + 300,
            segments: [{ type: 'text', text: '晚上吃烤肉' }],
          }),
        });

        await clock.advanceBy(2_000);
        await session.waitForTurnIdle();
        expect(respondCalls).toBe(1);
        expect(sends).toHaveLength(1);
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }

    // 2) Direct GroupSession context check (debounceMs=0 so trigger is unrelated statement -> tests session.ts:2853)
    //    AND typing replan context check (tests session.ts:2836):
    {
      const clock = new ManualClock(BASE_TIME + 50_000);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        cooldownMs: 0,
        replanNewMessageThreshold: 2,
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 200,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 200,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `ctx-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-ctx-par'],
        clock,
        store: storage,
        random: () => 0.05, // triggers directly even on plain statement
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-ctx-par',
        selfUserId: 'bot-mio',
        store: storage,
        speakGate,
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: `第${respondCalls}版回复` }],
              intent: 'agreement',
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99, // drops if isPostResponse becomes true
      });

      try {
        await storage.insertMessage(
          makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-q1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() - 3_000,
            segments: [{ type: 'text', text: '日志在哪？' }],
          }),
        );
        await storage.insertMessage(
          makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-q2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() - 2_000,
            segments: [{ type: 'text', text: '配置怎么改？' }],
          }),
        );
        await storage.insertMessage(
          makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-ans-q1',
            sender: { userId: 'u-bob', nickname: '乙' },
            replyToMessageId: 'ctx-q1',
            timestamp: clock.now() - 1_000,
            segments: [
              { type: 'reply', messageId: 'ctx-q1' },
              { type: 'text', text: '在 logs 里' },
            ],
          }),
        );

        // Plain trigger -> hits session.ts:2853 hasPriorResponseInContext(..., preserveParallelQuestions)
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-trigger-plain',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '大家晚上好' }],
          }),
        });
        await clock.advanceBy(250);
        await session.waitForTurnIdle();
        expect(respondCalls).toBe(1);
        expect(sends).toHaveLength(1);

        // Replan context check (session.ts:2836):
        // Trigger on ctx-q3 + ctx-q4 (both u-alice), enter typing, then during typing Bob quotes ONLY ctx-q3 + Charlie unrelated -> replan!
        await clock.advanceBy(1_000);
        await storage.insertMessage(
          makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-q3',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() - 500,
            segments: [{ type: 'text', text: '报错码 500 啥意思？' }],
          }),
        );
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-q4',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '要重启吗？' }],
          }),
        });
        await clock.flush();
        expect(session.getState()).toBe('typing');

        // During typing (firstDelay=200ms), Bob quotes ctx-q3 and Charlie sends plain chat -> replan triggers!
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-ans-q3',
            sender: { userId: 'u-bob', nickname: '乙' },
            replyToMessageId: 'ctx-q3',
            timestamp: clock.now() + 50,
            segments: [
              { type: 'reply', messageId: 'ctx-q3' },
              { type: 'text', text: '500 是服务端异常' },
            ],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-ctx-par',
            messageId: 'ctx-chat-replan',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: clock.now() + 80,
            segments: [{ type: 'text', text: '我先去拿快递' }],
          }),
        });
        await clock.advanceBy(250);
        await session.waitForTurnIdle();
        expect(respondCalls).toBe(3); // v1 + v2 replan (NOT dropped by postResponseIntentRetention)
        expect(sends).toHaveLength(2);
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }
  });

  it('b41.106.1 (critic hypothesis 1): drains & re-verifies queued strong continuation after concurrent mention turn timeout and makes session idle-evictable', async () => {
    const silentTurnResult: ResponderTurnResult = {
      outcome: 'stay_silent',
      firstOutcome: 'stay_silent',
      finalOutcome: 'stay_silent',
      retried: false,
      protocolMode: 'tools',
      messages: [],
      llmCalled: true,
    };
    const setupTimeoutCase = async (options: { expireBeforeTimeout: boolean }) => {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        turnTimeoutMs: 2_000,
        sessionIdleTtlMs: 5_000,
        conversationContinuation: {
          ...defaults.conversationContinuation,
          enabled: true,
          ttlMs: options.expireBeforeTimeout ? 1_500 : 30_000,
        },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 500,
            maxCoalesceMs: 1_500,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const hangBob = Promise.withResolvers<ResponderTurnResult>();
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `h1-sent-${sends.length}` });
        },
        getMemberInfo: (groupId: string, userId: string) =>
          Promise.resolve(
            groupId === 'g-h1' && (userId === 'u-alice' || userId === 'u-bob')
              ? { groupId, userId, nickname: userId }
              : null,
          ),
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-h1'],
        clock,
        store: storage,
        random: () => 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const manager = new GroupSessionManager({
        adapter,
        botNickname: 'mio',
        store: storage,
        speakGate,
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const qItem = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'h1-a0' },
                'h1-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            if (req.triggerMessage.sender.userId === 'u-bob') {
              return hangBob.promise;
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: 'Mac 重启没用可以看下权限' }],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        allowedGroups: ['g-h1'],
        clock,
        random: () => 0.99,
      });

      try {
        // 1) Alice @mio -> bot sends question h1-sent-1 (opens thread for Alice)
        await manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h1',
            messageId: 'h1-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await clock.advanceBy(50);
        await manager.waitForAllIdle();
        expect(sends).toHaveLength(1);

        // 2) Bob @mio -> enters thinking and hangs past turnTimeoutMs (pendingMentions stays empty)
        await clock.advanceBy(200);
        await manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h1',
            messageId: 'h1-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '帮我看段代码' },
            ],
          }),
        });
        expect(manager.getSession('g-h1')?.getState()).toBe('thinking');

        // 3) While Bob's turn is thinking, Alice sends strong continuation -> queued into pendingContinuations
        await clock.advanceBy(200);
        await manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h1',
            messageId: 'h1-alice-cont',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });

        // 4) Bob's turn times out -> queued continuation MUST drain, re-verify, and leave session evictable
        await clock.advanceBy(2_000);
        await clock.advanceBy(600);
        await manager.waitForAllIdle();

        const session = manager.getSession('g-h1');
        expect(session).toBeDefined();
        expect(session?.isIdleEvictable()).toBe(true);

        // 5) Advance past sessionIdleTtlMs -> GroupSessionManager idle sweep timer MUST evict it cleanly
        await clock.advanceBy(5_500);
        expect(manager.getSession('g-h1')).toBeUndefined();

        return { respondCalls, sends };
      } finally {
        hangBob.resolve(silentTurnResult);
        await manager.stop();
        scheduler.stop();
        await storage.close();
      }
    };

    const validCase = await setupTimeoutCase({ expireBeforeTimeout: false });
    expect(validCase.respondCalls).toBe(3); // Alice q + Bob hung + Alice continuation drained!
    expect(validCase.sends).toHaveLength(2);

    const expiredCase = await setupTimeoutCase({ expireBeforeTimeout: true });
    expect(expiredCase.respondCalls).toBe(2); // Alice q + Bob hung; expired continuation re-verified & skipped!
    expect(expiredCase.sends).toHaveLength(1);
  });

  it('b41.106.1 (critic hypothesis 2): recall of bot question or anchor during thinking discards strong continuation without replan, and new direct mention clears stale continuation links', async () => {
    const silentTurnResult: ResponderTurnResult = {
      outcome: 'stay_silent',
      firstOutcome: 'stay_silent',
      finalOutcome: 'stay_silent',
      retried: false,
      protocolMode: 'tools',
      messages: [],
      llmCalled: true,
    };
    // Part A: Bot question recalled during thinking -> MUST NOT replan v2 or send
    // Part B: Thread anchor recalled during thinking -> MUST NOT replan v2 or send
    for (const recallTarget of ['bot_question', 'anchor'] as const) {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        contextInvalidationAction: 'replan',
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const holdThinking = Promise.withResolvers<ResponderTurnResult>();
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `h2-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-h2'],
        clock,
        store: storage,
        random: () => 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-h2',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice'],
        groupMemberIds: ['u-alice'],
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const qItem = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'h2-a0' },
                'h2-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            if (respondCalls === 2) {
              return holdThinking.promise;
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '不应凭借已撤回证据重规划发送' }],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99,
      });

      try {
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h2',
            messageId: 'h2-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序崩溃了' },
            ],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();
        expect(sends).toHaveLength(1);

        // Alice replies quoting her own anchor h2-a0 -> strong_continuation enters thinking
        await clock.advanceBy(1_000);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h2',
            messageId: 'h2-a1',
            sender: { userId: 'u-alice', nickname: '甲' },
            replyToMessageId: 'h2-a0',
            timestamp: clock.now(),
            segments: [
              { type: 'reply', messageId: 'h2-a0' },
              { type: 'text', text: 'Mac，重启也没用' },
            ],
          }),
        });
        await clock.flush();
        expect(session.getState()).toBe('thinking');
        expect(respondCalls).toBe(2);

        // Recall bot's question (h2-sent-1) or anchor (h2-a0) BEFORE sending -> MUST discard without replanning!
        await session.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-h2',
          messageId: recallTarget === 'bot_question' ? 'h2-sent-1' : 'h2-a0',
          timestamp: clock.now() + 100,
        });
        holdThinking.resolve(silentTurnResult);
        await clock.advanceBy(50);
        await session.waitForTurnIdle();

        expect(respondCalls).toBe(2); // MUST NOT trigger v2 replan!
        expect(sends).toHaveLength(1);
      } finally {
        holdThinking.resolve(silentTurnResult);
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }

    // Part C: New @mio direct mention takes over strong continuation turn -> clears stale continuation links
    // so recalling old anchor/bot-question/old-continuation no longer kills the new direct-mention turn!
    {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        contextMessages: 2, // Old anchor/bot-question/old-continuation scroll out of Bob takeover's context window
        contextInvalidationAction: 'replan',
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 20,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 20,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const reqs: RespondTurnInput[] = [];
      const holdV1 = Promise.withResolvers<ResponderTurnResult>();
      const holdV2 = Promise.withResolvers<ResponderTurnResult>();
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `h2c-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-h2c'],
        clock,
        store: storage,
        random: () => 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-h2c',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice', 'u-bob'],
        groupMemberIds: ['u-alice', 'u-bob'],
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            reqs.push(req);
            respondCalls += 1;
            if (respondCalls === 1) {
              const qItem = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'h2c-a0' },
                'h2c-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            if (respondCalls === 2) {
              return holdV1.promise;
            }
            return holdV2.promise;
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99,
      });

      try {
        // Turn 1: Alice @mio -> bot sends question h2c-sent-1
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h2c',
            messageId: 'h2c-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await clock.advanceBy(30);
        await session.waitForTurnIdle();

        // Turn 2 v1: Alice strong continuation -> thinking
        await clock.advanceBy(1_000);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h2c',
            messageId: 'h2c-a1',
            sender: { userId: 'u-alice', nickname: '甲' },
            replyToMessageId: 'h2c-a0',
            timestamp: clock.now(),
            segments: [
              { type: 'reply', messageId: 'h2c-a0' },
              { type: 'text', text: 'Mac，重启也没用' },
            ],
          }),
        });
        await clock.flush();
        expect(respondCalls).toBe(2);

        // Bob sends @mio after a buffer message (so h2c-a0/h2c-sent-1/h2c-a1 scroll out of contextMessages=2)
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h2c',
            messageId: 'h2c-buf-1',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 30,
            segments: [{ type: 'text', text: '我也来看看配置' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h2c',
            messageId: 'h2c-bob-takeover',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 50,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '先帮我看下端口配置' },
            ],
          }),
        });
        holdV1.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '旧计划' }],
          llmCalled: true,
        });
        await clock.flush();
        expect(respondCalls).toBe(3); // Bob takeover v2 is now thinking!
        // Stale continuation question/anchors MUST NOT be injected into Bob takeover's context
        expect(reqs[2]?.messages.some((m) => m.messageId === 'h2c-sent-1')).toBe(false);
        expect(reqs[2]?.messages.some((m) => m.messageId === 'h2c-a0')).toBe(false);

        // Now recall old anchor h2c-a0, old bot question h2c-sent-1, AND old continuation h2c-a1
        // Bob's v2 turn MUST NOT be killed by old continuation links!
        await session.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-h2c',
          messageId: 'h2c-a0',
          timestamp: clock.now() + 60,
        });
        await session.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-h2c',
          messageId: 'h2c-sent-1',
          timestamp: clock.now() + 65,
        });
        await session.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-h2c',
          messageId: 'h2c-a1',
          timestamp: clock.now() + 70,
        });
        holdV2.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '默认监听 3000 端口' }],
          llmCalled: true,
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();

        expect(sends).toHaveLength(2);
        expect(sends[1]?.message.segments).toContainEqual({
          type: 'text',
          text: '默认监听 3000 端口',
        });
      } finally {
        holdV1.resolve(silentTurnResult);
        holdV2.resolve(silentTurnResult);
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }
  });

  it('b41.106.1 (critic hypothesis 3 & safety): avoids replaying queued continuation already answered via confirmed replan replyTo, never clears threads on read/failed-send/same-user-only, and allows multi-bubble question replan', async () => {
    const silentTurnResult: ResponderTurnResult = {
      outcome: 'stay_silent',
      firstOutcome: 'stay_silent',
      finalOutcome: 'stay_silent',
      retried: false,
      protocolMode: 'tools',
      messages: [],
      llmCalled: true,
    };
    // Part A: Replan in Bob's turn explicitly replyTo Alice's queued continuation AND confirms -> NO replay, thread resolved!
    {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        replanNewMessageThreshold: 2,
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const holdBobV1 = Promise.withResolvers<ResponderTurnResult>();
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `h3-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-h3'],
        clock,
        store: storage,
        random: () => 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-h3',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice', 'u-bob'],
        groupMemberIds: ['u-alice', 'u-bob'],
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const qItem = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'h3-a0' },
                'h3-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            if (respondCalls === 2) {
              return holdBobV1.promise;
            }
            // Replan v2 explicitly answers Alice's queued continuation via replyToMessageId
            const replyAlice = markResolvedReplyTarget(
              {
                text: 'Mac 的话试试重装权限描述文件',
                atUserId: 'u-alice',
                replyToMessageId: 'h3-alice-cont',
              },
              'h3-alice-cont',
            ) as ValidatedReplyItem;
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [replyAlice],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99,
      });

      try {
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h3',
            messageId: 'h3-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();

        // Bob @mio starts Turn 2 thinking
        await clock.advanceBy(500);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h3',
            messageId: 'h3-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '看下这行配置' },
            ],
          }),
        });
        await clock.flush();

        // Alice sends strong continuation + Bob sends one more chat hitting replanNewMessageThreshold=2
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h3',
            messageId: 'h3-alice-cont',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() + 10,
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-h3',
            messageId: 'h3-bob-extra',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 20,
            segments: [{ type: 'text', text: '顺便看下顺便' }],
          }),
        });
        holdBobV1.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '旧计划' }],
          llmCalled: true,
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();

        // Replan v2 answered Alice's h3-alice-cont with replyTo AND confirmed -> NO replay Turn 3!
        expect(respondCalls).toBe(3);
        expect(sends).toHaveLength(2);
        expect(sends[1]?.message.replyTo).toBe('h3-alice-cont');
        expect(speakGate.getContinuationSnapshot('sim', 'g-h3').openThreads).toHaveLength(0);
      } finally {
        holdBobV1.resolve(silentTurnResult);
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }

    // Part B: Negative controls — merely reading in replan OR failed send OR replying only to Bob OR same-user other threads MUST NOT falsely clear open threads!
    {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        replanNewMessageThreshold: 2,
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      let failNextSend = false;
      let gateRandomValue = 0.99;
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          if (failNextSend) {
            failNextSend = false;
            return Promise.reject(
              new RejectedError({ reason: 'other', retryable: false, message: 'reject' }),
            );
          }
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `neg-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-neg'],
        clock,
        store: storage,
        random: () => gateRandomValue,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const holdV1 = Promise.withResolvers<ResponderTurnResult>();
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-neg',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice', 'u-bob'],
        groupMemberIds: ['u-alice', 'u-bob'],
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const q1 = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'neg-a0-1' },
                'neg-a0-1',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [q1],
                llmCalled: true,
              });
            }
            if (respondCalls === 2) {
              const q2 = markResolvedReplyTarget(
                { text: '方便贴下错误码吗？', atUserId: 'u-alice', replyToMessageId: 'neg-a0-2' },
                'neg-a0-2',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [q2],
                llmCalled: true,
              });
            }
            if (req.triggerMessage.messageId === 'neg-alice-ans-q1') {
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [{ text: 'Mac 我记下了' }],
                llmCalled: true,
              });
            }
            if (req.triggerMessage.messageId === 'neg-alice-casual') {
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [{ text: '确实挺冷的' }],
                llmCalled: true,
              });
            }
            if (respondCalls === 5) {
              return holdV1.promise;
            }
            if (respondCalls === 6) {
              // Bob replan tries replyTo neg-alice-cont2, but send FAILS!
              const failTarget = markResolvedReplyTarget(
                { text: '尝试回复', atUserId: 'u-alice', replyToMessageId: 'neg-alice-cont2' },
                'neg-alice-cont2',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [failTarget],
                llmCalled: true,
              });
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '已收到错误码' }],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99,
      });

      try {
        // Open TWO threads for Alice: q1 (anchor neg-a0-1) and q2 (anchor neg-a0-2)
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-a0-1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序打不开' },
            ],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();

        await clock.advanceBy(200);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-a0-2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '日志好像报错了' },
            ],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();
        expect(speakGate.getContinuationSnapshot('sim', 'g-neg').openThreads).toHaveLength(2);

        // 1) Alice answers ONLY q1 by quoting neg-a0-1 -> bot replies to Alice -> q2 MUST STAY OPEN (not wiped by same-user!)
        await clock.advanceBy(500);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-alice-ans-q1',
            sender: { userId: 'u-alice', nickname: '甲' },
            replyToMessageId: 'neg-a0-1',
            timestamp: clock.now(),
            segments: [
              { type: 'reply', messageId: 'neg-a0-1' },
              { type: 'text', text: 'Mac 系统' },
            ],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();
        expect(
          speakGate
            .getContinuationSnapshot('sim', 'g-neg')
            .openThreads.map((t) => t.questionMessageId),
        ).toEqual(['neg-sent-2']);

        // 2) Same user Alice sends unrelated casual chat (passes random=0.05) -> bot replies -> q2 MUST STILL STAY OPEN!
        gateRandomValue = 0.05;
        await clock.advanceBy(500);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-alice-casual',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '今天降温了有点冷' }],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();
        gateRandomValue = 0.99;
        expect(
          speakGate
            .getContinuationSnapshot('sim', 'g-neg')
            .openThreads.map((t) => t.questionMessageId),
        ).toEqual(['neg-sent-2']);

        // 3) Bob's turn replans and reads Alice's neg-alice-cont2, sends replyTo neg-alice-cont2 which FAILS!
        //    Unconfirmed send MUST NOT clear q2, so end-of-turn drain still responds to neg-alice-cont2!
        await clock.advanceBy(500);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '帮我看个问题' },
            ],
          }),
        });
        await clock.flush();
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-alice-cont2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() + 10,
            segments: [{ type: 'text', text: 'mio，错误码是 EACCES' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-neg',
            messageId: 'neg-bob-noise',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 20,
            segments: [{ type: 'text', text: '顺便看下' }],
          }),
        });
        failNextSend = true;
        holdV1.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '旧计划' }],
          llmCalled: true,
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();
        // Failed replan send did NOT discard neg-alice-cont2 -> drained & answered cleanly on next turn!
        expect(respondCalls).toBe(7);
        expect(
          sends.some((s) =>
            s.message.segments.some((seg) => seg.type === 'text' && seg.text === '已收到错误码'),
          ),
        ).toBe(true);
      } finally {
        holdV1.resolve(silentTurnResult);
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }

    // Part B2: Replan in Bob's turn merely READS Alice's queued continuation (replies ONLY to Bob) -> MUST NOT clear thread or skip Alice's continuation!
    {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        replanNewMessageThreshold: 2,
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const holdBobV1 = Promise.withResolvers<ResponderTurnResult>();
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `read-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-read-only'],
        clock,
        store: storage,
        random: () => 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-read-only',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice', 'u-bob'],
        groupMemberIds: ['u-alice', 'u-bob'],
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const qItem = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'ro-a0' },
                'ro-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            if (respondCalls === 2) {
              return holdBobV1.promise;
            }
            if (respondCalls === 3) {
              // Bob replan reads ro-alice-cont in context, but ONLY replies to Bob!
              expect(req.messages.some((m) => m.messageId === 'ro-alice-cont')).toBe(true);
              const replyBob = markResolvedReplyTarget(
                { text: '乙先改下端口试试', atUserId: 'u-bob', replyToMessageId: 'ro-bob' },
                'ro-bob',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [replyBob],
                llmCalled: true,
              });
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '收到甲是 Mac' }],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99,
      });

      try {
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-read-only',
            messageId: 'ro-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await clock.advanceBy(20);
        await session.waitForTurnIdle();

        await clock.advanceBy(500);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-read-only',
            messageId: 'ro-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '端口报错' },
            ],
          }),
        });
        await clock.flush();

        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-read-only',
            messageId: 'ro-alice-cont',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now() + 10,
            segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-read-only',
            messageId: 'ro-bob-extra',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 20,
            segments: [{ type: 'text', text: '我等等看' }],
          }),
        });
        holdBobV1.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '旧计划' }],
          llmCalled: true,
        });
        await clock.advanceBy(50);
        await session.waitForTurnIdle();

        expect(respondCalls).toBe(4); // v2 replied to Bob AND drained Alice's continuation cleanly!
        expect(sends).toHaveLength(3);
      } finally {
        holdBobV1.resolve(silentTurnResult);
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }

    // Part C: Multi-bubble v1 already sent Bubble 0 question, then replan in Bubble 1 typing IS reachable
    //         and preserves open question thread when v2 sends a non-question for same trigger,
    //         while resolving it when Alice's @mio takeover answer is confirmed!
    {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        cooldownMs: 0,
        replanNewMessageThreshold: 2,
        maxBotMessagesPerMinute: 10,
        conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        nextDelayBaseMs: 200,
        nextDelayPerCharMs: 0,
        nextDelayMaxMs: 200,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      let respondCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `mb-sent-${sends.length}` });
        },
      };
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-mb-replan'],
        clock,
        store: storage,
        random: () => 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const session = new GroupSession({
        platform: 'sim',
        groupId: 'g-mb-replan',
        selfUserId: 'bot-mio',
        botNickname: 'mio',
        store: storage,
        speakGate,
        allowedAtUserIds: ['u-alice', 'u-bob'],
        groupMemberIds: ['u-alice', 'u-bob'],
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            respondCalls += 1;
            if (respondCalls === 1) {
              const q0 = markResolvedReplyTarget(
                { text: '用的什么系统？', atUserId: 'u-alice', replyToMessageId: 'mb-a0' },
                'mb-a0',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [q0, { text: '顺便看下日志' }],
                llmCalled: true,
              });
            }
            if (respondCalls === 2) {
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [{ text: '我先记录着' }],
                llmCalled: true,
              });
            }
            // Second multi-bubble turn where Alice answers @mio during Bubble 1 typing -> v2 confirms non-question -> resolves thread!
            if (respondCalls === 3) {
              const q0 = markResolvedReplyTarget(
                { text: '版本号多少？', atUserId: 'u-alice', replyToMessageId: 'mb-a2' },
                'mb-a2',
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [q0, { text: '或者发截图' }],
                llmCalled: true,
              });
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: '14.5 收到，我排查下' }],
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        clock,
        random: () => 0.99,
      });

      try {
        // 1) Multi-bubble v1 sends Bubble 0 question (mb-sent-1), then Bob sends 2 chat messages during Bubble 1 typing -> replan v2!
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-mb-replan',
            messageId: 'mb-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序报错' },
            ],
          }),
        });
        await clock.flush();
        expect(sends).toHaveLength(1);
        expect(session.getState()).toBe('typing');

        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-mb-replan',
            messageId: 'mb-bob-1',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 50,
            segments: [{ type: 'text', text: '我这边也等等看' }],
          }),
        });
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-mb-replan',
            messageId: 'mb-bob-2',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: clock.now() + 60,
            segments: [{ type: 'text', text: '顺便水一句' }],
          }),
        });
        await clock.advanceBy(250);
        await session.waitForTurnIdle();
        // Replan v2 ran and sent non-question "我先记录着"; mb-sent-1 MUST remain open!
        expect(respondCalls).toBe(2);
        expect(sends).toHaveLength(2);
        expect(
          speakGate
            .getContinuationSnapshot('sim', 'g-mb-replan')
            .openThreads.map((t) => t.questionMessageId),
        ).toEqual(['mb-sent-1']);

        // 2) Turn 2: multi-bubble v1 sends Bubble 0 question (mb-sent-3), then Alice @mio answers during Bubble 1 typing -> replan v2 confirms -> resolves mb-sent-3!
        await clock.advanceBy(1_000);
        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-mb-replan',
            messageId: 'mb-a2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '还是 macOS 的问题' },
            ],
          }),
        });
        await clock.flush();
        expect(sends).toHaveLength(3);
        expect(session.getState()).toBe('typing');

        await session.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-mb-replan',
            messageId: 'mb-a2-ans',
            sender: { userId: 'u-alice', nickname: '甲' },
            replyToMessageId: 'mb-sent-3',
            timestamp: clock.now() + 50,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'reply', messageId: 'mb-sent-3' },
              { type: 'text', text: '14.5' },
            ],
          }),
        });
        await clock.advanceBy(250);
        await session.waitForTurnIdle();
        expect(respondCalls).toBe(4);
        expect(sends).toHaveLength(4);
        // mb-sent-3 resolved by Alice's reply + confirmed v2 send!
        expect(
          speakGate
            .getContinuationSnapshot('sim', 'g-mb-replan')
            .openThreads.map((t) => t.questionMessageId),
        ).not.toContain('mb-sent-3');
      } finally {
        await session.stop();
        scheduler.stop();
        await storage.close();
      }
    }
  });

  it('b41.106.2 (M7-2 GroupSession & Manager): covers delayed continuation, peer turn, pronoun/alias, homonym/relay, questioning, interleaved batch, preemption, recall, budget, timeout, invalid output, and cross-group isolation', async () => {
    const silentTurnResult: ResponderTurnResult = {
      outcome: 'stay_silent',
      firstOutcome: 'stay_silent',
      finalOutcome: 'stay_silent',
      retried: false,
      protocolMode: 'tools',
      messages: [],
      llmCalled: true,
    };

    interface JudgeModeConfig {
      readonly semanticEnabled?: boolean;
      readonly continuationEnabled?: boolean;
      readonly debounceMs?: number;
      readonly gateRandom?: number;
      readonly sessionRandom?: number;
      readonly timeoutMs?: number;
      readonly maxCallsPerMinute?: number;
      readonly dailyBudgetTokens?: number;
      readonly reservedForMentionsRatio?: number;
      readonly responderSilenceOnNonMention?: boolean;
      readonly onJudgeRequest?: (
        req: LlmChatRequest,
        callIndex: number,
      ) => Promise<LlmChatResponse> | LlmChatResponse;
    }

    const findCandidateRefByText = (userPrompt: string, snippet: string): string => {
      const lines = userPrompt.split('\n');
      for (const line of lines) {
        if (line.includes('[待判]') && line.includes(snippet)) {
          const m = /\[(m\d+)\s/.exec(line);
          if (m?.[1] !== undefined) {
            return m[1];
          }
        }
      }
      const fallback = /当前待判消息代号:\s*(m\d+)/.exec(userPrompt);
      return fallback?.[1] ?? 'm1';
    };

    const setupM72 = async (opts: JudgeModeConfig = {}) => {
      const clock = new ManualClock(BASE_TIME);
      const storage = await SqliteStore.open({ path: ':memory:' });
      const defaults = createDefaultBehaviorConfig();
      const debounceMs = opts.debounceMs ?? 2_000;
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        maxBotMessagesPerMinute: 20,
        cooldownMs: 30_000,
        cooldownProbabilityFactor: 0.2,
        conversationContinuation: {
          ...defaults.conversationContinuation,
          enabled: opts.continuationEnabled ?? true,
          ttlMs: 120_000,
        },
        semanticJudgment: {
          ...defaults.semanticJudgment,
          enabled: opts.semanticEnabled ?? true,
          recentBotWindowMs: 120_000,
          timeoutMs: opts.timeoutMs ?? 3_000,
          maxCallsPerMinute: opts.maxCallsPerMinute ?? 12,
        },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs,
            maxCoalesceMs: debounceMs * 3,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const logs: SessionLogEntry[] = [];
      const judgeRequests: LlmChatRequest[] = [];
      const responderInputs: RespondTurnInput[] = [];
      let askQuestionNext = true;
      let responderCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `m72-sent-${sends.length}` });
        },
      };
      const budgetCfg = createDefaultBudgetConfig();
      const budgetLedger = new BudgetLedger({
        config: {
          ...budgetCfg,
          dailyTokens: opts.dailyBudgetTokens ?? budgetCfg.dailyTokens,
          reservedForMentionsRatio:
            opts.reservedForMentionsRatio ?? budgetCfg.reservedForMentionsRatio,
        },
        store: storage,
        clock,
      });
      const gateClient: LlmClient = {
        provider: 'fake-gate',
        kind: 'openai',
        model: 'gate-mini',
        chat: async (req): Promise<LlmChatResponse> => {
          judgeRequests.push(req);
          if (opts.onJudgeRequest !== undefined) {
            return await opts.onJudgeRequest(req, judgeRequests.length);
          }
          return {
            text: JSON.stringify({
              target: 'other_member',
              topicRelation: 'unrelated',
              evidenceStrength: 'none',
              intent: 'chitchat',
              decision: 'silent',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      };
      const semanticJudge = new SemanticJudge({
        config: behavior.semanticJudgment,
        llmClient: gateClient,
        budgetLedger,
        clock,
      });
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-alpha', 'g-beta'],
        clock,
        store: storage,
        random: () => opts.gateRandom ?? 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const manager = new GroupSessionManager({
        adapter,
        botNickname: 'mio',
        store: storage,
        speakGate,
        semanticJudge,
        budgetLedger,
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            responderInputs.push(req);
            responderCalls += 1;
            if (askQuestionNext) {
              askQuestionNext = false;
              const qItem = markResolvedReplyTarget(
                {
                  text: '用的什么系统？',
                  atUserId: req.triggerMessage.sender.userId,
                  replyToMessageId: req.triggerMessage.messageId,
                },
                req.triggerMessage.messageId,
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            if (opts.responderSilenceOnNonMention && !req.isDirectMention) {
              return Promise.resolve(silentTurnResult);
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: `已回应:${req.triggerMessage.messageId}` }],
              intent: 'agreement',
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        allowedGroups: ['g-alpha', 'g-beta'],
        clock,
        random: () => opts.sessionRandom ?? 0.99,
        onLog: (entry) => logs.push(entry),
      });

      return {
        clock,
        storage,
        speakGate,
        budgetLedger,
        scheduler,
        manager,
        sends,
        logs,
        judgeRequests,
        responderInputs,
        getResponderCalls: () => responderCalls,
        setAskQuestionNext: (val: boolean) => {
          askQuestionNext = val;
        },
        cleanup: async () => {
          await manager.stop();
          scheduler.stop();
          await storage.close();
        },
      };
    };

    // 1) Default disabled -> zero calls to gate judge
    {
      const h = await setupM72({ semanticEnabled: false, debounceMs: 0 });
      try {
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'off-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序崩了' },
            ],
          }),
        });
        await h.clock.advanceBy(20);
        await h.manager.waitForAllIdle();
        await h.clock.advanceBy(20_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'off-a1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(0);
        expect(h.getResponderCalls()).toBe(1);
      } finally {
        await h.cleanup();
      }
    }

    // 2) Full positive & negative contrast in real GroupSessionManager:
    //    - 20s delayed plain text answer after Bob interruption (interleaved window -> 1 judge call)
    //    - Cross-group isolation (g-beta does not match g-alpha's open question)
    //    - Plain-text turn to Bob, explicit @Bob, homonym, third-person relay -> 0 extra replies
    //    - Pronoun, weak alias, direct questioning -> respond_now without forging @ or consuming mentionQuota
    {
      const h = await setupM72({
        semanticEnabled: true,
        debounceMs: 2_000,
        gateRandom: 0.99,
        sessionRandom: 0.99,
        onJudgeRequest: (req) => {
          const userPrompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const pendingText = userPrompt
            .split('\n')
            .filter((line) => line.includes('[待判]'))
            .join('\n');
          if (pendingText.includes('重启也没用')) {
            const ref = findCandidateRefByText(userPrompt, '重启也没用');
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'bot_thread_continuation',
                evidenceStrength: 'strong',
                intent: 'answer_question',
                decision: 'respond_now',
                targetMessageRef: ref,
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
            };
          }
          if (pendingText.includes('你刚才说的命令参数')) {
            const ref = findCandidateRefByText(userPrompt, '你刚才说的命令参数');
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'bot_topic_followup',
                evidenceStrength: 'strong',
                intent: 'clarification',
                decision: 'respond_now',
                targetMessageRef: ref,
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
            };
          }
          if (pendingText.includes('mio 帮看下')) {
            const ref = findCandidateRefByText(userPrompt, 'mio 帮看下');
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'new_topic_to_bot',
                evidenceStrength: 'strong',
                intent: 'seek_help',
                decision: 'respond_now',
                targetMessageRef: ref,
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
            };
          }
          if (pendingText.includes('不对吧')) {
            const ref = findCandidateRefByText(userPrompt, '不对吧');
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'bot_topic_followup',
                evidenceStrength: 'strong',
                intent: 'direct_questioning',
                decision: 'respond_now',
                targetMessageRef: ref,
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
            };
          }
          if (pendingText.includes('转述') || pendingText.includes('跟我说')) {
            return {
              text: JSON.stringify({
                target: 'other_member',
                topicRelation: 'talking_about_bot',
                evidenceStrength: 'weak',
                intent: 'third_party_relay',
                decision: 'observe',
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 },
            };
          }
          return {
            text: JSON.stringify({
              target: 'other_member',
              topicRelation: 'unrelated',
              evidenceStrength: 'none',
              intent: 'chitchat',
              decision: 'silent',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      });

      try {
        // Direct @mio -> fast path (0 judge calls)
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(0);
        expect(h.getResponderCalls()).toBe(1);

        // +5s Bob unrelated interruption -> 0 judge calls
        await h.clock.advanceBy(5_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-yi-noise',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '晚饭吃什么' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(0);

        // Cross-group check in g-beta -> no open thread, no judge call
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-beta',
            messageId: 'm-beta-plain',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(0);
        expect(h.getResponderCalls()).toBe(1);

        // +20s in g-alpha: Alice sends "Mac" + Bob interrupts "烧烤吧" + Alice adds "重启也没用" in SAME window!
        // Merged into 1 judge call -> selects Alice's "重启也没用" -> 1 responder reply!
        await h.clock.advanceBy(11_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-a1-part1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'Mac' }],
          }),
        });
        await h.clock.advanceBy(300);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-yi-interleave',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '烧烤吧' }],
          }),
        });
        await h.clock.advanceBy(300);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-a1-part2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '重启也没用' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();

        expect(h.judgeRequests).toHaveLength(1);
        expect(h.getResponderCalls()).toBe(2);
        expect(h.responderInputs[1]?.triggerMessage.messageId).toBe('m-a1-part2');
        expect(h.responderInputs[1]?.isDirectMention).toBe(false);
        expect(h.responderInputs[1]?.messages.some((m) => m.messageId === 'm72-sent-1')).toBe(true);
        expect(h.sends).toHaveLength(2);
        // Mention quota untouched by semantic judgment
        expect(
          h.speakGate
            .getMentionQuotaTracker()
            .checkQuota({ platform: 'sim', groupId: 'g-alpha', userId: 'u-alice' }, h.clock.now())
            .remaining.user,
        ).toBe(59);

        // Pronoun follow-up inside recentBotWindowMs -> responds
        await h.clock.advanceBy(3_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-pronoun',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '你刚才说的命令参数是哪个？' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(2);
        expect(h.getResponderCalls()).toBe(3);

        // Direct questioning -> responds
        await h.clock.advanceBy(3_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-questioning',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '不对吧，新版根本没有这个参数' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(3);
        expect(h.getResponderCalls()).toBe(4);

        // Weak alias seek-help -> responds (not forged as @)
        await h.clock.advanceBy(3_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-alias-help',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio 帮看下这个报错' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(4);
        expect(h.getResponderCalls()).toBe(5);

        // Negative controls:
        // A) Explicit @other -> 0 judge calls, 0 responder calls
        await h.clock.advanceBy(3_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-at-other',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'u-bob', name: '乙' },
              { type: 'text', text: '晚上去哪吃？' },
            ],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(4);
        expect(h.getResponderCalls()).toBe(5);

        // B) Homonym member named mio -> judge silent -> 0 responder calls
        await h.clock.advanceBy(3_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-homonym-intro',
            sender: { userId: 'u-homonym', nickname: 'mio' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '我买好奶茶了' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-homonym-call',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'mio帮我多拿一根吸管' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(5);

        // C) Third-person relay -> judge observe -> 0 responder calls
        await h.clock.advanceBy(3_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-relay',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '乙，刚才mio跟我说先查日志' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(5);

        // D) Plain-text turn to Bob while bot has an open question to Alice -> judge silent -> 0 responder calls
        h.setAskQuestionNext(true);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-a-reopen',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '还有个报错' },
            ],
          }),
        });
        await h.clock.advanceBy(50);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(6);

        await h.clock.advanceBy(10_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'm-turn-to-bob-plain',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '乙，你晚上吃面还是吃饭？' }],
          }),
        });
        await h.clock.advanceBy(2_000);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(6);

        // Ensure logs contain ZERO raw message text ("不记录原文")
        const serializedLogs = JSON.stringify(h.logs);
        expect(serializedLogs).not.toContain('重启也没用');
        expect(serializedLogs).not.toContain('你刚才说的命令参数');
      } finally {
        await h.cleanup();
      }
    }

    // 3) Preemption by @bot, concurrent recall during judgment, and model stay_silent respect
    {
      const pendingJudge = Promise.withResolvers<LlmChatResponse>();
      const h = await setupM72({
        semanticEnabled: true,
        debounceMs: 0,
        timeoutMs: 5_000,
        onJudgeRequest: () => pendingJudge.promise,
      });
      try {
        // Put bot in recent window via a direct mention first
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'p-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await h.clock.advanceBy(20);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(1);

        // Start hanging semantic judgment on Alice's ambiguous message
        await h.clock.advanceBy(5_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'p-a1-ambig',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await h.clock.flush();
        expect(h.judgeRequests).toHaveLength(1);
        expect(h.manager.getSession('g-alpha')?.getState()).toBe('thinking');

        // Direct @mio arrives from Bob while semantic judgment is hanging -> MUST NOT BE BLOCKED!
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'p-bob-mention',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: h.clock.now() + 100,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '帮我看下权限' },
            ],
          }),
        });
        await h.clock.advanceBy(20);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(2);
        expect(h.sends).toHaveLength(2);

        // Late resolution of preempted semantic judge MUST NOT trigger extra reply
        pendingJudge.resolve({
          text: JSON.stringify({
            target: 'me',
            topicRelation: 'bot_thread_continuation',
            evidenceStrength: 'strong',
            intent: 'answer_question',
            decision: 'respond_now',
            targetMessageRef: 'm2',
          }),
          toolCalls: [],
          stopReason: 'stop',
        });
        await h.clock.flush();
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(2);
        expect(h.sends).toHaveLength(2);
      } finally {
        pendingJudge.resolve({
          text: '{}',
          toolCalls: [],
          stopReason: 'stop',
        });
        await h.cleanup();
      }
    }

    // 4) Concurrent recall aborts in-flight semantic judgment with 0 extra responder calls
    {
      const pendingJudge = Promise.withResolvers<LlmChatResponse>();
      const h = await setupM72({
        semanticEnabled: true,
        debounceMs: 0,
        timeoutMs: 5_000,
        onJudgeRequest: () => pendingJudge.promise,
      });
      try {
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rec-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '报错了' },
            ],
          }),
        });
        await h.clock.advanceBy(20);
        await h.manager.waitForAllIdle();

        await h.clock.advanceBy(5_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rec-a1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await h.clock.flush();
        expect(h.judgeRequests).toHaveLength(1);

        await h.manager.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-alpha',
          messageId: 'rec-a1',
          timestamp: h.clock.now() + 50,
        });
        pendingJudge.resolve({
          text: JSON.stringify({
            target: 'me',
            topicRelation: 'bot_thread_continuation',
            evidenceStrength: 'strong',
            intent: 'answer_question',
            decision: 'respond_now',
            targetMessageRef: 'm3',
          }),
          toolCalls: [],
          stopReason: 'stop',
        });
        await h.clock.advanceBy(20);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(1);
        expect(h.sends).toHaveLength(1);
      } finally {
        pendingJudge.resolve({ text: '{}', toolCalls: [], stopReason: 'stop' });
        await h.cleanup();
      }
    }

    // 5) Timeout, invalid output, unreliable output, and non-mention budget exhaustion degrade to 0 extra sends (even with random=0.01!),
    //    and Responder stay_silent veto is never bypassed!
    {
      const hTimeout = await setupM72({
        semanticEnabled: true,
        debounceMs: 0,
        timeoutMs: 300,
        gateRandom: 0.01,
        sessionRandom: 0.01,
        onJudgeRequest: () =>
          new Promise<LlmChatResponse>(() => {
            // Hang past timeoutMs
          }),
      });
      try {
        await hTimeout.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'to-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hTimeout.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开' },
            ],
          }),
        });
        await hTimeout.clock.advanceBy(20);
        await hTimeout.manager.waitForAllIdle();

        await hTimeout.clock.advanceBy(5_000);
        await hTimeout.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'to-a1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hTimeout.clock.now(),
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await hTimeout.clock.advanceBy(350);
        await hTimeout.manager.waitForAllIdle();
        expect(hTimeout.getResponderCalls()).toBe(1);
        expect(hTimeout.sends).toHaveLength(1);
        expect(
          hTimeout.logs.some(
            (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'semantic_timeout',
          ),
        ).toBe(true);
      } finally {
        await hTimeout.cleanup();
      }

      // Invalid output + Responder silence veto + non-mention budget exhaustion
      const hInvalid = await setupM72({
        semanticEnabled: true,
        debounceMs: 0,
        gateRandom: 0.01,
        sessionRandom: 0.01,
        responderSilenceOnNonMention: true,
        onJudgeRequest: (req, idx) => {
          if (idx === 1) {
            return { text: 'not json', toolCalls: [], stopReason: 'stop' };
          }
          const prompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const ref = findCandidateRefByText(prompt, 'mio 帮看下');
          return {
            text: JSON.stringify({
              target: 'me',
              topicRelation: 'new_topic_to_bot',
              evidenceStrength: 'strong',
              intent: 'seek_help',
              decision: 'respond_now',
              targetMessageRef: ref,
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      });
      try {
        await hInvalid.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'inv-1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hInvalid.clock.now(),
            segments: [{ type: 'text', text: 'mio 帮看下' }],
          }),
        });
        await hInvalid.manager.waitForAllIdle();
        expect(hInvalid.getResponderCalls()).toBe(0);
        expect(hInvalid.sends).toHaveLength(0);

        // Call 2: judge returns strong respond_now -> Responder called -> Responder chooses stay_silent -> 0 sends!
        hInvalid.setAskQuestionNext(false);
        await hInvalid.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'inv-2',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hInvalid.clock.now() + 1_000,
            segments: [{ type: 'text', text: 'mio 帮看下' }],
          }),
        });
        await hInvalid.manager.waitForAllIdle();
        expect(hInvalid.getResponderCalls()).toBe(1);
        expect(hInvalid.sends).toHaveLength(0);
      } finally {
        await hInvalid.cleanup();
      }

      // Budget exhaustion blocks semantic judge while preserving direct mention reserve
      const hBudget = await setupM72({
        semanticEnabled: true,
        debounceMs: 0,
        dailyBudgetTokens: 1_000,
        reservedForMentionsRatio: 0.3, // non-mention limit = 700
      });
      try {
        const res = await hBudget.budgetLedger.reserveForAttempt({
          platform: 'sim',
          groupId: 'g-alpha',
          isMention: false,
          estimatedInputTokens: 400,
          maxOutputTokens: 100,
        });
        expect(res.allowed).toBe(true);
        if (res.allowed) {
          await hBudget.budgetLedger.settleWithUsage(res.reservation, {
            inputTokens: 650,
            outputTokens: 60,
            totalTokens: 710,
          });
        }
        await hBudget.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'bud-nonmention',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hBudget.clock.now(),
            segments: [{ type: 'text', text: 'mio 帮看下' }],
          }),
        });
        await hBudget.manager.waitForAllIdle();
        expect(hBudget.judgeRequests).toHaveLength(0);
        expect(hBudget.getResponderCalls()).toBe(0);

        // Direct @mio still works via reservedForMentionsRatio!
        await hBudget.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'bud-mention',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hBudget.clock.now() + 100,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '你在吗' },
            ],
          }),
        });
        await hBudget.manager.waitForAllIdle();
        expect(hBudget.getResponderCalls()).toBe(1);
        expect(hBudget.sends).toHaveLength(1);
      } finally {
        await hBudget.cleanup();
      }
    }

    // 6) Works with conversationContinuation=false & semanticJudgment=true, and drains weak candidate arriving mid-active-turn
    {
      const hOnly = await setupM72({
        continuationEnabled: false,
        semanticEnabled: true,
        debounceMs: 0,
        onJudgeRequest: (req) => {
          const prompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const pending = prompt
            .split('\n')
            .filter((l) => l.includes('[待判]'))
            .join('\n');
          if (pending.includes('Mac')) {
            const ref = findCandidateRefByText(prompt, 'Mac');
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'bot_thread_continuation',
                evidenceStrength: 'strong',
                intent: 'answer_question',
                decision: 'respond_now',
                targetMessageRef: ref,
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            };
          }
          return {
            text: JSON.stringify({
              target: 'other_member',
              topicRelation: 'unrelated',
              evidenceStrength: 'none',
              intent: 'chitchat',
              decision: 'silent',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      });
      try {
        await hOnly.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'only-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hOnly.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await hOnly.manager.waitForAllIdle();
        expect(hOnly.speakGate.getContinuationSnapshot('sim', 'g-alpha').openThreads).toHaveLength(
          0,
        );

        // Unrelated Bob chatter does NOT invoke judge
        await hOnly.clock.advanceBy(5_000);
        await hOnly.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'only-bob-noise',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: hOnly.clock.now(),
            segments: [{ type: 'text', text: '今晚吃火锅' }],
          }),
        });
        await hOnly.manager.waitForAllIdle();
        expect(hOnly.judgeRequests).toHaveLength(0);

        // 20s later Alice sends 1-word "Mac" -> caught via recentBotQuestionTargetUserIds -> judged & answered!
        await hOnly.clock.advanceBy(15_000);
        await hOnly.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'only-a1',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hOnly.clock.now(),
            segments: [{ type: 'text', text: 'Mac' }],
          }),
        });
        await hOnly.manager.waitForAllIdle();
        expect(hOnly.judgeRequests).toHaveLength(1);
        expect(hOnly.getResponderCalls()).toBe(2);
        expect(hOnly.sends).toHaveLength(2);
      } finally {
        await hOnly.cleanup();
      }
    }
  });

  it('b41.106.2 (M7-2 repair): queues non-mention semantic candidates arriving during in-flight semantic judgment without dropping, duplicating, or breaking preemption/recall/edit', async () => {
    const findCandidateRefByText = (userPrompt: string, snippet: string): string => {
      const lines = userPrompt.split('\n');
      for (const line of lines) {
        if (line.includes('[待判]') && line.includes(snippet)) {
          const m = /\[(m\d+)\s/.exec(line);
          if (m?.[1] !== undefined) {
            return m[1];
          }
        }
      }
      const fallback = /当前待判消息代号:\s*(m\d+)/.exec(userPrompt);
      return fallback?.[1] ?? 'm1';
    };

    const setupRepair = async (opts: {
      readonly continuationEnabled: boolean;
      readonly debounceMs: number;
      readonly onJudgeRequest: (
        req: LlmChatRequest,
        callIndex: number,
      ) => Promise<LlmChatResponse> | LlmChatResponse;
      readonly gateRandom?: number;
      readonly mentionQuotaPerUser?: number;
      readonly getMessageHook?: (msgId: string) => Promise<void>;
    }) => {
      const clock = new ManualClock(BASE_TIME);
      const rawStore = await SqliteStore.open({ path: ':memory:' });
      const store: Store = opts.getMessageHook
        ? {
            ...rawStore,
            insertMessage: rawStore.insertMessage.bind(rawStore),
            recallMessage: rawStore.recallMessage.bind(rawStore),
            updateMessage: rawStore.updateMessage.bind(rawStore),
            recentMessages: rawStore.recentMessages.bind(rawStore),
            searchText: rawStore.searchText.bind(rawStore),
            upsertMedia: rawStore.upsertMedia.bind(rawStore),
            getMedia: rawStore.getMedia.bind(rawStore),
            getBudgetUsage: rawStore.getBudgetUsage.bind(rawStore),
            getBudgetDaySummary: rawStore.getBudgetDaySummary.bind(rawStore),
            reserveBudget: rawStore.reserveBudget.bind(rawStore),
            settleBudget: rawStore.settleBudget.bind(rawStore),
            reconcileStaleBudgetReservations:
              rawStore.reconcileStaleBudgetReservations.bind(rawStore),
            close: rawStore.close.bind(rawStore),
            getMessage: async (params) => {
              await opts.getMessageHook!(params.messageId);
              return rawStore.getMessage(params);
            },
          }
        : rawStore;
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        mentionDebounceMs: 0,
        maxBotMessagesPerMinute: 20,
        cooldownMs: 30_000,
        cooldownProbabilityFactor: 0.2,
        mentionQuota: {
          ...defaults.mentionQuota,
          perUser: opts.mentionQuotaPerUser ?? defaults.mentionQuota.perUser,
        },
        conversationContinuation: {
          ...defaults.conversationContinuation,
          enabled: opts.continuationEnabled,
          ttlMs: 120_000,
        },
        semanticJudgment: {
          ...defaults.semanticJudgment,
          enabled: true,
          recentBotWindowMs: 120_000,
          timeoutMs: 10_000,
          maxCallsPerMinute: 12,
        },
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: opts.debounceMs,
            maxCoalesceMs: opts.debounceMs * 3,
          },
        },
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        atProbabilityWhenMentioned: 1,
        replyProbabilityWhenMentioned: 1,
      };
      const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
      const logs: SessionLogEntry[] = [];
      const judgeRequests: LlmChatRequest[] = [];
      const responderInputs: RespondTurnInput[] = [];
      let askQuestionNext = true;
      let responderCalls = 0;

      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot-mio',
        onEvent: () => () => undefined,
        sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
          sends.push({ groupId, message });
          return Promise.resolve({ messageId: `rep-sent-${sends.length}` });
        },
      };
      const budgetLedger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      });
      const gateClient: LlmClient = {
        provider: 'fake-gate',
        kind: 'openai',
        model: 'gate-mini',
        chat: async (req): Promise<LlmChatResponse> => {
          judgeRequests.push(req);
          return await opts.onJudgeRequest(req, judgeRequests.length);
        },
      };
      const semanticJudge = new SemanticJudge({
        config: behavior.semanticJudgment,
        llmClient: gateClient,
        budgetLedger,
        clock,
      });
      const speakGate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-alpha'],
        clock,
        store,
        random: () => opts.gateRandom ?? 0.99,
      });
      const scheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });
      const manager = new GroupSessionManager({
        adapter,
        botNickname: 'mio',
        store,
        speakGate,
        semanticJudge,
        budgetLedger,
        responder: {
          respond: (req): Promise<ResponderTurnResult> => {
            responderInputs.push(req);
            responderCalls += 1;
            if (askQuestionNext) {
              askQuestionNext = false;
              const qItem = markResolvedReplyTarget(
                {
                  text: '用的什么系统？',
                  atUserId: req.triggerMessage.sender.userId,
                  replyToMessageId: req.triggerMessage.messageId,
                },
                req.triggerMessage.messageId,
              ) as ValidatedReplyItem;
              return Promise.resolve({
                outcome: 'send_messages',
                firstOutcome: 'send_messages',
                finalOutcome: 'send_messages',
                retried: false,
                protocolMode: 'tools',
                messages: [qItem],
                llmCalled: true,
              });
            }
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: `已处理:${req.triggerMessage.messageId}` }],
              intent: 'agreement',
              llmCalled: true,
            });
          },
        },
        sendScheduler: scheduler,
        behavior,
        humanize,
        allowedGroups: ['g-alpha'],
        clock,
        random: () => 0.99,
        onLog: (entry) => logs.push(entry),
      });

      return {
        clock,
        rawStore,
        speakGate,
        manager,
        sends,
        logs,
        judgeRequests,
        responderInputs,
        getResponderCalls: () => responderCalls,
        cleanup: async () => {
          await manager.stop();
          scheduler.stop();
          await rawStore.close();
        },
      };
    };

    // A) Semantic-only mode (conversationContinuation=false, debounceMs=0) & combined mode (conversationContinuation=true, debounceMs=2000):
    //    Bot asks Alice system -> Bob "这个怎么弄？" starts suspended judgment -> Alice plain-text "Mac，重启也没用" arrives mid-judgment ->
    //    Bob judged silent -> Alice MUST get exactly 1 subsequent judgment pointing to Alice -> reaches Responder & sends main reply!
    for (const mode of [
      { continuationEnabled: false, debounceMs: 0 },
      { continuationEnabled: true, debounceMs: 2_000 },
    ] as const) {
      const bobJudge = Promise.withResolvers<LlmChatResponse>();
      let inFlightCount = 0;
      let maxConcurrentJudges = 0;
      const h = await setupRepair({
        continuationEnabled: mode.continuationEnabled,
        debounceMs: mode.debounceMs,
        onJudgeRequest: async (req, callIndex) => {
          inFlightCount += 1;
          maxConcurrentJudges = Math.max(maxConcurrentJudges, inFlightCount);
          try {
            if (callIndex === 1) {
              return await bobJudge.promise;
            }
            const prompt =
              typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
            const ref = findCandidateRefByText(prompt, '重启也没用');
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'bot_thread_continuation',
                evidenceStrength: 'strong',
                intent: 'answer_question',
                decision: 'respond_now',
                targetMessageRef: ref,
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
            };
          } finally {
            inFlightCount -= 1;
          }
        },
      });

      try {
        // 1) Alice @mio -> bot asks "用的什么系统？"
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rep-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: h.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '我程序打不开' },
            ],
          }),
        });
        await h.clock.advanceBy(20);
        await h.manager.waitForAllIdle();
        expect(h.getResponderCalls()).toBe(1);
        expect(h.sends).toHaveLength(1);

        // 2) Bob sends "这个怎么弄？" -> triggers semantic judgment #1 (held pending)
        await h.clock.advanceBy(5_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rep-bob-1',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '这个怎么弄？' }],
          }),
        });
        if (mode.debounceMs > 0) {
          await h.clock.advanceBy(mode.debounceMs);
        }
        await h.clock.flush();
        expect(h.judgeRequests).toHaveLength(1);
        expect(h.manager.getSession('g-alpha')?.getState()).toBe('thinking');

        // 3) While Bob's judgment #1 is pending, Alice replies plain text "Mac，重启也没用" (plus duplicate push & unrelated chatter)
        await h.clock.advanceBy(1_000);
        const aliceAns = makeMessage({
          groupId: 'g-alpha',
          messageId: 'rep-alice-ans',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: h.clock.now(),
          segments: [{ type: 'text', text: 'Mac，重启也没用' }],
        });
        await h.manager.handleEvent({ type: 'message.created', message: aliceAns });
        // Duplicate delivery and unrelated Charlie chatter must NOT trigger extra judgment
        await h.manager.handleEvent({ type: 'message.created', message: aliceAns });
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rep-charlie-noise',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: h.clock.now() + 100,
            segments: [{ type: 'text', text: '今晚吃火锅' }],
          }),
        });
        await h.clock.flush();
        // Never open a second concurrent judgment!
        expect(h.judgeRequests).toHaveLength(1);
        expect(maxConcurrentJudges).toBe(1);

        // 4) Resolve Bob's judgment as silent -> drains Alice's queued candidate -> exactly 1 subsequent judgment -> reaches Responder!
        bobJudge.resolve({
          text: JSON.stringify({
            target: 'other_member',
            topicRelation: 'unrelated',
            evidenceStrength: 'none',
            intent: 'chitchat',
            decision: 'silent',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        });
        await h.clock.flush();
        if (mode.debounceMs > 0) {
          await h.clock.advanceBy(mode.debounceMs);
        }
        await h.clock.advanceBy(50);
        await h.manager.waitForAllIdle();

        expect(maxConcurrentJudges).toBe(1);
        expect(h.judgeRequests).toHaveLength(2);
        const secondUserPrompt =
          typeof h.judgeRequests[1]?.messages[0]?.content === 'string'
            ? h.judgeRequests[1].messages[0].content
            : '';
        expect(secondUserPrompt).toContain('[待判]');
        expect(secondUserPrompt).toContain('Mac，重启也没用');
        expect(secondUserPrompt).not.toContain('rep-alice-ans');

        expect(h.getResponderCalls()).toBe(2);
        expect(h.responderInputs[1]?.triggerMessage.messageId).toBe('rep-alice-ans');
        expect(h.responderInputs[1]?.triggerMessage.sender.userId).toBe('u-alice');
        expect(h.responderInputs[1]?.isDirectMention).toBe(false);
        expect(h.sends).toHaveLength(2);
        expect(h.sends[1]?.message.segments).toContainEqual({
          type: 'text',
          text: '已处理:rep-alice-ans',
        });

        // Follow-up unrelated message causes no duplicate judgment of Alice
        await h.clock.advanceBy(5_000);
        await h.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rep-after-noise',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: h.clock.now(),
            segments: [{ type: 'text', text: '天气真好' }],
          }),
        });
        if (mode.debounceMs > 0) {
          await h.clock.advanceBy(mode.debounceMs);
        }
        await h.manager.waitForAllIdle();
        expect(h.judgeRequests).toHaveLength(2);
        expect(h.getResponderCalls()).toBe(2);
      } finally {
        bobJudge.resolve({
          text: '{"target":"other_member","topicRelation":"unrelated","evidenceStrength":"none","intent":"chitchat","decision":"silent"}',
          toolCalls: [],
          stopReason: 'stop',
        });
        await h.cleanup();
      }
    }

    // B) Preemption + edit/recall protections do not regress while Alice's candidate is queued during Bob's in-flight judgment:
    //    B1: Direct mention preempts Bob's judgment (even if mention is quota-skipped!) and still drains Alice's candidate
    {
      const bobJudge = Promise.withResolvers<LlmChatResponse>();
      const hPre = await setupRepair({
        continuationEnabled: false,
        debounceMs: 0,
        mentionQuotaPerUser: 1,
        onJudgeRequest: async (req, callIndex) => {
          if (callIndex === 1) {
            return await bobJudge.promise;
          }
          const prompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const ref = findCandidateRefByText(prompt, '重启也没用');
          return {
            text: JSON.stringify({
              target: 'me',
              topicRelation: 'bot_thread_continuation',
              evidenceStrength: 'strong',
              intent: 'answer_question',
              decision: 'respond_now',
              targetMessageRef: ref,
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      });
      try {
        // Use up u-charlie's 1/min mentionQuota first
        await hPre.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'pre-c0',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: hPre.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '先问个事' },
            ],
          }),
        });
        await hPre.manager.waitForAllIdle();
        expect(hPre.getResponderCalls()).toBe(1);

        // Bob triggers judgment #1 (pending)
        await hPre.clock.advanceBy(2_000);
        await hPre.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'pre-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: hPre.clock.now(),
            segments: [{ type: 'text', text: '这个怎么弄？' }],
          }),
        });
        await hPre.clock.flush();
        expect(hPre.judgeRequests).toHaveLength(1);

        // Alice answers during Bob's pending judgment -> queued
        await hPre.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'pre-alice',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hPre.clock.now() + 100,
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });

        // Charlie sends @mio (exceeds quota -> skipped after preempting Bob's judgment) -> Alice's queued candidate MUST still drain!
        await hPre.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'pre-c1-quota-skip',
            sender: { userId: 'u-charlie', nickname: '丙' },
            timestamp: hPre.clock.now() + 200,
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '再问一次' },
            ],
          }),
        });
        await hPre.clock.flush();
        await hPre.manager.waitForAllIdle();
        expect(hPre.judgeRequests).toHaveLength(2);
        expect(hPre.getResponderCalls()).toBe(2);
        expect(hPre.responderInputs[1]?.triggerMessage.messageId).toBe('pre-alice');
      } finally {
        bobJudge.resolve({
          text: '{"target":"other_member","topicRelation":"unrelated","evidenceStrength":"none","intent":"chitchat","decision":"silent"}',
          toolCalls: [],
          stopReason: 'stop',
        });
        await hPre.cleanup();
      }
    }

    //    B2: Recall of queued Alice message cancels her judgment; edit of Bob's active message aborts Bob and drains Alice;
    //        edit of queued Alice message to @other drops her after drain.
    {
      const bobJudge = Promise.withResolvers<LlmChatResponse>();
      const hEdit = await setupRepair({
        continuationEnabled: false,
        debounceMs: 0,
        gateRandom: 0.01,
        onJudgeRequest: async (req, callIndex) => {
          if (callIndex === 1) {
            return await bobJudge.promise;
          }
          const prompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const ref = findCandidateRefByText(prompt, '重启也没用');
          return {
            text: JSON.stringify({
              target: 'me',
              topicRelation: 'bot_thread_continuation',
              evidenceStrength: 'strong',
              intent: 'answer_question',
              decision: 'respond_now',
              targetMessageRef: ref,
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      });
      try {
        await hEdit.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'ed-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hEdit.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '程序打不开' },
            ],
          }),
        });
        await hEdit.manager.waitForAllIdle();

        await hEdit.clock.advanceBy(2_000);
        await hEdit.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'ed-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: hEdit.clock.now(),
            segments: [{ type: 'text', text: '这个怎么弄？' }],
          }),
        });
        await hEdit.clock.flush();
        expect(hEdit.judgeRequests).toHaveLength(1);

        // Enqueue Alice #1 (recalled before drain), Alice #2 (edited to @other before drain), Alice #3 (valid)
        await hEdit.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'ed-alice-recalled',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hEdit.clock.now() + 100,
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });
        await hEdit.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'ed-alice-edited-at-other',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hEdit.clock.now() + 150,
            segments: [{ type: 'text', text: 'Windows 也没用' }],
          }),
        });
        await hEdit.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'ed-alice-valid',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hEdit.clock.now() + 200,
            segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          }),
        });

        // Recall Alice #1, edit Alice #2 to @bob
        await hEdit.manager.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-alpha',
          messageId: 'ed-alice-recalled',
          timestamp: hEdit.clock.now() + 250,
        });
        await hEdit.manager.handleEvent({
          type: 'message.updated',
          platform: 'sim',
          groupId: 'g-alpha',
          messageId: 'ed-alice-edited-at-other',
          segments: [
            { type: 'at', userId: 'u-bob', name: '乙' },
            { type: 'text', text: '你来看下' },
          ],
          revision: 2,
          timestamp: hEdit.clock.now() + 260,
        });

        // Edit Bob's active message -> aborts Bob's pending judgment and MUST still drain Alice #3 cleanly!
        await hEdit.manager.handleEvent({
          type: 'message.updated',
          platform: 'sim',
          groupId: 'g-alpha',
          messageId: 'ed-bob',
          segments: [{ type: 'text', text: '没事我弄好了' }],
          revision: 2,
          timestamp: hEdit.clock.now() + 300,
        });
        await hEdit.clock.flush();
        await hEdit.manager.waitForAllIdle();

        expect(hEdit.judgeRequests).toHaveLength(2);
        expect(hEdit.getResponderCalls()).toBe(2);
        expect(hEdit.responderInputs[1]?.triggerMessage.messageId).toBe('ed-alice-valid');
      } finally {
        bobJudge.resolve({
          text: '{"target":"other_member","topicRelation":"unrelated","evidenceStrength":"none","intent":"chitchat","decision":"silent"}',
          toolCalls: [],
          stopReason: 'stop',
        });
        await hEdit.cleanup();
      }
    }

    //    B3: Bob's active message recalled while onInboundDuringSemanticJudgment is awaiting detectAddressing for Alice ->
    //        Alice's message is still evaluated cleanly without being dropped!
    {
      const bobJudge = Promise.withResolvers<LlmChatResponse>();
      const addressingLookupGate = Promise.withResolvers<void>();
      const addressingLookupEntered = Promise.withResolvers<void>();
      let hookArmed = false;
      const hRecallMid = await setupRepair({
        continuationEnabled: false,
        debounceMs: 0,
        getMessageHook: async (msgId) => {
          if (hookArmed && msgId === 'rm-bob') {
            addressingLookupEntered.resolve();
            await addressingLookupGate.promise;
          }
        },
        onJudgeRequest: async (req, callIndex) => {
          if (callIndex === 1) {
            return await bobJudge.promise;
          }
          const prompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const ref = findCandidateRefByText(prompt, '机器人那个怎么弄');
          return {
            text: JSON.stringify({
              target: 'me',
              topicRelation: 'bot_topic_followup',
              evidenceStrength: 'strong',
              intent: 'seek_help',
              decision: 'respond_now',
              targetMessageRef: ref,
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      });
      try {
        await hRecallMid.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rm-a0',
            sender: { userId: 'u-alice', nickname: '甲' },
            timestamp: hRecallMid.clock.now(),
            segments: [
              { type: 'at', userId: 'bot-mio', name: 'mio' },
              { type: 'text', text: '打不开程序' },
            ],
          }),
        });
        await hRecallMid.manager.waitForAllIdle();

        await hRecallMid.clock.advanceBy(2_000);
        await hRecallMid.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rm-bob',
            sender: { userId: 'u-bob', nickname: '乙' },
            timestamp: hRecallMid.clock.now(),
            segments: [{ type: 'text', text: '这个怎么弄？' }],
          }),
        });
        await hRecallMid.clock.flush();
        expect(hRecallMid.judgeRequests).toHaveLength(1);

        // Arm hook so detectAddressing on rm-alice-quoted-bob pauses on store.getMessage('rm-bob')
        hookArmed = true;
        const inboundPromise = hRecallMid.manager.handleEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: 'g-alpha',
            messageId: 'rm-alice-quoted-bob',
            sender: { userId: 'u-alice', nickname: '甲' },
            replyToMessageId: 'rm-bob',
            timestamp: hRecallMid.clock.now() + 100,
            segments: [
              { type: 'reply', messageId: 'rm-bob' },
              { type: 'text', text: '机器人那个怎么弄？' },
            ],
          }),
        });
        await addressingLookupEntered.promise;

        // Synchronously preempt/abort Bob's judgment via recall while detectAddressing is awaiting!
        const recallPromise = hRecallMid.manager.handleEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'g-alpha',
          messageId: 'rm-bob',
          timestamp: hRecallMid.clock.now() + 150,
        });
        hookArmed = false;
        addressingLookupGate.resolve();
        await inboundPromise;
        await recallPromise;
        await hRecallMid.clock.flush();
        await hRecallMid.manager.waitForAllIdle();

        expect(hRecallMid.judgeRequests).toHaveLength(2);
        expect(
          hRecallMid.logs.some(
            (l) =>
              l.kind === 'gate_decision' &&
              l.data?.['reason'] === 'semantic_unreliable_evidence' &&
              l.data?.['triggerMessageId'] === 'rm-alice-quoted-bob',
          ),
        ).toBe(true);
        expect(hRecallMid.getResponderCalls()).toBe(1);
      } finally {
        addressingLookupGate.resolve();
        bobJudge.resolve({
          text: '{"target":"other_member","topicRelation":"unrelated","evidenceStrength":"none","intent":"chitchat","decision":"silent"}',
          toolCalls: [],
          stopReason: 'stop',
        });
        await hRecallMid.cleanup();
      }
    }
  });
});

describe('b41.106.3 (M7-3 dynamicTiming & pre-send re-eval)', () => {
  const setupM73 = async (opts: {
    readonly dynamicEnabled: boolean;
    readonly semanticEnabled?: boolean;
    readonly continuationEnabled?: boolean;
    readonly gateRandom?: number;
    readonly typingDelayMs?: number;
    readonly groupPerMinute?: number;
    readonly dailyMaxMessages?: number;
    readonly dailyTokens?: number;
    readonly reservedForMentionsRatio?: number;
    readonly replanNewMessageThreshold?: number;
    readonly dynamicOverrides?: Partial<BehaviorConfig['dynamicTiming']>;
    readonly platform?: 'sim' | 'qqbot';
    readonly allowSend?: boolean;
    readonly passiveMaxUses?: number;
    readonly onGateLlmRequest?: (
      req: LlmChatRequest,
      callIndex: number,
    ) => Promise<LlmChatResponse> | LlmChatResponse;
    readonly onRespond: (
      req: RespondTurnInput,
      callIndex: number,
    ) => Promise<ResponderTurnResult> | ResponderTurnResult;
  }) => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['mio'],
      mentionDebounceMs: 800,
      cooldownMs: 30_000,
      cooldownProbabilityFactor: 0.2,
      maxBotMessagesPerMinute: 20,
      replanNewMessageThreshold: opts.replanNewMessageThreshold ?? 3,
      conversationContinuation: {
        ...defaults.conversationContinuation,
        enabled: opts.continuationEnabled ?? true,
        ttlMs: 120_000,
      },
      semanticJudgment: {
        ...defaults.semanticJudgment,
        enabled: opts.semanticEnabled ?? true,
        recentBotWindowMs: 120_000,
        timeoutMs: 5_000,
        maxCallsPerMinute: 20,
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: opts.dynamicEnabled,
        directMentionWaitMs: 500,
        followUpWaitMs: 1_200,
        fragmentWaitMs: 2_500,
        questionWaitMs: 4_000,
        ambientWaitMs: 6_000,
        semanticWaitMs: 2_000,
        maxTopicCoalesceMs: 5_000,
        maxSemanticWaitsPerTopic: 2,
        ...opts.dynamicOverrides,
      },
    };
    const delay = opts.typingDelayMs ?? 0;
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: delay,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: delay,
      atProbabilityWhenMentioned: 1,
      replyProbabilityWhenMentioned: 1,
    };
    const platform = opts.platform ?? 'sim';
    const sends: Array<{ groupId: string; message: OutgoingMessage; atMs: number }> = [];
    const logs: SessionLogEntry[] = [];
    const gateRequests: LlmChatRequest[] = [];
    const responderInputs: RespondTurnInput[] = [];
    const passiveUses = new Map<string, number>();

    const adapter = {
      platform,
      selfUserId: 'bot-mio',
      onEvent: () => () => undefined,
      getSendPolicy: (groupId: string, ctx?: SendPolicyQueryContext): SendPolicy => {
        if (platform === 'qqbot') {
          const tokenId = ctx?.passiveToken;
          const maxUses = opts.passiveMaxUses ?? 5;
          const used = tokenId !== undefined ? (passiveUses.get(tokenId) ?? 0) : 0;
          return {
            mode: 'passive-only',
            passiveToken:
              tokenId !== undefined
                ? {
                    token: tokenId,
                    expiresAt: BASE_TIME + 3_600_000,
                    remainingUses: Math.max(0, maxUses - used),
                  }
                : null,
          };
        }
        void groupId;
        return { mode: 'free' };
      },
      sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
        if (platform === 'qqbot' && opts.allowSend === false) {
          return Promise.reject(
            new RejectedError({
              reason: 'capability_unsupported',
              retryable: false,
              message: 'read-only',
            }),
          );
        }
        if (message.passiveToken !== undefined) {
          passiveUses.set(message.passiveToken, (passiveUses.get(message.passiveToken) ?? 0) + 1);
        }
        sends.push({ groupId, message, atMs: clock.now() });
        return Promise.resolve({
          messageId: `m73-sent-${sends.length}`,
          timestamp: clock.now(),
        });
      },
    };

    const budgetLedger = new BudgetLedger({
      config: {
        ...createDefaultBudgetConfig(),
        dailyTokens: opts.dailyTokens ?? 5_000_000,
        reservedForMentionsRatio: opts.reservedForMentionsRatio ?? 0.2,
      },
      store,
      clock,
    });
    const gateClient: LlmClient = {
      provider: 'fake-gate',
      kind: 'openai',
      model: 'gate-mini',
      chat: async (req): Promise<LlmChatResponse> => {
        gateRequests.push(req);
        if (opts.onGateLlmRequest !== undefined) {
          return await opts.onGateLlmRequest(req, gateRequests.length);
        }
        return {
          text: '{"target":"other_member","topicRelation":"unrelated","evidenceStrength":"none","intent":"chitchat","decision":"silent"}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      },
    };
    const semanticJudge = new SemanticJudge({
      config: behavior.semanticJudgment,
      llmClient: gateClient,
      budgetLedger,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'bot-mio',
      behavior,
      allowedGroups: ['g-1', 'g-2'],
      clock,
      store,
      random: () => opts.gateRandom ?? 0.99,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: {
        ...createDefaultSendConfig(),
        accountPerMinute: 100,
        groupPerMinute: opts.groupPerMinute ?? 100,
        dailyMaxMessages: opts.dailyMaxMessages ?? 4096,
      },
    });
    const manager = new GroupSessionManager({
      adapter,
      botNickname: 'mio',
      store,
      speakGate,
      semanticJudge,
      budgetLedger,
      responder: {
        respond: async (req) => {
          responderInputs.push(req);
          return await opts.onRespond(req, responderInputs.length);
        },
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      allowedGroups: ['g-1', 'g-2'],
      clock,
      random: () => 0.99,
      onLog: (entry) => logs.push(entry),
    });

    return {
      clock,
      store,
      speakGate,
      budgetLedger,
      scheduler,
      manager,
      sends,
      logs,
      gateRequests,
      responderInputs,
      cleanup: async () => {
        await manager.stop();
        scheduler.stop();
        await store.close();
      },
    };
  };

  it('1) default OFF (dynamicTiming.enabled=false) preserves M7-2 wait=skip and legacy single window', async () => {
    const hOff = await setupM73({
      dynamicEnabled: false,
      semanticEnabled: true,
      dynamicOverrides: { directMentionWaitMs: 100, followUpWaitMs: 200 },
      onGateLlmRequest: () => ({
        text: JSON.stringify({
          target: 'me',
          topicRelation: 'bot_topic_followup',
          evidenceStrength: 'weak',
          intent: 'clarification',
          decision: 'wait',
          targetMessageRef: 'm2',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
      }),
      onRespond: (req) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [
          markResolvedReplyTarget(
            { text: '用的什么系统？', atUserId: req.triggerMessage.sender.userId },
            req.triggerMessage.messageId,
          ),
        ],
        llmCalled: true,
      }),
    });
    try {
      await hOff.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'off-a0',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hOff.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '打不开程序' },
          ],
        }),
      });
      // Legacy mentionDebounceMs=800ms (NOT dynamicTiming.directMentionWaitMs=100ms)
      await hOff.clock.advanceBy(200);
      expect(hOff.sends).toHaveLength(0);
      await hOff.clock.advanceBy(650);
      await hOff.manager.waitForAllIdle();
      expect(hOff.sends).toHaveLength(1);

      // Weak candidate returns wait -> under enabled=false it skips immediately (no wait loop)
      await hOff.clock.advanceBy(2_000);
      await hOff.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'off-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hOff.clock.now(),
          segments: [{ type: 'text', text: '我刚才' }],
        }),
      });
      await hOff.clock.advanceBy(5_000);
      await hOff.manager.waitForAllIdle();
      expect(hOff.gateRequests).toHaveLength(1);
      expect(hOff.responderInputs).toHaveLength(1);
      expect(hOff.sends).toHaveLength(1);
    } finally {
      await hOff.cleanup();
    }
  });

  it('2) differentiates topic scenarios and keeps unrelated topics from extending or preempting windows', async () => {
    const hTopic = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: false,
      gateRandom: 0.99,
      onRespond: (req, idx) => {
        if (idx === 1) {
          return {
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [
              markResolvedReplyTarget(
                {
                  text: '用的什么系统？',
                  atUserId: 'u-alice',
                  replyToMessageId: req.triggerMessage.messageId,
                },
                req.triggerMessage.messageId,
              ) as ValidatedReplyItem,
            ],
            llmCalled: true,
          };
        }
        return {
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: `回复:${req.triggerMessage.messageId}` }],
          llmCalled: true,
        };
      },
    });
    try {
      // Bot asks Alice
      await hTopic.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'ct-a0',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hTopic.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '打不开工具' },
          ],
        }),
      });
      await hTopic.clock.advanceBy(500);
      await hTopic.manager.waitForAllIdle();
      expect(hTopic.sends).toHaveLength(1);

      // t0: Bob starts ambient chatter (6000ms wait)
      await hTopic.clock.advanceBy(5_000);
      const t0 = hTopic.clock.now();
      await hTopic.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'ct-bob-1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: t0,
          segments: [{ type: 'text', text: '今天天气不错' }],
        }),
      });
      await hTopic.clock.flush();

      // t0+300: Alice replies to bot's question (followUpWaitMs=1200 -> flush at t0+1500)
      await hTopic.clock.advanceBy(300);
      await hTopic.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'ct-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          replyToMessageId: hTopic.sends[0] ? 'm73-sent-1' : 'ct-a0',
          timestamp: hTopic.clock.now(),
          segments: [
            { type: 'reply', messageId: 'm73-sent-1' },
            { type: 'text', text: 'Mac，重启也没用' },
          ],
        }),
      });
      await hTopic.clock.flush();

      // t0+500: Charlie posts unrelated topic (human question 4000ms) -> MUST NOT extend or overwrite Alice!
      await hTopic.clock.advanceBy(200);
      await hTopic.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'ct-charlie-q',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: hTopic.clock.now(),
          segments: [{ type: 'text', text: '晚上去哪吃火锅呀？' }],
        }),
      });
      await hTopic.clock.flush();

      // Advance to t0+1500: Alice's followUp MUST have fired WITHOUT waiting for Bob(6000) or Charlie(4500)!
      await hTopic.clock.advanceBy(1_000);
      await hTopic.manager.flushAll();
      expect(hTopic.sends).toHaveLength(2);
      expect(hTopic.responderInputs[1]?.triggerMessage.messageId).toBe('ct-a1');

      // Advance remaining time so Bob & Charlie windows flush cleanly without leaking
      await hTopic.clock.advanceBy(6_000);
      await hTopic.manager.waitForAllIdle();
    } finally {
      await hTopic.cleanup();
    }
  });

  it('3) enforces first-candidate hard deadline across semantic wait/fragments, deduplicates same opportunity, and isolates active turn from unrelated topics', async () => {
    const holdAliceThink = Promise.withResolvers<ResponderTurnResult>();
    let responderStage = 0;
    let gateStage = 0;
    let preSendChecks = 0;
    const hHard = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      continuationEnabled: false,
      typingDelayMs: 400,
      replanNewMessageThreshold: 2,
      dynamicOverrides: {
        fragmentWaitMs: 2_500,
        semanticWaitMs: 2_000,
        maxTopicCoalesceMs: 4_500,
        maxSemanticWaitsPerTopic: 2,
      },
      onGateLlmRequest: (req) => {
        if ((req.system ?? '').includes('发送前复判器')) {
          preSendChecks += 1;
          return {
            text: JSON.stringify({
              status: 'still_valid',
              evidenceStrength: 'none',
              newInfoRelation: 'unrelated',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
          };
        }
        gateStage += 1;
        const content = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
        if (gateStage === 1) {
          // First judgment on fragment 1 -> asks to wait
          expect(content).toContain('我昨天配置了');
          return {
            text: JSON.stringify({
              target: 'me',
              topicRelation: 'new_topic_to_bot',
              evidenceStrength: 'weak',
              intent: 'seek_help',
              decision: 'wait',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
          };
        }
        // Second judgment after wait -> still sees stubborn wait or responds; here test respond_now after fragments hit hard deadline
        const match = /\[(m\d+)\s[^\]]*\][^\n]*一直报错 502/.exec(content);
        return {
          text: JSON.stringify({
            target: 'me',
            topicRelation: 'new_topic_to_bot',
            evidenceStrength: 'strong',
            intent: 'seek_help',
            decision: 'respond_now',
            targetMessageRef: match?.[1] ?? 'm1',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      },
      onRespond: async (req) => {
        responderStage += 1;
        if (responderStage === 1) {
          return await holdAliceThink.promise;
        }
        return {
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: `最终回答:${req.triggerMessage.messageId}` }],
          llmCalled: true,
        };
      },
    });
    try {
      const t0 = hHard.clock.now();
      // First candidate fragment at t0 (ends with '...' -> fragmentWaitMs=2500, hardDeadline=t0+4500)
      await hHard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'hd-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: t0,
          segments: [{ type: 'text', text: 'mio 我昨天配置了...' }],
        }),
      });
      // Unrelated Bob chatter at t0+1000 MUST NOT extend hd-a1's 2500ms flush!
      await hHard.clock.advanceBy(1_000);
      await hHard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'hd-bob-noise',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hHard.clock.now(),
          segments: [{ type: 'text', text: '中午吃啥' }],
        }),
      });
      // At t0+2500 -> hd-a1 flushes -> judge #1 returns wait (schedules wait up to min(t0+4500, t0+2500+2000)=t0+4500)
      await hHard.clock.advanceBy(1_500);
      await hHard.clock.flush();
      expect(gateStage).toBe(1);

      // At t0+3500 Alice sends fragment 2 (fragmentWaitMs=2500 would reach t0+6000, BUT hardDeadline is t0+4500!)
      await hHard.clock.advanceBy(1_000);
      await hHard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'hd-a2',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hHard.clock.now(),
          segments: [{ type: 'text', text: '一直报错 502 怎么解决' }],
        }),
      });
      // Advance ONLY 1000ms to t0+4500 (hard deadline!) -> MUST flush and invoke judge #2 + responder!
      await hHard.clock.advanceBy(1_000);
      await hHard.clock.flush();
      expect(gateStage).toBe(2);
      expect(hHard.responderInputs).toHaveLength(1);

      // While Alice is in thinking, 2 unrelated messages from Bob & Charlie + 1 @mio from Dave arrive:
      // MUST NOT trigger replan or hijack Alice's turn!
      await hHard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'hd-other-1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hHard.clock.now() + 10,
          segments: [{ type: 'text', text: '我点了个外卖' }],
        }),
      });
      await hHard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'hd-other-2',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: hHard.clock.now() + 20,
          segments: [{ type: 'text', text: '我也点好了' }],
        }),
      });
      await hHard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'hd-dave-mention',
          sender: { userId: 'u-dave', nickname: '丁' },
          timestamp: hHard.clock.now() + 30,
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '帮我查个词' },
          ],
        }),
      });
      holdAliceThink.resolve({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: '检查下反向代理端口和上游超时' }],
        llmCalled: true,
      });
      await hHard.clock.advanceBy(1_500);
      await hHard.clock.flush();
      await hHard.clock.advanceBy(5_000);
      await hHard.manager.waitForAllIdle();

      // Alice's reply sent intact (NOT preempted by Dave, NOT replanned by Bob+Charlie), and Dave drained right after!
      expect(gateStage).toBe(2);
      expect(preSendChecks).toBe(1);
      expect(hHard.sends).toHaveLength(2);
      expect(extractPlainText(hHard.sends[0]!.message.segments)).toContain('检查下反向代理');
      expect(hHard.responderInputs[0]?.triggerMessage.messageId).toBe('hd-a2');
      expect(hHard.responderInputs[1]?.triggerMessage.messageId).toBe('hd-dave-mention');
      // Same opportunity (hd-a1 / hd-a2) was answered ONLY ONCE!
      expect(hHard.responderInputs).toHaveLength(2);
    } finally {
      holdAliceThink.resolve({
        outcome: 'stay_silent',
        firstOutcome: 'stay_silent',
        finalOutcome: 'stay_silent',
        retried: false,
        protocolMode: 'tools',
        messages: [],
        llmCalled: true,
      });
      await hHard.cleanup();
    }
  });

  it('4) bounds stubborn semantic wait by maxSemanticWaitsPerTopic and maxTopicCoalesceMs with zero infinite loop', async () => {
    const hStubborn = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      continuationEnabled: false,
      dynamicOverrides: {
        fragmentWaitMs: 500,
        ambientWaitMs: 500,
        semanticWaitMs: 1_000,
        maxTopicCoalesceMs: 3_000,
        maxSemanticWaitsPerTopic: 1,
      },
      onGateLlmRequest: () => ({
        text: JSON.stringify({
          target: 'me',
          topicRelation: 'new_topic_to_bot',
          evidenceStrength: 'weak',
          intent: 'clarification',
          decision: 'wait',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
      }),
      onRespond: () => ({
        outcome: 'stay_silent',
        firstOutcome: 'stay_silent',
        finalOutcome: 'stay_silent',
        retried: false,
        protocolMode: 'tools',
        messages: [],
        llmCalled: true,
      }),
    });
    try {
      await hStubborn.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'sw-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hStubborn.clock.now(),
          segments: [{ type: 'text', text: 'mio 那个...' }],
        }),
      });
      await hStubborn.clock.advanceBy(10_000);
      await hStubborn.manager.waitForAllIdle();
      // Bounded: initial judgment + at most 1 post-wait resolution = <= 2 judge calls, 0 infinite loop, 0 sends
      expect(hStubborn.gateRequests.length).toBeLessThanOrEqual(2);
      expect(hStubborn.sends).toHaveLength(0);
    } finally {
      await hStubborn.cleanup();
    }
  });

  it('5) re-evaluates same-topic answers during thinking, typing, and SendScheduler queue, with bounded 1-time correction replan', async () => {
    // 5a: Peer answers during thinking -> PreSendJudge returns already_answered -> v1 cancelled (0 sends)
    const holdGen = Promise.withResolvers<ResponderTurnResult>();
    const hGen = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      dynamicOverrides: { directMentionWaitMs: 0 },
      onGateLlmRequest: () => ({
        text: JSON.stringify({
          status: 'already_answered',
          evidenceStrength: 'strong',
          newInfoRelation: 'same_topic',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
      }),
      onRespond: () => holdGen.promise,
    });
    try {
      await hGen.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'pg-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hGen.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: 'Python 怎么新建虚拟环境？' },
          ],
        }),
      });
      await hGen.clock.flush();
      expect(hGen.responderInputs).toHaveLength(1);

      // Bob answers while Responder is generating v1
      await hGen.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'pg-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          replyToMessageId: 'pg-a1',
          timestamp: hGen.clock.now() + 100,
          segments: [
            { type: 'reply', messageId: 'pg-a1' },
            { type: 'text', text: '直接 python -m venv .venv 就行' },
          ],
        }),
      });
      holdGen.resolve({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: '旧回复：用 python -m venv' }],
        llmCalled: true,
      });
      await hGen.clock.advanceBy(1_000);
      await hGen.manager.waitForAllIdle();
      expect(hGen.sends).toHaveLength(0);
      expect(hGen.gateRequests).toHaveLength(1);
      expect(hGen.responderInputs).toHaveLength(1);
    } finally {
      holdGen.resolve({
        outcome: 'stay_silent',
        firstOutcome: 'stay_silent',
        finalOutcome: 'stay_silent',
        retried: false,
        protocolMode: 'tools',
        messages: [],
        llmCalled: true,
      });
      await hGen.cleanup();
    }

    // 5b: Peer answers while queued inside SendScheduler waiting for groupPerMinute=1 quota slot ->
    //     beforeDispatchCheck cancels BEFORE calling adapter.sendGroupMessage!
    const hQueue = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      groupPerMinute: 1,
      typingDelayMs: 0,
      dynamicOverrides: { directMentionWaitMs: 0 },
      onGateLlmRequest: () => ({
        text: JSON.stringify({
          status: 'already_answered',
          evidenceStrength: 'strong',
          newInfoRelation: 'same_topic',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
      }),
      onRespond: (req) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: `回答:${req.triggerMessage.messageId}` }],
        llmCalled: true,
      }),
    });
    try {
      // Turn 1 consumes the 1/min group quota slot at BASE_TIME
      await hQueue.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'pq-seed',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: hQueue.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '先问一嘴' },
          ],
        }),
      });
      await hQueue.clock.flush();
      await hQueue.manager.waitForAllIdle();
      expect(hQueue.sends).toHaveLength(1);

      // Turn 2 starts 35s later (within turnTimeoutMs=45s of minute reset at +60s):
      // Responder generates v1 immediately and submits to SendScheduler,
      // which must WAIT ~25s in queue for groupPerMinute=1 window!
      await hQueue.clock.advanceBy(35_000);
      await hQueue.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'pq-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hQueue.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: 'Node 怎么看版本？' },
          ],
        }),
      });
      await hQueue.clock.flush();
      expect(hQueue.responderInputs).toHaveLength(2);
      expect(hQueue.sends).toHaveLength(1);

      // 10s later, while v1 is queued in SendScheduler, Bob answers Alice in plain text!
      await hQueue.clock.advanceBy(10_000);
      await hQueue.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'pq-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hQueue.clock.now(),
          segments: [{ type: 'text', text: '终端敲 node -v 就行' }],
        }),
      });
      await hQueue.clock.advanceBy(30_000);
      await hQueue.manager.waitForAllIdle();

      // Stale v1 MUST NOT be sent when quota opens!
      expect(hQueue.sends).toHaveLength(1);
      expect(hQueue.gateRequests).toHaveLength(1);
    } finally {
      await hQueue.cleanup();
    }

    // 5c: Peer gives wrong answer during typing -> PreSendJudge returns needs_correction ->
    //     triggers 1 bounded replan with preSendFocus='correction' and sends v2;
    //     if v2 is also superseded during typing, v2 is cancelled (replanCount max 1)!
    let corrGateCount = 0;
    const hCorr = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      typingDelayMs: 500,
      dynamicOverrides: { directMentionWaitMs: 0 },
      onGateLlmRequest: () => {
        corrGateCount += 1;
        if (corrGateCount === 1) {
          return {
            text: JSON.stringify({
              status: 'needs_correction',
              evidenceStrength: 'strong',
              newInfoRelation: 'same_topic',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
          };
        }
        return {
          text: JSON.stringify({
            status: 'already_answered',
            evidenceStrength: 'strong',
            newInfoRelation: 'same_topic',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
        };
      },
      onRespond: (_req, callIdx) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [
          {
            text:
              callIdx === 1
                ? 'v1: 用 lsof -i :8080'
                : 'v2纠错: 不要用 kill -9 乱杀 PID 1，先 lsof -i :8080 看清楚',
          },
        ],
        ...(callIdx > 1 ? { intent: 'correction' as const } : {}),
        llmCalled: true,
      }),
    });
    try {
      await hCorr.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'cor-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hCorr.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '8080端口怎么释放？' },
          ],
        }),
      });
      await hCorr.clock.flush();
      // During v1 typing delay (500ms), Bob gives wrong advice
      await hCorr.clock.advanceBy(200);
      await hCorr.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'cor-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          replyToMessageId: 'cor-a1',
          timestamp: hCorr.clock.now(),
          segments: [
            { type: 'reply', messageId: 'cor-a1' },
            { type: 'text', text: '直接 kill -9 1 就行' },
          ],
        }),
      });
      await hCorr.clock.advanceBy(600);
      await hCorr.manager.waitForAllIdle();
      expect(hCorr.responderInputs).toHaveLength(2);
      expect(hCorr.responderInputs[1]?.preSendFocus).toBe('correction');
      expect(hCorr.sends).toHaveLength(1);
      expect(extractPlainText(hCorr.sends[0]!.message.segments)).toContain('v2纠错');
    } finally {
      await hCorr.cleanup();
    }
  });

  it('6) cancels cleanly on recall, topic closure, and stop during semantic_wait/typing while honoring qqbot read-only and group isolation', async () => {
    const hGuard = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      platform: 'qqbot',
      allowSend: false,
      typingDelayMs: 500,
      dynamicOverrides: { directMentionWaitMs: 0, fragmentWaitMs: 1_000 },
      onGateLlmRequest: () => ({
        text: JSON.stringify({
          target: 'me',
          topicRelation: 'new_topic_to_bot',
          evidenceStrength: 'weak',
          intent: 'seek_help',
          decision: 'wait',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
      }),
      onRespond: (req) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: `reply:${req.triggerMessage.messageId}` }],
        llmCalled: true,
      }),
    });
    try {
      // Recall during semantic_wait cancels waiting window cleanly
      await hGuard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'gd-w1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hGuard.clock.now(),
          segments: [{ type: 'text', text: 'mio 刚才...' }],
        }),
      });
      await hGuard.clock.advanceBy(1_000);
      await hGuard.clock.flush();
      expect(hGuard.gateRequests).toHaveLength(1);

      await hGuard.manager.handleEvent({
        type: 'message.recalled',
        platform: 'qqbot',
        groupId: 'g-1',
        messageId: 'gd-w1',
        timestamp: hGuard.clock.now() + 100,
      });
      await hGuard.clock.advanceBy(5_000);
      await hGuard.manager.waitForAllIdle();
      expect(hGuard.gateRequests).toHaveLength(1);
      expect(hGuard.responderInputs).toHaveLength(0);

      // Explicit topic closure during typing cancels send AND qqbot allowSend=false still blocks even if no closure
      await hGuard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'gd-a2',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hGuard.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '怎么重启服务？' },
          ],
        }),
      });
      await hGuard.clock.flush();
      await hGuard.clock.advanceBy(100);
      await hGuard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'gd-a2-close',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hGuard.clock.now(),
          segments: [{ type: 'text', text: '算了不用了，已经搞定了' }],
        }),
      });
      await hGuard.clock.advanceBy(1_000);
      await hGuard.manager.waitForAllIdle();
      expect(hGuard.sends).toHaveLength(0);

      // Stop during semantic_wait cancels cleanly with zero sends after stop
      await hGuard.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-2',
          messageId: 'gd-g2-w',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hGuard.clock.now(),
          segments: [{ type: 'text', text: 'mio 还有个...' }],
        }),
      });
      await hGuard.clock.advanceBy(1_000);
      await hGuard.manager.stop();
      await hGuard.clock.advanceBy(10_000);
      expect(hGuard.sends).toHaveLength(0);
    } finally {
      await hGuard.cleanup();
    }
  });

  it('7) enforces max-1 replan on v2 invalidation, supports supplement replan, falls back safely on budget exhaustion, and preserves cross-group isolation and dailyMaxMessages', async () => {
    // 7a: needs_supplement replans v1 -> v2, and a further peer answer during v2 typing cancels v2 cleanly (max 1 replan!)
    let gateCalls = 0;
    const hSupp = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      typingDelayMs: 500,
      dynamicOverrides: { directMentionWaitMs: 0 },
      onGateLlmRequest: () => {
        gateCalls += 1;
        return {
          text: JSON.stringify({
            status: 'needs_supplement',
            evidenceStrength: 'strong',
            newInfoRelation: 'same_topic',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      },
      onRespond: (_req, idx) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: idx === 1 ? 'v1' : 'v2补充' }],
        ...(idx > 1 ? { intent: 'supplement' as const } : {}),
        llmCalled: true,
      }),
    });
    try {
      await hSupp.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'sp-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hSupp.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '怎么配置代理？' },
          ],
        }),
      });
      await hSupp.clock.flush();
      // Peer answer during v1 typing -> needs_supplement replans to v2
      await hSupp.clock.advanceBy(200);
      await hSupp.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'sp-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          replyToMessageId: 'sp-a1',
          timestamp: hSupp.clock.now(),
          segments: [
            { type: 'reply', messageId: 'sp-a1' },
            { type: 'text', text: '改配置文件就行' },
          ],
        }),
      });
      await hSupp.clock.flush();
      expect(hSupp.responderInputs).toHaveLength(2);
      expect(hSupp.responderInputs[1]?.preSendFocus).toBe('supplement');

      // Another peer answer during v2 typing -> replan exhausted -> v2 cancelled (0 sends, 0 third responder call!)
      await hSupp.clock.advanceBy(200);
      await hSupp.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'sp-c1',
          sender: { userId: 'u-charlie', nickname: '丙' },
          replyToMessageId: 'sp-a1',
          timestamp: hSupp.clock.now(),
          segments: [
            { type: 'reply', messageId: 'sp-a1' },
            { type: 'text', text: '加上端口和重启命令就全了' },
          ],
        }),
      });
      await hSupp.clock.advanceBy(1_000);
      await hSupp.manager.waitForAllIdle();
      expect(gateCalls).toBe(2);
      expect(hSupp.responderInputs).toHaveLength(2);
      expect(hSupp.sends).toHaveLength(0);
    } finally {
      await hSupp.cleanup();
    }

    // 7b: Non-mention budget exhaustion skips PreSendJudge LLM call, yet deterministic peer answer still cancels stale non-mention reply,
    //     and cross-group g-2 operates independently under dailyMaxMessages!
    const hBudget = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      gateRandom: 0.01,
      typingDelayMs: 500,
      dailyTokens: 1_000,
      reservedForMentionsRatio: 0.9,
      dailyMaxMessages: 1,
      dynamicOverrides: { directMentionWaitMs: 0, questionWaitMs: 0 },
      onRespond: (req) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: `reply:${req.triggerMessage.messageId}` }],
        llmCalled: true,
      }),
    });
    try {
      // g-1 human question -> responder runs (consumes non-mention budget), enters 500ms typing
      await hBudget.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-1',
          messageId: 'bg-q1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hBudget.clock.now(),
          segments: [{ type: 'text', text: '怎么查进程？' }],
        }),
      });
      await hBudget.clock.flush();
      // Deterministic peer reply during typing -> PreSendJudge cannot call LLM due to non-mention budget exhaustion,
      // but deterministic peer answer still cancels stale v1 with 0 gate LLM calls!
      await hBudget.clock.advanceBy(200);
      await hBudget.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-1',
          messageId: 'bg-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          replyToMessageId: 'bg-q1',
          timestamp: hBudget.clock.now(),
          segments: [
            { type: 'reply', messageId: 'bg-q1' },
            { type: 'text', text: '用 ps aux 就行' },
          ],
        }),
      });
      await hBudget.clock.advanceBy(500);
      await hBudget.manager.waitForAllIdle();
      expect(hBudget.gateRequests).toHaveLength(0);
      expect(hBudget.sends).toHaveLength(0);

      // Cross-group g-2 @mention succeeds once (dailyMaxMessages=1), then second g-2 @mention is blocked by dailyMaxMessages!
      await hBudget.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-2',
          messageId: 'bg-g2-1',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: hBudget.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '你好' },
          ],
        }),
      });
      await hBudget.clock.advanceBy(600);
      await hBudget.manager.waitForAllIdle();
      expect(hBudget.sends).toHaveLength(1);
      expect(hBudget.sends[0]?.groupId).toBe('g-2');

      await hBudget.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-2',
          messageId: 'bg-g2-2',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: hBudget.clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '再问一个' },
          ],
        }),
      });
      await hBudget.clock.advanceBy(600);
      await hBudget.manager.waitForAllIdle();
      expect(hBudget.sends).toHaveLength(1);
    } finally {
      await hBudget.cleanup();
    }
  });

  it('8a) fails safe during thinking when PreSendJudge times out on unquoted peer answer', async () => {
    const holdGen = Promise.withResolvers<ResponderTurnResult>();
    let preSendCalls = 0;
    const hTimeout = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      continuationEnabled: false,
      gateRandom: 0.01,
      typingDelayMs: 0,
      dynamicOverrides: { questionWaitMs: 0 },
      onGateLlmRequest: (req) => {
        if ((req.system ?? '').includes('发送前复判器')) {
          preSendCalls += 1;
          return new Promise(() => undefined);
        }
        return {
          text: '{}',
          toolCalls: [],
          stopReason: 'stop',
        };
      },
      onRespond: () => holdGen.promise,
    });
    try {
      await hTimeout.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'to-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hTimeout.clock.now(),
          segments: [{ type: 'text', text: '配置改了怎么生效？' }],
        }),
      });
      await hTimeout.clock.flush();
      expect(hTimeout.responderInputs).toHaveLength(1);
      expect(hTimeout.responderInputs[0]?.isDirectMention).toBe(false);

      await hTimeout.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'to-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hTimeout.clock.now() + 100,
          segments: [{ type: 'text', text: '用 /reload 就行' }],
        }),
      });

      holdGen.resolve({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: '改完配置需要手动重启进程' }],
        llmCalled: true,
      });
      await hTimeout.clock.advanceBy(6_000);
      await hTimeout.manager.waitForAllIdle();
      expect(preSendCalls).toBe(1);
      expect(hTimeout.sends).toHaveLength(0);
    } finally {
      holdGen.resolve({
        outcome: 'stay_silent',
        firstOutcome: 'stay_silent',
        finalOutcome: 'stay_silent',
        retried: false,
        protocolMode: 'tools',
        messages: [],
        llmCalled: true,
      });
      await hTimeout.cleanup();
    }
  });

  it('8b) fails safe during typing when PreSendJudge hits rate_limited on unquoted peer answer', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['mio'],
      cooldownMs: 0,
      maxBotMessagesPerMinute: 20,
      semanticJudgment: {
        ...defaults.semanticJudgment,
        enabled: true,
        timeoutMs: 5_000,
        maxCallsPerMinute: 1,
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: true,
        directMentionWaitMs: 0,
        questionWaitMs: 0,
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 500,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 500,
    };
    const sends: OutgoingMessage[] = [];
    const gateRequests: LlmChatRequest[] = [];
    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot-mio',
      onEvent: () => () => undefined,
      sendGroupMessage: (_gid: string, message: OutgoingMessage) => {
        sends.push(message);
        return Promise.resolve({ messageId: `rl-sent-${sends.length}`, timestamp: clock.now() });
      },
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const gateClient: LlmClient = {
      provider: 'fake-gate',
      kind: 'openai',
      model: 'gate-mini',
      chat: (req) => {
        gateRequests.push(req);
        return Promise.resolve({
          text: JSON.stringify({
            status: 'still_valid',
            evidenceStrength: 'none',
            newInfoRelation: 'unrelated',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        });
      },
    };
    const semanticJudge = new SemanticJudge({
      config: behavior.semanticJudgment,
      llmClient: gateClient,
      budgetLedger,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'bot-mio',
      behavior,
      allowedGroups: ['g-rl'],
      clock,
      store,
      random: () => 0.01,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const manager = new GroupSessionManager({
      adapter,
      botNickname: 'mio',
      store,
      speakGate,
      semanticJudge,
      budgetLedger,
      responder: {
        respond: (req) =>
          Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: `旧回复:${req.triggerMessage.messageId}` }],
            llmCalled: true,
          }),
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      allowedGroups: ['g-rl'],
      clock,
      random: () => 0.99,
    });
    try {
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-rl',
          messageId: 'rl-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '配置怎么重载？' }],
        }),
      });
      await clock.flush();

      // First PreSendJudge call consumes the 1/min slot with unrelated chatter
      await clock.advanceBy(100);
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-rl',
          messageId: 'rl-noise',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '我刚买好咖啡' }],
        }),
      });
      await clock.flush();
      expect(gateRequests).toHaveLength(1);

      // Second unquoted peer answer arrives 100ms later -> hits rate_limited -> MUST NOT send stale v1!
      await clock.advanceBy(100);
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-rl',
          messageId: 'rl-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '用 /reload 就行' }],
        }),
      });
      await clock.advanceBy(1_000);
      await manager.waitForAllIdle();
      expect(gateRequests).toHaveLength(1);
      expect(sends).toHaveLength(0);
    } finally {
      await manager.stop();
      scheduler.stop();
      await store.close();
    }
  });

  it('8c) fails safe while queued in SendScheduler when PreSendJudge hits budget_exhausted on unquoted peer answer', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['mio'],
      cooldownMs: 0,
      maxBotMessagesPerMinute: 20,
      semanticJudgment: {
        ...defaults.semanticJudgment,
        enabled: true,
        timeoutMs: 5_000,
        maxCallsPerMinute: 20,
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: true,
        directMentionWaitMs: 0,
        questionWaitMs: 0,
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
    };
    const sends: OutgoingMessage[] = [];
    const gateRequests: LlmChatRequest[] = [];
    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot-mio',
      onEvent: () => () => undefined,
      sendGroupMessage: (_gid: string, message: OutgoingMessage) => {
        sends.push(message);
        return Promise.resolve({ messageId: `be-sent-${sends.length}`, timestamp: clock.now() });
      },
    };
    const budgetLedger = new BudgetLedger({
      config: {
        ...createDefaultBudgetConfig(),
        dailyTokens: 20_000,
        reservedForMentionsRatio: 0.7,
      },
      store,
      clock,
    });
    const gateClient: LlmClient = {
      provider: 'fake-gate',
      kind: 'openai',
      model: 'gate-mini',
      chat: (req) => {
        gateRequests.push(req);
        return Promise.resolve({
          text: '{"status":"still_valid","evidenceStrength":"none","newInfoRelation":"unrelated"}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        });
      },
    };
    const semanticJudge = new SemanticJudge({
      config: behavior.semanticJudgment,
      llmClient: gateClient,
      budgetLedger,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'bot-mio',
      behavior,
      allowedGroups: ['g-be'],
      clock,
      store,
      random: () => 0.01,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 1 },
    });
    let respondCount = 0;
    const responder = new Responder({
      llmClient: {
        provider: 'fake-chat',
        kind: 'openai',
        model: 'chat-main',
        chat: () => {
          respondCount += 1;
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: `call-${respondCount}`,
                name: 'send_messages',
                arguments: {
                  messages: [{ text: respondCount === 1 ? '收到' : '需要重启生效' }],
                },
              },
            ],
            stopReason: 'tool_use',
            usage:
              respondCount === 1
                ? { inputTokens: 80, outputTokens: 20, totalTokens: 100 }
                : { inputTokens: 5_000, outputTokens: 600, totalTokens: 5_600 },
          });
        },
      },
      budgetLedger,
      protocolMode: 'tools',
      maxOutputTokens: 256,
      clock,
    });
    const manager = new GroupSessionManager({
      adapter,
      botNickname: 'mio',
      store,
      speakGate,
      semanticJudge,
      budgetLedger,
      responder,
      sendScheduler: scheduler,
      behavior,
      humanize,
      allowedGroups: ['g-be'],
      clock,
      random: () => 0.99,
    });
    try {
      // Turn 1: @mio consumes the 1/min group quota at BASE_TIME
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-be',
          messageId: 'be-seed',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '先打声招呼' },
          ],
        }),
      });
      await clock.flush();
      await manager.waitForAllIdle();
      expect(sends).toHaveLength(1);

      // Turn 2: Alice ordinary question at +35s -> Responder uses non-mention budget, queues in SendScheduler waiting for +60s
      await clock.advanceBy(35_000);
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-be',
          messageId: 'be-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '配置改了怎么生效？' }],
        }),
      });
      await clock.flush();
      expect(respondCount).toBe(2);
      expect(sends).toHaveLength(1);

      // +10s while queued: Bob sends unquoted "用 /reload 就行" -> PreSendJudge hits budget_exhausted -> MUST NOT send stale v1!
      await clock.advanceBy(10_000);
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-be',
          messageId: 'be-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '用 /reload 就行' }],
        }),
      });
      await clock.advanceBy(30_000);
      await manager.waitForAllIdle();
      expect(gateRequests).toHaveLength(0);
      expect(sends).toHaveLength(1);
      expect((await scheduler.getDailySendLedger().getStatus()).sentCount).toBe(1);
      expect((await budgetLedger.getDaySummary()).globalReservedTokens).toBe(0);
    } finally {
      await manager.stop();
      scheduler.stop();
      await store.close();
    }
  });

  it('8d) keeps deterministic different-topic chatter and disabled semantic pre-send unblocked under timeout', async () => {
    const holdGen = Promise.withResolvers<ResponderTurnResult>();
    let preSendCalls = 0;
    const hContrast = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      continuationEnabled: false,
      gateRandom: 0.01,
      typingDelayMs: 400,
      dynamicOverrides: { questionWaitMs: 0 },
      onGateLlmRequest: (req) => {
        if ((req.system ?? '').includes('发送前复判器')) {
          preSendCalls += 1;
          return new Promise(() => undefined);
        }
        return { text: '{}', toolCalls: [], stopReason: 'stop' };
      },
      onRespond: (req) =>
        req.triggerMessage.messageId === 'con-a1'
          ? holdGen.promise
          : {
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: [{ text: `reply:${req.triggerMessage.messageId}` }],
              llmCalled: true,
            },
    });
    try {
      // Seed an older message by Charlie for reply-to-other contrast
      await hContrast.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'con-c0',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: hContrast.clock.now(),
          segments: [{ type: 'text', text: '今晚打球' }],
        }),
      });
      await hContrast.clock.advanceBy(7_000);
      await hContrast.manager.waitForAllIdle();

      // Alice asks ordinary question -> enters thinking
      await hContrast.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'con-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hContrast.clock.now(),
          segments: [{ type: 'text', text: '配置改了怎么生效？' }],
        }),
      });
      await hContrast.clock.flush();

      // Send 4 deterministic different-topic/non-answer messages while thinking/typing:
      // @other, new human question, reply-to-other, pure laughter
      await hContrast.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'con-other-at',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hContrast.clock.now() + 10,
          segments: [
            { type: 'at', userId: 'u-charlie', name: '丙' },
            { type: 'text', text: '七点见' },
          ],
        }),
      });
      await hContrast.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'con-other-q',
          sender: { userId: 'u-dave', nickname: '丁' },
          timestamp: hContrast.clock.now() + 20,
          segments: [{ type: 'text', text: '中午去哪吃？' }],
        }),
      });
      await hContrast.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'con-other-rep',
          sender: { userId: 'u-eve', nickname: '戊' },
          replyToMessageId: 'con-c0',
          timestamp: hContrast.clock.now() + 30,
          segments: [
            { type: 'reply', messageId: 'con-c0' },
            { type: 'text', text: '我也去' },
          ],
        }),
      });
      await hContrast.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'con-other-laugh',
          sender: { userId: 'u-frank', nickname: '己' },
          timestamp: hContrast.clock.now() + 40,
          segments: [{ type: 'text', text: '哈哈哈' }],
        }),
      });

      holdGen.resolve({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: '用 /reload 即可生效' }],
        llmCalled: true,
      });
      await hContrast.clock.advanceBy(1_000);
      await hContrast.clock.flush();
      await hContrast.clock.advanceBy(8_000);
      await hContrast.manager.waitForAllIdle();

      expect(preSendCalls).toBe(0);
      expect(
        hContrast.sends.some((s) => extractPlainText(s.message.segments) === '用 /reload 即可生效'),
      ).toBe(true);
    } finally {
      holdGen.resolve({
        outcome: 'stay_silent',
        firstOutcome: 'stay_silent',
        finalOutcome: 'stay_silent',
        retried: false,
        protocolMode: 'tools',
        messages: [],
        llmCalled: true,
      });
      await hContrast.cleanup();
    }

    // Closed semantic pre-send mode (preSendUseSemanticJudge=false): unanchored unrelated statement does NOT block Alice's reply
    const hSemOff = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      continuationEnabled: false,
      gateRandom: 0.01,
      typingDelayMs: 400,
      dynamicOverrides: { questionWaitMs: 0, preSendUseSemanticJudge: false },
      onRespond: (req) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: `semOff:${req.triggerMessage.messageId}` }],
        llmCalled: true,
      }),
    });
    try {
      await hSemOff.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'soff-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hSemOff.clock.now(),
          segments: [{ type: 'text', text: '配置怎么重载？' }],
        }),
      });
      await hSemOff.clock.flush();
      await hSemOff.clock.advanceBy(100);
      await hSemOff.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'soff-bob',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hSemOff.clock.now(),
          segments: [{ type: 'text', text: '外面下雪了' }],
        }),
      });
      await hSemOff.clock.advanceBy(1_000);
      await hSemOff.manager.waitForAllIdle();
      expect(hSemOff.gateRequests).toHaveLength(0);
      expect(
        hSemOff.sends.some((s) => extractPlainText(s.message.segments) === 'semOff:soff-a1'),
      ).toBe(true);
    } finally {
      await hSemOff.cleanup();
    }
  });

  it('8e) deduplicates pre-send checks across typing/dispatch, shares maxCallsPerMinute with SemanticJudge, and settles budget cleanly', async () => {
    const holdStillValidJudge = Promise.withResolvers<LlmChatResponse>();
    let preSendCount = 0;
    const hDedup = await setupM73({
      dynamicEnabled: true,
      semanticEnabled: true,
      continuationEnabled: false,
      gateRandom: 0.01,
      typingDelayMs: 400,
      dynamicOverrides: { questionWaitMs: 0 },
      onGateLlmRequest: (req) => {
        if ((req.system ?? '').includes('发送前复判器')) {
          preSendCount += 1;
          if (preSendCount === 1) {
            return holdStillValidJudge.promise;
          }
          return {
            text: JSON.stringify({
              status: 'already_answered',
              evidenceStrength: 'strong',
              newInfoRelation: 'same_topic',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
          };
        }
        return { text: '{}', toolCalls: [], stopReason: 'stop' };
      },
      onRespond: (req) => ({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: `dedup:${req.triggerMessage.messageId}` }],
        llmCalled: true,
      }),
    });
    try {
      // Turn 1: Alice asks -> Bob sends unrelated statement during typing; while PreSendJudge is pending,
      // typing timer fires too -> must serialize cleanly and evaluate Bob's message ONLY ONCE across typing + pre_submit + pre_dispatch!
      await hDedup.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'dd-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: hDedup.clock.now(),
          segments: [{ type: 'text', text: '怎么看日志？' }],
        }),
      });
      await hDedup.clock.flush();

      await hDedup.clock.advanceBy(100);
      const inboundPromise = hDedup.manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          messageId: 'dd-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: hDedup.clock.now(),
          segments: [{ type: 'text', text: '我去倒杯水' }],
        }),
      });
      await hDedup.clock.flush();
      expect(preSendCount).toBe(1);

      // Typing timer expires while PreSendJudge is still awaiting!
      await hDedup.clock.advanceBy(400);
      holdStillValidJudge.resolve({
        text: JSON.stringify({
          status: 'still_valid',
          evidenceStrength: 'none',
          newInfoRelation: 'unrelated',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
      });
      await inboundPromise;
      await hDedup.clock.flush();
      await hDedup.manager.waitForAllIdle();
      expect(preSendCount).toBe(1);
      expect(hDedup.sends).toHaveLength(1);
    } finally {
      holdStillValidJudge.resolve({
        text: '{}',
        toolCalls: [],
        stopReason: 'stop',
      });
      await hDedup.cleanup();
    }

    // Shared maxCallsPerMinute across SemanticJudge (M7-2) and PreSendJudge (M7-3):
    // 1st call via SemanticJudge uses maxCallsPerMinute=1 -> PreSendJudge hits rate_limited with 0 extra gate LLM calls
    // and cancels unquoted answer without sending stale reply!
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['mio'],
      cooldownMs: 0,
      maxBotMessagesPerMinute: 20,
      semanticJudgment: {
        ...defaults.semanticJudgment,
        enabled: true,
        timeoutMs: 5_000,
        maxCallsPerMinute: 1,
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: true,
        directMentionWaitMs: 0,
        followUpWaitMs: 0,
        questionWaitMs: 0,
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
    };
    const sends: OutgoingMessage[] = [];
    const gateRequests: LlmChatRequest[] = [];
    const holdSharedThink = Promise.withResolvers<ResponderTurnResult>();
    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot-mio',
      onEvent: () => () => undefined,
      sendGroupMessage: (_gid: string, message: OutgoingMessage) => {
        sends.push(message);
        return Promise.resolve({ messageId: `sh-sent-${sends.length}`, timestamp: clock.now() });
      },
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const gateClient: LlmClient = {
      provider: 'fake-gate',
      kind: 'openai',
      model: 'gate-mini',
      chat: (req) => {
        gateRequests.push(req);
        return Promise.resolve({
          text: JSON.stringify({
            target: 'me',
            topicRelation: 'new_topic_to_bot',
            evidenceStrength: 'strong',
            intent: 'seek_help',
            decision: 'respond_now',
            targetMessageRef: 'm1',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        });
      },
    };
    const semanticJudge = new SemanticJudge({
      config: behavior.semanticJudgment,
      llmClient: gateClient,
      budgetLedger,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'bot-mio',
      behavior,
      allowedGroups: ['g-sh'],
      clock,
      store,
      random: () => 0.99,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const manager = new GroupSessionManager({
      adapter,
      botNickname: 'mio',
      store,
      speakGate,
      semanticJudge,
      budgetLedger,
      responder: { respond: () => holdSharedThink.promise },
      sendScheduler: scheduler,
      behavior,
      humanize,
      allowedGroups: ['g-sh'],
      clock,
      random: () => 0.99,
    });
    try {
      // SemanticJudge consumes the single 1/min slot on Alice's ambiguous "mio 怎么改配置？"
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-sh',
          messageId: 'sh-a1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio 怎么改配置？' }],
        }),
      });
      await clock.flush();
      expect(gateRequests).toHaveLength(1);

      // While thinking, Bob sends unquoted "用 /reload 就行" -> PreSendJudge shares maxCallsPerMinute=1 -> rate_limited -> cancels!
      await manager.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-sh',
          messageId: 'sh-b1',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: clock.now() + 50,
          segments: [{ type: 'text', text: '用 /reload 就行' }],
        }),
      });
      holdSharedThink.resolve({
        outcome: 'send_messages',
        firstOutcome: 'send_messages',
        finalOutcome: 'send_messages',
        retried: false,
        protocolMode: 'tools',
        messages: [{ text: '改配置后重启' }],
        llmCalled: true,
      });
      await clock.flush();
      await manager.waitForAllIdle();
      expect(gateRequests).toHaveLength(1);
      expect(sends).toHaveLength(0);
      const daySummary = await budgetLedger.getDaySummary();
      expect(daySummary.globalReservedTokens).toBe(0);
    } finally {
      holdSharedThink.resolve({
        outcome: 'stay_silent',
        firstOutcome: 'stay_silent',
        finalOutcome: 'stay_silent',
        retried: false,
        protocolMode: 'tools',
        messages: [],
        llmCalled: true,
      });
      await manager.stop();
      scheduler.stop();
      await store.close();
    }
  });

  it('b41.106.5.6: emits anonymous fixed-enum pre_gate_exit without miscounting gate_decision across persisted unsendable states, qqbot duplicates, recall, stopped, disallowed, and unavailable sessions', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const store = await SqliteStore.open({ path: ':memory:' });
    const botId = 'BOT_PREGATE_CANARY';
    const userId = 'USER_PREGATE_CANARY';
    const secretText = 'SECRET_PREGATE_BODY_CANARY';
    const secretNick = 'NICK_PREGATE_CANARY';
    const logs: SessionLogEntry[] = [];
    let responderCalls = 0;
    let sendCalls = 0;

    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      unsendableProbeIntervalMs: 5_000,
      maxSessions: 1,
    };
    const allowedSet = new Set([
      'G_ADMIN_MUTED',
      'G_PLAT_MUTED',
      'G_PLAT_REMOVED',
      'G_BOTH_MUTED',
      'G_DUP_AND_RECALL',
    ]);

    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_ADMIN_MUTED',
      adminMuted: true,
      sendabilityStatus: 'sendable',
      lastSendabilityTimestamp: null,
      activityOverride: null,
      updatedAt: clock.now() - 10_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_PLAT_MUTED',
      adminMuted: false,
      sendabilityStatus: 'muted',
      lastSendabilityTimestamp: clock.now() - 10_000,
      activityOverride: null,
      updatedAt: clock.now() - 10_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_PLAT_REMOVED',
      adminMuted: false,
      sendabilityStatus: 'removed',
      lastSendabilityTimestamp: clock.now() - 10_000,
      activityOverride: null,
      updatedAt: clock.now() - 10_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_BOTH_MUTED',
      adminMuted: true,
      sendabilityStatus: 'muted',
      lastSendabilityTimestamp: clock.now() - 10_000,
      activityOverride: null,
      updatedAt: clock.now() - 10_000,
    });
    await store.insertMessage({
      platform: 'qqbot',
      groupId: 'G_DUP_AND_RECALL',
      messageId: 'MSG_DUP_CANARY_1',
      sender: { userId, nickname: secretNick },
      timestamp: clock.now() - 5_000,
      segments: [
        { type: 'at', userId: botId },
        { type: 'text', text: secretText },
      ],
      isSelf: false,
      revision: 1,
    });

    const speakGate = new SpeakGate({
      selfUserId: botId,
      behavior,
      isGroupAllowed: (gid) => allowedSet.has(gid),
      store,
      clock,
      random: () => 0,
    });
    const scheduler = new SendScheduler({
      adapter: {
        platform: 'qqbot',
        selfUserId: botId,
        getSendPolicy: () => ({ mode: 'free' }),
        sendGroupMessage: () => {
          sendCalls += 1;
          return Promise.resolve({ messageId: `sent-${sendCalls}`, timestamp: clock.now() });
        },
      },
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const manager = new GroupSessionManager({
      adapter: {
        platform: 'qqbot',
        selfUserId: botId,
        onEvent: () => () => undefined,
      },
      store,
      speakGate,
      responder: {
        respond: () => {
          responderCalls += 1;
          return Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: 'should not send' }],
            llmCalled: true,
          });
        },
      },
      sendScheduler: scheduler,
      behavior: { ...behavior, maxSessions: 10 },
      isGroupAllowed: (gid) => allowedSet.has(gid),
      clock,
      random: () => 0,
      onLog: (entry) => logs.push(entry),
    });

    const makeQqEvent = (groupId: string, messageId: string, extra: Partial<ChatMessage> = {}) => ({
      type: 'message.created' as const,
      message: {
        platform: 'qqbot' as const,
        groupId,
        messageId,
        sender: { userId, nickname: secretNick },
        timestamp: clock.now(),
        segments: [
          { type: 'at' as const, userId: botId },
          { type: 'text' as const, text: secretText },
        ],
        isSelf: false,
        ...extra,
      },
    });

    try {
      for (const [gid, msgId] of [
        ['G_ADMIN_MUTED', 'M_AM_1'],
        ['G_PLAT_MUTED', 'M_PM_1'],
        ['G_PLAT_REMOVED', 'M_PR_1'],
        ['G_BOTH_MUTED', 'M_BM_1'],
      ] as const) {
        await manager.handleEvent(makeQqEvent(gid, msgId));
      }
      await clock.advanceBy(6_000);
      await manager.handleEvent(makeQqEvent('G_PLAT_MUTED', 'M_PM_AFTER_PROBE_WINDOW'));

      await manager.handleEvent(makeQqEvent('G_DUP_AND_RECALL', 'MSG_DUP_CANARY_1'));
      await manager.handleEvent(
        makeQqEvent('G_DUP_AND_RECALL', 'MSG_DUP_CANARY_1', { revision: 2 }),
      );
      await manager.handleEvent(
        makeQqEvent('G_DUP_AND_RECALL', 'MSG_RECALLED_CANARY', { recalled: true }),
      );

      await manager.handleEvent(
        makeQqEvent('G_ADMIN_MUTED', 'M_SELF_1', {
          isSelf: true,
          sender: { userId: botId, nickname: 'mio' },
        }),
      );
      await manager.handleEvent(
        makeQqEvent('G_ADMIN_MUTED', 'M_BACKFILL_1', { isHistoryBackfill: true }),
      );

      await manager.handleEvent(makeQqEvent('G_DISALLOWED_CANARY', 'M_DISALLOWED_1'));

      const stoppedSession = manager.getSession('G_ADMIN_MUTED')!;
      await stoppedSession.stop();
      await stoppedSession.handleEvent(makeQqEvent('G_ADMIN_MUTED', 'M_STOPPED_1'));

      await manager.flushAll();

      const capManager = new GroupSessionManager({
        adapter: {
          platform: 'qqbot',
          selfUserId: botId,
          onEvent: () => () => undefined,
        },
        store,
        speakGate,
        responder: {
          respond: () => {
            responderCalls += 1;
            return Promise.resolve({
              outcome: 'stay_silent',
              firstOutcome: 'stay_silent',
              finalOutcome: 'stay_silent',
              retried: false,
              protocolMode: 'tools',
              messages: [],
              llmCalled: false,
            });
          },
        },
        sendScheduler: scheduler,
        behavior: { ...behavior, maxSessions: 1, sessionIdleTtlMs: 60_000 },
        isGroupAllowed: (gid) => allowedSet.has(gid),
        clock,
        random: () => 0,
        onLog: (entry) => logs.push(entry),
      });
      try {
        await capManager.handleEvent(makeQqEvent('G_ADMIN_MUTED', 'M_CAP_OCCUPY'));
        await capManager.handleEvent(makeQqEvent('G_PLAT_MUTED', 'M_CAP_BLOCKED'));
        await capManager.flushAll();
      } finally {
        await capManager.stop();
      }

      const gateLogs = logs.filter((entry) => entry.kind === 'gate_decision');
      const preGateLogs = logs.filter((entry) => entry.kind === 'pre_gate_exit');
      expect(gateLogs).toHaveLength(0);
      expect(responderCalls).toBe(0);
      expect(sendCalls).toBe(0);

      const countsByReason: Record<string, number> = {};
      const whitelist = new Set<string>(PRE_GATE_EXIT_REASONS);
      for (const entry of preGateLogs) {
        expect(Object.keys(entry.data ?? {})).toEqual(['reason']);
        const rawReason = entry.data?.['reason'];
        const reason = typeof rawReason === 'string' ? rawReason : '';
        expect(whitelist.has(reason)).toBe(true);
        expect(entry.detail).toBe(`pre_gate_exit (${reason})`);
        expect(entry.detail).not.toContain(userId);
        expect(entry.detail).not.toContain(secretText);
        expect(entry.detail).not.toContain(secretNick);
        expect(entry.detail).not.toContain('MSG_DUP_CANARY_1');
        expect(JSON.stringify(entry.data)).not.toContain(userId);
        expect(JSON.stringify(entry.data)).not.toContain(secretText);
        expect(JSON.stringify(entry.data)).not.toContain(secretNick);
        countsByReason[reason] = (countsByReason[reason] ?? 0) + 1;
      }

      expect(countsByReason).toEqual({
        admin_muted: 2,
        platform_muted: 2,
        platform_removed: 1,
        admin_muted_and_unsendable: 1,
        duplicate_message: 1,
        updated_existing: 1,
        recalled_before_gate: 1,
        group_not_allowed: 1,
        session_stopped: 1,
        session_unavailable: 1,
      });
    } finally {
      await manager.stop();
      scheduler.stop();
      await store.close();
    }
  });

  it('b41.106.5.7: emits one pre_gate_exit and skips model/send when group becomes unsendable while awaiting budget status', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const store = await SqliteStore.open({ path: ':memory:' });
    const botId = 'bot-5g';
    const groupId = 'g-5g-budget-wait';
    const logs: SessionLogEntry[] = [];
    let llmCalls = 0;
    let sendCalls = 0;
    const behavior: BehaviorConfig = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      unsendableProbeIntervalMs: 5_000,
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const adapter = {
      platform: 'sim' as const,
      selfUserId: botId,
      onEvent: () => () => undefined,
      getSendPolicy: () => ({ mode: 'free' as const }),
      sendGroupMessage: () => {
        sendCalls += 1;
        return Promise.resolve({ messageId: `sent-5g-${sendCalls}`, timestamp: clock.now() });
      },
    };
    const speakGate = new SpeakGate({
      selfUserId: botId,
      behavior,
      allowedGroups: [groupId],
      store,
      clock,
      random: () => 0,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const llmClient: LlmClient = {
      provider: 'fake-5g',
      kind: 'openai',
      model: 'fake-chat-5g',
      chat: () => {
        llmCalls += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'call-5g',
              name: 'send_messages',
              arguments: { messages: [{ text: 'should not happen' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        });
      },
    };
    const responder = new Responder({
      llmClient,
      protocolMode: 'tools',
      budgetLedger,
      clock,
    });
    const session = new GroupSession({
      platform: 'sim',
      groupId,
      selfUserId: botId,
      botNickname: 'iR1s',
      store,
      speakGate,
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
      random: () => 0,
      onLog: (entry) => logs.push(entry),
    });
    try {
      const budgetStatus = await budgetLedger.getGroupStatus(groupId, 'sim');
      let releaseBudget: ((status: typeof budgetStatus) => void) | undefined;
      let markBudgetStarted: (() => void) | undefined;
      const budgetStarted = new Promise<void>((resolve) => {
        markBudgetStarted = resolve;
      });
      const pendingBudget = new Promise<typeof budgetStatus>((resolve) => {
        releaseBudget = resolve;
      });
      const getGroupStatusSpy = vi
        .spyOn(budgetLedger, 'getGroupStatus')
        .mockImplementationOnce(() => {
          markBudgetStarted?.();
          return pendingBudget;
        });

      const messageHandling = session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'sim',
          groupId,
          messageId: 'MSG_5G_WAIT',
          sender: { userId: 'u-alice', nickname: 'Alice' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: botId },
            { type: 'text', text: 'budget wait then removed' },
          ],
        }),
      });
      await budgetStarted;
      expect(getGroupStatusSpy).toHaveBeenCalledTimes(1);
      expect(session.getSnapshot()).toMatchObject({
        sendable: true,
        sendabilityStatus: 'sendable',
      });

      const sendabilityHandling = session.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId,
        status: 'removed',
        reason: 'group_del_robot',
        timestamp: clock.now(),
      });
      expect(session.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });
      releaseBudget?.(budgetStatus);
      await Promise.all([messageHandling, sendabilityHandling]);

      const preGateLogs = logs.filter((entry) => entry.kind === 'pre_gate_exit');
      expect(preGateLogs).toHaveLength(1);
      expect(preGateLogs[0]?.data).toEqual({ reason: 'platform_removed' });
      expect(preGateLogs[0]?.detail).toBe('pre_gate_exit (platform_removed)');
      expect(llmCalls).toBe(0);
      expect(sendCalls).toBe(0);
      expect(logs.filter((entry) => entry.kind === 'gate_decision')).toHaveLength(0);
      expect(session.getSnapshot()).toMatchObject({
        state: 'idle',
        sendable: false,
        sendabilityStatus: 'removed',
      });
    } finally {
      await session.stop();
      scheduler.stop();
      await store.close();
    }
  });

  it('b41.106.5.8: enforces strict newer timestamps without flooring, rejects fallback ADD, and preserves platform muted and adminMuted across session and manager fallback paths', async () => {
    const clock = new ManualClock(1_765_000_005_500);
    const store = await SqliteStore.open({ path: ':memory:' });
    const botId = 'BOT_5H_SESSION';
    const logs: SessionLogEntry[] = [];
    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      unsendableProbeIntervalMs: 5_000,
      maxSessions: 10,
    };
    const allowed = new Set([
      'G_5H_STALE_ADD',
      'G_5H_SAME_TS_ADD',
      'G_5H_FALLBACK_ADD',
      'G_5H_LEGACY_NULL_TS',
      'G_5H_MUTED_PERSISTED',
      'G_5H_MUTED_DEL_ADD',
      'G_5H_ADMIN_MUTED_REMOVED',
      'G_5H_DIRECT_REJ',
    ]);

    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_STALE_ADD',
      adminMuted: false,
      sendabilityStatus: 'removed',
      lastSendabilityTimestamp: 1_765_000_002_000,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_SAME_TS_ADD',
      adminMuted: false,
      sendabilityStatus: 'removed',
      lastSendabilityTimestamp: 1_765_000_002_000,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_FALLBACK_ADD',
      adminMuted: false,
      sendabilityStatus: 'removed',
      lastSendabilityTimestamp: 1_765_000_002_000,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_LEGACY_NULL_TS',
      adminMuted: false,
      sendabilityStatus: 'removed',
      lastSendabilityTimestamp: null,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_MUTED_PERSISTED',
      adminMuted: false,
      sendabilityStatus: 'muted',
      lastSendabilityTimestamp: 1_765_000_002_000,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_MUTED_DEL_ADD',
      adminMuted: false,
      sendabilityStatus: 'muted',
      lastSendabilityTimestamp: 1_765_000_002_000,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });
    await store.upsertGroupState({
      platform: 'qqbot',
      groupId: 'G_5H_ADMIN_MUTED_REMOVED',
      adminMuted: true,
      sendabilityStatus: 'removed',
      lastSendabilityTimestamp: 1_765_000_002_000,
      activityOverride: null,
      updatedAt: 1_765_000_002_000,
    });

    const speakGate = new SpeakGate({
      selfUserId: botId,
      behavior,
      isGroupAllowed: (gid) => allowed.has(gid),
      store,
      clock,
      random: () => 0,
    });
    let rejectRemovedOnce = true;
    let sentCount = 0;
    const scheduler = new SendScheduler({
      adapter: {
        platform: 'qqbot',
        selfUserId: botId,
        getSendPolicy: () => ({ mode: 'free' }),
        sendGroupMessage: () => {
          if (rejectRemovedOnce) {
            rejectRemovedOnce = false;
            return Promise.reject(new RejectedError({ reason: 'removed', retryable: false }));
          }
          sentCount += 1;
          return Promise.resolve({ messageId: `sent-5h-${sentCount}`, timestamp: clock.now() });
        },
      },
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const manager = new GroupSessionManager({
      adapter: {
        platform: 'qqbot',
        selfUserId: botId,
        onEvent: () => () => undefined,
      },
      store,
      speakGate,
      responder: {
        respond: () =>
          Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: 'ok' }],
            llmCalled: true,
          }),
      },
      sendScheduler: scheduler,
      behavior,
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      isGroupAllowed: (gid) => allowed.has(gid),
      clock,
      random: () => 0,
      onLog: (entry) => logs.push(entry),
    });

    try {
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_STALE_ADD',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_001_000,
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_SAME_TS_ADD',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_002_000,
      });
      for (const badRaw of [
        { group_openid: 'G_5H_FALLBACK_ADD' },
        { group_openid: 'G_5H_FALLBACK_ADD', timestamp: 0 },
        { group_openid: 'G_5H_FALLBACK_ADD', timestamp: 'not-a-date' },
        { group_openid: 'G_5H_FALLBACK_ADD', timestamp: '2020-01-01T00:00:00Z' },
        { group_openid: 'G_5H_FALLBACK_ADD', timestamp: '2099-01-01T00:00:00Z' },
        { group_openid: 'G_5H_FALLBACK_ADD', timestamp: 1_765_000_001 },
      ]) {
        await manager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_5H_FALLBACK_ADD',
          status: 'sendable',
          reason: 'group_add_robot',
          timestamp: 1_765_000_005_500,
          raw: badRaw,
        });
      }
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_LEGACY_NULL_TS',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_002_000,
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_MUTED_PERSISTED',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_004_000,
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_MUTED_DEL_ADD',
        status: 'removed',
        reason: 'group_del_robot',
        timestamp: 1_765_000_003_000,
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_MUTED_DEL_ADD',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_005_000,
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_ADMIN_MUTED_REMOVED',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_004_000,
      });
      await manager.flushAll();

      expect(manager.getSession('G_5H_STALE_ADD')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });
      expect(manager.getSession('G_5H_STALE_ADD')?.getLastSendabilityTimestamp()).toBe(
        1_765_000_002_000,
      );
      const staleDb = await store.getGroupState({ platform: 'qqbot', groupId: 'G_5H_STALE_ADD' });
      expect(staleDb?.sendabilityStatus).toBe('removed');
      expect(staleDb?.updatedAt).toBe(1_765_000_002_000);
      expect(
        logs.some(
          (entry) =>
            entry.groupId === 'G_5H_STALE_ADD' &&
            entry.kind === 'sendability_changed' &&
            entry.data?.['reason'] === 'group_add_robot',
        ),
      ).toBe(false);

      expect(manager.getSession('G_5H_SAME_TS_ADD')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });
      expect(manager.getSession('G_5H_FALLBACK_ADD')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });
      expect(manager.getSession('G_5H_LEGACY_NULL_TS')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_LEGACY_NULL_TS',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_003_000,
      });
      await manager.flushAll();
      expect(manager.getSession('G_5H_LEGACY_NULL_TS')?.getSnapshot()).toMatchObject({
        sendable: true,
        sendabilityStatus: 'sendable',
      });

      expect(manager.getSession('G_5H_MUTED_PERSISTED')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'muted',
      });
      const mutedDb = await store.getGroupState({
        platform: 'qqbot',
        groupId: 'G_5H_MUTED_PERSISTED',
      });
      expect(mutedDb?.sendabilityStatus).toBe('muted');
      expect(mutedDb?.updatedAt).toBe(1_765_000_002_000);

      expect(manager.getSession('G_5H_MUTED_DEL_ADD')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'muted',
      });
      const mutedDelAddDb = await store.getGroupState({
        platform: 'qqbot',
        groupId: 'G_5H_MUTED_DEL_ADD',
      });
      expect(mutedDelAddDb?.sendabilityStatus).toBe('muted');
      expect(mutedDelAddDb?.lastSendabilityTimestamp).toBe(1_765_000_003_000);

      expect(manager.getSession('G_5H_ADMIN_MUTED_REMOVED')?.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'sendable',
      });
      expect(manager.getSession('G_5H_ADMIN_MUTED_REMOVED')?.getActivityStatus().adminMuted).toBe(
        true,
      );
      const adminMutedDb = await store.getGroupState({
        platform: 'qqbot',
        groupId: 'G_5H_ADMIN_MUTED_REMOVED',
      });
      expect(adminMutedDb?.adminMuted).toBe(true);
      expect(adminMutedDb?.sendabilityStatus).toBe('sendable');

      await manager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: 'G_5H_DIRECT_REJ',
          messageId: 'M_5H_REJ_1',
          sender: { userId: 'u1', nickname: 'U1' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: botId },
            { type: 'text', text: 'hi' },
          ],
          isSelf: false,
        },
      });
      await clock.advanceBy(20);
      await manager.waitForAllIdle();
      await manager.flushAll();

      const rejSession = manager.getSession('G_5H_DIRECT_REJ')!;
      expect(rejSession.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });
      expect(rejSession.getLastSendabilityTimestamp()).toBe(1_765_000_005_500);

      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_DIRECT_REJ',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_005_000,
      });
      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_DIRECT_REJ',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_005_500,
      });
      await manager.flushAll();
      expect(rejSession.getSnapshot().sendabilityStatus).toBe('removed');

      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_DIRECT_REJ',
        status: 'sendable',
        reason: 'group_add_robot',
        timestamp: 1_765_000_006_000,
      });
      await manager.flushAll();
      expect(rejSession.getSnapshot()).toMatchObject({
        sendable: true,
        sendabilityStatus: 'sendable',
      });

      await manager.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'qqbot',
        groupId: 'G_5H_DIRECT_REJ',
        status: 'removed',
        reason: 'group_del_robot',
        timestamp: 1_765_000_006_000,
      });
      await manager.flushAll();
      expect(rejSession.getSnapshot()).toMatchObject({
        sendable: false,
        sendabilityStatus: 'removed',
      });

      await store.upsertGroupState({
        platform: 'qqbot',
        groupId: 'G_CAP_OCCUPY',
        adminMuted: true,
        sendabilityStatus: 'sendable',
        lastSendabilityTimestamp: 1_765_000_001_000,
        activityOverride: null,
        updatedAt: 1_765_000_001_000,
      });
      await store.upsertGroupState({
        platform: 'qqbot',
        groupId: 'G_CAP_MUTED_REMOVAL',
        adminMuted: false,
        sendabilityStatus: 'muted',
        lastSendabilityTimestamp: 1_765_000_002_000,
        activityOverride: null,
        updatedAt: 1_765_000_002_000,
      });
      await store.upsertGroupState({
        platform: 'qqbot',
        groupId: 'G_CAP_REMOVED_GROUP',
        adminMuted: true,
        sendabilityStatus: 'removed',
        lastSendabilityTimestamp: 1_765_000_002_000,
        activityOverride: null,
        updatedAt: 1_765_000_002_000,
      });
      await store.upsertGroupState({
        platform: 'qqbot',
        groupId: 'G_KNOWN_REM_MUTED',
        adminMuted: false,
        sendabilityStatus: 'muted',
        lastSendabilityTimestamp: 1_765_000_002_000,
        activityOverride: null,
        updatedAt: 1_765_000_002_000,
      });

      const capAllowed = new Set(['G_CAP_OCCUPY', 'G_CAP_MUTED_REMOVAL', 'G_CAP_REMOVED_GROUP']);
      const capKnown = new Set([...capAllowed, 'G_KNOWN_REM_MUTED']);
      const capManager = new GroupSessionManager({
        adapter: {
          platform: 'qqbot',
          selfUserId: botId,
          onEvent: () => () => undefined,
        },
        store,
        speakGate,
        responder: {
          respond: () =>
            Promise.resolve({
              outcome: 'stay_silent',
              firstOutcome: 'stay_silent',
              finalOutcome: 'stay_silent',
              retried: false,
              protocolMode: 'tools',
              messages: [],
              llmCalled: false,
            }),
        },
        sendScheduler: scheduler,
        behavior: { ...behavior, maxSessions: 1, sessionIdleTtlMs: 60_000 },
        isGroupAllowed: (gid) => capAllowed.has(gid),
        isGroupKnown: (gid) => capKnown.has(gid),
        clock,
        random: () => 0,
      });
      try {
        await capManager.handleEvent({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'G_CAP_OCCUPY',
            messageId: 'M_CAP_OCCUPY_5H',
            sender: { userId: 'u1', nickname: 'U1' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: 'occupy' }],
            isSelf: false,
          },
        });
        await capManager.flushAll();

        await capManager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_KNOWN_REM_MUTED',
          status: 'removed',
          reason: 'group_del_robot',
          timestamp: 1_765_000_003_000,
        });
        const knownRemMutedDb = await store.getGroupState({
          platform: 'qqbot',
          groupId: 'G_KNOWN_REM_MUTED',
        });
        expect(knownRemMutedDb?.sendabilityStatus).toBe('muted');
        expect(knownRemMutedDb?.lastSendabilityTimestamp).toBe(1_765_000_003_000);

        await capManager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_CAP_MUTED_REMOVAL',
          status: 'removed',
          reason: 'group_del_robot',
          timestamp: 1_765_000_003_000,
        });
        await capManager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_CAP_MUTED_REMOVAL',
          status: 'sendable',
          reason: 'group_add_robot',
          timestamp: 1_765_000_005_000,
        });
        const capMutedDb = await store.getGroupState({
          platform: 'qqbot',
          groupId: 'G_CAP_MUTED_REMOVAL',
        });
        expect(capMutedDb?.sendabilityStatus).toBe('muted');
        expect(capMutedDb?.lastSendabilityTimestamp).toBe(1_765_000_003_000);

        await capManager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_CAP_REMOVED_GROUP',
          status: 'sendable',
          reason: 'group_add_robot',
          timestamp: 1_765_000_002_000,
        });
        await capManager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_CAP_REMOVED_GROUP',
          status: 'sendable',
          reason: 'group_add_robot',
          timestamp: 1_765_000_005_500,
          raw: { group_openid: 'G_CAP_REMOVED_GROUP', timestamp: '2099-01-01T00:00:00Z' },
        });
        expect(
          (
            await store.getGroupState({
              platform: 'qqbot',
              groupId: 'G_CAP_REMOVED_GROUP',
            })
          )?.sendabilityStatus,
        ).toBe('removed');

        await capManager.handleEvent({
          type: 'group.sendabilityChanged',
          platform: 'qqbot',
          groupId: 'G_CAP_REMOVED_GROUP',
          status: 'sendable',
          reason: 'group_add_robot',
          timestamp: 1_765_000_004_000,
          raw: { group_openid: 'G_CAP_REMOVED_GROUP', timestamp: 1_765_000_004 },
        });
        const capRecoveredDb = await store.getGroupState({
          platform: 'qqbot',
          groupId: 'G_CAP_REMOVED_GROUP',
        });
        expect(capRecoveredDb?.sendabilityStatus).toBe('sendable');
        expect(capRecoveredDb?.lastSendabilityTimestamp).toBe(1_765_000_004_000);
        expect(capRecoveredDb?.adminMuted).toBe(true);
      } finally {
        await capManager.stop();
      }
    } finally {
      await manager.stop();
      scheduler.stop();
      await store.close();
    }
  });

  it('M8-2 pins in-flight turn personaVersion across replan, persists captured version, and preserves it in pendingPersistMessages fallback', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const personaA: Persona = parsePersonaMarkdown(
      ['# 阿橘', '', '## 性格', '第一版活泼猫系。', '', '## 说话风格', '句尾带喵。'].join('\n'),
      'a.md',
    );
    const personaB: Persona = parsePersonaMarkdown(
      ['# 阿橘', '', '## 性格', '第二版冷静克制。', '', '## 说话风格', '简洁直白。'].join('\n'),
      'b.md',
    );
    const versionA = computePersonaVersion(personaA);
    const versionB = computePersonaVersion(personaB);
    expect(versionB).not.toBe(versionA);

    let currentPersona: Persona = personaA;
    let failBotPersist = false;
    const rawInsert = store.insertMessage.bind(store);
    store.insertMessage = (msg: ChatMessage) => {
      if (failBotPersist && msg.isSelf) {
        return Promise.reject(new Error('simulated transient store write failure'));
      }
      return rawInsert(msg);
    };

    let releaseFirstCall: (() => void) | undefined;
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    const llmClient = new ControllableLlmClient(async (_req, idx) => {
      if (idx === 1) {
        await firstCallGate;
        return makeToolReplyResponse(['第一版初始草案喵_V1_DRAFT']);
      }
      if (idx === 2) {
        return makeToolReplyResponse(['第一版重规划正式回复喵_V1_REPLAN_TONE']);
      }
      if (idx === 3) {
        return makeToolReplyResponse(['第一版内存后备回复喵_V1_FALLBACK_TONE']);
      }
      return makeToolReplyResponse(['第二版冷静回复_V2_CLEAN']);
    });

    const logs: SessionLogEntry[] = [];
    const adapter = new SimAdapter({
      groupId: 'g-m82-session',
      botUserId: 'sim-bot',
      botNickname: () => currentPersona.name,
      enableStdin: false,
      output: () => undefined,
      clock,
    });
    await adapter.start();

    const behavior = {
      ...createDefaultBehaviorConfig(),
      mentionDebounceMs: 0,
      cooldownMs: 0,
      turnTimeoutMs: 30_000,
      replanNewMessageThreshold: 1,
      tiers: {
        ...createDefaultBehaviorConfig().tiers,
        normal: {
          allowNonMention: false,
          baseProbability: 0,
          debounceMs: 0,
          maxCoalesceMs: 0,
        },
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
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
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const responder = new Responder({
      llmClient,
      protocolMode: 'tools',
      budgetLedger,
      persona: () => currentPersona,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'sim-bot',
      behavior,
      allowedGroups: ['g-m82-session'],
      store,
      clock,
      random: () => 0,
    });
    const sendScheduler = new SendScheduler({
      adapter,
      config: { ...createDefaultSendConfig(), accountPerMinute: 60, groupPerMinute: 60 },
      clock,
    });
    const session = new GroupSession({
      platform: 'sim',
      groupId: 'g-m82-session',
      selfUserId: 'sim-bot',
      botNickname: () => currentPersona.name,
      persona: () => currentPersona,
      store,
      speakGate,
      responder,
      sendScheduler,
      budgetLedger,
      behavior,
      humanize,
      clock,
      random: () => 0,
      onLog: (entry) => logs.push(entry),
    });

    try {
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m82-session',
          messageId: 'u-m1',
          timestamp: BASE_TIME,
          segments: [
            { type: 'at', userId: 'sim-bot', name: '阿橘' },
            { type: 'text', text: '我叫阿明，用 Linux 跑服务' },
          ],
        }),
      });
      await clock.advanceBy(0);
      expect(session.getState()).toBe('thinking');
      expect(llmClient.requests).toHaveLength(1);
      expect(llmClient.requests[0]?.system).toContain('第一版活泼猫系');

      currentPersona = personaB;
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m82-session',
          messageId: 'u-m2',
          timestamp: BASE_TIME + 500,
          segments: [{ type: 'text', text: '补充：端口是 9000' }],
        }),
      });

      releaseFirstCall?.();
      for (let i = 0; i < 15; i += 1) {
        await clock.advanceBy(0);
      }
      await session.waitForTurnIdle();

      expect(logs.some((e) => e.kind === 'replan_triggered')).toBe(true);
      expect(llmClient.requests).toHaveLength(2);
      expect(llmClient.requests[1]?.system).toContain('第一版活泼猫系');
      expect(llmClient.requests[1]?.system).not.toContain('第二版冷静克制');

      const storedAfterTurn1 = await store.recentMessages('g-m82-session', 20, 'sim');
      const persistedBot1 = storedAfterTurn1.find((m) => m.isSelf);
      expect(persistedBot1).toBeDefined();
      expect(persistedBot1?.personaVersion).toBe(versionA);
      expect(extractPlainText(persistedBot1!.segments)).toContain('V1_REPLAN_TONE');

      currentPersona = personaA;
      failBotPersist = true;
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m82-session',
          messageId: 'u-m3',
          timestamp: BASE_TIME + 2_000,
          segments: [
            { type: 'at', userId: 'sim-bot', name: '阿橘' },
            { type: 'text', text: '再确认一次端口' },
          ],
        }),
      });
      for (let i = 0; i < 20; i += 1) {
        await clock.advanceBy(1_000);
      }
      await session.waitForTurnIdle();
      expect(llmClient.requests).toHaveLength(3);

      const storedWhileFailed = await store.recentMessages('g-m82-session', 20, 'sim');
      expect(storedWhileFailed.filter((m) => m.isSelf)).toHaveLength(1);

      failBotPersist = false;
      currentPersona = personaB;
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m82-session',
          messageId: 'u-m4',
          timestamp: BASE_TIME + 30_000,
          segments: [
            { type: 'at', userId: 'sim-bot', name: '阿橘' },
            { type: 'text', text: '现在切新版后帮我看下' },
          ],
        }),
      });
      for (let i = 0; i < 15; i += 1) {
        await clock.advanceBy(0);
      }
      await session.waitForTurnIdle();

      expect(llmClient.requests).toHaveLength(4);
      const turn3Req = llmClient.requests[3];
      const serializedTurn3 = JSON.stringify(turn3Req);
      expect(turn3Req?.system).toContain('第二版冷静克制');
      expect(turn3Req?.system).not.toContain('第一版活泼猫系');
      expect(serializedTurn3).not.toContain('V1_REPLAN_TONE');
      expect(serializedTurn3).not.toContain('V1_FALLBACK_TONE');
      expect(serializedTurn3).toContain(
        `${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(serializedTurn3).toContain('我叫阿明，用 Linux 跑服务');
      expect(serializedTurn3).toContain('补充：端口是 9000');

      const finalStored = await store.recentMessages('g-m82-session', 20, 'sim');
      const v2BotMsg = finalStored.find((m) => m.isSelf && m.personaVersion === versionB);
      expect(v2BotMsg).toBeDefined();
      expect(extractPlainText(v2BotMsg!.segments)).toContain('V2_CLEAN');
    } finally {
      releaseFirstCall?.();
      await session.stop();
      sendScheduler.stop();
      await adapter.stop();
      await store.close();
    }
  });

  it('M8-4 falls back to session-scoped non-recalled messages on context selection error without leaking wrong group, prior generation, or recalled content', async () => {
    const clock = new ManualClock(BASE_TIME);
    const backingStore = await SqliteStore.open({ path: ':memory:' });
    const resetResult = await backingStore.resetGroupSession({
      platform: 'sim',
      groupId: 'g-m84-fallback',
      resetMessageId: 'reset-fallback-1',
      updatedAt: BASE_TIME - 1_000,
    });
    expect(resetResult.generation).toBe(1);

    const injectedWrongGroup = makeMessage({
      groupId: 'g-other-secret',
      messageId: 'msg-wrong-group-leak',
      sessionGeneration: 1,
      timestamp: BASE_TIME - 500,
      segments: [{ type: 'text', text: 'WRONG_GROUP_FALLBACK_SECRET' }],
    });
    const injectedPriorGen = makeMessage({
      groupId: 'g-m84-fallback',
      messageId: 'msg-prior-gen-leak',
      sessionGeneration: 0,
      timestamp: BASE_TIME - 400,
      segments: [{ type: 'text', text: 'PRIOR_GEN_FALLBACK_SECRET' }],
    });
    const injectedRecalled = makeMessage({
      groupId: 'g-m84-fallback',
      messageId: 'msg-recalled-leak',
      sessionGeneration: 1,
      recalled: true,
      timestamp: BASE_TIME - 300,
      segments: [{ type: 'text', text: 'RECALLED_FALLBACK_SECRET' }],
    });
    let corruptReads = 0;
    const corruptMessage: ChatMessage = {
      platform: 'sim',
      groupId: 'g-m84-fallback',
      messageId: 'msg-corrupt-segments',
      sessionGeneration: 1,
      sender: { userId: 'u-bob', nickname: '乙' },
      timestamp: BASE_TIME - 200,
      get segments(): Segment[] {
        corruptReads += 1;
        if (corruptReads === 1) {
          throw new Error('simulated_context_selection_failure');
        }
        return [{ type: 'text', text: '同代次降级保留消息_FALLBACK_KEEP' }];
      },
      isSelf: false,
    };

    const wrappedStore: Store = new Proxy(backingStore, {
      get(target, property) {
        if (property === 'recentMessagesInSession') {
          return async (params: Parameters<NonNullable<Store['recentMessagesInSession']>>[0]) => {
            const storedMessages = await target.recentMessagesInSession(params);
            return [
              injectedWrongGroup,
              injectedPriorGen,
              injectedRecalled,
              corruptMessage,
              ...storedMessages,
            ];
          };
        }
        const member = Reflect.get(target, property, target) as unknown;
        return typeof member === 'function'
          ? (member as (...args: unknown[]) => unknown).bind(target)
          : member;
      },
    });

    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['小橘'],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 20,
      tiers: {
        ...defaults.tiers,
        normal: {
          ...defaults.tiers.normal,
          allowNonMention: false,
          baseProbability: 0,
          debounceMs: 0,
          maxCoalesceMs: 0,
        },
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
    };
    const responderInputs: RespondTurnInput[] = [];
    const sessionLogs: SessionLogEntry[] = [];
    const adapter = {
      platform: 'sim' as const,
      selfUserId: 'bot-m84-fb',
      onEvent: () => () => undefined,
      sendGroupMessage: () => Promise.resolve({ messageId: 'fb-sent-1', timestamp: clock.now() }),
    };
    const speakGate = new SpeakGate({
      selfUserId: 'bot-m84-fb',
      behavior,
      allowedGroups: ['g-m84-fallback'],
      clock,
      store: wrappedStore,
      random: () => 0.99,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const session = new GroupSession({
      platform: 'sim',
      groupId: 'g-m84-fallback',
      selfUserId: 'bot-m84-fb',
      botNickname: '小橘',
      store: wrappedStore,
      speakGate,
      responder: {
        respond: (input) => {
          responderInputs.push(input);
          return Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: '回退正常回复' }],
            llmCalled: true,
          });
        },
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      clock,
      onLog: (entry) => sessionLogs.push(entry),
    });

    try {
      await session.flushQueue();
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m84-fallback',
          messageId: 'msg-valid-gen1',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '同代次安全事实_SAFE_GEN1_FACT' }],
        }),
      });
      await clock.advanceBy(1_000);
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: 'g-m84-fallback',
          messageId: 'msg-trigger-fb',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'bot-m84-fb', name: '小橘' },
            { type: 'text', text: ' 确认下当前会话事实' },
          ],
        }),
      });
      await clock.advanceBy(50);
      await session.waitForTurnIdle();

      expect(responderInputs).toHaveLength(1);
      const receivedIds = responderInputs[0]!.messages.map((item) => item.messageId);
      expect(receivedIds).toContain('msg-valid-gen1');
      expect(receivedIds).toContain('msg-corrupt-segments');
      expect(receivedIds).toContain('msg-trigger-fb');
      expect(receivedIds).not.toContain('msg-wrong-group-leak');
      expect(receivedIds).not.toContain('msg-prior-gen-leak');
      expect(receivedIds).not.toContain('msg-recalled-leak');
      expect(
        sessionLogs.some(
          (entry) =>
            entry.kind === 'warning' && entry.data?.['reason'] === 'context_selection_fallback',
        ),
      ).toBe(true);
    } finally {
      await session.stop();
      scheduler.stop();
      await backingStore.close();
    }
  });

  it('M8-4 keeps PreSendJudge context topic-filtered, preserves @ permission and senderDisplayNames independence, and blocks same-sender topic_shifted continuation', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const defaults = createDefaultBehaviorConfig();
    const behavior: BehaviorConfig = {
      ...defaults,
      aliases: ['小橘', 'mio'],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 20,
      conversationContinuation: {
        ...defaults.conversationContinuation,
        enabled: true,
        ttlMs: 120_000,
      },
      semanticJudgment: {
        ...defaults.semanticJudgment,
        enabled: true,
        timeoutMs: 5_000,
        maxCallsPerMinute: 6,
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: true,
        directMentionWaitMs: 0,
        followUpWaitMs: 0,
        questionWaitMs: 0,
        preSendReevalEnabled: true,
        preSendUseSemanticJudge: true,
      },
    };
    const humanize = {
      ...createDefaultHumanizeConfig(),
      firstDelayBaseMs: 500,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 500,
    };

    const gateRequests: LlmChatRequest[] = [];
    const responderInputs: RespondTurnInput[] = [];
    const sends: OutgoingMessage[] = [];
    const adapter = {
      platform: 'qqbot' as const,
      selfUserId: 'bot-m84-ps',
      onEvent: () => () => undefined,
      getMemberInfo: (groupId: string, userId: string) =>
        Promise.resolve(
          groupId === 'g-m84-ps' && (userId === 'u-alice' || userId === 'u-bob')
            ? {
                groupId,
                userId,
                nickname: userId === 'u-bob' ? '老王' : '甲',
              }
            : null,
        ),
      sendGroupMessage: (_groupId: string, message: OutgoingMessage) => {
        sends.push(message);
        return Promise.resolve({
          messageId: `m84-ps-sent-${sends.length}`,
          timestamp: clock.now(),
        });
      },
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const gateClient: LlmClient = {
      provider: 'fake-m84-presend',
      kind: 'openai',
      model: 'gate-mini',
      chat: (request) => {
        gateRequests.push(request);
        return Promise.resolve({
          text: JSON.stringify({
            status: 'still_valid',
            evidenceStrength: 'strong',
            newInfoRelation: 'same_topic',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        });
      },
    };
    const semanticJudge = new SemanticJudge({
      config: behavior.semanticJudgment,
      llmClient: gateClient,
      budgetLedger,
      clock,
    });
    const speakGate = new SpeakGate({
      selfUserId: 'bot-m84-ps',
      behavior,
      allowedGroups: ['g-m84-ps'],
      clock,
      store,
      random: () => 0.99,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    });
    const session = new GroupSession({
      platform: 'qqbot',
      groupId: 'g-m84-ps',
      selfUserId: 'bot-m84-ps',
      botNickname: '小橘',
      store,
      speakGate,
      semanticJudge,
      getMemberInfo: adapter.getMemberInfo,
      responder: {
        respond: (input) => {
          responderInputs.push(input);
          return Promise.resolve({
            outcome: 'send_messages',
            firstOutcome: 'send_messages',
            finalOutcome: 'send_messages',
            retried: false,
            protocolMode: 'tools',
            messages: [{ text: '你用的什么 Redis 版本？' }],
            llmCalled: true,
          });
        },
      },
      sendScheduler: scheduler,
      behavior,
      humanize,
      clock,
    });

    try {
      await store.insertMessage(
        makeMessage({
          platform: 'qqbot',
          groupId: 'g-m84-ps',
          messageId: 'ps-old-unrelated',
          sender: { userId: 'u-bob', nickname: '老王' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '上周旅游照片整理完了_OLD_TRAVEL_NOISE' }],
        }),
      );
      await clock.advanceBy(15 * 60_000);
      await store.insertMessage(
        makeMessage({
          platform: 'qqbot',
          groupId: 'g-m84-ps',
          messageId: 'ps-interleaved-noise',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '晚上吃烤串还是火锅_INTERLEAVED_FOOD_NOISE' }],
        }),
      );
      await clock.advanceBy(2_000);
      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m84-ps',
          messageId: 'ps-redis-trigger',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'bot-m84-ps', name: '小橘' },
            { type: 'text', text: ' Redis 哨兵主从切换超时怎么排查？' },
          ],
        }),
      });
      await clock.advanceBy(100);

      expect(responderInputs).toHaveLength(1);
      expect(responderInputs[0]?.messages.map((item) => item.messageId)).toEqual([
        'ps-redis-trigger',
      ]);
      const allowedAt = responderInputs[0]?.allowedAtUserIds;
      const allowedAtList = allowedAt !== undefined ? [...allowedAt] : [];
      expect(allowedAtList).toContain('u-bob');
      expect(responderInputs[0]?.senderDisplayNames?.get('qqbot\0u-bob')).toBe('老王');

      await session.handleEvent({
        type: 'message.created',
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m84-ps',
          messageId: 'ps-redis-peer-update',
          sender: { userId: 'u-bob', nickname: '老王' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'Redis 哨兵日志显示 quorum 没凑够' }],
        }),
      });
      await clock.advanceBy(1_000);
      await session.waitForTurnIdle();

      expect(gateRequests).toHaveLength(1);
      const preSendSerialized = JSON.stringify(gateRequests[0]);
      expect(preSendSerialized).toContain('Redis 哨兵主从切换超时怎么排查');
      expect(preSendSerialized).toContain('quorum 没凑够');
      expect(preSendSerialized).not.toContain('OLD_TRAVEL_NOISE');
      expect(preSendSerialized).not.toContain('INTERLEAVED_FOOD_NOISE');

      expect(speakGate.getContinuationSnapshot('qqbot', 'g-m84-ps').openThreads).toHaveLength(1);
      const contEval = speakGate.peekContinuation(
        makeMessage({
          platform: 'qqbot',
          groupId: 'g-m84-ps',
          messageId: 'ps-alice-new-topic',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now() + 5_000,
          segments: [{ type: 'text', text: 'mio，周末去京都看红叶住哪片区域方便？' }],
        }),
        {
          strength: 'weak',
          signals: [{ kind: 'alias', strength: 'weak', detail: 'mio' }],
          isDirectMention: false,
          hasWeakSignal: true,
          ignoredAsSelf: false,
          ignoredAsKnownBot: false,
          replyTargetIsSelf: false,
        },
      );
      expect(contEval).toEqual({ status: 'none', noneReason: 'topic_shifted' });
    } finally {
      await session.stop();
      scheduler.stop();
      await store.close();
    }
  });
});
