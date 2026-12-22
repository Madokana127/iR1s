import { parseArgs } from 'node:util';
import { APP_SLUG, loadConfig } from '../config/index.js';
import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/parser.js';
import {
  DEFAULT_ADMIN_CLAIM_TTL_SECONDS,
  MAX_ADMIN_CLAIM_TTL_SECONDS,
  MIN_ADMIN_CLAIM_TTL_SECONDS,
  createAdminClaimToken,
  getAdminClaimStatus,
  readDynamicAdminPrincipalsSync,
  writeDynamicAdminPrincipals,
  type DynamicAdminPrincipal,
} from '../core/admin-claim.js';
import type { Platform } from '../core/events.js';
import { sanitizeExtensionOutputText } from '../extensions/index.js';
import type { CliIo } from './index.js';

const VALID_PLATFORMS: readonly Platform[] = ['onebot11', 'qqbot', 'sim'];

export interface AdminCliOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly clock?: { now(): number };
}

export function formatAdminHelpText(): string {
  return [
    `${APP_SLUG} admin - 管理一次性管理员绑定令牌与动态绑定管理员（无需停 bot）`,
    '',
    '用法:',
    `  ${APP_SLUG} admin token [--bot <dir> | -c/--config <path>] [--ttl <秒>]`,
    `  ${APP_SLUG} admin list [--bot <dir> | -c/--config <path>]`,
    `  ${APP_SLUG} admin revoke [--bot <dir> | -c/--config <path>] (--user <[platform:]userId> | --all)`,
    '',
    '子命令:',
    '  token   生成一次性高熵绑定令牌（明文仅打印一次；磁盘只存 SHA-256 哈希与过期时间）',
    '  list    只读列出静态配置管理员、群内令牌绑定管理员与当前待认领令牌剩余时间',
    '  revoke  撤销单个或全部群内令牌绑定的动态管理员（运行中的 bot 下一条消息自动感知）',
    '',
    '选项:',
    '  -h, --help               显示本帮助',
    `      --bot <dir>          指定独立 bot 目录（与 -c 互斥）`,
    '  -c, --config <path>      指定配置文件路径（与 --bot 互斥；都省略时自动发现当前目录配置）',
    `      --ttl <秒>           [token] 令牌有效期整数秒（${MIN_ADMIN_CLAIM_TTL_SECONDS}..${MAX_ADMIN_CLAIM_TTL_SECONDS}，默认 ${DEFAULT_ADMIN_CLAIM_TTL_SECONDS}）`,
    '      --user <[platform:]userId>  [revoke] 撤销指定动态管理员（省略平台时要求唯一匹配）',
    '      --all                [revoke] 撤销全部动态管理员（与 --user 互斥必选其一）',
    '',
    '示例:',
    `  ${APP_SLUG} admin token --bot ./bots/bot-a`,
    `  ${APP_SLUG} admin list --bot ./bots/bot-a`,
    `  ${APP_SLUG} admin revoke --bot ./bots/bot-a --user qqbot:MEMBER_OPENID`,
    `  ${APP_SLUG} admin revoke --bot ./bots/bot-a --all`,
  ].join('\n');
}

const ADMIN_USAGE = `[admin] 参数无效，用法: ${APP_SLUG} admin token|list|revoke [--bot <dir> | -c/--config <path>] [--ttl <秒>] [--user <[platform:]userId> | --all]`;

function sanitizeForTerminal(value: string, max = 128): string {
  return sanitizeExtensionOutputText(value, max);
}

function formatClaimTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return '未知';
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return '未知';
  }
  return `${date.toISOString()}（${timestampMs} ms）`;
}

