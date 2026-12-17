import type {
  AtSegment,
  ChatMessage,
  FaceSegment,
  ImageSegment,
  ReplySegment,
  Segment,
  UnknownSegment,
} from '../../core/events.js';
import {
  DEFAULT_QQBOT_INBOUND_MAX_ATTACHMENTS,
  DEFAULT_QQBOT_INBOUND_MAX_CONTENT_LENGTH,
  DEFAULT_QQBOT_INBOUND_MAX_FACE_EXT_JSON_BYTES,
  DEFAULT_QQBOT_INBOUND_MAX_MSG_ELEMENTS,
  isValidQqbotGroupOpenId,
  isValidQqbotMemberOpenId,
} from './constants.js';
import type { QqbotDispatchEvent } from './gateway-client.js';
import type { QqbotMsgIdxMap } from './msg-idx-map.js';

export const DEFAULT_INBOUND_MAX_CONTENT_LENGTH = DEFAULT_QQBOT_INBOUND_MAX_CONTENT_LENGTH;
export const DEFAULT_INBOUND_MAX_ATTACHMENTS = DEFAULT_QQBOT_INBOUND_MAX_ATTACHMENTS;
export const DEFAULT_INBOUND_MAX_MSG_ELEMENTS = DEFAULT_QQBOT_INBOUND_MAX_MSG_ELEMENTS;
export const DEFAULT_INBOUND_MAX_MSG_ELEMENT_TEXT_LENGTH = 1_000;
export const DEFAULT_INBOUND_MAX_QUOTE_PREVIEW_LENGTH = 200;
export const DEFAULT_INBOUND_MAX_QUOTE_RAW_BYTES = 16_384;
export const DEFAULT_INBOUND_MAX_FACE_EXT_BASE64_LENGTH = 2_048;
export const DEFAULT_INBOUND_MAX_FACE_EXT_JSON_BYTES =
  DEFAULT_QQBOT_INBOUND_MAX_FACE_EXT_JSON_BYTES;
export const DEFAULT_INBOUND_MAX_TAG_SCAN_LENGTH = 2_560;
export const DEFAULT_INBOUND_MAX_AT_TAG_LENGTH = 128;
export const DEFAULT_INBOUND_MAX_TIMESTAMP_DRIFT_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_INBOUND_MAX_ATTACHMENT_DIMENSION = 100_000;
export const DEFAULT_INBOUND_MAX_ATTACHMENT_SIZE_BYTES = 1_000_000_000;

export interface QqbotInboundLimits {
  readonly maxContentLength?: number;
  readonly maxAttachments?: number;
  readonly maxMsgElements?: number;
  readonly maxMsgElementTextLength?: number;
  readonly maxQuotePreviewLength?: number;
  readonly maxQuoteRawBytes?: number;
  readonly maxFaceExtBase64Length?: number;
  readonly maxFaceExtJsonBytes?: number;
  readonly maxTagScanLength?: number;
  readonly maxTimestampDriftMs?: number;
}

interface ResolvedInboundLimits {
  readonly maxContentLength: number;
  readonly maxAttachments: number;
  readonly maxMsgElements: number;
  readonly maxMsgElementTextLength: number;
  readonly maxQuotePreviewLength: number;
  readonly maxQuoteRawBytes: number;
  readonly maxFaceExtBase64Length: number;
  readonly maxFaceExtJsonBytes: number;
  readonly maxTagScanLength: number;
  readonly maxTimestampDriftMs: number;
}

function resolveInboundLimits(limits?: QqbotInboundLimits): ResolvedInboundLimits {
  return {
    maxContentLength: Math.max(100, limits?.maxContentLength ?? DEFAULT_INBOUND_MAX_CONTENT_LENGTH),
    maxAttachments: Math.max(1, limits?.maxAttachments ?? DEFAULT_INBOUND_MAX_ATTACHMENTS),
    maxMsgElements: Math.max(1, limits?.maxMsgElements ?? DEFAULT_INBOUND_MAX_MSG_ELEMENTS),
    maxMsgElementTextLength: Math.max(
      32,
      limits?.maxMsgElementTextLength ?? DEFAULT_INBOUND_MAX_MSG_ELEMENT_TEXT_LENGTH,
    ),
    maxQuotePreviewLength: Math.max(
      32,
      limits?.maxQuotePreviewLength ?? DEFAULT_INBOUND_MAX_QUOTE_PREVIEW_LENGTH,
    ),
    maxQuoteRawBytes: Math.max(
      256,
      limits?.maxQuoteRawBytes ?? DEFAULT_INBOUND_MAX_QUOTE_RAW_BYTES,
    ),
    maxFaceExtBase64Length: Math.max(
      64,
      limits?.maxFaceExtBase64Length ?? DEFAULT_INBOUND_MAX_FACE_EXT_BASE64_LENGTH,
    ),
    maxFaceExtJsonBytes: Math.max(
      64,
      limits?.maxFaceExtJsonBytes ?? DEFAULT_INBOUND_MAX_FACE_EXT_JSON_BYTES,
    ),
    maxTagScanLength: Math.max(64, limits?.maxTagScanLength ?? DEFAULT_INBOUND_MAX_TAG_SCAN_LENGTH),
    maxTimestampDriftMs: Math.max(
      1_000,
      limits?.maxTimestampDriftMs ?? DEFAULT_INBOUND_MAX_TIMESTAMP_DRIFT_MS,
    ),
  };
}

