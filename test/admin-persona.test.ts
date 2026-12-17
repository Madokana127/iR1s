import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter, type SimSendOutcome } from '../src/adapters/sim/sim-adapter.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AppConfig,
} from '../src/config/index.js';
import { RejectedError } from '../src/core/adapter.js';
import {
  AdminCommandHandler,
  parseAdminCommand,
  type AdminPersonaStatePort,
} from '../src/core/admin.js';
import { BudgetLedger } from '../src/core/budget.js';
import {
  extractPlainText,
  type ChatMessage,
  type OutgoingMessage,
  type Platform,
} from '../src/core/events.js';
import { parsePersonaMarkdown, PersonaLoadError, type Persona } from '../src/core/persona.js';
import {
  classifyPersonaRefreshError,
  computePersonaVersion,
  type PersonaRefreshResult,
  type PersonaSnapshot,
} from '../src/core/persona-state.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const ADMIN_USER_ID = 'sim-admin-persona';
const MEMBER_USER_ID = 'sim-member-persona';
const KNOWN_BOT_ID = 'sim-known-bot';
const SELF_BOT_ID = 'sim-bot';

const PERSONA_A_MARKDOWN = [
  '# 阿橘',
  '',
  '## 性格',
  '爱看动画，说话轻快。PERSONA_BODY_MARKER_A',
  '',
  '## 兴趣',
  '动画：新番',
  '',
].join('\n');

const PERSONA_B_MARKDOWN = [
  '# 小满',
  '',
  '## 性格',
  '专注手冲咖啡，语气温和。PERSONA_BODY_MARKER_B',
  '',
  '## 兴趣',
  '咖啡：手冲，拿铁',
  '',
].join('\n');

const PERSONA_C_MARKDOWN = [
  '# 阿青',
  '',
  '## 性格',
  '喜欢胶片摄影，说话简短。PERSONA_BODY_MARKER_C',
  '',
].join('\n');

const BROKEN_PERSONA_MARKDOWN = ['# 坏文件', '', '## 性格', ''].join('\n');

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-admin-persona-pathcanary-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function writePersonaFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8');
}

function makeSnapshot(persona: Persona, loadedAt: number): PersonaSnapshot {
  return {
    persona,
    version: computePersonaVersion(persona),
    loadedAt,
  };
}

class FakePersonaState implements AdminPersonaStatePort {
  public sourcePath: string | null;
  public snapshot: PersonaSnapshot;
  public refreshCalls = 0;
  public refreshHandler: () => Promise<PersonaRefreshResult>;

  constructor(
    initialPersona: Persona,
    options: {
      readonly sourcePath?: string | null;
      readonly loadedAt?: number;
      readonly refreshHandler?: () => Promise<PersonaRefreshResult>;
    } = {},
  ) {
    this.sourcePath = options.sourcePath === undefined ? '/virtual/persona.md' : options.sourcePath;
    this.snapshot = makeSnapshot(initialPersona, options.loadedAt ?? BASE_TIME);
    this.refreshHandler =
      options.refreshHandler ??
      (() => Promise.resolve({ changed: false, snapshot: this.snapshot }));
  }

  refresh(): Promise<PersonaRefreshResult> {
    this.refreshCalls += 1;
    return this.refreshHandler();
  }
}

function makeHandler(options: {
  readonly personaState?: AdminPersonaStatePort;
  readonly commandPrefix?: string;
  readonly adminUsers?: readonly { platform: 'sim'; userId: string }[];
  readonly knownBotIds?: readonly string[];
  readonly isGroupAllowed?: (groupId: string) => boolean;
  readonly getSession?: () => null;
  readonly onPersonaRefreshError?: (error: unknown) => void;
}): AdminCommandHandler {
  return new AdminCommandHandler({
    adminConfig: {
      users: [
        ...(options.adminUsers ?? [
          { platform: 'sim' as const, userId: ADMIN_USER_ID },
          { platform: 'sim' as const, userId: KNOWN_BOT_ID },
        ]),
      ],
      commandPrefix: options.commandPrefix ?? '/',
    },
    budgetLedger: new BudgetLedger({
      config: createDefaultBudgetConfig(),
      clock: { now: () => BASE_TIME },
    }),
    getSession: options.getSession ?? (() => null),
    selfUserId: SELF_BOT_ID,
    ...(options.personaState !== undefined ? { personaState: options.personaState } : {}),
    ...(options.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
    ...(options.isGroupAllowed !== undefined ? { isGroupAllowed: options.isGroupAllowed } : {}),
    ...(options.onPersonaRefreshError !== undefined
      ? { onPersonaRefreshError: options.onPersonaRefreshError }
      : {}),
    clock: { now: () => BASE_TIME },
  });
}

function makeMsg(
  text: string,
  overrides: Partial<ChatMessage> & { readonly messageId?: string } = {},
): ChatMessage {
  return {
    platform: 'sim',
    groupId: 'group-a',
    messageId: overrides.messageId ?? `cmd-${text}`,
    sender: { userId: MEMBER_USER_ID, nickname: '群友' },
    timestamp: BASE_TIME,
    segments: [{ type: 'text', text }],
    isSelf: false,
    ...overrides,
  };
}

function makeAdminMsg(
  text: string,
  overrides: Partial<ChatMessage> & { readonly messageId?: string } = {},
): ChatMessage {
  return makeMsg(text, {
    sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
    ...overrides,
  });
}

function assertNoSensitiveReply(text: string | undefined, forbidden: readonly string[]): void {
  expect(text).toBeDefined();
  for (const marker of forbidden) {
    expect(text).not.toContain(marker);
  }
}

function makeToolReply(index: number, texts: readonly string[]): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: `admin-persona-call-${index}`,
        name: 'send_messages',
        arguments: {
          messages: texts.map((text) => ({ text })),
        },
      },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
  };
}

class RecordingLlmClient implements LlmClient {
  readonly provider = 'fake-admin-persona';
  readonly kind = 'openai' as const;
  readonly model = 'fake-chat';
  readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    request: LlmChatRequest,
    index: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler?: (
      request: LlmChatRequest,
      index: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler ?? ((_request, index) => makeToolReply(index, [`正常回复-${index}`]));
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve(this.handler(request, this.requests.length));
  }
}

function extractRequestUserText(request: LlmChatRequest | undefined): string {
  expect(request).toBeDefined();
  const firstMessage = request?.messages[0]?.content;
  return typeof firstMessage === 'string' ? firstMessage : JSON.stringify(firstMessage ?? '');
}

