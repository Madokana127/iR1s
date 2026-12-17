import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { APP_SLUG, createDefaultBudgetConfig } from '../src/config/index.js';
import { createDefaultMemoryConfig } from '../src/config/schema.js';
import { BudgetLedger, type TokenEstimator } from '../src/core/budget.js';
import type { ChatMessage } from '../src/core/events.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import {
  ANONYMOUS_MEMBER_LABEL,
  MemoryService,
  ROBOT_SPEAKER_LABEL,
  buildMemoryJobInput,
  type MemoryGroupRef,
} from '../src/memory/index.js';
import { SqliteStore } from '../src/store/index.js';
import type { MessageWithId } from '../src/store/types.js';

const NOW = 1_765_000_000_000;
const GROUP: MemoryGroupRef = { platform: 'onebot11', groupId: 'group-known-bots' };
const KNOWN_BOT_ID = 'known-bot-1';
const HUMAN_ID = 'human-1';

const FLAT_ESTIMATOR: TokenEstimator = { estimateText: (text) => text.length };

let nextId = 1;

function makeMessage(params: {
  readonly userId: string;
  readonly text: string;
  readonly isBot?: boolean;
}): MessageWithId {
  const id = nextId++;
  return {
    id,
    platform: GROUP.platform,
    groupId: GROUP.groupId,
    messageId: `known-bots-${id}`,
    sender: {
      userId: params.userId,
      nickname: '成员',
      ...(params.isBot === true ? { isBot: true } : {}),
    },
    timestamp: NOW + id,
    segments: [{ type: 'text', text: params.text }],
    isSelf: false,
  };
}

function makeChatMessage(params: {
  readonly messageId: string;
  readonly userId: string;
  readonly text: string;
  readonly timestamp: number;
}): ChatMessage {
  return {
    platform: GROUP.platform,
    groupId: GROUP.groupId,
    messageId: params.messageId,
    sender: { userId: params.userId, nickname: '成员' },
    timestamp: params.timestamp,
    segments: [{ type: 'text', text: params.text }],
    isSelf: false,
  };
}

describe('buildMemoryJobInput with behavior.knownBotIds', () => {
  it('labels known bots as robots and never aliases them or renders their notes', () => {
    const messages = [
      makeMessage({ userId: KNOWN_BOT_ID, text: '/forget me' }),
      makeMessage({ userId: HUMAN_ID, text: '大家好' }),
      makeMessage({ userId: KNOWN_BOT_ID, text: '收到' }),
      makeMessage({ userId: 'human-2', text: '我也在' }),
    ];
    const input = buildMemoryJobInput({
      messages,
      includeProfiles: true,
      knownBotIds: [KNOWN_BOT_ID],
      previousNotes: new Map([
        [KNOWN_BOT_ID, '旧的机器人备注'],
        [HUMAN_ID, '喜欢猫'],
      ]),
      optedOutUserIds: new Set<string>(),
      maxInputTokens: 100_000,
      maxSummaryChars: 600,
      maxCharsPerMember: 300,
      estimator: FLAT_ESTIMATOR,
    });
    expect(input).not.toBeNull();
    if (input === null) {
      return;
    }

    expect([...input.aliasToUserId.entries()]).toEqual([
      ['u1', HUMAN_ID],
      ['u2', 'human-2'],
    ]);
    expect(input.userPrompt).toContain(`[${ROBOT_SPEAKER_LABEL}] /forget me`);
    expect(input.userPrompt).toContain(`[${ROBOT_SPEAKER_LABEL}] 收到`);
    expect(input.userPrompt).toContain('[u1] 大家好');
    expect(input.userPrompt).toContain('[u2] 我也在');
    expect(input.userPrompt).toContain('u1: 喜欢猫');
    expect(input.userPrompt).not.toContain('旧的机器人备注');
    expect(input.userPrompt).not.toContain('[u1] /forget me');
  });

  it('keeps known bots labeled as robots when member profiles are disabled', () => {
    const input = buildMemoryJobInput({
      messages: [
        makeMessage({ userId: KNOWN_BOT_ID, text: '/forget me' }),
        makeMessage({ userId: HUMAN_ID, text: '大家好' }),
      ],
      includeProfiles: false,
      knownBotIds: [KNOWN_BOT_ID],
      optedOutUserIds: new Set<string>(),
      maxInputTokens: 100_000,
      maxSummaryChars: 600,
      maxCharsPerMember: 300,
      estimator: FLAT_ESTIMATOR,
    });
    expect(input).not.toBeNull();
    if (input === null) {
      return;
    }

    expect(input.aliasToUserId.size).toBe(0);
    expect(input.userPrompt).toContain(`[${ROBOT_SPEAKER_LABEL}] /forget me`);
    expect(input.userPrompt).toContain(`[${ANONYMOUS_MEMBER_LABEL}] 大家好`);
  });
});

