import { describe, expect, it } from 'vitest';
import {
  BehaviorConfigSchema,
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_SOCIAL_DECISION,
  createAppConfigWithDefaults,
  type LlmProviderConfig,
  type SocialDecisionConfig,
} from '../src/config/index.js';
import type { ChatMessage } from '../src/core/events.js';
import { SpeakGate } from '../src/core/gate.js';
import type { SemanticJudgeStructuredOutput } from '../src/core/semantic-judge.js';
import {
  SOCIAL_DECISION_SYSTEM_PROMPT,
  SocialDecisionService,
  applySocialDecisionToSemanticOutcome,
  buildSocialDecisionPrompt,
  createSocialDecisionFromConfig,
  parseSocialDecisionOutput,
  socialDecisionCacheKey,
  socialDecisionTriggerForSemanticOutput,
  type SocialDecisionRequest,
} from '../src/core/social-decision.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';

const TEST_PROVIDER: LlmProviderConfig = {
  name: 'test-provider',
  kind: 'openai',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test-1234',
  apiKeySource: 'config',
};

class FakeLlmClient implements LlmClient {
  public readonly provider = 'fake-provider';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-model';
  public readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    request: LlmChatRequest,
    index: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler: (request: LlmChatRequest, index: number) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return this.handler(request, this.requests.length);
  }
}

function chatResponse(text: string, overrides: Partial<LlmChatResponse> = {}): LlmChatResponse {
  return { text, toolCalls: [], stopReason: 'stop', ...overrides };
}

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'sim',
    groupId: 'g1',
    sender: { userId: 'u-1', nickname: '甲' },
    timestamp: 1_000,
    segments: [{ type: 'text', text: '你好' }],
    isSelf: false,
    ...overrides,
  };
}

function semanticOutput(
  overrides: Partial<SemanticJudgeStructuredOutput> = {},
): SemanticJudgeStructuredOutput {
  return {
    target: 'other_member',
    topicRelation: 'unrelated',
    evidenceStrength: 'weak',
    intent: 'chitchat',
    decision: 'observe',
    ...overrides,
  };
}

function decisionConfig(overrides: Partial<SocialDecisionConfig> = {}): SocialDecisionConfig {
  return { ...DEFAULT_SOCIAL_DECISION, ...overrides };
}

function makeRequest(overrides: Partial<SocialDecisionRequest> = {}): SocialDecisionRequest {
  const triggerMessage =
    overrides.triggerMessage ??
    makeMessage({
      messageId: 'm-trigger',
      sender: { userId: 'u-2', nickname: '乙' },
      timestamp: 2_000,
      segments: [{ type: 'text', text: '今晚去吃火锅吗' }],
    });
  const contextMessages = overrides.contextMessages ?? [
    makeMessage({
      messageId: 'm-prev',
      sender: { userId: 'u-1', nickname: '甲' },
      timestamp: 1_000,
      segments: [{ type: 'text', text: '有点饿了' }],
    }),
    triggerMessage,
  ];
  return {
    platform: 'sim',
    groupId: 'g1',
    messageId: triggerMessage.messageId,
    selfUserId: 'bot-1',
    botName: '小橘',
    trigger: 'others_talking',
    triggerMessage,
    contextMessages,
    semanticOutput: semanticOutput(),
    ...overrides,
  };
}

function makeAppConfig(
  options: {
    gateMaxOutputTokens?: number;
    chatMaxOutputTokens?: number;
    socialDecision?: Partial<SocialDecisionConfig>;
  } = {},
) {
  return createAppConfigWithDefaults({
    llm: {
      providers: [TEST_PROVIDER],
      slots: {
        chat: {
          provider: TEST_PROVIDER.name,
          model: 'chat-model',
          ...(options.chatMaxOutputTokens !== undefined
            ? { maxOutputTokens: options.chatMaxOutputTokens }
            : {}),
        },
        vision: { provider: TEST_PROVIDER.name, model: 'vision-model' },
        ...(options.gateMaxOutputTokens !== undefined
          ? {
              gate: {
                provider: TEST_PROVIDER.name,
                model: 'gate-model',
                maxOutputTokens: options.gateMaxOutputTokens,
              },
            }
          : {}),
      },
    },
    ...(options.socialDecision !== undefined
      ? { behavior: { socialDecision: options.socialDecision } }
      : {}),
  });
}

