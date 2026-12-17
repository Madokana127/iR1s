import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { APP_SLUG, createDefaultBudgetConfig, type BudgetConfig } from '../src/config/index.js';
import { createDefaultMemoryConfig, type MemoryConfig } from '../src/config/schema.js';
import { BudgetLedger, estimateChatRequestTokens } from '../src/core/budget.js';
import type { ChatMessage, Platform } from '../src/core/events.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import { SqliteStore } from '../src/store/index.js';
import type { Store } from '../src/store/types.js';
import {
  buildMemoryJobInput,
  MEMORY_BUDGET_GROUP_KEY,
  MemoryService,
  type MemoryGroupRef,
  type MemoryLogEntry,
} from '../src/memory/index.js';

const NOW = 1_765_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

const GROUP: MemoryGroupRef = { platform: 'onebot11', groupId: 'group-abc' };

interface Harness {
  readonly store: SqliteStore;
  readonly clock: ManualClock;
  readonly ledger: BudgetLedger;
  readonly logs: MemoryLogEntry[];
  readonly service: MemoryService;
  readonly requests: LlmChatRequest[];
}

type MemoryOverrides = Omit<Partial<MemoryConfig>, 'summary' | 'profiles'> & {
  readonly summary?: Partial<MemoryConfig['summary']>;
  readonly profiles?: Partial<MemoryConfig['profiles']>;
};

interface HarnessOptions {
  readonly memory?: MemoryOverrides;
  readonly budget?: Partial<BudgetConfig>;
  readonly groups?: readonly MemoryGroupRef[];
  readonly maxOutputTokens?: number;
  readonly secrets?: readonly string[];
  readonly chat: (request: LlmChatRequest) => Promise<LlmChatResponse>;
}

function memoryConfig(overrides: MemoryOverrides = {}): MemoryConfig {
  const base = { ...createDefaultMemoryConfig(), enabled: true };
  return {
    ...base,
    ...overrides,
    summary: { ...base.summary, ...overrides.summary },
    profiles: { ...base.profiles, ...overrides.profiles },
  };
}

function makeMessage(params: {
  readonly platform?: Platform;
  readonly groupId?: string;
  readonly userId?: string;
  readonly messageId: string;
  readonly text?: string;
  readonly isSelf?: boolean;
  readonly timestamp?: number;
}): ChatMessage {
  return {
    platform: params.platform ?? GROUP.platform,
    groupId: params.groupId ?? GROUP.groupId,
    messageId: params.messageId,
    sender: { userId: params.userId ?? 'user-1', nickname: '小明' },
    timestamp: params.timestamp ?? NOW,
    segments: [{ type: 'text', text: params.text ?? '你好' }],
    isSelf: params.isSelf ?? false,
  };
}

async function insertMessages(
  store: SqliteStore,
  count: number,
  params: { readonly prefix: string; readonly userId?: string; readonly groupId?: string } = {
    prefix: 'm',
  },
): Promise<number> {
  for (let index = 0; index < count; index += 1) {
    await store.insertMessage(
      makeMessage({
        messageId: `${params.prefix}-${index}`,
        ...(params.userId !== undefined ? { userId: params.userId } : {}),
        ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
        text: `消息 ${params.prefix}-${index}`,
        timestamp: NOW + index,
      }),
    );
  }
  const messages = await store.listMessagesAfter(
    GROUP.platform,
    params.groupId ?? GROUP.groupId,
    0,
    1000,
  );
  return messages[messages.length - 1]?.id ?? 0;
}

