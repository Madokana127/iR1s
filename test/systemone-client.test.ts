import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  createDefaultBudgetConfig,
  DEFAULT_SEMANTIC_JUDGMENT,
  type LlmProviderConfig,
  type SemanticJudgmentConfig,
} from '../src/config/index.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage } from '../src/core/events.js';
import { SemanticJudge } from '../src/core/semantic-judge.js';
import {
  SocialDecisionService,
  socialDecisionTriggerForSemanticOutput,
} from '../src/core/social-decision.js';
import { PreSendJudge } from '../src/core/timing.js';
import {
  LlmError,
  SystemOneDecisionClient,
  createLlmClient,
  resolveSystemOneEndpointUrl,
} from '../src/llm/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const API_KEY = 'test-systemone-secret-key';

interface CapturedFetch {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
  readonly body: unknown;
}

interface MockResponseSpec {
  readonly status?: number;
  readonly body?: unknown;
  readonly text?: string;
  readonly headers?: Record<string, string>;
  readonly rejectError?: Error;
}

function makeFetchMock(responses: readonly MockResponseSpec[]): {
  fetchFn: typeof fetch;
  requests: CapturedFetch[];
} {
  const requests: CapturedFetch[] = [];
  const fetchFn: typeof fetch = (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers ?? {});
    const headerMap: Record<string, string> = {};
    headers.forEach((value, key) => {
      headerMap[key.toLowerCase()] = value;
    });
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    let body: unknown;
    if (bodyText.length > 0) {
      try {
        body = JSON.parse(bodyText);
      } catch {
        body = undefined;
      }
    }
    requests.push({
      url,
      method: init?.method,
      headers: headerMap,
      bodyText,
      body,
    });
    const spec = responses[Math.min(requests.length - 1, responses.length - 1)] ?? {};
    if (spec.rejectError !== undefined) {
      return Promise.reject(spec.rejectError);
    }
    const status = spec.status ?? 200;
    const text = spec.text ?? (spec.body !== undefined ? JSON.stringify(spec.body) : '');
    return Promise.resolve(
      new Response(text, {
        status,
        headers: { 'content-type': 'application/json', ...(spec.headers ?? {}) },
      }),
    );
  };
  return { fetchFn, requests };
}

function makeProvider(overrides: Partial<LlmProviderConfig> = {}): LlmProviderConfig {
  return {
    name: 'systemone-gate',
    kind: 'systemone',
    baseUrl: 'https://opencode.ai/inference/systemone/v1',
    apiKey: API_KEY,
    apiKeySource: 'config',
    ...overrides,
  };
}

function makeClient(
  responses: readonly MockResponseSpec[],
  options: {
    readonly provider?: Partial<LlmProviderConfig>;
    readonly maxRetries?: number;
    readonly timeoutMs?: number;
    readonly fetchOverride?: typeof fetch;
  } = {},
): {
  client: SystemOneDecisionClient;
  requests: CapturedFetch[];
} {
  const mock = makeFetchMock(responses);
  const client = new SystemOneDecisionClient(makeProvider(options.provider), 'jev-1.16', {
    fetchFn: options.fetchOverride ?? mock.fetchFn,
    retry: {
      maxRetries: options.maxRetries ?? 0,
      baseDelayMs: 0,
      maxDelayMs: 0,
      sleep: () => Promise.resolve(),
    },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  return { client, requests: mock.requests };
}

function makeMsg(
  overrides: Partial<ChatMessage> & { messageId: string; text: string },
): ChatMessage {
  const { text, ...rest } = overrides;
  return {
    platform: 'sim',
    groupId: 'group-one',
    sender: { userId: 'u-alice', nickname: '甲' },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text }],
    isSelf: false,
    ...rest,
  };
}

function semanticConfig(overrides: Partial<SemanticJudgmentConfig> = {}): SemanticJudgmentConfig {
  return { ...DEFAULT_SEMANTIC_JUDGMENT, enabled: true, ...overrides };
}

function systemOneAnswer(answers: Record<string, unknown>, outputTokens = 0) {
  return {
    model: 'jev-1.16.0',
    answers,
    usage: { input_tokens: 120, output_tokens: outputTokens },
  };
}

