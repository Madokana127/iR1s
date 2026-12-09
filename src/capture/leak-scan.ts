import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FAKE_MFACE_EMOJI_HEX_PREFIX,
  FAKE_MFACE_KEY_HEX_PREFIX,
  isCaptureCommentLine,
  isReservedFakeNumericString,
} from './anonymize.js';
import {
  findNormalizedDigitSpans,
  findSensitiveLiteralMatches,
  maskSafeAnonPlaceholdersForLiteralScan,
} from './normalize.js';

export type LeakCategory =
  | 'un-anonymized-digits'
  | 'un-anonymized-id'
  | 'un-anonymized-nickname'
  | 'un-anonymized-mface'
  | 'email'
  | 'phone'
  | 'rkey-url'
  | 'token-url'
  | 'non-placeholder-url'
  | 'local-user-path'
  | 'forbidden-literal'
  | 'custom-rule';

export interface LeakFinding {
  readonly filePath: string;
  readonly line: number;
  readonly category: LeakCategory;
  readonly fieldPath: string;
  readonly sample: string;
  readonly message: string;
}

export interface LeakScanRule {
  readonly id: string;
  readonly description: string;
  readonly pattern: RegExp;
  readonly category?: LeakCategory;
}

export interface LeakScanOptions {
  readonly extraRules?: readonly LeakScanRule[];
  readonly forbiddenLiterals?: readonly string[];
  readonly allowNumericKeys?: readonly string[];
  readonly allowNonPlaceholderUrls?: boolean;
  readonly allowExampleInvalidEmail?: boolean;
  readonly parentType?: string;
}

const DEFAULT_EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const DEFAULT_URL_REGEX = /(?:https?|wss?|file):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
const RKEY_PARAM_REGEX = /(?:^|[?&#])rkey=/i;
const TOKEN_PARAM_REGEX =
  /(?:^|[?&#])(?:token|access_token|auth|sig|sign|signature|secret|ticket|session|credential|password|key)=/i;
const LOCAL_USER_PATH_REGEX = /(?:[A-Za-z]:\\Users\\[^\\\s"']+|\/(?:Users|home)\/[^/\s"']+)/g;
const CQ_CODE_REGEX = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^\]]*)?)\]/g;
const PHONE_11_DIGITS_REGEX = /^1[3-9]\d{9}$/;

export const DEFAULT_LEAK_SCAN_RULES: readonly LeakScanRule[] = [
  {
    id: 'email',
    description: '疑似未打码邮箱地址',
    pattern: DEFAULT_EMAIL_REGEX,
    category: 'email',
  },
  {
    id: 'phone',
    description: '疑似未打码中国大陆手机号',
    pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    category: 'phone',
  },
  {
    id: 'local-user-path',
    description: '疑似包含本机用户名路径',
    pattern: LOCAL_USER_PATH_REGEX,
    category: 'local-user-path',
  },
];

const IDENTITY_ID_FIELDS = new Set([
  'user_id',
  'group_id',
  'self_id',
  'operator_id',
  'target_id',
  'sender_id',
  'uid',
  'uin',
  'tiny_id',
  'userId',
  'groupId',
  'senderId',
]);

const IDENTITY_NAME_FIELDS = new Set(['nickname', 'card', 'title', 'senderName', 'sender_name']);

const SAFE_ANONYMIZED_NAME_PATTERNS: readonly RegExp[] = [
  /^群友[A-Z]+(?:\d+)?$/,
  /^群名片-[A-Z]+(?:\d+)?$/,
  /^头衔[A-Z]+(?:\d+)?$/,
  /^匿名(?:用户|群友)?[A-Z0-9-]*$/,
];

const SAFE_NUMERIC_FIELDS = new Set([
  'time',
  'receivedAt',
  'interval',
  'file_size',
  'size',
  'width',
  'height',
  'font',
  'seq',
  'byteLength',
  'originalBytes',
  'original_bytes',
  'duration',
  'sub_type',
  'subType',
  'busid',
  'count',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeAnonymizedName(name: string): boolean {
  if (name.trim().length === 0) {
    return true;
  }
  return SAFE_ANONYMIZED_NAME_PATTERNS.some((pattern) => pattern.test(name));
}

function isPlaceholderUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'file:') {
      return false;
    }
    return parsed.hostname.toLowerCase() === 'example.invalid';
  } catch {
    return false;
  }
}

