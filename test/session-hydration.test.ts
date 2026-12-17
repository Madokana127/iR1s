import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  createDefaultBehaviorConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
} from '../src/config/index.js';
import type { ChatMessage, OutgoingMessage } from '../src/core/events.js';
import { SpeakGate } from '../src/core/gate.js';
import type { Responder, ResponderTurnResult } from '../src/core/responder.js';
import { SendScheduler } from '../src/core/send.js';
import { GroupSession, PRE_GATE_EXIT_REASONS, type SessionLogEntry } from '../src/core/session.js';
import { formatVerboseSessionLog } from '../src/runtime/index.js';
import {
  SqliteStore,
  type GetGroupStateParams,
  type GroupStateRecord,
  type Store,
} from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const RETRY_INTERVAL_MS = 30_000;

type ResponderReq = Parameters<Responder['respond']>[0];

function makeMentionMessage(messageId: string, timestamp: number): ChatMessage {
  return {
    platform: 'sim',
    groupId: 'g-1',
    messageId,
    sender: { userId: 'u-alice', nickname: 'Alice' },
    timestamp,
    segments: [
      { type: 'at', userId: 'sim-bot' },
      { type: 'text', text: '在吗' },
    ],
    isSelf: false,
  };
}

function okReply(text: string): ResponderTurnResult {
  return {
    outcome: 'send_messages',
    firstOutcome: 'send_messages',
    finalOutcome: 'send_messages',
    messages: [{ text }],
    llmCalled: true,
    protocolMode: 'tools',
    retried: false,
  };
}

