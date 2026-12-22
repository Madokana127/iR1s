import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import { extractPlainText, type ChatMessage } from '../src/core/events.js';
import type { SocialDecisionRequest } from '../src/core/social-decision.js';
import { loadConfig } from '../src/config/index.js';
import { LlmRuntimeState } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const GROUP_ID = 'group-a';
const SELF_BOT_ID = 'sim-bot';
const ADMIN_USER_ID = 'admin-1';

interface RecordedRequest {
  readonly path: string;
  readonly model: string;
  readonly auth: string;
  readonly body: Record<string, unknown>;
}

interface MockServer {
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const callback = cleanupCallbacks.pop();
    if (callback !== undefined) {
      await callback();
    }
  }
});

async function createMockLlmServer(): Promise<MockServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((rawReq: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    rawReq.on('data', (chunk: Buffer) => chunks.push(chunk));
    rawReq.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(bodyText);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
      const model = typeof body['model'] === 'string' ? body['model'] : '';
      const auth =
        typeof rawReq.headers.authorization === 'string' ? rawReq.headers.authorization : '';
      const requestUrl = rawReq.url ?? '';
      requests.push({ path: requestUrl, model, auth, body });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (requestUrl.endsWith('/embeddings')) {
        res.end(
          JSON.stringify({
            data: [{ embedding: [0.1, 0.2, 0.3], index: 0 }],
            usage: { prompt_tokens: 3, total_tokens: 3 },
          }),
        );
        return;
      }

      const messages = Array.isArray(body['messages']) ? body['messages'] : [];
      const serializedMessages = JSON.stringify(messages);
      if (model.includes('gate') || serializedMessages.includes('社交参与决策器')) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({ shouldParticipate: true, action: 'respond' }),
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
        return;
      }
      if (model.includes('json')) {
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    action: 'send_messages',
                    messages: [{ text: `reply-from:${model}` }],
                  }),
                },
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `call-${requests.length}`,
                    type: 'function',
                    function: {
                      name: 'send_messages',
                      arguments: JSON.stringify({
                        messages: [{ text: `reply-from:${model}` }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('mock server address unavailable');
  }
  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error !== undefined ? reject(error) : resolve()));
    });
  };
  cleanupCallbacks.push(close);
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, close };
}

interface ConfigYamlOptions {
  readonly baseUrl: string;
  readonly dataDir: string;
  readonly chatModel?: string;
  readonly chatProvider?: string;
  readonly chatProtocolMode?: 'tools' | 'json';
  readonly chatContextWindow?: number;
  readonly chatMaxOutputTokens?: number;
  readonly visionModel?: string;
  readonly gateModel?: string;
  readonly embeddingModel?: string | null;
  readonly mainApiKey?: string;
  readonly includeBackup?: boolean;
  readonly socialDecisionEnabled?: boolean;
}

