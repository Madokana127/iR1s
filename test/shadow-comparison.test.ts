import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock, type SimClock } from '../src/adapters/sim/clock.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  DEFAULT_SHADOW_COMPARISON_CONFIG,
  loadConfig,
  type AppConfig,
  type ShadowComparisonConfig,
} from '../src/config/index.js';
import type {
  AdapterCapabilities,
  AdapterEvent,
  AdapterEventHandler,
  MessageHandler,
  PlatformAdapter,
} from '../src/core/adapter.js';
import type { ChatMessage, OutgoingMessage, Segment } from '../src/core/events.js';
import {
  ShadowComparisonObserver,
  type ShadowComparisonReport,
} from '../src/core/shadow-comparison.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import type { SessionLogEntry } from '../src/core/session.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const BOT_ID = 'bot-shadow';

function makeMessage(
  overrides: Partial<ChatMessage> & {
    readonly messageId: string;
    readonly timestamp?: number;
    readonly text?: string;
  },
): ChatMessage {
  const { text = '普通聊天', timestamp = BASE_TIME, segments, ...rest } = overrides;
  return {
    platform: 'sim',
    groupId: 'grp-a',
    sender: { userId: 'u-a', nickname: '甲' },
    timestamp,
    segments: segments ?? [{ type: 'text', text }],
    isSelf: false,
    ...rest,
  };
}

function directMessage(
  messageId: string,
  overrides: Partial<ChatMessage> & { readonly timestamp?: number; readonly text?: string } = {},
): ChatMessage {
  return makeMessage({
    ...overrides,
    messageId,
    segments: [
      { type: 'at', userId: BOT_ID, name: '小橘' },
      { type: 'text', text: ` ${overrides.text ?? '请回答'}` },
    ],
  });
}

function makeObserver(
  overrides: Partial<ShadowComparisonConfig> = {},
  options: {
    readonly behavior?: ReturnType<typeof createDefaultBehaviorConfig>;
    readonly personaAliases?: readonly string[];
    readonly isGroupAllowed?: (groupId: string) => boolean;
    readonly enabled?: boolean;
  } = {},
): ShadowComparisonObserver {
  return new ShadowComparisonObserver({
    config: { ...DEFAULT_SHADOW_COMPARISON_CONFIG, enabled: true, ...overrides },
    behavior: options.behavior ?? createDefaultBehaviorConfig(),
    selfUserId: BOT_ID,
    personaAliases: options.personaAliases ?? ['小橘'],
    personaInterests: [{ label: '动画', keywords: ['新番'] }],
    ...(options.isGroupAllowed !== undefined
      ? { isGroupAllowed: (_platform, groupId) => options.isGroupAllowed?.(groupId) ?? false }
      : {}),
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
  });
}

function emit(observer: ShadowComparisonObserver, message: ChatMessage): void {
  observer.observeEvent({ type: 'message.created', message });
}

function mainDecision(
  observer: ShadowComparisonObserver,
  params: {
    readonly messageId: string;
    readonly action: 'skip' | 'respond_now';
    readonly groupId?: string;
    readonly reason?: string;
    readonly timestamp?: number;
  },
): void {
  observer.observeMainLog({
    timestamp: params.timestamp ?? BASE_TIME + 1_000,
    platform: 'sim',
    groupId: params.groupId ?? 'grp-a',
    kind: 'gate_decision',
    data: {
      action: params.action,
      reason: params.reason ?? 'shadow_test',
      ...(params.action === 'respond_now'
        ? { triggerMessageId: params.messageId }
        : { messageId: params.messageId }),
    },
  });
}

function expectAggregateOnly(report: ShadowComparisonReport): void {
  const serialized = JSON.stringify(report);
  expect(serialized).not.toContain('grp-a');
  expect(serialized).not.toContain('grp-b');
  expect(serialized).not.toContain('u-a');
  expect(serialized).not.toContain('你好');
  expect(report.modelCalls).toBe(0);
  expect(report.modelTokens).toBe(0);
  expect(report.incrementalCost.modelCalls).toBe(0);
  expect(report.incrementalCost.modelTokens).toBe(0);
}

class OfflineShadowAdapter implements PlatformAdapter {
  public readonly platform = 'sim' as const;
  public selfUserId: string;
  public selfDisplayName: string | undefined;
  public onStart: (() => void) | undefined;
  public readonly capabilities: AdapterCapabilities = {
    canReadAllMessages: true,
    canSendImage: false,
    canSendSticker: false,
    canFetchHistory: false,
    canPoke: false,
    canReact: false,
    observableEvents: {
      messageCreated: true,
      messageRecalled: true,
      messageUpdated: false,
      groupSendabilityChanged: false,
    },
  };
  public readonly sends: Array<{
    readonly groupId: string;
    readonly message: OutgoingMessage;
    readonly timestampMs: number;
  }> = [];
  private readonly eventHandlers = new Set<AdapterEventHandler>();
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly clock: SimClock;

