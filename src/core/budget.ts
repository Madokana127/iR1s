import { randomUUID } from 'node:crypto';
import {
  DEFAULT_BUDGET_CONFIG,
  DEFAULT_INPUT_RESERVE_MULTIPLIER,
  MIN_FIXED_REPLY_COOLDOWN_MS,
  type BudgetConfig,
} from '../config/index.js';
import type {
  LlmChatRequest,
  LlmContentPart,
  LlmMessage,
  LlmPartialUsage,
  LlmToolCall,
  LlmToolDefinition,
  LlmUsage,
} from '../llm/index.js';
import type {
  BudgetDaySummary,
  BudgetGroupSummary,
  BudgetUsageSnapshot,
  ReconcileStaleBudgetParams,
  ReconcileStaleBudgetResult,
  ReserveBudgetParams,
  ReserveBudgetResult,
  SettleBudgetParams,
  Store,
} from '../store/index.js';
import { resolveReplyTargetMessageId } from './addressing.js';
import {
  renderChatContext,
  wrapChatLog,
  type RenderContextOptions,
  type RenderedContext,
} from './context.js';
import type { ChatMessage, Platform } from './events.js';

export interface BudgetClock {
  now(): number;
}

const SYSTEM_BUDGET_CLOCK: BudgetClock = { now: () => Date.now() };

export interface TokenEstimator {
  estimateText(text: string): number;
  estimateMessage?(message: LlmMessage): number;
  estimateRequest?(request: LlmChatRequest): number;
}

const DEFAULT_IMAGE_TOKENS_HIGH = 765;
const DEFAULT_IMAGE_TOKENS_LOW = 85;
const DEFAULT_MESSAGE_OVERHEAD_TOKENS = 4;
const DEFAULT_REQUEST_OVERHEAD_TOKENS = 8;

function scaleIntegerFractionFloor(total: number, numeratorRatioToSubtract: number): number {
  const SCALE = 1_000_000_000;
  const keepRatioScaled = Math.max(0, SCALE - Math.round(numeratorRatioToSubtract * SCALE));
  if (Number.isSafeInteger(total) && total >= 0) {
    return Number((BigInt(total) * BigInt(keepRatioScaled)) / BigInt(SCALE));
  }
  return Math.max(0, Math.floor((total * keepRatioScaled) / SCALE));
}

function isCjkOrEastAsianCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3000 && cp <= 0x303f) || // CJK punctuation & symbols
    (cp >= 0x3040 && cp <= 0x30ff) || // Hiragana & Katakana
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified Ideographs
    (cp >= 0xac00 && cp <= 0xd7af) || // Hangul Syllables
    (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
    (cp >= 0xff00 && cp <= 0xffef) || // Halfwidth & Fullwidth Forms
    (cp >= 0x20000 && cp <= 0x2ebef) // CJK Extensions B..F
  );
}

function isInvisibleOrFormattingCodePoint(cp: number): boolean {
  return (
    (cp >= 0x200b && cp <= 0x200f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff
  );
}

/**
 * Conservative, explainable token estimator designed never to underestimate mixed
 * English, CJK text, punctuation/JSON, or multi-codepoint emoji (ZWJ / surrogate pairs).
 *
 * Weights per Unicode codepoint:
 * - Non-BMP (emoji, supplementary planes, surrogate pairs): 3.0 tokens
 * - Formatting / ZWJ / variation selectors: 1.5 tokens
 * - CJK / East Asian characters & fullwidth punctuation: 1.5 tokens
 * - ASCII whitespace: 0.25 tokens
 * - ASCII letters: 0.35 tokens (plus word-floor safeguard of 1.2 tokens per whitespace token)
 * - ASCII digits: 0.6 tokens
 * - ASCII punctuation / symbols: 0.85 tokens
 * - Other BMP characters: 1.5 tokens
 */
export class ConservativeTokenEstimator implements TokenEstimator {
  estimateText(text: string): number {
    if (text.length === 0) {
      return 0;
    }

    let charScore = 0;
    let asciiTokenRuns = 0;
    let inAsciiRun = false;

    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) {
        continue;
      }

      if (cp > 0xffff) {
        inAsciiRun = false;
        charScore += isCjkOrEastAsianCodePoint(cp) ? 2.5 : 3;
        continue;
      }

      if (isInvisibleOrFormattingCodePoint(cp)) {
        inAsciiRun = false;
        charScore += 1.5;
        continue;
      }

      if (isCjkOrEastAsianCodePoint(cp)) {
        inAsciiRun = false;
        charScore += 1.5;
        continue;
      }

      if (cp <= 0x7f) {
        if (cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d) {
          inAsciiRun = false;
          charScore += 0.25;
        } else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
          if (!inAsciiRun) {
            asciiTokenRuns += 1;
            inAsciiRun = true;
          }
          charScore += 0.35;
        } else if (cp >= 0x30 && cp <= 0x39) {
          if (!inAsciiRun) {
            asciiTokenRuns += 1;
            inAsciiRun = true;
          }
          charScore += 0.6;
        } else {
          inAsciiRun = false;
          charScore += 0.85;
        }
        continue;
      }

      inAsciiRun = false;
      charScore += 1.5;
    }

    const wordFloor = asciiTokenRuns * 1.2;
    return Math.max(1, Math.ceil(Math.max(charScore, wordFloor)));
  }
}

export const DEFAULT_TOKEN_ESTIMATOR: TokenEstimator = new ConservativeTokenEstimator();

export function estimateTextTokens(
  text: string,
  estimator: TokenEstimator = DEFAULT_TOKEN_ESTIMATOR,
): number {
  if (text.length === 0) {
    return 0;
  }
  return Math.max(0, Math.ceil(estimator.estimateText(text)));
}

function estimateContentPartTokens(part: LlmContentPart, estimator: TokenEstimator): number {
  if (part.type === 'text') {
    return estimateTextTokens(part.text, estimator);
  }
  return part.detail === 'low' ? DEFAULT_IMAGE_TOKENS_LOW : DEFAULT_IMAGE_TOKENS_HIGH;
}

export function estimateToolDefinitionsTokens(
  tools: readonly LlmToolDefinition[],
  estimator: TokenEstimator = DEFAULT_TOKEN_ESTIMATOR,
): number {
  if (tools.length === 0) {
    return 0;
  }
  let total = 0;
  for (const tool of tools) {
    total += 6 + estimateTextTokens(tool.name, estimator);
    if (tool.description !== undefined) {
      total += estimateTextTokens(tool.description, estimator);
    }
    if (tool.parameters !== undefined) {
      total += estimateTextTokens(JSON.stringify(tool.parameters), estimator);
    }
  }
  return total;
}

export function estimateToolCallsTokens(
  toolCalls: readonly LlmToolCall[],
  estimator: TokenEstimator = DEFAULT_TOKEN_ESTIMATOR,
): number {
  let total = 0;
  for (const call of toolCalls) {
    total += 6 + estimateTextTokens(call.name, estimator);
    total += estimateTextTokens(JSON.stringify(call.arguments), estimator);
  }
  return total;
}

