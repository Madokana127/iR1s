import { parseArgs } from 'node:util';
import { APP_SLUG } from '../config/constants.js';
import { DataDirLockError, type DataDirLockOptions } from '../store/data-dir-lock.js';
import {
  GROUP_RECOVERY_SUPPORTED_USER_VERSION,
  GroupRecoveryError,
  inspectGroupStates,
  isValidQqbotGroupSelector,
  previewGroupRecovery,
  recoverRemovedQqbotGroup,
  type GroupStatusEntry,
} from '../store/group-recovery.js';
import type { CliIo } from './index.js';

const USAGE = `[groups] 参数无效，用法: ${APP_SLUG} groups status --db <已有数据库文件> | ${APP_SLUG} groups recover --db <已有数据库文件> --group <精确选择器> [--dry-run | --confirm]`;
const DUPLICATE_OPTION = '[groups] 检测到重复参数，已拒绝执行';
const CONFLICTING_MODE = '[groups] --dry-run 与 --confirm 互斥，不能同时指定';
const INVALID_SELECTOR =
  '[groups] --group 必须为精确的 qqbot 脱敏短选择器（格式 qqbot:<16位小写十六进制>），不支持前缀、多选或原始标识';

export interface GroupsCommandOptions {
  readonly clock?: { now(): number };
  readonly lockOptions?: DataDirLockOptions;
}

type ParsedGroupsCommand =
  | { readonly kind: 'help' }
  | { readonly kind: 'status'; readonly dbPath: string }
  | {
      readonly kind: 'recover';
      readonly dbPath: string;
      readonly groupSelector: string;
      readonly confirm: boolean;
    };

export function formatGroupsHelpText(): string {
  return [
    `${APP_SLUG} groups - 离线查看群状态与显式恢复单个 QQBot 遗留 removed`,
    '',
    '用法:',
    `  ${APP_SLUG} groups status --db <已有数据库文件>`,
    `  ${APP_SLUG} groups recover --db <已有数据库文件> --group <精确选择器> [--dry-run | --confirm]`,
    '',
    '说明:',
    '  - 仅操作显式传入的已有实例数据库，不读取配置文件或环境变量，不联网，不初始化或迁移数据库。',
    '  - status、recover 默认预览与 --dry-run 为严格只读操作，不写入数据库，也不创建数据库文件。',
    '  - 执行 recover 时 --db 必须与 status 为同一实例数据库；若存在多个 removed 且无法确定对应目标群，请勿猜选。',
    '  - 仅显式传入 --confirm 时获取真实 dataDir 独占锁并在单事务内更新目标 qqbot removed 单行；保留 admin_muted、activity_override、平台 muted 与其他群/表。',
    '  - 本命令无法代为核验机器人是否已重新入群；--confirm 代表你本人已核实重新入群且已停止 bot。',
  ].join('\n');
}

function parseGroupsArguments(argv: readonly string[], io: CliIo): ParsedGroupsCommand | null {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    return { kind: 'help' };
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        db: { type: 'string', multiple: true },
        group: { type: 'string', multiple: true },
        'dry-run': { type: 'boolean', multiple: true },
        confirm: { type: 'boolean', multiple: true },
      },
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
  } catch {
    io.stderr(USAGE);
    return null;
  }

  if (parsed.tokens.some((token) => token.kind === 'option-terminator')) {
    io.stderr(USAGE);
    return null;
  }

  const action = parsed.positionals[0];
  if (parsed.positionals.length !== 1 || (action !== 'status' && action !== 'recover')) {
    io.stderr(USAGE);
    return null;
  }

  const dbValues = parsed.values.db ?? [];
  const groupValues = parsed.values.group ?? [];
  const dryRunValues = parsed.values['dry-run'] ?? [];
  const confirmValues = parsed.values.confirm ?? [];

  if (
    dbValues.length > 1 ||
    groupValues.length > 1 ||
    dryRunValues.length > 1 ||
    confirmValues.length > 1
  ) {
    io.stderr(DUPLICATE_OPTION);
    return null;
  }

  const dbPath = dbValues[0];
  if (dbPath === undefined || dbPath.trim().length === 0) {
    io.stderr(USAGE);
    return null;
  }

  if (action === 'status') {
    if (groupValues.length > 0 || dryRunValues.length > 0 || confirmValues.length > 0) {
      io.stderr(USAGE);
      return null;
    }
    return { kind: 'status', dbPath };
  }

  if (dryRunValues.length > 0 && confirmValues.length > 0) {
    io.stderr(CONFLICTING_MODE);
    return null;
  }

  const groupSelector = groupValues[0];
  if (groupSelector === undefined) {
    io.stderr(USAGE);
    return null;
  }

  if (!isValidQqbotGroupSelector(groupSelector)) {
    io.stderr(INVALID_SELECTOR);
    return null;
  }

  return {
    kind: 'recover',
    dbPath,
    groupSelector,
    confirm: confirmValues.length === 1,
  };
}

