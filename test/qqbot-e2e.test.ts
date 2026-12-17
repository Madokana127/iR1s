import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

const readFileDelayGate: {
  targetPath: string | null;
  onParked: (() => void) | null;
  release: (() => void) | null;
} = {
  targetPath: null,
  onParked: null,
  release: null,
};

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      const target =
        typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].toString() : '';
      if (readFileDelayGate.targetPath !== null && target === readFileDelayGate.targetPath) {
        readFileDelayGate.targetPath = null;
        return new Promise((resolve, reject) => {
          readFileDelayGate.release = () => {
            actual.readFile(...args).then(resolve, reject);
          };
          readFileDelayGate.onParked?.();
        });
      }
      return actual.readFile(...args);
    }) as typeof actual.readFile,
  };
});
import {
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QqbotAdapter,
  QqbotPassiveTokenPool,
  type QqbotWebSocketLike,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { runBotCommand } from '../src/cli/run.js';
import { runSimLlm } from '../src/cli/sim.js';
import {
  APP_SLUG,
  ConfigValidationError,
  ENV_PREFIX,
  createAppConfigWithDefaults,
  loadConfig,
} from '../src/config/index.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import { RejectedError } from '../src/core/adapter.js';
import type { ResponderTurnRecord } from '../src/core/responder.js';
import type { SessionLogEntry } from '../src/core/session.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import {
  BotRuntime,
  redactErrorTextForLog,
  redactNicknameForLog,
  redactOpenIdsInText,
  redactUserIdForLog,
  truncateTextForLog,
} from '../src/runtime/index.js';
import { SqliteStore, acquireDataDirLock } from '../src/store/index.js';

interface RecordedHttpCall {
  readonly method: string;
  readonly path: string;
  readonly authorization?: string;
  readonly rawBodyBytes: number;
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

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

function createTempDir(prefix = 'qqbot-e2e'): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`)));
  activeCleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForCondition(
  predicate: () => boolean,
  label: string | (() => string),
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    // Yield to both libuv poll I/O and timer phases so local HTTP/WS sockets never starve.
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  const resolvedLabel = typeof label === 'function' ? label() : label;
  throw new Error(`等待条件超时: ${resolvedLabel}`);
}

async function advanceUntil(
  clock: ManualClock,
  predicate: () => boolean,
  label: string,
  stepMs = 10,
  maxSteps = 200,
): Promise<void> {
  for (let i = 0; i < maxSteps; i += 1) {
    if (predicate()) {
      return;
    }
    await clock.advanceBy(stepMs);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  if (predicate()) {
    return;
  }
  throw new Error(`等待假时钟条件超时: ${label}`);
}

type FakeOfficialQqbotHandlers = {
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
  readyUsername?: string | null;
  heartbeatIntervalMs?: number;
};

let sharedQqbotServerPromise: Promise<{
  reset: (handlers?: FakeOfficialQqbotHandlers) => {
    apiBaseUrl: string;
    httpCalls: RecordedHttpCall[];
    messagePosts: RecordedHttpCall[];
    filePosts: RecordedHttpCall[];
    wsClients: WebSocket[];
    identifyPayloads: Array<Record<string, unknown>>;
    pushDispatch: (
      t: string,
      d: Record<string, unknown>,
      options?: { id?: string; s?: number },
    ) => void;
    close: () => Promise<void>;
  };
  clear: () => void;
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedOfficialQqbotServer() {
  const httpCalls: RecordedHttpCall[] = [];
  const messagePosts: RecordedHttpCall[] = [];
  const filePosts: RecordedHttpCall[] = [];
  const wsClients: WebSocket[] = [];
  const identifyPayloads: Array<Record<string, unknown>> = [];
  let tokenCounter = 0;
  let seqCounter = 1;
  let currentHandlers: FakeOfficialQqbotHandlers | undefined;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const wssAddr = wss.address();
  if (wssAddr === null || typeof wssAddr === 'string') {
    throw new Error('Unexpected wss addr');
  }
  const wsUrl = `ws://127.0.0.1:${wssAddr.port}/websocket`;

  wss.on('connection', (ws) => {
    wsClients.push(ws);
    ws.send(
      JSON.stringify({
        op: QQBOT_OP_HELLO,
        d: { heartbeat_interval: currentHandlers?.heartbeatIntervalMs ?? 60_000 },
      }),
    );
    ws.on('message', (raw) => {
      const parsed = JSON.parse(Buffer.from(raw as Buffer).toString('utf8')) as {
        op: number;
        d?: Record<string, unknown>;
      };
      if (parsed.op === QQBOT_OP_IDENTIFY) {
        if (parsed.d !== undefined) {
          identifyPayloads.push(parsed.d);
        }
        ws.send(
          JSON.stringify({
            op: QQBOT_OP_DISPATCH,
            s: 1,
            t: 'READY',
            d: {
              version: 1,
              session_id: 'fake-e2e-session',
              user: {
                id: 'FAKE_BOT_OPENID',
                ...(currentHandlers?.readyUsername === null
                  ? {}
                  : { username: currentHandlers?.readyUsername ?? 'iR1s官方测试' }),
                bot: true,
              },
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
        const rawBuf = Buffer.concat(chunks);
        const rawStr = rawBuf.toString('utf8');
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
          rawBodyBytes: rawBuf.byteLength,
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
          if (currentHandlers?.onFilePost !== undefined && parsedBody !== null) {
            const outcome = await currentHandlers.onFilePost(parsedBody, call, idx);
            if (outcome === 'timeout') {
              return;
            }
            if (outcome === 'disconnect') {
              req.socket.destroy();
              return;
            }
            res.writeHead(outcome.status, {
              'Content-Type': 'application/json',
              ...(outcome.headers ?? {}),
            });
            res.end(JSON.stringify(outcome.body));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              file_uuid: `uuid-${idx}`,
              file_info: `FILE_INFO_${idx}`,
              ttl: 3600,
            }),
          );
          return;
        }
        if (req.method === 'POST' && /^\/v2\/groups\/[^/]+\/messages$/.test(reqPath)) {
          messagePosts.push(call);
          const idx = messagePosts.length;
          if (currentHandlers?.onMessagePost !== undefined && parsedBody !== null) {
            const outcome = await currentHandlers.onMessagePost(parsedBody, call, idx);
            if (outcome === 'timeout') {
              return;
            }
            if (outcome === 'disconnect') {
              req.socket.destroy();
              return;
            }
            res.writeHead(outcome.status, {
              'Content-Type': 'application/json',
              ...(outcome.headers ?? {}),
            });
            res.end(JSON.stringify(outcome.body));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: `BOT_SENT_MSG_${idx}`,
              timestamp: '2026-12-06T12:00:05+08:00',
              ext_info: { ref_idx: `REFIDX_BOT_${idx}` },
            }),
          );
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'not found' }));
      })();
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const httpAddr = httpServer.address();
  if (httpAddr === null || typeof httpAddr === 'string') {
    throw new Error('Unexpected http addr');
  }
  const apiBaseUrl = `http://127.0.0.1:${httpAddr.port}`;

  const clearState = (handlers?: FakeOfficialQqbotHandlers): void => {
    for (const ws of wss.clients) {
      try {
        ws.terminate();
      } catch {
        // Ignore
      }
    }
    wsClients.length = 0;
    httpCalls.length = 0;
    messagePosts.length = 0;
    filePosts.length = 0;
    identifyPayloads.length = 0;
    tokenCounter = 0;
    seqCounter = 1;
    currentHandlers = handlers;
  };

