import { createHash } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { parseSemver } from '../cli/semver.js';
import {
  MAX_TOOL_CALLS_PER_MINUTE,
  MAX_TOOL_RESULT_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  formatZodIssues,
} from '../config/index.js';
import {
  MAX_TOOL_PARAMETER_SCHEMA_DEPTH,
  RESERVED_TOOL_NAMES,
  TOOL_NAME_PATTERN,
  validateToolParametersSchema,
  type ToolLimits,
  type ToolSpec,
} from '../tools/index.js';
import { safeReadUtf8File } from './safe-read.js';

export { validateToolParametersSchema };
export const EXTENSION_ID_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;
export const MAX_EXTENSION_MANIFEST_BYTES = 64 * 1024;
export const MAX_EXTENSION_DESCRIPTION_CHARS = 200;
export const MAX_EXTENSION_TOOLS = 16;
export const MAX_EXTENSION_TOOL_DESCRIPTION_CHARS = 500;
export const MAX_EXTENSION_NETWORK_DOMAINS = 20;
export const MAX_EXTENSION_CHAT_CONTEXT_MESSAGES = 50;
export const MAX_EXTENSION_RUNTIME_ARGS = 32;
export const MAX_EXTENSION_RUNTIME_ARG_CHARS = 512;
export const MAX_EXTENSION_RUNTIME_COMMAND_CHARS = 1024;
export const MAX_EXTENSION_VERSION_CHARS = 128;
export const MAX_EXTENSION_PARAMETER_SCHEMA_DEPTH = MAX_TOOL_PARAMETER_SCHEMA_DEPTH;

const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const EXACT_HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const WILDCARD_HOSTNAME_PATTERN =
  /^\*\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export type ExtensionNetworkPermission =
  | 'none'
  | {
      readonly domains: readonly string[];
    };

export interface ExtensionChatContextPermission {
  readonly maxMessages: number;
}

export interface ExtensionPermissions {
  /**
   * Network permission declared in manifest.
   * Note: per docs/extensions-design.md 2.1, Node cannot enforce per-domain allowlists,
   * so `domains` is validated for display and audit only.
   */
  readonly network: ExtensionNetworkPermission;
  readonly chatContext: ExtensionChatContextPermission;
  readonly fsWrite: boolean;
}

export interface ExtensionRuntime {
  readonly kind: 'node' | 'process';
  readonly command: string;
  readonly args: readonly string[];
}

export interface ExtensionToolManifest {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  readonly maxCallsPerMinute: number;
}

export interface ExtensionManifest {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly tools: readonly ExtensionToolManifest[];
  readonly permissions: ExtensionPermissions;
  readonly runtime: ExtensionRuntime;
}

export interface ExtensionToolSummary {
  readonly name: string;
  readonly qualifiedName: string;
  readonly description: string;
  readonly limits: ToolLimits;
}

export interface ExtensionManifestSummary {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly tools: readonly ExtensionToolSummary[];
  readonly permissions: ExtensionPermissions;
  readonly runtime: ExtensionRuntime;
}

export type ParseExtensionManifestResult =
  | {
      readonly ok: true;
      readonly manifest: ExtensionManifest;
      readonly manifestHash: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type LoadExtensionManifestResult =
  | {
      readonly ok: true;
      readonly manifest: ExtensionManifest;
      readonly manifestHash: string;
      readonly manifestPath: string;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly manifestPath: string;
    };

export interface ParseExtensionManifestOptions {
  readonly expectedId?: string;
}

export interface LoadExtensionManifestOptions extends ParseExtensionManifestOptions {
  readonly platform?: NodeJS.Platform;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatUntrustedKeyForError(key: string): string {
  const wellFormed = key.toWellFormed();
  const chars = Array.from(wellFormed);
  const truncated = chars.length > 64 ? `${chars.slice(0, 61).join('')}...` : wellFormed;
  return JSON.stringify(truncated);
}

function findForbiddenObjectKey(value: unknown, pathLabel: string, depth = 0): string | null {
  if (depth > 64) {
    return `${pathLabel} 嵌套层级过深`;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findForbiddenObjectKey(value[i], `${pathLabel}[${i}]`, depth + 1);
      if (hit !== null) {
        return hit;
      }
    }
    return null;
  }
  if (isPlainRecord(value)) {
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        return `${pathLabel} 包含禁止的键名 ${formatUntrustedKeyForError(key)}`;
      }
      const safeKey = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(key)
        ? key
        : formatUntrustedKeyForError(key);
      const hit = findForbiddenObjectKey(value[key], `${pathLabel}.${safeKey}`, depth + 1);
      if (hit !== null) {
        return hit;
      }
    }
  }
  return null;
}

function cloneJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJsonValue(item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      out[key] = cloneJsonValue(value[key]);
    }
    return out;
  }
  return value;
}

function cloneJsonRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return cloneJsonValue(record) as Record<string, unknown>;
}

function isValidNetworkDomain(domain: string): boolean {
  if (domain.length === 0 || domain.length > 253) {
    return false;
  }
  if (domain !== domain.toLowerCase()) {
    return false;
  }
  if (/[\s/:?#@]/.test(domain)) {
    return false;
  }
  const cleanIpProbe = domain.replace(/^\[|\]$/g, '');
  if (net.isIP(cleanIpProbe) !== 0 || /^\d+(?:\.\d+)*$/.test(cleanIpProbe)) {
    return false;
  }
  if (!EXACT_HOSTNAME_PATTERN.test(domain) && !WILDCARD_HOSTNAME_PATTERN.test(domain)) {
    return false;
  }
  const baseDomain = domain.startsWith('*.') ? domain.slice(2) : domain;
  const labels = baseDomain.split('.');
  const tld = labels[labels.length - 1];
  if (tld === undefined || !/[a-z]/.test(tld) || /^(0x[0-9a-f]*|[0-9]+)$/i.test(tld)) {
    return false;
  }
  return true;
}

const NetworkDomainSchema = z
  .string({ error: '联网域名必须为字符串' })
  .refine(
    isValidNetworkDomain,
    '联网域名格式无效：必须为小写完整域名或 *.example.com 子域通配，禁止协议、端口、路径、IP 或仅通配符',
  );

const ExtensionToolManifestSchema = z.strictObject({
  name: z
    .string({ error: 'tools[].name 必须为字符串' })
    .regex(TOOL_NAME_PATTERN, `tools[].name 必须匹配 ${TOOL_NAME_PATTERN.source}`)
    .refine(
      (name) => !RESERVED_TOOL_NAMES.has(name),
      'tools[].name 不能使用保留工具名 (send_messages / stay_silent)',
    ),
  description: z
    .string({ error: 'tools[].description 必须为字符串' })
    .refine(
      (s) => s.trim().length > 0 && s.length <= MAX_EXTENSION_TOOL_DESCRIPTION_CHARS,
      `tools[].description 必须为 1..${MAX_EXTENSION_TOOL_DESCRIPTION_CHARS} 个非空白字符`,
    ),
  parameters: z
    .record(z.string(), z.unknown(), { error: 'tools[].parameters 必须为 JSON Schema 对象' })
    .superRefine((params, ctx) => {
      const res = validateToolParametersSchema(params, {
        allowPattern: false,
        strictPropertyNames: true,
      });
      if (!res.ok) {
        ctx.addIssue({
          code: 'custom',
          message: res.error,
        });
      }
    }),
  timeoutMs: z
    .number({ error: 'tools[].timeoutMs 必须为正整数' })
    .refine(Number.isFinite, 'tools[].timeoutMs 必须为有限整数')
    .int('tools[].timeoutMs 必须为整数')
    .min(1, 'tools[].timeoutMs 必须 >= 1')
    .max(MAX_TOOL_TIMEOUT_MS, `tools[].timeoutMs 不能超过宿主上限 ${MAX_TOOL_TIMEOUT_MS}`),
  maxResultBytes: z
    .number({ error: 'tools[].maxResultBytes 必须为正整数' })
    .refine(Number.isFinite, 'tools[].maxResultBytes 必须为有限整数')
    .int('tools[].maxResultBytes 必须为整数')
    .min(1, 'tools[].maxResultBytes 必须 >= 1')
    .max(MAX_TOOL_RESULT_BYTES, `tools[].maxResultBytes 不能超过宿主上限 ${MAX_TOOL_RESULT_BYTES}`),
  maxCallsPerMinute: z
    .number({ error: 'tools[].maxCallsPerMinute 必须为正整数' })
    .refine(Number.isFinite, 'tools[].maxCallsPerMinute 必须为有限整数')
    .int('tools[].maxCallsPerMinute 必须为整数')
    .min(1, 'tools[].maxCallsPerMinute 必须 >= 1')
    .max(
      MAX_TOOL_CALLS_PER_MINUTE,
      `tools[].maxCallsPerMinute 不能超过宿主上限 ${MAX_TOOL_CALLS_PER_MINUTE}`,
    ),
});

const ExtensionPermissionsSchema = z.strictObject({
  network: z.union(
    [
      z.literal('none'),
      z.strictObject({
        domains: z
          .array(NetworkDomainSchema, { error: 'permissions.network.domains 必须为域名数组' })
          .min(1, 'permissions.network.domains 至少包含 1 个域名')
          .max(
            MAX_EXTENSION_NETWORK_DOMAINS,
            `permissions.network.domains 最多包含 ${MAX_EXTENSION_NETWORK_DOMAINS} 个域名`,
          )
          .superRefine((domains, ctx) => {
            const seen = new Set<string>();
            domains.forEach((domain, idx) => {
              if (seen.has(domain)) {
                ctx.addIssue({
                  code: 'custom',
                  path: [idx],
                  message: `permissions.network.domains 包含重复域名 ${JSON.stringify(domain)}`,
                });
              } else {
                seen.add(domain);
              }
            });
          }),
      }),
    ],
    { error: 'permissions.network 必须为 "none" 或 { domains: string[] }' },
  ),
  chatContext: z.strictObject({
    maxMessages: z
      .number({ error: 'permissions.chatContext.maxMessages 必须为整数' })
      .refine(Number.isFinite, 'permissions.chatContext.maxMessages 必须为有限整数')
      .int('permissions.chatContext.maxMessages 必须为整数')
      .min(0, 'permissions.chatContext.maxMessages 不能为负数')
      .max(
        MAX_EXTENSION_CHAT_CONTEXT_MESSAGES,
        `permissions.chatContext.maxMessages 不能超过 ${MAX_EXTENSION_CHAT_CONTEXT_MESSAGES}`,
      ),
  }),
  fsWrite: z.boolean({ error: 'permissions.fsWrite 必须为布尔值' }),
});

const ExtensionRuntimeSchema = z.strictObject({
  kind: z.enum(['node', 'process'], {
    error: 'runtime.kind 必须为 "node" 或 "process"',
  }),
  command: z
    .string({ error: 'runtime.command 必须为字符串' })
    .refine(
      (s) =>
        s.trim().length > 0 && !s.includes('\0') && s.length <= MAX_EXTENSION_RUNTIME_COMMAND_CHARS,
      `runtime.command 必须为非空安全字符串（最多 ${MAX_EXTENSION_RUNTIME_COMMAND_CHARS} 字符）`,
    ),
  args: z
    .array(
      z
        .string({ error: 'runtime.args[] 必须为字符串' })
        .refine(
          (s) => !s.includes('\0') && s.length <= MAX_EXTENSION_RUNTIME_ARG_CHARS,
          `runtime.args[] 每项长度不能超过 ${MAX_EXTENSION_RUNTIME_ARG_CHARS} 且不能包含空字符`,
        ),
      { error: 'runtime.args 必须为字符串数组' },
    )
    .max(MAX_EXTENSION_RUNTIME_ARGS, `runtime.args 最多包含 ${MAX_EXTENSION_RUNTIME_ARGS} 个参数`),
});

export const ExtensionManifestSchema = z
  .strictObject({
    name: z
      .string({ error: 'name 必须为字符串' })
      .regex(EXTENSION_ID_PATTERN, `name 必须匹配 ${EXTENSION_ID_PATTERN.source}`),
    version: z
      .string({ error: 'version 必须为字符串' })
      .refine(
        (v) =>
          v.length > 0 &&
          v.length <= MAX_EXTENSION_VERSION_CHARS &&
          v === v.trim() &&
          parseSemver(v) !== null,
        'version 必须为合法 semver 字符串（不含前后空白）',
      ),
    description: z
      .string({ error: 'description 必须为字符串' })
      .refine(
        (s) => s.trim().length > 0 && s.length <= MAX_EXTENSION_DESCRIPTION_CHARS,
        `description 必须为 1..${MAX_EXTENSION_DESCRIPTION_CHARS} 个非空白字符`,
      ),
    tools: z
      .array(ExtensionToolManifestSchema, { error: 'tools 必须为数组' })
      .min(1, 'tools 至少声明 1 个工具')
      .max(MAX_EXTENSION_TOOLS, `tools 最多声明 ${MAX_EXTENSION_TOOLS} 个工具`),
    permissions: ExtensionPermissionsSchema,
    runtime: ExtensionRuntimeSchema,
  })
  .superRefine((manifest, ctx) => {
    const seenNames = new Set<string>();
    manifest.tools.forEach((tool, idx) => {
      if (seenNames.has(tool.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', idx, 'name'],
          message: `工具名 "${tool.name}" 在清单内重复`,
        });
      } else {
        seenNames.add(tool.name);
      }

      const qualified = formatQualifiedExtensionToolName(manifest.name, tool.name);
      if (!TOOL_NAME_PATTERN.test(qualified)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', idx, 'name'],
          message: `限定工具名 "${qualified}" 超过 64 字符或不匹配 ${TOOL_NAME_PATTERN.source}`,
        });
      }
      if (RESERVED_TOOL_NAMES.has(qualified)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tools', idx, 'name'],
          message: `限定工具名 "${qualified}" 与保留名称冲突`,
        });
      }
    });
  });

