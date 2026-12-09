import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  WsCaptureClient,
  type CaptureFrameRecord,
  type CaptureWebSocketFactory,
  type CaptureWebSocketLike,
} from '../src/capture/index.js';
import { resolveDefaultCaptureOutDir, runCaptureCommand } from '../src/cli/capture.js';
import { formatFullDoctorReport, runDoctor } from '../src/cli/doctor.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { APP_SLUG, ENV_PREFIX } from '../src/config/index.js';
import { startRefusedPort } from './helpers/refused-port.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-capture-test-`));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

type LocalWsOnConnection = (
  ws: import('ws').WebSocket,
  req: import('node:http').IncomingMessage,
  connectionIndex: number,
) => void;

let sharedWsServerPromise: Promise<{
  reset: (options: { maxPayload?: number; onConnection: LocalWsOnConnection }) => {
    wsUrl: string;
    receivedClientDataFrames: Array<{ isBinary: boolean; length: number }>;
    pongCount: () => number;
    close: () => Promise<void>;
  };
  shutdown: () => Promise<void>;
}> | null = null;

async function createSharedLocalWsServer() {
  const wss = new WebSocketServer({
    host: '127.0.0.1',
    port: 0,
    maxPayload: 8 * 1024 * 1024,
  });

  const receivedClientDataFrames: Array<{ isBinary: boolean; length: number }> = [];
  let pongs = 0;
  let connIdx = 0;
  let currentOnConnection: LocalWsOnConnection | null = null;

  await new Promise<void>((resolve) => {
    wss.once('listening', () => resolve());
  });

  wss.on('connection', (ws, req) => {
    connIdx += 1;
    ws.on('message', (data, isBinary) => {
      const length = Array.isArray(data)
        ? data.reduce((acc, buf) => acc + buf.byteLength, 0)
        : Buffer.isBuffer(data)
          ? data.byteLength
          : data.byteLength;
      receivedClientDataFrames.push({ isBinary, length });
    });
    ws.on('pong', () => {
      pongs += 1;
    });
    currentOnConnection?.(ws, req, connIdx);
  });

  const addr = wss.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected WebSocketServer address');
  }
  const wsUrl = `ws://127.0.0.1:${addr.port}`;

  const clearState = (): void => {
    for (const client of wss.clients) {
      client.terminate();
    }
    receivedClientDataFrames.length = 0;
    pongs = 0;
    connIdx = 0;
    currentOnConnection = null;
  };

  return {
    reset: (options: { maxPayload?: number; onConnection: LocalWsOnConnection }) => {
      clearState();
      currentOnConnection = options.onConnection;
      return {
        wsUrl,
        receivedClientDataFrames,
        pongCount: () => pongs,
        close: () => {
          clearState();
          return Promise.resolve();
        },
      };
    },
    shutdown: () =>
      new Promise<void>((resolve, reject) => {
        clearState();
        wss.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
  };
}

afterAll(async () => {
  if (sharedWsServerPromise !== null) {
    const shared = await sharedWsServerPromise;
    sharedWsServerPromise = null;
    await shared.shutdown();
  }
});

async function startLocalWsServer(options: {
  maxPayload?: number;
  onConnection: LocalWsOnConnection;
}): Promise<{
  wsUrl: string;
  receivedClientDataFrames: Array<{ isBinary: boolean; length: number }>;
  pongCount: () => number;
  close: () => Promise<void>;
}> {
  if (sharedWsServerPromise === null) {
    sharedWsServerPromise = createSharedLocalWsServer();
  }
  const shared = await sharedWsServerPromise;
  return shared.reset(options);
}

function readCapturedJsonlRecords(outDir: string): {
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

describe('OneBot 11 read-only event capture (ir1s capture)', () => {
  it('contains zero outbound data-frame send paths in capture source code', () => {
    const source = readFileSync('src/capture/capture-client.ts', 'utf8');
    expect(source).not.toMatch(/\.send\s*\(/);
    expect(source).not.toMatch(/sendAction/i);
  });

  it('captures verbatim text, non-UTF8 binary, and oversized (>1.5MB) frames with monotonic seq while sending zero client data frames', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(1_765_000_000_000);
    const outDir = path.join(temp.dir, 'capture');
    const token = 'llbot-secret-token-xyz-123';

    const rawText1 = '{"time":1765000000,  "self_id":10001,"post_type":"message","raw":"保持空格"}';
    const rawBinary = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x01, 0x41, 0x42]);
    const oversizedText = JSON.stringify({
      post_type: 'message',
      huge: 'A'.repeat(1_600_000),
    });

    let authHeaderSeen: string | undefined;
    const allRecorded = Promise.withResolvers<void>();
    const serverSawClose = Promise.withResolvers<number>();

    const server = await startLocalWsServer({
      maxPayload: 8 * 1024 * 1024,
      onConnection: (ws, req) => {
        authHeaderSeen = req.headers.authorization;
        ws.once('close', (code) => {
          serverSawClose.resolve(code);
        });
        // Also send a server ping to verify protocol-level pong works without emitting any data frames
        ws.ping('hb');
        ws.send(rawText1);
        ws.send(rawBinary, { binary: true });
        ws.send(oversizedText);
      },
    });

    try {
      const abortCtrl = new AbortController();
      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      let recordedCount = 0;

      const runPromise = runCaptureCommand({
        wsUrl: server.wsUrl,
        tokenEnv: 'TEST_LLBOT_TOKEN',
        tokenMode: 'header',
        outDir,
        env: { TEST_LLBOT_TOKEN: token },
        clock,
        signal: abortCtrl.signal,
        registerSignals: false,
        info: (line) => stdoutLines.push(line),
        errorOut: (line) => stderrLines.push(line),
        onFrameRecorded: () => {
          recordedCount += 1;
          if (recordedCount >= 3) {
            allRecorded.resolve();
          }
        },
      });

      await allRecorded.promise;
      expect(authHeaderSeen).toBe(`Bearer ${token}`);
      expect(server.receivedClientDataFrames).toEqual([]);

      // Graceful stop via AbortSignal (same flow as Ctrl+C)
      abortCtrl.abort();
      const exitCode = await runPromise;
      expect(exitCode).toBe(0);
      expect(stderrLines).toEqual([]);
      expect(server.receivedClientDataFrames).toEqual([]);
      expect(await serverSawClose.promise).toBe(1000);

      // Token must NEVER appear in stdout, stderr, or capture files
      expect(stdoutLines.join('\n')).not.toContain(token);
      expect(stderrLines.join('\n')).not.toContain(token);

      const { files, records } = readCapturedJsonlRecords(outDir);
      expect(files).toHaveLength(1);
      expect(records).toHaveLength(3);
      expect(records.map((r) => r.seq)).toEqual([1, 2, 3]);

      const r1 = records[0]!;
      expect(r1.frameType).toBe('text');
      expect(r1.raw).toBe(rawText1);
      expect(r1.receivedAt).toBe(1_765_000_000_000);

      const r2 = records[1]!;
      expect(r2.frameType).toBe('binary');
      if (r2.frameType === 'binary') {
        expect(r2.encoding).toBe('base64');
        expect(r2.byteLength).toBe(rawBinary.byteLength);
        expect(Buffer.from(r2.raw, 'base64')).toEqual(rawBinary);
      }

      const r3 = records[2]!;
      expect(r3.frameType).toBe('text');
      expect(r3.raw).toBe(oversizedText);
      expect(r3.raw.length).toBeGreaterThan(1_500_000);

      // Output filenames must contain no ':' (Windows-safe)
      for (const file of files) {
        expect(path.basename(file)).not.toContain(':');
        expect(readFileSync(file, 'utf8')).not.toContain(token);
      }
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('supports query-param token mode without leaking token into logs', async () => {
    const temp = createTempDir();
    const outDir = path.join(temp.dir, 'capture-q');
    const token = 'query-secret-token-456';
    let seenUrl = '';
    const gotFrame = Promise.withResolvers<void>();

    const server = await startLocalWsServer({
      onConnection: (ws, req) => {
        seenUrl = req.url ?? '';
        ws.send('{"post_type":"meta_event"}');
      },
    });

    try {
      const abortCtrl = new AbortController();
      const logs: string[] = [];
      const task = runCaptureCommand({
        wsUrl: server.wsUrl,
        tokenEnv: 'LLBOT_QUERY_TOK',
        tokenMode: 'query',
        tokenQueryParam: 'access_token',
        outDir,
        env: { LLBOT_QUERY_TOK: token },
        signal: abortCtrl.signal,
        registerSignals: false,
        info: (l) => logs.push(l),
        errorOut: (l) => logs.push(l),
        onFrameRecorded: () => gotFrame.resolve(),
      });

      await gotFrame.promise;
      abortCtrl.abort();
      expect(await task).toBe(0);
      expect(new URL(seenUrl, 'http://127.0.0.1').searchParams.get('access_token')).toBe(token);
      expect(logs.join('\n')).not.toContain(token);
      expect(server.receivedClientDataFrames).toEqual([]);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('rotates JSONL output files by maxFileBytes while keeping oversized single frames intact and seq continuous', async () => {
    const temp = createTempDir();
    const outDir = path.join(temp.dir, 'capture-rotate');
    const clock = new ManualClock(1_765_000_000_000);
    const allDone = Promise.withResolvers<void>();
    let recorded = 0;

    const payloads = [
      '{"id":1,"msg":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}',
      '{"id":2,"msg":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}',
      '{"id":3,"msg":"' + 'Z'.repeat(400) + '"}', // oversized relative to 200-byte cap
      '{"id":4,"msg":"cccccccccccccccccccccccccccccccccccc"}',
    ];

    const server = await startLocalWsServer({
      onConnection: (ws) => {
        for (const p of payloads) {
          ws.send(p);
        }
      },
    });

    try {
      const abortCtrl = new AbortController();
      const task = runCaptureCommand({
        wsUrl: server.wsUrl,
        outDir,
        maxBytes: 200,
        clock,
        signal: abortCtrl.signal,
        registerSignals: false,
        info: () => undefined,
        errorOut: () => undefined,
        onFrameRecorded: () => {
          recorded += 1;
          if (recorded >= payloads.length) {
            allDone.resolve();
          }
        },
      });

      await allDone.promise;
      abortCtrl.abort();
      expect(await task).toBe(0);

      const { files, records } = readCapturedJsonlRecords(outDir);
      expect(files.length).toBeGreaterThanOrEqual(4);
      expect(records.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
      expect(records.map((r) => r.raw)).toEqual(payloads);
      expect(server.receivedClientDataFrames).toEqual([]);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('reconnects with exponential backoff on disconnect and preserves continuous seq across reconnects', async () => {
    const temp = createTempDir();
    const outDir = path.join(temp.dir, 'capture-reconnect');
    const clock = new ManualClock(1_765_000_000_000);
    const scheduledDelays: number[] = [];

    const waitDelay1 = Promise.withResolvers<void>();
    const waitDelay2 = Promise.withResolvers<void>();
    const waitDelay3 = Promise.withResolvers<void>();
    const waitFrame2 = Promise.withResolvers<void>();

    const server = await startLocalWsServer({
      onConnection: (ws, _req, connIdx) => {
        if (connIdx === 1) {
          ws.send('{"seq_hint":1,"msg":"first-before-drop"}');
          setImmediate(() => ws.close(1012, 'restart'));
          return;
        }
        if (connIdx === 2 || connIdx === 3) {
          // Drop immediately before client stays healthy or close right after handshake
          ws.terminate();
          return;
        }
        if (connIdx === 4) {
          ws.send('{"seq_hint":2,"msg":"after-reconnect"}');
        }
      },
    });

    try {
      const client = new WsCaptureClient({
        wsUrl: server.wsUrl,
        outDir,
        initialReconnectDelayMs: 100,
        maxReconnectDelayMs: 350,
        backoffFactor: 2,
        jitterRatio: 0,
        clock,
        random: () => 0,
        info: () => undefined,
        errorOut: () => undefined,
        onReconnectScheduled: (delayMs, attempt) => {
          scheduledDelays.push(delayMs);
          if (attempt === 1) {
            waitDelay1.resolve();
          } else if (attempt === 2) {
            waitDelay2.resolve();
          } else if (attempt === 3) {
            waitDelay3.resolve();
          }
        },
        onFrameRecorded: (record) => {
          if (record.seq === 2) {
            waitFrame2.resolve();
          }
        },
      });

      await client.start();

      // Connection 1 opened -> resets consecutiveFailures -> disconnect schedules 100ms
      await waitDelay1.promise;
      await clock.advanceBy(100);

      // Connection 2 terminates cleanly before open/fails -> consecutiveFailures increments? Wait:
      // Note: 'open' fires on client after HTTP 101 handshake, so if server terminates right after 'connection',
      // let's check both exponential growth when handshake fails (closed server) AND reconnect after open!
      await waitDelay2.promise;
      await clock.advanceBy(200);
      await waitDelay3.promise;
      await clock.advanceBy(350);

      await waitFrame2.promise;
      const summary = await client.stop();

      expect(scheduledDelays.length).toBe(3);
      expect(summary.totalFrames).toBe(2);
      expect(summary.reconnectCount).toBe(3);
      expect(server.receivedClientDataFrames).toEqual([]);

      const { records } = readCapturedJsonlRecords(outDir);
      expect(records.map((r) => r.seq)).toEqual([1, 2]);
      expect(records[0]?.raw).toBe('{"seq_hint":1,"msg":"first-before-drop"}');
      expect(records[1]?.raw).toBe('{"seq_hint":2,"msg":"after-reconnect"}');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('grows backoff exponentially when connection attempts fail before open (unreachable port)', async () => {
    const temp = createTempDir();
    const outDir = path.join(temp.dir, 'capture-backoff');
    const clock = new ManualClock(1_765_000_000_000);
    const scheduledDelays: number[] = [];
    const waitAttempt3 = Promise.withResolvers<void>();

    // Hold a connected client localPort so bind(0) in parallel workers cannot reuse it
    const refusedEndpoint = await startRefusedPort();
    const deadWsUrl = refusedEndpoint.wsUrl;

    try {
      const client = new WsCaptureClient({
        wsUrl: deadWsUrl,
        outDir,
        initialReconnectDelayMs: 100,
        maxReconnectDelayMs: 350,
        backoffFactor: 2,
        jitterRatio: 0,
        clock,
        random: () => 0,
        info: () => undefined,
        errorOut: () => undefined,
        onReconnectScheduled: (delayMs, attempt) => {
          scheduledDelays.push(delayMs);
          if (attempt >= 3) {
            waitAttempt3.resolve();
          }
        },
      });

      await client.start();
      while (scheduledDelays.length < 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
      await clock.advanceBy(100);
      while (scheduledDelays.length < 2) {
        await new Promise<void>((r) => setImmediate(r));
      }
      await clock.advanceBy(200);
      await waitAttempt3.promise;

      expect(scheduledDelays).toEqual([100, 200, 350]);

      // Stopping during backoff cancels sleep immediately without waiting 350ms
      const summary = await client.stop();
      expect(summary.totalFrames).toBe(0);
      expect(summary.reconnectCount).toBe(3);
    } finally {
      await refusedEndpoint.close();
      temp.cleanup();
    }
  });

  it('handles SIGINT/SIGBREAK/SIGHUP graceful shutdown, second-signal forceExit, and default capture/ path', async () => {
    // 1) Cross-platform default output directory under dataDir/capture
    expect(
      resolveDefaultCaptureOutDir({
        platform: 'win32',
        homeDir: 'C:\\Users\\Alice',
        env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
      }),
    ).toBe(`C:\\Users\\Alice\\AppData\\Roaming\\${APP_SLUG}\\capture`);
    expect(
      resolveDefaultCaptureOutDir({
        platform: 'darwin',
        homeDir: '/Users/alice',
        env: {},
      }),
    ).toBe(`/Users/alice/Library/Application Support/${APP_SLUG}/capture`);
    expect(
      resolveDefaultCaptureOutDir({
        platform: 'linux',
        cwd: '/work',
        env: { [`${ENV_PREFIX}DATA_DIR`]: '/custom/data' },
      }),
    ).toBe('/custom/data/capture');

    // 2) Signal registration, graceful exit on SIGINT, forceExit(130) on second signal, and listener cleanup
    const temp = createTempDir();
    const gotFrame = Promise.withResolvers<void>();
    const server = await startLocalWsServer({
      onConnection: (ws) => {
        ws.send('{"post_type":"notice"}');
      },
    });

    try {
      const logs: string[] = [];
      const errs: string[] = [];
      const forcedCodes: number[] = [];
      const clock = new ManualClock(1_765_000_000_000);
      const beforeSigint = process.listenerCount('SIGINT');
      const beforeSigbreak = process.listenerCount('SIGBREAK');

      const task = runCaptureCommand({
        wsUrl: server.wsUrl,
        outDir: path.join(temp.dir, 'sig-out'),
        clock,
        registerSignals: true,
        forceExit: (code) => forcedCodes.push(code),
        info: (l) => logs.push(l),
        errorOut: (l) => errs.push(l),
        onFrameRecorded: () => gotFrame.resolve(),
      });

      await gotFrame.promise;
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);
      expect(process.listenerCount('SIGBREAK')).toBe(beforeSigbreak + 1);

      process.emit('SIGINT', 'SIGINT');
      process.emit('SIGBREAK' as NodeJS.Signals, 'SIGBREAK');
      expect(forcedCodes).toEqual([]);
      await clock.advanceBy(1_000);
      process.emit('SIGBREAK' as NodeJS.Signals, 'SIGBREAK');
      expect(forcedCodes).toEqual([130]);
      expect(errs.join('\n')).toContain('再次收到退出信号 (SIGBREAK)');

      expect(await task).toBe(0);
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
      expect(process.listenerCount('SIGBREAK')).toBe(beforeSigbreak);
      expect(logs.join('\n')).toContain('已安全退出');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('validates CLI capture arguments and rejects missing ws url or unset token env var', async () => {
    const createIo = (): { io: CliIo; stdout: string[]; stderr: string[] } => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      return {
        stdout,
        stderr,
        io: {
          stdout: (m) => stdout.push(m),
          stderr: (m) => stderr.push(m),
        },
      };
    };

    const missingWs = createIo();
    expect(await runCli(['capture'], missingWs.io)).toBe(1);
    expect(missingWs.stderr.join('\n')).toContain('--ws');

    const badProto = createIo();
    expect(await runCli(['capture', '--ws', 'http://127.0.0.1:3001'], badProto.io)).toBe(1);
    expect(badProto.stderr.join('\n')).toContain('ws://');

    const missingTokenEnv = createIo();
    expect(
      await runCli(
        [
          'capture',
          '--ws',
          'ws://127.0.0.1:3001',
          '--token-env',
          'DEFINITELY_UNSET_CAPTURE_TOKEN_ENV_12345',
        ],
        missingTokenEnv.io,
      ),
    ).toBe(1);
    expect(missingTokenEnv.stderr.join('\n')).toContain('DEFINITELY_UNSET_CAPTURE_TOKEN_ENV_12345');

    const badMode = createIo();
    expect(
      await runCli(
        ['capture', '--ws', 'ws://127.0.0.1:3001', '--token-mode', 'cookie'],
        badMode.io,
      ),
    ).toBe(1);
    expect(badMode.stderr.join('\n')).toContain('--token-mode');

    const badMaxBytes = createIo();
    expect(
      await runCli(['capture', '--ws', 'ws://127.0.0.1:3001', '--max-bytes', '0'], badMaxBytes.io),
    ).toBe(1);
    expect(badMaxBytes.stderr.join('\n')).toContain('--max-bytes');

    const extraFlags = createIo();
    expect(await runCli(['capture', '--ws', 'ws://127.0.0.1:3001', '--llm'], extraFlags.io)).toBe(
      1,
    );
    expect(extraFlags.stderr.join('\n')).toContain('不支持');
  });

  it('regression (b41.38 #4): applies exponential backoff when server closes right after open, prints auth hint once, and resets after stable connection or valid frame', async () => {
    const temp = createTempDir();
    const outDir = path.join(temp.dir, 'capture-auth-backoff');
    const clock = new ManualClock(1_000_000);
    const delays: number[] = [];
    const errors: string[] = [];
    let created = 0;
    let mode: 'reject_immediately' | 'stay_stable' | 'send_valid_frame' = 'reject_immediately';

    const factory: CaptureWebSocketFactory = () => {
      created += 1;
      const openListeners: Array<() => void> = [];
      const messageListeners: Array<(ev: { data: unknown }) => void> = [];
      const closeListeners: Array<
        (ev: { code: number; reason: string; wasClean: boolean }) => void
      > = [];
      const addEventListener: CaptureWebSocketLike['addEventListener'] = (
        type: string,
        listener: unknown,
      ) => {
        if (type === 'open') {
          openListeners.push(listener as () => void);
        } else if (type === 'message') {
          messageListeners.push(listener as (ev: { data: unknown }) => void);
        } else if (type === 'close') {
          closeListeners.push(
            listener as (ev: { code: number; reason: string; wasClean: boolean }) => void,
          );
        }
      };
      let closed = false;
      const ws: CaptureWebSocketLike = {
        binaryType: 'arraybuffer',
        readyState: 1,
        addEventListener,
        close() {
          if (!closed) {
            closed = true;
            queueMicrotask(() => {
              for (const l of closeListeners) {
                l({ code: 1000, reason: 'client closed', wasClean: true });
              }
            });
          }
        },
      };

      queueMicrotask(() => {
        if (closed) {
          return;
        }
        for (const l of openListeners) {
          l();
        }
        if (mode === 'reject_immediately') {
          if (!closed) {
            closed = true;
            for (const l of closeListeners) {
              l({ code: 1006, reason: 'auth failed', wasClean: false });
            }
          }
        } else if (mode === 'send_valid_frame') {
          for (const l of messageListeners) {
            l({ data: '{"post_type":"meta_event","meta_event_type":"heartbeat"}' });
          }
          if (!closed) {
            closed = true;
            for (const l of closeListeners) {
              l({ code: 1000, reason: 'done', wasClean: true });
            }
          }
        } else {
          // Stay open past stableConnectionMs (10s) before closing
          void clock.sleep(11_000).then(() => {
            if (!closed) {
              closed = true;
              for (const l of closeListeners) {
                l({ code: 1006, reason: 'idle drop', wasClean: false });
              }
            }
          });
        }
      });
      return ws;
    };

    try {
      const client = new WsCaptureClient({
        wsUrl: 'ws://127.0.0.1:3001/',
        outDir,
        clock,
        random: () => 0,
        authHintThreshold: 3,
        stableConnectionMs: 10_000,
        webSocketFactory: factory,
        info: () => undefined,
        errorOut: (l) => errors.push(l),
        onReconnectScheduled: (d) => delays.push(d),
      });

      await client.start();
      for (let i = 0; i < 20; i += 1) {
        await clock.advanceBy(1_500);
        await clock.flush();
      }

      // 30s of fake time -> exponential backoff (1s, 2s, 4s, 8s, 16s) instead of 31 storm connections
      expect(created).toBe(5);
      expect(delays).toEqual([1000, 2000, 4000, 8000, 16000]);
      // Auth hint printed exactly ONCE across all consecutive failures
      expect(errors.filter((e) => e.includes('可能是鉴权令牌错误'))).toHaveLength(1);

      // Now simulate receiving a valid event frame -> resets backoff to 1000ms
      mode = 'send_valid_frame';
      await clock.advanceBy(1_500);
      await clock.flush();
      expect(delays[delays.length - 1]).toBe(1000);

      // Next connection fails immediately (delay 1000 -> 2000), then stable > 10s resets again
      mode = 'stay_stable';
      await clock.advanceBy(2_500);
      await clock.flush();
      await clock.advanceBy(11_500);
      await clock.flush();
      expect(delays[delays.length - 1]).toBe(1000);

      await client.stop();
    } finally {
      temp.cleanup();
    }
  });

  it('regression (b41.38 #5/#10): checks bytesWritten on short write, warns on trailing half-line, enforces maxTotalBytes and maxFrameBytes, and drops late frames after stop() timeout', async () => {
    const temp = createTempDir();
    const outDirShort = path.join(temp.dir, 'short-write');
    const outDirLimits = path.join(temp.dir, 'limits');

    try {
      // 1. Short write stops capture with non-zero exit
      const shortServer = await startLocalWsServer({
        onConnection: (ws) => {
          ws.send('{"post_type":"meta_event"}');
        },
      });
      try {
        const errs: string[] = [];
        const code = await runCaptureCommand({
          wsUrl: shortServer.wsUrl,
          outDir: outDirShort,
          registerSignals: false,
          info: () => undefined,
          errorOut: (l) => errs.push(l),
          fileWriterFactory: () =>
            Promise.resolve({
              write: (buf) => Promise.resolve({ bytesWritten: Math.max(0, buf.byteLength - 5) }),
              sync: () => Promise.resolve(),
              close: () => Promise.resolve(),
            }),
        });
        expect(code).toBe(1);
        expect(errs.join('\n')).toContain('短写');
      } finally {
        await shortServer.close();
      }

      // 2. Startup detects trailing half-line in existing capture file + maxFrameBytes + maxTotalBytes
      const halfCapture = path.join(outDirLimits, 'capture-20260101T000000Z-0001.jsonl');
      const limitDir = outDirLimits;
      mkdirSync(limitDir, { recursive: true });
      writeFileSync(halfCapture, '{"seq":1,"receivedAt":1,"frameType":"te', 'utf8');

      const infos: string[] = [];
      const errs: string[] = [];
      const limitServer = await startLocalWsServer({
        onConnection: (ws) => {
          ws.send('{"post_type":"message","text":"' + 'A'.repeat(200) + '"}'); // > maxFrameBytes(100) -> truncated placeholder
          ws.send('{"post_type":"message","text":"small-1"}');
          ws.send('{"post_type":"message","text":"' + 'B'.repeat(400) + '"}'); // exceeds maxTotalBytes(350) -> stops cleanly
        },
      });
      try {
        const exitCode = await runCaptureCommand({
          wsUrl: limitServer.wsUrl,
          outDir: limitDir,
          maxFrameBytes: 100,
          maxTotalBytes: 350,
          registerSignals: false,
          info: (l) => infos.push(l),
          errorOut: (l) => errs.push(l),
        });
        expect(exitCode).toBe(0);
        expect(infos.join('\n')).toContain('末尾存在未换行半行');
        expect(infos.join('\n')).toContain('采集会话总量上限');
        expect(errs.join('\n')).toContain('超过单帧大小上限');

        const newFiles = readdirSync(limitDir)
          .filter((f) => f.endsWith('.jsonl') && f !== path.basename(halfCapture))
          .sort();
        expect(newFiles.length).toBeGreaterThanOrEqual(1);
        const newRecords = readFileSync(path.join(limitDir, newFiles[0]!), 'utf8')
          .split('\n')
          .filter((l) => l.trim().length > 0)
          .map((l) => JSON.parse(l) as CaptureFrameRecord);
        expect(newRecords[0]?.frameType).toBe('text');
        if (newRecords[0]?.frameType === 'text') {
          expect(newRecords[0].truncated).toBe(true);
          expect(newRecords[0].seq).toBe(1);
        }
      } finally {
        await limitServer.close();
      }

      // 3. Late frames after stop() timeout must NOT create a new file
      const outDirLate = path.join(temp.dir, 'late-frames');
      const clock = new ManualClock(1_000_000);
      const lateOpenListeners: Array<() => void> = [];
      const lateMessageListeners: Array<(ev: { data: unknown }) => void> = [];
      const addLateListener: CaptureWebSocketLike['addEventListener'] = (
        type: string,
        listener: unknown,
      ) => {
        if (type === 'open') {
          lateOpenListeners.push(listener as () => void);
        } else if (type === 'message') {
          lateMessageListeners.push(listener as (ev: { data: unknown }) => void);
        }
      };
      const lingeringFactory: CaptureWebSocketFactory = () => ({
        binaryType: 'arraybuffer',
        readyState: 1,
        addEventListener: addLateListener,
        close() {
          // Intentionally ignore close so stop() hits stopTimeoutMs
        },
      });

      const lateClient = new WsCaptureClient({
        wsUrl: 'ws://127.0.0.1:3001/',
        outDir: outDirLate,
        clock,
        stopTimeoutMs: 50,
        webSocketFactory: lingeringFactory,
        info: () => undefined,
        errorOut: () => undefined,
      });
      await lateClient.start();
      for (const l of lateOpenListeners) {
        l();
      }
      const stopTask = lateClient.stop();
      await clock.advanceBy(60);
      const stopSummary = await stopTask;
      expect(stopSummary.files).toEqual([]);

      // Socket emits late frame AFTER stop() timed out
      for (const l of lateMessageListeners) {
        l({ data: '{"post_type":"message","text":"late"}' });
      }
      await clock.flush();
      expect(readdirSync(outDirLate)).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it('supports --token-file (header & query), checks POSIX perms, rejects conflict/invalid files, and never leaks token into logs/errors/captures/doctor', async () => {
    const temp = createTempDir();
    const outDir = path.join(temp.dir, 'capture-tok-file');
    const tokenFile = path.join(temp.dir, 'llbot.token');
    const fakeToken = 'IR1S_FAKE_CAPTURE_TOKEN_FILE_SECRET_847291';
    writeFileSync(tokenFile, `  ${fakeToken}\r\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(tokenFile, 0o644);
    }

    let seenAuthHeader: string | undefined;
    const gotFrame = Promise.withResolvers<void>();
    const server = await startLocalWsServer({
      onConnection: (ws, req) => {
        seenAuthHeader = req.headers.authorization;
        ws.send('{"post_type":"meta_event","meta_event_type":"heartbeat"}');
      },
    });

    try {
      const abortCtrl = new AbortController();
      const stdout: string[] = [];
      const stderr: string[] = [];

      const task = runCaptureCommand({
        wsUrl: server.wsUrl,
        tokenFile,
        tokenMode: 'header',
        outDir,
        platform: process.platform,
        signal: abortCtrl.signal,
        registerSignals: false,
        info: (l) => stdout.push(l),
        errorOut: (l) => stderr.push(l),
        onFrameRecorded: () => gotFrame.resolve(),
      });

      await gotFrame.promise;
      abortCtrl.abort();
      expect(await task).toBe(0);
      expect(seenAuthHeader).toBe(`Bearer ${fakeToken}`);
      expect(stderr).toEqual([]);

      const joinedStdout = stdout.join('\n');
      if (process.platform !== 'win32') {
        expect(joinedStdout).toContain('chmod 600');
      }
      expect(joinedStdout).not.toContain(fakeToken);

      const { files } = readCapturedJsonlRecords(outDir);
      expect(files).toHaveLength(1);
      for (const file of files) {
        expect(readFileSync(file, 'utf8')).not.toContain(fakeToken);
      }

      // Error messages and doctor output must never contain the token
      const badCaptureIo = {
        stdout: (l: string) => stdout.push(l),
        stderr: (l: string) => stderr.push(l),
      };
      expect(
        await runCli(
          ['capture', '--ws', server.wsUrl, '--token-env', 'SOME_ENV', '--token-file', tokenFile],
          badCaptureIo,
        ),
      ).toBe(1);
      expect(stderr.join('\n')).toContain('不能同时指定');
      expect(stderr.join('\n')).not.toContain(fakeToken);

      const docReport = await runDoctor({
        cwd: temp.dir,
        env: {},
        homeDir: temp.dir,
      });
      const docText = formatFullDoctorReport(docReport);
      expect(docText).not.toContain(fakeToken);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});