  return {
    reset: (handlers?: FakeOfficialQqbotHandlers) => {
      clearState(handlers);
      const close = (): Promise<void> => {
        clearState(undefined);
        return Promise.resolve();
      };
      activeCleanups.push(close);
      return {
        apiBaseUrl,
        httpCalls,
        messagePosts,
        filePosts,
        wsClients,
        identifyPayloads,
        pushDispatch: (
          t: string,
          d: Record<string, unknown>,
          options?: { id?: string; s?: number },
        ) => {
          const ws = wsClients[0];
          if (ws === undefined) {
            throw new Error('No connected WebSocket client');
          }
          seqCounter += 1;
          const s = options?.s ?? seqCounter;
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s,
              ...(options?.id !== undefined ? { id: options.id } : {}),
              t,
              d,
            }),
          );
        },
        close,
      };
    },
    clear: () => clearState(undefined),
    shutdown: async () => {
      clearState(undefined);
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      httpServer.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        httpServer.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

async function startFakeOfficialQqbotServer(handlers?: FakeOfficialQqbotHandlers) {
  if (sharedQqbotServerPromise === null) {
    sharedQqbotServerPromise = createSharedOfficialQqbotServer();
  }
  const shared = await sharedQqbotServerPromise;
  return shared.reset(handlers);
}

let sharedLlmServerPromise: Promise<{
  setHandler: (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => {
    port: number;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function startSharedFakeLlmServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ port: number }> {
  if (sharedLlmServerPromise === null) {
    sharedLlmServerPromise = (async () => {
      let currentHandler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (
        _req,
        res,
      ) => {
        res.writeHead(404);
        res.end();
      };
      const server = http.createServer((req, res) => {
        currentHandler(req, res);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        throw new Error('Unexpected llm addr');
      }
      return {
        setHandler: (next) => {
          currentHandler = next;
          activeCleanups.push(() => {
            currentHandler = (_req, res) => {
              res.writeHead(404);
              res.end();
            };
          });
          return { port: addr.port };
        },
        shutdown: () =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      };
    })();
  }
  const shared = await sharedLlmServerPromise;
  return shared.setHandler(handler);
}

afterAll(async () => {
  if (sharedQqbotServerPromise !== null) {
    const shared = await sharedQqbotServerPromise;
    sharedQqbotServerPromise = null;
    await shared.shutdown();
  }
  if (sharedLlmServerPromise !== null) {
    const shared = await sharedLlmServerPromise;
    sharedLlmServerPromise = null;
    await shared.shutdown();
  }
});

class FakeLlmClient implements LlmClient {
  public readonly provider = 'fake-qqbot-e2e';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';
  public readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    request: LlmChatRequest,
    callIndex: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler: (
      request: LlmChatRequest,
      callIndex: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return this.handler(request, this.requests.length);
  }
}

function createFakePngBuffer(totalBytes: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const buf = Buffer.alloc(totalBytes, 0x41);
  sig.copy(buf, 0);
  return buf;
}

describe('M5-4 Official QQ Bot adapter assembly & runtime E2E', () => {
  it('defaults adapter to sim, supports IR1S_ADAPTER=qqbot, and validates qqbot + allowSend + allowlist rules', () => {
    const tempDir = createTempDir('cfg');
    const minimalCfg = path.join(tempDir, 'minimal.yaml');
    writeFileSync(
      minimalCfg,
      `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
`,
      'utf8',
    );
    const loadedMin = loadConfig({ configPath: minimalCfg, env: {} });
    expect(loadedMin.config.adapter).toBe('sim');
    expect(loadedMin.config.qqbot.allowSend).toBe(false);

    // adapter: qqbot without enabled=true or appId/secret fails validation
    const missingQqbotCfg = path.join(tempDir, 'missing-qqbot.yaml');
    writeFileSync(
      missingQqbotCfg,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
`,
      'utf8',
    );
    expect(() => loadConfig({ configPath: missingQqbotCfg, env: {} })).toThrow(
      ConfigValidationError,
    );

    // adapter: qqbot with qqbot.enabled=false (even with appId & secret) MUST fail instead of silently ignoring enabled=false
    const disabledQqbotCfg = path.join(tempDir, 'disabled-qqbot.yaml');
    writeFileSync(
      disabledQqbotCfg,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: false
  appId: "102000001"
  secretEnv: QQBOT_SEC
`,
      'utf8',
    );
    expect(() =>
      loadConfig({ configPath: disabledQqbotCfg, env: { QQBOT_SEC: 'sec-1234' } }),
    ).toThrow('qqbot.enabled');

    // allowSend: true with empty allowlist fails validation
    const allowSendEmptyCfg = path.join(tempDir, 'allowsend-empty.yaml');
    writeFileSync(
      allowSendEmptyCfg,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
groups:
  allowlist: []
qqbot:
  enabled: true
  appId: "102000001"
  secretEnv: QQBOT_SEC
  allowSend: true
`,
      'utf8',
    );
    expect(() =>
      loadConfig({ configPath: allowSendEmptyCfg, env: { QQBOT_SEC: 'sec-1234' } }),
    ).toThrow('groups.allowlist');

    // IR1S_ADAPTER override + qqbot credentials
    const envOverrideCfg = path.join(tempDir, 'env-override.yaml');
    writeFileSync(
      envOverrideCfg,
      `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: true
  appId: "102000002"
  secretEnv: QQBOT_SEC
`,
      'utf8',
    );
    const loadedEnv = loadConfig({
      configPath: envOverrideCfg,
      env: {
        [`${ENV_PREFIX}ADAPTER`]: 'qqbot',
        QQBOT_SEC: 'sec-env-only-9999',
      },
    });
    expect(loadedEnv.config.adapter).toBe('qqbot');
    expect(loadedEnv.config.qqbot.allowSend).toBe(false);
  });

  it('supports --bot directory with adapter=qqbot in strict read-only mode (default): zero send requests, DB persistence, gate, --verbose intended-reply logs, and graceful stop', async () => {
    const tempDir = createTempDir('bot-ro');
    const botDir = path.join(tempDir, 'bot-qq');
    mkdirSync(botDir, { recursive: true });
    const secretFile = path.join(botDir, 'qqbot.secret');
    const secretValue = 'FAKE_BOT_SECRET_NEVER_PRINT_RO_12345';
    writeFileSync(secretFile, `${secretValue}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    writeFileSync(path.join(botDir, 'persona.md'), '# 小鸢\n\n## 性格\n\n- 群友\n', 'utf8');
    writeFileSync(path.join(botDir, 'extensions.yaml'), '# empty\n', 'utf8');
    writeFileSync(
      path.join(botDir, 'config.yaml'),
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake-llm-secret
  slots:
    chat:
      provider: main
      model: fake-chat
    vision:
      provider: main
      model: fake-vision
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_RO"
persona:
  file: ./persona.md
behavior:
  mentionDebounceMs: 0
  stopTimeoutMs: 500
  runtimeStopTimeoutMs: 2000
humanize:
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
  atProbabilityWhenMentioned: 0
  replyProbabilityWhenMentioned: 0
qqbot:
  enabled: true
  appId: "FAKE_APP_ID_RO"
  secretFile: ./qqbot.secret
  readAllMessages: true
`,
      'utf8',
    );

    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'call_ro_1',
          name: 'send_messages',
          arguments: {
            messages: [{ text: '这是我在只读模式下想说的话' }],
          },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    }));

    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    const abortCtrl = new AbortController();

    const runPromise = runBotCommand({
      botDir,
      verbose: true,
      clock,
      llmClient: fakeLlm,
      signal: abortCtrl.signal,
      registerSignals: false,
      info: (line) => infoLogs.push(line),
      errorOut: (line) => errorLogs.push(line),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    await waitForCondition(
      () => server.wsClients.length === 1 && server.identifyPayloads.length === 1,
      'ws ready',
    );
    await waitForCondition(
      () => infoLogs.some((l) => l.includes('已启动运行时')),
      'startup logs printed',
    );

    // Non-allowlisted group message -> ignored, not persisted
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_OTHER_GRP_1',
      group_openid: 'FAKE_GROUP_OUTSIDE',
      timestamp: '2026-12-06T12:00:00+08:00',
      content: '<@FAKE_BOT_OPENID> 群外消息',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true, username: 'iR1s官方测试' }],
      author: { member_openid: 'FAKE_USER_OUT', username: '路人' },
    });

    // Allowlisted group @mention -> persisted, gated, LLM invoked, blocked by strict read-only lock
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_RO_1',
      group_openid: 'FAKE_GROUP_OPENID_RO',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 在吗',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true, username: 'iR1s官方测试' }],
      author: { member_openid: 'FAKE_USER_1', username: '群友甲' },
    });

    await waitForCondition(
      () =>
        fakeLlm.requests.length === 1 && infoLogs.some((l) => l.includes('capability_unsupported')),
      'readonly turn settled',
    );

    abortCtrl.abort();
    const exitCode = await runPromise;
    expect(exitCode).toBe(0);
    expect(errorLogs).toEqual([]);

    const allInfo = infoLogs.join('\n');
    // Startup logs clearly show read-only, appId, allowlist, intents, secret source (without content!)
    expect(allInfo).toContain('【只读】');
    expect(allInfo).toContain('allowSend=false');
    expect(allInfo).toContain('FAKE_APP_ID_RO');
    expect(allInfo).toContain('FAKE...D_RO');
    expect(allInfo).not.toContain('FAKE_GROUP_OPENID_RO');
    expect(allInfo).toContain('GROUP_AND_C2C_EVENT(1<<25)');
    expect(allInfo).toContain('qqbot.secret');
    expect(allInfo).not.toContain(secretValue);
    expect(allInfo).not.toContain('FAKE_ACCESS_TOKEN_');

    // Verbose logs reveal what the bot wanted to say without sending (group_openid abbreviated)
    expect(allInfo).toContain('[verbose][gate][FAKE...D_RO] respond_now');
    expect(allInfo).toContain('想说=["这是我在只读模式下想说的话"]');
    expect(allInfo).toContain('未发内容="这是我在只读模式下想说的话"');
    expect(allInfo).toContain('capability_unsupported');

    // Strict zero send/upload HTTP calls in read-only mode
    expect(server.messagePosts).toHaveLength(0);
    expect(server.filePosts).toHaveLength(0);
    expect(
      server.httpCalls.every((c) => c.path === '/app/getAppAccessToken' || c.path === '/gateway'),
    ).toBe(true);

    // SQLite stored only the allowlisted inbound message and zero bot replies
    const db = await SqliteStore.open({ path: path.join(botDir, 'data', `${APP_SLUG}.db`) });
    try {
      const roMsgs = await db.recentMessages('FAKE_GROUP_OPENID_RO', 20, 'qqbot');
      expect(roMsgs).toHaveLength(1);
      expect(roMsgs[0]?.messageId).toBe('MSG_RO_1');

      const outMsgs = await db.recentMessages('FAKE_GROUP_OUTSIDE', 20, 'qqbot');
      expect(outMsgs).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  it('handles allowSend=true E2E: prominent banner, duplicate push dedup, reply split + 5-use passive budget across replan, strict allowlist, validatePlan cancellation on mute, and no recall triggers', async () => {
    const tempDir = createTempDir('allow-send');
    const dataDir = path.join(tempDir, 'data');
    const cfgPath = path.join(tempDir, 'config.yaml');
    const envSecret = 'FAKE_ENV_APP_SECRET_DO_NOT_LEAK_888';

    writeFileSync(
      cfgPath,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake-llm
  slots:
    chat:
      provider: main
      model: fake-chat
    vision:
      provider: main
      model: fake-vision
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "FAKE_GROUP_ALLOW_1"
behavior:
  mentionDebounceMs: 0
  cooldownMs: 0
  maxBotMessagesPerMinute: 20
  maxReplyMessages: 5
  replanNewMessageThreshold: 2
  tiers:
    normal:
      allowNonMention: true
      baseProbability: 0
      debounceMs: 100
      maxCoalesceMs: 200
humanize:
  enableSplit: false
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
  nextDelayBaseMs: 20
  nextDelayPerCharMs: 0
  nextDelayMaxMs: 20
  replyProbabilityWhenMentioned: 0
  atProbabilityWhenMentioned: 0
  replyProbabilityWhenOlder: 0
  atProbabilityWhenOlder: 0
send:
  accountPerMinute: 60
  groupPerMinute: 60
admin:
  users:
    - platform: qqbot
      userId: "FAKE_ADMIN_OPENID"
qqbot:
  enabled: true
  appId: "FAKE_APP_SEND"
  secretEnv: TEST_QQBOT_APP_SECRET
  allowSend: true
  sendMode: passive-only
  maxPassiveRepliesPerMsg: 5
  readAllMessages: true
`,
      'utf8',
    );

    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    let llmCall = 0;
    const fakeLlm = new FakeLlmClient(() => {
      llmCall += 1;
      if (llmCall === 1) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_dup_1',
              name: 'send_messages',
              arguments: { messages: [{ text: '去重只回这一条' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      }
      if (llmCall === 2) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_v1',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '首版第一段' }, { text: '首版第二段' }],
              },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      }
      if (llmCall === 3) {
        // Replan v2 tries 5 segments, only 4 remaining uses (5 - 1 = 4) on MSG_BUDGET_1
        return {
          text: '',
          toolCalls: [
            {
              id: 'call_v2',
              name: 'send_messages',
              arguments: {
                messages: [
                  { text: '重规划第一段' },
                  { text: '重规划第二段' },
                  { text: '重规划第三段' },
                  { text: '重规划第四段' },
                  { text: '超出预算应被截断' },
                ],
              },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        };
      }
      return {
        text: '',
        toolCalls: [
          {
            id: 'call_mute_test',
            name: 'send_messages',
            arguments: {
              messages: [{ text: '第一条可发' }, { text: '静音后不应发出' }],
            },
          },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
      };
    });

    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    const sessionLogs: SessionLogEntry[] = [];
    const adminSettled: Array<{ status: string; persisted: boolean }> = [];
    const abortCtrl = new AbortController();

    const runPromise = runBotCommand({
      configPath: cfgPath,
      env: { TEST_QQBOT_APP_SECRET: envSecret },
      verbose: true,
      clock,
      llmClient: fakeLlm,
      signal: abortCtrl.signal,
      registerSignals: false,
      info: (line) => infoLogs.push(line),
      errorOut: (line) => errorLogs.push(line),
      onSessionLog: (entry) => sessionLogs.push(entry),
      onAdminReplySettled: (ev) => adminSettled.push(ev),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    await waitForCondition(
      () => server.wsClients.length === 1 && server.identifyPayloads.length === 1,
      'ws ready',
    );

    // 1. Duplicate push of same msg_id -> triggers LLM & send ONLY ONCE
    const dupPayload = {
      id: 'MSG_DUP_1',
      group_openid: 'FAKE_GROUP_ALLOW_1',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 重复推送测试',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true, username: 'iR1s官方测试' }],
      author: { member_openid: 'FAKE_USER_1', username: '群友甲' },
    };
    server.pushDispatch('GROUP_MESSAGE_CREATE', dupPayload, { s: 2 });
    server.pushDispatch('GROUP_MESSAGE_CREATE', dupPayload, { s: 3 });

    await waitForCondition(
      () =>
        server.messagePosts.length === 1 &&
        sessionLogs.some((e) => e.turnId === 1 && e.kind === 'turn_finished'),
      'dup message sent once and turn 1 finished',
    );
    expect(llmCall).toBe(1);
    expect(server.messagePosts[0]?.body).toMatchObject({
      msg_type: 0,
      content: '去重只回这一条',
      msg_id: 'MSG_DUP_1',
      msg_seq: 1,
    });

    // 2. Reply split + 5-use passive credential budget across replan without borrowing ambient msg_ids
    server.pushDispatch(
      'GROUP_MESSAGE_CREATE',
      {
        id: 'MSG_BUDGET_1',
        group_openid: 'FAKE_GROUP_ALLOW_1',
        timestamp: '2026-12-06T12:00:02+08:00',
        content: '<@FAKE_BOT_OPENID> 预算与重规划测试',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true, username: 'iR1s官方测试' }],
        author: { member_openid: 'FAKE_USER_1', username: '群友甲' },
      },
      { s: 4 },
    );

    await waitForCondition(
      () =>
        server.messagePosts.length >= 2 &&
        sessionLogs.some(
          (e) => e.turnId === 2 && e.kind === 'typing_scheduled' && e.data?.['segmentIndex'] === 1,
        ),
      'v1 seg 1 settled and v1 seg 2 parked in typing delay',
    );

    // Push 2 ambient messages while v1 seg 2 is in typing delay to trigger replan (threshold = 2)
    server.pushDispatch(
      'GROUP_MESSAGE_CREATE',
      {
        id: 'MSG_AMB_A',
        group_openid: 'FAKE_GROUP_ALLOW_1',
        timestamp: '2026-12-06T12:00:03+08:00',
        content: '插话A',
        author: { member_openid: 'FAKE_USER_B', username: '群友乙' },
      },
      { s: 5 },
    );
    server.pushDispatch(
      'GROUP_MESSAGE_CREATE',
      {
        id: 'MSG_AMB_B',
        group_openid: 'FAKE_GROUP_ALLOW_1',
        timestamp: '2026-12-06T12:00:04+08:00',
        content: '插话B',
        author: { member_openid: 'FAKE_USER_C', username: '群友丙' },
      },
      { s: 6 },
    );
    await waitForCondition(
      () => sessionLogs.some((e) => e.turnId === 2 && e.kind === 'replan_triggered'),
      'replan triggered during v1 seg 2 typing delay',
    );
    await waitForCondition(
      () => llmCall === 3 && server.messagePosts.length >= 3,
      'replan llm called and v2 seg 1 posted',
    );
    await advanceUntil(
      clock,
      () =>
        server.messagePosts.length >= 6 &&
        sessionLogs.some((e) => e.turnId === 2 && e.kind === 'turn_finished'),
      'v2 4 segments posted and turn 2 finished',
      20,
    );

    const budgetPosts = server.messagePosts.slice(1, 6);
    expect(budgetPosts).toHaveLength(5);
    expect(budgetPosts.every((p) => p.body?.['msg_id'] === 'MSG_BUDGET_1')).toBe(true);
    expect(budgetPosts.map((p) => p.body?.['msg_seq'])).toEqual([1, 2, 3, 4, 5]);
    expect(budgetPosts.map((p) => p.body?.['content'])).toEqual([
      '首版第一段',
      '重规划第一段',
      '重规划第二段',
      '重规划第三段',
      '重规划第四段',
    ]);

    // 3. validatePlan stops remaining segments when /mute invalidates the plan during typing
    server.pushDispatch(
      'GROUP_MESSAGE_CREATE',
      {
        id: 'MSG_VALIDATE_PLAN',
        group_openid: 'FAKE_GROUP_ALLOW_1',
        timestamp: '2026-12-06T12:00:05+08:00',
        content: '<@FAKE_BOT_OPENID> 测试中途静音取消',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true, username: 'iR1s官方测试' }],
        author: { member_openid: 'FAKE_USER_D', username: '群友丁' },
      },
      { s: 7 },
    );
    await waitForCondition(
      () =>
        server.messagePosts.length >= 7 &&
        sessionLogs.some(
          (e) => e.turnId === 3 && e.kind === 'typing_scheduled' && e.data?.['segmentIndex'] === 1,
        ),
      'first segment settled and seg 2 parked before mute',
    );
    // Admin sends /mute before the 20ms typing delay for segment 2 finishes
    server.pushDispatch(
      'GROUP_MESSAGE_CREATE',
      {
        id: 'MSG_ADMIN_MUTE',
        group_openid: 'FAKE_GROUP_ALLOW_1',
        timestamp: '2026-12-06T12:00:05+08:00',
        content: '/mute',
        author: { member_openid: 'FAKE_ADMIN_OPENID', username: '管理员' },
      },
      { s: 8 },
    );
    await waitForCondition(() => {
      const badAdmin = adminSettled.find((ev) => ev.status !== 'confirmed' || !ev.persisted);
      if (badAdmin !== undefined) {
        throw new Error(
          `admin /mute reply failed fast: status=${badAdmin.status} persisted=${badAdmin.persisted}`,
        );
      }
      return (
        server.messagePosts.some((p) => String(p.body?.['content']).includes('静音')) &&
        adminSettled.some((ev) => ev.status === 'confirmed' && ev.persisted) &&
        sessionLogs.some(
          (e) =>
            e.turnId === 3 && e.kind === 'plan_invalidated' && e.data?.['reason'] === 'admin_muted',
        )
      );
    }, 'admin /mute ack sent, persisted, and turn 3 invalidated');
    await clock.advanceBy(100);
    expect(server.messagePosts.some((p) => p.body?.['content'] === '静音后不应发出')).toBe(false);

    // Every outbound HTTP request strictly targets allowlisted group /messages or /files
    expect(
      server.messagePosts.every((p) => p.path === '/v2/groups/FAKE_GROUP_ALLOW_1/messages'),
    ).toBe(true);

    abortCtrl.abort();
    const exitCode = await runPromise;
    expect(exitCode).toBe(0);
    expect(errorLogs).toEqual([]);

    const allInfo = infoLogs.join('\n');
    expect(allInfo).toContain('【警告：可发送模式已开启】');
    expect(allInfo).toContain('allowSend=true');
    expect(allInfo).toContain('FAKE_APP_SEND');
    expect(allInfo).toContain('环境变量 TEST_QQBOT_APP_SECRET');
    expect(allInfo).toContain('FAKE...OW_1');
    expect(allInfo).not.toContain('FAKE_GROUP_ALLOW_1');
    expect(allInfo).not.toContain(envSecret);
    expect(allInfo).not.toContain('FAKE_ACCESS_TOKEN_');

    // Verify SQLite persistence for inbound and confirmed outbound messages
    const db = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    try {
      const stored = await db.recentMessages('FAKE_GROUP_ALLOW_1', 50, 'qqbot');
      const selfMsgs = stored.filter((m) => m.isSelf);
      expect(selfMsgs.length).toBe(server.messagePosts.length);
      expect(stored.every((m) => m.recalled !== true)).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('verifies all 4 M5-3 discovered issues on the assembled BotRuntime E2E path (zero-remaining retry, 401 non-attempt, 502/503 + HTTP 200 non-zero err_code, /files >1MB base64 payload)', async () => {
    const tempDir = createTempDir('four-issues');
    const dataDir = path.join(tempDir, 'data');
    const mediaDir = path.join(tempDir, 'media');
    mkdirSync(mediaDir, { recursive: true });
    // 2.2 MB valid PNG -> ~2.93 MB base64 JSON (> 1MB default limit, < 8MB /files limit)
    const bigPngPath = path.join(mediaDir, 'big.png');
    writeFileSync(bigPngPath, createFakePngBuffer(2_200_000));

    let msgBehavior:
      | 'issue1_50055001_then_ok'
      | 'issue2_401_then_40054005'
      | 'issue2_401_then_ok'
      | 'issue3_502'
      | 'issue3_503'
      | 'issue3_200_err_40034006'
      | 'issue3_200_err_304023'
      | 'ok' = 'ok';
    let attemptInScenario = 0;

    const server = await startFakeOfficialQqbotServer({
      onMessagePost: () => {
        attemptInScenario += 1;
        switch (msgBehavior) {
          case 'issue1_50055001_then_ok':
            if (attemptInScenario === 1) {
              return { status: 500, body: { err_code: 50055001, message: 'retry me' } };
            }
            return {
              status: 200,
              body: { id: 'BOT_ISSUE1_OK', timestamp: '2026-12-06T12:00:10+08:00' },
            };
          case 'issue2_401_then_40054005':
            if (attemptInScenario === 1) {
              return { status: 401, body: { message: 'token expired' } };
            }
            return { status: 400, body: { err_code: 40054005, message: 'dedup collision' } };
          case 'issue2_401_then_ok':
            if (attemptInScenario === 1) {
              return { status: 401, body: { message: 'token expired' } };
            }
            return {
              status: 200,
              body: { id: 'BOT_ISSUE2_OK', timestamp: '2026-12-06T12:00:20+08:00' },
            };
          case 'issue3_502':
            return { status: 502, body: { message: 'bad gateway' } };
          case 'issue3_503':
            return { status: 503, body: { message: 'service unavailable' } };
          case 'issue3_200_err_40034006':
            return { status: 200, body: { err_code: 40034006, message: '内容违规' } };
          case 'issue3_200_err_304023':
            return { status: 200, body: { err_code: 304023, trace_id: 'trace-audit-1' } };
          default:
            return {
              status: 200,
              body: { id: `BOT_OK_${attemptInScenario}`, timestamp: '2026-12-06T12:00:30+08:00' },
            };
        }
      },
    });

    const clock = new ManualClock(1_765_000_000_000);
    let replyIdx = 0;
    const fakeLlm = new FakeLlmClient(() => {
      replyIdx += 1;
      return {
        text: '',
        toolCalls: [
          {
            id: `call_i_${replyIdx}`,
            name: 'send_messages',
            arguments: { messages: [{ text: `测试回复_${replyIdx}` }] },
          },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
      };
    });

    const config = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'fake',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake', model: 'm1' },
          vision: { provider: 'fake', model: 'm1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['G_ISSUES'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 60,
        mentionQuota: {
          windowMs: 60_000,
          perUser: 20,
          perGroup: 30,
          global: 50,
        },
      },
      humanize: {
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        replyProbabilityWhenMentioned: 0,
        atProbabilityWhenMentioned: 0,
      },
      send: {
        accountPerMinute: 60,
        groupPerMinute: 60,
        pauseOnRateLimitMs: 100,
      },
      qqbot: {
        enabled: true,
        appId: 'FAKE_APP_ISSUES',
        allowSend: true,
        sendMode: 'passive-only',
        maxPassiveRepliesPerMsg: 1,
        allowedMediaRoots: [mediaDir],
      },
    });

    const sessionLogs: Array<{ kind: string; detail: string; data?: Record<string, unknown> }> = [];
    const runtime = await BotRuntime.create({
      config,
      clock,
      llmClient: fakeLlm,
      verbose: true,
      logWriter: () => undefined,
      onSessionLog: (entry) => sessionLogs.push(entry),
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_SECRET_ISSUES',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    try {
      await runtime.start();
      // Confirm qqbot adapter declares messageRecalled = false
      expect(runtime.adapter.capabilities.observableEvents.messageRecalled).toBe(false);

      // Issue 1: maxPassiveRepliesPerMsg=1; attempt 1 consumes remainingUses->0 and gets 50055001;
      // SendScheduler + GroupSession.isSubmittedPlanValid + getActiveBindingPolicyToken allow retry!
      msgBehavior = 'issue1_50055001_then_ok';
      attemptInScenario = 0;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_I1',
        group_openid: 'G_ISSUES',
        timestamp: '2026-12-06T12:00:01+08:00',
        content: '<@FAKE_BOT_OPENID> issue1',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
        author: { member_openid: 'U1', username: 'U1' },
      });
      await waitForCondition(() => attemptInScenario >= 1, 'issue1 attempt 1');
      await advanceUntil(clock, () => attemptInScenario >= 2, 'issue1 retry attempt 2', 50);
      await waitForCondition(
        () =>
          sessionLogs.some(
            (l) =>
              l.kind === 'segment_sent' &&
              l.data?.['messageId'] === redactUserIdForLog('BOT_ISSUE1_OK'),
          ),
        'issue1 persisted',
      );
      expect(server.messagePosts).toHaveLength(2);
      expect(server.messagePosts[0]?.body).toMatchObject({ msg_id: 'MSG_I1', msg_seq: 1 });
      expect(server.messagePosts[1]?.body).toMatchObject({ msg_id: 'MSG_I1', msg_seq: 1 });

      // Issue 2a: 401 refresh retry does NOT count as prior delivery attempt -> subsequent 40054005 is NOT confirmed
      msgBehavior = 'issue2_401_then_40054005';
      attemptInScenario = 0;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_I2A',
        group_openid: 'G_ISSUES',
        timestamp: '2026-12-06T12:00:02+08:00',
        content: '<@FAKE_BOT_OPENID> issue2a',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
        author: { member_openid: 'U1', username: 'U1' },
      });
      await waitForCondition(
        () =>
          attemptInScenario === 2 &&
          sessionLogs.some(
            (l) => l.kind === 'segment_failed' && l.data?.['reason'] === 'invalid_message',
          ),
        'issue2a 401->40054005 rejected as invalid_message',
      );

      // Issue 2b: 401 refresh retry succeeds with new token
      msgBehavior = 'issue2_401_then_ok';
      attemptInScenario = 0;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_I2B',
        group_openid: 'G_ISSUES',
        timestamp: '2026-12-06T12:00:03+08:00',
        content: '<@FAKE_BOT_OPENID> issue2b',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
        author: { member_openid: 'U1', username: 'U1' },
      });
      await waitForCondition(
        () =>
          sessionLogs.some(
            (l) =>
              l.kind === 'segment_sent' &&
              l.data?.['messageId'] === redactUserIdForLog('BOT_ISSUE2_OK'),
          ),
        'issue2b 401 refreshed and sent',
      );

      // Issue 3a & 3b: HTTP 502 and 503 without err_code -> non-retryable 'other' (1 request each)
      for (const [tag, behavior] of [
        ['MSG_I3_502', 'issue3_502'],
        ['MSG_I3_503', 'issue3_503'],
      ] as const) {
        msgBehavior = behavior;
        attemptInScenario = 0;
        const logBefore = sessionLogs.length;
        server.pushDispatch('GROUP_MESSAGE_CREATE', {
          id: tag,
          group_openid: 'G_ISSUES',
          timestamp: '2026-12-06T12:00:04+08:00',
          content: `<@FAKE_BOT_OPENID> ${tag}`,
          mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
          author: { member_openid: 'U1', username: 'U1' },
        });
        await waitForCondition(
          () =>
            sessionLogs
              .slice(logBefore)
              .some((l) => l.kind === 'segment_failed' && l.data?.['reason'] === 'other'),
          `${tag} settled as non-retryable other`,
        );
        expect(attemptInScenario).toBe(1);
      }

      // Issue 3c: HTTP 200 with non-zero err_code 40034006 -> rejected as risk_control (not confirmed!)
      msgBehavior = 'issue3_200_err_40034006';
      attemptInScenario = 0;
      const logBeforeRisk = sessionLogs.length;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_I3_200_RISK',
        group_openid: 'G_ISSUES',
        timestamp: '2026-12-06T12:00:05+08:00',
        content: '<@FAKE_BOT_OPENID> issue3 risk',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
        author: { member_openid: 'U1', username: 'U1' },
      });
      await waitForCondition(
        () =>
          sessionLogs
            .slice(logBeforeRisk)
            .some((l) => l.kind === 'segment_failed' && l.data?.['reason'] === 'risk_control'),
        'HTTP 200 err_code 40034006 rejected as risk_control',
      );
      expect(attemptInScenario).toBe(1);

      // Advance past risk_control global pause (100ms)
      await clock.advanceBy(200);

      // Issue 3d: HTTP 200 with non-zero err_code 304023 -> UnknownOutcomeError('pending_manual_audit'), not retried
      msgBehavior = 'issue3_200_err_304023';
      attemptInScenario = 0;
      const logBeforeAudit = sessionLogs.length;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_I3_200_AUDIT',
        group_openid: 'G_ISSUES',
        timestamp: '2026-12-06T12:00:06+08:00',
        content: '<@FAKE_BOT_OPENID> issue3 audit',
        mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
        author: { member_openid: 'U1', username: 'U1' },
      });
      await waitForCondition(
        () =>
          sessionLogs
            .slice(logBeforeAudit)
            .some(
              (l) => l.kind === 'segment_failed' && l.data?.['reason'] === 'pending_manual_audit',
            ),
        'HTTP 200 err_code 304023 settled as pending_manual_audit',
      );
      expect(attemptInScenario).toBe(1);

      // Issue 4: /files >1MB base64 body succeeds via SendScheduler + QqbotAdapter (within 8MB upload limit)
      msgBehavior = 'ok';
      attemptInScenario = 0;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_I4_MEDIA',
        group_openid: 'G_ISSUES',
        timestamp: '2026-12-06T12:00:07+08:00',
        content: '图片触发凭证',
        author: { member_openid: 'U1', username: 'U1' },
      });
      await waitForCondition(
        () =>
          runtime.adapter.getSendPolicy?.('G_ISSUES', { passiveToken: 'MSG_I4_MEDIA' }).passiveToken
            ?.token === 'MSG_I4_MEDIA',
        'MSG_I4_MEDIA passive token registered',
      );

      const mediaPlan = runtime.sendScheduler.submitPlan({
        groupId: 'G_ISSUES',
        passiveToken: 'MSG_I4_MEDIA',
        segments: [
          {
            message: {
              segments: [{ type: 'image', localPath: bigPngPath }],
            },
          },
        ],
      });
      const mediaResult = await mediaPlan.done;
      expect(mediaResult.status).toBe('confirmed');
      expect(server.filePosts).toHaveLength(1);
      expect(server.filePosts[0]!.rawBodyBytes).toBeGreaterThan(2_500_000);
      expect(server.filePosts[0]?.body?.['srv_send_msg']).toBe(false);
      expect(server.messagePosts.at(-1)?.body).toMatchObject({
        msg_type: 7,
        media: { file_info: 'FILE_INFO_1' },
        msg_id: 'MSG_I4_MEDIA',
        msg_seq: 1,
      });

      // Verify SQLite recorded only the truly confirmed bot messages (BOT_ISSUE1_OK, BOT_ISSUE2_OK)
      const stored = await runtime.store.recentMessages('G_ISSUES', 50, 'qqbot');
      const selfIds = stored.filter((m) => m.isSelf).map((m) => m.messageId);
      expect(selfIds).toEqual(['BOT_ISSUE1_OK', 'BOT_ISSUE2_OK']);
    } finally {
      await runtime.stop();
    }
  });

  it('rejects --group when adapter is qqbot and still defaults run to sim', async () => {
    const tempDir = createTempDir('cli-flags');
    const cfgPath = path.join(tempDir, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: true
  appId: "FAKE_APP_ID"
  secretEnv: QQBOT_SEC_CLI
`,
      'utf8',
    );

    const errs: string[] = [];
    const code = await runBotCommand({
      configPath: cfgPath,
      groupId: 'sim-group-1',
      env: { QQBOT_SEC_CLI: 'sec-cli-123' },
      registerSignals: false,
      errorOut: (l) => errs.push(l),
    });
    expect(code).toBe(1);
    expect(errs.join('\n')).toContain('--group 参数仅适用于 sim 适配器');

    // Missing secretFile must fail BEFORE printing "已启动运行时"
    const missingSecretCfg = path.join(tempDir, 'missing-secret.yaml');
    writeFileSync(
      missingSecretCfg,
      `
adapter: qqbot
store:
  dataDir: ${path.join(tempDir, 'missing-sec-data')}
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: true
  appId: "FAKE_APP_ID"
  secretFile: ${path.join(tempDir, 'nonexistent.secret')}
`,
      'utf8',
    );
    const missingSecretInfos: string[] = [];
    const missingSecretErrs: string[] = [];
    const missingSecCode = await runBotCommand({
      configPath: missingSecretCfg,
      registerSignals: false,
      info: (l) => missingSecretInfos.push(l),
      errorOut: (l) => missingSecretErrs.push(l),
    });
    expect(missingSecCode).toBe(1);
    expect(missingSecretErrs.join('\n')).toContain('无法读取QQ Bot AppSecret文件');
    expect(missingSecretInfos.join('\n')).not.toContain('已启动运行时');

    // --adapter qqbot with qqbot.enabled=false rejects cleanly
    const simWithDisabledQqCfg = path.join(tempDir, 'sim-disabled-qq.yaml');
    writeFileSync(
      simWithDisabledQqCfg,
      `
adapter: sim
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: false
  appId: "FAKE_APP_ID"
  secretEnv: QQBOT_SEC_CLI
`,
      'utf8',
    );
    const disabledErrs: string[] = [];
    expect(
      await runBotCommand({
        configPath: simWithDisabledQqCfg,
        adapterKind: 'qqbot',
        env: { QQBOT_SEC_CLI: 'sec-cli-123' },
        registerSignals: false,
        errorOut: (l) => disabledErrs.push(l),
      }),
    ).toBe(1);
    expect(disabledErrs.join('\n')).toContain('qqbot.enabled');

    const cliStdout: string[] = [];
    const cliStderr: string[] = [];
    const io: CliIo = {
      stdout: (m) => cliStdout.push(m),
      stderr: (m) => cliStderr.push(m),
    };
    // Passing --online to run is rejected
    expect(await runCli(['run', '--online', '-c', cfgPath], io)).toBe(1);
    expect(cliStderr.join('\n')).toContain('--online');
  });

  it('splits single long reply into multiple segments with incrementing msg_seq (enableSplit=true), supports doctor --bot with qqbot, and exits non-zero on fatal gateway close', async () => {
    const tempDir = createTempDir('split-fatal');
    const botDir = path.join(tempDir, 'bot-split');
    mkdirSync(botDir, { recursive: true });
    const secretFile = path.join(botDir, 'qqbot.secret');
    writeFileSync(secretFile, 'FAKE_SPLIT_SECRET_999\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const llmAddr = await startSharedFakeLlmServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    writeFileSync(path.join(botDir, 'persona.md'), '# 小七\n\n## 性格\n\n- 群友\n', 'utf8');
    writeFileSync(path.join(botDir, 'extensions.yaml'), '# empty\n', 'utf8');
    writeFileSync(
      path.join(botDir, 'config.yaml'),
      `
adapter: qqbot
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: http://127.0.0.1:${llmAddr.port}/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: local
      model: m1
    vision:
      provider: local
      model: m1
groups:
  allowlist:
    - "FAKE_SPLIT_GROUP"
persona:
  file: ./persona.md
behavior:
  mentionDebounceMs: 0
  cooldownMs: 0
  stopTimeoutMs: 200
  runtimeStopTimeoutMs: 1000
humanize:
  enableSplit: true
  minSplitChars: 10
  minSegmentChars: 4
  maxSegmentChars: 80
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
  nextDelayBaseMs: 0
  nextDelayPerCharMs: 0
  nextDelayMaxMs: 0
  replyProbabilityWhenMentioned: 0
  atProbabilityWhenMentioned: 0
qqbot:
  enabled: true
  appId: "FAKE_APP_SPLIT"
  secretFile: ./qqbot.secret
  allowSend: true
  sendMode: passive-only
`,
      'utf8',
    );

    // 1. Offline doctor --bot works cleanly via runCli
    const docOut: string[] = [];
    const docErr: string[] = [];
    const docCode = await runCli(['doctor', '--bot', botDir], {
      stdout: (m) => docOut.push(m),
      stderr: (m) => docErr.push(m),
    });
    expect(docCode).toBe(0);
    expect(docErr).toEqual([]);
    expect(docOut.join('\n')).toContain('官方 QQ Bot (qqbot): 通过');
    expect(docOut.join('\n')).toContain('未联网检查');

    // 2. Run with enableSplit=true -> splits single Chinese reply into 2 segments with msg_seq=1,2
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'call_split_1',
          name: 'send_messages',
          arguments: {
            messages: [{ text: '今天天气真的很不错呀！我们晚上一起去吃火锅好不好？' }],
          },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
    }));

    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    const runPromise = runBotCommand({
      botDir,
      clock,
      llmClient: fakeLlm,
      registerSignals: false,
      info: (l) => infoLogs.push(l),
      errorOut: (l) => errorLogs.push(l),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    await waitForCondition(
      () => server.wsClients.length === 1 && server.identifyPayloads.length === 1,
      'ws connected',
    );
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_SPLIT_1',
      group_openid: 'FAKE_SPLIT_GROUP',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 拆段测试',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'U_SPLIT', username: '群友' },
    });

    await waitForCondition(() => server.messagePosts.length >= 2, 'split 2 segments sent');
    expect(server.messagePosts.map((p) => p.body?.['msg_seq'])).toEqual([1, 2]);
    expect(server.messagePosts.map((p) => p.body?.['content'])).toEqual([
      '今天天气真的很不错呀！',
      '我们晚上一起去吃火锅好不好？',
    ]);

    // 3. Fatal gateway close (4014) triggers graceful stop and non-zero exit
    server.wsClients[0]?.close(4014, 'intent unauthorized');
    const exitCode = await runPromise;
    expect(exitCode).toBe(1);
    expect(errorLogs.join('\n')).toContain('不可恢复错误');
  });
});

describe('b41.51 review fixes: verbose privacy, startup order, secret scrubbing, and stop/isolation paths', () => {
  it('1) redacts inbound openid & content by default under --verbose and logging.level=debug (pretty + json), prints startup privacy warning, and reveals full content only with --show-content', async () => {
    expect(redactUserIdForLog('0123456789ABCDEF0123456789ABCDEF')).toBe('0123...CDEF');
    expect(redactUserIdForLog('12345678')).toBe('12***');
    expect(redactUserIdForLog('abcd')).toBe('***');
    expect(truncateTextForLog('一二三四五六七八九十一二三四五六七八九十多余内容', 20).text).toBe(
      '一二三四五六七八九十一二三四五六七八九十...(共24字)',
    );

    const tempDir = createTempDir('verbose-privacy');
    const secretFile = path.join(tempDir, 'qqbot.secret');
    writeFileSync(secretFile, 'FAKE_PRIV_SECRET_12345\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const memberOpenId = 'ABCDEF1234567890ABCDEF1234567890';
    const sensitiveContent = '这是群友完整发言内容包含私人电话13912345678请勿泄漏';
    const unauthOpenId = 'UNAUTH9876543210UNAUTH9876543210';

    const makeCfg = (sub: string, format: 'pretty' | 'json', level: 'info' | 'debug') => {
      const cfgPath = path.join(tempDir, `${sub}.yaml`);
      writeFileSync(
        cfgPath,
        `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: fake-chat
    vision:
      provider: main
      model: fake-vision
store:
  dataDir: ${path.join(tempDir, `data-${sub}`)}
groups:
  allowlist:
    - "FAKE_GROUP_PRIV_1"
logging:
  level: ${level}
  format: ${format}
behavior:
  mentionDebounceMs: 0
  stopTimeoutMs: 500
  runtimeStopTimeoutMs: 2000
humanize:
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
qqbot:
  enabled: true
  appId: "FAKE_APP_PRIV"
  secretFile: ${secretFile}
  readAllMessages: true
`,
        'utf8',
      );
      return cfgPath;
    };

    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'c1',
          name: 'send_messages',
          arguments: { messages: [{ text: '机器人候选回复文本' }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    }));

    // (a) Default --verbose (showContent omitted/false): privacy warning + redacted openid/content + bot candidate reply shown
    const serverA = await startFakeOfficialQqbotServer();
    const clockA = new ManualClock(1_765_000_000_000);
    const infoA: string[] = [];
    const ctrlA = new AbortController();
    const runA = runBotCommand({
      configPath: makeCfg('default-pretty', 'pretty', 'info'),
      verbose: true,
      clock: clockA,
      llmClient: fakeLlm,
      signal: ctrlA.signal,
      registerSignals: false,
      info: (l) => infoA.push(l),
      qqbotTestOptions: { unsafeApiBaseUrlForTests: serverA.apiBaseUrl },
    });

    await waitForCondition(() => infoA.some((l) => l.includes('已启动运行时')), 'runA started');
    serverA.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_PRIV_A',
      group_openid: 'FAKE_GROUP_PRIV_1',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: `<@FAKE_BOT_OPENID> ${sensitiveContent}`,
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: memberOpenId, username: '群友隐私昵称超长测试姓名' },
    });
    serverA.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_PRIV_UNAUTH',
      group_openid: 'FAKE_GROUP_PRIV_1',
      timestamp: '2026-12-06T12:00:02+08:00',
      content: '/usage',
      author: { member_openid: unauthOpenId, username: '普通人' },
    });
    await waitForCondition(
      () =>
        infoA.some((l) => l.includes('capability_unsupported')) &&
        infoA.some((l) => l.includes('拒绝未授权指令')),
      'runA processed inbound & unauth admin',
    );
    ctrlA.abort();
    expect(await runA).toBe(0);

    const logTextA = infoA.join('\n');
    expect(logTextA).toContain('【隐私提醒】');
    expect(logTextA).toContain('verbose=开启(已脱敏)');
    expect(logTextA).toContain('ABCD...7890');
    expect(logTextA).toContain('UNAU...3210');
    expect(logTextA).not.toContain(memberOpenId);
    expect(logTextA).not.toContain(unauthOpenId);
    expect(logTextA).not.toContain(sensitiveContent);
    expect(logTextA).toContain('...(共');
    // Gate decision + bot candidate reply still visible (group_openid abbreviated in verbose tags)
    expect(logTextA).toContain('[verbose][gate][FAKE...IV_1] respond_now');
    expect(logTextA).toContain('想说=["机器人候选回复文本"]');

    // (b) logging.level=debug + logging.format=json WITHOUT --verbose: still obeys redaction in JSON payloads
    const serverB = await startFakeOfficialQqbotServer();
    const clockB = new ManualClock(1_765_000_100_000);
    const infoB: string[] = [];
    const ctrlB = new AbortController();
    const runB = runBotCommand({
      configPath: makeCfg('debug-json', 'json', 'debug'),
      verbose: false,
      clock: clockB,
      llmClient: fakeLlm,
      signal: ctrlB.signal,
      registerSignals: false,
      info: (l) => infoB.push(l),
      qqbotTestOptions: { unsafeApiBaseUrlForTests: serverB.apiBaseUrl },
    });

    await waitForCondition(() => infoB.some((l) => l.includes('已启动运行时')), 'runB started');
    serverB.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_PRIV_B',
      group_openid: 'FAKE_GROUP_PRIV_1',
      timestamp: '2026-12-06T12:01:01+08:00',
      content: sensitiveContent,
      author: { member_openid: memberOpenId, username: '普通人' },
    });
    await waitForCondition(
      () => infoB.some((l) => l.includes('MSG_...IV_B')),
      'runB logged json inbound',
    );
    ctrlB.abort();
    expect(await runB).toBe(0);

    const logTextB = infoB.join('\n');
    expect(logTextB).toContain('【隐私提醒】');
    expect(logTextB).not.toContain(memberOpenId);
    expect(logTextB).not.toContain(sensitiveContent);
    const inboundJsonLine = infoB.find((l) => l.includes('MSG_...IV_B'));
    expect(inboundJsonLine).toBeDefined();
    const parsedInbound = JSON.parse(inboundJsonLine!) as { data?: Record<string, unknown> };
    expect(parsedInbound.data?.['userId']).toBe('ABCD...7890');
    expect(parsedInbound.data?.['redacted']).toBe(true);

    // (c) Explicit --show-content switch: prints high-risk warning + full openid & content
    const serverC = await startFakeOfficialQqbotServer();
    const clockC = new ManualClock(1_765_000_200_000);
    const infoC: string[] = [];
    const ctrlC = new AbortController();
    const runC = runBotCommand({
      configPath: makeCfg('show-content', 'pretty', 'info'),
      verbose: true,
      showContent: true,
      clock: clockC,
      llmClient: fakeLlm,
      signal: ctrlC.signal,
      registerSignals: false,
      info: (l) => infoC.push(l),
      qqbotTestOptions: { unsafeApiBaseUrlForTests: serverC.apiBaseUrl },
    });

    await waitForCondition(() => infoC.some((l) => l.includes('已启动运行时')), 'runC started');
    serverC.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_PRIV_C',
      group_openid: 'FAKE_GROUP_PRIV_1',
      timestamp: '2026-12-06T12:02:01+08:00',
      content: sensitiveContent,
      author: { member_openid: memberOpenId, username: '群友明文' },
    });
    await waitForCondition(
      () => infoC.some((l) => l.includes('MSG_PRIV_C')),
      'runC logged full inbound',
    );
    ctrlC.abort();
    expect(await runC).toBe(0);

    const logTextC = infoC.join('\n');
    expect(logTextC).toContain('【高风险隐私警告】');
    expect(logTextC).toContain('--show-content');
    expect(logTextC).toContain('verbose=开启(含完整正文/openid');
    expect(logTextC).toContain(memberOpenId);
    expect(logTextC).toContain(sensitiveContent);
  });

  it('2 & 4 & 5) orders startup logs after start(), fails fast on HTTP 400 token code 10004, scrubs secretFile value, warns numeric allowlist & deduplicates, and tests read-only zero-send for admin/budget/LLM-error replies', async () => {
    const tempDir = createTempDir('ro-gaps-order');
    const secretValue = 'SECRET_FILE_SCRUB_TEST_99999';
    const secretFile = path.join(tempDir, 'qqbot.secret');
    writeFileSync(secretFile, `${secretValue}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    // (a) HTTP 400 code=10004 token failure: prints 正在启动 before start(), NEVER prints allowSend banner or 已启动运行时, scrubs secretFile, releases lock
    const failDataDir = path.join(tempDir, 'fail-data');
    const failCfg = path.join(tempDir, 'fail.yaml');
    writeFileSync(
      failCfg,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: fake-chat
    vision:
      provider: main
      model: fake-vision
store:
  dataDir: ${failDataDir}
groups:
  allowlist:
    - "FAKE_GROUP_FAIL"
qqbot:
  enabled: true
  appId: "FAKE_APP_FAIL"
  secretFile: ${secretFile}
  allowSend: true
`,
      'utf8',
    );

    const failInfos: string[] = [];
    const failErrs: string[] = [];
    const failCode = await runBotCommand({
      configPath: failCfg,
      registerSignals: false,
      info: (l) => failInfos.push(l),
      errorOut: (l) => failErrs.push(l),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
        fetchFn: () =>
          Promise.resolve(
            new Response(JSON.stringify({ code: 10004, message: `bad secret ${secretValue}` }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
          ),
      },
    });
    expect(failCode).toBe(1);
    expect(failInfos.join('\n')).toContain('正在启动运行时');
    expect(failInfos.join('\n')).not.toContain('已启动运行时');
    expect(failInfos.join('\n')).not.toContain('可发送模式已开启');
    expect(failErrs.join('\n')).toContain('10004');
    expect(failErrs.join('\n')).not.toContain(secretValue);
    expect(existsSync(path.join(failDataDir, `${APP_SLUG}.lock`))).toBe(false);

    // (b) Secret scrubbing when network error throws secretFile value before tokenManager
    const netInfos: string[] = [];
    const netErrLogs: string[] = [];
    const netCtrl = new AbortController();
    let netFetchCalls = 0;
    const netCode = await runBotCommand({
      configPath: failCfg,
      signal: netCtrl.signal,
      registerSignals: false,
      info: (l) => {
        netInfos.push(l);
        if (l.includes('准备连接失败')) {
          netCtrl.abort();
        }
      },
      errorOut: (l) => netErrLogs.push(l),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
        fetchFn: () => {
          netFetchCalls += 1;
          return Promise.reject(new Error(`leak:${secretValue}`));
        },
      },
    });
    expect(netCode).toBe(0);
    expect(netFetchCalls).toBeGreaterThanOrEqual(1);
    expect([...netInfos, ...netErrLogs].join('\n')).toContain('准备连接失败');
    expect([...netInfos, ...netErrLogs].join('\n')).not.toContain(secretValue);

    // (c) Read-only zero-send E2E: numeric allowlist warning + dedup + admin reply + admin invalid error prompt + budget fixed_reply + LLM error
    const server = await startFakeOfficialQqbotServer();
    const roDataDir = path.join(tempDir, 'ro-data');
    const roCfg = path.join(tempDir, 'ro.yaml');
    writeFileSync(
      roCfg,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: fake-chat
      contextWindow: 4096
      maxOutputTokens: 200
    vision:
      provider: main
      model: fake-vision
store:
  dataDir: ${roDataDir}
groups:
  allowlist:
    - "123456789"
    - "123456789"
behavior:
  mentionDebounceMs: 0
  cooldownMs: 0
  stopTimeoutMs: 500
  runtimeStopTimeoutMs: 2000
humanize:
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
budget:
  dailyTokens: 5000
  perGroupDailyTokens: 5000
  reservedForMentionsRatio: 0
  degradeAction: fixed_reply
  fixedDegradeReply: "今日预算已用完，先休息一下。"
  fixedReplyCooldownMs: 1000
admin:
  users:
    - platform: qqbot
      userId: "FAKE_ADMIN_OPENID_RO"
qqbot:
  enabled: true
  appId: "FAKE_APP_RO_GAPS"
  secretFile: ${secretFile}
  allowSend: false
  readAllMessages: true
`,
      'utf8',
    );

    let llmCalls = 0;
    const fakeLlm = new FakeLlmClient(() => {
      llmCalls += 1;
      throw new LlmError({
        category: 'rate_limit',
        provider: 'main',
        message: `upstream 429 echoing ${secretValue}`,
        retryable: false,
        statusCode: 429,
      });
    });

    const clock = new ManualClock(1_765_000_000_000);
    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    const ctrl = new AbortController();

    const runPromise = runBotCommand({
      configPath: roCfg,
      verbose: true,
      clock,
      llmClient: fakeLlm,
      signal: ctrl.signal,
      registerSignals: false,
      info: (l) => infoLogs.push(l),
      errorOut: (l) => errorLogs.push(l),
      qqbotTestOptions: { unsafeApiBaseUrlForTests: server.apiBaseUrl },
    });

    await waitForCondition(() => infoLogs.some((l) => l.includes('已启动运行时')), 'ro started');

    // 1. Admin /usage reply -> blocked by allowSend=false
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ADM_USAGE',
      group_openid: '123456789',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: '/usage',
      author: { member_openid: 'FAKE_ADMIN_OPENID_RO', username: '管理员' },
    });
    // 2. Admin invalid arg error prompt reply -> blocked by allowSend=false
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ADM_ERR',
      group_openid: '123456789',
      timestamp: '2026-12-06T12:00:02+08:00',
      content: '/activity badtier',
      author: { member_openid: 'FAKE_ADMIN_OPENID_RO', username: '管理员' },
    });
    await waitForCondition(
      () =>
        infoLogs.filter((l) => l.includes('[verbose][admin][1234...6789] 回复发送未确认')).length >=
        2,
      'both admin replies attempted & blocked',
    );

    // 3. LLM error turn -> ends turn cleanly without sending
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_LLM_ERR',
      group_openid: '123456789',
      timestamp: '2026-12-06T12:00:03+08:00',
      content: '<@FAKE_BOT_OPENID> 触发模型错误',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_USER_RO_1', username: '群友' },
    });
    await waitForCondition(
      () => llmCalls === 1 && infoLogs.some((l) => l.includes('结局=llm_error')),
      'LLM error handled cleanly',
    );

    // 4. Exhaust daily budget in store then trigger fixed_reply -> blocked by allowSend=false
    const store = await SqliteStore.open({ path: path.join(roDataDir, `${APP_SLUG}.db`) });
    const dayKey = new Date(clock.now() + 480 * 60 * 1000).toISOString().slice(0, 10);
    await store.reserveBudget({
      reservationId: 'exhaust-ro-1',
      dayKey,
      groupKey: 'qqbot:123456789',
      tokens: 5000,
      globalLimit: 5000,
      groupLimit: 5000,
      timestamp: clock.now(),
    });
    await store.settleBudget({
      reservationId: 'exhaust-ro-1',
      actualTokens: 5000,
      timestamp: clock.now(),
    });
    await store.close();

    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BUDGET_FIXED',
      group_openid: '123456789',
      timestamp: '2026-12-06T12:00:04+08:00',
      content: '<@FAKE_BOT_OPENID> 预算耗尽了吗',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_USER_RO_1', username: '群友' },
    });
    await waitForCondition(
      () =>
        infoLogs.some((l) => l.includes('结局=budget_exhausted')) &&
        infoLogs.some((l) => l.includes('今日预算已用完，先休息一下。')),
      'budget fixed reply blocked in readonly',
    );

    ctrl.abort();
    expect(await runPromise).toBe(0);
    expect(errorLogs).toEqual([]);

    const allInfo = infoLogs.join('\n');
    expect(allInfo).toContain('白名单(group_openid)=[1234...6789]');
    expect(allInfo).toContain('白名单群数=1');
    expect(allInfo).toContain('含纯数字 ID');
    expect(allInfo).not.toContain(secretValue);
    // Strict zero send/upload HTTP calls across all scenarios
    expect(server.messagePosts).toHaveLength(0);
    expect(server.filePosts).toHaveLength(0);

    // Zero bot replies stored in DB
    const verifyDb = await SqliteStore.open({ path: path.join(roDataDir, `${APP_SLUG}.db`) });
    try {
      const msgs = await verifyDb.recentMessages('123456789', 50, 'qqbot');
      expect(msgs.some((m) => m.isSelf)).toBe(false);
    } finally {
      await verifyDb.close();
    }
  });

  it('6a & 6b & 6c) unverified stop paths: Ctrl+C before READY never hangs, double SIGINT triggers forceExit(130), and dataDir lock is always released', async () => {
    const tempDir = createTempDir('stop-paths');

    // (a) QqbotAdapter.stop() before READY rejects start() immediately instead of hanging
    const createHangingSocket = (onCreated: () => void): QqbotWebSocketLike => {
      onCreated();
      const listeners = new Map<string, Set<(ev?: unknown) => void>>();
      const ws: QqbotWebSocketLike = {
        readyState: 0,
        binaryType: 'arraybuffer',
        addEventListener(type: string, fn: (...args: never[]) => void) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(fn as (ev?: unknown) => void);
        },
        send() {},
        close(code = 1000, reason = '') {
          (ws as { readyState: number }).readyState = 3;
          for (const fn of listeners.get('close') ?? []) {
            fn({ code, reason, wasClean: true });
          }
        },
      };
      return ws;
    };

    let socketCreated = false;
    const preReadyAdapter = new QqbotAdapter({
      appId: 'FAKE_APP_PRE_READY',
      clientSecretForTests: 'FAKE_SECRET_PRE_READY',
      clock: new ManualClock(1_000_000),
      unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
      allowLoopbackGatewayForTests: true,
      fetchFn: (url) => {
        const urlStr =
          typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        if (urlStr.includes('getAppAccessToken')) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_PRE', expires_in: 3600 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ url: 'ws://127.0.0.1:9999/ws' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
      webSocketFactory: () =>
        createHangingSocket(() => {
          socketCreated = true;
        }),
    });

    const adapterStartPromise = preReadyAdapter.start();
    await waitForCondition(() => socketCreated, 'ws created before READY');
    await preReadyAdapter.stop();
    await expect(adapterStartPromise).rejects.toThrow('停止');

    // (b) runBotCommand AbortSignal before READY exits cleanly (0) and releases dataDir lock
    const dataDirPre = path.join(tempDir, 'pre-ready-data');
    const preCfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'fake' },
          vision: { provider: 'main', model: 'fake' },
        },
      },
      store: { dataDir: dataDirPre },
      groups: { allowlist: ['FAKE_GROUP_PRE'] },
      qqbot: { enabled: true, appId: 'FAKE_APP_PRE_RUN', secretEnv: 'FAKE_PRE_SEC' },
    });

    let wsHoldCount = 0;
    const preCtrl = new AbortController();
    const fakeLlm = new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' }));
    const preInfos: string[] = [];
    const preErrs: string[] = [];

    const preRunPromise = runBotCommand({
      config: preCfg,
      env: { FAKE_PRE_SEC: 'sec-pre-123' },
      signal: preCtrl.signal,
      registerSignals: false,
      llmClient: fakeLlm,
      info: (l) => preInfos.push(l),
      errorOut: (l) => preErrs.push(l),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
        allowLoopbackGatewayForTests: true,
        fetchFn: (url) => {
          const urlStr =
            typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
          if (urlStr.includes('getAppAccessToken')) {
            return Promise.resolve(
              new Response(JSON.stringify({ access_token: 'TK_PRE_2', expires_in: 3600 }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return Promise.resolve(
            new Response(JSON.stringify({ url: 'ws://127.0.0.1:9999/ws' }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        },
        webSocketFactory: () =>
          createHangingSocket(() => {
            wsHoldCount += 1;
          }),
      },
    });

    await waitForCondition(() => wsHoldCount === 1, 'runBotCommand connecting before READY');
    preCtrl.abort();
    const preCode = await preRunPromise;
    expect(preCode).toBe(0);
    expect(preErrs).toEqual([]);
    expect(preInfos.join('\n')).not.toContain('已启动运行时');
    expect(existsSync(path.join(dataDirPre, `${APP_SLUG}.lock`))).toBe(false);

    // Subsequent runBotCommand on same dataDir acquires lock without DataDirLockError
    const server = await startFakeOfficialQqbotServer();
    const ctrlAfter = new AbortController();
    const runAfter = runBotCommand({
      config: preCfg,
      env: { FAKE_PRE_SEC: 'sec-pre-123' },
      signal: ctrlAfter.signal,
      registerSignals: false,
      llmClient: fakeLlm,
      qqbotTestOptions: { unsafeApiBaseUrlForTests: server.apiBaseUrl },
    });
    await waitForCondition(() => server.identifyPayloads.length === 1, 'second run started');
    ctrlAfter.abort();
    expect(await runAfter).toBe(0);
    expect(existsSync(path.join(dataDirPre, `${APP_SLUG}.lock`))).toBe(false);

    // (c) Double SIGINT while stop() is pending invokes forceExit(130)
    const doubleLockDir = path.join(tempDir, 'double-sig-data');
    const doubleCfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'fake' },
          vision: { provider: 'main', model: 'fake' },
        },
      },
      store: { dataDir: doubleLockDir },
      groups: { allowlist: ['FAKE_GROUP_DBL'] },
      behavior: { runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'FAKE_APP_DBL', secretEnv: 'FAKE_DBL_SEC' },
    });

    const slowStopServer = await startFakeOfficialQqbotServer();
    let resolveDelayedClose: (() => void) | null = null;
    const delayedAdapter = new QqbotAdapter({
      appId: 'FAKE_APP_DBL',
      clientSecretForTests: 'sec-dbl',
      unsafeApiBaseUrlForTests: slowStopServer.apiBaseUrl,
      allowedGroups: ['FAKE_GROUP_DBL'],
    });
    const origStop = delayedAdapter.stop.bind(delayedAdapter);
    delayedAdapter.stop = async () => {
      await new Promise<void>((r) => {
        resolveDelayedClose = r;
      });
      await origStop();
    };

    const forceExitCodes: number[] = [];
    const dblErrors: string[] = [];
    const dblInfos: string[] = [];
    const dblClock = new ManualClock(1_765_000_000_000);
    const beforeListeners = process.listeners('SIGINT');

    const dblPromise = runBotCommand({
      config: doubleCfg,
      adapter: delayedAdapter,
      clock: dblClock,
      llmClient: fakeLlm,
      registerSignals: true,
      forceExit: (code) => {
        forceExitCodes.push(code);
        resolveDelayedClose?.();
      },
      info: (l) => dblInfos.push(l),
      errorOut: (l) => dblErrors.push(l),
    });

    await waitForCondition(() => dblInfos.some((l) => l.includes('已启动运行时')), 'dbl started');
    const afterListeners = process.listeners('SIGINT');
    const addedSigint = afterListeners.find((fn) => !beforeListeners.includes(fn));
    expect(addedSigint).toBeDefined();

    // First SIGINT starts graceful stop; immediate duplicate is ignored; SIGINT after >=1s calls forceExit(130)
    addedSigint!('SIGINT');
    addedSigint!('SIGINT');
    expect(forceExitCodes).toEqual([]);
    await dblClock.advanceBy(1_000);
    addedSigint!('SIGINT');

    const dblExit = await dblPromise;
    expect(dblExit).toBe(0);
    expect(forceExitCodes).toEqual([130]);
    expect(dblErrors.join('\n')).toContain('再次收到退出信号 (SIGINT)，强制退出');
    expect(existsSync(path.join(doubleLockDir, `${APP_SLUG}.lock`))).toBe(false);
  });

  it('6d & 6e) prevents late sends after stop() and enforces multi-group credential pool & scheduler isolation', async () => {
    const tempDir = createTempDir('late-send-isolation');
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'fake' },
          vision: { provider: 'main', model: 'fake' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data-iso') },
      groups: { allowlist: ['GROUP_A', 'GROUP_B'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 10,
        stopTimeoutMs: 300,
        runtimeStopTimeoutMs: 500,
      },
      humanize: {
        enableSplit: false,
        firstDelayBaseMs: 500,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 500,
        replyProbabilityWhenMentioned: 0,
        atProbabilityWhenMentioned: 0,
      },
      send: {
        accountPerMinute: 10,
        groupPerMinute: 1,
      },
      qqbot: {
        enabled: true,
        appId: 'FAKE_APP_ISO',
        allowSend: true,
        sendMode: 'passive-only',
        maxPassiveRepliesPerMsg: 1,
        readAllMessages: true,
      },
    });

    const fakeLlm = new FakeLlmClient((req) => ({
      text: '',
      toolCalls: [
        {
          id: `call_${req.messages.length}`,
          name: 'send_messages',
          arguments: { messages: [{ text: '并发分组回复' }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }));

    const runtime = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: fakeLlm,
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_SECRET_ISO',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    await runtime.start();

    // 1. Multi-group PassiveTokenPool isolation: GROUP_A msg_id cannot be used for GROUP_B
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_A_ONLY',
      group_openid: 'GROUP_A',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: '群A消息',
      author: { member_openid: 'USER_A', username: 'A' },
    });
    await waitForCondition(
      () =>
        runtime.adapter.getSendPolicy?.('GROUP_A', { passiveToken: 'MSG_A_ONLY' }).passiveToken
          ?.token === 'MSG_A_ONLY',
      'GROUP_A token registered',
    );
    expect(
      runtime.adapter.getSendPolicy?.('GROUP_B', { passiveToken: 'MSG_A_ONLY' }).passiveToken,
    ).toBeNull();

    // Also verify standalone PassiveTokenPool rejects cross-group consumption
    const pool = new QqbotPassiveTokenPool({ ttlMs: 60_000, maxRepliesPerMsg: 2 });
    pool.registerInboundMessage({
      groupId: 'GROUP_A',
      msgId: 'MSG_POOL_A',
      receivedAt: clock.now(),
    });
    expect(pool.allocateSeqForMessage('GROUP_B', 'MSG_POOL_A', clock.now())).toBeNull();
    expect(pool.allocateSeqForMessage('GROUP_A', 'MSG_POOL_A', clock.now())?.msgSeq).toBe(1);

    // 2. Group A exhausting groupPerMinute (1/min) & muted does NOT block Group B in SendScheduler or GroupSession
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_B_1',
      group_openid: 'GROUP_B',
      timestamp: '2026-12-06T12:00:02+08:00',
      content: '群B消息',
      author: { member_openid: 'USER_B', username: 'B' },
    });
    await waitForCondition(
      () =>
        runtime.adapter.getSendPolicy?.('GROUP_B', { passiveToken: 'MSG_B_1' }).passiveToken
          ?.token === 'MSG_B_1',
      'GROUP_B token registered',
    );

    // Exhaust GROUP_A quota & mute GROUP_A
    const planA = runtime.sendScheduler.submitPlan({
      groupId: 'GROUP_A',
      passiveToken: 'MSG_A_ONLY',
      segments: [{ message: { segments: [{ type: 'text', text: '给A的一条' }] } }],
    });
    expect((await planA.done).status).toBe('confirmed');
    // Second plan for GROUP_A with exhausted groupPerMinute & waitForQuota=false rejects without affecting GROUP_B
    const planA2 = runtime.sendScheduler.submitPlan({
      groupId: 'GROUP_A',
      passiveToken: 'MSG_A_ONLY',
      waitForQuota: false,
      segments: [{ message: { segments: [{ type: 'text', text: '给A超限' }] } }],
    });
    expect((await planA2.done).status).toBe('rejected');

    // GROUP_B sends immediately with its own passiveToken and its own groupPerMinute slot
    const planB = runtime.sendScheduler.submitPlan({
      groupId: 'GROUP_B',
      passiveToken: 'MSG_B_1',
      waitForQuota: false,
      segments: [{ message: { segments: [{ type: 'text', text: '给B的一条' }] } }],
    });
    expect((await planB.done).status).toBe('confirmed');
    expect(server.messagePosts.filter((p) => p.path.includes('GROUP_A'))).toHaveLength(1);
    expect(server.messagePosts.filter((p) => p.path.includes('GROUP_B'))).toHaveLength(1);

    // 3. Late sends after stop(): trigger mention during typing delay, stop before delay finishes -> zero late sends
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_B_LATE',
      group_openid: 'GROUP_B',
      timestamp: '2026-12-06T12:00:03+08:00',
      content: '<@FAKE_BOT_OPENID> 停止前触发',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'USER_B', username: 'B' },
    });
    await waitForCondition(
      () => runtime.sessionManager.getSession('GROUP_B')?.getState() === 'typing',
      'GROUP_B entered typing delay',
    );

    const postsBeforeStop = server.messagePosts.length;
    await runtime.stop();
    // Advance clock past typing delay (500ms) -> NO late send may happen
    await clock.advanceBy(2_000);
    expect(server.messagePosts).toHaveLength(postsBeforeStop);

    // Direct calls after stop() must reject / cancel cleanly with zero HTTP calls
    await expect(
      runtime.adapter.sendGroupMessage('GROUP_B', {
        passiveToken: 'MSG_B_1',
        segments: [{ type: 'text', text: '迟到发送' }],
      }),
    ).rejects.toBeInstanceOf(RejectedError);

    const latePlan = runtime.sendScheduler.submitPlan({
      groupId: 'GROUP_B',
      passiveToken: 'MSG_B_1',
      segments: [{ message: { segments: [{ type: 'text', text: '调度器迟到发送' }] } }],
    });
    expect((await latePlan.done).status).toBe('cancelled');
    expect(server.messagePosts).toHaveLength(postsBeforeStop);
  });
});

