import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { QqbotAdapter } from '../src/adapters/qqbot/index.js';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  createDefaultHumanizeConfig,
  DEFAULT_HUMANIZE_CONFIG,
  loadConfig,
  type AppConfig,
} from '../src/config/index.js';
import type {
  AdapterEvent,
  AdapterEventHandler,
  SendMessageResult,
  SendPolicy,
  Unsubscribe,
} from '../src/core/adapter.js';
import { parseAdminCommand } from '../src/core/admin.js';
import { extractPlainText, type OutgoingMessage } from '../src/core/events.js';
import { computeTypingDelayMs, humanizeReplies, isAiHelpReplyText } from '../src/core/humanize.js';
import { isAiHelpReplyText as isAiHelpReplyTextFromIndex } from '../src/core/index.js';
import type { SessionLogEntry } from '../src/core/session.js';
import type { LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;
const SIM_GROUP_ID = 'group-a';
const SIM_SELF_BOT_ID = 'sim-bot';
const SIM_ADMIN_USER_ID = 'admin-1';
const QQBOT_GROUP_ID = 'group-qq';
const QQBOT_ADMIN_USER_ID = 'admin_openid_123';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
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

function makeToolReply(text: string): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: 'call-send-messages',
        name: 'send_messages',
        arguments: {
          messages: [{ text }],
        },
      },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
  };
}

class FakeReplyLlmClient implements LlmClient {
  readonly provider = 'fake-delay-reload';
  readonly kind = 'openai' as const;
  readonly model = 'fake-chat';

  constructor(private readonly replyText: () => string = () => '好的') {}

  chat(): Promise<LlmChatResponse> {
    return Promise.resolve(makeToolReply(this.replyText()));
  }
}

interface ConfigFileOptions {
  readonly dataDir: string;
  readonly allowlist: readonly string[];
  readonly adminUsers: readonly { readonly platform: 'sim' | 'qqbot'; readonly userId: string }[];
  readonly adapter?: 'sim' | 'qqbot';
  readonly humanize?: Partial<AppConfig['humanize']>;
  readonly readAllMessages?: boolean;
  readonly loggingFormat?: 'pretty' | 'json';
}

function buildConfigYaml(options: ConfigFileOptions): string {
  const tier = {
    allowNonMention: false,
    baseProbability: 0,
    debounceMs: 0,
    maxCoalesceMs: 0,
  };
  const humanize = {
    ...createDefaultHumanizeConfig(),
    ...options.humanize,
  };
  return stringifyYaml({
    adapter: options.adapter ?? 'sim',
    llm: {
      providers: [
        {
          name: 'fake-delay-reload',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
        },
      ],
      slots: {
        chat: { provider: 'fake-delay-reload', model: 'fake-chat' },
        vision: { provider: 'fake-delay-reload', model: 'fake-vision' },
      },
    },
    store: { dataDir: options.dataDir },
    groups: { allowlist: [...options.allowlist] },
    persona: { file: null },
    admin: {
      users: options.adminUsers.map((user) => ({ ...user })),
      commandPrefix: '/',
    },
    logging: {
      level: 'debug',
      format: options.loggingFormat ?? 'json',
      timestamp: 'off',
    },
    budget: { dailyTokens: 500_000, perGroupDailyTokens: 500_000 },
    send: { accountPerMinute: 1_000, groupPerMinute: 1_000, dailyMaxMessages: 10_000 },
    humanize,
    qqbot: { readAllMessages: options.readAllMessages ?? false },
    behavior: {
      knownBotIds: [],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: 16,
      tiers: { quiet: tier, normal: tier, lively: tier },
    },
    media: { enabled: false },
    memory: { enabled: false, profiles: { enabled: false } },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  });
}

function writeConfigFile(configPath: string, options: ConfigFileOptions): void {
  writeFileSync(configPath, buildConfigYaml(options), 'utf8');
}

function loadConfigFromFile(configPath: string, cwd: string): AppConfig {
  return loadConfig({
    configPath,
    cwd,
    env: {},
    platform: 'linux',
    homeDir: '/home/tester',
  }).config;
}

