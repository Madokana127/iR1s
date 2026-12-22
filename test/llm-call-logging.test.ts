import { PassThrough } from 'node:stream';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import { runBotCommand } from '../src/cli/run.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AppConfig,
  type BehaviorConfig,
} from '../src/config/index.js';
import { extractPlainText, type ChatMessage } from '../src/core/events.js';
import type { Persona } from '../src/core/persona.js';
import type { SocialDecisionRequest } from '../src/core/social-decision.js';
import {
  LlmError,
  LlmRuntimeState,
  formatLlmSlotsBrief,
  type EmbeddingClient,
  type LlmCallTraceEvent,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import { BotRuntime, formatVerboseSessionLog } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const GROUP_ID = 'group-a';
const SELF_BOT_ID = 'sim-bot';
const ADMIN_USER_ID = 'admin-1';
const API_KEY_CANARY = 'sk-llm-log-secret-CANARY-123';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m9-11-'));
  tempDirs.push(dir);
  return dir;
}

function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

afterEach(() => {
  cleanupTempDirs();
});

function baseTier() {
  return {
    allowNonMention: false,
    baseProbability: 0,
    debounceMs: 0,
    maxCoalesceMs: 0,
  };
}

function buildLoggingConfig(options: {
  readonly dataDir: string;
  readonly behavior?: Partial<BehaviorConfig>;
  readonly baseUrl?: string;
  readonly gateBaseUrl?: string;
  readonly embeddingBaseUrl?: string;
  readonly embeddingSlot?: boolean;
  readonly gateSlot?: boolean;
}): AppConfig {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
  const budgetDefaults = createDefaultBudgetConfig();
  const sendDefaults = createDefaultSendConfig();
  const tier = baseTier();
  return createAppConfigWithDefaults({
    adapter: 'sim',
    llm: {
      providers: [
        {
          name: 'main',
          kind: 'openai',
          baseUrl: options.baseUrl ?? 'https://example.invalid/v1',
          apiKey: API_KEY_CANARY,
          apiKeySource: 'config',
        },
        {
          name: 'backup',
          kind: 'openai',
          baseUrl: options.baseUrl ?? 'https://example.invalid/v1',
          apiKey: 'sk-backup-secret-CANARY-456',
          apiKeySource: 'config',
        },
        {
          name: 'gate-provider',
          kind: 'openai',
          baseUrl: options.gateBaseUrl ?? 'https://example.invalid/v1',
          apiKey: 'sk-gate-secret-CANARY-789',
          apiKeySource: 'config',
        },
        {
          name: 'embed-prov',
          kind: 'openai',
          baseUrl: options.embeddingBaseUrl ?? 'https://example.invalid/v1',
          apiKey: 'sk-embed-secret-CANARY-000',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'main', model: 'chat-m' },
        vision: { provider: 'main', model: 'vision-m' },
        ...(options.gateSlot === true
          ? { gate: { provider: 'gate-provider', model: 'gate-m' } }
          : {}),
        ...(options.embeddingSlot === true
          ? { embedding: { provider: 'embed-prov', model: 'embed-m' } }
          : {}),
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [GROUP_ID] },
    persona: { file: null },
    admin: {
      users: [{ platform: 'sim', userId: ADMIN_USER_ID }],
      commandPrefix: '/',
    },
    logging: { level: 'debug', format: 'pretty', timestamp: 'time' },
    budget: {
      ...budgetDefaults,
      dailyTokens: 500_000,
      perGroupDailyTokens: 500_000,
    },
    send: {
      ...sendDefaults,
      accountPerMinute: 1_000,
      groupPerMinute: 1_000,
      dailyMaxMessages: 10_000,
    },
    humanize: {
      ...humanizeDefaults,
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
      dedupRecentCount: 0,
    },
    behavior: {
      ...behaviorDefaults,
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: 16,
      tiers: { quiet: tier, normal: tier, lively: tier },
      ...options.behavior,
    },
    media: { enabled: false },
    memory: { enabled: false, profiles: { enabled: false } },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  });
}

function makeMention(text: string, messageId: string, senderUserId = 'member-1'): ChatMessage {
  return {
    platform: 'sim',
    groupId: GROUP_ID,
    messageId,
    sender: { userId: senderUserId, nickname: '群友' },
    timestamp: BASE_TIME,
    segments: [
      { type: 'at', userId: SELF_BOT_ID, name: '小测' },
      { type: 'text', text: ` ${text}` },
    ],
    isSelf: false,
  };
}

class ScriptedLlmClient implements LlmClient {
  readonly provider: string;
  readonly kind = 'openai' as const;
  readonly model: string;
  readonly requests: LlmChatRequest[] = [];
  private readonly handler: (request: LlmChatRequest, index: number) => LlmChatResponse;

  constructor(
    provider: string,
    model: string,
    handler: (request: LlmChatRequest, index: number) => LlmChatResponse,
  ) {
    this.provider = provider;
    this.model = model;
    this.handler = handler;
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve(this.handler(request, this.requests.length));
  }
}

function toolReply(text: string, usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 }) {
  return {
    text: '',
    toolCalls: [
      {
        id: 'call-send',
        name: 'send_messages',
        arguments: { messages: [{ text }] },
      },
    ],
    stopReason: 'tool_use' as const,
    usage,
  };
}

