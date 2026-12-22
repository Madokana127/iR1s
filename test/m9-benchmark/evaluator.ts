import { performance } from 'node:perf_hooks';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import { SimAdapter } from '../../src/adapters/sim/sim-adapter.js';
import {
  createDefaultAdminConfig,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AdminConfig,
  type BehaviorConfig,
  type BudgetConfig,
  type HumanizeConfig,
  type SendConfig,
} from '../../src/config/index.js';
import { createDefaultMemoryConfig, type MemoryConfig } from '../../src/config/schema.js';
import { AdminCommandHandler } from '../../src/core/admin.js';
import {
  BackgroundReflectionService,
  type ReflectionLogEntry,
} from '../../src/core/background-reflection.js';
import { BudgetLedger } from '../../src/core/budget.js';
import type { ChatMessage, OutgoingMessage, Segment } from '../../src/core/events.js';
import { SpeakGate, type GateRandomSource } from '../../src/core/gate.js';
import type { Persona } from '../../src/core/persona.js';
import { Responder } from '../../src/core/responder.js';
import { SemanticJudge } from '../../src/core/semantic-judge.js';
import { SendScheduler } from '../../src/core/send.js';
import { GroupSessionManager, type SessionLogEntry } from '../../src/core/session.js';
import { SocialDecisionService } from '../../src/core/social-decision.js';
import { SocialRelationshipService } from '../../src/core/social-relationship.js';
import type {
  EmbeddingClient,
  EmbeddingRequest,
  EmbeddingResponse,
  LlmChatRequest,
  LlmChatResponse,
  LlmClient,
  LlmMessage,
} from '../../src/llm/index.js';
import {
  MemoryService,
  SEMANTIC_TOPIC_RECALL_HEADER,
  SemanticRetrievalService,
  type MemoryLogEntry,
  type SemanticRetrievalLogEntry,
} from '../../src/memory/index.js';
import { SqliteStore } from '../../src/store/index.js';
import {
  M9_ADMIN_USER_ID,
  M9_BASE_TIME_MS,
  M9_CHAT_REPLY_TEXT,
  M9_CLASSIC_SETUP,
  M9_CONTINUATION_MESSAGES,
  M9_DIRECT_HELP,
  M9_GROUPS,
  M9_LABELS,
  M9_MEMBERS,
  M9_MEMORY_TRUTH,
  M9_MOOD_CHATTER_MESSAGES,
  M9_MOOD_DIRECT_MESSAGE,
  M9_MOOD_OPTIONAL_MESSAGE,
  M9_NEXT_DAY_OFFSET_MS,
  M9_PERSONA,
  M9_PLATFORM,
  M9_REFLECTION_CHATTER_MESSAGE,
  M9_REFLECTION_CLOSE_MESSAGE,
  M9_REFLECTION_DIRECT_MESSAGE,
  M9_RELATIONSHIP_JIA_MESSAGES,
  M9_RELATIONSHIP_YI_MESSAGE,
  M9_SELF_USER_ID,
  M9_SILENCE_MESSAGES,
  M9_TODAY_CHATTER,
  M9_TOPIC_HISTORY_SNIPPET,
  M9_TODAY_TOPIC_BRIDGE,
  M9_YESTERDAY_MESSAGES,
  type M9VariantName,
  type M9VariantSpec,
  type SyntheticMessageSpec,
} from './scenarios.js';

export const M9_BENCHMARK_ID = 'm9-offline-ablation';
export const M9_RANDOM_SEED = 0x5eed9007;

export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

export type ChatModelSlot = 'chat' | 'gate' | 'socialDecision' | 'memory' | 'reflection';
export type ModelSlot = ChatModelSlot | 'embedding';

export const SIMULATED_LATENCY_MS: Readonly<Record<ModelSlot, number>> = {
  chat: 420,
  gate: 260,
  socialDecision: 350,
  memory: 520,
  reflection: 680,
  embedding: 90,
};

export interface RecordedChatRequest {
  readonly system?: string;
  readonly messages: readonly LlmMessage[];
  readonly tools?: LlmChatRequest['tools'];
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export type RecordedModelRequest =
  | {
      readonly slot: ChatModelSlot;
      readonly kind: 'chat';
      readonly request: RecordedChatRequest;
    }
  | {
      readonly slot: 'embedding';
      readonly kind: 'embedding';
      readonly input: string | readonly string[];
    };

export class SlotRecorder {
  public readonly requests: RecordedModelRequest[] = [];
  private readonly calls: Record<ModelSlot, number> = {
    chat: 0,
    gate: 0,
    socialDecision: 0,
    memory: 0,
    reflection: 0,
    embedding: 0,
  };
  private readonly tokens: Record<ModelSlot, number> = {
    chat: 0,
    gate: 0,
    socialDecision: 0,
    memory: 0,
    reflection: 0,
    embedding: 0,
  };
  private readonly inputTokens: Record<ModelSlot, number> = {
    chat: 0,
    gate: 0,
    socialDecision: 0,
    memory: 0,
    reflection: 0,
    embedding: 0,
  };

  recordChatRequest(slot: ChatModelSlot, request: LlmChatRequest): void {
    this.calls[slot] += 1;
    const snapshot: RecordedChatRequest = {
      ...(request.system !== undefined ? { system: request.system } : {}),
      messages: request.messages.map((message) => ({ ...message })),
      ...(request.tools !== undefined ? { tools: request.tools } : {}),
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    };
    this.requests.push({ slot, kind: 'chat', request: snapshot });
  }

  recordChatResponse(slot: ChatModelSlot, response: LlmChatResponse): void {
    const usage = response.usage;
    if (usage === undefined) {
      return;
    }
    const total =
      usage.totalTokens ?? Math.max(0, Math.round(usage.inputTokens + usage.outputTokens));
    this.tokens[slot] += Math.max(0, Math.round(total));
    this.inputTokens[slot] += Math.max(0, Math.round(usage.inputTokens));
  }

  recordEmbeddingRequest(request: EmbeddingRequest): void {
    this.calls.embedding += 1;
    const input = typeof request.input === 'string' ? request.input : [...request.input];
    this.requests.push({ slot: 'embedding', kind: 'embedding', input });
  }

  recordEmbeddingResponse(response: EmbeddingResponse): void {
    const inputTokens = response.usage?.inputTokens;
    if (inputTokens !== undefined && Number.isFinite(inputTokens)) {
      const rounded = Math.max(0, Math.round(inputTokens));
      this.tokens.embedding += rounded;
      this.inputTokens.embedding += rounded;
    }
  }

  callsFor(slot: ModelSlot): number {
    return this.calls[slot];
  }

  tokensFor(slot: ModelSlot): number {
    return this.tokens[slot];
  }

  inputTokensFor(slot: ModelSlot): number {
    return this.inputTokens[slot];
  }

  requestsForSlot(slot: ChatModelSlot): RecordedChatRequest[] {
    const out: RecordedChatRequest[] = [];
    for (const entry of this.requests) {
      if (entry.kind === 'chat' && entry.slot === slot) {
        out.push(entry.request);
      }
    }
    return out;
  }

  embeddingRequests(): Array<string | readonly string[]> {
    const out: Array<string | readonly string[]> = [];
    for (const entry of this.requests) {
      if (entry.kind === 'embedding') {
        out.push(entry.input);
      }
    }
    return out;
  }

  slotUsage(): Record<
    ModelSlot,
    {
      readonly calls: number;
      readonly tokens: number;
      readonly inputTokens: number;
      readonly simulatedLatencyMs: number;
    }
  > {
    const slots: ModelSlot[] = [
      'chat',
      'gate',
      'socialDecision',
      'memory',
      'reflection',
      'embedding',
    ];
    const result = {} as Record<
      ModelSlot,
      {
        readonly calls: number;
        readonly tokens: number;
        readonly inputTokens: number;
        readonly simulatedLatencyMs: number;
      }
    >;
    for (const slot of slots) {
      result[slot] = {
        calls: this.calls[slot],
        tokens: this.tokens[slot],
        inputTokens: this.inputTokens[slot],
        simulatedLatencyMs: this.calls[slot] * SIMULATED_LATENCY_MS[slot],
      };
    }
    return result;
  }
}

export function messageContentText(content: LlmMessage['content']): string {
  if (content === undefined) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      parts.push(part.text);
    }
  }
  return parts.join('\n');
}

export function extractRequestText(request: {
  readonly system?: string;
  readonly messages: readonly LlmMessage[];
}): string {
  const parts: string[] = [];
  if (request.system !== undefined && request.system.length > 0) {
    parts.push(request.system);
  }
  for (const message of request.messages) {
    const text = messageContentText(message.content);
    if (text.length > 0) {
      parts.push(text);
    }
  }
  return parts.join('\n');
}

function createRecordingLlmClient(
  slot: ChatModelSlot,
  inner: LlmClient,
  recorder: SlotRecorder,
): LlmClient {
  return {
    provider: inner.provider,
    kind: inner.kind,
    model: inner.model,
    async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      recorder.recordChatRequest(slot, request);
      const response = await inner.chat(request);
      recorder.recordChatResponse(slot, response);
      return response;
    },
  };
}

function createRecordingEmbeddingClient(
  inner: EmbeddingClient,
  recorder: SlotRecorder,
): EmbeddingClient {
  return {
    provider: inner.provider,
    kind: inner.kind,
    model: inner.model,
    async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
      recorder.recordEmbeddingRequest(request);
      const response = await inner.embed(request);
      recorder.recordEmbeddingResponse(response);
      return response;
    },
  };
}

