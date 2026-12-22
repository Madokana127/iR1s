import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/parser.js';
import { redactGroupIdForLog, type AdminConfig, type BehaviorActivity } from '../config/index.js';
import { ADMIN_CLAIM_REDACTED_PLACEHOLDER, type ClaimWithTokenResult } from './admin-claim.js';
import type { BudgetLedger } from './budget.js';
import { sanitizeUserText } from './context.js';
import type { ChatMessage, Platform } from './events.js';
import type { PersonaSnapshot, PersonaRefreshResult } from './persona-state.js';
import type { GroupSession } from './session.js';

export type ParsedAdminCommand =
  | { readonly kind: 'memory_me' }
  | { readonly kind: 'forget_me' }
  | { readonly kind: 'remember_me' }
  | { readonly kind: 'memory_status' }
  | { readonly kind: 'forget_group' }
  | { readonly kind: 'mute' }
  | { readonly kind: 'unmute' }
  | { readonly kind: 'usage' }
  | { readonly kind: 'new_session' }
  | {
      readonly kind: 'reload';
      readonly target?: 'all' | 'persona' | 'model' | 'config';
      readonly invalidArgs?: boolean;
    }
  | { readonly kind: 'persona'; readonly invalidArgs?: boolean }
  | { readonly kind: 'models'; readonly invalidArgs?: boolean }
  | {
      readonly kind: 'mngr';
      readonly token?: string;
      readonly invalidArgs?: boolean;
    }
  | {
      readonly kind: 'model';
      readonly action?: 'set' | 'reset';
      readonly slot?: AdminLlmSlotName;
      readonly target?: string;
      readonly invalidArgs?: boolean;
      readonly invalidReason?: string;
    }
  | {
      readonly kind: 'activity';
      readonly setTier?: BehaviorActivity;
      readonly invalidArg?: string;
    };

export interface AdminCommandResult {
  readonly matched: boolean;
  readonly handled: boolean;
  readonly authorized?: boolean;
  readonly command?: ParsedAdminCommand['kind'];
  readonly sessionUnavailable?: boolean;
  readonly sessionResetAdvanced?: boolean;
  readonly resetFailed?: boolean;
  readonly replySessionGeneration?: number;
  readonly replyText?: string;
  /**
   * Whether this confirmation reply may still be delivered while the group is admin-muted.
   * Platform-unsendable groups always skip replies regardless of this flag. Defaults to false.
   */
  readonly replyAllowedWhenAdminMuted?: boolean;
}

const VALID_ACTIVITIES: ReadonlySet<string> = new Set(['quiet', 'normal', 'lively']);

export type AdminLlmSlotName = 'chat' | 'vision' | 'gate' | 'memory' | 'translate' | 'embedding';

const ADMIN_LLM_SLOT_NAMES: readonly AdminLlmSlotName[] = [
  'chat',
  'vision',
  'gate',
  'memory',
  'translate',
  'embedding',
];

function isAdminLlmSlotName(value: string): value is AdminLlmSlotName {
  return (ADMIN_LLM_SLOT_NAMES as readonly string[]).includes(value);
}

export interface ParseAdminCommandFromMessageOptions {
  readonly commandPrefix?: string;
  readonly selfUserId?: string;
  /** Enables the M4-5 memory commands (`/memory me`, `/forget me`, ...). Default false. */
  readonly memoryCommands?: boolean;
}

export interface ParseAdminCommandOptions {
  /** Enables the M4-5 memory commands. Default false keeps every existing parse unchanged. */
  readonly memoryCommands?: boolean;
}

/**
 * Extracts raw command text from a structured message.
 * Only plain text or a single leading `@bot` targeting `selfUserId` followed by text is allowed;
 * any other `@` targets or media/reply segments prevent matching as an admin command.
 */
export function extractAdminCommandText(message: ChatMessage, selfUserId?: string): string | null {
  let idx = 0;
  const segments = message.segments;

  while (idx < segments.length) {
    const seg = segments[idx];
    if (seg?.type === 'text' && seg.text.trim().length === 0) {
      idx += 1;
    } else {
      break;
    }
  }

  if (idx >= segments.length) {
    return null;
  }

  const first = segments[idx];
  if (first?.type === 'at') {
    if (first.userId === 'all' || selfUserId === undefined || first.userId !== selfUserId) {
      return null;
    }
    idx += 1;
  }

  const parts: string[] = [];
  for (; idx < segments.length; idx += 1) {
    const seg = segments[idx];
    if (seg === undefined || seg.type !== 'text') {
      return null;
    }
    const trimmed = seg.text.trim();
    if (trimmed.length > 0) {
      parts.push(trimmed);
    }
  }

  const joined = parts.join(' ').trim();
  return joined.length > 0 ? joined : null;
}

