import { existsSync } from 'node:fs';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import {
  ALLOWED_QQBOT_READONLY_HTTP_CALLS,
  DEFAULT_QQBOT_API_BASE_URL,
  QQBOT_ACCESS_TOKEN_PATH,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QqbotHttpClient,
  QqbotHttpError,
  SANDBOX_QQBOT_API_BASE_URL,
  formatQqbotIntentsSummary,
  isLoopbackHostname,
  type QqbotFetchFn,
} from '../adapters/qqbot/index.js';
import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/index.js';
import {
  APP_NAME,
  APP_SLUG,
  ConfigValidationError,
  expandHomePath,
  extractHeaderSecretTokens,
  loadConfig,
  resolveDefaultDataDir,
  resolveSecret,
  scrubSecrets,
  type AppConfig,
  type BehaviorActivity,
  type BehaviorBotMentionQuotaConfig,
  type BehaviorMentionQuotaConfig,
  type ConfigIssue,
  type ConfigSourceKind,
  type LlmProviderConfig,
  type LlmProviderKind,
  type LlmProtocolMode,
  type QqbotSendMode,
  type SpeakerReplyLoopBreakerConfig,
} from '../config/index.js';
import { readDynamicAdminPrincipalsSync } from '../core/admin-claim.js';
import { trimContextHistory } from '../core/budget.js';
import { buildSystemPrompt, loadPersona } from '../core/persona.js';
import { RESPONDER_TOOLS } from '../core/responder.js';
import {
  formatExtensionStatusLabel,
  loadExtensionManifest,
  loadExtensionsYaml,
  prepareExtensionLaunch,
  resolveAdapterPlatform,
  resolveExtensions,
  sanitizeExtensionOutputText,
  type BuiltinExtensionsTable,
  type ExtensionStatus,
} from '../extensions/index.js';
import {
  LlmError,
  createLlmClientForSlot,
  resolveSlotProtocolMode,
  type LlmChatResponse,
  type LlmClient,
  type LlmStopReason,
} from '../llm/index.js';
import { readExtensionApprovalsReadOnly, toExtensionApprovalsListFn } from '../store/index.js';
import { ToolRegistry } from '../tools/index.js';
import {
  buildVisionPrompt,
  parseVisionClassificationResponseDetailed,
  resolveVisionMaxOutputTokens,
  sanitizeVisionCaption,
  type VisionClassificationFailureCategory,
} from '../media/index.js';
import { readPackageMetadata } from './package-meta.js';
import { satisfiesSemverRange } from './semver.js';
import { quoteCliArg, validateSecretName } from './set-secret.js';

export const DEFAULT_PROBE_TIMEOUT_MS = 2000;

export interface SqliteProbeResult {
  sqliteAvailable: boolean;
  sqliteVersion: string | null;
  sqliteError: string | null;
  fts5Available: boolean;
  fts5Error: string | null;
}

export interface DoctorCheckResult extends SqliteProbeResult {
  nodeVersion: string;
  requiredNodeRange: string;
  nodeVersionSupported: boolean;
  platform: NodeJS.Platform;
  arch: string;
}

export interface DoctorConfigCheckResult {
  ok: boolean;
  configPath: string | null;
  configSource: ConfigSourceKind;
  error: string | null;
  issues: readonly ConfigIssue[];
}

export interface DoctorBotExtensionStatus {
  readonly id: string;
  readonly status: ExtensionStatus | 'approvals_unreadable';
  readonly active: boolean;
  readonly reason?: string;
}

export interface DoctorBotCheckResult {
  ok: boolean;
  botDir: string;
  extensionsPath: string | null;
  extensions?: readonly DoctorBotExtensionStatus[];
  warnings: readonly string[];
  error: string | null;
}

export interface DoctorDataDirCheckResult {
  path: string;
  writable: boolean;
  error: string | null;
}

export interface DoctorProviderCheckResult {
  name: string;
  kind: LlmProviderKind;
  baseUrl: string;
  apiKeySource: 'env' | 'config';
  apiKeyEnv?: string;
  reachable: boolean;
  statusCode?: number;
  latencyMs: number;
  error: string | null;
}

export interface DoctorPersonaCheckResult {
  ok: boolean;
  source: string;
  name: string | null;
  fitsContextWindow: boolean;
  error: string | null;
}

export interface DoctorBudgetCheckResult {
  ok: boolean;
  dailyTokens: number;
  perGroupDailyTokens: number | null;
  reservedForMentionsRatio: number;
  degradeAction: string;
  warnings: readonly string[];
  error: string | null;
}

export interface DoctorAdminCheckResult {
  ok: boolean;
  adminCount: number;
  commandPrefix: string;
  warnings: readonly string[];
  error: string | null;
}

export interface DoctorGroupsCheckResult {
  ok: boolean;
  allowlist: readonly string[];
  allowAllGroups?: boolean;
  warnings: readonly string[];
  error: string | null;
}

export interface DoctorSecretFileCheckResult {
  readonly filePath: string;
  readonly readable: boolean;
  readonly permissionOk: boolean;
  readonly permissionVerified?: boolean;
  readonly parentDirPermissionOk: boolean;
  readonly warnings: readonly string[];
}

export interface DoctorQqbotCheckResult {
  ok: boolean;
  enabled: boolean;
  appId: string;
  secretSource: string | null;
  secretReadable: boolean;
  secretPermissionOk: boolean;
  secretPermissionVerified?: boolean;
  secretAclStatus?: 'ok' | 'non_compliant' | 'windows_unverified' | 'env';
  intents: number;
  allowSend: boolean;
  allowAllGroups: boolean;
  sendMode: QqbotSendMode;
  proactivePerGroupDaily: number | null;
  onlineChecked: boolean;
  tokenReachable: boolean | null;
  tokenLatencyMs?: number;
  warnings: readonly string[];
  error: string | null;
}

export interface DoctorBehaviorCheckResult {
  activity: BehaviorActivity;
  allowReplyToBots: boolean;
  mentionQuota: BehaviorMentionQuotaConfig;
  botMentionQuota: BehaviorBotMentionQuotaConfig;
  botReplyMaxPerMinute: number | null;
  botReplyMaxPerHour: number | null;
  botReplyGlobalMaxPerMinute: number | null;
  botReplyGlobalMaxPerHour: number | null;
  speakerReplyLoopBreaker: SpeakerReplyLoopBreakerConfig;
  dailyMaxMessages: number;
  accountPerMinute: number;
  groupPerMinute: number;
}

export interface DoctorVisionProbeItem {
  readonly mode: 'classification_off' | 'classification_on';
  readonly ok: boolean;
  readonly maxTokens: number;
  readonly stopReason: LlmStopReason | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  readonly rawOutputLength: number;
  readonly captionLength: number;
  readonly category?: string;
  readonly emotions?: readonly string[];
  readonly classificationParsed?: boolean;
  readonly failureCategory?:
    VisionClassificationFailureCategory | 'llm_error' | 'skipped_after_fatal_error';
  readonly rawOutput?: string;
  readonly error: string | null;
}

export interface DoctorVisionCheckResult {
  readonly ok: boolean;
  readonly provider: string;
  readonly model: string;
  readonly slotMaxOutputTokens: number;
  readonly configuredMaxOutputTokens: number;
  readonly showOutput: boolean;
  readonly probes: readonly DoctorVisionProbeItem[];
}

export interface DoctorToolsCheckResult {
  readonly enabled: boolean;
  readonly protocolMode: LlmProtocolMode;
  readonly registeredToolsCount: number;
  readonly maxRounds: number;
  readonly maxCallsPerRound: number;
  readonly allowOnProactive: boolean;
  readonly dailyMaxCalls: number;
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  readonly maxCallsPerMinute: number;
  readonly warnings: readonly string[];
}

export interface DoctorMemoryCheckResult {
  readonly enabled: boolean;
  readonly profilesEnabled: boolean;
  readonly privacyFilter: boolean;
  readonly usesDedicatedSlot: boolean;
  readonly slotProvider: string;
  readonly slotModel: string;
  /** Reachability of `slotProvider`, or null when it was not probed. */
  readonly providerReachable: boolean | null;
  readonly hourlyMaxTokens: number;
  readonly maxJobInputTokens: number;
  readonly minNewMessages: number;
  readonly minIntervalMinutes: number;
  readonly expireDays: number;
  readonly ok: boolean;
  readonly warnings: readonly string[];
}

export interface DoctorFullReport {
  environment: DoctorCheckResult;
  config: DoctorConfigCheckResult;
  bot: DoctorBotCheckResult | null;
  dataDir: DoctorDataDirCheckResult;
  groups: DoctorGroupsCheckResult | null;
  qqbot: DoctorQqbotCheckResult | null;
  secretFile: DoctorSecretFileCheckResult | null;
  persona: DoctorPersonaCheckResult | null;
  budget: DoctorBudgetCheckResult | null;
  behavior: DoctorBehaviorCheckResult | null;
  admin: DoctorAdminCheckResult | null;
  tools: DoctorToolsCheckResult | null;
  memory: DoctorMemoryCheckResult | null;
  providers: DoctorProviderCheckResult[];
  vision: DoctorVisionCheckResult | null;
  ok: boolean;
}

export interface CheckEnvironmentOptions {
  nodeVersion?: string;
  requiredNodeRange?: string;
  probeSqlite?: () => Promise<SqliteProbeResult>;
}

