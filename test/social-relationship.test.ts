import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  ConfigValidationError,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  DEFAULT_SOCIAL_RELATIONSHIPS,
  loadConfig,
  SocialRelationshipsSchema,
  type BehaviorConfig,
  type SocialRelationshipsConfig,
} from '../src/config/index.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage, OutgoingMessage } from '../src/core/events.js';
import { SpeakGate } from '../src/core/gate.js';
import { DEFAULT_PERSONA, type Persona } from '../src/core/persona.js';
import { Responder, buildResponderPrompts } from '../src/core/responder.js';
import { SendScheduler } from '../src/core/send.js';
import { GroupSession, type SessionLogEntry } from '../src/core/session.js';
import {
  SocialRelationshipService,
  computeEffectiveFamiliarity,
  familiarityTierForScore,
  type RelationshipDirective,
} from '../src/core/social-relationship.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import {
  DEFAULT_MIGRATIONS,
  SqliteStore,
  readUserVersion,
  runMigrations,
  type MemberRelationshipRecord,
} from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const GROUP_ID = 'g1';
const WEEK_MS = 604_800_000;

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'sim',
    groupId: GROUP_ID,
    sender: { userId: 'u-a', nickname: '甲' },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text: '你好' }],
    isSelf: false,
    ...overrides,
  };
}

function makeRelationshipConfig(
  overrides: Partial<SocialRelationshipsConfig> = {},
): SocialRelationshipsConfig {
  return { ...DEFAULT_SOCIAL_RELATIONSHIPS, ...overrides };
}

function makeService(
  store: SqliteStore,
  clock: ManualClock,
  overrides: Partial<SocialRelationshipsConfig> = {},
): SocialRelationshipService {
  return new SocialRelationshipService({
    config: makeRelationshipConfig({ enabled: true, ...overrides }),
    store,
    clock,
    selfUserId: 'sim-bot',
    knownBotIds: ['known-bot'],
  });
}

function makeBehavior(
  overrides: { readonly socialRelationships?: Partial<SocialRelationshipsConfig> } = {},
): BehaviorConfig {
  const base = createDefaultBehaviorConfig();
  return {
    ...base,
    aliases: ['小橘'],
    mentionDebounceMs: 0,
    cooldownMs: 0,
    maxBotMessagesPerMinute: 50,
    socialRelationships: {
      ...base.socialRelationships,
      ...overrides.socialRelationships,
    },
    tiers: {
      ...base.tiers,
      normal: {
        ...base.tiers.normal,
        allowNonMention: true,
        baseProbability: 1,
        debounceMs: 0,
        maxCoalesceMs: 0,
      },
    },
  };
}

function makePersonaWithInterests(): Persona {
  return {
    ...DEFAULT_PERSONA,
    name: 'iR1s',
    interests: [{ label: '编程', keywords: ['TypeScript', '代码'] }],
  };
}