describe('MemoryService with behavior.knownBotIds', () => {
  it('does not alias known bots or write member notes for them', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-memory-known-bots-`));
    const store = await SqliteStore.open({ path: path.join(dir, 'bot.db') });
    try {
      const clock = new ManualClock(NOW);
      const ledger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      });
      const requests: LlmChatRequest[] = [];
      const llmClient: LlmClient = {
        provider: 'fake-memory',
        kind: 'openai',
        model: 'fake-model',
        chat: (request): Promise<LlmChatResponse> => {
          requests.push(request);
          return Promise.resolve({
            text: JSON.stringify({
              summary: '群里在聊天',
              notes: [
                { member: 'u1', note: '喜欢猫' },
                { member: 'u2', note: '喜欢狗' },
                { member: ROBOT_SPEAKER_LABEL, note: '机器人自称备注' },
              ],
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
          });
        },
      };
      const oldUpdatedAt = NOW - 5_000;
      await store.upsertMemberNote({
        platform: GROUP.platform,
        groupId: GROUP.groupId,
        userId: KNOWN_BOT_ID,
        note: '旧的机器人备注',
        updatedAt: oldUpdatedAt,
      });
      await store.insertMessage(
        makeChatMessage({
          messageId: 'bot-first',
          userId: KNOWN_BOT_ID,
          text: '/forget me',
          timestamp: NOW,
        }),
      );
      await store.insertMessage(
        makeChatMessage({
          messageId: 'human-second',
          userId: HUMAN_ID,
          text: '大家好',
          timestamp: NOW + 1,
        }),
      );

      const base = { ...createDefaultMemoryConfig(), enabled: true };
      const service = new MemoryService({
        config: {
          ...base,
          summary: { ...base.summary, minNewMessages: 2 },
          profiles: { ...base.profiles, enabled: true },
        },
        store,
        llmClient,
        budgetLedger: ledger,
        clock,
        groups: [GROUP],
        knownBotIds: [KNOWN_BOT_ID],
      });

      const result = await service.runDueOnce();

      expect(result).toEqual({ ran: true, outcome: 'summary_written' });
      expect(requests).toHaveLength(1);
      const userPrompt = requests[0]?.messages[0]?.content;
      const promptText = typeof userPrompt === 'string' ? userPrompt : '';
      expect(promptText).toContain(`[${ROBOT_SPEAKER_LABEL}] /forget me`);
      expect(promptText).toContain('[u1] 大家好');
      expect(promptText).not.toContain('[u2]');
      expect(promptText).not.toContain('旧的机器人备注');

      const notes = await store.listMemberNotes({
        platform: GROUP.platform,
        groupId: GROUP.groupId,
      });
      expect(notes).toEqual([
        {
          platform: GROUP.platform,
          groupId: GROUP.groupId,
          userId: HUMAN_ID,
          note: '喜欢猫',
          updatedAt: NOW,
        },
        {
          platform: GROUP.platform,
          groupId: GROUP.groupId,
          userId: KNOWN_BOT_ID,
          note: '旧的机器人备注',
          updatedAt: oldUpdatedAt,
        },
      ]);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