function formatTimestamp(ms: number | null): string {
  if (ms === null) {
    return '无';
  }
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(ms) : date.toISOString();
}

function formatBoolean(value: boolean): string {
  return value ? '是' : '否';
}

function formatActivityOverride(value: GroupStatusEntry['activityOverride']): string {
  return value ?? '默认';
}

function formatRecoverability(entry: GroupStatusEntry): string {
  if (entry.recoverable) {
    return entry.adminMuted ? '是（恢复后仍保留管理员静音）' : '是';
  }
  if (entry.platform !== 'qqbot') {
    return '否（仅支持 qqbot）';
  }
  if (entry.sendabilityStatus === 'muted') {
    return '否（平台禁言不可恢复）';
  }
  return '否（非 removed）';
}

function describeFailure(error: unknown, isWrite: boolean): string {
  if (error instanceof DataDirLockError) {
    return '[groups] 数据目录已被占用（bot 可能正在运行），已拒绝写入；请先停止 bot 后重试';
  }
  if (error instanceof GroupRecoveryError) {
    switch (error.reason) {
      case 'invalid_selector':
        return INVALID_SELECTOR;
      case 'invalid_timestamp':
        return '[groups] 系统时钟时间无效，已拒绝执行';
      case 'db_unavailable':
        return '[groups] 数据库文件不存在、不是有效普通文件或无法读取，未执行任何修改';
      case 'sidecar_present':
        return '[groups] 检测到数据库旁文件（-wal/-shm/-journal），请先确保 bot 已停止且数据库干净关闭，切勿手删旁文件';
      case 'unsupported_database':
        return `[groups] 数据库版本或表结构与预期不符（要求版本 ${GROUP_RECOVERY_SUPPORTED_USER_VERSION}），已拒绝操作`;
      case 'group_not_found':
        return '[groups] 未找到匹配的 qqbot 群记录，未执行任何修改';
      case 'ambiguous_selector':
        return '[groups] 选择器存在歧义（命中多条记录），已拒绝执行';
      case 'platform_muted':
        return '[groups] 目标群当前状态为 muted（平台禁言），不可通过此命令恢复，未执行任何修改';
      case 'already_sendable':
        return '[groups] 目标群当前状态已为 sendable（非 removed），无需恢复，未执行任何修改';
      case 'state_changed':
        return '[groups] 事务内状态校验未通过，已回滚并释放锁，未修改数据库';
    }
  }
  if (isWrite) {
    return '[groups] 写入失败，已回滚并释放锁，未修改数据库';
  }
  return '[groups] 读取失败，未执行任何修改';
}

function printStatusReport(
  io: CliIo,
  groups: readonly GroupStatusEntry[],
  recoverableCount: number,
): void {
  io.stdout('只读检查完成，未修改数据库。');
  io.stdout(`群状态总计：${groups.length}（可恢复的 qqbot removed：${recoverableCount}）`);
  io.stdout('说明：选择器为稳定脱敏哈希，不输出原始群标识、配置或文件路径。');
  io.stdout(
    '提醒：后续执行 recover 时 --db 必须与本次 status 为同一实例数据库；若存在多个 removed 且无法凭时间和消息记录确定目标群，请勿猜选。',
  );
  if (groups.length === 0) {
    return;
  }
  groups.forEach((entry, index) => {
    io.stdout('');
    io.stdout(`${index + 1}. 选择器: ${entry.selector}`);
    io.stdout(
      `   平台: ${entry.platform} | 发送状态: ${entry.sendabilityStatus} | 管理员静音: ${formatBoolean(entry.adminMuted)} | 活跃度覆盖: ${formatActivityOverride(entry.activityOverride)} | 可恢复: ${formatRecoverability(entry)}`,
    );
    io.stdout(
      `   状态时间: ${formatTimestamp(entry.lastSendabilityTimestamp)} | 更新时间: ${formatTimestamp(entry.updatedAt)} | 入库消息: ${entry.messageCount} (最近: ${formatTimestamp(entry.latestMessageAt)})`,
    );
  });
}

function runStatus(dbPath: string, io: CliIo): number {
  try {
    const snapshot = inspectGroupStates(dbPath);
    printStatusReport(io, snapshot.groups, snapshot.recoverableCount);
    return 0;
  } catch (error: unknown) {
    io.stderr(describeFailure(error, false));
    return 1;
  }
}

