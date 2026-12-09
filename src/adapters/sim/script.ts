import { readFile } from 'node:fs/promises';
import type { GroupSendabilityStatus } from '../../core/adapter.js';
import { isSegment, type ChatSender, type Segment } from '../../core/events.js';

export type SimScriptEventType =
  'message.created' | 'message.recalled' | 'message.updated' | 'group.sendabilityChanged';

export interface SimScriptEntry {
  event?: SimScriptEventType;
  nickname?: string;
  userId?: string;
  card?: string;
  sender?: Partial<ChatSender>;
  text?: string;
  segments?: Segment[];
  delayMs?: number;
  intervalMs?: number;
  groupId?: string;
  messageId?: string;
  replyToMessageId?: string;
  timestamp?: number;
  isSelf?: boolean;
  isBot?: boolean;
  isHistoryBackfill?: boolean;
  revision?: number;
  operatorId?: string;
  status?: GroupSendabilityStatus;
  reason?: string;
  mutedUntil?: number;
}

const VALID_EVENT_TYPES: readonly SimScriptEventType[] = [
  'message.created',
  'message.recalled',
  'message.updated',
  'group.sendabilityChanged',
];

const VALID_SENDABILITY_STATUSES: readonly GroupSendabilityStatus[] = [
  'sendable',
  'muted',
  'removed',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertOptionalString(
  obj: Record<string, unknown>,
  field: string,
  lineNumber: number,
): string | undefined {
  const value = obj[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid JSONL script line ${lineNumber}: "${field}" must be a string`);
  }
  return value;
}

function assertOptionalBoolean(
  obj: Record<string, unknown>,
  field: string,
  lineNumber: number,
): boolean | undefined {
  const value = obj[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid JSONL script line ${lineNumber}: "${field}" must be a boolean`);
  }
  return value;
}

function assertOptionalNonNegativeNumber(
  obj: Record<string, unknown>,
  field: string,
  lineNumber: number,
): number | undefined {
  const value = obj[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(
      `Invalid JSONL script line ${lineNumber}: "${field}" must be a non-negative finite number`,
    );
  }
  return value;
}

