import { readFileSync } from 'node:fs';
import type { Target } from './scorer.js';

export interface ReplaySender {
  readonly userId: string;
  readonly nickname: string;
}

export type ReplaySegment =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'at'; readonly userId: string; readonly name?: string };

export interface ReplayMessageEvent {
  readonly kind: 'message';
  readonly atMs: number;
  readonly platform: string;
  readonly groupId: string;
  readonly messageId: string;
  readonly sender: ReplaySender;
  readonly isSelf: boolean;
  readonly segments: readonly ReplaySegment[];
  readonly replyToMessageId?: string;
}

export interface ReplayRecallEvent {
  readonly kind: 'recall';
  readonly atMs: number;
  readonly platform: string;
  readonly groupId: string;
  readonly messageId: string;
  readonly recalledBy: string;
}

export type ReplayEvent = ReplayMessageEvent | ReplayRecallEvent;

export interface ReplayPersona {
  readonly name: string;
  readonly interests: readonly string[];
  readonly taboos: readonly string[];
}

export interface ReplayScenario {
  readonly id: string;
  readonly title: string;
  readonly categories: readonly string[];
  readonly persona?: ReplayPersona;
  readonly events: readonly ReplayEvent[];
  readonly decisionPoints: readonly ReplayDecisionPoint[];
}

export interface ReplayDecisionPoint {
  readonly id: string;
  readonly atMs: number;
  readonly target: Target;
}

export interface ReplayInput {
  readonly version: number;
  readonly benchmark: string;
  readonly baseTimestampMs: number;
  readonly scenarios: readonly ReplayScenario[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${path} must be a non-empty string`);
  }
  return value;
}

function expectOptionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectString(value, path);
}

function expectBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${path} must be a boolean`);
  }
  return value;
}

function expectNonNegativeNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${path} must be a non-negative finite number`);
  }
  return value;
}

function expectPositiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${path} must be a positive integer`);
  }
  return value;
}

