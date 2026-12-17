import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  ManualClock,
  SimAdapter,
  parseJsonlScript,
  parseSimInputLine,
  type SimScriptEntry,
} from '../src/adapters/sim/index.js';
import {
  RejectedError,
  UnknownOutcomeError,
  type AdapterEvent,
  type PlatformAdapter,
} from '../src/core/adapter.js';
import type { ChatMessage } from '../src/core/events.js';
import { attachDemoBot } from '../src/cli/sim.js';
import { APP_SLUG } from '../src/config/index.js';
import { SqliteStore } from '../src/store/index.js';

describe('sim input parser', () => {
  it('parses nickname, text, [img:...], and [sticker:...] tags', () => {
    const parsed = parseSimInputLine(
      '小明: 看看这只猫 [img:./assets/cat.png] [sticker:./assets/haha.gif] 太逗了',
    );
    expect(parsed).toEqual({
      nickname: '小明',
      segments: [
        { type: 'text', text: '看看这只猫' },
        { type: 'image', file: './assets/cat.png', localPath: './assets/cat.png' },
        {
          type: 'sticker',
          file: './assets/haha.gif',
          localPath: './assets/haha.gif',
          sourceKind: 'local',
        },
        { type: 'text', text: '太逗了' },
      ],
    });

    const windowsPath = parseSimInputLine('小红：发张图 [img:C:\\Users\\demo\\pic.jpg]');
    expect(windowsPath).toEqual({
      nickname: '小红',
      segments: [
        { type: 'text', text: '发张图' },
        {
          type: 'image',
          file: 'C:\\Users\\demo\\pic.jpg',
          localPath: 'C:\\Users\\demo\\pic.jpg',
        },
      ],
    });

    const urlImg = parseSimInputLine('[img:https://example.com/a.png]');
    expect(urlImg).toEqual({
      nickname: '群友',
      segments: [
        { type: 'image', url: 'https://example.com/a.png', file: 'https://example.com/a.png' },
      ],
    });

    expect(parseSimInputLine('   ')).toBeNull();

    // @bot, @机器人, @<botNickname>, [reply:#N], [at:all]
    const mentionAndReply = parseSimInputLine('小明: [reply:#2] @bot 帮我看看', {
      botUserId: 'bot-99',
      botNickname: '阿橘',
      resolveReplyTarget: (raw) => (raw === '#2' ? 'real-msg-2' : undefined),
    });
    expect(mentionAndReply).toEqual({
      nickname: '小明',
      segments: [
        { type: 'reply', messageId: 'real-msg-2' },
        { type: 'at', userId: 'bot-99', name: '阿橘' },
        { type: 'text', text: '帮我看看' },
      ],
    });

    const chineseBotMention = parseSimInputLine('@机器人 晚上吃啥', {
      botUserId: 'bot-99',
      botNickname: '阿橘',
    });
    expect(chineseBotMention).toEqual({
      nickname: '群友',
      segments: [
        { type: 'at', userId: 'bot-99', name: '阿橘' },
        { type: 'text', text: '晚上吃啥' },
      ],
    });

    // Email-like text must not falsely parse as @bot
    const emailParsed = parseSimInputLine('小明: 联系 foo@bot.com 就行', {
      botUserId: 'bot-99',
    });
    expect(emailParsed?.segments).toEqual([{ type: 'text', text: '联系 foo@bot.com 就行' }]);
  });
});