function buildConfigObject(options: ConfigYamlOptions): Record<string, unknown> {
  const tier = {
    allowNonMention: false,
    baseProbability: 0,
    debounceMs: 0,
    maxCoalesceMs: 0,
  };
  const providers: Array<Record<string, unknown>> = [
    {
      name: 'main',
      kind: 'openai',
      baseUrl: `${options.baseUrl}/v1`,
      apiKey: options.mainApiKey ?? 'sk-main-secret-AAAA',
    },
    {
      name: 'decision',
      kind: 'openai',
      baseUrl: `${options.baseUrl}/v1`,
      apiKey: 'sk-decision-secret-DDDD',
    },
    {
      name: 'opencode-embed',
      kind: 'openai',
      baseUrl: `${options.baseUrl}/v1`,
      apiKey: 'sk-embed-secret-FFFF',
    },
    {
      name: 'gate-systemone',
      kind: 'systemone',
      baseUrl: `${options.baseUrl}/v1`,
      apiKey: 'sk-systemone-secret-EEEE',
    },
    {
      name: 'ant-provider',
      kind: 'anthropic',
      baseUrl: `${options.baseUrl}/v1`,
      apiKey: 'sk-ant-secret-GGGG',
    },
  ];
  if (options.includeBackup !== false) {
    providers.push({
      name: 'backup',
      kind: 'openai',
      baseUrl: `${options.baseUrl}/v1`,
      apiKey: 'sk-backup-secret-CCCC',
    });
  }
  const slots: Record<string, unknown> = {
    chat: {
      provider: options.chatProvider ?? 'main',
      model: options.chatModel ?? 'model-chat-a',
      protocolMode: options.chatProtocolMode ?? 'tools',
      ...(options.chatContextWindow !== undefined
        ? { contextWindow: options.chatContextWindow }
        : {}),
      ...(options.chatMaxOutputTokens !== undefined
        ? { maxOutputTokens: options.chatMaxOutputTokens }
        : {}),
    },
    vision: {
      provider: 'main',
      model: options.visionModel ?? 'model-vision-a',
    },
    gate: {
      provider: 'decision',
      model: options.gateModel ?? 'model-gate-a',
    },
  };
  const embeddingModel = options.embeddingModel === undefined ? null : options.embeddingModel;
  if (embeddingModel !== null) {
    slots['embedding'] = {
      provider: 'opencode-embed',
      model: embeddingModel,
    };
  }
  return {
    adapter: 'sim',
    llm: { providers, slots },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [GROUP_ID] },
    persona: { file: null },
    admin: {
      users: [{ platform: 'sim', userId: ADMIN_USER_ID }],
      commandPrefix: '/',
    },
    logging: { level: 'debug', format: 'json', timestamp: 'off' },
    budget: { dailyTokens: 500_000, perGroupDailyTokens: 500_000 },
    send: { accountPerMinute: 1_000, groupPerMinute: 1_000, dailyMaxMessages: 10_000 },
    humanize: {
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
      dedupRecentCount: 0,
    },
    behavior: {
      knownBotIds: ['known-bot-1'],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: 16,
      tiers: { quiet: tier, normal: tier, lively: tier },
      socialDecision: { enabled: options.socialDecisionEnabled === true },
    },
    media: { enabled: false },
    memory: { enabled: false, profiles: { enabled: false } },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  };
}

function writeConfigFile(configPath: string, options: ConfigYamlOptions): void {
  writeFileSync(configPath, stringifyYaml(buildConfigObject(options)), 'utf8');
}

interface SentRecord {
  readonly groupId: string;
  readonly text: string;
  readonly timeMs: number;
}

interface RuntimeHarness {
  readonly dir: string;
  readonly configPath: string;
  readonly server: MockServer;
  readonly camera: {
    readonly baseUrl: string;
    readonly dataDir: string;
  };
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly sent: SentRecord[];
  readonly logs: string[];
  readonly options: ConfigYamlOptions;
  emit(message: ChatMessage, settle?: boolean): Promise<void>;
  sendAdmin(text: string, messageId: string): Promise<void>;
  sendMention(text: string, messageId: string): Promise<void>;
  writeConfig(next: Partial<ConfigYamlOptions>): void;
  close(): Promise<void>;
}