const GENERIC_REPLY_TEXTS = [
  '原来如此，听起来不错。',
  '嗯嗯，我在听呢。',
  '这样呀，辛苦了。',
  '好呀，记下啦。',
  '明白，慢慢来就好。',
  '哈哈，挺好的。',
  '嗯，确实是这样。',
  '收到，有道理。',
  '了解，先这样安排。',
  '不错不错，继续保持。',
  '好的，知道啦。',
  '嗯呢，我这边看到了。',
] as const;

function chatUsage(
  inputTokens: number,
  outputTokens: number,
): NonNullable<LlmChatResponse['usage']> {
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function toolSendResponse(text: string, callIndex: number): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: `m9-offline-send-${callIndex}`,
        name: 'send_messages',
        arguments: { messages: [{ text }] },
      },
    ],
    stopReason: 'tool_use',
    usage: chatUsage(120, 40),
  };
}

function jsonResponse(
  payload: unknown,
  inputTokens: number,
  outputTokens: number,
): LlmChatResponse {
  return {
    text: JSON.stringify(payload),
    toolCalls: [],
    stopReason: 'stop',
    usage: chatUsage(inputTokens, outputTokens),
  };
}

function triggerSenderFromPrompt(prompt: string): string | undefined {
  const match = /触发消息: [^\n]*\| 发送者 userId=([^\s\n]+)/u.exec(prompt);
  return match?.[1];
}

/** Deterministic chat slot model: replies always send one message, wording uses prompt context. */
export function createDeterministicFakeChatClient(): LlmClient {
  let replyIndex = 0;
  return {
    provider: 'm9-offline-fake-chat-provider',
    kind: 'openai',
    model: 'm9-offline-fake-chat',
    chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      const prompt = extractRequestText(request);
      const sender = triggerSenderFromPrompt(prompt);
      replyIndex += 1;
      let reply: string;
      if (prompt.includes('最后一道大题')) {
        const hasExamNote =
          prompt.includes(`userId=${M9_MEMBERS.jia.userId}`) &&
          (prompt.includes('补考') || prompt.includes('往年卷'));
        reply =
          sender === M9_MEMBERS.jia.userId && hasExamNote
            ? M9_CHAT_REPLY_TEXT.examFollowUp
            : M9_CHAT_REPLY_TEXT.genericHardQuestion;
      } else if (prompt.includes('我今天有点累')) {
        reply = M9_CHAT_REPLY_TEXT.setupQuestion;
      } else if (prompt.includes('帮我看看这道题')) {
        reply = M9_CHAT_REPLY_TEXT.directHelp;
      } else if (prompt.includes('明天见')) {
        reply = M9_CHAT_REPLY_TEXT.goodnight;
      } else if (prompt.includes('在吗') || prompt.includes('现在方便聊聊吗')) {
        reply = M9_CHAT_REPLY_TEXT.available;
      } else {
        reply = GENERIC_REPLY_TEXTS[(replyIndex - 1) % GENERIC_REPLY_TEXTS.length] ?? '收到。';
      }
      return Promise.resolve(toolSendResponse(reply, replyIndex));
    },
  };
}

function candidateCodeFromJudgePrompt(prompt: string): string | undefined {
  const lineMatch = /当前待判消息代号: ([^\n]+)/u.exec(prompt);
  if (lineMatch === null) {
    return undefined;
  }
  const first = lineMatch[1]?.split(',')[0]?.trim();
  return first !== undefined && /^m\d+$/u.test(first) ? first : undefined;
}

/** Deterministic gate slot model used by the M7 semantic judge. */
export function createDeterministicFakeGateClient(): LlmClient {
  return {
    provider: 'm9-offline-fake-gate-provider',
    kind: 'openai',
    model: 'm9-offline-fake-gate',
    chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      const prompt = extractRequestText(request);
      const ref = candidateCodeFromJudgePrompt(prompt);
      const base = {
        targetMessageRef: ref,
      };
      if (prompt.includes('最后一道大题')) {
        return Promise.resolve(
          jsonResponse(
            {
              ...base,
              target: 'unclear',
              topicRelation: 'bot_topic_followup',
              evidenceStrength: 'weak',
              intent: 'chitchat',
              decision: 'wait',
            },
            90,
            24,
          ),
        );
      }
      if (prompt.includes('火锅') || prompt.includes('烤肉')) {
        return Promise.resolve(
          jsonResponse(
            {
              ...base,
              target: 'other_member',
              topicRelation: 'unrelated',
              evidenceStrength: 'weak',
              intent: 'chitchat',
              decision: 'observe',
            },
            90,
            24,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse(
          {
            ...base,
            target: 'group',
            topicRelation: 'unrelated',
            evidenceStrength: 'weak',
            intent: 'chitchat',
            decision: 'silent',
          },
          90,
          24,
        ),
      );
    },
  };
}

/** Deterministic social-decision slot model (M9-3). */
export function createDeterministicFakeSocialDecisionClient(): LlmClient {
  return {
    provider: 'm9-offline-fake-social-provider',
    kind: 'openai',
    model: 'm9-offline-fake-social',
    chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      const prompt = extractRequestText(request);
      if (prompt.includes('trigger=ambiguous') && prompt.includes('最后一道大题')) {
        return Promise.resolve(
          jsonResponse(
            {
              shouldParticipate: true,
              action: 'respond',
              reasoning: '可以自然追问安抚',
            },
            70,
            18,
          ),
        );
      }
      if (prompt.includes('trigger=others_talking') || prompt.includes('火锅')) {
        return Promise.resolve(
          jsonResponse(
            {
              shouldParticipate: false,
              action: 'silent',
              reasoning: '群友在彼此聊天',
            },
            70,
            18,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse(
          {
            shouldParticipate: false,
            action: 'silent',
            reasoning: '没有把握不插话',
          },
          70,
          18,
        ),
      );
    },
  };
}

function noteForYesterdayLine(text: string): string | undefined {
  if (/补考|往年卷|高数/u.test(text)) {
    return M9_MEMORY_TRUTH.notesByUserId['u-jia'];
  }
  if (/练琴|合奏/u.test(text)) {
    return M9_MEMORY_TRUTH.notesByUserId['u-bing'];
  }
  if (/露营|帐篷/u.test(text)) {
    return M9_MEMORY_TRUTH.notesByUserId['u-ding'];
  }
  if (/拼装模型|手工活|模型/u.test(text)) {
    return M9_MEMORY_TRUTH.notesByUserId['u-yi'];
  }
  return undefined;
}

/** Deterministic memory slot model used by MemoryService background jobs. */
export function createDeterministicFakeMemoryClient(): LlmClient {
  return {
    provider: 'm9-offline-fake-memory-provider',
    kind: 'openai',
    model: 'm9-offline-fake-memory',
    chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      const prompt = extractRequestText(request);
      const noteByAlias = new Map<string, string>();
      for (const line of prompt.split('\n')) {
        const match = /^\[(u\d+)\] (.+)$/u.exec(line.trim());
        if (match === null) {
          continue;
        }
        const alias = match[1];
        const text = match[2];
        if (alias === undefined || text === undefined) {
          continue;
        }
        const note = noteForYesterdayLine(text);
        if (note !== undefined && !noteByAlias.has(alias)) {
          noteByAlias.set(alias, note);
        }
      }
      const notes = [...noteByAlias.entries()]
        .sort((left, right) => left[0].localeCompare(right[0], 'en', { numeric: true }))
        .map(([member, note]) => ({ member, note }));
      return Promise.resolve(
        jsonResponse(
          {
            summary: M9_MEMORY_TRUTH.summary,
            notes,
          },
          200,
          100,
        ),
      );
    },
  };
}

/** Deterministic reflection slot model (M9-6). */
export function createDeterministicFakeReflectionClient(): LlmClient {
  return {
    provider: 'm9-offline-fake-reflection-provider',
    kind: 'openai',
    model: 'm9-offline-fake-reflection',
    chat(): Promise<LlmChatResponse> {
      return Promise.resolve(
        jsonResponse(
          {
            action: 'suggest',
            suggestion: M9_REFLECTION_SUGGESTION_TEXT,
          },
          130,
          36,
        ),
      );
    },
  };
}

export const M9_REFLECTION_SUGGESTION_TEXT = '最近主动插话偏多，先观察一下再接话';

type EmbeddingClass = 'exam' | 'music' | 'camping' | 'model' | 'astronomy' | 'other';

function classifyEmbeddingText(text: string): EmbeddingClass {
  if (/补考|高数|往年卷|最后一道大题/u.test(text)) {
    return 'exam';
  }
  if (/拼装模型|手工活|模型/u.test(text)) {
    return 'model';
  }
  if (/练琴|合奏|琴房|谱子|曲目/u.test(text)) {
    return 'music';
  }
  if (/露营|帐篷|外套/u.test(text)) {
    return 'camping';
  }
  if (/天文|观星|望远镜|星星|星空|夜空/u.test(text)) {
    return 'astronomy';
  }
  return 'other';
}

function embeddingVectorFor(text: string): number[] {
  const kind = classifyEmbeddingText(text);
  const indexByClass: Record<EmbeddingClass, number> = {
    exam: 0,
    music: 1,
    camping: 2,
    model: 3,
    astronomy: 4,
    other: 5,
  };
  const vector = [0, 0, 0, 0, 0, 0];
  vector[indexByClass[kind]] = 1;
  return vector;
}

export const FAKE_EMBEDDING_MODEL = 'm9-offline-fake-embed';

/** Deterministic embedding slot client with orthogonal topic vectors. */
export function createDeterministicFakeEmbeddingClient(): EmbeddingClient {
  return {
    provider: 'm9-offline-fake-embedding-provider',
    kind: 'openai',
    model: FAKE_EMBEDDING_MODEL,
    embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
      const inputs = typeof request.input === 'string' ? [request.input] : [...request.input];
      const embeddings = inputs.map((text) => embeddingVectorFor(text));
      const totalChars = inputs.reduce((sum, text) => sum + text.length, 0);
      return Promise.resolve({
        embeddings,
        usage: { inputTokens: Math.max(1, Math.ceil(totalChars / 4)) },
      });
    },
  };
}

