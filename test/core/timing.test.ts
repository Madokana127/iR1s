import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import {
  DEFAULT_DYNAMIC_TIMING,
  DEFAULT_SEMANTIC_JUDGMENT,
  createDefaultBudgetConfig,
  type DynamicTimingConfig,
} from '../../src/config/index.js';
import { detectAddressingSync } from '../../src/core/addressing.js';
import { BudgetLedger } from '../../src/core/budget.js';
import {
  STALE_SELF_MESSAGE_PLACEHOLDER,
  STALE_SELF_REPLY_TARGET_LABEL,
} from '../../src/core/context.js';
import type { ChatMessage } from '../../src/core/events.js';
import {
  PreSendJudge,
  TopicTracker,
  classifyInboundRelativeToTurn,
  classifyTopicScenario,
  computeDynamicScenarioWaitMs,
  detectDeterministicPeerAnswer,
  detectDeterministicPreSendClosure,
} from '../../src/core/timing.js';
import type { LlmChatRequest, LlmClient } from '../../src/llm/index.js';
import { SqliteStore } from '../../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;

function makeMsg(
  overrides: Partial<ChatMessage> & { messageId: string; text?: string },
): ChatMessage {
  const { text, ...rest } = overrides;
  return {
    platform: 'qqbot',
    groupId: 'group-secret-open-id-xyz987654',
    sender: {
      userId: 'user-alice-11112222333344445555666677778888',
      nickname: '甲',
    },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text: text ?? '默认消息' }],
    isSelf: false,
    ...rest,
  };
}

function makeTimingConfig(overrides: Partial<DynamicTimingConfig> = {}): DynamicTimingConfig {
  return {
    ...DEFAULT_DYNAMIC_TIMING,
    enabled: true,
    ...overrides,
  };
}

