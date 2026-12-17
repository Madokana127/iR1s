import { ManualClock } from '../../src/adapters/sim/clock.js';
import {
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type BehaviorConfig,
  type HumanizeConfig,
} from '../../src/config/index.js';
import type {
  AdapterEvent,
  AdapterEventHandler,
  SendMessageResult,
  Unsubscribe,
} from '../../src/core/adapter.js';
import { BudgetLedger } from '../../src/core/budget.js';
import type { ChatMessage, OutgoingMessage, Platform, Segment } from '../../src/core/events.js';
import { SpeakGate } from '../../src/core/gate.js';
import { extractPersonaAliases, type Persona } from '../../src/core/persona.js';
import { Responder } from '../../src/core/responder.js';
import { SemanticJudge } from '../../src/core/semantic-judge.js';
import { SendScheduler } from '../../src/core/send.js';
import { GroupSessionManager, type SessionLogEntry } from '../../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../../src/llm/index.js';
import { SqliteStore } from '../../src/store/index.js';
import type {
  ReplayDecisionPoint,
  ReplayInput,
  ReplayMessageEvent,
  ReplayScenario,
} from './replay.js';
import type { Target } from './scorer.js';

export type ReplayPolicyName = 'default' | 'm7-candidate';

export interface ReplayFakeModelOptions {
  readonly responder?: 'send' | 'silent' | 'error' | 'hang';
  readonly semantic?: 'silent' | 'wait' | 'observe' | 'respond_now';
  readonly preSend?: 'still_valid' | 'already_answered' | 'topic_ended' | 'observe';
  readonly replyText?: string;
  readonly replyTarget?: 'trigger' | 'first';
  readonly responderMessages?: 'single' | 'double';
}

export interface ReplayPrediction {
  readonly opportunityId: string;
  readonly decision: 'reply' | 'silence';
  readonly target: Target;
}

export interface PolicyReplayStats {
  readonly scenarios: number;
  readonly decisionPoints: number;
  readonly predictions: number;
  readonly replyPredictions: number;
  readonly silencePredictions: number;
  readonly missingPredictions: number;
  readonly adapterSends: number;
  readonly matchedSends: number;
  readonly wrongTargetSends: number;
  readonly multiSendOpportunities: number;
  readonly unmatchedSends: number;
  readonly windowSilences: number;
  readonly fakeLlmCalls: number;
  readonly logs: number;
  readonly alignmentClean: boolean;
}

export interface PolicyReplayResult {
  readonly policy: ReplayPolicyName;
  readonly predictions: readonly ReplayPrediction[];
  readonly stats: PolicyReplayStats;
}

export interface ReplayRunOptions {
  readonly fakeModel?: ReplayFakeModelOptions;
  readonly randomSeed?: number;
}

const DEFAULT_RANDOM_SEED = 0x5eed1234;
const SETTLE_MARGIN_MS = 30_000;
const CLOCK_STEP_MS = 1_000;

// Fixed deterministic fake model used identically for both policies. It never reads labels
// or expected outcomes: responder output quotes the real trigger short id from the prompt,
// semantic judge is silent by default, and pre-send judge keeps the plan valid by default.
const DEFAULT_FAKE_MODEL: Required<ReplayFakeModelOptions> = {
  responder: 'send',
  semantic: 'silent',
  preSend: 'still_valid',
  replyText: '离线合成假回复',
  replyTarget: 'trigger',
  responderMessages: 'single',
};

interface EventMetadata {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly userId: string;
  readonly timestampMs: number;
}

interface ObservedSend {
  readonly groupId: string;
  readonly message: OutgoingMessage;
  readonly messageId: string;
  readonly timestampMs: number;
}

