import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { APP_NAME } from '../config/constants.js';
import type { CaptureFrameRecord } from './capture-client.js';
import {
  findNormalizedDigitSpans,
  findSensitiveLiteralMatches,
  normalizeIdentityLiteral,
} from './normalize.js';

export const ANONYMIZER_VERSION = 2;

/**
 * Reserved numeric ranges for anonymized IDs and masked digit strings.
 * All ranges sit well outside real QQ numbers (< 5e9) and Chinese mobile numbers (1[3-9]xxxxxxxxx).
 */
export const FAKE_USER_ID_BASE = 9_000_000_000;
export const FAKE_GROUP_ID_BASE = 9_100_000_000;
export const FAKE_MESSAGE_ID_BASE = 9_200_000_000;
export const FAKE_MFACE_ID_BASE = 9_300_000_000;
export const FAKE_MFACE_PKG_BASE = 9_400_000_000;
export const FAKE_MASKED_DIGITS_PREFIX = '999';
export const FAKE_MFACE_KEY_HEX_PREFIX = 'f00dcafe';
export const FAKE_MFACE_EMOJI_HEX_PREFIX = 'f00de1d0';
export const FAKE_URL_HOST = 'example.invalid';
export const ANON_EPOCH_SECONDS = 1_700_000_000;

const EMAIL_REGEX = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_REGEX = /(?:https?|file):\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;
const CQ_CODE_REGEX = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^\]]*)?)\]/g;

const NUMERIC_ID_STRING_REGEX = /^\d+$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_HASH_REGEX = /^[0-9a-f]{16,64}$/i;
const HEX_TOKEN_REGEX = /^[0-9a-f]+$/i;

const USER_ID_KEYS = new Set([
  'user_id',
  'self_id',
  'operator_id',
  'target_id',
  'sender_id',
  'uid',
  'uin',
  'tiny_id',
  'qq',
]);

const GROUP_ID_KEYS = new Set(['group_id', 'group_uin']);
const MESSAGE_ID_KEYS = new Set(['message_id', 'real_id']);
const URL_KEYS = new Set(['url', 'src', 'href', 'cover', 'jump_url', 'download_url']);
const PATH_KEYS = new Set(['path', 'file_path', 'local_path']);
const FILE_ID_KEYS = new Set(['file_id', 'file_uuid', 'file_set_id', 'id']);
const FREE_TEXT_KEYS = new Set(['text', 'comment', 'title', 'desc', 'summary', 'prompt']);

export interface AnonymizerMappingState {
  version: number;
  timeOffsetSeconds: number | null;
  seqOffset: number | null;
  counters: {
    user: number;
    group: number;
    message: number;
    forward: number;
    nickname: number;
    card: number;
    title: number;
    file: number;
    fileId: number;
    url: number;
    maskedDigits: number;
    mfaceKey?: number;
    mfaceEmojiId?: number;
    mfacePackageId?: number;
  };
  users: Record<string, string>;
  groups: Record<string, string>;
  messages: Record<string, string>;
  forwards: Record<string, string>;
  nicknames: Record<string, string>;
  cards: Record<string, string>;
  titles: Record<string, string>;
  files: Record<string, string>;
  fileIds: Record<string, string>;
  urls: Record<string, string>;
  maskedDigits?: Record<string, string>;
  mfaceKeys?: Record<string, string>;
  mfaceEmojiIds?: Record<string, string>;
  mfacePackageIds?: Record<string, string>;
}

export interface AnonymizeFileResult {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly totalLines: number;
  readonly recordCount: number;
  readonly skippedBadLines: number;
  readonly badLineNumbers: readonly number[];
}

export interface CaptureAnonymizerOptions {
  readonly initialState?: AnonymizerMappingState;
  readonly allowNumericKeys?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function indexToAlphaLabel(index: number): string {
  let n = index;
  let result = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}

function unescapeCqValue(value: string): string {
  return value
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&');
}

function escapeCqValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/,/g, '&#44;');
}

function unescapeCqText(value: string): string {
  return value.replace(/&#91;/g, '[').replace(/&#93;/g, ']').replace(/&amp;/g, '&');
}

function escapeCqText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/\[/g, '&#91;').replace(/\]/g, '&#93;');
}

function maskEmailPreservingShape(email: string): string {
  const atIdx = email.indexOf('@');
  if (atIdx === -1) {
    return '*'.repeat(email.length);
  }
  const local = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  const maskedLocal = '*'.repeat(local.length);
  const maskedDomain = domain
    .split('.')
    .map((part) => '*'.repeat(part.length))
    .join('.');
  return `${maskedLocal}@${maskedDomain}`;
}

function makeFixedLengthHexLetters(seedInput: string, length: number): string {
  if (length <= 0) {
    return '';
  }
  const digest = createHash('sha256').update(seedInput).digest('hex');
  const safeLetters = ['a', 'b', 'c', 'd', 'e', 'f'];
  let out = '';
  for (let i = 0; i < length; i += 1) {
    const ch = digest[i % digest.length] ?? 'a';
    if (ch >= '0' && ch <= '9') {
      out += safeLetters[(ch.charCodeAt(0) + i) % safeLetters.length]!;
    } else {
      out += ch;
    }
  }
  return out;
}

function makeFixedLengthHexWithPrefix(
  prefix: string,
  seedInput: string,
  targetLength: number,
): string {
  if (targetLength <= prefix.length) {
    return prefix.slice(0, targetLength);
  }
  return `${prefix}${makeFixedLengthHexLetters(seedInput, targetLength - prefix.length)}`;
}

