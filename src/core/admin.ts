import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/parser.js';
import { redactGroupIdForLog, type AdminConfig, type BehaviorActivity } from '../config/index.js';
import type { BudgetLedger } from './budget.js';
import { sanitizeUserText } from './context.js';
import type { ChatMessage, Platform } from './events.js';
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
  readonly replyText?: string;
}

const VALID_ACTIVITIES: ReadonlySet<string> = new Set(['quiet', 'normal', 'lively']);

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

export interface AdminCommandHandlerOptions {
  readonly adminConfig: AdminConfig;
  readonly budgetLedger: BudgetLedger;
  readonly getSession: (groupId: string) => GroupSession | null;
  readonly selfUserId?: string | (() => string);
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly knownBotIds?: readonly string[];
  /** Present only when memory is enabled; also switches on the memory command parsing. */
  readonly memory?: AdminMemoryServicePort;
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
    return this.adminKeys.has(`${platform}\0${userId}`);
  }

  private formatMinutesAgo(updatedAt: number): string {
    const minutes = Math.max(0, Math.floor((this.clock.now() - updatedAt) / 60_000));
    return `${minutes} 分钟前`;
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
    options: { inserted: boolean },
  ): Promise<AdminCommandResult> {
    if (
      !options.inserted ||
      message.isHistoryBackfill === true ||
      message.isSelf ||
      message.sender.isBot === true ||
      this.knownBotIdsSet.has(message.sender.userId)
    ) {
      return { matched: false, handled: false };
    }

    if (this.isGroupAllowed !== undefined && !this.isGroupAllowed(message.groupId)) {
      return { matched: false, handled: false };
    }

    const resolvedSelfUserId = this.getSelfUserId();
    const parsed = parseAdminCommandFromMessage(message, {
      commandPrefix: this.commandPrefix,
      ...(resolvedSelfUserId !== undefined ? { selfUserId: resolvedSelfUserId } : {}),
      ...(this.memory !== undefined ? { memoryCommands: true } : {}),
    });
    if (parsed === null) {
      return { matched: false, handled: false };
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
      };
    }

    if (!this.isAuthorized(message.platform, message.sender.userId)) {
      return {
        matched: true,
        handled: true,
        authorized: false,
        command: parsed.kind,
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
        };
      }
      case 'activity': {
        if (parsed.invalidArg !== undefined) {
          return {
            matched: true,
            handled: true,
            authorized: true,
            command: 'activity',
            replyText: `无效的活跃度档位 "${parsed.invalidArg}"，可选值：quiet | normal | lively。`,
          };
        }
        if (parsed.setTier !== undefined) {
          await session.setActivityOverride(parsed.setTier);
        }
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
        };
      }
    }
  }
}
