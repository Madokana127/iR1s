import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  DEFAULT_EVENT_REPLIES_PER_EVENT,
  DEFAULT_EVENT_TOKEN_TTL_MS,
  DEFAULT_PASSIVE_REPLIES_PER_MSG,
  DEFAULT_PASSIVE_TOKEN_TTL_MS,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_RESUME,
  QqbotAdapter,
  QqbotMsgIdxMap,
  QqbotPassiveTokenPool,
  isQqbotPlatformStickerHint,
  normalizeQqbotGroupMessageEvent,
  parseQqbotContentTags,
  parseQqbotTimestampMs,
  sanitizeAttachmentFilename,
} from '../src/adapters/qqbot/index.js';
import { parseQqbotTimestampDetailed } from '../src/adapters/qqbot/inbound.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { APP_SLUG, DEFAULT_QQBOT_CONFIG, loadConfig } from '../src/config/index.js';
import { RejectedError, type AdapterEvent } from '../src/core/adapter.js';
import { detectAddressingSync } from '../src/core/addressing.js';

type FakeInboundEnvHooks = {
  onWsConnection?: (ws: import('ws').WebSocket, connIdx: number) => void;
  onWsMessage?: (
    ws: import('ws').WebSocket,
    op: number,
    connIdx: number,
    parsed: Record<string, unknown>,
  ) => boolean | void;
  onHttpPostMessage?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    urlPath: string,
    bodyStr: string,
  ) => boolean;
  accessToken?: string;
};

