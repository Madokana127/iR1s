import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  BehaviorConfigSchema,
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_SEMANTIC_RETRIEVAL,
  createAppConfigWithDefaults,
  type LlmProviderConfig,
  type SemanticRetrievalConfig,
} from '../src/config/index.js';
import type { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage } from '../src/core/events.js';
import { SpeakGate } from '../src/core/gate.js';
import {
  LlmError,
  OpenAiEmbeddingClient,
  createEmbeddingClientForSlot,
  type EmbeddingClient,
  type EmbeddingRequest,
  type EmbeddingResponse,
  type LlmClient,
} from '../src/llm/index.js';
import {
  MemoryService,
  SEMANTIC_TOPIC_RECALL_HEADER,
  SemanticRetrievalService,
  type MemoryInjectionNote,
} from '../src/memory/index.js';
import { SqliteStore } from '../src/store/index.js';

const TEST_PROVIDER: LlmProviderConfig = {
  name: 'test-openai',
  kind: 'openai',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test-1234',
  apiKeySource: 'config',
};

class FakeEmbeddingClient implements EmbeddingClient {
  public readonly provider = 'fake-embedding-provider';
  public readonly kind = 'openai' as const;
  public readonly model: string;
  public readonly requests: EmbeddingRequest[] = [];
  private readonly handler: (inputs: string[]) => number[][] | Promise<number[][]>;

  constructor(
    handler: (inputs: string[]) => number[][] | Promise<number[][]>,
    model = 'fake-embed',
  ) {
    this.handler = handler;
    this.model = model;
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    this.requests.push(request);
    const inputs = typeof request.input === 'string' ? [request.input] : [...request.input];
    return { embeddings: await this.handler(inputs) };
  }
}

function mapEmbeddingClient(
  vectors: Readonly<Record<string, readonly number[]>>,
  model = 'fake-embed',
): FakeEmbeddingClient {
  return new FakeEmbeddingClient(
    (inputs) =>
      inputs.map((input) => {
        const vector = vectors[input];
        if (vector === undefined) {
          throw new Error(`Unexpected embedding input: ${input}`);
        }
        return [...vector];
      }),
    model,
  );
}

function testConfig(
  overrides: Partial<SemanticRetrievalConfig> = {},
): ReturnType<typeof createAppConfigWithDefaults> {
  return createAppConfigWithDefaults({
    llm: {
      providers: [TEST_PROVIDER],
      slots: {
        chat: { provider: TEST_PROVIDER.name, model: 'chat-model' },
        vision: { provider: TEST_PROVIDER.name, model: 'vision-model' },
        embedding: { provider: TEST_PROVIDER.name, model: 'text-embedding-3-small' },
      },
    },
    behavior: { semanticRetrieval: overrides },
  });
}

function config(overrides: Partial<SemanticRetrievalConfig> = {}): SemanticRetrievalConfig {
  return { ...DEFAULT_SEMANTIC_RETRIEVAL, ...overrides };
}

describe('behavior.semanticRetrieval configuration', () => {
  it('defaults every switch off and validates topK/minSimilarity bounds', () => {
    expect(DEFAULT_BEHAVIOR_CONFIG.semanticRetrieval).toEqual(DEFAULT_SEMANTIC_RETRIEVAL);
    expect(DEFAULT_SEMANTIC_RETRIEVAL).toEqual({
      enabled: false,
      topicRecall: false,
      memoryRecall: false,
      interestMatching: false,
      topK: 5,
      minSimilarity: 0.35,
    });

    const minimal = testConfig();
    expect(minimal.behavior.semanticRetrieval).toEqual(DEFAULT_SEMANTIC_RETRIEVAL);

    const parsed = BehaviorConfigSchema.parse({
      semanticRetrieval: { enabled: true, topicRecall: true, topK: 3, minSimilarity: 0.6 },
    });
    expect(parsed.semanticRetrieval).toEqual({
      enabled: true,
      topicRecall: true,
      memoryRecall: false,
      interestMatching: false,
      topK: 3,
      minSimilarity: 0.6,
    });

    expect(() => BehaviorConfigSchema.parse({ semanticRetrieval: { topK: 0 } })).toThrow();
    expect(() => BehaviorConfigSchema.parse({ semanticRetrieval: { topK: 51 } })).toThrow();
    expect(() =>
      BehaviorConfigSchema.parse({ semanticRetrieval: { minSimilarity: 1.1 } }),
    ).toThrow();
    expect(() =>
      BehaviorConfigSchema.parse({ semanticRetrieval: { minSimilarity: -1.1 } }),
    ).toThrow();
  });

  it('merges partial semanticRetrieval overrides in createAppConfigWithDefaults', () => {
    const merged = testConfig({ enabled: true, memoryRecall: true, topK: 2 });
    expect(merged.behavior.semanticRetrieval).toEqual({
      enabled: true,
      topicRecall: false,
      memoryRecall: true,
      interestMatching: false,
      topK: 2,
      minSimilarity: 0.35,
    });
  });
});