describe('SimAdapter capabilities and interactive messaging', () => {
  it('exposes default capabilities and enforces capability overrides', async () => {
    const outputs: string[] = [];
    const clock = new ManualClock(10_000);
    const defaultAdapter = new SimAdapter({
      clock,
      enableStdin: false,
      output: (line) => outputs.push(line),
    });

    expect(defaultAdapter.platform).toBe('sim');
    expect(defaultAdapter.selfUserId).toBe('sim-bot');
    expect(defaultAdapter.capabilities).toEqual({
      canReadAllMessages: true,
      canSendImage: true,
      canSendSticker: true,
      canFetchHistory: true,
      canPoke: true,
      canReact: true,
      observableEvents: {
        messageCreated: true,
        messageRecalled: true,
        messageUpdated: true,
        groupSendabilityChanged: true,
      },
    });

    const restrictedAdapter = new SimAdapter({
      clock,
      enableStdin: false,
      capabilities: {
        canReadAllMessages: false,
        canSendSticker: false,
        canFetchHistory: false,
        canPoke: false,
        canReact: false,
      },
      output: (line) => outputs.push(line),
    });

    expect(restrictedAdapter.capabilities).toEqual({
      canReadAllMessages: false,
      canSendImage: true,
      canSendSticker: false,
      canFetchHistory: false,
      canPoke: false,
      canReact: false,
      observableEvents: {
        messageCreated: true,
        messageRecalled: true,
        messageUpdated: true,
        groupSendabilityChanged: true,
      },
    });

    await expect(restrictedAdapter.fetchHistory('sim-group-1')).rejects.toThrow(
      'fetchHistory is disabled',
    );
    await expect(restrictedAdapter.poke('sim-group-1', 'u1')).rejects.toThrow('poke is disabled');
    await expect(restrictedAdapter.react('sim-group-1', 'm1', '128')).rejects.toThrow(
      'react is disabled',
    );
  });

  it('handles stdin input, reply output with delay, history, member lookup, poke, and react', async () => {
    const input = new PassThrough();
    const outputs: string[] = [];
    const clock = new ManualClock(50_000);
    const received: ChatMessage[] = [];

    const adapter = new SimAdapter({
      groupId: 'group-demo',
      clock,
      input,
      output: (line) => outputs.push(line),
    });

    const unsub = adapter.onMessage((msg) => {
      received.push(msg);
    });

    await adapter.start();
    input.write('小明: 早上好 [img:./morning.png]\n');
    await clock.flush();
    expect(received).toHaveLength(1);
    expect(received[0]?.timestamp).toBe(50_000);
    expect(received[0]?.sender.nickname).toBe('小明');

    await clock.advanceBy(350);
    const sendResult = await adapter.sendGroupMessage('group-demo', {
      replyTo: received[0]?.messageId,
      segments: [
        { type: 'text', text: '早呀' },
        { type: 'sticker', localPath: './wave.gif', sourceKind: 'local' },
      ],
    });

    expect(sendResult.timestamp).toBe(50_350);
    expect(outputs[0]).toContain('[sim][group-demo][+350ms] Bot:');
    expect(outputs[0]).toContain(`[reply:${received[0]?.messageId}]`);
    expect(outputs[0]).toContain('早呀');
    expect(outputs[0]).toContain('[sticker:./wave.gif]');

    await clock.advanceBy(200);
    await adapter.poke('group-demo', received[0]?.sender.userId ?? '');
    await adapter.react('group-demo', received[0]?.messageId ?? '', '66');
    expect(outputs[1]).toContain('[+200ms] * Bot 戳了戳 小明');
    expect(outputs[2]).toContain('[+0ms] * Bot 对消息');

    const history = await adapter.fetchHistory('group-demo', { limit: 10 });
    expect(history).toHaveLength(2);
    expect(history[0]?.isSelf).toBe(false);
    expect(history[1]?.isSelf).toBe(true);

    const beforeBot = await adapter.fetchHistory('group-demo', {
      beforeMessageId: sendResult.messageId,
    });
    expect(beforeBot).toHaveLength(1);

    const member = await adapter.getMemberInfo('group-demo', received[0]?.sender.userId ?? '');
    expect(member?.nickname).toBe('小明');

    unsub();
    input.end();
    await adapter.waitForInputClose();
    await adapter.stop();
  });

  it('resolves @bot and [reply:#N] markers in pushInputLine against group history', async () => {
    const clock = new ManualClock(60_000);
    const received: ChatMessage[] = [];
    const adapter = new SimAdapter({
      groupId: 'group-mention',
      botNickname: '阿橘',
      clock,
      enableStdin: false,
      output: () => undefined,
    });
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    await adapter.start();
    await adapter.pushInputLine('小明: 第一条消息');
    await adapter.pushInputLine('小红: [reply:#1] @bot 帮我看看');

    expect(received).toHaveLength(2);
    expect(received[1]?.replyToMessageId).toBe(received[0]?.messageId);
    expect(received[1]?.segments).toContainEqual({
      type: 'at',
      userId: adapter.selfUserId,
      name: '阿橘',
    });
    await adapter.stop();
  });
});

