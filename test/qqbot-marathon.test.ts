import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import {
  MARATHON_DURATION_MS,
  MARATHON_EVENTS_FILENAME,
  MARATHON_GENTLE_PERSONA_RELATIVE_PATH,
  MARATHON_HEARTBEAT_INTERVAL_MS,
  MARATHON_LLM_KEY_ENV,
  MARATHON_PRE_GATE_EXIT_REASON_KEYS,
  MARATHON_STARTUP_TIMEOUT_MS,
  type MarathonShadowSummary,
  type MarathonSummaryReport,
  appendRunEventSafely,
  buildIsolatedMarathonEnv,
  resolveMarathonPaths,
  runQqbotMarathon,
  writeSummaryAtomic,
} from '../scripts/qqbot-marathon.js';
import {
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QQBOT_OP_RECONNECT,
  QQBOT_OP_RESUME,
  type QqbotFetchFn,
  type QqbotWebSocketFactory,
  type QqbotWebSocketLike,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { STOP_SIGNALS } from '../src/cli/signals.js';
import { APP_SLUG, ENV_PREFIX, redactGroupIdForLog } from '../src/config/index.js';
import type { PlatformAdapter } from '../src/core/adapter.js';
import type { LlmChatResponse, LlmClient } from '../src/llm/index.js';
import type { BotRuntime, CreateRuntimeOptions } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const MARATHON_BLANK_TEMPLATE_YAML = `adapter: qqbot
qqbot:
  enabled: true
  appId: ''
  secretFile: ./secrets/qqbot.secret
  allowAllGroups: true
  readAllMessages: true
  allowSend: false
  sendMode: free
  maxPassiveRepliesPerMsg: 50
  maxEventReplies: 10
  proactiveAccountPerMinute: 60
  proactiveGroupPerMinute: 20
  proactivePerGroupDaily: null
  inboundMaxContentLength: 100000
  inboundMaxAttachments: 100
  inboundMaxMsgElements: 500
  inboundMaxFaceExtJsonBytes: 65536

llm:
  providers:
    - name: marathon
      kind: openai
      baseUrl: ''
      apiKeyEnv: ${MARATHON_LLM_KEY_ENV}
  slots:
    chat:
      provider: marathon
      model: ''
    vision:
      provider: marathon
      model: ''

behavior:
  activity: lively
  maxBotMessagesPerMinute: 10000
  maxReplyMessages: 10
  maxReplyChars: 4000
  maxSessions: 100000
  contextMessages: 1000
  mentionQuota:
    windowMs: 60000
    perUser: 120
    perGroup: 3600
    global: 48000
  botMentionQuota:
    windowMs: 60000
    perUser: 120
    perGroup: 3600
    global: 48000

humanize:
  maxSegmentChars: 4000

budget:
  dailyTokens: 1000000000
  perGroupDailyTokens: null

send:
  accountPerMinute: 100000
  groupPerMinute: 100000
  dailyMaxMessages: 65536

logging:
  level: info
  format: json
`;
const TEST_APP_ID = 'FAKE_MARATHON_APP_987654';
const TEST_APP_SECRET = 'FAKE_MARATHON_SECRET_CANARY_999';
const TEST_LLM_KEY = 'sk-marathon-canary-secret-token';
const TEST_LLM_BASE_URL = 'https://llm-canary.example.invalid/v1';
const TEST_GROUP_ALPHA = 'CANARY_GROUP_ALPHA_OPENID_111';
const TEST_GROUP_BETA = 'CANARY_GROUP_BETA_OPENID_222';
const TEST_USER_ALPHA = 'CANARY_USER_ALPHA_OPENID_333';
const TEST_USER_BETA = 'CANARY_USER_BETA_OPENID_444';
const TEST_BOT_OPENID = 'CANARY_BOT_OPENID_555';
const TEST_NICKNAME_ALPHA = 'CanaryAlice';
const TEST_NICKNAME_BETA = 'CanaryBob';
const TEST_CHAT_TEXT_CANARY = 'CANARY_PRIVATE_CHAT_TEXT_DO_NOT_LEAK';
const TEST_RAW_ERROR_CANARY = 'RAW_UPSTREAM_ERROR_CANARY_SECRET';
const COLLIDING_GROUP_ONE = 'COLLIDE_ALPHA_SAME_END9';
const COLLIDING_GROUP_TWO = 'COLLIDE_BETA__SAME_END9';
const M8_SYNTHETIC_GROUP_CANARY = 'M8_SYNTHETIC_GROUP_OPENID_CANARY_777';
const M8_SYNTHETIC_USER_CANARY = 'M8_SYNTHETIC_USER_OPENID_CANARY_888';
const M8_SYNTHETIC_TEXT_CANARY = 'M8_SYNTHETIC_PRIVATE_TEXT_CANARY_999';
const M8_SYNTHETIC_PATH_CANARY = '/synthetic/secret/path/persona.md';
const M8_SYNTHETIC_HASH_CANARY = 'sha256:M8_SYNTHETIC_PERSONA_VERSION_HASH_CANARY';

const activeCleanups: Array<() => void> = [];

afterEach(() => {
  while (activeCleanups.length > 0) {
    const cleanup = activeCleanups.pop();
    if (cleanup !== undefined) {
      cleanup();
    }
  }
});

function createTempRootDir(prefix = 'marathon'): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`)));
  activeCleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createBlankTemplateObject(): Record<string, unknown> {
  return parseYaml(MARATHON_BLANK_TEMPLATE_YAML) as Record<string, unknown>;
}

function writeMarathonWorkspace(
  rootDir: string,
  options: {
    readonly mutateConfig?: (configObj: Record<string, unknown>) => void;
    readonly skipConfig?: boolean;
    readonly skipPersona?: boolean;
    readonly skipSecret?: boolean;
    readonly personaContent?: string;
    readonly secretContent?: string;
  } = {},
): ReturnType<typeof resolveMarathonPaths> {
  const paths = resolveMarathonPaths(rootDir);
  mkdirSync(paths.instanceDir, { recursive: true });
  mkdirSync(path.dirname(paths.secretFilePath), { recursive: true });

  if (!options.skipConfig) {
    const configObj = createBlankTemplateObject();
    const qqbotSection = configObj['qqbot'] as Record<string, unknown>;
    qqbotSection['appId'] = TEST_APP_ID;
    const llmSection = configObj['llm'] as {
      providers: Array<Record<string, unknown>>;
      slots: Record<string, Record<string, unknown>>;
    };
    llmSection.providers[0]!['baseUrl'] = TEST_LLM_BASE_URL;
    llmSection.slots['chat']!['model'] = 'fake-marathon-chat';
    llmSection.slots['vision']!['model'] = 'fake-marathon-vision';
    options.mutateConfig?.(configObj);
    writeFileSync(paths.configPath, stringifyYaml(configObj), 'utf8');
  }

  if (!options.skipPersona) {
    writeFileSync(
      paths.personaPath,
      options.personaContent ?? '# 测试长测人设\n\n## 性格\n随和。\n\n## 说话风格\n简短口语。\n',
      'utf8',
    );
  }

  if (!options.skipSecret) {
    writeFileSync(paths.secretFilePath, options.secretContent ?? `${TEST_APP_SECRET}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (process.platform !== 'win32') {
      chmodSync(paths.secretFilePath, 0o600);
    }
  }

  return paths;
}

function writeGentlePersona(rootDir: string, content?: string): string {
  const relativeParts = MARATHON_GENTLE_PERSONA_RELATIVE_PATH.split('/');
  const filePath = path.join(rootDir, ...relativeParts);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(
    filePath,
    content ?? readFileSync(new URL('../examples/persona.mio-gentle.md', import.meta.url), 'utf8'),
    'utf8',
  );
  return filePath;
}