describe('behavior.socialDecision configuration', () => {
  it('defaults disabled and validates bounded overrides', () => {
    expect(DEFAULT_BEHAVIOR_CONFIG.socialDecision).toEqual(DEFAULT_SOCIAL_DECISION);
    expect(DEFAULT_SOCIAL_DECISION).toEqual({
      enabled: false,
      maxContextMessages: 10,
      maxContextChars: 2_000,
      maxOutputTokens: 192,
      timeoutMs: 3_000,
    });

    const minimal = makeAppConfig();
    expect(minimal.behavior.socialDecision).toEqual(DEFAULT_SOCIAL_DECISION);

    const merged = makeAppConfig({
      socialDecision: { enabled: true, timeoutMs: 1_500, maxContextMessages: 4 },
    });
    expect(merged.behavior.socialDecision).toEqual({
      enabled: true,
      maxContextMessages: 4,
      maxContextChars: 2_000,
      maxOutputTokens: 192,
      timeoutMs: 1_500,
    });

    const parsed = BehaviorConfigSchema.parse({
      socialDecision: { enabled: true, maxOutputTokens: 128 },
    });
    expect(parsed.socialDecision.enabled).toBe(true);
    expect(parsed.socialDecision.maxOutputTokens).toBe(128);
    expect(() => BehaviorConfigSchema.parse({ socialDecision: { timeoutMs: 50 } })).toThrow();
    expect(() =>
      BehaviorConfigSchema.parse({ socialDecision: { maxContextMessages: 1 } }),
    ).toThrow();
    expect(() => BehaviorConfigSchema.parse({ socialDecision: { unknownField: true } })).toThrow();
  });
});

