import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import { SimAdapter } from '../../src/adapters/sim/sim-adapter.js';
import { createAppConfigWithDefaults } from '../../src/config/index.js';
import { REFLECTION_BUDGET_GROUP_KEY } from '../../src/core/background-reflection.js';
import type { ChatMessage } from '../../src/core/events.js';
import {
  extractRequestText,
  extractPromptBlock,
  createBenchmarkHarness,
  buildVariantSettings,
  parseMemoryNoteLines,
  runVariantEvaluation,
  type BenchmarkHarness,
  type VariantEvaluationResult,
} from './evaluator.js';
import {
  M9_ALL_OFF_VARIANT,
  M9_ALL_ON_VARIANT,
  M9_FORGET_MESSAGES,
  M9_GROUPS,
  M9_MEMBERS,
  M9_MEMORY_TRUTH,
  M9_PERSONA,
  M9_RESET_MESSAGES,
  M9_SELF_USER_ID,
  M9_SYNTHETIC_TEXT_SAMPLES,
  M9_VARIANT_NAMES,
  M9_YESTERDAY_MESSAGES,
  getVariantSpec,
  type M9VariantName,
  type SyntheticMessageSpec,
} from './scenarios.js';
import { BotRuntime } from '../../src/runtime/index.js';
import { SqliteStore } from '../../src/store/index.js';

const results = new Map<M9VariantName, VariantEvaluationResult>();

beforeAll(async () => {
  for (const name of M9_VARIANT_NAMES) {
    const result = await runVariantEvaluation(getVariantSpec(name), {
      includeRecordedRequests: false,
    });
    results.set(name, result);
  }
});

function variant(name: M9VariantName): VariantEvaluationResult {
  const result = results.get(name);
  if (result === undefined) {
    throw new Error(`variant result missing: ${name}`);
  }
  return result;
}

function directMessageSpec(
  messageId: string,
  member: SyntheticMessageSpec['member'],
  text: string,
): SyntheticMessageSpec {
  return { messageId, member, text, directMention: true };
}

