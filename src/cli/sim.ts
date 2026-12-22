import type { PlatformAdapter } from '../core/adapter.js';
import { loadConfig, scrubSecrets, type AppConfig } from '../config/index.js';
import {
  extractPlainText,
  formatSenderDisplayName,
  type ChatMessage,
  type Segment,
} from '../core/events.js';
import type { GateRandomSource } from '../core/gate.js';
import type { Persona } from '../core/persona.js';
import type { ResponderTurnRecord } from '../core/responder.js';
import type { SessionLogEntry } from '../core/session.js';
import { collectProviderSecrets, type LlmClient } from '../llm/index.js';
import { BotRuntime } from '../runtime/index.js';
import { SqliteStore, type Store } from '../store/index.js';
import {
  SimAdapter,
  SystemClock,
  type SimClock,
  type SimOutputWriter,
} from '../adapters/sim/index.js';
import { STOP_SIGNALS, createStopSignalHandler } from './signals.js';

export const MAX_CLI_BOT_NAME_CODEPOINTS = 32;

/* eslint-disable no-control-regex */
const BOT_NAME_LINE_BREAKS = /[\r\n\u000B\u000C\u0085\u2028\u2029]+/g;
/* eslint-enable no-control-regex */
const BOT_NAME_CONTROL_CHARS = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

export function normalizeCliBotName(
  raw: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  const clean = raw
    .toWellFormed()
    .replace(BOT_NAME_LINE_BREAKS, ' ')
    .replace(BOT_NAME_CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length === 0) {
    return { ok: false, error: '无效的 --bot-name 参数：显示名不能为空' };
  }
  if (Array.from(clean).length > MAX_CLI_BOT_NAME_CODEPOINTS) {
    return {
      ok: false,
      error: `无效的 --bot-name 参数：显示名长度不能超过 ${MAX_CLI_BOT_NAME_CODEPOINTS} 个字符`,
    };
  }
  return { ok: true, value: clean };
}

export interface SimDemoOptions {
  scriptPath?: string;
  intervalMs?: number;
  groupId?: string;
  botName?: string;
  replyDelayMs?: number;
  clock?: SimClock;
  input?: NodeJS.ReadableStream | null;
  output?: SimOutputWriter;
  info?: (line: string) => void;
  errorOut?: (line: string) => void;
}

function buildDemoReplySegments(message: ChatMessage): Segment[] {
  const imageCount = message.segments.filter((seg) => seg.type === 'image').length;
  const stickerCount = message.segments.filter((seg) => seg.type === 'sticker').length;
  const text = extractPlainText(message.segments);
  const displayName = formatSenderDisplayName(message.sender);

  const parts: string[] = [`收到 ${displayName} 的消息`];
  if (imageCount > 0) {
    parts.push(`含 ${imageCount} 张图片`);
  }
  if (stickerCount > 0) {
    parts.push(`含 ${stickerCount} 个表情包`);
  }
  if (text.length > 0) {
    parts.push(`内容：「${text}」`);
  }

  return [
    { type: 'at', userId: message.sender.userId, name: displayName },
    { type: 'text', text: parts.join('，') },
  ];
}