interface RecordedMessagePost {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

type FakeMessageResponseHandler = (
  reqBody: Record<string, unknown>,
  call: RecordedMessagePost,
) => { readonly status: number; readonly body: unknown };

interface FakeQqbotHarness {
  readonly messagePosts: RecordedMessagePost[];
  readonly filePosts: Array<{ readonly method: string; readonly path: string }>;
  readonly fetchFn: QqbotFetchFn;
  readonly webSocketFactory: QqbotWebSocketFactory;
  readonly setNextMessageResponse: (handler: FakeMessageResponseHandler | null) => void;
  readonly getConnectionCount: () => number;
  readonly hasReceivedIdentify: () => boolean;
  readonly emitReadyNow: () => void;
  readonly pushDispatch: (eventType: string, payload: Record<string, unknown>) => void;
  readonly triggerOp7Reconnect: () => void;
  readonly triggerFatalClose: (closeCode: number) => void;
}

function createFakeQqbotHarness(
  options: {
    readonly deferReady?: boolean;
    readonly failTokenAuth?: boolean;
  } = {},
): FakeQqbotHarness {
  const messagePosts: RecordedMessagePost[] = [];
  const filePosts: Array<{ readonly method: string; readonly path: string }> = [];
  let dispatchSeq = 1;
  let tokenSeq = 0;
  let outMsgSeq = 0;
  let identifyReceived = false;
  let connectionAttemptCount = 0;
  let nextMessageHandler: FakeMessageResponseHandler | null = null;

  let activeSocketListeners: {
    message: Array<(event: { data: unknown }) => void>;
    close: Array<(event: { code: number; reason: string; wasClean: boolean }) => void>;
    setClosed: () => void;
  } | null = null;

  const emitWsMessage = (payload: Record<string, unknown>): void => {
    if (activeSocketListeners === null) {
      return;
    }
    const serialized = JSON.stringify(payload);
    for (const listener of [...activeSocketListeners.message]) {
      listener({ data: serialized });
    }
  };

  const emitReadyNow = (): void => {
    emitWsMessage({
      op: QQBOT_OP_DISPATCH,
      s: 1,
      t: 'READY',
      d: {
        version: 1,
        session_id: 'fake-marathon-session',
        user: {
          id: TEST_BOT_OPENID,
          username: 'CanaryBotName',
          bot: true,
        },
        shard: [0, 1],
      },
    });
  };

  const webSocketFactory: QqbotWebSocketFactory = () => {
    connectionAttemptCount += 1;
    const openListeners: Array<() => void> = [];
    const messageListeners: Array<(event: { data: unknown }) => void> = [];
    const closeListeners: Array<
      (event: { code: number; reason: string; wasClean: boolean }) => void
    > = [];
    let readyState = 0;

    activeSocketListeners = {
      message: messageListeners,
      close: closeListeners,
      setClosed: () => {
        readyState = 3;
      },
    };

    const fakeSocket: QqbotWebSocketLike = {
      binaryType: 'arraybuffer',
      get readyState(): number {
        return readyState;
      },
      addEventListener(eventType: string, listener: unknown): void {
        if (eventType === 'open') {
          openListeners.push(listener as () => void);
        } else if (eventType === 'message') {
          messageListeners.push(listener as (event: { data: unknown }) => void);
        } else if (eventType === 'close') {
          closeListeners.push(
            listener as (event: { code: number; reason: string; wasClean: boolean }) => void,
          );
        }
      },
      send(rawText: string): void {
        const parsed = JSON.parse(rawText) as { op: number };
        if (parsed.op === QQBOT_OP_IDENTIFY) {
          identifyReceived = true;
          if (!options.deferReady) {
            queueMicrotask(() => {
              emitReadyNow();
            });
          }
        } else if (parsed.op === QQBOT_OP_RESUME) {
          queueMicrotask(() => {
            dispatchSeq += 1;
            emitWsMessage({
              op: QQBOT_OP_DISPATCH,
              s: dispatchSeq,
              t: 'RESUMED',
              d: {},
            });
          });
        } else if (parsed.op === QQBOT_OP_HEARTBEAT) {
          queueMicrotask(() => {
            emitWsMessage({ op: QQBOT_OP_HEARTBEAT_ACK });
          });
        }
      },
      close(code = 1000, reason = ''): void {
        readyState = 3;
        for (const listener of [...closeListeners]) {
          listener({ code, reason, wasClean: true });
        }
      },
    };

    queueMicrotask(() => {
      readyState = 1;
      for (const listener of [...openListeners]) {
        listener();
      }
      emitWsMessage({
        op: QQBOT_OP_HELLO,
        d: { heartbeat_interval: 60_000 },
      });
    });

    return fakeSocket;
  };

  const fetchFn: QqbotFetchFn = (input, init) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const pathname = new URL(rawUrl).pathname;
    const method = (init?.method ?? 'GET').toUpperCase();

    if (method === 'POST' && pathname === '/app/getAppAccessToken') {
      if (options.failTokenAuth) {
        return Promise.resolve(
          new Response(JSON.stringify({ code: 100007, message: TEST_RAW_ERROR_CANARY }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      tokenSeq += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({ access_token: `FAKE_ACCESS_TOKEN_${tokenSeq}`, expires_in: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }

    if (method === 'GET' && pathname === '/gateway') {
      return Promise.resolve(
        new Response(JSON.stringify({ url: 'wss://api.sgroup.qq.com/websocket' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }

    if (method === 'POST' && /^\/v2\/groups\/[^/]+\/files$/.test(pathname)) {
      filePosts.push({ method, path: pathname });
    }
    if (method === 'POST' && /^\/v2\/groups\/[^/]+\/messages$/.test(pathname)) {
      let parsedBody: Record<string, unknown> | null = null;
      if (typeof init?.body === 'string' && init.body.length > 0) {
        try {
          parsedBody = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          parsedBody = null;
        }
      }
      const postRecord: RecordedMessagePost = { method, path: pathname, body: parsedBody };
      messagePosts.push(postRecord);
      if (nextMessageHandler !== null) {
        const customResp = nextMessageHandler(parsedBody ?? {}, postRecord);
        return Promise.resolve(
          new Response(JSON.stringify(customResp.body), {
            status: customResp.status,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      outMsgSeq += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: `FAKE_OUT_MSG_${outMsgSeq}`,
            timestamp: '2026-12-13T10:00:00+08:00',
            ext_info: { ref_idx: `REFIDX_OUT_${outMsgSeq}` },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
    }

    return Promise.resolve(
      new Response(JSON.stringify({ message: 'unexpected' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  };

  return {
    messagePosts,
    filePosts,
    fetchFn,
    webSocketFactory,
    setNextMessageResponse(handler) {
      nextMessageHandler = handler;
    },
    getConnectionCount: () => connectionAttemptCount,
    hasReceivedIdentify: () => identifyReceived,
    emitReadyNow,
    pushDispatch(eventType, payload) {
      dispatchSeq += 1;
      emitWsMessage({
        op: QQBOT_OP_DISPATCH,
        s: dispatchSeq,
        t: eventType,
        d: payload,
      });
    },
    triggerOp7Reconnect() {
      emitWsMessage({ op: QQBOT_OP_RECONNECT });
    },
    triggerFatalClose(closeCode: number) {
      if (activeSocketListeners !== null) {
        activeSocketListeners.setClosed();
        for (const listener of [...activeSocketListeners.close]) {
          listener({ code: closeCode, reason: TEST_RAW_ERROR_CANARY, wasClean: false });
        }
      }
    },
  };
}

function assertNoSensitiveCanaries(serializedText: string): void {
  const canaries = [
    TEST_APP_ID,
    TEST_APP_SECRET,
    TEST_LLM_KEY,
    TEST_LLM_BASE_URL,
    TEST_GROUP_ALPHA,
    TEST_GROUP_BETA,
    TEST_GROUP_ALPHA.slice(0, 4),
    TEST_GROUP_BETA.slice(0, 4),
    TEST_USER_ALPHA,
    TEST_USER_BETA,
    TEST_BOT_OPENID,
    TEST_NICKNAME_ALPHA,
    TEST_NICKNAME_BETA,
    TEST_CHAT_TEXT_CANARY,
    TEST_RAW_ERROR_CANARY,
    COLLIDING_GROUP_ONE,
    COLLIDING_GROUP_TWO,
    'COLL...END9',
    'CANARY_',
  ];
  for (const canary of canaries) {
    expect(serializedText).not.toContain(canary);
  }
}

async function flushMicrotasksUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (predicate()) {
    return;
  }
  throw new Error(`Condition timeout: ${label}`);
}

async function drainRuntimeEvents(runtime: BotRuntime | null | undefined): Promise<void> {
  if (runtime === null || runtime === undefined) {
    throw new Error('Marathon runtime is not ready for event drain');
  }
  await runtime.flushEvents();
}

function createShadowReportFixture(
  mutate?: (report: Record<string, unknown>) => void,
): Record<string, unknown> {
  const report: Record<string, unknown> = {
    policy: 'm7-candidate-zero-model',
    status: 'active',
    limits: {
      maxGroups: 3,
      maxTrackedMessagesPerGroup: 64,
      maxOpportunitiesPerGroup: 128,
      maxPendingWindowsPerGroup: 8,
      maxInboundEventsPerMinute: 120,
      maxFlushStepsPerEvent: 8,
    },
    modelCalls: 0,
    modelTokens: 0,
    groups: { observed: 2, tracked: 2, limited: 0 },
    events: {
      inboundMessages: 5,
      recalls: 1,
      ignored: 1,
      overloadDropped: 0,
      stateLimitDropped: 0,
      flushLimitHits: 0,
      coalescedNonTriggerMessages: 2,
      preSendReevaluations: 3,
      preSendSkips: 2,
      errors: 0,
    },
    candidateDecisions: { reply: 2, silence: 1, undecided: 2, pending: 0 },
    undecidedReasons: { semantic_judgment_required: 1, shadow_error: 1 },
    mainDecisions: { reply: 2, silence: 2, ignored: 1 },
    alignment: {
      comparablePairs: 3,
      candidateReplyMainSilence: 0,
      candidateSilenceMainReply: 0,
      bothReply: 2,
      bothSilence: 1,
      candidateUndecidedWithMain: 2,
      candidateOnly: 0,
      candidateUndecidedOnly: 0,
      mainOnly: 0,
      pendingWithoutMain: 0,
      unmatchedCandidateDecisions: 0,
      unmatchedMainDecisions: 0,
    },
    incrementalCost: {
      candidateEvaluations: 5,
      flushSteps: 1,
      modelCalls: 0,
      modelTokens: 0,
    },
    latency: { count: 2, totalDelayMs: 300, maxDelayMs: 200, averageDelayMs: 150 },
    state: { groups: 2, messages: 4, opportunities: 5 },
  };
  mutate?.(report);
  return report;
}

function createDisabledShadowReportFixture(): Record<string, unknown> {
  return createShadowReportFixture((report) => {
    report['status'] = 'disabled';
    report['groups'] = { observed: 0, tracked: 0, limited: 0 };
    report['events'] = {
      inboundMessages: 0,
      recalls: 0,
      ignored: 0,
      overloadDropped: 0,
      stateLimitDropped: 0,
      flushLimitHits: 0,
      coalescedNonTriggerMessages: 0,
      preSendReevaluations: 0,
      preSendSkips: 0,
      errors: 0,
    };
    report['candidateDecisions'] = { reply: 0, silence: 0, undecided: 0, pending: 0 };
    report['undecidedReasons'] = {};
    report['mainDecisions'] = { reply: 0, silence: 0, ignored: 0 };
    report['alignment'] = {
      comparablePairs: 0,
      candidateReplyMainSilence: 0,
      candidateSilenceMainReply: 0,
      bothReply: 0,
      bothSilence: 0,
      candidateUndecidedWithMain: 0,
      candidateOnly: 0,
      candidateUndecidedOnly: 0,
      mainOnly: 0,
      pendingWithoutMain: 0,
      unmatchedCandidateDecisions: 0,
      unmatchedMainDecisions: 0,
    };
    report['incrementalCost'] = {
      candidateEvaluations: 0,
      flushSteps: 0,
      modelCalls: 0,
      modelTokens: 0,
    };
    report['latency'] = { count: 0, totalDelayMs: 0, maxDelayMs: 0, averageDelayMs: null };
    report['state'] = { groups: 0, messages: 0, opportunities: 0 };
  });
}

interface FakeShadowRuntimeOptions {
  readonly report?: (
    callIndex: number,
    state: { readonly started: boolean; readonly stopped: boolean },
  ) => unknown;
  readonly omitReportMethod?: boolean;
  readonly stopError?: Error;
}

function createFakeShadowRuntime(options: FakeShadowRuntimeOptions = {}): {
  readonly runtime: BotRuntime;
  readonly emitAdapterEvent: (event: import('../src/core/adapter.js').AdapterEvent) => void;
  readonly getStats: () => {
    readonly started: boolean;
    readonly stopped: boolean;
    readonly reportCalls: number;
    readonly stopCalls: number;
    readonly sendCalls: number;
  };
} {
  let started = false;
  let stopped = false;
  let reportCalls = 0;
  let stopCalls = 0;
  let sendCalls = 0;
  const eventListeners = new Set<import('../src/core/adapter.js').AdapterEventHandler>();
  const adapter: PlatformAdapter = {
    platform: 'qqbot',
    selfUserId: TEST_BOT_OPENID,
    capabilities: {
      canReadAllMessages: true,
      canSendImage: false,
      canSendSticker: false,
      canFetchHistory: false,
      canPoke: false,
      canReact: false,
      observableEvents: {
        messageCreated: true,
        messageRecalled: true,
        messageUpdated: false,
        groupSendabilityChanged: true,
      },
    },
    start(): Promise<void> {
      return Promise.resolve();
    },
    stop(): Promise<void> {
      return Promise.resolve();
    },
    onEvent(handler): () => void {
      eventListeners.add(handler);
      return () => {
        eventListeners.delete(handler);
      };
    },
    onMessage(): () => void {
      return () => undefined;
    },
    getSendPolicy() {
      return { mode: 'passive-only', passiveToken: null };
    },
    sendGroupMessage(): Promise<never> {
      sendCalls += 1;
      return Promise.reject(new Error('unexpected send'));
    },
  };
  const runtime = {
    adapter,
    isGroupAllowed: (): boolean => true,
    getAllowedGroups: (): string[] => [],
    budgetLedger: {
      getDayKey: (): string => '2026-12-15',
      getDaySummary: (dayKey: string) =>
        Promise.resolve({
          dayKey,
          globalUsedTokens: 0,
          globalReservedTokens: 0,
          groups: [],
        }),
    },
    store: {},
    start: (): Promise<void> => {
      started = true;
      return Promise.resolve();
    },
    stop: (): Promise<void> => {
      stopCalls += 1;
      stopped = true;
      if (options.stopError !== undefined) {
        return Promise.reject(options.stopError);
      }
      return Promise.resolve();
    },
    ...(options.omitReportMethod === true
      ? {}
      : {
          getShadowComparisonReport: (): unknown => {
            reportCalls += 1;
            if (options.report !== undefined) {
              return options.report(reportCalls, { started, stopped });
            }
            return createShadowReportFixture();
          },
        }),
  } as unknown as BotRuntime;
  return {
    runtime,
    emitAdapterEvent: (event) => {
      for (const listener of eventListeners) {
        void listener(event);
      }
    },
    getStats: () => ({
      started,
      stopped,
      reportCalls,
      stopCalls,
      sendCalls,
    }),
  };
}

describe('qqbot marathon script', () => {
  it('enforces fixed config path, isolates residual IR1S_* vars, and validates template constraints before networking', async () => {
    const missingRoot = createTempRootDir('missing-cfg');
    writeFileSync(path.join(missingRoot, 'config.local.yaml'), 'adapter: sim\n', 'utf8');
    const missingErrors: string[] = [];
    const missingResult = await runQqbotMarathon({
      rootDir: missingRoot,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      registerSignals: false,
      info: () => undefined,
      errorOut: (line) => missingErrors.push(line),
    });
    expect(missingResult.exitCode).toBe(1);
    expect(missingResult.exitReason).toBe('preflight_failed');
    expect(missingErrors.join('\n')).toContain('data/qqbot-marathon/config.yaml');

    const rawTemplateRoot = createTempRootDir('raw-template');
    const rawTemplatePaths = resolveMarathonPaths(rawTemplateRoot);
    mkdirSync(rawTemplatePaths.instanceDir, { recursive: true });
    writeFileSync(rawTemplatePaths.configPath, MARATHON_BLANK_TEMPLATE_YAML, 'utf8');
    const rawErrors: string[] = [];
    const rawResult = await runQqbotMarathon({
      rootDir: rawTemplateRoot,
      env: {},
      registerSignals: false,
      info: () => undefined,
      errorOut: (line) => rawErrors.push(line),
    });
    expect(rawResult.exitCode).toBe(1);
    const rawText = rawErrors.join('\n');
    expect(rawText).toContain('qqbot.appId');
    expect(rawText).toContain('baseUrl');
    expect(rawText).toContain('llm.slots.chat.model');
    expect(rawText).toContain('llm.slots.vision.model');
    expect(rawText).toContain(MARATHON_LLM_KEY_ENV);
    expect(rawText).toContain('persona.md');
    expect(rawText).toContain('secrets/qqbot.secret');

    const samplePathVar = path.dirname(process.execPath);
    const isolated = buildIsolatedMarathonEnv({
      PATH: samplePathVar,
      [`${ENV_PREFIX}ADAPTER`]: 'sim',
      [`${ENV_PREFIX}QQBOT_ALLOW_SEND`]: 'true',
      [`${ENV_PREFIX}CONFIG`]: path.resolve(missingRoot, 'evil.yaml'),
      [`${ENV_PREFIX}DATA_DIR`]: path.resolve(missingRoot, 'evil-data'),
      [`${ENV_PREFIX}LLM_PROVIDER_MARATHON_API_KEY`]: 'sk-residual',
      [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY,
    });
    expect(isolated['PATH']).toBe(samplePathVar);
    expect(isolated[MARATHON_LLM_KEY_ENV]).toBe(TEST_LLM_KEY);
    expect(isolated[`${ENV_PREFIX}ADAPTER`]).toBeUndefined();
    expect(isolated[`${ENV_PREFIX}QQBOT_ALLOW_SEND`]).toBeUndefined();
    expect(isolated[`${ENV_PREFIX}CONFIG`]).toBeUndefined();
    expect(isolated[`${ENV_PREFIX}DATA_DIR`]).toBeUndefined();
    expect(isolated[`${ENV_PREFIX}LLM_PROVIDER_MARATHON_API_KEY`]).toBeUndefined();

    const badFlagsRoot = createTempRootDir('bad-flags');
    writeMarathonWorkspace(badFlagsRoot);
    const flagErrors: string[] = [];
    const flagResult = await runQqbotMarathon({
      argv: ['--config', 'other.yaml'],
      rootDir: badFlagsRoot,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      registerSignals: false,
      info: () => undefined,
      errorOut: (line) => flagErrors.push(line),
    });
    expect(flagResult.exitCode).toBe(1);
    expect(flagResult.exitReason).toBe('preflight_failed');

    const allowSendRoot = createTempRootDir('allow-send-true');
    writeMarathonWorkspace(allowSendRoot, {
      mutateConfig: (configObj) => {
        (configObj['qqbot'] as Record<string, unknown>)['allowSend'] = true;
        (configObj['store'] as Record<string, unknown>) = {
          dataDir: path.resolve(allowSendRoot, 'other-data'),
        };
        (configObj['groups'] as Record<string, unknown>) = { allowlist: ['GROUP_1'] };
        const providers = (configObj['llm'] as { providers: Array<Record<string, unknown>> })
          .providers;
        providers[0]!['apiKeyEnv'] = 'OPENAI_API_KEY';
      },
    });
    const policyErrors: string[] = [];
    const policyResult = await runQqbotMarathon({
      rootDir: allowSendRoot,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      registerSignals: false,
      info: () => undefined,
      errorOut: (line) => policyErrors.push(line),
    });
    expect(policyResult.exitCode).toBe(1);
    const policyText = policyErrors.join('\n');
    expect(policyText).toContain('allowSend');
    expect(policyText).toContain('dataDir');
    expect(policyText).toContain('allowlist');
    expect(policyText).toContain(MARATHON_LLM_KEY_ENV);
  });

  it('starts 6-hour timer only after gateway READY, isolates IR1S_* env, collects anonymized metrics, and writes leak-free summary JSON', async () => {
    const rootDir = createTempRootDir('full-6h');
    writeMarathonWorkspace(rootDir);

    const harness = createFakeQqbotHarness({ deferReady: true });
    const clock = new ManualClock(1_765_000_000_000);
    let llmCallIndex = 0;
    const fakeLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        llmCallIndex += 1;
        if (llmCallIndex === 1) {
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: 'tc-marathon-1',
                name: 'send_messages',
                arguments: { messages: [{ text: TEST_CHAT_TEXT_CANARY }] },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
            raw: {},
          });
        }
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'tc-marathon-2',
              name: 'stay_silent',
              arguments: { reason: 'observation' },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
          raw: {},
        });
      },
    };

    const terminalInfo: string[] = [];
    const terminalErrors: string[] = [];
    let memoryTick = 0;
    let gatewayReadySeen = false;
    let activeRuntime: BotRuntime | null = null;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: MARATHON_DURATION_MS,
      heartbeatIntervalMs: 3_600_000,
      registerSignals: false,
      llmClient: fakeLlm,
      random: () => 0.99,
      env: {
        [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY,
        [`${ENV_PREFIX}ADAPTER`]: 'sim',
        [`${ENV_PREFIX}QQBOT_ALLOW_SEND`]: 'true',
        [`${ENV_PREFIX}CONFIG`]: path.resolve(rootDir, 'nonexistent-decoy.yaml'),
        [`${ENV_PREFIX}DATA_DIR`]: path.resolve(rootDir, 'nonexistent-decoy-data'),
        [`${ENV_PREFIX}GROUPS_ALLOWLIST`]: 'DECOY_GROUP',
        [`${ENV_PREFIX}LLM_PROVIDER_MARATHON_API_KEY`]: 'sk-residual-key',
      },
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      memoryUsageFn: () => {
        memoryTick += 1;
        return {
          rss: 80_000_000 + memoryTick * 1_000_000,
          heapTotal: 40_000_000,
          heapUsed: 25_000_000 + memoryTick * 500_000,
          external: 2_000_000,
          arrayBuffers: 1_000_000,
        };
      },
      info: (line) => terminalInfo.push(line),
      errorOut: (line) => terminalErrors.push(line),
      onGatewayReady: (runtime) => {
        activeRuntime = runtime;
        gatewayReadySeen = true;
      },
    });

    await flushMicrotasksUntil(() => harness.hasReceivedIdentify(), 'gateway IDENTIFY sent');
    await clock.advanceBy(120_000);
    expect(gatewayReadySeen).toBe(false);

    harness.emitReadyNow();
    await flushMicrotasksUntil(() => gatewayReadySeen, 'gateway ready callback');

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'CANARY_MSG_ID_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'CANARY_MSG_ID_2',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });

    await drainRuntimeEvents(activeRuntime);
    await clock.advanceBy(2_000);
    await flushMicrotasksUntil(() => llmCallIndex >= 2, 'two llm turns settled');

    harness.triggerOp7Reconnect();
    await clock.advanceBy(2_000);
    await flushMicrotasksUntil(() => harness.getConnectionCount() >= 2, 'gateway reconnected');

    await clock.advanceBy(MARATHON_DURATION_MS - 4_000);
    const result = await runPromise;

    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('duration_completed');
    expect(result.summary).not.toBeNull();
    expect(result.summaryPath).toBe(
      path.join(rootDir, 'data', 'qqbot-marathon', 'data', 'marathon-summary.json'),
    );

    const summary = result.summary!;
    expect(summary.status).toBe('completed');
    expect(summary.configSummary.allowSend).toBe(false);
    expect(summary.configSummary.allowAllGroups).toBe(true);
    expect(summary.configSummary.readAllMessages).toBe(true);
    expect(summary.timing.gatewayReady).toBe(true);
    expect(summary.timing.targetDurationMs).toBe(MARATHON_DURATION_MS);
    expect(summary.timing.actualDurationMs).toBe(MARATHON_DURATION_MS);
    expect(summary.timing.heartbeatCount).toBe(5);
    expect(summary.groups.observedGroupsCount).toBe(2);
    expect(summary.groups.totalInboundMessages).toBe(2);
    expect(summary.groups.totalGateDecisions).toBeGreaterThanOrEqual(2);
    expect(Object.keys(summary.groups.perGroup)).toEqual(['group-1', 'group-2']);
    expect(summary.send.allowSend).toBe(false);
    expect(summary.send.actualSentCount).toBe(0);
    expect(summary.send.dailySendLedgerCount).toBe(0);
    expect(summary.send.blockedReadOnlyCount).toBe(1);
    expect(summary.send.blockedReasons['capability_unsupported']).toBe(1);
    expect(harness.messagePosts).toHaveLength(0);
    expect(harness.filePosts).toHaveLength(0);
    expect(summary.modelAndBudget.llmCalledTurns).toBe(2);
    expect(summary.modelAndBudget.reportedTotalTokens).toBe(250);
    expect(summary.modelAndBudget.budgetDays.length).toBeGreaterThanOrEqual(1);
    expect(summary.reconnectsAndErrors.gatewayConnectCount).toBeGreaterThanOrEqual(2);
    expect(summary.reconnectsAndErrors.gatewayOp7Count).toBe(1);
    expect(summary.reconnectsAndErrors.gatewayReconnectCount).toBeGreaterThanOrEqual(1);
    expect(summary.reconnectsAndErrors.gatewayCloseCodes['1000']).toBeGreaterThanOrEqual(1);
    expect(summary.memory.sampleCount).toBe(7);
    expect(summary.memory.peak?.rssBytes).toBeGreaterThan(summary.memory.initial!.rssBytes);
    expect(summary.shadowComparison.configuredEnabled).toBe(false);
    expect(summary.shadowComparison.reportAvailable).toBe(true);
    expect(summary.shadowComparison.status).toBe('disabled');
    expect(summary.shadowComparison.unavailableReason).toBeNull();

    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    const combinedTerminal = [...terminalInfo, ...terminalErrors].join('\n');
    expect(combinedTerminal).toContain('[qqbot-marathon][心跳]');
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
  });

  it('handles graceful signal stop and explicitly marks missing samples when no traffic arrives', async () => {
    const rootDir = createTempRootDir('signal-empty');
    writeMarathonWorkspace(rootDir);

    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const abortController = new AbortController();
    let readySeen = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: MARATHON_DURATION_MS,
      heartbeatIntervalMs: 60_000,
      registerSignals: false,
      signal: abortController.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: () => {
        readySeen = true;
      },
    });

    await flushMicrotasksUntil(() => readySeen, 'ready for abort stop');
    await clock.advanceBy(120_000);
    abortController.abort();

    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('abort_signal');
    expect(result.summary?.status).toBe('stopped');
    expect(result.summary?.timing.actualDurationMs).toBe(120_000);
    expect(result.summary?.missingSamples).toEqual(
      expect.arrayContaining([
        'inbound_messages',
        'gate_decisions',
        'model_usage',
        'send_candidates',
      ]),
    );
    expect(result.summary?.missingSampleNotes.length).toBeGreaterThan(0);
  });

  it('exits non-zero on startup credential error and mid-run fatal adapter error without leaking raw errors', async () => {
    const startupFailRoot = createTempRootDir('startup-fail');
    writeMarathonWorkspace(startupFailRoot);
    const badAuthHarness = createFakeQqbotHarness({ failTokenAuth: true });
    const startupErrors: string[] = [];

    const startupFailResult = await runQqbotMarathon({
      rootDir: startupFailRoot,
      clock: new ManualClock(1_765_000_000_000),
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: badAuthHarness.fetchFn,
        webSocketFactory: badAuthHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: (line) => startupErrors.push(line),
    });

    expect(startupFailResult.exitCode).toBe(1);
    expect(startupFailResult.exitReason).toBe('startup_failed');
    expect(startupFailResult.summary?.timing.gatewayReady).toBe(false);
    expect(startupFailResult.summary?.timing.actualDurationMs).toBe(0);
    expect(startupFailResult.summary?.missingSamples).toContain('gateway_session');
    assertNoSensitiveCanaries(startupErrors.join('\n'));
    assertNoSensitiveCanaries(readFileSync(startupFailResult.summaryPath!, 'utf8'));

    const midRunRoot = createTempRootDir('midrun-fatal');
    writeMarathonWorkspace(midRunRoot);
    const midRunHarness = createFakeQqbotHarness();
    const midRunClock = new ManualClock(1_765_000_000_000);
    const midRunErrors: string[] = [];
    let midRunReady = false;

    const midRunPromise = runQqbotMarathon({
      rootDir: midRunRoot,
      clock: midRunClock,
      durationMs: MARATHON_DURATION_MS,
      heartbeatIntervalMs: 60_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: midRunHarness.fetchFn,
        webSocketFactory: midRunHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: (line) => midRunErrors.push(line),
      onGatewayReady: () => {
        midRunReady = true;
      },
    });

    await flushMicrotasksUntil(() => midRunReady, 'midrun ready');
    await midRunClock.advanceBy(60_000);
    midRunHarness.triggerFatalClose(4915);

    const midRunResult = await midRunPromise;
    expect(midRunResult.exitCode).toBe(1);
    expect(midRunResult.exitReason).toBe('adapter_fatal_error');
    expect(midRunResult.summary?.status).toBe('failed');
    expect(midRunResult.summary?.exit.errorCategory).toBe('qqbot_fatal_gateway_4915');
    expect(midRunResult.summary?.reconnectsAndErrors.fatalErrorCategory).toBe(
      'qqbot_fatal_gateway_4915',
    );
    expect(midRunResult.summary?.reconnectsAndErrors.gatewayCloseCodes['4915']).toBe(1);
    assertNoSensitiveCanaries(midRunErrors.join('\n'));
    assertNoSensitiveCanaries(readFileSync(midRunResult.summaryPath!, 'utf8'));

    const fakeAdapterRoot = createTempRootDir('fake-adapter-fail');
    writeMarathonWorkspace(fakeAdapterRoot);
    const fakeAdapterErrors: string[] = [];
    const failingFakeAdapter: PlatformAdapter = {
      platform: 'qqbot',
      selfUserId: TEST_BOT_OPENID,
      capabilities: {
        canReadAllMessages: true,
        canSendImage: false,
        canSendSticker: false,
        canFetchHistory: false,
        canPoke: false,
        canReact: false,
        observableEvents: {
          messageCreated: true,
          messageRecalled: false,
          messageUpdated: false,
          groupSendabilityChanged: true,
        },
      },
      start(): Promise<void> {
        return Promise.reject(new Error(TEST_RAW_ERROR_CANARY));
      },
      stop(): Promise<void> {
        return Promise.resolve();
      },
      onEvent(): () => void {
        return () => undefined;
      },
      onMessage(): () => void {
        return () => undefined;
      },
      getSendPolicy() {
        return { mode: 'passive-only', passiveToken: null };
      },
      sendGroupMessage(): Promise<never> {
        return Promise.reject(new Error(TEST_RAW_ERROR_CANARY));
      },
    };

    const fakeAdapterResult = await runQqbotMarathon({
      rootDir: fakeAdapterRoot,
      clock: new ManualClock(1_765_000_000_000),
      registerSignals: false,
      adapter: failingFakeAdapter,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      info: () => undefined,
      errorOut: (line) => fakeAdapterErrors.push(line),
    });

    expect(fakeAdapterResult.exitCode).toBe(1);
    expect(fakeAdapterResult.exitReason).toBe('startup_failed');
    assertNoSensitiveCanaries(fakeAdapterErrors.join('\n'));
    assertNoSensitiveCanaries(readFileSync(fakeAdapterResult.summaryPath!, 'utf8'));
  });

  it('writes running heartbeat summary with null exit/endedAtIso and real budget, handles write failures, and isolates colliding redacted group IDs', async () => {
    const runningRoot = createTempRootDir('running-heartbeat');
    const runningPaths = writeMarathonWorkspace(runningRoot);
    const runningHarness = createFakeQqbotHarness();
    const runningClock = new ManualClock(1_765_000_000_000);
    let runningReady = false;
    let runningLlmCount = 0;
    let runningRuntime: BotRuntime | null = null;

    const fakeLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        runningLlmCount += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-hb-${runningLlmCount}`,
              name: 'stay_silent',
              arguments: { reason: 'check_budget' },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 110, outputTokens: 25, totalTokens: 135 },
          raw: {},
        });
      },
    };

    const runningPromise = runQqbotMarathon({
      rootDir: runningRoot,
      clock: runningClock,
      durationMs: 120_000,
      heartbeatIntervalMs: 30_000,
      registerSignals: false,
      llmClient: fakeLlm,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: runningHarness.fetchFn,
        webSocketFactory: runningHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: (runtime) => {
        runningRuntime = runtime;
        runningReady = true;
      },
    });

    await flushMicrotasksUntil(() => runningReady, 'running heartbeat ready');
    runningHarness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'HB_MSG_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(runningClock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(runningRuntime);
    await runningClock.advanceBy(1_000);
    await flushMicrotasksUntil(() => runningLlmCount >= 1, 'running llm settled');

    await runningClock.advanceBy(29_000);
    await flushMicrotasksUntil(
      () => existsSync(runningPaths.summaryPath),
      'mid-run heartbeat summary file persisted',
    );

    const midReport = JSON.parse(readFileSync(runningPaths.summaryPath, 'utf8')) as {
      status: string;
      timing: { endedAtIso: string | null };
      exit: { reason: string | null; code: number | null; errorCategory: string | null };
      send: { dailySendLedgerCount: number | null };
      modelAndBudget: {
        budgetDays: Array<{ globalUsedTokens: number }>;
        latestDayRemainingTokens: number | null;
        dailyTokenBudget: number;
      };
    };
    expect(midReport.status).toBe('running');
    expect(midReport.timing.endedAtIso).toBeNull();
    expect(midReport.exit.reason).toBeNull();
    expect(midReport.exit.code).toBeNull();
    expect(midReport.exit.errorCategory).toBeNull();
    expect(midReport.send.dailySendLedgerCount).toBe(0);
    expect(midReport.modelAndBudget.budgetDays).toHaveLength(1);
    expect(midReport.modelAndBudget.budgetDays[0]!.globalUsedTokens).toBe(135);
    expect(midReport.modelAndBudget.latestDayRemainingTokens).toBe(
      midReport.modelAndBudget.dailyTokenBudget - 135,
    );
    const dirEntriesAfterHb = readdirSync(runningPaths.dataDir);
    expect(dirEntriesAfterHb.some((entry) => entry.endsWith('.tmp'))).toBe(false);

    await runningClock.advanceBy(90_000);
    const finished = await runningPromise;
    expect(finished.exitCode).toBe(0);
    expect(finished.summary?.status).toBe('completed');
    expect(finished.summary?.timing.endedAtIso).not.toBeNull();
    expect(finished.summary?.exit.reason).toBe('duration_completed');
    expect(finished.summary?.exit.code).toBe(0);

    const collideRoot = createTempRootDir('colliding-groups');
    writeMarathonWorkspace(collideRoot);
    const collideHarness = createFakeQqbotHarness();
    const collideClock = new ManualClock(1_765_000_000_000);
    const collideTerminal: string[] = [];
    let collideReady = false;
    let collideRuntime: BotRuntime | null = null;

    const collidePromise = runQqbotMarathon({
      rootDir: collideRoot,
      clock: collideClock,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      random: () => 0.99,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: collideHarness.fetchFn,
        webSocketFactory: collideHarness.webSocketFactory,
      },
      info: (line) => collideTerminal.push(line),
      errorOut: (line) => collideTerminal.push(line),
      onGatewayReady: (runtime) => {
        collideRuntime = runtime;
        collideReady = true;
      },
    });

    await flushMicrotasksUntil(() => collideReady, 'collide ready');
    collideHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'COLLIDE_MSG_1',
      group_openid: COLLIDING_GROUP_ONE,
      timestamp: new Date(collideClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    collideHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'COLLIDE_MSG_2',
      group_openid: COLLIDING_GROUP_TWO,
      timestamp: new Date(collideClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });

    await drainRuntimeEvents(collideRuntime);
    await collideClock.advanceBy(20_000);
    const collideResult = await collidePromise;
    expect(collideResult.exitCode).toBe(0);
    const collideSummary = collideResult.summary!;
    expect(collideSummary.groups.observedGroupsCount).toBe(2);
    expect(Object.keys(collideSummary.groups.perGroup)).toEqual(['group-1', 'group-2']);
    expect(collideSummary.groups.perGroup['group-1']!.inboundMessages).toBe(1);
    expect(collideSummary.groups.perGroup['group-2']!.inboundMessages).toBe(1);
    expect(collideSummary.groups.perGroup['group-1']!.gate.totalDecisions).toBe(0);
    expect(collideSummary.groups.perGroup['group-2']!.gate.totalDecisions).toBe(0);
    expect(collideSummary.groups.ambiguousAttribution.hasAmbiguity).toBe(true);
    expect(collideSummary.groups.ambiguousAttribution.candidateGroupAliases).toEqual([
      'group-1',
      'group-2',
    ]);
    expect(collideSummary.groups.ambiguousAttribution.totalGateDecisions).toBeGreaterThanOrEqual(2);
    expect(collideSummary.missingSamples).toContain('ambiguous_gate_group_attribution');
    assertNoSensitiveCanaries(readFileSync(collideResult.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(collideTerminal.join('\n'));

    const writeFailRoot = createTempRootDir('summary-write-fail');
    const writeFailPaths = writeMarathonWorkspace(writeFailRoot);
    mkdirSync(writeFailPaths.summaryPath, { recursive: true });
    const writeFailHarness = createFakeQqbotHarness();
    const writeFailClock = new ManualClock(1_765_000_000_000);
    const writeFailErrors: string[] = [];
    let writeFailReady = false;

    const writeFailPromise = runQqbotMarathon({
      rootDir: writeFailRoot,
      clock: writeFailClock,
      durationMs: 25_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: writeFailHarness.fetchFn,
        webSocketFactory: writeFailHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: (line) => writeFailErrors.push(line),
      onGatewayReady: () => {
        writeFailReady = true;
      },
    });

    await flushMicrotasksUntil(() => writeFailReady, 'write fail ready');
    await writeFailClock.advanceBy(10_000);
    await flushMicrotasksUntil(
      () => writeFailErrors.some((line) => line.includes('写入失败')),
      'heartbeat write failure reported',
    );
    await writeFailClock.advanceBy(15_000);
    const writeFailResult = await writeFailPromise;
    expect(writeFailResult.exitCode).toBe(1);
    expect(writeFailResult.exitReason).toBe('summary_write_failed');
    expect(writeFailResult.summaryPath).toBeNull();
    expect(
      writeFailResult.summary?.reconnectsAndErrors.summaryWriteFailureCount,
    ).toBeGreaterThanOrEqual(2);
    expect(writeFailErrors.join('\n')).toContain('写入失败');
    const writeFailEntries = readdirSync(writeFailPaths.dataDir);
    expect(writeFailEntries.some((entry) => entry.endsWith('.tmp'))).toBe(false);
  });

  it('aborts startup on timeout when READY never arrives and prevents reconnects when interrupted during startup', async () => {
    const timeoutRoot = createTempRootDir('startup-timeout');
    writeMarathonWorkspace(timeoutRoot);
    const timeoutHarness = createFakeQqbotHarness({ deferReady: true });
    const timeoutClock = new ManualClock(1_765_000_000_000);
    const timeoutErrors: string[] = [];

    const timeoutPromise = runQqbotMarathon({
      rootDir: timeoutRoot,
      clock: timeoutClock,
      startupTimeoutMs: MARATHON_STARTUP_TIMEOUT_MS,
      durationMs: MARATHON_DURATION_MS,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: timeoutHarness.fetchFn,
        webSocketFactory: timeoutHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: (line) => timeoutErrors.push(line),
    });

    await flushMicrotasksUntil(() => timeoutHarness.hasReceivedIdentify(), 'timeout IDENTIFY sent');
    await timeoutClock.advanceBy(MARATHON_STARTUP_TIMEOUT_MS);
    const timeoutResult = await timeoutPromise;

    expect(timeoutResult.exitCode).toBe(1);
    expect(timeoutResult.exitReason).toBe('startup_timeout');
    expect(timeoutResult.summary?.status).toBe('failed');
    expect(timeoutResult.summary?.timing.gatewayReady).toBe(false);
    expect(timeoutResult.summary?.exit.errorCategory).toBe('startup_timeout');
    expect(timeoutErrors.join('\n')).toContain('启动超时');
    expect(timeoutHarness.getConnectionCount()).toBe(1);
    assertNoSensitiveCanaries(timeoutErrors.join('\n'));
    assertNoSensitiveCanaries(readFileSync(timeoutResult.summaryPath!, 'utf8'));

    const preStartRoot = createTempRootDir('abort-before-connect');
    writeMarathonWorkspace(preStartRoot);
    const preStartHarness = createFakeQqbotHarness({ deferReady: true });
    const preStartAbort = new AbortController();
    const preStartPromise = runQqbotMarathon({
      rootDir: preStartRoot,
      clock: new ManualClock(1_765_000_000_000),
      startupTimeoutMs: MARATHON_STARTUP_TIMEOUT_MS,
      registerSignals: false,
      signal: preStartAbort.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: preStartHarness.fetchFn,
        webSocketFactory: preStartHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
    });
    preStartAbort.abort();
    const preStartResult = await preStartPromise;
    expect(preStartResult.exitCode).toBe(0);
    expect(preStartResult.exitReason).toBe('abort_signal');
    expect(preStartHarness.getConnectionCount()).toBe(0);

    const midStartRoot = createTempRootDir('abort-waiting-ready');
    writeMarathonWorkspace(midStartRoot);
    const midStartHarness = createFakeQqbotHarness({ deferReady: true });
    const midStartClock = new ManualClock(1_765_000_000_000);
    const midStartAbort = new AbortController();
    const midStartErrors: string[] = [];

    const midStartPromise = runQqbotMarathon({
      rootDir: midStartRoot,
      clock: midStartClock,
      startupTimeoutMs: MARATHON_STARTUP_TIMEOUT_MS,
      durationMs: MARATHON_DURATION_MS,
      registerSignals: false,
      signal: midStartAbort.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: midStartHarness.fetchFn,
        webSocketFactory: midStartHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: (line) => midStartErrors.push(line),
    });

    await flushMicrotasksUntil(
      () => midStartHarness.hasReceivedIdentify(),
      'mid-start IDENTIFY sent',
    );
    await midStartClock.advanceBy(30_000);
    midStartAbort.abort();
    const midStartResult = await midStartPromise;

    await midStartClock.advanceBy(MARATHON_STARTUP_TIMEOUT_MS + 60_000);
    expect(midStartResult.exitCode).toBe(0);
    expect(midStartResult.exitReason).toBe('abort_signal');
    expect(midStartResult.summary?.timing.gatewayReady).toBe(false);
    expect(midStartErrors).toHaveLength(0);
    expect(midStartHarness.getConnectionCount()).toBe(1);
  });

  it('enforces fixed 60s heartbeat, 6h duration, 3min startup timeout defaults and rejects YAML missing explicit allowSend: false', async () => {
    expect(MARATHON_HEARTBEAT_INTERVAL_MS).toBe(60_000);
    expect(MARATHON_DURATION_MS).toBe(6 * 60 * 60 * 1_000);
    expect(MARATHON_STARTUP_TIMEOUT_MS).toBe(3 * 60 * 1_000);

    const missingAllowSendRoot = createTempRootDir('missing-allow-send');
    writeMarathonWorkspace(missingAllowSendRoot, {
      mutateConfig: (configObj) => {
        const qqbotSection = configObj['qqbot'] as Record<string, unknown>;
        delete qqbotSection['allowSend'];
      },
    });
    const missingAllowSendHarness = createFakeQqbotHarness();
    let fetchInvoked = false;
    const guardedFetch: QqbotFetchFn = (input, init) => {
      fetchInvoked = true;
      return missingAllowSendHarness.fetchFn(input, init);
    };
    const missingAllowSendErrors: string[] = [];
    const missingAllowSendResult = await runQqbotMarathon({
      rootDir: missingAllowSendRoot,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: guardedFetch,
        webSocketFactory: missingAllowSendHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: (line) => missingAllowSendErrors.push(line),
    });
    expect(missingAllowSendResult.exitCode).toBe(1);
    expect(missingAllowSendResult.exitReason).toBe('preflight_failed');
    expect(missingAllowSendResult.summaryPath).toBeNull();
    expect(missingAllowSendErrors.join('\n')).toContain('allowSend');
    expect(fetchInvoked).toBe(false);
    expect(missingAllowSendHarness.getConnectionCount()).toBe(0);

    const defaultTimeoutRoot = createTempRootDir('default-startup-timeout');
    writeMarathonWorkspace(defaultTimeoutRoot);
    const defaultTimeoutHarness = createFakeQqbotHarness({ deferReady: true });
    const defaultTimeoutClock = new ManualClock(1_765_000_000_000);
    let defaultTimeoutSettled = false;

    const defaultTimeoutPromise = runQqbotMarathon({
      rootDir: defaultTimeoutRoot,
      clock: defaultTimeoutClock,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: defaultTimeoutHarness.fetchFn,
        webSocketFactory: defaultTimeoutHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
    }).finally(() => {
      defaultTimeoutSettled = true;
    });

    await flushMicrotasksUntil(
      () => defaultTimeoutHarness.hasReceivedIdentify(),
      'default startup timeout IDENTIFY sent',
    );
    await defaultTimeoutClock.advanceBy(179_999);
    expect(defaultTimeoutSettled).toBe(false);

    await defaultTimeoutClock.advanceBy(1);
    const defaultTimeoutResult = await defaultTimeoutPromise;
    expect(defaultTimeoutResult.exitCode).toBe(1);
    expect(defaultTimeoutResult.exitReason).toBe('startup_timeout');

    const defaultHeartbeatRoot = createTempRootDir('default-heartbeat');
    const defaultHeartbeatPaths = writeMarathonWorkspace(defaultHeartbeatRoot);
    const defaultHeartbeatHarness = createFakeQqbotHarness();
    const defaultHeartbeatClock = new ManualClock(1_765_000_000_000);
    const defaultHeartbeatAbort = new AbortController();
    const defaultHeartbeatInfo: string[] = [];
    let defaultHeartbeatReady = false;

    const defaultHeartbeatPromise = runQqbotMarathon({
      rootDir: defaultHeartbeatRoot,
      clock: defaultHeartbeatClock,
      registerSignals: false,
      signal: defaultHeartbeatAbort.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: defaultHeartbeatHarness.fetchFn,
        webSocketFactory: defaultHeartbeatHarness.webSocketFactory,
      },
      info: (line) => defaultHeartbeatInfo.push(line),
      errorOut: () => undefined,
      onGatewayReady: () => {
        defaultHeartbeatReady = true;
      },
    });

    await flushMicrotasksUntil(() => defaultHeartbeatReady, 'default heartbeat ready');
    await defaultHeartbeatClock.advanceBy(59_999);
    expect(
      defaultHeartbeatInfo.filter((line) => line.includes('[qqbot-marathon][心跳]')),
    ).toHaveLength(0);

    await defaultHeartbeatClock.advanceBy(1);
    await flushMicrotasksUntil(
      () =>
        defaultHeartbeatInfo.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        existsSync(defaultHeartbeatPaths.summaryPath),
      'default 60s heartbeat emitted and persisted',
    );
    defaultHeartbeatAbort.abort();
    const defaultHeartbeatResult = await defaultHeartbeatPromise;
    expect(defaultHeartbeatResult.exitCode).toBe(0);
    expect(defaultHeartbeatResult.summary?.timing.heartbeatIntervalMs).toBe(60_000);
    expect(defaultHeartbeatResult.summary?.timing.targetDurationMs).toBe(21_600_000);
    expect(defaultHeartbeatResult.summary?.timing.heartbeatCount).toBe(1);

    const defaultDurationRoot = createTempRootDir('default-duration');
    writeMarathonWorkspace(defaultDurationRoot);
    const defaultDurationHarness = createFakeQqbotHarness();
    const defaultDurationClock = new ManualClock(1_765_000_000_000);
    let defaultDurationReady = false;
    let defaultDurationSettled = false;

    const defaultDurationPromise = runQqbotMarathon({
      rootDir: defaultDurationRoot,
      clock: defaultDurationClock,
      heartbeatIntervalMs: MARATHON_DURATION_MS,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: defaultDurationHarness.fetchFn,
        webSocketFactory: defaultDurationHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: () => {
        defaultDurationReady = true;
      },
    }).finally(() => {
      defaultDurationSettled = true;
    });

    await flushMicrotasksUntil(() => defaultDurationReady, 'default duration ready');
    await defaultDurationClock.advanceBy(21_599_999);
    expect(defaultDurationSettled).toBe(false);

    await defaultDurationClock.advanceBy(1);
    const defaultDurationResult = await defaultDurationPromise;
    expect(defaultDurationResult.exitCode).toBe(0);
    expect(defaultDurationResult.exitReason).toBe('duration_completed');
    expect(defaultDurationResult.summary?.timing.targetDurationMs).toBe(21_600_000);
    expect(defaultDurationResult.summary?.timing.actualDurationMs).toBe(21_600_000);
  });

  it('registers SIGINT handler when registerSignals=true, stops gracefully on first SIGINT, calls forceExit on second SIGINT, and cleans up listeners', async () => {
    const signalRoot = createTempRootDir('register-signals');
    writeMarathonWorkspace(signalRoot);
    const signalClock = new ManualClock(1_765_000_000_000);
    const signalInfos: string[] = [];
    const signalErrors: string[] = [];
    const forceExitCodes: number[] = [];

    let stopEntered = false;
    const stopGate = Promise.withResolvers<void>();

    const signalAdapter: PlatformAdapter = {
      platform: 'qqbot',
      selfUserId: TEST_BOT_OPENID,
      capabilities: {
        canReadAllMessages: true,
        canSendImage: true,
        canSendSticker: false,
        canFetchHistory: false,
        canPoke: false,
        canReact: false,
        observableEvents: {
          messageCreated: true,
          messageRecalled: false,
          messageUpdated: false,
          groupSendabilityChanged: true,
        },
      },
      start(): Promise<void> {
        return Promise.resolve();
      },
      async stop(): Promise<void> {
        stopEntered = true;
        await stopGate.promise;
      },
      onEvent(): () => void {
        return () => undefined;
      },
      onMessage(): () => void {
        return () => undefined;
      },
      getSendPolicy() {
        return { mode: 'passive-only', passiveToken: null };
      },
      sendGroupMessage(): Promise<never> {
        return Promise.reject(new Error('read-only'));
      },
    };

    const beforeListenersBySignal = new Map<string, readonly NodeJS.SignalsListener[]>();
    for (const signalName of STOP_SIGNALS) {
      beforeListenersBySignal.set(signalName, process.listeners(signalName as NodeJS.Signals));
    }

    let readySeen = false;
    const addedBySignal = new Map<string, NodeJS.SignalsListener[]>();

    try {
      const runPromise = runQqbotMarathon({
        rootDir: signalRoot,
        clock: signalClock,
        durationMs: MARATHON_DURATION_MS,
        heartbeatIntervalMs: MARATHON_HEARTBEAT_INTERVAL_MS,
        registerSignals: true,
        adapter: signalAdapter,
        env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
        forceExit: (code) => {
          forceExitCodes.push(code);
          stopGate.resolve();
        },
        info: (line) => signalInfos.push(line),
        errorOut: (line) => signalErrors.push(line),
        onGatewayReady: () => {
          readySeen = true;
        },
      });

      await flushMicrotasksUntil(() => readySeen, 'signal test ready');

      for (const signalName of STOP_SIGNALS) {
        const beforeList = beforeListenersBySignal.get(signalName) ?? [];
        const currentList = process.listeners(signalName as NodeJS.Signals);
        const addedListeners = currentList.filter((listener) => !beforeList.includes(listener));
        addedBySignal.set(signalName, addedListeners);
        expect(addedListeners).toHaveLength(1);
      }

      const addedSigint = addedBySignal.get('SIGINT')?.[0];
      if (addedSigint === undefined) {
        throw new Error('Expected SIGINT listener to be registered');
      }

      addedSigint('SIGINT');
      await flushMicrotasksUntil(() => stopEntered, 'graceful stop entered on first SIGINT');
      expect(forceExitCodes).toEqual([]);
      expect(signalInfos.join('\n')).toContain('收到中断信号');

      addedSigint('SIGINT');
      await signalClock.advanceBy(999);
      addedSigint('SIGINT');
      expect(forceExitCodes).toEqual([]);

      await signalClock.advanceBy(1);
      addedSigint('SIGINT');
      expect(forceExitCodes).toEqual([130]);
      expect(signalErrors.join('\n')).toContain('再次收到中断信号');

      const signalResult = await runPromise;
      expect(signalResult.exitCode).toBe(0);
      expect(signalResult.exitReason).toBe('signal_stop');
      expect(signalResult.summary?.status).toBe('stopped');
      expect(signalResult.summary?.exit.reason).toBe('signal_stop');
      expect(signalResult.summary?.exit.code).toBe(0);

      for (const signalName of STOP_SIGNALS) {
        const currentAfter = process.listeners(signalName as NodeJS.Signals);
        for (const registered of addedBySignal.get(signalName) ?? []) {
          expect(currentAfter).not.toContain(registered);
        }
        expect(currentAfter).toEqual(beforeListenersBySignal.get(signalName));
      }
    } finally {
      stopGate.resolve();
      for (const [signalName, registeredList] of addedBySignal.entries()) {
        for (const registered of registeredList) {
          process.off(signalName, registered);
        }
      }
    }
  });

  it('enables multi-group outbound POSTs and ambient proactive replies via --allow-send on untouched template while preserving quotas and overwriting prior summary', async () => {
    const sendRoot = createTempRootDir('allow-send-cli');
    const sendPaths = writeMarathonWorkspace(sendRoot);
    mkdirSync(sendPaths.dataDir, { recursive: true });
    writeFileSync(sendPaths.summaryPath, JSON.stringify({ stalePreviousReport: true }), 'utf8');

    const harness = createFakeQqbotHarness({ deferReady: true });
    const clock = new ManualClock(1_765_000_000_000);
    let llmCallSeq = 0;
    const fakeLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        llmCallSeq += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-allow-send-${llmCallSeq}`,
              name: 'send_messages',
              arguments: { messages: [{ text: `${TEST_CHAT_TEXT_CANARY}_${llmCallSeq}` }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          raw: {},
        });
      },
    };

    const terminalInfo: string[] = [];
    const terminalErrors: string[] = [];
    let gatewayReadySeen = false;
    let activeRuntime: BotRuntime | null = null;
    let capturedSendMode: string | undefined;
    let capturedAdapterMode: string | undefined;
    let capturedProactiveLimits: {
      accountPerMinute: number;
      groupPerMinute: number;
      dailyMaxMessages: number;
    } | null = null;

    const runPromise = runQqbotMarathon({
      argv: ['--allow-send'],
      rootDir: sendRoot,
      clock,
      durationMs: 90_000,
      heartbeatIntervalMs: 30_000,
      registerSignals: false,
      llmClient: fakeLlm,
      random: () => 0,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      info: (line) => terminalInfo.push(line),
      errorOut: (line) => terminalErrors.push(line),
      onGatewayReady: (runtime) => {
        activeRuntime = runtime;
        gatewayReadySeen = true;
        capturedSendMode = runtime.config.qqbot.sendMode;
        capturedAdapterMode = runtime.adapter.getSendPolicy?.(TEST_GROUP_ALPHA).mode;
        capturedProactiveLimits = {
          accountPerMinute: runtime.config.qqbot.proactiveAccountPerMinute,
          groupPerMinute: runtime.config.qqbot.proactiveGroupPerMinute,
          dailyMaxMessages: runtime.config.send.dailyMaxMessages,
        };
      },
    });

    await flushMicrotasksUntil(() => harness.hasReceivedIdentify(), 'allow-send IDENTIFY sent');
    const preReadyOutput = terminalInfo.join('\n');
    expect(preReadyOutput).toContain('--allow-send');
    expect(preReadyOutput).toContain('所有已加入');
    expect(preReadyOutput).toContain('真实发言');
    expect(preReadyOutput).toContain('sendMode=free');
    expect(preReadyOutput).toContain('marathon-summary.json');
    expect(preReadyOutput).toContain('覆盖');

    harness.emitReadyNow();
    await flushMicrotasksUntil(() => gatewayReadySeen, 'allow-send gateway ready');
    expect(capturedSendMode).toBe('free');
    expect(capturedAdapterMode).toBe('free');
    expect(capturedProactiveLimits).toEqual({
      accountPerMinute: 60,
      groupPerMinute: 20,
      dailyMaxMessages: 65536,
    });

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'ALLOW_SEND_MENTION_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(activeRuntime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => llmCallSeq >= 1, 'mention llm call settled');
    await clock.advanceBy(5_000);
    await flushMicrotasksUntil(() => harness.messagePosts.length >= 1, 'mention outbound POST');

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'ALLOW_SEND_AMBIENT_2',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(clock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(activeRuntime);
    await clock.advanceBy(7_000);
    await flushMicrotasksUntil(() => llmCallSeq >= 2, 'ambient proactive llm call settled');
    await clock.advanceBy(5_000);
    await flushMicrotasksUntil(
      () => harness.messagePosts.length >= 2,
      'ambient proactive outbound POST',
    );

    await clock.advanceBy(12_000);
    await flushMicrotasksUntil(
      () => terminalInfo.some((line) => line.includes('[qqbot-marathon][心跳]')),
      'allow-send heartbeat printed',
    );

    await clock.advanceBy(60_000);
    const result = await runPromise;

    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('duration_completed');
    expect(harness.filePosts).toHaveLength(0);
    expect(harness.messagePosts).toHaveLength(2);
    expect(harness.messagePosts[0]!.path).toBe(`/v2/groups/${TEST_GROUP_ALPHA}/messages`);
    expect(harness.messagePosts[0]!.body?.['msg_id']).toBe('ALLOW_SEND_MENTION_1');
    expect(harness.messagePosts[1]!.path).toBe(`/v2/groups/${TEST_GROUP_BETA}/messages`);
    expect(harness.messagePosts[1]!.body?.['msg_id']).toBe('ALLOW_SEND_AMBIENT_2');

    const summary = result.summary!;
    expect(summary.mode).toBe('qqbot-marathon-send');
    expect(summary.configSummary.allowSend).toBe(true);
    expect(summary.configSummary.sendMode).toBe('free');
    expect(summary.send.allowSend).toBe(true);
    expect(summary.send.sendMode).toBe('free');
    expect(summary.send.actualSentCount).toBe(2);
    expect(summary.send.dailySendLedgerCount).toBe(2);
    expect(summary.send.blockedReadOnlyCount).toBe(0);
    expect(summary.send.rejectedCount).toBe(0);
    expect(summary.groups.observedGroupsCount).toBe(2);
    expect(summary.groups.perGroup['group-1']!.send.sentCount).toBe(1);
    expect(summary.groups.perGroup['group-1']!.send.blockedReadOnlyCount).toBe(0);
    expect(summary.groups.perGroup['group-2']!.send.sentCount).toBe(1);
    expect(summary.groups.perGroup['group-2']!.gate.reasons['probability_hit']).toBe(1);
    expect(summary.missingSamples).not.toContain('send_candidates');
    expect(summary.missingSamples).not.toContain('actual_sends');

    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    expect(savedJsonText).not.toContain('stalePreviousReport');
    const heartbeatLines = terminalInfo.filter((line) => line.includes('[qqbot-marathon][心跳]'));
    expect(heartbeatLines.length).toBeGreaterThanOrEqual(2);
    expect(heartbeatLines[0]).toContain('[可发送:free]');
    expect(heartbeatLines[0]).toContain('实发=');
    expect(heartbeatLines[0]).not.toContain('只读');

    const combinedTerminal = [...terminalInfo, ...terminalErrors].join('\n');
    expect(combinedTerminal).toContain('模式=全群真实发言(sendMode=free)');
    expect(combinedTerminal).toContain('已覆盖');
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
  });

  it('supports proactive free-mode POST without msg_id, avoids capability_unsupported mislabeling in send mode, and enforces CLI-only authorization against env/config/bad-args', async () => {
    const proactiveRoot = createTempRootDir('free-proactive');
    writeMarathonWorkspace(proactiveRoot, {
      mutateConfig: (configObj) => {
        const qqbotSection = configObj['qqbot'] as Record<string, unknown>;
        qqbotSection['allowSend'] = true;
        qqbotSection['maxPassiveRepliesPerMsg'] = 1;
        configObj['admin'] = {
          users: [{ platform: 'qqbot', userId: TEST_USER_ALPHA }],
          commandPrefix: '/',
        };
      },
    });
    const proactiveHarness = createFakeQqbotHarness();
    const proactiveClock = new ManualClock(1_765_000_000_000);
    let proactiveTurnSeq = 0;
    const proactiveLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        proactiveTurnSeq += 1;
        if (proactiveTurnSeq === 1) {
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: 'tc-proactive-1',
                name: 'send_messages',
                arguments: {
                  messages: [
                    { text: `${TEST_CHAT_TEXT_CANARY}_第一条` },
                    { text: '完全不同的补充短句，用于测试自由模式主动发送路径。' },
                  ],
                },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            raw: {},
          });
        }
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'tc-proactive-2',
              name: 'send_messages',
              arguments: { messages: [{ text: `${TEST_CHAT_TEXT_CANARY}_REJECTED_PART` }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
          raw: {},
        });
      },
    };

    let proactiveReady = false;
    let proactiveRuntime: BotRuntime | null = null;
    const proactiveTerminal: string[] = [];
    const proactivePromise = runQqbotMarathon({
      argv: ['--allow-send'],
      rootDir: proactiveRoot,
      clock: proactiveClock,
      durationMs: 40_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      llmClient: proactiveLlm,
      random: () => 0,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: proactiveHarness.fetchFn,
        webSocketFactory: proactiveHarness.webSocketFactory,
      },
      info: (line) => proactiveTerminal.push(line),
      errorOut: (line) => proactiveTerminal.push(line),
      onGatewayReady: (runtime) => {
        proactiveRuntime = runtime;
        proactiveReady = true;
      },
    });

    await flushMicrotasksUntil(() => proactiveReady, 'proactive free mode ready');
    proactiveHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'FREE_PROACTIVE_MSG_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(proactiveClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(proactiveRuntime);
    await proactiveClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => proactiveTurnSeq >= 1, 'proactive first llm turn settled');
    await proactiveClock.advanceBy(5_000);
    await flushMicrotasksUntil(
      () => proactiveHarness.messagePosts.length >= 1,
      'first passive segment sent',
    );
    await proactiveClock.advanceBy(6_000);
    await flushMicrotasksUntil(
      () => proactiveHarness.messagePosts.length >= 2,
      'two segments sent with 2nd proactive without msg_id',
    );

    proactiveHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'FREE_ADMIN_USAGE_3',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(proactiveClock.now()).toISOString(),
      content: '/usage',
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(proactiveRuntime);
    await flushMicrotasksUntil(
      () => proactiveHarness.messagePosts.length >= 3,
      'admin reply outbound POST sent into same group bucket',
    );

    proactiveHarness.setNextMessageResponse(() => ({
      status: 403,
      body: { err_code: 40034105, message: TEST_RAW_ERROR_CANARY },
    }));
    proactiveHarness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'FREE_CAP_UNSUPPORTED_2',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(proactiveClock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(proactiveRuntime);
    await proactiveClock.advanceBy(2_000);
    await flushMicrotasksUntil(
      () => proactiveTurnSeq >= 2,
      'capability rejection llm turn settled',
    );
    await proactiveClock.advanceBy(5_000);
    await flushMicrotasksUntil(
      () => proactiveHarness.messagePosts.length >= 4,
      'capability_unsupported rejection recorded',
    );

    await proactiveClock.advanceBy(15_000);
    const proactiveResult = await proactivePromise;

    expect(proactiveResult.exitCode).toBe(0);
    expect(proactiveHarness.messagePosts).toHaveLength(4);
    expect(proactiveHarness.messagePosts[0]!.body?.['msg_id']).toBe('FREE_PROACTIVE_MSG_1');
    expect(proactiveHarness.messagePosts[1]!.body?.['msg_id']).toBeUndefined();
    expect(proactiveHarness.messagePosts[1]!.body?.['msg_seq']).toBeUndefined();
    expect(proactiveHarness.messagePosts[2]!.path).toBe(`/v2/groups/${TEST_GROUP_ALPHA}/messages`);
    expect(proactiveHarness.messagePosts[2]!.body?.['msg_id']).toBe('FREE_ADMIN_USAGE_3');

    const proactiveSummary = proactiveResult.summary!;
    expect(proactiveSummary.mode).toBe('qqbot-marathon-send');
    expect(proactiveSummary.send.allowSend).toBe(true);
    expect(proactiveSummary.send.actualSentCount).toBe(3);
    expect(proactiveSummary.send.dailySendLedgerCount).toBe(3);
    expect(proactiveSummary.send.blockedReadOnlyCount).toBe(0);
    expect(proactiveSummary.send.rejectedCount).toBe(1);
    expect(proactiveSummary.send.blockedReasons['capability_unsupported']).toBe(1);
    expect(proactiveSummary.groups.observedGroupsCount).toBe(2);
    expect(proactiveSummary.groups.perGroup['group-1']!.send.sentCount).toBe(3);
    expect(proactiveSummary.groups.perGroup['group-2']!.send.blockedReadOnlyCount).toBe(0);
    expect(proactiveSummary.groups.perGroup['group-2']!.send.rejectedCount).toBe(1);
    assertNoSensitiveCanaries(readFileSync(proactiveResult.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(proactiveTerminal.join('\n'));

    const envBlockedRoot = createTempRootDir('env-cannot-unlock');
    writeMarathonWorkspace(envBlockedRoot);
    const envBlockedHarness = createFakeQqbotHarness();
    const envBlockedClock = new ManualClock(1_765_000_000_000);
    let envBlockedReady = false;
    let envBlockedRuntime: BotRuntime | null = null;
    const envBlockedLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'tc-env-ro',
              name: 'send_messages',
              arguments: { messages: [{ text: TEST_CHAT_TEXT_CANARY }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
          raw: {},
        });
      },
    };
    const envBlockedPromise = runQqbotMarathon({
      argv: [],
      rootDir: envBlockedRoot,
      clock: envBlockedClock,
      durationMs: 15_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      llmClient: envBlockedLlm,
      env: {
        [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY,
        [`${ENV_PREFIX}QQBOT_ALLOW_SEND`]: 'true',
        [`${ENV_PREFIX}MARATHON_ALLOW_SEND`]: 'true',
        QQBOT_ALLOW_SEND: 'true',
      },
      qqbotTestOptions: {
        fetchFn: envBlockedHarness.fetchFn,
        webSocketFactory: envBlockedHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: (runtime) => {
        envBlockedRuntime = runtime;
        envBlockedReady = true;
      },
    });
    await flushMicrotasksUntil(() => envBlockedReady, 'env blocked readonly ready');
    envBlockedHarness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'ENV_RO_MSG_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(envBlockedClock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(envBlockedRuntime);
    await envBlockedClock.advanceBy(1_000);
    await drainRuntimeEvents(envBlockedRuntime);
    await envBlockedClock.advanceBy(14_000);
    const envBlockedResult = await envBlockedPromise;
    expect(envBlockedResult.exitCode).toBe(0);
    expect(envBlockedHarness.messagePosts).toHaveLength(0);
    expect(envBlockedResult.summary?.mode).toBe('qqbot-marathon-readonly');
    expect(envBlockedResult.summary?.send.allowSend).toBe(false);
    expect(envBlockedResult.summary?.send.actualSentCount).toBe(0);
    expect(envBlockedResult.summary?.send.blockedReadOnlyCount).toBe(1);

    const cfgTrueNoCliRoot = createTempRootDir('cfg-true-no-cli');
    writeMarathonWorkspace(cfgTrueNoCliRoot, {
      mutateConfig: (configObj) => {
        (configObj['qqbot'] as Record<string, unknown>)['allowSend'] = true;
      },
    });
    const noCliErrors: string[] = [];
    const noCliResult = await runQqbotMarathon({
      argv: [],
      rootDir: cfgTrueNoCliRoot,
      registerSignals: false,
      env: {
        [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY,
        [`${ENV_PREFIX}QQBOT_ALLOW_SEND`]: 'false',
      },
      info: () => undefined,
      errorOut: (line) => noCliErrors.push(line),
    });
    expect(noCliResult.exitCode).toBe(1);
    expect(noCliResult.exitReason).toBe('preflight_failed');
    expect(noCliErrors.join('\n')).toContain('--allow-send');

    const badArgCases: readonly (readonly string[])[] = [
      ['--allow-send=true'],
      ['--allow-send=false'],
      ['--allowSend'],
      ['--no-allow-send'],
      ['allow-send'],
      ['--allow-send', 'extra'],
    ];
    for (const badArgs of badArgCases) {
      const badArgHarness = createFakeQqbotHarness();
      let fetchCalled = false;
      const badArgResult = await runQqbotMarathon({
        argv: badArgs,
        rootDir: proactiveRoot,
        registerSignals: false,
        env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
        qqbotTestOptions: {
          fetchFn: (input, init) => {
            fetchCalled = true;
            return badArgHarness.fetchFn(input, init);
          },
          webSocketFactory: badArgHarness.webSocketFactory,
        },
        info: () => undefined,
        errorOut: () => undefined,
      });
      expect(badArgResult.exitCode).toBe(1);
      expect(badArgResult.exitReason).toBe('preflight_failed');
      expect(fetchCalled).toBe(false);
      expect(badArgHarness.getConnectionCount()).toBe(0);
      expect(badArgHarness.messagePosts).toHaveLength(0);
    }

    const helpLines: string[] = [];
    const helpResult = await runQqbotMarathon({
      argv: ['--help'],
      registerSignals: false,
      info: (line) => helpLines.push(line),
      errorOut: () => undefined,
    });
    expect(helpResult.exitCode).toBe(0);
    expect(helpResult.exitReason).toBe('help');
    const helpText = helpLines.join('\n');
    expect(helpText).toContain('--allow-send');
    expect(helpText).toContain('默认严格只读');
    expect(helpText).toContain('覆盖');
  });

  it('b41.105: defaults retryProactivePlainText=true when omitted, respects explicit false, logs startup notice, aggregates trigger-split protocol/recovery stats without conflating send plans with actual sends, and preserves canary redaction', async () => {
    // 1) Default omitted config => retryProactivePlainText=true, startup notice mentions extra call,
    //    and readonly mode separates mention/proactive retry recovery plans from actualSentCount=0.
    const defaultRoot = createTempRootDir('105-default-on');
    writeMarathonWorkspace(defaultRoot);
    const defaultHarness = createFakeQqbotHarness();
    const defaultClock = new ManualClock(1_765_000_000_000);
    const defaultTerminal: string[] = [];
    let defaultReady = false;
    let defaultRuntime: BotRuntime | null = null;
    let defaultCallSeq = 0;

    const defaultLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        defaultCallSeq += 1;
        switch (defaultCallSeq) {
          // Turn 1 (mention): plain_text_ignored -> retry -> send_messages (blocked in readonly!)
          case 1:
            return Promise.resolve({
              text: `${TEST_CHAT_TEXT_CANARY} ${TEST_USER_ALPHA}`,
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 2:
            return Promise.resolve({
              text: '',
              toolCalls: [
                {
                  id: 'tc-d2',
                  name: 'send_messages',
                  arguments: { messages: [{ text: TEST_CHAT_TEXT_CANARY }] },
                },
              ],
              stopReason: 'tool_use',
              raw: {},
            });
          // Turn 2 (proactive): plain_text_ignored -> retry -> send_messages (blocked in readonly!)
          case 3:
            return Promise.resolve({
              text: TEST_CHAT_TEXT_CANARY,
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 4:
            return Promise.resolve({
              text: '',
              toolCalls: [
                {
                  id: 'tc-d4',
                  name: 'send_messages',
                  arguments: { messages: [{ text: TEST_CHAT_TEXT_CANARY }] },
                },
              ],
              stopReason: 'tool_use',
              raw: {},
            });
          // Turn 3 (proactive): plain_text_ignored -> retry -> stay_silent
          case 5:
            return Promise.resolve({
              text: TEST_CHAT_TEXT_CANARY,
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 6:
            return Promise.resolve({
              text: '',
              toolCalls: [
                {
                  id: 'tc-d6',
                  name: 'stay_silent',
                  arguments: { reason: TEST_CHAT_TEXT_CANARY },
                },
              ],
              stopReason: 'tool_use',
              raw: {},
            });
          // Turn 4 (proactive): plain_text_ignored -> retry -> still plain_text_ignored
          case 7:
          case 8:
            return Promise.resolve({
              text: TEST_CHAT_TEXT_CANARY,
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          // Turn 5 (proactive): standalone [SILENT] -> NO retry, NO extra call
          default:
            return Promise.resolve({
              text: '[SILENT]',
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
        }
      },
    };

    const defaultPromise = runQqbotMarathon({
      rootDir: defaultRoot,
      clock: defaultClock,
      durationMs: 150_000,
      heartbeatIntervalMs: 60_000,
      registerSignals: false,
      random: () => 0,
      llmClient: defaultLlm,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: defaultHarness.fetchFn,
        webSocketFactory: defaultHarness.webSocketFactory,
      },
      info: (line) => defaultTerminal.push(line),
      errorOut: (line) => defaultTerminal.push(line),
      onGatewayReady: (runtime) => {
        defaultRuntime = runtime;
        defaultReady = true;
      },
    });

    await flushMicrotasksUntil(() => defaultReady, '105 default marathon ready');

    // Turn 1: mention in group alpha
    defaultHarness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'M105_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(defaultClock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(defaultRuntime);
    await defaultClock.advanceBy(1_000);
    await flushMicrotasksUntil(() => defaultCallSeq >= 2, 'turn 1 mention settled');
    await defaultClock.advanceBy(5_000);

    // Turn 2: proactive in group beta -> recover to send_messages
    defaultHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_2',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(defaultClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(defaultRuntime);
    await defaultClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => defaultCallSeq >= 4, 'turn 2 proactive send plan settled');
    await defaultClock.advanceBy(5_000);

    // Turn 3: proactive in group beta -> recover to stay_silent
    defaultHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_3',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(defaultClock.now()).toISOString(),
      content: `${TEST_CHAT_TEXT_CANARY}_3`,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(defaultRuntime);
    await defaultClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => defaultCallSeq >= 6, 'turn 3 proactive silent settled');
    await defaultClock.advanceBy(2_000);

    // Turn 4: proactive in group beta -> still failed (plain_text_ignored)
    defaultHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_4',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(defaultClock.now()).toISOString(),
      content: `${TEST_CHAT_TEXT_CANARY}_4`,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(defaultRuntime);
    await defaultClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => defaultCallSeq >= 8, 'turn 4 proactive still failed settled');
    await defaultClock.advanceBy(2_000);

    // Turn 5: proactive in group beta -> standalone [SILENT] (only 1 LLM call, callSeq=9)
    defaultHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_5',
      group_openid: TEST_GROUP_BETA,
      timestamp: new Date(defaultClock.now()).toISOString(),
      content: `${TEST_CHAT_TEXT_CANARY}_5`,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(defaultRuntime);
    await defaultClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => defaultCallSeq >= 9, 'turn 5 standalone silent settled');
    await defaultClock.advanceBy(110_000);

    const defaultRes = await defaultPromise;
    expect(defaultRes.exitCode).toBe(0);
    expect(defaultCallSeq).toBe(9);
    expect(defaultHarness.messagePosts).toHaveLength(0);

    const defaultTermText = defaultTerminal.join('\n');
    expect(defaultTermText).toContain('retryProactivePlainText=true');
    expect(defaultTermText).toContain('可能多一次模型调用');

    const defaultSummary = defaultRes.summary!;
    expect(defaultSummary.configSummary.retryProactivePlainText).toBe(true);
    expect(defaultSummary.send.actualSentCount).toBe(0);
    expect(defaultSummary.send.blockedReadOnlyCount).toBe(2);
    expect(defaultSummary.modelAndBudget.llmCalledTurns).toBe(5);
    expect(defaultSummary.modelAndBudget.retriedTurns).toBe(4);
    expect(defaultSummary.modelAndBudget.protocolsUsed).toEqual({ tools: 5 });
    expect(defaultSummary.modelAndBudget.byTrigger.mention).toEqual({
      turns: 1,
      llmCalledTurns: 1,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 0,
      retriedTurns: 1,
      plainTextRetriedTurns: 1,
      retryRecoveredToSendPlan: 1,
      retryRecoveredToSilent: 0,
      retryStillFailed: 0,
      plainTextRetryRecoveredToSendPlan: 1,
      plainTextRetryRecoveredToSilent: 0,
      plainTextRetryStillFailed: 0,
      finalOutcomes: { send_messages: 1 },
      protocolsUsed: { tools: 1 },
    });
    expect(defaultSummary.modelAndBudget.byTrigger.proactive).toEqual({
      turns: 4,
      llmCalledTurns: 4,
      firstPlainTextIgnoredTurns: 3,
      firstExplicitSilenceMarkerTurns: 1,
      retriedTurns: 3,
      plainTextRetriedTurns: 3,
      retryRecoveredToSendPlan: 1,
      retryRecoveredToSilent: 1,
      retryStillFailed: 1,
      plainTextRetryRecoveredToSendPlan: 1,
      plainTextRetryRecoveredToSilent: 1,
      plainTextRetryStillFailed: 1,
      finalOutcomes: { plain_text_ignored: 2, send_messages: 1, stay_silent: 1 },
      protocolsUsed: { tools: 4 },
    });
    expect(
      defaultSummary.groups.perGroup['group-1']!.responder.byTrigger.mention.retriedTurns,
    ).toBe(1);
    expect(
      defaultSummary.groups.perGroup['group-2']!.responder.byTrigger.proactive.retriedTurns,
    ).toBe(3);

    assertNoSensitiveCanaries(readFileSync(defaultRes.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(defaultTermText);

    // 2) Explicit retryProactivePlainText: false + json protocolMode:
    //    startup notice reports disabled, proactive plain text is NOT retried, mention still retries,
    //    and protocolsUsed records 'json'.
    const explicitOffRoot = createTempRootDir('105-explicit-off-json');
    writeMarathonWorkspace(explicitOffRoot, {
      mutateConfig: (configObj) => {
        const behavior = configObj['behavior'] as Record<string, unknown>;
        behavior['retryProactivePlainText'] = false;
        const llm = configObj['llm'] as { slots: Record<string, Record<string, unknown>> };
        llm.slots['chat']!['protocolMode'] = 'json';
      },
    });
    const offHarness = createFakeQqbotHarness();
    const offClock = new ManualClock(1_765_000_000_000);
    const offTerminal: string[] = [];
    let offReady = false;
    let offRuntime: BotRuntime | null = null;
    let offCallSeq = 0;

    const offLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        offCallSeq += 1;
        if (offCallSeq === 1) {
          // Proactive plain text in json mode -> NOT retried when explicitly false
          return Promise.resolve({
            text: TEST_CHAT_TEXT_CANARY,
            toolCalls: [],
            stopReason: 'stop',
            raw: {},
          });
        }
        if (offCallSeq === 2) {
          // Mention plain text in json mode -> STILL retried
          return Promise.resolve({
            text: TEST_CHAT_TEXT_CANARY,
            toolCalls: [],
            stopReason: 'stop',
            raw: {},
          });
        }
        return Promise.resolve({
          text: JSON.stringify({ action: 'stay_silent', reason: TEST_CHAT_TEXT_CANARY }),
          toolCalls: [],
          stopReason: 'stop',
          raw: {},
        });
      },
    };

    const offPromise = runQqbotMarathon({
      rootDir: explicitOffRoot,
      clock: offClock,
      durationMs: 30_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      random: () => 0,
      llmClient: offLlm,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: offHarness.fetchFn,
        webSocketFactory: offHarness.webSocketFactory,
      },
      info: (line) => offTerminal.push(line),
      errorOut: (line) => offTerminal.push(line),
      onGatewayReady: (runtime) => {
        offRuntime = runtime;
        offReady = true;
      },
    });

    await flushMicrotasksUntil(() => offReady, '105 explicit off ready');
    offHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_OFF_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(offClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(offRuntime);
    await offClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => offCallSeq >= 1, 'explicit off proactive settled');

    offHarness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'M105_OFF_2',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(offClock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(offRuntime);
    await offClock.advanceBy(2_000);
    await flushMicrotasksUntil(() => offCallSeq >= 3, 'explicit off mention settled');
    await offClock.advanceBy(25_000);

    const offRes = await offPromise;
    expect(offRes.exitCode).toBe(0);
    expect(offCallSeq).toBe(3);
    const offTermText = offTerminal.join('\n');
    expect(offTermText).toContain('retryProactivePlainText=false');
    expect(offTermText).toContain('显式关闭');

    const offSummary = offRes.summary!;
    expect(offSummary.configSummary.retryProactivePlainText).toBe(false);
    expect(offSummary.modelAndBudget.protocolsUsed).toEqual({ json: 2 });
    expect(offSummary.modelAndBudget.byTrigger.proactive).toEqual({
      turns: 1,
      llmCalledTurns: 1,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 0,
      retriedTurns: 0,
      plainTextRetriedTurns: 0,
      retryRecoveredToSendPlan: 0,
      retryRecoveredToSilent: 0,
      retryStillFailed: 0,
      plainTextRetryRecoveredToSendPlan: 0,
      plainTextRetryRecoveredToSilent: 0,
      plainTextRetryStillFailed: 0,
      finalOutcomes: { plain_text_ignored: 1 },
      protocolsUsed: { json: 1 },
    });
    expect(offSummary.modelAndBudget.byTrigger.mention).toEqual({
      turns: 1,
      llmCalledTurns: 1,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 0,
      retriedTurns: 1,
      plainTextRetriedTurns: 1,
      retryRecoveredToSendPlan: 0,
      retryRecoveredToSilent: 1,
      retryStillFailed: 0,
      plainTextRetryRecoveredToSendPlan: 0,
      plainTextRetryRecoveredToSilent: 1,
      plainTextRetryStillFailed: 0,
      finalOutcomes: { stay_silent: 1 },
      protocolsUsed: { json: 1 },
    });

    assertNoSensitiveCanaries(readFileSync(offRes.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(offTermText);

    // 3) Colliding redacted group IDs also isolate desensitized trigger-split stats under ambiguousAttribution
    const collideStatsRoot = createTempRootDir('105-collide-stats');
    writeMarathonWorkspace(collideStatsRoot);
    const collideStatsHarness = createFakeQqbotHarness();
    const collideStatsClock = new ManualClock(1_765_000_000_000);
    let collideStatsReady = false;
    let collideStatsRuntime: BotRuntime | null = null;
    let collideCallSeq = 0;

    const collideLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        collideCallSeq += 1;
        if (collideCallSeq === 1) {
          return Promise.resolve({
            text: TEST_CHAT_TEXT_CANARY,
            toolCalls: [],
            stopReason: 'stop',
            raw: {},
          });
        }
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'tc-col',
              name: 'stay_silent',
              arguments: { reason: TEST_CHAT_TEXT_CANARY },
            },
          ],
          stopReason: 'tool_use',
          raw: {},
        });
      },
    };

    const collideStatsPromise = runQqbotMarathon({
      rootDir: collideStatsRoot,
      clock: collideStatsClock,
      durationMs: 25_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      random: () => 0,
      llmClient: collideLlm,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: collideStatsHarness.fetchFn,
        webSocketFactory: collideStatsHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: (runtime) => {
        collideStatsRuntime = runtime;
        collideStatsReady = true;
      },
    });
    await flushMicrotasksUntil(() => collideStatsReady, '105 collide stats ready');
    collideStatsHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_COL_1',
      group_openid: COLLIDING_GROUP_ONE,
      timestamp: new Date(collideStatsClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(collideStatsRuntime);
    await collideStatsClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => collideCallSeq >= 2, 'collide group 1 retry settled');
    collideStatsHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'M105_COL_2',
      group_openid: COLLIDING_GROUP_TWO,
      timestamp: new Date(collideStatsClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(collideStatsRuntime);
    await collideStatsClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => collideCallSeq >= 3, 'collide group 2 turn settled');
    await collideStatsClock.advanceBy(11_000);

    const collideStatsRes = await collideStatsPromise;
    expect(collideStatsRes.exitCode).toBe(0);
    const cs = collideStatsRes.summary!;
    expect(cs.groups.ambiguousAttribution.hasAmbiguity).toBe(true);
    expect(cs.groups.ambiguousAttribution.responderRetriedTurns).toBe(1);
    expect(cs.groups.ambiguousAttribution.responderProtocolsUsed).toEqual({ tools: 2 });
    expect(cs.groups.ambiguousAttribution.responderByTrigger.proactive).toMatchObject({
      turns: 2,
      firstPlainTextIgnoredTurns: 1,
      plainTextRetriedTurns: 1,
      plainTextRetryRecoveredToSilent: 1,
    });
    assertNoSensitiveCanaries(readFileSync(collideStatsRes.summaryPath!, 'utf8'));
  });

  it('b41.105 regression: separates standalone [SILENT] variants from genuine plain text across mention/proactive and all summary layers without altering outcomes or leaking text', async () => {
    const root = createTempRootDir('105-silent-stats-reg');
    writeMarathonWorkspace(root);
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const terminal: string[] = [];
    let ready = false;
    let runtime: BotRuntime | null = null;
    let callSeq = 0;

    const llm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        callSeq += 1;
        switch (callSeq) {
          case 1:
            return Promise.resolve({
              text: '  [silent]\n',
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 2:
            return Promise.resolve({
              text: '`[SILENT]`',
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 3:
            return Promise.resolve({
              text: TEST_CHAT_TEXT_CANARY,
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 4:
            return Promise.resolve({
              text: '',
              toolCalls: [
                {
                  id: 'tc-reg-m',
                  name: 'send_messages',
                  arguments: { messages: [{ text: TEST_CHAT_TEXT_CANARY }] },
                },
              ],
              stopReason: 'tool_use',
              raw: {},
            });
          case 5:
            return Promise.resolve({
              text: '【SILENT】',
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 6:
            return Promise.resolve({
              text: '"[SILENT]"',
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          case 7:
            return Promise.resolve({
              text: `${TEST_CHAT_TEXT_CANARY} [SILENT]`,
              toolCalls: [],
              stopReason: 'stop',
              raw: {},
            });
          default:
            return Promise.resolve({
              text: '',
              toolCalls: [
                {
                  id: 'tc-reg-p',
                  name: 'stay_silent',
                  arguments: { reason: TEST_CHAT_TEXT_CANARY },
                },
              ],
              stopReason: 'tool_use',
              raw: {},
            });
        }
      },
    };

    const runPromise = runQqbotMarathon({
      rootDir: root,
      clock,
      durationMs: 60_000,
      heartbeatIntervalMs: 30_000,
      registerSignals: false,
      random: () => 0,
      llmClient: llm,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: { fetchFn: harness.fetchFn, webSocketFactory: harness.webSocketFactory },
      info: (line) => terminal.push(line),
      errorOut: (line) => terminal.push(line),
      onGatewayReady: (activeRuntime) => {
        runtime = activeRuntime;
        ready = true;
      },
    });

    await flushMicrotasksUntil(() => ready, '105 silent stats regression ready');

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'REG_M1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(runtime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => callSeq >= 1, 'reg turn 1');
    await clock.advanceBy(1_000);

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'REG_P1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(runtime);
    await clock.advanceBy(7_000);
    await flushMicrotasksUntil(() => callSeq >= 2, 'reg turn 2');
    await clock.advanceBy(1_000);

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'REG_M2',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(runtime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => callSeq >= 4, 'reg turn 3');
    await clock.advanceBy(5_000);

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'REG_CM1',
      group_openid: COLLIDING_GROUP_ONE,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(runtime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => callSeq >= 5, 'reg turn 4');
    await clock.advanceBy(1_000);

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'REG_CP1',
      group_openid: COLLIDING_GROUP_TWO,
      timestamp: new Date(clock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_BETA, username: TEST_NICKNAME_BETA },
    });
    await drainRuntimeEvents(runtime);
    await clock.advanceBy(7_000);
    await flushMicrotasksUntil(() => callSeq >= 6, 'reg turn 5');
    await clock.advanceBy(1_000);

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'REG_CP2',
      group_openid: COLLIDING_GROUP_ONE,
      timestamp: new Date(clock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(runtime);
    await clock.advanceBy(7_000);
    await flushMicrotasksUntil(() => callSeq >= 8, 'reg turn 6');
    await clock.advanceBy(40_000);

    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(callSeq).toBe(8);
    expect(harness.messagePosts).toHaveLength(0);

    const summary = result.summary!;
    expect(summary.send.actualSentCount).toBe(0);
    expect(summary.send.blockedReadOnlyCount).toBe(1);
    expect(summary.modelAndBudget.byTrigger.mention).toMatchObject({
      turns: 3,
      llmCalledTurns: 3,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 2,
      retriedTurns: 1,
      plainTextRetriedTurns: 1,
      plainTextRetryRecoveredToSendPlan: 1,
      finalOutcomes: { plain_text_ignored: 2, send_messages: 1 },
    });
    expect(summary.modelAndBudget.byTrigger.proactive).toMatchObject({
      turns: 3,
      llmCalledTurns: 3,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 2,
      retriedTurns: 1,
      plainTextRetriedTurns: 1,
      plainTextRetryRecoveredToSilent: 1,
      finalOutcomes: { plain_text_ignored: 2, stay_silent: 1 },
    });
    expect(summary.groups.perGroup['group-1']!.responder.byTrigger.mention).toMatchObject({
      turns: 2,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 1,
      retriedTurns: 1,
      plainTextRetriedTurns: 1,
      finalOutcomes: { plain_text_ignored: 1, send_messages: 1 },
    });
    expect(summary.groups.perGroup['group-1']!.responder.byTrigger.proactive).toMatchObject({
      turns: 1,
      firstPlainTextIgnoredTurns: 0,
      firstExplicitSilenceMarkerTurns: 1,
      retriedTurns: 0,
      finalOutcomes: { plain_text_ignored: 1 },
    });
    expect(summary.groups.ambiguousAttribution.responderByTrigger.mention).toMatchObject({
      turns: 1,
      firstPlainTextIgnoredTurns: 0,
      firstExplicitSilenceMarkerTurns: 1,
      retriedTurns: 0,
      finalOutcomes: { plain_text_ignored: 1 },
    });
    expect(summary.groups.ambiguousAttribution.responderByTrigger.proactive).toMatchObject({
      turns: 2,
      firstPlainTextIgnoredTurns: 1,
      firstExplicitSilenceMarkerTurns: 1,
      retriedTurns: 1,
      plainTextRetriedTurns: 1,
      finalOutcomes: { plain_text_ignored: 1, stay_silent: 1 },
    });

    const summaryText = readFileSync(result.summaryPath!, 'utf8');
    assertNoSensitiveCanaries(summaryText);
    assertNoSensitiveCanaries(terminal.join('\n'));
    expect(summaryText).not.toMatch(/\[SILENT\]|【SILENT】/i);
  });

  it('b41.105 regression: counts protocolsUsed by each turn final protocol on tools-to-json fallback and separates standalone [SILENT] in json mode', async () => {
    const root = createTempRootDir('105-protocol-final-reg');
    writeMarathonWorkspace(root, {
      mutateConfig: (configObj) => {
        const behavior = configObj['behavior'] as Record<string, unknown>;
        behavior['retryJsonFallbackOnParseError'] = true;
      },
    });
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    let ready = false;
    let protocolRuntime: BotRuntime | null = null;
    let callSeq = 0;

    const llm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        callSeq += 1;
        if (callSeq === 1) {
          return Promise.resolve({
            text: '',
            toolCalls: [{ id: 'tc-bad', name: 'send_messages', arguments: { messages: [] } }],
            stopReason: 'tool_use',
            raw: {},
          });
        }
        return Promise.resolve({
          text: JSON.stringify({ action: 'stay_silent', reason: TEST_CHAT_TEXT_CANARY }),
          toolCalls: [],
          stopReason: 'stop',
          raw: {},
        });
      },
    };

    const runPromise = runQqbotMarathon({
      rootDir: root,
      clock,
      durationMs: 25_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      random: () => 0,
      llmClient: llm,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: { fetchFn: harness.fetchFn, webSocketFactory: harness.webSocketFactory },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: (activeRuntime) => {
        protocolRuntime = activeRuntime;
        ready = true;
      },
    });

    await flushMicrotasksUntil(() => ready, '105 final protocol regression ready');
    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'REG_PROTO_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(protocolRuntime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => callSeq >= 2, 'fallback turn settled');
    await clock.advanceBy(24_000);

    const fallbackResult = await runPromise;
    expect(fallbackResult.exitCode).toBe(0);
    const fallbackSummary = fallbackResult.summary!;
    expect(fallbackSummary.modelAndBudget.llmCalledTurns).toBe(1);
    expect(fallbackSummary.modelAndBudget.retriedTurns).toBe(1);
    expect(fallbackSummary.modelAndBudget.protocolsUsed).toEqual({ json: 1 });
    expect(fallbackSummary.modelAndBudget.byTrigger.mention.protocolsUsed).toEqual({ json: 1 });
    expect(fallbackSummary.groups.perGroup['group-1']!.responder.protocolsUsed).toEqual({
      json: 1,
    });

    const jsonSilentRoot = createTempRootDir('105-json-silent-reg');
    writeMarathonWorkspace(jsonSilentRoot, {
      mutateConfig: (configObj) => {
        const llmCfg = configObj['llm'] as { slots: Record<string, Record<string, unknown>> };
        llmCfg.slots['chat']!['protocolMode'] = 'json';
      },
    });
    const jsonHarness = createFakeQqbotHarness();
    const jsonClock = new ManualClock(1_765_000_000_000);
    let jsonReady = false;
    let jsonRuntime: BotRuntime | null = null;
    let jsonCallSeq = 0;

    const jsonPromise = runQqbotMarathon({
      rootDir: jsonSilentRoot,
      clock: jsonClock,
      durationMs: 25_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      random: () => 0,
      llmClient: {
        provider: 'marathon',
        kind: 'openai',
        model: 'fake-marathon-chat',
        chat(): Promise<LlmChatResponse> {
          jsonCallSeq += 1;
          return Promise.resolve({
            text: '[SILENT]',
            toolCalls: [],
            stopReason: 'stop',
            raw: {},
          });
        },
      },
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: jsonHarness.fetchFn,
        webSocketFactory: jsonHarness.webSocketFactory,
      },
      info: () => undefined,
      errorOut: () => undefined,
      onGatewayReady: (activeRuntime) => {
        jsonRuntime = activeRuntime;
        jsonReady = true;
      },
    });

    await flushMicrotasksUntil(() => jsonReady, '105 json silent ready');
    jsonHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'REG_JSON_SIL_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(jsonClock.now()).toISOString(),
      content: TEST_CHAT_TEXT_CANARY,
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(jsonRuntime);
    await jsonClock.advanceBy(7_000);
    await flushMicrotasksUntil(() => jsonCallSeq >= 1, 'json silent settled');
    await jsonClock.advanceBy(18_000);

    const jsonResult = await jsonPromise;
    expect(jsonResult.exitCode).toBe(0);
    expect(jsonCallSeq).toBe(1);
    expect(jsonResult.summary!.modelAndBudget.byTrigger.proactive).toMatchObject({
      turns: 1,
      firstPlainTextIgnoredTurns: 0,
      firstExplicitSilenceMarkerTurns: 1,
      retriedTurns: 0,
      protocolsUsed: { json: 1 },
      finalOutcomes: { plain_text_ignored: 1 },
    });
  });
});

describe('qqbot marathon shadow summary integration', () => {
  const expectedShadowSummaryKeys = [
    'alignment',
    'candidateDecisions',
    'configuredEnabled',
    'events',
    'groups',
    'incrementalCost',
    'latency',
    'limits',
    'mainDecisions',
    'modelCalls',
    'modelTokens',
    'policy',
    'reportAvailable',
    'state',
    'status',
    'unavailableReason',
    'undecidedReasons',
  ];
  const expectedUndecidedReasonKeys = [
    'recalled_before_decision',
    'semantic_judgment_required',
    'shadow_disabled_before_decision',
    'shadow_error',
    'shadow_stopped_before_decision',
    'state_limit',
    'unknown',
  ];
  const fixedMemoryUsage = (): NodeJS.MemoryUsage => ({
    rss: 80_000_000,
    heapTotal: 40_000_000,
    heapUsed: 25_000_000,
    external: 2_000_000,
    arrayBuffers: 1_000_000,
  });

  it('b41.106.5.4: reports shadow comparison disabled by default in heartbeat and final summary without changing readonly flow', async () => {
    const rootDir = createTempRootDir('shadow-default');
    const paths = writeMarathonWorkspace(rootDir);
    const fakeRuntime = createFakeShadowRuntime({
      report: () => createDisabledShadowReportFixture(),
    });
    const clock = new ManualClock(1_765_000_000_000);
    const abortController = new AbortController();
    const info: string[] = [];
    const errors: string[] = [];
    let readySeen = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: 3_600_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      signal: abortController.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(fakeRuntime.runtime),
      memoryUsageFn: fixedMemoryUsage,
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        readySeen = true;
      },
    });

    await flushMicrotasksUntil(() => readySeen, 'shadow default ready');
    await clock.advanceBy(10_000);
    await flushMicrotasksUntil(
      () =>
        info.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        existsSync(paths.summaryPath),
      'shadow default heartbeat persisted',
    );

    const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]'))!;
    expect(heartbeatLine).toContain('影子对照[');
    expect(heartbeatLine).toContain('configured=false');
    expect(heartbeatLine).toContain('status=disabled');
    expect(heartbeatLine).toContain('available=true');
    expect(heartbeatLine).not.toContain('status=unavailable');

    const midReport = JSON.parse(readFileSync(paths.summaryPath, 'utf8')) as {
      readonly status: string;
      readonly missingSamples: readonly string[];
      readonly shadowComparison: MarathonShadowSummary;
    };
    expect(midReport.status).toBe('running');
    expect(midReport.missingSamples).not.toContain('shadow_comparison_report');
    expect(midReport.shadowComparison.configuredEnabled).toBe(false);
    expect(midReport.shadowComparison.reportAvailable).toBe(true);
    expect(midReport.shadowComparison.status).toBe('disabled');
    expect(midReport.shadowComparison.unavailableReason).toBeNull();
    expect(midReport.shadowComparison.policy).toBe('m7-candidate-zero-model');
    expect(midReport.shadowComparison.modelCalls).toBe(0);
    expect(midReport.shadowComparison.modelTokens).toBe(0);
    expect(midReport.shadowComparison.groups).toEqual({
      observed: 0,
      tracked: 0,
      limited: 0,
    });
    expect(midReport.shadowComparison.events.coalescedNonTriggerMessages).toBe(0);
    expect(midReport.shadowComparison.events.preSendReevaluations).toBe(0);
    expect(midReport.shadowComparison.events.preSendSkips).toBe(0);
    expect(midReport.shadowComparison.candidateDecisions).toEqual({
      reply: 0,
      silence: 0,
      undecided: 0,
      pending: 0,
    });
    expect(midReport.shadowComparison.undecidedReasons.semantic_judgment_required).toBe(0);
    expect(midReport.shadowComparison.undecidedReasons.unknown).toBe(0);
    expect(Object.keys(midReport.shadowComparison).sort()).toEqual(expectedShadowSummaryKeys);

    abortController.abort();
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('abort_signal');
    expect(result.summaryPath).not.toBeNull();
    expect(result.summary?.status).toBe('stopped');
    expect(result.summary?.mode).toBe('qqbot-marathon-readonly');
    expect(result.summary?.configSummary.allowSend).toBe(false);
    expect(result.summary?.send.actualSentCount).toBe(0);
    expect(result.summary?.shadowComparison.configuredEnabled).toBe(false);
    expect(result.summary?.shadowComparison.reportAvailable).toBe(true);
    expect(result.summary?.shadowComparison.status).toBe('disabled');
    expect(result.summary?.missingSamples).not.toContain('shadow_comparison_report');

    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    const combinedTerminal = [...info, ...errors].join('\n');
    expect(combinedTerminal).toContain('[qqbot-marathon] 影子对照汇总 | configured=false');
    expect(combinedTerminal).toContain('status=disabled');
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
    const stats = fakeRuntime.getStats();
    expect(stats.started).toBe(true);
    expect(stats.stopped).toBe(true);
    expect(stats.stopCalls).toBe(1);
    expect(stats.reportCalls).toBeGreaterThanOrEqual(2);
    expect(stats.sendCalls).toBe(0);
  });

  it('b41.106.5.4: aggregates explicit shadowComparison.enabled report in heartbeat and stopped final summary with whitelisted reasons only', async () => {
    const rootDir = createTempRootDir('shadow-enabled');
    const paths = writeMarathonWorkspace(rootDir, {
      mutateConfig: (configObj) => {
        configObj['shadowComparison'] = { enabled: true };
      },
    });
    const activeReport = createShadowReportFixture((report) => {
      report['candidateDecisions'] = { reply: 2, silence: 1, undecided: 3, pending: 1 };
      report['undecidedReasons'] = {
        semantic_judgment_required: 2,
        shadow_error: 1,
        state_limit: 1,
        CANARY_SHADOW_REASON: 4,
      };
      report['rawLog'] = TEST_CHAT_TEXT_CANARY;
      report['groupId'] = TEST_GROUP_ALPHA;
      (report['events'] as Record<string, unknown>)['rawLine'] = TEST_CHAT_TEXT_CANARY;
    });
    const stoppedReport = createShadowReportFixture((report) => {
      report['status'] = 'stopped';
      report['candidateDecisions'] = { reply: 2, silence: 1, undecided: 4, pending: 0 };
      report['undecidedReasons'] = {
        semantic_judgment_required: 2,
        shadow_stopped_before_decision: 2,
        CANARY_SHADOW_REASON: 4,
      };
      report['rawLog'] = TEST_CHAT_TEXT_CANARY;
      report['userId'] = TEST_USER_ALPHA;
    });
    const fakeRuntime = createFakeShadowRuntime({
      report: (_callIndex, state) => (state.stopped ? stoppedReport : activeReport),
    });
    const clock = new ManualClock(1_765_000_000_000);
    const abortController = new AbortController();
    const info: string[] = [];
    const errors: string[] = [];
    let readySeen = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: 3_600_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      signal: abortController.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(fakeRuntime.runtime),
      memoryUsageFn: fixedMemoryUsage,
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        readySeen = true;
      },
    });

    await flushMicrotasksUntil(() => readySeen, 'shadow enabled ready');
    await clock.advanceBy(10_000);
    await flushMicrotasksUntil(
      () =>
        info.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        existsSync(paths.summaryPath),
      'shadow enabled heartbeat persisted',
    );

    const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]'))!;
    expect(heartbeatLine).toContain('configured=true');
    expect(heartbeatLine).toContain('status=active');
    expect(heartbeatLine).toContain('available=true');
    expect(heartbeatLine).toContain('candidateDecisions=reply:2;silence:1;undecided:3;pending:1');
    expect(heartbeatLine).toContain('semantic_judgment_required:2');
    expect(heartbeatLine).toContain('shadow_error:1');
    expect(heartbeatLine).toContain('unknown:4');
    expect(heartbeatLine).toContain('coalescedNonTriggerMessages:2');
    expect(heartbeatLine).toContain('preSendReevaluations:3');
    expect(heartbeatLine).toContain('preSendSkips:2');
    expect(heartbeatLine).not.toContain('CANARY_SHADOW_REASON');
    expect(heartbeatLine).not.toContain('rawLog');

    const midText = readFileSync(paths.summaryPath, 'utf8');
    const midReport = JSON.parse(midText) as {
      readonly status: string;
      readonly missingSamples: readonly string[];
      readonly shadowComparison: MarathonShadowSummary;
    };
    expect(midReport.status).toBe('running');
    expect(midReport.missingSamples).not.toContain('shadow_comparison_report');
    const midShadow = midReport.shadowComparison;
    expect(midShadow.configuredEnabled).toBe(true);
    expect(midShadow.reportAvailable).toBe(true);
    expect(midShadow.status).toBe('active');
    expect(midShadow.unavailableReason).toBeNull();
    expect(Object.keys(midShadow).sort()).toEqual(expectedShadowSummaryKeys);
    expect(Object.keys(midShadow.undecidedReasons).sort()).toEqual(expectedUndecidedReasonKeys);
    expect(midShadow.modelCalls).toBe(0);
    expect(midShadow.modelTokens).toBe(0);
    expect(midShadow.groups).toEqual({ observed: 2, tracked: 2, limited: 0 });
    expect(midShadow.events.inboundMessages).toBe(5);
    expect(midShadow.events).toEqual({
      inboundMessages: 5,
      recalls: 1,
      ignored: 1,
      overloadDropped: 0,
      stateLimitDropped: 0,
      flushLimitHits: 0,
      coalescedNonTriggerMessages: 2,
      preSendReevaluations: 3,
      preSendSkips: 2,
      errors: 0,
    });
    expect(midShadow.candidateDecisions).toEqual({
      reply: 2,
      silence: 1,
      undecided: 3,
      pending: 1,
    });
    expect(midShadow.undecidedReasons.semantic_judgment_required).toBe(2);
    expect(midShadow.undecidedReasons.shadow_error).toBe(1);
    expect(midShadow.undecidedReasons.state_limit).toBe(1);
    expect(midShadow.undecidedReasons.recalled_before_decision).toBe(0);
    expect(midShadow.undecidedReasons.shadow_stopped_before_decision).toBe(0);
    expect(midShadow.undecidedReasons.shadow_disabled_before_decision).toBe(0);
    expect(midShadow.undecidedReasons.unknown).toBe(4);
    expect(midShadow.alignment.comparablePairs).toBe(3);
    expect(midShadow.latency).toEqual({
      count: 2,
      totalDelayMs: 300,
      maxDelayMs: 200,
      averageDelayMs: 150,
    });
    expect(midText).not.toContain('CANARY_SHADOW_REASON');
    assertNoSensitiveCanaries(midText);

    abortController.abort();
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('abort_signal');
    expect(result.summary?.status).toBe('stopped');
    expect(result.summary?.mode).toBe('qqbot-marathon-readonly');
    expect(result.summary?.configSummary.allowSend).toBe(false);
    expect(result.summary?.send.actualSentCount).toBe(0);
    expect(result.summary?.missingSamples).not.toContain('shadow_comparison_report');
    const finalShadow = result.summary!.shadowComparison;
    expect(finalShadow.configuredEnabled).toBe(true);
    expect(finalShadow.reportAvailable).toBe(true);
    expect(finalShadow.status).toBe('stopped');
    expect(finalShadow.candidateDecisions).toEqual({
      reply: 2,
      silence: 1,
      undecided: 4,
      pending: 0,
    });
    expect(finalShadow.undecidedReasons.semantic_judgment_required).toBe(2);
    expect(finalShadow.undecidedReasons.shadow_stopped_before_decision).toBe(2);
    expect(finalShadow.undecidedReasons.unknown).toBe(4);
    expect(finalShadow.undecidedReasons.recalled_before_decision).toBe(0);
    expect(finalShadow.events.coalescedNonTriggerMessages).toBe(2);
    expect(finalShadow.events.preSendReevaluations).toBe(3);
    expect(finalShadow.events.preSendSkips).toBe(2);
    expect(Object.keys(finalShadow).sort()).toEqual(expectedShadowSummaryKeys);

    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    const combinedTerminal = [...info, ...errors].join('\n');
    expect(combinedTerminal).toContain('[qqbot-marathon] 影子对照汇总 | configured=true');
    expect(combinedTerminal).toContain('status=stopped');
    expect(combinedTerminal).toContain(
      'candidateDecisions=reply:2;silence:1;undecided:4;pending:0',
    );
    expect(combinedTerminal).toContain('coalescedNonTriggerMessages:2');
    expect(combinedTerminal).toContain('preSendReevaluations:3');
    expect(combinedTerminal).toContain('preSendSkips:2');
    expect(combinedTerminal).not.toContain('CANARY_SHADOW_REASON');
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
    const stats = fakeRuntime.getStats();
    expect(stats.started).toBe(true);
    expect(stats.stopped).toBe(true);
    expect(stats.stopCalls).toBe(1);
    expect(stats.reportCalls).toBeGreaterThanOrEqual(2);
    expect(stats.sendCalls).toBe(0);
  });

  it('b41.106.5.4: keeps enabled shadow report missing, throwing, or invalid as unavailable with null counts and no flow impact', async () => {
    const scenarios: ReadonlyArray<{
      readonly prefix: string;
      readonly omitReportMethod?: boolean;
      readonly report?: FakeShadowRuntimeOptions['report'];
      readonly expectedReason: string;
    }> = [
      {
        prefix: 'shadow-missing-method',
        omitReportMethod: true,
        expectedReason: 'method_unavailable',
      },
      {
        prefix: 'shadow-read-failed',
        report: () => {
          throw new Error(TEST_RAW_ERROR_CANARY);
        },
        expectedReason: 'read_failed',
      },
      {
        prefix: 'shadow-report-missing',
        report: () => undefined,
        expectedReason: 'report_missing',
      },
      {
        prefix: 'shadow-invalid-report',
        report: () =>
          createShadowReportFixture((report) => {
            (report['candidateDecisions'] as Record<string, unknown>)['reply'] =
              TEST_RAW_ERROR_CANARY;
            report['rawLog'] = TEST_CHAT_TEXT_CANARY;
          }),
        expectedReason: 'invalid_report',
      },
      {
        prefix: 'shadow-missing-event-counter',
        report: () =>
          createShadowReportFixture((report) => {
            const events = report['events'] as Record<string, unknown>;
            delete events['coalescedNonTriggerMessages'];
          }),
        expectedReason: 'invalid_report',
      },
    ];

    for (const scenario of scenarios) {
      const rootDir = createTempRootDir(scenario.prefix);
      const paths = writeMarathonWorkspace(rootDir, {
        mutateConfig: (configObj) => {
          configObj['shadowComparison'] = { enabled: true };
        },
      });
      const fakeRuntime = createFakeShadowRuntime({
        ...(scenario.omitReportMethod === true ? { omitReportMethod: true } : {}),
        ...(scenario.report !== undefined ? { report: scenario.report } : {}),
      });
      const clock = new ManualClock(1_765_000_000_000);
      const abortController = new AbortController();
      const info: string[] = [];
      const errors: string[] = [];
      let readySeen = false;

      const runPromise = runQqbotMarathon({
        rootDir,
        clock,
        durationMs: 3_600_000,
        heartbeatIntervalMs: 10_000,
        registerSignals: false,
        signal: abortController.signal,
        env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
        runtimeFactory: () => Promise.resolve(fakeRuntime.runtime),
        memoryUsageFn: fixedMemoryUsage,
        info: (line) => info.push(line),
        errorOut: (line) => errors.push(line),
        onGatewayReady: () => {
          readySeen = true;
        },
      });

      await flushMicrotasksUntil(() => readySeen, `${scenario.prefix} ready`);
      await clock.advanceBy(10_000);
      await flushMicrotasksUntil(
        () =>
          info.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
          existsSync(paths.summaryPath),
        `${scenario.prefix} heartbeat persisted`,
      );

      const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]'))!;
      expect(heartbeatLine).toContain('configured=true');
      expect(heartbeatLine).toContain('status=unavailable');
      expect(heartbeatLine).toContain('available=false');
      expect(heartbeatLine).toContain(`reason=${scenario.expectedReason}`);
      expect(heartbeatLine).not.toContain('candidateDecisions=');
      expect(heartbeatLine).not.toContain('modelCalls=');

      const midText = readFileSync(paths.summaryPath, 'utf8');
      const midReport = JSON.parse(midText) as {
        readonly status: string;
        readonly missingSamples: readonly string[];
        readonly missingSampleNotes: readonly string[];
        readonly shadowComparison: MarathonShadowSummary;
      };
      expect(midReport.status).toBe('running');
      expect(midReport.missingSamples).toContain('shadow_comparison_report');
      expect(midReport.missingSampleNotes.some((note) => note.includes('影子对照'))).toBe(true);
      const midShadow = midReport.shadowComparison;
      expect(midShadow.configuredEnabled).toBe(true);
      expect(midShadow.reportAvailable).toBe(false);
      expect(midShadow.status).toBe('unavailable');
      expect(midShadow.unavailableReason).toBe(scenario.expectedReason);
      expect(midShadow.policy).toBeNull();
      expect(midShadow.limits.maxGroups).toBeNull();
      expect(midShadow.modelCalls).toBeNull();
      expect(midShadow.modelTokens).toBeNull();
      expect(midShadow.groups.observed).toBeNull();
      expect(midShadow.events.inboundMessages).toBeNull();
      expect(midShadow.events.coalescedNonTriggerMessages).toBeNull();
      expect(midShadow.events.preSendReevaluations).toBeNull();
      expect(midShadow.events.preSendSkips).toBeNull();
      expect(midShadow.candidateDecisions.reply).toBeNull();
      expect(midShadow.candidateDecisions.silence).toBeNull();
      expect(midShadow.undecidedReasons.semantic_judgment_required).toBeNull();
      expect(midShadow.undecidedReasons.unknown).toBeNull();
      expect(midShadow.alignment.comparablePairs).toBeNull();
      expect(midShadow.latency.averageDelayMs).toBeNull();
      expect(midShadow.state.groups).toBeNull();
      expect(Object.keys(midShadow).sort()).toEqual(expectedShadowSummaryKeys);
      assertNoSensitiveCanaries(midText);

      abortController.abort();
      const result = await runPromise;
      expect(result.exitCode).toBe(0);
      expect(result.exitReason).toBe('abort_signal');
      expect(result.summaryPath).not.toBeNull();
      expect(result.summary?.status).toBe('stopped');
      expect(result.summary?.mode).toBe('qqbot-marathon-readonly');
      expect(result.summary?.configSummary.allowSend).toBe(false);
      expect(result.summary?.send.actualSentCount).toBe(0);
      expect(result.summary?.missingSamples).toContain('shadow_comparison_report');
      expect(result.summary?.shadowComparison.reportAvailable).toBe(false);
      expect(result.summary?.shadowComparison.status).toBe('unavailable');
      expect(result.summary?.shadowComparison.unavailableReason).toBe(scenario.expectedReason);
      expect(result.summary?.shadowComparison.candidateDecisions.reply).toBeNull();

      const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
      const combinedTerminal = [...info, ...errors].join('\n');
      expect(combinedTerminal).toContain(
        `[qqbot-marathon] 影子对照汇总 | configured=true,status=unavailable,available=false,reason=${scenario.expectedReason}`,
      );
      assertNoSensitiveCanaries(savedJsonText);
      assertNoSensitiveCanaries(combinedTerminal);
      const stats = fakeRuntime.getStats();
      expect(stats.stopped).toBe(true);
      expect(stats.stopCalls).toBe(1);
      expect(stats.sendCalls).toBe(0);
      if (scenario.omitReportMethod === true) {
        expect(stats.reportCalls).toBe(0);
      } else {
        expect(stats.reportCalls).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('b41.106.5.4: keeps final shadow report readable after runtime stop failure without leaking raw errors or breaking summary write', async () => {
    const rootDir = createTempRootDir('shadow-stop-error');
    writeMarathonWorkspace(rootDir, {
      mutateConfig: (configObj) => {
        configObj['shadowComparison'] = { enabled: true };
      },
    });
    const fakeRuntime = createFakeShadowRuntime({
      report: (_callIndex, state) =>
        createShadowReportFixture((report) => {
          if (state.stopped) {
            report['status'] = 'stopped';
            report['undecidedReasons'] = {
              semantic_judgment_required: 1,
              shadow_stopped_before_decision: 1,
            };
          }
        }),
      stopError: new Error(TEST_RAW_ERROR_CANARY),
    });
    const clock = new ManualClock(1_765_000_000_000);
    const abortController = new AbortController();
    const info: string[] = [];
    const errors: string[] = [];
    let readySeen = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: 3_600_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      signal: abortController.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(fakeRuntime.runtime),
      memoryUsageFn: fixedMemoryUsage,
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        readySeen = true;
      },
    });

    await flushMicrotasksUntil(() => readySeen, 'shadow stop error ready');
    abortController.abort();
    const result = await runPromise;
    expect(result.exitCode).toBe(1);
    expect(result.exitReason).toBe('stop_error');
    expect(result.summaryPath).not.toBeNull();
    expect(result.summary?.status).toBe('failed');
    expect(result.summary?.exit.errorCategory).toBe('runtime_error');
    expect(result.summary?.reconnectsAndErrors.fatalErrorCategory).toBe('runtime_error');
    expect(result.summary?.missingSamples).not.toContain('shadow_comparison_report');
    const shadow = result.summary!.shadowComparison;
    expect(shadow.configuredEnabled).toBe(true);
    expect(shadow.reportAvailable).toBe(true);
    expect(shadow.status).toBe('stopped');
    expect(shadow.candidateDecisions).toEqual({
      reply: 2,
      silence: 1,
      undecided: 2,
      pending: 0,
    });
    expect(shadow.undecidedReasons.semantic_judgment_required).toBe(1);
    expect(shadow.undecidedReasons.shadow_stopped_before_decision).toBe(1);
    expect(Object.keys(shadow).sort()).toEqual(expectedShadowSummaryKeys);

    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    const combinedTerminal = [...info, ...errors].join('\n');
    expect(combinedTerminal).toContain('停止运行时出现异常');
    expect(combinedTerminal).toContain(
      '[qqbot-marathon] 影子对照汇总 | configured=true,status=stopped,available=true',
    );
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
    const stats = fakeRuntime.getStats();
    expect(stats.stopped).toBe(true);
    expect(stats.stopCalls).toBe(1);
    expect(stats.reportCalls).toBeGreaterThanOrEqual(1);
    expect(stats.sendCalls).toBe(0);

    const combinedRoot = createTempRootDir('shadow-stop-error-unavailable');
    writeMarathonWorkspace(combinedRoot, {
      mutateConfig: (configObj) => {
        configObj['shadowComparison'] = { enabled: true };
      },
    });
    const combinedFake = createFakeShadowRuntime({
      report: () => {
        throw new Error(TEST_RAW_ERROR_CANARY);
      },
      stopError: new Error(TEST_RAW_ERROR_CANARY),
    });
    const combinedClock = new ManualClock(1_765_000_000_000);
    const combinedAbort = new AbortController();
    const combinedInfo: string[] = [];
    const combinedErrors: string[] = [];
    let combinedReady = false;
    const combinedPromise = runQqbotMarathon({
      rootDir: combinedRoot,
      clock: combinedClock,
      durationMs: 3_600_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      signal: combinedAbort.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(combinedFake.runtime),
      memoryUsageFn: fixedMemoryUsage,
      info: (line) => combinedInfo.push(line),
      errorOut: (line) => combinedErrors.push(line),
      onGatewayReady: () => {
        combinedReady = true;
      },
    });

    await flushMicrotasksUntil(() => combinedReady, 'shadow combined stop error ready');
    combinedAbort.abort();
    const combinedResult = await combinedPromise;
    expect(combinedResult.exitCode).toBe(1);
    expect(combinedResult.exitReason).toBe('stop_error');
    expect(combinedResult.summaryPath).not.toBeNull();
    expect(combinedResult.summary?.status).toBe('failed');
    expect(combinedResult.summary?.missingSamples).toContain('shadow_comparison_report');
    const combinedShadow = combinedResult.summary!.shadowComparison;
    expect(combinedShadow.configuredEnabled).toBe(true);
    expect(combinedShadow.reportAvailable).toBe(false);
    expect(combinedShadow.status).toBe('unavailable');
    expect(combinedShadow.unavailableReason).toBe('read_failed');
    expect(combinedShadow.candidateDecisions.reply).toBeNull();
    expect(combinedShadow.candidateDecisions.silence).toBeNull();
    expect(combinedShadow.undecidedReasons.unknown).toBeNull();
    expect(Object.keys(combinedShadow).sort()).toEqual(expectedShadowSummaryKeys);

    const combinedUnavailableTerminal = [...combinedInfo, ...combinedErrors].join('\n');
    expect(combinedUnavailableTerminal).toContain('停止运行时出现异常');
    expect(combinedUnavailableTerminal).toContain(
      '[qqbot-marathon] 影子对照汇总 | configured=true,status=unavailable,available=false,reason=read_failed',
    );
    assertNoSensitiveCanaries(readFileSync(combinedResult.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(combinedUnavailableTerminal);
    const combinedStats = combinedFake.getStats();
    expect(combinedStats.stopCalls).toBe(1);
    expect(combinedStats.reportCalls).toBeGreaterThanOrEqual(1);
    expect(combinedStats.sendCalls).toBe(0);
  });

  it('b41.106.5.4: normalizes real BotRuntime shadow report from active heartbeat to stopped final with zero sends and fake gateway', async () => {
    const rootDir = createTempRootDir('shadow-real-runtime');
    const paths = writeMarathonWorkspace(rootDir, {
      mutateConfig: (configObj) => {
        configObj['shadowComparison'] = { enabled: true };
      },
    });
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const abortController = new AbortController();
    const info: string[] = [];
    const errors: string[] = [];
    let readySeen = false;
    let shadowEnabledAtReady = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: 3_600_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      signal: abortController.signal,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      memoryUsageFn: fixedMemoryUsage,
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: (runtime) => {
        readySeen = true;
        shadowEnabledAtReady = runtime.isShadowComparisonEnabled();
      },
    });

    await flushMicrotasksUntil(() => readySeen, 'real shadow runtime ready');
    expect(shadowEnabledAtReady).toBe(true);
    await clock.advanceBy(10_000);
    await flushMicrotasksUntil(
      () =>
        info.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        existsSync(paths.summaryPath),
      'real shadow heartbeat persisted',
    );

    const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]'))!;
    expect(heartbeatLine).toContain('configured=true');
    expect(heartbeatLine).toContain('status=active');
    expect(heartbeatLine).toContain('available=true');
    expect(heartbeatLine).toContain(
      'limits=maxGroups:3;maxTrackedMessagesPerGroup:64;maxOpportunitiesPerGroup:128;maxPendingWindowsPerGroup:8;maxInboundEventsPerMinute:120;maxFlushStepsPerEvent:8',
    );

    const midText = readFileSync(paths.summaryPath, 'utf8');
    const midReport = JSON.parse(midText) as {
      readonly status: string;
      readonly missingSamples: readonly string[];
      readonly shadowComparison: MarathonShadowSummary;
    };
    expect(midReport.status).toBe('running');
    expect(midReport.missingSamples).not.toContain('shadow_comparison_report');
    expect(midReport.missingSamples).not.toContain('shadow_comparison_stop_unconfirmed');
    const midShadow = midReport.shadowComparison;
    expect(midShadow.configuredEnabled).toBe(true);
    expect(midShadow.reportAvailable).toBe(true);
    expect(midShadow.status).toBe('active');
    expect(midShadow.unavailableReason).toBeNull();
    expect(midShadow.policy).toBe('m7-candidate-zero-model');
    expect(midShadow.limits).toEqual({
      maxGroups: 3,
      maxTrackedMessagesPerGroup: 64,
      maxOpportunitiesPerGroup: 128,
      maxPendingWindowsPerGroup: 8,
      maxInboundEventsPerMinute: 120,
      maxFlushStepsPerEvent: 8,
    });
    expect(midShadow.modelCalls).toBe(0);
    expect(midShadow.modelTokens).toBe(0);
    expect(midShadow.groups).toEqual({ observed: 0, tracked: 0, limited: 0 });
    expect(midShadow.events).toEqual({
      inboundMessages: 0,
      recalls: 0,
      ignored: 0,
      overloadDropped: 0,
      stateLimitDropped: 0,
      flushLimitHits: 0,
      coalescedNonTriggerMessages: 0,
      preSendReevaluations: 0,
      preSendSkips: 0,
      errors: 0,
    });
    expect(midShadow.candidateDecisions).toEqual({
      reply: 0,
      silence: 0,
      undecided: 0,
      pending: 0,
    });
    expect(midShadow.undecidedReasons).toEqual({
      semantic_judgment_required: 0,
      recalled_before_decision: 0,
      shadow_error: 0,
      state_limit: 0,
      shadow_stopped_before_decision: 0,
      shadow_disabled_before_decision: 0,
      unknown: 0,
    });
    expect(midShadow.alignment.comparablePairs).toBe(0);
    expect(midShadow.alignment.pendingWithoutMain).toBe(0);
    expect(midShadow.incrementalCost).toEqual({
      candidateEvaluations: 0,
      flushSteps: 0,
      modelCalls: 0,
      modelTokens: 0,
    });
    expect(midShadow.latency).toEqual({
      count: 0,
      totalDelayMs: 0,
      maxDelayMs: 0,
      averageDelayMs: null,
    });
    expect(midShadow.state).toEqual({ groups: 0, messages: 0, opportunities: 0 });
    expect(Object.keys(midShadow).sort()).toEqual(expectedShadowSummaryKeys);
    expect(Object.keys(midShadow.undecidedReasons).sort()).toEqual(expectedUndecidedReasonKeys);
    assertNoSensitiveCanaries(midText);

    abortController.abort();
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('abort_signal');
    expect(result.summaryPath).not.toBeNull();
    expect(result.summary?.status).toBe('stopped');
    expect(result.summary?.mode).toBe('qqbot-marathon-readonly');
    expect(result.summary?.configSummary.allowSend).toBe(false);
    expect(result.summary?.send.actualSentCount).toBe(0);
    expect(result.summary?.send.blockedReadOnlyCount).toBe(0);
    expect(result.summary?.missingSamples).not.toContain('shadow_comparison_report');
    expect(result.summary?.missingSamples).not.toContain('shadow_comparison_stop_unconfirmed');
    const finalShadow = result.summary!.shadowComparison;
    expect(finalShadow.configuredEnabled).toBe(true);
    expect(finalShadow.reportAvailable).toBe(true);
    expect(finalShadow.status).toBe('stopped');
    expect(finalShadow.unavailableReason).toBeNull();
    expect(finalShadow.policy).toBe('m7-candidate-zero-model');
    expect(finalShadow.candidateDecisions).toEqual({
      reply: 0,
      silence: 0,
      undecided: 0,
      pending: 0,
    });
    expect(finalShadow.latency).toEqual({
      count: 0,
      totalDelayMs: 0,
      maxDelayMs: 0,
      averageDelayMs: null,
    });
    expect(Object.keys(finalShadow).sort()).toEqual(expectedShadowSummaryKeys);

    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    const combinedTerminal = [...info, ...errors].join('\n');
    expect(combinedTerminal).toContain('[qqbot-marathon] 影子对照汇总 | configured=true');
    expect(combinedTerminal).toContain('status=stopped');
    expect(harness.messagePosts).toHaveLength(0);
    expect(harness.filePosts).toHaveLength(0);
    expect(harness.getConnectionCount()).toBe(1);
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
  });

  it('b41.106.5.4: flags a readable shadow report that is still active after stop without altering heartbeat, metrics, or exit outcome', async () => {
    const rootDir = createTempRootDir('shadow-stop-unconfirmed');
    const paths = writeMarathonWorkspace(rootDir, {
      mutateConfig: (configObj) => {
        configObj['shadowComparison'] = { enabled: true };
      },
    });
    const fakeRuntime = createFakeShadowRuntime({
      report: () => createShadowReportFixture(),
    });
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let readySeen = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(fakeRuntime.runtime),
      memoryUsageFn: fixedMemoryUsage,
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        readySeen = true;
      },
    });