async function createHarness(options: {
  readonly getGroupState: (params: GetGroupStateParams) => Promise<GroupStateRecord | null>;
}) {
  const clock = new ManualClock(BASE_TIME);
  const storage = await SqliteStore.open({ path: ':memory:' });
  const store = new Proxy(storage, {
    get(target, prop) {
      if (prop === 'getGroupState') {
        return (params: GetGroupStateParams) => options.getGroupState(params);
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as Store;

  const behavior = {
    ...createDefaultBehaviorConfig(),
    mentionDebounceMs: 0,
    cooldownMs: 0,
    turnTimeoutMs: 1_000,
    unsendableProbeIntervalMs: 0,
  };
  const humanize = {
    ...createDefaultHumanizeConfig(),
    firstDelayBaseMs: 0,
    firstDelayPerCharMs: 0,
    firstDelayMaxMs: 0,
    nextDelayBaseMs: 0,
    nextDelayPerCharMs: 0,
    nextDelayMaxMs: 0,
    atProbabilityWhenMentioned: 0,
    replyProbabilityWhenMentioned: 0,
    atProbabilityWhenOlder: 0,
    replyProbabilityWhenOlder: 0,
  };
  const calls: ResponderReq[] = [];
  const sends: Array<{ groupId: string; message: OutgoingMessage }> = [];
  const logs: SessionLogEntry[] = [];

  const adapter = {
    platform: 'sim' as const,
    selfUserId: 'sim-bot',
    onEvent: () => () => undefined,
    sendGroupMessage: (groupId: string, message: OutgoingMessage) => {
      sends.push({ groupId, message });
      return Promise.resolve({ messageId: `sent-${sends.length}` });
    },
  };
  const speakGate = new SpeakGate({
    selfUserId: 'sim-bot',
    behavior,
    allowedGroups: ['g-1'],
    clock,
    store,
    random: () => 0,
  });
  const sendScheduler = new SendScheduler({
    adapter,
    clock,
    config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
  });
  const responder = {
    respond: (req: ResponderReq): Promise<ResponderTurnResult> => {
      calls.push(req);
      return Promise.resolve(okReply('恢复正常'));
    },
  };
  const session = new GroupSession({
    platform: 'sim',
    groupId: 'g-1',
    selfUserId: 'sim-bot',
    botNickname: 'iR1s',
    store,
    speakGate,
    responder,
    sendScheduler,
    behavior,
    humanize,
    clock,
    random: () => 0,
    onLog: (entry) => logs.push(entry),
  });

  const advance = async (ms: number): Promise<void> => {
    await clock.advanceBy(ms);
    await clock.flush();
  };
  const cleanup = async (): Promise<void> => {
    await session.stop();
    sendScheduler.stop();
    await storage.close();
  };

  return { clock, storage, session, calls, sends, logs, advance, cleanup };
}

describe('GroupSession persisted group-state hydration', () => {
  it('treats the group as unsendable and skips model and adapter when hydration fails', async () => {
    let reads = 0;
    const h = await createHarness({
      getGroupState: () => {
        reads += 1;
        return Promise.reject(new Error('synthetic group state read failure'));
      },
    });
    try {
      await h.session.waitForHydration();
      expect(reads).toBe(1);
      expect(h.session.getActivityStatus().platformSendable).toBe(false);
      expect(h.session.getActivityStatus().sendable).toBe(false);
      expect(h.session.getSnapshot().sendable).toBe(false);

      await h.session.handleEvent({
        type: 'message.created',
        message: makeMentionMessage('m-failed-hydration', h.clock.now()),
      });
      await h.advance(1_000);

      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
      expect(reads).toBe(1);
      const preGateExits = h.logs.filter((entry) => entry.kind === 'pre_gate_exit');
      expect(preGateExits).toHaveLength(1);
      expect(preGateExits[0]?.data).toEqual({ reason: 'hydration_failed' });
      expect(preGateExits[0]?.detail).toBe('pre_gate_exit (hydration_failed)');
      expect(PRE_GATE_EXIT_REASONS).toContain('hydration_failed');
      const formatted = formatVerboseSessionLog(preGateExits[0]!, false);
      expect(formatted).toContain('[verbose][pre_gate][g-1] 门控前退出 | 原因=群状态水合失败');
      expect(formatted).not.toContain('未知原因');
    } finally {
      await h.cleanup();
    }
  });

  it('stays unsendable after /unmute during hydration failure and skips model and adapter', async () => {
    const h = await createHarness({
      getGroupState: () => Promise.reject(new Error('synthetic group state read failure')),
    });
    try {
      await h.session.waitForHydration();
      await h.session.setAdminMuted(false);
      expect(h.session.getActivityStatus()).toMatchObject({
        adminMuted: false,
        sendable: false,
        platformSendable: false,
      });

      await h.session.handleEvent({
        type: 'message.created',
        message: makeMentionMessage('m-unmute-during-failure', h.clock.now()),
      });
      await h.advance(1_000);

      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('stays unsendable after a sendable update during hydration failure and skips model and adapter', async () => {
    const h = await createHarness({
      getGroupState: () => Promise.reject(new Error('synthetic group state read failure')),
    });
    try {
      await h.session.waitForHydration();
      await h.session.handleEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'g-1',
        status: 'sendable',
        timestamp: h.clock.now(),
      });
      expect(h.session.getActivityStatus()).toMatchObject({
        sendable: false,
        platformSendable: false,
      });

      await h.session.handleEvent({
        type: 'message.created',
        message: makeMentionMessage('m-sendable-event-during-failure', h.clock.now()),
      });
      await h.advance(1_000);

      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('retries hydration only after the interval on a new event and resumes normal handling after recovery', async () => {
    let reads = 0;
    let failRead = true;
    const persisted: GroupStateRecord = {
      platform: 'sim',
      groupId: 'g-1',
      adminMuted: false,
      sendabilityStatus: 'sendable',
      lastSendabilityTimestamp: null,
      activityOverride: null,
      updatedAt: BASE_TIME,
    };
    const h = await createHarness({
      getGroupState: (params) => {
        reads += 1;
        expect(params).toEqual({ platform: 'sim', groupId: 'g-1' });
        if (failRead) {
          return Promise.reject(new Error('synthetic group state read failure'));
        }
        return Promise.resolve(persisted);
      },
    });
    try {
      await h.session.waitForHydration();
      expect(reads).toBe(1);
      expect(h.session.getActivityStatus().sendable).toBe(false);

      failRead = false;
      await h.advance(RETRY_INTERVAL_MS - 1);
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMentionMessage('m-before-retry', h.clock.now()),
      });
      await h.advance(100);
      expect(reads).toBe(1);
      expect(h.calls).toHaveLength(0);
      expect(h.sends).toHaveLength(0);

      await h.advance(100);
      await h.session.handleEvent({
        type: 'message.created',
        message: makeMentionMessage('m-after-retry', h.clock.now()),
      });
      await h.advance(1_000);

      expect(reads).toBe(2);
      expect(h.session.getActivityStatus().platformSendable).toBe(true);
      expect(h.session.getActivityStatus().sendable).toBe(true);
      expect(h.calls).toHaveLength(1);
      expect(h.sends).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  it('keeps normal hydration and send behavior unchanged when the persisted state loads', async () => {
    let reads = 0;
    const persisted: GroupStateRecord = {
      platform: 'sim',
      groupId: 'g-1',
      adminMuted: false,
      sendabilityStatus: 'sendable',
      lastSendabilityTimestamp: null,
      activityOverride: null,
      updatedAt: BASE_TIME,
    };
    const h = await createHarness({
      getGroupState: () => {
        reads += 1;
        return Promise.resolve(persisted);
      },
    });
    try {
      await h.session.waitForHydration();
      expect(reads).toBe(1);
      expect(h.session.getActivityStatus()).toMatchObject({
        platformSendable: true,
        adminMuted: false,
        sendable: true,
      });

      await h.session.handleEvent({
        type: 'message.created',
        message: makeMentionMessage('m-hydrated-ok', h.clock.now()),
      });
      await h.advance(1_000);

      expect(h.calls).toHaveLength(1);
      expect(h.sends).toHaveLength(1);
      expect(reads).toBe(1);
    } finally {
      await h.cleanup();
    }
  });
});