export function formatQualifiedExtensionToolName(extensionId: string, toolName: string): string {
  return `${extensionId}__${toolName}`;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainRecord(value)) {
    const sortedKeys = Object.keys(value).sort();
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys) {
      const propVal = value[key];
      if (propVal !== undefined) {
        out[key] = canonicalizeJsonValue(propVal);
      }
    }
    return out;
  }
  return value;
}

/**
 * Computes the canonical JSON representation of a parsed manifest
 * (recursively sorted object keys, no whitespace, array order preserved).
 *
 * Limitation: only covers `manifest.json`; extension code files on disk are NOT hashed.
 */
export function canonicalizeManifestJson(manifest: ExtensionManifest): string {
  return JSON.stringify(canonicalizeJsonValue(manifest));
}

/**
 * Computes lowercase hex SHA-256 over the canonical JSON of the parsed manifest.
 * Whitespace and object key order edits in `manifest.json` do not change the hash;
 * any semantic change does.
 *
 * Limitation: extension code/entrypoint files on disk are NOT covered by this hash.
 */
export function computeManifestHash(manifest: ExtensionManifest): string {
  return createHash('sha256').update(canonicalizeManifestJson(manifest), 'utf8').digest('hex');
}

export function parseExtensionManifestObject(
  raw: unknown,
  options: ParseExtensionManifestOptions = {},
): ParseExtensionManifestResult {
  const forbiddenHit = findForbiddenObjectKey(raw, 'manifest');
  if (forbiddenHit !== null) {
    return {
      ok: false,
      error: `扩展清单校验失败: ${forbiddenHit}`,
    };
  }

  const parsed = ExtensionManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = formatZodIssues(parsed.error.issues);
    const detail = issues.map((issue) => `${issue.path}: ${issue.message}`).join('；');
    return {
      ok: false,
      error: `扩展清单校验失败: ${detail}`,
    };
  }

  const manifest: ExtensionManifest = cloneJsonValue(parsed.data) as ExtensionManifest;
  if (options.expectedId !== undefined && manifest.name !== options.expectedId) {
    const safeExpectedId = EXTENSION_ID_PATTERN.test(options.expectedId)
      ? options.expectedId
      : '[invalid-id]';
    return {
      ok: false,
      error: `扩展清单 name ("${manifest.name}") 与配置 id ("${safeExpectedId}") 不一致`,
    };
  }

  return {
    ok: true,
    manifest,
    manifestHash: computeManifestHash(manifest),
  };
}

