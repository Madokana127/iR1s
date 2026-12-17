import type { ConversationContinuationConfig } from '../config/index.js';
import { resolveReplyTargetMessageId, type AddressingResult } from './addressing.js';
import {
  computeTopicTokenOverlap,
  extractMessageTextSegments,
  extractTopicTokens,
  hasAnaphoricFollowUpCue,
  hasExplicitTopicShiftCue,
  isSelfContainedNewRequest,
  stripNamesAndAliasesForTopic,
} from './context-selection.js';
import type { ChatMessage, Platform } from './events.js';

export type ContinuationMatchStatus = 'strong' | 'candidate' | 'none';

export type ContinuationStrongEvidence = 'reply_to_thread_anchor' | 'alias_with_open_question';

export type ContinuationCandidateReason = 'same_target_within_ttl';

export type ContinuationNoneReason =
  | 'disabled'
  | 'no_open_thread'
  | 'expired'
  | 'recalled'
  | 'directed_to_other'
  | 'non_answer_message'
  | 'bot_sender'
  | 'different_sender'
  | 'topic_shifted';

export interface BotQuestionThread {
  readonly threadId: string;
  readonly platform: Platform;
  readonly groupId: string;
  readonly questionMessageId: string;
  readonly targetUserIds: readonly string[];
  readonly anchorMessageIds: readonly string[];
  readonly askedAtMs: number;
  readonly expiresAtMs: number;
  readonly status: 'open' | 'resolved';
  readonly resolvedAtMs?: number;
  readonly resolvedByMessageId?: string;
}

export interface ContinuationCandidate {
  readonly messageId: string;
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  readonly threadId: string;
  readonly timestampMs: number;
  readonly expiresAtMs: number;
  readonly reason: ContinuationCandidateReason;
}

export interface OpenHumanQuestion {
  readonly messageId: string;
  readonly platform: Platform;
  readonly groupId: string;
  readonly authorUserId: string;
  readonly askedAtMs: number;
  readonly expiresAtMs: number;
}

export interface ContinuationEvaluation {
  readonly status: ContinuationMatchStatus;
  readonly evidence?: ContinuationStrongEvidence;
  readonly candidateReason?: ContinuationCandidateReason;
  readonly noneReason?: ContinuationNoneReason;
  readonly threadId?: string;
  readonly questionMessageId?: string;
  readonly anchorMessageIds?: readonly string[];
  readonly candidate?: ContinuationCandidate;
}

export interface GroupContinuationSnapshot {
  readonly platform: Platform;
  readonly groupId: string;
  readonly openThreads: readonly BotQuestionThread[];
  readonly candidates: readonly ContinuationCandidate[];
  readonly openHumanQuestions: readonly OpenHumanQuestion[];
}

export interface RecordBotQuestionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly message: ChatMessage;
  readonly targetUserIds: readonly string[];
  readonly anchorMessageIds?: readonly string[];
  readonly anchorTexts?: readonly string[];
  readonly botAliases?: readonly string[];
  readonly turnKey?: string;
  readonly timestampMs?: number;
  readonly nowMs: number;
}

export interface EvaluateContinuationParams {
  readonly message: ChatMessage;
  readonly addressing: AddressingResult;
  readonly selfUserId: string;
  readonly botAliases?: readonly string[];
  readonly isBotSender: boolean;
  readonly isNonAnswer: boolean;
  readonly nowMs: number;
  readonly recordCandidate?: boolean;
}

interface InternalThread {
  readonly threadId: string;
  readonly platform: Platform;
  readonly groupId: string;
  questionMessageId: string;
  readonly questionMessageIds: Set<string>;
  readonly targetUserIds: Set<string>;
  readonly anchorMessageIds: Set<string>;
  readonly topicTokens: Set<string>;
  readonly turnKey?: string;
  askedAtMs: number;
  expiresAtMs: number;
}

interface InternalGroupState {
  readonly platform: Platform;
  readonly groupId: string;
  readonly threads: Map<string, InternalThread>;
  readonly candidates: ContinuationCandidate[];
  readonly humanQuestions: Map<string, OpenHumanQuestion>;
}

function groupScopeKey(platform: Platform, groupId: string): string {
  return `${platform}\0${groupId}`;
}

