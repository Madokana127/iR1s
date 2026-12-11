import { z } from 'zod';
import { sanitizeUserText } from '../core/context.js';

export interface ParseMemoryJobOutputOptions {
  /** Aliases handed to the model by `buildMemoryJobInput`, mapped back to real user IDs. */
  readonly aliasToUserId: ReadonlyMap<string, string>;
  /** When false, every note returned by the model is dropped. */
  readonly includeProfiles: boolean;
  /**
   * Host-side privacy filter for the summary and every note (defaults to on).
   * When false only JSON/structure sanitization applies, no contact-detail scan.
   */
  readonly privacyFilter?: boolean;
  readonly maxSummaryChars: number;
  readonly maxCharsPerMember: number;
}

/**
 * Fixed, short failure reasons. They never contain model output so they are safe to log
 * (design: a malformed result is discarded as a whole and the old content stays untouched).
 */
export type MemoryJobOutputFailureReason =
  'empty_output' | 'invalid_json' | 'invalid_shape' | 'empty_summary' | 'sensitive_summary';

export interface ParsedMemoryNote {
  readonly userId: string;
  readonly note: string;
}

export type ParseMemoryJobOutputResult =
  | {
      readonly ok: true;
      readonly summary: string;
      readonly notes: readonly ParsedMemoryNote[];
      /** Notes discarded because of an unknown alias, sensitive content, or profiles being off. */
      readonly droppedNotes: number;
    }
  | { readonly ok: false; readonly reason: MemoryJobOutputFailureReason };

const MemoryJobNoteSchema = z.strictObject({
  member: z.string(),
  note: z.string(),
});

const MemoryJobOutputSchema = z.strictObject({
  summary: z.string(),
  notes: z.array(MemoryJobNoteSchema).optional(),
});

/** ```json ... ``` or ``` ... ``` (nothing outside the fence is tolerated). */
const CODE_FENCE_PATTERN = /^```[A-Za-z0-9_-]*[^\S\n]*\n?([\s\S]*?)\n?```$/u;

/** Six or more consecutive digits (NFKC-normalized first, so full-width digits count). */
const SIX_DIGIT_RUN_PATTERN = /[0-9]{6,}/u;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;
const LINK_PATTERN = /(?:https?:\/\/|www\.)/iu;
const AT_SIGN_PATTERN = /@/u;

/**
 * Format and control characters are removed before scanning so zero-width spaces,
 * soft hyphens, bidi controls or C0 controls cannot split a digit run.
 */
const INVISIBLE_CHARACTERS_PATTERN = /[\p{Cf}\p{Cc}]+/gu;

/**
 * Chinese 11-digit mobile number with optional separators: 3-4-4 (`138 0013 8000`)
 * or 3-8 (`138-00138000`). Dates (`2024-12-11`) and times (`12:30:45`) do not match.
 */
const PHONE_WITH_SEPARATORS_PATTERN =
  /(?<![0-9])1[3-9][0-9](?:[ _\-.]|\u00b7)?[0-9]{4}(?:[ _\-.]|\u00b7)?[0-9]{4}(?![0-9])/u;

/**
 * Contact handles: a 微信号/微信 prefix, or an ASCII prefix (`wxid`, `wechat`, `wx`,
 * `vx`) followed by a separator and an ASCII handle of at least six characters.
 */
const CONTACT_HANDLE_PATTERN =
  /(?:\u5fae\u4fe1\u53f7|\u5fae\u4fe1)[ _-]*[:\uff1a=]?[ _-]*[A-Za-z][A-Za-z0-9_-]{5,}|(?<![A-Za-z0-9_])(?:wxid|wechat|wx|vx)(?:[ _-]*[:\uff1a=][ _-]*|[ _-]+)[A-Za-z][A-Za-z0-9_-]{5,}/iu;

function normalizeForSensitiveScan(text: string): string {
  return text.normalize('NFKC').replace(INVISIBLE_CHARACTERS_PATTERN, '');
}

function stripCodeFence(rawText: string): string {
  const trimmed = rawText.trim();
  const match = CODE_FENCE_PATTERN.exec(trimmed);
  const inner = match?.[1];
  return inner !== undefined ? inner.trim() : trimmed;
}

/**
 * Host-side privacy filter (design section 6): the model's constraints are not a guarantee,
 * so notes containing contact details, links, handles or ID-like digit runs are dropped.
 */
export function containsSensitiveMemoryContent(text: string): boolean {
  const normalized = normalizeForSensitiveScan(text);
  return (
    SIX_DIGIT_RUN_PATTERN.test(normalized) ||
    EMAIL_PATTERN.test(normalized) ||
    LINK_PATTERN.test(normalized) ||
    AT_SIGN_PATTERN.test(normalized) ||
    PHONE_WITH_SEPARATORS_PATTERN.test(normalized) ||
    CONTACT_HANDLE_PATTERN.test(normalized)
  );
}

/**
 * Validates and sanitizes one memory job response.
 *
 * Over-length summary/note text is truncated (not an error). Anything that does not parse or
 * does not match the strict shape fails as a whole, so the caller keeps the previous state.
 */
export function parseMemoryJobOutput(
  rawText: string,
  options: ParseMemoryJobOutputOptions,
): ParseMemoryJobOutputResult {
  const stripped = stripCodeFence(rawText);
  if (stripped.length === 0) {
    return { ok: false, reason: 'empty_output' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }

  const shape = MemoryJobOutputSchema.safeParse(parsed);
  if (!shape.success) {
    return { ok: false, reason: 'invalid_shape' };
  }

  const applyPrivacyFilter = options.privacyFilter ?? true;

  // Scan the raw summary first: the host filter must not depend on sanitization.
  if (applyPrivacyFilter && containsSensitiveMemoryContent(shape.data.summary)) {
    return { ok: false, reason: 'sensitive_summary' };
  }

  const summary = sanitizeUserText(shape.data.summary, options.maxSummaryChars);
  if (summary.length === 0) {
    return { ok: false, reason: 'empty_summary' };
  }
  // Check the sanitized text too, so nothing introduced by normalization slips through.
  if (applyPrivacyFilter && containsSensitiveMemoryContent(summary)) {
    return { ok: false, reason: 'sensitive_summary' };
  }

  const notesByUser = new Map<string, string>();
  let droppedNotes = 0;

  const rawNotes = shape.data.notes ?? [];
  if (!options.includeProfiles) {
    droppedNotes += rawNotes.length;
  } else {
    for (const entry of rawNotes) {
      const userId = options.aliasToUserId.get(entry.member);
      if (userId === undefined) {
        droppedNotes += 1;
        continue;
      }
      // Scan the raw note before truncation so nothing beyond the cap can slip through.
      if (applyPrivacyFilter && containsSensitiveMemoryContent(entry.note)) {
        droppedNotes += 1;
        continue;
      }
      const note = sanitizeUserText(entry.note, options.maxCharsPerMember);
      if (note.length === 0) {
        continue;
      }
      // Scan the sanitized note as well; either hit drops the note.
      if (applyPrivacyFilter && containsSensitiveMemoryContent(note)) {
        droppedNotes += 1;
        continue;
      }
      // The last note for a member wins.
      notesByUser.set(userId, note);
    }
  }

  return {
    ok: true,
    summary,
    notes: [...notesByUser].map(([userId, note]) => ({ userId, note })),
    droppedNotes,
  };
}