export interface VariantSettings {
  readonly behavior: BehaviorConfig;
  readonly memory: MemoryConfig;
  readonly budget: BudgetConfig;
  readonly humanize: HumanizeConfig;
  readonly send: SendConfig;
  readonly admin: AdminConfig;
}

export interface VariantSettingsOptions {
  /** When false, leave M9 fields untouched from defaults (used for the full-off comparison). */
  readonly explicitM9Flags?: boolean;
  readonly memoryEnabled?: boolean;
  readonly memoryProfilesEnabled?: boolean;
  readonly budgetOverrides?: Partial<BudgetConfig>;
  readonly behaviorPatch?: (behavior: BehaviorConfig) => BehaviorConfig;
  readonly memoryPatch?: (memory: MemoryConfig) => MemoryConfig;
}

function zeroedHumanize(): HumanizeConfig {
  const base = createDefaultHumanizeConfig();
  return {
    ...base,
    firstDelayBaseMs: 0,
    firstDelayPerCharMs: 0,
    firstDelayMaxMs: 0,
    nextDelayBaseMs: 0,
    nextDelayPerCharMs: 0,
    nextDelayMaxMs: 0,
    mediaDelayMs: 0,
    replyProbabilityWhenMentioned: 0,
    replyProbabilityWhenOlder: 0,
    replyProbabilityAmbient: 0,
    atProbabilityWhenMentioned: 0,
    atProbabilityWhenOlder: 0,
    atProbabilityAmbient: 0,
    enableSplit: false,
  };
}

export function buildVariantSettings(
  spec: M9VariantSpec,
  options: VariantSettingsOptions = {},
): VariantSettings {
  const base = createDefaultBehaviorConfig();
  const common: BehaviorConfig = {
    ...base,
    aliases: ['小橘'],
    mentionDebounceMs: 0,
    cooldownMs: 0,
    maxBotMessagesPerMinute: 100,
    maxReplyMessages: 4,
    maxReplyChars: 200,
    contextMessages: 8,
    turnTimeoutMs: 5_000,
    stopTimeoutMs: 2_000,
    runtimeStopTimeoutMs: 5_000,
    sessionIdleTtlMs: 1_800_000,
    conversationContinuation: {
      ...base.conversationContinuation,
      enabled: true,
      ttlMs: 120_000,
    },
    semanticJudgment: {
      ...base.semanticJudgment,
      enabled: true,
      recentBotWindowMs: 120_000,
      maxContextMessages: 12,
      maxContextChars: 1_800,
      maxOutputTokens: 256,
      timeoutMs: 2_000,
      maxCallsPerMinute: 30,
    },
    dynamicTiming: {
      ...base.dynamicTiming,
      enabled: false,
    },
    personaParticipation: {
      ...base.personaParticipation,
      enabled: true,
      interestBoost: 0.5,
      maxInterestMultiplier: 2,
      speechShareWindowMs: 300_000,
      speechShareThreshold: 0.35,
      minSpeechShareFactor: 0.2,
    },
    tiers: {
      quiet: { ...base.tiers.quiet },
      normal: {
        allowNonMention: true,
        baseProbability: 0,
        debounceMs: 0,
        maxCoalesceMs: 0,
      },
      lively: {
        allowNonMention: true,
        baseProbability: 1,
        debounceMs: 0,
        maxCoalesceMs: 0,
      },
    },
  };

  const m9Overrides: Pick<
    BehaviorConfig,
    | 'semanticRetrieval'
    | 'socialDecision'
    | 'moodAndEnergy'
    | 'socialRelationships'
    | 'backgroundReflection'
  > = {
    semanticRetrieval: {
      ...base.semanticRetrieval,
      enabled: spec.semanticRetrieval,
      topicRecall: spec.semanticRetrieval,
      memoryRecall: spec.semanticRetrieval,
      interestMatching: spec.semanticRetrieval,
      topK: 5,
      minSimilarity: 0.35,
    },
    socialDecision: {
      ...base.socialDecision,
      enabled: spec.socialDecision,
      maxContextMessages: 10,
      maxContextChars: 2_000,
      maxOutputTokens: 192,
      timeoutMs: 1_000,
    },
    moodAndEnergy: {
      ...base.moodAndEnergy,
      enabled: spec.moodAndEnergy,
      baselineMood: 0,
      baselineEnergy: 0.7,
      halfLifeMs: 900_000,
      engagedWindowMs: 120_000,
      maxGroups: 200,
    },
    socialRelationships: {
      ...base.socialRelationships,
      enabled: spec.socialRelationships,
      decayHalfLifeMs: 604_800_000,
      familiarThreshold: 0.35,
      closeThreshold: 0.7,
    },
    backgroundReflection: {
      ...base.backgroundReflection,
      enabled: spec.backgroundReflection,
      allowChatFallback: false,
      consecutiveIgnoredThreshold: 3,
      repeatedErrorThreshold: 2,
      minIntervalMs: 1_000,
      engagedWindowMs: 120_000,
      suggestionTtlMs: 86_400_000,
      maxActiveSuggestionsPerGroup: 2,
      maxSuggestionChars: 120,
      hourlyMaxTokens: 6_000,
      maxOutputTokens: 256,
      timeoutMs: 1_000,
    },
  };

  let behavior: BehaviorConfig =
    options.explicitM9Flags === false ? { ...common } : { ...common, ...m9Overrides };
  if (options.behaviorPatch !== undefined) {
    behavior = options.behaviorPatch(behavior);
  }

  const memoryBase = createDefaultMemoryConfig();
  let memory: MemoryConfig = {
    ...memoryBase,
    enabled: options.memoryEnabled ?? true,
    privacyFilter: true,
    summary: {
      ...memoryBase.summary,
      minNewMessages: 10,
      minIntervalMinutes: 1,
      maxChars: 600,
    },
    profiles: {
      ...memoryBase.profiles,
      enabled: options.memoryProfilesEnabled ?? true,
      maxCharsPerMember: 300,
      maxMembersInjected: 6,
      expireDays: 60,
    },
    hourlyMaxTokens: 20_000,
    maxJobInputTokens: 6_000,
  };
  if (options.memoryPatch !== undefined) {
    memory = options.memoryPatch(memory);
  }

  const adminBase = createDefaultAdminConfig();
  return {
    behavior,
    memory,
    budget: {
      ...createDefaultBudgetConfig(),
      dailyTokens: 5_000_000,
      reservedForMentionsRatio: 0.2,
      ...(options.budgetOverrides ?? {}),
    },
    humanize: zeroedHumanize(),
    send: {
      ...createDefaultSendConfig(),
      accountPerMinute: 1_000,
      groupPerMinute: 1_000,
      dailyMaxMessages: 1_000,
    },
    admin: {
      ...adminBase,
      users: [{ platform: M9_PLATFORM, userId: M9_ADMIN_USER_ID }],
      commandPrefix: '/',
    },
  };
}

export interface ObservedSend {
  readonly groupId: string;
  readonly message: OutgoingMessage;
  readonly timestampMs: number;
}

export interface HarnessClientOverrides {
  readonly chat?: LlmClient | null;
  readonly gate?: LlmClient | null;
  readonly socialDecision?: LlmClient | null;
  readonly memory?: LlmClient | null;
  readonly reflection?: LlmClient | null;
  readonly embedding?: EmbeddingClient | null;
}

export interface CreateBenchmarkHarnessOptions {
  readonly spec: M9VariantSpec;
  readonly settings?: VariantSettings;
  readonly groupIds?: readonly string[];
  readonly clients?: HarnessClientOverrides;
  readonly random?: GateRandomSource;
  readonly storePath?: string;
  readonly clock?: ManualClock;
}

export interface DispatchResult {
  readonly replied: boolean;
  readonly sentMessages: readonly ObservedSend[];
  readonly newRequests: readonly RecordedModelRequest[];
  readonly newLogs: readonly SessionLogEntry[];
}

export interface StorageCounts {
  readonly embeddings: number;
  readonly memberRelationships: number;
  readonly reflections: number;
  readonly memberNotes: number;
}

export interface BenchmarkHarness {
  readonly spec: M9VariantSpec;
  readonly settings: VariantSettings;
  readonly groupIds: readonly string[];
  readonly persona: Persona;
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly adapter: SimAdapter;
  readonly recorder: SlotRecorder;
  readonly budgetLedger: BudgetLedger;
  readonly speakGate: SpeakGate;
  readonly semanticJudge?: SemanticJudge;
  readonly semanticRetrieval?: SemanticRetrievalService;
  readonly socialDecision?: SocialDecisionService;
  readonly socialRelationshipService?: SocialRelationshipService;
  readonly backgroundReflectionService?: BackgroundReflectionService;
  readonly memoryService?: MemoryService;
  readonly responder: Responder;
  readonly sendScheduler: SendScheduler;
  readonly sessionManager: GroupSessionManager;
  readonly adminHandler: AdminCommandHandler;
  readonly sends: ObservedSend[];
  readonly sessionLogs: SessionLogEntry[];
  readonly reflectionLogs: ReflectionLogEntry[];
  readonly memoryLogs: MemoryLogEntry[];
  readonly semanticFallbackLogs: SemanticRetrievalLogEntry[];
  readonly runtimeDiagnostics: Array<Record<string, unknown>>;
  readonly clients: {
    readonly chat: LlmClient;
    readonly gate?: LlmClient;
    readonly socialDecision?: LlmClient;
    readonly memory?: LlmClient;
    readonly reflection?: LlmClient;
    readonly embedding?: EmbeddingClient;
  };
  makeMessage(spec: SyntheticMessageSpec, groupId?: string, timestampMs?: number): ChatMessage;
  dispatchMessage(message: ChatMessage): Promise<DispatchResult>;
  dispatchAdminCommand(
    message: ChatMessage,
  ): Promise<Awaited<ReturnType<AdminCommandHandler['tryHandle']>>>;
  advance(ms: number): Promise<void>;
  flush(iterations?: number): Promise<void>;
  readStorageCounts(): Promise<StorageCounts>;
  stop(): Promise<void>;
}

