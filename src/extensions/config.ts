import os from 'node:os';
import path from 'node:path';
import { YAMLParseError, parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { expandHomePath, formatZodIssues } from '../config/index.js';
import { buildGroupKey } from '../core/budget.js';
import type { Platform } from '../core/events.js';
import { EXTENSION_ID_PATTERN } from './manifest.js';
import { safeReadUtf8File } from './safe-read.js';

export const MAX_EXTENSIONS_YAML_BYTES = 256 * 1024;
export const MAX_EXTENSION_ENV_ENTRIES = 16;
export const MAX_EXTENSION_ENV_VALUE_CHARS = 1024;
export const EXTENSION_ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export type ExtensionSource =
  | { readonly kind: 'builtin' }
  | {
      readonly kind: 'path';
      readonly rawDir: string;
      readonly resolvedDir: string;
    };

export type ExtensionGroupsSelector = 'all' | readonly string[];

export interface ExtensionConfigEntry {
  readonly id: string;
  readonly source: ExtensionSource;
  readonly enabled: boolean;
  readonly groups: ExtensionGroupsSelector;
  readonly env: Readonly<Record<string, string>>;
}

export interface ExtensionConfigEntryError {
  readonly index: number;
  readonly id?: string;
  readonly message: string;
}

export interface ExtensionsYamlParseResult {
  readonly entries: readonly ExtensionConfigEntry[];
  readonly errors: readonly ExtensionConfigEntryError[];
  readonly fatal?: string;
}

export interface ParseExtensionsYamlOptions {
  readonly botDir?: string;
  readonly cwd?: string;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
}

export interface LoadExtensionsYamlOptions extends ParseExtensionsYamlOptions {
  readonly allowMissing?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveExtensionPathImpl(
  platform: NodeJS.Platform,
  ...samples: readonly (string | undefined)[]
): path.PlatformPath {
  if (platform === 'win32' && process.platform === 'win32') {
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

function extractSafeErrorId(rawEntry: Record<string, unknown>): string | undefined {
  const rawId = rawEntry['id'];
  if (
    typeof rawId === 'string' &&
    rawId.length > 0 &&
    rawId.length <= 64 &&
    /^[a-zA-Z0-9_-]+$/.test(rawId)
  ) {
    return rawId;
  }
  return undefined;
}

function findForbiddenEntryKey(value: unknown, pathLabel: string, depth = 0): string | null {
  if (depth > 16) {
    return `${pathLabel} 嵌套层级过深`;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenEntryKey(value[i], `${pathLabel}[${i}]`, depth + 1);
      if (hit !== null) {
        return hit;
      }
    }
    return null;
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        return `${pathLabel} 包含禁止的键名 "${key}"`;
      }
      const hit = findForbiddenEntryKey(value[key], `${pathLabel}.${key}`, depth + 1);
      if (hit !== null) {
        return hit;
      }
    }
  }
  return null;
}

const ExtensionGroupsSchema = z.union(
  [
    z.literal('all'),
    z
      .array(
        z
          .string({ error: 'groups[] 条目必须为非空字符串' })
          .refine((g) => g.length > 0 && !g.includes('\0'), 'groups[] 条目不能为空且不能包含空字符')
          .refine((g) => g === g.trim(), 'groups[] 条目不能包含首尾空白字符')
          .refine(
            (g) => g.toLowerCase() !== 'all',
            'groups[] 中不能填写 "all"；如需对所有群启用，请直接设置 groups: all',
          )
          .refine(
            (g) => !g.includes(':'),
            'groups[] 条目不能包含 ":"（必须填写裸群号而非带平台前缀的 groupKey）',
          ),
        { error: 'groups 必须为 "all" 或非空群号数组' },
      )
      .min(1, 'groups 数组不能为空'),
  ],
  { error: 'groups 为必填项，必须为 "all" 或非空群号数组' },
);

function validateEnvMap(
  rawEnv: unknown,
):
  | { readonly ok: true; readonly env: Readonly<Record<string, string>> }
  | { readonly ok: false; readonly message: string } {
  if (rawEnv === undefined) {
    return { ok: true, env: Object.freeze({}) };
  }
  if (!isPlainRecord(rawEnv)) {
    return { ok: false, message: 'env 必须是键值对对象' };
  }
  const keys = Object.keys(rawEnv);
  if (keys.length > MAX_EXTENSION_ENV_ENTRIES) {
    return {
      ok: false,
      message: `env 环境变量数量超过上限 (${keys.length} > ${MAX_EXTENSION_ENV_ENTRIES})`,
    };
  }
  const out: Record<string, string> = {};
  for (const key of keys) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || !EXTENSION_ENV_KEY_PATTERN.test(key)) {
      return {
        ok: false,
        message: `env 键名不合法（必须匹配 ${EXTENSION_ENV_KEY_PATTERN.source}）`,
      };
    }
    const val = rawEnv[key];
    if (
      typeof val !== 'string' ||
      val.includes('\0') ||
      val.length > MAX_EXTENSION_ENV_VALUE_CHARS
    ) {
      return {
        ok: false,
        message: `env.${key} 必须为长度不超过 ${MAX_EXTENSION_ENV_VALUE_CHARS} 且不含空字符的字符串`,
      };
    }
    out[key] = val;
  }
  return { ok: true, env: Object.freeze(out) };
}

