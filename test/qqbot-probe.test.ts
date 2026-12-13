import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  ALLOWED_QQBOT_HTTP_CALLS,
  ALLOWED_QQBOT_WS_SEND_OPCODES,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_INVALID_SESSION,
  QQBOT_OP_RECONNECT,
  QQBOT_OP_RESUME,
  QqbotProbeClient,
  formatQqbotProbeSummary,
  validateQqbotApiBaseUrl,
  validateQqbotGatewayWsUrl,
  type CaptureFrameRecord,
} from '../src/capture/index.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { resolveDefaultQqbotProbeOutDir, runQqbotProbeCommand } from '../src/cli/qqbot-probe.js';
import { APP_SLUG, ENV_PREFIX } from '../src/config/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(
    mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-qqbot-probe-test-`)),
  );
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function createMemoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message: string) => stdout.push(message),
      stderr: (message: string) => stderr.push(message),
    },
  };
}

function readProbeJsonlRecords(outDir: string): {
  files: string[];
  records: CaptureFrameRecord[];
} {
  const files = readdirSync(outDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .map((name) => path.join(outDir, name));
  const records: CaptureFrameRecord[] = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const line of content.split('\n')) {
      if (line.trim().length === 0) {
        continue;
      }
      records.push(JSON.parse(line) as CaptureFrameRecord);
    }
  }
  return { files, records };
}

interface FakeQqbotServer {
  readonly apiBaseUrl: string;
  readonly wsUrl: string;
  readonly httpCalls: Array<{
    method: string;
    path: string;
    authorization?: string;
    body?: string;
  }>;
  readonly wsOpcodesReceived: number[];
  readonly wsPayloadsReceived: Array<{ connIdx: number; payload: Record<string, unknown> }>;
  close: () => Promise<void>;
}

type FakeQqbotProbeOptions = {
  onHttpRequest?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    bodyStr: string,
  ) => boolean;
  onTokenRequest?: (
    body: Record<string, unknown>,
    callCount: number,
    res: http.ServerResponse,
  ) => void;
  onGatewayRequest?: (
    req: http.IncomingMessage,
    defaultWsUrl: string,
    callCount: number,
    res: http.ServerResponse,
  ) => void;
  onWsConnection?: (
    ws: import('ws').WebSocket,
    connIdx: number,
    helpers: {
      sendJson: (payload: Record<string, unknown>) => void;
    },
  ) => void;
  onWsMessage?: (
    ws: import('ws').WebSocket,
    connIdx: number,
    payload: Record<string, unknown>,
    helpers: {
      sendJson: (payload: Record<string, unknown>) => void;
    },
  ) => void;
};

let sharedProbeServerPromise: Promise<{
  reset: (options: FakeQqbotProbeOptions) => FakeQqbotServer;
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedProbeServer() {
  const httpCalls: FakeQqbotServer['httpCalls'] = [];
  const wsOpcodesReceived: number[] = [];
  const wsPayloadsReceived: Array<{ connIdx: number; payload: Record<string, unknown> }> = [];
  let tokenCallCount = 0;
  let gatewayCallCount = 0;
  let connIdx = 0;
  let currentOptions: FakeQqbotProbeOptions = {};

  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
  });

  await new Promise<void>((resolve) => {
    wss.once('listening', () => resolve());
  });
  const wssAddr = wss.address();
  if (wssAddr === null || typeof wssAddr === 'string') {
    throw new Error('Unexpected WebSocketServer address');
  }
  const wsUrl = `ws://127.0.0.1:${wssAddr.port}/websocket/`;

  wss.on('connection', (ws) => {
    connIdx += 1;
    const currentConn = connIdx;
    const sendJson = (payload: Record<string, unknown>): void => {
      ws.send(JSON.stringify(payload));
    };

    ws.on('message', (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');
      const parsed = JSON.parse(text) as Record<string, unknown>;
      if (typeof parsed['op'] === 'number') {
        wsOpcodesReceived.push(parsed['op']);
      }
      wsPayloadsReceived.push({ connIdx: currentConn, payload: parsed });
      currentOptions.onWsMessage?.(ws, currentConn, parsed, { sendJson });
    });

    currentOptions.onWsConnection?.(ws, currentConn, { sendJson });
  });

  const httpServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      httpCalls.push({
        method: req.method ?? 'GET',
        path: reqUrl.pathname,
        ...(req.headers.authorization !== undefined
          ? { authorization: req.headers.authorization }
          : {}),
        ...(bodyStr.length > 0 ? { body: bodyStr } : {}),
      });

      if (currentOptions.onHttpRequest?.(req, res, reqUrl, bodyStr)) {
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/app/getAppAccessToken') {
        tokenCallCount += 1;
        let parsedBody: Record<string, unknown> = {};
        try {
          parsedBody = JSON.parse(bodyStr) as Record<string, unknown>;
        } catch {
          // ignore
        }
        if (currentOptions.onTokenRequest) {
          currentOptions.onTokenRequest(parsedBody, tokenCallCount, res);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'fake-access-token-1', expires_in: '7200' }));
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/gateway') {
        gatewayCallCount += 1;
        if (currentOptions.onGatewayRequest) {
          currentOptions.onGatewayRequest(req, wsUrl, gatewayCallCount, res);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: wsUrl }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const httpAddr = httpServer.address();
  if (httpAddr === null || typeof httpAddr === 'string') {
    throw new Error('Unexpected HTTP server address');
  }
  const apiBaseUrl = `http://127.0.0.1:${httpAddr.port}`;

  const clearState = (options: FakeQqbotProbeOptions = {}): void => {
    for (const client of wss.clients) {
      client.terminate();
    }
    httpCalls.length = 0;
    wsOpcodesReceived.length = 0;
    wsPayloadsReceived.length = 0;
    tokenCallCount = 0;
    gatewayCallCount = 0;
    connIdx = 0;
    currentOptions = options;
  };

  return {
    reset: (options: FakeQqbotProbeOptions): FakeQqbotServer => {
      clearState(options);
      return {
        apiBaseUrl,
        wsUrl,
        httpCalls,
        wsOpcodesReceived,
        wsPayloadsReceived,
        close: () => {
          clearState({});
          return Promise.resolve();
        },
      };
    },
    shutdown: async () => {
      clearState({});
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve, reject) => {
        wss.close((err) => (err ? reject(err) : resolve()));
      });
      httpServer.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