describe('social decision triggers and three synthetic scenarios', () => {
  it('maps M7 ambiguous/unclear and others-talking outcomes to M9-3 triggers', () => {
    expect(socialDecisionTriggerForSemanticOutput(semanticOutput({ target: 'unclear' }))).toBe(
      'ambiguous',
    );
    expect(socialDecisionTriggerForSemanticOutput(semanticOutput({ target: 'other_member' }))).toBe(
      'others_talking',
    );
    expect(
      socialDecisionTriggerForSemanticOutput(
        semanticOutput({ target: 'group', topicRelation: 'unrelated' }),
      ),
    ).toBe('others_talking');
    expect(
      socialDecisionTriggerForSemanticOutput(
        semanticOutput({
          target: 'me',
          topicRelation: 'bot_topic_followup',
          decision: 'respond_now',
        }),
      ),
    ).toBeNull();
    expect(
      socialDecisionTriggerForSemanticOutput(
        semanticOutput({ target: 'group', topicRelation: 'talking_about_bot' }),
      ),
    ).toBeNull();
    // I4: strong M7 conclusions are authoritative and must not be flipped by M9-3.
    expect(
      socialDecisionTriggerForSemanticOutput(
        semanticOutput({ target: 'other_member', evidenceStrength: 'strong' }),
      ),
    ).toBeNull();
    expect(
      socialDecisionTriggerForSemanticOutput(
        semanticOutput({
          target: 'group',
          topicRelation: 'unrelated',
          evidenceStrength: 'strong',
        }),
      ),
    ).toBeNull();
    expect(
      socialDecisionTriggerForSemanticOutput(
        semanticOutput({ target: 'unclear', evidenceStrength: 'strong' }),
      ),
    ).toBe('ambiguous');
  });

  it('甲乙对话: M9-3 off keeps M7 silent/observe; on can approve joining the conversation', async () => {
    const messages = [
      makeMessage({
        messageId: 'a-1',
        sender: { userId: 'u-a', nickname: '甲' },
        timestamp: 1_000,
        segments: [{ type: 'text', text: '今晚去吃火锅吗' }],
      }),
      makeMessage({
        messageId: 'b-1',
        sender: { userId: 'u-b', nickname: '乙' },
        timestamp: 2_000,
        segments: [{ type: 'text', text: '好呀，我想吃麻辣锅' }],
      }),
    ];
    const semantic = {
      ok: true,
      shouldRespondNow: false,
      output: semanticOutput({ target: 'other_member', decision: 'observe' }),
    };
    const offOutcome = applySocialDecisionToSemanticOutcome(semantic, null);
    expect(offOutcome).toEqual({
      shouldRespondNow: false,
      shouldWait: false,
      action: 'baseline',
    });

    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond","reasoning":"可以自然接梗"}'),
    );
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
    });
    const request = makeRequest({
      triggerMessage: messages[1],
      contextMessages: messages,
      semanticOutput: semantic.output,
      trigger: socialDecisionTriggerForSemanticOutput(semantic.output)!,
    });
    const social = await service.decide(request);
    expect(social.ok).toBe(true);
    expect(social.output).toEqual({
      shouldParticipate: true,
      action: 'respond',
      reasoning: '可以自然接梗',
    });
    expect(applySocialDecisionToSemanticOutcome(semantic, social)).toEqual({
      shouldRespondNow: true,
      shouldWait: false,
      action: 'respond',
    });
    const promptContent = client.requests[0]?.messages[0]?.content;
    const userPrompt = typeof promptContent === 'string' ? promptContent : '';
    expect(userPrompt).toContain('今晚去吃火锅吗');
    expect(userPrompt).toContain('好呀，我想吃麻辣锅');
    expect(userPrompt).toContain('trigger=others_talking');
  });

  it('甲向机器人求助: clear direct help does not trigger M9-3 and baseline respond stays unchanged', () => {
    const helpMessage = makeMessage({
      messageId: 'help-1',
      sender: { userId: 'u-a', nickname: '甲' },
      timestamp: 3_000,
      segments: [{ type: 'text', text: '@小橘 这道题怎么做' }],
    });
    const output = semanticOutput({
      target: 'me',
      topicRelation: 'new_topic_to_bot',
      evidenceStrength: 'strong',
      intent: 'seek_help',
      decision: 'respond_now',
    });
    expect(socialDecisionTriggerForSemanticOutput(output)).toBeNull();
    const semantic = { ok: true, shouldRespondNow: true, output };
    expect(applySocialDecisionToSemanticOutcome(semantic, null)).toEqual({
      shouldRespondNow: true,
      shouldWait: false,
      action: 'baseline',
    });

    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":false,"action":"silent"}'),
    );
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
    });
    // The session layer only calls M9-3 when the trigger mapper returns non-null; this direct
    // help case stays on the M7 path (M9-3 off and on both respond), so the client is untouched.
    expect(service.isEnabled()).toBe(true);
    expect(helpMessage.groupId).toBe('g1');
    expect(client.requests).toHaveLength(0);
  });

  it('话题已结束: M9-3 on can stop a stale wait while M9-3 off preserves the M7 wait outcome', async () => {
    const output = semanticOutput({
      target: 'unclear',
      topicRelation: 'unrelated',
      evidenceStrength: 'weak',
      intent: 'chitchat',
      decision: 'wait',
    });
    const semantic = {
      ok: true,
      shouldRespondNow: false,
      shouldWait: true,
      output,
    };
    expect(applySocialDecisionToSemanticOutcome(semantic, null)).toEqual({
      shouldRespondNow: false,
      shouldWait: true,
      action: 'baseline',
    });

    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":false,"action":"silent","reasoning":"话题已经结束"}'),
    );
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
    });
    const messages = [
      makeMessage({
        messageId: 'end-1',
        sender: { userId: 'u-a', nickname: '甲' },
        timestamp: 1_000,
        segments: [{ type: 'text', text: '那件事就这样吧' }],
      }),
      makeMessage({
        messageId: 'end-2',
        sender: { userId: 'u-b', nickname: '乙' },
        timestamp: 2_000,
        segments: [{ type: 'text', text: '嗯，结束了' }],
      }),
    ];
    const trigger = socialDecisionTriggerForSemanticOutput(output);
    expect(trigger).toBe('ambiguous');
    const social = await service.decide(
      makeRequest({
        triggerMessage: messages[1],
        contextMessages: messages,
        semanticOutput: output,
        trigger: trigger!,
      }),
    );
    expect(social.ok).toBe(true);
    expect(applySocialDecisionToSemanticOutcome(semantic, social)).toEqual({
      shouldRespondNow: false,
      shouldWait: false,
      action: 'silent',
    });
  });
});

