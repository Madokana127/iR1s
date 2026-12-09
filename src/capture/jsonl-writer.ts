import { open, mkdir, readdir, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { scrubSecrets } from '../config/redact.js';

export interface CaptureTextFrameRecord {
  readonly seq: number;
  readonly receivedAt: number;
  readonly frameType: 'text';
  readonly truncated?: boolean;
  readonly originalBytes?: number;
  readonly raw: string;
}

export interface CaptureBinaryFrameRecord {
  readonly seq: number;
  readonly receivedAt: number;
  readonly frameType: 'binary';
  readonly encoding: 'base64';
  readonly byteLength: number;
  readonly raw: string;
}

export type CaptureFrameRecord = CaptureTextFrameRecord | CaptureBinaryFrameRecord;

export interface CaptureFileWriter {
  write(buffer: Buffer): Promise<{ bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export type CaptureFileWriterFactory = (filePath: string) => Promise<CaptureFileWriter>;

export const DEFAULT_CAPTURE_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_CAPTURE_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const DEFAULT_CAPTURE_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const DEFAULT_CAPTURE_INITIAL_RECONNECT_MS = 1_000;
export const DEFAULT_CAPTURE_MAX_RECONNECT_MS = 30_000;
export const DEFAULT_CAPTURE_BACKOFF_FACTOR = 2;
export const DEFAULT_CAPTURE_JITTER_RATIO = 0.2;
export const DEFAULT_CAPTURE_STABLE_CONNECTION_MS = 10_000;
export const DEFAULT_CAPTURE_AUTH_HINT_THRESHOLD = 5;
export const DEFAULT_CAPTURE_STOP_TIMEOUT_MS = 2_000;

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function formatSessionStamp(timestampMs: number): string {
  const iso = new Date(timestampMs).toISOString();
  return iso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export function computeReconnectDelayMs(params: {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffFactor: number;
  readonly jitterRatio: number;
  readonly consecutiveFailures: number;
  readonly random: () => number;
}): number {
  const rawBase = Math.round(
    params.initialDelayMs * Math.pow(params.backoffFactor, params.consecutiveFailures),
  );
  const boundedBase = Math.min(params.maxDelayMs, Math.max(1, rawBase));
  const jitter = Math.round(
    boundedBase * params.jitterRatio * Math.max(0, Math.min(1, params.random())),
  );
  return Math.min(params.maxDelayMs, boundedBase + jitter);
}

export async function defaultCaptureFileWriterFactory(
  filePath: string,
): Promise<CaptureFileWriter> {
  const handle: FileHandle = await open(filePath, 'wx');
  return {
    async write(buffer: Buffer): Promise<{ bytesWritten: number }> {
      return handle.write(buffer, 0, buffer.byteLength);
    },
    async sync(): Promise<void> {
      await handle.sync().catch(() => undefined);
    },
    async close(): Promise<void> {
      await handle.close();
    },
  };
}

export async function decodeCaptureMessageData(
  data: unknown,
): Promise<
  | { readonly frameType: 'text'; readonly raw: string }
  | { readonly frameType: 'binary'; readonly bytes: Buffer }
> {
  if (typeof data === 'string') {
    return { frameType: 'text', raw: data };
  }
  if (data instanceof ArrayBuffer) {
    return { frameType: 'binary', bytes: Buffer.from(data) };
  }
  if (ArrayBuffer.isView(data)) {
    return {
      frameType: 'binary',
      bytes: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    };
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    const ab = await data.arrayBuffer();
    return { frameType: 'binary', bytes: Buffer.from(ab) };
  }
  return { frameType: 'text', raw: String(data) };
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function checkTrailingHalfLineInCaptureDir(
  outDir: string,
  filePrefix = 'capture',
): Promise<string | null> {
  try {
    const entries = await readdir(outDir, { withFileTypes: true });
    const pattern = new RegExp(`^${escapeRegExpLiteral(filePrefix)}-.*\\.jsonl$`, 'i');
    const captureFiles = entries
      .filter((e) => e.isFile() && pattern.test(e.name))
      .map((e) => e.name)
      .sort();
    if (captureFiles.length === 0) {
      return null;
    }
    const latestPath = path.join(outDir, captureFiles[captureFiles.length - 1]!);
    const st = await stat(latestPath);
    if (st.size === 0) {
      return null;
    }
    const fh = await open(latestPath, 'r');
    try {
      const buf = Buffer.alloc(1);
      await fh.read(buf, 0, 1, st.size - 1);
      if (buf[0] !== 0x0a) {
        return latestPath;
      }
      return null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

export interface JsonlCaptureWriterOptions {
  readonly outDir: string;
  readonly filePrefix?: string;
  readonly logPrefix?: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFrameBytes?: number;
  readonly clock?: SimClock;
  readonly fileWriterFactory?: CaptureFileWriterFactory;
  readonly getSecrets?: () => readonly string[];
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly buildTruncatedRaw?: (originalBytes: number) => string;
  readonly onFrameRecorded?: (record: CaptureFrameRecord, filePath: string) => void;
  readonly onLimitReached?: () => void;
  readonly onFatalError?: (error: Error) => void;
}

export interface JsonlCaptureWriterStats {
  readonly outDir: string;
  readonly files: readonly string[];
  readonly totalFrames: number;
  readonly totalBytes: number;
  readonly limitReached: boolean;
  readonly fatalError?: string;
}

export type DecodedCapturePayload =
  | { readonly frameType: 'text'; readonly raw: string }
  | { readonly frameType: 'binary'; readonly bytes: Buffer };

/**
 * Shared append-only JSONL capture writer with monotonic sequence numbers,
 * size-based file rotation, short-write verification, trailing half-line
 * detection, and total/frame size limits.
 */
export class JsonlCaptureWriter {
  public readonly outDir: string;
  public readonly filePrefix: string;
  private readonly logPrefix: string;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxFrameBytes: number;
  private readonly clock: SimClock;
  private readonly fileWriterFactory: CaptureFileWriterFactory;
  private readonly getSecrets: () => readonly string[];
  private readonly info: (line: string) => void;
  private readonly errorOut: (line: string) => void;
  private readonly buildTruncatedRaw: (originalBytes: number) => string;
  private readonly onFrameRecorded:
    ((record: CaptureFrameRecord, filePath: string) => void) | undefined;
  private readonly onLimitReached: (() => void) | undefined;
  private readonly onFatalError: ((error: Error) => void) | undefined;

  private writeClosed = false;
  private limitReached = false;
  private fatalWriteError: Error | null = null;
  private seq = 0;
  private totalFrames = 0;
  private totalBytes = 0;

  private readonly sessionStamp: string;
  private fileIndex = 0;
  private currentFilePath: string | null = null;
  private currentFileWriter: CaptureFileWriter | null = null;
  private currentFileBytes = 0;
  private readonly files: string[] = [];
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: JsonlCaptureWriterOptions) {
    this.outDir = path.resolve(options.outDir);
    this.filePrefix = options.filePrefix ?? 'capture';
    this.logPrefix = options.logPrefix ?? '[capture]';
    this.maxFileBytes = Math.max(1, options.maxFileBytes ?? DEFAULT_CAPTURE_MAX_FILE_BYTES);
    this.maxTotalBytes = Math.max(1, options.maxTotalBytes ?? DEFAULT_CAPTURE_MAX_TOTAL_BYTES);
    this.maxFrameBytes = Math.max(1, options.maxFrameBytes ?? DEFAULT_CAPTURE_MAX_FRAME_BYTES);
    this.clock = options.clock ?? new SystemClock();
    this.fileWriterFactory = options.fileWriterFactory ?? defaultCaptureFileWriterFactory;
    this.getSecrets = options.getSecrets ?? (() => []);
    this.info =
      options.info ??
      ((line: string) => {
        console.log(line);
      });
    this.errorOut =
      options.errorOut ??
      ((line: string) => {
        console.error(line);
      });
    this.buildTruncatedRaw =
      options.buildTruncatedRaw ??
      ((originalBytes: number) =>
        JSON.stringify({
          post_type: 'meta_event',
          meta_event_type: 'ir1s_capture_truncated',
          original_bytes: originalBytes,
        }));
    this.onFrameRecorded = options.onFrameRecorded;
    this.onLimitReached = options.onLimitReached;
    this.onFatalError = options.onFatalError;
    this.sessionStamp = formatSessionStamp(this.clock.now());
  }

  private safeInfo(line: string): void {
    this.info(scrubSecrets(line, this.getSecrets()));
  }

  private safeError(line: string): void {
    this.errorOut(scrubSecrets(line, this.getSecrets()));
  }

  async prepare(): Promise<void> {
    await mkdir(this.outDir, { recursive: true });
    const halfLineFile = await checkTrailingHalfLineInCaptureDir(this.outDir, this.filePrefix);
    if (halfLineFile !== null) {
      this.safeInfo(
        `${this.logPrefix} 检测到历史抓取文件末尾存在未换行半行 (${path.basename(halfLineFile)})，本次将新建文件继续写入（可使用 --skip-bad-lines 跳过损坏行）`,
      );
    }
  }

  enqueueFrame(
    rawData: unknown,
    receivedAt: number,
    options: {
      readonly sanitizeText?: (raw: string) => string;
      readonly onDecoded?: (decoded: DecodedCapturePayload) => void;
    } = {},
  ): void {
    this.writeChain = this.writeChain
      .then(async () => {
        if (this.writeClosed || this.fatalWriteError !== null || this.limitReached) {
          return;
        }

        const decoded = await decodeCaptureMessageData(rawData);
        options.onDecoded?.(decoded);

        if (this.writeClosed || this.fatalWriteError !== null || this.limitReached) {
          return;
        }

        this.seq += 1;
        const payloadBytes =
          decoded.frameType === 'text'
            ? Buffer.byteLength(decoded.raw, 'utf8')
            : decoded.bytes.byteLength;

        let record: CaptureFrameRecord;
        if (payloadBytes > this.maxFrameBytes) {
          this.safeError(
            `${this.logPrefix} 第 ${this.seq} 帧超过单帧大小上限 (${payloadBytes} > ${this.maxFrameBytes} 字节)，已丢弃正文并写入截断占位行`,
          );
          record = {
            seq: this.seq,
            receivedAt,
            frameType: 'text',
            truncated: true,
            originalBytes: payloadBytes,
            raw: this.buildTruncatedRaw(payloadBytes),
          };
        } else if (decoded.frameType === 'text') {
          const textRaw =
            options.sanitizeText !== undefined ? options.sanitizeText(decoded.raw) : decoded.raw;
          record = {
            seq: this.seq,
            receivedAt,
            frameType: 'text',
            raw: textRaw,
          };
        } else {
          record = {
            seq: this.seq,
            receivedAt,
            frameType: 'binary',
            encoding: 'base64',
            byteLength: decoded.bytes.byteLength,
            raw: decoded.bytes.toString('base64'),
          };
        }

        const line = `${JSON.stringify(record)}\n`;
        const buf = Buffer.from(line, 'utf8');
        const written = await this.writeLineWithRotation(buf);
        if (!written) {
          return;
        }
        this.totalFrames += 1;
        this.totalBytes += buf.byteLength;
        if (this.currentFilePath !== null) {
          this.onFrameRecorded?.(record, this.currentFilePath);
        }
      })
      .catch((error: unknown) => {
        const err = error instanceof Error ? error : new Error(String(error));
        if (this.fatalWriteError === null) {
          this.fatalWriteError = err;
        }
        this.safeError(`${this.logPrefix} 写入 JSONL 失败: ${err.message}`);
        this.onFatalError?.(err);
      });
  }

  closeGate(): void {
    this.writeClosed = true;
  }

  async flushAndClose(): Promise<void> {
    await this.writeChain;
    await this.closeCurrentFile();
  }

  getFatalError(): Error | null {
    return this.fatalWriteError;
  }

  getStats(): JsonlCaptureWriterStats {
    return {
      outDir: this.outDir,
      files: [...this.files],
      totalFrames: this.totalFrames,
      totalBytes: this.totalBytes,
      limitReached: this.limitReached,
      ...(this.fatalWriteError !== null ? { fatalError: this.fatalWriteError.message } : {}),
    };
  }

  private async openNextCaptureFile(): Promise<void> {
    if (this.writeClosed) {
      return;
    }
    await mkdir(this.outDir, { recursive: true });
    while (true) {
      if (this.writeClosed) {
        return;
      }
      this.fileIndex += 1;
      const fileName = `${this.filePrefix}-${this.sessionStamp}-${String(this.fileIndex).padStart(4, '0')}.jsonl`;
      const targetPath = path.join(this.outDir, fileName);
      try {
        const writer = await this.fileWriterFactory(targetPath);
        this.currentFileWriter = writer;
        this.currentFilePath = targetPath;
        this.currentFileBytes = 0;
        this.files.push(targetPath);
        this.safeInfo(`${this.logPrefix} 写入文件: ${targetPath}`);
        return;
      } catch (error: unknown) {
        if (getErrnoCode(error) === 'EEXIST') {
          continue;
        }
        throw error;
      }
    }
  }

  private async closeCurrentFile(): Promise<void> {
    const writer = this.currentFileWriter;
    if (writer === null) {
      return;
    }
    this.currentFileWriter = null;
    try {
      await writer.sync();
    } finally {
      await writer.close();
    }
  }

  private async writeLineWithRotation(buffer: Buffer): Promise<boolean> {
    if (this.writeClosed) {
      return false;
    }

    if (this.totalBytes + buffer.byteLength > this.maxTotalBytes) {
      this.limitReached = true;
      this.safeInfo(
        `${this.logPrefix} 已达到本次采集会话总量上限 (${this.maxTotalBytes} 字节)，停止采集`,
      );
      this.onLimitReached?.();
      return false;
    }

    if (
      this.currentFileWriter !== null &&
      this.currentFileBytes > 0 &&
      this.currentFileBytes + buffer.byteLength > this.maxFileBytes
    ) {
      await this.closeCurrentFile();
    }

    if (this.writeClosed) {
      return false;
    }

    if (this.currentFileWriter === null) {
      await this.openNextCaptureFile();
    }

    const writer = this.currentFileWriter;
    if (writer === null || this.writeClosed) {
      return false;
    }

    const { bytesWritten } = await writer.write(buffer);
    if (bytesWritten !== buffer.byteLength) {
      throw new Error(
        `磁盘写入不完整（短写: 期望 ${buffer.byteLength} 字节，实际写入 ${bytesWritten} 字节），已停止采集`,
      );
    }
    this.currentFileBytes += buffer.byteLength;
    return true;
  }
}