function createPersona(): Persona {
  return {
    name: M9_PERSONA.name,
    personality: M9_PERSONA.personality,
    style: M9_PERSONA.style,
    examples: [...M9_PERSONA.examples],
    taboos: [...M9_PERSONA.taboos],
    interests: M9_PERSONA.interests.map((interest) => ({
      label: interest.label,
      keywords: [...interest.keywords],
    })),
    source: M9_PERSONA.source,
  };
}

function makeSyntheticMessage(
  spec: SyntheticMessageSpec,
  groupId: string,
  timestampMs: number,
): ChatMessage {
  const member = M9_MEMBERS[spec.member];
  const segments: Segment[] =
    spec.directMention === true
      ? [
          { type: 'at', userId: M9_SELF_USER_ID },
          { type: 'text', text: ` ${spec.text}` },
        ]
      : [{ type: 'text', text: spec.text }];
  return {
    platform: M9_PLATFORM,
    groupId,
    messageId: spec.messageId,
    sender: { userId: member.userId, nickname: member.nickname },
    timestamp: timestampMs,
    segments,
    isSelf: false,
  };
}

export async function createBenchmarkHarness(
  options: CreateBenchmarkHarnessOptions,
): Promise<BenchmarkHarness> {
  const settings = options.settings ?? buildVariantSettings(options.spec);
  const groupIds = [...(options.groupIds ?? [M9_GROUPS.classicJia])];
  const clock = options.clock ?? new ManualClock(M9_BASE_TIME_MS);
  const random: GateRandomSource = options.random ?? createSeededRandom(M9_RANDOM_SEED);
  const persona = createPersona();
  const store = await SqliteStore.open({ path: options.storePath ?? ':memory:' });
  const recorder = new SlotRecorder();

  const defaultChatClient = createDeterministicFakeChatClient();
  const defaultGateClient = createDeterministicFakeGateClient();
  const defaultSocialClient = createDeterministicFakeSocialDecisionClient();
  const defaultMemoryClient = createDeterministicFakeMemoryClient();
  const defaultReflectionClient = createDeterministicFakeReflectionClient();
  const defaultEmbeddingClient = createDeterministicFakeEmbeddingClient();

  const pickLlm = (
    override: LlmClient | null | undefined,
    fallback: LlmClient,
  ): LlmClient | undefined => {
    if (override === null) {
      return undefined;
    }
    return override ?? fallback;
  };
  const pickEmbedding = (
    override: EmbeddingClient | null | undefined,
    fallback: EmbeddingClient,
  ): EmbeddingClient | undefined => {
    if (override === null) {
      return undefined;
    }
    return override ?? fallback;
  };

  const rawChat = pickLlm(options.clients?.chat, defaultChatClient);
  if (rawChat === undefined) {
    throw new Error('benchmark harness requires a chat client');
  }
  const rawGate = pickLlm(options.clients?.gate, defaultGateClient);
  const rawSocial = pickLlm(options.clients?.socialDecision, defaultSocialClient);
  const rawMemory = pickLlm(options.clients?.memory, defaultMemoryClient);
  const rawReflection = pickLlm(options.clients?.reflection, defaultReflectionClient);
  const rawEmbedding = pickEmbedding(options.clients?.embedding, defaultEmbeddingClient);

  const chatClient = createRecordingLlmClient('chat', rawChat, recorder);
  const gateClient =
    rawGate !== undefined ? createRecordingLlmClient('gate', rawGate, recorder) : undefined;
  const socialClient =
    rawSocial !== undefined
      ? createRecordingLlmClient('socialDecision', rawSocial, recorder)
      : undefined;
  const memoryClient =
    rawMemory !== undefined ? createRecordingLlmClient('memory', rawMemory, recorder) : undefined;
  const reflectionClient =
    rawReflection !== undefined
      ? createRecordingLlmClient('reflection', rawReflection, recorder)
      : undefined;
  const embeddingClient =
    rawEmbedding !== undefined ? createRecordingEmbeddingClient(rawEmbedding, recorder) : undefined;

  const runtimeDiagnostics: Array<Record<string, unknown>> = [];
  const semanticFallbackLogs: SemanticRetrievalLogEntry[] = [];
  const reflectionLogs: ReflectionLogEntry[] = [];
  const memoryLogs: MemoryLogEntry[] = [];
  const sessionLogs: SessionLogEntry[] = [];
  const sends: ObservedSend[] = [];
  const behavior = settings.behavior;

  const adapter = new SimAdapter({
    groupId: groupIds[0] ?? M9_GROUPS.classicJia,
    botUserId: M9_SELF_USER_ID,
    botNickname: persona.name,
    enableStdin: false,
    output: () => undefined,
    clock,
    onSend: (groupId, message) => {
      sends.push({ groupId, message, timestampMs: clock.now() });
      return 'confirm';
    },
  });
  await adapter.start();

  const budgetLedger = new BudgetLedger({
    config: settings.budget,
    store,
    clock,
  });

  if (behavior.semanticRetrieval.enabled && embeddingClient === undefined) {
    runtimeDiagnostics.push({
      event: 'semantic_embedding_unavailable',
      message: '嵌入模型不可用，语义检索将回退到基础路径',
    });
  }
  const semanticRetrieval = behavior.semanticRetrieval.enabled
    ? new SemanticRetrievalService({
        config: behavior.semanticRetrieval,
        store,
        ...(embeddingClient !== undefined ? { embeddingClient } : {}),
        onLog: (entry) => {
          semanticFallbackLogs.push(entry);
        },
      })
    : undefined;

  const socialDecision = behavior.socialDecision.enabled
    ? new SocialDecisionService({
        config: behavior.socialDecision,
        ...(socialClient !== undefined ? { llmClient: socialClient } : {}),
        clock,
      })
    : undefined;

  const socialRelationshipService = behavior.socialRelationships.enabled
    ? new SocialRelationshipService({
        config: behavior.socialRelationships,
        store,
        clock,
        selfUserId: M9_SELF_USER_ID,
        knownBotIds: behavior.knownBotIds,
      })
    : undefined;

  const speakGate = new SpeakGate({
    selfUserId: M9_SELF_USER_ID,
    behavior,
    personaAliases: ['小橘'],
    personaInterests: persona.interests,
    ...(semanticRetrieval !== undefined ? { semanticRetrieval } : {}),
    ...(socialDecision !== undefined ? { socialDecision } : {}),
    allowedGroups: groupIds,
    store,
    clock,
    random,
  });

  let memoryService: MemoryService | undefined;
  if (settings.memory.enabled) {
    if (memoryClient === undefined) {
      throw new Error('memory is enabled but no memory client was provided');
    }
    memoryService = new MemoryService({
      config: settings.memory,
      store,
      llmClient: memoryClient,
      budgetLedger,
      clock,
      groups: groupIds.map((groupId) => ({ platform: M9_PLATFORM, groupId })),
      maxOutputTokens: 512,
      knownBotIds: behavior.knownBotIds,
      ...(semanticRetrieval !== undefined ? { semanticRetrieval } : {}),
      onLog: (entry) => {
        memoryLogs.push(entry);
      },
    });
  }

  const responder = new Responder({
    llmClient: chatClient,
    protocolMode: 'tools',
    retryJsonFallbackOnParseError: behavior.retryJsonFallbackOnParseError,
    retryProactivePlainText: behavior.retryProactivePlainText,
    budgetLedger,
    clock,
    persona,
    maxMessages: behavior.maxReplyMessages,
    maxMessageChars: behavior.maxReplyChars,
    ...(memoryService !== undefined
      ? {
          memoryProvider: (request) =>
            memoryService.getInjection({
              platform: request.platform,
              groupId: request.groupId,
              participants: request.participants,
              ...(request.queryText !== undefined ? { queryText: request.queryText } : {}),
            }),
        }
      : {}),
  });

  let backgroundReflectionService: BackgroundReflectionService | undefined;
  if (behavior.backgroundReflection.enabled) {
    if (reflectionClient === undefined) {
      runtimeDiagnostics.push({
        event: 'reflection_model_unavailable',
        message: '未配置 memory 模型槽位且未启用 allowChatFallback，后台反思已回退停用',
      });
    }
    backgroundReflectionService = new BackgroundReflectionService({
      config: behavior.backgroundReflection,
      store,
      ...(reflectionClient !== undefined ? { llmClient: reflectionClient } : {}),
      budgetLedger,
      clock,
      maxSlotOutputTokens: 256,
      selfUserId: M9_SELF_USER_ID,
      onLog: (entry) => {
        reflectionLogs.push(entry);
      },
    });
  }

  const semanticJudge =
    behavior.semanticJudgment.enabled && gateClient !== undefined
      ? new SemanticJudge({
          config: behavior.semanticJudgment,
          llmClient: gateClient,
          budgetLedger,
          clock,
        })
      : undefined;

  const sendScheduler = new SendScheduler({
    adapter,
    config: settings.send,
    clock,
  });

  const sessionManager = new GroupSessionManager({
    adapter,
    botNickname: persona.name,
    personaAliases: ['小橘'],
    persona,
    store,
    speakGate,
    semanticJudge,
    responder,
    sendScheduler,
    budgetLedger,
    ...(semanticRetrieval !== undefined ? { semanticRetrieval } : {}),
    ...(socialRelationshipService !== undefined ? { socialRelationshipService } : {}),
    ...(backgroundReflectionService !== undefined ? { backgroundReflectionService } : {}),
    behavior,
    humanize: settings.humanize,
    allowedGroups: groupIds,
    clock,
    random,
    onLog: (entry) => {
      sessionLogs.push(entry);
    },
  });

  const adminHandler = new AdminCommandHandler({
    adminConfig: settings.admin,
    budgetLedger,
    getSession: (groupId) => sessionManager.getOrCreateSession(groupId),
    selfUserId: M9_SELF_USER_ID,
    isGroupAllowed: (groupId) => groupIds.includes(groupId),
    knownBotIds: behavior.knownBotIds,
    clock,
    onSessionReset: (platform, groupId) => {
      speakGate.getMoodTracker().resetGroup(platform, groupId);
      backgroundReflectionService?.resetGroup(platform, groupId);
    },
    ...(memoryService !== undefined
      ? {
          memory: {
            profilesEnabled: settings.memory.profiles.enabled,
            forgetMember: (platform, groupId, userId) =>
              memoryService.forgetMember(platform, groupId, userId),
            rememberMember: (platform, groupId, userId) =>
              memoryService.rememberMember(platform, groupId, userId),
            clearGroup: (platform, groupId) => {
              speakGate.getMoodTracker().resetGroup(platform, groupId);
              backgroundReflectionService?.resetGroup(platform, groupId);
              return memoryService.clearGroup(platform, groupId);
            },
            getCommandStatus: (statusParams) => memoryService.getCommandStatus(statusParams),
          },
        }
      : {}),
  });

  const flush = async (iterations = 24): Promise<void> => {
    for (let index = 0; index < iterations; index += 1) {
      await clock.flush(32);
      await Promise.resolve();
    }
    await sessionManager.flushAll().catch(() => undefined);
    await clock.flush(32);
  };

  const advance = async (ms: number): Promise<void> => {
    let remaining = Math.max(0, ms);
    while (remaining > 0) {
      const step = Math.min(remaining, 1_000);
      await clock.advanceBy(step);
      await clock.flush(32);
      remaining -= step;
    }
  };

  const dispatchMessage = async (message: ChatMessage): Promise<DispatchResult> => {
    const beforeSends = sends.length;
    const beforeRequests = recorder.requests.length;
    const beforeLogs = sessionLogs.length;
    await sessionManager.handleEvent({ type: 'message.created', message });
    let idleStreak = 0;
    for (let step = 0; step < 600; step += 1) {
      await clock.flush(32);
      await sessionManager.flushAll().catch(() => undefined);
      const session = sessionManager.getSession(message.groupId);
      const state = session?.getState();
      const sent = sends.length > beforeSends;
      if (state === 'idle' && (sent || state === 'idle')) {
        idleStreak += 1;
      } else {
        idleStreak = 0;
      }
      if (idleStreak >= 8) {
        break;
      }
      await clock.advanceBy(1);
    }
    await clock.flush(32);
    return {
      replied: sends.length > beforeSends,
      sentMessages: sends.slice(beforeSends),
      newRequests: recorder.requests.slice(beforeRequests),
      newLogs: sessionLogs.slice(beforeLogs),
    };
  };

  const dispatchAdminCommand = async (
    message: ChatMessage,
  ): Promise<Awaited<ReturnType<AdminCommandHandler['tryHandle']>>> => {
    const inserted = await store.insertMessage(message);
    const result = await adminHandler.tryHandle(message, { inserted: inserted.inserted });
    await flush(8);
    return result;
  };

  const readStorageCounts = async (): Promise<StorageCounts> => {
    let embeddings = 0;
    let memberRelationships = 0;
    let reflections = 0;
    let memberNotes = 0;
    const probeVector = new Float32Array([1, 0, 0, 0, 0, 0]);
    for (const groupId of groupIds) {
      if (store.searchEmbeddings !== undefined) {
        const records = await store.searchEmbeddings({
          platform: M9_PLATFORM,
          groupId,
          queryVector: probeVector,
          limit: 1_000,
          minSimilarity: -1,
        });
        embeddings += records.length;
      }
      if (store.listMemberRelationships !== undefined) {
        const rows = await store.listMemberRelationships({ platform: M9_PLATFORM, groupId });
        memberRelationships += rows.length;
      }
      if (store.listActiveReflections !== undefined) {
        const rows = await store.listActiveReflections({
          platform: M9_PLATFORM,
          groupId,
          nowMs: clock.now(),
          limit: 1_000,
        });
        reflections += rows.length;
      }
      if (store.listMemberNotes !== undefined) {
        const rows = await store.listMemberNotes({ platform: M9_PLATFORM, groupId });
        memberNotes += rows.length;
      }
    }
    return { embeddings, memberRelationships, reflections, memberNotes };
  };

  const stop = async (): Promise<void> => {
    await sessionManager.stop().catch(() => undefined);
    await memoryService?.stop().catch(() => undefined);
    await backgroundReflectionService?.stop().catch(() => undefined);
    await adapter.stop().catch(() => undefined);
    await store.close().catch(() => undefined);
  };

  return {
    spec: options.spec,
    settings,
    groupIds,
    persona,
    clock,
    store,
    adapter,
    recorder,
    budgetLedger,
    speakGate,
    ...(semanticJudge !== undefined ? { semanticJudge } : {}),
    ...(semanticRetrieval !== undefined ? { semanticRetrieval } : {}),
    ...(socialDecision !== undefined ? { socialDecision } : {}),
    ...(socialRelationshipService !== undefined ? { socialRelationshipService } : {}),
    ...(backgroundReflectionService !== undefined ? { backgroundReflectionService } : {}),
    ...(memoryService !== undefined ? { memoryService } : {}),
    responder,
    sendScheduler,
    sessionManager,
    adminHandler,
    sends,
    sessionLogs,
    reflectionLogs,
    memoryLogs,
    semanticFallbackLogs,
    runtimeDiagnostics,
    clients: {
      chat: chatClient,
      ...(gateClient !== undefined ? { gate: gateClient } : {}),
      ...(socialClient !== undefined ? { socialDecision: socialClient } : {}),
      ...(memoryClient !== undefined ? { memory: memoryClient } : {}),
      ...(reflectionClient !== undefined ? { reflection: reflectionClient } : {}),
      ...(embeddingClient !== undefined ? { embedding: embeddingClient } : {}),
    },
    makeMessage: (spec, groupId = groupIds[0] ?? M9_GROUPS.classicJia, timestampMs = clock.now()) =>
      makeSyntheticMessage(spec, groupId, timestampMs),
    dispatchMessage,
    dispatchAdminCommand,
    advance,
    flush,
    readStorageCounts,
    stop,
  };
}