const RawExtensionEntrySchema = z.strictObject({
  id: z
    .string({ error: 'id 必须为字符串' })
    .regex(EXTENSION_ID_PATTERN, `id 必须匹配 ${EXTENSION_ID_PATTERN.source}`),
  source: z
    .string({ error: 'source 必须为字符串' })
    .refine(
      (s) =>
        s === 'builtin' ||
        (s.startsWith('path:') && s.slice('path:'.length).trim().length > 0 && !s.includes('\0')),
      'source 必须为 "builtin" 或 "path:<非空目录>"',
    ),
  enabled: z.boolean({ error: 'enabled 必须为布尔值' }).default(true),
  groups: ExtensionGroupsSchema,
  env: z.unknown().optional(),
});

function resolveExtensionSource(
  rawSource: string,
  params: {
    readonly botDir: string | undefined;
    readonly cwd: string;
    readonly platform: NodeJS.Platform;
    readonly homeDir: string;
  },
): ExtensionSource {
  if (rawSource === 'builtin') {
    return { kind: 'builtin' };
  }
  const rawDir = rawSource.slice('path:'.length).trim();
  const pathImpl = resolveExtensionPathImpl(
    params.platform,
    rawDir,
    params.botDir,
    params.cwd,
    params.homeDir,
  );
  const baseDir =
    params.botDir !== undefined
      ? (() => {
          const expandedBot = expandHomePath(params.botDir, params.platform, params.homeDir);
          return pathImpl.isAbsolute(expandedBot)
            ? pathImpl.normalize(expandedBot)
            : pathImpl.resolve(params.cwd, expandedBot);
        })()
      : params.cwd;
  const expanded = expandHomePath(rawDir, params.platform, params.homeDir);
  const resolvedDir = pathImpl.isAbsolute(expanded)
    ? pathImpl.normalize(expanded)
    : pathImpl.resolve(baseDir, expanded);
  return {
    kind: 'path',
    rawDir,
    resolvedDir,
  };
}

/**
 * Parses `extensions.yaml` text without throwing on YAML syntax or schema errors.
 * Bad entries are isolated and reported in `errors` while valid entries still load.
 * Duplicate `id`s keep the first entry and report subsequent entries as errors.
 */