export interface RunDoctorOptions extends CheckEnvironmentOptions {
  configPath?: string;
  botDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  probeTimeoutMs?: number;
  online?: boolean;
  vision?: boolean;
  showOutput?: boolean;
  /** @internal Test-only injectable vision client for offline `doctor --vision` tests. */
  visionLlmClient?: LlmClient;
  /** @internal Test-only API base URL override for qqbot --online token check. */
  qqbotUnsafeApiBaseUrlForTests?: string;
  /** @internal Test-only fetch implementation for qqbot --online token check. */
  qqbotFetchFn?: QqbotFetchFn;
  /** @internal Test-only injectable built-in extension definitions for bot doctor checks. */
  builtins?: BuiltinExtensionsTable;
}

const PNG_CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

function crc32Bytes(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i += 1) {
    crc = (PNG_CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32Bytes(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Generates a deterministic 64x64 synthetic RGB PNG in memory (no group images or disk files).
 */
export function createSyntheticVisionProbePng(): Buffer {
  const width = 64;
  const height = 64;
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + width * 3;
  const raw = Buffer.allocUnsafe(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = rowStart + 1 + x * 3;
      const inSquare = x >= 16 && x < 48 && y >= 16 && y < 48;
      raw[idx] = inSquare ? 245 : 250;
      raw[idx + 1] = inSquare ? 130 : 246;
      raw[idx + 2] = inSquare ? 50 : 235;
    }
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw)),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function extractProbeTokens(response: LlmChatResponse): {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
} {
  const input =
    typeof response.usage?.inputTokens === 'number' && Number.isFinite(response.usage.inputTokens)
      ? response.usage.inputTokens
      : typeof response.partialUsage?.inputTokens === 'number' &&
          Number.isFinite(response.partialUsage.inputTokens)
        ? response.partialUsage.inputTokens
        : null;
  const output =
    typeof response.usage?.outputTokens === 'number' && Number.isFinite(response.usage.outputTokens)
      ? response.usage.outputTokens
      : typeof response.partialUsage?.outputTokens === 'number' &&
          Number.isFinite(response.partialUsage.outputTokens)
        ? response.partialUsage.outputTokens
        : null;
  const total =
    typeof response.usage?.totalTokens === 'number' && Number.isFinite(response.usage.totalTokens)
      ? response.usage.totalTokens
      : input !== null && output !== null
        ? input + output
        : null;
  return { inputTokens: input, outputTokens: output, totalTokens: total };
}

function isFatalVisionProbeStatus(status: unknown): boolean {
  return status === 401 || status === 402 || status === 403;
}

function shouldAbortRemainingVisionProbe(error: unknown): boolean {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();
  const statusInTextPattern = /\b(?:HTTP|status(?:Code)?)\s*[:=]?\s*(?:401|402|403)\b/i;

  while (queue.length > 0 && visited.size < 32) {
    const current = queue.shift();
    if (current === undefined || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);

    if (typeof current === 'string') {
      if (statusInTextPattern.test(current)) {
        return true;
      }
      continue;
    }

    if (current instanceof LlmError) {
      if (current.category === 'auth' || isFatalVisionProbeStatus(current.statusCode)) {
        return true;
      }
    }

    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (
        rec['category'] === 'auth' ||
        isFatalVisionProbeStatus(rec['statusCode']) ||
        isFatalVisionProbeStatus(rec['status'])
      ) {
        return true;
      }
      if (typeof rec['message'] === 'string' && statusInTextPattern.test(rec['message'])) {
        return true;
      }
      if (typeof rec['response'] === 'object' && rec['response'] !== null) {
        const resp = rec['response'] as Record<string, unknown>;
        if (
          isFatalVisionProbeStatus(resp['status']) ||
          isFatalVisionProbeStatus(resp['statusCode'])
        ) {
          return true;
        }
      }
      if ('cause' in rec && rec['cause'] !== undefined) {
        queue.push(rec['cause']);
      }
      if (Array.isArray(rec['errors'])) {
        for (const innerErr of rec['errors']) {
          queue.push(innerErr);
        }
      }
    }
  }

  return false;
}

async function runVisionSlotProbe(params: {
  readonly config: AppConfig;
  readonly visionClient: LlmClient;
  readonly showOutput: boolean;
  readonly secrets: readonly string[];
}): Promise<DoctorVisionCheckResult> {
  const pngBase64 = createSyntheticVisionProbePng().toString('base64');
  const visionCfg = params.config.media.vision;
  const visionSlot = params.config.llm.slots.vision;
  const probes: DoctorVisionProbeItem[] = [];
  let stopAfterFatal = false;

  for (const classificationEnabled of [false, true] as const) {
    const mode = classificationEnabled ? 'classification_on' : 'classification_off';
    const maxTokens = resolveVisionMaxOutputTokens(visionCfg, visionSlot.maxOutputTokens);

    if (stopAfterFatal) {
      probes.push({
        mode,
        ok: false,
        maxTokens,
        stopReason: null,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        rawOutputLength: 0,
        captionLength: 0,
        ...(classificationEnabled
          ? {
              category: 'unknown',
              emotions: [],
              classificationParsed: false,
            }
          : {}),
        failureCategory: 'skipped_after_fatal_error',
        error: '因上一次模型调用返回认证/余额错误，已停止后续探测',
      });
      continue;
    }

    const { system, userText } = buildVisionPrompt({
      segmentType: 'image',
      maxDescriptionChars: visionCfg.maxDescriptionChars,
      isAnimatedFirstFrame: false,
      enableStickerClassification: classificationEnabled,
    });

    try {
      const response = await params.visionClient.chat({
        system,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: userText },
              { type: 'image', base64: pngBase64, mediaType: 'image/png' },
            ],
          },
        ],
        maxTokens,
      });

      const tokens = extractProbeTokens(response);
      const rawOutputLength = response.text.length;
      const scrubbedRaw = params.showOutput
        ? scrubSecrets(response.text, params.secrets)
        : undefined;

      if (!classificationEnabled) {
        const caption = sanitizeVisionCaption(response.text, visionCfg.maxDescriptionChars);
        const captionLength = Array.from(caption).length;
        const failureCategory: VisionClassificationFailureCategory | undefined =
          captionLength > 0
            ? undefined
            : response.text.trim().length === 0
              ? 'empty_raw_output'
              : 'empty_sanitized_caption';
        probes.push({
          mode,
          ok: captionLength > 0,
          maxTokens,
          stopReason: response.stopReason,
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
          totalTokens: tokens.totalTokens,
          rawOutputLength,
          captionLength,
          ...(failureCategory !== undefined ? { failureCategory } : {}),
          ...(scrubbedRaw !== undefined ? { rawOutput: scrubbedRaw } : {}),
          error: captionLength > 0 ? null : '视觉模型返回空描述',
        });
      } else {
        const detailed = parseVisionClassificationResponseDetailed(
          response.text,
          visionCfg.maxDescriptionChars,
        );
        const parsed = detailed.result;
        const captionLength = Array.from(parsed.caption).length;
        const ok = captionLength > 0 && parsed.classificationParsed;
        probes.push({
          mode,
          ok,
          maxTokens,
          stopReason: response.stopReason,
          inputTokens: tokens.inputTokens,
          outputTokens: tokens.outputTokens,
          totalTokens: tokens.totalTokens,
          rawOutputLength,
          captionLength,
          category: parsed.category,
          emotions: parsed.emotions,
          classificationParsed: parsed.classificationParsed,
          ...(detailed.failureCategory !== undefined
            ? { failureCategory: detailed.failureCategory }
            : {}),
          ...(scrubbedRaw !== undefined ? { rawOutput: scrubbedRaw } : {}),
          error:
            captionLength === 0
              ? '分类模式解析出空描述'
              : !parsed.classificationParsed
                ? '分类模式未能解析有效分类（回退为 unknown）'
                : null,
        });
      }
    } catch (error: unknown) {
      if (shouldAbortRemainingVisionProbe(error)) {
        stopAfterFatal = true;
      }
      const msg = scrubSecrets(getErrorMessage(error), params.secrets);
      probes.push({
        mode,
        ok: false,
        maxTokens,
        stopReason: null,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        rawOutputLength: 0,
        captionLength: 0,
        ...(classificationEnabled
          ? {
              category: 'unknown',
              emotions: [],
              classificationParsed: false,
            }
          : {}),
        failureCategory: 'llm_error',
        error: msg,
      });
    }
  }

  return {
    ok: probes.length === 2 && probes.every((p) => p.ok),
    provider: visionSlot.provider,
    model: visionSlot.model,
    slotMaxOutputTokens: visionSlot.maxOutputTokens,
    configuredMaxOutputTokens: visionCfg.maxOutputTokens,
    showOutput: params.showOutput,
    probes,
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeDisplayUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return rawUrl.split(/[?#]/)[0] ?? rawUrl;
  }
}

function collectUrlSecrets(rawUrl: string): string[] {
  const collected: string[] = [];
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username.length > 0) {
      collected.push(parsed.username);
    }
    if (parsed.password.length > 0) {
      collected.push(parsed.password);
    }
    if (parsed.search.length > 0) {
      collected.push(parsed.search);
    }
    for (const value of parsed.searchParams.values()) {
      if (value.length > 0) {
        collected.push(value, encodeURIComponent(value));
      }
    }
  } catch {
    const queryIdx = rawUrl.indexOf('?');
    if (queryIdx !== -1) {
      collected.push(rawUrl.slice(queryIdx));
    }
  }
  return collected;
}

function extractNetworkErrorDetail(
  error: unknown,
  timeoutMs: number,
  secrets: readonly string[],
): string {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return `连接超时 (${timeoutMs}ms)`;
  }

  if (error instanceof Error) {
    const cause = error.cause;
    if (
      typeof cause === 'object' &&
      cause !== null &&
      'code' in cause &&
      typeof cause.code === 'string'
    ) {
      const code = cause.code;
      switch (code) {
        case 'ECONNREFUSED':
          return '连接被拒绝 (ECONNREFUSED)';
        case 'ENOTFOUND':
          return '域名解析失败 (ENOTFOUND)';
        case 'EHOSTUNREACH':
          return '目标主机不可达 (EHOSTUNREACH)';
        case 'ENETUNREACH':
          return '网络不可达 (ENETUNREACH)';
        case 'ETIMEDOUT':
          return `连接超时 (${code})`;
        default:
          return scrubSecrets(`${error.message} (${code})`, secrets);
      }
    }
    return scrubSecrets(error.message, secrets);
  }

  return scrubSecrets(String(error), secrets);
}