export function redactMngrMessageForStore(
  message: ChatMessage,
  commandPrefix: string,
): ChatMessage {
  const commandToken = `${commandPrefix}mngr`;
  const lowerToken = commandToken.toLowerCase();
  const segments = message.segments.map((segment) => {
    const cloned = { ...segment };
    if ('raw' in cloned) {
      delete (cloned as { raw?: unknown }).raw;
    }
    return cloned;
  });
  let foundIndex = -1;
  let foundTokenEnd = -1;

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined || segment.type !== 'text') {
      continue;
    }
    const lowerText = segment.text.toLowerCase();
    const tokenIndex = lowerText.indexOf(lowerToken);
    if (tokenIndex < 0) {
      continue;
    }
    const afterToken = segment.text.slice(tokenIndex + commandToken.length);
    if (afterToken.length > 0 && !/^\s/.test(afterToken)) {
      continue;
    }
    foundIndex = index;
    foundTokenEnd = tokenIndex + commandToken.length;
    break;
  }

  if (foundIndex < 0 || foundTokenEnd < 0) {
    return message;
  }
  const target = segments[foundIndex];
  if (target === undefined || target.type !== 'text') {
    return message;
  }

  let hasArgs = target.text.slice(foundTokenEnd).trim().length > 0;
  for (let index = foundIndex + 1; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment?.type === 'text' && segment.text.trim().length > 0) {
      hasArgs = true;
      break;
    }
  }
  target.text = `${target.text.slice(0, foundTokenEnd)}${
    hasArgs ? ` ${ADMIN_CLAIM_REDACTED_PLACEHOLDER}` : ''
  }`;
  for (let index = foundIndex + 1; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment?.type === 'text') {
      segment.text = '';
    }
  }
  return { ...message, segments };
}

export function parseAdminCommandFromMessage(
  message: ChatMessage,
  options?: ParseAdminCommandFromMessageOptions,
): ParsedAdminCommand | null {
  const commandText = extractAdminCommandText(message, options?.selfUserId);
  if (commandText === null) {
    return null;
  }
  return parseAdminCommand(
    commandText,
    options?.commandPrefix ?? '/',
    options?.memoryCommands === true ? { memoryCommands: true } : {},
  );
}

function isMemberMemoryCommandKind(kind: ParsedAdminCommand['kind']): boolean {
  return kind === 'memory_me' || kind === 'forget_me' || kind === 'remember_me';
}

/**
 * Parses the M4-5 memory commands. Returns `undefined` when the words are not a memory command
 * at all (so the caller may fall through to the regular command switch), and `null` when the
 * words start like a memory command but do not match its exact shape.
 *
 * `/memory me` and `/forget group` only match their exact two-token form: a third token makes
 * the whole message a non-command, so `/forget xyz` can never be read as `/forget group`.
 */
function parseMemoryCommand(
  rawCmd: string,
  tokens: readonly string[],
): ParsedAdminCommand | null | undefined {
  if (rawCmd !== 'memory' && rawCmd !== 'forget' && rawCmd !== 'remember') {
    return undefined;
  }
  const arg = tokens[1]?.toLowerCase();
  const hasExtraTokens = tokens.length > 2;

  if (rawCmd === 'memory') {
    if (arg === undefined) {
      return { kind: 'memory_status' };
    }
    if (arg === 'me' && !hasExtraTokens) {
      return { kind: 'memory_me' };
    }
    return null;
  }
  if (rawCmd === 'forget') {
    if (arg === 'me' && !hasExtraTokens) {
      return { kind: 'forget_me' };
    }
    if (arg === 'group' && !hasExtraTokens) {
      return { kind: 'forget_group' };
    }
    return null;
  }
  // remember
  if (arg === 'me' && !hasExtraTokens) {
    return { kind: 'remember_me' };
  }
  return null;
}

function parseModelCommand(tokens: readonly string[]): ParsedAdminCommand {
  if (tokens.length === 1) {
    return { kind: 'models' };
  }
  const firstArg = (tokens[1] ?? '').toLowerCase();
  if (firstArg === 'reset') {
    if (tokens.length === 2) {
      return { kind: 'model', action: 'reset' };
    }
    if (tokens.length === 3) {
      const slotToken = (tokens[2] ?? '').toLowerCase();
      if (isAdminLlmSlotName(slotToken)) {
        return { kind: 'model', action: 'reset', slot: slotToken };
      }
      return {
        kind: 'model',
        action: 'reset',
        invalidArgs: true,
        invalidReason: 'unknown_slot',
      };
    }
    return { kind: 'model', action: 'reset', invalidArgs: true, invalidReason: 'too_many_args' };
  }
  if (tokens.length !== 3) {
    return {
      kind: 'model',
      action: 'set',
      invalidArgs: true,
      invalidReason: tokens.length < 3 ? 'missing_args' : 'too_many_args',
    };
  }
  const slotToken = (tokens[1] ?? '').toLowerCase();
  if (!isAdminLlmSlotName(slotToken)) {
    return {
      kind: 'model',
      action: 'set',
      invalidArgs: true,
      invalidReason: 'unknown_slot',
    };
  }
  const target = tokens[2] ?? '';
  if (target.length === 0) {
    return {
      kind: 'model',
      action: 'set',
      invalidArgs: true,
      invalidReason: 'invalid_target',
    };
  }
  return { kind: 'model', action: 'set', slot: slotToken, target };
}

