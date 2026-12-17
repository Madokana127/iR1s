import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock, SimAdapter, loadJsonlScriptFile } from '../src/adapters/sim/index.js';
import { runBotCommand } from '../src/cli/run.js';
import { runSimLlm } from '../src/cli/sim.js';
import {
  APP_NAME,
  APP_SLUG,
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultBudgetConfig,
  createDefaultHumanizeConfig,
  createDefaultToolsConfig,
  loadConfig,
  type AppConfig,
} from '../src/config/index.js';
import { AdminCommandHandler } from '../src/core/admin.js';
import { BudgetLedger } from '../src/core/budget.js';
import type { ResponderTurnRecord } from '../src/core/responder.js';
import type { SessionLogEntry } from '../src/core/session.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import {
  createLlmClientForSlot,
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import { BotRuntime, formatVerboseSessionLog } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';
import {
  ToolAuditLogger,
  ToolRegistry,
  createDemoBuiltinToolProvider,
  type ToolOutput,
} from '../src/tools/index.js';

const BASE_TIME = 1_765_000_000_000;

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-e2e-`)));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

class FakeLlmClient implements LlmClient {
  public readonly provider = 'fake-e2e';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';
  public readonly requests: LlmChatRequest[] = [];
  private readonly handler: (
    request: LlmChatRequest,
    callIndex: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler: (
      request: LlmChatRequest,
      callIndex: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler;
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return this.handler(request, this.requests.length);
  }
}

const activeServers: Array<{ close: () => Promise<void> }> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server !== undefined) {
      await server.close();
    }
  }
});

async function startFakeOpenAiServer(
  handler: (bodyJson: Record<string, unknown>, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer((rawReq: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    rawReq.on('data', (chunk: Buffer) => chunks.push(chunk));
    rawReq.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      handler(parsed, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as AddressInfo;
  activeServers.push({
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  });
  return `http://127.0.0.1:${address.port}/v1`;
}

function buildTestConfig(dataDir: string, overrides?: Partial<AppConfig>): AppConfig {
  const base = createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'fake-e2e',
          kind: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-runtime-secret-must-not-leak',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-e2e', model: 'fake-chat' },
        vision: { provider: 'fake-e2e', model: 'fake-vision' },
      },
    },
    store: { dataDir },
    groups: { allowlist: ['eval-group', 'g-admin'] },
    behavior: {
      mentionDebounceMs: 400,
      cooldownMs: 3_000,
      tiers: {
        quiet: { allowNonMention: true, baseProbability: 0, debounceMs: 500, maxCoalesceMs: 1000 },
        normal: { allowNonMention: true, baseProbability: 1, debounceMs: 500, maxCoalesceMs: 1000 },
        lively: { allowNonMention: true, baseProbability: 1, debounceMs: 500, maxCoalesceMs: 1000 },
      },
    },
    humanize: {
      firstDelayBaseMs: 200,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 200,
      nextDelayBaseMs: 400,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 400,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenMentioned: 0,
    },
    admin: {
      users: [{ platform: 'sim', userId: 'sim-user-admin' }],
      commandPrefix: '/',
    },
    send: {
      accountPerMinute: 60,
      groupPerMinute: 60,
      safeMode: false,
      pauseOnRateLimitMs: 60_000,
    },
  });
  return { ...base, ...overrides };
}