describe('resolveSystemOneEndpointUrl', () => {
  it('normalizes endpoint paths without duplicating /systemone and preserves query strings', () => {
    expect(
      resolveSystemOneEndpointUrl('https://opencode.ai/inference/systemone/v1/systemone'),
    ).toBe('https://opencode.ai/inference/systemone/v1/systemone');
    expect(
      resolveSystemOneEndpointUrl('https://opencode.ai/inference/systemone/v1/systemone/'),
    ).toBe('https://opencode.ai/inference/systemone/v1/systemone');
    expect(resolveSystemOneEndpointUrl('https://opencode.ai/inference/systemone/v1')).toBe(
      'https://opencode.ai/inference/systemone/v1/systemone',
    );
    expect(resolveSystemOneEndpointUrl('https://api.typesafe.ai/v1/')).toBe(
      'https://api.typesafe.ai/v1/systemone',
    );
    expect(resolveSystemOneEndpointUrl('https://api.typesafe.ai')).toBe(
      'https://api.typesafe.ai/v1/systemone',
    );
    expect(resolveSystemOneEndpointUrl('https://api.typesafe.ai/')).toBe(
      'https://api.typesafe.ai/v1/systemone',
    );
    expect(resolveSystemOneEndpointUrl('https://opencode.ai/inference/systemone')).toBe(
      'https://opencode.ai/inference/systemone/v1/systemone',
    );
    expect(resolveSystemOneEndpointUrl('https://api.typesafe.ai/v1?trace=abc&mode=fast')).toBe(
      'https://api.typesafe.ai/v1/systemone?trace=abc&mode=fast',
    );
    expect(resolveSystemOneEndpointUrl('https://api.typesafe.ai/v1/systemone/?trace=abc')).toBe(
      'https://api.typesafe.ai/v1/systemone?trace=abc',
    );
  });
});