describe('b41.52 review follow-up regressions (Fix W)', () => {
  it('1d) E2E running qqbot survives a single transient 401 on background token refresh and keeps serving', async () => {
    const tempDir = createTempDir('bg-401-survive');
    let tokenCalls = 0;
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'fake-chat' },
          vision: { provider: 'main', model: 'fake-vision' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['G_401'] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      humanize: {
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      qqbot: { enabled: true, appId: 'APP_401', allowSend: false, readAllMessages: true },
    });

    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
      stopReason: 'tool_use',
    }));

    const ctrl = new AbortController();
    const infos: string[] = [];
    const errs: string[] = [];

    const runPromise = runBotCommand({
      config: cfg,
      clock,
      llmClient: fakeLlm,
      signal: ctrl.signal,
      registerSignals: false,
      info: (l) => infos.push(l),
      errorOut: (l) => errs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_BG_401',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
        fetchFn: (url, init) => {
          const urlStr =
            typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
          if (urlStr.includes('getAppAccessToken')) {
            tokenCalls += 1;
            if (tokenCalls === 1) {
              return Promise.resolve(
                new Response(JSON.stringify({ access_token: 'TK_INIT_120', expires_in: 120 }), {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                }),
              );
            }
            if (tokenCalls === 2) {
              return Promise.resolve(
                new Response(JSON.stringify({ code: 0, message: 'transient 401' }), {
                  status: 401,
                  headers: { 'content-type': 'application/json' },
                }),
              );
            }
            return Promise.resolve(
              new Response(JSON.stringify({ access_token: 'TK_REFRESHED_2', expires_in: 7200 }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              }),
            );
          }
          return fetch(url, init);
        },
      },
    });

    await waitForCondition(() => infos.some((l) => l.includes('已启动运行时')), 'started');
    // Trigger background refresh (120s - 50s = 70s) -> single 401 must NOT kill running bot
    await clock.advanceBy(70_000);
    await waitForCondition(() => tokenCalls >= 2, 'background refresh attempted');
    expect(infos.some((l) => l.includes('收到退出信号'))).toBe(false);

    // Advance retry backoff (up to 1.5s) -> refresh recovers cleanly
    await clock.advanceBy(2_000);
    await waitForCondition(() => tokenCalls >= 3, 'background refresh recovered');

    // Bot is still alive and processes a new inbound message
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_AFTER_401',
      group_openid: 'G_401',
      timestamp: '2026-12-06T12:02:00+08:00',
      content: '<@FAKE_BOT_OPENID> 还在吗',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'U_401', username: 'U1' },
    });
    await waitForCondition(() => fakeLlm.requests.length === 1, 'bot still serving after 401');

    ctrl.abort();
    expect(await runPromise).toBe(0);
    expect(errs).toEqual([]);
  });

  it('2a) stop() while start() awaits delayed readFile rejects start() cleanly with zero zombie gateway or tokenManager', async () => {
    const tempDir = createTempDir('zombie-secret');
    const secretFile = path.join(tempDir, 'qqbot.secret');
    writeFileSync(secretFile, 'FAKE_ZOMBIE_SECRET_123\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const parked = Promise.withResolvers<void>();
    readFileDelayGate.targetPath = secretFile;
    readFileDelayGate.onParked = () => parked.resolve();
    activeCleanups.push(() => {
      readFileDelayGate.targetPath = null;
      readFileDelayGate.onParked = null;
      readFileDelayGate.release?.();
      readFileDelayGate.release = null;
    });

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_ZOMBIE',
      secretFile,
      unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
      allowLoopbackGatewayForTests: true,
      fetchFn: () => new Promise<Response>(() => undefined),
    });

    const startResult = adapter.start().then(
      () => 'resolved',
      (err: unknown) => `rejected:${err instanceof Error ? err.message : String(err)}`,
    );

    await parked.promise;
    await adapter.stop();
    readFileDelayGate.release?.();
    readFileDelayGate.release = null;

    const settled = await Promise.race([
      startResult,
      new Promise<string>((resolve) => setTimeout(() => resolve('HUNG_TIMEOUT'), 1_000)),
    ]);

    expect(settled).toContain('rejected:');
    expect(settled).not.toBe('HUNG_TIMEOUT');
    const internals = adapter as unknown as {
      gatewayClient: unknown;
      tokenManager: unknown;
      outboundClient: unknown;
    };
    expect(internals.gatewayClient).toBeNull();
    expect(internals.tokenManager).toBeNull();
    expect(internals.outboundClient).toBeNull();
  });

  it('2b) double stop() and stop() racing with READY settle safely without unhandled rejections or zombie clients', async () => {
    let resolveIdentifyReady: (() => void) | null = null;
    const identifySent = Promise.withResolvers<void>();

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_RACE',
      clientSecretForTests: 'FAKE_SEC_RACE',
      clock: new ManualClock(1_765_000_000_000),
      unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
      allowLoopbackGatewayForTests: true,
      fetchFn: (url) => {
        const u = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        if (u.includes('getAppAccessToken')) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_RACE', expires_in: 3600 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ url: 'ws://127.0.0.1:9999/ws' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      },
      webSocketFactory: () => {
        const listeners = new Map<string, Set<(ev?: unknown) => void>>();
        const emit = (type: string, ev?: unknown) => {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        };
        const ws: QqbotWebSocketLike = {
          readyState: 1,
          binaryType: 'arraybuffer',
          addEventListener(type: string, fn: (...args: never[]) => void) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(fn as (ev?: unknown) => void);
            if (type === 'open') {
              queueMicrotask(() => {
                emit('open', {});
                emit('message', {
                  data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }),
                });
              });
            }
          },
          send(raw: string) {
            const msg = JSON.parse(raw) as { op: number };
            if (msg.op === 2) {
              resolveIdentifyReady = () => {
                emit('message', {
                  data: JSON.stringify({
                    op: 0,
                    s: 1,
                    t: 'READY',
                    d: { session_id: 'S_RACE', user: { id: 'BOT_RACE', username: 'Bot' } },
                  }),
                });
              };
              identifySent.resolve();
            }
          },
          close(code = 1000, reason = '') {
            (ws as { readyState: number }).readyState = 3;
            emit('close', { code, reason, wasClean: true });
          },
        };
        return ws;
      },
    });

    const startOutcome = adapter.start().then(
      () => 'resolved',
      (err: unknown) => `rejected:${err instanceof Error ? err.message : String(err)}`,
    );

    await identifySent.promise;
    // Call stop() twice concurrently AND fire READY right after stop() starts
    const stop1 = adapter.stop();
    const stop2 = adapter.stop();
    (resolveIdentifyReady as (() => void) | null)?.();
    await Promise.all([stop1, stop2]);

    const outcome = await Promise.race([
      startOutcome,
      new Promise<string>((resolve) => setTimeout(() => resolve('HUNG_TIMEOUT'), 1_000)),
    ]);
    expect(outcome).toContain('rejected:');
  });

  it('3) redacts openid and truncates echoed error/diagnostic content in default error logs and verbose llm_error diagnostics unless showContent=true', async () => {
    const tempDir = createTempDir('err-redact');
    const server = await startFakeOfficialQqbotServer();
    const memberOpenId = 'ABCDEF1234567890ABCDEF1234567890';
    const sensitiveText = '这是群友完整隐私发言包含手机号13987654321请勿在默认错误日志泄露';

    // Fake OpenAI server returning 400 with echoed openid + message
    const badLlmAddr = await startSharedFakeLlmServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: `upstream rejected user ${memberOpenId}: ${sensitiveText}`,
          },
        }),
      );
    });

    const makeConfig = (sub: string) =>
      createAppConfigWithDefaults({
        adapter: 'qqbot',
        llm: {
          providers: [
            {
              name: 'main',
              kind: 'openai',
              baseUrl: `http://127.0.0.1:${badLlmAddr.port}/v1`,
              apiKey: 'sk-fake',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'main', model: 'fake-chat' },
            vision: { provider: 'main', model: 'fake-vision' },
          },
        },
        store: { dataDir: path.join(tempDir, sub) },
        groups: { allowlist: ['G_ERR_PRIV'] },
        behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
        qqbot: { enabled: true, appId: 'APP_ERR', allowSend: false, readAllMessages: true },
      });

    // (a) Default info level (verbose=false): queue/event exceptions must NOT leak raw openid or full text
    const defaultLogs: string[] = [];
    const rtDefault = await BotRuntime.create({
      config: makeConfig('d-default'),
      clock: new ManualClock(1_765_000_000_000),
      verbose: false,
      logWriter: (l) => defaultLogs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_ERR_1',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtDefault.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws1 ready');

    // Force an unhandled event dispatch error carrying openid + sensitive text
    rtDefault.sessionManager.handleEvent = () =>
      Promise.reject(new Error(`failed for ${memberOpenId}: ${sensitiveText}`));

    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ERR_1',
      group_openid: 'G_ERR_PRIV',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: sensitiveText,
      author: { member_openid: memberOpenId, username: '隐私用户' },
    });
    await waitForCondition(
      () => defaultLogs.some((l) => l.includes('事件处理异常')),
      'default error logged',
    );
    await rtDefault.stop();

    const defaultText = defaultLogs.join('\n');
    expect(defaultText).toContain('事件处理异常');
    expect(defaultText).not.toContain(memberOpenId);
    expect(defaultText).not.toContain(sensitiveText);

    // (b) Default info level when session.enqueue catches an unexpected error (e.g. store error with echoed content)
    const queueLogs: string[] = [];
    const rtQueue = await BotRuntime.create({
      config: makeConfig('d-queue'),
      clock: new ManualClock(1_765_000_000_000),
      verbose: false,
      logWriter: (l) => queueLogs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_ERR_2',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtQueue.start();
    const sess = rtQueue.sessionManager.getOrCreateSession('G_ERR_PRIV')!;
    const origGetMsg = rtQueue.store.getMessage.bind(rtQueue.store);
    rtQueue.store.getMessage = () =>
      Promise.reject(new Error(`db boom ${memberOpenId}: ${sensitiveText}`));
    await sess.handleEvent({
      type: 'message.created',
      message: {
        platform: 'qqbot',
        groupId: 'G_ERR_PRIV',
        messageId: 'MSG_Q_ERR',
        sender: { userId: memberOpenId, nickname: 'U' },
        timestamp: 1_765_000_000_000,
        segments: [{ type: 'text', text: sensitiveText }],
        isSelf: false,
      },
    });
    await sess.flushQueue();
    rtQueue.store.getMessage = origGetMsg;

    // Also trigger session.ts Unhandled queue error at default info level
    (rtQueue.adapter as QqbotAdapter).getPassiveTokenPool().registerInboundMessage({
      groupId: 'G_ERR_PRIV',
      msgId: 'MSG_Q_ERR_2',
      receivedAt: 1_765_000_000_001,
    });
    const origGetTracker = rtQueue.speakGate.getActivityTracker.bind(rtQueue.speakGate);
    rtQueue.speakGate.getActivityTracker = () => {
      throw new Error(`queue boom ${memberOpenId}: ${sensitiveText}`);
    };
    await sess.handleEvent({
      type: 'message.created',
      message: {
        platform: 'qqbot',
        groupId: 'G_ERR_PRIV',
        messageId: 'MSG_Q_ERR_2',
        sender: { userId: memberOpenId, nickname: 'U' },
        timestamp: 1_765_000_000_001,
        segments: [{ type: 'text', text: sensitiveText }],
        isSelf: false,
      },
    });
    await sess.flushQueue();
    rtQueue.speakGate.getActivityTracker = origGetTracker;

    await rtQueue.stop();
    const queueText = queueLogs.join('\n');
    expect(queueText).toContain('Store.getMessage failed');
    expect(queueText).toContain('Unhandled queue error');
    expect(queueText).not.toContain(memberOpenId);
    expect(queueText).not.toContain(sensitiveText);

    // (c) Verbose (without showContent): upstream 400 echoing openid + sensitiveText in diagnostic must be redacted/truncated
    const verboseLogs: string[] = [];
    const rtVerbose = await BotRuntime.create({
      config: makeConfig('d-verbose'),
      clock: new ManualClock(1_765_000_000_000),
      verbose: true,
      logWriter: (l) => verboseLogs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_ERR_3',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtVerbose.start();
    await waitForCondition(() => server.wsClients.length >= 3, 'ws3 ready');
    server.wsClients.at(-1)?.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_LLM_ECHO',
          group_openid: 'G_ERR_PRIV',
          timestamp: '2026-12-06T12:00:02+08:00',
          content: `<@FAKE_BOT_OPENID> ${sensitiveText}`,
          mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
          author: { member_openid: memberOpenId, username: '隐私用户' },
        },
      }),
    );
    await waitForCondition(
      () => verboseLogs.some((l) => l.includes('结局=llm_error')),
      'verbose llm_error logged',
    );
    await rtVerbose.stop();

    const verboseText = verboseLogs.join('\n');
    expect(verboseText).toContain('结局=llm_error');
    expect(verboseText).not.toContain(memberOpenId);
    expect(verboseText).not.toContain(sensitiveText);

    // (d) Explicit verbose=true + showContent=true reveals full diagnostic when requested
    const showLogs: string[] = [];
    const rtShow = await BotRuntime.create({
      config: makeConfig('d-show'),
      clock: new ManualClock(1_765_000_000_000),
      verbose: true,
      showContent: true,
      logWriter: (l) => showLogs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_ERR_4',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtShow.start();
    await waitForCondition(() => server.wsClients.length >= 4, 'ws4 ready');
    server.wsClients.at(-1)?.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_LLM_ECHO_SHOW',
          group_openid: 'G_ERR_PRIV',
          timestamp: '2026-12-06T12:00:03+08:00',
          content: `<@FAKE_BOT_OPENID> ${sensitiveText}`,
          mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
          author: { member_openid: memberOpenId, username: '隐私用户' },
        },
      }),
    );
    await waitForCondition(
      () => showLogs.some((l) => l.includes('结局=llm_error')),
      'showContent llm_error logged',
    );
    await rtShow.stop();
    expect(showLogs.join('\n')).toContain(memberOpenId);
    expect(showLogs.join('\n')).toContain(sensitiveText);
  });

  it('4) enforces showContent requires verbose=true in BotRuntime.create/runBotCommand/runSimLlm and scrubs secretFile from adapter errors', async () => {
    const tempDir = createTempDir('show-content-guard');
    const secretValue = 'RUN_ADAPTER_ERR_SECRET_555';
    const secretFile = path.join(tempDir, 'qq.secret');
    writeFileSync(secretFile, `${secretValue}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const cfg = createAppConfigWithDefaults({
      adapter: 'sim',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'd1') },
      groups: { allowlist: ['sim-group-1'] },
      qqbot: { enabled: true, appId: 'APP_S', secretFile },
    });

    await expect(
      BotRuntime.create({
        config: cfg,
        showContent: true,
      }),
    ).rejects.toThrow('verbose');

    await expect(
      BotRuntime.create({
        config: cfg,
        verbose: false,
        showContent: true,
      }),
    ).rejects.toThrow('verbose');

    const runErrs: string[] = [];
    expect(
      await runBotCommand({
        config: cfg,
        showContent: true,
        registerSignals: false,
        errorOut: (l) => runErrs.push(l),
      }),
    ).toBe(1);
    expect(runErrs.join('\n')).toContain('verbose');

    const simErrs: string[] = [];
    expect(
      await runSimLlm({
        config: cfg,
        showContent: true,
        registerSignals: false,
        errorOut: (l) => simErrs.push(l),
      }),
    ).toBe(1);
    expect(simErrs.join('\n')).toContain('verbose');

    // run.ts scrubs secretFile value when adapter.start() throws an error echoing the secret directly
    const leakAdapter = {
      platform: 'qqbot' as const,
      selfUserId: 'BOT_LEAK',
      capabilities: {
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
          groupSendabilityChanged: false,
        },
      },
      start: () => Promise.reject(new Error(`adapter start failed echoing ${secretValue}`)),
      stop: () => Promise.resolve(),
      onEvent: () => () => undefined,
      onMessage: () => () => undefined,
      sendGroupMessage: () => Promise.reject(new Error('disabled')),
    };
    const leakErrs: string[] = [];
    const leakCode = await runBotCommand({
      config: { ...cfg, adapter: 'qqbot', groups: { allowlist: ['FAKE_G_LEAK'] } },
      adapter: leakAdapter,
      registerSignals: false,
      info: () => undefined,
      errorOut: (l) => leakErrs.push(l),
    });
    expect(leakCode).toBe(1);
    expect(leakErrs.join('\n')).toContain('运行异常');
    expect(leakErrs.join('\n')).not.toContain(secretValue);
  });
});

describe('b41.53 review hardening (X)', () => {
  it.each([
    { label: '32-char uppercase hex', id: '0123456789ABCDEF0123456789ABCDEF' },
    { label: '16-char lowercase hex', id: '0123456789abcdef' },
    { label: '8-char lowercase hex (schema floor)', id: 'deadbeef' },
    { label: '8-char uppercase hex (schema floor)', id: '0123ABCD' },
    { label: 'base64url with - and _ + digits', id: 'abc-DEF_1234567890abcdef12345' },
    { label: 'base64url with - and _ without digits', id: 'abc-DEF_ghijKLMNopqrSTUV' },
    { label: '8-char base64url with - and _ (schema floor)', id: 'a1_b2-c3' },
    { label: '8-char mixed-case with _ (schema floor)', id: 'AbCd_EfG' },
    { label: '128-char schema ceiling base64url', id: `aB3_dE6-${'xY9_zW2-'.repeat(15)}` },
    { label: 'over-128-char token', id: `tok_1234-ABCD_${'a1b2c3d4e5f6'.repeat(10)}` },
  ])(
    '1a) redacts openid shape "$label" leaving nothing readable beyond first 4 and last 4 chars (including after truncation)',
    ({ id }) => {
      const redactedInline = redactOpenIdsInText(`user ${id} failed`);
      expect(redactedInline).not.toContain(id);
      expect(redactedInline).toContain(redactUserIdForLog(id));

      const redactedMention = redactOpenIdsInText(`ping <@${id}> here`);
      expect(redactedMention).not.toContain(id);
      expect(redactedMention).toContain(`<@${redactUserIdForLog(id)}>`);

      for (const input of [
        `${id} very long trailing message body that forces truncation`,
        `Error: ${id} very long trailing message body that forces truncation`,
      ]) {
        const out = redactErrorTextForLog(input, false);
        expect(out).not.toContain(id);
        if (id.length >= 9) {
          // Nothing from middle [4 .. -4] may remain readable, nor any prefix > 4 chars.
          expect(out).not.toContain(id.slice(0, 5));
          expect(out).not.toContain(id.slice(-5));
          const middle = id.slice(4, -4);
          if (middle.length >= 4) {
            expect(out).not.toContain(middle.slice(0, 4));
          }
        } else {
          expect(out).not.toContain(id.slice(0, 3));
        }
      }
    },
  );

  it.each([
    'unauthorized connection error',
    'forbidden unexpected exception',
    'configuration failed with bad message',
    'hello world qqbot token error 401',
    'short ids a1b2c3 ab-cd_1 1234567 should stay',
    'read-only non-empty end-to-end access_token group_openid invalid_message',
    'Content-Type X-Request-Id GroupSession QqbotHttpError BotRuntime',
    'error code=50055001 at 2026-12-07T12:00:00+08:00',
  ])(
    '1b) leaves ordinary English words, short tokens, headers, and codes untouched: %s',
    (text) => {
      expect(redactOpenIdsInText(text)).toBe(text);
    },
  );

  it('1c) redactOpenIdsInText and redactErrorTextForLog run in linear time on large adversarial inputs', () => {
    const inputs = ['a'.repeat(50_000), 'a-b_'.repeat(12_500), `<@${'a-b_'.repeat(12_500)}`];
    const start = performance.now();
    for (const s of inputs) {
      redactOpenIdsInText(s);
      redactErrorTextForLog(s, false);
    }
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('2) stop() in readyPromise window rejects start() via early rejectPendingStart even when gateway fetch hangs and ignores AbortSignal', async () => {
    const gatewayFetchStarted = Promise.withResolvers<void>();
    const clock = new ManualClock(1_765_000_000_000);

    const adapter = new QqbotAdapter({
      appId: 'FAKE_APP_EARLY_REJECT',
      clientSecretForTests: 'FAKE_SEC_EARLY_REJECT',
      clock,
      stopTimeoutMs: 50,
      httpTimeoutMs: 60_000,
      unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
      allowLoopbackGatewayForTests: true,
      fetchFn: (url) => {
        const u = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
        if (u.includes('getAppAccessToken')) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'TK_HANG_GW', expires_in: 3600 }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
          );
        }
        gatewayFetchStarted.resolve();
        // Deliberately ignore AbortSignal so gatewayClient.waitForCompletion() never settles on stop()
        return new Promise<Response>(() => undefined);
      },
    });

    const startOutcome = adapter.start().then(
      () => 'resolved',
      (err: unknown) => `rejected:${err instanceof Error ? err.message : String(err)}`,
    );

    await gatewayFetchStarted.promise;
    const stopPromise = adapter.stop();
    await clock.advanceBy(50);
    await stopPromise;

    const outcome = await Promise.race([
      startOutcome,
      new Promise<string>((resolve) => setTimeout(() => resolve('HUNG_TIMEOUT'), 1_000)),
    ]);
    expect(outcome).toContain('rejected:');
    expect(outcome).not.toBe('HUNG_TIMEOUT');
  });

  it('4a) onSessionLog and onResponderLog redact openids and truncate error/diagnostic details unless showContent=true', async () => {
    const tempDir = createTempDir('hook-redact');
    const server = await startFakeOfficialQqbotServer();
    const openId = 'abc-DEF_1234567890abcdef12345';
    const sensitiveBody = '这是群聊隐私正文内容不应该出现在未开启showContent的日志钩子里';

    const badAddr = await startSharedFakeLlmServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `upstream rejected ${openId}: ${sensitiveBody}` },
        }),
      );
    });

    const makeCfg = (sub: string) =>
      createAppConfigWithDefaults({
        adapter: 'qqbot',
        llm: {
          providers: [
            {
              name: 'main',
              kind: 'openai',
              baseUrl: `http://127.0.0.1:${badAddr.port}/v1`,
              apiKey: 'sk-fake',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'main', model: 'fake-chat' },
            vision: { provider: 'main', model: 'fake-vision' },
          },
        },
        store: { dataDir: path.join(tempDir, sub) },
        groups: { allowlist: ['G_HOOK_PRIV'] },
        behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
        qqbot: { enabled: true, appId: 'APP_HOOK', allowSend: false, readAllMessages: true },
      });

    const sessionHooks: SessionLogEntry[] = [];
    const responderHooks: ResponderTurnRecord[] = [];
    const rt = await BotRuntime.create({
      config: makeCfg('default'),
      clock: new ManualClock(1_765_000_000_000),
      verbose: false,
      logWriter: () => undefined,
      onSessionLog: (entry) => sessionHooks.push(entry),
      onResponderLog: (entry) => responderHooks.push(entry),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_HOOK_1',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_HOOK_1',
      group_openid: 'G_HOOK_PRIV',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: `<@FAKE_BOT_OPENID> ${sensitiveBody}`,
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: openId, username: 'U' },
    });
    await waitForCondition(
      () => sessionHooks.some((e) => e.kind === 'responder_result'),
      'responder hook logged',
    );
    await rt.stop();

    expect(responderHooks.length).toBeGreaterThanOrEqual(1);
    const responderDiag = responderHooks[0]?.diagnostic ?? '';
    expect(responderDiag).toMatch(/\.\.\.\(共\d+字\)$/);
    expect(responderDiag).not.toContain(openId);
    expect(responderDiag).not.toContain(sensitiveBody);

    const rawSessionDiag = sessionHooks.find((e) => e.kind === 'responder_result')?.data?.[
      'diagnostic'
    ];
    const sessionDiag = typeof rawSessionDiag === 'string' ? rawSessionDiag : '';
    expect(sessionDiag).toMatch(/\.\.\.\(共\d+字\)$/);
    expect(sessionDiag).not.toContain(openId);
    expect(sessionDiag).not.toContain(sensitiveBody);

    // With verbose=true + showContent=true, hooks receive full diagnostic
    const showResponderHooks: ResponderTurnRecord[] = [];
    const showSessionHooks: SessionLogEntry[] = [];
    const rtShow = await BotRuntime.create({
      config: makeCfg('show'),
      clock: new ManualClock(1_765_000_000_000),
      verbose: true,
      showContent: true,
      logWriter: () => undefined,
      onSessionLog: (entry) => showSessionHooks.push(entry),
      onResponderLog: (entry) => showResponderHooks.push(entry),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_HOOK_2',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtShow.start();
    await waitForCondition(() => server.wsClients.length >= 2, 'ws2 ready');
    server.wsClients.at(-1)?.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_HOOK_2',
          group_openid: 'G_HOOK_PRIV',
          timestamp: '2026-12-06T12:00:02+08:00',
          content: `<@FAKE_BOT_OPENID> ${sensitiveBody}`,
          mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
          author: { member_openid: openId, username: 'U' },
        },
      }),
    );
    await waitForCondition(
      () => showSessionHooks.some((e) => e.kind === 'responder_result'),
      'show responder hook logged',
    );
    await rtShow.stop();
    expect(showResponderHooks[0]?.diagnostic).toContain(openId);
    const rawShowSessionDiag = showSessionHooks.find((e) => e.kind === 'responder_result')?.data?.[
      'diagnostic'
    ];
    expect(typeof rawShowSessionDiag === 'string' ? rawShowSessionDiag : '').toContain(openId);
  });

  it('4b-1) runBotCommand error outputs pass through redactErrorTextForLog', async () => {
    const tempDir = createTempDir('run-redact');
    const openId = 'abc-DEF_1234567890abcdef12345';
    const sensitiveBody =
      '这是一段超长敏感群聊原文内容不应该被run或adapter错误日志完整回显到控制台里'.repeat(2);

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['G_RUN_REDACT'] },
      qqbot: { enabled: true, appId: 'APP_RUN_R', allowSend: false },
    });

    const failingAdapter = {
      platform: 'qqbot' as const,
      selfUserId: 'BOT_R',
      capabilities: {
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
          groupSendabilityChanged: false,
        },
      },
      start: () => Promise.reject(new Error(`start boom ${openId}: ${sensitiveBody}`)),
      stop: () => Promise.resolve(),
      onEvent: () => () => undefined,
      onMessage: () => () => undefined,
      sendGroupMessage: () => Promise.reject(new Error('disabled')),
    };

    const runErrs: string[] = [];
    const code = await runBotCommand({
      config: cfg,
      adapter: failingAdapter,
      registerSignals: false,
      info: () => undefined,
      errorOut: (l) => runErrs.push(l),
    });
    expect(code).toBe(1);
    const runErrText = runErrs.join('\n');
    expect(runErrText).toContain('运行异常');
    expect(runErrText).not.toContain(openId);
    expect(runErrText).not.toContain(sensitiveBody);
  });

  it('4b-2) QqbotAdapter listener error outputs pass through redactErrorTextForLog', async () => {
    const openId = 'abc-DEF_1234567890abcdef12345';
    const sensitiveBody =
      '这是一段超长敏感群聊原文内容不应该被run或adapter错误日志完整回显到控制台里'.repeat(2);

    const server = await startFakeOfficialQqbotServer();
    const adapterErrs: string[] = [];
    const adapter = new QqbotAdapter({
      appId: 'APP_ADP_R',
      clientSecretForTests: 'SEC_ADP_R',
      clock: new ManualClock(1_765_000_000_000),
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      errorOut: (l) => adapterErrs.push(l),
    });
    adapter.onEvent(() => {
      throw new Error(`listener boom ${openId}: ${sensitiveBody}`);
    });
    await adapter.start();
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ADP_ERR_1',
      group_openid: 'G_RUN_REDACT',
      timestamp: '2026-12-06T12:00:01+08:00',
      content: 'hi',
      author: { member_openid: openId, username: 'U' },
    });
    await waitForCondition(
      () => adapterErrs.some((l) => l.includes('事件处理异常')),
      'adapter listener error logged',
    );
    await adapter.stop();

    const adapterErrText = adapterErrs.join('\n');
    expect(adapterErrText).toContain('事件处理异常');
    expect(adapterErrText).not.toContain(openId);
    expect(adapterErrText).not.toContain(sensitiveBody);
  });
});

