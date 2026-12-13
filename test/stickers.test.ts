import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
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
import { runCli, type CliIo } from '../src/cli/index.js';
import { runStickersCommand } from '../src/cli/stickers.js';
import {
  APP_SLUG,
  envVarName,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultMediaConfig,
  createDefaultMediaVisionConfig,
  createDefaultStickersConfig,
  loadConfig,
} from '../src/config/index.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ChatMessage } from '../src/core/events.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmClient,
  type LlmContentPart,
} from '../src/llm/index.js';
import {
  DefaultStickerCollectionPolicy,
  DefaultStickerReplacementPolicy,
  DefaultStickerSelector,
  InboundMediaCache,
  MediaVisionService,
  StickerLibraryService,
  parseVisionClassificationResponse,
  removeStickerFileFromDisk,
  type MediaCacheLogEntry,
  type StickerCollectionContext,
  type StickerCollectionPolicy,
  type StickerReplacementPolicy,
} from '../src/media/index.js';
import { BotRuntime, createShutdownGuardedMediaStore } from '../src/runtime/index.js';
import {
  DataDirLockError,
  SqliteStore,
  acquireDataDirLock,
  type Store,
} from '../src/store/index.js';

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

function createTempDir(prefix = 'stickers-test'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function makePng(payload = 'png-sticker'): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(payload, 'utf8'),
  ]);
}

function makeValidGif(options: { readonly animated: boolean; readonly idByte?: number }): Buffer {
  const id = options.idByte ?? 0x11;
  const chunks: Buffer[] = [
    Buffer.from('GIF89a', 'ascii'),
    Buffer.from([0x02, 0x00, 0x02, 0x00, 0x10, 0x00, 0x00]),
  ];
  const frameCount = options.animated ? 2 : 1;
  for (let i = 0; i < frameCount; i += 1) {
    chunks.push(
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
        i,
        0x00,
      ]),
    );
  }
  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}

type FakeHttpHandler = (req: IncomingMessage, res: ServerResponse) => void;

let sharedHttpServerPromise: Promise<{
  setHandler: (handler: FakeHttpHandler) => { readonly port: number; readonly baseUrl: string };
  shutdown: () => Promise<void>;
}> | null = null;

async function startFakeHttpServer(
  handler: FakeHttpHandler,
): Promise<{ readonly port: number; readonly baseUrl: string }> {
  if (sharedHttpServerPromise === null) {
    sharedHttpServerPromise = (async () => {
      let currentHandler: FakeHttpHandler = (_req, res) => {
        res.writeHead(404);
        res.end();
      };
      const server = http.createServer((req, res) => {
        currentHandler(req, res);
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        throw new Error('Failed to bind fake HTTP server');
      }
      const port = addr.port;
      const baseUrl = `http://127.0.0.1:${port}`;
      return {
        setHandler: (next) => {
          currentHandler = next;
          cleanups.push(() => {
            currentHandler = (_req, res) => {
              res.writeHead(404);
              res.end();
            };
          });
          return { port, baseUrl };
        },
        shutdown: () =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      };
    })();
  }
  const shared = await sharedHttpServerPromise;
  return shared.setHandler(handler);
}

afterAll(async () => {
  if (sharedHttpServerPromise !== null) {
    const shared = await sharedHttpServerPromise;
    sharedHttpServerPromise = null;
    await shared.shutdown();
  }
});

function createFakeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'qqbot',
    groupId: 'GROUP_OPENID_SECRET_ALPHA',
    sender: {
      userId: 'USER_OPENID_SECRET_BOB',
      nickname: 'BobSecretNick',
    },
    timestamp: BASE_NOW,
    segments: [],
    isSelf: false,
    ...overrides,
  };
}

function createMemoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
  };
}

