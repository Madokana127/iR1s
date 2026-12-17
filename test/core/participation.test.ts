import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import {
  ConfigValidationError,
  DEFAULT_PERSONA_PARTICIPATION,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  loadConfig,
  type BehaviorConfig,
} from '../../src/config/index.js';
import type { ChatMessage, OutgoingMessage, Platform } from '../../src/core/events.js';
import { SpeakGate } from '../../src/core/gate.js';
import {
  INTERJECTION_INTENT_PRIORITY,
  computeInterestMultiplier,
  computeOptionalParticipationAdjustment,
  computeSpeechShare,
  computeSpeechShareFactor,
  matchPersonaInterests,
  normalizeConditionalRoll,
  shouldKeepIntentByRoll,
} from '../../src/core/participation.js';
import { parsePersonaMarkdown, type PersonaInterest } from '../../src/core/persona.js';
import type { ResponderTurnResult } from '../../src/core/responder.js';
import { GroupSession, type SessionLogEntry } from '../../src/core/session.js';
import { SendScheduler } from '../../src/core/send.js';
import { SqliteStore } from '../../src/store/index.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE_TIME = 1_765_000_000_000;

const TECH_PERSONA = parsePersonaMarkdown(
  [
    '# 阿甲',
    '',
    '## 性格',
    '爱研究技术的群友。',
    '',
    '## 兴趣',
    '- 技术: 编程, 代码, bug, 部署',
  ].join('\n'),
);

const BANTER_PERSONA = parsePersonaMarkdown(
  ['# 小乙', '', '## 性格', '爱接梗的群友。', '', '## 接梗', '- 哈哈', '- 笑死', '- 梗'].join('\n'),
);

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'onebot11',
    groupId: 'g-1',
    sender: { userId: 'u-1', nickname: '群友1' },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text: '今天吃啥' }],
    isSelf: false,
    ...overrides,
  };
}

function makeBehavior(overrides: Partial<BehaviorConfig> = {}): BehaviorConfig {
  const base = createDefaultBehaviorConfig();
  return {
    ...base,
    mentionDebounceMs: 0,
    cooldownMs: 0,
    repeatWindowMs: 0,
    unansweredQuestionBoost: 0,
    maxBotMessagesPerMinute: 100,
    ...overrides,
    personaParticipation: {
      ...base.personaParticipation,
      ...overrides.personaParticipation,
    },
    conversationContinuation: {
      ...base.conversationContinuation,
      ...overrides.conversationContinuation,
    },
    semanticJudgment: {
      ...base.semanticJudgment,
      ...overrides.semanticJudgment,
    },
    dynamicTiming: {
      ...base.dynamicTiming,
      ...overrides.dynamicTiming,
    },
    tiers: {
      quiet: { ...base.tiers.quiet, ...overrides.tiers?.quiet },
      normal: { ...base.tiers.normal, ...overrides.tiers?.normal },
      lively: { ...base.tiers.lively, ...overrides.tiers?.lively },
    },
  };
}