function hasImageSegment(message: ChatMessage): boolean {
  return message.segments.some((seg) => seg.type === 'image');
}

function toPublicThread(thread: InternalThread): BotQuestionThread {
  return {
    threadId: thread.threadId,
    platform: thread.platform,
    groupId: thread.groupId,
    questionMessageId: thread.questionMessageId,
    targetUserIds: [...thread.targetUserIds],
    anchorMessageIds: [...thread.anchorMessageIds],
    askedAtMs: thread.askedAtMs,
    expiresAtMs: thread.expiresAtMs,
    status: 'open',
  };
}

/**
 * Platform- and group-isolated, bounded, expiring short-term conversation state
 * for M7-1 continuation matching and explicit human question attribution.
 */
export class ConversationContinuationTracker {
  private readonly config: ConversationContinuationConfig;
  private readonly groups = new Map<string, InternalGroupState>();

  constructor(config: ConversationContinuationConfig) {
    this.config = config;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  private pruneGroup(state: InternalGroupState, nowMs: number): boolean {
    let hadExpiredThread = false;
    for (const [threadId, thread] of state.threads.entries()) {
      if (nowMs >= thread.expiresAtMs) {
        state.threads.delete(threadId);
        hadExpiredThread = true;
      }
    }

    for (let i = state.candidates.length - 1; i >= 0; i -= 1) {
      const candidate = state.candidates[i];
      if (
        candidate === undefined ||
        nowMs >= candidate.expiresAtMs ||
        !state.threads.has(candidate.threadId)
      ) {
        state.candidates.splice(i, 1);
      }
    }

    for (const [msgId, q] of state.humanQuestions.entries()) {
      if (nowMs >= q.expiresAtMs) {
        state.humanQuestions.delete(msgId);
      }
    }

    return hadExpiredThread;
  }

  private getOrCreateGroup(platform: Platform, groupId: string, nowMs: number): InternalGroupState {
    const key = groupScopeKey(platform, groupId);
    const existing = this.groups.get(key);
    if (existing !== undefined) {
      this.pruneGroup(existing, nowMs);
      this.groups.delete(key);
      this.groups.set(key, existing);
      return existing;
    }

    if (this.groups.size >= this.config.maxGroups) {
      for (const [candidateKey, candidateState] of this.groups.entries()) {
        this.pruneGroup(candidateState, nowMs);
        if (
          candidateState.threads.size === 0 &&
          candidateState.candidates.length === 0 &&
          candidateState.humanQuestions.size === 0
        ) {
          this.groups.delete(candidateKey);
        }
        if (this.groups.size < this.config.maxGroups) {
          break;
        }
      }
      while (this.groups.size >= this.config.maxGroups) {
        const oldestKey = this.groups.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.groups.delete(oldestKey);
      }
    }

    const created: InternalGroupState = {
      platform,
      groupId,
      threads: new Map(),
      candidates: [],
      humanQuestions: new Map(),
    };
    this.groups.set(key, created);
    return created;
  }

  private getExistingGroup(
    platform: Platform,
    groupId: string,
    nowMs: number,
  ): { state: InternalGroupState; hadExpiredThread: boolean } | undefined {
    const key = groupScopeKey(platform, groupId);
    const existing = this.groups.get(key);
    if (existing === undefined) {
      return undefined;
    }
    const hadExpiredThread = this.pruneGroup(existing, nowMs);
    this.groups.delete(key);
    this.groups.set(key, existing);
    return { state: existing, hadExpiredThread };
  }

  private addCandidateBounded(state: InternalGroupState, candidate: ContinuationCandidate): void {
    const existingIdx = state.candidates.findIndex(
      (item) => item.messageId === candidate.messageId,
    );
    if (existingIdx !== -1) {
      state.candidates.splice(existingIdx, 1);
    }
    state.candidates.push(candidate);
    if (state.candidates.length > this.config.maxCandidatesPerGroup) {
      state.candidates.splice(0, state.candidates.length - this.config.maxCandidatesPerGroup);
    }
  }

  recordBotQuestionSent(params: RecordBotQuestionParams): boolean {
    if (!this.config.enabled) {
      return false;
    }
    const { message, platform, groupId, nowMs } = params;
    if (
      message.recalled === true ||
      message.isHistoryBackfill === true ||
      !message.isSelf ||
      message.platform !== platform ||
      message.groupId !== groupId
    ) {
      return false;
    }

    const targets = new Set<string>();
    for (const uid of params.targetUserIds) {
      const clean = uid.trim();
      if (clean.length > 0 && clean !== 'all') {
        targets.add(clean);
      }
    }
    if (targets.size === 0) {
      return false;
    }

    const askedAtMs = params.timestampMs ?? message.timestamp;
    const expiresAtMs = askedAtMs + this.config.ttlMs;
    if (nowMs >= expiresAtMs) {
      return false;
    }

    const anchors = new Set<string>();
    for (const anchorId of params.anchorMessageIds ?? []) {
      const clean = anchorId.trim();
      if (clean.length > 0 && clean !== message.messageId) {
        anchors.add(clean);
      }
    }

    const tokenOptions =
      params.botAliases !== undefined ? { botAliases: params.botAliases } : undefined;
    const threadTokens = extractTopicTokens(extractMessageTextSegments(message), tokenOptions);
    for (const anchorText of params.anchorTexts ?? []) {
      for (const token of extractTopicTokens(anchorText, tokenOptions)) {
        threadTokens.add(token);
      }
    }

    const state = this.getOrCreateGroup(platform, groupId, nowMs);
    const existingSameTurn =
      params.turnKey !== undefined
        ? [...state.threads.values()].find(
            (t) =>
              t.turnKey !== undefined &&
              t.turnKey === params.turnKey &&
              [...targets].every((uid) => t.targetUserIds.has(uid)),
          )
        : undefined;

    if (existingSameTurn !== undefined) {
      existingSameTurn.questionMessageId = message.messageId;
      existingSameTurn.questionMessageIds.add(message.messageId);
      for (const anchorId of anchors) {
        existingSameTurn.anchorMessageIds.add(anchorId);
      }
      for (const token of threadTokens) {
        existingSameTurn.topicTokens.add(token);
      }
      existingSameTurn.askedAtMs = askedAtMs;
      existingSameTurn.expiresAtMs = expiresAtMs;
      state.threads.delete(existingSameTurn.threadId);
      state.threads.set(existingSameTurn.threadId, existingSameTurn);
    } else {
      const threadId = message.messageId;
      state.threads.delete(threadId);
      state.threads.set(threadId, {
        threadId,
        platform,
        groupId,
        questionMessageId: message.messageId,
        questionMessageIds: new Set([message.messageId]),
        targetUserIds: targets,
        anchorMessageIds: anchors,
        topicTokens: threadTokens,
        ...(params.turnKey !== undefined ? { turnKey: params.turnKey } : {}),
        askedAtMs,
        expiresAtMs,
      });
    }

    while (state.threads.size > this.config.maxThreadsPerGroup) {
      const oldestThreadId = state.threads.keys().next().value;
      if (oldestThreadId === undefined) {
        break;
      }
      state.threads.delete(oldestThreadId);
    }
    this.pruneGroup(state, nowMs);
    return true;
  }

  resolveThread(platform: Platform, groupId: string, threadId: string, nowMs: number): boolean {
    if (!this.config.enabled) {
      return false;
    }
    const found = this.getExistingGroup(platform, groupId, nowMs);
    if (found === undefined) {
      return false;
    }
    const deleted = found.state.threads.delete(threadId);
    if (deleted) {
      this.pruneGroup(found.state, nowMs);
    }
    return deleted;
  }

  resolveThreadsOnDirectReply(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly message: ChatMessage;
    readonly isNonAnswer: boolean;
    readonly nowMs: number;
  }): number {
    if (!this.config.enabled || params.isNonAnswer) {
      return 0;
    }
    const found = this.getExistingGroup(params.platform, params.groupId, params.nowMs);
    if (found === undefined) {
      return 0;
    }
    const replyTargetId = resolveReplyTargetMessageId(params.message);
    if (replyTargetId === undefined) {
      return 0;
    }
    let resolvedCount = 0;
    for (const [threadId, thread] of found.state.threads.entries()) {
      if (
        thread.questionMessageIds.has(replyTargetId) &&
        thread.targetUserIds.has(params.message.sender.userId) &&
        params.message.timestamp >= thread.askedAtMs
      ) {
        found.state.threads.delete(threadId);
        resolvedCount += 1;
      }
    }
    if (resolvedCount > 0) {
      this.pruneGroup(found.state, params.nowMs);
    }
    return resolvedCount;
  }

