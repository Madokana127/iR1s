import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE,
  DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY,
  DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QqbotAdapter,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  APP_SLUG,
  DEFAULT_QQBOT_CONFIG,
  ENV_PREFIX,
  createDefaultBehaviorConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  loadConfig,
} from '../src/config/index.js';
import { UnknownOutcomeError, type AdapterEvent } from '../src/core/adapter.js';
import { SpeakGate } from '../src/core/gate.js';
import { markResolvedReplyTarget, type ResponderTurnResult } from '../src/core/responder.js';
import { DailySendLedger, SendScheduler } from '../src/core/send.js';
import { GroupSession } from '../src/core/session.js';
import { SqliteStore } from '../src/store/sqlite-store.js';

interface RecordedHttpCall {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly body: Record<string, unknown> | null;
}

type FakeRouteResult =
  | {
      readonly status: number;
      readonly headers?: Record<string, string>;
      readonly body: unknown;
    }
  | 'timeout'
  | 'disconnect';

type FakeQqbotHandlers = {
  heartbeatIntervalMs?: number;
  onMessagePost?: (
    reqBody: Record<string, unknown>,
    call: RecordedHttpCall,
    index: number,
  ) => FakeRouteResult | Promise<FakeRouteResult>;
  onFilePost?: (
    reqBody: Record<string, unknown>,
    call: RecordedHttpCall,
    index: number,
  ) => FakeRouteResult | Promise<FakeRouteResult>;
};