async function withHarness(
  options: HarnessOptions,
  fn: (harness: Harness) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-memory-service-`));
  const store = await SqliteStore.open({ path: path.join(dir, 'bot.db') });
  try {
    const clock = new ManualClock(NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), ...options.budget },
      store,
      clock,
    });
    const logs: MemoryLogEntry[] = [];
    const requests: LlmChatRequest[] = [];
    const llmClient: LlmClient = {
      provider: 'fake-memory',
      kind: 'openai',
      model: 'fake-model',
      chat: (request) => {
        requests.push(request);
        return options.chat(request);
      },
    };
    const service = new MemoryService({
      config: memoryConfig(options.memory),
      store,
      llmClient,
      budgetLedger: ledger,
      clock,
      groups: options.groups ?? [GROUP],
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
      ...(options.secrets !== undefined ? { secrets: options.secrets } : {}),
      onLog: (entry) => logs.push(entry),
    });

    await fn({ store, clock, ledger, logs, requests, service });
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function jsonResponse(
  body: unknown,
  usage: { inputTokens: number; outputTokens: number } = { inputTokens: 120, outputTokens: 30 },
): LlmChatResponse {
  return {
    text: typeof body === 'string' ? body : JSON.stringify(body),
    toolCalls: [],
    stopReason: 'stop',
    usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
  };
}

async function expectNoPendingReservations(harness: Harness): Promise<void> {
  const dayKey = harness.ledger.getDayKey();
  const snapshot = await harness.store.getBudgetUsage(dayKey, MEMORY_BUDGET_GROUP_KEY);
  expect(snapshot.globalReservedTokens).toBe(0);
  expect(snapshot.groupReservedTokens).toBe(0);
}

describe('MemoryService', () => {
  it('does nothing below the message threshold', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 5 } },
        chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 4, { prefix: 'below' });

        const result = await harness.service.runDueOnce();

        expect(result).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(harness.requests).toHaveLength(0);
        expect(await harness.store.getGroupSummary(GROUP)).toBeNull();
      },
    );
  });

  it('writes the summary and advances coverage to the last message of the batch', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 5 } },
        chat: () => Promise.resolve(jsonResponse({ summary: '群里在聊猫' })),
      },
      async (harness) => {
        const lastId = await insertMessages(harness.store, 5, { prefix: 'summary' });

        const result = await harness.service.runDueOnce();

        expect(result).toEqual({ ran: true, outcome: 'summary_written' });
        expect(harness.requests).toHaveLength(1);
        expect(await harness.store.getGroupSummary(GROUP)).toEqual({
          platform: 'onebot11',
          groupId: 'group-abc',
          summary: '群里在聊猫',
          coveredUntilId: lastId,
          updatedAt: NOW,
        });
        await expectNoPendingReservations(harness);
        expect(harness.logs.some((entry) => entry.event === 'job_completed')).toBe(true);
      },
    );
  });

  it('does not count messages sent by the bot itself', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 5 } },
        chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 4, { prefix: 'human' });
        for (let index = 0; index < 4; index += 1) {
          await harness.store.insertMessage(
            makeMessage({
              messageId: `self-${index}`,
              userId: 'bot-self',
              isSelf: true,
              text: '我自己说的',
              timestamp: NOW + 100 + index,
            }),
          );
        }

        const result = await harness.service.runDueOnce();

        expect(result).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(harness.requests).toHaveLength(0);
      },
    );
  });

  it('writes member notes only when profiles are enabled', async () => {
    const output = { summary: '聊了猫', notes: [{ member: 'u1', note: '喜欢猫' }] };

    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 }, profiles: { enabled: false } },
        chat: () => Promise.resolve(jsonResponse(output)),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'off' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-abc' }),
        ).toEqual([]);
      },
    );

    await withHarness(
      {
        memory: {
          summary: { minNewMessages: 3, minIntervalMinutes: 1 },
          profiles: { enabled: true },
        },
        chat: () => Promise.resolve(jsonResponse(output)),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'on' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-abc' }),
        ).toEqual([
          {
            platform: 'onebot11',
            groupId: 'group-abc',
            userId: 'user-1',
            note: '喜欢猫',
            updatedAt: NOW,
          },
        ]);

        // The next job hands the stored note back to the model in <previous_notes>.
        await insertMessages(harness.store, 3, { prefix: 'on-2' });
        await harness.clock.advanceBy(2 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        const secondRequest = harness.requests[1];
        const content = secondRequest?.messages[0]?.content;
        expect(typeof content === 'string' ? content : '').toContain(
          '<previous_notes>\nu1: 喜欢猫',
        );
      },
    );
  });

  it('never writes notes for members who opted out of memory', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 }, profiles: { enabled: true } },
        chat: () =>
          Promise.resolve(
            jsonResponse({ summary: '聊了猫', notes: [{ member: 'u1', note: '喜欢猫' }] }),
          ),
      },
      async (harness) => {
        await harness.store.forgetMemberMemory({
          platform: 'onebot11',
          groupId: 'group-abc',
          userId: 'user-1',
        });
        await insertMessages(harness.store, 3, { prefix: 'optout' });

        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-abc' }),
        ).toEqual([]);
        const content = harness.requests[0]?.messages[0]?.content;
        expect(typeof content === 'string' ? content : '').toContain('[群友]');
      },
    );
  });

  it('does not run the same group again inside minIntervalMinutes', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 30 } },
        chat: () => Promise.resolve(jsonResponse({ summary: '一' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'interval' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });

        await insertMessages(harness.store, 3, { prefix: 'interval-2' });
        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'nothing_due' });

        await harness.clock.advanceBy(10 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'nothing_due' });

        await harness.clock.advanceBy(21 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.requests).toHaveLength(2);
      },
    );
  });

  it('blocks at the hourly cap (logging once) and resumes in the next hour', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 }, hourlyMaxTokens: 2_000 },
        maxOutputTokens: 64,
        chat: () => Promise.resolve(jsonResponse({ summary: '聊了' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'hourly' });
        const hourStart = Math.floor(NOW / HOUR_MS) * HOUR_MS;
        await harness.store.addMemoryUsage(hourStart, 2_000);

        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'hourly_cap' });
        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'hourly_cap' });
        expect(harness.requests).toHaveLength(0);
        expect(harness.logs.filter((entry) => entry.event === 'skipped_hourly_cap')).toHaveLength(
          1,
        );

        await harness.clock.advanceBy(HOUR_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.requests).toHaveLength(1);

        const nextHour = hourStart + HOUR_MS;
        expect(await harness.store.getMemoryUsage(nextHour)).toBe(150);
      },
    );
  });

  it('does not call the model when the daily budget is exhausted and backs off 15 minutes', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        budget: { dailyTokens: 100, reservedForMentionsRatio: 0.2 },
        maxOutputTokens: 1_000,
        chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'budget' });

        expect(await harness.service.runDueOnce()).toEqual({
          ran: false,
          outcome: 'budget_exhausted',
        });
        expect(harness.requests).toHaveLength(0);
        const budgetLogs = harness.logs.filter((entry) => entry.event === 'skipped_budget');
        expect(budgetLogs).toHaveLength(1);
        await expectNoPendingReservations(harness);

        // Inside the 15 minute global backoff the service does not even try to reserve.
        await harness.clock.advanceBy(14 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: false,
          outcome: 'budget_exhausted',
        });
        expect(harness.logs.filter((entry) => entry.event === 'skipped_budget')).toHaveLength(1);

        // After the backoff it tries again (and is still denied by the ledger).
        await harness.clock.advanceBy(2 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: false,
          outcome: 'budget_exhausted',
        });
        expect(harness.logs.filter((entry) => entry.event === 'skipped_budget')).toHaveLength(2);
        expect(harness.requests).toHaveLength(0);
      },
    );
  });

  it('backs off after a model error and succeeds on retry, clearing the failure streak', async () => {
    let calls = 0;
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        chat: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.reject(
              new LlmError({
                category: 'server',
                provider: 'fake-memory',
                message: 'upstream is unhappy',
                retryable: false,
              }),
            );
          }
          return Promise.resolve(jsonResponse({ summary: '重试成功' }));
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'retry' });

        expect(await harness.service.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
        expect(harness.requests).toHaveLength(1);
        expect(harness.logs.some((entry) => entry.event === 'model_error')).toBe(true);
        await expectNoPendingReservations(harness);

        // Still inside the 5 minute backoff => skipped without a model call.
        await harness.clock.advanceBy(2 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(harness.requests).toHaveLength(1);

        await harness.clock.advanceBy(30 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.requests).toHaveLength(2);
        expect(await harness.store.getGroupSummary(GROUP)).toMatchObject({ summary: '重试成功' });
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('abandons a batch after three parse failures and skips past those messages', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        chat: () => Promise.resolve(jsonResponse('这不是 JSON')),
      },
      async (harness) => {
        const lastId = await insertMessages(harness.store, 3, { prefix: 'parse' });

        expect(await harness.service.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
        await harness.clock.advanceBy(6 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
        await harness.clock.advanceBy(11 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'batch_skipped',
        });

        expect(harness.requests).toHaveLength(3);
        expect(harness.logs.some((entry) => entry.event === 'batch_skipped')).toBe(true);
        // Summary text stays empty, but coverage moves past the abandoned batch.
        expect(await harness.store.getGroupSummary(GROUP)).toEqual({
          platform: 'onebot11',
          groupId: 'group-abc',
          summary: '',
          coveredUntilId: lastId,
          updatedAt: harness.clock.now(),
        });

        // The abandoned messages no longer count as new.
        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(harness.requests).toHaveLength(3);
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('runs only one job at a time', async () => {
    let release: (() => void) | undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        chat: async () => {
          await hold;
          return jsonResponse({ summary: '并发' });
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'concurrent' });

        const first = harness.service.runDueOnce();
        const second = await harness.service.runDueOnce();
        expect(second).toEqual({ ran: false, outcome: 'busy' });

        release?.();
        expect(await first).toEqual({ ran: true, outcome: 'summary_written' });
        expect(harness.requests).toHaveLength(1);
      },
    );
  });

  it('does not run at all when disabled', async () => {
    await withHarness(
      { memory: { enabled: false }, chat: () => Promise.resolve(jsonResponse({ summary: 'x' })) },
      async (harness) => {
        await insertMessages(harness.store, 10, { prefix: 'disabled' });

        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'disabled' });
        expect(harness.requests).toHaveLength(0);
        expect(harness.logs).toEqual([]);
      },
    );
  });

  it('warns once and refuses to work when the store lacks the optional memory methods', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-memory-service-store-`));
    const store = await SqliteStore.open({ path: path.join(dir, 'bot.db') });
    try {
      const clock = new ManualClock(NOW);
      const logs: MemoryLogEntry[] = [];
      const partialStore = {
        insertMessage: store.insertMessage.bind(store),
        recallMessage: store.recallMessage.bind(store),
        updateMessage: store.updateMessage.bind(store),
        recentMessages: store.recentMessages.bind(store),
        getMessage: store.getMessage.bind(store),
        searchText: store.searchText.bind(store),
        upsertMedia: store.upsertMedia.bind(store),
        getMedia: store.getMedia.bind(store),
        getBudgetUsage: store.getBudgetUsage.bind(store),
        getBudgetDaySummary: store.getBudgetDaySummary.bind(store),
        reserveBudget: store.reserveBudget.bind(store),
        settleBudget: store.settleBudget.bind(store),
        reconcileStaleBudgetReservations: store.reconcileStaleBudgetReservations.bind(store),
        close: store.close.bind(store),
      };
      const service = new MemoryService({
        config: memoryConfig(),
        store: partialStore,
        llmClient: {
          provider: 'fake-memory',
          kind: 'openai',
          model: 'fake-model',
          chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
        },
        budgetLedger: new BudgetLedger({ config: createDefaultBudgetConfig(), store, clock }),
        clock,
        groups: [GROUP],
        onLog: (entry) => logs.push(entry),
      });

      expect(await service.runDueOnce()).toEqual({
        ran: false,
        outcome: 'store_unsupported',
      });
      expect(await service.runDueOnce()).toEqual({
        ran: false,
        outcome: 'store_unsupported',
      });
      expect(logs.filter((entry) => entry.event === 'store_unsupported')).toHaveLength(1);
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never logs group IDs, user IDs, message text or secrets', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 2 } },
        secrets: ['sk-secret-value'],
        chat: () => Promise.resolve(jsonResponse({ summary: '摘要内容也在模型输出里' })),
      },
      async (harness) => {
        await harness.store.insertMessage(
          makeMessage({ messageId: 'm-secret', userId: 'user-secret-99', text: '秘密消息正文' }),
        );
        await harness.store.insertMessage(
          makeMessage({
            messageId: 'm-secret-2',
            userId: 'user-secret-99',
            text: '秘密消息正文二',
          }),
        );

        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.logs.length).toBeGreaterThan(0);

        for (const entry of harness.logs) {
          expect(entry.message).not.toContain('group-abc');
          expect(entry.message).not.toContain('user-secret-99');
          expect(entry.message).not.toContain('秘密消息正文');
          expect(entry.message).not.toContain('摘要内容也在模型输出里');
          expect(entry.message).not.toContain('sk-secret-value');
          expect(entry.message).not.toContain('\n');
        }
        // The group is only carried in the structured fields.
        expect(harness.logs.every((entry) => entry.groupId === 'group-abc')).toBe(true);
      },
    );
  });

  it('discards sensitive summaries and keeps the old content with the default filter', async () => {
    const output = {
      summary: '电话 13800138000 邮箱 me@example.com',
      notes: [{ member: 'u1', note: '喜欢猫' }],
    };
    const oldSummary = {
      platform: 'onebot11' as const,
      groupId: 'group-abc',
      summary: '旧摘要',
      coveredUntilId: 0,
      updatedAt: NOW - HOUR_MS,
    };

    for (const profilesEnabled of [false, true]) {
      await withHarness(
        {
          memory: { summary: { minNewMessages: 3 }, profiles: { enabled: profilesEnabled } },
          chat: () => Promise.resolve(jsonResponse(output)),
        },
        async (harness) => {
          await harness.store.upsertGroupSummary(oldSummary);
          await insertMessages(harness.store, 3, { prefix: `privacy-${profilesEnabled}` });

          expect(await harness.service.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
          expect(await harness.store.getGroupSummary(GROUP)).toEqual(oldSummary);
          expect(
            await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-abc' }),
          ).toEqual([]);

          const logText = harness.logs.map((entry) => entry.message).join('\n');
          expect(logText).toContain('reason=sensitive_summary');
          expect(logText).not.toContain('13800138000');
          expect(logText).not.toContain('me@example.com');
          await expectNoPendingReservations(harness);
        },
      );
    }
  });

  it('writes sensitive summaries and notes when the filter is turned off', async () => {
    await withHarness(
      {
        memory: {
          privacyFilter: false,
          summary: { minNewMessages: 3 },
          profiles: { enabled: true },
        },
        chat: () =>
          Promise.resolve(
            jsonResponse({
              summary: '电话 13800138000 <tag>',
              notes: [{ member: 'u1', note: '邮箱 me@example.com <i>x</i>' }],
            }),
          ),
      },
      async (harness) => {
        const lastId = await insertMessages(harness.store, 3, { prefix: 'no-filter' });

        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(await harness.store.getGroupSummary(GROUP)).toEqual({
          platform: 'onebot11',
          groupId: 'group-abc',
          summary: '电话 13800138000 ‹tag›',
          coveredUntilId: lastId,
          updatedAt: NOW,
        });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-abc' }),
        ).toEqual([
          {
            platform: 'onebot11',
            groupId: 'group-abc',
            userId: 'user-1',
            note: '邮箱 me@example.com ‹i›x‹/i›',
            updatedAt: NOW,
          },
        ]);
      },
    );
  });

  it('blocks a retry when the hourly cap has no headroom left', async () => {
    const hourStart = Math.floor(NOW / HOUR_MS) * HOUR_MS;

    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 }, hourlyMaxTokens: 4_000 },
        maxOutputTokens: 64,
        chat: async (request) => {
          // The transport settles the first attempt with a large usage, then asks to retry.
          await request.onBeforeRetryAttempt?.(2, {
            attempt: 1,
            outcome: 'failed',
            usage: { inputTokens: 3_900, outputTokens: 50 },
          });
          return jsonResponse({ summary: '不应发出重试' });
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'retry-cap' });

        expect(await harness.service.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
        // The retry hook refuses to reserve, so the transport never calls the model again.
        expect(harness.requests).toHaveLength(1);
        // Only the first attempt is billed; there is no double settlement.
        expect(await harness.store.getMemoryUsage(hourStart)).toBe(3_950);
        expect(harness.logs.filter((entry) => entry.event === 'skipped_hourly_cap')).toHaveLength(
          1,
        );
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('bills unreserved extra attempts to the hourly usage', async () => {
    const hourStart = Math.floor(NOW / HOUR_MS) * HOUR_MS;

    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        budget: { inputReserveMultiplier: 1 },
        maxOutputTokens: 64,
        chat: () =>
          Promise.reject(
            new LlmError({
              category: 'server',
              provider: 'fake-memory',
              message: 'upstream failed after extra attempts',
              retryable: false,
              attempts: 3,
            }),
          ),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'extra' });

        expect(await harness.service.runDueOnce()).toEqual({ ran: true, outcome: 'failed' });
        expect(harness.requests).toHaveLength(1);

        // One reserved attempt plus two unreserved attempts reported by the client.
        const estimate = estimateChatRequestTokens(harness.requests[0]!);
        const perAttempt = estimate + 64;
        expect(await harness.store.getMemoryUsage(hourStart)).toBe(3 * perAttempt);
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('gates on the same input estimate used by the budget reservation', async () => {
    const maxOutputTokens = 64;
    const plannedMessages = [0, 1, 2].map((index) => ({
      ...makeMessage({
        messageId: `align-${index}`,
        userId: 'user-1',
        text: `消息 align-${index}`,
        timestamp: NOW + index,
      }),
      id: index + 1,
    }));
    const planned = buildMemoryJobInput({
      messages: plannedMessages,
      includeProfiles: false,
      optedOutUserIds: new Set<string>(),
      maxInputTokens: 6_000,
      maxSummaryChars: 600,
      maxCharsPerMember: 300,
    });
    expect(planned).not.toBeNull();
    if (planned === null) {
      return;
    }

    const requestEstimate = estimateChatRequestTokens({
      system: planned.systemPrompt,
      messages: [{ role: 'user', content: planned.userPrompt }],
      maxTokens: maxOutputTokens,
      temperature: 0.2,
    });
    // The request estimate adds wrapper overhead on top of the job input estimate.
    expect(requestEstimate).toBeGreaterThan(planned.estimatedInputTokens + 8);

    // The cap sits between the two estimates: the old job-input-only gate would let the job
    // through, the aligned gate must reject it before any reservation or model call.
    const hourlyMaxTokens = planned.estimatedInputTokens + maxOutputTokens + 8;
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 }, hourlyMaxTokens },
        maxOutputTokens,
        chat: () => Promise.resolve(jsonResponse({ summary: '不应被调用' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'align' });

        expect(await harness.service.runDueOnce()).toEqual({ ran: false, outcome: 'hourly_cap' });
        expect(harness.requests).toHaveLength(0);
      },
    );
  });

  it('getCommandStatus degrades to an empty status when reads fail or methods are missing', async () => {
    const params = { platform: 'onebot11' as const, groupId: GROUP.groupId, userId: 'user-1' };
    const emptyStatus = {
      summaryUpdatedAt: null,
      noteCount: 0,
      note: null,
      optedOut: false,
      hourlyUsedTokens: 0,
      hourlyMaxTokens: 20_000,
    };

    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
      },
      async (harness) => {
        const summarySpy = vi
          .spyOn(harness.store, 'getGroupSummary')
          .mockRejectedValue(new Error('summary boom'));
        expect(await harness.service.getCommandStatus(params)).toEqual(emptyStatus);
        summarySpy.mockRestore();

        const notesSpy = vi
          .spyOn(harness.store, 'listMemberNotes')
          .mockRejectedValue(new Error('notes boom'));
        expect(await harness.service.getCommandStatus(params)).toEqual(emptyStatus);
        notesSpy.mockRestore();

        const stubStore = {
          getGroupSummary: undefined,
          listMemberNotes: undefined,
        } as unknown as Store;
        const stubService = new MemoryService({
          config: memoryConfig(),
          store: stubStore,
          llmClient: {
            provider: 'fake-memory',
            kind: 'openai',
            model: 'fake-model',
            chat: () => Promise.reject(new Error('unused')),
          },
          budgetLedger: harness.ledger,
          clock: harness.clock,
          groups: [GROUP],
        });
        expect(await stubService.getCommandStatus(params)).toEqual(emptyStatus);
      },
    );
  });

  it('getCommandStatus treats an empty tombstone summary as no summary', async () => {
    const params = { platform: 'onebot11' as const, groupId: GROUP.groupId, userId: 'user-1' };

    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
      },
      async (harness) => {
        await harness.store.upsertGroupSummary({
          platform: 'onebot11',
          groupId: GROUP.groupId,
          summary: '',
          coveredUntilId: 0,
          updatedAt: NOW,
        });
        expect((await harness.service.getCommandStatus(params)).summaryUpdatedAt).toBeNull();

        await harness.store.upsertGroupSummary({
          platform: 'onebot11',
          groupId: GROUP.groupId,
          summary: '群摘要',
          coveredUntilId: 0,
          updatedAt: NOW - 5 * MINUTE_MS,
        });
        expect((await harness.service.getCommandStatus(params)).summaryUpdatedAt).toBe(
          NOW - 5 * MINUTE_MS,
        );
      },
    );
  });

  it('honors persisted summary minIntervalMinutes after restart without blocking other groups or empty cleared tombstones', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-memory-restart-interval-`));
    const dbPath = path.join(dir, 'bot.db');
    const groupOther: MemoryGroupRef = { platform: 'onebot11', groupId: 'group-other' };
    const config = memoryConfig({ summary: { minNewMessages: 3, minIntervalMinutes: 30 } });

    const createService = (
      store: SqliteStore,
      clock: ManualClock,
      chat: (request: LlmChatRequest) => Promise<LlmChatResponse>,
    ): {
      readonly ledger: BudgetLedger;
      readonly logs: MemoryLogEntry[];
      readonly requests: LlmChatRequest[];
      readonly service: MemoryService;
    } => {
      const ledger = new BudgetLedger({ config: createDefaultBudgetConfig(), store, clock });
      const logs: MemoryLogEntry[] = [];
      const requests: LlmChatRequest[] = [];
      const llmClient: LlmClient = {
        provider: 'fake-memory-restart',
        kind: 'openai',
        model: 'fake-model',
        chat: (request) => {
          requests.push(request);
          return chat(request);
        },
      };
      const service = new MemoryService({
        config,
        store,
        llmClient,
        budgetLedger: ledger,
        clock,
        groups: [GROUP, groupOther],
        onLog: (entry) => logs.push(entry),
      });
      return { ledger, logs, requests, service };
    };

    try {
      const clock = new ManualClock(NOW);
      const store1 = await SqliteStore.open({ path: dbPath });
      try {
        const run1 = createService(store1, clock, () =>
          Promise.resolve(jsonResponse({ summary: '第一轮摘要' })),
        );
        await insertMessages(store1, 3, { prefix: 'restart-seed', groupId: GROUP.groupId });
        expect(await run1.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(run1.requests).toHaveLength(1);

        // New messages arrive only 5 minutes after the first summary (within minIntervalMinutes=30).
        await clock.advanceBy(5 * MINUTE_MS);
        await insertMessages(store1, 3, { prefix: 'restart-early', groupId: GROUP.groupId });
      } finally {
        await store1.close();
      }

      // Reopen DB on a brand new MemoryService instance (simulating process restart).
      const store2 = await SqliteStore.open({ path: dbPath });
      try {
        const budgetBeforeRestart = await store2.getBudgetUsage(
          new BudgetLedger({
            config: createDefaultBudgetConfig(),
            store: store2,
            clock,
          }).getDayKey(),
          MEMORY_BUDGET_GROUP_KEY,
        );
        const run2 = createService(store2, clock, (request) => {
          const content =
            typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '';
          if (content.includes('other-group')) {
            return Promise.resolve(jsonResponse({ summary: '其他群摘要' }));
          }
          return Promise.resolve(jsonResponse({ summary: '第二轮合并摘要' }));
        });

        // Must skip GROUP because only 5 min elapsed since persisted summary.updatedAt.
        expect(await run2.service.runDueOnce()).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(run2.requests).toHaveLength(0);
        expect(
          run2.logs.some(
            (entry) => entry.event === 'skipped_interval' && entry.groupId === GROUP.groupId,
          ),
        ).toBe(true);
        const budgetAfterSkip = await store2.getBudgetUsage(
          run2.ledger.getDayKey(),
          MEMORY_BUDGET_GROUP_KEY,
        );
        expect(budgetAfterSkip.globalUsedTokens).toBe(budgetBeforeRestart.globalUsedTokens);
        expect(budgetAfterSkip.globalReservedTokens).toBe(0);

        // Other group is unaffected and can summarize immediately.
        await insertMessages(store2, 3, { prefix: 'other-group', groupId: groupOther.groupId });
        expect(await run2.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(run2.requests).toHaveLength(1);
        expect((await store2.getGroupSummary(groupOther))?.summary).toBe('其他群摘要');

        // Once the remaining 25 minutes pass (30 min total), GROUP resumes normally.
        await clock.advanceBy(25 * MINUTE_MS);
        expect(await run2.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(run2.requests).toHaveLength(2);
        const mergedContent = run2.requests[1]?.messages[0]?.content;
        const mergedPrompt = typeof mergedContent === 'string' ? mergedContent : '';
        expect(mergedPrompt).toContain('第一轮摘要');
        expect(mergedPrompt).toContain('restart-early-0');
        expect((await store2.getGroupSummary(GROUP))?.summary).toBe('第二轮合并摘要');

        // Clear GROUP (writes empty tombstone summary with current updatedAt) and restart again.
        await run2.service.clearGroup(GROUP.platform, GROUP.groupId);
      } finally {
        await store2.close();
      }

      await clock.advanceBy(1 * MINUTE_MS);
      const store3 = await SqliteStore.open({ path: dbPath });
      try {
        const run3 = createService(store3, clock, () =>
          Promise.resolve(jsonResponse({ summary: '清空后新摘要' })),
        );

        // Tombstone watermark prevents re-summarizing cleared history.
        expect(await run3.service.runDueOnce()).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(run3.requests).toHaveLength(0);

        // Fresh messages arriving after clear are NOT blocked by the empty tombstone's updatedAt.
        await insertMessages(store3, 3, { prefix: 'after-clear-restart', groupId: GROUP.groupId });
        expect(await run3.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(run3.requests).toHaveLength(1);
        const afterClearContent = run3.requests[0]?.messages[0]?.content;
        const afterClearPrompt = typeof afterClearContent === 'string' ? afterClearContent : '';
        expect(afterClearPrompt).toContain('after-clear-restart-0');
        expect(afterClearPrompt).not.toContain('restart-early-0');
        expect(afterClearPrompt).not.toContain('第二轮合并摘要');
        expect((await store3.getGroupSummary(GROUP))?.summary).toBe('清空后新摘要');
      } finally {
        await store3.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