export function isReservedFakeNumericString(digits: string): boolean {
  if (!NUMERIC_ID_STRING_REGEX.test(digits)) {
    return false;
  }
  if (digits.length === 10) {
    const num = Number(digits);
    if (
      (num >= FAKE_USER_ID_BASE + 1 && num <= FAKE_USER_ID_BASE + 9_999_999) ||
      (num >= FAKE_GROUP_ID_BASE + 1 && num <= FAKE_GROUP_ID_BASE + 9_999_999) ||
      (num >= FAKE_MESSAGE_ID_BASE + 1 && num <= FAKE_MESSAGE_ID_BASE + 9_999_999) ||
      (num >= FAKE_MFACE_ID_BASE + 1 && num <= FAKE_MFACE_ID_BASE + 9_999_999) ||
      (num >= FAKE_MFACE_PKG_BASE + 1 && num <= FAKE_MFACE_PKG_BASE + 9_999_999)
    ) {
      return true;
    }
  }
  if (digits.length >= 10 && digits.startsWith(FAKE_MASKED_DIGITS_PREFIX)) {
    return true;
  }
  return false;
}

function createEmptyMappingState(): AnonymizerMappingState {
  return {
    version: ANONYMIZER_VERSION,
    timeOffsetSeconds: null,
    seqOffset: null,
    counters: {
      user: 0,
      group: 0,
      message: 0,
      forward: 0,
      nickname: 0,
      card: 0,
      title: 0,
      file: 0,
      fileId: 0,
      url: 0,
      maskedDigits: 0,
      mfaceKey: 0,
      mfaceEmojiId: 0,
      mfacePackageId: 0,
    },
    users: {},
    groups: {},
    messages: {},
    forwards: {},
    nicknames: {},
    cards: {},
    titles: {},
    files: {},
    fileIds: {},
    urls: {},
    maskedDigits: {},
    mfaceKeys: {},
    mfaceEmojiIds: {},
    mfacePackageIds: {},
  };
}

export class CaptureAnonymizer {
  private readonly state: AnonymizerMappingState;
  private readonly knownRealLiterals = new Set<string>();
  private readonly allowNumericKeys: ReadonlySet<string>;

  constructor(optionsOrState?: AnonymizerMappingState | CaptureAnonymizerOptions) {
    if (optionsOrState && 'version' in optionsOrState) {
      this.state = structuredClone(optionsOrState);
      this.allowNumericKeys = new Set();
    } else {
      const opts = optionsOrState;
      this.state = opts?.initialState
        ? structuredClone(opts.initialState)
        : createEmptyMappingState();
      this.allowNumericKeys = new Set(opts?.allowNumericKeys ?? []);
    }
  }

  exportMapping(): AnonymizerMappingState {
    return structuredClone(this.state);
  }

  getForbiddenOriginals(): readonly string[] {
    return [...this.knownRealLiterals];
  }

  mapUserId(raw: string | number): string | number {
    const key = normalizeIdentityLiteral(String(raw));
    if (key === 'all' || key === '0' || key.length === 0) {
      return raw;
    }
    this.recordSensitiveLiteral(key);
    let mapped = this.state.users[key];
    if (mapped === undefined) {
      this.state.counters.user += 1;
      mapped = String(FAKE_USER_ID_BASE + this.state.counters.user);
      this.state.users[key] = mapped;
    }
    return typeof raw === 'number' ? Number(mapped) : mapped;
  }

  mapGroupId(raw: string | number): string | number {
    const key = normalizeIdentityLiteral(String(raw));
    if (key === '0' || key.length === 0) {
      return raw;
    }
    this.recordSensitiveLiteral(key);
    let mapped = this.state.groups[key];
    if (mapped === undefined) {
      this.state.counters.group += 1;
      mapped = String(FAKE_GROUP_ID_BASE + this.state.counters.group);
      this.state.groups[key] = mapped;
    }
    return typeof raw === 'number' ? Number(mapped) : mapped;
  }

  mapMessageId(raw: string | number): string | number {
    const key = normalizeIdentityLiteral(String(raw));
    if (key.length === 0) {
      return raw;
    }
    if (NUMERIC_ID_STRING_REGEX.test(key) && key.length >= 5) {
      this.recordSensitiveLiteral(key);
    }
    let mapped = this.state.messages[key];
    if (mapped === undefined) {
      this.state.counters.message += 1;
      if (typeof raw === 'number' || /^-?\d+$/.test(key)) {
        mapped = String(FAKE_MESSAGE_ID_BASE + this.state.counters.message);
      } else {
        mapped = `anon-msg-${String(this.state.counters.message).padStart(4, '0')}`;
      }
      this.state.messages[key] = mapped;
    }
    return typeof raw === 'number' ? Number(mapped) : mapped;
  }

  mapForwardId(raw: string): string {
    if (raw.length === 0) {
      return raw;
    }
    if (NUMERIC_ID_STRING_REGEX.test(raw) && raw.length >= 5) {
      this.recordSensitiveLiteral(raw);
    }
    let mapped = this.state.forwards[raw];
    if (mapped === undefined) {
      this.state.counters.forward += 1;
      mapped = `anon-fwd-${String(this.state.counters.forward).padStart(4, '0')}`;
      this.state.forwards[raw] = mapped;
    }
    return mapped;
  }

  mapNickname(raw: string): string {
    const norm = normalizeIdentityLiteral(raw);
    if (norm.length === 0) {
      return raw;
    }
    // Register both exact raw and normalized lowercase forms so single-char & case variants are tracked.
    this.recordSensitiveLiteral(raw.trim());
    this.recordSensitiveLiteral(norm);
    const lookupKey = norm.toLowerCase();
    let mapped = this.state.nicknames[lookupKey] ?? this.state.nicknames[raw];
    if (mapped === undefined) {
      this.state.counters.nickname += 1;
      mapped = `群友${indexToAlphaLabel(this.state.counters.nickname)}`;
    }
    this.state.nicknames[lookupKey] = mapped;
    return mapped;
  }

