import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  APP_SLUG,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultSendConfig,
  type AppConfig,
} from '../src/config/index.js';
import type { ChatMessage, Segment } from '../src/core/events.js';
import { parsePersonaMarkdown } from '../src/core/persona.js';
import { computePersonaVersion } from '../src/core/persona-state.js';
import { GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore, type Store } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const GROUP_ID = 'm8-group-canary-openid-6001';
const ADMIN_USER_ID = 'sim-admin-m8-canary-7001';
const MEMBER_USER_ID = 'sim-member-m8-canary-7002';
const SELF_BOT_ID = 'sim-bot-m8-canary-7003';
const TEXT_CANARY = 'M8_PRIVATE_TEXT_CANARY_7004';
const OLD_PERSONA_HASH_CANARY = 'sha256:M8_OLD_PERSONA_HASH_CANARY_7005';
const PERSONA_A_MARKER = 'M8_PERSONA_A_BODY_CANARY_7006';
const PERSONA_B_MARKER = 'M8_PERSONA_B_BODY_CANARY_7007';

const PERSONA_A_MARKDOWN = [
  '# 阿橘',
  '',
  '## 性格',
  `爱看动画，说话轻快。${PERSONA_A_MARKER}`,
  '',
  '## 兴趣',
  '动画：新番',
  '',
].join('\n');