afterAll(async () => {
  if (sharedProbeServerPromise !== null) {
    const shared = await sharedProbeServerPromise;
    sharedProbeServerPromise = null;
    await shared.shutdown();
  }
});

async function startFakeQqbotServer(options: FakeQqbotProbeOptions): Promise<FakeQqbotServer> {
  if (sharedProbeServerPromise === null) {
    sharedProbeServerPromise = createSharedProbeServer();
  }
  const shared = await sharedProbeServerPromise;
  return shared.reset(options);
}

function assertNoSecretOrContentLeaked(text: string, forbiddenLiterals: readonly string[]): void {
  for (const literal of forbiddenLiterals) {
    expect(text).not.toContain(literal);
    expect(text).not.toContain(encodeURIComponent(literal));
    if (literal.length >= 4) {
      expect(text).not.toContain(Buffer.from(literal, 'utf8').toString('base64'));
    }
  }
}

describe('Official QQ Bot read-only probe (ir1s qqbot-probe)', () => {
  it('enforces strict read-only allowlists and contains no message-sending API paths in source', () => {
    expect([...ALLOWED_QQBOT_HTTP_CALLS].sort()).toEqual([
      'GET /gateway',
      'POST /app/getAppAccessToken',
    ]);
    expect([...ALLOWED_QQBOT_WS_SEND_OPCODES].sort((a, b) => a - b)).toEqual([
      QQBOT_OP_HEARTBEAT,
      QQBOT_OP_IDENTIFY,
      QQBOT_OP_RESUME,
    ]);

    const probeSrc = readFileSync('src/capture/qqbot-probe.ts', 'utf8');
    const cliSrc = readFileSync('src/cli/qqbot-probe.ts', 'utf8');
    const combined = `${probeSrc}\n${cliSrc}`;
    expect(combined).not.toMatch(/\/v2\/groups/);
    expect(combined).not.toMatch(/\/v2\/users/);
    expect(combined).not.toMatch(/\/channels\//);
    expect(combined).not.toMatch(/\/dms\//);
    expect(combined).not.toMatch(/\/messages\b/);
    expect(combined).not.toMatch(/\/files\b/);
  });

  it('completes Hello -> Identify -> READY -> Heartbeat(s) -> GROUP_MESSAGE_CREATE -> duration stop with sanitized summary', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'probe-out');
    const secretFile = path.join(temp.dir, 'qqbot.secret');
    const appId = '102030405';
    const appSecret = 'qqbot-super-secret-xyz-999';
    const accessToken = 'qqbot-access-token-abc-123456';
    writeFileSync(secretFile, `${appSecret}\n`, 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const secretGroupOpenId = 'GROUP_OPENID_SECRET_001';
    const secretMemberOpenId = 'MEMBER_OPENID_SECRET_999';
    const secretNickname = '绝密群友昵称';
    const secretMessageBody = '这是一条绝对不能出现在摘要里的测试消息正文';
    const secretAttachmentUrl = 'https://multimedia.nt.qq.com.cn/download?rkey=secret-rkey-val';
    const secretSessionId = 'session-secret-id-0001';

    const readySeen = Promise.withResolvers<void>();
    const threeEventsRecorded = Promise.withResolvers<void>();
    const heartbeatSeen = Promise.withResolvers<void>();
    const heartbeatAckSeen = Promise.withResolvers<void>();
    let recordedFrames = 0;

    const server = await startFakeQqbotServer({
      onTokenRequest: (body, _count, res) => {
        expect(body['appId']).toBe(appId);
        expect(body['clientSecret']).toBe(appSecret);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: accessToken,
            expires_in: '7200',
          }),
        );
      },
      onWsConnection: (_ws, _connIdx, { sendJson }) => {
        sendJson({
          op: QQBOT_OP_HELLO,
          d: { heartbeat_interval: 1000 },
        });
      },
      onWsMessage: (_ws, _connIdx, payload, { sendJson }) => {
        if (payload['op'] === QQBOT_OP_IDENTIFY) {
          const d = payload['d'] as Record<string, unknown>;
          expect(d['token']).toBe(`QQBot ${accessToken}`);
          expect(d['intents']).toBe(QQBOT_INTENT_GROUP_AND_C2C_EVENT);
          expect(d['shard']).toEqual([0, 1]);

          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 1,
            t: 'READY',
            d: {
              version: 1,
              session_id: secretSessionId,
              user: { id: 'bot-uid-1', username: '探针机器人', bot: true },
              shard: [0, 1],
            },
          });

          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 2,
            t: 'GROUP_AT_MESSAGE_CREATE',
            d: {
              id: 'MSG_1',
              group_openid: secretGroupOpenId,
              content: '<@bot-uid-1> 你好',
              author: {
                id: secretMemberOpenId,
                member_openid: secretMemberOpenId,
                username: secretNickname,
                member_role: 'member',
                bot: false,
              },
              timestamp: '2026-12-06T12:00:00+08:00',
            },
          });

          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 3,
            t: 'GROUP_MESSAGE_CREATE',
            d: {
              id: 'MSG_2',
              group_openid: secretGroupOpenId,
              content: secretMessageBody,
              message_type: 0,
              author: {
                id: secretMemberOpenId,
                member_openid: secretMemberOpenId,
                username: secretNickname,
                member_role: 'owner',
                bot: false,
              },
              attachments: [
                {
                  content_type: 'image/jpeg',
                  filename: 'secret-photo.jpg',
                  url: secretAttachmentUrl,
                  width: 800,
                  height: 600,
                  size: 12345,
                },
                {
                  content_type: 'image/gif',
                  filename: 'sticker.gif',
                  url: secretAttachmentUrl,
                  width: 240,
                  height: 240,
                  size: 54321,
                },
              ],
              msg_elements: [
                {
                  message_type: 0,
                  content: secretMessageBody,
                  attachments: [
                    {
                      content_type: 'voice',
                      filename: 'audio.silk',
                      url: secretAttachmentUrl,
                    },
                  ],
                },
              ],
              message_scene: {
                source: 'default',
                ext: ['msg_idx=REF_SECRET_IDX', 'auth_token=SCENE_SECRET_TOKEN'],
              },
            },
          });
          return;
        }

        if (payload['op'] === QQBOT_OP_HEARTBEAT) {
          heartbeatSeen.resolve();
          sendJson({ op: QQBOT_OP_HEARTBEAT_ACK });
        }
      },
    });

    try {
      const infoLogs: string[] = [];
      const errorLogs: string[] = [];
      let ackCount = 0;
      const ackWaiters = new Map<number, () => void>();
      const waitForAckCount = (n: number): Promise<void> => {
        if (ackCount >= n) return Promise.resolve();
        return new Promise((resolve) => ackWaiters.set(n, resolve));
      };
      const frameWaiters = new Map<number, () => void>();
      const waitForFrameCount = (n: number): Promise<void> => {
        if (recordedFrames >= n) return Promise.resolve();
        return new Promise((resolve) => frameWaiters.set(n, resolve));
      };

      const runPromise = runQqbotProbeCommand({
        appId,
        secretFile,
        outDir,
        durationSeconds: 5,
        clock,
        registerSignals: false,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: (line) => infoLogs.push(line),
        errorOut: (line) => errorLogs.push(line),
        onReady: () => readySeen.resolve(),
        onHeartbeatAck: () => {
          ackCount += 1;
          ackWaiters.get(ackCount)?.();
          heartbeatAckSeen.resolve();
        },
        onFrameRecorded: () => {
          recordedFrames += 1;
          frameWaiters.get(recordedFrames)?.();
          if (recordedFrames >= 4) {
            threeEventsRecorded.resolve();
          }
        },
      });

      await readySeen.promise;
      await threeEventsRecorded.promise;

      // Advance clock by heartbeat_interval (1000ms) to trigger Heartbeat carrying s=3
      await clock.advanceBy(1000);
      await heartbeatSeen.promise;
      await heartbeatAckSeen.promise;
      await waitForFrameCount(5);

      // Advance remaining 4000ms to hit --duration 5s (wait for each TCP op 11 ACK and JSONL flush before advancing)
      for (let i = 2; i <= 4; i += 1) {
        await clock.advanceBy(1000);
        await waitForAckCount(i);
        await waitForFrameCount(4 + i);
      }
      await clock.advanceBy(1000);
      const exitCode = await runPromise;
      expect(exitCode).toBe(0);
      expect(errorLogs).toEqual([]);

      // Strict read-only HTTP & WS opcode assertions
      expect(server.httpCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'POST /app/getAppAccessToken',
        'GET /gateway',
      ]);
      expect(server.httpCalls[1]?.authorization).toBe(`QQBot ${accessToken}`);
      expect(server.wsOpcodesReceived.every((op) => ALLOWED_QQBOT_WS_SEND_OPCODES.has(op))).toBe(
        true,
      );
      expect(server.wsOpcodesReceived[0]).toBe(QQBOT_OP_IDENTIFY);
      expect(server.wsOpcodesReceived.slice(1).every((op) => op === QQBOT_OP_HEARTBEAT)).toBe(true);
      expect(server.wsPayloadsReceived[1]?.payload).toEqual({
        op: QQBOT_OP_HEARTBEAT,
        d: 3,
      });

      // Verify JSONL records
      const { files, records } = readProbeJsonlRecords(outDir);
      expect(files).toHaveLength(1);
      expect(path.basename(files[0]!)).toMatch(/^qqbot-probe-.*\.jsonl$/);
      expect(records.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

      // Secrets must NEVER appear in logs, errors, or JSONL files
      const allLogs = [...infoLogs, ...errorLogs].join('\n');
      assertNoSecretOrContentLeaked(allLogs, [
        appSecret,
        accessToken,
        secretSessionId,
        secretGroupOpenId,
        secretMemberOpenId,
        secretNickname,
        secretMessageBody,
        secretAttachmentUrl,
        'REF_SECRET_IDX',
        'SCENE_SECRET_TOKEN',
      ]);

      for (const file of files) {
        assertNoSecretOrContentLeaked(readFileSync(file, 'utf8'), [appSecret, accessToken]);
      }

      // Summary assertions
      expect(allLogs).toContain('连接次数: 1');
      expect(allLogs).toContain('是否收到过 GROUP_MESSAGE_CREATE: 是');
      expect(allLogs).toContain('GROUP_MESSAGE_CREATE: 1');
      expect(allLogs).toContain('GROUP_AT_MESSAGE_CREATE: 1');
      expect(allLogs).toContain('image/jpeg: 1');
      expect(allLogs).toContain('image/gif: 1');
      expect(allLogs).toContain('voice: 1');
      expect(allLogs).toContain('author.member_openid');
      expect(allLogs).toContain('attachments[].content_type');
      expect(allLogs).toContain('msg_elements[].attachments[].content_type');
      expect(allLogs).toContain('收到 op 7 (Reconnect) 次数: 0');
      expect(allLogs).toContain('收到 op 9 (Invalid Session) 次数: 0');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('sends d: null on initial Heartbeat before any Dispatch sequence number is received', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'probe-null-hb');
    const readyNoSeqSeen = Promise.withResolvers<void>();
    const hbSent = Promise.withResolvers<number | null>();
    const serverSawHb = Promise.withResolvers<void>();

    const server = await startFakeQqbotServer({
      onWsConnection: (_ws, _connIdx, { sendJson }) => {
        sendJson({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 500 } });
      },
      onWsMessage: (_ws, _connIdx, payload, { sendJson }) => {
        if (payload['op'] === QQBOT_OP_IDENTIFY) {
          sendJson({
            op: QQBOT_OP_DISPATCH,
            t: 'READY',
            d: { version: 1, session_id: 'sess-no-s' },
          });
          return;
        }
        if (payload['op'] === QQBOT_OP_HEARTBEAT) {
          serverSawHb.resolve();
        }
      },
    });

    try {
      const client = new QqbotProbeClient({
        appId: '10001',
        clientSecret: 'secret-null-hb-001',
        outDir,
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
        onReady: () => readyNoSeqSeen.resolve(),
        onHeartbeatSent: (seq) => hbSent.resolve(seq),
      });

      await client.start();
      await readyNoSeqSeen.promise;
      await clock.advanceBy(500);
      expect(await hbSent.promise).toBeNull();
      await serverSawHb.promise;
      expect(server.wsPayloadsReceived[1]?.payload).toEqual({
        op: QQBOT_OP_HEARTBEAT,
        d: null,
      });

      await client.stop();
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('reconnects via op 6 Resume on op 7 and re-Identifies with fresh token on op 9', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'probe-resume-identify');
    const appSecret = 'secret-for-op7-op9-test';

    const conn1Ready = Promise.withResolvers<void>();
    const waitDelay1 = Promise.withResolvers<void>();
    const waitDelay2 = Promise.withResolvers<void>();
    const conn3Ready = Promise.withResolvers<void>();
    const conn3GroupMsg = Promise.withResolvers<void>();

    const server = await startFakeQqbotServer({
      onTokenRequest: (_body, count, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `access-token-round-${count}`,
            expires_in: 7200,
          }),
        );
      },
      onWsConnection: (_ws, _connIdx, { sendJson }) => {
        sendJson({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 30_000 } });
      },
      onWsMessage: (ws, connIdx, payload, { sendJson }) => {
        if (connIdx === 1 && payload['op'] === QQBOT_OP_IDENTIFY) {
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 10,
            t: 'READY',
            d: { version: 1, session_id: 'sess-first' },
          });
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 11,
            t: 'GROUP_AT_MESSAGE_CREATE',
            d: { id: 'M1', content: 'hi', group_openid: 'G1', author: { id: 'U1' } },
          });
          // Ask client to reconnect cleanly -> should Resume on conn 2
          sendJson({ op: QQBOT_OP_RECONNECT });
          return;
        }

        if (connIdx === 2 && payload['op'] === QQBOT_OP_RESUME) {
          // First verify client sent Resume with session_id='sess-first', seq=11, and token-1
          const d = payload['d'] as Record<string, unknown>;
          expect(d['session_id']).toBe('sess-first');
          expect(d['seq']).toBe(11);
          expect(d['token']).toBe('QQBot access-token-round-1');

          // Now reply with op 9 Invalid Session -> client must refresh token and Identify on conn 3
          sendJson({ op: QQBOT_OP_INVALID_SESSION, d: false });
          return;
        }

        if (connIdx === 3 && payload['op'] === QQBOT_OP_IDENTIFY) {
          const d = payload['d'] as Record<string, unknown>;
          expect(d['token']).toBe('QQBot access-token-round-2');
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 1,
            t: 'READY',
            d: { version: 1, session_id: 'sess-reidentified' },
          });
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 2,
            t: 'GROUP_MESSAGE_CREATE',
            d: { id: 'M2', content: 'full mode ok', group_openid: 'G1', author: { id: 'U2' } },
          });
          void ws;
        }
      },
    });

    try {
      const logs: string[] = [];
      const client = new QqbotProbeClient({
        appId: '10002',
        clientSecret: appSecret,
        outDir,
        initialReconnectDelayMs: 100,
        maxReconnectDelayMs: 500,
        backoffFactor: 2,
        jitterRatio: 0,
        clock,
        random: () => 0,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
        onReady: (sessionId) => {
          if (sessionId === 'sess-first') {
            conn1Ready.resolve();
          } else if (sessionId === 'sess-reidentified') {
            conn3Ready.resolve();
          }
        },
        onFrameRecorded: (record) => {
          if (record.frameType === 'text' && record.raw.includes('GROUP_MESSAGE_CREATE')) {
            conn3GroupMsg.resolve();
          }
        },
        onReconnectScheduled: (_delay, attempt) => {
          if (attempt === 1) {
            waitDelay1.resolve();
          } else if (attempt === 2) {
            waitDelay2.resolve();
          }
        },
      });

      await client.start();
      await conn1Ready.promise;
      await waitDelay1.promise;
      await clock.advanceBy(100);

      await waitDelay2.promise;
      await clock.advanceBy(200);
      await conn3Ready.promise;
      await conn3GroupMsg.promise;

      const summary = await client.stop();
      expect(summary.connectionCount).toBe(3);
      expect(summary.reconnectCount).toBe(2);
      expect(summary.op7Count).toBe(1);
      expect(summary.op9Count).toBe(1);
      expect(summary.receivedGroupMessageCreate).toBe(true);
      expect(summary.closeCodes.length).toBe(3);

      // Strictly read-only assertions across all 3 connections
      for (const call of server.httpCalls) {
        expect(ALLOWED_QQBOT_HTTP_CALLS.has(`${call.method} ${call.path}`)).toBe(true);
      }
      expect(server.httpCalls.filter((c) => c.path === '/app/getAppAccessToken')).toHaveLength(2);
      expect(server.wsOpcodesReceived).toEqual([
        QQBOT_OP_IDENTIFY,
        QQBOT_OP_RESUME,
        QQBOT_OP_IDENTIFY,
      ]);

      // Neither secret nor either token may leak anywhere
      const textLogs = logs.join('\n') + '\n' + formatQqbotProbeSummary(summary);
      assertNoSecretOrContentLeaked(textLogs, [
        appSecret,
        'access-token-round-1',
        'access-token-round-2',
        'sess-first',
        'sess-reidentified',
        'full mode ok',
      ]);
      for (const f of summary.files) {
        assertNoSecretOrContentLeaked(readFileSync(f, 'utf8'), [
          appSecret,
          'access-token-round-1',
          'access-token-round-2',
        ]);
      }
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('resumes missed events and handles RESUMED after op 7 without re-Identify', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'probe-resumed');
    const waitDelay1 = Promise.withResolvers<void>();
    const waitResumed = Promise.withResolvers<void>();

    const server = await startFakeQqbotServer({
      onWsConnection: (_ws, _connIdx, { sendJson }) => {
        sendJson({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 30_000 } });
      },
      onWsMessage: (_ws, connIdx, payload, { sendJson }) => {
        if (connIdx === 1 && payload['op'] === QQBOT_OP_IDENTIFY) {
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 5,
            t: 'READY',
            d: { version: 1, session_id: 'sess-keep' },
          });
          sendJson({ op: QQBOT_OP_RECONNECT });
          return;
        }
        if (connIdx === 2 && payload['op'] === QQBOT_OP_RESUME) {
          const d = payload['d'] as Record<string, unknown>;
          expect(d['session_id']).toBe('sess-keep');
          expect(d['seq']).toBe(5);
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 6,
            t: 'GROUP_MESSAGE_CREATE',
            d: { id: 'REPLAY_1', content: 'missed msg', group_openid: 'G1', author: { id: 'U1' } },
          });
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 7,
            t: 'RESUMED',
            d: '',
          });
        }
      },
    });

    try {
      const client = new QqbotProbeClient({
        appId: '10003',
        clientSecret: 'secret-resume-ok',
        outDir,
        initialReconnectDelayMs: 100,
        maxReconnectDelayMs: 400,
        backoffFactor: 2,
        jitterRatio: 0,
        clock,
        random: () => 0,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
        onReconnectScheduled: () => waitDelay1.resolve(),
        onResumed: () => waitResumed.resolve(),
      });

      await client.start();
      await waitDelay1.promise;
      await clock.advanceBy(100);
      await waitResumed.promise;

      const summary = await client.stop();
      expect(summary.op7Count).toBe(1);
      expect(summary.op9Count).toBe(0);
      expect(summary.receivedGroupMessageCreate).toBe(true);
      expect(summary.eventCountsByType['RESUMED']).toBe(1);
      expect(server.wsOpcodesReceived).toEqual([QQBOT_OP_IDENTIFY, QQBOT_OP_RESUME]);
      // Cached token reused across GET /gateway for conn 2 (only 1 getAppAccessToken call)
      expect(server.httpCalls.filter((c) => c.path === '/app/getAppAccessToken')).toHaveLength(1);
      expect(server.httpCalls.filter((c) => c.path === '/gateway')).toHaveLength(2);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('proactively refreshes AccessToken before expiry and handles HTTP 200 business error codes', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'probe-token-refresh');
    const readySeen = Promise.withResolvers<void>();
    const refreshedTwice = Promise.withResolvers<void>();
    let refreshCount = 0;

    const server = await startFakeQqbotServer({
      onTokenRequest: (_body, count, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `short-lived-token-${count}`,
            expires_in: 10, // 10s TTL -> refresh lead = 5s
          }),
        );
      },
      onWsConnection: (_ws, _connIdx, { sendJson }) => {
        sendJson({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 60_000 } });
      },
      onWsMessage: (_ws, _connIdx, payload, { sendJson }) => {
        if (payload['op'] === QQBOT_OP_IDENTIFY) {
          sendJson({
            op: QQBOT_OP_DISPATCH,
            s: 1,
            t: 'READY',
            d: { version: 1, session_id: 'sess-refresh' },
          });
        }
      },
    });

    try {
      const logs: string[] = [];
      const client = new QqbotProbeClient({
        appId: '10004',
        clientSecret: 'secret-refresh-test',
        outDir,
        clock,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
        onReady: () => readySeen.resolve(),
        onTokenRefreshed: () => {
          refreshCount += 1;
          if (refreshCount >= 2) {
            refreshedTwice.resolve();
          }
        },
      });

      await client.start();
      await readySeen.promise;
      expect(refreshCount).toBe(1);

      // Advance 5000ms (expires_in=10s -> refreshLead=5s) to trigger proactive refresh
      await clock.advanceBy(5000);
      await refreshedTwice.promise;
      expect(refreshCount).toBe(2);
      expect(server.httpCalls.filter((c) => c.path === '/app/getAppAccessToken')).toHaveLength(2);

      await client.stop();
      assertNoSecretOrContentLeaked(logs.join('\n'), [
        'secret-refresh-test',
        'short-lived-token-1',
        'short-lived-token-2',
      ]);
    } finally {
      await server.close();
      temp.cleanup();
    }

    // Subtest: HTTP 200 with business error code 100016 fails fast without leaking secret
    const temp2 = createTempDir();
    const secret2 = 'bad-secret-value-xyz';
    const badServer = await startFakeQqbotServer({
      onTokenRequest: (_body, _count, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 100016, message: `invalid secret ${secret2}` }));
      },
    });
    try {
      const logs2: string[] = [];
      const code = await runQqbotProbeCommand({
        appId: '10005',
        secretEnv: 'TEST_QQBOT_BAD_SECRET',
        env: { TEST_QQBOT_BAD_SECRET: secret2 },
        outDir: path.join(temp2.dir, 'out'),
        registerSignals: false,
        unsafeApiBaseUrlForTests: badServer.apiBaseUrl,
        info: (l) => logs2.push(l),
        errorOut: (l) => logs2.push(l),
      });
      expect(code).toBe(1);
      expect(badServer.httpCalls).toHaveLength(1);
      expect(logs2.join('\n')).toContain('100016');
      assertNoSecretOrContentLeaked(logs2.join('\n'), [secret2]);
    } finally {
      await badServer.close();
      temp2.cleanup();
    }
  });

  it('applies exponential backoff when closed immediately after Hello, resets only after READY/stable, and records close codes verbatim', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'probe-backoff');
    const delays: number[] = [];
    const waitD1 = Promise.withResolvers<void>();
    const waitD2 = Promise.withResolvers<void>();
    const waitD3 = Promise.withResolvers<void>();
    const waitD4 = Promise.withResolvers<void>();
    const waitConn4 = Promise.withResolvers<void>();

    const server = await startFakeQqbotServer({
      onWsConnection: (ws, connIdx, { sendJson }) => {
        sendJson({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 30_000 } });
        if (connIdx <= 2) {
          // Close immediately after Hello/Identify with custom code, before READY
          ws.once('message', () => {
            ws.close(4004, `custom-reject-${connIdx}`);
          });
          return;
        }
        if (connIdx === 3) {
          ws.once('message', () => {
            sendJson({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { version: 1, session_id: 'sess-stable-3' },
            });
            // Close after READY so consecutiveFailures resets back to 0
            setImmediate(() => ws.close(4900, 'post-ready-drop'));
          });
        }
      },
    });

    try {
      const client = new QqbotProbeClient({
        appId: '10006',
        clientSecret: 'secret-backoff-test',
        outDir,
        initialReconnectDelayMs: 100,
        maxReconnectDelayMs: 500,
        backoffFactor: 2,
        jitterRatio: 0,
        stableConnectionMs: 10_000,
        clock,
        random: () => 0,
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
        onConnected: (attempt) => {
          if (attempt === 4) {
            waitConn4.resolve();
          }
        },
        onReconnectScheduled: (delayMs, attempt) => {
          delays.push(delayMs);
          if (attempt === 1) waitD1.resolve();
          if (attempt === 2) waitD2.resolve();
          if (attempt === 3) waitD3.resolve();
          if (attempt === 4) waitD4.resolve();
        },
      });

      await client.start();
      await waitD1.promise;
      await clock.advanceBy(100);
      await waitD2.promise;
      await clock.advanceBy(200);
      await waitD3.promise;
      await clock.advanceBy(100);
      await waitConn4.promise;

      const summary = await client.stop();
      expect(delays).toEqual([100, 200, 100]);
      expect(summary.closeCodes.map((c) => [c.code, c.reason])).toEqual([
        [4004, 'custom-reject-1'],
        [4004, 'custom-reject-2'],
        [4900, 'post-ready-drop'],
        [1000, 'probe stopped'],
      ]);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('blocks non-HTTPS external hosts, refuses HTTP redirects, and rejects non-WSS external gateway URLs', async () => {
    const temp = createTempDir();

    // 1. Non-HTTPS external API base URL rejected before any network call
    expect(() => validateQqbotApiBaseUrl('http://api.bot.qq.com')).toThrow('非 HTTPS 外部主机');
    expect(() => validateQqbotApiBaseUrl('http://evil.example.com:8443')).toThrow(
      '非 HTTPS 外部主机',
    );
    expect(() => validateQqbotApiBaseUrl('https://user:pass@api.bot.qq.com')).toThrow('内嵌凭据');
    expect(validateQqbotApiBaseUrl('https://api.bot.qq.com').protocol).toBe('https:');
    expect(() => validateQqbotApiBaseUrl('http://127.0.0.1:8080')).toThrow('非 HTTPS 外部主机');
    expect(
      validateQqbotApiBaseUrl('http://127.0.0.1:8080', { allowLoopbackForTests: true }).hostname,
    ).toBe('127.0.0.1');

    // 2. Non-WSS external gateway URL rejected
    expect(() => validateQqbotGatewayWsUrl('ws://evil.example.com/ws')).toThrow(
      '非 WSS 协议连接外部网关主机',
    );
    expect(validateQqbotGatewayWsUrl('wss://api.bot.qq.com/websocket/').protocol).toBe('wss:');
    expect(() => validateQqbotGatewayWsUrl('ws://127.0.0.1:9000/ws')).toThrow(
      '非 WSS 协议连接外部网关主机',
    );
    expect(
      validateQqbotGatewayWsUrl('ws://127.0.0.1:9000/ws', { allowLoopbackForTests: true }).protocol,
    ).toBe('ws:');

    // 3. HTTP redirect (302) is strictly refused via redirect: 'manual' and secret never reaches redirect target
    let redirectTargetHit = false;
    const redirectServer = await startFakeQqbotServer({
      onHttpRequest: (_req, res, url) => {
        if (url.pathname === '/steal') {
          redirectTargetHit = true;
          res.writeHead(200);
          res.end('{}');
          return true;
        }
        return false;
      },
      onTokenRequest: (_body, _count, res) => {
        res.writeHead(302, {
          Location: `${redirectServer.apiBaseUrl}/steal`,
        });
        res.end();
      },
    });

    try {
      const secret = 'redirect-must-never-send-this';
      const logs: string[] = [];
      const code = await runQqbotProbeCommand({
        appId: '10007',
        secretEnv: 'QQBOT_REDIRECT_SEC',
        env: { QQBOT_REDIRECT_SEC: secret },
        outDir: path.join(temp.dir, 'redirect-out'),
        registerSignals: false,
        unsafeApiBaseUrlForTests: redirectServer.apiBaseUrl,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
      });
      expect(code).toBe(1);
      expect(redirectTargetHit).toBe(false);
      expect(logs.join('\n')).toContain('禁止跟随重定向');
      assertNoSecretOrContentLeaked(logs.join('\n'), [secret]);
    } finally {
      await redirectServer.close();
      temp.cleanup();
    }
  });

  it('validates CLI arguments, secret-file/secret-env exclusivity, default outDir, and help text', async () => {
    const temp = createTempDir();
    try {
      // Help includes qqbot-probe and does NOT expose unsafeApiBaseUrlForTests
      const helpIo = createMemoryIo();
      expect(await runCli(['--help'], helpIo.io)).toBe(0);
      const helpText = helpIo.stdout.join('\n');
      expect(helpText).toContain('qqbot-probe');
      expect(helpText).toContain('--app-id');
      expect(helpText).toContain('--secret-file');
      expect(helpText).toContain('--secret-env');
      expect(helpText).toContain('--duration');
      expect(helpText).not.toContain('unsafeApiBaseUrlForTests');

      // Missing --app-id
      const noAppId = createMemoryIo();
      expect(await runCli(['qqbot-probe', '--secret-env', 'X'], noAppId.io)).toBe(1);
      expect(noAppId.stderr.join('\n')).toContain('--app-id');

      // Invalid --duration
      const badDuration = createMemoryIo();
      expect(
        await runCli(
          ['qqbot-probe', '--app-id', '123', '--secret-env', 'X', '--duration', '0'],
          badDuration.io,
        ),
      ).toBe(1);
      expect(badDuration.stderr.join('\n')).toContain('--duration');

      // Mutually exclusive --secret-file and --secret-env
      const secretFile = path.join(temp.dir, 'sec.txt');
      writeFileSync(secretFile, 'abc-secret-123', 'utf8');
      const conflictSecret = createMemoryIo();
      expect(
        await runCli(
          ['qqbot-probe', '--app-id', '123', '--secret-file', secretFile, '--secret-env', 'X'],
          conflictSecret.io,
        ),
      ).toBe(1);
      expect(conflictSecret.stderr.join('\n')).toContain('不能同时指定');

      // Cross-command flag rejection
      const badFlagOnProbe = createMemoryIo();
      expect(
        await runCli(
          ['qqbot-probe', '--app-id', '123', '--ws', 'ws://127.0.0.1:1'],
          badFlagOnProbe.io,
        ),
      ).toBe(1);
      expect(badFlagOnProbe.stderr.join('\n')).toContain('仅支持');

      const probeFlagOnCapture = createMemoryIo();
      expect(
        await runCli(
          ['capture', '--ws', 'ws://127.0.0.1:1', '--app-id', '123'],
          probeFlagOnCapture.io,
        ),
      ).toBe(1);
      expect(probeFlagOnCapture.stderr.join('\n')).toContain('不支持');

      // Extra positional arg
      const extraPos = createMemoryIo();
      expect(await runCli(['qqbot-probe', 'extra'], extraPos.io)).toBe(1);
      expect(extraPos.stderr.join('\n')).toContain('多余参数');

      // Default outDir honors ENV_PREFIX + DATA_DIR
      const customDataDir = path.join(temp.dir, 'my-data');
      expect(
        resolveDefaultQqbotProbeOutDir({
          cwd: temp.dir,
          env: { [`${ENV_PREFIX}DATA_DIR`]: customDataDir },
        }),
      ).toBe(path.join(customDataDir, 'qqbot-probe'));

      // Pre-aborted signal returns 0 cleanly without network
      const abortCtrl = new AbortController();
      abortCtrl.abort();
      const abortLogs: string[] = [];
      const abortCode = await runQqbotProbeCommand({
        appId: '123',
        secretFile,
        outDir: path.join(temp.dir, 'aborted-out'),
        signal: abortCtrl.signal,
        registerSignals: false,
        info: (l) => abortLogs.push(l),
        errorOut: (l) => abortLogs.push(l),
      });
      expect(abortCode).toBe(0);
      assertNoSecretOrContentLeaked(abortLogs.join('\n'), ['abc-secret-123']);
    } finally {
      temp.cleanup();
    }
  });
});