  mapCard(raw: string): string {
    const norm = normalizeIdentityLiteral(raw);
    if (norm.length === 0) {
      return raw;
    }
    this.recordSensitiveLiteral(raw.trim());
    this.recordSensitiveLiteral(norm);
    const lookupKey = norm.toLowerCase();
    let mapped = this.state.cards[lookupKey] ?? this.state.cards[raw];
    if (mapped === undefined) {
      this.state.counters.card += 1;
      mapped = `群名片-${indexToAlphaLabel(this.state.counters.card)}`;
    }
    this.state.cards[lookupKey] = mapped;
    return mapped;
  }

  mapTitle(raw: string): string {
    const norm = normalizeIdentityLiteral(raw);
    if (norm.length === 0) {
      return raw;
    }
    this.recordSensitiveLiteral(raw.trim());
    this.recordSensitiveLiteral(norm);
    const lookupKey = norm.toLowerCase();
    let mapped = this.state.titles[lookupKey] ?? this.state.titles[raw];
    if (mapped === undefined) {
      this.state.counters.title += 1;
      mapped = `头衔${indexToAlphaLabel(this.state.counters.title)}`;
    }
    this.state.titles[lookupKey] = mapped;
    return mapped;
  }

  mapFileName(raw: string): string {
    if (raw.length === 0) {
      return raw;
    }
    if (raw.length >= 4) {
      this.recordSensitiveLiteral(raw);
    }
    let mapped = this.state.files[raw];
    if (mapped === undefined) {
      this.state.counters.file += 1;
      const normalizedSep = raw.replace(/\\/g, '/');
      const base = path.posix.basename(normalizedSep);
      const ext = path.posix.extname(base);
      const stem = ext.length > 0 ? base.slice(0, base.length - ext.length) : base;
      const cleanExt = /^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext.toLowerCase() : '';
      if (HEX_HASH_REGEX.test(stem)) {
        mapped = `${makeFixedLengthHexLetters(`file:${this.state.counters.file}:${stem}`, stem.length)}${cleanExt}`;
      } else {
        mapped = `anon_file_${String(this.state.counters.file).padStart(4, '0')}${cleanExt}`;
      }
      this.state.files[raw] = mapped;
    }
    return mapped;
  }

  mapFileId(raw: string): string {
    if (raw.length === 0) {
      return raw;
    }
    if (NUMERIC_ID_STRING_REGEX.test(raw) && raw.length >= 5) {
      this.recordSensitiveLiteral(raw);
    }
    let mapped = this.state.fileIds[raw];
    if (mapped === undefined) {
      this.state.counters.fileId += 1;
      if (UUID_REGEX.test(raw)) {
        const suffix = String(this.state.counters.fileId).padStart(12, 'a').slice(-12);
        mapped = `aaaaaaaa-aaaa-4aaa-aaaa-${suffix}`;
      } else {
        mapped = `anon-fid-${String(this.state.counters.fileId).padStart(4, '0')}`;
      }
      this.state.fileIds[raw] = mapped;
    }
    return mapped;
  }

  mapMfaceKey(raw: string): string {
    if (raw.length === 0) {
      return raw;
    }
    this.recordSensitiveLiteral(raw);
    const store = (this.state.mfaceKeys ??= {});
    let mapped = store[raw];
    if (mapped === undefined) {
      this.state.counters.mfaceKey =
        (this.state.mfaceKeys ? (this.state.counters.mfaceKey ?? 0) : 0) + 1;
      const idx = this.state.counters.mfaceKey;
      if (HEX_TOKEN_REGEX.test(raw) && raw.length >= 8) {
        mapped = makeFixedLengthHexWithPrefix(
          FAKE_MFACE_KEY_HEX_PREFIX,
          `mkey:${idx}:${raw}`,
          raw.length,
        );
      } else {
        mapped = `anon-mkey-${String(idx).padStart(4, '0')}`;
      }
      store[raw] = mapped;
    }
    return mapped;
  }

  mapMfaceEmojiId(raw: string | number): string | number {
    const str = String(raw);
    if (str.length === 0) {
      return raw;
    }
    this.recordSensitiveLiteral(str);
    const store = (this.state.mfaceEmojiIds ??= {});
    let mapped = store[str];
    if (mapped === undefined) {
      this.state.counters.mfaceEmojiId = (this.state.counters.mfaceEmojiId ?? 0) + 1;
      const idx = this.state.counters.mfaceEmojiId;
      if (NUMERIC_ID_STRING_REGEX.test(str)) {
        mapped = String(FAKE_MFACE_ID_BASE + idx);
      } else if (HEX_TOKEN_REGEX.test(str) && str.length >= 8) {
        mapped = makeFixedLengthHexWithPrefix(
          FAKE_MFACE_EMOJI_HEX_PREFIX,
          `emjid:${idx}:${str}`,
          str.length,
        );
      } else {
        mapped = `anon-emj-${String(idx).padStart(4, '0')}`;
      }
      store[str] = mapped;
    }
    return typeof raw === 'number' ? Number(mapped) : mapped;
  }

  mapMfacePackageId(raw: string | number): string | number {
    const str = String(raw);
    if (str.length === 0) {
      return raw;
    }
    if (str.length >= 2) {
      this.recordSensitiveLiteral(str);
    }
    const store = (this.state.mfacePackageIds ??= {});
    let mapped = store[str];
    if (mapped === undefined) {
      this.state.counters.mfacePackageId = (this.state.counters.mfacePackageId ?? 0) + 1;
      const idx = this.state.counters.mfacePackageId;
      if (typeof raw === 'number' || NUMERIC_ID_STRING_REGEX.test(str)) {
        mapped = String(FAKE_MFACE_PKG_BASE + idx);
      } else {
        mapped = `anon-pkg-${String(idx).padStart(4, '0')}`;
      }
      store[str] = mapped;
    }
    return typeof raw === 'number' ? Number(mapped) : mapped;
  }