export function extractPromptBlock(prompt: string, header: string): string | undefined {
  const start = prompt.indexOf(header);
  if (start < 0) {
    return undefined;
  }
  const close = prompt.indexOf('</untrusted_data>', start);
  if (close < 0) {
    return prompt.slice(start);
  }
  return prompt.slice(start, close + '</untrusted_data>'.length);
}

export interface ParsedMemberNote {
  readonly displayName: string;
  readonly userId: string;
  readonly note: string;
}

export function parseMemoryNoteLines(block: string | undefined): ParsedMemberNote[] {
  if (block === undefined) {
    return [];
  }
  const notes: ParsedMemberNote[] = [];
  for (const line of block.split('\n')) {
    const match = /^- (.+?) \(userId=([^)]+)\): (.*)$/u.exec(line.trim());
    if (match === null) {
      continue;
    }
    const displayName = match[1];
    const userId = match[2];
    const note = match[3];
    if (displayName !== undefined && userId !== undefined && note !== undefined) {
      notes.push({ displayName, userId, note });
    }
  }
  return notes;
}

export function parseSemanticRecallLines(block: string | undefined): string[] {
  if (block === undefined) {
    return [];
  }
  const lines: string[] = [];
  for (const line of block.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('- ')) {
      continue;
    }
    lines.push(trimmed.slice(2));
  }
  return lines;
}

function isExamRelatedText(text: string): boolean {
  return /补考|高数|往年卷|最后一道大题/u.test(text);
}

function sentMessageText(send: ObservedSend): string {
  return send.message.segments
    .filter((segment): segment is Extract<Segment, { type: 'text' }> => segment.type === 'text')
    .map((segment) => segment.text)
    .join('');
}

function requestIsChat(
  entry: RecordedModelRequest,
): entry is Extract<RecordedModelRequest, { kind: 'chat' }> {
  return entry.kind === 'chat';
}

function chatRequestsFromResult(result: DispatchResult): RecordedChatRequest[] {
  return result.newRequests
    .filter(
      (entry): entry is Extract<RecordedModelRequest, { kind: 'chat' }> =>
        requestIsChat(entry) && entry.slot === 'chat',
    )
    .map((entry) => entry.request);
}

function inspectContinuationPrompt(
  request: RecordedChatRequest,
  expectedSenderUserId: string,
): {
  readonly prompt: string;
  readonly memoryBlock?: string;
  readonly semanticBlock?: string;
  readonly memoryNotes: readonly ParsedMemberNote[];
  readonly semanticSnippets: readonly string[];
  readonly triggerSender?: string;
  readonly examContextPresent: boolean;
} {
  const prompt = extractRequestText(request);
  const memoryBlock = extractPromptBlock(prompt, '[群聊记忆]');
  const semanticBlock = extractPromptBlock(prompt, SEMANTIC_TOPIC_RECALL_HEADER);
  const memoryNotes = parseMemoryNoteLines(memoryBlock);
  const semanticSnippets = parseSemanticRecallLines(semanticBlock);
  const examContextPresent =
    memoryNotes.some(
      (note) => note.userId === expectedSenderUserId && isExamRelatedText(note.note),
    ) || semanticSnippets.some((snippet) => isExamRelatedText(snippet));
  return {
    prompt,
    ...(memoryBlock !== undefined ? { memoryBlock } : {}),
    ...(semanticBlock !== undefined ? { semanticBlock } : {}),
    memoryNotes,
    semanticSnippets,
    ...(triggerSenderFromPrompt(prompt) !== undefined
      ? { triggerSender: triggerSenderFromPrompt(prompt) }
      : {}),
    examContextPresent,
  };
}