let sharedInboundEnvPromise: Promise<{
  reset: (hooks?: FakeInboundEnvHooks) => {
    apiBaseUrl: string;
    httpCalls: Array<{ method: string; path: string }>;
    wsClients: import('ws').WebSocket[];
    wssClients: Set<import('ws').WebSocket>;
    pushDispatch: (t: string, d: unknown, s: number) => void;
    close: () => Promise<void>;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedFakeQqbotEnv() {
  const httpCalls: Array<{ method: string; path: string }> = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const wssAddr = wss.address();
  if (wssAddr === null || typeof wssAddr === 'string') {
    throw new Error('Unexpected wss addr');
  }
  const wsUrl = `ws://127.0.0.1:${wssAddr.port}/websocket`;

  const clients: import('ws').WebSocket[] = [];
  let connIdx = 0;
  let currentHooks: FakeInboundEnvHooks | undefined;

  wss.on('connection', (ws) => {
    clients.push(ws);
    connIdx += 1;
    const curConn = connIdx;
    ws.send(JSON.stringify({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 60_000 } }));
    currentHooks?.onWsConnection?.(ws, curConn);
    ws.on('message', (raw) => {
      const parsed = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as Record<
        string,
        unknown
      > & { op: number };
      const handled = currentHooks?.onWsMessage?.(ws, parsed.op, curConn, parsed);
      if (handled === true) {
        return;
      }
      if (parsed.op === QQBOT_OP_IDENTIFY) {
        ws.send(
          JSON.stringify({
            op: QQBOT_OP_DISPATCH,
            s: 1,
            t: 'READY',
            d: {
              version: 1,
              session_id: 'fake-session-m52',
              user: { id: 'FAKE_BOT_READY_ID', username: 'FakeBot', bot: true },
              shard: [0, 1],
            },
          }),
        );
      }
    });
  });

  const httpServer = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      httpCalls.push({ method: req.method ?? 'GET', path: reqPath });
      if (req.method === 'POST' && reqPath === '/app/getAppAccessToken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: currentHooks?.accessToken ?? 'fake-m52-token',
            expires_in: 7200,
          }),
        );
        return;
      }
      if (req.method === 'GET' && reqPath === '/gateway') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: wsUrl }));
        return;
      }
      if (currentHooks?.onHttpPostMessage?.(req, res, reqPath, bodyStr)) {
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const httpAddr = httpServer.address();
  if (httpAddr === null || typeof httpAddr === 'string') {
    throw new Error('Unexpected http addr');
  }
  const apiBaseUrl = `http://127.0.0.1:${httpAddr.port}`;

  const clearState = (hooks?: FakeInboundEnvHooks): void => {
    for (const client of wss.clients) client.terminate();
    clients.length = 0;
    httpCalls.length = 0;
    connIdx = 0;
    currentHooks = hooks;
  };

  return {
    reset: (hooks?: FakeInboundEnvHooks) => {
      clearState(hooks);
      return {
        apiBaseUrl,
        httpCalls,
        wsClients: clients,
        wssClients: wss.clients,
        pushDispatch: (t: string, d: unknown, s: number) => {
          const ws = clients[clients.length - 1];
          if (!ws) throw new Error('No WS client connected');
          ws.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s, t, d }));
        },
        close: () => {
          clearState(undefined);
          return Promise.resolve();
        },
      };
    },
    shutdown: async () => {
      clearState(undefined);
      httpServer.closeAllConnections();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

afterAll(async () => {
  if (sharedInboundEnvPromise !== null) {
    const shared = await sharedInboundEnvPromise;
    sharedInboundEnvPromise = null;
    await shared.shutdown();
  }
});

async function startFakeQqbotEnv(
  onWsMessageOrHooks?: ((ws: import('ws').WebSocket, op: number) => void) | FakeInboundEnvHooks,
) {
  if (sharedInboundEnvPromise === null) {
    sharedInboundEnvPromise = createSharedFakeQqbotEnv();
  }
  const shared = await sharedInboundEnvPromise;
  const hooks: FakeInboundEnvHooks | undefined =
    typeof onWsMessageOrHooks === 'function'
      ? {
          onWsMessage: (ws, op) => {
            onWsMessageOrHooks(ws, op);
            return false;
          },
        }
      : onWsMessageOrHooks;
  return shared.reset(hooks);
}

describe('QQ Bot M5-2 read-only inbound mapping & passive credential pool', () => {
  it('enforces read-only by default (allowSend=false): zero send/upload HTTP calls and sendGroupMessage rejects with capability_unsupported', async () => {
    const fakeEnv = await startFakeQqbotEnv();
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_ID',
      clientSecretForTests: 'FAKE_SECRET_DO_NOT_LEAK',
      readAllMessages: true,
      clock,
      unsafeApiBaseUrlForTests: fakeEnv.apiBaseUrl,
      info: (l) => logs.push(l),
      errorOut: (l) => logs.push(l),
    });

    try {
      await adapter.start();
      expect(adapter.isSendEnabled).toBe(false);
      expect(adapter.platform).toBe('qqbot');
      expect(adapter.selfUserId).toBe('FAKE_BOT_READY_ID');
      expect(adapter.capabilities).toEqual({
        canReadAllMessages: true,
        canSendImage: true,
        canSendSticker: false,
        canFetchHistory: false,
        canPoke: false,
        canReact: false,
        observableEvents: {
          messageCreated: true,
          messageRecalled: false,
          messageUpdated: false,
          groupSendabilityChanged: true,
        },
      });
      const asPlatformAdapter: import('../src/core/adapter.js').PlatformAdapter = adapter;
      expect(asPlatformAdapter.fetchHistory === undefined).toBe(true);
      expect(asPlatformAdapter.poke === undefined).toBe(true);
      expect(asPlatformAdapter.react === undefined).toBe(true);

      // Deliver an inbound message so a valid passive token exists in pool, yet sending MUST still fail.
      fakeEnv.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'ROBOT1.0_RO_TEST',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'hi',
          author: { member_openid: 'FAKE_USER_1', username: 'U1' },
        },
        2,
      );
      while (adapter.getPassiveTokenPool().size('FAKE_GROUP_1') === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }

      await expect(
        asPlatformAdapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'ROBOT1.0_RO_TEST',
          segments: [{ type: 'text', text: 'hi' }],
        }),
      ).rejects.toMatchObject({
        name: 'RejectedError',
        reason: 'capability_unsupported',
        retryable: false,
      });

      // Verify only read-only HTTP calls occurred
      expect(fakeEnv.httpCalls).toEqual([
        { method: 'POST', path: '/app/getAppAccessToken' },
        { method: 'GET', path: '/gateway' },
      ]);
      expect(logs.join('\n')).not.toContain('FAKE_SECRET_DO_NOT_LEAK');
    } finally {
      await adapter.stop();
      await fakeEnv.close();
    }
  });

  it('normalizes GROUP_MESSAGE_CREATE & GROUP_AT_MESSAGE_CREATE structures (mentions, faces, stickers, bad ext, TMP_ ref_msg_idx, unknown fields)', () => {
    const map = new QqbotMsgIdxMap();
    const now = Date.parse('2026-12-06T12:00:00+08:00');
    const selfUserId = 'FAKE_BOT_READY_ID';

    // 1. Plain text + @self (where mentions[].id differs from READY.user.id) + QQ face + emoji
    const faceExtB64 = Buffer.from(JSON.stringify({ text: '微笑' }), 'utf8').toString('base64');
    const msg1 = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'ROBOT1.0_FAKE_MSG_1',
          group_openid: 'FAKE_GROUP_A',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: `<@FAKE_GROUP_BOT_MENTION_ID> 你好😀<faceType=1,faceId="14",ext="${faceExtB64}">`,
          author: {
            id: 'FAKE_USER_GLOBAL_1',
            member_openid: 'FAKE_MEMBER_1',
            username: '用户甲',
            member_nickname: '群名片甲',
            member_role: 'owner',
            bot: false,
          },
          mentions: [
            {
              id: 'FAKE_GROUP_BOT_MENTION_ID',
              member_openid: 'FAKE_GROUP_BOT_MENTION_ID',
              username: 'FakeBot',
              member_nickname: 'FakeBot',
              member_role: 'member',
              bot: true,
              is_you: true,
              scope: 'single',
            },
          ],
          message_scene: {
            source: 'default',
            ext: ['auth_token=SENSITIVE_SCENE_TOK', 'msg_idx=REFIDX_FAKE_001'],
          },
          vendor_future_field: { flag: true },
        },
      },
      selfUserId,
      msgIdxMap: map,
      nowMs: now,
    });

    expect(msg1).not.toBeNull();
    expect(msg1!.authorRole).toBe('owner');
    expect(msg1!.authorIsBot).toBe(false);
    expect(msg1!.msgIdx).toBe('REFIDX_FAKE_001');
    expect(msg1!.rawUnknownFields).toEqual({ vendor_future_field: { flag: true } });

    const chat1 = msg1!.message;
    expect(chat1.platform).toBe('qqbot');
    expect(chat1.groupId).toBe('FAKE_GROUP_A');
    expect(chat1.messageId).toBe('ROBOT1.0_FAKE_MSG_1');
    expect(chat1.sender).toEqual({
      userId: 'FAKE_MEMBER_1',
      nickname: '用户甲',
      card: '群名片甲',
    });
    expect(chat1.timestamp).toBe(Date.parse('2026-12-06T12:00:00+08:00'));
    expect(chat1.isSelf).toBe(false);
    expect(chat1.isHistoryBackfill).toBe(false);
    expect(chat1.segments[0]).toMatchObject({ type: 'at', userId: selfUserId });
    expect(chat1.segments[1]).toMatchObject({ type: 'text', text: ' 你好😀' });
    expect(chat1.segments[2]).toMatchObject({ type: 'face', faceId: '14', name: '微笑' });
    expect(JSON.stringify(chat1)).not.toContain('SENSITIVE_SCENE_TOK');

    // Core addressing MUST recognize @self via normalized selfUserId
    const addr = detectAddressingSync({ message: chat1, selfUserId });
    expect(addr.isDirectMention).toBe(true);
    expect(addr.strength).toBe('strong');

    // 2. Reply hitting msg_idx in same group + sticker (empty ext + image/jpeg) + malformed face ext
    const emptyExtB64 = Buffer.from(JSON.stringify({ text: '' }), 'utf8').toString('base64');
    const fakeAttUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1&fileid=2&rkey=fake&spec=0';
    const msg2 = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 3,
        t: 'GROUP_AT_MESSAGE_CREATE',
        receivedAt: now + 1000,
        d: {
          id: 'ROBOT1.0_FAKE_MSG_2',
          group_openid: 'FAKE_GROUP_A',
          timestamp: '2026-12-06T12:00:01+08:00',
          content: `<faceType=1,faceId="99",ext="${emptyExtB64}"><faceType=1,faceId="bad",ext="!!!not-valid-base64!!!">`,
          author: {
            member_openid: 'FAKE_MEMBER_2',
            member_nickname: '仅群昵称',
            member_role: 'member',
            bot: false,
          },
          attachments: [
            {
              content_type: 'image/jpeg',
              filename: 'sticker.jpg',
              url: fakeAttUrl,
              width: 300,
              height: 300,
              size: 12000,
            },
          ],
          message_scene: {
            source: 'default',
            ext: ['msg_idx=REFIDX_FAKE_002', 'ref_msg_idx=REFIDX_FAKE_001'],
          },
        },
      },
      selfUserId,
      msgIdxMap: map,
      nowMs: now + 1000,
    });

    expect(msg2).not.toBeNull();
    expect(msg2!.message.replyToMessageId).toBe('ROBOT1.0_FAKE_MSG_1');
    expect(msg2!.message.sender).toEqual({
      userId: 'FAKE_MEMBER_2',
      nickname: '仅群昵称',
      card: '仅群昵称',
    });
    expect(msg2!.message.segments[0]).toMatchObject({
      type: 'reply',
      messageId: 'ROBOT1.0_FAKE_MSG_1',
    });
    // Empty ext <faceType> accompanying image must NOT emit noisy empty FaceSegment; malformed ext does not throw
    expect(msg2!.message.segments[1]).toMatchObject({ type: 'face', faceId: 'bad' });
    expect(msg2!.message.segments[2]).toMatchObject({
      type: 'image',
      url: fakeAttUrl,
      contentType: 'image/jpeg',
      width: 300,
      height: 300,
      size: 12000,
    });

    // 3. TMP_ ref_msg_idx or cross-group ref_msg_idx degrades to external_reply without fake Store ID
    const msg3 = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 4,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now + 2000,
        d: {
          id: 'ROBOT1.0_FAKE_MSG_3',
          group_openid: 'FAKE_GROUP_B',
          timestamp: '2026-12-06T12:00:02+08:00',
          content: '回复旧消息',
          author: { member_openid: 'FAKE_MEMBER_3', username: '用户丙' },
          message_scene: {
            source: 'default',
            ext: [
              'msg_idx=REFIDX_FAKE_003',
              'ref_msg_idx=TMP_00000000-0000-0000-0000-000000000001',
            ],
          },
          msg_elements: [{ message_type: 0, content: '被引用内容预览' }],
        },
      },
      selfUserId,
      msgIdxMap: map,
      nowMs: now + 2000,
    });
    expect(msg3!.message.replyToMessageId).toBeUndefined();
    expect(msg3!.message.segments[0]).toMatchObject({
      type: 'unknown',
      originalType: 'external_reply',
    });

    // Cross-group lookup isolation: REFIDX_FAKE_001 belongs to FAKE_GROUP_A, NOT FAKE_GROUP_B
    expect(map.getMessageId('FAKE_GROUP_B', 'REFIDX_FAKE_001', now + 2000)).toBeUndefined();
    expect(map.getMessageId('FAKE_GROUP_A', 'REFIDX_FAKE_001', now + 2000)).toBe(
      'ROBOT1.0_FAKE_MSG_1',
    );
  });

  it('enforces PassiveTokenPool TTL, 5-use default cap, strict non-borrowing, and dedup safety', () => {
    const pool = new QqbotPassiveTokenPool();
    const baseNow = 1_765_000_000_000;

    expect(
      pool.registerInboundMessage({
        groupId: 'G1',
        msgId: 'MSG_A',
        eventTimestampMs: baseNow,
        receivedAt: baseNow,
      }),
    ).toBe(true);
    expect(
      pool.registerInboundMessage({
        groupId: 'G1',
        msgId: 'MSG_B',
        eventTimestampMs: baseNow + 1000,
        receivedAt: baseNow + 1000,
      }),
    ).toBe(true);

    // Consume 2 uses of MSG_A
    expect(pool.allocateSeqForMessage('G1', 'MSG_A', baseNow + 2000)).toMatchObject({
      msgId: 'MSG_A',
      tokenKind: 'msg_id',
      msgSeq: 1,
      remainingUses: 4,
    });
    expect(pool.allocateSeqForMessage('G1', 'MSG_A', baseNow + 2001)).toMatchObject({
      msgId: 'MSG_A',
      tokenKind: 'msg_id',
      msgSeq: 2,
      remainingUses: 3,
    });

    // Duplicate push of MSG_A MUST NOT reset nextSeq or remainingUses
    expect(
      pool.registerInboundMessage({
        groupId: 'G1',
        msgId: 'MSG_A',
        eventTimestampMs: baseNow,
        receivedAt: baseNow + 3000,
      }),
    ).toBe(false);
    expect(pool.getEntrySnapshot('G1', 'MSG_A', baseNow + 3000)?.nextSeq).toBe(3);
    expect(pool.getEntrySnapshot('G1', 'MSG_A', baseNow + 3000)?.remainingUses).toBe(3);

    // Exhaust remaining 3 uses of MSG_A (total 5)
    expect(pool.allocateSeqForMessage('G1', 'MSG_A', baseNow + 3001)?.msgSeq).toBe(3);
    expect(pool.allocateSeqForMessage('G1', 'MSG_A', baseNow + 3002)?.msgSeq).toBe(4);
    expect(pool.allocateSeqForMessage('G1', 'MSG_A', baseNow + 3003)?.msgSeq).toBe(5);
    expect(DEFAULT_PASSIVE_REPLIES_PER_MSG).toBe(5);

    // 6th allocation for MSG_A MUST return null and NEVER borrow MSG_B!
    expect(pool.allocateSeqForMessage('G1', 'MSG_A', baseNow + 3004)).toBeNull();
    expect(pool.getTokenForMessage('G1', 'MSG_A', baseNow + 3004)).toBeNull();
    // MSG_B itself remains untouched and valid
    expect(pool.getTokenForMessage('G1', 'MSG_B', baseNow + 3004)).toMatchObject({
      token: 'MSG_B',
      remainingUses: 5,
    });

    // After MSG_B expires (59 min), getPolicyTokenForGroup returns null (never borrows)
    expect(
      pool.getPolicyTokenForGroup('G1', baseNow + 1000 + DEFAULT_PASSIVE_TOKEN_TTL_MS),
    ).toBeNull();
  });

  it('deduplicates inbound message pushes, keeps notification toggles separate from sendability, and emits sendabilityChanged on robot add/del', async () => {
    const fakeEnv = await startFakeQqbotEnv();
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];
    const emittedEvents: AdapterEvent[] = [];

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_ID_2',
      clientSecretForTests: 'FAKE_SECRET_2',
      clock,
      unsafeApiBaseUrlForTests: fakeEnv.apiBaseUrl,
      info: (l) => logs.push(l),
      errorOut: (l) => logs.push(l),
    });
    adapter.onEvent((ev) => {
      emittedEvents.push(ev);
    });

    try {
      await adapter.start();

      const wait2Events = Promise.withResolvers<void>();
      const wait4Events = Promise.withResolvers<void>();
      const unsubWatch = adapter.onEvent(() => {
        if (emittedEvents.length >= 2) wait2Events.resolve();
        if (emittedEvents.length >= 4) wait4Events.resolve();
      });

      const secretAttUrl = 'https://multimedia.nt.qq.com.cn/download?rkey=DO_NOT_LOG_URL';
      const dupPayload = {
        id: 'ROBOT1.0_DUP_MSG',
        group_openid: 'FAKE_GROUP_1',
        timestamp: '2026-12-06T12:00:00+08:00',
        content: 'hello',
        author: { member_openid: 'FAKE_USER_1', username: 'U1' },
        attachments: [{ content_type: 'image/png', url: secretAttUrl, size: 100 }],
      };

      // Push same msg_id twice, then GROUP_MSG_REJECT + GROUP_MSG_RECEIVE, then GROUP_DEL_ROBOT + GROUP_ADD_ROBOT
      fakeEnv.pushDispatch('GROUP_MESSAGE_CREATE', dupPayload, 2);
      fakeEnv.pushDispatch('GROUP_MESSAGE_CREATE', dupPayload, 3);
      fakeEnv.pushDispatch(
        'GROUP_MSG_REJECT',
        { group_openid: 'FAKE_GROUP_1', op_member_openid: 'FAKE_ADMIN', timestamp: 1765000010 },
        4,
      );
      fakeEnv.pushDispatch(
        'GROUP_MSG_RECEIVE',
        { group_openid: 'FAKE_GROUP_1', op_member_openid: 'FAKE_ADMIN', timestamp: 1765000011 },
        5,
      );
      fakeEnv.pushDispatch(
        'GROUP_DEL_ROBOT',
        { group_openid: 'FAKE_GROUP_1', op_member_openid: 'FAKE_ADMIN', timestamp: 1765000012 },
        6,
      );
      fakeEnv.pushDispatch(
        'GROUP_ADD_ROBOT',
        { group_openid: 'FAKE_GROUP_1', op_member_openid: 'FAKE_ADMIN', timestamp: 1765000013 },
        7,
      );

      // Should only receive 3 adapter events total: 1 message.created (deduped!), 1 removed, 1 sendable
      await wait2Events.promise;
      // Flush microtasks/IO for the trailing GROUP_ADD_ROBOT
      while (emittedEvents.length < 3) {
        await new Promise<void>((r) => setImmediate(r));
      }
      unsubWatch();

      expect(emittedEvents.map((e) => e.type)).toEqual([
        'message.created',
        'group.sendabilityChanged',
        'group.sendabilityChanged',
      ]);
      expect(emittedEvents[1]).toMatchObject({
        type: 'group.sendabilityChanged',
        groupId: 'FAKE_GROUP_1',
        status: 'removed',
        reason: 'group_del_robot',
      });
      expect(emittedEvents[2]).toMatchObject({
        type: 'group.sendabilityChanged',
        groupId: 'FAKE_GROUP_1',
        status: 'sendable',
        reason: 'group_add_robot',
      });

      // GROUP_MSG_REJECT / RECEIVE updated push state without emitting sendabilityChanged
      expect(adapter.getInboundPushState('FAKE_GROUP_1')).toBe('enabled');

      // getSendPolicy returns passive-only bound to ROBOT1.0_DUP_MSG
      expect(adapter.getSendPolicy('FAKE_GROUP_1')).toMatchObject({
        mode: 'passive-only',
        passiveToken: {
          token: 'ROBOT1.0_DUP_MSG',
          remainingUses: 5,
        },
      });

      // Attachment URLs and secrets must NEVER appear in logs
      const logText = logs.join('\n');
      expect(logText).not.toContain(secretAttUrl);
      expect(logText).not.toContain('FAKE_SECRET_2');
      expect(RejectedError).toBeDefined();
      void wait4Events;
    } finally {
      await adapter.stop();
      await fakeEnv.close();
    }
  });

  it('prevents seen eviction from resetting active entries, handles capacity boundaries, and deduplicates across Resume replay (Fix S-1)', async () => {
    const t = 1_796_529_600_000;

    // 1. Capacity boundary + in-use preservation + entries-checked-before-seen
    const pool = new QqbotPassiveTokenPool({
      maxSeenMsgIdsPerGroup: 3,
      maxTokensPerGroup: 3,
    });
    expect(pool.registerInboundMessage({ groupId: 'g1', msgId: 'A', receivedAt: t })).toBe(true);
    expect(pool.allocateSeqForMessage('g1', 'A', t)).toMatchObject({
      msgId: 'A',
      msgSeq: 1,
      remainingUses: 4,
    });
    expect(pool.registerInboundMessage({ groupId: 'g1', msgId: 'B', receivedAt: t })).toBe(true);
    expect(pool.registerInboundMessage({ groupId: 'g1', msgId: 'C', receivedAt: t })).toBe(true);
    expect(pool.registerInboundMessage({ groupId: 'g1', msgId: 'D', receivedAt: t })).toBe(true);

    // Active entry A must still be marked seen and MUST NOT reset nextSeq or remainingUses on replay
    expect(pool.hasSeenMessageId('g1', 'A')).toBe(true);
    expect(pool.registerInboundMessage({ groupId: 'g1', msgId: 'A', receivedAt: t + 1000 })).toBe(
      false,
    );
    expect(pool.getEntrySnapshot('g1', 'A', t + 1000)).toMatchObject({
      remainingUses: 4,
      nextSeq: 2,
    });
    expect(pool.allocateSeqForMessage('g1', 'A', t + 1000)).toMatchObject({
      msgId: 'A',
      msgSeq: 2,
      remainingUses: 3,
    });

    // 2. Heavy isSelf traffic MUST NOT evict active entries from seen protection
    const poolWithSelf = new QqbotPassiveTokenPool({
      maxTokensPerGroup: 2,
      maxSeenMsgIdsPerGroup: 3,
    });
    expect(poolWithSelf.registerInboundMessage({ groupId: 'g1', msgId: 'U1', receivedAt: t })).toBe(
      true,
    );
    expect(poolWithSelf.allocateSeqForMessage('g1', 'U1', t)?.msgSeq).toBe(1);
    for (let i = 1; i <= 10; i += 1) {
      expect(
        poolWithSelf.registerInboundMessage({
          groupId: 'g1',
          msgId: `SELF_${i}`,
          receivedAt: t + i,
          isSelf: true,
        }),
      ).toBe(true);
    }
    expect(poolWithSelf.hasSeenMessageId('g1', 'U1')).toBe(true);
    expect(
      poolWithSelf.registerInboundMessage({ groupId: 'g1', msgId: 'U1', receivedAt: t + 20 }),
    ).toBe(false);
    expect(poolWithSelf.getEntrySnapshot('g1', 'U1', t + 20)?.nextSeq).toBe(2);

    // 3. Resume redelivery of the exact same msg_id over WS does not re-emit or reset seq
    const clock = new ManualClock(t);
    const msgEvents: string[] = [];
    const secondDelivered = Promise.withResolvers<void>();
    const fakeEnv = await startFakeQqbotEnv({
      accessToken: 'tok-res',
      onWsMessage: (ws, op, cur) => {
        if (cur === 1 && op === QQBOT_OP_IDENTIFY) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 's-resume', user: { id: 'BOT_ID' } },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 2,
              t: 'GROUP_MESSAGE_CREATE',
              d: {
                id: 'MSG_RESUME_1',
                group_openid: 'G_RES',
                timestamp: t,
                content: 'first push',
                author: { member_openid: 'U_RES' },
              },
            }),
          );
          return true;
        }
        if (cur === 2 && op === QQBOT_OP_RESUME) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 2,
              t: 'GROUP_MESSAGE_CREATE',
              d: {
                id: 'MSG_RESUME_1',
                group_openid: 'G_RES',
                timestamp: t,
                content: 'replayed on resume',
                author: { member_openid: 'U_RES' },
              },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 3,
              t: 'GROUP_MESSAGE_CREATE',
              d: {
                id: 'MSG_RESUME_2',
                group_openid: 'G_RES',
                timestamp: t + 1000,
                content: 'after resume',
                author: { member_openid: 'U_RES' },
              },
            }),
          );
          ws.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s: 4, t: 'RESUMED', d: {} }));
          return true;
        }
        return true;
      },
    });

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_RES',
      clientSecretForTests: 'FAKE_SEC_RES',
      clock,
      initialReconnectDelayMs: 50,
      jitterRatio: 0,
      unsafeApiBaseUrlForTests: fakeEnv.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });
    const firstDelivered = Promise.withResolvers<void>();
    adapter.onMessage((m) => {
      msgEvents.push(m.messageId);
      if (m.messageId === 'MSG_RESUME_1') firstDelivered.resolve();
      if (m.messageId === 'MSG_RESUME_2') secondDelivered.resolve();
    });

    try {
      await adapter.start();
      await firstDelivered.promise;
      expect(
        adapter.getPassiveTokenPool().allocateSeqForMessage('G_RES', 'MSG_RESUME_1', t),
      ).toMatchObject({
        msgSeq: 1,
        remainingUses: 4,
      });

      // Drop conn 1 with 4009 -> wait until 50ms reconnect sleep is scheduled -> resume & replay
      for (const client of fakeEnv.wssClients) client.close(4009, 'session expired');
      while (!clock.sleepHistory.includes(50)) {
        await new Promise<void>((r) => setTimeout(r, 1));
      }
      await clock.advanceBy(50);
      await secondDelivered.promise;

      expect(msgEvents).toEqual(['MSG_RESUME_1', 'MSG_RESUME_2']);
      expect(
        adapter.getPassiveTokenPool().getEntrySnapshot('G_RES', 'MSG_RESUME_1', t),
      ).toMatchObject({
        nextSeq: 2,
        remainingUses: 4,
      });
    } finally {
      await adapter.stop();
      await fakeEnv.close();
    }
  });

  it('enforces linear O(N) tag scanning and inbound limits on content, attachments, quote elements, and face ext (Fix S-2)', () => {
    const map = new QqbotMsgIdxMap();
    const now = Date.parse('2026-12-06T12:00:00+08:00');

    // 1. Unclosed <faceType= and <@ inputs must scan linearly (step count bounded by content length)
    const unclosedFace = '<faceType='.repeat(16_000); // 160k chars
    const resFace = parseQqbotContentTags({
      rawContent: unclosedFace,
      mentions: [],
      selfUserId: 'BOT',
      hasImageAttachment: false,
    });
    expect(resFace.truncated).toBe(true);
    expect(resFace.segments[0]).toMatchObject({ type: 'text' });
    expect((resFace.segments[0] as { text: string }).text.length).toBe(8_000);
    expect(resFace.scanSteps).toBeLessThanOrEqual(8_000 * 3);

    const unclosedAt = '<@'.repeat(16_000); // 32k chars
    const resAt = parseQqbotContentTags({
      rawContent: unclosedAt,
      mentions: [],
      selfUserId: 'BOT',
      hasImageAttachment: false,
    });
    expect(resAt.truncated).toBe(true);
    expect(resAt.scanSteps).toBeLessThanOrEqual(8_000 * 3);

    // 2. Oversized face ext JSON, excess attachments, and oversized msg_elements truncate & emit warnings
    const hugeExtB64 = Buffer.from(JSON.stringify({ text: 'x'.repeat(2_000) }), 'utf8').toString(
      'base64',
    );
    const normalized = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 1,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_LIMITS',
          group_openid: 'G_LIMITS',
          timestamp: now,
          content: `<faceType=1,faceId="7",ext="${hugeExtB64}">` + 'a'.repeat(500),
          author: { member_openid: 'U_LIM' },
          attachments: Array.from({ length: 10 }, (_, idx) => ({
            content_type: 'image/png',
            url: `https://multimedia.nt.qq.com.cn/${idx}.png`,
          })),
          message_scene: {
            ext: ['ref_msg_idx=REF_MISSING'],
          },
          msg_elements: Array.from({ length: 8 }, (_, idx) => ({
            content: `quote-${idx}-` + 'q'.repeat(100),
          })),
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
      limits: {
        maxContentLength: 200,
        maxAttachments: 3,
        maxMsgElements: 2,
        maxMsgElementTextLength: 40,
        maxFaceExtJsonBytes: 128,
        maxQuoteRawBytes: 300,
      },
    });

    expect(normalized).not.toBeNull();
    expect(normalized!.warnings.some((w) => w.includes('content 长度超限'))).toBe(true);
    expect(normalized!.warnings.some((w) => w.includes('附件数量超限'))).toBe(true);
    expect(normalized!.warnings.some((w) => w.includes('msg_elements 数量超限'))).toBe(true);
    expect(normalized!.warnings.some((w) => w.includes('msg_elements[0].content 长度超限'))).toBe(
      true,
    );
    const images = normalized!.message.segments.filter((s) => s.type === 'image');
    expect(images).toHaveLength(3);
  });

  it('stores and exposes event_id credentials with conservative defaults, group isolation, and outbound event_id payload (Fix S-3)', async () => {
    // 1. Minimal config still loads with conservative event_id defaults
    const temp = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-s3-min-`));
    try {
      const minPath = path.join(temp, 'min.yaml');
      writeFileSync(
        minPath,
        [
          'llm:',
          '  providers:',
          '    - name: p1',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKeyEnv: TEST_KEY',
          '  slots:',
          '    chat:',
          '      provider: p1',
          '      model: gpt-4o-mini',
          '    vision:',
          '      provider: p1',
          '      model: gpt-4o-mini',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath: minPath, env: { TEST_KEY: 'sk-min' } });
      expect(loaded.config.qqbot.eventTokenTtlMs).toBe(DEFAULT_QQBOT_CONFIG.eventTokenTtlMs);
      expect(loaded.config.qqbot.maxEventReplies).toBe(DEFAULT_QQBOT_CONFIG.maxEventReplies);
      expect(DEFAULT_EVENT_TOKEN_TTL_MS).toBe(5 * 60 * 1_000);
      expect(DEFAULT_EVENT_REPLIES_PER_EVENT).toBe(1);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }

    // 2. Pool unit behavior: event_id fallback in getPolicyTokenForGroup, dedup, group isolation
    const pool = new QqbotPassiveTokenPool();
    const t = 1_796_529_600_000;
    expect(
      pool.registerInboundEvent({
        groupId: 'G1',
        eventId: 'EVT_ADD_1',
        sourceEvent: 'GROUP_ADD_ROBOT',
        receivedAt: t,
      }),
    ).toBe(true);
    // Duplicate event_id MUST return false and keep state intact
    expect(
      pool.registerInboundEvent({
        groupId: 'G1',
        eventId: 'EVT_ADD_1',
        sourceEvent: 'GROUP_ADD_ROBOT',
        receivedAt: t + 100,
      }),
    ).toBe(false);

    expect(pool.getPolicyTokenForGroup('G1', t + 100)).toMatchObject({
      token: 'EVT_ADD_1',
      kind: 'event_id',
      remainingUses: 1,
    });
    // Strict group isolation: G2 MUST NEVER borrow G1's event_id
    expect(pool.getPolicyTokenForGroup('G2', t + 100)).toBeNull();
    expect(pool.getToken('G2', 'EVT_ADD_1', t + 100)).toBeNull();

    // 3. End-to-end adapter + outbound check: GROUP_ADD_ROBOT -> getSendPolicy -> POST /messages sends event_id (NOT msg_id)
    const messagePosts: Array<Record<string, unknown>> = [];
    const fakeEnv = await startFakeQqbotEnv({
      accessToken: 'tok-evt',
      onWsMessage: (ws, op) => {
        if (op === QQBOT_OP_IDENTIFY) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 's-evt', user: { id: 'BOT_EVT' } },
            }),
          );
          return true;
        }
        return false;
      },
      onHttpPostMessage: (req, res, urlPath, bodyStr) => {
        if (req.method === 'POST' && urlPath === '/v2/groups/G_EVT/messages') {
          messagePosts.push(JSON.parse(bodyStr) as Record<string, unknown>);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'OUT_EVT_1', timestamp: '2026-12-06T12:00:05+08:00' }));
          return true;
        }
        return false;
      },
    });

    const clock = new ManualClock(t);
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_EVT',
      clientSecretForTests: 'FAKE_SEC_EVT',
      allowSend: true,
      allowedGroups: ['G_EVT'],
      clock,
      unsafeApiBaseUrlForTests: fakeEnv.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });
    const sendableSeen = Promise.withResolvers<void>();
    adapter.onEvent((ev) => {
      if (ev.type === 'group.sendabilityChanged' && ev.status === 'sendable') {
        sendableSeen.resolve();
      }
    });

    try {
      await adapter.start();
      fakeEnv.wsClients[0]!.send(
        JSON.stringify({
          op: QQBOT_OP_DISPATCH,
          s: 2,
          id: 'EVT_GROUP_ADD_99',
          t: 'GROUP_ADD_ROBOT',
          d: { group_openid: 'G_EVT', op_member_openid: 'ADMIN_1', timestamp: t },
        }),
      );
      await sendableSeen.promise;

      const policy = adapter.getSendPolicy('G_EVT');
      expect(policy).toMatchObject({
        mode: 'passive-only',
        passiveToken: {
          token: 'EVT_GROUP_ADD_99',
          kind: 'event_id',
          remainingUses: 1,
        },
      });

      await adapter.sendGroupMessage('G_EVT', {
        passiveToken: policy.passiveToken!.token,
        idempotencyKey: 'evt-greet-1',
        segments: [{ type: 'text', text: '大家好！' }],
      });
      expect(messagePosts).toHaveLength(1);
      expect(messagePosts[0]).toEqual({
        msg_type: 0,
        content: '大家好！',
        event_id: 'EVT_GROUP_ADD_99',
        msg_seq: 1,
      });
      expect(messagePosts[0]?.['msg_id']).toBeUndefined();

      // 2nd send using the exhausted event_id MUST fail with invalid_passive_token
      await expect(
        adapter.sendGroupMessage('G_EVT', {
          passiveToken: 'EVT_GROUP_ADD_99',
          idempotencyKey: 'evt-greet-2',
          segments: [{ type: 'text', text: 'second' }],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_passive_token' });
    } finally {
      await adapter.stop();
      await fakeEnv.close();
    }
  });

  it('reclaims empty buckets, enforces LRU group cap, and uses amortized expiry pruning in MsgIdxMap and PassiveTokenPool (Fix S-4)', () => {
    const t = 1_796_529_600_000;

    // 1. QqbotMsgIdxMap: LRU eviction, empty bucket deletion, amortized pruning
    const idxMap = new QqbotMsgIdxMap({
      maxGroups: 3,
      ttlMs: 1_000,
      pruneIntervalMs: 500,
      pruneEveryNOps: 20,
    });
    idxMap.set('G1', 'IDX1', 'M1', t);
    idxMap.set('G2', 'IDX2', 'M2', t);
    idxMap.set('G3', 'IDX3', 'M3', t);
    expect(idxMap.groupCount()).toBe(3);
    // Touch G1 so G2 becomes LRU
    expect(idxMap.getMessageId('G1', 'IDX1', t + 10)).toBe('M1');
    idxMap.set('G4', 'IDX4', 'M4', t + 10);
    expect(idxMap.groupCount()).toBe(3);
    expect(idxMap.getMessageId('G2', 'IDX2', t + 10)).toBeUndefined(); // G2 evicted
    expect(idxMap.getMessageId('G1', 'IDX1', t + 10)).toBe('M1');

    // Amortized pruning: 15 reads within pruneIntervalMs do NOT trigger 15 full scans
    const scansBefore = idxMap.getPruneScanCount();
    for (let i = 0; i < 15; i += 1) {
      idxMap.getMessageId('G1', 'IDX1', t + 20);
    }
    expect(idxMap.getPruneScanCount() - scansBefore).toBeLessThanOrEqual(1);

    // After TTL + pruneIntervalMs, empty buckets are deleted
    expect(idxMap.size('G1', t + 1_100)).toBe(0);
    expect(idxMap.size('G3', t + 1_100)).toBe(0);
    expect(idxMap.size('G4', t + 1_100)).toBe(0);
    expect(idxMap.groupCount()).toBe(0);

    // 2. QqbotPassiveTokenPool: LRU eviction, empty bucket deletion, amortized pruning
    const pool = new QqbotPassiveTokenPool({
      maxGroups: 3,
      ttlMs: 1_000,
      eventTtlMs: 1_000,
      pruneIntervalMs: 500,
      pruneEveryNOps: 20,
    });
    pool.registerInboundMessage({ groupId: 'P1', msgId: 'M1', receivedAt: t });
    pool.registerInboundMessage({ groupId: 'P2', msgId: 'M2', receivedAt: t });
    pool.registerInboundMessage({ groupId: 'P3', msgId: 'M3', receivedAt: t });
    expect(pool.groupCount()).toBe(3);
    // Touch P1 so P2 is LRU
    expect(pool.getTokenForMessage('P1', 'M1', t + 10)).not.toBeNull();
    pool.registerInboundMessage({ groupId: 'P4', msgId: 'M4', receivedAt: t + 10 });
    expect(pool.groupCount()).toBe(3);
    expect(pool.getTokenForMessage('P2', 'M2', t + 10)).toBeNull();
    expect(pool.getTokenForMessage('P1', 'M1', t + 10)).not.toBeNull();

    const poolScansBefore = pool.getPruneScanCount();
    for (let i = 0; i < 15; i += 1) {
      pool.getTokenForMessage('P1', 'M1', t + 20);
    }
    expect(pool.getPruneScanCount() - poolScansBefore).toBeLessThanOrEqual(1);

    // Single-item lazy expiry works immediately even before full scan
    expect(pool.getTokenForMessage('P1', 'M1', t + 1_010)).toBeNull();
    expect(pool.size('P3', t + 1_100)).toBe(0);
    expect(pool.size('P4', t + 1_100)).toBe(0);
    expect(pool.groupCount()).toBe(0);
  });

  it('handles <@ boundaries, attachment field range & filename sanitization, timestamp drift, and malformed inputs (Fix S-5, S-6, S-7, S-8)', () => {
    const map = new QqbotMsgIdxMap();
    const now = Date.parse('2026-12-06T12:00:00+08:00');

    // 1. <@<@123>, uncorroborated <@foo>, uncorroborated <@all> vs corroborated <@all>
    const parsed1 = parseQqbotContentTags({
      rawContent: '<@<@123> <@foo> <@all>',
      mentions: [{ id: '123', member_openid: '123', username: 'U123' }],
      selfUserId: 'BOT',
      hasImageAttachment: false,
    });
    expect(parsed1.segments).toEqual([
      { type: 'text', text: '<@' },
      {
        type: 'at',
        userId: '123',
        name: 'U123',
        raw: {
          tag: '<@123>',
          rawId: '123',
          mention: { id: '123', member_openid: '123', username: 'U123' },
        },
      },
      { type: 'text', text: ' <@foo> <@all>' },
    ]);

    const parsedAllOk = parseQqbotContentTags({
      rawContent: '<@all> 集合',
      mentions: [{ scope: 'all', username: '全体成员' }],
      selfUserId: 'BOT',
      hasImageAttachment: false,
    });
    expect(parsedAllOk.segments[0]).toMatchObject({ type: 'at', userId: 'all' });

    // 2. Attachment range checks & filename sanitization
    expect(sanitizeAttachmentFilename('../../evil/path/\u0000pic\n.png')).toBe('pic.png');
    expect(sanitizeAttachmentFilename('C:\\temp\\dir\\sticker.gif')).toBe('sticker.gif');
    expect(sanitizeAttachmentFilename('..')).toBeUndefined();
    expect(sanitizeAttachmentFilename('/')).toBeUndefined();

    const attNorm = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 1,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_ATT',
          group_openid: 'G_ATT',
          timestamp: now,
          content: '',
          author: { id: 'AUTH_ID_ONLY', member_nickname: '仅名片' },
          attachments: [
            {
              content_type: 'image/png',
              url: 'https://multimedia.nt.qq.com.cn/a.png',
              filename: '../../dir/\u0001test.png',
              width: -10,
              height: 12.5,
              size: 9_000_000_000,
            },
            {
              content_type: 'image/png',
              url: 'https://multimedia.nt.qq.com.cn/b.png',
              width: 200_000,
              height: 100,
              size: 2048,
            },
          ],
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
    });
    expect(attNorm!.message.sender).toEqual({
      userId: 'AUTH_ID_ONLY',
      nickname: '仅名片',
      card: '仅名片',
    });
    expect(attNorm!.message.segments[0]).toMatchObject({
      type: 'image',
      filename: 'test.png',
      contentType: 'image/png',
    });
    expect((attNorm!.message.segments[0] as { width?: number }).width).toBeUndefined();
    expect((attNorm!.message.segments[0] as { height?: number }).height).toBeUndefined();
    expect((attNorm!.message.segments[0] as { size?: number }).size).toBeUndefined();
    expect((attNorm!.message.segments[1] as { width?: number }).width).toBeUndefined();
    expect((attNorm!.message.segments[1] as { height?: number }).height).toBe(100);
    expect((attNorm!.message.segments[1] as { size?: number }).size).toBe(2048);

    // 3. parseQqbotTimestampMs: < 1e12 treated as seconds; drift > 1 day falls back + warns
    const tsWarnings: string[] = [];
    const secTs = Math.floor(now / 1000);
    expect(parseQqbotTimestampMs(secTs, now, { onWarn: (w) => tsWarnings.push(w) })).toBe(
      secTs * 1000,
    );
    expect(tsWarnings).toHaveLength(0);

    expect(parseQqbotTimestampMs(100, now, { onWarn: (w) => tsWarnings.push(w) })).toBe(now);
    expect(
      parseQqbotTimestampMs('2099-01-01T00:00:00Z', now, { onWarn: (w) => tsWarnings.push(w) }),
    ).toBe(now);
    expect(tsWarnings).toHaveLength(2);

    expect(parseQqbotTimestampDetailed(secTs, now)).toEqual({
      timestampMs: secTs * 1000,
      isFallback: false,
    });
    expect(parseQqbotTimestampDetailed(undefined, now)).toEqual({
      timestampMs: now,
      isFallback: true,
      fallbackReason: 'missing',
    });
    expect(parseQqbotTimestampDetailed('   ', now)).toEqual({
      timestampMs: now,
      isFallback: true,
      fallbackReason: 'missing',
    });
    expect(parseQqbotTimestampDetailed(0, now)).toEqual({
      timestampMs: now,
      isFallback: true,
      fallbackReason: 'invalid',
    });
    expect(parseQqbotTimestampDetailed('not-a-timestamp', now)).toEqual({
      timestampMs: now,
      isFallback: true,
      fallbackReason: 'invalid',
    });
    expect(parseQqbotTimestampDetailed('1970-01-01T00:00:00Z', now)).toEqual({
      timestampMs: now,
      isFallback: true,
      fallbackReason: 'invalid',
    });
    expect(parseQqbotTimestampDetailed('2099-01-01T00:00:00Z', now)).toEqual({
      timestampMs: now,
      isFallback: true,
      fallbackReason: 'drift',
    });

    // 4. Malformed author / non-string content combinations
    expect(
      normalizeQqbotGroupMessageEvent({
        event: {
          op: QQBOT_OP_DISPATCH,
          s: 1,
          t: 'GROUP_MESSAGE_CREATE',
          receivedAt: now,
          d: { id: 'M_NO_AUTH', group_openid: 'G1', content: 123 },
        },
        selfUserId: 'BOT',
        msgIdxMap: map,
      }),
    ).toBeNull();
    expect(
      normalizeQqbotGroupMessageEvent({
        event: {
          op: QQBOT_OP_DISPATCH,
          s: 1,
          t: 'GROUP_MESSAGE_CREATE',
          receivedAt: now,
          d: {
            id: 'M_BAD_CONTENT',
            group_openid: 'G1',
            content: { bad: true },
            author: { member_openid: 'U1' },
          },
        },
        selfUserId: 'BOT',
        msgIdxMap: map,
      })?.message.segments,
    ).toEqual([]);
  });

  it('b41.61 item 3: treats boolean true, string "true", and number 1 on author.bot as isBot=true', () => {
    const map = new QqbotMsgIdxMap();
    const now = 1_765_000_000_000;
    for (const [idx, rawBot] of [true, 'true', ' TRUE ', 1, '1'].entries()) {
      const normalized = normalizeQqbotGroupMessageEvent({
        event: {
          op: QQBOT_OP_DISPATCH,
          s: idx + 1,
          t: 'GROUP_MESSAGE_CREATE',
          receivedAt: now,
          d: {
            id: `M_BOT_FLEX_${idx}`,
            group_openid: 'G1',
            content: 'hi',
            author: { member_openid: `U_BOT_${idx}`, username: 'B', bot: rawBot },
          },
        },
        selfUserId: 'BOT',
        msgIdxMap: map,
      });
      expect(normalized?.message.sender.isBot).toBe(true);
    }

    for (const [idx, rawNonBot] of [false, 'false', 0, '0', undefined, null].entries()) {
      const normalized = normalizeQqbotGroupMessageEvent({
        event: {
          op: QQBOT_OP_DISPATCH,
          s: 100 + idx,
          t: 'GROUP_MESSAGE_CREATE',
          receivedAt: now,
          d: {
            id: `M_HUMAN_FLEX_${idx}`,
            group_openid: 'G1',
            content: 'hi',
            author: { member_openid: `U_H_${idx}`, username: 'H', bot: rawNonBot },
          },
        },
        selfUserId: 'BOT',
        msgIdxMap: map,
      });
      expect(normalized?.message.sender.isBot).toBeUndefined();
    }
  });

  it('b41.75 defect 1: sets subType="sticker" on single image attachment when faceType=6 with empty ext text, and leaves other faceType or multi-attachment unmarked', () => {
    const map = new QqbotMsgIdxMap();
    const now = 1_765_000_000_000;
    const emptyExtB64 = Buffer.from(JSON.stringify({ text: '' }), 'utf8').toString('base64');
    const namedExtB64 = Buffer.from(JSON.stringify({ text: '微笑' }), 'utf8').toString('base64');
    const url = 'https://multimedia.nt.qq.com.cn/download?appid=1&fileid=sticker1&rkey=fake&spec=0';

    // 1. faceType=6 with empty ext + 1 image attachment -> image segment with subType="sticker"
    const stickerMsg = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 1,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_STICKER_F6',
          group_openid: 'G1',
          timestamp: '2026-12-08T12:00:00+08:00',
          content: `<faceType=6,faceId="0",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_1', username: 'Alice' },
          attachments: [
            {
              content_type: 'image/jpeg',
              filename: 'meme.jpg',
              url,
              width: 240,
              height: 240,
              size: 12345,
            },
          ],
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
    });
    expect(stickerMsg).not.toBeNull();
    expect(stickerMsg!.message.segments).toHaveLength(1);
    expect(stickerMsg!.message.segments[0]).toMatchObject({
      type: 'image',
      subType: 'sticker',
      contentType: 'image/jpeg',
      url,
    });

    // 2. faceType=6 with non-empty ext text + 1 image attachment -> NOT marked as sticker
    const namedFaceMsg = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_NON_EMPTY_EXT',
          group_openid: 'G1',
          content: `<faceType=6,faceId="14",ext="${namedExtB64}">`,
          author: { member_openid: 'U_1', username: 'Alice' },
          attachments: [{ content_type: 'image/jpeg', url }],
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
    });
    const namedImgSeg = namedFaceMsg!.message.segments.find((s) => s.type === 'image');
    expect(namedImgSeg).toBeDefined();
    expect(namedImgSeg?.type === 'image' ? namedImgSeg.subType : undefined).toBeUndefined();

    // 3. faceType=1 with empty ext + 1 image attachment -> NOT marked as sticker
    const face1Msg = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 3,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_FACE1',
          group_openid: 'G1',
          content: `<faceType=1,faceId="99",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_1', username: 'Alice' },
          attachments: [{ content_type: 'image/jpeg', url }],
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
    });
    expect(face1Msg!.message.segments).toHaveLength(1);
    expect(face1Msg!.message.segments[0]).toMatchObject({ type: 'image' });
    expect(
      face1Msg!.message.segments[0]?.type === 'image'
        ? face1Msg!.message.segments[0].subType
        : undefined,
    ).toBeUndefined();

    // 4. faceType=6 with empty ext + multiple image attachments -> NOT marked as sticker
    const multiImgMsg = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 4,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_MULTI_IMG',
          group_openid: 'G1',
          content: `<faceType=6,faceId="0",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_1', username: 'Alice' },
          attachments: [
            { content_type: 'image/jpeg', url: `${url}&i=1` },
            { content_type: 'image/jpeg', url: `${url}&i=2` },
          ],
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
    });
    for (const seg of multiImgMsg!.message.segments) {
      if (seg.type === 'image') {
        expect(seg.subType).toBeUndefined();
      }
    }

    // 5. faceType=6 with empty ext + 1 image + 1 non-image attachment -> NOT marked as sticker
    const mixedAttMsg = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 5,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: now,
        d: {
          id: 'M_MIXED_ATT',
          group_openid: 'G1',
          content: `<faceType=6,faceId="0",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_1', username: 'Alice' },
          attachments: [
            { content_type: 'image/jpeg', url },
            { content_type: 'application/octet-stream', filename: 'other.bin' },
          ],
        },
      },
      selfUserId: 'BOT',
      msgIdxMap: map,
      nowMs: now,
    });
    const mixedImgSeg = mixedAttMsg!.message.segments.find((s) => s.type === 'image');
    expect(mixedImgSeg?.type === 'image' ? mixedImgSeg.subType : undefined).toBeUndefined();

    expect(
      isQqbotPlatformStickerHint({
        emptyExtFaceHints: [{ faceType: '6', faceId: '0' }],
        totalAttachmentCount: 1,
        imageAttachmentCount: 1,
      }),
    ).toBe(true);
    expect(
      isQqbotPlatformStickerHint({
        emptyExtFaceHints: [{ faceType: '6', faceId: '0' }],
        totalAttachmentCount: 2,
        imageAttachmentCount: 2,
      }),
    ).toBe(false);
  });

  it('b41.103: expands <@id> mentions inside external_reply quote previews, exposes READY selfDisplayName, and restricts getMemberInfo to bounded same-group live gateway speakers', async () => {
    const fakeEnv = await startFakeQqbotEnv();
    const clock = new ManualClock(1_765_000_000_000);
    const events: AdapterEvent[] = [];

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_ID',
      clientSecretForTests: 'FAKE_SECRET',
      readAllMessages: true,
      clock,
      unsafeApiBaseUrlForTests: fakeEnv.apiBaseUrl,
      recentMemberMaxPerGroup: 2,
      recentMemberMaxGroups: 2,
      recentMemberTtlMs: 10_000,
    });
    const waitForEvent = async (
      predicate: () => boolean,
      label: string,
      timeoutMs = 3_000,
    ): Promise<void> => {
      if (predicate()) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          unsubWait();
          reject(new Error(`Timeout waiting for ${label}`));
        }, timeoutMs);
        const unsubWait = adapter.onEvent(() => {
          if (predicate()) {
            clearTimeout(timer);
            unsubWait();
            resolve();
          }
        });
      });
    };
    const unsub = adapter.onEvent((ev) => {
      events.push(ev);
    });

    try {
      await adapter.start();
      // READY username 'FakeBot' -> exposed dynamically via selfDisplayName
      expect(adapter.selfDisplayName).toBe('FakeBot');

      // Group G1 receives live speaker events for GAME_BOT and ALICE, plus an external quote expanding <@...> mentions
      fakeEnv.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'M_GAME_SPEAK',
          group_openid: 'G1',
          msg_idx: 'IDX_GAME_SPEAK',
          timestamp: '2025-12-11T10:00:00+08:00',
          content: '今天签到成功啦',
          author: { member_openid: 'GAME_BOT', username: '游戏助手', bot: true },
        },
        2,
      );
      fakeEnv.pushDispatch(
        'GROUP_AT_MESSAGE_CREATE',
        {
          id: 'M_QUOTE_INVITE',
          group_openid: 'G1',
          msg_idx: 'IDX_QUOTE_INVITE',
          timestamp: '2025-12-11T10:00:05+08:00',
          content: '<@FAKE_BOT_READY_ID> 你也签一个',
          author: { member_openid: 'ALICE', username: 'Alice' },
          mentions: [
            { id: 'FAKE_BOT_READY_ID', username: 'FakeBot', is_you: true },
            {
              id: 'MENTION_ONLY_STRANGER',
              member_openid: 'MENTION_ONLY_STRANGER',
              username: '路人',
            },
          ],
          message_scene: {
            ext: ['ref_msg_idx=IDX_EXTERNAL_OLD'],
          },
          msg_elements: [
            {
              type: 1,
              parallel_message: {
                text: '<@GAME_BOT> 签到 并提醒 <@FAKE_BOT_READY_ID>',
                mentions: [{ member_openid: 'GAME_BOT', username: '游戏助手' }],
              },
            },
          ],
        },
        3,
      );

      await waitForEvent(
        () =>
          events.some(
            (e) => e.type === 'message.created' && e.message.messageId === 'M_GAME_SPEAK',
          ) &&
          events.some(
            (e) => e.type === 'message.created' && e.message.messageId === 'M_QUOTE_INVITE',
          ),
        'M_GAME_SPEAK and M_QUOTE_INVITE',
      );

      const msgEvents = events.filter((e) => e.type === 'message.created');
      expect(msgEvents.length).toBeGreaterThanOrEqual(2);
      const quoteMsg = msgEvents.find((e) => e.message.messageId === 'M_QUOTE_INVITE')?.message;
      expect(quoteMsg).toBeDefined();
      const extReplySeg = quoteMsg?.segments.find(
        (s) => s.type === 'unknown' && s.originalType === 'external_reply',
      );
      expect(extReplySeg?.type === 'unknown' ? extReplySeg.raw : undefined).toMatchObject({
        segmentRaw: {
          preview: '@游戏助手 签到 并提醒 @你',
        },
      });

      // Zero extra HTTP GET calls for getMemberInfo; verified strictly from live gateway speakers in same group
      const callsBeforeLookup = fakeEnv.httpCalls.length;
      const gameInfo = await adapter.getMemberInfo('G1', 'GAME_BOT');
      const aliceInfo = await adapter.getMemberInfo('G1', 'ALICE');
      const mentionOnlyInfo = await adapter.getMemberInfo('G1', 'MENTION_ONLY_STRANGER');
      const crossGroupInfo = await adapter.getMemberInfo('G2', 'GAME_BOT');
      expect(fakeEnv.httpCalls.length).toBe(callsBeforeLookup);

      expect(gameInfo).toMatchObject({ groupId: 'G1', userId: 'GAME_BOT', nickname: '游戏助手' });
      expect(aliceInfo).toMatchObject({ groupId: 'G1', userId: 'ALICE', nickname: 'Alice' });
      expect(mentionOnlyInfo).toBeNull();
      expect(crossGroupInfo).toBeNull();

      // Bounded per-group LRU (maxPerGroup=2): adding a 3rd speaker in G1 evicts oldest (GAME_BOT)
      fakeEnv.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'M_BOB_SPEAK',
          group_openid: 'G1',
          msg_idx: 'IDX_BOB',
          timestamp: '2025-12-11T10:00:08+08:00',
          content: '来了',
          author: { member_openid: 'BOB', username: 'Bob' },
        },
        4,
      );
      await waitForEvent(
        () =>
          events.some((e) => e.type === 'message.created' && e.message.messageId === 'M_BOB_SPEAK'),
        'M_BOB_SPEAK',
      );
      expect(await adapter.getMemberInfo('G1', 'GAME_BOT')).toBeNull();
      expect(await adapter.getMemberInfo('G1', 'ALICE')).not.toBeNull();
      expect(await adapter.getMemberInfo('G1', 'BOB')).not.toBeNull();

      // GROUP_DEL_ROBOT clears that group's speaker cache
      fakeEnv.pushDispatch(
        'GROUP_DEL_ROBOT',
        {
          group_openid: 'G1',
          timestamp: Date.now(),
          op_member_openid: 'ADMIN',
        },
        5,
      );
      await waitForEvent(
        () => events.some((e) => e.type === 'group.sendabilityChanged' && e.groupId === 'G1'),
        'GROUP_DEL_ROBOT G1',
      );
      expect(await adapter.getMemberInfo('G1', 'ALICE')).toBeNull();
      expect(await adapter.getMemberInfo('G1', 'BOB')).toBeNull();

      // TTL expiration clears stale entries
      fakeEnv.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'M_TTL_TEST',
          group_openid: 'G3',
          timestamp: '2025-12-11T10:00:09+08:00',
          content: '测试 TTL',
          author: { member_openid: 'CAROL', username: 'Carol' },
        },
        6,
      );
      await waitForEvent(
        () =>
          events.some((e) => e.type === 'message.created' && e.message.messageId === 'M_TTL_TEST'),
        'M_TTL_TEST',
      );
      expect(await adapter.getMemberInfo('G3', 'CAROL')).not.toBeNull();
      await clock.advanceBy(10_001);
      expect(await adapter.getMemberInfo('G3', 'CAROL')).toBeNull();
    } finally {
      unsub();
      await adapter.stop();
    }
  });
});