/**
 * Iterative (explicit-stack) scan of already-valid JSON for a duplicated object key at any
 * nesting level. Keys are decoded with JSON.parse so `"id"` and `"\u0069d"` compare equal. Every
 * object (including objects inside arrays) gets its own key scope, so the same key in sibling
 * objects is not a duplicate. Iteration avoids call-stack overflow on deeply nested manifests.
 */
function findDuplicateJsonKey(rawJson: string): string | null {
  type Token =
    | { readonly kind: 'punct'; readonly ch: string }
    | { readonly kind: 'string'; readonly value: string }
    | { readonly kind: 'primitive' };
  type Frame =
    | {
        readonly kind: 'object';
        readonly seen: Set<string>;
        state: 'key' | 'colon' | 'value' | 'comma';
      }
    | { readonly kind: 'array'; state: 'value' | 'comma' };

  const text = rawJson;
  const tokens: Token[] = [];
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pos += 1;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      tokens.push({ kind: 'punct', ch });
      pos += 1;
      continue;
    }
    if (ch === '"') {
      const start = pos;
      pos += 1;
      while (pos < text.length) {
        const c = text[pos]!;
        if (c === '\\') {
          pos += 2;
          continue;
        }
        pos += 1;
        if (c === '"') {
          break;
        }
      }
      const literal = text.slice(start, pos);
      try {
        tokens.push({ kind: 'string', value: JSON.parse(literal) as string });
      } catch {
        return null;
      }
      continue;
    }
    while (pos < text.length) {
      const c = text[pos]!;
      if (
        c === ',' ||
        c === '}' ||
        c === ']' ||
        c === ' ' ||
        c === '\t' ||
        c === '\n' ||
        c === '\r'
      ) {
        break;
      }
      pos += 1;
    }
    tokens.push({ kind: 'primitive' });
  }

  const stack: Frame[] = [];
  for (const token of tokens) {
    const frame = stack[stack.length - 1];
    if (frame === undefined) {
      if (token.kind === 'punct' && token.ch === '{') {
        stack.push({ kind: 'object', seen: new Set(), state: 'key' });
      } else if (token.kind === 'punct' && token.ch === '[') {
        stack.push({ kind: 'array', state: 'value' });
      } else {
        return null;
      }
      continue;
    }

    if (frame.kind === 'object') {
      if (frame.state === 'key') {
        if (token.kind === 'punct' && token.ch === '}') {
          stack.pop();
          continue;
        }
        if (token.kind !== 'string') {
          return null;
        }
        if (frame.seen.has(token.value)) {
          return token.value;
        }
        frame.seen.add(token.value);
        frame.state = 'colon';
        continue;
      }
      if (frame.state === 'colon') {
        if (!(token.kind === 'punct' && token.ch === ':')) {
          return null;
        }
        frame.state = 'value';
        continue;
      }
      if (frame.state === 'value') {
        frame.state = 'comma';
        if (token.kind === 'punct' && token.ch === '{') {
          stack.push({ kind: 'object', seen: new Set(), state: 'key' });
        } else if (token.kind === 'punct' && token.ch === '[') {
          stack.push({ kind: 'array', state: 'value' });
        }
        continue;
      }
      if (token.kind === 'punct' && token.ch === ',') {
        frame.state = 'key';
        continue;
      }
      if (token.kind === 'punct' && token.ch === '}') {
        stack.pop();
        continue;
      }
      return null;
    }

    if (frame.state === 'value') {
      if (token.kind === 'punct' && token.ch === ']') {
        stack.pop();
        continue;
      }
      frame.state = 'comma';
      if (token.kind === 'punct' && token.ch === '{') {
        stack.push({ kind: 'object', seen: new Set(), state: 'key' });
      } else if (token.kind === 'punct' && token.ch === '[') {
        stack.push({ kind: 'array', state: 'value' });
      }
      continue;
    }
    if (token.kind === 'punct' && token.ch === ',') {
      frame.state = 'value';
      continue;
    }
    if (token.kind === 'punct' && token.ch === ']') {
      stack.pop();
      continue;
    }
    return null;
  }

  return null;
}