interface ScenarioReplayResult {
  readonly predictions: readonly ReplayPrediction[];
  readonly decisionPointCount: number;
  readonly replyPredictions: number;
  readonly silencePredictions: number;
  readonly missingPredictions: number;
  readonly adapterSends: number;
  readonly matchedSends: number;
  readonly wrongTargetSends: number;
  readonly multiSendOpportunities: number;
  readonly unmatchedSends: number;
  readonly windowSilences: number;
  readonly fakeLlmCalls: number;
  readonly logs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function targetKey(target: Target): string {
  return `${target.groupId}\u0000${target.messageId}\u0000${target.userId}`;
}

function eventKey(platform: Platform, groupId: string, messageId: string): string {
  return `${platform}\u0000${groupId}\u0000${messageId}`;
}

function toPlatform(value: string): Platform {
  if (value === 'sim' || value === 'qqbot' || value === 'onebot11') {
    return value;
  }
  throw new Error(`unsupported replay platform: ${value}`);
}

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function buildPersona(scenario: ReplayScenario): Persona {
  const selfMessage = scenario.events.find(
    (event): event is ReplayMessageEvent => event.kind === 'message' && event.isSelf,
  );
  const name = scenario.persona?.name ?? selfMessage?.sender.nickname ?? '群友';
  return {
    name,
    personality: '离线回放使用的合成人设',
    style: '简短口语化',
    examples: [],
    taboos: scenario.persona?.taboos ?? [],
    interests: (scenario.persona?.interests ?? []).map((interest) => ({
      label: interest,
      keywords: [interest],
    })),
    source: 'offline-synthetic-replay',
  };
}

/**
 * Default policy keeps all M7 flags at their production defaults (disabled).
 * Candidate policy enables M7-1..M7-4 with the same default timing/bounds values.
 */
function buildBehavior(policy: ReplayPolicyName): BehaviorConfig {
  const defaults = createDefaultBehaviorConfig();
  if (policy === 'default') {
    return defaults;
  }
  return {
    ...defaults,
    conversationContinuation: { ...defaults.conversationContinuation, enabled: true },
    semanticJudgment: { ...defaults.semanticJudgment, enabled: true },
    dynamicTiming: { ...defaults.dynamicTiming, enabled: true },
    personaParticipation: { ...defaults.personaParticipation, enabled: true },
  };
}

function buildHumanize(): HumanizeConfig {
  const defaults = createDefaultHumanizeConfig();
  return {
    ...defaults,
    firstDelayBaseMs: 0,
    firstDelayPerCharMs: 0,
    firstDelayMaxMs: 0,
    nextDelayBaseMs: 0,
    nextDelayPerCharMs: 0,
    nextDelayMaxMs: 0,
    replyProbabilityWhenMentioned: 1,
    replyProbabilityWhenOlder: 1,
    replyProbabilityAmbient: 1,
    atProbabilityWhenMentioned: 0,
    atProbabilityWhenOlder: 0,
    atProbabilityAmbient: 0,
  };
}

function extractUserText(request: LlmChatRequest): string {
  const parts: string[] = [];
  for (const message of request.messages) {
    if (message.role !== 'user') {
      continue;
    }
    if (typeof message.content === 'string') {
      parts.push(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part.type === 'text') {
        parts.push(part.text);
      }
    }
  }
  return parts.join('\n');
}

class DeterministicFakeLlm implements LlmClient {
  public readonly provider = 'offline-fake-llm';
  public readonly kind = 'openai' as const;
  public readonly model = 'offline-fake-model';
  public calls = 0;
  private readonly options: Required<ReplayFakeModelOptions>;

  constructor(options: Required<ReplayFakeModelOptions>) {
    this.options = options;
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.calls += 1;
    const system = request.system ?? '';
    if (system.includes('发送前复判器')) {
      return Promise.resolve(this.preSendResponse());
    }
    if (system.includes('语义参与判断器')) {
      return Promise.resolve(this.semanticResponse(request));
    }
    const hasResponderTools = request.tools?.some((tool) => tool.name === 'send_messages') === true;
    if (hasResponderTools) {
      if (this.options.responder === 'error') {
        return Promise.reject(new Error('offline fake model error'));
      }
      if (this.options.responder === 'hang') {
        return new Promise<LlmChatResponse>(() => undefined);
      }
      return Promise.resolve(this.responderResponse(request));
    }
    throw new Error('offline fake model received an unexpected request type');
  }

  private usage(): NonNullable<LlmChatResponse['usage']> {
    return { inputTokens: 80, outputTokens: 20, totalTokens: 100 };
  }

  private preSendResponse(): LlmChatResponse {
    const payload =
      this.options.preSend === 'still_valid'
        ? { status: 'still_valid', evidenceStrength: 'none', newInfoRelation: 'unrelated' }
        : this.options.preSend === 'already_answered'
          ? {
              status: 'already_answered',
              evidenceStrength: 'strong',
              newInfoRelation: 'same_topic',
            }
          : this.options.preSend === 'topic_ended'
            ? { status: 'topic_ended', evidenceStrength: 'strong', newInfoRelation: 'same_topic' }
            : { status: 'observe', evidenceStrength: 'weak', newInfoRelation: 'same_topic' };
    return {
      text: JSON.stringify(payload),
      toolCalls: [],
      stopReason: 'stop',
      usage: this.usage(),
    };
  }

  private semanticResponse(request: LlmChatRequest): LlmChatResponse {
    const prompt = extractUserText(request);
    const candidateRef = /当前待判消息代号: (m\d+)/u.exec(prompt)?.[1];
    const base = {
      evidenceStrength: 'none',
      intent: 'chitchat',
      topicRelation: 'unrelated',
      target: 'other_member',
    };
    let payload: Record<string, unknown>;
    if (this.options.semantic === 'respond_now' && candidateRef !== undefined) {
      payload = {
        ...base,
        target: 'me',
        topicRelation: 'bot_thread_continuation',
        evidenceStrength: 'strong',
        intent: 'answer_question',
        decision: 'respond_now',
        targetMessageRef: candidateRef,
      };
    } else if (this.options.semantic === 'wait') {
      payload = { ...base, decision: 'wait' };
    } else if (this.options.semantic === 'observe') {
      payload = { ...base, decision: 'observe' };
    } else {
      payload = { ...base, decision: 'silent' };
    }
    return {
      text: JSON.stringify(payload),
      toolCalls: [],
      stopReason: 'stop',
      usage: this.usage(),
    };
  }