function buildRuntimeConfig(options: {
  readonly dataDir: string;
  readonly personaFile: string | null;
  readonly allowlist?: readonly string[];
  readonly knownBotIds?: readonly string[];
  readonly adminUsers?: readonly { readonly platform: 'sim'; readonly userId: string }[];
  readonly mentionDebounceMs?: number;
  readonly firstDelayBaseMs?: number;
  readonly dailyMaxMessages?: number;
  readonly maxSessions?: number;
  readonly memoryEnabled?: boolean;
  readonly loggingFormat?: 'pretty' | 'json';
}): AppConfig {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
  const budgetDefaults = createDefaultBudgetConfig();
  const sendDefaults = createDefaultSendConfig();
  const firstDelayBaseMs = options.firstDelayBaseMs ?? 0;
  const tier = {
    allowNonMention: false,
    baseProbability: 0,
    debounceMs: 0,
    maxCoalesceMs: 0,
  };
  return createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'fake-admin-persona',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-admin-persona', model: 'fake-chat' },
        vision: { provider: 'fake-admin-persona', model: 'fake-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [...(options.allowlist ?? ['group-a', 'group-b'])] },
    ...(options.loggingFormat !== undefined
      ? {
          logging: {
            level: 'info' as const,
            format: options.loggingFormat,
            timestamp: 'off' as const,
          },
        }
      : {}),
    persona: { file: options.personaFile },
    admin: {
      users: [
        ...(options.adminUsers ?? [
          { platform: 'sim' as const, userId: ADMIN_USER_ID },
          { platform: 'sim' as const, userId: KNOWN_BOT_ID },
        ]),
      ],
      commandPrefix: '/',
    },
    budget: {
      ...budgetDefaults,
      dailyTokens: 100_000,
      perGroupDailyTokens: 100_000,
    },
    behavior: {
      ...behaviorDefaults,
      knownBotIds: [...(options.knownBotIds ?? [KNOWN_BOT_ID])],
      mentionDebounceMs: options.mentionDebounceMs ?? 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: options.maxSessions ?? 16,
      tiers: {
        quiet: { ...tier },
        normal: { ...tier },
        lively: { ...tier },
      },
      conversationContinuation: {
        ...behaviorDefaults.conversationContinuation,
        enabled: false,
      },
      dynamicTiming: {
        ...behaviorDefaults.dynamicTiming,
        enabled: false,
      },
      semanticJudgment: {
        ...behaviorDefaults.semanticJudgment,
        enabled: false,
      },
    },
    humanize: {
      ...humanizeDefaults,
      enableSplit: false,
      firstDelayBaseMs,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: firstDelayBaseMs,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
    },
    send: {
      ...sendDefaults,
      accountPerMinute: 1_000,
      groupPerMinute: 1_000,
      dailyMaxMessages: options.dailyMaxMessages ?? 10_000,
    },
    media: { enabled: false },
    memory: {
      enabled: options.memoryEnabled ?? false,
      profiles: { enabled: options.memoryEnabled ?? false },
    },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  });
}

interface SentRecord {
  readonly groupId: string;
  readonly message: OutgoingMessage;
  readonly text: string;
  readonly timeMs: number;
}

interface AdminSettledEvent {
  readonly platform: Platform;
  readonly groupId: string;
  readonly status: 'confirmed' | 'rejected' | 'unknown' | 'skipped';
  readonly persisted: boolean;
}

interface RuntimeHarness {
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly llm: RecordingLlmClient;
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly sent: SentRecord[];
  readonly logs: string[];
  readonly adminSettled: AdminSettledEvent[];
  readonly sendAttempts: () => number;
  cleanup(): Promise<void>;
}

