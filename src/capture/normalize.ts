const ZERO_WIDTH_CHAR_REGEX = /[\u200B-\u200D\uFEFF\u00AD\u2060]/;
const VISIBLE_DIGIT_SEPARATOR_REGEX = /[\s\-_.·•]/;

export interface NormalizedTextView {
  readonly normalized: string;
  readonly spans: ReadonlyArray<{ readonly origStart: number; readonly origEnd: number }>;
}

export interface DigitSpanMatch {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly normalizedDigits: string;
}

export interface LiteralSpanMatch {
  readonly start: number;
  readonly end: number;
  readonly raw: string;
  readonly literal: string;
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function stripZeroWidthChars(text: string): string {
  return text.replace(/[\u200B-\u200D\uFEFF\u00AD\u2060]/g, '');
}

/**
 * Normalizes text via NFKC + zero-width stripping while maintaining a map from each
 * normalized UTF-16 code unit back to its original [origStart, origEnd) span in `text`.
 * Shared between anonymization and leak scanning so both see the exact same text view.
 */
export function buildNormalizedTextView(text: string): NormalizedTextView {
  let normalized = '';
  const spans: Array<{ readonly origStart: number; readonly origEnd: number }> = [];

  let offset = 0;
  for (const cp of text) {
    const cpLen = cp.length;
    const origStart = offset;
    const origEnd = offset + cpLen;
    offset = origEnd;

    if (ZERO_WIDTH_CHAR_REGEX.test(cp)) {
      continue;
    }

    const nfkc = cp.normalize('NFKC');
    for (let i = 0; i < nfkc.length; i += 1) {
      const unit = nfkc[i]!;
      if (ZERO_WIDTH_CHAR_REGEX.test(unit)) {
        continue;
      }
      normalized += unit;
      spans.push({ origStart, origEnd });
    }
  }

  return { normalized, spans };
}

/**
 * Normalizes a literal identity string (nickname, card, title, etc.) for matching.
 */
export function normalizeIdentityLiteral(literal: string): string {
  return stripZeroWidthChars(literal.normalize('NFKC')).trim();
}

/**
 * Extracts normalized digit runs (NFKC digits with optional whitespace, hyphens, dots,
 * underscores, bullets, and zero-width characters between digits) whose collapsed digit
 * count is at least `minDigits` (default 5).
 */
export function findNormalizedDigitSpans(text: string, minDigits = 5): DigitSpanMatch[] {
  const matches: DigitSpanMatch[] = [];
  const chars: Array<{ ch: string; origStart: number; origEnd: number; nfkcDigit: string | null }> =
    [];

  let offset = 0;
  for (const cp of text) {
    const origStart = offset;
    const origEnd = offset + cp.length;
    offset = origEnd;

    const nfkc = cp.normalize('NFKC');
    const nfkcDigit = /^[0-9]$/.test(nfkc) ? nfkc : null;
    chars.push({ ch: cp, origStart, origEnd, nfkcDigit });
  }

  let i = 0;
  while (i < chars.length) {
    const cur = chars[i]!;
    if (cur.nfkcDigit === null) {
      i += 1;
      continue;
    }

    const startIdx = cur.origStart;
    let lastDigitEnd = cur.origEnd;
    let lastDigitCharPos = i;
    let digits = cur.nfkcDigit;
    let currentGroupLen = 1;
    let j = i + 1;

    while (j < chars.length) {
      const next = chars[j]!;
      if (next.nfkcDigit !== null) {
        digits += next.nfkcDigit;
        currentGroupLen += 1;
        lastDigitEnd = next.origEnd;
        lastDigitCharPos = j;
        j += 1;
      } else if (ZERO_WIDTH_CHAR_REGEX.test(next.ch)) {
        // Zero-width characters inside numbers always join transparently.
        j += 1;
      } else if (VISIBLE_DIGIT_SEPARATOR_REGEX.test(next.ch)) {
        // Join across visible separators (space, '-', '.') only for grouped chunks (<= 4 digits),
        // so two adjacent 5+ digit numbers separated by whitespace are detected separately.
        if (currentGroupLen > 4) {
          break;
        }
        let k = j + 1;
        let nextGroupLen = 0;
        while (k < chars.length) {
          const look = chars[k]!;
          if (look.nfkcDigit !== null) {
            nextGroupLen += 1;
            k += 1;
          } else if (ZERO_WIDTH_CHAR_REGEX.test(look.ch)) {
            k += 1;
          } else {
            break;
          }
        }
        if (nextGroupLen === 0 || nextGroupLen > 4) {
          break;
        }
        currentGroupLen = 0;
        j += 1;
      } else {
        break;
      }
    }

    if (digits.length >= minDigits) {
      matches.push({
        start: startIdx,
        end: lastDigitEnd,
        raw: text.slice(startIdx, lastDigitEnd),
        normalizedDigits: digits,
      });
    }

    i = lastDigitCharPos + 1;
  }

  return matches;
}

/**
 * Finds all non-overlapping matches for a list of sensitive literals in `text` using the
 * shared NFKC + zero-width-stripped + Unicode case-folded view.
 * Longest literals take precedence; single ASCII alphanumeric literals require ASCII
 * word boundaries to avoid corrupting unrelated words/JSON keys.
 */
export function findSensitiveLiteralMatches(
  text: string,
  literals: readonly string[],
): LiteralSpanMatch[] {
  if (text.length === 0 || literals.length === 0) {
    return [];
  }

  const deduped = new Map<string, string>();
  for (const rawLit of literals) {
    const norm = normalizeIdentityLiteral(rawLit);
    if (norm.length === 0) {
      continue;
    }
    const folded = norm.toLowerCase();
    if (!deduped.has(folded)) {
      deduped.set(folded, norm);
    }
  }

  const sorted = [...deduped.values()].sort(
    (a, b) => Array.from(b).length - Array.from(a).length || b.length - a.length,
  );
  if (sorted.length === 0) {
    return [];
  }

  const view = buildNormalizedTextView(text);
  const occupied = new Array<boolean>(text.length).fill(false);
  const found: LiteralSpanMatch[] = [];

  for (const normLit of sorted) {
    const codePoints = Array.from(normLit);
    const isSingleAsciiAlnum = codePoints.length === 1 && /^[A-Za-z0-9]$/.test(normLit);
    const pattern = isSingleAsciiAlnum
      ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(normLit)}(?![A-Za-z0-9_])`, 'giu')
      : new RegExp(escapeRegExp(normLit), 'giu');

    let m: RegExpExecArray | null;
    while ((m = pattern.exec(view.normalized)) !== null) {
      if (m[0].length === 0) {
        pattern.lastIndex += 1;
        continue;
      }
      const nStart = m.index;
      const nEnd = m.index + m[0].length;
      const startSpan = view.spans[nStart];
      const endSpan = view.spans[nEnd - 1];
      if (!startSpan || !endSpan) {
        continue;
      }
      const origStart = startSpan.origStart;
      const origEnd = endSpan.origEnd;

      let overlaps = false;
      for (let pos = origStart; pos < origEnd; pos += 1) {
        if (occupied[pos]) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) {
        continue;
      }

      for (let pos = origStart; pos < origEnd; pos += 1) {
        occupied[pos] = true;
      }
      found.push({
        start: origStart,
        end: origEnd,
        raw: text.slice(origStart, origEnd),
        literal: normLit,
      });
    }
  }

  return found.sort((a, b) => a.start - b.start);
}

/**
 * Strips known safe anonymized placeholder tokens from a string before running
 * `forbiddenLiterals` self-checks so single-character real nicknames (e.g. 'A', '群', '友')
 * never false-positive against our own generated placeholders like '群友A' or 'example.invalid'.
 */
export function maskSafeAnonPlaceholdersForLiteralScan(text: string): string {
  return text
    .replace(/https?:\/\/example\.invalid(?:\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*)?/gi, ' ')
    .replace(/群友[A-Z]+(?:\d+)?/g, ' ')
    .replace(/群名片-[A-Z]+(?:\d+)?/g, ' ')
    .replace(/头衔[A-Z]+(?:\d+)?/g, ' ')
    .replace(/\banon-(?:msg|fwd|fid|mkey|emj|pkg)-\d+\b/gi, ' ')
    .replace(/\banon_file_\d+(?:\.[A-Za-z0-9]+)?\b/gi, ' ')
    .replace(/\bf00d(?:cafe|e1d0)[0-9a-f]*\b/gi, ' ')
    .replace(/\b[a-f]{16,64}\b/g, ' ')
    .replace(/\baaaaaaaa-aaaa-4aaa-aaaa-[0-9a-f]{12}\b/gi, ' ');
}