  mapMediaUrl(rawUrl: string, kind: string, extHint?: string): string {
    if (rawUrl.length === 0) {
      return rawUrl;
    }
    this.recordSensitiveLiteral(rawUrl);
    const cacheKey = `${kind}:${rawUrl}`;
    let mapped = this.state.urls[cacheKey];
    if (mapped === undefined) {
      this.state.counters.url += 1;
      const cleanExt = this.inferSafeExtension(rawUrl, extHint);
      const safeKind = /^[a-z0-9_-]+$/i.test(kind) ? kind.toLowerCase() : 'media';
      mapped = `https://${FAKE_URL_HOST}/onebot11/${safeKind}/item-${String(this.state.counters.url).padStart(4, '0')}${cleanExt}`;
      this.state.urls[cacheKey] = mapped;
    }
    return mapped;
  }

  mapTextUrl(rawUrl: string): string {
    this.recordSensitiveLiteral(rawUrl);
    const cacheKey = `text:${rawUrl}`;
    let mapped = this.state.urls[cacheKey];
    if (mapped === undefined) {
      this.state.counters.url += 1;
      const prefix = `https://${FAKE_URL_HOST}/redacted/u${String(this.state.counters.url).padStart(4, '0')}`;
      if (rawUrl.length > prefix.length + 1) {
        const padLen = rawUrl.length - prefix.length - 1;
        mapped = `${prefix}/${'x'.repeat(padLen)}`;
      } else {
        mapped = prefix;
      }
      this.state.urls[cacheKey] = mapped;
    }
    return mapped;
  }

  mapTimestampSeconds(rawSeconds: number): number {
    if (!Number.isFinite(rawSeconds)) {
      return rawSeconds;
    }
    if (this.state.timeOffsetSeconds === null) {
      this.state.timeOffsetSeconds = ANON_EPOCH_SECONDS - Math.trunc(rawSeconds);
    }
    return Math.trunc(rawSeconds) + this.state.timeOffsetSeconds;
  }

  mapTimestampMillis(rawMillis: number): number {
    if (!Number.isFinite(rawMillis)) {
      return rawMillis;
    }
    if (this.state.timeOffsetSeconds === null) {
      this.state.timeOffsetSeconds = ANON_EPOCH_SECONDS - Math.trunc(rawMillis / 1000);
    }
    return Math.trunc(rawMillis) + this.state.timeOffsetSeconds * 1000;
  }

  mapMessageSeq(raw: number): number {
    if (!Number.isFinite(raw)) {
      return raw;
    }
    if (this.state.seqOffset === null) {
      this.state.seqOffset = 100 - Math.trunc(raw);
    }
    return Math.max(1, Math.trunc(raw) + this.state.seqOffset);
  }

  /**
   * Pre-registers all identity values (user IDs, group IDs, nicknames, cards, titles)
   * inside a single event or frame line before free-text substitution runs so forward
   * references inside `text` or `raw_message` never miss identities appearing later in the tree.
   */
  precollectIdentitiesFromEvent(node: unknown): void {
    if (Array.isArray(node)) {
      for (const item of node) {
        this.precollectIdentitiesFromEvent(item);
      }
      return;
    }
    if (!isRecord(node)) {
      return;
    }

    for (const [k, v] of Object.entries(node)) {
      const lower = k.toLowerCase();
      if (
        (USER_ID_KEYS.has(lower) || lower === 'qq') &&
        (typeof v === 'string' || typeof v === 'number')
      ) {
        this.mapUserId(v);
      } else if (GROUP_ID_KEYS.has(lower) && (typeof v === 'string' || typeof v === 'number')) {
        this.mapGroupId(v);
      } else if (
        (lower === 'nickname' || lower === 'sendername' || lower === 'sender_name') &&
        typeof v === 'string'
      ) {
        this.mapNickname(v);
      } else if (lower === 'card' && typeof v === 'string') {
        this.mapCard(v);
      } else if (lower === 'title' && typeof v === 'string') {
        this.mapTitle(v);
      } else if (
        node['type'] === 'at' &&
        k === 'data' &&
        isRecord(v) &&
        typeof v['name'] === 'string'
      ) {
        this.mapNickname(v['name']);
      } else if (node['type'] === 'node' && k === 'data' && isRecord(v)) {
        if (typeof v['name'] === 'string') {
          this.mapNickname(v['name']);
        }
        this.precollectIdentitiesFromEvent(v);
      } else if (isRecord(v) || Array.isArray(v)) {
        this.precollectIdentitiesFromEvent(v);
      }
    }
  }