async function createRuntimeHarness(options: {
  readonly personaFile: string | null;
  readonly explicitPersona?: Persona;
  readonly allowlist?: readonly string[];
  readonly knownBotIds?: readonly string[];
  readonly adminUsers?: readonly { readonly platform: 'sim'; readonly userId: string }[];
  readonly mentionDebounceMs?: number;
  readonly firstDelayBaseMs?: number;
  readonly maxSessions?: number;
  readonly memoryEnabled?: boolean;
  readonly verbose?: boolean;
  readonly loggingFormat?: 'pretty' | 'json';
  readonly handler?: (
    request: LlmChatRequest,
    index: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;
  readonly onSend?: (groupId: string, message: OutgoingMessage) => SimSendOutcome;
  readonly onRuntime?: (harness: RuntimeHarness) => Promise<void> | void;
}): Promise<RuntimeHarness> {
  const tempDir = createTempDir();
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const llm = new RecordingLlmClient(options.handler);
  const sent: SentRecord[] = [];
  const logs: string[] = [];
  const adminSettled: AdminSettledEvent[] = [];
  let sendAttempts = 0;
  const adapter = new SimAdapter({
    groupId: 'group-a',
    botUserId: SELF_BOT_ID,
    botNickname: options.explicitPersona?.name ?? '阿橘',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (groupId, message) => {
      sendAttempts += 1;
      if (options.onSend !== undefined) {
        return options.onSend(groupId, message);
      }
      sent.push({
        groupId,
        message,
        text: extractPlainText(message.segments),
        timeMs: clock.now(),
      });
      return 'confirm';
    },
  });
  const runtime = await BotRuntime.create({
    config: buildRuntimeConfig({
      dataDir: tempDir,
      personaFile: options.personaFile,
      ...(options.allowlist !== undefined ? { allowlist: options.allowlist } : {}),
      ...(options.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
      ...(options.adminUsers !== undefined ? { adminUsers: options.adminUsers } : {}),
      ...(options.mentionDebounceMs !== undefined
        ? { mentionDebounceMs: options.mentionDebounceMs }
        : {}),
      ...(options.firstDelayBaseMs !== undefined
        ? { firstDelayBaseMs: options.firstDelayBaseMs }
        : {}),
      ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
      ...(options.memoryEnabled !== undefined ? { memoryEnabled: options.memoryEnabled } : {}),
      ...(options.loggingFormat !== undefined ? { loggingFormat: options.loggingFormat } : {}),
    }),
    adapter,
    store,
    llmClient: llm,
    ...(options.explicitPersona !== undefined ? { persona: options.explicitPersona } : {}),
    clock,
    random: () => 0.1,
    verbose: options.verbose ?? false,
    logWriter: (line) => logs.push(line),
    onAdminReplySettled: (event) => adminSettled.push(event),
  });
  await runtime.start();
  const harness: RuntimeHarness = {
    clock,
    store,
    llm,
    runtime,
    adapter,
    sent,
    logs,
    adminSettled,
    sendAttempts: () => sendAttempts,
    cleanup: async () => {
      await runtime.stop();
      await store.close();
    },
  };
  await options.onRuntime?.(harness);
  return harness;
}

async function pumpRuntimeUntil(
  runtime: BotRuntime,
  clock: ManualClock,
  predicate: () => boolean,
  description: string,
  maxRounds = 60,
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await runtime.flushEvents();
    await clock.advanceBy(0);
    await runtime.flushEvents();
    await clock.advanceBy(0);
    if (predicate()) {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function settleRuntime(runtime: BotRuntime, clock: ManualClock): Promise<void> {
  await pumpRuntimeUntil(
    runtime,
    clock,
    () =>
      runtime.sessionManager.listSessions().every((session) => {
        const state = session.getState();
        return state === 'idle' || state === 'cooldown' || state === 'stopped';
      }),
    'all runtime sessions to settle',
  );
}

async function emitText(
  harness: RuntimeHarness,
  message: ChatMessage,
  options: { readonly settle?: boolean } = {},
): Promise<void> {
  await harness.adapter.emitEvent({ type: 'message.created', message });
  if (options.settle === true) {
    await settleRuntime(harness.runtime, harness.clock);
  } else {
    await harness.runtime.flushEvents();
  }
}

function makeInboundMessage(params: {
  readonly groupId?: string;
  readonly messageId: string;
  readonly senderUserId?: string;
  readonly senderNickname?: string;
  readonly isBot?: boolean;
  readonly isSelf?: boolean;
  readonly isHistoryBackfill?: boolean;
  readonly timestamp?: number;
  readonly segments: ChatMessage['segments'];
}): ChatMessage {
  return {
    platform: 'sim',
    groupId: params.groupId ?? 'group-a',
    messageId: params.messageId,
    sender: {
      userId: params.senderUserId ?? MEMBER_USER_ID,
      nickname: params.senderNickname ?? '群友',
      ...(params.isBot === true ? { isBot: true } : {}),
    },
    timestamp: params.timestamp ?? BASE_TIME,
    segments: params.segments,
    isSelf: params.isSelf ?? false,
    ...(params.isHistoryBackfill === true ? { isHistoryBackfill: true } : {}),
  };
}

function makeAdminInbound(
  text: string,
  params: { readonly groupId?: string; readonly messageId: string; readonly timestamp?: number },
): ChatMessage {
  return makeInboundMessage({
    ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
    messageId: params.messageId,
    senderUserId: ADMIN_USER_ID,
    senderNickname: '管理员',
    ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
    segments: [{ type: 'text', text }],
  });
}

function makeMention(
  text: string,
  params: {
    readonly groupId?: string;
    readonly messageId: string;
    readonly senderUserId?: string;
    readonly senderNickname?: string;
    readonly timestamp?: number;
  },
): ChatMessage {
  return makeInboundMessage({
    ...(params.groupId !== undefined ? { groupId: params.groupId } : {}),
    messageId: params.messageId,
    ...(params.senderUserId !== undefined ? { senderUserId: params.senderUserId } : {}),
    ...(params.senderNickname !== undefined ? { senderNickname: params.senderNickname } : {}),
    ...(params.timestamp !== undefined ? { timestamp: params.timestamp } : {}),
    segments: [
      { type: 'at', userId: SELF_BOT_ID, name: '机器人' },
      { type: 'text', text: ` ${text}` },
    ],
  });
}

describe('M8-6 admin /reload and /persona parsing and handler', () => {
  it('parses exact /reload and /persona and marks any arguments as rejected', () => {
    expect(parseAdminCommand('/reload')).toEqual({ kind: 'reload' });
    expect(parseAdminCommand('/RELOAD')).toEqual({ kind: 'reload' });
    expect(parseAdminCommand('/persona')).toEqual({ kind: 'persona' });
    expect(parseAdminCommand('/Persona')).toEqual({ kind: 'persona' });
    expect(parseAdminCommand('!reload', '!')).toEqual({ kind: 'reload' });
    expect(parseAdminCommand('!persona', '!')).toEqual({ kind: 'persona' });
    expect(parseAdminCommand('/reload /tmp/other.md')).toEqual({
      kind: 'reload',
      invalidArgs: true,
    });
    expect(parseAdminCommand('/reload now')).toEqual({ kind: 'reload', invalidArgs: true });
    expect(parseAdminCommand('/persona /tmp/other.md')).toEqual({
      kind: 'persona',
      invalidArgs: true,
    });
    expect(parseAdminCommand('/new')).toEqual({ kind: 'new_session' });
    expect(parseAdminCommand('/usage')).toEqual({ kind: 'usage' });
    expect(parseAdminCommand('/mute')).toEqual({ kind: 'mute' });
    expect(parseAdminCommand('/new group-b')).toBeNull();
  });

  it('classifies a PersonaLoadError cause chain with an unrecognized code as other', () => {
    const unrecognized = Object.assign(new Error('synthetic EIO failure'), { code: 'EIO' });
    expect(
      classifyPersonaRefreshError(
        new PersonaLoadError('Failed to read persona file', {
          cause: new Error('wrapped cause', { cause: unrecognized }),
        }),
      ),
    ).toBe('other');
    const wrapped = Object.assign(
      new Error('wrapper EIO failure', { cause: new PersonaLoadError('Invalid persona file') }),
      { code: 'EIO' },
    );
    expect(classifyPersonaRefreshError(wrapped)).toBe('other');
  });

  it('does not refresh, reply or change state for arguments, guards, unauthorized users, bots, self, backfill, duplicates or disallowed groups', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const personaB = parsePersonaMarkdown(PERSONA_B_MARKDOWN);
    const port = new FakePersonaState(personaA);
    const initialSnapshot = port.snapshot;
    port.refreshHandler = () => {
      port.snapshot = makeSnapshot(personaB, BASE_TIME + 10);
      return Promise.resolve({ changed: true, snapshot: port.snapshot });
    };
    const handler = makeHandler({
      personaState: port,
      knownBotIds: [KNOWN_BOT_ID, 'another-known-bot'],
      isGroupAllowed: (groupId) => groupId !== 'other-group',
    });

    const unauthorized: ChatMessage[] = [
      makeMsg('/reload'),
      makeMsg('/reload /tmp/other.md'),
      makeMsg('/persona'),
      makeMsg('/persona /tmp/other.md'),
      makeMsg('/reload', { sender: { userId: 'sim-nick:admin', nickname: 'admin' } }),
    ];
    for (const message of unauthorized) {
      const result = await handler.tryHandle(message, { inserted: true });
      expect(result).toMatchObject({ matched: true, handled: true, authorized: false });
      expect(result.replyText).toBeUndefined();
      expect(port.refreshCalls).toBe(0);
      expect(port.snapshot).toBe(initialSnapshot);
    }

    const ignored: ChatMessage[] = [
      makeMsg('/reload', { isSelf: true }),
      makeMsg('/persona', { isSelf: true }),
      makeMsg('/reload', { sender: { userId: KNOWN_BOT_ID, nickname: '友方机器人', isBot: true } }),
      makeMsg('/persona', { sender: { userId: 'other-bot', nickname: '路人机器人', isBot: true } }),
      makeMsg('/reload', { sender: { userId: KNOWN_BOT_ID, nickname: '友方机器人' } }),
      makeMsg('/persona', { sender: { userId: 'another-known-bot', nickname: '已知机器人' } }),
      makeMsg('/reload', { isHistoryBackfill: true }),
      makeMsg('/persona', { isHistoryBackfill: true }),
      makeMsg('/reload', { groupId: 'other-group' }),
      makeMsg('/persona', { groupId: 'other-group' }),
    ];
    for (const message of ignored) {
      const result = await handler.tryHandle(message, { inserted: true });
      expect(result.replyText).toBeUndefined();
      expect(result.authorized).not.toBe(true);
      expect(port.refreshCalls).toBe(0);
      expect(port.snapshot).toBe(initialSnapshot);
    }

    const unauthorizedDuplicate = await handler.tryHandle(makeMsg('/reload'), { inserted: false });
    expect(unauthorizedDuplicate).toMatchObject({
      matched: true,
      handled: true,
      authorized: false,
      command: 'reload',
    });
    expect(unauthorizedDuplicate.replyText).toBeUndefined();

    for (const text of ['/reload', '/persona', '/reload /tmp/other.md', '/persona /tmp/other.md']) {
      const duplicate = await handler.tryHandle(makeAdminMsg(text), { inserted: false });
      expect(duplicate).toMatchObject({
        matched: true,
        handled: true,
        authorized: true,
        command: text.startsWith('/reload') ? 'reload' : 'persona',
      });
      expect(duplicate.replyText).toBeUndefined();
      expect(port.refreshCalls).toBe(0);
      expect(port.snapshot).toBe(initialSnapshot);
    }

    const ignoredDuplicates: Array<[ChatMessage, 'reload' | 'persona' | 'mute' | 'activity']> = [
      [
        makeMsg('/reload', {
          sender: { userId: KNOWN_BOT_ID, nickname: '友方机器人', isBot: true },
        }),
        'reload',
      ],
      [makeMsg('/persona', { isHistoryBackfill: true }), 'persona'],
      [
        // knownBotIds-only sender (not marked isBot by the platform), even though also in admin.users.
        makeMsg('/mute', { sender: { userId: KNOWN_BOT_ID, nickname: '友方机器人' } }),
        'mute',
      ],
      [
        // isSelf sender, even though its userId is also in admin.users.
        makeMsg('/status', {
          isSelf: true,
          sender: { userId: ADMIN_USER_ID, nickname: '管理员' },
        }),
        'activity',
      ],
    ];
    for (const [message, command] of ignoredDuplicates) {
      const ignoredDuplicate = await handler.tryHandle(message, { inserted: false });
      expect(ignoredDuplicate).toMatchObject({
        matched: true,
        handled: true,
        authorized: false,
        command,
      });
      expect(ignoredDuplicate.replyText).toBeUndefined();
    }
  });

  it('rejects arguments even for authorized admins without refreshing or replying', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const port = new FakePersonaState(personaA);
    const initialSnapshot = port.snapshot;
    const handler = makeHandler({ personaState: port });

    for (const text of ['/reload /tmp/other.md', '/reload foo', '/persona /tmp/other.md']) {
      const result = await handler.tryHandle(makeAdminMsg(text, { messageId: `arg-${text}` }), {
        inserted: true,
      });
      expect(result).toMatchObject({ matched: true, handled: true, authorized: true });
      expect(result.command).toBe(text.startsWith('/reload') ? 'reload' : 'persona');
      expect(result.replyText).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('/tmp/other.md');
      expect(port.refreshCalls).toBe(0);
      expect(port.snapshot).toBe(initialSnapshot);
    }
  });

  it('reports updated, unchanged, invalid, thrown and no-file reload outcomes without leaking body, path or errors', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const personaB = parsePersonaMarkdown(PERSONA_B_MARKDOWN);
    const forbidden = [
      'PERSONA_BODY_MARKER_A',
      'PERSONA_BODY_MARKER_B',
      '/virtual/persona.md',
      '/secret/path/persona.md',
      'Invalid persona file',
      'Failed to read',
      'raw failure detail',
    ];

    const updatedPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const versionA = updatedPort.snapshot.version;
    updatedPort.refreshHandler = () => {
      updatedPort.snapshot = makeSnapshot(personaB, BASE_TIME + 1_000);
      return Promise.resolve({ changed: true, snapshot: updatedPort.snapshot });
    };
    const updatedHandler = makeHandler({ personaState: updatedPort });
    const updated = await updatedHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(updated).toMatchObject({
      matched: true,
      handled: true,
      authorized: true,
      command: 'reload',
    });
    expect(updated.replyText).toContain('已更新');
    expect(updated.replyText).toContain(versionA);
    expect(updated.replyText).toContain(updatedPort.snapshot.version);
    assertNoSensitiveReply(updated.replyText, forbidden);
    expect(updatedPort.refreshCalls).toBe(1);

    const unchangedPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const unchangedHandler = makeHandler({ personaState: unchangedPort });
    const unchanged = await unchangedHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(unchanged.replyText).toContain('未变化');
    expect(unchanged.replyText).toContain(unchangedPort.snapshot.version);
    assertNoSensitiveReply(unchanged.replyText, forbidden);
    expect(unchangedPort.refreshCalls).toBe(1);

    const invalidPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const invalidSnapshot = invalidPort.snapshot;
    invalidPort.refreshHandler = () =>
      Promise.resolve({
        changed: false,
        snapshot: invalidSnapshot,
        error: new Error(
          'Failed to read persona file "/secret/path/persona.md": raw failure detail PERSONA_BODY_MARKER_B',
        ),
      });
    const invalidHandler = makeHandler({ personaState: invalidPort });
    const invalid = await invalidHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(invalid.replyText).toContain('继续使用原版本');
    expect(invalid.replyText).toContain(invalidSnapshot.version);
    assertNoSensitiveReply(invalid.replyText, forbidden);
    expect(invalidPort.snapshot).toBe(invalidSnapshot);
    expect(invalidPort.refreshCalls).toBe(1);

    const thrownPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const thrownSnapshot = thrownPort.snapshot;
    thrownPort.refreshHandler = () =>
      Promise.reject(
        new Error('Invalid persona file (/secret/path/persona.md): raw failure detail'),
      );
    const thrownHandler = makeHandler({ personaState: thrownPort });
    const thrown = await thrownHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(thrown.replyText).toContain('继续使用原版本');
    expect(thrown.replyText).toContain(thrownSnapshot.version);
    assertNoSensitiveReply(thrown.replyText, forbidden);
    expect(thrownPort.snapshot).toBe(thrownSnapshot);
    expect(thrownPort.refreshCalls).toBe(1);

    const noFilePort = new FakePersonaState(personaA, { sourcePath: null });
    const noFileSnapshot = noFilePort.snapshot;
    const noFileHandler = makeHandler({ personaState: noFilePort });
    const noFile = await noFileHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(noFile.replyText).toContain('无需刷新');
    assertNoSensitiveReply(noFile.replyText, forbidden);
    expect(noFilePort.refreshCalls).toBe(0);
    expect(noFilePort.snapshot).toBe(noFileSnapshot);
  });

  it('reports only the effective name, version and loadedAt for /persona without refreshing', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const port = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const initialSnapshot = port.snapshot;
    const handler = makeHandler({ personaState: port });

    const result = await handler.tryHandle(makeAdminMsg('/persona'), { inserted: true });
    expect(result).toMatchObject({
      matched: true,
      handled: true,
      authorized: true,
      command: 'persona',
    });
    expect(result.replyText).toContain('当前人格');
    expect(result.replyText).toContain(personaA.name);
    expect(result.replyText).toContain(initialSnapshot.version);
    expect(result.replyText).toContain(String(initialSnapshot.loadedAt));
    expect(result.replyText).toContain(new Date(initialSnapshot.loadedAt).toISOString());
    assertNoSensitiveReply(result.replyText, [
      'PERSONA_BODY_MARKER_A',
      '/secret/path/persona.md',
      '爱看动画',
      'Invalid persona file',
      'Failed to read',
    ]);
    expect(port.refreshCalls).toBe(0);
    expect(port.snapshot).toBe(initialSnapshot);

    for (const loadedAt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      port.snapshot = makeSnapshot(personaA, loadedAt);
      const nonFinite = await handler.tryHandle(makeAdminMsg('/persona'), { inserted: true });
      expect(nonFinite.replyText).toContain('当前人格');
      expect(nonFinite.replyText).toContain(personaA.name);
      expect(nonFinite.replyText).toContain('加载时间 未知');
      expect(nonFinite.replyText).not.toMatch(/NaN|Infinity/);
    }
  });

  it('honors custom command prefixes for both commands', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const port = new FakePersonaState(personaA);
    const handler = makeHandler({ personaState: port, commandPrefix: '!' });

    const status = await handler.tryHandle(
      makeAdminMsg('!persona', { messageId: 'bang-persona' }),
      {
        inserted: true,
      },
    );
    expect(status.command).toBe('persona');
    expect(status.replyText).toContain(personaA.name);

    const reload = await handler.tryHandle(makeAdminMsg('!reload', { messageId: 'bang-reload' }), {
      inserted: true,
    });
    expect(reload.command).toBe('reload');
    expect(reload.replyText).toContain('未变化');
    expect(port.refreshCalls).toBe(1);
  });

  it('invokes the optional persona refresh error callback for returned and thrown errors without changing replies', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const reported: unknown[] = [];
    const returnedPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const returnedSnapshot = returnedPort.snapshot;
    const returnedError = new Error(
      'Failed to read persona file "/secret/path/persona.md": raw failure detail PERSONA_BODY_MARKER_B',
    );
    returnedPort.refreshHandler = () =>
      Promise.resolve({ changed: false, snapshot: returnedSnapshot, error: returnedError });
    const returnedHandler = makeHandler({
      personaState: returnedPort,
      onPersonaRefreshError: (error) => reported.push(error),
    });
    const returned = await returnedHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(returned.replyText).toBe(
      `人格文件无效或读取失败，继续使用原版本（版本 ${returnedSnapshot.version}）。`,
    );
    expect(reported).toEqual([returnedError]);

    const thrownPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const thrownSnapshot = thrownPort.snapshot;
    const thrownError = new Error(
      'Invalid persona file (/secret/path/persona.md): raw failure detail',
    );
    thrownPort.refreshHandler = () => Promise.reject(thrownError);
    const thrownHandler = makeHandler({
      personaState: thrownPort,
      onPersonaRefreshError: (error) => reported.push(error),
    });
    const thrown = await thrownHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(thrown.replyText).toBe(
      `人格文件无效或读取失败，继续使用原版本（版本 ${thrownSnapshot.version}）。`,
    );
    expect(reported).toEqual([returnedError, thrownError]);

    const unchangedPort = new FakePersonaState(personaA, { sourcePath: '/secret/path/persona.md' });
    const unchangedHandler = makeHandler({
      personaState: unchangedPort,
      onPersonaRefreshError: (error) => reported.push(error),
    });
    const unchanged = await unchangedHandler.tryHandle(makeAdminMsg('/reload'), {
      inserted: true,
    });
    expect(unchanged.replyText).toContain('未变化');
    expect(reported).toHaveLength(2);

    const noFilePort = new FakePersonaState(personaA, { sourcePath: null });
    const noFileHandler = makeHandler({
      personaState: noFilePort,
      onPersonaRefreshError: (error) => reported.push(error),
    });
    const noFile = await noFileHandler.tryHandle(makeAdminMsg('/reload'), { inserted: true });
    expect(noFile.replyText).toContain('无需刷新');
    expect(reported).toHaveLength(2);

    const throwingCallbackPort = new FakePersonaState(personaA, {
      sourcePath: '/secret/path/persona.md',
    });
    const throwingCallbackSnapshot = throwingCallbackPort.snapshot;
    throwingCallbackPort.refreshHandler = () =>
      Promise.resolve({
        changed: false,
        snapshot: throwingCallbackSnapshot,
        error: new Error('invalid'),
      });
    const throwingCallbackHandler = makeHandler({
      personaState: throwingCallbackPort,
      onPersonaRefreshError: () => {
        throw new Error('callback failure');
      },
    });
    const survived = await throwingCallbackHandler.tryHandle(makeAdminMsg('/reload'), {
      inserted: true,
    });
    expect(survived.replyText).toBe(
      `人格文件无效或读取失败，继续使用原版本（版本 ${throwingCallbackSnapshot.version}）。`,
    );
  });
});

