import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  QQBOT_OP_DISPATCH,
  QQBOT_OP_HEARTBEAT,
  QQBOT_OP_HEARTBEAT_ACK,
  QQBOT_OP_HELLO,
  QQBOT_OP_IDENTIFY,
  QqbotAdapter,
  QqbotFatalSecurityError,
  QqbotHttpClient,
  QqbotMsgIdxMap,
  buildQqbotGroupFilesPath,
  buildQqbotGroupMessagesPath,
  isAllowedQqbotHttpCall,
  normalizeQqbotGroupMessageEvent,
  type QqbotFetchFn,
  type QqbotWebSocketFactory,
  type QqbotWebSocketLike,
} from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { formatFullDoctorReport, runDoctor } from '../src/cli/doctor.js';
import { runBotCommand } from '../src/cli/run.js';
import { runSimLlm } from '../src/cli/sim.js';
import {
  APP_SLUG,
  ConfigValidationError,
  ENV_PREFIX,
  createAppConfigWithDefaults,
  loadConfig,
} from '../src/config/index.js';
import type { AdapterEvent } from '../src/core/adapter.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

interface RecordedHttpCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

interface FakeQqbotHarness {
  readonly httpCalls: RecordedHttpCall[];
  readonly messagePosts: RecordedHttpCall[];
  readonly filePosts: RecordedHttpCall[];
  readonly fetchFn: QqbotFetchFn;
  readonly webSocketFactory: QqbotWebSocketFactory;
  readonly setNextMessageResponse: (
    handler: (
      reqBody: Record<string, unknown>,
      call: RecordedHttpCall,
    ) => { readonly status: number; readonly body: unknown },
  ) => void;
  readonly pushDispatch: (
    eventType: string,
    payload: Record<string, unknown>,
    options?: { readonly id?: string; readonly seq?: number },
  ) => void;
}

const activeCleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const cleanupFn = activeCleanups.pop();
    if (cleanupFn !== undefined) {
      await cleanupFn();
    }
  }
});

function createTempDir(prefix = 'qqbot-all-groups'): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-${prefix}-`)));
  activeCleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function createFakeQqbotHarness(options?: {
  readonly botOpenId?: string;
  readonly readyUsername?: string;
}): FakeQqbotHarness {
  const httpCalls: RecordedHttpCall[] = [];
  const messagePosts: RecordedHttpCall[] = [];
  const filePosts: RecordedHttpCall[] = [];
  let tokenSeq = 0;
  let dispatchSeq = 1;
  let outMsgSeq = 0;
  let nextMessageHandler:
    | ((
        reqBody: Record<string, unknown>,
        call: RecordedHttpCall,
      ) => { readonly status: number; readonly body: unknown })
    | null = null;

  const openListeners: Array<() => void> = [];
  const messageListeners: Array<(event: { data: unknown }) => void> = [];
  const closeListeners: Array<
    (event: { code: number; reason: string; wasClean: boolean }) => void
  > = [];
  let wsReadyState = 0;

  const emitWsMessage = (payload: Record<string, unknown>): void => {
    const serialized = JSON.stringify(payload);
    for (const listener of [...messageListeners]) {
      listener({ data: serialized });
    }
  };

  const webSocketFactory: QqbotWebSocketFactory = () => {
    wsReadyState = 0;
    const fakeWs: QqbotWebSocketLike = {
      binaryType: 'arraybuffer',
      get readyState(): number {
        return wsReadyState;
      },
      addEventListener(type: string, listener: unknown): void {
        if (type === 'open') {
          openListeners.push(listener as () => void);
        } else if (type === 'message') {
          messageListeners.push(listener as (event: { data: unknown }) => void);
        } else if (type === 'close') {
          closeListeners.push(
            listener as (event: { code: number; reason: string; wasClean: boolean }) => void,
          );
        }
      },
      send(rawText: string): void {
        const parsed = JSON.parse(rawText) as { op: number };
        if (parsed.op === QQBOT_OP_IDENTIFY) {
          queueMicrotask(() => {
            emitWsMessage({
              op: QQBOT_OP_DISPATCH,
              s: 1,
              t: 'READY',
              d: {
                version: 1,
                session_id: 'fake-all-groups-session',
                user: {
                  id: options?.botOpenId ?? 'FAKE_BOT_ALL_1',
                  username: options?.readyUsername ?? 'FakeAllBot',
                  bot: true,
                },
                shard: [0, 1],
              },
            });
          });
        } else if (parsed.op === QQBOT_OP_HEARTBEAT) {
          queueMicrotask(() => {
            emitWsMessage({ op: QQBOT_OP_HEARTBEAT_ACK });
          });
        }
      },
      close(code = 1000, reason = ''): void {
        wsReadyState = 3;
        for (const listener of [...closeListeners]) {
          listener({ code, reason, wasClean: true });
        }
      },
    };

    queueMicrotask(() => {
      wsReadyState = 1;
      for (const listener of [...openListeners]) {
        listener();
      }
      emitWsMessage({
        op: QQBOT_OP_HELLO,
        d: { heartbeat_interval: 60_000 },
      });
    });

    return fakeWs;
  };

  const fetchFn: QqbotFetchFn = (input, init) => {
    const rawInputUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsedUrl = new URL(rawInputUrl);
    const pathname = parsedUrl.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    let parsedBody: Record<string, unknown> | null = null;
    if (rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        parsedBody = null;
      }
    }
    const call: RecordedHttpCall = { method, path: pathname, body: parsedBody };
    httpCalls.push(call);

    if (method === 'POST' && pathname === '/app/getAppAccessToken') {
      tokenSeq += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            access_token: `FAKE_TOKEN_${tokenSeq}`,
            expires_in: 7200,
          }),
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
      filePosts.push(call);
      return Promise.resolve(
        new Response(JSON.stringify({ file_info: 'FAKE_FILE_INFO', ttl: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }

    if (method === 'POST' && /^\/v2\/groups\/[^/]+\/messages$/.test(pathname)) {
      messagePosts.push(call);
      if (nextMessageHandler !== null) {
        const result = nextMessageHandler(parsedBody ?? {}, call);
        return Promise.resolve(
          new Response(JSON.stringify(result.body), {
            status: result.status,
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
      new Response(JSON.stringify({ message: 'unexpected route' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  };

  return {
    httpCalls,
    messagePosts,
    filePosts,
    fetchFn,
    webSocketFactory,
    setNextMessageResponse(handler) {
      nextMessageHandler = handler;
    },
    pushDispatch(eventType, payload, dispatchOptions) {
      dispatchSeq = dispatchOptions?.seq ?? dispatchSeq + 1;
      emitWsMessage({
        op: QQBOT_OP_DISPATCH,
        s: dispatchSeq,
        ...(dispatchOptions?.id !== undefined ? { id: dispatchOptions.id } : {}),
        t: eventType,
        d: payload,
      });
    },
  };
}

function buildMinimalProviderYaml(): string {
  return `llm:
  providers:
    - name: fake-main
      kind: openai
      baseUrl: http://127.0.0.1:9999/v1
      apiKey: sk-fake-never-used-0001
  slots:
    chat:
      provider: fake-main
      model: fake-chat
    vision:
      provider: fake-main
      model: fake-vision
`;
}

describe('qqbot.allowAllGroups opt-in behavior, safety guards, and regression coverage', () => {
  it('defaults allowAllGroups=false, rejects conflict with non-empty groups.allowlist, and keeps empty allowlist default-deny', () => {
    const tempDir = createTempDir('cfg');

    const minPath = path.join(tempDir, 'minimal.yaml');
    writeFileSync(minPath, buildMinimalProviderYaml(), 'utf8');
    const minimalLoaded = loadConfig({ configPath: minPath, env: {} });
    expect(minimalLoaded.config.qqbot.allowAllGroups).toBe(false);
    expect(minimalLoaded.config.qqbot.allowSend).toBe(false);
    expect(minimalLoaded.config.groups.allowlist).toEqual([]);

    const conflictPath = path.join(tempDir, 'conflict.yaml');
    writeFileSync(
      conflictPath,
      `${buildMinimalProviderYaml()}
adapter: qqbot
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: true
  appId: "102000001"
  secretEnv: QQBOT_TEST_SEC
  allowAllGroups: true
`,
      'utf8',
    );
    expect(() =>
      loadConfig({ configPath: conflictPath, env: { QQBOT_TEST_SEC: 'sec-fake-1' } }),
    ).toThrow(ConfigValidationError);

    const staticAllowlistPath = path.join(tempDir, 'static.yaml');
    writeFileSync(
      staticAllowlistPath,
      `${buildMinimalProviderYaml()}
adapter: qqbot
groups:
  allowlist:
    - "FAKE_GROUP_OPENID_1"
qqbot:
  enabled: true
  appId: "102000001"
  secretEnv: QQBOT_TEST_SEC
`,
      'utf8',
    );
    expect(() =>
      loadConfig({
        configPath: staticAllowlistPath,
        env: {
          QQBOT_TEST_SEC: 'sec-fake-1',
          [`${ENV_PREFIX}QQBOT_ALLOW_ALL_GROUPS`]: 'true',
        },
      }),
    ).toThrow(ConfigValidationError);

    const envClearedAllowlist = loadConfig({
      configPath: staticAllowlistPath,
      env: {
        QQBOT_TEST_SEC: 'sec-fake-1',
        [`${ENV_PREFIX}GROUPS_ALLOWLIST`]: '',
        [`${ENV_PREFIX}QQBOT_ALLOW_ALL_GROUPS`]: 'true',
        [`${ENV_PREFIX}QQBOT_ALLOW_SEND`]: 'true',
      },
    });
    expect(envClearedAllowlist.config.groups.allowlist).toEqual([]);
    expect(envClearedAllowlist.config.qqbot.allowAllGroups).toBe(true);
    expect(envClearedAllowlist.config.qqbot.allowSend).toBe(true);

    const allowSendNoAllGroupsPath = path.join(tempDir, 'allowsend-empty-no-all.yaml');
    writeFileSync(
      allowSendNoAllGroupsPath,
      `${buildMinimalProviderYaml()}
