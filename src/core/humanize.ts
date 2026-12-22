import {
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_HUMANIZE_CONFIG,
  type HumanizeConfig,
} from '../config/index.js';
import { resolveReplyTargetMessageId } from './addressing.js';
import type { ChatMessage, OutgoingMessage, Platform, Segment } from './events.js';
import {
  buildOutgoingMessageFromReply,
  collectKnownOtherBotIds,
  collectKnownRawIdsForContext,
  getResolvedReplyTarget,
  isValidAtUserId,
  markResolvedReplyTarget,
  sanitizeQqbotPlainText,
  validateQqbotInteractionText,
  validateReplyMessages,
  type PlannedReplyItem,
  type RealMessageId,
  type ReplyPolicyViolation,
  type ReplyValidationContext,
  type ValidatedReplyItem,
} from './responder.js';
import type { PlannedSendSegment } from './send.js';

export type HumanizeRandomSource = () => number;

interface GraphemeInfo {
  readonly segment: string;
  readonly start: number;
  readonly end: number;
}

interface TextSpan {
  readonly start: number;
  readonly end: number;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'grapheme' });

const FENCED_CODE_BLOCK_PATTERN = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/g;
const INLINE_CODE_PATTERN = /`[^`\r\n]+`/g;
const URL_PATTERN =
  /\b(?:https?:\/\/|ftp:\/\/|www\.)(?:[^\s<>"'()[\]{}，。！？；：、「」『』”’“‘（）【】《》…]|\([^\s<>"'()，。！？；：、「」『』”’“‘（）【】《》…]*\))+/gi;
const LIST_LINE_PATTERN =
  /^\s*(?:[-*+•]\s+\S|\d+(?:[.)、]\s+\S|\.(?=[^\d\s])|[)）]\s*\S|、\s*\S)|[（(]\d+[)）]\s*\S)/;
const TRAILING_PUNCT_AFTER_URL = /[，。！？；：、,.!?;:」』”’）)\]]+$/;

const CLOSING_PUNCT_SET = new Set(['”', '’', '」', '』', '）', ')', '】', ']', '》', '"', "'"]);
const SENTENCE_END_PUNCT_SET = new Set(['。', '！', '？', '!', '?', '.']);
const SOFT_BREAK_PUNCT_SET = new Set(['，', ',', '、', '；', ';', '：', ':']);
const MEDIA_ONLY_PLACEHOLDER_PATTERN = /^(?:\[图片(?::[^\]]*)?\]|\[表情(?:包|:[^\]]*)?\]|\s)+$/;

const QUOTE_CLOSE_BY_OPEN: ReadonlyMap<string, string> = new Map([
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
]);
const QUOTE_CLOSE_CHARS = new Set(['”', '’', '」', '』', '》']);

const AI_HELP_FENCED_CODE_PATTERN = /```[\s\S]*?```|~~~[\s\S]*?~~~/;
const AI_HELP_INLINE_LIST_PATTERN =
  /(?:^|[\s，。；：])(?:1[.、)）]|（1）|\(1\))[\s\S]+(?:2[.、)）]|（2）|\(2\))/;
const AI_HELP_HEADING_PATTERN = /^#{1,6}\s+\S/m;
const AI_HELP_BOLD_LABEL_PATTERN = /\*\*[^*\r\n]{1,32}\*\*\s*[：:]/;
const AI_HELP_DISCOURSE_PATTERN =
  /(?:步骤|原因(?:是|如下|在于)?|解决(?:方法|方案|办法)|排查|定位|用法|示例|格式如下|具体如下|总结一下|需要注意|报错|异常|配置文件|命令行|参数(?:说明)?|环境变量|返回值|复杂度|区别在于|建议按以下|可以按下面|首先[\s\S]{4,}?(?:其次|然后|最后)|第一[\s\S]{4,}?第二|\b(?:step\s*1|for example|in summary|solution|workaround|here(?:'s| is) how|you can run)\b)/i;

function segmentGraphemes(text: string): GraphemeInfo[] {
  const result: GraphemeInfo[] = [];
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    result.push({
      segment: part.segment,
      start: part.index,
      end: part.index + part.segment.length,
    });
  }
  return result;
}

export function countGraphemes(text: string): number {
  let count = 0;
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    if (part.segment.length > 0) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns true when a long reply clearly looks like an AI help / tutorial / troubleshooting /
 * structured explanation rather than casual single-paragraph banter, so simulated typing delay
 * can be skipped while ordinary persona chat keeps natural timing.
 */
export function isAiHelpReplyText(
  text: string,
  minChars: number = DEFAULT_HUMANIZE_CONFIG.helpReplyMinChars,
): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || countGraphemes(trimmed) < minChars) {
    return false;
  }

  if (AI_HELP_FENCED_CODE_PATTERN.test(trimmed)) {
    return true;
  }
  const inlineCodeMatches = trimmed.match(/`[^`\r\n]+`/g);
  if (inlineCodeMatches !== null && inlineCodeMatches.length >= 2) {
    return true;
  }

  const lines = trimmed.split(/\r?\n/);
  const listLineCount = lines.filter((line) => LIST_LINE_PATTERN.test(line)).length;
  if (listLineCount >= 2) {
    return true;
  }
  if (AI_HELP_INLINE_LIST_PATTERN.test(trimmed)) {
    return true;
  }
  if (AI_HELP_HEADING_PATTERN.test(trimmed) || AI_HELP_BOLD_LABEL_PATTERN.test(trimmed)) {
    return true;
  }

  const nonEmptyLineCount = lines.filter((line) => line.trim().length > 0).length;
  if (nonEmptyLineCount >= 3) {
    return true;
  }

  return AI_HELP_DISCOURSE_PATTERN.test(trimmed);
}

function collectProtectedSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];

  const collect = (pattern: RegExp, trimUrlTail = false): void => {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const start = match.index;
      let end = match.index + match[0].length;
      if (trimUrlTail) {
        const cleaned = match[0].replace(TRAILING_PUNCT_AFTER_URL, '');
        if (cleaned.length === 0) {
          continue;
        }
        end = start + cleaned.length;
      }
      if (end > start) {
        spans.push({ start, end });
      }
    }
  };

  collect(FENCED_CODE_BLOCK_PATTERN);
  collect(INLINE_CODE_PATTERN);
  collect(URL_PATTERN, true);

  if (spans.length <= 1) {
    return spans;
  }

  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TextSpan[] = [];
  for (const span of spans) {
    const prev = merged[merged.length - 1];
    if (prev === undefined || span.start > prev.end) {
      merged.push({ ...span });
    } else if (span.end > prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: span.end };
    }
  }
  return merged;
}

function findContainingSpan(utf16Index: number, spans: readonly TextSpan[]): TextSpan | undefined {
  for (const span of spans) {
    if (utf16Index >= span.start && utf16Index < span.end) {
      return span;
    }
    if (span.start > utf16Index) {
      break;
    }
  }
  return undefined;
}

function isProtectedBoundary(utf16SplitPos: number, spans: readonly TextSpan[]): boolean {
  for (const span of spans) {
    if (utf16SplitPos > span.start && utf16SplitPos < span.end) {
      return true;
    }
  }
  return false;
}

function looksLikeListMessage(trimmedText: string, spans: readonly TextSpan[]): boolean {
  const lines = trimmedText.split(/\r?\n/);
  if (lines.length < 2) {
    return false;
  }
  let listLines = 0;
  let offset = 0;
  for (const line of lines) {
    const insideCodeFence = findContainingSpan(offset, spans) !== undefined;
    if (!insideCodeFence && LIST_LINE_PATTERN.test(line)) {
      listLines += 1;
    }
    offset += line.length + 1;
  }
  return listLines >= 2;
}

