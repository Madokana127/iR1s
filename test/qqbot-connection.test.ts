import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  DEFAULT_QQBOT_SHARD,
  MAX_TIMER_DELAY_MS,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_INVALID_SESSION,
  QQBOT_OP_RECONNECT,
  QQBOT_OP_RESUME,
  QqbotFatalCredentialError,
  QqbotFatalGatewayError,
  QqbotFatalSecurityError,
  QqbotGatewayClient,
  QqbotHttpClient,
  QqbotHttpError,
  QqbotTokenManager,
  QqbotTransportError,
  clampTimerDelayMs,
  classifyQqbotCloseCode,
  validateQqbotApiBaseUrl,
  validateQqbotGatewayWsUrl,
  type QqbotDispatchEvent,
  type QqbotWebSocketLike,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { QqbotProbeClient, formatQqbotProbeSummary } from '../src/capture/index.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { runQqbotProbeCommand } from '../src/cli/qqbot-probe.js';
import { APP_SLUG, DEFAULT_QQBOT_CONFIG, ENV_PREFIX, loadConfig } from '../src/config/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-qqbot-conn-test-`));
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

type ConnHttpHandler = (req: http.IncomingMessage, res: http.ServerResponse, wsUrl: string) => void;
type ConnWsOnConnection = (ws: import('ws').WebSocket, connIdx: number) => void;
type ConnWsOnMessage = (
  ws: import('ws').WebSocket,
  raw: import('ws').RawData,
  connIdx: number,
) => void;