adapter: qqbot
groups:
  allowlist: []
qqbot:
  enabled: true
  appId: "102000001"
  secretEnv: QQBOT_TEST_SEC
  allowSend: true
`,
      'utf8',
    );
    expect(() =>
      loadConfig({ configPath: allowSendNoAllGroupsPath, env: { QQBOT_TEST_SEC: 'sec-fake-1' } }),
    ).toThrow('groups.allowlist');
  });

  it('keeps default-deny and sim behavior strictly unchanged even when qqbot.allowAllGroups=true', async () => {
    const tempDir = createTempDir('sim-isolation');
    const simWithFlagCfg = path.join(tempDir, 'sim-flag.yaml');
    const dataDir = path.join(tempDir, 'data');
    const secretFile = path.join(tempDir, 'qqbot.secret');
    writeFileSync(secretFile, 'FAKE_SECRET_VAL\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretFile, 0o600);
    }

    writeFileSync(
      simWithFlagCfg,
      `${buildMinimalProviderYaml()}
adapter: sim
store:
  dataDir: ${JSON.stringify(dataDir)}
groups:
  allowlist: []
qqbot:
  enabled: true
  appId: "102000001"
  secretFile: ${JSON.stringify(secretFile)}
  allowAllGroups: true
`,
      'utf8',
    );

    const simDoctorReport = await runDoctor({
      configPath: simWithFlagCfg,
      env: {},
      probeTimeoutMs: 500,
    });
    expect(simDoctorReport.groups?.ok).toBe(false);
    expect(simDoctorReport.groups?.error).toContain('groups.allowlist');
    expect(
      simDoctorReport.groups?.warnings.some((item) => item.includes('qqbot.allowAllGroups')),
    ).toBe(true);

    const runErrs: string[] = [];
    const runCode = await runBotCommand({
      configPath: simWithFlagCfg,
      registerSignals: false,
      errorOut: (line) => runErrs.push(line),
    });
    expect(runCode).toBe(1);
    expect(runErrs.join('\n')).toContain('groups.allowlist 为空');

    const simErrs: string[] = [];
    const simCode = await runSimLlm({
      configPath: simWithFlagCfg,
      registerSignals: false,
      errorOut: (line) => simErrs.push(line),
    });
    expect(simCode).toBe(1);
    expect(simErrs.join('\n')).toContain('--group');

    const qqbotDoctorCfg = path.join(tempDir, 'qqbot-all.yaml');
    writeFileSync(
      qqbotDoctorCfg,
      `${buildMinimalProviderYaml()}
adapter: qqbot
store:
  dataDir: ${JSON.stringify(dataDir)}
groups:
  allowlist: []
qqbot:
  enabled: true
  appId: "102000001"
  secretFile: ${JSON.stringify(secretFile)}
  allowAllGroups: true
  allowSend: false
