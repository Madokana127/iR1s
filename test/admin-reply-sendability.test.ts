import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock, SimAdapter } from '../src/adapters/sim/index.js';
import { APP_SLUG, createAppConfigWithDefaults } from '../src/config/index.js';
import { extractPlainText, type ChatMessage, type Platform } from '../src/core/events.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import { GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore, type GroupStateRecord } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const GROUP_ID = 'admin-reply-group';
const SELF_BOT_ID = 'sim-bot';
const ADMIN_ID = 'sim-admin-reply';
const MEMBER_ID = 'sim-member-reply';

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-admin-reply-`));
  tempRoots.push(dir);
  return dir;
}

interface AdminSettledEvent {
  readonly platform: Platform;
  readonly groupId: string;
  readonly status: 'confirmed' | 'rejected' | 'unknown' | 'skipped';
  readonly persisted: boolean;
}

interface SentRecord {
  readonly groupId: string;
  readonly text: string;
}

interface StructuredLogEntry {
  readonly level?: string;
  readonly component?: string;
  readonly message?: string;
  readonly data?: Record<string, unknown>;
}

function structuredLogs(fixture: RuntimeFixture): StructuredLogEntry[] {
  return fixture.logs.flatMap((line) => {
    try {
      return [JSON.parse(line) as StructuredLogEntry];
    } catch {
      return [];
    }
  });
}

function lastSkipLogReason(fixture: RuntimeFixture): unknown {
  return structuredLogs(fixture)
    .filter((entry) => entry.component === 'admin' && entry.data?.['status'] === 'skipped')
    .at(-1)?.data?.['reason'];
}

class FakeAdminReplyLlm implements LlmClient {
  public readonly provider = 'fake-admin-reply';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';
  public readonly chatRequests: LlmChatRequest[] = [];
  public readonly memoryRequests: LlmChatRequest[] = [];

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    if ((request.system ?? '').includes('群聊记忆整理助手')) {
      this.memoryRequests.push(request);
      return Promise.resolve({
        text: JSON.stringify({ summary: '群里在聊猫' }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      });
    }
    this.chatRequests.push(request);
    return Promise.resolve({
      text: '',
      toolCalls: [{ id: `silent-${this.chatRequests.length}`, name: 'stay_silent', arguments: {} }],
      stopReason: 'tool_use',
      usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
    });
  }
}

interface RuntimeFixture {
  readonly runtime: BotRuntime;
  readonly store: SqliteStore;
  readonly adapter: SimAdapter;
  readonly clock: ManualClock;
  readonly llm: FakeAdminReplyLlm;
  readonly sent: SentRecord[];
  readonly sendAttempts: () => number;
  readonly logs: string[];
  readonly adminSettled: AdminSettledEvent[];
  readonly cleanup: () => Promise<void>;
}

async function startRuntime(options: {
  readonly dataDir: string;
  readonly clock: ManualClock;
  readonly allowlist?: readonly string[];
  readonly maxSessions?: number;
}): Promise<RuntimeFixture> {
  const config = createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'fake-admin-reply',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-admin-reply', model: 'fake-chat' },
        vision: { provider: 'fake-admin-reply', model: 'fake-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [...(options.allowlist ?? [GROUP_ID])] },
    ...(options.maxSessions !== undefined
      ? { behavior: { maxSessions: options.maxSessions } }
      : {}),
    admin: { users: [{ platform: 'sim', userId: ADMIN_ID }], commandPrefix: '/' },
    logging: { level: 'debug', format: 'json', timestamp: 'off' },
    memory: { enabled: true, summary: { minNewMessages: 500 }, profiles: { enabled: true } },
    send: { accountPerMinute: 1000, groupPerMinute: 1000, safeMode: false },
  });
  const store = await SqliteStore.open({ path: path.join(options.dataDir, `${APP_SLUG}.db`) });
  const sent: SentRecord[] = [];
  let attempts = 0;
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: SELF_BOT_ID,
    botNickname: DEFAULT_PERSONA.name,
    clock: options.clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (groupId, message) => {
      attempts += 1;
      sent.push({ groupId, text: extractPlainText(message.segments) });
      return 'confirm';
    },
  });
  const llm = new FakeAdminReplyLlm();
  const logs: string[] = [];
  const adminSettled: AdminSettledEvent[] = [];
  const runtime = await BotRuntime.create({
    config,
    adapter,
    store,
    llmClient: llm,
    clock: options.clock,
    random: () => 0.1,
    logWriter: (line) => logs.push(line),
    onAdminReplySettled: (event) => adminSettled.push(event),
  });
  await runtime.start();
  return {
    runtime,
    store,
    adapter,
    clock: options.clock,
    llm,
    sent,
    sendAttempts: () => attempts,
    logs,
    adminSettled,
    cleanup: async () => {
      await runtime.stop().catch(() => undefined);
      await store.close().catch(() => undefined);
    },
  };
}

async function sendCommand(
  fixture: RuntimeFixture,
  text: string,
  options: { readonly messageId: string; readonly userId?: string },
): Promise<void> {
  const message: ChatMessage = {
    platform: 'sim',
    groupId: GROUP_ID,
    messageId: options.messageId,
    sender: { userId: options.userId ?? ADMIN_ID, nickname: '成员' },
    timestamp: fixture.clock.now(),
    segments: [{ type: 'text', text }],
    isSelf: false,
  };
  await fixture.adapter.emitEvent({ type: 'message.created', message });
  await fixture.runtime.flushEvents();
}

async function expectReplySent(
  fixture: RuntimeFixture,
  text: string,
  options: { readonly messageId: string; readonly expected: string; readonly userId?: string },
): Promise<void> {
  const sentBefore = fixture.sent.length;
  const attemptsBefore = fixture.sendAttempts();
  await sendCommand(fixture, text, options);
  expect(fixture.sent).toHaveLength(sentBefore + 1);
  expect(fixture.sendAttempts()).toBe(attemptsBefore + 1);
  expect(fixture.sent.at(-1)?.text).toContain(options.expected);
  expect(fixture.adminSettled.at(-1)).toMatchObject({
    platform: 'sim',
    groupId: GROUP_ID,
    status: 'confirmed',
    persisted: true,
  });
}

async function expectReplySkipped(
  fixture: RuntimeFixture,
  text: string,
  options: { readonly messageId: string; readonly userId?: string },
): Promise<void> {
  const sentBefore = fixture.sent.length;
  const attemptsBefore = fixture.sendAttempts();
  await sendCommand(fixture, text, options);
  expect(fixture.sent).toHaveLength(sentBefore);
  expect(fixture.sendAttempts()).toBe(attemptsBefore);
  expect(fixture.adminSettled.at(-1)).toMatchObject({
    platform: 'sim',
    groupId: GROUP_ID,
    status: 'skipped',
    persisted: false,
  });
}

describe('admin confirmation reply sendability', () => {
  it('keeps only /mute, /unmute and read-only queries replying while admin-muted', async () => {
    const root = createTempRoot();
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
    });
    try {
      await fixture.store.upsertGroupSummary({
        platform: 'sim',
        groupId: GROUP_ID,
        summary: '群里在聊猫',
        coveredUntilId: 0,
        updatedAt: BASE_TIME,
      });
      await fixture.store.upsertMemberNote({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: MEMBER_ID,
        note: '喜欢猫',
        updatedAt: BASE_TIME,
      });

      await expectReplySent(fixture, '/mute', {
        messageId: 'muted-mute',
        expected: '已静音本群',
      });
      const session = fixture.runtime.sessionManager.getSession(GROUP_ID);
      expect(session?.getActivityStatus().adminMuted).toBe(true);
      expect(
        (await fixture.store.getGroupState({ platform: 'sim', groupId: GROUP_ID }))?.adminMuted,
      ).toBe(true);

      await expectReplySent(fixture, '/status', {
        messageId: 'muted-status',
        expected: '当前活跃度',
      });
      await expectReplySent(fixture, '/usage', {
        messageId: 'muted-usage',
        expected: '用量统计',
      });
      await expectReplySent(fixture, '/persona', {
        messageId: 'muted-persona',
        expected: '当前人格',
      });
      await expectReplySent(fixture, '/memory', {
        messageId: 'muted-memory',
        expected: '记忆：摘要',
      });
      expect(session?.getActivityStatus().adminMuted).toBe(true);

      await expectReplySkipped(fixture, '/new', { messageId: 'muted-new' });
      expect(lastSkipLogReason(fixture)).toBe('admin_muted');
      expect(session?.getSessionGeneration()).toBe(1);
      await expectReplySkipped(fixture, '/reload', { messageId: 'muted-reload' });
      await expectReplySkipped(fixture, '/activity quiet', { messageId: 'muted-activity-quiet' });
      expect(session?.getActivityStatus().activity).toBe('quiet');
      expect(
        (await fixture.store.getGroupState({ platform: 'sim', groupId: GROUP_ID }))
          ?.activityOverride,
      ).toBe('quiet');
      await expectReplySkipped(fixture, '/activity turbo', { messageId: 'muted-activity-invalid' });
      expect(session?.getActivityStatus().activity).toBe('quiet');

      await expectReplySkipped(fixture, '/forget group', { messageId: 'muted-forget-group' });
      expect(
        (await fixture.store.getGroupSummary({ platform: 'sim', groupId: GROUP_ID }))?.summary,
      ).toBe('');
      expect(await fixture.store.listMemberNotes({ platform: 'sim', groupId: GROUP_ID })).toEqual(
        [],
      );

      await fixture.store.upsertMemberNote({
        platform: 'sim',
        groupId: GROUP_ID,
        userId: MEMBER_ID,
        note: '喜欢猫',
        updatedAt: BASE_TIME,
      });
      await expectReplySkipped(fixture, '/memory me', {
        messageId: 'muted-member-memory-me',
        userId: MEMBER_ID,
      });
      await expectReplySkipped(fixture, '/forget me', {
        messageId: 'muted-member-forget-me',
        userId: MEMBER_ID,
      });
      expect(await fixture.store.listMemberNotes({ platform: 'sim', groupId: GROUP_ID })).toEqual(
        [],
      );
      expect(
        await fixture.store.isMemoryOptedOut({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: MEMBER_ID,
        }),
      ).toBe(true);
      await expectReplySkipped(fixture, '/remember me', {
        messageId: 'muted-member-remember-me',
        userId: MEMBER_ID,
      });
      expect(
        await fixture.store.isMemoryOptedOut({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: MEMBER_ID,
        }),
      ).toBe(false);
      expect(
        await fixture.store.upsertMemberNote({
          platform: 'sim',
          groupId: GROUP_ID,
          userId: MEMBER_ID,
          note: '重新开始记',
          updatedAt: BASE_TIME,
        }),
      ).not.toBeNull();

      await expectReplySent(fixture, '/unmute', {
        messageId: 'muted-unmute',
        expected: '已恢复本群发言',
      });
      expect(session?.getActivityStatus().adminMuted).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  });

  it('skips the session-full confirmation while admin-muted without an active session', async () => {
    const root = createTempRoot();
    const occupiedGroupId = 'occupied-group';
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
      allowlist: [GROUP_ID, occupiedGroupId],
      maxSessions: 1,
    });
    try {
      await fixture.store.upsertGroupState({
        platform: 'sim',
        groupId: GROUP_ID,
        adminMuted: true,
        sendabilityStatus: 'sendable',
        lastSendabilityTimestamp: null,
        activityOverride: null,
        updatedAt: BASE_TIME,
      });
      expect(fixture.runtime.sessionManager.getOrCreateSession(occupiedGroupId)).not.toBeNull();
      expect(fixture.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
      await expectReplySkipped(fixture, '/mute', { messageId: 'muted-session-full-mute' });
      expect(fixture.sent).toHaveLength(0);
      expect(fixture.sendAttempts()).toBe(0);
      expect(lastSkipLogReason(fixture)).toBe('admin_muted');
      expect(fixture.logs.some((line) => line.includes('会话数已满'))).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('skips the session-full confirmation when platform-unsendable without an active session', async () => {
    const root = createTempRoot();
    const occupiedGroupId = 'occupied-group';
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
      allowlist: [GROUP_ID, occupiedGroupId],
      maxSessions: 1,
    });
    try {
      await fixture.store.upsertGroupState({
        platform: 'sim',
        groupId: GROUP_ID,
        adminMuted: false,
        sendabilityStatus: 'muted',
        lastSendabilityTimestamp: BASE_TIME,
        activityOverride: null,
        updatedAt: BASE_TIME,
      });
      expect(fixture.runtime.sessionManager.getOrCreateSession(occupiedGroupId)).not.toBeNull();
      expect(fixture.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
      await expectReplySkipped(fixture, '/mute', { messageId: 'platform-session-full-mute' });
      expect(fixture.sent).toHaveLength(0);
      expect(fixture.sendAttempts()).toBe(0);
      expect(lastSkipLogReason(fixture)).toBe('platform_unsendable');
      expect(fixture.logs.some((line) => line.includes('会话数已满'))).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('logs a debug entry and skips when persisted group state cannot be read', async () => {
    const root = createTempRoot();
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
    });
    try {
      const getGroupStateSpy = vi
        .spyOn(fixture.store, 'getGroupState')
        .mockRejectedValueOnce(new Error('synthetic group state read failure'));
      await expectReplySkipped(fixture, '/usage', { messageId: 'state-read-failure-usage' });
      getGroupStateSpy.mockRestore();
      expect(lastSkipLogReason(fixture)).toBe('platform_unsendable');
      expect(
        structuredLogs(fixture).some(
          (entry) =>
            entry.component === 'admin' &&
            'message' in entry &&
            typeof entry.message === 'string' &&
            entry.message.includes('读取持久化群状态失败'),
        ),
      ).toBe(true);
    } finally {
      await fixture.cleanup();
    }
  });

  it('skips every admin and member confirmation when the group is platform-unsendable', async () => {
    const root = createTempRoot();
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
    });
    try {
      await expectReplySent(fixture, '/status', {
        messageId: 'platform-setup-status',
        expected: '当前活跃度',
      });
      await fixture.adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: GROUP_ID,
        status: 'muted',
        timestamp: fixture.clock.now(),
      });
      await fixture.runtime.flushEvents();
      const session = fixture.runtime.sessionManager.getSession(GROUP_ID);
      expect(session?.getActivityStatus().platformSendable).toBe(false);
      expect(session?.getActivityStatus().adminMuted).toBe(false);
      const sentBefore = fixture.sent.length;
      const attemptsBefore = fixture.sendAttempts();

      await expectReplySkipped(fixture, '/mute', { messageId: 'platform-mute' });
      expect(lastSkipLogReason(fixture)).toBe('platform_unsendable');
      expect(session?.getActivityStatus().adminMuted).toBe(true);
      await expectReplySkipped(fixture, '/unmute', { messageId: 'platform-unmute' });
      expect(session?.getActivityStatus().adminMuted).toBe(false);

      await expectReplySkipped(fixture, '/status', { messageId: 'platform-status' });
      await expectReplySkipped(fixture, '/usage', { messageId: 'platform-usage' });
      await expectReplySkipped(fixture, '/persona', { messageId: 'platform-persona' });
      await expectReplySkipped(fixture, '/memory', { messageId: 'platform-memory' });
      await expectReplySkipped(fixture, '/activity quiet', {
        messageId: 'platform-activity-quiet',
      });
      expect(session?.getActivityStatus().activity).toBe('quiet');
      await expectReplySkipped(fixture, '/activity turbo', {
        messageId: 'platform-activity-invalid',
      });
      await expectReplySkipped(fixture, '/reload', { messageId: 'platform-reload' });
      await expectReplySkipped(fixture, '/new', { messageId: 'platform-new' });
      expect(session?.getSessionGeneration()).toBe(1);
      await expectReplySkipped(fixture, '/forget group', {
        messageId: 'platform-forget-group',
      });
      await expectReplySkipped(fixture, '/forget me', {
        messageId: 'platform-forget-me',
        userId: MEMBER_ID,
      });
      expect(fixture.sent).toHaveLength(sentBefore);
      expect(fixture.sendAttempts()).toBe(attemptsBefore);

      await fixture.adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: GROUP_ID,
        status: 'removed',
        timestamp: fixture.clock.now(),
      });
      await fixture.runtime.flushEvents();
      expect(session?.getActivityStatus().platformSendable).toBe(false);
      await expectReplySkipped(fixture, '/usage', { messageId: 'platform-removed-usage' });
      await expectReplySkipped(fixture, '/unmute', { messageId: 'platform-removed-unmute' });
      expect(fixture.sent).toHaveLength(sentBefore);
      expect(fixture.sendAttempts()).toBe(attemptsBefore);
    } finally {
      await fixture.cleanup();
    }
  });

  it('skips /new as the first event after restart using persisted admin-muted state', async () => {
    const root = createTempRoot();
    const dataDir = path.join(root, 'data');
    const first = await startRuntime({ dataDir, clock: new ManualClock(BASE_TIME) });
    try {
      await expectReplySent(first, '/mute', { messageId: 'restart-mute', expected: '已静音本群' });
    } finally {
      await first.cleanup();
    }

    const restarted = await startRuntime({
      dataDir,
      clock: new ManualClock(BASE_TIME + 60_000),
    });
    try {
      expect(restarted.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
      const sentBefore = restarted.sent.length;
      await expectReplySkipped(restarted, '/new', { messageId: 'restart-new-first' });
      expect(restarted.sent).toHaveLength(sentBefore);
      expect(restarted.sendAttempts()).toBe(0);
      expect(restarted.runtime.sessionManager.getSession(GROUP_ID)?.getSessionGeneration()).toBe(1);
      expect(
        restarted.runtime.sessionManager.getSession(GROUP_ID)?.getActivityStatus().adminMuted,
      ).toBe(true);
    } finally {
      await restarted.cleanup();
    }
  });

  it('replies to /usage as the first event after restart using persisted admin-muted state', async () => {
    const root = createTempRoot();
    const dataDir = path.join(root, 'data');
    const first = await startRuntime({ dataDir, clock: new ManualClock(BASE_TIME) });
    try {
      await expectReplySent(first, '/mute', {
        messageId: 'restart-usage-mute',
        expected: '已静音本群',
      });
    } finally {
      await first.cleanup();
    }

    const restarted = await startRuntime({
      dataDir,
      clock: new ManualClock(BASE_TIME + 60_000),
    });
    try {
      await expectReplySent(restarted, '/usage', {
        messageId: 'restart-usage-first',
        expected: '用量统计',
      });
      expect(restarted.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
    } finally {
      await restarted.cleanup();
    }
  });

  it('shows persisted admin-muted state in the first /status reply after restart', async () => {
    const root = createTempRoot();
    const dataDir = path.join(root, 'data');
    const first = await startRuntime({ dataDir, clock: new ManualClock(BASE_TIME) });
    try {
      await expectReplySent(first, '/mute', {
        messageId: 'restart-status-mute',
        expected: '已静音本群',
      });
    } finally {
      await first.cleanup();
    }

    const restarted = await startRuntime({
      dataDir,
      clock: new ManualClock(BASE_TIME + 60_000),
    });
    try {
      expect(restarted.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
      await expectReplySent(restarted, '/status', {
        messageId: 'restart-status-first',
        expected: '管理员静音：是',
      });
      expect(restarted.sent.at(-1)?.text).toContain('当前活跃度');
    } finally {
      await restarted.cleanup();
    }
  });

  it('skips the first /status reply after restart when persisted as platform-unsendable removed', async () => {
    const root = createTempRoot();
    const dataDir = path.join(root, 'data');
    const first = await startRuntime({ dataDir, clock: new ManualClock(BASE_TIME) });
    try {
      await first.adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: GROUP_ID,
        status: 'removed',
        reason: 'group_del_robot',
        timestamp: BASE_TIME,
      });
      await first.runtime.flushEvents();
      expect(
        (await first.store.getGroupState({ platform: 'sim', groupId: GROUP_ID }))
          ?.sendabilityStatus,
      ).toBe('removed');
    } finally {
      await first.cleanup();
    }

    const restarted = await startRuntime({
      dataDir,
      clock: new ManualClock(BASE_TIME + 60_000),
    });
    try {
      expect(restarted.runtime.sessionManager.getSession(GROUP_ID)).toBeUndefined();
      const sentBefore = restarted.sent.length;
      const attemptsBefore = restarted.sendAttempts();
      await sendCommand(restarted, '/status', { messageId: 'restart-removed-status-first' });
      expect(restarted.sent).toHaveLength(sentBefore);
      expect(restarted.sendAttempts()).toBe(attemptsBefore);
      expect(restarted.adminSettled.at(-1)).toMatchObject({
        platform: 'sim',
        groupId: GROUP_ID,
        status: 'skipped',
        persisted: false,
      });
    } finally {
      await restarted.cleanup();
    }
  });

  it('skips mention processing and /usage reply when an existing session failed to hydrate persisted group state', async () => {
    const root = createTempRoot();
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
    });
    try {
      const getGroupStateSpy = vi
        .spyOn(fixture.store, 'getGroupState')
        .mockRejectedValueOnce(new Error('synthetic group state read failure'));
      await fixture.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'failed-hydration-mention',
          sender: { userId: MEMBER_ID, nickname: '成员' },
          timestamp: fixture.clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID },
            { type: 'text', text: '在吗' },
          ],
          isSelf: false,
        },
      });
      await fixture.clock.advanceBy(1_000);
      await fixture.runtime.flushEvents();
      const session = fixture.runtime.sessionManager.getSession(GROUP_ID);
      expect(session).toBeDefined();
      expect(session?.getActivityStatus().sendable).toBe(false);
      expect(session?.getActivityStatus().platformSendable).toBe(false);
      expect(fixture.llm.chatRequests).toHaveLength(0);
      expect(fixture.sendAttempts()).toBe(0);

      await expectReplySkipped(fixture, '/usage', { messageId: 'failed-hydration-usage' });
      getGroupStateSpy.mockRestore();
      expect(lastSkipLogReason(fixture)).toBe('platform_unsendable');
      expect(fixture.sent).toHaveLength(0);
      expect(fixture.sendAttempts()).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  });

  it('retries failed hydration on a due admin command and recovers reply delivery', async () => {
    const root = createTempRoot();
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
    });
    try {
      await fixture.store.upsertGroupState({
        platform: 'sim',
        groupId: GROUP_ID,
        adminMuted: false,
        sendabilityStatus: 'sendable',
        lastSendabilityTimestamp: null,
        activityOverride: null,
        updatedAt: BASE_TIME,
      });
      const getGroupStateSpy = vi
        .spyOn(fixture.store, 'getGroupState')
        .mockRejectedValueOnce(new Error('synthetic group state read failure'));
      const session = fixture.runtime.sessionManager.getOrCreateSession(GROUP_ID);
      expect(session).not.toBeNull();
      await session!.waitForHydration();
      expect(session!.isGroupStateHydrationFailed()).toBe(true);
      expect(session!.getActivityStatus().sendable).toBe(false);
      expect(getGroupStateSpy).toHaveBeenCalledTimes(1);

      await fixture.clock.advanceBy(GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS);
      await expectReplySent(fixture, '/usage', {
        messageId: 'retry-recovered-usage',
        expected: '用量统计',
      });
      expect(getGroupStateSpy).toHaveBeenCalledTimes(2);
      expect(session!.isGroupStateHydrationFailed()).toBe(false);
      expect(session!.getActivityStatus().sendable).toBe(true);
      getGroupStateSpy.mockRestore();
    } finally {
      await fixture.cleanup();
    }
  });

  it('waits for in-flight hydration before deciding /usage reply sendability for an existing session', async () => {
    const root = createTempRoot();
    const fixture = await startRuntime({
      dataDir: path.join(root, 'data'),
      clock: new ManualClock(BASE_TIME),
    });
    const persistedState: GroupStateRecord = {
      platform: 'sim',
      groupId: GROUP_ID,
      adminMuted: false,
      sendabilityStatus: 'muted',
      lastSendabilityTimestamp: BASE_TIME,
      activityOverride: null,
      updatedAt: BASE_TIME,
    };
    const deferred = Promise.withResolvers<GroupStateRecord | null>();
    const readStarted = Promise.withResolvers<void>();
    const getGroupStateSpy = vi.spyOn(fixture.store, 'getGroupState').mockImplementationOnce(() => {
      readStarted.resolve();
      return deferred.promise;
    });
    let settled = false;
    try {
      await fixture.store.upsertGroupState(persistedState);
      const ordinaryHandling = fixture.runtime.sessionManager.handleEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'ordinary-creates-session',
          sender: { userId: MEMBER_ID, nickname: '成员' },
          timestamp: fixture.clock.now(),
          segments: [
            { type: 'at', userId: SELF_BOT_ID },
            { type: 'text', text: '在吗' },
          ],
          isSelf: false,
        },
      });
      await readStarted.promise;
      const session = fixture.runtime.sessionManager.getSession(GROUP_ID);
      expect(session).toBeDefined();

      await fixture.adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: GROUP_ID,
          messageId: 'usage-during-hydration',
          sender: { userId: ADMIN_ID, nickname: '成员' },
          timestamp: fixture.clock.now(),
          segments: [{ type: 'text', text: '/usage' }],
          isSelf: false,
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fixture.sent).toHaveLength(0);
      expect(fixture.adminSettled).toHaveLength(0);

      deferred.resolve(persistedState);
      settled = true;
      await ordinaryHandling;
      await fixture.runtime.flushEvents();

      expect(session?.getActivityStatus().platformSendable).toBe(false);
      expect(fixture.sent).toHaveLength(0);
      expect(fixture.sendAttempts()).toBe(0);
      expect(fixture.adminSettled.at(-1)).toMatchObject({
        platform: 'sim',
        groupId: GROUP_ID,
        status: 'skipped',
        persisted: false,
      });
      expect(lastSkipLogReason(fixture)).toBe('platform_unsendable');
    } finally {
      if (!settled) {
        deferred.resolve(null);
      }
      getGroupStateSpy.mockRestore();
      await fixture.cleanup();
    }
  });
});