function parseTtlSeconds(raw: string | undefined, io: CliIo): number | null {
  if (raw === undefined) {
    return DEFAULT_ADMIN_CLAIM_TTL_SECONDS;
  }
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) {
    io.stderr(
      `[admin] --ttl 必须为 ${MIN_ADMIN_CLAIM_TTL_SECONDS}..${MAX_ADMIN_CLAIM_TTL_SECONDS} 之间的整数秒`,
    );
    return null;
  }
  const value = Number(trimmed);
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_ADMIN_CLAIM_TTL_SECONDS ||
    value > MAX_ADMIN_CLAIM_TTL_SECONDS
  ) {
    io.stderr(
      `[admin] --ttl 必须为 ${MIN_ADMIN_CLAIM_TTL_SECONDS}..${MAX_ADMIN_CLAIM_TTL_SECONDS} 之间的整数秒`,
    );
    return null;
  }
  return value;
}

function splitUserSelector(raw: string): { platform?: Platform; userId: string } {
  for (const platform of VALID_PLATFORMS) {
    const prefix = `${platform}:`;
    if (raw.startsWith(prefix)) {
      return { platform, userId: raw.slice(prefix.length) };
    }
  }
  return { userId: raw };
}

function matchesPrincipal(
  principal: { readonly platform: Platform; readonly userId: string },
  selector: { readonly platform?: Platform; readonly userId: string },
): boolean {
  return (
    principal.userId === selector.userId &&
    (selector.platform === undefined || principal.platform === selector.platform)
  );
}

async function runTokenCommand(params: {
  readonly dataDir: string;
  readonly commandPrefix: string;
  readonly ttlSeconds: number;
  readonly nowMs: number;
  readonly io: CliIo;
}): Promise<number> {
  try {
    const created = await createAdminClaimToken(params.dataDir, {
      ttlSeconds: params.ttlSeconds,
      nowMs: params.nowMs,
    });
    params.io.stdout(
      `已生成一次性管理员绑定令牌（有效 ${created.ttlSeconds} 秒，仅显示一次，单次有效；无需重启正在运行的 bot）：`,
    );
    params.io.stdout(`  ${params.commandPrefix}mngr ${created.token}`);
    params.io.stdout('群内发送示例（可带一个前置 @机器人）：');
    params.io.stdout(`  @机器人 ${params.commandPrefix}mngr ${created.token}`);
    params.io.stdout('令牌明文仅显示在此处，磁盘只保存 SHA-256 哈希与过期时间。');
    return 0;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    params.io.stderr(`[admin] 生成一次性令牌失败: ${sanitizeForTerminal(message, 240)}`);
    return 1;
  }
}

function runListCommand(params: {
  readonly dataDir: string;
  readonly staticUsers: readonly { readonly platform: Platform; readonly userId: string }[];
  readonly knownBotIds: ReadonlySet<string>;
  readonly nowMs: number;
  readonly io: CliIo;
}): number {
  const { io } = params;
  const dynamicUsers = readDynamicAdminPrincipalsSync(params.dataDir);
  const claimStatus = getAdminClaimStatus(params.dataDir, params.nowMs);

  io.stdout('管理员列表：');
  io.stdout(`静态配置管理员（config.admin.users）：${params.staticUsers.length} 人`);
  if (params.staticUsers.length === 0) {
    io.stdout('  （无）');
  } else {
    for (const principal of params.staticUsers) {
      const safeUser = sanitizeForTerminal(principal.userId, 128);
      io.stdout(`  - [${principal.platform}] ${safeUser}（来源：配置文件静态；状态：生效）`);
    }
  }

  io.stdout(`动态绑定管理员（${'admin-principals.json'}）：${dynamicUsers.length} 人`);
  if (dynamicUsers.length === 0) {
    io.stdout('  （无）');
  } else {
    for (const principal of dynamicUsers) {
      const safeUser = sanitizeForTerminal(principal.userId, 128);
      const ignored =
        (principal.platform === 'sim' && principal.userId.startsWith(SIM_NICK_USER_ID_PREFIX)) ||
        params.knownBotIds.has(principal.userId);
      const statusNote = ignored ? '；状态：鉴权时忽略（机器人或临时 sim ID）' : '；状态：生效';
      io.stdout(
        `  - [${principal.platform}] ${safeUser}（来源：群内令牌绑定；绑定时间：${formatClaimTime(principal.claimedAt)}${statusNote}）`,
      );
    }
  }

  if (!claimStatus.exists) {
    io.stdout('待认领一次性令牌：无');
  } else if (claimStatus.active) {
    io.stdout(`待认领一次性令牌：有效（剩余约 ${claimStatus.remainingSeconds ?? 0} 秒）`);
  } else {
    io.stdout('待认领一次性令牌：已过期或无效');
  }
  return 0;
}