async function pumpUntil(
  runtime: BotRuntime,
  clock: ManualClock,
  predicate: () => boolean,
  description: string,
  maxRounds = 80,
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await runtime.flushEvents();
    await clock.advanceBy(0);
    await runtime.flushEvents();
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function createRuntimeForLogs(options: {
  readonly configOptions: Parameters<typeof buildLoggingConfig>[0];
  readonly llmClient?: LlmClient;
  readonly gateLlmClient?: LlmClient;
  readonly embeddingClient?: EmbeddingClient;
  readonly persona?: Persona;
  readonly clockStartMs?: number;
}): Promise<{
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly logs: string[];
  readonly sent: string[];
  readonly close: () => Promise<void>;
}> {
  const clock = new ManualClock(options.clockStartMs ?? BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const logs: string[] = [];
  const sent: string[] = [];
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: SELF_BOT_ID,
    botNickname: '小测',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (_groupId, message) => {
      sent.push(extractPlainText(message.segments));
      return 'confirm';
    },
  });
  const runtime = await BotRuntime.create({
    config: buildLoggingConfig(options.configOptions),
    adapter,
    store,
    clock,
    random: () => 0.1,
    verbose: true,
    logWriter: (line) => logs.push(line),
    ...(options.llmClient !== undefined ? { llmClient: options.llmClient } : {}),
    ...(options.gateLlmClient !== undefined ? { gateLlmClient: options.gateLlmClient } : {}),
    ...(options.embeddingClient !== undefined ? { embeddingClient: options.embeddingClient } : {}),
    ...(options.persona !== undefined ? { persona: options.persona } : {}),
  });
  await runtime.start();
  return {
    runtime,
    adapter,
    clock,
    store,
    logs,
    sent,
    close: async () => {
      await runtime.stop();
      await store.close();
    },
  };
}

async function createMockOpenAiServer(): Promise<{
  readonly baseUrl: string;
  readonly requests: Array<{ readonly model: string; readonly auth: string }>;
  readonly close: () => Promise<void>;
}> {
  const requests: Array<{ readonly model: string; readonly auth: string }> = [];
  const server = createServer((rawReq: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    rawReq.on('data', (chunk: Buffer) => chunks.push(chunk));
    rawReq.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const model = typeof body['model'] === 'string' ? body['model'] : '';
      const auth =
        typeof rawReq.headers.authorization === 'string' ? rawReq.headers.authorization : '';
      requests.push({ model, auth });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `call-${requests.length}`,
                    type: 'function',
                    function: {
                      name: 'send_messages',
                      arguments: JSON.stringify({ messages: [{ text: `回复-${model}` }] }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('mock server address unavailable');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error !== undefined ? reject(error) : resolve()));
      });
    },
  };
}

