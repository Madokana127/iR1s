import { z } from 'zod';
import {
  SearchError,
  type SearchErrorCategory,
  type SearchProvider,
  type SearchProviderSearchOptions,
  type SearchResult,
} from './web-search.js';

export const TAVILY_DEFAULT_BASE_URL = 'https://api.tavily.com';
export const TAVILY_SEARCH_PATH = '/search';
/** Hard cap on the response body; anything larger is treated as a malformed response. */
export const TAVILY_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface CreateTavilySearchProviderOptions {
  readonly apiKey: string;
  readonly fetch?: typeof fetch;
  readonly baseUrl?: string;
}

/** Only the fields we consume; unknown fields are stripped, extra items are dropped individually. */
const TavilyResultItemSchema = z.object({
  title: z.string(),
  url: z.string(),
  content: z.string(),
});

const TavilyResponseSchema = z.object({
  results: z.array(z.unknown()),
});

function errorForStatus(status: number): SearchErrorCategory {
  if (status === 401 || status === 403) {
    return 'auth';
  }
  if (status === 429) {
    return 'rate_limit';
  }
  if (status === 432 || status === 433) {
    return 'quota';
  }
  if (status >= 400 && status < 500) {
    return 'invalid_request';
  }
  if (status >= 500) {
    return 'server';
  }
  return 'bad_response';
}

/** Never includes the response body: only the status code is safe to surface. */
function statusError(status: number): SearchError {
  return new SearchError({
    category: errorForStatus(status),
    message: `Tavily search request failed with HTTP status ${status}`,
  });
}

function badResponseError(reason: string): SearchError {
  return new SearchError({
    category: 'bad_response',
    message: `Tavily search response invalid: ${reason}`,
  });
}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string | null> {
  const body = response.body;
  if (body === null) {
    return '';
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      const chunk = result.value;
      if (chunk !== undefined) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
    }
  } catch (error: unknown) {
    // Reclaim the connection on a failed read; the caller maps this to a fixed error.
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Tavily Search API adapter (`POST /search`, `search_depth: "basic"`).
 * A single call issues exactly one billable request: there are no retries here, and every
 * error message is provider-agnostic (no response body, query, API key or headers).
 */
export function createTavilySearchProvider(
  options: CreateTavilySearchProviderOptions,
): SearchProvider {
  const fetchImpl = options.fetch ?? fetch;
  const baseUrl = (options.baseUrl ?? TAVILY_DEFAULT_BASE_URL).replace(/\/+$/u, '');
  const endpoint = `${baseUrl}${TAVILY_SEARCH_PATH}`;

  return {
    name: 'tavily',
    async search(query: string, searchOptions: SearchProviderSearchOptions) {
      const requestInit: RequestInit = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query,
          max_results: searchOptions.maxResults,
          // Explicit basic depth: the automatic default costs 2 credits.
          search_depth: 'basic',
        }),
        redirect: 'error',
        ...(searchOptions.signal !== undefined ? { signal: searchOptions.signal } : {}),
      };

      let response: Response;
      try {
        response = await fetchImpl(endpoint, requestInit);
      } catch {
        throw new SearchError({
          category: 'server',
          message: 'Tavily search request failed before a response was received',
        });
      }

      if (!response.ok) {
        // Drain the body without reading it into memory; its content must never leak.
        await response.body?.cancel().catch(() => undefined);
        throw statusError(response.status);
      }

      let bodyText: string | null;
      try {
        bodyText = await readBodyWithLimit(response, TAVILY_MAX_RESPONSE_BYTES);
      } catch {
        throw badResponseError('read failed');
      }
      if (bodyText === null) {
        throw badResponseError('response too large');
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(bodyText) as unknown;
      } catch {
        throw badResponseError('not JSON');
      }

      const parsed = TavilyResponseSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw badResponseError('unexpected shape');
      }

      const results: SearchResult[] = [];
      for (const item of parsed.data.results) {
        const itemParsed = TavilyResultItemSchema.safeParse(item);
        if (!itemParsed.success) {
          continue;
        }
        results.push({
          title: itemParsed.data.title,
          url: itemParsed.data.url,
          snippet: itemParsed.data.content,
        });
      }
      return results;
    },
  };
}