function assertOptionalFiniteNumber(
  obj: Record<string, unknown>,
  field: string,
  lineNumber: number,
): number | undefined {
  const value = obj[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid JSONL script line ${lineNumber}: "${field}" must be a finite number`);
  }
  return value;
}

function parseSender(rawSender: unknown, lineNumber: number): Partial<ChatSender> | undefined {
  if (rawSender === undefined) {
    return undefined;
  }
  if (!isRecord(rawSender)) {
    throw new Error(`Invalid JSONL script line ${lineNumber}: "sender" must be an object`);
  }
  const userId = assertOptionalString(rawSender, 'userId', lineNumber);
  const nickname = assertOptionalString(rawSender, 'nickname', lineNumber);
  const card = assertOptionalString(rawSender, 'card', lineNumber);
  const isBot = assertOptionalBoolean(rawSender, 'isBot', lineNumber);
  return {
    ...(userId !== undefined ? { userId } : {}),
    ...(nickname !== undefined ? { nickname } : {}),
    ...(card !== undefined ? { card } : {}),
    ...(isBot !== undefined ? { isBot } : {}),
  };
}

export function parseJsonlScript(content: string): SimScriptEntry[] {
  const lines = content.split(/\r?\n/);
  const entries: SimScriptEntry[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const rawLine = lines[i]?.trim() ?? '';
    if (rawLine.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid JSON at script line ${lineNumber}: ${detail}`, { cause: error });
    }

    if (!isRecord(parsed)) {
      throw new Error(`Invalid JSONL script line ${lineNumber}: entry must be a JSON object`);
    }

    const rawEvent = assertOptionalString(parsed, 'event', lineNumber);
    let event: SimScriptEventType = 'message.created';
    if (rawEvent !== undefined) {
      if (!VALID_EVENT_TYPES.includes(rawEvent as SimScriptEventType)) {
        throw new Error(`Invalid JSONL script line ${lineNumber}: unknown event "${rawEvent}"`);
      }
      event = rawEvent as SimScriptEventType;
    }

    const nickname = assertOptionalString(parsed, 'nickname', lineNumber);
    const userId = assertOptionalString(parsed, 'userId', lineNumber);
    const card = assertOptionalString(parsed, 'card', lineNumber);
    const sender = parseSender(parsed['sender'], lineNumber);
    const text = assertOptionalString(parsed, 'text', lineNumber);
    const delayMs = assertOptionalNonNegativeNumber(parsed, 'delayMs', lineNumber);
    const intervalMs = assertOptionalNonNegativeNumber(parsed, 'intervalMs', lineNumber);
    const groupId = assertOptionalString(parsed, 'groupId', lineNumber);
    const messageId = assertOptionalString(parsed, 'messageId', lineNumber);
    const replyToMessageId = assertOptionalString(parsed, 'replyToMessageId', lineNumber);
    const timestamp = assertOptionalFiniteNumber(parsed, 'timestamp', lineNumber);
    const isSelf = assertOptionalBoolean(parsed, 'isSelf', lineNumber);
    const isBot = assertOptionalBoolean(parsed, 'isBot', lineNumber);
    const isHistoryBackfill = assertOptionalBoolean(parsed, 'isHistoryBackfill', lineNumber);
    const revision = assertOptionalFiniteNumber(parsed, 'revision', lineNumber);
    const operatorId = assertOptionalString(parsed, 'operatorId', lineNumber);
    const rawStatus = assertOptionalString(parsed, 'status', lineNumber);
    const reason = assertOptionalString(parsed, 'reason', lineNumber);
    const mutedUntil = assertOptionalFiniteNumber(parsed, 'mutedUntil', lineNumber);

    let segments: Segment[] | undefined;
    if (parsed['segments'] !== undefined) {
      const rawSegments = parsed['segments'];
      if (!Array.isArray(rawSegments) || !rawSegments.every((item) => isSegment(item))) {
        throw new Error(
          `Invalid JSONL script line ${lineNumber}: "segments" must be an array of valid Segment objects`,
        );
      }
      segments = rawSegments;
    }

    if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
      throw new Error(
        `Invalid JSONL script line ${lineNumber}: "revision" must be a safe integer >= 1`,
      );
    }

    if (event === 'message.created') {
      if (text === undefined && (segments === undefined || segments.length === 0)) {
        throw new Error(
          `Invalid JSONL script line ${lineNumber}: must provide "text" or non-empty "segments"`,
        );
      }
    } else if (event === 'message.recalled') {
      if (messageId === undefined || messageId.length === 0) {
        throw new Error(
          `Invalid JSONL script line ${lineNumber}: "message.recalled" requires "messageId"`,
        );
      }
    } else if (event === 'message.updated') {
      if (messageId === undefined || messageId.length === 0) {
        throw new Error(
          `Invalid JSONL script line ${lineNumber}: "message.updated" requires "messageId"`,
        );
      }
      if (text === undefined && (segments === undefined || segments.length === 0)) {
        throw new Error(
          `Invalid JSONL script line ${lineNumber}: "message.updated" must provide "text" or non-empty "segments"`,
        );
      }
    } else if (event === 'group.sendabilityChanged') {
      if (
        rawStatus === undefined ||
        !VALID_SENDABILITY_STATUSES.includes(rawStatus as GroupSendabilityStatus)
      ) {
        throw new Error(
          `Invalid JSONL script line ${lineNumber}: "group.sendabilityChanged" requires valid "status" (sendable|muted|removed)`,
        );
      }
    }

    entries.push({
      ...(rawEvent !== undefined ? { event } : {}),
      ...(nickname !== undefined ? { nickname } : {}),
      ...(userId !== undefined ? { userId } : {}),
      ...(card !== undefined ? { card } : {}),
      ...(sender !== undefined ? { sender } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(segments !== undefined ? { segments } : {}),
      ...(delayMs !== undefined ? { delayMs } : {}),
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(replyToMessageId !== undefined ? { replyToMessageId } : {}),
      ...(timestamp !== undefined ? { timestamp } : {}),
      ...(isSelf !== undefined ? { isSelf } : {}),
      ...(isBot !== undefined ? { isBot } : {}),
      ...(isHistoryBackfill !== undefined ? { isHistoryBackfill } : {}),
      ...(revision !== undefined ? { revision } : {}),
      ...(operatorId !== undefined ? { operatorId } : {}),
      ...(rawStatus !== undefined ? { status: rawStatus as GroupSendabilityStatus } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(mutedUntil !== undefined ? { mutedUntil } : {}),
    });
  }

  return entries;
}

export async function loadJsonlScriptFile(filePath: string): Promise<SimScriptEntry[]> {
  const content = await readFile(filePath, 'utf8');
  return parseJsonlScript(content);
}
