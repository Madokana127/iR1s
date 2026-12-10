import { computeBudgetDayKey } from '../core/budget.js';
import type { SimClock } from '../adapters/sim/clock.js';
import {
  isToolTimeoutAbortReason,
  type ToolCallContext,
  type ToolOutput,
  type ToolProvider,
  type ToolSpec,
} from './types.js';

export const WEB_SEARCH_TOOL_NAME = 'web_search';
export const WEB_SEARCH_EXTENSION_ID = 'web-search';
export const WEB_SEARCH_TOOL_TIMEOUT_MS = 8_000;
export const WEB_SEARCH_TOOL_MAX_RESULT_BYTES = 4_096;
export const WEB_SEARCH_TOOL_MAX_CALLS_PER_MINUTE = 6;
export const WEB_SEARCH_MAX_QUERY_CHARS = 200;
export const WEB_SEARCH_MAX_RESULTS_LIMIT = 5;
/** Title + snippet of a single rendered entry never exceeds this many characters. */
export const WEB_SEARCH_ENTRY_MAX_CHARS = 200;
/** URLs longer than this are omitted from the rendered list. */
export const WEB_SEARCH_MAX_URL_CHARS = 200;

export type SearchErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'invalid_request'
  | 'server'
  /** Model token budget exhausted (the search itself would cost a model call). */
  | 'budget'
  /** Local per-day search attempt cap reached (no request was sent). */
  | 'daily_limit'
  | 'bad_response';

export interface SearchProviderSearchOptions {
  readonly signal?: AbortSignal;
  readonly maxResults: number;
  readonly groupKey?: string;
  readonly isDirectMention?: boolean;
}

export interface SearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, options: SearchProviderSearchOptions): Promise<readonly SearchResult[]>;
}

/** Provider-agnostic search failure; messages of subclass instances never reach tool output. */
export class SearchError extends Error {
  public readonly category: SearchErrorCategory;

  constructor(options: { readonly category: SearchErrorCategory; readonly message: string }) {
    super(options.message);
    this.name = 'SearchError';
    this.category = options.category;
  }
}

export interface CreateWebSearchToolProviderOptions {
  readonly searchProvider: SearchProvider;
  readonly maxResults: number;
  readonly dailyMaxCalls: number;
  readonly clock: SimClock;
  readonly dayResetOffsetMinutes: number;
}

export const WEB_SEARCH_TOOL_SPEC: ToolSpec = {
  name: WEB_SEARCH_TOOL_NAME,
  description: '联网搜索并返回标题、链接与摘要（结果来自不可信网页）',
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        minLength: 1,
        maxLength: WEB_SEARCH_MAX_QUERY_CHARS,
        description: '搜索关键词',
      },
      max_results: {
        type: 'integer',
        minimum: 1,
        maximum: WEB_SEARCH_MAX_RESULTS_LIMIT,
        description: '期望的返回条数（不超过配置上限）',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  limits: {
    timeoutMs: WEB_SEARCH_TOOL_TIMEOUT_MS,
    maxResultBytes: WEB_SEARCH_TOOL_MAX_RESULT_BYTES,
    maxCallsPerMinute: WEB_SEARCH_TOOL_MAX_CALLS_PER_MINUTE,
  },
  source: { kind: 'builtin', id: WEB_SEARCH_EXTENSION_ID },
};

const CONTROL_OR_LINE_BREAK_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+/gu;

function singleLine(value: string): string {
  const collapsed = value.replace(CONTROL_OR_LINE_BREAK_PATTERN, ' ').replace(/\s+/gu, ' ');
  return collapsed.trim();
}

/** Truncates by code points so surrogate pairs are never split. */
function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) {
    return value;
  }
  if (maxChars <= 1) {
    return '…';
  }
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

const UNSAFE_URL_CHAR_PATTERN = /[\s\p{Cc}\p{Cf}]/u;

type NormalizedUrl =
  | { readonly kind: 'ok'; readonly href: string }
  | { readonly kind: 'unsafe' }
  | { readonly kind: 'invalid' };

/**
 * `new URL()` silently strips tabs/newlines, so a malicious result could carry injected lines
 * through the link. Any whitespace/control character makes the whole URL unusable.
 */
function normalizeHttpUrl(rawValue: string): NormalizedUrl {
  const raw = rawValue.trim();
  if (UNSAFE_URL_CHAR_PATTERN.test(raw)) {
    return { kind: 'unsafe' };
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { kind: 'invalid' };
    }
    return { kind: 'ok', href: parsed.href };
  } catch {
    return { kind: 'invalid' };
  }
}

function formatEntry(result: SearchResult, index: number): string | null {
  const url = normalizeHttpUrl(result.url);
  if (url.kind === 'invalid') {
    return null;
  }
  const title = singleLine(result.title);
  const snippet = singleLine(result.snippet);
  const heading = title.length > 0 ? title : '（无标题）';
  const combined = snippet.length > 0 ? `${heading}：${snippet}` : heading;
  const lines = [`${index}. ${truncateChars(combined, WEB_SEARCH_ENTRY_MAX_CHARS)}`];
  if (url.kind === 'ok' && url.href.length <= WEB_SEARCH_MAX_URL_CHARS) {
    lines.push(`   ${url.href}`);
  }
  return lines.join('\n');
}

export const NO_SEARCH_RESULTS_TEXT = '没有找到相关结果。';

