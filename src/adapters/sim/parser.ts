import type { Segment } from '../../core/events.js';

export const SIM_NICK_USER_ID_PREFIX = 'sim-nick:';

export interface ParsedSimInput {
  userId?: string;
  nickname: string;
  segments: Segment[];
}

export interface ParseSimBodyOptions {
  botUserId?: string;
  botNickname?: string;
  extraBotMentions?: readonly string[];
  resolveReplyTarget?: (rawTarget: string) => string | undefined;
}

export interface ParseSimInputOptions extends ParseSimBodyOptions {
  defaultNickname?: string;
}

const BRACKET_TAG_PATTERN = /\[(img|sticker|reply|at):([^\]]+)\]/g;
const EXPLICIT_UID_PREFIX_PATTERN = /^\[uid:([^\]]+)\]\s*(.*)$/i;
const HTTP_URL_PATTERN = /^https?:\/\//i;
const ASCII_WORD_OR_EMAIL_LEFT = /^[A-Za-z0-9._-]$/;
const ASCII_WORD_RIGHT = /^[A-Za-z0-9_]$/;
const HAN_CHAR = /^\p{Script=Han}$/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildMediaSegment(kind: 'img' | 'sticker', rawTarget: string): Segment {
  const target = rawTarget.trim();
  const isUrl = HTTP_URL_PATTERN.test(target);

  if (kind === 'img') {
    return isUrl
      ? { type: 'image', url: target, file: target }
      : { type: 'image', file: target, localPath: target };
  }

  return isUrl
    ? { type: 'sticker', url: target, file: target, sourceKind: 'image_sticker' }
    : { type: 'sticker', file: target, localPath: target, sourceKind: 'local' };
}

function isValidMentionMatch(body: string, start: number, end: number, label: string): boolean {
  const prevChar = start > 0 ? body[start - 1] : undefined;
  if (prevChar !== undefined && ASCII_WORD_OR_EMAIL_LEFT.test(prevChar)) {
    return false;
  }
  const nextChar = end < body.length ? body[end] : undefined;
  const lastLabelChar = label[label.length - 1];
  if (lastLabelChar !== undefined && ASCII_WORD_RIGHT.test(lastLabelChar)) {
    if (nextChar !== undefined && ASCII_WORD_RIGHT.test(nextChar)) {
      return false;
    }
  } else if (lastLabelChar !== undefined && HAN_CHAR.test(lastLabelChar)) {
    if (nextChar !== undefined && (HAN_CHAR.test(nextChar) || ASCII_WORD_RIGHT.test(nextChar))) {
      return false;
    }
  }
  return true;
}

function buildTextAndMentionSegments(text: string, options?: ParseSimBodyOptions): Segment[] {
  const botUserId = options?.botUserId ?? 'sim-bot';
  const botNickname = options?.botNickname;

  const botAliases = new Set<string>(['bot', '机器人']);
  if (botNickname !== undefined && botNickname.trim().length > 0) {
    botAliases.add(botNickname.trim());
  }
  if (options?.extraBotMentions !== undefined) {
    for (const alias of options.extraBotMentions) {
      const clean = alias.trim();
      if (clean.length > 0) {
        botAliases.add(clean);
      }
    }
  }

  const allTokens = ['全体成员', ...[...botAliases].sort((a, b) => b.length - a.length)];
  const pattern = new RegExp(`@(?:${allTokens.map(escapeRegExp).join('|')})`, 'gi');

  const segments: Segment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const tokenWithAt = match[0];
    const label = tokenWithAt.slice(1);
    const start = match.index;
    const end = start + tokenWithAt.length;

    if (!isValidMentionMatch(text, start, end, label)) {
      continue;
    }

    const preceding = text.slice(cursor, start).trim();
    if (preceding.length > 0) {
      segments.push({ type: 'text', text: preceding });
    }

    if (label === '全体成员') {
      segments.push({ type: 'at', userId: 'all' });
    } else {
      segments.push({
        type: 'at',
        userId: botUserId,
        ...(botNickname !== undefined ? { name: botNickname } : {}),
      });
    }

    cursor = end;
  }

  const trailing = text.slice(cursor).trim();
  if (trailing.length > 0) {
    segments.push({ type: 'text', text: trailing });
  }

  return segments;
}