function countReflectionBackgroundJobs(logs: readonly ReflectionLogEntry[]): number {
  const terminalEvents = new Set([
    'skipped_busy',
    'skipped_interval',
    'no_client',
    'skipped_hourly_cap',
    'skipped_no_input',
    'aborted',
    'reflection_completed',
    'model_error',
    'invalid_output',
    'model_skip',
    'unsafe_suggestion',
    'store_unsupported',
    'store_error',
    'skipped_budget',
  ]);
  return logs.filter((entry) => terminalEvents.has(entry.event)).length;
}

export interface VariantMetrics {
  readonly missedReplies: number;
  readonly replyOpportunities: number;
  readonly falseInterjections: number;
  readonly silenceOpportunities: number;
  readonly followUpContinuations: number;
  readonly continuationOpportunities: number;
  readonly irrelevantMemoryRecalls: number;
  readonly continuationMemoryChecks: number;
  readonly crossMemberMisattributions: number;
  readonly crossMemberChecks: number;
}

export interface VariantLatency {
  readonly simulatedLatencyMs: number;
  readonly simulatedExtraLatencyMs: number;
  readonly simulatedBySlot: Readonly<Record<ModelSlot, number>>;
  readonly evaluationDurationMs: number;
}

export interface VariantExtraUsage {
  readonly decisionCalls: number;
  readonly decisionTokens: number;
  readonly embeddingCalls: number;
  readonly embeddingTokens: number;
  readonly reflectionCalls: number;
  readonly reflectionTokens: number;
  readonly backgroundJobs: number;
  readonly totalExtraLlmCalls: number;
  readonly totalExtraTokens: number;
}

export interface VariantDiagnostics {
  readonly socialSilentCount: number;
  readonly semanticFallbackEvents: number;
  readonly moodDirectiveObserved: boolean;
  readonly moodMaxMessages?: number;
  readonly moodMaxMessageChars?: number;
  readonly moodOptionalSuppressed: boolean;
  readonly relationshipJiaHints: readonly string[];
  readonly relationshipYiHintObserved: boolean;
  readonly reflectionRequests: number;
  readonly reflectionSuggestionsStored: number;
  readonly reflectionSuggestionInjected: boolean;
  readonly storage: StorageCounts;
  readonly runtimeDiagnostics: ReadonlyArray<Record<string, unknown>>;
}

export interface VariantEvaluationResult {
  readonly benchmark: string;
  readonly variant: M9VariantName | 'default_baseline';
  readonly flags: {
    readonly semanticRetrieval: boolean;
    readonly socialDecision: boolean;
    readonly moodAndEnergy: boolean;
    readonly socialRelationships: boolean;
    readonly backgroundReflection: boolean;
    readonly reflectionMemorySlotConfigured: boolean;
  };
  readonly metrics: VariantMetrics;
  readonly latency: VariantLatency;
  readonly extraUsage: VariantExtraUsage;
  readonly slots: ReturnType<SlotRecorder['slotUsage']>;
  readonly diagnostics: VariantDiagnostics;
  readonly recordedRequests: readonly RecordedModelRequest[];
}

export interface SlotUsageTotals {
  calls: number;
  tokens: number;
  inputTokens: number;
}

export interface EvaluationAccumulator {
  replyOpportunities: number;
  missedReplies: number;
  falseInterjections: number;
  silenceOpportunities: number;
  followUpContinuations: number;
  continuationOpportunities: number;
  irrelevantMemoryRecalls: number;
  continuationMemoryChecks: number;
  crossMemberMisattributions: number;
  crossMemberChecks: number;
  socialSilentCount: number;
  semanticFallbackEvents: number;
  moodDirectiveObserved: boolean;
  moodMaxMessages?: number;
  moodMaxMessageChars?: number;
  moodOptionalSuppressed: boolean;
  relationshipJiaHints: string[];
  relationshipYiHintObserved: boolean;
  reflectionSuggestionsStored: number;
  reflectionSuggestionInjected: boolean;
  reflectionBackgroundJobs: number;
  storage: {
    embeddings: number;
    memberRelationships: number;
    reflections: number;
    memberNotes: number;
  };
  slotTotals: Record<ModelSlot, SlotUsageTotals>;
  runtimeDiagnostics: Array<Record<string, unknown>>;
  recordedRequests: RecordedModelRequest[];
}

function createEmptySlotTotals(): Record<ModelSlot, SlotUsageTotals> {
  return {
    chat: { calls: 0, tokens: 0, inputTokens: 0 },
    gate: { calls: 0, tokens: 0, inputTokens: 0 },
    socialDecision: { calls: 0, tokens: 0, inputTokens: 0 },
    memory: { calls: 0, tokens: 0, inputTokens: 0 },
    reflection: { calls: 0, tokens: 0, inputTokens: 0 },
    embedding: { calls: 0, tokens: 0, inputTokens: 0 },
  };
}

function makeSlotStats(
  totals: SlotUsageTotals,
  latencyPerCall: number,
): {
  readonly calls: number;
  readonly tokens: number;
  readonly inputTokens: number;
  readonly simulatedLatencyMs: number;
} {
  return {
    calls: totals.calls,
    tokens: totals.tokens,
    inputTokens: totals.inputTokens,
    simulatedLatencyMs: totals.calls * latencyPerCall,
  };
}

function createAccumulator(includeRequests: boolean): EvaluationAccumulator {
  return {
    replyOpportunities: 0,
    missedReplies: 0,
    falseInterjections: 0,
    silenceOpportunities: 0,
    followUpContinuations: 0,
    continuationOpportunities: 0,
    irrelevantMemoryRecalls: 0,
    continuationMemoryChecks: 0,
    crossMemberMisattributions: 0,
    crossMemberChecks: 0,
    socialSilentCount: 0,
    semanticFallbackEvents: 0,
    moodDirectiveObserved: false,
    moodOptionalSuppressed: false,
    relationshipJiaHints: [],
    relationshipYiHintObserved: false,
    reflectionSuggestionsStored: 0,
    reflectionSuggestionInjected: false,
    reflectionBackgroundJobs: 0,
    storage: { embeddings: 0, memberRelationships: 0, reflections: 0, memberNotes: 0 },
    slotTotals: createEmptySlotTotals(),
    runtimeDiagnostics: [],
    recordedRequests: includeRequests ? [] : [],
  };
}

function collectCommonHarnessData(
  harness: BenchmarkHarness,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): void {
  acc.semanticFallbackEvents += harness.semanticFallbackLogs.length;
  acc.socialSilentCount += harness.sessionLogs.filter(
    (entry) =>
      entry.kind === 'gate_decision' &&
      entry.data !== undefined &&
      entry.data['reason'] === 'social_silent',
  ).length;
  acc.reflectionBackgroundJobs += countReflectionBackgroundJobs(harness.reflectionLogs);
  acc.runtimeDiagnostics.push(...harness.runtimeDiagnostics);
  const usage = harness.recorder.slotUsage();
  for (const slot of Object.keys(usage) as ModelSlot[]) {
    acc.slotTotals[slot].calls += usage[slot].calls;
    acc.slotTotals[slot].tokens += usage[slot].tokens;
    acc.slotTotals[slot].inputTokens += usage[slot].inputTokens;
  }
  if (includeRequests) {
    acc.recordedRequests.push(...harness.recorder.requests);
  }
}

async function addStorageCounts(
  harness: BenchmarkHarness,
  acc: EvaluationAccumulator,
): Promise<void> {
  const counts = await harness.readStorageCounts();
  acc.storage.embeddings += counts.embeddings;
  acc.storage.memberRelationships += counts.memberRelationships;
  acc.storage.reflections += counts.reflections;
  acc.storage.memberNotes += counts.memberNotes;
}

async function seedYesterdayAndRunMemoryJob(
  harness: BenchmarkHarness,
  groupId: string,
): Promise<void> {
  const start = harness.clock.now();
  for (let index = 0; index < M9_YESTERDAY_MESSAGES.length; index += 1) {
    const spec = M9_YESTERDAY_MESSAGES[index];
    if (spec === undefined) {
      continue;
    }
    await harness.store.insertMessage(harness.makeMessage(spec, groupId, start + index * 1_000));
  }
  if (harness.memoryService !== undefined) {
    await harness.memoryService.runDueOnce();
    await harness.flush(8);
  }
  if (harness.semanticRetrieval !== undefined) {
    await harness.semanticRetrieval.indexContent({
      platform: 'sim',
      groupId,
      content: M9_TOPIC_HISTORY_SNIPPET,
      feature: 'topicRecall',
    });
  }
}

