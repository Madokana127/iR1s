import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock, SimAdapter } from '../src/adapters/sim/index.js';
import { APP_SLUG, createAppConfigWithDefaults, redactGroupIdForLog } from '../src/config/index.js';
import type { MemoryConfig } from '../src/config/schema.js';
import type { ChatMessage } from '../src/core/events.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { ROBOT_SPEAKER_LABEL } from '../src/memory/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const SIM_GROUP_ID = 'memory-group';
const USER_ID = 'sim-user-memory-1';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-runtime-memory-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

type MemoryOverrides = Omit<Partial<MemoryConfig>, 'summary' | 'profiles'> & {
  readonly summary?: Partial<MemoryConfig['summary']>;
  readonly profiles?: Partial<MemoryConfig['profiles']>;
};

/**
 * Answers memory jobs with a JSON summary (identified by the system prompt) and every other
 * turn with `stay_silent`, so inbound sim chatter never needs a real model.
 */
class FakeMemoryLlm implements LlmClient {
  public readonly provider = 'fake-memory';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';
  public readonly memoryRequests: LlmChatRequest[] = [];
  public readonly chatRequests: LlmChatRequest[] = [];

  constructor(private readonly notes: { readonly note?: string } = {}) {}

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const system = request.system ?? '';
    if (system.includes('记忆整理')) {
      this.memoryRequests.push(request);
      const body =
        this.notes.note !== undefined
          ? {
              summary: '群里在聊猫和饭堂',
              notes: [{ member: 'u1', note: this.notes.note }],
            }
          : { summary: '群里在聊猫和饭堂' };
      return Promise.resolve({
        text: JSON.stringify(body),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
      });
    }

    this.chatRequests.push(request);
    return Promise.resolve({
      text: '',
      toolCalls: [
        {
          id: `call_${this.chatRequests.length}`,
          name: 'stay_silent',
          arguments: { reason: '旁听' },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
    });
  }
}

interface Fixture {
  readonly runtime: BotRuntime;
  readonly store: SqliteStore;
  readonly clock: ManualClock;
  readonly adapter: SimAdapter;
  readonly llm: FakeMemoryLlm;
  readonly logs: string[];
  readonly dataDir: string;
  readonly cleanup: () => Promise<void>;
}

async function createFixture(options: {
  readonly memory?: MemoryOverrides;
  readonly note?: string;
  readonly knownBotIds?: readonly string[];
}): Promise<Fixture> {
  const root = createTempDir();
  const dataDir = path.join(root, 'data');
  const clock = new ManualClock(BASE_TIME);
  const llm = new FakeMemoryLlm(options.note !== undefined ? { note: options.note } : {});
  const logs: string[] = [];
  const config = createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'fake-memory',
          kind: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-runtime-memory-secret',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-memory', model: 'fake-chat' },
        vision: { provider: 'fake-memory', model: 'fake-vision' },
      },
    },
    store: { dataDir },
    groups: { allowlist: [SIM_GROUP_ID] },
    logging: { level: 'debug', format: 'json', timestamp: 'off' },
    ...(options.knownBotIds !== undefined
      ? { behavior: { knownBotIds: [...options.knownBotIds] } }
      : {}),
    // Memory is off by default in the config schema; these tests opt in explicitly.
    memory: { enabled: true, ...options.memory },
  });
  const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
  const adapter = new SimAdapter({
    groupId: SIM_GROUP_ID,
    botNickname: DEFAULT_PERSONA.name,
    clock,
    enableStdin: false,
    output: () => undefined,
  });
  const runtime = await BotRuntime.create({
    config,
    adapter,
    llmClient: llm,
    clock,
    store,
    logWriter: (line) => logs.push(line),
  });

  return {
    runtime,
    store,
    clock,
    adapter,
    llm,
    logs,
    dataDir,
    cleanup: async () => {
      await runtime.stop().catch(() => undefined);
      await store.close().catch(() => undefined);
    },
  };
}

async function emitHumanMessages(fixture: Fixture, count: number, prefix: string): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await fixture.adapter.emitEvent({
      type: 'message.created',
      message: {
        platform: 'sim',
        groupId: SIM_GROUP_ID,
        messageId: `${prefix}-${index}`,
        sender: { userId: USER_ID, nickname: '小明' },
        timestamp: fixture.clock.now(),
        segments: [{ type: 'text', text: `第 ${index} 条悄悄话` }],
        isSelf: false,
      },
    });
  }
  await fixture.runtime.flushEvents();
}