export function estimateMessageTokens(
  message: LlmMessage,
  estimator: TokenEstimator = DEFAULT_TOKEN_ESTIMATOR,
): number {
  if (estimator.estimateMessage !== undefined) {
    return Math.max(0, Math.ceil(estimator.estimateMessage(message)));
  }

  let total = DEFAULT_MESSAGE_OVERHEAD_TOKENS;
  if (message.role === 'tool') {
    total += 4 + estimateTextTokens(message.content, estimator);
    return total;
  }

  if (typeof message.content === 'string') {
    total += estimateTextTokens(message.content, estimator);
  } else if (message.content !== undefined) {
    for (const part of message.content) {
      total += estimateContentPartTokens(part, estimator);
    }
  }

  if (message.role === 'assistant' && message.toolCalls !== undefined) {
    total += estimateToolCallsTokens(message.toolCalls, estimator);
  }

  return total;
}

export function estimateChatRequestTokens(
  request: LlmChatRequest,
  estimator: TokenEstimator = DEFAULT_TOKEN_ESTIMATOR,
): number {
  if (estimator.estimateRequest !== undefined) {
    return Math.max(0, Math.ceil(estimator.estimateRequest(request)));
  }

  let total = DEFAULT_REQUEST_OVERHEAD_TOKENS;
  if (request.system !== undefined && request.system.length > 0) {
    total += 4 + estimateTextTokens(request.system, estimator);
  }
  for (const message of request.messages) {
    total += estimateMessageTokens(message, estimator);
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    total += estimateToolDefinitionsTokens(request.tools, estimator);
  }
  return total;
}

export interface TrimContextOptions {
  contextWindow: number;
  maxOutputTokens: number;
  systemPrompt?: string;
  systemPromptTokens?: number;
  tools?: readonly LlmToolDefinition[];
  toolsTokens?: number;
  /** Extra safety margin tokens reserved alongside prompt wrapper tags (default: 32). */
  overheadTokens?: number;
  /** Message ID that triggered this response turn (highest priority to retain). */
  triggerMessageId?: string;
  /** Additional message IDs prioritized after the trigger message and its reply target. */
  priorityMessageIds?: readonly string[];
  renderOptions?: Omit<RenderContextOptions, 'maxMessages' | 'maxChars' | 'triggerMessageId'>;
  estimator?: TokenEstimator;
  /** Wrap transcript with wrapChatLog() in wrappedText (overhead is always reserved). */
  wrap?: boolean;
}

export type ContextFitFailureReason = 'insufficient_window_for_overhead' | 'trigger_too_large';

export interface TrimmedContextResult {
  /** False when contextWindow minus reserved output cannot fit overhead plus trigger message. */
  readonly fits: boolean;
  readonly fitFailureReason?: ContextFitFailureReason;
  readonly keptMessages: readonly ChatMessage[];
  readonly droppedMessages: readonly ChatMessage[];
  readonly droppedCount: number;
  readonly rendered: RenderedContext;
  readonly wrappedText: string;
  readonly availableInputTokens: number;
  readonly estimatedContextTokens: number;
  readonly estimatedTotalInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly truncated: boolean;
  readonly triggerPreserved: boolean;
  readonly replyTargetsPreserved: readonly string[];
}

function buildSelectedSlice(
  messages: readonly ChatMessage[],
  selectedIndices: ReadonlySet<number>,
): ChatMessage[] {
  const sorted = [...selectedIndices].sort((a, b) => a - b);
  const out: ChatMessage[] = [];
  for (const idx of sorted) {
    const msg = messages[idx];
    if (msg !== undefined) {
      out.push(msg);
    }
  }
  return out;
}

/**
 * Trims chat history so the full prompt (system + tools + wrapper + context + reserved maxOutputTokens)
 * fits inside the model's `contextWindow`. Prioritizes keeping the trigger message and any message
 * quoted/replied to by the trigger message before keeping a contiguous tail of newest messages.
 */