`,
      'utf8',
    );
    const qqbotDoctorReport = await runDoctor({
      configPath: qqbotDoctorCfg,
      env: {},
      probeTimeoutMs: 500,
    });
    expect(qqbotDoctorReport.groups?.ok).toBe(true);
    expect(qqbotDoctorReport.qqbot?.allowAllGroups).toBe(true);
    const formattedDoctor = formatFullDoctorReport(qqbotDoctorReport);
    expect(formattedDoctor).toContain('allowAllGroups=true');
  });

  it('rejects unseen/forged groupId, C2C private messages, and supports multi-group processing + read-only enforcement', async () => {
    const tempDir = createTempDir('readonly-and-forged');
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const llmCalls: LlmChatRequest[] = [];
    const fakeLlm: LlmClient = {
      provider: 'fake-main',
      kind: 'openai',
      model: 'fake-chat',
      chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        llmCalls.push(request);
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-${llmCalls.length}`,
              name: 'send_messages',
              arguments: { messages: [{ text: '收到消息啦' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
          raw: {},
        });
      },
    };

    const roCfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'fake-main',
            kind: 'openai',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKey: 'sk-fake-ro-1',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake-main', model: 'fake-chat' },
          vision: { provider: 'fake-main', model: 'fake-vision' },
        },
      },
      store: { dataDir: path.join(tempDir, 'ro-data') },
      groups: { allowlist: [] },
      behavior: { mentionDebounceMs: 0 },
      humanize: {
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      qqbot: {
        enabled: true,
        appId: 'APP_RO_ALL',
        secretEnv: 'QQBOT_RO_SEC',
        allowSend: false,
        allowAllGroups: true,
        readAllMessages: true,
      },
    });

    const runInfoLogs: string[] = [];
    const abortController = new AbortController();
    let readyCallbackInvoked = false;
    const runtimeExitPromise = runBotCommand({
      config: roCfg,
      llmClient: fakeLlm,
      clock,
      env: { QQBOT_RO_SEC: 'FAKE_SECRET_RO' },
      registerSignals: false,
      signal: abortController.signal,
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_SECRET_RO',
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      info: (line) => {
        runInfoLogs.push(line);
        if (line.includes('已启动运行时')) {
          readyCallbackInvoked = true;
        }
      },
      errorOut: (line) => runInfoLogs.push(line),
    });

    await flushMicrotasksUntil(
      () => readyCallbackInvoked,
      `runBotCommand ready (${runInfoLogs.join(' | ')})`,
    );

    expect(runInfoLogs.join('\n')).toContain('allowAllGroups=true');
    expect(runInfoLogs.join('\n')).toContain('只读');

    harness.pushDispatch('C2C_MESSAGE_CREATE', {
      id: 'C2C_MSG_1',
      group_openid: 'FORGED_C2C_GROUP',
      timestamp: '2026-12-13T10:00:01+08:00',
      content: 'private hello',
      author: { user_openid: 'USER_C2C_1' },
    });
    harness.pushDispatch('INTERACTION_CREATE', {
      id: 'INT_C2C_1',
      chat_type: 2,
      group_openid: 'FORGED_C2C_INT_GROUP',
      timestamp: '2026-12-13T10:00:01+08:00',
    });
    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'BAD_GROUP_TRAVERSAL',
      group_openid: 'FAKE_GROUP/../EVIL',
      timestamp: '2026-12-13T10:00:01+08:00',
      content: 'bad group id',
      author: { member_openid: 'USER_BAD_1', username: 'Bad' },
    });
    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'BAD_NO_AUTHOR',
      group_openid: 'FAKE_NO_AUTHOR_GROUP',
      timestamp: '2026-12-13T10:00:01+08:00',
      content: 'missing author',
    });

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'RO_MSG_A1',
      group_openid: 'FAKE_GROUP_RO_A',
      timestamp: '2026-12-13T10:00:02+08:00',
      content: '<@FAKE_BOT_ALL_1> 群A问候',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_A1', username: 'UserA' },
    });
    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'RO_MSG_B1',
      group_openid: 'FAKE_GROUP_RO_B',
      timestamp: '2026-12-13T10:00:03+08:00',
      content: '<@FAKE_BOT_ALL_1> 群B问候',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_B1', username: 'UserB' },
    });

    await flushMicrotasksUntil(() => llmCalls.length >= 2, 'two groups processed in read-only');
    abortController.abort();
    const exitCode = await runtimeExitPromise;
    expect(exitCode).toBe(0);

    expect(harness.messagePosts).toHaveLength(0);
    expect(harness.filePosts).toHaveLength(0);

    const store = await SqliteStore.open({
      path: path.join(tempDir, 'ro-data', `${APP_SLUG}.db`),
    });
    activeCleanups.push(() => store.close());
    const alphaMsgs = await store.recentMessages('FAKE_GROUP_RO_A', 10, 'qqbot');
    const betaMsgs = await store.recentMessages('FAKE_GROUP_RO_B', 10, 'qqbot');
    const forgedMsgs = await store.recentMessages('FORGED_C2C_GROUP', 10, 'qqbot');
    const badMsgs = await store.recentMessages('FAKE_GROUP/../EVIL', 10, 'qqbot');
    const noAuthorMsgs = await store.recentMessages('FAKE_NO_AUTHOR_GROUP', 10, 'qqbot');
    expect(alphaMsgs).toHaveLength(1);
    expect(betaMsgs).toHaveLength(1);
    expect(forgedMsgs).toHaveLength(0);
    expect(badMsgs).toHaveLength(0);
    expect(noAuthorMsgs).toHaveLength(0);
  });

  it('dynamically admits multiple groups with cross-group isolation, preserves admin & tool scope, and blocks unseen or forged sends at outbound and HTTP layers', async () => {
    const tempDir = createTempDir('multi-group-send');
    const botDir = path.join(tempDir, 'bot-all');
    mkdirSync(path.join(botDir, 'secrets'), { recursive: true });
    const secretPath = path.join(botDir, 'secrets', 'qqbot.secret');
    writeFileSync(secretPath, 'FAKE_SECRET_MULTI\n', { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(secretPath, 0o600);
    }

    writeFileSync(
      path.join(botDir, 'extensions.yaml'),
      `extensions:
  - id: translate
    source: builtin
    enabled: true
    groups:
      - FAKE_GROUP_ALPHA
`,
      'utf8',
    );
    writeFileSync(
      path.join(botDir, 'config.yaml'),
      `${buildMinimalProviderYaml()}
adapter: qqbot
groups:
  allowlist: []
behavior:
  mentionDebounceMs: 0
humanize:
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
admin:
  users:
    - platform: qqbot
      userId: ADMIN_OPENID_1
qqbot:
  enabled: true
  appId: "APP_MULTI_ALL"
  secretFile: ./secrets/qqbot.secret
  allowSend: true
  allowAllGroups: true
  readAllMessages: true
tools:
  enabled: true
memory:
  enabled: true
  summary:
    minNewMessages: 10
    minIntervalMinutes: 1
`,
      'utf8',
    );

    const loaded = loadConfig({ botDir, env: {} });
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const seenToolNamesByGroup = new Map<string, string[]>();
    const seenPromptContextsByGroup = new Map<string, string>();
    let replySeq = 0;

    const fakeLlm: LlmClient = {
      provider: 'fake-main',
      kind: 'openai',
      model: 'fake-chat',
      chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        const userText = request.messages
          .map((entry) => (typeof entry.content === 'string' ? entry.content : ''))
          .join('\n');
        const targetGroup = userText.includes('ALPHA_MARKER')
          ? 'FAKE_GROUP_ALPHA'
          : userText.includes('BETA_MARKER')
            ? 'FAKE_GROUP_BETA'
            : 'UNKNOWN';
        seenToolNamesByGroup.set(
          targetGroup,
          (request.tools ?? []).map((toolSpec) => toolSpec.name),
        );
        seenPromptContextsByGroup.set(targetGroup, userText);
        replySeq += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `call-${replySeq}`,
              name: 'send_messages',
              arguments: { messages: [{ text: `回复_${targetGroup}` }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          raw: {},
        });
      },
    };

    const runtime = await BotRuntime.create({
      config: loaded.config,
      botDir,
      llmClient: fakeLlm,
      clock,
      qqbotTestOptions: {
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      logWriter: () => undefined,
    });
    activeCleanups.push(() => runtime.stop());

    await runtime.start();
    const qqbotAdapter = runtime.adapter as QqbotAdapter;

    expect(qqbotAdapter.getAllowedGroups()).toEqual([]);
    await expect(
      qqbotAdapter.sendGroupMessage('UNSEEN_SELF_FILLED', {
        segments: [{ type: 'text', text: 'must fail' }],
      }),
    ).rejects.toMatchObject({ reason: 'unauthorized', retryable: false });
    expect(harness.messagePosts).toHaveLength(0);

    const gatedHttpClient = new QqbotHttpClient({
      fetchFn: harness.fetchFn,
      clock,
      endpointValidator: (method, endpointPath) => {
        if (method === 'POST' && endpointPath === '/app/getAppAccessToken') {
          return true;
        }
        if (method === 'GET' && endpointPath === '/gateway') {
          return true;
        }
        const matched = /^\/v2\/groups\/([^/?#]+)\/(?:messages|files)$/.exec(endpointPath);
        const groupId = matched?.[1];
        return groupId !== undefined && qqbotAdapter.isGroupAllowed(groupId);
      },
    });
    await expect(
      gatedHttpClient.requestJson('POST', '/v2/groups/UNSEEN_DIRECT_HTTP/messages', {
        accessToken: 'FAKE_TOKEN',
        body: JSON.stringify({ content: 'forbidden', msg_type: 0 }),
      }),
    ).rejects.toBeInstanceOf(QqbotFatalSecurityError);
    expect(harness.messagePosts).toHaveLength(0);

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_ALPHA_1',
      group_openid: 'FAKE_GROUP_ALPHA',
      timestamp: '2026-12-13T10:00:05+08:00',
      content: '<@FAKE_BOT_ALL_1> ALPHA_MARKER 你好',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_A', username: 'Alice' },
    });
    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_BETA_1',
      group_openid: 'FAKE_GROUP_BETA',
      timestamp: '2026-12-13T10:00:06+08:00',
      content: '<@FAKE_BOT_ALL_1> BETA_MARKER 你好',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_B', username: 'Bob' },
    });

    await flushMicrotasksUntil(
      () => harness.messagePosts.length >= 2,
      'replies sent to both groups',
    );
    await runtime.waitForSessionsIdle();

    expect(qqbotAdapter.getAllowedGroups()).toEqual(['FAKE_GROUP_ALPHA', 'FAKE_GROUP_BETA']);
    expect(runtime.getAllowedGroups()).toEqual(['FAKE_GROUP_ALPHA', 'FAKE_GROUP_BETA']);
    expect(seenToolNamesByGroup.get('FAKE_GROUP_ALPHA')).toContain('translate');
    expect(seenToolNamesByGroup.get('FAKE_GROUP_BETA')).not.toContain('translate');
    expect(seenPromptContextsByGroup.get('FAKE_GROUP_ALPHA')).not.toContain('BETA_MARKER');
    expect(seenPromptContextsByGroup.get('FAKE_GROUP_BETA')).not.toContain('ALPHA_MARKER');

    const alphaPost = harness.messagePosts.find((call) => call.path.includes('/FAKE_GROUP_ALPHA/'));
    const betaPost = harness.messagePosts.find((call) => call.path.includes('/FAKE_GROUP_BETA/'));
    expect(alphaPost?.body?.['msg_id']).toBe('MSG_ALPHA_1');
    expect(betaPost?.body?.['msg_id']).toBe('MSG_BETA_1');

    await expect(
      qqbotAdapter.sendGroupMessage('FAKE_GROUP_BETA', {
        passiveToken: 'MSG_ALPHA_1',
        segments: [{ type: 'text', text: 'cross-group borrow' }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_passive_token' });

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_UNAUTH_MUTE',
      group_openid: 'FAKE_GROUP_ALPHA',
      timestamp: '2026-12-13T10:00:07+08:00',
      content: '/mute',
      author: { member_openid: 'NON_ADMIN_USER', username: 'Mallory' },
    });
    await runtime.flushEvents();
    expect(runtime.sessionManager.getSession('FAKE_GROUP_ALPHA')?.getSnapshot().sendable).toBe(
      true,
    );

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ADMIN_MUTE_ALPHA',
      group_openid: 'FAKE_GROUP_ALPHA',
      timestamp: '2026-12-13T10:00:08+08:00',
      content: '/mute',
      author: { member_openid: 'ADMIN_OPENID_1', username: 'Admin' },
    });
    await flushMicrotasksUntil(
      () => runtime.sessionManager.getSession('FAKE_GROUP_ALPHA')?.getSnapshot().sendable === false,
      'admin mute alpha only',
    );
    expect(runtime.sessionManager.getSession('FAKE_GROUP_BETA')?.getSnapshot().sendable).toBe(true);
  });

  it('invalidates passive tokens, msg_idx, push state, and blocks delayed removal-period events from registering or reusing after re-join', async () => {
    const tempDir = createTempDir('removal-and-rejoin');
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(Date.parse('2026-12-13T10:00:00+08:00'));

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'fake-main',
            kind: 'openai',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKey: 'sk-fake-rem-1',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake-main', model: 'fake-chat' },
          vision: { provider: 'fake-main', model: 'fake-vision' },
        },
      },
      store: { dataDir: path.join(tempDir, 'rem-data') },
      groups: { allowlist: [] },
      behavior: { mentionDebounceMs: 0 },
      humanize: {
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      qqbot: {
        enabled: true,
        appId: 'APP_REM_ALL',
        secretEnv: 'QQBOT_REM_SEC',
        allowSend: true,
        allowAllGroups: true,
        readAllMessages: true,
      },
    });

    const llmRequests: string[] = [];
    const fakeLlm: LlmClient = {
      provider: 'fake-main',
      kind: 'openai',
      model: 'fake-chat',
      chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        llmRequests.push(
          request.messages
            .map((item) => (typeof item.content === 'string' ? item.content : ''))
            .join('\n'),
        );
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-rem-${llmRequests.length}`,
              name: 'send_messages',
              arguments: { messages: [{ text: `收到回复_${llmRequests.length}` }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
          raw: {},
        });
      },
    };

    const runtime = await BotRuntime.create({
      config: cfg,
      llmClient: fakeLlm,
      clock,
      env: { QQBOT_REM_SEC: 'FAKE_REM_SECRET' },
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_REM_SECRET',
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      logWriter: () => undefined,
    });
    activeCleanups.push(() => runtime.stop());
    await runtime.start();

    const adapter = runtime.adapter as QqbotAdapter;
    const removedEvents: AdapterEvent[] = [];
    adapter.onEvent((event) => {
      if (event.type === 'group.sendabilityChanged') {
        removedEvents.push(event);
      }
    });

    harness.pushDispatch(
      'GROUP_MSG_RECEIVE',
      {
        group_openid: 'FAKE_GROUP_REM',
        op_member_openid: 'ADMIN_1',
        timestamp: '2026-12-13T10:00:01+08:00',
      },
      { id: 'EVT_PRE_REM' },
    );
    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_PRE_REM',
      group_openid: 'FAKE_GROUP_REM',
      timestamp: '2026-12-13T10:00:02+08:00',
      content: '<@FAKE_BOT_ALL_1> 退群前消息',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_REM_1', username: 'RemUser' },
      message_scene: { source: 'default', ext: ['msg_idx=REF_PRE_REM'] },
    });
    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_STAY_GROUP',
      group_openid: 'FAKE_GROUP_STAY',
      timestamp: '2026-12-13T10:00:03+08:00',
      content: '<@FAKE_BOT_ALL_1> 留存群消息',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_STAY_1', username: 'StayUser' },
    });

    await flushMicrotasksUntil(() => harness.messagePosts.length >= 2, 'initial messages replied');
    await runtime.waitForSessionsIdle();

    expect(adapter.getInboundPushState('FAKE_GROUP_REM')).toBe('enabled');
    expect(adapter.getMsgIdxMap().getMessageId('FAKE_GROUP_REM', 'REF_PRE_REM', clock.now())).toBe(
      'MSG_PRE_REM',
    );
    expect(adapter.getSendPolicy('FAKE_GROUP_REM').passiveToken?.token).toBe('MSG_PRE_REM');

    await adapter.sendGroupMessage('FAKE_GROUP_REM', {
      passiveToken: 'MSG_PRE_REM',
      idempotencyKey: 'idem-before-removal',
      segments: [{ type: 'text', text: '退群前幂等消息' }],
    });
    const postsBeforeRemoval = harness.messagePosts.length;

    harness.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: 'FAKE_GROUP_REM',
      op_member_openid: 'ADMIN_1',
      timestamp: '2026-12-13T10:00:10+08:00',
    });

    await flushMicrotasksUntil(
      () =>
        runtime.sessionManager.getSession('FAKE_GROUP_REM')?.getSnapshot().sendabilityStatus ===
        'removed',
      'session marked removed',
    );
    await runtime.flushEvents();

    expect(adapter.isGroupAllowed('FAKE_GROUP_REM')).toBe(false);
    expect(adapter.getAllowedGroups()).toEqual(['FAKE_GROUP_STAY']);
    expect(adapter.getInboundPushState('FAKE_GROUP_REM')).toBeUndefined();
    expect(
      adapter.getPassiveTokenPool().getToken('FAKE_GROUP_REM', 'MSG_PRE_REM', clock.now()),
    ).toBeNull();
    expect(
      adapter.getPassiveTokenPool().getToken('FAKE_GROUP_REM', 'EVT_PRE_REM', clock.now()),
    ).toBeNull();
    expect(adapter.getSendPolicy('FAKE_GROUP_REM').passiveToken).toBeNull();
    expect(
      adapter.getMsgIdxMap().getMessageId('FAKE_GROUP_REM', 'REF_PRE_REM', clock.now()),
    ).toBeUndefined();

    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_REM', {
        passiveToken: 'MSG_PRE_REM',
        segments: [{ type: 'text', text: 'must not send after removal' }],
      }),
    ).rejects.toMatchObject({ reason: 'removed', retryable: false });
    expect(harness.messagePosts.length).toBe(postsBeforeRemoval);

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_DURING_REM',
      group_openid: 'FAKE_GROUP_REM',
      timestamp: '2026-12-13T10:00:11+08:00',
      content: '<@FAKE_BOT_ALL_1> 退群期间滞后消息',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_REM_1', username: 'RemUser' },
      message_scene: { source: 'default', ext: ['msg_idx=REF_DURING_REM'] },
    });
    harness.pushDispatch('GROUP_MSG_REJECT', {
      group_openid: 'FAKE_GROUP_REM',
      op_member_openid: 'ADMIN_1',
      timestamp: '2026-12-13T10:00:12+08:00',
    });
    harness.pushDispatch(
      'GROUP_MSG_RECEIVE',
      {
        group_openid: 'FAKE_GROUP_REM',
        op_member_openid: 'ADMIN_1',
        timestamp: '2026-12-13T10:00:13+08:00',
      },
      { id: 'EVT_DURING_REM' },
    );
    harness.pushDispatch(
      'INTERACTION_CREATE',
      {
        group_openid: 'FAKE_GROUP_REM',
        chat_type: 1,
        timestamp: '2026-12-13T10:00:14+08:00',
      },
      { id: 'INT_DURING_REM' },
    );
    await runtime.flushEvents();

    expect(adapter.isGroupAllowed('FAKE_GROUP_REM')).toBe(false);
    expect(adapter.getInboundPushState('FAKE_GROUP_REM')).toBeUndefined();
    expect(
      adapter.getPassiveTokenPool().getToken('FAKE_GROUP_REM', 'MSG_DURING_REM', clock.now()),
    ).toBeNull();
    expect(
      adapter.getPassiveTokenPool().getToken('FAKE_GROUP_REM', 'EVT_DURING_REM', clock.now()),
    ).toBeNull();
    expect(
      adapter.getPassiveTokenPool().getToken('FAKE_GROUP_REM', 'INT_DURING_REM', clock.now()),
    ).toBeNull();
    expect(
      adapter.getMsgIdxMap().getMessageId('FAKE_GROUP_REM', 'REF_DURING_REM', clock.now()),
    ).toBeUndefined();
    const duringMsgs = await runtime.store.recentMessages('FAKE_GROUP_REM', 20, 'qqbot');
    expect(duringMsgs.some((entry) => entry.messageId === 'MSG_DURING_REM')).toBe(false);
    expect(harness.messagePosts.length).toBe(postsBeforeRemoval);

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_STAY_2',
      group_openid: 'FAKE_GROUP_STAY',
      timestamp: '2026-12-13T10:00:15+08:00',
      content: '<@FAKE_BOT_ALL_1> 留存群继续正常',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_STAY_1', username: 'StayUser' },
    });
    await flushMicrotasksUntil(
      () => harness.messagePosts.length === postsBeforeRemoval + 1,
      'stay group continues normally',
    );
    const postsAfterStay = harness.messagePosts.length;

    harness.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: 'FAKE_GROUP_REM',
        op_member_openid: 'ADMIN_1',
        timestamp: '2026-12-13T10:00:20+08:00',
      },
      { id: 'EVT_REJOIN' },
    );
    await flushMicrotasksUntil(
      () =>
        runtime.sessionManager.getSession('FAKE_GROUP_REM')?.getSnapshot().sendabilityStatus ===
        'sendable',
      'group rejoined and sendable restored',
    );

    expect(adapter.isGroupAllowed('FAKE_GROUP_REM')).toBe(true);
    expect(adapter.getInboundPushState('FAKE_GROUP_REM')).toBeUndefined();
    expect(adapter.getSendPolicy('FAKE_GROUP_REM').passiveToken?.token).toBe('EVT_REJOIN');

    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_REM', {
        passiveToken: 'MSG_PRE_REM',
        segments: [{ type: 'text', text: 'stale token reuse' }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_passive_token' });
    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_REM', {
        passiveToken: 'MSG_PRE_REM',
        idempotencyKey: 'idem-before-removal',
        segments: [{ type: 'text', text: 'stale idempotency reuse' }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_passive_token' });
    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_REM', {
        passiveToken: 'MSG_DURING_REM',
        segments: [{ type: 'text', text: 'removal-period token reuse' }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_passive_token' });
    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_REM', {
        passiveToken: 'EVT_DURING_REM',
        segments: [{ type: 'text', text: 'removal-period event reuse' }],
      }),
    ).rejects.toMatchObject({ reason: 'invalid_passive_token' });

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_PRE_REM',
      group_openid: 'FAKE_GROUP_REM',
      timestamp: '2026-12-13T10:00:21+08:00',
      content: '<@FAKE_BOT_ALL_1> 重放旧消息',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_REM_1', username: 'RemUser' },
    });
    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_DURING_REM',
      group_openid: 'FAKE_GROUP_REM',
      timestamp: '2026-12-13T10:00:22+08:00',
      content: '<@FAKE_BOT_ALL_1> 重放退群期消息',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_REM_1', username: 'RemUser' },
    });
    harness.pushDispatch(
      'GROUP_MSG_RECEIVE',
      {
        group_openid: 'FAKE_GROUP_REM',
        op_member_openid: 'ADMIN_1',
        timestamp: '2026-12-13T10:00:23+08:00',
      },
      { id: 'EVT_DURING_REM' },
    );
    await runtime.flushEvents();
    expect(harness.messagePosts.length).toBe(postsAfterStay);
    expect(adapter.getInboundPushState('FAKE_GROUP_REM')).toBeUndefined();

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_POST_REJOIN',
      group_openid: 'FAKE_GROUP_REM',
      timestamp: '2026-12-13T10:00:30+08:00',
      content: '<@FAKE_BOT_ALL_1> 重入后新消息',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_REM_1', username: 'RemUser' },
    });
    await flushMicrotasksUntil(
      () => harness.messagePosts.length === postsAfterStay + 1,
      'post-rejoin new message replied',
    );
    expect(harness.messagePosts[harness.messagePosts.length - 1]?.body?.['msg_id']).toBe(
      'MSG_POST_REJOIN',
    );
    void removedEvents;
  });

  it('rejects direct QqbotAdapter startup when allowAllGroups=true conflicts with non-empty allowedGroups and handles API 40034101 removal', async () => {
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);

    const conflictAdapter = new QqbotAdapter({
      appId: 'APP_CONFLICT',
      clientSecretForTests: 'FAKE_SEC_CONFLICT',
      allowAllGroups: true,
      allowedGroups: ['FAKE_GROUP_1'],
      clock,
      fetchFn: harness.fetchFn,
      webSocketFactory: harness.webSocketFactory,
      info: () => undefined,
      errorOut: () => undefined,
    });
    await expect(conflictAdapter.start()).rejects.toThrow(/互斥/);

    const adapterLogs: string[] = [];
    const adapter = new QqbotAdapter({
      appId: 'APP_ERR_REM',
      clientSecretForTests: 'FAKE_SEC_ERR_REM',
      allowSend: true,
      allowAllGroups: true,
      clock,
      fetchFn: harness.fetchFn,
      webSocketFactory: harness.webSocketFactory,
      info: (line) => adapterLogs.push(line),
      errorOut: () => undefined,
    });
    activeCleanups.push(() => adapter.stop());
    await adapter.start();

    harness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_ERR_1',
      group_openid: 'FAKE_GROUP_API_REM',
      timestamp: '2026-12-13T10:01:00+08:00',
      content: 'hi',
      author: { member_openid: 'USER_1', username: 'User1' },
    });
    await flushMicrotasksUntil(
      () => adapter.isGroupAllowed('FAKE_GROUP_API_REM'),
      'group admitted before API 40034101',
    );
    expect(
      adapterLogs.some(
        (line) => line.includes('当前活跃群数=1') && !line.includes('FAKE_GROUP_API_REM'),
      ),
    ).toBe(true);

    harness.setNextMessageResponse(() => ({
      status: 403,
      body: { err_code: 40034101, message: 'not member' },
    }));
    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_API_REM', {
        passiveToken: 'MSG_ERR_1',
        segments: [{ type: 'text', text: 'first fail' }],
      }),
    ).rejects.toMatchObject({ reason: 'removed', retryable: false });

    expect(adapter.isGroupAllowed('FAKE_GROUP_API_REM')).toBe(false);
    expect(
      adapterLogs.some(
        (line) => line.includes('当前活跃群数=0') && !line.includes('FAKE_GROUP_API_REM'),
      ),
    ).toBe(true);
    expect(
      adapter.getPassiveTokenPool().getToken('FAKE_GROUP_API_REM', 'MSG_ERR_1', clock.now()),
    ).toBeNull();

    const postsBeforeBlocked = harness.messagePosts.length;
    await expect(
      adapter.sendGroupMessage('FAKE_GROUP_API_REM', {
        passiveToken: 'MSG_ERR_1',
        segments: [{ type: 'text', text: 'second must hit zero HTTP' }],
      }),
    ).rejects.toMatchObject({ reason: 'removed', retryable: false });
    expect(harness.messagePosts.length).toBe(postsBeforeBlocked);
  });

  it('supports dynamic MemoryService group discovery and StickerLibraryService collection in allowAllGroups mode while keeping static allowlist mode compatible', async () => {
    const tempDir = createTempDir('memory-stickers-compat');
    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(Date.parse('2026-12-13T10:00:00+08:00'));

    const pngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
      0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f,
      0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00,
      0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
      0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
    ]);
    const stickerHash = createHash('sha256').update(pngHeader).digest('hex');

    const dynamicLlm: LlmClient = {
      provider: 'fake-main',
      kind: 'openai',
      model: 'fake-chat',
      chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        const promptText = request.messages
          .map((item) => (typeof item.content === 'string' ? item.content : ''))
          .join('\n');
        if ((request.system ?? '').includes('摘要')) {
          const groupLabel = promptText.includes('G_MEM_1') ? '一号群摘要' : '二号群摘要';
          return Promise.resolve({
            text: JSON.stringify({
              summary: groupLabel,
              notes: [],
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
            raw: {},
          });
        }
        return Promise.resolve({
          text: JSON.stringify({
            caption: '开心小图',
            isSticker: true,
            emotions: ['happy'],
          }),
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
          raw: {},
        });
      },
    };

    const cfg = createAppConfigWithDefaults({
      adapter: 'qqbot',
      llm: {
        providers: [
          {
            name: 'fake-main',
            kind: 'openai',
            baseUrl: 'http://127.0.0.1:9999/v1',
            apiKey: 'sk-fake-mem-stk',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake-main', model: 'fake-chat' },
          vision: { provider: 'fake-main', model: 'fake-vision' },
        },
      },
      store: { dataDir: path.join(tempDir, 'dyn-data') },
      groups: { allowlist: [] },
      behavior: { activity: 'quiet' },
      qqbot: {
        enabled: true,
        appId: 'APP_MEM_STK',
        secretEnv: 'QQBOT_MEM_SEC',
        allowSend: false,
        allowAllGroups: true,
        readAllMessages: true,
      },
      stickers: {
        enabled: true,
        minAppearancesForStatic: 1,
        scope: 'group',
      },
      memory: {
        enabled: true,
        summary: {
          minNewMessages: 10,
          minIntervalMinutes: 1,
        },
      },
    });

    const runtime = await BotRuntime.create({
      config: cfg,
      llmClient: dynamicLlm,
      clock,
      env: { QQBOT_MEM_SEC: 'FAKE_MEM_SECRET' },
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_MEM_SECRET',
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      logWriter: () => undefined,
    });
    activeCleanups.push(() => runtime.stop());
    await runtime.start();

    for (let msgIndex = 1; msgIndex <= 10; msgIndex += 1) {
      harness.pushDispatch('GROUP_MESSAGE_CREATE', {
        id: `MEM_G1_${msgIndex}`,
        group_openid: 'FAKE_GROUP_MEM_1',
        timestamp: '2026-12-13T10:00:00+08:00',
        content: `G_MEM_1 chat line ${msgIndex}`,
        author: { member_openid: `USER_M_${msgIndex}`, username: `U${msgIndex}` },
      });
    }
    await runtime.flushEvents();

    const memoryOutcome = await runtime.memoryService!.runDueOnce();
    expect(memoryOutcome.outcome).toBe('summary_written');
    const summaryOne = await runtime.store.getGroupSummary!({
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_MEM_1',
    });
    expect(summaryOne?.summary).toContain('一号群摘要');
    const summaryTwo = await runtime.store.getGroupSummary!({
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_MEM_2',
    });
    expect(summaryTwo).toBeNull();

    const mediaCacheFile = path.join(runtime.mediaCache.mediaDir, `${stickerHash}.png`);
    mkdirSync(runtime.mediaCache.mediaDir, { recursive: true });
    writeFileSync(mediaCacheFile, pngHeader);
    await runtime.store.upsertMedia({
      hash: stickerHash,
      mime: 'image/png',
      size: pngHeader.byteLength,
      localPath: mediaCacheFile,
      createdAt: clock.now(),
    });

    const rejectedUnseenSticker = await runtime.stickerLibrary.enqueueEvent({
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_UNSEEN_STK',
      messageId: 'STK_UNSEEN_1',
      segmentIndex: 0,
      segmentType: 'sticker',
      hash: stickerHash,
      mime: 'image/png',
      ext: 'png',
      size: pngHeader.byteLength,
      localPath: mediaCacheFile,
      deduplicated: false,
      createdAt: clock.now(),
      senderUserId: 'USER_STK_1',
    });
    expect(rejectedUnseenSticker.status).toBe('rejected');

    const admittedSticker = await runtime.stickerLibrary.enqueueEvent({
      platform: 'qqbot',
      groupId: 'FAKE_GROUP_MEM_1',
      messageId: 'STK_ADMIT_1',
      segmentIndex: 0,
      segmentType: 'sticker',
      hash: stickerHash,
      mime: 'image/png',
      ext: 'png',
      size: pngHeader.byteLength,
      localPath: mediaCacheFile,
      deduplicated: false,
      createdAt: clock.now(),
      senderUserId: 'USER_STK_1',
    });
    expect(admittedSticker.status).toBe('collected');

    const staticHarness = createFakeQqbotHarness();
    const staticAdapter = new QqbotAdapter({
      appId: 'APP_STATIC_COMPAT',
      clientSecretForTests: 'FAKE_STATIC_SEC',
      allowSend: true,
      allowAllGroups: false,
      allowedGroups: ['FAKE_STATIC_GROUP'],
      clock,
      fetchFn: staticHarness.fetchFn,
      webSocketFactory: staticHarness.webSocketFactory,
      info: () => undefined,
      errorOut: () => undefined,
    });
    activeCleanups.push(() => staticAdapter.stop());
    await staticAdapter.start();

    staticHarness.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'STATIC_MSG_1',
      group_openid: 'FAKE_STATIC_GROUP',
      timestamp: '2026-12-13T10:02:00+08:00',
      content: 'static mode msg',
      author: { member_openid: 'STATIC_U1', username: 'StaticU1' },
    });
    staticHarness.pushDispatch('GROUP_MSG_RECEIVE', {
      group_openid: 'FAKE_STATIC_GROUP',
      op_member_openid: 'STATIC_ADMIN',
      timestamp: '2026-12-13T10:02:01+08:00',
    });
    staticHarness.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: 'FAKE_STATIC_GROUP',
      op_member_openid: 'STATIC_ADMIN',
      timestamp: '2026-12-13T10:02:02+08:00',
    });
    staticHarness.pushDispatch('GROUP_ADD_ROBOT', {
      group_openid: 'FAKE_STATIC_GROUP',
      op_member_openid: 'STATIC_ADMIN',
      timestamp: '2026-12-13T10:02:03+08:00',
    });
    await flushMicrotasksUntil(
      () => staticAdapter.getGroupSendability('FAKE_STATIC_GROUP') === 'sendable',
      'static mode rejoined',
    );
    expect(staticAdapter.getInboundPushState('FAKE_STATIC_GROUP')).toBe('enabled');
    expect(staticAdapter.getSendPolicy('FAKE_STATIC_GROUP').passiveToken?.token).toBe(
      'STATIC_MSG_1',
    );
  });

  it('preserves baseline inbound, encoded HTTP endpoint, outbound, and BotRuntime handling for allowlist IDs containing + or = when allowAllGroups is false', async () => {
    const tempDir = createTempDir('legacy-plus-eq');
    const specialGroupId = 'FAKE_GROUP+1=A';
    const allowlistSet = new Set([specialGroupId]);

    expect(
      isAllowedQqbotHttpCall('POST', buildQqbotGroupMessagesPath(specialGroupId), {
        allowSend: true,
        allowedGroups: allowlistSet,
      }),
    ).toBe(true);
    expect(
      isAllowedQqbotHttpCall('POST', buildQqbotGroupFilesPath(specialGroupId), {
        allowSend: true,
        allowedGroups: allowlistSet,
      }),
    ).toBe(true);
    expect(
      isAllowedQqbotHttpCall('POST', buildQqbotGroupMessagesPath(specialGroupId), {
        allowSend: true,
        allowedGroups: allowlistSet,
        allowAllGroups: true,
      }),
    ).toBe(false);

    const normalizedLegacy = normalizeQqbotGroupMessageEvent({
      event: {
        op: QQBOT_OP_DISPATCH,
        s: 2,
        t: 'GROUP_MESSAGE_CREATE',
        receivedAt: 1_765_000_000_000,
        d: {
          id: 'MSG_LEGACY_PLUS_EQ',
          group_openid: specialGroupId,
          timestamp: '2026-12-13T10:03:00+08:00',
          content: 'hello plus eq',
          author: { member_openid: 'USER_LEGACY_1', username: 'LegacyUser' },
        },
      },
      selfUserId: 'FAKE_BOT_ALL_1',
      msgIdxMap: new QqbotMsgIdxMap(),
    });
    expect(normalizedLegacy?.message.groupId).toBe(specialGroupId);

    const yamlPath = path.join(tempDir, 'legacy.yaml');
    writeFileSync(
      yamlPath,
      `${buildMinimalProviderYaml()}
adapter: qqbot
store:
  dataDir: ${JSON.stringify(path.join(tempDir, 'legacy-data'))}
groups:
  allowlist:
    - ${JSON.stringify(specialGroupId)}
behavior:
  mentionDebounceMs: 0
humanize:
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
qqbot:
  enabled: true
  appId: "APP_LEGACY_SPECIAL"
  secretEnv: QQBOT_LEGACY_SEC
  allowSend: true
  readAllMessages: true
`,
      'utf8',
    );
    const loaded = loadConfig({
      configPath: yamlPath,
      env: { QQBOT_LEGACY_SEC: 'FAKE_LEGACY_SECRET' },
    });
    expect(loaded.config.qqbot.allowAllGroups).toBe(false);
    expect(loaded.config.groups.allowlist).toEqual([specialGroupId]);

    const harness = createFakeQqbotHarness();
    const clock = new ManualClock(1_765_000_000_000);
    const fakeLlm: LlmClient = {
      provider: 'fake-main',
      kind: 'openai',
      model: 'fake-chat',
      chat(): Promise<LlmChatResponse> {
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'call-legacy-1',
              name: 'send_messages',
              arguments: { messages: [{ text: '兼容回复' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
          raw: {},
        });
      },
    };

    const runtime = await BotRuntime.create({
      config: loaded.config,
      llmClient: fakeLlm,
      clock,
      env: { QQBOT_LEGACY_SEC: 'FAKE_LEGACY_SECRET' },
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_LEGACY_SECRET',
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
      logWriter: () => undefined,
    });
    activeCleanups.push(() => runtime.stop());
    await runtime.start();

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_SPECIAL_IN_1',
      group_openid: specialGroupId,
      timestamp: '2026-12-13T10:03:05+08:00',
      content: '<@FAKE_BOT_ALL_1> 兼容测试',
      mentions: [{ id: 'FAKE_BOT_ALL_1', is_you: true }],
      author: { member_openid: 'USER_SPECIAL_1', username: 'SpecialUser' },
    });
    await flushMicrotasksUntil(
      () => harness.messagePosts.length >= 1,
      'legacy special group reply',
    );
    await runtime.waitForSessionsIdle();

    expect(harness.messagePosts[0]?.path).toBe('/v2/groups/FAKE_GROUP%2B1%3DA/messages');
    expect(harness.messagePosts[0]?.body?.['msg_id']).toBe('MSG_SPECIAL_IN_1');
  });

  it('b41.106.5.8: enforces strict newer non-fallback GROUP_ADD_ROBOT recovery and preserves muted/adminMuted across live, restart, capacity-full, muted->removed->add, and 40034101 paths', async () => {
    const baseTime = 1_765_000_000_000;
    const botOpenId = 'FAKE_BOT_ALL_1';
    const groupA = 'FAKE_GROUP_5H_A';
    const groupB = 'FAKE_GROUP_5H_B';

    const createRuntimeInstance = async (params: {
      readonly dataDir: string;
      readonly clock: ManualClock;
      readonly harness: FakeQqbotHarness;
      readonly allowSend: boolean;
      readonly maxSessions?: number;
    }) => {
      let llmCalls = 0;
      const sessionLogs: import('../src/core/session.js').SessionLogEntry[] = [];
      const config = createAppConfigWithDefaults({
        adapter: 'qqbot',
        store: { dataDir: params.dataDir },
        groups: { allowlist: [] },
        qqbot: {
          enabled: true,
          appId: 'FAKE_APP_5H',
          allowAllGroups: true,
          readAllMessages: true,
          allowSend: params.allowSend,
          sendMode: 'free',
        },
        llm: {
          providers: [
            {
              name: 'fake',
              kind: 'openai',
              baseUrl: 'https://llm.example.invalid/v1',
              apiKey: 'fake-key',
              apiKeySource: 'config',
            },
          ],
          slots: {
            chat: { provider: 'fake', model: 'fake-chat' },
            vision: { provider: 'fake', model: 'fake-vision' },
          },
        },
        behavior: {
          mentionDebounceMs: 0,
          cooldownMs: 0,
          maxBotMessagesPerMinute: 100,
          ...(params.maxSessions !== undefined
            ? { maxSessions: params.maxSessions, sessionIdleTtlMs: 60_000 }
            : {}),
        },
        humanize: {
          firstDelayBaseMs: 0,
          firstDelayPerCharMs: 0,
          firstDelayMaxMs: 0,
        },
        send: {
          accountPerMinute: 100,
          groupPerMinute: 100,
        },
      });
      const fakeLlm: LlmClient = {
        provider: 'fake',
        kind: 'openai',
        model: 'fake-chat',
        chat(): Promise<LlmChatResponse> {
          llmCalls += 1;
          return Promise.resolve({
            text: '',
            toolCalls: [
              {
                id: `tc-5h-${llmCalls}`,
                name: 'send_messages',
                arguments: { messages: [{ text: `ok-${llmCalls}` }] },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
            raw: {},
          });
        },
      };
      const runtime = await BotRuntime.create({
        config,
        adapterKind: 'qqbot',
        llmClient: fakeLlm,
        clock: params.clock,
        random: () => 0,
        logWriter: () => undefined,
        onSessionLog: (entry) => sessionLogs.push(entry),
        qqbotTestOptions: {
          clientSecretForTests: 'FAKE_SECRET_5H',
          fetchFn: params.harness.fetchFn,
          webSocketFactory: params.harness.webSocketFactory,
        },
      });
      await runtime.start();
      return {
        runtime,
        adapter: runtime.adapter as QqbotAdapter,
        sessionLogs,
        getLlmCalls: () => llmCalls,
      };
    };

    const settleRuntime = async (runtime: BotRuntime, clock: ManualClock) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await runtime.flushEvents();
      await clock.advanceBy(50);
      await runtime.flushEvents();
      await runtime.waitForSessionsIdle();
      await runtime.flushEvents();
    };

    const dirLive = createTempDir('5h-live-ooo');
    const clockLive = new ManualClock(baseTime + 5_000);
    const harnessLive = createFakeQqbotHarness({ botOpenId });
    const live = await createRuntimeInstance({
      dataDir: dirLive,
      clock: clockLive,
      harness: harnessLive,
      allowSend: true,
    });
    activeCleanups.push(() => live.runtime.stop());

    harnessLive.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor((baseTime + 2_000) / 1_000),
    });
    await settleRuntime(live.runtime, clockLive);
    harnessLive.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 1_000) / 1_000),
      },
      { id: 'EVT_STALE_ADD_LIVE' },
    );
    harnessLive.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 2_000) / 1_000),
      },
      { id: 'EVT_SAME_TS_ADD_LIVE' },
    );
    for (const [idx, badPayload] of [
      { group_openid: groupA, op_member_openid: 'ADMIN_1' },
      { group_openid: groupA, op_member_openid: 'ADMIN_1', timestamp: 0 },
      { group_openid: groupA, op_member_openid: 'ADMIN_1', timestamp: 'invalid-ts' },
      { group_openid: groupA, op_member_openid: 'ADMIN_1', timestamp: '2020-01-01T00:00:00Z' },
      { group_openid: groupA, op_member_openid: 'ADMIN_1', timestamp: '2099-01-01T00:00:00Z' },
    ].entries()) {
      harnessLive.pushDispatch('GROUP_ADD_ROBOT', badPayload, { id: `EVT_BAD_ADD_LIVE_${idx}` });
    }
    await settleRuntime(live.runtime, clockLive);
    expect(live.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(live.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(
      live.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_STALE_ADD_LIVE', clockLive.now()),
    ).toBeNull();
    expect(
      live.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_SAME_TS_ADD_LIVE', clockLive.now()),
    ).toBeNull();
    expect(
      live.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_BAD_ADD_LIVE_0', clockLive.now()),
    ).toBeNull();

    harnessLive.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 3_000) / 1_000),
      },
      { id: 'EVT_FRESH_ADD_LIVE' },
    );
    await settleRuntime(live.runtime, clockLive);
    expect(live.adapter.getGroupSendability(groupA)).toBe('sendable');
    expect(live.adapter.isGroupAllowed(groupA)).toBe(true);
    expect(live.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'sendable',
    );

    harnessLive.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor((baseTime + 2_000) / 1_000),
    });
    await settleRuntime(live.runtime, clockLive);
    expect(live.adapter.getGroupSendability(groupA)).toBe('sendable');
    expect(live.adapter.isGroupAllowed(groupA)).toBe(true);
    expect(
      live.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_FRESH_ADD_LIVE', clockLive.now()),
    ).not.toBeNull();

    harnessLive.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_AFTER_STALE_DEL',
      group_openid: groupA,
      timestamp: new Date(clockLive.now()).toISOString(),
      content: `<@${botOpenId}> alive?`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(live.runtime, clockLive);
    expect(live.getLlmCalls()).toBe(1);
    expect(harnessLive.messagePosts).toHaveLength(1);

    harnessLive.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor((baseTime + 3_000) / 1_000),
    });
    await settleRuntime(live.runtime, clockLive);
    expect(live.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(live.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(live.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'removed',
    );

    harnessLive.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 4_000) / 1_000),
      },
      { id: 'EVT_RECOVER_BEFORE_MISSING_DEL' },
    );
    await settleRuntime(live.runtime, clockLive);
    expect(live.adapter.getGroupSendability(groupA)).toBe('sendable');
    harnessLive.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
    });
    await settleRuntime(live.runtime, clockLive);
    expect(live.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(live.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(live.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'removed',
    );
    await live.runtime.stop();

    const dirRestart = createTempDir('5h-restart');
    const seedStore = await SqliteStore.open({ path: path.join(dirRestart, `${APP_SLUG}.db`) });
    try {
      await seedStore.upsertGroupState({
        platform: 'qqbot',
        groupId: groupA,
        adminMuted: false,
        sendabilityStatus: 'removed',
        lastSendabilityTimestamp: baseTime + 2_000,
        activityOverride: null,
        updatedAt: baseTime + 2_000,
      });
    } finally {
      await seedStore.close();
    }

    const clockR2 = new ManualClock(baseTime + 10_000);
    const harnessR2 = createFakeQqbotHarness({ botOpenId });
    const r2 = await createRuntimeInstance({
      dataDir: dirRestart,
      clock: clockR2,
      harness: harnessR2,
      allowSend: false,
    });
    activeCleanups.push(() => r2.runtime.stop());

    harnessR2.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupB,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 8_000) / 1_000),
      },
      { id: 'EVT_CROSS_GROUP_B' },
    );
    harnessR2.pushDispatch('GROUP_MSG_REJECT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor((baseTime + 8_000) / 1_000),
    });
    harnessR2.pushDispatch(
      'GROUP_MSG_RECEIVE',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 9_000) / 1_000),
      },
      { id: 'EVT_MSG_RECV_A' },
    );
    harnessR2.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_OFFLINE_REJOIN_1',
      group_openid: groupA,
      timestamp: new Date(clockR2.now()).toISOString(),
      content: `<@${botOpenId}> back offline?`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    harnessR2.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_OFFLINE_REJOIN_2',
      group_openid: groupA,
      timestamp: new Date(clockR2.now()).toISOString(),
      content: 'normal chat',
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(r2.runtime, clockR2);
    expect(r2.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'removed',
    });
    expect(
      r2.sessionLogs.filter(
        (entry) => entry.kind === 'pre_gate_exit' && entry.data?.['reason'] === 'platform_removed',
      ),
    ).toHaveLength(2);
    expect(r2.getLlmCalls()).toBe(0);
    expect(harnessR2.messagePosts).toHaveLength(0);

    harnessR2.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 1_000) / 1_000),
      },
      { id: 'EVT_RESTART_STALE_ADD' },
    );
    harnessR2.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 2_000) / 1_000),
      },
      { id: 'EVT_RESTART_SAME_TS_ADD' },
    );
    for (const [idx, badPayload] of [
      { group_openid: groupA, op_member_openid: 'ADMIN_1' },
      { group_openid: groupA, op_member_openid: 'ADMIN_1', timestamp: -5 },
      { group_openid: groupA, op_member_openid: 'ADMIN_1', timestamp: '2099-01-01T00:00:00Z' },
    ].entries()) {
      harnessR2.pushDispatch('GROUP_ADD_ROBOT', badPayload, { id: `EVT_RESTART_BAD_${idx}` });
    }
    await settleRuntime(r2.runtime, clockR2);
    expect(r2.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'removed',
    );
    expect(r2.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(r2.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(
      r2.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_RESTART_STALE_ADD', clockR2.now()),
    ).toBeNull();
    expect(
      r2.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_RESTART_SAME_TS_ADD', clockR2.now()),
    ).toBeNull();
    expect(
      r2.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_RESTART_BAD_0', clockR2.now()),
    ).toBeNull();

    harnessR2.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 11_000) / 1_000),
      },
      { id: 'EVT_READONLY_RECOVER_ADD' },
    );
    await settleRuntime(r2.runtime, clockR2);
    expect(r2.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: true,
      sendabilityStatus: 'sendable',
    });
    expect(r2.adapter.getGroupSendability(groupA)).toBe('sendable');
    expect(r2.adapter.isGroupAllowed(groupA)).toBe(true);

    harnessR2.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_AFTER_READONLY_RECOVER',
      group_openid: groupA,
      timestamp: new Date(clockR2.now()).toISOString(),
      content: `<@${botOpenId}> readonly gate check`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(r2.runtime, clockR2);
    expect(r2.getLlmCalls()).toBe(1);
    expect(harnessR2.messagePosts).toHaveLength(0);
    expect(
      r2.sessionLogs.some(
        (entry) =>
          entry.kind === 'segment_failed' && entry.data?.['reason'] === 'capability_unsupported',
      ),
    ).toBe(true);
    await r2.runtime.stop();

    const dirMuted = createTempDir('5h-muted-preserved');
    const mutedSeed = await SqliteStore.open({ path: path.join(dirMuted, `${APP_SLUG}.db`) });
    try {
      await mutedSeed.upsertGroupState({
        platform: 'qqbot',
        groupId: groupA,
        adminMuted: false,
        sendabilityStatus: 'muted',
        lastSendabilityTimestamp: baseTime + 2_000,
        activityOverride: null,
        updatedAt: baseTime + 2_000,
      });
      await mutedSeed.upsertGroupState({
        platform: 'qqbot',
        groupId: groupB,
        adminMuted: true,
        sendabilityStatus: 'removed',
        lastSendabilityTimestamp: baseTime + 2_000,
        activityOverride: null,
        updatedAt: baseTime + 2_000,
      });
    } finally {
      await mutedSeed.close();
    }
    const clockMuted = new ManualClock(baseTime + 10_000);
    const harnessMuted = createFakeQqbotHarness({ botOpenId });
    const mutedRun = await createRuntimeInstance({
      dataDir: dirMuted,
      clock: clockMuted,
      harness: harnessMuted,
      allowSend: true,
    });
    activeCleanups.push(() => mutedRun.runtime.stop());
    harnessMuted.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 8_000) / 1_000),
      },
      { id: 'EVT_ADD_MUTED_A' },
    );
    harnessMuted.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupB,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 8_000) / 1_000),
      },
      { id: 'EVT_ADD_ADMIN_MUTED_B' },
    );
    await settleRuntime(mutedRun.runtime, clockMuted);
    expect(mutedRun.adapter.getGroupSendability(groupA)).toBe('muted');
    expect(mutedRun.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'muted',
    });
    expect(mutedRun.runtime.sessionManager.getSession(groupB)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'sendable',
    });
    expect(mutedRun.runtime.sessionManager.getSession(groupB)?.getActivityStatus().adminMuted).toBe(
      true,
    );
    expect(
      mutedRun.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_ADD_MUTED_A', clockMuted.now()),
    ).toBeNull();

    harnessMuted.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor((baseTime + 9_000) / 1_000),
    });
    await settleRuntime(mutedRun.runtime, clockMuted);
    expect(mutedRun.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(mutedRun.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(mutedRun.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'muted',
    });
    await clockMuted.advanceBy(4_000);
    harnessMuted.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 13_000) / 1_000),
      },
      { id: 'EVT_MUTED_DEL_ADD_LIVE' },
    );
    await settleRuntime(mutedRun.runtime, clockMuted);
    expect(mutedRun.adapter.getGroupSendability(groupA)).toBe('muted');
    expect(mutedRun.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'muted',
    });
    harnessMuted.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_AFTER_MUTED_DEL_ADD_LIVE',
      group_openid: groupA,
      timestamp: new Date(clockMuted.now()).toISOString(),
      content: `<@${botOpenId}> muted still?`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(mutedRun.runtime, clockMuted);
    expect(mutedRun.getLlmCalls()).toBe(0);
    expect(harnessMuted.messagePosts).toHaveLength(0);
    await mutedRun.runtime.stop();

    const clockMutedRestart = new ManualClock(baseTime + 20_000);
    const harnessMutedRestart = createFakeQqbotHarness({ botOpenId });
    const mutedRestart = await createRuntimeInstance({
      dataDir: dirMuted,
      clock: clockMutedRestart,
      harness: harnessMutedRestart,
      allowSend: true,
    });
    activeCleanups.push(() => mutedRestart.runtime.stop());
    harnessMutedRestart.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 18_000) / 1_000),
      },
      { id: 'EVT_MUTED_DEL_ADD_RESTART' },
    );
    await settleRuntime(mutedRestart.runtime, clockMutedRestart);
    expect(mutedRestart.adapter.getGroupSendability(groupA)).toBe('muted');
    expect(mutedRestart.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'muted',
    });
    expect(
      mutedRestart.adapter
        .getPassiveTokenPool()
        .getToken(groupA, 'EVT_MUTED_DEL_ADD_RESTART', clockMutedRestart.now()),
    ).toBeNull();
    harnessMutedRestart.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_AFTER_MUTED_RESTART',
      group_openid: groupA,
      timestamp: new Date(clockMutedRestart.now()).toISOString(),
      content: `<@${botOpenId}> still muted after restart`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(mutedRestart.runtime, clockMutedRestart);
    expect(mutedRestart.getLlmCalls()).toBe(0);
    expect(harnessMutedRestart.messagePosts).toHaveLength(0);
    await mutedRestart.runtime.stop();

    const dirCap = createTempDir('5h-capacity-full');
    const capSeed = await SqliteStore.open({ path: path.join(dirCap, `${APP_SLUG}.db`) });
    try {
      await capSeed.upsertGroupState({
        platform: 'qqbot',
        groupId: groupB,
        adminMuted: true,
        sendabilityStatus: 'sendable',
        lastSendabilityTimestamp: baseTime + 1_000,
        activityOverride: null,
        updatedAt: baseTime + 1_000,
      });
      await capSeed.upsertGroupState({
        platform: 'qqbot',
        groupId: groupA,
        adminMuted: false,
        sendabilityStatus: 'removed',
        lastSendabilityTimestamp: baseTime + 2_000,
        activityOverride: null,
        updatedAt: baseTime + 2_000,
      });
    } finally {
      await capSeed.close();
    }
    const clockCap = new ManualClock(baseTime + 10_000);
    const harnessCap = createFakeQqbotHarness({ botOpenId });
    const capRun = await createRuntimeInstance({
      dataDir: dirCap,
      clock: clockCap,
      harness: harnessCap,
      allowSend: false,
      maxSessions: 1,
    });
    activeCleanups.push(() => capRun.runtime.stop());
    harnessCap.pushDispatch('GROUP_MESSAGE_CREATE', {
      id: 'MSG_CAP_OCCUPY_B',
      group_openid: groupB,
      timestamp: new Date(clockCap.now()).toISOString(),
      content: 'occupy slot',
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(capRun.runtime, clockCap);
    harnessCap.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 2_000) / 1_000),
      },
      { id: 'EVT_CAP_SAME_TS_ADD' },
    );
    harnessCap.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
      },
      { id: 'EVT_CAP_MISSING_TS_ADD' },
    );
    await settleRuntime(capRun.runtime, clockCap);
    expect(capRun.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(capRun.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(
      capRun.adapter.getPassiveTokenPool().getToken(groupA, 'EVT_CAP_SAME_TS_ADD', clockCap.now()),
    ).toBeNull();
    const capCheckStore = await SqliteStore.open({ path: path.join(dirCap, `${APP_SLUG}.db`) });
    try {
      expect(
        (await capCheckStore.getGroupState({ platform: 'qqbot', groupId: groupA }))
          ?.sendabilityStatus,
      ).toBe('removed');
    } finally {
      await capCheckStore.close();
    }
    await capRun.runtime.stop();
    await mutedRun.runtime.stop();

    const dir40034101 = createTempDir('5h-40034101');
    const clockE = new ManualClock(baseTime + 500);
    const harnessE = createFakeQqbotHarness({ botOpenId });
    const runE = await createRuntimeInstance({
      dataDir: dir40034101,
      clock: clockE,
      harness: harnessE,
      allowSend: true,
    });
    activeCleanups.push(() => runE.runtime.stop());

    harnessE.setNextMessageResponse(() => ({
      status: 403,
      body: { err_code: 40034101, message: 'not member' },
    }));
    harnessE.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_E_40034101',
      group_openid: groupA,
      timestamp: new Date(clockE.now()).toISOString(),
      content: `<@${botOpenId}> trigger 40034101`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(runE.runtime, clockE);
    expect(runE.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(runE.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(runE.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'removed',
    );

    await clockE.advanceBy(200);
    harnessE.setNextMessageResponse(() => ({
      status: 200,
      body: { id: 'OUT_E_RECOVERED', timestamp: new Date(clockE.now()).toISOString() },
    }));
    harnessE.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor(clockE.now() / 1_000),
      },
      { id: 'EVT_E_SAME_SECOND_ADD' },
    );
    await settleRuntime(runE.runtime, clockE);
    expect(runE.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(runE.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(runE.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'removed',
    );
    expect(runE.runtime.sessionManager.getSession(groupA)?.getLastSendabilityTimestamp()).toBe(
      baseTime + 500,
    );

    await clockE.advanceBy(3_000);
    harnessE.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupA,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor((baseTime + 10_000) / 1_000),
      },
      { id: 'EVT_E_STRICT_NEWER_ADD' },
    );
    await settleRuntime(runE.runtime, clockE);
    expect(runE.adapter.getGroupSendability(groupA)).toBe('sendable');
    expect(runE.adapter.isGroupAllowed(groupA)).toBe(true);
    expect(runE.runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: true,
      sendabilityStatus: 'sendable',
    });
    harnessE.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_E_AFTER_RECOVER',
      group_openid: groupA,
      timestamp: new Date(clockE.now()).toISOString(),
      content: `<@${botOpenId}> back in group`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(runE.runtime, clockE);
    expect(runE.getLlmCalls()).toBe(2);
    expect(harnessE.messagePosts).toHaveLength(2);

    harnessE.setNextMessageResponse(() => ({
      status: 403,
      body: { err_code: 40034101, message: 'removed again despite ahead server ts' },
    }));
    harnessE.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_E_REMOVED_AGAIN',
      group_openid: groupA,
      timestamp: new Date(clockE.now()).toISOString(),
      content: `<@${botOpenId}> removed again`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_1', username: 'U1' },
    });
    await settleRuntime(runE.runtime, clockE);
    expect(runE.adapter.getGroupSendability(groupA)).toBe('removed');
    expect(runE.adapter.isGroupAllowed(groupA)).toBe(false);
    expect(runE.runtime.sessionManager.getSession(groupA)?.getSnapshot().sendabilityStatus).toBe(
      'removed',
    );
    expect(runE.runtime.sessionManager.getSession(groupA)?.getLastSendabilityTimestamp()).toBe(
      baseTime + 10_000,
    );
    await runE.runtime.stop();
  });

  it('b41.106.5.9: keeps another live removed group removed when a different group receives GROUP_ADD_ROBOT', async () => {
    const baseTime = 1_765_100_000_000;
    const botOpenId = 'FAKE_BOT_ALL_1';
    const groupA = 'FAKE_GROUP_5I_A';
    const groupB = 'FAKE_GROUP_5I_B';
    const clock = new ManualClock(baseTime + 10_000);
    const harness = createFakeQqbotHarness({ botOpenId });
    const tempDir = createTempDir('5i-cross-group-add');
    const config = createAppConfigWithDefaults({
      adapter: 'qqbot',
      store: { dataDir: tempDir },
      groups: { allowlist: [] },
      qqbot: {
        enabled: true,
        appId: 'FAKE_APP_5I',
        allowAllGroups: true,
        readAllMessages: true,
        allowSend: true,
        sendMode: 'free',
      },
      llm: {
        providers: [
          {
            name: 'fake',
            kind: 'openai',
            baseUrl: 'https://llm.example.invalid/v1',
            apiKey: 'fake-key',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'fake', model: 'fake-chat' },
          vision: { provider: 'fake', model: 'fake-vision' },
        },
      },
      behavior: {
        mentionDebounceMs: 0,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 100,
      },
      humanize: {
        firstDelayBaseMs: 0,
        firstDelayPerCharMs: 0,
        firstDelayMaxMs: 0,
      },
      send: {
        accountPerMinute: 100,
        groupPerMinute: 100,
      },
    });
    let llmCalls = 0;
    const fakeLlm: LlmClient = {
      provider: 'fake',
      kind: 'openai',
      model: 'fake-chat',
      chat(): Promise<LlmChatResponse> {
        llmCalls += 1;
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: `tc-5i-${llmCalls}`,
              name: 'send_messages',
              arguments: { messages: [{ text: `ok-${llmCalls}` }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
          raw: {},
        });
      },
    };
    const runtime = await BotRuntime.create({
      config,
      adapterKind: 'qqbot',
      llmClient: fakeLlm,
      clock,
      random: () => 0,
      logWriter: () => undefined,
      qqbotTestOptions: {
        clientSecretForTests: 'FAKE_SECRET_5I',
        fetchFn: harness.fetchFn,
        webSocketFactory: harness.webSocketFactory,
      },
    });
    activeCleanups.push(() => runtime.stop());
    await runtime.start();
    const adapter = runtime.adapter as QqbotAdapter;
    const settleRuntime = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await runtime.flushEvents();
      await clock.advanceBy(50);
      await runtime.flushEvents();
      await runtime.waitForSessionsIdle();
      await runtime.flushEvents();
    };

    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_5I_A_INIT',
      group_openid: groupA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${botOpenId}> hello A`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_5I_A', username: 'UserA' },
    });
    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_5I_B_INIT',
      group_openid: groupB,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${botOpenId}> hello B`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_5I_B', username: 'UserB' },
    });
    await settleRuntime();
    expect(llmCalls).toBe(2);
    expect(harness.messagePosts).toHaveLength(2);
    expect(adapter.isGroupAllowed(groupA)).toBe(true);
    expect(adapter.isGroupAllowed(groupB)).toBe(true);
    expect(runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: true,
      sendabilityStatus: 'sendable',
    });
    expect(runtime.sessionManager.getSession(groupB)?.getSnapshot()).toMatchObject({
      sendable: true,
      sendabilityStatus: 'sendable',
    });

    harness.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupA,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor(clock.now() / 1_000),
    });
    await settleRuntime();
    await clock.advanceBy(1_000);
    harness.pushDispatch('GROUP_DEL_ROBOT', {
      group_openid: groupB,
      op_member_openid: 'ADMIN_1',
      timestamp: Math.floor(clock.now() / 1_000),
    });
    await settleRuntime();
    expect(adapter.getGroupSendability(groupA)).toBe('removed');
    expect(adapter.getGroupSendability(groupB)).toBe('removed');
    expect(adapter.isGroupAllowed(groupA)).toBe(false);
    expect(adapter.isGroupAllowed(groupB)).toBe(false);
    expect(runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'removed',
    });
    expect(runtime.sessionManager.getSession(groupB)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'removed',
    });

    await clock.advanceBy(1_000);
    harness.pushDispatch(
      'GROUP_ADD_ROBOT',
      {
        group_openid: groupB,
        op_member_openid: 'ADMIN_1',
        timestamp: Math.floor(clock.now() / 1_000),
      },
      { id: 'EVT_5I_RECOVER_B' },
    );
    await settleRuntime();
    expect(adapter.getGroupSendability(groupB)).toBe('sendable');
    expect(adapter.isGroupAllowed(groupB)).toBe(true);
    expect(runtime.sessionManager.getSession(groupB)?.getSnapshot()).toMatchObject({
      sendable: true,
      sendabilityStatus: 'sendable',
    });
    expect(adapter.getGroupSendability(groupA)).toBe('removed');
    expect(adapter.isGroupAllowed(groupA)).toBe(false);
    expect(adapter.getAllowedGroups()).toEqual([groupB]);
    expect(runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'removed',
    });

    const llmCallsBefore = llmCalls;
    const postsBefore = harness.messagePosts.length;
    await clock.advanceBy(1_000);
    harness.pushDispatch('GROUP_AT_MESSAGE_CREATE', {
      id: 'MSG_5I_A_AFTER_B_ADD',
      group_openid: groupA,
      timestamp: new Date(clock.now()).toISOString(),
      content: `<@${botOpenId}> still removed?`,
      mentions: [{ id: botOpenId, is_you: true }],
      author: { member_openid: 'USER_5I_A', username: 'UserA' },
    });
    await settleRuntime();
    expect(adapter.getGroupSendability(groupA)).toBe('removed');
    expect(runtime.sessionManager.getSession(groupA)?.getSnapshot()).toMatchObject({
      sendable: false,
      sendabilityStatus: 'removed',
    });
    expect(llmCalls).toBe(llmCallsBefore);
    expect(harness.messagePosts).toHaveLength(postsBefore);
  });
});