function makeSimConfigOptions(
  dataDir: string,
  overrides: {
    readonly humanize?: Partial<AppConfig['humanize']>;
    readonly readAllMessages?: boolean;
  } = {},
): ConfigFileOptions {
  const humanizeDefaults = createDefaultHumanizeConfig();
  const zeroFirst = overrides.humanize?.firstDelayBaseMs ?? 200;
  return {
    dataDir,
    allowlist: [SIM_GROUP_ID],
    adminUsers: [{ platform: 'sim', userId: SIM_ADMIN_USER_ID }],
    adapter: 'sim',
    loggingFormat: 'pretty',
    humanize: {
      ...humanizeDefaults,
      enableSplit: false,
      firstDelayBaseMs: zeroFirst,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: zeroFirst,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      mediaDelayMs: 100,
      skipDelayForHelpReplies: true,
      helpReplyMinChars: 60,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
      dedupRecentCount: 0,
      ...overrides.humanize,
    },
    ...(overrides.readAllMessages !== undefined
      ? { readAllMessages: overrides.readAllMessages }
      : {}),
  };
}

function makeQqbotConfigOptions(
  dataDir: string,
  overrides: { readonly humanize?: Partial<AppConfig['humanize']> } = {},
): ConfigFileOptions {
  return {
    dataDir,
    allowlist: [QQBOT_GROUP_ID],
    adminUsers: [{ platform: 'qqbot', userId: QQBOT_ADMIN_USER_ID }],
    adapter: 'sim',
    loggingFormat: 'pretty',
    humanize: {
      enableSplit: false,
      firstDelayBaseMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayMaxMs: 0,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
      dedupRecentCount: 0,
      ...overrides.humanize,
    },
    readAllMessages: false,
  };
}

interface SimHarness {
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly clock: ManualClock;
  readonly configPath: string;
  readonly configOptions: ConfigFileOptions;
  readonly sent: Array<{ readonly groupId: string; readonly text: string }>;
  readonly logs: string[];
  readonly sessionLogs: SessionLogEntry[];
  writeConfig(overrides: { readonly humanize?: Partial<AppConfig['humanize']> }): void;
  writeRawConfig(content: string): void;
  sendMention(text: string, messageId: string): Promise<void>;
  sendAdmin(text: string, messageId: string): Promise<void>;
  lastTypingDelayMs(): number;
  close(): Promise<void>;
}

async function pumpForReply(
  harness: { readonly runtime: BotRuntime; readonly clock: ManualClock },
  predicate: () => boolean,
  description: string,
): Promise<void> {
  for (let round = 0; round < 120; round += 1) {
    await harness.runtime.flushEvents();
    await harness.clock.advanceBy(250);
    await harness.runtime.flushEvents();
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function createSimHarness(): Promise<SimHarness> {
  const dir = createTempDir('ir1s-delay-sim-');
  const dataDir = path.join(dir, 'data');
  const configPath = path.join(dir, 'config.yaml');
  const configOptions = makeSimConfigOptions(dataDir);
  writeConfigFile(configPath, configOptions);
  const config = loadConfigFromFile(configPath, dir);
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const sent: Array<{ readonly groupId: string; readonly text: string }> = [];
  const logs: string[] = [];
  const sessionLogs: SessionLogEntry[] = [];
  const adapter = new SimAdapter({
    groupId: SIM_GROUP_ID,
    botUserId: SIM_SELF_BOT_ID,
    botNickname: '小测',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (groupId, message) => {
      sent.push({ groupId, text: extractPlainText(message.segments) });
      return 'confirm';
    },
  });
  const runtime = await BotRuntime.create({
    config,
    adapter,
    store,
    clock,
    llmClient: new FakeReplyLlmClient(),
    random: () => 0.1,
    logWriter: (line) => logs.push(line),
    onSessionLog: (entry) => sessionLogs.push(entry),
    configReloadSource: {
      configPath,
      cwd: dir,
      env: {},
      platform: 'linux',
      homeDir: '/home/tester',
    },
  });
  await runtime.start();
  const harness: SimHarness = {
    runtime,
    adapter,
    clock,
    configPath,
    configOptions,
    sent,
    logs,
    sessionLogs,
    writeConfig(overrides) {
      writeConfigFile(configPath, makeSimConfigOptions(dataDir, overrides));
    },
    writeRawConfig(content) {
      writeFileSync(configPath, content, 'utf8');
    },
    async sendMention(text, messageId) {
      const sentBefore = sent.length;
      await adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: SIM_GROUP_ID,
          messageId,
          sender: { userId: 'member-1', nickname: '群友' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: SIM_SELF_BOT_ID, name: '小测' },
            { type: 'text', text: ` ${text}` },
          ],
          isSelf: false,
        },
      });
      await pumpForReply(harness, () => sent.length > sentBefore, `reply for ${messageId}`);
    },
    async sendAdmin(text, messageId) {
      const sentBefore = sent.length;
      await adapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: SIM_GROUP_ID,
          messageId,
          sender: { userId: SIM_ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text }],
          isSelf: false,
        },
      });
      await pumpForReply(harness, () => sent.length > sentBefore, `admin reply for ${messageId}`);
    },
    lastTypingDelayMs() {
      const entry = sessionLogs.filter((log) => log.kind === 'typing_scheduled').at(-1);
      const value = entry?.data?.['delayMs'];
      return typeof value === 'number' ? value : -1;
    },
    async close() {
      await runtime.stop();
      await store.close();
    },
  };
  return harness;
}

