import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { createDefaultBudgetConfig, type BudgetConfig } from '../src/config/index.js';
import { BudgetLedger } from '../src/core/budget.js';
import {
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_RESERVE_INPUT_TOKENS,
  SearchError,
  createDeepSeekSearchProvider,
  type SearchProviderSearchOptions,
} from '../src/tools/index.js';

const NOW = 1_765_000_000_000;
const API_KEY = 'sk-DEEPSEEK-FAKE-KEY-9f3a';
const QUERY = 'secret deepseek query';
const GROUP_KEY = 'sim:g1';

function makeLedgerConfig(overrides: Partial<BudgetConfig> = {}): BudgetConfig {
  return { ...createDefaultBudgetConfig(), ...overrides };
}

function makeLedger(overrides: Partial<BudgetConfig> = {}): BudgetLedger {
  return new BudgetLedger({ config: makeLedgerConfig(overrides), clock: new ManualClock(NOW) });
}

async function budgetState(ledger: BudgetLedger): Promise<{
  readonly used: number;
  readonly reserved: number;
}> {
  const status = await ledger.getGroupStatus(GROUP_KEY);
  return { used: status.snapshot.globalUsedTokens, reserved: status.snapshot.globalReservedTokens };
}

interface CapturedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

function makeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  readonly fetch: typeof fetch;
  readonly requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    requests.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  }) as typeof fetch;
  return { fetch: fakeFetch, requests };
}

function searchOptions(
  overrides: Partial<SearchProviderSearchOptions> = {},
): SearchProviderSearchOptions {
  return { maxResults: 3, groupKey: GROUP_KEY, isDirectMention: true, ...overrides };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function successPayload(options: {
  readonly results?: readonly unknown[];
  readonly usage?: unknown;
  readonly content?: readonly unknown[];
}): Record<string, unknown> {
  const content = options.content ?? [
    { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: QUERY } },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srv_1',
      content: options.results ?? [
        {
          type: 'web_search_result',
          title: '官方站点',
          url: 'https://example.com/a',
          snippet: '摘要文本',
          page_age: '2026-01-01',
          encrypted_content: 'x'.repeat(16),
        },
      ],
    },
    { type: 'text', text: '模型的一句话回答（应被忽略）' },
  ];
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: DEEPSEEK_DEFAULT_MODEL,
    stop_reason: 'max_tokens',
    content,
    usage: options.usage ?? {
      input_tokens: 2_912,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 256,
      output_tokens: 52,
    },
  };
}

async function expectSearchError(promise: Promise<unknown>): Promise<SearchError> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(SearchError);
    return error as SearchError;
  }
  throw new Error('expected the provider to throw');
}

