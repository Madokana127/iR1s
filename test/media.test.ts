import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  APP_SLUG,
  DEFAULT_MEDIA_CONFIG,
  createAppConfigWithDefaults,
  createDefaultMediaConfig,
} from '../src/config/index.js';
import type { ChatMessage } from '../src/core/events.js';
import type { LlmClient } from '../src/llm/index.js';
import {
  InboundMediaCache,
  MediaDownloadError,
  MediaSecurityError,
  canPossiblyMatchImageMagic,
  classifyIpAddress,
  detectImageMagic,
  downloadMediaImage,
  matchesAllowedMediaHost,
  scrubMediaUrls,
  validateMediaUrl,
  type MediaCacheLogEntry,
  type MediaCachedEvent,
} from '../src/media/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_NOW = 1_765_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1_000;

function makePng(payload = 'png-body'): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(payload, 'utf8'),
  ]);
}

function makeJpeg(payload = 'jpeg-body'): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(payload, 'utf8')]);
}

function makeGif(payloadBytes: number | string = 'gif-body'): Buffer {
  const body =
    typeof payloadBytes === 'number'
      ? Buffer.alloc(payloadBytes, 0x42)
      : Buffer.from(payloadBytes, 'utf8');
  return Buffer.concat([Buffer.from('GIF89a', 'ascii'), body]);
}

function makeWebp(payload = 'webp-body'): Buffer {
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    Buffer.from([0x10, 0x00, 0x00, 0x00]),
    Buffer.from('WEBP', 'ascii'),
    Buffer.from(payload, 'utf8'),
  ]);
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

function createTempDir(prefix = 'media-test'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type FakeHttpHandler = (req: IncomingMessage, res: ServerResponse) => void;

let sharedFakeHttpServerPromise: Promise<{
  setHandler: (handler: FakeHttpHandler) => {
    readonly port: number;
    readonly baseUrl: string;
    readonly close: () => Promise<void>;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function startSeparateHttpServer(handler: FakeHttpHandler): Promise<{
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected fake server address');
  }
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });
  cleanups.push(close);
  return {
    port: addr.port,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close,
  };
}