  private responderResponse(request: LlmChatRequest): LlmChatResponse {
    const callId = `offline-tool-${this.calls}`;
    if (this.options.responder === 'silent') {
      return {
        text: '',
        toolCalls: [
          { id: callId, name: 'stay_silent', arguments: { reason: 'offline fake silence' } },
        ],
        stopReason: 'tool_use',
        usage: this.usage(),
      };
    }
    const prompt = extractUserText(request);
    const triggerMatch = /触发消息: #(\d+) \| 发送者 userId=([^\s]+)/u.exec(prompt);
    const shortId = this.options.replyTarget === 'first' ? '1' : triggerMatch?.[1];
    const firstMessage: Record<string, unknown> = {
      text: this.options.replyText,
      ...(shortId !== undefined ? { replyToMessageId: `#${shortId}` } : {}),
    };
    const messages: Array<Record<string, unknown>> =
      this.options.responderMessages === 'double'
        ? [firstMessage, { text: '第二条独立消息' }]
        : [firstMessage];
    return {
      text: '',
      toolCalls: [{ id: callId, name: 'send_messages', arguments: { messages } }],
      stopReason: 'tool_use',
      usage: this.usage(),
    };
  }
}

class IsolatedFakeAdapter {
  public readonly platform: Platform = 'sim';
  public readonly selfUserId: string;
  public readonly sends: ObservedSend[] = [];
  private readonly clock: ManualClock;
  private counter = 0;

  constructor(selfUserId: string, clock: ManualClock) {
    this.selfUserId = selfUserId;
    this.clock = clock;
  }

  onEvent(handler: AdapterEventHandler): Unsubscribe {
    void handler;
    return () => undefined;
  }

  getSendPolicy(): { readonly mode: 'free' } {
    return { mode: 'free' };
  }