async function runRevokeCommand(params: {
  readonly dataDir: string;
  readonly staticUsers: readonly { readonly platform: Platform; readonly userId: string }[];
  readonly all: boolean;
  readonly userSelector: string | undefined;
  readonly io: CliIo;
}): Promise<number> {
  const { io } = params;
  const dynamicUsers = readDynamicAdminPrincipalsSync(params.dataDir);
  let removed: DynamicAdminPrincipal[];
  let remaining: DynamicAdminPrincipal[];

  if (params.all) {
    removed = dynamicUsers;
    remaining = [];
  } else {
    const rawSelector = (params.userSelector ?? '').trim();
    if (rawSelector.length === 0) {
      io.stderr('[admin] --user 不能为空');
      return 1;
    }
    const selector = splitUserSelector(rawSelector);
    if (selector.userId.trim().length === 0) {
      io.stderr('[admin] --user 必须包含非空 userId');
      return 1;
    }
    const matches = dynamicUsers.filter((principal) => matchesPrincipal(principal, selector));
    if (matches.length === 0) {
      const staticMatch = params.staticUsers.filter((principal) =>
        matchesPrincipal(principal, selector),
      );
      io.stderr(`未找到匹配的动态绑定管理员：${sanitizeForTerminal(rawSelector, 128)}`);
      if (staticMatch.length > 0) {
        io.stderr('提示：该用户存在于静态配置 admin.users，需手动修改配置文件才能移除。');
      }
      return 1;
    }
    if (selector.platform === undefined && matches.length > 1) {
      io.stderr('匹配到多条动态绑定管理员记录，请使用 <platform>:<userId> 指定：');
      for (const principal of matches) {
        io.stderr(`  - [${principal.platform}] ${sanitizeForTerminal(principal.userId, 128)}`);
      }
      return 1;
    }
    removed = matches;
    remaining = dynamicUsers.filter((principal) => !matches.includes(principal));
  }

  try {
    await writeDynamicAdminPrincipals(params.dataDir, remaining);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`[admin] 写入动态管理员列表失败: ${sanitizeForTerminal(message, 240)}`);
    return 1;
  }

  if (params.all) {
    io.stdout(`已撤销全部动态绑定管理员（${removed.length} 人）。`);
  } else {
    io.stdout(`已撤销 ${removed.length} 条动态绑定管理员记录：`);
  }
  for (const principal of removed) {
    io.stdout(`  - [${principal.platform}] ${sanitizeForTerminal(principal.userId, 128)}`);
  }
  const staticMatches = params.staticUsers.filter((principal) =>
    params.all
      ? false
      : matchesPrincipal(principal, splitUserSelector((params.userSelector ?? '').trim())),
  );
  if (staticMatches.length > 0) {
    io.stdout('提示：以下用户同时存在于静态配置 admin.users，需手动修改配置文件才能移除：');
    for (const principal of staticMatches) {
      io.stdout(`  - [${principal.platform}] ${sanitizeForTerminal(principal.userId, 128)}`);
    }
  }
  io.stdout('提示：正在运行的 bot 会在下一条消息自动感知撤销结果，无需重启。');
  return 0;
}