async function startFakeHttpServer(handler: FakeHttpHandler): Promise<{
  readonly port: number;
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  if (sharedFakeHttpServerPromise === null) {
    sharedFakeHttpServerPromise = (async () => {
      let currentHandler: FakeHttpHandler = (_req, res) => {
        res.writeHead(404);
        res.end();
      };
      const server = http.createServer((req, res) => {
        currentHandler(req, res);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        throw new Error('Unexpected fake server address');
      }
      const port = addr.port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const reset = () => {
        currentHandler = (_req, res) => {
          res.writeHead(404);
          res.end();
        };
      };
      return {
        setHandler: (next) => {
          currentHandler = next;
          const close = () => {
            reset();
            return Promise.resolve();
          };
          cleanups.push(close);
          return { port, baseUrl, close };
        },
        shutdown: () =>
          new Promise<void>((resolve, reject) => {
            server.closeAllConnections();
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      };
    })();
  }
  const shared = await sharedFakeHttpServerPromise;
  return shared.setHandler(handler);
}

afterAll(async () => {
  if (sharedFakeHttpServerPromise !== null) {
    const shared = await sharedFakeHttpServerPromise;
    sharedFakeHttpServerPromise = null;
    await shared.shutdown();
  }
});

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

function createFakeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'qqbot',
    groupId: 'GROUP_ALLOWED_1',
    sender: {
      userId: 'USER_OPENID_12345678',
      nickname: '群友A',
    },
    timestamp: BASE_NOW,
    segments: [],
    isSelf: false,
    ...overrides,
  };
}

describe('M3-1 inbound media security, download, cache, and cleanup', () => {
  it('validates magic bytes, host allowlist, private/loopback IP rules, and URL scrubbing strictly', () => {
    expect(detectImageMagic(makePng())).toEqual({ mime: 'image/png', ext: 'png' });
    expect(detectImageMagic(makeJpeg())).toEqual({ mime: 'image/jpeg', ext: 'jpg' });
    expect(detectImageMagic(makeGif())).toEqual({ mime: 'image/gif', ext: 'gif' });
    expect(detectImageMagic(makeWebp())).toEqual({ mime: 'image/webp', ext: 'webp' });
    expect(detectImageMagic(Buffer.from('<html>not image</html>'))).toBeNull();
    expect(detectImageMagic(Buffer.from('BMX plain text starting with BM'))).toBeNull();
    expect(detectImageMagic(Buffer.alloc(0))).toBeNull();

    // Streaming magic prefix checks abort non-images immediately while allowing partial valid prefixes
    expect(canPossiblyMatchImageMagic(Buffer.from([0x89, 0x50]))).toBe(true);
    expect(canPossiblyMatchImageMagic(Buffer.from('RIFF\x00\x00\x00\x00WE'))).toBe(true);
    expect(canPossiblyMatchImageMagic(Buffer.from('<'))).toBe(false);
    expect(canPossiblyMatchImageMagic(Buffer.from('RIFF\x00\x00\x00\x00AVI '))).toBe(false);

    // Host allowlist matching
    const hosts = DEFAULT_MEDIA_CONFIG.allowedHosts;
    expect(matchesAllowedMediaHost('multimedia.nt.qq.com.cn', hosts)).toBe(true);
    expect(matchesAllowedMediaHost('sub.nt.qq.com.cn', hosts)).toBe(true);
    expect(matchesAllowedMediaHost('cos.ap-guangzhou.myqcloud.com', hosts)).toBe(false);
    expect(matchesAllowedMediaHost('attacker-bucket.cos.ap-shanghai.myqcloud.com', hosts)).toBe(
      false,
    );
    expect(hosts).not.toContain('*.myqcloud.com');
    expect(matchesAllowedMediaHost('inews.gtimg.com', hosts)).toBe(true);
    expect(matchesAllowedMediaHost('p.qpic.cn', hosts)).toBe(true);
    expect(matchesAllowedMediaHost('evil.example.com', hosts)).toBe(false);
    expect(matchesAllowedMediaHost('bot.q.qq.com', hosts)).toBe(false);
    expect(matchesAllowedMediaHost('multimedia.nt.qq.com.cn.evil.com', hosts)).toBe(false);
    expect(matchesAllowedMediaHost('evil-nt.qq.com.cn', hosts)).toBe(false);

    // IP classification covers IPv4 private/loopback/link-local/CGNAT and IPv6 ULA/link-local/mapped
    expect(classifyIpAddress('127.0.0.1')).toMatchObject({
      isPrivateOrReserved: true,
      isLoopback: true,
    });
    expect(classifyIpAddress('::1')).toMatchObject({
      isPrivateOrReserved: true,
      isLoopback: true,
    });
    expect(classifyIpAddress('::ffff:127.0.0.1')).toMatchObject({
      isPrivateOrReserved: true,
      isLoopback: true,
    });
    expect(classifyIpAddress('::ffff:7f00:1')).toMatchObject({
      isPrivateOrReserved: true,
      isLoopback: true,
    });
    for (const priv of [
      '10.0.0.1',
      '172.16.5.4',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '::ffff:10.0.0.1',
      '::ffff:169.254.169.254',
      // Benchmarking, ORCHID, ORCHIDv2, AS112, SRv6, 3fff::/20
      '2001:2::1',
      '2001:2:0:ffff::1',
      '2001:10::1',
      '2001:1f:ffff::1',
      '2001:20::1',
      '2001:2f:ffff::1',
      '2001:4:112::1',
      '2620:4f:8000::1',
      '3fff::1',
      '5f00::1',
      '192.31.196.1',
      '192.175.48.1',
    ]) {
      expect(classifyIpAddress(priv).isPrivateOrReserved).toBe(true);
      expect(classifyIpAddress(priv).isLoopback).toBe(false);
    }
    expect(classifyIpAddress('119.29.29.29')).toEqual({
      isPrivateOrReserved: false,
      isLoopback: false,
    });
    expect(classifyIpAddress('2001:4:113::1').isPrivateOrReserved).toBe(false);
    expect(classifyIpAddress('2001:30::1').isPrivateOrReserved).toBe(false);
    expect(classifyIpAddress('192.31.197.1').isPrivateOrReserved).toBe(false);

    // URL validator rejects HTTP, non-allowlisted hosts, ports, credentials, punycode, private/loopback IPs
    expect(
      validateMediaUrl('https://multimedia.nt.qq.com.cn/download?appid=1&rkey=SECRET_123', {
        allowedHosts: hosts,
      }).parsed.hostname,
    ).toBe('multimedia.nt.qq.com.cn');

    const secretRkey = 'SECRET_RKEY_MUST_NOT_LEAK_999';
    const rejectedUrls = [
      `http://multimedia.nt.qq.com.cn/a.png?rkey=${secretRkey}`,
      `https://cos.ap-guangzhou.myqcloud.com/a.png?rkey=${secretRkey}`,
      `https://attacker-bucket.cos.ap-shanghai.myqcloud.com/a.png?rkey=${secretRkey}`,
      `https://evil.example.com/a.png?rkey=${secretRkey}`,
      `https://bot.q.qq.com/a.png?rkey=${secretRkey}`,
      `https://multimedia.nt.qq.com.cn:8443/a.png?rkey=${secretRkey}`,
      `https://user:pass@multimedia.nt.qq.com.cn/a.png?rkey=${secretRkey}`,
      `https://xn--fake.nt.qq.com.cn/a.png?rkey=${secretRkey}`,
      `https://127.0.0.1/a.png?rkey=${secretRkey}`,
      `http://localhost:8080/a.png?rkey=${secretRkey}`,
      `https://[::1]/a.png?rkey=${secretRkey}`,
      `https://10.0.0.1/a.png?rkey=${secretRkey}`,
      `https://192.168.1.1/a.png?rkey=${secretRkey}`,
      `https://169.254.169.254/latest/meta-data?rkey=${secretRkey}`,
      `https://2130706433/a.png?rkey=${secretRkey}`,
      `https://[::ffff:127.0.0.1]/a.png?rkey=${secretRkey}`,
    ];
    for (const badUrl of rejectedUrls) {
      let caught: unknown;
      try {
        validateMediaUrl(badUrl, { allowedHosts: hosts });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MediaSecurityError);
      const msg = caught instanceof Error ? caught.message : String(caught);
      expect(msg).not.toContain(secretRkey);
      expect(msg).not.toContain('http://');
      expect(msg).not.toContain('https://');
      expect(msg).not.toContain('rkey');
    }

    // Even with allowLoopbackForTests: true, non-loopback private IPs & external hosts MUST stay blocked
    expect(
      validateMediaUrl('http://127.0.0.1:4567/a.png?rkey=x', {
        allowedHosts: hosts,
        allowLoopbackForTests: true,
      }).parsed.port,
    ).toBe('4567');
    for (const stillBlocked of [
      'https://evil.example.com/a.png',
      'http://evil.example.com/a.png',
      'https://10.0.0.1/a.png',
      'http://192.168.1.1/a.png',
      'https://169.254.169.254/a.png',
      'https://[fc00::1]/a.png',
    ]) {
      expect(() =>
        validateMediaUrl(stillBlocked, {
          allowedHosts: hosts,
          allowLoopbackForTests: true,
        }),
      ).toThrow(MediaSecurityError);
    }

    const scrubbed = scrubMediaUrls(
      `failed fetching https://multimedia.nt.qq.com.cn/dl?appid=1&rkey=${secretRkey}`,
      [`https://multimedia.nt.qq.com.cn/dl?appid=1&rkey=${secretRkey}`],
    );
    expect(scrubbed).not.toContain(secretRkey);
    expect(scrubbed).not.toContain('https://');
  });

  it('downloads PNG/JPEG/large GIF/WebP from local fake server, enforces owner-only permissions, safe hash filename, and exposes bytes+hash for b41.71', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const pngBytes = makePng('hello-png');
    const jpegBytes = makeJpeg('hello-jpeg');
    // > 4.3 MB synthetic GIF (verifying observed 4.3MB GIF fits comfortably under default 10MB)
    const largeGifBytes = makeGif(4_500_000);
    const webpBytes = makeWebp('hello-webp');

    let sawAuthHeader: string | undefined;
    const server = await startFakeHttpServer((req, res) => {
      sawAuthHeader = req.headers.authorization;
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (reqPath === '/img.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      if (reqPath === '/img.jpg') {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(jpegBytes);
        return;
      }
      if (reqPath === '/large.gif') {
        res.writeHead(200, { 'Content-Type': 'image/gif' });
        res.end(largeGifBytes);
        return;
      }
      if (reqPath === '/img.webp') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(webpBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const clock = new ManualClock(BASE_NOW);
    const logs: MediaCacheLogEntry[] = [];
    const cachedEvents: MediaCachedEvent[] = [];
    const cache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
      onLog: (entry) => logs.push(entry),
    });
    cleanups.push(() => cache.stop());
    cache.onImageCached((ev) => cachedEvents.push(ev));
    await cache.start();

    const secretRkey = 'RKEY_SECRET_ALPHA_001';
    const msg = createFakeMessage({
      messageId: 'MSG_MULTI_1',
      segments: [
        { type: 'text', text: '看看这几张图' },
        {
          type: 'image',
          url: `${server.baseUrl}/img.png?rkey=${secretRkey}`,
          filename: '../../../evil/../../secret.exe',
          contentType: 'image/png',
        },
        {
          type: 'image',
          url: `${server.baseUrl}/img.jpg?rkey=${secretRkey}`,
        },
        {
          type: 'sticker',
          url: `${server.baseUrl}/large.gif?rkey=${secretRkey}`,
          sourceKind: 'image_sticker',
        },
        {
          type: 'image',
          url: `${server.baseUrl}/img.webp?rkey=${secretRkey}`,
        },
      ],
    });

    const handles = cache.enqueueMessage(msg);
    expect(handles).toHaveLength(4);
    await cache.flush();

    expect(sawAuthHeader).toBeUndefined();
    expect(cachedEvents).toHaveLength(4);

    const pngHash = sha256Hex(pngBytes);
    const jpgHash = sha256Hex(jpegBytes);
    const gifHash = sha256Hex(largeGifBytes);
    const webpHash = sha256Hex(webpBytes);

    // Safe filenames derived strictly from sha256 + magic-byte ext
    const dirEntries = readdirSync(mediaDir).sort();
    expect(dirEntries).toEqual(
      [`${pngHash}.png`, `${jpgHash}.jpg`, `${gifHash}.gif`, `${webpHash}.webp`].sort(),
    );

    if (process.platform !== 'win32') {
      expect(statSync(mediaDir).mode & 0o077).toBe(0);
      for (const file of dirEntries) {
        const mode = statSync(path.join(mediaDir, file)).mode;
        expect(mode & 0o077).toBe(0);
        expect(mode & 0o777).toBe(0o600);
      }
    }

    // b41.71 query API by message + segmentIndex (and full list)
    const first = await cache.getMessageImageWithBytes({
      platform: 'qqbot',
      groupId: msg.groupId,
      messageId: msg.messageId,
      segmentIndex: 1,
    });
    expect(first).not.toBeNull();
    expect(first?.hash).toBe(pngHash);
    expect(first?.mime).toBe('image/png');
    expect(first?.size).toBe(pngBytes.byteLength);
    expect(first?.bytes.equals(pngBytes)).toBe(true);

    // Default segmentIndex resolves first cached image/sticker segment
    const defaultSeg = await cache.getMessageImageWithBytes({
      platform: 'qqbot',
      groupId: msg.groupId,
      messageId: msg.messageId,
    });
    expect(defaultSeg?.hash).toBe(pngHash);

    const allMsgImages = await cache.getMessageImages({
      platform: 'qqbot',
      groupId: msg.groupId,
      messageId: msg.messageId,
    });
    expect(allMsgImages.map((e) => e.hash)).toEqual([pngHash, jpgHash, gifHash, webpHash]);

    // Survives cache instance restart using persisted Store (message_media + media)
    const reopenedCache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
    });
    cleanups.push(() => reopenedCache.stop());
    const afterRestart = await reopenedCache.getMessageImageWithBytes({
      platform: 'qqbot',
      groupId: msg.groupId,
      messageId: msg.messageId,
      segmentIndex: 3,
    });
    expect(afterRestart?.hash).toBe(gifHash);
    expect(afterRestart?.bytes.byteLength).toBe(largeGifBytes.byteLength);

    // Rejects invalid/traversal hash lookups safely
    expect(await reopenedCache.readCachedBytes('../../etc/passwd')).toBeNull();
    expect(await reopenedCache.readCachedBytes('0'.repeat(64))).toBeNull();

    // Logs must never contain URL or rkey
    const allLogs = JSON.stringify(logs);
    expect(allLogs).not.toContain(secretRkey);
    expect(allLogs).not.toContain('http://');
    expect(allLogs).not.toContain('https://');
    expect(allLogs).not.toContain('rkey');
  });

  it('enforces streaming size limits (Content-Length and chunked stream without Content-Length)', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    let chunkedChunksSent = 0;

    const server = await startFakeHttpServer((req, res) => {
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (reqPath === '/declared-huge') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': '5000',
        });
        res.end(Buffer.concat([makePng(), Buffer.alloc(5000, 0x41)]));
        return;
      }
      if (reqPath === '/chunked-huge') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.write(makePng('head'));
        chunkedChunksSent += 1;
        const interval = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(interval);
            return;
          }
          chunkedChunksSent += 1;
          res.write(Buffer.alloc(200, 0x41));
          if (chunkedChunksSent >= 50) {
            clearInterval(interval);
            res.end();
          }
        }, 2);
        res.on('close', () => clearInterval(interval));
        return;
      }
      if (reqPath === '/declared-overflow') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': '9999999999999999999',
        });
        res.end(makePng('overflow'));
        return;
      }
      if (reqPath === '/http-413') {
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('Payload Too Large');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cache = new InboundMediaCache({
      mediaDir,
      config: { ...createDefaultMediaConfig(), maxFileBytes: 1024 },
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    const r1 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_OVER_DECLARED',
        segments: [{ type: 'image', url: `${server.baseUrl}/declared-huge?rkey=SEC1` }],
      }),
    );
    const res1 = await r1[0]!.promise;
    expect(res1.status).toBe('failed');
    expect(res1.errorCode).toBe('size_limit_exceeded');

    const r2 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_OVER_CHUNKED',
        segments: [{ type: 'image', url: `${server.baseUrl}/chunked-huge?rkey=SEC2` }],
      }),
    );
    const res2 = await r2[0]!.promise;
    expect(res2.status).toBe('failed');
    expect(res2.errorCode).toBe('size_limit_exceeded');
    expect(chunkedChunksSent).toBeLessThan(20);

    const r3 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_OVER_413',
        segments: [{ type: 'image', url: `${server.baseUrl}/http-413?rkey=SEC3` }],
      }),
    );
    const res3 = await r3[0]!.promise;
    expect(res3.status).toBe('failed');
    expect(res3.errorCode).toBe('size_limit_exceeded');

    const r4 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_OVER_INF',
        segments: [{ type: 'image', url: `${server.baseUrl}/declared-overflow?rkey=SEC4` }],
      }),
    );
    const res4 = await r4[0]!.promise;
    expect(res4.status).toBe('failed');
    expect(res4.errorCode).toBe('size_limit_exceeded');
    expect(readdirSync(mediaDir)).toEqual([]);
  });

  it('enforces timeout while waiting for headers and mid-stream without leaving partial files', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    const clock = new ManualClock(BASE_NOW);
    let slowStreamStarted = false;

    const server = await startFakeHttpServer((req, res) => {
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (reqPath === '/hang-headers') {
        // Hold open indefinitely
        return;
      }
      if (reqPath === '/hang-mid-stream') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.write(makePng('partial-'));
        slowStreamStarted = true;
        // Stall before ending stream
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cache = new InboundMediaCache({
      mediaDir,
      config: { ...createDefaultMediaConfig(), downloadTimeoutMs: 300 },
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    const h1 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_HANG_HEADERS',
        segments: [{ type: 'image', url: `${server.baseUrl}/hang-headers?rkey=RKEY_TIMEOUT_1` }],
      }),
    );
    await new Promise<void>((r) => setTimeout(r, 15));
    await clock.advanceBy(300);
    const res1 = await h1[0]!.promise;
    expect(res1.status).toBe('failed');
    expect(res1.errorCode).toBe('timeout');

    const h2 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_HANG_STREAM',
        segments: [{ type: 'image', url: `${server.baseUrl}/hang-mid-stream?rkey=RKEY_TIMEOUT_2` }],
      }),
    );
    await waitForCondition(() => slowStreamStarted, 'slow stream started');
    await clock.advanceBy(300);
    const res2 = await h2[0]!.promise;
    expect(res2.status).toBe('failed');
    expect(res2.errorCode).toBe('timeout');
    expect(readdirSync(mediaDir)).toEqual([]);
  });

  it('rejects non-image payloads (HTML, text, SVG/polyglot, empty body, invalid header) early', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    let textStreamChunks = 0;

    const server = await startFakeHttpServer((req, res) => {
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (reqPath === '/fake-png-html') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end('<html><body>not an image</body></html>');
        return;
      }
      if (reqPath === '/polyglot-svg') {
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
        res.end(Buffer.concat([makePng(), Buffer.from('<svg></svg>')]));
        return;
      }
      if (reqPath === '/empty') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(Buffer.alloc(0));
        return;
      }
      if (reqPath === '/stream-non-image') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.write(Buffer.from('NOT_AN_IMAGE_STREAM_HEADER_'));
        textStreamChunks += 1;
        const interval = setInterval(() => {
          if (res.destroyed || res.writableEnded) {
            clearInterval(interval);
            return;
          }
          textStreamChunks += 1;
          res.write(Buffer.alloc(1024, 0x58));
        }, 5);
        res.on('close', () => clearInterval(interval));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const cache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    for (const [idx, endpoint] of [
      '/fake-png-html',
      '/polyglot-svg',
      '/empty',
      '/stream-non-image',
    ].entries()) {
      const handles = cache.enqueueMessage(
        createFakeMessage({
          messageId: `MSG_NONIMG_${idx}`,
          segments: [{ type: 'image', url: `${server.baseUrl}${endpoint}?rkey=SEC` }],
        }),
      );
      const res = await handles[0]!.promise;
      expect(res.status).toBe('failed');
      expect(res.errorCode).toBe('invalid_image');
    }
    expect(textStreamChunks).toBeLessThan(10);
    expect(readdirSync(mediaDir)).toEqual([]);
  });

  it('blocks non-allowed hosts, DNS rebinding to private/loopback IPs, and redirects off the allowlist', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    let forbiddenTargetHitCount = 0;

    const evilServer = await startSeparateHttpServer((_req, res) => {
      forbiddenTargetHitCount += 1;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(makePng('forbidden'));
    });

    const allowedPng = makePng('redirected-ok');
    const mainServer = await startFakeHttpServer((req, res) => {
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (reqPath === '/redirect-off-domain') {
        res.writeHead(302, { Location: 'https://evil.example.com/p.png?rkey=LEAK' });
        res.end();
        return;
      }
      if (reqPath === '/redirect-http-downgrade') {
        res.writeHead(302, { Location: 'http://multimedia.nt.qq.com.cn/p.png' });
        res.end();
        return;
      }
      if (reqPath === '/redirect-private-ip') {
        res.writeHead(302, { Location: 'https://10.0.0.1/internal.png' });
        res.end();
        return;
      }
      if (reqPath === '/redirect-file-scheme') {
        res.writeHead(307, { Location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      if (reqPath === '/redirect-unlisted-port') {
        res.writeHead(302, { Location: `${evilServer.baseUrl}/secret.png` });
        res.end();
        return;
      }
      if (reqPath === '/redirect-loop') {
        res.writeHead(302, { Location: '/redirect-loop' });
        res.end();
        return;
      }
      if (reqPath === '/redirect-on-list') {
        res.writeHead(302, { Location: '/final-png' });
        res.end();
        return;
      }
      if (reqPath === '/final-png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(allowedPng);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const logs: MediaCacheLogEntry[] = [];
    const cache = new InboundMediaCache({
      mediaDir,
      config: { ...createDefaultMediaConfig(), maxRedirects: 2 },
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [mainServer.port],
      onLog: (entry) => logs.push(entry),
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    const secretRkey = 'RKEY_REDIRECT_SECRET_777';
    for (const [idx, badPath] of [
      '/redirect-off-domain',
      '/redirect-http-downgrade',
      '/redirect-private-ip',
      '/redirect-file-scheme',
      '/redirect-unlisted-port',
      '/redirect-loop',
    ].entries()) {
      const h = cache.enqueueMessage(
        createFakeMessage({
          messageId: `MSG_REDIR_BAD_${idx}`,
          segments: [{ type: 'image', url: `${mainServer.baseUrl}${badPath}?rkey=${secretRkey}` }],
        }),
      );
      const res = await h[0]!.promise;
      expect(res.status).toBe('failed');
      expect(res.errorCode).toBe('security_rejected');
    }
    expect(forbiddenTargetHitCount).toBe(0);

    // Off-list host directly
    const offHost = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_OFF_HOST',
        segments: [{ type: 'image', url: `https://evil.example.com/a.png?rkey=${secretRkey}` }],
      }),
    );
    expect((await offHost[0]!.promise).errorCode).toBe('security_rejected');

    // On-list redirect succeeds when maxRedirects > 0, and fails when maxRedirects === 0
    const onList = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_REDIR_OK',
        segments: [
          { type: 'image', url: `${mainServer.baseUrl}/redirect-on-list?rkey=${secretRkey}` },
        ],
      }),
    );
    const okRes = await onList[0]!.promise;
    expect(okRes.status).toBe('cached');
    expect(okRes.hash).toBe(sha256Hex(allowedPng));

    const zeroRedirCache = new InboundMediaCache({
      mediaDir,
      config: { ...createDefaultMediaConfig(), maxRedirects: 0 },
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [mainServer.port],
    });
    cleanups.push(() => zeroRedirCache.stop());
    const zeroRedir = zeroRedirCache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_REDIR_ZERO',
        segments: [
          { type: 'image', url: `${mainServer.baseUrl}/redirect-on-list?rkey=${secretRkey}` },
        ],
      }),
    );
    expect((await zeroRedir[0]!.promise).errorCode).toBe('security_rejected');

    // DNS rebinding (single or mixed public+private) MUST be rejected before opening socket
    await expect(
      downloadMediaImage({
        url: `https://multimedia.nt.qq.com.cn/rebind.png?rkey=${secretRkey}`,
        allowedHosts: DEFAULT_MEDIA_CONFIG.allowedHosts,
        maxFileBytes: 1024 * 1024,
        timeoutMs: 1000,
        maxRedirects: 2,
        dnsLookup: () =>
          Promise.resolve([
            { address: '119.29.29.29', family: 4 },
            { address: '10.1.2.3', family: 4 },
          ]),
      }),
    ).rejects.toThrow(MediaDownloadError);

    // DNS rebinding to loopback IP MUST be rejected by default
    await expect(
      downloadMediaImage({
        url: `https://multimedia.nt.qq.com.cn/rebind-loop.png?rkey=${secretRkey}`,
        allowedHosts: DEFAULT_MEDIA_CONFIG.allowedHosts,
        maxFileBytes: 1024 * 1024,
        timeoutMs: 1000,
        maxRedirects: 2,
        dnsLookup: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
      }),
    ).rejects.toThrow(MediaDownloadError);

    const logText = JSON.stringify(logs);
    expect(logText).not.toContain(secretRkey);
    expect(logText).not.toContain('evil.example.com');
    expect(logText).not.toContain('http://');
    expect(logText).not.toContain('https://');
  });

  it('deduplicates identical image content across URLs and sim local images while preserving existing captions', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    const simDir = path.join(tempDir, 'sim-inputs');
    mkdirSync(simDir, { recursive: true });
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const sharedBytes = makePng('identical-cat-photo');
    const sharedHash = sha256Hex(sharedBytes);
    const localSimFile = path.join(simDir, 'cat-from-disk.png');
    writeFileSync(localSimFile, sharedBytes);

    const server = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(sharedBytes);
    });

    const clock = new ManualClock(BASE_NOW);
    const cache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      localBaseDir: simDir,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    const h1 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_DUP_1',
        segments: [{ type: 'image', url: `${server.baseUrl}/a.png?rkey=KEY_A` }],
      }),
    );
    const r1 = await h1[0]!.promise;
    expect(r1.status).toBe('cached');
    expect(r1.hash).toBe(sharedHash);

    // Simulate b41.71 caption written to Store
    await store.upsertMedia({
      hash: sharedHash,
      mime: 'image/png',
      size: sharedBytes.byteLength,
      localPath: r1.localPath!,
      caption: '一只橘猫',
      captionModel: 'vision-test',
    });

    const h2 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_DUP_2',
        segments: [{ type: 'image', url: `${server.baseUrl}/b.png?rkey=KEY_B` }],
      }),
    );
    const r2 = await h2[0]!.promise;
    expect(r2.status).toBe('duplicate');
    expect(r2.hash).toBe(sharedHash);

    // sim local image goes through the SAME cache interface and deduplicates to the SAME hash/file
    const hSim = cache.enqueueMessage(
      createFakeMessage({
        platform: 'sim',
        groupId: 'sim-group-1',
        messageId: 'SIM_MSG_1',
        segments: [{ type: 'image', file: 'cat-from-disk.png', localPath: 'cat-from-disk.png' }],
      }),
    );
    const rSim = await hSim[0]!.promise;
    expect(rSim.status).toBe('duplicate');
    expect(rSim.hash).toBe(sharedHash);

    expect(readdirSync(mediaDir)).toEqual([`${sharedHash}.png`]);
    expect((await store.getMedia(sharedHash))?.caption).toBe('一只橘猫');

    const simLookup = await cache.getMessageImageWithBytes({
      platform: 'sim',
      groupId: 'sim-group-1',
      messageId: 'SIM_MSG_1',
      segmentIndex: 0,
    });
    expect(simLookup?.hash).toBe(sharedHash);
    expect(simLookup?.bytes.equals(sharedBytes)).toBe(true);
    expect(cache.getStats().deduplicatedCount).toBe(2);
  });

  it('bounds concurrency and queue size, dropping oldest queued task and logging without URLs', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    let activeRequests = 0;
    let maxObservedConcurrency = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((r) => {
      firstStarted = r;
    });
    const requestedPaths: string[] = [];

    const server = await startFakeHttpServer((req, res) => {
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      requestedPaths.push(reqPath);
      activeRequests += 1;
      maxObservedConcurrency = Math.max(maxObservedConcurrency, activeRequests);
      if (reqPath === '/1') {
        firstStarted();
        void firstBlocked.then(() => {
          activeRequests -= 1;
          res.writeHead(200, { 'Content-Type': 'image/png' });
          res.end(makePng('img-1'));
        });
        return;
      }
      activeRequests -= 1;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(makePng(`img-${reqPath}`));
    });

    const logs: MediaCacheLogEntry[] = [];
    const cache = new InboundMediaCache({
      mediaDir,
      config: { ...createDefaultMediaConfig(), maxConcurrency: 1, maxQueueSize: 2 },
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
      onLog: (entry) => logs.push(entry),
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    const secretRkey = 'RKEY_QUEUE_SECRET_456';
    const h1 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'Q1',
        segments: [{ type: 'image', url: `${server.baseUrl}/1?rkey=${secretRkey}` }],
      }),
    );
    await firstStartedPromise;

    const h2 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'Q2',
        segments: [{ type: 'image', url: `${server.baseUrl}/2?rkey=${secretRkey}` }],
      }),
    );
    const h3 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'Q3',
        segments: [{ type: 'image', url: `${server.baseUrl}/3?rkey=${secretRkey}` }],
      }),
    );
    const h4 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'Q4',
        segments: [{ type: 'image', url: `${server.baseUrl}/4?rkey=${secretRkey}` }],
      }),
    );

    // Queue size is 2: Q2 (oldest waiting) must be dropped when Q4 arrives
    const res2 = await h2[0]!.promise;
    expect(res2.status).toBe('dropped');
    expect(cache.getStats().droppedCount).toBe(1);

    releaseFirst();
    const [res1, res3, res4] = await Promise.all([h1[0]!.promise, h3[0]!.promise, h4[0]!.promise]);
    expect(res1.status).toBe('cached');
    expect(res3.status).toBe('cached');
    expect(res4.status).toBe('cached');
    expect(maxObservedConcurrency).toBe(1);
    expect(requestedPaths).toEqual(['/1', '/3', '/4']);

    const warnLogs = logs.filter((l) => l.level === 'warn');
    expect(warnLogs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(logs)).not.toContain(secretRkey);
    expect(JSON.stringify(logs)).not.toContain('http://');
  });

  it('cleans up media cache by global maxTotalBytes and retentionDays automatically', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const img1 = makePng('A'.repeat(400));
    const img2 = makePng('B'.repeat(400));
    const img3 = makePng('C'.repeat(400));

    const server = await startFakeHttpServer((req, res) => {
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      res.writeHead(200, { 'Content-Type': 'image/png' });
      if (reqPath === '/1') res.end(img1);
      else if (reqPath === '/2') res.end(img2);
      else res.end(img3);
    });

    const clock = new ManualClock(BASE_NOW);
    const cache = new InboundMediaCache({
      mediaDir,
      config: {
        ...createDefaultMediaConfig(),
        maxTotalBytes: 900,
        retentionDays: 3,
      },
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    // Plant an orphan temp file older than grace window
    const orphanTmp = path.join(mediaDir, '.tmp-old-crash');
    writeFileSync(orphanTmp, 'leftover');
    const twoHoursAgo = new Date(BASE_NOW - 2 * 60 * 60 * 1_000);
    // Keep orphan tmp old mtime
    const { utimesSync } = await import('node:fs');
    utimesSync(orphanTmp, twoHoursAgo, twoHoursAgo);

    await cache.enqueueMessage(
      createFakeMessage({
        messageId: 'C1',
        segments: [{ type: 'image', url: `${server.baseUrl}/1` }],
      }),
    )[0]!.promise;

    await clock.advanceBy(1_000);
    await cache.enqueueMessage(
      createFakeMessage({
        messageId: 'C2',
        segments: [{ type: 'image', url: `${server.baseUrl}/2` }],
      }),
    )[0]!.promise;

    await clock.advanceBy(1_000);
    await cache.enqueueMessage(
      createFakeMessage({
        messageId: 'C3',
        segments: [{ type: 'image', url: `${server.baseUrl}/3` }],
      }),
    )[0]!.promise;

    // Total size cap 900 bytes: img1 (oldest) evicted, img2 + img3 (~816 bytes) remain
    const filesAfterCap = readdirSync(mediaDir).sort();
    expect(filesAfterCap).toEqual([`${sha256Hex(img2)}.png`, `${sha256Hex(img3)}.png`].sort());
    expect(existsSync(orphanTmp)).toBe(false);
    expect(await store.getMedia(sha256Hex(img1))).toBeNull();
    expect(
      await cache.getMessageImageWithBytes({
        platform: 'qqbot',
        groupId: 'GROUP_ALLOWED_1',
        messageId: 'C1',
      }),
    ).toBeNull();

    // Advance past retentionDays (3 days + 1s) -> cleanup removes remaining expired files
    await clock.advanceBy(3 * DAY_MS + 1_000);
    const cleanupRes = await cache.cleanup();
    expect(cleanupRes.deletedFiles).toBe(2);
    expect(cleanupRes.remainingFiles).toBe(0);
    expect(readdirSync(mediaDir)).toEqual([]);
    expect(await store.getMedia(sha256Hex(img2))).toBeNull();
  });

  it('cancels in-flight downloads and pending queue items promptly when stop() is called', async () => {
    const tempDir = createTempDir();
    const mediaDir = path.join(tempDir, 'media');
    let serverConnectionClosed = false;
    let requestArrived!: () => void;
    const requestArrivedPromise = new Promise<void>((r) => {
      requestArrived = r;
    });

    const server = await startFakeHttpServer((req, res) => {
      requestArrived();
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.write(makePng('in-flight-'));
      req.on('close', () => {
        serverConnectionClosed = true;
      });
    });

    const cache = new InboundMediaCache({
      mediaDir,
      config: { ...createDefaultMediaConfig(), maxConcurrency: 1, downloadTimeoutMs: 30_000 },
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    await cache.start();

    const h1 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'STOP_1',
        segments: [{ type: 'image', url: `${server.baseUrl}/slow?rkey=SEC_STOP` }],
      }),
    );
    const h2 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'STOP_2',
        segments: [{ type: 'image', url: `${server.baseUrl}/queued?rkey=SEC_STOP_2` }],
      }),
    );

    await requestArrivedPromise;
    await cache.stop();

    const [res1, res2] = await Promise.all([h1[0]!.promise, h2[0]!.promise]);
    expect(res1.status).toBe('aborted');
    expect(res2.status).toBe('aborted');
    await waitForCondition(() => serverConnectionClosed, 'server saw aborted socket close');
    expect(readdirSync(mediaDir)).toEqual([]);
  });

  it('integrates asynchronously in BotRuntime for allowlisted groups in dry-run (allowSend=false) without blocking message handling, and cancels on runtime.stop()', async () => {
    const tempDir = createTempDir('rt-media');
    const secretFile = path.join(tempDir, 'qqbot.secret');
    writeFileSync(secretFile, 'fake-qqbot-app-secret', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    const secretRkey = 'RKEY_DRYRUN_E2E_8888';
    const pngBytes = makePng('dry-run-image-bytes');
    let releaseSlowImg!: () => void;
    const slowImgHold = new Promise<void>((r) => {
      releaseSlowImg = r;
    });
    let slowImgHit = false;
    let nonAllowedGroupImgHit = false;

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          wss.close(() => resolve());
        }),
    );
    const wssAddr = wss.address();
    if (wssAddr === null || typeof wssAddr === 'string') {
      throw new Error('Unexpected wss addr');
    }
    let activeWs: import('ws').WebSocket | null = null;
    wss.on('connection', (ws) => {
      activeWs = ws;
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
                session_id: 's-media-e2e',
                user: { id: 'BOT_ID', username: 'MediaBot', bot: true },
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
      const reqPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (req.method === 'POST' && reqPath === '/app/getAppAccessToken') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'FAKE_TOK', expires_in: 7200 }));
        return;
      }
      if (req.method === 'GET' && reqPath === '/gateway') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: `ws://127.0.0.1:${wssAddr.port}/ws` }));
        return;
      }
      if (reqPath === '/allowed.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      if (reqPath === '/slow-stop.png') {
        slowImgHit = true;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.write(makePng('partial'));
        void slowImgHold.then(() => {
          if (!res.destroyed) res.end();
        });
        return;
      }
      if (reqPath === '/not-allowed.png') {
        nonAllowedGroupImgHit = true;
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(pngBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const imgServer = sharedServer;
    const apiServer = sharedServer;

    const dataDir = path.join(tempDir, 'data');
    const config = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'fake',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake-media-test',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake', model: 'm-chat' },
          vision: { provider: 'fake', model: 'm-vision' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['ALLOWED_GROUP_OPENID'] },
      logging: { level: 'debug', format: 'pretty', timestamp: 'off' },
      media: { vision: { enabled: false } },
      qqbot: {
        enabled: true,
        appId: 'FAKE_APP',
        secretFile,
        allowSend: false, // Read-only dry-run!
        readAllMessages: true,
      },
    });

    let visionOrChatCalls = 0;
    const fakeLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'm-chat',
      chat: () => {
        visionOrChatCalls += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'tc-1',
              name: 'stay_silent',
              arguments: { reason: 'just reading' },
            },
          ],
          stopReason: 'tool_use',
        });
      },
    };

    const runtimeLogs: string[] = [];
    const runtime = await BotRuntime.create({
      config,
      llmClient: fakeLlm,
      verbose: true,
      showContent: true, // Even with showContent=true, URL & rkey MUST NEVER appear in logs!
      logWriter: (line) => runtimeLogs.push(line),
      qqbotTestOptions: {
        unsafeApiBaseUrlForTests: apiServer.baseUrl,
        allowLoopbackGatewayForTests: true,
      },
      mediaTestOptions: {
        allowLoopbackForTests: true,
        allowedLoopbackPortsForTests: [imgServer.port],
      },
    });
    cleanups.push(() => runtime.stop());

    await runtime.start();
    await waitForCondition(() => activeWs !== null, 'ws connected');

    // 1. Non-allowlisted group image MUST NOT trigger download
    activeWs!.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_DENIED_1',
          group_openid: 'NOT_ALLOWED_GROUP_OPENID',
          timestamp: new Date(BASE_NOW).toISOString(),
          content: '',
          author: { member_openid: 'USER_A', username: 'UserA', bot: false },
          attachments: [
            {
              content_type: 'image/png',
              url: `${imgServer.baseUrl}/not-allowed.png?rkey=${secretRkey}`,
              filename: 'a.png',
              size: pngBytes.byteLength,
            },
          ],
        },
      }),
    );

    // 2. Allowlisted group image in read-only dry-run MUST download asynchronously
    activeWs!.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 3,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_DRYRUN_IMG_1',
          group_openid: 'ALLOWED_GROUP_OPENID',
          timestamp: new Date(BASE_NOW + 100).toISOString(),
          content: '',
          author: { member_openid: 'USER_A', username: 'UserA', bot: false },
          attachments: [
            {
              content_type: 'image/png',
              url: `${imgServer.baseUrl}/allowed.png?rkey=${secretRkey}`,
              filename: 'cat.png',
              size: pngBytes.byteLength,
            },
          ],
        },
      }),
    );

    await waitForCondition(async () => {
      const found = await runtime.mediaCache.getMessageImage({
        platform: 'qqbot',
        groupId: 'ALLOWED_GROUP_OPENID',
        messageId: 'MSG_DRYRUN_IMG_1',
      });
      return found !== null;
    }, 'dry-run allowlisted image cached');
    expect(nonAllowedGroupImgHit).toBe(false);
    // b41.70 MUST NOT call any vision model yet
    expect(visionOrChatCalls).toBe(0);

    const cachedBytes = await runtime.mediaCache.getMessageImageWithBytes({
      platform: 'qqbot',
      groupId: 'ALLOWED_GROUP_OPENID',
      messageId: 'MSG_DRYRUN_IMG_1',
    });
    expect(cachedBytes?.hash).toBe(sha256Hex(pngBytes));
    expect(cachedBytes?.bytes.equals(pngBytes)).toBe(true);

    // 3. Slow in-flight download MUST NOT block message handling, and stops cleanly on runtime.stop()
    activeWs!.send(
      JSON.stringify({
        op: QQBOT_OP_DISPATCH,
        s: 4,
        t: 'GROUP_MESSAGE_CREATE',
        d: {
          id: 'MSG_DRYRUN_SLOW_2',
          group_openid: 'ALLOWED_GROUP_OPENID',
          timestamp: new Date(BASE_NOW + 200).toISOString(),
          content: '附带一张慢图',
          author: { member_openid: 'USER_A', username: 'UserA', bot: false },
          attachments: [
            {
              content_type: 'image/png',
              url: `${imgServer.baseUrl}/slow-stop.png?rkey=${secretRkey}`,
              filename: 'slow.png',
            },
          ],
        },
      }),
    );

    // Message is persisted to Store immediately without waiting for slow download to finish
    await waitForCondition(async () => {
      const stored = await runtime.store.getMessage({
        platform: 'qqbot',
        groupId: 'ALLOWED_GROUP_OPENID',
        messageId: 'MSG_DRYRUN_SLOW_2',
      });
      return stored !== null;
    }, 'slow message inserted without blocking');
    await waitForCondition(() => slowImgHit, 'slow download started');

    await runtime.stop();
    releaseSlowImg();

    const joinedLogs = runtimeLogs.join('\n');
    expect(joinedLogs).not.toContain(secretRkey);
    expect(joinedLogs).not.toContain('rkey');
    expect(joinedLogs).not.toContain(imgServer.baseUrl);
  });

  it('caches sim local [img:path] and [sticker:path] through the same BotRuntime mediaCache interface and supports b41.71 waitTimeoutMs', async () => {
    const tempDir = createTempDir('sim-media');
    const dataDir = path.join(tempDir, 'data');
    const simDir = path.join(tempDir, 'sim-files');
    mkdirSync(simDir, { recursive: true });

    const localPng = makePng('sim-local-cat');
    const localGif = makeGif('sim-local-sticker');
    const localPngPath = path.join(simDir, 'cat.png');
    const localGifPath = path.join(simDir, 'meme.gif');
    const badTextPath = path.join(simDir, 'not-an-image.txt');
    writeFileSync(localPngPath, localPng);
    writeFileSync(localGifPath, localGif);
    writeFileSync(badTextPath, 'hello plain text');

    const config = createAppConfigWithDefaults({
      adapter: 'sim',
      llm: {
        providers: [
          {
            name: 'fake',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake-sim',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake', model: 'm-chat' },
          vision: { provider: 'fake', model: 'm-vision' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['sim-group-1'] },
      media: { vision: { enabled: false } },
    });

    const input = new PassThrough();
    const adapter = new SimAdapter({
      groupId: 'sim-group-1',
      input,
      output: () => undefined,
      enableStdin: false,
    });
    const fakeLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'm-chat',
      chat: () =>
        Promise.resolve({
          text: '',
          toolCalls: [{ id: 'tc', name: 'stay_silent', arguments: { reason: 'ok' } }],
          stopReason: 'tool_use',
        }),
    };

    const runtime = await BotRuntime.create({
      config,
      adapter,
      llmClient: fakeLlm,
      cwd: simDir,
    });
    cleanups.push(() => runtime.stop());
    await runtime.start();

    const pushed = await adapter.pushInputLine(
      `小明: [img:cat.png] [sticker:meme.gif] [img:not-an-image.txt]`,
    );
    expect(pushed).not.toBeNull();

    // waitTimeoutMs lets b41.71 await in-flight cache completion cleanly
    const img0 = await runtime.mediaCache.getMessageImageWithBytes(
      {
        platform: 'sim',
        groupId: 'sim-group-1',
        messageId: pushed!.messageId,
        segmentIndex: 0,
      },
      { waitTimeoutMs: 2_000 },
    );
    expect(img0?.hash).toBe(sha256Hex(localPng));
    expect(img0?.bytes.equals(localPng)).toBe(true);

    const sticker1 = await runtime.mediaCache.getMessageImageWithBytes(
      {
        platform: 'sim',
        groupId: 'sim-group-1',
        messageId: pushed!.messageId,
        segmentIndex: 1,
      },
      { waitTimeoutMs: 2_000 },
    );
    expect(sticker1?.hash).toBe(sha256Hex(localGif));
    expect(sticker1?.mime).toBe('image/gif');

    // Non-image local file must NOT be cached
    const bad2 = await runtime.mediaCache.getMessageImageWithBytes(
      {
        platform: 'sim',
        groupId: 'sim-group-1',
        messageId: pushed!.messageId,
        segmentIndex: 2,
      },
      { waitTimeoutMs: 500 },
    );
    expect(bad2).toBeNull();
  });

  it('b41.71 prep fix 1: verifies content hash on dedup (rewrites same-size corrupted file) and does not blindly chmod/utimes valid existing files', async () => {
    const tempDir = createTempDir('dedup-hash');
    const mediaDir = path.join(tempDir, 'media');
    mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
    const store = await SqliteStore.open({ path: path.join(tempDir, 'ir1s.db') });
    cleanups.push(() => store.close());

    const realPng = makePng('valid-real-image-content-1234');
    const realHash = sha256Hex(realPng);
    const targetPath = path.join(mediaDir, `${realHash}.png`);

    // Case A: Plant corrupted file with EXACT SAME byte length as realPng
    const corrupted = makePng('CORRUPTED_DIFFERENT_BYTE_1234');
    expect(corrupted.byteLength).toBe(realPng.byteLength);
    writeFileSync(targetPath, corrupted);

    const server = await startFakeHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(realPng);
    });

    const clock = new ManualClock(BASE_NOW);
    const cache = new InboundMediaCache({
      mediaDir,
      config: createDefaultMediaConfig(),
      store,
      clock,
      allowLoopbackForTests: true,
      allowedLoopbackPortsForTests: [server.port],
    });
    cleanups.push(() => cache.stop());
    await cache.start();

    const h1 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_REPAIR_1',
        segments: [{ type: 'image', url: `${server.baseUrl}/a.png` }],
      }),
    );
    const res1 = await h1[0]!.promise;
    // Must detect hash mismatch -> NOT deduplicated, must overwrite corrupted file
    expect(res1.status).toBe('cached');
    expect(readFileSync(targetPath).equals(realPng)).toBe(true);
    const verified1 = await cache.readCachedBytes(realHash);
    expect(verified1?.bytes.equals(realPng)).toBe(true);

    // Case B: Valid existing file with custom mtime & mode must NOT be blindly chmod/utimes on dedup
    const oldMtimeMs = BASE_NOW - 60_000;
    const oldDate = new Date(oldMtimeMs);
    utimesSync(targetPath, oldDate, oldDate);
    if (process.platform !== 'win32') {
      chmodSync(targetPath, 0o640);
    }
    const statBefore = statSync(targetPath);

    await clock.advanceBy(120_000);
    const h2 = cache.enqueueMessage(
      createFakeMessage({
        messageId: 'MSG_DEDUP_NO_TOUCH',
        segments: [{ type: 'image', url: `${server.baseUrl}/b.png` }],
      }),
    );
    const res2 = await h2[0]!.promise;
    expect(res2.status).toBe('duplicate');
    const statAfter = statSync(targetPath);
    expect(Math.trunc(statAfter.mtimeMs)).toBe(Math.trunc(statBefore.mtimeMs));
    if (process.platform !== 'win32') {
      expect(statAfter.mode & 0o777).toBe(0o640);
    }
  });

  it('b41.71 prep fix 2: prevents mediaCache from writing to Store after store.close() when runtime.stop() times out', async () => {
    const tempDir = createTempDir('stop-store-race');
    const dataDir = path.join(tempDir, 'data');
    const pngBytes = makePng('late-persist-after-timeout');
    const pngHash = sha256Hex(pngBytes);

    const config = createAppConfigWithDefaults({
      adapter: 'sim',
      llm: {
        providers: [
          {
            name: 'fake',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-fake-stop',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake', model: 'm-chat' },
          vision: { provider: 'fake', model: 'm-vision' },
        },
      },
      store: { dataDir },
      groups: { allowlist: ['sim-group-1'] },
      behavior: { runtimeStopTimeoutMs: 100 },
    });

    const input = new PassThrough();
    const adapter = new SimAdapter({
      groupId: 'sim-group-1',
      input,
      output: () => undefined,
      enableStdin: false,
    });
    const fakeLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'm-chat',
      chat: () =>
        Promise.resolve({
          text: '',
          toolCalls: [{ id: 'tc', name: 'stay_silent', arguments: { reason: 'ok' } }],
          stopReason: 'tool_use',
        }),
    };

    const runtime = await BotRuntime.create({
      config,
      adapter,
      llmClient: fakeLlm,
      cwd: tempDir,
    });
    await runtime.start();

    let storeClosed = false;
    const writesAfterClose: string[] = [];
    const origClose = runtime.store.close.bind(runtime.store);
    vi.spyOn(runtime.store, 'close').mockImplementation(async () => {
      storeClosed = true;
      return origClose();
    });
    const origUpsert = runtime.store.upsertMedia.bind(runtime.store);
    vi.spyOn(runtime.store, 'upsertMedia').mockImplementation((media) => {
      if (storeClosed) {
        writesAfterClose.push(`upsertMedia:${media.hash}`);
      }
      return origUpsert(media);
    });
    const origDelete = runtime.store.deleteMedia!.bind(runtime.store);
    vi.spyOn(runtime.store, 'deleteMedia').mockImplementation((hash) => {
      if (storeClosed) {
        writesAfterClose.push(`deleteMedia:${hash}`);
      }
      return origDelete(hash);
    });

    // Simulate mediaCache.stop() hanging beyond runtimeStopTimeoutMs=100ms, then attempting store writes late
    let releaseHungStop!: () => void;
    const hungStop = new Promise<void>((resolve) => {
      releaseHungStop = resolve;
    });
    const mediaCacheInternals = runtime.mediaCache as unknown as {
      store: typeof runtime.store | undefined;
    };
    const cacheStoreRef = mediaCacheInternals.store;
    vi.spyOn(runtime.mediaCache, 'stop').mockImplementation(async () => {
      await hungStop;
      // Late write attempt through the store handle held by mediaCache after runtime.stop() timed out
      if (cacheStoreRef !== undefined) {
        await cacheStoreRef
          .upsertMedia({
            hash: pngHash,
            mime: 'image/png',
            size: pngBytes.byteLength,
            localPath: path.join(dataDir, 'media', `${pngHash}.png`),
            createdAt: BASE_NOW,
          })
          .catch(() => undefined);
      }
    });

    await runtime.stop();
    expect(storeClosed).toBe(true);

    releaseHungStop();
    await new Promise<void>((r) => setTimeout(r, 20));
    expect(writesAfterClose).toEqual([]);
  });
});