export interface QqbotMentionRaw {
  readonly id?: string;
  readonly member_openid?: string;
  readonly username?: string;
  readonly member_nickname?: string;
  readonly member_role?: string;
  readonly bot?: boolean;
  readonly is_you?: boolean;
  readonly scope?: string;
}

export interface QqbotAttachmentRaw {
  readonly url?: string;
  readonly filename?: string;
  readonly content_type?: string;
  readonly width?: number;
  readonly height?: number;
  readonly size?: number;
  readonly voice_wav_url?: string;
  readonly asr_refer_text?: string;
}

export interface NormalizedQqbotGroupMessage {
  readonly message: ChatMessage;
  /** Real `d.author.member_openid` from gateway event (never falls back to `author.id`). */
  readonly verifiedMemberOpenId?: string;
  readonly observedBotIds?: readonly string[];
  readonly observedRawIds?: readonly string[];
  readonly authorRole?: string;
  readonly authorIsBot: boolean;
  readonly msgIdx?: string;
  readonly refMsgIdx?: string;
  readonly rawUnknownFields?: Record<string, unknown>;
  readonly scanSteps: number;
  readonly warnings: readonly string[];
}

const KNOWN_GROUP_MESSAGE_KEYS = new Set([
  'id',
  'timestamp',
  'group_id',
  'group_openid',
  'content',
  'message_type',
  'message_scene',
  'author',
  'attachments',
  'mentions',
  'msg_elements',
  'parallel_message',
  'ark_data',
  'union_group_openid',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asValidatedInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return undefined;
  }
  if (value < min || value > max) {
    return undefined;
  }
  return value;
}

export function sanitizeAttachmentFilename(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let stripped = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      continue;
    }
    stripped += raw[i]!;
  }
  const parts = stripped.split(/[/\\]+/);
  const base = (parts[parts.length - 1] ?? '').trim();
  if (base.length === 0 || base === '.' || base === '..') {
    return undefined;
  }
  return base.slice(0, 255);
}

export interface ParsedQqbotTimestamp {
  readonly timestampMs: number;
  readonly isFallback: boolean;
  readonly fallbackReason?: 'missing' | 'invalid' | 'drift';
}

export function parseQqbotTimestampDetailed(
  rawTimestamp: unknown,
  fallbackMs: number,
  options?: {
    readonly maxDriftMs?: number;
    readonly onWarn?: (warning: string) => void;
  },
): ParsedQqbotTimestamp {
  const maxDriftMs = Math.max(1_000, options?.maxDriftMs ?? DEFAULT_INBOUND_MAX_TIMESTAMP_DRIFT_MS);
  if (rawTimestamp === undefined || rawTimestamp === null) {
    return { timestampMs: fallbackMs, isFallback: true, fallbackReason: 'missing' };
  }
  if (typeof rawTimestamp === 'string' && rawTimestamp.trim().length === 0) {
    return { timestampMs: fallbackMs, isFallback: true, fallbackReason: 'missing' };
  }

  let candidateMs: number | undefined;

  if (typeof rawTimestamp === 'number') {
    if (!Number.isFinite(rawTimestamp) || rawTimestamp <= 0) {
      if (Number.isFinite(rawTimestamp)) {
        options?.onWarn?.(`[qqbot] 警告: 入站事件时间戳无效 (${rawTimestamp})，已回退为接收时间`);
      }
      return { timestampMs: fallbackMs, isFallback: true, fallbackReason: 'invalid' };
    }
    candidateMs = rawTimestamp < 1e12 ? rawTimestamp * 1000 : rawTimestamp;
  } else if (typeof rawTimestamp === 'string') {
    const trimmed = rawTimestamp.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric > 0) {
        candidateMs = numeric < 1e12 ? numeric * 1000 : numeric;
      }
    } else {
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) {
        candidateMs = parsed;
      }
    }
  }

  if (candidateMs === undefined || !Number.isFinite(candidateMs) || candidateMs <= 0) {
    return { timestampMs: fallbackMs, isFallback: true, fallbackReason: 'invalid' };
  }
  if (Math.abs(candidateMs - fallbackMs) > maxDriftMs) {
    options?.onWarn?.(
      `[qqbot] 警告: 入站事件时间戳与本地接收时间偏差超过 ${Math.round(maxDriftMs / 1000)}s，已回退为接收时间`,
    );
    return { timestampMs: fallbackMs, isFallback: true, fallbackReason: 'drift' };
  }
  return { timestampMs: candidateMs, isFallback: false };
}

export function parseQqbotTimestampMs(
  rawTimestamp: unknown,
  fallbackMs: number,
  options?: {
    readonly maxDriftMs?: number;
    readonly onWarn?: (warning: string) => void;
  },
): number {
  return parseQqbotTimestampDetailed(rawTimestamp, fallbackMs, options).timestampMs;
}

export function parseMessageSceneExt(messageScene: unknown): {
  readonly source?: string;
  readonly msgIdx?: string;
  readonly refMsgIdx?: string;
} {
  if (!isPlainObject(messageScene)) {
    return {};
  }
  const source = asNonEmptyString(messageScene['source']);
  let msgIdx: string | undefined;
  let refMsgIdx: string | undefined;

  const ext = messageScene['ext'];
  if (Array.isArray(ext)) {
    for (const entry of ext) {
      if (typeof entry !== 'string') {
        continue;
      }
      const eqIdx = entry.indexOf('=');
      if (eqIdx === -1) {
        continue;
      }
      const key = entry.slice(0, eqIdx).trim();
      const val = entry.slice(eqIdx + 1).trim();
      if (val.length === 0) {
        continue;
      }
      // Explicitly ignore auth_token=... so sensitive scene tokens never leave the parser.
      if (key === 'msg_idx') {
        msgIdx = val;
      } else if (key === 'ref_msg_idx') {
        refMsgIdx = val;
      }
    }
  }

  return {
    ...(source !== undefined ? { source } : {}),
    ...(msgIdx !== undefined ? { msgIdx } : {}),
    ...(refMsgIdx !== undefined ? { refMsgIdx } : {}),
  };
}