  precollectIdentitiesFromCaptureLine(line: string): void {
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) {
        return;
      }
      if (parsed['frameType'] === 'text' && typeof parsed['raw'] === 'string') {
        try {
          const inner: unknown = JSON.parse(parsed['raw']);
          this.precollectIdentitiesFromEvent(inner);
        } catch {
          // Ignore non-JSON raw text
        }
        return;
      }
      this.precollectIdentitiesFromEvent(parsed);
    } catch {
      // Ignore invalid lines during precollection
    }
  }

  anonymizeFreeText(text: string): string {
    if (text.length === 0) {
      return text;
    }

    let result = text;

    // 1. Replace URLs first so query tokens/hosts don't get mangled piecemeal.
    result = result.replace(URL_REGEX, (match) => this.mapTextUrl(match));

    // 2. Replace emails preserving length & domain shape without matching email regex.
    result = result.replace(EMAIL_REGEX, (match) => {
      if (match.toLowerCase().endsWith(`@${FAKE_URL_HOST}`)) {
        return match;
      }
      this.recordSensitiveLiteral(match);
      return maskEmailPreservingShape(match);
    });

    // 3. Replace known real nicknames/cards/titles using the shared NFKC + zero-width +
    //    Unicode case-folded matcher (including single-character nicknames).
    const nameReplacementMap = new Map<string, string>();
    const nameLiterals: string[] = [];
    const registerNameMap = (entries: Record<string, string>): void => {
      for (const [k, v] of Object.entries(entries)) {
        const norm = normalizeIdentityLiteral(k);
        if (norm.length === 0) {
          continue;
        }
        const folded = norm.toLowerCase();
        if (!nameReplacementMap.has(folded)) {
          nameReplacementMap.set(folded, v);
          nameLiterals.push(norm);
        }
      }
    };
    registerNameMap(this.state.cards);
    registerNameMap(this.state.nicknames);
    registerNameMap(this.state.titles);

    if (nameLiterals.length > 0) {
      const literalMatches = findSensitiveLiteralMatches(result, nameLiterals);
      if (literalMatches.length > 0) {
        let rebuilt = '';
        let cursor = 0;
        for (const match of literalMatches) {
          rebuilt += result.slice(cursor, match.start);
          const replacement = nameReplacementMap.get(match.literal.toLowerCase());
          rebuilt += replacement ?? match.raw;
          cursor = match.end;
        }
        rebuilt += result.slice(cursor);
        result = rebuilt;
      }
    }

    // 4. Replace normalized digit runs (NFKC full-width digits + space/hyphen/dot/zero-width separated)
    //    checking known user/group IDs first, then masking remaining 5+ digit runs.
    const digitMatches = findNormalizedDigitSpans(result, 5);
    if (digitMatches.length > 0) {
      let rebuilt = '';
      let cursor = 0;
      for (const match of digitMatches) {
        rebuilt += result.slice(cursor, match.start);
        const collapsed = match.normalizedDigits;

        if (isReservedFakeNumericString(collapsed)) {
          rebuilt += match.raw;
        } else if (this.state.users[collapsed] !== undefined) {
          rebuilt += this.state.users[collapsed];
        } else if (this.state.groups[collapsed] !== undefined) {
          rebuilt += this.state.groups[collapsed];
        } else {
          this.recordSensitiveLiteral(collapsed);
          if (match.raw.trim() !== collapsed) {
            this.recordSensitiveLiteral(match.raw.trim());
          }
          if (collapsed.length >= 10) {
            rebuilt += this.allocateMaskedDigits(collapsed);
          } else {
            rebuilt += '*'.repeat(collapsed.length);
          }
        }
        cursor = match.end;
      }
      rebuilt += result.slice(cursor);
      result = rebuilt;
    }

    return result;
  }

  anonymizeRawMessage(rawMessage: string): string {
    if (rawMessage.length === 0) {
      return rawMessage;
    }
    let out = '';
    let lastIndex = 0;
    CQ_CODE_REGEX.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = CQ_CODE_REGEX.exec(rawMessage)) !== null) {
      if (match.index > lastIndex) {
        const plainPart = unescapeCqText(rawMessage.slice(lastIndex, match.index));
        out += escapeCqText(this.anonymizeFreeText(plainPart));
      }

      const cqType = match[1]!;
      const rawParams = match[2] ?? '';
      const paramPairs: Array<{ key: string; value: string }> = [];
      if (rawParams.length > 0) {
        for (const pair of rawParams.slice(1).split(',')) {
          const eqIdx = pair.indexOf('=');
          if (eqIdx === -1) {
            paramPairs.push({ key: pair, value: '' });
          } else {
            paramPairs.push({
              key: pair.slice(0, eqIdx),
              value: unescapeCqValue(pair.slice(eqIdx + 1)),
            });
          }
        }
      }

      const dataObj: Record<string, unknown> = {};
      for (const { key, value } of paramPairs) {
        dataObj[key] = value;
      }
      const anonData = this.anonymizeSegmentData(cqType, dataObj);
      const renderedParams = paramPairs
        .map(({ key }) => {
          const nextVal = anonData[key];
          if (nextVal === undefined) {
            return key;
          }
          const rendered =
            typeof nextVal === 'string' ||
            typeof nextVal === 'number' ||
            typeof nextVal === 'boolean'
              ? String(nextVal)
              : JSON.stringify(nextVal);
          return `${key}=${escapeCqValue(rendered)}`;
        })
        .join(',');

      out += renderedParams.length > 0 ? `[CQ:${cqType},${renderedParams}]` : `[CQ:${cqType}]`;
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < rawMessage.length) {
      const tailPlain = unescapeCqText(rawMessage.slice(lastIndex));
      out += escapeCqText(this.anonymizeFreeText(tailPlain));
    }
    return out;
  }

  anonymizeOneBotEvent(event: Record<string, unknown>): Record<string, unknown> {
    // Ensure identities inside `sender`, `at`, `node`, `forward` are registered before `text`.
    this.precollectIdentitiesFromEvent(event);
    return this.anonymizeEventOrNodeObject(event);
  }

  private anonymizeEventOrNodeObject(event: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...event };

    for (const key of [
      'self_id',
      'user_id',
      'operator_id',
      'target_id',
      'sender_id',
      'uin',
      'uid',
      'tiny_id',
    ]) {
      const val = out[key];
      if (val !== undefined && (typeof val === 'number' || typeof val === 'string')) {
        out[key] = this.mapUserId(val);
      }
    }
    if (
      out['group_id'] !== undefined &&
      (typeof out['group_id'] === 'number' || typeof out['group_id'] === 'string')
    ) {
      out['group_id'] = this.mapGroupId(out['group_id']);
    }
    if (
      out['message_id'] !== undefined &&
      (typeof out['message_id'] === 'number' || typeof out['message_id'] === 'string')
    ) {
      out['message_id'] = this.mapMessageId(out['message_id']);
    }
    if (
      out['real_id'] !== undefined &&
      (typeof out['real_id'] === 'number' || typeof out['real_id'] === 'string')
    ) {
      out['real_id'] = this.mapMessageId(out['real_id']);
    }
    if (typeof out['message_seq'] === 'number') {
      out['message_seq'] = this.mapMessageSeq(out['message_seq']);
    }
    if (typeof out['real_seq'] === 'string' && /^\d+$/.test(out['real_seq'])) {
      out['real_seq'] = String(this.mapMessageSeq(Number(out['real_seq'])));
    }
    if (typeof out['time'] === 'number') {
      out['time'] = this.mapTimestampSeconds(out['time']);
    }

    // Handle node-level nickname/name/card/title directly on forward nodes as well as `sender`
    if (typeof out['nickname'] === 'string') {
      out['nickname'] = this.mapNickname(out['nickname']);
    }
    if (typeof out['name'] === 'string') {
      out['name'] = this.mapNickname(out['name']);
    }
    if (typeof out['card'] === 'string') {
      out['card'] = this.mapCard(out['card']);
    }
    if (typeof out['title'] === 'string') {
      out['title'] = this.mapTitle(out['title']);
    }
    if (typeof out['senderName'] === 'string') {
      out['senderName'] = this.mapNickname(out['senderName']);
    }
    if (typeof out['sender_name'] === 'string') {
      out['sender_name'] = this.mapNickname(out['sender_name']);
    }

    if (isRecord(out['sender'])) {
      out['sender'] = this.anonymizeSenderObject(out['sender']);
    }

    // Notice-specific fields
    if (isRecord(out['file'])) {
      out['file'] = this.anonymizeNoticeFile(out['file']);
    }
    if (Array.isArray(out['raw_info'])) {
      out['raw_info'] = out['raw_info'].map((item) => this.anonymizeGenericValue('raw_info', item));
    }
    if (typeof out['comment'] === 'string') {
      out['comment'] = this.anonymizeFreeText(out['comment']);
    }
    if (typeof out['flag'] === 'string') {
      out['flag'] = this.mapFileId(out['flag']);
    }

    // Segments (`message` or forward node `content` / `messages`) and `raw_message`
    if (Array.isArray(out['message'])) {
      out['message'] = out['message'].map((seg) => this.anonymizeSegment(seg));
    } else if (typeof out['message'] === 'string') {
      out['message'] = this.anonymizeRawMessage(out['message']);
    }

    if (Array.isArray(out['content'])) {
      out['content'] = this.anonymizeContentArray(out['content']);
    } else if (typeof out['content'] === 'string') {
      out['content'] = this.anonymizeRawMessage(out['content']);
    }

    if (Array.isArray(out['messages'])) {
      out['messages'] = this.anonymizeContentArray(out['messages']);
    }

    if (typeof out['raw_message'] === 'string') {
      out['raw_message'] = this.anonymizeRawMessage(out['raw_message']);
    }

    return out;
  }

  private anonymizeContentArray(items: readonly unknown[]): unknown[] {
    return items.map((item) => {
      if (!isRecord(item)) {
        return this.anonymizeGenericValue('content', item);
      }
      if (typeof item['type'] === 'string') {
        return this.anonymizeSegment(item);
      }
      return this.anonymizeEventOrNodeObject(item);
    });
  }

  anonymizeCaptureLine(line: string): string {
    const parsed: unknown = JSON.parse(line);
    if (!isRecord(parsed)) {
      return line;
    }

    // 1. CaptureFrameRecord wrapper produced by `ir1s capture`
    if (parsed['frameType'] === 'text' && typeof parsed['raw'] === 'string') {
      const record: CaptureFrameRecord = {
        seq: typeof parsed['seq'] === 'number' ? parsed['seq'] : 0,
        receivedAt:
          typeof parsed['receivedAt'] === 'number'
            ? this.mapTimestampMillis(parsed['receivedAt'])
            : 0,
        frameType: 'text',
        ...(parsed['truncated'] === true ? { truncated: true } : {}),
        ...(typeof parsed['originalBytes'] === 'number'
          ? { originalBytes: parsed['originalBytes'] }
          : {}),
        raw: this.anonymizeRawTextPayload(parsed['raw']),
      };
      return JSON.stringify(record);
    }

    if (parsed['frameType'] === 'binary' && typeof parsed['raw'] === 'string') {
      const placeholder = Buffer.from('anon-binary-frame', 'utf8');
      const record: CaptureFrameRecord = {
        seq: typeof parsed['seq'] === 'number' ? parsed['seq'] : 0,
        receivedAt:
          typeof parsed['receivedAt'] === 'number'
            ? this.mapTimestampMillis(parsed['receivedAt'])
            : 0,
        frameType: 'binary',
        encoding: 'base64',
        byteLength: placeholder.byteLength,
        raw: placeholder.toString('base64'),
      };
      return JSON.stringify(record);
    }

    // 2. Direct OneBot 11 event object
    return JSON.stringify(this.anonymizeOneBotEvent(parsed));
  }

  private anonymizeRawTextPayload(rawText: string): string {
    try {
      const inner: unknown = JSON.parse(rawText);
      if (isRecord(inner)) {
        return JSON.stringify(this.anonymizeOneBotEvent(inner));
      }
      return JSON.stringify(this.anonymizeGenericValue('raw', inner));
    } catch {
      return this.anonymizeFreeText(rawText);
    }
  }

  private anonymizeSenderObject(sender: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...sender };
    if (
      out['user_id'] !== undefined &&
      (typeof out['user_id'] === 'number' || typeof out['user_id'] === 'string')
    ) {
      out['user_id'] = this.mapUserId(out['user_id']);
    }
    if (typeof out['nickname'] === 'string') {
      out['nickname'] = this.mapNickname(out['nickname']);
    }
    if (typeof out['card'] === 'string') {
      out['card'] = this.mapCard(out['card']);
    }
    if (typeof out['title'] === 'string') {
      out['title'] = this.mapTitle(out['title']);
    }
    if (typeof out['area'] === 'string' && out['area'].length > 0) {
      out['area'] = '';
    }
    return out;
  }

  private anonymizeNoticeFile(fileObj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = { ...fileObj };
    const extHint = typeof out['name'] === 'string' ? path.posix.extname(out['name']) : undefined;
    if (typeof out['id'] === 'string') {
      out['id'] = this.mapFileId(out['id']);
    }
    if (typeof out['name'] === 'string') {
      out['name'] = this.mapFileName(out['name']);
    }
    if (typeof out['url'] === 'string') {
      out['url'] = this.mapMediaUrl(out['url'], 'file', extHint);
    }
    return out;
  }

  private anonymizeSegment(seg: unknown): unknown {
    if (!isRecord(seg) || typeof seg['type'] !== 'string') {
      return this.anonymizeGenericValue('segment', seg);
    }
    const segType = seg['type'];
    const data = seg['data'];
    if (!isRecord(data)) {
      return { ...seg };
    }
    return {
      ...seg,
      type: segType,
      data: this.anonymizeSegmentData(segType, data),
    };
  }

  private anonymizeSegmentData(
    segType: string,
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = { ...data };

    switch (segType) {
      case 'text': {
        if (typeof out['text'] === 'string') {
          out['text'] = this.anonymizeFreeText(out['text']);
        }
        return out;
      }

      case 'at': {
        if (
          out['qq'] !== undefined &&
          (typeof out['qq'] === 'string' || typeof out['qq'] === 'number')
        ) {
          out['qq'] = this.mapUserId(out['qq']);
        }
        if (typeof out['name'] === 'string') {
          out['name'] = this.mapNickname(out['name']);
        }
        return out;
      }

      case 'reply': {
        if (
          out['id'] !== undefined &&
          (typeof out['id'] === 'string' || typeof out['id'] === 'number')
        ) {
          out['id'] = this.mapMessageId(out['id']);
        }
        return out;
      }

      case 'face': {
        // Preserve face structural fields (`id`, `is_large`, `sub_type`) verbatim.
        return out;
      }

      case 'mface': {
        // Replace identifying market-face tokens (`key`, `emoji_id`, `emoji_package_id`, `url`)
        // with stable fake values while preserving length, char class, and `summary` structure.
        if (typeof out['key'] === 'string') {
          out['key'] = this.mapMfaceKey(out['key']);
        }
        if (
          out['emoji_id'] !== undefined &&
          (typeof out['emoji_id'] === 'string' || typeof out['emoji_id'] === 'number')
        ) {
          out['emoji_id'] = this.mapMfaceEmojiId(out['emoji_id']);
        }
        if (
          out['emoji_package_id'] !== undefined &&
          (typeof out['emoji_package_id'] === 'string' ||
            typeof out['emoji_package_id'] === 'number')
        ) {
          out['emoji_package_id'] = this.mapMfacePackageId(out['emoji_package_id']);
        }
        if (typeof out['url'] === 'string') {
          out['url'] = this.mapMediaUrl(out['url'], 'mface', '.gif');
        }
        if (typeof out['summary'] === 'string') {
          out['summary'] = this.anonymizeFreeText(out['summary']);
        }
        return out;
      }

      case 'image':
      case 'video':
      case 'record':
      case 'file': {
        const extHint =
          typeof out['file'] === 'string'
            ? path.posix.extname(out['file'].replace(/\\/g, '/'))
            : undefined;
        if (typeof out['file'] === 'string') {
          out['file'] = this.mapFileName(out['file']);
        }
        if (typeof out['url'] === 'string') {
          out['url'] = this.mapMediaUrl(out['url'], segType, extHint);
        }
        if (typeof out['path'] === 'string') {
          const mappedName =
            typeof out['file'] === 'string'
              ? out['file']
              : this.mapFileName(path.posix.basename(out['path'].replace(/\\/g, '/')));
          out['path'] = `/anon-cache/${mappedName}`;
        }
        if (typeof out['file_id'] === 'string') {
          out['file_id'] = this.mapFileId(out['file_id']);
        }
        if (typeof out['summary'] === 'string') {
          out['summary'] = this.anonymizeFreeText(out['summary']);
        }
        // Preserve structural fields: `sub_type`, `subType`, `file_size`, etc.
        return out;
      }

      case 'node': {
        return this.anonymizeEventOrNodeObject(out);
      }

      case 'forward': {
        if (
          out['id'] !== undefined &&
          (typeof out['id'] === 'string' || typeof out['id'] === 'number')
        ) {
          out['id'] = this.mapForwardId(String(out['id']));
        }
        if (Array.isArray(out['content'])) {
          out['content'] = this.anonymizeContentArray(out['content']);
        }
        if (Array.isArray(out['messages'])) {
          out['messages'] = this.anonymizeContentArray(out['messages']);
        }
        return out;
      }

      case 'json': {
        if (typeof out['data'] === 'string') {
          out['data'] = this.anonymizeJsonStringPayload(out['data']);
        } else if (isRecord(out['data'])) {
          out['data'] = this.anonymizeGenericValue('json', out['data']);
        }
        return out;
      }

      default: {
        for (const [k, v] of Object.entries(out)) {
          out[k] = this.anonymizeGenericValue(k, v);
        }
        return out;
      }
    }
  }

  private anonymizeJsonStringPayload(jsonText: string): string {
    try {
      const parsed: unknown = JSON.parse(jsonText);
      const anonymized = this.anonymizeGenericValue('json', parsed);
      return JSON.stringify(anonymized);
    } catch {
      return this.anonymizeFreeText(jsonText);
    }
  }

  private anonymizeGenericValue(key: string, value: unknown): unknown {
    if (typeof value === 'string') {
      const lowerKey = key.toLowerCase();
      if (USER_ID_KEYS.has(lowerKey)) {
        return this.mapUserId(value);
      }
      if (GROUP_ID_KEYS.has(lowerKey)) {
        return this.mapGroupId(value);
      }
      if (MESSAGE_ID_KEYS.has(lowerKey)) {
        return this.mapMessageId(value);
      }
      if (
        lowerKey === 'nickname' ||
        lowerKey === 'name' ||
        lowerKey === 'sendername' ||
        lowerKey === 'sender_name'
      ) {
        return this.mapNickname(value);
      }
      if (lowerKey === 'card') {
        return this.mapCard(value);
      }
      if (lowerKey === 'title') {
        return this.mapTitle(value);
      }
      if (URL_KEYS.has(lowerKey)) {
        return this.mapMediaUrl(value, 'media');
      }
      if (PATH_KEYS.has(lowerKey)) {
        return `/anon-cache/${this.mapFileName(path.posix.basename(value.replace(/\\/g, '/')))}`;
      }
      if (FILE_ID_KEYS.has(lowerKey)) {
        return this.mapFileId(value);
      }
      if (FREE_TEXT_KEYS.has(lowerKey) || lowerKey === 'txt' || lowerKey === 'raw') {
        return this.anonymizeFreeText(value);
      }
      return this.anonymizeFreeText(value);
    }

    if (typeof value === 'number') {
      const lowerKey = key.toLowerCase();
      if (USER_ID_KEYS.has(lowerKey)) {
        return this.mapUserId(value);
      }
      if (GROUP_ID_KEYS.has(lowerKey)) {
        return this.mapGroupId(value);
      }
      if (MESSAGE_ID_KEYS.has(lowerKey)) {
        return this.mapMessageId(value);
      }
      if (lowerKey === 'time') {
        return this.mapTimestampSeconds(value);
      }
      // Explicitly allowlisted unknown numeric keys stay untouched; unallowlisted unknown 5-11 digit
      // numbers are intentionally left for self-check to reject with a `--allow-numeric-key` hint.
      if (this.allowNumericKeys.has(key)) {
        return value;
      }
      return value;
    }

    if (Array.isArray(value)) {
      return value.map((item) => this.anonymizeGenericValue(key, item));
    }

    if (isRecord(value)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = this.anonymizeGenericValue(k, v);
      }
      return out;
    }

    return value;
  }

  private allocateMaskedDigits(rawDigits: string): string {
    const map = (this.state.maskedDigits ??= {});
    const existing = map[rawDigits];
    if (existing !== undefined) {
      return existing;
    }
    this.state.counters.maskedDigits += 1;
    const seqStr = String(this.state.counters.maskedDigits);
    const bodyLen = Math.max(1, rawDigits.length - FAKE_MASKED_DIGITS_PREFIX.length);
    const padded = seqStr.padStart(bodyLen, '0').slice(-bodyLen);
    const masked = `${FAKE_MASKED_DIGITS_PREFIX}${padded}`;
    map[rawDigits] = masked;
    return masked;
  }

  private inferSafeExtension(rawUrl: string, extHint?: string): string {
    if (extHint && /^\.[A-Za-z0-9]{1,8}$/.test(extHint)) {
      return extHint.toLowerCase();
    }
    try {
      const parsed = new URL(rawUrl);
      const ext = path.posix.extname(parsed.pathname);
      if (/^\.[A-Za-z0-9]{1,8}$/.test(ext)) {
        return ext.toLowerCase();
      }
    } catch {
      // Ignore URL parse error
    }
    return '.bin';
  }

  private recordSensitiveLiteral(literal: string): void {
    const trimmed = literal.trim();
    if (trimmed.length === 0 || trimmed === 'all' || trimmed === '0') {
      return;
    }
    this.knownRealLiterals.add(trimmed);
  }
}

