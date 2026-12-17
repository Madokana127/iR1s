import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { YAMLParseError, parse as parseYaml } from 'yaml';
import { envVarName, normalizeEnvProviderKey } from './constants.js';
import { expandHomePath, resolveDefaultDataDir } from './paths.js';
import { REDACTED_VALUE, collectRawSecrets, redactHeaders, scrubSecrets } from './redact.js';
import {
  ConfigError,
  ConfigValidationError,
  RawAppConfigSchema,
  formatConfigValidationMessage,
  formatZodIssues,
  type ApiKeySource,
  type AppConfig,
  type ConfigIssue,
  type LlmProviderConfig,
} from './schema.js';

export type ConfigSourceKind = 'explicit' | 'env' | 'auto' | 'bot' | 'none';

export interface LoadConfigOptions {
  configPath?: string;
  botDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface LoadedConfigResult {
  config: AppConfig;
  configPath: string | null;
  configSource: ConfigSourceKind;
  botDir?: string;
  extensionsPath?: string | null;
}

const DEFAULT_AUTO_CONFIG_FILES = ['config.local.yaml', 'config.yaml'] as const;

interface StoredProviderSecrets {
  apiKey: string;
  headers?: Record<string, string>;
}

const providerSecretStore = new WeakMap<LlmProviderConfig, StoredProviderSecrets>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clonePlainValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainValue(item));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = clonePlainValue(item);
    }
    return out;
  }
  return value;
}

function ensureNestedObject(root: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = root[key];
  if (isRecord(existing)) {
    return existing;
  }
  const created: Record<string, unknown> = {};
  root[key] = created;
  return created;
}

function resolveConfigFsPathImpl(
  platform: NodeJS.Platform,
  ...samples: readonly (string | undefined)[]
): path.PlatformPath {
  if (process.platform === 'win32') {
    return path.win32;
  }
  if (
    platform === 'win32' &&
    samples.some((s) => s !== undefined && (/^[A-Za-z]:/.test(s) || s.includes('\\')))
  ) {
    return path.win32;
  }
  return path.posix;
}

function resolveConfigFileLocation(options: {
  configPath?: string;
  botDir?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  homeDir?: string;
}): {
  resolvedPath: string | null;
  source: ConfigSourceKind;
  resolvedBotDir?: string;
} {
  if (options.configPath !== undefined && options.botDir !== undefined) {
    throw new ConfigError('不能同时指定 --bot 与 --config (-c)');
  }

  const pathImpl = resolveConfigFsPathImpl(
    options.platform,
    options.botDir,
    options.configPath,
    options.cwd,
    options.homeDir,
    options.env[envVarName('CONFIG')],
  );

  if (options.botDir !== undefined) {
    const trimmedBot = options.botDir.trim();
    if (trimmedBot.length === 0) {
      throw new ConfigError('无效的 --bot 参数：bot 目录不能为空');
    }
    const expandedBot = expandHomePath(trimmedBot, options.platform, options.homeDir);
    const resolvedBotDir = pathImpl.isAbsolute(expandedBot)
      ? expandedBot
      : pathImpl.resolve(options.cwd, expandedBot);

    if (!existsSync(resolvedBotDir)) {
      throw new ConfigError(`指定的 bot 目录不存在: ${resolvedBotDir}`);
    }
    if (!statSync(resolvedBotDir).isDirectory()) {
      throw new ConfigError(`指定的 --bot 路径不是目录: ${resolvedBotDir}`);
    }
    const canonicalBotDir = (() => {
      try {
        return realpathSync(resolvedBotDir);
      } catch {
        return resolvedBotDir;
      }
    })();

    // Isolate strictly to the bot directory; ignore IR1S_CONFIG and cwd config files.
    for (const candidate of DEFAULT_AUTO_CONFIG_FILES) {
      const candidatePath = pathImpl.join(canonicalBotDir, candidate);
      if (existsSync(candidatePath)) {
        return { resolvedPath: candidatePath, source: 'bot', resolvedBotDir: canonicalBotDir };
      }
    }

    throw new ConfigError(`bot 目录中未找到 config.local.yaml 或 config.yaml: ${canonicalBotDir}`);
  }

  if (options.configPath !== undefined) {
    const resolvedPath = pathImpl.resolve(options.cwd, options.configPath);
    if (!existsSync(resolvedPath)) {
      throw new ConfigError(`指定的配置文件不存在: ${resolvedPath}`);
    }
    return { resolvedPath, source: 'explicit' };
  }

  const configEnvName = envVarName('CONFIG');
  const envPath = options.env[configEnvName]?.trim();
  if (envPath && envPath.length > 0) {
    const resolvedPath = pathImpl.resolve(options.cwd, envPath);
    if (!existsSync(resolvedPath)) {
      throw new ConfigError(`环境变量 ${configEnvName} 指定的配置文件不存在: ${resolvedPath}`);
    }
    return { resolvedPath, source: 'env' };
  }

  for (const candidate of DEFAULT_AUTO_CONFIG_FILES) {
    const resolvedPath = pathImpl.resolve(options.cwd, candidate);
    if (existsSync(resolvedPath)) {
      return { resolvedPath, source: 'auto' };
    }
  }

  return { resolvedPath: null, source: 'none' };
}