describe('SqliteStore.searchEmbeddings cosine ranking', () => {
  it('ranks scoped embeddings by cosine similarity, respects filters and topK, and skips invalid rows', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const seed = async (
        content: string,
        vector: number[],
        scope: { platform?: 'sim' | 'qqbot'; groupId?: string; model?: string | null } = {},
      ) =>
        store.upsertEmbedding({
          platform: scope.platform ?? 'sim',
          groupId: scope.groupId ?? 'g1',
          content,
          vector: new Float32Array(vector),
          model: scope.model === undefined ? 'fake-embed' : scope.model,
        });

      await seed('猫', [1, 0, 0]);
      await seed('狗', [0.8, 0.6, 0]);
      await seed('数学', [0, 1, 0]);
      await seed('反向', [-1, 0, 0]);
      await seed('零向量', [0, 0, 0]);
      await seed('维度不同', [1, 0]);
      await seed('别群', [1, 0, 0], { groupId: 'g2' });
      await seed('别平台', [1, 0, 0], { platform: 'qqbot' });
      await seed('别模型', [0.6, 0.8, 0], { model: 'other-model' });

      const query = new Float32Array([1, 0, 0]);
      const topTwo = await store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: query,
        limit: 2,
        model: 'fake-embed',
      });
      expect(topTwo.map((record) => record.content)).toEqual(['猫', '狗']);
      expect(topTwo.every((record) => record.platform === 'sim' && record.groupId === 'g1')).toBe(
        true,
      );

      const highThreshold = await store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: query,
        minSimilarity: 0.99,
        model: 'fake-embed',
      });
      expect(highThreshold.map((record) => record.content)).toEqual(['猫']);

      const nonNegative = await store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: query,
        limit: 10,
        minSimilarity: 0,
        model: 'fake-embed',
      });
      expect(nonNegative.map((record) => record.content)).toEqual(['猫', '狗', '数学']);

      const unfiltered = await store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: query,
        limit: 3,
      });
      expect(unfiltered.map((record) => record.content)).toEqual(['猫', '狗', '别模型']);

      // I6: model: null filters to rows with NULL model; undefined disables filtering.
      await seed('无模型', [0, 0, 1], { model: null });
      const nullModelOnly = await store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: query,
        limit: 10,
        minSimilarity: -1,
        model: null,
      });
      expect(nullModelOnly.map((record) => record.content)).toEqual(['无模型']);
      expect(nullModelOnly[0]?.model).toBeNull();
      const allModels = await store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: query,
        limit: 20,
        minSimilarity: -1,
      });
      expect(allModels.map((record) => record.content)).toContain('无模型');

      expect(
        await store.searchEmbeddings({
          platform: 'sim',
          groupId: 'g1',
          queryVector: query,
          limit: 0,
        }),
      ).toEqual([]);
      expect(
        await store.searchEmbeddings({
          platform: 'sim',
          groupId: 'missing',
          queryVector: query,
        }),
      ).toEqual([]);
      expect(
        await store.searchEmbeddings({
          platform: 'sim',
          groupId: 'g1',
          queryVector: new Float32Array([0, 0, 0]),
        }),
      ).toEqual([]);

      await expect(
        store.searchEmbeddings({
          platform: 'sim',
          groupId: 'g1',
          queryVector: query,
          limit: -1,
        }),
      ).rejects.toThrow(/limit/);
      await expect(
        store.searchEmbeddings({
          platform: 'sim',
          groupId: 'g1',
          queryVector: query,
          minSimilarity: 1.5,
        }),
      ).rejects.toThrow(/minSimilarity/);
      await expect(
        store.searchEmbeddings({
          platform: 'sim',
          groupId: 'g1',
          queryVector: [1, 0, 0] as unknown as Float32Array,
        }),
      ).rejects.toThrow(/queryVector/);
    } finally {
      await store.close();
    }
    await expect(
      store.searchEmbeddings({
        platform: 'sim',
        groupId: 'g1',
        queryVector: new Float32Array([1, 0, 0]),
      }),
    ).rejects.toThrow('SqliteStore is already closed');
  });
});