describe('Runtime wiring & sim E2E (M1-6)', () => {
  it('replays examples/sim-eval.jsonl end-to-end with verbose traces, store persistence, and default builtin persona', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const outputs: string[] = [];
      const verboseLines: string[] = [];
      const scriptEntries = await loadJsonlScriptFile(path.resolve('examples/sim-eval.jsonl'));

      const config = buildTestConfig(temp.dir);
      const adapter = new SimAdapter({
        groupId: 'eval-group',
        botNickname: DEFAULT_PERSONA.name,
        extraBotMentions: [DEFAULT_PERSONA.name],
        showMessageIndex: true,
        clock,
        enableStdin: false,
        output: (line) => outputs.push(line),
      });

      const fakeLlm = new FakeLlmClient((req) => {
        const userMsg = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
        if (userMsg.includes('财务报销单号')) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'call_silent',
                name: 'stay_silent',
                arguments: { reason: '群友内部约明天对接报销，不用插话' },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 150, outputTokens: 120, totalTokens: 270 },
          };
        }
        if (userMsg.includes('省事呀') || userMsg.includes('嗓子有点冒烟')) {
          return {
            text: '',
            toolCalls: [
              {
                id: 'call_reply',
                name: 'send_messages',
                arguments: {
                  messages: [
                    { text: '煮个清汤番茄鸡蛋面最省事' },
                    { text: '嗓子不舒服刚好喝点热汤' },
                  ],
                },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 180, outputTokens: 165, totalTokens: 345 },
          };
        }
        return {
          text: '',
          toolCalls: [
            { id: 'c_chat', name: 'stay_silent', arguments: { reason: '先看看大家聊啥' } },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 80, totalTokens: 180 },
        };
      });

      // Deterministic RNG: 0.9 skips non-mention probability? No, baseProbability=1 for normal,
      // and we want first casual chatter to either speak or stay silent, mention to reply, and unrelated to stay silent.
      const runtime = await BotRuntime.create({
        config,
        adapter,
        llmClient: fakeLlm,
        clock,
        random: () => 0.1,
        verbose: true,
        showInboundSequence: true,
        logWriter: (line) => verboseLines.push(line),
      });

      expect(runtime.persona.name).toBe(APP_NAME);
      expect(runtime.persona.source).toBe('builtin');

      await runtime.start();
      const replayPromise = adapter.replayScript(scriptEntries);
      await clock.runAll();
      await replayPromise;
      await runtime.flushEvents();

      // Verify inbound + outbound messages persisted into SQLite Store
      const stored = await runtime.store.recentMessages('eval-group', 50, 'sim');
      const inboundCount = stored.filter((m) => !m.isSelf).length;
      const botReplies = stored.filter((m) => m.isSelf);
      expect(inboundCount).toBe(scriptEntries.length);
      expect(botReplies).toHaveLength(2);
      expect(outputs).toHaveLength(2);
      expect(outputs[0]).toContain('煮个清汤番茄鸡蛋面最省事');
      expect(outputs[1]).toContain('嗓子不舒服刚好喝点热汤');

      // Verbose traces cover gate reasons, silence with reason, typing delays, and never leak secrets
      const combinedLogs = verboseLines.join('\n');
      expect(combinedLogs).toContain('[verbose][gate][eval-group]');
      expect(combinedLogs).toContain('被点名(@/引用)');
      expect(combinedLogs).toContain('结局=保持沉默');
      expect(combinedLogs).toContain('群友内部约明天对接报销，不用插话');
      expect(combinedLogs).toContain('打字延迟 200ms');
      expect(combinedLogs).toContain('打字延迟 400ms');
      expect(combinedLogs).not.toContain('sk-runtime-secret-must-not-leak');

      await runtime.stop();
      expect(clock.pendingCount).toBe(0);
    } finally {
      temp.cleanup();
    }
  });

  it('executes deterministic admin commands without calling LLM, invalidates pending plans on /mute, and preserves daily usage across restarts', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(BASE_TIME);

    try {
      const config = buildTestConfig(temp.dir, {
        budget: {
          ...createDefaultBudgetConfig(),
          dailyTokens: 100_000,
          perGroupDailyTokens: 50_000,
          reservedForMentionsRatio: 0.2,
          inputReserveMultiplier: 1.25,
          degradeAction: 'silent',
          fixedDegradeReply: '休息一会',
          fixedReplyCooldownMs: 300_000,
          dayResetOffsetMinutes: 480,
        },
      });

      const outputs1: string[] = [];
      const adapter1 = new SimAdapter({
        groupId: 'g-admin',
        botNickname: DEFAULT_PERSONA.name,
        clock,
        enableStdin: false,
        output: (line) => outputs1.push(line),
      });

      const llm1 = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'c1',
            name: 'send_messages',
            arguments: { messages: [{ text: '正常回应一下' }] },
          },
        ],
        stopReason: 'tool_use',
        usage: { inputTokens: 200, outputTokens: 150, totalTokens: 350 },
      }));

      const runtime1 = await BotRuntime.create({
        config,
        adapter: adapter1,
        llmClient: llm1,
        clock,
        random: () => 0.1,
        verbose: true,
        logWriter: () => undefined,
      });
      await runtime1.start();

      // 1) Normal mention triggers 1 LLM call (350 tokens)
      await adapter1.pushInputLine('小明: @bot 帮我看看');
      await clock.advanceBy(400);
      expect(llm1.requests).toHaveLength(1);
      await clock.advanceBy(200);
      expect(outputs1.some((line) => line.includes('正常回应一下'))).toBe(true);

      // 2) Unauthorized user trying /usage or /mute is rejected without calling LLM or muting
      await adapter1.pushInputLine('路人: /usage');
      await adapter1.pushInputLine('路人: /mute');
      await runtime1.flushEvents();
      expect(llm1.requests).toHaveLength(1);
      expect(runtime1.sessionManager.getSession('g-admin')?.getSnapshot().sendable).toBe(true);

      // 3) Admin (by stable platform+userId, even with any nickname) runs /usage & /activity without LLM
      await adapter1.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g-admin',
          messageId: 'admin-cmd-usage',
          sender: { userId: 'sim-user-admin', nickname: '伪装昵称' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/usage' }],
          isSelf: false,
        },
      });
      await runtime1.flushEvents();
      expect(llm1.requests).toHaveLength(1);
      expect(
        outputs1.some(
          (line) =>
            line.includes('[用量统计') &&
            line.includes('350') &&
            line.includes('上限 100000') &&
            line.includes('上限 50000（剩余 49650）'),
        ),
      ).toBe(true);

      await adapter1.pushInputLine('[uid:sim-user-admin] admin: /activity quiet');
      await runtime1.flushEvents();
      expect(outputs1.some((line) => line.includes('已切换本群活跃度为 quiet'))).toBe(true);

      // 4) Pending mention plan invalidated immediately when admin sends /mute
      await adapter1.pushInputLine('小明: @bot 这条刚发就被静音');
      await runtime1.flushEvents();
      expect(runtime1.sessionManager.getSession('g-admin')?.getState()).toBe('debouncing');

      await adapter1.pushInputLine('[uid:sim-user-admin] admin: /mute');
      await runtime1.flushEvents();
      expect(outputs1.some((line) => line.includes('已静音本群'))).toBe(true);
      expect(runtime1.sessionManager.getSession('g-admin')?.getState()).toBe('idle');

      // Advancing clock must NOT fire the cancelled debounce plan
      await clock.advanceBy(2_000);
      expect(llm1.requests).toHaveLength(1);

      // Inbound message while muted is persisted to Store, not sent to LLM
      await adapter1.pushInputLine('小明: @bot 静音期间的消息');
      await clock.advanceBy(1_000);
      expect(llm1.requests).toHaveLength(1);
      const storedAfterMute = await runtime1.store.recentMessages('g-admin', 20, 'sim');
      expect(
        storedAfterMute.some((m) => JSON.stringify(m.segments).includes('静音期间的消息')),
      ).toBe(true);

      // 5) /unmute restores gating
      await adapter1.pushInputLine('[uid:sim-user-admin] admin: /unmute');
      await runtime1.flushEvents();
      expect(outputs1.some((line) => line.includes('已恢复本群发言'))).toBe(true);

      await runtime1.stop();

      // 6) Restart with SAME dataDir: preserves daily token usage & context, never auto-resends old replies
      const outputs2: string[] = [];
      const adapter2 = new SimAdapter({
        groupId: 'g-admin',
        botNickname: DEFAULT_PERSONA.name,
        clock,
        enableStdin: false,
        output: (line) => outputs2.push(line),
      });
      const llm2 = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c2', name: 'stay_silent', arguments: { reason: '重启测试' } }],
        stopReason: 'tool_use',
      }));

      const runtime2 = await BotRuntime.create({
        config,
        adapter: adapter2,
        llmClient: llm2,
        clock,
        logWriter: () => undefined,
      });
      await runtime2.start();
      await clock.advanceBy(5_000);

      // Zero automatic resends on startup
      expect(outputs2).toHaveLength(0);
      expect(llm2.requests).toHaveLength(0);

      // Daily token usage persisted from runtime1!
      const statusAfterRestart = await runtime2.budgetLedger.getGroupStatus('g-admin', 'sim');
      expect(statusAfterRestart.snapshot.globalUsedTokens).toBe(350);
      expect(statusAfterRestart.snapshot.groupUsedTokens).toBe(350);

      // Context history from runtime1 is still present in Store
      const restoredHistory = await runtime2.store.recentMessages('g-admin', 20, 'sim');
      expect(
        restoredHistory.some(
          (m) => m.isSelf && JSON.stringify(m.segments).includes('正常回应一下'),
        ),
      ).toBe(true);

      await runtime2.stop();
    } finally {
      temp.cleanup();
    }
  });

  it('supports CLI sim --llm --verbose with fake HTTP OpenAI server and run subcommand graceful shutdown on AbortSignal', async () => {
    const temp = createTempDir();
    try {
      const baseUrl = await startFakeOpenAiServer((bodyJson, res) => {
        const msgs = bodyJson['messages'] as Array<{ content?: string }>;
        const userText = msgs[msgs.length - 1]?.content ?? '';
        const shouldSilent = userText.includes('财务报销单号');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'tool_calls',
                message: {
                  content: null,
                  tool_calls: [
                    shouldSilent
                      ? {
                          id: 'c_silent',
                          type: 'function',
                          function: {
                            name: 'stay_silent',
                            arguments: '{"reason":"群友私事不插嘴"}',
                          },
                        }
                      : {
                          id: 'c_send',
                          type: 'function',
                          function: {
                            name: 'send_messages',
                            arguments: '{"messages":[{"text":"煮个面吃吧"}]}',
                          },
                        },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 140, total_tokens: 260 },
          }),
        );
      });

      const cfgPath = path.join(temp.dir, 'config.yaml');
      writeFileSync(
        cfgPath,
        `
llm:
  providers:
    - name: fake-http
      kind: openai
      baseUrl: ${baseUrl}
      apiKey: sk-cli-fake-secret-0001
  slots:
    chat:
      provider: fake-http
      model: fake-gpt
    vision:
      provider: fake-http
      model: fake-gpt
store:
  dataDir: ${path.join(temp.dir, 'data')}
groups:
  allowlist:
    - sim-group-1
behavior:
  mentionDebounceMs: 10
  cooldownMs: 10
  tiers:
    normal:
      allowNonMention: true
      baseProbability: 0
      debounceMs: 10
      maxCoalesceMs: 20
humanize:
  firstDelayBaseMs: 5
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 5
  replyProbabilityWhenMentioned: 0
  atProbabilityWhenMentioned: 0
`,
        'utf8',
      );

      // 1) runSimLlm with ManualClock + fake LlmClient + configPath
      const clock = new ManualClock(BASE_TIME);
      const simLogs: string[] = [];
      const simErrors: string[] = [];
      const cliFakeLlm = new FakeLlmClient((req) => {
        const msg = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
        if (msg.includes('财务报销单号')) {
          return {
            text: '',
            toolCalls: [
              { id: 'c_silent', name: 'stay_silent', arguments: { reason: '群友私事不插嘴' } },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 120, outputTokens: 100, totalTokens: 220 },
          };
        }
        return {
          text: '',
          toolCalls: [
            {
              id: 'c_send',
              name: 'send_messages',
              arguments: { messages: [{ text: '煮个面吃吧' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 120, outputTokens: 140, totalTokens: 260 },
        };
      });

      let simDone = false;
      const simTask = runSimLlm({
        configPath: cfgPath,
        scriptPath: path.resolve('examples/sim-eval.jsonl'),
        intervalMs: 10,
        verbose: true,
        clock,
        llmClient: cliFakeLlm,
        random: () => 0.99,
        output: (line) => simLogs.push(line),
        info: (line) => simLogs.push(line),
        errorOut: (line) => simErrors.push(line),
        registerSignals: false,
      }).finally(() => {
        simDone = true;
      });

      while (!simDone) {
        await clock.runAll();
        if (!simDone) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      const exitCode = await simTask;
      expect(exitCode).toBe(0);
      expect(simErrors).toEqual([]);
      const simOut = simLogs.join('\n');
      expect(simOut).toContain('剧本回放完成');
      expect(simOut).toContain('煮个面吃吧');
      expect(simOut).toContain('[verbose][gate]');
      expect(simOut).not.toContain('sk-cli-fake-secret-0001');

      // Also verify real config loads and builds OpenAiCompatibleClient targeting local fake HTTP server
      const loadedCfg = loadConfig({ configPath: cfgPath });
      const httpClient = createLlmClientForSlot(loadedCfg.config, 'chat');
      const httpResp = await httpClient.chat({
        messages: [{ role: 'user', content: '点名试试' }],
      });
      expect(httpResp.toolCalls[0]?.name).toBe('send_messages');

      // 2) runBotCommand graceful shutdown via AbortSignal (no late deliveries after stop)
      const runClock = new ManualClock(BASE_TIME);
      const stdin = new PassThrough();
      const runLogs: string[] = [];
      const runErrs: string[] = [];
      const shutdownCtrl = new AbortController();

      let runDone = false;
      const runTask = runBotCommand({
        configPath: cfgPath,
        verbose: true,
        clock: runClock,
        llmClient: cliFakeLlm,
        input: stdin,
        output: (line) => runLogs.push(line),
        info: (line) => runLogs.push(line),
        errorOut: (line) => runErrs.push(line),
        signal: shutdownCtrl.signal,
        registerSignals: false,
      }).finally(() => {
        runDone = true;
      });

      while (!runDone && !runLogs.some((line) => line.includes('[run] 已启动运行时'))) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      await runClock.flush();
      stdin.write('小明: @bot 测试优雅退出\n');
      await runClock.flush();

      // Abort immediately while debouncing -> must exit cleanly without late output
      shutdownCtrl.abort();
      while (!runDone) {
        await runClock.runAll();
        if (!runDone) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      const runCode = await runTask;
      stdin.end();
      await runClock.advanceBy(5_000);

      expect(runCode).toBe(0);
      expect(runErrs).toEqual([]);
      expect(runLogs.join('\n')).toContain('已安全退出');
      expect(runLogs.join('\n')).toContain('当前生效白名单: sim-group-1');
      expect(runLogs.join('\n')).not.toContain('煮个面吃吧');
      expect(runClock.pendingCount).toBe(0);
    } finally {
      temp.cleanup();
    }
  });

  it('b41.100: persists sim auto IDs across restarts on same temp dataDir and group while logging explicit duplicates only in verbose/debug', async () => {
    const temp = createTempDir();
    try {
      const dataDir = path.join(temp.dir, 'persist-sim-data');
      mkdirSync(dataDir, { recursive: true });
      const legacy = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
      try {
        await legacy.insertMessage({
          platform: 'sim',
          groupId: 'g-persist-sim',
          messageId: 'sim-auto-1',
          sender: { userId: 'u-legacy', nickname: '旧人' },
          timestamp: BASE_TIME - 10_000,
          segments: [{ type: 'text', text: '旧消息' }],
          isSelf: false,
        });
      } finally {
        await legacy.close();
      }

      const dupEntries = [
        {
          messageId: 'explicit-replay-1',
          userId: 'u-dup-secret',
          nickname: '乙',
          text: '绝密重复正文',
          delayMs: 0,
        },
        {
          messageId: 'sim-auto-1',
          userId: 'u-legacy-secret',
          nickname: '旧人',
          text: '绝密旧ID正文',
          delayMs: 0,
        },
      ] as const;
      const runs = [
        {
          tag: 'default',
          verbose: false,
          level: 'info',
          format: 'pretty',
          replies: ['今天天气真好', '晚饭准备吃饺子'],
        },
        {
          tag: 'pretty-verbose',
          verbose: true,
          level: 'info',
          format: 'pretty',
          replies: ['图书馆新到小说'],
        },
        {
          tag: 'json-debug',
          verbose: false,
          level: 'debug',
          format: 'json',
          replies: ['周末打算去爬山'],
        },
      ] as const;
      const seenAutoIds = new Set<string>(['sim-auto-1']);
      for (const item of runs) {
        const senderId = `u-auto-${item.tag}`;
        const clock = new ManualClock(BASE_TIME);
        const logs: string[] = [];
        const outputs: string[] = [];
        const adapter = new SimAdapter({
          groupId: 'g-persist-sim',
          botNickname: DEFAULT_PERSONA.name,
          clock,
          enableStdin: false,
          output: (line) => outputs.push(line),
        });
        const llm = new FakeLlmClient((_req, callIndex) => ({
          text: '',
          toolCalls: [
            {
              id: `c_${item.tag}_${callIndex}`,
              name: 'send_messages',
              arguments: { messages: [{ text: item.replies[callIndex - 1] ?? '临时补充回复' }] },
            },
          ],
          stopReason: 'tool_use',
        }));
        let runtime: BotRuntime | undefined;
        try {
          runtime = await BotRuntime.create({
            config: buildTestConfig(dataDir, {
              groups: { allowlist: ['g-persist-sim'] },
              logging: { level: item.level, format: item.format, timestamp: 'time' },
              behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
              humanize: {
                ...createDefaultHumanizeConfig(),
                firstDelayBaseMs: 0,
                firstDelayPerCharMs: 0,
                firstDelayMaxMs: 0,
              },
            }),
            adapter,
            llmClient: llm,
            clock,
            random: () => 0.99,
            verbose: item.verbose,
            logWriter: (line) => logs.push(line),
          });
          await runtime.start();
          if (item.tag === 'default') {
            await adapter.pushInputLine(`[uid:${senderId}] 甲: @bot 首轮交互`);
            await runtime.waitForSessionsIdle();
            await adapter.replayScript([
              {
                messageId: 'explicit-replay-1',
                nickname: '乙',
                text: `@${DEFAULT_PERSONA.name} 显式首轮`,
                delayMs: 0,
              },
              ...dupEntries,
            ]);
          } else if (item.tag === 'pretty-verbose') {
            await adapter.replayScript([
              ...dupEntries,
              {
                userId: senderId,
                nickname: '丁',
                text: `@${DEFAULT_PERSONA.name} 剧本`,
                delayMs: 0,
              },
            ]);
          } else {
            await adapter.replayScript([...dupEntries]);
            await adapter.pushInputLine(`[uid:${senderId}] 丙: @bot 交互`);
          }
          await runtime.flushEvents();
          await runtime.waitForSessionsIdle();

          const stored = await runtime.store.recentMessages('g-persist-sim', 50, 'sim');
          const autoMsg = stored.find((msg) => !msg.isSelf && msg.sender.userId === senderId);
          expect(autoMsg).toBeDefined();
          expect(autoMsg?.messageId).toMatch(/^sim-auto-/);
          expect(seenAutoIds.has(autoMsg!.messageId)).toBe(false);
          seenAutoIds.add(autoMsg!.messageId);

          expect(llm.requests).toHaveLength(item.tag === 'default' ? 2 : 1);
          expect(outputs).toHaveLength(item.tag === 'default' ? 2 : 1);
          if (item.tag === 'default') {
            expect(logs.some((line) => line.includes('重复'))).toBe(false);
          } else if (item.tag === 'pretty-verbose') {
            const dupLines = logs.filter(
              (line) => line.includes('[verbose][gate][g-persist-sim]') && line.includes('重复'),
            );
            expect(dupLines).toHaveLength(2);
            expect(dupLines.join('\n')).not.toMatch(
              /绝密重复正文|绝密旧ID正文|explicit-replay-1|sim-auto-1|u-dup-secret|u-legacy-secret/,
            );
          } else {
            const dupJson = logs
              .map((line) => JSON.parse(line) as Record<string, unknown>)
              .filter(
                (record) =>
                  record['component'] === 'gate_decision' &&
                  (record['data'] as Record<string, unknown> | undefined)?.['reason'] ===
                    'duplicate_message',
              );
            expect(dupJson).toHaveLength(2);
            expect(dupJson[0]?.['level']).toBe('debug');
            expect(String(dupJson[0]?.['message'])).toMatch(/重复/);
            expect(JSON.stringify(dupJson)).not.toMatch(
              /绝密重复正文|绝密旧ID正文|explicit-replay-1|sim-auto-1|u-dup-secret|u-legacy-secret/,
            );
            expect(stored.filter((msg) => msg.isSelf)).toHaveLength(4);
            expect(stored.filter((msg) => !msg.isSelf)).toHaveLength(5);
          }
        } finally {
          await runtime?.stop();
          await adapter.stop();
        }
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe('b41.32 runtime regressions (Review Fix M)', () => {
  it('1 & 7) enforces default-deny empty allowlist, run startup error, sim --group implicit allowlist, once-per-group verbose notice, and blocks admin replies in disallowed groups', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const llmCalls: LlmChatRequest[] = [];
      const fakeLlm = new FakeLlmClient((req) => {
        llmCalls.push(req);
        return {
          text: '',
          toolCalls: [
            { id: 'c1', name: 'send_messages', arguments: { messages: [{ text: '收到' }] } },
          ],
          stopReason: 'tool_use',
        };
      });

      // a) Empty allowlist in BotRuntime denies all groups (even @bot and admin commands)
      const emptyCfg = buildTestConfig(path.join(temp.dir, 'd1'), {
        groups: { allowlist: [] },
      });
      const outEmpty: string[] = [];
      const logEmpty: string[] = [];
      const emptyAdapter = new SimAdapter({
        groupId: 'g-unlisted',
        clock,
        enableStdin: false,
        output: (l) => outEmpty.push(l),
      });
      const emptyRuntime = await BotRuntime.create({
        config: emptyCfg,
        adapter: emptyAdapter,
        llmClient: fakeLlm,
        clock,
        verbose: true,
        logWriter: (l) => logEmpty.push(l),
      });
      await emptyRuntime.start();
      await emptyAdapter.pushInputLine('[uid:sim-user-admin] 管理员: /usage');
      await emptyAdapter.pushInputLine('[uid:sim-user-admin] 管理员: /mute');
      await emptyAdapter.pushInputLine('小明: @bot 在吗');
      await emptyAdapter.pushInputLine('小红: @bot 再问一次');
      await clock.advanceBy(5_000);
      await emptyRuntime.flushEvents();
      expect(llmCalls).toHaveLength(0);
      expect(outEmpty).toHaveLength(0);
      const ignoreNotices = logEmpty.filter((l) => l.includes('群 g-unlisted 不在白名单，已忽略'));
      expect(ignoreNotices).toHaveLength(1);
      await emptyRuntime.stop();

      // b) runBotCommand fails immediately at startup when allowlist is empty and prints YAML example
      const runErrs: string[] = [];
      const runCode = await runBotCommand({
        config: emptyCfg,
        llmClient: fakeLlm,
        clock,
        registerSignals: false,
        errorOut: (l) => runErrs.push(l),
      });
      expect(runCode).toBe(1);
      expect(runErrs.join('\n')).toContain('groups.allowlist 为空');
      expect(runErrs.join('\n')).toContain('allowlist:');

      // c) runSimLlm fails when allowlist is empty and --group is omitted; succeeds with explicit --group
      const simNoGroupErrs: string[] = [];
      const simNoGroupCode = await runSimLlm({
        config: emptyCfg,
        llmClient: fakeLlm,
        clock,
        registerSignals: false,
        errorOut: (l) => simNoGroupErrs.push(l),
      });
      expect(simNoGroupCode).toBe(1);
      expect(simNoGroupErrs.join('\n')).toContain('--group');

      const simLogs: string[] = [];
      const simOut: string[] = [];
      let simDone = false;
      const simTask = runSimLlm({
        config: emptyCfg,
        groupId: 'sim-explicit-g',
        scriptPath: path.resolve('examples/sim-eval.jsonl'),
        intervalMs: 10,
        llmClient: fakeLlm,
        clock,
        random: () => 0.99,
        registerSignals: false,
        output: (l) => simOut.push(l),
        info: (l) => simLogs.push(l),
        errorOut: () => undefined,
      }).finally(() => {
        simDone = true;
      });
      while (!simDone) {
        await clock.runAll();
        if (!simDone) {
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      const simCode = await simTask;
      expect(simCode).toBe(0);
      expect(simLogs.join('\n')).toContain('当前生效白名单: sim-explicit-g');
      expect(simLogs.join('\n')).toContain('隐式放行本次模拟群 sim-explicit-g');
    } finally {
      temp.cleanup();
    }
  });

  it('2 & 6) prevents nickname spoofing of sim admins, supports @bot /cmd uniformly, and blocks non-admin commands from reaching LLM', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const outputs: string[] = [];
      const config = buildTestConfig(temp.dir, {
        groups: { allowlist: ['g-sec'] },
        admin: {
          users: [
            { platform: 'sim', userId: 'sim-admin-real' },
            // Even if someone mistakenly puts sim-nick:admin in config, nickname-derived IDs must NEVER authenticate
            { platform: 'sim', userId: 'sim-nick:admin' },
          ],
          commandPrefix: '/',
        },
      });
      const adapter = new SimAdapter({
        groupId: 'g-sec',
        botNickname: DEFAULT_PERSONA.name,
        clock,
        enableStdin: false,
        output: (l) => outputs.push(l),
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          { id: 'c1', name: 'send_messages', arguments: { messages: [{ text: 'llm' }] } },
        ],
        stopReason: 'tool_use',
      }));

      const runtime = await BotRuntime.create({
        config,
        adapter,
        llmClient: fakeLlm,
        clock,
        random: () => 0.99,
        logWriter: () => undefined,
      });
      await runtime.start();

      // Ordinary members with nickname 'admin' / 'ADMIN' / ' Admin! ' or [uid:sim-nick:...] are NOT admins
      // and their admin-looking commands are blocked from reaching LLM (even with baseProbability=1 & @bot)
      for (const spoofLine of [
        'admin: /usage',
        'ADMIN: /mute',
        ' Admin! : /mute',
        'admin: @bot /mute',
        '[uid:sim-nick:admin] 伪装: /mute',
      ]) {
        const msg = await adapter.pushInputLine(spoofLine);
        expect(msg).not.toBeNull();
        expect(runtime.adminHandler.isAuthorized('sim', msg!.sender.userId)).toBe(false);
      }
      await clock.advanceBy(3_000);
      await runtime.flushEvents();
      expect(outputs).toHaveLength(0);
      expect(fakeLlm.requests).toHaveLength(0);
      expect(runtime.sessionManager.getSession('g-sec')).toBeUndefined();

      // Putting [uid:...] after nickname does NOT grant explicit userId (stays sim-nick:路人)
      const bodySpoof = await adapter.pushInputLine('路人: [uid:sim-admin-real] /mute');
      expect(bodySpoof?.sender.userId).toBe('sim-nick:路人');
      expect(runtime.adminHandler.isAuthorized('sim', bodySpoof!.sender.userId)).toBe(false);
      expect(runtime.sessionManager.getSession('g-sec')?.getSnapshot().sendable ?? true).toBe(true);
      await clock.advanceBy(3_000);
      await runtime.flushEvents();
      const llmCountBeforeAdmin = fakeLlm.requests.length;

      // Real admin sending `@bot /mute` IS parsed by the unified command parser and mutes without LLM
      await adapter.pushInputLine('[uid:sim-admin-real] 管理员: @bot /mute');
      await runtime.flushEvents();
      expect(fakeLlm.requests).toHaveLength(llmCountBeforeAdmin);
      expect(outputs.some((l) => l.includes('已静音本群'))).toBe(true);
      expect(runtime.sessionManager.getSession('g-sec')?.getSnapshot().sendable).toBe(false);

      // Non-text prefix like image before /unmute is NOT parsed as an admin command
      await adapter.pushInputLine('[uid:sim-admin-real] 管理员: [img:./a.png] /unmute');
      await runtime.flushEvents();
      expect(runtime.sessionManager.getSession('g-sec')?.getSnapshot().sendable).toBe(false);

      await runtime.stop();
    } finally {
      temp.cleanup();
    }
  });

  it('3) reconciles stale budget reservations on BotRuntime startup', async () => {
    const temp = createTempDir();
    try {
      const dbPath = path.join(temp.dir, `${APP_SLUG}.db`);
      const store = await SqliteStore.open({ path: dbPath });
      const dayKey = '2025-12-06';
      await store.reserveBudget({
        reservationId: 'crashed-turn',
        dayKey,
        groupKey: 'sim:g-reconcile',
        tokens: 4000,
        globalLimit: 5000,
        groupLimit: 5000,
        timestamp: BASE_TIME - 300_000, // 5 mins stale (> default 120s)
        instanceId: 'dead-pid',
      });
      await store.close();

      const clock = new ManualClock(BASE_TIME);
      const logs: string[] = [];
      const cfg = buildTestConfig(temp.dir, {
        groups: { allowlist: ['g-reconcile'] },
        budget: {
          ...createDefaultBudgetConfig(),
          dailyTokens: 5000,
          perGroupDailyTokens: 5000,
          staleReservationMs: 120_000,
        },
      });
      const runtime = await BotRuntime.create({
        config: cfg,
        clock,
        logWriter: (l) => logs.push(l),
      });
      const status = await runtime.budgetLedger.getGroupStatus('g-reconcile', 'sim');
      expect(status.snapshot.globalReservedTokens).toBe(0);
      expect(status.snapshot.globalUsedTokens).toBe(4000);
      expect(logs.join('\n')).toContain('启动对账结算了 1 条陈旧预算预留');
      await runtime.stop();
    } finally {
      temp.cleanup();
    }
  });

  it('4 & 5) enforces stop() total timeout, catches stop() rejections, registers SIGBREAK/SIGHUP, and force-exits on second signal', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const cfg = buildTestConfig(temp.dir, {
        groups: { allowlist: ['g-stop'] },
        behavior: { ...createDefaultBehaviorConfig(), runtimeStopTimeoutMs: 500 },
      });

      // a) BotRuntime.stop() completes at runtimeStopTimeoutMs when adapter.stop() hangs forever
      const hangingAdapter = {
        platform: 'sim' as const,
        selfUserId: 'sim-bot',
        capabilities: {
          canReadAllMessages: true,
          canSendImage: true,
          canSendSticker: false,
          canFetchHistory: false,
          canPoke: false,
          canReact: false,
          observableEvents: {
            messageCreated: true,
            messageRecalled: true,
            messageUpdated: true,
            groupSendabilityChanged: true,
          },
        },
        start: () => Promise.resolve(),
        stop: () => new Promise<void>(() => undefined),
        onEvent: () => () => undefined,
        onMessage: () => () => undefined,
        sendGroupMessage: () => Promise.resolve({ messageId: 'm1', timestamp: clock.now() }),
      };
      const logs: string[] = [];
      const runtime = await BotRuntime.create({
        config: cfg,
        adapter: hangingAdapter,
        llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
        clock,
        logWriter: (l) => logs.push(l),
      });
      await runtime.start();
      let stopResolved = false;
      const stopTask = runtime.stop().then(() => {
        stopResolved = true;
      });
      await clock.advanceBy(499);
      expect(stopResolved).toBe(false);
      await clock.advanceBy(1);
      await stopTask;
      expect(stopResolved).toBe(true);
      expect(logs.join('\n')).toContain('停止超时 (500ms)');

      // b) runBotCommand & runSimLlm catch stop() rejections without unhandledRejection
      const failingAdapter = {
        ...hangingAdapter,
        stop: () => Promise.reject(new Error('stop boom sk-runtime-secret-must-not-leak')),
      };
      const abortCtrl = new AbortController();
      const errOut: string[] = [];
      const runTask = runBotCommand({
        config: cfg,
        adapter: failingAdapter,
        llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
        clock,
        signal: abortCtrl.signal,
        registerSignals: false,
        info: () => undefined,
        errorOut: (l) => errOut.push(l),
      });
      await Promise.resolve();
      await Promise.resolve();
      abortCtrl.abort();
      const exitCode = await runTask;
      expect(exitCode).toBe(1);
      expect(errOut.join('\n')).toContain('stop boom');
      expect(errOut.join('\n')).not.toContain('sk-runtime-secret-must-not-leak');

      // c) Second signal invokes forceExit(130) and SIGBREAK/SIGHUP listeners are registered & cleaned up
      const forcedCodes: number[] = [];
      const slowStopAdapter = {
        ...hangingAdapter,
        stop: () => new Promise<void>(() => undefined),
      };
      const sigLogs: string[] = [];
      const sigErrs: string[] = [];
      let sigDone = false;
      const sigTask = runBotCommand({
        config: cfg,
        adapter: slowStopAdapter,
        llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
        clock,
        registerSignals: true,
        forceExit: (code) => {
          forcedCodes.push(code);
        },
        info: (l) => sigLogs.push(l),
        errorOut: (l) => sigErrs.push(l),
      }).finally(() => {
        sigDone = true;
      });
      // Wait for runtime.start() and signal registration
      while (!sigDone && !sigLogs.some((l) => l.includes('[run] 已启动运行时'))) {
        await new Promise<void>((r) => setImmediate(r));
      }
      expect(process.listenerCount('SIGBREAK')).toBeGreaterThan(0);
      expect(process.listenerCount('SIGHUP')).toBeGreaterThan(0);

      // First SIGBREAK initiates graceful stop, immediate duplicate is ignored, SIGBREAK after >=1s triggers forceExit(130)
      process.emit('SIGBREAK' as NodeJS.Signals, 'SIGBREAK');
      process.emit('SIGBREAK' as NodeJS.Signals, 'SIGBREAK');
      expect(forcedCodes).toEqual([]);
      await clock.advanceBy(1_000);
      process.emit('SIGBREAK' as NodeJS.Signals, 'SIGBREAK');
      expect(forcedCodes).toEqual([130]);
      expect(sigErrs.join('\n')).toContain('再次收到退出信号 (SIGBREAK)');

      // Advance clock past runtimeStopTimeoutMs so the test's runBotCommand exits cleanly
      await clock.advanceBy(600);
      await sigTask;
    } finally {
      temp.cleanup();
    }
  });

  it('8) wires logging.level/logging.format and scrubs secrets from onSessionLog and onResponderLog', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const jsonLogs: string[] = [];
      const warnLogs: string[] = [];
      const seenSessionLogs: SessionLogEntry[] = [];
      const seenResponderLogs: ResponderTurnRecord[] = [];

      const secret = 'sk-runtime-secret-must-not-leak';
      const jsonCfg = buildTestConfig(path.join(temp.dir, 'json'), {
        groups: { allowlist: ['g-log'] },
        logging: { level: 'debug', format: 'json', timestamp: 'time' },
      });

      const adapter = new SimAdapter({
        groupId: 'g-log',
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const failingLlm = new FakeLlmClient(() => {
        throw new LlmError({
          category: 'auth',
          provider: 'fake-e2e',
          message: `auth failed for key ${secret}`,
          retryable: false,
          statusCode: 401,
        });
      });

      const rt = await BotRuntime.create({
        config: jsonCfg,
        adapter,
        llmClient: failingLlm,
        clock,
        verbose: false,
        logWriter: (l) => jsonLogs.push(l),
        onSessionLog: (entry) => seenSessionLogs.push(entry),
        onResponderLog: (entry) => seenResponderLogs.push(entry),
      });
      await rt.start();
      await adapter.pushInputLine('小明: @bot 触发脱敏测试');
      await clock.advanceBy(400);
      await rt.flushEvents();

      expect(jsonLogs.length).toBeGreaterThan(0);
      for (const line of jsonLogs) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(parsed).toHaveProperty('level');
        expect(parsed).toHaveProperty('message');
        expect(line).not.toContain(secret);
      }
      expect(seenResponderLogs.length).toBeGreaterThan(0);
      expect(JSON.stringify(seenResponderLogs)).not.toContain(secret);
      expect(JSON.stringify(seenSessionLogs)).not.toContain(secret);
      await rt.stop();

      // logging.level='warn' suppresses info/debug logs
      const warnCfg = buildTestConfig(path.join(temp.dir, 'warn'), {
        groups: { allowlist: ['g-log'] },
        logging: { level: 'warn', format: 'pretty', timestamp: 'time' },
      });
      const warnAdapter = new SimAdapter({
        groupId: 'g-log',
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const warnRt = await BotRuntime.create({
        config: warnCfg,
        adapter: warnAdapter,
        llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
        clock,
        verbose: false,
        showInboundSequence: true,
        logWriter: (l) => warnLogs.push(l),
      });
      await warnRt.start();
      await warnAdapter.pushInputLine('小明: 普通消息');
      await warnRt.flushEvents();
      expect(warnLogs).toHaveLength(0);
      await warnRt.stop();
    } finally {
      temp.cleanup();
    }
  });
});

describe('b41.33 runtime & CLI regressions (Review Fix N)', () => {
  it('2a) enforces exclusive dataDir lock across runtimes, rejects concurrent owner with PID info, and reclaims stale locks', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const dataDir = path.join(temp.dir, 'shared-data');
      const cfg = buildTestConfig(dataDir, { groups: { allowlist: ['g-lock'] } });
      const fakeLlm = new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' }));

      const rt1 = await BotRuntime.create({
        config: cfg,
        llmClient: fakeLlm,
        clock,
        logWriter: () => undefined,
      });

      // Second runtime on the SAME dataDir must refuse startup and identify the occupying PID
      await expect(
        BotRuntime.create({
          config: cfg,
          llmClient: fakeLlm,
          clock,
          logWriter: () => undefined,
        }),
      ).rejects.toThrow(new RegExp(`${process.pid}`));

      await rt1.stop();

      // After stop(), lock is released and a new runtime starts cleanly
      const rt2 = await BotRuntime.create({
        config: cfg,
        llmClient: fakeLlm,
        clock,
        logWriter: () => undefined,
      });
      await rt2.stop();

      // Stale lock with a dead PID in dataDir is detected and taken over cleanly
      mkdirSync(dataDir, { recursive: true });
      const lockPath = path.join(dataDir, `${APP_SLUG}.lock`);
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 999_999_999,
          instanceId: 'crashed-dead-instance',
          startedAt: BASE_TIME - 60_000,
        }),
        'utf8',
      );
      const staleLogs: string[] = [];
      const rt3 = await BotRuntime.create({
        config: cfg,
        llmClient: fakeLlm,
        clock,
        logWriter: (l) => staleLogs.push(l),
      });
      expect(staleLogs.join('\n')).toMatch(/陈旧|接管/);
      await rt3.stop();
    } finally {
      temp.cleanup();
    }
  });

  it('3 & 7) runBotCommand rejects non-empty allowlist missing the sim running group, and logs ignored groups at warn level without --verbose', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const fakeLlm = new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' }));
      const cfg = buildTestConfig(path.join(temp.dir, 'data-allow'), {
        groups: { allowlist: ['real-group-1'] },
      });

      const runErrs: string[] = [];
      const stdin = new PassThrough();
      stdin.end('Alice: hello\n');
      const code = await runBotCommand({
        config: cfg,
        llmClient: fakeLlm,
        clock,
        registerSignals: false,
        input: stdin,
        output: () => undefined,
        errorOut: (l) => runErrs.push(l),
      });
      expect(code).toBe(1);
      expect(runErrs.join('\n')).toContain('sim-group-1');
      expect(runErrs.join('\n')).toContain('real-group-1');

      // Ignored group warning appears at default info level WITHOUT --verbose, once per group, and set stays bounded
      const warnAdapter = new SimAdapter({
        groupId: 'unlisted-1',
        clock,
        enableStdin: false,
        output: () => undefined,
      });
      const logs: string[] = [];
      const rt = await BotRuntime.create({
        config: cfg,
        adapter: warnAdapter,
        llmClient: fakeLlm,
        clock,
        verbose: false,
        logWriter: (l) => logs.push(l),
      });
      await rt.start();
      await warnAdapter.pushInputLine('Alice: hello 1');
      await warnAdapter.pushInputLine('Alice: hello 2');
      await rt.flushEvents();
      const firstGroupNotices = logs.filter((l) => l.includes('群 unlisted-1 不在白名单，已忽略'));
      expect(firstGroupNotices).toHaveLength(1);

      // Push >1005 distinct unlisted groups to ensure bounded ignoredGroupsLogged does not grow unboundedly
      for (let i = 0; i < 1005; i += 1) {
        await warnAdapter.emitEvent({
          type: 'message.created',
          message: {
            platform: 'sim',
            groupId: `unlisted-flood-${i}`,
            messageId: `flood-${i}`,
            sender: { userId: 'u1', nickname: 'U1' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: 'hi' }],
            isSelf: false,
          },
        });
      }
      await rt.flushEvents();
      await rt.stop();
    } finally {
      temp.cleanup();
    }
  });

  it('4) AdminCommandHandler replies explicitly when session capacity is full (getSession returns null) and runtime logs warning', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const ledger = new BudgetLedger({
        config: createDefaultBudgetConfig(),
        clock,
      });
      const handler = new AdminCommandHandler({
        adminConfig: {
          users: [{ platform: 'sim', userId: 'boss' }],
          commandPrefix: '/',
        },
        budgetLedger: ledger,
        getSession: () => null,
        selfUserId: 'sim-bot',
      });

      const muteRes = await handler.tryHandle(
        {
          platform: 'sim',
          groupId: 'g-full',
          messageId: 'cmd-1',
          sender: { userId: 'boss', nickname: 'Boss' },
          timestamp: BASE_TIME,
          segments: [{ type: 'text', text: '/mute' }],
          isSelf: false,
        },
        { inserted: true },
      );
      expect(muteRes.matched).toBe(true);
      expect(muteRes.handled).toBe(true);
      expect(muteRes.authorized).toBe(true);
      expect(muteRes.sessionUnavailable).toBe(true);
      expect(muteRes.replyText).toContain('会话数已满');

      // End-to-end BotRuntime: maxSessions=1 occupied by active thinking session -> admin /mute in g-full replies & logs warn
      const pendingModel = Promise.withResolvers<LlmChatResponse>();
      const e2eOutputs: string[] = [];
      const e2eLogs: string[] = [];
      const e2eCfg = buildTestConfig(path.join(temp.dir, 'admin-full'), {
        groups: { allowlist: ['g-busy', 'g-full'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          maxSessions: 1,
          mentionDebounceMs: 0,
          turnTimeoutMs: 10_000,
        },
        admin: { users: [{ platform: 'sim', userId: 'boss' }], commandPrefix: '/' },
      });
      const e2eAdapter = new SimAdapter({
        groupId: 'g-busy',
        clock,
        enableStdin: false,
        output: (l) => e2eOutputs.push(l),
      });
      const e2eRt = await BotRuntime.create({
        config: e2eCfg,
        adapter: e2eAdapter,
        llmClient: new FakeLlmClient(() => pendingModel.promise),
        clock,
        verbose: false,
        logWriter: (l) => e2eLogs.push(l),
      });
      await e2eRt.start();
      await e2eAdapter.pushInputLine('用户A: @bot 占住会话');
      await Promise.resolve();
      await Promise.resolve();

      await e2eAdapter.emitEvent({
        type: 'message.created',
        message: {
          platform: 'sim',
          groupId: 'g-full',
          messageId: 'cmd-full-1',
          sender: { userId: 'boss', nickname: 'Boss' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '/mute' }],
          isSelf: false,
        },
      });
      await e2eRt.flushEvents();
      expect(e2eOutputs.some((l) => l.includes('会话数已满'))).toBe(true);
      expect(e2eLogs.some((l) => l.includes('会话数已满'))).toBe(true);

      pendingModel.resolve({
        text: '',
        toolCalls: [{ id: 'c', name: 'stay_silent', arguments: { reason: 'done' } }],
        stopReason: 'tool_use',
      });
      await e2eRt.stop();
    } finally {
      temp.cleanup();
    }
  });
});

