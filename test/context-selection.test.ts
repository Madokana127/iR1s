import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AppConfig,
} from '../src/config/index.js';
import { detectAddressingSync } from '../src/core/addressing.js';
import {
  STALE_SELF_AUTHOR_LABEL,
  STALE_SELF_MESSAGE_PLACEHOLDER,
  STALE_SELF_REPLY_PREVIEW_PLACEHOLDER,
  STALE_SELF_REPLY_TARGET_LABEL,
} from '../src/core/context.js';
import {
  DEFAULT_EPISODE_GAP_MS,
  DEFAULT_MAX_UNANCHORED_AGE_MS,
  computeTopicTokenOverlap,
  extractTopicTokens,
  selectRelevantContextMessages,
  selectSemanticJudgeContextMessages,
  stripNamesAndAliasesForTopic,
} from '../src/core/context-selection.js';
import { ConversationContinuationTracker } from '../src/core/continuation.js';
import {
  extractPlainText,
  type ChatMessage,
  type OutgoingMessage,
  type Segment,
} from '../src/core/events.js';
import { parsePersonaMarkdown } from '../src/core/persona.js';
import { computePersonaVersion } from '../src/core/persona-state.js';
import type { SessionLogEntry } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { DEFAULT_MIGRATIONS, SqliteStore, runMigrations } from '../src/store/index.js';

const BASE_TIME_MS = 1_765_000_000_000;
const SELF_BOT_ID = 'sim-bot';
const ADMIN_USER_ID = 'sim-admin-m84';
const ALICE_USER_ID = 'sim-user-alice';
const BOB_USER_ID = 'sim-user-bob';
const CHARLIE_USER_ID = 'sim-user-charlie';
const DAVE_USER_ID = 'sim-user-dave';

const DEFAULT_TEST_PERSONA = parsePersonaMarkdown(
  ['# 小橘', '', '## 性格', '温和务实的群聊伙伴。', '', '## 说话风格', '简洁口语化。'].join('\n'),
  'm84-default-persona.md',
);

const PERSONA_V1_MARKDOWN = [
  '# 小橘',
  '',
  '## 性格',
  '傲娇猫娘，喜欢自称本喵并调侃群友。',
  '',
  '## 说话风格',
  '句尾常带喵。',
  '',
].join('\n');

const PERSONA_V2_MARKDOWN = [
  '# 小橘',
  '',
  '## 性格',
  '冷静克制的技术群友，客观务实。',
  '',
  '## 说话风格',
  '简洁直白，绝不使用卖萌口癖。',
  '',
].join('\n');

function createToolReply(callIndex: number, texts: readonly string[]): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: `m84-tool-call-${callIndex}`,
        name: 'send_messages',
        arguments: {
          messages: texts.map((text) => ({ text })),
        },
      },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
  };
}

class RecordingFakeLlmClient implements LlmClient {
  readonly provider: string;
  readonly kind = 'openai' as const;
  readonly model: string;
  readonly requests: LlmChatRequest[] = [];
  private readonly responder: (
    request: LlmChatRequest,
    callIndex: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    provider: string,
    model: string,
    responder: (
      request: LlmChatRequest,
      callIndex: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.provider = provider;
    this.model = model;
    this.responder = responder;
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve(this.responder(request, this.requests.length));
  }
}

function extractUserPromptText(request: LlmChatRequest | undefined): string {
  expect(request).toBeDefined();
  const content = request?.messages[0]?.content;
  return typeof content === 'string' ? content : JSON.stringify(content ?? '');
}

function makeChatMessage(
  overrides: Partial<ChatMessage> & { readonly messageId: string; readonly text?: string },
): ChatMessage {
  const { text, segments, ...rest } = overrides;
  const resolvedSegments: Segment[] =
    segments !== undefined ? [...segments] : [{ type: 'text', text: text ?? '默认消息' }];
  return {
    platform: 'sim',
    groupId: 'group-alpha',
    sender: {
      userId: ALICE_USER_ID,
      nickname: '甲',
    },
    timestamp: BASE_TIME_MS,
    segments: resolvedSegments,
    isSelf: false,
    ...rest,
  };
}

async function settleRuntime(runtime: BotRuntime, clock: ManualClock, steps = 12): Promise<void> {
  await runtime.flushEvents();
  for (let stepIndex = 0; stepIndex < steps; stepIndex += 1) {
    await clock.advanceBy(20);
    await runtime.flushEvents();
  }
  await runtime.waitForSessionsIdle();
}

function buildRuntimeConfig(options: {
  readonly dataDir: string;
  readonly allowlist?: readonly string[];
  readonly personaFile?: string;
  readonly contextMessages?: number;
  readonly memoryEnabled?: boolean;
  readonly continuationEnabled?: boolean;
  readonly semanticJudgmentEnabled?: boolean;
  readonly allowNonMention?: boolean;
  readonly debounceMs?: number;
  readonly dailyMaxMessages?: number;
  readonly dailyTokens?: number;
}): AppConfig {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
  const budgetDefaults = createDefaultBudgetConfig();
  const sendDefaults = createDefaultSendConfig();
  const normalTier = {
    allowNonMention: options.allowNonMention ?? false,
    baseProbability: options.allowNonMention === true ? 0.14 : 0,
    debounceMs: options.debounceMs ?? 0,
    maxCoalesceMs: options.debounceMs !== undefined ? Math.max(options.debounceMs * 2, 1_000) : 0,
  };
  return createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'fake-m84-chat',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-m84-chat', model: 'fake-chat' },
        vision: { provider: 'fake-m84-chat', model: 'fake-vision' },
        ...(options.semanticJudgmentEnabled === true
          ? { gate: { provider: 'fake-m84-chat', model: 'fake-gate' } }
          : {}),
      },
    },
    store: { dataDir: options.dataDir },
    ...(options.personaFile !== undefined ? { persona: { file: options.personaFile } } : {}),
    groups: { allowlist: [...(options.allowlist ?? ['group-alpha', 'group-beta'])] },
    admin: {
      users: [{ platform: 'sim', userId: ADMIN_USER_ID }],
      commandPrefix: '/',
    },
    behavior: {
      ...behaviorDefaults,
      aliases: ['小橘', 'mio'],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      contextMessages: options.contextMessages ?? 30,
      conversationContinuation: {
        ...behaviorDefaults.conversationContinuation,
        enabled: options.continuationEnabled ?? false,
        ttlMs: 120_000,
      },
      semanticJudgment: {
        ...behaviorDefaults.semanticJudgment,
        enabled: options.semanticJudgmentEnabled ?? false,
      },
      tiers: {
        quiet: { ...normalTier, allowNonMention: false, baseProbability: 0 },
        normal: normalTier,
        lively: normalTier,
      },
    },
    humanize: {
      ...humanizeDefaults,
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      atProbabilityWhenMentioned: 0,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      replyProbabilityWhenOlder: 0,
      enableSplit: false,
    },
    budget: {
      ...budgetDefaults,
      dailyTokens: options.dailyTokens ?? 100_000,
    },
    send: {
      ...sendDefaults,
      accountPerMinute: 100,
      groupPerMinute: 100,
      dailyMaxMessages: options.dailyMaxMessages ?? 100,
    },
    memory: {
      enabled: options.memoryEnabled ?? false,
      profiles: { enabled: options.memoryEnabled ?? false },
    },
  });
}