describe('b41.55: READY.user.username identity injection and is_you rendering', () => {
  it('propagates READY.user.username from fake gateway through QqbotAdapter -> BotRuntime -> LLM system & chat_log while persona name stays unchanged', async () => {
    const tempDir = createTempDir('ready-username');
    const server = await startFakeOfficialQqbotServer({
      readyUsername: 'FAKE_BOT_DISPLAY_X',
    });
    const clock = new ManualClock(1_765_000_000_000);
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'call_ready_name',
          name: 'send_messages',
          arguments: { messages: [{ text: '我在呢，叫我干嘛' }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
    }));

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_READY_1'] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'APP_READY', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: fakeLlm,
      logWriter: () => undefined,
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_READY_1',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws connected');

    expect(rt.persona.name).toBe(DEFAULT_PERSONA.name);
    expect(rt.adapter.selfDisplayName).toBe('FAKE_BOT_DISPLAY_X');

    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_MENTION_DISPLAY_1',
      group_openid: 'FAKE_GROUP_READY_1',
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 出来冒泡',
      mentions: [
        {
          id: 'FAKE_BOT_OPENID',
          is_you: true,
          username: 'FAKE_BOT_DISPLAY_X',
        },
      ],
      author: { member_openid: 'FAKE_MEMBER_1', username: '群友甲' },
    });

    await waitForCondition(() => fakeLlm.requests.length === 1, 'llm invoked');
    await rt.stop();

    const req = fakeLlm.requests[0]!;
    expect(req.system).toContain(DEFAULT_PERSONA.name);
    expect(req.system).toContain('FAKE_BOT_DISPLAY_X');
    expect(req.system).toContain('@FAKE_BOT_DISPLAY_X');

    const userContent = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
    expect(userContent).toContain('FAKE_BOT_DISPLAY_X');
    expect(userContent).toContain('@FAKE_BOT_DISPLAY_X(你)');
  });
});