class OfflineQqbotAdapter extends QqbotAdapter {
  private readonly testHandlers: Set<AdapterEventHandler> = new Set();
  private readonly sentMessages: Array<{
    readonly groupId: string;
    readonly outgoing: OutgoingMessage;
  }> = [];
  private sentSeq = 0;

  constructor(options: ConstructorParameters<typeof QqbotAdapter>[0]) {
    super(options);
  }

  override start(): Promise<void> {
    return Promise.resolve();
  }

  override stop(): Promise<void> {
    this.testHandlers.clear();
    return Promise.resolve();
  }

  override onEvent(handler: AdapterEventHandler): Unsubscribe {
    this.testHandlers.add(handler);
    return () => {
      this.testHandlers.delete(handler);
    };
  }

  override getSendPolicy(): SendPolicy {
    return { mode: 'free' };
  }

  override sendGroupMessage(groupId: string, message: OutgoingMessage): Promise<SendMessageResult> {
    this.sentSeq += 1;
    this.sentMessages.push({ groupId, outgoing: message });
    return Promise.resolve({
      status: 'confirmed',
      messageId: `qqbot-sent-${this.sentSeq}`,
      timestamp: BASE_TIME,
    });
  }

  async emitForTest(event: AdapterEvent): Promise<void> {
    for (const handler of this.testHandlers) {
      await handler(event);
    }
  }

  sentTexts(): string[] {
    return this.sentMessages.map((entry) => extractPlainText(entry.outgoing.segments));
  }
}

interface QqbotHarness {
  readonly runtime: BotRuntime;
  readonly adapter: OfflineQqbotAdapter;
  readonly clock: ManualClock;
  readonly configPath: string;
  readonly logs: string[];
  writeConfig(readAllMessages: boolean): void;
  writeRawConfig(content: string): void;
  emitTrigger(messageId: string): Promise<void>;
  sendAdmin(text: string, messageId: string): Promise<void>;
  close(): Promise<void>;
}

async function createQqbotHarness(): Promise<QqbotHarness> {
  const dir = createTempDir('ir1s-delay-qqbot-');
  const dataDir = path.join(dir, 'data');
  const configPath = path.join(dir, 'config.yaml');
  const baseOptions = makeQqbotConfigOptions(dataDir);
  writeConfigFile(configPath, baseOptions);
  const config = loadConfigFromFile(configPath, dir);
  const clock = new ManualClock(BASE_TIME);
  const store = await SqliteStore.open({ path: ':memory:' });
  const logs: string[] = [];
  const adapter = new OfflineQqbotAdapter({
    appId: 'qq-test-app',
    clientSecretForTests: 'offline-secret',
    readAllMessages: false,
    allowAllGroups: false,
  });
  const runtime = await BotRuntime.create({
    config,
    adapter,
    store,
    clock,
    llmClient: new FakeReplyLlmClient(),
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
  const harness: QqbotHarness = {
    runtime,
    adapter,
    clock,
    configPath,
    logs,
    writeConfig(readAllMessages) {
      writeConfigFile(configPath, { ...makeQqbotConfigOptions(dataDir), readAllMessages });
    },
    writeRawConfig(content) {
      writeFileSync(configPath, content, 'utf8');
    },
    async emitTrigger(messageId) {
      await adapter.emitForTest({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: QQBOT_GROUP_ID,
          messageId,
          sender: { userId: 'member_openid_1', nickname: '群友' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '随便聊聊' }],
          isSelf: false,
        },
      });
      await runtime.flushEvents();
      await clock.advanceBy(0);
      await runtime.flushEvents();
    },
    async sendAdmin(text, messageId) {
      const sentBefore = adapter.sentTexts().length;
      await adapter.emitForTest({
        type: 'message.created',
        message: {
          platform: 'qqbot',
          groupId: QQBOT_GROUP_ID,
          messageId,
          sender: { userId: QQBOT_ADMIN_USER_ID, nickname: '管理员' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text }],
          isSelf: false,
        },
      });
      await pumpForReply(
        { runtime, clock },
        () => adapter.sentTexts().length > sentBefore,
        `qqbot admin reply for ${messageId}`,
      );
    },
    async close() {
      await runtime.stop();
      await store.close();
    },
  };
  return harness;
}