describe('b41.59: sim-nick invalid atUserId fallback and --bot-name option', () => {
  it('1) sim-nick mention with atProbabilityWhenMentioned=1 delivers reply instead of Post-segmentation policy rejected', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const outputs: string[] = [];
      const logs: string[] = [];
      const cfg = buildTestConfig(path.join(temp.dir, 'data'), {
        groups: { allowlist: ['g-sim-nick'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
        },
        humanize: {
          ...createDefaultHumanizeConfig(),
          atProbabilityWhenMentioned: 1,
          replyProbabilityWhenMentioned: 1,
          firstDelayBaseMs: 0,
          firstDelayPerCharMs: 0,
          firstDelayMaxMs: 0,
        },
      });
      const adapter = new SimAdapter({
        groupId: 'g-sim-nick',
        clock,
        enableStdin: false,
        output: (l) => outputs.push(l),
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'c_sim_nick',
            name: 'send_messages',
            arguments: { messages: [{ text: '哈哈谢谢呀' }] },
          },
        ],
        stopReason: 'tool_use',
      }));
      const rt = await BotRuntime.create({
        config: cfg,
        adapter,
        llmClient: fakeLlm,
        clock,
        verbose: true,
        logWriter: (l) => logs.push(l),
      });
      await rt.start();
      await adapter.pushInputLine('小红: @bot 你好可爱');
      await rt.flushEvents();
      await rt.waitForSessionsIdle();
      await rt.stop();

      expect(logs.join('\n')).not.toContain('Post-segmentation policy rejected');
      expect(outputs.some((l) => l.includes('哈哈谢谢呀'))).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('2) GroupSession strips invalid post-segmentation non-@all atUserId instead of dropping reply', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const outputs: string[] = [];
      const logs: string[] = [];
      const cfg = buildTestConfig(path.join(temp.dir, 'data-fallback'), {
        groups: { allowlist: ['g-post-at'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
        },
        humanize: {
          ...createDefaultHumanizeConfig(),
          atProbabilityWhenMentioned: 1,
          replyProbabilityWhenMentioned: 1,
          firstDelayBaseMs: 0,
          firstDelayPerCharMs: 0,
          firstDelayMaxMs: 0,
        },
      });
      const adapter = new SimAdapter({
        groupId: 'g-post-at',
        clock,
        enableStdin: false,
        output: (l) => outputs.push(l),
      });
      const rt = await BotRuntime.create({
        config: cfg,
        adapter,
        llmClient: new FakeLlmClient(() => ({ text: '', toolCalls: [], stopReason: 'stop' })),
        clock,
        random: () => 0,
        verbose: true,
        logWriter: (l) => logs.push(l),
      });
      // Simulate a Responder returning an unverified/invalid atUserId that slips into GroupSession
      rt.responder.respond = () =>
        Promise.resolve({
          outcome: 'send_messages',
          firstOutcome: 'send_messages',
          finalOutcome: 'send_messages',
          retried: false,
          protocolMode: 'tools',
          messages: [{ text: '保底文本必须发出', atUserId: 'bad-unverified-id' }],
          llmCalled: true,
        });

      await rt.start();
      await adapter.pushInputLine('[uid:u-real-1] 小红: @bot 试试');
      await rt.flushEvents();
      await rt.waitForSessionsIdle();
      await rt.stop();

      expect(logs.join('\n')).not.toContain('Post-segmentation policy rejected');
      expect(outputs.some((l) => l.includes('保底文本必须发出'))).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('3) runSimLlm --bot-name sets SimAdapter selfDisplayName without changing persona.name', async () => {
    const temp = createTempDir();
    try {
      const scriptPath = path.join(temp.dir, 'mention-bot-name.jsonl');
      writeFileSync(
        scriptPath,
        `${JSON.stringify({ nickname: '小红', text: '@FAKE_SIM_NAME 你好呀', delayMs: 0 })}\n`,
        'utf8',
      );
      const cfg = buildTestConfig(path.join(temp.dir, 'data'), {
        groups: { allowlist: ['g-bot-name'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
        },
        humanize: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayPerCharMs: 0,
          firstDelayMaxMs: 0,
        },
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'c_bn',
            name: 'send_messages',
            arguments: { messages: [{ text: '我叫测试显示名呀' }] },
          },
        ],
        stopReason: 'tool_use',
      }));
      const outputs: string[] = [];
      const infos: string[] = [];

      const code = await runSimLlm({
        config: cfg,
        scriptPath,
        groupId: 'g-bot-name',
        botName: 'FAKE_SIM_NAME',
        llmClient: fakeLlm,
        output: (l) => outputs.push(l),
        info: (l) => infos.push(l),
        registerSignals: false,
      });

      expect(code).toBe(0);
      expect(fakeLlm.requests).toHaveLength(1);
      const req = fakeLlm.requests[0]!;
      expect(req.system).toContain(APP_NAME);
      expect(req.system).toContain('FAKE_SIM_NAME');
      expect(req.system).toContain('@FAKE_SIM_NAME');
      const userContent =
        typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
      expect(userContent).toContain('@FAKE_SIM_NAME(你)');
      expect(outputs.some((l) => l.includes('FAKE_SIM_NAME: '))).toBe(true);
      expect(infos.some((l) => l.includes(`人设=${APP_NAME}`))).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('b41.61 item 7: runSimLlm strips control chars/newlines from --bot-name and rejects >32 codepoints', async () => {
    const temp = createTempDir();
    try {
      const scriptPath = path.join(temp.dir, 'bot-name-ctrl.jsonl');
      writeFileSync(
        scriptPath,
        `${JSON.stringify({ nickname: '小红', text: '@测试 名字 你好呀', delayMs: 0 })}\n`,
        'utf8',
      );
      const cfg = buildTestConfig(path.join(temp.dir, 'data'), {
        groups: { allowlist: ['g-bot-ctrl'] },
        behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
        humanize: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayPerCharMs: 0,
          firstDelayMaxMs: 0,
        },
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'c_ctrl',
            name: 'send_messages',
            arguments: { messages: [{ text: '收到' }] },
          },
        ],
        stopReason: 'tool_use',
      }));
      const outputs: string[] = [];
      const code = await runSimLlm({
        config: cfg,
        scriptPath,
        intervalMs: 0,
        groupId: 'g-bot-ctrl',
        botName: '测试\n\x07名字',
        llmClient: fakeLlm,
        output: (l) => outputs.push(l),
        info: () => undefined,
        registerSignals: false,
      });
      expect(code).toBe(0);
      expect(outputs.some((l) => l.includes('测试 名字: '))).toBe(true);
      expect(outputs.join('\n')).not.toContain('\x07');

      const errs: string[] = [];
      const badCode = await runSimLlm({
        config: cfg,
        scriptPath,
        groupId: 'g-bot-ctrl',
        botName: '超长'.repeat(17),
        llmClient: fakeLlm,
        errorOut: (l) => errs.push(l),
        registerSignals: false,
      });
      expect(badCode).toBe(1);
      expect(errs.join('\n')).toContain('--bot-name');
    } finally {
      temp.cleanup();
    }
  });

  it('b41.65 (c): escapes newlines and control chars in sim pretty logs and uses monotonic clock for relative timestamps', async () => {
    const temp = createTempDir();
    try {
      const scriptPath = path.join(temp.dir, 'sim-escape.jsonl');
      writeFileSync(
        scriptPath,
        `${JSON.stringify({ nickname: '坏人\n12:00:00.000 [verbose][gate]', text: '第一行\r\n第二行\x1b[31m红字\x1b[0m', delayMs: 0 })}\n`,
        'utf8',
      );
      const cfg = buildTestConfig(path.join(temp.dir, 'data'), {
        groups: { allowlist: ['g-sim-esc'] },
        logging: { level: 'debug', format: 'pretty', timestamp: 'relative' },
        behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
      });
      const fakeLlm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [{ id: 'c_esc', name: 'stay_silent', arguments: { reason: 'ok' } }],
        stopReason: 'tool_use',
      }));
      const logs: string[] = [];
      const rt = await BotRuntime.create({
        config: cfg,
        simGroupId: 'g-sim-esc',
        simScriptPath: scriptPath,
        simIntervalMs: 0,
        simEnableStdin: false,
        showInboundSequence: true,
        llmClient: fakeLlm,
        logWriter: (l) => logs.push(l),
      });
      await rt.start();
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline && !logs.some((l) => l.includes('[sim][#1]'))) {
        await new Promise<void>((r) => setTimeout(r, 10));
      }
      await rt.flushEvents();
      await rt.stop();

      const simLines = logs.filter((l) => l.includes('[sim][#1]'));
      expect(simLines).toHaveLength(1);
      expect(simLines[0]).not.toContain('\n');
      expect(simLines[0]).not.toContain('\r');
      expect(simLines[0]).not.toContain('\x1b');
      expect(simLines[0]).toContain('\\n');
      expect(simLines[0]).toContain('\\x1b');

      // Monotonic relative timestamp: even if Date.now() jumps backwards by 60s, +S.mmm stays non-negative and monotonic
      let fakeWall = 1_765_000_100_000;
      const wallSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeWall);
      try {
        const relLogs: string[] = [];
        const relRt = await BotRuntime.create({
          config: buildTestConfig(path.join(temp.dir, 'data-rel'), {
            groups: { allowlist: ['g-rel-mono'] },
            logging: { level: 'debug', format: 'pretty', timestamp: 'relative' },
            behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
          }),
          simGroupId: 'g-rel-mono',
          simEnableStdin: false,
          verbose: true,
          llmClient: fakeLlm,
          logWriter: (l) => relLogs.push(l),
        });
        await relRt.start();
        const sim = relRt.adapter as unknown as {
          pushInputLine: (line: string) => Promise<unknown>;
        };
        await sim.pushInputLine('Alice: hello 1');
        fakeWall -= 60_000; // Wall clock rolls back 60s!
        await new Promise<void>((r) => setTimeout(r, 15));
        await sim.pushInputLine('Alice: hello 2');
        await relRt.flushEvents();
        await relRt.stop();

        const deltas = relLogs
          .map((l) => /^\+(\d+\.\d{3})s \[verbose\]/.exec(l)?.[1])
          .filter((v): v is string => v !== undefined)
          .map(Number);
        expect(deltas.length).toBeGreaterThanOrEqual(2);
        expect(deltas[deltas.length - 1]!).toBeGreaterThan(0);
        for (let i = 1; i < deltas.length; i += 1) {
          expect(deltas[i]!).toBeGreaterThanOrEqual(deltas[i - 1]!);
        }
      } finally {
        wallSpy.mockRestore();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.72: formats /usage with global 5000000 and unlimited per-group cap by default', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(BASE_TIME);
    try {
      const outputs: string[] = [];
      const adapter = new SimAdapter({
        groupId: 'g-usage-default',
        botNickname: DEFAULT_PERSONA.name,
        clock,
        enableStdin: false,
        output: (line) => outputs.push(line),
      });
      const rt = await BotRuntime.create({
        config: buildTestConfig(temp.dir, {
          groups: { allowlist: ['g-usage-default'] },
          admin: {
            users: [{ platform: 'sim', userId: 'sim-admin' }],
            commandPrefix: '/',
          },
          // budget intentionally uses default (5_000_000 global, null perGroupDailyTokens)
        }),
        adapter,
        llmClient: new FakeLlmClient(() => ({
          text: '',
          toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
          stopReason: 'tool_use',
        })),
        clock,
        logWriter: () => undefined,
      });
      await rt.start();
      await adapter.pushInputLine('[uid:sim-admin] admin: /usage');
      await rt.flushEvents();
      await rt.stop();

      expect(
        outputs.some(
          (line) =>
            line.includes('[用量统计') &&
            line.includes('上限 5000000（剩余 5000000）') &&
            line.includes('上限 不限'),
        ),
      ).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('b41.74 rework (2): BotRuntime scrubs real provider secrets in onBudgetWarning & Responder/Vision budget warnings (including truncated errors)', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(BASE_TIME);
    const bareSecret = 'sk-runtime-bare-secret-42-tail';
    const logs: string[] = [];
    let store: SqliteStore | undefined;
    try {
      store = await SqliteStore.open({ path: path.join(temp.dir, 'ir1s.db') });
      const origSettle = store.settleBudget.bind(store);
      let failNextSettles = 3;
      store.settleBudget = (params) => {
        if (failNextSettles > 0) {
          failNextSettles -= 1;
          return Promise.reject(new Error(`SQLITE_BUSY ${'x'.repeat(42)} ${bareSecret}`));
        }
        return origSettle(params);
      };

      const cfg = buildTestConfig(temp.dir, {
        groups: { allowlist: ['g-scrub'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
        },
        logging: {
          level: 'warn',
          format: 'json',
          timestamp: 'time',
        },
        llm: {
          ...createAppConfigWithDefaults({
            llm: {
              providers: [
                {
                  name: 'fake-p',
                  kind: 'openai',
                  baseUrl: 'https://example.invalid/v1',
                  apiKey: bareSecret,
                  apiKeySource: 'config',
                },
              ],
              slots: {
                chat: { provider: 'fake-p', model: 'fake-chat' },
                vision: { provider: 'fake-p', model: 'fake-vision' },
              },
            },
          }).llm,
        },
      });

      const adapter = new SimAdapter({
        groupId: 'g-scrub',
        botNickname: DEFAULT_PERSONA.name,
        clock,
        enableStdin: false,
      });

      const rt = await BotRuntime.create({
        config: cfg,
        adapter,
        store,
        llmClient: new FakeLlmClient(() => ({
          text: '',
          toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
          stopReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        })),
        clock,
        logWriter: (line) => logs.push(line),
      });

      await rt.start();
      await adapter.pushInputLine(`[uid:u-1] Alice: @${DEFAULT_PERSONA.name} 测试`);
      await clock.advanceBy(500);
      await rt.flushEvents();

      // Also verify direct emitWarning scrubs both detail and data.error with real secrets
      rt.budgetLedger.emitWarning({
        kind: 'direct_secret_test',
        detail: `warning detail leaking ${bareSecret}`,
        data: { error: `data error leaking ${bareSecret}` },
      });

      await rt.stop();

      expect(logs.length).toBeGreaterThanOrEqual(2);
      for (const line of logs) {
        expect(line).not.toContain('sk-runtim');
        expect(line).not.toContain(bareSecret);
      }
      expect(logs.some((l) => l.includes('预算连续结算失败'))).toBe(true);
      expect(logs.some((l) => l.includes('warning detail leaking'))).toBe(true);
    } finally {
      await store?.close();
      temp.cleanup();
    }
  });
});

