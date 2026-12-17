import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { APP_SLUG, createDefaultBudgetConfig } from '../src/config/index.js';
import { createDefaultMemoryConfig, type MemoryConfig } from '../src/config/schema.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage, Platform } from '../src/core/events.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import { SqliteStore } from '../src/store/index.js';
import {
  MEMORY_DEFAULT_SCAN_INTERVAL_MS,
  MEMORY_BUDGET_GROUP_KEY,
  MemoryService,
  type MemoryGroupRef,
  type MemoryLogEntry,
} from '../src/memory/index.js';

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOW = 1_765_000_000_000;

const GROUP_A: MemoryGroupRef = { platform: 'onebot11', groupId: 'group-a' };
const GROUP_B: MemoryGroupRef = { platform: 'onebot11', groupId: 'group-b' };

type MemoryOverrides = Omit<Partial<MemoryConfig>, 'summary' | 'profiles'> & {
  readonly summary?: Partial<MemoryConfig['summary']>;
  readonly profiles?: Partial<MemoryConfig['profiles']>;
};

interface Harness {
  readonly store: SqliteStore;
  readonly clock: ManualClock;
  readonly ledger: BudgetLedger;
  readonly logs: MemoryLogEntry[];
  readonly service: MemoryService;
  readonly requests: LlmChatRequest[];
}

interface HarnessOptions {
  readonly now?: number;
  readonly memory?: MemoryOverrides;
  readonly groups?: readonly MemoryGroupRef[];
  readonly scanIntervalMs?: number;
  readonly maxOutputTokens?: number;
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
  readonly timestamp?: number;
}): ChatMessage {
  return {
    platform: params.platform ?? GROUP_A.platform,
    groupId: params.groupId ?? GROUP_A.groupId,
    messageId: params.messageId,
    sender: { userId: params.userId ?? 'user-1', nickname: '小明' },
    timestamp: params.timestamp ?? NOW,
    segments: [{ type: 'text', text: params.text ?? '你好' }],
    isSelf: false,
  };
}

async function insertMessages(
  store: SqliteStore,
  count: number,
  params: { readonly prefix: string; readonly group?: MemoryGroupRef; readonly userId?: string },
): Promise<void> {
  const group = params.group ?? GROUP_A;
  for (let index = 0; index < count; index += 1) {
    await store.insertMessage(
      makeMessage({
        platform: group.platform,
        groupId: group.groupId,
        messageId: `${params.prefix}-${index}`,
        ...(params.userId !== undefined ? { userId: params.userId } : {}),
        text: `消息 ${params.prefix}-${index}`,
        timestamp: NOW + index,
      }),
    );
  }
}