const PERSONA_B_MARKDOWN = [
  '# 小满',
  '',
  '## 性格',
  `专注手冲咖啡，语气温和。${PERSONA_B_MARKER}`,
  '',
  '## 兴趣',
  '咖啡：手冲，拿铁',
  '',
].join('\n');

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-m8-events-`));
  tempDirs.push(dir);
  return dir;
}

interface StructuredLogRecord {
  readonly timestamp?: number;
  readonly level?: string;
  readonly component?: string;
  readonly message?: string;
  readonly groupId?: string;
  readonly data?: Record<string, unknown>;
}

function parseStructuredLogs(logs: readonly string[]): StructuredLogRecord[] {
  const records: StructuredLogRecord[] = [];
  for (const line of logs) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        records.push(parsed);
      }
    } catch {
      // Only JSON lines are emitted when logging.format is json.
    }
  }
  return records;
}

function eventLogs(logs: readonly string[], eventName: string): readonly StructuredLogRecord[] {
  return parseStructuredLogs(logs).filter((record) => record.data?.['event'] === eventName);
}

function memoryLogs(logs: readonly string[]): readonly StructuredLogRecord[] {
  return parseStructuredLogs(logs).filter((record) => record.component === 'memory');
}

function assertNoCanaries(value: unknown, canaries: readonly string[]): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const canary of canaries) {
    expect(text).not.toContain(canary);
  }
}

class FakeReplyLlm implements LlmClient {
  public readonly provider = 'fake-m8-events';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';
  public readonly requests: LlmChatRequest[] = [];

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve({
      text: '',
      toolCalls: [
        {
          id: `m8-call-${this.requests.length}`,
          name: 'stay_silent',
          arguments: { reason: 'synthetic' },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
    });
  }
}

function buildRuntimeConfig(options: {
  readonly dataDir: string;
  readonly personaFile: string | null;
  readonly memoryEnabled?: boolean;
  readonly contextMessages?: number;
}): AppConfig {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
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
          name: 'fake-m8-events',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-m8-events', model: 'fake-chat' },
        vision: { provider: 'fake-m8-events', model: 'fake-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [GROUP_ID] },
    logging: { level: 'debug', format: 'json', timestamp: 'off' },
    persona: { file: options.personaFile },
    admin: {
      users: [{ platform: 'sim', userId: ADMIN_USER_ID }],
      commandPrefix: '/',
    },
    budget: {
      ...createDefaultBudgetConfig(),
      dailyTokens: 100_000,
      perGroupDailyTokens: 100_000,
    },
    behavior: {
      ...behaviorDefaults,
      knownBotIds: [],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: 16,
      contextMessages: options.contextMessages ?? 100,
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
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      mediaDelayMs: 0,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
    },
    send: {
      ...createDefaultSendConfig(),
      accountPerMinute: 1_000,
      groupPerMinute: 1_000,
      dailyMaxMessages: 10_000,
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

interface Harness {
  readonly clock: ManualClock;
  readonly store: Store;
  readonly storage: SqliteStore;
  readonly llm: FakeReplyLlm;
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly logs: string[];
  readonly cleanup: () => Promise<void>;
}

async function createHarness(options: {
  readonly personaFile: string | null;
  readonly memoryEnabled?: boolean;
  readonly contextMessages?: number;
  readonly store?: Store;
  readonly startRuntime?: boolean;
}): Promise<Harness> {
  const tempDir = createTempDir();
  const clock = new ManualClock(BASE_TIME);
  const storage = await SqliteStore.open({ path: ':memory:' });
  const store = options.store ?? storage;
  const llm = new FakeReplyLlm();
  const logs: string[] = [];
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: SELF_BOT_ID,
    botNickname: '阿橘',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: () => 'confirm',
  });
  const runtime = await BotRuntime.create({
    config: buildRuntimeConfig({
      dataDir: tempDir,
      personaFile: options.personaFile,
      ...(options.memoryEnabled !== undefined ? { memoryEnabled: options.memoryEnabled } : {}),
      ...(options.contextMessages !== undefined
        ? { contextMessages: options.contextMessages }
        : {}),
    }),
    adapter,
    store,
    llmClient: llm,
    clock,
    random: () => 0.1,
    verbose: false,
    logWriter: (line) => logs.push(line),
  });
  if (options.startRuntime !== false) {
    await runtime.start();
  }
  return {
    clock,
    store,
    storage,
    llm,
    runtime,
    adapter,
    logs,
    cleanup: async () => {
      await runtime.stop().catch(() => undefined);
      await storage.close().catch(() => undefined);
    },
  };
}

function makeMessage(params: {
  readonly messageId: string;
  readonly timestamp: number;
  readonly senderUserId?: string;
  readonly senderNickname?: string;
  readonly isSelf?: boolean;
  readonly text?: string;
  readonly segments?: Segment[];
  readonly personaVersion?: string;
  readonly sessionGeneration?: number;
  readonly replyToMessageId?: string;
}): ChatMessage {
  return {
    platform: 'sim',
    groupId: GROUP_ID,
    messageId: params.messageId,
    sender: {
      userId: params.senderUserId ?? MEMBER_USER_ID,
      nickname: params.senderNickname ?? '群友',
    },
    timestamp: params.timestamp,
    segments: params.segments ?? [{ type: 'text', text: params.text ?? TEXT_CANARY }],
    isSelf: params.isSelf ?? false,
    ...(params.personaVersion !== undefined ? { personaVersion: params.personaVersion } : {}),
    ...(params.sessionGeneration !== undefined
      ? { sessionGeneration: params.sessionGeneration }
      : {}),
    ...(params.replyToMessageId !== undefined ? { replyToMessageId: params.replyToMessageId } : {}),
  };
}

async function emitMessage(harness: Harness, message: ChatMessage): Promise<void> {
  await harness.adapter.emitEvent({ type: 'message.created', message });
  await harness.runtime.flushEvents();
  await harness.clock.advanceBy(0);
  await harness.runtime.flushEvents();
}

async function waitForCondition(
  harness: Harness,
  predicate: () => boolean,
  description: string,
  maxRounds = 80,
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await harness.runtime.flushEvents();
    await harness.clock.advanceBy(0);
    await harness.runtime.flushEvents();
    if (predicate()) {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${description}`);
}