async function createRuntimeHarness(
  overrides: Partial<ConfigYamlOptions> = {},
): Promise<RuntimeHarness> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-model-hot-reload-'));
  const dataDir = path.join(dir, 'data');
  const server = await createMockLlmServer();
  const options: ConfigYamlOptions = {
    baseUrl: server.baseUrl,
    dataDir,
    ...overrides,
  };
  const configPath = path.join(dir, 'config.yaml');
  writeConfigFile(configPath, options);
  const loaded = loadConfig({
    configPath,
    cwd: dir,
    env: {},
    platform: 'linux',
    homeDir: '/home/tester',
  });
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const sent: SentRecord[] = [];
  const logs: string[] = [];
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: SELF_BOT_ID,
    botNickname: '小测',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (groupId, message) => {
      sent.push({ groupId, text: extractPlainText(message.segments), timeMs: clock.now() });
      return 'confirm';
    },
  });
  const runtime = await BotRuntime.create({
    config: loaded.config,
    adapter,
    store,
    clock,
    random: () => 0.1,
    logWriter: (line) => logs.push(line),
    configReloadSource: {
      configPath,
      cwd: dir,
      env: {},
      platform: 'linux',
      homeDir: '/home/tester',
    },
  });
  await runtime.start();
  const harness: RuntimeHarness = {
    dir,
    configPath,
    server,
    camera: { baseUrl: server.baseUrl, dataDir },
    clock,
    store,
    runtime,
    adapter,
    sent,
    logs,
    options,
    async emit(message, settle = true) {
      await adapter.emitEvent({ type: 'message.created', message });
      await pumpUntil(
        runtime,
        clock,
        () =>
          !settle ||
          runtime.sessionManager.listSessions().every((session) => {
            const state = session.getState();
            return state === 'idle' || state === 'cooldown' || state === 'stopped';
          }),
        'runtime to settle',
      );
      await runtime.flushEvents();
      await clock.advanceBy(0);
      await runtime.flushEvents();
    },
    async sendAdmin(text, messageId) {
      await harness.emit(
        makeInboundMessage({ messageId, senderUserId: ADMIN_USER_ID, text }),
        false,
      );
    },
    async sendMention(text, messageId) {
      const sentBefore = sent.length;
      await clock.advanceBy(2_000);
      const mention = makeInboundMessage({
        messageId,
        senderUserId: `member-${messageId}`,
        senderNickname: '群友',
        segments: [
          { type: 'at', userId: SELF_BOT_ID, name: '小测' },
          { type: 'text', text: ` ${text}` },
        ],
      });
      await harness.emit({ ...mention, timestamp: clock.now() }, true);
      await pumpUntil(
        runtime,
        clock,
        () =>
          sent.length > sentBefore &&
          runtime.sessionManager.listSessions().every((session) => {
            const state = session.getState();
            return state === 'idle' || state === 'cooldown' || state === 'stopped';
          }),
        `reply for ${messageId}`,
      );
    },
    writeConfig(next) {
      Object.assign(options, next, {
        baseUrl: server.baseUrl,
        dataDir,
      });
      writeConfigFile(configPath, options);
    },
    async close() {
      await runtime.stop();
      await store.close();
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

async function pumpUntil(
  runtime: BotRuntime,
  clock: ManualClock,
  predicate: () => boolean,
  description: string,
  maxRounds = 120,
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await runtime.flushEvents();
    await clock.advanceBy(0);
    await runtime.flushEvents();
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function makeInboundMessage(params: {
  readonly messageId: string;
  readonly senderUserId?: string;
  readonly senderNickname?: string;
  readonly text?: string;
  readonly segments?: ChatMessage['segments'];
  readonly isBot?: boolean;
  readonly isSelf?: boolean;
  readonly isHistoryBackfill?: boolean;
}): ChatMessage {
  return {
    platform: 'sim',
    groupId: GROUP_ID,
    messageId: params.messageId,
    sender: {
      userId: params.senderUserId ?? 'member-1',
      nickname: params.senderNickname ?? '群友',
      ...(params.isBot === true ? { isBot: true } : {}),
    },
    timestamp: BASE_TIME,
    segments: params.segments ?? [{ type: 'text', text: params.text ?? '' }],
    isSelf: params.isSelf ?? false,
    ...(params.isHistoryBackfill === true ? { isHistoryBackfill: true } : {}),
  };
}

function replyTexts(harness: RuntimeHarness): string[] {
  return harness.sent.map((record) => record.text);
}

function lastReply(harness: RuntimeHarness): string {
  return harness.sent.at(-1)?.text ?? '';
}

function jsonLogRecords(logs: readonly string[]): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of logs) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return records;
}

describe('LlmRuntimeState hot reload and override rules', () => {
  it('detects file changes with zero reparse on unchanged stats, merges secrets, prunes conflicts and retains snapshots on errors', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-llm-state-'));
    cleanupCallbacks.push(() => rmSync(dir, { recursive: true, force: true }));
    const server = await createMockLlmServer();
    const configPath = path.join(dir, 'config.yaml');
    const options: ConfigYamlOptions = {
      baseUrl: server.baseUrl,
      dataDir: path.join(dir, 'data'),
    };
    writeConfigFile(configPath, options);
    const loadOptions = {
      configPath,
      cwd: dir,
      env: {},
      platform: 'linux' as const,
      homeDir: '/home/tester',
    };
    const loaded = loadConfig(loadOptions);
    const emittedSecrets: Array<readonly string[]> = [];
    let changes = 0;
    const state = new LlmRuntimeState({
      initialLlmConfig: loaded.config.llm,
      reloadSource: loadOptions,
      clock: { now: () => BASE_TIME },
      onSecrets: (secrets) => emittedSecrets.push([...secrets]),
      onChanged: () => {
        changes += 1;
      },
    });

    const initialSummary = state.getStatusSummary();
    expect(initialSummary.version).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(initialSummary.version).not.toContain('sk-main-secret-AAAA');
    expect(initialSummary.slots.map((slot) => slot.slot)).toEqual([
      'chat',
      'vision',
      'gate',
      'memory',
      'translate',
      'embedding',
    ]);
    expect(initialSummary.slots.find((slot) => slot.slot === 'memory')?.source).toBe(
      'fallback_chat',
    );
    expect(initialSummary.slots.find((slot) => slot.slot === 'embedding')?.source).toBe(
      'unconfigured',
    );

    const firstCheck = await state.refreshIfChanged();
    expect(firstCheck.changed).toBe(false);
    expect(state.getReloadDiagnostics()).toEqual({ refreshChecks: 1, loadAttempts: 0 });

    writeConfigFile(configPath, {
      ...options,
      chatModel: 'model-chat-b',
      mainApiKey: 'sk-main-secret-NEWKEY',
      gateModel: 'model-gate-b',
      embeddingModel: 'embed-model-1',
    });
    const reload = await state.refreshIfChanged();
    expect(reload.changed).toBe(true);
    expect(reload.previousVersion).not.toBe(reload.version);
    expect(state.getReloadDiagnostics()).toEqual({ refreshChecks: 2, loadAttempts: 1 });
    expect(changes).toBeGreaterThanOrEqual(1);
    expect(emittedSecrets.at(-1)?.includes('sk-main-secret-NEWKEY')).toBe(true);
    expect(state.getStatusSummary().version).not.toContain('sk-main-secret-NEWKEY');

    const repeated = await state.refreshIfChanged();
    expect(repeated.changed).toBe(false);
    expect(state.getReloadDiagnostics()).toEqual({ refreshChecks: 3, loadAttempts: 1 });

    // Invalid YAML retains the previous snapshot and reports a classified error.
    writeFileSync(configPath, 'llm: [unterminated yaml content for error test\n', 'utf8');
    const invalid = await state.refreshIfChanged();
    expect(invalid.changed).toBe(false);
    expect(invalid.errorCategory).toBe('invalid_config');
    expect(invalid.version).toBe(reload.version);
    expect(state.getStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model).toBe(
      'model-chat-b',
    );

    // Restore valid config, set an override, then remove the referenced provider to prune it.
    writeConfigFile(configPath, {
      ...options,
      chatModel: 'model-chat-c',
      mainApiKey: 'sk-main-secret-CKEY',
      includeBackup: true,
    });
    const recovered = await state.forceRefresh();
    expect(recovered.changed).toBe(true);
    const overrideResult = state.setSlotOverride('chat', 'backup/model-chat-override');
    expect(overrideResult.ok).toBe(true);
    writeConfigFile(configPath, {
      ...options,
      chatModel: 'model-chat-d',
      mainApiKey: 'sk-main-secret-DKEY',
      includeBackup: false,
    });
    const pruned = await state.forceRefresh();
    expect(pruned.droppedOverrides).toContain('chat');
    expect(pruned.retainedOverrides).toEqual([]);
    expect(state.getStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model).toBe(
      'model-chat-d',
    );

    // Override validation and parsing rules.
    expect(state.setSlotOverride('embedding', 'bge-m3')).toMatchObject({
      ok: true,
      slot: 'embedding',
      provider: 'main',
      model: 'bge-m3',
    });
    expect(state.getEmbeddingClient()).toBeDefined();
    expect(state.setSlotOverride('chat', 'gate-systemone/jev-1.16')).toMatchObject({
      ok: false,
      reason: 'systemone_not_allowed',
    });
    expect(state.setSlotOverride('embedding', 'ant-provider/claude')).toMatchObject({
      ok: false,
      reason: 'embedding_requires_openai',
    });
    expect(state.setSlotOverride('chat', 'backup/deepseek/deepseek-v4')).toMatchObject({
      ok: true,
      provider: 'main',
      model: 'backup/deepseek/deepseek-v4',
    });
    expect(state.setSlotOverride('chat', 'decision/deepseek/deepseek-v4')).toMatchObject({
      ok: true,
      provider: 'decision',
      model: 'deepseek/deepseek-v4',
    });
    // No slash split when the first segment is not a configured provider name.
    expect(state.setSlotOverride('chat', 'deepseek/deepseek-v4')).toMatchObject({
      ok: true,
      provider: 'decision',
      model: 'deepseek/deepseek-v4',
    });
    expect(state.setSlotOverride('chat', 'decision/bad model')).toMatchObject({
      ok: false,
      reason: 'invalid_model',
    });
    expect(state.setSlotOverride('memory', 'decision/deepseek/deepseek-v4')).toMatchObject({
      ok: true,
      provider: 'decision',
    });
    expect(state.setSlotOverride('gate', 'gate-systemone/jev-1.16')).toMatchObject({
      ok: true,
      provider: 'gate-systemone',
    });
    expect(state.resetSlotOverride('embedding').cleared).toEqual(['embedding']);
    expect(state.getEmbeddingClient()).toBeUndefined();
    const resetAll = state.resetSlotOverride();
    expect(resetAll.changed).toBe(true);
    expect(resetAll.cleared.length).toBeGreaterThanOrEqual(2);
    expect(state.getStatusSummary().slots.find((slot) => slot.slot === 'chat')?.overridden).toBe(
      false,
    );
    await server.close();
  });
});

