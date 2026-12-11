import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock, SimAdapter } from '../src/adapters/sim/index.js';
import {
  APP_SLUG,
  createAppConfigWithDefaults,
  createDefaultBudgetConfig,
} from '../src/config/index.js';
import type { MemoryConfig } from '../src/config/schema.js';
import {
  AdminCommandHandler,
  parseAdminCommand,
  parseAdminCommandFromMessage,
  type AdminMemoryServicePort,
  type AdminMemoryStatus,
} from '../src/core/admin.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage } from '../src/core/events.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const NOW = 1_765_000_000_000;
const SIM_GROUP_ID = 'memory-cmd-group';
const MEMBER_ID = 'member-1';
const ADMIN_ID = 'sim-admin';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-admin-memory-`));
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

function makeMsg(
  text: string,
  overrides: Partial<ChatMessage> & { messageId?: string } = {},
): ChatMessage {
  return {
    platform: 'sim',
    groupId: SIM_GROUP_ID,
    messageId: overrides.messageId ?? `cmd-${text}`,
    sender: { userId: MEMBER_ID, nickname: '小明' },
    timestamp: NOW,
    segments: [{ type: 'text', text }],
    isSelf: false,
    ...overrides,
  };
}

class FakeMemoryPort implements AdminMemoryServicePort {
  public profilesEnabled = true;
  public note: string | null = '喜欢猫';
  public optedOut = false;
  public summaryUpdatedAt: number | null = NOW - 5 * 60_000;
  public noteCount = 2;
  public hourlyUsedTokens = 1_234;
  public hourlyMaxTokens = 20_000;
  public readonly calls: string[] = [];

  forgetMember(
    _platform: 'sim',
    _groupId: string,
    userId: string,
  ): Promise<{ readonly deletedNotes: number }> {
    this.calls.push(`forget:${userId}`);
    this.note = null;
    this.optedOut = true;
    return Promise.resolve({ deletedNotes: 1 });
  }

  rememberMember(_platform: 'sim', _groupId: string, userId: string): Promise<boolean> {
    this.calls.push(`remember:${userId}`);
    this.optedOut = false;
    return Promise.resolve(true);
  }

  clearGroup(): Promise<{ readonly deletedSummary: number; readonly deletedNotes: number }> {
    this.calls.push('clear');
    this.summaryUpdatedAt = null;
    this.noteCount = 0;
    return Promise.resolve({ deletedSummary: 1, deletedNotes: 3 });
  }

  getCommandStatus(params: { readonly userId: string }): Promise<AdminMemoryStatus> {
    this.calls.push(`status:${params.userId}`);
    return Promise.resolve({
      summaryUpdatedAt: this.summaryUpdatedAt,
      noteCount: this.noteCount,
      note: this.note,
      optedOut: this.optedOut,
      hourlyUsedTokens: this.hourlyUsedTokens,
      hourlyMaxTokens: this.hourlyMaxTokens,
    });
  }
}

function makeHandler(options: {
  readonly port?: AdminMemoryServicePort;
  readonly commandPrefix?: string;
  readonly adminUsers?: readonly { platform: 'sim'; userId: string }[];
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly knownBotIds?: readonly string[];
  readonly clock?: { now(): number };
}): AdminCommandHandler {
  const clock = options.clock ?? { now: () => NOW };
  return new AdminCommandHandler({
    adminConfig: {
      users: [...(options.adminUsers ?? [{ platform: 'sim', userId: ADMIN_ID }])],
      commandPrefix: options.commandPrefix ?? '/',
    },
    budgetLedger: new BudgetLedger({ config: createDefaultBudgetConfig(), clock }),
    getSession: () => null,
    selfUserId: 'sim-bot',
    ...(options.port !== undefined ? { memory: options.port } : {}),
    ...(options.isGroupAllowed !== undefined ? { isGroupAllowed: options.isGroupAllowed } : {}),
    ...(options.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
    clock,
  });
}

function hasLongDigitRun(text: string): boolean {
  return /[0-9]{6,}/u.test(text);
}

describe('memory chat command parsing', () => {
  it('parses the five memory commands only when enabled', () => {
    const cases: Array<[string, string]> = [
      ['/memory me', 'memory_me'],
      ['/forget me', 'forget_me'],
      ['/remember me', 'remember_me'],
      ['/memory', 'memory_status'],
      ['/forget group', 'forget_group'],
    ];
    for (const [text, kind] of cases) {
      expect(parseAdminCommand(text, '/', { memoryCommands: true }), text).toEqual({ kind });
      expect(parseAdminCommand(text), text).toBeNull();
      expect(parseAdminCommand(text, '/', { memoryCommands: false }), text).toBeNull();
    }

    // Case-insensitive words and custom prefixes.
    expect(parseAdminCommand('!MEMORY ME', '!', { memoryCommands: true })).toEqual({
      kind: 'memory_me',
    });
    expect(parseAdminCommand('!forget group', '!', { memoryCommands: true })).toEqual({
      kind: 'forget_group',
    });

    // Nothing else may resolve to a memory command.
    for (const text of [
      '/forget',
      '/forget xyz',
      '/forget me extra',
      '/remember',
      '/remember xyz',
      '/memory xyz',
      '/memory me extra',
      '/记忆 me',
    ]) {
      expect(parseAdminCommand(text, '/', { memoryCommands: true }), text).toBeNull();
    }
  });

  it('passes the flag through parseAdminCommandFromMessage and keeps existing commands working', () => {
    expect(parseAdminCommandFromMessage(makeMsg('/memory me'), { memoryCommands: true })).toEqual({
      kind: 'memory_me',
    });
    expect(parseAdminCommandFromMessage(makeMsg('/memory me'))).toBeNull();
    expect(parseAdminCommandFromMessage(makeMsg('/mute'), { memoryCommands: true })).toEqual({
      kind: 'mute',
    });
    expect(parseAdminCommandFromMessage(makeMsg('/usage'))).toEqual({ kind: 'usage' });
  });

  it('handles lead mentions, reply segments and full-width spaces at the edges', () => {
    const mentioned = parseAdminCommandFromMessage(
      makeMsg('/forget me', {
        segments: [
          { type: 'at', userId: 'sim-bot' },
          { type: 'text', text: ' /forget me' },
        ],
      }),
      { selfUserId: 'sim-bot', memoryCommands: true },
    );
    expect(mentioned).toEqual({ kind: 'forget_me' });

    const replied = parseAdminCommandFromMessage(
      makeMsg('/forget me', {
        segments: [
          { type: 'reply', messageId: 'quoted-1' },
          { type: 'text', text: ' /forget me' },
        ],
      }),
      { selfUserId: 'sim-bot', memoryCommands: true },
    );
    expect(replied).toBeNull();

    // `\s+` already treats an ideographic space as a separator.
    expect(parseAdminCommand('/forget\u3000me', '/', { memoryCommands: true })).toEqual({
      kind: 'forget_me',
    });
  });
});

describe('AdminCommandHandler memory commands', () => {
  it('lets any member use the member commands, taking the member from the sender', async () => {
    const port = new FakeMemoryPort();
    const handler = makeHandler({ port });

    const memoryMe = await handler.tryHandle(makeMsg('/memory me'), { inserted: true });
    expect(memoryMe).toMatchObject({ matched: true, handled: true, authorized: true });
    expect(memoryMe.replyText).toContain('喜欢猫');
    expect(memoryMe.replyText).not.toContain(MEMBER_ID);

    const forget = await handler.tryHandle(
      makeMsg('/forget me', {
        sender: { userId: '12345678', nickname: '数字号' },
      }),
      { inserted: true },
    );
    expect(forget).toMatchObject({ handled: true, authorized: true, command: 'forget_me' });
    expect(port.calls).toContain('forget:12345678');
    expect(forget.replyText).not.toBeUndefined();
    expect(hasLongDigitRun(forget.replyText ?? '')).toBe(false);

    // A user id typed into the command text is never treated as the member.
    const injected = await handler.tryHandle(
      makeMsg('/forget me 99999999', { sender: { userId: '12345678', nickname: '数字号' } }),
      { inserted: true },
    );
    expect(injected).toMatchObject({ matched: false, handled: false });
    expect(port.calls.filter((call) => call.startsWith('forget:'))).toHaveLength(1);

    const remember = await handler.tryHandle(makeMsg('/remember me'), { inserted: true });
    expect(remember).toMatchObject({ handled: true, authorized: true, command: 'remember_me' });
    expect(port.calls).toContain(`remember:${MEMBER_ID}`);
  });

  it('silently drops admin-only memory commands from ordinary members', async () => {
    const port = new FakeMemoryPort();
    const handler = makeHandler({ port });

    const status = await handler.tryHandle(makeMsg('/memory'), { inserted: true });
    expect(status).toMatchObject({ matched: true, handled: true, authorized: false });
    expect(status.replyText).toBeUndefined();

    const clear = await handler.tryHandle(makeMsg('/forget group'), { inserted: true });
    expect(clear).toMatchObject({ matched: true, handled: true, authorized: false });
    expect(clear.replyText).toBeUndefined();
    expect(port.calls).toEqual([]);
  });

  it('runs the admin commands for admins and formats their replies', async () => {
    const port = new FakeMemoryPort();
    const handler = makeHandler({ port });
    const adminMsg = (text: string): ChatMessage =>
      makeMsg(text, { sender: { userId: ADMIN_ID, nickname: '管理' } });

    const status = await handler.tryHandle(adminMsg('/memory'), { inserted: true });
    expect(status).toMatchObject({ handled: true, authorized: true, command: 'memory_status' });
    expect(status.replyText).toBe(
      '记忆：摘要 有（更新于 5 分钟前） | 成员备注 2 条 | 本小时已用 1234 / 上限 20000 token',
    );
    expect(status.replyText).not.toContain(MEMBER_ID);
    expect(status.replyText).not.toContain(ADMIN_ID);

    port.summaryUpdatedAt = null;
    const noSummary = await handler.tryHandle(adminMsg('/memory'), { inserted: true });
    expect(noSummary.replyText).toContain('摘要 无');

    const cleared = await handler.tryHandle(adminMsg('/forget group'), { inserted: true });
    expect(cleared).toMatchObject({ handled: true, authorized: true, command: 'forget_group' });
    expect(cleared.replyText).toBe('已清空本群的记忆摘要和 3 条成员备注。');
    expect(port.calls).toContain('clear');
  });

  it('ignores the commands from bots, the bot itself, history backfill and unlisted groups', async () => {
    const port = new FakeMemoryPort();
    const handler = makeHandler({
      port,
      knownBotIds: ['known-bot'],
      isGroupAllowed: (groupId) => groupId !== 'other-group',
    });

    const ignored: ChatMessage[] = [
      makeMsg('/memory me', { isSelf: true }),
      makeMsg('/memory me', { sender: { userId: 'other-bot', nickname: 'B', isBot: true } }),
      makeMsg('/memory me', { sender: { userId: 'known-bot', nickname: 'K' } }),
      makeMsg('/memory me', { isHistoryBackfill: true }),
      makeMsg('/memory me', { groupId: 'other-group' }),
    ];
    for (const message of ignored) {
      const result = await handler.tryHandle(message, { inserted: true });
      expect(result).toMatchObject({ matched: false, handled: false });
    }
    const notInserted = await handler.tryHandle(makeMsg('/memory me'), { inserted: false });
    expect(notInserted).toMatchObject({ matched: false, handled: false });
    expect(port.calls).toEqual([]);
  });

  it('does not treat memory words as commands when no memory service is available', async () => {
    const handler = makeHandler({});
    for (const text of ['/memory me', '/forget me', '/remember me', '/memory', '/forget group']) {
      const result = await handler.tryHandle(makeMsg(text), { inserted: true });
      expect(result, text).toMatchObject({ matched: false, handled: false });
    }
  });

  it('renders every member reply branch and sanitizes the note text', async () => {
    const port = new FakeMemoryPort();
    const handler = makeHandler({ port });

    expect((await handler.tryHandle(makeMsg('/memory me'), { inserted: true })).replyText).toBe(
      '我记的关于你的备注：喜欢猫（发 /forget me 可删除并退出）',
    );

    port.note = '<b>喜欢\n猫</b>';
    const sanitized = await handler.tryHandle(makeMsg('/memory me'), { inserted: true });
    expect(sanitized.replyText).toContain('‹b›喜欢 猫‹/b›');
    expect(sanitized.replyText).not.toContain('<');
    expect(sanitized.replyText).not.toContain('\n');

    port.note = null;
    expect((await handler.tryHandle(makeMsg('/memory me'), { inserted: true })).replyText).toBe(
      '我还没有记关于你的备注。',
    );

    port.profilesEnabled = false;
    expect((await handler.tryHandle(makeMsg('/memory me'), { inserted: true })).replyText).toBe(
      '我还没有记关于你的备注。（本群当前没有开启成员备注）',
    );

    port.note = '喜欢猫';
    port.optedOut = true;
    const optedOut = await handler.tryHandle(makeMsg('/memory me'), { inserted: true });
    expect(optedOut.replyText).toBe(
      '你已退出，我不会记关于你的备注（发 /remember me 可重新加入）。（本群当前没有开启成员备注）',
    );

    port.profilesEnabled = true;
    expect((await handler.tryHandle(makeMsg('/memory me'), { inserted: true })).replyText).toBe(
      '你已退出，我不会记关于你的备注（发 /remember me 可重新加入）。',
    );

    const forgot = await handler.tryHandle(makeMsg('/forget me'), { inserted: true });
    expect(forgot.replyText).toBe(
      '已删除我记的关于你的备注，之后也不会再记关于你的备注。想重新加入发 /remember me。',
    );
    const remembered = await handler.tryHandle(makeMsg('/remember me'), { inserted: true });
    expect(remembered.replyText).toBe('好，之后会重新记。之前删掉的备注不会恢复。');
  });

  it('uses the configured prefix in the member replies', async () => {
    const port = new FakeMemoryPort();
    port.note = null;
    const handler = makeHandler({ port, commandPrefix: '!' });

    expect((await handler.tryHandle(makeMsg('!memory me'), { inserted: true })).replyText).toBe(
      '我还没有记关于你的备注。',
    );
    expect((await handler.tryHandle(makeMsg('!forget me'), { inserted: true })).replyText).toBe(
      '已删除我记的关于你的备注，之后也不会再记关于你的备注。想重新加入发 !remember me。',
    );
  });
});

describe('memory commands through the runtime', () => {
  type MemoryOverrides = Omit<Partial<MemoryConfig>, 'summary' | 'profiles'> & {
    readonly summary?: Partial<MemoryConfig['summary']>;
    readonly profiles?: Partial<MemoryConfig['profiles']>;
  };

  class FakeMemoryLlm implements LlmClient {
    public readonly provider = 'fake-memory-cmd';
    public readonly kind = 'openai' as const;
    public readonly model = 'fake-chat';
    public readonly memoryRequests: LlmChatRequest[] = [];
    public readonly chatRequests: LlmChatRequest[] = [];
    private readonly onMemory: () => Promise<LlmChatResponse>;

    constructor(onMemory?: () => Promise<LlmChatResponse>) {
      this.onMemory =
        onMemory ??
        (() =>
          Promise.resolve({
            text: JSON.stringify({ summary: '群里在聊猫' }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
          }));
    }

    chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      if ((request.system ?? '').includes('记忆整理')) {
        this.memoryRequests.push(request);
        return this.onMemory();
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
        usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
      });
    }
  }

  interface RuntimeFixture {
    readonly runtime: BotRuntime;
    readonly store: SqliteStore;
    readonly clock: ManualClock;
    readonly adapter: SimAdapter;
    readonly outputs: string[];
    readonly llm: FakeMemoryLlm;
    readonly cleanup: () => Promise<void>;
  }

  async function createRuntimeFixture(options: {
    readonly memory?: MemoryOverrides;
    readonly onMemory?: () => Promise<LlmChatResponse>;
  }): Promise<RuntimeFixture> {
    const root = createTempDir();
    const dataDir = path.join(root, 'data');
    const clock = new ManualClock(NOW);
    const llm = new FakeMemoryLlm(options.onMemory);
    const outputs: string[] = [];
    const config = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'fake-memory-cmd',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-runtime-memory-cmd',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake-memory-cmd', model: 'fake-chat' },
          vision: { provider: 'fake-memory-cmd', model: 'fake-vision' },
        },
      },
      store: { dataDir },
      groups: { allowlist: [SIM_GROUP_ID] },
      admin: { users: [{ platform: 'sim', userId: ADMIN_ID }], commandPrefix: '/' },
      logging: { level: 'error', format: 'json', timestamp: 'off' },
      memory: { enabled: true, ...options.memory },
    });
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    const adapter = new SimAdapter({
      groupId: SIM_GROUP_ID,
      botNickname: DEFAULT_PERSONA.name,
      clock,
      enableStdin: false,
      output: (line) => outputs.push(line),
    });
    const runtime = await BotRuntime.create({
      config,
      adapter,
      llmClient: llm,
      clock,
      store,
      logWriter: () => undefined,
    });

    return {
      runtime,
      store,
      clock,
      adapter,
      outputs,
      llm,
      cleanup: async () => {
        await runtime.stop().catch(() => undefined);
        await store.close().catch(() => undefined);
      },
    };
  }

  async function sendCommand(
    fixture: RuntimeFixture,
    text: string,
    userId: string,
    messageId: string,
  ): Promise<void> {
    await fixture.adapter.emitEvent({
      type: 'message.created',
      message: {
        platform: 'sim',
        groupId: SIM_GROUP_ID,
        messageId,
        sender: { userId, nickname: '群友' },
        timestamp: fixture.clock.now(),
        segments: [{ type: 'text', text }],
        isSelf: false,
      },
    });
    await fixture.runtime.flushEvents();
  }

  it('treats /memory me as ordinary chat when memory is disabled', async () => {
    const fixture = await createRuntimeFixture({ memory: { enabled: false } });
    try {
      expect(fixture.runtime.memoryService).toBeUndefined();
      await fixture.runtime.start();
      await sendCommand(fixture, '/memory me', MEMBER_ID, 'disabled-cmd');

      expect(fixture.outputs.some((line) => line.includes('我还没有记关于你的备注'))).toBe(false);
      expect(fixture.llm.memoryRequests).toHaveLength(0);
      expect(
        await fixture.store.getGroupSummary({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).toBeNull();
    } finally {
      await fixture.cleanup();
    }
  });

  it('answers /forget me and deletes the stored note end to end', async () => {
    const fixture = await createRuntimeFixture({
      memory: { summary: { minNewMessages: 10 }, profiles: { enabled: true } },
    });
    try {
      await fixture.runtime.start();
      await fixture.store.upsertMemberNote({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
        userId: MEMBER_ID,
        note: '喜欢猫',
        updatedAt: NOW,
      });

      await sendCommand(fixture, '/memory me', MEMBER_ID, 'me-before');
      expect(fixture.outputs.some((line) => line.includes('我记的关于你的备注：喜欢猫'))).toBe(
        true,
      );

      await sendCommand(fixture, '/forget me', MEMBER_ID, 'me-forget');
      expect(
        fixture.outputs.some((line) => line.includes('已删除我记的关于你的备注，之后也不会再记')),
      ).toBe(true);
      expect(
        await fixture.store.listMemberNotes({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).toEqual([]);
      expect(
        await fixture.store.isMemoryOptedOut({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
          userId: MEMBER_ID,
        }),
      ).toBe(true);

      await sendCommand(fixture, '/memory me', MEMBER_ID, 'me-after');
      expect(fixture.outputs.some((line) => line.includes('你已退出，我不会记关于你的备注'))).toBe(
        true,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('lets an admin clear the group and reports no summary afterwards', async () => {
    const fixture = await createRuntimeFixture({
      memory: { summary: { minNewMessages: 2 }, profiles: { enabled: true } },
    });
    try {
      await fixture.runtime.start();
      for (let index = 0; index < 2; index += 1) {
        await fixture.adapter.emitEvent({
          type: 'message.created',
          message: {
            platform: 'sim',
            groupId: SIM_GROUP_ID,
            messageId: `seed-${index}`,
            sender: { userId: MEMBER_ID, nickname: '群友' },
            timestamp: fixture.clock.now(),
            segments: [{ type: 'text', text: `第 ${index} 条` }],
            isSelf: false,
          },
        });
      }
      await fixture.runtime.flushEvents();
      await fixture.clock.advanceBy(60_000);
      for (let index = 0; index < 200 && fixture.llm.memoryRequests.length === 0; index += 1) {
        await fixture.clock.flush(4);
      }
      expect(fixture.llm.memoryRequests.length).toBeGreaterThan(0);
      for (let index = 0; index < 200; index += 1) {
        const summary = await fixture.store.getGroupSummary({
          platform: 'sim',
          groupId: SIM_GROUP_ID,
        });
        if (summary !== null) {
          break;
        }
        await fixture.clock.flush(4);
      }
      expect(
        await fixture.store.getGroupSummary({ platform: 'sim', groupId: SIM_GROUP_ID }),
      ).not.toBeNull();

      await sendCommand(fixture, '/forget group', ADMIN_ID, 'group-clear');
      expect(fixture.outputs.some((line) => line.includes('已清空本群的记忆摘要和'))).toBe(true);
      const memoryCallsBeforeClear = fixture.llm.memoryRequests.length;
      const clearedSummary = await fixture.store.getGroupSummary({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
      });
      expect(clearedSummary?.summary).toBe('');
      expect(clearedSummary?.coveredUntilId).toBeGreaterThan(0);

      // Even after the minimum interval passes, the tombstone keeps the old messages out of the
      // next summary job, so the model must not be asked to summarize them again.
      await fixture.clock.advanceBy(31 * 60_000);
      for (let index = 0; index < 200; index += 1) {
        await fixture.clock.flush(4);
      }
      expect(fixture.llm.memoryRequests.length).toBe(memoryCallsBeforeClear);

      await sendCommand(fixture, '/memory', ADMIN_ID, 'group-status');
      expect(fixture.outputs.some((line) => line.includes('摘要 无'))).toBe(true);
      expect(fixture.outputs.some((line) => line.includes('成员备注 0 条'))).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('aborts an in-flight memory job before the /forget group reply lands', async () => {
    let releaseJob: (() => void) | undefined;
    let markJobStarted: (() => void) | undefined;
    const jobStarted = new Promise<void>((resolve) => {
      // Resolved on the first memory request; the job then blocks until `/forget group` clears.
      markJobStarted = resolve;
    });
    const fixture = await createRuntimeFixture({
      memory: { summary: { minNewMessages: 2 } },
      onMemory: () => {
        markJobStarted?.();
        return new Promise<LlmChatResponse>((resolve) => {
          releaseJob = () =>
            resolve({
              text: JSON.stringify({ summary: '不该写回去' }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 150, outputTokens: 40, totalTokens: 190 },
            });
        });
      },
    });
    try {
      await fixture.runtime.start();
      for (let index = 0; index < 2; index += 1) {
        await fixture.adapter.emitEvent({
          type: 'message.created',
          message: {
            platform: 'sim',
            groupId: SIM_GROUP_ID,
            messageId: `race-${index}`,
            sender: { userId: MEMBER_ID, nickname: '群友' },
            timestamp: fixture.clock.now(),
            segments: [{ type: 'text', text: `第 ${index} 条` }],
            isSelf: false,
          },
        });
      }
      await fixture.runtime.flushEvents();
      await fixture.clock.advanceBy(60_000);
      await jobStarted;

      const clearing = sendCommand(fixture, '/forget group', ADMIN_ID, 'race-clear');
      // The model returns only after the abort; its result must be discarded.
      releaseJob?.();
      await clearing;

      const tombstone = await fixture.store.getGroupSummary({
        platform: 'sim',
        groupId: SIM_GROUP_ID,
      });
      expect(tombstone?.summary).toBe('');
      expect(tombstone?.coveredUntilId).toBeGreaterThan(0);
      expect(fixture.outputs.some((line) => line.includes('已清空本群的记忆摘要和'))).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });
});
