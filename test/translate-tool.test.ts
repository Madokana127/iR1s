import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  createDefaultBudgetConfig,
  createDefaultToolsConfig,
  type BudgetConfig,
} from '../src/config/index.js';
import {
  BudgetLedger,
  estimateChatRequestTokens,
  type ReserveAttemptOptions,
} from '../src/core/budget.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../src/llm/index.js';
import {
  TRANSLATE_SYSTEM_PROMPT,
  TRANSLATE_TOOL_MAX_TEXT_CHARS,
  TRANSLATE_TOOL_NAME,
  createTranslateToolProvider,
  type ToolCallContext,
} from '../src/tools/index.js';
import { ToolRegistry } from '../src/tools/index.js';
import { ToolTimeoutAbortError, type ToolOutput } from '../src/tools/types.js';

const NOW = 1_765_000_000_000;
const GROUP_KEY = 'sim:g1';
const MAX_OUTPUT_TOKENS = 100;

function makeBudgetConfig(overrides: Partial<BudgetConfig> = {}): BudgetConfig {
  return { ...createDefaultBudgetConfig(), ...overrides };
}

class RecordingLedger extends BudgetLedger {
  public readonly reserves: ReserveAttemptOptions[] = [];

  override async reserveForAttempt(options: ReserveAttemptOptions) {
    this.reserves.push(options);
    return super.reserveForAttempt(options);
  }
}

function makeLedger(config: BudgetConfig = makeBudgetConfig()): RecordingLedger {
  return new RecordingLedger({ config, clock: new ManualClock(NOW) });
}

function makeContext(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    groupKey: GROUP_KEY,
    turnId: 'turn-1',
    signal: new AbortController().signal,
    isDirectMention: true,
    ...overrides,
  };
}

class FakeTranslateClient implements LlmClient {
  public readonly provider = 'fake-translate';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-translate-model';
  public readonly requests: LlmChatRequest[] = [];
  private readonly handler: (request: LlmChatRequest, attempt: number) => Promise<LlmChatResponse>;

  constructor(handler: (request: LlmChatRequest, attempt: number) => Promise<LlmChatResponse>) {
    this.handler = handler;
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return this.handler(request, this.requests.length);
  }
}

function successResponse(text: string): LlmChatResponse {
  return {
    text,
    toolCalls: [],
    stopReason: 'stop',
    usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
  };
}

async function usedAndReserved(ledger: BudgetLedger): Promise<{
  readonly used: number;
  readonly reserved: number;
  readonly groupKey: string;
}> {
  const status = await ledger.getGroupStatus(GROUP_KEY);
  return {
    used: status.snapshot.globalUsedTokens,
    reserved: status.snapshot.globalReservedTokens,
    groupKey: status.groupKey,
  };
}

function buildProvider(
  client: LlmClient,
  ledger: BudgetLedger,
): ReturnType<typeof createTranslateToolProvider> {
  return createTranslateToolProvider({
    llmClient: client,
    budgetLedger: ledger,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
  });
}