export async function runAdminCliCommand(
  argv: readonly string[],
  io: CliIo,
  options: AdminCliOptions = {},
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        help: { type: 'boolean', short: 'h' },
        bot: { type: 'string' },
        config: { type: 'string', short: 'c' },
        ttl: { type: 'string' },
        user: { type: 'string' },
        all: { type: 'boolean' },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`参数错误: ${sanitizeForTerminal(message, 240)}`);
    io.stderr(ADMIN_USAGE);
    return 1;
  }

  if (parsed.values.help === true) {
    io.stdout(formatAdminHelpText());
    return 0;
  }

  if (parsed.positionals.length !== 1) {
    io.stderr(ADMIN_USAGE);
    return 1;
  }
  const action = parsed.positionals[0];
  if (action !== 'token' && action !== 'list' && action !== 'revoke') {
    io.stderr(ADMIN_USAGE);
    return 1;
  }

  const botDir = parsed.values.bot;
  const configPath = parsed.values.config;
  if (botDir !== undefined && configPath !== undefined) {
    io.stderr('[admin] --bot 与 --config (-c) 不能同时指定');
    return 1;
  }
  if (botDir !== undefined && botDir.trim().length === 0) {
    io.stderr('[admin] 无效的 --bot 参数：bot 目录不能为空');
    return 1;
  }
  if (configPath !== undefined && configPath.trim().length === 0) {
    io.stderr('[admin] 无效的 --config 参数：配置文件路径不能为空');
    return 1;
  }

  const ttlRaw = parsed.values.ttl;
  if (ttlRaw !== undefined && action !== 'token') {
    io.stderr('[admin] --ttl 仅用于 admin token');
    return 1;
  }
  if (parsed.values.user !== undefined && action !== 'revoke') {
    io.stderr('[admin] --user 仅用于 admin revoke');
    return 1;
  }
  if (parsed.values.all === true && action !== 'revoke') {
    io.stderr('[admin] --all 仅用于 admin revoke');
    return 1;
  }
  if (action === 'revoke') {
    const hasUser = parsed.values.user !== undefined;
    const hasAll = parsed.values.all === true;
    if (hasUser && hasAll) {
      io.stderr('[admin] --user 与 --all 不能同时指定');
      return 1;
    }
    if (!hasUser && !hasAll) {
      io.stderr('[admin] admin revoke 必须指定 --user <[platform:]userId> 或 --all');
      return 1;
    }
    if (hasUser && (parsed.values.user ?? '').trim().length === 0) {
      io.stderr('[admin] --user 不能为空');
      return 1;
    }
  }

  let ttlSeconds = DEFAULT_ADMIN_CLAIM_TTL_SECONDS;
  if (action === 'token') {
    const parsedTtl = parseTtlSeconds(ttlRaw, io);
    if (parsedTtl === null) {
      return 1;
    }
    ttlSeconds = parsedTtl;
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const clock = options.clock ?? { now: () => Date.now() };

  let loaded;
  try {
    loaded = loadConfig({
      ...(botDir !== undefined ? { botDir } : {}),
      ...(configPath !== undefined ? { configPath } : {}),
      cwd,
      env,
      platform,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`[admin] 配置加载失败: ${sanitizeForTerminal(message, 400)}`);
    return 1;
  }

  const dataDir = loaded.config.store.dataDir;
  const commandPrefix = loaded.config.admin.commandPrefix;
  const nowMs = clock.now();

  if (action === 'token') {
    return runTokenCommand({ dataDir, commandPrefix, ttlSeconds, nowMs, io });
  }
  if (action === 'list') {
    return runListCommand({
      dataDir,
      staticUsers: loaded.config.admin.users,
      knownBotIds: new Set(loaded.config.behavior.knownBotIds),
      nowMs,
      io,
    });
  }
  return runRevokeCommand({
    dataDir,
    staticUsers: loaded.config.admin.users,
    all: parsed.values.all === true,
    userSelector: parsed.values.user,
    io,
  });
}
