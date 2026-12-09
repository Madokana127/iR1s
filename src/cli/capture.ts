import path from 'node:path';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import {
  WsCaptureClient,
  validateWsUrl,
  type CaptureFileWriterFactory,
  type CaptureFrameRecord,
  type CaptureSummary,
  type CaptureTokenMode,
  type CaptureWebSocketFactory,
} from '../capture/index.js';
import {
  envVarName,
  expandHomePath,
  resolveDefaultDataDir,
  resolveOptionalSecret,
  scrubSecrets,
  type ResolvedSecret,
} from '../config/index.js';
import { STOP_SIGNALS, createStopSignalHandler } from './signals.js';

export interface CaptureCommandOptions {
  readonly wsUrl?: string;
  readonly tokenEnv?: string;
  readonly tokenFile?: string;
  readonly tokenMode?: string;
  readonly tokenQueryParam?: string;
  readonly outDir?: string;
  readonly maxBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxFrameBytes?: number;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
  readonly backoffFactor?: number;
  readonly jitterRatio?: number;
  readonly stableConnectionMs?: number;
  readonly authHintThreshold?: number;
  readonly stopTimeoutMs?: number;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly clock?: SimClock;
  readonly random?: () => number;
  readonly webSocketFactory?: CaptureWebSocketFactory;
  readonly fileWriterFactory?: CaptureFileWriterFactory;
  readonly signal?: AbortSignal;
  readonly registerSignals?: boolean;
  readonly forceExit?: (code: number) => void;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onConnected?: (attempt: number) => void;
  readonly onFrameRecorded?: (record: CaptureFrameRecord, filePath: string) => void;
  readonly onReconnectScheduled?: (delayMs: number, attempt: number) => void;
}

export function resolveDefaultCaptureOutDir(
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    homeDir?: string;
  } = {},
): string {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;

  const envDataDir = env[envVarName('DATA_DIR')]?.trim();
  const baseDataDir =
    envDataDir && envDataDir.length > 0
      ? pathImpl.resolve(cwd, expandHomePath(envDataDir, platform, options.homeDir))
      : resolveDefaultDataDir({
          platform,
          env,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        });
  return pathImpl.join(baseDataDir, 'capture');
}

