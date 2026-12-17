export type Platform = 'onebot11' | 'qqbot' | 'sim';

export interface TextSegment {
  type: 'text';
  text: string;
  raw?: unknown;
}

export interface AtSegment {
  type: 'at';
  /** Target user ID (QQ number / member_openid), or 'all' for @all. */
  userId: string;
  /** Optional display name resolved from group card or mentions metadata. */
  name?: string;
  raw?: unknown;
}

export interface ImageSegment {
  type: 'image';
  /** Download URL (may expire in ~1h on QQ platforms). */
  url?: string;
  /** Protocol file identifier (OneBot file field) or local file reference. */
  file?: string;
  /** Original filename if provided (e.g. Official QQ Bot attachment.filename). */
  filename?: string;
  /** MIME content type (e.g. Official QQ Bot attachment.content_type). */
  contentType?: string;
  width?: number;
  height?: number;
  size?: number;
  /** OneBot / LLBot sub_type (e.g. 0/'normal' for normal image, 1/'sticker' for meme). */
  subType?: string | number;
  summary?: string;
  /** Local cached file path after download or from sim [img:path]. */
  localPath?: string;
  raw?: unknown;
}

export type StickerSourceKind = 'image_sticker' | 'market_face' | 'local';

export interface StickerSegment {
  type: 'sticker';
  url?: string;
  file?: string;
  localPath?: string;
  contentType?: string;
  width?: number;
  height?: number;
  size?: number;
  /** Original sub_type when normalized from OneBot image sticker or mface. */
  subType?: string | number;
  sourceKind?: StickerSourceKind;
  /** Market face (商城表情) emoji ID. */
  emojiId?: string;
  /** Market face (商城表情) package ID. */
  packageId?: string;
  /** Market face (商城表情) encryption key. */
  key?: string;
  /** Alt text / summary such as '[害羞]'. */
  summary?: string;
  raw?: unknown;
}

export interface FaceSegment {
  type: 'face';
  /** QQ system face ID normalized to string. */
  faceId: string;
  name?: string;
  /** True for large/super QQ faces (e.g. LLBot face.is_large). */
  isLarge?: boolean;
  raw?: unknown;
}

export interface ReplySegment {
  type: 'reply';
  messageId: string;
  raw?: unknown;
}

export interface ForwardNode {
  senderId?: string;
  senderName?: string;
  timestamp?: number;
  segments: Segment[];
  raw?: unknown;
}

export interface ForwardSegment {
  type: 'forward';
  /** Forward message container ID for lazy expansion (e.g. OneBot forward.id). */
  forwardId?: string;
  /** Inline or resolved forwarded message nodes. */
  nodes?: ForwardNode[];
  raw?: unknown;
}

export interface UnknownSegment {
  type: 'unknown';
  originalType?: string;
  raw: unknown;
}

export type Segment =
  | TextSegment
  | AtSegment
  | ImageSegment
  | StickerSegment
  | FaceSegment
  | ReplySegment
  | ForwardSegment
  | UnknownSegment;

export const DEFAULT_SENDER_NICKNAME = '';

export interface ChatSender {
  userId: string;
  /** Sender nickname; normalized to DEFAULT_SENDER_NICKNAME ('') when omitted by platform. */
  nickname?: string;
  card?: string;
  /** True when the platform identifies the sender as another bot account (e.g. QQ Bot author.bot). */
  isBot?: boolean;
}

export interface NormalizedChatSender {
  userId: string;
  nickname: string;
  card?: string;
  isBot?: boolean;
}

export interface ChatMessage {
  platform: Platform;
  groupId: string;
  messageId: string;
  sender: ChatSender;
  /** Unix epoch timestamp in milliseconds. */
  timestamp: number;
  segments: Segment[];
  replyToMessageId?: string;
  isSelf: boolean;
  personaVersion?: string;
  sessionGeneration?: number;
  /** True when message comes from history backfill rather than real-time stream. */
  isHistoryBackfill?: boolean;
  /** Monotonically increasing revision number when edited (defaults to 1). */
  revision?: number;
  /** True when the message has been recalled (tombstone). */
  recalled?: boolean;
  /** Unix epoch timestamp in milliseconds when recalled. */
  recalledAt?: number;
  /** Operator user ID who recalled the message, if available. */
  recalledBy?: string;
}

export interface OutgoingMessage {
  segments: Segment[];
  /** UI quote/reply target message ID (separate from protocol passiveToken). */
  replyTo?: string;
  /** Protocol-level passive reply token when adapter requires passive-only mode. */
  passiveToken?: string;
  /** Optional stable idempotency key per planned message segment for M1-8 scheduler. */
  idempotencyKey?: string;
  /** True only for explicit directed interaction commands (requires verified target). */
  interaction?: boolean;
}

const VALID_PLATFORMS: readonly Platform[] = ['onebot11', 'qqbot', 'sim'];
const VALID_STICKER_KINDS: readonly StickerSourceKind[] = ['image_sticker', 'market_face', 'local'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string';
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function isOptionalPositiveInteger(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1)
  );
}

