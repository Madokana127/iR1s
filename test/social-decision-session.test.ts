import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type BehaviorConfig,
} from '../src/config/index.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage, OutgoingMessage } from '../src/core/events.js';
import { SpeakGate } from '../src/core/gate.js';
import type { RespondTurnInput, ResponderTurnResult } from '../src/core/responder.js';
import { SemanticJudge } from '../src/core/semantic-judge.js';
import { SendScheduler } from '../src/core/send.js';
import { GroupSessionManager, type SessionLogEntry } from '../src/core/session.js';
import { SocialDecisionService } from '../src/core/social-decision.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;

class FakeLlmClient implements LlmClient {
  public readonly provider = 'fake-provider';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-model';
  public readonly requests: LlmChatRequest[] = [];
  private readonly text: () => string;

  constructor(text: () => string) {
    this.text = text;
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve({
      text: this.text(),
      toolCalls: [],
      stopReason: 'stop',
      usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
    });
  }
}

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'sim',
    groupId: 'g1',
    sender: { userId: 'u-a', nickname: '甲' },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text: '你好' }],
    isSelf: false,
    ...overrides,
  };
}

async function createSessionHarness(options: {
  readonly dynamicTimingEnabled: boolean;
  readonly m7Output: Record<string, unknown>;
  readonly socialOutput: Record<string, unknown>;
}) {
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const defaults = createDefaultBehaviorConfig();
  const behavior: BehaviorConfig = {
    ...defaults,
    aliases: ['小橘'],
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
      recentBotWindowMs: 120_000,
      timeoutMs: 5_000,
      maxCallsPerMinute: 12,
    },
    socialDecision: {
      ...defaults.socialDecision,
      enabled: true,
      timeoutMs: 1_000,
    },
    dynamicTiming: options.dynamicTimingEnabled
      ? {
          ...defaults.dynamicTiming,
          enabled: true,
          directMentionWaitMs: 0,
          followUpWaitMs: 0,
          fragmentWaitMs: 0,
          questionWaitMs: 0,
          ambientWaitMs: 0,
          semanticWaitMs: 500,
          maxTopicCoalesceMs: 5_000,
          preSendReevalEnabled: false,
          preSendUseSemanticJudge: false,
        }
      : { ...defaults.dynamicTiming, enabled: false },
    tiers: {
      ...defaults.tiers,
      normal: {
        allowNonMention: true,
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
    nextDelayBaseMs: 0,
    nextDelayPerCharMs: 0,
    nextDelayMaxMs: 0,
    replyProbabilityAmbient: 0,
    replyProbabilityWhenMentioned: 0,
    atProbabilityAmbient: 0,
    atProbabilityWhenMentioned: 0,
  };
  const sends: OutgoingMessage[] = [];
  const logs: SessionLogEntry[] = [];
  const responderInputs: RespondTurnInput[] = [];
  const adapter = {
    platform: 'sim' as const,
    selfUserId: 'bot-1',
    onEvent: () => () => undefined,
    sendGroupMessage: (_groupId: string, message: OutgoingMessage) => {
      sends.push(message);
      return Promise.resolve({ messageId: `sent-${sends.length}`, timestamp: clock.now() });
    },
  };
  const budgetLedger = new BudgetLedger({
    config: createDefaultBudgetConfig(),
    store,
    clock,
  });
  const gateClient = new FakeLlmClient(() => JSON.stringify(options.m7Output));
  const socialClient = new FakeLlmClient(() => JSON.stringify(options.socialOutput));
  const semanticJudge = new SemanticJudge({
    config: behavior.semanticJudgment,
    llmClient: gateClient,
    budgetLedger,
    clock,
  });
  const socialDecision = new SocialDecisionService({
    config: behavior.socialDecision,
    llmClient: socialClient,
    clock,
  });
  const speakGate = new SpeakGate({
    selfUserId: 'bot-1',
    behavior,
    personaAliases: ['小橘'],
    allowedGroups: ['g1'],
    clock,
    store,
    random: () => 0.99,
    socialDecision,
  });
  const scheduler = new SendScheduler({
    adapter,
    clock,
    config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
  });
  let responderCalls = 0;
  const manager = new GroupSessionManager({
    adapter,
    botNickname: '小橘',
    store,
    speakGate,
    semanticJudge,
    budgetLedger,
    responder: {
      respond: (request): Promise<ResponderTurnResult> => {
        responderCalls += 1;
        responderInputs.push(request);
        return Promise.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '收到' }],
          llmCalled: true,
        });
      },
    },
    sendScheduler: scheduler,
    behavior,
    humanize,
    allowedGroups: ['g1'],
    clock,
    random: () => 0.99,
    onLog: (entry) => logs.push(entry),
  });

  const botQuestion = makeMessage({
    messageId: 'bot-q',
    sender: { userId: 'bot-1', nickname: '小橘' },
    isSelf: true,
    timestamp: clock.now(),
    segments: [{ type: 'text', text: '用的什么系统？' }],
  });
  await store.insertMessage(botQuestion);
  speakGate.recordBotQuestionSent({
    platform: 'sim',
    groupId: 'g1',
    message: botQuestion,
    targetUserIds: ['u-a'],
  });
  speakGate.recordBotMessageSent('g1', clock.now(), 'sim');
  await clock.advanceBy(5_000);

  const trigger = makeMessage({
    messageId: 'm-reply',
    sender: { userId: 'u-a', nickname: '甲' },
    timestamp: clock.now(),
    segments: [{ type: 'text', text: 'Mac，重启也没用' }],
  });
  await manager.handleEvent({ type: 'message.created', message: trigger });

  const waitForLog = async (predicate: (entry: SessionLogEntry) => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      if (logs.some(predicate)) {
        return;
      }
      await clock.flush(4);
      await manager.flushAll();
    }
    throw new Error('expected session log was not observed');
  };

  return {
    manager,
    clock,
    store,
    logs,
    sends,
    gateClient,
    socialClient,
    responderInputs,
    getResponderCalls: () => responderCalls,
    waitForLog,
    cleanup: async () => {
      await manager.stop();
      await store.close();
    },
  };
}