export async function runCaptureCommand(options: CaptureCommandOptions = {}): Promise<number> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;

  if (options.wsUrl === undefined || options.wsUrl.trim().length === 0) {
    errorOut('[capture] 缺少必填参数 --ws <url>（例如：ir1s capture --ws ws://127.0.0.1:3001）');
    return 1;
  }

  const rawWsUrl = options.wsUrl.trim();
  try {
    validateWsUrl(rawWsUrl);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[capture] ${msg}`);
    return 1;
  }

  let resolvedSecret: ResolvedSecret | undefined;
  try {
    resolvedSecret = await resolveOptionalSecret({
      ...(options.tokenEnv !== undefined ? { envVar: options.tokenEnv } : {}),
      ...(options.tokenFile !== undefined ? { filePath: options.tokenFile } : {}),
      cwd,
      env,
      platform,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      label: '鉴权令牌',
      warn: (warning) => info(`[capture] ${warning}`),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[capture] ${msg}`);
    return 1;
  }
  const token = resolvedSecret?.value;

  const rawMode = options.tokenMode?.trim() ?? 'header';
  if (rawMode !== 'header' && rawMode !== 'query' && rawMode !== 'both') {
    errorOut(`[capture] 无效的 --token-mode "${rawMode}"，可选值：header | query | both`);
    return 1;
  }
  const tokenMode: CaptureTokenMode = rawMode;

  const tokenQueryParam = options.tokenQueryParam?.trim() || 'access_token';
  if (options.tokenQueryParam !== undefined && options.tokenQueryParam.trim().length === 0) {
    errorOut('[capture] 无效的 --token-query：参数名不能为空');
    return 1;
  }

  if (
    options.maxBytes !== undefined &&
    (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)
  ) {
    errorOut(`[capture] 无效的 --max-bytes "${options.maxBytes}"，需为正整数`);
    return 1;
  }

  if (
    options.maxTotalBytes !== undefined &&
    (!Number.isSafeInteger(options.maxTotalBytes) || options.maxTotalBytes < 1)
  ) {
    errorOut(`[capture] 无效的 --max-total-bytes "${options.maxTotalBytes}"，需为正整数`);
    return 1;
  }

  if (
    options.maxFrameBytes !== undefined &&
    (!Number.isSafeInteger(options.maxFrameBytes) || options.maxFrameBytes < 1)
  ) {
    errorOut(`[capture] 无效的 --max-frame-bytes "${options.maxFrameBytes}"，需为正整数`);
    return 1;
  }

  if (options.outDir !== undefined && options.outDir.trim().length === 0) {
    errorOut('[capture] 无效的 --out 参数：输出目录不能为空');
    return 1;
  }

  const outDir =
    options.outDir !== undefined
      ? path.resolve(cwd, expandHomePath(options.outDir.trim(), platform, options.homeDir))
      : resolveDefaultCaptureOutDir({
          cwd,
          env,
          platform,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        });

  const clock: SimClock = options.clock ?? new SystemClock();
  const secrets = token !== undefined ? [token, encodeURIComponent(token)] : [];
  const forceExit =
    options.forceExit ??
    ((code: number) => {
      process.exit(code);
    });

  const client = new WsCaptureClient({
    wsUrl: rawWsUrl,
    outDir,
    tokenMode,
    tokenQueryParam,
    ...(token !== undefined ? { token } : {}),
    ...(options.maxBytes !== undefined ? { maxFileBytes: options.maxBytes } : {}),
    ...(options.maxTotalBytes !== undefined ? { maxTotalBytes: options.maxTotalBytes } : {}),
    ...(options.maxFrameBytes !== undefined ? { maxFrameBytes: options.maxFrameBytes } : {}),
    ...(options.initialReconnectDelayMs !== undefined
      ? { initialReconnectDelayMs: options.initialReconnectDelayMs }
      : {}),
    ...(options.maxReconnectDelayMs !== undefined
      ? { maxReconnectDelayMs: options.maxReconnectDelayMs }
      : {}),
    ...(options.backoffFactor !== undefined ? { backoffFactor: options.backoffFactor } : {}),
    ...(options.jitterRatio !== undefined ? { jitterRatio: options.jitterRatio } : {}),
    ...(options.stableConnectionMs !== undefined
      ? { stableConnectionMs: options.stableConnectionMs }
      : {}),
    ...(options.authHintThreshold !== undefined
      ? { authHintThreshold: options.authHintThreshold }
      : {}),
    ...(options.stopTimeoutMs !== undefined ? { stopTimeoutMs: options.stopTimeoutMs } : {}),
    clock,
    ...(options.random !== undefined ? { random: options.random } : {}),
    ...(options.webSocketFactory !== undefined
      ? { webSocketFactory: options.webSocketFactory }
      : {}),
    ...(options.fileWriterFactory !== undefined
      ? { fileWriterFactory: options.fileWriterFactory }
      : {}),
    info,
    errorOut,
    ...(options.onConnected !== undefined ? { onConnected: options.onConnected } : {}),
    ...(options.onFrameRecorded !== undefined ? { onFrameRecorded: options.onFrameRecorded } : {}),
    ...(options.onReconnectScheduled !== undefined
      ? { onReconnectScheduled: options.onReconnectScheduled }
      : {}),
  });

  let stopPromise: Promise<CaptureSummary> | null = null;
  let stopFailed = false;

  const triggerStop = (source: string): Promise<CaptureSummary> => {
    if (stopPromise === null) {
      info(`[capture] 收到退出信号 (${source})，正在关闭连接并刷新 JSONL 文件...`);
      stopPromise = client.stop().catch((error: unknown) => {
        stopFailed = true;
        const msg = error instanceof Error ? error.message : String(error);
        errorOut(`[capture] 停止过程出现异常: ${scrubSecrets(msg, secrets)}`);
        return client.getSummary();
      });
    }
    return stopPromise;
  };

  const handleOsSignal = createStopSignalHandler({
    clock,
    isStopping: () => stopPromise !== null,
    onFirstSignal: (signalName) => {
      void triggerStop(signalName);
    },
    onForceExitSignal: (signalName) => {
      errorOut(`[capture] 再次收到退出信号 (${signalName})，强制退出`);
    },
    forceExit,
  });

  const signalHandlers = new Map<string, () => void>();
  const registerSignals = options.registerSignals ?? true;
  if (registerSignals) {
    for (const sig of STOP_SIGNALS) {
      const handler = (): void => {
        handleOsSignal(sig);
      };
      try {
        process.on(sig, handler);
        signalHandlers.set(sig, handler);
      } catch {
        // Ignore signals unsupported on current platform.
      }
    }
  }

  const onExternalAbort = (): void => {
    void triggerStop('abort');
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  let summary: CaptureSummary;
  try {
    if (options.signal?.aborted) {
      summary = await triggerStop('abort');
      return stopFailed ? 1 : 0;
    }

    const authSummary =
      resolvedSecret !== undefined ? `${resolvedSecret.originLabel} (${tokenMode})` : '无';
    info(
      `[capture] 开始抓取 | 目标=${client.displayUrl} | 输出目录=${client.outDir} | 鉴权=${authSummary} | 严格只读模式（请勿提交或分享未匿名化样本）`,
    );
    await client.start();
    summary = await client.waitForCompletion();
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[capture] 运行失败: ${scrubSecrets(msg, secrets)}`);
    return 1;
  } finally {
    if (registerSignals) {
      for (const [sig, handler] of signalHandlers.entries()) {
        try {
          process.off(sig, handler);
        } catch {
          // Ignore signals unsupported on current platform.
        }
      }
    }
    options.signal?.removeEventListener('abort', onExternalAbort);
    if (stopPromise === null) {
      await client.stop().catch(() => undefined);
    }
  }

  if (stopFailed) {
    return 1;
  }

  info(
    `[capture] 已安全退出 | 共记录 ${summary.totalFrames} 帧 (${summary.totalBytes} 字节) | 文件数=${summary.files.length} | 重连次数=${summary.reconnectCount}`,
  );
  return 0;
}