describe('DeepSeek 联网搜索适配器', () => {
  it('按 Anthropic 兼容接口发送请求，只取标题/链接/摘要并按 usage 结算', async () => {
    const ledger = makeLedger();
    const { fetch, requests } = makeFetch(() => jsonResponse(successPayload({})));
    const provider = createDeepSeekSearchProvider({ apiKey: API_KEY, budgetLedger: ledger, fetch });
    const controller = new AbortController();

    const results = await provider.search(QUERY, searchOptions({ signal: controller.signal }));

    expect(results).toEqual([
      { title: '官方站点', url: 'https://example.com/a', snippet: '摘要文本' },
    ]);

    const request = requests[0];
    expect(request?.url).toBe('https://api.deepseek.com/anthropic/v1/messages');
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('error');
    expect(request?.init.signal).toBe(controller.signal);
    expect(request?.init.headers).toEqual({
      'x-api-key': API_KEY,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    });
    const rawBody = request?.init.body;
    if (typeof rawBody !== 'string') {
      throw new Error('expected a JSON string body');
    }
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    expect(body['model']).toBe(DEEPSEEK_DEFAULT_MODEL);
    expect(body['max_tokens']).toBe(256);
    expect(body['thinking']).toEqual({ type: 'disabled' });
    expect(body['tools']).toEqual([
      { type: 'web_search_20250305', name: 'web_search', max_uses: 1 },
    ]);
    expect(String((body['messages'] as { content: string }[])[0]?.content)).toContain(QUERY);

    const state = await budgetState(ledger);
    expect(state.reserved).toBe(0);
    // input 2912 + cache_read 256 + output 52
    expect(state.used).toBe(2_912 + 256 + 52);
  });

  it('缺 snippet 给空串，空结果数组返回空列表，忽略模型文字回答', async () => {
    const ledger = makeLedger();
    const { fetch } = makeFetch(() =>
      jsonResponse(
        successPayload({
          results: [{ type: 'web_search_result', title: '无摘要', url: 'https://example.com/b' }],
        }),
      ),
    );
    const provider = createDeepSeekSearchProvider({ apiKey: API_KEY, budgetLedger: ledger, fetch });
    expect(await provider.search(QUERY, searchOptions())).toEqual([
      { title: '无摘要', url: 'https://example.com/b', snippet: '' },
    ]);

    const emptyLedger = makeLedger();
    const empty = makeFetch(() => jsonResponse(successPayload({ results: [] })));
    const emptyProvider = createDeepSeekSearchProvider({
      apiKey: API_KEY,
      budgetLedger: emptyLedger,
      fetch: empty.fetch,
    });
    expect(await emptyProvider.search(QUERY, searchOptions())).toEqual([]);
    expect((await budgetState(emptyLedger)).reserved).toBe(0);
  });

  it('按 maxResults 截断结果条数', async () => {
    const ledger = makeLedger();
    const many = Array.from({ length: 5 }, (_unused, index) => ({
      type: 'web_search_result',
      title: `t${index}`,
      url: `https://example.com/${index}`,
      snippet: 's',
    }));
    const { fetch } = makeFetch(() => jsonResponse(successPayload({ results: many })));
    const provider = createDeepSeekSearchProvider({ apiKey: API_KEY, budgetLedger: ledger, fetch });
    expect(await provider.search(QUERY, searchOptions({ maxResults: 2 }))).toHaveLength(2);
  });

  it('工具错误元素映射为固定 category 并结清预留', async () => {
    const cases: readonly { readonly code: string; readonly category: string }[] = [
      { code: 'too_many_requests', category: 'rate_limit' },
      { code: 'invalid_tool_input', category: 'invalid_request' },
      { code: 'query_too_long', category: 'invalid_request' },
      { code: 'unavailable', category: 'server' },
    ];
    for (const testCase of cases) {
      const ledger = makeLedger();
      const { fetch } = makeFetch(() =>
        jsonResponse(
          successPayload({
            results: [{ type: 'web_search_tool_result_error', error_code: testCase.code }],
          }),
        ),
      );
      const provider = createDeepSeekSearchProvider({
        apiKey: API_KEY,
        budgetLedger: ledger,
        fetch,
      });
      const error = await expectSearchError(provider.search(QUERY, searchOptions()));
      expect(error.category, testCase.code).toBe(testCase.category);
      const state = await budgetState(ledger);
      expect(state.reserved, testCase.code).toBe(0);
      expect(state.used, testCase.code).toBeGreaterThan(0);
    }
  });

  it('content 为单个错误对象时同样映射 category 并结清预留', async () => {
    const cases: readonly { readonly code: string; readonly category: string }[] = [
      { code: 'too_many_requests', category: 'rate_limit' },
      { code: 'invalid_tool_input', category: 'invalid_request' },
      { code: 'unknown_error', category: 'server' },
    ];
    for (const testCase of cases) {
      const ledger = makeLedger();
      const { fetch } = makeFetch(() =>
        jsonResponse(
          successPayload({
            content: [
              {
                type: 'server_tool_use',
                id: 'srv_1',
                name: 'web_search',
                input: { query: QUERY },
              },
              {
                type: 'web_search_tool_result',
                tool_use_id: 'srv_1',
                content: {
                  type: 'web_search_tool_result_error',
                  error_code: testCase.code,
                },
              },
            ],
          }),
        ),
      );
      const provider = createDeepSeekSearchProvider({
        apiKey: API_KEY,
        budgetLedger: ledger,
        fetch,
      });
      const error = await expectSearchError(provider.search(QUERY, searchOptions()));
      expect(error.category, testCase.code).toBe(testCase.category);
      const state = await budgetState(ledger);
      expect(state.reserved, testCase.code).toBe(0);
      expect(state.used, testCase.code).toBeGreaterThan(0);
    }
  });

  it('没有 web_search_tool_result 块时按 bad_response 处理', async () => {
    const ledger = makeLedger();
    const { fetch } = makeFetch(() =>
      jsonResponse(
        successPayload({
          content: [
            { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: QUERY } },
            { type: 'text', text: '只用模型自己的知识回答' },
          ],
        }),
      ),
    );
    const provider = createDeepSeekSearchProvider({ apiKey: API_KEY, budgetLedger: ledger, fetch });
    const error = await expectSearchError(provider.search(QUERY, searchOptions()));
    expect(error.category).toBe('bad_response');
    expect((await budgetState(ledger)).reserved).toBe(0);
  });

  it('预算耗尽时不发请求也不留预留', async () => {
    const ledger = makeLedger({ dailyTokens: 1_000, reservedForMentionsRatio: 0.5 });
    const fake = makeFetch(() => jsonResponse(successPayload({})));
    const provider = createDeepSeekSearchProvider({
      apiKey: API_KEY,
      budgetLedger: ledger,
      fetch: fake.fetch,
    });
    const error = await expectSearchError(
      provider.search(QUERY, searchOptions({ isDirectMention: false })),
    );
    expect(error.category).toBe('budget');
    expect(fake.requests).toHaveLength(0);
    const state = await budgetState(ledger);
    expect(state.reserved).toBe(0);
    expect(state.used).toBe(0);
  });

  it('HTTP 4xx（含 429）释放预留，5xx / 网络 / 中止 / 无法解析按超时结算', async () => {
    const cases: readonly {
      readonly label: string;
      readonly handler: () => Response | Promise<Response>;
      readonly category: string;
      readonly expectUsed: 'zero' | 'reserved';
    }[] = [
      {
        label: '401',
        handler: () => new Response('unauthorized', { status: 401 }),
        category: 'auth',
        expectUsed: 'zero',
      },
      {
        label: '429',
        handler: () => new Response('rate limited', { status: 429 }),
        category: 'rate_limit',
        expectUsed: 'zero',
      },
      {
        label: '422',
        handler: () => new Response('bad request', { status: 422 }),
        category: 'invalid_request',
        expectUsed: 'zero',
      },
      {
        label: '500',
        handler: () => new Response('boom', { status: 500 }),
        category: 'server',
        expectUsed: 'reserved',
      },
      {
        label: 'network',
        handler: () => Promise.reject(new Error(`connect failed ${API_KEY}`)),
        category: 'server',
        expectUsed: 'reserved',
      },
      {
        label: 'not-json',
        handler: () => new Response('<html>nope</html>', { status: 200 }),
        category: 'bad_response',
        expectUsed: 'reserved',
      },
      {
        label: 'wrong-shape',
        handler: () => jsonResponse({ content: 'nope' }),
        category: 'bad_response',
        expectUsed: 'reserved',
      },
    ];

    for (const testCase of cases) {
      const ledger = makeLedger();
      const { fetch } = makeFetch(testCase.handler);
      const provider = createDeepSeekSearchProvider({
        apiKey: API_KEY,
        budgetLedger: ledger,
        fetch,
      });
      const error = await expectSearchError(provider.search(QUERY, searchOptions()));
      expect(error.category, testCase.label).toBe(testCase.category);
      expect(error.message).not.toContain(API_KEY);
      expect(error.message).not.toContain(QUERY);
      const state = await budgetState(ledger);
      expect(state.reserved, testCase.label).toBe(0);
      if (testCase.expectUsed === 'zero') {
        expect(state.used, testCase.label).toBe(0);
      } else {
        const multiplier = makeLedgerConfig().inputReserveMultiplier ?? 1.25;
        expect(state.used, testCase.label).toBe(
          Math.ceil(DEEPSEEK_RESERVE_INPUT_TOKENS * multiplier) + 256,
        );
      }
    }

    // Abort while in flight settles as timeout too.
    const ledger = makeLedger();
    const controller = new AbortController();
    const aborting = makeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
          controller.abort(new Error('turn cancelled'));
        }),
    );
    const provider = createDeepSeekSearchProvider({
      apiKey: API_KEY,
      budgetLedger: ledger,
      fetch: aborting.fetch,
    });
    const abortError = await expectSearchError(
      provider.search(QUERY, searchOptions({ signal: controller.signal })),
    );
    expect(abortError.category).toBe('server');
    expect((await budgetState(ledger)).reserved).toBe(0);
  });

  it('缺少 groupKey 时直接报错且不发请求', async () => {
    const ledger = makeLedger();
    const { fetch, requests } = makeFetch(() => jsonResponse(successPayload({})));
    const provider = createDeepSeekSearchProvider({ apiKey: API_KEY, budgetLedger: ledger, fetch });
    const error = await expectSearchError(
      provider.search(QUERY, searchOptions({ groupKey: undefined })),
    );
    expect(error.category).toBe('invalid_request');
    expect(requests).toHaveLength(0);
    expect((await budgetState(ledger)).reserved).toBe(0);
  });

  it('响应体超过 4 MiB 时按 bad_response 处理且不留预留', async () => {
    const ledger = makeLedger();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        const chunk = encoder.encode('x'.repeat(64 * 1024));
        for (let index = 0; index < 70; index += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const { fetch } = makeFetch(() => new Response(stream, { status: 200 }));
    const provider = createDeepSeekSearchProvider({ apiKey: API_KEY, budgetLedger: ledger, fetch });
    const error = await expectSearchError(provider.search(QUERY, searchOptions()));
    expect(error.category).toBe('bad_response');
    expect((await budgetState(ledger)).reserved).toBe(0);
  });
});