async function withHarness(
  options: HarnessOptions,
  fn: (harness: Harness) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-memory-lifecycle-`));
  const store = await SqliteStore.open({ path: path.join(dir, 'bot.db') });
  try {
    const clock = new ManualClock(options.now ?? NOW);
    const ledger = new BudgetLedger({ config: createDefaultBudgetConfig(), store, clock });
    const logs: MemoryLogEntry[] = [];
    const requests: LlmChatRequest[] = [];
    const llmClient: LlmClient = {
      provider: 'fake-lifecycle',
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
      groups: options.groups ?? [GROUP_A],
      scanIntervalMs: options.scanIntervalMs ?? MEMORY_DEFAULT_SCAN_INTERVAL_MS,
      ...(options.maxOutputTokens !== undefined
        ? { maxOutputTokens: options.maxOutputTokens }
        : {}),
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
    text: JSON.stringify(body),
    toolCalls: [],
    stopReason: 'stop',
    usage: { ...usage, totalTokens: usage.inputTokens + usage.outputTokens },
  };
}

/** Waits (without sleeping) until `predicate` holds, then asserts it did. */
async function until(clock: ManualClock, predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 2_000 && !predicate(); index += 1) {
    await clock.flush(4);
  }
  expect(predicate()).toBe(true);
}

async function expectNoPendingReservations(harness: Harness): Promise<void> {
  const dayKey = harness.ledger.getDayKey();
  const snapshot = await harness.store.getBudgetUsage(dayKey, MEMORY_BUDGET_GROUP_KEY);
  expect(snapshot.globalReservedTokens).toBe(0);
  expect(snapshot.groupReservedTokens).toBe(0);
}

function deferredChat(options: { readonly abortMode?: 'ignore' | 'reject' } = {}): {
  readonly chat: (request: LlmChatRequest) => Promise<LlmChatResponse>;
  readonly resolve: (response: LlmChatResponse) => void;
  readonly calls: () => number;
  readonly lastRequest: () => LlmChatRequest | undefined;
} {
  let calls = 0;
  let resolveFn: ((response: LlmChatResponse) => void) | undefined;
  let last: LlmChatRequest | undefined;
  return {
    chat: (request) => {
      calls += 1;
      last = request;
      return new Promise<LlmChatResponse>((resolve, reject) => {
        resolveFn = resolve;
        if (options.abortMode === 'reject') {
          request.signal?.addEventListener(
            'abort',
            () => {
              reject(
                new LlmError({
                  category: 'cancelled',
                  provider: 'fake-lifecycle',
                  message: 'aborted by test',
                  retryable: false,
                }),
              );
            },
            { once: true },
          );
        }
      });
    },
    resolve: (response) => {
      const fn = resolveFn;
      if (fn === undefined) {
        throw new Error('chat was not called yet');
      }
      resolveFn = undefined;
      fn(response);
    },
    calls: () => calls,
    lastRequest: () => last,
  };
}

describe('MemoryService lifecycle', () => {
  it('scans on start and every scanIntervalMs, and stops scanning after stop()', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        scanIntervalMs: 60_000,
        chat: () => Promise.resolve(jsonResponse({ summary: '第一次' })),
      },
      async (harness) => {
        harness.service.start();
        await harness.clock.flush(200);
        expect(harness.requests).toHaveLength(0);

        await insertMessages(harness.store, 3, { prefix: 'loop' });
        await harness.clock.advanceBy(MEMORY_DEFAULT_SCAN_INTERVAL_MS);
        await harness.clock.flush(200);
        expect(harness.requests).toHaveLength(1);

        await harness.service.stop();
        await insertMessages(harness.store, 3, { prefix: 'after-stop' });
        await harness.clock.advanceBy(10 * MINUTE_MS);
        await harness.clock.flush(200);
        expect(harness.requests).toHaveLength(1);

        // start() after stop() is a no-op.
        harness.service.start();
        await harness.clock.advanceBy(10 * MINUTE_MS);
        await harness.clock.flush(200);
        expect(harness.requests).toHaveLength(1);
      },
    );
  });

  it('stop() aborts an in-flight job, writes nothing and leaves no reservation', async () => {
    const deferred = deferredChat({ abortMode: 'reject' });
    await withHarness(
      { memory: { summary: { minNewMessages: 3 } }, chat: deferred.chat },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'stop-abort' });

        const running = harness.service.runDueOnce();
        await until(harness.clock, () => deferred.calls() === 1);

        const stopping = harness.service.stop();
        await stopping;
        expect(await running).toEqual({ ran: true, outcome: 'aborted' });

        expect(await harness.store.getGroupSummary(GROUP_A)).toBeNull();
        await expectNoPendingReservations(harness);

        // Idempotent.
        await expect(harness.service.stop()).resolves.toBeUndefined();
      },
    );
  });

  it('clearGroup aborts an in-flight job so the summary cannot be resurrected', async () => {
    const first = { summary: '旧摘要' };
    let phase = 0;
    const deferred = deferredChat();
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        chat: (request) => {
          phase += 1;
          if (phase === 1) {
            return Promise.resolve(jsonResponse(first));
          }
          return deferred.chat(request);
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'clear-1' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(await harness.store.getGroupSummary(GROUP_A)).not.toBeNull();

        await insertMessages(harness.store, 3, { prefix: 'clear-2' });
        await harness.clock.advanceBy(2 * MINUTE_MS);
        const running = harness.service.runDueOnce();
        await until(harness.clock, () => deferred.calls() === 1);

        let cleared: Awaited<ReturnType<MemoryService['clearGroup']>> | undefined;
        const clearing = harness.service.clearGroup('onebot11', 'group-a').then((result) => {
          cleared = result;
        });

        // The model returns *after* the abort: the result must be discarded.
        deferred.resolve(jsonResponse({ summary: '不该写回去' }));
        expect(await running).toEqual({ ran: true, outcome: 'aborted' });
        await clearing;

        expect(cleared).toEqual({ deletedSummary: 1, deletedNotes: 0 });
        const tombstone = await harness.store.getGroupSummary(GROUP_A);
        expect(tombstone?.summary).toBe('');
        expect(tombstone?.coveredUntilId).toBeGreaterThan(0);
        // The empty tombstone must not be injected either.
        expect(
          await harness.service.getInjection({
            platform: 'onebot11',
            groupId: 'group-a',
            participants: [{ userId: 'user-1', displayName: '小明' }],
          }),
        ).toBeUndefined();
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('does not resurrect cleared history and only summarizes messages that arrive later', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        chat: () => Promise.resolve(jsonResponse({ summary: '新摘要' })),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'revive-old' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.requests).toHaveLength(1);

        await harness.service.clearGroup('onebot11', 'group-a');
        const tombstone = await harness.store.getGroupSummary(GROUP_A);
        expect(tombstone?.summary).toBe('');
        expect(tombstone?.coveredUntilId).toBeGreaterThan(0);

        // A later scan must not summarize the old messages again.
        await harness.clock.advanceBy(2 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: false,
          outcome: 'nothing_due',
        });
        expect(harness.requests).toHaveLength(1);
        expect((await harness.store.getGroupSummary(GROUP_A))?.summary).toBe('');

        // Only messages after the watermark reach the model.
        await insertMessages(harness.store, 3, { prefix: 'revive-new' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.requests).toHaveLength(2);
        const secondPrompt = harness.requests[1]!.messages[0]!.content;
        expect(typeof secondPrompt).toBe('string');
        expect(secondPrompt as string).toContain('revive-new-0');
        expect(secondPrompt as string).not.toContain('revive-old-0');
        expect((await harness.store.getGroupSummary(GROUP_A))?.summary).toBe('新摘要');
      },
    );
  });

  it('does not abort an in-flight job of another group when clearing one group', async () => {
    const deferred = deferredChat();
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        groups: [GROUP_A, GROUP_B],
        chat: () => deferred.chat({} as LlmChatRequest),
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'other', group: GROUP_A });

        const running = harness.service.runDueOnce();
        await until(harness.clock, () => deferred.calls() === 1);

        expect(await harness.service.clearGroup('onebot11', 'group-b')).toEqual({
          deletedSummary: 0,
          deletedNotes: 0,
        });

        deferred.resolve(jsonResponse({ summary: 'A 群摘要' }));
        expect(await running).toEqual({ ran: true, outcome: 'summary_written' });
        expect(await harness.store.getGroupSummary(GROUP_A)).toMatchObject({ summary: 'A 群摘要' });
      },
    );
  });

  it('rejects notes written during a job after the member ran /forget me, and accepts them again after /remember me', async () => {
    const deferred = deferredChat();
    let phase = 0;
    await withHarness(
      {
        memory: {
          summary: { minNewMessages: 3, minIntervalMinutes: 1 },
          profiles: { enabled: true },
        },
        chat: (request) => {
          phase += 1;
          if (phase === 1) {
            return deferred.chat(request);
          }
          return Promise.resolve(
            jsonResponse({ summary: '第二次', notes: [{ member: 'u1', note: '喜欢猫' }] }),
          );
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'forget' });

        const running = harness.service.runDueOnce();
        await until(harness.clock, () => deferred.calls() === 1);

        const forgotten = await harness.service.forgetMember('onebot11', 'group-a', 'user-1');
        expect(forgotten).toEqual({ deletedNotes: 0 });

        deferred.resolve(
          jsonResponse({ summary: '第一次', notes: [{ member: 'u1', note: '喜欢猫' }] }),
        );
        expect(await running).toEqual({ ran: true, outcome: 'summary_written' });
        expect(await harness.store.getGroupSummary(GROUP_A)).toMatchObject({ summary: '第一次' });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-a' }),
        ).toEqual([]);

        // After /remember me a later job may write notes again.
        expect(await harness.service.rememberMember('onebot11', 'group-a', 'user-1')).toBe(true);
        await insertMessages(harness.store, 3, { prefix: 'remember' });
        await harness.clock.advanceBy(2 * MINUTE_MS);
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-a' }),
        ).toEqual([
          {
            platform: 'onebot11',
            groupId: 'group-a',
            userId: 'user-1',
            note: '喜欢猫',
            updatedAt: harness.clock.now(),
          },
        ]);
      },
    );
  });

  it('prunes expired notes at start and again 24 hours later', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3 } },
        chat: () => Promise.resolve(jsonResponse({ summary: 'x' })),
      },
      async (harness) => {
        await harness.store.upsertMemberNote({
          platform: 'onebot11',
          groupId: 'group-a',
          userId: 'user-old',
          note: '很久没说话',
          updatedAt: NOW - 100 * DAY_MS,
        });

        harness.service.start();
        await harness.clock.flush(200);
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-a' }),
        ).toEqual([]);
        expect(harness.logs.filter((entry) => entry.event === 'notes_pruned')).toHaveLength(1);

        // A fresh note expiring later is only removed by the next daily pass.
        await harness.store.upsertMemberNote({
          platform: 'onebot11',
          groupId: 'group-a',
          userId: 'user-old-2',
          note: '又很久没说话',
          updatedAt: harness.clock.now() - 100 * DAY_MS,
        });
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-a' }),
        ).toHaveLength(1);

        await harness.clock.advanceBy(DAY_MS);
        await harness.clock.flush(200);
        expect(
          await harness.store.listMemberNotes({ platform: 'onebot11', groupId: 'group-a' }),
        ).toEqual([]);
        expect(harness.logs.filter((entry) => entry.event === 'notes_pruned')).toHaveLength(2);

        await harness.service.stop();
      },
    );
  });

  it('bills both attempts of a retried job to the hour the job started in', async () => {
    const hourStart = Math.floor(NOW / HOUR_MS) * HOUR_MS;
    let advanceToNextHour: () => Promise<void> = () => Promise.resolve();
    let hookCalls = 0;

    await withHarness(
      {
        now: hourStart + HOUR_MS - 1_000,
        memory: { summary: { minNewMessages: 3 } },
        chat: async (request) => {
          await request.onBeforeRetryAttempt?.(2, {
            attempt: 1,
            outcome: 'timeout',
            usage: { inputTokens: 100, outputTokens: 0 },
          });
          hookCalls += 1;
          // The response arrives in the next hour; usage must stay on the start hour.
          await advanceToNextHour();
          return jsonResponse({ summary: '重试成功' }, { inputTokens: 200, outputTokens: 50 });
        },
      },
      async (harness) => {
        advanceToNextHour = async () => {
          await harness.clock.advanceBy(2_000);
        };

        await insertMessages(harness.store, 3, { prefix: 'retry-usage' });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(hookCalls).toBe(1);

        // First attempt settled 100 tokens, the final one 250: both land in the start hour.
        expect(await harness.store.getMemoryUsage(hourStart)).toBe(350);
        expect(await harness.store.getMemoryUsage(hourStart + HOUR_MS)).toBe(0);
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('clearGroup during selectGroup count/read never resurrects cleared summary or blocks other groups', async () => {
    let phase = 0;
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        groups: [GROUP_A, GROUP_B],
        chat: (request) => {
          phase += 1;
          if (phase === 1) {
            return Promise.resolve(jsonResponse({ summary: '旧摘要A' }));
          }
          const content =
            typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '';
          if (content.includes('clear-race-b')) {
            return Promise.resolve(jsonResponse({ summary: 'B 群正常摘要' }));
          }
          return Promise.resolve(jsonResponse({ summary: '不该复活的A摘要' }));
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'seed-a', group: GROUP_A });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect((await harness.store.getGroupSummary(GROUP_A))?.summary).toBe('旧摘要A');
        expect(harness.requests).toHaveLength(1);

        // Advance past minIntervalMinutes and serve GROUP_B so the next scan inspects GROUP_A first.
        await harness.clock.advanceBy(2 * MINUTE_MS);
        await insertMessages(harness.store, 3, { prefix: 'clear-race-a', group: GROUP_A });
        await insertMessages(harness.store, 3, { prefix: 'clear-race-b', group: GROUP_B });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect((await harness.store.getGroupSummary(GROUP_B))?.summary).toBe('B 群正常摘要');
        expect(harness.requests).toHaveLength(2);

        await harness.clock.advanceBy(2 * MINUTE_MS);
        await insertMessages(harness.store, 3, { prefix: 'clear-race-b2', group: GROUP_B });

        // Pause selectGroup on GROUP_A *after* getGroupSummary has read '旧摘要A',
        // right inside countMessagesAfter.
        let enteredCountA = false;
        let releaseCountA: (() => void) | undefined;
        const countAGate = new Promise<void>((resolve) => {
          releaseCountA = resolve;
        });
        const originalCount = harness.store.countMessagesAfter.bind(harness.store);
        const raceCountSpy = vi
          .spyOn(harness.store, 'countMessagesAfter')
          .mockImplementation(async (platform, groupId, afterId, options) => {
            const count = await originalCount(platform, groupId, afterId, options);
            if (groupId === GROUP_A.groupId && !enteredCountA) {
              enteredCountA = true;
              await countAGate;
            }
            return count;
          });

        try {
          const runPromise = harness.service.runDueOnce();
          await until(harness.clock, () => enteredCountA);

          const cleared = await harness.service.clearGroup(GROUP_A.platform, GROUP_A.groupId);
          expect(cleared).toEqual({ deletedSummary: 1, deletedNotes: 0 });

          releaseCountA?.();
          const result = await runPromise;
          expect(result).toEqual({ ran: true, outcome: 'summary_written' });
        } finally {
          raceCountSpy.mockRestore();
        }

        const groupASummary = await harness.store.getGroupSummary(GROUP_A);
        expect(groupASummary?.summary).toBe('');
        const allGroupAMessages = await harness.store.listMessagesAfter(
          GROUP_A.platform,
          GROUP_A.groupId,
          0,
          100,
        );
        expect(groupASummary?.coveredUntilId).toBe(allGroupAMessages.at(-1)?.id);
        expect(
          await harness.service.getInjection({
            platform: GROUP_A.platform,
            groupId: GROUP_A.groupId,
            participants: [{ userId: 'user-1', displayName: '小明' }],
          }),
        ).toBeUndefined();

        // Only 3 LLM calls total: initial GROUP_A, first GROUP_B, second GROUP_B (none for cleared GROUP_A).
        expect(harness.requests).toHaveLength(3);
        const thirdContent = harness.requests[2]?.messages[0]?.content;
        const thirdPrompt = typeof thirdContent === 'string' ? thirdContent : '';
        expect(thirdPrompt).toContain('clear-race-b2-0');
        expect(thirdPrompt).not.toContain('旧摘要A');
        expect(thirdPrompt).not.toContain('clear-race-a-0');
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('skips a group whose clearGroupMemory is still in flight while still serving another group', async () => {
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        groups: [GROUP_A, GROUP_B],
        chat: (request) => {
          const content =
            typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '';
          if (content.includes('mid-clear-b')) {
            return Promise.resolve(jsonResponse({ summary: 'B 群摘要' }));
          }
          return Promise.resolve(jsonResponse({ summary: '不该为A调用' }));
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'mid-clear-a', group: GROUP_A });
        await insertMessages(harness.store, 3, { prefix: 'mid-clear-b', group: GROUP_B });

        let enteredClear = false;
        let releaseClear: (() => void) | undefined;
        const clearGate = new Promise<void>((resolve) => {
          releaseClear = resolve;
        });
        const originalClear = harness.store.clearGroupMemory.bind(harness.store);
        const clearSpy = vi
          .spyOn(harness.store, 'clearGroupMemory')
          .mockImplementation(async (params) => {
            enteredClear = true;
            await clearGate;
            return originalClear(params);
          });

        try {
          const clearing = harness.service.clearGroup(GROUP_A.platform, GROUP_A.groupId);
          await until(harness.clock, () => enteredClear);

          // Concurrent runDueOnce while GROUP_A is mid-clear must skip GROUP_A and serve GROUP_B.
          expect(await harness.service.runDueOnce()).toEqual({
            ran: true,
            outcome: 'summary_written',
          });

          releaseClear?.();
          await clearing;
        } finally {
          clearSpy.mockRestore();
        }

        expect((await harness.store.getGroupSummary(GROUP_A))?.summary).toBe('');
        expect((await harness.store.getGroupSummary(GROUP_B))?.summary).toBe('B 群摘要');
        expect(harness.requests).toHaveLength(1);
        const firstContent = harness.requests[0]?.messages[0]?.content;
        expect(typeof firstContent === 'string' ? firstContent : '').toContain('mid-clear-b-0');
        expect(
          harness.logs.some(
            (entry) => entry.event === 'skipped_clearing' && entry.groupId === GROUP_A.groupId,
          ),
        ).toBe(true);
        await expectNoPendingReservations(harness);
      },
    );
  });

  it('skips starting a job when clearGroup runs after selectGroup returns and before runOnce resumes', async () => {
    let phase = 0;
    await withHarness(
      {
        memory: { summary: { minNewMessages: 3, minIntervalMinutes: 1 } },
        groups: [GROUP_A, GROUP_B],
        chat: (request) => {
          phase += 1;
          if (phase === 1) {
            return Promise.resolve(jsonResponse({ summary: '旧摘要A' }));
          }
          const content =
            typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '';
          if (content.includes('post-select-b2')) {
            return Promise.resolve(jsonResponse({ summary: 'B 群后续摘要' }));
          }
          if (content.includes('post-select-b')) {
            return Promise.resolve(jsonResponse({ summary: 'B 群初始摘要' }));
          }
          return Promise.resolve(jsonResponse({ summary: '不该为已清空A调用' }));
        },
      },
      async (harness) => {
        await insertMessages(harness.store, 3, { prefix: 'seed-a', group: GROUP_A });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect((await harness.store.getGroupSummary(GROUP_A))?.summary).toBe('旧摘要A');
        expect(harness.requests).toHaveLength(1);

        // Serve GROUP_B once so round-robin inspects GROUP_A first on the next scan.
        await harness.clock.advanceBy(2 * MINUTE_MS);
        await insertMessages(harness.store, 3, { prefix: 'post-select-a', group: GROUP_A });
        await insertMessages(harness.store, 3, { prefix: 'post-select-b', group: GROUP_B });
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect((await harness.store.getGroupSummary(GROUP_B))?.summary).toBe('B 群初始摘要');
        expect(harness.requests).toHaveLength(2);

        // Make both GROUP_A and GROUP_B due again.
        await harness.clock.advanceBy(2 * MINUTE_MS);
        await insertMessages(harness.store, 3, { prefix: 'post-select-b2', group: GROUP_B });

        // Return a raw Promise from countMessagesAfter so resolving it resumes selectGroup
        // in microtask 1, a queued microtask invokes clearGroup in microtask 2 (strictly AFTER
        // selectGroup returns GROUP_A), and runOnce resumes in microtask 3 to hit the post-select
        // clearEpoch re-check before starting any job. This ordering is guaranteed by FIFO
        // microtask enqueue order and native Promise single-step await resumption; switching to a
        // macrotask would make the test fail rather than pass spuriously.
        let interceptedA = false;
        let releaseCountA: (() => void) | undefined;
        const countedGroupsDuringRace: string[] = [];
        const originalCount = harness.store.countMessagesAfter.bind(harness.store);
        const countSpy = vi
          .spyOn(harness.store, 'countMessagesAfter')
          .mockImplementation((platform, groupId, afterId, options) => {
            countedGroupsDuringRace.push(groupId);
            if (groupId === GROUP_A.groupId && !interceptedA) {
              interceptedA = true;
              return new Promise<number>((resolve, reject) => {
                originalCount(platform, groupId, afterId, options).then((count) => {
                  releaseCountA = () => resolve(count);
                }, reject);
              });
            }
            return originalCount(platform, groupId, afterId, options);
          });

        let clearPromise: ReturnType<MemoryService['clearGroup']> | undefined;
        let runResult: Awaited<ReturnType<MemoryService['runDueOnce']>>;
        try {
          const runPromise = harness.service.runDueOnce();
          await until(harness.clock, () => releaseCountA !== undefined);

          releaseCountA!();
          queueMicrotask(() => {
            clearPromise = harness.service.clearGroup(GROUP_A.platform, GROUP_A.groupId);
          });

          runResult = await runPromise;
        } finally {
          countSpy.mockRestore();
        }

        // Proves selectGroup returned GROUP_A (never moved on to GROUP_B) and runOnce's post-select
        // guard intercepted the stale selection with 0 LLM calls.
        expect(countedGroupsDuringRace).toEqual([GROUP_A.groupId]);
        expect(runResult).toEqual({ ran: false, outcome: 'nothing_due' });
        expect(clearPromise).toBeDefined();
        expect(await clearPromise!).toEqual({ deletedSummary: 1, deletedNotes: 0 });
        expect(harness.requests).toHaveLength(2);
        expect(
          harness.logs.some(
            (entry) => entry.event === 'skipped_clearing' && entry.groupId === GROUP_A.groupId,
          ),
        ).toBe(true);

        const groupASummary = await harness.store.getGroupSummary(GROUP_A);
        const allGroupAMessages = await harness.store.listMessagesAfter(
          GROUP_A.platform,
          GROUP_A.groupId,
          0,
          100,
        );
        expect(groupASummary?.summary).toBe('');
        expect(groupASummary?.coveredUntilId).toBe(allGroupAMessages.at(-1)?.id);
        expect(
          await harness.service.getInjection({
            platform: GROUP_A.platform,
            groupId: GROUP_A.groupId,
            participants: [{ userId: 'user-1', displayName: '小明' }],
          }),
        ).toBeUndefined();
        await expectNoPendingReservations(harness);

        // Next scan still serves GROUP_B cleanly without affecting GROUP_A's tombstone.
        expect(await harness.service.runDueOnce()).toEqual({
          ran: true,
          outcome: 'summary_written',
        });
        expect(harness.requests).toHaveLength(3);
        const thirdContent = harness.requests[2]?.messages[0]?.content;
        const thirdPrompt = typeof thirdContent === 'string' ? thirdContent : '';
        expect(thirdPrompt).toContain('post-select-b2-0');
        expect(thirdPrompt).not.toContain('旧摘要A');
        expect(thirdPrompt).not.toContain('post-select-a-0');
        expect((await harness.store.getGroupSummary(GROUP_B))?.summary).toBe('B 群后续摘要');
        expect(await harness.store.getGroupSummary(GROUP_A)).toEqual(groupASummary);
        await expectNoPendingReservations(harness);
      },
    );
  });
});
