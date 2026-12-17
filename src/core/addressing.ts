import type { Store } from '../store/index.js';
import type { ChatMessage } from './events.js';
import { isGenericAliasName } from './persona.js';

export type AddressingStrength = 'strong' | 'weak' | 'none';

export type AddressingSignalKind = 'at_self' | 'reply_to_self' | 'alias';

export interface AddressingSignal {
  readonly kind: AddressingSignalKind;
  readonly strength: 'strong' | 'weak';
  readonly detail: string;
}

export interface DetectAddressingSyncOptions {
  message: ChatMessage;
  selfUserId: string;
  replyTargetMessage?: ChatMessage | null;
  aliases?: readonly string[];
  knownBotIds?: ReadonlySet<string> | readonly string[];
  allowKnownBots?: boolean;
}

export interface DetectAddressingOptions extends DetectAddressingSyncOptions {
  store?: Pick<Store, 'getMessage'>;
}

export interface AddressingResult {
  readonly strength: AddressingStrength;
  /** True strictly for strong signals (@self userId or replying to bot's own message). */
  readonly isDirectMention: boolean;
  /** True only when a configured explicit alias matched on word boundary and sender is not ignored. */
  readonly hasWeakSignal: boolean;
  readonly signals: readonly AddressingSignal[];
  readonly replyTargetMessageId?: string;
  readonly replyTargetIsSelf?: boolean;
  readonly ignoredAsSelf: boolean;
  readonly ignoredAsKnownBot: boolean;
}

const ASCII_WORD_CHAR = /^[A-Za-z0-9_]$/;
const HAN_CHAR = /^\p{Script=Han}$/u;
const URL_FOR_ALIAS_STRIP_PATTERN = /\b(?:https?:\/\/|ftp:\/\/|www\.)\S+/gi;

export interface MergeBotAliasesInput {
  readonly manualAliases?: readonly string[];
  readonly personaAliases?: readonly string[];
  readonly selfDisplayName?: string;
  readonly verifiedDisplayNames?: readonly (string | undefined)[];
  readonly extraDisplayNames?: readonly (string | undefined)[];
}

/**
 * Merges manually configured aliases with auto-derived persona aliases and verified live platform
 * display names (e.g. QQBot READY username / verified group card), deduplicating case-insensitively
 * while filtering generic placeholders ONLY on auto-derived persona/filename aliases.
 */
export function mergeBotAliases(input: MergeBotAliasesInput): string[] {
  const merged: string[] = [];
  const seenLower = new Set<string>();

  const pushExact = (raw: string | undefined): void => {
    const clean = raw?.trim();
    if (clean === undefined || clean.length === 0) {
      return;
    }
    const lower = clean.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      merged.push(clean);
    }
  };

  const pushPersona = (raw: string | undefined): void => {
    const clean = raw?.trim();
    if (clean === undefined || isGenericAliasName(clean)) {
      return;
    }
    const lower = clean.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      merged.push(clean);
    }
  };

  for (const alias of input.manualAliases ?? []) {
    pushExact(alias);
  }
  for (const alias of input.personaAliases ?? []) {
    pushPersona(alias);
  }
  pushExact(input.selfDisplayName);
  for (const name of input.verifiedDisplayNames ?? []) {
    pushExact(name);
  }
  for (const name of input.extraDisplayNames ?? []) {
    pushExact(name);
  }

  return merged;
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && ASCII_WORD_CHAR.test(ch);
}

function isCjkOrAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && (ASCII_WORD_CHAR.test(ch) || HAN_CHAR.test(ch));
}

function isCjkChar(ch: string | undefined): boolean {
  return ch !== undefined && HAN_CHAR.test(ch);
}

function isValidBoundary(chars: readonly string[], startIdx: number, endIdx: number): boolean {
  const firstAliasChar = chars[startIdx];
  const lastAliasChar = chars[endIdx - 1];
  const leftChar = startIdx > 0 ? chars[startIdx - 1] : undefined;
  const rightChar = endIdx < chars.length ? chars[endIdx] : undefined;

  if (isAsciiWordChar(firstAliasChar) && isAsciiWordChar(leftChar)) {
    return false;
  }
  if (isAsciiWordChar(lastAliasChar) && isAsciiWordChar(rightChar)) {
    return false;
  }

  if (isCjkChar(firstAliasChar) && isCjkOrAsciiWordChar(leftChar)) {
    return false;
  }
  if (isCjkChar(lastAliasChar) && isCjkOrAsciiWordChar(rightChar)) {
    return false;
  }

  return true;
}

/**
 * Matches an alias in plain text with script-aware word boundaries:
 * - ASCII/alphanumeric edges cannot glue to `[A-Za-z0-9_]` (prevents "iris" matching "osiris" or "ir1s2").
 * - CJK edges cannot glue to CJK/ASCII word chars (prevents "小橘" matching "小橘子").
 * - Punctuation such as `@` before an alias (e.g. `@iR1s`) satisfies boundary requirements cleanly.
 */
export function matchAliasWithBoundary(text: string, alias: string): boolean {
  const normalizedAlias = alias.trim();
  if (normalizedAlias.length === 0 || text.length === 0) {
    return false;
  }

  const textChars = Array.from(text);
  const aliasChars = Array.from(normalizedAlias);
  if (aliasChars.length > textChars.length) {
    return false;
  }

  const lowerText = textChars.map((ch) => ch.toLowerCase());
  const lowerAlias = aliasChars.map((ch) => ch.toLowerCase());

  const maxStart = lowerText.length - lowerAlias.length;
  for (let start = 0; start <= maxStart; start += 1) {
    let matched = true;
    for (let offset = 0; offset < lowerAlias.length; offset += 1) {
      if (lowerText[start + offset] !== lowerAlias[offset]) {
        matched = false;
        break;
      }
    }
    if (matched && isValidBoundary(textChars, start, start + lowerAlias.length)) {
      return true;
    }
  }

  return false;
}