  constructor(
    clock: SimClock,
    options: {
      readonly selfUserId?: string;
      readonly selfDisplayName?: string;
      readonly onStart?: () => void;
    } = {},
  ) {
    this.clock = clock;
    this.selfUserId = options.selfUserId ?? BOT_ID;
    this.selfDisplayName = options.selfDisplayName;
    this.onStart = options.onStart;
  }

  start(): Promise<void> {
    this.onStart?.();
    return Promise.resolve();
  }

  async stop(): Promise<void> {}

  onEvent(handler: AdapterEventHandler): () => void {
    this.eventHandlers.add(handler);
    return () => {
      this.eventHandlers.delete(handler);
    };
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  getSendPolicy(): { readonly mode: 'free' } {
    return { mode: 'free' };
  }

  sendGroupMessage(
    groupId: string,
    message: OutgoingMessage,
  ): Promise<{
    readonly messageId: string;
    readonly timestamp: number;
    readonly status: 'confirmed';
  }> {
    this.sends.push({ groupId, message, timestampMs: this.clock.now() });
    return Promise.resolve({
      messageId: `shadow-out-${this.sends.length}`,
      timestamp: this.clock.now(),
      status: 'confirmed',
    });
  }

  async emit(event: AdapterEvent): Promise<void> {
    for (const handler of [...this.eventHandlers]) {
      await handler(event);
    }
    if (event.type === 'message.created') {
      for (const handler of [...this.messageHandlers]) {
        await handler(event.message);
      }
    }
  }
}

class OfflineShadowLlm implements LlmClient {
  public readonly provider = 'offline-shadow-llm';
  public readonly kind = 'openai' as const;
  public readonly model = 'offline-shadow-model';
  public readonly requests: LlmChatRequest[] = [];

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    const replyTexts = ['明白啦我先看看', '收到我这就去办', '这个我知道一点点', '稍等我查下资料'];
    const replyText = replyTexts[(this.requests.length - 1) % replyTexts.length] ?? '收到';
    return Promise.resolve({
      text: '',
      toolCalls: [
        {
          id: `shadow-llm-call-${this.requests.length}`,
          name: 'send_messages',
          arguments: { messages: [{ text: replyText }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    });
  }
}

function buildRuntimeConfig(
  shadowEnabled: boolean,
  behaviorOverrides: Partial<ReturnType<typeof createDefaultBehaviorConfig>> = {},
): AppConfig {
  const defaults = createDefaultBehaviorConfig();
  return createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'offline-shadow',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-shadow-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'offline-shadow', model: 'offline-shadow-chat' },
        vision: { provider: 'offline-shadow', model: 'offline-shadow-vision' },
      },
    },
    store: { dataDir: path.join(os.tmpdir(), 'ir1s-shadow-in-memory-unused') },
    groups: { allowlist: ['grp-a', 'grp-b', 'grp-c'] },
    behavior: {
      ...defaults,
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      tiers: {
        quiet: { allowNonMention: true, baseProbability: 0.5, debounceMs: 0, maxCoalesceMs: 0 },
        normal: { allowNonMention: true, baseProbability: 0.5, debounceMs: 0, maxCoalesceMs: 0 },
        lively: { allowNonMention: true, baseProbability: 0.5, debounceMs: 0, maxCoalesceMs: 0 },
      },
      ...behaviorOverrides,
    },
    humanize: {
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
    send: { accountPerMinute: 100, groupPerMinute: 100, dailyMaxMessages: 1_000 },
    media: { enabled: false },
    memory: { enabled: false },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: shadowEnabled },
  });
}

async function createRuntimeHarness(shadowEnabled: boolean) {
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const adapter = new OfflineShadowAdapter(clock);
  const llm = new OfflineShadowLlm();
  const logs: string[] = [];
  const sessionLogs: SessionLogEntry[] = [];
  let randomCalls = 0;
  const runtime = await BotRuntime.create({
    config: buildRuntimeConfig(shadowEnabled),
    adapter,
    store,
    llmClient: llm,
    clock,
    random: () => {
      randomCalls += 1;
      return 0.1;
    },
    verbose: false,
    logWriter: (line) => logs.push(line),
    onSessionLog: (entry) => sessionLogs.push(entry),
  });
  await runtime.start();
  return {
    clock,
    store,
    adapter,
    llm,
    logs,
    sessionLogs,
    runtime,
    randomCalls: () => randomCalls,
  };
}

async function emitAndSettle(
  harness: Awaited<ReturnType<typeof createRuntimeHarness>>,
  event: AdapterEvent,
): Promise<void> {
  await harness.adapter.emit(event);
  await harness.runtime.flushEvents();
  await harness.clock.advanceBy(0);
  await harness.runtime.flushEvents();
  await harness.runtime.waitForSessionsIdle();
}