export function isNodeVersionSupported(
  version: string,
  requiredRange: string = readPackageMetadata().nodeEngineRange,
): boolean {
  return satisfiesSemverRange(version, requiredRange);
}

export async function probeNodeSqlite(): Promise<SqliteProbeResult> {
  let sqliteAvailable = false;
  let sqliteVersion: string | null = null;
  let sqliteError: string | null = null;
  let fts5Available = false;
  let fts5Error: string | null = null;

  let db: InstanceType<(typeof import('node:sqlite'))['DatabaseSync']> | undefined;

  try {
    const sqliteModule = await import('node:sqlite');
    db = new sqliteModule.DatabaseSync(':memory:');
    const row = db.prepare('SELECT sqlite_version() AS version').get();
    sqliteAvailable = true;
    const rawVersion = row?.['version'];
    sqliteVersion = typeof rawVersion === 'string' ? rawVersion : null;
  } catch (error: unknown) {
    sqliteError = getErrorMessage(error);
    fts5Error = '由于 node:sqlite 不可用，跳过 FTS5 检查';
  }

  if (db !== undefined && sqliteAvailable) {
    try {
      db.exec(
        "CREATE VIRTUAL TABLE _doctor_fts5_check USING fts5(content, tokenize='trigram'); DROP TABLE _doctor_fts5_check;",
      );
      fts5Available = true;
    } catch (error: unknown) {
      fts5Error = getErrorMessage(error);
    }
  }

  if (db !== undefined) {
    try {
      db.close();
    } catch {
      // Ignore close error during environment diagnostic cleanup.
    }
  }

  return {
    sqliteAvailable,
    sqliteVersion,
    sqliteError,
    fts5Available,
    fts5Error,
  };
}

export async function checkEnvironment(
  options: CheckEnvironmentOptions = {},
): Promise<DoctorCheckResult> {
  const nodeVersion = options.nodeVersion ?? process.version;
  const requiredNodeRange = options.requiredNodeRange ?? readPackageMetadata().nodeEngineRange;
  const nodeVersionSupported = isNodeVersionSupported(nodeVersion, requiredNodeRange);
  const platform = process.platform;
  const arch = process.arch;
  const sqliteResult = await (options.probeSqlite ?? probeNodeSqlite)();

  return {
    nodeVersion,
    requiredNodeRange,
    nodeVersionSupported,
    platform,
    arch,
    ...sqliteResult,
  };
}