describe('M4-1 runtime & gate tool integration', () => {
  it('gate rejection never triggers tools or LLM; active turn executes demo_echo, logs kind=tool_call, writes <dataDir>/tool-audit.jsonl, and enforces turnTimeoutMs', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(BASE_TIME);
    const sessionLogs: SessionLogEntry[] = [];
    const runtimeLogs: string[] = [];
    let resolveResponderDone: (() => void) | null = null;
    const responderDonePromise = new Promise<void>((resolve) => {
      resolveResponderDone = resolve;
    });

    try {
      let llmCalls = 0;
      const adapter = new SimAdapter({
        groupId: 'g-tools-e2e',
        botNickname: DEFAULT_PERSONA.name,
        clock,
        enableStdin: false,
        output: () => undefined,
      });

      const demoToolsCfg = {
        enabled: true,
        maxRounds: 2,
        maxCallsPerRound: 2,
        allowOnProactive: false,
        dailyMaxCalls: 200,
        timeoutMs: 8000,
        maxResultBytes: 4096,
        maxCallsPerMinute: 6,
      };
      const cfg = buildTestConfig(temp.dir, {
        groups: { allowlist: ['g-tools-e2e'] },
        logging: { level: 'info', format: 'json', timestamp: 'time' },
        behavior: {
          ...createDefaultBehaviorConfig(),
          activity: 'quiet',
          mentionDebounceMs: 0,
          turnTimeoutMs: 5_000,
          tiers: {
            quiet: {
              allowNonMention: false,
              baseProbability: 0,
              debounceMs: 500,
              maxCoalesceMs: 1000,
            },
            normal: {
              allowNonMention: true,
              baseProbability: 1,
              debounceMs: 500,
              maxCoalesceMs: 1000,
            },
            lively: {
              allowNonMention: true,
              baseProbability: 1,
              debounceMs: 500,
              maxCoalesceMs: 1000,
            },
          },
        },
        tools: demoToolsCfg,
      });

      const demoAuditLogger = new ToolAuditLogger({
        filePath: path.join(temp.dir, 'tool-audit.jsonl'),
        clock,
        secrets: [cfg.llm.providers[0]!.apiKey],
      });
      const demoToolRegistry = new ToolRegistry({
        config: demoToolsCfg,
        clock,
        secrets: [cfg.llm.providers[0]!.apiKey],
        auditLogger: demoAuditLogger,
      });
      demoToolRegistry.registerProvider(createDemoBuiltinToolProvider());

      const rt = await BotRuntime.create({
        config: cfg,
        adapter,
        toolRegistry: demoToolRegistry,
        llmClient: new FakeLlmClient(() => {
          llmCalls += 1;
          if (llmCalls === 1) {
            return {
              text: '',
              toolCalls: [
                {
                  id: 'tc-echo',
                  name: 'demo_echo',
                  arguments: { text: `秘钥不能漏 sk-runtime-secret-must-not-leak` },
                },
              ],
              stopReason: 'tool_use',
              usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            };
          }
          return {
            text: '',
            toolCalls: [
              {
                id: 'tc-reply',
                name: 'send_messages',
                arguments: { messages: [{ text: '演示工具回显完成啦' }] },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 120, outputTokens: 25, totalTokens: 145 },
          };
        }),
        clock,
        logWriter: (line) => runtimeLogs.push(line),
        onSessionLog: (entry) => {
          sessionLogs.push(entry);
          if (entry.kind === 'responder_result') {
            resolveResponderDone?.();
          }
        },
      });

      await rt.start();

      // 1) Non-mention rejected by zero-cost gate (quiet tier allowNonMention=false) -> 0 LLM calls, 0 tool calls
      await adapter.pushInputLine('[uid:u-1] Alice: 普通闲聊不点名');
      await clock.advanceBy(2_000);
      await rt.flushEvents();
      expect(llmCalls).toBe(0);
      expect(sessionLogs.some((e) => e.kind === 'tool_call')).toBe(false);

      // 2) Direct mention runs multi-round tool loop -> demo_echo -> send_messages
      await adapter.pushInputLine(`[uid:u-1] Alice: @${DEFAULT_PERSONA.name} 演示一下工具`);
      await responderDonePromise;
      await rt.flushEvents();
      await clock.advanceBy(300);
      await rt.flushEvents();
      await rt.waitForSessionsIdle();
      await rt.stop();

      expect(llmCalls).toBe(2);
      const toolCallLogs = sessionLogs.filter((e) => e.kind === 'tool_call');
      expect(toolCallLogs).toHaveLength(1);
      expect(toolCallLogs[0]?.data).toMatchObject({
        kind: 'tool_call',
        toolName: 'demo_echo',
        status: 'ok',
      });
      expect(runtimeLogs.some((l) => l.includes('tool_call') && l.includes('demo_echo'))).toBe(
        true,
      );
      for (const l of runtimeLogs) {
        expect(l).not.toContain('sk-runtime-secret-must-not-leak');
      }

      const auditPath = path.join(temp.dir, 'tool-audit.jsonl');
      const auditContent = readFileSync(auditPath, 'utf8');
      const auditRow = JSON.parse(auditContent.trim()) as Record<string, unknown>;
      expect(auditRow).toMatchObject({
        toolName: 'demo_echo',
        status: 'ok',
        round: 0,
        source: { kind: 'builtin', id: 'builtin-demo' },
      });
      expect(auditContent).not.toContain('sk-runtime-secret-must-not-leak');
      expect(auditContent).not.toContain('秘钥不能漏');
      expect(auditContent).not.toContain('[demo_echo]');
    } finally {
      temp.cleanup();
    }

    // 3) json mode startup warning & zero tool calls + turnTimeoutMs cancels hanging tool execution
    const tempJson = createTempDir();
    try {
      const clockJson = new ManualClock(BASE_TIME);
      const jsonLogs: string[] = [];
      const jsonCfg = buildTestConfig(tempJson.dir, {
        groups: { allowlist: ['g-json'] },
        logging: { level: 'info', format: 'pretty', timestamp: 'time' },
        llm: {
          ...createAppConfigWithDefaults({
            llm: {
              providers: [
                {
                  name: 'fake-json',
                  kind: 'openai',
                  baseUrl: 'https://api.example.com/v1',
                  apiKey: 'sk-json-mode-secret',
                  apiKeySource: 'config',
                  protocolMode: 'json',
                },
              ],
              slots: {
                chat: { provider: 'fake-json', model: 'm1', protocolMode: 'json' },
                vision: { provider: 'fake-json', model: 'm1' },
              },
            },
          }).llm,
        },
        tools: { ...createDefaultToolsConfig(), enabled: true },
      });
      const jsonRt = await BotRuntime.create({
        config: jsonCfg,
        simEnableStdin: false,
        simOutput: () => undefined,
        llmClient: new FakeLlmClient(() => ({
          text: '{"action":"stay_silent","reason":"json"}',
          toolCalls: [],
          stopReason: 'stop',
        })),
        clock: clockJson,
        logWriter: (l) => jsonLogs.push(l),
      });
      await jsonRt.start();
      await jsonRt.stop();
      expect(jsonLogs.some((l) => l.includes('json') && l.includes('不开放'))).toBe(true);
      // 4) turnTimeoutMs cancels hanging tool execution end-to-end in BotRuntime
    } finally {
      tempJson.cleanup();
    }

    // 3b) Item B: BotRuntime with tools.enabled=true and NO injected toolRegistry exposes 0 tools (no demo_echo auto-registration)
    const tempNoDemo = createTempDir();
    try {
      const clockNoDemo = new ManualClock(BASE_TIME);
      const seenReqTools: Array<string[] | undefined> = [];
      const noDemoAdapter = new SimAdapter({
        groupId: 'g-no-demo',
        botNickname: DEFAULT_PERSONA.name,
        clock: clockNoDemo,
        enableStdin: false,
        output: () => undefined,
      });
      const noDemoCfg = buildTestConfig(tempNoDemo.dir, {
        groups: { allowlist: ['g-no-demo'] },
        behavior: { ...createDefaultBehaviorConfig(), mentionDebounceMs: 0, cooldownMs: 0 },
        tools: { ...createDefaultToolsConfig(), enabled: true },
      });
      const noDemoRt = await BotRuntime.create({
        config: noDemoCfg,
        adapter: noDemoAdapter,
        llmClient: new FakeLlmClient((req) => {
          seenReqTools.push(req.tools?.map((t) => t.name));
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: 'stay_silent', arguments: { reason: 'ok' } }],
            stopReason: 'tool_use',
          };
        }),
        clock: clockNoDemo,
        logWriter: () => undefined,
      });
      expect(noDemoRt.toolRegistry.listTools({ includeDisabled: true })).toEqual([]);
      await noDemoRt.start();
      try {
        await noDemoAdapter.pushInputLine(`[uid:u-1] Alice: @${DEFAULT_PERSONA.name} 在吗`);
        await noDemoRt.flushEvents();
        await clockNoDemo.advanceBy(100);
        await noDemoRt.flushEvents();
        expect(seenReqTools).toHaveLength(1);
        expect(seenReqTools[0]).toEqual(['send_messages', 'stay_silent']);
      } finally {
        await noDemoRt.stop();
      }
    } finally {
      tempNoDemo.cleanup();
    }

    // 4) turnTimeoutMs cancels hanging tool execution end-to-end in BotRuntime
    const tempTimeout = createTempDir();
    try {
      const clockTimeout = new ManualClock(BASE_TIME);
      const timeoutSessionLogs: SessionLogEntry[] = [];
      let toolAbortSignal: AbortSignal | undefined;
      const timeoutToolsCfg = {
        ...createDefaultToolsConfig(),
        enabled: true,
        timeoutMs: 8_000,
      };
      const hangRegistry = new ToolRegistry({ config: timeoutToolsCfg, clock: clockTimeout });
      hangRegistry.registerProvider({
        id: 'rt-hang-prov',
        listTools: () => [
          {
            name: 'rt_hang_tool',
            description: 'hangs forever',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 8_000, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'rt-hang-prov' },
          },
        ],
        call: (_name, _args, ctx) => {
          toolAbortSignal = ctx.signal;
          return new Promise<ToolOutput>(() => {
            // Never resolves; must be cancelled by turnTimeoutMs
          });
        },
        close: () => Promise.resolve(),
      });
      const timeoutAdapter = new SimAdapter({
        groupId: 'g-tools-timeout',
        botNickname: DEFAULT_PERSONA.name,
        clock: clockTimeout,
        enableStdin: false,
        output: () => undefined,
      });
      const timeoutCfg = buildTestConfig(tempTimeout.dir, {
        groups: { allowlist: ['g-tools-timeout'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
          turnTimeoutMs: 1_200,
        },
        tools: timeoutToolsCfg,
      });
      const timeoutRt = await BotRuntime.create({
        config: timeoutCfg,
        adapter: timeoutAdapter,
        llmClient: new FakeLlmClient(() => ({
          text: '',
          toolCalls: [{ id: 'c_hang', name: 'rt_hang_tool', arguments: {} }],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
        })),
        toolRegistry: hangRegistry,
        clock: clockTimeout,
        logWriter: () => undefined,
        onSessionLog: (entry) => timeoutSessionLogs.push(entry),
      });
      await timeoutRt.start();
      try {
        await timeoutAdapter.pushInputLine(`[uid:u-1] Alice: @${DEFAULT_PERSONA.name} 测试超时`);
        await timeoutRt.flushEvents();
        await clockTimeout.flush();
        expect(toolAbortSignal?.aborted).toBe(false);

        await clockTimeout.advanceBy(1_300);
        await timeoutRt.flushEvents();
        expect(toolAbortSignal?.aborted).toBe(true);
        expect(
          timeoutSessionLogs.some(
            (l) => l.kind === 'turn_finished' && l.data?.['reason'] === 'turn_timeout',
          ),
        ).toBe(true);
        expect((await timeoutRt.budgetLedger.getDaySummary()).globalReservedTokens).toBe(0);
      } finally {
        await timeoutRt.stop();
      }
    } finally {
      tempTimeout.cleanup();
    }
  });

  it('b41.106.2: BotRuntime wires gateLlmClient/SemanticJudge end-to-end when enabled and makes zero extra calls when disabled', async () => {
    const temp = createTempDir();
    try {
      const clockOff = new ManualClock(BASE_TIME);
      const gateCallsOff: LlmChatRequest[] = [];
      const simAdapterOff = new SimAdapter({
        groupId: 'g-rt-m72-off',
        botNickname: DEFAULT_PERSONA.name,
        clock: clockOff,
        enableStdin: false,
        output: () => undefined,
      });
      const cfgOff = buildTestConfig(temp.dir, {
        store: { dataDir: path.join(temp.dir, 'off-data') },
        groups: { allowlist: ['g-rt-m72-off'] },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
        },
      });
      const rtOff = await BotRuntime.create({
        config: cfgOff,
        adapter: simAdapterOff,
        llmClient: new FakeLlmClient(() => ({
          text: '',
          toolCalls: [
            {
              id: 'c_off',
              name: 'send_messages',
              arguments: { messages: [{ text: '用的什么系统？' }] },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 },
        })),
        gateLlmClient: new FakeLlmClient((req) => {
          gateCallsOff.push(req);
          return { text: '{}', toolCalls: [], stopReason: 'stop' };
        }),
        clock: clockOff,
        random: () => 0.99,
        logWriter: () => undefined,
      });
      await rtOff.start();
      try {
        await simAdapterOff.pushInputLine(`[uid:u-1] 甲: @${DEFAULT_PERSONA.name} 程序打不开`);
        await rtOff.flushEvents();
        await clockOff.advanceBy(2_000);
        await rtOff.waitForSessionsIdle();
        expect(gateCallsOff).toHaveLength(0);
      } finally {
        await rtOff.stop();
      }

      // Enabled runtime: gate slot client receives bounded local-coded prompt, settles budget, and drives 20s delayed continuation
      const clockOn = new ManualClock(BASE_TIME + 100_000);
      const gateRequestsOn: LlmChatRequest[] = [];
      const chatRequestsOn: LlmChatRequest[] = [];
      const sentLinesOn: string[] = [];
      const sessionLogsOn: SessionLogEntry[] = [];
      const simAdapterOn = new SimAdapter({
        groupId: 'g-rt-m72-on',
        botNickname: DEFAULT_PERSONA.name,
        clock: clockOn,
        enableStdin: false,
        output: (line) => sentLinesOn.push(line),
      });
      const defaults = createDefaultBehaviorConfig();
      const cfgOn = buildTestConfig(temp.dir, {
        store: { dataDir: path.join(temp.dir, 'on-data') },
        groups: { allowlist: ['g-rt-m72-on'] },
        behavior: {
          ...defaults,
          aliases: ['mio'],
          mentionDebounceMs: 0,
          cooldownMs: 30_000,
          conversationContinuation: {
            ...defaults.conversationContinuation,
            enabled: true,
            ttlMs: 120_000,
          },
          semanticJudgment: {
            ...defaults.semanticJudgment,
            enabled: true,
          },
          tiers: {
            ...defaults.tiers,
            normal: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 1_500,
              maxCoalesceMs: 4_500,
            },
          },
        },
      });

      const rtOn = await BotRuntime.create({
        config: cfgOn,
        adapter: simAdapterOn,
        llmClient: new FakeLlmClient((req) => {
          chatRequestsOn.push(req);
          const text =
            chatRequestsOn.length === 1 ? '用的什么系统？' : 'Mac 重启没用可以检查下权限';
          return {
            text: '',
            toolCalls: [
              {
                id: `c_on_${chatRequestsOn.length}`,
                name: 'send_messages',
                arguments: { messages: [{ text }] },
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          };
        }),
        gateLlmClient: new FakeLlmClient((req) => {
          gateRequestsOn.push(req);
          const prompt =
            typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';
          const m = /\[(m\d+)\s[^\]]*\][^\n]*重启也没用/.exec(prompt);
          if (m?.[1] !== undefined) {
            return {
              text: JSON.stringify({
                target: 'me',
                topicRelation: 'bot_thread_continuation',
                evidenceStrength: 'strong',
                intent: 'answer_question',
                decision: 'respond_now',
                targetMessageRef: m[1],
              }),
              toolCalls: [],
              stopReason: 'stop',
              usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 },
            };
          }
          return {
            text: JSON.stringify({
              target: 'other_member',
              topicRelation: 'unrelated',
              evidenceStrength: 'none',
              intent: 'chitchat',
              decision: 'silent',
            }),
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 70, outputTokens: 18, totalTokens: 88 },
          };
        }),
        clock: clockOn,
        random: () => 0.99,
        logWriter: () => undefined,
        onSessionLog: (entry) => sessionLogsOn.push(entry),
      });
      await rtOn.start();
      try {
        await simAdapterOn.pushInputLine(`[uid:u-alice] 甲: @${DEFAULT_PERSONA.name} 程序打不开`);
        await rtOn.flushEvents();
        await clockOn.advanceBy(2_000);
        await rtOn.waitForSessionsIdle();
        expect(chatRequestsOn).toHaveLength(1);
        expect(gateRequestsOn).toHaveLength(0);

        await clockOn.advanceBy(5_000);
        await simAdapterOn.pushInputLine('[uid:u-bob] 乙: 晚上吃啥');
        await rtOn.flushEvents();
        await clockOn.advanceBy(2_000);
        await rtOn.waitForSessionsIdle();
        expect(gateRequestsOn).toHaveLength(0);

        await clockOn.advanceBy(13_000);
        await simAdapterOn.pushInputLine('[uid:u-alice] 甲: Mac，重启也没用');
        await rtOn.flushEvents();
        await clockOn.advanceBy(1_500); // flush debounce -> semantic judge -> responder -> typing sleep
        await rtOn.flushEvents();
        await clockOn.advanceBy(2_000); // finish typing delay
        await rtOn.waitForSessionsIdle();

        expect(gateRequestsOn).toHaveLength(1);
        expect(chatRequestsOn).toHaveLength(2);
        expect(sentLinesOn.some((l) => l.includes('Mac 重启没用可以检查下权限'))).toBe(true);
        expect(
          sessionLogsOn.some(
            (l) => l.kind === 'gate_decision' && l.data?.['reason'] === 'semantic_respond_now',
          ),
        ).toBe(true);
        // Judge prompt never contains raw userId or groupId
        const gateUserMsg = gateRequestsOn[0]?.messages[0]?.content;
        const gatePromptText = `${gateRequestsOn[0]?.system ?? ''}\n${typeof gateUserMsg === 'string' ? gateUserMsg : ''}`;
        expect(gatePromptText).not.toContain('u-alice');
        expect(gatePromptText).not.toContain('u-bob');
        expect(gatePromptText).not.toContain('g-rt-m72-on');
        // Budget ledger includes both chat (100+100) and semantic judge (90) tokens
        const daySummary = await rtOn.budgetLedger.getDaySummary();
        expect(daySummary.globalUsedTokens).toBe(290);
        expect(daySummary.globalReservedTokens).toBe(0);
      } finally {
        await rtOn.stop();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.106.5.6: preserves original admin command and allowlist behavior while emitting anonymous pre_gate_exit diagnostics', async () => {
    const temp = createTempDir();
    try {
      const clock = new ManualClock(BASE_TIME);
      const createTestBotAdapter = () => {
        const handlers = new Set<import('../src/core/adapter.js').AdapterEventHandler>();
        const sends: Array<{ groupId: string; text: string }> = [];
        return {
          platform: 'qqbot' as const,
          selfUserId: 'BOT_SELF_RT_5F',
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
          sends,
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
          onEvent: (handler: import('../src/core/adapter.js').AdapterEventHandler) => {
            handlers.add(handler);
            return () => {
              handlers.delete(handler);
            };
          },
          onMessage: () => () => undefined,
          getSendPolicy: () => ({ mode: 'free' as const }),
          sendGroupMessage: (
            gid: string,
            msg: { segments: readonly { type: string; text?: string }[] },
          ) => {
            const text = msg.segments
              .filter((s) => s.type === 'text')
              .map((s) => s.text ?? '')
              .join('');
            sends.push({ groupId: gid, text });
            return Promise.resolve({ messageId: `out-${sends.length}`, timestamp: clock.now() });
          },
          emit: (event: import('../src/core/adapter.js').AdapterEvent) => {
            for (const h of handlers) {
              void h(event);
            }
          },
        };
      };

      const adapter = createTestBotAdapter();
      const sessionLogs: SessionLogEntry[] = [];
      const rawLines: string[] = [];
      const llm = new FakeLlmClient(() => ({
        text: '',
        toolCalls: [
          {
            id: 'tc-human-1',
            name: 'send_messages',
            arguments: { messages: [{ text: '收到正常点名' }] },
          },
        ],
        stopReason: 'tool_use',
      }));
      const cfg = buildTestConfig(path.join(temp.dir, 'pregate-diag'), {
        adapter: 'qqbot',
        groups: { allowlist: ['GROUP_RT_ALLOWED_5F'] },
        admin: { users: [{ platform: 'qqbot', userId: 'HUMAN_ADMIN_RT_5F' }], commandPrefix: '/' },
        behavior: {
          ...createDefaultBehaviorConfig(),
          mentionDebounceMs: 0,
          cooldownMs: 0,
        },
        humanize: {
          ...createDefaultHumanizeConfig(),
          firstDelayBaseMs: 0,
          firstDelayPerCharMs: 0,
          firstDelayMaxMs: 0,
        },
      });
      const runtime = await BotRuntime.create({
        config: cfg,
        adapter,
        llmClient: llm,
        clock,
        random: () => 0,
        verbose: true,
        logWriter: (line) => rawLines.push(line),
        onSessionLog: (entry) => sessionLogs.push(entry),
      });
      await runtime.start();
      try {
        adapter.emit({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'GROUP_RT_ALLOWED_5F',
            messageId: 'HUMAN_AT_MSG_1',
            sender: { userId: 'HUMAN_USER_RT_5F', nickname: 'Alice' },
            timestamp: clock.now(),
            segments: [
              { type: 'at', userId: 'BOT_SELF_RT_5F' },
              { type: 'text', text: ' 你好' },
            ],
            isSelf: false,
          },
        });
        await runtime.flushEvents();
        await clock.advanceBy(100);
        await runtime.waitForSessionsIdle();

        expect(
          sessionLogs.filter(
            (entry) =>
              entry.kind === 'gate_decision' && entry.data?.['reason'] === 'direct_mention',
          ),
        ).toHaveLength(1);
        expect(sessionLogs.filter((entry) => entry.kind === 'pre_gate_exit')).toHaveLength(0);
        expect(llm.requests).toHaveLength(1);
        expect(adapter.sends).toHaveLength(1);

        const gatesBeforeAdmin = sessionLogs.filter(
          (entry) => entry.kind === 'gate_decision',
        ).length;
        adapter.emit({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'GROUP_RT_ALLOWED_5F',
            messageId: 'HUMAN_ADMIN_USAGE_1',
            sender: { userId: 'HUMAN_ADMIN_RT_5F', nickname: 'Boss' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/usage' }],
            isSelf: false,
          },
        });
        adapter.emit({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'GROUP_RT_ALLOWED_5F',
            messageId: 'HUMAN_NONADMIN_MUTE_1',
            sender: { userId: 'HUMAN_STRANGER_RT_5F', nickname: 'Stranger' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: '/mute' }],
            isSelf: false,
          },
        });
        adapter.emit({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'UNLISTED_GROUP_CANARY_5F',
            messageId: 'UNLISTED_MSG_1',
            sender: { userId: 'USER_UNLISTED_5F', nickname: 'User' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: 'hello' }],
            isSelf: false,
          },
        });
        adapter.emit({
          type: 'message.created',
          message: {
            platform: 'qqbot',
            groupId: 'UNLISTED_GROUP_CANARY_5F',
            messageId: 'UNLISTED_MSG_2',
            sender: { userId: 'USER_UNLISTED_5F', nickname: 'User' },
            timestamp: clock.now(),
            segments: [{ type: 'text', text: 'hello again' }],
            isSelf: false,
          },
        });
        await runtime.flushEvents();
        await runtime.waitForSessionsIdle();

        expect(sessionLogs.filter((entry) => entry.kind === 'gate_decision')).toHaveLength(
          gatesBeforeAdmin,
        );
        const adminPreExits = sessionLogs.filter(
          (entry) =>
            entry.kind === 'pre_gate_exit' && entry.data?.['reason'] === 'admin_command_handled',
        );
        expect(adminPreExits).toHaveLength(2);
        for (const entry of adminPreExits) {
          expect(Object.keys(entry.data ?? {})).toEqual(['reason']);
          expect(entry.detail).toBe('pre_gate_exit (admin_command_handled)');
        }
        expect(
          sessionLogs.filter(
            (entry) =>
              entry.kind === 'pre_gate_exit' && entry.data?.['reason'] === 'group_not_allowed',
          ),
        ).toHaveLength(2);
        expect(rawLines.filter((line) => line.includes('[runtime][allowlist]'))).toHaveLength(1);
        expect(
          rawLines.filter(
            (line) => line.includes('[verbose][pre_gate]') && line.includes('群未被许可'),
          ),
        ).toHaveLength(0);
        expect(llm.requests).toHaveLength(1);
        expect(adapter.sends).toHaveLength(2);
        expect(
          runtime.sessionManager.getSession('GROUP_RT_ALLOWED_5F')?.getSnapshot().sendable,
        ).toBe(true);
      } finally {
        await runtime.stop();
      }

      const formattedKnown = formatVerboseSessionLog({
        timestamp: clock.now(),
        platform: 'qqbot',
        groupId: 'RAW_GROUP_CANARY_LONG_OPENID_9999',
        kind: 'pre_gate_exit',
        state: 'idle',
        detail: 'RAW_DETAIL_SHOULD_NOT_APPEAR',
        data: { reason: 'admin_muted' },
      });
      expect(formattedKnown).toContain('[verbose][pre_gate][');
      expect(formattedKnown).toContain('管理员静音');
      expect(formattedKnown).not.toContain('RAW_GROUP_CANARY_LONG_OPENID_9999');
      expect(formattedKnown).not.toContain('RAW_DETAIL_SHOULD_NOT_APPEAR');

      const formattedUnknown = formatVerboseSessionLog({
        timestamp: clock.now(),
        platform: 'qqbot',
        groupId: 'RAW_GROUP_CANARY_LONG_OPENID_9999',
        kind: 'pre_gate_exit',
        state: 'idle',
        detail: 'RAW_DETAIL_SHOULD_NOT_APPEAR',
        data: { reason: 'SECRET_UNWHITELISTED_REASON_CANARY' },
      });
      expect(formattedUnknown).toContain('未知原因');
      expect(formattedUnknown).not.toContain('SECRET_UNWHITELISTED_REASON_CANARY');
    } finally {
      temp.cleanup();
    }
  });
});