function parseYamlConfigFile(
  filePath: string,
  secrets: readonly string[],
): Record<string, unknown> {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`无法读取配置文件 ${filePath}: ${scrubSecrets(message, secrets)}`);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch (error: unknown) {
    if (error instanceof YAMLParseError) {
      const pos = error.linePos?.[0];
      const location = pos !== undefined ? `第 ${pos.line} 行第 ${pos.col} 列` : '未知位置';
      throw new ConfigError(`YAML 配置文件解析失败 (${filePath}, ${location}, ${error.code})`);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`YAML 配置文件解析失败 (${filePath}): ${scrubSecrets(message, secrets)}`);
  }

  if (parsed === null || parsed === undefined) {
    return {};
  }

  if (!isRecord(parsed)) {
    throw new ConfigError(`YAML 配置文件根节点必须是对象 (${filePath})`);
  }

  const cloned = clonePlainValue(parsed);
  return isRecord(cloned) ? cloned : {};
}

function applyEnvironmentOverrides(
  baseConfig: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const merged = clonePlainValue(baseConfig);
  const root = isRecord(merged) ? merged : {};

  // Adapter override
  const envAdapter = env[envVarName('ADAPTER')];
  if (envAdapter !== undefined && envAdapter.trim().length > 0) {
    root['adapter'] = envAdapter.trim();
  }

  // Store overrides
  const envDataDir = env[envVarName('DATA_DIR')];
  if (envDataDir !== undefined) {
    const storeSection = ensureNestedObject(root, 'store');
    storeSection['dataDir'] = envDataDir.trim();
  }

  // Logging overrides
  const envLogLevel = env[envVarName('LOG_LEVEL')];
  if (envLogLevel !== undefined) {
    const loggingSection = ensureNestedObject(root, 'logging');
    loggingSection['level'] = envLogLevel.trim();
  }

  const envLogFormat = env[envVarName('LOG_FORMAT')];
  if (envLogFormat !== undefined) {
    const loggingSection = ensureNestedObject(root, 'logging');
    loggingSection['format'] = envLogFormat.trim();
  }

  const envLogTimestamp = env[envVarName('LOG_TIMESTAMP')];
  if (envLogTimestamp !== undefined) {
    const loggingSection = ensureNestedObject(root, 'logging');
    loggingSection['timestamp'] = envLogTimestamp.trim();
  }

  // Groups overrides
  const envAllowlist = env[envVarName('GROUPS_ALLOWLIST')];
  if (envAllowlist !== undefined) {
    const groupsSection = ensureNestedObject(root, 'groups');
    groupsSection['allowlist'] = envAllowlist
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }

  // Persona overrides
  const envPersonaFile = env[envVarName('PERSONA_FILE')];
  if (envPersonaFile !== undefined) {
    const personaSection = ensureNestedObject(root, 'persona');
    const trimmedPersona = envPersonaFile.trim();
    personaSection['file'] = trimmedPersona.length > 0 ? trimmedPersona : null;
  }

  // Behavior overrides
  const envBehaviorActivity = env[envVarName('BEHAVIOR_ACTIVITY')];
  if (envBehaviorActivity !== undefined) {
    const behaviorSection = ensureNestedObject(root, 'behavior');
    behaviorSection['activity'] = envBehaviorActivity.trim();
  }

  // Budget overrides
  const envDailyTokens = env[envVarName('BUDGET_DAILY_TOKENS')];
  if (envDailyTokens !== undefined && envDailyTokens.trim().length > 0) {
    const budgetSection = ensureNestedObject(root, 'budget');
    const parsedDaily = Number(envDailyTokens.trim());
    budgetSection['dailyTokens'] = Number.isFinite(parsedDaily)
      ? parsedDaily
      : envDailyTokens.trim();
  }

  const envGroupDailyTokens = env[envVarName('BUDGET_PER_GROUP_DAILY_TOKENS')];
  if (envGroupDailyTokens !== undefined && envGroupDailyTokens.trim().length > 0) {
    const budgetSection = ensureNestedObject(root, 'budget');
    const trimmed = envGroupDailyTokens.trim();
    if (trimmed.toLowerCase() === 'null') {
      budgetSection['perGroupDailyTokens'] = null;
    } else {
      const parsedGroup = Number(trimmed);
      budgetSection['perGroupDailyTokens'] = Number.isFinite(parsedGroup) ? parsedGroup : trimmed;
    }
  }

  const envReservedRatio = env[envVarName('BUDGET_RESERVED_FOR_MENTIONS_RATIO')];
  if (envReservedRatio !== undefined && envReservedRatio.trim().length > 0) {
    const budgetSection = ensureNestedObject(root, 'budget');
    const parsedRatio = Number(envReservedRatio.trim());
    budgetSection['reservedForMentionsRatio'] = Number.isFinite(parsedRatio)
      ? parsedRatio
      : envReservedRatio.trim();
  }

  const envDegradeAction = env[envVarName('BUDGET_DEGRADE_ACTION')];
  if (envDegradeAction !== undefined && envDegradeAction.trim().length > 0) {
    const budgetSection = ensureNestedObject(root, 'budget');
    budgetSection['degradeAction'] = envDegradeAction.trim();
  }

  const envStaleReservationMs = env[envVarName('BUDGET_STALE_RESERVATION_MS')];
  if (envStaleReservationMs !== undefined && envStaleReservationMs.trim().length > 0) {
    const budgetSection = ensureNestedObject(root, 'budget');
    const parsedStaleMs = Number(envStaleReservationMs.trim());
    budgetSection['staleReservationMs'] = Number.isFinite(parsedStaleMs)
      ? parsedStaleMs
      : envStaleReservationMs.trim();
  }

  // Send overrides
  const envAccountPerMinute = env[envVarName('SEND_ACCOUNT_PER_MINUTE')];
  if (envAccountPerMinute !== undefined && envAccountPerMinute.trim().length > 0) {
    const sendSection = ensureNestedObject(root, 'send');
    const parsedAccount = Number(envAccountPerMinute.trim());
    sendSection['accountPerMinute'] = Number.isFinite(parsedAccount)
      ? parsedAccount
      : envAccountPerMinute.trim();
  }

  const envGroupPerMinute = env[envVarName('SEND_GROUP_PER_MINUTE')];
  if (envGroupPerMinute !== undefined && envGroupPerMinute.trim().length > 0) {
    const sendSection = ensureNestedObject(root, 'send');
    const parsedGroup = Number(envGroupPerMinute.trim());
    sendSection['groupPerMinute'] = Number.isFinite(parsedGroup)
      ? parsedGroup
      : envGroupPerMinute.trim();
  }

  const envSafeMode = env[envVarName('SEND_SAFE_MODE')];
  if (envSafeMode !== undefined && envSafeMode.trim().length > 0) {
    const sendSection = ensureNestedObject(root, 'send');
    const normalized = envSafeMode.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      sendSection['safeMode'] = true;
    } else if (normalized === 'false' || normalized === '0') {
      sendSection['safeMode'] = false;
    } else {
      sendSection['safeMode'] = envSafeMode.trim();
    }
  }

  const envPauseOnRateLimitMs = env[envVarName('SEND_PAUSE_ON_RATE_LIMIT_MS')];
  if (envPauseOnRateLimitMs !== undefined && envPauseOnRateLimitMs.trim().length > 0) {
    const sendSection = ensureNestedObject(root, 'send');
    const parsedPause = Number(envPauseOnRateLimitMs.trim());
    sendSection['pauseOnRateLimitMs'] = Number.isFinite(parsedPause)
      ? parsedPause
      : envPauseOnRateLimitMs.trim();
  }

  const envDailyMaxMessages = env[envVarName('SEND_DAILY_MAX_MESSAGES')];
  if (envDailyMaxMessages !== undefined && envDailyMaxMessages.trim().length > 0) {
    const sendSection = ensureNestedObject(root, 'send');
    const parsedDailyMax = Number(envDailyMaxMessages.trim());
    sendSection['dailyMaxMessages'] = Number.isFinite(parsedDailyMax)
      ? parsedDailyMax
      : envDailyMaxMessages.trim();
  }

  // QQBot overrides
  const parseBoolOverride = (rawVal: string): boolean | string => {
    const normalized = rawVal.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') {
      return true;
    }
    if (normalized === 'false' || normalized === '0') {
      return false;
    }
    return rawVal.trim();
  };

  const envQqbotEnabled = env[envVarName('QQBOT_ENABLED')];
  if (envQqbotEnabled !== undefined && envQqbotEnabled.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['enabled'] = parseBoolOverride(envQqbotEnabled);
  }

  const envQqbotAppId = env[envVarName('QQBOT_APP_ID')];
  if (envQqbotAppId !== undefined) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['appId'] = envQqbotAppId.trim();
  }

  const envQqbotSecretEnv = env[envVarName('QQBOT_SECRET_ENV')];
  if (envQqbotSecretEnv !== undefined && envQqbotSecretEnv.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['secretEnv'] = envQqbotSecretEnv.trim();
  }

  const envQqbotSecretFile = env[envVarName('QQBOT_SECRET_FILE')];
  if (envQqbotSecretFile !== undefined && envQqbotSecretFile.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['secretFile'] = envQqbotSecretFile.trim();
  }

  const envQqbotIntents = env[envVarName('QQBOT_INTENTS')];
  if (envQqbotIntents !== undefined && envQqbotIntents.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    const parsedIntents = Number(envQqbotIntents.trim());
    qqbotSection['intents'] = Number.isFinite(parsedIntents)
      ? parsedIntents
      : envQqbotIntents.trim();
  }

  const envQqbotSandbox = env[envVarName('QQBOT_SANDBOX')];
  if (envQqbotSandbox !== undefined && envQqbotSandbox.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['sandbox'] = parseBoolOverride(envQqbotSandbox);
  }

  const envQqbotAllowSend = env[envVarName('QQBOT_ALLOW_SEND')];
  if (envQqbotAllowSend !== undefined && envQqbotAllowSend.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['allowSend'] = parseBoolOverride(envQqbotAllowSend);
  }

  const envQqbotAllowAllGroups = env[envVarName('QQBOT_ALLOW_ALL_GROUPS')];
  if (envQqbotAllowAllGroups !== undefined && envQqbotAllowAllGroups.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['allowAllGroups'] = parseBoolOverride(envQqbotAllowAllGroups);
  }

  const envQqbotReadAllMessages = env[envVarName('QQBOT_READ_ALL_MESSAGES')];
  if (envQqbotReadAllMessages !== undefined && envQqbotReadAllMessages.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['readAllMessages'] = parseBoolOverride(envQqbotReadAllMessages);
  }

  const envQqbotSendMode = env[envVarName('QQBOT_SEND_MODE')];
  if (envQqbotSendMode !== undefined && envQqbotSendMode.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    qqbotSection['sendMode'] = envQqbotSendMode.trim();
  }

  const envQqbotMaxPassive = env[envVarName('QQBOT_MAX_PASSIVE_REPLIES_PER_MSG')];
  if (envQqbotMaxPassive !== undefined && envQqbotMaxPassive.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    const parsedMaxPassive = Number(envQqbotMaxPassive.trim());
    qqbotSection['maxPassiveRepliesPerMsg'] = Number.isFinite(parsedMaxPassive)
      ? parsedMaxPassive
      : envQqbotMaxPassive.trim();
  }

  const envQqbotProactiveAccount = env[envVarName('QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE')];
  if (envQqbotProactiveAccount !== undefined && envQqbotProactiveAccount.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    const parsedVal = Number(envQqbotProactiveAccount.trim());
    qqbotSection['proactiveAccountPerMinute'] = Number.isFinite(parsedVal)
      ? parsedVal
      : envQqbotProactiveAccount.trim();
  }

  const envQqbotProactiveGroup = env[envVarName('QQBOT_PROACTIVE_GROUP_PER_MINUTE')];
  if (envQqbotProactiveGroup !== undefined && envQqbotProactiveGroup.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    const parsedVal = Number(envQqbotProactiveGroup.trim());
    qqbotSection['proactiveGroupPerMinute'] = Number.isFinite(parsedVal)
      ? parsedVal
      : envQqbotProactiveGroup.trim();
  }

  const envQqbotProactiveDaily = env[envVarName('QQBOT_PROACTIVE_PER_GROUP_DAILY')];
  if (envQqbotProactiveDaily !== undefined && envQqbotProactiveDaily.trim().length > 0) {
    const qqbotSection = ensureNestedObject(root, 'qqbot');
    const trimmed = envQqbotProactiveDaily.trim();
    if (trimmed.toLowerCase() === 'null') {
      qqbotSection['proactivePerGroupDaily'] = null;
    } else {
      const parsedVal = Number(trimmed);
      qqbotSection['proactivePerGroupDaily'] = Number.isFinite(parsedVal) ? parsedVal : trimmed;
    }
  }

  // Media overrides
  const envMediaEnabled = env[envVarName('MEDIA_ENABLED')];
  if (envMediaEnabled !== undefined && envMediaEnabled.trim().length > 0) {
    const mediaSection = ensureNestedObject(root, 'media');
    mediaSection['enabled'] = parseBoolOverride(envMediaEnabled);
  }

  for (const [envSuffix, fieldName] of [
    ['MEDIA_MAX_FILE_BYTES', 'maxFileBytes'],
    ['MEDIA_DOWNLOAD_TIMEOUT_MS', 'downloadTimeoutMs'],
    ['MEDIA_MAX_CONCURRENCY', 'maxConcurrency'],
    ['MEDIA_MAX_QUEUE_SIZE', 'maxQueueSize'],
    ['MEDIA_MAX_TOTAL_BYTES', 'maxTotalBytes'],
    ['MEDIA_RETENTION_DAYS', 'retentionDays'],
    ['MEDIA_MAX_REDIRECTS', 'maxRedirects'],
  ] as const) {
    const rawVal = env[envVarName(envSuffix)];
    if (rawVal !== undefined && rawVal.trim().length > 0) {
      const mediaSection = ensureNestedObject(root, 'media');
      const parsedVal = Number(rawVal.trim());
      mediaSection[fieldName] = Number.isFinite(parsedVal) ? parsedVal : rawVal.trim();
    }
  }

  const envMediaAllowedHosts = env[envVarName('MEDIA_ALLOWED_HOSTS')];
  if (envMediaAllowedHosts !== undefined) {
    const mediaSection = ensureNestedObject(root, 'media');
    mediaSection['allowedHosts'] = envMediaAllowedHosts
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }

  // Media vision overrides
  const envVisionEnabled = env[envVarName('MEDIA_VISION_ENABLED')];
  if (envMediaEnabled !== undefined || envVisionEnabled !== undefined) {
    if (envVisionEnabled !== undefined && envVisionEnabled.trim().length > 0) {
      const mediaSection = ensureNestedObject(root, 'media');
      const visionSection = ensureNestedObject(mediaSection, 'vision');
      visionSection['enabled'] = parseBoolOverride(envVisionEnabled);
    }
  }

  for (const [envSuffix, fieldName] of [
    ['MEDIA_VISION_MAX_IMAGE_BYTES', 'maxImageBytes'],
    ['MEDIA_VISION_MAX_CONCURRENCY', 'maxConcurrency'],
    ['MEDIA_VISION_MAX_QUEUE_SIZE', 'maxQueueSize'],
    ['MEDIA_VISION_TIMEOUT_MS', 'timeoutMs'],
    ['MEDIA_VISION_MAX_DESCRIPTION_CHARS', 'maxDescriptionChars'],
    ['MEDIA_VISION_WAIT_ON_REPLY_MS', 'waitOnReplyMs'],
    ['MEDIA_VISION_MAX_OUTPUT_TOKENS', 'maxOutputTokens'],
  ] as const) {
    const rawVal = env[envVarName(envSuffix)];
    if (rawVal !== undefined && rawVal.trim().length > 0) {
      const mediaSection = ensureNestedObject(root, 'media');
      const visionSection = ensureNestedObject(mediaSection, 'vision');
      const parsedVal = Number(rawVal.trim());
      visionSection[fieldName] = Number.isFinite(parsedVal) ? parsedVal : rawVal.trim();
    }
  }

  // Stickers overrides
  const envStickersEnabled = env[envVarName('STICKERS_ENABLED')];
  if (envStickersEnabled !== undefined && envStickersEnabled.trim().length > 0) {
    const stickersSection = ensureNestedObject(root, 'stickers');
    stickersSection['enabled'] = parseBoolOverride(envStickersEnabled);
  }

  const envStickersCollectFromBots = env[envVarName('STICKERS_COLLECT_FROM_BOTS')];
  if (envStickersCollectFromBots !== undefined && envStickersCollectFromBots.trim().length > 0) {
    const stickersSection = ensureNestedObject(root, 'stickers');
    stickersSection['collectFromBots'] = parseBoolOverride(envStickersCollectFromBots);
  }

  const envStickersScope = env[envVarName('STICKERS_SCOPE')];
  if (envStickersScope !== undefined && envStickersScope.trim().length > 0) {
    const stickersSection = ensureNestedObject(root, 'stickers');
    stickersSection['scope'] = envStickersScope.trim();
  }

  for (const [envSuffix, fieldName] of [
    ['STICKERS_MAX_COUNT', 'maxCount'],
    ['STICKERS_MAX_TOTAL_BYTES', 'maxTotalBytes'],
    ['STICKERS_MIN_APPEARANCES_FOR_STATIC', 'minAppearancesForStatic'],
    ['STICKERS_COOLDOWN_MS', 'cooldownMs'],
    ['STICKERS_RECENT_PENALTY_WINDOW_MS', 'recentPenaltyWindowMs'],
    ['STICKERS_MAX_FILE_BYTES', 'maxFileBytes'],
  ] as const) {
    const rawVal = env[envVarName(envSuffix)];
    if (rawVal !== undefined && rawVal.trim().length > 0) {
      const stickersSection = ensureNestedObject(root, 'stickers');
      const parsedVal = Number(rawVal.trim());
      stickersSection[fieldName] = Number.isFinite(parsedVal) ? parsedVal : rawVal.trim();
    }
  }

  const envStickersSendEnabled = env[envVarName('STICKERS_SEND_ENABLED')];
  if (envStickersSendEnabled !== undefined && envStickersSendEnabled.trim().length > 0) {
    const stickersSection = ensureNestedObject(root, 'stickers');
    const sendSection = ensureNestedObject(stickersSection, 'send');
    sendSection['enabled'] = parseBoolOverride(envStickersSendEnabled);
  }

  const envStickersSendAllowGif = env[envVarName('STICKERS_SEND_ALLOW_GIF')];
  if (envStickersSendAllowGif !== undefined && envStickersSendAllowGif.trim().length > 0) {
    const stickersSection = ensureNestedObject(root, 'stickers');
    const sendSection = ensureNestedObject(stickersSection, 'send');
    sendSection['allowGif'] = parseBoolOverride(envStickersSendAllowGif);
  }

  const envStickersSendCooldownMs = env[envVarName('STICKERS_SEND_COOLDOWN_MS')];
  if (envStickersSendCooldownMs !== undefined && envStickersSendCooldownMs.trim().length > 0) {
    const stickersSection = ensureNestedObject(root, 'stickers');
    const sendSection = ensureNestedObject(stickersSection, 'send');
    const parsedVal = Number(envStickersSendCooldownMs.trim());
    sendSection['cooldownMs'] = Number.isFinite(parsedVal)
      ? parsedVal
      : envStickersSendCooldownMs.trim();
  }

  // Tools overrides
  const envToolsEnabled = env[envVarName('TOOLS_ENABLED')];
  if (envToolsEnabled !== undefined && envToolsEnabled.trim().length > 0) {
    const toolsSection = ensureNestedObject(root, 'tools');
    toolsSection['enabled'] = parseBoolOverride(envToolsEnabled);
  }

  // LLM slot overrides
  const slotNames = ['chat', 'vision', 'gate', 'translate', 'memory', 'embedding'] as const;
  for (const slotName of slotNames) {
    const upperSlot = slotName.toUpperCase();
    const providerEnv = env[envVarName(`LLM_${upperSlot}_PROVIDER`)];
    const modelEnv = env[envVarName(`LLM_${upperSlot}_MODEL`)];
    const contextWindowEnv = env[envVarName(`LLM_${upperSlot}_CONTEXT_WINDOW`)];
    const maxOutputTokensEnv = env[envVarName(`LLM_${upperSlot}_MAX_OUTPUT_TOKENS`)];
    const protocolModeEnv = env[envVarName(`LLM_${upperSlot}_PROTOCOL_MODE`)];

    if (
      providerEnv !== undefined ||
      modelEnv !== undefined ||
      (contextWindowEnv !== undefined && contextWindowEnv.trim().length > 0) ||
      (maxOutputTokensEnv !== undefined && maxOutputTokensEnv.trim().length > 0) ||
      (protocolModeEnv !== undefined && protocolModeEnv.trim().length > 0)
    ) {
      const llmSection = ensureNestedObject(root, 'llm');
      const slotsSection = ensureNestedObject(llmSection, 'slots');
      const slotSection = ensureNestedObject(slotsSection, slotName);
      if (providerEnv !== undefined) {
        slotSection['provider'] = providerEnv.trim();
      }
      if (modelEnv !== undefined) {
        slotSection['model'] = modelEnv.trim();
      }
      if (contextWindowEnv !== undefined && contextWindowEnv.trim().length > 0) {
        const parsedCtx = Number(contextWindowEnv.trim());
        slotSection['contextWindow'] = Number.isFinite(parsedCtx)
          ? parsedCtx
          : contextWindowEnv.trim();
      }
      if (maxOutputTokensEnv !== undefined && maxOutputTokensEnv.trim().length > 0) {
        const parsedOut = Number(maxOutputTokensEnv.trim());
        slotSection['maxOutputTokens'] = Number.isFinite(parsedOut)
          ? parsedOut
          : maxOutputTokensEnv.trim();
      }
      if (protocolModeEnv !== undefined && protocolModeEnv.trim().length > 0) {
        slotSection['protocolMode'] = protocolModeEnv.trim();
      }
    }
  }

  // LLM per-provider overrides
  const llmSection = root['llm'];
  if (isRecord(llmSection) && Array.isArray(llmSection['providers'])) {
    for (const provider of llmSection['providers']) {
      if (!isRecord(provider) || typeof provider['name'] !== 'string') {
        continue;
      }
      const envKeyPrefix = envVarName(`LLM_PROVIDER_${normalizeEnvProviderKey(provider['name'])}`);
      const baseUrlOverride = env[`${envKeyPrefix}_BASE_URL`];
      const kindOverride = env[`${envKeyPrefix}_KIND`];
      const apiKeyOverride = env[`${envKeyPrefix}_API_KEY`];
      const protocolModeOverride = env[`${envKeyPrefix}_PROTOCOL_MODE`];

      if (baseUrlOverride !== undefined) {
        provider['baseUrl'] = baseUrlOverride.trim();
      }
      if (kindOverride !== undefined) {
        provider['kind'] = kindOverride.trim();
      }
      if (apiKeyOverride !== undefined) {
        const trimmedApiKey = apiKeyOverride.trim();
        if (trimmedApiKey.length > 0) {
          provider['apiKey'] = trimmedApiKey;
        }
      }
      if (protocolModeOverride !== undefined && protocolModeOverride.trim().length > 0) {
        provider['protocolMode'] = protocolModeOverride.trim();
      }
    }
  }

  return root;
}