describe('SimAdapter JSONL script replay with ManualClock', () => {
  it('replays messages in exact order and virtual timestamps without real sleep', async () => {
    const clock = new ManualClock(1_000_000);
    const outputs: string[] = [];
    const adapter = new SimAdapter({
      groupId: 'sim-test',
      clock,
      enableStdin: false,
      defaultIntervalMs: 500,
      output: (line) => outputs.push(line),
    });

    const received: ChatMessage[] = [];
    adapter.onMessage((msg) => {
      received.push(msg);
    });

    const entries: SimScriptEntry[] = [
      { nickname: '小明', text: '第一条' },
      { nickname: '小红', text: '第二条 [img:./b.png]' },
      { nickname: '小华', text: '第三条 [sticker:./c.gif]', delayMs: 1200 },
    ];

    await adapter.start();
    const replayPromise = adapter.replayScript(entries);
    await clock.flush();

    expect(received).toHaveLength(1);
    expect(received[0]?.timestamp).toBe(1_000_000);
    expect(received[0]?.sender.nickname).toBe('小明');

    await clock.advanceBy(499);
    expect(received).toHaveLength(1);

    await clock.advanceBy(1);
    expect(received).toHaveLength(2);
    expect(received[1]?.timestamp).toBe(1_000_500);
    expect(received[1]?.sender.nickname).toBe('小红');
    expect(received[1]?.segments[1]).toMatchObject({ type: 'image', localPath: './b.png' });

    await clock.advanceBy(1199);
    expect(received).toHaveLength(2);

    await clock.advanceBy(1);
    expect(received).toHaveLength(3);
    expect(received[2]?.timestamp).toBe(1_001_700);
    expect(received[2]?.sender.nickname).toBe('小华');
    expect(received[2]?.segments[1]).toMatchObject({ type: 'sticker', localPath: './c.gif' });

    await replayPromise;
    expect(clock.sleepHistory).toEqual([500, 1200]);
    await adapter.stop();
  });

  it('replays JSONL file end-to-end through PlatformAdapter with demo responder and aborts cleanly on stop', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-sim-`));
    try {
      const scriptPath = path.join(tmpDir, 'script.jsonl');
      writeFileSync(
        scriptPath,
        [
          '{"nickname":"小明","text":"大家好"}',
          '{"nickname":"小红","text":"看图 [img:./cat.png]","delayMs":400}',
          '{"nickname":"小华","text":"[sticker:./laugh.gif]","delayMs":800}',
        ].join('\n'),
        'utf8',
      );

      const clock = new ManualClock(2_000_000);
      const outputs: string[] = [];
      const adapter = new SimAdapter({
        groupId: 'e2e-group',
        clock,
        scriptPath,
        defaultIntervalMs: 300,
        output: (line) => outputs.push(line),
      });

      const coreView: PlatformAdapter = adapter;
      const unsub = attachDemoBot(coreView, { clock, replyDelayMs: 150 });

      await coreView.start();
      await clock.runAll();
      await adapter.waitForReplay();

      expect(outputs).toHaveLength(3);
      expect(outputs[0]).toContain('[sim][e2e-group][+150ms] Bot:');
      expect(outputs[0]).toContain('小明');
      expect(outputs[1]).toContain('含 1 张图片');
      expect(outputs[2]).toContain('含 1 个表情包');

      unsub();
      await coreView.stop();

      // Verify aborting mid-replay stops promptly without hanging
      const abortClock = new ManualClock(3_000_000);
      const abortAdapter = new SimAdapter({
        clock: abortClock,
        scriptPath,
        defaultIntervalMs: 5000,
        output: () => {},
      });
      const seenAfterAbort: ChatMessage[] = [];
      abortAdapter.onMessage((msg) => {
        seenAfterAbort.push(msg);
      });
      await abortAdapter.start();
      await abortClock.flush();
      expect(seenAfterAbort).toHaveLength(1);
      await abortAdapter.stop();
      expect(abortClock.pendingCount).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports line-numbered validation errors for malformed JSONL scripts', () => {
    expect(() => parseJsonlScript('{"nickname":"ok","text":"hi"}\n{bad json')).toThrow(
      'Invalid JSON at script line 2',
    );
    expect(() => parseJsonlScript('{"nickname":"only-name"}')).toThrow(
      'Invalid JSONL script line 1: must provide "text" or non-empty "segments"',
    );
  });

  it('guards parallel start(), stop() during script loading, and merges external replay AbortSignal', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-sim-life-`));
    try {
      const scriptPath = path.join(tmpDir, 'script.jsonl');
      writeFileSync(scriptPath, '{"text":"first"}\n{"text":"second","delayMs":1000}\n', 'utf8');

      // 1) Parallel start(): second start rejects, and stop() clears all timers
      const clock1 = new ManualClock();
      const adapter1 = new SimAdapter({ scriptPath, clock: clock1, output: () => {} });
      let seen1 = 0;
      adapter1.onMessage(() => {
        seen1 += 1;
      });
      const results = await Promise.allSettled([adapter1.start(), adapter1.start()]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);

      await adapter1.stop();
      expect(clock1.pendingCount).toBe(0);
      const countAtStop = seen1;
      await clock1.runAll();
      expect(seen1).toBe(countAtStop);

      // 2) stop() called while start() is reading script file prevents replay from launching
      const clock2 = new ManualClock();
      const adapter2 = new SimAdapter({ scriptPath, clock: clock2, output: () => {} });
      let seen2 = 0;
      adapter2.onMessage(() => {
        seen2 += 1;
      });
      const starting = adapter2.start();
      await adapter2.stop();
      await starting;
      await clock2.runAll();
      expect(seen2).toBe(0);

      // 3) External signal passed to replayScript is merged with adapter stop signal
      const clock3 = new ManualClock();
      const adapter3 = new SimAdapter({ clock: clock3, enableStdin: false, output: () => {} });
      await adapter3.start();
      const external = new AbortController();
      const replay = adapter3.replayScript([{ text: 'late', delayMs: 100 }], {
        signal: external.signal,
      });
      await adapter3.stop();
      expect(clock3.pendingCount).toBe(0);
      await clock3.runAll();
      await replay;
      expect(await adapter3.fetchHistory('sim-group-1')).toHaveLength(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cancels demo bot reply timer immediately on stop() and forwards stdin errors to onError', async () => {
    // 1) Demo responder timer cancellation on stop()
    const clock = new ManualClock();
    const outputs: string[] = [];
    const adapter = new SimAdapter({
      scriptEntries: [{ text: 'one' }],
      clock,
      output: (line) => outputs.push(line),
    });
    attachDemoBot(adapter, { clock, replyDelayMs: 60_000 });
    await adapter.start();
    await adapter.stop();
    expect(clock.pendingCount).toBe(0);
    await clock.runAll();
    expect(outputs).toHaveLength(0);

    // 2) Stdin stream errors route through onError instead of throwing uncaught
    const input = new PassThrough();
    const errors: unknown[] = [];
    const stdinAdapter = new SimAdapter({
      input,
      onError: (err) => errors.push(err),
      output: () => {},
    });
    await stdinAdapter.start();
    input.emit('error', new Error('stdin read error'));
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('stdin read error');
    await stdinAdapter.stop();
  });

  it('never collides auto-generated message IDs with explicit script message IDs', async () => {
    const adapter = new SimAdapter({
      scriptEntries: [{ messageId: 'sim-msg-1', text: 'one' }],
      output: () => {},
    });
    await adapter.start();
    await adapter.waitForReplay();
    await adapter.sendGroupMessage('sim-group-1', {
      replyTo: 'sim-msg-1',
      segments: [{ type: 'text', text: 'two' }],
    });

    const history = await adapter.fetchHistory('sim-group-1');
    expect(history).toHaveLength(2);
    expect(new Set(history.map((m) => m.messageId)).size).toBe(2);

    const store = new SqliteStore({ path: ':memory:' });
    try {
      for (const message of history) {
        expect(await store.insertMessage(message)).toEqual({
          inserted: true,
          status: 'inserted',
        });
      }
    } finally {
      await store.close();
      await adapter.stop();
    }
  });
});

