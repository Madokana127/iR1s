import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEEPSEEK_PROBE_KEY_ENV,
  PROBE_GATE_MESSAGE,
  PROBE_LIVE_FLAG,
  PROBE_MAX_RESULTS,
  PROBE_QUERY,
  TAVILY_PROBE_KEY_ENV,
  runSearchProbe,
  type ProbeRunOptions,
  type SearchProbeResult,
} from '../scripts/probe-search.js';

const TAVILY_KEY = 'probe-tavily-fake-key';
const DEEPSEEK_KEY = 'probe-deepseek-fake-key';
const SENTINEL = 'PROVIDER-TEXT-MUST-NOT-LEAK';
const TAVILY_ENDPOINT = 'https://api.tavily.com/search';
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/anthropic/v1/messages';
const QUERY = 'SQLite FTS5 documentation';
const LIVE = '--live';
const MAX_RESULTS = 2;
const TIMEOUT_MS = 8_000;
const TAVILY_MODEL = 'search_depth=basic';
const MODEL = 'deepseek-flash';
const TAVILY_LIMIT = 1_024 * 1_024;
const TAVILY_KEY_VAR = 'IR1S_PROBE_TAVILY_KEY';
const DEEPSEEK_KEY_VAR = 'IR1S_PROBE_DEEPSEEK_KEY';
const ENV = { [TAVILY_KEY_VAR]: TAVILY_KEY, [DEEPSEEK_KEY_VAR]: DEEPSEEK_KEY };
const REPORT_FIELDS = [
  'service',
  'model',
  'latencyMs',
  'category',
  'timedOut',
  'convertedResults',
  'validResults',
  'nonEmptySnippets',
  'raw',
  'globalReservedTokensAfter',
  'budgetSettled',
];
const RAW_FIELDS = [
  'shape',
  'resultCount',
  'nonEmptyTitle',
  'nonEmptyUrl',
  'nonEmptyContent',
  'missingContent',
  'emptyContent',
  'resultBlocks',
  'toolErrorBlocks',
];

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

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestAt(requests: readonly CapturedRequest[], index: number): CapturedRequest {
  const request = requests[index];
  if (request === undefined) throw new Error(`missing request ${index}`);
  return request;
}

function rawBody(request: CapturedRequest): string {
  const body = request.init.body;
  return typeof body === 'string' ? body : '';
}

function bodyOf(request: CapturedRequest): Record<string, unknown> {
  return JSON.parse(rawBody(request)) as Record<string, unknown>;
}

function probed(result: SearchProbeResult): Extract<SearchProbeResult, { status: 'probed' }> {
  if (result.status !== 'probed') throw new Error('probe was skipped');
  return result;
}

const TAVILY_OK = {
  query: SENTINEL,
  results: [
    { title: 'Alpha', url: 'https://example.com/a', content: 'summary-a' },
    { title: 'Beta', url: 'https://example.com/b', content: 'summary-b' },
  ],
};

function deepSeekPayload(
  options: {
    readonly content?: readonly unknown[];
    readonly usage?: unknown;
  } = {},
): Record<string, unknown> {
  const content = options.content ?? [
    { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: QUERY } },
    {
      type: 'web_search_tool_result',
      tool_use_id: 'srv_1',
      content: [
        {
          type: 'web_search_result',
          title: 'Alpha',
          url: 'https://example.com/a',
          snippet: 'snippet-a',
        },
        { type: 'web_search_result', title: 'Beta', url: 'https://example.com/b' },
        { type: 'web_search_result', title: 'Gamma', url: 'https://example.com/c', snippet: '' },
      ],
    },
    { type: 'text', text: SENTINEL },
  ];
  return {
    id: 'msg_probe',
    type: 'message',
    role: 'assistant',
    model: MODEL,
    content,
    usage: options.usage ?? { input_tokens: 120, output_tokens: 20 },
  };
}

function contentBlock(content: readonly unknown[]): readonly unknown[] {
  return [{ type: 'web_search_tool_result', tool_use_id: 'srv_1', content }];
}

function bothOk(): ReturnType<typeof makeFetch> {
  return makeFetch((url) =>
    url === TAVILY_ENDPOINT ? jsonResponse(TAVILY_OK) : jsonResponse(deepSeekPayload()),
  );
}