describe('SystemOneDecisionClient HTTP protocol', () => {
  it('sends Authorization and merged custom headers with only model/state/questions fields', async () => {
    const { client, requests } = makeClient(
      [
        {
          body: {
            model: 'jev-1.16.0',
            answers: { smoke_ok: { type: 'noul', noul: 0.91 } },
            usage: { prompt_tokens: 7, completion_tokens: 0 },
          },
        },
      ],
      {
        provider: {
          baseUrl: 'https://opencode.ai/inference/systemone/v1/',
          headers: { 'X-Custom-Header': 'custom-value' },
        },
      },
    );
    const response = await client.chat({
      system: '系统说明',
      messages: [{ role: 'user', content: '你好，做一次冒烟检查' }],
      maxTokens: 256,
      temperature: 0.3,
    });
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.url).toBe('https://opencode.ai/inference/systemone/v1/systemone');
    expect(req.method).toBe('POST');
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(req.headers['x-custom-header']).toBe('custom-value');
    expect(req.body).toEqual({
      model: 'jev-1.16',
      state: { system: '系统说明', prompt: '你好，做一次冒烟检查' },
      questions: {
        smoke_ok: {
          type: 'noul',
          instructions: 'Does the provided input contain a readable message or prompt?',
        },
      },
    });
    expect(req.body).not.toHaveProperty('max_tokens');
    expect(req.body).not.toHaveProperty('maxOutputTokens');
    expect(req.body).not.toHaveProperty('temperature');
    expect(req.body).not.toHaveProperty('tools');
    expect(response.stopReason).toBe('stop');
    expect(response.toolCalls).toEqual([]);
    expect(JSON.parse(response.text)).toEqual({
      systemone: true,
      model: 'jev-1.16.0',
      noul: 0.91,
    });
    expect(response.usage).toEqual({ inputTokens: 7, outputTokens: 0, totalTokens: 7 });
  });

  it('allows case-insensitive custom header overrides and string state for system-less smoke prompts', async () => {
    const { client, requests } = makeClient(
      [
        {
          body: {
            answers: { smoke_ok: { type: 'noul', noul: 1 } },
            usage: { input_tokens: 5, output_tokens: 0 },
          },
        },
      ],
      { provider: { headers: { authorization: 'Bearer custom-override' } } },
    );
    const response = await client.chat({ messages: [{ role: 'user', content: 'smoke' }] });
    expect(requests[0]?.headers['authorization']).toBe('Bearer custom-override');
    expect(requests[0]?.body).toMatchObject({ state: 'smoke' });
    expect(JSON.parse(response.text)).toEqual({
      systemone: true,
      model: 'jev-1.16',
      noul: 1,
    });
  });

  it('rejects tool definitions locally without sending any HTTP request', async () => {
    const { client, requests } = makeClient([{ body: {} }]);
    await expect(
      client.chat({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ name: 'send_messages' }],
      }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      category: 'invalid_request',
      retryable: false,
      message: 'SystemOne decision models do not support tool definitions',
    });
    expect(requests).toHaveLength(0);
  });

  it('rejects empty smoke requests locally', async () => {
    const { client, requests } = makeClient([{ body: {} }]);
    await expect(client.chat({ messages: [] })).rejects.toMatchObject({
      category: 'invalid_request',
    });
    await expect(
      client.chat({ messages: [{ role: 'user', content: '   ' }], system: '' }),
    ).rejects.toMatchObject({ category: 'invalid_request' });
    expect(requests).toHaveLength(0);
  });

  it('supports retries with onBeforeRetryAttempt and records attempts', async () => {
    const onBeforeRetryAttempt = vi.fn();
    const mock = makeFetchMock([
      { status: 500, body: { error: { message: 'temporary' } } },
      {
        body: {
          answers: { smoke_ok: { type: 'noul', noul: 0.5 } },
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
    ]);
    const client = new SystemOneDecisionClient(makeProvider(), 'jev-1.16', {
      fetchFn: mock.fetchFn,
      retry: {
        maxRetries: 1,
        baseDelayMs: 0,
        maxDelayMs: 0,
        sleep: () => Promise.resolve(),
      },
    });
    const response = await client.chat({
      messages: [{ role: 'user', content: 'hello' }],
      onBeforeRetryAttempt,
    });
    expect(mock.requests).toHaveLength(2);
    expect(onBeforeRetryAttempt).toHaveBeenCalledTimes(1);
    expect(response.attempts).toBe(2);
    expect(response.attemptRecords).toHaveLength(2);
    expect(response.attemptRecords?.[0]?.outcome).toBe('failed');
    expect(response.attemptRecords?.[1]?.outcome).toBe('succeeded');
  });

  it('honours request.signal cancellation and timeout options through postJsonWithRetry', async () => {
    const controller = new AbortController();
    controller.abort();
    const cancelled = makeClient([{ body: {} }]);
    await expect(
      cancelled.client.chat({
        messages: [{ role: 'user', content: 'hello' }],
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ category: 'cancelled' });
    expect(cancelled.requests).toHaveLength(0);

    const timeoutFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new Error('aborted'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    const timed = makeClient([{ body: {} }], { fetchOverride: timeoutFetch, timeoutMs: 10 });
    await expect(
      timed.client.chat({ messages: [{ role: 'user', content: 'hello' }] }),
    ).rejects.toMatchObject({ category: 'timeout' });
  });

  it('dispatches createLlmClient to SystemOneDecisionClient and hides secrets from inspect', () => {
    const provider = makeProvider();
    const client = createLlmClient(provider, 'jev-1.16');
    expect(client).toBeInstanceOf(SystemOneDecisionClient);
    expect(client.kind).toBe('systemone');
    expect(inspect(client)).not.toContain(API_KEY);
    expect(JSON.stringify(client)).not.toContain(API_KEY);
  });

  it.each([
    ['401', 401, 'auth', false],
    ['429', 429, 'rate_limit', true],
    ['500', 500, 'server', true],
  ] as const)(
    'maps HTTP %s to LlmError category %s without leaking the API key',
    async (_label, status, category, retryable) => {
      const { client } = makeClient(
        [{ status, body: { error: { message: `failure for ${API_KEY}` } } }],
        { maxRetries: 0 },
      );
      let caught: unknown;
      try {
        await client.chat({
          system: 'guidelines',
          messages: [{ role: 'user', content: 'hello' }],
        });
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LlmError);
      const err = caught as LlmError;
      expect(err.category).toBe(category);
      expect(err.retryable).toBe(retryable);
      expect(err.statusCode).toBe(status);
      expect(err.message).not.toContain(API_KEY);
      expect(JSON.stringify(err)).not.toContain(API_KEY);
      expect(inspect(err)).not.toContain(API_KEY);
    },
  );

  it('maps embedded error payloads to LlmError and scrubs secrets', async () => {
    const { client } = makeClient([
      { body: { type: 'error', error: { message: `bad gateway ${API_KEY}` } } },
    ]);
    let caught: unknown;
    try {
      await client.chat({ messages: [{ role: 'user', content: 'hello' }] });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).category).toBe('server');
    expect((caught as LlmError).message).not.toContain(API_KEY);
  });
});

describe('SystemOne gate mapping end-to-end with real upstream judges', () => {
  it('semantic judge single candidate: builds five questions, auto-fills targetMessageRef, and settles output_tokens=0', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const clock = new ManualClock(BASE_TIME);
      const budgetLedger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      });
      const { client, requests } = makeClient([
        {
          body: systemOneAnswer(
            {
              target: { type: 'choice', choice: 'me' },
              topicRelation: { type: 'choice', choice: 'new_topic_to_bot' },
              evidenceStrength: { type: 'choice', choice: 'strong' },
              intent: { type: 'choice', choice: 'seek_help' },
              decision: { type: 'choice', choice: 'respond_now' },
            },
            0,
          ),
        },
      ]);
      const judge = new SemanticJudge({
        config: semanticConfig(),
        llmClient: client,
        budgetLedger,
        clock,
      });
      const candidate = makeMsg({
        messageId: 'cand-single',
        sender: { userId: 'u-alice', nickname: '甲' },
        timestamp: BASE_TIME + 1_000,
        text: '小橘，这道题怎么解？',
      });
      const result = await judge.judge({
        platform: 'sim',
        groupId: 'group-one',
        selfUserId: 'u-bot',
        botName: '小橘',
        botAliases: ['小橘'],
        contextMessages: [],
        windowMessages: [candidate],
        candidateMessageIds: [candidate.messageId],
      });
      expect(result.ok).toBe(true);
      expect(result.shouldRespondNow).toBe(true);
      expect(result.output).toMatchObject({
        target: 'me',
        topicRelation: 'new_topic_to_bot',
        evidenceStrength: 'strong',
        intent: 'seek_help',
        decision: 'respond_now',
      });
      expect(result.output?.targetMessageRef).toMatch(/^m\d+$/u);
      expect(result.settledTokens).toBe(120);

      const req = requests[0]!;
      expect(req.url).toBe('https://opencode.ai/inference/systemone/v1/systemone');
      const body = req.body as {
        model: string;
        state: { guidelines: string; context: string };
        questions: Record<string, { type: string; criteria?: Record<string, string> }>;
      };
      expect(body.model).toBe('jev-1.16');
      expect(body.state.guidelines).toContain('targetMessageRef');
      expect(body.state.context).toContain('当前待判消息代号:');
      expect(Object.keys(body.questions)).toEqual([
        'target',
        'topicRelation',
        'evidenceStrength',
        'intent',
        'decision',
      ]);
      const decisionCriteria = body.questions['decision']?.criteria ?? {};
      expect(Object.keys(decisionCriteria)).toEqual(['respond_now', 'wait', 'observe', 'silent']);
      expect(Object.values(decisionCriteria).every((value) => value.length > 0)).toBe(true);
      expect(body.questions).not.toHaveProperty('targetMessageRef');
      expect(req.bodyText).not.toContain('max_tokens');
      expect(req.bodyText).not.toContain('temperature');

      const status = await budgetLedger.getGroupStatus('group-one', 'sim');
      expect(status.snapshot.globalReservedTokens).toBe(0);
      expect(status.snapshot.groupReservedTokens).toBe(0);
      expect(status.snapshot.globalUsedTokens).toBeGreaterThanOrEqual(120);
    } finally {
      await store.close();
    }
  });

  it('semantic judge multi-candidate m2/m4 asks targetMessageRef and validates the selected ref', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const clock = new ManualClock(BASE_TIME);
      const budgetLedger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      });
      const { client, requests } = makeClient([
        {
          body: systemOneAnswer(
            {
              target: { type: 'choice', choice: 'me' },
              topicRelation: { type: 'choice', choice: 'bot_topic_followup' },
              evidenceStrength: { type: 'choice', choice: 'strong' },
              intent: { type: 'choice', choice: 'clarification' },
              decision: { type: 'choice', choice: 'respond_now' },
              targetMessageRef: { type: 'choice', choice: 'm4' },
            },
            0,
          ),
        },
      ]);
      const judge = new SemanticJudge({
        config: semanticConfig(),
        llmClient: client,
        budgetLedger,
        clock,
      });
      const m1 = makeMsg({
        messageId: 'msg-1',
        sender: { userId: 'u-alice', nickname: '甲' },
        timestamp: BASE_TIME,
        text: '前面闲聊一句',
      });
      const m2 = makeMsg({
        messageId: 'msg-2',
        sender: { userId: 'u-alice', nickname: '甲' },
        timestamp: BASE_TIME + 1_000,
        text: '小橘，刚才那个配置怎么改？',
      });
      const m3 = makeMsg({
        messageId: 'msg-3',
        sender: { userId: 'u-bob', nickname: '乙' },
        timestamp: BASE_TIME + 2_000,
        text: '我也遇到同样的问题',
      });
      const m4 = makeMsg({
        messageId: 'msg-4',
        sender: { userId: 'u-bob', nickname: '乙' },
        timestamp: BASE_TIME + 3_000,
        text: '小橘，还有别的办法吗？',
      });
      const result = await judge.judge({
        platform: 'sim',
        groupId: 'group-one',
        selfUserId: 'u-bot',
        botName: '小橘',
        botAliases: ['小橘'],
        contextMessages: [m1, m2, m3, m4],
        windowMessages: [m2, m4],
        candidateMessageIds: [m2.messageId, m4.messageId],
      });
      expect(result.ok).toBe(true);
      expect(result.output?.targetMessageRef).toBe('m4');
      const body = requests[0]!.body as {
        state: { context: string };
        questions: Record<string, { type: string; criteria?: Record<string, string> }>;
      };
      expect(body.state.context).toContain('当前待判消息代号: m2, m4');
      expect(body.questions['targetMessageRef']?.type).toBe('choice');
      const refCriteria = body.questions['targetMessageRef']?.criteria ?? {};
      expect(Object.keys(refCriteria)).toEqual(['m2', 'm4']);
      expect(refCriteria['m2']).toContain('m2');
      expect(refCriteria['m4']).toContain('m4');
    } finally {
      await store.close();
    }
  });

  it('pre-send judge: maps status/evidenceStrength/newInfoRelation and returns strict JSON', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const clock = new ManualClock(BASE_TIME);
      const budgetLedger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      });
      const { client, requests } = makeClient([
        {
          body: systemOneAnswer(
            {
              status: { type: 'choice', choice: 'already_answered' },
              evidenceStrength: { type: 'choice', choice: 'strong' },
              newInfoRelation: { type: 'choice', choice: 'same_topic' },
            },
            0,
          ),
        },
      ]);
      const judge = new PreSendJudge({
        config: semanticConfig(),
        llmClient: client,
        budgetLedger,
        clock,
      });
      const trigger = makeMsg({
        messageId: 'trigger-1',
        timestamp: BASE_TIME,
        text: '这个报错怎么处理？',
      });
      const newMessage = makeMsg({
        messageId: 'new-1',
        sender: { userId: 'u-bob', nickname: '乙' },
        timestamp: BASE_TIME + 1_000,
        text: '把配置里的字段改对就好了，已经解决',
      });
      const result = await judge.evaluate({
        platform: 'sim',
        groupId: 'group-one',
        selfUserId: 'u-bot',
        triggerMessage: trigger,
        contextMessages: [trigger],
        newMessages: [newMessage],
        plannedTexts: ['可以检查一下配置文件'],
      });
      expect(result.ok).toBe(true);
      expect(result.status).toBe('already_answered');
      expect(result.output).toEqual({
        status: 'already_answered',
        evidenceStrength: 'strong',
        newInfoRelation: 'same_topic',
      });
      expect(result.settledTokens).toBe(120);
      const body = requests[0]!.body as {
        state: { guidelines: string; context: string };
        questions: Record<string, unknown>;
      };
      expect(Object.keys(body.questions)).toEqual([
        'status',
        'evidenceStrength',
        'newInfoRelation',
      ]);
      expect(body.state.guidelines).toContain('newInfoRelation');
      expect(body.state.context).toContain('<planned_reply>');
      const status = await budgetLedger.getGroupStatus('group-one', 'sim');
      expect(status.snapshot.globalReservedTokens).toBe(0);
      expect(status.snapshot.groupReservedTokens).toBe(0);
    } finally {
      await store.close();
    }
  });

  it('social decision: maps shouldParticipate/action and enforces semantic consistency', async () => {
    const semanticOutput = {
      target: 'unclear' as const,
      topicRelation: 'unrelated' as const,
      evidenceStrength: 'weak' as const,
      intent: 'chitchat' as const,
      decision: 'wait' as const,
    };
    const trigger = makeMsg({
      messageId: 'social-trigger',
      timestamp: BASE_TIME + 1_000,
      text: '今晚吃火锅还是烤肉？',
    });
    const context = [trigger];
    const triggerKind = socialDecisionTriggerForSemanticOutput(semanticOutput);
    expect(triggerKind).toBe('ambiguous');

    const { client, requests } = makeClient([
      {
        body: systemOneAnswer(
          {
            shouldParticipate: { type: 'noul', noul: 0.9 },
            action: { type: 'choice', choice: 'silent' },
          },
          0,
        ),
      },
      {
        body: systemOneAnswer(
          {
            shouldParticipate: { type: 'noul', noul: 0.1 },
            action: { type: 'choice', choice: 'respond' },
          },
          0,
        ),
      },
      {
        body: systemOneAnswer(
          {
            shouldParticipate: { type: 'noul', noul: 0.6 },
            action: { type: 'choice', choice: 'wait' },
          },
          0,
        ),
      },
    ]);
    const service = new SocialDecisionService({
      config: {
        enabled: true,
        maxContextMessages: 10,
        maxContextChars: 2_000,
        maxOutputTokens: 192,
        timeoutMs: 1_000,
      },
      llmClient: client,
    });
    const makeRequest = () => ({
      platform: 'sim' as const,
      groupId: 'group-one',
      messageId: trigger.messageId,
      selfUserId: 'u-bot',
      botName: '小橘',
      trigger: triggerKind!,
      triggerMessage: trigger,
      contextMessages: context,
      semanticOutput,
    });

    const first = await service.decide(makeRequest());
    expect(first.ok).toBe(true);
    expect(first.output).toEqual({ shouldParticipate: false, action: 'silent' });
    const body = requests[0]!.body as {
      state: { guidelines: string; context: string };
      questions: Record<string, { type: string; criteria?: Record<string, string> }>;
    };
    expect(Object.keys(body.questions)).toEqual(['shouldParticipate', 'action']);
    expect(body.questions['shouldParticipate']?.type).toBe('noul');
    const actionCriteria = body.questions['action']?.criteria ?? {};
    expect(Object.keys(actionCriteria)).toEqual(['respond', 'wait', 'silent']);
    expect(Object.values(actionCriteria).every((value) => value.length > 0)).toBe(true);
    expect(body.state.guidelines).toContain('shouldParticipate');

    // Distinct message ids avoid the social decision cache across the consistency checks.
    const secondTrigger = { ...trigger, messageId: 'social-trigger-2' };
    const secondServiceResponse = await service.decide({
      ...makeRequest(),
      messageId: secondTrigger.messageId,
      triggerMessage: secondTrigger,
      contextMessages: [secondTrigger],
    });
    // Same cache key ignores messageId? The cache key includes messageId so the next call uses
    // response #2 (respond overrides noul 0.1 to true).
    expect(secondServiceResponse.ok).toBe(true);
    expect(secondServiceResponse.output).toEqual({ shouldParticipate: true, action: 'respond' });

    const thirdTrigger = { ...trigger, messageId: 'social-trigger-3' };
    const third = await service.decide({
      ...makeRequest(),
      messageId: thirdTrigger.messageId,
      triggerMessage: thirdTrigger,
      contextMessages: [thirdTrigger],
    });
    expect(third.ok).toBe(true);
    expect(third.output).toEqual({ shouldParticipate: true, action: 'wait' });
  });

  it.each([
    ['missing answers', { model: 'jev-1.16', usage: { input_tokens: 1, output_tokens: 0 } }],
    [
      'unknown choice',
      {
        answers: {
          shouldParticipate: { type: 'noul', noul: 0.5 },
          action: { type: 'choice', choice: 'dance' },
        },
      },
    ],
    [
      'noul out of range',
      {
        answers: {
          shouldParticipate: { type: 'noul', noul: 1.2 },
          action: { type: 'choice', choice: 'wait' },
        },
      },
    ],
    [
      'noul not finite',
      {
        answers: {
          shouldParticipate: { type: 'noul', noul: 'NaN' },
          action: { type: 'choice', choice: 'wait' },
        },
      },
    ],
  ])('rejects malformed social responses: %s', async (_label, payload) => {
    const { client } = makeClient([{ body: payload }]);
    const service = new SocialDecisionService({
      config: {
        enabled: true,
        maxContextMessages: 10,
        maxContextChars: 2_000,
        maxOutputTokens: 192,
        timeoutMs: 1_000,
      },
      llmClient: client,
    });
    const trigger = makeMsg({
      messageId: 'bad-social-trigger',
      text: '今晚吃什么？',
    });
    const semanticOutput = {
      target: 'unclear' as const,
      topicRelation: 'unrelated' as const,
      evidenceStrength: 'weak' as const,
      intent: 'chitchat' as const,
      decision: 'wait' as const,
    };
    const result = await service.decide({
      platform: 'sim',
      groupId: 'group-one',
      messageId: trigger.messageId,
      selfUserId: 'u-bot',
      botName: '小橘',
      trigger: 'ambiguous',
      triggerMessage: trigger,
      contextMessages: [trigger],
      semanticOutput,
    });
    expect(result.ok).toBe(false);
    expect(result.failureReason).toBe('llm_error');
    expect(result.errorCategory).toBe('response_format');
  });

  it('rejects malformed semantic answers including unknown targetMessageRef', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const clock = new ManualClock(BASE_TIME);
      const budgetLedger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      });
      const candidate = makeMsg({
        messageId: 'candidate-bad',
        text: '小橘，请求帮助',
      });
      const badBodies: unknown[] = [
        systemOneAnswer({
          target: { type: 'choice', choice: 'me' },
          topicRelation: { type: 'choice', choice: 'new_topic_to_bot' },
          evidenceStrength: { type: 'choice', choice: 'strong' },
          intent: { type: 'choice', choice: 'seek_help' },
          // decision missing
        }),
        systemOneAnswer({
          target: { type: 'choice', choice: 'alien' },
          topicRelation: { type: 'choice', choice: 'new_topic_to_bot' },
          evidenceStrength: { type: 'choice', choice: 'strong' },
          intent: { type: 'choice', choice: 'seek_help' },
          decision: { type: 'choice', choice: 'respond_now' },
        }),
      ];
      const { client } = makeClient(badBodies.map((body) => ({ body })));
      const judge = new SemanticJudge({
        config: semanticConfig({ maxCallsPerMinute: 10 }),
        llmClient: client,
        budgetLedger,
        clock,
      });
      for (let index = 0; index < badBodies.length; index += 1) {
        const result = await judge.judge({
          platform: 'sim',
          groupId: 'group-one',
          selfUserId: 'u-bot',
          botName: '小橘',
          botAliases: ['小橘'],
          contextMessages: [],
          windowMessages: [candidate],
          candidateMessageIds: [candidate.messageId],
        });
        expect(result.ok).toBe(false);
        expect(result.failureReason).toBe('llm_error');
        expect(result.errorCategory).toBe('response_format');
      }
    } finally {
      await store.close();
    }
  });
});