function isSafeStructuralNumeric(
  fieldName: string,
  value: string | number,
  allowNumericKeys?: readonly string[],
): boolean {
  if (allowNumericKeys?.includes(fieldName)) {
    return true;
  }
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return false;
  }
  if (!SAFE_NUMERIC_FIELDS.has(fieldName)) {
    return false;
  }
  if (fieldName === 'time') {
    return num >= 1_000_000_000 && num <= 2_500_000_000;
  }
  return true;
}

function isFakeMfaceValue(fieldName: string, value: string | number): boolean {
  const str = String(value);
  if (str.trim().length === 0) {
    return true;
  }
  if (fieldName === 'key') {
    return str.startsWith(FAKE_MFACE_KEY_HEX_PREFIX) || /^anon-mkey-\d+$/.test(str);
  }
  if (fieldName === 'emoji_id') {
    return (
      str.startsWith(FAKE_MFACE_EMOJI_HEX_PREFIX) ||
      /^anon-emj-\d+$/.test(str) ||
      isReservedFakeNumericString(str)
    );
  }
  if (fieldName === 'emoji_package_id') {
    return /^anon-pkg-\d+$/.test(str) || isReservedFakeNumericString(str);
  }
  return true;
}

function scanStringValue(
  text: string,
  filePath: string,
  line: number,
  fieldPath: string,
  fieldName: string,
  options: LeakScanOptions,
  findings: LeakFinding[],
  skipDigitsCheck = false,
): void {
  if (text.length === 0) {
    return;
  }

  // 1. URLs (rkey / token / non-placeholder host)
  DEFAULT_URL_REGEX.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = DEFAULT_URL_REGEX.exec(text)) !== null) {
    const rawUrl = urlMatch[0];
    if (RKEY_PARAM_REGEX.test(rawUrl)) {
      findings.push({
        filePath,
        line,
        category: 'rkey-url',
        fieldPath,
        sample: rawUrl.slice(0, 80),
        message: '发现包含 rkey 参数的 URL',
      });
    } else if (TOKEN_PARAM_REGEX.test(rawUrl)) {
      findings.push({
        filePath,
        line,
        category: 'token-url',
        fieldPath,
        sample: rawUrl.slice(0, 80),
        message: '发现包含敏感令牌/签名参数的 URL',
      });
    } else if (!options.allowNonPlaceholderUrls && !isPlaceholderUrl(rawUrl)) {
      findings.push({
        filePath,
        line,
        category: 'non-placeholder-url',
        fieldPath,
        sample: rawUrl.slice(0, 80),
        message: '发现非 example.invalid 占位域名的 URL',
      });
    }
  }

  // 2. Emails
  DEFAULT_EMAIL_REGEX.lastIndex = 0;
  let emailMatch: RegExpExecArray | null;
  while ((emailMatch = DEFAULT_EMAIL_REGEX.exec(text)) !== null) {
    const email = emailMatch[0];
    if (options.allowExampleInvalidEmail && email.toLowerCase().endsWith('@example.invalid')) {
      continue;
    }
    findings.push({
      filePath,
      line,
      category: 'email',
      fieldPath,
      sample: email,
      message: `发现疑似未匿名化邮箱: ${email}`,
    });
  }

  // 3. Local OS user paths
  LOCAL_USER_PATH_REGEX.lastIndex = 0;
  let pathMatch: RegExpExecArray | null;
  while ((pathMatch = LOCAL_USER_PATH_REGEX.exec(text)) !== null) {
    findings.push({
      filePath,
      line,
      category: 'local-user-path',
      fieldPath,
      sample: pathMatch[0],
      message: `发现本机用户目录路径: ${pathMatch[0]}`,
    });
  }

  // 4 & 5. Normalized digits (NFKC + stripped whitespace/hyphens/dots/zero-width) -> phones & 5-11 digits
  const safeNumeric = isSafeStructuralNumeric(fieldName, text, options.allowNumericKeys);
  if (!skipDigitsCheck && !safeNumeric) {
    const digitSpans = findNormalizedDigitSpans(text, 5);
    for (const span of digitSpans) {
      const digits = span.normalizedDigits;
      if (isReservedFakeNumericString(digits)) {
        continue;
      }
      if (PHONE_11_DIGITS_REGEX.test(digits)) {
        findings.push({
          filePath,
          line,
          category: 'phone',
          fieldPath,
          sample: span.raw,
          message: `发现疑似未匿名化手机号: ${span.raw}`,
        });
      } else if (digits.length >= 5 && digits.length <= 11) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-digits',
          fieldPath,
          sample: span.raw,
          message: `发现疑似未处理的 5-11 位数字 (${fieldName}): ${span.raw}（若确认为非敏感元数据，可通过 --allow-numeric-key ${fieldName} 放行）`,
        });
      }
    }
  }

  // 6. CQ codes inside string (`raw_message` / `message`)
  CQ_CODE_REGEX.lastIndex = 0;
  let cqMatch: RegExpExecArray | null;
  while ((cqMatch = CQ_CODE_REGEX.exec(text)) !== null) {
    const cqType = cqMatch[1]!;
    const rawParams = cqMatch[2] ?? '';
    if (rawParams.length === 0) {
      continue;
    }
    for (const pair of rawParams.slice(1).split(',')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) {
        continue;
      }
      const key = pair.slice(0, eqIdx);
      const val = pair.slice(eqIdx + 1);
      if (cqType === 'at' && key === 'qq' && val !== 'all' && !isReservedFakeNumericString(val)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-id',
          fieldPath: `${fieldPath}[CQ:at].qq`,
          sample: val,
          message: `CQ 码 @ 目标 QQ 未匿名化: ${val}`,
        });
      }
      if (cqType === 'at' && key === 'name' && !isSafeAnonymizedName(val)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-nickname',
          fieldPath: `${fieldPath}[CQ:at].name`,
          sample: val,
          message: `CQ 码 @ 昵称未匿名化: ${val}`,
        });
      }
      if (
        cqType === 'mface' &&
        (key === 'key' || key === 'emoji_id' || key === 'emoji_package_id') &&
        !isFakeMfaceValue(key, val)
      ) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-mface',
          fieldPath: `${fieldPath}[CQ:mface].${key}`,
          sample: val,
          message: `CQ 码 mface.${key} 未替换为假值: ${val}`,
        });
      }
    }
  }

  // 7. Forbidden literals using the exact same NFKC + zero-width-stripped + Unicode case-folded matcher.
  if (options.forbiddenLiterals && options.forbiddenLiterals.length > 0) {
    const viewForLiterals = maskSafeAnonPlaceholdersForLiteralScan(text);
    const filteredLiterals = safeNumeric
      ? options.forbiddenLiterals.filter((lit) => !/^\d+$/.test(lit))
      : options.forbiddenLiterals;

    const literalMatches = findSensitiveLiteralMatches(viewForLiterals, filteredLiterals);
    for (const match of literalMatches) {
      findings.push({
        filePath,
        line,
        category: 'forbidden-literal',
        fieldPath,
        sample: match.raw,
        message: `发现禁止残留的原始敏感标识: ${match.raw}`,
      });
    }
  }

  // 8. Custom configurable regex rules
  if (options.extraRules) {
    for (const rule of options.extraRules) {
      const flags = rule.pattern.flags.includes('g')
        ? rule.pattern.flags
        : `${rule.pattern.flags}g`;
      const regex = new RegExp(rule.pattern.source, flags);
      let customMatch: RegExpExecArray | null;
      while ((customMatch = regex.exec(text)) !== null) {
        findings.push({
          filePath,
          line,
          category: rule.category ?? 'custom-rule',
          fieldPath,
          sample: customMatch[0],
          message: `${rule.description}: ${customMatch[0]}`,
        });
        if (customMatch[0].length === 0) {
          regex.lastIndex += 1;
        }
      }
    }
  }
}