function sanitizeJsonKeyForError(key: string): string {
  const singleLine = key
    .toWellFormed()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(singleLine);
  return chars.length > 64 ? `${chars.slice(0, 63).join('')}…` : singleLine;
}

export function parseExtensionManifestJson(
  rawJson: string,
  options: ParseExtensionManifestOptions = {},
): ParseExtensionManifestResult {
  const byteLength = Buffer.byteLength(rawJson, 'utf8');
  if (byteLength > MAX_EXTENSION_MANIFEST_BYTES) {
    return {
      ok: false,
      error: `扩展清单超过大小上限 (${byteLength} > ${MAX_EXTENSION_MANIFEST_BYTES} 字节)`,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJson);
  } catch {
    return {
      ok: false,
      error: '扩展清单不是合法的 UTF-8 JSON',
    };
  }

  const duplicateKey = findDuplicateJsonKey(rawJson);
  if (duplicateKey !== null) {
    return {
      ok: false,
      error: `扩展清单包含重复的 JSON 键 "${sanitizeJsonKeyForError(duplicateKey)}"`,
    };
  }

  return parseExtensionManifestObject(parsedJson, options);
}

export async function loadExtensionManifest(
  extensionDir: string,
  options: LoadExtensionManifestOptions = {},
): Promise<LoadExtensionManifestResult> {
  const pathImpl =
    process.platform === 'win32' ||
    (options.platform === 'win32' &&
      (/^[A-Za-z]:/.test(extensionDir) || extensionDir.includes('\\')))
      ? path.win32
      : path.posix;
  const manifestPath = pathImpl.join(extensionDir, 'manifest.json');

  const fileRes = await safeReadUtf8File(manifestPath, {
    maxBytes: MAX_EXTENSION_MANIFEST_BYTES,
    label: '扩展清单 manifest.json',
    missingReason: '缺少扩展清单文件 manifest.json',
    readErrorPrefix: '读取扩展清单失败',
  });
  if (!fileRes.ok) {
    return {
      ok: false,
      manifestPath,
      error: fileRes.reason,
    };
  }

  const parsed = parseExtensionManifestJson(fileRes.text, options);
  if (!parsed.ok) {
    return {
      ok: false,
      manifestPath,
      error: parsed.error,
    };
  }
  return {
    ok: true,
    manifest: parsed.manifest,
    manifestHash: parsed.manifestHash,
    manifestPath,
  };
}