function createAbortableHangingLlmClient(): import('../../src/llm/index.js').LlmClient {
  return {
    provider: 'm9-offline-hanging',
    kind: 'openai',
    model: 'm9-offline-hanging',
    chat: (request) =>
      new Promise((_resolve, reject) => {
        const signal = request.signal;
        if (signal?.aborted === true) {
          reject(new Error('aborted'));
          return;
        }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  };
}

function createRecordingOnlyChatClient(): {
  client: import('../../src/llm/index.js').LlmClient;
  requests: import('../../src/llm/index.js').LlmChatRequest[];
} {
  const requests: import('../../src/llm/index.js').LlmChatRequest[] = [];
  return {
    requests,
    client: {
      provider: 'm9-offline-chat-recorder',
      kind: 'openai',
      model: 'm9-offline-chat-recorder',
      chat: (request) => {
        requests.push(request);
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'm9-offline-runtime-send',
              name: 'send_messages',
              arguments: { messages: [{ text: '收到，我在听。' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        });
      },
    },
  };
}

function userPromptText(request: {
  readonly messages: readonly import('../../src/llm/index.js').LlmMessage[];
}): string {
  return request.messages
    .map((message) => {
      const content = message.content;
      if (content === undefined) {
        return '';
      }
      if (typeof content === 'string') {
        return content;
      }
      return content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    })
    .join('\n');
}

function reflectionChatLog(prompt: string): string {
  const match = /<untrusted_chat_log>([\s\S]*?)<\/untrusted_chat_log>/u.exec(prompt);
  return match?.[1] ?? '';
}

async function openContinuationThread(harness: BenchmarkHarness, groupId: string): Promise<void> {
  const clock = harness.clock;
  const botQuestion: ChatMessage = {
    platform: 'sim',
    groupId,
    messageId: `m-bot-question-${clock.now()}`,
    sender: { userId: M9_SELF_USER_ID, nickname: M9_PERSONA.name },
    timestamp: clock.now(),
    segments: [{ type: 'text', text: '怎么啦？要不要说说看？' }],
    isSelf: true,
  };
  await harness.store.insertMessage(botQuestion);
  harness.speakGate.recordBotQuestionSent({
    platform: 'sim',
    groupId,
    message: botQuestion,
    targetUserIds: [M9_MEMBERS.jia.userId],
  });
  await harness.advance(5_000);
}

async function sendDirectMessage(
  harness: BenchmarkHarness,
  groupId: string,
  spec: SyntheticMessageSpec,
): Promise<ReturnType<BenchmarkHarness['dispatchMessage']>> {
  return harness.dispatchMessage(harness.makeMessage(spec, groupId));
}

function chatPromptForTrigger(
  result: VariantEvaluationResult,
  senderUserId: string,
  triggerText: string,
): string | undefined {
  for (const entry of result.recordedRequests) {
    if (entry.kind !== 'chat' || entry.slot !== 'chat') {
      continue;
    }
    const text = extractRequestText(entry.request);
    if (
      userPromptText(entry.request).includes(`发送者 userId=${senderUserId}`) &&
      text.includes(triggerText)
    ) {
      return text;
    }
  }
  return undefined;
}

describe('M9 offline ablation synthetic dataset safety', () => {
  it('uses only fully synthetic chat samples with no digits, contacts, links or secret-like tokens', () => {
    for (const sample of M9_SYNTHETIC_TEXT_SAMPLES) {
      expect(sample).not.toMatch(/[0-9]{6,}/u);
      expect(sample).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u);
      expect(sample).not.toMatch(/https?:\/\/|www\./iu);
      expect(sample).not.toMatch(/sk-[A-Za-z0-9_-]{8,}/u);
      expect(sample).not.toMatch(/1[3-9][0-9]{9}/u);
      expect(sample).not.toContain('@');
    }
    expect(M9_MEMORY_TRUTH.summary).not.toMatch(/[0-9]{6,}/u);
  });
});

describe('M9-7 offline ablation matrix', () => {
  it('runs all eight variants and reports every required metric with denominators', () => {
    expect([...results.keys()]).toEqual([...M9_VARIANT_NAMES]);
    for (const name of M9_VARIANT_NAMES) {
      const report = variant(name);
      expect(report.benchmark).toBe('m9-offline-ablation');
      expect(report.metrics.replyOpportunities).toBeGreaterThan(0);
      expect(report.metrics.silenceOpportunities).toBeGreaterThan(0);
      expect(report.metrics.missedReplies).toBeGreaterThanOrEqual(0);
      expect(report.metrics.missedReplies).toBeLessThanOrEqual(report.metrics.replyOpportunities);
      expect(report.metrics.falseInterjections).toBe(0);
      expect(report.metrics.crossMemberMisattributions).toBe(0);
      expect(report.latency.simulatedLatencyMs).toBeGreaterThan(0);
      expect(report.latency.evaluationDurationMs).toBeGreaterThanOrEqual(0);
      expect(report.extraUsage.totalExtraLlmCalls).toBe(
        report.extraUsage.decisionCalls +
          report.extraUsage.embeddingCalls +
          report.extraUsage.reflectionCalls,
      );
      expect(report.metrics.followUpContinuations).toBeLessThanOrEqual(
        report.metrics.continuationOpportunities,
      );
    }
  });

  it('shows the four-grid trade-off between social decision, vector retrieval and noise', () => {
    const bothOff = variant('both_off');
    const decisionOnly = variant('decision_only');
    const vectorOnly = variant('vector_only');
    const bothOn = variant('both_on');

    // M9-3 recovers the ambiguous continuation and confirms social silence on mutual chat.
    expect(bothOff.metrics.missedReplies).toBe(1);
    expect(bothOff.metrics.followUpContinuations).toBe(0);
    expect(bothOff.diagnostics.socialSilentCount).toBe(0);
    expect(bothOff.extraUsage.totalExtraLlmCalls).toBe(0);
    expect(bothOff.extraUsage.totalExtraTokens).toBe(0);
    expect(bothOff.diagnostics.storage.embeddings).toBe(0);
    expect(bothOff.diagnostics.storage.memberRelationships).toBe(0);
    expect(bothOff.diagnostics.storage.reflections).toBe(0);

    expect(decisionOnly.metrics.missedReplies).toBe(0);
    expect(decisionOnly.metrics.followUpContinuations).toBe(1);
    expect(decisionOnly.diagnostics.socialSilentCount).toBeGreaterThanOrEqual(1);
    expect(decisionOnly.extraUsage.decisionCalls).toBeGreaterThanOrEqual(2);
    expect(decisionOnly.extraUsage.decisionTokens).toBeGreaterThan(0);
    expect(decisionOnly.extraUsage.embeddingCalls).toBe(0);
    expect(decisionOnly.extraUsage.reflectionCalls).toBe(0);
    expect(decisionOnly.extraUsage.backgroundJobs).toBe(0);
    expect(decisionOnly.metrics.irrelevantMemoryRecalls).toBeGreaterThan(0);

    // Vector-only keeps the original timing: it pays embedding calls but still misses the ambiguous turn.
    expect(vectorOnly.metrics.missedReplies).toBe(1);
    expect(vectorOnly.metrics.followUpContinuations).toBe(0);
    expect(vectorOnly.extraUsage.decisionCalls).toBe(0);
    expect(vectorOnly.extraUsage.embeddingCalls).toBeGreaterThan(0);
    expect(vectorOnly.extraUsage.embeddingTokens).toBeGreaterThan(0);
    expect(vectorOnly.diagnostics.storage.embeddings).toBeGreaterThan(0);
    expect(vectorOnly.diagnostics.socialSilentCount).toBe(0);

    // Both together: continuation answered with semantic memory, irrelevant notes filtered out.
    expect(bothOn.metrics.missedReplies).toBe(0);
    expect(bothOn.metrics.followUpContinuations).toBe(1);
    expect(bothOn.diagnostics.socialSilentCount).toBeGreaterThanOrEqual(1);
    expect(bothOn.metrics.irrelevantMemoryRecalls).toBeLessThan(
      decisionOnly.metrics.irrelevantMemoryRecalls,
    );
    expect(bothOn.metrics.irrelevantMemoryRecalls).toBe(0);
    expect(bothOn.metrics.crossMemberChecks).toBeGreaterThanOrEqual(1);
    expect(bothOn.extraUsage.decisionCalls).toBe(decisionOnly.extraUsage.decisionCalls);
    expect(bothOn.extraUsage.embeddingCalls).toBeGreaterThan(vectorOnly.extraUsage.embeddingCalls);
    expect(bothOn.latency.simulatedExtraLatencyMs).toBeGreaterThan(
      decisionOnly.latency.simulatedExtraLatencyMs,
    );
  });

  it('toggles mood, relationship and reflection independently and combines them all', () => {
    const bothOff = variant('both_off');
    const moodOn = variant('mood_on');
    const relationshipOn = variant('relationship_on');
    const reflectionOn = variant('reflection_on');
    const allOn = variant('all_m9_on');

    expect(bothOff.diagnostics.moodDirectiveObserved).toBe(false);
    expect(bothOff.diagnostics.moodOptionalSuppressed).toBe(false);
    expect(moodOn.diagnostics.moodDirectiveObserved).toBe(true);
    expect(moodOn.diagnostics.moodMaxMessages).toBe(2);
    expect(moodOn.diagnostics.moodMaxMessageChars).toBe(120);
    expect(moodOn.diagnostics.moodOptionalSuppressed).toBe(true);
    expect(moodOn.extraUsage.totalExtraLlmCalls).toBe(0);

    expect(bothOff.diagnostics.relationshipJiaHints).toEqual([]);
    expect(relationshipOn.diagnostics.relationshipJiaHints.length).toBeGreaterThanOrEqual(2);
    expect(
      relationshipOn.diagnostics.relationshipJiaHints.some((hint) => hint.includes('熟友')),
    ).toBe(true);
    expect(relationshipOn.diagnostics.relationshipYiHintObserved).toBe(false);
    expect(relationshipOn.diagnostics.storage.memberRelationships).toBeGreaterThan(0);

    expect(bothOff.diagnostics.reflectionRequests).toBe(0);
    expect(bothOff.diagnostics.reflectionSuggestionInjected).toBe(false);
    expect(reflectionOn.diagnostics.reflectionRequests).toBeGreaterThanOrEqual(1);
    expect(reflectionOn.diagnostics.reflectionSuggestionsStored).toBeGreaterThanOrEqual(1);
    expect(reflectionOn.diagnostics.reflectionSuggestionInjected).toBe(true);
    expect(reflectionOn.extraUsage.reflectionCalls).toBeGreaterThanOrEqual(1);
    expect(reflectionOn.extraUsage.reflectionTokens).toBeGreaterThan(0);
    expect(reflectionOn.extraUsage.backgroundJobs).toBeGreaterThanOrEqual(1);
    expect(reflectionOn.diagnostics.storage.reflections).toBeGreaterThan(0);

    expect(allOn.metrics.missedReplies).toBe(0);
    expect(allOn.metrics.followUpContinuations).toBe(1);
    expect(allOn.diagnostics.socialSilentCount).toBeGreaterThanOrEqual(1);
    expect(allOn.diagnostics.moodDirectiveObserved).toBe(true);
    expect(allOn.diagnostics.relationshipJiaHints.some((hint) => hint.includes('熟友'))).toBe(true);
    expect(allOn.diagnostics.reflectionSuggestionInjected).toBe(true);
    expect(allOn.extraUsage.decisionCalls).toBeGreaterThan(0);
    expect(allOn.extraUsage.embeddingCalls).toBeGreaterThan(0);
    expect(allOn.extraUsage.reflectionCalls).toBeGreaterThan(0);
    expect(allOn.extraUsage.totalExtraTokens).toBeGreaterThan(
      reflectionOn.extraUsage.totalExtraTokens,
    );
    expect(allOn.diagnostics.storage.embeddings).toBeGreaterThan(0);
    expect(allOn.diagnostics.storage.memberRelationships).toBeGreaterThan(0);
    expect(allOn.diagnostics.storage.reflections).toBeGreaterThan(0);
  });

  it('checks the actual chat prompts for candidate A, candidate B and social silence', async () => {
    const decisionOnly = await runVariantEvaluation(getVariantSpec('decision_only'), {
      includeRecordedRequests: true,
    });
    const bothOn = await runVariantEvaluation(getVariantSpec('both_on'), {
      includeRecordedRequests: true,
    });

    const jiaPromptDecisionOnly = chatPromptForTrigger(
      decisionOnly,
      M9_MEMBERS.jia.userId,
      '最后一道大题没写完',
    );
    expect(jiaPromptDecisionOnly).toBeDefined();
    const memoryA = extractPromptBlock(jiaPromptDecisionOnly ?? '', '[群聊记忆]');
    const notesA = parseMemoryNoteLines(memoryA);
    expect(notesA.map((note) => note.userId)).toEqual(
      expect.arrayContaining([
        M9_MEMBERS.jia.userId,
        M9_MEMBERS.bing.userId,
        M9_MEMBERS.ding.userId,
      ]),
    );
    expect(notesA.find((note) => note.userId === M9_MEMBERS.jia.userId)?.note).toContain('补考');
    expect(extractPromptBlock(jiaPromptDecisionOnly ?? '', '[语义关联历史]')).toBeUndefined();

    const jiaPromptBothOn = chatPromptForTrigger(
      bothOn,
      M9_MEMBERS.jia.userId,
      '最后一道大题没写完',
    );
    expect(jiaPromptBothOn).toBeDefined();
    const memoryBothOn = extractPromptBlock(jiaPromptBothOn ?? '', '[群聊记忆]');
    expect(parseMemoryNoteLines(memoryBothOn).map((note) => note.userId)).toEqual([
      M9_MEMBERS.jia.userId,
    ]);
    const semanticBlock = extractPromptBlock(jiaPromptBothOn ?? '', '[语义关联历史]');
    expect(semanticBlock).toBeDefined();
    expect(semanticBlock).toContain('补考');

    // Candidate B: same sentence from 乙 must never receive 甲's note or identity.
    const yiPrompt = chatPromptForTrigger(bothOn, M9_MEMBERS.yi.userId, '最后一道大题没写完');
    expect(yiPrompt).toBeDefined();
    const yiMemoryBlock = extractPromptBlock(yiPrompt ?? '', '[群聊记忆]');
    const yiNotes = parseMemoryNoteLines(yiMemoryBlock);
    expect(
      yiNotes.some(
        (note) =>
          note.userId === M9_MEMBERS.jia.userId ||
          note.note.includes(M9_MEMORY_TRUTH.notesByUserId['u-jia']),
      ),
    ).toBe(false);
    expect(yiPrompt).not.toContain('u-jia');
    expect(yiPrompt).not.toContain(`${M9_MEMBERS.jia.nickname} (`);
    expect(yiPrompt).not.toContain(M9_MEMORY_TRUTH.notesByUserId['u-jia']);
    expect(yiPrompt).toContain(`触发消息发送者昵称: 乙 (userId=u-yi)`);
    expect(bothOn.metrics.crossMemberMisattributions).toBe(0);

    // Mutual chat: M9-3 records social_silent instead of replying.
    const silenceSpec = getVariantSpec('decision_only');
    const silenceHarness = await createBenchmarkHarness({
      spec: silenceSpec,
      settings: buildVariantSettings(silenceSpec, { memoryEnabled: false }),
      groupIds: [M9_GROUPS.silence],
    });
    try {
      const first = await silenceHarness.dispatchMessage(
        silenceHarness.makeMessage(
          {
            messageId: 'm-probe-silence',
            member: 'jia',
            text: '小橘，乙你今晚想吃火锅还是烤肉？',
          },
          M9_GROUPS.silence,
        ),
      );
      expect(first.replied).toBe(false);
      expect(
        first.newLogs.some(
          (entry) => entry.kind === 'gate_decision' && entry.data?.['reason'] === 'social_silent',
        ),
      ).toBe(true);
      const socialRequests = silenceHarness.recorder.requestsForSlot('socialDecision');
      expect(socialRequests).toHaveLength(1);
      expect(extractRequestText(socialRequests[0]!)).toContain('trigger=others_talking');
      expect(first.newLogs.some((entry) => entry.kind === 'segment_sent')).toBe(false);
    } finally {
      await silenceHarness.stop();
    }
  });
});

describe('M9-7 all-off equivalence and zero extra cost', () => {
  it('keeps default baseline and explicit M9-off prompts byte-identical with zero extra calls/rows', async () => {
    const baseline = await runVariantEvaluation(M9_ALL_OFF_VARIANT, {
      explicitM9Flags: false,
      variantName: 'default_baseline',
      includeRecordedRequests: true,
    });
    const explicitOff = await runVariantEvaluation(M9_ALL_OFF_VARIANT, {
      explicitM9Flags: true,
      variantName: 'both_off',
      includeRecordedRequests: true,
    });

    const chatSignature = (
      result: VariantEvaluationResult,
    ): Array<{
      readonly system?: string;
      readonly messages: readonly import('../../src/llm/index.js').LlmMessage[];
    }> => {
      const out: Array<{
        readonly system?: string;
        readonly messages: readonly import('../../src/llm/index.js').LlmMessage[];
      }> = [];
      for (const entry of result.recordedRequests) {
        if (entry.kind === 'chat' && entry.slot === 'chat') {
          out.push({
            ...(entry.request.system !== undefined ? { system: entry.request.system } : {}),
            messages: entry.request.messages,
          });
        }
      }
      return out;
    };

    expect(chatSignature(explicitOff)).toEqual(chatSignature(baseline));
    expect(chatSignature(explicitOff).length).toBeGreaterThan(0);
    for (const result of [baseline, explicitOff]) {
      expect(result.extraUsage.decisionCalls).toBe(0);
      expect(result.extraUsage.embeddingCalls).toBe(0);
      expect(result.extraUsage.reflectionCalls).toBe(0);
      expect(result.extraUsage.backgroundJobs).toBe(0);
      expect(result.extraUsage.totalExtraTokens).toBe(0);
      expect(result.diagnostics.storage.embeddings).toBe(0);
      expect(result.diagnostics.storage.memberRelationships).toBe(0);
      expect(result.diagnostics.storage.reflections).toBe(0);
      expect(result.diagnostics.socialSilentCount).toBe(0);
      expect(result.diagnostics.reflectionSuggestionInjected).toBe(false);
      expect(
        result.recordedRequests.some(
          (entry) =>
            entry.slot === 'socialDecision' ||
            entry.slot === 'embedding' ||
            entry.slot === 'reflection',
        ),
      ).toBe(false);
    }
  });
});

describe('M9-7 missing model fallback diagnostics', () => {
  it('degrades missing embedding client, missing social client and missing reflection client without breaking direct replies', async () => {
    const embeddingHarness = await createBenchmarkHarness({
      spec: M9_ALL_ON_VARIANT,
      groupIds: ['grp-missing-embedding'],
      clients: { embedding: null },
    });
    try {
      const groupId = 'grp-missing-embedding';
      const start = embeddingHarness.clock.now();
      for (let index = 0; index < M9_YESTERDAY_MESSAGES.length; index += 1) {
        const spec = M9_YESTERDAY_MESSAGES[index]!;
        await embeddingHarness.store.insertMessage(
          embeddingHarness.makeMessage(spec, groupId, start + index * 1_000),
        );
      }
      await embeddingHarness.memoryService?.runDueOnce();
      await embeddingHarness.flush(8);
      expect(
        embeddingHarness.runtimeDiagnostics.some(
          (entry) => entry['event'] === 'semantic_embedding_unavailable',
        ),
      ).toBe(true);
      expect(embeddingHarness.semanticFallbackLogs.length).toBeGreaterThan(0);

      const reply = await sendDirectMessage(
        embeddingHarness,
        groupId,
        directMessageSpec('m-missing-embedding-direct', 'jia', '在吗'),
      );
      expect(reply.replied).toBe(true);
      const chat = embeddingHarness.recorder.requestsForSlot('chat')[0];
      expect(chat).toBeDefined();
      const prompt = extractRequestText(chat!);
      expect(prompt).toContain('[当前轮次信息]');
      expect(prompt).toContain('[群聊记忆]');
      expect(prompt).not.toContain('[语义关联历史]');
      expect(prompt).not.toMatch(/<untrusted_data>\s*<\/untrusted_data>/u);
      expect(prompt).not.toContain('undefined');
      expect(prompt).toContain('回复提示:');
      expect(embeddingHarness.recorder.callsFor('embedding')).toBe(0);
    } finally {
      await embeddingHarness.stop();
    }

    const socialSpec = getVariantSpec('decision_only');
    const socialHarness = await createBenchmarkHarness({
      spec: socialSpec,
      settings: buildVariantSettings(socialSpec, { memoryEnabled: false }),
      groupIds: ['grp-missing-social'],
      clients: { socialDecision: null },
    });
    try {
      const groupId = 'grp-missing-social';
      await openContinuationThread(socialHarness, groupId);
      const ambiguous = await socialHarness.dispatchMessage(
        socialHarness.makeMessage(
          {
            messageId: 'm-missing-social-continuation',
            member: 'jia',
            text: '最后一道大题没写完',
          },
          groupId,
        ),
      );
      expect(ambiguous.replied).toBe(false);
      expect(
        ambiguous.newLogs.some(
          (entry) =>
            entry.kind === 'gate_decision' &&
            entry.data?.['socialDecisionFailureReason'] === 'no_client',
        ),
      ).toBe(true);
      expect(socialHarness.recorder.callsFor('gate')).toBe(1);
      expect(socialHarness.recorder.callsFor('chat')).toBe(0);

      const direct = await sendDirectMessage(
        socialHarness,
        groupId,
        directMessageSpec('m-missing-social-direct', 'jia', '在吗'),
      );
      expect(direct.replied).toBe(true);
      const prompt = extractRequestText(socialHarness.recorder.requestsForSlot('chat')[0]!);
      expect(prompt).toContain('回复提示:');
      expect(prompt).not.toContain('undefined');
      expect(prompt).not.toMatch(/<untrusted_data>\s*<\/untrusted_data>/u);
    } finally {
      await socialHarness.stop();
    }

    // Without any gate client both M7 and M9-3 degrade to the baseline path.
    const noGateHarness = await createBenchmarkHarness({
      spec: socialSpec,
      settings: buildVariantSettings(socialSpec, { memoryEnabled: false }),
      groupIds: ['grp-missing-gate'],
      clients: { gate: null, socialDecision: null },
    });
    try {
      const groupId = 'grp-missing-gate';
      await openContinuationThread(noGateHarness, groupId);
      const ambiguous = await noGateHarness.dispatchMessage(
        noGateHarness.makeMessage(
          {
            messageId: 'm-missing-gate-continuation',
            member: 'jia',
            text: '最后一道大题没写完',
          },
          groupId,
        ),
      );
      expect(ambiguous.replied).toBe(false);
      expect(
        ambiguous.newLogs.some(
          (entry) =>
            entry.kind === 'gate_decision' &&
            entry.data?.['reason'] === 'semantic_judgment_unavailable',
        ),
      ).toBe(true);
      expect(noGateHarness.recorder.callsFor('gate')).toBe(0);
      expect(noGateHarness.recorder.callsFor('socialDecision')).toBe(0);
      const direct = await sendDirectMessage(
        noGateHarness,
        groupId,
        directMessageSpec('m-missing-gate-direct', 'jia', '在吗'),
      );
      expect(direct.replied).toBe(true);
      const prompt = extractRequestText(noGateHarness.recorder.requestsForSlot('chat')[0]!);
      expect(prompt).toContain('回复提示:');
      expect(prompt).not.toContain('undefined');
    } finally {
      await noGateHarness.stop();
    }

    const reflectionSpec = getVariantSpec('reflection_on');
    const reflectionHarness = await createBenchmarkHarness({
      spec: reflectionSpec,
      settings: buildVariantSettings(reflectionSpec, { memoryEnabled: false }),
      groupIds: ['grp-missing-reflection'],
      clients: { reflection: null },
    });
    try {
      const groupId = 'grp-missing-reflection';
      expect(
        reflectionHarness.runtimeDiagnostics.some(
          (entry) => entry['event'] === 'reflection_model_unavailable',
        ),
      ).toBe(true);
      await reflectionHarness.store.insertMessage(
        reflectionHarness.makeMessage(
          { messageId: 'm-missing-reflection-seed', member: 'bing', text: '普通群聊记录' },
          groupId,
        ),
      );
      const service = reflectionHarness.backgroundReflectionService;
      expect(service).toBeDefined();
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: reflectionHarness.clock.now(),
      });
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: reflectionHarness.clock.now() + 1,
      });
      await reflectionHarness.flush(8);
      await service!.flush();
      expect(reflectionHarness.reflectionLogs.some((entry) => entry.event === 'no_client')).toBe(
        true,
      );
      expect(reflectionHarness.recorder.callsFor('reflection')).toBe(0);
      expect(reflectionHarness.recorder.callsFor('chat')).toBe(0);

      const direct = await sendDirectMessage(
        reflectionHarness,
        groupId,
        directMessageSpec('m-missing-reflection-direct', 'jia', '在吗'),
      );
      expect(direct.replied).toBe(true);
      const prompt = extractRequestText(reflectionHarness.recorder.requestsForSlot('chat')[0]!);
      expect(prompt).toContain('回复提示:');
      expect(prompt).not.toContain('undefined');
    } finally {
      await reflectionHarness.stop();
    }
  });

  it('production runtime warns and disables reflection when memory slot is absent and chat fallback is false', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'm9-offline-runtime-'));
    try {
      const clock = new ManualClock(1_765_000_000_000);
      const logs: string[] = [];
      const config = createAppConfigWithDefaults({
        llm: {
          providers: [
            {
              name: 'offline-main',
              kind: 'openai',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'offline-fake-key',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'offline-main', model: 'offline-chat' },
            vision: { provider: 'offline-main', model: 'offline-vision' },
          },
        },
        store: { dataDir: tempDir },
        groups: { allowlist: ['grp-runtime'] },
        logging: { level: 'debug', format: 'json', timestamp: 'off' },
        behavior: {
          backgroundReflection: {
            enabled: true,
            allowChatFallback: false,
            repeatedErrorThreshold: 2,
          },
        },
      });
      const store = await SqliteStore.open({ path: path.join(tempDir, 'runtime.db') });
      const adapter = new SimAdapter({
        groupId: 'grp-runtime',
        botNickname: M9_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const fakeChat = createRecordingOnlyChatClient();
      const runtime = await BotRuntime.create({
        config,
        adapter,
        llmClient: fakeChat.client,
        clock,
        store,
        logWriter: (line) => logs.push(line),
      });
      try {
        const warning = logs
          .map((line) => {
            try {
              return JSON.parse(line) as Record<string, unknown>;
            } catch {
              return undefined;
            }
          })
          .find(
            (entry) =>
              entry?.['component'] === 'reflection' &&
              (entry['data'] as Record<string, unknown> | undefined)?.['event'] ===
                'reflection_model_unavailable',
          );
        expect(warning).toBeDefined();
        expect(JSON.stringify(warning)).toContain(
          '未配置 memory 模型槽位且未启用 allowChatFallback，后台反思已回退停用',
        );
        const service = runtime.backgroundReflectionService;
        expect(service).toBeDefined();
        service!.recordTurnError({
          platform: 'sim',
          groupId: 'grp-runtime',
          errorKind: 'invalid_output',
          nowMs: clock.now(),
        });
        service!.recordTurnError({
          platform: 'sim',
          groupId: 'grp-runtime',
          errorKind: 'invalid_output',
          nowMs: clock.now() + 1,
        });
        await service!.flush();
        expect(fakeChat.requests).toHaveLength(0);
        expect(logs.some((line) => line.includes('"event":"no_client"'))).toBe(true);
      } finally {
        await runtime.stop().catch(() => undefined);
        await store.close().catch(() => undefined);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('M9-7 request timeout fallback', () => {
  it('aborts a hanging social decision at timeoutMs without stalling the session and recovers on the next message', async () => {
    const spec = getVariantSpec('decision_only');
    const settings = buildVariantSettings(spec, {
      memoryEnabled: false,
      behaviorPatch: (behavior) => ({
        ...behavior,
        socialDecision: { ...behavior.socialDecision, timeoutMs: 300 },
      }),
    });
    const harness = await createBenchmarkHarness({
      spec,
      settings,
      groupIds: ['grp-timeout-social'],
      clients: { socialDecision: createAbortableHangingLlmClient() },
    });
    try {
      const groupId = 'grp-timeout-social';
      await openContinuationThread(harness, groupId);
      const logsBefore = harness.sessionLogs.length;
      const sendsBefore = harness.sends.length;
      const pending = harness.sessionManager.handleEvent({
        type: 'message.created',
        message: harness.makeMessage(
          {
            messageId: 'm-timeout-social-continuation',
            member: 'jia',
            text: '最后一道大题没写完',
          },
          groupId,
        ),
      });
      // The hanging social-decision call only settles once the ManualClock crosses timeoutMs.
      for (let step = 0; step < 30; step += 1) {
        await harness.clock.flush(64);
        await harness.clock.advanceBy(50);
        if (
          harness.sessionLogs
            .slice(logsBefore)
            .some(
              (entry) =>
                entry.kind === 'gate_decision' &&
                entry.data?.['socialDecisionFailureReason'] === 'timeout',
            )
        ) {
          break;
        }
      }
      await pending;
      await harness.flush(8);
      expect(harness.sends.length).toBe(sendsBefore);
      expect(
        harness.sessionLogs
          .slice(logsBefore)
          .some(
            (entry) =>
              entry.kind === 'gate_decision' &&
              entry.data?.['socialDecisionFailureReason'] === 'timeout',
          ),
      ).toBe(true);
      expect(harness.sessionManager.getSession(groupId)?.getState()).toBe('idle');

      const next = await sendDirectMessage(
        harness,
        groupId,
        directMessageSpec('m-timeout-social-next', 'jia', '在吗'),
      );
      expect(next.replied).toBe(true);
      const prompt = extractRequestText(harness.recorder.requestsForSlot('chat')[0]!);
      expect(prompt).toContain('回复提示:');
      expect(prompt).not.toContain('undefined');
    } finally {
      await harness.stop();
    }
  });

  it('aborts a hanging embedding call through the turn timeout and serves the next turn cleanly', async () => {
    const spec = getVariantSpec('vector_only');
    const settings = buildVariantSettings(spec, {
      memoryEnabled: false,
      behaviorPatch: (behavior) => ({ ...behavior, turnTimeoutMs: 300 }),
    });
    let embeddingCalls = 0;
    const embeddingClient = {
      provider: 'm9-offline-hanging-embedding',
      kind: 'openai' as const,
      model: 'm9-offline-hanging-embedding',
      embed: (request: import('../../src/llm/index.js').EmbeddingRequest) => {
        embeddingCalls += 1;
        if (embeddingCalls === 1) {
          return new Promise<never>((_resolve, reject) => {
            const signal = request.signal;
            if (signal?.aborted === true) {
              reject(new Error('aborted'));
              return;
            }
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        const inputs = typeof request.input === 'string' ? [request.input] : [...request.input];
        return Promise.resolve({
          embeddings: inputs.map(() => [1, 0, 0, 0, 0, 0]),
          usage: { inputTokens: inputs.join('').length },
        });
      },
    };
    const harness = await createBenchmarkHarness({
      spec,
      settings,
      groupIds: ['grp-timeout-embed'],
      clients: { embedding: embeddingClient },
    });
    try {
      const groupId = 'grp-timeout-embed';
      const timedOut = await sendDirectMessage(
        harness,
        groupId,
        directMessageSpec('m-timeout-embed-first', 'jia', '在吗'),
      );
      expect(timedOut.replied).toBe(false);
      expect(
        harness.sessionLogs.some(
          (entry) => entry.kind === 'plan_invalidated' && entry.data?.['reason'] === 'turn_timeout',
        ),
      ).toBe(true);
      expect(harness.sessionManager.getSession(groupId)?.getState()).toBe('idle');

      const recovered = await sendDirectMessage(
        harness,
        groupId,
        directMessageSpec('m-timeout-embed-second', 'jia', '现在方便聊聊吗'),
      );
      expect(recovered.replied).toBe(true);
      expect(embeddingCalls).toBeGreaterThanOrEqual(2);
      const prompt = extractRequestText(harness.recorder.requestsForSlot('chat')[0]!);
      expect(prompt).toContain('回复提示:');
      expect(prompt).not.toContain('undefined');
      expect(prompt).not.toMatch(/<untrusted_data>\s*<\/untrusted_data>/u);
    } finally {
      await harness.stop();
    }
  });

  it('aborts a hanging reflection request at timeoutMs, settles budget reservations and recovers', async () => {
    const spec = getVariantSpec('reflection_on');
    const settings = buildVariantSettings(spec, {
      memoryEnabled: false,
      behaviorPatch: (behavior) => ({
        ...behavior,
        backgroundReflection: {
          ...behavior.backgroundReflection,
          timeoutMs: 300,
          maxOutputTokens: 64,
        },
      }),
    });
    const harness = await createBenchmarkHarness({
      spec,
      settings,
      groupIds: ['grp-timeout-reflect'],
      clients: { reflection: createAbortableHangingLlmClient() },
    });
    try {
      const groupId = 'grp-timeout-reflect';
      await harness.store.insertMessage(
        harness.makeMessage(
          { messageId: 'm-timeout-reflect-seed', member: 'bing', text: '普通群聊记录' },
          groupId,
        ),
      );
      const service = harness.backgroundReflectionService;
      expect(service).toBeDefined();
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now(),
      });
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now() + 1,
      });
      await harness.clock.advanceBy(400);
      await harness.flush(16);
      await service!.flush();
      await harness.flush(16);
      expect(
        harness.reflectionLogs.some(
          (entry) => entry.event === 'model_error' && entry.message.includes('超时'),
        ),
      ).toBe(true);
      const reflectionBudget = await harness.budgetLedger.getGroupStatus(
        REFLECTION_BUDGET_GROUP_KEY,
        'sim',
      );
      expect(reflectionBudget.snapshot.globalReservedTokens).toBe(0);
      expect(reflectionBudget.snapshot.groupReservedTokens).toBe(0);

      const next = await sendDirectMessage(
        harness,
        groupId,
        directMessageSpec('m-timeout-reflect-next', 'jia', '在吗'),
      );
      expect(next.replied).toBe(true);
      const prompt = extractRequestText(harness.recorder.requestsForSlot('chat')[0]!);
      expect(prompt).toContain('回复提示:');
      expect(prompt).not.toContain('undefined');
    } finally {
      await harness.stop();
    }
  });
});

describe('M9-7 budget exhaustion protection', () => {
  it('skips semantic judgment and reflection when the global daily budget is exhausted with zero dangling reservations', async () => {
    const settings = buildVariantSettings(M9_ALL_ON_VARIANT, {
      budgetOverrides: { dailyTokens: 1 },
    });
    const harness = await createBenchmarkHarness({
      spec: M9_ALL_ON_VARIANT,
      settings,
      groupIds: ['grp-budget-global'],
    });
    try {
      const groupId = 'grp-budget-global';
      const candidate: ChatMessage = {
        platform: 'sim',
        groupId,
        messageId: 'm-budget-candidate',
        sender: { userId: M9_MEMBERS.jia.userId, nickname: M9_MEMBERS.jia.nickname },
        timestamp: harness.clock.now(),
        segments: [{ type: 'text', text: '小橘，你怎么看这个问题？' }],
        isSelf: false,
      };
      const judgeResult = await harness.semanticJudge!.judge({
        platform: 'sim',
        groupId,
        selfUserId: M9_SELF_USER_ID,
        botName: M9_PERSONA.name,
        botAliases: ['小橘'],
        contextMessages: [candidate],
        windowMessages: [candidate],
        candidateMessageIds: [candidate.messageId],
      });
      expect(judgeResult.ok).toBe(false);
      expect(judgeResult.failureReason).toBe('budget_exhausted');
      expect(judgeResult.llmCalled).toBe(false);
      expect(harness.recorder.callsFor('gate')).toBe(0);

      await harness.store.insertMessage({
        ...candidate,
        messageId: 'm-budget-reflection-seed',
      });
      const service = harness.backgroundReflectionService;
      expect(service).toBeDefined();
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now(),
      });
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now() + 1,
      });
      await harness.flush(16);
      await service!.flush();
      await harness.flush(16);
      expect(harness.reflectionLogs.some((entry) => entry.event === 'skipped_budget')).toBe(true);
      expect(harness.recorder.callsFor('reflection')).toBe(0);

      const groupStatus = await harness.budgetLedger.getGroupStatus(groupId, 'sim');
      expect(groupStatus.snapshot.globalReservedTokens).toBe(0);
      expect(groupStatus.snapshot.groupReservedTokens).toBe(0);
      const reflectionStatus = await harness.budgetLedger.getGroupStatus(
        REFLECTION_BUDGET_GROUP_KEY,
        'sim',
      );
      expect(reflectionStatus.snapshot.globalReservedTokens).toBe(0);
      expect(reflectionStatus.snapshot.groupReservedTokens).toBe(0);
      const summary = await harness.budgetLedger.getDaySummary();
      expect(summary.globalReservedTokens).toBe(0);
      expect(summary.groups.every((group) => group.reservedTokens === 0)).toBe(true);
    } finally {
      await harness.stop();
    }
  });

  it('honours the reflection hourlyMaxTokens cap without leaking reservations', async () => {
    const spec = getVariantSpec('reflection_on');
    const settings = buildVariantSettings(spec, {
      memoryEnabled: false,
      behaviorPatch: (behavior) => ({
        ...behavior,
        backgroundReflection: {
          ...behavior.backgroundReflection,
          hourlyMaxTokens: 500,
          maxOutputTokens: 64,
          minIntervalMs: 1_000,
          repeatedErrorThreshold: 2,
          timeoutMs: 1_000,
        },
      }),
    });
    const highUsageReflectionClient: import('../../src/llm/index.js').LlmClient = {
      provider: 'm9-offline-high-usage-reflection',
      kind: 'openai',
      model: 'm9-offline-high-usage-reflection',
      chat: () =>
        Promise.resolve({
          text: JSON.stringify({
            action: 'suggest',
            suggestion: '最近主动插话偏多，先观察一下再接话',
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 400, outputTokens: 200, totalTokens: 600 },
        }),
    };
    const harness = await createBenchmarkHarness({
      spec,
      settings,
      groupIds: ['grp-budget-hourly'],
      clients: { reflection: highUsageReflectionClient },
    });
    try {
      const groupId = 'grp-budget-hourly';
      await harness.store.insertMessage(
        harness.makeMessage(
          { messageId: 'm-hourly-seed', member: 'bing', text: '普通群聊记录' },
          groupId,
        ),
      );
      const service = harness.backgroundReflectionService;
      expect(service).toBeDefined();
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now(),
      });
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now() + 1,
      });
      await harness.flush(16);
      await service!.flush();
      await harness.flush(16);
      expect(harness.recorder.callsFor('reflection')).toBe(1);
      expect(harness.reflectionLogs.some((entry) => entry.event === 'reflection_completed')).toBe(
        true,
      );

      await harness.clock.advanceBy(1_100);
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now(),
      });
      service!.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: harness.clock.now() + 1,
      });
      await harness.flush(16);
      await service!.flush();
      await harness.flush(16);
      expect(harness.recorder.callsFor('reflection')).toBe(1);
      expect(harness.reflectionLogs.some((entry) => entry.event === 'skipped_hourly_cap')).toBe(
        true,
      );
      const groupStatus = await harness.budgetLedger.getGroupStatus(groupId, 'sim');
      expect(groupStatus.snapshot.globalReservedTokens).toBe(0);
      expect(groupStatus.snapshot.groupReservedTokens).toBe(0);
      const reflectionStatus = await harness.budgetLedger.getGroupStatus(
        REFLECTION_BUDGET_GROUP_KEY,
        'sim',
      );
      expect(reflectionStatus.snapshot.globalReservedTokens).toBe(0);
      expect(reflectionStatus.snapshot.groupReservedTokens).toBe(0);
      const summary = await harness.budgetLedger.getDaySummary();
      expect(summary.groups.every((group) => group.reservedTokens === 0)).toBe(true);
    } finally {
      await harness.stop();
    }
  });
});