class FakeLlmClient implements LlmClient {
  public readonly provider = 'fake-provider';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-model';
  public readonly requests: LlmChatRequest[] = [];

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve({
      text: '',
      toolCalls: [
        {
          id: `call_send_${this.requests.length}`,
          name: 'send_messages',
          arguments: { messages: [{ text: `收到啦${this.requests.length}` }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    });
  }
}

function requireRequest(client: FakeLlmClient, index: number): LlmChatRequest {
  const request = client.requests[index];
  if (request === undefined) {
    throw new Error(`expected LLM request #${index}`);
  }
  return request;
}

function requestUserText(request: LlmChatRequest): string {
  return request.messages
    .map((message) => {
      const content = message.content;
      if (content === undefined) {
        return '';
      }
      return typeof content === 'string'
        ? content
        : content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    })
    .join('\n');
}

function buildRelationshipPrompts(
  overrides: Partial<Parameters<typeof buildResponderPrompts>[0]> = {},
): ReturnType<typeof buildResponderPrompts> {
  const trigger = makeMessage({ messageId: 'trigger-1' });
  return buildResponderPrompts({
    persona: DEFAULT_PERSONA,
    groupRules: '保持简短',
    protocolMode: 'tools',
    maxMessages: 4,
    maxMessageChars: 200,
    triggerMessage: trigger,
    isDirectMention: true,
    allowedAtParticipants: [],
    ...overrides,
  });
}

async function createHarness(options: {
  readonly socialRelationships: Partial<SocialRelationshipsConfig>;
  readonly includeField?: boolean;
}) {
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const defaults = createDefaultBehaviorConfig();
  const behavior: BehaviorConfig = {
    ...makeBehavior({ socialRelationships: options.socialRelationships }),
    socialRelationships:
      options.includeField === false
        ? defaults.socialRelationships
        : {
            ...defaults.socialRelationships,
            ...options.socialRelationships,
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
  const sentMessages: OutgoingMessage[] = [];
  const logs: SessionLogEntry[] = [];
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: 'sim-bot',
    botNickname: '小橘',
    enableStdin: false,
    output: () => undefined,
    clock,
    onSend: (_groupId, message) => {
      sentMessages.push(message);
      return 'confirm';
    },
  });
  await adapter.start();
  const budgetLedger = new BudgetLedger({
    config: createDefaultBudgetConfig(),
    store,
    clock,
  });
  const llmClient = new FakeLlmClient();
  const responder = new Responder({
    llmClient,
    protocolMode: 'tools',
    budgetLedger,
    clock,
    maxMessages: behavior.maxReplyMessages,
    maxMessageChars: behavior.maxReplyChars,
  });
  const speakGate = new SpeakGate({
    selfUserId: 'sim-bot',
    behavior,
    personaAliases: ['小橘'],
    allowedGroups: [GROUP_ID],
    store,
    clock,
    random: () => 0,
  });
  const sendScheduler = new SendScheduler({
    adapter,
    config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
    clock,
  });
  const socialRelationshipService = behavior.socialRelationships.enabled
    ? new SocialRelationshipService({
        config: behavior.socialRelationships,
        store,
        clock,
        selfUserId: 'sim-bot',
        knownBotIds: behavior.knownBotIds,
      })
    : undefined;
  const session = new GroupSession({
    platform: 'sim',
    groupId: GROUP_ID,
    selfUserId: 'sim-bot',
    botNickname: '小橘',
    persona: makePersonaWithInterests(),
    store,
    speakGate,
    responder,
    sendScheduler,
    budgetLedger,
    ...(socialRelationshipService !== undefined ? { socialRelationshipService } : {}),
    behavior,
    humanize,
    clock,
    random: () => 0,
    onLog: (entry) => logs.push(entry),
  });

  const waitForTurnCount = async (count: number): Promise<void> => {
    for (let attempt = 0; attempt < 300; attempt += 1) {
      if (logs.filter((entry) => entry.kind === 'turn_finished').length >= count) {
        return;
      }
      await clock.flush(8);
      await clock.advanceBy(1);
    }
    throw new Error('expected session turn was not completed');
  };

  const send = async (message: ChatMessage): Promise<void> => {
    await session.handleEvent({ type: 'message.created', message });
  };

  return {
    clock,
    store,
    behavior,
    llmClient,
    speakGate,
    session,
    sentMessages,
    logs,
    waitForTurnCount,
    send,
    cleanup: async (): Promise<void> => {
      await session.stop();
      sendScheduler.stop();
      await adapter.stop();
      await store.close();
    },
  };
}

describe('M9-5 socialRelationships configuration', () => {
  it('defaults to disabled and loads a minimal llm-only config unchanged', () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-social-config-'));
    try {
      const configPath = path.join(tempDir, 'minimal.yaml');
      writeFileSync(
        configPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-minimal-social-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath, env: {}, platform: 'linux' });
      expect(loaded.config.behavior.socialRelationships).toEqual(DEFAULT_SOCIAL_RELATIONSHIPS);
      expect(loaded.config.behavior.socialRelationships.enabled).toBe(false);

      const built = createAppConfigWithDefaults({
        llm: {
          providers: [
            {
              name: 'only',
              kind: 'openai',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-minimal-social-5678',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'only', model: 'chat-model' },
            vision: { provider: 'only', model: 'vision-model' },
          },
        },
      });
      expect(built.behavior.socialRelationships).toEqual(DEFAULT_SOCIAL_RELATIONSHIPS);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects out-of-range values and closeThreshold below familiarThreshold', () => {
    expect(SocialRelationshipsSchema.safeParse({}).success).toBe(true);
    expect(SocialRelationshipsSchema.safeParse({ closeThreshold: 0.3 }).success).toBe(false);
    expect(SocialRelationshipsSchema.safeParse({ closeThreshold: 1.01 }).success).toBe(false);
    expect(SocialRelationshipsSchema.safeParse({ familiarThreshold: 0.04 }).success).toBe(false);
    expect(SocialRelationshipsSchema.safeParse({ familiarThreshold: 0.96 }).success).toBe(false);
    expect(SocialRelationshipsSchema.safeParse({ decayHalfLifeMs: 59_999 }).success).toBe(false);
    expect(SocialRelationshipsSchema.safeParse({ decayHalfLifeMs: 60_000 }).success).toBe(true);

    const invalid = SocialRelationshipsSchema.safeParse({
      familiarThreshold: 0.8,
      closeThreshold: 0.5,
    });
    expect(invalid.success).toBe(false);
    if (!invalid.success) {
      expect(invalid.error.issues[0]?.message).toContain('familiarThreshold');
    }

    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-social-invalid-'));
    try {
      const configPath = path.join(tempDir, 'bad-social.yaml');
      writeFileSync(
        configPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-bad-social-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          'behavior:',
          '  socialRelationships:',
          '    enabled: true',
          '    familiarThreshold: 0.8',
          '    closeThreshold: 0.4',
        ].join('\n'),
        'utf8',
      );
      expect(() => loadConfig({ configPath, env: {}, platform: 'linux' })).toThrowError(
        ConfigValidationError,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('member_relationships storage (schema v20)', () => {
  it('migrates v18 to v20 and enforces CRUD validation, clamping, and scoping', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-social-v19-'));
    try {
      const dbPath = path.join(tempDir, 'v18.sqlite');
      const raw = new DatabaseSync(dbPath);
      const result = runMigrations(
        raw,
        DEFAULT_MIGRATIONS.filter((migration) => migration.version <= 18),
      );
      expect(result.currentVersion).toBe(18);
      raw.close();

      const store = await SqliteStore.open({ path: dbPath });
      try {
        const written = await store.upsertMemberRelationship({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-a',
          familiarityScore: 1.5,
          inboundInteractionCount: 2,
          outboundInteractionCount: 1,
          sharedTopicsCount: 1,
          lastInteractionAt: BASE_TIME,
          updatedAt: BASE_TIME,
        });
        expect(written.familiarityScore).toBe(1);
        expect(
          await store.getMemberRelationship({
            platform: 'sim',
            groupId: GROUP_ID,
            userId: 'u-a',
          }),
        ).toEqual(written);

        const clampedLow = await store.upsertMemberRelationship({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-b',
          familiarityScore: -0.5,
          inboundInteractionCount: 0,
          outboundInteractionCount: 0,
          sharedTopicsCount: 0,
          lastInteractionAt: BASE_TIME,
          updatedAt: BASE_TIME,
        });
        expect(clampedLow.familiarityScore).toBe(0);

        await store.upsertMemberRelationship({
          platform: 'qqbot',
          groupId: GROUP_ID,
          userId: 'u-a',
          familiarityScore: 0.4,
          inboundInteractionCount: 1,
          outboundInteractionCount: 1,
          sharedTopicsCount: 0,
          lastInteractionAt: BASE_TIME,
          updatedAt: BASE_TIME,
        });
        expect(
          await store.getMemberRelationship({
            platform: 'qqbot',
            groupId: GROUP_ID,
            userId: 'u-a',
          }),
        ).not.toBeNull();
        expect(
          await store.getMemberRelationship({
            platform: 'sim',
            groupId: 'g2',
            userId: 'u-a',
          }),
        ).toBeNull();

        const listed = await store.listMemberRelationships({
          platform: 'sim',
          groupId: GROUP_ID,
        });
        expect(listed.map((row) => row.userId).sort()).toEqual(['u-a', 'u-b']);
        expect(
          await store.listMemberRelationships({
            platform: 'sim',
            groupId: GROUP_ID,
            userIds: ['u-b'],
          }),
        ).toHaveLength(1);
        expect(
          await store.listMemberRelationships({
            platform: 'sim',
            groupId: GROUP_ID,
            userIds: [],
          }),
        ).toEqual([]);

        await expect(
          store.upsertMemberRelationship({
            platform: 'sim',
            groupId: '',
            userId: 'u-a',
            familiarityScore: 0.2,
            inboundInteractionCount: 0,
            outboundInteractionCount: 0,
            sharedTopicsCount: 0,
            lastInteractionAt: BASE_TIME,
            updatedAt: BASE_TIME,
          }),
        ).rejects.toThrow();
        await expect(
          store.upsertMemberRelationship({
            platform: 'sim',
            groupId: GROUP_ID,
            userId: 'u-a',
            familiarityScore: Number.NaN,
            inboundInteractionCount: 0,
            outboundInteractionCount: 0,
            sharedTopicsCount: 0,
            lastInteractionAt: BASE_TIME,
            updatedAt: BASE_TIME,
          }),
        ).rejects.toThrow();
        await expect(
          store.upsertMemberRelationship({
            platform: 'sim',
            groupId: GROUP_ID,
            userId: 'u-a',
            familiarityScore: 0.2,
            inboundInteractionCount: -1,
            outboundInteractionCount: 0,
            sharedTopicsCount: 0,
            lastInteractionAt: BASE_TIME,
            updatedAt: BASE_TIME,
          }),
        ).rejects.toThrow();

        expect(
          await store.deleteMemberRelationship({
            platform: 'sim',
            groupId: GROUP_ID,
            userId: 'u-b',
          }),
        ).toBe(true);
        expect(
          await store.deleteMemberRelationship({
            platform: 'sim',
            groupId: GROUP_ID,
            userId: 'u-b',
          }),
        ).toBe(false);
      } finally {
        await store.close();
      }

      const verify = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(readUserVersion(verify)).toBe(20);
        const table = verify
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member_relationships'",
          )
          .get();
        expect(table).toBeDefined();
      } finally {
        verify.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('cleans relationships on forgetMemberMemory, clearGroupMemory, and pruneExpiredMemberNotes', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(BASE_TIME);
    try {
      const service = makeService(store, clock);
      await service.recordHumanToBotInteraction({
        platform: 'sim',
        groupId: 'g1',
        userId: 'u-a',
        directInteraction: true,
        nowMs: BASE_TIME,
      });
      await service.recordHumanToBotInteraction({
        platform: 'sim',
        groupId: 'g1',
        userId: 'u-b',
        directInteraction: true,
        nowMs: BASE_TIME,
      });
      await service.recordHumanToBotInteraction({
        platform: 'sim',
        groupId: 'g2',
        userId: 'u-a',
        directInteraction: true,
        nowMs: BASE_TIME,
      });

      await store.forgetMemberMemory({
        platform: 'sim',
        groupId: 'g1',
        userId: 'u-a',
      });
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: 'g1',
          userId: 'u-a',
        }),
      ).toBeNull();
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: 'g2',
          userId: 'u-a',
        }),
      ).not.toBeNull();
      expect(
        await store.isMemoryOptedOut({
          platform: 'sim',
          groupId: 'g1',
          userId: 'u-a',
        }),
      ).toBe(true);
      expect(
        await service.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: 'g1',
          userId: 'u-a',
          directInteraction: true,
          nowMs: clock.now(),
        }),
      ).toBeNull();
      expect(
        await service.getRelationshipDirective({
          platform: 'sim',
          groupId: 'g1',
          userId: 'u-a',
          nowMs: clock.now(),
        }),
      ).toBeUndefined();
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: 'g1',
          userId: 'u-a',
        }),
      ).toBeNull();

      await store.clearGroupMemory({ platform: 'sim', groupId: 'g1', clearedAt: BASE_TIME });
      expect(await store.listMemberRelationships({ platform: 'sim', groupId: 'g1' })).toEqual([]);
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: 'g2',
          userId: 'u-a',
        }),
      ).not.toBeNull();

      // pruneExpiredMemberNotes removes stale rows unless the member spoke since the cutoff.
      const cutoff = BASE_TIME + 10_000;
      await store.upsertMemberRelationship({
        platform: 'sim',
        groupId: 'g3',
        userId: 'u-old',
        familiarityScore: 0.5,
        inboundInteractionCount: 1,
        outboundInteractionCount: 1,
        sharedTopicsCount: 0,
        lastInteractionAt: BASE_TIME,
        updatedAt: BASE_TIME,
      });
      await store.upsertMemberRelationship({
        platform: 'sim',
        groupId: 'g3',
        userId: 'u-active',
        familiarityScore: 0.5,
        inboundInteractionCount: 1,
        outboundInteractionCount: 1,
        sharedTopicsCount: 0,
        lastInteractionAt: BASE_TIME,
        updatedAt: BASE_TIME,
      });
      await store.insertMessage(
        makeMessage({
          messageId: 'm-active',
          groupId: 'g3',
          sender: { userId: 'u-active', nickname: '活跃' },
          timestamp: cutoff + 1_000,
        }),
      );
      await store.pruneExpiredMemberNotes(cutoff);
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: 'g3',
          userId: 'u-old',
        }),
      ).toBeNull();
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: 'g3',
          userId: 'u-active',
        }),
      ).not.toBeNull();
    } finally {
      await store.close();
    }
  });
});