describe('SemanticRetrievalService', () => {
  it('recalls topic content sorted by similarity without writing the query into embeddings', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g1',
        content: '昨天说要补考数学',
        vector: new Float32Array([1, 0, 0]),
        model: 'fake-embed',
      });
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g1',
        content: '周末一起吃火锅',
        vector: new Float32Array([0, 1, 0]),
        model: 'fake-embed',
      });
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g2',
        content: '别群的补考',
        vector: new Float32Array([1, 0, 0]),
        model: 'fake-embed',
      });

      const queryText = '最后一道大题没写完';
      const client = mapEmbeddingClient({ [queryText]: [0.9, 0.1, 0] });
      const service = new SemanticRetrievalService({
        config: config({ enabled: true, topicRecall: true, topK: 1, minSimilarity: 0.5 }),
        store,
        embeddingClient: client,
      });

      const block = await service.buildTopicRecallBlock({
        platform: 'sim',
        groupId: 'g1',
        queryText,
      });
      expect(block).toContain(SEMANTIC_TOPIC_RECALL_HEADER);
      expect(block).toContain('<untrusted_data>');
      expect(block).toContain('昨天说要补考数学');
      expect(block).not.toContain('周末一起吃火锅');
      expect(block).not.toContain('别群的补考');
      expect(client.requests).toHaveLength(1);
      expect(service.getMetrics()).toEqual({ embeddingCalls: 1, searchCalls: 1, fallbackCount: 0 });

      const queryHash = createHash('sha256').update(queryText, 'utf8').digest('hex');
      expect(
        await store.getEmbedding({
          platform: 'sim',
          groupId: 'g1',
          contentHash: queryHash,
        }),
      ).toBeNull();
    } finally {
      await store.close();
    }
  });

  it('skips the embedding model when disabled or when the feature switch is off', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const client = mapEmbeddingClient({ test: [1, 0] });
      const masterOff = new SemanticRetrievalService({
        config: config({
          enabled: false,
          topicRecall: true,
          memoryRecall: true,
          interestMatching: true,
        }),
        store,
        embeddingClient: client,
      });
      expect(
        await masterOff.buildTopicRecallBlock({
          platform: 'sim',
          groupId: 'g1',
          queryText: 'test',
        }),
      ).toBeUndefined();
      expect(
        await masterOff.recallMemoryNotes({
          platform: 'sim',
          groupId: 'g1',
          queryText: 'test',
          notes: [{ userId: 'u1', displayName: '甲', note: '喜欢猫' }],
        }),
      ).toBeNull();
      expect(
        await masterOff.matchInterests({
          messageText: 'test',
          interests: [{ label: '摄影', keywords: ['胶片'] }],
        }),
      ).toEqual([]);
      expect(client.requests).toHaveLength(0);

      const featureOff = new SemanticRetrievalService({
        config: config({
          enabled: true,
          topicRecall: false,
          memoryRecall: false,
          interestMatching: false,
        }),
        store,
        embeddingClient: client,
      });
      expect(
        await featureOff.buildTopicRecallBlock({
          platform: 'sim',
          groupId: 'g1',
          queryText: 'test',
        }),
      ).toBeUndefined();
      expect(
        await featureOff.indexContent({
          platform: 'sim',
          groupId: 'g1',
          content: 'test',
          feature: 'memoryRecall',
        }),
      ).toBe(false);
      expect(client.requests).toHaveLength(0);
      expect(featureOff.getMetrics().embeddingCalls).toBe(0);
    } finally {
      await store.close();
    }
  });

  it('recalls only matching participant notes and falls back to the baseline on missing client or error', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const notes: MemoryInjectionNote[] = [
        { userId: 'u1', displayName: '甲', note: '喜欢猫' },
        { userId: 'u2', displayName: '乙', note: '喜欢编程' },
      ];
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g1',
        content: '喜欢猫',
        vector: new Float32Array([1, 0, 0]),
        model: 'fake-embed',
      });
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g1',
        content: '喜欢编程',
        vector: new Float32Array([0, 1, 0]),
        model: 'fake-embed',
      });

      const client = mapEmbeddingClient({ 猫猫好可爱: [0.9, 0.1, 0] });
      const service = new SemanticRetrievalService({
        config: config({ enabled: true, memoryRecall: true, topK: 2, minSimilarity: 0.5 }),
        store,
        embeddingClient: client,
      });
      const selected = await service.recallMemoryNotes({
        platform: 'sim',
        groupId: 'g1',
        queryText: '猫猫好可爱',
        notes,
      });
      expect(selected).toEqual([notes[0]]);
      expect(client.requests).toHaveLength(1);

      const noClient = new SemanticRetrievalService({
        config: config({ enabled: true, memoryRecall: true }),
        store,
      });
      expect(
        await noClient.recallMemoryNotes({
          platform: 'sim',
          groupId: 'g1',
          queryText: '猫猫好可爱',
          notes,
        }),
      ).toBeNull();
      expect(noClient.getMetrics().fallbackCount).toBeGreaterThan(0);

      const failingClient = new FakeEmbeddingClient(() => {
        throw new Error('embedding timeout');
      });
      const failing = new SemanticRetrievalService({
        config: config({ enabled: true, memoryRecall: true, topicRecall: true }),
        store,
        embeddingClient: failingClient,
      });
      expect(
        await failing.recallMemoryNotes({
          platform: 'sim',
          groupId: 'g1',
          queryText: '猫猫好可爱',
          notes,
        }),
      ).toBeNull();
      expect(
        await failing.buildTopicRecallBlock({
          platform: 'sim',
          groupId: 'g1',
          queryText: '猫猫好可爱',
        }),
      ).toBeUndefined();
      expect(failing.getMetrics()).toEqual({ embeddingCalls: 2, searchCalls: 0, fallbackCount: 2 });
    } finally {
      await store.close();
    }
  });

  it('indexes content lazily, caches existing vectors, and skips work when disabled', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const client = mapEmbeddingClient({ 缓存测试: [1, 2, 3] });
      const service = new SemanticRetrievalService({
        config: config({ enabled: true, memoryRecall: true }),
        store,
        embeddingClient: client,
      });

      expect(
        await service.indexContent({
          platform: 'sim',
          groupId: 'g1',
          content: '缓存测试',
          feature: 'memoryRecall',
        }),
      ).toBe(true);
      expect(client.requests).toHaveLength(1);
      expect(
        await service.indexContent({
          platform: 'sim',
          groupId: 'g1',
          content: '缓存测试',
          feature: 'memoryRecall',
        }),
      ).toBe(true);
      expect(client.requests).toHaveLength(1);
      const hash = createHash('sha256').update('缓存测试', 'utf8').digest('hex');
      const stored = await store.getEmbedding({
        platform: 'sim',
        groupId: 'g1',
        contentHash: hash,
      });
      expect(stored?.model).toBe('fake-embed');
      expect(Array.from(stored?.vector ?? [])).toEqual([1, 2, 3]);

      const disabled = new SemanticRetrievalService({
        config: config({ enabled: false, memoryRecall: true }),
        store,
        embeddingClient: client,
      });
      expect(
        await disabled.indexContent({
          platform: 'sim',
          groupId: 'g1',
          content: '缓存测试',
          feature: 'memoryRecall',
        }),
      ).toBe(false);
      expect(client.requests).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it('matches persona interests semantically and degrades cleanly', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const interests = [
        { label: '摄影', keywords: ['胶片', '相机'] },
        { label: '编程', keywords: ['代码'] },
      ];
      const client = mapEmbeddingClient({
        这张胶片拍得真好: [0.9, 0.1, 0],
        '摄影 胶片 相机': [1, 0, 0],
        '编程 代码': [0, 1, 0],
      });
      const service = new SemanticRetrievalService({
        config: config({ enabled: true, interestMatching: true, topK: 1, minSimilarity: 0.5 }),
        store,
        embeddingClient: client,
      });
      const matches = await service.matchInterests({
        messageText: '这张胶片拍得真好',
        interests,
      });
      expect(matches).toEqual([{ label: '摄影', matchedKeywords: [] }]);
      expect(
        await service.matchInterestLabels({ messageText: '这张胶片拍得真好', interests }),
      ).toEqual(['摄影']);

      const failingClient = new FakeEmbeddingClient(() => {
        throw new Error('embedding failed');
      });
      const failing = new SemanticRetrievalService({
        config: config({ enabled: true, interestMatching: true }),
        store,
        embeddingClient: failingClient,
      });
      expect(await failing.matchInterests({ messageText: '这张胶片拍得真好', interests })).toEqual(
        [],
      );
      expect(failing.getMetrics().fallbackCount).toBe(1);
    } finally {
      await store.close();
    }
  });
});