function looksLikeWholeCodeBlock(trimmedText: string, spans: readonly TextSpan[]): boolean {
  if (spans.length === 0) {
    return false;
  }
  return spans.some(
    (span) =>
      span.start === 0 &&
      span.end === trimmedText.length &&
      (trimmedText.startsWith('```') || trimmedText.startsWith('~~~')),
  );
}

function isAsciiWordOrDigit(ch: string | undefined): boolean {
  return ch !== undefined && /^[A-Za-z0-9_]$/.test(ch);
}

function isWhitespace(ch: string | undefined): boolean {
  return ch !== undefined && /^\s+$/.test(ch);
}

function joinTextPieces(left: string, right: string): string {
  if (left.length === 0) {
    return right;
  }
  if (right.length === 0) {
    return left;
  }
  const lastChar = left[left.length - 1] ?? '';
  const firstChar = right[0] ?? '';
  const needsAsciiSpace = /[A-Za-z0-9.!?,;:)]$/.test(lastChar) && /^[A-Za-z0-9(]/.test(firstChar);
  return needsAsciiSpace ? `${left} ${right}` : `${left}${right}`;
}

function collectPairedQuoteSpans(
  text: string,
  graphemes: readonly GraphemeInfo[],
  protectedSpans: readonly TextSpan[],
): TextSpan[] {
  const quoteSpans: TextSpan[] = [];
  const stack: Array<{ closeChar: string; startUtf16: number }> = [];
  let asciiDoubleStart: number | null = null;

  for (const g of graphemes) {
    if (findContainingSpan(g.start, protectedSpans) !== undefined) {
      continue;
    }

    const ch = g.segment;
    if (ch === '"') {
      if (asciiDoubleStart === null) {
        asciiDoubleStart = g.start;
      } else {
        quoteSpans.push({ start: asciiDoubleStart, end: g.end });
        asciiDoubleStart = null;
      }
      continue;
    }

    const expectedClose = QUOTE_CLOSE_BY_OPEN.get(ch);
    if (expectedClose !== undefined) {
      stack.push({ closeChar: expectedClose, startUtf16: g.start });
      continue;
    }

    if (QUOTE_CLOSE_CHARS.has(ch)) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]?.closeChar === ch) {
          const open = stack[i]!;
          stack.splice(i, stack.length - i);
          if (g.end > open.startUtf16) {
            quoteSpans.push({ start: open.startUtf16, end: g.end });
          }
          break;
        }
      }
    }
  }

  // Filter out empty or single-line spans only if somehow invalid; keep sorted by start
  void text;
  quoteSpans.sort((a, b) => a.start - b.start || a.end - b.end);
  return quoteSpans;
}

function findOutermostContainingQuoteSpan(
  utf16Index: number,
  quoteSpans: readonly TextSpan[],
): TextSpan | undefined {
  let match: TextSpan | undefined;
  for (const span of quoteSpans) {
    if (utf16Index >= span.start && utf16Index < span.end) {
      if (match === undefined || span.end > match.end) {
        match = span;
      }
    }
  }
  return match;
}

function isSentenceEndAt(
  text: string,
  graphemes: readonly GraphemeInfo[],
  index: number,
  spans: readonly TextSpan[],
): boolean {
  const current = graphemes[index];
  if (current === undefined) {
    return false;
  }
  if (findContainingSpan(current.start, spans) !== undefined) {
    return false;
  }

  const ch = current.segment;
  if (!SENTENCE_END_PUNCT_SET.has(ch)) {
    return false;
  }

  if (ch === '.') {
    const prev = graphemes[index - 1]?.segment;
    const next = graphemes[index + 1]?.segment;
    // Do not split ellipsis ("...") or decimals/versions/identifiers ("3.14", "v1.2.3", "foo.ts").
    if (prev === '.' || next === '.') {
      return false;
    }
    if (isAsciiWordOrDigit(prev) && isAsciiWordOrDigit(next)) {
      return false;
    }
    if (isAsciiWordOrDigit(next)) {
      return false;
    }
    // Do not split ordered list markers such as "1.第一步" or "2. 第二步".
    if (prev !== undefined && /^[0-9]$/.test(prev)) {
      const lineStart = text.lastIndexOf('\n', current.start - 1) + 1;
      const beforeDot = text.slice(lineStart, current.start);
      if (/^\s*\d+$/.test(beforeDot)) {
        return false;
      }
    }
  }

  return true;
}

function findSentenceEndBoundaryGraphemeIndex(
  graphemes: readonly GraphemeInfo[],
  startIndex: number,
  spans: readonly TextSpan[],
): number {
  let endIndex = startIndex + 1;
  while (endIndex < graphemes.length) {
    const nextSeg = graphemes[endIndex]?.segment;
    if (nextSeg === undefined) {
      break;
    }
    if (findContainingSpan(graphemes[endIndex]!.start, spans) !== undefined) {
      break;
    }
    if (SENTENCE_END_PUNCT_SET.has(nextSeg) || CLOSING_PUNCT_SET.has(nextSeg)) {
      endIndex += 1;
      continue;
    }
    break;
  }
  return endIndex;
}

function splitLongPieceWithoutSentencePunct(
  piece: string,
  maxSegmentChars: number,
  minSegmentChars: number,
): string[] {
  const trimmed = piece.trim();
  if (trimmed.length === 0) {
    return [];
  }
  const graphemes = segmentGraphemes(trimmed);
  if (graphemes.length <= maxSegmentChars) {
    return [trimmed];
  }

  const spans = collectProtectedSpans(trimmed);
  const parts: string[] = [];
  let cursor = 0;

  while (cursor < graphemes.length) {
    const remaining = graphemes.length - cursor;
    if (remaining <= maxSegmentChars) {
      const tail = trimmed.slice(graphemes[cursor]!.start).trim();
      if (tail.length > 0) {
        parts.push(tail);
      }
      break;
    }

    const hardEnd = cursor + maxSegmentChars;
    const boundaryUtf16 = graphemes[hardEnd]?.start ?? trimmed.length;
    const blockingSpan = isProtectedBoundary(boundaryUtf16, spans)
      ? findContainingSpan(boundaryUtf16, spans)
      : undefined;

    if (blockingSpan !== undefined) {
      // Keep URLs / inline code / fenced code intact: split right before span if non-empty,
      // otherwise extend past the end of the protected span.
      const cursorUtf16 = graphemes[cursor]!.start;
      if (blockingSpan.start > cursorUtf16) {
        const beforeSpan = trimmed.slice(cursorUtf16, blockingSpan.start).trim();
        if (beforeSpan.length > 0) {
          parts.push(beforeSpan);
        }
        while (cursor < graphemes.length && graphemes[cursor]!.start < blockingSpan.start) {
          cursor += 1;
        }
        continue;
      }

      let afterSpanEnd = cursor;
      while (afterSpanEnd < graphemes.length && graphemes[afterSpanEnd]!.start < blockingSpan.end) {
        afterSpanEnd += 1;
      }
      const spanChunk = trimmed
        .slice(cursorUtf16, graphemes[afterSpanEnd]?.start ?? trimmed.length)
        .trim();
      if (spanChunk.length > 0) {
        parts.push(spanChunk);
      }
      cursor = afterSpanEnd;
      continue;
    }

    // Search backward within [cursor + minSegmentChars .. hardEnd] for a softer break.
    let softSplitEnd = -1;
    const searchStart = Math.min(hardEnd, cursor + Math.max(1, minSegmentChars));
    for (let i = hardEnd - 1; i >= searchStart; i -= 1) {
      const g = graphemes[i];
      const nextG = graphemes[i + 1];
      if (g === undefined || nextG === undefined) {
        continue;
      }
      if (isProtectedBoundary(nextG.start, spans)) {
        continue;
      }
      if (g.segment === '\n' || SOFT_BREAK_PUNCT_SET.has(g.segment) || isWhitespace(g.segment)) {
        softSplitEnd = i + 1;
        break;
      }
    }

    const splitEnd = softSplitEnd > cursor ? softSplitEnd : hardEnd;
    const chunk = trimmed
      .slice(graphemes[cursor]!.start, graphemes[splitEnd]?.start ?? trimmed.length)
      .trim();
    if (chunk.length > 0) {
      parts.push(chunk);
    }
    cursor = splitEnd;
    while (cursor < graphemes.length && isWhitespace(graphemes[cursor]?.segment)) {
      cursor += 1;
    }
  }

  return parts;
}

