import path from 'node:path';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import {
  QqbotProbeClient,
  formatQqbotProbeSummary,
  type CaptureFileWriterFactory,
  type CaptureFrameRecord,
  type QqbotFetchFn,
  type QqbotProbeSummary,
  type QqbotWebSocketFactory,
} from '../capture/index.js';
import {
  envVarName,
  expandHomePath,
  resolveDefaultDataDir,
  resolveSecret,
  scrubSecrets,
  type ResolvedSecret,
} from '../config/index.js';
import { STOP_SIGNALS, createStopSignalHandler } from './signals.js';

export interface QqbotProbeCommandOptions {
  readonly appId?: string;
  readonly secretFile?: string;
  readonly secretEnv?: string;
  readonly outDir?: string;
  readonly durationSeconds?: number;
  readonly listGroups?: boolean;
  readonly intents?: number;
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
  readonly fetchFn?: QqbotFetchFn;
  readonly webSocketFactory?: QqbotWebSocketFactory;
  readonly fileWriterFactory?: CaptureFileWriterFactory;
  readonly signal?: AbortSignal;
  readonly registerSignals?: boolean;
  readonly forceExit?: (code: number) => void;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onConnected?: (attempt: number) => void;
  readonly onReady?: (sessionId: string, attempt: number) => void;
  readonly onResumed?: (attempt: number) => void;
  readonly onHeartbeatSent?: (seq: number | null) => void;
  readonly onHeartbeatAck?: () => void;
  readonly onTokenRefreshed?: (expiresInSeconds: number) => void;
  readonly onFrameRecorded?: (record: CaptureFrameRecord, filePath: string) => void;
  readonly onReconnectScheduled?: (delayMs: number, attempt: number) => void;
  /**
   * @internal Test-only override for the HTTP API base URL. Never exposed via CLI flags.
   */
  readonly unsafeApiBaseUrlForTests?: string;
}

export function resolveDefaultQqbotProbeOutDir(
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
  return pathImpl.join(baseDataDir, 'qqbot-probe');
}