describe('MemoryService semantic recall integration', () => {
  it('narrows injected participant notes only when memoryRecall is enabled and matched', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      await store.upsertMemberNote({
        platform: 'sim',
        groupId: 'g1',
        userId: 'u1',
        note: '喜欢猫',
        updatedAt: 1_000,
      });
      await store.upsertMemberNote({
        platform: 'sim',
        groupId: 'g1',
        userId: 'u2',
        note: '喜欢编程',
        updatedAt: 1_000,
      });
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g1',
        content: '喜欢猫',
        vector: new Float32Array([1, 0, 0]),
        model: 'fake-embed',
      });
      await store.upsertEmbedding({
        platform: 'sim',
        groupId: 'g1',
        content: '喜欢编程',
        vector: new Float32Array([0, 1, 0]),
        model: 'fake-embed',
      });

      const appConfig = testConfig();
      const client = mapEmbeddingClient({ 猫猫好可爱: [0.9, 0.1, 0] });
      const semantic = new SemanticRetrievalService({
        config: config({ enabled: true, memoryRecall: true, topK: 2, minSimilarity: 0.5 }),
        store,
        embeddingClient: client,
      });
      const service = new MemoryService({
        config: {
          ...appConfig.memory,
          enabled: true,
          profiles: { ...appConfig.memory.profiles, enabled: true },
        },
        store,
        llmClient: {} as LlmClient,
        budgetLedger: {} as BudgetLedger,
        groups: [{ platform: 'sim', groupId: 'g1' }],
        semanticRetrieval: semantic,
      });

      const recalledBlock = await service.getInjection({
        platform: 'sim',
        groupId: 'g1',
        participants: [
          { userId: 'u1', displayName: '甲' },
          { userId: 'u2', displayName: '乙' },
        ],
        queryText: '猫猫好可爱',
      });
      expect(recalledBlock).toContain('喜欢猫');
      expect(recalledBlock).not.toContain('喜欢编程');
      expect(client.requests).toHaveLength(1);

      const baselineBlock = await service.getInjection({
        platform: 'sim',
        groupId: 'g1',
        participants: [
          { userId: 'u1', displayName: '甲' },
          { userId: 'u2', displayName: '乙' },
        ],
      });
      expect(baselineBlock).toContain('喜欢猫');
      expect(baselineBlock).toContain('喜欢编程');
      expect(client.requests).toHaveLength(1);

      const disabledClient = mapEmbeddingClient({ 猫猫好可爱: [0.9, 0.1, 0] });
      const disabledService = new SemanticRetrievalService({
        config: config({ enabled: false, memoryRecall: true }),
        store,
        embeddingClient: disabledClient,
      });
      const baseline = new MemoryService({
        config: {
          ...appConfig.memory,
          enabled: true,
          profiles: { ...appConfig.memory.profiles, enabled: true },
        },
        store,
        llmClient: {} as LlmClient,
        budgetLedger: {} as BudgetLedger,
        groups: [{ platform: 'sim', groupId: 'g1' }],
        semanticRetrieval: disabledService,
      });
      const disabledBlock = await baseline.getInjection({
        platform: 'sim',
        groupId: 'g1',
        participants: [
          { userId: 'u1', displayName: '甲' },
          { userId: 'u2', displayName: '乙' },
        ],
        queryText: '猫猫好可爱',
      });
      expect(disabledBlock).toContain('喜欢猫');
      expect(disabledBlock).toContain('喜欢编程');
      expect(disabledClient.requests).toHaveLength(0);
    } finally {
      await store.close();
    }
  });
});