export function parseAdminCommand(
  rawText: string,
  commandPrefix = '/',
  options: ParseAdminCommandOptions = {},
): ParsedAdminCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(commandPrefix) || trimmed.length <= commandPrefix.length) {
    return null;
  }

  const body = trimmed.slice(commandPrefix.length).trim();
  if (body.length === 0) {
    return null;
  }

  const tokens = body.split(/\s+/);
  const rawCmd = tokens[0]?.toLowerCase() ?? '';
  const arg = tokens[1]?.toLowerCase();

  if (options.memoryCommands === true) {
    const memoryCommand = parseMemoryCommand(rawCmd, tokens);
    if (memoryCommand !== undefined) {
      return memoryCommand;
    }
  }

  switch (rawCmd) {
    case 'mute':
    case '静音':
      return { kind: 'mute' };
    case 'unmute':
    case '恢复':
    case '解除静音':
      return { kind: 'unmute' };
    case 'usage':
    case '用量':
      return { kind: 'usage' };
    case 'new': {
      if (tokens.length !== 1) {
        return null;
      }
      return { kind: 'new_session' };
    }
    case 'reload': {
      if (tokens.length === 1) {
        return { kind: 'reload' };
      }
      if (tokens.length === 2) {
        if (arg === 'model' || arg === 'llm') {
          return { kind: 'reload', target: 'model' };
        }
        if (arg === 'persona') {
          return { kind: 'reload', target: 'persona' };
        }
        if (arg === 'config') {
          return { kind: 'reload', target: 'config' };
        }
      }
      return { kind: 'reload', invalidArgs: true };
    }
    case 'persona': {
      if (tokens.length !== 1) {
        return { kind: 'persona', invalidArgs: true };
      }
      return { kind: 'persona' };
    }
    case 'models': {
      if (tokens.length !== 1) {
        return { kind: 'models', invalidArgs: true };
      }
      return { kind: 'models' };
    }
    case 'model': {
      return parseModelCommand(tokens);
    }
    case 'mngr': {
      const token = tokens[1];
      if (tokens.length === 2 && token !== undefined && token.length > 0) {
        return { kind: 'mngr', token };
      }
      return { kind: 'mngr', invalidArgs: true };
    }
    case 'activity':
    case '活跃度':
    case 'status': {
      if (arg === undefined || arg.length === 0) {
        return { kind: 'activity' };
      }
      if (VALID_ACTIVITIES.has(arg)) {
        return { kind: 'activity', setTier: arg as BehaviorActivity };
      }
      return { kind: 'activity', invalidArg: arg };
    }
    default:
      return null;
  }
}

export interface AdminMemoryStatus {
  /** Unix epoch ms of the last summary update, or null when the group has no summary. */
  readonly summaryUpdatedAt: number | null;
  readonly noteCount: number;
  /** The requester's own note, or null when nothing is stored for them. */
  readonly note: string | null;
  readonly optedOut: boolean;
  readonly hourlyUsedTokens: number;
  readonly hourlyMaxTokens: number;
}

/**
 * Narrow view of `MemoryService` used by the command handler (kept small so tests can fake it).
 */
export interface AdminMemoryServicePort {
  readonly profilesEnabled: boolean;
  forgetMember(
    platform: Platform,
    groupId: string,
    userId: string,
  ): Promise<{ readonly deletedNotes: number }>;
  rememberMember(platform: Platform, groupId: string, userId: string): Promise<boolean>;
  clearGroup(
    platform: Platform,
    groupId: string,
  ): Promise<{ readonly deletedSummary: number; readonly deletedNotes: number }>;
  getCommandStatus(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly userId: string;
  }): Promise<AdminMemoryStatus>;
}

/**
 * Narrow view of persona state used by `/reload` and `/persona`.
 * `PersonaState` satisfies this interface structurally.
 */
export interface AdminPersonaStatePort {
  readonly sourcePath: string | null;
  readonly snapshot: PersonaSnapshot;
  refresh(): Promise<PersonaRefreshResult>;
}

export type AdminLlmSlotSource = 'config' | 'override' | 'fallback_chat' | 'unconfigured';

export interface AdminLlmSlotStatus {
  readonly slot: AdminLlmSlotName;
  readonly source: AdminLlmSlotSource;
  readonly overridden: boolean;
  readonly provider?: string;
  readonly kind?: string;
  readonly model?: string;
  readonly protocolMode?: string;
}

export interface AdminLlmStatusSummary {
  readonly version: string;
  readonly loadedAt: number;
  readonly slots: readonly AdminLlmSlotStatus[];
}

export type AdminLlmRefreshErrorCategory =
  'file_not_found' | 'permission_denied' | 'invalid_config' | 'other';

export interface AdminLlmRefreshOutcome {
  readonly sourceAvailable: boolean;
  readonly changed: boolean;
  readonly previousVersion: string;
  readonly version: string;
  readonly loadedAt: number;
  readonly retainedOverrides: readonly AdminLlmSlotName[];
  readonly droppedOverrides: readonly AdminLlmSlotName[];
  readonly errorCategory?: AdminLlmRefreshErrorCategory;
  readonly reloadedSections?: readonly string[];
}

export type AdminLlmSetSlotResult =
  | {
      readonly ok: true;
      readonly slot: AdminLlmSlotName;
      readonly provider: string;
      readonly model: string;
      readonly overridden: boolean;
    }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export interface AdminLlmSlotResetResult {
  readonly cleared: readonly AdminLlmSlotName[];
  readonly changed: boolean;
}

/** Narrow view of runtime LLM hot-reload state used by `/models`, `/model` and `/reload model`. */
export interface AdminLlmStatePort {
  getStatusSummary(): AdminLlmStatusSummary;
  forceRefresh(): Promise<AdminLlmRefreshOutcome>;
  setSlotOverride(slot: AdminLlmSlotName, target: string): AdminLlmSetSlotResult;
  resetSlotOverride(slot?: AdminLlmSlotName): AdminLlmSlotResetResult;
}

const ADMIN_MODEL_REFRESH_ERROR_LABELS: Readonly<Record<AdminLlmRefreshErrorCategory, string>> = {
  file_not_found: '文件不存在',
  permission_denied: '无权限',
  invalid_config: '解析或校验失败',
  other: '其他',
};

export interface AdminClaimStorePort {
  isAuthorized(platform: Platform, userId: string): boolean;
  hasPendingClaimToken(): boolean;
  claimWithToken(params: {
    readonly platform: Platform;
    readonly userId: string;
    readonly token: string;
    readonly nowMs: number;
    readonly knownBotIds?: ReadonlySet<string>;
  }): Promise<ClaimWithTokenResult>;
}