export function findMatchingAliases(text: string, aliases: readonly string[]): string[] {
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const rawAlias of aliases) {
    const alias = rawAlias.trim();
    if (alias.length === 0 || seen.has(alias.toLowerCase())) {
      continue;
    }
    if (matchAliasWithBoundary(text, alias)) {
      seen.add(alias.toLowerCase());
      matched.push(alias);
    }
  }
  return matched;
}

export function resolveReplyTargetMessageId(message: ChatMessage): string | undefined {
  const replySegment = message.segments.find((segment) => segment.type === 'reply');
  if (replySegment?.messageId && replySegment.messageId.length > 0) {
    return replySegment.messageId;
  }
  if (message.replyToMessageId !== undefined && message.replyToMessageId.length > 0) {
    return message.replyToMessageId;
  }
  return undefined;
}

function toKnownBotSet(knownBotIds?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (knownBotIds === undefined) {
    return new Set();
  }
  return knownBotIds instanceof Set ? knownBotIds : new Set(knownBotIds);
}

/**
 * Synchronous addressing analysis relying purely on stable user IDs,
 * resolved reply target ownership (`isSelf` / `selfUserId`), and word-bounded explicit aliases
 * within text segments. Never trusts sender nicknames/cards or `@other` display names.
 */
export function detectAddressingSync(options: DetectAddressingSyncOptions): AddressingResult {
  const { message, selfUserId } = options;
  const replyTargetMessageId = resolveReplyTargetMessageId(message);

  if (message.isSelf || message.sender.userId === selfUserId) {
    return {
      strength: 'none',
      isDirectMention: false,
      hasWeakSignal: false,
      signals: [],
      ...(replyTargetMessageId !== undefined ? { replyTargetMessageId } : {}),
      ignoredAsSelf: true,
      ignoredAsKnownBot: false,
    };
  }

  const knownBots = toKnownBotSet(options.knownBotIds);
  const senderIsBot = message.sender.isBot === true || knownBots.has(message.sender.userId);
  if (!options.allowKnownBots && senderIsBot) {
    return {
      strength: 'none',
      isDirectMention: false,
      hasWeakSignal: false,
      signals: [],
      ...(replyTargetMessageId !== undefined ? { replyTargetMessageId } : {}),
      ignoredAsSelf: false,
      ignoredAsKnownBot: true,
    };
  }

  const signals: AddressingSignal[] = [];

  for (const segment of message.segments) {
    if (segment.type === 'at' && segment.userId === selfUserId) {
      signals.push({
        kind: 'at_self',
        strength: 'strong',
        detail: selfUserId,
      });
      break;
    }
  }

  let replyTargetIsSelf: boolean | undefined;
  if (replyTargetMessageId !== undefined && options.replyTargetMessage !== undefined) {
    const target = options.replyTargetMessage;
    if (
      target === null ||
      target.messageId !== replyTargetMessageId ||
      target.platform !== message.platform ||
      target.groupId !== message.groupId
    ) {
      replyTargetIsSelf = false;
    } else {
      replyTargetIsSelf = target.isSelf === true || target.sender.userId === selfUserId;
      if (replyTargetIsSelf) {
        signals.push({
          kind: 'reply_to_self',
          strength: 'strong',
          detail: replyTargetMessageId,
        });
      }
    }
  }

  const aliases = options.aliases ?? [];
  if (aliases.length > 0) {
    const matchedAliases = new Set<string>();
    for (const segment of message.segments) {
      if (segment.type !== 'text') {
        continue;
      }
      const sanitizedTextForAliases = segment.text.replace(URL_FOR_ALIAS_STRIP_PATTERN, ' ');
      for (const alias of findMatchingAliases(sanitizedTextForAliases, aliases)) {
        matchedAliases.add(alias);
      }
    }
    for (const alias of matchedAliases) {
      signals.push({
        kind: 'alias',
        strength: 'weak',
        detail: alias,
      });
    }
  }

  const hasStrong = signals.some((signal) => signal.strength === 'strong');
  const hasWeak = signals.some((signal) => signal.strength === 'weak');
  const strength: AddressingStrength = hasStrong ? 'strong' : hasWeak ? 'weak' : 'none';

  return {
    strength,
    isDirectMention: hasStrong,
    hasWeakSignal: hasWeak,
    signals,
    ...(replyTargetMessageId !== undefined ? { replyTargetMessageId } : {}),
    ...(replyTargetIsSelf !== undefined ? { replyTargetIsSelf } : {}),
    ignoredAsSelf: false,
    ignoredAsKnownBot: false,
  };
}

/**
 * Resolves addressing signals for an incoming message, automatically looking up
 * the reply target in Store (when not pre-supplied) to verify whether it was sent by the bot.
 */
export async function detectAddressing(
  options: DetectAddressingOptions,
): Promise<AddressingResult> {
  const replyTargetMessageId = resolveReplyTargetMessageId(options.message);
  let replyTargetMessage = options.replyTargetMessage;

  if (
    replyTargetMessage === undefined &&
    replyTargetMessageId !== undefined &&
    options.store !== undefined
  ) {
    replyTargetMessage = await options.store.getMessage({
      platform: options.message.platform,
      groupId: options.message.groupId,
      messageId: replyTargetMessageId,
    });
  }

  return detectAddressingSync({
    ...options,
    ...(replyTargetMessage !== undefined ? { replyTargetMessage } : {}),
  });
}