export interface AttachDemoBotOptions {
  clock?: SimClock;
  replyDelayMs?: number;
  signal?: AbortSignal;
  store?: Pick<Store, 'insertMessage' | 'recallMessage' | 'updateMessage' | 'getMessage'>;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function attachDemoBot(
  adapter: PlatformAdapter,
  options: AttachDemoBotOptions = {},
): () => void {
  const clock = options.clock ?? new SystemClock();
  const replyDelayMs = options.replyDelayMs ?? 150;
  const botController = new AbortController();
  const ownedStore =
    options.store === undefined ? new SqliteStore({ path: ':memory:' }) : undefined;
  const store = options.store ?? ownedStore!;
  let disposed = false;

  const unsubscribe = adapter.onEvent(async (event) => {
    if (disposed || botController.signal.aborted || options.signal?.aborted) {
      return;
    }

    if (event.type === 'message.recalled') {
      await store.recallMessage({
        platform: event.platform,
        groupId: event.groupId,
        messageId: event.messageId,
        ...(event.operatorId !== undefined ? { operatorId: event.operatorId } : {}),
        recalledAt: event.timestamp,
      });
      return;
    }

    if (event.type === 'message.updated') {
      await store.updateMessage({
        platform: event.platform,
        groupId: event.groupId,
        messageId: event.messageId,
        segments: event.segments,
        revision: event.revision,
        timestamp: event.timestamp,
      });
      return;
    }

    if (event.type !== 'message.created') {
      return;
    }

    const message = event.message;
    const { inserted } = await store.insertMessage(message);

    if (
      !inserted ||
      message.isHistoryBackfill === true ||
      message.isSelf ||
      message.sender.userId === adapter.selfUserId ||
      disposed ||
      botController.signal.aborted ||
      options.signal?.aborted
    ) {
      return;
    }

    const activeSignals: AbortSignal[] = [botController.signal];
    if (options.signal !== undefined) {
      activeSignals.push(options.signal);
    }
    if (adapter instanceof SimAdapter && adapter.lifecycleSignal !== undefined) {
      activeSignals.push(adapter.lifecycleSignal);
    }
    const activeSignal =
      activeSignals.length === 1 ? botController.signal : AbortSignal.any(activeSignals);

    if (replyDelayMs > 0) {
      try {
        await clock.sleep(replyDelayMs, activeSignal);
      } catch (error: unknown) {
        if (activeSignal.aborted || isAbortError(error)) {
          return;
        }
        throw error;
      }
    }

    if (disposed || activeSignal.aborted) {
      return;
    }

    const current = await store.getMessage({
      platform: message.platform,
      groupId: message.groupId,
      messageId: message.messageId,
    });
    if (current?.recalled) {
      return;
    }

    await adapter.sendGroupMessage(message.groupId, {
      replyTo: message.messageId,
      segments: buildDemoReplySegments(current ?? message),
    });
  });

  return () => {
    disposed = true;
    botController.abort();
    unsubscribe();
    if (ownedStore !== undefined) {
      void ownedStore.close();
    }
  };
}

export async function runSimDemo(options: SimDemoOptions = {}): Promise<number> {
  const clock = options.clock ?? new SystemClock();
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
  if (options.groupId !== undefined && options.groupId.trim().length === 0) {
    errorOut('[sim] 无效的 --group 参数：群号不能为空');
    return 1;
  }
  let normalizedDemoBotName: string | undefined;
  if (options.botName !== undefined) {
    const check = normalizeCliBotName(options.botName);
    if (!check.ok) {
      errorOut(`[sim] ${check.error}`);
      return 1;
    }
    normalizedDemoBotName = check.value;
  }
  const groupId = options.groupId !== undefined ? options.groupId.trim() : 'sim-group-1';
  const intervalMs = options.intervalMs ?? 500;
  const isScriptMode = options.scriptPath !== undefined;

  const adapter = new SimAdapter({
    groupId,
    ...(normalizedDemoBotName !== undefined ? { botNickname: normalizedDemoBotName } : {}),
    clock,
    enableStdin: !isScriptMode,
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.output !== undefined ? { output: options.output } : {}),
    ...(options.scriptPath !== undefined ? { scriptPath: options.scriptPath } : {}),
    defaultIntervalMs: intervalMs,
  });

  const unsubscribe = attachDemoBot(adapter, {
    clock,
    ...(options.replyDelayMs !== undefined ? { replyDelayMs: options.replyDelayMs } : {}),
  });

  try {
    if (isScriptMode) {
      info(`[sim] 开始回放剧本: ${options.scriptPath} (默认间隔 ${intervalMs}ms)`);
      await adapter.start();
      await adapter.waitForReplay();
      info('[sim] 剧本回放完成');
    } else {
      info(
        `[sim] 模拟群聊已启动（群 ${groupId}）。输入格式：[uid:ID] 昵称: 正文（省略 [uid:] 则生成 sim-nick:ID），可带 [img:路径] [sticker:路径]；结束输入请发送 EOF（Ctrl+D / Ctrl+Z）。`,
      );
      await adapter.start();
      await adapter.waitForInputClose();
      info('[sim] 模拟群聊已结束');
    }
  } finally {
    unsubscribe();
    await adapter.stop();
  }

  return 0;
}

export interface SimLlmOptions {
  configPath?: string;
  config?: AppConfig;
  scriptPath?: string;
  intervalMs?: number;
  groupId?: string;
  botName?: string;
  verbose?: boolean;
  showContent?: boolean;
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
}