export function trimContextHistory(
  messages: readonly ChatMessage[],
  options: TrimContextOptions,
): TrimmedContextResult {
  const estimator = options.estimator ?? DEFAULT_TOKEN_ESTIMATOR;
  const reservedOutputTokens = Math.max(0, options.maxOutputTokens);
  const systemTokens =
    options.systemPromptTokens ??
    (options.systemPrompt !== undefined ? estimateTextTokens(options.systemPrompt, estimator) : 0);
  const toolsTokens =
    options.toolsTokens ??
    (options.tools !== undefined && options.tools.length > 0
      ? estimateToolDefinitionsTokens(options.tools, estimator)
      : 0);
  const wrapperOverheadTokens = estimateTextTokens(wrapChatLog(''), estimator);
  const safetyOverhead = options.overheadTokens ?? 32;
  const fixedInputOverhead = systemTokens + toolsTokens + wrapperOverheadTokens + safetyOverhead;
  const rawAvailableInputTokens = options.contextWindow - reservedOutputTokens - fixedInputOverhead;
  const availableInputTokens = Math.max(0, rawAvailableInputTokens);

  const baseRenderOptions: RenderContextOptions = {
    ...options.renderOptions,
    ...(options.triggerMessageId !== undefined
      ? { triggerMessageId: options.triggerMessageId }
      : {}),
  };

  if (rawAvailableInputTokens <= 0) {
    const emptyRendered = renderChatContext([], { ...baseRenderOptions, maxChars: 0 });
    return {
      fits: false,
      fitFailureReason: 'insufficient_window_for_overhead',
      keptMessages: [],
      droppedMessages: [...messages],
      droppedCount: messages.length,
      rendered: emptyRendered,
      wrappedText: wrapChatLog(''),
      availableInputTokens: 0,
      estimatedContextTokens: 0,
      estimatedTotalInputTokens: fixedInputOverhead,
      reservedOutputTokens,
      truncated: messages.length > 0,
      triggerPreserved: false,
      replyTargetsPreserved: [],
    };
  }

  if (messages.length === 0) {
    const emptyRendered = renderChatContext([], baseRenderOptions);
    const emptyContextTokens = estimateTextTokens(emptyRendered.text, estimator);
    const fits =
      fixedInputOverhead + emptyContextTokens + reservedOutputTokens <= options.contextWindow;
    return {
      fits,
      ...(!fits ? { fitFailureReason: 'insufficient_window_for_overhead' as const } : {}),
      keptMessages: [],
      droppedMessages: [],
      droppedCount: 0,
      rendered: emptyRendered,
      wrappedText: wrapChatLog(emptyRendered.text),
      availableInputTokens,
      estimatedContextTokens: emptyContextTokens,
      estimatedTotalInputTokens: fixedInputOverhead + emptyContextTokens,
      reservedOutputTokens,
      truncated: false,
      triggerPreserved: options.triggerMessageId === undefined,
      replyTargetsPreserved: [],
    };
  }

  const indexById = new Map<string, number>();
  messages.forEach((msg, idx) => {
    indexById.set(msg.messageId, idx);
  });

  const pinnedIndices = new Set<number>();
  let triggerIdx: number | undefined;
  if (options.triggerMessageId !== undefined) {
    triggerIdx = indexById.get(options.triggerMessageId);
  }

  const tier2CandidateIds: string[] = [];
  if (triggerIdx !== undefined) {
    const triggerMsg = messages[triggerIdx];
    const replyTargetId = triggerMsg ? resolveReplyTargetMessageId(triggerMsg) : undefined;
    if (replyTargetId !== undefined && replyTargetId !== options.triggerMessageId) {
      tier2CandidateIds.push(replyTargetId);
    }
  }
  if (options.priorityMessageIds !== undefined) {
    for (const id of options.priorityMessageIds) {
      if (id !== options.triggerMessageId && !tier2CandidateIds.includes(id)) {
        tier2CandidateIds.push(id);
      }
    }
  }

  const renderForIndices = (
    indices: ReadonlySet<number>,
    extraRenderOpts?: Partial<RenderContextOptions>,
  ): { slice: ChatMessage[]; rendered: RenderedContext; tokens: number } => {
    const slice = buildSelectedSlice(messages, indices);
    const rendered = renderChatContext(slice, { ...baseRenderOptions, ...extraRenderOpts });
    const tokens = estimateTextTokens(rendered.text, estimator);
    return { slice, rendered, tokens };
  };

  if (triggerIdx !== undefined) {
    pinnedIndices.add(triggerIdx);
  }

  const preservedReplyIds: string[] = [];
  for (const candidateId of tier2CandidateIds) {
    const candidateIdx = indexById.get(candidateId);
    if (candidateIdx === undefined || pinnedIndices.has(candidateIdx)) {
      continue;
    }
    const trial = new Set(pinnedIndices);
    trial.add(candidateIdx);
    const check = renderForIndices(trial);
    if (check.tokens <= availableInputTokens) {
      pinnedIndices.add(candidateIdx);
      preservedReplyIds.push(candidateId);
    }
  }

  // Binary search the earliest tail start index `k` in [0 .. messages.length] such that
  // keeping `pinnedIndices ∪ { k, k+1, ..., messages.length - 1 }` fits within availableInputTokens.
  const buildWithTail = (tailStart: number): Set<number> => {
    const combined = new Set(pinnedIndices);
    for (let i = tailStart; i < messages.length; i += 1) {
      combined.add(i);
    }
    return combined;
  };

  let lo = 0;
  let hi = messages.length;
  let bestTailStart = messages.length;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const check = renderForIndices(buildWithTail(mid));
    if (check.tokens <= availableInputTokens) {
      bestTailStart = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }

  const finalIndices = buildWithTail(bestTailStart);
  let finalResult = renderForIndices(finalIndices);

  // If even the pinned trigger message alone exceeds availableInputTokens, keep the trigger
  // message and trim its rendered length cleanly with maxChars only if at least its header + body
  // snippet fit; otherwise signal fits=false so callers degrade cleanly.
  let charTruncated = false;
  if (finalResult.tokens > availableInputTokens && finalResult.slice.length > 0) {
    const fullText = finalResult.rendered.text;
    const colonIdx = fullText.indexOf(': ');
    const minViableChars = Math.min(fullText.length, colonIdx >= 0 ? colonIdx + 4 : 12);
    let charLo = minViableChars;
    let charHi = fullText.length;
    let bestMaxChars = 0;
    while (charLo <= charHi) {
      const midChars = Math.floor((charLo + charHi) / 2);
      const check = renderForIndices(finalIndices, { maxChars: midChars });
      if (check.tokens <= availableInputTokens && check.rendered.messageCount > 0) {
        bestMaxChars = midChars;
        charLo = midChars + 1;
      } else {
        charHi = midChars - 1;
      }
    }

    if (bestMaxChars < minViableChars) {
      const emptyRendered = renderChatContext([], { ...baseRenderOptions, maxChars: 0 });
      return {
        fits: false,
        fitFailureReason: 'trigger_too_large',
        keptMessages: [],
        droppedMessages: [...messages],
        droppedCount: messages.length,
        rendered: emptyRendered,
        wrappedText: wrapChatLog(''),
        availableInputTokens,
        estimatedContextTokens: 0,
        estimatedTotalInputTokens: fixedInputOverhead,
        reservedOutputTokens,
        truncated: true,
        triggerPreserved: false,
        replyTargetsPreserved: [],
      };
    }

    finalResult = renderForIndices(finalIndices, { maxChars: bestMaxChars });
    charTruncated = true;
  }

  const keptSet = new Set(finalResult.slice.map((msg) => msg.messageId));
  const droppedMessages = messages.filter((msg) => !keptSet.has(msg.messageId));
  const triggerPreserved =
    options.triggerMessageId === undefined ||
    (keptSet.has(options.triggerMessageId) && finalResult.rendered.messageCount > 0);
  const estimatedTotalInputTokens = fixedInputOverhead + finalResult.tokens;
  const fits =
    triggerPreserved && estimatedTotalInputTokens + reservedOutputTokens <= options.contextWindow;

  return {
    fits,
    ...(!fits ? { fitFailureReason: 'trigger_too_large' as const } : {}),
    keptMessages: finalResult.slice,
    droppedMessages,
    droppedCount: droppedMessages.length,
    rendered: finalResult.rendered,
    wrappedText: wrapChatLog(finalResult.rendered.text),
    availableInputTokens,
    estimatedContextTokens: finalResult.tokens,
    estimatedTotalInputTokens,
    reservedOutputTokens,
    truncated: droppedMessages.length > 0 || charTruncated || finalResult.rendered.truncated,
    triggerPreserved,
    replyTargetsPreserved: preservedReplyIds,
  };
}

export interface BudgetStorageBackend {
  getBudgetUsage(dayKey: string, groupKey?: string): Promise<BudgetUsageSnapshot>;
  getBudgetDaySummary(dayKey: string): Promise<BudgetDaySummary>;
  reserveBudget(params: ReserveBudgetParams): Promise<ReserveBudgetResult>;
  settleBudget(params: SettleBudgetParams): Promise<BudgetUsageSnapshot | null>;
  reconcileStaleBudgetReservations?(
    params: ReconcileStaleBudgetParams,
  ): Promise<ReconcileStaleBudgetResult>;
}

/**
 * Pure in-memory budget storage backend (default when SqliteStore is not injected).
 */
export class InMemoryBudgetBackend implements BudgetStorageBackend {
  private readonly usageByDay = new Map<
    string,
    Map<string, { usedTokens: number; reservedTokens: number }>
  >();
  private readonly reservations = new Map<
    string,
    {
      dayKey: string;
      groupKey: string;
      reservedTokens: number;
      createdAt: number;
      instanceId: string | null;
    }
  >();