function isOptionalNonNegativeInteger(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
  );
}

function isOptionalBoolean(value: unknown): value is boolean | undefined {
  return value === undefined || typeof value === 'boolean';
}

function isOptionalStringOrNumber(value: unknown): value is string | number | undefined {
  return (
    value === undefined ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

export function isPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && VALID_PLATFORMS.includes(value as Platform);
}

function isForwardNode(value: unknown): value is ForwardNode {
  if (!isRecord(value)) {
    return false;
  }
  if (
    !isOptionalString(value['senderId']) ||
    !isOptionalString(value['senderName']) ||
    !isOptionalFiniteNumber(value['timestamp'])
  ) {
    return false;
  }
  const segments = value['segments'];
  return Array.isArray(segments) && segments.every((item) => isSegment(item));
}

export function isSegment(value: unknown): value is Segment {
  if (!isRecord(value) || typeof value['type'] !== 'string') {
    return false;
  }

  switch (value['type']) {
    case 'text':
      return typeof value['text'] === 'string';
    case 'at':
      return typeof value['userId'] === 'string' && isOptionalString(value['name']);
    case 'image':
      return (
        isOptionalString(value['url']) &&
        isOptionalString(value['file']) &&
        isOptionalString(value['filename']) &&
        isOptionalString(value['contentType']) &&
        isOptionalFiniteNumber(value['width']) &&
        isOptionalFiniteNumber(value['height']) &&
        isOptionalFiniteNumber(value['size']) &&
        isOptionalStringOrNumber(value['subType']) &&
        isOptionalString(value['summary']) &&
        isOptionalString(value['localPath'])
      );
    case 'sticker':
      return (
        isOptionalString(value['url']) &&
        isOptionalString(value['file']) &&
        isOptionalString(value['localPath']) &&
        isOptionalString(value['contentType']) &&
        isOptionalFiniteNumber(value['width']) &&
        isOptionalFiniteNumber(value['height']) &&
        isOptionalFiniteNumber(value['size']) &&
        isOptionalStringOrNumber(value['subType']) &&
        (value['sourceKind'] === undefined ||
          (typeof value['sourceKind'] === 'string' &&
            VALID_STICKER_KINDS.includes(value['sourceKind'] as StickerSourceKind))) &&
        isOptionalString(value['emojiId']) &&
        isOptionalString(value['packageId']) &&
        isOptionalString(value['key']) &&
        isOptionalString(value['summary'])
      );
    case 'face':
      return (
        typeof value['faceId'] === 'string' &&
        isOptionalString(value['name']) &&
        isOptionalBoolean(value['isLarge'])
      );
    case 'reply':
      return typeof value['messageId'] === 'string';
    case 'forward':
      return (
        isOptionalString(value['forwardId']) &&
        (value['nodes'] === undefined ||
          (Array.isArray(value['nodes']) && value['nodes'].every((node) => isForwardNode(node))))
      );
    case 'unknown':
      return isOptionalString(value['originalType']) && 'raw' in value;
    default:
      return false;
  }
}

export function isChatMessage(value: unknown): value is ChatMessage {
  if (!isRecord(value)) {
    return false;
  }

  const sender = value['sender'];
  if (
    !isRecord(sender) ||
    typeof sender['userId'] !== 'string' ||
    !isOptionalString(sender['nickname']) ||
    !isOptionalString(sender['card']) ||
    !isOptionalBoolean(sender['isBot'])
  ) {
    return false;
  }

  const segments = value['segments'];

  return (
    isPlatform(value['platform']) &&
    typeof value['groupId'] === 'string' &&
    typeof value['messageId'] === 'string' &&
    typeof value['timestamp'] === 'number' &&
    Number.isFinite(value['timestamp']) &&
    Array.isArray(segments) &&
    segments.every((seg) => isSegment(seg)) &&
    isOptionalString(value['replyToMessageId']) &&
    typeof value['isSelf'] === 'boolean' &&
    isOptionalString(value['personaVersion']) &&
    isOptionalNonNegativeInteger(value['sessionGeneration']) &&
    isOptionalBoolean(value['isHistoryBackfill']) &&
    isOptionalPositiveInteger(value['revision']) &&
    isOptionalBoolean(value['recalled']) &&
    isOptionalFiniteNumber(value['recalledAt']) &&
    isOptionalString(value['recalledBy'])
  );
}

export function extractPlainText(segments: readonly Segment[]): string {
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
        parts.push(segment.summary ?? '[图片]');
        break;
      case 'sticker':
        parts.push(segment.summary ?? '[表情包]');
        break;
      case 'face':
        parts.push(segment.name ? `[表情:${segment.name}]` : `[表情:${segment.faceId}]`);
        break;
      case 'reply':
        break;
      case 'forward':
        parts.push('[聊天记录]');
        break;
      case 'unknown':
        parts.push(segment.originalType ? `[${segment.originalType}]` : '[未知消息]');
        break;
    }
  }

  return parts.join(' ').trim();
}

export function serializeSegments(segments: readonly Segment[]): string {
  return JSON.stringify(segments);
}