function run(fetchImpl: typeof fetch, overrides: Partial<ProbeRunOptions> = {}) {
  return runSearchProbe({ argv: [LIVE], env: ENV, fetch: fetchImpl, ...overrides });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runSearchProbe 开关', () => {
  it('缺少精确 --live 参数时不发请求', async () => {
    const cases: readonly (readonly string[])[] = [
      [],
      [LIVE, LIVE],
      [LIVE, 'extra'],
      ['extra', LIVE],
      ['LIVE'],
    ];
    for (const argv of cases) {
      const { fetch, requests } = bothOk();
      const result = await run(fetch, { argv });
      expect(result).toEqual({ status: 'skipped', message: PROBE_GATE_MESSAGE });
      expect(requests).toHaveLength(0);
    }
  });

  it('无精确 --live 时不读取环境变量', async () => {
    const env: Record<string, string | undefined> = {
      get [TAVILY_KEY_VAR](): string {
        throw new Error('env read before live check');
      },
      get [DEEPSEEK_KEY_VAR](): string {
        throw new Error('env read before live check');
      },
    };
    const { fetch, requests } = bothOk();
    const result = await runSearchProbe({ argv: [], env, fetch });
    expect(result).toEqual({ status: 'skipped', message: PROBE_GATE_MESSAGE });
    expect(requests).toHaveLength(0);
  });

  it('固定字面量与本文件断言一致', () => {
    expect(PROBE_LIVE_FLAG).toBe(LIVE);
    expect(PROBE_QUERY).toBe(QUERY);
    expect(PROBE_MAX_RESULTS).toBe(MAX_RESULTS);
    expect(TAVILY_PROBE_KEY_ENV).toBe(TAVILY_KEY_VAR);
    expect(DEEPSEEK_PROBE_KEY_ENV).toBe(DEEPSEEK_KEY_VAR);
  });

  it('缺少或空白密钥时不发请求', async () => {
    const cases: readonly Readonly<Record<string, string | undefined>>[] = [
      {},
      { [TAVILY_KEY_VAR]: TAVILY_KEY },
      { [DEEPSEEK_KEY_VAR]: DEEPSEEK_KEY },
      { [TAVILY_KEY_VAR]: '   ', [DEEPSEEK_KEY_VAR]: DEEPSEEK_KEY },
      { [TAVILY_KEY_VAR]: TAVILY_KEY, [DEEPSEEK_KEY_VAR]: ' ' },
    ];
    for (const env of cases) {
      const { fetch, requests } = bothOk();
      const result = await run(fetch, { env });
      expect(result).toEqual({ status: 'skipped', message: PROBE_GATE_MESSAGE });
      expect(requests).toHaveLength(0);
    }
  });
});

describe('runSearchProbe 请求形状', () => {
  it('固定端点与参数，各发一次，默认模型与独立 signal', async () => {
    const { fetch, requests } = bothOk();
    const result = probed(await run(fetch));

    expect(requests).toHaveLength(2);
    expect(requestAt(requests, 0).url).toBe(TAVILY_ENDPOINT);
    expect(requestAt(requests, 1).url).toBe(DEEPSEEK_ENDPOINT);
    expect(bodyOf(requestAt(requests, 0))).toEqual({
      query: QUERY,
      max_results: MAX_RESULTS,
      search_depth: 'basic',
    });
    expect(bodyOf(requestAt(requests, 1))).toMatchObject({
      model: MODEL,
      max_tokens: 256,
      thinking: { type: 'disabled' },
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }],
    });
    const deepSeekRequestBody = rawBody(requestAt(requests, 1));
    expect(deepSeekRequestBody).toContain(QUERY);
    expect(deepSeekRequestBody).toMatch(/"role":"user"/);
    expect(result.report.deepseek.model).toBe(MODEL);
    expect(result.report.tavily.model).toBe(TAVILY_MODEL);

    const tavilyHeaders = new Headers(requestAt(requests, 0).init.headers ?? {});
    expect(tavilyHeaders.get('authorization')).toBe(`Bearer ${TAVILY_KEY}`);
    expect(tavilyHeaders.get('content-type')).toBe('application/json');
    const deepSeekHeaders = new Headers(requestAt(requests, 1).init.headers ?? {});
    expect(deepSeekHeaders.get('x-api-key')).toBe(DEEPSEEK_KEY);
    expect(deepSeekHeaders.get('anthropic-version')).toBe('2023-06-01');
    expect(deepSeekHeaders.get('content-type')).toBe('application/json');

    const tavilySignal = requestAt(requests, 0).init.signal;
    const deepSeekSignal = requestAt(requests, 1).init.signal;
    expect(tavilySignal).toBeInstanceOf(AbortSignal);
    expect(deepSeekSignal).toBeInstanceOf(AbortSignal);
    expect(tavilySignal).not.toBe(deepSeekSignal);
    expect(tavilySignal?.aborted).toBe(false);
    expect(deepSeekSignal?.aborted).toBe(false);

    expect(result.exitCode).toBe(0);
    expect(result.report.tavily.category).toBe('ok');
    expect(result.report.tavily.convertedResults).toBe(2);
    expect(result.report.tavily.validResults).toBe(2);
    expect(result.report.tavily.nonEmptySnippets).toBe(2);
    expect(result.report.deepseek.budgetSettled).toBe(true);
    expect(result.report.deepseek.globalReservedTokensAfter).toBe(0);
  });
});