describe('SimAdapter M1-0 lifecycle events, 3-state send outcomes, and sendPolicy', () => {
  it('replays recall, edit, sendability, duplicate push, self echo, and backfill scripts while syncing SqliteStore', async () => {
    const clock = new ManualClock(10_000);
    const lines = [
      JSON.stringify({
        event: 'message.created',
        messageId: 'hist-1',
        nickname: '老群友',
        text: '这是重连历史回放消息',
        isHistoryBackfill: true,
        timestamp: 9_000,
      }),
      JSON.stringify({
        event: 'message.created',
        messageId: 'live-1',
        userId: 'u-alice',
        nickname: 'Alice',
        text: '初始发言内容',
        delayMs: 100,
      }),
      JSON.stringify({
        event: 'message.updated',
        messageId: 'live-1',
        text: '修订后的发言内容',
        revision: 2,
        delayMs: 100,
      }),
      JSON.stringify({
        event: 'message.created',
        messageId: 'echo-1',
        isSelf: true,
        text: '机器人自己的多端回显',
        delayMs: 100,
      }),
      JSON.stringify({
        event: 'message.recalled',
        messageId: 'live-1',
        operatorId: 'u-alice',
        delayMs: 100,
      }),
      // Late duplicate push of recalled message must not resurrect tombstone in store or history
      JSON.stringify({
        event: 'message.created',
        messageId: 'live-1',
        userId: 'u-alice',
        nickname: 'Alice',
        text: '初始发言内容',
        delayMs: 50,
      }),
      JSON.stringify({
        event: 'group.sendabilityChanged',
        status: 'muted',
        reason: 'admin muted bot',
        mutedUntil: 20_000,
        delayMs: 50,
      }),
      JSON.stringify({
        event: 'group.sendabilityChanged',
        status: 'sendable',
        delayMs: 50,
      }),
    ].join('\n');

    const parsedEntries = parseJsonlScript(lines);
    const adapter = new SimAdapter({
      groupId: 'sim-g-events',
      botUserId: 'bot-custom-id',
      botNickname: 'iR1sBot',
      clock,
      enableStdin: false,
      defaultIntervalMs: 0,
      output: () => {},
    });
    expect(adapter.selfUserId).toBe('bot-custom-id');

    const store = await SqliteStore.open({ path: ':memory:' });
    const events: AdapterEvent[] = [];
    const onlyCreatedIds: string[] = [];

    const unsubEvents = adapter.onEvent(async (event) => {
      events.push(event);
      switch (event.type) {
        case 'message.created':
          await store.insertMessage(event.message);
          break;
        case 'message.updated':
          await store.updateMessage({
            platform: event.platform,
            groupId: event.groupId,
            messageId: event.messageId,
            segments: event.segments,
            revision: event.revision,
          });
          break;
        case 'message.recalled':
          await store.recallMessage({
            platform: event.platform,
            groupId: event.groupId,
            messageId: event.messageId,
            ...(event.operatorId !== undefined ? { operatorId: event.operatorId } : {}),
            recalledAt: event.timestamp,
          });
          break;
        case 'group.sendabilityChanged':
          break;
      }
    });
    const unsubCreated = adapter.onMessage((msg) => {
      onlyCreatedIds.push(msg.messageId);
    });

    await adapter.start();
    try {
      const replayPromise = adapter.replayScript(parsedEntries);
      await clock.runAll();
      await replayPromise;

      expect(events.map((e) => e.type)).toEqual([
        'message.created',
        'message.created',
        'message.updated',
        'message.created',
        'message.recalled',
        'message.created',
        'group.sendabilityChanged',
        'group.sendabilityChanged',
      ]);
      expect(onlyCreatedIds).toEqual(['hist-1', 'live-1', 'echo-1', 'live-1']);

      const backfillEvent = events[0];
      expect(backfillEvent?.type).toBe('message.created');
      if (backfillEvent?.type === 'message.created') {
        expect(backfillEvent.message.isHistoryBackfill).toBe(true);
      }

      const echoEvent = events[3];
      expect(echoEvent?.type).toBe('message.created');
      if (echoEvent?.type === 'message.created') {
        expect(echoEvent.message.isSelf).toBe(true);
        expect(echoEvent.message.sender.userId).toBe('bot-custom-id');
      }

      // Both in-memory history and SqliteStore preserve tombstone without resurrection
      const storedLive = await store.getMessage({
        platform: 'sim',
        groupId: 'sim-g-events',
        messageId: 'live-1',
      });
      expect(storedLive?.recalled).toBe(true);
      expect(storedLive?.segments).toEqual([]);
      expect(storedLive?.recalledBy).toBe('u-alice');

      const history = await adapter.fetchHistory('sim-g-events');
      expect(history.map((m) => m.messageId)).toEqual(['hist-1', 'live-1', 'echo-1']);
      const historyLive = history.find((m) => m.messageId === 'live-1');
      expect(historyLive?.recalled).toBe(true);
      expect(historyLive?.segments).toEqual([]);

      // Group sendability ended in 'sendable', so sending succeeds with confirmed status
      const sent = await adapter.sendGroupMessage('sim-g-events', {
        segments: [{ type: 'text', text: '恢复发言' }],
      });
      expect(sent.status).toBe('confirmed');
      expect(sent.messageId).toMatch(/^sim-auto-/);

      // Transition to muted then removed blocks sending with RejectedError
      await adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'sim-g-events',
        status: 'muted',
        reason: 'muted by admin',
        timestamp: clock.now(),
      });
      await expect(
        adapter.sendGroupMessage('sim-g-events', {
          segments: [{ type: 'text', text: '禁言中尝试' }],
        }),
      ).rejects.toMatchObject({
        name: 'RejectedError',
        outcome: 'rejected',
        reason: 'muted',
        retryable: false,
      });

      await adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'sim-g-events',
        status: 'removed',
        timestamp: clock.now(),
      });
      await expect(
        adapter.sendGroupMessage('sim-g-events', {
          segments: [{ type: 'text', text: '退群后尝试' }],
        }),
      ).rejects.toMatchObject({
        name: 'RejectedError',
        outcome: 'rejected',
        reason: 'removed',
        retryable: false,
      });
    } finally {
      unsubEvents();
      unsubCreated();
      await store.close();
      await adapter.stop();
    }
  });

  it('filters observableEvents according to capabilities and surfaces 3-state send errors', async () => {
    const clock = new ManualClock(20_000);
    const adapter = new SimAdapter({
      groupId: 'g-cap',
      clock,
      enableStdin: false,
      capabilities: {
        observableEvents: {
          messageRecalled: false,
          groupSendabilityChanged: false,
        },
      },
      output: () => {},
    });

    const receivedTypes: string[] = [];
    adapter.onEvent((event) => {
      receivedTypes.push(event.type);
    });

    await adapter.start();
    try {
      await adapter.pushInputLine('小明: 你好');
      await adapter.emitEvent({
        type: 'message.recalled',
        platform: 'sim',
        groupId: 'g-cap',
        messageId: 'sim-auto-1',
        timestamp: clock.now(),
      });
      await adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'g-cap',
        status: 'muted',
        timestamp: clock.now(),
      });
      expect(receivedTypes).toEqual(['message.created']);
      // Ignored sendabilityChanged did not mute the group
      expect(adapter.getGroupSendability('g-cap')).toBe('sendable');

      adapter.queueSendOutcome(
        new RejectedError({
          reason: 'rate_limited',
          retryable: true,
          retryAfterMs: 3000,
        }),
      );
      adapter.queueSendOutcome(
        new UnknownOutcomeError({
          reason: 'socket_timeout',
        }),
      );
      adapter.queueSendOutcome('confirm');

      let firstErr: unknown;
      try {
        await adapter.sendGroupMessage('g-cap', { segments: [{ type: 'text', text: '1' }] });
      } catch (error) {
        firstErr = error;
      }
      expect(firstErr).toBeInstanceOf(RejectedError);
      if (firstErr instanceof RejectedError) {
        expect(firstErr.outcome).toBe('rejected');
        expect(firstErr.reason).toBe('rate_limited');
        expect(firstErr.retryable).toBe(true);
        expect(firstErr.retryAfterMs).toBe(3000);
      }

      let secondErr: unknown;
      try {
        await adapter.sendGroupMessage('g-cap', { segments: [{ type: 'text', text: '2' }] });
      } catch (error) {
        secondErr = error;
      }
      expect(secondErr).toBeInstanceOf(UnknownOutcomeError);
      if (secondErr instanceof UnknownOutcomeError) {
        expect(secondErr.outcome).toBe('unknown');
        expect(secondErr.reason).toBe('socket_timeout');
      }

      const confirmed = await adapter.sendGroupMessage('g-cap', {
        segments: [{ type: 'text', text: '3' }],
      });
      expect(confirmed.status).toBe('confirmed');
    } finally {
      await adapter.stop();
    }
  });

  it('enforces passive-only sendPolicy separately from UI replyTo and handles token expiry/use limits', async () => {
    const clock = new ManualClock(1_000);
    const outputs: string[] = [];
    const adapter = new SimAdapter({
      groupId: 'g-qq',
      clock,
      enableStdin: false,
      sendPolicy: {
        mode: 'passive-only',
        passiveToken: {
          token: 'passive-tok-1',
          expiresAt: 6_000,
          remainingUses: 1,
        },
      },
      output: (line) => outputs.push(line),
    });

    await adapter.start();
    try {
      expect(adapter.getSendPolicy('g-qq')).toEqual({
        mode: 'passive-only',
        passiveToken: {
          token: 'passive-tok-1',
          expiresAt: 6_000,
          remainingUses: 1,
        },
      });

      // UI replyTo alone does NOT authorize sending in passive-only mode
      await expect(
        adapter.sendGroupMessage('g-qq', {
          replyTo: 'msg-ui-1',
          segments: [{ type: 'text', text: '没有 passiveToken' }],
        }),
      ).rejects.toMatchObject({
        name: 'RejectedError',
        reason: 'invalid_passive_token',
        retryable: false,
      });

      // Valid passiveToken without UI replyTo succeeds and does NOT inject a reply quote segment
      const ok = await adapter.sendGroupMessage('g-qq', {
        passiveToken: 'passive-tok-1',
        idempotencyKey: 'idem-1',
        segments: [{ type: 'text', text: '合法被动回复' }],
      });
      expect(ok.status).toBe('confirmed');
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).toContain('合法被动回复');
      const sentRecord = (await adapter.fetchHistory('g-qq')).find(
        (m) => m.messageId === ok.messageId,
      );
      expect(sentRecord?.segments).toEqual([{ type: 'text', text: '合法被动回复' }]);
      expect(sentRecord?.replyToMessageId).toBeUndefined();

      // Remaining uses exhausted -> second send with same token is rejected
      await expect(
        adapter.sendGroupMessage('g-qq', {
          passiveToken: 'passive-tok-1',
          segments: [{ type: 'text', text: '超次数' }],
        }),
      ).rejects.toMatchObject({
        name: 'RejectedError',
        reason: 'invalid_passive_token',
      });

      // Fresh token rejected once clock reaches expiresAt
      adapter.setSendPolicy('g-qq', {
        mode: 'passive-only',
        passiveToken: {
          token: 'passive-tok-2',
          expiresAt: 5_000,
        },
      });
      await clock.advanceBy(4_500);
      await expect(
        adapter.sendGroupMessage('g-qq', {
          passiveToken: 'passive-tok-2',
          segments: [{ type: 'text', text: '已过期' }],
        }),
      ).rejects.toMatchObject({
        name: 'RejectedError',
        reason: 'invalid_passive_token',
      });
    } finally {
      await adapter.stop();
    }
  });

  it('b41.25 regressions: out-of-order recall/edit convergence, reply sync, demo deduplication, passive rotation, UnknownOutcome mapping, and revision validation', async () => {
    const clock = new ManualClock(1_000);

    // 1) Out-of-order recall/edit + backfill higher revision + reply segment update in SimAdapter
    const simOrdered = new SimAdapter({
      groupId: 'g-ord',
      clock,
      enableStdin: false,
      output: () => {},
    });
    const simReordered = new SimAdapter({
      groupId: 'g-ord',
      clock,
      enableStdin: false,
      output: () => {},
    });
    await simOrdered.start();
    await simReordered.start();
    try {
      await simOrdered.replayScript([
        {
          messageId: 'r',
          userId: 'u1',
          nickname: '甲',
          text: '原撤回内容',
          timestamp: 100,
          delayMs: 0,
        },
        { event: 'message.recalled', messageId: 'r', operatorId: 'u1', timestamp: 200, delayMs: 0 },
        {
          messageId: 'e',
          userId: 'u1',
          nickname: '甲',
          replyToMessageId: 'old-target',
          segments: [
            { type: 'reply', messageId: 'old-target' },
            { type: 'text', text: '原文' },
          ],
          timestamp: 100,
          delayMs: 0,
        },
        {
          event: 'message.updated',
          messageId: 'e',
          revision: 3,
          segments: [
            { type: 'reply', messageId: 'new-target' },
            { type: 'text', text: '新版' },
          ],
          timestamp: 150,
          delayMs: 0,
        },
      ]);

      await simReordered.replayScript([
        { event: 'message.recalled', messageId: 'r', operatorId: 'u1', timestamp: 200, delayMs: 0 },
        {
          messageId: 'r',
          userId: 'u1',
          nickname: '甲',
          text: '原撤回内容',
          timestamp: 100,
          delayMs: 0,
        },
        {
          messageId: 'r',
          userId: 'u1',
          nickname: '甲',
          text: '重复推送',
          timestamp: 100,
          delayMs: 0,
        },
        {
          event: 'message.updated',
          messageId: 'e',
          revision: 3,
          segments: [
            { type: 'reply', messageId: 'new-target' },
            { type: 'text', text: '新版' },
          ],
          timestamp: 150,
          delayMs: 0,
        },
        {
          messageId: 'e',
          userId: 'u1',
          nickname: '甲',
          replyToMessageId: 'old-target',
          segments: [
            { type: 'reply', messageId: 'old-target' },
            { type: 'text', text: '原文' },
          ],
          timestamp: 100,
          delayMs: 0,
        },
      ]);

      const histOrdered = await simOrdered.fetchHistory('g-ord');
      const histReordered = await simReordered.fetchHistory('g-ord');
      expect(histReordered).toEqual(histOrdered);
      expect(histReordered.find((m) => m.messageId === 'e')?.replyToMessageId).toBe('new-target');

      // Backfill snapshot with higher revision updates history
      await simOrdered.replayScript([
        { messageId: 'bf', text: '旧', delayMs: 0 },
        { messageId: 'bf', text: '高修订快照', revision: 4, isHistoryBackfill: true, delayMs: 0 },
      ]);
      const bfHist = (await simOrdered.fetchHistory('g-ord')).find((m) => m.messageId === 'bf');
      expect(bfHist?.revision).toBe(4);
      expect(bfHist?.segments).toEqual([{ type: 'text', text: '高修订快照' }]);
    } finally {
      await simOrdered.stop();
      await simReordered.stop();
    }

    // 2) attachDemoBot ignores backfill, self echo, and duplicate pushes using Store admission
    const demoOutputs: string[] = [];
    const demoSim = new SimAdapter({
      groupId: 'g-demo',
      enableStdin: false,
      output: (line) => demoOutputs.push(line),
    });
    const unsubDemo = attachDemoBot(demoSim, { replyDelayMs: 0 });
    await demoSim.start();
    try {
      await demoSim.replayScript([
        { messageId: 'h', text: '历史补拉', isHistoryBackfill: true, delayMs: 0 },
        { messageId: 'echo', text: '回显', isSelf: true, delayMs: 0 },
        { messageId: 'm', text: '同一条实时消息', delayMs: 0 },
        { messageId: 'm', text: '同一条实时消息', delayMs: 0 },
      ]);
      expect(demoOutputs).toHaveLength(1);
      expect(demoOutputs[0]).toContain('同一条实时消息');
    } finally {
      unsubDemo();
      await demoSim.stop();
    }

    // 3) Passive credential is not consumed on rejected retryable send, and dynamic callback rotates cleanly
    let activeToken = 'first';
    const passiveSim = new SimAdapter({
      groupId: 'g-passive',
      clock,
      enableStdin: false,
      output: () => {},
      sendPolicy: () => ({
        mode: 'passive-only',
        passiveToken: { token: activeToken, expiresAt: clock.now() + 1000, remainingUses: 1 },
      }),
    });
    await passiveSim.start();
    try {
      passiveSim.queueSendOutcome(new RejectedError({ reason: 'rate_limited', retryable: true }));
      await expect(
        passiveSim.sendGroupMessage('g-passive', {
          passiveToken: 'first',
          segments: [{ type: 'text', text: 'retry' }],
        }),
      ).rejects.toMatchObject({ reason: 'rate_limited', retryable: true });
      // Remaining use was NOT burned on failed send
      expect(passiveSim.getSendPolicy('g-passive').passiveToken?.remainingUses).toBe(1);

      // Retry succeeds with 'first'
      const confirmed1 = await passiveSim.sendGroupMessage('g-passive', {
        passiveToken: 'first',
        segments: [{ type: 'text', text: 'retry' }],
      });
      expect(confirmed1.status).toBe('confirmed');
      expect(passiveSim.getSendPolicy('g-passive').passiveToken?.remainingUses).toBe(0);

      // Callback rotates to 'second' -> must NOT stay stuck on 'first'
      activeToken = 'second';
      expect(passiveSim.getSendPolicy('g-passive').passiveToken?.token).toBe('second');
      expect(passiveSim.getSendPolicy('g-passive').passiveToken?.remainingUses).toBe(1);
      const confirmed2 = await passiveSim.sendGroupMessage('g-passive', {
        passiveToken: 'second',
        segments: [{ type: 'text', text: 'rotated' }],
      });
      expect(confirmed2.status).toBe('confirmed');
    } finally {
      await passiveSim.stop();
    }

    // 4) Unclassified output/hook error maps to UnknownOutcomeError and keeps history consistent when written
    const errOutput: string[] = [];
    const errSim = new SimAdapter({
      groupId: 'g-err',
      enableStdin: false,
      output: (line) => {
        errOutput.push(line);
        throw new Error('输出回调失败');
      },
    });
    await errSim.start();
    try {
      await expect(
        errSim.sendGroupMessage('g-err', { segments: [{ type: 'text', text: '发出内容' }] }),
      ).rejects.toBeInstanceOf(UnknownOutcomeError);
      expect(errOutput).toHaveLength(1);
      const errHist = await errSim.fetchHistory('g-err');
      expect(errHist).toHaveLength(1);
      expect(errHist[0]?.segments).toEqual([{ type: 'text', text: '发出内容' }]);
    } finally {
      await errSim.stop();
    }

    // 5) JSONL rejects invalid revision on message.created consistently with isChatMessage
    expect(() => parseJsonlScript('{"messageId":"m","text":"消息","revision":0}')).toThrow(
      'revision',
    );
    expect(() =>
      parseJsonlScript(`{"messageId":"m","text":"消息","revision":${Number.MAX_SAFE_INTEGER + 1}}`),
    ).toThrow('revision');
  });

  it('b41.32 regression: parses [uid:id] explicit userId, uses sim-nick: prefix for derived IDs, and prevents body spoofing', async () => {
    const explicit = parseSimInputLine('[uid:alice-1] 小明: /usage');
    expect(explicit).toEqual({
      userId: 'alice-1',
      nickname: '小明',
      segments: [{ type: 'text', text: '/usage' }],
    });

    const explicitNoNick = parseSimInputLine('[uid:alice-2] /mute');
    expect(explicitNoNick).toEqual({
      userId: 'alice-2',
      nickname: '群友',
      segments: [{ type: 'text', text: '/mute' }],
    });

    const spoofAttempt = parseSimInputLine('路人: [uid:alice-1] /mute');
    expect(spoofAttempt?.userId).toBeUndefined();
    expect(spoofAttempt?.nickname).toBe('路人');

    const adapter = new SimAdapter({ groupId: 'g1', enableStdin: false, output: () => undefined });
    await adapter.start();
    try {
      const mAdminNick = await adapter.pushInputLine('ADMIN: /usage');
      expect(mAdminNick?.sender.userId).toBe('sim-nick:admin');

      const mPunctNick = await adapter.pushInputLine(' Admin! : /usage');
      expect(mPunctNick?.sender.userId).toBe('sim-nick:admin');

      const mExplicit = await adapter.pushInputLine('[uid:sim-admin-1] 管理员: /usage');
      expect(mExplicit?.sender.userId).toBe('sim-admin-1');
      expect(mExplicit?.sender.nickname).toBe('管理员');
    } finally {
      await adapter.stop();
    }
  });

  it('b41.100: isolates auto IDs per instance with the same fixed clock while keeping explicit IDs and anti-collision', async () => {
    const clock = new ManualClock(1_000);
    const outputsA: string[] = [];
    const adapterA = new SimAdapter({
      groupId: 'g-uuid',
      showMessageIndex: true,
      clock,
      enableStdin: false,
      output: (line) => outputsA.push(line),
    });
    const adapterB = new SimAdapter({
      groupId: 'g-uuid',
      clock,
      enableStdin: false,
      output: () => undefined,
    });
    const prefixOf = (id: string): string => id.slice(0, id.lastIndexOf('-'));
    await adapterA.start();
    await adapterB.start();
    try {
      const firstA = await adapterA.pushInputLine('[uid:u1] 甲: 自动');
      await adapterA.replayScript([
        { text: '剧本', delayMs: 0 },
        { messageId: 'explicit-1', text: '显式', delayMs: 0 },
      ]);
      const outA = await adapterA.sendGroupMessage('g-uuid', {
        replyTo: 'explicit-1',
        segments: [{ type: 'text', text: '出站' }],
      });
      expect(firstA?.messageId).toMatch(/^sim-auto-.+-1$/);
      expect(outA.messageId).toBe(`${prefixOf(firstA!.messageId)}-3`);
      expect(outputsA[0]).toContain('[#4]');
      expect(outputsA[0]).toContain('[reply:explicit-1]');

      const firstB = await adapterB.pushInputLine('[uid:u1] 甲: B');
      const prefixB = prefixOf(firstB!.messageId);
      expect(prefixB).not.toBe(prefixOf(firstA!.messageId));
      await adapterB.replayScript([{ messageId: `${prefixB}-2`, text: '防撞', delayMs: 0 }]);
      const outB = await adapterB.sendGroupMessage('g-uuid', {
        segments: [{ type: 'text', text: '出站B' }],
      });
      expect(outB.messageId).toBe(`${prefixB}-3`);
    } finally {
      await adapterA.stop();
      await adapterB.stop();
    }
  });

  it('b41.104: keeps sim outbound @ and interaction:true behavior unaffected', async () => {
    const outputs: string[] = [];
    const adapter = new SimAdapter({
      groupId: 'sim-g-104',
      enableStdin: false,
      output: (line) => outputs.push(line),
    });
    await adapter.start();
    try {
      await adapter.pushInputLine('[uid:u-helper] 游戏助手: 在');
      const res = await adapter.sendGroupMessage('sim-g-104', {
        interaction: true,
        segments: [
          { type: 'at', userId: 'u-helper', name: '游戏助手' },
          { type: 'text', text: '签到' },
        ],
      });
      expect(res.status).toBe('confirmed');
      expect(outputs[0]).toContain('@游戏助手 签到');
      expect(outputs[0]).not.toContain('qqbot-at-user');
    } finally {
      await adapter.stop();
    }
  });

  it('b41.108.1: resolves dynamic botNickname and extraBotMentions with a pre-parse refresh hook', async () => {
    const clock = new ManualClock(1_000);
    const outputs: string[] = [];
    const events: AdapterEvent[] = [];
    let nickname = '阿橘';
    let extraMentions: readonly string[] = ['旧别名'];
    let pendingIdentity: { nickname: string; extraMentions: readonly string[] } | undefined;
    let refreshCalls = 0;
    const adapter = new SimAdapter({
      groupId: 'g-dyn',
      clock,
      enableStdin: false,
      botNickname: () => nickname,
      extraBotMentions: () => extraMentions,
      refreshBotIdentity: () => {
        refreshCalls += 1;
        if (pendingIdentity !== undefined) {
          nickname = pendingIdentity.nickname;
          extraMentions = pendingIdentity.extraMentions;
          pendingIdentity = undefined;
        }
        return Promise.resolve();
      },
      output: (line) => outputs.push(line),
    });
    adapter.onEvent((event) => {
      events.push(event);
    });

    await adapter.start();
    try {
      const first = await adapter.pushInputLine('@阿橘 你好');
      expect(refreshCalls).toBe(1);
      expect(first?.segments).toEqual([
        { type: 'at', userId: adapter.selfUserId, name: '阿橘' },
        { type: 'text', text: '你好' },
      ]);

      expect(await adapter.pushInputLine('')).toBeNull();
      expect(await adapter.pushInputLine('   \r\n')).toBeNull();
      expect(refreshCalls).toBe(1);

      pendingIdentity = { nickname: '小满', extraMentions: ['新别名'] };
      const second = await adapter.pushInputLine('@新别名 第二句');
      expect(refreshCalls).toBe(2);
      expect(adapter.selfDisplayName).toBe('小满');
      expect(second?.segments).toEqual([
        { type: 'at', userId: adapter.selfUserId, name: '小满' },
        { type: 'text', text: '第二句' },
      ]);
      expect((await adapter.getMemberInfo('g-dyn', adapter.selfUserId))?.nickname).toBe('小满');

      const sent = await adapter.sendGroupMessage('g-dyn', {
        segments: [{ type: 'text', text: '收到' }],
      });
      expect(sent.status).toBe('confirmed');
      expect(outputs[outputs.length - 1]).toContain('小满: 收到');
      const history = await adapter.fetchHistory('g-dyn');
      const sentMessage = history.find((message) => message.messageId === sent.messageId);
      expect(sentMessage?.sender.nickname).toBe('小满');

      const stale = await adapter.pushInputLine('@阿橘 旧名');
      expect(stale?.segments).toEqual([{ type: 'text', text: '@阿橘 旧名' }]);

      pendingIdentity = { nickname: '阿青', extraMentions: ['竹名'] };
      await adapter.replayScript([
        { nickname: '甲', userId: 'u-1', text: '@竹名 剧本', delayMs: 0 },
      ]);
      expect(refreshCalls).toBe(4);
      const created = events.find(
        (event) => event.type === 'message.created' && event.message.sender.userId === 'u-1',
      );
      expect(created?.type).toBe('message.created');
      if (created?.type === 'message.created') {
        expect(created.message.segments).toEqual([
          { type: 'at', userId: adapter.selfUserId, name: '阿青' },
          { type: 'text', text: '剧本' },
        ]);
      }
    } finally {
      await adapter.stop();
    }
  });
});