export function deserializeSegments(json: string): Segment[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || !parsed.every((item) => isSegment(item))) {
    throw new Error('Invalid segments JSON payload');
  }
  return parsed;
}

export function normalizeChatSender(sender: ChatSender): NormalizedChatSender {
  return {
    userId: sender.userId,
    nickname: sender.nickname ?? DEFAULT_SENDER_NICKNAME,
    ...(sender.card !== undefined ? { card: sender.card } : {}),
    ...(sender.isBot !== undefined ? { isBot: sender.isBot } : {}),
  };
}

export function normalizeChatMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    sender: normalizeChatSender(message.sender),
  };
}

export function abbreviateUserId(userId: string): string {
  const chars = Array.from(userId);
  if (chars.length <= 12) {
    return userId;
  }
  return `${chars.slice(0, 6).join('')}...${chars.slice(-4).join('')}`;
}

const INVISIBLE_DISPLAY_CHARS_PATTERN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const HEX_32_DISPLAY_PATTERN = /^(?:[@＠]\s*)?[0-9a-f]{32}$/i;
const HEX_LONG_DISPLAY_PATTERN = /^(?:[@＠]\s*)?[0-9a-f]{16,}$/i;
const ROBOT_MSG_ID_DISPLAY_PATTERN = /^(?:[@＠]\s*)?ROBOT\d+\.\d+_/i;
const CONTROL_IN_DISPLAY_NAME_PATTERN =
  /[<>＜＞]|&(?:lt|gt|commat);|&#(?:x[0-9a-f]+|\d+);|\[CQ:|qqbot-[a-z-]+|https?:\/\/|http:\/\/|qqbot-media:\/\//i;
const RESERVED_DISPLAY_TOKENS = new Set([
  'all',
  'everyone',
  '全体',
  '全体成员',
  '所有人',
  '未知用户',
]);

export function isIdShapedDisplayName(rawName: string | undefined, userId?: string): boolean {
  if (typeof rawName !== 'string') {
    return true;
  }
  const clean = rawName.toWellFormed().replace(INVISIBLE_DISPLAY_CHARS_PATTERN, '').trim();
  if (clean.length === 0) {
    return true;
  }
  const cleanWithoutAt = clean.replace(/^[@＠]+/, '').trim();
  if (userId !== undefined) {
    const cleanUid = userId.trim();
    if (cleanUid.length > 0) {
      const uidLower = cleanUid.toLowerCase();
      if (clean.toLowerCase() === uidLower || cleanWithoutAt.toLowerCase() === uidLower) {
        return true;
      }
      if (/^[0-9a-f]{32}$/i.test(cleanUid) && clean.toLowerCase().includes(uidLower)) {
        return true;
      }
      const abbr = abbreviateUserId(cleanUid);
      if (clean === abbr || cleanWithoutAt === abbr) {
        return true;
      }
    }
  }
  if (HEX_32_DISPLAY_PATTERN.test(clean) || ROBOT_MSG_ID_DISPLAY_PATTERN.test(clean)) {
    return true;
  }
  return false;
}

/**
 * Validates whether `rawName` is a trustworthy human-readable display name rather than
 * an echoed raw ID, 32-hex OpenID, control tag, or `@all` spoofing token.
 */
export function isReliableDisplayName(
  rawName: string | undefined,
  userId?: string,
): string | undefined {
  if (typeof rawName !== 'string') {
    return undefined;
  }
  const clean = rawName
    .toWellFormed()
    .replace(INVISIBLE_DISPLAY_CHARS_PATTERN, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length === 0) {
    return undefined;
  }
  if (isIdShapedDisplayName(clean, userId) || HEX_LONG_DISPLAY_PATTERN.test(clean)) {
    return undefined;
  }
  if (CONTROL_IN_DISPLAY_NAME_PATTERN.test(clean)) {
    return undefined;
  }
  const lowerNoAt = clean
    .replace(/^[@＠]+/, '')
    .trim()
    .toLowerCase();
  if (RESERVED_DISPLAY_TOKENS.has(clean.toLowerCase()) || RESERVED_DISPLAY_TOKENS.has(lowerNoAt)) {
    return undefined;
  }
  return clean;
}

export function formatSenderDisplayName(sender: ChatSender): string {
  const card = sender.card?.trim();
  if (card && card.length > 0 && !isIdShapedDisplayName(card, sender.userId)) {
    return card;
  }
  const nickname = sender.nickname?.trim();
  if (nickname && nickname.length > 0 && !isIdShapedDisplayName(nickname, sender.userId)) {
    return nickname;
  }
  return abbreviateUserId(sender.userId);
}

export function serializeChatMessage(message: ChatMessage): string {
  return JSON.stringify(normalizeChatMessage(message));
}

export function deserializeChatMessage(json: string): ChatMessage {
  const parsed: unknown = JSON.parse(json);
  if (!isChatMessage(parsed)) {
    throw new Error('Invalid ChatMessage JSON payload');
  }
  return normalizeChatMessage(parsed);
}
