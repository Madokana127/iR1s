import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock, SimAdapter } from '../src/adapters/sim/index.js';
import {
  APP_SLUG,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultHumanizeConfig,
} from '../src/config/index.js';
import type { MemoryConfig } from '../src/config/schema.js';
import type { ChatMessage } from '../src/core/events.js';
import { parsePersonaMarkdown } from '../src/core/persona.js';
import { computePersonaVersion } from '../src/core/persona-state.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import { MEMORY_BUDGET_GROUP_KEY } from '../src/memory/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import {
  DEFAULT_MIGRATIONS,
  readUserVersion,
  runMigrations,
  SqliteStore,
} from '../src/store/index.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const BASE_TIME = Math.floor(1_765_000_000_000 / HOUR_MS) * HOUR_MS;

const SELF_BOT_ID = 'sim-bot';
const ADMIN_USER_ID = 'sim-admin';
const GROUP_A = 'group-a';
const GROUP_B = 'group-b';

const PERSONA_V1_MD = [
  '# 小橘',
  '',
  '## 性格',
  '傲娇猫娘，喜欢自称本喵并轻快吐槽。',
  '',
  '## 说话风格',
  '句尾经常带喵，短句活泼。',
  '',
].join('\n');

const PERSONA_V2_MD = [
  '# 小橘',
  '',
  '## 性格',
  '冷静克制的技术顾问，客观务实。',
  '',
  '## 说话风格',
  '简洁直白，绝不使用卖萌口癖。',
  '',
].join('\n');

const PERSONA_V3_MD = [
  '# 青羽',
  '',
  '## 性格',
  '沉稳友善的运维值班助手，条理清晰。',
  '',
  '## 说话风格',
  '平实准确，先给结论再给步骤。',
  '',
].join('\n');

const BROKEN_PERSONA_MD = '# 只有标题没有正文\n<!-- comment only -->\n';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

type MemoryOverrides = Omit<Partial<MemoryConfig>, 'summary' | 'profiles'> & {
  readonly summary?: Partial<MemoryConfig['summary']>;
  readonly profiles?: Partial<MemoryConfig['profiles']>;
};