export function decodeFaceExtText(
  rawExt: string | undefined,
  options?: {
    readonly maxBase64Length?: number;
    readonly maxJsonBytes?: number;
    readonly onWarn?: (warning: string) => void;
  },
): {
  readonly text?: string;
  readonly decoded?: unknown;
  readonly malformed?: boolean;
  readonly truncated?: boolean;
} {
  if (rawExt === undefined || rawExt.trim().length === 0) {
    return {};
  }
  const trimmed = rawExt.trim();
  const maxB64 = options?.maxBase64Length ?? DEFAULT_INBOUND_MAX_FACE_EXT_BASE64_LENGTH;
  if (trimmed.length > maxB64) {
    options?.onWarn?.(
      `[qqbot] 警告: face ext base64 长度超限 (${trimmed.length} > ${maxB64})，已截断忽略`,
    );
    return { malformed: true, truncated: true };
  }
  try {
    const buf = Buffer.from(trimmed, 'base64');
    const maxJson = options?.maxJsonBytes ?? DEFAULT_INBOUND_MAX_FACE_EXT_JSON_BYTES;
    if (buf.byteLength > maxJson) {
      options?.onWarn?.(
        `[qqbot] 警告: face ext JSON 字节超限 (${buf.byteLength} > ${maxJson})，已截断忽略`,
      );
      return { malformed: true, truncated: true };
    }
    const jsonStr = buf.toString('utf8');
    const parsed: unknown = JSON.parse(jsonStr);
    if (!isPlainObject(parsed)) {
      return { malformed: true };
    }
    const text = typeof parsed['text'] === 'string' ? parsed['text'].trim() : undefined;
    return {
      ...(text !== undefined && text.length > 0 ? { text } : {}),
      decoded: parsed,
    };
  } catch {
    return { malformed: true };
  }
}

/**
 * Linear-time attribute extractor for `<faceType=...,faceId="...",ext="...">`.
 * Avoids regex backtracking altogether.
 */
function parseFaceTagAttributes(tag: string): {
  readonly faceType?: string;
  readonly faceId?: string;
  readonly ext?: string;
} {
  let faceType: string | undefined;
  let faceId: string | undefined;
  let ext: string | undefined;

  let i = 1; // skip leading '<'
  const len = tag.endsWith('>') ? tag.length - 1 : tag.length;

  while (i < len) {
    while (i < len && (tag[i] === ' ' || tag[i] === ',' || tag[i] === '\t')) {
      i += 1;
    }
    const eqIdx = tag.indexOf('=', i);
    if (eqIdx === -1 || eqIdx >= len) {
      break;
    }
    const key = tag.slice(i, eqIdx).trim();
    let valStart = eqIdx + 1;
    while (valStart < len && tag[valStart] === ' ') {
      valStart += 1;
    }

    let value: string;
    if (valStart < len && (tag[valStart] === '"' || tag[valStart] === "'")) {
      const quote = tag[valStart]!;
      const closeQuote = tag.indexOf(quote, valStart + 1);
      if (closeQuote !== -1 && closeQuote < len) {
        value = tag.slice(valStart + 1, closeQuote);
        i = closeQuote + 1;
      } else {
        value = tag.slice(valStart + 1, len);
        i = len;
      }
    } else {
      let valEnd = valStart;
      while (
        valEnd < len &&
        tag[valEnd] !== ',' &&
        tag[valEnd] !== ' ' &&
        tag[valEnd] !== '\t' &&
        tag[valEnd] !== '>'
      ) {
        valEnd += 1;
      }
      value = tag.slice(valStart, valEnd);
      i = valEnd + 1;
    }

    if (key === 'faceType') {
      faceType = value;
    } else if (key === 'faceId') {
      faceId = value;
    } else if (key === 'ext') {
      ext = value;
    }
  }

  return {
    ...(faceType !== undefined ? { faceType } : {}),
    ...(faceId !== undefined ? { faceId } : {}),
    ...(ext !== undefined ? { ext } : {}),
  };
}

