import {
  QqbotFatalCredentialError,
  QqbotFatalGatewayError,
  QqbotFatalSecurityError,
  formatQqbotIntentsSummary,
} from '../adapters/qqbot/index.js';
import {
  SimAdapter,
  SystemClock,
  type SimClock,
  type SimOutputWriter,
} from '../adapters/sim/index.js';
import {
  APP_SLUG,
  ENV_PREFIX,
  SecretResolveError,
  loadConfig,
  redactGroupIdForLog,
  resolveSecret,
  scrubSecrets,
  type AppConfig,
} from '../config/index.js';
import type { PlatformAdapter } from '../core/adapter.js';
import type { Platform } from '../core/events.js';
import type { GateRandomSource } from '../core/gate.js';
import { PersonaLoadError, type Persona } from '../core/persona.js';
import type { ResponderTurnRecord } from '../core/responder.js';
import type { SessionLogEntry } from '../core/session.js';
import { sanitizeExtensionOutputText } from '../extensions/index.js';
import { collectProviderSecrets, type LlmClient } from '../llm/index.js';
import {
  BotRuntime,
  redactErrorTextForLog,
  type QqbotRuntimeTestOptions,
} from '../runtime/index.js';
import { DataDirLockError, type Store } from '../store/index.js';
import { STOP_SIGNALS, createStopSignalHandler } from './signals.js';

export type SupportedRunAdapter = 'sim' | 'qqbot';

function describeQqbotSecretOrigin(
  config: AppConfig,
  qqbotTestOptions?: QqbotRuntimeTestOptions,
): string {
  if (qqbotTestOptions?.clientSecretForTests !== undefined) {
    return 'test-override';
  }
  if (config.qqbot.secretEnv !== undefined) {
    return `环境变量 ${config.qqbot.secretEnv}`;
  }
  if (config.qqbot.secretFile !== undefined) {
    return `文件 ${config.qqbot.secretFile}`;
  }
  return '(未配置)';
}

export interface RunCommandOptions {
  configPath?: string;
  botDir?: string;
  config?: AppConfig;
  adapterKind?: string;
  adapter?: PlatformAdapter;
  groupId?: string;
  verbose?: boolean;
  showContent?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  clock?: SimClock;
  random?: GateRandomSource;
  store?: Store;
  llmClient?: LlmClient;
  persona?: Persona;
  input?: NodeJS.ReadableStream | null;
  output?: SimOutputWriter;
  info?: (line: string) => void;
  errorOut?: (line: string) => void;
  signal?: AbortSignal;
  registerSignals?: boolean;
  forceExit?: (code: number) => void;
  onSessionLog?: (entry: SessionLogEntry) => void;
  onResponderLog?: (entry: ResponderTurnRecord) => void;
  onAdminReplySettled?: (event: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly status: 'confirmed' | 'rejected' | 'unknown' | 'skipped';
    readonly persisted: boolean;
  }) => void;
  /** @internal Test-only overrides for QqbotAdapter wiring in automated offline tests. */
  qqbotTestOptions?: QqbotRuntimeTestOptions;
}

const KNOWN_STARTUP_ERROR_HINT_PATTERN =
  /(?:请检查\s*(?:AppID|AppSecret|网络|配置|权限)|getAppAccessToken|数据目录|dataDir|groups\.allowlist|qqbot\.appId|qqbot\.enabled|qqbot\.allowAllGroups|secretEnv|secretFile|AppSecret)/;

function formatRunErrorForLog(
  error: unknown,
  secrets: readonly string[],
  showContent: boolean,
): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const scrubbed = scrubSecrets(rawMessage, secrets);
  const sanitized =
    error instanceof DataDirLockError ? sanitizeExtensionOutputText(scrubbed, 400) : scrubbed;
  if (showContent) {
    return sanitized;
  }
  const isKnownStartupHint =
    error instanceof QqbotFatalCredentialError ||
    error instanceof QqbotFatalGatewayError ||
    error instanceof QqbotFatalSecurityError ||
    error instanceof SecretResolveError ||
    error instanceof DataDirLockError ||
    error instanceof PersonaLoadError ||
    KNOWN_STARTUP_ERROR_HINT_PATTERN.test(sanitized);
  return redactErrorTextForLog(sanitized, false, isKnownStartupHint ? 512 : 64);
}