describe('GroupSession M9-3 wiring integration', () => {
  it('routes a social silent decision to the social_silent gate branch without replying', async () => {
    const harness = await createSessionHarness({
      dynamicTimingEnabled: false,
      m7Output: {
        target: 'other_member',
        topicRelation: 'unrelated',
        evidenceStrength: 'weak',
        intent: 'chitchat',
        decision: 'observe',
      },
      socialOutput: {
        shouldParticipate: false,
        action: 'silent',
        reasoning: '他人对话无需插话',
      },
    });
    try {
      await harness.waitForLog(
        (entry) => entry.kind === 'gate_decision' && entry.data?.['reason'] === 'social_silent',
      );
      const socialLog = harness.logs.find((entry) => entry.data?.['reason'] === 'social_silent');
      expect(socialLog?.data).toMatchObject({
        action: 'skip',
        reason: 'social_silent',
        socialDecisionTrigger: 'others_talking',
        socialDecisionOk: true,
        socialDecisionAction: 'silent',
        socialDecisionLlmCalled: true,
      });
      expect(harness.gateClient.requests).toHaveLength(1);
      expect(harness.socialClient.requests).toHaveLength(1);
      expect(harness.getResponderCalls()).toBe(0);
      expect(harness.sends).toHaveLength(0);
      expect(harness.manager.getSession('g1')?.getState()).toBe('idle');
    } finally {
      await harness.cleanup();
    }
  });

  it('routes a social wait decision to the semantic_wait_scheduled gate branch', async () => {
    const harness = await createSessionHarness({
      dynamicTimingEnabled: true,
      m7Output: {
        target: 'unclear',
        topicRelation: 'unrelated',
        evidenceStrength: 'weak',
        intent: 'chitchat',
        decision: 'observe',
      },
      socialOutput: {
        shouldParticipate: true,
        action: 'wait',
        reasoning: '等对方继续说完',
      },
    });
    try {
      await harness.waitForLog(
        (entry) =>
          entry.kind === 'gate_decision' && entry.data?.['reason'] === 'semantic_wait_scheduled',
      );
      const waitLog = harness.logs.find(
        (entry) => entry.data?.['reason'] === 'semantic_wait_scheduled',
      );
      expect(waitLog?.data).toMatchObject({
        action: 'debounce',
        reason: 'semantic_wait_scheduled',
        socialDecisionTrigger: 'ambiguous',
        socialDecisionOk: true,
        socialDecisionAction: 'wait',
        socialDecisionLlmCalled: true,
      });
      expect(waitLog?.data?.['delayMs']).toBeGreaterThan(0);
      expect(harness.gateClient.requests).toHaveLength(1);
      expect(harness.socialClient.requests).toHaveLength(1);
      expect(harness.getResponderCalls()).toBe(0);
      expect(harness.sends).toHaveLength(0);
      expect(
        harness.logs.some(
          (entry) =>
            entry.kind === 'state_changed' &&
            entry.data?.['reason'] === 'semantic_wait_scheduled' &&
            entry.data?.['to'] === 'idle',
        ),
      ).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });
});