describe('b41.56: --verbose msg_id/nickname/group_openid redaction and allowlist-miss rate limit', () => {
  const SYNTHETIC_ROBOT_MSG_ID =
    'ROBOT1.0_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789.Base64-Url_Part!Seg2_MoreChars-Here_Tail9876';
  const SYNTHETIC_UNICODE_NICK = 'A²星★测试超长昵称';
  const SYNTHETIC_GROUP_OPENID = 'FAKE_GROUP_OPENID_SYNTH_001';
  const SYNTHETIC_FOREIGN_GROUP = 'FAKE_FOREIGN_GROUP_SYNTH_099';
  const SYNTHETIC_MEMBER_OPENID = 'FAKE_MEMBER_SYNTH_ABCDEF123456';

  it('1) redactOpenIdsInText abbreviates ROBOT1.0_ passive msg_id shape to first 4 and last 4 chars', () => {
    const out = redactOpenIdsInText(`failed on msg=${SYNTHETIC_ROBOT_MSG_ID} in turn`);
    expect(out).not.toContain(SYNTHETIC_ROBOT_MSG_ID);
    expect(out).toContain('ROBO...9876');
  });

  it.each([
    { raw: 'A²星★测试超长昵称', expected: 'A²...' },
    { raw: '😀👍表情测试', expected: '😀👍...' },
    { raw: '群友昵称很长', expected: '群友...' },
    { raw: '甲乙', expected: '甲...' },
    { raw: '单', expected: '***' },
    { raw: '   ', expected: '***' },
  ])('1b) redactNicknameForLog keeps at most 2 code points + ellipsis: %s', ({ raw, expected }) => {
    expect(redactNicknameForLog(raw)).toBe(expected);
  });

  it('2) --verbose abbreviates msg_id, group_openid in all tags, and nickname to at most 2 code points while keeping startup allowlist full', async () => {
    const tempDir = createTempDir('b41-56-verbose');
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const infos: string[] = [];
    const ctrl = new AbortController();

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [SYNTHETIC_GROUP_OPENID] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      humanize: { firstDelayBaseMs: 0, firstDelayPerCharMs: 0, firstDelayMaxMs: 0 },
      qqbot: { enabled: true, appId: 'APP_56_V', allowSend: false, readAllMessages: true },
    });

    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'c_56',
          name: 'send_messages',
          arguments: { messages: [{ text: '合成测试候选回复' }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    }));

    const runPromise = runBotCommand({
      config: cfg,
      verbose: true,
      clock,
      llmClient: fakeLlm,
      signal: ctrl.signal,
      registerSignals: false,
      info: (l) => infos.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_56_V',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    await waitForCondition(() => infos.some((l) => l.includes('已启动运行时')), 'started');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: SYNTHETIC_ROBOT_MSG_ID,
      group_openid: SYNTHETIC_GROUP_OPENID,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 合成消息正文用于验证截断长度',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: SYNTHETIC_MEMBER_OPENID, username: SYNTHETIC_UNICODE_NICK },
    });
    await waitForCondition(
      () => infos.some((l) => l.includes('capability_unsupported')),
      'verbose flow done',
    );
    ctrl.abort();
    expect(await runPromise).toBe(0);

    // Startup lines must also abbreviate group_openid unless --show-content is enabled (b41.80)
    const startupLines = infos.filter((l) => l.startsWith('[run]'));
    const startupText = startupLines.join('\n');
    expect(startupText).toContain('FAKE..._001');
    expect(startupText).not.toContain(SYNTHETIC_GROUP_OPENID);

    // Every [verbose] line must abbreviate group_openid, msg_id, member_openid, and nickname
    const verboseLines = infos.filter((l) => l.includes('[verbose]'));
    expect(verboseLines.length).toBeGreaterThanOrEqual(4);
    const verboseText = verboseLines.join('\n');
    expect(verboseText).not.toContain(SYNTHETIC_GROUP_OPENID);
    expect(verboseText).not.toContain(SYNTHETIC_ROBOT_MSG_ID);
    expect(verboseText).not.toContain(SYNTHETIC_MEMBER_OPENID);
    expect(verboseText).not.toContain(SYNTHETIC_UNICODE_NICK);
    expect(verboseText).toContain('FAKE..._001');
    expect(verboseText).toContain('ROBO...9876');
    expect(verboseText).toContain('FAKE...3456');
    expect(verboseText).toContain('A²...');
  });

  it('3) --verbose with logging.format=json redacts msg_id, nickname, and group_openid in JSON payloads unless showContent=true', async () => {
    const tempDir = createTempDir('b41-56-json');
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [SYNTHETIC_GROUP_OPENID] },
      logging: { level: 'debug', format: 'json' },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'APP_56_J', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      showInboundSequence: true,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_56_J',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: SYNTHETIC_ROBOT_MSG_ID,
      group_openid: SYNTHETIC_GROUP_OPENID,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '普通入站内容',
      author: { member_openid: SYNTHETIC_MEMBER_OPENID, username: SYNTHETIC_UNICODE_NICK },
    });
    await waitForCondition(
      () => logs.some((l) => l.includes('qqbot_inbound')),
      'json inbound logged',
    );
    await rt.stop();

    const joined = logs.join('\n');
    expect(joined).not.toContain(SYNTHETIC_GROUP_OPENID);
    expect(joined).not.toContain(SYNTHETIC_ROBOT_MSG_ID);
    expect(joined).not.toContain(SYNTHETIC_UNICODE_NICK);
    const inboundLine = logs.find((l) => l.includes('qqbot_inbound'))!;
    const parsed = JSON.parse(inboundLine) as { groupId?: string; data?: Record<string, unknown> };
    expect(parsed.groupId).toBe('FAKE..._001');
    expect(parsed.data?.['messageId']).toBe('ROBO...9876');
    expect(parsed.data?.['sender']).toBe('A²...');
    expect(parsed.data?.['redacted']).toBe(true);
  });

  it('4) --verbose --show-content shows full msg_id, nickname, and group_openid', async () => {
    const tempDir = createTempDir('b41-56-show');
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [SYNTHETIC_GROUP_OPENID] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'APP_56_S', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      showContent: true,
      showInboundSequence: true,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_56_S',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: SYNTHETIC_ROBOT_MSG_ID,
      group_openid: SYNTHETIC_GROUP_OPENID,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '完整正文测试',
      author: { member_openid: SYNTHETIC_MEMBER_OPENID, username: SYNTHETIC_UNICODE_NICK },
    });
    await waitForCondition(() => logs.some((l) => l.includes('[verbose][inbound]')), 'show logged');
    await rt.stop();

    const text = logs.join('\n');
    expect(text).toContain(SYNTHETIC_GROUP_OPENID);
    expect(text).toContain(SYNTHETIC_ROBOT_MSG_ID);
    expect(text).toContain(SYNTHETIC_UNICODE_NICK);
    expect(text).toContain(SYNTHETIC_MEMBER_OPENID);
  });

  it('5) allowlist-miss notice redacts foreign group_openid and rate-limits to once per 10 minutes per group while doctor keeps allowlist full', async () => {
    const tempDir = createTempDir('b41-56-allowlist');
    const server = await startFakeOfficialQqbotServer({ heartbeatIntervalMs: 3_600_000 });
    const clock = new ManualClock(1_765_000_000_000);
    const logs: string[] = [];

    const dataDir = path.join(tempDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const cfgPath = path.join(tempDir, 'cfg.yaml');
    const secretFile = path.join(tempDir, 'qq.secret');
    writeFileSync(secretFile, 'SEC_56_ALLOWLIST\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }
    writeFileSync(
      cfgPath,
      `
adapter: qqbot
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: ${server.apiBaseUrl}/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "${SYNTHETIC_GROUP_OPENID}"
behavior:
  mentionDebounceMs: 0
  stopTimeoutMs: 200
  runtimeStopTimeoutMs: 500
qqbot:
  enabled: true
  appId: "APP_56_AL"
  secretFile: ${secretFile}
  readAllMessages: true
`,
      'utf8',
    );

    const docOut: string[] = [];
    const docCode = await runCli(['doctor', '-c', cfgPath], {
      stdout: (l) => docOut.push(l),
      stderr: () => undefined,
    });
    expect(docCode).toBe(0);
    expect(docOut.join('\n')).toContain(SYNTHETIC_GROUP_OPENID);

    const { config } = loadConfig({ configPath: cfgPath });
    const rt = await BotRuntime.create({
      config,
      clock,
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_56_ALLOWLIST',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');

    const pushForeign = (id: string) =>
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id,
        group_openid: SYNTHETIC_FOREIGN_GROUP,
        timestamp: '2026-12-07T12:00:01+08:00',
        content: 'hello from outside',
        author: { member_openid: 'FAKE_OUT_U1', username: '路人' },
      });

    // t=0: first foreign group event emits redacted allowlist notice
    pushForeign('MSG_OUT_1');
    await waitForCondition(
      () => logs.some((l) => l.includes('[runtime][allowlist]')),
      'first notice',
    );

    // t=+5m: second event within 10 minutes is suppressed
    await clock.advanceBy(5 * 60_000);
    pushForeign('MSG_OUT_2');
    await new Promise<void>((r) => setTimeout(r, 30));
    await rt.flushEvents();
    expect(logs.filter((l) => l.includes('[runtime][allowlist]'))).toHaveLength(1);

    // t=+10m (total 15m >= 10m cooldown): emits second redacted notice
    await clock.advanceBy(10 * 60_000);
    pushForeign('MSG_OUT_3');
    await waitForCondition(
      () => logs.filter((l) => l.includes('[runtime][allowlist]')).length === 2,
      'second notice after 10m',
    );
    await rt.stop();

    const joined = logs.join('\n');
    expect(joined).not.toContain(SYNTHETIC_FOREIGN_GROUP);
    expect(joined).toContain('FAKE..._099');
  });
});