describe('M8-4 context selection core', () => {
  it('strips user names, mentions, and bot aliases so name similarity never links unrelated topics', () => {
    const strippedFirst = stripNamesAndAliasesForTopic('极光前端刚才说的牛肉拉面很好吃', {
      botAliases: ['小橘', 'mio'],
      participantNames: ['极光前端', '极光后端'],
    });
    const strippedSecond = stripNamesAndAliasesForTopic('@极光后端 小橘，Docker 网络怎么配？', {
      botAliases: ['小橘', 'mio'],
      participantNames: ['极光前端', '极光后端'],
    });
    expect(strippedFirst).not.toContain('极光前端');
    expect(strippedSecond).not.toContain('极光后端');
    expect(strippedSecond).not.toContain('小橘');

    const tokensFirst = extractTopicTokens('极光前端在讨论京都拉面', {
      botAliases: ['小橘'],
      participantNames: ['极光前端', '极光后端'],
    });
    const tokensSecond = extractTopicTokens('极光后端问小橘 Docker 桥接网络怎么配', {
      botAliases: ['小橘'],
      participantNames: ['极光前端', '极光后端'],
    });
    expect(computeTopicTokenOverlap(tokensFirst, tokensSecond)).toBe(0);

    const unrelatedBySimilarName = makeChatMessage({
      messageId: 'msg-sim-name-1',
      sender: { userId: 'user-aurora-fe', nickname: '极光前端' },
      timestamp: BASE_TIME_MS,
      text: '极光前端推荐的那家京都拉面真不错_NAME_SIMILARITY_NOISE',
    });
    const triggerMsg = makeChatMessage({
      messageId: 'msg-sim-name-2',
      sender: { userId: 'user-aurora-be', nickname: '极光后端' },
      timestamp: BASE_TIME_MS + 10_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' Docker 桥接网络容器端口不通怎么查？' },
      ],
    });
    const selected = selectRelevantContextMessages([unrelatedBySimilarName, triggerMsg], {
      platform: 'sim',
      groupId: 'group-alpha',
      triggerMessage: triggerMsg,
      selfUserId: SELF_BOT_ID,
      botAliases: ['小橘'],
      nowMs: BASE_TIME_MS + 10_000,
    });
    expect(selected.messages.map((item) => item.messageId)).toEqual(['msg-sim-name-2']);
  });

  it('enforces time gap and max unanchored age while pinning explicit multi-hop quote chains across gaps', () => {
    const rootMsg = makeChatMessage({
      messageId: 'msg-root-fact',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS - DEFAULT_MAX_UNANCHORED_AGE_MS - 120_000,
      text: '根事实：证书指纹 CERT_CHAIN_ROOT_01',
    });
    const midQuote = makeChatMessage({
      messageId: 'msg-mid-quote',
      sender: { userId: DAVE_USER_ID, nickname: '丁' },
      timestamp: BASE_TIME_MS - DEFAULT_EPISODE_GAP_MS - 60_000,
      replyToMessageId: 'msg-root-fact',
      segments: [
        { type: 'reply', messageId: 'msg-root-fact' },
        { type: 'text', text: '中间核对：已部署到网关节点' },
      ],
    });
    const staleUnanchored = makeChatMessage({
      messageId: 'msg-stale-noise',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS - DEFAULT_EPISODE_GAP_MS - 30_000,
      text: '很久之前聊的晚饭菜谱_STALE_GAP_NOISE',
    });
    const recentUnrelated = makeChatMessage({
      messageId: 'msg-recent-noise',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS - 15_000,
      text: '周末去公园野餐带什么零食_RECENT_NOISE',
    });
    const triggerMsg = makeChatMessage({
      messageId: 'msg-trigger-chain',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS,
      replyToMessageId: 'msg-mid-quote',
      segments: [
        { type: 'reply', messageId: 'msg-mid-quote' },
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 这个证书需要提前多久续签？' },
      ],
    });

    const selected = selectRelevantContextMessages(
      [rootMsg, midQuote, staleUnanchored, recentUnrelated, triggerMsg],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: triggerMsg,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS,
      },
    );

    expect(selected.messages.map((item) => item.messageId)).toEqual([
      'msg-root-fact',
      'msg-mid-quote',
      'msg-trigger-chain',
    ]);
    expect(selected.quotedTargets.map((item) => item.messageId)).toEqual([
      'msg-root-fact',
      'msg-mid-quote',
    ]);
    expect(selected.pinnedMessageIds).toContain('msg-root-fact');
    expect(selected.pinnedMessageIds).toContain('msg-mid-quote');
  });

  it('prevents same-sender topic switches from chaining into open continuation threads', () => {
    const defaults = createDefaultBehaviorConfig();
    const tracker = new ConversationContinuationTracker({
      ...defaults.conversationContinuation,
      enabled: true,
      ttlMs: 120_000,
    });
    const botQuestion = makeChatMessage({
      messageId: 'msg-bot-pg-q',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS,
      isSelf: true,
      text: '你这边 PostgreSQL 是哪个大版本？',
    });
    const recorded = tracker.recordBotQuestionSent({
      platform: 'sim',
      groupId: 'group-alpha',
      message: botQuestion,
      targetUserIds: [ALICE_USER_ID],
      anchorMessageIds: ['msg-alice-pg-anchor'],
      anchorTexts: ['PostgreSQL 账单表索引膨胀很严重'],
      botAliases: ['小橘', 'mio'],
      nowMs: BASE_TIME_MS,
    });
    expect(recorded).toBe(true);

    const explicitShiftMsg = makeChatMessage({
      messageId: 'msg-alice-shift',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS + 10_000,
      text: '小橘，换个话题，明天去杭州西湖怎么逛？',
    });
    const explicitShiftEval = tracker.evaluateMessage({
      message: explicitShiftMsg,
      addressing: detectAddressingSync({
        message: explicitShiftMsg,
        selfUserId: SELF_BOT_ID,
        aliases: ['小橘', 'mio'],
      }),
      selfUserId: SELF_BOT_ID,
      botAliases: ['小橘', 'mio'],
      isBotSender: false,
      isNonAnswer: false,
      nowMs: BASE_TIME_MS + 10_000,
    });
    expect(explicitShiftEval).toEqual({ status: 'none', noneReason: 'topic_shifted' });

    const newTopicQuestionMsg = makeChatMessage({
      messageId: 'msg-alice-new-q',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS + 20_000,
      text: '小橘，周末去京都看红叶住哪片区域方便？',
    });
    const newTopicEval = tracker.evaluateMessage({
      message: newTopicQuestionMsg,
      addressing: detectAddressingSync({
        message: newTopicQuestionMsg,
        selfUserId: SELF_BOT_ID,
        aliases: ['小橘', 'mio'],
      }),
      selfUserId: SELF_BOT_ID,
      botAliases: ['小橘', 'mio'],
      isBotSender: false,
      isNonAnswer: false,
      nowMs: BASE_TIME_MS + 20_000,
    });
    expect(newTopicEval).toEqual({ status: 'none', noneReason: 'topic_shifted' });

    const onTopicAnswerMsg = makeChatMessage({
      messageId: 'msg-alice-answer',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS + 30_000,
      text: '小橘，PostgreSQL 16，索引还是很大',
    });
    const onTopicEval = tracker.evaluateMessage({
      message: onTopicAnswerMsg,
      addressing: detectAddressingSync({
        message: onTopicAnswerMsg,
        selfUserId: SELF_BOT_ID,
        aliases: ['小橘', 'mio'],
      }),
      selfUserId: SELF_BOT_ID,
      botAliases: ['小橘', 'mio'],
      isBotSender: false,
      isNonAnswer: false,
      nowMs: BASE_TIME_MS + 30_000,
    });
    expect(onTopicEval.status).toBe('strong');
    expect(onTopicEval.evidence).toBe('alias_with_open_question');
  });

  it('isolates recalled messages, wrong group/platform/sessionGeneration, and M8-2 stale self trap words', () => {
    const versionOld = `sha256:${'1'.repeat(64)}`;
    const versionCurrent = `sha256:${'2'.repeat(64)}`;
    const wrongGroupMsg = makeChatMessage({
      groupId: 'group-beta',
      messageId: 'msg-wrong-group',
      timestamp: BASE_TIME_MS - 5_000,
      text: '抹茶千层蛋糕秘方_WRONG_GROUP',
    });
    const wrongPlatformMsg = makeChatMessage({
      platform: 'qqbot',
      groupId: 'group-alpha',
      messageId: 'msg-wrong-platform',
      timestamp: BASE_TIME_MS - 4_000,
      text: '抹茶千层蛋糕秘方_WRONG_PLATFORM',
    });
    const priorGenMsg = makeChatMessage({
      messageId: 'msg-prior-gen',
      sessionGeneration: 0,
      timestamp: BASE_TIME_MS - 3_000,
      text: '抹茶千层蛋糕秘方_PRIOR_GEN',
    });
    const recalledMsg = makeChatMessage({
      messageId: 'msg-recalled-secret',
      sessionGeneration: 1,
      timestamp: BASE_TIME_MS - 2_500,
      recalled: true,
      text: '抹茶千层蛋糕秘方_RECALLED',
    });
    const staleSelfWithTrap = makeChatMessage({
      messageId: 'msg-stale-self-trap',
      sessionGeneration: 1,
      isSelf: true,
      personaVersion: versionOld,
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS - 2_000,
      text: '本喵觉得抹茶千层蛋糕超级好吃喵_STALE_TRAP',
    });
    const currentTopicFact = makeChatMessage({
      messageId: 'msg-current-baking-fact',
      sessionGeneration: 1,
      sender: { userId: DAVE_USER_ID, nickname: '丁' },
      timestamp: BASE_TIME_MS - 1_500,
      text: '做抹茶千层蛋糕用动物淡奶油更稳定',
    });
    const triggerMsg = makeChatMessage({
      messageId: 'msg-baking-trigger',
      sessionGeneration: 1,
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS,
      replyToMessageId: 'msg-recalled-secret',
      segments: [
        { type: 'reply', messageId: 'msg-recalled-secret' },
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 抹茶千层蛋糕奶油打发到几成？' },
      ],
    });

    const selected = selectRelevantContextMessages(
      [
        wrongGroupMsg,
        wrongPlatformMsg,
        priorGenMsg,
        recalledMsg,
        staleSelfWithTrap,
        currentTopicFact,
        triggerMsg,
      ],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        sessionGeneration: 1,
        currentPersonaVersion: versionCurrent,
        triggerMessage: triggerMsg,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS,
      },
    );

    expect(selected.messages.map((item) => item.messageId)).toEqual([
      'msg-current-baking-fact',
      'msg-baking-trigger',
    ]);
    expect(selected.quotedTargets).toEqual([]);

    const judgeSelected = selectSemanticJudgeContextMessages(
      [wrongGroupMsg, priorGenMsg, recalledMsg, staleSelfWithTrap, currentTopicFact],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        sessionGeneration: 1,
        currentPersonaVersion: versionCurrent,
        windowMessages: [triggerMsg],
        candidateMessageIds: [triggerMsg.messageId],
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS,
      },
    );
    expect(judgeSelected.map((item) => item.messageId)).toEqual([
      'msg-current-baking-fact',
      'msg-baking-trigger',
    ]);
  });

  it('keeps bot replies attached to their immediate prompt rather than an earlier unrelated topic with shared phrasing', () => {
    const coffeeQuestion = makeChatMessage({
      messageId: 'msg-coffee-q',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS,
      text: '手冲咖啡豆怎么选研磨度？_COFFEE_UNRELATED',
    });
    const botCoffeeReply = makeChatMessage({
      messageId: 'msg-bot-coffee',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 1_000,
      isSelf: true,
      text: '收到我先记录一下参数_BOT_COFFEE',
    });
    const nginxQuestion = makeChatMessage({
      messageId: 'msg-nginx-q',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 20_000,
      text: 'Nginx 反向代理 8443 报 502_NGINX_CURRENT',
    });
    const botNginxReply = makeChatMessage({
      messageId: 'msg-bot-nginx',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 21_000,
      isSelf: true,
      text: '收到我先记录一下错误码_BOT_NGINX',
    });
    const followUpTrigger = makeChatMessage({
      messageId: 'msg-nginx-followup',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 40_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个还是报错' },
      ],
    });

    const selected = selectRelevantContextMessages(
      [coffeeQuestion, botCoffeeReply, nginxQuestion, botNginxReply, followUpTrigger],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: followUpTrigger,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 40_000,
      },
    );

    expect(selected.messages.map((item) => item.messageId)).toEqual([
      'msg-nginx-q',
      'msg-bot-nginx',
      'msg-nginx-followup',
    ]);

    const peerInterjection = makeChatMessage({
      messageId: 'msg-charlie-hotpot',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS + 20_500,
      text: '今晚吃潮汕牛肉火锅吧_HOTPOT_INTERJECT',
    });
    const botAtBobReply = makeChatMessage({
      messageId: 'msg-bot-at-bob',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 21_000,
      isSelf: true,
      segments: [
        { type: 'at', userId: BOB_USER_ID, name: '乙' },
        { type: 'text', text: ' 收到我先记录一下错误码_BOT_AT_BOB' },
      ],
    });
    const selectedByAtTarget = selectRelevantContextMessages(
      [
        coffeeQuestion,
        botCoffeeReply,
        nginxQuestion,
        peerInterjection,
        botAtBobReply,
        followUpTrigger,
      ],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: followUpTrigger,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 40_000,
      },
    );
    expect(selectedByAtTarget.messages.map((item) => item.messageId)).toEqual([
      'msg-nginx-q',
      'msg-bot-at-bob',
      'msg-nginx-followup',
    ]);

    const botExplicitReplyToCoffee = makeChatMessage({
      messageId: 'msg-bot-reply-coffee',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 21_000,
      isSelf: true,
      replyToMessageId: 'msg-coffee-q',
      segments: [
        { type: 'reply', messageId: 'msg-coffee-q' },
        { type: 'text', text: '浅烘豆建议中细研磨度_BOT_REPLY_COFFEE' },
      ],
    });
    const aliceFollowUp = makeChatMessage({
      messageId: 'msg-coffee-followup',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS + 35_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个水温要多少度？' },
      ],
    });
    const selectedByExplicitReply = selectRelevantContextMessages(
      [coffeeQuestion, nginxQuestion, botExplicitReplyToCoffee, aliceFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: aliceFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 35_000,
      },
    );
    expect(selectedByExplicitReply.messages.map((item) => item.messageId)).toEqual([
      'msg-coffee-q',
      'msg-bot-reply-coffee',
      'msg-coffee-followup',
    ]);

    const lateLexicalBotReply = makeChatMessage({
      messageId: 'msg-bot-late-nginx',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 65_000,
      isSelf: true,
      text: 'Nginx 8443 报 502 先查 upstream 超时配置',
    });
    const lateFollowUp = makeChatMessage({
      messageId: 'msg-late-nginx-followup',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 75_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个还是报错' },
      ],
    });
    const selectedAfterWindowFallback = selectRelevantContextMessages(
      [nginxQuestion, peerInterjection, lateLexicalBotReply, lateFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: lateFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 75_000,
      },
    );
    expect(selectedAfterWindowFallback.messages.map((item) => item.messageId)).toEqual([
      'msg-nginx-q',
      'msg-bot-late-nginx',
      'msg-late-nginx-followup',
    ]);
  });

  it('prevents consecutive bot replies from inheriting a prior bot cluster and routes topic switches to their own or matching cluster', () => {
    const aliceRedisQuestion = makeChatMessage({
      messageId: 'probe1-alice-redis',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS,
      text: 'Redis 连接池超时怎么排查？REDISQTAG',
    });
    const botRedisReply = makeChatMessage({
      messageId: 'probe1-bot-redis',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 2_000,
      isSelf: true,
      text: '先查 Redis maxclients 和慢查询日志 REDISBOTTAG',
    });
    const botNginxReply = makeChatMessage({
      messageId: 'probe1-bot-nginx',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 6_000,
      isSelf: true,
      text: '先查 Nginx 8443 报 502 的 upstream 超时配置 NGINXBOTTAG',
    });
    const nginxFollowUp = makeChatMessage({
      messageId: 'probe1-nginx-followup',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 12_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个还是报错' },
      ],
    });

    const selectedNewCluster = selectRelevantContextMessages(
      [aliceRedisQuestion, botRedisReply, botNginxReply, nginxFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: nginxFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 12_000,
      },
    );
    expect(selectedNewCluster.messages.map((item) => item.messageId)).toEqual([
      'probe1-bot-nginx',
      'probe1-nginx-followup',
    ]);

    const bobNginxQuestion = makeChatMessage({
      messageId: 'probe1-bob-nginx-q',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS - 4_000,
      text: 'Nginx 反向代理 8443 报 502 怎么排查？BOBNGINXQTAG',
    });
    const selectedMatchingCluster = selectRelevantContextMessages(
      [bobNginxQuestion, aliceRedisQuestion, botRedisReply, botNginxReply, nginxFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: nginxFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 12_000,
      },
    );
    expect(selectedMatchingCluster.messages.map((item) => item.messageId)).toEqual([
      'probe1-bob-nginx-q',
      'probe1-bot-nginx',
      'probe1-nginx-followup',
    ]);

    const externalBotNotice = makeChatMessage({
      messageId: 'probe1-ext-bot-weather',
      sender: { userId: 'sim-known-weather-bot', nickname: '天气播报', isBot: true },
      timestamp: BASE_TIME_MS + 4_000,
      text: '今天午后雷阵雨注意带伞 EXTBOTTAG',
    });
    const selectedIgnoringExternalBot = selectRelevantContextMessages(
      [externalBotNotice, botNginxReply, nginxFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: nginxFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        knownBotIds: ['sim-known-weather-bot'],
        nowMs: BASE_TIME_MS + 12_000,
      },
    );
    expect(selectedIgnoringExternalBot.messages.map((item) => item.messageId)).toEqual([
      'probe1-bot-nginx',
      'probe1-nginx-followup',
    ]);
  });

  it('never treats unrelated non-question human interjections as a bot immediate prompt and preserves the matching question cluster', () => {
    const bobNginxQuestion = makeChatMessage({
      messageId: 'probe2-bob-nginx',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS,
      text: 'Nginx 反向代理 8443 报 502 怎么排查？BOBNGINXP2',
    });
    const charlieHotpot = makeChatMessage({
      messageId: 'probe2-charlie-hotpot',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS + 5_000,
      text: '今晚火锅 CHARLIENOISEP2',
    });
    const botNginxReply = makeChatMessage({
      messageId: 'probe2-bot-nginx',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 8_000,
      isSelf: true,
      text: 'Nginx 8443 报 502 先查 upstream 超时和后端端口 BOTNGINXP2',
    });
    const bobFollowUp = makeChatMessage({
      messageId: 'probe2-bob-followup',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 15_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个还是报错' },
      ],
    });

    const selectedByLexical = selectRelevantContextMessages(
      [bobNginxQuestion, charlieHotpot, botNginxReply, bobFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: bobFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 15_000,
      },
    );
    expect(selectedByLexical.messages.map((item) => item.messageId)).toEqual([
      'probe2-bob-nginx',
      'probe2-bot-nginx',
      'probe2-bob-followup',
    ]);

    const botGenericReply = makeChatMessage({
      messageId: 'probe2-bot-generic',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 8_000,
      isSelf: true,
      text: '把错误日志贴一下看看 BOTGENERICP2',
    });
    const selectedWithGenericReply = selectRelevantContextMessages(
      [bobNginxQuestion, charlieHotpot, botGenericReply, bobFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: bobFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 15_000,
      },
    );
    expect(selectedWithGenericReply.messages.map((item) => item.messageId)).toEqual([
      'probe2-bob-nginx',
      'probe2-bot-generic',
      'probe2-bob-followup',
    ]);

    const charlieHotpotQuestion = makeChatMessage({
      messageId: 'probe2-charlie-hotpot-q',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS + 5_000,
      text: '今晚火锅去哪家吃？CHARLIEQNOISEP2',
    });
    const selectedOverInterveningQuestion = selectRelevantContextMessages(
      [bobNginxQuestion, charlieHotpotQuestion, botNginxReply, bobFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: bobFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 15_000,
      },
    );
    expect(selectedOverInterveningQuestion.messages.map((item) => item.messageId)).toEqual([
      'probe2-bob-nginx',
      'probe2-bot-nginx',
      'probe2-bob-followup',
    ]);

    const weatherChatter = makeChatMessage({
      messageId: 'probe2-weather-chatter',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS,
      text: '今天公园天气很舒服 WEATHERNOISEP2',
    });
    const botPostgresNotice = makeChatMessage({
      messageId: 'probe2-bot-pg-notice',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 5_000,
      isSelf: true,
      text: '今晚升级 Postgres 16 主从节点 BOTPGP2',
    });
    const postgresFollowUp = makeChatMessage({
      messageId: 'probe2-pg-followup',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS + 12_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' Postgres 16 升级需要停服多久？' },
      ],
    });
    const selectedStandaloneBotTopic = selectRelevantContextMessages(
      [weatherChatter, botPostgresNotice, postgresFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: postgresFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        nowMs: BASE_TIME_MS + 12_000,
      },
    );
    expect(selectedStandaloneBotTopic.messages.map((item) => item.messageId)).toEqual([
      'probe2-bot-pg-notice',
      'probe2-pg-followup',
    ]);
  });

  it('creates a new cluster for non-lexical bot replies when multiple unanswered prompts exist or only unrelated human chatter precedes them', () => {
    const versionOld = `sha256:${'9'.repeat(64)}`;
    const versionCurrent = `sha256:${'8'.repeat(64)}`;
    const aliceRedisQuestion = makeChatMessage({
      messageId: 'multi-alice-redis',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS,
      text: 'Redis 连接池超时怎么排查？MULTIREDISQ',
    });
    const bobNginxQuestion = makeChatMessage({
      messageId: 'multi-bob-nginx',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 4_000,
      text: 'Nginx 反向代理 8443 报 502 怎么排查？MULTINGINXQ',
    });
    const charlieHotpot = makeChatMessage({
      messageId: 'multi-charlie-hotpot',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS + 6_000,
      text: '今晚火锅 MULTICHARLIENOISE',
    });
    const botGenericReply = makeChatMessage({
      messageId: 'multi-bot-generic',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 8_000,
      isSelf: true,
      personaVersion: versionCurrent,
      text: '把错误日志贴一下看看 MULTIBOTGENERIC',
    });
    const bobFollowUp = makeChatMessage({
      messageId: 'multi-bob-followup',
      sender: { userId: BOB_USER_ID, nickname: '乙' },
      timestamp: BASE_TIME_MS + 14_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个还是报错' },
      ],
    });
    const aliceFollowUp = makeChatMessage({
      messageId: 'multi-alice-followup',
      sender: { userId: ALICE_USER_ID, nickname: '甲' },
      timestamp: BASE_TIME_MS + 14_000,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
        { type: 'text', text: ' 你刚才说的那个还是报错' },
      ],
    });

    const selectedForBob = selectRelevantContextMessages(
      [aliceRedisQuestion, bobNginxQuestion, charlieHotpot, botGenericReply, bobFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: bobFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        currentPersonaVersion: versionCurrent,
        nowMs: BASE_TIME_MS + 14_000,
      },
    );
    expect(selectedForBob.messages.map((item) => item.messageId)).toEqual([
      'multi-bot-generic',
      'multi-bob-followup',
    ]);

    const selectedForAlice = selectRelevantContextMessages(
      [aliceRedisQuestion, bobNginxQuestion, charlieHotpot, botGenericReply, aliceFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: aliceFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        currentPersonaVersion: versionCurrent,
        nowMs: BASE_TIME_MS + 14_000,
      },
    );
    expect(selectedForAlice.messages.map((item) => item.messageId)).toEqual([
      'multi-bot-generic',
      'multi-alice-followup',
    ]);

    const botShortReply = makeChatMessage({
      messageId: 'multi-bot-short',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 8_000,
      isSelf: true,
      personaVersion: versionCurrent,
      text: '收到，我看下',
    });
    const selectedShortAfterMulti = selectRelevantContextMessages(
      [aliceRedisQuestion, bobNginxQuestion, charlieHotpot, botShortReply, aliceFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: aliceFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        currentPersonaVersion: versionCurrent,
        nowMs: BASE_TIME_MS + 14_000,
      },
    );
    expect(selectedShortAfterMulti.messages.map((item) => item.messageId)).toEqual([
      'multi-bot-short',
      'multi-alice-followup',
    ]);

    const botStaleReply = makeChatMessage({
      messageId: 'multi-bot-stale',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 8_000,
      isSelf: true,
      personaVersion: versionOld,
      text: '旧版猫娘回复喵 MULTIBOTSTALE',
    });
    const selectedStaleAfterMulti = selectRelevantContextMessages(
      [aliceRedisQuestion, bobNginxQuestion, charlieHotpot, botStaleReply, aliceFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: aliceFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        currentPersonaVersion: versionCurrent,
        nowMs: BASE_TIME_MS + 14_000,
      },
    );
    expect(selectedStaleAfterMulti.messages.map((item) => item.messageId)).toEqual([
      'multi-bot-stale',
      'multi-alice-followup',
    ]);

    const weatherChatter = makeChatMessage({
      messageId: 'zero-weather-chatter',
      sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
      timestamp: BASE_TIME_MS,
      text: '今天公园天气很舒服 ZEROWEATHERNOISE',
    });
    const zeroShortBot = makeChatMessage({
      messageId: 'zero-bot-short',
      sender: { userId: SELF_BOT_ID, nickname: '小橘' },
      timestamp: BASE_TIME_MS + 5_000,
      isSelf: true,
      personaVersion: versionCurrent,
      text: '收到',
    });
    const selectedZeroUnansweredShort = selectRelevantContextMessages(
      [weatherChatter, zeroShortBot, aliceFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: aliceFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        currentPersonaVersion: versionCurrent,
        nowMs: BASE_TIME_MS + 14_000,
      },
    );
    expect(selectedZeroUnansweredShort.messages.map((item) => item.messageId)).toEqual([
      'zero-bot-short',
      'multi-alice-followup',
    ]);

    const selectedImmediateQuestion = selectRelevantContextMessages(
      [aliceRedisQuestion, bobNginxQuestion, botGenericReply, bobFollowUp],
      {
        platform: 'sim',
        groupId: 'group-alpha',
        triggerMessage: bobFollowUp,
        selfUserId: SELF_BOT_ID,
        botAliases: ['小橘'],
        currentPersonaVersion: versionCurrent,
        nowMs: BASE_TIME_MS + 14_000,
      },
    );
    expect(selectedImmediateQuestion.messages.map((item) => item.messageId)).toEqual([
      'multi-bob-nginx',
      'multi-bot-generic',
      'multi-bob-followup',
    ]);
  });
});