describe('M9-11 LLM slot call logging', () => {
  it('formats compact slot summaries and traces LLM runtime calls per slot with gate task classification', async () => {
    const config = buildLoggingConfig({
      dataDir: createTempDir(),
      gateSlot: true,
      embeddingSlot: true,
    });
    const events: LlmCallTraceEvent[] = [];
    const chatClient = new ScriptedLlmClient('main', 'chat-m', () =>
      toolReply('ok', { inputTokens: 12, outputTokens: 6, totalTokens: 18 }),
    );
    const gateClient = new ScriptedLlmClient('gate-provider', 'gate-m', (request) => {
      const system = request.system ?? '';
      if (system.includes('shouldParticipate')) {
        return {
          text: JSON.stringify({ shouldParticipate: true, action: 'respond' }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 },
        };
      }
      return {
        text: JSON.stringify({
          target: 'other_member',
          topicRelation: 'unrelated',
          evidenceStrength: 'weak',
          intent: 'chitchat',
          decision: 'observe',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 14, outputTokens: 7, totalTokens: 21 },
      };
    });
    const embeddingClient: EmbeddingClient = {
      provider: 'embed-prov',
      kind: 'openai',
      model: 'embed-m',
      embed: (request) =>
        Promise.resolve({
          embeddings: Array.from(
            { length: typeof request.input === 'string' ? 1 : request.input.length },
            () => [0.1, 0.2, 0.3],
          ),
          usage: { inputTokens: 4 },
        }),
    };
    const state = new LlmRuntimeState({
      initialLlmConfig: config.llm,
      injected: {
        llmClient: chatClient,
        gateLlmClient: gateClient,
        embeddingClient,
      },
      onModelCall: (event) => events.push(event),
    });
    expect(state.formatCompactSlots()).toBe(
      'chat=main/chat-m(openai,tools) | vision=main/vision-m(openai) | gate=gate-provider/gate-m(openai) | memory=复用chat | translate=复用chat | embedding=embed-prov/embed-m(openai)',
    );
    expect(formatLlmSlotsBrief(state.getStatusSummary())).toBe(state.formatCompactSlots());

    const chatResponse = await state.chatClient.chat({
      messages: [{ role: 'user', content: '你好' }],
    });
    expect(chatResponse.stopReason).toBe('tool_use');
    await state.gateClient.chat({
      system: '请输出 topicRelation 与 targetMessageRef 的 JSON',
      messages: [{ role: 'user', content: '内容' }],
    });
    await state.gateClient.chat({
      system: '请判断 newInfoRelation 与 planned_reply 是否 already_answered',
      messages: [{ role: 'user', content: '内容' }],
    });
    await state.gateClient.chat({
      system: '请输出 shouldParticipate 与 respond|wait|silent',
      messages: [{ role: 'user', content: '内容' }],
    });
    await state.gateClient.chat({
      system: '自定义门控提示',
      messages: [{ role: 'user', content: '内容' }],
    });
    await state.getEmbeddingClient()?.embed({ input: ['a', 'b'] });
    await expect(
      state.gateClient.chat({
        system: 'shouldParticipate',
        messages: [{ role: 'user', content: '内容' }],
      }),
    ).resolves.toBeDefined();
    expect(events).toHaveLength(7);

    expect(events[0]).toMatchObject({
      slot: 'chat',
      provider: 'main',
      model: 'chat-m',
      operation: 'chat',
      status: 'ok',
      stopReason: 'tool_use',
      toolCallCount: 1,
      inputTokens: 12,
      outputTokens: 6,
      totalTokens: 18,
    });
    expect(typeof events[0]?.durationMs).toBe('number');
    expect(events[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(events[1]).toMatchObject({ slot: 'gate', gateTask: 'semantic_judge', status: 'ok' });
    expect(events[2]).toMatchObject({ slot: 'gate', gateTask: 'pre_send_judge', status: 'ok' });
    expect(events[3]).toMatchObject({ slot: 'gate', gateTask: 'social_decision', status: 'ok' });
    expect(events[4]).toMatchObject({ slot: 'gate', gateTask: 'gate', status: 'ok' });
    expect(events[5]).toMatchObject({
      slot: 'embedding',
      provider: 'embed-prov',
      model: 'embed-m',
      operation: 'embed',
      status: 'ok',
      inputCount: 2,
      dimensions: 3,
      inputTokens: 4,
    });

    // Error trace carries only fixed category/status code, never the raw message.
    const failingState = new LlmRuntimeState({
      initialLlmConfig: config.llm,
      injected: {
        llmClient: {
          provider: 'main',
          kind: 'openai',
          model: 'chat-m',
          chat: () =>
            Promise.reject(
              new LlmError({
                category: 'rate_limit',
                provider: 'main',
                statusCode: 429,
                message: `429 too many requests ${API_KEY_CANARY}`,
              }),
            ),
        },
      },
      onModelCall: (event) => events.push(event),
    });
    await expect(
      failingState.chatClient.chat({ messages: [{ role: 'user', content: 'x' }] }),
    ).rejects.toBeInstanceOf(LlmError);
    const failureEvent = events.at(-1);
    expect(failureEvent).toMatchObject({
      slot: 'chat',
      status: 'error',
      errorCategory: 'rate_limit',
      statusCode: 429,
    });
    expect(JSON.stringify(failureEvent)).not.toContain(API_KEY_CANARY);
  });

  it('prints startup slot overview and logs chat/social/embedding traces with timestamps and no secrets', async () => {
    const tempDir = createTempDir();
    const startupLogs: string[] = [];
    const controller = new AbortController();
    const input = new PassThrough();
    const runPromise = runBotCommand({
      config: buildLoggingConfig({
        dataDir: path.join(tempDir, 'data-startup'),
        gateSlot: true,
        embeddingSlot: true,
      }),
      adapterKind: 'sim',
      groupId: GROUP_ID,
      cwd: tempDir,
      env: {},
      platform: 'linux',
      homeDir: '/home/tester',
      input,
      output: () => undefined,
      llmClient: new ScriptedLlmClient('main', 'chat-m', () => toolReply('hi')),
      clock: new ManualClock(BASE_TIME),
      random: () => 0.1,
      info: (line) => startupLogs.push(line),
      errorOut: (line) => startupLogs.push(line),
      signal: controller.signal,
      registerSignals: false,
      forceExit: () => undefined,
    });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (startupLogs.some((line) => line.includes('[run] 模型槽位 |'))) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    expect(await runPromise).toBe(0);
    const slotLine = startupLogs.find((line) => line.includes('[run] 模型槽位 |'));
    expect(slotLine).toBe(
      '[run] 模型槽位 | chat=main/chat-m(openai,tools) | vision=main/vision-m(openai) | gate=gate-provider/gate-m(openai) | memory=复用chat | translate=复用chat | embedding=embed-prov/embed-m(openai)',
    );
    expect(slotLine).not.toContain(API_KEY_CANARY);

    // Runtime chat + social decision + embedding trace logs.
    const socialGateClient = new ScriptedLlmClient('gate-provider', 'gate-m', () => ({
      text: JSON.stringify({ shouldParticipate: true, action: 'respond' }),
      toolCalls: [],
      stopReason: 'stop',
      usage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 },
    }));
    const embeddingClient: EmbeddingClient = {
      provider: 'embed-prov',
      kind: 'openai',
      model: 'embed-m',
      embed: (request) =>
        Promise.resolve({
          embeddings: Array.from(
            { length: typeof request.input === 'string' ? 1 : request.input.length },
            () => [1, 0, 0],
          ),
          usage: { inputTokens: 7 },
        }),
    };
    const persona: Persona = {
      name: '小测',
      personality: '喜欢咖啡',
      style: '简短',
      examples: [],
      taboos: [],
      interests: [{ label: '咖啡', keywords: ['手冲'] }],
      source: 'inline',
    };
    const harness = await createRuntimeForLogs({
      configOptions: {
        dataDir: path.join(tempDir, 'data-runtime'),
        gateSlot: true,
        embeddingSlot: true,
        embeddingBaseUrl: 'https://embed.invalid/v1',
        behavior: {
          aliases: ['小测'],
          semanticRetrieval: {
            ...createDefaultBehaviorConfig().semanticRetrieval,
            enabled: true,
            interestMatching: true,
            topK: 3,
            minSimilarity: 0.1,
          },
          personaParticipation: {
            ...createDefaultBehaviorConfig().personaParticipation,
            enabled: true,
          },
          socialDecision: {
            ...createDefaultBehaviorConfig().socialDecision,
            enabled: true,
            timeoutMs: 3_000,
          },
        },
      },
      llmClient: new ScriptedLlmClient('main', 'chat-m', () => toolReply('收到')),
      gateLlmClient: socialGateClient,
      embeddingClient,
      persona,
    });
    try {
      const mention = makeMention('想喝手冲咖啡', 'm-chat-1');
      await harness.adapter.emitEvent({ type: 'message.created', message: mention });
      await pumpUntil(
        harness.runtime,
        harness.clock,
        () => harness.logs.some((line) => line.includes('[verbose][llm][chat]')),
        'chat llm log',
      );
      const chatLine = harness.logs.find((line) => line.includes('[verbose][llm][chat]'));
      expect(chatLine).toMatch(
        /^\d{2}:\d{2}:\d{2}\.\d{3} \[verbose\]\[llm\]\[chat\] 调用 main\/chat-m \(openai\) -> 成功 \(stop=tool_use, tools=1, tokens=10\/5, \d+ms\)$/,
      );
      expect(chatLine).not.toContain(API_KEY_CANARY);
      const responderLine = harness.logs.find((line) => line.includes('[verbose][responder]'));
      expect(responderLine).toContain('model=main/chat-m');

      // Social decision via public gate interface.
      const decisionRequest: SocialDecisionRequest = {
        platform: 'sim',
        groupId: GROUP_ID,
        messageId: 'sd-1',
        selfUserId: SELF_BOT_ID,
        botName: '小测',
        trigger: 'ambiguous',
        triggerMessage: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'sd-trigger',
          sender: { userId: 'member-2', nickname: '群友' },
          timestamp: harness.clock.now(),
          segments: [{ type: 'text', text: '这个怎么选？' }],
          isSelf: false,
        },
        contextMessages: [],
        semanticOutput: {
          target: 'unclear',
          topicRelation: 'unrelated',
          evidenceStrength: 'weak',
          intent: 'chitchat',
          decision: 'silent',
        },
      };
      const decision = await harness.runtime.speakGate.evaluateSocialDecision(decisionRequest);
      expect(decision?.ok).toBe(true);
      expect(
        harness.logs.some((line) => line.includes('[verbose][llm][gate:social_decision]')),
      ).toBe(true);
      const socialLine = harness.logs.find((line) =>
        line.includes('[verbose][llm][gate:social_decision]'),
      );
      expect(socialLine).toContain('调用 gate-provider/gate-m (openai) -> 成功');
      expect(socialLine).toContain('tokens=20/9');

      // Non-mention message triggers semantic persona-interest embedding call.
      await harness.clock.advanceBy(2_000);
      await harness.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'm-embed-1',
          sender: { userId: 'member-3', nickname: '群友' },
          timestamp: harness.clock.now(),
          segments: [{ type: 'text', text: '想喝手冲咖啡' }],
          isSelf: false,
        },
      });
      await pumpUntil(
        harness.runtime,
        harness.clock,
        () => harness.logs.some((line) => line.includes('[verbose][llm][embedding]')),
        'embedding llm log',
      );
      const embedLine = harness.logs.find((line) => line.includes('[verbose][llm][embedding]'));
      expect(embedLine).toMatch(
        /^\d{2}:\d{2}:\d{2}\.\d{3} \[verbose\]\[llm\]\[embedding\] 调用 embed-prov\/embed-m \(openai\) -> 成功 \(条数=2, 维度=3, in=7, \d+ms\)$/,
      );
      expect(harness.logs.join('\n')).not.toContain(API_KEY_CANARY);
      expect(harness.logs.join('\n')).not.toContain('https://example.invalid');
      expect(harness.logs.join('\n')).not.toContain('https://embed.invalid');
    } finally {
      await harness.close();
    }
  });

  it('formats [verbose][gate] semantic/social details and traces semantic_judge/social_decision calls in runtime logs', async () => {
    const gateClient = new ScriptedLlmClient('gate-provider', 'gate-m', (request) => {
      const system = request.system ?? '';
      if (system.includes('shouldParticipate')) {
        return {
          text: JSON.stringify({
            shouldParticipate: false,
            action: 'silent',
            reasoning: '他人对话无需插话',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 18, outputTokens: 8, totalTokens: 26 },
        };
      }
      return {
        text: JSON.stringify({
          target: 'other_member',
          topicRelation: 'unrelated',
          evidenceStrength: 'weak',
          intent: 'chitchat',
          decision: 'observe',
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 16, outputTokens: 7, totalTokens: 23 },
      };
    });
    const harness = await createRuntimeForLogs({
      configOptions: {
        dataDir: createTempDir(),
        gateSlot: true,
        gateBaseUrl: 'https://gate.invalid/v1',
        behavior: {
          aliases: ['小橘'],
          mentionDebounceMs: 0,
          cooldownMs: 0,
          tiers: {
            quiet: baseTier(),
            normal: {
              allowNonMention: true,
              baseProbability: 0,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            lively: baseTier(),
          },
          conversationContinuation: {
            ...createDefaultBehaviorConfig().conversationContinuation,
            enabled: true,
            ttlMs: 120_000,
          },
          semanticJudgment: {
            ...createDefaultBehaviorConfig().semanticJudgment,
            enabled: true,
            recentBotWindowMs: 120_000,
            timeoutMs: 5_000,
            maxCallsPerMinute: 12,
          },
          socialDecision: {
            ...createDefaultBehaviorConfig().socialDecision,
            enabled: true,
            timeoutMs: 1_000,
          },
          dynamicTiming: {
            ...createDefaultBehaviorConfig().dynamicTiming,
            enabled: false,
          },
        },
      },
      llmClient: new ScriptedLlmClient('main', 'chat-m', () => toolReply('收到')),
      gateLlmClient: gateClient,
    });
    try {
      // Seed a bot question thread so a non-mention reply becomes semantic-judge eligible.
      const botQuestion: ChatMessage = {
        platform: 'sim',
        groupId: GROUP_ID,
        messageId: 'bot-q',
        sender: { userId: SELF_BOT_ID, nickname: '小橘' },
        timestamp: harness.clock.now(),
        segments: [{ type: 'text', text: '用的什么系统？' }],
        isSelf: true,
      };
      await harness.store.insertMessage(botQuestion);
      harness.runtime.speakGate.recordBotQuestionSent({
        platform: 'sim',
        groupId: GROUP_ID,
        message: botQuestion,
        targetUserIds: ['u-a'],
      });
      harness.runtime.speakGate.recordBotMessageSent(GROUP_ID, harness.clock.now(), 'sim');
      await harness.clock.advanceBy(5_000);
      await harness.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'm-semantic-1',
          sender: { userId: 'u-a', nickname: '甲' },
          timestamp: harness.clock.now(),
          segments: [{ type: 'text', text: 'Mac，重启也没用' }],
          isSelf: false,
        },
      });
      await pumpUntil(
        harness.runtime,
        harness.clock,
        () =>
          harness.logs.some((line) => line.includes('[verbose][gate]')) &&
          harness.logs.some((line) => line.includes('[verbose][llm][gate:social_decision]')),
        'semantic and social decision logs',
      );
      const logsText = harness.logs.join('\n');
      expect(logsText).toContain('[verbose][llm][gate:semantic_judge]');
      expect(logsText).toContain('[verbose][llm][gate:social_decision]');
      expect(logsText).toContain('调用 gate-provider/gate-m (openai) -> 成功');
      const gateLine = harness.logs.find(
        (line) =>
          line.includes('[verbose][gate]') &&
          line.includes('语义=other_member/observe(weak)') &&
          line.includes('社交决策[others_talking]=silent'),
      );
      expect(gateLine).toBeDefined();
      expect(gateLine).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} \[verbose\]\[gate\]/);
      expect(logsText).not.toContain(API_KEY_CANARY);
      expect(logsText).not.toContain('sk-gate-secret-CANARY-789');
      expect(logsText).not.toContain('https://gate.invalid');

      // Unit-check cached/failure formatting variants.
      const cachedLine = formatVerboseSessionLog({
        timestamp: BASE_TIME,
        platform: 'sim',
        groupId: GROUP_ID,
        kind: 'gate_decision',
        state: 'idle',
        detail: 'cached',
        data: {
          action: 'skip',
          reason: 'social_silent',
          semanticTarget: 'unclear',
          semanticDecision: 'silent',
          semanticEvidenceStrength: 'strong',
          socialDecisionTrigger: 'ambiguous',
          socialDecisionAction: 'silent',
          socialDecisionCached: true,
        },
      });
      expect(cachedLine).toContain('语义=unclear/silent(strong)');
      expect(cachedLine).toContain('社交决策[ambiguous]=silent(缓存)');
      const degradedLine = formatVerboseSessionLog({
        timestamp: BASE_TIME,
        platform: 'sim',
        groupId: GROUP_ID,
        kind: 'gate_decision',
        state: 'idle',
        detail: 'degraded',
        data: {
          action: 'skip',
          reason: 'social_silent',
          socialDecisionTrigger: 'others_talking',
          socialDecisionFailureReason: 'timeout',
        },
      });
      expect(degradedLine).toContain('社交决策[others_talking]=降级(timeout)');
    } finally {
      await harness.close();
    }
  });

  it('logs LlmError failures without secrets and reflects hot-switched provider/model immediately', async () => {
    const failingClient = new ScriptedLlmClient('main', 'chat-m', () => {
      throw new LlmError({
        category: 'rate_limit',
        provider: 'main',
        statusCode: 429,
        message: `rate limited ${API_KEY_CANARY}`,
      });
    });
    const failingHarness = await createRuntimeForLogs({
      configOptions: { dataDir: createTempDir() },
      llmClient: failingClient,
    });
    try {
      await failingHarness.adapter.emitEvent({
        type: 'message.created',
        message: makeMention('你好', 'm-error-1'),
      });
      await pumpUntil(
        failingHarness.runtime,
        failingHarness.clock,
        () =>
          failingHarness.logs.some(
            (line) => line.includes('[verbose][llm][chat]') && line.includes('失败'),
          ),
        'error llm log',
      );
      const errorLine = failingHarness.logs.find(
        (line) => line.includes('[verbose][llm][chat]') && line.includes('失败'),
      );
      expect(errorLine).toMatch(
        /^\d{2}:\d{2}:\d{2}\.\d{3} \[verbose\]\[llm\]\[chat\] 调用 main\/chat-m \(openai\) -> 失败 \(类别=rate_limit, HTTP=429, \d+ms\)$/,
      );
      expect(errorLine).not.toContain('rate limited');
      expect(errorLine).not.toContain(API_KEY_CANARY);
      const allLogs = failingHarness.logs.join('\n');
      expect(allLogs).not.toContain(API_KEY_CANARY);
    } finally {
      await failingHarness.close();
    }

    const server = await createMockOpenAiServer();
    const switchHarness = await createRuntimeForLogs({
      configOptions: {
        dataDir: createTempDir(),
        baseUrl: server.baseUrl,
      },
      clockStartMs: BASE_TIME,
    });
    try {
      await switchHarness.adapter.emitEvent({
        type: 'message.created',
        message: makeMention('第一句', 'm-switch-1'),
      });
      await pumpUntil(
        switchHarness.runtime,
        switchHarness.clock,
        () =>
          server.requests.some((request) => request.model === 'chat-m') &&
          switchHarness.logs.some((line) => line.includes('[verbose][llm][chat]')),
        'initial chat log',
      );
      expect(switchHarness.logs.join('\n')).toContain('调用 main/chat-m (openai) -> 成功');

      await switchHarness.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'm-switch-admin',
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
          timestamp: switchHarness.clock.now(),
          segments: [{ type: 'text', text: '/model chat backup/switch-model' }],
          isSelf: false,
        },
      });
      await pumpUntil(
        switchHarness.runtime,
        switchHarness.clock,
        () => switchHarness.logs.some((line) => line.includes('模型配置已生效 (override_set)')),
        'hot switch log',
      );
      const updateLine = switchHarness.logs.find((line) =>
        line.includes('模型配置已生效 (override_set)'),
      );
      expect(updateLine).toContain('[runtime][llm] 模型配置已生效 (override_set):');
      expect(updateLine).toContain('chat=backup/switch-model(openai,tools)[覆盖]');

      await switchHarness.clock.advanceBy(2_000);
      await switchHarness.adapter.emitEvent({
        type: 'message.created',
        message: makeMention('第二句', 'm-switch-2'),
      });
      await pumpUntil(
        switchHarness.runtime,
        switchHarness.clock,
        () =>
          server.requests.some((request) => request.model === 'switch-model') &&
          switchHarness.logs.some(
            (line) => line.includes('[verbose][llm][chat]') && line.includes('backup/switch-model'),
          ),
        'switched chat log',
      );
      const switchedRequest = server.requests.find((request) => request.model === 'switch-model');
      expect(switchedRequest?.auth).toBe('Bearer sk-backup-secret-CANARY-456');
      expect(switchHarness.logs.join('\n')).toContain('调用 backup/switch-model (openai) -> 成功');
      expect(switchHarness.logs.join('\n')).not.toContain(API_KEY_CANARY);
      expect(switchHarness.logs.join('\n')).not.toContain('sk-backup-secret-CANARY-456');
      expect(switchHarness.logs.join('\n')).not.toContain(server.baseUrl);
    } finally {
      await switchHarness.close();
      await server.close();
    }
  });
});