describe('b41.58: author.bot=true handling in qqbot E2E', () => {
  it('1) author.bot=true messages never trigger spontaneous or mention replies by default, persist as isBot=true, and appear labeled (机器人) in human context', async () => {
    const tempDir = createTempDir('b41-58-default');
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'c_human_1',
          name: 'send_messages',
          arguments: { messages: [{ text: '收到人类提问' }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
    }));

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_BOT_DEF'] },
      behavior: {
        allowReplyToBots: false,
        mentionDebounceMs: 0,
        stopTimeoutMs: 200,
        runtimeStopTimeoutMs: 500,
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        },
      },
      qqbot: { enabled: true, appId: 'APP_BOT_58', allowSend: false, readAllMessages: true },
    });

    const logs: string[] = [];
    const rt = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: fakeLlm,
      verbose: true,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_BOT_58',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');

    // Other bot sends spontaneous message AND @mention to us -> neither may invoke LLM
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_OTHER_BOT_AMB',
      group_openid: 'FAKE_GROUP_BOT_DEF',
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '友方机器人闲聊',
      author: { member_openid: 'FAKE_OTHER_BOT_1', username: '友方机器人', bot: true },
    });
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_OTHER_BOT_AT',
      group_openid: 'FAKE_GROUP_BOT_DEF',
      timestamp: '2026-12-07T12:00:02+08:00',
      content: '<@FAKE_BOT_OPENID> 你好呀',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_OTHER_BOT_1', username: '友方机器人', bot: true },
    });
    await new Promise<void>((r) => setTimeout(r, 40));
    await rt.flushEvents();
    expect(fakeLlm.requests).toHaveLength(0);

    // Human message triggers LLM -> context includes bot messages labeled as (机器人)
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_HUMAN_TRIG',
      group_openid: 'FAKE_GROUP_BOT_DEF',
      timestamp: '2026-12-07T12:00:03+08:00',
      content: '<@FAKE_BOT_OPENID> 刚才谁在说话',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_HUMAN_1', username: '群友甲', bot: false },
    });
    await waitForCondition(() => fakeLlm.requests.length === 1, 'human trigger invoked llm');

    const recent = await rt.store.recentMessages('FAKE_GROUP_BOT_DEF', 10, 'qqbot');
    const botRows = recent.filter((m) => m.sender.userId === 'FAKE_OTHER_BOT_1');
    expect(botRows).toHaveLength(2);
    expect(botRows.every((m) => m.sender.isBot === true)).toBe(true);
    await rt.stop();

    const rawContent = fakeLlm.requests[0]?.messages[0]?.content;
    const userPrompt = typeof rawContent === 'string' ? rawContent : '';
    expect(userPrompt).toContain('友方机器人(机器人)');
    expect(logs.some((l) => l.includes('已知机器人') || l.includes('known_bot'))).toBe(true);
  });

  it('2) allowReplyToBots=true permits bot mention replies up to botReplyMaxPerMinute/botReplyMaxPerHour while still skipping non-mention bot messages', async () => {
    const tempDir = createTempDir('b41-58-allow');
    const server = await startFakeOfficialQqbotServer({ heartbeatIntervalMs: 3_600_000 });
    const clock = new ManualClock(1_765_000_000_000);
    let callIdx = 0;
    const fakeLlm = new FakeLlmClient(() => {
      callIdx += 1;
      return {
        text: '',
        toolCalls: [
          {
            id: `c_bot_allow_${callIdx}`,
            name: 'send_messages',
            arguments: { messages: [{ text: `允许回复机器人第${callIdx}次` }] },
          },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
      };
    });

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_BOT_ALLOW'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        stopTimeoutMs: 200,
        runtimeStopTimeoutMs: 500,
        allowReplyToBots: true,
        botReplyMaxPerMinute: 1,
        botReplyMaxPerHour: 2,
        mentionQuota: { windowMs: 60_000, perUser: 20, perGroup: 20, global: 20 },
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        },
      },
      humanize: { firstDelayBaseMs: 0, firstDelayPerCharMs: 0, firstDelayMaxMs: 0 },
      qqbot: { enabled: true, appId: 'APP_BOT_58_A', allowSend: false, readAllMessages: true },
    });

    const logs: string[] = [];
    const rt = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: fakeLlm,
      verbose: true,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_BOT_58_A',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');

    // Non-mention from bot must still NOT trigger
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BA_NON_MENTION',
      group_openid: 'FAKE_GROUP_BOT_ALLOW',
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '机器人在自言自语',
      author: { member_openid: 'FAKE_OTHER_BOT_2', username: 'BotB', bot: true },
    });
    await new Promise<void>((r) => setTimeout(r, 30));
    await rt.flushEvents();
    expect(fakeLlm.requests).toHaveLength(0);

    // 1st bot @mention -> triggers (1/min, 1/hr)
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BA_AT_1',
      group_openid: 'FAKE_GROUP_BOT_ALLOW',
      timestamp: '2026-12-07T12:00:02+08:00',
      content: '<@FAKE_BOT_OPENID> 第一次叫你',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_OTHER_BOT_2', username: 'BotB', bot: true },
    });
    await waitForCondition(() => fakeLlm.requests.length === 1, '1st bot mention');

    // Within 1 min -> 2nd bot @mention blocked by botReplyMaxPerMinute=1
    await clock.advanceBy(10_000);
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BA_AT_2',
      group_openid: 'FAKE_GROUP_BOT_ALLOW',
      timestamp: '2026-12-07T12:00:12+08:00',
      content: '<@FAKE_BOT_OPENID> 紧接着第二次叫你',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_OTHER_BOT_2', username: 'BotB', bot: true },
    });
    await waitForCondition(
      () => logs.some((l) => l.includes('机器人回复频控')),
      'per-min cap logged',
    );
    expect(fakeLlm.requests).toHaveLength(1);

    // After 1 min -> 3rd bot @mention allowed (2/hr)
    await clock.advanceBy(60_000);
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BA_AT_3',
      group_openid: 'FAKE_GROUP_BOT_ALLOW',
      timestamp: '2026-12-07T12:01:12+08:00',
      content: '<@FAKE_BOT_OPENID> 一分钟后再叫你',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_OTHER_BOT_2', username: 'BotB', bot: true },
    });
    await waitForCondition(() => fakeLlm.requests.length === 2, '2nd bot mention after 1m');

    // After another 1 min -> blocked by botReplyMaxPerHour=2
    await clock.advanceBy(65_000);
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BA_AT_4',
      group_openid: 'FAKE_GROUP_BOT_ALLOW',
      timestamp: '2026-12-07T12:02:17+08:00',
      content: '<@FAKE_BOT_OPENID> 第3次会超小时上限',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_OTHER_BOT_2', username: 'BotB', bot: true },
    });
    await new Promise<void>((r) => setTimeout(r, 30));
    await rt.flushEvents();
    expect(fakeLlm.requests).toHaveLength(2);
    await rt.stop();
  });
});

describe('b41.54 & b41.60: redaction, hooks, adapter reset, and cooldown hardening', () => {
  it('b41.54 item 3: runBotCommand preserves full startup credential and dataDir lock hints while truncating generic errors', async () => {
    const tempDir = createTempDir('b41-54-run-hint');
    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data-AbC1FpDN') },
      groups: { allowlist: ['FAKE_GROUP_HINT_1'] },
      qqbot: { enabled: true, appId: 'APP_HINT_1', allowSend: false },
    });

    const credErrs: string[] = [];
    const credCode = await runBotCommand({
      config: cfg,
      registerSignals: false,
      info: () => undefined,
      errorOut: (l) => credErrs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_HINT_1',
        unsafeApiBaseUrlForTests: 'http://127.0.0.1:1',
        fetchFn: () =>
          Promise.resolve(
            new Response(JSON.stringify({ code: 10004, message: 'invalid appid or secret' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            }),
          ),
      },
    });
    expect(credCode).toBe(1);
    const credText = credErrs.join('\n');
    expect(credText).toContain('code=10004');
    expect(credText).toContain('请检查 AppID 与 AppSecret 是否正确');

    // DataDir lock conflict preserves full temp directory path without mangling ir1s- / data-AbC1FpDN
    const lock = await acquireDataDirLock(cfg.store.dataDir);
    try {
      const lockErrs: string[] = [];
      const lockCode = await runBotCommand({
        config: cfg,
        registerSignals: false,
        info: () => undefined,
        errorOut: (l) => lockErrs.push(l),
        qqbotTestOptions: { clientSecretForTests: 'SEC_HINT_2' },
      });
      expect(lockCode).toBe(1);
      const lockText = lockErrs.join('\n');
      expect(lockText).toContain(cfg.store.dataDir);
    } finally {
      await lock.release();
    }
  });

  it('b41.54 item 4: onResponderLog and onSessionLog redact diagnostic even after retry changes finalOutcome away from parse_error/llm_error', async () => {
    const tempDir = createTempDir('b41-54-retry-diag');
    const server = await startFakeOfficialQqbotServer();
    const openId = 'abc-DEF_1234567890abcdef12345';
    const sensitiveBody = '这是群聊隐私正文重试后也不应该出现在diagnostic里';

    let callIdx = 0;
    const addr = await startSharedFakeLlmServer((_req, res) => {
      callIdx += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (callIdx === 1) {
        // First attempt triggers parse_error (truncated JSON)
        res.end(
          JSON.stringify({
            id: 'chat-1',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc1',
                      type: 'function',
                      function: { name: 'send_messages', arguments: '{"messages":[]}' },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      // Second attempt triggers invalid_action with echoed openid + sensitiveBody
      res.end(
        JSON.stringify({
          id: 'chat-2',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'tc2',
                    type: 'function',
                    function: {
                      name: `tool_${openId}_${sensitiveBody}`,
                      arguments: '{}',
                    },
                  },
                ],
              },
            },
          ],
        }),
      );
    });

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: `http://127.0.0.1:${addr.port}/v1`,
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1', protocolMode: 'tools' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_RETRY_DIAG'] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'APP_RETRY_DIAG', allowSend: false, readAllMessages: true },
    });

    const responderHooks: ResponderTurnRecord[] = [];
    const sessionHooks: SessionLogEntry[] = [];
    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      verbose: false,
      logWriter: () => undefined,
      onResponderLog: (e) => responderHooks.push(e),
      onSessionLog: (e) => sessionHooks.push(e),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_RETRY_DIAG',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_RETRY_DIAG_1',
      group_openid: 'FAKE_GROUP_RETRY_DIAG',
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 测试重试脱敏',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: openId, username: 'U' },
    });
    await waitForCondition(
      () => sessionHooks.some((e) => e.kind === 'responder_result'),
      'responder_result logged',
    );
    await rt.stop();

    expect(responderHooks[0]?.firstOutcome).toBe('parse_error');
    expect(responderHooks[0]?.finalOutcome).toBe('invalid_action');
    const respDiag = responderHooks[0]?.diagnostic ?? '';
    expect(respDiag).toMatch(/^Unknown tool call "t\.\.\.\(共\d+字\)$/);
    expect(respDiag).not.toContain(openId);
    expect(respDiag).not.toContain(openId.slice(0, 5));
    expect(respDiag).not.toContain(sensitiveBody);

    const rawSessDiag = sessionHooks.find((e) => e.kind === 'responder_result')?.data?.[
      'diagnostic'
    ];
    const sessDiag = typeof rawSessDiag === 'string' ? rawSessDiag : '';
    expect(sessDiag).toMatch(/^Unknown tool call "t\.\.\.\(共\d+字\)$/);
    expect(sessDiag).not.toContain(openId);
    expect(sessDiag).not.toContain(openId.slice(0, 5));
    expect(sessDiag).not.toContain(sensitiveBody);
  });

  it('b41.60 item 1a: outbound warn lines (40054005, 304023, 40034006, 40034105) redact group_openid even without --verbose', async () => {
    const groupId = 'FAKE_GROUP_WARN_REDACT_01';
    let mode: '504_then_40054005' | '304023' | '40034006' | '40034105' = '504_then_40054005';
    let dedupCall = 0;

    const server = await startFakeOfficialQqbotServer({
      onMessagePost: () => {
        if (mode === '504_then_40054005') {
          dedupCall += 1;
          return dedupCall === 1
            ? { status: 504, body: { message: 'timeout' } }
            : { status: 400, body: { err_code: 40054005, message: 'dedup' } };
        }
        if (mode === '304023') {
          return { status: 200, body: { err_code: 304023, trace_id: 'trace-1' } };
        }
        if (mode === '40034006') {
          return { status: 200, body: { err_code: 40034006, message: 'risk' } };
        }
        return { status: 403, body: { err_code: 40034105, message: 'no proactive' } };
      },
    });

    const adapterLogs: string[] = [];
    const adapter = new QqbotAdapter({
      appId: 'APP_OUT_WARN',
      clientSecretForTests: 'SEC_OUT_WARN',
      allowSend: true,
      sendMode: 'free',
      allowedGroups: [groupId],
      autoDowngradeToPassiveOnDenied: true,
      clock: new ManualClock(1_765_000_000_000),
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      info: (l) => adapterLogs.push(l),
      errorOut: (l) => adapterLogs.push(l),
    });
    await adapter.start();

    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_WARN_1',
      group_openid: groupId,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: 'hi',
      author: { member_openid: 'FAKE_U_1', username: 'U' },
    });
    await waitForCondition(
      () => adapter.getPassiveTokenPool().hasSeenMessageId(groupId, 'MSG_WARN_1'),
      'tok',
    );

    // 1) 504 -> retry -> 40054005
    await expect(
      adapter.sendGroupMessage(groupId, {
        segments: [{ type: 'text', text: 'a' }],
        passiveToken: 'MSG_WARN_1',
        idempotencyKey: 'k-dedup',
      }),
    ).rejects.toThrow();
    await adapter.sendGroupMessage(groupId, {
      segments: [{ type: 'text', text: 'a' }],
      passiveToken: 'MSG_WARN_1',
      idempotencyKey: 'k-dedup',
    });

    // 2) 304023
    mode = '304023';
    await expect(
      adapter.sendGroupMessage(groupId, {
        segments: [{ type: 'text', text: 'b' }],
        passiveToken: 'MSG_WARN_1',
        idempotencyKey: 'k-audit',
      }),
    ).rejects.toThrow();

    // 3) 40034006
    mode = '40034006';
    await expect(
      adapter.sendGroupMessage(groupId, {
        segments: [{ type: 'text', text: 'c' }],
        passiveToken: 'MSG_WARN_1',
        idempotencyKey: 'k-risk',
      }),
    ).rejects.toThrow();

    // 4) 40034105 (proactive without replyTo)
    mode = '40034105';
    await expect(
      adapter.sendGroupMessage(groupId, {
        segments: [{ type: 'text', text: 'd' }],
        idempotencyKey: 'k-proactive',
      }),
    ).rejects.toThrow();

    await adapter.stop();

    const warnLines = adapterLogs.filter((l) => l.includes('[qqbot][warn]'));
    expect(warnLines.length).toBeGreaterThanOrEqual(4);
    const joinedWarns = warnLines.join('\n');
    expect(joinedWarns).not.toContain(groupId);
    expect(joinedWarns).toContain(redactUserIdForLog(groupId));
  });

  it('b41.60 item 1b: budget warnings (missing reservation on settle/timeout) redact qqbot:<group_openid> in logs', async () => {
    const tempDir = createTempDir('b41-60-budget-warn');
    const server = await startFakeOfficialQqbotServer();
    const groupId = 'FAKE_GROUP_BUDGET_WARN_99';
    const logs: string[] = [];

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [groupId] },
      logging: { level: 'warn', format: 'json' },
      qqbot: { enabled: true, appId: 'APP_BW', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_BW',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    const fakeMissingReservation = {
      reservationId: 'missing-res-1',
      dayKey: '2026-12-07',
      groupKey: `qqbot:${groupId}`,
      reservedTokens: 100,
      estimatedInputTokens: 50,
      maxOutputTokens: 50,
      createdAt: 1_765_000_000_000,
    };
    await rt.budgetLedger.settleWithUsage(fakeMissingReservation, {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });
    const fakeMissingTimeout = {
      reservationId: 'missing-res-2',
      dayKey: '2026-12-07',
      groupKey: `qqbot:${groupId}`,
      reservedTokens: 100,
      estimatedInputTokens: 50,
      maxOutputTokens: 50,
      createdAt: 1_765_000_000_000,
    };
    await rt.budgetLedger.settleTimeout(fakeMissingTimeout);
    await rt.stop();

    const budgetWarnLogs = logs.filter((l) => l.includes('"component":"budget"'));
    expect(budgetWarnLogs).toHaveLength(2);
    const joined = budgetWarnLogs.join('\n');
    expect(joined).not.toContain(groupId);
    expect(joined).toContain(`qqbot:${redactUserIdForLog(groupId)}`);
  });

  it('b41.60 item 2: onSessionLog and onResponderLog redact groupId, triggerMessageId, messageId, and userId unless showContent=true', async () => {
    const tempDir = createTempDir('b41-60-hooks-ids');
    const server = await startFakeOfficialQqbotServer();
    const groupId = 'FAKE_GROUP_HOOK_ALL_IDS';
    const msgId = 'ROBOT1.0_HookMsgIdAbCdEfGh12345678.TailPart!9988';
    const userId = 'FAKE_USER_HOOK_ID_99887766';

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [groupId] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'APP_HK2', allowSend: false, readAllMessages: true },
    });

    const sessionHooks: SessionLogEntry[] = [];
    const responderHooks: ResponderTurnRecord[] = [];
    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: false,
      logWriter: () => undefined,
      onSessionLog: (e) => sessionHooks.push(e),
      onResponderLog: (e) => responderHooks.push(e),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_HK2',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: msgId,
      group_openid: groupId,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '<@FAKE_BOT_OPENID> 看看',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: userId, username: 'U' },
    });
    await waitForCondition(
      () => sessionHooks.some((e) => e.kind === 'responder_result'),
      'responder logged',
    );
    await rt.stop();

    expect(responderHooks.length).toBeGreaterThanOrEqual(1);
    const respSerialized = JSON.stringify(responderHooks);
    expect(respSerialized).not.toContain(groupId);
    expect(respSerialized).not.toContain(msgId);
    expect(responderHooks[0]?.groupId).toBe(redactUserIdForLog(groupId));
    expect(responderHooks[0]?.triggerMessageId).toBe(redactUserIdForLog(msgId));

    expect(sessionHooks.length).toBeGreaterThanOrEqual(1);
    const sessSerialized = JSON.stringify(sessionHooks);
    expect(sessSerialized).not.toContain(groupId);
    expect(sessSerialized).not.toContain(msgId);
    expect(sessSerialized).not.toContain(userId);
    expect(sessionHooks.every((e) => e.groupId === redactUserIdForLog(groupId))).toBe(true);
  });

  it('b41.60 item 4: QqbotAdapter.stop() resets selfDisplayName and reconnect without username keeps it undefined', async () => {
    const server1 = await startFakeOfficialQqbotServer({
      readyUsername: 'FAKE_DISPLAY_BEFORE_STOP',
    });

    const adapter = new QqbotAdapter({
      appId: 'APP_RESET_NAME',
      clientSecretForTests: 'SEC_RESET_NAME',
      clock: new ManualClock(1_765_000_000_000),
      unsafeApiBaseUrlForTests: server1.apiBaseUrl,
    });

    await adapter.start();
    expect(adapter.selfDisplayName).toBe('FAKE_DISPLAY_BEFORE_STOP');
    await adapter.stop();
    expect(adapter.selfDisplayName).toBeUndefined();

    // Reconnect against server2 whose READY lacks user.username
    const server2 = await startFakeOfficialQqbotServer({ readyUsername: null });
    const adapter2 = new QqbotAdapter({
      appId: 'APP_RESET_NAME_2',
      clientSecretForTests: 'SEC_RESET_NAME_2',
      clock: new ManualClock(1_765_000_000_000),
      unsafeApiBaseUrlForTests: server2.apiBaseUrl,
    });
    await adapter2.start();
    expect(adapter2.selfDisplayName).toBeUndefined();
    await adapter2.stop();
  });

  it('b41.60 item 6: allowlist-miss cooldown resets on clock rollback and evicts oldest entry past 1000 groups', async () => {
    const tempDir = createTempDir('b41-60-allowlist-cap');
    const server = await startFakeOfficialQqbotServer({ heartbeatIntervalMs: 3_600_000 });
    let fakeNowMs = 1_765_000_000_000;
    const baseClock = new ManualClock(fakeNowMs);
    const clock = {
      now: () => fakeNowMs,
      sleep: (ms: number, signal?: AbortSignal) => baseClock.sleep(ms, signal),
    };
    const logs: string[] = [];

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_ALLOWED_GROUP'] },
      qqbot: { enabled: true, appId: 'APP_CAP', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock,
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_CAP',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');

    const pushForeignGroup = (gid: string, msgId: string) =>
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: msgId,
        group_openid: gid,
        timestamp: '2026-12-07T12:00:01+08:00',
        content: 'hi',
        author: { member_openid: 'FAKE_OUT_U', username: 'U' },
      });

    // 1) Clock rollback: first notice at t0, jump backward 10 minutes -> next event must emit (not stay silent)
    pushForeignGroup('FAKE_ROLLBACK_G0', 'MSG_RB_1');
    await waitForCondition(
      () => logs.filter((l) => l.includes('[runtime][allowlist]')).length === 1,
      'rollback 1st log',
    );
    fakeNowMs -= 10 * 60_000;
    pushForeignGroup('FAKE_ROLLBACK_G0', 'MSG_RB_2');
    await waitForCondition(
      () => logs.filter((l) => l.includes('[runtime][allowlist]')).length === 2,
      'rollback 2nd log emitted',
    );

    // 2) 1000-entry eviction: push 1000 more distinct foreign groups within <10m so FAKE_ROLLBACK_G0 is evicted
    for (let i = 1; i <= 1000; i += 1) {
      pushForeignGroup(`FAKE_EVICT_G_${i}`, `MSG_EV_${i}`);
    }
    await waitForCondition(
      () => logs.filter((l) => l.includes('[runtime][allowlist]')).length === 1002,
      '1000 foreign groups logged',
    );

    // Re-emitting FAKE_ROLLBACK_G0 within the same timestamp must now emit again (was evicted)
    pushForeignGroup('FAKE_ROLLBACK_G0', 'MSG_RB_3');
    await waitForCondition(
      () => logs.filter((l) => l.includes('[runtime][allowlist]')).length === 1003,
      'evicted first group re-emits',
    );

    // Meanwhile FAKE_EVICT_G_1000 is still cached and suppressed
    pushForeignGroup('FAKE_EVICT_G_1000', 'MSG_EV_DUP');
    await rt.flushEvents();
    expect(logs.filter((l) => l.includes('[runtime][allowlist]'))).toHaveLength(1003);

    await rt.stop();
  });

  it('b41.60 item 7: verbose inbound text preview runs redactOpenIdsInText before 20-codepoint truncation', async () => {
    const tempDir = createTempDir('b41-60-inbound-redact');
    const server = await startFakeOfficialQqbotServer();
    const logs: string[] = [];
    const inlineOpenId = '0123456789ABCDEF0123456789ABCDEF';

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_IN_REDACT'] },
      qqbot: { enabled: true, appId: 'APP_IN_R', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      showInboundSequence: true,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_IN_R',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_IN_R_1',
      group_openid: 'FAKE_GROUP_IN_REDACT',
      timestamp: '2026-12-07T12:00:01+08:00',
      content: `id=${inlineOpenId} extra`,
      author: { member_openid: 'FAKE_U_IN_R', username: '测试用户' },
    });
    await waitForCondition(
      () => logs.some((l) => l.includes('[verbose][inbound]')),
      'inbound logged',
    );
    await rt.stop();

    const inboundLine = logs.find((l) => l.includes('[verbose][inbound]')) ?? '';
    expect(inboundLine).not.toContain('0123456789ABCDEF');
    expect(inboundLine).toContain('0123...CDEF');
  });

  it('b41.61 item 6: admin command handler ignores bot messages even when bot openid is misconfigured as admin', async () => {
    const tempDir = createTempDir('b41-61-admin-bot');
    const server = await startFakeOfficialQqbotServer();
    const botAdminId = 'FAKE_BOT_ADMIN_OPENID_999';
    const groupId = 'FAKE_GROUP_ADMIN_BOT_1';

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [groupId] },
      admin: { users: [{ platform: 'qqbot', userId: botAdminId }], commandPrefix: '/' },
      qqbot: {
        enabled: true,
        appId: 'APP_ADM_B',
        allowSend: true,
        readAllMessages: true,
      },
    });

    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
      stopReason: 'tool_use',
    }));
    const sessionLogs: SessionLogEntry[] = [];
    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      llmClient: fakeLlm,
      logWriter: () => undefined,
      onSessionLog: (entry) => sessionLogs.push(entry),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_ADM_B',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');

    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ADM_BOT_1',
      group_openid: groupId,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '/usage',
      author: { member_openid: botAdminId, username: 'OtherBot', bot: true },
    });
    const observedPreGateReasons = (): string => {
      const reasons = sessionLogs
        .filter((entry) => entry.kind === 'pre_gate_exit')
        .map((entry) => {
          const reason = entry.data?.['reason'];
          return typeof reason === 'string' ? reason : 'unknown';
        });
      return reasons.length > 0 ? [...new Set(reasons)].join(',') : 'none';
    };
    await waitForCondition(
      () =>
        sessionLogs.some(
          (entry) =>
            entry.kind === 'pre_gate_exit' && entry.data?.['reason'] === 'admin_command_handled',
        ),
      () =>
        `misconfigured bot command handled through admin path (group=${groupId}, pre_gate_exit=${observedPreGateReasons()})`,
    );
    await rt.flushEvents();

    const adminPreGates = sessionLogs.filter(
      (entry) =>
        entry.kind === 'pre_gate_exit' && entry.data?.['reason'] === 'admin_command_handled',
    );
    expect(adminPreGates).toHaveLength(1);
    expect(adminPreGates[0]?.detail).toBe('pre_gate_exit (admin_command_handled)');
    expect(fakeLlm.requests).toHaveLength(0);
    expect(server.messagePosts).toHaveLength(0);
    expect(rt.sessionManager.getSession(groupId)).toBeUndefined();
    await rt.stop();
  });
});