describe('M8 structured redacted runtime events', () => {
  it('emits persona refresh, admin command, session reset and reply-skip events with fixed fields only', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writeFileSync(personaFile, PERSONA_A_MARKDOWN, 'utf8');
    const versionA = computePersonaVersion(parsePersonaMarkdown(PERSONA_A_MARKDOWN, personaFile));
    const versionB = computePersonaVersion(parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile));
    const harness = await createHarness({ personaFile });
    const forbidden = [
      GROUP_ID,
      ADMIN_USER_ID,
      MEMBER_USER_ID,
      TEXT_CANARY,
      personaFile,
      tempDir,
      PERSONA_A_MARKER,
      PERSONA_B_MARKER,
      versionA,
      versionB,
      OLD_PERSONA_HASH_CANARY,
    ];
    try {
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-plain-1',
          timestamp: harness.clock.now(),
          text: '普通消息',
        }),
      );
      let personaSuccess = eventLogs(harness.logs, 'persona_refresh_succeeded');
      expect(personaSuccess).toHaveLength(1);
      expect(personaSuccess[0]).toMatchObject({
        level: 'debug',
        component: 'persona',
        data: { event: 'persona_refresh_succeeded', versionChanged: 'unchanged' },
      });
      expect(Object.keys(personaSuccess[0]?.data ?? {}).sort()).toEqual([
        'event',
        'versionChanged',
      ]);
      assertNoCanaries(personaSuccess[0], forbidden);

      writeFileSync(personaFile, PERSONA_B_MARKDOWN, 'utf8');
      await harness.clock.advanceBy(1_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-plain-2',
          timestamp: harness.clock.now(),
          text: '普通消息二',
        }),
      );
      personaSuccess = eventLogs(harness.logs, 'persona_refresh_succeeded');
      expect(personaSuccess).toHaveLength(2);
      expect(personaSuccess[1]).toMatchObject({
        level: 'debug',
        component: 'persona',
        data: { event: 'persona_refresh_succeeded', versionChanged: 'changed' },
      });
      expect(harness.runtime.persona.name).toBe('小满');
      assertNoCanaries(personaSuccess[1], forbidden);

      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-unauthorized-usage',
          timestamp: harness.clock.now(),
          senderUserId: MEMBER_USER_ID,
          text: '/usage',
        }),
      );
      let adminResults = eventLogs(harness.logs, 'admin_command_result');
      expect(adminResults.at(-1)).toMatchObject({
        level: 'debug',
        component: 'admin',
        data: { event: 'admin_command_result', command: 'usage', result: 'unauthorized' },
      });
      expect(Object.keys(adminResults.at(-1)?.data ?? {}).sort()).toEqual([
        'command',
        'event',
        'result',
      ]);
      assertNoCanaries(adminResults.at(-1), forbidden);

      await harness.clock.advanceBy(1_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-authorized-usage',
          timestamp: harness.clock.now(),
          senderUserId: ADMIN_USER_ID,
          senderNickname: '管理员',
          text: '/usage',
        }),
      );
      adminResults = eventLogs(harness.logs, 'admin_command_result');
      expect(adminResults.at(-1)?.data).toEqual({
        event: 'admin_command_result',
        command: 'usage',
        result: 'handled',
      });
      assertNoCanaries(adminResults.at(-1), forbidden);

      await harness.clock.advanceBy(1_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-new-session',
          timestamp: harness.clock.now(),
          senderUserId: ADMIN_USER_ID,
          senderNickname: '管理员',
          text: '/new',
        }),
      );
      const resetEvents = eventLogs(harness.logs, 'session_reset');
      expect(resetEvents).toHaveLength(1);
      expect(resetEvents[0]).toMatchObject({
        level: 'debug',
        component: 'session',
        data: {
          event: 'session_reset',
          result: 'success',
          generationAdvanced: 'yes',
        },
      });
      expect(Object.keys(resetEvents[0]?.data ?? {}).sort()).toEqual([
        'event',
        'generationAdvanced',
        'result',
      ]);
      assertNoCanaries(resetEvents[0], forbidden);
      adminResults = eventLogs(harness.logs, 'admin_command_result');
      expect(adminResults.at(-1)?.data).toEqual({
        event: 'admin_command_result',
        command: 'new_session',
        result: 'handled',
      });

      const duplicateNew = makeMessage({
        messageId: 'm8-new-session',
        timestamp: harness.clock.now(),
        senderUserId: ADMIN_USER_ID,
        senderNickname: '管理员',
        text: '/new',
      });
      await harness.clock.advanceBy(1_000);
      await emitMessage(harness, duplicateNew);
      adminResults = eventLogs(harness.logs, 'admin_command_result');
      expect(adminResults.at(-1)?.data).toEqual({
        event: 'admin_command_result',
        command: 'new_session',
        result: 'duplicate_message',
      });
      expect(eventLogs(harness.logs, 'session_reset')).toHaveLength(1);

      await harness.clock.advanceBy(1_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-mute',
          timestamp: harness.clock.now(),
          senderUserId: ADMIN_USER_ID,
          senderNickname: '管理员',
          text: '/mute',
        }),
      );
      await harness.clock.advanceBy(1_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-reload-skipped',
          timestamp: harness.clock.now(),
          senderUserId: ADMIN_USER_ID,
          senderNickname: '管理员',
          text: '/reload',
        }),
      );
      const skippedReplies = eventLogs(harness.logs, 'admin_reply_skipped');
      expect(skippedReplies).toHaveLength(1);
      expect(skippedReplies[0]).toMatchObject({
        level: 'debug',
        component: 'admin',
        data: {
          event: 'admin_reply_skipped',
          command: 'reload',
          reason: 'admin_muted',
        },
      });
      expect(Object.keys(skippedReplies[0]?.data ?? {}).sort()).toEqual([
        'command',
        'event',
        'reason',
      ]);
      assertNoCanaries(skippedReplies[0], forbidden);
      adminResults = eventLogs(harness.logs, 'admin_command_result');
      expect(adminResults.at(-1)?.data).toEqual({
        event: 'admin_command_result',
        command: 'reload',
        result: 'handled',
      });

      unlinkSync(personaFile);
      await harness.clock.advanceBy(1_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'm8-reload-failed',
          timestamp: harness.clock.now(),
          senderUserId: ADMIN_USER_ID,
          senderNickname: '管理员',
          text: '/reload',
        }),
      );
      const failures = eventLogs(harness.logs, 'persona_refresh_failed');
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        level: 'warn',
        component: 'persona',
        data: { event: 'persona_refresh_failed', category: 'file_not_found' },
      });
      expect(Object.keys(failures[0]?.data ?? {}).sort()).toEqual(['category', 'event']);
      assertNoCanaries(failures[0], forbidden);
    } finally {
      await harness.cleanup();
    }
  });

  it('emits structured hydration retry and recovery events without identifiers', async () => {
    const storage = await SqliteStore.open({ path: ':memory:' });
    let remainingFailures = 2;
    const store = new Proxy(storage, {
      get(target, prop) {
        if (prop === 'getGroupState') {
          return async (params: Parameters<SqliteStore['getGroupState']>[0]) => {
            if (remainingFailures > 0) {
              remainingFailures -= 1;
              throw new Error(`synthetic hydration failure ${TEXT_CANARY}`);
            }
            return target.getGroupState(params);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === 'function'
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      },
    }) as Store;
    const harness = await createHarness({ personaFile: null, store });
    try {
      const session = harness.runtime.sessionManager.getOrCreateSession(GROUP_ID);
      expect(session).not.toBeNull();
      if (session === null) {
        return;
      }
      await session.waitForHydration();
      expect(session.isGroupStateHydrationFailed()).toBe(true);
      expect(eventLogs(harness.logs, 'group_state_hydration_retry')).toHaveLength(0);

      await harness.clock.advanceBy(GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS);
      await session.retryGroupStateHydrationIfDue();
      let retryEvents = eventLogs(harness.logs, 'group_state_hydration_retry');
      expect(session.isGroupStateHydrationFailed()).toBe(true);
      expect(retryEvents).toHaveLength(1);
      expect(retryEvents[0]).toMatchObject({
        level: 'debug',
        component: 'session',
        data: { event: 'group_state_hydration_retry', result: 'failed' },
      });

      await harness.clock.advanceBy(GROUP_STATE_HYDRATION_RETRY_INTERVAL_MS);
      await session.retryGroupStateHydrationIfDue();
      retryEvents = eventLogs(harness.logs, 'group_state_hydration_retry');
      expect(session.isGroupStateHydrationFailed()).toBe(false);
      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[1]).toMatchObject({
        level: 'debug',
        component: 'session',
        data: { event: 'group_state_hydration_retry', result: 'recovered' },
      });
      for (const record of retryEvents) {
        expect(Object.keys(record.data ?? {}).sort()).toEqual(['event', 'result']);
        assertNoCanaries(record, [GROUP_ID, MEMBER_USER_ID, ADMIN_USER_ID, TEXT_CANARY]);
      }
    } finally {
      await harness.cleanup();
    }
  });

  it('emits one per-reply context isolation summary with stale generation and persona counts', async () => {
    const tempDir = createTempDir();
    const personaFile = path.join(tempDir, 'persona.md');
    writeFileSync(personaFile, PERSONA_A_MARKDOWN, 'utf8');
    const harness = await createHarness({ personaFile, contextMessages: 100 });
    try {
      const session = harness.runtime.sessionManager.getOrCreateSession(GROUP_ID);
      expect(session).not.toBeNull();
      if (session === null) {
        return;
      }
      await session.waitForHydration();
      await harness.store.insertMessage(
        makeMessage({
          messageId: 'old-gen-1',
          timestamp: BASE_TIME + 1_000,
          text: `旧代消息一 ${TEXT_CANARY}`,
          sessionGeneration: 0,
        }),
      );
      await harness.store.insertMessage(
        makeMessage({
          messageId: 'old-gen-2',
          timestamp: BASE_TIME + 1_050,
          text: `旧代消息二 ${TEXT_CANARY}`,
          sessionGeneration: 0,
        }),
      );
      const reset = await session.resetShortTermSession({
        resetMessageId: 'seed-reset-message',
        updatedAt: BASE_TIME,
      });
      expect(reset.advanced).toBe(true);
      expect(session.getSessionGeneration()).toBe(1);

      await harness.store.insertMessage(
        makeMessage({
          messageId: 'stale-self-2',
          timestamp: BASE_TIME + 1_200,
          senderUserId: SELF_BOT_ID,
          senderNickname: '阿橘',
          isSelf: true,
          text: `旧人格发言二 ${TEXT_CANARY}`,
          personaVersion: OLD_PERSONA_HASH_CANARY,
          sessionGeneration: 1,
        }),
      );
      await harness.store.insertMessage(
        makeMessage({
          messageId: 'stale-self-1',
          timestamp: BASE_TIME + 1_300,
          senderUserId: SELF_BOT_ID,
          senderNickname: '阿橘',
          isSelf: true,
          text: `旧人格发言一 ${TEXT_CANARY}`,
          sessionGeneration: 1,
          replyToMessageId: 'stale-self-2',
          segments: [
            { type: 'reply', messageId: 'stale-self-2' },
            { type: 'text', text: `旧人格发言一 ${TEXT_CANARY}` },
          ],
        }),
      );

      await harness.clock.advanceBy(2_000);
      await emitMessage(
        harness,
        makeMessage({
          messageId: 'trigger-isolation',
          timestamp: harness.clock.now(),
          senderUserId: MEMBER_USER_ID,
          text: `触发回复 ${TEXT_CANARY}`,
          replyToMessageId: 'stale-self-1',
          segments: [
            { type: 'reply', messageId: 'stale-self-1' },
            { type: 'at', userId: SELF_BOT_ID, name: '阿橘' },
            { type: 'text', text: `触发回复 ${TEXT_CANARY}` },
          ],
        }),
      );
      await waitForCondition(
        harness,
        () => eventLogs(harness.logs, 'reply_context_isolation').length > 0,
        'reply_context_isolation event',
      );
      await waitForCondition(
        harness,
        () => harness.llm.requests.length >= 1,
        'synthetic reply model call',
      );

      const isolationEvents = eventLogs(harness.logs, 'reply_context_isolation');
      expect(isolationEvents).toHaveLength(1);
      expect(isolationEvents[0]).toMatchObject({
        level: 'debug',
        component: 'context',
        data: {
          event: 'reply_context_isolation',
          excludedStaleGenerationMessages: 2,
          excludedStalePersonaMessages: 2,
        },
      });
      expect(Object.keys(isolationEvents[0]?.data ?? {}).sort()).toEqual([
        'event',
        'excludedStaleGenerationMessages',
        'excludedStalePersonaMessages',
      ]);
      expect(typeof isolationEvents[0]?.data?.['excludedStaleGenerationMessages']).toBe('number');
      expect(typeof isolationEvents[0]?.data?.['excludedStalePersonaMessages']).toBe('number');
      assertNoCanaries(isolationEvents[0], [
        GROUP_ID,
        MEMBER_USER_ID,
        ADMIN_USER_ID,
        TEXT_CANARY,
        OLD_PERSONA_HASH_CANARY,
        PERSONA_A_MARKER,
        personaFile,
        tempDir,
      ]);
    } finally {
      await harness.cleanup();
    }
  });

  it('forwards memory log entry.event into runtime log data', async () => {
    const harness = await createHarness({
      personaFile: null,
      memoryEnabled: true,
      startRuntime: false,
    });
    try {
      expect(harness.runtime.memoryService).toBeDefined();
      const result = await harness.runtime.memoryService!.runDueOnce();
      expect(result.ran).toBe(false);
      const records = memoryLogs(harness.logs);
      expect(records.length).toBeGreaterThan(0);
      const skipped = records.find((record) => record.data?.['event'] === 'skipped_threshold');
      expect(skipped).toBeDefined();
      expect(Object.keys(skipped?.data ?? {})).toEqual(['event']);
      expect(skipped?.data?.['event']).toBe('skipped_threshold');
    } finally {
      await harness.cleanup();
    }
  });
});