let sharedServerPromise: Promise<{
  reset: (handlers?: FakeQqbotHandlers) => {
    apiBaseUrl: string;
    httpCalls: RecordedHttpCall[];
    messagePosts: RecordedHttpCall[];
    filePosts: RecordedHttpCall[];
    pushDispatch: (t: string, d: unknown, s: number) => void;
    close: () => Promise<void>;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedFakeQqbotServer() {
  const httpCalls: RecordedHttpCall[] = [];
  const messagePosts: RecordedHttpCall[] = [];
  const filePosts: RecordedHttpCall[] = [];
  let tokenCounter = 0;
  let currentHandlers: FakeQqbotHandlers | undefined;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const wssAddr = wss.address();
  if (wssAddr === null || typeof wssAddr === 'string') {
    throw new Error('Unexpected wss addr');
  }
  const wsUrl = `ws://127.0.0.1:${wssAddr.port}/websocket`;
  const wsClients: import('ws').WebSocket[] = [];

  wss.on('connection', (ws) => {
    wsClients.push(ws);
    ws.send(
      JSON.stringify({
        op: QQBOT_OP_HELLO,
        d: { heartbeat_interval: currentHandlers?.heartbeatIntervalMs ?? 60_000 },
      }),
    );
    ws.on('message', (raw) => {
      const parsed = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as { op: number };
      if (parsed.op === QQBOT_OP_IDENTIFY) {
        ws.send(
          JSON.stringify({
            op: QQBOT_OP_DISPATCH,
            s: 1,
            t: 'READY',
            d: {
              version: 1,
              session_id: 'fake-session-m53',
              user: { id: 'FAKE_BOT_ID', username: 'FakeBot', bot: true },
              shard: [0, 1],
            },
          }),
        );
      } else if (parsed.op === QQBOT_OP_HEARTBEAT) {
        ws.send(JSON.stringify({ op: QQBOT_OP_HEARTBEAT_ACK }));
      }
    });
  });

  const httpServer = http.createServer((req, res) => {
    const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const rawStr = Buffer.concat(chunks).toString('utf8');
        let parsedBody: Record<string, unknown> | null = null;
        if (rawStr.length > 0) {
          try {
            parsedBody = JSON.parse(rawStr) as Record<string, unknown>;
          } catch {
            parsedBody = null;
          }
        }
        const call: RecordedHttpCall = {
          method: req.method ?? 'GET',
          path: reqPath,
          ...(req.headers.authorization !== undefined
            ? { authorization: req.headers.authorization }
            : {}),
          body: parsedBody,
        };
        httpCalls.push(call);

        if (req.method === 'POST' && reqPath === '/app/getAppAccessToken') {
          tokenCounter += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: `FAKE_ACCESS_TOKEN_${tokenCounter}`,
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
        if (req.method === 'POST' && /^\/v2\/groups\/[^/]+\/files$/.test(reqPath)) {
          filePosts.push(call);
          const idx = filePosts.length;
          const result: FakeRouteResult = currentHandlers?.onFilePost
            ? await currentHandlers.onFilePost(parsedBody ?? {}, call, idx)
            : {
                status: 200,
                body: {
                  file_uuid: `FAKE_FILE_UUID_${idx}`,
                  file_info: `FAKE_FILE_INFO_${idx}`,
                  ttl: 120,
                  raw_url: `https://fake-cos.invalid/raw-secret-${idx}?sign=SHOULD_NOT_LEAK`,
                },
              };
          if (result === 'timeout') {
            return;
          }
          if (result === 'disconnect') {
            res.socket?.destroy();
            return;
          }
          res.writeHead(result.status, {
            'Content-Type': 'application/json',
            ...(result.headers ?? {}),
          });
          res.end(JSON.stringify(result.body));
          return;
        }
        if (req.method === 'POST' && /^\/v2\/groups\/[^/]+\/messages$/.test(reqPath)) {
          messagePosts.push(call);
          const idx = messagePosts.length;
          const result: FakeRouteResult = currentHandlers?.onMessagePost
            ? await currentHandlers.onMessagePost(parsedBody ?? {}, call, idx)
            : {
                status: 200,
                body: {
                  id: `FAKE_OUT_MSG_${idx}`,
                  timestamp: '2026-12-06T12:00:00+08:00',
                  ext_info: { ref_idx: `REFIDX_OUT_${idx}` },
                },
              };
          if (result === 'timeout') {
            return;
          }
          if (result === 'disconnect') {
            res.socket?.destroy();
            return;
          }
          res.writeHead(result.status, {
            'Content-Type': 'application/json',
            ...(result.headers ?? {}),
          });
          res.end(JSON.stringify(result.body));
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const httpAddr = httpServer.address();
  if (httpAddr === null || typeof httpAddr === 'string') {
    throw new Error('Unexpected http addr');
  }
  const apiBaseUrl = `http://127.0.0.1:${httpAddr.port}`;

  const clearState = (handlers?: FakeQqbotHandlers): void => {
    for (const client of wss.clients) {
      client.terminate();
    }
    wsClients.length = 0;
    httpCalls.length = 0;
    messagePosts.length = 0;
    filePosts.length = 0;
    tokenCounter = 0;
    currentHandlers = handlers;
  };

  return {
    reset: (handlers?: FakeQqbotHandlers) => {
      clearState(handlers);
      return {
        apiBaseUrl,
        httpCalls,
        messagePosts,
        filePosts,
        pushDispatch: (t: string, d: unknown, s: number) => {
          const ws = wsClients[wsClients.length - 1];
          if (!ws) throw new Error('No WS client');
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
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

afterAll(async () => {
  if (sharedServerPromise !== null) {
    const shared = await sharedServerPromise;
    sharedServerPromise = null;
    await shared.shutdown();
  }
});

async function startFakeQqbotServer(handlers?: FakeQqbotHandlers) {
  if (sharedServerPromise === null) {
    sharedServerPromise = createSharedFakeQqbotServer();
  }
  const shared = await sharedServerPromise;
  return shared.reset(handlers);
}

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-qqbot-out-`)));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function waitForCondition(
  predicate: () => boolean,
  label: string,
  maxMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`等待条件超时: ${label}`);
}

describe('QQ Bot M5-3 outbound send path (off by default, strict binding, idempotency, error map, media, budget)', () => {
  it('defaults allowSend=false with zero send requests, requires non-empty allowlist when enabled, and enforces group allowlist', async () => {
    const server = await startFakeQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];

    try {
      // 1. Default allowSend (omitted -> false): zero send/upload HTTP requests
      const roAdapter = new QqbotAdapter({
        appId: 'FAKE_APP',
        clientSecretForTests: 'FAKE_SECRET_1',
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
      });
      await roAdapter.start();
      expect(roAdapter.isSendEnabled).toBe(false);
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_RO_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'hi',
          author: { member_openid: 'FAKE_U1', username: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => roAdapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'roAdapter inbound token',
      );
      await expect(
        roAdapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_RO_1',
          segments: [{ type: 'text', text: 'forbidden send' }],
        }),
      ).rejects.toMatchObject({ reason: 'capability_unsupported', retryable: false });
      expect(server.messagePosts).toHaveLength(0);
      expect(server.filePosts).toHaveLength(0);
      await roAdapter.stop();

      // 2. allowSend=true with empty allowlist refuses start()
      const emptyAllowAdapter = new QqbotAdapter({
        appId: 'FAKE_APP',
        clientSecretForTests: 'FAKE_SECRET_1',
        allowSend: true,
        allowedGroups: [],
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      await expect(emptyAllowAdapter.start()).rejects.toThrow(/allowlist/);

      // 3. allowSend=true rejects groups outside allowlist with zero HTTP calls
      const allowAdapter = new QqbotAdapter({
        appId: 'FAKE_APP',
        clientSecretForTests: 'FAKE_SECRET_1',
        allowSend: true,
        allowedGroups: ['FAKE_GROUP_1'],
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      await allowAdapter.start();
      await expect(
        allowAdapter.sendGroupMessage('UNLISTED_GROUP', {
          segments: [{ type: 'text', text: 'nope' }],
        }),
      ).rejects.toMatchObject({ reason: 'unauthorized', retryable: false });
      expect(server.messagePosts).toHaveLength(0);
      await allowAdapter.stop();
    } finally {
      await server.close();
    }
  });

  it('sends text with incrementing msg_seq (1..5), handles @ and message_reference, updates msgIdxMap, and NEVER borrows another message msg_id', async () => {
    const server = await startFakeQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP',
      clientSecretForTests: 'FAKE_SECRET_2',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await adapter.start();

      // Push two messages: MSG_A and MSG_B
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_A',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'question',
          author: { member_openid: 'FAKE_MEMBER_1', username: 'U1' },
          message_scene: { source: 'default', ext: ['msg_idx=REFIDX_IN_A'] },
        },
        2,
      );
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_B',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:01+08:00',
          content: 'other msg',
          author: { member_openid: 'FAKE_MEMBER_2', username: 'U2' },
          message_scene: { source: 'default', ext: ['msg_idx=REFIDX_IN_B'] },
        },
        3,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 2,
        'MSG_A and MSG_B registered',
      );

      // Send 5 messages bound to MSG_A: msg_seq must increment 1..5; ordinary @ with matching
      // native replyTarget omits raw <@uid> and uses message_reference, unknown replyTo omitted safely.
      const res1 = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_A',
        replyTo: 'MSG_A',
        idempotencyKey: 'k-1',
        segments: [
          { type: 'at', userId: 'FAKE_MEMBER_1' },
          { type: 'text', text: '收到啦' },
        ],
      });
      expect(res1.status).toBe('confirmed');
      expect(res1.messageId).toBe('FAKE_OUT_MSG_1');
      expect(server.messagePosts[0]?.body).toEqual({
        msg_type: 0,
        content: '收到啦',
        msg_id: 'MSG_A',
        msg_seq: 1,
        message_reference: { message_id: 'REFIDX_IN_A' },
      });
      // Bot's own returned ext_info.ref_idx is stored in msgIdxMap for later self-quoting
      expect(adapter.getMsgIdxMap().getMsgIdx('FAKE_GROUP_1', 'FAKE_OUT_MSG_1', clock.now())).toBe(
        'REFIDX_OUT_1',
      );

      for (let seq = 2; seq <= 5; seq += 1) {
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_A',
          replyTo: seq === 2 ? 'FAKE_OUT_MSG_1' : 'UNKNOWN_OR_TMP_ID',
          idempotencyKey: `k-${seq}`,
          segments: [{ type: 'text', text: `seg-${seq}` }],
        });
      }
      expect(server.messagePosts[1]?.body?.['message_reference']).toEqual({
        message_id: 'REFIDX_OUT_1',
      });
      expect(server.messagePosts[2]?.body?.['message_reference']).toBeUndefined();
      expect(server.messagePosts.map((p) => p.body?.['msg_seq'])).toEqual([1, 2, 3, 4, 5]);
      expect(server.messagePosts.every((p) => p.body?.['msg_id'] === 'MSG_A')).toBe(true);

      // 6th send bound to MSG_A MUST reject with invalid_passive_token and NEVER borrow MSG_B!
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_A',
          idempotencyKey: 'k-6',
          segments: [{ type: 'text', text: 'exceeds 5' }],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_passive_token', retryable: false });
      expect(server.messagePosts).toHaveLength(5);
      // MSG_B remains untouched with 5 uses
      expect(adapter.getSendPolicy('FAKE_GROUP_1', { passiveToken: 'MSG_B' })).toMatchObject({
        mode: 'passive-only',
        passiveToken: { token: 'MSG_B', remainingUses: 5 },
      });

      // Reject @all and unsupported segment types without HTTP call
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_B',
          segments: [
            { type: 'at', userId: 'all' },
            { type: 'text', text: 'hi' },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_B',
          segments: [{ type: 'sticker', summary: '[害羞]' }],
        }),
      ).rejects.toMatchObject({ reason: 'capability_unsupported', retryable: false });
      expect(server.messagePosts).toHaveLength(5);
    } finally {
      await adapter.stop();
      await server.close();
    }
  });

  it('reuses exact (msg_id, msg_seq) on SendScheduler retry, confirms 40054005 on retry without msgIdxMap write, rejects first-attempt 40054005, and never retries proactive UnknownOutcomeError', async () => {
    let scenario: '504_then_dedup' | 'first_40054005' | 'timeout_then_dedup' | 'proactive_504' =
      '504_then_dedup';
    let callIdx = 0;

    const server = await startFakeQqbotServer({
      onMessagePost: () => {
        callIdx += 1;
        if (scenario === '504_then_dedup') {
          if (callIdx === 1) {
            return { status: 504, body: { message: 'gateway timeout' } };
          }
          return {
            status: 400,
            body: { err_code: 40054005, message: 'duplicate msg_seq' },
          };
        }
        if (scenario === 'first_40054005') {
          return {
            status: 400,
            body: { err_code: 40054005, message: 'unexpected dedup collision' },
          };
        }
        if (scenario === 'timeout_then_dedup') {
          if (callIdx === 1) {
            return 'timeout';
          }
          return {
            status: 400,
            body: { err_code: 40054005, message: 'duplicate msg_seq' },
          };
        }
        return { status: 504, body: { message: 'proactive 504' } };
      },
    });

    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP',
      clientSecretForTests: 'FAKE_SECRET_3',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      maxPassiveRepliesPerMsg: 1, // test exact boundary where attempt 1 drops remainingUses to 0!
      httpTimeoutMs: 1_000,
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: (l) => logs.push(l),
      errorOut: (l) => logs.push(l),
    });

    try {
      await adapter.start();

      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IDEMP_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'hi',
          author: { member_openid: 'FAKE_U1' },
        },
        2,
      );
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IDEMP_2',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:01+08:00',
          content: 'hi2',
          author: { member_openid: 'FAKE_U1' },
        },
        3,
      );
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IDEMP_3',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:02+08:00',
          content: 'hi3',
          author: { member_openid: 'FAKE_U1' },
        },
        4,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 3,
        'MSG_IDEMP_1..3 registered',
      );

      const scheduler = new SendScheduler({
        adapter,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
        clock,
      });

      // 1) 504 -> SendScheduler retries once with SAME (msg_id, msg_seq) -> 40054005 confirms
      scenario = '504_then_dedup';
      callIdx = 0;
      const retrySleepsBefore1 = clock.sleepHistory.filter((d) => d === 100).length;
      const h1 = scheduler.submitPlan({
        planId: 'p-dedup-1',
        groupId: 'FAKE_GROUP_1',
        passiveToken: 'MSG_IDEMP_1',
        retryDelayMs: 100,
        segments: [{ message: { segments: [{ type: 'text', text: 'first' }] } }],
      });
      await waitForCondition(
        () => clock.sleepHistory.filter((d) => d === 100).length > retrySleepsBefore1,
        '504 retry sleep scheduled',
      );
      await clock.advanceBy(100);
      const r1 = await h1.done;
      expect(r1.status).toBe('confirmed');
      expect(r1.segments[0]).toMatchObject({
        status: 'confirmed',
        messageId: 'dedup:MSG_IDEMP_1:1',
      });
      expect(
        server.messagePosts.slice(0, 2).map((c) => [c.body?.['msg_id'], c.body?.['msg_seq']]),
      ).toEqual([
        ['MSG_IDEMP_1', 1],
        ['MSG_IDEMP_1', 1],
      ]);
      expect(
        adapter.getMsgIdxMap().getMsgIdx('FAKE_GROUP_1', 'dedup:MSG_IDEMP_1:1', clock.now()),
      ).toBeUndefined();
      expect(logs.join('\n')).toContain('40054005');

      // 2) HTTP timeout (1000ms < ackTimeoutMs) -> retries once -> 40054005 confirms
      scenario = 'timeout_then_dedup';
      callIdx = 0;
      const httpSleepsBeforeTimeout = clock.sleepHistory.filter((d) => d === 1_000).length;
      const retrySleepsBefore2 = clock.sleepHistory.filter((d) => d === 100).length;
      const h2 = scheduler.submitPlan({
        planId: 'p-dedup-2',
        groupId: 'FAKE_GROUP_1',
        passiveToken: 'MSG_IDEMP_2',
        retryDelayMs: 100,
        segments: [{ message: { segments: [{ type: 'text', text: 'second' }] } }],
      });
      await waitForCondition(
        () =>
          server.messagePosts.length >= 3 &&
          clock.sleepHistory.filter((d) => d === 1_000).length > httpSleepsBeforeTimeout,
        'http timeout timer scheduled',
      );
      await clock.advanceBy(1_000);
      await waitForCondition(
        () => clock.sleepHistory.filter((d) => d === 100).length > retrySleepsBefore2,
        'timeout retry delay scheduled',
      );
      await clock.advanceBy(100);
      const r2 = await h2.done;
      expect(r2.status).toBe('confirmed');
      expect(r2.segments[0]).toMatchObject({ messageId: 'dedup:MSG_IDEMP_2:1' });

      // 3) Unexpected 40054005 on FIRST attempt throws invalid_message (not confirmed!)
      scenario = 'first_40054005';
      callIdx = 0;
      const r3 = await scheduler.submitPlan({
        planId: 'p-first-dedup',
        groupId: 'FAKE_GROUP_1',
        passiveToken: 'MSG_IDEMP_3',
        segments: [{ message: { segments: [{ type: 'text', text: 'collision' }] } }],
      }).done;
      expect(r3.status).toBe('rejected');
      expect(r3.failureReason).toBe('invalid_message');
    } finally {
      await adapter.stop();
    }

    // 4) Proactive message (free mode, no msg_id) on 504 MUST NOT be retried!
    const freeAdapter = new QqbotAdapter({
      appId: 'FAKE_APP',
      clientSecretForTests: 'FAKE_SECRET_3',
      allowSend: true,
      sendMode: 'free',
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });
    try {
      await freeAdapter.start();
      scenario = 'proactive_504';
      const postsBefore = server.messagePosts.length;
      const freeScheduler = new SendScheduler({
        adapter: freeAdapter,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
        clock,
      });
      const rPro = await freeScheduler.submitPlan({
        planId: 'p-proactive-504',
        groupId: 'FAKE_GROUP_1',
        segments: [{ message: { segments: [{ type: 'text', text: 'proactive' }] } }],
      }).done;
      expect(rPro.status).toBe('unknown');
      expect(server.messagePosts.length - postsBefore).toBe(1);
    } finally {
      await freeAdapter.stop();
      await server.close();
    }
  });

  it('maps all C.5 error codes accurately (304023/304024 pending audit, 40034004 retry, 429/rate limit, risk, muted/removed events, token refresh, fallback other)', async () => {
    let nextResp: FakeRouteResult = { status: 200, body: {} };
    const server = await startFakeQqbotServer({
      onMessagePost: () => nextResp,
    });
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];
    const emittedEvents: AdapterEvent[] = [];

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP',
      clientSecretForTests: 'FAKE_SECRET_4',
      allowSend: true,
      sendMode: 'free',
      autoDowngradeToPassiveOnDenied: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: (l) => logs.push(l),
      errorOut: (l) => logs.push(l),
    });
    adapter.onEvent((ev) => {
      emittedEvents.push(ev);
    });

    try {
      await adapter.start();

      // Inject three inbound messages (each strictly staying within default 5 passive uses)
      for (const [idx, id] of ['MSG_ERR_1', 'MSG_ERR_2', 'MSG_ERR_3'].entries()) {
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id,
            group_openid: 'FAKE_GROUP_1',
            timestamp: `2026-12-06T12:00:0${idx}+08:00`,
            content: `test-${idx}`,
            author: { member_openid: 'FAKE_U1' },
          },
          2 + idx,
        );
      }
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 3,
        'MSG_ERR_1..3 registered',
      );

      const scheduler = new SendScheduler({
        adapter,
        config: {
          ...createDefaultSendConfig(),
          accountPerMinute: 100,
          groupPerMinute: 100,
          pauseOnRateLimitMs: 10_000,
        },
        clock,
      });

      // 1) 304023 & 304024 -> pending_manual_audit UnknownOutcomeError (no retry, no global pause)
      for (const code of [304023, 304024]) {
        const beforeCount = server.messagePosts.length;
        nextResp = {
          status: 400,
          body: { err_code: code, message: 'pending audit', trace_id: `TRACE_${code}` },
        };
        const res = await scheduler.submitPlan({
          groupId: 'FAKE_GROUP_1',
          passiveToken: 'MSG_ERR_1',
          segments: [{ message: { segments: [{ type: 'text', text: `audit-${code}` }] } }],
        }).done;
        expect(res.status).toBe('unknown');
        expect(res.failureReason).toBe('pending_manual_audit');
        expect(server.messagePosts.length - beforeCount).toBe(1);
        expect(scheduler.getQuotaStatus('FAKE_GROUP_1').paused).toBe(false);
        expect(logs.join('\n')).toContain(`TRACE_${code}`);
      }

      // 3) Unlisted err_code -> 'other', retryable=false, NEVER retried
      const beforeUnlisted = server.messagePosts.length;
      nextResp = { status: 500, body: { err_code: 59999999, message: 'unknown internal error' } };
      const resUnlisted = await scheduler.submitPlan({
        groupId: 'FAKE_GROUP_1',
        passiveToken: 'MSG_ERR_1',
        segments: [{ message: { segments: [{ type: 'text', text: 'unlisted' }] } }],
      }).done;
      expect(resUnlisted.status).toBe('rejected');
      expect(resUnlisted.failureReason).toBe('other');
      expect(
        resUnlisted.segments[0]?.status === 'rejected' && resUnlisted.segments[0].retryable,
      ).toBe(false);
      expect(server.messagePosts.length - beforeUnlisted).toBe(1);

      // 4) HTTP 429 with Retry-After -> rate_limited & pauses scheduler
      nextResp = {
        status: 429,
        headers: { 'Retry-After': '6' },
        body: { err_code: 40034100, message: 'rate limited' },
      };
      const resRate = await scheduler.submitPlan({
        groupId: 'FAKE_GROUP_1',
        segments: [{ message: { segments: [{ type: 'text', text: 'rate' }] } }],
      }).done;
      expect(resRate.status).toBe('rejected');
      expect(resRate.failureReason).toBe('rate_limited');
      expect(scheduler.getQuotaStatus('FAKE_GROUP_1').paused).toBe(true);
      expect(scheduler.getQuotaStatus('FAKE_GROUP_1').pauseRemainingMs).toBe(6_000);
      await clock.advanceBy(6_000);
      expect(scheduler.getQuotaStatus('FAKE_GROUP_1').paused).toBe(false);

      // 5) Risk control 40034006 -> risk_control, non-retryable
      nextResp = { status: 400, body: { err_code: 40034006, message: 'content blocked' } };
      const resRisk = await scheduler.submitPlan({
        groupId: 'FAKE_GROUP_1',
        segments: [{ message: { segments: [{ type: 'text', text: 'risk' }] } }],
      }).done;
      expect(resRisk.status).toBe('rejected');
      expect(resRisk.failureReason).toBe('risk_control');
      await clock.advanceBy(10_000);

      // 6) Invalid message 40054007 / 40054010
      nextResp = { status: 400, body: { err_code: 40054010, message: 'url not allowed' } };
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          segments: [{ type: 'text', text: 'https://x.test' }],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });

      // 8) 40034105 proactive denied -> capability_unsupported & auto-downgrades group to passive-only
      nextResp = { status: 403, body: { err_code: 40034105, message: 'proactive disabled' } };
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          segments: [{ type: 'text', text: 'proactive attempt' }],
        }),
      ).rejects.toMatchObject({ reason: 'capability_unsupported', retryable: false });
      expect(adapter.getSendPolicy('FAKE_GROUP_1').mode).toBe('passive-only');

      // 9) 40054002 muted -> emits sendabilityChanged('muted') and blocks further sends with 0 HTTP calls until GROUP_ADD_ROBOT
      nextResp = { status: 403, body: { err_code: 40054002, message: 'bot muted' } };
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ERR_2',
          segments: [{ type: 'text', text: 'muted check' }],
        }),
      ).rejects.toMatchObject({ reason: 'muted', retryable: false });
      expect(
        emittedEvents.some((e) => e.type === 'group.sendabilityChanged' && e.status === 'muted'),
      ).toBe(true);

      const postsWhileMuted = server.messagePosts.length;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ERR_2',
          segments: [{ type: 'text', text: 'probe while muted must not hit http' }],
        }),
      ).rejects.toMatchObject({ reason: 'muted', retryable: false });
      expect(server.messagePosts.length).toBe(postsWhileMuted);

      // GROUP_ADD_ROBOT restores sendable; then 40034101 marks removed
      server.pushDispatch(
        'GROUP_ADD_ROBOT',
        { group_openid: 'FAKE_GROUP_1', timestamp: 1765000099 },
        5,
      );
      server.pushDispatch(
        'GROUP_MSG_REJECT',
        { group_openid: 'FAKE_GROUP_1', op_member_openid: 'FAKE_ADMIN', timestamp: 1765000100 },
        6,
      );
      await waitForCondition(
        () => adapter.getInboundPushState('FAKE_GROUP_1') === 'rejected',
        'GROUP_ADD_ROBOT frame flushed while muted',
      );
      expect(adapter.getGroupSendability('FAKE_GROUP_1')).toBe('muted');
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ERR_2',
          segments: [{ type: 'text', text: 'still muted after add event' }],
        }),
      ).rejects.toMatchObject({ reason: 'muted', retryable: false });
      expect(server.messagePosts.length).toBe(postsWhileMuted);

      adapter.setGroupSendability('FAKE_GROUP_1', 'sendable');
      expect(adapter.getGroupSendability('FAKE_GROUP_1')).toBe('sendable');
      nextResp = { status: 403, body: { err_code: 40034101, message: 'not member' } };
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ERR_2',
          segments: [{ type: 'text', text: 'removed check' }],
        }),
      ).rejects.toMatchObject({ reason: 'removed', retryable: false });
      expect(
        emittedEvents.some((e) => e.type === 'group.sendabilityChanged' && e.status === 'removed'),
      ).toBe(true);
      expect(adapter.getGroupSendability('FAKE_GROUP_1')).toBe('removed');

      server.pushDispatch(
        'GROUP_ADD_ROBOT',
        { group_openid: 'FAKE_GROUP_1', timestamp: 1765000120 },
        7,
      );
      await waitForCondition(
        () => adapter.getGroupSendability('FAKE_GROUP_1') === 'sendable',
        'GROUP_ADD_ROBOT restores removed',
      );

      // 10) 40034128 invalid passive token invalidates pool entry; 40054016 offline gateway maps to other non-retryable
      nextResp = { status: 400, body: { err_code: 40054016, message: 'bot offline' } };
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ERR_3',
          segments: [{ type: 'text', text: 'offline check' }],
        }),
      ).rejects.toMatchObject({ reason: 'other', retryable: false });

      nextResp = { status: 400, body: { err_code: 40034128, message: 'msg_id expired' } };
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ERR_3',
          segments: [{ type: 'text', text: 'invalid token' }],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_passive_token', retryable: false });
      expect(
        adapter.getPassiveTokenPool().getTokenForMessage('FAKE_GROUP_1', 'MSG_ERR_3', clock.now()),
      ).toBeNull();
    } finally {
      await adapter.stop();
      await server.close();
    }

    // 2) 40034004 -> RejectedError({ reason: 'other', retryable: true }), retried once with same (msg_id, msg_seq)
    let step40034004 = 0;
    const custom40034004Server = await startFakeQqbotServer({
      onMessagePost: () => {
        step40034004 += 1;
        return step40034004 === 1
          ? { status: 400, body: { err_code: 40034004, message: 'please retry' } }
          : {
              status: 200,
              body: { id: 'OK_AFTER_40034004', timestamp: '2026-12-06T12:00:05+08:00' },
            };
      },
    });
    try {
      const aRetry = new QqbotAdapter({
        appId: 'FAKE_APP',
        clientSecretForTests: 'FAKE_SECRET_4',
        allowSend: true,
        allowedGroups: ['FAKE_GROUP_1'],
        clock,
        unsafeApiBaseUrlForTests: custom40034004Server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      await aRetry.start();
      custom40034004Server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_R4003',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'x',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => aRetry.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_R4003 registered',
      );
      const sRetry = new SendScheduler({
        adapter: aRetry,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
        clock,
      });
      const retrySleepsBefore4003 = clock.sleepHistory.filter((d) => d === 50).length;
      const hRetry = sRetry.submitPlan({
        groupId: 'FAKE_GROUP_1',
        passiveToken: 'MSG_R4003',
        retryDelayMs: 50,
        segments: [{ message: { segments: [{ type: 'text', text: 'img/text' }] } }],
      });
      await waitForCondition(
        () => clock.sleepHistory.filter((d) => d === 50).length > retrySleepsBefore4003,
        '40034004 retry sleep scheduled',
      );
      await clock.advanceBy(50);
      const rRetry = await hRetry.done;
      expect(rRetry.status).toBe('confirmed');
      expect(custom40034004Server.messagePosts.map((c) => c.body?.['msg_seq'])).toEqual([1, 1]);
      await aRetry.stop();
    } finally {
      await custom40034004Server.close();
    }

    // 7) Token expired HTTP 401 -> refreshes token once and succeeds with SAME (msg_id, msg_seq);
    //    fatal 11265 -> unauthorized
    let sawRefreshRetry = false;
    const authServer = await startFakeQqbotServer({
      onMessagePost: (_body, call) => {
        if (call.authorization === 'QQBot FAKE_ACCESS_TOKEN_1') {
          return { status: 401, body: { err_code: 11243, message: 'token expired' } };
        }
        if (call.authorization === 'QQBot FAKE_ACCESS_TOKEN_2' && !sawRefreshRetry) {
          sawRefreshRetry = true;
          return {
            status: 200,
            body: { id: 'AUTH_REFRESHED_OK', timestamp: '2026-12-06T12:01:00+08:00' },
          };
        }
        return { status: 401, body: { err_code: 11265, message: 'app banned' } };
      },
    });
    try {
      const authAdapter = new QqbotAdapter({
        appId: 'FAKE_APP',
        clientSecretForTests: 'FAKE_SECRET_AUTH',
        allowSend: true,
        allowedGroups: ['FAKE_GROUP_1'],
        clock,
        unsafeApiBaseUrlForTests: authServer.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      await authAdapter.start();
      authServer.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_AUTH_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'hi',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => authAdapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_AUTH_1 registered',
      );
      const okAfterRefresh = await authAdapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_AUTH_1',
        idempotencyKey: 'auth-k1',
        segments: [{ type: 'text', text: 'after refresh' }],
      });
      expect(okAfterRefresh.messageId).toBe('AUTH_REFRESHED_OK');
      expect(authServer.messagePosts.map((c) => c.body?.['msg_seq'])).toEqual([1, 1]);

      await expect(
        authAdapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_AUTH_1',
          idempotencyKey: 'auth-k2',
          segments: [{ type: 'text', text: 'banned' }],
        }),
      ).rejects.toMatchObject({ reason: 'unauthorized', retryable: false });
      await authAdapter.stop();
    } finally {
      await authServer.close();
    }
  });

  it('uploads images via POST /files (srv_send_msg=false, no msg_id) then sends msg_type=7, caches file_info by ttl (incl ttl=0), refreshes on 40034004, and scrubs raw_url & secrets', async () => {
    const temp = createTempDir();
    let failFileError = false;
    let failMsg40034004Once = false;
    let fileTtl = 60;

    const server = await startFakeQqbotServer({
      heartbeatIntervalMs: 48 * 60 * 60 * 1_000,
      onFilePost: (_body, _call, idx) => {
        if (failFileError) {
          return {
            status: 400,
            body: {
              err_code: 40054010,
              message: 'url rejected',
              raw_url: 'https://secret-cos.invalid/leaked-on-err?sign=TOPSECRET',
            },
          };
        }
        return {
          status: 200,
          body: {
            file_uuid: `UUID_${idx}`,
            file_info: `FILE_INFO_${idx}`,
            ttl: fileTtl,
            raw_url: `https://secret-cos.invalid/raw-${idx}?sign=RAW_URL_SECRET_${idx}`,
          },
        };
      },
      onMessagePost: () => {
        if (failMsg40034004Once) {
          failMsg40034004Once = false;
          return { status: 400, body: { err_code: 40034004, message: 'transfer failed' } };
        }
        return {
          status: 200,
          body: { id: 'IMG_SENT_OK', timestamp: '2026-12-06T12:00:00+08:00' },
        };
      },
    });

    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];
    let microtaskTokenCounter = 0;
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_IMG',
      clientSecretForTests: 'SUPER_SECRET_IMG_KEY',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      allowedMediaRoots: [temp.dir],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      // Keep /app/getAppAccessToken synchronous in microtasks so 24h ManualClock advanceBy
      // completes proactive token rotations without racing real TCP I/O against the 12s HTTP timeout.
      fetchFn: (url, init) => {
        if (new URL(url).pathname === '/app/getAppAccessToken') {
          microtaskTokenCounter += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                access_token: `FAKE_ACCESS_TOKEN_${microtaskTokenCounter}`,
                expires_in: 7200,
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
          );
        }
        return fetch(url, init);
      },
      info: (l) => logs.push(l),
      errorOut: (l) => logs.push(l),
    });

    try {
      const localImgPath = path.join(temp.dir, 'sample.png');
      writeFileSync(localImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      const hugeImgPath = path.join(temp.dir, 'huge.bin');
      writeFileSync(hugeImgPath, Buffer.alloc(5 * 1024 * 1024 + 10, 0x41));

      await adapter.start();
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IMG_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:00+08:00',
          content: 'pic',
          author: { member_openid: 'FAKE_U1' },
        },
        2,
      );
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IMG_2',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-06T12:00:01+08:00',
          content: 'pic2',
          author: { member_openid: 'FAKE_U1' },
        },
        3,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 2,
        'MSG_IMG_1..2 registered',
      );

      // 1. First local image send: calls POST /files (srv_send_msg=false, no msg_id) then POST /messages (msg_type=7)
      const res1 = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_IMG_1',
        idempotencyKey: 'img-k1',
        segments: [{ type: 'image', localPath: localImgPath, filename: 'sample.png' }],
      });
      expect(res1.status).toBe('confirmed');
      expect(server.filePosts).toHaveLength(1);
      expect(server.filePosts[0]?.body).toMatchObject({
        file_type: 1,
        file_name: 'sample.png',
        srv_send_msg: false,
      });
      expect(server.filePosts[0]?.body?.['msg_id']).toBeUndefined();
      expect(server.messagePosts[0]?.body).toEqual({
        msg_type: 7,
        media: { file_info: 'FILE_INFO_1' },
        msg_id: 'MSG_IMG_1',
        msg_seq: 1,
      });
      expect(JSON.stringify(res1)).not.toContain('RAW_URL_SECRET_1');

      // 2. Second send of same file within TTL (ttl=60 -> valid before +45s) reuses cached FILE_INFO_1 (no extra /files call)
      await clock.advanceBy(30_000);
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_IMG_1',
        idempotencyKey: 'img-k2',
        segments: [{ type: 'image', localPath: localImgPath }],
      });
      expect(server.filePosts).toHaveLength(1);
      expect(server.messagePosts[1]?.body?.['media']).toEqual({ file_info: 'FILE_INFO_1' });
      expect(server.messagePosts[1]?.body?.['msg_seq']).toBe(2);

      // 3. Past safety margin (+46s total > 60-15=45s) -> refreshes /files, and ttl=0 caches permanently
      fileTtl = 0;
      await clock.advanceBy(20_000);
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_IMG_1',
        idempotencyKey: 'img-k3',
        segments: [{ type: 'image', localPath: localImgPath }],
      });
      expect(server.filePosts).toHaveLength(2);

      // Advance 24 hours; ttl=0 file_info MUST still be cached for a fresh passive message
      await clock.advanceBy(24 * 60 * 60 * 1_000);
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IMG_24H',
          group_openid: 'FAKE_GROUP_1',
          timestamp: new Date(clock.now()).toISOString(),
          content: 'pic24h',
          author: { member_openid: 'FAKE_U1' },
        },
        4,
      );
      await waitForCondition(
        () =>
          adapter
            .getPassiveTokenPool()
            .getTokenForMessage('FAKE_GROUP_1', 'MSG_IMG_24H', clock.now()) !== null,
        'MSG_IMG_24H registered',
      );
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_IMG_24H',
        idempotencyKey: 'img-k4',
        segments: [{ type: 'image', localPath: localImgPath }],
      });
      expect(server.filePosts).toHaveLength(2);
      expect(server.messagePosts[3]?.body?.['media']).toEqual({ file_info: 'FILE_INFO_2' });

      // 4. 40034004 on msg_type=7 evicts cached file_info and SendScheduler retries with fresh /files + SAME (msg_id, msg_seq)
      failMsg40034004Once = true;
      const scheduler = new SendScheduler({
        adapter,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
        clock,
      });
      const retrySleepsBeforeImg = clock.sleepHistory.filter((d) => d === 50).length;
      const retryHandle = scheduler.submitPlan({
        planId: 'img-40034004',
        groupId: 'FAKE_GROUP_1',
        passiveToken: 'MSG_IMG_24H',
        retryDelayMs: 50,
        segments: [{ message: { segments: [{ type: 'image', localPath: localImgPath }] } }],
      });
      await waitForCondition(
        () => clock.sleepHistory.filter((d) => d === 50).length > retrySleepsBeforeImg,
        'img 40034004 retry sleep scheduled',
      );
      await clock.advanceBy(50);
      const retryRes = await retryHandle.done;
      expect(retryRes.status).toBe('confirmed');
      expect(server.filePosts).toHaveLength(3); // refreshed after 40034004!
      expect(
        server.messagePosts.slice(-2).map((c) => [c.body?.['msg_id'], c.body?.['msg_seq']]),
      ).toEqual([
        ['MSG_IMG_24H', 2],
        ['MSG_IMG_24H', 2],
      ]);

      // 5. Huge file > 5MB rejects upfront without HTTP call; raw_url on /files error NEVER leaks
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_IMG_24H',
          segments: [{ type: 'image', localPath: hugeImgPath }],
        }),
      ).rejects.toMatchObject({ reason: 'capability_unsupported', retryable: false });

      failFileError = true;
      let leakedErrText = '';
      try {
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_IMG_24H',
          segments: [{ type: 'image', url: 'https://example.invalid/pic.png' }],
        });
      } catch (err) {
        leakedErrText =
          err instanceof Error ? `${err.message} ${JSON.stringify(err)}` : String(err);
      }
      expect(leakedErrText).not.toContain('TOPSECRET');
      expect(leakedErrText).not.toContain('RAW_URL_SECRET');

      // 6. Mixed text+image checks remainingUses>=2 upfront and consumes 2 sequential msg_seqs
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_MIXED_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: new Date(clock.now()).toISOString(),
          content: 'mixed',
          author: { member_openid: 'FAKE_U1' },
        },
        5,
      );
      await waitForCondition(
        () =>
          adapter
            .getPassiveTokenPool()
            .getTokenForMessage('FAKE_GROUP_1', 'MSG_MIXED_1', clock.now()) !== null,
        'MSG_MIXED_1 registered',
      );
      // Consume 2 of 5 uses via mixed [text, image], then consume 2 more -> remainingUses=1
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_MIXED_1',
        idempotencyKey: 'mix-ok',
        segments: [
          { type: 'text', text: 'look at this' },
          { type: 'image', localPath: localImgPath },
        ],
      });
      expect(server.messagePosts.slice(-2).map((c) => c.body?.['msg_seq'])).toEqual([1, 2]);
      for (let i = 1; i <= 2; i += 1) {
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_MIXED_1',
          idempotencyKey: `mix-pre-${i}`,
          segments: [{ type: 'text', text: `pre-${i}` }],
        });
      }
      // Now remainingUses=1; mixed [text, image] requires 2 -> MUST reject upfront with 0 messages sent!
      const msgCountBeforeMixedReject = server.messagePosts.length;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_MIXED_1',
          idempotencyKey: 'mix-reject',
          segments: [
            { type: 'text', text: 'cap check' },
            { type: 'image', localPath: localImgPath },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_passive_token', retryable: false });
      expect(server.messagePosts.length).toBe(msgCountBeforeMixedReject);

      const allLogs = logs.join('\n');
      expect(allLogs).not.toContain('RAW_URL_SECRET');
      expect(allLogs).not.toContain('SUPER_SECRET_IMG_KEY');
      expect(allLogs).not.toContain('FAKE_ACCESS_TOKEN');
    } finally {
      await adapter.stop();
      await server.close();
      temp.cleanup();
    }
  });

  it('enforces stop() drain timeout (settling hung sends as non-retryable UnknownOutcomeError), conservative proactive rate defaults, and end-to-end GroupSession 5-use shared budget across replan', async () => {
    // Part A: stop() waits up to stopTimeoutMs and settles hung send as non-retryable UnknownOutcomeError
    {
      const server = await startFakeQqbotServer({
        onMessagePost: () => 'timeout',
      });
      const clock = new ManualClock(1_765_000_000_000);
      const adapter = new QqbotAdapter({
        appId: 'FAKE_APP_STOP',
        clientSecretForTests: 'FAKE_SECRET_STOP',
        allowSend: true,
        allowedGroups: ['FAKE_GROUP_1'],
        stopTimeoutMs: 300,
        httpTimeoutMs: 12_000,
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      try {
        await adapter.start();
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id: 'MSG_STOP_1',
            group_openid: 'FAKE_GROUP_1',
            timestamp: '2026-12-06T12:00:00+08:00',
            content: 'hi',
            author: { member_openid: 'U1' },
          },
          2,
        );
        await waitForCondition(
          () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
          'MSG_STOP_1 registered',
        );

        const sendPromise = adapter
          .sendGroupMessage('FAKE_GROUP_1', {
            passiveToken: 'MSG_STOP_1',
            segments: [{ type: 'text', text: 'hung during stop' }],
          })
          .catch((e: unknown) => e);
        await waitForCondition(
          () => server.messagePosts.length >= 1,
          'hung POST /messages received',
        );

        const stopSleepsBefore = clock.sleepHistory.filter((d) => d === 300).length;
        const stopTask = adapter.stop();
        await waitForCondition(
          () => clock.sleepHistory.filter((d) => d === 300).length > stopSleepsBefore,
          'stop drain timer scheduled',
        );
        await clock.advanceBy(300);
        await stopTask;

        const err = await sendPromise;
        expect(err).toBeInstanceOf(UnknownOutcomeError);
        expect((err as UnknownOutcomeError).retryable).toBe(false);
        expect((err as UnknownOutcomeError).reason).toBe('stop_timeout');
      } finally {
        await server.close();
      }
    }

    // Part B: free mode prefers passive msg_id then enforces conservative proactive limits + config defaults
    {
      expect(DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE).toBe(20);
      expect(DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE).toBe(10);
      expect(DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY).toBeNull();
      expect(DEFAULT_QQBOT_CONFIG.allowSend).toBe(false);
      expect(DEFAULT_QQBOT_CONFIG.sendMode).toBe('passive-only');
      expect(DEFAULT_QQBOT_CONFIG.proactivePerGroupDaily).toBeNull();

      const temp = createTempDir();
      try {
        const minPath = path.join(temp.dir, 'min.yaml');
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
        const loaded = loadConfig({
          configPath: minPath,
          env: {
            TEST_KEY: 'sk-test-1234',
            [`${ENV_PREFIX}QQBOT_PROACTIVE_GROUP_PER_MINUTE`]: '3',
          },
        });
        expect(loaded.config.qqbot.allowSend).toBe(false);
        expect(loaded.config.qqbot.proactiveAccountPerMinute).toBe(20);
        expect(loaded.config.qqbot.proactiveGroupPerMinute).toBe(3);
        expect(loaded.config.qqbot.proactivePerGroupDaily).toBeNull();
      } finally {
        temp.cleanup();
      }

      const server = await startFakeQqbotServer();
      const clock = new ManualClock(1_765_000_000_000);
      const adapter = new QqbotAdapter({
        appId: 'FAKE_APP_FREE',
        clientSecretForTests: 'FAKE_SECRET_FREE',
        allowSend: true,
        sendMode: 'free',
        allowedGroups: ['FAKE_GROUP_1'],
        maxPassiveRepliesPerMsg: 1,
        proactiveGroupPerMinute: 2,
        proactiveAccountPerMinute: 10,
        proactivePerGroupDaily: 3,
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      try {
        await adapter.start();
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id: 'MSG_FREE_1',
            group_openid: 'FAKE_GROUP_1',
            timestamp: '2026-12-06T12:00:00+08:00',
            content: 'hi',
            author: { member_openid: 'U1' },
          },
          2,
        );
        await waitForCondition(
          () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
          'MSG_FREE_1 registered',
        );

        // First send uses passive MSG_FREE_1 (does NOT count toward proactive daily limit!)
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_FREE_1',
          segments: [{ type: 'text', text: 'passive first' }],
        });
        expect(server.messagePosts[0]?.body?.['msg_id']).toBe('MSG_FREE_1');

        // Next 2 sends fall back to proactive (no msg_id) and hit groupPerMinute=2
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_FREE_1',
          segments: [{ type: 'text', text: 'pro-1' }],
        });
        expect(server.messagePosts[1]?.body?.['msg_id']).toBeUndefined();
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          segments: [{ type: 'text', text: 'pro-2' }],
        });
        await expect(
          adapter.sendGroupMessage('FAKE_GROUP_1', {
            segments: [{ type: 'text', text: 'pro-minute-exceeded' }],
          }),
        ).rejects.toMatchObject({ reason: 'rate_limited', retryable: false });

        await clock.advanceBy(61_000);
        await adapter.sendGroupMessage('FAKE_GROUP_1', {
          segments: [{ type: 'text', text: 'pro-3-daily-cap' }],
        });
        await expect(
          adapter.sendGroupMessage('FAKE_GROUP_1', {
            segments: [{ type: 'text', text: 'pro-4-daily-exceeded' }],
          }),
        ).rejects.toMatchObject({ reason: 'rate_limited', retryable: false });
      } finally {
        await adapter.stop();
        await server.close();
      }
    }

    // Part B2 (b41.72): default proactivePerGroupDaily=null allows > 500 proactive messages across minutes,
    // while platform 40034100 rejection does NOT retry and REFUNDS the global daily send slot
    {
      let rejectWith40034100 = false;
      const server = await startFakeQqbotServer({
        onMessagePost: (_body, _call, idx) => {
          if (rejectWith40034100) {
            return {
              status: 400,
              body: { code: 40034100, message: 'proactive daily limit exceeded' },
            };
          }
          return {
            status: 200,
            body: {
              id: `FAKE_MSG_OUT_${idx}`,
              timestamp: '2026-12-08T12:00:00+08:00',
              ext_info: { ref_idx: `REFIDX_${idx}` },
            },
          };
        },
      });
      const clock = new ManualClock(1_765_000_000_000);
      const store = await SqliteStore.open({ path: ':memory:' });
      const adapter = new QqbotAdapter({
        appId: 'FAKE_APP_FREE_UNLIM',
        clientSecretForTests: 'FAKE_SECRET_FREE_UNLIM',
        allowSend: true,
        sendMode: 'free',
        allowedGroups: ['FAKE_GROUP_UNLIM'],
        proactiveGroupPerMinute: 20,
        proactiveAccountPerMinute: 60,
        // proactivePerGroupDaily intentionally omitted (default null)
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });
      const dailySendLedger = new DailySendLedger({
        store,
        limit: 4096,
        clock,
      });
      const scheduler = new SendScheduler({
        adapter,
        dailySendLedger,
        config: {
          ...createDefaultSendConfig(),
          accountPerMinute: 1000,
          groupPerMinute: 1000,
          dailyMaxMessages: 4096,
        },
        clock,
      });

      try {
        await adapter.start();

        // Send 505 proactive messages across 26 simulated minutes (> old 500/day cap)
        for (let batch = 0; batch < 26; batch += 1) {
          if (batch > 0) {
            await clock.advanceBy(61_000);
          }
          const count = batch < 25 ? 20 : 5;
          for (let j = 0; j < count; j += 1) {
            await adapter.sendGroupMessage('FAKE_GROUP_UNLIM', {
              segments: [{ type: 'text', text: `unlim-${batch}-${j}` }],
            });
          }
        }
        expect(server.messagePosts).toHaveLength(505);

        // Next minute: platform rejects proactive message with 40034100 (proactive daily/rate cap exceeded)
        await clock.advanceBy(61_000);
        const dayKey = dailySendLedger.getDayKey(clock.now());
        const beforeCount = await store.getDailySendCount(dayKey);
        const postsBefore = server.messagePosts.length;
        rejectWith40034100 = true;

        const planRes = await scheduler.submitPlan({
          groupId: 'FAKE_GROUP_UNLIM',
          segments: [{ message: { segments: [{ type: 'text', text: 'over-platform-limit' }] } }],
        }).done;
        expect(planRes.status).toBe('rejected');
        expect(planRes.failureReason).toBe('rate_limited');
        // Must NOT retry and must refund the global daily send slot
        expect(server.messagePosts).toHaveLength(postsBefore + 1);
        expect(await store.getDailySendCount(dayKey)).toBe(beforeCount);
      } finally {
        scheduler.stop();
        await adapter.stop();
        await store.close();
        await server.close();
      }
    }

    // Part C: End-to-end GroupSession + SendScheduler + QqbotAdapter 5-use shared budget across initial plan + replan
    {
      const server = await startFakeQqbotServer();
      const clock = new ManualClock(1_765_000_000_000);
      const store = await SqliteStore.open({ path: ':memory:' });
      const logs: string[] = [];

      const adapter = new QqbotAdapter({
        appId: 'FAKE_APP_E2E',
        clientSecretForTests: 'FAKE_SECRET_E2E',
        allowSend: true,
        sendMode: 'passive-only',
        maxPassiveRepliesPerMsg: 5,
        allowedGroups: ['FAKE_GROUP_1'],
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
      });

      const behavior = {
        ...createDefaultBehaviorConfig(),
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        maxReplyMessages: 5,
        replanNewMessageThreshold: 2,
        turnTimeoutMs: 10_000,
      };
      const humanize = {
        ...createDefaultHumanizeConfig(),
        enableSplit: false,
        firstDelayBaseMs: 10,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 10,
        nextDelayBaseMs: 10,
        nextDelayPerCharMs: 0,
        nextDelayMaxMs: 10,
        atProbabilityWhenMentioned: 0,
        replyProbabilityWhenMentioned: 0,
      };
      const speakGate = new SpeakGate({
        selfUserId: 'FAKE_BOT_ID',
        behavior,
        allowedGroups: ['FAKE_GROUP_1'],
        store,
        clock,
        random: () => 0,
      });
      const sendScheduler = new SendScheduler({
        adapter,
        clock,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      });

      let llmCall = 0;
      const sessionLogs: Array<{
        kind: string;
        planVersion?: number;
        data?: Record<string, unknown>;
      }> = [];
      const session = new GroupSession({
        platform: 'qqbot',
        groupId: 'FAKE_GROUP_1',
        selfUserId: 'FAKE_BOT_ID',
        store,
        speakGate,
        sendScheduler,
        behavior,
        humanize,
        clock,
        random: () => 0,
        onLog: (entry) =>
          sessionLogs.push({
            kind: entry.kind,
            ...(entry.planVersion !== undefined ? { planVersion: entry.planVersion } : {}),
            ...(entry.data !== undefined ? { data: entry.data } : {}),
          }),
        responder: {
          respond: (): Promise<ResponderTurnResult> => {
            llmCall += 1;
            const msgs = (
              llmCall === 1
                ? [{ text: '首版第1段' }, { text: '首版第2段' }, { text: '首版第3段' }]
                : [
                    { text: '重规划第1段' },
                    { text: '重规划第2段' },
                    { text: '重规划第3段' },
                    { text: '重规划第4段会被截断' },
                  ]
            ).map((item) => markResolvedReplyTarget(item, undefined));
            return Promise.resolve({
              outcome: 'send_messages',
              firstOutcome: 'send_messages',
              finalOutcome: 'send_messages',
              retried: false,
              protocolMode: 'tools',
              messages: msgs,
              llmCalled: true,
            });
          },
        },
      });
      adapter.onEvent((ev) => {
        void session.handleEvent(ev);
      });

      try {
        await adapter.start();

        // Trigger message (@bot): 5 uses budget
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id: 'MSG_E2E_TRIG',
            group_openid: 'FAKE_GROUP_1',
            timestamp: '2026-12-06T12:00:00+08:00',
            content: '<@FAKE_BOT_ID> 帮我想想',
            author: { member_openid: 'FAKE_USER_A', username: 'A' },
            mentions: [{ id: 'FAKE_BOT_ID', member_openid: 'FAKE_BOT_ID', is_you: true }],
          },
          2,
        );
        await waitForCondition(
          () => sessionLogs.some((l) => l.kind === 'typing_scheduled'),
          'v1 seg 1 typing scheduled',
        );
        await clock.advanceBy(10);
        await waitForCondition(() => server.messagePosts.length >= 1, 'v1 seg 1 posted');
        await session.flushQueue();

        // Send segment 2 (msg_seq=2), leaving 3 uses
        await waitForCondition(
          () => sessionLogs.filter((l) => l.kind === 'typing_scheduled').length >= 2,
          'v1 seg 2 typing scheduled',
        );
        await clock.advanceBy(10);
        await waitForCondition(() => server.messagePosts.length >= 2, 'v1 seg 2 posted');
        await session.flushQueue();
        expect(server.messagePosts).toHaveLength(2);

        // 2 ambient messages arrive (non-mention) -> PassiveTokenPool latest becomes MSG_AMB_2,
        // yet replan MUST stay strictly bound to MSG_E2E_TRIG and continue msg_seq=3,4,5 (truncating 4th segment!)
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id: 'MSG_AMB_1',
            group_openid: 'FAKE_GROUP_1',
            timestamp: '2026-12-06T12:00:01+08:00',
            content: '插话1',
            author: { member_openid: 'FAKE_USER_B', username: 'B' },
          },
          3,
        );
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id: 'MSG_AMB_2',
            group_openid: 'FAKE_GROUP_1',
            timestamp: '2026-12-06T12:00:02+08:00',
            content: '插话2',
            author: { member_openid: 'FAKE_USER_C', username: 'C' },
          },
          4,
        );
        await waitForCondition(
          () =>
            adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 3 &&
            llmCall >= 2 &&
            sessionLogs.some((l) => l.kind === 'typing_scheduled' && l.planVersion === 2),
          'replan typing scheduled',
        );

        for (let v2Idx = 1; v2Idx <= 3; v2Idx += 1) {
          const expectedPosts = 2 + v2Idx;
          await waitForCondition(
            () =>
              sessionLogs.filter((l) => l.kind === 'typing_scheduled' && l.planVersion === 2)
                .length >= v2Idx,
            `v2 seg ${v2Idx} typing scheduled`,
          );
          await clock.advanceBy(10);
          await waitForCondition(
            () => server.messagePosts.length >= expectedPosts,
            `v2 seg ${v2Idx} posted`,
          );
          await session.flushQueue();
        }

        expect(llmCall).toBe(2);
        expect(server.messagePosts).toHaveLength(5);
        expect(server.messagePosts.every((p) => p.body?.['msg_id'] === 'MSG_E2E_TRIG')).toBe(true);
        expect(server.messagePosts.map((p) => p.body?.['msg_seq'])).toEqual([1, 2, 3, 4, 5]);
        expect(
          sessionLogs.some(
            (l) =>
              l.data?.['reason'] === 'passive_token_budget_truncated' &&
              l.data?.['originalSegments'] === 4 &&
              l.data?.['keptSegments'] === 3,
          ),
        ).toBe(true);

        // Ensure MSG_AMB_1 and MSG_AMB_2 were NEVER borrowed
        expect(
          adapter.getPassiveTokenPool().getTokenForMessage('FAKE_GROUP_1', 'MSG_AMB_1', clock.now())
            ?.remainingUses,
        ).toBe(5);
        expect(
          adapter.getPassiveTokenPool().getTokenForMessage('FAKE_GROUP_1', 'MSG_AMB_2', clock.now())
            ?.remainingUses,
        ).toBe(5);
      } finally {
        await session.stop();
        await adapter.stop();
        await store.close();
        await server.close();
      }
    }
  });

  it('blocks all @all smuggling variants (atUserId charset, fullwidth, zero-width, HTML entities, split text+at) without HTTP calls (Fix T-1)', async () => {
    const server = await startFakeQqbotServer();
    const clock = new ManualClock(1_796_529_600_000);
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_AT',
      clientSecretForTests: 'FAKE_SEC_AT',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await adapter.start();
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_AT_TRIG',
          group_openid: 'FAKE_GROUP_1',
          timestamp: clock.now(),
          content: 'hi',
          author: { member_openid: 'FAKE_U1' },
        },
        2,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_AT_TRIG registered',
      );

      // 1. atUserId whitelist rejections (<, >, @, whitespace, control chars, @all tokens, >128 chars)
      for (const badAt of [
        'x><@all',
        'u<1',
        'u>1',
        'u@all',
        'u 1',
        'u\t1',
        'u\n1',
        'u\x001',
        'all',
        'ALL',
        'everyone',
        '全体',
        '全体成员',
        '所有人',
        'a'.repeat(129),
      ]) {
        await expect(
          adapter.sendGroupMessage('FAKE_GROUP_1', {
            passiveToken: 'MSG_AT_TRIG',
            segments: [
              { type: 'at', userId: badAt },
              { type: 'text', text: '大家好' },
            ],
          }),
        ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      }

      // 2. Text smuggling: case, fullwidth, zero-width, spaced, HTML entities
      for (const badText of [
        '<@all>',
        '<@ALL>',
        '＜＠ａｌｌ＞',
        '@全体',
        '＠全体成员',
        '<@\u200ball>',
        '@\u200b全体',
        '@ a l l',
        '&lt;@all&gt;',
        '&#60;@all&#62;',
        '&#64;all',
        '&#x40;全体',
        '@&#97;ll',
        '<qqbot-at-everyone />',
        '<qqbot-at-everyone>',
        '<QQBOT-AT-EVERYONE/>',
        '＜qqbot-at-everyone /＞',
        '&lt;qqbot-at-everyone /&gt;',
        '<qqbot-at-\u200beveryone />',
        '<qqbot-at-user id="all" />',
        '<qqbot-at-user id="everyone" />',
        '<qqbot-at-user id="全体成员" />',
        '<qqbot-at-user id=&quot;all&quot; />',
      ]) {
        await expect(
          adapter.sendGroupMessage('FAKE_GROUP_1', {
            passiveToken: 'MSG_AT_TRIG',
            segments: [{ type: 'text', text: badText }],
          }),
        ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      }

      // 3. Concatenated split smuggling across text+text and text+at boundaries (including new Markdown tags)
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_AT_TRIG',
          segments: [
            { type: 'text', text: '<@' },
            { type: 'text', text: 'all>' },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_AT_TRIG',
          segments: [
            { type: 'text', text: '<qqbot-at-' },
            { type: 'text', text: 'everyone />' },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_AT_TRIG',
          segments: [
            { type: 'text', text: '<qqbot-at-user id="' },
            { type: 'text', text: 'all" />' },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_AT_TRIG',
          segments: [
            { type: 'text', text: '&lt;@' },
            { type: 'text', text: 'all&gt;' },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_AT_TRIG',
          segments: [
            { type: 'text', text: '看这里<' },
            { type: 'at', userId: 'all' },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });

      // Zero outbound /messages requests were made
      expect(server.messagePosts).toHaveLength(0);

      // Ordinary text with unverified 32-char hex member_openid (no interaction flag, no reliable nickname)
      // MUST omit raw ID and control tags and send clean useful text only.
      const ok = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_AT_TRIG',
        segments: [
          { type: 'at', userId: '0123456789ABCDEF0123456789ABCDEF' },
          { type: 'text', text: '你好' },
        ],
      });
      expect(ok.status).toBe('confirmed');
      expect(server.messagePosts[0]?.body).toMatchObject({
        msg_type: 0,
        content: '你好',
      });
      expect(server.messagePosts[0]?.body?.['message_reference']).toBeUndefined();
    } finally {
      await adapter.stop();
      await server.close();
    }
  });

  it('evicts cached file_info on 304080/4xx, refreshes once on same msg_seq, and handles 50055001/50055006 & upload retry codes (Fix T-2, T-3)', async () => {
    let msgMode: 'ok' | '304080_once' | '304080_always' | '50055001_once' | '50055006_once' = 'ok';
    let fileCounter = 0;
    let fileErrOnce: number | null = null;
    const server = await startFakeQqbotServer({
      onFilePost: () => {
        if (fileErrOnce !== null) {
          const code = fileErrOnce;
          fileErrOnce = null;
          return { status: 400, body: { err_code: code, message: 'upload retryable' } };
        }
        fileCounter += 1;
        return {
          status: 200,
          body: { file_uuid: `FU_${fileCounter}`, file_info: `FI_${fileCounter}`, ttl: 0 },
        };
      },
      onMessagePost: (body) => {
        if (msgMode === '304080_once') {
          if ((body['media'] as { file_info?: string } | undefined)?.file_info === 'FI_1') {
            return { status: 400, body: { err_code: 304080, message: '文件信息无效' } };
          }
          return {
            status: 200,
            body: { id: 'M_REFRESHED', timestamp: '2026-12-06T12:00:00+08:00' },
          };
        }
        if (msgMode === '304080_always') {
          return { status: 400, body: { err_code: 304080, message: '文件信息无效' } };
        }
        if (msgMode === '50055001_once') {
          msgMode = 'ok';
          return { status: 500, body: { err_code: 50055001, message: '消息发送异常，请稍后重试' } };
        }
        if (msgMode === '50055006_once') {
          msgMode = 'ok';
          return {
            status: 500,
            body: { err_code: 50055006, message: 'ARK消息发送异常，请稍后重试' },
          };
        }
        return { status: 200, body: { id: 'M_OK', timestamp: '2026-12-06T12:00:00+08:00' } };
      },
    });

    const clock = new ManualClock(1_796_529_600_000);
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_T23',
      clientSecretForTests: 'FAKE_SEC_T23',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await adapter.start();
      for (const [idx, id] of ['T_1', 'T_2', 'T_3', 'T_4'].entries()) {
        server.pushDispatch(
          'GROUP_MESSAGE_CREATE',
          {
            id,
            group_openid: 'FAKE_GROUP_1',
            timestamp: clock.now(),
            content: 'hi',
            author: { member_openid: 'U1' },
          },
          idx + 2,
        );
      }
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 4,
        '4 triggers registered',
      );

      // 1. Send #1 caches FI_1 (ttl=0)
      const imgSeg = { type: 'image' as const, url: 'https://cdn.example.com/a.png' };
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'T_1',
        idempotencyKey: 't2-k1',
        segments: [imgSeg],
      });
      expect(server.filePosts).toHaveLength(1);

      // 2. Send #2 hits FI_1 cache -> gets 304080 -> evicts cache, re-uploads FI_2, succeeds on SAME msg_seq=1!
      msgMode = '304080_once';
      const r2 = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'T_2',
        idempotencyKey: 't2-k2',
        segments: [imgSeg],
      });
      expect(r2.messageId).toBe('M_REFRESHED');
      expect(server.filePosts).toHaveLength(2);
      expect(server.messagePosts.slice(-2).map((m) => m.body?.['msg_seq'])).toEqual([1, 1]);
      expect(
        adapter.getPassiveTokenPool().getTokenForMessage('FAKE_GROUP_1', 'T_2', clock.now())
          ?.remainingUses,
      ).toBe(4);

      // 3. When fresh upload also fails with 304080, cache is kept cleared (next call re-uploads instead of reusing stale FI)
      msgMode = '304080_always';
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'T_3',
          idempotencyKey: 't2-k3',
          segments: [imgSeg],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message' });
      const filesBeforeT4 = server.filePosts.length;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'T_4',
          idempotencyKey: 't2-k4',
          segments: [imgSeg],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message' });
      expect(server.filePosts.length).toBe(filesBeforeT4 + 1);

      // 4. 50055001 and 50055006 map to retryable=true and SendScheduler retries with SAME (msg_id, msg_seq)
      const scheduler = new SendScheduler({
        adapter,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
        clock,
      });
      for (const mode of ['50055001_once', '50055006_once'] as const) {
        msgMode = mode;
        const sleepsBefore = clock.sleepHistory.filter((d) => d === 50).length;
        const h = scheduler.submitPlan({
          planId: `plan-${mode}`,
          groupId: 'FAKE_GROUP_1',
          passiveToken: 'T_1',
          retryDelayMs: 50,
          segments: [{ message: { segments: [{ type: 'text', text: mode }] } }],
        });
        await waitForCondition(
          () => clock.sleepHistory.filter((d) => d === 50).length > sleepsBefore,
          `${mode} retry scheduled`,
        );
        await clock.advanceBy(50);
        const res = await h.done;
        expect(res.status).toBe('confirmed');
        const lastTwo = server.messagePosts.slice(-2);
        expect(lastTwo[0]?.body?.['msg_id']).toBe('T_1');
        expect(lastTwo[1]?.body?.['msg_id']).toBe('T_1');
        expect(lastTwo[0]?.body?.['msg_seq']).toBe(lastTwo[1]?.body?.['msg_seq']);
      }

      // 5. Upload error codes 850026 / 850027 / 40093001 map to retryable=true; 40093002 -> rate_limited; 304004 -> capability_unsupported
      for (const uploadRetryCode of [850026, 850027, 40093001]) {
        fileErrOnce = uploadRetryCode;
        await expect(
          adapter.sendGroupMessage('FAKE_GROUP_1', {
            passiveToken: 'T_1',
            segments: [{ type: 'image', url: `https://cdn.example.com/${uploadRetryCode}.png` }],
          }),
        ).rejects.toMatchObject({ reason: 'other', retryable: true });
      }
      fileErrOnce = 40093002;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'T_1',
          segments: [{ type: 'image', url: 'https://cdn.example.com/daily.png' }],
        }),
      ).rejects.toMatchObject({ reason: 'rate_limited', retryable: false });
    } finally {
      await adapter.stop();
      await server.close();
    }
  });

  it('denies localPath by default, enforces allowedMediaRoots + realpath + magic bytes, and validates remote image URLs (Fix T-4, T-8)', async () => {
    const temp = createTempDir();
    const server = await startFakeQqbotServer();
    const clock = new ManualClock(1_796_529_600_000);

    const mediaDir = path.join(temp.dir, 'media');
    const outsideDir = path.join(temp.dir, 'outside');
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validPng = path.join(mediaDir, 'pic-no-ext'); // valid PNG magic bytes even without .png extension
    writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const fakePng = path.join(mediaDir, 'fake.png'); // text disguised as .png
    writeFileSync(fakePng, Buffer.from('#!/bin/sh\necho secret\n', 'utf8'));
    const outsidePng = path.join(outsideDir, 'secret.png');
    writeFileSync(outsidePng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const symlinkEscape = path.join(mediaDir, 'link-escape.png');
    symlinkSync(outsidePng, symlinkEscape);

    // 1. Minimal config loads with allowedMediaRoots = []
    const minCfgPath = path.join(temp.dir, 'min.yaml');
    writeFileSync(
      minCfgPath,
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
    const loadedMin = loadConfig({ configPath: minCfgPath, env: { TEST_KEY: 'sk-min' } });
    expect(loadedMin.config.qqbot.allowedMediaRoots).toEqual([]);

    // 2. Default adapter (allowedMediaRoots omitted -> []) rejects ALL localPath reads with zero HTTP calls
    const defaultAdapter = new QqbotAdapter({
      appId: 'FAKE_APP_DEF_MEDIA',
      clientSecretForTests: 'FAKE_SEC_DEF_MEDIA',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });
    // 3. Configured adapter with allowedMediaRoots=[mediaDir] & allowedRemoteImageDomains=['cdn.example.com']
    const scopedAdapter = new QqbotAdapter({
      appId: 'FAKE_APP_SCOPED_MEDIA',
      clientSecretForTests: 'FAKE_SEC_SCOPED_MEDIA',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      allowedMediaRoots: [mediaDir],
      allowedRemoteImageDomains: ['cdn.example.com'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await defaultAdapter.start();
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_MEDIA_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: clock.now(),
          content: 'hi',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => defaultAdapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_MEDIA_1 registered on defaultAdapter',
      );

      await scopedAdapter.start();
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_MEDIA_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: clock.now(),
          content: 'hi',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => scopedAdapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_MEDIA_1 registered on scopedAdapter',
      );

      // Default deny
      await expect(
        defaultAdapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_MEDIA_1',
          segments: [{ type: 'image', localPath: validPng }],
        }),
      ).rejects.toMatchObject({ reason: 'unauthorized', retryable: false });
      expect(server.filePosts).toHaveLength(0);

      // Traversal, outside path, symlink escape, UNC, Windows drive, non-image magic bytes ALL rejected
      for (const badPath of [
        outsidePng,
        symlinkEscape,
        path.join(mediaDir, '..', 'outside', 'secret.png'),
        mediaDir,
        fakePng,
        '\\\\fileserver\\share\\a.png',
        '//fileserver/share/a.png',
        'C:\\Users\\a.png',
        'bad\x00path.png',
      ]) {
        await expect(
          scopedAdapter.sendGroupMessage('FAKE_GROUP_1', {
            passiveToken: 'MSG_MEDIA_1',
            segments: [{ type: 'image', localPath: badPath }],
          }),
        ).rejects.toMatchObject({ retryable: false });
      }
      expect(server.filePosts).toHaveLength(0);

      // Remote URL: reject http://, private/loopback IP, credentials, and non-allowlisted domain
      for (const badUrl of [
        'http://cdn.example.com/a.png',
        'https://127.0.0.1/a.png',
        'https://169.254.169.254/latest',
        'https://user:pw@cdn.example.com/a.png',
        'https://other.example.net/a.png',
      ]) {
        await expect(
          scopedAdapter.sendGroupMessage('FAKE_GROUP_1', {
            passiveToken: 'MSG_MEDIA_1',
            segments: [{ type: 'image', url: badUrl }],
          }),
        ).rejects.toMatchObject({ retryable: false });
      }
      expect(server.filePosts).toHaveLength(0);

      // Valid magic-byte PNG inside mediaDir succeeds
      const ok = await scopedAdapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_MEDIA_1',
        segments: [{ type: 'image', localPath: validPng }],
      });
      expect(ok.status).toBe('confirmed');
      expect(server.filePosts).toHaveLength(1);
    } finally {
      await defaultAdapter.stop();
      await scopedAdapter.stop();
      await server.close();
      temp.cleanup();
    }
  });

  it('coalesces concurrent same-key sends, protects unconfirmed bindings from eviction, enforces local QPS & downgrade TTL (Fix T-5, T-7)', async () => {
    let holdPostResolver: (() => void) | null = null;
    let mode: 'hold' | 'timeout' | '40034105' | 'ok' = 'hold';
    const server = await startFakeQqbotServer({
      onMessagePost: async () => {
        if (mode === 'hold') {
          await new Promise<void>((resolve) => {
            holdPostResolver = resolve;
          });
          return {
            status: 200,
            body: { id: 'M_COALESCED', timestamp: '2026-12-06T12:00:00+08:00' },
          };
        }
        if (mode === 'timeout') {
          return 'timeout';
        }
        if (mode === '40034105') {
          return { status: 400, body: { err_code: 40034105, message: 'proactive not allowed' } };
        }
        return { status: 200, body: { id: 'M_OK', timestamp: '2026-12-06T12:00:00+08:00' } };
      },
    });

    const clock = new ManualClock(1_796_529_600_000);
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_CONC',
      clientSecretForTests: 'FAKE_SEC_CONC',
      allowSend: true,
      sendMode: 'free',
      allowedGroups: ['FAKE_GROUP_1'],
      autoDowngradeToPassiveOnDenied: true,
      downgradeTtlMs: 1_000,
      maxMessagesPerSecond: 3,
      maxIdempotencyBindings: 2,
      httpTimeoutMs: 50,
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await adapter.start();
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_C_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: clock.now(),
          content: 'hi',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_C_1 registered',
      );

      // 1. Concurrent sends with the same idempotencyKey MUST coalesce into 1 HTTP call & 1 msg_seq
      const p1 = adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_C_1',
        idempotencyKey: 'same-flight-key',
        segments: [{ type: 'text', text: 'concurrent' }],
      });
      const p2 = adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_C_1',
        idempotencyKey: 'same-flight-key',
        segments: [{ type: 'text', text: 'concurrent' }],
      });
      await waitForCondition(() => holdPostResolver !== null, 'first HTTP POST reached server');
      holdPostResolver!();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.messageId).toBe('M_COALESCED');
      expect(r2.messageId).toBe('M_COALESCED');
      expect(server.messagePosts).toHaveLength(1);
      expect(server.messagePosts[0]?.body?.['msg_seq']).toBe(1);
      expect(
        adapter.getPassiveTokenPool().getTokenForMessage('FAKE_GROUP_1', 'MSG_C_1', clock.now())
          ?.remainingUses,
      ).toBe(4);

      // 2. Unconfirmed bindings MUST NOT be evicted when maxIdempotencyBindings=2 is full;
      //    first slot is confirmed ('same-flight-key'), so unconfirmed-A replaces it;
      //    then 2 unconfirmed bindings exist (unconfirmed-A, unconfirmed-B) -> 3rd key MUST reject!
      mode = 'timeout';
      const u1 = adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_C_1',
        idempotencyKey: 'unconf-A',
        segments: [{ type: 'text', text: 'A' }],
      });
      await waitForCondition(() => server.messagePosts.length >= 2, 'unconf-A sent');
      await clock.advanceBy(50);
      await expect(u1).rejects.toBeInstanceOf(UnknownOutcomeError);

      // Advance 1s so QPS window clears
      await clock.advanceBy(1_000);
      const u2 = adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_C_1',
        idempotencyKey: 'unconf-B',
        segments: [{ type: 'text', text: 'B' }],
      });
      await waitForCondition(() => server.messagePosts.length >= 3, 'unconf-B sent');
      await clock.advanceBy(50);
      await expect(u2).rejects.toBeInstanceOf(UnknownOutcomeError);

      // Both slots (maxIdempotencyBindings=2) are now unconfirmed & unexpired -> new key MUST be rejected
      await clock.advanceBy(1_000);
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_C_1',
          idempotencyKey: 'unconf-C',
          segments: [{ type: 'text', text: 'C' }],
        }),
      ).rejects.toMatchObject({ reason: 'other', retryable: false });

      // Retrying unconf-A still reuses its original msg_seq=2 (NOT evicted!)
      mode = 'ok';
      const retryA = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_C_1',
        idempotencyKey: 'unconf-A',
        segments: [{ type: 'text', text: 'A' }],
      });
      expect(retryA.status).toBe('confirmed');
      expect(server.messagePosts[server.messagePosts.length - 1]?.body?.['msg_seq']).toBe(2);

      // 3. Local QPS limit (maxMessagesPerSecond=3) & downgrade TTL recovery
      await clock.advanceBy(1_000);
      await adapter.sendGroupMessage('FAKE_GROUP_1', { segments: [{ type: 'text', text: 'q1' }] });
      await adapter.sendGroupMessage('FAKE_GROUP_1', { segments: [{ type: 'text', text: 'q2' }] });
      await adapter.sendGroupMessage('FAKE_GROUP_1', { segments: [{ type: 'text', text: 'q3' }] });
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', { segments: [{ type: 'text', text: 'q4' }] }),
      ).rejects.toMatchObject({ reason: 'rate_limited', retryable: false });

      // After 1s QPS window clears -> 40034105 triggers temporary downgrade -> recovers after downgradeTtlMs=1000ms
      await clock.advanceBy(1_000);
      mode = '40034105';
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          segments: [{ type: 'text', text: 'proactive' }],
        }),
      ).rejects.toMatchObject({ reason: 'capability_unsupported' });
      expect(adapter.getSendPolicy('FAKE_GROUP_1').mode).toBe('passive-only');

      await clock.advanceBy(1_000);
      expect(adapter.getSendPolicy('FAKE_GROUP_1').mode).toBe('free');
    } finally {
      await adapter.stop();
      await server.close();
    }
  });

  it('never retries proactive sends on 50055001, 50055006, 40034004, HTTP 502, 503, or timeout, while preserving passive retries (Fix U-1)', async () => {
    let mode:
      | '50055001'
      | '50055006'
      | '40034004'
      | '502'
      | '503'
      | 'timeout'
      | 'passive_50055001_once'
      | 'passive_50055006_once'
      | 'passive_40034004_once' = '50055001';
    let attemptInMode = 0;

    const server = await startFakeQqbotServer({
      onMessagePost: () => {
        attemptInMode += 1;
        switch (mode) {
          case '50055001':
            return { status: 500, body: { err_code: 50055001, message: '消息发送异常' } };
          case '50055006':
            return { status: 500, body: { err_code: 50055006, message: 'ARK消息发送异常' } };
          case '40034004':
            return { status: 400, body: { err_code: 40034004, message: '富媒体信息转存失败' } };
          case '502':
            return { status: 502, body: { message: 'bad gateway' } };
          case '503':
            return { status: 503, body: { message: 'service unavailable' } };
          case 'timeout':
            return 'timeout';
          case 'passive_50055001_once':
            if (attemptInMode === 1) {
              return { status: 500, body: { err_code: 50055001, message: 'retry passive' } };
            }
            return {
              status: 200,
              body: { id: 'PASSIVE_OK_1', timestamp: '2026-12-06T12:00:00+08:00' },
            };
          case 'passive_50055006_once':
            if (attemptInMode === 1) {
              return { status: 500, body: { err_code: 50055006, message: 'retry passive ark' } };
            }
            return {
              status: 200,
              body: { id: 'PASSIVE_OK_2', timestamp: '2026-12-06T12:00:00+08:00' },
            };
          case 'passive_40034004_once':
            if (attemptInMode === 1) {
              return { status: 400, body: { err_code: 40034004, message: 'retry passive media' } };
            }
            return {
              status: 200,
              body: { id: 'PASSIVE_OK_3', timestamp: '2026-12-06T12:00:00+08:00' },
            };
        }
      },
    });

    const clock = new ManualClock(1_765_000_000_000);
    // Keep httpTimeoutMs distinct from retryDelayMs so sleepHistory polling never confuses the
    // in-flight HTTP timeout timer with SendScheduler's retry delay sleep.
    const httpTimeoutMs = 200;
    const retryDelayMs = 50;
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_U1',
      clientSecretForTests: 'FAKE_SEC_U1',
      allowSend: true,
      sendMode: 'free',
      allowedGroups: ['FAKE_GROUP_1'],
      httpTimeoutMs,
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });
    const scheduler = new SendScheduler({
      adapter,
      config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
      clock,
    });

    try {
      await adapter.start();

      // 1. Proactive sends (no msg_id/msg_seq) MUST NOT retry on 50055001, 50055006, 40034004, 502, 503, or timeout
      for (const caseMode of ['50055001', '50055006', '40034004', '502', '503'] as const) {
        mode = caseMode;
        const postsBefore = server.messagePosts.length;
        const handle = scheduler.submitPlan({
          planId: `proactive-${caseMode}`,
          groupId: 'FAKE_GROUP_1',
          retryDelayMs,
          segments: [{ message: { segments: [{ type: 'text', text: `主动-${caseMode}` }] } }],
        });
        const res = await handle.done;
        expect(res.status).toBe('rejected');
        expect(res.segments[0]?.status).toBe('rejected');
        if (res.segments[0]?.status === 'rejected') {
          expect(res.segments[0].retryable).toBe(false);
        }
        expect(server.messagePosts.length - postsBefore).toBe(1);
        expect(server.messagePosts.at(-1)?.body?.['msg_id']).toBeUndefined();
        expect(server.messagePosts.at(-1)?.body?.['msg_seq']).toBeUndefined();
      }

      // Timeout on proactive send -> UnknownOutcomeError(retryable=false), ONLY 1 POST /messages
      mode = 'timeout';
      const postsBeforeTimeout = server.messagePosts.length;
      const httpSleepsBeforeTimeout = clock.sleepHistory.filter((d) => d === httpTimeoutMs).length;
      const timeoutHandle = scheduler.submitPlan({
        planId: 'proactive-timeout',
        groupId: 'FAKE_GROUP_1',
        segments: [{ message: { segments: [{ type: 'text', text: '主动超时' }] } }],
      });
      await waitForCondition(
        () =>
          server.messagePosts.length === postsBeforeTimeout + 1 &&
          clock.sleepHistory.filter((d) => d === httpTimeoutMs).length > httpSleepsBeforeTimeout,
        'proactive timeout posted',
      );
      await clock.advanceBy(httpTimeoutMs);
      const timeoutRes = await timeoutHandle.done;
      expect(timeoutRes.status).toBe('unknown');
      expect(server.messagePosts.length - postsBeforeTimeout).toBe(1);

      // 2. Passive sends (with msg_id + msg_seq) STILL retry safely on 50055001, 50055006, 40034004
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_U1_PASSIVE',
          group_openid: 'FAKE_GROUP_1',
          timestamp: clock.now(),
          content: 'hi',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_U1_PASSIVE registered',
      );

      for (const pMode of [
        'passive_50055001_once',
        'passive_50055006_once',
        'passive_40034004_once',
      ] as const) {
        mode = pMode;
        attemptInMode = 0;
        const postsBefore = server.messagePosts.length;
        const sleepsBefore = clock.sleepHistory.filter((d) => d === retryDelayMs).length;
        const handle = scheduler.submitPlan({
          planId: `passive-${pMode}`,
          groupId: 'FAKE_GROUP_1',
          passiveToken: 'MSG_U1_PASSIVE',
          retryDelayMs,
          segments: [{ message: { segments: [{ type: 'text', text: pMode }] } }],
        });
        await waitForCondition(
          () =>
            server.messagePosts.length >= postsBefore + 1 &&
            clock.sleepHistory.filter((d) => d === retryDelayMs).length > sleepsBefore,
          `${pMode} retry sleep scheduled`,
        );
        await clock.advanceBy(retryDelayMs);
        const res = await handle.done;
        expect(res.status).toBe('confirmed');
        expect(server.messagePosts.length - postsBefore).toBe(2);
        const pair = server.messagePosts.slice(-2);
        expect(pair[0]?.body?.['msg_id']).toBe('MSG_U1_PASSIVE');
        expect(pair[1]?.body?.['msg_id']).toBe('MSG_U1_PASSIVE');
        expect(pair[0]?.body?.['msg_seq']).toBe(pair[1]?.body?.['msg_seq']);
      }
    } finally {
      scheduler.stop();
      await adapter.stop();
      await server.close();
    }
  });

  it('enforces atomic fd localPath reading (rejects hard links, post-check symlink swap, and >5MB fstat), QPS pre-check/accounting for 304080 cache refresh, and aborts refresh when stopping (Fix U-2, U-3, U-5)', async () => {
    const temp = createTempDir();
    const mediaDir = path.join(temp.dir, 'media');
    const outsideDir = path.join(temp.dir, 'outside');
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validPng = path.join(mediaDir, 'ok.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(validPng, pngBytes);

    const outsidePng = path.join(outsideDir, 'outside.png');
    writeFileSync(outsidePng, pngBytes);

    const hardlinkPng = path.join(mediaDir, 'hardlink.png');
    linkSync(outsidePng, hardlinkPng);

    const oversizedPng = path.join(mediaDir, 'huge.png');
    const hugeBuf = Buffer.alloc(5 * 1024 * 1024 + 100, 0x42);
    pngBytes.copy(hugeBuf, 0);
    writeFileSync(oversizedPng, hugeBuf);

    const toctouPng = path.join(mediaDir, 'toctou.png');
    writeFileSync(toctouPng, pngBytes);
    let swapToctou = false;

    let adapterRef: QqbotAdapter | null = null;
    let msgMode: 'ok' | '304080_once' | '304080_then_stop' = 'ok';
    let msgAttempts = 0;

    const server = await startFakeQqbotServer({
      onMessagePost: () => {
        msgAttempts += 1;
        if (msgMode === '304080_once' && msgAttempts === 1) {
          return { status: 400, body: { err_code: 304080, message: 'stale file_info' } };
        }
        if (msgMode === '304080_then_stop') {
          void adapterRef?.stop();
          return {
            status: 400,
            body: { err_code: 304080, message: 'stale file_info while stopping' },
          };
        }
        return {
          status: 200,
          body: { id: `BOT_U_MSG_${msgAttempts}`, timestamp: '2026-12-06T12:00:00+08:00' },
        };
      },
    });

    const clock = new ManualClock(1_765_000_000_000);
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_U_MEDIA',
      clientSecretForTests: 'FAKE_SEC_U_MEDIA',
      allowSend: true,
      sendMode: 'passive-only',
      allowedGroups: ['FAKE_GROUP_1'],
      allowedMediaRoots: [mediaDir],
      maxMessagesPerSecond: 2,
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
      beforeLocalFileOpenForTests: (resolvedTarget) => {
        if (swapToctou && resolvedTarget === toctouPng) {
          unlinkSync(toctouPng);
          symlinkSync(outsidePng, toctouPng);
        }
      },
    });
    adapterRef = adapter;

    try {
      await adapter.start();
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_U_MEDIA_1',
          group_openid: 'FAKE_GROUP_1',
          timestamp: clock.now(),
          content: 'media',
          author: { member_openid: 'U1' },
        },
        2,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
        'MSG_U_MEDIA_1 registered',
      );

      // 1. Hard link inside allowedMediaRoots is rejected (nlink > 1) with zero /files calls
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_U_MEDIA_1',
          segments: [{ type: 'image', localPath: hardlinkPng }],
        }),
      ).rejects.toMatchObject({ reason: 'unauthorized', retryable: false });
      expect(server.filePosts).toHaveLength(0);

      // 2. Post-check replacement (swapped to symlink right before open) is rejected atomically (O_NOFOLLOW)
      swapToctou = true;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_U_MEDIA_1',
          segments: [{ type: 'image', localPath: toctouPng }],
        }),
      ).rejects.toMatchObject({ reason: 'unauthorized', retryable: false });
      swapToctou = false;
      expect(server.filePosts).toHaveLength(0);

      // 3. Oversized (> 5MB) file is rejected at fstat before reading bytes into memory
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_U_MEDIA_1',
          segments: [{ type: 'image', localPath: oversizedPng }],
        }),
      ).rejects.toMatchObject({ reason: 'capability_unsupported', retryable: false });
      expect(server.filePosts).toHaveLength(0);

      // 4. Populate file_info cache via first send (uses 1 QPS slot in current second)
      const firstSend = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_U_MEDIA_1',
        idempotencyKey: 'img-prime',
        segments: [{ type: 'image', localPath: validPng }],
      });
      expect(firstSend.status).toBe('confirmed');
      expect(server.filePosts).toHaveLength(1);
      expect(server.messagePosts).toHaveLength(1);

      // Currently 1/2 QPS slots used in this second -> sending a cached image requires 2 QPS slots,
      // so pre-check MUST reject with rate_limited BEFORE consuming passive msg_seq / remainingUses!
      const remBeforeQpsReject = adapter
        .getPassiveTokenPool()
        .getToken('FAKE_GROUP_1', 'MSG_U_MEDIA_1', clock.now())?.remainingUses;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_U_MEDIA_1',
          idempotencyKey: 'img-qps-blocked',
          segments: [{ type: 'image', localPath: validPng }],
        }),
      ).rejects.toMatchObject({ reason: 'rate_limited', retryable: false });
      expect(
        adapter.getPassiveTokenPool().getToken('FAKE_GROUP_1', 'MSG_U_MEDIA_1', clock.now())
          ?.remainingUses,
      ).toBe(remBeforeQpsReject);

      // 5. Advance 1s so 2/2 QPS slots are free -> cached image hits 304080, re-uploads /files,
      // resends POST /messages on SAME msg_seq, succeeds, and accounts BOTH POSTs in QPS window!
      await clock.advanceBy(1_000);
      msgMode = '304080_once';
      msgAttempts = 0;
      const refreshedRes = await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_U_MEDIA_1',
        idempotencyKey: 'img-refresh-qps',
        segments: [{ type: 'image', localPath: validPng }],
      });
      expect(refreshedRes.status).toBe('confirmed');
      expect(server.filePosts).toHaveLength(2);
      expect(server.messagePosts).toHaveLength(3);
      expect(server.messagePosts[1]?.body?.['msg_seq']).toBe(
        server.messagePosts[2]?.body?.['msg_seq'],
      );

      // Because the 304080 resend consumed the 2nd QPS slot, the very next send in the same second MUST hit rate_limited!
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_U_MEDIA_1',
          idempotencyKey: 'img-after-refresh-qps-full',
          segments: [{ type: 'text', text: 'over qps' }],
        }),
      ).rejects.toMatchObject({ reason: 'rate_limited', retryable: false });

      // 6. Advance 1s and trigger 304080 while adapter.stop() flips isStopping()=true -> MUST NOT re-upload or resend
      await clock.advanceBy(1_000);
      msgMode = '304080_then_stop';
      const filesBeforeStop = server.filePosts.length;
      const msgsBeforeStop = server.messagePosts.length;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_U_MEDIA_1',
          idempotencyKey: 'img-stop-during-refresh',
          segments: [{ type: 'image', localPath: validPng }],
        }),
      ).rejects.toBeInstanceOf(Error);
      expect(server.filePosts.length).toBe(filesBeforeStop);
      expect(server.messagePosts.length).toBe(msgsBeforeStop + 1);
    } finally {
      await adapter.stop();
      await server.close();
      temp.cleanup();
    }
  });

  it('b41.67: counts multi-submessage QqbotAdapter segments in DailySendLedger & passive quota, prevents overshoot, handles partial delivery rejection, retry, all-rejected, unknown, zero sub-messages, and N=1 regression', async () => {
    const temp = createTempDir();
    const validPng = path.join(temp.dir, 'sub.png');
    writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    let fileMode: 'ok' | '304025' = 'ok';
    let msgMode:
      | 'ok'
      | 'reject_seq2_40054007'
      | 'reject_seq2_50055001_once'
      | 'audit_seq2_304023'
      | 'reject_all_40054007' = 'ok';
    let seq2Attempts = 0;

    const server = await startFakeQqbotServer({
      onFilePost: (_body, _call, idx) => {
        if (fileMode === '304025') {
          return {
            status: 400,
            body: { err_code: 304025, message: 'media risk control rejected' },
          };
        }
        return {
          status: 200,
          body: {
            file_uuid: `FU_MULTI_${idx}`,
            file_info: `FI_MULTI_${idx}`,
            ttl: 0,
          },
        };
      },
      onMessagePost: (body, _call, idx) => {
        const msgSeq = body['msg_seq'];
        if (msgMode === 'reject_all_40054007') {
          return { status: 400, body: { err_code: 40054007, message: 'invalid message' } };
        }
        if (msgMode === 'reject_seq2_40054007' && msgSeq === 2) {
          return { status: 400, body: { err_code: 40054007, message: 'sub 2 invalid' } };
        }
        if (msgMode === 'reject_seq2_50055001_once' && msgSeq === 2) {
          seq2Attempts += 1;
          if (seq2Attempts === 1) {
            return { status: 500, body: { err_code: 50055001, message: 'transient sub 2 error' } };
          }
        }
        if (msgMode === 'audit_seq2_304023' && msgSeq === 2) {
          return {
            status: 400,
            body: { err_code: 304023, message: 'pending manual audit', trace_id: 'TR_MULTI_1' },
          };
        }
        return {
          status: 200,
          body: {
            id: `QQ_MULTI_${idx}`,
            timestamp: '2026-12-09T12:00:00+08:00',
            ext_info: { ref_idx: `REF_MULTI_${idx}` },
          },
        };
      },
    });

    const clock = new ManualClock(new Date('2026-12-09T12:00:00+08:00').getTime());
    const store = await SqliteStore.open({ path: ':memory:' });

    const createAdapter = (maxPassiveRepliesPerMsg = 5) =>
      new QqbotAdapter({
        appId: 'FAKE_APP_MULTI',
        clientSecretForTests: 'FAKE_SECRET_MULTI',
        allowSend: true,
        sendMode: 'passive-only',
        maxPassiveRepliesPerMsg,
        allowedGroups: ['FAKE_GROUP_1'],
        allowedMediaRoots: [temp.dir],
        maxMessagesPerSecond: 20,
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
      });

    try {
      // Part A: N=3 all confirmed, daily limit overshoot prevention, and N=2 exact fit
      {
        const adapter = createAdapter(5);
        await adapter.start();
        const ledger = new DailySendLedger({
          store,
          limit: 5,
          dayResetOffsetMinutes: 480,
          clock,
        });
        const scheduler = new SendScheduler({
          adapter,
          config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
          clock,
          dailySendLedger: ledger,
        });

        try {
          server.pushDispatch(
            'GROUP_MESSAGE_CREATE',
            {
              id: 'MSG_MULTI_A',
              group_openid: 'FAKE_GROUP_1',
              timestamp: clock.now(),
              content: 'hi',
              author: { member_openid: 'U1' },
            },
            2,
          );
          await waitForCondition(
            () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
            'MSG_MULTI_A registered',
          );

          const msg3 = {
            segments: [
              { type: 'text' as const, text: '第一段文字' },
              { type: 'image' as const, localPath: validPng },
              { type: 'text' as const, text: '第二段文字' },
            ],
          };
          expect(adapter.countOutboundSubMessages(msg3)).toBe(3);

          // 1) N=3 succeeds -> DailySendLedger = 3/5, passive remainingUses = 5 - 3 = 2
          const res3 = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_MULTI_A',
            segments: [{ message: msg3 }],
          }).done;
          expect(res3.status).toBe('confirmed');
          expect(res3.sentCount).toBe(1);
          expect(res3.deliveredCount).toBe(3);
          expect(server.messagePosts).toHaveLength(3);
          expect(server.messagePosts.map((p) => p.body?.['msg_seq'])).toEqual([1, 2, 3]);
          expect((await ledger.getStatus()).sentCount).toBe(3);
          expect(
            adapter
              .getPassiveTokenPool()
              .getTokenForMessage('FAKE_GROUP_1', 'MSG_MULTI_A', clock.now())?.remainingUses,
          ).toBe(2);

          // 2) Remaining daily=2, passive=2 -> another N=3 MUST be rejected upfront with 0 HTTP calls!
          const postsBeforeOvershoot = server.messagePosts.length;
          const filesBeforeOvershoot = server.filePosts.length;
          const overRes = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_MULTI_A',
            segments: [{ message: msg3 }],
          }).done;
          expect(overRes.status).toBe('rejected');
          expect(overRes.failureReason).toBe('invalid_passive_token');
          expect(server.messagePosts).toHaveLength(postsBeforeOvershoot);
          expect(server.filePosts).toHaveLength(filesBeforeOvershoot);
          expect((await ledger.getStatus()).sentCount).toBe(3);

          // Register a new passive token with 5 uses -> daily limit still has only 2 slots left, so N=3 rejects with daily_send_limit!
          server.pushDispatch(
            'GROUP_MESSAGE_CREATE',
            {
              id: 'MSG_MULTI_A2',
              group_openid: 'FAKE_GROUP_1',
              timestamp: clock.now(),
              content: 'hi2',
              author: { member_openid: 'U1' },
            },
            3,
          );
          await waitForCondition(
            () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 2,
            'MSG_MULTI_A2 registered',
          );
          const dailyOverRes = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_MULTI_A2',
            segments: [{ message: msg3 }],
          }).done;
          expect(dailyOverRes.status).toBe('rejected');
          expect(dailyOverRes.failureReason).toBe('daily_send_limit');
          expect(server.messagePosts).toHaveLength(postsBeforeOvershoot);
          expect((await ledger.getStatus()).sentCount).toBe(3);

          // 3) N=2 ([text, image]) fits in remaining 2 daily slots and 2 passive uses of MSG_MULTI_A
          const msg2 = {
            segments: [
              { type: 'text' as const, text: '收尾文字' },
              { type: 'image' as const, localPath: validPng },
            ],
          };
          const res2 = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_MULTI_A',
            segments: [{ message: msg2 }],
          }).done;
          expect(res2.status).toBe('confirmed');
          expect(res2.deliveredCount).toBe(2);
          expect((await ledger.getStatus()).sentCount).toBe(5);
          expect(
            adapter
              .getPassiveTokenPool()
              .getTokenForMessage('FAKE_GROUP_1', 'MSG_MULTI_A', clock.now()),
          ).toBeNull();
          expect(
            adapter
              .getPassiveTokenPool()
              .getEntrySnapshot('FAKE_GROUP_1', 'MSG_MULTI_A', clock.now())?.remainingUses,
          ).toBe(0);
        } finally {
          scheduler.stop();
          await adapter.stop();
        }
      }

      // Part B: Next day - partial delivery + RejectedError (/files & /messages), retry with remainingUses=0, all-rejected, unknown (304023), zero sub-messages, and N=1 regression
      await clock.advanceBy(24 * 3_600_000);
      {
        const adapter = createAdapter(5);
        await adapter.start();
        const ledger = new DailySendLedger({
          store,
          limit: 20,
          dayResetOffsetMinutes: 480,
          clock,
        });
        const scheduler = new SendScheduler({
          adapter,
          config: {
            ...createDefaultSendConfig(),
            accountPerMinute: 100,
            groupPerMinute: 100,
            pauseOnRateLimitMs: 50,
          },
          clock,
          dailySendLedger: ledger,
        });

        try {
          for (const [idx, id] of [
            'MSG_PART_FILES',
            'MSG_PART_MSG',
            'MSG_ALL_REJ',
            'MSG_UNK_304023',
            'MSG_ZERO_AND_N1',
          ].entries()) {
            server.pushDispatch(
              'GROUP_MESSAGE_CREATE',
              {
                id,
                group_openid: 'FAKE_GROUP_1',
                timestamp: clock.now() + idx,
                content: `part-${idx}`,
                author: { member_openid: 'U1' },
              },
              10 + idx,
            );
          }
          await waitForCondition(
            () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 5,
            'Part B triggers registered',
          );

          // B1) Partial delivery: sub0 succeeds, sub1 (/files) rejects with 304025 risk_control ->
          //     keeps 1 daily slot (refunds 2), passive remainingUses = 4
          fileMode = '304025';
          const msg3Url = {
            segments: [
              { type: 'text' as const, text: '先发文本' },
              { type: 'image' as const, url: 'https://cdn.example.com/blocked.png' },
              { type: 'text' as const, text: '未发文本' },
            ],
          };
          const postsBeforeB1 = server.messagePosts.length;
          const b1Res = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_PART_FILES',
            segments: [{ message: msg3Url }],
          }).done;
          expect(b1Res.status).toBe('partial');
          expect(b1Res.sentCount).toBe(0);
          expect(b1Res.deliveredCount).toBe(1);
          expect(b1Res.failureReason).toBe('risk_control');
          expect(b1Res.segments[0]).toMatchObject({
            status: 'rejected',
            reason: 'risk_control',
            deliveredCount: 1,
          });
          expect(server.messagePosts.length - postsBeforeB1).toBe(1);
          expect((await ledger.getStatus()).sentCount).toBe(1);
          expect(
            adapter
              .getPassiveTokenPool()
              .getTokenForMessage('FAKE_GROUP_1', 'MSG_PART_FILES', clock.now())?.remainingUses,
          ).toBe(4);
          fileMode = 'ok';
          await clock.advanceBy(50);

          // B2) Partial delivery: sub0 succeeds, sub1 (POST /messages) rejects 40054007, sub2 never sent ->
          //     keeps 1 daily slot (total=2), sub2 never allocates msg_seq (remainingUses = 3)
          msgMode = 'reject_seq2_40054007';
          const postsBeforeB2 = server.messagePosts.length;
          const b2Res = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_PART_MSG',
            segments: [
              {
                message: {
                  segments: [
                    { type: 'text', text: 's0' },
                    { type: 'image', url: 'https://cdn.example.com/b2.png' },
                    { type: 'text', text: 's2-never' },
                  ],
                },
              },
            ],
          }).done;
          expect(b2Res.status).toBe('partial');
          expect(b2Res.deliveredCount).toBe(1);
          expect(server.messagePosts.length - postsBeforeB2).toBe(2);
          expect((await ledger.getStatus()).sentCount).toBe(2);
          expect(
            adapter
              .getPassiveTokenPool()
              .getTokenForMessage('FAKE_GROUP_1', 'MSG_PART_MSG', clock.now())?.remainingUses,
          ).toBe(3);

          // B3) All rejected on sub0 (0/2 delivered) -> refunds all 2 (total stays 2)
          msgMode = 'reject_all_40054007';
          const b3Res = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_ALL_REJ',
            segments: [
              {
                message: {
                  segments: [
                    { type: 'text', text: 'bad0' },
                    { type: 'image', url: 'https://cdn.example.com/bad1.png' },
                  ],
                },
              },
            ],
          }).done;
          expect(b3Res.status).toBe('rejected');
          expect(b3Res.deliveredCount).toBe(0);
          expect((await ledger.getStatus()).sentCount).toBe(2);

          // B4) UnknownOutcomeError (304023) on sub1 after sub0 confirmed ->
          //     retains 1 confirmed + 1 uncertain = 2 (total 2 -> 4), refunds unattempted sub2!
          msgMode = 'audit_seq2_304023';
          const postsBeforeB4 = server.messagePosts.length;
          const b4Res = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_UNK_304023',
            maxUnknownRetries: 0,
            segments: [
              {
                message: {
                  segments: [
                    { type: 'text', text: 'ok0' },
                    { type: 'image', url: 'https://cdn.example.com/unk1.png' },
                    { type: 'text', text: 'never2' },
                  ],
                },
              },
            ],
          }).done;
          expect(b4Res.status).toBe('partial');
          expect(b4Res.deliveredCount).toBe(1);
          expect(b4Res.segments[0]).toMatchObject({
            status: 'unknown',
            reason: 'pending_manual_audit',
            deliveredCount: 1,
          });
          expect(server.messagePosts.length - postsBeforeB4).toBe(2);
          expect((await ledger.getStatus()).sentCount).toBe(4);

          // B5) Zero sub-messages (empty text) consumes 0 daily slots and 0 passive uses
          msgMode = 'ok';
          const b5Zero = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_ZERO_AND_N1',
            segments: [{ message: { segments: [{ type: 'text', text: '   ' }] } }],
          }).done;
          expect(b5Zero.status).toBe('rejected');
          expect(b5Zero.failureReason).toBe('invalid_message');
          expect(b5Zero.deliveredCount).toBe(0);
          expect((await ledger.getStatus()).sentCount).toBe(4);
          expect(
            adapter
              .getPassiveTokenPool()
              .getTokenForMessage('FAKE_GROUP_1', 'MSG_ZERO_AND_N1', clock.now())?.remainingUses,
          ).toBe(5);

          // B6) N=1 regression: single text segment counts 1 daily & 1 passive
          const b6One = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_ZERO_AND_N1',
            segments: [{ message: { segments: [{ type: 'text', text: 'N=1正常' }] } }],
          }).done;
          expect(b6One.status).toBe('confirmed');
          expect(b6One.sentCount).toBe(1);
          expect(b6One.deliveredCount).toBe(1);
          expect((await ledger.getStatus()).sentCount).toBe(5);
          expect(
            adapter
              .getPassiveTokenPool()
              .getTokenForMessage('FAKE_GROUP_1', 'MSG_ZERO_AND_N1', clock.now())?.remainingUses,
          ).toBe(4);
        } finally {
          scheduler.stop();
          await adapter.stop();
        }
      }

      // Part C: Partial delivery + retryable 50055001 when maxPassiveRepliesPerMsg=2 and N=2 (remainingUses drops to 0 on attempt 1)
      {
        const adapter = createAdapter(2);
        await adapter.start();
        const ledger = new DailySendLedger({
          store,
          limit: 20,
          dayResetOffsetMinutes: 480,
          clock,
        });
        const scheduler = new SendScheduler({
          adapter,
          config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
          clock,
          dailySendLedger: ledger,
        });

        try {
          server.pushDispatch(
            'GROUP_MESSAGE_CREATE',
            {
              id: 'MSG_RETRY_MULTI',
              group_openid: 'FAKE_GROUP_1',
              timestamp: clock.now(),
              content: 'retry-multi',
              author: { member_openid: 'U1' },
            },
            30,
          );
          await waitForCondition(
            () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') > 0,
            'MSG_RETRY_MULTI registered',
          );

          msgMode = 'reject_seq2_50055001_once';
          seq2Attempts = 0;
          const postsBeforeC = server.messagePosts.length;
          const sleepsBeforeC = clock.sleepHistory.filter((d) => d === 50).length;

          const handle = scheduler.submitPlan({
            planId: 'plan-retry-multi',
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_RETRY_MULTI',
            maxRetryableRejections: 1,
            retryDelayMs: 50,
            segments: [
              {
                message: {
                  segments: [
                    { type: 'text', text: 'first-ok' },
                    { type: 'image', localPath: validPng },
                  ],
                },
              },
            ],
          });

          await waitForCondition(
            () => clock.sleepHistory.filter((d) => d === 50).length > sleepsBeforeC,
            'multi-submessage retry sleep scheduled',
          );
          // After attempt 1: sub0 confirmed (1), sub1 failed retryably -> ledger temporarily 5 + 1 = 6!
          expect((await ledger.getStatus()).sentCount).toBe(6);

          await clock.advanceBy(50);
          const resC = await handle.done;
          expect(resC.status).toBe('confirmed');
          expect(resC.sentCount).toBe(1);
          expect(resC.deliveredCount).toBe(2);
          // sub0 was NOT re-sent on attempt 2: total 3 POSTs (seq1 once, seq2 twice)
          const cPosts = server.messagePosts.slice(postsBeforeC);
          expect(cPosts.map((p) => p.body?.['msg_seq'])).toEqual([1, 2, 2]);
          // Final ledger count: 5 + 2 = 7 (no double counting!)
          expect((await ledger.getStatus()).sentCount).toBe(7);
        } finally {
          scheduler.stop();
          await adapter.stop();
        }
      }
    } finally {
      await store.close();
      await server.close();
      temp.cleanup();
    }
  });

  it('b41.104: ordinary QQ text prefers native reply without guessing, falls back to reliable nickname or omits, and strips echoed/malformed/32-hex/split raw IDs', async () => {
    const server = await startFakeQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const hexTarget = '0123456789ABCDEF0123456789ABCDEF';
    const hexIdEqualsNick = 'FEDCBA9876543210FEDCBA9876543210';
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_104A',
      clientSecretForTests: 'FAKE_SEC_104A',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await adapter.start();

      // MSG_IDX_HEX: has msg_idx and real member_openid, nickname === ID
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_IDX_HEX',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-13T12:00:00+08:00',
          content: '在吗',
          author: { member_openid: hexIdEqualsNick, username: hexIdEqualsNick },
          message_scene: { source: 'default', ext: ['msg_idx=REFIDX_HEX_1'] },
        },
        2,
      );
      // MSG_ALICE_NO_IDX: has reliable nickname 'Alice', NO msg_idx
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_ALICE_NO_IDX',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-13T12:00:01+08:00',
          content: '我叫Alice',
          author: { member_openid: hexTarget, username: 'Alice' },
        },
        3,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 2,
        'b41.104 inbound registered',
      );

      // 1) Ordinary @ without explicit replyTo upgrades to native message_reference when passiveToken matches target with msg_idx
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_IDX_HEX',
        segments: [
          { type: 'at', userId: hexIdEqualsNick },
          { type: 'text', text: '在的呀' },
        ],
      });
      expect(server.messagePosts[0]?.body).toEqual({
        msg_type: 0,
        content: '在的呀',
        msg_id: 'MSG_IDX_HEX',
        msg_seq: 1,
        message_reference: { message_id: 'REFIDX_HEX_1' },
      });

      // 2) Target is different user (hexTarget='Alice') while passiveToken belongs to hexIdEqualsNick ->
      //    MUST NOT mis-quote MSG_IDX_HEX, falls back to reliable @Alice
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_IDX_HEX',
        segments: [
          { type: 'at', userId: hexTarget },
          { type: 'text', text: '下午好' },
        ],
      });
      expect(server.messagePosts[1]?.body).toEqual({
        msg_type: 0,
        content: '@Alice 下午好',
        msg_id: 'MSG_IDX_HEX',
        msg_seq: 2,
      });

      // 3) Target has nickname === ID and NO ref_idx (or explicit replyTo points elsewhere) ->
      //    no reliable nickname so omit @, keep useful body text only
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_ALICE_NO_IDX',
        segments: [
          { type: 'at', userId: hexIdEqualsNick, name: hexIdEqualsNick },
          { type: 'text', text: '记得喝水' },
        ],
      });
      expect(server.messagePosts[2]?.body).toEqual({
        msg_type: 0,
        content: '记得喝水',
        msg_id: 'MSG_ALICE_NO_IDX',
        msg_seq: 1,
      });

      // 4) Fallback sanitization covers LLM echoes, malformed tags, entity/fullwidth, bare 32-hex (incl zero-width),
      //    ROBOT message IDs, and cross-adjacent-segment splicing while keeping useful text + math/40-char SHA
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_ALICE_NO_IDX',
        segments: [
          { type: 'text', text: `<@${hexTarget}> <qqbot-at-user id="${hexIdEqualsNick}" /> ` },
          { type: 'text', text: '&lt;@0123456789ABCDEF0123456789ABCDEF&gt; ' },
          { type: 'text', text: '＜qqbot-at-user id="ABC" /＞ ' },
          { type: 'text', text: `<@01234567 <qqbot-at-user id='998877' 算了 ` },
          { type: 'text', text: `0123456789ABCDEF\u200B0123456789ABCDEF ` },
          { type: 'text', text: `ROBOT1.0_abcd1234 ` },
          { type: 'text', text: '3 < 5 且 commit=1234567890abcdef1234567890abcdef12345678' },
        ],
      });
      expect(server.messagePosts[3]?.body).toEqual({
        msg_type: 0,
        content: '算了 3 < 5 且 commit=1234567890abcdef1234567890abcdef12345678',
        msg_id: 'MSG_ALICE_NO_IDX',
        msg_seq: 2,
      });

      // Cross-adjacent-segment splicing of `<qqbot-at-user ... />`, bare 32-hex, and known 32-hex glued to adjacent hex chars (`A+ID`, `ID+abc`)
      // while preserving unrelated 40-char SHA hashes
      await adapter.sendGroupMessage('FAKE_GROUP_1', {
        passiveToken: 'MSG_ALICE_NO_IDX',
        segments: [
          { type: 'text', text: '看看 <qqbot-at-user id="' },
          { type: 'text', text: `${hexTarget}" /> 还有 A${hexTarget.slice(0, 16)}` },
          { type: 'text', text: `${hexTarget.slice(16)}abc @${hexIdEqualsNick.toLowerCase()}xyz` },
          { type: 'text', text: ' sha=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b 就这样' },
        ],
      });
      expect(server.messagePosts[4]?.body).toEqual({
        msg_type: 0,
        content: '看看 还有 A abc xyz sha=9f86d081884c7d659a2feaa0c55ad015a3bf4f1b 就这样',
        msg_id: 'MSG_ALICE_NO_IDX',
        msg_seq: 3,
      });

      // 5) Text that becomes empty after stripping tags/IDs is rejected cleanly (no empty send, no HTTP)
      const countBeforeEmpty = server.messagePosts.length;
      await expect(
        adapter.sendGroupMessage('FAKE_GROUP_1', {
          passiveToken: 'MSG_ALICE_NO_IDX',
          segments: [
            {
              type: 'text',
              text: `<@${hexTarget}> <qqbot-at-user id="${hexIdEqualsNick}" /> ${hexTarget}`,
            },
          ],
        }),
      ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
      expect(server.messagePosts).toHaveLength(countBeforeEmpty);

      // 6) at + image where at is omitted counts as 1 sub-message (image only) and sends only msg_type=7
      const imgMessage = {
        passiveToken: 'MSG_IDX_HEX',
        segments: [
          { type: 'at' as const, userId: hexIdEqualsNick },
          { type: 'image' as const, url: 'https://cdn.example.com/ok.png' },
        ],
      };
      expect(adapter.countOutboundSubMessages(imgMessage, 'FAKE_GROUP_1')).toBe(1);
      await adapter.sendGroupMessage('FAKE_GROUP_1', imgMessage);
      expect(server.messagePosts.at(-1)?.body).toMatchObject({
        msg_type: 7,
        msg_id: 'MSG_IDX_HEX',
        message_reference: { message_id: 'REFIDX_HEX_1' },
      });
    } finally {
      await adapter.stop();
      await server.close();
    }
  });

  it('b41.104: directed interaction requires verified real same-group member_openid, forbids free Markdown/tag/link/id-fallback & plain-text retry, and rejects platform denial cleanly', async () => {
    let msgMode: 'ok' | '50055001_once' | 'deny_304036' | 'deny_40034127' = 'ok';
    const server = await startFakeQqbotServer({
      onMessagePost: () => {
        if (msgMode === '50055001_once') {
          msgMode = 'ok';
          return { status: 500, body: { err_code: 50055001, message: 'retryable server err' } };
        }
        if (msgMode === 'deny_304036') {
          return { status: 400, body: { err_code: 304036, message: '无Markdown模板权限' } };
        }
        if (msgMode === 'deny_40034127') {
          return { status: 400, body: { err_code: 40034127, message: '无markdown权限' } };
        }
        return {
          status: 200,
          body: {
            id: `OUT_MD_${server.messagePosts.length}`,
            timestamp: '2026-12-13T12:00:00+08:00',
            ext_info: { ref_idx: `REFIDX_MD_${server.messagePosts.length}` },
          },
        };
      },
    });
    const clock = new ManualClock(1_765_000_000_000);
    const verifiedHexBot = 'AABBCCDDEEFF00112233445566778899';
    const configuredHexBot = '11223344556677889900AABBCCDDEEFF';
    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_104B',
      clientSecretForTests: 'FAKE_SEC_104B',
      allowSend: true,
      allowedGroups: ['FAKE_GROUP_1'],
      knownBotIds: [configuredHexBot],
      clock,
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: () => undefined,
      errorOut: () => undefined,
    });

    try {
      await adapter.start();

      // Verified same-group speaker with real author.member_openid
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_BOT_SPEAK',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-13T12:00:00+08:00',
          content: '今天我值班',
          author: { member_openid: verifiedHexBot, username: '游戏助手', bot: true },
        },
        2,
      );
      // Author with ONLY `id` (missing `member_openid`): MUST NEVER be used as member_openid fallback!
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_ID_ONLY_SPEAK',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-13T12:00:01+08:00',
          content: '我只有 author.id',
          author: { id: 'ONLY_AUTHOR_ID_1', username: 'NoMemberOpenId' },
        },
        3,
      );
      // Mention-only user in `mentions[]` who never spoke in group
      server.pushDispatch(
        'GROUP_MESSAGE_CREATE',
        {
          id: 'MSG_ALICE_TRIG',
          group_openid: 'FAKE_GROUP_1',
          timestamp: '2026-12-13T12:00:02+08:00',
          content: '<@FAKE_BOT_ID> 去签到',
          author: { member_openid: 'ALICE_OPENID_104', username: 'Alice' },
          mentions: [
            { id: 'FAKE_BOT_ID', username: 'FakeBot', is_you: true },
            { id: 'MENTION_ONLY_UID', member_openid: 'MENTION_ONLY_UID', username: '路人' },
            {
              id: 'MENTION_BOT_UID',
              member_openid: 'MENTION_BOT_UID',
              username: '路人助手',
              bot: true,
            },
          ],
        },
        4,
      );
      await waitForCondition(
        () => adapter.getPassiveTokenPool().size('FAKE_GROUP_1') >= 3,
        'b41.104b events registered',
      );

      // 1) author.id-only fallback MUST return null in getMemberInfo and reject interaction without HTTP call
      expect(await adapter.getMemberInfo('FAKE_GROUP_1', 'ONLY_AUTHOR_ID_1')).toBeNull();
      expect(await adapter.getMemberInfo('FAKE_GROUP_1', 'MENTION_ONLY_UID')).toBeNull();
      expect(await adapter.getMemberInfo('FAKE_GROUP_1', 'MENTION_BOT_UID')).toBeNull();

      // 1b) Direct outbound @ targeting non-trigger known bots (author.bot=true / knownBotIds / mention.bot=true)
      //     WITHOUT interaction=true MUST reject cleanly without HTTP calls or @nickname fallback
      for (const nonTriggerBotUid of [verifiedHexBot, configuredHexBot, 'MENTION_BOT_UID']) {
        for (const nonIntFlag of [undefined, false] as const) {
          await expect(
            adapter.sendGroupMessage('FAKE_GROUP_1', {
              passiveToken: 'MSG_ALICE_TRIG',
              ...(nonIntFlag !== undefined ? { interaction: nonIntFlag } : {}),
              segments: [
                { type: 'at', userId: nonTriggerBotUid, name: '游戏助手' },
                { type: 'text', text: '签到' },
              ],
            }),
          ).rejects.toMatchObject({ reason: 'invalid_message', retryable: false });
        }
      }

      for (const badOutgoing of [
        // author.id fallback target
        {
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [
            { type: 'at' as const, userId: 'ONLY_AUTHOR_ID_1' },
            { type: 'text' as const, text: '签到' },
          ],
        },
        // mention-only unverified stranger
        {
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [
            { type: 'at' as const, userId: 'MENTION_ONLY_UID' },
            { type: 'text' as const, text: '签到' },
          ],
        },
        // numeric QQ number
        {
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [
            { type: 'at' as const, userId: '123456789' },
            { type: 'text' as const, text: '签到' },
          ],
        },
        // missing target at segment
        {
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [{ type: 'text' as const, text: '签到' }],
        },
        // multiple targets
        {
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [
            { type: 'at' as const, userId: verifiedHexBot },
            { type: 'at' as const, userId: 'ALICE_OPENID_104' },
            { type: 'text' as const, text: '签到' },
          ],
        },
        // image mixed into interaction
        {
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [
            { type: 'at' as const, userId: verifiedHexBot },
            { type: 'text' as const, text: '签到' },
            { type: 'image' as const, url: 'https://cdn.example.com/a.png' },
          ],
        },
        // free Markdown / tags / links / newlines / raw IDs injected into interaction command text
        ...[
          '**签到**',
          '*签到*',
          '# 标题',
          '> 引用',
          '`签到`',
          '[点我](https://evil.com)',
          'https://evil.com',
          '![pic](qqbot-media://x)',
          '签到 <qqbot-at-user id="ALICE_OPENID_104" />',
          '签到 <qqbot-at-everyone />',
          '签到\n下一行',
          `签到 ${verifiedHexBot}`,
        ].map((badText) => ({
          passiveToken: 'MSG_ALICE_TRIG',
          interaction: true,
          segments: [
            { type: 'at' as const, userId: verifiedHexBot },
            { type: 'text' as const, text: badText },
          ],
        })),
      ]) {
        await expect(adapter.sendGroupMessage('FAKE_GROUP_1', badOutgoing)).rejects.toMatchObject({
          reason: 'invalid_message',
          retryable: false,
        });
      }
      expect(server.messagePosts).toHaveLength(0);
      expect(
        adapter.getSendPolicy('FAKE_GROUP_1', { passiveToken: 'MSG_ALICE_TRIG' }).passiveToken
          ?.remainingUses,
      ).toBe(5);

      // 2) Valid verified same-group member_openid interaction sends msg_type=2 with markdown.content and NO top-level content!
      const scheduler = new SendScheduler({
        adapter,
        config: { ...createDefaultSendConfig(), accountPerMinute: 100, groupPerMinute: 100 },
        clock,
      });
      try {
        msgMode = '50055001_once';
        const sleepsBefore = clock.sleepHistory.filter((d) => d === 50).length;
        const h1 = scheduler.submitPlan({
          planId: 'plan-md-retry',
          groupId: 'FAKE_GROUP_1',
          passiveToken: 'MSG_ALICE_TRIG',
          retryDelayMs: 50,
          segments: [
            {
              message: {
                interaction: true,
                segments: [
                  { type: 'at', userId: verifiedHexBot },
                  { type: 'text', text: '签到！抽卡？' },
                ],
              },
            },
          ],
        });
        await waitForCondition(
          () => clock.sleepHistory.filter((d) => d === 50).length > sleepsBefore,
          '50055001 retry scheduled for markdown',
        );
        await clock.advanceBy(50);
        const r1 = await h1.done;
        expect(r1.status).toBe('confirmed');
        // Retry kept EXACT same msg_type=2 & (msg_id, msg_seq=1) - NEVER fell back to msg_type=0 plain text!
        expect(server.messagePosts).toHaveLength(2);
        for (const post of server.messagePosts) {
          expect(post.body).toEqual({
            msg_type: 2,
            markdown: {
              content: `<qqbot-at-user id="${verifiedHexBot}" /> 签到！抽卡？`,
            },
            msg_id: 'MSG_ALICE_TRIG',
            msg_seq: 1,
          });
          expect('content' in (post.body ?? {})).toBe(false);
        }

        // 3) Platform rejects Markdown (304036 / 40034127) -> MUST fail explicitly with capability_unsupported,
        //    NO plain-text retry!
        for (const denyMode of ['deny_304036', 'deny_40034127'] as const) {
          msgMode = denyMode;
          const postsBeforeDeny = server.messagePosts.length;
          const resDeny = await scheduler.submitPlan({
            groupId: 'FAKE_GROUP_1',
            passiveToken: 'MSG_ALICE_TRIG',
            segments: [
              {
                message: {
                  interaction: true,
                  segments: [
                    { type: 'at', userId: verifiedHexBot },
                    { type: 'text', text: '签到' },
                  ],
                },
              },
            ],
          }).done;
          expect(resDeny.status).toBe('rejected');
          expect(resDeny.failureReason).toBe('capability_unsupported');
          expect(server.messagePosts).toHaveLength(postsBeforeDeny + 1);
          expect(server.messagePosts.at(-1)?.body?.['msg_type']).toBe(2);
        }

        // 4) Control: ordinary reply to the bot that sent MSG_BOT_SPEAK (trigger sender itself) without interaction=true succeeds
        msgMode = 'ok';
        const triggerBotReply = await scheduler.submitPlan({
          groupId: 'FAKE_GROUP_1',
          passiveToken: 'MSG_BOT_SPEAK',
          segments: [
            {
              message: {
                segments: [
                  { type: 'at', userId: verifiedHexBot, name: '游戏助手' },
                  { type: 'text', text: '辛苦了' },
                ],
              },
            },
          ],
        }).done;
        expect(triggerBotReply.status).toBe('confirmed');
        expect(server.messagePosts.at(-1)?.body).toEqual({
          msg_type: 0,
          content: '@游戏助手 辛苦了',
          msg_id: 'MSG_BOT_SPEAK',
          msg_seq: 1,
        });
      } finally {
        scheduler.stop();
      }
    } finally {
      await adapter.stop();
      await server.close();
    }
  });
});