export async function runSimLlm(options: SimLlmOptions = {}): Promise<number> {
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

  if (options.groupId !== undefined && options.groupId.trim().length === 0) {
    errorOut('[sim] 无效的 --group 参数：群号不能为空');
    return 1;
  }
  let normalizedBotName: string | undefined;
  if (options.botName !== undefined) {
    const check = normalizeCliBotName(options.botName);
    if (!check.ok) {
      errorOut(`[sim] ${check.error}`);
      return 1;
    }
    normalizedBotName = check.value;
  }

  let config: AppConfig;
  let loadedConfigPath: string | null = null;
  try {
    if (options.config !== undefined) {
      config = options.config;
    } else {
      const loaded = loadConfig({
        ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
      });
      config = loaded.config;
      loadedConfigPath = loaded.configPath;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    errorOut(`[sim] 配置加载失败: ${message}`);
    return 1;
  }

  const hasExplicitGroup = options.groupId !== undefined;
  if (!hasExplicitGroup && config.groups.allowlist.length === 0) {
    errorOut(
      [
        '[sim] 群白名单 groups.allowlist 为空（默认拒绝所有群），且未显式传入 --group。',
        '请在配置文件中添加允许参与的群号，例如：',
        '  groups:',
        '    allowlist:',
        '      - "sim-group-1"',
        '或在命令行显式传入 --group <群号> 以隐式放行本次模拟群。',
      ].join('\n'),
    );
    return 1;
  }

  const secrets = config.llm.providers.flatMap((provider) =>
    collectProviderSecrets(provider.apiKey, provider.headers),
  );
  const groupId = hasExplicitGroup ? options.groupId!.trim() : 'sim-group-1';
  const intervalMs = options.intervalMs ?? 500;
  const isScriptMode = options.scriptPath !== undefined;
  const verbose = options.verbose ?? false;
  const showContent = options.showContent ?? false;
  const clock: SimClock = options.clock ?? new SystemClock();
  const forceExit =
    options.forceExit ??
    ((code: number) => {
      process.exit(code);
    });

  let runtime: BotRuntime;
  const configReloadSource =
    options.config === undefined && (loadedConfigPath !== null || options.configPath !== undefined)
      ? {
          ...(options.configPath !== undefined
            ? { configPath: options.configPath }
            : loadedConfigPath !== null
              ? { configPath: loadedConfigPath }
              : {}),
        }
      : undefined;
  try {
    runtime = await BotRuntime.create({
      config,
      ...(configReloadSource !== undefined ? { configReloadSource } : {}),
      verbose,
      showContent,
      simGroupId: groupId,
      ...(normalizedBotName !== undefined ? { simBotNickname: normalizedBotName } : {}),
      simEnableStdin: !isScriptMode,
      includeSimGroupInAllowlist: hasExplicitGroup,
      showInboundSequence: !isScriptMode || verbose,
      ...(options.scriptPath !== undefined ? { simScriptPath: options.scriptPath } : {}),
      simIntervalMs: intervalMs,
      ...(options.input !== undefined ? { simInput: options.input } : {}),
      ...(options.output !== undefined ? { simOutput: options.output } : {}),
      clock,
      ...(options.random !== undefined ? { random: options.random } : {}),
      ...(options.store !== undefined ? { store: options.store } : {}),
      ...(options.llmClient !== undefined ? { llmClient: options.llmClient } : {}),
      ...(options.persona !== undefined ? { persona: options.persona } : {}),
      ...(options.onSessionLog !== undefined ? { onSessionLog: options.onSessionLog } : {}),
      ...(options.onResponderLog !== undefined ? { onResponderLog: options.onResponderLog } : {}),
      logWriter: info,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    errorOut(`[sim] 初始化运行时失败: ${scrubSecrets(message, secrets)}`);
    return 1;
  }

  let interrupted = false;
  let stopFailed = false;
  let stopPromise: Promise<void> | null = null;
  const triggerStop = (source: string): Promise<void> => {
    if (stopPromise === null) {
      interrupted = true;
      if (verbose || source !== 'abort') {
        info(`[sim] 收到停止信号 (${source})，正在优雅退出...`);
      }
      stopPromise = runtime.stop().catch((error: unknown) => {
        stopFailed = true;
        const msg = error instanceof Error ? error.message : String(error);
        errorOut(`[sim] 停止过程中出现异常: ${scrubSecrets(msg, secrets)}`);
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
      errorOut(`[sim] 再次收到停止信号 (${signalName})，强制退出`);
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

  const allowlistText =
    runtime.allowedGroups.length > 0 ? runtime.allowedGroups.join(', ') : '(空)';
  const implicitNote =
    runtime.implicitlyAllowedSimGroup !== null
      ? `（已因显式 --group 隐式放行本次模拟群 ${runtime.implicitlyAllowedSimGroup}）`
      : '';

  try {
    if (options.signal?.aborted) {
      await triggerStop('abort');
      return stopFailed ? 1 : 0;
    }

    if (verbose || config.logging.level === 'debug') {
      info(
        showContent
          ? '[sim] ⚠️  【高风险隐私警告】已开启 --verbose --show-content：终端与日志将输出完整消息正文与完整用户 ID，切勿公开分享日志。'
          : `[sim] ⚠️  【隐私提醒】已开启详细日志（${verbose ? '--verbose' : 'logging.level=debug'}）：将输出门控决定、候选回复与详细追踪信息，切勿公开分享含真实对话的日志。`,
      );
    }

    const simAdapter = runtime.adapter instanceof SimAdapter ? runtime.adapter : null;
    const displayNameSuffix =
      runtime.adapter.selfDisplayName && runtime.adapter.selfDisplayName !== runtime.persona.name
        ? ` | 群显示名=${runtime.adapter.selfDisplayName}`
        : '';
    const mentionAliasesHint =
      runtime.adapter.selfDisplayName && runtime.adapter.selfDisplayName !== runtime.persona.name
        ? `@bot / @机器人 / @${runtime.persona.name} / @${runtime.adapter.selfDisplayName}`
        : `@bot / @机器人 / @${runtime.persona.name}`;
    if (isScriptMode) {
      info(
        `[sim] 启动 LLM 剧本回放: ${options.scriptPath} | 群=${groupId} | 当前生效白名单: ${allowlistText}${implicitNote} | 人设=${runtime.persona.name}${displayNameSuffix} | 模型=${runtime.llmClient.model} | 配置=${loadedConfigPath ?? '传入/环境变量'}`,
      );
      await runtime.start();
      if (simAdapter !== null) {
        await simAdapter.waitForReplay();
      }
      if (!interrupted) {
        await runtime.waitForSessionsIdle();
      }
      if (!interrupted) {
        info('[sim] 剧本回放完成');
      }
    } else {
      info(
        [
          `[sim] 模拟群聊已启动（LLM 模式 | 群 ${groupId} | 当前生效白名单: ${allowlistText}${implicitNote} | 人设「${runtime.persona.name}」${displayNameSuffix} | 模型 ${runtime.llmClient.model} | 活跃度=${config.behavior.activity}${verbose ? ` | verbose=开启(${showContent ? '含完整正文/ID' : '已脱敏'})` : ''}）`,
          `[sim] 输入格式：[uid:userId] 昵称: 正文（省略 [uid:] 则按昵称生成 sim-nick: 前缀 ID）；@机器人可用 ${mentionAliasesHint}；引用可用 [reply:#编号]；图片/表情可用 [img:路径] [sticker:路径]`,
          `[sim] 管理员指令（前缀 "${config.admin.commandPrefix}"，sim 需带 [uid:ID] 匹配 admin.users）：/mute（/静音）、/unmute（/恢复）、/usage（/用量）、/activity [quiet|normal|lively]（/活跃度）`,
          '[sim] 退出方式：Ctrl+C（SIGINT）或发送 EOF（Ctrl+D / Ctrl+Z）',
        ].join('\n'),
      );
      await runtime.start();
      if (simAdapter !== null) {
        await simAdapter.waitForInputClose();
      }
      if (!interrupted) {
        await runtime.waitForSessionsIdle();
        info('[sim] 模拟群聊已结束');
      }
    }
  } catch (error: unknown) {
    if (!interrupted) {
      const message = error instanceof Error ? error.message : String(error);
      errorOut(`[sim] 运行异常: ${scrubSecrets(message, secrets)}`);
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
        const msg = error instanceof Error ? error.message : String(error);
        errorOut(`[sim] 停止过程中出现异常: ${scrubSecrets(msg, secrets)}`);
      }));
  }

  return stopFailed ? 1 : 0;
}