describe('M7-3 timing helpers, TopicTracker, and PreSendJudge', () => {
  it('classifies all five topic scenarios and bounds wait durations by maxTopicCoalesceMs', () => {
    const cfg = makeTimingConfig({
      directMentionWaitMs: 500,
      followUpWaitMs: 1_200,
      fragmentWaitMs: 2_500,
      questionWaitMs: 4_000,
      ambientWaitMs: 6_000,
      semanticWaitMs: 2_000,
      maxTopicCoalesceMs: 3_000,
    });

    const selfId = 'bot-mio';
    const mentionMsg = makeMsg({
      messageId: 'sc-1',
      segments: [
        { type: 'at', userId: selfId, name: 'mio' },
        { type: 'text', text: '帮我看下' },
      ],
    });
    expect(
      classifyTopicScenario({
        message: mentionMsg,
        addressing: detectAddressingSync({ message: mentionMsg, selfUserId: selfId }),
        isHumanQuestion: false,
        sameAuthorMessageCountInTopic: 1,
      }),
    ).toBe('direct_mention');

    const followUpMsg = makeMsg({ messageId: 'sc-2', text: 'Mac，重启也没用' });
    expect(
      classifyTopicScenario({
        message: followUpMsg,
        addressing: detectAddressingSync({ message: followUpMsg, selfUserId: selfId }),
        continuation: { status: 'strong', evidence: 'alias_with_open_question', threadId: 't1' },
        isHumanQuestion: false,
        sameAuthorMessageCountInTopic: 1,
      }),
    ).toBe('follow_up');

    const fragTrailingMsg = makeMsg({ messageId: 'sc-3', text: 'mio 我刚才配置了...' });
    expect(
      classifyTopicScenario({
        message: fragTrailingMsg,
        addressing: detectAddressingSync({
          message: fragTrailingMsg,
          selfUserId: selfId,
          aliases: ['mio'],
        }),
        isHumanQuestion: false,
        sameAuthorMessageCountInTopic: 1,
      }),
    ).toBe('fragment');

    const fragMultiMsg = makeMsg({ messageId: 'sc-4', text: 'Mac 刚才报错了' });
    expect(
      classifyTopicScenario({
        message: fragMultiMsg,
        addressing: detectAddressingSync({ message: fragMultiMsg, selfUserId: selfId }),
        continuation: { status: 'strong', evidence: 'reply_to_thread_anchor', threadId: 't1' },
        isHumanQuestion: false,
        sameAuthorMessageCountInTopic: 2,
      }),
    ).toBe('fragment');

    const questionMsg = makeMsg({ messageId: 'sc-5', text: 'Mac 上怎么看端口占用？' });
    expect(
      classifyTopicScenario({
        message: questionMsg,
        addressing: detectAddressingSync({ message: questionMsg, selfUserId: selfId }),
        isHumanQuestion: true,
        sameAuthorMessageCountInTopic: 1,
      }),
    ).toBe('human_question');

    const ambientMsg = makeMsg({ messageId: 'sc-6', text: '今天天气不错' });
    expect(
      classifyTopicScenario({
        message: ambientMsg,
        addressing: detectAddressingSync({ message: ambientMsg, selfUserId: selfId }),
        isHumanQuestion: false,
        sameAuthorMessageCountInTopic: 1,
      }),
    ).toBe('ambient');

    expect(computeDynamicScenarioWaitMs('direct_mention', cfg)).toBe(500);
    expect(computeDynamicScenarioWaitMs('follow_up', cfg)).toBe(1_200);
    expect(computeDynamicScenarioWaitMs('fragment', cfg)).toBe(2_500);
    expect(computeDynamicScenarioWaitMs('semantic_wait', cfg)).toBe(2_000);
    expect(computeDynamicScenarioWaitMs('human_question', cfg)).toBe(3_000);
    expect(computeDynamicScenarioWaitMs('ambient', cfg)).toBe(3_000);
  });

  it('enforces topic isolation, @other separation, platform/group isolation, bounded waits, and single-opportunity dedup in TopicTracker', () => {
    const cfg = makeTimingConfig({
      maxTopicCoalesceMs: 5_000,
      maxSemanticWaitsPerTopic: 1,
      observedTopicCooldownMs: 30_000,
      maxTrackedTopicsPerGroup: 4,
      maxTrackedGroups: 2,
    });
    const tracker = new TopicTracker(cfg);
    const selfId = 'bot-mio';
    const aliceId = 'u-alice';
    const bobId = 'u-bob';

    const a0 = makeMsg({
      platform: 'sim',
      groupId: 'g-1',
      messageId: 'a0',
      sender: { userId: aliceId, nickname: '甲' },
      text: '打不开程序怎么办？',
    });
    const resA0 = tracker.resolveTopicForInbound({
      message: a0,
      addressing: detectAddressingSync({ message: a0, selfUserId: selfId }),
      selfUserId: selfId,
      isHumanQuestion: true,
      nowMs: BASE_TIME,
    });
    expect(resA0.topicKey).toBe('msg:a0');
    expect(resA0.firstCandidateAtMs).toBe(BASE_TIME);

    const bobToAlice = makeMsg({
      platform: 'sim',
      groupId: 'g-1',
      messageId: 'bob-ans',
      sender: { userId: bobId, nickname: '乙' },
      segments: [
        { type: 'at', userId: aliceId, name: '甲' },
        { type: 'text', text: '重装试下' },
      ],
    });
    const resBobToAlice = tracker.resolveTopicForInbound({
      message: bobToAlice,
      addressing: detectAddressingSync({ message: bobToAlice, selfUserId: selfId }),
      selfUserId: selfId,
      isHumanQuestion: false,
      nowMs: BASE_TIME + 400,
    });
    expect(resBobToAlice.topicKey).toBe(resA0.topicKey);

    const aToBob = makeMsg({
      platform: 'sim',
      groupId: 'g-1',
      messageId: 'a-to-bob',
      sender: { userId: aliceId, nickname: '甲' },
      segments: [
        { type: 'at', userId: bobId, name: '乙' },
        { type: 'text', text: '晚上去哪吃？' },
      ],
    });
    const resAToBob = tracker.resolveTopicForInbound({
      message: aToBob,
      addressing: detectAddressingSync({ message: aToBob, selfUserId: selfId }),
      selfUserId: selfId,
      isHumanQuestion: false,
      nowMs: BASE_TIME + 500,
    });
    expect(resAToBob.topicKey).not.toBe(resA0.topicKey);

    const qqA0 = makeMsg({
      platform: 'qqbot',
      groupId: 'g-1',
      messageId: 'a0',
      sender: { userId: aliceId, nickname: '甲' },
      text: 'qqbot 里的消息',
    });
    const resQq = tracker.resolveTopicForInbound({
      message: qqA0,
      addressing: detectAddressingSync({ message: qqA0, selfUserId: selfId }),
      selfUserId: selfId,
      isHumanQuestion: false,
      nowMs: BASE_TIME + 900,
    });
    expect(resQq.isNewTopic).toBe(true);
    expect(resQq.isHandledOpportunity).toBe(false);

    expect(tracker.canSemanticWait('sim', 'g-1', resA0.topicKey, BASE_TIME + 1_000).allowed).toBe(
      true,
    );
    tracker.recordSemanticWait('sim', 'g-1', resA0.topicKey, BASE_TIME, BASE_TIME + 1_000);
    expect(tracker.canSemanticWait('sim', 'g-1', resA0.topicKey, BASE_TIME + 2_000).allowed).toBe(
      false,
    );

    tracker.markTopicHandled({
      platform: 'sim',
      groupId: 'g-1',
      topicKey: resA0.topicKey,
      status: 'already_answered',
      messageIds: ['a0', 'bob-ans'],
      resolvedAtMs: BASE_TIME + 1_200,
    });
    expect(tracker.isMessageHandled('sim', 'g-1', 'a0')).toBe(true);
    expect(tracker.isMessageHandled('qqbot', 'g-1', 'a0')).toBe(false);

    const ackMsg = makeMsg({
      platform: 'sim',
      groupId: 'g-1',
      messageId: 'a-ack',
      sender: { userId: aliceId, nickname: '甲' },
      replyToMessageId: 'a0',
      segments: [{ type: 'text', text: '哈哈哈' }],
    });
    const resAck = tracker.resolveTopicForInbound({
      message: ackMsg,
      addressing: detectAddressingSync({ message: ackMsg, selfUserId: selfId }),
      selfUserId: selfId,
      isHumanQuestion: false,
      nowMs: BASE_TIME + 2_000,
    });
    expect(resAck.suppressAsTailAck).toBe(true);

    for (const gid of ['g-2', 'g-3']) {
      const m = makeMsg({ platform: 'sim', groupId: gid, messageId: `m-${gid}` });
      tracker.resolveTopicForInbound({
        message: m,
        addressing: detectAddressingSync({ message: m, selfUserId: selfId }),
        selfUserId: selfId,
        isHumanQuestion: false,
        nowMs: BASE_TIME + 3_000,
      });
    }
    expect(tracker.isMessageHandled('sim', 'g-1', 'a0')).toBe(false);
  });

  it('TopicTracker.canSemanticWait allows before first-candidate hard deadline when waits remain and denies at/past hard deadline', () => {
    const cfg = makeTimingConfig({
      maxTopicCoalesceMs: 5_000,
      maxSemanticWaitsPerTopic: 3,
      semanticWaitMs: 1_500,
    });
    const tracker = new TopicTracker(cfg);
    const a0 = makeMsg({
      platform: 'sim',
      groupId: 'g-dl',
      messageId: 'dl-a0',
      sender: { userId: 'u-alice', nickname: '甲' },
      text: '我昨天...',
    });
    const res = tracker.resolveTopicForInbound({
      message: a0,
      addressing: detectAddressingSync({ message: a0, selfUserId: 'bot-mio' }),
      selfUserId: 'bot-mio',
      isHumanQuestion: false,
      nowMs: BASE_TIME,
    });
    // Consume 1 of 3 allowed waits so wait-count budget still has remaining balance (1 < 3).
    tracker.recordSemanticWait('sim', 'g-dl', res.topicKey, BASE_TIME, BASE_TIME + 1_000);

    const beforeDeadline = tracker.canSemanticWait('sim', 'g-dl', res.topicKey, BASE_TIME + 4_999);
    expect(beforeDeadline.firstCandidateAtMs).toBe(BASE_TIME);
    expect(beforeDeadline.hardDeadlineMs).toBe(BASE_TIME + 5_000);
    expect(beforeDeadline.allowed).toBe(true);

    const atDeadline = tracker.canSemanticWait('sim', 'g-dl', res.topicKey, BASE_TIME + 5_000);
    expect(atDeadline.allowed).toBe(false);

    const pastDeadline = tracker.canSemanticWait('sim', 'g-dl', res.topicKey, BASE_TIME + 5_001);
    expect(pastDeadline.allowed).toBe(false);
  });

  it('detects deterministic closures, peer answers, and turn-relative topic relations accurately', () => {
    expect(
      detectDeterministicPreSendClosure(makeMsg({ messageId: 'c1', text: '算了不用了' })),
    ).toBe(true);
    expect(
      detectDeterministicPreSendClosure(makeMsg({ messageId: 'c2', text: '已经解决了，谢谢' })),
    ).toBe(true);
    expect(
      detectDeterministicPreSendClosure(makeMsg({ messageId: 'c3', text: '还没解决，依然报错' })),
    ).toBe(false);
    expect(
      detectDeterministicPreSendClosure(makeMsg({ messageId: 'c4', text: '这怎么就搞定了？' })),
    ).toBe(false);

    const trigger = makeMsg({
      messageId: 't-1',
      sender: { userId: 'u-alice', nickname: '甲' },
      text: '怎么查端口？',
    });
    const peerReply = makeMsg({
      messageId: 'p-1',
      sender: { userId: 'u-bob', nickname: '乙' },
      replyToMessageId: 't-1',
      segments: [
        { type: 'reply', messageId: 't-1' },
        { type: 'text', text: '用 lsof -i :8080' },
      ],
    });
    const peerLaugh = makeMsg({
      messageId: 'p-2',
      sender: { userId: 'u-bob', nickname: '乙' },
      replyToMessageId: 't-1',
      segments: [
        { type: 'reply', messageId: 't-1' },
        { type: 'text', text: '哈哈哈' },
      ],
    });
    const peerQuestion = makeMsg({
      messageId: 'p-3',
      sender: { userId: 'u-bob', nickname: '乙' },
      replyToMessageId: 't-1',
      segments: [
        { type: 'reply', messageId: 't-1' },
        { type: 'text', text: '你用的什么系统？' },
      ],
    });

    expect(
      detectDeterministicPeerAnswer({
        triggerMessage: trigger,
        newMessages: [peerLaugh, peerQuestion],
        topicMessageIds: new Set(['t-1']),
        selfUserId: 'bot-mio',
      }),
    ).toBe(false);
    expect(
      detectDeterministicPeerAnswer({
        triggerMessage: trigger,
        newMessages: [peerReply],
        topicMessageIds: new Set(['t-1']),
        selfUserId: 'bot-mio',
      }),
    ).toBe(true);

    const relSame = classifyInboundRelativeToTurn({
      message: peerReply,
      addressing: detectAddressingSync({ message: peerReply, selfUserId: 'bot-mio' }),
      turnTriggerMessage: trigger,
      turnParticipantIds: new Set(['u-alice']),
      turnTopicMessageIds: new Set(['t-1']),
      selfUserId: 'bot-mio',
      isHumanQuestion: false,
      isNonAnswer: false,
    });
    expect(relSame).toBe('same_topic');

    const bobAtCharlie = makeMsg({
      messageId: 'p-4',
      sender: { userId: 'u-bob', nickname: '乙' },
      segments: [
        { type: 'at', userId: 'u-charlie', name: '丙' },
        { type: 'text', text: '上号吗' },
      ],
    });
    expect(
      classifyInboundRelativeToTurn({
        message: bobAtCharlie,
        addressing: detectAddressingSync({ message: bobAtCharlie, selfUserId: 'bot-mio' }),
        turnTriggerMessage: trigger,
        turnParticipantIds: new Set(['u-alice']),
        turnTopicMessageIds: new Set(['t-1']),
        selfUserId: 'bot-mio',
        isHumanQuestion: false,
        isNonAnswer: false,
      }),
    ).toBe('other_topic');
  });

  it('PreSendJudge enforces strict isolation, schema validation, budget accounting, rate limits, and ManualClock timeout', async () => {
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const budgetLedger = new BudgetLedger({
        config: {
          ...createDefaultBudgetConfig(),
          dailyTokens: 2_000,
          reservedForMentionsRatio: 0.2,
        },
        store,
        clock,
      });
      const requests: LlmChatRequest[] = [];
      let nextReply = JSON.stringify({
        status: 'needs_correction',
        evidenceStrength: 'weak',
        newInfoRelation: 'same_topic',
      });
      let hangNeverResolve = false;

      const fakeClient: LlmClient = {
        provider: 'fake-gate',
        kind: 'openai',
        model: 'gate-mini',
        chat: async (req) => {
          requests.push(req);
          if (hangNeverResolve) {
            return await new Promise(() => undefined);
          }
          return {
            text: nextReply,
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        },
      };

      const judge = new PreSendJudge({
        config: {
          ...DEFAULT_SEMANTIC_JUDGMENT,
          enabled: true,
          timeoutMs: 1_000,
          maxCallsPerMinute: 4,
        },
        llmClient: fakeClient,
        budgetLedger,
        clock,
      });

      const selfId = 'bot-openid-99998888777766665555444433332222';
      const aliceId = 'alice-openid-11112222333344445555666677778888';
      const trigger = makeMsg({
        messageId: 'raw-trig',
        sender: { userId: aliceId, nickname: '甲' },
        text: '怎么看端口？',
      });
      const crossGroup = makeMsg({
        groupId: 'other-group-secret-999',
        messageId: 'raw-cross',
        sender: { userId: aliceId, nickname: '甲' },
        text: 'CROSS_GROUP_LEAK',
      });
      const recalledMsg = makeMsg({
        messageId: 'raw-rec',
        sender: { userId: aliceId, nickname: '甲' },
        recalled: true,
        text: 'RECALLED_LEAK',
      });
      const newMsg = makeMsg({
        messageId: 'raw-new',
        sender: { userId: 'bob-openid-aaaa1111bbbb2222cccc3333dddd4444', nickname: '乙' },
        text: '用 netstat 试试',
      });

      const r1 = await judge.evaluate({
        platform: 'qqbot',
        groupId: 'group-secret-open-id-xyz987654',
        selfUserId: selfId,
        triggerMessage: trigger,
        contextMessages: [trigger, crossGroup, recalledMsg],
        newMessages: [newMsg],
        plannedTexts: ['用 lsof -i :8080'],
      });
      expect(r1.ok).toBe(true);
      expect(r1.status).toBe('observe');
      const firstUserContent = requests[0]!.messages[0]!.content;
      const promptText = `${requests[0]!.system}\n${typeof firstUserContent === 'string' ? firstUserContent : ''}`;
      expect(promptText).not.toContain(selfId);
      expect(promptText).not.toContain(aliceId);
      expect(promptText).not.toContain('group-secret-open-id-xyz987654');
      expect(promptText).not.toContain('CROSS_GROUP_LEAK');
      expect(promptText).not.toContain('RECALLED_LEAK');

      nextReply =
        '{"status":"already_answered","status":"still_valid","evidenceStrength":"strong","newInfoRelation":"same_topic"}';
      const r2 = await judge.evaluate({
        platform: 'qqbot',
        groupId: 'group-secret-open-id-xyz987654',
        selfUserId: selfId,
        triggerMessage: trigger,
        contextMessages: [trigger],
        newMessages: [newMsg],
        plannedTexts: ['用 lsof -i :8080'],
      });
      expect(r2.ok).toBe(false);
      expect(r2.status).toBe('still_valid');
      expect(r2.failureReason).toBe('invalid_shape');

      hangNeverResolve = true;
      const pendingTimeout = judge.evaluate({
        platform: 'qqbot',
        groupId: 'group-secret-open-id-xyz987654',
        selfUserId: selfId,
        triggerMessage: trigger,
        contextMessages: [trigger],
        newMessages: [newMsg],
        plannedTexts: ['用 lsof -i :8080'],
      });
      await clock.advanceBy(1_000);
      const r3 = await pendingTimeout;
      expect(r3.ok).toBe(false);
      expect(r3.failureReason).toBe('timeout');

      hangNeverResolve = false;
      const r4 = await judge.evaluate({
        platform: 'qqbot',
        groupId: 'group-secret-open-id-xyz987654',
        selfUserId: selfId,
        triggerMessage: trigger,
        contextMessages: [trigger],
        newMessages: [newMsg],
        plannedTexts: ['用 lsof -i :8080'],
      });
      expect(r4.ok).toBe(false);
      expect(r4.llmCalled).toBe(false);
      expect(r4.failureReason).toBe('budget_exhausted');
    } finally {
      await store.close();
    }
  });

  it('M8-2 isolates stale and legacy self messages per message in PreSendJudge while preserving current self, reply refs, recalled filtering, human facts, and plannedTexts', async () => {
    const clock = new ManualClock(BASE_TIME + 30_000);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const budgetLedger = new BudgetLedger({
        config: { ...createDefaultBudgetConfig(), dailyTokens: 100_000 },
        store,
        clock,
      });
      const requests: LlmChatRequest[] = [];
      const fakeClient: LlmClient = {
        provider: 'fake-presend-m82',
        kind: 'openai',
        model: 'gate-mini',
        chat: (req) => {
          requests.push(req);
          return Promise.resolve({
            text: JSON.stringify({
              status: 'still_valid',
              evidenceStrength: 'strong',
              newInfoRelation: 'unrelated',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          });
        },
      };

      const judge = new PreSendJudge({
        config: {
          ...DEFAULT_SEMANTIC_JUDGMENT,
          enabled: true,
          timeoutMs: 1_000,
          maxCallsPerMinute: 4,
          maxContextMessages: 12,
          maxContextChars: 4_000,
        },
        llmClient: fakeClient,
        budgetLedger,
        clock,
      });

      const selfId = 'bot-openid-m82-presend';
      const aliceId = 'alice-openid-m82-presend';
      const bobId = 'bob-openid-m82-presend';
      const versionV1 = `sha256:${'1'.repeat(64)}`;
      const versionV2 = `sha256:${'2'.repeat(64)}`;

      const legacySelf = makeMsg({
        messageId: 'ps-legacy-self',
        isSelf: true,
        sender: { userId: selfId, nickname: '小橘' },
        timestamp: BASE_TIME,
        text: '遗留无版本旧语气_LEGACY_PRESEND_LEAK',
      });
      const staleV1Self = makeMsg({
        messageId: 'ps-v1-self',
        isSelf: true,
        personaVersion: versionV1,
        sender: { userId: selfId, nickname: '小橘' },
        timestamp: BASE_TIME + 2_000,
        text: '本喵才不告诉你怎么查端口喵_V1_PRESEND_LEAK',
      });
      const recalledV1Self = makeMsg({
        messageId: 'ps-v1-recalled',
        isSelf: true,
        personaVersion: versionV1,
        recalled: true,
        sender: { userId: selfId, nickname: '小橘' },
        timestamp: BASE_TIME + 3_000,
        text: 'RECALLED_SELF_PRESEND_LEAK',
      });
      const humanReplyStale = makeMsg({
        messageId: 'ps-human-reply-stale',
        sender: { userId: aliceId, nickname: '甲' },
        timestamp: BASE_TIME + 5_000,
        replyToMessageId: 'ps-v1-self',
        text: '我这台是 MacBook Pro，8443 端口占用还没查出来',
      });
      const currentV2Self = makeMsg({
        messageId: 'ps-v2-self',
        isSelf: true,
        personaVersion: versionV2,
        sender: { userId: selfId, nickname: '小橘' },
        timestamp: BASE_TIME + 8_000,
        replyToMessageId: 'ps-human-reply-stale',
        text: '新版提示：先看进程监听表_V2_PRESEND_KEEP',
      });
      const lateStaleV1Self = makeMsg({
        messageId: 'ps-v1-late-self',
        isSelf: true,
        personaVersion: versionV1,
        sender: { userId: selfId, nickname: '小橘' },
        timestamp: BASE_TIME + 10_000,
        replyToMessageId: 'ps-human-reply-stale',
        text: '在途旧版补发喵_V1_LATE_PRESEND_LEAK',
      });
      const trigger = makeMsg({
        messageId: 'ps-trigger',
        sender: { userId: aliceId, nickname: '甲' },
        timestamp: BASE_TIME + 20_000,
        replyToMessageId: 'ps-v1-self',
        text: '具体跑哪条命令看 8443 端口？',
      });
      const newMsg = makeMsg({
        messageId: 'ps-new',
        sender: { userId: bobId, nickname: '乙' },
        timestamp: BASE_TIME + 25_000,
        text: '我刚刚也在看同一个报错',
      });

      const v2Res = await judge.evaluate({
        platform: 'qqbot',
        groupId: 'group-secret-open-id-xyz987654',
        selfUserId: selfId,
        currentPersonaVersion: versionV2,
        triggerMessage: trigger,
        contextMessages: [
          legacySelf,
          staleV1Self,
          recalledV1Self,
          humanReplyStale,
          currentV2Self,
          lateStaleV1Self,
        ],
        newMessages: [newMsg],
        plannedTexts: ['用 lsof -i :8443 可以直接看到占用进程'],
      });

      expect(v2Res.ok).toBe(true);
      expect(requests).toHaveLength(1);
      const v2UserContent = requests[0]!.messages[0]!.content;
      const v2Prompt = typeof v2UserContent === 'string' ? v2UserContent : '';

      expect(v2Prompt).not.toContain('LEGACY_PRESEND_LEAK');
      expect(v2Prompt).not.toContain('V1_PRESEND_LEAK');
      expect(v2Prompt).not.toContain('V1_LATE_PRESEND_LEAK');
      expect(v2Prompt).not.toContain('RECALLED_SELF_PRESEND_LEAK');
      expect(v2Prompt).not.toContain('本喵');
      expect(v2Prompt).not.toContain(selfId);
      expect(v2Prompt).toContain('<planned_reply>');
      expect(v2Prompt).toContain('用 lsof -i :8443 可以直接看到占用进程');
      expect(v2Prompt).toContain(
        `[m1 30秒前] ${STALE_SELF_REPLY_TARGET_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(v2Prompt).toContain(
        `[m2 28秒前] ${STALE_SELF_REPLY_TARGET_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(v2Prompt).toContain(
        '[m3 25秒前] u1(甲/群友): [回复 m2] 我这台是 MacBook Pro，8443 端口占用还没查出来',
      );
      expect(v2Prompt).toContain(
        '[m4 22秒前] self(你/机器人): [回复 m3] 新版提示：先看进程监听表_V2_PRESEND_KEEP',
      );
      expect(v2Prompt).toContain(
        `[m5 20秒前] ${STALE_SELF_REPLY_TARGET_LABEL}: [回复 m3] ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(v2Prompt).toContain(
        '[触发] [m6 10秒前] u1(甲/群友): [回复 m2] 具体跑哪条命令看 8443 端口？',
      );
      expect(v2Prompt).toContain('[新消息] [m7 刚刚] u2(乙/群友): 我刚刚也在看同一个报错');

      const v1Res = await judge.evaluate({
        platform: 'qqbot',
        groupId: 'group-secret-open-id-xyz987654',
        selfUserId: selfId,
        currentPersonaVersion: versionV1,
        triggerMessage: trigger,
        contextMessages: [legacySelf, staleV1Self, humanReplyStale, currentV2Self],
        newMessages: [newMsg],
        plannedTexts: ['本喵来告诉你用 lsof 喵'],
      });

      expect(v1Res.ok).toBe(true);
      expect(requests).toHaveLength(2);
      const v1UserContent = requests[1]!.messages[0]!.content;
      const v1Prompt = typeof v1UserContent === 'string' ? v1UserContent : '';
      expect(v1Prompt).not.toContain('LEGACY_PRESEND_LEAK');
      expect(v1Prompt).not.toContain('V2_PRESEND_KEEP');
      expect(v1Prompt).toContain(
        `[m1 30秒前] ${STALE_SELF_REPLY_TARGET_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(v1Prompt).toContain(
        '[m2 28秒前] self(你/机器人): 本喵才不告诉你怎么查端口喵_V1_PRESEND_LEAK',
      );
      expect(v1Prompt).toContain(
        `[m4 22秒前] ${STALE_SELF_REPLY_TARGET_LABEL}: [回复 m3] ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
      );
      expect(v1Prompt).toContain('本喵来告诉你用 lsof 喵');
    } finally {
      await store.close();
    }
  });
});