describe('model config auto reload integration', () => {
  it('hot reloads chat/vision/gate/embedding, protocol mode and apiKey before the next message, keeps snapshots on invalid files and reloads via admin commands', async () => {
    const harness = await createRuntimeHarness();
    try {
      await harness.sendMention('hello-a', 'm-1');
      expect(lastReply(harness)).toContain('reply-from:model-chat-a');
      const firstChat = harness.server.requests.find((req) => req.model === 'model-chat-a');
      expect(firstChat?.auth).toBe('Bearer sk-main-secret-AAAA');
      expect(harness.runtime.getLlmReloadDiagnostics()).toEqual({
        refreshChecks: 1,
        loadAttempts: 0,
      });

      harness.writeConfig({
        chatModel: 'json-model-b',
        chatProtocolMode: 'json',
        visionModel: 'model-vision-b',
        gateModel: 'model-gate-b',
        embeddingModel: 'embed-model-1',
        mainApiKey: 'sk-main-secret-BBBB--longer',
      });

      await harness.sendMention('hello-b', 'm-2');
      expect(lastReply(harness)).toContain('reply-from:json-model-b');
      const secondChat = harness.server.requests.find((req) => req.model === 'json-model-b');
      expect(secondChat).toBeDefined();
      expect(secondChat?.auth).toBe('Bearer sk-main-secret-BBBB--longer');
      const status = harness.runtime.getLlmStatusSummary();
      const slotMap = new Map(status.slots.map((slot) => [slot.slot, slot]));
      expect(slotMap.get('chat')).toMatchObject({
        provider: 'main',
        model: 'json-model-b',
        protocolMode: 'json',
        source: 'config',
      });
      expect(slotMap.get('vision')).toMatchObject({ provider: 'main', model: 'model-vision-b' });
      expect(slotMap.get('gate')).toMatchObject({ provider: 'decision', model: 'model-gate-b' });
      expect(slotMap.get('embedding')).toMatchObject({
        provider: 'opencode-embed',
        model: 'embed-model-1',
        source: 'config',
      });
      expect(slotMap.get('memory')?.source).toBe('fallback_chat');
      expect(slotMap.get('translate')?.source).toBe('fallback_chat');
      expect(harness.runtime.getLlmReloadDiagnostics()).toEqual({
        refreshChecks: 2,
        loadAttempts: 1,
      });
      const allLogs = harness.logs.join('\n');
      expect(allLogs).not.toContain('sk-main-secret-AAAA');
      expect(allLogs).not.toContain('sk-main-secret-BBBB--longer');

      // Unchanged file: no reparse on subsequent messages.
      await harness.sendMention('hello-c', 'm-3');
      expect(lastReply(harness)).toContain('reply-from:json-model-b');
      expect(harness.runtime.getLlmReloadDiagnostics()).toEqual({
        refreshChecks: 3,
        loadAttempts: 1,
      });

      // Invalid YAML: retain snapshot, log sanitized warn category, keep serving old model.
      writeFileSync(
        harness.configPath,
        'llm: [this is invalid yaml for hot reload test with enough length\n',
        'utf8',
      );
      await harness.sendMention('hello-d', 'm-4');
      expect(lastReply(harness)).toContain('reply-from:json-model-b');
      expect(harness.runtime.getLlmReloadDiagnostics().loadAttempts).toBe(2);
      const failureEvents = jsonLogRecords(harness.logs).filter(
        (record) =>
          (record['data'] as Record<string, unknown> | undefined)?.['event'] ===
          'llm_refresh_failed',
      );
      expect(failureEvents.length).toBeGreaterThanOrEqual(1);
      expect(failureEvents.at(-1)).toMatchObject({
        level: 'warn',
        component: 'llm',
        data: { event: 'llm_refresh_failed', category: 'invalid_config' },
      });
      const failureLog = JSON.stringify(failureEvents.at(-1));
      expect(failureLog).not.toContain(harness.configPath);
      expect(failureLog).not.toContain('sk-main-secret');
      expect(failureLog).not.toContain('invalid yaml');

      // Invalid slot binding (systemone bound to chat) via forced admin reload also retains snapshot.
      harness.writeConfig({
        chatModel: 'model-chat-invalid',
        chatProvider: 'gate-systemone',
        mainApiKey: 'sk-main-secret-INVALID',
      });
      const repliesBeforeInvalidReload = harness.sent.length;
      await harness.sendAdmin('/reload model', 'm-invalid-reload');
      expect(harness.sent.length).toBeGreaterThan(repliesBeforeInvalidReload);
      const invalidReply = lastReply(harness);
      expect(invalidReply).toContain('模型配置刷新失败');
      expect(invalidReply).toContain('解析或校验失败');
      expect(invalidReply).not.toContain(harness.configPath);
      expect(invalidReply).not.toContain('sk-main-secret');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('json-model-b');
      const invalidWarnings = jsonLogRecords(harness.logs).filter(
        (record) =>
          (record['data'] as Record<string, unknown> | undefined)?.['event'] ===
          'llm_refresh_failed',
      );
      expect(invalidWarnings.length).toBeGreaterThanOrEqual(2);

      // Valid forced reload via /reload model updates the snapshot.
      harness.writeConfig({
        chatModel: 'model-chat-c',
        chatProvider: 'main',
        chatProtocolMode: 'tools',
        visionModel: 'model-vision-c',
        gateModel: 'model-gate-c',
        embeddingModel: 'embed-model-c',
        mainApiKey: 'sk-main-secret-CKEY',
      });
      await harness.sendAdmin('/reload model', 'm-reload-model');
      const modelReloadReply = lastReply(harness);
      expect(modelReloadReply).toContain('模型配置已刷新');
      expect(modelReloadReply).toContain('已更新');
      expect(modelReloadReply).toContain('当前无临时模型覆盖');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('model-chat-c');
      await harness.sendMention('hello-c2', 'm-5');
      expect(lastReply(harness)).toContain('reply-from:model-chat-c');

      // Bare /reload refreshes persona and model together, appending a model line when changed.
      harness.writeConfig({
        chatModel: 'model-chat-d',
        chatProvider: 'main',
        chatProtocolMode: 'tools',
        visionModel: 'model-vision-d',
        gateModel: 'model-gate-d',
        embeddingModel: 'embed-model-d',
        mainApiKey: 'sk-main-secret-DKEY',
      });
      await harness.sendAdmin('/reload', 'm-reload-all');
      const reloadAllReply = lastReply(harness);
      expect(reloadAllReply).toContain('当前未配置人格文件');
      expect(reloadAllReply).toContain('\n模型配置已刷新');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('model-chat-d');
    } finally {
      await harness.close();
    }
  });
});