describe('runSearchProbe 失败隔离与脱敏', () => {
  it('Tavily 失败后仍请求 DeepSeek，退出码非零', async () => {
    const { fetch, requests } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? jsonResponse({ detail: SENTINEL }, 503)
        : jsonResponse(deepSeekPayload()),
    );
    const result = probed(await run(fetch));

    expect(requests).toHaveLength(2);
    expect(requestAt(requests, 1).url).toBe(DEEPSEEK_ENDPOINT);
    expect(result.report.tavily.category).toBe('server');
    expect(result.report.tavily.convertedResults).toBe(0);
    expect(result.report.tavily.raw.shape).toBe('unparseable');
    expect(result.report.deepseek.category).toBe('ok');
    expect(result.exitCode).toBe(1);
  });

  it('报告只含白名单字段，不回显明文、密钥或响应头', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fetch } = bothOk();
    const result = probed(await run(fetch));
    const serialized = JSON.stringify(result.report);

    expect(Object.keys(result.report.tavily).sort()).toEqual([...REPORT_FIELDS].sort());
    expect(Object.keys(result.report.tavily.raw).sort()).toEqual([...RAW_FIELDS].sort());
    expect(Object.keys(result.report.deepseek).sort()).toEqual([...REPORT_FIELDS].sort());
    expect(serialized).not.toContain(SENTINEL);
    expect(serialized).not.toContain(TAVILY_KEY);
    expect(serialized).not.toContain(DEEPSEEK_KEY);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe('Tavily 原始字段统计', () => {
  it('对照无效、缺失与空白字段', async () => {
    const { fetch } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? jsonResponse({
            results: [
              { title: 'Alpha', url: 'https://example.com/a', content: 'snip' },
              { title: 'Beta', url: 'https://example.com/b' },
              { title: '', url: 'https://example.com/c', content: 'snip-c' },
              { title: 'Delta', url: 'https://example.com/d', content: '' },
              42,
            ],
          })
        : jsonResponse(deepSeekPayload()),
    );
    const result = probed(await run(fetch));
    const tavily = result.report.tavily;

    expect(tavily.category).toBe('ok');
    expect(tavily.convertedResults).toBe(3);
    expect(tavily.validResults).toBe(2);
    expect(tavily.nonEmptySnippets).toBe(1);
    expect(tavily.raw).toEqual({
      shape: 'ok',
      resultCount: 5,
      nonEmptyTitle: 3,
      nonEmptyUrl: 4,
      nonEmptyContent: 2,
      missingContent: 1,
      emptyContent: 1,
      resultBlocks: 0,
      toolErrorBlocks: 0,
    });
  });
});