describe('b41.57: verbose pretty log timestamps', () => {
  it('prepends HH:MM:SS.mmm timestamp to verbose pretty lines by default, supports relative/off modes via logging.timestamp, and keeps json format unchanged', async () => {
    const tempDir = createTempDir('b41-57-ts');
    const server = await startFakeOfficialQqbotServer();
    const baseMs = new Date(2026, 11, 7, 12, 0, 0, 50).getTime();
    const inboundTimestamp = new Date(baseMs - 50).toISOString();

    const makeCfg = (
      sub: string,
      logging: { format: 'pretty' | 'json'; timestamp?: 'time' | 'relative' | 'off' },
    ) =>
      createAppConfigWithDefaults({
        adapter: 'qqbot',
        llm: {
          providers: [
            {
              name: 'main',
              kind: 'openai',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-fake',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'main', model: 'm1' },
            vision: { provider: 'main', model: 'm1' },
          },
        },
        store: { dataDir: path.join(tempDir, sub) },
        groups: { allowlist: ['FAKE_GROUP_TS_1'] },
        logging: { level: 'debug', ...logging },
        behavior: { mentionDebounceMs: 800, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
        qqbot: { enabled: true, appId: 'APP_TS_1', allowSend: false, readAllMessages: true },
      });

    // 1) Default pretty timestamp ('time' -> HH:MM:SS.mmm)
    const clockTime = new ManualClock(baseMs);
    const logsTime: string[] = [];
    const rtTime = await BotRuntime.create({
      config: makeCfg('time', { format: 'pretty' }),
      clock: clockTime,
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      showInboundSequence: true,
      logWriter: (l) => logsTime.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_TS_1',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtTime.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws1 ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_TS_1',
      group_openid: 'FAKE_GROUP_TS_1',
      timestamp: inboundTimestamp,
      content: '<@FAKE_BOT_OPENID> 测试时间戳',
      mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
      author: { member_openid: 'FAKE_U_TS_1', username: '测试' },
    });
    await waitForCondition(
      () => logsTime.some((l) => l.includes('[verbose][gate]') && l.includes('debounce')),
      'debounce logged',
    );
    await clockTime.advanceBy(800);
    await waitForCondition(
      () => logsTime.some((l) => l.includes('[verbose][responder]')),
      'responder logged',
    );
    await rtTime.stop();

    const verboseTimeLines = logsTime.filter((l) => l.includes('[verbose]'));
    expect(verboseTimeLines.length).toBeGreaterThanOrEqual(3);
    expect(verboseTimeLines.every((l) => /^\d{2}:\d{2}:\d{2}\.\d{3} \[verbose\]/.test(l))).toBe(
      true,
    );
    expect(verboseTimeLines.some((l) => l.startsWith('12:00:00.050 [verbose]'))).toBe(true);
    expect(verboseTimeLines.some((l) => l.startsWith('12:00:00.850 [verbose]'))).toBe(true);

    // 2) Relative mode ('relative' -> +S.mmm s)
    const clockRel = new ManualClock(baseMs);
    const logsRel: string[] = [];
    const rtRel = await BotRuntime.create({
      config: makeCfg('rel', { format: 'pretty', timestamp: 'relative' }),
      clock: clockRel,
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c2', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      showInboundSequence: true,
      logWriter: (l) => logsRel.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_TS_2',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtRel.start();
    await waitForCondition(() => server.wsClients.length >= 2, 'ws2 ready');
    server.wsClients.at(-1)?.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_TS_2',
          group_openid: 'FAKE_GROUP_TS_1',
          timestamp: inboundTimestamp,
          content: '<@FAKE_BOT_OPENID> 相对时间',
          mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
          author: { member_openid: 'FAKE_U_TS_2', username: '测试' },
        },
      }),
    );
    await waitForCondition(
      () => logsRel.some((l) => l.includes('[verbose][gate]') && l.includes('debounce')),
      'rel debounce logged',
    );
    await clockRel.advanceBy(800);
    await waitForCondition(
      () => logsRel.some((l) => l.includes('[verbose][responder]')),
      'rel responder logged',
    );
    await rtRel.stop();

    const verboseRelLines = logsRel.filter((l) => l.includes('[verbose]'));
    expect(verboseRelLines.every((l) => /^\+\d+\.\d{3}s \[verbose\]/.test(l))).toBe(true);
    expect(verboseRelLines.some((l) => l.startsWith('+0.000s [verbose]'))).toBe(true);
    expect(verboseRelLines.some((l) => l.startsWith('+0.800s [verbose]'))).toBe(true);

    // 3) JSON format keeps existing structured JSON with numeric timestamp unchanged
    const logsJson: string[] = [];
    const rtJson = await BotRuntime.create({
      config: makeCfg('json', { format: 'json', timestamp: 'time' }),
      clock: new ManualClock(baseMs),
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c3', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      logWriter: (l) => logsJson.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_TS_3',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rtJson.start();
    await waitForCondition(() => server.wsClients.length >= 3, 'ws3 ready');
    server.wsClients.at(-1)?.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_TS_3',
          group_openid: 'FAKE_GROUP_TS_1',
          timestamp: inboundTimestamp,
          content: '<@FAKE_BOT_OPENID> json',
          mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true }],
          author: { member_openid: 'FAKE_U_TS_3', username: '测试' },
        },
      }),
    );
    await waitForCondition(
      () => logsJson.some((l) => l.includes('gate_decision')),
      'json gate logged',
    );
    await rtJson.stop();

    const jsonLine = logsJson.find((l) => l.includes('gate_decision'))!;
    const parsedJson = JSON.parse(jsonLine) as { timestamp: number; level: string };
    expect(parsedJson.timestamp).toBe(baseMs);
  });
});

describe('b41.64 item 5: admin /usage reply shortens qqbot group_openid', () => {
  it('abbreviates qqbot group_openid in public /usage group reply while keeping usage figures intact', async () => {
    const tempDir = createTempDir('b41-64-usage');
    const server = await startFakeOfficialQqbotServer();
    const syntheticGroupId = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
    const syntheticAdminId = 'FAKE_ADMIN_USAGE_01';

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: [syntheticGroupId] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      admin: { users: [{ platform: 'qqbot', userId: syntheticAdminId }] },
      qqbot: {
        enabled: true,
        appId: 'APP_USAGE_64',
        allowSend: true,
        sendMode: 'passive-only',
        readAllMessages: true,
      },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      logWriter: () => undefined,
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_USAGE_64',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');

    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_USAGE_64_1',
      group_openid: syntheticGroupId,
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '/usage',
      author: { member_openid: syntheticAdminId, username: 'Admin' },
    });
    await waitForCondition(() => server.messagePosts.length >= 1, '/usage reply posted');
    await rt.stop();

    const rawSentContent = server.messagePosts[0]?.body?.['content'];
    const sentText = typeof rawSentContent === 'string' ? rawSentContent : '';
    expect(sentText).toContain('[用量统计');
    expect(sentText).toContain('本群(A1B2...8F90)');
    expect(sentText).not.toContain(syntheticGroupId);
  });
});

describe('b41.65 (c): showContent=true pretty logs escape newlines and control characters', () => {
  it('escapes CR/LF/ANSI control chars in qqbot showContent=true inbound pretty log lines', async () => {
    const tempDir = createTempDir('b41-65-showcontent-escape');
    const server = await startFakeOfficialQqbotServer();
    const logs: string[] = [];

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_ESC_65'] },
      behavior: { mentionDebounceMs: 0, stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
      qqbot: { enabled: true, appId: 'APP_ESC_65', allowSend: false, readAllMessages: true },
    });

    const rt = await BotRuntime.create({
      config: cfg,
      clock: new ManualClock(1_765_000_000_000),
      llmClient: new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      })),
      verbose: true,
      showContent: true,
      showInboundSequence: true,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_ESC_65',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    await rt.start();
    await waitForCondition(() => server.wsClients.length >= 1, 'ws ready');
    server.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ESC_65',
      group_openid: 'FAKE_GROUP_ESC_65',
      timestamp: '2026-12-07T12:00:01+08:00',
      content: '正文line1\r\n12:00:00.000 [verbose][gate] 伪造行\x1b[31m红字',
      author: {
        member_openid: 'FAKE_USER_ESC_65',
        username: '伪造\n昵称\x1b[0m',
      },
    });
    await waitForCondition(() => logs.some((l) => l.includes('[verbose][inbound]')), 'logged');
    await rt.stop();

    const inboundLine = logs.find((l) => l.includes('[verbose][inbound]'))!;
    expect(inboundLine).not.toContain('\n');
    expect(inboundLine).not.toContain('\r');
    expect(inboundLine).not.toContain('\x1b');
    expect(inboundLine).toContain('\\n');
    expect(inboundLine).toContain('\\r');
    expect(inboundLine).toContain('\\x1b');
  });
});