export interface SegmentReplyTextOptions {
  readonly enableSplit?: boolean;
  readonly minSplitChars?: number;
  readonly minSegmentChars?: number;
  readonly maxSegmentChars?: number;
}

/**
 * Splits a reply string into natural chat bubbles at sentence-end punctuation while
 * preserving the original Chinese punctuation style verbatim, keeping short text,
 * code blocks, lists, URLs, and multi-codepoint emoji intact, and falling back to
 * grapheme-safe length splitting for super-long unpunctuated text.
 */
export function segmentReplyText(rawText: string, options: SegmentReplyTextOptions = {}): string[] {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const enableSplit = options.enableSplit ?? DEFAULT_HUMANIZE_CONFIG.enableSplit;
  const minSplitChars = Math.max(0, options.minSplitChars ?? DEFAULT_HUMANIZE_CONFIG.minSplitChars);
  const minSegmentChars = Math.max(
    1,
    options.minSegmentChars ?? DEFAULT_HUMANIZE_CONFIG.minSegmentChars,
  );
  const maxSegmentChars = Math.max(
    minSegmentChars,
    options.maxSegmentChars ?? DEFAULT_HUMANIZE_CONFIG.maxSegmentChars,
  );

  const spans = collectProtectedSpans(trimmed);
  if (looksLikeWholeCodeBlock(trimmed, spans) || looksLikeListMessage(trimmed, spans)) {
    return [trimmed];
  }

  const graphemes = segmentGraphemes(trimmed);
  if (!enableSplit || (graphemes.length <= minSplitChars && graphemes.length <= maxSegmentChars)) {
    return [trimmed];
  }

  const quoteSpans = collectPairedQuoteSpans(trimmed, graphemes, spans);
  const rawPieces: string[] = [];
  let pieceStart = 0;

  let idx = 0;
  while (idx < graphemes.length) {
    const g = graphemes[idx]!;
    const currentSpan = findContainingSpan(g.start, spans);
    if (currentSpan !== undefined) {
      while (idx < graphemes.length && graphemes[idx]!.start < currentSpan.end) {
        idx += 1;
      }
      continue;
    }

    if (isSentenceEndAt(trimmed, graphemes, idx, spans)) {
      const splitEnd = findSentenceEndBoundaryGraphemeIndex(graphemes, idx, spans);
      const splitEndUtf16 = graphemes[splitEnd]?.start ?? trimmed.length;
      const activeQuote = findOutermostContainingQuoteSpan(g.start, quoteSpans);
      if (activeQuote !== undefined && splitEndUtf16 < activeQuote.end) {
        // Still inside a paired quote with more text before its closing delimiter -> do not split.
        idx += 1;
        continue;
      }
      const piece = trimmed.slice(graphemes[pieceStart]!.start, splitEndUtf16).trim();
      if (piece.length > 0) {
        rawPieces.push(piece);
      }
      pieceStart = splitEnd;
      while (pieceStart < graphemes.length && isWhitespace(graphemes[pieceStart]?.segment)) {
        pieceStart += 1;
      }
      idx = pieceStart;
      continue;
    }

    if (g.segment === '\n') {
      const currentPieceLen = idx - pieceStart;
      if (currentPieceLen >= minSegmentChars) {
        const piece = trimmed.slice(graphemes[pieceStart]!.start, g.start).trim();
        if (piece.length > 0) {
          rawPieces.push(piece);
        }
        pieceStart = idx + 1;
        while (pieceStart < graphemes.length && isWhitespace(graphemes[pieceStart]?.segment)) {
          pieceStart += 1;
        }
        idx = pieceStart;
        continue;
      }
    }

    idx += 1;
  }

  if (pieceStart < graphemes.length) {
    const tail = trimmed.slice(graphemes[pieceStart]!.start).trim();
    if (tail.length > 0) {
      rawPieces.push(tail);
    }
  }

  // Merge micro-fragments shorter than minSegmentChars with an adjacent segment
  // when doing so does not exceed maxSegmentChars (skip if minSegmentChars <= 1).
  const mergedPieces: string[] = [];
  for (let i = 0; i < rawPieces.length; i += 1) {
    const piece = rawPieces[i]!;
    const pieceLen = countGraphemes(piece);
    const prev = mergedPieces[mergedPieces.length - 1];

    if (
      pieceLen < minSegmentChars &&
      prev !== undefined &&
      countGraphemes(prev) + pieceLen <= maxSegmentChars
    ) {
      mergedPieces[mergedPieces.length - 1] = joinTextPieces(prev, piece);
      continue;
    }

    if (pieceLen < minSegmentChars && mergedPieces.length === 0 && i + 1 < rawPieces.length) {
      const next = rawPieces[i + 1]!;
      if (pieceLen + countGraphemes(next) <= maxSegmentChars) {
        rawPieces[i + 1] = joinTextPieces(piece, next);
        continue;
      }
    }

    mergedPieces.push(piece);
  }

  const finalPieces: string[] = [];
  for (const piece of mergedPieces) {
    if (countGraphemes(piece) > maxSegmentChars) {
      finalPieces.push(
        ...splitLongPieceWithoutSentencePunct(piece, maxSegmentChars, minSegmentChars),
      );
    } else {
      finalPieces.push(piece);
    }
  }

  return finalPieces.length > 0 ? finalPieces : [trimmed];
}

export interface TypingDelayInput {
  readonly index: number;
  readonly text?: string;
  readonly segments?: readonly Segment[];
  readonly isMediaOnly?: boolean;
  readonly skipTypingDelay?: boolean;
}

export type TypingDelayConfig = Pick<
  HumanizeConfig,
  | 'firstDelayBaseMs'
  | 'firstDelayPerCharMs'
  | 'firstDelayMaxMs'
  | 'nextDelayBaseMs'
  | 'nextDelayPerCharMs'
  | 'nextDelayMaxMs'
  | 'mediaDelayMs'
> & {
  readonly skipDelayForHelpReplies?: boolean;
  readonly helpReplyMinChars?: number;
};

export function isMediaOnlyContent(input: {
  text?: string;
  segments?: readonly Segment[];
  isMediaOnly?: boolean;
}): boolean {
  if (input.isMediaOnly === true) {
    return true;
  }

  if (input.segments !== undefined && input.segments.length > 0) {
    let hasMedia = false;
    let hasNonEmptyText = false;
    for (const seg of input.segments) {
      if (seg.type === 'image' || seg.type === 'sticker' || seg.type === 'face') {
        hasMedia = true;
      } else if (seg.type === 'text') {
        const trimmed = seg.text.trim();
        if (trimmed.length > 0 && !MEDIA_ONLY_PLACEHOLDER_PATTERN.test(trimmed)) {
          hasNonEmptyText = true;
        }
      }
    }
    if (hasMedia && !hasNonEmptyText) {
      return true;
    }
  }

  if (input.text !== undefined) {
    const trimmed = input.text.trim();
    if (trimmed.length > 0 && MEDIA_ONLY_PLACEHOLDER_PATTERN.test(trimmed)) {
      return true;
    }
  }

  return false;
}