describe('M8-6 admin /reload and /persona runtime integration', () => {
  it('reloads the configured file for new turns in two groups, falls back on invalid files, and reports /persona safely without side effects', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const expectedA = parsePersonaMarkdown(PERSONA_A_MARKDOWN, personaFile);
    const expectedB = parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile);
    const versionA = computePersonaVersion(expectedA);
    const versionB = computePersonaVersion(expectedB);
    const personaPathMarker = personaFile;

    const harness = await createRuntimeHarness({
      personaFile,
      memoryEnabled: true,
      verbose: true,
      handler: (request, index) => {
        const userText = extractRequestUserText(request);
        if (userText.includes('INVALID_AFTER_RELOAD')) {
          return makeToolReply(index, [`回退测试回复-${index}`]);
        }
        return makeToolReply(index, [`正常回复-${index}`]);
      },
    });
    try {
      expect(harness.runtime.persona.name).toBe('阿橘');
      expect(harness.runtime.personaVersion).toBe(versionA);
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);

      await harness.store.upsertGroupSummary({
        platform: 'sim',
        groupId: 'group-a',
        summary: '长期摘要_保持_GROUP_A',
        coveredUntilId: 1,
        updatedAt: BASE_TIME - 1_000,
      });
      await harness.store.upsertMemberNote({
        platform: 'sim',
        groupId: 'group-a',
        userId: MEMBER_USER_ID,
        note: '长期备注_保持_MEMBER',
        updatedAt: BASE_TIME - 1_000,
      });

      // /persona in a group with no session yet must report snapshot and not create a session.
      await emitText(
        harness,
        makeAdminInbound('/persona', { groupId: 'group-b', messageId: 'persona-b-1' }),
      );
      expect(harness.runtime.sessionManager.getSession('group-b')).toBeUndefined();
      expect(harness.llm.requests).toHaveLength(0);
      const personaReplyB = harness.sent.filter((entry) => entry.groupId === 'group-b').at(-1);
      expect(personaReplyB?.text).toContain('当前人格');
      expect(personaReplyB?.text).toContain('名称 阿橘');
      expect(personaReplyB?.text).toContain(versionA);
      expect(personaReplyB?.text).toContain(String(BASE_TIME));
      expect(personaReplyB?.text).toContain(new Date(BASE_TIME).toISOString());
      assertNoSensitiveReply(personaReplyB?.text, [
        personaPathMarker,
        'PERSONA_BODY_MARKER_A',
        '爱看动画',
        'Invalid persona file',
        'Failed to read',
      ]);

      await emitText(
        harness,
        makeMention('persona-a-before-reload', {
          groupId: 'group-a',
          messageId: 'mention-a-before-reload',
          timestamp: BASE_TIME,
        }),
        { settle: true },
      );
      expect(harness.llm.requests).toHaveLength(1);
      expect(harness.llm.requests[0]?.system).toContain('你是「阿橘」');
      expect(harness.llm.requests[0]?.system).toContain('PERSONA_BODY_MARKER_A');

      const generationBefore = harness.runtime.sessionManager
        .getSession('group-a')
        ?.getSessionGeneration();
      expect(generationBefore).toBe(0);
      const budgetBeforeReload = await harness.runtime.budgetLedger.getGroupStatus(
        'group-a',
        'sim',
      );
      expect(budgetBeforeReload.snapshot.globalUsedTokens).toBeGreaterThan(0);
      const historyBefore = await harness.store.recentMessages('group-a', 50, 'sim');
      expect(
        historyBefore.some((message) =>
          extractPlainText(message.segments).includes('persona-a-before-reload'),
        ),
      ).toBe(true);

      // /persona must not refresh even when the file on disk already changed.
      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await emitText(
        harness,
        makeAdminInbound('/persona', { groupId: 'group-a', messageId: 'persona-a-1' }),
      );
      expect(harness.runtime.persona.name).toBe('阿橘');
      expect(harness.runtime.personaVersion).toBe(versionA);
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);
      expect(harness.llm.requests).toHaveLength(1);
      const personaReplyA = harness.sent.filter((entry) => entry.groupId === 'group-a').at(-1);
      expect(personaReplyA?.text).toContain('名称 阿橘');
      expect(personaReplyA?.text).toContain(versionA);
      expect(personaReplyA?.text).not.toContain(versionB);

      await harness.clock.advanceBy(5_000);
      const reloadedAt = harness.clock.now();
      await emitText(
        harness,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-a-1' }),
      );
      expect(harness.runtime.persona.name).toBe('小满');
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(reloadedAt);
      expect(harness.llm.requests).toHaveLength(1);
      const reloadReply = harness.sent.filter((entry) => entry.groupId === 'group-a').at(-1);
      expect(reloadReply?.text).toContain('已更新');
      expect(reloadReply?.text).toContain(versionA);
      expect(reloadReply?.text).toContain(versionB);
      assertNoSensitiveReply(reloadReply?.text, [
        personaPathMarker,
        'PERSONA_BODY_MARKER_A',
        'PERSONA_BODY_MARKER_B',
        '爱看动画',
        '专注手冲咖啡',
        'Invalid persona file',
        'Failed to read',
      ]);

      // Session generation, memory, budget and existing history are untouched by /reload.
      expect(harness.runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(0);
      expect(
        await harness.store.getGroupSummary({ platform: 'sim', groupId: 'group-a' }),
      ).toMatchObject({
        summary: '长期摘要_保持_GROUP_A',
        coveredUntilId: 1,
      });
      expect(await harness.store.listMemberNotes({ platform: 'sim', groupId: 'group-a' })).toEqual([
        expect.objectContaining({
          userId: MEMBER_USER_ID,
          note: '长期备注_保持_MEMBER',
        }),
      ]);
      const budgetAfterReload = await harness.runtime.budgetLedger.getGroupStatus('group-a', 'sim');
      expect(budgetAfterReload.snapshot.globalUsedTokens).toBe(
        budgetBeforeReload.snapshot.globalUsedTokens,
      );
      expect(budgetAfterReload.snapshot.groupUsedTokens).toBe(
        budgetBeforeReload.snapshot.groupUsedTokens,
      );
      const historyAfterReload = await harness.store.recentMessages('group-a', 50, 'sim');
      expect(
        historyAfterReload.some((message) =>
          extractPlainText(message.segments).includes('persona-a-before-reload'),
        ),
      ).toBe(true);

      // New turns in both groups use the new persona version.
      await emitText(
        harness,
        makeMention('persona-a-after-reload', {
          groupId: 'group-a',
          messageId: 'mention-a-after-reload',
          timestamp: harness.clock.now(),
        }),
        { settle: true },
      );
      await emitText(
        harness,
        makeMention('persona-b-after-reload', {
          groupId: 'group-b',
          messageId: 'mention-b-after-reload',
          timestamp: harness.clock.now(),
        }),
        { settle: true },
      );
      expect(harness.llm.requests).toHaveLength(3);
      for (const request of harness.llm.requests.slice(1)) {
        expect(request.system).toContain('你是「小满」');
        expect(request.system).toContain('PERSONA_BODY_MARKER_B');
        expect(request.system).not.toContain('你是「阿橘」');
        expect(request.system).not.toContain('PERSONA_BODY_MARKER_A');
      }

      // Unchanged reload keeps version and loadedAt.
      await emitText(
        harness,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-a-2' }),
      );
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(reloadedAt);
      const unchangedReply = harness.sent.filter((entry) => entry.groupId === 'group-a').at(-1);
      expect(unchangedReply?.text).toContain('未变化');
      expect(unchangedReply?.text).toContain(versionB);

      // Invalid file keeps the previous valid snapshot and hides raw error/path/body.
      writePersonaFile(personaFile, BROKEN_PERSONA_MARKDOWN);
      await emitText(
        harness,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-a-3' }),
      );
      expect(harness.runtime.persona.name).toBe('小满');
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(reloadedAt);
      const invalidReply = harness.sent.filter((entry) => entry.groupId === 'group-a').at(-1);
      expect(invalidReply?.text).toContain('继续使用原版本');
      expect(invalidReply?.text).toContain(versionB);
      assertNoSensitiveReply(invalidReply?.text, [
        personaPathMarker,
        'PERSONA_BODY_MARKER_B',
        'Invalid persona file',
        'Failed to read',
        'persona.md',
      ]);

      await emitText(
        harness,
        makeMention('INVALID_AFTER_RELOAD', {
          groupId: 'group-b',
          messageId: 'mention-b-after-invalid',
          timestamp: harness.clock.now(),
        }),
        { settle: true },
      );
      expect(harness.llm.requests).toHaveLength(4);
      expect(harness.llm.requests[3]?.system).toContain('你是「小满」');
      expect(harness.llm.requests[3]?.system).toContain('PERSONA_BODY_MARKER_B');
      expect(harness.llm.requests[3]?.system).not.toContain('PERSONA_BODY_MARKER_A');

      await emitText(
        harness,
        makeAdminInbound('/persona', { groupId: 'group-a', messageId: 'persona-a-2' }),
      );
      const personaAfterInvalid = harness.sent
        .filter((entry) => entry.groupId === 'group-a')
        .at(-1);
      expect(personaAfterInvalid?.text).toContain('名称 小满');
      expect(personaAfterInvalid?.text).toContain(versionB);
      expect(personaAfterInvalid?.text).toContain(String(reloadedAt));
      assertNoSensitiveReply(personaAfterInvalid?.text, [
        personaPathMarker,
        'PERSONA_BODY_MARKER_A',
        'PERSONA_BODY_MARKER_B',
        'Invalid persona file',
        'Failed to read',
      ]);

      for (const line of harness.logs) {
        expect(line).not.toContain(personaPathMarker);
        expect(line).not.toContain('PERSONA_BODY_MARKER_A');
        expect(line).not.toContain('PERSONA_BODY_MARKER_B');
        expect(line).not.toContain('Invalid persona file');
        expect(line).not.toContain('Failed to read');
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('logs sanitized warn categories for admin /reload and auto-refresh failures, deduping repeated auto failures until recovery', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    const brokenWithMarker = [
      '# 坏文件',
      '',
      '## 未知',
      'BROKEN_PERSONA_BODY_MARKER 完整人格正文',
      '',
    ].join('\n');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const versionA = computePersonaVersion(parsePersonaMarkdown(PERSONA_A_MARKDOWN, personaFile));
    const harness = await createRuntimeHarness({
      personaFile,
      loggingFormat: 'json',
    });
    const personWarns = (): Array<Record<string, unknown>> =>
      harness.logs.flatMap((line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          return parsed.level === 'warn' && parsed.component === 'persona' ? [parsed] : [];
        } catch {
          return [];
        }
      });
    try {
      expect(harness.runtime.personaVersion).toBe(versionA);

      unlinkSync(personaFile);
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-missing-1',
          segments: [{ type: 'text', text: '缺失文件一' }],
        }),
      );
      let warns = personWarns();
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatchObject({
        level: 'warn',
        component: 'persona',
        message: '人格刷新失败（类别：文件不存在）',
        data: { category: 'file_not_found' },
        timestamp: BASE_TIME,
      });
      expect(harness.runtime.personaVersion).toBe(versionA);

      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-missing-2',
          segments: [{ type: 'text', text: '缺失文件二' }],
        }),
      );
      await harness.clock.advanceBy(1_000);
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-missing-3',
          segments: [{ type: 'text', text: '缺失文件三' }],
        }),
      );
      expect(personWarns()).toHaveLength(1);
      expect(harness.runtime.personaVersion).toBe(versionA);

      writePersonaFile(personaFile, brokenWithMarker);
      await harness.clock.advanceBy(1_000);
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-invalid-1',
          segments: [{ type: 'text', text: '损坏文件一' }],
        }),
      );
      warns = personWarns();
      expect(warns).toHaveLength(2);
      expect(warns[1]).toMatchObject({
        level: 'warn',
        component: 'persona',
        message: '人格刷新失败（类别：解析或校验失败）',
        data: { category: 'invalid_content' },
        timestamp: BASE_TIME + 2_000,
      });
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-invalid-2',
          segments: [{ type: 'text', text: '损坏文件二' }],
        }),
      );
      expect(personWarns()).toHaveLength(2);

      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await harness.clock.advanceBy(1_000);
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-recovered',
          segments: [{ type: 'text', text: '恢复文件' }],
        }),
      );
      expect(harness.runtime.persona.name).toBe('小满');
      expect(personWarns()).toHaveLength(2);

      writePersonaFile(personaFile, brokenWithMarker);
      await harness.clock.advanceBy(1_000);
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-invalid-3',
          segments: [{ type: 'text', text: '再次损坏' }],
        }),
      );
      warns = personWarns();
      expect(warns).toHaveLength(3);
      expect(warns[2]).toMatchObject({
        level: 'warn',
        component: 'persona',
        message: '人格刷新失败（类别：解析或校验失败）',
        data: { category: 'invalid_content' },
        timestamp: BASE_TIME + 4_000,
      });

      const versionB = harness.runtime.personaVersion;
      await harness.clock.advanceBy(1_000);
      await emitText(harness, makeAdminInbound('/reload', { messageId: 'admin-reload-failure' }));
      warns = personWarns();
      expect(warns).toHaveLength(4);
      expect(warns[3]).toMatchObject({
        level: 'warn',
        component: 'persona',
        message: '人格刷新失败（类别：解析或校验失败）',
        data: { category: 'invalid_content' },
        timestamp: BASE_TIME + 5_000,
      });
      expect(harness.runtime.personaVersion).toBe(versionB);
      const reloadReply = harness.sent.at(-1);
      expect(reloadReply?.text).toBe(
        `人格文件无效或读取失败，继续使用原版本（版本 ${versionB}）。`,
      );

      // /reload resets auto-refresh dedup, so the next same-category auto failure logs again.
      await harness.clock.advanceBy(1_000);
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'auto-invalid-after-admin-reload',
          segments: [{ type: 'text', text: '管理员重载后再核对' }],
        }),
      );
      warns = personWarns();
      expect(warns).toHaveLength(5);
      expect(warns[4]).toMatchObject({
        level: 'warn',
        component: 'persona',
        message: '人格刷新失败（类别：解析或校验失败）',
        data: { category: 'invalid_content' },
        timestamp: BASE_TIME + 6_000,
      });
      expect(harness.runtime.personaVersion).toBe(versionB);

      const warnLines = harness.logs.filter((line) => {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          return parsed.level === 'warn' && parsed.component === 'persona';
        } catch {
          return false;
        }
      });
      expect(warnLines).toHaveLength(5);
      for (const line of warnLines) {
        expect(line).not.toContain(personaFile);
        expect(line).not.toContain(tempDir);
        expect(line).not.toContain('persona.md');
        expect(line).not.toContain('PERSONA_BODY_MARKER_A');
        expect(line).not.toContain('PERSONA_BODY_MARKER_B');
        expect(line).not.toContain('BROKEN_PERSONA_BODY_MARKER');
        expect(line).not.toContain('坏文件');
        expect(line).not.toContain('Invalid persona file');
        expect(line).not.toContain('Failed to read');
        expect(line).not.toContain('ENOENT');
        expect(line).not.toContain('no such file');
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('replies no-op when no persona file is configured and never refreshes or changes state', async () => {
    const explicitPersona = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const versionA = computePersonaVersion(explicitPersona);
    const harness = await createRuntimeHarness({
      personaFile: null,
      explicitPersona,
    });
    try {
      await emitText(
        harness,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-no-file' }),
      );
      expect(harness.runtime.persona.name).toBe('阿橘');
      expect(harness.runtime.personaVersion).toBe(versionA);
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);
      expect(harness.llm.requests).toHaveLength(0);
      const reply = harness.sent.at(-1);
      expect(reply?.text).toContain('无需刷新');
      expect(reply?.text).not.toContain('persona.md');
      expect(reply?.text).not.toContain('PERSONA_BODY_MARKER_A');

      await emitText(
        harness,
        makeAdminInbound('/persona', { groupId: 'group-a', messageId: 'persona-no-file' }),
      );
      expect(harness.runtime.personaVersion).toBe(versionA);
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);
      const statusReply = harness.sent.at(-1);
      expect(statusReply?.text).toContain(explicitPersona.name);
      expect(statusReply?.text).toContain(versionA);
      expect(statusReply?.text).toContain(String(BASE_TIME));
    } finally {
      await harness.cleanup();
    }
  });

  it('does not refresh or reply for unauthorized users, bots knownBotIds, arguments, self at rest, and duplicate deliveries', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const expectedA = parsePersonaMarkdown(PERSONA_A_MARKDOWN, personaFile);
    const expectedB = parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile);
    const versionA = computePersonaVersion(expectedA);
    const versionB = computePersonaVersion(expectedB);

    const harness = await createRuntimeHarness({
      personaFile,
      verbose: true,
      adminUsers: [
        { platform: 'sim', userId: ADMIN_USER_ID },
        { platform: 'sim', userId: KNOWN_BOT_ID },
      ],
      knownBotIds: [KNOWN_BOT_ID],
    });
    try {
      const initialSent = harness.sent.length;
      // Self message at rest does not reply or change loadedAt/version.
      await emitText(
        harness,
        makeInboundMessage({
          messageId: 'self-reload',
          senderUserId: SELF_BOT_ID,
          senderNickname: '机器人',
          isSelf: true,
          segments: [{ type: 'text', text: '/reload' }],
        }),
      );
      expect(harness.sent).toHaveLength(initialSent);
      expect(harness.runtime.personaVersion).toBe(versionA);
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);
      expect(harness.llm.requests).toHaveLength(0);

      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);

      const guards: ChatMessage[] = [
        makeInboundMessage({
          messageId: 'unauth-reload',
          segments: [{ type: 'text', text: '/reload' }],
        }),
        makeInboundMessage({
          messageId: 'unauth-persona',
          segments: [{ type: 'text', text: '/persona' }],
        }),
        makeInboundMessage({
          messageId: 'spoof-nick-reload',
          senderUserId: 'sim-nick:admin',
          senderNickname: 'admin',
          segments: [{ type: 'text', text: '/reload' }],
        }),
        makeInboundMessage({
          messageId: 'bot-reload',
          senderUserId: KNOWN_BOT_ID,
          senderNickname: '友方机器人',
          isBot: true,
          segments: [{ type: 'text', text: '/reload' }],
        }),
        makeInboundMessage({
          messageId: 'known-bot-reload',
          senderUserId: KNOWN_BOT_ID,
          senderNickname: '友方机器人',
          segments: [{ type: 'text', text: '/reload' }],
        }),
        makeAdminInbound('/reload /tmp/evil-persona.md', { messageId: 'arg-reload' }),
        makeAdminInbound('/persona /tmp/evil-persona.md', { messageId: 'arg-persona' }),
      ];
      for (const message of guards) {
        await emitText(harness, message);
        expect(harness.sent).toHaveLength(initialSent);
        expect(harness.runtime.personaVersion).toBe(versionA);
        expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);
        expect(harness.llm.requests).toHaveLength(0);
      }

      const validReload = makeAdminInbound('/reload', { messageId: 'admin-reload-valid' });
      await emitText(harness, validReload);
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.sent).toHaveLength(initialSent + 1);
      const reloadReply = harness.sent.at(-1);
      expect(reloadReply?.text).toContain('已更新');
      expect(reloadReply?.text).toContain(versionA);
      expect(reloadReply?.text).toContain(versionB);
      const sendsAfterReload = harness.sent.length;
      const loadedAtAfterReload = harness.runtime.personaLoadedAt;
      const logsBeforeDuplicates = harness.logs.length;

      writePersonaFile(personaFile, PERSONA_C_MARKDOWN);
      await emitText(harness, validReload);
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(loadedAtAfterReload);
      expect(harness.sent).toHaveLength(sendsAfterReload);
      expect(harness.llm.requests).toHaveLength(0);

      const personaCmd = makeAdminInbound('/persona', { messageId: 'admin-persona-dup' });
      await emitText(harness, personaCmd);
      expect(harness.sent).toHaveLength(sendsAfterReload + 1);
      const sentAfterPersona = harness.sent.length;
      await emitText(harness, personaCmd);
      expect(harness.sent).toHaveLength(sentAfterPersona);
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(loadedAtAfterReload);
      for (const line of harness.logs.slice(logsBeforeDuplicates)) {
        expect(line).not.toContain('拒绝未授权指令');
      }
      for (const line of harness.logs) {
        expect(line).not.toContain('/tmp/evil-persona.md');
        expect(line).not.toContain('PERSONA_BODY_MARKER');
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('keeps admin mute and read-only protections intact and uses the admin reply send path', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const versionB = computePersonaVersion(parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile));

    const muted = await createRuntimeHarness({ personaFile });
    try {
      await emitText(muted, makeAdminInbound('/mute', { groupId: 'group-a', messageId: 'mute-a' }));
      const mutedSession = muted.runtime.sessionManager.getSession('group-a');
      expect(mutedSession?.getActivityStatus().adminMuted).toBe(true);
      expect(mutedSession?.getSnapshot().sendable).toBe(false);
      const sentAfterMute = muted.sent.length;
      const persistedBeforeMutedCommands = await muted.store.getGroupState({
        platform: 'sim',
        groupId: 'group-a',
      });
      expect(persistedBeforeMutedCommands?.adminMuted).toBe(true);

      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await emitText(
        muted,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-muted' }),
      );
      expect(muted.runtime.personaVersion).toBe(versionB);
      const loadedAtAfterMutedReload = muted.runtime.personaLoadedAt;
      expect(muted.sent).toHaveLength(sentAfterMute);
      expect(muted.adminSettled.at(-1)).toMatchObject({
        groupId: 'group-a',
        status: 'skipped',
        persisted: false,
      });
      expect(
        muted.runtime.sessionManager.getSession('group-a')?.getActivityStatus().adminMuted,
      ).toBe(true);
      expect(muted.runtime.sessionManager.getSession('group-a')?.getSnapshot().sendable).toBe(
        false,
      );
      expect(await muted.store.getGroupState({ platform: 'sim', groupId: 'group-a' })).toEqual(
        persistedBeforeMutedCommands,
      );

      writePersonaFile(personaFile, PERSONA_C_MARKDOWN);
      await emitText(
        muted,
        makeAdminInbound('/persona', { groupId: 'group-a', messageId: 'persona-muted' }),
      );
      expect(muted.runtime.personaVersion).toBe(versionB);
      expect(muted.runtime.personaLoadedAt).toBe(loadedAtAfterMutedReload);
      expect(muted.sent).toHaveLength(sentAfterMute + 1);
      expect(muted.sent.at(-1)?.text).toContain('当前人格');
      expect(muted.sent.at(-1)?.text).toContain(versionB);
      expect(muted.adminSettled.at(-1)).toMatchObject({
        groupId: 'group-a',
        status: 'confirmed',
        persisted: true,
      });
      expect(
        muted.runtime.sessionManager.getSession('group-a')?.getActivityStatus().adminMuted,
      ).toBe(true);
      expect(muted.runtime.sessionManager.getSession('group-a')?.getSnapshot().sendable).toBe(
        false,
      );
      expect(await muted.store.getGroupState({ platform: 'sim', groupId: 'group-a' })).toEqual(
        persistedBeforeMutedCommands,
      );

      const llmBeforeMutedMention = muted.llm.requests.length;
      const sentBeforeMutedMention = muted.sent.length;
      await emitText(
        muted,
        makeMention('静音后不应回复', {
          groupId: 'group-a',
          messageId: 'muted-mention',
          timestamp: muted.clock.now(),
        }),
        { settle: true },
      );
      expect(muted.llm.requests).toHaveLength(llmBeforeMutedMention);
      expect(muted.sent).toHaveLength(sentBeforeMutedMention);
    } finally {
      await muted.cleanup();
    }

    let readOnlyAttempts = 0;
    const readOnly = await createRuntimeHarness({
      personaFile,
      allowlist: ['group-ro'],
      onSend: () => {
        readOnlyAttempts += 1;
        return new RejectedError({
          reason: 'read_only',
          retryable: false,
          message: 'strict read-only mode',
        });
      },
    });
    try {
      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await emitText(
        readOnly,
        makeAdminInbound('/reload', { groupId: 'group-ro', messageId: 'reload-ro' }),
      );
      expect(readOnly.runtime.personaVersion).toBe(versionB);
      expect(readOnlyAttempts).toBe(1);
      expect(readOnly.sent).toHaveLength(0);
      expect(readOnly.adminSettled.at(-1)).toMatchObject({
        groupId: 'group-ro',
        status: 'rejected',
        persisted: false,
      });
    } finally {
      await readOnly.cleanup();
    }
  });

  it('skips /reload and /persona replies when the group is platform-unsendable and keeps state unchanged', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const versionB = computePersonaVersion(parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile));
    const harness = await createRuntimeHarness({ personaFile });
    try {
      await emitText(
        harness,
        makeAdminInbound('/activity', { groupId: 'group-a', messageId: 'activity-setup' }),
      );
      expect(harness.runtime.sessionManager.getSession('group-a')).toBeDefined();
      const sentAfterSetup = harness.sent.length;
      await harness.adapter.emitEvent({
        type: 'group.sendabilityChanged',
        platform: 'sim',
        groupId: 'group-a',
        status: 'muted',
        timestamp: BASE_TIME,
      });
      await harness.runtime.flushEvents();
      const unsendableSession = harness.runtime.sessionManager.getSession('group-a');
      expect(unsendableSession?.getActivityStatus().platformSendable).toBe(false);
      expect(unsendableSession?.getActivityStatus().adminMuted).toBe(false);
      expect(unsendableSession?.getSnapshot().sendable).toBe(false);

      await harness.clock.advanceBy(5_000);
      const reloadedAt = harness.clock.now();
      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await emitText(
        harness,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-platform-muted' }),
      );
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(reloadedAt);
      expect(harness.sent).toHaveLength(sentAfterSetup);
      expect(harness.adminSettled.at(-1)).toMatchObject({
        groupId: 'group-a',
        status: 'skipped',
        persisted: false,
      });
      expect(
        harness.runtime.sessionManager.getSession('group-a')?.getActivityStatus().platformSendable,
      ).toBe(false);
      expect(
        harness.runtime.sessionManager.getSession('group-a')?.getActivityStatus().adminMuted,
      ).toBe(false);
      expect(harness.runtime.sessionManager.getSession('group-a')?.getSnapshot().sendable).toBe(
        false,
      );

      writePersonaFile(personaFile, PERSONA_C_MARKDOWN);
      await emitText(
        harness,
        makeAdminInbound('/persona', { groupId: 'group-a', messageId: 'persona-platform-muted' }),
      );
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.personaLoadedAt).toBe(reloadedAt);
      expect(harness.sent).toHaveLength(sentAfterSetup);
      expect(harness.adminSettled.at(-1)).toMatchObject({
        groupId: 'group-a',
        status: 'skipped',
        persisted: false,
      });
      expect(
        harness.runtime.sessionManager.getSession('group-a')?.getActivityStatus().platformSendable,
      ).toBe(false);
      expect(
        harness.runtime.sessionManager.getSession('group-a')?.getActivityStatus().adminMuted,
      ).toBe(false);
      expect(harness.runtime.sessionManager.getSession('group-a')?.getSnapshot().sendable).toBe(
        false,
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('does not cancel an in-flight reply plan or reset session generation on /reload', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const versionA = computePersonaVersion(parsePersonaMarkdown(PERSONA_A_MARKDOWN, personaFile));
    const versionB = computePersonaVersion(parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile));

    const harness = await createRuntimeHarness({
      personaFile,
      mentionDebounceMs: 100,
      handler: (_request, index) => makeToolReply(index, [`在途回复仍送达-${index}`]),
    });
    try {
      await emitText(
        harness,
        makeMention('触发在途回复', {
          groupId: 'group-a',
          messageId: 'inflight-mention',
          timestamp: harness.clock.now(),
        }),
      );
      expect(harness.runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(0);
      expect(harness.llm.requests).toHaveLength(0);
      expect(harness.sent.filter((entry) => entry.groupId === 'group-a')).toHaveLength(0);
      const budgetBefore = await harness.runtime.budgetLedger.getGroupStatus('group-a', 'sim');

      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await emitText(
        harness,
        makeAdminInbound('/reload', { groupId: 'group-a', messageId: 'reload-inflight' }),
      );
      expect(harness.runtime.personaVersion).toBe(versionB);
      expect(harness.runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(0);
      const budgetAfterReload = await harness.runtime.budgetLedger.getGroupStatus('group-a', 'sim');
      expect(budgetAfterReload.snapshot.globalUsedTokens).toBe(
        budgetBefore.snapshot.globalUsedTokens,
      );
      expect(harness.llm.requests).toHaveLength(0);

      await harness.clock.advanceBy(1_000);
      await settleRuntime(harness.runtime, harness.clock);
      expect(harness.llm.requests).toHaveLength(1);
      expect(
        harness.sent.some(
          (entry) => entry.groupId === 'group-a' && entry.text.includes('在途回复仍送达'),
        ),
      ).toBe(true);
      expect(harness.runtime.sessionManager.getSession('group-a')?.getSessionGeneration()).toBe(0);
      expect(versionA).not.toBe(versionB);
    } finally {
      await harness.cleanup();
    }
  });
});