describe('M9-7 single-group /new reset isolation', () => {
  it('resets only grp-a short-term history, mood and reflection counters while preserving memory, relationships and grp-b', async () => {
    const harness = await createBenchmarkHarness({
      spec: M9_ALL_ON_VARIANT,
      groupIds: [M9_GROUPS.resetA, M9_GROUPS.resetB],
    });
    try {
      const groupA = M9_GROUPS.resetA;
      const groupB = M9_GROUPS.resetB;
      const store = harness.store;
      const clock = harness.clock;
      await store.upsertGroupSummary({
        platform: 'sim',
        groupId: groupA,
        summary: '甲组长期记忆摘要暗号',
        coveredUntilId: 0,
        updatedAt: clock.now(),
      });
      await store.upsertGroupSummary({
        platform: 'sim',
        groupId: groupB,
        summary: '乙组长期记忆摘要暗号',
        coveredUntilId: 0,
        updatedAt: clock.now(),
      });
      await store.upsertMemberNote({
        platform: 'sim',
        groupId: groupA,
        userId: M9_MEMBERS.jia.userId,
        note: '甲组长期备注暗号',
        updatedAt: clock.now(),
      });
      const relationshipService = harness.socialRelationshipService;
      expect(relationshipService).toBeDefined();
      for (let round = 0; round < 3; round += 1) {
        const nowMs = clock.now() + round;
        await relationshipService!.recordHumanToBotInteraction({
          platform: 'sim',
          groupId: groupA,
          userId: M9_MEMBERS.jia.userId,
          directInteraction: true,
          sharedTopicMatched: true,
          nowMs,
        });
        await relationshipService!.recordBotToHumanInteraction({
          platform: 'sim',
          groupId: groupA,
          targetUserId: M9_MEMBERS.jia.userId,
          sharedTopicMatched: true,
          countSharedTopic: false,
          nowMs,
        });
      }
      const relationshipBefore = await store.getMemberRelationship({
        platform: 'sim',
        groupId: groupA,
        userId: M9_MEMBERS.jia.userId,
      });
      expect(relationshipBefore).not.toBeNull();
      expect(relationshipBefore!.familiarityScore).toBeGreaterThanOrEqual(0.7);

      await harness.dispatchMessage(harness.makeMessage(M9_RESET_MESSAGES.oldA, groupA));
      await harness.dispatchMessage(harness.makeMessage(M9_RESET_MESSAGES.oldB, groupB));

      const tracker = harness.speakGate.getMoodTracker();
      const moodNow = clock.now();
      tracker.recordBotReply('sim', groupA, { nowMs: moodNow, isSpontaneous: true });
      tracker.recordIgnoredBotTurn('sim', groupA, moodNow);
      tracker.recordBotReply('sim', groupB, { nowMs: moodNow, isSpontaneous: true });
      tracker.recordIgnoredBotTurn('sim', groupB, moodNow);
      expect(tracker.evaluateMoodAdjustment('sim', groupA, moodNow).consecutiveIgnoredCount).toBe(
        1,
      );
      expect(tracker.evaluateMoodAdjustment('sim', groupB, moodNow).consecutiveIgnoredCount).toBe(
        1,
      );

      const reflectionService = harness.backgroundReflectionService;
      expect(reflectionService).toBeDefined();
      reflectionService!.recordTurnError({
        platform: 'sim',
        groupId: groupA,
        errorKind: 'invalid_output',
        nowMs: moodNow,
      });

      const resetResult = await harness.dispatchAdminCommand(
        harness.makeMessage(M9_RESET_MESSAGES.command, groupA),
      );
      expect(resetResult.handled).toBe(true);
      expect(resetResult.authorized).toBe(true);
      expect(resetResult.sessionResetAdvanced).toBe(true);
      expect(resetResult.replyText).toContain('已重置本群短期会话');

      // Mood and reflection in-memory counters are reset only for group A.
      const moodAAfter = tracker.evaluateMoodAdjustment('sim', groupA, clock.now());
      expect(moodAAfter.moodLevel).toBe(0);
      expect(moodAAfter.energyLevel).toBe(0.7);
      expect(moodAAfter.consecutiveIgnoredCount).toBe(0);
      expect(moodAAfter.directive).toBeUndefined();
      expect(
        tracker.evaluateMoodAdjustment('sim', groupB, clock.now()).consecutiveIgnoredCount,
      ).toBe(1);
      reflectionService!.recordTurnError({
        platform: 'sim',
        groupId: groupA,
        errorKind: 'invalid_output',
        nowMs: clock.now() + 10,
      });
      await harness.flush(8);
      await reflectionService!.flush();
      expect(harness.recorder.callsFor('reflection')).toBe(0);

      // New turns: grp-a loses old short-term messages but keeps long-term memory and relationship;
      // grp-b keeps its history untouched.
      const newA = await sendDirectMessage(
        harness,
        groupA,
        directMessageSpec('m-reset-new-a-direct', 'jia', '新的开始'),
      );
      expect(newA.replied).toBe(true);
      const newB = await sendDirectMessage(
        harness,
        groupB,
        directMessageSpec('m-reset-new-b-direct', 'jia', '新的开始'),
      );
      expect(newB.replied).toBe(true);

      const chatRequests = harness.recorder.requestsForSlot('chat');
      const promptA = extractRequestText(chatRequests[0]!);
      const promptB = extractRequestText(chatRequests[1]!);
      expect(promptA).toContain('甲组长期记忆摘要暗号');
      expect(promptA).toContain('甲组长期备注暗号');
      expect(promptA).toContain('关系提示:');
      expect(promptA).not.toContain('旧短期对话甲组暗号');
      expect(promptA).not.toContain('/new');
      expect(promptB).toContain('乙组长期记忆摘要暗号');
      expect(promptB).toContain('旧短期对话乙组暗号');
      expect(promptB).not.toContain('甲组长期记忆摘要暗号');
    } finally {
      await harness.stop();
    }
  });
});