export function summarizeExtensionManifest(manifest: ExtensionManifest): ExtensionManifestSummary {
  return {
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    tools: manifest.tools.map((tool) => ({
      name: tool.name,
      qualifiedName: formatQualifiedExtensionToolName(manifest.name, tool.name),
      description: tool.description,
      limits: {
        timeoutMs: tool.timeoutMs,
        maxResultBytes: tool.maxResultBytes,
        maxCallsPerMinute: tool.maxCallsPerMinute,
      },
    })),
    permissions: cloneJsonValue(manifest.permissions) as ExtensionPermissions,
    runtime: cloneJsonValue(manifest.runtime) as ExtensionRuntime,
  };
}

/**
 * Converts a validated extension manifest into `ToolSpec[]` for `ToolRegistry` / M4-3.
 */
export function manifestToToolSpecs(manifest: ExtensionManifest): ToolSpec[] {
  if (!EXTENSION_ID_PATTERN.test(manifest.name)) {
    throw new RangeError(`Invalid extension id in manifest: "${manifest.name}"`);
  }

  return manifest.tools.map((tool, index) => {
    const qualifiedName = formatQualifiedExtensionToolName(manifest.name, tool.name);
    if (!TOOL_NAME_PATTERN.test(qualifiedName) || RESERVED_TOOL_NAMES.has(qualifiedName)) {
      throw new RangeError(`Invalid qualified extension tool name: "${qualifiedName}"`);
    }

    const schemaRes = validateToolParametersSchema(tool.parameters, {
      allowPattern: false,
      strictPropertyNames: true,
      pathLabel: `tools[${index}].parameters`,
    });
    if (!schemaRes.ok) {
      throw new RangeError(schemaRes.error);
    }

    return {
      name: qualifiedName,
      description: tool.description,
      parameters: cloneJsonRecord(tool.parameters),
      limits: {
        timeoutMs: tool.timeoutMs,
        maxResultBytes: tool.maxResultBytes,
        maxCallsPerMinute: tool.maxCallsPerMinute,
      },
      source: {
        kind: 'extension',
        id: manifest.name,
      },
    };
  });
}