describe('DeepSeek 响应形状', () => {
  it('缺摘要与空白摘要分开计数，预算结清', async () => {
    const { fetch } = bothOk();
    const result = probed(await run(fetch));
    const deepseek = result.report.deepseek;

    expect(deepseek.category).toBe('ok');
    expect(deepseek.convertedResults).toBe(MAX_RESULTS);
    expect(deepseek.validResults).toBe(2);
    expect(deepseek.nonEmptySnippets).toBe(1);
    expect(deepseek.raw).toEqual({
      shape: 'ok',
      resultCount: 3,
      nonEmptyTitle: 3,
      nonEmptyUrl: 3,
      nonEmptyContent: 1,
      missingContent: 1,
      emptyContent: 1,
      resultBlocks: 1,
      toolErrorBlocks: 0,
    });
    expect(deepseek.budgetSettled).toBe(true);
    expect(deepseek.globalReservedTokensAfter).toBe(0);
    expect(result.exitCode).toBe(0);
  });

  it('结果块存在但没有结果时判为空结果', async () => {
    const { fetch } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? jsonResponse(TAVILY_OK)
        : jsonResponse(deepSeekPayload({ content: contentBlock([]) })),
    );
    const result = probed(await run(fetch));

    expect(result.report.deepseek.category).toBe('empty_results');
    expect(result.report.deepseek.convertedResults).toBe(0);
    expect(result.report.deepseek.raw.shape).toBe('empty_results');
    expect(result.report.deepseek.raw.resultBlocks).toBe(1);
    expect(result.exitCode).toBe(1);
  });

  it('缺少结果块时判为无结果块', async () => {
    const { fetch } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? jsonResponse(TAVILY_OK)
        : jsonResponse(deepSeekPayload({ content: [{ type: 'text', text: SENTINEL }] })),
    );
    const result = probed(await run(fetch));

    expect(result.report.deepseek.category).toBe('bad_response');
    expect(result.report.deepseek.raw.shape).toBe('no_result_block');
    expect(result.report.deepseek.raw.resultBlocks).toBe(0);
    expect(result.exitCode).toBe(1);
  });

  it('工具错误块映射为对应类别并计数', async () => {
    const { fetch } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? jsonResponse(TAVILY_OK)
        : jsonResponse(
            deepSeekPayload({
              content: contentBlock([
                { type: 'web_search_tool_result_error', error_code: 'query_too_long' },
              ]),
            }),
          ),
    );
    const result = probed(await run(fetch));

    expect(result.report.deepseek.category).toBe('invalid_request');
    expect(result.report.deepseek.raw.shape).toBe('tool_error');
    expect(result.report.deepseek.raw.toolErrorBlocks).toBe(1);
    expect(result.report.deepseek.validResults).toBe(0);
    expect(result.exitCode).toBe(1);
  });

  it('无效 JSON 判为 unparseable', async () => {
    const { fetch } = makeFetch(() => new Response('not-json-at-all', { status: 200 }));
    const result = probed(await run(fetch));

    expect(result.report.tavily.category).toBe('bad_response');
    expect(result.report.tavily.raw.shape).toBe('unparseable');
    expect(result.report.deepseek.category).toBe('bad_response');
    expect(result.report.deepseek.raw.shape).toBe('unparseable');
    expect(result.exitCode).toBe(1);
  });

  it('顶层结构无效判为 unparseable', async () => {
    const { fetch } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? jsonResponse({ results: { data: [] } })
        : jsonResponse({ content: { type: 'web_search_tool_result' } }),
    );
    const result = probed(await run(fetch));

    expect(result.report.tavily.raw.shape).toBe('unparseable');
    expect(result.report.deepseek.raw.shape).toBe('unparseable');
    expect(result.exitCode).toBe(1);
  });

  it('超出响应上限时判为 bad_response', async () => {
    const oversized = JSON.stringify({
      results: [],
      padding: 'x'.repeat(TAVILY_LIMIT + 1_024),
    });
    const { fetch } = makeFetch((url) =>
      url === TAVILY_ENDPOINT
        ? new Response(oversized, { status: 200 })
        : jsonResponse(deepSeekPayload()),
    );
    const result = probed(await run(fetch));

    expect(result.report.tavily.category).toBe('bad_response');
    expect(result.report.tavily.timedOut).toBe(false);
    expect(result.report.tavily.convertedResults).toBe(0);
    expect(result.report.tavily.raw.shape).toBe('unparseable');
    expect(result.report.deepseek.category).toBe('ok');
    expect(result.exitCode).toBe(1);
  });
});

describe('runSearchProbe 超时判定', () => {
  it('8 秒时中止 Tavily 请求且仍测 DeepSeek', async () => {
    vi.useFakeTimers();
    let aborted = false;
    const { fetch, requests } = makeFetch((url, init) => {
      if (url === DEEPSEEK_ENDPOINT) return jsonResponse(deepSeekPayload());
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener(
          'abort',
          () => {
            aborted = true;
            reject(new Error('aborted'));
          },
          { once: true },
        );
      });
    });

    const pending = run(fetch, { now: () => 0 });
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);
    const result = probed(await pending);

    expect(aborted).toBe(true);
    expect(requests).toHaveLength(2);
    expect(result.report.tavily.timedOut).toBe(true);
    expect(result.report.tavily.category).toBe('timeout');
    expect(result.report.tavily.latencyMs).toBe(0);
    expect(result.report.deepseek.category).toBe('ok');
    expect(result.exitCode).toBe(1);
  });

  it('注入耗时到达 8000 毫秒时即使定时器未触发也判超时', async () => {
    const times = [0, TIMEOUT_MS, TIMEOUT_MS, 8_100];
    let index = 0;
    const now = (): number => {
      const value = times[index];
      index += 1;
      return value ?? 0;
    };
    const { fetch } = bothOk();
    const result = probed(await run(fetch, { now }));

    expect(result.report.tavily.timedOut).toBe(true);
    expect(result.report.tavily.latencyMs).toBe(TIMEOUT_MS);
    expect(result.report.tavily.category).toBe('timeout');
    expect(result.report.deepseek.timedOut).toBe(false);
    expect(result.report.deepseek.latencyMs).toBe(100);
    expect(result.report.deepseek.category).toBe('ok');
    expect(result.exitCode).toBe(1);
  });
});