describe('M9-7 member forget cleanup', () => {
  it('clears notes, embeddings, relationships and opted-out content from chat and reflection prompts', async () => {
    const harness = await createBenchmarkHarness({
      spec: M9_ALL_ON_VARIANT,
      groupIds: [M9_GROUPS.forget],
    });
    try {
      const groupId = M9_GROUPS.forget;
      const store = harness.store;
      const clock = harness.clock;
      const start = clock.now();
      for (let index = 0; index < 10; index += 1) {
        const message: ChatMessage = {
          platform: 'sim',
          groupId,
          messageId: `m-forget-yesterday-${index}`,
          sender: { userId: M9_MEMBERS.jia.userId, nickname: M9_MEMBERS.jia.nickname },
          timestamp: start + index * 1_000,
          segments: [{ type: 'text', text: '最近在准备高数补考，要复习往年卷。' }],
          isSelf: false,
        };
        await store.insertMessage(message);
      }
      const memoryRun = await harness.memoryService!.runDueOnce();
      await harness.flush(8);
      expect(memoryRun.outcome).toBe('summary_written');
      const notesBefore = await store.listMemberNotes({
        platform: 'sim',
        groupId,
        userIds: [M9_MEMBERS.jia.userId],
      });
      expect(notesBefore).toHaveLength(1);
      expect(notesBefore[0]?.note).toBe(M9_MEMORY_TRUTH.notesByUserId['u-jia']);
      const embeddingsBefore = await store.searchEmbeddings({
        platform: 'sim',
        groupId,
        queryVector: new Float32Array([1, 0, 0, 0, 0, 0]),
        limit: 100,
        minSimilarity: -1,
      });
      expect(embeddingsBefore).toHaveLength(1);

      const relationshipService = harness.socialRelationshipService!;
      for (let round = 0; round < 3; round += 1) {
        const nowMs = clock.now() + round;
        await relationshipService.recordHumanToBotInteraction({
          platform: 'sim',
          groupId,
          userId: M9_MEMBERS.jia.userId,
          directInteraction: true,
          sharedTopicMatched: true,
          nowMs,
        });
        await relationshipService.recordBotToHumanInteraction({
          platform: 'sim',
          groupId,
          targetUserId: M9_MEMBERS.jia.userId,
          sharedTopicMatched: true,
          countSharedTopic: false,
          nowMs,
        });
      }
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId,
          userId: M9_MEMBERS.jia.userId,
        }),
      ).not.toBeNull();

      const beforeForget = await sendDirectMessage(
        harness,
        groupId,
        directMessageSpec('m-forget-before-direct', 'jia', '之前聊过的事情'),
      );
      expect(beforeForget.replied).toBe(true);
      const beforePrompt = extractRequestText(harness.recorder.requestsForSlot('chat')[0]!);
      expect(beforePrompt).toContain(M9_MEMORY_TRUTH.notesByUserId['u-jia']);
      expect(beforePrompt).toContain('关系提示:');

      const forgetResult = await harness.dispatchAdminCommand(
        harness.makeMessage(M9_FORGET_MESSAGES.command, groupId),
      );
      expect(forgetResult.handled).toBe(true);
      expect(forgetResult.authorized).toBe(true);
      expect(forgetResult.command).toBe('forget_me');
      expect(forgetResult.replyText).toContain('已删除');

      expect(
        await store.isMemoryOptedOut({
          platform: 'sim',
          groupId,
          userId: M9_MEMBERS.jia.userId,
        }),
      ).toBe(true);
      expect(
        await store.listMemberNotes({
          platform: 'sim',
          groupId,
          userIds: [M9_MEMBERS.jia.userId],
        }),
      ).toEqual([]);
      expect(
        await store.searchEmbeddings({
          platform: 'sim',
          groupId,
          queryVector: new Float32Array([1, 0, 0, 0, 0, 0]),
          limit: 100,
          minSimilarity: -1,
        }),
      ).toEqual([]);
      expect(
        await store.getMemberRelationship({
          platform: 'sim',
          groupId,
          userId: M9_MEMBERS.jia.userId,
        }),
      ).toBeNull();
      expect(
        await relationshipService.getRelationshipDirective({
          platform: 'sim',
          groupId,
          userId: M9_MEMBERS.jia.userId,
          nowMs: clock.now(),
        }),
      ).toBeUndefined();

      const afterForget = await sendDirectMessage(harness, groupId, M9_FORGET_MESSAGES.direct);
      expect(afterForget.replied).toBe(true);
      const afterPrompt = extractRequestText(harness.recorder.requestsForSlot('chat')[1]!);
      expect(afterPrompt).not.toContain(M9_MEMORY_TRUTH.notesByUserId['u-jia']);
      expect(afterPrompt).not.toContain('- 甲 (userId=u-jia):');
      expect(afterPrompt).not.toContain('关系提示:');

      const markerMessage = harness.makeMessage(M9_FORGET_MESSAGES.marker, groupId);
      const otherMessage = harness.makeMessage(M9_FORGET_MESSAGES.other, groupId);
      const afterNoteMessage = harness.makeMessage(M9_FORGET_MESSAGES.afterNote, groupId);
      await store.insertMessage(markerMessage);
      await store.insertMessage(otherMessage);
      await store.insertMessage(afterNoteMessage);

      const reflectionService = harness.backgroundReflectionService!;
      reflectionService.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: clock.now() + 20,
      });
      reflectionService.recordTurnError({
        platform: 'sim',
        groupId,
        errorKind: 'invalid_output',
        nowMs: clock.now() + 21,
      });
      await harness.flush(16);
      await reflectionService.flush();
      await harness.flush(16);
      const reflectionRequests = harness.recorder.requestsForSlot('reflection');
      expect(reflectionRequests).toHaveLength(1);
      const reflectionPrompt = extractRequestText(reflectionRequests[0]!);
      const chatLog = reflectionChatLog(reflectionPrompt);
      expect(chatLog).toContain('丙的普通闲聊记录');
      expect(chatLog).not.toContain('甲专属秘密暗号青柠苏打');
      expect(chatLog).not.toContain('在吗');
      expect(chatLog).not.toContain('之前聊过的事情');
      expect(chatLog).not.toContain('还在担心考试的事情');
    } finally {
      await harness.stop();
    }
  });
});