describe('SpeakGate semantic interest integration', () => {
  it('augments persona participation interests when enabled and skips embedding when off', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const message: ChatMessage = {
        platform: 'sim',
        groupId: 'g1',
        messageId: 'm1',
        sender: { userId: 'u1', nickname: '甲' },
        timestamp: 1_000,
        segments: [{ type: 'text', text: '这张照片拍得真好' }],
        isSelf: false,
      };
      const interests = [
        { label: '摄影', keywords: ['胶片', '相机'] },
        { label: '编程', keywords: ['代码'] },
      ];
      const behavior = BehaviorConfigSchema.parse({
        personaParticipation: { enabled: true },
        semanticRetrieval: { enabled: true, interestMatching: true, topK: 1, minSimilarity: 0.5 },
        tiers: { normal: { debounceMs: 0 } },
      });
      const client = mapEmbeddingClient({
        这张照片拍得真好: [0.9, 0.1, 0],
        '摄影 胶片 相机': [1, 0, 0],
        '编程 代码': [0, 1, 0],
      });
      const service = new SemanticRetrievalService({
        config: config({ enabled: true, interestMatching: true, topK: 1, minSimilarity: 0.5 }),
        store,
        embeddingClient: client,
      });
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        behavior,
        personaInterests: interests,
        semanticRetrieval: service,
        allowedGroups: ['g1'],
        clock: { now: () => 1_000 },
        random: () => 0,
      });
      const decision = await gate.evaluateMessage({
        message,
        inserted: true,
        groupSendable: true,
        budgetExhausted: false,
      });
      expect(decision.action).toBe('respond_now');
      expect(decision.participation?.matchedInterests).toContain('摄影');
      expect(decision.participation?.interestMultiplier).toBe(1.5);
      expect(client.requests).toHaveLength(1);

      const offClient = mapEmbeddingClient({});
      const offService = new SemanticRetrievalService({
        config: config({ enabled: false, interestMatching: true }),
        store,
        embeddingClient: offClient,
      });
      const offGate = new SpeakGate({
        selfUserId: 'bot-1',
        behavior,
        personaInterests: interests,
        semanticRetrieval: offService,
        allowedGroups: ['g1'],
        clock: { now: () => 1_000 },
        random: () => 0,
      });
      const offDecision = await offGate.evaluateMessage({
        message: { ...message, messageId: 'm2' },
        inserted: true,
        groupSendable: true,
        budgetExhausted: false,
      });
      expect(offDecision.participation?.matchedInterests).toEqual([]);
      expect(offDecision.participation?.interestMultiplier).toBe(1);
      expect(offClient.requests).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  it('keys semantic interest labels by platform, group and messageId across groups', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      let now = 1_000;
      const behavior = BehaviorConfigSchema.parse({
        personaParticipation: { enabled: true },
        semanticRetrieval: { enabled: true, interestMatching: true, topK: 1, minSimilarity: 0.5 },
      });
      const interests = [
        { label: '摄影', keywords: ['胶片', '相机'] },
        { label: '编程', keywords: ['代码'] },
      ];
      const client = mapEmbeddingClient({
        照片拍得真好: [0.9, 0.1, 0],
        这段代码真好: [0.1, 0.9, 0],
        '摄影 胶片 相机': [1, 0, 0],
        '编程 代码': [0, 1, 0],
      });
      const service = new SemanticRetrievalService({
        config: config({ enabled: true, interestMatching: true, topK: 1, minSimilarity: 0.5 }),
        store,
        embeddingClient: client,
      });
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        behavior,
        personaInterests: interests,
        semanticRetrieval: service,
        allowedGroups: ['g1', 'g2'],
        clock: { now: () => now },
        random: () => 0,
      });
      const makeGroupMessage = (groupId: string, text: string): ChatMessage => ({
        platform: 'sim',
        groupId,
        messageId: 'shared-id',
        sender: { userId: 'u1', nickname: '甲' },
        timestamp: now,
        segments: [{ type: 'text', text }],
        isSelf: false,
      });

      const g1Decision = await gate.evaluateMessage({
        message: makeGroupMessage('g1', '照片拍得真好'),
        inserted: true,
        groupSendable: true,
        budgetExhausted: false,
      });
      const g2Decision = await gate.evaluateMessage({
        message: makeGroupMessage('g2', '这段代码真好'),
        inserted: true,
        groupSendable: true,
        budgetExhausted: false,
      });
      expect(g1Decision.action).toBe('debounce');
      expect(g2Decision.action).toBe('debounce');

      now += 10_000;
      const flushedG1 = gate.flushWindow('g1', { platform: 'sim' });
      expect(flushedG1.participation?.matchedInterests).toContain('摄影');
      expect(flushedG1.participation?.matchedInterests).not.toContain('编程');
    } finally {
      await store.close();
    }
  });
});