function zeroDelayHumanize() {
  return {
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
}

function sendResult(intent?: 'correction' | 'supplement' | 'agreement'): ResponderTurnResult {
  return {
    outcome: 'send_messages',
    firstOutcome: 'send_messages',
    finalOutcome: 'send_messages',
    retried: false,
    protocolMode: 'tools',
    messages: [{ text: '简短回复' }],
    ...(intent !== undefined ? { intent } : {}),
    llmCalled: true,
  };
}

function silentResult(): ResponderTurnResult {
  return {
    outcome: 'stay_silent',
    firstOutcome: 'stay_silent',
    finalOutcome: 'stay_silent',
    retried: false,
    protocolMode: 'tools',
    messages: [],
    silenceReason: '模型选择沉默',
    llmCalled: true,
  };
}

function interestNames(interests: readonly PersonaInterest[] | undefined): string[] {
  return (interests ?? []).map((item) => item.label);
}

describe('M7-4 config and persona interests', () => {
  it('defaults personaParticipation to disabled with bounded defaults and validates overrides', () => {
    expect(DEFAULT_PERSONA_PARTICIPATION).toEqual({
      enabled: false,
      interestBoost: 0.5,
      maxInterestMultiplier: 2,
      speechShareWindowMs: 300_000,
      speechShareThreshold: 0.35,
      minSpeechShareFactor: 0.2,
    });
    expect(createDefaultBehaviorConfig().personaParticipation).toEqual(
      DEFAULT_PERSONA_PARTICIPATION,
    );
    const minimal = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'only',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-minimal-m74-1234',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
    });
    expect(minimal.behavior.personaParticipation).toEqual(DEFAULT_PERSONA_PARTICIPATION);

    const overridden = createAppConfigWithDefaults({
      llm: minimal.llm,
      behavior: {
        personaParticipation: {
          enabled: true,
          interestBoost: 0.25,
        },
      },
    });
    expect(overridden.behavior.personaParticipation).toEqual({
      ...DEFAULT_PERSONA_PARTICIPATION,
      enabled: true,
      interestBoost: 0.25,
    });

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-m74-config-'));
    try {
      const yamlPath = path.join(tempDir, 'config.yaml');
      writeFileSync(
        yamlPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-yaml-m74-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          'behavior:',
          '  personaParticipation:',
          '    enabled: true',
          '    interestBoost: 0.4',
          '    maxInterestMultiplier: 1.8',
          '    speechShareWindowMs: 120000',
          '    speechShareThreshold: 0.5',
          '    minSpeechShareFactor: 0.1',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' });
      expect(loaded.config.behavior.personaParticipation).toEqual({
        enabled: true,
        interestBoost: 0.4,
        maxInterestMultiplier: 1.8,
        speechShareWindowMs: 120_000,
        speechShareThreshold: 0.5,
        minSpeechShareFactor: 0.1,
      });

      for (const badLine of [
        '    interestBoost: 3',
        '    maxInterestMultiplier: 0.5',
        '    speechShareWindowMs: 5000',
        '    speechShareThreshold: 1.5',
        '    minSpeechShareFactor: -0.1',
        '    unknownField: true',
      ]) {
        const invalidPath = path.join(tempDir, 'invalid.yaml');
        writeFileSync(
          invalidPath,
          [
            'llm:',
            '  providers:',
            '    - name: main',
            '      kind: openai',
            '      baseUrl: https://api.example.com/v1',
            '      apiKey: sk-yaml-m74-1234',
            '  slots:',
            '    chat: { provider: main, model: m1 }',
            '    vision: { provider: main, model: m2 }',
            'behavior:',
            '  personaParticipation:',
            badLine,
          ].join('\n'),
          'utf8',
        );
        expect(() => loadConfig({ configPath: invalidPath, env: {}, platform: 'linux' })).toThrow(
          ConfigValidationError,
        );
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('parses arbitrary persona interest and banter sections without hardcoding a persona', () => {
    expect(interestNames(TECH_PERSONA.interests)).toEqual(['技术']);
    expect(TECH_PERSONA.interests?.[0]?.keywords).toEqual(['技术', '编程', '代码', 'bug', '部署']);
    expect(interestNames(BANTER_PERSONA.interests)).toEqual(['接梗']);
    expect(BANTER_PERSONA.interests?.[0]?.keywords).toEqual(['接梗', '哈哈', '笑死', '梗']);

    const custom = parsePersonaMarkdown(
      [
        '# 任意名字',
        '',
        '## 性格',
        '温和。',
        '',
        '## 兴趣',
        '- 烹饪：烘焙, 火锅',
        '- 游戏、围棋',
        '',
        '## 接梗',
        '- 离谱',
      ].join('\n'),
    );
    expect(custom.name).toBe('任意名字');
    expect(custom.interests).toEqual([
      { label: '烹饪', keywords: ['烹饪', '烘焙', '火锅'] },
      { label: '游戏', keywords: ['游戏', '围棋'] },
      { label: '接梗', keywords: ['接梗', '离谱'] },
    ]);
  });
});

describe('M7-4 participation scoring helpers', () => {
  it('matches keywords case-insensitively with ASCII word boundaries and dedupes labels', () => {
    const interests: PersonaInterest[] = [
      { label: '技术', keywords: ['技术', 'AI', 'bug'] },
      { label: '技术', keywords: ['duplicate-label'] },
    ];
    expect(matchPersonaInterests('这个 BUG 怎么修', interests)).toEqual([
      { label: '技术', matchedKeywords: ['bug'] },
    ]);
    expect(matchPersonaInterests('AI 工具推荐', interests)).toEqual([
      { label: '技术', matchedKeywords: ['AI'] },
    ]);
    expect(matchPersonaInterests('he said hello', interests)).toEqual([]);
    expect(matchPersonaInterests('今天聊技术', interests)).toEqual([
      { label: '技术', matchedKeywords: ['技术'] },
    ]);
    expect(matchPersonaInterests('   ', interests)).toEqual([]);
  });

  it('computes bounded interest multipliers, speech share and damping factors', () => {
    expect(computeInterestMultiplier(0, DEFAULT_PERSONA_PARTICIPATION)).toBe(1);
    expect(computeInterestMultiplier(1, DEFAULT_PERSONA_PARTICIPATION)).toBe(1.5);
    expect(computeInterestMultiplier(2, DEFAULT_PERSONA_PARTICIPATION)).toBe(2);
    expect(computeInterestMultiplier(5, DEFAULT_PERSONA_PARTICIPATION)).toBe(2);

    expect(computeSpeechShare(0, 0)).toBe(0);
    expect(computeSpeechShare(3, 2)).toBeCloseTo(0.6, 5);
    expect(computeSpeechShare(-1, 4)).toBe(0);

    expect(computeSpeechShareFactor(0.2, DEFAULT_PERSONA_PARTICIPATION)).toBe(1);
    expect(computeSpeechShareFactor(0.35, DEFAULT_PERSONA_PARTICIPATION)).toBe(1);
    expect(computeSpeechShareFactor(0.6, DEFAULT_PERSONA_PARTICIPATION)).toBeCloseTo(
      1 - ((0.6 - 0.35) / 0.65) * 0.8,
      5,
    );
    expect(computeSpeechShareFactor(1, DEFAULT_PERSONA_PARTICIPATION)).toBe(0.2);

    const adjustment = computeOptionalParticipationAdjustment({
      messageText: '代码有 bug 哈哈',
      interests: [...(TECH_PERSONA.interests ?? []), ...(BANTER_PERSONA.interests ?? [])],
      botRecentMessages: 3,
      humanRecentMessages: 1,
      config: DEFAULT_PERSONA_PARTICIPATION,
    });
    expect(adjustment.matchedInterests).toEqual(['技术', '接梗']);
    expect(adjustment.interestMultiplier).toBe(2);
    expect(adjustment.speechShare).toBeCloseTo(0.75, 5);
    expect(adjustment.speechShareFactor).toBeLessThan(1);
  });

  it('preserves correction > supplement > agreement ranking with one conditional roll', () => {
    expect(INTERJECTION_INTENT_PRIORITY.correction).toBeGreaterThan(
      INTERJECTION_INTENT_PRIORITY.supplement,
    );
    expect(INTERJECTION_INTENT_PRIORITY.supplement).toBeGreaterThan(
      INTERJECTION_INTENT_PRIORITY.agreement,
    );
    expect(normalizeConditionalRoll(0.1, 0.5)).toBeCloseTo(0.2, 5);
    expect(normalizeConditionalRoll(0.4, 1)).toBeCloseTo(0.4, 5);
    expect(normalizeConditionalRoll(0.99, 1)).toBeLessThan(1);
    expect(normalizeConditionalRoll(2, 1)).toBeLessThan(1);

    const retention = { correction: 1, supplement: 0.7, agreement: 0.3 };
    expect(shouldKeepIntentByRoll('correction', retention, 0.999)).toBe(true);
    expect(shouldKeepIntentByRoll('supplement', retention, 0.5)).toBe(true);
    expect(shouldKeepIntentByRoll('agreement', retention, 0.5)).toBe(false);
    expect(shouldKeepIntentByRoll('supplement', retention, 0.75)).toBe(false);
    expect(shouldKeepIntentByRoll('agreement', retention, 0.2)).toBe(true);
  });
});

describe('M7-4 SpeakGate persona participation and protections', () => {
  it('is default-off compatible and never changes legacy probability or random sampling', async () => {
    const clock = new ManualClock(BASE_TIME);
    let randomCalls = 0;
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 0.015, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 0.2, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 0.28, debounceMs: 0, maxCoalesceMs: 0 },
        },
      }),
      personaInterests: TECH_PERSONA.interests,
      clock,
      random: () => {
        randomCalls += 1;
        return 0.28;
      },
    });
    for (let i = 0; i < 8; i += 1) {
      gate.recordBotMessageSent('g-1', BASE_TIME - 1_000 - i * 10, 'onebot11');
    }
    const decision = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'legacy-1',
        segments: [{ type: 'text', text: '代码bug' }],
      }),
      inserted: true,
    });
    expect(decision.probability).toBeCloseTo(0.2, 5);
    expect(decision.reason).toBe('probability_miss');
    expect(decision.participation).toBeUndefined();
    expect(decision.optionalParticipationRoll).toBeUndefined();
    expect(randomCalls).toBe(1);
  });

  it('synthetic contrast: different personas boost their own interests in optional participation', async () => {
    const run = async (interests: readonly PersonaInterest[] | undefined, text: string) => {
      const clock = new ManualClock(BASE_TIME);
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({
          personaParticipation: { ...DEFAULT_PERSONA_PARTICIPATION, enabled: true },
          tiers: {
            quiet: {
              allowNonMention: true,
              baseProbability: 0.015,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            normal: {
              allowNonMention: true,
              baseProbability: 0.2,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            lively: {
              allowNonMention: true,
              baseProbability: 0.28,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
          },
        }),
        ...(interests !== undefined ? { personaInterests: interests } : {}),
        clock,
        random: () => 0.28,
      });
      return await gate.evaluateMessage({
        message: makeMessage({ messageId: `msg-${text}`, segments: [{ type: 'text', text }] }),
        inserted: true,
      });
    };

    const techMessage = '这段代码里的 bug 帮我看看';
    const banterMessage = '哈哈哈笑死我了这个梗';

    const techOnTech = await run(TECH_PERSONA.interests, techMessage);
    expect(techOnTech.action).toBe('respond_now');
    expect(techOnTech.probability).toBeCloseTo(0.3, 5);
    expect(techOnTech.participation?.matchedInterests).toEqual(['技术']);
    expect(techOnTech.participation?.interestMultiplier).toBe(1.5);

    const banterOnTech = await run(BANTER_PERSONA.interests, techMessage);
    expect(banterOnTech.action).toBe('skip');
    expect(banterOnTech.reason).toBe('probability_miss');
    expect(banterOnTech.probability).toBeCloseTo(0.2, 5);
    expect(banterOnTech.participation?.interestMultiplier).toBe(1);

    const banterOnBanter = await run(BANTER_PERSONA.interests, banterMessage);
    expect(banterOnBanter.action).toBe('respond_now');
    expect(banterOnBanter.probability).toBeCloseTo(0.3, 5);
    expect(banterOnBanter.participation?.matchedInterests).toEqual(['接梗']);

    const techOnBanter = await run(TECH_PERSONA.interests, banterMessage);
    expect(techOnBanter.action).toBe('skip');
    expect(techOnBanter.probability).toBeCloseTo(0.2, 5);

    const noInterest = await run([], techMessage);
    expect(noInterest.action).toBe('skip');
    expect(noInterest.participation?.interestMultiplier).toBe(1);
  });

  it('dampens optional participation when recent bot speech share exceeds threshold', async () => {
    const run = async (botRecentCount: number) => {
      const clock = new ManualClock(BASE_TIME);
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({
          personaParticipation: {
            ...DEFAULT_PERSONA_PARTICIPATION,
            enabled: true,
            speechShareWindowMs: 60_000,
          },
          tiers: {
            quiet: {
              allowNonMention: true,
              baseProbability: 0.015,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            normal: {
              allowNonMention: true,
              baseProbability: 0.2,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            lively: {
              allowNonMention: true,
              baseProbability: 0.28,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
          },
        }),
        personaInterests: TECH_PERSONA.interests,
        clock,
        random: () => 0.1,
      });
      for (let i = 0; i < botRecentCount; i += 1) {
        gate.recordBotMessageSent('g-1', BASE_TIME - 1_000 - i * 10, 'onebot11');
      }
      return await gate.evaluateMessage({
        message: makeMessage({
          messageId: `share-${botRecentCount}`,
          segments: [{ type: 'text', text: '今天天气不错' }],
        }),
        inserted: true,
      });
    };

    const quiet = await run(0);
    expect(quiet.action).toBe('respond_now');
    expect(quiet.probability).toBeCloseTo(0.2, 5);
    expect(quiet.participation?.speechShareFactor).toBe(1);

    const chatty = await run(8);
    expect(chatty.action).toBe('skip');
    expect(chatty.participation?.speechShare).toBeGreaterThan(0.8);
    expect(chatty.participation?.speechShareFactor).toBeLessThan(0.5);
    expect(chatty.probability).toBeLessThan(0.1);
  });

  it('draws only once per optional opportunity and attaches a conditional roll on hit', async () => {
    let calls = 0;
    const clock = new ManualClock(BASE_TIME);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        personaParticipation: { ...DEFAULT_PERSONA_PARTICIPATION, enabled: true },
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 0.015, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 0.2, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 0.28, debounceMs: 0, maxCoalesceMs: 0 },
        },
      }),
      personaInterests: TECH_PERSONA.interests,
      clock,
      random: () => {
        calls += 1;
        return 0.15;
      },
    });
    const decision = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'roll-1', segments: [{ type: 'text', text: '代码bug' }] }),
      inserted: true,
    });
    expect(calls).toBe(1);
    expect(decision.action).toBe('respond_now');
    expect(decision.probability).toBeCloseTo(0.3, 5);
    expect(decision.optionalParticipationRoll).toBeCloseTo(0.5, 5);

    const hitAtOne = await (async () => {
      let oneCalls = 0;
      const oneClock = new ManualClock(BASE_TIME);
      const oneGate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({
          personaParticipation: { ...DEFAULT_PERSONA_PARTICIPATION, enabled: true },
          tiers: {
            quiet: {
              allowNonMention: true,
              baseProbability: 0.015,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: {
              allowNonMention: true,
              baseProbability: 0.28,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
          },
        }),
        clock: oneClock,
        random: () => {
          oneCalls += 1;
          return 0.4;
        },
      });
      const d = await oneGate.evaluateMessage({
        message: makeMessage({
          messageId: 'roll-p1',
          segments: [{ type: 'text', text: '随便聊聊' }],
        }),
        inserted: true,
      });
      return { d, oneCalls };
    })();
    expect(hitAtOne.oneCalls).toBe(1);
    expect(hitAtOne.d.optionalParticipationRoll).toBeCloseTo(0.4, 5);
  });

  it('keeps strong-directed paths and hard protections unchanged even with matching interests', async () => {
    const clock = new ManualClock(BASE_TIME);
    let randomCalls = 0;
    const behavior = makeBehavior({
      personaParticipation: {
        ...DEFAULT_PERSONA_PARTICIPATION,
        enabled: true,
        interestBoost: 1,
        maxInterestMultiplier: 2,
      },
      blacklistUserIds: ['u-bad'],
      repeatWindowMs: 60_000,
      repeatThreshold: 2,
      conversationContinuation: {
        ...createDefaultBehaviorConfig().conversationContinuation,
        enabled: true,
        ttlMs: 60_000,
      },
      tiers: {
        quiet: { allowNonMention: false, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        normal: { allowNonMention: true, baseProbability: 0.2, debounceMs: 0, maxCoalesceMs: 0 },
        lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
      },
    });
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior,
      personaInterests: TECH_PERSONA.interests,
      clock,
      random: () => {
        randomCalls += 1;
        return 0.99;
      },
    });
    for (let i = 0; i < 8; i += 1) {
      gate.recordBotMessageSent('g-1', BASE_TIME - 1_000 - i * 10, 'onebot11');
    }

    // Direct mention goes straight to model decision without optional sampling.
    const beforeMentionCalls = randomCalls;
    const direct = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'direct-1',
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '代码出 bug 了' },
        ],
      }),
      inserted: true,
    });
    expect(direct.action).toBe('respond_now');
    expect(direct.reason).toBe('direct_mention');
    expect(direct.participation).toBeUndefined();
    expect(direct.optionalParticipationRoll).toBeUndefined();
    expect(randomCalls).toBe(beforeMentionCalls);

    // Strong continuation from continuation tracker also bypasses optional sampling.
    const botQuestion = makeMessage({
      messageId: 'bot-q-1',
      isSelf: true,
      sender: { userId: 'bot-1', nickname: '机器人' },
      timestamp: BASE_TIME - 500,
      segments: [{ type: 'text', text: '你要蓝色还是绿色？' }],
    });
    expect(
      gate.recordBotQuestionSent({
        platform: 'onebot11',
        groupId: 'g-1',
        message: botQuestion,
        targetUserIds: ['u-1'],
      }),
    ).toBe(true);
    const beforeStrongCalls = randomCalls;
    const strong = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'strong-1',
        segments: [
          { type: 'reply', messageId: 'bot-q-1' },
          { type: 'text', text: '绿色' },
        ],
      }),
      inserted: true,
    });
    expect(strong.action).toBe('respond_now');
    expect(strong.reason).toBe('strong_continuation');
    expect(strong.participation).toBeUndefined();
    expect(randomCalls).toBe(beforeStrongCalls);

    const matching = (messageId: string, text = '代码bug') =>
      makeMessage({ messageId, segments: [{ type: 'text', text }] });

    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'black-1',
          sender: { userId: 'u-bad', nickname: '坏人' },
          segments: [{ type: 'text', text: '代码bug 黑名单' }],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'skip', reason: 'blacklisted_user' });

    expect(
      await gate.evaluateMessage({
        message: matching('denied-group', '代码bug 禁言'),
        inserted: true,
        groupSendable: false,
      }),
    ).toMatchObject({ action: 'skip', reason: 'group_not_sendable' });

    expect(
      await gate.evaluateMessage({
        message: matching('budget-1', '代码bug 预算'),
        inserted: true,
        budgetExhausted: true,
      }),
    ).toMatchObject({ action: 'skip', reason: 'budget_exhausted' });

    expect(
      await gate.evaluateMessage({
        message: matching('quiet-1', '代码bug 安静'),
        inserted: true,
        activityOverride: 'quiet',
      }),
    ).toMatchObject({ action: 'skip', reason: 'non_mention_disabled', probability: 0 });

    expect(
      await gate.evaluateMessage({ message: matching('repeat-1', '代码bug 复读'), inserted: true }),
    ).toMatchObject({ action: 'skip', reason: 'probability_miss' });
    expect(
      await gate.evaluateMessage({ message: matching('repeat-2', '代码bug 复读'), inserted: true }),
    ).toMatchObject({ action: 'skip', reason: 'repetition_suppressed' });

    const unallowedGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior,
      personaInterests: TECH_PERSONA.interests,
      clock,
      random: () => 0.01,
    });
    expect(
      await unallowedGate.evaluateMessage({
        message: makeMessage({
          messageId: 'blocked-group',
          groupId: 'g-blocked',
          segments: [{ type: 'text', text: '代码bug 未允许群' }],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'skip', reason: 'group_not_allowed' });

    const rateLimitedGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: { ...behavior, maxBotMessagesPerMinute: 3 },
      personaInterests: TECH_PERSONA.interests,
      clock,
      random: () => 0.01,
    });
    for (let i = 0; i < 3; i += 1) {
      rateLimitedGate.recordBotMessageSent('g-1', BASE_TIME - 1_000 - i, 'onebot11');
    }
    expect(
      await rateLimitedGate.evaluateMessage({
        message: makeMessage({
          messageId: 'rate-1',
          segments: [{ type: 'text', text: '代码bug' }],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'skip', reason: 'group_rate_limit' });
  });
});