describe('halved humanize defaults and AI help reply detection', () => {
  it('halves all seven default typing and media delays and adds help-skip defaults', () => {
    const expected = {
      firstDelayBaseMs: 175,
      firstDelayPerCharMs: 12.5,
      firstDelayMaxMs: 750,
      nextDelayBaseMs: 300,
      nextDelayPerCharMs: 32.5,
      nextDelayMaxMs: 2250,
      mediaDelayMs: 500,
      skipDelayForHelpReplies: true,
      helpReplyMinChars: 60,
    };
    expect(DEFAULT_HUMANIZE_CONFIG).toMatchObject(expected);
    const cfg = createDefaultHumanizeConfig();
    expect(cfg).toMatchObject(expected);
    expect(computeTypingDelayMs({ index: 0, isMediaOnly: true }, cfg)).toBe(500);
    expect(computeTypingDelayMs({ index: 0, text: '字'.repeat(300) }, cfg)).toBe(750);
    expect(computeTypingDelayMs({ index: 1, text: '字'.repeat(300) }, cfg)).toBe(2250);
  });

  it('classifies clear AI help/structured replies and rejects long casual single-paragraph chat', () => {
    const fencedCode = [
      '```ts',
      'const answer = 42;',
      'console.log(answer);',
      'export default answer;',
      '```',
    ].join('\n');
    const inlineCode =
      '先执行 `npm run typecheck` 然后执行 `npm test` 最后把输出结果和终端里看到的全部内容一起发给我看看有没有问题顺便说下电脑型号。';
    const bulletList = [
      '- 先检查电源线和插座是否接触良好并确认插头没有松动',
      '- 再确认设备开关确实已经打开并且指示灯正常亮起',
      '- 最后观察几分钟看看有没有其他变化并记录屏幕提示内容',
    ].join('\n');
    const inlineNumbered =
      '这个东西可以很简单的处理 1. 打开设置页面找到对应的那一项 2. 修改完成之后保存并重新启动一下程序看看效果并确认结果是否符合预期。';
    const heading = [
      '## 一个比较长的标题说明',
      '',
      '这里是一段用来凑够字数的详细说明文字，内容普通但没有其他特殊符号。后面再补一句更长的普通说明让它稳定超过阈值。',
    ].join('\n');
    const multiline = [
      '今天下午阳光很不错，我们沿着河边慢慢走了一段路，聊了很多小时候的趣事。',
      '路过小店时买了两杯热奶茶，坐在长椅上看了会儿来往的行人。',
      '傍晚回家的时候天边云彩特别好看，整个人心情都轻松了不少。',
    ].join('\n');
    const discourse =
      '这个问题之前我也遇到过，建议先看看配置文件里的参数有没有写错，然后检查命令行输出和异常日志，通常就能定位原因了再动手处理。';

    expect(isAiHelpReplyText(fencedCode)).toBe(true);
    expect(isAiHelpReplyText(inlineCode)).toBe(true);
    expect(isAiHelpReplyText(bulletList)).toBe(true);
    expect(isAiHelpReplyText(inlineNumbered)).toBe(true);
    expect(isAiHelpReplyText(heading)).toBe(true);
    expect(isAiHelpReplyText(multiline)).toBe(true);
    expect(isAiHelpReplyText(discourse)).toBe(true);
    expect(isAiHelpReplyTextFromIndex).toBe(isAiHelpReplyText);

    // Short help-like replies stay below threshold even with code/list signals.
    expect(isAiHelpReplyText('```ts\nlet a = 1;\n```')).toBe(false);
    expect(isAiHelpReplyText('- 一\n- 二')).toBe(false);

    // Negative guard: long casual single-paragraph banter without structure/help cues.
    const haha = '哈哈'.repeat(40);
    const longCasual = '字'.repeat(300);
    const gossip = '今天中午吃了火锅然后和同事聊了半天周末去哪玩最后决定去公园散步顺便买杯奶茶';
    expect(isAiHelpReplyText(haha)).toBe(false);
    expect(isAiHelpReplyText(longCasual)).toBe(false);
    expect(isAiHelpReplyText(gossip.repeat(2))).toBe(false);
  });

  it('returns zero typing delay for long help replies (including split turns) and restores delay when disabled', () => {
    const cfg = createDefaultHumanizeConfig();
    const helpAnswer =
      '这个问题可以按下面的方法排查，先检查配置文件里的参数和命令行输出是否一致。然后确认环境变量有没有写错并观察异常日志里的具体报错。最后把完整日志贴出来方便继续定位原因。';
    const haha = '哈哈'.repeat(40);

    expect(isAiHelpReplyText(helpAnswer)).toBe(true);
    expect(computeTypingDelayMs({ index: 0, text: helpAnswer }, cfg)).toBe(0);
    expect(
      computeTypingDelayMs(
        { index: 0, text: helpAnswer },
        { ...cfg, skipDelayForHelpReplies: false },
      ),
    ).toBeGreaterThan(0);
    expect(computeTypingDelayMs({ index: 0, text: haha }, cfg)).toBeGreaterThan(0);
    expect(computeTypingDelayMs({ index: 0, text: haha, skipTypingDelay: true }, cfg)).toBe(0);
    expect(computeTypingDelayMs({ index: 0, isMediaOnly: true, skipTypingDelay: true }, cfg)).toBe(
      500,
    );

    const helpOut = humanizeReplies({
      items: [{ text: helpAnswer }],
      config: cfg,
      validationContext: { platform: 'sim', groupId: SIM_GROUP_ID, selfUserId: SIM_SELF_BOT_ID },
    });
    expect(helpOut.policyRejected).toBe(false);
    expect(helpOut.segments.length).toBeGreaterThanOrEqual(2);
    expect(helpOut.segments.every((segment) => segment.delayMs === 0)).toBe(true);
    expect(helpOut.totalDelayMs).toBe(0);

    const disabledOut = humanizeReplies({
      items: [{ text: helpAnswer }],
      config: { ...cfg, skipDelayForHelpReplies: false },
      validationContext: { platform: 'sim', groupId: SIM_GROUP_ID, selfUserId: SIM_SELF_BOT_ID },
    });
    expect(disabledOut.segments.length).toBeGreaterThanOrEqual(2);
    expect(disabledOut.segments.every((segment) => (segment.delayMs ?? 0) > 0)).toBe(true);
    expect(disabledOut.totalDelayMs).toBeGreaterThan(0);

    const casualOut = humanizeReplies({
      items: [{ text: haha }],
      config: cfg,
      validationContext: { platform: 'sim', groupId: SIM_GROUP_ID, selfUserId: SIM_SELF_BOT_ID },
    });
    expect(casualOut.policyRejected).toBe(false);
    expect(casualOut.segments).toHaveLength(1);
    expect(casualOut.segments[0]?.delayMs).toBeGreaterThan(0);
  });
});