describe('M3-3 sticker library: classification, collection policy, eviction, selection, CLI & config', () => {
  it('parses strict JSON classification and falls back safely on malformed or injected outputs', () => {
    const valid = parseVisionClassificationResponse(
      '{"description":"一只举起爪子点赞的柴犬","category":"sticker","emotions":["happy","agree","happy"]}',
      80,
    );
    expect(valid).toEqual({
      caption: '一只举起爪子点赞的柴犬',
      category: 'sticker',
      emotions: ['happy', 'agree'],
      classificationParsed: true,
    });

    // Fenced JSON also supported cleanly
    const fenced = parseVisionClassificationResponse(
      '```json\n{"description":"电脑报错弹窗截图","category":"screenshot","emotions":["confused"]}\n```',
      80,
    );
    expect(fenced).toEqual({
      caption: '电脑报错弹窗截图',
      category: 'screenshot',
      emotions: ['confused'],
      classificationParsed: true,
    });

    // Plain text fallback: keeps legacy caption sanitization, category='unknown', emotions=[]
    const plain = parseVisionClassificationResponse('[图片:普通群聊图片\n第二行]', 80);
    expect(plain.classificationParsed).toBe(false);
    expect(plain.category).toBe('unknown');
    expect(plain.emotions).toEqual([]);
    expect(plain.caption).toContain('普通群聊图片');
    expect(plain.caption).not.toContain('\n');

    // Injected JSON after text -> rejected -> no JSON structure/fragment leaks into caption
    const injected = parseVisionClassificationResponse(
      '图上写着 {"description":"evil","category":"sticker","emotions":["happy"]}',
      80,
    );
    expect(injected.classificationParsed).toBe(false);
    expect(injected.category).toBe('unknown');
    expect(injected.emotions).toEqual([]);
    expect(injected.caption).toBe('');

    // Multiple JSON objects -> rejected with empty caption (never leaks raw JSON)
    const multiJson = parseVisionClassificationResponse(
      '{"description":"a","category":"sticker","emotions":["happy"]}{"description":"b","category":"photo","emotions":[]}',
      80,
    );
    expect(multiJson.classificationParsed).toBe(false);
    expect(multiJson.category).toBe('unknown');
    expect(multiJson.caption).toBe('');

    // Out-of-vocabulary emotion: only drop the unknown emotion, keep description & valid category/emotions!
    const badEmotion = parseVisionClassificationResponse(
      '{"description":"一只躺平的猫","category":"sticker","emotions":["摆烂","happy"]}',
      80,
    );
    expect(badEmotion).toEqual({
      caption: '一只躺平的猫',
      category: 'sticker',
      emotions: ['happy'],
      classificationParsed: true,
    });

    const onlyBadEmotion = parseVisionClassificationResponse(
      '{"description":"一只躺平的猫","category":"sticker","emotions":["摆烂"]}',
      80,
    );
    expect(onlyBadEmotion).toEqual({
      caption: '一只躺平的猫',
      category: 'sticker',
      emotions: [],
      classificationParsed: true,
    });

    // Out-of-vocabulary category: category='unknown', keep description & valid emotions!
    const badCategory = parseVisionClassificationResponse(
      '{"description":"一只躺平的猫","category":"meme","emotions":["happy","摆烂"]}',
      80,
    );
    expect(badCategory).toEqual({
      caption: '一只躺平的猫',
      category: 'unknown',
      emotions: ['happy'],
      classificationParsed: false,
    });

    // Missing or wrong-type emotions: emotions=[], keep description & category!
    const missingEmotions = parseVisionClassificationResponse(
      '{"description":"一只躺平的猫","category":"sticker"}',
      80,
    );
    expect(missingEmotions).toEqual({
      caption: '一只躺平的猫',
      category: 'sticker',
      emotions: [],
      classificationParsed: true,
    });
    const wrongTypeEmotions = parseVisionClassificationResponse(
      '{"description":"一只躺平的猫","category":"sticker","emotions":"happy"}',
      80,
    );
    expect(wrongTypeEmotions).toEqual({
      caption: '一只躺平的猫',
      category: 'sticker',
      emotions: [],
      classificationParsed: true,
    });

    // Truncated JSON with complete description: extract description, NEVER leak JSON fragments!
    const truncatedInEmotions = parseVisionClassificationResponse(
      '{"description":"一只躺平的猫","category":"sticker","emotions":["摆',
      80,
    );
    expect(truncatedInEmotions).toEqual({
      caption: '一只躺平的猫',
      category: 'sticker',
      emotions: [],
      classificationParsed: true,
    });

    const truncatedInDescription = parseVisionClassificationResponse(
      '{"description":"一只躺平的',
      80,
    );
    expect(truncatedInDescription.caption).toBe('一只躺平的');
    expect(truncatedInDescription.category).toBe('unknown');
    expect(truncatedInDescription.emotions).toEqual([]);

    const truncatedFenced = parseVisionClassificationResponse(
      '```json\n{"description":"一只躺平的猫","category":"st',
      80,
    );
    expect(truncatedFenced.caption).toBe('一只躺平的猫');
    expect(truncatedFenced.category).toBe('unknown');

    // JSON without extractable description -> empty caption (no JSON fragment leaked)
    for (const noDesc of [
      '{"category":"sticker","emotions":["happy"]}',
      '{"descr',
      '{',
      '```json\n{"category":"sticker"',
      '{"description":123,"category":"sticker","emotions":[]}',
    ]) {
      const res = parseVisionClassificationResponse(noDesc, 80);
      expect(res.caption).toBe('');
      expect(res.category).toBe('unknown');
      expect(res.emotions).toEqual([]);
    }
  });

  it('evaluates collection rules: platform sticker, GIF, 2nd-appearance static sticker (cache hit), screenshot/photo/bot/unlisted rejection, and full policy clues', async () => {
    const tempDir = createTempDir('collect-rules');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const platStickerPng = makePng('platform-sticker-1');
    const animGif = makeValidGif({ animated: true, idByte: 0x22 });
    const staticMemePng = makePng('static-meme-twice');
    const screenshotPng = makePng('screen-shot-twice');
    const photoPng = makePng('camera-photo-twice');
    const unknownPng = makePng('unknown-cat-twice');
    const botStickerPng = makePng('bot-sent-sticker');
    const unlistedStickerPng = makePng('unlisted-group-sticker');

    const bytesByPath = new Map<string, { readonly bytes: Buffer; readonly mime: string }>([
      ['/plat.png', { bytes: platStickerPng, mime: 'image/png' }],
      ['/anim.gif', { bytes: animGif, mime: 'image/gif' }],
      ['/static-meme.png', { bytes: staticMemePng, mime: 'image/png' }],
      ['/screenshot.png', { bytes: screenshotPng, mime: 'image/png' }],
      ['/photo.png', { bytes: photoPng, mime: 'image/png' }],
      ['/unknown.png', { bytes: unknownPng, mime: 'image/png' }],
      ['/bot.png', { bytes: botStickerPng, mime: 'image/png' }],
      ['/unlisted.png', { bytes: unlistedStickerPng, mime: 'image/png' }],
    ]);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const item = bytesByPath.get(p);
      if (item === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': item.mime });
      res.end(item.bytes);
    });

    const clock = new ManualClock(BASE_NOW);
    const budgetLedger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 200_000, perGroupDailyTokens: null },
      store,
      clock,
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());

    const visionRequests: LlmChatRequest[] = [];
    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        visionRequests.push(req);
        const userMsg = req.messages[0];
        const parts: readonly LlmContentPart[] =
          userMsg?.role === 'user' && Array.isArray(userMsg.content) ? userMsg.content : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const b64 = imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '';
        const rawBuf = Buffer.from(b64, 'base64');

        if (rawBuf.equals(staticMemePng)) {
          return Promise.resolve({
            text: '{"description":"熊猫头大笑表情","category":"sticker","emotions":["funny","happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        if (rawBuf.equals(screenshotPng)) {
          return Promise.resolve({
            text: '{"description":"终端报错截图","category":"screenshot","emotions":["confused"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        if (rawBuf.equals(photoPng)) {
          return Promise.resolve({
            text: '{"description":"晚霞风景照","category":"photo","emotions":["neutral"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        if (rawBuf.equals(unknownPng)) {
          return Promise.resolve({
            text: '无法按JSON解析的纯文本描述',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        return Promise.resolve({
          text: '{"description":"开心猫猫表情","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        });
      },
    };

    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 256,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const observedClues: StickerCollectionContext[] = [];
    const defaultPolicy = new DefaultStickerCollectionPolicy();
    const spyingPolicy: StickerCollectionPolicy = {
      evaluate: (ctx) => {
        observedClues.push(ctx);
        return defaultPolicy.evaluate(ctx);
      },
    };

    const stickerLogs: MediaCacheLogEntry[] = [];
    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      collectionPolicy: spyingPolicy,
      allowedGroups: ['G_ALLOWED'],
      knownBotIds: ['KNOWN_BOT_1'],
      selfUserId: 'SELF_BOT',
      clock,
      onLog: (entry) => stickerLogs.push(entry),
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    const ingestAndFlush = async (msg: ChatMessage): Promise<void> => {
      await store.insertMessage(msg);
      const handles = mediaCache.enqueueMessage(msg);
      await Promise.all(handles.map((h) => h.promise));
      await visionService.flush();
      await stickerLibrary.flush();
    };

    // 1a. Platform sticker segment -> collected immediately on 1st appearance
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_ALLOWED',
        messageId: 'M_PLAT_1',
        sender: { userId: 'U_1', nickname: 'Alice' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/plat.png`,
            sourceKind: 'image_sticker',
            subType: 1,
            width: 120,
            height: 120,
          },
        ],
      }),
    );
    expect(await store.getSticker(sha256Hex(platStickerPng))).not.toBeNull();
    expect(visionRequests).toHaveLength(1);

    // 1a. Animated GIF (even as image segment) -> collected immediately on 1st appearance
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_ALLOWED',
        messageId: 'M_GIF_1',
        sender: { userId: 'U_1', nickname: 'Alice' },
        segments: [{ type: 'image', url: `${server.baseUrl}/anim.gif` }],
      }),
    );
    const gifRec = await store.getSticker(sha256Hex(animGif));
    expect(gifRec).not.toBeNull();
    expect(gifRec?.isAnimated).toBe(true);
    expect(visionRequests).toHaveLength(2);

    // 1b. Static meme image: 1st appearance -> rejected (appearances=1), 2nd appearance -> cache hit (NO extra vision call!) -> collected!
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_ALLOWED',
        messageId: 'M_STATIC_1',
        sender: { userId: 'U_1', nickname: 'Alice' },
        segments: [{ type: 'image', url: `${server.baseUrl}/static-meme.png` }],
      }),
    );
    expect(await store.getSticker(sha256Hex(staticMemePng))).toBeNull();
    expect(visionRequests).toHaveLength(3);
    const mediaStatic = await store.getMedia(sha256Hex(staticMemePng));
    expect(mediaStatic?.category).toBe('sticker');
    expect(mediaStatic?.emotions).toEqual(['funny', 'happy']);

    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_ALLOWED',
        messageId: 'M_STATIC_2',
        sender: { userId: 'U_2', nickname: 'Bob' },
        segments: [{ type: 'image', url: `${server.baseUrl}/static-meme.png` }],
      }),
    );
    // Vision cache hit: still only 3 vision requests total!
    expect(visionRequests).toHaveLength(3);
    const collectedStatic = await store.getSticker(sha256Hex(staticMemePng));
    expect(collectedStatic).not.toBeNull();
    expect(collectedStatic?.emotions).toEqual(['funny', 'happy']);

    const secondClue = observedClues.find(
      (c) => c.hash === sha256Hex(staticMemePng) && c.appearanceCount === 2,
    );
    expect(secondClue).toMatchObject({
      segmentType: 'image',
      mime: 'image/png',
      isAnimated: false,
      category: 'sticker',
      emotions: ['funny', 'happy'],
      appearanceCount: 2,
      distinctSenderCount: 2,
      isBot: false,
      inAllowedGroups: true,
    });

    // 1c. Screenshot, photo, and unknown-category static images (even on 2nd appearance) MUST NOT be collected
    for (const [prefix, urlPath, buf] of [
      ['SCR', '/screenshot.png', screenshotPng],
      ['PHO', '/photo.png', photoPng],
      ['UNK', '/unknown.png', unknownPng],
    ] as const) {
      await ingestAndFlush(
        createFakeMessage({
          groupId: 'G_ALLOWED',
          messageId: `${prefix}_1`,
          sender: { userId: 'U_1', nickname: 'Alice' },
          segments: [{ type: 'image', url: `${server.baseUrl}${urlPath}` }],
        }),
      );
      await ingestAndFlush(
        createFakeMessage({
          groupId: 'G_ALLOWED',
          messageId: `${prefix}_2`,
          sender: { userId: 'U_2', nickname: 'Bob' },
          segments: [{ type: 'image', url: `${server.baseUrl}${urlPath}` }],
        }),
      );
      expect(await store.getSticker(sha256Hex(buf))).toBeNull();
    }

    // 1d. Bot-sent sticker (sender.isBot or knownBotIds) & unlisted group MUST NOT be collected
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_ALLOWED',
        messageId: 'M_BOT_FLAG',
        sender: { userId: 'U_BOT_X', nickname: 'OtherBot', isBot: true },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/bot.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_ALLOWED',
        messageId: 'M_KNOWN_BOT',
        sender: { userId: 'KNOWN_BOT_1', nickname: 'KnownBot' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/bot.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    expect(await store.getSticker(sha256Hex(botStickerPng))).toBeNull();

    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G_NOT_ALLOWED',
        messageId: 'M_UNLISTED',
        sender: { userId: 'U_1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/unlisted.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    expect(await store.getSticker(sha256Hex(unlistedStickerPng))).toBeNull();
  });

  it('handles vision budget exhaustion (rejects static unknown, still collects platform sticker & GIF) and keeps sticker files across mediaCache cleanup', async () => {
    const tempDir = createTempDir('budget-and-cleanup');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const platSticker = makePng('budget-plat-sticker');
    const staticImg = makePng('budget-static-img');

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/plat.png' ? platSticker : staticImg);
    });

    const clock = new ManualClock(BASE_NOW);
    // Tiny budget -> vision non-mention reserve immediately exhausted
    const budgetLedger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 100, perGroupDailyTokens: null },
      store,
      clock,
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: {
        ...createDefaultMediaConfig(),
        retentionDays: 1,
        maxTotalBytes: 100_000,
      },
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());

    let visionCalls = 0;
    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: () => {
        visionCalls += 1;
        return Promise.resolve({
          text: '{"description":"不应该被调用","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
        });
      },
    };
    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    // Static image with exhausted vision budget -> category='unknown' -> NOT collected
    for (const mid of ['MS_1', 'MS_2']) {
      await mediaCache.enqueueMessage(
        createFakeMessage({
          groupId: 'G1',
          messageId: mid,
          segments: [{ type: 'image', url: `${server.baseUrl}/static.png` }],
        }),
      )[0]!.promise;
      await visionService.flush();
      await stickerLibrary.flush();
    }
    expect(visionCalls).toBe(0);
    expect(await store.getSticker(sha256Hex(staticImg))).toBeNull();

    // Platform sticker even when vision budget exhausted -> STILL collected directly!
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'MP_1',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await visionService.flush();
    await stickerLibrary.flush();

    const platHash = sha256Hex(platSticker);
    const stickerRec = await store.getSticker(platHash);
    expect(stickerRec).not.toBeNull();
    expect(existsSync(stickerRec!.localPath)).toBe(true);
    expect(path.dirname(stickerRec!.localPath)).toBe(path.resolve(stickersDir));

    // Advance clock past media retentionDays (7 days / 1 day here) and run mediaCache.cleanup():
    // mediaCache deletes media/<hash>.png and media row, while stickers/<hash>.png and sticker row remain intact!
    await clock.advanceBy(2 * 24 * 60 * 60 * 1_000);
    const cleanupRes = await mediaCache.cleanup(clock.now());
    expect(cleanupRes.deletedFiles).toBeGreaterThanOrEqual(2);
    expect(await store.getMedia(platHash)).toBeNull();
    expect(existsSync(path.join(mediaDir, `${platHash}.png`))).toBe(false);

    const stickerAfterCleanup = await store.getSticker(platHash);
    expect(stickerAfterCleanup).not.toBeNull();
    expect(existsSync(stickerAfterCleanup!.localPath)).toBe(true);
  });

  it('evicts least-recently-used stickers when global maxCount or maxTotalBytes is reached, and supports custom StickerReplacementPolicy', async () => {
    const tempDir = createTempDir('eviction');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const s1 = makePng('sticker-one-1111');
    const s2 = makePng('sticker-two-2222');
    const s3 = makePng('sticker-three-3333');
    const s4 = makePng('sticker-four-444444444444444444');
    const h1 = sha256Hex(s1);
    const h2 = sha256Hex(s2);
    const h3 = sha256Hex(s3);
    const h4 = sha256Hex(s4);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      if (p === '/1.png') res.end(s1);
      else if (p === '/2.png') res.end(s2);
      else if (p === '/3.png') res.end(s3);
      else res.end(s4);
    });

    const clock = new ManualClock(BASE_NOW);
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());

    // maxCount = 2, maxTotalBytes = 60
    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: {
        ...createDefaultStickersConfig(),
        enabled: true,
        maxCount: 2,
        maxTotalBytes: 120,
      },
      store,
      mediaCache,
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    await stickerLibrary.start();

    let activeLibrary = stickerLibrary;
    const pushSticker = async (id: string, p: string): Promise<void> => {
      await mediaCache.enqueueMessage(
        createFakeMessage({
          groupId: 'G1',
          messageId: id,
          segments: [
            { type: 'sticker', url: `${server.baseUrl}${p}`, sourceKind: 'image_sticker' },
          ],
        }),
      )[0]!.promise;
      await activeLibrary.flush();
    };

    await pushSticker('E1', '/1.png');
    await clock.advanceBy(1_000);
    await pushSticker('E2', '/2.png');
    // Mark s1 as recently used so s2 becomes the least-recently-used victim!
    await clock.advanceBy(1_000);
    await stickerLibrary.markUsed(h1, clock.now());

    await clock.advanceBy(1_000);
    await pushSticker('E3', '/3.png');

    expect(await store.getSticker(h2)).toBeNull();
    expect(existsSync(path.join(stickersDir, `${h2}.png`))).toBe(false);
    expect(await store.getSticker(h1)).not.toBeNull();
    expect(await store.getSticker(h3)).not.toBeNull();

    await stickerLibrary.stop();

    // Custom replacement policy (model-selected hook interface) works seamlessly
    const seenRequests: number[] = [];
    const customPolicy: StickerReplacementPolicy = {
      selectEvictions: async (req) => {
        seenRequests.push(req.candidates.length);
        // Evict all existing candidates except incoming
        return Promise.resolve(req.candidates.map((c) => c.hash));
      },
    };
    const customLib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true, maxCount: 2, maxTotalBytes: 60 },
      store,
      mediaCache,
      replacementPolicy: customPolicy,
      clock,
    });
    cleanups.push(() => customLib.stop());
    activeLibrary = customLib;
    await customLib.start();

    await pushSticker('E4', '/4.png');
    expect(seenRequests.length).toBeGreaterThanOrEqual(1);
    expect(await store.getSticker(h4)).not.toBeNull();
    expect(await store.getSticker(h1)).toBeNull();
    expect(await store.getSticker(h3)).toBeNull();
    expect(new DefaultStickerReplacementPolicy()).toBeDefined();
  });

  it('selects stickers by emotion, group vs global scope, cooldown, recent-use penalty, and injectable clock/random', async () => {
    const tempDir = createTempDir('selector');
    const stickersDir = path.join(tempDir, 'stickers');
    mkdirSync(stickersDir, { recursive: true });
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const bA = makePng('sel-a');
    const bB = makePng('sel-b');
    const bC = makePng('sel-c');
    const hA = sha256Hex(bA);
    const hB = sha256Hex(bB);
    const hC = sha256Hex(bC);

    for (const [h, bytes] of [
      [hA, bA],
      [hB, bB],
      [hC, bC],
    ] as const) {
      writeFileSync(path.join(stickersDir, `${h}.png`), bytes);
    }

    await store.upsertSticker({
      hash: hA,
      mime: 'image/png',
      ext: 'png',
      size: bA.byteLength,
      localPath: path.join(stickersDir, `${hA}.png`),
      caption: '开心举爪猫猫',
      category: 'sticker',
      emotions: ['happy', 'funny'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'GROUP_1',
      collectedAt: BASE_NOW,
    });
    await store.upsertSticker({
      hash: hB,
      mime: 'image/png',
      ext: 'png',
      size: bB.byteLength,
      localPath: path.join(stickersDir, `${hB}.png`),
      caption: '同样开心的狗狗',
      category: 'sticker',
      emotions: ['happy'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'GROUP_1',
      collectedAt: BASE_NOW + 10,
    });
    await store.upsertSticker({
      hash: hC,
      mime: 'image/png',
      ext: 'png',
      size: bC.byteLength,
      localPath: path.join(stickersDir, `${hC}.png`),
      caption: '二群专属委屈猫',
      category: 'sticker',
      emotions: ['sad'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'GROUP_2',
      collectedAt: BASE_NOW + 20,
    });

    const clock = new ManualClock(BASE_NOW + 100);
    let randSeq = 0;
    const selector = new DefaultStickerSelector({
      stickersDir,
      store,
      config: {
        scope: 'group',
        cooldownMs: 300_000,
        recentPenaltyWindowMs: 3_600_000,
      },
      clock,
      random: () => {
        randSeq += 1;
        return (randSeq % 2) * 0.25;
      },
    });

    // Group scope: GROUP_1 does not see GROUP_2's sad sticker hC
    expect(
      await selector.select({ platform: 'qqbot', groupId: 'GROUP_1', emotions: ['sad'] }),
    ).toEqual([]);
    // Global scope override sees hC
    const globalSad = await selector.select({
      platform: 'qqbot',
      groupId: 'GROUP_1',
      emotions: ['sad'],
      scopeOverride: 'global',
    });
    expect(globalSad).toHaveLength(1);
    expect(globalSad[0]).toMatchObject({
      hash: hC,
      mime: 'image/png',
      localPath: path.join(stickersDir, `${hC}.png`),
    });

    // Mark hA as used -> excluded during cooldownMs (300s) -> only hB returned
    expect(await selector.markUsed(hA, clock.now())).toBe(true);
    const duringCooldown = await selector.select({
      platform: 'qqbot',
      groupId: 'GROUP_1',
      emotions: ['happy'],
    });
    expect(duringCooldown.map((s) => s.hash)).toEqual([hB]);

    // Advance past cooldown (350s) but still inside recentPenaltyWindowMs (3600s):
    // both returned, hB ranks strictly above recently-used hA
    await clock.advanceBy(350_000);
    const afterCooldown = await selector.select({
      platform: 'qqbot',
      groupId: 'GROUP_1',
      emotions: ['happy'],
    });
    expect(afterCooldown.map((s) => s.hash)).toEqual([hB, hA]);
  });

  it('supports CLI stickers list & remove (enforces dataDirLock, scrubs groupId/sender, deletes file & blocks re-collection)', async () => {
    const tempDir = createTempDir('cli-stickers');
    const dataDir = path.join(tempDir, 'data');
    const cfgPath = path.join(tempDir, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: hy4-flash
store:
  dataDir: ${JSON.stringify(dataDir)}
groups:
  allowlist:
    - SECRET_GROUP_OPENID_998877
stickers:
  enabled: true
`,
      'utf8',
    );

    const s1 = makePng('cli-remove-target');
    const h1 = sha256Hex(s1);
    const mediaDir = path.join(dataDir, 'media');
    const stickersDir = path.join(dataDir, 'stickers');

    const server = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(s1);
    });

    const clock = new ManualClock(BASE_NOW);
    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      allowedGroups: ['SECRET_GROUP_OPENID_998877'],
      clock,
    });
    await mediaCache.start();
    await stickerLibrary.start();

    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'SECRET_GROUP_OPENID_998877',
        messageId: 'CLI_M1',
        sender: { userId: 'SECRET_SENDER_OPENID_12345', nickname: 'SecretSenderNick' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/s1.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await stickerLibrary.flush();
    await stickerLibrary.stop();
    await mediaCache.stop();
    await store.close();

    // 1) While dataDirLock is held, CLI MUST respect lock and fail cleanly
    const heldLock = await acquireDataDirLock(dataDir);
    const lockedIo = createMemoryIo();
    const lockedCode = await runCli(['stickers', 'list', '-c', cfgPath], lockedIo.io);
    expect(lockedCode).toBe(1);
    expect(lockedIo.stderr.join('\n')).toContain('数据目录已被占用');
    await heldLock.release();

    // 2) stickers list prints summary without leaking full groupId or sender info
    const listIo = createMemoryIo();
    const listCode = await runCli(['stickers', 'list', '-c', cfgPath], listIo.io);
    expect(listCode).toBe(0);
    const listOut = listIo.stdout.join('\n');
    expect(listOut).toContain('共 1 个');
    expect(listOut).toContain(h1.slice(0, 12));
    expect(listOut).not.toContain('SECRET_GROUP_OPENID_998877');
    expect(listOut).not.toContain('SECRET_SENDER_OPENID_12345');
    expect(listOut).not.toContain('SecretSenderNick');

    // 3) stickers remove <prefix> removes file & blocks future re-collection
    const stickerFilePath = path.join(stickersDir, `${h1}.png`);
    expect(existsSync(stickerFilePath)).toBe(true);

    const removeIo = createMemoryIo();
    const removeCode = await runCli(
      ['stickers', 'remove', h1.slice(0, 8), '-c', cfgPath],
      removeIo.io,
    );
    expect(removeCode).toBe(0);
    expect(removeIo.stdout.join('\n')).toContain(h1.slice(0, 12));
    expect(existsSync(stickerFilePath)).toBe(false);

    // Re-arriving image with same hash MUST NOT be re-collected!
    const reopenedStore = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => reopenedStore.close());
    expect(await reopenedStore.isStickerBlocked(h1)).toBe(true);
    expect(await reopenedStore.getSticker(h1)).toBeNull();

    const mediaCache2 = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store: reopenedStore,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache2.stop());
    const stickerLibrary2 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: reopenedStore,
      mediaCache: mediaCache2,
      allowedGroups: ['SECRET_GROUP_OPENID_998877'],
      clock,
    });
    cleanups.push(() => stickerLibrary2.stop());
    await mediaCache2.start();
    await stickerLibrary2.start();

    await mediaCache2.enqueueMessage(
      createFakeMessage({
        groupId: 'SECRET_GROUP_OPENID_998877',
        messageId: 'CLI_M2',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/s1-again.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await stickerLibrary2.flush();
    expect(await reopenedStore.getSticker(h1)).toBeNull();
    expect(existsSync(stickerFilePath)).toBe(false);
  });

  it('reports a single safe error when the stickers database cannot be opened (list and remove)', async () => {
    const tempDir = createTempDir('cli-corrupt-db');
    const dataDir = path.join(tempDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, `${APP_SLUG}.db`), 'not a sqlite database', 'utf8');
    const env = { [envVarName('DATA_DIR')]: dataDir };

    for (const action of ['list', 'remove'] as const) {
      const errs: string[] = [];
      const code = await runStickersCommand({
        action,
        ...(action === 'remove' ? { hashPrefix: 'abcdef12' } : {}),
        cwd: tempDir,
        env,
        info: () => undefined,
        errorOut: (line) => errs.push(line),
      });
      expect(code, action).toBe(1);
      expect(errs, action).toHaveLength(1);
      expect(errs[0], action).toContain('打开数据库失败');
      expect(errs[0], action).not.toContain('\n');
      expect(errs[0], action).not.toContain(dataDir);
      expect(errs[0], action).not.toContain('SQLITE');
      expect(existsSync(path.join(dataDir, `${APP_SLUG}.lock`))).toBe(false);
    }
  });

  it('sanitizes hostile lock owner instanceId in stickers lock errors and keeps the live lock', async () => {
    const tempDir = createTempDir('cli-lock-hostile');
    const dataDir = path.join(tempDir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const hostile = 'evil\nid\u0007\u202E\u001B[31mabc';
    const lock = await acquireDataDirLock(dataDir, {
      instanceId: hostile,
      heartbeatIntervalMs: 0,
    });
    try {
      for (const action of ['list', 'remove'] as const) {
        const errs: string[] = [];
        const code = await runStickersCommand({
          action,
          ...(action === 'remove' ? { hashPrefix: 'abcdef12' } : {}),
          cwd: tempDir,
          env: { [envVarName('DATA_DIR')]: dataDir },
          info: () => undefined,
          errorOut: (line) => errs.push(line),
        });
        expect(code, action).toBe(1);
        expect(errs, action).toHaveLength(1);
        expect(errs[0], action).toContain('数据目录已被占用');
        expect(errs[0], action).not.toContain('\n');
        expect(errs[0], action).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      }
      await expect(acquireDataDirLock(dataDir)).rejects.toBeInstanceOf(DataDirLockError);
    } finally {
      await lock.release();
    }
  });

  it('loads minimal config with conservative stickers defaults (enabled=false) and wires BotRuntime without altering send path', async () => {
    const tempDir = createTempDir('cfg-runtime');
    const minCfgPath = path.join(tempDir, 'min.yaml');
    writeFileSync(
      minCfgPath,
      `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: hy4-flash
`,
      'utf8',
    );
    const minLoaded = loadConfig({ configPath: minCfgPath, env: {} });
    expect(minLoaded.config.stickers).toEqual({
      enabled: false,
      maxCount: 500,
      maxTotalBytes: 256 * 1024 * 1024,
      minAppearancesForStatic: 2,
      collectFromBots: false,
      scope: 'group',
      cooldownMs: 300_000,
      recentPenaltyWindowMs: 3_600_000,
      maxFileBytes: 5 * 1024 * 1024,
      send: {
        enabled: false,
        cooldownMs: 60_000,
        allowGif: true,
      },
    });

    const overrideLoaded = loadConfig({
      configPath: minCfgPath,
      env: {
        IR1S_STICKERS_ENABLED: 'true',
        IR1S_STICKERS_MAX_COUNT: '123',
        IR1S_STICKERS_SCOPE: 'global',
      },
    });
    expect(overrideLoaded.config.stickers.enabled).toBe(true);
    expect(overrideLoaded.config.stickers.maxCount).toBe(123);
    expect(overrideLoaded.config.stickers.scope).toBe('global');

    // End-to-end BotRuntime integration: sim message with local sticker collects without touching send path
    const imgDir = path.join(tempDir, 'sim-imgs');
    mkdirSync(imgDir, { recursive: true });
    const stickerPng = makePng('runtime-e2e-sticker');
    const stickerPath = path.join(imgDir, 'meme.png');
    writeFileSync(stickerPath, stickerPng);

    const clock = new ManualClock(BASE_NOW);
    const dataDir = path.join(tempDir, 'runtime-data');
    const adapter = new SimAdapter({
      groupId: 'g-rt',
      clock,
      enableStdin: false,
      output: () => undefined,
    });

    const runtimeCfg = createAppConfigWithDefaults({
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
          chat: { provider: 'fake', model: 'm-chat', maxOutputTokens: 200 },
          vision: { provider: 'fake', model: 'hy4-flash', maxOutputTokens: 200 },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['g-rt'] },
      behavior: {
        activity: 'quiet',
        tiers: {
          quiet: {
            allowNonMention: false,
            baseProbability: 0,
            debounceMs: 2500,
            maxCoalesceMs: 5000,
          },
          normal: {
            allowNonMention: true,
            baseProbability: 0.07,
            debounceMs: 4500,
            maxCoalesceMs: 9000,
          },
          lively: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 6000,
            maxCoalesceMs: 12_000,
          },
        },
      },
      stickers: { enabled: true },
    });

    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: () =>
        Promise.resolve({
          text: '{"description":"点赞小熊","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
        }),
    };
    const chatLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'm-chat',
      chat: () => {
        throw new Error('Chat LLM must not be called on non-mention quiet group');
      },
    };

    const runtime = await BotRuntime.create({
      config: runtimeCfg,
      adapter,
      llmClient: chatLlm,
      visionLlmClient: visionLlm,
      clock,
      cwd: imgDir,
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    await adapter.pushInputLine(`Alice: [sticker:${stickerPath}]`);
    await runtime.flushEvents();
    await runtime.mediaCache.flush();
    await runtime.visionService.flush();
    await runtime.stickerLibrary.flush();

    const selected = await runtime.stickerSelector.select({
      platform: 'sim',
      groupId: 'g-rt',
      emotions: ['happy'],
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({
      hash: sha256Hex(stickerPng),
      mime: 'image/png',
    });
  });

  it('b41.75 regression: preserves b41.71 vision behavior when stickers.enabled=false, never leaks JSON fragments, and backfills classification once when enabled', async () => {
    const tempDir = createTempDir('regression-backfill');
    const mediaDir = path.join(tempDir, 'media');
    const dataDirDisabled = path.join(tempDir, 'data-disabled');

    const imgDisabled = makePng('reg-disabled-1');
    const imgFlawedJson = makePng('reg-flawed-json');
    const imgNoDesc = makePng('reg-no-desc');
    const imgBackfillOk = makePng('reg-backfill-ok');
    const imgBackfillFail = makePng('reg-backfill-fail');

    const byPath = new Map<string, Buffer>([
      ['/disabled.png', imgDisabled],
      ['/flawed.png', imgFlawedJson],
      ['/nodesc.png', imgNoDesc],
      ['/backfill-ok.png', imgBackfillOk],
      ['/backfill-fail.png', imgBackfillFail],
    ]);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const buf = byPath.get(p);
      if (buf === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(buf);
    });

    // 1) Runtime with stickers.enabled=false (default): vision prompt MUST match b41.71 HEAD (no JSON/category/emotions)
    const clock1 = new ManualClock(BASE_NOW);
    const disabledPrompts: LlmChatRequest[] = [];
    const runtimeDisabled = await BotRuntime.create({
      config: createAppConfigWithDefaults({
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
            chat: { provider: 'fake', model: 'm-chat', maxOutputTokens: 200 },
            vision: { provider: 'fake', model: 'hy4-flash', maxOutputTokens: 200 },
          },
        },
        store: { dataDir: dataDirDisabled },
        groups: { allowlist: ['g-dis'] },
        stickers: { enabled: false },
      }),
      adapter: new SimAdapter({
        groupId: 'g-dis',
        clock: clock1,
        enableStdin: false,
        output: () => undefined,
      }),
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'm-chat',
        chat: () =>
          Promise.resolve({
            text: '',
            toolCalls: [{ id: 'tc', name: 'stay_silent', arguments: { reason: 'ok' } }],
            stopReason: 'tool_use',
          }),
      },
      visionLlmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: (req) => {
          disabledPrompts.push(req);
          return Promise.resolve({
            text: '一只橘猫趴在键盘上',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
          });
        },
      },
      clock: clock1,
      mediaTestOptions: {
        allowLoopbackForTests: true,
        allowedLoopbackPortsForTests: [server.port],
      },
    });
    cleanups.push(() => runtimeDisabled.stop());
    await runtimeDisabled.start();

    await runtimeDisabled.mediaCache.enqueueMessage(
      createFakeMessage({
        platform: 'sim',
        groupId: 'g-dis',
        messageId: 'M_DIS_1',
        segments: [{ type: 'image', url: `${server.baseUrl}/disabled.png` }],
      }),
    )[0]!.promise;
    await runtimeDisabled.visionService.flush();

    expect(disabledPrompts).toHaveLength(1);
    expect(disabledPrompts[0]!.system).toContain('不要 JSON/Markdown/方括号');
    expect(disabledPrompts[0]!.system).not.toContain('category');
    expect(disabledPrompts[0]!.system).not.toContain('emotions');
    const disabledMedia = await runtimeDisabled.store.getMedia(sha256Hex(imgDisabled));
    expect(disabledMedia?.caption).toBe('一只橘猫趴在键盘上');
    expect(disabledMedia?.category).toBeUndefined();

    // 2) Flawed JSON & empty-description JSON via MediaVisionService(enableStickerClassification: true):
    //    never caches "description:...,category:...,emotions:..." into Store/context
    const store = await SqliteStore.open({ path: path.join(tempDir, 'reg.db') });
    cleanups.push(() => store.close());
    const clock2 = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 100_000, perGroupDailyTokens: null },
      store,
      clock: clock2,
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock: clock2,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    for (const [mid, p] of [
      ['R_FLAWED', '/flawed.png'],
      ['R_NODESC', '/nodesc.png'],
      ['R_BF_OK', '/backfill-ok.png'],
      ['R_BF_FAIL', '/backfill-fail.png'],
    ] as const) {
      await mediaCache.enqueueMessage(
        createFakeMessage({
          groupId: 'G_REG',
          messageId: mid,
          segments: [{ type: 'image', url: `${server.baseUrl}${p}` }],
        }),
      )[0]!.promise;
    }

    // Seed two pre-existing captions WITHOUT classification (simulating stickers.enabled=false prior run)
    const hOk = sha256Hex(imgBackfillOk);
    const hFail = sha256Hex(imgBackfillFail);
    await store.upsertMedia({
      hash: hOk,
      mime: 'image/png',
      size: imgBackfillOk.byteLength,
      localPath: path.join(mediaDir, `${hOk}.png`),
      caption: '旧描述_可补分类',
      captionModel: 'hy4-flash',
      createdAt: BASE_NOW,
    });
    await store.upsertMedia({
      hash: hFail,
      mime: 'image/png',
      size: imgBackfillFail.byteLength,
      localPath: path.join(mediaDir, `${hFail}.png`),
      caption: '旧描述_补分类失败保留',
      captionModel: 'hy4-flash',
      createdAt: BASE_NOW,
    });

    let llmCalls = 0;
    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        llmCalls += 1;
        const userMsg = req.messages[0];
        const parts: readonly LlmContentPart[] =
          userMsg?.role === 'user' && Array.isArray(userMsg.content) ? userMsg.content : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const rawBuf = Buffer.from(
          imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
          'base64',
        );

        if (rawBuf.equals(imgFlawedJson)) {
          return Promise.resolve({
            text: '{"description":"一只躺平的猫","category":"sticker","emotions":["摆烂"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        if (rawBuf.equals(imgNoDesc)) {
          return Promise.resolve({
            text: '{"category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        if (rawBuf.equals(imgBackfillOk)) {
          return Promise.resolve({
            text: '{"description":"开心摇摆的企鹅","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
          });
        }
        return Promise.reject(new Error('transient vision failure'));
      },
    };

    const vision = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 256,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock: clock2,
    });
    cleanups.push(() => vision.stop());

    // 2a) Out-of-vocab emotion JSON: caches clean description "一只躺平的猫", category="sticker", emotions=[]
    const resFlawed = await vision.enqueueHash(sha256Hex(imgFlawedJson), 'image');
    expect(resFlawed.status).toBe('described');
    expect(resFlawed.caption).toBe('一只躺平的猫');
    expect(resFlawed.category).toBe('sticker');
    expect(resFlawed.emotions).toEqual([]);
    const storedFlawed = await store.getMedia(sha256Hex(imgFlawedJson));
    expect(storedFlawed?.caption).toBe('一只躺平的猫');
    expect(storedFlawed?.caption).not.toContain('category');

    // 2b) JSON without description -> empty_output, nothing cached!
    const resNoDesc = await vision.enqueueHash(sha256Hex(imgNoDesc), 'image');
    expect(resNoDesc.status).toBe('empty_output');
    expect(resNoDesc.caption).toBeUndefined();
    expect((await store.getMedia(sha256Hex(imgNoDesc)))?.caption).toBeNull();

    // 3) Backfill classification once on cached caption without category:
    // 3a) Success -> consumes budget, updates category/emotions, 2nd call hits cache (no extra LLM call)
    const callsBeforeOk = llmCalls;
    const usedBeforeOk = (await ledger.getDaySummary()).globalUsedTokens;
    const resOk1 = await vision.enqueueHash(hOk, 'image');
    expect(resOk1.status).toBe('described');
    expect(resOk1.caption).toBe('开心摇摆的企鹅');
    expect(resOk1.category).toBe('sticker');
    expect(resOk1.emotions).toEqual(['happy']);
    expect(llmCalls).toBe(callsBeforeOk + 1);
    expect((await ledger.getDaySummary()).globalUsedTokens).toBe(usedBeforeOk + 80);

    const resOk2 = await vision.enqueueHash(hOk, 'image');
    expect(resOk2.status).toBe('cache_hit');
    expect(llmCalls).toBe(callsBeforeOk + 1);

    // 3b) Transient failure -> keeps original caption, leaves category empty (NOT 'unknown'),
    //     rate-limits retries per hash (at most once per day, even across restarts),
    //     and allows retry after 24h!
    const callsBeforeFail = llmCalls;
    const usedBeforeFail = (await ledger.getDaySummary()).globalUsedTokens;
    const resFail1 = await vision.enqueueHash(hFail, 'image');
    expect(resFail1.caption).toBe('旧描述_补分类失败保留');
    expect(llmCalls).toBe(callsBeforeFail + 1);
    expect((await ledger.getDaySummary()).globalUsedTokens).toBeGreaterThan(usedBeforeFail);

    const storedAfterFail = await store.getMedia(hFail);
    expect(storedAfterFail?.caption).toBe('旧描述_补分类失败保留');
    expect(storedAfterFail?.category).toBeUndefined();

    // Same instance 2nd call within same day -> cache_hit, 0 extra LLM calls
    const resFail2 = await vision.enqueueHash(hFail, 'image');
    expect(resFail2.status).toBe('cache_hit');
    expect(resFail2.caption).toBe('旧描述_补分类失败保留');
    expect(llmCalls).toBe(callsBeforeFail + 1);

    // Fresh restarted instance sharing same Store within same day -> STILL 0 extra LLM calls!
    const visionRestarted = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 256,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock: clock2,
    });
    cleanups.push(() => visionRestarted.stop());
    const resFailRestarted = await visionRestarted.enqueueHash(hFail, 'image');
    expect(resFailRestarted.status).toBe('cache_hit');
    expect(resFailRestarted.caption).toBe('旧描述_补分类失败保留');
    expect(llmCalls).toBe(callsBeforeFail + 1);

    // 4) Chat context resolver (prepareDescriptionsForMessages) gets clean description for flawed JSON,
    //    undefined (placeholder) for empty-description JSON, and preserved old caption on failed backfill!
    const resolver = await vision.prepareDescriptionsForMessages({
      platform: 'qqbot',
      groupId: 'G_REG',
      messages: [
        createFakeMessage({
          groupId: 'G_REG',
          messageId: 'R_FLAWED',
          segments: [{ type: 'image', url: `${server.baseUrl}/flawed.png` }],
        }),
        createFakeMessage({
          groupId: 'G_REG',
          messageId: 'R_NODESC',
          segments: [{ type: 'image', url: `${server.baseUrl}/nodesc.png` }],
        }),
        createFakeMessage({
          groupId: 'G_REG',
          messageId: 'R_BF_FAIL',
          segments: [{ type: 'image', url: `${server.baseUrl}/backfill-fail.png` }],
        }),
      ],
    });
    expect(
      resolver(
        { type: 'image' },
        { message: createFakeMessage({ groupId: 'G_REG', messageId: 'R_FLAWED' }), index: 0 },
      ),
    ).toBe('一只躺平的猫');
    expect(
      resolver(
        { type: 'image' },
        { message: createFakeMessage({ groupId: 'G_REG', messageId: 'R_NODESC' }), index: 0 },
      ),
    ).toBeUndefined();
    expect(
      resolver(
        { type: 'image' },
        { message: createFakeMessage({ groupId: 'G_REG', messageId: 'R_BF_FAIL' }), index: 0 },
      ),
    ).toBe('旧描述_补分类失败保留');

    // 5) Backfill when budget is exhausted preserves old caption, leaves category empty,
    //    and rate-limits retries within the same day
    const imgBudgetBf = makePng('reg-backfill-budget');
    const hBudgetBf = sha256Hex(imgBudgetBf);
    const server2 = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(imgBudgetBf);
    });
    const tightMediaCache = new InboundMediaCache({
      mediaDir: path.join(tempDir, 'media-tight'),
      config: createDefaultMediaConfig(),
      store,
      clock: clock2,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server2.port],
    });
    cleanups.push(() => tightMediaCache.stop());
    await tightMediaCache.start();
    await tightMediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G_REG',
        messageId: 'R_BF_BUDGET',
        segments: [{ type: 'image', url: `${server2.baseUrl}/b.png` }],
      }),
    )[0]!.promise;
    await store.upsertMedia({
      hash: hBudgetBf,
      mime: 'image/png',
      size: imgBudgetBf.byteLength,
      localPath: path.join(tempDir, 'media-tight', `${hBudgetBf}.png`),
      caption: '旧描述_预算不足保留',
      captionModel: 'hy4-flash',
      createdAt: BASE_NOW,
    });
    const tightLedger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 10, perGroupDailyTokens: null },
      store,
      clock: clock2,
    });
    let tightLlmCalls = 0;
    const tightVision = new MediaVisionService({
      mediaCache: tightMediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () => {
          tightLlmCalls += 1;
          return Promise.resolve({ text: 'never', toolCalls: [], stopReason: 'stop' });
        },
      },
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: tightLedger,
      clock: clock2,
    });
    cleanups.push(() => tightVision.stop());
    const bfBudgetRes1 = await tightVision.enqueueHash(hBudgetBf, 'image');
    expect(bfBudgetRes1.status).toBe('budget_exhausted');
    expect(bfBudgetRes1.caption).toBe('旧描述_预算不足保留');
    expect(tightLlmCalls).toBe(0);
    expect((await store.getMedia(hBudgetBf))?.caption).toBe('旧描述_预算不足保留');
    expect((await store.getMedia(hBudgetBf))?.category).toBeUndefined();

    const bfBudgetRes2 = await tightVision.enqueueHash(hBudgetBf, 'image');
    expect(bfBudgetRes2.status).toBe('cache_hit');
    expect(bfBudgetRes2.caption).toBe('旧描述_预算不足保留');
  });

  it('b41.75 defect 1 e2e: QqbotAdapter -> BotRuntime collects faceType=6 single image as platform sticker offline, while faceType=1 or multi-attachment does not', async () => {
    const tempDir = createTempDir('qqbot-sticker-e2e');
    const dataDir = path.join(tempDir, 'data');
    const stickerPng = makePng('qqbot-e2e-platform-sticker');
    const normalPng = makePng('qqbot-e2e-face1-normal');
    const multiPng1 = makePng('qqbot-e2e-multi-1');
    const multiPng2 = makePng('qqbot-e2e-multi-2');

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const wssAddr = wss.address();
    if (wssAddr === null || typeof wssAddr === 'string') {
      throw new Error('Unexpected wss addr');
    }
    const wsClients: WebSocket[] = [];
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
                session_id: 's-sticker-e2e',
                user: { id: 'FAKE_BOT_SELF', username: 'Bot', bot: true },
                shard: [0, 1],
              },
            }),
          );
        } else if (parsed.op === QQBOT_OP_HEARTBEAT) {
          ws.send(JSON.stringify({ op: QQBOT_OP_HEARTBEAT_ACK }));
        }
      });
    });

    const sharedServer = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'POST' && p === '/app/getAppAccessToken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'TOK', expires_in: 7200 }));
        return;
      }
      if (req.method === 'GET' && p === '/gateway') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: `ws://127.0.0.1:${wssAddr.port}/websocket` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      if (p === '/sticker.png') res.end(stickerPng);
      else if (p === '/normal.png') res.end(normalPng);
      else if (p === '/multi1.png') res.end(multiPng1);
      else res.end(multiPng2);
    });
    const imgServer = sharedServer;
    const qqApiServer = sharedServer;
    cleanups.push(async () => {
      for (const ws of wsClients) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    const clock = new ManualClock(BASE_NOW);
    const runtime = await BotRuntime.create({
      config: createAppConfigWithDefaults({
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
            chat: { provider: 'fake', model: 'm-chat', maxOutputTokens: 200 },
            vision: { provider: 'fake', model: 'hy4-flash', maxOutputTokens: 200 },
          },
        },
        store: { dataDir },
        groups: { allowlist: ['G_QQ_E2E'] },
        qqbot: {
          enabled: true,
          appId: '1900000001',
          secretEnv: 'UNUSED_FOR_TEST',
          allowSend: false,
          readAllMessages: true,
        },
        media: {
          allowedHosts: ['127.0.0.1'],
          vision: { enabled: true },
        },
        stickers: { enabled: true },
      }),
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'm-chat',
        chat: () =>
          Promise.resolve({
            text: '',
            toolCalls: [{ id: 'tc1', name: 'stay_silent', arguments: { reason: 'read-only' } }],
            stopReason: 'tool_use',
          }),
      },
      // Vision returns plain text ("unknown" category) so ONLY platform_sticker triggers collection!
      visionLlmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '普通静态图片无法判定类别',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
          }),
      },
      clock,
      qqbotTestOptions: {
        clientSecretForTests: 'test-secret-value',
        unsafeApiBaseUrlForTests: qqApiServer.baseUrl,
        allowLoopbackGatewayForTests: true,
      },
      mediaTestOptions: {
        allowLoopbackForTests: true,
        allowedLoopbackPortsForTests: [imgServer.port],
      },
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    const ws = wsClients[0]!;
    const emptyExtB64 = Buffer.from(JSON.stringify({ text: '' }), 'utf8').toString('base64');

    // Push 1: faceType=6 + empty ext + 1 image -> collected immediately via platform_sticker
    ws.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'QQ_MSG_STICKER_1',
          group_openid: 'G_QQ_E2E',
          timestamp: '2026-12-08T12:00:00+08:00',
          content: `<faceType=6,faceId="0",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_HUMAN_1', username: 'Alice', bot: false },
          attachments: [
            {
              content_type: 'image/png',
              filename: 'plat.png',
              url: `${imgServer.baseUrl}/sticker.png`,
              size: stickerPng.byteLength,
            },
          ],
        },
      }),
    );

    // Push 2: faceType=1 + empty ext + 1 image -> NOT platform sticker
    ws.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 3,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'QQ_MSG_FACE1',
          group_openid: 'G_QQ_E2E',
          timestamp: '2026-12-08T12:00:01+08:00',
          content: `<faceType=1,faceId="99",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_HUMAN_1', username: 'Alice', bot: false },
          attachments: [
            {
              content_type: 'image/png',
              filename: 'norm.png',
              url: `${imgServer.baseUrl}/normal.png`,
              size: normalPng.byteLength,
            },
          ],
        },
      }),
    );

    // Push 3: faceType=6 + empty ext + 2 images -> NOT platform sticker
    ws.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 4,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'QQ_MSG_MULTI',
          group_openid: 'G_QQ_E2E',
          timestamp: '2026-12-08T12:00:02+08:00',
          content: `<faceType=6,faceId="0",ext="${emptyExtB64}">`,
          author: { member_openid: 'U_HUMAN_1', username: 'Alice', bot: false },
          attachments: [
            { content_type: 'image/png', url: `${imgServer.baseUrl}/multi1.png` },
            { content_type: 'image/png', url: `${imgServer.baseUrl}/multi2.png` },
          ],
        },
      }),
    );

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await runtime.flushEvents();
      await runtime.mediaCache.flush();
      await runtime.visionService.flush();
      await runtime.stickerLibrary.flush();
      if ((await runtime.store.getSticker?.(sha256Hex(stickerPng))) !== null) {
        break;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }

    const collected = await runtime.store.getSticker?.(sha256Hex(stickerPng));
    expect(collected).not.toBeNull();
    expect(collected?.segmentType).toBe('image');
    expect(await runtime.store.getSticker?.(sha256Hex(normalPng))).toBeNull();
    expect(await runtime.store.getSticker?.(sha256Hex(multiPng1))).toBeNull();
    expect(await runtime.store.getSticker?.(sha256Hex(multiPng2))).toBeNull();
  });

  it('b41.75 defect 2: backfill transient failures keep category empty with bounded daily retries across restarts, while deterministic parse failures mark unknown', async () => {
    const tempDir = createTempDir('backfill-transient');
    const mediaDir = path.join(tempDir, 'media');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const transientCases = [
      {
        name: 'timeout',
        err: new LlmError({ category: 'timeout', provider: 'fake', message: 'timeout' }),
      },
      {
        name: '429',
        err: new LlmError({
          category: 'rate_limit',
          provider: 'fake',
          statusCode: 429,
          message: 'HTTP 429',
        }),
      },
      {
        name: '503',
        err: new LlmError({
          category: 'server',
          provider: 'fake',
          statusCode: 503,
          message: 'HTTP 503',
        }),
      },
      {
        name: '402',
        err: new LlmError({
          category: 'invalid_request',
          provider: 'fake',
          statusCode: 402,
          message: 'HTTP 402 payment required',
        }),
      },
      {
        name: 'network',
        err: new LlmError({
          category: 'server',
          provider: 'fake',
          message: 'Network request failed: ECONNRESET',
        }),
      },
    ] as const;

    const bytesByPath = new Map<string, Buffer>();
    const hashes: string[] = [];
    for (const item of transientCases) {
      const buf = makePng(`bf-${item.name}`);
      bytesByPath.set(`/${item.name}.png`, buf);
      hashes.push(sha256Hex(buf));
    }
    const missingCacheImg = makePng('bf-missing-cache');
    const missingCacheHash = sha256Hex(missingCacheImg);
    const deterministicImg = makePng('bf-deterministic-unknown');
    const deterministicHash = sha256Hex(deterministicImg);
    bytesByPath.set('/deterministic.png', deterministicImg);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const buf = bytesByPath.get(p);
      if (buf === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(buf);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    for (const [idx, item] of transientCases.entries()) {
      await mediaCache.enqueueMessage(
        createFakeMessage({
          groupId: 'G_BF',
          messageId: `M_TR_${idx}`,
          segments: [{ type: 'image', url: `${server.baseUrl}/${item.name}.png` }],
        }),
      )[0]!.promise;
      await store.upsertMedia({
        hash: hashes[idx]!,
        mime: 'image/png',
        size: bytesByPath.get(`/${item.name}.png`)!.byteLength,
        localPath: path.join(mediaDir, `${hashes[idx]!}.png`),
        caption: `原描述_${item.name}`,
        captionModel: 'hy4-flash',
        createdAt: BASE_NOW,
      });
    }

    // Missing cached file case: media row exists with caption & no category, but file deleted from disk
    await store.upsertMedia({
      hash: missingCacheHash,
      mime: 'image/png',
      size: missingCacheImg.byteLength,
      localPath: path.join(mediaDir, `${missingCacheHash}.png`),
      caption: '原描述_缓存缺失',
      captionModel: 'hy4-flash',
      createdAt: BASE_NOW,
    });

    // Deterministic case: file exists, caption exists, model returns unparseable category
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G_BF',
        messageId: 'M_DET',
        segments: [{ type: 'image', url: `${server.baseUrl}/deterministic.png` }],
      }),
    )[0]!.promise;
    await store.upsertMedia({
      hash: deterministicHash,
      mime: 'image/png',
      size: deterministicImg.byteLength,
      localPath: path.join(mediaDir, `${deterministicHash}.png`),
      caption: '原描述_确定性失败',
      captionModel: 'hy4-flash',
      createdAt: BASE_NOW,
    });

    let shouldSucceedNow = false;
    const callsByHash = new Map<string, number>();
    const makeVision = () =>
      new MediaVisionService({
        mediaCache,
        llmClient: {
          provider: 'fake',
          kind: 'openai',
          model: 'hy4-flash',
          chat: (req) => {
            const parts: readonly LlmContentPart[] =
              req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
                ? req.messages[0].content
                : [];
            const imgPart = parts.find((p) => p.type === 'image');
            const rawBuf = Buffer.from(
              imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
              'base64',
            );
            const h = sha256Hex(rawBuf);
            callsByHash.set(h, (callsByHash.get(h) ?? 0) + 1);

            if (h === deterministicHash) {
              return Promise.resolve({
                text: '{"description":"确定性不可分类图","category":"weird_cat","emotions":[]}',
                toolCalls: [],
                stopReason: 'stop',
                usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
              });
            }
            if (shouldSucceedNow) {
              return Promise.resolve({
                text: '{"description":"次日补分类成功","category":"sticker","emotions":["happy"]}',
                toolCalls: [],
                stopReason: 'stop',
                usage: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
              });
            }
            const idx = hashes.indexOf(h);
            return Promise.reject(transientCases[idx]!.err);
          },
        },
        visionSlotMaxOutputTokens: 128,
        config: createDefaultMediaVisionConfig(),
        enableStickerClassification: true,
        store,
        budgetLedger: ledger,
        clock,
      });

    const v1 = makeVision();
    cleanups.push(() => v1.stop());

    for (const [idx, item] of transientCases.entries()) {
      const h = hashes[idx]!;
      const res = await v1.enqueueHash(h, 'image');
      expect(res.status).toBe('failed');
      expect(res.caption).toBe(`原描述_${item.name}`);
      expect(res.category).toBeUndefined();
      const row = await store.getMedia(h);
      expect(row?.caption).toBe(`原描述_${item.name}`);
      expect(row?.category).toBeUndefined();
      expect(callsByHash.get(h)).toBe(1);

      // Same day second attempt in same process -> rate-limited, 0 extra LLM calls
      const res2 = await v1.enqueueHash(h, 'image');
      expect(res2.status).toBe('cache_hit');
      expect(res2.caption).toBe(`原描述_${item.name}`);
      expect(callsByHash.get(h)).toBe(1);
    }

    // Missing cached file -> unavailable, keeps caption, leaves category undefined
    const missRes = await v1.enqueueHash(missingCacheHash, 'image');
    expect(missRes.status).toBe('unavailable');
    expect(missRes.caption).toBe('原描述_缓存缺失');
    expect((await store.getMedia(missingCacheHash))?.category).toBeUndefined();

    // Deterministic failure -> marks category='unknown'
    const detRes = await v1.enqueueHash(deterministicHash, 'image');
    expect(detRes.status).toBe('described');
    expect(detRes.category).toBe('unknown');
    expect((await store.getMedia(deterministicHash))?.category).toBe('unknown');

    // Restarted instance on same day -> STILL rate-limited (bounded across restarts!)
    const v2 = makeVision();
    cleanups.push(() => v2.stop());
    for (const [idx, item] of transientCases.entries()) {
      const h = hashes[idx]!;
      const resRestart = await v2.enqueueHash(h, 'image');
      expect(resRestart.status).toBe('cache_hit');
      expect(resRestart.caption).toBe(`原描述_${item.name}`);
      expect(callsByHash.get(h)).toBe(1);
    }

    // Advance 24h + 1ms -> retry allowed and succeeds!
    await clock.advanceBy(24 * 60 * 60 * 1_000 + 1);
    shouldSucceedNow = true;
    const v3 = makeVision();
    cleanups.push(() => v3.stop());
    for (const h of hashes) {
      const resRetry = await v3.enqueueHash(h, 'image');
      expect(resRetry.status).toBe('described');
      expect(resRetry.category).toBe('sticker');
      expect(callsByHash.get(h)).toBe(2);
      expect((await store.getMedia(h))?.category).toBe('sticker');
    }
  });

  it('b41.75 defect 3: validates sticker directory containment and allowed image extensions on selection and deletion', async () => {
    const tempDir = createTempDir('path-validation');
    const stickersDir = path.join(tempDir, 'stickers');
    const outsideDir = path.join(tempDir, 'outside');
    mkdirSync(stickersDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const validPng = makePng('path-val-valid');
    const validHash = sha256Hex(validPng);
    const outsideOnlyPng = makePng('path-val-outside-only');
    const outsideOnlyHash = sha256Hex(outsideOnlyPng);

    const outsideSecret = path.join(outsideDir, `${outsideOnlyHash}.png`);
    writeFileSync(outsideSecret, outsideOnlyPng);

    const badExtHash = sha256Hex(makePng('path-val-bad-ext'));
    const badExtFile = path.join(stickersDir, `${badExtHash}.txt`);
    writeFileSync(badExtFile, 'not-an-image');

    const traversalHash = sha256Hex(makePng('path-val-traversal'));
    const traversalOutside = path.join(outsideDir, 'keep-me.png');
    writeFileSync(traversalOutside, validPng);

    // 1. removeStickerFileFromDisk rejects non-image extensions, traversal, and symlinks
    await expect(
      removeStickerFileFromDisk({
        stickersDir,
        hash: badExtHash,
        ext: 'txt',
      }),
    ).rejects.toThrow();
    expect(existsSync(badExtFile)).toBe(true);

    await expect(
      removeStickerFileFromDisk({
        stickersDir,
        hash: traversalHash,
        ext: '../outside/keep-me.png',
      }),
    ).rejects.toThrow();
    expect(existsSync(traversalOutside)).toBe(true);

    // Symlink inside stickersDir pointing outside must also be rejected on delete and select
    const symHash = sha256Hex(makePng('path-val-symlink'));
    const symPath = path.join(stickersDir, `${symHash}.png`);
    symlinkSync(outsideSecret, symPath);
    await expect(
      removeStickerFileFromDisk({
        stickersDir,
        hash: symHash,
        ext: 'png',
      }),
    ).rejects.toThrow();
    expect(existsSync(outsideSecret)).toBe(true);

    // 2. DefaultStickerSelector never reads outsideSecret (uses <stickersDir>/<hash>.<ext> only)
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    await store.upsertSticker({
      hash: outsideOnlyHash,
      mime: 'image/png',
      ext: 'png',
      size: outsideOnlyPng.byteLength,
      localPath: outsideSecret,
      caption: '越权路径表情',
      category: 'sticker',
      emotions: ['happy'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: BASE_NOW,
    });
    await store.upsertSticker({
      hash: badExtHash,
      mime: 'text/plain',
      ext: 'txt',
      size: 12,
      localPath: badExtFile,
      caption: '非法扩展名',
      category: 'sticker',
      emotions: ['happy'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: BASE_NOW + 1,
    });
    await store.upsertSticker({
      hash: symHash,
      mime: 'image/png',
      ext: 'png',
      size: outsideOnlyPng.byteLength,
      localPath: symPath,
      caption: '符号链接表情',
      category: 'sticker',
      emotions: ['happy'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: BASE_NOW + 2,
    });

    const selector = new DefaultStickerSelector({
      stickersDir,
      store,
      config: { scope: 'global', cooldownMs: 0, recentPenaltyWindowMs: 0 },
    });
    expect(await selector.select({ emotions: ['happy'] })).toEqual([]);
    // Valid sticker inside stickersDir is ignored only if missing, and removing validHash never touches outsideDir
    expect(existsSync(outsideSecret)).toBe(true);
    expect(await removeStickerFileFromDisk({ stickersDir, hash: validHash, ext: 'png' })).toBe(
      false,
    );
  });

  it('b41.75 defect 4: persists new sticker before evicting old ones, cleans orphans on startup, and handles stickers remove unlink failure cleanly', async () => {
    const tempDir = createTempDir('consistency-and-cli-fail');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const dbPath = path.join(tempDir, `${APP_SLUG}.db`);

    const s1 = makePng('cons-old-1');
    const s2 = makePng('cons-new-fail-upsert');
    const h1 = sha256Hex(s1);
    const h2 = sha256Hex(s2);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/1.png' ? s1 : s2);
    });

    const store = await SqliteStore.open({ path: dbPath });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    // 1) If upsertSticker fails (e.g. shutdownMediaStore closing), old sticker MUST NOT be deleted and new file MUST NOT remain an orphan!
    let failNextUpsert = false;
    const faultStore: Store = {
      ...store,
      insertMessage: (m) => store.insertMessage(m),
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: (input) => {
        if (failNextUpsert) {
          return Promise.reject(new Error('simulated_shutdown_timeout'));
        }
        return store.upsertSticker(input);
      },
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: (h) => store.getSticker(h),
      listStickers: (o) => store.listStickers(o),
      getStickerLibraryStats: () => store.getStickerLibraryStats(),
      deleteStickers: (hs) => store.deleteStickers(hs),
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => store.isStickerBlocked(h),
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };

    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true, maxCount: 1 },
      store: faultStore,
      mediaCache,
      clock,
    });
    cleanups.push(() => lib.stop());
    await lib.start();

    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'C_1',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/1.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();
    expect(await store.getSticker(h1)).not.toBeNull();
    expect(existsSync(path.join(stickersDir, `${h1}.png`))).toBe(true);

    failNextUpsert = true;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'C_2',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/2.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();
    // Old sticker MUST survive in DB and on disk; new sticker MUST NOT be an orphan on disk
    expect(await store.getSticker(h1)).not.toBeNull();
    expect(existsSync(path.join(stickersDir, `${h1}.png`))).toBe(true);
    expect(await store.getSticker(h2)).toBeNull();
    expect(existsSync(path.join(stickersDir, `${h2}.png`))).toBe(false);

    // 2) Startup cleanup deletes orphan files in stickersDir that are absent from stickers table
    const orphanHash = sha256Hex(makePng('orphan-file-1'));
    const orphanPath = path.join(stickersDir, `${orphanHash}.png`);
    const orphanTmp = path.join(stickersDir, '.tmp-99999-orphan');
    writeFileSync(orphanPath, makePng('orphan-file-1'));
    writeFileSync(orphanTmp, 'tmp');

    const libStartup = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      clock,
    });
    cleanups.push(() => libStartup.stop());
    await libStartup.start();
    await libStartup.flush();
    expect(existsSync(orphanPath)).toBe(false);
    expect(existsSync(orphanTmp)).toBe(false);
    expect(existsSync(path.join(stickersDir, `${h1}.png`))).toBe(true);

    // 3) stickers remove file unlink failure -> single clear error line, non-zero exit, no stack throw,
    //    and re-running stickers remove OR startup cleanup removes the leftover file
    if (
      process.platform !== 'win32' &&
      typeof process.getuid === 'function' &&
      process.getuid() !== 0
    ) {
      // Non-root POSIX: make stickersDir read-only to test real EACCES unlink failure
      const cliDir = createTempDir('cli-fail');
      const cliDataDir = path.join(cliDir, 'data');
      const cliStickersDir = path.join(cliDataDir, 'stickers');
      mkdirSync(cliStickersDir, { recursive: true });
      const cliCfg = path.join(cliDir, 'config.yaml');
      writeFileSync(
        cliCfg,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: v1
store:
  dataDir: ${JSON.stringify(cliDataDir)}
`,
        'utf8',
      );
      const cliStore = await SqliteStore.open({ path: path.join(cliDataDir, `${APP_SLUG}.db`) });
      const filePath = path.join(cliStickersDir, `${h1}.png`);
      writeFileSync(filePath, s1);
      await cliStore.upsertSticker({
        hash: h1,
        mime: 'image/png',
        ext: 'png',
        size: s1.byteLength,
        localPath: filePath,
        category: 'sticker',
        emotions: ['happy'],
        segmentType: 'sticker',
        isAnimated: false,
        platform: 'qqbot',
        groupId: 'G1',
        collectedAt: BASE_NOW,
      });
      await cliStore.close();

      chmodSync(cliStickersDir, 0o500);
      cleanups.push(() => {
        try {
          chmodSync(cliStickersDir, 0o700);
        } catch {
          // ignore
        }
      });

      const failIo = createMemoryIo();
      const failCode = await runCli(
        ['stickers', 'remove', h1.slice(0, 8), '-c', cliCfg],
        failIo.io,
      );
      expect(failCode).toBe(1);
      expect(failIo.stderr).toHaveLength(1);
      expect(failIo.stderr[0]).not.toContain('\n');

      chmodSync(cliStickersDir, 0o700);
      const rerunIo = createMemoryIo();
      const rerunCode = await runCli(
        ['stickers', 'remove', h1.slice(0, 8), '-c', cliCfg],
        rerunIo.io,
      );
      expect(rerunCode).toBe(0);
      expect(existsSync(filePath)).toBe(false);
    } else {
      // Root or Windows fallback: simulate CLI failure via tampered non-empty dir at file path or invalid localPath,
      // plus verify re-running stickers remove cleans leftover orphan file after blockAndRemoveSticker
      const cliDir = createTempDir('cli-fail-root');
      const cliDataDir = path.join(cliDir, 'data');
      const cliStickersDir = path.join(cliDataDir, 'stickers');
      mkdirSync(cliStickersDir, { recursive: true });
      const cliCfg = path.join(cliDir, 'config.yaml');
      writeFileSync(
        cliCfg,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: v1
store:
  dataDir: ${JSON.stringify(cliDataDir)}
`,
        'utf8',
      );
      const cliStore = await SqliteStore.open({ path: path.join(cliDataDir, `${APP_SLUG}.db`) });
      // Non-regular directory at target file path triggers clear single-line unlink error with non-zero exit (no stack trace)
      const dirCollisionPath = path.join(cliStickersDir, `${h1}.png`);
      mkdirSync(dirCollisionPath, { recursive: true });
      await cliStore.upsertSticker({
        hash: h1,
        mime: 'image/png',
        ext: 'png',
        size: s1.byteLength,
        localPath: dirCollisionPath,
        category: 'sticker',
        emotions: ['happy'],
        segmentType: 'sticker',
        isAnimated: false,
        platform: 'qqbot',
        groupId: 'G1',
        collectedAt: BASE_NOW,
      });
      // Also test leftover file in stickersDir after DB removal can be cleaned on re-run of `stickers remove`
      const leftoverPath = path.join(cliStickersDir, `${h2}.png`);
      writeFileSync(leftoverPath, s2);
      await cliStore.blockAndRemoveSticker({
        hash: h2,
        removedAt: BASE_NOW,
        reason: 'prior_failed_unlink',
      });
      await cliStore.close();

      const failIo = createMemoryIo();
      const failCode = await runCli(
        ['stickers', 'remove', h1.slice(0, 8), '-c', cliCfg],
        failIo.io,
      );
      expect(failCode).toBe(1);
      expect(failIo.stderr).toHaveLength(1);
      expect(failIo.stderr[0]).not.toContain('\n');

      const rerunIo = createMemoryIo();
      const rerunCode = await runCli(
        ['stickers', 'remove', h2.slice(0, 8), '-c', cliCfg],
        rerunIo.io,
      );
      expect(rerunCode).toBe(0);
      expect(existsSync(leftoverPath)).toBe(false);
    }
  });

  it('b41.75 defect 5: static image appearanceCount ignores bot, knownBotIds, and self messages', async () => {
    const tempDir = createTempDir('static-bot-exclusion');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const staticPng = makePng('static-bot-test-meme');
    const staticHash = sha256Hex(staticPng);
    const server = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(staticPng);
    });

    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 200_000, perGroupDailyTokens: null },
      store,
      clock,
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '{"description":"静态沙雕图","category":"sticker","emotions":["funny"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          }),
      },
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true, minAppearancesForStatic: 2 },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1'],
      knownBotIds: ['UNMARKED_BOT_1'],
      selfUserId: 'SELF_BOT_1',
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    const ingest = async (msg: ChatMessage): Promise<void> => {
      await store.insertMessage(msg);
      const handles = mediaCache.enqueueMessage(msg);
      if (handles.length > 0) {
        await Promise.all(handles.map((h) => h.promise));
      } else {
        await store.linkMessageMedia({
          platform: msg.platform,
          groupId: msg.groupId,
          messageId: msg.messageId,
          segmentIndex: 0,
          hash: staticHash,
          createdAt: BASE_NOW,
        });
      }
      await visionService.flush();
      await stickerLibrary.flush();
    };

    // 1. Platform-flagged bot sends static image
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_BOT_1',
        sender: { userId: 'BOT_A', nickname: 'BotA', isBot: true },
        segments: [{ type: 'image', url: `${server.baseUrl}/s.png` }],
      }),
    );
    // 2. Unmarked knownBotIds bot sends static image
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_BOT_2',
        sender: { userId: 'UNMARKED_BOT_1', nickname: 'UnmarkedBot' },
        segments: [{ type: 'image', url: `${server.baseUrl}/s.png` }],
      }),
    );
    // 3. Self bot sends static image
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_SELF',
        sender: { userId: 'SELF_BOT_1', nickname: 'SelfBot' },
        isSelf: true,
        segments: [{ type: 'image', url: `${server.baseUrl}/s.png` }],
      }),
    );

    // 4. First human sends the same static image -> human appearances = 1 (< 2) -> MUST NOT collect!
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_HUMAN_1',
        sender: { userId: 'HUMAN_1', nickname: 'Human1' },
        segments: [{ type: 'image', url: `${server.baseUrl}/s.png` }],
      }),
    );
    expect(await store.getSticker(staticHash)).toBeNull();

    // 5. Second human message -> human appearances = 2 -> collected!
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_HUMAN_2',
        sender: { userId: 'HUMAN_2', nickname: 'Human2' },
        segments: [{ type: 'image', url: `${server.baseUrl}/s.png` }],
      }),
    );
    expect(await store.getSticker(staticHash)).not.toBeNull();
  });

  it('b41.75 defect 7: StickerLibraryService.getStats().queuedTasks reflects tasks waiting in persistence queue', async () => {
    const tempDir = createTempDir('queued-stats');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const p1 = makePng('q-1');
    const p2 = makePng('q-2');
    const p3 = makePng('q-3');
    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      if (p === '/1.png') res.end(p1);
      else if (p === '/2.png') res.end(p2);
      else res.end(p3);
    });

    const clock = new ManualClock(BASE_NOW);
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    let releasePolicy!: () => void;
    let gateStartedResolve!: () => void;
    const gateStarted = new Promise<void>((resolve) => {
      gateStartedResolve = resolve;
    });
    let gateUsed = false;
    const blockingPolicy: StickerReplacementPolicy = {
      selectEvictions: async (req) => {
        if (!gateUsed) {
          gateUsed = true;
          gateStartedResolve();
          await new Promise<void>((resolve) => {
            releasePolicy = resolve;
          });
        }
        return new DefaultStickerReplacementPolicy().selectEvictions(req);
      },
    };

    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true, maxCount: 1 },
      store,
      mediaCache,
      replacementPolicy: blockingPolicy,
      clock,
    });
    cleanups.push(() => lib.stop());
    await lib.start();

    // First sticker fits within maxCount=1
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'Q1',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/1.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();

    // Download 2 & 3 -> onImageCached automatically enqueues Q2 (active in blockingPolicy) and Q3 (queued behind Q2)
    const dl2 = mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'Q2',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/2.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await gateStarted;

    const dl3 = mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'Q3',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/3.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await dl3;

    // Wait via setImmediate (no sleep) until Q3 finishes local readCachedBytes and enters serializePersist queue
    try {
      while (lib.getStats().queuedTasks === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(lib.getStats().queuedTasks).toBe(1);
      expect(lib.getStats().activeTasks).toBe(1);
    } finally {
      releasePolicy?.();
    }
    await dl2;
    await lib.flush();
    expect(lib.getStats().queuedTasks).toBe(0);
    expect(lib.getStats().activeTasks).toBe(0);
  });

  it('b41.75 review item 1: startup orphan cleanup never deletes files when store read fails or stats/list disagree', async () => {
    const tempDir = createTempDir('orphan-guard');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    mkdirSync(stickersDir, { recursive: true });
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const s1 = makePng('guard-keep-1');
    const h1 = sha256Hex(s1);
    const filePath = path.join(stickersDir, `${h1}.png`);
    writeFileSync(filePath, s1);
    await store.upsertSticker({
      hash: h1,
      mime: 'image/png',
      ext: 'png',
      size: s1.byteLength,
      localPath: filePath,
      category: 'sticker',
      emotions: ['happy'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: BASE_NOW,
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock: new ManualClock(BASE_NOW),
    });
    cleanups.push(() => mediaCache.stop());

    // Simulate a guarded/closing store that returns [] for listStickers while stats still shows count=1
    const closingLikeStore: Store = {
      ...store,
      insertMessage: (m) => store.insertMessage(m),
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: (i) => store.upsertSticker(i),
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: (h) => store.getSticker(h),
      listStickers: () => Promise.resolve([]),
      getStickerLibraryStats: () => Promise.resolve({ count: 1, totalBytes: s1.byteLength }),
      deleteStickers: (hs) => store.deleteStickers(hs),
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => store.isStickerBlocked(h),
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };

    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: closingLikeStore,
      mediaCache,
      clock: new ManualClock(BASE_NOW),
    });
    cleanups.push(() => lib.stop());

    const deleted = await lib.cleanupOrphanFiles();
    expect(deleted).toBe(0);
    expect(existsSync(filePath)).toBe(true);

    // Real runtime shutdown guard store: once closing, listStickers/getStickerLibraryStats reject (never return []),
    // and cleanupOrphanFiles preserves all files!
    const guarded = createShutdownGuardedMediaStore(store);
    await guarded.markClosingAndDrain();
    await expect(guarded.store.listStickers?.({})).rejects.toThrow('Store is closing');
    await expect(guarded.store.getStickerLibraryStats?.()).rejects.toThrow('Store is closing');

    const libGuarded = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: guarded.store,
      mediaCache,
      clock: new ManualClock(BASE_NOW),
    });
    cleanups.push(() => libGuarded.stop());
    expect(await libGuarded.cleanupOrphanFiles()).toBe(0);
    expect(existsSync(filePath)).toBe(true);

    // Genuinely empty library (both list=[] and stats.count=0) STILL cleans up true orphan files
    const orphanBytes = makePng('true-orphan-on-empty');
    const orphanHash = sha256Hex(orphanBytes);
    const orphanFile = path.join(stickersDir, `${orphanHash}.png`);
    writeFileSync(orphanFile, orphanBytes);
    await store.deleteStickers([h1]);
    await removeStickerFileFromDisk({ stickersDir, hash: h1, ext: 'png' });

    const libReal = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      clock: new ManualClock(BASE_NOW),
    });
    cleanups.push(() => libReal.stop());
    expect(await libReal.cleanupOrphanFiles()).toBe(1);
    expect(existsSync(orphanFile)).toBe(false);
  });

  it('b41.75 review item 2: selection and stickers remove work after moving dataDir (ignoring stale absolute localPath) and remove writes tombstone', async () => {
    const tempDir = createTempDir('moved-datadir');
    const dirA = path.join(tempDir, 'data-old');
    const dirB = path.join(tempDir, 'data-new');
    const stickersDirA = path.join(dirA, 'stickers');
    const stickersDirB = path.join(dirB, 'stickers');
    mkdirSync(stickersDirA, { recursive: true });

    const s1 = makePng('moved-sticker-1');
    const h1 = sha256Hex(s1);
    const oldFilePath = path.join(stickersDirA, `${h1}.png`);
    const newFilePath = path.join(stickersDirB, `${h1}.png`);
    writeFileSync(oldFilePath, s1);

    const dbPathA = path.join(dirA, `${APP_SLUG}.db`);
    const storeA = await SqliteStore.open({ path: dbPathA });
    await storeA.upsertSticker({
      hash: h1,
      mime: 'image/png',
      ext: 'png',
      size: s1.byteLength,
      localPath: oldFilePath,
      caption: '搬迁表情',
      category: 'sticker',
      emotions: ['happy'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G_MOVED',
      collectedAt: BASE_NOW,
    });
    await storeA.close();

    // Move entire dataDir from dirA -> dirB; dirA no longer exists, DB still stores oldFilePath!
    renameSync(dirA, dirB);
    expect(existsSync(oldFilePath)).toBe(false);
    expect(existsSync(newFilePath)).toBe(true);

    const cfgPath = path.join(tempDir, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: v1
store:
  dataDir: ${JSON.stringify(dirB)}
`,
      'utf8',
    );

    // 1. DefaultStickerSelector against moved dirB MUST find and return newFilePath
    const storeB = await SqliteStore.open({ path: path.join(dirB, `${APP_SLUG}.db`) });
    const selector = new DefaultStickerSelector({
      stickersDir: stickersDirB,
      store: storeB,
      config: { scope: 'global', cooldownMs: 0, recentPenaltyWindowMs: 0 },
    });
    const selected = await selector.select({ emotions: ['happy'] });
    expect(selected).toHaveLength(1);
    expect(selected[0]?.hash).toBe(h1);
    expect(selected[0]?.localPath).toBe(path.resolve(newFilePath));
    await storeB.close();

    // 2. CLI `stickers remove` against moved dirB MUST remove newFilePath and write tombstone
    const removeIo = createMemoryIo();
    const code = await runCli(['stickers', 'remove', h1.slice(0, 8), '-c', cfgPath], removeIo.io);
    expect(code).toBe(0);
    expect(existsSync(newFilePath)).toBe(false);

    const reopenedB = await SqliteStore.open({ path: path.join(dirB, `${APP_SLUG}.db`) });
    cleanups.push(() => reopenedB.close());
    expect(await reopenedB.isStickerBlocked(h1)).toBe(true);
    expect(await reopenedB.getSticker(h1)).toBeNull();
  });

  it('b41.75 review item 3: emits debug log with matched reason and hash prefix without groupId, sender, or caption', async () => {
    const tempDir = createTempDir('debug-log');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const stickerBytes = makePng('debug-log-sticker');
    const stickerHash = sha256Hex(stickerBytes);
    const server = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(stickerBytes);
    });

    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 200_000, perGroupDailyTokens: null },
      store,
      clock,
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '{"description":"保密描述文案","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          }),
      },
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const logs: MediaCacheLogEntry[] = [];
    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['SECRET_GROUP_LOG_CHECK'],
      clock,
      showContent: true,
      onLog: (entry) => logs.push(entry),
    });
    cleanups.push(() => lib.stop());

    await mediaCache.start();
    visionService.start();
    await lib.start();

    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'SECRET_GROUP_LOG_CHECK',
        messageId: 'M_LOG_1',
        sender: { userId: 'SECRET_SENDER_LOG_USER', nickname: 'SecretLogNick' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/s.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await visionService.flush();
    await lib.flush();

    const collectLog = logs.find(
      (l) => l.level === 'debug' && l.data?.['sha256Prefix'] === stickerHash.slice(0, 12),
    );
    expect(collectLog).toBeDefined();
    expect(collectLog?.data?.['reason']).toBe('platform_sticker');
    expect(collectLog?.message).toContain(stickerHash.slice(0, 12));
    expect(collectLog?.message).toContain('platform_sticker');
    expect(collectLog?.groupId).toBeUndefined();
    const serialized = JSON.stringify(collectLog);
    expect(serialized).not.toContain('SECRET_GROUP_LOG_CHECK');
    expect(serialized).not.toContain('SECRET_SENDER_LOG_USER');
    expect(serialized).not.toContain('SecretLogNick');
    expect(serialized).not.toContain('保密描述文案');
  });

  it('b41.76 items 1 & 2: logs warn on empty output and classification fallback without leaking text, and records 24h cooldown on empty output without marking unknown', async () => {
    const tempDir = createTempDir('b4176-observability');
    const mediaDir = path.join(tempDir, 'media');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const imgEmptyFresh = makePng('b4176-empty-fresh');
    const hEmptyFresh = sha256Hex(imgEmptyFresh);
    const imgEmptyBackfill = makePng('b4176-empty-backfill');
    const hEmptyBackfill = sha256Hex(imgEmptyBackfill);
    const imgFallbackPlain = makePng('b4176-fallback-plain');
    const hFallbackPlain = sha256Hex(imgFallbackPlain);
    const imgFallbackTrunc = makePng('b4176-fallback-trunc');
    const hFallbackTrunc = sha256Hex(imgFallbackTrunc);
    const imgPlainOff = makePng('b4176-plain-off');
    const hPlainOff = sha256Hex(imgPlainOff);

    const byPath = new Map<string, Buffer>([
      ['/empty-fresh.png', imgEmptyFresh],
      ['/empty-bf.png', imgEmptyBackfill],
      ['/fb-plain.png', imgFallbackPlain],
      ['/fb-trunc.png', imgFallbackTrunc],
      ['/plain-off.png', imgPlainOff],
    ]);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const buf = byPath.get(p);
      if (buf === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(buf);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    for (const [mid, p] of [
      ['M_EF', '/empty-fresh.png'],
      ['M_EBF', '/empty-bf.png'],
      ['M_FBP', '/fb-plain.png'],
      ['M_FBT', '/fb-trunc.png'],
      ['M_PO', '/plain-off.png'],
    ] as const) {
      await mediaCache.enqueueMessage(
        createFakeMessage({
          groupId: 'G_76',
          messageId: mid,
          segments: [{ type: 'image', url: `${server.baseUrl}${p}` }],
        }),
      )[0]!.promise;
    }

    await store.upsertMedia({
      hash: hEmptyBackfill,
      mime: 'image/png',
      size: imgEmptyBackfill.byteLength,
      localPath: path.join(mediaDir, `${hEmptyBackfill}.png`),
      caption: '原有保留描述_秘密文案',
      captionModel: 'hy4-flash',
      createdAt: BASE_NOW,
    });

    let retrySuccess = false;
    const callsByHash = new Map<string, number>();
    const logs: MediaCacheLogEntry[] = [];

    const makeLlm = (): LlmClient => ({
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        const parts: readonly LlmContentPart[] =
          req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
            ? req.messages[0].content
            : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const rawBuf = Buffer.from(
          imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
          'base64',
        );
        const h = sha256Hex(rawBuf);
        callsByHash.set(h, (callsByHash.get(h) ?? 0) + 1);

        if (h === hEmptyFresh) {
          if (retrySuccess) {
            return Promise.resolve({
              text: '{"description":"次日恢复成功的描述","category":"sticker","emotions":["happy"]}',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 111, outputTokens: 25, totalTokens: 136 },
            });
          }
          return Promise.resolve({
            text: '',
            toolCalls: [],
            stopReason: 'length',
            usage: { inputTokens: 120, outputTokens: 160, totalTokens: 280 },
          });
        }
        if (h === hEmptyBackfill) {
          return Promise.resolve({
            text: '{"category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 130, outputTokens: 18, totalTokens: 148 },
          });
        }
        if (h === hFallbackPlain) {
          return Promise.resolve({
            text: '模型泄露测试纯文本描述_绝不能进日志',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 140, outputTokens: 22, totalTokens: 162 },
          });
        }
        if (h === hFallbackTrunc) {
          return Promise.resolve({
            text: '{"description":"截断前描述_绝不能进日志","category":"st',
            toolCalls: [],
            stopReason: 'length',
            usage: { inputTokens: 150, outputTokens: 160, totalTokens: 310 },
          });
        }
        return Promise.resolve({
          text: '   ',
          toolCalls: [],
          stopReason: 'content_filter',
          usage: { inputTokens: 90, outputTokens: 5, totalTokens: 95 },
        });
      },
    });

    const visionOn = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
      onLog: (e) => logs.push(e),
    });
    cleanups.push(() => visionOn.stop());

    // 1. Fresh image returning empty output (stopReason='length')
    const rFresh1 = await visionOn.enqueueHash(hEmptyFresh, 'image');
    expect(rFresh1.status).toBe('empty_output');
    const rowFresh1 = await store.getMedia(hEmptyFresh);
    expect(rowFresh1?.caption).toBeNull();
    expect(rowFresh1?.category).toBeUndefined();
    expect(rowFresh1?.classificationAttemptedAt).toBe(BASE_NOW);

    const warnFresh = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hEmptyFresh.slice(0, 12),
    );
    expect(warnFresh).toBeDefined();
    expect(warnFresh?.data).toMatchObject({
      stopReason: 'length',
      inputTokens: 120,
      outputTokens: 160,
      rawOutputLength: 0,
    });
    expect(typeof warnFresh?.data?.['failureCategory']).toBe('string');

    // Same-day retry in same instance & restarted instance -> 0 extra LLM calls!
    await visionOn.enqueueHash(hEmptyFresh, 'image');
    expect(callsByHash.get(hEmptyFresh)).toBe(1);

    const visionRestarted = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
      onLog: (e) => logs.push(e),
    });
    cleanups.push(() => visionRestarted.stop());
    await visionRestarted.enqueueHash(hEmptyFresh, 'image');
    expect(callsByHash.get(hEmptyFresh)).toBe(1);

    // 2. Backfill image returning JSON without description -> keeps old caption, NO 'unknown', sets classificationAttemptedAt
    const rBf = await visionOn.enqueueHash(hEmptyBackfill, 'image');
    expect(rBf.status).toBe('empty_output');
    expect(rBf.caption).toBe('原有保留描述_秘密文案');
    const rowBf = await store.getMedia(hEmptyBackfill);
    expect(rowBf?.caption).toBe('原有保留描述_秘密文案');
    expect(rowBf?.category).toBeUndefined();
    expect(rowBf?.classificationAttemptedAt).toBe(BASE_NOW);
    await visionRestarted.enqueueHash(hEmptyBackfill, 'image');
    expect(callsByHash.get(hEmptyBackfill)).toBe(1);

    const warnBf = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hEmptyBackfill.slice(0, 12),
    );
    expect(warnBf).toBeDefined();
    expect(warnBf?.data).toMatchObject({
      stopReason: 'stop',
      inputTokens: 130,
      outputTokens: 18,
      rawOutputLength: '{"category":"sticker","emotions":["happy"]}'.length,
    });
    expect(JSON.stringify(warnBf)).not.toContain('原有保留描述_秘密文案');
    expect(JSON.stringify(warnBf)).not.toContain('"emotions"');

    // 3. Fallback to unknown (plain text & truncated JSON) MUST emit warn with stats and NO raw text/caption
    const rPlain = await visionOn.enqueueHash(hFallbackPlain, 'image');
    expect(rPlain.status).toBe('described');
    expect(rPlain.category).toBe('unknown');
    const warnPlain = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hFallbackPlain.slice(0, 12),
    );
    expect(warnPlain).toBeDefined();
    expect(warnPlain?.data).toMatchObject({
      stopReason: 'stop',
      inputTokens: 140,
      outputTokens: 22,
      rawOutputLength: '模型泄露测试纯文本描述_绝不能进日志'.length,
    });
    expect(JSON.stringify(warnPlain)).not.toContain('模型泄露测试纯文本描述_绝不能进日志');

    const rTrunc = await visionOn.enqueueHash(hFallbackTrunc, 'image');
    expect(rTrunc.status).toBe('described');
    expect(rTrunc.category).toBeUndefined();
    expect((await store.getMedia(hFallbackTrunc))?.caption).toBe('截断前描述_绝不能进日志');
    expect((await store.getMedia(hFallbackTrunc))?.category).toBeUndefined();
    const warnTrunc = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hFallbackTrunc.slice(0, 12),
    );
    expect(warnTrunc).toBeDefined();
    expect(warnTrunc?.data).toMatchObject({
      stopReason: 'length',
      inputTokens: 150,
      outputTokens: 160,
      rawOutputLength: '{"description":"截断前描述_绝不能进日志","category":"st'.length,
    });
    expect(JSON.stringify(warnTrunc)).not.toContain('截断前描述_绝不能进日志');

    // 4. Classification disabled empty output ALSO emits warn with stopReason/tokens/rawLength/failureCategory,
    //    writes classificationAttemptedAt, rate-limits within 24h (even across restarts), and never injects empty caption!
    const visionOff = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: false,
      store,
      budgetLedger: ledger,
      clock,
      onLog: (e) => logs.push(e),
    });
    cleanups.push(() => visionOff.stop());
    const rOff = await visionOff.enqueueHash(hPlainOff, 'image');
    expect(rOff.status).toBe('empty_output');
    const rowOff1 = await store.getMedia(hPlainOff);
    expect(rowOff1?.caption).toBeNull();
    expect(rowOff1?.classificationAttemptedAt).toBe(BASE_NOW);
    const warnOff = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hPlainOff.slice(0, 12),
    );
    expect(warnOff).toBeDefined();
    expect(warnOff?.data).toMatchObject({
      stopReason: 'content_filter',
      inputTokens: 90,
      outputTokens: 5,
      rawOutputLength: 3,
    });
    // Same-day retry in same instance & restarted instance -> 0 extra LLM calls!
    const rOffRepeat = await visionOff.enqueueHash(hPlainOff, 'image');
    expect(rOffRepeat.status).toBe('skipped');
    expect(callsByHash.get(hPlainOff)).toBe(1);

    const visionOffRestarted = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: false,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionOffRestarted.stop());
    const rOffRestarted = await visionOffRestarted.enqueueHash(hPlainOff, 'image');
    expect(rOffRestarted.status).toBe('skipped');
    expect(callsByHash.get(hPlainOff)).toBe(1);

    // Must NOT inject empty description into conversation context
    const resolverOff = await visionOffRestarted.prepareDescriptionsForMessages({
      platform: 'qqbot',
      groupId: 'G_76',
      messages: [
        createFakeMessage({
          groupId: 'G_76',
          messageId: 'M_PO',
          segments: [{ type: 'image', url: `${server.baseUrl}/plain-off.png` }],
        }),
      ],
    });
    expect(
      resolverOff(
        { type: 'image' },
        { message: createFakeMessage({ groupId: 'G_76', messageId: 'M_PO' }), index: 0 },
      ),
    ).toBeUndefined();

    // 5. After 24h + 1ms, empty_output fresh image retries once and succeeds!
    await clock.advanceBy(24 * 60 * 60 * 1_000 + 1);
    retrySuccess = true;
    const visionNextDay = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionNextDay.stop());
    const rRetry = await visionNextDay.enqueueHash(hEmptyFresh, 'image');
    expect(rRetry.status).toBe('described');
    expect(rRetry.category).toBe('sticker');
    expect(callsByHash.get(hEmptyFresh)).toBe(2);
  });

  it('b41.76 follow-up 2: emits warn with numeric stats and reason (no raw text/caption) when stopReason is length even if caption is non-empty', async () => {
    const tempDir = createTempDir('b4176-trunc-warn');
    const mediaDir = path.join(tempDir, 'media');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const imgOff = makePng('trunc-nonempty-off');
    const hOff = sha256Hex(imgOff);
    const imgOn = makePng('trunc-nonempty-on');
    const hOn = sha256Hex(imgOn);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/off.png' ? imgOff : imgOn);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G_TW',
        messageId: 'M_TW_1',
        segments: [{ type: 'image', url: `${server.baseUrl}/off.png` }],
      }),
    )[0]!.promise;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G_TW',
        messageId: 'M_TW_2',
        segments: [{ type: 'image', url: `${server.baseUrl}/on.png` }],
      }),
    )[0]!.promise;

    const logs: MediaCacheLogEntry[] = [];
    const client: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        const parts: readonly LlmContentPart[] =
          req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
            ? req.messages[0].content
            : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const rawBuf = Buffer.from(
          imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
          'base64',
        );
        if (rawBuf.equals(imgOff)) {
          return Promise.resolve({
            text: '分类关闭被截断的非空描述_绝密文本',
            toolCalls: [],
            stopReason: 'length',
            usage: { inputTokens: 105, outputTokens: 512, totalTokens: 617 },
          });
        }
        return Promise.resolve({
          text: '{"description":"分类开启被截断的非空描述_绝密文本","category":"sticker","emotions":["hap',
          toolCalls: [],
          stopReason: 'length',
          usage: { inputTokens: 115, outputTokens: 512, totalTokens: 627 },
        });
      },
    };

    const visionOff = new MediaVisionService({
      mediaCache,
      llmClient: client,
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: false,
      store,
      budgetLedger: ledger,
      clock,
      onLog: (e) => logs.push(e),
    });
    cleanups.push(() => visionOff.stop());

    const resOff = await visionOff.enqueueHash(hOff, 'image');
    expect(resOff.status).toBe('described');
    expect(resOff.caption).toBe('分类关闭被截断的非空描述_绝密文本');
    const warnOff = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hOff.slice(0, 12),
    );
    expect(warnOff).toBeDefined();
    expect(warnOff?.data).toMatchObject({
      stopReason: 'length',
      inputTokens: 105,
      outputTokens: 512,
      rawOutputLength: '分类关闭被截断的非空描述_绝密文本'.length,
    });
    expect(typeof warnOff?.data?.['reason']).toBe('string');
    expect(JSON.stringify(warnOff)).not.toContain('分类关闭被截断的非空描述_绝密文本');

    const visionOn = new MediaVisionService({
      mediaCache,
      llmClient: client,
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
      onLog: (e) => logs.push(e),
    });
    cleanups.push(() => visionOn.stop());

    const resOn = await visionOn.enqueueHash(hOn, 'image');
    expect(resOn.status).toBe('described');
    expect(resOn.caption).toBe('分类开启被截断的非空描述_绝密文本');
    expect(resOn.category).toBe('sticker');
    const warnOn = logs.find(
      (l) => l.level === 'warn' && l.data?.['sha256Prefix'] === hOn.slice(0, 12),
    );
    expect(warnOn).toBeDefined();
    expect(warnOn?.data).toMatchObject({
      stopReason: 'length',
      inputTokens: 115,
      outputTokens: 512,
      rawOutputLength:
        '{"description":"分类开启被截断的非空描述_绝密文本","category":"sticker","emotions":["hap'
          .length,
    });
    expect(typeof warnOn?.data?.['reason']).toBe('string');
    expect(JSON.stringify(warnOn)).not.toContain('分类开启被截断的非空描述_绝密文本');
  });

  it('b41.76 follow-up 1: unifies media.vision.maxOutputTokens (default 512, capped by vision slot) and rejects removed classificationMaxOutputTokens', async () => {
    const tempDir = createTempDir('b4176-token-budget');
    const cfgPath = path.join(tempDir, 'config.yaml');
    writeFileSync(
      cfgPath,
      `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: hy4-flash
      maxOutputTokens: 1024
`,
      'utf8',
    );

    const loadedDefault = loadConfig({ configPath: cfgPath, env: {} });
    expect(loadedDefault.config.media.vision.maxOutputTokens).toBe(512);
    expect('classificationMaxOutputTokens' in loadedDefault.config.media.vision).toBe(false);

    const loadedOverride = loadConfig({
      configPath: cfgPath,
      env: { IR1S_MEDIA_VISION_MAX_OUTPUT_TOKENS: '768' },
    });
    expect(loadedOverride.config.media.vision.maxOutputTokens).toBe(768);

    // Old classificationMaxOutputTokens key must be rejected by strict schema
    const legacyCfgPath = path.join(tempDir, 'legacy.yaml');
    writeFileSync(
      legacyCfgPath,
      `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: hy4-flash
media:
  vision:
    classificationMaxOutputTokens: 512
`,
      'utf8',
    );
    expect(() => loadConfig({ configPath: legacyCfgPath, env: {} })).toThrow();

    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const mediaDir = path.join(tempDir, 'media');
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 200_000, perGroupDailyTokens: null },
      store,
      clock,
    });
    const img1 = makePng('budget-off');
    const img2 = makePng('budget-on');
    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/1.png' ? img1 : img2);
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'B1',
        segments: [{ type: 'image', url: `${server.baseUrl}/1.png` }],
      }),
    )[0]!.promise;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'B2',
        segments: [{ type: 'image', url: `${server.baseUrl}/2.png` }],
      }),
    )[0]!.promise;

    const observedMaxTokens: number[] = [];
    const client: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        observedMaxTokens.push(req.maxTokens ?? -1);
        return Promise.resolve({
          text: '{"description":"正常描述","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 30, outputTokens: 20, totalTokens: 50 },
        });
      },
    };

    const vOff = new MediaVisionService({
      mediaCache,
      llmClient: client,
      visionSlotMaxOutputTokens: 1024,
      config: loadedDefault.config.media.vision,
      enableStickerClassification: false,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOff.stop());
    await vOff.enqueueHash(sha256Hex(img1), 'image');

    const vOn = new MediaVisionService({
      mediaCache,
      llmClient: client,
      visionSlotMaxOutputTokens: 256,
      config: loadedDefault.config.media.vision,
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOn.stop());
    await vOn.enqueueHash(sha256Hex(img2), 'image');

    expect(observedMaxTokens).toEqual([512, 256]);
  });

  it('b41.76 review items 1 & 2: classification-off empty_output retries after 24h, and classification-on stopReason=length fallback treats category as transient (24h limit + retryable) while complete fallback marks unknown', async () => {
    const tempDir = createTempDir('b4176-review-1-2');
    const mediaDir = path.join(tempDir, 'media');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const imgOffEmpty = makePng('rev-off-empty');
    const hOffEmpty = sha256Hex(imgOffEmpty);
    const imgTruncFallback = makePng('rev-trunc-fallback');
    const hTruncFallback = sha256Hex(imgTruncFallback);
    const imgCompleteFallback = makePng('rev-complete-fallback');
    const hCompleteFallback = sha256Hex(imgCompleteFallback);

    const byPath = new Map<string, Buffer>([
      ['/off-empty.png', imgOffEmpty],
      ['/trunc-fb.png', imgTruncFallback],
      ['/complete-fb.png', imgCompleteFallback],
    ]);
    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const buf = byPath.get(p);
      if (buf === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(buf);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    for (const [mid, p] of [
      ['M_OE', '/off-empty.png'],
      ['M_TF', '/trunc-fb.png'],
      ['M_CF', '/complete-fb.png'],
    ] as const) {
      await mediaCache.enqueueMessage(
        createFakeMessage({
          groupId: 'G_REV',
          messageId: mid,
          segments: [{ type: 'image', url: `${server.baseUrl}${p}` }],
        }),
      )[0]!.promise;
    }

    let recoverNextDay = false;
    const callsByHash = new Map<string, number>();
    const makeLlm = (): LlmClient => ({
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        const parts: readonly LlmContentPart[] =
          req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
            ? req.messages[0].content
            : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const rawBuf = Buffer.from(
          imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
          'base64',
        );
        const h = sha256Hex(rawBuf);
        callsByHash.set(h, (callsByHash.get(h) ?? 0) + 1);

        if (h === hOffEmpty) {
          return Promise.resolve({
            text: recoverNextDay ? '次日成功描述的图片' : '',
            toolCalls: [],
            stopReason: recoverNextDay ? 'stop' : 'length',
            usage: { inputTokens: 80, outputTokens: recoverNextDay ? 20 : 512, totalTokens: 100 },
          });
        }
        if (h === hTruncFallback) {
          return Promise.resolve({
            text: recoverNextDay
              ? '{"description":"次日完整描述","category":"sticker","emotions":["happy"]}'
              : '{"description":"被截断保留的描述","category":"mem',
            toolCalls: [],
            stopReason: recoverNextDay ? 'stop' : 'length',
            usage: { inputTokens: 90, outputTokens: recoverNextDay ? 30 : 512, totalTokens: 120 },
          });
        }
        return Promise.resolve({
          text: '{"description":"完整回复但无效分类","category":"invalid_cat","emotions":[]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 90, outputTokens: 25, totalTokens: 115 },
        });
      },
    });

    // 1. Classification OFF empty_output: writes classificationAttemptedAt, skips within 24h, recovers after 24h
    const vOff1 = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: false,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOff1.stop());

    const rOff1 = await vOff1.enqueueHash(hOffEmpty, 'image');
    expect(rOff1.status).toBe('empty_output');
    expect((await store.getMedia(hOffEmpty))?.classificationAttemptedAt).toBe(BASE_NOW);
    expect((await store.getMedia(hOffEmpty))?.caption).toBeNull();
    expect(await vOff1.enqueueHash(hOffEmpty, 'image')).toEqual({
      status: 'skipped',
      hash: hOffEmpty,
    });
    expect(callsByHash.get(hOffEmpty)).toBe(1);

    // 2. Classification ON: stopReason='length' fallback keeps caption, leaves category NULL, rate-limits 24h;
    //    stopReason='stop' fallback marks category='unknown' permanently
    const vOn1 = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOn1.stop());

    const rTrunc1 = await vOn1.enqueueHash(hTruncFallback, 'image');
    expect(rTrunc1.status).toBe('described');
    expect(rTrunc1.caption).toBe('被截断保留的描述');
    expect(rTrunc1.category).toBeUndefined();
    const rowTrunc1 = await store.getMedia(hTruncFallback);
    expect(rowTrunc1?.caption).toBe('被截断保留的描述');
    expect(rowTrunc1?.category).toBeUndefined();
    expect(rowTrunc1?.classificationAttemptedAt).toBe(BASE_NOW);

    // Same-day repeat (same instance & restarted) -> cache_hit with preserved caption, 0 extra LLM calls
    const rTrunc2 = await vOn1.enqueueHash(hTruncFallback, 'image');
    expect(rTrunc2).toEqual({
      status: 'cache_hit',
      hash: hTruncFallback,
      caption: '被截断保留的描述',
    });
    expect(callsByHash.get(hTruncFallback)).toBe(1);

    const vOnRestarted = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOnRestarted.stop());
    const rTruncRestarted = await vOnRestarted.enqueueHash(hTruncFallback, 'image');
    expect(rTruncRestarted).toEqual({
      status: 'cache_hit',
      hash: hTruncFallback,
      caption: '被截断保留的描述',
    });
    expect(callsByHash.get(hTruncFallback)).toBe(1);

    // Complete reply without valid category -> permanently marked 'unknown' (no retry even after 24h)
    const rComp1 = await vOn1.enqueueHash(hCompleteFallback, 'image');
    expect(rComp1.status).toBe('described');
    expect(rComp1.category).toBe('unknown');
    expect((await store.getMedia(hCompleteFallback))?.category).toBe('unknown');

    // Advance 24h + 1ms -> both off-empty and trunc-fallback retry once and succeed! Complete-fallback stays cached!
    await clock.advanceBy(24 * 60 * 60 * 1_000 + 1);
    recoverNextDay = true;

    const vOffNext = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: false,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOffNext.stop());
    const rOffNext = await vOffNext.enqueueHash(hOffEmpty, 'image');
    expect(rOffNext).toEqual({
      status: 'described',
      hash: hOffEmpty,
      caption: '次日成功描述的图片',
    });
    expect(callsByHash.get(hOffEmpty)).toBe(2);

    const vOnNext = new MediaVisionService({
      mediaCache,
      llmClient: makeLlm(),
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => vOnNext.stop());
    const rTruncNext = await vOnNext.enqueueHash(hTruncFallback, 'image');
    expect(rTruncNext).toMatchObject({
      status: 'described',
      hash: hTruncFallback,
      caption: '次日完整描述',
      category: 'sticker',
      emotions: ['happy'],
    });
    expect(callsByHash.get(hTruncFallback)).toBe(2);

    const rCompNext = await vOnNext.enqueueHash(hCompleteFallback, 'image');
    expect(rCompNext.status).toBe('cache_hit');
    expect(callsByHash.get(hCompleteFallback)).toBe(1);
  });

  it('b41.77 regression: enriches unknown/emotionless stickers on reappearance or late vision completion without extra calls, preserves screenshot/photo platform stickers, guards valid categories, and never resurrects removed stickers', async () => {
    const tempDir = createTempDir('b4177-enrich');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const platRetryPng = makePng('b4177-plat-retry');
    const hPlatRetry = sha256Hex(platRetryPng);
    const gifTrunc = makeValidGif({ animated: true, idByte: 0x77 });
    const hGifTrunc = sha256Hex(gifTrunc);
    const platLatePng = makePng('b4177-plat-late');
    const hPlatLate = sha256Hex(platLatePng);
    const platShotPng = makePng('b4177-plat-screenshot');
    const hPlatShot = sha256Hex(platShotPng);
    const platPhotoPng = makePng('b4177-plat-photo');
    const hPlatPhoto = sha256Hex(platPhotoPng);
    const platMissingEmotionPng = makePng('b4177-missing-emotion');
    const hPlatMissingEmotion = sha256Hex(platMissingEmotionPng);
    const platKeepValidPng = makePng('b4177-keep-valid');
    const hPlatKeepValid = sha256Hex(platKeepValidPng);
    const platRemovedPng = makePng('b4177-removed');
    const hPlatRemoved = sha256Hex(platRemovedPng);
    const platCachedMediaPng = makePng('b4177-cached-media-backfill');
    const hPlatCachedMedia = sha256Hex(platCachedMediaPng);

    const byPath = new Map<string, { readonly bytes: Buffer; readonly mime: string }>([
      ['/plat-retry.png', { bytes: platRetryPng, mime: 'image/png' }],
      ['/gif-trunc.gif', { bytes: gifTrunc, mime: 'image/gif' }],
      ['/plat-late.png', { bytes: platLatePng, mime: 'image/png' }],
      ['/plat-shot.png', { bytes: platShotPng, mime: 'image/png' }],
      ['/plat-photo.png', { bytes: platPhotoPng, mime: 'image/png' }],
      ['/missing-emotion.png', { bytes: platMissingEmotionPng, mime: 'image/png' }],
      ['/keep-valid.png', { bytes: platKeepValidPng, mime: 'image/png' }],
      ['/removed.png', { bytes: platRemovedPng, mime: 'image/png' }],
      ['/cached-media.png', { bytes: platCachedMediaPng, mime: 'image/png' }],
    ]);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const item = byPath.get(p);
      if (item === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': item.mime });
      res.end(item.bytes);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());

    let failTransient = true;
    let returnTruncated = true;
    let returnUnknownForKeepValid = false;
    const visionCallsByHash = new Map<string, number>();

    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        const parts: readonly LlmContentPart[] =
          req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
            ? req.messages[0].content
            : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const rawBuf = Buffer.from(
          imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
          'base64',
        );
        const h =
          rawBuf.subarray(0, 3).toString('ascii') === 'GIF' && rawBuf.includes(0x77)
            ? hGifTrunc
            : sha256Hex(rawBuf);
        visionCallsByHash.set(h, (visionCallsByHash.get(h) ?? 0) + 1);

        if (h === hPlatRetry) {
          if (failTransient) {
            return Promise.reject(
              new LlmError({
                category: 'server',
                provider: 'fake',
                message: 'temporary 503',
                retryable: true,
                statusCode: 503,
              }),
            );
          }
          return Promise.resolve({
            text: '{"description":"举爪欢呼的柴犬","category":"sticker","emotions":["happy","funny"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85 },
          });
        }
        if (rawBuf.subarray(0, 3).toString('ascii') === 'GIF' && rawBuf.includes(0x77)) {
          if (returnTruncated) {
            return Promise.resolve({
              text: '{"description":"被截断的动图","category":"st',
              toolCalls: [],
              stopReason: 'length',
              usage: { inputTokens: 60, outputTokens: 160, totalTokens: 220 },
            });
          }
          return Promise.resolve({
            text: '{"description":"完整摇尾巴动图猫猫","category":"sticker","emotions":["happy","love"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 25, totalTokens: 85 },
          });
        }
        if (h === hPlatLate) {
          return Promise.resolve({
            text: '{"description":"晚到识图比心小熊","category":"sticker","emotions":["love"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 22, totalTokens: 82 },
          });
        }
        if (h === hPlatShot) {
          if (failTransient) {
            return Promise.reject(new Error('transient vision error'));
          }
          return Promise.resolve({
            text: '{"description":"电脑终端截图表情","category":"screenshot","emotions":["confused"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 22, totalTokens: 82 },
          });
        }
        if (h === hPlatPhoto) {
          if (failTransient) {
            return Promise.reject(new Error('transient vision error'));
          }
          return Promise.resolve({
            text: '{"description":"可爱小猫实拍照片","category":"photo","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 60, outputTokens: 22, totalTokens: 82 },
          });
        }
        if (h === hPlatKeepValid) {
          if (returnUnknownForKeepValid) {
            return Promise.resolve({
              text: '无法判定分类的纯文本',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 50, outputTokens: 15, totalTokens: 65 },
            });
          }
          return Promise.resolve({
            text: '{"description":"已有好描述的点赞表情","category":"sticker","emotions":["agree"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
          });
        }
        if (h === hPlatRemoved) {
          if (failTransient) {
            return Promise.reject(new Error('transient vision error'));
          }
          return Promise.resolve({
            text: '{"description":"已屏蔽不应复活的表情","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
          });
        }
        return Promise.resolve({
          text: '{"description":"常规贴纸","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 50, outputTokens: 20, totalTokens: 70 },
        });
      },
    };

    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1', 'G2'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    const ingestAndFlush = async (msg: ChatMessage): Promise<void> => {
      await store.insertMessage(msg);
      const handles = mediaCache.enqueueMessage(msg);
      await Promise.all(handles.map((h) => h.promise));
      await visionService.flush();
      await stickerLibrary.flush();
    };

    // 1. Initial collection when vision fails or truncates: collected with category='unknown', emotions=[]
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_RETRY_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-retry.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_GIF_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [{ type: 'image', url: `${server.baseUrl}/gif-trunc.gif` }],
      }),
    );
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_SHOT_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-shot.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_PHOTO_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-photo.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_REM_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/removed.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );

    expect(await store.getSticker(hPlatRetry)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: null,
    });
    expect(await store.getSticker(hGifTrunc)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: '被截断的动图',
    });
    expect(await store.getSticker(hPlatShot)).toMatchObject({ category: 'unknown', emotions: [] });
    expect(await store.getSticker(hPlatPhoto)).toMatchObject({ category: 'unknown', emotions: [] });
    expect(await store.getSticker(hPlatRemoved)).toMatchObject({
      category: 'unknown',
      emotions: [],
    });

    // 2. Truncated GIF reappears within 24h -> MUST respect 24h cooldown (0 extra LLM calls!)
    await clock.advanceBy(60 * 60 * 1_000);
    returnTruncated = false;
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G2',
        messageId: 'M_77_GIF_WITHIN_24H',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [{ type: 'image', url: `${server.baseUrl}/gif-trunc.gif` }],
      }),
    );
    expect(visionCallsByHash.get(hGifTrunc)).toBe(1);
    expect((await store.getSticker(hGifTrunc))?.category).toBe('unknown');

    // 3. Remove hPlatRemoved via blockAndRemoveSticker + delete disk file before vision recovers
    await store.blockAndRemoveSticker({
      hash: hPlatRemoved,
      removedAt: clock.now(),
      reason: 'cli',
    });
    await removeStickerFileFromDisk({ stickersDir, hash: hPlatRemoved, ext: 'png' });

    // 4. Advance past 24h and let vision succeed; reappearances enrich stickers without extra calls!
    await clock.advanceBy(24 * 60 * 60 * 1_000 + 1);
    failTransient = false;

    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G2',
        messageId: 'M_77_RETRY_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-retry.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    expect(visionCallsByHash.get(hPlatRetry)).toBe(2);
    expect(await store.getSticker(hPlatRetry)).toMatchObject({
      category: 'sticker',
      emotions: ['happy', 'funny'],
      caption: '举爪欢呼的柴犬',
    });
    // Now selectable by emotion!
    const selectedHappy = await stickerLibrary.select({
      platform: 'qqbot',
      groupId: 'G1',
      emotions: ['happy'],
    });
    expect(selectedHappy.some((s) => s.hash === hPlatRetry)).toBe(true);

    // Next appearance of already-enriched sticker makes 0 extra vision calls
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_RETRY_3',
        sender: { userId: 'U3', nickname: 'Carol' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-retry.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    expect(visionCallsByHash.get(hPlatRetry)).toBe(2);

    // GIF past 24h retries once and updates category, emotions, and full caption!
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_GIF_AFTER_24H',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [{ type: 'image', url: `${server.baseUrl}/gif-trunc.gif` }],
      }),
    );
    expect(visionCallsByHash.get(hGifTrunc)).toBe(2);
    expect(await store.getSticker(hGifTrunc)).toMatchObject({
      category: 'sticker',
      emotions: ['happy', 'love'],
      caption: '完整摇尾巴动图猫猫',
    });

    // 5. Platform stickers classified as screenshot or photo MUST get enriched and MUST NOT be deleted!
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_SHOT_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-shot.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_PHOTO_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/plat-photo.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    const shotRec = await store.getSticker(hPlatShot);
    expect(shotRec).toMatchObject({
      category: 'screenshot',
      emotions: ['confused'],
      caption: '电脑终端截图表情',
    });
    expect(existsSync(path.join(stickersDir, `${hPlatShot}.png`))).toBe(true);
    const photoRec = await store.getSticker(hPlatPhoto);
    expect(photoRec).toMatchObject({
      category: 'photo',
      emotions: ['happy'],
      caption: '可爱小猫实拍照片',
    });
    expect(existsSync(path.join(stickersDir, `${hPlatPhoto}.png`))).toBe(true);

    // 6. Removed sticker MUST NOT resurrect even on reappearance or late vision completion!
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_REM_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/removed.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await visionService.enqueueHash(hPlatRemoved, 'sticker');
    await stickerLibrary.flush();
    expect(await store.getSticker(hPlatRemoved)).toBeNull();
    expect(await store.isStickerBlocked(hPlatRemoved)).toBe(true);
    expect(existsSync(path.join(stickersDir, `${hPlatRemoved}.png`))).toBe(false);

    // 7. Existing DB row with category='unknown', emotions=[] while media table ALREADY has valid classification
    //    (simulates existing rows in DB) -> enriches on reappearance with ZERO vision LLM calls!
    const cachedDl = await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_SEED_CACHED',
        segments: [{ type: 'image', url: `${server.baseUrl}/cached-media.png` }],
      }),
    )[0]!.promise;
    await visionService.flush();
    expect(cachedDl).toBeDefined();
    await store.upsertSticker({
      hash: hPlatCachedMedia,
      mime: 'image/png',
      ext: 'png',
      size: platCachedMediaPng.byteLength,
      localPath: path.join(stickersDir, `${hPlatCachedMedia}.png`),
      caption: null,
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });
    writeFileSync(path.join(stickersDir, `${hPlatCachedMedia}.png`), platCachedMediaPng);
    const callsBeforeCached = visionCallsByHash.get(hPlatCachedMedia) ?? 0;
    await ingestAndFlush(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_SEED_CACHED_REAPPEAR',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/cached-media.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
    );
    expect(visionCallsByHash.get(hPlatCachedMedia)).toBe(callsBeforeCached);
    expect(await store.getSticker(hPlatCachedMedia)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      caption: '常规贴纸',
    });

    // 8. Sticker collected with category='sticker' but empty emotions=[] gets emotions & caption enriched
    //    when media/vision resolves emotions, without duplicating vision calls when already cached!
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_ME_CACHE',
        segments: [{ type: 'image', url: `${server.baseUrl}/missing-emotion.png` }],
      }),
    )[0]!.promise;
    await visionService.flush();
    await store.upsertSticker({
      hash: hPlatMissingEmotion,
      mime: 'image/png',
      ext: 'png',
      size: platMissingEmotionPng.byteLength,
      localPath: path.join(stickersDir, `${hPlatMissingEmotion}.png`),
      caption: '旧的缺情绪描述',
      category: 'sticker',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });
    writeFileSync(path.join(stickersDir, `${hPlatMissingEmotion}.png`), platMissingEmotionPng);
    await store.upsertMedia({
      hash: hPlatMissingEmotion,
      mime: 'image/png',
      size: platMissingEmotionPng.byteLength,
      localPath: path.join(mediaDir, `${hPlatMissingEmotion}.png`),
      caption: '补全情绪的新描述',
      captionModel: 'hy4-flash',
      category: 'sticker',
      emotions: ['funny'],
      classificationAttemptedAt: clock.now(),
      createdAt: clock.now(),
    });
    // Clear in-memory vision cache via a fresh visionService + stickerLibrary instance (restart simulation)
    await stickerLibrary.stop();
    await visionService.stop();

    const visionService2 = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService2.stop());
    const stickerLibrary2 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService: visionService2,
      allowedGroups: ['G1', 'G2'],
      clock,
    });
    cleanups.push(() => stickerLibrary2.stop());
    visionService2.start();
    await stickerLibrary2.start();

    const callsBeforeMissingEmotion = visionCallsByHash.get(hPlatMissingEmotion) ?? 0;
    await store.insertMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_ME_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/missing-emotion.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
    );
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_ME_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/missing-emotion.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
    )[0]!.promise;
    await visionService2.flush();
    await stickerLibrary2.flush();

    expect(visionCallsByHash.get(hPlatMissingEmotion) ?? 0).toBe(callsBeforeMissingEmotion);
    expect(await store.getSticker(hPlatMissingEmotion)).toMatchObject({
      category: 'sticker',
      emotions: ['funny'],
      caption: '补全情绪的新描述',
    });

    // 9. Valid category/emotions/caption MUST NOT be overwritten by 'unknown'
    await store.insertMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_KV_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/keep-valid.png`, sourceKind: 'image_sticker' },
        ],
      }),
    );
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_77_KV_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/keep-valid.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await visionService2.flush();
    await stickerLibrary2.flush();
    expect(await store.getSticker(hPlatKeepValid)).toMatchObject({
      category: 'sticker',
      emotions: ['agree'],
      caption: '已有好描述的点赞表情',
    });
    await stickerLibrary2.stop();
    await visionService2.stop();

    // Simulate a late unknown classification result from vision (e.g. direct enqueue after clearing cache)
    returnUnknownForKeepValid = true;
    await store.upsertMedia({
      hash: hPlatKeepValid,
      mime: 'image/png',
      size: platKeepValidPng.byteLength,
      localPath: path.join(mediaDir, `${hPlatKeepValid}.png`),
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });
    const visionService3 = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService3.stop());
    const stickerLibrary3 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService: visionService3,
      allowedGroups: ['G1', 'G2'],
      clock,
    });
    cleanups.push(() => stickerLibrary3.stop());
    visionService3.start();
    await stickerLibrary3.start();
    await visionService3.enqueueHash(hPlatKeepValid, 'sticker');
    await stickerLibrary3.flush();
    expect(await store.getSticker(hPlatKeepValid)).toMatchObject({
      category: 'sticker',
      emotions: ['agree'],
      caption: '已有好描述的点赞表情',
    });
    await stickerLibrary3.stop();
    await visionService3.stop();

    // 10. Late vision completion after first collection (no 2nd appearance):
    //     When vision queue drops a task (burst) so the sticker is collected first with category='unknown',
    //     subsequent vision completion for that hash automatically enriches the sticker without a 2nd message!
    let releaseHead!: () => void;
    const headGate = new Promise<void>((resolve) => {
      releaseHead = resolve;
    });
    const headImg = makePng('b4177-head-blocker');
    const hHead = sha256Hex(headImg);
    const queuedImg = makePng('b4177-queue-victim');
    const hQueued = sha256Hex(queuedImg);
    byPath.set('/head.png', { bytes: headImg, mime: 'image/png' });
    byPath.set('/queued.png', { bytes: queuedImg, mime: 'image/png' });
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_HEAD_DL',
        segments: [{ type: 'image', url: `${server.baseUrl}/head.png` }],
      }),
    )[0]!.promise;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_QUEUED_DL',
        segments: [{ type: 'image', url: `${server.baseUrl}/queued.png` }],
      }),
    )[0]!.promise;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_LATE_DL',
        segments: [{ type: 'image', url: `${server.baseUrl}/plat-late.png` }],
      }),
    )[0]!.promise;

    const queueVision = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: async (req) => {
          const parts: readonly LlmContentPart[] =
            req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
              ? req.messages[0].content
              : [];
          const imgPart = parts.find((p) => p.type === 'image');
          const rawBuf = Buffer.from(
            imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
            'base64',
          );
          if (rawBuf.equals(headImg)) {
            await headGate;
          }
          if (rawBuf.equals(platLatePng)) {
            return {
              text: '{"description":"晚到识图比心小熊","category":"sticker","emotions":["love"]}',
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 60, outputTokens: 22, totalTokens: 82 },
            };
          }
          return {
            text: '{"description":"占位图","category":"other","emotions":[]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          };
        },
      },
      visionSlotMaxOutputTokens: 1024,
      config: { ...createDefaultMediaVisionConfig(), maxConcurrency: 1, maxQueueSize: 1 },
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => queueVision.stop());
    const queueLib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService: queueVision,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => queueLib.stop());
    queueVision.start();
    await queueLib.start();

    // Occupy active task (hHead) and queue slot (hPlatLate), then push hQueued to drop hPlatLate
    const pHead = queueVision.enqueueHash(hHead, 'image');
    const pLateDropped = queueVision.enqueueHash(hPlatLate, 'sticker');
    const pCollectLate = queueLib.enqueueEvent(
      {
        platform: 'qqbot',
        groupId: 'G1',
        messageId: 'M_LATE_COLLECT',
        segmentIndex: 0,
        segmentType: 'sticker',
        segmentSourceKind: 'image_sticker',
        hash: hPlatLate,
        mime: 'image/png',
        ext: 'png',
        size: platLatePng.byteLength,
        localPath: path.join(mediaDir, `${hPlatLate}.png`),
        deduplicated: true,
        createdAt: clock.now(),
      },
      pLateDropped,
    );
    const pQueued = queueVision.enqueueHash(hQueued, 'image');
    expect(await pLateDropped).toEqual({ status: 'dropped', hash: hPlatLate });
    expect(await pCollectLate).toMatchObject({ status: 'collected', hash: hPlatLate });
    expect(await store.getSticker(hPlatLate)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: null,
    });

    releaseHead();
    await Promise.all([pHead, pQueued]);

    // Vision completes later for hPlatLate (without a 2nd message / enqueueEvent on queueLib)
    const lateRes = await queueVision.enqueueHash(hPlatLate, 'sticker');
    expect(lateRes).toMatchObject({
      status: 'described',
      category: 'sticker',
      emotions: ['love'],
    });
    await queueLib.flush();

    expect(await store.getSticker(hPlatLate)).toMatchObject({
      category: 'sticker',
      emotions: ['love'],
      caption: '晚到识图比心小熊',
    });

    // 10b. Direct store.enrichStickerMetadata & upsertSticker invariants:
    //      never downgrades valid category, never resurrects tombstoned/missing rows
    expect(
      await store.enrichStickerMetadata({
        hash: hPlatRemoved,
        caption: '复活尝试',
        category: 'sticker',
        emotions: ['happy'],
      }),
    ).toBeNull();
    expect(
      await store.enrichStickerMetadata({
        hash: 'f'.repeat(64),
        caption: '不存在',
        category: 'sticker',
        emotions: ['happy'],
      }),
    ).toBeNull();
    const kept = await store.enrichStickerMetadata({
      hash: hPlatLate,
      caption: '降级描述',
      category: 'unknown',
      emotions: [],
    });
    expect(kept).toMatchObject({
      category: 'sticker',
      emotions: ['love'],
      caption: '晚到识图比心小熊',
    });
    const keptUpsert = await store.upsertSticker({
      hash: hPlatLate,
      mime: 'image/png',
      ext: 'png',
      size: platLatePng.byteLength,
      localPath: path.join(stickersDir, `${hPlatLate}.png`),
      caption: '再次降级',
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });
    expect(keptUpsert).toMatchObject({
      category: 'sticker',
      emotions: ['love'],
      caption: '晚到识图比心小熊',
    });

    const guarded = createShutdownGuardedMediaStore(store);
    await guarded.markClosingAndDrain();
    await expect(
      guarded.store.enrichStickerMetadata?.({
        hash: hPlatLate,
        caption: 'x',
        category: 'sticker',
        emotions: ['happy'],
      }),
    ).rejects.toThrow('Store is closing');
  });

  it('b41.77 review: does not re-trigger enrichment for valid-category emotionless stickers on reappearance, only enriching when model returns emotions', async () => {
    const tempDir = createTempDir('b4177-emotionless-no-retry');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const stickerBytes = makePng('valid-category-no-emotions');
    const hash = sha256Hex(stickerBytes);
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(stickersDir, { recursive: true });
    const mediaPath = path.join(mediaDir, `${hash}.png`);
    const stickerPath = path.join(stickersDir, `${hash}.png`);
    writeFileSync(mediaPath, stickerBytes);
    writeFileSync(stickerPath, stickerBytes);

    await store.upsertMedia({
      hash,
      mime: 'image/png',
      size: stickerBytes.byteLength,
      localPath: mediaPath,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });
    await store.upsertSticker({
      hash,
      mime: 'image/png',
      ext: 'png',
      size: stickerBytes.byteLength,
      localPath: stickerPath,
      caption: '合法分类无情绪贴纸',
      category: 'sticker',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
    });
    cleanups.push(() => mediaCache.stop());

    let visionLlmCalls = 0;
    let returnEmotionsFromModel = false;
    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: () => {
        visionLlmCalls += 1;
        return Promise.resolve({
          text: returnEmotionsFromModel
            ? '{"description":"补出情绪的贴纸","category":"sticker","emotions":["happy"]}'
            : '{"description":"合法分类无情绪贴纸","category":"sticker","emotions":[]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
        });
      },
    };

    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    let enqueueHashCalls = 0;
    const origEnqueueHash = visionService.enqueueHash.bind(visionService);
    visionService.enqueueHash = (h, segmentType) => {
      enqueueHashCalls += 1;
      return origEnqueueHash(h, segmentType);
    };

    let enrichMetadataCalls = 0;
    const origEnrich = store.enrichStickerMetadata.bind(store);
    store.enrichStickerMetadata = (input) => {
      enrichMetadataCalls += 1;
      return origEnrich(input);
    };

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1', 'G2'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    const makeEvent = (msgId: string, groupId: string) => ({
      platform: 'qqbot' as const,
      groupId,
      messageId: msgId,
      segmentIndex: 0,
      segmentType: 'sticker' as const,
      segmentSourceKind: 'image_sticker' as const,
      hash,
      mime: 'image/png' as const,
      ext: 'png' as const,
      size: stickerBytes.byteLength,
      localPath: mediaPath,
      deduplicated: true,
      createdAt: clock.now(),
    });

    // Reappearance of a valid-category emotionless sticker MUST NOT re-trigger vision or enrichment writes
    expect(await stickerLibrary.enqueueEvent(makeEvent('M_NO_RETRY_1', 'G1'))).toMatchObject({
      status: 'already_collected',
      hash,
    });
    await clock.advanceBy(24 * 60 * 60 * 1_000 + 1);
    expect(await stickerLibrary.enqueueEvent(makeEvent('M_NO_RETRY_2', 'G2'))).toMatchObject({
      status: 'already_collected',
      hash,
    });

    expect(enqueueHashCalls).toBe(0);
    expect(visionLlmCalls).toBe(0);
    expect(enrichMetadataCalls).toBe(0);

    // When vision actually produces non-empty emotions via onVisionCompleted, it DOES enrich emotions
    returnEmotionsFromModel = true;
    await origEnqueueHash(hash, 'sticker');
    await stickerLibrary.flush();
    expect(enrichMetadataCalls).toBe(1);
    expect(await store.getSticker(hash)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      caption: '补出情绪的贴纸',
    });
  });

  it('b41.77 gap 1: store.enrichStickerMetadata returns null and does not update/resurrect tombstoned hashes even if a stickers row exists', async () => {
    const tempDir = createTempDir('b4177-gap1-tombstone');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const hashA = sha256Hex(Buffer.from('gap1-tombstone-deleted'));
    await store.upsertSticker({
      hash: hashA,
      mime: 'image/png',
      ext: 'png',
      size: 64,
      localPath: path.join(tempDir, `${hashA}.png`),
      caption: null,
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: BASE_NOW,
    });
    await store.blockAndRemoveSticker({
      hash: hashA,
      removedAt: BASE_NOW + 1,
      reason: 'cli',
    });
    expect(
      await store.enrichStickerMetadata({
        hash: hashA,
        caption: '复活尝试',
        category: 'sticker',
        emotions: ['happy'],
      }),
    ).toBeNull();
    expect(await store.getSticker(hashA)).toBeNull();

    // Even when a stale stickers row coexists with a tombstone, enrichStickerMetadata MUST return null and leave it unchanged
    const hashB = sha256Hex(Buffer.from('gap1-tombstone-coexist'));
    await store.blockAndRemoveSticker({
      hash: hashB,
      removedAt: BASE_NOW + 2,
      reason: 'cli',
    });
    await store.upsertSticker({
      hash: hashB,
      mime: 'image/png',
      ext: 'png',
      size: 64,
      localPath: path.join(tempDir, `${hashB}.png`),
      caption: null,
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: BASE_NOW + 3,
    });
    expect(await store.isStickerBlocked(hashB)).toBe(true);
    expect(
      await store.enrichStickerMetadata({
        hash: hashB,
        caption: '绕过墓碑',
        category: 'sticker',
        emotions: ['happy'],
      }),
    ).toBeNull();
    expect(await store.getSticker(hashB)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: null,
    });
  });

  it('b41.77 gap 2: enrichment reuses in-memory vision classification cache without calling visionService.enqueueHash', async () => {
    const tempDir = createTempDir('b4177-gap2-memcache');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const stickerBytes = makePng('gap2-mem-cached');
    const hash = sha256Hex(stickerBytes);
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(stickersDir, { recursive: true });
    const mediaPath = path.join(mediaDir, `${hash}.png`);
    const stickerPath = path.join(stickersDir, `${hash}.png`);
    writeFileSync(mediaPath, stickerBytes);
    writeFileSync(stickerPath, stickerBytes);

    await store.upsertMedia({
      hash,
      mime: 'image/png',
      size: stickerBytes.byteLength,
      localPath: mediaPath,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
    });
    cleanups.push(() => mediaCache.stop());

    let visionLlmCalls = 0;
    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () => {
          visionLlmCalls += 1;
          return Promise.resolve({
            text: '{"description":"内存缓存小狗","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
          });
        },
      },
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    // Warm in-memory classification cache and drain its completion event before seeding unknown sticker
    const warmResult = await visionService.enqueueHash(hash, 'sticker');
    await stickerLibrary.flush();
    expect(warmResult).toMatchObject({
      status: 'described',
      category: 'sticker',
      emotions: ['happy'],
      caption: '内存缓存小狗',
    });
    expect(visionLlmCalls).toBe(1);
    expect(visionService.getCachedClassification(hash)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      hasClassificationRecord: true,
    });

    // Clear media table classification so ONLY in-memory cache holds the classification
    await store.upsertMedia({
      hash,
      mime: 'image/png',
      size: stickerBytes.byteLength,
      localPath: mediaPath,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });
    await store.upsertSticker({
      hash,
      mime: 'image/png',
      ext: 'png',
      size: stickerBytes.byteLength,
      localPath: stickerPath,
      caption: null,
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });

    expect(await store.getSticker(hash)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: null,
    });

    let enqueueCallsAfterWarmup = 0;
    const origEnqueueHash = visionService.enqueueHash.bind(visionService);
    visionService.enqueueHash = (h, segmentType) => {
      enqueueCallsAfterWarmup += 1;
      return origEnqueueHash(h, segmentType);
    };

    const res = await stickerLibrary.enqueueEvent({
      platform: 'qqbot',
      groupId: 'G1',
      messageId: 'M_GAP2_REAPPEAR',
      segmentIndex: 0,
      segmentType: 'sticker',
      segmentSourceKind: 'image_sticker',
      hash,
      mime: 'image/png',
      ext: 'png',
      size: stickerBytes.byteLength,
      localPath: mediaPath,
      deduplicated: true,
      createdAt: clock.now(),
    });

    expect(res).toMatchObject({ status: 'already_collected', hash });
    expect(enqueueCallsAfterWarmup).toBe(0);
    expect(visionLlmCalls).toBe(1);
    expect(await store.getSticker(hash)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      caption: '内存缓存小狗',
    });
  });

  it('b41.77 gap 3: stop() unsubscribes from onVisionCompleted and ignores late vision completion events without writing DB or queueing tasks', async () => {
    const tempDir = createTempDir('b4177-gap3-stop-unsub');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const stickerBytes = makePng('gap3-stop-unsub');
    const hash = sha256Hex(stickerBytes);
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(stickersDir, { recursive: true });
    const mediaPath = path.join(mediaDir, `${hash}.png`);
    const stickerPath = path.join(stickersDir, `${hash}.png`);
    writeFileSync(mediaPath, stickerBytes);
    writeFileSync(stickerPath, stickerBytes);

    await store.upsertMedia({
      hash,
      mime: 'image/png',
      size: stickerBytes.byteLength,
      localPath: mediaPath,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });
    await store.upsertSticker({
      hash,
      mime: 'image/png',
      ext: 'png',
      size: stickerBytes.byteLength,
      localPath: stickerPath,
      caption: null,
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
    });
    cleanups.push(() => mediaCache.stop());

    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '{"description":"停机后不应写入的猫猫","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60 },
          }),
      },
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    let stoppedFlagForTest = false;
    let listenerInvocationsAfterStop = 0;
    const capturedListeners: Array<Parameters<MediaVisionService['onVisionCompleted']>[0]> = [];
    const origOnVisionCompleted = visionService.onVisionCompleted.bind(visionService);
    visionService.onVisionCompleted = (listener) => {
      subscribeCalls += 1;
      capturedListeners.push(listener);
      const wrappedListener: typeof listener = (result) => {
        if (stoppedFlagForTest) {
          listenerInvocationsAfterStop += 1;
        }
        listener(result);
      };
      const rawUnsub = origOnVisionCompleted(wrappedListener);
      return () => {
        unsubscribeCalls += 1;
        rawUnsub();
      };
    };

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();
    expect(subscribeCalls).toBe(1);
    expect(unsubscribeCalls).toBe(0);

    let writeCallsAfterStop = 0;
    const origEnrich = store.enrichStickerMetadata.bind(store);
    store.enrichStickerMetadata = (input) => {
      if (stoppedFlagForTest) {
        writeCallsAfterStop += 1;
      }
      return origEnrich(input);
    };
    const origUpsertSticker = store.upsertSticker.bind(store);
    store.upsertSticker = (input) => {
      if (stoppedFlagForTest) {
        writeCallsAfterStop += 1;
      }
      return origUpsertSticker(input);
    };

    await stickerLibrary.stop();
    stoppedFlagForTest = true;
    expect(unsubscribeCalls).toBe(1);

    // Trigger a real vision completion event after stickerLibrary.stop()
    const visionResult = await visionService.enqueueHash(hash, 'sticker');
    expect(visionResult).toMatchObject({
      status: 'described',
      category: 'sticker',
      emotions: ['happy'],
    });
    await stickerLibrary.flush();

    expect(listenerInvocationsAfterStop).toBe(0);
    expect(stickerLibrary.getStats().queuedTasks).toBe(0);
    expect(writeCallsAfterStop).toBe(0);
    expect(await store.getSticker(hash)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: null,
    });

    // Even direct invocation of the previously registered callback after stop() MUST not queue or write
    expect(capturedListeners).toHaveLength(1);
    capturedListeners[0]!(visionResult);
    await stickerLibrary.flush();
    expect(stickerLibrary.getStats().queuedTasks).toBe(0);
    expect(writeCallsAfterStop).toBe(0);
    expect(await store.getSticker(hash)).toMatchObject({
      category: 'unknown',
      emotions: [],
      caption: null,
    });
  });

  it('b41.77 gap 4: stickers layer keeps valid category intact and avoids redundant writes when reappearance yields unknown', async () => {
    const tempDir = createTempDir('b4177-gap4-valid-no-overwrite');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const bytesA = makePng('gap4-valid-with-emotions');
    const hashA = sha256Hex(bytesA);
    const bytesB = makePng('gap4-valid-empty-emotions');
    const hashB = sha256Hex(bytesB);
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(stickersDir, { recursive: true });
    const mediaPathA = path.join(mediaDir, `${hashA}.png`);
    const stickerPathA = path.join(stickersDir, `${hashA}.png`);
    const mediaPathB = path.join(mediaDir, `${hashB}.png`);
    const stickerPathB = path.join(stickersDir, `${hashB}.png`);
    writeFileSync(mediaPathA, bytesA);
    writeFileSync(stickerPathA, bytesA);
    writeFileSync(mediaPathB, bytesB);
    writeFileSync(stickerPathB, bytesB);

    await store.upsertMedia({
      hash: hashA,
      mime: 'image/png',
      size: bytesA.byteLength,
      localPath: mediaPathA,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });
    await store.upsertSticker({
      hash: hashA,
      mime: 'image/png',
      ext: 'png',
      size: bytesA.byteLength,
      localPath: stickerPathA,
      caption: '已有合法表情描述',
      category: 'sticker',
      emotions: ['agree'],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });
    await store.upsertSticker({
      hash: hashB,
      mime: 'image/png',
      ext: 'png',
      size: bytesB.byteLength,
      localPath: stickerPathB,
      caption: null,
      category: 'sticker',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
    });
    cleanups.push(() => mediaCache.stop());

    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '无法判定分类的纯文本降级结果',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 30, outputTokens: 15, totalTokens: 45 },
          }),
      },
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1', 'G2'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    let stickerWriteCalls = 0;
    const origEnrich = store.enrichStickerMetadata.bind(store);
    store.enrichStickerMetadata = (input) => {
      stickerWriteCalls += 1;
      return origEnrich(input);
    };
    const origUpsert = store.upsertSticker.bind(store);
    store.upsertSticker = (input) => {
      stickerWriteCalls += 1;
      return origUpsert(input);
    };

    // 1. Reappearance with inFlightVision returning unknown must NOT overwrite or write
    const unknownVisionA = Promise.resolve({
      status: 'described' as const,
      hash: hashA,
      caption: '降级纯文本描述',
      category: 'unknown' as const,
      emotions: [] as const,
    });
    expect(
      await stickerLibrary.enqueueEvent(
        {
          platform: 'qqbot',
          groupId: 'G2',
          messageId: 'M_GAP4_A1',
          segmentIndex: 0,
          segmentType: 'sticker',
          segmentSourceKind: 'image_sticker',
          hash: hashA,
          mime: 'image/png',
          ext: 'png',
          size: bytesA.byteLength,
          localPath: mediaPathA,
          deduplicated: true,
          createdAt: clock.now(),
        },
        unknownVisionA,
      ),
    ).toMatchObject({ status: 'already_collected', hash: hashA });

    // 2. Reappearance of valid-category emotionless sticker with unknown vision result must NOT write
    const unknownVisionB = Promise.resolve({
      status: 'described' as const,
      hash: hashB,
      caption: '降级描述B',
      category: 'unknown' as const,
      emotions: [] as const,
    });
    expect(
      await stickerLibrary.enqueueEvent(
        {
          platform: 'qqbot',
          groupId: 'G2',
          messageId: 'M_GAP4_B1',
          segmentIndex: 0,
          segmentType: 'sticker',
          segmentSourceKind: 'image_sticker',
          hash: hashB,
          mime: 'image/png',
          ext: 'png',
          size: bytesB.byteLength,
          localPath: mediaPathB,
          deduplicated: true,
          createdAt: clock.now(),
        },
        unknownVisionB,
      ),
    ).toMatchObject({ status: 'already_collected', hash: hashB });

    // 3. Direct vision completion emitting unknown also triggers 0 writes
    await visionService.enqueueHash(hashA, 'sticker');
    await stickerLibrary.flush();

    expect(stickerWriteCalls).toBe(0);
    expect(await store.getSticker(hashA)).toMatchObject({
      category: 'sticker',
      emotions: ['agree'],
      caption: '已有合法表情描述',
    });
    expect(await store.getSticker(hashB)).toMatchObject({
      category: 'sticker',
      emotions: [],
      caption: null,
    });
  });

  it('b41.77 gap 5: persistAndEnforceCapacity re-checks latest vision/media classification before inserting when vision finishes while queued', async () => {
    const tempDir = createTempDir('b4177-gap5-prepersist-recheck');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);
    const ledger = new BudgetLedger({
      config: { ...createDefaultBudgetConfig(), dailyTokens: 500_000, perGroupDailyTokens: null },
      store,
      clock,
    });

    const bytesA = makePng('gap5-blocker-A');
    const hashA = sha256Hex(bytesA);
    const bytesB = makePng('gap5-queued-B');
    const hashB = sha256Hex(bytesB);
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(stickersDir, { recursive: true });
    const mediaPathA = path.join(mediaDir, `${hashA}.png`);
    const mediaPathB = path.join(mediaDir, `${hashB}.png`);
    writeFileSync(mediaPathA, bytesA);
    writeFileSync(mediaPathB, bytesB);

    await store.upsertMedia({
      hash: hashA,
      mime: 'image/png',
      size: bytesA.byteLength,
      localPath: mediaPathA,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });
    await store.upsertMedia({
      hash: hashB,
      mime: 'image/png',
      size: bytesB.byteLength,
      localPath: mediaPathB,
      caption: null,
      captionModel: null,
      category: null,
      emotions: null,
      classificationAttemptedAt: null,
      createdAt: clock.now(),
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
    });
    cleanups.push(() => mediaCache.stop());

    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '{"description":"排队期间补全的新描述","category":"sticker","emotions":["love"]}',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 40, outputTokens: 22, totalTokens: 62 },
          }),
      },
      visionSlotMaxOutputTokens: 1024,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: ledger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    let notifyBlockerStarted!: () => void;
    const blockerStarted = new Promise<void>((resolve) => {
      notifyBlockerStarted = resolve;
    });
    let releaseBlocker!: () => void;
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    const upsertsForB: Array<Parameters<typeof store.upsertSticker>[0]> = [];
    const origUpsertSticker = store.upsertSticker.bind(store);
    store.upsertSticker = async (input) => {
      if (input.hash === hashA) {
        notifyBlockerStarted();
        await blockerGate;
      }
      if (input.hash === hashB) {
        upsertsForB.push(input);
      }
      return origUpsertSticker(input);
    };

    const stickerLibrary = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => stickerLibrary.stop());

    await mediaCache.start();
    visionService.start();
    await stickerLibrary.start();

    // 1. Hold serializePersist lock on hashA
    const pCollectA = stickerLibrary.enqueueEvent(
      {
        platform: 'qqbot',
        groupId: 'G1',
        messageId: 'M_GAP5_A',
        segmentIndex: 0,
        segmentType: 'sticker',
        segmentSourceKind: 'image_sticker',
        hash: hashA,
        mime: 'image/png',
        ext: 'png',
        size: bytesA.byteLength,
        localPath: mediaPathA,
        deduplicated: false,
        createdAt: clock.now(),
      },
      Promise.resolve({
        status: 'described',
        hash: hashA,
        caption: '占位A',
        category: 'sticker',
        emotions: ['happy'],
      }),
    );
    await blockerStarted;

    // 2. Enqueue hashB with dropped inFlightVision so it enters persist queue with category='unknown'
    const pCollectB = stickerLibrary.enqueueEvent(
      {
        platform: 'qqbot',
        groupId: 'G1',
        messageId: 'M_GAP5_B',
        segmentIndex: 0,
        segmentType: 'sticker',
        segmentSourceKind: 'image_sticker',
        hash: hashB,
        mime: 'image/png',
        ext: 'png',
        size: bytesB.byteLength,
        localPath: mediaPathB,
        deduplicated: false,
        createdAt: clock.now(),
      },
      Promise.resolve({ status: 'dropped', hash: hashB }),
    );
    while (stickerLibrary.getStats().queuedTasks === 0) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(stickerLibrary.getStats().queuedTasks).toBe(1);

    // 3. Complete vision for hashB while hashB is still queued in serializePersist
    const visionB = await visionService.enqueueHash(hashB, 'sticker');
    expect(visionB).toMatchObject({
      status: 'described',
      category: 'sticker',
      emotions: ['love'],
    });

    // 4. Release lock and verify the initial upsertSticker call itself uses the updated classification
    releaseBlocker();
    expect(await pCollectA).toMatchObject({ status: 'collected', hash: hashA });
    expect(await pCollectB).toMatchObject({ status: 'collected', hash: hashB });
    await stickerLibrary.flush();

    expect(upsertsForB).toHaveLength(1);
    expect(upsertsForB[0]).toMatchObject({
      hash: hashB,
      category: 'sticker',
      emotions: ['love'],
      caption: '排队期间补全的新描述',
    });
    expect(await store.getSticker(hashB)).toMatchObject({
      category: 'sticker',
      emotions: ['love'],
      caption: '排队期间补全的新描述',
    });
  });
});