function runRecoverPreview(
  dbPath: string,
  selector: string,
  io: CliIo,
  options: GroupsCommandOptions,
): number {
  try {
    const preview = previewGroupRecovery(
      dbPath,
      selector,
      options.clock !== undefined ? { clock: options.clock } : {},
    );
    io.stdout('恢复预览（只读，未修改数据库）');
    io.stdout(`选择器: ${preview.selector}`);
    io.stdout(`平台: ${preview.before.platform}`);
    io.stdout(
      `当前状态: sendability=${preview.before.sendabilityStatus} | admin_muted=${formatBoolean(preview.before.adminMuted)} | activity_override=${formatActivityOverride(preview.before.activityOverride)}`,
    );
    io.stdout(
      `当前记录时间: last_sendability_timestamp=${formatTimestamp(preview.before.lastSendabilityTimestamp)} | updated_at=${formatTimestamp(preview.before.updatedAt)} | 入库消息: ${preview.before.messageCount} (最近: ${formatTimestamp(preview.before.latestMessageAt)})`,
    );
    io.stdout(
      `预计变更: sendability=${preview.before.sendabilityStatus} -> ${preview.plannedSendabilityStatus}（仅更新该单行，保留 admin_muted、activity_override 及其他群/表）`,
    );
    io.stdout(
      `预计时间: last_sendability_timestamp=${formatTimestamp(preview.plannedLastSendabilityTimestamp)} | updated_at=${formatTimestamp(preview.plannedUpdatedAt)}`,
    );
    if (preview.before.adminMuted) {
      io.stdout(
        '保留提醒: 该群当前处于管理员静音（admin_muted=是），恢复后仍保持静音，不会自动解除。',
      );
    }
    io.stdout(
      '实例提醒: 请确认 --db 与此前 status 为同一实例数据库；若该库存在多个 removed 且无法确定对应目标群，请勿猜选。',
    );
    io.stdout(
      '核验提醒: 本命令为本地离线操作，无法代为核验机器人是否已重新入群；仅在你本人已核实重新入群且已停止 bot 后，再追加 --confirm 执行写入（--confirm 代表本人已核实）。',
    );
    return 0;
  } catch (error: unknown) {
    io.stderr(describeFailure(error, false));
    return 1;
  }
}

async function runRecoverConfirm(
  dbPath: string,
  selector: string,
  io: CliIo,
  options: GroupsCommandOptions,
): Promise<number> {
  let result;
  try {
    result = await recoverRemovedQqbotGroup(dbPath, selector, {
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
      ...(options.lockOptions !== undefined ? { lockOptions: options.lockOptions } : {}),
    });
  } catch (error: unknown) {
    io.stderr(describeFailure(error, true));
    return 1;
  }

  try {
    io.stdout('已恢复目标群（已获取实例锁并在单事务内更新 1 行）');
    io.stdout(`选择器: ${result.selector}`);
    io.stdout(`平台: ${result.after.platform}`);
    io.stdout(
      `状态变更: sendability=${result.before.sendabilityStatus} -> ${result.after.sendabilityStatus}`,
    );
    io.stdout(
      `保留字段: admin_muted=${formatBoolean(result.after.adminMuted)}（未变更） | activity_override=${formatActivityOverride(result.after.activityOverride)}（未变更）`,
    );
    io.stdout(
      `时间变更: last_sendability_timestamp=${formatTimestamp(result.before.lastSendabilityTimestamp)} -> ${formatTimestamp(result.after.lastSendabilityTimestamp)} | updated_at=${formatTimestamp(result.before.updatedAt)} -> ${formatTimestamp(result.after.updatedAt)}`,
    );
    if (result.after.adminMuted) {
      io.stdout('保留提醒: 该群仍处于管理员静音（admin_muted=是），未被自动解除。');
    }
    io.stdout(
      '确认说明: 本命令无法代为核验机器人是否已重新入群；本次 --confirm 视为你本人已核实重新入群。其他群、其他平台及消息/记忆/预算等表均未修改。',
    );
  } catch {
    return 0;
  }
  return 0;
}

export async function runGroupsCommand(
  argv: readonly string[],
  io: CliIo,
  options: GroupsCommandOptions = {},
): Promise<number> {
  const parsed = parseGroupsArguments(argv, io);
  if (parsed === null) {
    return 1;
  }
  if (parsed.kind === 'help') {
    io.stdout(formatGroupsHelpText());
    return 0;
  }
  if (parsed.kind === 'status') {
    return runStatus(parsed.dbPath, io);
  }
  if (!parsed.confirm) {
    return runRecoverPreview(parsed.dbPath, parsed.groupSelector, io, options);
  }
  return runRecoverConfirm(parsed.dbPath, parsed.groupSelector, io, options);
}