/**
 * Calculates natural typing delay in milliseconds:
 * - Pure sticker/image/face messages use a fixed `mediaDelayMs` (~1s).
 * - First bubble uses a shorter delay window (`firstDelay*`).
 * - Subsequent bubbles scale linearly with character count up to `nextDelayMaxMs`.
 */
export function computeTypingDelayMs(
  input: TypingDelayInput,
  config: TypingDelayConfig = DEFAULT_HUMANIZE_CONFIG,
): number {
  if (isMediaOnlyContent(input)) {
    return Math.max(0, Math.round(config.mediaDelayMs));
  }

  const text = input.text ?? '';
  if (input.skipTypingDelay === true) {
    return 0;
  }
  if (
    (config.skipDelayForHelpReplies ?? DEFAULT_HUMANIZE_CONFIG.skipDelayForHelpReplies) &&
    isAiHelpReplyText(text, config.helpReplyMinChars ?? DEFAULT_HUMANIZE_CONFIG.helpReplyMinChars)
  ) {
    return 0;
  }

  const charCount = countGraphemes(text.trim());
  if (charCount === 0) {
    return 0;
  }

  if (input.index <= 0) {
    const raw = config.firstDelayBaseMs + charCount * config.firstDelayPerCharMs;
    return Math.max(0, Math.min(config.firstDelayMaxMs, Math.round(raw)));
  }

  const raw = config.nextDelayBaseMs + charCount * config.nextDelayPerCharMs;
  return Math.max(0, Math.min(config.nextDelayMaxMs, Math.round(raw)));
}

export function normalizeTextForSimilarity(text: string): string {
  const collapsed = text.trim().toLowerCase();
  if (collapsed.length === 0) {
    return '';
  }
  const stripped = collapsed.replace(/[\s\p{P}]+/gu, '');
  return stripped.length > 0 ? stripped : collapsed.replace(/\s+/g, '');
}