describe('SocialRelationshipService scoring and decay', () => {
  it('raises bidirectional shared-topic interactions to close and isolates groups/platforms', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(BASE_TIME);
    try {
      const service = makeService(store, clock);
      for (let round = 0; round < 3; round += 1) {
        await service.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-a',
          directInteraction: true,
          sharedTopicMatched: true,
          nowMs: clock.now(),
        });
        await service.recordBotToHumanInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          targetUserId: 'u-a',
          sharedTopicMatched: true,
          countSharedTopic: false,
          nowMs: clock.now(),
        });
      }
      const record = await store.getMemberRelationship({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: 'u-a',
      });
      expect(record).not.toBeNull();
      expect(record?.familiarityScore).toBeGreaterThanOrEqual(0.7);
      expect(record?.inboundInteractionCount).toBe(3);
      expect(record?.outboundInteractionCount).toBe(3);
      expect(record?.sharedTopicsCount).toBe(3);

      const directive = await service.getRelationshipDirective({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: 'u-a',
        nowMs: clock.now(),
      });
      expect(directive).toEqual({ tier: 'close', sharedTopicsCount: 3 });

      expect(
        await service.getRelationshipDirective({
          platform: 'sim',
          groupId: 'g2',
          userId: 'u-a',
          nowMs: clock.now(),
        }),
      ).toBeUndefined();
      expect(
        await service.getRelationshipDirective({
          platform: 'qqbot',
          groupId: GROUP_ID,
          userId: 'u-a',
          nowMs: clock.now(),
        }),
      ).toBeUndefined();

      // B only exchanged one outbound reply: remains a stranger.
      await service.recordHumanToBotInteraction({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: 'u-b',
        weakInteraction: true,
        nowMs: clock.now(),
      });
      expect(
        await service.getRelationshipDirective({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-b',
          nowMs: clock.now(),
        }),
      ).toBeUndefined();
      expect(
        await service.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-plain',
          nowMs: clock.now(),
        }),
      ).toBeNull();
      expect(
        await service.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'sim-bot',
          directInteraction: true,
          nowMs: clock.now(),
        }),
      ).toBeNull();
      expect(
        await service.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'known-bot',
          directInteraction: true,
          nowMs: clock.now(),
        }),
      ).toBeNull();
    } finally {
      await store.close();
    }
  });

  it('decays effective familiarity back below the familiar threshold after weeks of silence', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(BASE_TIME);
    try {
      const service = makeService(store, clock);
      for (let round = 0; round < 2; round += 1) {
        await service.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-a',
          directInteraction: true,
          sharedTopicMatched: true,
          nowMs: clock.now(),
        });
        await service.recordBotToHumanInteraction({
          platform: 'sim',
          groupId: GROUP_ID,
          targetUserId: 'u-a',
          sharedTopicMatched: true,
          countSharedTopic: false,
          nowMs: clock.now(),
        });
      }
      expect(
        await service.getRelationshipDirective({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-a',
          nowMs: clock.now(),
        }),
      ).toMatchObject({ tier: 'familiar' });

      await clock.advanceBy(WEEK_MS * 2);
      const record = await store.getMemberRelationship({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: 'u-a',
      });
      expect(record).not.toBeNull();
      expect(
        service.effectiveFamiliarity(record as MemberRelationshipRecord, clock.now()),
      ).toBeLessThan(0.35);
      expect(
        await service.getRelationshipDirective({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-a',
          nowMs: clock.now(),
        }),
      ).toBeUndefined();

      expect(computeEffectiveFamiliarity(0.8, BASE_TIME, BASE_TIME + WEEK_MS, WEEK_MS)).toBeCloseTo(
        0.4,
        6,
      );
      expect(computeEffectiveFamiliarity(0.8, BASE_TIME, BASE_TIME + WEEK_MS * 30, WEEK_MS)).toBe(
        0,
      );
      expect(familiarityTierForScore(0.35, { familiarThreshold: 0.35, closeThreshold: 0.7 })).toBe(
        'familiar',
      );
      expect(familiarityTierForScore(0.7, { familiarThreshold: 0.35, closeThreshold: 0.7 })).toBe(
        'close',
      );
      expect(familiarityTierForScore(0.34, { familiarThreshold: 0.35, closeThreshold: 0.7 })).toBe(
        'stranger',
      );
    } finally {
      await store.close();
    }
  });
});

