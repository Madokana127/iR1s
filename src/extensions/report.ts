import type { AdapterKind } from '../config/index.js';
import type { Platform } from '../core/events.js';
import type { ExtensionApprovalRecord } from '../store/types.js';
import type { ExtensionConfigEntry } from './config.js';
import type { PrepareExtensionLaunchResult } from './launch.js';
import { formatQualifiedExtensionToolName } from './manifest.js';
import type { ExtensionStatus, ResolvedExtension } from './resolve.js';

/* eslint-disable no-control-regex */
const ANSI_OSC_PATTERN = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)?/g;
const ANSI_CSI_PATTERN = /(?:\u001B\[|\u009B)[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_TWO_CHAR_PATTERN = /\u001B[@-Z\\-_]/g;
const LINE_BREAK_OR_TAB_PATTERN = /[\r\n\t\u000B\u000C\u0085\u2028\u2029]+/g;
/* eslint-enable no-control-regex */
const CONTROL_AND_INVISIBLE_PATTERN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

export const DEFAULT_EXTENSION_OUTPUT_MAX_CHARS = 200;

export const EXTENSION_STATUS_LABELS: Readonly<Record<ExtensionStatus, string>> = Object.freeze({
  builtin: '内置',
  approved: '已确认',
  unapproved: '未确认',
  hash_changed: '清单已变更需重新确认',
  manifest_error: '清单错误',
  unknown_builtin: '未知内置扩展',
  disabled: '已禁用',
});

export function formatExtensionStatusLabel(status: ExtensionStatus): string {
  return EXTENSION_STATUS_LABELS[status];
}

/**
 * Maps configured `adapter` (`'sim' | 'qqbot'`) to unified runtime `Platform`,
 * matching `BotRuntime` (`src/runtime/runtime.ts`) and `runBotCommand` (`src/cli/run.ts`).
 */
export function resolveAdapterPlatform(adapter: AdapterKind | undefined): Platform {
  return adapter === 'qqbot' ? 'qqbot' : 'sim';
}

/**
 * Sanitizes untrusted manifest / YAML strings for single-line terminal and log output:
 * strips ANSI CSI/OSC/ESC sequences, collapses line breaks into spaces, removes
 * C0/C1/invisible control chars, and truncates long values safely by codepoints.
 */
export function sanitizeExtensionOutputText(
  text: string,
  maxCodepoints: number = DEFAULT_EXTENSION_OUTPUT_MAX_CHARS,
): string {
  const withoutAnsi = text
    .toWellFormed()
    .replace(ANSI_OSC_PATTERN, '')
    .replace(ANSI_CSI_PATTERN, '')
    .replace(ANSI_ESC_TWO_CHAR_PATTERN, '');
  const singleLine = withoutAnsi
    .replace(LINE_BREAK_OR_TAB_PATTERN, ' ')
    .replace(CONTROL_AND_INVISIBLE_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (maxCodepoints <= 0) {
    return '';
  }
  const chars = Array.from(singleLine);
  if (chars.length <= maxCodepoints) {
    return singleLine;
  }
  if (maxCodepoints === 1) {
    return '…';
  }
  return `${chars.slice(0, maxCodepoints - 1).join('')}…`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getTerminalDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3ffff)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

function padDisplayWidth(text: string, targetWidth: number): string {
  const diff = targetWidth - getTerminalDisplayWidth(text);
  return diff > 0 ? `${text}${' '.repeat(diff)}` : text;
}

function formatTableRow(cells: readonly string[], widths: readonly number[]): string {
  return cells.map((cell, idx) => padDisplayWidth(cell, widths[idx] ?? 0)).join('  ');
}

export function formatExtensionsTableLines(extensions: readonly ResolvedExtension[]): string[] {
  if (extensions.length === 0) {
    return ['暂无扩展'];
  }

  const headers = ['id', '来源', '启用', '群', '状态', '版本', '哈希前 12 位'] as const;
  const rows = extensions.map((ext) => {
    const idText = sanitizeExtensionOutputText(ext.id, 32);
    const sourceText =
      ext.source.kind === 'builtin'
        ? 'builtin'
        : sanitizeExtensionOutputText(`path:${ext.source.rawDir}`, 64);
    const enabledText = ext.enabled ? '是' : '否';
    const groupsText =
      ext.groups === 'all'
        ? 'all'
        : sanitizeExtensionOutputText(
            ext.groups.map((g) => sanitizeExtensionOutputText(g, 64)).join(','),
            64,
          );
    const statusText = formatExtensionStatusLabel(ext.status);
    const versionText =
      ext.manifest !== undefined ? sanitizeExtensionOutputText(ext.manifest.version, 32) : '-';
    const hashPrefix =
      ext.manifestHash !== undefined
        ? sanitizeExtensionOutputText(ext.manifestHash, 64).slice(0, 12)
        : '-';
    return [idText, sourceText, enabledText, groupsText, statusText, versionText, hashPrefix];
  });

  const widths = headers.map((header, colIdx) => {
    let maxW = getTerminalDisplayWidth(header);
    for (const row of rows) {
      const cell = row[colIdx] ?? '';
      maxW = Math.max(maxW, getTerminalDisplayWidth(cell));
    }
    return maxW;
  });

  const divider = widths.map((w) => '-'.repeat(w)).join('  ');
  return [
    formatTableRow(headers, widths),
    divider,
    ...rows.map((row) => formatTableRow(row, widths)),
  ];
}

function describeParameterType(propSchema: unknown): string {
  if (!isPlainRecord(propSchema)) {
    return 'any';
  }
  const rawType = propSchema['type'];
  if (typeof rawType === 'string') {
    if (rawType === 'array' && isPlainRecord(propSchema['items'])) {
      const itemType = propSchema['items']['type'];
      if (typeof itemType === 'string') {
        return `array<${sanitizeExtensionOutputText(itemType, 24)}>`;
      }
    }
    return sanitizeExtensionOutputText(rawType, 24);
  }
  if (Array.isArray(rawType)) {
    const parts = rawType
      .filter((item): item is string => typeof item === 'string')
      .map((item) => sanitizeExtensionOutputText(item, 24));
    if (parts.length > 0) {
      return parts.join('|');
    }
  }
  if ('const' in propSchema) {
    return 'const';
  }
  if ('enum' in propSchema) {
    return 'enum';
  }
  return 'any';
}

function formatToolParametersSummary(parameters: Readonly<Record<string, unknown>>): string {
  const rawProps = parameters['properties'];
  if (!isPlainRecord(rawProps)) {
    return 'additionalProperties' in parameters && parameters['additionalProperties'] !== false
      ? '(任意键值参数)'
      : '(无参数)';
  }
  const propKeys = Object.keys(rawProps);
  if (propKeys.length === 0) {
    return 'additionalProperties' in parameters && parameters['additionalProperties'] !== false
      ? '(任意键值参数)'
      : '(无参数)';
  }

  const requiredSet = new Set<string>();
  const rawRequired = parameters['required'];
  if (Array.isArray(rawRequired)) {
    for (const key of rawRequired) {
      if (typeof key === 'string') {
        requiredSet.add(key);
      }
    }
  }

  return propKeys
    .map((key) => {
      const safeKey = sanitizeExtensionOutputText(key, 64);
      const typeLabel = describeParameterType(rawProps[key]);
      const reqLabel = requiredSet.has(key) ? '必填' : '可选';
      return `${safeKey}: ${typeLabel} (${reqLabel})`;
    })
    .join(', ');
}

export function formatExtensionPermissionsNotice(): readonly string[] {
  return [
    '关于权限声明（本机实际强制情况）:',
    '  - kind=node：已启用 Node --permission，扩展只能读扩展目录与 work 目录；只有清单声明 fsWrite: true 才能写 work 目录；子进程、worker_threads 与原生模块一律禁止；扩展目录或 work 目录内指向目录外的软链接会导致拒绝启动。',
    '  - kind=node 联网：仅当 Node 26 及以上且声明 network: none 时才强制禁网；一旦声明了域名就整体放开（Node 无法按域名放行，见 docs/extensions-design.md 第 2.1 节）；Node 24 无法禁网。',
    '  - kind=process：没有任何沙箱；network 与 fsWrite 只是作者声明，宿主不强制。',
    '  - chatContext：目前不向扩展提供任何聊天内容，扩展只会收到工具参数。',
    '  - 环境变量：只传 extensions.yaml 中该条目的 env（并剔除宿主密钥名等敏感项），外加 MCP SDK 默认携带的 HOME、PATH、USER 等基础变量。',
    '  - 宿主（M4-1 注册表）对每次调用强制执行：单次超时（timeoutMs）、返回字节上限（maxResultBytes）、每分钟调用频次（maxCallsPerMinute）。',
    '  - 确认启用即表示信任该扩展作者及扩展目录中的可执行代码（清单哈希不校验代码文件）。',
  ];
}

export interface FormatExtensionDetailParams {
  readonly entry: ExtensionConfigEntry;
  readonly resolved: ResolvedExtension;
  readonly approvals: readonly ExtensionApprovalRecord[];
  readonly approvalsError?: string;
  /** Result of a read-only launch preflight; shown as the enforced limits on this host. */
  readonly launchPreflight?: PrepareExtensionLaunchResult;
}

/**
 * Formats the shared detail summary printed by both `ext show` and `ext approve`.
 * Never prints `entry.env` values (keys only) and sanitizes every untrusted string.
 */
export function formatExtensionDetailLines(params: FormatExtensionDetailParams): string[] {
  const { entry, resolved, approvals, approvalsError, launchPreflight } = params;
  const lines: string[] = [];

  const sourceText =
    entry.source.kind === 'builtin'
      ? 'builtin'
      : `path:${sanitizeExtensionOutputText(entry.source.rawDir, 160)} -> ${sanitizeExtensionOutputText(entry.source.resolvedDir, 200)}`;

  const rawGroupsText =
    entry.groups === 'all'
      ? 'all'
      : entry.groups.map((g) => sanitizeExtensionOutputText(g, 80)).join(', ');
  const normalizedGroupsText =
    resolved.groups === 'all'
      ? 'all'
      : resolved.groups.length > 0
        ? resolved.groups.map((g) => sanitizeExtensionOutputText(g, 96)).join(', ')
        : '(无)';

  const envKeys = Object.keys(entry.env).map((k) => sanitizeExtensionOutputText(k, 64));

  lines.push(`扩展信息: ${sanitizeExtensionOutputText(entry.id, 32)}`);
  lines.push(`  id: ${sanitizeExtensionOutputText(entry.id, 32)}`);
  lines.push(`  来源: ${sourceText}`);
  lines.push(`  启用: ${entry.enabled ? 'true' : 'false'}`);
  lines.push(`  群 (配置原值): ${rawGroupsText}`);
  lines.push(`  群 (归一化): ${normalizedGroupsText}`);
  lines.push(`  状态: ${formatExtensionStatusLabel(resolved.status)} (${resolved.status})`);
  if (resolved.reason !== undefined) {
    lines.push(`  说明: ${sanitizeExtensionOutputText(resolved.reason, 240)}`);
  }
  lines.push(`  环境变量键名 (env, 仅键名): ${envKeys.length > 0 ? envKeys.join(', ') : '(无)'}`);

  if (resolved.manifest !== undefined && resolved.manifestHash !== undefined) {
    const manifest = resolved.manifest;
    lines.push('清单详情:');
    lines.push(`  name: ${sanitizeExtensionOutputText(manifest.name, 32)}`);
    lines.push(`  version: ${sanitizeExtensionOutputText(manifest.version, 64)}`);
    lines.push(`  description: ${sanitizeExtensionOutputText(manifest.description, 200)}`);
    lines.push(`  manifestHash: ${sanitizeExtensionOutputText(resolved.manifestHash, 64)}`);
    lines.push(`  工具列表 (${manifest.tools.length} 个):`);
    for (const tool of manifest.tools) {
      const qualifiedName = formatQualifiedExtensionToolName(manifest.name, tool.name);
      lines.push(`    * ${sanitizeExtensionOutputText(qualifiedName, 64)}`);
      lines.push(`      描述: ${sanitizeExtensionOutputText(tool.description, 240)}`);
      lines.push(
        `      限额: timeoutMs=${tool.timeoutMs}ms, maxResultBytes=${tool.maxResultBytes}B, maxCallsPerMinute=${tool.maxCallsPerMinute}`,
      );
      lines.push(`      参数: ${formatToolParametersSummary(tool.parameters)}`);
    }

    const netText =
      manifest.permissions.network === 'none'
        ? 'none'
        : `domains: ${manifest.permissions.network.domains.map((d) => sanitizeExtensionOutputText(d, 128)).join(', ')}`;
    lines.push('  声明权限:');
    lines.push(`    network: ${netText}`);
    lines.push(`    chatContext.maxMessages: ${manifest.permissions.chatContext.maxMessages}`);
    lines.push(`    fsWrite: ${String(manifest.permissions.fsWrite)}`);

    const argsText =
      manifest.runtime.args.length > 0
        ? manifest.runtime.args.map((arg) => sanitizeExtensionOutputText(arg, 160)).join(' ')
        : '(无)';
    lines.push('  运行时:');
    lines.push(`    kind: ${manifest.runtime.kind}`);
    lines.push(`    command: ${sanitizeExtensionOutputText(manifest.runtime.command, 200)}`);
    lines.push(`    args: ${argsText}`);
  } else if (resolved.builtin !== undefined) {
    lines.push(`  内置说明: ${sanitizeExtensionOutputText(resolved.builtin.description, 200)}`);
  }

  if (launchPreflight !== undefined) {
    lines.push('本机实际限制:');
    if (launchPreflight.ok) {
      for (const item of launchPreflight.enforced.summary) {
        lines.push(`  - ${sanitizeExtensionOutputText(item, 240)}`);
      }
    } else {
      lines.push(`  启动会被拒绝：${sanitizeExtensionOutputText(launchPreflight.reason, 240)}`);
    }
  }

  if (approvalsError !== undefined) {
    lines.push(`确认记录: 无法读取确认记录 (${sanitizeExtensionOutputText(approvalsError, 200)})`);
  } else if (entry.source.kind === 'builtin') {
    lines.push('确认记录: 内置扩展随主程序审核，无需记录');
  } else if (approvals.length === 0) {
    lines.push('确认记录: (无)');
  } else {
    lines.push(`确认记录 (${approvals.length} 条):`);
    for (const rec of approvals) {
      const isoTime = Number.isFinite(rec.approvedAt)
        ? new Date(rec.approvedAt).toISOString()
        : 'unknown';
      const safeHash = sanitizeExtensionOutputText(rec.manifestHash, 64);
      const matchTag =
        resolved.manifestHash !== undefined && rec.manifestHash === resolved.manifestHash
          ? '当前清单'
          : '历史版本';
      lines.push(`  - ${safeHash} (确认时间: ${isoTime}, ${matchTag})`);
    }
  }

  lines.push(...formatExtensionPermissionsNotice());
  return lines;
}