export function formatCaptureAnonHeader(sourceName: string): string {
  const safeBase = path.basename(sourceName);
  return `# source: ${safeBase} | anonymized-by: ${APP_NAME} capture-anon v${ANONYMIZER_VERSION}`;
}

export function isCaptureCommentLine(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith('#') || trimmed.startsWith('//');
}

export async function loadAnonymizerMapping(
  filePath: string,
): Promise<AnonymizerMappingState | undefined> {
  try {
    const content = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(content);
    if (
      !isRecord(parsed) ||
      (parsed['version'] !== ANONYMIZER_VERSION && parsed['version'] !== 1)
    ) {
      throw new Error(`无效的映射表文件格式或版本: ${filePath}`);
    }
    return parsed as unknown as AnonymizerMappingState;
  } catch (error: unknown) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT'
    ) {
      return undefined;
    }
    throw error;
  }
}

export async function anonymizeCaptureFile(options: {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly anonymizer: CaptureAnonymizer;
  readonly sourceLabel?: string;
  readonly skipBadLines?: boolean;
}): Promise<AnonymizeFileResult> {
  const content = await readFile(options.inputPath, 'utf8');
  const lines = content.split(/\r?\n/);

  // Pass 1: pre-collect all identities across all valid lines so early lines that mention
  // a user before that user appears as sender/at still get anonymized consistently.
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || isCaptureCommentLine(trimmed)) {
      continue;
    }
    options.anonymizer.precollectIdentitiesFromCaptureLine(trimmed);
  }

  const outputLines: string[] = [
    formatCaptureAnonHeader(options.sourceLabel ?? path.basename(options.inputPath)),
  ];

  let recordCount = 0;
  let skippedBadLines = 0;
  const badLineNumbers: number[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || isCaptureCommentLine(trimmed)) {
      continue;
    }
    try {
      outputLines.push(options.anonymizer.anonymizeCaptureLine(trimmed));
      recordCount += 1;
    } catch (error: unknown) {
      if (options.skipBadLines) {
        skippedBadLines += 1;
        badLineNumbers.push(i + 1);
        continue;
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`${options.inputPath} 第 ${i + 1} 行解析或匿名化失败: ${msg}`, {
        cause: error,
      });
    }
  }

  await mkdir(path.dirname(options.outputPath), { recursive: true });
  await writeFile(options.outputPath, `${outputLines.join('\n')}\n`, 'utf8');
  await stat(options.outputPath);

  return {
    inputPath: options.inputPath,
    outputPath: options.outputPath,
    totalLines: lines.length,
    recordCount,
    skippedBadLines,
    badLineNumbers,
  };
}