  private getScope(
    dayKey: string,
    scopeKey: string,
  ): { usedTokens: number; reservedTokens: number } {
    return this.usageByDay.get(dayKey)?.get(scopeKey) ?? { usedTokens: 0, reservedTokens: 0 };
  }

  private getOrCreateScope(
    dayKey: string,
    scopeKey: string,
  ): { usedTokens: number; reservedTokens: number } {
    let dayMap = this.usageByDay.get(dayKey);
    if (dayMap === undefined) {
      dayMap = new Map();
      this.usageByDay.set(dayKey, dayMap);
    }
    let scope = dayMap.get(scopeKey);
    if (scope === undefined) {
      scope = { usedTokens: 0, reservedTokens: 0 };
      dayMap.set(scopeKey, scope);
    }
    return scope;
  }

  private snapshot(dayKey: string, groupKey?: string): BudgetUsageSnapshot {
    const global = this.getScope(dayKey, '__global__');
    const group =
      groupKey !== undefined
        ? this.getScope(dayKey, `group:${groupKey}`)
        : { usedTokens: 0, reservedTokens: 0 };
    return {
      dayKey,
      globalUsedTokens: global.usedTokens,
      globalReservedTokens: global.reservedTokens,
      groupUsedTokens: group.usedTokens,
      groupReservedTokens: group.reservedTokens,
    };
  }

  getBudgetUsage(dayKey: string, groupKey?: string): Promise<BudgetUsageSnapshot> {
    return Promise.resolve(this.snapshot(dayKey, groupKey));
  }

  getBudgetDaySummary(dayKey: string): Promise<BudgetDaySummary> {
    const global = this.getScope(dayKey, '__global__');
    const dayMap = this.usageByDay.get(dayKey);
    const groups: BudgetGroupSummary[] = [];
    if (dayMap !== undefined) {
      for (const [scopeKey, totals] of dayMap.entries()) {
        if (scopeKey.startsWith('group:')) {
          groups.push({
            groupKey: scopeKey.slice('group:'.length),
            usedTokens: totals.usedTokens,
            reservedTokens: totals.reservedTokens,
          });
        }
      }
      groups.sort((a, b) => b.usedTokens - a.usedTokens || a.groupKey.localeCompare(b.groupKey));
    }
    return Promise.resolve({
      dayKey,
      globalUsedTokens: global.usedTokens,
      globalReservedTokens: global.reservedTokens,
      groups,
    });
  }

  reserveBudget(params: ReserveBudgetParams): Promise<ReserveBudgetResult> {
    const globalScope = this.getScope(params.dayKey, '__global__');
    const groupScope = this.getScope(params.dayKey, `group:${params.groupKey}`);

    const globalActive = globalScope.usedTokens + globalScope.reservedTokens;
    const groupActive = groupScope.usedTokens + groupScope.reservedTokens;

    const globalExceeded =
      params.tokens > 0
        ? globalActive + params.tokens > params.globalLimit
        : globalActive >= params.globalLimit;
    const groupExceeded =
      params.groupLimit === null
        ? false
        : params.tokens > 0
          ? groupActive + params.tokens > params.groupLimit
          : groupActive >= params.groupLimit;

    if (globalExceeded || groupExceeded) {
      return Promise.resolve({
        reserved: false,
        exhaustedScope:
          globalExceeded && groupExceeded ? 'both' : globalExceeded ? 'global' : 'group',
        snapshot: this.snapshot(params.dayKey, params.groupKey),
      });
    }

    if (this.reservations.has(params.reservationId)) {
      throw new Error(`Duplicate budget reservationId: ${params.reservationId}`);
    }

    this.reservations.set(params.reservationId, {
      dayKey: params.dayKey,
      groupKey: params.groupKey,
      reservedTokens: params.tokens,
      createdAt: params.timestamp,
      instanceId: params.instanceId ?? null,
    });

    this.getOrCreateScope(params.dayKey, '__global__').reservedTokens += params.tokens;
    this.getOrCreateScope(params.dayKey, `group:${params.groupKey}`).reservedTokens +=
      params.tokens;

    return Promise.resolve({
      reserved: true,
      snapshot: this.snapshot(params.dayKey, params.groupKey),
    });
  }

  settleBudget(params: SettleBudgetParams): Promise<BudgetUsageSnapshot | null> {
    const existing = this.reservations.get(params.reservationId);
    if (existing === undefined) {
      return Promise.resolve(null);
    }
    this.reservations.delete(params.reservationId);

    const globalScope = this.getOrCreateScope(existing.dayKey, '__global__');
    globalScope.reservedTokens = Math.max(0, globalScope.reservedTokens - existing.reservedTokens);
    globalScope.usedTokens += params.actualTokens;

    const groupScope = this.getOrCreateScope(existing.dayKey, `group:${existing.groupKey}`);
    groupScope.reservedTokens = Math.max(0, groupScope.reservedTokens - existing.reservedTokens);
    groupScope.usedTokens += params.actualTokens;

    return Promise.resolve(this.snapshot(existing.dayKey, existing.groupKey));
  }

  reconcileStaleBudgetReservations(
    params: ReconcileStaleBudgetParams,
  ): Promise<ReconcileStaleBudgetResult> {
    const reservationIds: string[] = [];
    let settledTokens = 0;

    for (const [reservationId, existing] of [...this.reservations.entries()]) {
      if (existing.createdAt >= params.staleBeforeTimestamp) {
        continue;
      }
      if (
        params.excludeInstanceId !== undefined &&
        existing.instanceId === params.excludeInstanceId
      ) {
        continue;
      }

      this.reservations.delete(reservationId);
      const globalScope = this.getOrCreateScope(existing.dayKey, '__global__');
      globalScope.reservedTokens = Math.max(
        0,
        globalScope.reservedTokens - existing.reservedTokens,
      );
      globalScope.usedTokens += existing.reservedTokens;

      const groupScope = this.getOrCreateScope(existing.dayKey, `group:${existing.groupKey}`);
      groupScope.reservedTokens = Math.max(0, groupScope.reservedTokens - existing.reservedTokens);
      groupScope.usedTokens += existing.reservedTokens;

      reservationIds.push(reservationId);
      settledTokens += existing.reservedTokens;
    }

    return Promise.resolve({
      reconciledCount: reservationIds.length,
      settledTokens,
      reservationIds,
    });
  }
}