let sharedConnServersPromise: Promise<{
  reset: (hooks: {
    onHttp: ConnHttpHandler;
    onWsConnection?: ConnWsOnConnection;
    onWsMessage?: ConnWsOnMessage;
  }) => {
    apiBaseUrl: string;
    wsUrl: string;
    wsClients: import('ws').WebSocket[];
    clear: () => void;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function startSharedConnectionServers(hooks: {
  onHttp: ConnHttpHandler;
  onWsConnection?: ConnWsOnConnection;
  onWsMessage?: ConnWsOnMessage;
}) {
  if (sharedConnServersPromise === null) {
    sharedConnServersPromise = (async () => {
      const wsClients: import('ws').WebSocket[] = [];
      let connIdx = 0;
      let currentHooks: {
        onHttp: ConnHttpHandler;
        onWsConnection?: ConnWsOnConnection;
        onWsMessage?: ConnWsOnMessage;
      } = {
        onHttp: (_req, res) => {
          res.writeHead(404);
          res.end();
        },
      };

      const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
      await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
      const wssAddr = wss.address();
      if (wssAddr === null || typeof wssAddr === 'string') {
        throw new Error('Unexpected wss addr');
      }
      const wsUrl = `ws://127.0.0.1:${wssAddr.port}/websocket`;

      wss.on('connection', (ws) => {
        wsClients.push(ws);
        connIdx += 1;
        const cur = connIdx;
        ws.on('message', (raw) => {
          currentHooks.onWsMessage?.(ws, raw, cur);
        });
        currentHooks.onWsConnection?.(ws, cur);
      });

      const httpServer = http.createServer((req, res) => {
        currentHooks.onHttp(req, res, wsUrl);
      });
      await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
      const httpAddr = httpServer.address();
      if (httpAddr === null || typeof httpAddr === 'string') {
        throw new Error('Unexpected http addr');
      }
      const apiBaseUrl = `http://127.0.0.1:${httpAddr.port}`;

      const clear = (): void => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wsClients.length = 0;
        connIdx = 0;
        currentHooks = {
          onHttp: (_req, res) => {
            res.writeHead(404);
            res.end();
          },
        };
      };

      return {
        reset: (nextHooks) => {
          clear();
          currentHooks = nextHooks;
          return {
            apiBaseUrl,
            wsUrl,
            wsClients,
            clear,
          };
        },
        shutdown: async () => {
          clear();
          httpServer.closeAllConnections();
          await new Promise<void>((resolve) => wss.close(() => resolve()));
          await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        },
      };
    })();
  }
  const shared = await sharedConnServersPromise;
  return shared.reset(hooks);
}

afterAll(async () => {
  if (sharedConnServersPromise !== null) {
    const shared = await sharedConnServersPromise;
    sharedConnServersPromise = null;
    await shared.shutdown();
  }
});

describe('QQ Bot M5-1 connection layer (token, restricted HTTP, gateway, config, probe --list-groups)', () => {
  it('validates Tencent API, WSS gateway, and attachment download host allowlists strictly', () => {
    // Allowed API/WS hosts
    expect(validateQqbotApiBaseUrl('https://api.bot.qq.com').hostname).toBe('api.bot.qq.com');
    expect(validateQqbotApiBaseUrl('https://api.sgroup.qq.com').hostname).toBe('api.sgroup.qq.com');
    expect(validateQqbotApiBaseUrl('https://sandbox.api.sgroup.qq.com').hostname).toBe(
      'sandbox.api.sgroup.qq.com',
    );
    expect(validateQqbotGatewayWsUrl('wss://api.sgroup.qq.com/websocket').hostname).toBe(
      'api.sgroup.qq.com',
    );

    // Documentation host bot.q.qq.com and non-Tencent hosts MUST be rejected
    expect(() => validateQqbotApiBaseUrl('https://bot.q.qq.com')).toThrow(QqbotFatalSecurityError);
    expect(() => validateQqbotApiBaseUrl('https://evil.example.com')).toThrow(
      QqbotFatalSecurityError,
    );
    expect(() => validateQqbotApiBaseUrl('http://api.bot.qq.com')).toThrow(QqbotFatalSecurityError);
    expect(() => validateQqbotGatewayWsUrl('wss://bot.q.qq.com/ws')).toThrow(
      QqbotFatalSecurityError,
    );
    expect(() => validateQqbotGatewayWsUrl('ws://api.sgroup.qq.com/websocket')).toThrow(
      QqbotFatalSecurityError,
    );
  });

  it('shares a single in-flight request for concurrent callers, handles refresh failure backoff, and protects against stale invalidation', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    let tokenCalls = 0;
    let mode: 'ok' | 'fail500' = 'ok';
    const errorLines: string[] = [];
    const errorWaiters = new Map<number, () => void>();
    const refreshWaiters = new Map<number, () => void>();
    let refreshCount = 0;

    const waitForErrorCount = (n: number): Promise<void> => {
      if (errorLines.length >= n) return Promise.resolve();
      return new Promise((resolve) => errorWaiters.set(n, resolve));
    };
    const waitForRefreshCount = (n: number): Promise<void> => {
      if (refreshCount >= n) return Promise.resolve();
      return new Promise((resolve) => refreshWaiters.set(n, resolve));
    };

    const shared = await startSharedConnectionServers({
      onHttp: (req, res) => {
        if (req.method === 'POST' && req.url === '/app/getAppAccessToken') {
          tokenCalls += 1;
          if (mode === 'fail500') {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 500, message: 'temporary error' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 10 }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    });

    const httpClient = new QqbotHttpClient({
      apiBaseUrl: shared.apiBaseUrl,
      allowLoopbackForTests: true,
      clock,
    });
    const mgr = new QqbotTokenManager({
      appId: '10001',
      clientSecret: 'sec-concurrent-test',
      httpClient,
      clock,
      random: () => 0,
      initialRefreshRetryMs: 100,
      maxRefreshRetryMs: 400,
      refreshBackoffFactor: 2,
      refreshJitterRatio: 0,
      errorOut: (line) => {
        errorLines.push(line);
        errorWaiters.get(errorLines.length)?.();
      },
      onTokenRefreshed: () => {
        refreshCount += 1;
        refreshWaiters.get(refreshCount)?.();
      },
    });

    try {
      // 1. Concurrent callers share one POST /app/getAppAccessToken
      const [t1, t2, t3] = await Promise.all([
        mgr.getValidToken(),
        mgr.getValidToken(),
        mgr.getValidToken(),
      ]);
      expect(t1).toBe('tok-1');
      expect(t2).toBe('tok-1');
      expect(t3).toBe('tok-1');
      expect(tokenCalls).toBe(1);
      expect(refreshCount).toBe(1);

      // 2. Next refresh fails twice -> backs off 100ms, 200ms -> succeeds on recovery
      mode = 'fail500';
      await clock.advanceBy(5000); // trigger proactive refresh at expires_in/2 = 5s
      await waitForErrorCount(1);
      expect(tokenCalls).toBe(2); // failed attempt 1
      expect(errorLines[0]).toContain('100ms');

      await clock.advanceBy(100);
      await waitForErrorCount(2);
      expect(tokenCalls).toBe(3); // failed attempt 2 (backoff 100ms)
      expect(errorLines[1]).toContain('200ms');

      mode = 'ok';
      await clock.advanceBy(200); // backoff 200ms -> succeeds with tok-4
      await waitForRefreshCount(2);
      expect(tokenCalls).toBe(4);
      expect(await mgr.getValidToken()).toBe('tok-4');

      // 3. Stale invalidation with old token name does NOT clear newer tok-4
      mgr.invalidate('tok-1');
      expect(await mgr.getValidToken()).toBe('tok-4');
      expect(tokenCalls).toBe(4);

      // Matching invalidation clears tok-4
      mgr.invalidate('tok-4');
      expect(await mgr.getValidToken()).toBe('tok-5');
      expect(tokenCalls).toBe(5);
    } finally {
      mgr.stop();
      shared.clear();
    }
  });

  it('enforces request/response size limits, timeout, and redirect blocking', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    let sawAuthOnApi: string | undefined;
    let redirectHit = false;

    const shared = await startSharedConnectionServers({
      onHttp: (req, res) => {
        if (req.url === '/gateway') {
          sawAuthOnApi = req.headers.authorization;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ url: 'wss://api.sgroup.qq.com/websocket' }));
          return;
        }
        if (req.url === '/big-json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ pad: 'x'.repeat(500) }));
          return;
        }
        if (req.url === '/redirect') {
          res.writeHead(302, { Location: '/redirect-target' });
          res.end();
          return;
        }
        if (req.url === '/redirect-target') {
          redirectHit = true;
          res.writeHead(200);
          res.end('{}');
          return;
        }
        if (req.url === '/hang') {
          // intentionally do not respond
          return;
        }
        res.writeHead(404);
        res.end();
      },
    });
    const baseUrl = shared.apiBaseUrl;

    try {
      const client = new QqbotHttpClient({
        apiBaseUrl: baseUrl,
        allowLoopbackForTests: true,
        maxRequestBytes: 64,
        maxResponseBytes: 128,
        timeoutMs: 200,
        clock,
      });

      // Authorization sent ONLY to validated API client
      await client.requestJson('GET', '/gateway', { accessToken: 'my-secret-token' });
      expect(sawAuthOnApi).toBe('QQBot my-secret-token');

      // Request body limit
      await expect(
        client.requestJson('POST', '/app/getAppAccessToken', {
          body: 'a'.repeat(100),
        }),
      ).rejects.toThrow('请求体超过上限');

      // Response body limit (streaming without Content-Length)
      await expect(client.requestJson('GET', '/big-json')).rejects.toThrow('响应体超过上限');

      // Redirect blocked
      await expect(client.requestJson('GET', '/redirect')).rejects.toThrow('禁止跟随重定向');
      expect(redirectHit).toBe(false);

      // Timeout via ManualClock
      const hangPromise = client.requestJson('GET', '/hang');
      await clock.advanceBy(200);
      await expect(hangPromise).rejects.toThrow('超时');
    } finally {
      shared.clear();
    }
  });

  it('retries GET /gateway once when cached token expires in flight (HTTP 401), handles Resume/Identify close codes, and stops on fatal close codes', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    let tokenCount = 0;
    let gatewayCalls = 0;
    const wsOps: number[] = [];
    const dispatches: QqbotDispatchEvent[] = [];

    const waitConn4Fatal = Promise.withResolvers<Error>();
    const waitConn3Ready = Promise.withResolvers<void>();

    const shared = await startSharedConnectionServers({
      onWsConnection: (ws) => {
        ws.send(JSON.stringify({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 30_000 } }));
      },
      onWsMessage: (ws, raw, cur) => {
        const msg = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as {
          op: number;
          d?: Record<string, unknown>;
        };
        wsOps.push(msg.op);

        if (cur === 1 && msg.op === QQBOT_OP_IDENTIFY) {
          expect(msg.d?.['shard']).toEqual([...DEFAULT_QQBOT_SHARD]);
          expect(msg.d?.['intents']).toBe(QQBOT_INTENT_GROUP_AND_C2C_EVENT);
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 's1', user: { id: 'bot-1' } },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 2,
              t: 'GROUP_MESSAGE_CREATE',
              d: { id: 'm1', group_openid: 'G1', content: 'hi' },
            }),
          );
          // 4009 => Resume allowed
          ws.close(4009, 'session expired');
          return;
        }

        if (cur === 2 && msg.op === QQBOT_OP_RESUME) {
          expect(msg.d?.['session_id']).toBe('s1');
          expect(msg.d?.['seq']).toBe(2);
          // 4006 => Invalid session id, must re-Identify
          ws.close(4006, 'bad session');
          return;
        }

        if (cur === 3 && msg.op === QQBOT_OP_IDENTIFY) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 's2', user: { id: 'bot-1' } },
            }),
          );
          waitConn3Ready.resolve();
          // 4014 => intent unpermitted, fatal stop
          setImmediate(() => ws.close(4014, 'disallowed intent'));
        }
      },
      onHttp: (req, res, wsUrl) => {
        if (req.method === 'POST' && req.url === '/app/getAppAccessToken') {
          tokenCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: `tok-${tokenCount}`, expires_in: 7200 }));
          return;
        }
        if (req.method === 'GET' && req.url === '/gateway') {
          gatewayCalls += 1;
          if (gatewayCalls === 1) {
            // Simulate cached token expired in flight on first /gateway call -> should refresh & retry
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ err_code: 11243, message: 'token expired' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ url: wsUrl }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    });

    const httpClient = new QqbotHttpClient({
      apiBaseUrl: shared.apiBaseUrl,
      allowLoopbackForTests: true,
      clock,
    });
    const tokenManager = new QqbotTokenManager({
      appId: '10002',
      clientSecret: 'sec-gateway-test',
      httpClient,
      clock,
    });

    const scheduled: number[] = [];
    const waitDelay1 = Promise.withResolvers<void>();
    const waitDelay2 = Promise.withResolvers<void>();

    const gw = new QqbotGatewayClient({
      httpClient,
      tokenManager,
      allowLoopbackForTests: true,
      clock,
      random: () => 0,
      initialReconnectDelayMs: 100,
      maxReconnectDelayMs: 400,
      backoffFactor: 2,
      jitterRatio: 0,
      onDispatch: (ev) => dispatches.push(ev),
      onReconnectScheduled: (delay, attempt) => {
        scheduled.push(delay);
        if (attempt === 1) waitDelay1.resolve();
        if (attempt === 2) waitDelay2.resolve();
      },
      onFatalError: (err) => waitConn4Fatal.resolve(err),
    });

    try {
      gw.start();
      await waitDelay1.promise;
      expect(tokenCount).toBe(2); // tok-1 rejected with 401 -> refreshed tok-2 in flight
      expect(gatewayCalls).toBe(2);

      await clock.advanceBy(100);
      await waitDelay2.promise;
      await clock.advanceBy(100); // conn 2 received close 4006 after open (did not authenticate), wait:
      // Actually conn 2 did NOT authenticate, so delay2 = 200ms! Let's advance another 100ms
      await clock.advanceBy(100);
      await waitConn3Ready.promise;

      const fatal = await waitConn4Fatal.promise;
      expect(fatal).toBeInstanceOf(QqbotFatalGatewayError);
      expect(fatal.message).toContain('4014');
      await expect(gw.waitForCompletion()).rejects.toThrow('4014');

      expect(wsOps).toEqual([QQBOT_OP_IDENTIFY, QQBOT_OP_RESUME, QQBOT_OP_IDENTIFY]);
      expect(dispatches.map((d) => d.t)).toEqual(['READY', 'GROUP_MESSAGE_CREATE', 'READY']);
      expect(scheduled).toEqual([100, 200]);

      // Close code classifier unit check
      expect(classifyQqbotCloseCode(4008).action).toBe('resume');
      expect(classifyQqbotCloseCode(4009).action).toBe('resume');
      expect(classifyQqbotCloseCode(4006).action).toBe('identify');
      expect(classifyQqbotCloseCode(4007).action).toBe('identify');
      expect(classifyQqbotCloseCode(4905).action).toBe('identify');
      expect(classifyQqbotCloseCode(4914).action).toBe('fatal');
      expect(classifyQqbotCloseCode(4915).action).toBe('fatal');
    } finally {
      await gw.stop();
      shared.clear();
    }

    // Verify QqbotFatalCredentialError export works cleanly
    expect(new QqbotFatalCredentialError('bad', { code: 100016 }).code).toBe(100016);
    expect(QQBOT_OP_HEARTBEAT).toBe(1);
    expect(QQBOT_OP_INVALID_SESSION).toBe(9);
  });

  it('loads minimal config with qqbot defaults, validates qqbot.enabled requirements, and supports IR1S_QQBOT_* env overrides', () => {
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
          '      apiKeyEnv: TEST_API_KEY',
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

      const loadedMin = loadConfig({
        configPath: minPath,
        env: { TEST_API_KEY: 'sk-test-min-1234' },
      });
      expect(loadedMin.config.qqbot).toEqual(DEFAULT_QQBOT_CONFIG);
      expect(loadedMin.config.qqbot.allowSend).toBe(false);
      expect(loadedMin.config.qqbot.intents).toBe(1 << 25);
      expect(loadedMin.config.qqbot.sandbox).toBe(false);

      // Example config must load cleanly too
      const loadedExample = loadConfig({
        configPath: 'config.example.yaml',
        env: { OPENAI_API_KEY: 'sk-ex-1', ANTHROPIC_API_KEY: 'sk-ex-2' },
      });
      expect(loadedExample.config.qqbot.enabled).toBe(false);
      expect(loadedExample.config.qqbot.allowSend).toBe(false);

      // Enabling qqbot via env without appId fails validation, and secretEnv value is scrubbed
      const secretVal = 'super-secret-qqbot-val-999';
      expect(() =>
        loadConfig({
          configPath: minPath,
          env: {
            TEST_API_KEY: 'sk-test-min-1234',
            [`${ENV_PREFIX}QQBOT_ENABLED`]: 'true',
            [`${ENV_PREFIX}QQBOT_SECRET_ENV`]: 'QQ_SEC',
            QQ_SEC: secretVal,
          },
        }),
      ).toThrow('qqbot.appId is required');

      // Enabling qqbot with appId and secretFile resolves relative path
      const relSecretCfg = path.join(temp.dir, 'qqbot-rel.yaml');
      writeFileSync(
        relSecretCfg,
        [
          'llm:',
          '  providers:',
          '    - name: p1',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKeyEnv: TEST_API_KEY',
          '  slots:',
          '    chat:',
          '      provider: p1',
          '      model: gpt-4o-mini',
          '    vision:',
          '      provider: p1',
          '      model: gpt-4o-mini',
          'qqbot:',
          '  enabled: true',
          '  appId: "102000111"',
          '  secretFile: ./secrets/qqbot.key',
          '  sandbox: true',
        ].join('\n'),
        'utf8',
      );
      const loadedRel = loadConfig({
        configPath: relSecretCfg,
        env: { TEST_API_KEY: 'sk-test-min-1234' },
      });
      expect(loadedRel.config.qqbot.enabled).toBe(true);
      expect(loadedRel.config.qqbot.appId).toBe('102000111');
      expect(loadedRel.config.qqbot.secretFile).toBe(path.join(temp.dir, 'secrets', 'qqbot.key'));
      expect(loadedRel.config.qqbot.sandbox).toBe(true);
      expect(loadedRel.config.qqbot.allowSend).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('supports optional --list-groups on qqbot-probe (off by default) with clear non-public disclaimer', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const readySeen = Promise.withResolvers<void>();
    const eventsRecorded = Promise.withResolvers<void>();
    let recorded = 0;

    const shared = await startSharedConnectionServers({
      onWsConnection: (ws) => {
        ws.send(JSON.stringify({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 60_000 } }));
      },
      onWsMessage: (ws, raw) => {
        const msg = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as { op: number };
        if (msg.op === QQBOT_OP_IDENTIFY) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 's-lg', user: { id: 'bot-lg' } },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 2,
              t: 'GROUP_MESSAGE_CREATE',
              d: { id: 'm1', group_openid: 'FAKE_GROUP_OPENID_B', content: 'a' },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 3,
              t: 'GROUP_MESSAGE_CREATE',
              d: { id: 'm2', group_openid: 'FAKE_GROUP_OPENID_A', content: 'b' },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 4,
              t: 'GROUP_MESSAGE_CREATE',
              d: { id: 'm3', group_openid: 'FAKE_GROUP_OPENID_A', content: 'c' },
            }),
          );
        }
      },
      onHttp: (req, res, wsUrl) => {
        if (req.method === 'POST' && req.url === '/app/getAppAccessToken') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'tok-lg', expires_in: 7200 }));
          return;
        }
        if (req.method === 'GET' && req.url === '/gateway') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ url: wsUrl }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    });

    try {
      // 1. Default off via QqbotProbeClient
      const defaultClient = new QqbotProbeClient({
        appId: '10099',
        clientSecret: 'sec-lg-1',
        outDir: path.join(temp.dir, 'default-off'),
        clock,
        unsafeApiBaseUrlForTests: shared.apiBaseUrl,
        info: () => undefined,
        errorOut: () => undefined,
        onReady: () => readySeen.resolve(),
        onFrameRecorded: () => {
          recorded += 1;
          if (recorded >= 5) eventsRecorded.resolve();
        },
      });
      await defaultClient.start();
      await readySeen.promise;
      await eventsRecorded.promise;
      const defaultSummary = await defaultClient.stop();
      expect(defaultSummary.observedGroupOpenIds).toBeUndefined();
      expect(formatQqbotProbeSummary(defaultSummary)).not.toContain('FAKE_GROUP_OPENID_A');

      // 2. Enabled via runQqbotProbeCommand({ listGroups: true })
      const logs: string[] = [];
      let rec2 = 0;
      const done2 = Promise.withResolvers<void>();
      const abort2 = new AbortController();
      const cmdPromise = runQqbotProbeCommand({
        appId: '10099',
        secretEnv: 'LG_SEC',
        env: { LG_SEC: 'sec-lg-1' },
        outDir: path.join(temp.dir, 'list-on'),
        listGroups: true,
        clock,
        registerSignals: false,
        signal: abort2.signal,
        unsafeApiBaseUrlForTests: shared.apiBaseUrl,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
        onFrameRecorded: () => {
          rec2 += 1;
          if (rec2 >= 5) done2.resolve();
        },
      });
      await done2.promise;
      abort2.abort();
      expect(await cmdPromise).toBe(0);
      const output = logs.join('\n');
      expect(output).toContain('--list-groups');
      expect(output).toContain('而非密钥');
      expect(output).toContain('FAKE_GROUP_OPENID_A');
      expect(output).toContain('FAKE_GROUP_OPENID_B');

      // 3. CLI help documents --list-groups and rejects it on other subcommands
      const helpIo = createMemoryIo();
      expect(await runCli(['--help'], helpIo.io)).toBe(0);
      expect(helpIo.stdout.join('\n')).toContain('--list-groups');

      const badFlagIo = createMemoryIo();
      expect(
        await runCli(['capture', '--ws', 'ws://127.0.0.1:1', '--list-groups'], badFlagIo.io),
      ).toBe(1);
    } finally {
      shared.clear();
      temp.cleanup();
    }
  });

  it('rejects loopback by default, rejects tampered /gateway URLs before sending credentials, and enforces port/IDN/domain edge cases (Fix R-1, R-6, R-9)', async () => {
    // 1. Loopback MUST be rejected by default on all 3 validators & QqbotHttpClient
    for (const loopbackApi of [
      'http://127.0.0.1:8080',
      'http://localhost:8080',
      'http://[::1]:8080',
      'https://2130706433/x',
    ]) {
      expect(() => validateQqbotApiBaseUrl(loopbackApi)).toThrow(QqbotFatalSecurityError);
      expect(() => new QqbotHttpClient({ apiBaseUrl: loopbackApi })).toThrow(
        QqbotFatalSecurityError,
      );
    }
    for (const loopbackWs of [
      'ws://127.0.0.1:1234/websocket',
      'ws://127.0.0.1/websocket',
      'ws://localhost/websocket',
      'ws://[::1]/websocket',
      'ws://2130706433/websocket',
      'wss://127.0.0.1/websocket',
    ]) {
      expect(() => validateQqbotGatewayWsUrl(loopbackWs)).toThrow(QqbotFatalSecurityError);
    }

    // Explicit opt-in works ONLY for loopback
    expect(
      validateQqbotApiBaseUrl('http://127.0.0.1:8080', { allowLoopbackForTests: true }).port,
    ).toBe('8080');
    expect(
      validateQqbotGatewayWsUrl('ws://[::1]:9000/ws', { allowLoopbackForTests: true }).hostname,
    ).toBe('[::1]');
    expect(() =>
      validateQqbotGatewayWsUrl('ws://evil.example.com/ws', { allowLoopbackForTests: true }),
    ).toThrow(QqbotFatalSecurityError);

    // 2. Domain allowlist edge cases: uppercase & default :443 accepted; non-default port, trailing dot,
    //    userinfo @, decimal IP, prefix/suffix spoof, and IDN xn-- homograph MUST be rejected
    expect(validateQqbotApiBaseUrl('https://API.SGROUP.QQ.COM/x').hostname).toBe(
      'api.sgroup.qq.com',
    );
    expect(validateQqbotApiBaseUrl('https://api.sgroup.qq.com:443/x').port).toBe('');

    const badApiUrls = [
      'https://evil-sgroup.qq.com/x',
      'https://sgroup.qq.com.evil.com/x',
      'https://api.sgroup.qq.com./x',
      'https://api.sgroup.qq.com@evil.com/x',
      'https://user:pw@api.sgroup.qq.com/x',
      'https://api.sgroup.qq.com%2f@evil.com/',
      'https://api.sgroup.qq.com:8443/x',
      'https://xn--pi-sgroup-qq.com/x',
      'https://sub.xn--homograph.sgroup.qq.com/x',
      'https://аpi.sgroup.qq.com/x',
      'https://2130706433/x',
      'http://[::1]:9/x',
    ];
    for (const u of badApiUrls) {
      expect(() => validateQqbotApiBaseUrl(u)).toThrow(QqbotFatalSecurityError);
    }

    // 3. Compromised /gateway URLs in QqbotGatewayClient (default allowLoopbackForTests=false)
    //    MUST fail with QqbotFatalSecurityError and NEVER create WS or send credential frames
    for (const tamperedGatewayUrl of [
      'ws://127.0.0.1:1234/websocket',
      'ws://localhost/websocket',
      'ws://[::1]/websocket',
      'ws://2130706433/websocket',
      'wss://evil.example.com/websocket',
      'ws://api.sgroup.qq.com/websocket',
      'http://api.sgroup.qq.com/websocket',
      'wss://api.sgroup.qq.com:8443/websocket',
      'wss://xn--fake.sgroup.qq.com/websocket',
    ]) {
      let wsFactoryCalled = false;
      const wsSentFrames: string[] = [];
      const mockHttp = {
        requestJson: () => Promise.resolve({ url: tamperedGatewayUrl }),
      } as unknown as QqbotHttpClient;
      const mockTm = {
        getValidToken: () => Promise.resolve('TOP_SECRET_TOKEN_NO_LEAK'),
        getSecrets: () => ['TOP_SECRET_TOKEN_NO_LEAK'],
        invalidate: () => undefined,
        stop: () => undefined,
      } as unknown as QqbotTokenManager;
      const gw = new QqbotGatewayClient({
        httpClient: mockHttp,
        tokenManager: mockTm,
        webSocketFactory: () => {
          wsFactoryCalled = true;
          return {
            binaryType: 'arraybuffer',
            readyState: 1,
            addEventListener: () => undefined,
            send: (d: string) => wsSentFrames.push(d),
            close: () => undefined,
          };
        },
      });
      gw.start();
      await expect(gw.waitForCompletion()).rejects.toThrow(QqbotFatalSecurityError);
      expect(wsFactoryCalled).toBe(false);
      expect(wsSentFrames).toHaveLength(0);
      await gw.stop();
    }
  });

  it('enforces monotonic non-negative integer lastSeq updated ONLY after dispatch succeeds (Fix R-2)', async () => {
    class MockWs implements QqbotWebSocketLike {
      binaryType: 'blob' | 'arraybuffer' = 'arraybuffer';
      readyState = 1;
      readonly sent: Array<Record<string, unknown>> = [];
      private readonly listeners: Record<string, Array<(ev: unknown) => void>> = {};
      addEventListener(type: string, listener: (ev: never) => void): void {
        (this.listeners[type] ??= []).push(listener as (ev: unknown) => void);
      }
      send(data: string): void {
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
      }
      close(code = 1000, reason = ''): void {
        this.readyState = 3;
        this.emit('close', { code, reason, wasClean: true });
      }
      emit(type: string, ev?: unknown): void {
        for (const fn of this.listeners[type] ?? []) {
          fn(ev);
        }
      }
      push(payload: unknown): void {
        this.emit('message', { data: JSON.stringify(payload) });
      }
    }

    const clock = new ManualClock(1_765_000_000_000);
    const sockets: MockWs[] = [];
    const warnings: string[] = [];
    let failEventSeq6Once = true;
    const conn2Resumed = Promise.withResolvers<void>();

    const mockHttp = {
      requestJson: () => Promise.resolve({ url: 'wss://api.sgroup.qq.com/websocket' }),
    } as unknown as QqbotHttpClient;
    const mockTm = {
      getValidToken: () => Promise.resolve('tok-seq-test'),
      getSecrets: () => ['tok-seq-test'],
      invalidate: () => undefined,
      stop: () => undefined,
    } as unknown as QqbotTokenManager;

    const gw = new QqbotGatewayClient({
      httpClient: mockHttp,
      tokenManager: mockTm,
      clock,
      initialReconnectDelayMs: 100,
      jitterRatio: 0,
      errorOut: (line) => warnings.push(line),
      webSocketFactory: () => {
        const ws = new MockWs();
        sockets.push(ws);
        return ws;
      },
      onDispatch: (ev) => {
        if (ev.s === 6 && failEventSeq6Once) {
          failEventSeq6Once = false;
          throw new Error('transient downstream error');
        }
      },
      onResumed: () => conn2Resumed.resolve(),
    });

    try {
      gw.start();
      await new Promise<void>((r) => setImmediate(r));
      const ws1 = sockets[0]!;
      ws1.emit('open');
      ws1.push({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 45_000 } });
      ws1.push({
        op: QQBOT_OP_DISPATCH,
        s: 5,
        t: 'READY',
        d: { session_id: 'sess-seq-1', user: { id: 'b1' } },
      });
      expect(gw.getLastSeq()).toBe(5);

      // Out-of-order, duplicate, negative, and non-integer seq MUST NOT overwrite lastSeq=5
      ws1.push({ op: QQBOT_OP_DISPATCH, s: 2, t: 'GROUP_MESSAGE_CREATE', d: {} });
      ws1.push({ op: QQBOT_OP_DISPATCH, s: 5, t: 'GROUP_MESSAGE_CREATE', d: {} });
      ws1.push({ op: QQBOT_OP_DISPATCH, s: -1, t: 'GROUP_MESSAGE_CREATE', d: {} });
      ws1.push({ op: QQBOT_OP_DISPATCH, s: 7.5, t: 'GROUP_MESSAGE_CREATE', d: {} });
      expect(gw.getLastSeq()).toBe(5);
      expect(warnings.some((w) => w.includes('乱序或倒退'))).toBe(true);
      expect(warnings.some((w) => w.includes('非法网关序号'))).toBe(true);

      // Server heartbeat request carries d=5 (not 2 or 7.5)
      ws1.push({ op: QQBOT_OP_HEARTBEAT });
      expect(ws1.sent.filter((p) => p['op'] === QQBOT_OP_HEARTBEAT)).toEqual([
        { op: QQBOT_OP_HEARTBEAT, d: 5 },
      ]);

      // s=6 where onDispatch throws MUST NOT advance lastSeq
      ws1.push({ op: QQBOT_OP_DISPATCH, s: 6, t: 'GROUP_MESSAGE_CREATE', d: {} });
      expect(gw.getLastSeq()).toBe(5);

      // Disconnect & Resume -> Resume seq MUST be 5 so s=6 can be redelivered
      ws1.close(1006, 'drop');
      await new Promise<void>((r) => setImmediate(r));
      await clock.advanceBy(100);
      await new Promise<void>((r) => setImmediate(r));
      const ws2 = sockets[1]!;
      ws2.emit('open');
      ws2.push({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 45_000 } });
      const resumeFrame = ws2.sent.find((p) => p['op'] === QQBOT_OP_RESUME);
      expect(resumeFrame?.['d']).toMatchObject({ session_id: 'sess-seq-1', seq: 5 });

      ws2.push({ op: QQBOT_OP_DISPATCH, s: 6, t: 'GROUP_MESSAGE_CREATE', d: {} });
      expect(gw.getLastSeq()).toBe(6);
      ws2.push({ op: QQBOT_OP_DISPATCH, s: 7, t: 'RESUMED', d: {} });
      await conn2Resumed.promise;
      expect(gw.getLastSeq()).toBe(7);
    } finally {
      await gw.stop();
    }
  });

  it('catches all callback exceptions without crashing, scrubs secrets, and disconnects on threshold / reconnect policy (Fix R-3)', async () => {
    class MockWs implements QqbotWebSocketLike {
      binaryType: 'blob' | 'arraybuffer' = 'arraybuffer';
      readyState = 1;
      readonly sent: Array<Record<string, unknown>> = [];
      private readonly listeners: Record<string, Array<(ev: unknown) => void>> = {};
      addEventListener(type: string, listener: (ev: never) => void): void {
        (this.listeners[type] ??= []).push(listener as (ev: unknown) => void);
      }
      send(data: string): void {
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
      }
      close(code = 1000, reason = ''): void {
        this.readyState = 3;
        this.emit('close', { code, reason, wasClean: true });
      }
      emit(type: string, ev?: unknown): void {
        for (const fn of this.listeners[type] ?? []) {
          fn(ev);
        }
      }
      push(payload: unknown): void {
        this.emit('message', { data: JSON.stringify(payload) });
      }
    }

    const secret = 'CALLBACK_SECRET_VAL';
    const clock = new ManualClock(1_765_000_000_000);
    const sockets: MockWs[] = [];
    const errors: string[] = [];
    const reconnectDelays: number[] = [];

    const mockHttp = {
      requestJson: () => Promise.resolve({ url: 'wss://api.sgroup.qq.com/websocket' }),
    } as unknown as QqbotHttpClient;
    const mockTm = {
      getValidToken: () => Promise.resolve(secret),
      getSecrets: () => [secret],
      invalidate: () => undefined,
      stop: () => undefined,
    } as unknown as QqbotTokenManager;

    // Mode 1: default 'continue' with maxConsecutiveCallbackFailures=2
    const gw1 = new QqbotGatewayClient({
      httpClient: mockHttp,
      tokenManager: mockTm,
      clock,
      initialReconnectDelayMs: 100,
      maxReconnectDelayMs: 800,
      backoffFactor: 2,
      jitterRatio: 0,
      maxConsecutiveCallbackFailures: 2,
      errorOut: (l) => errors.push(l),
      webSocketFactory: () => {
        const ws = new MockWs();
        sockets.push(ws);
        return ws;
      },
      onConnected: () => {
        throw new Error(`connected boom ${secret}`);
      },
      onRawFrame: (raw) => {
        if (typeof raw === 'string' && raw.includes('RAW_BOOM')) {
          throw new Error(`raw boom ${secret}`);
        }
      },
      onDispatch: (ev) => {
        if (ev.t === 'GROUP_MESSAGE_CREATE') {
          throw new Error(`dispatch boom ${secret}`);
        }
      },
      onReady: () => {
        throw new Error(`ready boom ${secret}`);
      },
      onReconnectScheduled: (delay) => {
        reconnectDelays.push(delay);
        throw new Error(`sched boom ${secret}`);
      },
      onClose: () => {
        throw new Error(`close boom ${secret}`);
      },
    });

    try {
      gw1.start();
      await new Promise<void>((r) => setImmediate(r));
      const ws1 = sockets[0]!;
      ws1.emit('open');
      ws1.push({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 45_000 } });
      // READY triggers onReady throw -> lastSeq must NOT advance to 1; failure count = 1 (<2, continues)
      ws1.push({
        op: QQBOT_OP_DISPATCH,
        s: 1,
        t: 'READY',
        d: { session_id: 's-cb', user: { id: 'u1' } },
      });
      expect(gw1.getLastSeq()).toBeNull();
      expect(ws1.readyState).toBe(1);

      // Next dispatch throws -> consecutiveCallbackFailures reaches 2 -> disconnects & schedules backoff
      ws1.push({ op: QQBOT_OP_DISPATCH, s: 2, t: 'GROUP_MESSAGE_CREATE', d: {} });
      await new Promise<void>((r) => setImmediate(r));
      expect(ws1.readyState).toBe(3);
      expect(gw1.getLastSeq()).toBeNull();
      expect(reconnectDelays).toEqual([100]);

      // Advance backoff -> conn 2 opens -> onRawFrame throws twice -> reconnects with backed-off delay 200ms
      await clock.advanceBy(100);
      await new Promise<void>((r) => setImmediate(r));
      const ws2 = sockets[1]!;
      ws2.emit('open');
      ws2.push({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 45_000 } });
      ws2.push({ tag: 'RAW_BOOM' });
      expect(ws2.readyState).toBe(1);
      ws2.push({ tag: 'RAW_BOOM' });
      await new Promise<void>((r) => setImmediate(r));
      expect(ws2.readyState).toBe(3);
      expect(reconnectDelays).toEqual([100, 200]);

      // Secrets MUST NEVER appear in logged callback errors
      expect(errors.length).toBeGreaterThanOrEqual(4);
      expect(errors.join('\n')).not.toContain(secret);
    } finally {
      await gw1.stop();
    }

    // Mode 2: callbackErrorPolicy='reconnect' disconnects on first failure
    const sockets2: MockWs[] = [];
    const gw2 = new QqbotGatewayClient({
      httpClient: mockHttp,
      tokenManager: mockTm,
      clock,
      callbackErrorPolicy: 'reconnect',
      initialReconnectDelayMs: 100,
      jitterRatio: 0,
      webSocketFactory: () => {
        const ws = new MockWs();
        sockets2.push(ws);
        return ws;
      },
      onDispatch: () => {
        throw new Error('fail fast');
      },
    });
    try {
      gw2.start();
      await new Promise<void>((r) => setImmediate(r));
      const ws = sockets2[0]!;
      ws.emit('open');
      ws.push({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 45_000 } });
      ws.push({ op: QQBOT_OP_DISPATCH, s: 3, t: 'GROUP_MESSAGE_CREATE', d: {} });
      await new Promise<void>((r) => setImmediate(r));
      expect(ws.readyState).toBe(3);
      expect(gw2.getLastSeq()).toBeNull();
    } finally {
      await gw2.stop();
    }
  });

  it('bounds expires_in (rejects 0/negative/NaN/non-number, clamps huge/tiny), clamps all timer delays, and enforces refresh backoff floor (Fix R-4)', async () => {
    // 1. clampTimerDelayMs unit assertions
    expect(clampTimerDelayMs(3_000_000_000, 1)).toBe(MAX_TIMER_DELAY_MS);
    expect(clampTimerDelayMs(Number.POSITIVE_INFINITY, 1)).toBe(MAX_TIMER_DELAY_MS);
    expect(clampTimerDelayMs(Number.NEGATIVE_INFINITY, 50)).toBe(50);
    expect(clampTimerDelayMs(Number.NaN, 50)).toBe(50);
    expect(clampTimerDelayMs(-100, 50)).toBe(50);
    expect(clampTimerDelayMs(250, 50)).toBe(250);

    // 2. TokenManager expires_in validation & clamping
    const clock = new ManualClock(1_765_000_000_000);
    const warnings: string[] = [];
    let currentExpiresIn: unknown = 3_000_000;
    let calls = 0;

    const mockHttp = {
      requestJson: () => {
        calls += 1;
        return Promise.resolve({ access_token: `tok-exp-${calls}`, expires_in: currentExpiresIn });
      },
    } as unknown as QqbotHttpClient;

    const tm = new QqbotTokenManager({
      appId: '10055',
      clientSecret: 'sec-exp-test',
      httpClient: mockHttp,
      clock,
      random: () => 0,
      initialRefreshRetryMs: 1, // deliberately tiny; must be floored to >= 100ms
      refreshJitterRatio: 1,
      errorOut: (l) => warnings.push(l),
    });

    try {
      // Huge expires_in=3_000_000 -> clamped to 86_400s, refresh scheduled at 86_350_000ms (no hot loop)
      await tm.getValidToken();
      expect(calls).toBe(1);
      expect(warnings.some((w) => w.includes('86400'))).toBe(true);
      await clock.advanceBy(1_000);
      expect(calls).toBe(1);
      const lastSleep = clock.sleepHistory[clock.sleepHistory.length - 1];
      expect(lastSleep).toBe(86_350_000);
      expect(lastSleep).toBeLessThanOrEqual(MAX_TIMER_DELAY_MS);

      // Tiny expires_in=0.05 -> clamped to 10s (refresh at 5000ms, no hot loop)
      currentExpiresIn = 0.05;
      await tm.getValidToken(true);
      expect(calls).toBe(2);
      expect(clock.sleepHistory[clock.sleepHistory.length - 1]).toBe(5_000);

      // Invalid expires_in values (0, negative, non-numeric, NaN, Infinity) MUST throw
      for (const bad of [0, -10, 'abc', '', Number.NaN, Number.POSITIVE_INFINITY]) {
        currentExpiresIn = bad;
        await expect(tm.getValidToken(true)).rejects.toThrow('无效的 expires_in');
      }

      // Proactive refresh encountering bad expires_in backs off with >= 100ms floor
      currentExpiresIn = 10;
      await tm.getValidToken(true);
      const callsBeforeFail = calls;
      currentExpiresIn = 0;
      await clock.advanceBy(5_000); // triggers proactive refresh which throws invalid expires_in
      expect(calls).toBe(callsBeforeFail + 1);
      const retrySleep = clock.sleepHistory[clock.sleepHistory.length - 1]!;
      expect(retrySleep).toBeGreaterThanOrEqual(100);
    } finally {
      tm.stop();
    }
  });

  it('reconnects with Resume after 2 missed heartbeat ACKs, tracks ACK freshness in isConnected/health check, and handles op7/op9/4008/malformed frames (Fix R-5, R-7, R-9)', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    let replyAck = true;
    const opsPerConn: Array<Array<{ conn: number; op: number; d?: unknown }>> = [];
    const errors: string[] = [];
    const scheduledDelays: number[] = [];

    const conn1ClientReady = Promise.withResolvers<void>();
    const conn1Seq2 = Promise.withResolvers<void>();
    const oversizedFrameLogged = Promise.withResolvers<void>();
    const conn2Resumed = Promise.withResolvers<void>();
    const conn3Resumed = Promise.withResolvers<void>();
    const conn4Identified = Promise.withResolvers<void>();
    const conn5Resumed = Promise.withResolvers<void>();
    const hb1Acked = Promise.withResolvers<void>();
    let tokenCalls = 0;

    const shared = await startSharedConnectionServers({
      onWsConnection: (ws) => {
        const connOps: Array<{ conn: number; op: number; d?: unknown }> = [];
        opsPerConn.push(connOps);
        ws.send(JSON.stringify({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 1_000 } }));
      },
      onWsMessage: (ws, raw, cur) => {
        const msg = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as {
          op: number;
          d?: unknown;
        };
        opsPerConn[cur - 1]!.push({ conn: cur, op: msg.op, d: msg.d });

        if (cur === 1 && msg.op === QQBOT_OP_IDENTIFY) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 'sess-hb-1', user: { id: 'bot-hb' } },
            }),
          );
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 2,
              t: 'GROUP_MESSAGE_CREATE',
              d: { id: 'm1' },
            }),
          );
          return;
        }

        if (msg.op === QQBOT_OP_HEARTBEAT) {
          if (replyAck) {
            ws.send(JSON.stringify({ op: QQBOT_OP_HEARTBEAT_ACK }));
          }
          return;
        }

        if (cur === 2 && msg.op === QQBOT_OP_RESUME) {
          ws.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s: 3, t: 'RESUMED', d: {} }));
          conn2Resumed.resolve();
          return;
        }

        if (cur === 3 && msg.op === QQBOT_OP_RESUME) {
          ws.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s: 4, t: 'RESUMED', d: {} }));
          conn3Resumed.resolve();
          return;
        }

        if (cur === 4 && msg.op === QQBOT_OP_IDENTIFY) {
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: { session_id: 'sess-hb-2', user: { id: 'bot-hb' } },
            }),
          );
          conn4Identified.resolve();
          return;
        }

        if (cur === 5 && msg.op === QQBOT_OP_RESUME) {
          ws.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s: 2, t: 'RESUMED', d: {} }));
          conn5Resumed.resolve();
        }
      },
      onHttp: (req, res, wsUrl) => {
        if (req.method === 'POST' && req.url === '/app/getAppAccessToken') {
          tokenCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: `tok-hb-${tokenCalls}`, expires_in: 7200 }));
          return;
        }
        if (req.method === 'GET' && req.url === '/gateway') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ url: wsUrl }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
    });
    const { wsClients } = shared;

    const httpClient = new QqbotHttpClient({
      apiBaseUrl: shared.apiBaseUrl,
      allowLoopbackForTests: true,
      clock,
    });
    const tokenManager = new QqbotTokenManager({
      appId: '10077',
      clientSecret: 'sec-hb-test',
      httpClient,
      clock,
    });

    const reconnectWaiters: Array<{ count: number; resolve: () => void }> = [];
    const waitForReconnectCount = (count: number): Promise<void> => {
      if (scheduledDelays.length >= count) return Promise.resolve();
      return new Promise((resolve) => reconnectWaiters.push({ count, resolve }));
    };

    const gw = new QqbotGatewayClient({
      httpClient,
      tokenManager,
      allowLoopbackForTests: true,
      clock,
      random: () => 0,
      initialReconnectDelayMs: 100,
      maxReconnectDelayMs: 1_000,
      backoffFactor: 2,
      jitterRatio: 0,
      maxWsFrameBytes: 2048,
      errorOut: (l) => {
        errors.push(l);
        if (l.includes('超长 WS 帧')) {
          oversizedFrameLogged.resolve();
        }
      },
      onDispatch: (ev) => {
        if (ev.s === 2) conn1Seq2.resolve();
      },
      onReady: (r) => {
        if (r.attempt === 1) conn1ClientReady.resolve();
      },
      onHeartbeatAck: () => hb1Acked.resolve(),
      onReconnectScheduled: (delay) => {
        scheduledDelays.push(delay);
        for (const w of [...reconnectWaiters]) {
          if (scheduledDelays.length >= w.count) {
            w.resolve();
          }
        }
      },
    });

    try {
      gw.start();
      await conn1ClientReady.promise;
      await conn1Seq2.promise;
      expect(gw.isConnected()).toBe(true);

      // Send malformed frames on conn 1 -> MUST NOT crash or alter lastSeq=2
      const ws1 = wsClients[0]!;
      ws1.send('not-json');
      ws1.send('null');
      ws1.send(JSON.stringify({ no_op: true }));
      ws1.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s: 99 })); // missing t
      ws1.send(JSON.stringify({ op: QQBOT_OP_DISPATCH, s: 99, t: 'BIG', d: 'x'.repeat(4096) })); // oversized
      await oversizedFrameLogged.promise;
      expect(gw.getLastSeq()).toBe(2);
      expect(errors.some((e) => e.includes('超长 WS 帧'))).toBe(true);

      // 1st heartbeat gets ACK
      await clock.advanceBy(1_000);
      await hb1Acked.promise;
      expect(gw.getLastHeartbeatAckAt()).not.toBeNull();
      expect(gw.getMissedHeartbeatAcks()).toBe(0);
      expect(gw.isConnected()).toBe(true);

      // Stop replying op 11 -> 2 missed heartbeat cycles -> must close & Resume
      replyAck = false;
      await clock.advanceBy(1_000); // HB #2 sent (unacked=1)
      await new Promise<void>((r) => setImmediate(r));
      expect(gw.isConnected()).toBe(true);
      await clock.advanceBy(1_000); // HB #3 sent (unacked=2)
      await new Promise<void>((r) => setImmediate(r));
      await clock.advanceBy(1_000); // 2 cycles elapsed without ACK -> timeout close
      await waitForReconnectCount(1);
      expect(gw.isConnected()).toBe(false);
      expect(errors.some((e) => e.includes('连续 2 个心跳周期未收到 ACK'))).toBe(true);

      // Reconnect -> conn 2 sends op 6 Resume with sess-hb-1 & seq=2
      replyAck = true;
      await clock.advanceBy(100);
      await conn2Resumed.promise;
      expect(opsPerConn[1]?.some((m) => m.op === QQBOT_OP_RESUME)).toBe(true);
      expect(gw.isConnected()).toBe(true);

      // Test 4008 rate-limit close -> elevated backoff (>= 400ms) + Resume
      wsClients[1]!.close(4008, 'rate limited');
      await waitForReconnectCount(2);
      expect(scheduledDelays[1]).toBeGreaterThanOrEqual(400);
      expect(errors.some((e) => e.includes('4008'))).toBe(true);

      await clock.advanceBy(scheduledDelays[1]!);
      await conn3Resumed.promise;
      expect(opsPerConn[2]?.some((m) => m.op === QQBOT_OP_RESUME)).toBe(true);

      // Test op 7 Reconnect -> Resume, wait: let's test op 9 Invalid Session -> token refresh + Identify
      wsClients[2]!.send(JSON.stringify({ op: QQBOT_OP_INVALID_SESSION }));
      await waitForReconnectCount(3);
      await clock.advanceBy(scheduledDelays[2]!);
      await conn4Identified.promise;
      expect(tokenCalls).toBe(2); // op 9 invalidated & refreshed token
      expect(opsPerConn[3]?.some((m) => m.op === QQBOT_OP_IDENTIFY)).toBe(true);

      // Test op 7 Reconnect -> closes and schedules Resume
      wsClients[3]!.send(JSON.stringify({ op: QQBOT_OP_RECONNECT }));
      await waitForReconnectCount(4);
      await clock.advanceBy(scheduledDelays[3]!);
      await conn5Resumed.promise;
    } finally {
      await gw.stop();
      shared.clear();
    }
  });

  it('scrubs secrets from QqbotTransportError cause chains and QqbotHttpError.body (Fix R-8)', async () => {
    const secret = 'TOP_SECRET_CRED_888';
    const token = 'ACCESS_TOK_SECRET_999';

    // 1. Nested cause chain in QqbotTransportError
    const rootCause = new Error(`socket failed with ${secret}`);
    const midCause = new Error(`fetch failed for ${token}`, { cause: rootCause });
    const clientNetwork = new QqbotHttpClient({
      apiBaseUrl: 'https://api.bot.qq.com',
      getSecrets: () => [secret, token],
      fetchFn: () => Promise.reject(midCause),
    });
    let caughtTransport: unknown;
    try {
      await clientNetwork.requestJson('GET', '/gateway', { accessToken: token });
    } catch (err) {
      caughtTransport = err;
    }
    expect(caughtTransport).toBeInstanceOf(QqbotTransportError);
    const tErr = caughtTransport as QqbotTransportError;
    expect(tErr.message).not.toContain(secret);
    expect(tErr.message).not.toContain(token);
    const c1 = tErr.cause as Error;
    expect(c1.message).not.toContain(token);
    const c2 = c1.cause as Error;
    expect(c2.message).not.toContain(secret);

    // 2. QqbotHttpError.body carrying access_token and raw secret strings
    const clientErrBody = new QqbotHttpClient({
      apiBaseUrl: 'https://api.bot.qq.com',
      getSecrets: () => [secret, token],
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              err_code: 40001,
              message: `bad secret ${secret} and ${token}`,
              access_token: 'RAW_RETURNED_TOK',
              nested: { clientSecret: 'RAW_CLIENT_SEC', detail: `leak ${token}` },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
    });
    let caughtHttp: unknown;
    try {
      await clientErrBody.requestJson('GET', '/gateway', { accessToken: token });
    } catch (err) {
      caughtHttp = err;
    }
    expect(caughtHttp).toBeInstanceOf(QqbotHttpError);
    const hErr = caughtHttp as QqbotHttpError;
    const serializedBody = JSON.stringify(hErr.body);
    expect(hErr.message).not.toContain(secret);
    expect(hErr.message).not.toContain(token);
    expect(serializedBody).not.toContain(secret);
    expect(serializedBody).not.toContain(token);
    expect(serializedBody).not.toContain('RAW_RETURNED_TOK');
    expect(serializedBody).not.toContain('RAW_CLIENT_SEC');
  });

  it('b41.52 (1a): startup 401/403 or fatal code still fails fast with QqbotFatalCredentialError', async () => {
    const secret = 'STARTUP_FATAL_SECRET_123';
    for (const scenario of [
      { status: 401, body: { code: 0, message: `unauthorized ${secret}` } },
      { status: 403, body: { code: 0, message: `forbidden ${secret}` } },
      { status: 400, body: { code: 10004, message: `bad cred ${secret}` } },
    ]) {
      let calls = 0;
      const client = new QqbotHttpClient({
        apiBaseUrl: 'http://127.0.0.1:1',
        allowLoopbackForTests: true,
        getSecrets: () => [secret],
        fetchFn: () => {
          calls += 1;
          return Promise.resolve(
            new Response(JSON.stringify(scenario.body), {
              status: scenario.status,
              headers: { 'content-type': 'application/json' },
            }),
          );
        },
      });
      const mgr = new QqbotTokenManager({
        appId: 'APP_STARTUP',
        clientSecret: secret,
        httpClient: client,
      });
      let caught: unknown;
      try {
        await mgr.getValidToken();
      } catch (err) {
        caught = err;
      } finally {
        mgr.stop();
      }
      expect(calls).toBe(1);
      expect(caught).toBeInstanceOf(QqbotFatalCredentialError);
      expect((caught as Error).message).not.toContain(secret);
    }
  });

  it('b41.52 (1b): transient single 401/403/100016 during background refresh does not kill running bot and keeps valid cached token', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const secret = 'BG_TRANSIENT_SECRET_456';
    let calls = 0;
    const errors: string[] = [];
    const fatals: Error[] = [];

    const httpClient = new QqbotHttpClient({
      apiBaseUrl: 'http://127.0.0.1:1',
      allowLoopbackForTests: true,
      clock,
      getSecrets: () => [secret],
      fetchFn: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_VALID_1', expires_in: 120 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        if (calls === 2) {
          return Promise.resolve(
            new Response(JSON.stringify({ code: 0, message: `transient 401 ${secret}` }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'TK_VALID_2', expires_in: 7200 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });

    const mgr = new QqbotTokenManager({
      appId: 'APP_BG_RETRY',
      clientSecret: secret,
      httpClient,
      clock,
      initialRefreshRetryMs: 500,
      refreshJitterRatio: 0,
      errorOut: (l) => errors.push(l),
      onFatalError: (err) => fatals.push(err),
    });

    try {
      expect(await mgr.getValidToken()).toBe('TK_VALID_1');
      // Advance 70s to trigger proactive refresh (120s - 50s lead = 70s) -> hits single 401
      await clock.advanceBy(70_000);
      expect(calls).toBe(2);
      expect(fatals).toHaveLength(0);
      expect(errors.length).toBeGreaterThanOrEqual(1);
      expect(errors.join('\n')).not.toContain(secret);
      // Cached token TK_VALID_1 is still valid until 120s!
      expect(await mgr.getValidToken()).toBe('TK_VALID_1');

      // Advance retry backoff (500ms) -> succeeds with TK_VALID_2
      await clock.advanceBy(500);
      expect(calls).toBe(3);
      expect(fatals).toHaveLength(0);
      expect(await mgr.getValidToken()).toBe('TK_VALID_2');
    } finally {
      mgr.stop();
    }
  });

  it('b41.52 (1c): consecutive credential failures (default 3) during background refresh or expired token escalates once to onFatalError without infinite retries', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const secret = 'BG_CONSECUTIVE_SECRET_789';
    let calls = 0;
    const errors: string[] = [];
    const fatals: Error[] = [];

    const httpClient = new QqbotHttpClient({
      apiBaseUrl: 'http://127.0.0.1:1',
      allowLoopbackForTests: true,
      clock,
      getSecrets: () => [secret],
      fetchFn: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_EXPIRE_SOON', expires_in: 120 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ code: 100016, message: `revoked ${secret}` }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });

    const mgr = new QqbotTokenManager({
      appId: 'APP_BG_FATAL',
      clientSecret: secret,
      httpClient,
      clock,
      initialRefreshRetryMs: 1_000,
      refreshJitterRatio: 0,
      errorOut: (l) => errors.push(l),
      onFatalError: (err) => fatals.push(err),
    });

    try {
      expect(await mgr.getValidToken()).toBe('TK_EXPIRE_SOON');
      // 1st background refresh failure (at +70s): still < 3 and token not expired -> does NOT kill bot
      await clock.advanceBy(70_000);
      expect(calls).toBe(2);
      expect(fatals).toHaveLength(0);

      // 2nd background refresh failure (+1s): still < 3 -> does NOT kill bot
      await clock.advanceBy(1_000);
      expect(calls).toBe(3);
      expect(fatals).toHaveLength(0);

      // 3rd consecutive failure (+2s) -> escalates once to onFatalError and stops retrying
      await clock.advanceBy(2_000);
      expect(calls).toBe(4);
      expect(fatals).toHaveLength(1);
      expect(fatals[0]).toBeInstanceOf(QqbotFatalCredentialError);

      // Advancing further causes zero additional retries
      await clock.advanceBy(60_000);
      expect(calls).toBe(4);
      expect(errors.join('\n')).not.toContain(secret);
    } finally {
      mgr.stop();
    }

    // Subtest: if token reaches expiry during retry backoff before hitting maxCredentialRefreshFailures, escalates immediately
    const clockExp = new ManualClock(1_765_000_000_000);
    let expCalls = 0;
    const expFatals: Error[] = [];
    const expClient = new QqbotHttpClient({
      apiBaseUrl: 'http://127.0.0.1:1',
      allowLoopbackForTests: true,
      clock: clockExp,
      fetchFn: () => {
        expCalls += 1;
        if (expCalls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_SHORT', expires_in: 10 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ code: 0, message: 'unauthorized' }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });
    const expMgr = new QqbotTokenManager({
      appId: 'APP_EXP',
      clientSecret: 'sec-exp',
      httpClient: expClient,
      clock: clockExp,
      initialRefreshRetryMs: 6_000,
      refreshJitterRatio: 0,
      maxCredentialRefreshFailures: 5,
      onFatalError: (err) => expFatals.push(err),
    });
    try {
      await expMgr.getValidToken();
      // 1st refresh at +5s fails (still valid until +10s); backoff 6s clamps to remaining 5s -> 2nd refresh at +10s sees expired token -> immediate fatal
      await clockExp.advanceBy(11_000);
      expect(expCalls).toBe(3);
      expect(expFatals).toHaveLength(1);
    } finally {
      expMgr.stop();
    }
  });

  it('b41.53 (3a): alternating 401 and 500 during background refresh accumulate credential failures (only 200 resets), while pure 500s do not escalate', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    let calls = 0;
    const fatals: Error[] = [];
    const sequence = [401, 500, 401, 500, 401];

    const httpClient = new QqbotHttpClient({
      apiBaseUrl: 'http://127.0.0.1:1',
      allowLoopbackForTests: true,
      clock,
      fetchFn: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_ALT_1', expires_in: 120 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        const status = sequence[calls - 2] ?? 500;
        return Promise.resolve(
          new Response(JSON.stringify({ code: 0, message: `err ${status}` }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });

    const mgr = new QqbotTokenManager({
      appId: 'APP_ALT',
      clientSecret: 'sec-alt',
      httpClient,
      clock,
      initialRefreshRetryMs: 500,
      maxRefreshRetryMs: 500,
      refreshJitterRatio: 0,
      onFatalError: (err) => fatals.push(err),
    });

    try {
      await mgr.getValidToken();
      await clock.advanceBy(70_000); // call 2: 401 (cred=1)
      expect(calls).toBe(2);
      expect(fatals).toHaveLength(0);

      await clock.advanceBy(500); // call 3: 500 (cred remains 1)
      expect(calls).toBe(3);
      expect(fatals).toHaveLength(0);

      await clock.advanceBy(500); // call 4: 401 (cred=2)
      expect(calls).toBe(4);
      expect(fatals).toHaveLength(0);

      await clock.advanceBy(500); // call 5: 500 (cred remains 2)
      expect(calls).toBe(5);
      expect(fatals).toHaveLength(0);

      await clock.advanceBy(500); // call 6: 401 (cred=3 -> fatal)
      expect(calls).toBe(6);
      expect(fatals).toHaveLength(1);
      expect(fatals[0]).toBeInstanceOf(QqbotFatalCredentialError);
    } finally {
      mgr.stop();
    }

    // Pure 500s do not escalate while cached token remains valid, and a 200 resets prior 401 count
    const clock2 = new ManualClock(1_765_000_000_000);
    let calls2 = 0;
    const fatals2: Error[] = [];
    const seq2 = [401, 401, 200, 500, 500, 500, 401, 401];
    const httpClient2 = new QqbotHttpClient({
      apiBaseUrl: 'http://127.0.0.1:1',
      allowLoopbackForTests: true,
      clock: clock2,
      fetchFn: () => {
        calls2 += 1;
        if (calls2 === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_RESET_1', expires_in: 120 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        const status = seq2[calls2 - 2] ?? 200;
        if (status === 200) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_RESET_2', expires_in: 120 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ code: 0, message: `err ${status}` }), {
            status,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
    });
    const mgr2 = new QqbotTokenManager({
      appId: 'APP_RESET',
      clientSecret: 'sec-reset',
      httpClient: httpClient2,
      clock: clock2,
      initialRefreshRetryMs: 500,
      maxRefreshRetryMs: 500,
      refreshJitterRatio: 0,
      onFatalError: (err) => fatals2.push(err),
    });
    try {
      await mgr2.getValidToken();
      await clock2.advanceBy(70_000); // call 2: 401 (cred=1)
      await clock2.advanceBy(500); // call 3: 401 (cred=2)
      await clock2.advanceBy(500); // call 4: 200 (cred resets to 0)
      await clock2.advanceBy(70_000); // call 5: 500
      await clock2.advanceBy(500); // call 6: 500
      await clock2.advanceBy(500); // call 7: 500
      await clock2.advanceBy(500); // call 8: 401 (cred=1)
      await clock2.advanceBy(500); // call 9: 401 (cred=2, still < 3)
      expect(calls2).toBe(9);
      expect(fatals2).toHaveLength(0);
    } finally {
      mgr2.stop();
    }
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -2, 1.5])(
    'b41.53 (3b): invalid maxCredentialRefreshFailures (%s) falls back to default threshold (3)',
    async (badThreshold) => {
      const clock = new ManualClock(1_765_000_000_000);
      let calls = 0;
      const fatals: Error[] = [];
      const httpClient = new QqbotHttpClient({
        apiBaseUrl: 'http://127.0.0.1:1',
        allowLoopbackForTests: true,
        clock,
        fetchFn: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve(
              new Response(JSON.stringify({ access_token: 'TK_THR', expires_in: 120 }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({ code: 0, message: 'unauthorized' }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            }),
          );
        },
      });
      const mgr = new QqbotTokenManager({
        appId: 'APP_THR',
        clientSecret: 'sec-thr',
        httpClient,
        clock,
        initialRefreshRetryMs: 500,
        maxRefreshRetryMs: 500,
        refreshJitterRatio: 0,
        maxCredentialRefreshFailures: badThreshold,
        onFatalError: (err) => fatals.push(err),
      });
      try {
        await mgr.getValidToken();
        await clock.advanceBy(70_000); // 1st 401
        await clock.advanceBy(500); // 2nd 401
        expect(fatals).toHaveLength(0);
        await clock.advanceBy(500); // 3rd 401 -> default threshold 3 escalates
        expect(calls).toBe(4);
        expect(fatals).toHaveLength(1);
      } finally {
        mgr.stop();
      }
    },
  );
});