function createProtectedProvider(params: {
  name: string;
  kind: LlmProviderConfig['kind'];
  baseUrl: string;
  apiKey: string;
  apiKeyEnv?: string;
  apiKeySource: ApiKeySource;
  headers?: Record<string, string>;
  maxTokensParam?: LlmProviderConfig['maxTokensParam'];
  instructionRole?: LlmProviderConfig['instructionRole'];
  protocolMode?: LlmProviderConfig['protocolMode'];
}): LlmProviderConfig {
  const provider = {
    name: params.name,
    kind: params.kind,
    baseUrl: params.baseUrl,
    ...(params.apiKeyEnv !== undefined ? { apiKeyEnv: params.apiKeyEnv } : {}),
    apiKeySource: params.apiKeySource,
    ...(params.maxTokensParam !== undefined ? { maxTokensParam: params.maxTokensParam } : {}),
    ...(params.instructionRole !== undefined ? { instructionRole: params.instructionRole } : {}),
    ...(params.protocolMode !== undefined ? { protocolMode: params.protocolMode } : {}),
  } as LlmProviderConfig;

  providerSecretStore.set(provider, {
    apiKey: params.apiKey,
    ...(params.headers !== undefined ? { headers: { ...params.headers } } : {}),
  });

  Object.defineProperty(provider, 'apiKey', {
    enumerable: false,
    configurable: false,
    get() {
      return providerSecretStore.get(provider)?.apiKey ?? '';
    },
  });

  if (params.headers !== undefined) {
    Object.defineProperty(provider, 'headers', {
      enumerable: false,
      configurable: false,
      get() {
        const storedHeaders = providerSecretStore.get(provider)?.headers;
        return storedHeaders !== undefined ? { ...storedHeaders } : undefined;
      },
    });
  }

  Object.defineProperty(provider, inspect.custom, {
    enumerable: false,
    configurable: true,
    value: () => {
      const secrets = providerSecretStore.get(provider);
      const redactedHeaders = redactHeaders(secrets?.headers);
      return {
        name: provider.name,
        kind: provider.kind,
        baseUrl: provider.baseUrl,
        apiKey: REDACTED_VALUE,
        ...(provider.apiKeyEnv !== undefined ? { apiKeyEnv: provider.apiKeyEnv } : {}),
        apiKeySource: provider.apiKeySource,
        ...(provider.maxTokensParam !== undefined
          ? { maxTokensParam: provider.maxTokensParam }
          : {}),
        ...(provider.instructionRole !== undefined
          ? { instructionRole: provider.instructionRole }
          : {}),
        ...(provider.protocolMode !== undefined ? { protocolMode: provider.protocolMode } : {}),
        ...(redactedHeaders !== undefined ? { headers: redactedHeaders } : {}),
      };
    },
  });

  return provider;
}

function normalizeBaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const formatted = parsed.toString();
  if (parsed.pathname === '/' && parsed.search === '' && parsed.hash === '') {
    return formatted.replace(/\/$/, '');
  }
  return formatted;
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfigResult {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir;

  const envSecrets = collectRawSecrets(undefined, env);
  const { resolvedPath, source, resolvedBotDir } = resolveConfigFileLocation({
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    ...(options.botDir !== undefined ? { botDir: options.botDir } : {}),
    cwd,
    env,
    platform,
    ...(homeDir !== undefined ? { homeDir } : {}),
  });

  const fileData = resolvedPath !== null ? parseYamlConfigFile(resolvedPath, envSecrets) : {};
  const allSecrets = [...new Set([...envSecrets, ...collectRawSecrets(fileData, env)])];

  const mergedRaw = applyEnvironmentOverrides(fileData, env);
  const finalSecrets = [...new Set([...allSecrets, ...collectRawSecrets(mergedRaw, env)])];

  const parsedResult = RawAppConfigSchema.safeParse(mergedRaw);
  if (!parsedResult.success) {
    const issues = formatZodIssues(parsedResult.error.issues, finalSecrets);
    throw new ConfigValidationError(formatConfigValidationMessage(issues), issues);
  }

  const parsed = parsedResult.data;
  const resolvedProviders: LlmProviderConfig[] = [];
  const keyIssues: ConfigIssue[] = [];

  parsed.llm.providers.forEach((provider, index) => {
    const envPrefix = envVarName(`LLM_PROVIDER_${normalizeEnvProviderKey(provider.name)}`);
    const overrideApiKey = env[`${envPrefix}_API_KEY`]?.trim();
    const envVarValue =
      provider.apiKeyEnv !== undefined ? env[provider.apiKeyEnv]?.trim() : undefined;

    let apiKey: string | undefined;
    let apiKeySource: ApiKeySource | undefined;

    if (overrideApiKey && overrideApiKey.length > 0) {
      apiKey = overrideApiKey;
      apiKeySource = 'env';
    } else if (envVarValue && envVarValue.length > 0) {
      apiKey = envVarValue;
      apiKeySource = 'env';
    } else if (provider.apiKey !== undefined && provider.apiKey.length > 0) {
      apiKey = provider.apiKey;
      apiKeySource = 'config';
    }

    if (apiKey === undefined || apiKeySource === undefined) {
      if (provider.apiKeyEnv !== undefined) {
        keyIssues.push({
          path: `llm.providers.${index}.apiKeyEnv`,
          message: `Environment variable "${provider.apiKeyEnv}" is not set or empty`,
        });
      } else {
        keyIssues.push({
          path: `llm.providers.${index}.apiKey`,
          message: 'API key is missing',
        });
      }
      return;
    }

    resolvedProviders.push(
      createProtectedProvider({
        name: provider.name,
        kind: provider.kind,
        baseUrl: normalizeBaseUrl(provider.baseUrl),
        apiKey,
        ...(provider.apiKeyEnv !== undefined ? { apiKeyEnv: provider.apiKeyEnv } : {}),
        apiKeySource,
        ...(provider.headers !== undefined ? { headers: provider.headers } : {}),
        ...(provider.maxTokensParam !== undefined
          ? { maxTokensParam: provider.maxTokensParam }
          : {}),
        ...(provider.instructionRole !== undefined
          ? { instructionRole: provider.instructionRole }
          : {}),
        ...(provider.protocolMode !== undefined ? { protocolMode: provider.protocolMode } : {}),
      }),
    );
  });

  if (keyIssues.length > 0) {
    throw new ConfigValidationError(formatConfigValidationMessage(keyIssues), keyIssues);
  }

  const pathImpl = resolveConfigFsPathImpl(
    platform,
    resolvedBotDir,
    resolvedPath ?? undefined,
    cwd,
    homeDir,
    parsed.store.dataDir ?? undefined,
    parsed.persona.file ?? undefined,
    parsed.qqbot.secretFile,
    env[envVarName('DATA_DIR')],
    env[envVarName('QQBOT_SECRET_FILE')],
  );
  const rawDataDir = parsed.store.dataDir;
  const dataDirFromEnv = env[envVarName('DATA_DIR')] !== undefined;
  let dataDir: string;
  if (rawDataDir !== undefined && rawDataDir !== null) {
    const expanded = expandHomePath(rawDataDir, platform, homeDir);
    const baseDir = !dataDirFromEnv && resolvedBotDir !== undefined ? resolvedBotDir : cwd;
    dataDir = pathImpl.isAbsolute(expanded) ? expanded : pathImpl.resolve(baseDir, expanded);
  } else if (resolvedBotDir !== undefined) {
    dataDir = pathImpl.join(resolvedBotDir, 'data');
  } else {
    dataDir = resolveDefaultDataDir({
      platform,
      env,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
  }

  const rawPersonaFile = parsed.persona.file;
  let personaFile: string | null = null;
  if (rawPersonaFile !== undefined && rawPersonaFile !== null) {
    const expanded = expandHomePath(rawPersonaFile, platform, homeDir);
    const personaFromEnv = env[envVarName('PERSONA_FILE')] !== undefined;
    const baseDir =
      resolvedBotDir !== undefined && !personaFromEnv
        ? resolvedBotDir
        : !personaFromEnv && resolvedPath !== null
          ? pathImpl.dirname(resolvedPath)
          : cwd;
    personaFile = pathImpl.isAbsolute(expanded) ? expanded : pathImpl.resolve(baseDir, expanded);
  } else if (resolvedBotDir !== undefined) {
    const defaultBotPersona = pathImpl.join(resolvedBotDir, 'persona.md');
    if (existsSync(defaultBotPersona)) {
      personaFile = defaultBotPersona;
    }
  }

  const extensionsPath =
    resolvedBotDir !== undefined
      ? (() => {
          const candidate = pathImpl.join(resolvedBotDir, 'extensions.yaml');
          return existsSync(candidate) ? candidate : null;
        })()
      : undefined;

  const rawQqbotSecretFile = parsed.qqbot.secretFile;
  let resolvedQqbotSecretFile: string | undefined;
  if (rawQqbotSecretFile !== undefined) {
    const expanded = expandHomePath(rawQqbotSecretFile, platform, homeDir);
    const secretFileFromEnv = env[envVarName('QQBOT_SECRET_FILE')] !== undefined;
    const baseDir =
      resolvedBotDir !== undefined && !secretFileFromEnv
        ? resolvedBotDir
        : !secretFileFromEnv && resolvedPath !== null
          ? pathImpl.dirname(resolvedPath)
          : cwd;
    resolvedQqbotSecretFile = pathImpl.isAbsolute(expanded)
      ? expanded
      : pathImpl.resolve(baseDir, expanded);
  }

  const rawSearch = parsed.search;
  let resolvedSearch: typeof parsed.search;
  if (rawSearch !== undefined) {
    let resolvedSearchSecretFile: string | undefined;
    if (rawSearch.secretFile !== undefined) {
      // Same base-directory rules as qqbot.secretFile (bot dir > config dir > cwd).
      const expanded = expandHomePath(rawSearch.secretFile, platform, homeDir);
      const baseDir =
        resolvedBotDir !== undefined
          ? resolvedBotDir
          : resolvedPath !== null
            ? pathImpl.dirname(resolvedPath)
            : cwd;
      resolvedSearchSecretFile = pathImpl.isAbsolute(expanded)
        ? expanded
        : pathImpl.resolve(baseDir, expanded);
    }
    resolvedSearch = {
      ...rawSearch,
      ...(resolvedSearchSecretFile !== undefined ? { secretFile: resolvedSearchSecretFile } : {}),
    };
  }

  return {
    config: {
      adapter: parsed.adapter,
      llm: {
        providers: resolvedProviders,
        slots: parsed.llm.slots,
      },
      store: { dataDir },
      groups: parsed.groups,
      logging: parsed.logging,
      persona: { file: personaFile },
      behavior: parsed.behavior,
      budget: parsed.budget,
      send: parsed.send,
      humanize: parsed.humanize,
      admin: parsed.admin,
      qqbot: {
        ...parsed.qqbot,
        ...(resolvedQqbotSecretFile !== undefined ? { secretFile: resolvedQqbotSecretFile } : {}),
      },
      media: parsed.media,
      stickers: parsed.stickers,
      tools: parsed.tools,
      memory: parsed.memory,
      shadowComparison: parsed.shadowComparison,
      ...(resolvedSearch !== undefined ? { search: resolvedSearch } : {}),
    },
    configPath: resolvedPath,
    configSource: source,
    ...(resolvedBotDir !== undefined ? { botDir: resolvedBotDir, extensionsPath } : {}),
  };
}