export async function checkDataDirWritable(dataDir: string): Promise<DoctorDataDirCheckResult> {
  const probeName = `.${APP_SLUG}-doctor-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  const probePath = path.join(dataDir, probeName);

  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(probePath, 'ok', 'utf8');
    await unlink(probePath);
    return { path: dataDir, writable: true, error: null };
  } catch (error: unknown) {
    try {
      await unlink(probePath);
    } catch {
      // Ignore probe file cleanup error on failure.
    }
    return {
      path: dataDir,
      writable: false,
      error: getErrorMessage(error),
    };
  }
}

export async function probeProviderReachability(
  provider: LlmProviderConfig,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<DoctorProviderCheckResult> {
  const secrets = [provider.apiKey, ...collectUrlSecrets(provider.baseUrl)];
  const displayUrl = scrubSecrets(sanitizeDisplayUrl(provider.baseUrl), secrets);
  const start = performance.now();

  try {
    // Perform a lightweight reachability check (GET without invoking paid inference endpoints or sending API keys).
    const response = await fetch(provider.baseUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    await response.body?.cancel().catch(() => undefined);

    const reachable = response.status < 500;
    return {
      name: provider.name,
      kind: provider.kind,
      baseUrl: displayUrl,
      apiKeySource: provider.apiKeySource,
      ...(provider.apiKeyEnv !== undefined ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      reachable,
      statusCode: response.status,
      latencyMs,
      error: reachable ? null : `服务端返回异常状态码 HTTP ${response.status}`,
    };
  } catch (error: unknown) {
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    return {
      name: provider.name,
      kind: provider.kind,
      baseUrl: displayUrl,
      apiKeySource: provider.apiKeySource,
      ...(provider.apiKeyEnv !== undefined ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      reachable: false,
      latencyMs,
      error: extractNetworkErrorDetail(error, timeoutMs, secrets),
    };
  }
}

function resolveDoctorFsPathImpl(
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

function formatSetSecretRepairAction(params: {
  readonly filePath?: string;
  readonly botDir?: string | null;
  readonly pathImpl: path.PlatformPath;
  readonly platform: NodeJS.Platform;
  readonly suffix?: string;
}): {
  readonly command: string | null;
  readonly text: string;
} {
  if (params.filePath === undefined) {
    const cmd = `${APP_SLUG} set-secret ${quoteCliArg('qqbot.secret', params.platform)}`;
    return { command: cmd, text: `${cmd}${params.suffix ?? ''}` };
  }
  const secretName = params.pathImpl.basename(params.filePath);
  const nameValidation = validateSecretName(secretName);
  if (!nameValidation.ok) {
    const botHint =
      params.botDir !== undefined && params.botDir !== null
        ? ` --bot ${quoteCliArg(params.botDir, params.platform)}`
        : '';
    return {
      command: null,
      text: `当前文件名 ${quoteCliArg(secretName, params.platform)} 不符合 set-secret 命名规则，需要先重命名文件并更新配置中的 qqbot.secretFile 后再运行 ${APP_SLUG} set-secret ${quoteCliArg('qqbot.secret', params.platform)}${botHint}`,
    };
  }
  const botFlag =
    params.botDir !== undefined && params.botDir !== null
      ? ` --bot ${quoteCliArg(params.botDir, params.platform)}`
      : '';
  const cmd = `${APP_SLUG} set-secret ${quoteCliArg(secretName, params.platform)}${botFlag}`;
  return {
    command: cmd,
    text: `${cmd}${params.suffix ?? ''}`,
  };
}

async function inspectSecretsParentDirPermission(params: {
  readonly resolvedFilePath: string;
  readonly platform: NodeJS.Platform;
  readonly pathImpl: path.PlatformPath;
  readonly botDir?: string | null;
}): Promise<{ readonly ok: boolean; readonly warning: string | null }> {
  if (params.platform === 'win32') {
    return { ok: true, warning: null };
  }
  const parentDir = params.pathImpl.dirname(params.resolvedFilePath);
  if (params.pathImpl.basename(parentDir) !== 'secrets') {
    return { ok: true, warning: null };
  }
  try {
    const dirStat = await stat(parentDir);
    if (!dirStat.isDirectory()) {
      return { ok: true, warning: null };
    }
    const mode = dirStat.mode & 0o777;
    if (mode !== 0o700) {
      const modeOctal = mode.toString(8).padStart(3, '0');
      const repair = formatSetSecretRepairAction({
        filePath: params.resolvedFilePath,
        botDir: params.botDir ?? null,
        pathImpl: params.pathImpl,
        platform: params.platform,
      });
      const tailHint =
        repair.command !== null
          ? `执行 chmod 700 ${quoteCliArg(parentDir, params.platform)} 或运行 ${repair.command}`
          : `执行 chmod 700 ${quoteCliArg(parentDir, params.platform)}；${repair.text}`;
      return {
        ok: false,
        warning: `警告: secrets 目录 (${parentDir}) POSIX 权限为 ${modeOctal}，建议设为 0700（${tailHint}）`,
      };
    }
  } catch {
    return { ok: true, warning: null };
  }
  return { ok: true, warning: null };
}

export async function runDoctor(options: RunDoctorOptions = {}): Promise<DoctorFullReport> {
  const environment = await checkEnvironment({
    ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
    ...(options.requiredNodeRange !== undefined
      ? { requiredNodeRange: options.requiredNodeRange }
      : {}),
    ...(options.probeSqlite !== undefined ? { probeSqlite: options.probeSqlite } : {}),
  });
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;

  let loadedConfig: AppConfig | null = null;
  let loadedBotDir: string | null = null;
  let loadedExtensionsPath: string | null = null;
  let configCheck: DoctorConfigCheckResult;

  if (options.botDir !== undefined && options.configPath !== undefined) {
    configCheck = {
      ok: false,
      configPath: options.configPath,
      configSource: 'explicit',
      error: '不能同时指定 --bot 与 --config (-c)',
      issues: [],
    };
  } else {
    try {
      const loaded = loadConfig({
        ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
        ...(options.botDir !== undefined ? { botDir: options.botDir } : {}),
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        env,
        platform,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      });
      loadedConfig = loaded.config;
      loadedBotDir = loaded.botDir ?? null;
      loadedExtensionsPath = loaded.extensionsPath ?? null;
      configCheck = {
        ok: true,
        configPath: loaded.configPath,
        configSource: loaded.configSource,
        error: null,
        issues: [],
      };
    } catch (error: unknown) {
      if (error instanceof ConfigValidationError) {
        configCheck = {
          ok: false,
          configPath: options.configPath ?? null,
          configSource:
            options.botDir !== undefined
              ? 'bot'
              : options.configPath !== undefined
                ? 'explicit'
                : 'none',
          error: error.message,
          issues: error.issues,
        };
      } else {
        configCheck = {
          ok: false,
          configPath: options.configPath ?? null,
          configSource:
            options.botDir !== undefined
              ? 'bot'
              : options.configPath !== undefined
                ? 'explicit'
                : 'none',
          error: getErrorMessage(error),
          issues: [],
        };
      }
    }
  }

  const cwd = options.cwd ?? process.cwd();
  const pathImpl = resolveDoctorFsPathImpl(
    platform,
    options.botDir,
    options.configPath,
    loadedBotDir ?? undefined,
    loadedConfig?.qqbot.secretFile,
    cwd,
    options.homeDir,
  );
  const fallbackBotDir =
    options.botDir !== undefined && options.botDir.trim().length > 0
      ? pathImpl.resolve(cwd, expandHomePath(options.botDir.trim(), platform, options.homeDir))
      : null;

  const targetDataDir =
    loadedConfig !== null
      ? loadedConfig.store.dataDir
      : fallbackBotDir !== null
        ? pathImpl.join(fallbackBotDir, 'data')
        : resolveDefaultDataDir({
            platform,
            env,
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          });

  const dataDirCheck =
    loadedConfig === null && fallbackBotDir !== null && !existsSync(fallbackBotDir)
      ? {
          path: targetDataDir,
          writable: false,
          error: `bot 目录不存在 (${fallbackBotDir})`,
        }
      : await checkDataDirWritable(targetDataDir);

  let botCheck: DoctorBotCheckResult | null = null;
  if (options.botDir !== undefined) {
    const botDirPath = loadedBotDir ?? fallbackBotDir ?? options.botDir;
    const warnings: string[] = [];
    let botError: string | null = null;
    let botExtensions: DoctorBotExtensionStatus[] | undefined;
    const extCandidate = loadedExtensionsPath ?? pathImpl.join(botDirPath, 'extensions.yaml');
    let extResolved: string | null = existsSync(extCandidate) ? extCandidate : null;

    if (!existsSync(botDirPath)) {
      botError = `bot 目录不存在: ${botDirPath}`;
      extResolved = null;
    } else if (extResolved === null) {
      warnings.push('缺少 extensions.yaml 占位文件');
    } else {
      const yamlRes = await loadExtensionsYaml(extResolved, {
        botDir: botDirPath,
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        platform,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      });
      if (yamlRes.fatal !== undefined) {
        botError = `${sanitizeExtensionOutputText(yamlRes.fatal)} (${extResolved})`;
      } else {
        for (const entryErr of yamlRes.errors) {
          const safeId =
            entryErr.id !== undefined ? ` (${sanitizeExtensionOutputText(entryErr.id, 32)})` : '';
          warnings.push(
            `extensions.yaml 条目 [${entryErr.index}]${safeId} 无效: ${sanitizeExtensionOutputText(entryErr.message, 200)}`,
          );
        }

        const dbPath = pathImpl.join(targetDataDir, `${APP_SLUG}.db`);
        const approvalsRes = await readExtensionApprovalsReadOnly(dbPath);
        const botPlatform = resolveAdapterPlatform(loadedConfig?.adapter);

        if (!approvalsRes.ok) {
          warnings.push(
            `无法读取确认记录 (${sanitizeExtensionOutputText(approvalsRes.reason, 160)})`,
          );
          const builtinEntries = yamlRes.entries.filter((entry) => entry.source.kind === 'builtin');
          const partialResolved = await resolveExtensions({
            platform: botPlatform,
            entries: builtinEntries,
            listApprovals: () => Promise.resolve([]),
            ...(options.builtins !== undefined ? { builtins: options.builtins } : {}),
          });
          const builtinById = new Map(partialResolved.extensions.map((ext) => [ext.id, ext]));

          botExtensions = yamlRes.entries.map((entry) => {
            const resolvedBuiltin = builtinById.get(entry.id);
            if (resolvedBuiltin !== undefined) {
              return {
                id: sanitizeExtensionOutputText(resolvedBuiltin.id, 32),
                status: resolvedBuiltin.status,
                active: resolvedBuiltin.active,
                ...(resolvedBuiltin.reason !== undefined
                  ? { reason: sanitizeExtensionOutputText(resolvedBuiltin.reason, 200) }
                  : {}),
              };
            }
            if (!entry.enabled) {
              return {
                id: sanitizeExtensionOutputText(entry.id, 32),
                status: 'disabled',
                active: false,
                reason: '扩展已在配置中禁用',
              };
            }
            return {
              id: sanitizeExtensionOutputText(entry.id, 32),
              status: 'approvals_unreadable',
              active: false,
              reason: '无法读取确认记录',
            };
          });
        } else {
          const resolved = await resolveExtensions({
            platform: botPlatform,
            entries: yamlRes.entries,
            listApprovals: toExtensionApprovalsListFn(approvalsRes.approvals),
            readManifest: (dir, id) => loadExtensionManifest(dir, { expectedId: id, platform }),
            ...(options.builtins !== undefined ? { builtins: options.builtins } : {}),
          });

          botExtensions = resolved.extensions.map((ext) => ({
            id: sanitizeExtensionOutputText(ext.id, 32),
            status: ext.status,
            active: ext.active,
            ...(ext.reason !== undefined
              ? { reason: sanitizeExtensionOutputText(ext.reason, 200) }
              : {}),
          }));

          for (const ext of resolved.extensions) {
            const safeId = sanitizeExtensionOutputText(ext.id, 32);
            switch (ext.status) {
              case 'manifest_error':
                warnings.push(
                  `扩展 "${safeId}" 清单无效，将不会加载: ${sanitizeExtensionOutputText(ext.reason ?? '未知错误', 200)}`,
                );
                break;
              case 'unknown_builtin':
                warnings.push(`扩展 "${safeId}" 是未知的内置扩展，将不会加载`);
                break;
              case 'unapproved':
                warnings.push(
                  `扩展 "${safeId}" 已启用但尚未确认，在执行 ${APP_SLUG} ext approve ${safeId} 前将不会加载`,
                );
                break;
              case 'hash_changed':
                warnings.push(
                  `扩展 "${safeId}" 清单已变更，在重新执行 ${APP_SLUG} ext approve ${safeId} 前将不会加载`,
                );
                break;
              case 'builtin':
              case 'approved':
              case 'disabled':
                break;
            }

            if (
              ext.status === 'approved' &&
              ext.source.kind === 'path' &&
              ext.manifest !== undefined
            ) {
              // Read-only preflight only: createWorkDir=false never creates directories or files.
              const preflight = await prepareExtensionLaunch({
                manifest: ext.manifest,
                extensionDir: ext.source.resolvedDir,
                dataDir: targetDataDir,
                botDir: botDirPath,
                env: ext.env,
                knownSecrets: [],
                createWorkDir: false,
                platform,
              });
              if (!preflight.ok) {
                warnings.push(
                  `扩展 "${safeId}" 启动预检失败，实际加载时会被跳过: ${sanitizeExtensionOutputText(preflight.reason, 200)}`,
                );
              }
            }
          }
        }

        if (loadedConfig !== null) {
          const anyExtensionEnabled = yamlRes.entries.some((entry) => entry.enabled);
          if (anyExtensionEnabled && loadedConfig.tools.enabled !== true) {
            warnings.push(
              `extensions.yaml 中启用了扩展，但配置里 tools.enabled 不是 true，扩展不会加载（需以 ${APP_SLUG} run --bot 启动并设置 tools.enabled: true）`,
            );
          }
          for (const entry of yamlRes.entries) {
            if (!entry.enabled || entry.source.kind !== 'builtin' || entry.id !== 'web-search') {
              continue;
            }
            const search = loadedConfig.search;
            if (search === undefined) {
              warnings.push(
                '启用了内置扩展 "web-search"，但配置里没有 search 配置节，联网搜索不会加载',
              );
              continue;
            }
            if (search.secretEnv !== undefined) {
              const value = env[search.secretEnv];
              if (typeof value !== 'string' || value.trim().length === 0) {
                warnings.push(
                  '启用了内置扩展 "web-search"，但 search.secretEnv 指向的环境变量未设置或为空，联网搜索不会加载',
                );
              }
              continue;
            }
            if (search.secretFile !== undefined) {
              try {
                // Read-only check of the key file; the file content never enters the report.
                await resolveSecret({
                  filePath: search.secretFile,
                  ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
                  env,
                  platform,
                  ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
                  label: '搜索服务 API Key',
                });
              } catch {
                warnings.push(
                  '启用了内置扩展 "web-search"，但 search.secretFile 无法读取，联网搜索不会加载',
                );
              }
              continue;
            }
            // Neither source is configured: the runtime degrades by skipping web-search.
            warnings.push(
              '启用了内置扩展 "web-search"，但 search 未配置 secretEnv 或 secretFile，联网搜索不会加载',
            );
          }
        }
      }
    }

    botCheck = {
      ok: botError === null,
      botDir: botDirPath,
      extensionsPath: extResolved,
      ...(botExtensions !== undefined ? { extensions: botExtensions } : {}),
      warnings,
      error: botError,
    };
  }

  let groupsCheck: DoctorGroupsCheckResult | null = null;
  let qqbotCheck: DoctorQqbotCheckResult | null = null;
  let secretFileCheck: DoctorSecretFileCheckResult | null = null;
  let personaCheck: DoctorPersonaCheckResult | null = null;
  let budgetCheck: DoctorBudgetCheckResult | null = null;
  let behaviorCheck: DoctorBehaviorCheckResult | null = null;
  let adminCheck: DoctorAdminCheckResult | null = null;
  let toolsCheck: DoctorToolsCheckResult | null = null;

  if (loadedConfig !== null) {
    const allowlist = [...loadedConfig.groups.allowlist];
    const allowAllQqbotGroups =
      loadedConfig.adapter === 'qqbot' && loadedConfig.qqbot.allowAllGroups;
    groupsCheck =
      allowlist.length === 0 && !allowAllQqbotGroups
        ? {
            ok: false,
            allowlist,
            allowAllGroups: false,
            warnings: [
              loadedConfig.qqbot.allowAllGroups
                ? 'qqbot.allowAllGroups=true 仅对官方 qqbot 适配器生效；当前 adapter=sim 且 groups.allowlist 为空，run 将拒绝启动；请在配置文件中添加至少一个群号或切换 adapter=qqbot'
                : '群白名单 groups.allowlist 为空（默认拒绝所有群），run 将拒绝启动；请在配置文件中添加至少一个群号',
            ],
            error: 'groups.allowlist 为空',
          }
        : {
            ok: true,
            allowlist,
            allowAllGroups: allowAllQqbotGroups,
            warnings: [],
            error: null,
          };

    if (loadedConfig.adapter === 'qqbot' || loadedConfig.qqbot.enabled) {
      const qqbotCfg = loadedConfig.qqbot;
      const qqWarnings: string[] = [];
      let qqError: string | null = null;
      const cleanAppId = qqbotCfg.appId.trim();
      if (cleanAppId.length === 0) {
        qqError = 'qqbot.appId 不能为空';
      }

      let secretValue: string | null = null;
      let secretSource: string | null;
      let secretReadable: boolean;
      let secretPermissionOk = true;
      let secretPermissionVerified = true;
      let secretAclStatus: DoctorQqbotCheckResult['secretAclStatus'] = 'ok';
      let resolvedSecretFilePath: string | undefined;
      try {
        const resolved = await resolveSecret({
          ...(qqbotCfg.secretEnv !== undefined ? { envVar: qqbotCfg.secretEnv } : {}),
          ...(qqbotCfg.secretFile !== undefined ? { filePath: qqbotCfg.secretFile } : {}),
          cwd: loadedBotDir ?? cwd,
          env,
          platform,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          label: 'QQ Bot AppSecret',
        });
        secretValue = resolved.value;
        secretSource = resolved.originLabel;
        resolvedSecretFilePath = resolved.resolvedPath;
        secretReadable = true;
        if (resolved.source === 'env') {
          if (platform === 'win32') {
            secretAclStatus = 'env';
          }
        } else if (platform === 'win32') {
          secretPermissionVerified = false;
          secretAclStatus = 'windows_unverified';
        }
        if (resolved.warnings.length > 0) {
          secretPermissionOk = false;
          secretAclStatus = 'non_compliant';
          const repair = formatSetSecretRepairAction({
            ...(resolvedSecretFilePath !== undefined ? { filePath: resolvedSecretFilePath } : {}),
            botDir: loadedBotDir,
            pathImpl,
            platform,
          });
          for (const w of resolved.warnings) {
            const enhanced =
              repair.command !== null
                ? `${w}，或使用 ${repair.command} 重新写入`
                : `${w}；${repair.text}`;
            qqWarnings.push(enhanced);
            if (qqError === null) {
              qqError = enhanced;
            }
          }
        }
      } catch (error: unknown) {
        secretReadable = false;
        secretAclStatus = 'non_compliant';
        secretSource =
          qqbotCfg.secretEnv !== undefined
            ? `env:${qqbotCfg.secretEnv}`
            : qqbotCfg.secretFile !== undefined
              ? `file:${qqbotCfg.secretFile}`
              : null;
        if (qqbotCfg.secretFile !== undefined) {
          resolvedSecretFilePath = pathImpl.resolve(
            loadedBotDir ?? cwd,
            expandHomePath(qqbotCfg.secretFile, platform, options.homeDir),
          );
        }
        if (qqError === null) {
          const baseErr = getErrorMessage(error);
          if (resolvedSecretFilePath !== undefined) {
            const repair = formatSetSecretRepairAction({
              filePath: resolvedSecretFilePath,
              botDir: loadedBotDir,
              pathImpl,
              platform,
            });
            qqError =
              repair.command !== null
                ? `${baseErr}（请运行 ${repair.command} 安全写入密钥文件）`
                : `${baseErr}（${repair.text}）`;
          } else {
            qqError = baseErr;
          }
        }
      }

      if (resolvedSecretFilePath !== undefined) {
        const parentCheck = await inspectSecretsParentDirPermission({
          resolvedFilePath: resolvedSecretFilePath,
          platform,
          pathImpl,
          botDir: loadedBotDir,
        });
        if (!parentCheck.ok && parentCheck.warning !== null) {
          qqWarnings.push(parentCheck.warning);
        }
      }

      if (allowlist.some((id) => /^\d{5,15}$/.test(id))) {
        qqWarnings.push(
          `groups.allowlist 含纯数字 ID；官方 QQ Bot 必须填写 group_openid（可用 ${APP_SLUG} qqbot-probe --app-id ${cleanAppId || '<AppID>'} --secret-file <密钥文件> --list-groups 获取）`,
        );
      }

      if (qqbotCfg.intents !== QQBOT_INTENT_GROUP_AND_C2C_EVENT) {
        qqWarnings.push(
          `qqbot.intents (${formatQqbotIntentsSummary(qqbotCfg.intents)}) 非默认 GROUP_AND_C2C_EVENT(1<<25)，请确认开放平台已授予相应事件权限`,
        );
      }

      let onlineChecked = false;
      let tokenReachable: boolean | null = null;
      let tokenLatencyMs: number | undefined;

      if (options.online === true && cleanAppId.length > 0 && secretValue !== null) {
        onlineChecked = true;
        const apiBaseUrl =
          options.qqbotUnsafeApiBaseUrlForTests ??
          (qqbotCfg.sandbox ? SANDBOX_QQBOT_API_BASE_URL : DEFAULT_QQBOT_API_BASE_URL);
        let allowLoopback = false;
        if (options.qqbotUnsafeApiBaseUrlForTests !== undefined) {
          try {
            allowLoopback = isLoopbackHostname(
              new URL(options.qqbotUnsafeApiBaseUrlForTests).hostname,
            );
          } catch {
            allowLoopback = false;
          }
        }

        const tokenSecrets = new Set<string>([secretValue, encodeURIComponent(secretValue)]);
        const start = performance.now();
        try {
          const httpClient = new QqbotHttpClient({
            apiBaseUrl,
            ...(allowLoopback ? { allowLoopbackForTests: true } : {}),
            allowedEndpoints: ALLOWED_QQBOT_READONLY_HTTP_CALLS,
            timeoutMs: probeTimeoutMs,
            ...(options.qqbotFetchFn !== undefined ? { fetchFn: options.qqbotFetchFn } : {}),
            getSecrets: () => [...tokenSecrets],
          });

          const responseData = await httpClient.requestJson('POST', QQBOT_ACCESS_TOKEN_PATH, {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              appId: cleanAppId,
              clientSecret: secretValue,
            }),
          });
          tokenLatencyMs = Math.max(0, Math.round(performance.now() - start));

          const dataObj =
            typeof responseData === 'object' &&
            responseData !== null &&
            !Array.isArray(responseData)
              ? (responseData as Record<string, unknown>)
              : null;
          const accessToken =
            typeof dataObj?.['access_token'] === 'string' ? dataObj['access_token'].trim() : '';
          if (accessToken.length > 0) {
            tokenSecrets.add(accessToken);
            tokenSecrets.add(encodeURIComponent(accessToken));
          }
          const bizCode =
            typeof dataObj?.['code'] === 'number'
              ? dataObj['code']
              : typeof dataObj?.['err_code'] === 'number'
                ? dataObj['err_code']
                : undefined;
          if (bizCode !== undefined && bizCode !== 0) {
            tokenReachable = false;
            const bizMsg =
              typeof dataObj?.['message'] === 'string'
                ? scrubSecrets(dataObj['message'], [...tokenSecrets])
                : '';
            if (qqError === null) {
              qqError = `取令牌失败 (code=${bizCode}${bizMsg.length > 0 ? `: ${bizMsg}` : ''})`;
            }
          } else if (accessToken.length === 0) {
            tokenReachable = false;
            if (qqError === null) {
              qqError = '取令牌响应缺少有效 access_token';
            }
          } else {
            tokenReachable = true;
          }
        } catch (error: unknown) {
          tokenLatencyMs = Math.max(0, Math.round(performance.now() - start));
          tokenReachable = false;
          const rawMsg =
            error instanceof QqbotHttpError
              ? `${error.message}${error.errCode !== undefined ? ` (err_code=${error.errCode})` : ''}`
              : extractNetworkErrorDetail(error, probeTimeoutMs, [...tokenSecrets]);
          const safeMsg = scrubSecrets(rawMsg, [...tokenSecrets]);
          if (qqError === null) {
            qqError = `取令牌连通性检查失败: ${safeMsg}`;
          }
        }
      }

      qqbotCheck = {
        ok: qqError === null,
        enabled: loadedConfig.adapter === 'qqbot' || qqbotCfg.enabled,
        appId: cleanAppId,
        secretSource,
        secretReadable,
        secretPermissionOk,
        secretPermissionVerified,
        secretAclStatus,
        intents: qqbotCfg.intents,
        allowSend: qqbotCfg.allowSend,
        allowAllGroups: qqbotCfg.allowAllGroups,
        sendMode: qqbotCfg.sendMode,
        proactivePerGroupDaily: qqbotCfg.proactivePerGroupDaily,
        onlineChecked,
        tokenReachable,
        ...(tokenLatencyMs !== undefined ? { tokenLatencyMs } : {}),
        warnings: qqWarnings,
        error: qqError,
      };
    } else if (loadedConfig.qqbot.secretFile !== undefined) {
      const rawSecretFile = loadedConfig.qqbot.secretFile;
      const resolvedFilePath = pathImpl.resolve(
        loadedBotDir ?? cwd,
        expandHomePath(rawSecretFile, platform, options.homeDir),
      );
      const repair = formatSetSecretRepairAction({
        filePath: resolvedFilePath,
        botDir: loadedBotDir,
        pathImpl,
        platform,
      });
      const secretWarnings: string[] = [];
      let secretReadable: boolean;
      let secretPermissionOk = true;
      const permissionVerified = platform !== 'win32';

      try {
        const resolved = await resolveSecret({
          filePath: rawSecretFile,
          cwd: loadedBotDir ?? cwd,
          env,
          platform,
          ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
          label: 'QQ Bot AppSecret',
        });
        secretReadable = true;
        if (resolved.warnings.length > 0) {
          secretPermissionOk = false;
          for (const w of resolved.warnings) {
            secretWarnings.push(
              repair.command !== null
                ? `${w}，或使用 ${repair.command} 重新写入`
                : `${w}；${repair.text}`,
            );
          }
        }
      } catch (error: unknown) {
        secretReadable = false;
        secretWarnings.push(
          repair.command !== null
            ? `${getErrorMessage(error)}（请运行 ${repair.command} 安全写入密钥文件）`
            : `${getErrorMessage(error)}（${repair.text}）`,
        );
      }

      const parentCheck = await inspectSecretsParentDirPermission({
        resolvedFilePath,
        platform,
        pathImpl,
        botDir: loadedBotDir,
      });
      if (!parentCheck.ok && parentCheck.warning !== null) {
        secretWarnings.push(parentCheck.warning);
      }

      secretFileCheck = {
        filePath: resolvedFilePath,
        readable: secretReadable,
        permissionOk: secretPermissionOk,
        permissionVerified,
        parentDirPermissionOk: parentCheck.ok,
        warnings: secretWarnings,
      };
    }

    try {
      const loadedPersona = await loadPersona({ config: loadedConfig });
      const systemPrompt = buildSystemPrompt(loadedPersona);
      const chatSlot = loadedConfig.llm.slots.chat;
      const fitCheck = trimContextHistory([], {
        contextWindow: chatSlot.contextWindow,
        maxOutputTokens: chatSlot.maxOutputTokens,
        systemPrompt,
        tools: RESPONDER_TOOLS,
        overheadTokens: 160,
      });
      if (!fitCheck.fits) {
        personaCheck = {
          ok: false,
          source: loadedPersona.source,
          name: loadedPersona.name,
          fitsContextWindow: false,
          error: `人设与系统提示词超出 chat 槽位上下文窗口 (${chatSlot.contextWindow} tokens)`,
        };
      } else {
        personaCheck = {
          ok: true,
          source: loadedPersona.source,
          name: loadedPersona.name,
          fitsContextWindow: true,
          error: null,
        };
      }
    } catch (error: unknown) {
      personaCheck = {
        ok: false,
        source: loadedConfig.persona.file ?? 'builtin',
        name: null,
        fitsContextWindow: false,
        error: getErrorMessage(error),
      };
    }

    const budgetWarnings: string[] = [];
    const { budget } = loadedConfig;
    const chatSlot = loadedConfig.llm.slots.chat;
    if (budget.perGroupDailyTokens !== null && budget.perGroupDailyTokens > budget.dailyTokens) {
      budgetWarnings.push(
        `perGroupDailyTokens (${budget.perGroupDailyTokens}) 大于全局 dailyTokens (${budget.dailyTokens})`,
      );
    }
    if (budget.staleReservationMs < loadedConfig.behavior.turnTimeoutMs * 2) {
      budgetWarnings.push(
        `staleReservationMs (${budget.staleReservationMs}ms) 小于两倍 turnTimeoutMs (${loadedConfig.behavior.turnTimeoutMs * 2}ms)`,
      );
    }
    const minBudgetNeeded = chatSlot.maxOutputTokens + 1;
    const budgetError =
      budget.dailyTokens < minBudgetNeeded
        ? `dailyTokens (${budget.dailyTokens}) 小于单次输出预留 (${chatSlot.maxOutputTokens})`
        : budget.perGroupDailyTokens !== null && budget.perGroupDailyTokens < minBudgetNeeded
          ? `perGroupDailyTokens (${budget.perGroupDailyTokens}) 小于单次输出预留 (${chatSlot.maxOutputTokens})`
          : null;

    budgetCheck = {
      ok: budgetError === null,
      dailyTokens: budget.dailyTokens,
      perGroupDailyTokens: budget.perGroupDailyTokens,
      reservedForMentionsRatio: budget.reservedForMentionsRatio,
      degradeAction: budget.degradeAction,
      warnings: budgetWarnings,
      error: budgetError,
    };

    const adminWarnings: string[] = [];
    const seenAdmins = new Set<string>();
    const duplicateAdmins: string[] = [];
    for (const principal of loadedConfig.admin.users) {
      const key = `${principal.platform}:${principal.userId}`;
      if (seenAdmins.has(key)) {
        duplicateAdmins.push(key);
      } else {
        seenAdmins.add(key);
      }
    }
    if (duplicateAdmins.length > 0) {
      adminWarnings.push(`存在重复管理员配置: ${duplicateAdmins.join(', ')}`);
    }
    const knownBotSet = new Set(loadedConfig.behavior.knownBotIds);
    for (const principal of readDynamicAdminPrincipalsSync(targetDataDir)) {
      if (principal.platform === 'sim' && principal.userId.startsWith(SIM_NICK_USER_ID_PREFIX)) {
        continue;
      }
      if (knownBotSet.has(principal.userId)) {
        continue;
      }
      seenAdmins.add(`${principal.platform}:${principal.userId}`);
    }
    if (seenAdmins.size === 0) {
      adminWarnings.push('未配置管理员账号，群内管理指令暂不可用');
    }
    const botAdminIds = loadedConfig.admin.users
      .filter((p) => knownBotSet.has(p.userId))
      .map((p) => p.userId);
    if (botAdminIds.length > 0) {
      adminWarnings.push(
        `管理员条目不得为机器人账号（请勿将机器人 openid/knownBotIds 列入 admin.users: ${botAdminIds.join(', ')}）`,
      );
    }
    const hasSimNickAdmin = loadedConfig.admin.users.some(
      (p) => p.platform === 'sim' && p.userId.startsWith(SIM_NICK_USER_ID_PREFIX),
    );
    const adminError = hasSimNickAdmin
      ? `sim 管理员不能使用 ${SIM_NICK_USER_ID_PREFIX} 前缀（昵称推导 ID 无法触发管理员指令，请改用显式 userId）`
      : null;
    adminCheck = {
      ok: adminError === null,
      adminCount: seenAdmins.size,
      commandPrefix: loadedConfig.admin.commandPrefix,
      warnings: adminWarnings,
      error: adminError,
    };

    behaviorCheck = {
      activity: loadedConfig.behavior.activity,
      allowReplyToBots: loadedConfig.behavior.allowReplyToBots,
      mentionQuota: loadedConfig.behavior.mentionQuota,
      botMentionQuota: loadedConfig.behavior.botMentionQuota,
      botReplyMaxPerMinute: loadedConfig.behavior.botReplyMaxPerMinute,
      botReplyMaxPerHour: loadedConfig.behavior.botReplyMaxPerHour,
      botReplyGlobalMaxPerMinute: loadedConfig.behavior.botReplyGlobalMaxPerMinute,
      botReplyGlobalMaxPerHour: loadedConfig.behavior.botReplyGlobalMaxPerHour,
      speakerReplyLoopBreaker: loadedConfig.behavior.speakerReplyLoopBreaker,
      dailyMaxMessages: loadedConfig.send.dailyMaxMessages,
      accountPerMinute: loadedConfig.send.accountPerMinute,
      groupPerMinute: loadedConfig.send.groupPerMinute,
    };

    const chatProtocolMode = resolveSlotProtocolMode(loadedConfig, 'chat');
    const toolsCfg = loadedConfig.tools;
    const toolsWarnings: string[] = [];
    let registeredToolsCount = 0;
    if (toolsCfg.enabled) {
      const probeRegistry = new ToolRegistry({ config: toolsCfg });
      registeredToolsCount = probeRegistry.listTools().length;
      await probeRegistry.close();
      if (registeredToolsCount === 0) {
        toolsWarnings.push('尚无可用工具');
      }
      if (chatProtocolMode === 'json') {
        toolsWarnings.push('chat 槽位当前为 json 协议模式，第一阶段不开放信息类工具');
      }
    }
    toolsCheck = {
      enabled: toolsCfg.enabled,
      protocolMode: chatProtocolMode,
      registeredToolsCount,
      maxRounds: toolsCfg.maxRounds,
      maxCallsPerRound: toolsCfg.maxCallsPerRound,
      allowOnProactive: toolsCfg.allowOnProactive,
      dailyMaxCalls: toolsCfg.dailyMaxCalls,
      timeoutMs: toolsCfg.timeoutMs,
      maxResultBytes: toolsCfg.maxResultBytes,
      maxCallsPerMinute: toolsCfg.maxCallsPerMinute,
      warnings: toolsWarnings,
    };
  }

  const providers =
    loadedConfig !== null
      ? await Promise.all(
          loadedConfig.llm.providers.map((provider) =>
            probeProviderReachability(provider, probeTimeoutMs),
          ),
        )
      : [];

  let visionCheck: DoctorVisionCheckResult | null = null;
  if (options.vision === true && loadedConfig !== null) {
    const providerSecrets = loadedConfig.llm.providers.flatMap((p) => [
      p.apiKey,
      ...collectUrlSecrets(p.baseUrl),
      ...Object.entries(p.headers ?? {}).flatMap(([k, v]) => [
        v,
        ...extractHeaderSecretTokens(k, v),
      ]),
    ]);
    const visionClient =
      options.visionLlmClient ??
      createLlmClientForSlot(loadedConfig, 'vision', {
        timeoutMs: loadedConfig.media.vision.timeoutMs,
      });
    visionCheck = await runVisionSlotProbe({
      config: loadedConfig,
      visionClient,
      showOutput: options.showOutput === true,
      secrets: providerSecrets,
    });
  }

  const allProvidersReachable = providers.length > 0 && providers.every((p) => p.reachable);

  let memoryCheck: DoctorMemoryCheckResult | null = null;
  if (loadedConfig !== null) {
    const memoryConfig = loadedConfig.memory;
    const memorySlot = loadedConfig.llm.slots.memory;
    const slotProvider = memorySlot?.provider ?? loadedConfig.llm.slots.chat.provider;
    const slotModel = memorySlot?.model ?? loadedConfig.llm.slots.chat.model;
    const providerExists = loadedConfig.llm.providers.some(
      (provider) => provider.name === slotProvider,
    );
    const probedProvider = providers.find((provider) => provider.name === slotProvider);
    const memoryWarnings: string[] = [];
    if (memoryConfig.enabled) {
      if (memorySlot === undefined) {
        memoryWarnings.push('未单独配置 llm.slots.memory，将复用 chat 槽位');
      }
      if (!memoryConfig.privacyFilter) {
        memoryWarnings.push('已关闭 memory.privacyFilter（宿主隐私过滤）');
      }
      if (memoryConfig.profiles.enabled) {
        memoryWarnings.push('已开启成员备注（profiles.enabled=true）');
      }
    }
    memoryCheck = {
      enabled: memoryConfig.enabled,
      profilesEnabled: memoryConfig.profiles.enabled,
      privacyFilter: memoryConfig.privacyFilter,
      usesDedicatedSlot: memorySlot !== undefined,
      slotProvider,
      slotModel,
      providerReachable: probedProvider === undefined ? null : probedProvider.reachable,
      hourlyMaxTokens: memoryConfig.hourlyMaxTokens,
      maxJobInputTokens: memoryConfig.maxJobInputTokens,
      minNewMessages: memoryConfig.summary.minNewMessages,
      minIntervalMinutes: memoryConfig.summary.minIntervalMinutes,
      expireDays: memoryConfig.profiles.expireDays,
      ok:
        !memoryConfig.enabled ||
        (providerExists && (probedProvider === undefined || probedProvider.reachable)),
      warnings: memoryWarnings,
    };
  }
  const ok =
    environment.nodeVersionSupported &&
    environment.sqliteAvailable &&
    environment.fts5Available &&
    configCheck.ok &&
    (botCheck?.ok ?? true) &&
    dataDirCheck.writable &&
    (groupsCheck?.ok ?? false) &&
    (qqbotCheck?.ok ?? true) &&
    (personaCheck?.ok ?? false) &&
    (budgetCheck?.ok ?? false) &&
    (adminCheck?.ok ?? false) &&
    allProvidersReachable &&
    (memoryCheck?.ok ?? true) &&
    (visionCheck?.ok ?? true);

  return {
    environment,
    config: configCheck,
    bot: botCheck,
    dataDir: dataDirCheck,
    groups: groupsCheck,
    qqbot: qqbotCheck,
    secretFile: secretFileCheck,
    persona: personaCheck,
    budget: budgetCheck,
    behavior: behaviorCheck,
    admin: adminCheck,
    tools: toolsCheck,
    memory: memoryCheck,
    providers,
    vision: visionCheck,
    ok,
  };
}

export function formatDoctorReport(result: DoctorCheckResult): string {
  const nodeStatus = result.nodeVersionSupported
    ? `${result.nodeVersion} (满足 ${result.requiredNodeRange})`
    : `${result.nodeVersion} (不满足要求: 需要 ${result.requiredNodeRange})`;

  const sqliteStatus = result.sqliteAvailable
    ? `可用${result.sqliteVersion ? ` (SQLite ${result.sqliteVersion})` : ''}`
    : `不可用${result.sqliteError ? ` (${result.sqliteError})` : ''}`;

  const fts5Status = result.fts5Available
    ? '可用'
    : `不可用${result.fts5Error ? ` (${result.fts5Error})` : ''}`;

  return [
    `${APP_NAME} 环境自检 (doctor)`,
    `- Node.js 版本: ${nodeStatus}`,
    `- 运行平台: ${result.platform} (${result.arch})`,
    `- node:sqlite: ${sqliteStatus}`,
    `- SQLite FTS5: ${fts5Status}`,
  ].join('\n');
}

export function formatFullDoctorReport(report: DoctorFullReport): string {
  const lines: string[] = [formatDoctorReport(report.environment)];

  if (report.config.ok) {
    const location = report.config.configPath ?? '仅环境变量';
    lines.push(`- 配置文件与校验: 通过 (${location})`);
  } else {
    lines.push(`- 配置文件与校验: 失败 (${report.config.error ?? '未知错误'})`);
  }

  if (report.bot !== null) {
    const warnSuffix =
      report.bot.warnings.length > 0 ? ` [警告: ${report.bot.warnings.join('; ')}]` : '';
    if (report.bot.ok) {
      lines.push(
        `- Bot 目录 (bot): 通过 (${report.bot.botDir}, extensions=${report.bot.extensionsPath ?? '未创建'})${warnSuffix}`,
      );
    } else {
      lines.push(`- Bot 目录 (bot): 失败 (${report.bot.error ?? '未知错误'})${warnSuffix}`);
    }
    if (report.bot.extensions !== undefined && report.bot.extensions.length > 0) {
      for (const ext of report.bot.extensions) {
        const statusText =
          ext.status === 'approvals_unreadable'
            ? '无法读取确认记录'
            : formatExtensionStatusLabel(ext.status);
        const reasonPart = ext.reason !== undefined ? ` (${ext.reason})` : '';
        lines.push(
          `  * 扩展 ${ext.id}: 状态=${statusText}, active=${ext.active ? '是' : '否'}${reasonPart}`,
        );
      }
    }
  }

  lines.push(
    report.dataDir.writable
      ? `- dataDir 可写: 可写 (${report.dataDir.path})`
      : `- dataDir 可写: 不可写 (${report.dataDir.path}, ${report.dataDir.error ?? '未知错误'})`,
  );

  if (!report.config.ok) {
    lines.push('- 群白名单 (groups.allowlist): 跳过（请先修复配置）');
    lines.push('- 人设配置 (persona): 跳过（请先修复配置）');
    lines.push('- 每日预算 (budget): 跳过（请先修复配置）');
    lines.push('- 管理员配置 (admin): 跳过（请先修复配置）');
    lines.push('- 工具调用 (tools): 跳过（请先修复配置）');
    lines.push('- 群聊记忆 (memory): 跳过（请先修复配置）');
    lines.push('- LLM 提供方连通性: 跳过（请先修复配置）');
  } else {
    if (report.groups !== null) {
      const allowlistDisplay =
        report.groups.allowAllGroups === true
          ? '(空；qqbot.allowAllGroups=true 全群动态接入)'
          : report.groups.allowlist.length > 0
            ? report.groups.allowlist.join(', ')
            : '(空)';
      const warnSuffix =
        report.groups.warnings.length > 0 ? ` [警告: ${report.groups.warnings.join('; ')}]` : '';
      lines.push(`- 群白名单 (groups.allowlist): 当前生效白名单: ${allowlistDisplay}${warnSuffix}`);
    }

    if (report.qqbot !== null) {
      const qqbotReport = report.qqbot;
      const proactiveDailyText =
        qqbotReport.proactivePerGroupDaily !== null
          ? `${qqbotReport.proactivePerGroupDaily}条/群/天`
          : '不限(平台仍限1000条/群/天)';
      const modeText = qqbotReport.allowSend
        ? qqbotReport.sendMode === 'free'
          ? `可发送 (sendMode=${qqbotReport.sendMode}, 主动单群每日=${proactiveDailyText})`
          : `可发送 (sendMode=${qqbotReport.sendMode})`
        : '严格只读 (allowSend=false)';
      const groupScopeText = qqbotReport.allowAllGroups
        ? '全群动态接入(allowAllGroups=true)'
        : '白名单(groups.allowlist)';
      const permText = !qqbotReport.secretReadable
        ? '未读取'
        : qqbotReport.secretAclStatus === 'windows_unverified' ||
            qqbotReport.secretPermissionVerified === false
          ? 'Windows 下无法验证 ACL，请手动确认'
          : qqbotReport.secretAclStatus === 'env'
            ? '来自环境变量'
            : qqbotReport.secretPermissionOk
              ? '权限合规'
              : '权限不合规';
      const tokenText = !qqbotReport.onlineChecked
        ? '未联网检查（加 --online 可执行一次只读取令牌连通性检查）'
        : qqbotReport.tokenReachable === true
          ? `取令牌连通成功 (${qqbotReport.tokenLatencyMs ?? 0}ms)`
          : '取令牌连通失败';
      const warnSuffix =
        qqbotReport.warnings.length > 0 ? ` [警告: ${qqbotReport.warnings.join('; ')}]` : '';
      if (qqbotReport.ok) {
        lines.push(
          `- 官方 QQ Bot (qqbot): 通过 (appId=${qqbotReport.appId}, AppSecret来源=${qqbotReport.secretSource ?? '未知'}, ${permText}, 模式=${modeText}, 群范围=${groupScopeText}, intents=${formatQqbotIntentsSummary(qqbotReport.intents)}, ${tokenText})${warnSuffix}`,
        );
      } else {
        lines.push(
          `- 官方 QQ Bot (qqbot): 失败 (${qqbotReport.error ?? '未知错误'}; appId=${qqbotReport.appId || '(空)'}, AppSecret来源=${qqbotReport.secretSource ?? '未知'}, ${permText}, 群范围=${groupScopeText}, ${tokenText})${warnSuffix}`,
        );
      }
      lines.push(
        '  * 合规提醒: 官方服务协议要求 AIGC 机器人所用大模型完成国内备案并有内容过滤，合规责任由部署与运营方自行确认',
      );
    }

    if (report.secretFile !== null) {
      const sf = report.secretFile;
      const statusText = !sf.readable
        ? '不可用'
        : sf.permissionVerified === false
          ? 'Windows 下无法验证 ACL，请手动确认'
          : sf.permissionOk && sf.parentDirPermissionOk
            ? '权限合规'
            : '权限待收紧';
      const warnSuffix = sf.warnings.length > 0 ? ` [警告: ${sf.warnings.join('; ')}]` : '';
      lines.push(`- 密钥文件 (qqbot.secretFile): ${statusText} (${sf.filePath})${warnSuffix}`);
    }

    if (report.persona !== null) {
      const sourceLabel =
        report.persona.source === 'builtin' ? '内置默认人设' : report.persona.source;
      if (report.persona.ok) {
        lines.push(`- 人设配置 (persona): 通过 (${report.persona.name ?? '默认'}, ${sourceLabel})`);
      } else {
        lines.push(`- 人设配置 (persona): 失败 (${report.persona.error ?? '未知错误'})`);
      }
    }

    if (report.budget !== null) {
      const warnSuffix =
        report.budget.warnings.length > 0 ? ` [警告: ${report.budget.warnings.join('; ')}]` : '';
      const groupBudgetText =
        report.budget.perGroupDailyTokens !== null
          ? String(report.budget.perGroupDailyTokens)
          : '不限';
      if (report.budget.ok) {
        lines.push(
          `- 每日预算 (budget): 通过 (全局 ${report.budget.dailyTokens}, 单群 ${groupBudgetText}, 点名预留 ${Math.round(report.budget.reservedForMentionsRatio * 100)}%, 降级=${report.budget.degradeAction})${warnSuffix}`,
        );
      } else {
        lines.push(`- 每日预算 (budget): 失败 (${report.budget.error ?? '未知错误'})${warnSuffix}`);
      }
    }

    if (report.behavior !== null) {
      const b = report.behavior;
      const mq = b.mentionQuota;
      const bq = b.botMentionQuota;
      const legacyBotCaps = [
        b.botReplyMaxPerMinute !== null ? `群${b.botReplyMaxPerMinute}/m` : null,
        b.botReplyMaxPerHour !== null ? `群${b.botReplyMaxPerHour}/h` : null,
        b.botReplyGlobalMaxPerMinute !== null ? `全局${b.botReplyGlobalMaxPerMinute}/m` : null,
        b.botReplyGlobalMaxPerHour !== null ? `全局${b.botReplyGlobalMaxPerHour}/h` : null,
      ].filter((x): x is string => x !== null);
      const loopLabel = b.speakerReplyLoopBreaker.enabled
        ? `开启(${b.speakerReplyLoopBreaker.windowMs}ms内<=${b.speakerReplyLoopBreaker.maxReplies}, 真人@豁免=${b.speakerReplyLoopBreaker.exemptHumanMentions ? '是' : '否'})`
        : '关闭';
      lines.push(
        `- 发言行为 (behavior): 活跃度=${b.activity}, 回复其他机器人=${b.allowReplyToBots ? '开启(仅@/引用)' : '关闭'}, 真人点名配额(${mq.windowMs}ms)=${mq.perUser}/${mq.perGroup}/${mq.global}, 机器人配额(${bq.windowMs}ms)=${bq.perUser}/${bq.perGroup}/${bq.global}`,
      );
      lines.push(
        `  * 发送与防刷限额: 每日发送上限=${b.dailyMaxMessages} 条/天 (账号${b.accountPerMinute}/m, 单群${b.groupPerMinute}/m), 发言者熔断=${loopLabel}, 可选旧机器人上限=${legacyBotCaps.length > 0 ? legacyBotCaps.join('/') : '关闭'}`,
      );
    }

    if (report.admin !== null) {
      const warnSuffix =
        report.admin.warnings.length > 0 ? ` [提示: ${report.admin.warnings.join('; ')}]` : '';
      if (report.admin.ok) {
        lines.push(
          `- 管理员配置 (admin): ${report.admin.adminCount} 位管理员 (前缀 "${report.admin.commandPrefix}")${warnSuffix}`,
        );
      } else {
        lines.push(`- 管理员配置 (admin): 失败 (${report.admin.error ?? '未知错误'})${warnSuffix}`);
      }
    }

    if (report.tools !== null) {
      const t = report.tools;
      if (!t.enabled) {
        lines.push('- 工具调用 (tools): 未启用 (tools.enabled=false)');
      } else {
        const warnSuffix = t.warnings.length > 0 ? ` [提示: ${t.warnings.join('; ')}]` : '';
        lines.push(
          `- 工具调用 (tools): 已启用 (已注册工具 ${t.registeredToolsCount} 个, 信息轮上限=${t.maxRounds}, 每轮上限=${t.maxCallsPerRound}, 主动插话开放=${t.allowOnProactive ? '是' : '否'}, 每日上限=${t.dailyMaxCalls}, 单工具限额=${t.timeoutMs}ms/${t.maxResultBytes}B/${t.maxCallsPerMinute}次/分)${warnSuffix}`,
        );
      }
    }

    if (report.memory !== null) {
      const m = report.memory;
      if (!m.enabled) {
        lines.push('- 群聊记忆 (memory): 未启用 (memory.enabled=false)');
      } else {
        const warnSuffix = m.warnings.length > 0 ? ` [提示: ${m.warnings.join('; ')}]` : '';
        const slotLabel = m.usesDedicatedSlot ? 'memory' : 'chat(回退)';
        lines.push(
          `- 群聊记忆 (memory): 已启用 (成员备注=${m.profilesEnabled ? '开启' : '关闭'}, 隐私过滤=${m.privacyFilter ? '开启' : '关闭'}, 槽位=${slotLabel}, provider=${m.slotProvider}, model=${m.slotModel}, 触发阈值=${m.minNewMessages}条/${m.minIntervalMinutes}分钟, 每小时上限=${m.hourlyMaxTokens}, 备注过期=${m.expireDays}天)${warnSuffix}`,
        );
      }
    }

    lines.push('- LLM 提供方连通性:');
    for (const provider of report.providers) {
      const keyNote =
        provider.apiKeySource === 'env'
          ? `密钥来自环境变量${provider.apiKeyEnv ? ` ${provider.apiKeyEnv}` : ''}`
          : '密钥来自配置文件';
      if (provider.reachable) {
        lines.push(
          `  * [通过] ${provider.name} (${provider.kind}, ${provider.baseUrl}, ${keyNote}): 可达 (HTTP ${provider.statusCode ?? '?'}, ${provider.latencyMs}ms)`,
        );
      } else {
        lines.push(
          `  * [失败] ${provider.name} (${provider.kind}, ${provider.baseUrl}, ${keyNote}): 不可达 (${provider.error ?? '未知原因'})`,
        );
      }
    }

    if (report.vision !== null) {
      const v = report.vision;
      const slotClipNote =
        v.slotMaxOutputTokens < v.configuredMaxOutputTokens
          ? ` [提示: 识图输出上限 ${v.configuredMaxOutputTokens} 被 vision 槽位 maxOutputTokens=${v.slotMaxOutputTokens} 截断]`
          : '';
      lines.push(
        `- 视觉槽位探测 (vision, 合成图, ${v.provider}/${v.model}): ${v.ok ? '通过' : '存在异常'}${slotClipNote}`,
      );
      for (const probe of v.probes) {
        const modeLabel = probe.mode === 'classification_off' ? '分类关' : '分类开';
        const statusLabel = probe.ok ? '通过' : '失败';
        const inTok = probe.inputTokens ?? '?';
        const outTok = probe.outputTokens ?? '?';
        const totTok = probe.totalTokens ?? '?';
        const failPart =
          probe.failureCategory !== undefined ? `, 失败类别=${probe.failureCategory}` : '';
        const errPart = probe.error !== null ? ` (${probe.error})` : '';
        if (probe.mode === 'classification_off') {
          lines.push(
            `  * [${modeLabel}][${statusLabel}] maxTokens=${probe.maxTokens} | stopReason=${probe.stopReason ?? 'null'} | tokens=输入${inTok}/输出${outTok}/总计${totTok} | 原始长度=${probe.rawOutputLength} | 解析: 描述长度=${probe.captionLength}${failPart}${errPart}`,
          );
        } else {
          const emLabel =
            probe.emotions !== undefined && probe.emotions.length > 0
              ? probe.emotions.join(',')
              : '无';
          lines.push(
            `  * [${modeLabel}][${statusLabel}] maxTokens=${probe.maxTokens} | stopReason=${probe.stopReason ?? 'null'} | tokens=输入${inTok}/输出${outTok}/总计${totTok} | 原始长度=${probe.rawOutputLength} | 解析: 分类=${probe.category ?? 'unknown'}, 情绪=[${emLabel}], 描述长度=${probe.captionLength}${failPart}${errPart}`,
          );
        }
        if (v.showOutput && probe.rawOutput !== undefined) {
          lines.push(`    原始输出: ${JSON.stringify(probe.rawOutput)}`);
        }
      }
    }
  }

  lines.push(`自检结果: ${report.ok ? '全部通过' : '存在异常'}`);
  return lines.join('\n');
}
