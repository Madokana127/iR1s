import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/parser.js';
import { redactGroupIdForLog, type AdminConfig, type BehaviorActivity } from '../config/index.js';
import type { BudgetLedger } from './budget.js';
import type { ChatMessage, Platform } from './events.js';
import type { GroupSession } from './session.js';

export type ParsedAdminCommand =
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
  return parseAdminCommand(commandText, options?.commandPrefix ?? '/');
}

export function parseAdminCommand(rawText: string, commandPrefix = '/'): ParsedAdminCommand | null {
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

export interface AdminCommandHandlerOptions {
  readonly adminConfig: AdminConfig;
  readonly budgetLedger: BudgetLedger;
  readonly getSession: (groupId: string) => GroupSession | null;
  readonly selfUserId?: string | (() => string);
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly knownBotIds?: readonly string[];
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
    });
    if (parsed === null) {
      return { matched: false, handled: false };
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