describe('M7-5c shadow comparison observer (offline, zero-send)', () => {
  it('defaults off in config, loads explicit YAML enablement, and reports disabled zeros', async () => {
    expect(DEFAULT_SHADOW_COMPARISON_CONFIG.enabled).toBe(false);
    const defaultConfig = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'p',
            kind: 'openai',
            baseUrl: 'https://example.invalid/v1',
            apiKey: 'offline-placeholder',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'p', model: 'm' },
          vision: { provider: 'p', model: 'v' },
        },
      },
    });
    expect(defaultConfig.shadowComparison).toEqual({ ...DEFAULT_SHADOW_COMPARISON_CONFIG });
    expect(defaultConfig.shadowComparison.enabled).toBe(false);

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-shadow-config-'));
    const configPath = path.join(tempDir, 'config.yaml');
    try {
      writeFileSync(
        configPath,
        [
          'llm:',
          '  providers:',
          '    - name: p',
          '      kind: openai',
          '      baseUrl: https://example.invalid/v1',
          '      apiKey: offline-placeholder',
          '  slots:',
          '    chat: { provider: p, model: m }',
          '    vision: { provider: p, model: v }',
          'shadowComparison:',
          '  enabled: true',
          '  maxGroups: 2',
          '  maxInboundEventsPerMinute: 30',
          '',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({
        configPath,
        cwd: tempDir,
        env: {},
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(loaded.config.shadowComparison).toEqual({
        ...DEFAULT_SHADOW_COMPARISON_CONFIG,
        enabled: true,
        maxGroups: 2,
        maxInboundEventsPerMinute: 30,
      });
    } finally {
      unlinkSync(configPath);
      rmdirSync(tempDir);
    }

    const harness = await createRuntimeHarness(false);
    try {
      expect(harness.runtime.isShadowComparisonEnabled()).toBe(false);
      expect(harness.runtime.getShadowComparisonReport()).toMatchObject({
        status: 'disabled',
        modelCalls: 0,
        modelTokens: 0,
        events: { inboundMessages: 0 },
      });
      await harness.clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: directMessage('off-1', { timestamp: harness.clock.now(), text: '你好A' }),
      });
      expect(harness.adapter.sends).toHaveLength(1);
      expect(harness.runtime.getShadowComparisonReport().events.inboundMessages).toBe(0);
      expectAggregateOnly(harness.runtime.getShadowComparisonReport());
    } finally {
      await harness.runtime.stop();
      await harness.store.close();
    }
  });

  it('records candidate reply, latency, and aligned divergence with undecided kept separate', () => {
    const observer = makeObserver();
    expect(observer.isActive()).toBe(true);
    emit(observer, directMessage('m-1', { timestamp: BASE_TIME + 1_000 }));
    let report = observer.getReport();
    expect(report.candidateDecisions).toEqual({ reply: 0, silence: 0, undecided: 0, pending: 1 });
    emit(observer, directMessage('m-2', { timestamp: BASE_TIME + 3_000 }));
    mainDecision(observer, {
      messageId: 'm-1',
      action: 'skip',
      reason: 'probability_miss',
      timestamp: BASE_TIME + 2_000,
    });
    mainDecision(observer, {
      messageId: 'm-2',
      action: 'respond_now',
      reason: 'direct_mention',
      timestamp: BASE_TIME + 3_100,
    });
    observer.stop(BASE_TIME + 4_000);
    report = observer.getReport();
    expect(report.status).toBe('stopped');
    expect(report.candidateDecisions).toEqual({ reply: 2, silence: 0, undecided: 0, pending: 0 });
    expect(report.mainDecisions).toEqual({ reply: 1, silence: 1, ignored: 0 });
    expect(report.alignment).toMatchObject({
      comparablePairs: 2,
      candidateReplyMainSilence: 1,
      bothReply: 1,
      candidateSilenceMainReply: 0,
      candidateOnly: 0,
      pendingWithoutMain: 0,
    });
    expect(report.latency).toEqual({
      count: 2,
      totalDelayMs: 1_600,
      maxDelayMs: 800,
      averageDelayMs: 800,
    });
    expect(report.incrementalCost.candidateEvaluations).toBe(2);
    expect(report.incrementalCost.flushSteps).toBe(2);
    expectAggregateOnly(report);
  });

  it('marks semantic-required and stopped-pending opportunities undecided instead of silence', () => {
    const observer = makeObserver();
    emit(
      observer,
      makeMessage({
        messageId: 'sem-1',
        timestamp: BASE_TIME + 1_000,
        text: '小橘 你怎么看',
      }),
    );
    mainDecision(observer, {
      messageId: 'sem-1',
      action: 'respond_now',
      timestamp: BASE_TIME + 1_100,
    });
    observer.stop(BASE_TIME + 20_000);
    let report = observer.getReport();
    expect(report.candidateDecisions).toEqual({ reply: 0, silence: 0, undecided: 1, pending: 0 });
    expect(report.undecidedReasons).toEqual({ semantic_judgment_required: 1 });
    expect(report.alignment).toMatchObject({
      comparablePairs: 0,
      candidateUndecidedWithMain: 1,
    });
    expectAggregateOnly(report);

    const pendingObserver = makeObserver();
    emit(pendingObserver, directMessage('pending-1', { timestamp: BASE_TIME + 1_000 }));
    pendingObserver.stop(BASE_TIME + 1_500);
    report = pendingObserver.getReport();
    expect(report.candidateDecisions).toEqual({
      reply: 0,
      silence: 0,
      undecided: 1,
      pending: 0,
    });
    expect(report.undecidedReasons).toEqual({ shadow_stopped_before_decision: 1 });
    expect(report.alignment.candidateUndecidedOnly).toBe(1);
    expectAggregateOnly(report);
  });

  it('handles recalls per group without cross-group leakage', () => {
    const observer = makeObserver();
    emit(observer, directMessage('same-id', { groupId: 'grp-a', timestamp: BASE_TIME + 1_000 }));
    emit(observer, directMessage('same-id', { groupId: 'grp-b', timestamp: BASE_TIME + 1_000 }));
    observer.observeEvent({
      type: 'message.recalled',
      platform: 'sim',
      groupId: 'grp-b',
      messageId: 'same-id',
      operatorId: 'u-b',
      timestamp: BASE_TIME + 1_200,
    });
    observer.stop(BASE_TIME + 3_000);
    const report = observer.getReport();
    expect(report.groups).toEqual({ observed: 2, tracked: 2, limited: 0 });
    expect(report.events.recalls).toBe(1);
    expect(report.candidateDecisions).toEqual({
      reply: 1,
      silence: 0,
      undecided: 1,
      pending: 0,
    });
    expect(report.undecidedReasons).toEqual({ recalled_before_decision: 1 });
    expectAggregateOnly(report);
  });

  it('bounds groups, message/opportunity state, rate, and isolates errors', () => {
    const bounded = makeObserver({
      maxGroups: 2,
      maxTrackedMessagesPerGroup: 8,
      maxOpportunitiesPerGroup: 8,
      maxPendingWindowsPerGroup: 4,
      maxInboundEventsPerMinute: 2,
      maxFlushStepsPerEvent: 2,
    });
    const times = [1_000, 1_200, 1_400, 1_600];
    for (const [index, offset] of times.entries()) {
      emit(bounded, directMessage(`rate-${index}`, { timestamp: BASE_TIME + offset }));
    }
    emit(bounded, directMessage('grp-b-1', { groupId: 'grp-b', timestamp: BASE_TIME + 2_000 }));
    emit(bounded, directMessage('grp-c-1', { groupId: 'grp-c', timestamp: BASE_TIME + 2_100 }));
    bounded.stop(BASE_TIME + 10_000);
    let report = bounded.getReport();
    expect(report.groups).toEqual({ observed: 2, tracked: 2, limited: 1 });
    expect(report.events.inboundMessages).toBe(5);
    expect(report.events.overloadDropped).toBeGreaterThanOrEqual(3);
    expect(report.events.errors).toBe(0);
    expect(report.state.messages).toBeLessThanOrEqual(8);
    expect(report.state.opportunities).toBeLessThanOrEqual(8);
    expectAggregateOnly(report);

    const stateBounded = makeObserver({
      maxTrackedMessagesPerGroup: 8,
      maxOpportunitiesPerGroup: 8,
      maxInboundEventsPerMinute: 100,
    });
    for (let index = 0; index < 12; index += 1) {
      emit(stateBounded, directMessage(`state-${index}`, { timestamp: BASE_TIME + 1_000 + index }));
    }
    stateBounded.stop(BASE_TIME + 20_000);
    report = stateBounded.getReport();
    expect(report.events.stateLimitDropped).toBeGreaterThanOrEqual(4);
    expect(report.state.messages).toBeLessThanOrEqual(8);
    expect(report.state.opportunities).toBeLessThanOrEqual(8);
    expect(report.undecidedReasons.state_limit).toBeGreaterThanOrEqual(1);
    expectAggregateOnly(report);

    const errorObserver = makeObserver();
    const malformed = makeMessage({ messageId: 'bad-1', timestamp: BASE_TIME + 1_000 });
    Object.assign(malformed, { segments: null as unknown as Segment[] });
    emit(errorObserver, malformed);
    emit(errorObserver, directMessage('good-1', { timestamp: BASE_TIME + 2_000 }));
    errorObserver.stop(BASE_TIME + 5_000);
    report = errorObserver.getReport();
    expect(report.events.errors).toBe(1);
    expect(report.undecidedReasons.shadow_error).toBe(1);
    expect(report.candidateDecisions.reply).toBe(1);
    expectAggregateOnly(report);
  });

  it('coalesces non-trigger messages into one window decision without stopped-undecided inflation', () => {
    const observer = makeObserver();
    emit(observer, directMessage('co-1', { timestamp: BASE_TIME + 1_000, text: '请回答一' }));
    emit(observer, directMessage('co-2', { timestamp: BASE_TIME + 1_200, text: '请回答二' }));
    emit(observer, directMessage('co-3', { timestamp: BASE_TIME + 1_400, text: '请回答三' }));
    mainDecision(observer, {
      messageId: 'co-3',
      action: 'respond_now',
      reason: 'direct_mention',
      timestamp: BASE_TIME + 1_500,
    });
    observer.stop(BASE_TIME + 3_000);
    let report = observer.getReport();
    expect(report.events.inboundMessages).toBe(3);
    expect(report.events.coalescedNonTriggerMessages).toBe(2);
    expect(report.candidateDecisions).toEqual({ reply: 1, silence: 0, undecided: 0, pending: 0 });
    expect(report.undecidedReasons).toEqual({});
    expect(report.alignment).toMatchObject({
      comparablePairs: 1,
      bothReply: 1,
      candidateUndecidedWithMain: 0,
      pendingWithoutMain: 0,
    });
    expectAggregateOnly(report);

    const pendingObserver = makeObserver();
    emit(pendingObserver, directMessage('pw-1', { timestamp: BASE_TIME + 1_000, text: '待决一' }));
    emit(pendingObserver, directMessage('pw-2', { timestamp: BASE_TIME + 1_200, text: '待决二' }));
    pendingObserver.stop(BASE_TIME + 1_300);
    report = pendingObserver.getReport();
    expect(report.candidateDecisions).toEqual({ reply: 0, silence: 0, undecided: 1, pending: 0 });
    expect(report.undecidedReasons).toEqual({ shadow_stopped_before_decision: 1 });
    expect(report.events.coalescedNonTriggerMessages).toBe(1);
    expect(report.alignment.candidateUndecidedOnly).toBe(1);
    expectAggregateOnly(report);
  });

  it('isolates coalesced windows across groups and handles duplicate IDs and pre-decision recalls', () => {
    const observer = makeObserver();
    emit(observer, directMessage('dup-1', { groupId: 'grp-a', timestamp: BASE_TIME + 1_000 }));
    emit(observer, directMessage('dup-1', { groupId: 'grp-a', timestamp: BASE_TIME + 1_010 }));
    emit(observer, directMessage('dup-1', { groupId: 'grp-b', timestamp: BASE_TIME + 1_000 }));
    emit(observer, directMessage('dup-2', { groupId: 'grp-a', timestamp: BASE_TIME + 1_100 }));
    emit(observer, directMessage('dup-2', { groupId: 'grp-b', timestamp: BASE_TIME + 1_100 }));
    observer.observeEvent({
      type: 'message.recalled',
      platform: 'sim',
      groupId: 'grp-a',
      messageId: 'dup-1',
      operatorId: 'u-a',
      timestamp: BASE_TIME + 1_150,
    });
    observer.stop(BASE_TIME + 3_000);
    const report = observer.getReport();
    expect(report.groups).toEqual({ observed: 2, tracked: 2, limited: 0 });
    expect(report.events.inboundMessages).toBe(4);
    expect(report.events.ignored).toBe(1);
    expect(report.events.recalls).toBe(1);
    expect(report.events.coalescedNonTriggerMessages).toBe(1);
    expect(report.candidateDecisions).toEqual({ reply: 2, silence: 0, undecided: 1, pending: 0 });
    expect(report.undecidedReasons).toEqual({ recalled_before_decision: 1 });
    expect(report.alignment.mainOnly).toBe(0);
    expectAggregateOnly(report);
  });

  it('bounds coalesced window accounting under opportunity capacity pressure', () => {
    const observer = makeObserver({
      maxTrackedMessagesPerGroup: 8,
      maxOpportunitiesPerGroup: 8,
      maxInboundEventsPerMinute: 100,
    });
    for (let index = 0; index < 10; index += 1) {
      emit(
        observer,
        directMessage(`cap-${index}`, {
          timestamp: BASE_TIME + 1_000 + index * 10,
          text: `容量测试${index}`,
        }),
      );
    }
    observer.stop(BASE_TIME + 5_000);
    const report = observer.getReport();
    expect(report.events.inboundMessages).toBe(10);
    expect(report.events.stateLimitDropped).toBe(2);
    expect(report.state.messages).toBeLessThanOrEqual(8);
    expect(report.state.opportunities).toBeLessThanOrEqual(8);
    expect(report.candidateDecisions).toEqual({ reply: 1, silence: 0, undecided: 2, pending: 0 });
    expect(report.undecidedReasons).toEqual({ state_limit: 2 });
    expect(report.events.coalescedNonTriggerMessages).toBe(7);
    expectAggregateOnly(report);
  });

  it('keeps candidate gate intent free of outbound feedback assumptions', () => {
    const defaults = createDefaultBehaviorConfig();
    const observer = makeObserver(
      {},
      {
        behavior: {
          ...defaults,
          cooldownMs: 60_000,
          cooldownProbabilityFactor: 0,
          tiers: {
            quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          },
          dynamicTiming: {
            ...defaults.dynamicTiming,
            enabled: false,
            directMentionWaitMs: 0,
            followUpWaitMs: 0,
            fragmentWaitMs: 0,
            questionWaitMs: 0,
            ambientWaitMs: 0,
            semanticWaitMs: 100,
          },
        },
      },
    );
    emit(
      observer,
      makeMessage({ messageId: 'bound-1', timestamp: BASE_TIME + 1_000, text: '今天新番不错' }),
    );
    emit(
      observer,
      makeMessage({ messageId: 'bound-2', timestamp: BASE_TIME + 2_000, text: '明天新番也不错' }),
    );
    observer.stop(BASE_TIME + 3_000);
    const report = observer.getReport();
    expect(report.candidateDecisions.reply).toBe(2);
    expect(report.candidateDecisions.undecided).toBe(0);
    expect(report.mainDecisions).toEqual({ reply: 0, silence: 0, ignored: 0 });
    expect(report.alignment.candidateOnly).toBe(2);
    expect(report.modelCalls).toBe(0);
    expect(report.incrementalCost.modelCalls).toBe(0);
    expectAggregateOnly(report);
  });

  it('runs the main runtime identically with shadow off or on and emits no extra sends or model calls', async () => {
    const runScript = async (shadowEnabled: boolean) => {
      const harness = await createRuntimeHarness(shadowEnabled);
      const script: Array<{ readonly delayMs: number; readonly message: () => ChatMessage }> = [
        {
          delayMs: 1_000,
          message: () => directMessage('main-a1', { timestamp: hClock(harness), text: '你好A' }),
        },
        {
          delayMs: 1_000,
          message: () =>
            directMessage('main-b1', {
              groupId: 'grp-b',
              timestamp: hClock(harness),
              text: '你好B',
            }),
        },
        {
          delayMs: 1_000,
          message: () =>
            makeMessage({
              messageId: 'main-a2',
              timestamp: hClock(harness),
              text: '今天天气不错',
            }),
        },
      ];
      for (const item of script) {
        await harness.clock.advanceBy(item.delayMs);
        await emitAndSettle(harness, { type: 'message.created', message: item.message() });
      }
      const snapshot = {
        sends: harness.adapter.sends.map((send) => ({
          groupId: send.groupId,
          segments: send.message.segments,
          timestampMs: send.timestampMs,
        })),
        llmRequests: harness.llm.requests.length,
        storeRows: [
          ...(await harness.store.recentMessages('grp-a', 50, 'sim')),
          ...(await harness.store.recentMessages('grp-b', 50, 'sim')),
        ],
        budget: await harness.runtime.budgetLedger.getDaySummary(
          harness.runtime.budgetLedger.getDayKey(harness.clock.now()),
        ),
        randomCalls: harness.randomCalls(),
        sleepHistory: [...harness.clock.sleepHistory],
      };
      await harness.clock.advanceBy(1_000);
      await harness.runtime.stop();
      const report = harness.runtime.getShadowComparisonReport();
      await harness.store.close();
      return { snapshot, report, logs: harness.logs };
    };
    function hClock(harness: Awaited<ReturnType<typeof createRuntimeHarness>>): number {
      return harness.clock.now();
    }

    const off = await runScript(false);
    const on = await runScript(true);
    expect(on.snapshot).toEqual(off.snapshot);
    expect(on.snapshot.sends).toHaveLength(3);
    expect(on.snapshot.llmRequests).toBe(3);
    expect(off.report.status).toBe('disabled');
    expect(on.report.status).toBe('stopped');
    expect(on.report.groups.observed).toBe(2);
    expect(on.report.groups.tracked).toBe(2);
    expect(on.report.events.inboundMessages).toBe(3);
    expect(on.report.candidateDecisions).toMatchObject({ reply: 2, pending: 0 });
    expect(on.report.candidateDecisions.undecided).toBeGreaterThanOrEqual(1);
    expect(on.report.alignment).toMatchObject({
      bothReply: 2,
      candidateUndecidedWithMain: 1,
      unmatchedMainDecisions: 0,
    });
    expect(on.report.modelCalls).toBe(0);
    expect(on.report.modelTokens).toBe(0);
    expectAggregateOnly(on.report);
    const shadowLogs = on.logs.filter((line) => line.includes('[shadow] aggregate'));
    expect(shadowLogs.length).toBeGreaterThanOrEqual(1);
    expect(shadowLogs.join('\n')).not.toContain('grp-a');
    expect(shadowLogs.join('\n')).not.toContain('你好A');
  });

  it('supports explicit start, one-click disable, and fresh re-enable without touching the main path', async () => {
    const harness = await createRuntimeHarness(false);
    try {
      await harness.clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: directMessage('toggle-1', { timestamp: harness.clock.now(), text: '第一句' }),
      });
      expect(harness.adapter.sends).toHaveLength(1);
      expect(harness.runtime.getShadowComparisonReport().status).toBe('disabled');

      harness.runtime.enableShadowComparison();
      expect(harness.runtime.isShadowComparisonEnabled()).toBe(true);
      await harness.clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: directMessage('toggle-2', { timestamp: harness.clock.now(), text: '第二句' }),
      });
      expect(harness.adapter.sends).toHaveLength(2);
      const beforeDisable = harness.runtime.getShadowComparisonReport();
      expect(beforeDisable.status).toBe('active');
      expect(beforeDisable.events.inboundMessages).toBe(1);

      harness.runtime.setShadowComparisonEnabled(false);
      const disabledReport = harness.runtime.getShadowComparisonReport();
      expect(disabledReport.status).toBe('disabled');
      expect(disabledReport.undecidedReasons.shadow_disabled_before_decision).toBe(1);
      expect(disabledReport.candidateDecisions.silence).toBe(0);

      await harness.clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: directMessage('toggle-3', { timestamp: harness.clock.now(), text: '第三句' }),
      });
      expect(harness.adapter.sends).toHaveLength(3);
      expect(harness.runtime.getShadowComparisonReport()).toEqual(disabledReport);

      harness.runtime.enableShadowComparison();
      expect(harness.runtime.isShadowComparisonEnabled()).toBe(true);
      await harness.clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: directMessage('toggle-4', { timestamp: harness.clock.now(), text: '第四句' }),
      });
      const reenabled = harness.runtime.getShadowComparisonReport();
      expect(reenabled.events.inboundMessages).toBe(1);
      await harness.clock.advanceBy(2_000);
      await harness.runtime.stop();
      const stopped = harness.runtime.getShadowComparisonReport();
      expect(stopped.status).toBe('stopped');
      expect(stopped.candidateDecisions.reply).toBe(1);
      expect(stopped.modelCalls).toBe(0);
      expectAggregateOnly(stopped);
    } finally {
      await harness.store.close();
    }
  });

  it('tracks pre-send gate re-evaluations separately without altering main gate pairing', () => {
    const observer = makeObserver();
    emit(observer, directMessage('pre-1', { timestamp: BASE_TIME + 1_000 }));
    mainDecision(observer, {
      messageId: 'pre-1',
      action: 'respond_now',
      reason: 'direct_mention',
      timestamp: BASE_TIME + 1_100,
    });
    observer.observeMainLog({
      timestamp: BASE_TIME + 1_200,
      platform: 'sim',
      groupId: 'grp-a',
      kind: 'gate_decision',
      data: { action: 'respond_now', reason: 'pre_send_still_valid', stage: 'before_send' },
    });
    observer.observeMainLog({
      timestamp: BASE_TIME + 1_300,
      platform: 'sim',
      groupId: 'grp-a',
      kind: 'gate_decision',
      data: { action: 'skip', reason: 'pre_send_already_answered', stage: 'before_send' },
    });
    observer.observeMainLog({
      timestamp: BASE_TIME + 1_400,
      platform: 'sim',
      groupId: 'grp-a',
      kind: 'gate_decision',
      data: {
        action: 'skip',
        reason: 'pre_send_already_answered',
        messageId: 'pre-1',
        stage: 'before_send',
      },
    });
    observer.stop(BASE_TIME + 3_000);
    const report = observer.getReport();
    expect(report.events.preSendReevaluations).toBe(3);
    expect(report.events.preSendSkips).toBe(2);
    expect(report.mainDecisions).toEqual({ reply: 1, silence: 0, ignored: 0 });
    expect(report.candidateDecisions).toEqual({ reply: 1, silence: 0, undecided: 0, pending: 0 });
    expect(report.alignment).toMatchObject({
      comparablePairs: 1,
      bothReply: 1,
      candidateOnly: 0,
      pendingWithoutMain: 0,
      unmatchedCandidateDecisions: 0,
      unmatchedMainDecisions: 0,
    });
    expect(report.undecidedReasons).toEqual({});
    expectAggregateOnly(report);
  });

  it('reads adapter identity lazily after READY and resolves structured mentions, quotes, and aliases', async () => {
    const readySelfUserId = 'qq-self-ready-1';
    const readyDisplayName = 'DisplayAliasBot';
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const adapter = new OfflineShadowAdapter(clock, {
      selfUserId: '',
      selfDisplayName: undefined,
    });
    adapter.onStart = () => {
      adapter.selfUserId = readySelfUserId;
      adapter.selfDisplayName = readyDisplayName;
    };
    const llm = new OfflineShadowLlm();
    const logs: string[] = [];
    const sessionLogs: SessionLogEntry[] = [];
    const defaults = createDefaultBehaviorConfig();
    const config = buildRuntimeConfig(true, {
      weakAliasBoost: 1,
      tiers: {
        quiet: { allowNonMention: true, baseProbability: 0, debounceMs: 0, maxCoalesceMs: 0 },
        normal: { allowNonMention: true, baseProbability: 0, debounceMs: 0, maxCoalesceMs: 0 },
        lively: { allowNonMention: true, baseProbability: 0, debounceMs: 0, maxCoalesceMs: 0 },
      },
      dynamicTiming: {
        ...defaults.dynamicTiming,
        enabled: false,
        directMentionWaitMs: 0,
        followUpWaitMs: 0,
        fragmentWaitMs: 0,
        questionWaitMs: 0,
        ambientWaitMs: 0,
        semanticWaitMs: 100,
      },
    });
    const runtime = await BotRuntime.create({
      config,
      adapter,
      store,
      llmClient: llm,
      clock,
      random: () => 0.1,
      verbose: false,
      logWriter: (line) => logs.push(line),
      onSessionLog: (entry) => sessionLogs.push(entry),
    });
    const harness = {
      clock,
      store,
      adapter,
      llm,
      logs,
      sessionLogs,
      runtime,
      randomCalls: () => 0,
    };
    try {
      expect(adapter.selfUserId).toBe('');
      await runtime.start();
      expect(adapter.selfUserId).toBe(readySelfUserId);
      expect(adapter.selfDisplayName).toBe(readyDisplayName);
      expect(runtime.isShadowComparisonEnabled()).toBe(true);

      await clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: makeMessage({
          messageId: 'ready-at-1',
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: readySelfUserId, name: readyDisplayName },
            { type: 'text', text: ' 请回答' },
          ],
        }),
      });
      expect(adapter.sends).toHaveLength(1);

      await clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: makeMessage({
          messageId: 'ready-quote-1',
          timestamp: clock.now(),
          segments: [
            { type: 'reply', messageId: 'shadow-out-1' },
            { type: 'text', text: ' 接着说' },
          ],
          replyToMessageId: 'shadow-out-1',
        }),
      });

      await clock.advanceBy(1_000);
      await emitAndSettle(harness, {
        type: 'message.created',
        message: makeMessage({
          messageId: 'ready-alias-1',
          timestamp: clock.now(),
          text: `${readyDisplayName} 今天天气不错`,
        }),
      });

      await clock.advanceBy(1_000);
      await runtime.stop();
      const report = runtime.getShadowComparisonReport();
      expect(report.status).toBe('stopped');
      expect(report.events.inboundMessages).toBe(3);
      expect(report.candidateDecisions).toMatchObject({
        reply: 2,
        silence: 0,
        undecided: 1,
        pending: 0,
      });
      expect(report.undecidedReasons.semantic_judgment_required).toBe(1);
      expect(report.modelCalls).toBe(0);
      expect(report.modelTokens).toBe(0);
    } finally {
      await store.close();
    }
  });

  it('M8-3 resets only the targeted shadow group, finalizes pending opportunities, and ignores stale-generation self confirmations', () => {
    const observer = makeObserver();
    emit(
      observer,
      makeMessage({
        groupId: 'grp-a',
        messageId: 'shadow-a-pending',
        timestamp: BASE_TIME,
        text: '这是一条等待防抖的A群消息？',
      }),
    );
    emit(
      observer,
      makeMessage({
        groupId: 'grp-b',
        messageId: 'shadow-b-pending',
        timestamp: BASE_TIME + 100,
        text: '这是一条等待防抖的B群消息？',
      }),
    );

    observer.resetGroup('sim', 'grp-a');

    observer.observeMainLog({
      timestamp: BASE_TIME + 200,
      platform: 'sim',
      groupId: 'grp-a',
      kind: 'segment_sent',
      data: {
        status: 'confirmed',
        messageId: 'stale-self-msg-a',
        staleSessionGeneration: true,
      },
    });

    emit(
      observer,
      makeMessage({
        groupId: 'grp-a',
        messageId: 'shadow-a-quote-stale',
        timestamp: BASE_TIME + 300,
        replyToMessageId: 'stale-self-msg-a',
        segments: [
          { type: 'reply', messageId: 'stale-self-msg-a' },
          { type: 'text', text: '普通闲聊不该命中旧自发言引用' },
        ],
      }),
    );

    const reportBeforeStop = observer.getReport();
    expect(reportBeforeStop.undecidedReasons.session_reset_before_decision).toBe(1);
    expect(reportBeforeStop.candidateDecisions.reply).toBe(0);

    observer.stop(BASE_TIME + 30_000);
    const finalReport = observer.getReport();
    expect(finalReport.undecidedReasons.session_reset_before_decision).toBe(1);
    expect(finalReport.modelCalls).toBe(0);
    expect(finalReport.modelTokens).toBe(0);
  });
});