/** Advances microtasks until `predicate` holds, without sleeping. */
async function until(
  clock: ManualClock,
  predicate: () => Promise<boolean> | boolean,
): Promise<void> {
  for (let index = 0; index < 4_000; index += 1) {
    if (await predicate()) {
      return;
    }
    await clock.flush(4);
  }
  expect(await predicate()).toBe(true);
}

function memoryLogEntries(logs: readonly string[]): Record<string, unknown>[] {
  const entries: Record<string, unknown>[] = [];
  for (const line of logs) {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed['component'] === 'memory') {
        entries.push(parsed);
      }
    } catch {
      // Non-JSON lines are not produced in json logging mode.
    }
  }
  return entries;
}

function makeTrigger(fixture: Fixture, messageId: string): ChatMessage {
  return {
    platform: 'sim',
    groupId: SIM_GROUP_ID,
    messageId,
    sender: { userId: USER_ID, nickname: '小明' },
    timestamp: fixture.clock.now(),
    segments: [{ type: 'text', text: '记忆注入测试' }],
    isSelf: false,
  };
}

describe('BotRuntime 接入记忆服务', () => {
  it('memory.enabled=false 时不创建服务，也不写任何记忆表', async () => {
    const fixture = await createFixture({ memory: { enabled: false } });
    try {
      expect(fixture.runtime.memoryService).toBeUndefined();

      await fixture.runtime.start();
      await emitHumanMessages(fixture, 12, 'disabled');
      await fixture.clock.advanceBy(60_000);
      await fixture.clock.flush(400);

      expect(
        await fixture.store.getGroupSummary({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).toBeNull();
      expect(
        await fixture.store.listMemberNotes({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).toEqual([]);
      const hourStart = Math.floor(fixture.clock.now() / HOUR_MS) * HOUR_MS;
      expect(await fixture.store.getMemoryUsage(hourStart)).toBe(0);
      expect(fixture.llm.memoryRequests).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('达到阈值后在 60 秒扫描时写入摘要、账本入账并记录小时用量', async () => {
    const fixture = await createFixture({ memory: { summary: { minNewMessages: 10 } } });
    try {
      expect(fixture.runtime.memoryService).toBeDefined();
      await fixture.runtime.start();
      await emitHumanMessages(fixture, 10, 'summary');
      await fixture.clock.advanceBy(60_000);

      await until(fixture.clock, async () => {
        const summary = await fixture.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return summary !== null;
      });

      const messages = await fixture.store.listMessagesAfter('sim', SIM_GROUP_ID, 0, 100);
      const lastHumanId = messages.filter((message) => !message.isSelf).at(-1)?.id;
      const summary = await fixture.store.getGroupSummary({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
      });
      expect(summary?.summary).toBe('群里在聊猫和饭堂');
      expect(summary?.coveredUntilId).toBe(lastHumanId);
      expect(fixture.llm.memoryRequests).toHaveLength(1);
      expect(fixture.llm.memoryRequests[0]?.temperature).toBe(0.2);
      expect(fixture.llm.memoryRequests[0]?.maxTokens).toBe(1_024);

      const dayKey = fixture.runtime.budgetLedger.getDayKey();
      const snapshot = await fixture.store.getBudgetUsage(dayKey);
      expect(snapshot.globalUsedTokens).toBeGreaterThan(0);
      expect(snapshot.globalReservedTokens).toBe(0);

      const hourStart = Math.floor(fixture.clock.now() / HOUR_MS) * HOUR_MS;
      expect(await fixture.store.getMemoryUsage(hourStart)).toBe(380);
    } finally {
      await fixture.cleanup();
    }
  });

  it('profiles 关闭时不写备注，开启且模型返回备注时写入', async () => {
    const profilesOff = await createFixture({
      memory: { summary: { minNewMessages: 10 }, profiles: { enabled: false } },
      note: '喜欢猫',
    });
    try {
      await profilesOff.runtime.start();
      await emitHumanMessages(profilesOff, 10, 'profiles-off');
      await profilesOff.clock.advanceBy(60_000);
      await until(profilesOff.clock, async () => {
        const summary = await profilesOff.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return summary !== null;
      });
      expect(
        await profilesOff.store.listMemberNotes({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).toEqual([]);
      expect(profilesOff.llm.memoryRequests[0]?.system ?? '').not.toContain('"notes"');
    } finally {
      await profilesOff.cleanup();
    }

    const profilesOn = await createFixture({
      memory: { summary: { minNewMessages: 10 }, profiles: { enabled: true } },
      note: '喜欢猫',
    });
    try {
      await profilesOn.runtime.start();
      await emitHumanMessages(profilesOn, 10, 'profiles-on');
      await profilesOn.clock.advanceBy(60_000);
      await until(profilesOn.clock, async () => {
        const notes = await profilesOn.store.listMemberNotes({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return notes.length > 0;
      });
      expect(
        await profilesOn.store.listMemberNotes({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).toEqual([
        {
          platform: 'sim',
          groupId: SIM_GROUP_ID,
          userId: USER_ID,
          note: '喜欢猫',
          updatedAt: profilesOn.clock.now(),
        },
      ]);
    } finally {
      await profilesOn.cleanup();
    }
  });

  it('stop() 之后没有在途任务，重复调用不报错', async () => {
    const fixture = await createFixture({
      memory: { summary: { minNewMessages: 10 } },
      note: '喜欢猫',
    });
    try {
      await fixture.runtime.start();
      await emitHumanMessages(fixture, 10, 'stop');
      await fixture.clock.advanceBy(60_000);
      await until(fixture.clock, async () => {
        const summary = await fixture.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return summary !== null;
      });

      await fixture.runtime.stop();
      await expect(fixture.runtime.stop()).resolves.toBeUndefined();

      const memoryRequestsAfterStop = fixture.llm.memoryRequests.length;
      await emitHumanMessages(fixture, 10, 'after-stop');
      await fixture.clock.advanceBy(10 * 60_000);
      await fixture.clock.flush(400);
      expect(fixture.llm.memoryRequests).toHaveLength(memoryRequestsAfterStop);

      const dayKey = fixture.runtime.budgetLedger.getDayKey();
      const snapshot = await fixture.store.getBudgetUsage(dayKey);
      expect(snapshot.globalReservedTokens).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('记忆日志的群号经过脱敏且消息里不含群号或正文', async () => {
    const fixture = await createFixture({
      memory: { summary: { minNewMessages: 10 } },
      note: '喜欢猫',
    });
    try {
      await fixture.runtime.start();
      await emitHumanMessages(fixture, 10, 'logs');
      await fixture.clock.advanceBy(60_000);
      await until(fixture.clock, async () => {
        const summary = await fixture.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return summary !== null;
      });

      const entries = memoryLogEntries(fixture.logs);
      expect(entries.length).toBeGreaterThan(0);
      const expectedGroupId = redactGroupIdForLog('sim', SIM_GROUP_ID);
      for (const entry of entries) {
        expect(entry['groupId']).toBe(expectedGroupId);
        const message = typeof entry['message'] === 'string' ? entry['message'] : '';
        expect(message).not.toContain(SIM_GROUP_ID);
        expect(message).not.toContain(USER_ID);
        expect(message).not.toContain('悄悄话');
        expect(message).not.toContain('群里在聊猫和饭堂');
      }
      expect(entries.some((entry) => entry['message'] === undefined)).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('memory.enabled 时把提供者转发到 memoryService.getInjection，并在回合里注入摘要块', async () => {
    const fixture = await createFixture({ memory: { summary: { minNewMessages: 2 } } });
    try {
      const service = fixture.runtime.memoryService;
      expect(service).toBeDefined();

      // Produce a real summary first, then ask the responder directly for one turn.
      await fixture.runtime.start();
      await emitHumanMessages(fixture, 2, 'inject');
      await fixture.clock.advanceBy(60_000);
      await until(fixture.clock, async () => {
        const summary = await fixture.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return summary !== null;
      });

      const spy = vi.spyOn(service!, 'getInjection');
      const chatRequestsBefore = fixture.llm.chatRequests.length;
      const trigger = makeTrigger(fixture, 'inject-trigger');
      await fixture.runtime.responder.respond({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
        selfUserId: 'bot-self',
        messages: [trigger],
        triggerMessage: trigger,
        isDirectMention: true,
      });

      expect(spy).toHaveBeenCalled();
      const call = spy.mock.calls.at(-1)?.[0];
      expect(call?.platform).toBe('sim');
      expect(call?.groupId).toBe(SIM_GROUP_ID);
      expect(call?.participants.map((participant) => participant.userId)).toContain(USER_ID);

      expect(fixture.llm.chatRequests.length).toBeGreaterThan(chatRequestsBefore);
      const request = fixture.llm.chatRequests.at(-1);
      const content = request?.messages[0]?.content;
      const userText = typeof content === 'string' ? content : '';
      expect(userText).toContain('[群聊记忆]');
      expect(userText).toContain('群里在聊猫和饭堂');
      expect(request?.system ?? '').not.toContain('[群聊记忆]');
    } finally {
      await fixture.cleanup();
    }
  });

  it('memory 未启用时响应器没有记忆提供者，回合里不会出现记忆块', async () => {
    const fixture = await createFixture({ memory: { enabled: false } });
    try {
      expect(fixture.runtime.memoryService).toBeUndefined();
      const trigger = makeTrigger(fixture, 'no-inject-trigger');
      await fixture.runtime.responder.respond({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
        selfUserId: 'bot-self',
        messages: [trigger],
        triggerMessage: trigger,
        isDirectMention: true,
      });

      expect(fixture.llm.chatRequests.length).toBeGreaterThan(0);
      for (const request of fixture.llm.chatRequests) {
        const content = request.messages[0]?.content;
        expect(typeof content === 'string' ? content : '').not.toContain('[群聊记忆]');
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('memoryService 尚未 start 时调用记忆提供者不会抛错', async () => {
    const fixture = await createFixture({ memory: { summary: { minNewMessages: 10 } } });
    try {
      const service = fixture.runtime.memoryService;
      expect(service).toBeDefined();
      const spy = vi.spyOn(service!, 'getInjection');

      const trigger = makeTrigger(fixture, 'pre-start-trigger');
      const result = await fixture.runtime.responder.respond({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
        selfUserId: 'bot-self',
        messages: [trigger],
        triggerMessage: trigger,
        isDirectMention: true,
      });

      // The late-bound provider is wired from construction, so it is called even before start().
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toMatchObject({ platform: 'sim', groupId: SIM_GROUP_ID });
      expect(result.llmCalled).toBe(true);
      const content = fixture.llm.chatRequests.at(-1)?.messages[0]?.content;
      expect(typeof content === 'string' ? content : '').not.toContain('[群聊记忆]');
    } finally {
      await fixture.cleanup();
    }
  });

  it('behavior.knownBotIds 中的机器人在记忆任务输入里标为机器人且不分配别名', async () => {
    const knownBotId = 'sim-known-bot-1';
    const fixture = await createFixture({
      memory: { summary: { minNewMessages: 2 }, profiles: { enabled: true } },
      knownBotIds: [knownBotId],
    });
    try {
      await fixture.runtime.start();
      await fixture.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: SIM_GROUP_ID,
          messageId: 'known-bot-1',
          sender: { userId: knownBotId, nickname: '机器人账号' },
          timestamp: fixture.clock.now(),
          segments: [{ type: 'text', text: '/forget me' }],
          isSelf: false,
        },
      });
      await fixture.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: SIM_GROUP_ID,
          messageId: 'human-after-bot',
          sender: { userId: USER_ID, nickname: '小明' },
          timestamp: fixture.clock.now(),
          segments: [{ type: 'text', text: '大家好' }],
          isSelf: false,
        },
      });
      await fixture.runtime.flushEvents();
      await fixture.clock.advanceBy(60_000);

      await until(fixture.clock, async () => {
        const summary = await fixture.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        return summary !== null;
      });

      expect(fixture.llm.memoryRequests).toHaveLength(1);
      const content = fixture.llm.memoryRequests[0]?.messages[0]?.content;
      const userPrompt = typeof content === 'string' ? content : '';
      expect(userPrompt).toContain(`[${ROBOT_SPEAKER_LABEL}] /forget me`);
      expect(userPrompt).toContain('[u1] 大家好');
      expect(userPrompt).not.toContain('[u2]');
      expect(userPrompt).not.toContain('[u1] /forget me');
    } finally {
      await fixture.cleanup();
    }
  });
});