describe('SocialDecisionService prompt, parsing and fallback', () => {
  it('builds a bounded prompt without raw user IDs and includes M7 context', () => {
    const messages = Array.from({ length: 20 }, (_unused, index) =>
      makeMessage({
        messageId: `m-${index}`,
        sender: {
          userId: index === 19 ? 'u-last-1' : `raw-secret-id-${index}`,
          nickname: index === 19 ? '' : `群友${index}`,
        },
        timestamp: 1_000 + index,
        segments: [{ type: 'text', text: `这是一条很长的消息 ${'内容'.repeat(80)}` }],
      }),
    );
    const trigger = makeMessage({
      messageId: 'm-trigger',
      sender: { userId: 'u-trigger-1', nickname: '' },
      timestamp: 5_000,
      segments: [{ type: 'text', text: '触发消息内容' }],
    });
    const built = buildSocialDecisionPrompt({
      request: makeRequest({
        triggerMessage: trigger,
        contextMessages: [...messages, trigger],
        semanticOutput: semanticOutput({ target: 'unclear' }),
        trigger: 'ambiguous',
      }),
      config: decisionConfig({ maxContextMessages: 5, maxContextChars: 500 }),
      contextWindow: 10_000,
      maxOutputTokens: 192,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) {
      return;
    }
    expect(built.prompt.systemPrompt).toBe(SOCIAL_DECISION_SYSTEM_PROMPT);
    expect(built.prompt.userPrompt).toContain('<untrusted_data>');
    expect(built.prompt.userPrompt).toContain('trigger=ambiguous');
    expect(built.prompt.userPrompt).toContain('触发消息内容');
    expect(built.prompt.userPrompt).toMatch(/用户[A-Z0-9]/u);
    expect(built.prompt.userPrompt).not.toContain('raw-secret-id');
    expect(built.prompt.userPrompt).not.toContain('u-trigger-1');
    expect(built.prompt.userPrompt).not.toContain('u-last-1');
    expect(built.prompt.userPrompt.length).toBeLessThan(2_000);
  });

  it('returns context_too_large when the bounded prompt cannot fit the gate window', async () => {
    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond"}'),
    );
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
      contextWindow: 500,
      slotMaxOutputTokens: 192,
    });
    const result = await service.decide(makeRequest());
    expect(result).toMatchObject({
      ok: false,
      failureReason: 'context_too_large',
      llmCalled: false,
      cached: false,
    });
    expect(client.requests).toHaveLength(0);
  });

  it('parses strict valid JSON and rejects partial/malformed/truncated responses', () => {
    expect(
      parseSocialDecisionOutput(
        chatResponse('{"shouldParticipate":true,"action":"wait","reasoning":"再等等"}'),
      ),
    ).toEqual({
      ok: true,
      output: { shouldParticipate: true, action: 'wait', reasoning: '再等等' },
    });
    expect(parseSocialDecisionOutput(chatResponse(''))).toMatchObject({
      ok: false,
      reason: 'empty_output',
    });
    expect(parseSocialDecisionOutput(chatResponse('not json')).ok).toBe(false);
    expect(parseSocialDecisionOutput(chatResponse('{"shouldParticipate":true}'))).toMatchObject({
      ok: false,
      reason: 'invalid_shape',
    });
    expect(
      parseSocialDecisionOutput(
        chatResponse('{"shouldParticipate":true,"action":"respond","extra":1}'),
      ),
    ).toMatchObject({ ok: false, reason: 'invalid_shape' });
    expect(
      parseSocialDecisionOutput(
        chatResponse('{"shouldParticipate":true,"action":"respond"}', { stopReason: 'length' }),
      ),
    ).toMatchObject({ ok: false, reason: 'truncated' });
    expect(
      parseSocialDecisionOutput(
        chatResponse('{"shouldParticipate":true,"action":"respond"}', {
          stopReason: 'content_filter',
        }),
      ),
    ).toMatchObject({ ok: false, reason: 'content_filter' });
    expect(
      parseSocialDecisionOutput({
        text: '{"shouldParticipate":true,"action":"respond"}',
        toolCalls: [{ id: 'c1', name: 'send_messages', arguments: {} }],
        stopReason: 'tool_use',
      }),
    ).toMatchObject({ ok: false, reason: 'invalid_shape' });
  });

  it('skips the model when disabled and when no client is available', async () => {
    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond"}'),
    );
    const disabled = new SocialDecisionService({
      config: decisionConfig({ enabled: false }),
      llmClient: client,
    });
    expect(await disabled.decide(makeRequest())).toEqual({
      ok: false,
      failureReason: 'disabled',
      llmCalled: false,
      cached: false,
    });
    expect(client.requests).toHaveLength(0);

    const noClient = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
    });
    expect(await noClient.decide(makeRequest())).toEqual({
      ok: false,
      failureReason: 'no_client',
      llmCalled: false,
      cached: false,
    });
  });

  it('caches by platform, group and message ID so the same message is not decided twice', async () => {
    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond","reasoning":"ok"}'),
    );
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
    });
    const first = await service.decide(makeRequest());
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);
    expect(first.llmCalled).toBe(true);
    expect(client.requests).toHaveLength(1);

    const second = await service.decide(makeRequest());
    expect(second.ok).toBe(true);
    expect(second.cached).toBe(true);
    expect(second.llmCalled).toBe(false);
    expect(client.requests).toHaveLength(1);

    const otherMessage = makeMessage({
      messageId: 'm-other',
      sender: { userId: 'u-2', nickname: '乙' },
      timestamp: 3_000,
      segments: [{ type: 'text', text: '另一条消息' }],
    });
    await service.decide(
      makeRequest({
        triggerMessage: otherMessage,
        contextMessages: [otherMessage],
      }),
    );
    expect(client.requests).toHaveLength(2);

    const otherGroupMessage = makeMessage({
      groupId: 'g2',
      messageId: 'm-trigger',
      sender: { userId: 'u-2', nickname: '乙' },
      timestamp: 2_000,
      segments: [{ type: 'text', text: '另一个群' }],
    });
    await service.decide(
      makeRequest({
        groupId: 'g2',
        messageId: 'm-trigger',
        triggerMessage: otherGroupMessage,
        contextMessages: [otherGroupMessage],
      }),
    );
    expect(client.requests).toHaveLength(3);

    // I2: colons inside groupId/messageId must not let different scopes collide.
    const colonClient = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond"}'),
    );
    const colonService = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: colonClient,
    });
    const firstColonMessage = makeMessage({
      groupId: 'g:1',
      messageId: '2',
      sender: { userId: 'u-2', nickname: '乙' },
      segments: [{ type: 'text', text: '冒号一' }],
    });
    const secondColonMessage = makeMessage({
      groupId: 'g',
      messageId: '1:2',
      sender: { userId: 'u-2', nickname: '乙' },
      segments: [{ type: 'text', text: '冒号二' }],
    });
    const firstColonRequest = makeRequest({
      groupId: 'g:1',
      messageId: '2',
      triggerMessage: firstColonMessage,
      contextMessages: [firstColonMessage],
    });
    const secondColonRequest = makeRequest({
      groupId: 'g',
      messageId: '1:2',
      triggerMessage: secondColonMessage,
      contextMessages: [secondColonMessage],
    });
    await colonService.decide(firstColonRequest);
    await colonService.decide(secondColonRequest);
    expect(colonClient.requests).toHaveLength(2);
    expect(socialDecisionCacheKey(firstColonRequest)).not.toBe(
      socialDecisionCacheKey(secondColonRequest),
    );
  });

  it('recomputes when the M7 result fingerprint changes for the same message ID', async () => {
    let call = 0;
    const client = new FakeLlmClient(() => {
      call += 1;
      return chatResponse(
        call === 1
          ? '{"shouldParticipate":true,"action":"respond"}'
          : '{"shouldParticipate":false,"action":"silent"}',
      );
    });
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
    });
    const message = makeMessage({
      messageId: 'm-fingerprint',
      sender: { userId: 'u-2', nickname: '乙' },
      segments: [{ type: 'text', text: '指纹测试' }],
    });
    const first = await service.decide(
      makeRequest({
        messageId: 'm-fingerprint',
        triggerMessage: message,
        contextMessages: [message],
        semanticOutput: semanticOutput({ target: 'other_member', evidenceStrength: 'weak' }),
      }),
    );
    expect(first.output?.action).toBe('respond');
    expect(client.requests).toHaveLength(1);

    const changedSemantic = semanticOutput({ target: 'unclear', evidenceStrength: 'weak' });
    const second = await service.decide(
      makeRequest({
        messageId: 'm-fingerprint',
        triggerMessage: message,
        contextMessages: [message],
        semanticOutput: changedSemantic,
        trigger: 'ambiguous',
      }),
    );
    expect(second.output?.action).toBe('silent');
    expect(second.cached).toBe(false);
    expect(client.requests).toHaveLength(2);

    const third = await service.decide(
      makeRequest({
        messageId: 'm-fingerprint',
        triggerMessage: message,
        contextMessages: [message],
        semanticOutput: changedSemantic,
        trigger: 'ambiguous',
      }),
    );
    expect(third.cached).toBe(true);
    expect(client.requests).toHaveLength(2);
  });

  it('degrades timeouts, LLM errors and malformed responses to ok:false', async () => {
    const hangingClient = new FakeLlmClient(() => new Promise<LlmChatResponse>(() => undefined));
    const timeoutService = new SocialDecisionService({
      config: decisionConfig({ enabled: true, timeoutMs: 100 }),
      llmClient: hangingClient,
      clock: {
        now: () => 1_000,
        sleep: () => Promise.resolve(),
      },
    });
    expect(await timeoutService.decide(makeRequest())).toMatchObject({
      ok: false,
      failureReason: 'timeout',
      llmCalled: true,
      cached: false,
    });
    // I5: failed results are not cached, so a second attempt calls the model again.
    expect(await timeoutService.decide(makeRequest())).toMatchObject({
      ok: false,
      failureReason: 'timeout',
      llmCalled: true,
      cached: false,
    });
    expect(hangingClient.requests).toHaveLength(2);

    const failingClient = new FakeLlmClient(() => {
      throw new LlmError({
        category: 'auth',
        provider: 'fake-provider',
        message: 'denied',
        retryable: false,
      });
    });
    const errorService = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: failingClient,
    });
    expect(await errorService.decide(makeRequest({ messageId: 'm-error' }))).toMatchObject({
      ok: false,
      failureReason: 'llm_error',
      errorCategory: 'auth',
      llmCalled: true,
      cached: false,
    });
    expect(await errorService.decide(makeRequest({ messageId: 'm-error' }))).toMatchObject({
      ok: false,
      cached: false,
    });
    expect(failingClient.requests).toHaveLength(2);

    const partialClient = new FakeLlmClient(() => chatResponse('{"shouldParticipate":true}'));
    const partialService = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: partialClient,
    });
    expect(await partialService.decide(makeRequest({ messageId: 'm-partial' }))).toMatchObject({
      ok: false,
      failureReason: 'invalid_shape',
      llmCalled: true,
      cached: false,
    });
    expect(await partialService.decide(makeRequest({ messageId: 'm-partial' }))).toMatchObject({
      ok: false,
      cached: false,
    });
    expect(partialClient.requests).toHaveLength(2);
  });

  it('uses gate slot output limits when available and falls back to the chat slot', async () => {
    const gateClient = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond"}'),
    );
    const gateConfig = makeAppConfig({
      gateMaxOutputTokens: 128,
      chatMaxOutputTokens: 256,
      socialDecision: { enabled: true, maxOutputTokens: 512 },
    });
    const gateService = createSocialDecisionFromConfig({
      config: gateConfig,
      llmClient: gateClient,
    });
    expect(gateService.isEnabled()).toBe(true);
    await gateService.decide(makeRequest());
    expect(gateClient.requests[0]?.maxTokens).toBe(128);

    const chatFallbackClient = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":true,"action":"respond"}'),
    );
    const chatFallbackConfig = makeAppConfig({
      chatMaxOutputTokens: 256,
      socialDecision: { enabled: true, maxOutputTokens: 512 },
    });
    const chatFallbackService = createSocialDecisionFromConfig({
      config: chatFallbackConfig,
      llmClient: chatFallbackClient,
    });
    await chatFallbackService.decide(makeRequest());
    expect(chatFallbackClient.requests[0]?.maxTokens).toBe(256);
  });
});