describe('translate 工具', () => {
  it('成功后按实际 usage 入账，且没有挂起的预留', async () => {
    const ledger = makeLedger();
    const client = new FakeTranslateClient(() => Promise.resolve(successResponse('  你好  ')));
    const provider = buildProvider(client, ledger);

    const output = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: '  Hello world  ', target_lang: '简体中文' },
      makeContext(),
    );
    expect(output).toEqual({ ok: true, text: '你好' });

    const state = await usedAndReserved(ledger);
    expect(state.reserved).toBe(0);
    expect(state.used).toBe(150);
    expect(state.groupKey).toBe(GROUP_KEY);

    // 记账键与通话回合一致（不带 platform 前缀的 groupKey 原样使用），并按点名预算记账
    expect(ledger.reserves).toHaveLength(1);
    expect(ledger.reserves[0]?.groupId).toBe(GROUP_KEY);
    expect(ledger.reserves[0]?.isMention).toBe(true);

    // 请求本身：system 严格静态（不含目标语言），目标语言与待翻译数据都放在用户消息里。
    const request = client.requests[0];
    expect(request?.system).toBe(TRANSLATE_SYSTEM_PROMPT);
    expect(request?.system).not.toContain('简体中文');
    const userContent = request?.messages[0]?.content;
    expect(typeof userContent).toBe('string');
    expect(userContent as string).toContain('Target language: "简体中文"');
    expect(userContent as string).toContain('Text to translate:');
    expect(userContent as string).toContain('Hello world');
    expect(request?.signal).toBeDefined();
  });

  it('缺省 isDirectMention 时按非点名预算记账', async () => {
    const ledger = makeLedger();
    const client = new FakeTranslateClient(() => Promise.resolve(successResponse('hi')));
    const provider = buildProvider(client, ledger);
    const ctx = makeContext();
    delete (ctx as { isDirectMention?: boolean }).isDirectMention;

    expect(
      await provider.call(TRANSLATE_TOOL_NAME, { text: 'hi', target_lang: 'English' }, ctx),
    ).toEqual({
      ok: true,
      text: 'hi',
    });
    expect(ledger.reserves[0]?.isMention).toBe(false);
  });

  it('预算耗尽时不调用模型且不留预留', async () => {
    const ledger = makeLedger(
      makeBudgetConfig({ dailyTokens: 100, reservedForMentionsRatio: 0.5 }),
    );
    const client = new FakeTranslateClient(() => Promise.resolve(successResponse('never')));
    const provider = buildProvider(client, ledger);

    const output = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: 'Hello', target_lang: '简体中文' },
      makeContext({ isDirectMention: false }),
    );
    expect(output.ok).toBe(false);
    expect(output.ok ? '' : output.error).toContain('预算');
    expect(client.requests).toHaveLength(0);

    const state = await usedAndReserved(ledger);
    expect(state.reserved).toBe(0);
    expect(state.used).toBe(0);
  });

  it('模型抛错后释放/结清预留，错误文字不带供应商原文', async () => {
    const ledger = makeLedger();
    const client = new FakeTranslateClient(() =>
      Promise.reject(
        new LlmError({
          category: 'server',
          provider: 'fake-translate',
          message: 'upstream stack trace sk-provider-secret',
          statusCode: 502,
        }),
      ),
    );
    const provider = buildProvider(client, ledger);

    const output: ToolOutput = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: 'Hello', target_lang: '简体中文' },
      makeContext(),
    );
    expect(output.ok).toBe(false);
    const errorText = output.ok ? '' : output.error;
    expect(errorText).toContain('模型服务');
    expect(errorText).not.toContain('sk-provider-secret');
    expect(errorText).not.toContain('stack trace');

    const state = await usedAndReserved(ledger);
    expect(state.reserved).toBe(0);
  });

  it('非 LlmError 异常同样结清预留', async () => {
    const ledger = makeLedger();
    const client = new FakeTranslateClient(() => Promise.reject(new Error('boom')));
    const provider = buildProvider(client, ledger);

    const output = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: 'Hello', target_lang: '简体中文' },
      makeContext(),
    );
    expect(output.ok).toBe(false);
    expect((await usedAndReserved(ledger)).reserved).toBe(0);
  });

  it('超时 abort 与回合取消都不会留下挂起预留', async () => {
    for (const reason of [
      new ToolTimeoutAbortError(TRANSLATE_TOOL_NAME, 8_000),
      new Error('turn cancelled'),
    ]) {
      const ledger = makeLedger();
      const controller = new AbortController();
      const client = new FakeTranslateClient((request) => {
        const abortError = new LlmError({
          category: 'cancelled',
          provider: 'fake-translate',
          message: 'aborted',
        });
        if (request.signal?.aborted === true) {
          return Promise.reject(abortError);
        }
        return new Promise<LlmChatResponse>((_resolve, reject) => {
          request.signal?.addEventListener('abort', () => reject(abortError), { once: true });
        });
      });
      const provider = buildProvider(client, ledger);

      const pending = provider.call(
        TRANSLATE_TOOL_NAME,
        { text: 'Hello', target_lang: '简体中文' },
        makeContext({ signal: controller.signal }),
      );
      controller.abort(reason);
      const output = await pending;

      expect(output.ok).toBe(false);
      expect(output.ok ? '' : output.error).toContain(
        reason instanceof ToolTimeoutAbortError ? '超时' : '取消',
      );
      const state = await usedAndReserved(ledger);
      expect(state.reserved).toBe(0);
    }
  });

  it('传输重试时两次尝试都入账，且没有挂起预留', async () => {
    const ledger = makeLedger();
    const client = new FakeTranslateClient((request, attempt) => {
      if (attempt === 1) {
        return (async () => {
          await request.onBeforeRetryAttempt?.(2, {
            attempt: 1,
            outcome: 'timeout',
            usage: 'unknown',
          });
          return {
            text: '你好',
            toolCalls: [],
            stopReason: 'stop',
            usage: { inputTokens: 200, outputTokens: 300, totalTokens: 500 },
            attempts: 2,
          };
        })();
      }
      return Promise.resolve(successResponse('unexpected'));
    });
    const provider = buildProvider(client, ledger);

    const output = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: 'Hello', target_lang: '简体中文' },
      makeContext(),
    );
    expect(output).toEqual({ ok: true, text: '你好' });
    expect(client.requests).toHaveLength(1); // one chat() call carrying the retry hook

    const estimated = estimateChatRequestTokens(client.requests[0]!);
    const multiplier = makeBudgetConfig().inputReserveMultiplier ?? 1.25;
    const firstAttemptSettled = Math.max(1, Math.ceil(estimated * multiplier) + MAX_OUTPUT_TOKENS);
    const state = await usedAndReserved(ledger);
    expect(state.reserved).toBe(0);
    expect(state.used).toBe(firstAttemptSettled + 500);
    expect(ledger.reserves).toHaveLength(2);
  });

  it('重试时预算耗尽会结清上一次并失败', async () => {
    const ledger = makeLedger(makeBudgetConfig({ dailyTokens: 240 }));
    const client = new FakeTranslateClient((request) =>
      (async () => {
        await request.onBeforeRetryAttempt?.(2, {
          attempt: 1,
          outcome: 'timeout',
          usage: 'unknown',
        });
        return successResponse('你好');
      })(),
    );
    const provider = buildProvider(client, ledger);

    const output = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: 'Hello', target_lang: '简体中文' },
      makeContext(),
    );
    expect(output.ok).toBe(false);
    const state = await usedAndReserved(ledger);
    expect(state.reserved).toBe(0);
  });

  it('超长 text 与非法 target_lang 在调用前被拒绝', async () => {
    const ledger = makeLedger();
    const client = new FakeTranslateClient(() => Promise.resolve(successResponse('x')));
    const provider = buildProvider(client, ledger);

    const tooLong = await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: 'a'.repeat(TRANSLATE_TOOL_MAX_TEXT_CHARS + 1), target_lang: '简体中文' },
      makeContext(),
    );
    expect(tooLong.ok).toBe(false);
    expect(tooLong.ok ? '' : tooLong.error).toContain('text');

    for (const target of ['中文<script>', 'a'.repeat(33), '   ', 42]) {
      const bad = await provider.call(
        TRANSLATE_TOOL_NAME,
        { text: 'Hello', target_lang: target },
        makeContext(),
      );
      expect(bad.ok, String(target)).toBe(false);
    }

    expect(client.requests).toHaveLength(0);
    expect(ledger.reserves).toHaveLength(0);
    expect((await usedAndReserved(ledger)).reserved).toBe(0);
  });

  it('空输出与 content_filter 返回 ok:false，但预算照常结清', async () => {
    for (const response of [
      { text: '   ', toolCalls: [], stopReason: 'stop' as const },
      { text: 'blocked', toolCalls: [], stopReason: 'content_filter' as const },
    ]) {
      const ledger = makeLedger();
      const client = new FakeTranslateClient(() => Promise.resolve({ ...response }));
      const provider = buildProvider(client, ledger);

      const output = await provider.call(
        TRANSLATE_TOOL_NAME,
        { text: 'Hello', target_lang: '简体中文' },
        makeContext(),
      );
      expect(output.ok).toBe(false);
      const state = await usedAndReserved(ledger);
      expect(state.reserved).toBe(0);
      expect(state.used).toBeGreaterThan(0);
    }
  });

  it('日志不含待翻译正文与译文', async () => {
    const ledger = makeLedger();
    const logs: string[] = [];
    const client = new FakeTranslateClient(() => Promise.reject(new Error('boom')));
    const provider = createTranslateToolProvider({
      llmClient: client,
      budgetLedger: ledger,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      onLog: (entry) => {
        logs.push(`${entry.level}:${entry.event}:${entry.message}`);
      },
    });

    await provider.call(
      TRANSLATE_TOOL_NAME,
      { text: '秘密待翻译正文-SECRET-SOURCE', target_lang: '简体中文' },
      makeContext(),
    );
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('SECRET-SOURCE');
  });

  it('经 ToolRegistry 调用时结果带 untrusted 包装，且 isDirectMention 透传给 provider', async () => {
    const ledger = makeLedger(
      makeBudgetConfig({ dailyTokens: 400, reservedForMentionsRatio: 0.5 }),
    );
    const client = new FakeTranslateClient(() => Promise.resolve(successResponse('你好世界')));
    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true },
    });
    registry.registerProvider(buildProvider(client, ledger));

    const result = await registry.executeToolCall({
      name: TRANSLATE_TOOL_NAME,
      args: { text: 'Hello world', target_lang: '简体中文' },
      groupKey: GROUP_KEY,
      turnId: 'turn-1',
      round: 0,
      isDirectMention: true,
    });
    expect(result.status).toBe('ok');
    expect(result.content).toContain('<untrusted_data>');
    expect(result.content).toContain('你好世界');
    expect(result.rawText).toBe('你好世界');

    // 非点名回合留出的预算更少：同样的调用会因预算不足被拒绝（provider 直接返回错误）。
    const proactive = await registry.executeToolCall({
      name: TRANSLATE_TOOL_NAME,
      args: { text: 'Hello world', target_lang: '简体中文' },
      groupKey: GROUP_KEY,
      turnId: 'turn-2',
      round: 0,
      isDirectMention: false,
    });
    expect(proactive.status).toBe('error');
    expect(proactive.content).toContain('预算');

    await registry.close();
  });
});