export function parseSimBodySegments(body: string, options?: ParseSimBodyOptions): Segment[] {
  const segments: Segment[] = [];
  const botUserId = options?.botUserId ?? 'sim-bot';
  const botNickname = options?.botNickname;

  BRACKET_TAG_PATTERN.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = BRACKET_TAG_PATTERN.exec(body)) !== null) {
    const preceding = body.slice(lastIndex, match.index);
    if (preceding.trim().length > 0) {
      segments.push(...buildTextAndMentionSegments(preceding, options));
    }

    const kind = match[1];
    const rawTarget = match[2]?.trim() ?? '';
    if (rawTarget.length > 0) {
      if (kind === 'img' || kind === 'sticker') {
        segments.push(buildMediaSegment(kind, rawTarget));
      } else if (kind === 'reply') {
        const resolved =
          options?.resolveReplyTarget?.(rawTarget) ??
          (rawTarget.startsWith('#') ? rawTarget.slice(1).trim() : rawTarget);
        if (resolved.length > 0) {
          segments.push({ type: 'reply', messageId: resolved });
        }
      } else if (kind === 'at') {
        const lower = rawTarget.toLowerCase();
        if (lower === 'all' || lower === '全体' || lower === '全体成员') {
          segments.push({ type: 'at', userId: 'all' });
        } else if (lower === 'bot' || rawTarget === '机器人' || rawTarget === botUserId) {
          segments.push({
            type: 'at',
            userId: botUserId,
            ...(botNickname !== undefined ? { name: botNickname } : {}),
          });
        } else {
          segments.push({ type: 'at', userId: rawTarget });
        }
      }
    }

    lastIndex = match.index + match[0].length;
  }

  const trailing = body.slice(lastIndex);
  if (trailing.trim().length > 0) {
    segments.push(...buildTextAndMentionSegments(trailing, options));
  }

  return segments;
}

export function parseSimInputLine(
  line: string,
  options?: ParseSimInputOptions,
): ParsedSimInput | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return null;
  }

  let explicitUserId: string | undefined;
  let content = trimmed;
  const uidMatch = EXPLICIT_UID_PREFIX_PATTERN.exec(trimmed);
  if (uidMatch !== null) {
    const candidateUid = (uidMatch[1] ?? '').trim();
    if (candidateUid.length > 0 && !/\s/.test(candidateUid)) {
      explicitUserId = candidateUid;
      content = (uidMatch[2] ?? '').trim();
    }
  }

  if (content.length === 0) {
    return null;
  }

  const defaultNickname = options?.defaultNickname ?? '群友';
  const colonIndex = content.search(/[:：]/);
  const bracketIndex = content.indexOf('[');
  const atIndex = content.indexOf('@');
  const slashPrefix = content.startsWith('/');
  const looksLikeUrlScheme = colonIndex > 0 && content.slice(colonIndex, colonIndex + 3) === '://';
  const hasNicknamePrefix =
    !slashPrefix &&
    colonIndex > 0 &&
    !looksLikeUrlScheme &&
    (bracketIndex === -1 || colonIndex < bracketIndex) &&
    (atIndex === -1 || colonIndex < atIndex);

  const nickname = hasNicknamePrefix
    ? content.slice(0, colonIndex).trim() || defaultNickname
    : defaultNickname;
  const body = hasNicknamePrefix ? content.slice(colonIndex + 1).trim() : content;

  const segments = parseSimBodySegments(body, options);
  if (segments.length === 0) {
    return null;
  }

  return {
    ...(explicitUserId !== undefined ? { userId: explicitUserId } : {}),
    nickname,
    segments,
  };
}

export function formatSegmentsForSim(segments: readonly Segment[]): string {
  const parts: string[] = [];

  for (const segment of segments) {
    switch (segment.type) {
      case 'text':
        if (segment.text.length > 0) {
          parts.push(segment.text);
        }
        break;
      case 'at':
        parts.push(segment.userId === 'all' ? '@全体成员' : `@${segment.name ?? segment.userId}`);
        break;
      case 'image':
        parts.push(`[img:${segment.localPath ?? segment.file ?? segment.url ?? 'unknown'}]`);
        break;
      case 'sticker':
        parts.push(
          `[sticker:${segment.localPath ?? segment.file ?? segment.url ?? segment.summary ?? 'unknown'}]`,
        );
        break;
      case 'face':
        parts.push(`[face:${segment.faceId}${segment.name ? `(${segment.name})` : ''}]`);
        break;
      case 'reply':
        parts.push(`[reply:${segment.messageId}]`);
        break;
      case 'forward':
        parts.push(`[forward:${segment.forwardId ?? `${String(segment.nodes?.length ?? 0)}条`}]`);
        break;
      case 'unknown':
        parts.push(`[unknown:${segment.originalType ?? 'raw'}]`);
        break;
    }
  }

  return parts.join(' ').trim();
}