function extractQuoteNodeText(
  item: Record<string, unknown>,
  maxTextLen: number,
  label: string,
  index: number,
  warn: (msg: string) => void,
): { text?: string; updatedItem: Record<string, unknown> } {
  const applyText = (
    field: 'content' | 'text',
    rawStr: string,
  ): { text?: string; updatedItem: Record<string, unknown> } => {
    const trimmed = rawStr.trim();
    if (trimmed.length === 0) {
      return { updatedItem: item };
    }
    const bounded = trimmed.length > maxTextLen ? trimmed.slice(0, maxTextLen) : trimmed;
    if (trimmed.length > maxTextLen) {
      warn(
        `[qqbot] 警告: ${label}[${index}].${field} 长度超限 (${trimmed.length} > ${maxTextLen})，已截断`,
      );
    }
    return { text: bounded, updatedItem: { ...item, [field]: bounded } };
  };

  if (typeof item['content'] === 'string' && item['content'].trim().length > 0) {
    return applyText('content', item['content']);
  }
  if (typeof item['text'] === 'string' && item['text'].trim().length > 0) {
    return applyText('text', item['text']);
  }
  const nestedParallel = isPlainObject(item['parallel_message'])
    ? item['parallel_message']
    : undefined;
  if (nestedParallel !== undefined && typeof nestedParallel['text'] === 'string') {
    const trimmed = nestedParallel['text'].trim();
    if (trimmed.length > 0) {
      const bounded = trimmed.length > maxTextLen ? trimmed.slice(0, maxTextLen) : trimmed;
      if (trimmed.length > maxTextLen) {
        warn(
          `[qqbot] 警告: ${label}[${index}].parallel_message.text 长度超限 (${trimmed.length} > ${maxTextLen})，已截断`,
        );
      }
      return {
        text: bounded,
        updatedItem: {
          ...item,
          parallel_message: { ...nestedParallel, text: bounded },
        },
      };
    }
  }
  return { updatedItem: item };
}

function boundQuoteNodes(
  rawNodes: unknown,
  limits: ResolvedInboundLimits,
  label: string,
  warn: (msg: string) => void,
): {
  readonly nodes: Record<string, unknown>[];
  readonly texts: string[];
  readonly extraMentions: QqbotMentionRaw[];
} {
  if (!Array.isArray(rawNodes)) {
    return { nodes: [], texts: [], extraMentions: [] };
  }
  const nodes: Record<string, unknown>[] = [];
  const texts: string[] = [];
  const extraMentions: QqbotMentionRaw[] = [];
  if (rawNodes.length > limits.maxMsgElements) {
    warn(`[qqbot] 警告: ${label} 数量超限 (${rawNodes.length} > ${limits.maxMsgElements})，已截断`);
  }
  const rawArray: readonly unknown[] = rawNodes;
  const cap = Math.min(rawArray.length, limits.maxMsgElements);
  for (let i = 0; i < cap; i += 1) {
    const item = rawArray[i];
    if (!isPlainObject(item)) {
      continue;
    }
    const extracted = extractQuoteNodeText(item, limits.maxMsgElementTextLength, label, i, warn);
    if (extracted.text !== undefined) {
      texts.push(extracted.text);
    }
    const nestedParallel = isPlainObject(item['parallel_message'])
      ? item['parallel_message']
      : undefined;
    if (nestedParallel !== undefined) {
      extraMentions.push(...parseMentionsList(nestedParallel['mentions']));
    }
    nodes.push(extracted.updatedItem);
  }
  return { nodes, texts, extraMentions };
}

function formatExternalQuoteTextWithMentions(
  rawText: string,
  mentions: readonly QqbotMentionRaw[],
  selfUserId: string,
): string {
  if (mentions.length === 0 || !rawText.includes('<@')) {
    return rawText;
  }
  return rawText.replace(/<@([^\s<>]{1,128})>/g, (fullTag, rawId: string) => {
    const match = mentions.find((m) => m.id === rawId || m.member_openid === rawId);
    if (match === undefined) {
      return fullTag;
    }
    if (match.is_you === true || (selfUserId.length > 0 && rawId === selfUserId)) {
      return '@你';
    }
    const name = asNonEmptyString(match.member_nickname) ?? asNonEmptyString(match.username);
    return name !== undefined ? `@${name}` : fullTag;
  });
}

function buildBoundedExternalReplyRaw(
  d: Record<string, unknown>,
  refMsgIdx: string,
  limits: ResolvedInboundLimits,
  warn: (msg: string) => void,
  mentions: readonly QqbotMentionRaw[] = [],
  selfUserId = '',
): { readonly preview?: string; readonly raw: Record<string, unknown> } {
  const boundedMsgElements = boundQuoteNodes(d['msg_elements'], limits, 'msg_elements', warn);
  const parallel = isPlainObject(d['parallel_message']) ? d['parallel_message'] : undefined;
  const boundedParallelNodes =
    parallel !== undefined
      ? boundQuoteNodes(parallel['msg_nodes'], limits, 'parallel_message.msg_nodes', warn)
      : { nodes: [], texts: [], extraMentions: [] };

  const parallelTopText =
    parallel !== undefined &&
    typeof parallel['text'] === 'string' &&
    parallel['text'].trim().length > 0
      ? [parallel['text'].trim().slice(0, limits.maxMsgElementTextLength)]
      : [];
  const parallelTopMentions = parallel !== undefined ? parseMentionsList(parallel['mentions']) : [];

  const combinedMentions: QqbotMentionRaw[] = [
    ...mentions,
    ...boundedMsgElements.extraMentions,
    ...boundedParallelNodes.extraMentions,
    ...parallelTopMentions,
  ];

  const rawPreviewTexts =
    boundedMsgElements.texts.length > 0
      ? boundedMsgElements.texts
      : boundedParallelNodes.texts.length > 0
        ? boundedParallelNodes.texts
        : parallelTopText;
  const previewTexts = rawPreviewTexts.map((text) =>
    formatExternalQuoteTextWithMentions(text, combinedMentions, selfUserId),
  );
  const preview =
    previewTexts.length > 0
      ? previewTexts.join(' ').slice(0, limits.maxQuotePreviewLength)
      : undefined;

  const raw: Record<string, unknown> = {
    refMsgIdx,
    ...(preview !== undefined ? { preview } : {}),
    ...(d['msg_elements'] !== undefined ? { msg_elements: boundedMsgElements.nodes } : {}),
    ...(parallel !== undefined
      ? { parallel_message: { ...parallel, msg_nodes: boundedParallelNodes.nodes } }
      : {}),
  };

  const serializedLen = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (serializedLen > limits.maxQuoteRawBytes) {
    warn(
      `[qqbot] 警告: 引用原文数据过大 (${serializedLen} > ${limits.maxQuoteRawBytes} 字节)，已仅保留预览`,
    );
    return {
      ...(preview !== undefined ? { preview } : {}),
      raw: {
        refMsgIdx,
        ...(preview !== undefined ? { preview } : {}),
        truncated: true,
      },
    };
  }

  return { ...(preview !== undefined ? { preview } : {}), raw };
}

