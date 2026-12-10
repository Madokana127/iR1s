import { describe, expect, it } from 'vitest';
import {
  SearchError,
  TAVILY_MAX_RESPONSE_BYTES,
  createTavilySearchProvider,
  type SearchProviderSearchOptions,
} from '../src/tools/index.js';
import { ToolTimeoutAbortError } from '../src/tools/types.js';

const API_KEY = 'tvly-FAKE-KEY-9f3a';
const QUERY = 'secret query text';
const SEARCH_OPTIONS: SearchProviderSearchOptions = {
  maxResults: 3,
  groupKey: 'sim:g1',
  isDirectMention: true,
};

interface CapturedRequest {
  readonly url: string;
  readonly init: RequestInit;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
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

async function expectSearchError(promise: Promise<unknown>): Promise<SearchError> {
  try {
    await promise;
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(SearchError);
    return error as SearchError;
  }
  throw new Error('expected the provider to throw');
}

describe('Tavily 搜索适配器', () => {
  it('按官方接口发送请求并只返回标题、链接与摘要', async () => {
    const { fetch, requests } = makeFetch(() =>
      jsonResponse({
        query: 'irrelevant',
        results: [
          {
            title: '标题',
            url: 'https://example.com/a',
            content: '摘要内容',
            score: 0.93,
            extra: 'ignored',
          },
          { title: '缺字段' },
          { title: 'b', url: 'https://example.com/b', content: 'snippet b' },
        ],
      }),
    );
    const provider = createTavilySearchProvider({ apiKey: API_KEY, fetch });
    const controller = new AbortController();

    const results = await provider.search(QUERY, {
      ...SEARCH_OPTIONS,
      signal: controller.signal,
    });

    expect(results).toEqual([
      { title: '标题', url: 'https://example.com/a', snippet: '摘要内容' },
      { title: 'b', url: 'https://example.com/b', snippet: 'snippet b' },
    ]);

    const request = requests[0];
    expect(request?.url).toBe('https://api.tavily.com/search');
    expect(request?.init.method).toBe('POST');
    expect(request?.init.redirect).toBe('error');
    expect(request?.init.signal).toBe(controller.signal);
    expect(request?.init.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    });
    const rawBody = request?.init.body;
    if (typeof rawBody !== 'string') {
      throw new Error('expected the request body to be a JSON string');
    }
    expect(JSON.parse(rawBody)).toEqual({
      query: QUERY,
      max_results: 3,
      search_depth: 'basic',
    });
  });

  it('自定义 baseUrl 时去掉尾部斜杠', async () => {
    const { fetch, requests } = makeFetch(() => jsonResponse({ results: [] }));
    const provider = createTavilySearchProvider({
      apiKey: API_KEY,
      fetch,
      baseUrl: 'https://proxy.example.com/',
    });
    await provider.search(QUERY, SEARCH_OPTIONS);
    expect(requests[0]?.url).toBe('https://proxy.example.com/search');
  });

  it('状态码映射为固定 category，且不回显响应体、查询词与密钥', async () => {
    const cases: readonly { readonly status: number; readonly category: string }[] = [
      { status: 401, category: 'auth' },
      { status: 403, category: 'auth' },
      { status: 429, category: 'rate_limit' },
      { status: 432, category: 'quota' },
      { status: 433, category: 'quota' },
      { status: 400, category: 'invalid_request' },
      { status: 422, category: 'invalid_request' },
      { status: 434, category: 'invalid_request' },
      { status: 500, category: 'server' },
      { status: 503, category: 'server' },
    ];

    for (const testCase of cases) {
      const { fetch } = makeFetch(
        () =>
          new Response(JSON.stringify({ detail: { error: `raw body ${API_KEY} ${QUERY}` } }), {
            status: testCase.status,
          }),
      );
      const provider = createTavilySearchProvider({ apiKey: API_KEY, fetch });
      const error = await expectSearchError(provider.search(QUERY, SEARCH_OPTIONS));
      expect(error.category, String(testCase.status)).toBe(testCase.category);
      expect(error.message).toContain(String(testCase.status));
      expect(error.message).not.toContain(API_KEY);
      expect(error.message).not.toContain(QUERY);
      expect(error.message).not.toContain('raw body');
    }
  });

  it('网络错误与中止都归为 server，且信息不含密钥或查询词', async () => {
    const network = makeFetch(() =>
      Promise.reject(new Error(`connect failed ${API_KEY} ${QUERY}`)),
    );
    const provider = createTavilySearchProvider({ apiKey: API_KEY, fetch: network.fetch });
    const networkError = await expectSearchError(provider.search(QUERY, SEARCH_OPTIONS));
    expect(networkError.category).toBe('server');
    expect(networkError.message).not.toContain(API_KEY);
    expect(networkError.message).not.toContain(QUERY);

    const controller = new AbortController();
    const aborting = makeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true },
          );
          controller.abort(new ToolTimeoutAbortError('web_search', 8_000));
        }),
    );
    const abortProvider = createTavilySearchProvider({ apiKey: API_KEY, fetch: aborting.fetch });
    const abortError = await expectSearchError(
      abortProvider.search(QUERY, { ...SEARCH_OPTIONS, signal: controller.signal }),
    );
    expect(abortError.category).toBe('server');
  });

  it('非 JSON 与结构不符都归为 bad_response', async () => {
    const bodies: readonly { readonly body: string; readonly status?: number }[] = [
      { body: '<html>not json</html>' },
      { body: 'null' },
      { body: '[]' },
      { body: '{"results": "nope"}' },
      { body: '{"other": 1}' },
    ];
    for (const { body, status } of bodies) {
      const { fetch } = makeFetch(
        () =>
          new Response(body, {
            status: status ?? 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      );
      const provider = createTavilySearchProvider({ apiKey: API_KEY, fetch });
      const error = await expectSearchError(provider.search(QUERY, SEARCH_OPTIONS));
      expect(error.category, body).toBe('bad_response');
      expect(error.message).not.toContain(API_KEY);
    }
  });

  it('响应体超过 1 MiB 时按 bad_response 处理', async () => {
    const oversized = `${'x'.repeat(TAVILY_MAX_RESPONSE_BYTES + 64)}`;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (let offset = 0; offset < oversized.length; offset += 64 * 1024) {
          controller.enqueue(encoder.encode(oversized.slice(offset, offset + 64 * 1024)));
        }
        controller.close();
      },
    });
    const { fetch } = makeFetch(
      () => new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );
    const provider = createTavilySearchProvider({ apiKey: API_KEY, fetch });
    const error = await expectSearchError(provider.search(QUERY, SEARCH_OPTIONS));
    expect(error.category).toBe('bad_response');
    expect(error.message).toContain('too large');
  });
});