export interface AdminClaimedEvent {
  readonly platform: Platform;
  readonly userId: string;
  readonly alreadyAdmin: boolean;
}

export interface AdminCommandHandlerOptions {
  readonly adminConfig: AdminConfig;
  readonly budgetLedger: BudgetLedger;
  readonly getSession: (groupId: string) => GroupSession | null;
  readonly selfUserId?: string | (() => string);
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly knownBotIds?: readonly string[];
  /** Present only when memory is enabled; also switches on the memory command parsing. */
  readonly memory?: AdminMemoryServicePort;
  /** Persona hot-reload state used by `/reload` and `/persona`. */
  readonly personaState?: AdminPersonaStatePort;
  /** Model hot-reload state used by `/models`, `/model` and `/reload model`. */
  readonly llmState?: AdminLlmStatePort;
  /** Dynamic one-time token claim store used by `/mngr <token>` and dynamic admin auth. */
  readonly claimStore?: AdminClaimStorePort;
  /** Sanitized diagnostic callback invoked after a successful `/mngr` claim. */
  readonly onAdminClaimed?: (event: AdminClaimedEvent) => void;
  /**
   * Optional diagnostic port invoked when `/reload` fails to refresh the persona file.
   * The handler forwards the raw error without logging it; callers must sanitize before logging.
   */
  readonly onPersonaRefreshError?: (error: unknown) => void;
  readonly onSessionReset?: (platform: Platform, groupId: string) => void;
  readonly clock?: { now(): number };
}

/**
 * Deterministic administrative command entry point that bypasses SpeakGate and LLM calls
 * completely and authenticates strictly by `(platform, userId)` against configured admins.
 */
export class AdminCommandHandler {
  private readonly adminKeys: ReadonlySet<string>;
  private readonly knownBotIdsSet: ReadonlySet<string>;
  private readonly commandPrefix: string;
  private readonly budgetLedger: BudgetLedger;
  private readonly getSession: (groupId: string) => GroupSession | null;
  private readonly selfUserIdSource: string | (() => string) | undefined;
  private readonly isGroupAllowed: ((groupId: string) => boolean) | undefined;
  private readonly memory: AdminMemoryServicePort | undefined;
  private readonly personaState: AdminPersonaStatePort | undefined;
  private readonly llmState: AdminLlmStatePort | undefined;
  private readonly claimStore: AdminClaimStorePort | undefined;
  private readonly onAdminClaimed: ((event: AdminClaimedEvent) => void) | undefined;
  private readonly onPersonaRefreshError: ((error: unknown) => void) | undefined;
  private readonly onSessionReset: ((platform: Platform, groupId: string) => void) | undefined;
  private readonly clock: { now(): number };

  constructor(options: AdminCommandHandlerOptions) {
    this.adminKeys = new Set(
      options.adminConfig.users.map((entry) => `${entry.platform}\0${entry.userId}`),
    );
    this.knownBotIdsSet = new Set(options.knownBotIds ?? []);
    this.commandPrefix = options.adminConfig.commandPrefix;
    this.budgetLedger = options.budgetLedger;
    this.getSession = options.getSession;
    this.selfUserIdSource = options.selfUserId;
    this.isGroupAllowed = options.isGroupAllowed;
    this.memory = options.memory;
    this.personaState = options.personaState;
    this.llmState = options.llmState;
    this.claimStore = options.claimStore;
    this.onAdminClaimed = options.onAdminClaimed;
    this.onPersonaRefreshError = options.onPersonaRefreshError;
    this.onSessionReset = options.onSessionReset;
    this.clock = options.clock ?? { now: () => Date.now() };
  }

  private getSelfUserId(): string | undefined {
    return typeof this.selfUserIdSource === 'function'
      ? this.selfUserIdSource()
      : this.selfUserIdSource;
  }

  isAuthorized(platform: Platform, userId: string): boolean {
    if (platform === 'sim' && userId.startsWith(SIM_NICK_USER_ID_PREFIX)) {
      return false;
    }
    if (this.knownBotIdsSet.has(userId)) {
      return false;
    }
    if (this.adminKeys.has(`${platform}\0${userId}`)) {
      return true;
    }
    return this.claimStore?.isAuthorized(platform, userId) === true;
  }

  private formatMinutesAgo(updatedAt: number): string {
    const minutes = Math.max(0, Math.floor((this.clock.now() - updatedAt) / 60_000));
    return `${minutes} 分钟前`;
  }

  private formatPersonaLoadedAt(loadedAt: number): string {
    if (!Number.isFinite(loadedAt)) {
      return '未知';
    }
    const date = new Date(loadedAt);
    if (Number.isNaN(date.getTime())) {
      return '未知';
    }
    return `${date.toISOString()}（${loadedAt} ms）`;
  }

  private notifyPersonaRefreshError(error: unknown): void {
    const callback = this.onPersonaRefreshError;
    if (callback === undefined) {
      return;
    }
    try {
      callback(error);
    } catch {
      // Diagnostic callbacks must never change `/reload` behavior or its reply text.
    }
  }