function scanJsonNode(
  node: unknown,
  filePath: string,
  line: number,
  fieldPath: string,
  fieldName: string,
  parentType: string | undefined,
  options: LeakScanOptions,
  findings: LeakFinding[],
): void {
  if (typeof node === 'number') {
    if (IDENTITY_ID_FIELDS.has(fieldName)) {
      const str = String(node);
      if (str !== '0' && !isReservedFakeNumericString(str)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-id',
          fieldPath,
          sample: str,
          message: `身份标识字段 ${fieldName} 未处于保留假值段: ${str}`,
        });
      }
      return;
    }

    if (parentType === 'mface' && (fieldName === 'emoji_id' || fieldName === 'emoji_package_id')) {
      if (!isFakeMfaceValue(fieldName, node)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-mface',
          fieldPath,
          sample: String(node),
          message: `mface.${fieldName} 未使用保留假值: ${String(node)}`,
        });
      }
      return;
    }

    if (isSafeStructuralNumeric(fieldName, node, options.allowNumericKeys)) {
      return;
    }

    const str = String(Math.trunc(node));
    if (str.length >= 5 && str.length <= 11 && !isReservedFakeNumericString(str)) {
      findings.push({
        filePath,
        line,
        category: 'un-anonymized-digits',
        fieldPath,
        sample: str,
        message: `未知数字字段 ${fieldName} 包含疑似未处理的 5-11 位数字: ${str}（若确认为非敏感元数据，可通过 --allow-numeric-key ${fieldName} 放行）`,
      });
    }
    return;
  }

  if (typeof node === 'string') {
    // Parse nested JSON strings (e.g., CaptureTextFrameRecord.raw or OneBot json segment data.data)
    const trimmed = node.trim();
    if (
      (fieldName === 'raw' || fieldPath.endsWith('.data.data')) &&
      ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']')))
    ) {
      try {
        const nested: unknown = JSON.parse(trimmed);
        scanJsonNode(
          nested,
          filePath,
          line,
          `${fieldPath}<json>`,
          fieldName,
          parentType,
          options,
          findings,
        );
        return;
      } catch {
        // Fall through to plain string scan
      }
    }

    if (IDENTITY_ID_FIELDS.has(fieldName) || (parentType === 'at' && fieldName === 'qq')) {
      if (node !== 'all' && node !== '0' && node.length > 0 && !isReservedFakeNumericString(node)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-id',
          fieldPath,
          sample: node,
          message: `身份标识字段 ${fieldName} 未处于保留假值段: ${node}`,
        });
      }
      return;
    }

    if (
      parentType === 'mface' &&
      (fieldName === 'key' || fieldName === 'emoji_id' || fieldName === 'emoji_package_id')
    ) {
      if (!isFakeMfaceValue(fieldName, node)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-mface',
          fieldPath,
          sample: node,
          message: `mface.${fieldName} 疑似未替换为假值: ${node}`,
        });
      }
      return;
    }

    if (
      IDENTITY_NAME_FIELDS.has(fieldName) ||
      ((parentType === 'at' || parentType === 'node') && fieldName === 'name')
    ) {
      if (!isSafeAnonymizedName(node)) {
        findings.push({
          filePath,
          line,
          category: 'un-anonymized-nickname',
          fieldPath,
          sample: node,
          message: `昵称/名片字段 ${fieldName} 疑似未匿名化: ${node}`,
        });
      }
      // If it IS a valid anonymized placeholder (`群友A`, `群名片-A`), skip redundant literal check on this field.
      return;
    }

    scanStringValue(
      node,
      filePath,
      line,
      fieldPath,
      fieldName,
      { ...options, ...(parentType !== undefined ? { parentType } : {}) },
      findings,
    );
    return;
  }

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      scanJsonNode(
        node[i],
        filePath,
        line,
        `${fieldPath}[${i}]`,
        fieldName,
        parentType,
        options,
        findings,
      );
    }
    return;
  }

  if (isRecord(node)) {
    const segType = typeof node['type'] === 'string' ? node['type'] : parentType;
    for (const [k, v] of Object.entries(node)) {
      const nextPath = fieldPath.length > 0 ? `${fieldPath}.${k}` : k;
      scanJsonNode(v, filePath, line, nextPath, k, segType, options, findings);
    }
  }
}