export function extractCharNgrams(normalizedText: string, n: number): Map<string, number> {
  const counts = new Map<string, number>();
  if (normalizedText.length === 0) {
    return counts;
  }
  const chars = Array.from(normalizedText);
  const gramSize = Math.max(1, Math.min(n, chars.length));
  for (let i = 0; i <= chars.length - gramSize; i += 1) {
    const gram = chars.slice(i, i + gramSize).join('');
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/**
 * Computes normalized character n-gram Sørensen-Dice multiset overlap in [0, 1].
 */
export function computeTextSimilarity(a: string, b: string, ngramSize = 2): number {
  const normA = normalizeTextForSimilarity(a);
  const normB = normalizeTextForSimilarity(b);
  if (normA.length === 0 || normB.length === 0) {
    return 0;
  }
  if (normA === normB) {
    return 1;
  }

  const effectiveN = Math.max(1, ngramSize);
  const gramsA = extractCharNgrams(normA, effectiveN);
  const gramsB = extractCharNgrams(normB, effectiveN);

  let totalA = 0;
  for (const count of gramsA.values()) {
    totalA += count;
  }
  let totalB = 0;
  for (const count of gramsB.values()) {
    totalB += count;
  }
  if (totalA === 0 || totalB === 0) {
    return 0;
  }

  let overlap = 0;
  for (const [gram, countA] of gramsA.entries()) {
    const countB = gramsB.get(gram);
    if (countB !== undefined) {
      overlap += Math.min(countA, countB);
    }
  }

  return (2 * overlap) / (totalA + totalB);
}

export interface DuplicateMatch {
  readonly text: string;
  readonly matchedText: string;
  readonly similarity: number;
}

export interface RecentBotMessageEntry {
  readonly platform?: Platform;
  readonly groupId?: string;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly atUserId?: string;
}

export interface CollectRecentBotEntriesOptions {
  readonly platform?: Platform;
  readonly groupId?: string;
}

export function computeDedupTargetKey(entry: {
  readonly replyToMessageId?: string;
  readonly atUserId?: string;
}): string {
  const replyId = entry.replyToMessageId?.trim();
  if (replyId !== undefined && replyId.length > 0) {
    return `reply:${replyId}`;
  }
  const atId = entry.atUserId?.trim();
  if (atId !== undefined && atId.length > 0) {
    return `at:${atId}`;
  }
  return 'ambient';
}

export function collectRecentBotEntries(
  contextMessages: readonly ChatMessage[],
  limit: number = DEFAULT_HUMANIZE_CONFIG.dedupRecentCount,
  scope: CollectRecentBotEntriesOptions = {},
): RecentBotMessageEntry[] {
  if (limit <= 0 || contextMessages.length === 0) {
    return [];
  }
  const collected: RecentBotMessageEntry[] = [];
  for (let i = contextMessages.length - 1; i >= 0 && collected.length < limit; i -= 1) {
    const msg = contextMessages[i];
    if (msg === undefined || !msg.isSelf || msg.recalled === true) {
      continue;
    }
    if (scope.platform !== undefined && msg.platform !== scope.platform) {
      continue;
    }
    if (scope.groupId !== undefined && msg.groupId !== scope.groupId) {
      continue;
    }
    const text = msg.segments
      .filter((seg) => seg.type === 'text')
      .map((seg) => seg.text)
      .join(' ')
      .trim();
    if (text.length === 0) {
      continue;
    }
    const replyToMessageId = resolveReplyTargetMessageId(msg);
    const atSegment = msg.segments.find(
      (seg): seg is Extract<Segment, { type: 'at' }> => seg.type === 'at' && seg.userId !== 'all',
    );
    collected.push({
      platform: msg.platform,
      groupId: msg.groupId,
      text,
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(atSegment !== undefined ? { atUserId: atSegment.userId } : {}),
    });
  }
  return collected;
}

export function collectRecentBotTexts(
  contextMessages: readonly ChatMessage[],
  limit: number = DEFAULT_HUMANIZE_CONFIG.dedupRecentCount,
  scope: CollectRecentBotEntriesOptions = {},
): string[] {
  return collectRecentBotEntries(contextMessages, limit, scope).map((entry) => entry.text);
}

export interface FindSimilarMessageOptions {
  readonly ngramSize?: number;
  readonly threshold?: number;
  readonly targetPlatform?: Platform;
  readonly targetGroupId?: string;
  readonly targetReplyToMessageId?: string;
  readonly targetAtUserId?: string;
}

export function findSimilarMessage(
  candidateText: string,
  recentEntries: readonly (string | RecentBotMessageEntry)[],
  options: FindSimilarMessageOptions = {},
): DuplicateMatch | null {
  const ngramSize = options.ngramSize ?? DEFAULT_HUMANIZE_CONFIG.dedupNgramSize;
  const threshold = options.threshold ?? DEFAULT_HUMANIZE_CONFIG.dedupSimilarityThreshold;
  const trimmed = candidateText.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const candidateTargetKey =
    options.targetReplyToMessageId !== undefined || options.targetAtUserId !== undefined
      ? computeDedupTargetKey({
          ...(options.targetReplyToMessageId !== undefined
            ? { replyToMessageId: options.targetReplyToMessageId }
            : {}),
          ...(options.targetAtUserId !== undefined ? { atUserId: options.targetAtUserId } : {}),
        })
      : undefined;

  let bestMatch: DuplicateMatch | null = null;
  for (const rawEntry of recentEntries) {
    const entry: RecentBotMessageEntry =
      typeof rawEntry === 'string' ? { text: rawEntry } : rawEntry;

    if (
      options.targetPlatform !== undefined &&
      entry.platform !== undefined &&
      entry.platform !== options.targetPlatform
    ) {
      continue;
    }
    if (
      options.targetGroupId !== undefined &&
      entry.groupId !== undefined &&
      entry.groupId !== options.targetGroupId
    ) {
      continue;
    }
    if (candidateTargetKey !== undefined) {
      const entryTargetKey = computeDedupTargetKey(entry);
      if (candidateTargetKey !== entryTargetKey) {
        continue;
      }
    }

    const similarity = computeTextSimilarity(trimmed, entry.text, ngramSize);
    if (similarity >= threshold && (bestMatch === null || similarity > bestMatch.similarity)) {
      bestMatch = {
        text: trimmed,
        matchedText: entry.text,
        similarity,
      };
    }
  }
  return bestMatch;
}

export type AddressingPolicyConfig = Pick<
  HumanizeConfig,
  | 'replyProbabilityWhenMentioned'
  | 'replyProbabilityWhenOlder'
  | 'replyProbabilityAmbient'
  | 'atProbabilityWhenMentioned'
  | 'atProbabilityWhenOlder'
  | 'atProbabilityAmbient'
  | 'olderMessageGap'
>;

export interface ApplyAddressingPolicyOptions {
  readonly items: readonly PlannedReplyItem[];
  readonly platform?: Platform;
  readonly triggerSenderUserId?: string;
  readonly knownBotIds?: ReadonlySet<string> | readonly string[];
  readonly contextMessages?: readonly ChatMessage[];
  readonly triggerMessage?: ChatMessage;
  readonly isDirectMention?: boolean;
  readonly allowedAtUserIds?: ReadonlySet<string> | readonly string[];
  readonly groupMemberIds?: ReadonlySet<string> | readonly string[];
  readonly config?: AddressingPolicyConfig;
  readonly random?: HumanizeRandomSource;
}

function isTargetOlderMessage(
  targetMessageId: string | undefined,
  contextMessages: readonly ChatMessage[],
  olderMessageGap: number,
): boolean {
  if (targetMessageId === undefined || contextMessages.length === 0) {
    return false;
  }
  const idx = contextMessages.findIndex((msg) => msg.messageId === targetMessageId);
  if (idx === -1) {
    return false;
  }
  const messagesAfterTarget = contextMessages.length - 1 - idx;
  return messagesAfterTarget >= olderMessageGap;
}

function rollProbability(probability: number, random: HumanizeRandomSource): boolean {
  if (probability <= 0) {
    return false;
  }
  if (probability >= 1) {
    return true;
  }
  return random() < probability;
}

/**
 * Applies human-like reply/quote and @ policy:
 * - Only attaches quote or @ when replying to an older message or directly mentioned.
 * - Enforces single-anchor limit: at most 1 structural reply and 1 structural @ in the entire
 *   batch, strictly on the anchor segment (index 0).
 * - Enforces default-deny @ permission: both `allowedAtUserIds` and `groupMemberIds` must be
 *   provided and contain the userId; otherwise structural @ is withheld.
 */
export function applyReplyAndAtPolicy(options: ApplyAddressingPolicyOptions): PlannedReplyItem[] {
  if (options.items.length === 0) {
    return [];
  }

  const cfg = options.config ?? DEFAULT_HUMANIZE_CONFIG;
  const random = options.random ?? Math.random;
  const contextMessages = options.contextMessages ?? [];
  const isDirectMention = options.isDirectMention ?? false;
  const effectivePlatform = options.platform ?? options.triggerMessage?.platform;
  const effectiveTriggerSender = (
    options.triggerSenderUserId ?? options.triggerMessage?.sender.userId
  )?.trim();
  const knownOtherBotIds =
    effectivePlatform === 'qqbot'
      ? collectKnownOtherBotIds({
          contextMessages,
          platform: 'qqbot',
          ...(options.triggerMessage?.groupId !== undefined
            ? { groupId: options.triggerMessage.groupId }
            : {}),
          selfUserId: '',
          ...(options.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
        })
      : new Set<string>();
  const isQqbotNonTriggerKnownBot = (uid: string | undefined): boolean => {
    if (effectivePlatform !== 'qqbot' || uid === undefined || uid.length === 0) {
      return false;
    }
    return (
      knownOtherBotIds.has(uid) &&
      (effectiveTriggerSender === undefined ||
        effectiveTriggerSender.length === 0 ||
        uid !== effectiveTriggerSender)
    );
  };

  const allowedAtSet =
    options.allowedAtUserIds !== undefined && options.groupMemberIds !== undefined
      ? (() => {
          const members = new Set<string>(options.groupMemberIds);
          const allowed = new Set<string>();
          for (const id of options.allowedAtUserIds) {
            if (isValidAtUserId(id) && id !== 'all' && members.has(id)) {
              allowed.add(id);
            }
          }
          return allowed;
        })()
      : new Set<string>();

  const messageById = new Map<string, ChatMessage>();
  for (const msg of contextMessages) {
    messageById.set(msg.messageId, msg);
  }

  return options.items.map((item, index) => {
    const isInteraction = item.interaction === true;
    if (index > 0) {
      // Strictly strip any non-anchor quote/@ on ordinary items so a burst has at most 1 anchor quote and 1 anchor @.
      // Preserve interaction flag (and raw atUserId if present), and preserve qqbot non-trigger bot targets
      // so validation explicitly rejects omitted/false interaction instead of silently stripping @.
      const nonAnchorAt = item.atUserId?.trim();
      const preserveNonAnchorBotTarget = !isInteraction && isQqbotNonTriggerKnownBot(nonAnchorAt);
      return isInteraction
        ? {
            text: item.text,
            interaction: true,
            ...(item.atUserId !== undefined ? { atUserId: item.atUserId } : {}),
          }
        : preserveNonAnchorBotTarget
          ? {
              text: item.text,
              atUserId: item.atUserId!,
            }
          : { text: item.text };
    }

    const rawExplicitAt = item.atUserId?.trim();
    const explicitAtId =
      rawExplicitAt !== undefined && rawExplicitAt.length > 0 ? rawExplicitAt : undefined;
    const explicitAtOtherThanTrigger =
      explicitAtId !== undefined &&
      options.triggerMessage !== undefined &&
      explicitAtId !== options.triggerMessage.sender.userId;

    const candidateReplyId =
      item.replyToMessageId ??
      (!isInteraction &&
      !explicitAtOtherThanTrigger &&
      (isDirectMention || options.triggerMessage !== undefined)
        ? options.triggerMessage?.messageId
        : undefined);
    const alreadyResolvedReply =
      candidateReplyId !== undefined && candidateReplyId === item.replyToMessageId
        ? getResolvedReplyTarget(item)
        : undefined;

    const targetIsOlder = isTargetOlderMessage(
      candidateReplyId,
      contextMessages,
      cfg.olderMessageGap,
    );

    const replyEligible = isDirectMention || targetIsOlder;
    const replyProb = targetIsOlder
      ? cfg.replyProbabilityWhenOlder
      : isDirectMention
        ? cfg.replyProbabilityWhenMentioned
        : cfg.replyProbabilityAmbient;

    const targetAuthorId =
      candidateReplyId !== undefined ? messageById.get(candidateReplyId)?.sender.userId : undefined;
    const fallbackAtId =
      item.replyToMessageId !== undefined
        ? (targetAuthorId ?? options.triggerMessage?.sender.userId)
        : (options.triggerMessage?.sender.userId ?? targetAuthorId);

    const atProb = targetIsOlder
      ? cfg.atProbabilityWhenOlder
      : isDirectMention
        ? cfg.atProbabilityWhenMentioned
        : cfg.atProbabilityAmbient;

    let finalReplyId: string | undefined;
    let finalAtId: string | undefined;

    if (candidateReplyId !== undefined && (replyEligible || replyProb > 0)) {
      if (rollProbability(replyProb, random)) {
        finalReplyId = candidateReplyId;
      }
    }

    if (explicitAtId !== undefined) {
      if (explicitAtId !== 'all' && allowedAtSet.has(explicitAtId)) {
        finalAtId = explicitAtId;
      } else if (isInteraction || isQqbotNonTriggerKnownBot(explicitAtId)) {
        finalAtId = explicitAtId;
      }
    } else if (
      !isInteraction &&
      fallbackAtId !== undefined &&
      fallbackAtId !== 'all' &&
      !isQqbotNonTriggerKnownBot(fallbackAtId) &&
      allowedAtSet.has(fallbackAtId) &&
      (replyEligible || atProb > 0)
    ) {
      if (rollProbability(atProb, random)) {
        finalAtId = fallbackAtId;
      }
    }

    const resultItem: PlannedReplyItem = {
      text: item.text,
      ...(finalReplyId !== undefined ? { replyToMessageId: finalReplyId } : {}),
      ...(finalAtId !== undefined ? { atUserId: finalAtId } : {}),
      ...(isInteraction ? { interaction: true } : {}),
    };
    if (finalReplyId !== undefined && alreadyResolvedReply !== undefined) {
      markResolvedReplyTarget(resultItem, alreadyResolvedReply);
    }
    return resultItem;
  });
}

export type HumanizeValidationContext = Omit<
  ReplyValidationContext,
  'maxMessages' | 'maxMessageChars'
>;

export interface HumanizeRepliesOptions {
  readonly items: readonly PlannedReplyItem[];
  readonly config?: HumanizeConfig;
  readonly maxMessages?: number;
  readonly maxMessageChars?: number;
  readonly contextMessages?: readonly ChatMessage[];
  readonly recentBotTexts?: readonly (string | RecentBotMessageEntry)[];
  readonly triggerMessage?: ChatMessage;
  readonly isDirectMention?: boolean;
  readonly random?: HumanizeRandomSource;
  readonly stripInvalidAtUserId?: boolean;
  readonly validationContext?: HumanizeValidationContext;
}

export interface HumanizeResult {
  readonly segments: readonly PlannedSendSegment[];
  readonly plannedItems: readonly ValidatedReplyItem[];
  readonly droppedDuplicates: readonly DuplicateMatch[];
  readonly totalDelayMs: number;
  readonly policyRejected: boolean;
  readonly policyViolations: readonly ReplyPolicyViolation[];
  readonly strippedAtNotices?: readonly string[];
}

const RECOVERABLE_POST_AT_VIOLATIONS = new Set<string>([
  'at_self_forbidden',
  'at_user_not_in_group',
  'at_user_not_allowed',
  'multiple_at_forbidden',
  'non_anchor_at_forbidden',
]);

interface SegmentedUnit {
  readonly sourceIndex: number;
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly resolvedReplyId?: RealMessageId;
  readonly atUserId?: string;
  readonly interaction?: boolean;
}

function coalesceSegmentedUnits(
  units: SegmentedUnit[],
  maxMessages: number,
  maxChars: number,
): SegmentedUnit[] {
  if (units.length <= maxMessages) {
    return units;
  }

  const working = [...units];
  while (working.length > maxMessages) {
    let bestMergeIndex = -1;
    let bestCombinedLen = Number.POSITIVE_INFINITY;

    for (let i = 0; i < working.length - 1; i += 1) {
      const curr = working[i]!;
      const next = working[i + 1]!;
      // Only coalesce adjacent pieces that originated from the same reply item and carry no conflicting targets.
      if (
        curr.sourceIndex !== next.sourceIndex ||
        next.replyToMessageId !== undefined ||
        next.atUserId !== undefined
      ) {
        continue;
      }
      const mergedText = joinTextPieces(curr.text, next.text);
      const combinedLen = Array.from(mergedText).length;
      if (combinedLen <= maxChars && combinedLen < bestCombinedLen) {
        bestCombinedLen = combinedLen;
        bestMergeIndex = i;
      }
    }

    if (bestMergeIndex === -1) {
      break;
    }

    const left = working[bestMergeIndex]!;
    const right = working[bestMergeIndex + 1]!;
    working.splice(bestMergeIndex, 2, {
      sourceIndex: left.sourceIndex,
      text: joinTextPieces(left.text, right.text),
      ...(left.replyToMessageId !== undefined ? { replyToMessageId: left.replyToMessageId } : {}),
      ...(left.resolvedReplyId !== undefined ? { resolvedReplyId: left.resolvedReplyId } : {}),
      ...(left.atUserId !== undefined ? { atUserId: left.atUserId } : {}),
      ...(left.interaction === true ? { interaction: true } : {}),
    });
  }

  return working;
}

function resolveInitialReplyReferences(
  items: readonly PlannedReplyItem[],
  contextMessages: readonly ChatMessage[],
  shortIdToMessageId: ReadonlyMap<string, string> | undefined,
  targetPlatform?: Platform,
  targetGroupId?: string,
): Array<{ item: PlannedReplyItem; resolvedId?: RealMessageId }> {
  const activeContextIds = new Set<string>();
  const renderedIds =
    shortIdToMessageId !== undefined ? new Set<string>(shortIdToMessageId.values()) : null;

  for (const msg of contextMessages) {
    if (msg.recalled === true) {
      continue;
    }
    if (targetPlatform !== undefined && msg.platform !== targetPlatform) {
      continue;
    }
    if (targetGroupId !== undefined && msg.groupId !== targetGroupId) {
      continue;
    }
    if (renderedIds !== null && !renderedIds.has(msg.messageId)) {
      continue;
    }
    activeContextIds.add(msg.messageId);
  }

  return items.map((item) => {
    const alreadyResolved = getResolvedReplyTarget(item);
    if (alreadyResolved !== undefined) {
      return { item, resolvedId: alreadyResolved };
    }
    const rawReply = item.replyToMessageId?.trim();
    if (rawReply !== undefined && rawReply.startsWith('#')) {
      const shortKey = rawReply.slice(1).trim();
      const mapped = /^\d+$/.test(shortKey) ? shortIdToMessageId?.get(shortKey) : undefined;
      if (mapped !== undefined && activeContextIds.has(mapped)) {
        const cloned: PlannedReplyItem = {
          ...item,
          replyToMessageId: mapped,
        };
        markResolvedReplyTarget(cloned, mapped);
        return { item: cloned, resolvedId: mapped as RealMessageId };
      }
    }
    return { item };
  });
}

/**
 * Full M1-4 humanization pipeline turning `Responder` output into timed `PlannedSendSegment[]`:
 * 1) Single-pass resolution of `#n` short IDs into branded real message IDs (never double-mapped)
 * 2) Sentence segmentation (preserving Chinese punctuation style, paired quotes, code/lists/URLs/emoji)
 * 3) Coalescing over-segmented pieces from the same item with post-join length rechecking
 * 4) Scope- and target-aware similarity deduplication against recent bot messages and same-turn bubbles
 * 5) Probabilistic anchor-only quote & @ selection (default-deny unless allowedAt + groupMemberIds supplied)
 * 6) Mandatory post-segmentation count/length/permission/content-policy validation (never skipped)
 * 7) Typing delay calculation per bubble
 */
export function humanizeReplies(options: HumanizeRepliesOptions): HumanizeResult {
  const cfg = options.config ?? DEFAULT_HUMANIZE_CONFIG;
  const legacyLimits = options.validationContext as Partial<ReplyValidationContext> | undefined;

  const maxMessages = Math.max(
    1,
    Math.min(
      options.maxMessages ?? DEFAULT_BEHAVIOR_CONFIG.maxReplyMessages,
      legacyLimits?.maxMessages ?? Number.POSITIVE_INFINITY,
    ),
  );
  const maxMessageChars = Math.max(
    1,
    Math.min(
      options.maxMessageChars ?? DEFAULT_BEHAVIOR_CONFIG.maxReplyChars,
      legacyLimits?.maxMessageChars ?? Number.POSITIVE_INFINITY,
    ),
  );
  const contextMessages =
    options.contextMessages ?? options.validationContext?.contextMessages ?? [];
  const targetPlatform = options.validationContext?.platform ?? options.triggerMessage?.platform;
  const targetGroupId = options.validationContext?.groupId ?? options.triggerMessage?.groupId;

  if (options.items.length === 0) {
    return {
      segments: [],
      plannedItems: [],
      droppedDuplicates: [],
      totalDelayMs: 0,
      policyRejected: false,
      policyViolations: [],
    };
  }

  // 1) Resolve short #n references at most once before segmentation/policy.
  const preparedItems = resolveInitialReplyReferences(
    options.items,
    contextMessages,
    options.validationContext?.shortIdToMessageId,
    targetPlatform,
    targetGroupId,
  );

  // 2) Segment each reply item; preserve quote/@ only on the first split piece of that item.
  // Explicit @ items must not be broken at sentence punctuation (only length-capped if overlong);
  // interaction commands are kept intact as a single unit so validation enforces length/target atomically.
  const segmentedUnits: SegmentedUnit[] = [];
  const effectiveMaxSegChars = Math.min(cfg.maxSegmentChars, maxMessageChars);
  preparedItems.forEach(({ item, resolvedId }, sourceIndex) => {
    const hasExplicitAt = item.atUserId !== undefined && item.atUserId.trim().length > 0;
    const pieces =
      item.interaction === true
        ? [item.text]
        : hasExplicitAt
          ? splitLongPieceWithoutSentencePunct(item.text, effectiveMaxSegChars, cfg.minSegmentChars)
          : segmentReplyText(item.text, {
              enableSplit: cfg.enableSplit,
              minSplitChars: cfg.minSplitChars,
              minSegmentChars: cfg.minSegmentChars,
              maxSegmentChars: effectiveMaxSegChars,
            });

    pieces.forEach((piece, pieceIdx) => {
      segmentedUnits.push({
        sourceIndex,
        text: piece,
        ...(pieceIdx === 0 && item.replyToMessageId !== undefined
          ? { replyToMessageId: item.replyToMessageId }
          : {}),
        ...(pieceIdx === 0 && resolvedId !== undefined ? { resolvedReplyId: resolvedId } : {}),
        ...(pieceIdx === 0 && item.atUserId !== undefined ? { atUserId: item.atUserId } : {}),
        ...(pieceIdx === 0 && item.interaction === true ? { interaction: true } : {}),
      });
    });
  });

  // 3) Coalesce excess pieces from the same item when merged text fits within caps.
  const boundedUnits = coalesceSegmentedUnits(segmentedUnits, maxMessages, maxMessageChars);

  // 4) Deduplicate against same-group/same-target recent bot messages & earlier bubbles in this turn.
  const recentEntries: RecentBotMessageEntry[] =
    options.recentBotTexts !== undefined
      ? options.recentBotTexts.map((entry) =>
          typeof entry === 'string'
            ? {
                ...(targetPlatform !== undefined ? { platform: targetPlatform } : {}),
                ...(targetGroupId !== undefined ? { groupId: targetGroupId } : {}),
                text: entry,
              }
            : entry,
        )
      : collectRecentBotEntries(contextMessages, cfg.dedupRecentCount, {
          ...(targetPlatform !== undefined ? { platform: targetPlatform } : {}),
          ...(targetGroupId !== undefined ? { groupId: targetGroupId } : {}),
        });

  const seenInTurn: string[] = [];
  const droppedDuplicates: DuplicateMatch[] = [];
  const uniqueItems: PlannedReplyItem[] = [];
  const pendingMetaBySource = new Map<
    number,
    { replyToMessageId?: string; resolvedReplyId?: RealMessageId }
  >();

  for (const unit of boundedUnits) {
    const inheritedMeta = pendingMetaBySource.get(unit.sourceIndex);
    const effectiveReplyTo = unit.replyToMessageId ?? inheritedMeta?.replyToMessageId;
    const effectiveResolvedReply = unit.resolvedReplyId ?? inheritedMeta?.resolvedReplyId;
    const effectiveAtUser = unit.atUserId;

    const skipHistoryDedup =
      (options.isDirectMention === true || unit.interaction === true) &&
      effectiveAtUser !== undefined &&
      effectiveAtUser.trim().length > 0;

    const historyDup = skipHistoryDedup
      ? null
      : findSimilarMessage(unit.text, recentEntries, {
          ngramSize: cfg.dedupNgramSize,
          threshold: cfg.dedupSimilarityThreshold,
          ...(targetPlatform !== undefined ? { targetPlatform } : {}),
          ...(targetGroupId !== undefined ? { targetGroupId } : {}),
          targetReplyToMessageId: effectiveReplyTo ?? '',
          targetAtUserId: effectiveAtUser ?? '',
        });
    const inTurnDup =
      historyDup ??
      findSimilarMessage(unit.text, seenInTurn, {
        ngramSize: cfg.dedupNgramSize,
        threshold: cfg.dedupSimilarityThreshold,
      });

    if (inTurnDup !== null) {
      droppedDuplicates.push(inTurnDup);
      if (effectiveReplyTo !== undefined || effectiveResolvedReply !== undefined) {
        pendingMetaBySource.set(unit.sourceIndex, {
          ...(effectiveReplyTo !== undefined ? { replyToMessageId: effectiveReplyTo } : {}),
          ...(effectiveResolvedReply !== undefined
            ? { resolvedReplyId: effectiveResolvedReply }
            : {}),
        });
      }
      continue;
    }

    pendingMetaBySource.delete(unit.sourceIndex);
    seenInTurn.push(unit.text);
    const nextItem: PlannedReplyItem = {
      text: unit.text,
      ...(effectiveReplyTo !== undefined ? { replyToMessageId: effectiveReplyTo } : {}),
      ...(effectiveAtUser !== undefined ? { atUserId: effectiveAtUser } : {}),
      ...(unit.interaction === true ? { interaction: true } : {}),
    };
    if (effectiveResolvedReply !== undefined) {
      markResolvedReplyTarget(nextItem, effectiveResolvedReply);
    }
    uniqueItems.push(nextItem);
  }

  if (uniqueItems.length === 0) {
    return {
      segments: [],
      plannedItems: [],
      droppedDuplicates,
      totalDelayMs: 0,
      policyRejected: false,
      policyViolations: [],
    };
  }

  const effectiveTriggerSenderId =
    options.validationContext?.triggerSenderUserId ?? options.triggerMessage?.sender.userId;
  const effectiveKnownBotIds = options.validationContext?.knownBotIds;

  // 5) Apply probabilistic anchor-only quote & @ policy.
  const addressedItems = applyReplyAndAtPolicy({
    items: uniqueItems,
    ...(targetPlatform !== undefined ? { platform: targetPlatform } : {}),
    ...(effectiveTriggerSenderId !== undefined
      ? { triggerSenderUserId: effectiveTriggerSenderId }
      : {}),
    ...(effectiveKnownBotIds !== undefined ? { knownBotIds: effectiveKnownBotIds } : {}),
    contextMessages,
    ...(options.triggerMessage !== undefined ? { triggerMessage: options.triggerMessage } : {}),
    ...(options.isDirectMention !== undefined ? { isDirectMention: options.isDirectMention } : {}),
    ...(options.validationContext?.allowedAtUserIds !== undefined
      ? { allowedAtUserIds: options.validationContext.allowedAtUserIds }
      : {}),
    ...(options.validationContext?.groupMemberIds !== undefined
      ? { groupMemberIds: options.validationContext.groupMemberIds }
      : {}),
    config: cfg,
    ...(options.random !== undefined ? { random: options.random } : {}),
  });

  // 6) Mandatory post-segmentation validation (NEVER skipped; shortIdToMessageId intentionally omitted
  // so already-resolved real message IDs are never mapped a second time).
  const validationContext: ReplyValidationContext =
    options.validationContext !== undefined
      ? {
          platform: options.validationContext.platform,
          groupId: options.validationContext.groupId,
          selfUserId: options.validationContext.selfUserId,
          ...(effectiveTriggerSenderId !== undefined
            ? { triggerSenderUserId: effectiveTriggerSenderId }
            : {}),
          ...(effectiveKnownBotIds !== undefined ? { knownBotIds: effectiveKnownBotIds } : {}),
          contextMessages,
          ...(options.validationContext.allowedAtUserIds !== undefined
            ? { allowedAtUserIds: options.validationContext.allowedAtUserIds }
            : {}),
          ...(options.validationContext.groupMemberIds !== undefined
            ? { groupMemberIds: options.validationContext.groupMemberIds }
            : {}),
          ...(options.validationContext.allowedReplyMessageIds !== undefined
            ? { allowedReplyMessageIds: options.validationContext.allowedReplyMessageIds }
            : {}),
          ...(options.validationContext.forbiddenPromptFragments !== undefined
            ? { forbiddenPromptFragments: options.validationContext.forbiddenPromptFragments }
            : {}),
          maxMessages,
          maxMessageChars,
        }
      : {
          platform: targetPlatform ?? 'sim',
          groupId: targetGroupId ?? '',
          selfUserId: '',
          ...(effectiveTriggerSenderId !== undefined
            ? { triggerSenderUserId: effectiveTriggerSenderId }
            : {}),
          ...(effectiveKnownBotIds !== undefined ? { knownBotIds: effectiveKnownBotIds } : {}),
          contextMessages,
          maxMessages,
          maxMessageChars,
        };

  let validation = validateReplyMessages(addressedItems, validationContext);
  let strippedAtNotices: string[] | undefined;
  let workingItems: PlannedReplyItem[] = addressedItems;
  const collectedNotices: string[] = [];
  for (let pass = 0; pass < workingItems.length; pass += 1) {
    if (
      validation.ok ||
      options.stripInvalidAtUserId !== true ||
      validation.violations.length === 0 ||
      !validation.violations.every((v) => RECOVERABLE_POST_AT_VIOLATIONS.has(v.kind))
    ) {
      break;
    }
    const offendingIndices = new Set<number>();
    for (const v of validation.violations) {
      if (v.messageIndex !== undefined) {
        offendingIndices.add(v.messageIndex);
      }
    }
    if (
      offendingIndices.size === 0 ||
      [...offendingIndices].some((idx) => workingItems[idx]?.interaction === true)
    ) {
      break;
    }
    workingItems = workingItems.map((item, idx) => {
      if (!offendingIndices.has(idx)) {
        return item;
      }
      const copy: PlannedReplyItem = {
        text: item.text,
        ...(item.replyToMessageId !== undefined ? { replyToMessageId: item.replyToMessageId } : {}),
      };
      const resolvedReply = getResolvedReplyTarget(item);
      if (resolvedReply !== undefined) {
        markResolvedReplyTarget(copy, resolvedReply);
      }
      return copy;
    });
    for (const v of validation.violations) {
      collectedNotices.push(`Stripped invalid post-segmentation atUserId (${v.kind})`);
    }
    validation = validateReplyMessages(workingItems, validationContext);
  }
  if (validation.ok && collectedNotices.length > 0) {
    strippedAtNotices = collectedNotices;
  }

  if (!validation.ok) {
    return {
      segments: [],
      plannedItems: [],
      droppedDuplicates,
      totalDelayMs: 0,
      policyRejected: true,
      policyViolations: validation.violations,
    };
  }

  let finalItems: readonly ValidatedReplyItem[] = validation.messages;
  if (validationContext.platform === 'qqbot') {
    const knownRawIds = collectKnownRawIdsForContext({
      selfUserId: validationContext.selfUserId,
      groupId: validationContext.groupId,
      ...(effectiveTriggerSenderId !== undefined
        ? { triggerSenderUserId: effectiveTriggerSenderId }
        : {}),
      contextMessages,
      ...(validationContext.allowedAtUserIds !== undefined
        ? { allowedAtUserIds: validationContext.allowedAtUserIds }
        : {}),
      ...(validationContext.groupMemberIds !== undefined
        ? { groupMemberIds: validationContext.groupMemberIds }
        : {}),
      ...(effectiveKnownBotIds !== undefined ? { knownBotIds: effectiveKnownBotIds } : {}),
    });

    const sanitizedFinal: ValidatedReplyItem[] = [];
    for (let idx = 0; idx < finalItems.length; idx += 1) {
      const item = finalItems[idx]!;
      if (item.interaction === true) {
        const check = validateQqbotInteractionText(item.text, { knownRawIds });
        if (!check.ok) {
          return {
            segments: [],
            plannedItems: [],
            droppedDuplicates,
            totalDelayMs: 0,
            policyRejected: true,
            policyViolations: [
              {
                kind: 'protocol_tag_forbidden',
                messageIndex: idx,
                detail: check.detail,
              },
            ],
          };
        }
        sanitizedFinal.push(item);
        continue;
      }

      const plain = sanitizeQqbotPlainText(item.text, { knownRawIds });
      if (plain.sawAtAll) {
        return {
          segments: [],
          plannedItems: [],
          droppedDuplicates,
          totalDelayMs: 0,
          policyRejected: true,
          policyViolations: [
            {
              kind: 'at_all_forbidden',
              messageIndex: idx,
              detail: `Message[${idx}] attempts to mention everyone (@all / @全体)`,
            },
          ],
        };
      }
      if (plain.text.length === 0) {
        return {
          segments: [],
          plannedItems: [],
          droppedDuplicates,
          totalDelayMs: 0,
          policyRejected: true,
          policyViolations: [
            {
              kind: 'empty_message_text',
              messageIndex: idx,
              detail: `Message[${idx}] became empty after stripping disallowed raw IDs or control tags`,
            },
          ],
        };
      }
      const nextItem: ValidatedReplyItem = {
        text: plain.text,
        ...(item.replyToMessageId !== undefined ? { replyToMessageId: item.replyToMessageId } : {}),
        ...(item.atUserId !== undefined ? { atUserId: item.atUserId } : {}),
      };
      if (item.replyToMessageId !== undefined) {
        markResolvedReplyTarget(nextItem, item.replyToMessageId);
      }
      sanitizedFinal.push(nextItem);
    }
    finalItems = sanitizedFinal;
  }

  // 7) Compute typing delays and build OutgoingMessage segments.
  const combinedTurnText = finalItems
    .map((item) => item.text.trim())
    .filter((text) => text.length > 0)
    .join('\n');
  const skipTurnTypingDelay =
    cfg.skipDelayForHelpReplies && isAiHelpReplyText(combinedTurnText, cfg.helpReplyMinChars);
  let totalDelayMs = 0;
  const segments: PlannedSendSegment[] = finalItems.map((item, index) => {
    const outgoing: OutgoingMessage = buildOutgoingMessageFromReply(item);
    const delayMs = computeTypingDelayMs(
      {
        index,
        text: item.text,
        segments: outgoing.segments,
        skipTypingDelay: skipTurnTypingDelay,
      },
      cfg,
    );
    totalDelayMs += delayMs;
    return {
      message: outgoing,
      delayMs,
    };
  });

  return {
    segments,
    plannedItems: finalItems,
    droppedDuplicates,
    totalDelayMs,
    policyRejected: false,
    policyViolations: [],
    ...(strippedAtNotices !== undefined && strippedAtNotices.length > 0
      ? { strippedAtNotices }
      : {}),
  };
}