describe('M7-4 synthetic end-to-end contrast scripts (GroupSession)', () => {
  async function runSyntheticSession(options: {
    readonly behavior: BehaviorConfig;
    readonly interests?: readonly PersonaInterest[];
    readonly priorMessages?: readonly ChatMessage[];
    readonly trigger: ChatMessage;
    readonly onRespond: (callIndex: number) => ResponderTurnResult;
    readonly gateRandomValues?: readonly number[];
    readonly gateRandomFallback?: number;
    readonly sessionRandomValues?: readonly number[];
    readonly sessionRandomFallback?: number;
    readonly beforeTrigger?: (gate: SpeakGate, clock: ManualClock) => void;
    readonly groupId?: string;
    readonly platform?: Platform;
  }) {
    const groupId = options.groupId ?? 'g-script';
    const platform = options.platform ?? 'sim';
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
    const logs: SessionLogEntry[] = [];
    let respondCalls = 0;
    let gateRandomCalls = 0;
    let sessionRandomCalls = 0;

    const adapter = {
      platform,
      selfUserId: 'bot-1',
      onEvent: () => () => undefined,
      sendGroupMessage: (targetGroupId: string, message: OutgoingMessage) => {
        sends.push({ groupId: targetGroupId, message });
        return Promise.resolve({ messageId: `sent-${sends.length}` });
      },
    };
    const gateRandom = () => {
      gateRandomCalls += 1;
      return options.gateRandomValues?.[gateRandomCalls - 1] ?? options.gateRandomFallback ?? 0.99;
    };
    const sessionRandom = () => {
      sessionRandomCalls += 1;
      return (
        options.sessionRandomValues?.[sessionRandomCalls - 1] ??
        options.sessionRandomFallback ??
        0.5
      );
    };
    const speakGate = new SpeakGate({
      selfUserId: 'bot-1',
      behavior: options.behavior,
      ...(options.interests !== undefined ? { personaInterests: options.interests } : {}),
      allowedGroups: [groupId],
      clock,
      store,
      random: gateRandom,
    });
    const scheduler = new SendScheduler({
      adapter,
      clock,
      config: {
        ...createDefaultSendConfig(),
        accountPerMinute: 100,
        groupPerMinute: 100,
      },
    });
    const session = new GroupSession({
      platform,
      groupId,
      selfUserId: 'bot-1',
      store,
      speakGate,
      responder: {
        respond: () => {
          respondCalls += 1;
          return Promise.resolve(options.onRespond(respondCalls));
        },
      },
      sendScheduler: scheduler,
      behavior: options.behavior,
      humanize: zeroDelayHumanize(),
      clock,
      random: sessionRandom,
      onLog: (entry) => logs.push(entry),
    });

    try {
      for (const prior of options.priorMessages ?? []) {
        await store.insertMessage(prior);
      }
      options.beforeTrigger?.(speakGate, clock);
      await session.handleEvent({ type: 'message.created', message: options.trigger });
      await clock.advanceBy(100);
      await session.waitForTurnIdle();
      return {
        respondCalls,
        sends,
        logs,
        gateRandomCalls,
        sessionRandomCalls,
      };
    } finally {
      await session.stop();
      scheduler.stop();
      await store.close();
    }
  }

  function scriptBehavior(
    overrides: Partial<BehaviorConfig> = {},
    baseProbability = 0.2,
  ): BehaviorConfig {
    return makeBehavior({
      personaParticipation: { ...DEFAULT_PERSONA_PARTICIPATION, enabled: true },
      tiers: {
        quiet: { allowNonMention: true, baseProbability: 0.015, debounceMs: 0, maxCoalesceMs: 0 },
        normal: { allowNonMention: true, baseProbability, debounceMs: 0, maxCoalesceMs: 0 },
        lively: { allowNonMention: true, baseProbability: 0.28, debounceMs: 0, maxCoalesceMs: 0 },
      },
      ...overrides,
    });
  }

  it('1) different personas respond to their own interests on the same optional chat stream', async () => {
    const techTrigger = makeMessage({
      messageId: 'script-tech',
      groupId: 'g-script',
      platform: 'sim',
      timestamp: BASE_TIME,
      segments: [{ type: 'text', text: '这段代码有个 bug 怎么修' }],
    });
    const banterTrigger = makeMessage({
      messageId: 'script-banter',
      groupId: 'g-script',
      platform: 'sim',
      timestamp: BASE_TIME,
      segments: [{ type: 'text', text: '哈哈哈笑死我了这个梗' }],
    });

    const techTech = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: TECH_PERSONA.interests,
      trigger: techTrigger,
      onRespond: () => sendResult(),
      gateRandomValues: [0.28],
    });
    expect(techTech.respondCalls).toBe(1);
    expect(techTech.sends).toHaveLength(1);

    const banterTech = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: BANTER_PERSONA.interests,
      trigger: techTrigger,
      onRespond: () => sendResult(),
      gateRandomValues: [0.28],
    });
    expect(banterTech.respondCalls).toBe(0);
    expect(banterTech.sends).toHaveLength(0);

    const banterBanter = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: BANTER_PERSONA.interests,
      trigger: banterTrigger,
      onRespond: () => sendResult(),
      gateRandomValues: [0.28],
    });
    expect(banterBanter.respondCalls).toBe(1);
    expect(banterBanter.sends).toHaveLength(1);

    const techBanter = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: TECH_PERSONA.interests,
      trigger: banterTrigger,
      onRespond: () => sendResult(),
      gateRandomValues: [0.28],
    });
    expect(techBanter.respondCalls).toBe(0);
    expect(techBanter.sends).toHaveLength(0);
  });

  it('2) consecutive bot speech dampens optional participation and avoids hogging the chat', async () => {
    const trigger = makeMessage({
      messageId: 'script-share',
      groupId: 'g-script',
      platform: 'sim',
      timestamp: BASE_TIME,
      segments: [{ type: 'text', text: '今天天气不错呀' }],
    });
    const lowShare = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: [],
      trigger,
      onRespond: () => sendResult(),
      gateRandomValues: [0.15],
    });
    expect(lowShare.respondCalls).toBe(1);
    expect(lowShare.sends).toHaveLength(1);

    const consecutive = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: [],
      trigger,
      onRespond: () => sendResult(),
      gateRandomValues: [0.15],
      beforeTrigger: (gate) => {
        for (let i = 0; i < 8; i += 1) {
          gate.recordBotMessageSent('g-script', BASE_TIME - 1_000 - i * 10, 'sim');
        }
      },
    });
    expect(consecutive.respondCalls).toBe(0);
    expect(consecutive.sends).toHaveLength(0);
    const gateLog = consecutive.logs.find((entry) => entry.kind === 'gate_decision');
    expect(gateLog?.data?.['speechShareFactor']).toBeLessThan(0.5);
  });

  it('3) direct mention still reaches the model and always preserves model silence', async () => {
    const mention = makeMessage({
      messageId: 'script-mention-silent',
      groupId: 'g-script',
      platform: 'sim',
      timestamp: BASE_TIME,
      segments: [
        { type: 'at', userId: 'bot-1' },
        { type: 'text', text: '你来说两句' },
      ],
    });
    const result = await runSyntheticSession({
      behavior: scriptBehavior(),
      interests: TECH_PERSONA.interests,
      trigger: mention,
      onRespond: () => silentResult(),
      gateRandomValues: [0.99],
      beforeTrigger: (gate) => {
        for (let i = 0; i < 8; i += 1) {
          gate.recordBotMessageSent('g-script', BASE_TIME - 1_000 - i * 10, 'sim');
        }
      },
    });
    expect(result.respondCalls).toBe(1);
    expect(result.sends).toHaveLength(0);
    expect(result.gateRandomCalls).toBe(0);
    expect(
      result.logs.some(
        (entry) => entry.kind === 'gate_decision' && entry.data?.['reason'] === 'direct_mention',
      ),
    ).toBe(true);
  });

  it('4) ranks evidence-based correction > additive supplement > pure agreement with a single draw', async () => {
    const priorQuestion = makeMessage({
      messageId: 'script-prior-q',
      groupId: 'g-script',
      platform: 'sim',
      sender: { userId: 'u-alice', nickname: 'Alice' },
      timestamp: BASE_TIME - 5_000,
      segments: [{ type: 'text', text: '周末聚会几号呀？' }],
    });
    const answerTrigger = (id: string) =>
      makeMessage({
        messageId: id,
        groupId: 'g-script',
        platform: 'sim',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        timestamp: BASE_TIME - 1_000,
        segments: [{ type: 'text', text: '周六晚上七点' }],
      });

    const runCase = async (
      intent?: 'correction' | 'supplement' | 'agreement',
      roll = 0.5,
      highShare = false,
    ) =>
      await runSyntheticSession({
        behavior: scriptBehavior({}, 1),
        interests: [],
        priorMessages: [priorQuestion],
        trigger: answerTrigger(
          `script-answer-${intent ?? 'missing'}-${roll}-${highShare ? 'share' : 'plain'}`,
        ),
        onRespond: () => sendResult(intent),
        gateRandomValues: [roll],
        sessionRandomFallback: 0,
        ...(highShare
          ? {
              beforeTrigger: (gate: SpeakGate) => {
                for (let i = 0; i < 8; i += 1) {
                  gate.recordBotMessageSent('g-script', BASE_TIME - 1_000 - i * 10, 'sim');
                }
              },
            }
          : {}),
      });

    const correction = await runCase('correction', 0.5);
    expect(correction.sends).toHaveLength(1);
    expect(correction.gateRandomCalls).toBe(1);
    expect(correction.sessionRandomCalls).toBe(0);

    const supplement = await runCase('supplement', 0.5);
    expect(supplement.sends).toHaveLength(1);
    expect(supplement.gateRandomCalls).toBe(1);
    expect(supplement.sessionRandomCalls).toBe(0);

    const agreementDropped = await runCase('agreement', 0.5);
    expect(agreementDropped.sends).toHaveLength(0);
    expect(agreementDropped.gateRandomCalls).toBe(1);
    expect(agreementDropped.sessionRandomCalls).toBe(0);
    const dropLog = agreementDropped.logs.find(
      (entry) =>
        entry.kind === 'gate_decision' && entry.data?.['reason'] === 'intent_retention_dropped',
    );
    expect(dropLog?.data?.['sampling']).toBe('single_gate_roll');
    expect(dropLog?.data?.['effectiveIntent']).toBe('agreement');

    const missingDropped = await runCase(undefined, 0.5);
    expect(missingDropped.sends).toHaveLength(0);
    expect(missingDropped.gateRandomCalls).toBe(1);

    const correctionHighRoll = await runCase('correction', 0.99);
    expect(correctionHighRoll.sends).toHaveLength(1);
    expect(correctionHighRoll.gateRandomCalls).toBe(1);

    const supplementHighRoll = await runCase('supplement', 0.75);
    expect(supplementHighRoll.sends).toHaveLength(0);

    const agreementLowRoll = await runCase('agreement', 0.2);
    expect(agreementLowRoll.sends).toHaveLength(1);
    expect(agreementLowRoll.gateRandomCalls).toBe(1);

    // Even under high recent speech share, a grounded correction still outranks chatty agreement.
    const correctionHighShare = await runCase('correction', 0.3, true);
    expect(correctionHighShare.sends).toHaveLength(1);
    expect(correctionHighShare.gateRandomCalls).toBe(1);
    const supplementHighShare = await runCase('supplement', 0.3, true);
    expect(supplementHighShare.sends).toHaveLength(0);
  });

  it('5) default-off session keeps legacy independent post-response intent sampling', async () => {
    const priorQuestion = makeMessage({
      messageId: 'legacy-q',
      groupId: 'g-script',
      platform: 'sim',
      sender: { userId: 'u-alice', nickname: 'Alice' },
      timestamp: BASE_TIME - 5_000,
      segments: [{ type: 'text', text: '周末聚会几号呀？' }],
    });
    const trigger = makeMessage({
      messageId: 'legacy-answer',
      groupId: 'g-script',
      platform: 'sim',
      sender: { userId: 'u-bob', nickname: 'Bob' },
      timestamp: BASE_TIME - 1_000,
      segments: [{ type: 'text', text: '周六晚上七点' }],
    });
    const legacyBehavior = makeBehavior({
      tiers: {
        quiet: { allowNonMention: true, baseProbability: 0.015, debounceMs: 0, maxCoalesceMs: 0 },
        normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        lively: { allowNonMention: true, baseProbability: 0.28, debounceMs: 0, maxCoalesceMs: 0 },
      },
    });
    expect(legacyBehavior.personaParticipation.enabled).toBe(false);

    const result = await runSyntheticSession({
      behavior: legacyBehavior,
      interests: TECH_PERSONA.interests,
      priorMessages: [priorQuestion],
      trigger,
      onRespond: () => sendResult('agreement'),
      gateRandomValues: [0.99],
      sessionRandomValues: [0.5],
    });
    expect(result.gateRandomCalls).toBe(0);
    expect(result.sessionRandomCalls).toBe(1);
    expect(result.sends).toHaveLength(0);
    const dropLog = result.logs.find(
      (entry) =>
        entry.kind === 'gate_decision' && entry.data?.['reason'] === 'intent_retention_dropped',
    );
    expect(dropLog).toBeDefined();
    expect(dropLog?.data?.['sampling']).toBeUndefined();
  });
});