export function parseExtensionsYaml(
  rawYaml: string,
  options: ParseExtensionsYamlOptions = {},
): ExtensionsYamlParseResult {
  const byteLength = Buffer.byteLength(rawYaml, 'utf8');
  if (byteLength > MAX_EXTENSIONS_YAML_BYTES) {
    return {
      entries: [],
      errors: [],
      fatal: `extensions.yaml 超过大小上限 (${byteLength} > ${MAX_EXTENSIONS_YAML_BYTES} 字节)`,
    };
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawYaml);
  } catch (error: unknown) {
    if (error instanceof YAMLParseError) {
      const pos = error.linePos?.[0];
      const location = pos !== undefined ? `第 ${pos.line} 行第 ${pos.col} 列` : '未知位置';
      return {
        entries: [],
        errors: [],
        fatal: `extensions.yaml YAML 语法解析失败 (${location}, ${error.code})`,
      };
    }
    return {
      entries: [],
      errors: [],
      fatal: 'extensions.yaml YAML 解析失败',
    };
  }

  if (parsed === null || parsed === undefined) {
    return { entries: [], errors: [] };
  }

  if (!isPlainRecord(parsed)) {
    return {
      entries: [],
      errors: [],
      fatal: 'extensions.yaml 根节点必须为对象或留空',
    };
  }

  const rootForbidden = findForbiddenEntryKey(parsed, 'root');
  if (rootForbidden !== null) {
    return {
      entries: [],
      errors: [],
      fatal: `extensions.yaml 根节点包含非法键名: ${rootForbidden}`,
    };
  }

  for (const rootKey of Object.keys(parsed)) {
    if (rootKey !== 'extensions') {
      return {
        entries: [],
        errors: [],
        fatal: `extensions.yaml 根节点包含未知字段 "${rootKey}"`,
      };
    }
  }

  const rawExtensions = parsed['extensions'];
  if (rawExtensions === undefined) {
    return { entries: [], errors: [] };
  }
  if (!Array.isArray(rawExtensions)) {
    return {
      entries: [],
      errors: [],
      fatal: 'extensions.yaml 中的 extensions 字段必须为数组',
    };
  }

  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();

  const entries: ExtensionConfigEntry[] = [];
  const errors: ExtensionConfigEntryError[] = [];
  const seenIds = new Set<string>();

  for (let index = 0; index < rawExtensions.length; index += 1) {
    const rawItem: unknown = rawExtensions[index];
    if (!isPlainRecord(rawItem)) {
      errors.push({
        index,
        message: 'extensions 条目必须是对象',
      });
      continue;
    }

    const safeId = extractSafeErrorId(rawItem);
    const forbidden = findForbiddenEntryKey(rawItem, `extensions[${index}]`);
    if (forbidden !== null) {
      errors.push({
        index,
        ...(safeId !== undefined ? { id: safeId } : {}),
        message: forbidden,
      });
      continue;
    }

    const rawId = rawItem['id'];
    if (typeof rawId === 'string' && EXTENSION_ID_PATTERN.test(rawId) && seenIds.has(rawId)) {
      errors.push({
        index,
        id: rawId,
        message: `扩展 id "${rawId}" 重复，已保留首次出现的条目`,
      });
      continue;
    }

    const entryResult = RawExtensionEntrySchema.safeParse(rawItem);
    if (!entryResult.success) {
      const issues = formatZodIssues(entryResult.error.issues);
      const detail = issues.map((i) => `${i.path}: ${i.message}`).join('；');
      errors.push({
        index,
        ...(safeId !== undefined ? { id: safeId } : {}),
        message: detail,
      });
      continue;
    }

    const envCheck = validateEnvMap(entryResult.data.env);
    if (!envCheck.ok) {
      errors.push({
        index,
        id: entryResult.data.id,
        message: envCheck.message,
      });
      continue;
    }

    seenIds.add(entryResult.data.id);

    const source = resolveExtensionSource(entryResult.data.source, {
      botDir: options.botDir,
      cwd,
      platform,
      homeDir,
    });

    const groups: ExtensionGroupsSelector =
      entryResult.data.groups === 'all' ? 'all' : [...entryResult.data.groups];

    entries.push({
      id: entryResult.data.id,
      source,
      enabled: entryResult.data.enabled,
      groups,
      env: envCheck.env,
    });
  }

  return {
    entries,
    errors,
  };
}

export async function loadExtensionsYaml(
  filePath: string,
  options: LoadExtensionsYamlOptions = {},
): Promise<ExtensionsYamlParseResult> {
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const pathImpl = resolveExtensionPathImpl(
    platform,
    filePath,
    options.botDir,
    cwd,
    options.homeDir,
  );
  const resolvedPath = pathImpl.isAbsolute(filePath)
    ? pathImpl.normalize(filePath)
    : pathImpl.resolve(cwd, filePath);

  const fileRes = await safeReadUtf8File(resolvedPath, {
    maxBytes: MAX_EXTENSIONS_YAML_BYTES,
    label: 'extensions.yaml',
    missingReason: 'extensions.yaml 文件不存在',
    readErrorPrefix: '读取 extensions.yaml 失败',
  });
  if (!fileRes.ok) {
    if (fileRes.kind === 'missing' && options.allowMissing === true) {
      return { entries: [], errors: [] };
    }
    return {
      entries: [],
      errors: [],
      fatal: fileRes.reason,
    };
  }

  return parseExtensionsYaml(fileRes.text, {
    ...options,
    botDir: options.botDir ?? pathImpl.dirname(resolvedPath),
  });
}

/**
 * Normalizes `extensions.yaml` group selectors into the `<platform>:<groupId>` keys
 * expected by `RegisterProviderOptions.groups` (`src/tools/types.ts`), reusing the
 * shared `buildGroupKey` helper from `src/core/budget.ts`.
 */
export function normalizeExtensionGroups(
  platform: Platform,
  groups: ExtensionGroupsSelector,
): 'all' | readonly string[] {
  if (groups === 'all') {
    return 'all';
  }
  if (!Array.isArray(groups) || groups.length === 0) {
    throw new RangeError('Groups selector must be "all" or a non-empty array of group IDs');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const bareGroupId of groups) {
    if (
      typeof bareGroupId !== 'string' ||
      bareGroupId.length === 0 ||
      bareGroupId !== bareGroupId.trim() ||
      bareGroupId.includes('\0') ||
      bareGroupId.toLowerCase() === 'all' ||
      bareGroupId.includes(':')
    ) {
      throw new RangeError(
        'Bare group ID must be a non-empty trimmed string without ":", null bytes, or "all"',
      );
    }
    const groupKey = buildGroupKey(bareGroupId, platform);
    if (!seen.has(groupKey)) {
      seen.add(groupKey);
      normalized.push(groupKey);
    }
  }
  return normalized;
}