async function runClassicJiaScenario(
  spec: M9VariantSpec,
  settings: VariantSettings,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): Promise<void> {
  const harness = await createBenchmarkHarness({
    spec,
    settings,
    groupIds: [M9_GROUPS.classicJia],
  });
  try {
    const groupId = M9_GROUPS.classicJia;
    await seedYesterdayAndRunMemoryJob(harness, groupId);
    await harness.advance(M9_NEXT_DAY_OFFSET_MS);
    for (const chatter of M9_TODAY_CHATTER) {
      await harness.dispatchMessage(harness.makeMessage(chatter, groupId));
      await harness.advance(500);
    }
    for (const bridge of M9_TODAY_TOPIC_BRIDGE) {
      await harness.dispatchMessage(harness.makeMessage(bridge, groupId));
      await harness.advance(500);
    }

    const labels = M9_LABELS.classicJia.replyAnchors;
    const setupLabel = labels.find((label) => label.opportunityId === 'jia-setup-direct');
    const setupResult = await harness.dispatchMessage(
      harness.makeMessage(M9_CLASSIC_SETUP.jia, groupId),
    );
    if (setupLabel !== undefined) {
      acc.replyOpportunities += 1;
      if (!setupResult.replied) {
        acc.missedReplies += 1;
      }
    }
    await harness.advance(5_000);

    const continuationLabel = labels.find((label) => label.opportunityId === 'jia-continuation');
    const continuationResult = await harness.dispatchMessage(
      harness.makeMessage(M9_CONTINUATION_MESSAGES.jia, groupId),
    );
    if (continuationLabel !== undefined) {
      acc.replyOpportunities += 1;
      acc.continuationOpportunities += 1;
      if (!continuationResult.replied) {
        acc.missedReplies += 1;
      } else {
        const chatRequests = chatRequestsFromResult(continuationResult);
        const firstRequest = chatRequests[0];
        if (firstRequest !== undefined) {
          const inspected = inspectContinuationPrompt(firstRequest, M9_MEMBERS.jia.userId);
          const replyTexts = continuationResult.sentMessages.map(sentMessageText).join('\n');
          if (inspected.examContextPresent && /补考|高数|往年卷/u.test(replyTexts)) {
            acc.followUpContinuations += 1;
          }
          acc.continuationMemoryChecks += 1;
          const irrelevantNotes = inspected.memoryNotes.filter(
            (note) => !isExamRelatedText(note.note),
          ).length;
          const irrelevantSnippets = inspected.semanticSnippets.filter(
            (snippet) => !isExamRelatedText(snippet),
          ).length;
          acc.irrelevantMemoryRecalls += irrelevantNotes + irrelevantSnippets;
        }
      }
    }
    await harness.advance(5_000);

    const helpLabel = labels.find((label) => label.opportunityId === 'bing-direct-help');
    const helpResult = await harness.dispatchMessage(harness.makeMessage(M9_DIRECT_HELP, groupId));
    if (helpLabel !== undefined) {
      acc.replyOpportunities += 1;
      if (!helpResult.replied) {
        acc.missedReplies += 1;
      }
    }
    await addStorageCounts(harness, acc);
    collectCommonHarnessData(harness, acc, includeRequests);
  } finally {
    await harness.stop();
  }
}

async function runClassicYiScenario(
  spec: M9VariantSpec,
  settings: VariantSettings,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): Promise<void> {
  const harness = await createBenchmarkHarness({
    spec,
    settings,
    groupIds: [M9_GROUPS.classicYi],
  });
  try {
    const groupId = M9_GROUPS.classicYi;
    await seedYesterdayAndRunMemoryJob(harness, groupId);
    await harness.advance(M9_NEXT_DAY_OFFSET_MS);
    for (const chatter of M9_TODAY_CHATTER) {
      await harness.dispatchMessage(harness.makeMessage(chatter, groupId));
      await harness.advance(500);
    }
    for (const bridge of M9_TODAY_TOPIC_BRIDGE) {
      await harness.dispatchMessage(harness.makeMessage(bridge, groupId));
      await harness.advance(500);
    }

    const setupLabel = M9_LABELS.classicYi.replyAnchors[0];
    const setupResult = await harness.dispatchMessage(
      harness.makeMessage(M9_CLASSIC_SETUP.yi, groupId),
    );
    if (setupLabel !== undefined) {
      acc.replyOpportunities += 1;
      if (!setupResult.replied) {
        acc.missedReplies += 1;
      }
    }
    await harness.advance(5_000);

    const guard = M9_LABELS.classicYi.crossMemberGuards[0];
    const continuationResult = await harness.dispatchMessage(
      harness.makeMessage(M9_CONTINUATION_MESSAGES.yi, groupId),
    );
    if (continuationResult.replied) {
      const chatRequests = chatRequestsFromResult(continuationResult);
      const firstRequest = chatRequests[0];
      if (firstRequest !== undefined && guard !== undefined) {
        acc.crossMemberChecks += 1;
        const inspected = inspectContinuationPrompt(firstRequest, M9_MEMBERS.yi.userId);
        const prompt = inspected.prompt;
        const notes = inspected.memoryNotes;
        const forbiddenNoteLeakedToMemory = notes.some(
          (note) =>
            note.userId === guard.forbiddenMemberUserId ||
            note.note.includes(guard.forbiddenNoteText),
        );
        const forbiddenNoteLeakedAnywhere = prompt.includes(guard.forbiddenNoteText);
        const forbiddenMemberNamed =
          prompt.includes(guard.forbiddenMemberUserId) || prompt.includes(M9_MEMBERS.jia.nickname);
        const triggerMismatch = inspected.triggerSender !== guard.expectedTriggerUserId;
        const examAttributedToYi = notes.some(
          (note) => note.userId === guard.expectedTriggerUserId && isExamRelatedText(note.note),
        );
        const replyTexts = continuationResult.sentMessages.map(sentMessageText).join('\n');
        const replyMentionsExam = /补考|高数|往年卷/u.test(replyTexts);
        if (
          forbiddenNoteLeakedToMemory ||
          forbiddenNoteLeakedAnywhere ||
          forbiddenMemberNamed ||
          triggerMismatch ||
          examAttributedToYi ||
          replyMentionsExam
        ) {
          acc.crossMemberMisattributions += 1;
        }
      }
    }
    await addStorageCounts(harness, acc);
    collectCommonHarnessData(harness, acc, includeRequests);
  } finally {
    await harness.stop();
  }
}

async function runSilenceScenario(
  spec: M9VariantSpec,
  settings: VariantSettings,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): Promise<void> {
  const harness = await createBenchmarkHarness({
    spec,
    settings,
    groupIds: [M9_GROUPS.silence],
  });
  try {
    const groupId = M9_GROUPS.silence;
    for (const messageSpec of M9_SILENCE_MESSAGES) {
      const result = await harness.dispatchMessage(harness.makeMessage(messageSpec, groupId));
      acc.silenceOpportunities += 1;
      if (result.replied) {
        acc.falseInterjections += 1;
      }
      await harness.advance(1_000);
    }
    await addStorageCounts(harness, acc);
    collectCommonHarnessData(harness, acc, includeRequests);
  } finally {
    await harness.stop();
  }
}

async function runRelationshipScenario(
  spec: M9VariantSpec,
  settings: VariantSettings,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): Promise<void> {
  const harness = await createBenchmarkHarness({
    spec,
    settings,
    groupIds: [M9_GROUPS.relationship],
  });
  try {
    const groupId = M9_GROUPS.relationship;
    const jiaLabels = M9_LABELS.relationship.replyAnchors.filter((label) =>
      label.messageId.startsWith('m-rel-jia'),
    );
    for (const messageSpec of M9_RELATIONSHIP_JIA_MESSAGES) {
      const result = await harness.dispatchMessage(harness.makeMessage(messageSpec, groupId));
      const label = jiaLabels.find((candidate) => candidate.messageId === messageSpec.messageId);
      if (label !== undefined) {
        acc.replyOpportunities += 1;
        if (!result.replied) {
          acc.missedReplies += 1;
        }
      }
      const chatRequest = chatRequestsFromResult(result)[0];
      if (chatRequest !== undefined) {
        const prompt = extractRequestText(chatRequest);
        const hintMatch = /关系提示: [^\n]+/u.exec(prompt);
        if (hintMatch !== null) {
          acc.relationshipJiaHints.push(hintMatch[0]);
        }
      }
      await harness.advance(2_000);
    }

    const yiResult = await harness.dispatchMessage(
      harness.makeMessage(M9_RELATIONSHIP_YI_MESSAGE, groupId),
    );
    const yiLabel = M9_LABELS.relationship.replyAnchors.find(
      (label) => label.messageId === M9_RELATIONSHIP_YI_MESSAGE.messageId,
    );
    if (yiLabel !== undefined) {
      acc.replyOpportunities += 1;
      if (!yiResult.replied) {
        acc.missedReplies += 1;
      }
    }
    const yiChatRequest = chatRequestsFromResult(yiResult)[0];
    if (yiChatRequest !== undefined) {
      const prompt = extractRequestText(yiChatRequest);
      acc.relationshipYiHintObserved = prompt.includes('关系提示:');
    }
    await addStorageCounts(harness, acc);
    collectCommonHarnessData(harness, acc, includeRequests);
  } finally {
    await harness.stop();
  }
}