describe('b41.80 & b41.78 regressions: masked startup group_openid and signal debounce', () => {
  it('b41.80 regression: redacts group_openid in startup parameter summary and active allowlist unless showContent=true', async () => {
    const tempDir = createTempDir('b41-80-mask-allowlist');
    const server = await startFakeOfficialQqbotServer();
    const fakeGroupOpenId = 'FAKE_GROUP_OPENID_ABCD1234';
    const fakeGroupOpenId2 = 'FAKE_GROUP_OPENID_WXYZ9876';

    const makeCfg = (subDir: string) =>
      createAppConfigWithDefaults({
        adapter: 'qqbot',
        llm: {
          providers: [
            {
              name: 'main',
              kind: 'openai',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-fake',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'main', model: 'm1' },
            vision: { provider: 'main', model: 'm1' },
          },
        },
        store: { dataDir: path.join(tempDir, subDir) },
        groups: { allowlist: [fakeGroupOpenId, fakeGroupOpenId2] },
        behavior: { stopTimeoutMs: 200, runtimeStopTimeoutMs: 500 },
        qqbot: { enabled: true, appId: 'APP_80', allowSend: false, readAllMessages: true },
      });

    for (const flags of [
      { verbose: true, showContent: false, expectMasked: true },
      { verbose: false, showContent: false, expectMasked: true },
      { verbose: true, showContent: true, expectMasked: false },
    ]) {
      const infoLogs: string[] = [];
      const errLogs: string[] = [];
      const ctrl = new AbortController();
      const runPromise = runBotCommand({
        config: makeCfg(`data-${String(flags.verbose)}-${String(flags.showContent)}`),
        verbose: flags.verbose,
        showContent: flags.showContent,
        clock: new ManualClock(1_765_000_000_000),
        llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
        signal: ctrl.signal,
        registerSignals: false,
        info: (l) => infoLogs.push(l),
        errorOut: (l) => errLogs.push(l),
        qqbotTestOptions: {
          clientSecretForTests: 'SEC_80',
          unsafeApiBaseUrlForTests: server.apiBaseUrl,
        },
      });
      await waitForCondition(() => infoLogs.some((l) => l.includes('已启动运行时')), 'started');
      ctrl.abort();
      expect(await runPromise).toBe(0);
      expect(errLogs).toEqual([]);

      const paramLine = infoLogs.find((l) => l.includes('[run][qqbot] 参数摘要'))!;
      const startedLine = infoLogs.find((l) => l.includes('[run] 已启动运行时'))!;
      expect(paramLine).toBeDefined();
      expect(startedLine).toBeDefined();

      if (flags.expectMasked) {
        expect(paramLine).toContain('白名单(group_openid)=[FAKE...1234, FAKE...9876]');
        expect(paramLine).not.toContain(fakeGroupOpenId);
        expect(paramLine).not.toContain(fakeGroupOpenId2);
        expect(startedLine).toContain('当前生效白名单: FAKE...1234, FAKE...9876');
        expect(startedLine).not.toContain(fakeGroupOpenId);
        expect(startedLine).not.toContain(fakeGroupOpenId2);
      } else {
        expect(paramLine).toContain(
          `白名单(group_openid)=[${fakeGroupOpenId}, ${fakeGroupOpenId2}]`,
        );
        expect(startedLine).toContain(`当前生效白名单: ${fakeGroupOpenId}, ${fakeGroupOpenId2}`);
      }
    }
  });

  it('b41.78 regression: ignores duplicate stop signals within 1000ms using injected clock and force-exits after >=1000ms', async () => {
    const tempDir = createTempDir('b41-78-signal-debounce');
    const server = await startFakeOfficialQqbotServer();
    const clock = new ManualClock(1_765_000_000_000);
    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'm1' },
          vision: { provider: 'main', model: 'm1' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_78'] },
      behavior: { runtimeStopTimeoutMs: 5_000 },
      qqbot: { enabled: true, appId: 'APP_78', allowSend: false },
    });

    let resolveSlowStop: (() => void) | null = null;
    const delayedAdapter = new QqbotAdapter({
      appId: 'APP_78',
      clientSecretForTests: 'SEC_78',
      unsafeApiBaseUrlForTests: server.apiBaseUrl,
      allowedGroups: ['FAKE_GROUP_78'],
    });
    const origStop = delayedAdapter.stop.bind(delayedAdapter);
    delayedAdapter.stop = async () => {
      await new Promise<void>((r) => {
        resolveSlowStop = r;
      });
      await origStop();
    };

    const forceExitCodes: number[] = [];
    const infos: string[] = [];
    const errs: string[] = [];
    const beforeSigint = process.listeners('SIGINT');
    const beforeSigterm = process.listeners('SIGTERM');

    const runPromise = runBotCommand({
      config: cfg,
      adapter: delayedAdapter,
      clock,
      llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
      registerSignals: true,
      forceExit: (code) => {
        forceExitCodes.push(code);
        resolveSlowStop?.();
      },
      info: (l) => infos.push(l),
      errorOut: (l) => errs.push(l),
    });

    await waitForCondition(() => infos.some((l) => l.includes('已启动运行时')), 'started');
    const sigintHandler = process.listeners('SIGINT').find((fn) => !beforeSigint.includes(fn));
    const sigtermHandler = process.listeners('SIGTERM').find((fn) => !beforeSigterm.includes(fn));
    expect(sigintHandler).toBeDefined();
    expect(sigtermHandler).toBeDefined();

    // First Ctrl+C initiates graceful stop
    sigintHandler!('SIGINT');
    expect(infos.some((l) => l.includes('收到退出信号 (SIGINT)'))).toBe(true);
    expect(forceExitCodes).toEqual([]);

    // Forwarded duplicate signal at +0ms and +999ms must be ignored
    sigintHandler!('SIGINT');
    await clock.advanceBy(999);
    sigtermHandler!('SIGTERM');
    expect(forceExitCodes).toEqual([]);
    expect(errs.join('\n')).not.toContain('再次收到退出信号');

    // Second real Ctrl+C at +1000ms triggers forceExit(130)
    await clock.advanceBy(1);
    sigintHandler!('SIGINT');
    expect(forceExitCodes).toEqual([130]);
    expect(errs.join('\n')).toContain('再次收到退出信号 (SIGINT)，强制退出');

    expect(await runPromise).toBe(0);
  });

  it('b41.103 E2E: auto-merges verified READY/card names (including AI/助手) while filtering generic persona names, strictly gates interaction commands vs normal b41.59 strips, and uses deterministic waits', async () => {
    const tempDir = createTempDir('b41-103-e2e');
    // Generic filename 'persona.example.md' and generic title '# 助手' MUST NOT leak on their own,
    // while verified QQ READY username ('AI') and verified group card ('机器人') MUST match as aliases.
    const personaFile = path.join(tempDir, 'persona.example.md');
    writeFileSync(
      personaFile,
      ['# 助手', '', '## 性格', '温和自然', '', '## 说话风格', '简短口语'].join('\n'),
      'utf8',
    );

    const server = await startFakeOfficialQqbotServer({
      readyUsername: 'AI',
    });
    const llmRequests: LlmChatRequest[] = [];
    let llmMode:
      | 'accept_invite'
      | 'refuse_invite'
      | 'unverified_interaction'
      | 'unverified_normal'
      | 'alias_reply' = 'accept_invite';

    const fakeLlm = new FakeLlmClient((req) => {
      llmRequests.push(req);
      if (llmMode === 'accept_invite') {
        return {
          text: '',
          toolCalls: [
            {
              id: `c_accept_${llmRequests.length}`,
              name: 'send_messages',
              arguments: {
                messages: [
                  { text: '@游戏助手 签到', atUserId: 'GAME_BOT_OPENID', interaction: true },
                ],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'refuse_invite') {
        return {
          text: '',
          toolCalls: [
            {
              id: `c_refuse_${llmRequests.length}`,
              name: 'stay_silent',
              arguments: { reason: '指令不清楚不乱发' },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'unverified_interaction') {
        return {
          text: '',
          toolCalls: [
            {
              id: `c_bad_int_${llmRequests.length}`,
              name: 'send_messages',
              arguments: {
                messages: [{ text: '签到', atUserId: 'UNVERIFIED_BOT_ID', interaction: true }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'unverified_normal') {
        return {
          text: '',
          toolCalls: [
            {
              id: `c_unverified_${llmRequests.length}`,
              name: 'send_messages',
              arguments: {
                messages: [{ text: '收到', atUserId: 'UNVERIFIED_STRANGER_ID' }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      return {
        text: '',
        toolCalls: [
          {
            id: `c_alias_${llmRequests.length}`,
            name: 'send_messages',
            arguments: { messages: [{ text: `在呢，啥事 (${llmRequests.length})` }] },
          },
        ],
        stopReason: 'tool_use',
      };
    });

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      persona: { file: personaFile },
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake-b41-103',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'fake-chat' },
          vision: { provider: 'main', model: 'fake-vision' },
        },
      },
      store: { dataDir: path.join(tempDir, 'data') },
      groups: { allowlist: ['FAKE_GROUP_103'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        knownBotIds: ['GAME_BOT_OPENID'],
        allowReplyToBots: true,
        tiers: {
          ...createAppConfigWithDefaults({
            llm: {
              providers: [
                {
                  name: 'm',
                  kind: 'openai',
                  baseUrl: 'https://api.example.com/v1',
                  apiKey: 'sk-k',
                  apiKeySource: 'config',
                },
              ],
              slots: {
                chat: { provider: 'm', model: 'c' },
                vision: { provider: 'm', model: 'v' },
              },
            },
          }).behavior.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 0,
            maxCoalesceMs: 0,
          },
        },
      },
      humanize: {
        enableSplit: true,
        minSplitChars: 1,
        minSegmentChars: 1,
        maxSegmentChars: 80,
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        nextDelayBaseMs: 0,
        nextDelayPerCharMs: 0,
        nextDelayMaxMs: 0,
        atProbabilityWhenMentioned: 0,
        replyProbabilityWhenMentioned: 0,
        atProbabilityAmbient: 0,
        replyProbabilityAmbient: 0,
        dedupRecentCount: 6,
      },
      qqbot: {
        enabled: true,
        appId: 'APP_103',
        allowSend: true,
        readAllMessages: true,
      },
    });

    const infoLogs: string[] = [];
    const errLogs: string[] = [];
    const sessionLogs: SessionLogEntry[] = [];
    const clock = new ManualClock(1_765_000_000_000);
    const ctrl = new AbortController();
    const runPromise = runBotCommand({
      config: cfg,
      verbose: true,
      showContent: true,
      clock,
      llmClient: fakeLlm,
      random: () => 0.4, // passes alias prob (0.14+0.40=0.54), fails base casual prob (0.14)
      signal: ctrl.signal,
      registerSignals: false,
      info: (l) => infoLogs.push(l),
      errorOut: (l) => errLogs.push(l),
      onSessionLog: (e) => sessionLogs.push(e),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_103',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    try {
      await waitForCondition(
        () => infoLogs.some((l) => l.includes('已启动运行时')),
        'runtime started',
      );

      // 1) GAME_BOT speaks first -> verified in live same-group speaker cache without extra HTTP calls;
      //    note it mentions verified READY name "AI" without @, which MUST remain ignored by bot anti-loop.
      const httpBeforeSpeaks = server.httpCalls.length;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_GAME_1',
        group_openid: 'FAKE_GROUP_103',
        msg_idx: 'IDX_GAME_1',
        timestamp: '2026-12-12T10:00:00+08:00',
        content: '欢迎测试，AI 也来看看',
        author: { member_openid: 'GAME_BOT_OPENID', username: '游戏助手', bot: true },
      });
      await waitForCondition(
        () =>
          sessionLogs.some(
            (e) =>
              e.kind === 'gate_decision' &&
              e.data?.['messageId'] === 'MSG_GAME_1' &&
              e.data?.['reason'] === 'known_bot',
          ),
        'known bot message MSG_GAME_1 gated deterministically',
      );
      expect(llmRequests).toHaveLength(0);

      // 2) ALICE quotes "@游戏助手 签到" (external_reply preview) and @s our bot with verified group card '机器人'
      llmMode = 'accept_invite';
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_INVITE_1',
        group_openid: 'FAKE_GROUP_103',
        msg_idx: 'IDX_INVITE_1',
        timestamp: '2026-12-12T10:00:05+08:00',
        content: '<@FAKE_BOT_OPENID> 你也去签到吧',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
        mentions: [
          { id: 'FAKE_BOT_OPENID', username: 'AI', member_nickname: '机器人', is_you: true },
        ],
        message_scene: { ext: ['ref_msg_idx=IDX_EXTERNAL_CMD'] },
        msg_elements: [
          {
            type: 1,
            parallel_message: {
              text: '<@GAME_BOT_OPENID> 签到',
              mentions: [{ member_openid: 'GAME_BOT_OPENID', username: '游戏助手', bot: true }],
            },
          },
        ],
      });

      await waitForCondition(() => server.messagePosts.length >= 1, 'bot posted @GAME_BOT 签到');
      expect(errLogs).toEqual([]);
      // Zero extra HTTP GETs for member verification
      expect(server.httpCalls.every((c) => c.method === 'POST' || c.path === '/gateway')).toBe(
        true,
      );
      expect(server.httpCalls.length).toBeGreaterThanOrEqual(httpBeforeSpeaks);

      // Outbound payload sends official Markdown mention msg_type=2 with NO top-level content (no <@uid> leak, no wrong quote)
      expect(server.messagePosts[0]?.path).toBe('/v2/groups/FAKE_GROUP_103/messages');
      expect(server.messagePosts[0]?.body).toMatchObject({
        msg_type: 2,
        msg_id: 'MSG_INVITE_1',
        markdown: {
          content: '<qqbot-at-user id="GAME_BOT_OPENID" /> 签到',
        },
      });
      expect(server.messagePosts[0]?.body?.['content']).toBeUndefined();
      expect('content' in (server.messagePosts[0]?.body ?? {})).toBe(false);
      expect(server.messagePosts[0]?.body?.['message_reference']).toBeUndefined();

      // Context passed to LLM expanded <@GAME_BOT_OPENID> quote preview and marked GAME_BOT as (机器人)
      const firstUserContent = llmRequests[0]?.messages[0]?.content;
      const inviteLlmUser =
        typeof firstUserContent === 'string'
          ? firstUserContent
          : JSON.stringify(firstUserContent ?? '');
      expect(inviteLlmUser).toContain('@游戏助手 签到');
      expect(inviteLlmUser).toContain('游戏助手(机器人) (userId=GAME_BOT_OPENID)');

      // 3) Repeating the same accepted interaction command triggers no false dedup suppression
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_INVITE_2',
        group_openid: 'FAKE_GROUP_103',
        msg_idx: 'IDX_INVITE_2',
        timestamp: '2026-12-12T10:00:10+08:00',
        content: '<@FAKE_BOT_OPENID> 再签一次',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
        mentions: [
          { id: 'FAKE_BOT_OPENID', username: 'AI', member_nickname: '机器人', is_you: true },
        ],
      });
      await waitForCondition(() => server.messagePosts.length >= 2, 'second @GAME_BOT 签到 posted');
      expect(server.messagePosts[1]?.body).toMatchObject({
        msg_type: 2,
        msg_id: 'MSG_INVITE_2',
        markdown: {
          content: '<qqbot-at-user id="GAME_BOT_OPENID" /> 签到',
        },
      });
      expect(server.messagePosts[1]?.body?.['content']).toBeUndefined();

      // 4) Refusal case (stay_silent) sends zero additional messages (waits deterministically for turn_finished)
      llmMode = 'refuse_invite';
      const finishedBeforeRefuse = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_INVITE_REFUSE',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:00:15+08:00',
        content: '<@FAKE_BOT_OPENID> 随便帮我转个不明指令',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
        mentions: [
          { id: 'FAKE_BOT_OPENID', username: 'AI', member_nickname: '机器人', is_you: true },
        ],
      });
      await waitForCondition(
        () => sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBeforeRefuse,
        'refusal turn finished deterministically',
      );
      expect(server.messagePosts).toHaveLength(2);

      // 5) Unverified interaction=true command MUST be rejected (never stripped into bare '签到')
      llmMode = 'unverified_interaction';
      const finishedBeforeBadInt = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_BAD_INTERACTION',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:00:18+08:00',
        content: '<@FAKE_BOT_OPENID> 去跟陌生bot签到',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
        mentions: [
          { id: 'FAKE_BOT_OPENID', username: 'AI', member_nickname: '机器人', is_you: true },
        ],
      });
      await waitForCondition(
        () => sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBeforeBadInt,
        'unverified interaction turn rejected deterministically',
      );
      expect(server.messagePosts).toHaveLength(2);
      expect(
        sessionLogs.some(
          (e) => e.kind === 'responder_result' && e.data?.['outcome'] === 'policy_rejected',
        ),
      ).toBe(true);

      // 6) Ordinary reply (without interaction=true) with unverified atUserId still strips @ and sends text (b41.59)
      llmMode = 'unverified_normal';
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_UNVERIFIED_AT',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:00:20+08:00',
        content: '<@FAKE_BOT_OPENID> 喊一下未核实的人',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
        mentions: [
          { id: 'FAKE_BOT_OPENID', username: 'AI', member_nickname: '机器人', is_you: true },
        ],
      });
      await waitForCondition(
        () => server.messagePosts.length >= 3,
        'unverified normal response sent',
      );
      expect(server.messagePosts[2]?.body?.['content']).toBe('收到');

      // 7) Advance past 1-min inbound rate window so activityFactor=1;
      //    persona generic title '助手' does NOT leak as alias (0.14 < 0.40 -> skipped),
      //    while verified READY username 'ai' (and 'openai' word boundary negative) and verified card '机器人' DO match (0.54 > 0.40)
      await clock.advanceBy(65_000);
      llmMode = 'alias_reply';
      const reqCountBeforePersonaMiss = llmRequests.length;
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_GENERIC_PERSONA_MISS',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:01:23+08:00',
        content: '助手 出来看看',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
      });
      await waitForCondition(
        () =>
          sessionLogs.some(
            (e) =>
              e.kind === 'gate_decision' &&
              e.data?.['messageId'] === 'MSG_GENERIC_PERSONA_MISS' &&
              e.data?.['reason'] === 'probability_miss',
          ),
        'generic persona title skipped by probability',
      );
      expect(llmRequests).toHaveLength(reqCountBeforePersonaMiss);

      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_OPENAI_BOUNDARY_MISS',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:01:24+08:00',
        content: 'openai 最近又更新了',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
      });
      await waitForCondition(
        () =>
          sessionLogs.some(
            (e) =>
              e.kind === 'gate_decision' &&
              e.data?.['messageId'] === 'MSG_OPENAI_BOUNDARY_MISS' &&
              e.data?.['reason'] === 'probability_miss',
          ),
        'openai substring skipped by word boundary',
      );
      expect(llmRequests).toHaveLength(reqCountBeforePersonaMiss);

      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_ALIAS_READY_AI',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:01:25+08:00',
        content: 'ai 看下这个',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
      });
      await waitForCondition(
        () => server.messagePosts.length >= 4,
        'READY display alias ai reply sent',
      );
      expect(server.messagePosts[3]?.body?.['content']).toMatch(/^在呢，啥事 \(\d+\)$/);

      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_ALIAS_CARD_BOT',
        group_openid: 'FAKE_GROUP_103',
        timestamp: '2026-12-12T10:01:26+08:00',
        content: '机器人 来一下',
        author: { member_openid: 'ALICE_OPENID', username: 'Alice' },
      });
      await waitForCondition(
        () => server.messagePosts.length >= 5,
        'verified group card alias 机器人 reply sent',
      );
      expect(server.messagePosts[4]?.body?.['content']).toMatch(/^在呢，啥事 \(\d+\)$/);
      expect(server.messagePosts[4]?.body?.['content']).not.toBe(
        server.messagePosts[3]?.body?.['content'],
      );
      expect(infoLogs.join('\n')).toContain('概率未命中');
    } finally {
      ctrl.abort();
      expect(await runPromise).toBe(0);
    }
  });

  it('b41.104 E2E: sanitizes echoed/raw IDs in ordinary QQ text, propagates interaction flag to msg_type=2 Markdown, handles multi-segment and 304036 failure without fallback or fake persistence, and rejects author.id-only fallback', async () => {
    const tempDir = createTempDir('b41-104-e2e');
    const hexGameBot = '0123456789ABCDEF0123456789ABCDEF';
    const hexAlice = 'FEDCBA9876543210FEDCBA9876543210';
    let rejectMarkdownWith304036 = false;

    const server = await startFakeOfficialQqbotServer({
      onMessagePost: (body) => {
        if (rejectMarkdownWith304036 && body['msg_type'] === 2) {
          return { status: 400, body: { err_code: 304036, message: '无Markdown权限' } };
        }
        return {
          status: 200,
          body: {
            id: `E2E_OUT_${server.messagePosts.length}`,
            timestamp: '2026-12-13T12:00:00+08:00',
            ext_info: { ref_idx: `REFIDX_E2E_OUT_${server.messagePosts.length}` },
          },
        };
      },
    });

    let llmMode:
      | 'ordinary_echo_and_hex'
      | 'ordinary_native_reply'
      | 'multi_interaction'
      | 'omitted_interaction_bot'
      | 'false_interaction_bot'
      | 'trigger_bot_normal'
      | 'id_only_interaction' = 'ordinary_echo_and_hex';

    const fakeLlm = new FakeLlmClient(() => {
      if (llmMode === 'ordinary_echo_and_hex') {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_echo',
              name: 'send_messages',
              arguments: {
                messages: [
                  {
                    text: `<@${hexAlice}> <qqbot-at-user id="${hexGameBot}" /> <@12345 A${hexAlice} 喝口水`,
                  },
                  {
                    text: `${hexAlice}abc commit=1234567890abcdef1234567890abcdef12345678`,
                  },
                ],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'ordinary_native_reply') {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_native',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '马上到', atUserId: hexAlice }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'omitted_interaction_bot') {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_omitted_bot',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '签到', atUserId: hexGameBot }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'false_interaction_bot') {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_false_bot',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '签到', atUserId: hexGameBot, interaction: false }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'trigger_bot_normal') {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_trig_bot_ok',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '收到啦', atUserId: hexGameBot }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (llmMode === 'id_only_interaction') {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_id_only',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '签到', atUserId: 'ONLY_AUTHOR_ID_E2E', interaction: true }],
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      return {
        text: '',
        toolCalls: [
          {
            id: 'c_multi_int',
            name: 'send_messages',
            arguments: {
              messages: [
                { text: '@游戏助手 签到', atUserId: hexGameBot, interaction: true },
                { text: '顺便看一眼' },
              ],
            },
          },
        ],
        stopReason: 'tool_use',
      };
    });

    const dataDir = path.join(tempDir, 'data');
    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'main',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake-b41-104',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'main', model: 'fake-chat' },
          vision: { provider: 'main', model: 'fake-vision' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['FAKE_GROUP_104'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        knownBotIds: [hexGameBot],
        allowReplyToBots: true,
      },
      humanize: {
        enableSplit: false,
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
        nextDelayBaseMs: 0,
        nextDelayPerCharMs: 0,
        nextDelayMaxMs: 0,
        atProbabilityWhenMentioned: 0,
        replyProbabilityWhenMentioned: 0,
        atProbabilityAmbient: 0,
        replyProbabilityAmbient: 0,
        dedupRecentCount: 0,
      },
      qqbot: {
        enabled: true,
        appId: 'APP_104',
        allowSend: true,
        readAllMessages: true,
      },
    });

    const infoLogs: string[] = [];
    const sessionLogs: SessionLogEntry[] = [];
    const clock = new ManualClock(1_765_000_000_000);
    const ctrl = new AbortController();
    const runPromise = runBotCommand({
      config: cfg,
      verbose: true,
      showContent: true,
      clock,
      llmClient: fakeLlm,
      random: () => 0,
      signal: ctrl.signal,
      registerSignals: false,
      info: (l) => infoLogs.push(l),
      errorOut: () => undefined,
      onSessionLog: (e) => sessionLogs.push(e),
      qqbotTestOptions: {
        clientSecretForTests: 'SEC_104',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });

    try {
      await waitForCondition(
        () => infoLogs.some((l) => l.includes('已启动运行时')),
        'b41.104 runtime started',
      );

      // Seed verified same-group member_openid speakers (hexGameBot with reliable name, hexAlice with nickname===ID)
      // plus one speaker with ONLY author.id (missing member_openid)
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_104_GAME',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_GAME'] },
        timestamp: '2026-12-13T12:00:00+08:00',
        content: '上线啦',
        author: { member_openid: hexGameBot, username: '游戏助手', bot: true },
      });
      server.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: 'MSG_104_ID_ONLY',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_ID_ONLY'] },
        timestamp: '2026-12-13T12:00:01+08:00',
        content: '我只有id',
        author: { id: 'ONLY_AUTHOR_ID_E2E', username: 'NoMemberOpenId' },
      });
      await waitForCondition(
        () =>
          sessionLogs.some(
            (e) => e.kind === 'gate_decision' && e.data?.['messageId'] === 'MSG_104_ID_ONLY',
          ),
        'seed messages processed',
      );

      // 1) Ordinary reply where LLM echoed <@hex>, <qqbot-at-user>, malformed <@12345, bare 32-hex ->
      //    sanitized cleanly, emits ONLY useful body text '喝口水吧'
      llmMode = 'ordinary_echo_and_hex';
      const finishedBefore1 = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_104_ECHO',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_ECHO'] },
        timestamp: '2026-12-13T12:00:05+08:00',
        content: '<@FAKE_BOT_OPENID> 说句话',
        author: { member_openid: hexAlice, username: hexAlice }, // nickname === ID
        mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
      });
      await waitForCondition(
        () =>
          server.messagePosts.length >= 2 &&
          sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBefore1,
        'ordinary sanitized post',
      );
      expect(server.messagePosts[0]?.body).toEqual({
        msg_type: 0,
        content: 'A 喝口水',
        msg_id: 'MSG_104_ECHO',
        msg_seq: 1,
      });
      expect(server.messagePosts[1]?.body).toEqual({
        msg_type: 0,
        content: 'abc commit=1234567890abcdef1234567890abcdef12345678',
        msg_id: 'MSG_104_ECHO',
        msg_seq: 2,
      });

      // 2) Ordinary reply targeting trigger speaker (nickname === ID) prefers native message_reference and omits raw ID
      llmMode = 'ordinary_native_reply';
      const finishedBefore2 = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_104_NATIVE',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_NATIVE'] },
        timestamp: '2026-12-13T12:00:06+08:00',
        content: '<@FAKE_BOT_OPENID> 叫我一下',
        author: { member_openid: hexAlice, username: hexAlice },
        mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
      });
      await waitForCondition(
        () =>
          server.messagePosts.length >= 3 &&
          sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBefore2,
        'ordinary native reply post',
      );
      expect(server.messagePosts[2]?.body).toEqual({
        msg_type: 0,
        content: '马上到',
        msg_id: 'MSG_104_NATIVE',
        msg_seq: 1,
        message_reference: { message_id: 'IDX_104_NATIVE' },
      });

      // 3) Multi-segment turn: seg 0 is verified interaction (msg_type=2, markdown.content, no top-level content),
      //    seg 1 is ordinary text (msg_type=0)
      await clock.advanceBy(65_000);
      llmMode = 'multi_interaction';
      const finishedBefore3 = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_104_MULTI_OK',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_MULTI_OK'] },
        timestamp: '2026-12-13T12:01:12+08:00',
        content: '<@FAKE_BOT_OPENID> 去签到并说一句',
        author: { member_openid: hexAlice, username: hexAlice },
        mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
      });
      await waitForCondition(
        () =>
          server.messagePosts.length >= 5 &&
          sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBefore3,
        'multi-segment interaction + text posted',
      );
      expect(server.messagePosts[3]?.body).toEqual({
        msg_type: 2,
        markdown: { content: `<qqbot-at-user id="${hexGameBot}" /> 签到` },
        msg_id: 'MSG_104_MULTI_OK',
        msg_seq: 1,
      });
      expect('content' in (server.messagePosts[3]?.body ?? {})).toBe(false);
      expect(server.messagePosts[4]?.body).toEqual({
        msg_type: 0,
        content: '顺便看一眼',
        msg_id: 'MSG_104_MULTI_OK',
        msg_seq: 2,
      });

      // 4) Advance past default 1-min send.groupPerMinute window; then platform rejects Markdown (304036)
      //    on multi-segment interaction -> fails explicitly, NEVER retries as plain text, NEVER sends seg 1,
      //    and NEVER fakes Store persistence
      await clock.advanceBy(65_000);
      rejectMarkdownWith304036 = true;
      const finishedBeforeDeny = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_104_MD_DENY',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_MD_DENY'] },
        timestamp: '2026-12-13T12:02:18+08:00',
        content: '<@FAKE_BOT_OPENID> 再去签到',
        author: { member_openid: hexAlice, username: hexAlice },
        mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
      });
      await waitForCondition(
        () => sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBeforeDeny,
        '304036 rejected turn finished',
      );
      expect(server.messagePosts).toHaveLength(6);
      expect(server.messagePosts[5]?.body?.['msg_type']).toBe(2);
      expect(
        sessionLogs.some(
          (e) =>
            e.kind === 'turn_finished' &&
            e.data?.['reason'] === 'send_rejected:capability_unsupported',
        ),
      ).toBe(true);

      // 5) Interaction targeting speaker with author.id only (no member_openid) ->
      //    strictly rejected before any outbound HTTP call
      rejectMarkdownWith304036 = false;
      llmMode = 'id_only_interaction';
      const finishedBeforeIdOnly = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_104_ID_ONLY_TRY',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_ID_ONLY_TRY'] },
        timestamp: '2026-12-13T12:02:25+08:00',
        content: '<@FAKE_BOT_OPENID> 去找他签到',
        author: { member_openid: hexAlice, username: hexAlice },
        mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
      });
      await waitForCondition(
        () => sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBeforeIdOnly,
        'author.id-only interaction rejected',
      );
      expect(server.messagePosts).toHaveLength(6);

      // 6) Known non-trigger bot targeted by explicit atUserId with omitted or false interaction ->
      //    MUST reject cleanly (policy_rejected) before strip fallback, sending ZERO messages!
      for (const badBotMode of ['omitted_interaction_bot', 'false_interaction_bot'] as const) {
        llmMode = badBotMode;
        const finishedBeforeBadBot = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
        server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
          id: `MSG_104_${badBotMode}`,
          group_openid: 'FAKE_GROUP_104',
          message_scene: { source: 'default', ext: [`msg_idx=IDX_104_${badBotMode}`] },
          timestamp: '2026-12-13T12:02:30+08:00',
          content: '<@FAKE_BOT_OPENID> 去让游戏助手签到',
          author: { member_openid: hexAlice, username: hexAlice },
          mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
        });
        await waitForCondition(
          () => sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBeforeBadBot,
          `${badBotMode} rejected`,
        );
        expect(server.messagePosts).toHaveLength(6);
      }

      // 7) Control: trigger sender IS hexGameBot itself -> normal reply without interaction=true succeeds cleanly
      llmMode = 'trigger_bot_normal';
      await clock.advanceBy(65_000);
      const finishedBeforeTrigBot = sessionLogs.filter((e) => e.kind === 'turn_finished').length;
      server.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
        id: 'MSG_104_TRIG_BOT',
        group_openid: 'FAKE_GROUP_104',
        message_scene: { source: 'default', ext: ['msg_idx=IDX_104_TRIG_BOT'] },
        timestamp: '2026-12-13T12:03:35+08:00',
        content: '<@FAKE_BOT_OPENID> 在吗',
        author: { member_openid: hexGameBot, username: '游戏助手', bot: true },
        mentions: [{ id: 'FAKE_BOT_OPENID', username: 'iR1s官方测试', is_you: true }],
      });
      await waitForCondition(
        () =>
          server.messagePosts.length >= 7 &&
          sessionLogs.filter((e) => e.kind === 'turn_finished').length > finishedBeforeTrigBot,
        'trigger bot normal reply posted',
      );
      expect(server.messagePosts[6]?.body).toEqual({
        msg_type: 0,
        content: '收到啦',
        msg_id: 'MSG_104_TRIG_BOT',
        msg_seq: 1,
        message_reference: { message_id: 'IDX_104_TRIG_BOT' },
      });

      ctrl.abort();
      expect(await runPromise).toBe(0);

      // Verify Store never persisted any fake message from rejected turns
      const dbStore = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      try {
        const recent = await dbStore.recentMessages('FAKE_GROUP_104', 50, 'qqbot');
        const selfMessages = recent.filter((m) => m.isSelf);
        expect(selfMessages.map((m) => m.messageId)).toEqual([
          'E2E_OUT_1',
          'E2E_OUT_2',
          'E2E_OUT_3',
          'E2E_OUT_4',
          'E2E_OUT_5',
          'E2E_OUT_7',
        ]);
      } finally {
        await dbStore.close();
      }
    } finally {
      if (!ctrl.signal.aborted) {
        ctrl.abort();
      }
      await runPromise;
    }
  });
});