export function scanCaptureContentForLeaks(
  content: string,
  filePath: string,
  options: LeakScanOptions = {},
): LeakFinding[] {
  const findings: LeakFinding[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNum = i + 1;
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }

    if (isCaptureCommentLine(trimmed)) {
      scanStringValue(trimmed, filePath, lineNum, '<comment>', 'comment', options, findings);
      continue;
    }

    try {
      const parsed: unknown = JSON.parse(trimmed);
      scanJsonNode(parsed, filePath, lineNum, '$', '$', undefined, options, findings);
    } catch {
      scanStringValue(trimmed, filePath, lineNum, '<raw-line>', 'raw', options, findings);
    }
  }

  return findings;
}

async function collectFilesRecursive(dirPath: string): Promise<string[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectFilesRecursive(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

export async function scanDirectoryForLeaks(
  dirPath: string,
  options: LeakScanOptions = {},
): Promise<{
  readonly scannedFiles: readonly string[];
  readonly findings: readonly LeakFinding[];
}> {
  const files = await collectFilesRecursive(dirPath);
  const findings: LeakFinding[] = [];

  for (const filePath of files) {
    const content = await readFile(filePath, 'utf8');
    findings.push(...scanCaptureContentForLeaks(content, filePath, options));
  }

  return {
    scannedFiles: files,
    findings,
  };
}