  private async handlePersonaReload(): Promise<string> {
    const personaState = this.personaState;
    if (personaState === undefined || personaState.sourcePath === null) {
      return '当前未配置人格文件，无需刷新，当前人格保持不变。';
    }
    const beforeVersion = personaState.snapshot.version;
    let result: PersonaRefreshResult;
    try {
      result = await personaState.refresh();
    } catch (error: unknown) {
      this.notifyPersonaRefreshError(error);
      return `人格文件无效或读取失败，继续使用原版本（版本 ${beforeVersion}）。`;
    }
    if (result.error !== undefined) {
      this.notifyPersonaRefreshError(result.error);
      return `人格文件无效或读取失败，继续使用原版本（版本 ${beforeVersion}）。`;
    }
    if (result.changed) {
      return `人格已刷新：已更新（旧版本 ${beforeVersion} → 新版本 ${result.snapshot.version}）。`;
    }
    return `人格已刷新：内容未变化（版本 ${result.snapshot.version}）。`;
  }

  private formatPersonaStatus(): string {
    const personaState = this.personaState;
    if (personaState === undefined) {
      return '当前未配置人格信息。';
    }
    const snapshot = personaState.snapshot;
    return `当前人格：名称 ${snapshot.persona.name} | 版本 ${snapshot.version} | 加载时间 ${this.formatPersonaLoadedAt(snapshot.loadedAt)}`;
  }