export function computeBudgetDayKey(timestampMs: number, dayResetOffsetMinutes = 480): string {
  const shifted = new Date(timestampMs + dayResetOffsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

const MAX_SAFE_USAGE_TOKENS = 1_000_000_000;

function readSafeUsageInteger(raw: unknown): number | undefined {
  if (
    typeof raw !== 'number' ||
    !Number.isFinite(raw) ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_SAFE_USAGE_TOKENS
  ) {
    return undefined;
  }
  return raw;
}

export interface SanitizedUsageResult {
  readonly isValid: boolean;
  readonly validUsage?: LlmUsage & { readonly totalTokens: number };
  readonly partialUsage?: LlmPartialUsage;
}

/**
 * Validates raw LLM usage strictly: rejects non-finite, negative, non-integer,
 * oversized, or half-missing token counts so corrupt gateway payloads never overflow
 * SQLite settlement or undercharge output tokens.
 */
export function sanitizeLlmUsage(usage: unknown): SanitizedUsageResult {
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) {
    return { isValid: false };
  }
  const rec = usage as unknown as Record<string, unknown>;
  const validInput = readSafeUsageInteger(rec['inputTokens']);
  const validOutput = readSafeUsageInteger(rec['outputTokens']);
  const rawTotal = rec['totalTokens'];
  const validTotal = rawTotal !== undefined ? readSafeUsageInteger(rawTotal) : undefined;
  const hasCorruptTotal = rawTotal !== undefined && validTotal === undefined;

  const rawUncached = rec['uncachedInputTokens'];
  const rawCacheRead = rec['cacheReadInputTokens'];
  const rawCacheCreate = rec['cacheCreationInputTokens'];
  const hasCorruptExtra =
    (rawUncached !== undefined && readSafeUsageInteger(rawUncached) === undefined) ||
    (rawCacheRead !== undefined && readSafeUsageInteger(rawCacheRead) === undefined) ||
    (rawCacheCreate !== undefined && readSafeUsageInteger(rawCacheCreate) === undefined);

  if (validInput === undefined || validOutput === undefined || hasCorruptTotal || hasCorruptExtra) {
    const partial: LlmPartialUsage = {
      ...(validInput !== undefined ? { inputTokens: validInput } : {}),
      ...(validOutput !== undefined ? { outputTokens: validOutput } : {}),
    };
    return Object.keys(partial).length > 0
      ? { isValid: false, partialUsage: partial }
      : { isValid: false };
  }

  const sum = validInput + validOutput;
  if (!Number.isSafeInteger(sum) || sum > MAX_SAFE_USAGE_TOKENS) {
    return { isValid: false };
  }

  const totalTokens = validTotal !== undefined ? Math.max(validTotal, sum) : sum;
  if (!Number.isSafeInteger(totalTokens) || totalTokens > MAX_SAFE_USAGE_TOKENS) {
    return { isValid: false };
  }

  return {
    isValid: true,
    validUsage: {
      ...(usage as LlmUsage),
      inputTokens: validInput,
      outputTokens: validOutput,
      totalTokens,
    },
  };
}

export function resolveLlmUsageTotalTokens(usage: LlmUsage): number {
  const sanitized = sanitizeLlmUsage(usage);
  return sanitized.isValid && sanitized.validUsage !== undefined
    ? sanitized.validUsage.totalTokens
    : 0;
}

export interface BudgetWarningEvent {
  readonly kind: string;
  readonly detail: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface BudgetLedgerOptions {
  config: BudgetConfig;
  store?: Pick<Store, 'getBudgetUsage' | 'getBudgetDaySummary' | 'reserveBudget' | 'settleBudget'> &
    Partial<Pick<Store, 'reconcileStaleBudgetReservations'>>;
  clock?: BudgetClock;
  estimator?: TokenEstimator;
  idGenerator?: () => string;
  instanceId?: string;
  onWarning?: (warning: BudgetWarningEvent) => void;
}

export interface ReserveAttemptOptions {
  platform?: Platform;
  groupId: string;
  isMention: boolean;
  /** When true, enforces only the global daily limit (bypasses per-group cap). */
  globalOnly?: boolean;
  estimatedInputTokens?: number;
  maxOutputTokens: number;
  request?: LlmChatRequest;
  reservationId?: string;
}

export type BudgetDegradeDecision =
  | {
      readonly type: 'silent';
      readonly reason:
        'non_mention_budget_exhausted' | 'hard_limit_exhausted' | 'fixed_reply_cooldown';
    }
  | {
      readonly type: 'fixed_reply';
      readonly text: string;
      readonly reason: 'hard_limit_exhausted';
    };

export interface BudgetReservation {
  readonly reservationId: string;
  readonly dayKey: string;
  readonly groupKey: string;
  readonly reservedTokens: number;
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens: number;
}

export type ReserveAttemptResult =
  | {
      readonly allowed: true;
      readonly reservation: BudgetReservation;
      readonly snapshot: BudgetUsageSnapshot;
    }
  | {
      readonly allowed: false;
      readonly dayKey: string;
      readonly groupKey: string;
      readonly exhaustedScope: 'global' | 'group' | 'both';
      readonly degradeAction: BudgetDegradeDecision;
      readonly snapshot: BudgetUsageSnapshot;
    };

export interface MissingUsageResponseEstimate {
  text?: string;
  toolCalls?: readonly LlmToolCall[];
  partialUsage?: LlmPartialUsage;
}

export type SettleAttemptOutcome =
  | {
      readonly type: 'usage';
      readonly usage: LlmUsage;
      readonly response?: MissingUsageResponseEstimate;
    }
  | {
      readonly type: 'missing_usage';
      readonly response?: MissingUsageResponseEstimate;
    }
  | {
      readonly type: 'timeout';
    }
  | {
      readonly type: 'released';
    };

export interface GroupBudgetStatus {
  readonly dayKey: string;
  readonly groupKey: string;
  readonly globalLimit: number;
  readonly groupLimit: number | null;
  readonly nonMentionGlobalLimit: number;
  readonly nonMentionGroupLimit: number | null;
  readonly globalActiveTokens: number;
  readonly groupActiveTokens: number;
  readonly nonMentionExhausted: boolean;
  readonly hardLimitExhausted: boolean;
  readonly globalRemaining: number;
  readonly groupRemaining: number | null;
  readonly nonMentionGlobalRemaining: number;
  readonly nonMentionGroupRemaining: number | null;
  readonly snapshot: BudgetUsageSnapshot;
}

export const MAX_RESERVATION_FALLBACK_ATTEMPTS = 2;
export const MAX_ABANDONED_RESERVATIONS = 512;

export function buildGroupKey(groupId: string, platform?: Platform): string {
  return platform !== undefined ? `${platform}:${groupId}` : groupId;
}

/**
 * Persistent daily token budget ledger supporting atomic global + per-group reservations,
 * pessimistic input reserve multiplier, reserved mention share, conservative missing-usage /
 * timeout settlement (never less than reserved tokens), and rate-limited degrade actions.
 *
 * Maximum overspend upper bound:
 * At most `sum_{r in concurrent in-flight attempts} max(0, actualTokens(r) - reservedTokens(r))`,
 * i.e. strictly bounded by the unbuffered estimation error of already-admitted in-flight requests
 * before they settle; once settled, actual `usedTokens` is immediately enforced on subsequent reservations.
 */
export class BudgetLedger {
  public readonly instanceId: string;

  private readonly config: BudgetConfig;
  private readonly backend: BudgetStorageBackend;
  private readonly clock: BudgetClock;
  private readonly estimator: TokenEstimator;
  private readonly idGenerator: () => string;
  private readonly onWarning: ((warning: BudgetWarningEvent) => void) | undefined;
  private readonly lastFixedReplyAtByGroup = new Map<string, number>();
  private readonly settledReservationIds = new Set<string>();
  private readonly abandonedReservations = new Map<
    string,
    { readonly reservation: BudgetReservation; readonly action: 'release' | 'timeout' }
  >();
  private lastAbandonedReclaimAtMs: number | null = null;
  private lastReconcileAtMs: number | null = null;

  constructor(options: BudgetLedgerOptions) {
    this.config = options.config;
    this.backend = options.store ?? new InMemoryBudgetBackend();
    this.clock = options.clock ?? SYSTEM_BUDGET_CLOCK;
    this.estimator = options.estimator ?? DEFAULT_TOKEN_ESTIMATOR;
    this.idGenerator = options.idGenerator ?? (() => randomUUID());
    this.onWarning = options.onWarning;
    this.instanceId = options.instanceId ?? randomUUID();
  }

  emitWarning(warning: BudgetWarningEvent): void {
    try {
      this.onWarning?.(warning);
    } catch {
      // Isolate observer errors so warning callbacks never turn handled failures into turn errors.
    }
  }

  markAbandonedReservation(reservation: BudgetReservation, action: 'release' | 'timeout'): void {
    if (this.settledReservationIds.has(reservation.reservationId)) {
      return;
    }
    if (this.abandonedReservations.has(reservation.reservationId)) {
      this.abandonedReservations.set(reservation.reservationId, { reservation, action });
      return;
    }
    if (this.abandonedReservations.size >= MAX_ABANDONED_RESERVATIONS) {
      const oldestEntry = this.abandonedReservations.entries().next().value;
      if (oldestEntry !== undefined) {
        const [oldestId, oldest] = oldestEntry;
        this.abandonedReservations.delete(oldestId);
        this.emitWarning({
          kind: 'abandoned_reservation_evicted',
          detail: `待回收预算预留队列已满 (${MAX_ABANDONED_RESERVATIONS})，已淘汰最旧未回收预留 (${oldestId}, action=${oldest.action}, reservedTokens=${oldest.reservation.reservedTokens}, group=${oldest.reservation.groupKey})`,
          data: {
            reservationId: oldestId,
            dayKey: oldest.reservation.dayKey,
            groupKey: oldest.reservation.groupKey,
            reservedTokens: oldest.reservation.reservedTokens,
            action: oldest.action,
            capacity: MAX_ABANDONED_RESERVATIONS,
          },
        });
      }
    }
    this.abandonedReservations.set(reservation.reservationId, { reservation, action });
  }

  async reclaimAbandonedReservations(): Promise<ReconcileStaleBudgetResult> {
    if (this.abandonedReservations.size === 0) {
      return { reconciledCount: 0, settledTokens: 0, reservationIds: [] };
    }
    const nowMs = this.clock.now();
    const backoffMs = Math.max(
      1,
      this.config.staleReservationMs ?? DEFAULT_BUDGET_CONFIG.staleReservationMs,
    );
    if (
      this.lastAbandonedReclaimAtMs !== null &&
      nowMs >= this.lastAbandonedReclaimAtMs &&
      nowMs - this.lastAbandonedReclaimAtMs < backoffMs
    ) {
      return { reconciledCount: 0, settledTokens: 0, reservationIds: [] };
    }

    this.lastAbandonedReclaimAtMs = nowMs;
    const pending = [...this.abandonedReservations.entries()];
    this.abandonedReservations.clear();

    const reservationIds: string[] = [];
    let settledTokens = 0;
    let reconciledCount = 0;
    let hasFailure = false;

    for (const [reservationId, entry] of pending) {
      if (this.settledReservationIds.has(reservationId)) {
        continue;
      }
      const actualTokens = entry.action === 'release' ? 0 : entry.reservation.reservedTokens;
      try {
        const snapshot = await this.backend.settleBudget({
          reservationId,
          actualTokens,
          timestamp: nowMs,
        });
        this.markReservationSettled(reservationId);
        if (snapshot !== null) {
          reconciledCount += 1;
          settledTokens += actualTokens;
          reservationIds.push(reservationId);
        }
      } catch {
        hasFailure = true;
        this.markAbandonedReservation(entry.reservation, entry.action);
      }
    }

    if (!hasFailure && this.abandonedReservations.size === 0) {
      this.lastAbandonedReclaimAtMs = null;
    }

    return {
      reconciledCount,
      settledTokens,
      reservationIds,
    };
  }

  private markReservationSettled(reservationId: string): void {
    this.abandonedReservations.delete(reservationId);
    if (this.settledReservationIds.has(reservationId)) {
      return;
    }
    if (this.settledReservationIds.size >= 10_000) {
      const oldest = this.settledReservationIds.values().next().value;
      if (oldest !== undefined) {
        this.settledReservationIds.delete(oldest);
      }
    }
    this.settledReservationIds.add(reservationId);
  }

  async reconcileStaleReservations(): Promise<ReconcileStaleBudgetResult> {
    const nowMs = this.clock.now();
    this.lastReconcileAtMs = nowMs;
    const inProcess = await this.reclaimAbandonedReservations();
    if (this.backend.reconcileStaleBudgetReservations === undefined) {
      return inProcess;
    }
    const staleThresholdMs = Math.max(
      1,
      this.config.staleReservationMs ?? DEFAULT_BUDGET_CONFIG.staleReservationMs,
    );
    const stale = await this.backend.reconcileStaleBudgetReservations({
      staleBeforeTimestamp: nowMs - staleThresholdMs,
      excludeInstanceId: this.instanceId,
      timestamp: nowMs,
    });
    return {
      reconciledCount: inProcess.reconciledCount + stale.reconciledCount,
      settledTokens: inProcess.settledTokens + stale.settledTokens,
      reservationIds: [...inProcess.reservationIds, ...stale.reservationIds],
    };
  }

  resolveGroupKey(groupId: string, platform?: Platform): string {
    return buildGroupKey(groupId, platform);
  }

  getDayKey(timestampMs: number = this.clock.now()): string {
    return computeBudgetDayKey(timestampMs, this.config.dayResetOffsetMinutes);
  }

  getNonMentionGlobalLimit(): number {
    return scaleIntegerFractionFloor(this.config.dailyTokens, this.config.reservedForMentionsRatio);
  }

  getNonMentionGroupLimit(): number | null {
    if (this.config.perGroupDailyTokens === null) {
      return null;
    }
    return scaleIntegerFractionFloor(
      this.config.perGroupDailyTokens,
      this.config.reservedForMentionsRatio,
    );
  }

  async reserveForAttempt(options: ReserveAttemptOptions): Promise<ReserveAttemptResult> {
    const nowMs = this.clock.now();
    if (this.abandonedReservations.size > 0) {
      await this.reclaimAbandonedReservations();
    }
    const staleThresholdMs = Math.max(
      1,
      this.config.staleReservationMs ?? DEFAULT_BUDGET_CONFIG.staleReservationMs,
    );
    if (this.lastReconcileAtMs !== null && nowMs - this.lastReconcileAtMs >= staleThresholdMs) {
      await this.reconcileStaleReservations();
    }
    const dayKey = this.getDayKey(nowMs);
    const groupKey = this.resolveGroupKey(options.groupId, options.platform);
    const rawEstimatedInput =
      options.estimatedInputTokens ??
      (options.request !== undefined
        ? estimateChatRequestTokens(options.request, this.estimator)
        : 0);
    const estimatedInputTokens = Math.max(0, Math.round(rawEstimatedInput));
    const multiplier = this.config.inputReserveMultiplier ?? DEFAULT_INPUT_RESERVE_MULTIPLIER;
    const pessimisticInputTokens = Math.ceil(estimatedInputTokens * multiplier);
    const maxOutputTokens = Math.max(0, Math.round(options.maxOutputTokens));
    const reserveTokens = Math.max(1, pessimisticInputTokens + maxOutputTokens);

    const globalLimit = options.isMention
      ? this.config.dailyTokens
      : this.getNonMentionGlobalLimit();
    const groupLimit =
      options.globalOnly === true
        ? null
        : options.isMention
          ? this.config.perGroupDailyTokens
          : this.getNonMentionGroupLimit();

    const reservationId = options.reservationId ?? this.idGenerator();
    const result = await this.backend.reserveBudget({
      reservationId,
      dayKey,
      groupKey,
      tokens: reserveTokens,
      globalLimit,
      groupLimit,
      timestamp: nowMs,
      instanceId: this.instanceId,
    });

    if (!result.reserved) {
      return {
        allowed: false,
        dayKey,
        groupKey,
        exhaustedScope: result.exhaustedScope ?? 'both',
        degradeAction: this.resolveDegradeDecision(groupKey, options.isMention, nowMs),
        snapshot: result.snapshot,
      };
    }

    return {
      allowed: true,
      reservation: {
        reservationId,
        dayKey,
        groupKey,
        reservedTokens: reserveTokens,
        estimatedInputTokens,
        maxOutputTokens,
      },
      snapshot: result.snapshot,
    };
  }

  async settleAttempt(
    reservation: BudgetReservation,
    outcome: SettleAttemptOutcome,
  ): Promise<{ settledTokens: number; snapshot: BudgetUsageSnapshot | null }> {
    const nowMs = this.clock.now();
    let settledTokens: number;

    switch (outcome.type) {
      case 'usage': {
        const sanitized = sanitizeLlmUsage(outcome.usage);
        if (sanitized.isValid && sanitized.validUsage !== undefined) {
          settledTokens = sanitized.validUsage.totalTokens;
        } else {
          settledTokens = this.estimateMissingUsageTokens(reservation, {
            ...(outcome.response ?? {}),
            ...(sanitized.partialUsage !== undefined
              ? { partialUsage: sanitized.partialUsage }
              : outcome.response?.partialUsage !== undefined
                ? { partialUsage: outcome.response.partialUsage }
                : {}),
          });
        }
        break;
      }
      case 'missing_usage':
        settledTokens = this.estimateMissingUsageTokens(reservation, outcome.response);
        break;
      case 'timeout':
        settledTokens = reservation.reservedTokens;
        break;
      case 'released':
        settledTokens = 0;
        break;
    }

    const safeSettledTokens =
      Number.isSafeInteger(settledTokens) && settledTokens >= 0
        ? settledTokens
        : reservation.reservedTokens;

    if (this.settledReservationIds.has(reservation.reservationId)) {
      return {
        settledTokens: outcome.type === 'released' ? 0 : safeSettledTokens,
        snapshot: null,
      };
    }

    const snapshot = await this.backend.settleBudget({
      reservationId: reservation.reservationId,
      actualTokens: safeSettledTokens,
      timestamp: nowMs,
    });

    if (snapshot !== null) {
      this.markReservationSettled(reservation.reservationId);
      return { settledTokens: safeSettledTokens, snapshot };
    }

    if (outcome.type === 'released' || safeSettledTokens <= 0) {
      this.markReservationSettled(reservation.reservationId);
      return { settledTokens: 0, snapshot: null };
    }

    if (outcome.type === 'usage' || outcome.type === 'missing_usage') {
      const dayKey = reservation.dayKey.length > 0 ? reservation.dayKey : this.getDayKey(nowMs);
      const groupKey = reservation.groupKey.length > 0 ? reservation.groupKey : 'unknown';

      this.emitWarning({
        kind: 'missing_reservation_on_settle',
        detail: `预算结算时预留行缺失 (${reservation.reservationId})，按实际用量 ${safeSettledTokens} tokens 追加记入当日已用 (${dayKey}, ${groupKey})`,
        data: {
          reservationId: reservation.reservationId,
          dayKey,
          groupKey,
          reservedTokens: reservation.reservedTokens,
          settledTokens: safeSettledTokens,
          outcomeType: outcome.type,
        },
      });

      const fallbackId = `${reservation.reservationId}:fallback:${this.idGenerator()}`;
      await this.backend.reserveBudget({
        reservationId: fallbackId,
        dayKey,
        groupKey,
        tokens: safeSettledTokens,
        globalLimit: Number.MAX_SAFE_INTEGER,
        groupLimit: Number.MAX_SAFE_INTEGER,
        timestamp: nowMs,
        instanceId: this.instanceId,
      });
      const fallbackSnapshot = await this.backend.settleBudget({
        reservationId: fallbackId,
        actualTokens: safeSettledTokens,
        timestamp: nowMs,
      });
      this.markReservationSettled(reservation.reservationId);
      return { settledTokens: safeSettledTokens, snapshot: fallbackSnapshot };
    }

    this.emitWarning({
      kind: 'missing_reservation_on_timeout_settle',
      detail: `预算超时结算时预留行缺失 (${reservation.reservationId})，可能已被陈旧对账提前结算`,
      data: {
        reservationId: reservation.reservationId,
        dayKey: reservation.dayKey,
        groupKey: reservation.groupKey,
        reservedTokens: reservation.reservedTokens,
      },
    });
    this.markReservationSettled(reservation.reservationId);
    return { settledTokens: safeSettledTokens, snapshot: null };
  }

  settleWithUsage(
    reservation: BudgetReservation,
    usage: LlmUsage,
    response?: MissingUsageResponseEstimate,
  ): Promise<{ settledTokens: number; snapshot: BudgetUsageSnapshot | null }> {
    return this.settleAttempt(reservation, {
      type: 'usage',
      usage,
      ...(response !== undefined ? { response } : {}),
    });
  }

  settleMissingUsage(
    reservation: BudgetReservation,
    response?: MissingUsageResponseEstimate,
  ): Promise<{ settledTokens: number; snapshot: BudgetUsageSnapshot | null }> {
    return this.settleAttempt(reservation, {
      type: 'missing_usage',
      ...(response !== undefined ? { response } : {}),
    });
  }

  settleTimeout(
    reservation: BudgetReservation,
  ): Promise<{ settledTokens: number; snapshot: BudgetUsageSnapshot | null }> {
    return this.settleAttempt(reservation, { type: 'timeout' });
  }

  releaseReservation(
    reservation: BudgetReservation,
  ): Promise<{ settledTokens: number; snapshot: BudgetUsageSnapshot | null }> {
    return this.settleAttempt(reservation, { type: 'released' });
  }

  /**
   * Records usage for an already-executed network attempt that did not reserve upfront
   * (e.g. a custom/fake LlmClient reporting multiple transport attempts without invoking
   * `onBeforeRetryAttempt`). Ensures `usedTokens` accounts for every billed/unknown attempt.
   */
  async recordUnreservedAttempt(params: {
    platform?: Platform;
    groupId: string;
    estimatedInputTokens: number;
    maxOutputTokens: number;
    outcome: SettleAttemptOutcome;
  }): Promise<{ settledTokens: number; snapshot: BudgetUsageSnapshot | null }> {
    const nowMs = this.clock.now();
    const dayKey = this.getDayKey(nowMs);
    const groupKey = this.resolveGroupKey(params.groupId, params.platform);
    const estimatedInputTokens = Math.max(0, Math.round(params.estimatedInputTokens));
    const multiplier = this.config.inputReserveMultiplier ?? DEFAULT_INPUT_RESERVE_MULTIPLIER;
    const pessimisticInput = Math.ceil(estimatedInputTokens * multiplier);
    const maxOutputTokens = Math.max(0, Math.round(params.maxOutputTokens));
    const reservedTokens = Math.max(1, pessimisticInput + maxOutputTokens);
    const reservationId = this.idGenerator();

    await this.backend.reserveBudget({
      reservationId,
      dayKey,
      groupKey,
      tokens: reservedTokens,
      globalLimit: Number.MAX_SAFE_INTEGER,
      groupLimit: Number.MAX_SAFE_INTEGER,
      timestamp: nowMs,
      instanceId: this.instanceId,
    });

    const syntheticReservation: BudgetReservation = {
      reservationId,
      dayKey,
      groupKey,
      reservedTokens,
      estimatedInputTokens,
      maxOutputTokens,
    };

    try {
      return await this.settleAttempt(syntheticReservation, params.outcome);
    } catch (error: unknown) {
      await this.backend
        .settleBudget({
          reservationId,
          actualTokens: reservedTokens,
          timestamp: this.clock.now(),
        })
        .catch(() => undefined);
      throw error;
    }
  }

  async getGroupStatus(groupId: string, platform?: Platform): Promise<GroupBudgetStatus> {
    const nowMs = this.clock.now();
    const dayKey = this.getDayKey(nowMs);
    const groupKey = this.resolveGroupKey(groupId, platform);
    const snapshot = await this.backend.getBudgetUsage(dayKey, groupKey);

    const globalActive = snapshot.globalUsedTokens + snapshot.globalReservedTokens;
    const groupActive = snapshot.groupUsedTokens + snapshot.groupReservedTokens;

    const nonMentionGlobalLimit = this.getNonMentionGlobalLimit();
    const nonMentionGroupLimit = this.getNonMentionGroupLimit();

    const nonMentionExhausted =
      globalActive >= nonMentionGlobalLimit ||
      (nonMentionGroupLimit !== null && groupActive >= nonMentionGroupLimit);
    const hardLimitExhausted =
      globalActive >= this.config.dailyTokens ||
      (this.config.perGroupDailyTokens !== null && groupActive >= this.config.perGroupDailyTokens);

    return {
      dayKey,
      groupKey,
      globalLimit: this.config.dailyTokens,
      groupLimit: this.config.perGroupDailyTokens,
      nonMentionGlobalLimit,
      nonMentionGroupLimit,
      globalActiveTokens: globalActive,
      groupActiveTokens: groupActive,
      nonMentionExhausted,
      hardLimitExhausted,
      globalRemaining: Math.max(0, this.config.dailyTokens - globalActive),
      groupRemaining:
        this.config.perGroupDailyTokens !== null
          ? Math.max(0, this.config.perGroupDailyTokens - groupActive)
          : null,
      nonMentionGlobalRemaining: Math.max(0, nonMentionGlobalLimit - globalActive),
      nonMentionGroupRemaining:
        nonMentionGroupLimit !== null ? Math.max(0, nonMentionGroupLimit - groupActive) : null,
      snapshot,
    };
  }

  getDaySummary(dayKey: string = this.getDayKey()): Promise<BudgetDaySummary> {
    return this.backend.getBudgetDaySummary(dayKey);
  }

  private estimateMissingUsageTokens(
    reservation: BudgetReservation,
    response?: MissingUsageResponseEstimate,
  ): number {
    if (response === undefined) {
      return reservation.reservedTokens;
    }

    const partial = response.partialUsage;
    const validPartialInput = readSafeUsageInteger(partial?.inputTokens);
    const validPartialOutput = readSafeUsageInteger(partial?.outputTokens);

    const inputEstimate =
      validPartialInput !== undefined ? validPartialInput : reservation.estimatedInputTokens;

    let outputEstimate = 0;
    if (validPartialOutput !== undefined) {
      outputEstimate = validPartialOutput;
    } else {
      if (response.text !== undefined && response.text.length > 0) {
        outputEstimate += estimateTextTokens(response.text, this.estimator);
      }
      if (response.toolCalls !== undefined && response.toolCalls.length > 0) {
        outputEstimate += estimateToolCallsTokens(response.toolCalls, this.estimator);
      }
    }

    const combined = inputEstimate + outputEstimate;
    // Never settle less than the pessimistic reservedTokens when response lacks complete usage.
    return Number.isSafeInteger(combined)
      ? Math.max(reservation.reservedTokens, combined)
      : reservation.reservedTokens;
  }

  private resolveDegradeDecision(
    groupKey: string,
    isMention: boolean,
    nowMs: number,
  ): BudgetDegradeDecision {
    if (!isMention) {
      return {
        type: 'silent',
        reason: 'non_mention_budget_exhausted',
      };
    }

    if (this.config.degradeAction === 'silent') {
      return {
        type: 'silent',
        reason: 'hard_limit_exhausted',
      };
    }

    const effectiveCooldownMs = Math.max(
      MIN_FIXED_REPLY_COOLDOWN_MS,
      this.config.fixedReplyCooldownMs,
    );
    const lastSentAt = this.lastFixedReplyAtByGroup.get(groupKey);
    if (lastSentAt !== undefined && nowMs - lastSentAt < effectiveCooldownMs) {
      return {
        type: 'silent',
        reason: 'fixed_reply_cooldown',
      };
    }

    this.lastFixedReplyAtByGroup.set(groupKey, nowMs);
    return {
      type: 'fixed_reply',
      text: this.config.fixedDegradeReply,
      reason: 'hard_limit_exhausted',
    };
  }
}