describe('M8-4 BotRuntime end-to-end context filtering', () => {
  it('filters topic shifts, long gaps, same-sender switches, similar names, peer interjections, and interleaved topics with zero extra LLM calls', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m84-runtime-topics-'));
    try {
      const clock = new ManualClock(BASE_TIME_MS);
      const store = await SqliteStore.open({ path: ':memory:' });
      const chatLlm = new RecordingFakeLlmClient('fake-m84-chat', 'fake-chat', (request, index) => {
        const promptText = extractUserPromptText(request);
        if (promptText.includes('REDIS_OLD_FACT')) {
          return createToolReply(index, ['先检查 Redis maxclients 配置_REDIS_OLD_BOT']);
        }
        if (promptText.includes('NGINX_FACT')) {
          return createToolReply(index, ['先看 upstream 和防火墙，用的什么系统？_NGINX_BOT_Q']);
        }
        return createToolReply(index, [`回合回复-${index}`]);
      });
      const adapter = new SimAdapter({
        groupId: 'group-alpha',
        botUserId: SELF_BOT_ID,
        botNickname: DEFAULT_TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const runtime = await BotRuntime.create({
        config: buildRuntimeConfig({
          dataDir: tempDir,
          allowlist: ['group-alpha'],
        }),
        adapter,
        store,
        llmClient: chatLlm,
        persona: DEFAULT_TEST_PERSONA,
        clock,
        random: () => 0.99,
        verbose: false,
        logWriter: () => undefined,
      });

      try {
        await runtime.start();

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-1-redis',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 我的 Redis 集群 10.0.0.8:6379 连接池超时_REDIS_OLD_FACT' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(1);

        await clock.advanceBy(15_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-2-shift',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 换个话题，明天去杭州西湖玩推荐什么路线？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(2);
        const shiftPrompt = extractUserPromptText(chatLlm.requests[1]);
        expect(shiftPrompt).toContain('杭州西湖');
        expect(shiftPrompt).not.toContain('REDIS_OLD_FACT');
        expect(shiftPrompt).not.toContain('REDIS_OLD_BOT');

        await clock.advanceBy(12 * 60_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-3-coffee',
            sender: { userId: BOB_USER_ID, nickname: '极光运维' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 请问手冲咖啡浅烘豆用多少度水温合适？_COFFEE_FACT' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(3);
        const afterGapPrompt = extractUserPromptText(chatLlm.requests[2]);
        expect(afterGapPrompt).toContain('COFFEE_FACT');
        expect(afterGapPrompt).not.toContain('杭州西湖');
        expect(afterGapPrompt).not.toContain('REDIS_OLD_FACT');

        await clock.advanceBy(20_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-4-same-sender-new',
            sender: { userId: BOB_USER_ID, nickname: '极光运维' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' Docker 镜像多阶段构建怎么瘦身？_DOCKER_NEW_TOPIC' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(4);
        const sameSenderNewPrompt = extractUserPromptText(chatLlm.requests[3]);
        expect(sameSenderNewPrompt).toContain('DOCKER_NEW_TOPIC');
        expect(sameSenderNewPrompt).not.toContain('COFFEE_FACT');
        expect(sameSenderNewPrompt).not.toContain('杭州西湖');

        await clock.advanceBy(10_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'noise-similar-name',
            sender: { userId: CHARLIE_USER_ID, nickname: '极光开发' },
            timestamp: clock.now(),
            text: '极光运维推荐的那家兰州牛肉面真好吃_SIMILAR_NAME_NOISE',
          }),
        });
        await clock.advanceBy(10_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-5-nginx',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 我本地 Nginx 反向代理 8443 端口报 502_NGINX_FACT' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(5);
        const nginxPrompt = extractUserPromptText(chatLlm.requests[4]);
        expect(nginxPrompt).toContain('NGINX_FACT');
        expect(nginxPrompt).not.toContain('SIMILAR_NAME_NOISE');
        expect(nginxPrompt).not.toContain('DOCKER_NEW_TOPIC');

        await clock.advanceBy(10_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'interject-hotpot-1',
            sender: { userId: BOB_USER_ID, nickname: '极光运维' },
            timestamp: clock.now(),
            text: '今晚去吃重庆老火锅吧，毛肚鸭肠必点_HOTPOT_INTERJECT_1',
          }),
        });
        await clock.advanceBy(10_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'interject-hotpot-2',
            sender: { userId: CHARLIE_USER_ID, nickname: '极光开发' },
            timestamp: clock.now(),
            text: '火锅锅底选微辣吧_HOTPOT_INTERJECT_2',
          }),
        });
        await clock.advanceBy(15_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-6-anaphora',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 你刚才说的那个还是报错，我用的是 Arch Linux' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(6);
        const anaphoraPrompt = extractUserPromptText(chatLlm.requests[5]);
        expect(anaphoraPrompt).toContain('NGINX_FACT');
        expect(anaphoraPrompt).toContain('NGINX_BOT_Q');
        expect(anaphoraPrompt).toContain('Arch Linux');
        expect(anaphoraPrompt).not.toContain('HOTPOT_INTERJECT_1');
        expect(anaphoraPrompt).not.toContain('HOTPOT_INTERJECT_2');
        expect(anaphoraPrompt).not.toContain('SIMILAR_NAME_NOISE');
        expect(anaphoraPrompt).not.toContain('COFFEE_FACT');

        await clock.advanceBy(12 * 60_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'multi-pg-1',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            text: '我们账单库的 PostgreSQL 索引膨胀很严重_PG_FACT_1',
          }),
        });
        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'multi-camp-1',
            sender: { userId: BOB_USER_ID, nickname: '极光运维' },
            timestamp: clock.now(),
            text: '周末郊区露营带双人帐篷和卡式炉_CAMPING_NOISE_1',
          }),
        });
        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'multi-pg-2',
            sender: { userId: DAVE_USER_ID, nickname: '丁' },
            timestamp: clock.now(),
            text: 'PostgreSQL 索引膨胀可以用 pg_repack 在线重建_PG_FACT_2',
          }),
        });
        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'multi-camp-2',
            sender: { userId: CHARLIE_USER_ID, nickname: '极光开发' },
            timestamp: clock.now(),
            text: '露营帐篷我带两顶，卡式炉也准备好了_CAMPING_NOISE_2',
          }),
        });
        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'turn-7-pg-trigger',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' PostgreSQL 的 pg_repack 在线重建索引会锁表吗？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(7);
        const interleavedPrompt = extractUserPromptText(chatLlm.requests[6]);
        expect(interleavedPrompt).toContain('PG_FACT_1');
        expect(interleavedPrompt).toContain('PG_FACT_2');
        expect(interleavedPrompt).toContain('pg_repack');
        expect(interleavedPrompt).not.toContain('CAMPING_NOISE_1');
        expect(interleavedPrompt).not.toContain('CAMPING_NOISE_2');
        expect(interleavedPrompt).not.toContain('NGINX_FACT');
      } finally {
        await runtime.stop();
        await store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves cross-window quotes, blocks recalled flowback, honors /new and cross-group boundaries, and retains long-term memory and send guards', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m84-runtime-quotes-reset-'));
    try {
      const clock = new ManualClock(BASE_TIME_MS);
      const store = await SqliteStore.open({ path: ':memory:' });
      await store.upsertGroupSummary({
        platform: 'sim',
        groupId: 'group-alpha',
        summary: '长期摘要A：核心集群在东京机房',
        coveredUntilId: 10,
        updatedAt: BASE_TIME_MS - 10_000,
      });
      await store.upsertMemberNote({
        platform: 'sim',
        groupId: 'group-alpha',
        userId: ALICE_USER_ID,
        note: '长期备注A：甲主力环境为 MacBook Pro',
        updatedAt: BASE_TIME_MS - 9_000,
      });
      await store.upsertGroupSummary({
        platform: 'sim',
        groupId: 'group-beta',
        summary: '长期摘要B：网关团队使用 Rust',
        coveredUntilId: 10,
        updatedAt: BASE_TIME_MS - 10_000,
      });

      const sentRecords: Array<{ readonly groupId: string; readonly message: OutgoingMessage }> =
        [];
      const chatLlm = new RecordingFakeLlmClient('fake-m84-chat', 'fake-chat', (request, index) => {
        const promptText = extractUserPromptText(request);
        if (promptText.includes('BETA_RUST_FACT')) {
          return createToolReply(index, ['收到B群Rust网关架构_BETA_RUST_BOT']);
        }
        return createToolReply(index, [`稳妥回应-${index}`]);
      });
      const adapter = new SimAdapter({
        groupId: 'group-alpha',
        botUserId: SELF_BOT_ID,
        botNickname: DEFAULT_TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: (groupId, message) => {
          sentRecords.push({ groupId, message });
          return 'confirm';
        },
      });
      const runtime = await BotRuntime.create({
        config: buildRuntimeConfig({
          dataDir: tempDir,
          allowlist: ['group-alpha', 'group-beta'],
          contextMessages: 4,
          memoryEnabled: true,
        }),
        adapter,
        store,
        llmClient: chatLlm,
        persona: DEFAULT_TEST_PERSONA,
        clock,
        random: () => 0.99,
        verbose: false,
        logWriter: () => undefined,
      });

      try {
        await runtime.start();

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-cert-old',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            text: '关键证书指纹：CERT_FP_ALPHA_9981',
          }),
        });
        await clock.advanceBy(15 * 60_000);
        for (let fillerIndex = 1; fillerIndex <= 5; fillerIndex += 1) {
          await clock.advanceBy(2_000);
          await adapter.emitEvent({
            type: 'message.created',
            message: makeChatMessage({
              groupId: 'group-alpha',
              messageId: `msg-filler-${fillerIndex}`,
              sender: { userId: BOB_USER_ID, nickname: '乙' },
              timestamp: clock.now(),
              text: `无关午饭闲聊_${fillerIndex}_FILLER_NOISE`,
            }),
          });
        }
        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-quote-across-window',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            replyToMessageId: 'msg-cert-old',
            segments: [
              { type: 'reply', messageId: 'msg-cert-old' },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 这条证书指纹什么时候过期？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);

        expect(chatLlm.requests).toHaveLength(1);
        const crossWindowPrompt = extractUserPromptText(chatLlm.requests[0]);
        expect(crossWindowPrompt).toContain('CERT_FP_ALPHA_9981');
        expect(crossWindowPrompt).toContain('[回复 甲(#1)「关键证书指纹：CERT_FP_ALPHA_9981」]');
        expect(crossWindowPrompt).not.toContain('FILLER_NOISE');
        expect(crossWindowPrompt).toContain('长期摘要A：核心集群在东京机房');
        expect(crossWindowPrompt).toContain('长期备注A：甲主力环境为 MacBook Pro');

        await clock.advanceBy(15 * 60_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-redis-keep',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            text: 'Redis 主节点地址 10.2.3.4_KEEP_FACT',
          }),
        });
        await clock.advanceBy(2_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-secret-temp',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            text: 'Redis 临时秘钥_RECALLED_TOKEN_777',
          }),
        });
        await clock.advanceBy(1_000);
        await adapter.emitEvent({
          type: 'message.recalled',
          platform: 'sim',
          groupId: 'group-alpha',
          messageId: 'msg-secret-temp',
          timestamp: clock.now(),
        });
        await clock.advanceBy(2_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-quote-recalled',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            replyToMessageId: 'msg-secret-temp',
            segments: [
              { type: 'reply', messageId: 'msg-secret-temp' },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 刚撤回的那条 Redis 秘钥需要轮换吗？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);

        expect(chatLlm.requests).toHaveLength(2);
        const recalledPrompt = extractUserPromptText(chatLlm.requests[1]);
        expect(recalledPrompt).toContain('10.2.3.4_KEEP_FACT');
        expect(recalledPrompt).not.toContain('RECALLED_TOKEN_777');
        expect(recalledPrompt).toContain('[回复 #msg-se...temp]');

        await clock.advanceBy(2_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-beta',
            messageId: 'msg-beta-rust-1',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' B群网关采用 Rust 异步框架_BETA_RUST_FACT' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(3);

        await clock.advanceBy(2_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-admin-new-alpha',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now(),
            text: '/new',
          }),
        });
        await settleRuntime(runtime, clock);
        expect(runtime.sessionManager.getSession('group-alpha')?.getSessionGeneration()).toBe(1);
        expect(runtime.sessionManager.getSession('group-beta')?.getSessionGeneration()).toBe(0);
        expect(chatLlm.requests).toHaveLength(3);

        await clock.advanceBy(2_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-alpha-gen1-quote-old',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            replyToMessageId: 'msg-cert-old',
            segments: [
              { type: 'reply', messageId: 'msg-cert-old' },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' Redis 主节点证书指纹新会话排查_GEN1_ALPHA' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(4);
        const alphaGen1Prompt = extractUserPromptText(chatLlm.requests[3]);
        expect(alphaGen1Prompt).toContain('GEN1_ALPHA');
        expect(alphaGen1Prompt).not.toContain('CERT_FP_ALPHA_9981');
        expect(alphaGen1Prompt).not.toContain('10.2.3.4_KEEP_FACT');
        expect(alphaGen1Prompt).not.toContain('BETA_RUST_FACT');
        expect(alphaGen1Prompt).not.toContain('BETA_RUST_BOT');
        expect(alphaGen1Prompt).toContain('长期摘要A：核心集群在东京机房');
        expect(alphaGen1Prompt).toContain('长期备注A：甲主力环境为 MacBook Pro');

        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-beta',
            messageId: 'msg-beta-rust-2',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' Rust 异步网关连接池怎么调优？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(5);
        const betaFollowupPrompt = extractUserPromptText(chatLlm.requests[4]);
        expect(betaFollowupPrompt).toContain('BETA_RUST_FACT');
        expect(betaFollowupPrompt).toContain('BETA_RUST_BOT');
        expect(betaFollowupPrompt).toContain('长期摘要B：网关团队使用 Rust');
        expect(betaFollowupPrompt).not.toContain('CERT_FP_ALPHA_9981');
        expect(betaFollowupPrompt).not.toContain('GEN1_ALPHA');

        const rawAlphaHistory = await store.recentMessages('group-alpha', 30, 'sim');
        expect(rawAlphaHistory.some((item) => item.messageId === 'msg-cert-old')).toBe(true);

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-admin-mute-alpha',
            sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
            timestamp: clock.now() + 1_000,
            text: '/mute',
          }),
        });
        await settleRuntime(runtime, clock);
        const sentBeforeMuted = sentRecords.length;
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            groupId: 'group-alpha',
            messageId: 'msg-alpha-muted-mention',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now() + 2_000,
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 静音状态下不应调用模型或发送' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(5);
        expect(sentRecords).toHaveLength(sentBeforeMuted);
      } finally {
        await runtime.stop();
        await store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps M8-2 stale and legacy self placeholders intact and prevents old persona trap words from pulling old topics', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m84-runtime-m82-'));
    const personaFile = path.join(tempDir, 'persona.md');
    const dbPath = path.join(tempDir, 'ir1s.db');

    try {
      const seedDb = new DatabaseSync(dbPath);
      try {
        const migrationRes = runMigrations(seedDb, DEFAULT_MIGRATIONS.slice(0, 15));
        expect(migrationRes.currentVersion).toBe(15);
        seedDb
          .prepare(
            `INSERT INTO messages (
              platform, group_id, message_id, sender_id, sender_name, timestamp,
              segments_json, text_plain, reply_to, is_self
            ) VALUES
              ('sim', 'group-alpha', 'legacy-pg-fact', ?, '甲', ?, '[{"type":"text","text":"核心数据库是 Postgres 16_LEGACY_FACT_M84"}]', '核心数据库是 Postgres 16_LEGACY_FACT_M84', NULL, 0),
              ('sim', 'group-alpha', 'legacy-old-self', ?, '小橘', ?, '[{"type":"text","text":"旧版无版本语气喵_LEGACY_TONE_M84"}]', '旧版无版本语气喵_LEGACY_TONE_M84', NULL, 1)`,
          )
          .run(ALICE_USER_ID, BASE_TIME_MS - 25_000, SELF_BOT_ID, BASE_TIME_MS - 20_000);
      } finally {
        seedDb.close();
      }

      writeFileSync(personaFile, PERSONA_V1_MARKDOWN, 'utf8');
      const versionOne = computePersonaVersion(
        parsePersonaMarkdown(PERSONA_V1_MARKDOWN, personaFile),
      );
      const versionTwo = computePersonaVersion(
        parsePersonaMarkdown(PERSONA_V2_MARKDOWN, personaFile),
      );
      expect(versionTwo).not.toBe(versionOne);

      const clock = new ManualClock(BASE_TIME_MS);
      const store = await SqliteStore.open({ path: dbPath });
      const chatLlm = new RecordingFakeLlmClient('fake-m84-chat', 'fake-chat', (request, index) => {
        if (request.system?.includes('傲娇猫娘') === true) {
          return createToolReply(index, [
            '本喵觉得连接数配200就行喵，顺便提一嘴抹茶千层蛋糕_V1_TRAP_M84',
          ]);
        }
        return createToolReply(index, [`冷静版回复-${index}`]);
      });
      const adapter = new SimAdapter({
        groupId: 'group-alpha',
        botUserId: SELF_BOT_ID,
        botNickname: '小橘',
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const runtime = await BotRuntime.create({
        config: buildRuntimeConfig({
          dataDir: tempDir,
          allowlist: ['group-alpha'],
          personaFile,
        }),
        adapter,
        store,
        llmClient: chatLlm,
        clock,
        random: () => 0.99,
        verbose: false,
        logWriter: () => undefined,
      });

      try {
        await runtime.start();
        expect(runtime.personaVersion).toBe(versionOne);

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'm82-turn-1-pg',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' Postgres 16 连接数上限怎么配？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(1);

        const storedAfterTurn1 = await store.recentMessages('group-alpha', 20, 'sim');
        const botV1Message = storedAfterTurn1.find(
          (item) => item.isSelf && extractPlainText(item.segments).includes('V1_TRAP_M84'),
        );
        expect(botV1Message?.personaVersion).toBe(versionOne);

        await clock.advanceBy(5_000);
        writeFileSync(personaFile, PERSONA_V2_MARKDOWN, 'utf8');

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'm82-turn-2-pg-quote',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            replyToMessageId: botV1Message!.messageId,
            segments: [
              { type: 'reply', messageId: botV1Message!.messageId },
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' Postgres 16 还需要加 PgBouncer 吗？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);

        expect(runtime.personaVersion).toBe(versionTwo);
        expect(chatLlm.requests).toHaveLength(2);
        const v2QuotePrompt = extractUserPromptText(chatLlm.requests[1]);
        expect(chatLlm.requests[1]?.system).toContain('冷静克制的技术群友');
        expect(v2QuotePrompt).toContain('LEGACY_FACT_M84');
        expect(v2QuotePrompt).toContain(
          `${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
        );
        expect(v2QuotePrompt).toContain(
          `[回复 ${STALE_SELF_REPLY_TARGET_LABEL}(#4)「${STALE_SELF_REPLY_PREVIEW_PLACEHOLDER}」]`,
        );
        expect(v2QuotePrompt).not.toContain('LEGACY_TONE_M84');
        expect(v2QuotePrompt).not.toContain('V1_TRAP_M84');
        expect(v2QuotePrompt).not.toContain('本喵');
        expect(v2QuotePrompt).not.toContain('抹茶千层蛋糕');

        await clock.advanceBy(10_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'm82-turn-3-baking',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 抹茶千层蛋糕淡奶油打发到几成合适？' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);

        expect(chatLlm.requests).toHaveLength(3);
        const bakingPrompt = extractUserPromptText(chatLlm.requests[2]);
        expect(bakingPrompt).toContain('抹茶千层蛋糕淡奶油');
        expect(bakingPrompt).not.toContain('LEGACY_FACT_M84');
        expect(bakingPrompt).not.toContain('Postgres 16');
        expect(bakingPrompt).not.toContain('V1_TRAP_M84');
        expect(bakingPrompt).not.toContain(STALE_SELF_AUTHOR_LABEL);
      } finally {
        await runtime.stop();
        await store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('filters SemanticJudge and Responder inputs in real BotRuntime and tracks exact request counts', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m84-runtime-judge-'));
    try {
      const clock = new ManualClock(BASE_TIME_MS);
      const store = await SqliteStore.open({ path: ':memory:' });
      const sessionLogs: SessionLogEntry[] = [];
      const chatLlm = new RecordingFakeLlmClient('fake-m84-chat', 'fake-chat', (_request, index) =>
        createToolReply(index, [
          index === 1 ? '具体报什么错呀？_BOT_DOCKER_Q' : '权限不足可以检查 Docker 挂载目录权限',
        ]),
      );
      const gateLlm = new RecordingFakeLlmClient('fake-m84-chat', 'fake-gate', (request) => {
        const promptText = extractUserPromptText(request);
        const targetMatch = /当前待判消息代号:\s*(m\d+)/.exec(promptText);
        const targetRef = targetMatch?.[1] ?? 'm3';
        return {
          text: JSON.stringify({
            target: 'me',
            topicRelation: 'bot_thread_continuation',
            evidenceStrength: 'strong',
            intent: 'answer_question',
            decision: 'respond_now',
            targetMessageRef: targetRef,
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 80, outputTokens: 24, totalTokens: 104 },
        };
      });
      const adapter = new SimAdapter({
        groupId: 'group-alpha',
        botUserId: SELF_BOT_ID,
        botNickname: DEFAULT_TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const runtime = await BotRuntime.create({
        config: buildRuntimeConfig({
          dataDir: tempDir,
          allowlist: ['group-alpha'],
          continuationEnabled: true,
          semanticJudgmentEnabled: true,
          allowNonMention: true,
          debounceMs: 1_000,
        }),
        adapter,
        store,
        llmClient: chatLlm,
        gateLlmClient: gateLlm,
        persona: DEFAULT_TEST_PERSONA,
        clock,
        random: () => 0.99,
        verbose: false,
        logWriter: () => undefined,
        onSessionLog: (entry) => sessionLogs.push(entry),
      });

      try {
        await runtime.start();

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'judge-old-typhoon',
            sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
            timestamp: clock.now(),
            text: '早间台风预警航班取消通知_OLD_TYPHOON_NOISE',
          }),
        });
        await clock.advanceBy(1_500);
        await settleRuntime(runtime, clock);

        await clock.advanceBy(15 * 60_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'judge-docker-anchor',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 我的 Docker 镜像在 Mac 上构建失败_DOCKER_ANCHOR' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(1);
        expect(gateLlm.requests).toHaveLength(0);

        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'judge-bbq-1',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            text: '今晚吃潮汕牛肉火锅吧_INTERLEAVED_HOTPOT_1',
          }),
        });
        await clock.advanceBy(200);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'judge-bbq-2',
            sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
            timestamp: clock.now(),
            text: '牛肉火锅点吊龙和匙柄_INTERLEAVED_HOTPOT_2',
          }),
        });
        await clock.advanceBy(2_000);
        await settleRuntime(runtime, clock);
        expect(gateLlm.requests).toHaveLength(0);
        expect(chatLlm.requests).toHaveLength(1);

        await clock.advanceBy(10_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'judge-alice-cand',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            text: '提示磁盘权限不足，重启也没用',
          }),
        });
        await clock.advanceBy(1_500);
        await settleRuntime(runtime, clock);

        expect(gateLlm.requests).toHaveLength(1);
        expect(chatLlm.requests).toHaveLength(2);

        const judgePrompt = extractUserPromptText(gateLlm.requests[0]);
        expect(judgePrompt).toContain('DOCKER_ANCHOR');
        expect(judgePrompt).toContain('BOT_DOCKER_Q');
        expect(judgePrompt).toContain('提示磁盘权限不足，重启也没用');
        expect(judgePrompt).not.toContain('OLD_TYPHOON_NOISE');
        expect(judgePrompt).not.toContain('INTERLEAVED_HOTPOT_1');
        expect(judgePrompt).not.toContain('INTERLEAVED_HOTPOT_2');

        const responderPrompt = extractUserPromptText(chatLlm.requests[1]);
        expect(responderPrompt).toContain('DOCKER_ANCHOR');
        expect(responderPrompt).toContain('BOT_DOCKER_Q');
        expect(responderPrompt).toContain('提示磁盘权限不足，重启也没用');
        expect(responderPrompt).not.toContain('OLD_TYPHOON_NOISE');
        expect(responderPrompt).not.toContain('INTERLEAVED_HOTPOT_1');
        expect(responderPrompt).not.toContain('INTERLEAVED_HOTPOT_2');
        expect(
          sessionLogs.some(
            (entry) =>
              entry.kind === 'gate_decision' && entry.data?.['reason'] === 'semantic_respond_now',
          ),
        ).toBe(true);
      } finally {
        await runtime.stop();
        await store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps consecutive bot topic switches and non-question interjections isolated in real BotRuntime model inputs', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m84-runtime-r4-'));
    try {
      const clock = new ManualClock(BASE_TIME_MS);
      const store = await SqliteStore.open({ path: ':memory:' });
      const chatLlm = new RecordingFakeLlmClient('fake-m84-chat', 'fake-chat', (request, index) => {
        const promptText = extractUserPromptText(request);
        if (promptText.includes('REDISQMARK')) {
          return createToolReply(index, ['先查 Redis maxclients 和慢查询 REDISBOTMARK']);
        }
        return createToolReply(index, [`稳妥回应-${index}`]);
      });
      const adapter = new SimAdapter({
        groupId: 'group-alpha',
        botUserId: SELF_BOT_ID,
        botNickname: DEFAULT_TEST_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const runtime = await BotRuntime.create({
        config: buildRuntimeConfig({
          dataDir: tempDir,
          allowlist: ['group-alpha'],
        }),
        adapter,
        store,
        llmClient: chatLlm,
        persona: DEFAULT_TEST_PERSONA,
        clock,
        random: () => 0.99,
        verbose: false,
        logWriter: () => undefined,
      });

      try {
        await runtime.start();

        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'r4-alice-redis',
            sender: { userId: ALICE_USER_ID, nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' Redis 连接池超时怎么排查？REDISQMARK' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(1);

        await clock.advanceBy(4_000);
        await store.insertMessage(
          makeChatMessage({
            messageId: 'r4-bot-nginx-second',
            sender: { userId: SELF_BOT_ID, nickname: '小橘' },
            timestamp: clock.now(),
            isSelf: true,
            personaVersion: runtime.personaVersion,
            text: 'Nginx 8443 报 502 先查 upstream 超时配置 BOTNGINXMARK',
          }),
        );

        await clock.advanceBy(5_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'r4-bob-followup-bot2',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 你刚才说的那个还是报错' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);
        expect(chatLlm.requests).toHaveLength(2);
        const probe1Prompt = extractUserPromptText(chatLlm.requests[1]);
        expect(probe1Prompt).toContain('BOTNGINXMARK');
        expect(probe1Prompt).not.toContain('REDISQMARK');
        expect(probe1Prompt).not.toContain('REDISBOTMARK');

        await clock.advanceBy(12 * 60_000);
        await store.insertMessage(
          makeChatMessage({
            messageId: 'r4-bob-nginx-q',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            text: 'Nginx 反向代理 8443 报 502 怎么排查？BOBNGINXMARK',
          }),
        );
        await clock.advanceBy(4_000);
        await store.insertMessage(
          makeChatMessage({
            messageId: 'r4-charlie-hotpot',
            sender: { userId: CHARLIE_USER_ID, nickname: '丙' },
            timestamp: clock.now(),
            text: '今晚火锅 CHARLIEHOTPOTMARK',
          }),
        );
        await clock.advanceBy(3_000);
        await store.insertMessage(
          makeChatMessage({
            messageId: 'r4-bot-nginx-after-charlie',
            sender: { userId: SELF_BOT_ID, nickname: '小橘' },
            timestamp: clock.now(),
            isSelf: true,
            personaVersion: runtime.personaVersion,
            text: 'Nginx 8443 报 502 先查 upstream 和后端端口 BOTAFTERCHARLIEMARK',
          }),
        );
        await clock.advanceBy(6_000);
        await adapter.emitEvent({
          type: 'message.created',
          message: makeChatMessage({
            messageId: 'r4-bob-nginx-followup',
            sender: { userId: BOB_USER_ID, nickname: '乙' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: SELF_BOT_ID, name: '小橘' },
              { type: 'text', text: ' 你刚才说的那个还是报错' },
            ],
          }),
        });
        await settleRuntime(runtime, clock);

        expect(chatLlm.requests).toHaveLength(3);
        const probe2Prompt = extractUserPromptText(chatLlm.requests[2]);
        expect(probe2Prompt).toContain('BOBNGINXMARK');
        expect(probe2Prompt).toContain('BOTAFTERCHARLIEMARK');
        expect(probe2Prompt).not.toContain('CHARLIEHOTPOTMARK');
        expect(probe2Prompt).not.toContain('REDISQMARK');
      } finally {
        await runtime.stop();
        await store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