describe('SpeakGate social decision hook', () => {
  it('returns null when disabled and delegates to the service when enabled', async () => {
    const client = new FakeLlmClient(() =>
      chatResponse('{"shouldParticipate":false,"action":"silent"}'),
    );
    const service = new SocialDecisionService({
      config: decisionConfig({ enabled: true }),
      llmClient: client,
    });
    const disabledBehavior = BehaviorConfigSchema.parse({
      socialDecision: { enabled: false },
    });
    const disabledGate = new SpeakGate({
      selfUserId: 'bot-1',
      behavior: disabledBehavior,
      socialDecision: service,
      allowedGroups: ['g1'],
    });
    expect(await disabledGate.evaluateSocialDecision(makeRequest())).toBeNull();
    expect(client.requests).toHaveLength(0);

    const enabledBehavior = BehaviorConfigSchema.parse({
      socialDecision: { enabled: true },
    });
    const enabledGate = new SpeakGate({
      selfUserId: 'bot-1',
      behavior: enabledBehavior,
      socialDecision: service,
      allowedGroups: ['g1'],
    });
    const result = await enabledGate.evaluateSocialDecision(makeRequest());
    expect(result?.ok).toBe(true);
    expect(result?.output).toEqual({ shouldParticipate: false, action: 'silent' });
    expect(client.requests).toHaveLength(1);
  });
});