  resolveThreadsByBotFollowUp(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly targetUserIds?: readonly string[];
    readonly threadIds?: readonly string[];
    readonly replyToMessageId?: string;
    readonly replyToMessageIds?: readonly string[];
    readonly triggerTimestampMs: number;
    readonly excludeThreadIds?: ReadonlySet<string>;
    readonly nowMs: number;
  }): number {
    if (!this.config.enabled) {
      return 0;
    }
    const found = this.getExistingGroup(params.platform, params.groupId, params.nowMs);
    if (found === undefined) {
      return 0;
    }
    const explicitThreads =
      params.threadIds !== undefined && params.threadIds.length > 0
        ? new Set(params.threadIds)
        : undefined;
    const allowedTargets =
      params.targetUserIds !== undefined && params.targetUserIds.length > 0
        ? new Set(params.targetUserIds)
        : undefined;
    const replyIds = new Set<string>();
    if (params.replyToMessageId !== undefined) {
      replyIds.add(params.replyToMessageId);
    }
    for (const id of params.replyToMessageIds ?? []) {
      replyIds.add(id);
    }
    let resolvedCount = 0;
    for (const [threadId, thread] of found.state.threads.entries()) {
      if (params.excludeThreadIds?.has(threadId)) {
        continue;
      }
      if (params.triggerTimestampMs < thread.askedAtMs) {
        continue;
      }
      if (
        allowedTargets !== undefined &&
        ![...allowedTargets].some((uid) => thread.targetUserIds.has(uid))
      ) {
        continue;
      }
      const matchedExplicitThread = explicitThreads?.has(threadId) === true;
      let matchedReply = false;
      for (const replyId of replyIds) {
        if (thread.questionMessageIds.has(replyId) || thread.anchorMessageIds.has(replyId)) {
          matchedReply = true;
          break;
        }
      }
      if (matchedExplicitThread || matchedReply) {
        found.state.threads.delete(threadId);
        resolvedCount += 1;
      }
    }
    if (resolvedCount > 0) {
      this.pruneGroup(found.state, params.nowMs);
    }
    return resolvedCount;
  }

  recordHumanQuestion(message: ChatMessage, nowMs: number): boolean {
    if (!this.config.enabled) {
      return false;
    }
    if (message.recalled === true || message.isHistoryBackfill === true || message.isSelf) {
      return false;
    }
    const expiresAtMs = message.timestamp + this.config.ttlMs;
    if (nowMs >= expiresAtMs) {
      return false;
    }
    const state = this.getOrCreateGroup(message.platform, message.groupId, nowMs);
    state.humanQuestions.delete(message.messageId);
    state.humanQuestions.set(message.messageId, {
      messageId: message.messageId,
      platform: message.platform,
      groupId: message.groupId,
      authorUserId: message.sender.userId,
      askedAtMs: message.timestamp,
      expiresAtMs,
    });
    while (state.humanQuestions.size > this.config.maxThreadsPerGroup) {
      const oldestMsgId = state.humanQuestions.keys().next().value;
      if (oldestMsgId === undefined) {
        break;
      }
      state.humanQuestions.delete(oldestMsgId);
    }
    return true;
  }

  recordHumanReplyAttribution(params: {
    readonly message: ChatMessage;
    readonly selfUserId: string;
    readonly isNonAnswer: boolean;
    readonly nowMs: number;
  }): number {
    if (!this.config.enabled || params.isNonAnswer) {
      return 0;
    }
    const { message, nowMs } = params;
    if (message.recalled === true || message.isHistoryBackfill === true || message.isSelf) {
      return 0;
    }
    const found = this.getExistingGroup(message.platform, message.groupId, nowMs);
    if (found === undefined || found.state.humanQuestions.size === 0) {
      return 0;
    }

    const atUserIds: string[] = [];
    let hasExternalReply = false;
    for (const seg of message.segments) {
      if (seg.type === 'at') {
        atUserIds.push(seg.userId);
      } else if (seg.type === 'unknown' && seg.originalType === 'external_reply') {
        hasExternalReply = true;
      }
    }
    if (hasExternalReply) {
      return 0;
    }

    const replyTargetId = resolveReplyTargetMessageId(message);
    let resolved = 0;

    if (replyTargetId !== undefined) {
      const q = found.state.humanQuestions.get(replyTargetId);
      if (
        q !== undefined &&
        q.authorUserId !== message.sender.userId &&
        !(atUserIds.length > 0 && !atUserIds.includes(q.authorUserId))
      ) {
        found.state.humanQuestions.delete(replyTargetId);
        resolved += 1;
      }
      return resolved;
    }

    if (atUserIds.length > 0) {
      const targetAuthors = new Set(
        atUserIds.filter(
          (uid) => uid !== 'all' && uid !== params.selfUserId && uid !== message.sender.userId,
        ),
      );
      for (const [msgId, q] of found.state.humanQuestions.entries()) {
        if (targetAuthors.has(q.authorUserId)) {
          found.state.humanQuestions.delete(msgId);
          resolved += 1;
        }
      }
      return resolved;
    }

    // Plain unattributed messages NEVER clear open human questions under M7-1.
    return 0;
  }

  recordMessageRecalled(
    platform: Platform,
    groupId: string,
    messageId: string,
    nowMs: number,
  ): boolean {
    if (!this.config.enabled) {
      return false;
    }
    const found = this.getExistingGroup(platform, groupId, nowMs);
    if (found === undefined) {
      return false;
    }
    const state = found.state;
    let changed = false;

    for (const [threadId, thread] of state.threads.entries()) {
      if (thread.questionMessageIds.has(messageId) || thread.anchorMessageIds.has(messageId)) {
        state.threads.delete(threadId);
        changed = true;
      }
    }

    for (let i = state.candidates.length - 1; i >= 0; i -= 1) {
      const candidate = state.candidates[i];
      if (
        candidate === undefined ||
        candidate.messageId === messageId ||
        !state.threads.has(candidate.threadId)
      ) {
        state.candidates.splice(i, 1);
        changed = true;
      }
    }

    if (state.humanQuestions.delete(messageId)) {
      changed = true;
    }

    return changed;
  }

  recordMessageUpdated(message: ChatMessage, nowMs: number): void {
    if (!this.config.enabled) {
      return;
    }
    const found = this.getExistingGroup(message.platform, message.groupId, nowMs);
    if (found === undefined) {
      return;
    }
    for (let i = found.state.candidates.length - 1; i >= 0; i -= 1) {
      if (found.state.candidates[i]?.messageId === message.messageId) {
        found.state.candidates.splice(i, 1);
      }
    }
  }

  clearGroup(platform: Platform, groupId: string): boolean {
    return this.groups.delete(groupScopeKey(platform, groupId));
  }

  evaluateMessage(params: EvaluateContinuationParams): ContinuationEvaluation {
    if (!this.config.enabled) {
      return { status: 'none', noneReason: 'disabled' };
    }

    const { message, addressing, selfUserId, isBotSender, isNonAnswer, nowMs } = params;
    if (
      isBotSender ||
      message.isSelf ||
      message.sender.userId === selfUserId ||
      message.sender.isBot === true
    ) {
      return { status: 'none', noneReason: 'bot_sender' };
    }
    if (message.recalled === true || message.isHistoryBackfill === true) {
      return { status: 'none', noneReason: 'recalled' };
    }

    const found = this.getExistingGroup(message.platform, message.groupId, nowMs);
    if (found === undefined) {
      return { status: 'none', noneReason: 'no_open_thread' };
    }
    const { state, hadExpiredThread } = found;
    if (state.threads.size === 0) {
      return { status: 'none', noneReason: hadExpiredThread ? 'expired' : 'no_open_thread' };
    }

    let hasAtOther = false;
    let hasExternalReply = false;
    for (const seg of message.segments) {
      if (seg.type === 'at' && seg.userId !== selfUserId) {
        hasAtOther = true;
      } else if (seg.type === 'unknown' && seg.originalType === 'external_reply') {
        hasExternalReply = true;
      }
    }
    if (hasAtOther || hasExternalReply) {
      return { status: 'none', noneReason: 'directed_to_other' };
    }

    const senderId = message.sender.userId;
    const replyTargetId = resolveReplyTargetMessageId(message);
    const hasContentForThreadReply = !isNonAnswer || hasImageSegment(message);
    const threadsNewestFirst = [...state.threads.values()].reverse();

    if (replyTargetId !== undefined) {
      const matchedThread = threadsNewestFirst.find(
        (thread) =>
          (thread.questionMessageIds.has(replyTargetId) ||
            thread.anchorMessageIds.has(replyTargetId)) &&
          thread.targetUserIds.has(senderId) &&
          message.timestamp >= thread.askedAtMs,
      );
      if (matchedThread === undefined) {
        return { status: 'none', noneReason: 'directed_to_other' };
      }
      if (!hasContentForThreadReply) {
        return {
          status: 'none',
          noneReason: 'non_answer_message',
          threadId: matchedThread.threadId,
          questionMessageId: matchedThread.questionMessageId,
        };
      }
      return {
        status: 'strong',
        evidence: 'reply_to_thread_anchor',
        threadId: matchedThread.threadId,
        questionMessageId: matchedThread.questionMessageId,
        anchorMessageIds: [...matchedThread.anchorMessageIds],
      };
    }

    const targetedThreads = threadsNewestFirst.filter(
      (thread) => thread.targetUserIds.has(senderId) && message.timestamp >= thread.askedAtMs,
    );
    if (targetedThreads.length === 0) {
      return { status: 'none', noneReason: 'different_sender' };
    }

    const tokenOptions =
      params.botAliases !== undefined ? { botAliases: params.botAliases } : undefined;
    const rawText = extractMessageTextSegments(message);
    const topicText = stripNamesAndAliasesForTopic(rawText, tokenOptions);
    const msgTokens = extractTopicTokens(rawText, tokenOptions);

    if (topicText.length > 0 && hasExplicitTopicShiftCue(topicText)) {
      return { status: 'none', noneReason: 'topic_shifted' };
    }

    let targetedThread = targetedThreads[0]!;
    let bestOverlap = 0;
    for (const candidateThread of targetedThreads) {
      const overlap = computeTopicTokenOverlap(msgTokens, candidateThread.topicTokens);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        targetedThread = candidateThread;
      }
    }

    if (!hasContentForThreadReply) {
      return {
        status: 'none',
        noneReason: 'non_answer_message',
        threadId: targetedThread.threadId,
        questionMessageId: targetedThread.questionMessageId,
      };
    }

    const anaphora = hasAnaphoricFollowUpCue(topicText);
    if (
      bestOverlap === 0 &&
      !anaphora.isAnaphoric &&
      isSelfContainedNewRequest(topicText, msgTokens)
    ) {
      return { status: 'none', noneReason: 'topic_shifted' };
    }

    if (addressing.hasWeakSignal) {
      return {
        status: 'strong',
        evidence: 'alias_with_open_question',
        threadId: targetedThread.threadId,
        questionMessageId: targetedThread.questionMessageId,
        anchorMessageIds: [...targetedThread.anchorMessageIds],
      };
    }

    const candidate: ContinuationCandidate = {
      messageId: message.messageId,
      platform: message.platform,
      groupId: message.groupId,
      userId: senderId,
      threadId: targetedThread.threadId,
      timestampMs: nowMs,
      expiresAtMs: targetedThread.expiresAtMs,
      reason: 'same_target_within_ttl',
    };
    if (params.recordCandidate !== false) {
      this.addCandidateBounded(state, candidate);
    }

    return {
      status: 'candidate',
      candidateReason: 'same_target_within_ttl',
      threadId: targetedThread.threadId,
      questionMessageId: targetedThread.questionMessageId,
      anchorMessageIds: [...targetedThread.anchorMessageIds],
      candidate,
    };
  }

  getSnapshot(platform: Platform, groupId: string, nowMs: number): GroupContinuationSnapshot {
    const found = this.getExistingGroup(platform, groupId, nowMs);
    if (found === undefined) {
      return {
        platform,
        groupId,
        openThreads: [],
        candidates: [],
        openHumanQuestions: [],
      };
    }
    return {
      platform,
      groupId,
      openThreads: [...found.state.threads.values()].map(toPublicThread),
      candidates: [...found.state.candidates],
      openHumanQuestions: [...found.state.humanQuestions.values()],
    };
  }
}