    await flushMicrotasksUntil(() => readySeen, 'shadow unconfirmed ready');
    await clock.advanceBy(10_000);
    await flushMicrotasksUntil(
      () =>
        info.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        existsSync(paths.summaryPath),
      'shadow unconfirmed heartbeat persisted',
    );

    const midText = readFileSync(paths.summaryPath, 'utf8');
    const midReport = JSON.parse(midText) as {
      readonly status: string;
      readonly missingSamples: readonly string[];
      readonly missingSampleNotes: readonly string[];
      readonly shadowComparison: MarathonShadowSummary;
    };
    expect(midReport.status).toBe('running');
    expect(midReport.shadowComparison.status).toBe('active');
    expect(midReport.missingSamples).not.toContain('shadow_comparison_stop_unconfirmed');
    expect(midReport.missingSampleNotes.every((note) => !note.includes('未正常终结'))).toBe(true);
    expect(midReport.missingSamples).not.toContain('shadow_comparison_report');

    await clock.advanceBy(10_000);
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('duration_completed');
    expect(result.summary?.status).toBe('completed');
    expect(result.summary?.exit.reason).toBe('duration_completed');
    expect(result.summary?.exit.code).toBe(0);
    expect(result.summary?.mode).toBe('qqbot-marathon-readonly');
    expect(result.summary?.send.actualSentCount).toBe(0);
    expect(result.summary?.missingSamples).toContain('shadow_comparison_stop_unconfirmed');
    expect(result.summary?.missingSamples).not.toContain('shadow_comparison_report');
    expect(
      result.summary?.missingSampleNotes.some(
        (note) => note.includes('未正常终结') && note.includes('active'),
      ),
    ).toBe(true);
    const finalShadow = result.summary!.shadowComparison;
    expect(finalShadow.configuredEnabled).toBe(true);
    expect(finalShadow.reportAvailable).toBe(true);
    expect(finalShadow.status).toBe('active');
    expect(finalShadow.unavailableReason).toBeNull();
    expect(finalShadow.groups).toEqual({ observed: 2, tracked: 2, limited: 0 });
    expect(finalShadow.events.inboundMessages).toBe(5);
    expect(finalShadow.candidateDecisions).toEqual({
      reply: 2,
      silence: 1,
      undecided: 2,
      pending: 0,
    });
    expect(finalShadow.undecidedReasons.semantic_judgment_required).toBe(1);
    expect(finalShadow.undecidedReasons.shadow_error).toBe(1);
    expect(finalShadow.undecidedReasons.unknown).toBe(0);
    expect(finalShadow.latency.averageDelayMs).toBe(150);
    expect(Object.keys(finalShadow).sort()).toEqual(expectedShadowSummaryKeys);