describe('admin /models, /model and /reload model hot switching', () => {
  it('lists all slots, switches and resets models, rejects invalid constraints, clears social decision cache and honors admin mute', async () => {
    const harness = await createRuntimeHarness({
      socialDecisionEnabled: true,
      embeddingModel: 'embed-base',
    });
    try {
      await harness.sendAdmin('/models', 'a-models-1');
      const modelsReply = lastReply(harness);
      expect(modelsReply).toContain('[当前模型槽位 | 版本 sha256:');
      expect(modelsReply).toContain('- chat: main/model-chat-a (openai, tools)');
      expect(modelsReply).toContain('- vision: main/model-vision-a (openai)');
      expect(modelsReply).toContain('- gate: decision/model-gate-a (openai)');
      expect(modelsReply).toContain('- memory: 复用 chat -> main/model-chat-a');
      expect(modelsReply).toContain('- translate: 复用 chat -> main/model-chat-a');
      expect(modelsReply).toContain('- embedding: opencode-embed/embed-base (openai)');
      expect(modelsReply).toContain('最近刷新：');

      await harness.sendAdmin('/model', 'a-model-bare');
      expect(lastReply(harness)).toContain('[当前模型槽位 | 版本 sha256:');

      await harness.sendAdmin('/mute', 'a-mute');
      expect(lastReply(harness)).toContain('已静音本群');
      const sentBeforeMutedModels = harness.sent.length;
      await harness.sendAdmin('/models', 'a-models-muted');
      expect(harness.sent.length).toBeGreaterThan(sentBeforeMutedModels);
      expect(lastReply(harness)).toContain('[当前模型槽位 | 版本 sha256:');
      const sentBeforeMutedSwitch = harness.sent.length;
      await harness.sendAdmin('/model chat backup/model-b', 'a-switch-muted');
      expect(harness.sent.length).toBe(sentBeforeMutedSwitch);
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('model-b');
      await harness.sendAdmin('/unmute', 'a-unmute');
      expect(lastReply(harness)).toContain('已恢复本群发言');

      await harness.sendMention('hello-after-switch', 'm-1');
      expect(lastReply(harness)).toContain('reply-from:model-b');
      const backupRequest = harness.server.requests.find((request) => request.model === 'model-b');
      expect(backupRequest?.auth).toBe('Bearer sk-backup-secret-CCCC');

      await harness.sendAdmin('/model chat backup/deepseek/deepseek-v4', 'a-switch-slash');
      expect(lastReply(harness)).toContain('backup/deepseek/deepseek-v4');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('deepseek/deepseek-v4');
      await harness.sendMention('hello-slash', 'm-2');
      expect(lastReply(harness)).toContain('reply-from:deepseek/deepseek-v4');

      await harness.sendAdmin('/model embedding bge-m3', 'a-embed-switch');
      expect(lastReply(harness)).toContain('opencode-embed/bge-m3');
      await harness.sendAdmin('/models', 'a-models-override');
      expect(lastReply(harness)).toContain(
        '- embedding: opencode-embed/bge-m3 (openai) [临时覆盖]',
      );

      // Constraint rejections keep the previous slot state and never leak secrets/paths.
      await harness.sendAdmin('/model chat gate-systemone/jev-1.16', 'a-reject-systemone');
      const systemoneReply = lastReply(harness);
      expect(systemoneReply).toContain('systemone 仅支持 gate 槽位');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('deepseek/deepseek-v4');

      await harness.sendAdmin('/model embedding ant-provider/claude', 'a-reject-embedding');
      const embeddingReply = lastReply(harness);
      expect(embeddingReply).toContain('embedding 槽位仅支持 OpenAI 兼容提供方');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'embedding')
          ?.model,
      ).toBe('bge-m3');

      const repliesBeforeUsage = harness.sent.length;
      await harness.sendAdmin('/model bogus model-x', 'a-invalid-slot');
      expect(harness.sent.length).toBeGreaterThan(repliesBeforeUsage);
      expect(lastReply(harness)).toContain('用法：/models 查看槽位');
      await harness.sendAdmin('/model chat', 'a-missing-target');
      expect(lastReply(harness)).toContain('用法：/models 查看槽位');
      const invalidModelResult = jsonLogRecords(harness.logs).find(
        (record) =>
          (record['data'] as Record<string, unknown> | undefined)?.['event'] ===
            'admin_command_result' &&
          (record['data'] as Record<string, unknown> | undefined)?.['command'] === 'model' &&
          (record['data'] as Record<string, unknown> | undefined)?.['result'] === 'invalid_args',
      );
      expect(invalidModelResult).toBeDefined();
      for (const text of replyTexts(harness)) {
        expect(text).not.toContain('sk-');
        expect(text).not.toContain(harness.configPath);
      }

      // Social decision cache is cleared when gate switches.
      const trigger = makeInboundMessage({
        messageId: 'sd-trigger',
        senderUserId: 'member-2',
        text: '这个怎么选？',
      });
      const decisionRequest: SocialDecisionRequest = {
        platform: 'sim',
        groupId: GROUP_ID,
        messageId: 'sd-1',
        selfUserId: SELF_BOT_ID,
        botName: '小测',
        trigger: 'ambiguous',
        triggerMessage: trigger,
        contextMessages: [trigger],
        semanticOutput: {
          target: 'unclear',
          topicRelation: 'unrelated',
          evidenceStrength: 'weak',
          intent: 'chitchat',
          decision: 'silent',
        },
      };
      const firstDecision = await harness.runtime.speakGate.evaluateSocialDecision(decisionRequest);
      expect(firstDecision?.ok).toBe(true);
      const gateRequestsAfterFirst = harness.server.requests.filter((request) =>
        request.model.includes('gate'),
      );
      expect(gateRequestsAfterFirst.at(-1)?.model).toBe('model-gate-a');
      const cachedDecision =
        await harness.runtime.speakGate.evaluateSocialDecision(decisionRequest);
      expect(cachedDecision?.cached).toBe(true);
      expect(
        harness.server.requests.filter((request) => request.model.includes('gate')),
      ).toHaveLength(gateRequestsAfterFirst.length);

      await harness.sendAdmin('/model gate decision/model-gate-b', 'a-gate-switch');
      expect(lastReply(harness)).toContain('decision/model-gate-b');
      const uncachedDecision =
        await harness.runtime.speakGate.evaluateSocialDecision(decisionRequest);
      expect(uncachedDecision?.ok).toBe(true);
      expect(uncachedDecision?.cached).toBe(false);
      const gateModels = harness.server.requests
        .filter((request) => request.model.includes('gate'))
        .map((request) => request.model);
      expect(gateModels.at(-1)).toBe('model-gate-b');

      // Resets restore disk config, individually and globally.
      await harness.sendAdmin('/model reset embedding', 'a-reset-embedding');
      expect(lastReply(harness)).toContain('已清除 embedding 槽位的临时模型覆盖');
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'embedding')
          ?.model,
      ).toBe('embed-base');
      await harness.sendAdmin('/model reset', 'a-reset-all');
      expect(lastReply(harness)).toContain('已清除全部槽位的临时模型覆盖');
      const resetStatus = harness.runtime.getLlmStatusSummary();
      expect(resetStatus.slots.find((slot) => slot.slot === 'chat')?.model).toBe('model-chat-a');
      expect(resetStatus.slots.find((slot) => slot.slot === 'gate')?.model).toBe('model-gate-a');
      expect(resetStatus.slots.every((slot) => slot.overridden === false)).toBe(true);
      await harness.sendMention('hello-after-reset', 'm-3');
      expect(lastReply(harness)).toContain('reply-from:model-chat-a');
    } finally {
      await harness.close();
    }
  });
});