describe('QqbotAdapter readAllMessages and /reload config parsing', () => {
  it('updates capabilities.canReadAllMessages live and reports whether the value changed', () => {
    const adapter = new QqbotAdapter({
      appId: 'qq-test-app',
      clientSecretForTests: 'offline-secret',
      readAllMessages: false,
    });
    expect(adapter.capabilities.canReadAllMessages).toBe(false);
    expect(adapter.isReadAllMessagesEnabled()).toBe(false);
    expect(adapter.setReadAllMessages(true)).toBe(true);
    expect(adapter.capabilities.canReadAllMessages).toBe(true);
    expect(adapter.isReadAllMessagesEnabled()).toBe(true);
    expect(adapter.setReadAllMessages(true)).toBe(false);
    expect(adapter.setReadAllMessages(false)).toBe(true);
    expect(adapter.capabilities.canReadAllMessages).toBe(false);
    expect(adapter.isReadAllMessagesEnabled()).toBe(false);
  });

  it('parses /reload config alongside existing reload targets', () => {
    expect(parseAdminCommand('/reload config')).toEqual({ kind: 'reload', target: 'config' });
    expect(parseAdminCommand('/RELOAD CONFIG')).toEqual({ kind: 'reload', target: 'config' });
    expect(parseAdminCommand('/reload model')).toEqual({ kind: 'reload', target: 'model' });
    expect(parseAdminCommand('/reload persona')).toEqual({ kind: 'reload', target: 'persona' });
    expect(parseAdminCommand('/reload config extra')).toEqual({
      kind: 'reload',
      invalidArgs: true,
    });
  });
});