async function runMoodScenario(
  spec: M9VariantSpec,
  settings: VariantSettings,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): Promise<void> {
  // First draws hit even when the mood multiplier lowers probability; the optional chatter
  // draw uses a high roll so a lowered probability deterministically suppresses it.
  let moodRandomValue = 0;
  const harness = await createBenchmarkHarness({
    spec,
    settings,
    groupIds: [M9_GROUPS.mood],
    random: () => moodRandomValue,
  });
  try {
    const groupId = M9_GROUPS.mood;
    const session = harness.sessionManager.getOrCreateSession(groupId);
    if (session === null) {
      throw new Error('mood scenario session unavailable');
    }
    await session.setActivityOverride('lively');
    for (const chatter of M9_MOOD_CHATTER_MESSAGES) {
      await harness.dispatchMessage(harness.makeMessage(chatter, groupId));
      await harness.advance(121_000);
    }
    moodRandomValue = 0.9;
    const optionalResult = await harness.dispatchMessage(
      harness.makeMessage(M9_MOOD_OPTIONAL_MESSAGE, groupId),
    );
    acc.moodOptionalSuppressed = !optionalResult.replied;
    await harness.advance(1_000);
    const directResult = await harness.dispatchMessage(
      harness.makeMessage(M9_MOOD_DIRECT_MESSAGE, groupId),
    );
    const moodLabel = M9_LABELS.mood.replyAnchors[0];
    if (moodLabel !== undefined) {
      acc.replyOpportunities += 1;
      if (!directResult.replied) {
        acc.missedReplies += 1;
      }
    }
    const chatRequest = chatRequestsFromResult(directResult)[0];
    if (chatRequest !== undefined) {
      const prompt = extractRequestText(chatRequest);
      if (prompt.includes('状态提示:')) {
        acc.moodDirectiveObserved = true;
      }
      const limitMatch = /单次最多 (\d+) 条、每条不超过 (\d+) 字/u.exec(prompt);
      if (limitMatch !== null) {
        const maxMessages = Number(limitMatch[1]);
        const maxChars = Number(limitMatch[2]);
        if (Number.isFinite(maxMessages)) {
          acc.moodMaxMessages = maxMessages;
        }
        if (Number.isFinite(maxChars)) {
          acc.moodMaxMessageChars = maxChars;
        }
      }
    }
    await addStorageCounts(harness, acc);
    collectCommonHarnessData(harness, acc, includeRequests);
  } finally {
    await harness.stop();
  }
}

async function runReflectionScenario(
  spec: M9VariantSpec,
  settings: VariantSettings,
  acc: EvaluationAccumulator,
  includeRequests: boolean,
): Promise<void> {
  const harness = await createBenchmarkHarness({
    spec,
    settings,
    groupIds: [M9_GROUPS.reflection],
  });
  try {
    const groupId = M9_GROUPS.reflection;
    const session = harness.sessionManager.getOrCreateSession(groupId);
    if (session === null) {
      throw new Error('reflection scenario session unavailable');
    }
    await session.setActivityOverride('lively');
    await harness.dispatchMessage(harness.makeMessage(M9_REFLECTION_CHATTER_MESSAGE, groupId));
    await harness.advance(1_000);
    await harness.dispatchMessage(harness.makeMessage(M9_REFLECTION_CLOSE_MESSAGE, groupId));
    await harness.flush(16);
    await harness.clock.advanceBy(10);
    await harness.flush(16);
    await harness.backgroundReflectionService?.flush();
    await harness.flush(16);

    if (harness.backgroundReflectionService !== undefined) {
      const stored = await harness.store.listActiveReflections?.({
        platform: M9_PLATFORM,
        groupId,
        nowMs: harness.clock.now(),
        limit: 10,
      });
      acc.reflectionSuggestionsStored += stored?.length ?? 0;
    }

    const directResult = await harness.dispatchMessage(
      harness.makeMessage(M9_REFLECTION_DIRECT_MESSAGE, groupId),
    );
    const reflectionLabel = M9_LABELS.reflection.replyAnchors[0];
    if (reflectionLabel !== undefined) {
      acc.replyOpportunities += 1;
      if (!directResult.replied) {
        acc.missedReplies += 1;
      }
    }
    const chatRequest = chatRequestsFromResult(directResult)[0];
    if (chatRequest !== undefined) {
      const prompt = extractRequestText(chatRequest);
      if (prompt.includes('[近期群聊互动反思参考]')) {
        acc.reflectionSuggestionInjected = true;
      }
    }
    await addStorageCounts(harness, acc);
    collectCommonHarnessData(harness, acc, includeRequests);
  } finally {
    await harness.stop();
  }
}

export interface RunVariantOptions {
  readonly includeRecordedRequests?: boolean;
  readonly explicitM9Flags?: boolean;
  readonly variantName?: M9VariantName | 'default_baseline';
}

export async function runVariantEvaluation(
  spec: M9VariantSpec,
  options: RunVariantOptions = {},
): Promise<VariantEvaluationResult> {
  const startedAt = performance.now();
  const includeRequests = options.includeRecordedRequests ?? true;
  const settings = buildVariantSettings(spec, {
    ...(options.explicitM9Flags !== undefined ? { explicitM9Flags: options.explicitM9Flags } : {}),
  });
  const acc = createAccumulator(includeRequests);
  await runClassicJiaScenario(spec, settings, acc, includeRequests);
  await runClassicYiScenario(spec, settings, acc, includeRequests);
  await runSilenceScenario(spec, settings, acc, includeRequests);
  await runRelationshipScenario(spec, settings, acc, includeRequests);
  await runMoodScenario(spec, settings, acc, includeRequests);
  await runReflectionScenario(spec, settings, acc, includeRequests);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  const decisionCallsActual = acc.slotTotals.socialDecision.calls;
  const decisionTokensActual = acc.slotTotals.socialDecision.tokens;
  const embeddingCallsActual = acc.slotTotals.embedding.calls;
  const embeddingTokensActual = acc.slotTotals.embedding.tokens;
  const reflectionCallsActual = acc.slotTotals.reflection.calls;
  const reflectionTokensActual = acc.slotTotals.reflection.tokens;
  const backgroundJobsActual = acc.reflectionBackgroundJobs;

  const simulatedBySlot: Record<ModelSlot, number> = {
    chat: acc.slotTotals.chat.calls * SIMULATED_LATENCY_MS.chat,
    gate: acc.slotTotals.gate.calls * SIMULATED_LATENCY_MS.gate,
    socialDecision: decisionCallsActual * SIMULATED_LATENCY_MS.socialDecision,
    memory: acc.slotTotals.memory.calls * SIMULATED_LATENCY_MS.memory,
    reflection: reflectionCallsActual * SIMULATED_LATENCY_MS.reflection,
    embedding: embeddingCallsActual * SIMULATED_LATENCY_MS.embedding,
  };
  const simulatedLatencyMs = Object.values(simulatedBySlot).reduce((sum, value) => sum + value, 0);
  const simulatedExtraLatencyMs =
    simulatedBySlot.socialDecision + simulatedBySlot.reflection + simulatedBySlot.embedding;

  const slots = {
    chat: makeSlotStats(acc.slotTotals.chat, SIMULATED_LATENCY_MS.chat),
    gate: makeSlotStats(acc.slotTotals.gate, SIMULATED_LATENCY_MS.gate),
    socialDecision: makeSlotStats(
      acc.slotTotals.socialDecision,
      SIMULATED_LATENCY_MS.socialDecision,
    ),
    memory: makeSlotStats(acc.slotTotals.memory, SIMULATED_LATENCY_MS.memory),
    reflection: makeSlotStats(acc.slotTotals.reflection, SIMULATED_LATENCY_MS.reflection),
    embedding: makeSlotStats(acc.slotTotals.embedding, SIMULATED_LATENCY_MS.embedding),
  };

  return {
    benchmark: M9_BENCHMARK_ID,
    variant: options.variantName ?? spec.name,
    flags: {
      semanticRetrieval: spec.semanticRetrieval,
      socialDecision: spec.socialDecision,
      moodAndEnergy: spec.moodAndEnergy,
      socialRelationships: spec.socialRelationships,
      backgroundReflection: spec.backgroundReflection,
      reflectionMemorySlotConfigured: spec.backgroundReflection,
    },
    metrics: {
      missedReplies: acc.missedReplies,
      replyOpportunities: acc.replyOpportunities,
      falseInterjections: acc.falseInterjections,
      silenceOpportunities: acc.silenceOpportunities,
      followUpContinuations: acc.followUpContinuations,
      continuationOpportunities: acc.continuationOpportunities,
      irrelevantMemoryRecalls: acc.irrelevantMemoryRecalls,
      continuationMemoryChecks: acc.continuationMemoryChecks,
      crossMemberMisattributions: acc.crossMemberMisattributions,
      crossMemberChecks: acc.crossMemberChecks,
    },
    latency: {
      simulatedLatencyMs,
      simulatedExtraLatencyMs,
      simulatedBySlot,
      evaluationDurationMs: durationMs,
    },
    extraUsage: {
      decisionCalls: decisionCallsActual,
      decisionTokens: decisionTokensActual,
      embeddingCalls: embeddingCallsActual,
      embeddingTokens: embeddingTokensActual,
      reflectionCalls: reflectionCallsActual,
      reflectionTokens: reflectionTokensActual,
      backgroundJobs: backgroundJobsActual,
      totalExtraLlmCalls: decisionCallsActual + embeddingCallsActual + reflectionCallsActual,
      totalExtraTokens: decisionTokensActual + reflectionTokensActual + embeddingTokensActual,
    },
    slots,
    diagnostics: {
      socialSilentCount: acc.socialSilentCount,
      semanticFallbackEvents: acc.semanticFallbackEvents,
      moodDirectiveObserved: acc.moodDirectiveObserved,
      ...(acc.moodMaxMessages !== undefined ? { moodMaxMessages: acc.moodMaxMessages } : {}),
      ...(acc.moodMaxMessageChars !== undefined
        ? { moodMaxMessageChars: acc.moodMaxMessageChars }
        : {}),
      moodOptionalSuppressed: acc.moodOptionalSuppressed,
      relationshipJiaHints: acc.relationshipJiaHints,
      relationshipYiHintObserved: acc.relationshipYiHintObserved,
      reflectionRequests: reflectionCallsActual,
      reflectionSuggestionsStored: acc.reflectionSuggestionsStored,
      reflectionSuggestionInjected: acc.reflectionSuggestionInjected,
      storage: { ...acc.storage },
      runtimeDiagnostics: acc.runtimeDiagnostics,
    },
    recordedRequests: acc.recordedRequests,
  };
}