describe('Responder relationship directive', () => {
  it('maps fixed tiers to fixed Chinese prompts and drops invalid directives', () => {
    const baseline = buildRelationshipPrompts();
    expect(buildRelationshipPrompts({ relationshipDirective: undefined })).toEqual(baseline);

    const familiar = buildRelationshipPrompts({
      relationshipDirective: { tier: 'familiar', sharedTopicsCount: 1 },
    });
    expect(familiar.metadataBlock).toContain(
      '关系提示: 触发消息发送者与你有过多次互动（较熟悉）：称呼可自然亲近，保持礼貌分寸与适度轻松感',
    );
    expect(familiar.metadataBlock).not.toContain('可自然接住共同兴趣话题');
    expect(familiar.systemPrompt).toBe(baseline.systemPrompt);

    const familiarShared = buildRelationshipPrompts({
      relationshipDirective: { tier: 'familiar', sharedTopicsCount: 2 },
    });
    expect(familiarShared.metadataBlock).toContain(
      '关系提示: 触发消息发送者与你有过多次互动（较熟悉）：称呼可自然亲近，保持礼貌分寸与适度轻松感，可自然接住共同兴趣话题',
    );

    const close = buildRelationshipPrompts({
      relationshipDirective: { tier: 'close', sharedTopicsCount: 3 },
    });
    expect(close.metadataBlock).toContain(
      '关系提示: 触发消息发送者是经常双向互动的熟友：语气可熟稔松弛、称呼自然，可适度接梗或轻度善意调侃，但严守分寸不冒犯，可自然接住共同兴趣话题',
    );

    const invalidTier = buildRelationshipPrompts({
      relationshipDirective: {
        tier: 'admin',
        sharedTopicsCount: 2,
      } as unknown as RelationshipDirective,
    });
    expect(invalidTier).toEqual(baseline);
  });

  it('keeps baseline prompts byte-identical when the directive is absent', () => {
    const without = buildRelationshipPrompts();
    const explicitUndefined = buildRelationshipPrompts({ relationshipDirective: undefined });
    expect(without).toEqual(explicitUndefined);
    expect(without.metadataBlock).not.toContain('关系提示:');
  });
});