describe('runtime config hot reload for humanize delays', () => {
  it('auto-reloads via stat, applies /reload config and /reload, and keeps previous values on invalid config', async () => {
    const harness = await createSimHarness();
    try {
      await harness.sendMention('hello-1', 'm-1');
      expect(harness.lastTypingDelayMs()).toBe(200);

      harness.writeConfig({ humanize: { firstDelayBaseMs: 40, firstDelayMaxMs: 40 } });
      await harness.sendMention('hello-2', 'm-2');
      expect(harness.lastTypingDelayMs()).toBe(40);
      expect(harness.logs.join('\n')).toContain(
        '[runtime][config] 运行配置已热重载 (file_reload): humanize',
      );

      harness.writeConfig({ humanize: { firstDelayBaseMs: 55, firstDelayMaxMs: 55 } });
      await harness.sendAdmin('/reload config', 'a-1');
      expect(harness.sent.at(-1)?.text).toContain('运行配置已刷新');
      expect(harness.sent.at(-1)?.text).toContain('humanize');
      await harness.sendMention('hello-3', 'm-3');
      expect(harness.lastTypingDelayMs()).toBe(55);

      await harness.sendAdmin('/reload config', 'a-2');
      expect(harness.sent.at(-1)?.text).toContain('内容未变化');

      harness.writeConfig({ humanize: { firstDelayBaseMs: 77, firstDelayMaxMs: 77 } });
      await harness.sendAdmin('/reload', 'a-3');
      expect(harness.sent.at(-1)?.text).toContain('当前未配置人格文件');
      expect(harness.sent.at(-1)?.text).toContain('\n运行配置已刷新：humanize。');
      await harness.sendMention('hello-4', 'm-4');
      expect(harness.lastTypingDelayMs()).toBe(77);

      harness.writeRawConfig('llm: [this is invalid yaml for delay hot reload test\n');
      await harness.sendMention('hello-invalid', 'm-5');
      expect(harness.lastTypingDelayMs()).toBe(77);
      await harness.sendAdmin('/reload config', 'a-4');
      expect(harness.sent.at(-1)?.text).toContain('运行配置刷新失败');
      expect(harness.sent.at(-1)?.text).toContain('解析或校验失败');
      expect(harness.lastTypingDelayMs()).toBe(77);

      harness.writeConfig({ humanize: { firstDelayBaseMs: 12, firstDelayMaxMs: 12 } });
      await harness.sendAdmin('/reload config', 'a-5');
      expect(harness.sent.at(-1)?.text).toContain('已更新');
      await harness.sendMention('hello-6', 'm-6');
      expect(harness.lastTypingDelayMs()).toBe(12);
    } finally {
      await harness.close();
    }
  });
});

describe('runtime config hot reload for qqbot.readAllMessages', () => {
  it('reflects false -> true -> false on QqbotAdapter capabilities via auto stat and admin reloads', async () => {
    const harness = await createQqbotHarness();
    try {
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(false);

      harness.writeConfig(true);
      await harness.emitTrigger('q-trigger-1');
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(true);
      expect(harness.adapter.isReadAllMessagesEnabled()).toBe(true);
      const logsAfterEnable = harness.logs.join('\n');
      expect(logsAfterEnable).toContain(
        '[runtime][config] 运行配置已热重载 (file_reload): qqbot.readAllMessages, readAllMessages=true',
      );

      harness.writeConfig(false);
      await harness.emitTrigger('q-trigger-2');
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(false);
      expect(harness.logs.join('\n')).toContain(
        '[runtime][config] 运行配置已热重载 (file_reload): qqbot.readAllMessages, readAllMessages=false',
      );

      harness.writeConfig(true);
      await harness.sendAdmin('/reload config', 'q-admin-1');
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(true);
      expect(harness.adapter.sentTexts().at(-1)).toContain('运行配置已刷新');
      expect(harness.adapter.sentTexts().at(-1)).toContain('qqbot.readAllMessages');

      harness.writeConfig(false);
      await harness.sendAdmin('/reload', 'q-admin-2');
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(false);
      expect(harness.adapter.sentTexts().at(-1)).toContain(
        '\n运行配置已刷新：qqbot.readAllMessages。',
      );

      harness.writeConfig(true);
      await harness.sendAdmin('/reload config', 'q-admin-3');
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(true);
      harness.writeRawConfig('llm: [invalid yaml for qqbot config reload test\n');
      await harness.sendAdmin('/reload config', 'q-admin-4');
      expect(harness.adapter.sentTexts().at(-1)).toContain('运行配置刷新失败');
      expect(harness.adapter.capabilities.canReadAllMessages).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