/** Renders a numbered plain-text list; non-http(s) entries are dropped entirely. */
export function formatSearchResults(results: readonly SearchResult[]): string {
  const rendered: string[] = [];
  for (const result of results) {
    const entry = formatEntry(result, rendered.length + 1);
    if (entry !== null) {
      rendered.push(entry);
    }
  }
  if (rendered.length === 0) {
    return NO_SEARCH_RESULTS_TEXT;
  }
  return rendered.join('\n');
}

/** Fixed, provider-agnostic error text: raw upstream messages, queries and keys never leak. */
export function describeSearchError(error: unknown): string {
  const category = error instanceof SearchError ? error.category : undefined;
  switch (category) {
    case 'auth':
      return '搜索失败：搜索服务鉴权失败';
    case 'rate_limit':
      return '搜索失败：搜索服务限流，请稍后再试';
    case 'quota':
      return '搜索失败：搜索服务额度已用完';
    case 'invalid_request':
      return '搜索失败：查询参数被搜索服务拒绝';
    case 'server':
      return '搜索失败：搜索服务暂时不可用';
    case 'budget':
      return '搜索失败：今日模型预算已耗尽';
    case 'daily_limit':
      return '搜索失败：今日搜索次数已用完';
    case 'bad_response':
      return '搜索失败：搜索服务返回了无法解析的结果';
    default:
      return '搜索失败：搜索服务暂时不可用';
  }
}

type ValidatedArgs =
  | { readonly ok: true; readonly query: string; readonly maxResults: number }
  | { readonly ok: false; readonly error: string };

class WebSearchToolProvider implements ToolProvider {
  public readonly id = WEB_SEARCH_EXTENSION_ID;

  private readonly searchProvider: SearchProvider;
  private readonly maxResults: number;
  private readonly dailyMaxCalls: number;
  private readonly clock: SimClock;
  private readonly dayResetOffsetMinutes: number;

  private currentDayKey: string | null = null;
  private attemptsToday = 0;

  constructor(options: CreateWebSearchToolProviderOptions) {
    this.searchProvider = options.searchProvider;
    this.maxResults = options.maxResults;
    this.dailyMaxCalls = options.dailyMaxCalls;
    this.clock = options.clock;
    this.dayResetOffsetMinutes = options.dayResetOffsetMinutes;
  }

  listTools(): readonly ToolSpec[] {
    return [WEB_SEARCH_TOOL_SPEC];
  }

  private validateArgs(args: Record<string, unknown>): ValidatedArgs {
    const rawQuery = args['query'];
    if (typeof rawQuery !== 'string') {
      return { ok: false, error: '搜索参数无效：query 必须是字符串' };
    }
    const query = rawQuery.trim();
    if (query.length === 0) {
      return { ok: false, error: '搜索参数无效：query 不能为空' };
    }
    if (query.length > WEB_SEARCH_MAX_QUERY_CHARS) {
      return {
        ok: false,
        error: `搜索参数无效：query 超过 ${WEB_SEARCH_MAX_QUERY_CHARS} 字符上限`,
      };
    }

    const rawMax = args['max_results'];
    let requested = this.maxResults;
    if (rawMax !== undefined) {
      if (
        typeof rawMax !== 'number' ||
        !Number.isInteger(rawMax) ||
        rawMax < 1 ||
        rawMax > WEB_SEARCH_MAX_RESULTS_LIMIT
      ) {
        return { ok: false, error: '搜索参数无效：max_results 必须是 1..5 的整数' };
      }
      requested = rawMax;
    }
    return { ok: true, query, maxResults: Math.max(1, Math.min(requested, this.maxResults)) };
  }

  private rollDay(): boolean {
    const dayKey = computeBudgetDayKey(this.clock.now(), this.dayResetOffsetMinutes);
    if (dayKey !== this.currentDayKey) {
      this.currentDayKey = dayKey;
      this.attemptsToday = 0;
    }
    if (this.attemptsToday >= this.dailyMaxCalls) {
      return false;
    }
    // Attempts are counted before the provider call: failures consume the daily budget too.
    this.attemptsToday += 1;
    return true;
  }

  async call(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): Promise<ToolOutput> {
    if (name !== WEB_SEARCH_TOOL_NAME) {
      return { ok: false, error: `Unknown web search tool "${name}"` };
    }

    const validated = this.validateArgs(args);
    if (!validated.ok) {
      return { ok: false, error: validated.error };
    }

    if (ctx.signal.aborted) {
      return {
        ok: false,
        error: isToolTimeoutAbortReason(ctx.signal.reason)
          ? '搜索失败：搜索请求超时'
          : '搜索已取消',
      };
    }

    if (!this.rollDay()) {
      return {
        ok: false,
        error: describeSearchError(
          new SearchError({ category: 'daily_limit', message: 'daily cap' }),
        ),
      };
    }

    let results: readonly SearchResult[];
    try {
      results = await this.searchProvider.search(validated.query, {
        signal: ctx.signal,
        maxResults: validated.maxResults,
        groupKey: ctx.groupKey,
        isDirectMention: ctx.isDirectMention ?? false,
      });
    } catch (error: unknown) {
      if (ctx.signal.aborted) {
        return {
          ok: false,
          error: isToolTimeoutAbortReason(ctx.signal.reason)
            ? '搜索失败：搜索请求超时'
            : '搜索已取消',
        };
      }
      return { ok: false, error: describeSearchError(error) };
    }

    return { ok: true, text: formatSearchResults(results) };
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Built-in `web_search` tool provider. The provider adapter is injected, so tests (and the
 * future real adapters) never touch this module's daily accounting or formatting rules.
 */
export function createWebSearchToolProvider(
  options: CreateWebSearchToolProviderOptions,
): ToolProvider {
  return new WebSearchToolProvider(options);
}