describe('model hot switch permission and isolation', () => {
  it('never switches or replies for non-admins, bots, known bots, history backfill, self messages or duplicate messageIds', async () => {
    const harness = await createRuntimeHarness({ embeddingModel: 'embed-base' });
    try {
      await harness.emit(
        makeInboundMessage({
          messageId: 'p-nonadmin',
          senderUserId: 'member-1',
          text: '/model chat backup/evil-model',
        }),
        false,
      );
      expect(harness.sent).toHaveLength(0);
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('model-chat-a');

      await harness.emit(
        makeInboundMessage({
          messageId: 'p-bot',
          senderUserId: ADMIN_USER_ID,
          isBot: true,
          text: '/model chat backup/evil-bot',
        }),
        false,
      );
      expect(harness.sent).toHaveLength(0);

      await harness.emit(
        makeInboundMessage({
          messageId: 'p-known-bot',
          senderUserId: 'known-bot-1',
          text: '/model chat backup/evil-known',
        }),
        false,
      );
      expect(harness.sent).toHaveLength(0);

      await harness.emit(
        makeInboundMessage({
          messageId: 'p-backfill',
          senderUserId: ADMIN_USER_ID,
          isHistoryBackfill: true,
          text: '/model chat backup/evil-backfill',
        }),
        false,
      );
      expect(harness.sent).toHaveLength(0);

      await harness.emit(
        makeInboundMessage({
          messageId: 'p-self',
          senderUserId: SELF_BOT_ID,
          isSelf: true,
          text: '/model chat backup/evil-self',
        }),
        false,
      );
      expect(harness.sent).toHaveLength(0);
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('model-chat-a');

      // Duplicate messageId: the first delivery switches once, the duplicate does nothing.
      await harness.sendAdmin('/model chat backup/first-model', 'p-duplicate');
      expect(harness.sent).toHaveLength(1);
      expect(lastReply(harness)).toContain('backup/first-model');
      await harness.emit(
        makeInboundMessage({
          messageId: 'p-duplicate',
          senderUserId: ADMIN_USER_ID,
          text: '/model chat backup/second-model',
        }),
        false,
      );
      expect(harness.sent).toHaveLength(1);
      expect(
        harness.runtime.getLlmStatusSummary().slots.find((slot) => slot.slot === 'chat')?.model,
      ).toBe('first-model');
    } finally {
      await harness.close();
    }
  });
});