  private async handleMngr(
    message: ChatMessage,
    parsed: Extract<ParsedAdminCommand, { readonly kind: 'mngr' }>,
  ): Promise<AdminCommandResult> {
    const claimStore = this.claimStore;
    if (parsed.invalidArgs === true || parsed.token === undefined) {
      const authorized = this.isAuthorized(message.platform, message.sender.userId);
      const pending = claimStore?.hasPendingClaimToken() === true;
      if (authorized || pending) {
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'mngr',
          replyText: '用法：/mngr <一次性绑定令牌>（请先在本机终端运行 ir1s admin token 生成）。',
          replyAllowedWhenAdminMuted: false,
        };
      }
      return { matched: true, handled: true, authorized: false, command: 'mngr' };
    }
    if (claimStore === undefined) {
      return { matched: true, handled: true, authorized: false, command: 'mngr' };
    }
    let result: ClaimWithTokenResult;
    try {
      result = await claimStore.claimWithToken({
        platform: message.platform,
        userId: message.sender.userId,
        token: parsed.token,
        nowMs: this.clock.now(),
        knownBotIds: this.knownBotIdsSet,
      });
    } catch {
      return { matched: true, handled: true, authorized: false, command: 'mngr' };
    }
    if (result.ok) {
      try {
        this.onAdminClaimed?.({
          platform: message.platform,
          userId: message.sender.userId,
          alreadyAdmin: result.alreadyAdmin,
        });
      } catch {
        // Diagnostic callbacks must never change `/mngr` behavior or its reply text.
      }
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'mngr',
        replyText: result.alreadyAdmin
          ? '你已是本实例管理员，无需重复绑定（本次一次性令牌已核销）。'
          : '已绑定管理员权限，现在可直接使用 /models、/model、/status、/reload 等管理指令。',
        replyAllowedWhenAdminMuted: true,
      };
    }
    if (result.reason === 'ephemeral_sim_user') {
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'mngr',
        replyText:
          'sim 模式下绑定管理员请显式指定稳定 userId（如 [uid:admin-1] 昵称: /mngr <令牌>），本次令牌未消耗。',
        replyAllowedWhenAdminMuted: true,
      };
    }
    if (result.reason === 'expired' || result.reason === 'mismatch' || result.reason === 'burned') {
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'mngr',
        replyText:
          result.reason === 'burned'
            ? '绑定失败：连续错误次数过多，该一次性令牌已作废，请在本机终端重新生成。'
            : '绑定失败：一次性令牌无效或已过期，请在本机终端重新生成。',
        replyAllowedWhenAdminMuted: true,
      };
    }
    return { matched: true, handled: true, authorized: false, command: 'mngr' };
  }

  private formatLlmLoadedAt(loadedAt: number): string {
    if (!Number.isFinite(loadedAt)) {
      return '未知';
    }
    const date = new Date(loadedAt);
    if (Number.isNaN(date.getTime())) {
      return '未知';
    }
    return `${date.toISOString()}（${loadedAt} ms）`;
  }

  private formatShortVersion(version: string): string {
    if (version.startsWith('sha256:')) {
      return `sha256:${version.slice('sha256:'.length, 'sha256:'.length + 12)}`;
    }
    return version.length > 12 ? version.slice(0, 12) : version;
  }

  private formatModelsStatus(status: AdminLlmStatusSummary): string {
    const lines = [`[当前模型槽位 | 版本 ${this.formatShortVersion(status.version)}]`];
    for (const slot of status.slots) {
      lines.push(this.formatModelSlotLine(slot));
    }
    lines.push(`最近刷新：${this.formatLlmLoadedAt(status.loadedAt)}`);
    return lines.join('\n');
  }

  private formatModelSlotLine(slot: AdminLlmSlotStatus): string {
    if (slot.source === 'unconfigured' || slot.provider === undefined || slot.model === undefined) {
      return `- ${slot.slot}: 未配置`;
    }
    if (slot.source === 'fallback_chat') {
      const suffix = slot.overridden ? ' [临时覆盖]' : '';
      return `- ${slot.slot}: 复用 chat -> ${slot.provider}/${slot.model}${suffix}`;
    }
    const kindPart = slot.kind ?? 'unknown';
    const detail =
      slot.slot === 'chat' && slot.protocolMode !== undefined
        ? `${kindPart}, ${slot.protocolMode}`
        : kindPart;
    const suffix = slot.overridden ? ' [临时覆盖]' : '';
    return `- ${slot.slot}: ${slot.provider}/${slot.model} (${detail})${suffix}`;
  }

  private buildModelUsage(): string {
    const prefix = this.commandPrefix;
    return `用法：${prefix}models 查看槽位；${prefix}model <chat|vision|gate|memory|translate|embedding> <[provider/]model> 切换模型；${prefix}model reset [slot] 恢复配置。`;
  }

  private formatModelReloadFailure(errorCategory: AdminLlmRefreshErrorCategory): string {
    const label = ADMIN_MODEL_REFRESH_ERROR_LABELS[errorCategory];
    return `模型配置刷新失败（类别：${label}）`;
  }

  private async handleConfigReload(): Promise<string> {
    const llmState = this.llmState;
    if (llmState === undefined) {
      return '当前未配置运行配置文件，无需刷新，当前运行配置保持不变。';
    }
    let result: AdminLlmRefreshOutcome;
    try {
      result = await llmState.forceRefresh();
    } catch {
      return '运行配置刷新失败（类别：其他），继续使用原运行配置。';
    }
    if (!result.sourceAvailable) {
      return '当前未配置运行配置文件，无需刷新，当前运行配置保持不变。';
    }
    if (result.errorCategory !== undefined) {
      const label = ADMIN_MODEL_REFRESH_ERROR_LABELS[result.errorCategory];
      return `运行配置刷新失败（类别：${label}），继续使用原运行配置（版本 ${result.version}）。`;
    }
    const reloadedSections = result.reloadedSections ?? [];
    if (reloadedSections.length > 0) {
      return `运行配置已刷新：已更新（${reloadedSections.join('、')}）。`;
    }
    return '运行配置已刷新：内容未变化。';
  }

  private async handleModelReload(): Promise<string> {
    const llmState = this.llmState;
    if (llmState === undefined) {
      return '当前未配置模型配置文件，无需刷新，当前模型保持不变。';
    }
    let result: AdminLlmRefreshOutcome;
    try {
      result = await llmState.forceRefresh();
    } catch {
      return '模型配置刷新失败（类别：其他），继续使用原有效模型。';
    }
    if (!result.sourceAvailable) {
      return '当前未配置模型配置文件，无需刷新，当前模型保持不变。';
    }
    if (result.errorCategory !== undefined) {
      return `${this.formatModelReloadFailure(result.errorCategory)}，继续使用原有效模型（版本 ${result.version}）。`;
    }
    const prefix = this.commandPrefix;
    const baseLine = result.changed
      ? `模型配置已刷新：已更新（旧版本 ${result.previousVersion} → 新版本 ${result.version}）。`
      : `模型配置已刷新：内容未变化（版本 ${result.version}）。`;
    const lines = [baseLine];
    if (result.retainedOverrides.length > 0) {
      lines.push(
        `当前保留临时覆盖：${result.retainedOverrides.join('、')}（发 ${prefix}model reset 可恢复配置）。`,
      );
    }
    if (result.droppedOverrides.length > 0) {
      lines.push(`已移除失效的临时覆盖：${result.droppedOverrides.join('、')}。`);
    }
    if (lines.length === 1) {
      lines.push('当前无临时模型覆盖。');
    }
    return lines.join('\n');
  }

  private async handleMemberMemoryCommand(
    kind: 'memory_me' | 'forget_me' | 'remember_me',
    memory: AdminMemoryServicePort,
    message: ChatMessage,
    userId: string,
  ): Promise<string> {
    const prefix = this.commandPrefix;
    if (kind === 'forget_me') {
      await memory.forgetMember(message.platform, message.groupId, userId);
      return `已删除我记的关于你的备注，之后也不会再记关于你的备注。想重新加入发 ${prefix}remember me。`;
    }
    if (kind === 'remember_me') {
      await memory.rememberMember(message.platform, message.groupId, userId);
      return '好，之后会重新记。之前删掉的备注不会恢复。';
    }

    const status = await memory.getCommandStatus({
      platform: message.platform,
      groupId: message.groupId,
      userId,
    });
    const disabledSuffix = memory.profilesEnabled ? '' : '（本群当前没有开启成员备注）';
    if (status.optedOut) {
      return `你已退出，我不会记关于你的备注（发 ${prefix}remember me 可重新加入）。${disabledSuffix}`;
    }
    if (status.note !== null) {
      return `我记的关于你的备注：${sanitizeUserText(status.note)}（发 ${prefix}forget me 可删除并退出）${disabledSuffix}`;
    }
    return `我还没有记关于你的备注。${disabledSuffix}`;
  }

  async tryHandle(
    message: ChatMessage,
    options: {
      readonly inserted: boolean;
      /**
       * Optional pre-parsed command supplied by the caller. It must be the parse result for this
       * exact `message` using the same command prefix and resolved self user ID; the handler trusts
       * it and does not re-verify that correspondence.
       */
      readonly parsed?: ParsedAdminCommand | null;
    },
  ): Promise<AdminCommandResult> {
    let parsed: ParsedAdminCommand | null;
    if (options.parsed !== undefined) {
      parsed = options.parsed;
    } else {
      const resolvedSelfUserId = this.getSelfUserId();
      parsed = parseAdminCommandFromMessage(message, {
        commandPrefix: this.commandPrefix,
        ...(resolvedSelfUserId !== undefined ? { selfUserId: resolvedSelfUserId } : {}),
        ...(this.memory !== undefined ? { memoryCommands: true } : {}),
      });
    }

    const isIgnoredSource =
      message.isHistoryBackfill === true ||
      message.isSelf ||
      message.sender.isBot === true ||
      this.knownBotIdsSet.has(message.sender.userId);
    if (isIgnoredSource) {
      if (parsed !== null && !isMemberMemoryCommandKind(parsed.kind)) {
        return {
          matched: true,
          handled: true,
          authorized: false,
          command: parsed.kind,
        };
      }
      return { matched: false, handled: false };
    }

    if (parsed === null) {
      return { matched: false, handled: false };
    }

    if (this.isGroupAllowed !== undefined && !this.isGroupAllowed(message.groupId)) {
      return { matched: false, handled: false };
    }

    if (!options.inserted) {
      if (isMemberMemoryCommandKind(parsed.kind)) {
        return { matched: false, handled: false };
      }
      return {
        matched: true,
        handled: true,
        authorized: this.isAuthorized(message.platform, message.sender.userId),
        command: parsed.kind,
      };
    }

    // Member commands: anyone in the group may use them; the member is always the sender.
    if (
      parsed.kind === 'memory_me' ||
      parsed.kind === 'forget_me' ||
      parsed.kind === 'remember_me'
    ) {
      const memory = this.memory;
      if (memory === undefined) {
        return { matched: false, handled: false };
      }
      const userId = message.sender.userId;
      if (userId.length === 0) {
        return { matched: false, handled: false };
      }
      const replyText = await this.handleMemberMemoryCommand(parsed.kind, memory, message, userId);
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: parsed.kind,
        replyText,
        replyAllowedWhenAdminMuted: false,
      };
    }

    if (parsed.kind === 'mngr') {
      return this.handleMngr(message, parsed);
    }

    if (!this.isAuthorized(message.platform, message.sender.userId)) {
      return {
        matched: true,
        handled: true,
        authorized: false,
        command: parsed.kind,
      };
    }

    if (parsed.kind === 'reload' || parsed.kind === 'persona') {
      if (parsed.invalidArgs === true) {
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: parsed.kind,
        };
      }
      let replyText: string;
      if (parsed.kind === 'persona') {
        replyText = this.formatPersonaStatus();
      } else if (parsed.target === 'model') {
        replyText = await this.handleModelReload();
      } else if (parsed.target === 'config') {
        replyText = await this.handleConfigReload();
      } else {
        replyText = await this.handlePersonaReload();
        if (parsed.target === undefined) {
          const llmState = this.llmState;
          if (llmState !== undefined) {
            try {
              const modelResult = await llmState.forceRefresh();
              if (modelResult.sourceAvailable) {
                if (modelResult.errorCategory !== undefined) {
                  replyText += `\n${this.formatModelReloadFailure(modelResult.errorCategory)}，继续使用原有效模型（版本 ${modelResult.version}）。`;
                } else if (modelResult.changed) {
                  const overrideNote =
                    modelResult.retainedOverrides.length > 0
                      ? `；保留临时覆盖：${modelResult.retainedOverrides.join('、')}`
                      : '';
                  replyText += `\n模型配置已刷新：已更新（旧版本 ${modelResult.previousVersion} → 新版本 ${modelResult.version}${overrideNote}）。`;
                }
                if (
                  modelResult.reloadedSections !== undefined &&
                  modelResult.reloadedSections.length > 0
                ) {
                  replyText += `\n运行配置已刷新：${modelResult.reloadedSections.join('、')}。`;
                }
              }
            } catch {
              replyText += '\n模型配置刷新失败（类别：其他），继续使用原有效模型。';
            }
          }
        }
      }
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: parsed.kind,
        replyText,
        replyAllowedWhenAdminMuted: parsed.kind === 'persona',
      };
    }

    if (parsed.kind === 'models') {
      if (parsed.invalidArgs === true) {
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'models',
        };
      }
      const llmState = this.llmState;
      const replyText =
        llmState !== undefined
          ? this.formatModelsStatus(llmState.getStatusSummary())
          : '当前未配置模型信息。';
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'models',
        replyText,
        replyAllowedWhenAdminMuted: true,
      };
    }

    if (parsed.kind === 'model') {
      if (parsed.invalidArgs === true) {
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'model',
          replyText: this.buildModelUsage(),
          replyAllowedWhenAdminMuted: false,
        };
      }
      const llmState = this.llmState;
      if (parsed.action === 'reset') {
        if (llmState === undefined) {
          return {
            matched: true,
            handled: true,
            authorized: true,
            command: 'model',
            replyText: '当前未配置模型热切换能力。',
            replyAllowedWhenAdminMuted: false,
          };
        }
        const result = llmState.resetSlotOverride(parsed.slot);
        let replyText: string;
        if (parsed.slot !== undefined) {
          replyText = result.cleared.includes(parsed.slot)
            ? `已清除 ${parsed.slot} 槽位的临时模型覆盖，恢复为配置文件模型。`
            : `槽位 ${parsed.slot} 当前没有临时覆盖，保持配置文件模型。`;
        } else if (result.cleared.length > 0) {
          replyText = `已清除全部槽位的临时模型覆盖（${result.cleared.join('、')}），恢复为配置文件模型。`;
        } else {
          replyText = '当前没有临时模型覆盖。';
        }
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'model',
          replyText,
          replyAllowedWhenAdminMuted: false,
        };
      }
      if (llmState === undefined || parsed.slot === undefined || parsed.target === undefined) {
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'model',
          replyText: '当前未配置模型热切换能力。',
          replyAllowedWhenAdminMuted: false,
        };
      }
      const result = llmState.setSlotOverride(parsed.slot, parsed.target);
      const replyText = result.ok
        ? `已临时切换 ${result.slot} 槽位模型：${result.provider}/${result.model}（仅本次运行有效，发 ${this.commandPrefix}model reset ${result.slot} 可恢复配置）。`
        : `切换失败：${result.message}。`;
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'model',
        replyText,
        replyAllowedWhenAdminMuted: false,
      };
    }

    if (parsed.kind === 'usage') {
      const status = await this.budgetLedger.getGroupStatus(message.groupId, message.platform);
      const displayGroupId = redactGroupIdForLog(message.platform, message.groupId);
      const groupLimitLine =
        status.groupLimit !== null && status.groupRemaining !== null
          ? `本群(${displayGroupId})：已用 ${status.snapshot.groupUsedTokens} / 预留 ${status.snapshot.groupReservedTokens} / 上限 ${status.groupLimit}（剩余 ${status.groupRemaining}）`
          : `本群(${displayGroupId})：已用 ${status.snapshot.groupUsedTokens} / 预留 ${status.snapshot.groupReservedTokens} / 上限 不限`;
      const replyText = [
        `[用量统计 ${status.dayKey}]`,
        `全局：已用 ${status.snapshot.globalUsedTokens} / 预留 ${status.snapshot.globalReservedTokens} / 上限 ${status.globalLimit}（剩余 ${status.globalRemaining}）`,
        groupLimitLine,
      ].join('\n');
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'usage',
        replyText,
        replyAllowedWhenAdminMuted: true,
      };
    }

    if (parsed.kind === 'memory_status') {
      const memory = this.memory;
      if (memory === undefined) {
        return { matched: false, handled: false };
      }
      const status = await memory.getCommandStatus({
        platform: message.platform,
        groupId: message.groupId,
        userId: message.sender.userId,
      });
      const summaryLine =
        status.summaryUpdatedAt !== null
          ? `有（更新于 ${this.formatMinutesAgo(status.summaryUpdatedAt)}）`
          : '无';
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'memory_status',
        replyText: `记忆：摘要 ${summaryLine} | 成员备注 ${status.noteCount} 条 | 本小时已用 ${status.hourlyUsedTokens} / 上限 ${status.hourlyMaxTokens} token`,
        replyAllowedWhenAdminMuted: true,
      };
    }

    if (parsed.kind === 'forget_group') {
      const memory = this.memory;
      if (memory === undefined) {
        return { matched: false, handled: false };
      }
      const cleared = await memory.clearGroup(message.platform, message.groupId);
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: 'forget_group',
        replyText: `已清空本群的记忆摘要和 ${cleared.deletedNotes} 条成员备注。`,
        replyAllowedWhenAdminMuted: false,
      };
    }

    const session = this.getSession(message.groupId);
    if (session === null) {
      return {
        matched: true,
        handled: true,
        authorized: true,
        command: parsed.kind,
        sessionUnavailable: true,
        replyText: '当前会话数已满，无法执行该管理指令，请稍后再试。',
        replyAllowedWhenAdminMuted: false,
      };
    }

    switch (parsed.kind) {
      case 'mute': {
        await session.setAdminMuted(true);
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'mute',
          replyText: '已静音本群，并已清空待发计划。',
          replyAllowedWhenAdminMuted: true,
        };
      }
      case 'unmute': {
        await session.setAdminMuted(false);
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'unmute',
          replyText: '已恢复本群发言。',
          replyAllowedWhenAdminMuted: true,
        };
      }
      case 'new_session': {
        try {
          const resetResult = await session.resetShortTermSession({
            resetMessageId: message.messageId,
            updatedAt: this.clock.now(),
          });
          if (!resetResult.advanced) {
            return {
              matched: true,
              handled: true,
              authorized: true,
              command: 'new_session',
              sessionResetAdvanced: false,
            };
          }
          this.onSessionReset?.(message.platform, message.groupId);
          return {
            matched: true,
            handled: true,
            authorized: true,
            command: 'new_session',
            sessionResetAdvanced: true,
            replySessionGeneration: resetResult.generation,
            replyText: '已重置本群短期会话，历史记录、长期记忆与安全限制保持不变。',
            replyAllowedWhenAdminMuted: false,
          };
        } catch {
          return {
            matched: true,
            handled: true,
            authorized: true,
            command: 'new_session',
            resetFailed: true,
            replyText: '重置本群短期会话失败，当前会话未变更，请稍后重试。',
            replyAllowedWhenAdminMuted: false,
          };
        }
      }
      case 'activity': {
        if (parsed.invalidArg !== undefined) {
          return {
            matched: true,
            handled: true,
            authorized: true,
            command: 'activity',
            replyText: `无效的活跃度档位 "${parsed.invalidArg}"，可选值：quiet | normal | lively。`,
            replyAllowedWhenAdminMuted: false,
          };
        }
        if (parsed.setTier !== undefined) {
          await session.setActivityOverride(parsed.setTier);
        }
        await session.waitForHydration();
        const status = session.getActivityStatus();
        const prefix =
          parsed.setTier !== undefined ? `已切换本群活跃度为 ${parsed.setTier} | ` : '';
        const replyText = `${prefix}当前活跃度：${status.activity} | 状态：${status.state} | 管理员静音：${status.adminMuted ? '是' : '否'} | 平台可发送：${status.platformSendable ? '是' : '否'} | 近1分钟消息：${status.recentInboundPerMinute} 条 | 机器人近1分钟发言：${status.botMessagesLastMinute} 条`;
        return {
          matched: true,
          handled: true,
          authorized: true,
          command: 'activity',
          replyText,
          replyAllowedWhenAdminMuted: parsed.setTier === undefined,
        };
      }
    }
  }
}