function expectStringArray(value: unknown, path: string): readonly string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${path} must be an array`);
  }
  return value.map((item: unknown, index: number) => expectString(item, `${path}[${index}]`));
}

function parseTarget(value: unknown, path: string): Target {
  const record = expectRecord(value, path);
  return {
    groupId: expectString(record['groupId'], `${path}.groupId`),
    messageId: expectString(record['messageId'], `${path}.messageId`),
    userId: expectString(record['userId'], `${path}.userId`),
  };
}

function parseSender(value: unknown, path: string): ReplaySender {
  const record = expectRecord(value, path);
  return {
    userId: expectString(record['userId'], `${path}.userId`),
    nickname: expectString(record['nickname'], `${path}.nickname`),
  };
}

function parseSegment(value: unknown, path: string): ReplaySegment {
  const record = expectRecord(value, path);
  const type = record['type'];
  if (type === 'text') {
    return { type: 'text', text: expectString(record['text'], `${path}.text`) };
  }
  if (type === 'at') {
    const name = expectOptionalString(record['name'], `${path}.name`);
    const segment: { type: 'at'; userId: string; name?: string } = {
      type: 'at',
      userId: expectString(record['userId'], `${path}.userId`),
    };
    if (name !== undefined) {
      segment.name = name;
    }
    return segment;
  }
  throw new Error(`${path}.type must be "text" or "at"`);
}

function parsePersona(value: unknown, path: string): ReplayPersona {
  const record = expectRecord(value, path);
  return {
    name: expectString(record['name'], `${path}.name`),
    interests: expectStringArray(record['interests'], `${path}.interests`),
    taboos: expectStringArray(record['taboos'], `${path}.taboos`),
  };
}

function parseMessageEvent(record: Record<string, unknown>, path: string): ReplayMessageEvent {
  const segmentsValue = record['segments'];
  if (!Array.isArray(segmentsValue)) {
    throw new Error(`${path}.segments must be an array`);
  }
  const segments = segmentsValue.map((item: unknown, index: number) =>
    parseSegment(item, `${path}.segments[${index}]`),
  );
  const replyToMessageId = expectOptionalString(
    record['replyToMessageId'],
    `${path}.replyToMessageId`,
  );
  const event: ReplayMessageEvent = {
    kind: 'message',
    atMs: expectNonNegativeNumber(record['atMs'], `${path}.atMs`),
    platform: expectString(record['platform'], `${path}.platform`),
    groupId: expectString(record['groupId'], `${path}.groupId`),
    messageId: expectString(record['messageId'], `${path}.messageId`),
    sender: parseSender(record['sender'], `${path}.sender`),
    isSelf: expectBoolean(record['isSelf'], `${path}.isSelf`),
    segments,
  };
  if (replyToMessageId !== undefined) {
    return { ...event, replyToMessageId };
  }
  return event;
}

function parseRecallEvent(record: Record<string, unknown>, path: string): ReplayRecallEvent {
  return {
    kind: 'recall',
    atMs: expectNonNegativeNumber(record['atMs'], `${path}.atMs`),
    platform: expectString(record['platform'], `${path}.platform`),
    groupId: expectString(record['groupId'], `${path}.groupId`),
    messageId: expectString(record['messageId'], `${path}.messageId`),
    recalledBy: expectString(record['recalledBy'], `${path}.recalledBy`),
  };
}

function parseEvent(value: unknown, path: string): ReplayEvent {
  const record = expectRecord(value, path);
  if (record['kind'] === 'message') {
    return parseMessageEvent(record, path);
  }
  if (record['kind'] === 'recall') {
    return parseRecallEvent(record, path);
  }
  throw new Error(`${path}.kind must be "message" or "recall"`);
}

function parseScenario(value: unknown, path: string): ReplayScenario {
  const record = expectRecord(value, path);
  const eventsValue = record['events'];
  if (!Array.isArray(eventsValue)) {
    throw new Error(`${path}.events must be an array`);
  }
  const events = eventsValue.map((item: unknown, index: number) =>
    parseEvent(item, `${path}.events[${index}]`),
  );
  const decisionPointsValue = record['decisionPoints'] ?? [];
  if (!Array.isArray(decisionPointsValue)) {
    throw new Error(`${path}.decisionPoints must be an array`);
  }
  const decisionPoints = decisionPointsValue.map((item: unknown, index: number) => {
    const pointPath = `${path}.decisionPoints[${index}]`;
    const pointRecord = expectRecord(item, pointPath);
    return {
      id: expectString(pointRecord['id'], `${pointPath}.id`),
      atMs: expectNonNegativeNumber(pointRecord['atMs'], `${pointPath}.atMs`),
      target: parseTarget(pointRecord['target'], `${pointPath}.target`),
    };
  });
  const persona =
    record['persona'] === undefined
      ? undefined
      : parsePersona(record['persona'], `${path}.persona`);
  const scenario: ReplayScenario = {
    id: expectString(record['id'], `${path}.id`),
    title: expectString(record['title'], `${path}.title`),
    categories: expectStringArray(record['categories'], `${path}.categories`),
    events,
    decisionPoints,
  };
  if (persona !== undefined) {
    return { ...scenario, persona };
  }
  return scenario;
}

function validateScenarioTimeline(scenario: ReplayScenario, scenarioPath: string): void {
  const messageEvents = new Map<
    string,
    {
      readonly atMs: number;
      readonly groupId: string;
      readonly platform: string;
      readonly userId: string;
    }
  >();
  let previousAtMs = -1;
  scenario.events.forEach((event, index) => {
    const path = `${scenarioPath}.events[${index}]`;
    if (event.atMs < previousAtMs) {
      throw new Error(`${path}.atMs must not go backwards within a scenario`);
    }
    previousAtMs = event.atMs;
    if (event.kind === 'message') {
      const key = `${event.platform}\u0000${event.groupId}\u0000${event.messageId}`;
      if (messageEvents.has(key)) {
        throw new Error(`${path} duplicates messageId ${event.messageId} in ${event.groupId}`);
      }
      messageEvents.set(key, {
        atMs: event.atMs,
        groupId: event.groupId,
        platform: event.platform,
        userId: event.sender.userId,
      });
    }
  });
  scenario.events.forEach((event, index) => {
    const path = `${scenarioPath}.events[${index}]`;
    if (event.kind === 'recall') {
      const targetKey = `${event.platform}\u0000${event.groupId}\u0000${event.messageId}`;
      const target = messageEvents.get(targetKey);
      if (target === undefined) {
        throw new Error(`${path} recalls unknown message ${event.messageId}`);
      }
      if (event.atMs < target.atMs) {
        throw new Error(`${path} recalls a message before it was sent`);
      }
      return;
    }
    if (event.replyToMessageId === undefined) {
      return;
    }
    const replyKey = `${event.platform}\u0000${event.groupId}\u0000${event.replyToMessageId}`;
    const replyTarget = messageEvents.get(replyKey);
    if (replyTarget === undefined) {
      throw new Error(`${path} replies to unknown message ${event.replyToMessageId}`);
    }
    if (replyTarget.atMs > event.atMs) {
      throw new Error(`${path} replies to a future message ${event.replyToMessageId}`);
    }
  });
}

function validateDecisionPoint(
  point: ReplayDecisionPoint,
  scenario: ReplayScenario,
  path: string,
): void {
  const matchingMessage = scenario.events.find(
    (event): event is ReplayMessageEvent =>
      event.kind === 'message' &&
      event.groupId === point.target.groupId &&
      event.messageId === point.target.messageId,
  );
  if (matchingMessage === undefined) {
    throw new Error(
      `${path}.target.messageId ${point.target.messageId} is not a message in ${scenario.id}`,
    );
  }
  if (matchingMessage.sender.userId !== point.target.userId) {
    throw new Error(`${path}.target.userId does not match the anchor message sender`);
  }
  if (point.atMs < matchingMessage.atMs) {
    throw new Error(`${path}.atMs precedes its anchor message`);
  }
}

export function parseReplayInput(raw: unknown): ReplayInput {
  const record = expectRecord(raw, 'replayInput');
  const scenariosValue = record['scenarios'];
  if (!Array.isArray(scenariosValue)) {
    throw new Error('replayInput.scenarios must be an array');
  }
  const scenarios = scenariosValue.map((item: unknown, index: number) =>
    parseScenario(item, `replayInput.scenarios[${index}]`),
  );
  const scenarioById = new Map<string, ReplayScenario>();
  const seenPointIds = new Set<string>();
  scenarios.forEach((scenario, index) => {
    if (scenarioById.has(scenario.id)) {
      throw new Error(`replayInput.scenarios[${index}] duplicates scenario id ${scenario.id}`);
    }
    const scenarioPath = `replayInput.scenarios[${index}]`;
    validateScenarioTimeline(scenario, scenarioPath);
    scenario.decisionPoints.forEach((point, pointIndex) => {
      if (seenPointIds.has(point.id)) {
        throw new Error(
          `${scenarioPath}.decisionPoints[${pointIndex}] duplicates decision point id ${point.id}`,
        );
      }
      seenPointIds.add(point.id);
      validateDecisionPoint(point, scenario, `${scenarioPath}.decisionPoints[${pointIndex}]`);
    });
    scenarioById.set(scenario.id, scenario);
  });
  return {
    version: expectPositiveInteger(record['version'], 'replayInput.version'),
    benchmark: expectString(record['benchmark'], 'replayInput.benchmark'),
    baseTimestampMs: expectPositiveInteger(
      record['baseTimestampMs'],
      'replayInput.baseTimestampMs',
    ),
    scenarios,
  };
}

export function loadReplayInput(filePath: string): ReplayInput {
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  return parseReplayInput(parsed);
}