describe('b41.74 batch 2: sticker eviction retry, appearance stats race, atomic enrichment, vision contention, and error cooldown', () => {
  it('item (1): retries sticker capacity eviction on subsequent event and on startup after a transient eviction failure', async () => {
    const tempDir = createTempDir('b41-74-evict-retry');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);

    const s1 = makePng('evict-retry-1');
    const s2 = makePng('evict-retry-2');
    const s3 = makePng('evict-retry-3');
    const h1 = sha256Hex(s1);
    const h2 = sha256Hex(s2);
    const h3 = sha256Hex(s3);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/1.png' ? s1 : p === '/2.png' ? s2 : s3);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    let failDeleteCalls = 0;
    const wrappedStore: Store = {
      ...store,
      insertMessage: (m) => store.insertMessage(m),
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: (i) => store.upsertSticker(i),
      enrichStickerMetadata: (i) => store.enrichStickerMetadata(i),
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: (h) => store.getSticker(h),
      listStickers: (o) => store.listStickers(o),
      getStickerLibraryStats: () => store.getStickerLibraryStats(),
      deleteStickers: (hs) => {
        if (failDeleteCalls > 0) {
          failDeleteCalls -= 1;
          return Promise.reject(new Error('transient_delete_error'));
        }
        return store.deleteStickers(hs);
      },
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => store.isStickerBlocked(h),
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };

    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true, maxCount: 1 },
      store: wrappedStore,
      mediaCache,
      clock,
    });
    cleanups.push(() => lib.stop());
    await lib.start();

    // 1) Collect s1 (fits maxCount=1)
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EV_1',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/1.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();
    expect((await store.getStickerLibraryStats()).count).toBe(1);

    // 2) Collect s2 while deleteStickers fails transiently -> count is now 2 (> maxCount=1)
    failDeleteCalls = 1;
    await clock.advanceBy(1_000);
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EV_2',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/2.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();
    expect((await store.getStickerLibraryStats()).count).toBe(2);

    // 3) An already-collected sticker event (NOT a brand-new sticker!) triggers pending eviction retry!
    await clock.advanceBy(1_000);
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EV_2_AGAIN',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/2.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();
    expect((await store.getStickerLibraryStats()).count).toBe(1);
    expect(await store.getSticker(h1)).toBeNull();
    expect(existsSync(path.join(stickersDir, `${h1}.png`))).toBe(false);
    expect(await store.getSticker(h2)).not.toBeNull();

    // 4) Also verify startup recovery when DB is over maxCount (e.g. failed before shutdown)
    failDeleteCalls = 1;
    await clock.advanceBy(1_000);
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EV_3',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/3.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();
    expect((await store.getStickerLibraryStats()).count).toBe(2);

    const libRestarted = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true, maxCount: 1 },
      store: wrappedStore,
      mediaCache,
      clock,
    });
    cleanups.push(() => libRestarted.stop());
    await libRestarted.start();
    await libRestarted.flush();
    expect((await store.getStickerLibraryStats()).count).toBe(1);
    expect(await store.getSticker(h2)).toBeNull();
    expect(await store.getSticker(h3)).not.toBeNull();
  });

  it('item (2): counts static sticker appearances accurately in BotRuntime even when mediaCache finishes before GroupSession inserts the message', async () => {
    const tempDir = createTempDir('b41-74-appearances-race');
    const dataDir = path.join(tempDir, 'data');
    const imgDir = path.join(tempDir, 'imgs');
    mkdirSync(imgDir, { recursive: true });
    const staticPng = makePng('static-race-meme');
    const imgPath = path.join(imgDir, 'meme.png');
    writeFileSync(imgPath, staticPng);
    const hash = sha256Hex(staticPng);

    const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());

    let delaySecondInsert = false;
    let releaseSecondInsert: () => void = () => undefined;
    const secondInsertBlocked = new Promise<void>((resolve) => {
      releaseSecondInsert = resolve;
    });
    const origInsertMessage = store.insertMessage.bind(store);
    const wrappedStore: Store = {
      ...store,
      insertMessage: async (msg) => {
        if (delaySecondInsert && msg.sender.userId === 'U2') {
          await secondInsertBlocked;
        }
        return origInsertMessage(msg);
      },
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: (i) => store.upsertSticker(i),
      enrichStickerMetadata: (i) => store.enrichStickerMetadata(i),
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: (h) => store.getSticker(h),
      listStickers: (o) => store.listStickers(o),
      getStickerLibraryStats: () => store.getStickerLibraryStats(),
      deleteStickers: (hs) => store.deleteStickers(hs),
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => store.isStickerBlocked(h),
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };

    const clock = new ManualClock(BASE_NOW);
    const adapter = new SimAdapter({
      groupId: 'G_RACE',
      clock,
      enableStdin: false,
      output: () => undefined,
    });
    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: () =>
        Promise.resolve({
          text: '{"description":"搞笑静态猫猫","category":"sticker","emotions":["funny"]}',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
        }),
    };
    const chatLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'm1',
      chat: () =>
        Promise.resolve({
          text: '',
          toolCalls: [{ id: 'tc1', name: 'stay_silent', arguments: { reason: 'ok' } }],
          stopReason: 'tool_use',
        }),
    };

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
          vision: { provider: 'fake', model: 'hy4-flash' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['G_RACE'] },
      behavior: {
        ...createDefaultBehaviorConfig(),
        mentionDebounceMs: 0,
        tiers: {
          quiet: { ...createDefaultBehaviorConfig().tiers.quiet, allowNonMention: false },
          normal: { ...createDefaultBehaviorConfig().tiers.normal, allowNonMention: false },
          lively: { ...createDefaultBehaviorConfig().tiers.lively, allowNonMention: false },
        },
      },
      media: { vision: { enabled: true } },
      stickers: { enabled: true, minAppearancesForStatic: 2 },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      adapter,
      store: wrappedStore,
      llmClient: chatLlm,
      visionLlmClient: visionLlm,
      clock,
      cwd: tempDir,
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    // 1st appearance: settles normally
    await adapter.pushInputLine(`[uid:U1] Alice: [img:${imgPath}]`);
    await runtime.flushEvents();
    await runtime.mediaCache.flush();
    await runtime.visionService.flush();
    await runtime.stickerLibrary.flush();
    expect(await store.getSticker(hash)).toBeNull();

    // 2nd appearance: insertMessage for U2 is delayed until AFTER mediaCache + stickerLibrary finish!
    delaySecondInsert = true;
    const pushPromise = adapter.pushInputLine(`[uid:U2] Bob: [img:${imgPath}]`);
    while (runtime.mediaCache.getStats().deduplicatedCount < 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await runtime.mediaCache.flush();
    await runtime.visionService.flush();
    await runtime.stickerLibrary.flush();

    // Release delayed insertMessage so runtime can shut down cleanly
    releaseSecondInsert();
    await pushPromise;
    await runtime.flushEvents();

    expect(await store.getSticker(hash)).toMatchObject({
      hash,
      category: 'sticker',
      emotions: ['funny'],
    });
  });

  it('item (4): enrichExistingStickerLocked does not fall back to non-atomic upsertSticker when Store omits enrichStickerMetadata', async () => {
    const tempDir = createTempDir('b41-74-no-upsert-fallback');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);

    const png = makePng('no-fallback-sticker');
    const hash = sha256Hex(png);
    const server = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(png);
    });
    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    let upsertCallsDuringEnrich = 0;
    let simulateConcurrentDelete = false;
    const storeWithoutAtomicEnrich: Store = {
      ...store,
      insertMessage: (m) => store.insertMessage(m),
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: (input) => {
        if (simulateConcurrentDelete) {
          upsertCallsDuringEnrich += 1;
        }
        return store.upsertSticker(input);
      },
      // Deliberately omit enrichStickerMetadata!
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: async (h) => {
        const rec = await store.getSticker(h);
        if (simulateConcurrentDelete && rec !== null) {
          // Concurrent removal/tombstone right after getSticker read!
          await store.blockAndRemoveSticker({ hash: h, removedAt: clock.now(), reason: 'cli' });
        }
        return rec;
      },
      listStickers: (o) => store.listStickers(o),
      getStickerLibraryStats: () => store.getStickerLibraryStats(),
      deleteStickers: (hs) => store.deleteStickers(hs),
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => store.isStickerBlocked(h),
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };
    delete (storeWithoutAtomicEnrich as Partial<Store>).enrichStickerMetadata;

    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: () =>
        Promise.resolve({
          text: '{"description":"开心小熊","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
        }),
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: storeWithoutAtomicEnrich,
      mediaCache,
      visionService,
      clock,
    });
    cleanups.push(() => lib.stop());
    visionService.start();
    await lib.start();

    // Seed unknown sticker in store
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_SEED_4',
        segments: [{ type: 'image', url: `${server.baseUrl}/img.png` }],
      }),
    )[0]!.promise;
    await store.upsertSticker({
      hash,
      mime: 'image/png',
      ext: 'png',
      size: png.byteLength,
      localPath: path.join(stickersDir, `${hash}.png`),
      caption: null,
      category: 'unknown',
      emotions: [],
      segmentType: 'sticker',
      isAnimated: false,
      platform: 'qqbot',
      groupId: 'G1',
      collectedAt: clock.now(),
    });

    // Enable concurrent delete race during vision completion AND reappearance enrichment
    simulateConcurrentDelete = true;
    await visionService.enqueueHash(hash, 'sticker');
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_REAPPEAR_4',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/img.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await lib.flush();

    expect(upsertCallsDuringEnrich).toBe(0);
    expect(await store.getSticker(hash)).toBeNull();
    expect(await store.isStickerBlocked(hash)).toBe(true);
  });

  it('item (5): handleVisionCompleted skips global serializePersist lock and extra DB reads when vision completes for ordinary non-sticker images', async () => {
    const tempDir = createTempDir('b41-74-no-lock-normal-img');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);

    const stickerA = makePng('lock-holder-sticker');
    const normalImg1 = makePng('normal-photo-1');
    const normalImg2 = makePng('normal-photo-2');
    const hashA = sha256Hex(stickerA);
    const hashNormal1 = sha256Hex(normalImg1);
    const hashNormal2 = sha256Hex(normalImg2);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/a.png' ? stickerA : p === '/n1.png' ? normalImg1 : normalImg2);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    let blockedStickerChecks = 0;
    let releaseHolder!: () => void;
    const holderWait = new Promise<void>((r) => {
      releaseHolder = r;
    });
    let holderEntered!: () => void;
    const holderEnteredP = new Promise<void>((r) => {
      holderEntered = r;
    });

    const origUpsertSticker = store.upsertSticker.bind(store);
    const origIsBlocked = store.isStickerBlocked.bind(store);
    const instrumentedStore: Store = {
      ...store,
      insertMessage: (m) => store.insertMessage(m),
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: async (input) => {
        if (input.hash === hashA) {
          holderEntered();
          await holderWait;
        }
        return origUpsertSticker(input);
      },
      enrichStickerMetadata: (i) => store.enrichStickerMetadata(i),
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: (h) => store.getSticker(h),
      listStickers: (o) => store.listStickers(o),
      getStickerLibraryStats: () => store.getStickerLibraryStats(),
      deleteStickers: (hs) => store.deleteStickers(hs),
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => {
        if (h === hashNormal1 || h === hashNormal2) {
          blockedStickerChecks += 1;
        }
        return origIsBlocked(h);
      },
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };

    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: () =>
        Promise.resolve({
          text: '{"description":"风景照片","category":"photo","emotions":[]}',
          toolCalls: [],
          stopReason: 'stop',
        }),
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const visionService = new MediaVisionService({
      mediaCache,
      llmClient: visionLlm,
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger,
      clock,
    });
    cleanups.push(() => visionService.stop());

    const lib = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: instrumentedStore,
      mediaCache,
      visionService,
      clock,
    });
    cleanups.push(() => lib.stop());

    // Cache normal images BEFORE lib.start() so vision hasn't run on them yet!
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'N1',
        segments: [{ type: 'image', url: `${server.baseUrl}/n1.png` }],
      }),
    )[0]!.promise;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'N2',
        segments: [{ type: 'image', url: `${server.baseUrl}/n2.png` }],
      }),
    )[0]!.promise;

    visionService.start();
    await lib.start();

    // Hold global serializePersist lock with sticker A
    const pCollectA = mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_LOCK_A_DL',
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/a.png`, sourceKind: 'image_sticker' },
        ],
      }),
    )[0]!.promise;
    await holderEnteredP;

    try {
      blockedStickerChecks = 0;
      // Complete vision for 2 normal photos while sticker A holds serializePersist lock
      await visionService.enqueueHash(hashNormal1, 'image');
      await visionService.enqueueHash(hashNormal2, 'image');
      await new Promise<void>((r) => setImmediate(r));

      // Normal images MUST NOT queue onto serializePersist or call isStickerBlocked!
      expect(lib.getStats().queuedTasks).toBe(0);
      expect(blockedStickerChecks).toBe(0);
    } finally {
      releaseHolder();
      await pCollectA;
      await lib.flush();
    }
  });

  it('item (6): writes classificationAttemptedAt only on content/parse failures (not transient 429/5xx/timeout) for fresh unknown stickers without caption', async () => {
    const tempDir = createTempDir('b41-74-vision-error-cooldown');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);

    const transientPng = makePng('err-transient-sticker');
    const transientHash = sha256Hex(transientPng);
    const contentErrPng = makePng('err-content-sticker');
    const contentErrHash = sha256Hex(contentErrPng);
    const invalidReqPng = makePng('err-invalid-req-sticker');
    const invalidReqHash = sha256Hex(invalidReqPng);

    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      if (p === '/transient.png') {
        res.end(transientPng);
      } else if (p === '/content.png') {
        res.end(contentErrPng);
      } else {
        res.end(invalidReqPng);
      }
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    const callsByHash = new Map<string, number>();
    let transientMode: 'rate_limit' | 'server' | 'network' | 'timeout' | 'ok' = 'rate_limit';
    let contentRecovered = false;
    const visionLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'hy4-flash',
      chat: (req) => {
        const parts: readonly LlmContentPart[] =
          req.messages[0]?.role === 'user' && Array.isArray(req.messages[0].content)
            ? req.messages[0].content
            : [];
        const imgPart = parts.find((p) => p.type === 'image');
        const rawBuf = Buffer.from(
          imgPart !== undefined && 'base64' in imgPart ? imgPart.base64 : '',
          'base64',
        );
        const h = sha256Hex(rawBuf);
        callsByHash.set(h, (callsByHash.get(h) ?? 0) + 1);

        if (h === transientHash) {
          if (transientMode === 'rate_limit') {
            return Promise.reject(
              new LlmError({
                category: 'rate_limit',
                provider: 'fake',
                statusCode: 429,
                message: 'HTTP 429',
                retryable: false,
              }),
            );
          }
          if (transientMode === 'server') {
            return Promise.reject(
              new LlmError({
                category: 'server',
                provider: 'fake',
                statusCode: 503,
                message: 'upstream 503',
                retryable: false,
              }),
            );
          }
          if (transientMode === 'network') {
            return Promise.reject(
              new LlmError({
                category: 'server',
                provider: 'fake',
                message: 'Network request failed: ECONNRESET',
                retryable: false,
              }),
            );
          }
          if (transientMode === 'timeout') {
            return Promise.reject(
              new LlmError({
                category: 'timeout',
                provider: 'fake',
                message: 'request timed out',
                retryable: false,
              }),
            );
          }
          return Promise.resolve({
            text: '{"description":"重试后成功的表情","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
          });
        }

        if (!contentRecovered) {
          if (h === contentErrHash) {
            return Promise.reject(
              new LlmError({
                category: 'response_format',
                provider: 'fake',
                message: 'malformed JSON response',
                retryable: false,
              }),
            );
          }
          return Promise.reject(
            new LlmError({
              category: 'invalid_request',
              provider: 'fake',
              statusCode: 400,
              message: 'image rejected by content filter',
              retryable: false,
            }),
          );
        }

        return Promise.resolve({
          text: '{"description":"开心摆手","category":"sticker","emotions":["happy"]}',
          toolCalls: [],
          stopReason: 'stop',
        });
      },
    };
    const budgetLedger = new BudgetLedger({
      config: createDefaultBudgetConfig(),
      store,
      clock,
    });
    const makeVision = () =>
      new MediaVisionService({
        mediaCache,
        llmClient: visionLlm,
        visionSlotMaxOutputTokens: 128,
        config: createDefaultMediaVisionConfig(),
        enableStickerClassification: true,
        store,
        budgetLedger,
        clock,
      });

    const vision1 = makeVision();
    cleanups.push(() => vision1.stop());
    const lib1 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService: vision1,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => lib1.stop());
    vision1.start();
    await lib1.start();

    const ingest = async (
      msg: ChatMessage,
      lib: StickerLibraryService,
      vis: MediaVisionService,
    ) => {
      await store.insertMessage(msg);
      const handles = mediaCache.enqueueMessage(msg);
      await Promise.all(handles.map((h) => h.promise));
      await vis.flush();
      await lib.flush();
    };

    // 1) Transient errors (429, 503, network, timeout) MUST NOT write classificationAttemptedAt and MUST allow immediate retry
    for (const [idx, mode] of (['rate_limit', 'server', 'network', 'timeout'] as const).entries()) {
      transientMode = mode;
      await ingest(
        createFakeMessage({
          groupId: 'G1',
          messageId: `EC_TR_${idx}`,
          sender: { userId: 'U1', nickname: 'Alice' },
          segments: [
            {
              type: 'sticker',
              url: `${server.baseUrl}/transient.png`,
              sourceKind: 'image_sticker',
            },
          ],
        }),
        lib1,
        vision1,
      );
      expect(callsByHash.get(transientHash)).toBe(idx + 1);
      expect((await store.getMedia(transientHash))?.classificationAttemptedAt).toBeUndefined();
    }

    transientMode = 'ok';
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_TR_RECOVER',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/transient.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
      lib1,
      vision1,
    );
    expect(callsByHash.get(transientHash)).toBe(5);
    expect(await store.getSticker(transientHash)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      caption: '重试后成功的表情',
    });

    // 2) Content/parse failures (response_format + invalid_request:400) DO write 24h cooldown
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_CF_1',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/content.png`, sourceKind: 'image_sticker' },
        ],
      }),
      lib1,
      vision1,
    );
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_CF_2',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/invalid-req.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
      lib1,
      vision1,
    );
    expect(callsByHash.get(contentErrHash)).toBe(1);
    expect(callsByHash.get(invalidReqHash)).toBe(1);
    expect((await store.getMedia(contentErrHash))?.classificationAttemptedAt).toBe(BASE_NOW);
    expect((await store.getMedia(invalidReqHash))?.classificationAttemptedAt).toBe(BASE_NOW);

    // Within 24h (same instance + restarted instance), content/parse failures stay cooled down
    await clock.advanceBy(60 * 60 * 1_000);
    contentRecovered = true;
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_CF_WITHIN_24H',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/content.png`, sourceKind: 'image_sticker' },
        ],
      }),
      lib1,
      vision1,
    );
    expect(callsByHash.get(contentErrHash)).toBe(1);

    await lib1.stop();
    await vision1.stop();

    const vision2 = makeVision();
    cleanups.push(() => vision2.stop());
    const lib2 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store,
      mediaCache,
      visionService: vision2,
      allowedGroups: ['G1'],
      clock,
    });
    cleanups.push(() => lib2.stop());
    vision2.start();
    await lib2.start();
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_CF_RESTART_WITHIN_24H',
        sender: { userId: 'U1', nickname: 'Alice' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/invalid-req.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
      lib2,
      vision2,
    );
    expect(callsByHash.get(invalidReqHash)).toBe(1);

    // 3) Advance past 24h -> content/parse failures retry and enrich unknown stickers!
    await clock.advanceBy(23 * 60 * 60 * 1_000 + 1);
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_CF_AFTER_24H_1',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          { type: 'sticker', url: `${server.baseUrl}/content.png`, sourceKind: 'image_sticker' },
        ],
      }),
      lib2,
      vision2,
    );
    await ingest(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'EC_CF_AFTER_24H_2',
        sender: { userId: 'U2', nickname: 'Bob' },
        segments: [
          {
            type: 'sticker',
            url: `${server.baseUrl}/invalid-req.png`,
            sourceKind: 'image_sticker',
          },
        ],
      }),
      lib2,
      vision2,
    );
    expect(callsByHash.get(contentErrHash)).toBe(2);
    expect(callsByHash.get(invalidReqHash)).toBe(2);
    expect(await store.getSticker(contentErrHash)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      caption: '开心摆手',
    });
    expect(await store.getSticker(invalidReqHash)).toMatchObject({
      category: 'sticker',
      emotions: ['happy'],
      caption: '开心摆手',
    });
  });

  it('b41.74 review (c): emits one-time warning when Store omits enrichStickerMetadata or getSticker', async () => {
    const tempDir = createTempDir('b41-74-missing-enrich-warn');
    const mediaDir = path.join(tempDir, 'media');
    const stickersDir = path.join(tempDir, 'stickers');
    const store = await SqliteStore.open({ path: path.join(tempDir, `${APP_SLUG}.db`) });
    cleanups.push(() => store.close());
    const clock = new ManualClock(BASE_NOW);

    const png1 = makePng('warn-missing-enrich-1');
    const png2 = makePng('warn-missing-enrich-2');
    const hash1 = sha256Hex(png1);
    const hash2 = sha256Hex(png2);
    const server = await startFakeHttpServer((req, res) => {
      const p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(p === '/1.png' ? png1 : png2);
    });

    const mediaCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => mediaCache.stop());
    await mediaCache.start();

    const vision = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '{"description":"开心猫猫","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
          }),
      },
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      }),
      clock,
    });
    cleanups.push(() => vision.stop());
    vision.start();

    // Case 1: Store omits enrichStickerMetadata
    const storeNoEnrich: Store = {
      ...store,
      insertMessage: (m) => store.insertMessage(m),
      recallMessage: (p) => store.recallMessage(p),
      updateMessage: (p) => store.updateMessage(p),
      recentMessages: (g, l, p) => store.recentMessages(g, l, p),
      getMessage: (p) => store.getMessage(p),
      searchText: (q, o) => store.searchText(q, o),
      upsertMedia: (m) => store.upsertMedia(m),
      getMedia: (h) => store.getMedia(h),
      linkMessageMedia: (p) => store.linkMessageMedia(p),
      getMessageMedia: (p) => store.getMessageMedia(p),
      listMessageMedia: (p) => store.listMessageMedia(p),
      deleteMedia: (h) => store.deleteMedia(h),
      getMediaAppearanceStats: (h, o) => store.getMediaAppearanceStats(h, o),
      upsertSticker: (i) => store.upsertSticker(i),
      addStickerGroup: (p) => store.addStickerGroup(p),
      getSticker: (h) => store.getSticker(h),
      listStickers: (o) => store.listStickers(o),
      getStickerLibraryStats: () => store.getStickerLibraryStats(),
      deleteStickers: (hs) => store.deleteStickers(hs),
      markStickerUsed: (p) => store.markStickerUsed(p),
      isStickerBlocked: (h) => store.isStickerBlocked(h),
      blockAndRemoveSticker: (p) => store.blockAndRemoveSticker(p),
      getBudgetUsage: (d, g) => store.getBudgetUsage(d, g),
      getBudgetDaySummary: (d) => store.getBudgetDaySummary(d),
      reserveBudget: (p) => store.reserveBudget(p),
      settleBudget: (p) => store.settleBudget(p),
      reconcileStaleBudgetReservations: (p) => store.reconcileStaleBudgetReservations(p),
      close: () => store.close(),
    };
    delete (storeNoEnrich as Partial<Store>).enrichStickerMetadata;

    const logs1: MediaCacheLogEntry[] = [];
    const lib1 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: storeNoEnrich,
      mediaCache,
      visionService: vision,
      clock,
      onLog: (entry) => logs1.push(entry),
    });
    cleanups.push(() => lib1.stop());
    await lib1.start();

    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_W_1',
        segments: [{ type: 'image', url: `${server.baseUrl}/1.png` }],
      }),
    )[0]!.promise;
    await mediaCache.enqueueMessage(
      createFakeMessage({
        groupId: 'G1',
        messageId: 'M_W_2',
        segments: [{ type: 'image', url: `${server.baseUrl}/2.png` }],
      }),
    )[0]!.promise;
    await vision.enqueueHash(hash1, 'sticker');
    await vision.enqueueHash(hash2, 'sticker');
    await lib1.flush();

    const warnLogs1 = logs1.filter(
      (l) => l.level === 'warn' && l.data?.['reason'] === 'sticker_enrichment_store_unsupported',
    );
    expect(warnLogs1).toHaveLength(1);
    expect(warnLogs1[0]?.message).toContain('enrichStickerMetadata');

    // Case 2: Store omits getSticker (use a fresh vision instance so store cache_hit emits onVisionCompleted)
    const vision2 = new MediaVisionService({
      mediaCache,
      llmClient: {
        provider: 'fake',
        kind: 'openai',
        model: 'hy4-flash',
        chat: () =>
          Promise.resolve({
            text: '{"description":"开心猫猫","category":"sticker","emotions":["happy"]}',
            toolCalls: [],
            stopReason: 'stop',
          }),
      },
      visionSlotMaxOutputTokens: 128,
      config: createDefaultMediaVisionConfig(),
      enableStickerClassification: true,
      store,
      budgetLedger: new BudgetLedger({
        config: createDefaultBudgetConfig(),
        store,
        clock,
      }),
      clock,
    });
    cleanups.push(() => vision2.stop());
    vision2.start();

    const storeNoGet: Store = {
      ...storeNoEnrich,
      enrichStickerMetadata: (i) => store.enrichStickerMetadata(i),
    };
    delete (storeNoGet as Partial<Store>).getSticker;

    const logs2: MediaCacheLogEntry[] = [];
    const lib2 = new StickerLibraryService({
      stickersDir,
      config: { ...createDefaultStickersConfig(), enabled: true },
      store: storeNoGet,
      mediaCache,
      visionService: vision2,
      clock,
      onLog: (entry) => logs2.push(entry),
    });
    cleanups.push(() => lib2.stop());
    await lib2.start();

    await vision2.enqueueHash(hash1, 'sticker');
    await vision2.enqueueHash(hash2, 'sticker');
    await lib2.flush();

    const warnLogs2 = logs2.filter(
      (l) => l.level === 'warn' && l.data?.['reason'] === 'sticker_enrichment_store_unsupported',
    );
    expect(warnLogs2).toHaveLength(1);
    expect(warnLogs2[0]?.message).toContain('getSticker');
  });
});