    const finalSaved = JSON.parse(readFileSync(result.summaryPath!, 'utf8')) as {
      readonly status: string;
      readonly exit: { readonly reason: string; readonly code: number };
    };
    expect(finalSaved.status).toBe('completed');
    expect(finalSaved.exit.reason).toBe('duration_completed');
    expect(finalSaved.exit.code).toBe(0);
    const savedJsonText = readFileSync(result.summaryPath!, 'utf8');
    const combinedTerminal = [...info, ...errors].join('\n');
    expect(combinedTerminal).toContain('未正常终结');
    expect(combinedTerminal).toContain('status=active');
    assertNoSensitiveCanaries(savedJsonText);
    assertNoSensitiveCanaries(combinedTerminal);
    const stats = fakeRuntime.getStats();
    expect(stats.stopCalls).toBe(1);
    expect(stats.sendCalls).toBe(0);
  });
});

describe('qqbot marathon m7 gentle mode', () => {
  const expectedEventKeys = [
    'schemaVersion',
    'event',
    'mode',
    'status',
    'elapsedMs',
    'targetDurationMs',
    'allowSend',
    'sendMode',
    'activeGroupsCount',
    'observedGroupsCount',
    'inboundMessages',
    'gateDecisions',
    'preGateExits',
    'plannedSegmentsCount',
    'sentCount',
    'blockedReadOnlyCount',
    'rejectedCount',
    'skippedCount',
    'unknownCount',
    'llmCalledTurns',
    'settledTokens',
    'reportedTotalTokens',
    'reconnectCount',
    'runtimeErrorCount',
    'shadow',
    'exit',
    'm8',
  ].sort();
  const expectedEventShadowKeys = [
    'configuredEnabled',
    'reportAvailable',
    'status',
    'unavailableReason',
    'modelCalls',
    'modelTokens',
    'groupsObserved',
    'groupsTracked',
    'candidateReply',
    'candidateSilence',
    'candidateUndecided',
    'candidatePending',
    'coalescedNonTriggerMessages',
    'preSendReevaluations',
    'preSendSkips',
  ].sort();
  const expectedEventExitKeys = ['reason', 'code', 'errorCategory'].sort();
  const expectedPreGateReasonKeys = [...MARATHON_PRE_GATE_EXIT_REASON_KEYS].sort();

  function parseEventLines(eventsText: string): Array<Record<string, unknown>> {
    return eventsText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  function createGentleShadowRuntime(): ReturnType<typeof createFakeShadowRuntime> {
    return createFakeShadowRuntime({
      report: (_callIndex, state) => {
        const fixture = createShadowReportFixture();
        fixture['status'] = state.stopped ? 'stopped' : 'active';
        return fixture;
      },
    });
  }

  it('fails preflight without fallback when isolated run directory or gentle persona cannot be prepared', async () => {
    const rootDir = createTempRootDir('m7-gentle-preflight-fail');
    const paths = writeMarathonWorkspace(rootDir);
    writeGentlePersona(rootDir);
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(paths.summaryPath, JSON.stringify({ stalePreviousReport: true }), 'utf8');
    const sentinel = readFileSync(paths.summaryPath, 'utf8');
    writeFileSync(paths.runsDir, 'blocked', 'utf8');
    let runtimeCalled = false;
    const errors: string[] = [];
    const result = await runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => {
        runtimeCalled = true;
        return Promise.reject(new Error('unexpected runtime'));
      },
      info: () => undefined,
      errorOut: (line) => errors.push(line),
    });
    expect(result.exitCode).toBe(1);
    expect(result.exitReason).toBe('preflight_failed');
    expect(result.summaryPath).toBeNull();
    expect(result.summary).toBeNull();
    expect(runtimeCalled).toBe(false);
    expect(errors.join('\n')).toContain('独立运行目录');
    expect(errors.join('\n')).toContain('不会回退');
    expect(readFileSync(paths.summaryPath, 'utf8')).toBe(sentinel);

    const missingRoot = createTempRootDir('m7-gentle-missing-persona');
    const missingPaths = writeMarathonWorkspace(missingRoot);
    const missingErrors: string[] = [];
    const missingResult = await runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir: missingRoot,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      info: () => undefined,
      errorOut: (line) => missingErrors.push(line),
    });
    expect(missingResult.exitCode).toBe(1);
    expect(missingResult.exitReason).toBe('preflight_failed');
    expect(missingErrors.join('\n')).toContain(MARATHON_GENTLE_PERSONA_RELATIVE_PATH);
    expect(existsSync(missingPaths.runsDir)).toBe(false);
  });

  it('creates independent atomic run directories for two simultaneous runs and preserves old report sentinel', async () => {
    const rootDir = createTempRootDir('m7-gentle-two-runs');
    const paths = writeMarathonWorkspace(rootDir);
    writeGentlePersona(rootDir);
    mkdirSync(paths.dataDir, { recursive: true });
    writeFileSync(paths.summaryPath, JSON.stringify({ stalePreviousReport: true }), 'utf8');
    const sentinel = readFileSync(paths.summaryPath, 'utf8');
    const fixedNow = 1_765_000_000_000;
    const clockA = new ManualClock(fixedNow);
    const clockB = new ManualClock(fixedNow);
    const runtimeA = createGentleShadowRuntime();
    const runtimeB = createGentleShadowRuntime();
    const infoA: string[] = [];
    const infoB: string[] = [];
    let readyA = false;
    let readyB = false;

    const promiseA = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir,
      clock: clockA,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(runtimeA.runtime),
      info: (line) => infoA.push(line),
      errorOut: (line) => infoA.push(line),
      onGatewayReady: () => {
        readyA = true;
      },
    });
    const promiseB = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir,
      clock: clockB,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(runtimeB.runtime),
      info: (line) => infoB.push(line),
      errorOut: (line) => infoB.push(line),
      onGatewayReady: () => {
        readyB = true;
      },
    });

    await flushMicrotasksUntil(() => readyA && readyB, 'two gentle runtimes ready');
    const entries = readdirSync(paths.runsDir).sort();
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry).toMatch(/^\d{8}T\d{9}Z-[0-9a-f]{12}$/);
    }
    expect(entries[0]!.split('-')[0]).toBe(entries[1]!.split('-')[0]);

    await clockA.advanceBy(10_000);
    await clockB.advanceBy(10_000);
    await flushMicrotasksUntil(
      () =>
        infoA.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        infoB.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        entries.every((entry) =>
          existsSync(path.join(paths.runsDir, entry, MARATHON_EVENTS_FILENAME)),
        ),
      'both heartbeat events persisted',
    );
    await clockA.advanceBy(10_000);
    await clockB.advanceBy(10_000);
    const [resultA, resultB] = await Promise.all([promiseA, promiseB]);

    expect(resultA.exitCode).toBe(0);
    expect(resultB.exitCode).toBe(0);
    expect(resultA.exitReason).toBe('duration_completed');
    expect(resultB.exitReason).toBe('duration_completed');
    expect(resultA.summaryPath).not.toBeNull();
    expect(resultB.summaryPath).not.toBeNull();
    expect(resultA.summaryPath).not.toBe(resultB.summaryPath);
    const dirA = path.dirname(resultA.summaryPath!);
    const dirB = path.dirname(resultB.summaryPath!);
    expect(dirA).not.toBe(dirB);
    expect(path.dirname(dirA)).toBe(paths.runsDir);
    expect(path.dirname(dirB)).toBe(paths.runsDir);

    for (const result of [resultA, resultB]) {
      expect(result.summary?.status).toBe('completed');
      expect(result.summary?.configSummary.allowSend).toBe(false);
      expect(result.summary?.shadowComparison.configuredEnabled).toBe(true);
      expect(result.summary?.shadowComparison.status).toBe('stopped');
      const summaryText = readFileSync(result.summaryPath!, 'utf8');
      assertNoSensitiveCanaries(summaryText);
      const eventsPath = path.join(path.dirname(result.summaryPath!), MARATHON_EVENTS_FILENAME);
      const eventsText = readFileSync(eventsPath, 'utf8');
      const eventLines = parseEventLines(eventsText);
      expect(eventLines).toHaveLength(2);
      expect(eventLines[0]).toMatchObject({ event: 'heartbeat', status: 'running' });
      expect(eventLines[1]).toMatchObject({ event: 'terminal', status: 'completed' });
      expect(Object.keys(eventLines[0]!).sort()).toEqual(expectedEventKeys);
      expect(Object.keys(eventLines[0]!.shadow as Record<string, unknown>).sort()).toEqual(
        expectedEventShadowKeys,
      );
      expect(Object.keys(eventLines[0]!.exit as Record<string, unknown>).sort()).toEqual(
        expectedEventExitKeys,
      );
      const eventPreGate = eventLines[0]!.preGateExits as {
        total: number;
        reasons: Record<string, number>;
      };
      expect(eventPreGate.total).toBe(0);
      expect(Object.keys(eventPreGate.reasons).sort()).toEqual(expectedPreGateReasonKeys);
      assertNoSensitiveCanaries(eventsText);
    }
    expect(readFileSync(paths.summaryPath, 'utf8')).toBe(sentinel);
    expect(infoA.join('\n')).toContain(
      `data/qqbot-marathon/runs/${path.basename(dirA)}/marathon-summary.json`,
    );
    expect(infoB.join('\n')).toContain(
      `data/qqbot-marathon/runs/${path.basename(dirB)}/marathon-summary.json`,
    );
    expect(infoA.join('\n')).not.toContain(rootDir);
    expect(infoB.join('\n')).not.toContain(rootDir);
  });

  it('uses the actual gentle mio persona and unchanged config with read-only protection, shadow enabled, and redacted events', async () => {
    const rootDir = createTempRootDir('m7-gentle-real-runtime');
    const paths = writeMarathonWorkspace(rootDir);
    const gentlePersonaPath = writeGentlePersona(rootDir);
    const configBefore = readFileSync(paths.configPath, 'utf8');
    const personaBefore = readFileSync(paths.personaPath, 'utf8');
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let ready = false;
    let llmCalls = 0;
    let capturedSystem: string | undefined;
    let capturedRuntime: BotRuntime | undefined;
    const fakeLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(request): Promise<LlmChatResponse> {
        llmCalls += 1;
        capturedSystem = request.system;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-m7-gentle-${llmCalls}`,
              name: 'send_messages',
              arguments: { messages: [{ text: TEST_CHAT_TEXT_CANARY }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          raw: {},
        });
      },
    };
    const runPromise = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir,
      clock,
      durationMs: 30_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      llmClient: fakeLlm,
      random: () => 0.99,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: (runtime) => {
        ready = true;
        capturedRuntime = runtime;
      },
    });

    await flushMicrotasksUntil(() => harness.hasReceivedIdentify(), 'm7 gentle identify sent');
    const preReadyInfo = info.join('\n');
    expect(preReadyInfo).toContain(MARATHON_GENTLE_PERSONA_RELATIVE_PATH);
    expect(preReadyInfo).toContain('data/qqbot-marathon/runs/');
    expect(preReadyInfo).toContain('不写入旧报告');
    harness.emitReadyNow();
    await flushMicrotasksUntil(() => ready, 'm7 gentle gateway ready');
    expect(capturedRuntime).toBeDefined();
    expect(capturedRuntime!.persona.name).toBe('mio');
    expect(capturedRuntime!.persona.source).toContain('persona.mio-gentle.md');
    expect(capturedRuntime!.persona.personality).toContain('猫系女子');
    expect(capturedRuntime!.isShadowComparisonEnabled()).toBe(true);
    const runtimeConfig = capturedRuntime!.config;
    expect(runtimeConfig.persona.file).toBe(gentlePersonaPath);
    expect(runtimeConfig.llm.providers[0]!.baseUrl).toBe(TEST_LLM_BASE_URL);
    expect(runtimeConfig.llm.providers[0]!.apiKeyEnv).toBe(MARATHON_LLM_KEY_ENV);
    expect(runtimeConfig.llm.slots.chat.model).toBe('fake-marathon-chat');
    expect(runtimeConfig.budget.dailyTokens).toBe(1_000_000_000);
    expect(runtimeConfig.budget.perGroupDailyTokens).toBeNull();
    expect(runtimeConfig.store.dataDir).toBe(paths.dataDir);
    expect(runtimeConfig.qqbot.allowSend).toBe(false);
    expect(runtimeConfig.shadowComparison.enabled).toBe(true);
    expect(runtimeConfig.shadowComparison.maxGroups).toBe(3);

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'M7_GENTLE_READONLY_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(capturedRuntime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => llmCalls >= 1, 'm7 gentle llm call settled');
    expect(capturedSystem).toBeDefined();
    expect(capturedSystem!).toContain('你是「mio」');
    expect(capturedSystem!).toContain('猫系女子');
    expect(capturedSystem!).toContain('先接住对方情绪');
    expect(capturedSystem!).toContain('傲娇');
    expect(capturedSystem!).toContain('文言');
    expect(capturedSystem!).not.toContain('测试长测人设');

    await clock.advanceBy(9_000);
    await flushMicrotasksUntil(
      () => info.some((line) => line.includes('[qqbot-marathon][心跳]')),
      'm7 gentle heartbeat printed',
    );
    const entries = readdirSync(paths.runsDir);
    expect(entries).toHaveLength(1);
    const runDirName = entries[0]!;
    const runDir = path.join(paths.runsDir, runDirName);
    const summaryPath = path.join(runDir, 'marathon-summary.json');
    await flushMicrotasksUntil(() => existsSync(summaryPath), 'm7 gentle running summary');
    const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]'))!;
    expect(heartbeatLine).toContain('[只读]');
    expect(heartbeatLine).toContain('configured=true');
    expect(heartbeatLine).toContain('status=active');

    await clock.advanceBy(20_000);
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('duration_completed');
    expect(result.summaryPath).toBe(summaryPath);
    expect(result.summary?.status).toBe('completed');
    expect(result.summary?.mode).toBe('qqbot-marathon-readonly');
    expect(result.summary?.configSummary.allowSend).toBe(false);
    expect(result.summary?.send.actualSentCount).toBe(0);
    expect(result.summary?.send.blockedReadOnlyCount).toBe(1);
    expect(result.summary?.shadowComparison.configuredEnabled).toBe(true);
    expect(result.summary?.shadowComparison.status).toBe('stopped');
    expect(result.summary?.groups.totalInboundMessages).toBe(1);
    expect(result.summary?.modelAndBudget.llmCalledTurns).toBe(1);
    expect(harness.messagePosts).toHaveLength(0);
    expect(harness.filePosts).toHaveLength(0);
    expect(existsSync(paths.summaryPath)).toBe(false);
    expect(readFileSync(paths.configPath, 'utf8')).toBe(configBefore);
    expect(readFileSync(paths.personaPath, 'utf8')).toBe(personaBefore);

    const summaryText = readFileSync(summaryPath, 'utf8');
    const eventsPath = path.join(runDir, MARATHON_EVENTS_FILENAME);
    const eventsText = readFileSync(eventsPath, 'utf8');
    const eventLines = parseEventLines(eventsText);
    expect(eventLines).toHaveLength(2);
    expect(eventLines[0]).toMatchObject({
      event: 'heartbeat',
      status: 'running',
      mode: 'qqbot-marathon-readonly',
      allowSend: false,
      inboundMessages: 1,
      llmCalledTurns: 1,
      sentCount: 0,
    });
    expect(eventLines[1]).toMatchObject({
      event: 'terminal',
      status: 'completed',
      mode: 'qqbot-marathon-readonly',
      allowSend: false,
      inboundMessages: 1,
      llmCalledTurns: 1,
      sentCount: 0,
      blockedReadOnlyCount: 1,
    });
    expect(eventLines[0]!.exit).toEqual({ reason: null, code: null, errorCategory: null });
    expect(eventLines[1]!.exit).toEqual({
      reason: 'duration_completed',
      code: 0,
      errorCategory: null,
    });
    expect(eventLines[1]!.shadow).toMatchObject({
      configuredEnabled: true,
      reportAvailable: true,
      status: 'stopped',
    });
    for (const line of eventLines) {
      expect(Object.keys(line).sort()).toEqual(expectedEventKeys);
      expect(Object.keys(line.shadow as Record<string, unknown>).sort()).toEqual(
        expectedEventShadowKeys,
      );
      expect(Object.keys(line.exit as Record<string, unknown>).sort()).toEqual(
        expectedEventExitKeys,
      );
      const linePreGate = line.preGateExits as {
        total: number;
        reasons: Record<string, number>;
      };
      expect(Object.keys(linePreGate).sort()).toEqual(['reasons', 'total']);
      expect(Object.keys(linePreGate.reasons).sort()).toEqual(expectedPreGateReasonKeys);
    }
    expect(eventsText).not.toContain(rootDir);
    expect(eventsText).not.toContain('data/qqbot-marathon');
    expect(eventsText).not.toContain('marathon-summary.json');
    expect(eventsText).not.toContain('config.yaml');
    assertNoSensitiveCanaries(eventsText);
    assertNoSensitiveCanaries(summaryText);
    assertNoSensitiveCanaries([...info, ...errors].join('\n'));
    expect(info.join('\n')).toContain(
      `data/qqbot-marathon/runs/${runDirName}/marathon-summary.json`,
    );
    expect([...info, ...errors].join('\n')).not.toContain(rootDir);
  });

  it('sends in gentle mode only when --allow-send is also passed and keeps the result in its own run directory', async () => {
    const rootDir = createTempRootDir('m7-gentle-send');
    const paths = writeMarathonWorkspace(rootDir);
    writeGentlePersona(rootDir);
    const harness = createFakeQqbotHarness({ deferReady: true });
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let llmCalls = 0;
    let ready = false;
    let personaName: string | undefined;
    let allowSendSeen: boolean | undefined;
    let sendModeSeen: string | undefined;
    let modelSeen: string | undefined;
    let shadowSeen: boolean | undefined;
    let gentleRuntime: BotRuntime | null = null;
    const fakeLlm: LlmClient = {
      provider: 'marathon',
      kind: 'openai',
      model: 'fake-marathon-chat',
      chat(): Promise<LlmChatResponse> {
        llmCalls += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-m7-gentle-send-${llmCalls}`,
              name: 'send_messages',
              arguments: { messages: [{ text: `${TEST_CHAT_TEXT_CANARY}_${llmCalls}` }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          raw: {},
        });
      },
    };
    const runPromise = runQqbotMarathon({
      argv: ['--m7-gentle', '--allow-send'],
      rootDir,
      clock,
      durationMs: 30_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      llmClient: fakeLlm,
      random: () => 0,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: (runtime) => {
        gentleRuntime = runtime;
        ready = true;
        personaName = runtime.persona.name;
        allowSendSeen = runtime.config.qqbot.allowSend;
        sendModeSeen = runtime.config.qqbot.sendMode;
        modelSeen = runtime.config.llm.slots.chat.model;
        shadowSeen = runtime.isShadowComparisonEnabled();
      },
    });

    await flushMicrotasksUntil(() => harness.hasReceivedIdentify(), 'gentle send identify sent');
    const preReadyInfo = info.join('\n');
    expect(preReadyInfo).toContain('--allow-send');
    expect(preReadyInfo).toContain('所有已加入');
    expect(preReadyInfo).toContain('真实发言');
    expect(preReadyInfo).toContain('data/qqbot-marathon/runs/');
    expect(preReadyInfo).toContain('不写旧报告');
    harness.emitReadyNow();
    await flushMicrotasksUntil(() => ready, 'gentle send gateway ready');
    expect(personaName).toBe('mio');
    expect(allowSendSeen).toBe(true);
    expect(sendModeSeen).toBe('free');
    expect(modelSeen).toBe('fake-marathon-chat');
    expect(shadowSeen).toBe(true);

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'M7_GENTLE_SEND_1',
      group_openid: TEST_GROUP_ALPHA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY}`,
      mentions: [{ id: TEST_BOT_OPENID, is_you: true }],
      author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
    });
    await drainRuntimeEvents(gentleRuntime);
    await clock.advanceBy(1_000);
    await flushMicrotasksUntil(() => llmCalls >= 1, 'gentle send llm settled');
    await clock.advanceBy(5_000);
    await flushMicrotasksUntil(() => harness.messagePosts.length >= 1, 'gentle send outbound post');
    await clock.advanceBy(4_000);
    await flushMicrotasksUntil(
      () => info.some((line) => line.includes('[qqbot-marathon][心跳]')),
      'gentle send heartbeat printed',
    );
    await clock.advanceBy(20_000);
    const result = await runPromise;

    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('duration_completed');
    expect(harness.messagePosts).toHaveLength(1);
    expect(harness.messagePosts[0]!.path).toBe(`/v2/groups/${TEST_GROUP_ALPHA}/messages`);
    expect(harness.messagePosts[0]!.body?.['msg_id']).toBe('M7_GENTLE_SEND_1');
    expect(result.summary?.mode).toBe('qqbot-marathon-send');
    expect(result.summary?.configSummary.allowSend).toBe(true);
    expect(result.summary?.send.actualSentCount).toBe(1);
    expect(result.summary?.send.dailySendLedgerCount).toBe(1);
    expect(result.summary?.send.blockedReadOnlyCount).toBe(0);
    expect(result.summary?.shadowComparison.configuredEnabled).toBe(true);
    expect(result.summaryPath).not.toBeNull();
    expect(path.dirname(result.summaryPath!)).not.toBe(paths.dataDir);
    expect(path.dirname(path.dirname(result.summaryPath!))).toBe(paths.runsDir);
    expect(existsSync(paths.summaryPath)).toBe(false);
    const eventsPath = path.join(path.dirname(result.summaryPath!), MARATHON_EVENTS_FILENAME);
    const eventLines = parseEventLines(readFileSync(eventsPath, 'utf8'));
    expect(eventLines).toHaveLength(2);
    expect(eventLines[1]).toMatchObject({
      event: 'terminal',
      status: 'completed',
      allowSend: true,
      sentCount: 1,
      blockedReadOnlyCount: 0,
    });
    expect(eventLines[1]!.exit).toMatchObject({ reason: 'duration_completed', code: 0 });
    assertNoSensitiveCanaries(readFileSync(result.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(readFileSync(eventsPath, 'utf8'));
    assertNoSensitiveCanaries([...info, ...errors].join('\n'));
  });

  it('keeps main flow and summary working when events.jsonl append fails without leaking raw errors', async () => {
    const rootDir = createTempRootDir('m7-gentle-events-fail');
    const paths = writeMarathonWorkspace(rootDir);
    writeGentlePersona(rootDir);
    const fakeRuntime = createGentleShadowRuntime();
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let ready = false;
    const runPromise = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir,
      clock,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: () => Promise.resolve(fakeRuntime.runtime),
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        ready = true;
      },
    });

    await flushMicrotasksUntil(() => ready, 'events failure runtime ready');
    const entries = readdirSync(paths.runsDir);
    expect(entries).toHaveLength(1);
    const runDir = path.join(paths.runsDir, entries[0]!);
    mkdirSync(path.join(runDir, MARATHON_EVENTS_FILENAME), { recursive: true });
    await clock.advanceBy(10_000);
    await flushMicrotasksUntil(
      () =>
        info.some((line) => line.includes('[qqbot-marathon][心跳]')) &&
        existsSync(path.join(runDir, 'marathon-summary.json')) &&
        errors.some((line) => line.includes('轻量事件日志')),
      'heartbeat persisted with events failure warning',
    );
    await clock.advanceBy(10_000);
    const result = await runPromise;

    expect(result.exitCode).toBe(0);
    expect(result.exitReason).toBe('duration_completed');
    expect(result.summary?.status).toBe('completed');
    expect(result.summaryPath).toBe(path.join(runDir, 'marathon-summary.json'));
    expect(existsSync(result.summaryPath!)).toBe(true);
    expect(errors.join('\n')).toContain('轻量事件日志 events.jsonl 追加失败');
    expect(errors.join('\n')).toContain('主流程与脱敏汇总继续');
    expect(errors.join('\n')).not.toContain(rootDir);
    expect(errors.filter((line) => line.includes('轻量事件日志')).length).toBeGreaterThanOrEqual(2);
    assertNoSensitiveCanaries([...info, ...errors].join('\n'));
    expect(readdirSync(runDir).some((entry) => entry.endsWith('.tmp'))).toBe(false);
  });

  it('keeps legacy commands and report path unchanged while rejecting custom path arguments', async () => {
    const rootDir = createTempRootDir('m7-gentle-compat');
    const paths = writeMarathonWorkspace(rootDir);
    const fakeRuntime = createFakeShadowRuntime({
      report: () => createDisabledShadowReportFixture(),
    });
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let ready = false;
    let capturedConfig: BotRuntime['config'] | undefined;
    const runPromise = runQqbotMarathon({
      argv: [],
      rootDir,
      clock,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: (runtimeOptions) => {
        capturedConfig = runtimeOptions.config;
        return Promise.resolve(fakeRuntime.runtime);
      },
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        ready = true;
      },
    });

    await flushMicrotasksUntil(() => ready, 'legacy runtime ready');
    expect(existsSync(paths.runsDir)).toBe(false);
    expect(capturedConfig?.persona.file).toBe(paths.personaPath);
    expect(capturedConfig?.shadowComparison.enabled).toBe(false);
    expect(info.join('\n')).toContain('覆盖');
    await clock.advanceBy(10_000);
    await flushMicrotasksUntil(() => existsSync(paths.summaryPath), 'legacy heartbeat persisted');
    await clock.advanceBy(10_000);
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.summaryPath).toBe(paths.summaryPath);
    expect(result.summary?.shadowComparison.configuredEnabled).toBe(false);
    expect(existsSync(paths.runsDir)).toBe(false);
    expect(info.join('\n')).toContain(
      '独立脱敏汇总已保存至 data/qqbot-marathon/data/marathon-summary.json',
    );
    assertNoSensitiveCanaries(readFileSync(paths.summaryPath, 'utf8'));

    const invalidRoot = createTempRootDir('m7-gentle-bad-args');
    writeMarathonWorkspace(invalidRoot);
    writeGentlePersona(invalidRoot);
    const badArgCases: readonly (readonly string[])[] = [
      ['--m7-gentle=true'],
      ['--m7-gentle=false'],
      ['--run-dir', 'custom'],
      ['--m7-gentle', 'extra'],
    ];
    for (const badArgs of badArgCases) {
      let runtimeCalled = false;
      const badErrors: string[] = [];
      const badResult = await runQqbotMarathon({
        argv: badArgs,
        rootDir: invalidRoot,
        registerSignals: false,
        env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
        runtimeFactory: () => {
          runtimeCalled = true;
          return Promise.reject(new Error('unexpected runtime'));
        },
        info: () => undefined,
        errorOut: (line) => badErrors.push(line),
      });
      expect(badResult.exitCode).toBe(1);
      expect(badResult.exitReason).toBe('preflight_failed');
      expect(runtimeCalled).toBe(false);
      expect(badErrors.join('\n')).toContain('自定义路径参数');
    }

    const helpLines: string[] = [];
    const helpResult = await runQqbotMarathon({
      argv: ['--help'],
      registerSignals: false,
      info: (line) => helpLines.push(line),
      errorOut: () => undefined,
    });
    expect(helpResult.exitCode).toBe(0);
    expect(helpResult.exitReason).toBe('help');
    const helpText = helpLines.join('\n');
    expect(helpText).toContain('默认严格只读');
    expect(helpText).toContain('--allow-send');
    expect(helpText).toContain('--m7-gentle');
    expect(helpText).toContain('两种模式互斥');
    expect(helpText).toContain(MARATHON_GENTLE_PERSONA_RELATIVE_PATH);
    expect(helpText).toContain('data/qqbot-marathon/runs/');
    expect(helpText).toContain('events.jsonl');
    expect(helpText).toContain('覆盖');
  });
});

describe('b41.106.5.6 pre-gate diagnostics and zero-decision incident reproductions', () => {
  const expectedPreGateReasonKeys = [...MARATHON_PRE_GATE_EXIT_REASON_KEYS].sort();

  function parseEventLines(eventsText: string): Array<Record<string, unknown>> {
    return eventsText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('control: --m7-gentle --allow-send (free/allowAllGroups) processes 28 inbound incl. 5 structured @ with main gate/send active and zero shadow sends, unaffected by shadow switch', async () => {
    const runControl = async (argv: readonly string[], prefix: string) => {
      const rootDir = createTempRootDir(prefix);
      writeMarathonWorkspace(rootDir);
      writeGentlePersona(rootDir);
      const harness = createFakeQqbotHarness({ deferReady: true });
      const clock = new ManualClock(1_765_000_000_000);
      const info: string[] = [];
      const errors: string[] = [];
      const abortCtrl = new AbortController();
      let llmCalls = 0;
      let ready = false;
      let controlRuntime: BotRuntime | null = null;
      const fakeLlm: LlmClient = {
        provider: 'marathon',
        kind: 'openai',
        model: 'fake-marathon-chat',
        chat(): Promise<LlmChatResponse> {
          llmCalls += 1;
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: `tc-ctrl-${llmCalls}`,
                name: 'send_messages',
                arguments: { messages: [{ text: `${TEST_CHAT_TEXT_CANARY}_${llmCalls}` }] },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            raw: {},
          });
        },
      };

      const runPromise = runQqbotMarathon({
        argv,
        rootDir,
        clock,
        durationMs: MARATHON_DURATION_MS,
        heartbeatIntervalMs: MARATHON_HEARTBEAT_INTERVAL_MS,
        registerSignals: false,
        signal: abortCtrl.signal,
        llmClient: fakeLlm,
        random: () => 0.1,
        env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
        qqbotTestOptions: {
          fetchFn: harness.fetchFn,
          webSocketFactory: harness.webSocketFactory,
        },
        info: (line) => info.push(line),
        errorOut: (line) => errors.push(line),
        onGatewayReady: (runtime) => {
          controlRuntime = runtime;
          ready = true;
        },
      });

      await flushMicrotasksUntil(() => harness.hasReceivedIdentify(), `${prefix} identify`);
      harness.emitReadyNow();
      await flushMicrotasksUntil(() => ready, `${prefix} ready`);

      for (let i = 1; i <= 28; i += 1) {
        const isAt = i <= 5;
        harness.pushDispatch(isAt ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE', {
          id: `CTRL_MSG_${i}`,
          group_openid: TEST_GROUP_ALPHA,
          timestamp: new Date(clock.now()).toISOString(),
          content: isAt
            ? `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY} ${i}`
            : `${TEST_CHAT_TEXT_CANARY} 聊聊物理和代码 ${i}？`,
          ...(isAt ? { mentions: [{ id: TEST_BOT_OPENID, is_you: true }] } : {}),
          author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
        });
        await drainRuntimeEvents(controlRuntime);
        await clock.advanceBy(16_000);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await clock.advanceBy(6_000);
      await flushMicrotasksUntil(() => harness.messagePosts.length >= 1, `${prefix} sent`);
      abortCtrl.abort();
      const result = await runPromise;
      return { result, harness, info, errors };
    };

    const withShadow = await runControl(['--m7-gentle', '--allow-send'], 'b41-106-5-6-ctrl-on');
    const withoutShadow = await runControl(['--allow-send'], 'b41-106-5-6-ctrl-off');

    for (const run of [withShadow, withoutShadow]) {
      const summary = run.result.summary!;
      expect(run.result.exitCode).toBe(0);
      expect(run.result.exitReason).toBe('abort_signal');
      expect(summary.groups.totalInboundMessages).toBe(28);
      expect(summary.groups.perGroup['group-1']!.inboundMentionMessages).toBe(5);
      expect(summary.groups.totalGateDecisions).toBeGreaterThan(0);
      expect(summary.groups.preGateExits.total).toBe(0);
      expect(summary.modelAndBudget.llmCalledTurns).toBeGreaterThan(0);
      expect(summary.send.plannedSegmentsCount).toBeGreaterThan(0);
      expect(summary.send.actualSentCount).toBeGreaterThan(0);
      expect(run.harness.messagePosts.length).toBe(summary.send.actualSentCount);
      expect(summary.reconnectsAndErrors.runtimeWarnCount).toBe(0);
      expect(summary.reconnectsAndErrors.runtimeErrorCount).toBe(0);
      expect(
        run.info.some((line) => line.includes('[心跳]') && line.includes('门控前退出=0')),
      ).toBe(true);
      assertNoSensitiveCanaries(readFileSync(run.result.summaryPath!, 'utf8'));
      assertNoSensitiveCanaries([...run.info, ...run.errors].join('\n'));
    }

    expect(withShadow.result.summary!.shadowComparison.configuredEnabled).toBe(true);
    expect(withShadow.result.summary!.shadowComparison.status).toBe('stopped');
    expect(withShadow.result.summary!.shadowComparison.events.inboundMessages).toBe(28);
    expect(withShadow.result.summary!.shadowComparison.candidateDecisions.reply).toBeGreaterThan(0);
    expect(withShadow.result.summary!.shadowComparison.mainDecisions.reply).toBeGreaterThan(0);
    expect(withShadow.result.summary!.shadowComparison.modelCalls).toBe(0);
    expect(withShadow.result.summary!.shadowComparison.modelTokens).toBe(0);
    expect(withoutShadow.result.summary!.shadowComparison.status).toBe('disabled');
  });

  it('reproduces zero-decision signature across persisted admin_muted, platform_muted, platform_removed, admin_muted_and_unsendable, and DB duplicate_message with anonymous fixed-enum diagnostics and no DB clearing or unmuting', async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly expectedReason:
        | 'admin_muted'
        | 'platform_muted'
        | 'platform_removed'
        | 'admin_muted_and_unsendable'
        | 'duplicate_message';
      readonly expectedGroupState?: {
        readonly adminMuted: boolean;
        readonly sendabilityStatus: 'sendable' | 'muted' | 'removed';
      };
      readonly seedDb: (store: SqliteStore) => Promise<void>;
    }> = [
      {
        label: 'persisted-admin-muted',
        expectedReason: 'admin_muted',
        expectedGroupState: { adminMuted: true, sendabilityStatus: 'sendable' },
        seedDb: async (store) => {
          await store.upsertGroupState({
            platform: 'qqbot',
            groupId: TEST_GROUP_ALPHA,
            adminMuted: true,
            sendabilityStatus: 'sendable',
            lastSendabilityTimestamp: null,
            activityOverride: null,
            updatedAt: 1_764_900_000_000,
          });
        },
      },
      {
        label: 'persisted-platform-muted',
        expectedReason: 'platform_muted',
        expectedGroupState: { adminMuted: false, sendabilityStatus: 'muted' },
        seedDb: async (store) => {
          await store.upsertGroupState({
            platform: 'qqbot',
            groupId: TEST_GROUP_ALPHA,
            adminMuted: false,
            sendabilityStatus: 'muted',
            lastSendabilityTimestamp: 1_764_900_000_000,
            activityOverride: null,
            updatedAt: 1_764_900_000_000,
          });
        },
      },
      {
        label: 'persisted-platform-removed',
        expectedReason: 'platform_removed',
        expectedGroupState: { adminMuted: false, sendabilityStatus: 'removed' },
        seedDb: async (store) => {
          await store.upsertGroupState({
            platform: 'qqbot',
            groupId: TEST_GROUP_ALPHA,
            adminMuted: false,
            sendabilityStatus: 'removed',
            lastSendabilityTimestamp: 1_764_900_000_000,
            activityOverride: null,
            updatedAt: 1_764_900_000_000,
          });
        },
      },
      {
        label: 'persisted-admin-and-platform-muted',
        expectedReason: 'admin_muted_and_unsendable',
        expectedGroupState: { adminMuted: true, sendabilityStatus: 'muted' },
        seedDb: async (store) => {
          await store.upsertGroupState({
            platform: 'qqbot',
            groupId: TEST_GROUP_ALPHA,
            adminMuted: true,
            sendabilityStatus: 'muted',
            lastSendabilityTimestamp: 1_764_900_000_000,
            activityOverride: null,
            updatedAt: 1_764_900_000_000,
          });
        },
      },
      {
        label: 'duplicate-db-messages',
        expectedReason: 'duplicate_message',
        seedDb: async (store) => {
          for (let i = 1; i <= 6; i += 1) {
            await store.insertMessage({
              platform: 'qqbot',
              groupId: TEST_GROUP_ALPHA,
              messageId: `REPRO_SILENT_MSG_${i}`,
              sender: { userId: TEST_USER_ALPHA, nickname: TEST_NICKNAME_ALPHA },
              timestamp: 1_764_900_000_000 + i * 1_000,
              segments: [{ type: 'text', text: TEST_CHAT_TEXT_CANARY }],
              isSelf: false,
            });
          }
        },
      },
    ];

    for (const testCase of cases) {
      const rootDir = createTempRootDir(`b41-106-5-6-${testCase.label}`);
      const paths = writeMarathonWorkspace(rootDir);
      writeGentlePersona(rootDir);
      mkdirSync(paths.dataDir, { recursive: true });
      const dbPath = path.join(paths.dataDir, `${APP_SLUG}.db`);
      const seedStore = await SqliteStore.open({ path: dbPath });
      try {
        await testCase.seedDb(seedStore);
      } finally {
        await seedStore.close();
      }

      const harness = createFakeQqbotHarness({ deferReady: true });
      const clock = new ManualClock(1_765_000_000_000);
      const info: string[] = [];
      const errors: string[] = [];
      const abortCtrl = new AbortController();
      let ready = false;
      let llmCalls = 0;
      let caseRuntime: BotRuntime | null = null;
      const fakeLlm: LlmClient = {
        provider: 'marathon',
        kind: 'openai',
        model: 'fake-marathon-chat',
        chat(): Promise<LlmChatResponse> {
          llmCalls += 1;
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: `tc-should-not-run-${llmCalls}`,
                name: 'send_messages',
                arguments: { messages: [{ text: 'must not send' }] },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            raw: {},
          });
        },
      };

      const runPromise = runQqbotMarathon({
        argv: ['--m7-gentle', '--allow-send'],
        rootDir,
        clock,
        durationMs: MARATHON_DURATION_MS,
        heartbeatIntervalMs: 30_000,
        registerSignals: false,
        signal: abortCtrl.signal,
        llmClient: fakeLlm,
        random: () => 0.1,
        env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
        qqbotTestOptions: {
          fetchFn: harness.fetchFn,
          webSocketFactory: harness.webSocketFactory,
        },
        info: (line) => info.push(line),
        errorOut: (line) => errors.push(line),
        onGatewayReady: (runtime) => {
          caseRuntime = runtime;
          ready = true;
        },
      });

      await flushMicrotasksUntil(() => harness.hasReceivedIdentify(), `${testCase.label} identify`);
      harness.emitReadyNow();
      await flushMicrotasksUntil(() => ready, `${testCase.label} ready`);

      for (let i = 1; i <= 6; i += 1) {
        const isAt = i <= 2;
        harness.pushDispatch(isAt ? 'GROUP_AT_MESSAGE_CREATE' : 'GROUP_MESSAGE_CREATE', {
          id: `REPRO_SILENT_MSG_${i}`,
          group_openid: TEST_GROUP_ALPHA,
          timestamp: new Date(clock.now()).toISOString(),
          content: isAt
            ? `<@${TEST_BOT_OPENID}> ${TEST_CHAT_TEXT_CANARY} ${i}`
            : `${TEST_CHAT_TEXT_CANARY} 讨论编程和物理 ${i}？`,
          ...(isAt ? { mentions: [{ id: TEST_BOT_OPENID, is_you: true }] } : {}),
          author: { member_openid: TEST_USER_ALPHA, username: TEST_NICKNAME_ALPHA },
        });
        await drainRuntimeEvents(caseRuntime);
        await clock.advanceBy(6_000);
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await clock.advanceBy(1_000);
      await flushMicrotasksUntil(
        () => info.some((line) => line.includes('[qqbot-marathon][心跳]')),
        `${testCase.label} heartbeat`,
      );
      abortCtrl.abort();
      const result = await runPromise;
      const summary = result.summary!;

      expect(result.exitCode).toBe(0);
      expect(result.exitReason).toBe('abort_signal');
      expect(summary.groups.totalInboundMessages).toBe(6);
      expect(summary.groups.perGroup['group-1']!.inboundMentionMessages).toBe(2);
      expect(summary.groups.totalGateDecisions).toBe(0);
      expect(summary.groups.perGroup['group-1']!.gate.totalDecisions).toBe(0);
      expect(summary.modelAndBudget.llmCalledTurns).toBe(0);
      expect(llmCalls).toBe(0);
      expect(summary.send.plannedSegmentsCount).toBe(0);
      expect(summary.send.actualSentCount).toBe(0);
      expect(harness.messagePosts).toHaveLength(0);
      expect(summary.reconnectsAndErrors.runtimeWarnCount).toBe(0);
      expect(summary.reconnectsAndErrors.runtimeErrorCount).toBe(0);
      expect(summary.reconnectsAndErrors.sessionWarningsByReason).toEqual({});
      expect(summary.reconnectsAndErrors.sessionErrorsByPhase).toEqual({});

      expect(summary.shadowComparison.events.inboundMessages).toBe(6);
      expect(summary.shadowComparison.candidateDecisions.reply).toBeGreaterThan(0);
      expect(summary.shadowComparison.mainDecisions).toEqual({ reply: 0, silence: 0, ignored: 0 });
      expect(summary.shadowComparison.modelCalls).toBe(0);
      expect(summary.shadowComparison.modelTokens).toBe(0);

      expect(summary.groups.preGateExits.total).toBe(6);
      expect(summary.groups.preGateExits.reasons[testCase.expectedReason]).toBe(6);
      expect(Object.keys(summary.groups.preGateExits.reasons).sort()).toEqual(
        expectedPreGateReasonKeys,
      );
      expect(summary.groups.perGroup['group-1']!.preGateExits.total).toBe(6);
      expect(
        summary.groups.perGroup['group-1']!.preGateExits.reasons[testCase.expectedReason],
      ).toBe(6);
      expect(summary.groups.ambiguousAttribution.hasAmbiguity).toBe(false);
      expect(summary.missingSamples).toContain('gate_decisions');
      expect(
        summary.missingSampleNotes.some((note) =>
          note.includes(`门控前退出=6(${testCase.expectedReason}:6)`),
        ),
      ).toBe(true);

      const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]')) ?? '';
      expect(heartbeatLine).toContain('门控=0');
      expect(heartbeatLine).toMatch(
        new RegExp(`门控前退出=\\d+\\(${testCase.expectedReason}:\\d+\\)`),
      );
      const finalSummaryLine =
        info.find((line) => line.includes('[qqbot-marathon] 统计摘要')) ?? '';
      expect(finalSummaryLine).toContain(`门控=0 | 门控前退出=6(${testCase.expectedReason}:6)`);

      const eventsPath = path.join(path.dirname(result.summaryPath!), MARATHON_EVENTS_FILENAME);
      const eventsText = readFileSync(eventsPath, 'utf8');
      const eventLines = parseEventLines(eventsText);
      const terminalEvent = eventLines[eventLines.length - 1]!;
      expect(terminalEvent['gateDecisions']).toBe(0);
      expect(terminalEvent['preGateExits']).toMatchObject({
        total: 6,
        reasons: { [testCase.expectedReason]: 6 },
      });

      if (testCase.expectedGroupState !== undefined) {
        const verifyStore = await SqliteStore.open({ path: dbPath });
        try {
          const storedState = await verifyStore.getGroupState({
            platform: 'qqbot',
            groupId: TEST_GROUP_ALPHA,
          });
          expect(storedState?.adminMuted).toBe(testCase.expectedGroupState.adminMuted);
          expect(storedState?.sendabilityStatus).toBe(
            testCase.expectedGroupState.sendabilityStatus,
          );
        } finally {
          await verifyStore.close();
        }
      }

      assertNoSensitiveCanaries(readFileSync(result.summaryPath!, 'utf8'));
      assertNoSensitiveCanaries(eventsText);
      assertNoSensitiveCanaries([...info, ...errors].join('\n'));
    }
  });

  it('whitelists unknown pre_gate_exit reasons without canary leaks, isolates colliding groups under ambiguousAttribution, and avoids false ambiguity on unobserved group_not_allowed', async () => {
    const rootCollide = createTempRootDir('b41-106-5-6-collide');
    writeMarathonWorkspace(rootCollide);
    writeGentlePersona(rootCollide);
    const clockCollide = new ManualClock(1_765_000_000_000);
    const infoCollide: string[] = [];
    const errorsCollide: string[] = [];
    const fakeCollide = createFakeShadowRuntime({
      report: (_callIndex, state) => {
        const fixture = createShadowReportFixture();
        fixture['status'] = state.stopped ? 'stopped' : 'active';
        return fixture;
      },
    });
    let capturedSessionLog:
      ((entry: import('../src/core/session.js').SessionLogEntry) => void) | undefined;
    const runCollide = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir: rootCollide,
      clock: clockCollide,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: (runtimeOptions) => {
        capturedSessionLog = runtimeOptions.onSessionLog;
        return Promise.resolve(fakeCollide.runtime);
      },
      info: (line) => infoCollide.push(line),
      errorOut: (line) => errorsCollide.push(line),
    });
    await flushMicrotasksUntil(() => capturedSessionLog !== undefined, 'collide runtime created');
    for (const gid of [COLLIDING_GROUP_ONE, COLLIDING_GROUP_TWO]) {
      fakeCollide.emitAdapterEvent({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: gid,
          messageId: `M_${gid}`,
          sender: { userId: TEST_USER_ALPHA, nickname: TEST_NICKNAME_ALPHA },
          timestamp: clockCollide.now(),
          segments: [{ type: 'text', text: TEST_CHAT_TEXT_CANARY }],
          isSelf: false,
        },
      });
    }
    const sharedRedacted = redactGroupIdForLog('qqbot', COLLIDING_GROUP_ONE, false);
    capturedSessionLog!({
      timestamp: clockCollide.now(),
      platform: 'qqbot',
      groupId: sharedRedacted,
      kind: 'pre_gate_exit',
      state: 'idle',
      detail: TEST_RAW_ERROR_CANARY,
      data: { reason: 'admin_muted' },
    });
    capturedSessionLog!({
      timestamp: clockCollide.now(),
      platform: 'qqbot',
      groupId: sharedRedacted,
      kind: 'pre_gate_exit',
      state: 'idle',
      detail: TEST_RAW_ERROR_CANARY,
      data: { reason: TEST_RAW_ERROR_CANARY },
    });
    await clockCollide.advanceBy(20_000);
    const collideResult = await runCollide;
    const collideSummary = collideResult.summary!;
    expect(collideResult.exitCode).toBe(0);
    expect(collideSummary.groups.totalGateDecisions).toBe(0);
    expect(collideSummary.groups.preGateExits.total).toBe(2);
    expect(collideSummary.groups.preGateExits.reasons.admin_muted).toBe(1);
    expect(collideSummary.groups.preGateExits.reasons.unknown).toBe(1);
    expect(Object.keys(collideSummary.groups.preGateExits.reasons).sort()).toEqual(
      expectedPreGateReasonKeys,
    );
    expect(collideSummary.groups.ambiguousAttribution.hasAmbiguity).toBe(true);
    expect(collideSummary.groups.ambiguousAttribution.preGateExits.total).toBe(2);
    expect(collideSummary.groups.ambiguousAttribution.preGateExits.reasons.admin_muted).toBe(1);
    expect(collideSummary.groups.ambiguousAttribution.preGateExits.reasons.unknown).toBe(1);
    expect(collideSummary.groups.perGroup['group-1']!.preGateExits.total).toBe(0);
    expect(collideSummary.groups.perGroup['group-2']!.preGateExits.total).toBe(0);
    const collideEventsPath = path.join(
      path.dirname(collideResult.summaryPath!),
      MARATHON_EVENTS_FILENAME,
    );
    assertNoSensitiveCanaries(readFileSync(collideResult.summaryPath!, 'utf8'));
    assertNoSensitiveCanaries(readFileSync(collideEventsPath, 'utf8'));
    assertNoSensitiveCanaries([...infoCollide, ...errorsCollide].join('\n'));

    const rootUnobs = createTempRootDir('b41-106-5-6-unobs');
    writeMarathonWorkspace(rootUnobs);
    writeGentlePersona(rootUnobs);
    const clockUnobs = new ManualClock(1_765_000_000_000);
    const fakeUnobs = createFakeShadowRuntime({
      report: (_callIndex, state) => {
        const fixture = createShadowReportFixture();
        fixture['status'] = state.stopped ? 'stopped' : 'active';
        return fixture;
      },
    });
    let capturedUnobsLog:
      ((entry: import('../src/core/session.js').SessionLogEntry) => void) | undefined;
    const runUnobs = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir: rootUnobs,
      clock: clockUnobs,
      durationMs: 20_000,
      heartbeatIntervalMs: 10_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: (runtimeOptions) => {
        capturedUnobsLog = runtimeOptions.onSessionLog;
        return Promise.resolve(fakeUnobs.runtime);
      },
      info: () => undefined,
      errorOut: () => undefined,
    });
    await flushMicrotasksUntil(() => capturedUnobsLog !== undefined, 'unobs runtime created');
    capturedUnobsLog!({
      timestamp: clockUnobs.now(),
      platform: 'qqbot',
      groupId: redactGroupIdForLog('qqbot', 'UNOBSERVED_DISALLOWED_GROUP_999', false),
      kind: 'pre_gate_exit',
      state: 'idle',
      detail: 'pre_gate_exit (group_not_allowed)',
      data: { reason: 'group_not_allowed' },
    });
    await clockUnobs.advanceBy(20_000);
    const unobsResult = await runUnobs;
    expect(unobsResult.exitCode).toBe(0);
    expect(unobsResult.summary!.groups.preGateExits.total).toBe(1);
    expect(unobsResult.summary!.groups.preGateExits.reasons.group_not_allowed).toBe(1);
    expect(unobsResult.summary!.groups.ambiguousAttribution.hasAmbiguity).toBe(false);
    expect(unobsResult.summary!.missingSamples).not.toContain('ambiguous_gate_group_attribution');
  });
});

describe('M8 marathon metrics', () => {
  const expectedM8Metrics = {
    persona: {
      refreshSuccesses: 2,
      refreshVersionChanges: 1,
      refreshFailuresByCategory: {
        file_not_found: 1,
        permission_denied: 1,
        invalid_content: 1,
        other: 1,
      },
    },
    session: {
      resetSuccesses: 1,
      generationAdvances: 1,
    },
    adminCommands: {
      handledByCommand: {
        memory_me: 0,
        forget_me: 0,
        remember_me: 0,
        memory_status: 0,
        forget_group: 0,
        mute: 0,
        unmute: 0,
        usage: 2,
        new_session: 1,
        reload: 1,
        persona: 0,
        activity: 0,
      },
      byResult: {
        handled: 4,
        unauthorized: 1,
        duplicate_message: 1,
        invalid_args: 1,
        not_advanced: 1,
        session_unavailable: 1,
        reset_failed: 1,
      },
      unauthorizedRejections: 1,
      replySkippedByReason: {
        admin_muted: 1,
        platform_unsendable: 2,
      },
    },
    groupStateHydration: {
      hydrationFailed: 2,
      retries: 2,
      recoveries: 1,
    },
    contextIsolation: {
      excludedStaleGenerationMessages: 3,
      excludedStalePersonaMessages: 2,
    },
    memory: {
      summaryRuns: 5,
      skippedByReason: {
        skipped_clearing: 1,
        skipped_interval: 2,
        skipped_threshold: 1,
        skipped_backoff: 1,
        skipped_hourly_cap: 1,
        skipped_budget: 1,
      },
    },
  } as const;

  const m8Canaries = [
    M8_SYNTHETIC_GROUP_CANARY,
    M8_SYNTHETIC_USER_CANARY,
    M8_SYNTHETIC_TEXT_CANARY,
    M8_SYNTHETIC_PATH_CANARY,
    M8_SYNTHETIC_HASH_CANARY,
  ];

  function emitSyntheticM8Events(hooks: CreateRuntimeOptions): void {
    if (hooks.onSessionLog === undefined || hooks.logWriter === undefined) {
      throw new Error('Missing runtime log hooks for M8 synthetic events');
    }
    const timestamp = 1_765_000_000_000;
    hooks.onSessionLog({
      timestamp,
      platform: 'qqbot',
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      kind: 'pre_gate_exit',
      state: 'idle',
      detail: `pre_gate_exit (hydration_failed) ${M8_SYNTHETIC_TEXT_CANARY}`,
      data: { reason: 'hydration_failed', text: M8_SYNTHETIC_TEXT_CANARY },
    });
    hooks.onSessionLog({
      timestamp: timestamp + 1,
      platform: 'qqbot',
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      kind: 'pre_gate_exit',
      state: 'idle',
      detail: 'pre_gate_exit (hydration_failed)',
      data: { reason: 'hydration_failed' },
    });
    hooks.onSessionLog({
      timestamp: timestamp + 2,
      platform: 'qqbot',
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      kind: 'pre_gate_exit',
      state: 'idle',
      detail: 'pre_gate_exit (admin_muted)',
      data: { reason: 'admin_muted' },
    });

    const writeLog = (entry: Record<string, unknown>): void => {
      hooks.logWriter!(JSON.stringify({ timestamp, ...entry }));
    };

    writeLog({
      level: 'debug',
      component: 'persona',
      message: `persona refresh ok ${M8_SYNTHETIC_TEXT_CANARY}`,
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      data: {
        event: 'persona_refresh_succeeded',
        versionChanged: 'changed',
        path: M8_SYNTHETIC_PATH_CANARY,
        version: M8_SYNTHETIC_HASH_CANARY,
        text: M8_SYNTHETIC_TEXT_CANARY,
      },
    });
    writeLog({
      level: 'debug',
      component: 'persona',
      message: 'persona refresh unchanged',
      data: { event: 'persona_refresh_succeeded', versionChanged: 'unchanged' },
    });
    writeLog({
      level: 'warn',
      component: 'persona',
      message: `人格刷新失败（类别：文件不存在） ${M8_SYNTHETIC_TEXT_CANARY}`,
      data: {
        event: 'persona_refresh_failed',
        category: 'file_not_found',
        path: M8_SYNTHETIC_PATH_CANARY,
      },
    });
    writeLog({
      level: 'warn',
      component: 'persona',
      message: '人格刷新失败（类别：无权限）',
      data: { event: 'persona_refresh_failed', category: 'permission_denied' },
    });
    writeLog({
      level: 'warn',
      component: 'persona',
      message: '人格刷新失败（类别：解析或校验失败）',
      data: {
        event: 'persona_refresh_failed',
        category: 'invalid_content',
        version: M8_SYNTHETIC_HASH_CANARY,
      },
    });
    writeLog({
      level: 'warn',
      component: 'persona',
      message: '人格刷新失败（类别：其他）',
      data: { event: 'persona_refresh_failed', category: 'other' },
    });
    // Legacy Chinese-only failure without structured event must not be counted.
    writeLog({
      level: 'warn',
      component: 'persona',
      message: '人格刷新失败（类别：文件不存在）',
      data: { category: 'file_not_found' },
    });

    writeLog({
      level: 'debug',
      component: 'session',
      message: 'session reset succeeded',
      data: { event: 'session_reset', result: 'success', generationAdvanced: 'yes' },
    });
    writeLog({
      level: 'debug',
      component: 'session',
      message: 'session reset not advanced',
      data: { event: 'session_reset', result: 'not_advanced', generationAdvanced: 'no' },
    });
    writeLog({
      level: 'debug',
      component: 'session',
      message: 'session reset failed',
      data: { event: 'session_reset', result: 'failed', generationAdvanced: 'no' },
    });

    writeLog({
      level: 'debug',
      component: 'session',
      message: 'hydration retry failed',
      data: { event: 'group_state_hydration_retry', result: 'failed' },
    });
    writeLog({
      level: 'debug',
      component: 'session',
      message: 'hydration retry recovered',
      data: { event: 'group_state_hydration_retry', result: 'recovered' },
    });

    const writeAdminResult = (command: string, result: string): void => {
      writeLog({
        level: 'debug',
        component: 'admin',
        message: `admin command result ${M8_SYNTHETIC_TEXT_CANARY}`,
        groupId: M8_SYNTHETIC_GROUP_CANARY,
        data: {
          event: 'admin_command_result',
          command,
          result,
          userId: M8_SYNTHETIC_USER_CANARY,
          text: M8_SYNTHETIC_TEXT_CANARY,
        },
      });
    };
    writeAdminResult('usage', 'handled');
    writeAdminResult('usage', 'handled');
    writeAdminResult('new_session', 'handled');
    writeAdminResult('reload', 'handled');
    writeAdminResult('usage', 'unauthorized');
    writeAdminResult('new_session', 'duplicate_message');
    writeAdminResult('activity', 'invalid_args');
    writeAdminResult('new_session', 'not_advanced');
    writeAdminResult('mute', 'session_unavailable');
    writeAdminResult('new_session', 'reset_failed');
    writeLog({
      level: 'debug',
      component: 'admin',
      message: `拒绝未授权指令 usage ${M8_SYNTHETIC_TEXT_CANARY}`,
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      data: {
        command: 'usage',
        platform: 'qqbot',
        userId: M8_SYNTHETIC_USER_CANARY,
        text: M8_SYNTHETIC_TEXT_CANARY,
      },
    });

    writeLog({
      level: 'debug',
      component: 'admin',
      message: '群当前不可发送，跳过管理员回复',
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      data: {
        event: 'admin_reply_skipped',
        command: 'new_session',
        reason: 'admin_muted',
        userId: M8_SYNTHETIC_USER_CANARY,
      },
    });
    writeLog({
      level: 'debug',
      component: 'admin',
      message: '群当前不可发送，跳过管理员回复',
      data: { event: 'admin_reply_skipped', command: 'usage', reason: 'platform_unsendable' },
    });
    writeLog({
      level: 'debug',
      component: 'admin',
      message: '群当前不可发送，跳过管理员回复',
      data: { event: 'admin_reply_skipped', command: 'reload', reason: 'platform_unsendable' },
    });
    // Legacy Chinese-only skip without structured event must not be counted.
    writeLog({
      level: 'debug',
      component: 'admin',
      message: '群当前不可发送，跳过管理员回复',
      data: { command: 'new_session', status: 'skipped', reason: 'admin_muted' },
    });

    writeLog({
      level: 'debug',
      component: 'context',
      message: `reply context isolation ${M8_SYNTHETIC_TEXT_CANARY}`,
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      data: {
        event: 'reply_context_isolation',
        excludedStaleGenerationMessages: 2,
        excludedStalePersonaMessages: 1,
        text: M8_SYNTHETIC_TEXT_CANARY,
        nested: { version: M8_SYNTHETIC_HASH_CANARY },
      },
    });
    writeLog({
      level: 'debug',
      component: 'context',
      message: 'reply context isolation',
      data: {
        event: 'reply_context_isolation',
        excludedStaleGenerationMessages: 1,
        excludedStalePersonaMessages: 1,
      },
    });

    writeLog({
      level: 'info',
      component: 'memory',
      message: `记忆任务完成：消息 3 条，备注 1 条（拒绝 0 条），token 120，耗时 50ms ${M8_SYNTHETIC_TEXT_CANARY}`,
      groupId: M8_SYNTHETIC_GROUP_CANARY,
      data: { event: 'job_completed', text: M8_SYNTHETIC_TEXT_CANARY },
    });
    writeLog({
      level: 'info',
      component: 'memory',
      message: '记忆任务完成：消息 2 条，备注 0 条（拒绝 0 条），token 80，耗时 40ms',
      data: { event: 'job_completed' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务：本批没有可放入的内容，仅推进覆盖位置',
      data: { event: 'batch_empty' },
    });
    writeLog({
      level: 'warn',
      component: 'memory',
      message: '记忆任务失败 (kind=model_error, 连续失败 1 次, 退避 300000ms)',
      data: { event: 'job_failed' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务被中止，模型结果已丢弃',
      data: { event: 'job_aborted' },
    });
    writeLog({
      level: 'warn',
      component: 'memory',
      message: '记忆任务失败：模型请求失败 (category=timeout)',
      data: { event: 'model_error' },
    });
    writeLog({
      level: 'warn',
      component: 'memory',
      message: '记忆任务放弃本批：连续失败 2 次，最后原因 parse_failed',
      data: { event: 'batch_skipped' },
    });
    // Legacy Chinese-only lines without data.event must not be counted.
    writeLog({
      level: 'info',
      component: 'memory',
      message: '记忆任务完成：消息 2 条，备注 0 条（拒绝 0 条），token 80，耗时 40ms',
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务跳过：该群记忆正在清空或刚被清空',
    });

    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务跳过：该群记忆正在清空或刚被清空',
      data: { event: 'skipped_clearing' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务跳过：距上次任务不足最小间隔',
      data: { event: 'skipped_interval' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务跳过：距上次任务不足最小间隔',
      data: { event: 'skipped_interval' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务跳过：新增消息数 2 未达阈值',
      data: { event: 'skipped_threshold' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: '记忆任务跳过：该群仍在失败退避中',
      data: { event: 'skipped_backoff' },
    });
    writeLog({
      level: 'warn',
      component: 'memory',
      message: '记忆任务跳过重试：本小时 token 上限不足 (已用 100, 上限 100)',
      data: { event: 'skipped_hourly_cap' },
    });
    writeLog({
      level: 'warn',
      component: 'memory',
      message: '记忆任务跳过：全局每日 token 预算已耗尽',
      data: { event: 'skipped_budget' },
    });
    writeLog({
      level: 'debug',
      component: 'memory',
      message: `记忆任务跳过：未知原因 ${M8_SYNTHETIC_TEXT_CANARY}`,
      data: { event: 'unknown_memory_event', text: M8_SYNTHETIC_TEXT_CANARY },
    });
    writeLog({
      level: 'debug',
      component: 'runtime',
      message: `ignored ${M8_SYNTHETIC_PATH_CANARY} ${M8_SYNTHETIC_TEXT_CANARY} ${M8_SYNTHETIC_HASH_CANARY}`,
      data: {
        path: M8_SYNTHETIC_PATH_CANARY,
        text: M8_SYNTHETIC_TEXT_CANARY,
        version: M8_SYNTHETIC_HASH_CANARY,
      },
    });
  }

  function assertNoM8Canaries(text: string): void {
    assertNoSensitiveCanaries(text);
    for (const canary of m8Canaries) {
      expect(text).not.toContain(canary);
    }
  }

  it('emits M8 counters in heartbeat and terminal default-mode summaries without leaking synthetic identifiers', async () => {
    const rootDir = createTempRootDir('m8-default-metrics');
    const paths = writeMarathonWorkspace(rootDir);
    const fakeRuntime = createFakeShadowRuntime({
      report: () => createDisabledShadowReportFixture(),
    });
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let capturedHooks: CreateRuntimeOptions | undefined;
    let ready = false;

    const runPromise = runQqbotMarathon({
      rootDir,
      clock,
      durationMs: 40_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: (runtimeOptions) => {
        capturedHooks = runtimeOptions;
        return Promise.resolve(fakeRuntime.runtime);
      },
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        ready = true;
      },
    });

    await flushMicrotasksUntil(() => ready, 'm8 default ready');
    expect(capturedHooks).toBeDefined();
    emitSyntheticM8Events(capturedHooks!);
    await clock.advanceBy(20_000);
    await flushMicrotasksUntil(() => existsSync(paths.summaryPath), 'm8 default heartbeat summary');
    const heartbeatSummary = JSON.parse(readFileSync(paths.summaryPath, 'utf8')) as {
      readonly m8: unknown;
    };
    expect(heartbeatSummary.m8).toEqual(expectedM8Metrics);
    const heartbeatLine = info.find((line) => line.includes('[qqbot-marathon][心跳]')) ?? '';
    expect(heartbeatLine).toContain('M8[');
    expect(heartbeatLine).toContain('personaChanged=1');
    expect(heartbeatLine).toContain('resets=1');
    expect(heartbeatLine).toContain('hydrationFailed=2');
    expect(heartbeatLine).toContain('hydrationRetries=2');
    expect(heartbeatLine).toContain('hydrationRecoveries=1');
    expect(heartbeatLine).toContain('contextExcludedGen=3');
    expect(heartbeatLine).toContain('contextExcludedPersona=2');
    expect(heartbeatLine).toContain('memoryJobs=5');

    await clock.advanceBy(20_000);
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.summary?.m8).toEqual(expectedM8Metrics);
    const finalSummaryLine = info.find((line) => line.includes('[qqbot-marathon] 统计摘要')) ?? '';
    expect(finalSummaryLine).toContain('M8[');
    expect(finalSummaryLine).toContain('hydrationFailed=2');
    expect(finalSummaryLine).toContain('contextExcludedGen=3');
    expect(finalSummaryLine).toContain('memoryJobs=5');
    const finalSummaryText = readFileSync(result.summaryPath!, 'utf8');
    assertNoM8Canaries(finalSummaryText);
    assertNoM8Canaries([...info, ...errors].join('\n'));
  });

  it('emits the same M8 counters in gentle-mode heartbeat and terminal events.jsonl entries', async () => {
    const rootDir = createTempRootDir('m8-gentle-metrics');
    const paths = writeMarathonWorkspace(rootDir);
    writeGentlePersona(rootDir);
    const fakeRuntime = createFakeShadowRuntime({
      report: (_callIndex, state) => {
        const fixture = createShadowReportFixture();
        fixture['status'] = state.stopped ? 'stopped' : 'active';
        return fixture;
      },
    });
    const clock = new ManualClock(1_765_000_000_000);
    const info: string[] = [];
    const errors: string[] = [];
    let capturedHooks: CreateRuntimeOptions | undefined;
    let ready = false;

    const runPromise = runQqbotMarathon({
      argv: ['--m7-gentle'],
      rootDir,
      clock,
      durationMs: 40_000,
      heartbeatIntervalMs: 20_000,
      registerSignals: false,
      env: { [MARATHON_LLM_KEY_ENV]: TEST_LLM_KEY },
      runtimeFactory: (runtimeOptions) => {
        capturedHooks = runtimeOptions;
        return Promise.resolve(fakeRuntime.runtime);
      },
      info: (line) => info.push(line),
      errorOut: (line) => errors.push(line),
      onGatewayReady: () => {
        ready = true;
      },
    });

    await flushMicrotasksUntil(() => ready, 'm8 gentle ready');
    expect(capturedHooks).toBeDefined();
    emitSyntheticM8Events(capturedHooks!);
    await clock.advanceBy(20_000);
    const findRunDir = (): string | null => {
      const entries = readdirSync(paths.runsDir);
      return entries.length === 1 ? path.join(paths.runsDir, entries[0]!) : null;
    };
    await flushMicrotasksUntil(() => {
      const runDir = findRunDir();
      if (runDir === null) {
        return false;
      }
      const eventsPath = path.join(runDir, MARATHON_EVENTS_FILENAME);
      if (!existsSync(eventsPath)) {
        return false;
      }
      try {
        return readFileSync(eventsPath, 'utf8').trim().split('\n').length >= 1;
      } catch {
        return false;
      }
    }, 'm8 gentle heartbeat event');

    await clock.advanceBy(20_000);
    const result = await runPromise;
    expect(result.exitCode).toBe(0);
    expect(result.summary?.m8).toEqual(expectedM8Metrics);
    const runDir = findRunDir();
    expect(runDir).not.toBeNull();
    const eventsPath = path.join(runDir!, MARATHON_EVENTS_FILENAME);
    const eventLines = readFileSync(eventsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(eventLines).toHaveLength(2);
    expect(eventLines[0]?.['event']).toBe('heartbeat');
    expect(eventLines[1]?.['event']).toBe('terminal');
    const expectedTopLevelKeys = [
      'schemaVersion',
      'event',
      'mode',
      'status',
      'elapsedMs',
      'targetDurationMs',
      'allowSend',
      'sendMode',
      'activeGroupsCount',
      'observedGroupsCount',
      'inboundMessages',
      'gateDecisions',
      'preGateExits',
      'plannedSegmentsCount',
      'sentCount',
      'blockedReadOnlyCount',
      'rejectedCount',
      'skippedCount',
      'unknownCount',
      'llmCalledTurns',
      'settledTokens',
      'reportedTotalTokens',
      'reconnectCount',
      'runtimeErrorCount',
      'shadow',
      'exit',
      'm8',
    ].sort();
    for (const line of eventLines) {
      expect(Object.keys(line).sort()).toEqual(expectedTopLevelKeys);
      expect(line['m8']).toEqual(expectedM8Metrics);
      expect(Object.keys(line['m8'] as Record<string, unknown>).sort()).toEqual([
        'adminCommands',
        'contextIsolation',
        'groupStateHydration',
        'memory',
        'persona',
        'session',
      ]);
      expect(
        Object.keys(
          (
            line['m8'] as {
              readonly persona: { readonly refreshFailuresByCategory: object };
            }
          ).persona.refreshFailuresByCategory,
        ).sort(),
      ).toEqual(['file_not_found', 'invalid_content', 'other', 'permission_denied']);
      expect(
        Object.keys(
          (
            line['m8'] as {
              readonly adminCommands: {
                readonly handledByCommand: object;
                readonly byResult: object;
              };
            }
          ).adminCommands.handledByCommand,
        ).sort(),
      ).toEqual([
        'activity',
        'forget_group',
        'forget_me',
        'memory_me',
        'memory_status',
        'mute',
        'new_session',
        'persona',
        'reload',
        'remember_me',
        'unmute',
        'usage',
      ]);
      expect(
        Object.keys(
          (
            line['m8'] as {
              readonly adminCommands: { readonly byResult: object };
            }
          ).adminCommands.byResult,
        ).sort(),
      ).toEqual([
        'duplicate_message',
        'handled',
        'invalid_args',
        'not_advanced',
        'reset_failed',
        'session_unavailable',
        'unauthorized',
      ]);
      expect(
        Object.keys(
          (line['m8'] as { readonly memory: { readonly skippedByReason: object } }).memory
            .skippedByReason,
        ).sort(),
      ).toEqual([
        'skipped_backoff',
        'skipped_budget',
        'skipped_clearing',
        'skipped_hourly_cap',
        'skipped_interval',
        'skipped_threshold',
      ]);
      expect(
        Object.keys((line['m8'] as { readonly contextIsolation: object }).contextIsolation).sort(),
      ).toEqual(['excludedStaleGenerationMessages', 'excludedStalePersonaMessages']);
      expect(Object.keys((line['m8'] as { readonly session: object }).session).sort()).toEqual([
        'generationAdvances',
        'resetSuccesses',
      ]);
      expect(
        Object.keys(
          (line['m8'] as { readonly groupStateHydration: object }).groupStateHydration,
        ).sort(),
      ).toEqual(['hydrationFailed', 'recoveries', 'retries']);
    }
    const eventsText = readFileSync(eventsPath, 'utf8');
    const summaryText = readFileSync(result.summaryPath!, 'utf8');
    assertNoM8Canaries(eventsText);
    assertNoM8Canaries(summaryText);
    assertNoM8Canaries([...info, ...errors].join('\n'));
  });

  it('rebuilds the M8 whitelist in summary JSON and events.jsonl, dropping unknown keys', async () => {
    const rootDir = createTempRootDir('m8-whitelist');
    const paths = writeMarathonWorkspace(rootDir);
    const cleanM8 = JSON.parse(JSON.stringify(expectedM8Metrics)) as typeof expectedM8Metrics;
    const pollutedM8 = {
      ...cleanM8,
      persona: {
        ...cleanM8.persona,
        refreshFailuresByCategory: {
          ...cleanM8.persona.refreshFailuresByCategory,
          extra_category: 9,
        },
        extra_persona: 'M8_UNKNOWN_PERSONA_CANARY',
      },
      session: {
        ...cleanM8.session,
        extra_session: { nested: 'M8_UNKNOWN_SESSION_CANARY' },
      },
      adminCommands: {
        ...cleanM8.adminCommands,
        handledByCommand: { ...cleanM8.adminCommands.handledByCommand, extra_command: 4 },
        byResult: { ...cleanM8.adminCommands.byResult, extra_result: 5 },
        extra_admin: 'M8_UNKNOWN_ADMIN_CANARY',
      },
      groupStateHydration: {
        ...cleanM8.groupStateHydration,
        extra_hydration: 'M8_UNKNOWN_HYDRATION_CANARY',
      },
      contextIsolation: {
        ...cleanM8.contextIsolation,
        extra_context: { nested: [1, 2, 3] },
      },
      memory: {
        ...cleanM8.memory,
        skippedByReason: { ...cleanM8.memory.skippedByReason, skipped_extra: 6 },
        extra_memory: 'M8_UNKNOWN_MEMORY_CANARY',
      },
      unknown_top_level: 'M8_UNKNOWN_TOP_CANARY',
      unknown_nested: { inner: { value: 'M8_UNKNOWN_NESTED_CANARY' } },
    };
    const summary = {
      mode: 'qqbot-marathon-readonly',
      status: 'completed',
      configSummary: { allowSend: false, sendMode: 'free' },
      timing: { actualDurationMs: 0, targetDurationMs: 0 },
      exit: { reason: 'duration_completed', code: 0, errorCategory: null },
      groups: {
        activeGroupsCount: 0,
        observedGroupsCount: 0,
        totalInboundMessages: 0,
        totalGateDecisions: 0,
        preGateExits: { total: 0, reasons: {} },
      },
      send: {
        plannedSegmentsCount: 0,
        actualSentCount: 0,
        blockedReadOnlyCount: 0,
        rejectedCount: 0,
        skippedCount: 0,
        unknownCount: 0,
      },
      modelAndBudget: { llmCalledTurns: 0, responderSettledTokens: 0, reportedTotalTokens: 0 },
      reconnectsAndErrors: { gatewayReconnectCount: 0, runtimeErrorCount: 0 },
      shadowComparison: {
        configuredEnabled: false,
        reportAvailable: false,
        status: 'disabled',
        unavailableReason: null,
        modelCalls: 0,
        modelTokens: 0,
        groups: { observed: 0, tracked: 0 },
        candidateDecisions: { reply: 0, silence: 0, undecided: 0, pending: 0 },
        events: { coalescedNonTriggerMessages: 0, preSendReevaluations: 0, preSendSkips: 0 },
      },
      m8: pollutedM8,
    } as unknown as MarathonSummaryReport;
    await writeSummaryAtomic(paths, summary);
    const eventsPath = path.join(rootDir, MARATHON_EVENTS_FILENAME);
    await appendRunEventSafely(eventsPath, 'terminal', summary, () => undefined);
    const summaryText = readFileSync(paths.summaryPath, 'utf8');
    const eventsText = readFileSync(eventsPath, 'utf8');
    const summaryJson = JSON.parse(summaryText) as Record<string, unknown>;
    const eventJson = JSON.parse(eventsText.trim()) as Record<string, unknown>;
    expect(summaryJson['m8']).toEqual(expectedM8Metrics);
    expect(eventJson['m8']).toEqual(expectedM8Metrics);
    for (const text of [summaryText, eventsText]) {
      for (const marker of [
        'unknown_top_level',
        'M8_UNKNOWN_TOP_CANARY',
        'unknown_nested',
        'M8_UNKNOWN_NESTED_CANARY',
        'extra_persona',
        'extra_session',
        'extra_admin',
        'extra_hydration',
        'extra_context',
        'extra_memory',
        'extra_category',
        'extra_command',
        'extra_result',
        'skipped_extra',
        'M8_UNKNOWN_PERSONA_CANARY',
        'M8_UNKNOWN_SESSION_CANARY',
        'M8_UNKNOWN_ADMIN_CANARY',
        'M8_UNKNOWN_HYDRATION_CANARY',
        'M8_UNKNOWN_MEMORY_CANARY',
      ]) {
        expect(text).not.toContain(marker);
      }
    }
  });
});