  sendGroupMessage(groupId: string, message: OutgoingMessage): Promise<SendMessageResult> {
    this.counter += 1;
    const messageId = `offline-sent-${this.counter}`;
    this.sends.push({ groupId, message, messageId, timestampMs: this.clock.now() });
    return Promise.resolve({ messageId, timestamp: this.clock.now(), status: 'confirmed' });
  }
}

function toChatMessage(event: ReplayMessageEvent, baseTimestampMs: number): ChatMessage {
  const segments: Segment[] = event.segments.map((segment) =>
    segment.type === 'text'
      ? { type: 'text', text: segment.text }
      : {
          type: 'at',
          userId: segment.userId,
          ...(segment.name !== undefined ? { name: segment.name } : {}),
        },
  );
  return {
    platform: toPlatform(event.platform),
    groupId: event.groupId,
    messageId: event.messageId,
    sender: { userId: event.sender.userId, nickname: event.sender.nickname },
    timestamp: baseTimestampMs + event.atMs,
    segments,
    isSelf: event.isSelf,
    ...(event.replyToMessageId !== undefined ? { replyToMessageId: event.replyToMessageId } : {}),
  };
}

function toAdapterEvent(
  event: ReplayScenario['events'][number],
  baseTimestampMs: number,
): AdapterEvent {
  if (event.kind === 'message') {
    return { type: 'message.created', message: toChatMessage(event, baseTimestampMs) };
  }
  return {
    type: 'message.recalled',
    platform: toPlatform(event.platform),
    groupId: event.groupId,
    messageId: event.messageId,
    operatorId: event.recalledBy,
    timestamp: baseTimestampMs + event.atMs,
  };
}

function buildEventMetadata(scenario: ReplayScenario): Map<string, EventMetadata> {
  const metadata = new Map<string, EventMetadata>();
  for (const event of scenario.events) {
    if (event.kind !== 'message') {
      continue;
    }
    const platform = toPlatform(event.platform);
    metadata.set(eventKey(platform, event.groupId, event.messageId), {
      platform,
      groupId: event.groupId,
      messageId: event.messageId,
      userId: event.sender.userId,
      timestampMs: event.atMs,
    });
  }
  return metadata;
}

interface TurnTrigger {
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
}

interface TurnFinishedTrace {
  readonly reason: string;
  readonly sentCount: number;
  readonly timestampMs: number;
}

interface TurnOutcomeTrace {
  readonly platform: Platform;
  readonly groupId: string;
  readonly turnId: number;
  readonly triggerMessageId: string;
  readonly startedMs: number;
  finished?: TurnFinishedTrace;
}

interface LogTurns {
  readonly turns: ReadonlyMap<string, TurnTrigger>;
  readonly sendTurns: ReadonlyMap<string, string>;
  readonly outcomes: readonly TurnOutcomeTrace[];
}

const UNHEALTHY_REASON_PATTERN =
  /(error|timeout|unknown|unavailable|cancel(?:led)?|send_rejected|send_skipped|sticker_send_failed|group_muted|group_removed|admin_muted|session_stopped|plan_invalidated|second_plan_invalidated|post_segmentation_policy_rejected|message_updated)/i;

const TURN_SILENCE_REASONS = new Set([
  'stay_silent',
  'responder_silent',
  'no_sendable_sticker',
  'dedup_all_dropped',
  'pre_send_already_answered',
  'pre_send_topic_ended',
  'pre_send_observe',
  'pre_send_unconfirmed',
  'message_recalled',
  'trigger_recalled',
  'continuation_evidence_recalled',
  'context_message_recalled',
  'group_rate_limit',
  'mention_quota_exceeded',
  'daily_send_limit_reached',
]);

const SEMANTIC_SKIP_REASONS = new Set([
  'semantic_silent',
  'semantic_observe',
  'semantic_wait_exhausted',
  'pre_send_topic_ended',
  'pre_send_already_answered',
  'pre_send_observe',
]);

function isHealthyTurnSilenceReason(reason: string): boolean {
  return TURN_SILENCE_REASONS.has(reason) || reason.startsWith('intent_suppressed:');
}

function isHealthyTurnOutcome(outcome: TurnOutcomeTrace): boolean {
  const finished = outcome.finished;
  if (finished === undefined) {
    return false;
  }
  if (finished.sentCount > 0) {
    return !UNHEALTHY_REASON_PATTERN.test(finished.reason);
  }
  if (finished.sentCount === 0) {
    return isHealthyTurnSilenceReason(finished.reason);
  }
  return false;
}

function isHealthySkipReason(reason: string, semantic: boolean): boolean {
  if (semantic) {
    return SEMANTIC_SKIP_REASONS.has(reason);
  }
  return reason.length > 0 && !UNHEALTHY_REASON_PATTERN.test(reason);
}

function collectLogTurns(logs: readonly SessionLogEntry[]): LogTurns {
  const turns = new Map<string, TurnTrigger>();
  const sendTurns = new Map<string, string>();
  const outcomes = new Map<string, TurnOutcomeTrace>();
  for (const entry of logs) {
    if (entry.turnId === undefined) {
      continue;
    }
    const data = isRecord(entry.data) ? entry.data : {};
    const turnKey = `${entry.groupId}:${entry.turnId}`;
    if (entry.kind === 'turn_started') {
      const trigger = data['triggerMessageId'];
      if (isNonEmptyString(trigger)) {
        turns.set(turnKey, {
          platform: entry.platform,
          groupId: entry.groupId,
          messageId: trigger,
        });
        outcomes.set(turnKey, {
          platform: entry.platform,
          groupId: entry.groupId,
          turnId: entry.turnId,
          triggerMessageId: trigger,
          startedMs: entry.timestamp,
        });
      }
      continue;
    }
    if (entry.kind === 'segment_sent') {
      const messageId = data['messageId'];
      if (isNonEmptyString(messageId)) {
        sendTurns.set(`${entry.groupId}\u0000${messageId}`, turnKey);
      }
      continue;
    }
    if (entry.kind === 'turn_finished') {
      const existing = outcomes.get(turnKey);
      const reason = data['reason'];
      const sentCount = data['sentCount'];
      if (existing !== undefined && typeof reason === 'string' && typeof sentCount === 'number') {
        existing.finished = { reason, sentCount, timestampMs: entry.timestamp };
      }
    }
  }
  return { turns, sendTurns, outcomes: [...outcomes.values()] };
}

function targetsEqual(left: Target, right: Target): boolean {
  return (
    left.groupId === right.groupId &&
    left.messageId === right.messageId &&
    left.userId === right.userId
  );
}

type ExplicitTargetResolution =
  | { readonly kind: 'none' }
  | { readonly kind: 'unresolved' }
  | { readonly kind: 'resolved'; readonly target: Target };

function resolveExplicitSendTarget(
  platform: Platform,
  send: ObservedSend,
  metadata: ReadonlyMap<string, EventMetadata>,
  intended: Target,
): ExplicitTargetResolution {
  const atSegment = send.message.segments.find(
    (segment): segment is Extract<Segment, { type: 'at' }> => segment.type === 'at',
  );
  const replySegment = send.message.segments.find(
    (segment): segment is Extract<Segment, { type: 'reply' }> => segment.type === 'reply',
  );
  const replyTo =
    send.message.replyTo !== undefined && send.message.replyTo.trim().length > 0
      ? send.message.replyTo
      : replySegment?.messageId;
  if (replyTo !== undefined && replyTo.trim().length > 0) {
    const anchor = metadata.get(eventKey(platform, send.groupId, replyTo));
    if (anchor === undefined) {
      return { kind: 'unresolved' };
    }
    return {
      kind: 'resolved',
      target: {
        groupId: send.groupId,
        messageId: replyTo,
        userId: atSegment?.userId ?? anchor.userId,
      },
    };
  }
  if (atSegment !== undefined) {
    return {
      kind: 'resolved',
      target: {
        groupId: send.groupId,
        messageId: intended.messageId,
        userId: atSegment.userId,
      },
    };
  }
  return { kind: 'none' };
}

function collectExplicitSilences(
  logs: readonly SessionLogEntry[],
  metadata: ReadonlyMap<string, EventMetadata>,
  turnTriggers: ReadonlyMap<string, TurnTrigger>,
): Set<string> {
  const silenced = new Set<string>();
  const addSilenceByMessage = (platform: Platform, groupId: string, messageId: unknown): void => {
    if (!isNonEmptyString(messageId)) {
      return;
    }
    const anchor = metadata.get(eventKey(platform, groupId, messageId));
    if (anchor === undefined) {
      return;
    }
    silenced.add(
      targetKey({
        groupId: anchor.groupId,
        messageId: anchor.messageId,
        userId: anchor.userId,
      }),
    );
  };
  for (const entry of logs) {
    if (entry.kind === 'gate_decision') {
      const data = isRecord(entry.data) ? entry.data : {};
      if (data['action'] !== 'skip') {
        continue;
      }
      const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
      if (!isHealthySkipReason(reason, data['semanticJudgment'] === true)) {
        continue;
      }
      addSilenceByMessage(entry.platform, entry.groupId, data['triggerMessageId']);
      addSilenceByMessage(entry.platform, entry.groupId, data['messageId']);
      continue;
    }
    if (entry.kind === 'plan_invalidated') {
      const data = isRecord(entry.data) ? entry.data : {};
      const reason = data['reason'];
      if (reason === 'message_recalled' || reason === 'semantic_evidence_recalled') {
        addSilenceByMessage(entry.platform, entry.groupId, data['messageId']);
      }
      continue;
    }
    if (entry.kind === 'turn_finished' && entry.turnId !== undefined) {
      const data = isRecord(entry.data) ? entry.data : {};
      const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
      if (data['sentCount'] !== 0 || !isHealthyTurnSilenceReason(reason)) {
        continue;
      }
      const turn = turnTriggers.get(`${entry.groupId}:${entry.turnId}`);
      if (turn !== undefined) {
        addSilenceByMessage(turn.platform, turn.groupId, turn.messageId);
      }
    }
  }
  return silenced;
}

interface PendingWindowTrace {
  readonly platform: Platform;
  readonly groupId: string;
  readonly topicKey?: string;
  readonly members: Set<string>;
}

interface PendingJudgeTrace {
  readonly platform: Platform;
  readonly groupId: string;
  readonly topicKey?: string;
  readonly members: Set<string>;
  readonly timestampMs: number;
}

interface WindowSettlementTrace {
  readonly platform: Platform;
  readonly groupId: string;
  readonly topicKey?: string;
  readonly members: readonly string[];
  readonly triggerMessageId?: string;
  readonly action: 'skip' | 'respond_now';
  readonly reason: string;
  readonly timestampMs: number;
  readonly semantic: boolean;
}

function windowTraceKey(platform: Platform, groupId: string, topicKey: string | undefined): string {
  return `${platform}\u0000${groupId}\u0000${topicKey ?? ''}`;
}

function findPendingJudgeIndex(
  pendingJudges: readonly PendingJudgeTrace[],
  platform: Platform,
  groupId: string,
  timestampMs: number,
): number {
  for (let index = pendingJudges.length - 1; index >= 0; index -= 1) {
    const judge = pendingJudges[index];
    if (
      judge !== undefined &&
      judge.platform === platform &&
      judge.groupId === groupId &&
      judge.timestampMs <= timestampMs
    ) {
      return index;
    }
  }
  return -1;
}

function collectWindowSilencedTargets(params: {
  readonly logs: readonly SessionLogEntry[];
  readonly metadata: ReadonlyMap<string, EventMetadata>;
  readonly pointByTarget: ReadonlyMap<string, ReplayDecisionPoint>;
  readonly logTurns: LogTurns;
}): Set<string> {
  const { logs, metadata, pointByTarget, logTurns } = params;
  const pending = new Map<string, PendingWindowTrace>();
  const pendingJudges: PendingJudgeTrace[] = [];
  const settlements: WindowSettlementTrace[] = [];
  for (const entry of logs) {
    if (entry.kind === 'plan_invalidated') {
      const data = isRecord(entry.data) ? entry.data : {};
      const reason = data['reason'];
      const messageId = data['messageId'];
      if (
        (reason === 'message_recalled' || reason === 'semantic_evidence_recalled') &&
        isNonEmptyString(messageId)
      ) {
        for (const [key, window] of pending) {
          if (window.platform === entry.platform && window.groupId === entry.groupId) {
            window.members.delete(messageId);
            if (window.members.size === 0) {
              pending.delete(key);
            }
          }
        }
      }
      continue;
    }
    if (entry.kind !== 'gate_decision') {
      continue;
    }
    const data = isRecord(entry.data) ? entry.data : {};
    const action = typeof data['action'] === 'string' ? data['action'] : '';
    const reason = typeof data['reason'] === 'string' ? data['reason'] : '';
    if (data['semanticJudgment'] === true) {
      const triggerMessageId = isNonEmptyString(data['triggerMessageId'])
        ? data['triggerMessageId']
        : undefined;
      const topicKey = isNonEmptyString(data['topicKey']) ? data['topicKey'] : undefined;
      if (action === 'debounce' && reason === 'semantic_wait_scheduled' && topicKey !== undefined) {
        const judgeIndex = findPendingJudgeIndex(
          pendingJudges,
          entry.platform,
          entry.groupId,
          entry.timestamp,
        );
        if (judgeIndex !== -1) {
          const judge = pendingJudges.splice(judgeIndex, 1)[0];
          if (judge !== undefined) {
            const key = windowTraceKey(entry.platform, entry.groupId, topicKey);
            const existing = pending.get(key);
            const window: PendingWindowTrace = existing ?? {
              platform: entry.platform,
              groupId: entry.groupId,
              topicKey,
              members: new Set<string>(),
            };
            for (const memberId of judge.members) {
              window.members.add(memberId);
            }
            pending.set(key, window);
          }
        }
        continue;
      }
      if (action === 'skip' || action === 'respond_now') {
        const judgeIndex = findPendingJudgeIndex(
          pendingJudges,
          entry.platform,
          entry.groupId,
          entry.timestamp,
        );
        if (judgeIndex !== -1) {
          const judge = pendingJudges.splice(judgeIndex, 1)[0];
          if (judge !== undefined) {
            const members = [...judge.members];
            if (triggerMessageId !== undefined && !members.includes(triggerMessageId)) {
              members.push(triggerMessageId);
            }
            settlements.push({
              platform: entry.platform,
              groupId: entry.groupId,
              ...(judge.topicKey !== undefined ? { topicKey: judge.topicKey } : {}),
              members,
              ...(triggerMessageId !== undefined ? { triggerMessageId } : {}),
              action,
              reason,
              timestampMs: entry.timestamp,
              semantic: true,
            });
          }
        }
      }
      continue;
    }
    if (action === 'debounce' && isNonEmptyString(data['messageId'])) {
      const topicKey = isNonEmptyString(data['topicKey']) ? data['topicKey'] : undefined;
      const key = windowTraceKey(entry.platform, entry.groupId, topicKey);
      const existing = pending.get(key);
      const window: PendingWindowTrace = existing ?? {
        platform: entry.platform,
        groupId: entry.groupId,
        ...(topicKey !== undefined ? { topicKey } : {}),
        members: new Set<string>(),
      };
      window.members.add(data['messageId']);
      pending.set(key, window);
      continue;
    }
    if (
      (action === 'skip' || action === 'respond_now' || action === 'judge') &&
      isNonEmptyString(data['triggerMessageId'])
    ) {
      const topicKey = isNonEmptyString(data['topicKey']) ? data['topicKey'] : undefined;
      const key = windowTraceKey(entry.platform, entry.groupId, topicKey);
      const window = pending.get(key);
      const members = window !== undefined ? [...window.members] : [];
      if (window !== undefined) {
        pending.delete(key);
      }
      const triggerMessageId = data['triggerMessageId'];
      if (!members.includes(triggerMessageId)) {
        members.push(triggerMessageId);
      }
      if (action === 'judge') {
        pendingJudges.push({
          platform: entry.platform,
          groupId: entry.groupId,
          ...(topicKey !== undefined ? { topicKey } : {}),
          members: new Set(members),
          timestampMs: entry.timestamp,
        });
      } else {
        settlements.push({
          platform: entry.platform,
          groupId: entry.groupId,
          ...(topicKey !== undefined ? { topicKey } : {}),
          members,
          triggerMessageId,
          action,
          reason,
          timestampMs: entry.timestamp,
          semantic: false,
        });
      }
    }
  }

  const silencedTargetKeys = new Set<string>();
  for (const settlement of settlements) {
    const healthy =
      settlement.action === 'skip'
        ? isHealthySkipReason(settlement.reason, settlement.semantic)
        : settlement.triggerMessageId !== undefined &&
          logTurns.outcomes.some(
            (outcome) =>
              outcome.platform === settlement.platform &&
              outcome.groupId === settlement.groupId &&
              outcome.triggerMessageId === settlement.triggerMessageId &&
              outcome.startedMs >= settlement.timestampMs &&
              isHealthyTurnOutcome(outcome),
          );
    if (!healthy) {
      continue;
    }
    for (const memberId of settlement.members) {
      if (memberId === settlement.triggerMessageId) {
        continue;
      }
      const anchor = metadata.get(eventKey(settlement.platform, settlement.groupId, memberId));
      if (anchor === undefined) {
        continue;
      }
      const target: Target = {
        groupId: anchor.groupId,
        messageId: anchor.messageId,
        userId: anchor.userId,
      };
      const key = targetKey(target);
      if (pointByTarget.has(key)) {
        silencedTargetKeys.add(key);
      }
    }
  }
  return silencedTargetKeys;
}

// Runs the real project decision flow for one scenario. It reads only replay input
// (events, decisionPoints, optional persona metadata) and never reads labels or expected outcomes.
async function replayScenario(params: {
  readonly scenario: ReplayScenario;
  readonly baseTimestampMs: number;
  readonly policy: ReplayPolicyName;
  readonly fakeModel: Required<ReplayFakeModelOptions>;
  readonly randomSeed: number;
}): Promise<ScenarioReplayResult> {
  const { scenario, baseTimestampMs, policy, fakeModel, randomSeed } = params;
  const metadata = buildEventMetadata(scenario);
  const selfMessage = scenario.events.find(
    (event): event is ReplayMessageEvent => event.kind === 'message' && event.isSelf,
  );
  const selfUserId = selfMessage?.sender.userId ?? 'u-bot';
  const persona = buildPersona(scenario);
  const behavior = buildBehavior(policy);
  const humanize = buildHumanize();
  const groupIds = new Set<string>();
  for (const event of scenario.events) {
    groupIds.add(event.groupId);
  }
  for (const point of scenario.decisionPoints) {
    groupIds.add(point.target.groupId);
  }
  const platform = (() => {
    const first = scenario.events[0];
    return first === undefined ? 'sim' : toPlatform(first.platform);
  })();
  const allowedGroups = [...groupIds];
  const clock = new ManualClock(baseTimestampMs);
  const random = createSeededRandom(randomSeed);
  const logs: SessionLogEntry[] = [];
  const store = await SqliteStore.open({ path: ':memory:' });
  const budgetLedger = new BudgetLedger({
    config: {
      ...createDefaultBudgetConfig(),
      dailyTokens: 5_000_000,
      reservedForMentionsRatio: 0.2,
    },
    store,
    clock,
  });
  const fakeLlm = new DeterministicFakeLlm(fakeModel);
  const adapter = new IsolatedFakeAdapter(selfUserId, clock);
  const responder = new Responder({
    llmClient: fakeLlm,
    protocolMode: 'tools',
    retryJsonFallbackOnParseError: behavior.retryJsonFallbackOnParseError,
    retryProactivePlainText: behavior.retryProactivePlainText,
    budgetLedger,
    clock,
    persona,
    maxMessages: behavior.maxReplyMessages,
    maxMessageChars: behavior.maxReplyChars,
  });
  const semanticJudge = new SemanticJudge({
    config: behavior.semanticJudgment,
    llmClient: fakeLlm,
    budgetLedger,
    clock,
  });
  const speakGate = new SpeakGate({
    selfUserId,
    behavior,
    personaAliases: extractPersonaAliases(persona),
    personaInterests: persona.interests,
    allowedGroups,
    store,
    clock,
    random,
  });
  const sendScheduler = new SendScheduler({
    adapter,
    clock,
    config: {
      ...createDefaultSendConfig(),
      accountPerMinute: 1000,
      groupPerMinute: 1000,
      dailyMaxMessages: 1000,
    },
  });
  const manager = new GroupSessionManager({
    adapter,
    botNickname: persona.name,
    personaAliases: extractPersonaAliases(persona),
    store,
    speakGate,
    semanticJudge,
    responder,
    sendScheduler,
    budgetLedger,
    behavior,
    humanize,
    allowedGroups,
    clock,
    random,
    onLog: (entry) => logs.push(entry),
  });

  try {
    const advanceTo = async (targetMs: number): Promise<void> => {
      while (clock.now() < targetMs) {
        const nextMs = Math.min(targetMs, clock.now() + CLOCK_STEP_MS);
        await clock.advanceBy(nextMs - clock.now());
        await clock.flush(512);
      }
    };
    const orderedEvents = scenario.events
      .map((event, index) => ({ event, index }))
      .sort((left, right) => left.event.atMs - right.event.atMs || left.index - right.index);
    for (const { event } of orderedEvents) {
      const eventTimeMs = baseTimestampMs + event.atMs;
      await advanceTo(eventTimeMs);
      await manager.handleEvent(toAdapterEvent(event, baseTimestampMs));
      await clock.flush(512);
    }
    const maxDecisionAtMs = scenario.decisionPoints.reduce(
      (max, point) => Math.max(max, point.atMs),
      0,
    );
    const lastEventAtMs = scenario.events.reduce((max, event) => Math.max(max, event.atMs), 0);
    const horizonMs = baseTimestampMs + Math.max(maxDecisionAtMs, lastEventAtMs) + SETTLE_MARGIN_MS;
    await advanceTo(horizonMs);
    await manager.waitForAllIdle();
    await clock.flush(512);

    const pointByTarget = new Map<string, ReplayDecisionPoint>();
    for (const point of scenario.decisionPoints) {
      pointByTarget.set(targetKey(point.target), point);
    }
    const logTurns = collectLogTurns(logs);
    const observationsByPoint = new Map<string, Target[]>();
    const addObservation = (point: ReplayDecisionPoint, target: Target): void => {
      const targets = observationsByPoint.get(point.id);
      if (targets === undefined) {
        observationsByPoint.set(point.id, [target]);
      } else {
        targets.push(target);
      }
    };
    let matchedSends = 0;
    let wrongTargetSends = 0;
    let unmatchedSends = 0;
    for (const send of adapter.sends) {
      const turnKey = logTurns.sendTurns.get(`${send.groupId}\u0000${send.messageId}`);
      const turn = turnKey !== undefined ? logTurns.turns.get(turnKey) : undefined;
      const anchor =
        turn !== undefined
          ? metadata.get(eventKey(turn.platform, turn.groupId, turn.messageId))
          : undefined;
      const intendedTarget: Target | undefined =
        anchor !== undefined
          ? { groupId: anchor.groupId, messageId: anchor.messageId, userId: anchor.userId }
          : undefined;
      if (intendedTarget === undefined) {
        unmatchedSends += 1;
        continue;
      }
      const explicit = resolveExplicitSendTarget(platform, send, metadata, intendedTarget);
      if (explicit.kind === 'unresolved') {
        unmatchedSends += 1;
        continue;
      }
      const actualTarget = explicit.kind === 'none' ? intendedTarget : explicit.target;
      const intendedPoint = pointByTarget.get(targetKey(intendedTarget));
      const actualPoint = pointByTarget.get(targetKey(actualTarget));
      if (actualPoint !== undefined) {
        addObservation(actualPoint, actualTarget);
      }
      if (intendedPoint !== undefined) {
        if (targetsEqual(actualTarget, intendedTarget)) {
          matchedSends += 1;
          if (actualPoint === undefined) {
            addObservation(intendedPoint, actualTarget);
          }
        } else {
          wrongTargetSends += 1;
          if (actualPoint?.id !== intendedPoint.id) {
            addObservation(intendedPoint, actualTarget);
          }
        }
      } else {
        unmatchedSends += 1;
      }
    }
    const silenced = collectExplicitSilences(logs, metadata, logTurns.turns);
    const windowSilenced = collectWindowSilencedTargets({
      logs,
      metadata,
      pointByTarget,
      logTurns,
    });

    const predictions: ReplayPrediction[] = [];
    let replyPredictions = 0;
    let silencePredictions = 0;
    let missingPredictions = 0;
    let multiSendOpportunities = 0;
    let windowSilences = 0;
    for (const point of scenario.decisionPoints) {
      const key = targetKey(point.target);
      const observedTargets = observationsByPoint.get(point.id) ?? [];
      if (observedTargets.length > 0) {
        if (observedTargets.length > 1) {
          multiSendOpportunities += 1;
        }
        const observedTarget =
          observedTargets.find((target) => !targetsEqual(target, point.target)) ?? point.target;
        predictions.push({
          opportunityId: point.id,
          decision: 'reply',
          target: observedTarget,
        });
        replyPredictions += 1;
        continue;
      }
      if (silenced.has(key)) {
        predictions.push({ opportunityId: point.id, decision: 'silence', target: point.target });
        silencePredictions += 1;
        continue;
      }
      if (windowSilenced.has(key)) {
        predictions.push({ opportunityId: point.id, decision: 'silence', target: point.target });
        silencePredictions += 1;
        windowSilences += 1;
        continue;
      }
      missingPredictions += 1;
    }
    return {
      predictions,
      decisionPointCount: scenario.decisionPoints.length,
      replyPredictions,
      silencePredictions,
      missingPredictions,
      adapterSends: adapter.sends.length,
      matchedSends,
      wrongTargetSends,
      multiSendOpportunities,
      unmatchedSends,
      windowSilences,
      fakeLlmCalls: fakeLlm.calls,
      logs: logs.length,
    };
  } finally {
    await manager.stop();
    sendScheduler.stop();
    await store.close();
  }
}

export async function runPolicyReplay(params: {
  readonly input: ReplayInput;
  readonly policy: ReplayPolicyName;
  readonly options?: ReplayRunOptions;
}): Promise<PolicyReplayResult> {
  const fakeModel: Required<ReplayFakeModelOptions> = {
    ...DEFAULT_FAKE_MODEL,
    ...params.options?.fakeModel,
  };
  const randomSeed = params.options?.randomSeed ?? DEFAULT_RANDOM_SEED;
  const predictions: ReplayPrediction[] = [];
  const stats = {
    scenarios: 0,
    decisionPoints: 0,
    predictions: 0,
    replyPredictions: 0,
    silencePredictions: 0,
    missingPredictions: 0,
    adapterSends: 0,
    matchedSends: 0,
    wrongTargetSends: 0,
    multiSendOpportunities: 0,
    unmatchedSends: 0,
    windowSilences: 0,
    fakeLlmCalls: 0,
    logs: 0,
  };
  for (const scenario of params.input.scenarios) {
    const result = await replayScenario({
      scenario,
      baseTimestampMs: params.input.baseTimestampMs,
      policy: params.policy,
      fakeModel,
      randomSeed,
    });
    predictions.push(...result.predictions);
    stats.scenarios += 1;
    stats.decisionPoints += result.decisionPointCount;
    stats.predictions += result.predictions.length;
    stats.replyPredictions += result.replyPredictions;
    stats.silencePredictions += result.silencePredictions;
    stats.missingPredictions += result.missingPredictions;
    stats.adapterSends += result.adapterSends;
    stats.matchedSends += result.matchedSends;
    stats.wrongTargetSends += result.wrongTargetSends;
    stats.multiSendOpportunities += result.multiSendOpportunities;
    stats.unmatchedSends += result.unmatchedSends;
    stats.windowSilences += result.windowSilences;
    stats.fakeLlmCalls += result.fakeLlmCalls;
    stats.logs += result.logs;
  }
  return {
    policy: params.policy,
    predictions,
    stats: {
      ...stats,
      alignmentClean:
        stats.missingPredictions === 0 &&
        stats.wrongTargetSends === 0 &&
        stats.multiSendOpportunities === 0 &&
        stats.unmatchedSends === 0,
    },
  };
}

export async function runComparisonReplay(
  input: ReplayInput,
  options?: ReplayRunOptions,
): Promise<{
  readonly baseline: PolicyReplayResult;
  readonly candidate: PolicyReplayResult;
}> {
  const baseline = await runPolicyReplay({ input, policy: 'default', options });
  const candidate = await runPolicyReplay({ input, policy: 'm7-candidate', options });
  return { baseline, candidate };
}