describe('OpenAI-compatible embedding client', () => {
  it('posts to /embeddings, reorders by index, and reports usage', async () => {
    const calls: { readonly url: string; readonly init: RequestInit }[] = [];
    const fetchFn: typeof fetch = (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init: init ?? {} });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            object: 'list',
            data: [
              { object: 'embedding', index: 1, embedding: [3, 4] },
              { object: 'embedding', index: 0, embedding: [1, 2] },
            ],
            model: 'text-embedding-3-small',
            usage: { prompt_tokens: 7, total_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    };
    const client = new OpenAiEmbeddingClient(TEST_PROVIDER, 'text-embedding-3-small', {
      fetchFn,
    });
    const response = await client.embed({ input: ['a', 'b'] });
    expect(response).toEqual({
      embeddings: [
        [1, 2],
        [3, 4],
      ],
      usage: { inputTokens: 7 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.example.com/v1/embeddings');
    expect(calls[0]?.init.method).toBe('POST');
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer sk-test-1234');
    const rawBody = calls[0]?.init.body;
    expect(typeof rawBody).toBe('string');
    const body = JSON.parse(rawBody as string) as Record<string, unknown>;
    expect(body).toEqual({ model: 'text-embedding-3-small', input: ['a', 'b'] });
  });

  it('creates an embedding client from the embedding slot and rejects unsupported providers', () => {
    const appConfig = testConfig();
    const fakeFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.25, 0.75] }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const client = createEmbeddingClientForSlot(appConfig, { fetchFn: fakeFetch });
    expect(client.provider).toBe(TEST_PROVIDER.name);
    expect(client.model).toBe('text-embedding-3-small');

    const withoutSlot = createAppConfigWithDefaults({
      llm: {
        providers: [TEST_PROVIDER],
        slots: {
          chat: { provider: TEST_PROVIDER.name, model: 'chat-model' },
          vision: { provider: TEST_PROVIDER.name, model: 'vision-model' },
        },
      },
    });
    expect(() => createEmbeddingClientForSlot(withoutSlot)).toThrow(LlmError);
    try {
      createEmbeddingClientForSlot(withoutSlot);
    } catch (error) {
      expect((error as LlmError).category).toBe('invalid_request');
    }

    const anthropicProvider: LlmProviderConfig = {
      ...TEST_PROVIDER,
      name: 'test-anthropic',
      kind: 'anthropic',
    };
    const anthropicConfig = createAppConfigWithDefaults({
      llm: {
        providers: [anthropicProvider],
        slots: {
          chat: { provider: anthropicProvider.name, model: 'chat-model' },
          vision: { provider: anthropicProvider.name, model: 'vision-model' },
          embedding: { provider: anthropicProvider.name, model: 'embed-model' },
        },
      },
    });
    expect(() => createEmbeddingClientForSlot(anthropicConfig)).toThrow(LlmError);
  });

  it('rejects malformed embedding responses', async () => {
    const fetchFn: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const client = new OpenAiEmbeddingClient(TEST_PROVIDER, 'text-embedding-3-small', {
      fetchFn,
    });
    await expect(client.embed({ input: ['a', 'b'] })).rejects.toThrow(/data entries/);
  });
});
