import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import { runBotCommand } from '../src/cli/run.js';
import {
  APP_SLUG,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultHumanizeConfig,
  loadConfig,
} from '../src/config/index.js';
import { UnknownOutcomeError } from '../src/core/adapter.js';
import type { SessionLogEntry } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { DefaultStickerSelector } from '../src/media/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_NOW = 1_765_000_000_000;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

function createTempDir(prefix = 'sticker-send'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makePng(label = 'sticker-png'): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(label, 'utf8'),
  ]);
}

function makeJpg(label = 'sticker-jpg'): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(label, 'utf8')]);
}

function makeWebp(label = 'sticker-webp'): Buffer {
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.from(label, 'utf8'),
  ]);
}

function makeValidGif(label = 'sticker-gif'): Buffer {
  const id = label.charCodeAt(0) & 0xff;
  return Buffer.concat([
    Buffer.from('GIF89a', 'ascii'),
    Buffer.from([0x02, 0x00, 0x02, 0x00, 0x10, 0x00, 0x00]),
    Buffer.from([
      0x2c,
      0x00,
      0x00,
      0x00,
      0x00,
      0x02,
      0x00,
      0x02,
      0x00,
      0x00,
      0x02,
      0x03,
      0x44,
      id,
      0,
      0x00,
    ]),
    Buffer.from([
      0x2c,
      0x00,
      0x00,
      0x00,
      0x00,
      0x02,
      0x00,
      0x02,
      0x00,
      0x00,
      0x02,
      0x03,
      0x44,
      id,
      1,
      0x00,
    ]),
    Buffer.from([0x3b]),
  ]);
}

class FakeLlmClient implements LlmClient {
  public readonly provider = 'fake-openai';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';
  public readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    req: LlmChatRequest,
    idx: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler: (req: LlmChatRequest, idx: number) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return this.handler(request, this.requests.length - 1);
  }
}

function getSendMessagesStickerEnum(req: LlmChatRequest): string[] | undefined {
  const sendTool = req.tools?.find((t) => t.name === 'send_messages');
  const props = sendTool?.parameters?.['properties'] as Record<string, unknown> | undefined;
  const stickerProp = props?.['sticker'] as { enum?: string[] } | undefined;
  return stickerProp?.enum;
}

function getSendMessagesMinItems(req: LlmChatRequest): number | undefined {
  const sendTool = req.tools?.find((t) => t.name === 'send_messages');
  const props = sendTool?.parameters?.['properties'] as Record<string, unknown> | undefined;
  const msgsProp = props?.['messages'] as { minItems?: number } | undefined;
  return msgsProp?.minItems;
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`等待条件超时: ${label}`);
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

async function seedSticker(params: {
  store: SqliteStore;
  stickersDir: string;
  bytes: Buffer;
  mime: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  ext: 'jpg' | 'png' | 'gif' | 'webp';
  caption: string | null;
  emotions: readonly string[];
  platform: 'sim' | 'qqbot';
  groupId: string;
  collectedAt?: number;
  writeFile?: boolean;
}): Promise<{ hash: string; filePath: string }> {
  mkdirSync(params.stickersDir, { recursive: true });
  const hash = sha256Hex(params.bytes);
  const filePath = path.join(params.stickersDir, `${hash}.${params.ext}`);
  if (params.writeFile !== false) {
    writeFileSync(filePath, params.bytes);
  }
  await params.store.upsertSticker({
    hash,
    mime: params.mime,
    ext: params.ext,
    size: params.bytes.byteLength,
    localPath: filePath,
    caption: params.caption,
    category: 'sticker',
    emotions: params.emotions,
    segmentType: 'sticker',
    sourceKind: 'image_sticker',
    isAnimated: params.mime === 'image/gif',
    platform: params.platform,
    groupId: params.groupId,
    collectedAt: params.collectedAt ?? BASE_NOW - 1_000_000,
  });
  return { hash, filePath };
}

interface RecordedHttpCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

type FakeRouteResult = {
  readonly status: number;
  readonly body: unknown;
};

type FakeStickerSendHandlers = {
  onFilePost?: (
    reqBody: Record<string, unknown>,
    call: RecordedHttpCall,
    index: number,
  ) => FakeRouteResult | Promise<FakeRouteResult>;
  onMessagePost?: (
    reqBody: Record<string, unknown>,
    call: RecordedHttpCall,
    index: number,
  ) => FakeRouteResult | Promise<FakeRouteResult>;
};

