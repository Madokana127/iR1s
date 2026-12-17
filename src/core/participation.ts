import type { PersonaParticipationConfig } from '../config/index.js';
import type { PersonaInterest } from './persona.js';

export type InterjectionIntent = 'correction' | 'supplement' | 'agreement';

/** Higher rank means higher interjection value; agreement is the lowest tier. */
export const INTERJECTION_INTENT_PRIORITY: Readonly<Record<InterjectionIntent, number>> = {
  correction: 3,
  supplement: 2,
  agreement: 1,
};

export interface PersonaInterestMatch {
  readonly label: string;
  readonly matchedKeywords: readonly string[];
}

export interface OptionalParticipationAdjustment {
  readonly interestMultiplier: number;
  readonly speechShareFactor: number;
  readonly matchedInterests: readonly string[];
  readonly speechShare: number;
  readonly botRecentMessages: number;
  readonly humanRecentMessages: number;
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[a-z0-9_]/i.test(ch);
}

function containsKeyword(textLower: string, keywordLower: string): boolean {
  if (keywordLower.length === 0) {
    return false;
  }
  const first = keywordLower[0];
  const last = keywordLower[keywordLower.length - 1];
  let fromIndex = 0;
  for (;;) {
    const index = textLower.indexOf(keywordLower, fromIndex);
    if (index === -1) {
      return false;
    }
    const before = index > 0 ? textLower[index - 1] : undefined;
    const after = textLower[index + keywordLower.length];
    const leftOk = !isAsciiWordChar(first) || !isAsciiWordChar(before);
    const rightOk = !isAsciiWordChar(last) || !isAsciiWordChar(after);
    if (leftOk && rightOk) {
      return true;
    }
    fromIndex = index + 1;
  }
}

export function matchPersonaInterests(
  text: string,
  interests: readonly PersonaInterest[] | undefined,
): readonly PersonaInterestMatch[] {
  const textLower = text.toLowerCase();
  if (textLower.trim().length === 0 || interests === undefined || interests.length === 0) {
    return [];
  }
  const matches: PersonaInterestMatch[] = [];
  const seenLabels = new Set<string>();
  for (const interest of interests) {
    const labelKey = interest.label.trim().toLowerCase();
    if (labelKey.length === 0 || seenLabels.has(labelKey)) {
      continue;
    }
    const matchedKeywords: string[] = [];
    for (const keyword of interest.keywords) {
      const keywordLower = keyword.trim().toLowerCase();
      if (containsKeyword(textLower, keywordLower)) {
        matchedKeywords.push(keyword);
      }
    }
    if (matchedKeywords.length > 0) {
      seenLabels.add(labelKey);
      matches.push({ label: interest.label, matchedKeywords });
    }
  }
  return matches;
}

export function computeInterestMultiplier(
  matchedCount: number,
  config: Pick<PersonaParticipationConfig, 'interestBoost' | 'maxInterestMultiplier'>,
): number {
  if (!Number.isFinite(matchedCount) || matchedCount <= 0) {
    return 1;
  }
  const raw = 1 + matchedCount * Math.max(0, config.interestBoost);
  const cap = Math.max(1, config.maxInterestMultiplier);
  return Math.min(cap, raw);
}

export function computeSpeechShare(botMessages: number, humanMessages: number): number {
  const bot = Number.isFinite(botMessages) ? Math.max(0, botMessages) : 0;
  const human = Number.isFinite(humanMessages) ? Math.max(0, humanMessages) : 0;
  const total = bot + human;
  if (total <= 0) {
    return 0;
  }
  return Math.min(1, Math.max(0, bot / total));
}

export function computeSpeechShareFactor(
  speechShare: number,
  config: Pick<PersonaParticipationConfig, 'speechShareThreshold' | 'minSpeechShareFactor'>,
): number {
  const share = Number.isFinite(speechShare) ? Math.min(1, Math.max(0, speechShare)) : 0;
  const minFactor = Math.min(1, Math.max(0, config.minSpeechShareFactor));
  const threshold = Math.min(1, Math.max(0, config.speechShareThreshold));
  if (share <= threshold) {
    return 1;
  }
  const span = 1 - threshold;
  if (span <= 0) {
    return minFactor;
  }
  const excessRatio = (share - threshold) / span;
  const factor = 1 - excessRatio * (1 - minFactor);
  return Math.min(1, Math.max(minFactor, factor));
}

export function computeOptionalParticipationAdjustment(params: {
  readonly messageText: string;
  readonly interests: readonly PersonaInterest[] | undefined;
  readonly botRecentMessages: number;
  readonly humanRecentMessages: number;
  readonly config: PersonaParticipationConfig;
}): OptionalParticipationAdjustment {
  const matches = matchPersonaInterests(params.messageText, params.interests);
  const interestMultiplier = computeInterestMultiplier(matches.length, params.config);
  const speechShare = computeSpeechShare(params.botRecentMessages, params.humanRecentMessages);
  const speechShareFactor = computeSpeechShareFactor(speechShare, params.config);
  return {
    interestMultiplier,
    speechShareFactor,
    matchedInterests: matches.map((match) => match.label),
    speechShare,
    botRecentMessages: Math.max(0, params.botRecentMessages),
    humanRecentMessages: Math.max(0, params.humanRecentMessages),
  };
}

/**
 * Converts the single gate random draw into a conditional uniform value in [0, 1)
 * (uniform given the gate probability hit) so post-response intent retention can
 * reuse the same draw without sampling a second time.
 */
export function normalizeConditionalRoll(rawRoll: number, probability: number): number {
  const upper = 1 - Number.EPSILON;
  if (!Number.isFinite(rawRoll)) {
    return 0;
  }
  const clampedRaw = Math.min(Math.max(rawRoll, 0), upper);
  const effectiveProbability = Math.min(1, Math.max(0, probability));
  if (effectiveProbability <= 0) {
    return 0;
  }
  const normalized = clampedRaw / effectiveProbability;
  return Math.min(Math.max(normalized, 0), upper);
}

export function shouldKeepIntentByRoll(
  intent: InterjectionIntent,
  retention: Readonly<Record<InterjectionIntent, number>>,
  conditionalRoll: number,
): boolean {
  const upper = 1 - Number.EPSILON;
  const roll = Number.isFinite(conditionalRoll) ? Math.min(Math.max(conditionalRoll, 0), upper) : 0;
  const threshold = Math.min(1, Math.max(0, retention[intent]));
  return roll < threshold;
}