export async function runBotCommand(options: RunCommandOptions = {}): Promise<number> {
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

  if (
    options.adapter === undefined &&
    options.adapterKind !== undefined &&
    options.adapterKind !== 'sim' &&
    options.adapterKind !== 'qqbot'
  ) {
    errorOut(`[run] 当前仅支持 sim 或 qqbot 适配器，不支持 "${options.adapterKind}"`);
    return 1;
  }

  if (options.groupId !== undefined && options.groupId.trim().length === 0) {
    errorOut('[run] 无效的 --group 参数：群号不能为空');
    return 1;
  }

  if (options.botDir !== undefined && options.configPath !== undefined) {
    errorOut('[run] --bot 与 --config (-c) 不能同时指定');
    return 1;
  }

  let config: AppConfig;
  let loadedConfigPath: string | null = null;
  let loadedBotDir: string | null = null;
  try {
    if (options.config !== undefined) {
      config = options.config;
    } else {
      const loaded = loadConfig({
        ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
        ...(options.botDir !== undefined ? { botDir: options.botDir } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
        ...(options.platform !== undefined ? { platform: options.platform } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      });
      config = loaded.config;
      loadedConfigPath = loaded.configPath;
      loadedBotDir = loaded.botDir ?? null;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    errorOut(`[run] 配置加载失败: ${message}`);
    return 1;
  }

  const effectiveAdapterKind: string =
    options.adapter !== undefined
      ? options.adapter.platform
      : (options.adapterKind ?? config.adapter ?? 'sim');

  if (
    options.adapter === undefined &&
    effectiveAdapterKind !== 'sim' &&
    effectiveAdapterKind !== 'qqbot'
  ) {
    errorOut(`[run] 当前仅支持 sim 或 qqbot 适配器，不支持 "${effectiveAdapterKind}"`);
    return 1;
  }

  const qqbotAllowAllGroups = effectiveAdapterKind === 'qqbot' && config.qqbot.allowAllGroups;
  if (config.groups.allowlist.length === 0 && !qqbotAllowAllGroups) {
    if (effectiveAdapterKind === 'qqbot') {
      errorOut(
        [
          '[run] 群白名单 groups.allowlist 为空（默认拒绝所有群），已拒绝启动。',
          '官方 QQ Bot 白名单必须填写 group_openid（不是数字 QQ 群号），可在测试群中用以下命令只读获取：',
          `  ${APP_SLUG} qqbot-probe --app-id <AppID> --secret-file <密钥文件> --list-groups`,
          '然后在配置中填写：',
          '  groups:',
          '    allowlist:',
          '      - "<group_openid>"',
        ].join('\n'),
      );
    } else {
      errorOut(
        [
          '[run] 群白名单 groups.allowlist 为空（默认拒绝所有群），已拒绝启动。',
          '请在配置文件中添加允许参与的群号，例如：',
          '  groups:',
          '    allowlist:',
          '      - "123456789"',
          `或设置环境变量 ${ENV_PREFIX}GROUPS_ALLOWLIST=123456789；本地模拟调试可使用 sim --llm --group <群号>。`,
        ].join('\n'),
      );
    }
    return 1;
  }

  const envForSecrets = options.env ?? process.env;
  const qqbotEnvSecret =
    config.qqbot.secretEnv !== undefined ? envForSecrets[config.qqbot.secretEnv] : undefined;
  let qqbotFileSecret: string | undefined;
  if (
    options.qqbotTestOptions?.clientSecretForTests === undefined &&
    config.qqbot.secretFile !== undefined
  ) {
    try {
      const resolved = await resolveSecret({
        filePath: config.qqbot.secretFile,
        ...(loadedBotDir !== null
          ? { cwd: loadedBotDir }
          : options.cwd !== undefined
            ? { cwd: options.cwd }
            : {}),
        env: envForSecrets,
        ...(options.platform !== undefined ? { platform: options.platform } : {}),
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        label: 'QQ Bot AppSecret',
      });
      qqbotFileSecret = resolved.value;
    } catch {
      // Leave missing/invalid secretFile reporting to QqbotAdapter.start().
    }
  }
  const secrets = [
    ...config.llm.providers.flatMap((provider) =>
      collectProviderSecrets(provider.apiKey, provider.headers),
    ),
    ...(typeof qqbotEnvSecret === 'string' && qqbotEnvSecret.length > 0 ? [qqbotEnvSecret] : []),
    ...(typeof qqbotFileSecret === 'string' && qqbotFileSecret.length > 0 ? [qqbotFileSecret] : []),
    ...(options.qqbotTestOptions?.clientSecretForTests !== undefined
      ? [options.qqbotTestOptions.clientSecretForTests]
      : []),
  ];

  const groupId = options.groupId !== undefined ? options.groupId.trim() : 'sim-group-1';
  if (options.adapter === undefined && effectiveAdapterKind === 'sim') {
    if (!config.groups.allowlist.includes(groupId)) {
      errorOut(
        [
          `[run] 当前运行群 "${groupId}" 不在白名单 groups.allowlist (${config.groups.allowlist.join(', ')}) 中，已拒绝启动。`,
          `请使用 --group <群号> 指定白名单内的群（例如：--group ${config.groups.allowlist[0]}），`,
          `或将 "${groupId}" 添加到配置的 groups.allowlist；单次模拟调试可使用 sim --llm --group ${groupId}。`,
        ].join('\n'),
      );
      return 1;
    }
  } else if (options.adapter === undefined && effectiveAdapterKind === 'qqbot') {
    if (options.groupId !== undefined) {
      errorOut(
        qqbotAllowAllGroups
          ? '[run] --group 参数仅适用于 sim 适配器；qqbot 已开启 allowAllGroups=true，将动态接纳网关已见有效群'
          : '[run] --group 参数仅适用于 sim 适配器；qqbot 适配器请通过 groups.allowlist 配置允许的 group_openid',
      );
      return 1;
    }
    if (!config.qqbot.enabled) {
      errorOut(
        '[run] 使用 qqbot 适配器时必须在配置中显式设置 qqbot.enabled: true（或 IR1S_QQBOT_ENABLED=true）',
      );
      return 1;
    }
    if (config.qqbot.appId.trim().length === 0) {
      errorOut('[run] 启动 qqbot 适配器失败：缺少 qqbot.appId');
      return 1;
    }
    if (
      options.qqbotTestOptions?.clientSecretForTests === undefined &&
      config.qqbot.secretEnv === undefined &&
      config.qqbot.secretFile === undefined
    ) {
      errorOut('[run] 启动 qqbot 适配器失败：必须配置 qqbot.secretEnv 或 qqbot.secretFile');
      return 1;
    }
  }

  const verbose = options.verbose ?? false;
  const showContent = options.showContent ?? false;
  const effectiveShowContent = showContent && verbose;
  const clock: SimClock = options.clock ?? new SystemClock();
  const forceExit =
    options.forceExit ??
    ((code: number) => {
      process.exit(code);
    });

  let runtime: BotRuntime;
  let fatalAdapterFailure = false;
  let triggerStopRef: ((source: string) => Promise<void>) | null = null;
  const configReloadSource =
    options.config === undefined && (loadedConfigPath !== null || loadedBotDir !== null)
      ? {
          ...(options.botDir !== undefined
            ? { botDir: options.botDir }
            : loadedBotDir !== null
              ? { botDir: loadedBotDir }
              : {}),
          ...(loadedBotDir === null
            ? options.configPath !== undefined
              ? { configPath: options.configPath }
              : loadedConfigPath !== null
                ? { configPath: loadedConfigPath }
                : {}
            : {}),
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options.env !== undefined ? { env: options.env } : {}),
          ...(options.platform !== undefined ? { platform: options.platform } : {}),
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        }
      : undefined;
  try {
    runtime = await BotRuntime.create({
      config,
      ...(configReloadSource !== undefined ? { configReloadSource } : {}),
      ...(options.adapter === undefined &&
      (effectiveAdapterKind === 'sim' || effectiveAdapterKind === 'qqbot')
        ? { adapterKind: effectiveAdapterKind }
        : {}),
      verbose,
      showContent,
      simGroupId: groupId,
      showInboundSequence: true,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(loadedBotDir !== null ? { botDir: loadedBotDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.adapter !== undefined ? { adapter: options.adapter } : {}),
      ...(options.input !== undefined ? { simInput: options.input } : {}),
      ...(options.output !== undefined ? { simOutput: options.output } : {}),
      clock,
      ...(options.random !== undefined ? { random: options.random } : {}),
      ...(options.store !== undefined ? { store: options.store } : {}),
      ...(options.llmClient !== undefined ? { llmClient: options.llmClient } : {}),
      ...(options.persona !== undefined ? { persona: options.persona } : {}),
      ...(options.onSessionLog !== undefined ? { onSessionLog: options.onSessionLog } : {}),
      ...(options.onResponderLog !== undefined ? { onResponderLog: options.onResponderLog } : {}),
      ...(options.onAdminReplySettled !== undefined
        ? { onAdminReplySettled: options.onAdminReplySettled }
        : {}),
      ...(options.qqbotTestOptions !== undefined
        ? { qqbotTestOptions: options.qqbotTestOptions }
        : {}),
      onAdapterFatalError: (err) => {
        fatalAdapterFailure = true;
        errorOut(
          `[run] 适配器发生不可恢复错误: ${formatRunErrorForLog(err, secrets, effectiveShowContent)}`,
        );
        void triggerStopRef?.('adapter_fatal_error');
      },
      logWriter: info,
    });
  } catch (error: unknown) {
    errorOut(`[run] 启动失败: ${formatRunErrorForLog(error, secrets, showContent)}`);
    return 1;
  }

  let stopped = false;
  let stopFailed = false;
  let stopPromise: Promise<void> | null = null;
  let resolveSignalWait: (() => void) | null = null;

  const triggerStop = (source: string): Promise<void> => {
    if (stopPromise === null) {
      stopped = true;
      info(`[run] 收到退出信号 (${source})，正在优雅停止并保存状态...`);
      stopPromise = runtime
        .stop()
        .catch((error: unknown) => {
          stopFailed = true;
          errorOut(
            `[run] 停止过程中出现异常: ${formatRunErrorForLog(error, secrets, effectiveShowContent)}`,
          );
        })
        .finally(() => {
          resolveSignalWait?.();
        });
    }
    return stopPromise;
  };

  triggerStopRef = triggerStop;

  const handleOsSignal = createStopSignalHandler({
    clock,
    isStopping: () => stopPromise !== null,
    onFirstSignal: (signalName) => {
      void triggerStop(signalName);
    },
    onForceExitSignal: (signalName) => {
      errorOut(`[run] 再次收到退出信号 (${signalName})，强制退出`);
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

  try {
    if (options.signal?.aborted) {
      await triggerStop('abort');
      return stopFailed ? 1 : 0;
    }

    const activeGroups = runtime.getAllowedGroups();
    const allowlistSummary = qqbotAllowAllGroups
      ? '全群动态接入(allowAllGroups=true, 仅网关已见有效群)'
      : activeGroups.length > 0
        ? activeGroups
            .map((groupEntry) =>
              redactGroupIdForLog(runtime.adapter.platform, groupEntry, effectiveShowContent),
            )
            .join(', ')
        : '(空)';
    const botSuffix = loadedBotDir !== null ? ` | bot目录=${loadedBotDir}` : '';
    const groupPart =
      runtime.adapter.platform === 'sim'
        ? ` | 群=${groupId}`
        : qqbotAllowAllGroups
          ? ' | 群范围=全群动态接入(allowAllGroups=true)'
          : ` | 白名单群数=${activeGroups.length}`;
    info(
      `[run] 正在启动运行时 | 适配器=${runtime.adapter.platform}${groupPart}${runtime.adapter.platform === 'qqbot' ? ` | appId=${config.qqbot.appId}` : ''}...`,
    );
    if (verbose || config.logging.level === 'debug') {
      if (showContent) {
        info('================================================================');
        info(
          `[run] ⚠️⚠️ 【高风险隐私警告】已开启 --verbose --show-content：终端与日志将输出完整群聊正文、昵称、消息 ID 与完整 group_openid/userId（readAllMessages=${config.qqbot.readAllMessages}）！`,
        );
        info(
          '[run] 严禁将本次完整日志粘贴、截图或提交到公开渠道；排查结束后请关闭 --show-content 并清理日志。',
        );
        info('================================================================');
      } else {
        info(
          `[run] ⚠️  【隐私提醒】已开启详细日志（${verbose ? '--verbose' : 'logging.level=debug'}）：默认仅显示门控决定、候选回复与脱敏入站摘要（openid/group_openid/msg_id 仅保留前后各 4 位，昵称仅显示前 2 字，正文截断至 20 字；如需完整正文需另加 --show-content），切勿公开分享日志。`,
        );
      }
    }

    await runtime.start();

    if (runtime.adapter.platform === 'qqbot') {
      const secretSourceLabel = describeQqbotSecretOrigin(config, options.qqbotTestOptions);
      const intentsSummary = formatQqbotIntentsSummary(config.qqbot.intents);
      if (config.qqbot.allowSend) {
        info('================================================================');
        info(
          `[run][qqbot] ⚠️  【警告：可发送模式已开启】allowSend=true | sendMode=${config.qqbot.sendMode} | maxPassiveRepliesPerMsg=${config.qqbot.maxPassiveRepliesPerMsg}`,
        );
        info(
          qqbotAllowAllGroups
            ? '[run][qqbot] 将向网关已见且有效的群发送消息（qqbot.allowAllGroups=true）；请确认首次真实验证发送已逐项同意，且已完成模型备案与内容过滤合规要求！'
            : '[run][qqbot] 将向白名单群发送消息；请确认首次真实验证发送已逐项同意，且已完成模型备案与内容过滤合规要求！',
        );
        info('================================================================');
      } else {
        info(
          '[run][qqbot] 运行模式=【只读】(allowSend=false，默认关闭发送，零发送/上传请求；配合 --verbose 可观察“想说什么但没发”)',
        );
      }
      info(
        qqbotAllowAllGroups
          ? `[run][qqbot] 参数摘要 | appId=${config.qqbot.appId} | AppSecret来源=${secretSourceLabel} | 群接入=全群动态接入(allowAllGroups=true) | 订阅intents=${intentsSummary} | readAllMessages=${config.qqbot.readAllMessages} | sandbox=${config.qqbot.sandbox}`
          : `[run][qqbot] 参数摘要 | appId=${config.qqbot.appId} | AppSecret来源=${secretSourceLabel} | 白名单(group_openid)=[${allowlistSummary}] | 订阅intents=${intentsSummary} | readAllMessages=${config.qqbot.readAllMessages} | sandbox=${config.qqbot.sandbox}`,
      );
      if (
        !qqbotAllowAllGroups &&
        activeGroups.some((groupEntry) => /^\d{5,15}$/.test(groupEntry))
      ) {
        info(
          `[run][qqbot] ⚠️  警告: groups.allowlist 含纯数字 ID，疑似数字 QQ 群号；官方 QQ Bot 白名单必须填写 group_openid（可用 ${APP_SLUG} qqbot-probe --app-id ${config.qqbot.appId || '<AppID>'} --secret-file <密钥文件> --list-groups 获取）`,
        );
      }
    }
    const verboseSummary = verbose
      ? ` | verbose=开启(${showContent ? '含完整正文/openid ⚠️' : '已脱敏'})`
      : '';
    info(
      qqbotAllowAllGroups
        ? `[run] 已启动运行时 | 适配器=${runtime.adapter.platform}${groupPart} | 群策略: ${allowlistSummary} | 人设=${runtime.persona.name} | 模型=${runtime.llmClient.model}${botSuffix} | 配置=${loadedConfigPath ?? '传入/环境变量'}${verboseSummary}`
        : `[run] 已启动运行时 | 适配器=${runtime.adapter.platform}${groupPart} | 当前生效白名单: ${allowlistSummary} | 人设=${runtime.persona.name} | 模型=${runtime.llmClient.model}${botSuffix} | 配置=${loadedConfigPath ?? '传入/环境变量'}${verboseSummary}`,
    );
    info(`[run] 模型槽位 | ${runtime.getLlmSlotsBrief()}`);

    if (!stopped) {
      if (runtime.adapter instanceof SimAdapter) {
        await runtime.adapter.waitForInputClose();
        if (!stopped) {
          await runtime.waitForSessionsIdle();
        }
      } else {
        await new Promise<void>((resolve) => {
          resolveSignalWait = resolve;
          if (stopped) {
            resolve();
          }
        });
      }
    }
  } catch (error: unknown) {
    if (!stopped) {
      errorOut(`[run] 运行异常: ${formatRunErrorForLog(error, secrets, effectiveShowContent)}`);
      return 1;
    }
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
    await (stopPromise ??
      runtime.stop().catch((error: unknown) => {
        stopFailed = true;
        errorOut(
          `[run] 停止过程中出现异常: ${formatRunErrorForLog(error, secrets, effectiveShowContent)}`,
        );
      }));
  }

  if (stopFailed || fatalAdapterFailure) {
    return 1;
  }
  info('[run] 已安全退出');
  return 0;
}