function parseMentionsList(rawMentions: unknown): QqbotMentionRaw[] {
  if (!Array.isArray(rawMentions)) {
    return [];
  }
  const out: QqbotMentionRaw[] = [];
  for (const item of rawMentions) {
    if (!isPlainObject(item)) {
      continue;
    }
    out.push({
      ...(typeof item['id'] === 'string' ? { id: item['id'] } : {}),
      ...(typeof item['member_openid'] === 'string'
        ? { member_openid: item['member_openid'] }
        : {}),
      ...(typeof item['username'] === 'string' ? { username: item['username'] } : {}),
      ...(typeof item['member_nickname'] === 'string'
        ? { member_nickname: item['member_nickname'] }
        : {}),
      ...(typeof item['member_role'] === 'string' ? { member_role: item['member_role'] } : {}),
      ...(typeof item['bot'] === 'boolean' ? { bot: item['bot'] } : {}),
      ...(typeof item['is_you'] === 'boolean' ? { is_you: item['is_you'] } : {}),
      ...(typeof item['scope'] === 'string' ? { scope: item['scope'] } : {}),
    });
  }
  return out;
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function pushTextSegment(segments: Segment[], text: string): void {
  if (text.length === 0) {
    return;
  }
  const last = segments[segments.length - 1];
  if (last !== undefined && last.type === 'text') {
    last.text += text;
    return;
  }
  segments.push({ type: 'text', text });
}

export interface ParsedQqbotContentResult {
  readonly segments: Segment[];
  readonly matchedMentionIndexes: Set<number>;
  readonly emptyExtFaceHints: Array<{ faceType?: string; faceId?: string }>;
  readonly scanSteps: number;
  readonly truncated: boolean;
}

/**
 * Linear-time (`O(N)`) parser for QQ Bot `content` tags (`<@id>`, `<@all>`, `<faceType=...>`).
 * Enforces `maxContentLength` and bounded lookahead per `<` so unclosed tags never cause
 * quadratic backtracking. Mentions only become `AtSegment` when corroborated by `mentions[]`.
 */
export function parseQqbotContentTags(params: {
  readonly rawContent: string;
  readonly mentions: readonly QqbotMentionRaw[];
  readonly selfUserId: string;
  readonly hasImageAttachment: boolean;
  readonly limits?: QqbotInboundLimits;
  readonly onWarn?: (warning: string) => void;
}): ParsedQqbotContentResult {
  const limits = resolveInboundLimits(params.limits);
  const warn = params.onWarn ?? (() => undefined);

  let content = params.rawContent;
  let truncated = false;
  if (content.length > limits.maxContentLength) {
    warn(
      `[qqbot] 警告: 入站 content 长度超限 (${content.length} > ${limits.maxContentLength})，已截断`,
    );
    content = content.slice(0, limits.maxContentLength);
    truncated = true;
  }

  const segments: Segment[] = [];
  const matchedMentionIndexes = new Set<number>();
  const emptyExtFaceHints: Array<{ faceType?: string; faceId?: string }> = [];

  let cursor = 0;
  let pos = 0;
  let scanSteps = 0;

  while (pos < content.length) {
    scanSteps += 1;
    const ltIdx = content.indexOf('<', pos);
    if (ltIdx === -1) {
      break;
    }

    if (content.startsWith('<@', ltIdx)) {
      const scanLimit = Math.min(content.length, ltIdx + 2 + DEFAULT_INBOUND_MAX_AT_TAG_LENGTH);
      let i = ltIdx + 2;
      let closed = false;
      let abortedOnNestOrWs = false;

      while (i < scanLimit) {
        scanSteps += 1;
        const ch = content[i]!;
        if (ch === '>') {
          closed = true;
          break;
        }
        if (ch === '<' || isWhitespaceChar(ch)) {
          abortedOnNestOrWs = true;
          break;
        }
        i += 1;
      }

      if (closed && i > ltIdx + 2) {
        const atTargetId = content.slice(ltIdx + 2, i);
        const fullTag = content.slice(ltIdx, i + 1);
        pushTextSegment(segments, content.slice(cursor, ltIdx));

        if (atTargetId === 'all') {
          // [待实测] @全体成员 requires mentions[] evidence (scope === 'all' or id/member_openid === 'all').
          const allMentionIdx = params.mentions.findIndex(
            (m) => m.scope === 'all' || m.id === 'all' || m.member_openid === 'all',
          );
          if (allMentionIdx !== -1) {
            matchedMentionIndexes.add(allMentionIdx);
            const atSeg: AtSegment = {
              type: 'at',
              userId: 'all',
              raw: { tag: fullTag, mention: params.mentions[allMentionIdx] },
            };
            segments.push(atSeg);
          } else {
            pushTextSegment(segments, fullTag);
          }
        } else {
          const mIdx = params.mentions.findIndex(
            (m) => m.id === atTargetId || m.member_openid === atTargetId,
          );
          if (mIdx !== -1) {
            const mention = params.mentions[mIdx]!;
            matchedMentionIndexes.add(mIdx);
            const resolvedAtUserId =
              mention.is_you === true && params.selfUserId.length > 0
                ? params.selfUserId
                : (mention.member_openid ?? mention.id ?? atTargetId);
            const displayName =
              asNonEmptyString(mention.member_nickname) ?? asNonEmptyString(mention.username);
            const atSeg: AtSegment = {
              type: 'at',
              userId: resolvedAtUserId,
              ...(displayName !== undefined ? { name: displayName } : {}),
              raw: {
                tag: fullTag,
                rawId: atTargetId,
                mention,
              },
            };
            segments.push(atSeg);
          } else {
            // Uncorroborated `<@foo>` in message text downgrades to plain text.
            pushTextSegment(segments, fullTag);
          }
        }

        cursor = i + 1;
        pos = i + 1;
        continue;
      }

      pos = abortedOnNestOrWs ? i : Math.max(ltIdx + 2, i);
      continue;
    }

    if (content.startsWith('<faceType=', ltIdx)) {
      const scanLimit = Math.min(content.length, ltIdx + 10 + limits.maxTagScanLength);
      let i = ltIdx + 10;
      let closed = false;
      let abortedOnLt = false;

      while (i < scanLimit) {
        scanSteps += 1;
        const ch = content[i]!;
        if (ch === '>') {
          closed = true;
          break;
        }
        if (ch === '<') {
          abortedOnLt = true;
          break;
        }
        i += 1;
      }

      if (closed) {
        const fullTag = content.slice(ltIdx, i + 1);
        pushTextSegment(segments, content.slice(cursor, ltIdx));

        const attrs = parseFaceTagAttributes(fullTag);
        const faceId = attrs.faceId ?? 'unknown';
        const decodedExt = decodeFaceExtText(attrs.ext, {
          maxBase64Length: limits.maxFaceExtBase64Length,
          maxJsonBytes: limits.maxFaceExtJsonBytes,
          onWarn: warn,
        });

        if (
          decodedExt.malformed !== true &&
          decodedExt.text === undefined &&
          params.hasImageAttachment
        ) {
          emptyExtFaceHints.push({
            ...(attrs.faceType !== undefined ? { faceType: attrs.faceType } : {}),
            faceId,
          });
        } else {
          const faceSeg: FaceSegment = {
            type: 'face',
            faceId,
            ...(decodedExt.text !== undefined ? { name: decodedExt.text } : {}),
            raw: {
              tag: fullTag,
              ...(attrs.faceType !== undefined ? { faceType: attrs.faceType } : {}),
              ...(decodedExt.decoded !== undefined ? { ext: decodedExt.decoded } : {}),
            },
          };
          segments.push(faceSeg);
        }

        cursor = i + 1;
        pos = i + 1;
        continue;
      }

      pos = abortedOnLt ? i : Math.max(ltIdx + 10, i);
      continue;
    }

    pos = ltIdx + 1;
  }

  if (cursor < content.length) {
    pushTextSegment(segments, content.slice(cursor));
  }

  return {
    segments,
    matchedMentionIndexes,
    emptyExtFaceHints,
    scanSteps,
    truncated,
  };
}

/**
 * Heuristic detector for Official QQ Bot platform sticker messages based on 3 observed
 * live samples (2026-12-06 static favorite sticker; 2026-12-08 static & animated favorite
 * stickers — whereas system faces use `faceType=1`, market faces use `faceType=4` with
 * name only and no image attachment, and screenshots carry no face tag; still subject to
 * revision as more samples arrive):
 * returns `true` when the message contains a `<faceType=6>` tag with empty `ext` text and
 * carries exactly one attachment which is an image.
 */
export function isQqbotPlatformStickerHint(params: {
  readonly emptyExtFaceHints: readonly { readonly faceType?: string; readonly faceId?: string }[];
  readonly totalAttachmentCount: number;
  readonly imageAttachmentCount: number;
}): boolean {
  if (params.totalAttachmentCount !== 1 || params.imageAttachmentCount !== 1) {
    return false;
  }
  return params.emptyExtFaceHints.some((hint) => hint.faceType?.trim() === '6');
}

/**
 * Normalizes an Official QQ Bot GROUP_MESSAGE_CREATE or GROUP_AT_MESSAGE_CREATE dispatch
 * event into the unified `ChatMessage` model.
 *
 * Source: docs/qqbot-adapter-design.md §B (2026-12-06)
 * Source: docs/qqbot-observed-shapes.md §2-§3 (2026-12-06)
 */
export function normalizeQqbotGroupMessageEvent(params: {
  readonly event: QqbotDispatchEvent;
  readonly selfUserId: string;
  readonly msgIdxMap: QqbotMsgIdxMap;
  readonly nowMs?: number;
  readonly limits?: QqbotInboundLimits;
  readonly strictGroupOpenId?: boolean;
  readonly onWarn?: (warning: string) => void;
}): NormalizedQqbotGroupMessage | null {
  const { event, selfUserId, msgIdxMap } = params;
  const nowMs = params.nowMs ?? event.receivedAt;
  const limits = resolveInboundLimits(params.limits);
  const warnings: string[] = [];
  const warn = (msg: string): void => {
    warnings.push(msg);
    params.onWarn?.(msg);
  };

  if (event.t !== 'GROUP_MESSAGE_CREATE' && event.t !== 'GROUP_AT_MESSAGE_CREATE') {
    return null;
  }
  if (!isPlainObject(event.d)) {
    return null;
  }

  const d = event.d;
  const messageId = asNonEmptyString(d['id']);
  let groupId: string | undefined;
  if (params.strictGroupOpenId === true) {
    const rawGroupId = d['group_openid'];
    if (isValidQqbotGroupOpenId(rawGroupId)) {
      groupId = rawGroupId;
    }
  } else {
    groupId = asNonEmptyString(d['group_openid']);
  }
  if (messageId === undefined || groupId === undefined) {
    return null;
  }

  const authorRaw = isPlainObject(d['author']) ? d['author'] : {};
  const authorMemberOpenId = asNonEmptyString(authorRaw['member_openid']);
  const authorId = asNonEmptyString(authorRaw['id']);
  const userId = authorMemberOpenId ?? authorId ?? '';
  if (userId.length === 0) {
    return null;
  }
  const verifiedMemberOpenId =
    authorMemberOpenId !== undefined && isValidQqbotMemberOpenId(authorMemberOpenId)
      ? authorMemberOpenId
      : undefined;

  const rawUsername = asNonEmptyString(authorRaw['username']);
  const card = asNonEmptyString(authorRaw['member_nickname']);
  const nickname = rawUsername ?? card ?? '';
  const authorRole = asNonEmptyString(authorRaw['member_role']);
  const rawBotFlag = authorRaw['bot'];
  const authorIsBot =
    rawBotFlag === true ||
    rawBotFlag === 1 ||
    (typeof rawBotFlag === 'string' &&
      (rawBotFlag.trim().toLowerCase() === 'true' || rawBotFlag.trim() === '1'));
  const isSelf = selfUserId.length > 0 && (userId === selfUserId || authorId === selfUserId);

  const timestamp = parseQqbotTimestampMs(d['timestamp'], event.receivedAt, {
    maxDriftMs: limits.maxTimestampDriftMs,
    onWarn: warn,
  });

  // Maintain bounded per-group msg_idx <-> messageId map (never storing auth_token)
  const scene = parseMessageSceneExt(d['message_scene']);
  if (scene.msgIdx !== undefined) {
    msgIdxMap.set(groupId, scene.msgIdx, messageId, nowMs, userId);
  }

  // Collect unknown top-level fields on `d`
  const rawUnknownFields: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(d)) {
    if (!KNOWN_GROUP_MESSAGE_KEYS.has(key)) {
      rawUnknownFields[key] = val;
    }
  }

  // Bound attachments array before processing
  const allRawAttachments = Array.isArray(d['attachments']) ? d['attachments'] : [];
  if (allRawAttachments.length > limits.maxAttachments) {
    warn(
      `[qqbot] 警告: 入站附件数量超限 (${allRawAttachments.length} > ${limits.maxAttachments})，已截断`,
    );
  }
  const rawAttachments = allRawAttachments.slice(0, limits.maxAttachments);
  const hasImageAttachment = rawAttachments.some(
    (att) =>
      isPlainObject(att) &&
      typeof att['content_type'] === 'string' &&
      att['content_type'].trim().toLowerCase().startsWith('image/'),
  );

  const mentions = parseMentionsList(d['mentions']);
  const segments: Segment[] = [];

  // Resolve quote reference via msg_idx map (TMP_... or miss degrades without fake Store ID)
  let replyToMessageId: string | undefined;
  if (scene.refMsgIdx !== undefined) {
    const resolvedTarget = scene.refMsgIdx.startsWith('TMP_')
      ? undefined
      : msgIdxMap.getMessageId(groupId, scene.refMsgIdx, nowMs);

    if (resolvedTarget !== undefined) {
      replyToMessageId = resolvedTarget;
      const replySeg: ReplySegment = {
        type: 'reply',
        messageId: resolvedTarget,
        raw: { refMsgIdx: scene.refMsgIdx },
      };
      segments.push(replySeg);
    } else {
      const boundedQuote = buildBoundedExternalReplyRaw(
        d,
        scene.refMsgIdx,
        limits,
        warn,
        mentions,
        selfUserId,
      );
      const externalReplySeg: UnknownSegment = {
        type: 'unknown',
        originalType: 'external_reply',
        raw: boundedQuote.raw,
      };
      segments.push(externalReplySeg);
    }
  }

  // Parse content linearly (<@id>, <@all>, <faceType=...>, plain text)
  const rawContent = typeof d['content'] === 'string' ? d['content'] : '';
  let scanSteps = 0;
  let matchedMentionIndexes = new Set<number>();
  let emptyExtFaceHints: Array<{ faceType?: string; faceId?: string }> = [];

  if (rawContent.length > 0) {
    const parsedContent = parseQqbotContentTags({
      rawContent,
      mentions,
      selfUserId,
      hasImageAttachment,
      limits,
      onWarn: warn,
    });
    scanSteps = parsedContent.scanSteps;
    matchedMentionIndexes = parsedContent.matchedMentionIndexes;
    emptyExtFaceHints = parsedContent.emptyExtFaceHints;
    for (const seg of parsedContent.segments) {
      if (seg.type === 'text') {
        pushTextSegment(segments, seg.text);
      } else {
        segments.push(seg);
      }
    }
  }

  // Fallback: if mentions[] marks is_you=true but content omitted the <@...> tag, insert AtSegment
  mentions.forEach((mention, idx) => {
    if (matchedMentionIndexes.has(idx)) {
      return;
    }
    if (mention.is_you === true && selfUserId.length > 0) {
      const displayName =
        asNonEmptyString(mention.member_nickname) ?? asNonEmptyString(mention.username);
      segments.unshift({
        type: 'at',
        userId: selfUserId,
        ...(displayName !== undefined ? { name: displayName } : {}),
        raw: { mention, syntheticFromMentions: true },
      });
    }
  });

  // Normalize attachments with field range validation & filename sanitization (never logging URLs)
  const imageAttachmentCount = rawAttachments.filter(
    (att) =>
      isPlainObject(att) &&
      typeof att['content_type'] === 'string' &&
      att['content_type'].trim().toLowerCase().startsWith('image/'),
  ).length;
  const markAsPlatformSticker = isQqbotPlatformStickerHint({
    emptyExtFaceHints,
    totalAttachmentCount: allRawAttachments.length,
    imageAttachmentCount,
  });

  for (const rawAtt of rawAttachments) {
    if (!isPlainObject(rawAtt)) {
      continue;
    }
    const contentType = asNonEmptyString(rawAtt['content_type']);
    const url = asNonEmptyString(rawAtt['url']);
    const filename = sanitizeAttachmentFilename(rawAtt['filename']);
    const width = asValidatedInt(rawAtt['width'], 0, DEFAULT_INBOUND_MAX_ATTACHMENT_DIMENSION);
    const height = asValidatedInt(rawAtt['height'], 0, DEFAULT_INBOUND_MAX_ATTACHMENT_DIMENSION);
    const size = asValidatedInt(rawAtt['size'], 0, DEFAULT_INBOUND_MAX_ATTACHMENT_SIZE_BYTES);

    if (contentType !== undefined && contentType.toLowerCase().startsWith('image/')) {
      const imageSeg: ImageSegment = {
        type: 'image',
        ...(url !== undefined ? { url } : {}),
        ...(filename !== undefined ? { filename } : {}),
        contentType,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(markAsPlatformSticker ? { subType: 'sticker' } : {}),
        raw:
          emptyExtFaceHints.length > 0
            ? { attachment: rawAtt, faceHints: emptyExtFaceHints }
            : rawAtt,
      };
      segments.push(imageSeg);
    } else {
      const unknownAtt: UnknownSegment = {
        type: 'unknown',
        originalType: contentType ?? 'attachment',
        raw: rawAtt,
      };
      segments.push(unknownAtt);
    }
  }

  // Preserve ark_data if present
  if (d['ark_data'] !== undefined) {
    segments.push({
      type: 'unknown',
      originalType: 'ark',
      raw: d['ark_data'],
    });
  }

  // Preserve any unknown top-level fields on `d` in segment `raw` without polluting chat logs.
  if (Object.keys(rawUnknownFields).length > 0) {
    const firstSeg = segments[0];
    if (firstSeg !== undefined) {
      firstSeg.raw =
        firstSeg.raw !== undefined
          ? { segmentRaw: firstSeg.raw, unknownFields: rawUnknownFields }
          : { unknownFields: rawUnknownFields };
    } else {
      segments.push({
        type: 'unknown',
        originalType: 'qqbot_unknown',
        raw: rawUnknownFields,
      });
    }
  }

  const chatMessage: ChatMessage = {
    platform: 'qqbot',
    groupId,
    messageId,
    sender: {
      userId,
      nickname,
      ...(card !== undefined ? { card } : {}),
      ...(authorIsBot ? { isBot: true } : {}),
    },
    timestamp,
    segments,
    ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
    isSelf,
    isHistoryBackfill: false,
  };

  const observedBotIds = new Set<string>();
  const observedRawIds = new Set<string>();
  if (authorMemberOpenId !== undefined) {
    observedRawIds.add(authorMemberOpenId);
  }
  if (authorId !== undefined) {
    observedRawIds.add(authorId);
  }
  if (authorIsBot && userId !== selfUserId) {
    observedBotIds.add(userId);
  }
  for (const mention of mentions) {
    const mOpenId = asNonEmptyString(mention.member_openid);
    const mId = asNonEmptyString(mention.id);
    if (mOpenId !== undefined && mOpenId !== 'all') {
      observedRawIds.add(mOpenId);
    }
    if (mId !== undefined && mId !== 'all') {
      observedRawIds.add(mId);
    }
    if (mention.bot === true && mention.is_you !== true) {
      const botUid = mOpenId ?? mId;
      if (botUid !== undefined && botUid !== 'all' && botUid !== selfUserId) {
        observedBotIds.add(botUid);
      }
    }
  }

  return {
    message: chatMessage,
    ...(verifiedMemberOpenId !== undefined ? { verifiedMemberOpenId } : {}),
    ...(observedBotIds.size > 0 ? { observedBotIds: [...observedBotIds] } : {}),
    ...(observedRawIds.size > 0 ? { observedRawIds: [...observedRawIds] } : {}),
    ...(authorRole !== undefined ? { authorRole } : {}),
    authorIsBot,
    ...(scene.msgIdx !== undefined ? { msgIdx: scene.msgIdx } : {}),
    ...(scene.refMsgIdx !== undefined ? { refMsgIdx: scene.refMsgIdx } : {}),
    ...(Object.keys(rawUnknownFields).length > 0 ? { rawUnknownFields } : {}),
    scanSteps,
    warnings,
  };
}