let sharedStickerServerPromise: Promise<{
  reset: (handlers?: FakeStickerSendHandlers) => {
    apiBaseUrl: string;
    httpCalls: RecordedHttpCall[];
    filePosts: RecordedHttpCall[];
    messagePosts: RecordedHttpCall[];
    wsClients: WebSocket[];
    pushGroupMessage: (params: {
      groupId: string;
      messageId: string;
      userId: string;
      nickname?: string;
      content: string;
      mentionBot?: boolean;
      timestampMs?: number;
    }) => void;
    close: () => Promise<void>;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedStickerQqbotServer() {
  const httpCalls: RecordedHttpCall[] = [];
  const filePosts: RecordedHttpCall[] = [];
  const messagePosts: RecordedHttpCall[] = [];
  const wsClients: WebSocket[] = [];
  let seq = 1;
  let currentHandlers: FakeStickerSendHandlers | undefined;

  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const wssAddr = wss.address();
  if (wssAddr === null || typeof wssAddr === 'string') {
    throw new Error('Unexpected wss addr');
  }
  const wsUrl = `ws://127.0.0.1:${wssAddr.port}/websocket`;

  wss.on('connection', (ws) => {
    wsClients.push(ws);
    ws.send(JSON.stringify({ op: QQBOT_OP_HELLO, d: { heartbeat_interval: 60_000 } }));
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
              session_id: 'fake-sticker-send-session',
              user: { id: 'FAKE_BOT_OPENID', username: 'iR1s测试', bot: true },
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
          body: parsedBody,
        };
        httpCalls.push(call);

        if (req.method === 'POST' && reqPath === '/app/getAppAccessToken') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: 'FAKE_ACCESS_TOKEN', expires_in: 7200 }));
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
                  file_uuid: `FILE_UUID_${idx}`,
                  file_info: `FILE_INFO_${idx}`,
                  ttl: 120,
                },
              };
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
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
                  id: `OUT_MSG_${idx}`,
                  timestamp: new Date(BASE_NOW + idx * 1000).toISOString(),
                },
              };
          res.writeHead(result.status, { 'Content-Type': 'application/json' });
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

  const clearState = (handlers?: FakeStickerSendHandlers): void => {
    for (const ws of wss.clients) {
      ws.terminate();
    }
    wsClients.length = 0;
    httpCalls.length = 0;
    filePosts.length = 0;
    messagePosts.length = 0;
    seq = 1;
    currentHandlers = handlers;
  };

  return {
    reset: (handlers?: FakeStickerSendHandlers) => {
      clearState(handlers);
      const serverObj = {
        apiBaseUrl,
        httpCalls,
        filePosts,
        messagePosts,
        wsClients,
        pushGroupMessage: (params: {
          groupId: string;
          messageId: string;
          userId: string;
          nickname?: string;
          content: string;
          mentionBot?: boolean;
          timestampMs?: number;
        }) => {
          const ws = wsClients[wsClients.length - 1];
          if (!ws) throw new Error('No WS client');
          seq += 1;
          ws.send(
            JSON.stringify({
              op: QQBOT_OP_DISPATCH,
              s: seq,
              t: 'GROUP_MESSAGE_CREATE',
              d: {
                id: params.messageId,
                group_openid: params.groupId,
                timestamp: new Date(params.timestampMs ?? BASE_NOW).toISOString(),
                content: params.content,
                ...(params.mentionBot
                  ? { mentions: [{ id: 'FAKE_BOT_OPENID', is_you: true, username: 'iR1s测试' }] }
                  : {}),
                author: {
                  member_openid: params.userId,
                  username: params.nickname ?? '群友甲',
                },
              },
            }),
          );
        },
        close: () => {
          clearState(undefined);
          return Promise.resolve();
        },
      };
      cleanups.push(() => serverObj.close());
      return serverObj;
    },
    shutdown: async () => {
      clearState(undefined);
      httpServer.closeAllConnections();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

afterAll(async () => {
  if (sharedStickerServerPromise !== null) {
    const shared = await sharedStickerServerPromise;
    sharedStickerServerPromise = null;
    await shared.shutdown();
  }
});

async function startFakeQqbotServer(handlers?: FakeStickerSendHandlers) {
  if (sharedStickerServerPromise === null) {
    sharedStickerServerPromise = createSharedStickerQqbotServer();
  }
  const shared = await sharedStickerServerPromise;
  return shared.reset(handlers);
}

describe('M3-4 sticker send', () => {
  it('config defaults to stickers.send.enabled=false and supports env overrides', () => {
    const tempDir = createTempDir('cfg');
    const cfgPath = path.join(tempDir, 'min.yaml');
    writeFileSync(
      cfgPath,
      `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake-only
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: v1
`,
      'utf8',
    );

    const minLoaded = loadConfig({ configPath: cfgPath, env: {} });
    expect(minLoaded.config.stickers.send).toEqual({
      enabled: false,
      cooldownMs: 60_000,
      allowGif: true,
    });

    const envLoaded = loadConfig({
      configPath: cfgPath,
      env: {
        IR1S_STICKERS_ENABLED: 'true',
        IR1S_STICKERS_SEND_ENABLED: 'true',
        IR1S_STICKERS_SEND_ALLOW_GIF: 'false',
        IR1S_STICKERS_SEND_COOLDOWN_MS: '15000',
      },
    });
    expect(envLoaded.config.stickers.enabled).toBe(true);
    expect(envLoaded.config.stickers.send).toEqual({
      enabled: true,
      cooldownMs: 15_000,
      allowGif: false,
    });
  });

  it('keeps tool definition, prompts, and sending identical when stickers.send.enabled=false or stickers.enabled=false', async () => {
    for (const combo of [
      { enabled: true, sendEnabled: false },
      { enabled: false, sendEnabled: true },
    ]) {
      const tempDir = createTempDir('disabled-parity');
      const dataDir = path.join(tempDir, 'data');
      const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      cleanups.push(() => store.close());

      await seedSticker({
        store,
        stickersDir: path.join(dataDir, 'stickers'),
        bytes: makePng('disabled-check'),
        mime: 'image/png',
        ext: 'png',
        caption: '开心举爪',
        emotions: ['happy'],
        platform: 'sim',
        groupId: 'g-disabled',
      });

      const clock = new ManualClock(BASE_NOW);
      const sentMessages: Array<{ groupId: string; segments: readonly unknown[] }> = [];
      const adapter = new SimAdapter({
        groupId: 'g-disabled',
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: (gid, msg) => {
          sentMessages.push({ groupId: gid, segments: msg.segments });
          return 'confirm';
        },
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'send_messages',
            arguments: { messages: [{ text: '收到啦' }] },
          },
        ],
        stopReason: 'tool_use',
      }));

      const cfg = createAppConfigWithDefaults({
        adapter: 'sim',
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
            vision: { provider: 'fake', model: 'v1' },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['g-disabled'] },
        behavior: { mentionDebounceMs: 0, cooldownMs: 0 },
        humanize: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayMaxMs: 0,
          replyProbabilityWhenMentioned: 0,
          atProbabilityWhenMentioned: 0,
        },
        stickers: { enabled: combo.enabled, send: { enabled: combo.sendEnabled } },
      });

      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: fakeLlm,
        clock,
      });
      cleanups.push(() => runtime.stop());
      await runtime.start();

      await adapter.pushInputLine('[uid:u1] 小明: @Bot 在吗');
      await advanceUntil(clock, () => sentMessages.length === 1, 'disabled parity reply sent');
      await runtime.waitForSessionsIdle();

      expect(fakeLlm.requests).toHaveLength(1);
      const req = fakeLlm.requests[0]!;
      expect(getSendMessagesStickerEnum(req)).toBeUndefined();
      expect(getSendMessagesMinItems(req)).toBe(1);
      expect(req.system).not.toContain('表情包发送：');
      expect(JSON.stringify(req.messages)).not.toContain('可用表情包情绪');
      expect(sentMessages[0]?.segments).toEqual([{ type: 'text', text: '收到啦' }]);
    }
  });

  it('filters sticker enum by format (includes GIF by default and when allowGif=true, excludes GIF when allowGif=false, never WebP), cooldown, missing file, and adapter.capabilities.canSendImage', async () => {
    // Part A: default (undefined -> true) vs allowGif=false vs allowGif=true + WebP excluded + missing file excluded + per-sticker cooldown excluded
    for (const allowGif of [undefined, false, true] as const) {
      const tempDir = createTempDir(`filter-gif-${String(allowGif ?? 'default')}`);
      const dataDir = path.join(tempDir, 'data');
      const stickersDir = path.join(dataDir, 'stickers');
      const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      cleanups.push(() => store.close());

      await seedSticker({
        store,
        stickersDir,
        bytes: makePng('png-happy'),
        mime: 'image/png',
        ext: 'png',
        caption: '开心猫猫',
        emotions: ['happy'],
        platform: 'sim',
        groupId: 'g-filter',
      });
      await seedSticker({
        store,
        stickersDir,
        bytes: makeJpg('jpg-sad'),
        mime: 'image/jpeg',
        ext: 'jpg',
        caption: '委屈猫猫',
        emotions: ['sad'],
        platform: 'sim',
        groupId: 'g-filter',
      });
      await seedSticker({
        store,
        stickersDir,
        bytes: makeValidGif('gif-funny'),
        mime: 'image/gif',
        ext: 'gif',
        caption: '搞笑动图',
        emotions: ['funny'],
        platform: 'sim',
        groupId: 'g-filter',
      });
      await seedSticker({
        store,
        stickersDir,
        bytes: makeWebp('webp-love'),
        mime: 'image/webp',
        ext: 'webp',
        caption: 'WebP贴纸',
        emotions: ['love'],
        platform: 'sim',
        groupId: 'g-filter',
      });
      // Missing on disk
      await seedSticker({
        store,
        stickersDir,
        bytes: makePng('missing-angry'),
        mime: 'image/png',
        ext: 'png',
        caption: '文件消失',
        emotions: ['angry'],
        platform: 'sim',
        groupId: 'g-filter',
        writeFile: false,
      });
      // In per-sticker cooldown
      const cooling = await seedSticker({
        store,
        stickersDir,
        bytes: makePng('cooling-shy'),
        mime: 'image/png',
        ext: 'png',
        caption: '冷却中',
        emotions: ['shy'],
        platform: 'sim',
        groupId: 'g-filter',
      });
      await store.markStickerUsed({ hash: cooling.hash, usedAt: BASE_NOW - 10_000 });

      const clock = new ManualClock(BASE_NOW);
      const adapter = new SimAdapter({
        groupId: 'g-filter',
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'check' } }],
        stopReason: 'tool_use',
      }));

      const cfg = createAppConfigWithDefaults({
        adapter: 'sim',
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
            vision: { provider: 'fake', model: 'v1' },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['g-filter'] },
        behavior: { mentionDebounceMs: 0 },
        stickers: {
          enabled: true,
          cooldownMs: 300_000,
          send:
            allowGif === undefined
              ? { enabled: true, cooldownMs: 0 }
              : { enabled: true, allowGif, cooldownMs: 0 },
        },
      });

      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: fakeLlm,
        clock,
      });
      cleanups.push(() => runtime.stop());
      await runtime.start();

      await adapter.pushInputLine('[uid:u1] 小明: @Bot 测试表情枚举');
      await advanceUntil(clock, () => fakeLlm.requests.length === 1, 'enum check completed');
      await runtime.waitForSessionsIdle();

      const stickerEnum = getSendMessagesStickerEnum(fakeLlm.requests[0]!);
      expect(stickerEnum).toEqual(
        allowGif === false ? ['happy', 'sad'] : ['happy', 'funny', 'sad'],
      );
      expect(getSendMessagesMinItems(fakeLlm.requests[0]!)).toBe(0);
    }

    // Part B: Adapter with canSendImage=false -> treated as no sendable stickers (field absent)
    {
      const tempDir = createTempDir('no-image-cap');
      const dataDir = path.join(tempDir, 'data');
      const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      cleanups.push(() => store.close());
      await seedSticker({
        store,
        stickersDir: path.join(dataDir, 'stickers'),
        bytes: makePng('cap-check'),
        mime: 'image/png',
        ext: 'png',
        caption: '开心',
        emotions: ['happy'],
        platform: 'sim',
        groupId: 'g-cap',
      });

      const clock = new ManualClock(BASE_NOW);
      const adapter = new SimAdapter({
        groupId: 'g-cap',
        clock,
        enableStdin: false,
        capabilities: { canSendImage: false },
        output: () => undefined,
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'check' } }],
        stopReason: 'tool_use',
      }));
      const cfg = createAppConfigWithDefaults({
        adapter: 'sim',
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
            vision: { provider: 'fake', model: 'v1' },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['g-cap'] },
        behavior: { mentionDebounceMs: 0 },
        stickers: { enabled: true, send: { enabled: true } },
      });
      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: fakeLlm,
        clock,
      });
      cleanups.push(() => runtime.stop());
      await runtime.start();
      await adapter.pushInputLine('[uid:u1] 小明: @Bot 看看');
      await advanceUntil(clock, () => fakeLlm.requests.length === 1, 'canSendImage=false turn');
      await runtime.waitForSessionsIdle();

      expect(getSendMessagesStickerEnum(fakeLlm.requests[0]!)).toBeUndefined();
      expect(getSendMessagesMinItems(fakeLlm.requests[0]!)).toBe(1);
    }
  });

  it('supports sticker-only, text+sticker (sticker always last, maxReplyMessages respected), per-group cooldown, out-of-enum, next-turn context [表情包: <描述>], and self exclusion', async () => {
    const tempDir = createTempDir('sim-e2e');
    const dataDir = path.join(tempDir, 'data');
    const stickersDir = path.join(dataDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    const happySticker = await seedSticker({
      store,
      stickersDir,
      bytes: makePng('e2e-happy'),
      mime: 'image/png',
      ext: 'png',
      caption: '熊猫头开心举手',
      emotions: ['happy'],
      platform: 'sim',
      groupId: 'g-1',
    });
    const funnySticker = await seedSticker({
      store,
      stickersDir,
      bytes: makeJpg('e2e-funny'),
      mime: 'image/jpeg',
      ext: 'jpg',
      caption: '柴犬憋笑',
      emotions: ['funny'],
      platform: 'sim',
      groupId: 'g-1',
    });

    const clock = new ManualClock(BASE_NOW);
    const sentRecords: Array<{
      groupId: string;
      msg: { segments: readonly unknown[]; replyTo?: string };
    }> = [];
    const adapter = new SimAdapter({
      groupId: 'g-1',
      clock,
      enableStdin: false,
      output: () => undefined,
      onSend: (groupId, msg) => {
        sentRecords.push({ groupId, msg });
        return 'confirm';
      },
    });

    const fakeLlm = new FakeLlmClient((_req, idx) => {
      if (idx === 0) {
        // Turn 1 (g-1): sticker-only
        return {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'send_messages', arguments: { messages: [], sticker: 'happy' } },
          ],
          stopReason: 'tool_use',
        };
      }
      if (idx === 1) {
        // Turn 2 (g-1 during g-1 cooldown): sticker field shouldn't appear, reply text
        return {
          text: '',
          toolCalls: [
            {
              id: 'c2',
              name: 'send_messages',
              arguments: { messages: [{ text: '哈哈我也觉得' }] },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      if (idx === 2) {
        // Turn 3 (g-2 while g-1 is still in cooldown): g-2 CAN still send a sticker + text!
        return {
          text: '',
          toolCalls: [
            {
              id: 'c3',
              name: 'send_messages',
              arguments: {
                messages: [{ text: '太草了' }],
                sticker: 'funny',
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      // Turn 4 (g-1 after cooldown): model gives out-of-enum emotion alongside text -> drops invalid sticker, keeps text
      return {
        text: '',
        toolCalls: [
          {
            id: 'c4',
            name: 'send_messages',
            arguments: { messages: [{ text: '好耶' }], sticker: 'not_allowed_emotion' },
          },
        ],
        stopReason: 'tool_use',
      };
    });

    const cfg = createAppConfigWithDefaults({
      adapter: 'sim',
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
          vision: { provider: 'fake', model: 'v1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['g-1', 'g-2'] },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxReplyMessages: 2,
      },
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayMaxMs: 0,
        nextDelayBaseMs: 0,
        nextDelayMaxMs: 0,
        mediaDelayMs: 1_000,
        replyProbabilityWhenMentioned: 0,
        atProbabilityWhenMentioned: 0,
      },
      stickers: {
        enabled: true,
        scope: 'global',
        collectFromBots: true, // Verify self-sent stickers STILL do not participate in collection/stats
        cooldownMs: 0,
        send: { enabled: true, cooldownMs: 60_000, allowGif: false },
      },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      adapter,
      store,
      llmClient: fakeLlm,
      clock,
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    // Turn 1: g-1 sticker-only
    await adapter.emitEvent({
      type: 'message.created',
      message: {
        platform: 'sim',
        groupId: 'g-1',
        messageId: 'u-m1',
        sender: { userId: 'u1', nickname: '小明' },
        timestamp: clock.now(),
        segments: [
          { type: 'at', userId: adapter.selfUserId },
          { type: 'text', text: '来个表情' },
        ],
        isSelf: false,
      },
    });
    // Wait for LLM request, verify sticker not marked used yet during 1000ms typing delay
    await advanceUntil(clock, () => fakeLlm.requests.length === 1, 'turn 1 llm called');
    expect((await store.getSticker(happySticker.hash))?.useCount).toBe(0);
    await clock.advanceBy(500);
    expect(sentRecords).toHaveLength(0);
    expect((await store.getSticker(happySticker.hash))?.useCount).toBe(0);

    await advanceUntil(clock, () => sentRecords.length === 1, 'turn 1 sticker sent');
    await runtime.waitForSessionsIdle();

    // Strictly standalone image segment with localPath, no at/reply/text, no sticker segment type
    expect(sentRecords[0]?.groupId).toBe('g-1');
    expect(sentRecords[0]?.msg.segments).toEqual([
      { type: 'image', localPath: happySticker.filePath },
    ]);
    expect(sentRecords[0]?.msg.replyTo).toBeUndefined();
    expect((await store.getSticker(happySticker.hash))?.useCount).toBe(1);
    const todayKey = new Date(clock.now() + 480 * 60_000).toISOString().slice(0, 10);
    expect(await store.getDailySendCount(todayKey)).toBe(1);

    // Turn 2: g-1 inside 60s per-group cooldown -> sticker field omitted, AND next-turn context shows [表情包: 熊猫头开心举手]
    await clock.advanceBy(10_000);
    await adapter.emitEvent({
      type: 'message.created',
      message: {
        platform: 'sim',
        groupId: 'g-1',
        messageId: 'u-m2',
        sender: { userId: 'u1', nickname: '小明' },
        timestamp: clock.now(),
        segments: [
          { type: 'at', userId: adapter.selfUserId },
          { type: 'text', text: '笑死' },
        ],
        isSelf: false,
      },
    });
    await advanceUntil(clock, () => sentRecords.length === 2, 'turn 2 text sent');
    await runtime.waitForSessionsIdle();

    const req2 = fakeLlm.requests[1]!;
    expect(getSendMessagesStickerEnum(req2)).toBeUndefined();
    const req2Content = JSON.stringify(req2.messages);
    expect(req2Content).toContain('[你(Bot)]: [表情包: 熊猫头开心举手]');

    // Turn 3: g-2 (different group!) while g-1 is STILL in cooldown -> g-2 CAN send text + sticker!
    await clock.advanceBy(1_000);
    await adapter.emitEvent({
      type: 'message.created',
      message: {
        platform: 'sim',
        groupId: 'g-2',
        messageId: 'u-m3',
        sender: { userId: 'u2', nickname: '小红' },
        timestamp: clock.now(),
        segments: [
          { type: 'at', userId: adapter.selfUserId },
          { type: 'text', text: '看看你的图' },
        ],
        isSelf: false,
      },
    });
    await advanceUntil(clock, () => sentRecords.length === 4, 'turn 3 text+sticker sent');
    await runtime.waitForSessionsIdle();

    expect(getSendMessagesStickerEnum(fakeLlm.requests[2]!)).toEqual(['happy', 'funny']);
    expect(sentRecords[2]?.msg.segments).toEqual([{ type: 'text', text: '太草了' }]);
    expect(sentRecords[3]?.msg.segments).toEqual([
      { type: 'image', localPath: funnySticker.filePath },
    ]);
    expect((await store.getSticker(funnySticker.hash))?.useCount).toBe(1);
    expect(await store.getDailySendCount(todayKey)).toBe(4); // 1 + 1 + 2 = 4

    // Turn 4: g-1 after cooldown expires -> sticker field returns; model sends invalid emotion -> stripped, text kept
    await clock.advanceBy(60_000);
    await adapter.emitEvent({
      type: 'message.created',
      message: {
        platform: 'sim',
        groupId: 'g-1',
        messageId: 'u-m4',
        sender: { userId: 'u1', nickname: '小明' },
        timestamp: clock.now(),
        segments: [
          { type: 'at', userId: adapter.selfUserId },
          { type: 'text', text: '再来一个' },
        ],
        isSelf: false,
      },
    });
    await advanceUntil(clock, () => sentRecords.length === 5, 'turn 4 text sent');
    await runtime.waitForSessionsIdle();

    expect(getSendMessagesStickerEnum(fakeLlm.requests[3]!)).toEqual(['happy', 'funny']);
    expect(sentRecords[4]?.msg.segments).toEqual([{ type: 'text', text: '好耶' }]);
    expect(await store.getDailySendCount(todayKey)).toBe(5);

    // Self-sent stickers never participated in appearance stats or re-collection
    expect(await store.getMediaAppearanceStats(happySticker.hash)).toEqual({
      appearanceCount: 0,
      distinctSenderCount: 0,
    });
    const selfEchoCollect = await runtime.stickerLibrary.enqueueEvent({
      platform: 'sim',
      groupId: 'g-1',
      messageId: 'self-echo-1',
      segmentIndex: 0,
      segmentType: 'image',
      hash: sha256Hex(makePng('brand-new-self-img')),
      mime: 'image/png',
      ext: 'png',
      size: 32,
      localPath: path.join(dataDir, 'media', 'x.png'),
      deduplicated: false,
      createdAt: clock.now(),
      senderUserId: adapter.selfUserId,
      isSelf: true,
    });
    expect(selfEchoCollect).toMatchObject({ status: 'rejected', reason: 'self_sender' });
  });

  it('drops only sticker and preserves already-sent text, refunds/avoids slot, does not call markUsed, and logs warning without groupId/path when file vanishes before send', async () => {
    const tempDir = createTempDir('vanish-before-send');
    const dataDir = path.join(tempDir, 'data');
    const stickersDir = path.join(dataDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    const sticker = await seedSticker({
      store,
      stickersDir,
      bytes: makePng('vanish-me'),
      mime: 'image/png',
      ext: 'png',
      caption: '消失猫猫',
      emotions: ['happy'],
      platform: 'sim',
      groupId: 'SECRET_GROUP_VANISH_999',
    });
    // Seed a second happy sticker to prove we do NOT retry with another sticker when the first vanishes
    const backupSticker = await seedSticker({
      store,
      stickersDir,
      bytes: makePng('backup-happy'),
      mime: 'image/png',
      ext: 'png',
      caption: '备用猫猫',
      emotions: ['happy'],
      platform: 'sim',
      groupId: 'SECRET_GROUP_VANISH_999',
    });

    const clock = new ManualClock(BASE_NOW);
    const sentSegments: Array<{ segments: readonly unknown[] }> = [];
    const logs: string[] = [];
    let selectedHashPrefix = '';
    const adapter = new SimAdapter({
      groupId: 'SECRET_GROUP_VANISH_999',
      clock,
      enableStdin: false,
      output: () => undefined,
      onSend: (_gid, msg) => {
        sentSegments.push({ segments: msg.segments });
        return 'confirm';
      },
    });
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'c1',
          name: 'send_messages',
          arguments: { messages: [{ text: '先发这段文字' }], sticker: 'happy' },
        },
      ],
      stopReason: 'tool_use',
    }));

    const cfg = createAppConfigWithDefaults({
      adapter: 'sim',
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
          vision: { provider: 'fake', model: 'v1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['SECRET_GROUP_VANISH_999'] },
      behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayMaxMs: 0,
        mediaDelayMs: 1_000,
        replyProbabilityWhenMentioned: 0,
        atProbabilityWhenMentioned: 0,
      },
      stickers: { enabled: true, send: { enabled: true, cooldownMs: 60_000 } },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      adapter,
      store,
      llmClient: fakeLlm,
      clock,
      logWriter: (line) => logs.push(line),
      onSessionLog: (entry) => {
        if (entry.kind === 'responder_result' && Array.isArray(entry.data?.['plannedTexts'])) {
          const texts = entry.data['plannedTexts'] as string[];
          const stickerEntry = texts.find((t) => t.includes('sha256='));
          const m = stickerEntry?.match(/sha256=([0-9a-f]{12})/);
          if (m?.[1]) {
            selectedHashPrefix = m[1];
          }
        }
      },
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    await adapter.pushInputLine('[uid:u1] 小明: @Bot 发一个');
    // Text is sent immediately (firstDelayMaxMs=0), while sticker sleeps 1000ms
    await advanceUntil(clock, () => sentSegments.length === 1, 'text segment sent');

    // Delete ONLY the selected sticker file during the 1000ms typing delay (backupSticker stays on disk)
    expect(selectedHashPrefix).toHaveLength(12);
    if (selectedHashPrefix === sticker.hash.slice(0, 12)) {
      unlinkSync(sticker.filePath);
    } else {
      unlinkSync(backupSticker.filePath);
    }

    await clock.advanceBy(1_000);
    await runtime.waitForSessionsIdle();

    // Only text was sent; no sticker sent; no retry swap to backup sticker
    expect(sentSegments).toHaveLength(1);
    expect(sentSegments[0]?.segments).toEqual([{ type: 'text', text: '先发这段文字' }]);

    const todayKey = new Date(clock.now() + 480 * 60_000).toISOString().slice(0, 10);
    expect(await store.getDailySendCount(todayKey)).toBe(1);
    expect((await store.getSticker(sticker.hash))?.useCount).toBe(0);
    expect((await store.getSticker(backupSticker.hash))?.useCount).toBe(0);

    const warnLine = logs.find((l) => l.includes('[warn][stickers]'));
    expect(warnLine).toBeDefined();
    expect(warnLine).toContain('sha256=');
    expect(warnLine).toContain('file_missing');
    expect(warnLine).not.toContain('SECRET_GROUP_VANISH_999');
    expect(warnLine).not.toContain(stickersDir);
    expect(warnLine).not.toContain('.png');
  });

  it('qqbot read-only (allowSend=false) performs zero upload/send requests and logs [表情包 情绪=… sha256=前12位] in --verbose', async () => {
    const server = await startFakeQqbotServer();
    const tempDir = createTempDir('qqbot-ro');
    const botDir = path.join(tempDir, 'bot');
    const dataDir = path.join(botDir, 'data');
    mkdirSync(botDir, { recursive: true });
    const secretFile = path.join(botDir, 'qqbot.secret');
    writeFileSync(secretFile, 'FAKE_RO_SECRET', 'utf8');
    const cfgPath = path.join(botDir, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
adapter: qqbot
llm:
  providers:
    - name: fake
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-fake
  slots:
    chat:
      provider: fake
      model: m1
    vision:
      provider: fake
      model: v1
store:
  dataDir: ${JSON.stringify(dataDir)}
groups:
  allowlist: ["FAKE_GROUP_RO_STICKER"]
behavior:
  mentionDebounceMs: 0
  cooldownMs: 0
humanize:
  firstDelayBaseMs: 0
  firstDelayMaxMs: 0
  mediaDelayMs: 0
qqbot:
  enabled: true
  appId: "FAKE_APP_RO"
  secretFile: ${JSON.stringify(secretFile)}
  allowSend: false
  readAllMessages: true
stickers:
  enabled: true
  send:
    enabled: true
`,
      'utf8',
    );

    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    const stickerBytes = makePng('ro-sticker');
    const seeded = await seedSticker({
      store,
      stickersDir: path.join(dataDir, 'stickers'),
      bytes: stickerBytes,
      mime: 'image/png',
      ext: 'png',
      caption: '只读模式猫猫',
      emotions: ['happy'],
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_RO_STICKER',
    });
    await store.close();

    const clock = new ManualClock(BASE_NOW);
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'c_ro_sticker',
          name: 'send_messages',
          arguments: { messages: [], sticker: 'happy' },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
    }));

    const infoLogs: string[] = [];
    const errorLogs: string[] = [];
    const ctrl = new AbortController();

    const runPromise = runBotCommand({
      configPath: cfgPath,
      verbose: true,
      clock,
      llmClient: fakeLlm,
      signal: ctrl.signal,
      registerSignals: false,
      info: (l) => infoLogs.push(l),
      errorOut: (l) => errorLogs.push(l),
      qqbotTestOptions: { unsafeApiBaseUrlForTests: server.apiBaseUrl },
    });

    await waitForCondition(
      () => server.wsClients.length === 1 && infoLogs.some((l) => l.includes('已启动运行时')),
      'qqbot ro started',
    );

    server.pushGroupMessage({
      groupId: 'FAKE_GROUP_RO_STICKER',
      messageId: 'MSG_RO_STICKER_1',
      userId: 'U_RO_1',
      content: '<@FAKE_BOT_OPENID> 发个表情看看',
      mentionBot: true,
    });

    await waitForCondition(
      () => infoLogs.some((l) => l.includes('capability_unsupported')),
      'ro sticker turn settled',
    );

    ctrl.abort();
    expect(await runPromise).toBe(0);
    expect(errorLogs).toEqual([]);

    // Zero upload or message requests
    expect(server.filePosts).toHaveLength(0);
    expect(server.messagePosts).toHaveLength(0);

    const allInfo = infoLogs.join('\n');
    const expectedTag = `[表情包 情绪=happy sha256=${seeded.hash.slice(0, 12)}]`;
    expect(allInfo).toContain('想说=');
    expect(allInfo).toContain(expectedTag);

    const dbCheck = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => dbCheck.close());
    expect((await dbCheck.getSticker(seeded.hash))?.useCount).toBe(0);
    const todayKey = new Date(clock.now() + 480 * 60_000).toISOString().slice(0, 10);
    expect(await dbCheck.getDailySendCount(todayKey)).toBe(0);
  });

  it('qqbot allowSend=true executes /files (file_data base64) + msg_type=7, adds only <dataDir>/stickers to allowedMediaRoots, calls markUsed only after confirm, counts 1, and renders next-turn context', async () => {
    let releaseMsgPost!: () => void;
    let notifyMsgPostArrived!: () => void;
    const msgPostArrived = new Promise<void>((resolve) => {
      notifyMsgPostArrived = resolve;
    });
    const msgPostGate = new Promise<void>((resolve) => {
      releaseMsgPost = resolve;
    });

    const server = await startFakeQqbotServer({
      onMessagePost: async (_body, _call, idx) => {
        if (idx === 1) {
          notifyMsgPostArrived();
          await msgPostGate;
        }
        return {
          status: 200,
          body: {
            id: `QQ_OUT_${idx}`,
            timestamp: new Date(BASE_NOW + idx * 1000).toISOString(),
          },
        };
      },
    });

    const tempDir = createTempDir('qqbot-send');
    const dataDir = path.join(tempDir, 'data');
    const stickersDir = path.join(dataDir, 'stickers');
    const mediaDir = path.join(dataDir, 'media');
    mkdirSync(mediaDir, { recursive: true });
    const otherMediaPng = path.join(mediaDir, 'not-allowed.png');
    writeFileSync(otherMediaPng, makePng('media-dir-secret'));

    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    const stickerBytes = makePng('qqbot-real-sticker-bytes');
    const seeded = await seedSticker({
      store,
      stickersDir,
      bytes: stickerBytes,
      mime: 'image/png',
      ext: 'png',
      caption: '猫猫比心',
      emotions: ['love'],
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_SEND_1',
    });

    const clock = new ManualClock(BASE_NOW);
    const fakeLlm = new FakeLlmClient((_req, idx) => {
      if (idx === 0) {
        return {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'send_messages', arguments: { messages: [], sticker: 'love' } },
          ],
          stopReason: 'tool_use',
        };
      }
      return {
        text: '',
        toolCalls: [{ id: 'c2', name: 'stay_silent', arguments: { reason: 'done' } }],
        stopReason: 'tool_use',
      };
    });

    const cfg = createAppConfigWithDefaults({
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
          vision: { provider: 'fake', model: 'v1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['FAKE_GROUP_SEND_1'] },
      behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayMaxMs: 0,
        mediaDelayMs: 0,
      },
      qqbot: {
        enabled: true,
        appId: 'FAKE_APP_SEND',
        secretEnv: 'UNUSED',
        allowSend: true,
        readAllMessages: true,
        sendMode: 'passive-only',
        maxPassiveRepliesPerMsg: 5,
      },
      stickers: {
        enabled: true,
        send: { enabled: true, cooldownMs: 0 },
      },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      store,
      llmClient: fakeLlm,
      clock,
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_SECRET',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();
    await waitForCondition(() => server.wsClients.length === 1, 'qqbot ws connected');

    // mediaDir MUST still be rejected by allowedMediaRoots (only stickersDir was added!)
    await expect(
      runtime.adapter.sendGroupMessage('FAKE_GROUP_SEND_1', {
        passiveToken: 'NONEXISTENT',
        segments: [{ type: 'image', localPath: otherMediaPng }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_passive_token' });

    server.pushGroupMessage({
      groupId: 'FAKE_GROUP_SEND_1',
      messageId: 'MSG_IN_1',
      userId: 'U_SEND_1',
      content: '<@FAKE_BOT_OPENID> 来个比心表情',
      mentionBot: true,
    });

    await msgPostArrived;

    // Verify /files payload used base64 file_data AND markUsed has NOT been called before /messages confirms!
    expect(server.filePosts).toHaveLength(1);
    expect(server.filePosts[0]?.path).toBe('/v2/groups/FAKE_GROUP_SEND_1/files');
    expect(server.filePosts[0]?.body).toEqual({
      file_type: 1,
      file_name: `${seeded.hash}.png`,
      file_data: stickerBytes.toString('base64'),
      srv_send_msg: false,
    });
    expect(server.messagePosts).toHaveLength(1);
    expect(server.messagePosts[0]?.path).toBe('/v2/groups/FAKE_GROUP_SEND_1/messages');
    expect(server.messagePosts[0]?.body).toEqual({
      msg_type: 7,
      media: { file_info: 'FILE_INFO_1' },
      msg_id: 'MSG_IN_1',
      msg_seq: 1,
    });
    expect((await store.getSticker(seeded.hash))?.useCount).toBe(0);

    // Release /messages confirmation -> markUsed called, daily count = 1, passive remainingUses = 4
    releaseMsgPost();
    await waitForCondition(
      async () => ((await store.getSticker(seeded.hash))?.useCount ?? 0) === 1,
      'markUsed after confirm',
    );
    await runtime.waitForSessionsIdle();

    const todayKey = new Date(clock.now() + 480 * 60_000).toISOString().slice(0, 10);
    expect(await store.getDailySendCount(todayKey)).toBe(1);
    const passivePolicy = runtime.adapter.getSendPolicy?.('FAKE_GROUP_SEND_1', {
      passiveToken: 'MSG_IN_1',
    });
    expect(passivePolicy?.passiveToken?.remainingUses).toBe(4);

    // Next turn sees [你]: [表情包: 猫猫比心]
    await clock.advanceBy(1_000);
    server.pushGroupMessage({
      groupId: 'FAKE_GROUP_SEND_1',
      messageId: 'MSG_IN_2',
      userId: 'U_SEND_1',
      content: '<@FAKE_BOT_OPENID> 刚才发了啥',
      mentionBot: true,
      timestampMs: clock.now(),
    });
    await waitForCondition(() => fakeLlm.requests.length === 2, 'second turn llm invoked');
    await runtime.waitForSessionsIdle();

    expect(JSON.stringify(fakeLlm.requests[1]?.messages)).toContain(
      '[你(iR1s测试)]: [表情包: 猫猫比心]',
    );

    // Verify mediaDir file is STILL unauthorized even with a valid passive token
    await expect(
      runtime.adapter.sendGroupMessage('FAKE_GROUP_SEND_1', {
        passiveToken: 'MSG_IN_2',
        segments: [{ type: 'image', localPath: otherMediaPng }],
      }),
    ).rejects.toMatchObject({ reason: 'unauthorized' });
  });

  it('qqbot upload rejection drops only sticker, keeps sent text, refunds sticker slot, does not call markUsed, and logs safe warning', async () => {
    const server = await startFakeQqbotServer({
      onFilePost: () => ({
        status: 400,
        body: { code: 304025, err_code: 304025, message: 'risk control rejected' },
      }),
    });

    const tempDir = createTempDir('qqbot-upload-reject');
    const dataDir = path.join(tempDir, 'data');
    const stickersDir = path.join(dataDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    const seeded = await seedSticker({
      store,
      stickersDir,
      bytes: makePng('rejected-sticker'),
      mime: 'image/png',
      ext: 'png',
      caption: '被拒表情',
      emotions: ['happy'],
      platform: 'qqbot',
      groupId: 'SECRET_QQ_GROUP_REJ',
    });

    const clock = new ManualClock(BASE_NOW);
    const logs: string[] = [];
    const fakeLlm = new FakeLlmClient(() => ({
      text: '',
      toolCalls: [
        {
          id: 'c_rej',
          name: 'send_messages',
          arguments: { messages: [{ text: '文字能正常发出' }], sticker: 'happy' },
        },
      ],
      stopReason: 'tool_use',
    }));

    const cfg = createAppConfigWithDefaults({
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
          vision: { provider: 'fake', model: 'v1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['SECRET_QQ_GROUP_REJ'] },
      behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
      humanize: {
        ...createDefaultHumanizeConfig(),
        firstDelayBaseMs: 0,
        firstDelayMaxMs: 0,
        mediaDelayMs: 0,
        replyProbabilityWhenMentioned: 0,
        atProbabilityWhenMentioned: 0,
      },
      qqbot: {
        enabled: true,
        appId: 'FAKE_APP_REJ',
        secretEnv: 'UNUSED',
        allowSend: true,
        readAllMessages: true,
        sendMode: 'passive-only',
        maxPassiveRepliesPerMsg: 5,
      },
      stickers: { enabled: true, send: { enabled: true, cooldownMs: 60_000 } },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      store,
      llmClient: fakeLlm,
      clock,
      logWriter: (l) => logs.push(l),
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_SECRET',
        unsafeApiBaseUrlForTests: server.apiBaseUrl,
      },
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();
    await waitForCondition(() => server.wsClients.length === 1, 'qqbot ws connected');

    server.pushGroupMessage({
      groupId: 'SECRET_QQ_GROUP_REJ',
      messageId: 'MSG_REJ_1',
      userId: 'U_REJ_1',
      content: '<@FAKE_BOT_OPENID> 试试图文',
      mentionBot: true,
    });

    await waitForCondition(
      () => logs.some((l) => l.includes('[warn][stickers]')),
      'upload rejection warning logged',
    );
    await runtime.waitForSessionsIdle();

    // Text message succeeded (1 messagePost, msg_type: 0); /files failed once (no retry swap)
    expect(server.messagePosts).toHaveLength(1);
    expect(server.messagePosts[0]?.body).toMatchObject({ msg_type: 0, content: '文字能正常发出' });
    expect(server.filePosts).toHaveLength(1);

    // Daily send count = 1 (text counted, rejected sticker slot refunded)
    const todayKey = new Date(clock.now() + 480 * 60_000).toISOString().slice(0, 10);
    expect(await store.getDailySendCount(todayKey)).toBe(1);
    expect((await store.getSticker(seeded.hash))?.useCount).toBe(0);

    // Warning has sha256 prefix + reason, NO groupId, NO path
    const warnLine = logs.find((l) => l.includes('[warn][stickers]'))!;
    expect(warnLine).toContain(seeded.hash.slice(0, 12));
    expect(warnLine).toContain('risk_control');
    expect(warnLine).not.toContain('SECRET_QQ_GROUP_REJ');
    expect(warnLine).not.toContain(stickersDir);
    expect(warnLine).not.toContain('.png');
  });

  it('enforces maxReplyMessages after sentence splitting and never adds at/replyTo to sticker segment even when probabilities are 1', async () => {
    const tempDir = createTempDir('max-split-no-at');
    const dataDir = path.join(tempDir, 'data');
    const stickersDir = path.join(dataDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    const seeded = await seedSticker({
      store,
      stickersDir,
      bytes: makePng('split-cap'),
      mime: 'image/png',
      ext: 'png',
      caption: '点赞猫猫',
      emotions: ['agree'],
      platform: 'sim',
      groupId: 'g-split',
    });

    const clock = new ManualClock(BASE_NOW);
    const sentMsgs: Array<{ segments: readonly unknown[]; replyTo?: string }> = [];
    const adapter = new SimAdapter({
      groupId: 'g-split',
      clock,
      enableStdin: false,
      output: () => undefined,
      onSend: (_gid, msg) => {
        sentMsgs.push({
          segments: msg.segments,
          ...(msg.replyTo !== undefined ? { replyTo: msg.replyTo } : {}),
        });
        return 'confirm';
      },
    });
    const fakeLlm = new FakeLlmClient((_req, idx) => {
      if (idx === 0) {
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_split_1',
              name: 'send_messages',
              arguments: {
                messages: [
                  {
                    text: '第一句今天天气真不错呀。第二句我刚刚也出门逛了一圈呢。第三句顺便买了杯冰美式喝。',
                  },
                ],
                sticker: 'agree',
              },
            },
          ],
          stopReason: 'tool_use',
        };
      }
      return {
        text: '',
        toolCalls: [
          { id: 'c_split_2', name: 'send_messages', arguments: { messages: [], sticker: 'agree' } },
        ],
        stopReason: 'tool_use',
      };
    });

    const cfg = createAppConfigWithDefaults({
      adapter: 'sim',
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
          vision: { provider: 'fake', model: 'v1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['g-split'] },
      behavior: {
        ...createDefaultBehaviorConfig(),
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxReplyMessages: 3,
      },
      humanize: {
        ...createDefaultHumanizeConfig(),
        enableSplit: true,
        minSplitChars: 10,
        firstDelayBaseMs: 0,
        firstDelayMaxMs: 0,
        nextDelayBaseMs: 0,
        nextDelayMaxMs: 0,
        mediaDelayMs: 0,
        replyProbabilityWhenMentioned: 1,
        atProbabilityWhenMentioned: 1,
      },
      stickers: { enabled: true, cooldownMs: 0, send: { enabled: true, cooldownMs: 0 } },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      adapter,
      store,
      llmClient: fakeLlm,
      clock,
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    // Turn 1: 3 sentences split -> coalesced to 2 text bubbles + 1 sticker = 3 (<= maxReplyMessages=3)
    await adapter.pushInputLine('[uid:u1] 小明: @Bot 周末干嘛去了');
    await advanceUntil(clock, () => sentMsgs.length === 3, '3 segments sent');
    await runtime.waitForSessionsIdle();

    expect(sentMsgs).toHaveLength(3);
    // Anchor text got replyTo/at, sticker NEVER got replyTo or at
    expect(sentMsgs[0]?.replyTo).toBeDefined();
    expect(sentMsgs[2]).toEqual({ segments: [{ type: 'image', localPath: seeded.filePath }] });

    // Turn 2: sticker-only with replyProbability=1 & atProbability=1 -> STILL no replyTo and no at
    await clock.advanceBy(61_000);
    await adapter.pushInputLine('[uid:u1] 小明: @Bot 对吧');
    await advanceUntil(clock, () => sentMsgs.length === 4, 'sticker-only sent');
    await runtime.waitForSessionsIdle();
    expect(sentMsgs[3]).toEqual({ segments: [{ type: 'image', localPath: seeded.filePath }] });
  });

  it('lazy disk verification in computeAvailableStickerEmotions keeps disk checks O(emotions) regardless of library size while skipping invalid leading entries', async () => {
    const runWithLibrarySize = async (totalStickers: number): Promise<number> => {
      const tempDir = createTempDir(`lazy-verify-${totalStickers}`);
      const dataDir = path.join(tempDir, 'data');
      const stickersDir = path.join(dataDir, 'stickers');
      const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      cleanups.push(() => store.close());

      // Seed 1 leading invalid/missing happy sticker, then (totalStickers - 2) valid happy stickers, plus 1 valid sad sticker
      await seedSticker({
        store,
        stickersDir,
        bytes: makePng('missing-first'),
        mime: 'image/png',
        ext: 'png',
        caption: '缺失首个',
        emotions: ['happy'],
        platform: 'sim',
        groupId: 'g-lazy',
        collectedAt: BASE_NOW + totalStickers,
        writeFile: false,
      });
      for (let i = 0; i < totalStickers - 2; i += 1) {
        await seedSticker({
          store,
          stickersDir,
          bytes: makePng(`happy-${i}`),
          mime: 'image/png',
          ext: 'png',
          caption: `开心-${i}`,
          emotions: ['happy'],
          platform: 'sim',
          groupId: 'g-lazy',
          collectedAt: BASE_NOW + i,
        });
      }
      await seedSticker({
        store,
        stickersDir,
        bytes: makeJpg('sad-one'),
        mime: 'image/jpeg',
        ext: 'jpg',
        caption: '唯一委屈',
        emotions: ['sad'],
        platform: 'sim',
        groupId: 'g-lazy',
        collectedAt: BASE_NOW - 10,
      });

      const clock = new ManualClock(BASE_NOW + 10_000);
      const adapter = new SimAdapter({
        groupId: 'g-lazy',
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'done' } }],
        stopReason: 'tool_use',
      }));
      const cfg = createAppConfigWithDefaults({
        adapter: 'sim',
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
            vision: { provider: 'fake', model: 'v1' },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['g-lazy'] },
        behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0 },
        stickers: { enabled: true, send: { enabled: true, cooldownMs: 0 } },
      });

      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: fakeLlm,
        clock,
      });
      cleanups.push(() => runtime.stop());
      await runtime.start();

      const spy = vi.spyOn(
        DefaultStickerSelector.prototype as unknown as {
          verifyStickerFileOnDisk: (...args: unknown[]) => Promise<string | null>;
        },
        'verifyStickerFileOnDisk',
      );
      try {
        await adapter.pushInputLine('[uid:u1] 小明: @Bot 测试惰性校验');
        await advanceUntil(clock, () => fakeLlm.requests.length === 1, 'lazy enum turn');
        await runtime.waitForSessionsIdle();

        expect(getSendMessagesStickerEnum(fakeLlm.requests[0]!)).toEqual(['happy', 'sad']);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };

    const checksFor10 = await runWithLibrarySize(10);
    const checksFor80 = await runWithLibrarySize(80);
    // 1 missing happy + 1 valid happy + 1 valid sad = 3 disk checks regardless of 10 vs 80 stickers!
    expect(checksFor10).toBe(3);
    expect(checksFor80).toBe(3);
  });

  it('starts per-group cooldown on unknown sticker outcome without calling markUsed', async () => {
    const tempDir = createTempDir('unknown-cooldown');
    const dataDir = path.join(tempDir, 'data');
    const stickersDir = path.join(dataDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    const seeded = await seedSticker({
      store,
      stickersDir,
      bytes: makePng('unknown-outcome'),
      mime: 'image/png',
      ext: 'png',
      caption: '不确定猫猫',
      emotions: ['happy'],
      platform: 'sim',
      groupId: 'SECRET_GROUP_UNK',
    });

    const clock = new ManualClock(BASE_NOW);
    const logs: string[] = [];
    const adapter = new SimAdapter({
      groupId: 'SECRET_GROUP_UNK',
      clock,
      enableStdin: false,
      output: () => undefined,
      onSend: () => new UnknownOutcomeError({ reason: 'timeout_or_disconnect' }),
    });
    const fakeLlm = new FakeLlmClient((_req, idx) => {
      if (idx === 0) {
        return {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'send_messages', arguments: { messages: [], sticker: 'happy' } },
          ],
          stopReason: 'tool_use',
        };
      }
      return {
        text: '',
        toolCalls: [{ id: 'c2', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      };
    });

    const cfg = createAppConfigWithDefaults({
      adapter: 'sim',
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
          vision: { provider: 'fake', model: 'v1' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['SECRET_GROUP_UNK'] },
      behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
      humanize: { ...createDefaultHumanizeConfig(), mediaDelayMs: 0 },
      stickers: { enabled: true, cooldownMs: 0, send: { enabled: true, cooldownMs: 60_000 } },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      adapter,
      store,
      llmClient: fakeLlm,
      clock,
      logWriter: (l) => logs.push(l),
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    await adapter.pushInputLine('[uid:u1] 小明: @Bot 发个图');
    await advanceUntil(
      clock,
      () => logs.some((l) => l.includes('[warn][stickers]')),
      'unknown outcome warning logged',
    );
    await runtime.waitForSessionsIdle();

    // markUsed NOT called on unknown
    expect((await store.getSticker(seeded.hash))?.useCount).toBe(0);
    const warnLine = logs.find((l) => l.includes('[warn][stickers]'))!;
    expect(warnLine).toContain(seeded.hash.slice(0, 12));
    expect(warnLine).not.toContain('SECRET_GROUP_UNK');

    // Inside 60s cooldown -> next turn MUST NOT expose sticker field!
    await clock.advanceBy(10_000);
    await adapter.pushInputLine('[uid:u1] 小明: @Bot 再试一次');
    await advanceUntil(
      clock,
      () => fakeLlm.requests.length === 2,
      'second turn inside unknown cooldown',
    );
    await runtime.waitForSessionsIdle();
    expect(getSendMessagesStickerEnum(fakeLlm.requests[1]!)).toBeUndefined();

    // After 60s cooldown -> sticker field returns
    await clock.advanceBy(60_000);
    await adapter.pushInputLine('[uid:u1] 小明: @Bot 冷却过了吧');
    await advanceUntil(clock, () => fakeLlm.requests.length === 3, 'third turn after cooldown');
    await runtime.waitForSessionsIdle();
    expect(getSendMessagesStickerEnum(fakeLlm.requests[2]!)).toEqual(['happy']);
  });

  it('emits [warn][stickers] without groupId/path when sticker is dropped by passive token truncation or group minute rate limit, and logs sanitized_sticker reason', async () => {
    // Part A: Passive token budget truncation (remainingUses=1 with [text, sticker])
    {
      const tempDir = createTempDir('passive-trunc-warn');
      const dataDir = path.join(tempDir, 'data');
      const stickersDir = path.join(dataDir, 'stickers');
      const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      cleanups.push(() => store.close());

      const seeded = await seedSticker({
        store,
        stickersDir,
        bytes: makePng('passive-trunc'),
        mime: 'image/png',
        ext: 'png',
        caption: '被动截断',
        emotions: ['happy'],
        platform: 'sim',
        groupId: 'SECRET_PASSIVE_GRP',
      });

      const clock = new ManualClock(BASE_NOW);
      const logs: string[] = [];
      const sentMsgs: Array<{ segments: readonly unknown[] }> = [];
      const adapter = new SimAdapter({
        groupId: 'SECRET_PASSIVE_GRP',
        clock,
        enableStdin: false,
        sendPolicy: {
          mode: 'passive-only',
          passiveToken: { token: 'm-p1', expiresAt: BASE_NOW + 60_000, remainingUses: 1 },
        },
        output: () => undefined,
        onSend: (_gid, msg) => {
          sentMsgs.push({ segments: msg.segments });
          return 'confirm';
        },
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'c_pt',
            name: 'send_messages',
            arguments: { messages: [{ text: '只能发文字' }], sticker: 'happy' },
          },
        ],
        stopReason: 'tool_use',
      }));
      const cfg = createAppConfigWithDefaults({
        adapter: 'sim',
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
            vision: { provider: 'fake', model: 'v1' },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['SECRET_PASSIVE_GRP'] },
        behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
        humanize: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayMaxMs: 0,
          mediaDelayMs: 0,
          replyProbabilityWhenMentioned: 0,
          atProbabilityWhenMentioned: 0,
        },
        stickers: { enabled: true, send: { enabled: true, cooldownMs: 0 } },
      });

      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: fakeLlm,
        clock,
        logWriter: (l) => logs.push(l),
      });
      cleanups.push(() => runtime.stop());
      await runtime.start();

      await adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'SECRET_PASSIVE_GRP',
          messageId: 'm-p1',
          sender: { userId: 'u1', nickname: '小明' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: adapter.selfUserId },
            { type: 'text', text: '测试' },
          ],
          isSelf: false,
        },
      });
      await advanceUntil(clock, () => sentMsgs.length === 1, 'passive text sent');
      await runtime.waitForSessionsIdle();

      expect(sentMsgs).toHaveLength(1);
      expect((await store.getSticker(seeded.hash))?.useCount).toBe(0);
      const warnLine = logs.find((l) => l.includes('[warn][stickers]'));
      expect(warnLine).toBeDefined();
      expect(warnLine).toContain(seeded.hash.slice(0, 12));
      expect(warnLine).toContain('passive_token_budget_truncated');
      expect(warnLine).not.toContain('SECRET_PASSIVE_GRP');
      expect(warnLine).not.toContain(stickersDir);
    }

    // Part B: Group minute rate limit (maxBotMessagesPerMinute=1 with [text, sticker]) + sanitized_sticker session log reason
    {
      const tempDir = createTempDir('group-rate-and-reason');
      const dataDir = path.join(tempDir, 'data');
      const stickersDir = path.join(dataDir, 'stickers');
      const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      cleanups.push(() => store.close());

      const seeded = await seedSticker({
        store,
        stickersDir,
        bytes: makePng('rate-drop'),
        mime: 'image/png',
        ext: 'png',
        caption: '限速截断',
        emotions: ['happy'],
        platform: 'sim',
        groupId: 'SECRET_RATE_GRP',
      });

      const clock = new ManualClock(BASE_NOW);
      const logs: string[] = [];
      const sessionLogs: SessionLogEntry[] = [];
      const sentMsgs: Array<{ segments: readonly unknown[] }> = [];
      const adapter = new SimAdapter({
        groupId: 'SECRET_RATE_GRP',
        clock,
        enableStdin: false,
        output: () => undefined,
        onSend: (_gid, msg) => {
          sentMsgs.push({ segments: msg.segments });
          return 'confirm';
        },
      });
      const fakeLlm = new FakeLlmClient((_req, idx) => {
        if (idx === 0) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'c_rl',
                name: 'send_messages',
                arguments: { messages: [{ text: '先发文字' }], sticker: 'happy' },
              },
            ],
            stopReason: 'tool_use',
          };
        }
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_san',
              name: 'send_messages',
              arguments: { messages: [{ text: '越界情绪降级' }], sticker: 'invalid_emotion' },
            },
          ],
          stopReason: 'tool_use',
        };
      });

      const cfg = createAppConfigWithDefaults({
        adapter: 'sim',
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
            vision: { provider: 'fake', model: 'v1' },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['SECRET_RATE_GRP'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
          maxBotMessagesPerMinute: 1,
        },
        humanize: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayMaxMs: 0,
          mediaDelayMs: 0,
          replyProbabilityWhenMentioned: 0,
          atProbabilityWhenMentioned: 0,
        },
        stickers: { enabled: true, send: { enabled: true, cooldownMs: 0 } },
      });

      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: fakeLlm,
        clock,
        logWriter: (l) => logs.push(l),
        onSessionLog: (entry) => sessionLogs.push(entry),
      });
      cleanups.push(() => runtime.stop());
      await runtime.start();

      await adapter.pushInputLine('[uid:u1] 小明: @Bot 测试限速');
      await advanceUntil(
        clock,
        () => logs.some((l) => l.includes('group_rate_limit')),
        'group rate limit warning logged',
      );
      await runtime.waitForSessionsIdle();

      expect(sentMsgs).toHaveLength(1);
      expect((await store.getSticker(seeded.hash))?.useCount).toBe(0);
      const warnLine = logs.find((l) => l.includes('[warn][stickers]'));
      expect(warnLine).toBeDefined();
      expect(warnLine).toContain(seeded.hash.slice(0, 12));
      expect(warnLine).toContain('group_rate_limit');
      expect(warnLine).not.toContain('SECRET_RATE_GRP');
      expect(warnLine).not.toContain(stickersDir);

      // Advance 61s and trigger turn 2 with out-of-enum emotion -> warning reason MUST be sanitized_sticker
      await clock.advanceBy(61_000);
      await adapter.pushInputLine('[uid:u1] 小明: @Bot 测试告警标签');
      await advanceUntil(clock, () => sentMsgs.length === 2, 'sanitized sticker turn sent');
      await runtime.waitForSessionsIdle();

      const sanitizedWarn = sessionLogs.find(
        (e) => e.kind === 'warning' && e.detail.includes('sticker emotion'),
      );
      expect(sanitizedWarn?.data?.['reason']).toBe('sanitized_sticker');
    }
  });
});