function extractUserText(request: LlmChatRequest | undefined): string {
  if (request === undefined) {
    return '';
  }
  const content = request.messages[0]?.content;
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

function extractAliasForMarker(userText: string, marker: string): string {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\[(u\\d+)\\][^\\n]*${escaped}`).exec(userText);
  if (match?.[1] === undefined) {
    throw new Error(`Could not find alias for marker "${marker}" in:\n${userText}`);
  }
  return match[1];
}

function makeToolReply(
  index: number,
  texts: readonly string[],
  usage: { inputTokens: number; outputTokens: number } = { inputTokens: 80, outputTokens: 20 },
): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: `m85-chat-call-${index}`,
        name: 'send_messages',
        arguments: { messages: texts.map((text) => ({ text })) },
      },
    ],
    stopReason: 'tool_use',
    usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
  };
}

function makeMemoryJsonResponse(
  body: unknown,
  usage: { inputTokens: number; outputTokens: number } = { inputTokens: 200, outputTokens: 50 },
): LlmChatResponse {
  return {
    text: typeof body === 'string' ? body : JSON.stringify(body),
    toolCalls: [],
    stopReason: 'stop',
    usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
  };
}

class DualRecordingLlmClient implements LlmClient {
  public readonly provider = 'fake-m85';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-m85-model';
  public readonly chatRequests: LlmChatRequest[] = [];
  public readonly memoryRequests: LlmChatRequest[] = [];

  constructor(
    private readonly handlers: {
      readonly onChat?: (
        request: LlmChatRequest,
        index: number,
      ) => LlmChatResponse | Promise<LlmChatResponse>;
      readonly onMemory?: (
        request: LlmChatRequest,
        index: number,
      ) => LlmChatResponse | Promise<LlmChatResponse>;
    },
  ) {}

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const system = request.system ?? '';
    if (system.includes('记忆整理')) {
      this.memoryRequests.push(request);
      if (this.handlers.onMemory !== undefined) {
        return Promise.resolve(this.handlers.onMemory(request, this.memoryRequests.length));
      }
      return Promise.resolve(makeMemoryJsonResponse({ summary: '默认合成摘要' }));
    }

    this.chatRequests.push(request);
    if (this.handlers.onChat !== undefined) {
      return Promise.resolve(this.handlers.onChat(request, this.chatRequests.length));
    }
    return Promise.resolve(
      makeToolReply(this.chatRequests.length, [`回应-${this.chatRequests.length}`]),
    );
  }
}

function makeMessage(params: {
  readonly groupId: string;
  readonly messageId: string;
  readonly userId: string;
  readonly nickname: string;
  readonly timestamp: number;
  readonly text?: string;
  readonly segments?: ChatMessage['segments'];
  readonly replyToMessageId?: string;
}): ChatMessage {
  return {
    platform: 'sim',
    groupId: params.groupId,
    messageId: params.messageId,
    sender: { userId: params.userId, nickname: params.nickname },
    timestamp: params.timestamp,
    segments: params.segments ?? [{ type: 'text', text: params.text ?? '' }],
    ...(params.replyToMessageId !== undefined ? { replyToMessageId: params.replyToMessageId } : {}),
    isSelf: false,
  };
}

function makeMentionMessage(params: {
  readonly groupId: string;
  readonly messageId: string;
  readonly userId: string;
  readonly nickname: string;
  readonly botName: string;
  readonly timestamp: number;
  readonly text: string;
  readonly replyToMessageId?: string;
}): ChatMessage {
  const segments: ChatMessage['segments'] = [
    ...(params.replyToMessageId !== undefined
      ? [{ type: 'reply' as const, messageId: params.replyToMessageId }]
      : []),
    { type: 'at' as const, userId: SELF_BOT_ID, name: params.botName },
    { type: 'text' as const, text: ` ${params.text}` },
  ];
  return makeMessage({
    groupId: params.groupId,
    messageId: params.messageId,
    userId: params.userId,
    nickname: params.nickname,
    timestamp: params.timestamp,
    segments,
    ...(params.replyToMessageId !== undefined ? { replyToMessageId: params.replyToMessageId } : {}),
  });
}

function buildConfig(options: {
  readonly dataDir: string;
  readonly personaFile: string;
  readonly allowlist?: readonly string[];
  readonly memory?: MemoryOverrides;
  readonly maxSessions?: number;
  readonly dailyMaxMessages?: number;
  readonly dailyTokens?: number;
}) {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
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
          name: 'fake-m85',
          kind: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-m85-test-only',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-m85', model: 'fake-m85-model' },
        vision: { provider: 'fake-m85', model: 'fake-m85-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [...(options.allowlist ?? [GROUP_A])] },
    persona: { file: options.personaFile },
    admin: { users: [{ platform: 'sim', userId: ADMIN_USER_ID }], commandPrefix: '/' },
    logging: { level: 'debug', format: 'json', timestamp: 'off' },
    budget: {
      dailyTokens: options.dailyTokens ?? 100_000,
      perGroupDailyTokens: null,
      reservedForMentionsRatio: 0.1,
      degradeAction: 'silent',
    },
    behavior: {
      ...behaviorDefaults,
      activity: 'normal',
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      mentionDebounceMs: 0,
      contextMessages: 20,
      maxSessions: options.maxSessions ?? 16,
      sessionIdleTtlMs: 60_000,
      tiers: {
        quiet: { ...tier },
        normal: { ...tier },
        lively: { ...tier },
      },
      personaParticipation: { ...behaviorDefaults.personaParticipation, enabled: false },
      dynamicTiming: { ...behaviorDefaults.dynamicTiming, enabled: false },
      conversationContinuation: { ...behaviorDefaults.conversationContinuation, enabled: false },
      semanticJudgment: { ...behaviorDefaults.semanticJudgment, enabled: false },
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
      mediaDelayMs: 0,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
    },
    send: {
      accountPerMinute: 1_000,
      groupPerMinute: 1_000,
      dailyMaxMessages: options.dailyMaxMessages ?? 1_000,
    },
    media: { enabled: false },
    memory: {
      enabled: true,
      summary: {
        minNewMessages: 3,
        minIntervalMinutes: 30,
        maxChars: 600,
        ...options.memory?.summary,
      },
      profiles: {
        enabled: true,
        maxCharsPerMember: 300,
        maxMembersInjected: 6,
        expireDays: 60,
        ...options.memory?.profiles,
      },
      ...(options.memory?.privacyFilter !== undefined
        ? { privacyFilter: options.memory.privacyFilter }
        : {}),
      ...(options.memory?.hourlyMaxTokens !== undefined
        ? { hourlyMaxTokens: options.memory.hourlyMaxTokens }
        : {}),
      ...(options.memory?.maxJobInputTokens !== undefined
        ? { maxJobInputTokens: options.memory.maxJobInputTokens }
        : {}),
    },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  });
}

async function settleRuntime(runtime: BotRuntime, clock: ManualClock): Promise<void> {
  for (let round = 0; round < 60; round += 1) {
    await runtime.flushEvents();
    await clock.flush(4);
    await runtime.flushEvents();
    const sessions = runtime.sessionManager.listSessions();
    if (
      sessions.every((session) => {
        const state = session.getState();
        return state === 'idle' || state === 'cooldown' || state === 'stopped';
      })
    ) {
      await runtime.waitForSessionsIdle();
      return;
    }
  }
  await runtime.waitForSessionsIdle();
}

async function until(
  clock: ManualClock,
  predicate: () => Promise<boolean> | boolean,
): Promise<void> {
  for (let i = 0; i < 4_000; i += 1) {
    if (await predicate()) {
      return;
    }
    await clock.flush(4);
  }
  expect(await predicate()).toBe(true);
}

describe('M8-5-1: persona hot reload and invalid fallback preserve memory, optout/forget, and raw history', () => {
  it('keeps group summary, member notes, optout, clear tombstone, and raw history intact across valid reload, invalid fallback, and recovery', async () => {
    const root = createTempDir('m85-1');
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'ir1s.db');
    const personaFile = path.join(root, 'persona.md');
    writeFileSync(personaFile, PERSONA_V1_MD, 'utf8');

    const versionV1 = computePersonaVersion(parsePersonaMarkdown(PERSONA_V1_MD, personaFile));
    const versionV2 = computePersonaVersion(parsePersonaMarkdown(PERSONA_V2_MD, personaFile));
    const versionV3 = computePersonaVersion(parsePersonaMarkdown(PERSONA_V3_MD, personaFile));

    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: dbPath });
    let memoryPhase = 0;
    const llm = new DualRecordingLlmClient({
      onMemory: () => {
        memoryPhase += 1;
        if (memoryPhase === 1) {
          return makeMemoryJsonResponse({
            summary: '群摘要V1：团队讨论了灰度发布流程',
            notes: [
              { member: 'u1', note: 'Alice负责前端构建' },
              { member: 'u2', note: 'Bob负责测试脚本' },
            ],
          });
        }
        return makeMemoryJsonResponse({
          summary: '群摘要V2：热更新后继续完善监控告警',
          notes: [
            { member: 'u1', note: 'Alice负责前端构建与监控面板' },
            { member: 'u2', note: '不该为已退出Bob写入备注' },
          ],
        });
      },
      onChat: (_req, index) => makeToolReply(index, [`聊天回应-${index}`]),
    });

    const runtime = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A],
        memory: { summary: { minNewMessages: 4, minIntervalMinutes: 30 } },
      }),
      store,
      llmClient: llm,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime.start();
      expect(runtime.personaVersion).toBe(versionV1);

      const adapter = runtime.adapter as SimAdapter;
      for (const [id, uid, nick, text] of [
        ['m1-a1', 'user-alice', 'Alice', '灰度发布前先做构建检查_RAW_HIST_1'],
        ['m1-b1', 'user-bob', 'Bob', '测试脚本已覆盖回归用例_RAW_HIST_2'],
        ['m1-a2', 'user-alice', 'Alice', '前端发布窗口定在周四'],
        ['m1-b2', 'user-bob', 'Bob', '回归环境已经就绪'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime, clock);

      // Run memory job to populate real summary + Alice & Bob notes.
      expect(await runtime.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(llm.memoryRequests).toHaveLength(1);
      const summaryBeforeReload = await store.getGroupSummary({
        platform: 'sim',
        groupId: GROUP_A,
      });
      expect(summaryBeforeReload?.summary).toBe('群摘要V1：团队讨论了灰度发布流程');
      expect(await store.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toHaveLength(2);

      // Bob runs /forget me before persona hot reload.
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 'm1-bob-forget',
          userId: 'user-bob',
          nickname: 'Bob',
          timestamp: clock.now(),
          text: '/forget me',
        }),
      });
      await runtime.flushEvents();
      expect(
        await store.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);
      expect(
        (await store.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).map((n) => n.userId),
      ).toEqual(['user-alice']);

      // Baseline chat turn under V1 persona.
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'm1-turn-v1',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '确认下灰度发布节奏',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(llm.chatRequests).toHaveLength(1);
      expect(llm.chatRequests[0]?.system ?? '').toContain('傲娇猫娘');
      expect(llm.chatRequests[0]?.system ?? '').not.toContain('[群聊记忆]');
      const v1UserText = extractUserText(llm.chatRequests[0]);
      expect(v1UserText).toContain('[群聊记忆]');
      expect(v1UserText).toContain('群摘要V1：团队讨论了灰度发布流程');
      expect(v1UserText).toContain('Alice负责前端构建');
      expect(v1UserText).not.toContain('Bob负责测试脚本');

      // 1) Valid hot reload: V1 -> V2.
      writeFileSync(personaFile, PERSONA_V2_MD, 'utf8');
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'm1-turn-v2',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '热更新后继续聊灰度监控',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(runtime.personaVersion).toBe(versionV2);
      expect(llm.chatRequests).toHaveLength(2);
      expect(llm.chatRequests[1]?.system ?? '').toContain('冷静克制的技术顾问');
      expect(llm.chatRequests[1]?.system ?? '').not.toContain('[群聊记忆]');
      const v2UserText = extractUserText(llm.chatRequests[1]);
      expect(v2UserText).toContain('群摘要V1：团队讨论了灰度发布流程');
      expect(v2UserText).toContain('Alice负责前端构建');
      expect(v2UserText).not.toContain('Bob负责测试脚本');

      // Store state unchanged by hot reload.
      expect(await store.getGroupSummary({ platform: 'sim', groupId: GROUP_A })).toEqual(
        summaryBeforeReload,
      );
      expect(
        await store.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);

      // Run a second memory job after reload: optout for Bob must still be enforced.
      await clock.advanceBy(31 * MINUTE_MS);
      for (const [id, uid, nick, text] of [
        ['m1-post-a1', 'user-alice', 'Alice', '我在补监控告警面板'],
        ['m1-post-b1', 'user-bob', 'Bob', '我这边补充了告警阈值测试'],
        ['m1-post-a2', 'user-alice', 'Alice', '面板指标已接入'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime, clock);
      expect(await runtime.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(llm.memoryRequests).toHaveLength(2);
      const memReq2User = extractUserText(llm.memoryRequests[1]);
      expect(memReq2User).toContain('群摘要V1：团队讨论了灰度发布流程');
      expect(memReq2User).toContain('u1: Alice负责前端构建');
      expect(memReq2User).toContain('[群友] 我这边补充了告警阈值测试');
      const summaryV2 = await store.getGroupSummary({ platform: 'sim', groupId: GROUP_A });
      expect(summaryV2?.summary).toBe('群摘要V2：热更新后继续完善监控告警');
      expect(await store.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toEqual([
        expect.objectContaining({
          userId: 'user-alice',
          note: 'Alice负责前端构建与监控面板',
        }),
      ]);

      // 2) Invalid persona file -> fallback keeps V2 and preserves all memory & history.
      writeFileSync(personaFile, BROKEN_PERSONA_MD, 'utf8');
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'm1-turn-broken',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '坏文件回退后监控面板状态如何？',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(runtime.personaVersion).toBe(versionV2);
      expect(llm.chatRequests).toHaveLength(3);
      expect(llm.chatRequests[2]?.system ?? '').toContain('冷静克制的技术顾问');
      const brokenUserText = extractUserText(llm.chatRequests[2]);
      expect(brokenUserText).toContain('群摘要V2：热更新后继续完善监控告警');
      expect(brokenUserText).toContain('Alice负责前端构建与监控面板');
      expect(brokenUserText).not.toContain('不该为已退出Bob写入备注');
      expect(await store.getGroupSummary({ platform: 'sim', groupId: GROUP_A })).toEqual(summaryV2);
      expect(
        await store.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);

      // 3) /forget group clears summary+notes (leaves watermark & optout & raw history),
      //    then persona recovers to V3 without resurrecting summary.
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 'm1-admin-forget-group',
          userId: ADMIN_USER_ID,
          nickname: '管理员',
          timestamp: clock.now(),
          text: '/forget group',
        }),
      });
      await runtime.flushEvents();
      const tombstone = await store.getGroupSummary({ platform: 'sim', groupId: GROUP_A });
      expect(tombstone?.summary).toBe('');
      expect(tombstone?.coveredUntilId).toBeGreaterThan(summaryV2!.coveredUntilId);

      writeFileSync(personaFile, PERSONA_V3_MD, 'utf8');
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'm1-turn-v3-after-clear',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '青羽',
          timestamp: clock.now(),
          text: '恢复成青羽后再问下运维监控',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(runtime.personaVersion).toBe(versionV3);
      expect(llm.chatRequests).toHaveLength(4);
      expect(llm.chatRequests[3]?.system ?? '').toContain('沉稳友善的运维值班助手');
      const v3UserText = extractUserText(llm.chatRequests[3]);
      expect(v3UserText).not.toContain('[群聊记忆]');
      expect(v3UserText).not.toContain('群摘要V2');
      expect(v3UserText).not.toContain('Alice负责前端构建');

      // Background memory run sees watermark and makes zero extra memory calls.
      expect(await runtime.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'nothing_due',
      });
      expect(llm.memoryRequests).toHaveLength(2);
      expect(await store.getGroupSummary({ platform: 'sim', groupId: GROUP_A })).toEqual(tombstone);
      expect(
        await store.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);

      // Raw history boundary preserved end-to-end.
      const rawHistory = await store.recentMessages(GROUP_A, 50, 'sim');
      expect(rawHistory.some((m) => m.messageId === 'm1-a1')).toBe(true);
      expect(rawHistory.some((m) => m.messageId === 'm1-b1')).toBe(true);
      expect(
        (await store.searchText('RAW_HIST_1', { platform: 'sim', groupId: GROUP_A })).length,
      ).toBe(1);
    } finally {
      await runtime.stop();
      await store.close();
    }
  });
});

describe('M8-5-2: M8-2 stale/legacy persona self-replies and M8-3 old sessionGeneration coexist with long-term memory', () => {
  it('isolates both M8-2 old-persona self-replies and M8-3 old sessionGeneration in model inputs while keeping raw history, quotes, and long-term memory', async () => {
    const root = createTempDir('m85-2');
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'ir1s.db');
    const personaFile = path.join(root, 'persona.md');
    writeFileSync(personaFile, PERSONA_V1_MD, 'utf8');

    const versionV1 = computePersonaVersion(parsePersonaMarkdown(PERSONA_V1_MD, personaFile));
    const versionV2 = computePersonaVersion(parsePersonaMarkdown(PERSONA_V2_MD, personaFile));

    // Seed a genuine v15 database with legacy (persona_version = NULL, session_generation = 0) rows.
    mkdirSync(dataDir, { recursive: true });
    const seedDb = new DatabaseSync(dbPath);
    try {
      const migrated = runMigrations(seedDb, DEFAULT_MIGRATIONS.slice(0, 15));
      expect(migrated.currentVersion).toBe(15);
      seedDb
        .prepare(
          `INSERT INTO messages (
            platform, group_id, message_id, sender_id, sender_name, timestamp,
            segments_json, text_plain, reply_to, is_self
          ) VALUES
            ('sim', 'group-a', 'legacy-human-0', 'user-bob', 'Bob', ?, '[{"type":"text","text":"遗留事实：旧机房在大阪_LEGACY_HUMAN"}]', '遗留事实：旧机房在大阪_LEGACY_HUMAN', NULL, 0),
            ('sim', 'group-a', 'legacy-self-0', 'sim-bot', '小橘', ?, '[{"type":"text","text":"本喵旧库遗留发言_LEGACY_SELF_TONE"}]', '本喵旧库遗留发言_LEGACY_SELF_TONE', NULL, 1)`,
        )
        .run(BASE_TIME - 60_000, BASE_TIME - 50_000);
    } finally {
      seedDb.close();
    }

    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: dbPath });
    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(readUserVersion(verifyDb)).toBe(18);
    } finally {
      verifyDb.close();
    }

    const llm = new DualRecordingLlmClient({
      onMemory: (request) => {
        const userText = extractUserText(request);
        const aliceAlias = extractAliasForMarker(userText, 'GEN0_FACT');
        const bobAlias = extractAliasForMarker(userText, 'LEGACY_HUMAN');
        return makeMemoryJsonResponse({
          summary: '长期摘要A：核心网关集群位于东京节点',
          notes: [
            { member: aliceAlias, note: 'Alice长期使用MacBook' },
            { member: bobAlias, note: 'Bob长期使用ArchLinux' },
          ],
        });
      },
      onChat: (request, index) => {
        const userText = extractUserText(request);
        if (userText.includes('GEN1_V2_QUOTE_G0')) {
          return makeToolReply(index, [`跨代引用答复-${index}`]);
        }
        if (userText.includes('GEN1_V2_QUOTE_V1')) {
          return makeToolReply(index, ['新版冷静确认8443端口_GEN1_V2_BOT_TEXT']);
        }
        if (userText.includes('GEN1_V1_TRIGGER')) {
          return makeToolReply(index, ['本喵记下8443端口喵_GEN1_V1_BOT_TONE']);
        }
        if (userText.includes('GEN0_TRIGGER')) {
          return makeToolReply(index, ['本喵收到GEN0配置喵_GEN0_V1_BOT']);
        }
        return makeToolReply(index, [`稳妥答复-${index}`]);
      },
    });

    const runtime = await BotRuntime.create({
      config: buildConfig({ dataDir, personaFile, allowlist: [GROUP_A] }),
      store,
      llmClient: llm,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime.start();
      const adapter = runtime.adapter as SimAdapter;

      // Generate real long-term memory first so legacy (persona_version = NULL) self-reply
      // directly coexists with long-term memory in gen 0, then verify gen 0 turn quoting legacy self.
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 'g0-alice-1',
          userId: 'user-alice',
          nickname: 'Alice',
          timestamp: clock.now(),
          text: '我用 MacBook 调试东京核心网关_GEN0_FACT',
        }),
      });
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 'g0-bob-1',
          userId: 'user-bob',
          nickname: 'Bob',
          timestamp: clock.now(),
          text: '我在 ArchLinux 上查旧代日志_GEN0_BOB',
        }),
      });
      await settleRuntime(runtime, clock);

      // Generate real long-term memory (summary + Alice & Bob notes).
      expect(await runtime.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(llm.memoryRequests).toHaveLength(1);

      // Gen 0 under V1 explicitly quoting legacy (persona_version = NULL) self-reply while long-term memory is active.
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'g0-alice-mention',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          replyToMessageId: 'legacy-self-0',
          text: '先记一下东京核心网关_GEN0_TRIGGER',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(llm.chatRequests).toHaveLength(1);
      const gen0LegacyUser = extractUserText(llm.chatRequests[0]);
      expect(gen0LegacyUser).toContain('[历史机器人]: [历史机器人发言已省略]');
      expect(gen0LegacyUser).toContain('历史机器人发言已省略');
      expect(gen0LegacyUser).not.toContain('LEGACY_SELF_TONE');
      expect(gen0LegacyUser).toContain('[群聊记忆]');
      expect(gen0LegacyUser).toContain('长期摘要A：核心网关集群位于东京节点');
      expect(gen0LegacyUser).toContain('Alice长期使用MacBook');

      // M8-3: /new advances group-a to generation 1.
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 'g0-admin-new',
          userId: ADMIN_USER_ID,
          nickname: '管理员',
          timestamp: clock.now(),
          text: '/new',
        }),
      });
      await runtime.flushEvents();
      expect(runtime.sessionManager.getSession(GROUP_A)?.getSessionGeneration()).toBe(1);

      // Gen 1 under Persona V1: Alice speaks and bot replies with V1 tone.
      await clock.advanceBy(1_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'g1-alice-v1',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '新会话记录端口 8443_GEN1_V1_TRIGGER',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(llm.chatRequests).toHaveLength(2);

      const storedGen1 = await store.recentMessagesInSession({
        platform: 'sim',
        groupId: GROUP_A,
        limit: 20,
        sessionGeneration: 1,
      });
      const gen1V1BotMsg = storedGen1.find(
        (m) =>
          m.isSelf &&
          m.segments.some((s) => s.type === 'text' && s.text.includes('GEN1_V1_BOT_TONE')),
      );
      expect(gen1V1BotMsg).toBeDefined();
      expect(gen1V1BotMsg?.personaVersion).toBe(versionV1);
      expect(gen1V1BotMsg?.sessionGeneration).toBe(1);

      // M8-1/M8-2: hot-reload persona from V1 to V2 (same name, different style) inside Gen 1.
      writeFileSync(personaFile, PERSONA_V2_MD, 'utf8');

      // Turn A under V2: explicitly quote Gen 1 V1 bot self-reply!
      await clock.advanceBy(2_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'g1-alice-v2-quote-v1',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          replyToMessageId: gen1V1BotMsg!.messageId,
          text: '刚才8443端口配置帮我再核对下_GEN1_V2_QUOTE_V1',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(runtime.personaVersion).toBe(versionV2);
      expect(llm.chatRequests).toHaveLength(3);

      const v2TurnAReq = llm.chatRequests[2]!;
      expect(v2TurnAReq.system ?? '').toContain('冷静克制的技术顾问');
      expect(v2TurnAReq.system ?? '').not.toContain('[群聊记忆]');
      const v2TurnAUser = extractUserText(v2TurnAReq);
      // Gen 1 human fact kept; Gen 1 V1 self-reply & quote preview isolated; Gen 0 isolated.
      expect(v2TurnAUser).toContain('GEN1_V1_TRIGGER');
      expect(v2TurnAUser).toContain('GEN1_V2_QUOTE_V1');
      expect(v2TurnAUser).toContain('[历史机器人]');
      expect(v2TurnAUser).toContain('[历史机器人发言已省略]');
      expect(v2TurnAUser).toContain('历史机器人发言已省略');
      expect(v2TurnAUser).not.toContain('GEN1_V1_BOT_TONE');
      expect(v2TurnAUser).not.toContain('GEN0_FACT');
      expect(v2TurnAUser).not.toContain('GEN0_V1_BOT');
      expect(v2TurnAUser).not.toContain('LEGACY_HUMAN');
      expect(v2TurnAUser).not.toContain('LEGACY_SELF_TONE');
      // Long-term memory coexists in user untrusted block (Alice active in Gen 1; Bob not in Gen 1).
      expect(v2TurnAUser).toContain('[群聊记忆]');
      expect(v2TurnAUser).toContain('长期摘要A：核心网关集群位于东京节点');
      expect(v2TurnAUser).toContain('Alice长期使用MacBook');
      expect(v2TurnAUser).not.toContain('Bob长期使用ArchLinux');

      // Turn B under V2: explicitly quote Gen 0 message -> must NOT flow back; Gen 1 V2 self stays visible.
      await clock.advanceBy(2_000);
      await adapter.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'g1-alice-v2-quote-g0',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          replyToMessageId: 'g0-alice-1',
          text: '顺便确认8443端口和之前那条配置的关系_GEN1_V2_QUOTE_G0',
        }),
      });
      await settleRuntime(runtime, clock);
      expect(llm.chatRequests).toHaveLength(4);

      const v2TurnBUser = extractUserText(llm.chatRequests[3]);
      expect(v2TurnBUser).toContain('GEN1_V2_QUOTE_G0');
      expect(v2TurnBUser).toContain('[回复 #g0-alice-1]');
      expect(v2TurnBUser).toContain('[你(小橘)]');
      expect(v2TurnBUser).toContain('GEN1_V2_BOT_TEXT');
      expect(v2TurnBUser).not.toContain('GEN0_FACT');
      expect(v2TurnBUser).not.toContain('GEN1_V1_BOT_TONE');
      expect(v2TurnBUser).not.toContain('LEGACY_SELF_TONE');
      expect(v2TurnBUser).toContain('长期摘要A：核心网关集群位于东京节点');
      expect(v2TurnBUser).toContain('Alice长期使用MacBook');

      // Store retains raw unredacted history, replyTo links, persona versions, generations, and long-term memory.
      const rawAll = await store.recentMessages(GROUP_A, 50, 'sim');
      const legacySelf = rawAll.find((m) => m.messageId === 'legacy-self-0');
      expect(legacySelf?.personaVersion).toBeUndefined();
      expect(legacySelf?.sessionGeneration ?? 0).toBe(0);
      const rawGen1V1 = rawAll.find((m) => m.messageId === gen1V1BotMsg!.messageId);
      expect(rawGen1V1?.segments[0]).toEqual({
        type: 'text',
        text: '本喵记下8443端口喵_GEN1_V1_BOT_TONE',
      });
      expect(rawGen1V1?.personaVersion).toBe(versionV1);
      const rawGen1V2 = rawAll.find(
        (m) =>
          m.isSelf &&
          m.segments.some((s) => s.type === 'text' && s.text.includes('GEN1_V2_BOT_TEXT')),
      );
      expect(rawGen1V2?.personaVersion).toBe(versionV2);
      expect(rawGen1V2?.sessionGeneration).toBe(1);
      const quoteV1Row = await store.getMessage({
        platform: 'sim',
        groupId: GROUP_A,
        messageId: 'g1-alice-v2-quote-v1',
      });
      expect(quoteV1Row?.replyToMessageId).toBe(gen1V1BotMsg!.messageId);
      const quoteG0Row = await store.getMessage({
        platform: 'sim',
        groupId: GROUP_A,
        messageId: 'g1-alice-v2-quote-g0',
      });
      expect(quoteG0Row?.replyToMessageId).toBe('g0-alice-1');

      // Turn C: no caller in src/ passes responder.contextFilter. Production generation isolation
      // is layered: (1) sqlite-store recentMessagesInSession's session_generation SQL predicate,
      // (2) session.ts loadMergedContextMessages filtering by generation after reading, and
      // (3) GroupSession passing sessionGeneration into selectRelevantContextMessages, validating
      // the selection result, and falling back to filterSafeSessionFallbackMessages when invalid.
      // Responder's own selected-message generation check is an optional secondary check that only
      // triggers when contextFilter is passed, and production has no caller passing it. Turn C
      // exercises that optional contextFilter branch to bypass the earlier layers and test
      // src/core/context-selection.ts in isolation (including explicitly quoted g0-alice-1 before
      // model input and memory participant selection); it is not production-path evidence, which
      // is covered by Turn A and Turn B above.
      expect(rawAll.some((m) => (m.sessionGeneration ?? 0) === 0)).toBe(true);
      expect(rawAll.some((m) => (m.sessionGeneration ?? 0) === 1)).toBe(true);
      const filteredRes = await runtime.responder.respond({
        platform: 'sim',
        groupId: GROUP_A,
        selfUserId: SELF_BOT_ID,
        persona: runtime.persona,
        personaVersion: versionV2,
        messages: rawAll,
        triggerMessage: quoteG0Row!,
        isDirectMention: true,
        contextFilter: {
          sessionGeneration: 1,
          botAliases: ['小橘'],
        },
      });
      expect(filteredRes.llmCalled).toBe(true);
      expect(llm.chatRequests).toHaveLength(5);

      const v2FilteredReq = llm.chatRequests[4]!;
      expect(v2FilteredReq.system ?? '').toContain('冷静克制的技术顾问');
      expect(v2FilteredReq.system ?? '').not.toContain('[群聊记忆]');
      const v2FilteredUser = extractUserText(v2FilteredReq);
      expect(v2FilteredUser).toContain('GEN1_V1_TRIGGER');
      expect(v2FilteredUser).toContain('GEN1_V2_BOT_TEXT');
      expect(v2FilteredUser).toContain('GEN1_V2_QUOTE_G0');
      expect(v2FilteredUser).toContain('[回复 #g0-alice-1]');
      expect(v2FilteredUser).toContain('[历史机器人]: [历史机器人发言已省略]');
      expect(v2FilteredUser).not.toContain('GEN1_V1_BOT_TONE');
      expect(v2FilteredUser).not.toContain('GEN0_FACT');
      expect(v2FilteredUser).not.toContain('GEN0_BOB');
      expect(v2FilteredUser).not.toContain('GEN0_V1_BOT');
      expect(v2FilteredUser).not.toContain('LEGACY_HUMAN');
      expect(v2FilteredUser).not.toContain('LEGACY_SELF_TONE');
      expect(v2FilteredUser).toContain('[群聊记忆]');
      expect(v2FilteredUser).toContain('长期摘要A：核心网关集群位于东京节点');
      expect(v2FilteredUser).toContain('Alice长期使用MacBook');
      expect(v2FilteredUser).not.toContain('Bob长期使用ArchLinux');

      expect((await store.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))?.summary).toBe(
        '长期摘要A：核心网关集群位于东京节点',
      );
      expect(
        (await store.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).map((n) => n.userId),
      ).toEqual(['user-alice', 'user-bob']);
    } finally {
      await runtime.stop();
      await store.close();
    }
  });
});

describe('M8-5-3: /new preserves memory jobs, watermarks, optout, budget/send guards; eviction and restart preserve cross-group isolation', () => {
  it('keeps in-flight memory job, watermark, optout, budget, and daily send cap across /new, and isolates generation/memory/persona/history across eviction and restart', async () => {
    const root = createTempDir('m85-3');
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'ir1s.db');
    const personaFile = path.join(root, 'persona.md');
    writeFileSync(personaFile, PERSONA_V1_MD, 'utf8');

    const versionV2 = computePersonaVersion(parsePersonaMarkdown(PERSONA_V2_MD, personaFile));
    const clock = new ManualClock(BASE_TIME);
    const hourStart = Math.floor(BASE_TIME / HOUR_MS) * HOUR_MS;

    let holdInFlightMemory = false;
    let enteredInFlightMemory = false;
    let resolveInFlightMemory: ((res: LlmChatResponse) => void) | undefined;

    const store1 = await SqliteStore.open({ path: dbPath });
    const llm1 = new DualRecordingLlmClient({
      onMemory: (request) => {
        const text = extractUserText(request);
        if (holdInFlightMemory) {
          enteredInFlightMemory = true;
          return new Promise<LlmChatResponse>((resolve) => {
            resolveInFlightMemory = resolve;
          });
        }
        if (text.includes('GROUP_B_SEED')) {
          return makeMemoryJsonResponse({
            summary: 'B群长期摘要：Rust网关节点在大阪',
            notes: [{ member: 'u1', note: 'Carol维护B群Rust网关' }],
          });
        }
        if (text.includes('POST_NEW_BATCH')) {
          const aliceAlias = extractAliasForMarker(text, 'POST_NEW_BATCH_1');
          return makeMemoryJsonResponse({
            summary: 'A群长期摘要第三版：重置后继续演进K8s发布',
            notes: [{ member: aliceAlias, note: 'Alice负责A群K8s发布' }],
          });
        }
        return makeMemoryJsonResponse({
          summary: 'A群长期摘要第一版：初始东京集群规划',
          notes: [
            { member: 'u1', note: 'Alice维护A群集群' },
            { member: 'u2', note: 'Bob曾参与A群联调' },
          ],
        });
      },
      onChat: (request, index) => {
        const text = extractUserText(request);
        if (text.includes('GB_V1_TURN') && !text.includes('GB_EVICT_A')) {
          return makeToolReply(index, ['本喵记下B群Rust喵_GB_V1_BOT_TONE']);
        }
        return makeToolReply(index, [`R1回应-${index}`]);
      },
    });

    const runtime1 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A, GROUP_B],
        maxSessions: 1,
        dailyMaxMessages: 7,
      }),
      store: store1,
      llmClient: llm1,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime1.start();
      const adapter1 = runtime1.adapter as SimAdapter;

      // Seed both groups and generate initial summaries + notes.
      for (const [id, uid, nick, text] of [
        ['s3-ga-1', 'user-alice', 'Alice', 'A群旧代初始讨论_GA_GEN0_SEED_1'],
        ['s3-ga-2', 'user-bob', 'Bob', 'A群旧代联调记录_GA_GEN0_SEED_2'],
        ['s3-ga-3', 'user-alice', 'Alice', 'A群旧代总结准备_GA_GEN0_SEED_3'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      for (const [id, text] of [
        ['s3-gb-1', 'B群初始讨论_GROUP_B_SEED_1'],
        ['s3-gb-2', 'B群节点规划_GROUP_B_SEED_2'],
        ['s3-gb-3', 'B群压测记录_GROUP_B_SEED_3'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_B,
            messageId: id,
            userId: 'user-carol',
            nickname: 'Carol',
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime1, clock);

      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(llm1.memoryRequests).toHaveLength(2);
      const wm1 = (await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))!
        .coveredUntilId;
      expect(wm1).toBeGreaterThan(0);

      // Bob opts out in group-a (consumes 1 admin send slot).
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 's3-bob-forget',
          userId: 'user-bob',
          nickname: 'Bob',
          timestamp: clock.now(),
          text: '/forget me',
        }),
      });
      await runtime1.flushEvents();
      expect(
        await store1.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);

      // Advance 31 min and queue batch 2 in group-a, then start an IN-FLIGHT memory job for group-a.
      await clock.advanceBy(31 * MINUTE_MS);
      for (const [id, uid, nick, text] of [
        ['s3-ga-b2-1', 'user-alice', 'Alice', 'A群第二批消息_INFLIGHT_BATCH_1'],
        ['s3-ga-b2-2', 'user-bob', 'Bob', 'Bob已退出后发言_INFLIGHT_BATCH_2'],
        ['s3-ga-b2-3', 'user-alice', 'Alice', 'A群第二批消息_INFLIGHT_BATCH_3'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime1, clock);

      holdInFlightMemory = true;
      const inFlightJobPromise = runtime1.memoryService!.runDueOnce();
      await until(clock, () => enteredInFlightMemory);
      holdInFlightMemory = false;

      const dayKey = runtime1.budgetLedger.getDayKey();
      const budgetBeforeNew = await store1.getBudgetUsage(dayKey);
      const dailySendBeforeNew = await store1.getDailySendCount(dayKey);
      const hourlyBeforeNew = await store1.getMemoryUsage(hourStart);

      // Admin executes /new on group-a WHILE memory job is in flight!
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 's3-admin-new-a',
          userId: ADMIN_USER_ID,
          nickname: '管理员',
          timestamp: clock.now(),
          text: '/new',
        }),
      });
      await runtime1.flushEvents();
      expect(runtime1.sessionManager.getSession(GROUP_A)?.getSessionGeneration()).toBe(1);

      // In-flight memory job was NOT aborted by /new; resolve it and verify watermark + optout!
      resolveInFlightMemory?.(
        makeMemoryJsonResponse({
          summary: 'A群长期摘要第二版：在途任务跨/new正常落盘',
          notes: [
            { member: 'u1', note: 'Alice继续负责A群部署' },
            { member: 'u2', note: '不应写入已退出Bob' },
          ],
        }),
      );
      expect(await inFlightJobPromise).toEqual({ ran: true, outcome: 'summary_written' });

      const summaryAfterInFlight = await store1.getGroupSummary({
        platform: 'sim',
        groupId: GROUP_A,
      });
      expect(summaryAfterInFlight?.summary).toBe('A群长期摘要第二版：在途任务跨/new正常落盘');
      expect(summaryAfterInFlight!.coveredUntilId).toBeGreaterThan(wm1);
      expect(
        await store1.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);
      expect(
        (await store1.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).map((n) => n.userId),
      ).toEqual(['user-alice']);

      // Budget, hourly memory usage, and daily send count were NOT cleared by /new.
      const budgetAfterNew = await store1.getBudgetUsage(dayKey);
      expect(budgetAfterNew.globalUsedTokens).toBeGreaterThan(budgetBeforeNew.globalUsedTokens);
      expect(budgetAfterNew.globalReservedTokens).toBe(0);
      expect(await store1.getDailySendCount(dayKey)).toBe(dailySendBeforeNew + 1);
      expect(await store1.getMemoryUsage(hourStart)).toBeGreaterThan(hourlyBeforeNew);

      // Follow-up memory job after /new must start strictly AFTER the preserved watermark.
      await clock.advanceBy(31 * MINUTE_MS);
      for (const [id, uid, nick, text] of [
        ['s3-ga-post-1', 'user-alice', 'Alice', '重置后K8s发布讨论_POST_NEW_BATCH_1'],
        ['s3-ga-post-2', 'user-bob', 'Bob', '重置后Bob匿名讨论_POST_NEW_BATCH_2'],
        ['s3-ga-post-3', 'user-alice', 'Alice', '重置后K8s发布讨论_POST_NEW_BATCH_3'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime1, clock);
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      const postNewMemPrompt = extractUserText(llm1.memoryRequests.at(-1));
      expect(postNewMemPrompt).toContain('POST_NEW_BATCH_1');
      expect(postNewMemPrompt).toContain('[群友] 重置后Bob匿名讨论_POST_NEW_BATCH_2');
      expect(postNewMemPrompt).not.toContain('INFLIGHT_BATCH_1');
      expect(postNewMemPrompt).not.toContain('GA_GEN0_SEED_1');

      // Group B V1 chat turn right before persona hot reload (creates recent V1 self-reply in group-b gen 0).
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_B,
          messageId: 's3-gb-v1-turn',
          userId: 'user-carol',
          nickname: 'Carol',
          botName: '小橘',
          timestamp: clock.now(),
          text: '记下B群Rust发布窗口_GB_V1_TURN',
        }),
      });
      await settleRuntime(runtime1, clock);

      // Hot-reload persona V1 -> V2, then test cross-group eviction (maxSessions = 1).
      writeFileSync(personaFile, PERSONA_V2_MD, 'utf8');

      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_B,
          messageId: 's3-gb-evict-a',
          userId: 'user-carol',
          nickname: 'Carol',
          botName: '小橘',
          timestamp: clock.now(),
          text: 'B群继续确认Rust发布窗口_GB_EVICT_A',
        }),
      });
      await settleRuntime(runtime1, clock);
      expect(runtime1.personaVersion).toBe(versionV2);
      expect(runtime1.sessionManager.getSession(GROUP_A)).toBeUndefined();
      const gbEvictUser = extractUserText(llm1.chatRequests.at(-1));
      expect(gbEvictUser).toContain('GB_EVICT_A');
      expect(gbEvictUser).toContain('B群长期摘要：Rust网关节点在大阪');
      expect(gbEvictUser).toContain('Carol维护B群Rust网关');
      expect(gbEvictUser).toContain('[历史机器人]');
      expect(gbEvictUser).not.toContain('GB_V1_BOT_TONE');
      expect(gbEvictUser).not.toContain('A群长期摘要');
      expect(gbEvictUser).not.toContain('POST_NEW_BATCH');

      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's3-ga-rebuilt-after-evict',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: 'A群驱逐重建后核对K8s发布_GA_REBUILT',
        }),
      });
      await settleRuntime(runtime1, clock);
      expect(runtime1.sessionManager.getSession(GROUP_B)).toBeUndefined();
      expect(runtime1.sessionManager.getSession(GROUP_A)?.getSessionGeneration()).toBe(1);
      const gaRebuiltUser = extractUserText(llm1.chatRequests.at(-1));
      expect(gaRebuiltUser).toContain('GA_REBUILT');
      expect(gaRebuiltUser).toContain('A群长期摘要第三版：重置后继续演进K8s发布');
      expect(gaRebuiltUser).toContain('Alice负责A群K8s发布');
      expect(gaRebuiltUser).not.toContain('GA_GEN0_SEED_1');
      expect(gaRebuiltUser).not.toContain('INFLIGHT_BATCH_1');
      expect(gaRebuiltUser).not.toContain('B群长期摘要');
      expect(gaRebuiltUser).not.toContain('Carol维护B群Rust网关');

      // Verify dailyMaxMessages send protection is enforced and persists across /new.
      // Current daily send count: /forget me (1) + GB V1 (2) + /new (3) + GB evict (4) + GA rebuilt (5).
      // Consume remaining 2 slots up to 7, then assert 8th turn does not call chat LLM or send.
      for (let extra = 1; extra <= 2; extra += 1) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMentionMessage({
            groupId: GROUP_A,
            messageId: `s3-cap-fill-${extra}`,
            userId: 'user-alice',
            nickname: 'Alice',
            botName: '小橘',
            timestamp: clock.now(),
            text: `补满限额第${extra}次`,
          }),
        });
        await settleRuntime(runtime1, clock);
      }
      expect(await store1.getDailySendCount(dayKey)).toBe(7);
      const chatCallsAtCap = llm1.chatRequests.length;
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's3-over-cap-blocked',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '超出每日上限不应调模型或发送',
        }),
      });
      await settleRuntime(runtime1, clock);
      expect(llm1.chatRequests).toHaveLength(chatCallsAtCap);
      expect(await store1.getDailySendCount(dayKey)).toBe(7);
    } finally {
      await runtime1.stop();
      await store1.close();
    }

    // Restart on the same file-backed SQLite DB with maxSessions = 1.
    const store2 = await SqliteStore.open({ path: dbPath });
    const llm2 = new DualRecordingLlmClient({
      onChat: (_req, index) => makeToolReply(index, [`R2重启回应-${index}`]),
    });
    const runtime2 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A, GROUP_B],
        maxSessions: 1,
        dailyMaxMessages: 20,
      }),
      store: store2,
      llmClient: llm2,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime2.start();
      expect(runtime2.personaVersion).toBe(versionV2);
      expect(
        (await store2.getGroupSessionGeneration({ platform: 'sim', groupId: GROUP_A })).generation,
      ).toBe(1);
      expect(
        (await store2.getGroupSessionGeneration({ platform: 'sim', groupId: GROUP_B })).generation,
      ).toBe(0);
      expect(
        await store2.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(true);

      await clock.advanceBy(2_000);
      await (runtime2.adapter as SimAdapter).emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's3-r2-ga',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '重启后A群继续K8s发布_R2_GA',
        }),
      });
      await settleRuntime(runtime2, clock);
      expect(runtime2.sessionManager.getSession(GROUP_A)?.getSessionGeneration()).toBe(1);
      const r2GaUser = extractUserText(llm2.chatRequests[0]);
      expect(llm2.chatRequests[0]?.system ?? '').toContain('冷静克制的技术顾问');
      expect(r2GaUser).toContain('R2_GA');
      expect(r2GaUser).toContain('A群长期摘要第三版：重置后继续演进K8s发布');
      expect(r2GaUser).toContain('Alice负责A群K8s发布');
      expect(r2GaUser).not.toContain('GA_GEN0_SEED_1');
      expect(r2GaUser).not.toContain('B群长期摘要');

      await clock.advanceBy(2_000);
      await (runtime2.adapter as SimAdapter).emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_B,
          messageId: 's3-r2-gb',
          userId: 'user-carol',
          nickname: 'Carol',
          botName: '小橘',
          timestamp: clock.now(),
          text: '重启后B群继续Rust网关_R2_GB',
        }),
      });
      await settleRuntime(runtime2, clock);
      expect(runtime2.sessionManager.getSession(GROUP_A)).toBeUndefined();
      expect(runtime2.sessionManager.getSession(GROUP_B)?.getSessionGeneration()).toBe(0);
      const r2GbUser = extractUserText(llm2.chatRequests[1]);
      expect(r2GbUser).toContain('R2_GB');
      expect(r2GbUser).toContain('B群长期摘要：Rust网关节点在大阪');
      expect(r2GbUser).toContain('Carol维护B群Rust网关');
      expect(r2GbUser).not.toContain('GB_V1_BOT_TONE');
      expect(r2GbUser).not.toContain('A群长期摘要');
      expect(r2GbUser).not.toContain('R2_GA');

      // Raw histories remain intact in both groups.
      expect(
        (await store2.recentMessages(GROUP_A, 50, 'sim')).some((m) => m.messageId === 's3-ga-1'),
      ).toBe(true);
      expect(
        (await store2.recentMessages(GROUP_B, 50, 'sim')).some((m) => m.messageId === 's3-gb-1'),
      ).toBe(true);
    } finally {
      await runtime2.stop();
      await store2.close();
    }
  });
});

describe('M8-5-4: /forget me blocks new notes, preserves group summary/history/other members, and never resurrects after restart', () => {
  it('enforces member optout across live memory jobs, direct store writes, chat injection, and file-backed restart', async () => {
    const root = createTempDir('m85-4');
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'ir1s.db');
    const personaFile = path.join(root, 'persona.md');
    writeFileSync(personaFile, PERSONA_V1_MD, 'utf8');

    const clock = new ManualClock(BASE_TIME);
    let memCall = 0;

    const runMemoryHandler = () => {
      memCall += 1;
      if (memCall === 1) {
        return makeMemoryJsonResponse({
          summary: '群摘要M4：每周三固定复盘故障',
          notes: [
            { member: 'u1', note: 'Alice喜欢黑咖啡' },
            { member: 'u2', note: 'Bob喜欢乌龙茶' },
          ],
        });
      }
      if (memCall === 2) {
        return makeMemoryJsonResponse({
          summary: '群摘要M4第二版：继续周三复盘并补齐告警',
          notes: [
            { member: 'u1', note: 'Bob喜欢乌龙茶和机械键盘' },
            { member: 'u2', note: '不应写入Alice新备注' },
          ],
        });
      }
      return makeMemoryJsonResponse({
        summary: '群摘要M4第三版：重启后继续周三复盘',
        notes: [
          { member: 'u1', note: 'Bob喜欢乌龙茶、机械键盘与羽毛球' },
          { member: 'u2', note: '重启后仍不应复活Alice备注' },
        ],
      });
    };

    const store1 = await SqliteStore.open({ path: dbPath });
    const llm1 = new DualRecordingLlmClient({
      onMemory: runMemoryHandler,
      onChat: (_req, index) => makeToolReply(index, [`M4回应-${index}`]),
    });
    const runtime1 = await BotRuntime.create({
      config: buildConfig({ dataDir, personaFile, allowlist: [GROUP_A, GROUP_B] }),
      store: store1,
      llmClient: llm1,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime1.start();
      const adapter1 = runtime1.adapter as SimAdapter;

      // Seed Alice note in group-b too, to verify /forget me in group-a stays group-scoped.
      await store1.upsertMemberNote({
        platform: 'sim',
        groupId: GROUP_B,
        userId: 'user-alice',
        note: 'B群Alice备注不受A群退出影响',
        updatedAt: clock.now(),
      });

      for (const [id, uid, nick, text] of [
        ['f4-1', 'user-alice', 'Alice', '我平时喝黑咖啡，周三一起复盘_ALICE_RAW_1'],
        ['f4-2', 'user-bob', 'Bob', '我喜欢乌龙茶，周三复盘我准时到'],
        ['f4-3', 'user-alice', 'Alice', '故障清单我整理好了'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime1, clock);
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(
        (await store1.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).map((n) => n.userId),
      ).toEqual(['user-alice', 'user-bob']);

      // Alice runs /forget me in group-a.
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 'f4-alice-forget',
          userId: 'user-alice',
          nickname: 'Alice',
          timestamp: clock.now(),
          text: '/forget me',
        }),
      });
      await runtime1.flushEvents();

      expect(
        await store1.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-alice' }),
      ).toBe(true);
      expect(
        await store1.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-bob' }),
      ).toBe(false);
      expect(
        await store1.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_B, userId: 'user-alice' }),
      ).toBe(false);
      expect(await store1.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toEqual([
        expect.objectContaining({ userId: 'user-bob', note: 'Bob喜欢乌龙茶' }),
      ]);
      expect((await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))?.summary).toBe(
        '群摘要M4：每周三固定复盘故障',
      );
      expect((await store1.listMemberNotes({ platform: 'sim', groupId: GROUP_B }))[0]?.note).toBe(
        'B群Alice备注不受A群退出影响',
      );

      // Atomic rejection of any new member note write for Alice in group-a.
      expect(
        await store1.upsertMemberNote({
          platform: 'sim',
          groupId: GROUP_A,
          userId: 'user-alice',
          note: '试图绕过退出写入',
          updatedAt: clock.now(),
        }),
      ).toBeNull();

      // Chat turn with both Alice and Bob: group summary + Bob note injected, Alice note absent.
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'f4-chat-1',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '周三复盘议程确认一下',
        }),
      });
      await settleRuntime(runtime1, clock);
      const chat1User = extractUserText(llm1.chatRequests[0]);
      expect(chat1User).toContain('群摘要M4：每周三固定复盘故障');
      expect(chat1User).toContain('Bob喜欢乌龙茶');
      expect(chat1User).not.toContain('Alice喜欢黑咖啡');

      // New messages arrive -> memory job must anonymize Alice as [群友] and update only Bob & summary.
      await clock.advanceBy(31 * MINUTE_MS);
      for (const [id, uid, nick, text] of [
        ['f4-b2-1', 'user-alice', 'Alice', 'Alice退出后继续讨论告警策略'],
        ['f4-b2-2', 'user-bob', 'Bob', 'Bob换了新机械键盘继续写告警'],
        ['f4-b2-3', 'user-alice', 'Alice', '复盘文档已更新'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime1, clock);
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      const mem2User = extractUserText(llm1.memoryRequests[1]);
      expect(mem2User).toContain('[群友] Alice退出后继续讨论告警策略');
      expect(mem2User).toContain('[u1] Bob换了新机械键盘继续写告警');
      expect(mem2User).not.toContain('Alice喜欢黑咖啡');
      expect(await store1.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toEqual([
        expect.objectContaining({ userId: 'user-bob', note: 'Bob喜欢乌龙茶和机械键盘' }),
      ]);
      expect(
        (await store1.recentMessages(GROUP_A, 50, 'sim')).some((m) => m.messageId === 'f4-1'),
      ).toBe(true);
    } finally {
      await runtime1.stop();
      await store1.close();
    }

    // Restart on file-backed DB: optout must persist and never resurrect Alice's note.
    const store2 = await SqliteStore.open({ path: dbPath });
    const llm2 = new DualRecordingLlmClient({
      onMemory: runMemoryHandler,
      onChat: (_req, index) => makeToolReply(index, [`M4重启回应-${index}`]),
    });
    const runtime2 = await BotRuntime.create({
      config: buildConfig({ dataDir, personaFile, allowlist: [GROUP_A, GROUP_B] }),
      store: store2,
      llmClient: llm2,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime2.start();
      const adapter2 = runtime2.adapter as SimAdapter;
      expect(
        await store2.isMemoryOptedOut({ platform: 'sim', groupId: GROUP_A, userId: 'user-alice' }),
      ).toBe(true);
      expect(
        await store2.upsertMemberNote({
          platform: 'sim',
          groupId: GROUP_A,
          userId: 'user-alice',
          note: '重启后试图复活',
          updatedAt: clock.now(),
        }),
      ).toBeNull();

      await clock.advanceBy(31 * MINUTE_MS);
      for (const [id, uid, nick, text] of [
        ['f4-r2-1', 'user-alice', 'Alice', '重启后Alice聊周三复盘'],
        ['f4-r2-2', 'user-bob', 'Bob', '重启后Bob周末去打羽毛球'],
        ['f4-r2-3', 'user-alice', 'Alice', '重启后周三复盘结束'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter2.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime2, clock);
      expect(await runtime2.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      const mem3User = extractUserText(llm2.memoryRequests[0]);
      expect(mem3User).toContain('[群友] 重启后Alice聊周三复盘');
      expect(mem3User).toContain('[u1] 重启后Bob周末去打羽毛球');
      expect(await store2.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toEqual([
        expect.objectContaining({
          userId: 'user-bob',
          note: 'Bob喜欢乌龙茶、机械键盘与羽毛球',
        }),
      ]);

      await clock.advanceBy(1_000);
      await adapter2.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 'f4-r2-chat',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '重启后确认复盘总结',
        }),
      });
      await settleRuntime(runtime2, clock);
      const r2ChatUser = extractUserText(llm2.chatRequests[0]);
      expect(r2ChatUser).toContain('群摘要M4第三版：重启后继续周三复盘');
      expect(r2ChatUser).toContain('Bob喜欢乌龙茶、机械键盘与羽毛球');
      expect(r2ChatUser).not.toContain('Alice喜欢黑咖啡');
      expect(r2ChatUser).not.toContain('重启后仍不应复活Alice备注');
      expect(
        (await store2.recentMessages(GROUP_A, 50, 'sim')).some((m) => m.messageId === 'f4-1'),
      ).toBe(true);
    } finally {
      await runtime2.stop();
      await store2.close();
    }
  });
});

describe('M8-5-5: identical names and similar topics across groups never leak memory, and cleared summaries never re-inject on clear or reload', () => {
  it('isolates two groups with shared names/userIds and similar topics, and blocks cleared summary re-injection across reload and restart', async () => {
    const root = createTempDir('m85-5');
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'ir1s.db');
    const personaFile = path.join(root, 'persona.md');
    writeFileSync(personaFile, PERSONA_V1_MD, 'utf8');

    const clock = new ManualClock(BASE_TIME);
    const store1 = await SqliteStore.open({ path: dbPath });
    const llm1 = new DualRecordingLlmClient({
      onMemory: (request) => {
        const text = extractUserText(request);
        if (text.includes('ALPHA_ESPRESSO_SECRET')) {
          return makeMemoryJsonResponse({
            summary: '摘要A：咖啡机92度萃取参数_SUMMARY_ALPHA_OLD',
            notes: [
              { member: 'u1', note: '林雾在A群用浅烘耶加雪菲_NOTE_A_LINWU' },
              { member: 'u2', note: '阿哲在A群管磨豆机_NOTE_A_AZHE' },
            ],
          });
        }
        if (text.includes('BETA_ESPRESSO_SECRET')) {
          return makeMemoryJsonResponse({
            summary: '摘要B：咖啡机88度萃取参数_SUMMARY_BETA_KEEP',
            notes: [
              { member: 'u1', note: '林雾在B群用深烘曼特宁_NOTE_B_LINWU' },
              { member: 'u2', note: '阿哲在B群管奶泡机_NOTE_B_AZHE' },
            ],
          });
        }
        return makeMemoryJsonResponse({
          summary: '摘要A全新：清空后仅讨论冷萃配方_SUMMARY_ALPHA_FRESH',
          notes: [{ member: 'u1', note: '林雾新偏好冰滴_NOTE_A_FRESH' }],
        });
      },
      onChat: (_req, index) => makeToolReply(index, [`咖啡回应-${index}`]),
    });

    const runtime1 = await BotRuntime.create({
      config: buildConfig({ dataDir, personaFile, allowlist: [GROUP_A, GROUP_B] }),
      store: store1,
      llmClient: llm1,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime1.start();
      const adapter1 = runtime1.adapter as SimAdapter;

      // Both groups share the EXACT same display names ("林雾" with identical userId, "阿哲" with distinct userIds)
      // and nearly identical coffee machine troubleshooting text.
      for (const [id, uid, nick, text] of [
        ['s5-a1', 'shared-linwu', '林雾', '咖啡机萃取温度与压力参数排查_ALPHA_ESPRESSO_SECRET'],
        ['s5-a2', 'azhe-group-a', '阿哲', '磨豆机细度调到2档配合萃取温度排查'],
        ['s5-a3', 'shared-linwu', '林雾', '浅烘耶加雪菲用92度比较稳'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      for (const [id, uid, nick, text] of [
        ['s5-b1', 'shared-linwu', '林雾', '咖啡机萃取温度与压力参数排查_BETA_ESPRESSO_SECRET'],
        ['s5-b2', 'azhe-group-b', '阿哲', '奶泡机蒸汽压力配合萃取温度排查'],
        ['s5-b3', 'shared-linwu', '林雾', '深烘曼特宁用88度比较稳'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_B,
            messageId: id,
            userId: uid,
            nickname: nick,
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime1, clock);

      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(llm1.memoryRequests).toHaveLength(2);
      const memAInput = extractUserText(llm1.memoryRequests[0]);
      const memBInput = extractUserText(llm1.memoryRequests[1]);
      expect(memAInput).toContain('ALPHA_ESPRESSO_SECRET');
      expect(memAInput).not.toContain('BETA_ESPRESSO_SECRET');
      expect(memBInput).toContain('BETA_ESPRESSO_SECRET');
      expect(memBInput).not.toContain('ALPHA_ESPRESSO_SECRET');

      // Chat turn in group-a and group-b: each receives ONLY its own memory, exactly once.
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's5-chat-a1',
          userId: 'shared-linwu',
          nickname: '林雾',
          botName: '小橘',
          timestamp: clock.now(),
          text: '咖啡机萃取参数再确认下',
        }),
      });
      await settleRuntime(runtime1, clock);

      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_B,
          messageId: 's5-chat-b1',
          userId: 'shared-linwu',
          nickname: '林雾',
          botName: '小橘',
          timestamp: clock.now(),
          text: '咖啡机萃取参数再确认下',
        }),
      });
      await settleRuntime(runtime1, clock);

      const chatA1User = extractUserText(llm1.chatRequests[0]);
      expect(llm1.chatRequests[0]?.system ?? '').not.toContain('[群聊记忆]');
      expect(chatA1User.match(/\[群聊记忆\]/g)).toHaveLength(1);
      expect(chatA1User).toContain('SUMMARY_ALPHA_OLD');
      expect(chatA1User).toContain('NOTE_A_LINWU');
      expect(chatA1User).toContain('NOTE_A_AZHE');
      expect(chatA1User).not.toContain('SUMMARY_BETA_KEEP');
      expect(chatA1User).not.toContain('NOTE_B_LINWU');
      expect(chatA1User).not.toContain('NOTE_B_AZHE');

      const chatB1User = extractUserText(llm1.chatRequests[1]);
      expect(llm1.chatRequests[1]?.system ?? '').not.toContain('[群聊记忆]');
      expect(chatB1User.match(/\[群聊记忆\]/g)).toHaveLength(1);
      expect(chatB1User).toContain('SUMMARY_BETA_KEEP');
      expect(chatB1User).toContain('NOTE_B_LINWU');
      expect(chatB1User).toContain('NOTE_B_AZHE');
      expect(chatB1User).not.toContain('SUMMARY_ALPHA_OLD');
      expect(chatB1User).not.toContain('NOTE_A_LINWU');
      expect(chatB1User).not.toContain('NOTE_A_AZHE');

      // Clear group-a via /forget group, hot-reload persona (valid -> broken -> valid), verify zero re-injection.
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMessage({
          groupId: GROUP_A,
          messageId: 's5-admin-clear-a',
          userId: ADMIN_USER_ID,
          nickname: '管理员',
          timestamp: clock.now(),
          text: '/forget group',
        }),
      });
      await runtime1.flushEvents();
      expect((await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))?.summary).toBe(
        '',
      );
      expect(
        (await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_B }))?.summary,
      ).toContain('SUMMARY_BETA_KEEP');

      writeFileSync(personaFile, PERSONA_V2_MD, 'utf8');
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's5-chat-a-after-clear-v2',
          userId: 'shared-linwu',
          nickname: '林雾',
          botName: '小橘',
          timestamp: clock.now(),
          text: '清空并热更新后再问咖啡机',
        }),
      });
      await settleRuntime(runtime1, clock);
      const chatAAfterClearUser = extractUserText(llm1.chatRequests[2]);
      expect(chatAAfterClearUser).not.toContain('[群聊记忆]');
      expect(chatAAfterClearUser).not.toContain('SUMMARY_ALPHA_OLD');
      expect(chatAAfterClearUser).not.toContain('NOTE_A_LINWU');
      expect(chatAAfterClearUser).not.toContain('SUMMARY_BETA_KEEP');

      // Corrupt persona fallback + background scan must not re-summarize or re-inject old summary.
      writeFileSync(personaFile, BROKEN_PERSONA_MD, 'utf8');
      await clock.advanceBy(31 * MINUTE_MS);
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'nothing_due',
      });
      expect(llm1.memoryRequests).toHaveLength(2);
    } finally {
      await runtime1.stop();
      await store1.close();
    }

    // Recover persona to V3 and restart on the same file-backed DB.
    writeFileSync(personaFile, PERSONA_V3_MD, 'utf8');
    const store2 = await SqliteStore.open({ path: dbPath });
    const llm2 = new DualRecordingLlmClient({
      onMemory: () =>
        makeMemoryJsonResponse({
          summary: '摘要A全新：清空后仅讨论冷萃配方_SUMMARY_ALPHA_FRESH',
          notes: [{ member: 'u1', note: '林雾新偏好冰滴_NOTE_A_FRESH' }],
        }),
      onChat: (_req, index) => makeToolReply(index, [`重启咖啡回应-${index}`]),
    });
    const runtime2 = await BotRuntime.create({
      config: buildConfig({ dataDir, personaFile, allowlist: [GROUP_A, GROUP_B] }),
      store: store2,
      llmClient: llm2,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime2.start();
      const adapter2 = runtime2.adapter as SimAdapter;
      await clock.flush(40);
      expect(llm2.memoryRequests).toHaveLength(0);

      // Chat turn after restart still has NO old cleared summary for group-a, while group-b still has its own.
      await clock.advanceBy(1_000);
      await adapter2.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's5-r2-chat-a-empty',
          userId: 'shared-linwu',
          nickname: '林雾',
          botName: '青羽',
          timestamp: clock.now(),
          text: '重启后确认旧摘要不会回来',
        }),
      });
      await settleRuntime(runtime2, clock);
      const r2EmptyAUser = extractUserText(llm2.chatRequests[0]);
      expect(r2EmptyAUser).not.toContain('[群聊记忆]');
      expect(r2EmptyAUser).not.toContain('SUMMARY_ALPHA_OLD');

      await clock.advanceBy(1_000);
      await adapter2.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_B,
          messageId: 's5-r2-chat-b-keep',
          userId: 'shared-linwu',
          nickname: '林雾',
          botName: '青羽',
          timestamp: clock.now(),
          text: '重启后确认B群摘要仍在',
        }),
      });
      await settleRuntime(runtime2, clock);
      const r2KeepBUser = extractUserText(llm2.chatRequests[1]);
      expect(r2KeepBUser.match(/\[群聊记忆\]/g)).toHaveLength(1);
      expect(r2KeepBUser).toContain('SUMMARY_BETA_KEEP');
      expect(r2KeepBUser).toContain('NOTE_B_LINWU');

      // Fresh post-clear messages in group-a produce a fresh summary injected ONCE without old text.
      for (const [id, text] of [
        ['s5-r2-fresh-1', '改聊冰滴冷萃配方_POST_CLEAR_1'],
        ['s5-r2-fresh-2', '冰水比例 1:10 浸泡八小时_POST_CLEAR_2'],
        ['s5-r2-fresh-3', '冷萃口感清爽_POST_CLEAR_3'],
      ] as const) {
        await clock.advanceBy(1_000);
        await adapter2.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: id,
            userId: 'shared-linwu',
            nickname: '林雾',
            timestamp: clock.now(),
            text,
          }),
        });
      }
      await settleRuntime(runtime2, clock);
      expect(await runtime2.memoryService!.runDueOnce()).toEqual({
        ran: true,
        outcome: 'summary_written',
      });
      expect(llm2.memoryRequests).toHaveLength(1);
      const freshMemPrompt = extractUserText(llm2.memoryRequests[0]);
      expect(freshMemPrompt).toContain('POST_CLEAR_1');
      expect(freshMemPrompt).not.toContain('ALPHA_ESPRESSO_SECRET');
      expect(freshMemPrompt).not.toContain('<previous_summary>');

      await clock.advanceBy(1_000);
      await adapter2.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's5-r2-chat-a-fresh',
          userId: 'shared-linwu',
          nickname: '林雾',
          botName: '青羽',
          timestamp: clock.now(),
          text: '冷萃配方再给我确认下',
        }),
      });
      await settleRuntime(runtime2, clock);
      const r2FreshAUser = extractUserText(llm2.chatRequests[2]);
      expect(r2FreshAUser.match(/\[群聊记忆\]/g)).toHaveLength(1);
      expect(r2FreshAUser).toContain('SUMMARY_ALPHA_FRESH');
      expect(r2FreshAUser).toContain('NOTE_A_FRESH');
      expect(r2FreshAUser).not.toContain('SUMMARY_ALPHA_OLD');
      expect(r2FreshAUser).not.toContain('NOTE_A_LINWU');
    } finally {
      await runtime2.stop();
      await store2.close();
    }
  });
});

describe('M8-5-6: duplicate memory jobs, restart recovery, and failure fallbacks add zero extra model calls and never pollute state', () => {
  it('blocks duplicate concurrent/repeat jobs, isolates model/parse/privacy/injection failures, and recovers cleanly across restart', async () => {
    const root = createTempDir('m85-6');
    const dataDir = path.join(root, 'data');
    const dbPath = path.join(dataDir, 'ir1s.db');
    const personaFile = path.join(root, 'persona.md');
    writeFileSync(personaFile, PERSONA_V1_MD, 'utf8');

    const clock = new ManualClock(BASE_TIME);

    let mode: 'defer_first' | 'server_error' | 'invalid_json' | 'sensitive' | 'defer_abort' =
      'defer_first';
    let enteredFirst = false;
    let resolveFirst: ((res: LlmChatResponse) => void) | undefined;
    let enteredAbortable = false;

    const store1 = await SqliteStore.open({ path: dbPath });
    const llm1 = new DualRecordingLlmClient({
      onMemory: (request) => {
        if (mode === 'defer_first') {
          enteredFirst = true;
          return new Promise<LlmChatResponse>((resolve, reject) => {
            resolveFirst = resolve;
            request.signal?.addEventListener(
              'abort',
              () =>
                reject(
                  new LlmError({
                    category: 'timeout',
                    provider: 'fake-m85',
                    message: 'unexpected abort while testing in-flight dedupe',
                    retryable: false,
                  }),
                ),
              { once: true },
            );
          });
        }
        if (mode === 'server_error') {
          return Promise.reject(
            new LlmError({
              category: 'server',
              provider: 'fake-m85',
              message: 'synthetic 503',
              retryable: false,
            }),
          );
        }
        if (mode === 'invalid_json') {
          return makeMemoryJsonResponse('not-valid-json{{{');
        }
        if (mode === 'sensitive') {
          return makeMemoryJsonResponse({
            summary: '泄露手机号 13800138000 不应写入',
            notes: [{ member: 'u1', note: '污染备注不应写入' }],
          });
        }
        enteredAbortable = true;
        return new Promise<LlmChatResponse>((_resolve, reject) => {
          request.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new LlmError({
                  category: 'cancelled',
                  provider: 'fake-m85',
                  message: 'aborted by stop',
                  retryable: false,
                }),
              ),
            { once: true },
          );
        });
      },
      onChat: (_req, index) => makeToolReply(index, [`稳态回应-${index}`]),
    });

    const runtime1 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A],
        memory: { hourlyMaxTokens: 5_000 },
      }),
      store: store1,
      llmClient: llm1,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime1.start();
      await clock.flush(20);
      const adapter1 = runtime1.adapter as SimAdapter;

      for (let i = 1; i <= 3; i += 1) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: `s6-seed-${i}`,
            userId: 'user-alice',
            nickname: 'Alice',
            timestamp: clock.now(),
            text: `初始稳定讨论-${i}`,
          }),
        });
      }
      await settleRuntime(runtime1, clock);

      // 1) Duplicate concurrent runDueOnce + background loop tick while in-flight -> 0 extra LLM calls.
      //    The scan loop scheduled its next 60s tick at start(), before the seed loop advanced the
      //    clock by 3s (3 x 1s), so the scan tick fires 57s from now while the in-flight job's
      //    MEMORY_JOB_TIMEOUT_MS (60s) expires 60s from now; advancing 58s crosses the scan tick
      //    without reaching the job timeout.
      const runDueSpy = vi.spyOn(runtime1.memoryService!, 'runDueOnce');
      let firstRun: ReturnType<NonNullable<BotRuntime['memoryService']>['runDueOnce']>;
      try {
        firstRun = runtime1.memoryService!.runDueOnce();
        await until(clock, () => enteredFirst);
        expect(await runtime1.memoryService!.runDueOnce()).toEqual({
          ran: false,
          outcome: 'busy',
        });
        await clock.advanceBy(58_000);
        await clock.flush(40);
        expect(runDueSpy).toHaveBeenCalledTimes(3);
      } finally {
        runDueSpy.mockRestore();
      }
      expect(llm1.memoryRequests[0]?.signal?.aborted).toBe(false);
      expect(llm1.memoryRequests).toHaveLength(1);

      resolveFirst?.(
        makeMemoryJsonResponse({
          summary: '稳定摘要V1：只保留已验证事实',
          notes: [{ member: 'u1', note: 'Alice偏好简洁总结' }],
        }),
      );
      expect(await firstRun).toEqual({ ran: true, outcome: 'summary_written' });

      const goodSummary = await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A });
      expect(goodSummary?.summary).toBe('稳定摘要V1：只保留已验证事实');
      const goodWatermark = goodSummary!.coveredUntilId;

      // Repeated runDueOnce with no new messages adds 0 calls.
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'nothing_due',
      });
      expect(llm1.memoryRequests).toHaveLength(1);

      // 2) Failure fallbacks: model_error -> backoff blocks immediate retry -> invalid_json -> sensitive_summary.
      await clock.advanceBy(31 * MINUTE_MS);
      for (let i = 1; i <= 3; i += 1) {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: `s6-failbatch-${i}`,
            userId: 'user-alice',
            nickname: 'Alice',
            timestamp: clock.now(),
            text: `待恢复批次-${i}`,
          }),
        });
      }
      await settleRuntime(runtime1, clock);

      mode = 'server_error';
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
      expect(llm1.memoryRequests).toHaveLength(2);
      // Immediate retry during backoff adds 0 model calls.
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'nothing_due',
      });
      expect(llm1.memoryRequests).toHaveLength(2);

      // Set invalid_json before advancing 31m so the background loop executes exactly once after interval+backoff.
      mode = 'invalid_json';
      await clock.advanceBy(31 * MINUTE_MS);
      await until(clock, () => llm1.memoryRequests.length === 3);
      expect(await runtime1.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'nothing_due',
      });
      expect(llm1.memoryRequests).toHaveLength(3);

      // Verify zero state pollution and zero dangling budget reservations across model_error + invalid_json.
      expect(await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A })).toEqual(
        goodSummary,
      );
      expect(await store1.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toEqual([
        expect.objectContaining({ userId: 'user-alice', note: 'Alice偏好简洁总结' }),
      ]);
      const dayKey = runtime1.budgetLedger.getDayKey();
      expect(
        (await store1.getBudgetUsage(dayKey, MEMORY_BUDGET_GROUP_KEY)).globalReservedTokens,
      ).toBe(0);

      // 3) getInjection store failure degrades cleanly without breaking chat or polluting state.
      const summarySpy = vi
        .spyOn(store1, 'getGroupSummary')
        .mockRejectedValueOnce(new Error('transient read error'));
      try {
        await clock.advanceBy(1_000);
        await adapter1.emitEvent({
          type: 'message.created',
          message: makeMentionMessage({
            groupId: GROUP_A,
            messageId: 's6-chat-inject-fail',
            userId: 'user-alice',
            nickname: 'Alice',
            botName: '小橘',
            timestamp: clock.now(),
            text: '注入读取失败时聊天仍应正常回复',
          }),
        });
        await settleRuntime(runtime1, clock);
      } finally {
        summarySpy.mockRestore();
      }
      expect(llm1.chatRequests).toHaveLength(1);
      expect(extractUserText(llm1.chatRequests[0])).not.toContain('[群聊记忆]');

      // Next chat turn injects the intact unpolluted summary and note.
      await clock.advanceBy(1_000);
      await adapter1.emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's6-chat-inject-ok',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '恢复后应注入未污染的旧摘要',
        }),
      });
      await settleRuntime(runtime1, clock);
      expect(llm1.chatRequests).toHaveLength(2);
      const okChatUser = extractUserText(llm1.chatRequests[1]);
      expect(okChatUser).toContain('稳定摘要V1：只保留已验证事实');
      expect(okChatUser).toContain('Alice偏好简洁总结');

      // 4) Let the background loop start an in-flight job, then stop runtime1 mid-flight:
      //    must abort cleanly without writing or leaking reservation.
      mode = 'defer_abort';
      await clock.advanceBy(31 * MINUTE_MS);
      await until(clock, () => enteredAbortable);
      await runtime1.stop();
      expect(llm1.memoryRequests).toHaveLength(4);
      expect((await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))?.summary).toBe(
        '稳定摘要V1：只保留已验证事实',
      );
      expect(
        (await store1.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))?.coveredUntilId,
      ).toBe(goodWatermark);
      expect(
        (await store1.getBudgetUsage(dayKey, MEMORY_BUDGET_GROUP_KEY)).globalReservedTokens,
      ).toBe(0);
    } finally {
      await runtime1.stop();
      await store1.close();
    }

    // 5) Restart recovery on Runtime 2: recovers pending batch cleanly in 1 call, then rejects
    //    a sensitive summary without polluting V2 summary/notes before Runtime 3 restarts.
    const store2 = await SqliteStore.open({ path: dbPath });
    let r2MemoryCall = 0;
    const llm2 = new DualRecordingLlmClient({
      onMemory: () => {
        r2MemoryCall += 1;
        if (r2MemoryCall === 1) {
          return makeMemoryJsonResponse({
            summary: '稳定摘要V2：重启恢复单次落盘',
            notes: [{ member: 'u1', note: 'Alice偏好简洁总结与可观测性' }],
          });
        }
        return makeMemoryJsonResponse({
          summary: '泄露手机号 13800138000 不应写入',
          notes: [{ member: 'u1', note: '敏感失败时污染备注不应写入' }],
        });
      },
      onChat: (_req, index) => makeToolReply(index, [`R2恢复回应-${index}`]),
    });
    const runtime2 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A],
        memory: { hourlyMaxTokens: 5_000 },
      }),
      store: store2,
      llmClient: llm2,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime2.start();
      // Startup loop recovers the previously aborted batch in exactly 1 call.
      await until(clock, async () => {
        const current = await store2.getGroupSummary({ platform: 'sim', groupId: GROUP_A });
        return current?.summary === '稳定摘要V2：重启恢复单次落盘';
      });
      expect(llm2.memoryRequests).toHaveLength(1);
      const summaryV2 = await store2.getGroupSummary({ platform: 'sim', groupId: GROUP_A });

      // After interval, a sensitive summary output fails safely without overwriting V2 or notes.
      await clock.advanceBy(31 * MINUTE_MS);
      for (let i = 1; i <= 3; i += 1) {
        await clock.advanceBy(1_000);
        await (runtime2.adapter as SimAdapter).emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: `s6-sensitive-batch-${i}`,
            userId: 'user-alice',
            nickname: 'Alice',
            timestamp: clock.now(),
            text: `隐私过滤测试消息-${i}`,
          }),
        });
      }
      await settleRuntime(runtime2, clock);
      expect(await runtime2.memoryService!.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
      expect(llm2.memoryRequests).toHaveLength(2);
      expect(await store2.getGroupSummary({ platform: 'sim', groupId: GROUP_A })).toEqual(
        summaryV2,
      );
      expect(await store2.listMemberNotes({ platform: 'sim', groupId: GROUP_A })).toEqual([
        expect.objectContaining({ userId: 'user-alice', note: 'Alice偏好简洁总结与可观测性' }),
      ]);

      // Refresh V2 timestamp via a clean summary write? No: test Runtime 3 restart directly
      // within 5 min of a freshly written summary so persisted minIntervalMinutes guard fires.
      // Here summaryV2.updatedAt was 31m ago; write a clean summary V3, then queue 3 early msgs 5m later.
    } finally {
      await runtime2.stop();
      await store2.close();
    }

    // Runtime 3 writes V3 cleanly, then queues 3 messages 5m later; Runtime 4 verifies persisted
    // minIntervalMinutes blocks early restart calls (0 calls), and Runtime 5 verifies hourly cap!
    const store3 = await SqliteStore.open({ path: dbPath });
    const llm3 = new DualRecordingLlmClient({
      onMemory: () =>
        makeMemoryJsonResponse({
          summary: '稳定摘要V3：隐私失败后安全恢复',
          notes: [{ member: 'u1', note: 'Alice偏好简洁总结与可观测性' }],
        }),
      onChat: (_req, index) => makeToolReply(index, [`R3回应-${index}`]),
    });
    const runtime3 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A],
        memory: { hourlyMaxTokens: 5_000 },
      }),
      store: store3,
      llmClient: llm3,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime3.start();
      await until(clock, async () => {
        const current = await store3.getGroupSummary({ platform: 'sim', groupId: GROUP_A });
        return current?.summary === '稳定摘要V3：隐私失败后安全恢复';
      });
      expect(llm3.memoryRequests).toHaveLength(1);

      // Queue 3 more messages only 5 minutes later (within minIntervalMinutes=30) before restarting.
      await clock.advanceBy(5 * MINUTE_MS);
      for (let i = 1; i <= 3; i += 1) {
        await clock.advanceBy(1_000);
        await (runtime3.adapter as SimAdapter).emitEvent({
          type: 'message.created',
          message: makeMessage({
            groupId: GROUP_A,
            messageId: `s6-early-${i}`,
            userId: 'user-alice',
            nickname: 'Alice',
            timestamp: clock.now(),
            text: `重启间隔保护测试-${i}`,
          }),
        });
      }
      await settleRuntime(runtime3, clock);
    } finally {
      await runtime3.stop();
      await store3.close();
    }

    // Runtime 4 restarts only 5 min after V3 summary: startup scan + runDueOnce must make 0 calls!
    const store4 = await SqliteStore.open({ path: dbPath });
    const llm4 = new DualRecordingLlmClient({
      onMemory: () => makeMemoryJsonResponse({ summary: '不应在间隔内被调用' }),
      onChat: (_req, index) => makeToolReply(index, [`R4回应-${index}`]),
    });
    const runtime4 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A],
        memory: { hourlyMaxTokens: 5_000 },
      }),
      store: store4,
      llmClient: llm4,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime4.start();
      await clock.flush(40);
      expect(await runtime4.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'nothing_due',
      });
      expect(llm4.memoryRequests).toHaveLength(0);

      // Chat turn in Runtime 4 injects intact V3 summary & note cleanly.
      await clock.advanceBy(1_000);
      await (runtime4.adapter as SimAdapter).emitEvent({
        type: 'message.created',
        message: makeMentionMessage({
          groupId: GROUP_A,
          messageId: 's6-r4-chat',
          userId: 'user-alice',
          nickname: 'Alice',
          botName: '小橘',
          timestamp: clock.now(),
          text: '确认重启后记忆注入完整',
        }),
      });
      await settleRuntime(runtime4, clock);
      expect(llm4.chatRequests).toHaveLength(1);
      const r4ChatUser = extractUserText(llm4.chatRequests[0]);
      expect(r4ChatUser).toContain('稳定摘要V3：隐私失败后安全恢复');
      expect(r4ChatUser).toContain('Alice偏好简洁总结与可观测性');
      expect(llm4.memoryRequests).toHaveLength(0);

      // Stop Runtime 4 before advancing past minIntervalMinutes, then exhaust the persisted hourly cap.
      await runtime4.stop();
      await clock.advanceBy(31 * MINUTE_MS);
      const nextHourStart = Math.floor(clock.now() / HOUR_MS) * HOUR_MS;
      await store4.addMemoryUsage(nextHourStart, 5_000);
    } finally {
      await runtime4.stop();
      await store4.close();
    }

    // Runtime 5 restarts past minIntervalMinutes, but persisted hourly cap blocks model calls!
    const store5 = await SqliteStore.open({ path: dbPath });
    const llm5 = new DualRecordingLlmClient({
      onMemory: () => makeMemoryJsonResponse({ summary: '不应绕过持久化小时上限' }),
    });
    const runtime5 = await BotRuntime.create({
      config: buildConfig({
        dataDir,
        personaFile,
        allowlist: [GROUP_A],
        memory: { hourlyMaxTokens: 5_000 },
      }),
      store: store5,
      llmClient: llm5,
      clock,
      simGroupId: GROUP_A,
      simEnableStdin: false,
      simOutput: () => undefined,
      logWriter: () => undefined,
    });

    try {
      await runtime5.start();
      await clock.flush(40);
      expect(await runtime5.memoryService!.runDueOnce()).toEqual({
        ran: false,
        outcome: 'hourly_cap',
      });
      expect(llm5.memoryRequests).toHaveLength(0);
      expect((await store5.getGroupSummary({ platform: 'sim', groupId: GROUP_A }))?.summary).toBe(
        '稳定摘要V3：隐私失败后安全恢复',
      );
    } finally {
      await runtime5.stop();
      await store5.close();
    }
  });
});