export async function runQqbotProbeCommand(
  options: QqbotProbeCommandOptions = {},
): Promise<number> {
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
  const clock = options.clock ?? new SystemClock();

  if (options.appId === undefined || options.appId.trim().length === 0) {
    errorOut(
      '[qqbot-probe] 缺少必填参数 --app-id <id>（例如：ir1s qqbot-probe --app-id 102000000 --secret-file ~/.config/ir1s/qqbot.secret）',
    );
    return 1;
  }
  const appId = options.appId.trim();

  if (
    options.durationSeconds !== undefined &&
    (!Number.isFinite(options.durationSeconds) || options.durationSeconds <= 0)
  ) {
    errorOut(`[qqbot-probe] 无效的 --duration "${options.durationSeconds}"，需为大于 0 的秒数`);
    return 1;
  }

  if (options.outDir !== undefined && options.outDir.trim().length === 0) {
    errorOut('[qqbot-probe] 无效的 --out 参数：输出目录不能为空');
    return 1;
  }

  let resolvedSecret: ResolvedSecret;
  try {
    resolvedSecret = await resolveSecret({
      ...(options.secretEnv !== undefined ? { envVar: options.secretEnv } : {}),
      ...(options.secretFile !== undefined ? { filePath: options.secretFile } : {}),
      cwd,
      env,
      platform,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      label: 'AppSecret',
      warn: (warning) => info(`[qqbot-probe] ${warning}`),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[qqbot-probe] ${msg}`);
    return 1;
  }

  const clientSecret = resolvedSecret.value;
  const secrets = [clientSecret, encodeURIComponent(clientSecret)];

  const outDir =
    options.outDir !== undefined
      ? path.resolve(cwd, expandHomePath(options.outDir.trim(), platform, options.homeDir))
      : resolveDefaultQqbotProbeOutDir({
          cwd,
          env,
          platform,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        });

  const forceExit =
    options.forceExit ??
    ((code: number) => {
      process.exit(code);
    });

  let client: QqbotProbeClient;
  try {
    client = new QqbotProbeClient({
      appId,
      clientSecret,
      outDir,
      ...(options.listGroups === true ? { listGroups: true } : {}),
      ...(options.intents !== undefined ? { intents: options.intents } : {}),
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
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
      ...(options.webSocketFactory !== undefined
        ? { webSocketFactory: options.webSocketFactory }
        : {}),
      ...(options.fileWriterFactory !== undefined
        ? { fileWriterFactory: options.fileWriterFactory }
        : {}),
      info,
      errorOut,
      ...(options.onConnected !== undefined ? { onConnected: options.onConnected } : {}),
      ...(options.onReady !== undefined ? { onReady: options.onReady } : {}),
      ...(options.onResumed !== undefined ? { onResumed: options.onResumed } : {}),
      ...(options.onHeartbeatSent !== undefined
        ? { onHeartbeatSent: options.onHeartbeatSent }
        : {}),
      ...(options.onHeartbeatAck !== undefined ? { onHeartbeatAck: options.onHeartbeatAck } : {}),
      ...(options.onTokenRefreshed !== undefined
        ? { onTokenRefreshed: options.onTokenRefreshed }
        : {}),
      ...(options.onFrameRecorded !== undefined
        ? { onFrameRecorded: options.onFrameRecorded }
        : {}),
      ...(options.onReconnectScheduled !== undefined
        ? { onReconnectScheduled: options.onReconnectScheduled }
        : {}),
      ...(options.unsafeApiBaseUrlForTests !== undefined
        ? { unsafeApiBaseUrlForTests: options.unsafeApiBaseUrlForTests }
        : {}),
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[qqbot-probe] 初始化失败: ${scrubSecrets(msg, secrets)}`);
    return 1;
  }

  let stopPromise: Promise<QqbotProbeSummary> | null = null;
  let stopFailed = false;
  const durationAbortController = new AbortController();

  const triggerStop = (source: string): Promise<QqbotProbeSummary> => {
    durationAbortController.abort();
    if (stopPromise === null) {
      info(`[qqbot-probe] 收到停止触发 (${source})，正在关闭连接并刷新 JSONL 文件...`);
      stopPromise = client.stop().catch((error: unknown) => {
        stopFailed = true;
        const msg = error instanceof Error ? error.message : String(error);
        errorOut(`[qqbot-probe] 停止过程出现异常: ${scrubSecrets(msg, secrets)}`);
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
      errorOut(`[qqbot-probe] 再次收到退出信号 (${signalName})，强制退出`);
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

  if (options.durationSeconds !== undefined) {
    const durationMs = Math.round(options.durationSeconds * 1000);
    void clock
      .sleep(durationMs, durationAbortController.signal)
      .then(() => {
        void triggerStop(`duration ${options.durationSeconds}s`);
      })
      .catch(() => undefined);
  }

  let summary: QqbotProbeSummary;
  let runFailed = false;
  try {
    if (options.signal?.aborted) {
      summary = await triggerStop('abort');
      info(formatQqbotProbeSummary(summary));
      return stopFailed ? 1 : 0;
    }

    const durationPart =
      options.durationSeconds !== undefined ? ` | 限时=${options.durationSeconds}s` : '';
    info(
      `[qqbot-probe] 开始探测官方 QQ Bot | 输出目录=${client.outDir} | 密钥来源=${resolvedSecret.originLabel}${durationPart} | 严格只读模式（请勿提交或分享未匿名化样本）`,
    );
    await client.start();
    summary = await client.waitForCompletion();
  } catch (error: unknown) {
    runFailed = true;
    const msg = error instanceof Error ? error.message : String(error);
    errorOut(`[qqbot-probe] 运行失败: ${scrubSecrets(msg, secrets)}`);
    summary = client.getSummary();
  } finally {
    durationAbortController.abort();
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

  info(formatQqbotProbeSummary(summary));

  if (stopFailed || runFailed || summary.fatalError !== undefined) {
    return 1;
  }
  return 0;
}