describe('GroupSession social relationship wiring', () => {
  it('builds a close relationship for A but treats B as a stranger in prompts', async () => {
    const harness = await createHarness({
      socialRelationships: { enabled: true },
    });
    try {
      const { clock, store, llmClient, sentMessages, session, waitForTurnCount, send } = harness;
      let turnCount = 0;
      for (let round = 0; round < 3; round += 1) {
        turnCount += 1;
        await send(
          makeMessage({
            messageId: `a-direct-${round}`,
            sender: { userId: 'u-a', nickname: '甲' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'sim-bot' },
              { type: 'text', text: ` TypeScript 这段代码怎么写${round}` },
            ],
          }),
        );
        await waitForTurnCount(turnCount);
      }

      const rowA = await store.getMemberRelationship({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: 'u-a',
      });
      expect(rowA?.familiarityScore).toBeGreaterThanOrEqual(0.7);
      expect(rowA?.sharedTopicsCount).toBe(3);

      // Fourth direct interaction to A: prompt must include the fixed close + shared-topic hint.
      turnCount += 1;
      await send(
        makeMessage({
          messageId: 'a-direct-3',
          sender: { userId: 'u-a', nickname: '甲' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'sim-bot' },
            { type: 'text', text: ' TypeScript 再问一个代码问题' },
          ],
        }),
      );
      await waitForTurnCount(turnCount);
      const requestForA = llmClient.requests
        .map((request) => requestUserText(request))
        .filter((text) => text.includes('发送者 userId=u-a'))
        .at(-1);
      expect(requestForA).toContain(
        '关系提示: 触发消息发送者是经常双向互动的熟友：语气可熟稔松弛、称呼自然，可适度接梗或轻度善意调侃，但严守分寸不冒犯，可自然接住共同兴趣话题',
      );

      // B sends plain messages (no @, alias or interest keyword): no relationship hint line.
      turnCount += 1;
      await send(
        makeMessage({
          messageId: 'b-plain-1',
          sender: { userId: 'u-b', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '今天天气不错' }],
        }),
      );
      await waitForTurnCount(turnCount);
      const requestForB = llmClient.requests
        .map((request) => requestUserText(request))
        .filter((text) => text.includes('发送者 userId=u-b'))
        .at(-1);
      expect(requestForB).not.toContain('关系提示:');
      expect(requestForB).toContain('回复提示:');

      const rowB = await store.getMemberRelationship({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: 'u-b',
      });
      expect(rowB?.familiarityScore).toBeLessThan(0.35);
      expect(
        harness.speakGate.getMoodTracker().evaluateMoodAdjustment('sim', GROUP_ID, clock.now()),
      ).toMatchObject({ enabled: false });

      // /new only resets short-term session state and keeps persisted relationships.
      const resetResult = await session.resetShortTermSession({
        resetMessageId: 'reset-rel-1',
        updatedAt: clock.now(),
      });
      expect(resetResult.advanced).toBe(true);
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: 'u-a',
        }),
      ).not.toBeNull();
      expect(sentMessages.length).toBeGreaterThanOrEqual(5);
    } finally {
      await harness.cleanup();
    }
  });

  it('leaves prompts and storage untouched when relations are disabled', async () => {
    const disabledHarness = await createHarness({
      socialRelationships: { enabled: false },
    });
    const defaultHarness = await createHarness({ socialRelationships: {}, includeField: false });
    try {
      const trigger = makeMessage({
        messageId: 'm-disabled-rel',
        sender: { userId: 'u-a', nickname: '甲' },
        timestamp: BASE_TIME,
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: ' TypeScript 这段代码怎么写' },
        ],
      });
      await disabledHarness.send(trigger);
      await disabledHarness.waitForTurnCount(1);
      await defaultHarness.send(makeMessage({ ...trigger }));
      await defaultHarness.waitForTurnCount(1);

      const disabledRequest = requireRequest(disabledHarness.llmClient, 0);
      const defaultRequest = requireRequest(defaultHarness.llmClient, 0);
      expect(disabledRequest.system).toBe(defaultRequest.system);
      expect(requestUserText(disabledRequest)).toBe(requestUserText(defaultRequest));
      expect(requestUserText(disabledRequest)).not.toContain('关系提示:');

      expect(
        await disabledHarness.store.listMemberRelationships({
          platform: 'sim',
          groupId: GROUP_ID,
        }),
      ).toEqual([]);
      expect(
        await defaultHarness.store.listMemberRelationships({
          platform: 'sim',
          groupId: GROUP_ID,
        }),
      ).toEqual([]);
    } finally {
      await disabledHarness.cleanup();
      await defaultHarness.cleanup();
    }
  });
});
