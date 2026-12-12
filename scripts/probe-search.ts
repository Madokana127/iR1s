import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { createDefaultBudgetConfig, envVarName } from '../src/config/index.js';
import { BudgetLedger } from '../src/core/budget.js';
import {
  DEEPSEEK_DEFAULT_MODEL,
  DEEPSEEK_MAX_RESPONSE_BYTES,
  SearchError,
  TAVILY_MAX_RESPONSE_BYTES,
  WEB_SEARCH_TOOL_TIMEOUT_MS,
  createDeepSeekSearchProvider,
  createTavilySearchProvider,
  type SearchErrorCategory,
  type SearchResult,
} from '../src/tools/index.js';

export const PROBE_QUERY = 'SQLite FTS5 documentation';
export const PROBE_MAX_RESULTS = 2;
export const PROBE_GROUP_KEY = 'sim:probe';
export const PROBE_LIVE_FLAG = '--live';
export const TAVILY_PROBE_KEY_ENV = envVarName('PROBE_TAVILY_KEY');
export const DEEPSEEK_PROBE_KEY_ENV = envVarName('PROBE_DEEPSEEK_KEY');
export const PROBE_GATE_MESSAGE =
  `探针未运行：需要精确的 ${PROBE_LIVE_FLAG} 参数，并同时设置 ` +
  `${TAVILY_PROBE_KEY_ENV} 与 ${DEEPSEEK_PROBE_KEY_ENV} 环境变量。`;
export const PROBE_ERROR_MESSAGE = '探针运行失败：已隐藏异常详情，请检查网络与密钥后重试。';

const TAVILY_PROBE_MODEL = 'search_depth=basic';
const PROBE_CLOCK_MS = 1_765_000_000_000;
const STATUS_UNAVAILABLE = -1;

export type ProbeCategory =
  'ok' | 'empty_results' | 'timeout' | 'internal_error' | SearchErrorCategory;

export type ProbeRawShape =
  'ok' | 'empty_results' | 'no_result_block' | 'tool_error' | 'unparseable';

export interface ProbeRaw {
  shape: ProbeRawShape;
  resultCount: number;
  nonEmptyTitle: number;
  nonEmptyUrl: number;
  nonEmptyContent: number;
  missingContent: number;
  emptyContent: number;
  resultBlocks: number;
  toolErrorBlocks: number;
}

export interface ProbeServiceReport {
  readonly service: 'tavily' | 'deepseek';
  readonly model: string;
  readonly latencyMs: number;
  readonly category: ProbeCategory;
  readonly timedOut: boolean;
  readonly convertedResults: number;
  readonly validResults: number;
  readonly nonEmptySnippets: number;
  readonly raw: ProbeRaw;
  readonly globalReservedTokensAfter: number | null;
  readonly budgetSettled: boolean | null;
}

export interface ProbeRunOptions {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof fetch;
  readonly now?: () => number;
}

export type SearchProbeResult =
  | { readonly status: 'skipped'; readonly message: string }
  | {
      readonly status: 'probed';
      readonly report: {
        readonly tavily: ProbeServiceReport;
        readonly deepseek: ProbeServiceReport;
      };
      readonly exitCode: 0 | 1;
    };

class ResponseBodyCapture {
  truncated = false;
  private chunks: string[] = [];
  private bytes = 0;
  private readonly decoder = new TextDecoder();

  constructor(private readonly limitBytes: number) {}

  observe(chunk: Uint8Array): void {
    this.bytes += chunk.byteLength;
    if (this.bytes > this.limitBytes) {
      this.truncated = true;
      this.chunks = [];
    } else if (!this.truncated) this.chunks.push(this.decoder.decode(chunk, { stream: true }));
  }

  text(): string | null {
    if (this.truncated || this.chunks.length === 0) return null;
    return this.chunks.join('') + this.decoder.decode();
  }
}

function createObservingFetch(base: typeof fetch, capture: ResponseBodyCapture): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.ok || response.body === null) return response;
    const tapped = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          capture.observe(chunk);
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(tapped, { status: response.status, headers: response.headers });
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToolError(value: unknown): boolean {
  return isRecord(value) && value['type'] === 'web_search_tool_result_error';
}

function isSearchBlock(value: Record<string, unknown>): boolean {
  return value['type'] === 'web_search_tool_result';
}

function zeroRaw(shape: ProbeRawShape): ProbeRaw {
  const counts = {
    resultCount: 0,
    nonEmptyTitle: 0,
    nonEmptyUrl: 0,
    nonEmptyContent: 0,
    missingContent: 0,
    emptyContent: 0,
    resultBlocks: 0,
    toolErrorBlocks: 0,
  };
  return { shape, ...counts };
}

function countField(raw: ProbeRaw, key: 'title' | 'url' | 'content', value: unknown): void {
  if (typeof value !== 'string') {
    if (key === 'content') raw.missingContent += 1;
    return;
  }
  if (value.trim() === '') {
    if (key === 'content') raw.emptyContent += 1;
    return;
  }
  if (key === 'title') raw.nonEmptyTitle += 1;
  else if (key === 'url') raw.nonEmptyUrl += 1;
  else raw.nonEmptyContent += 1;
}

function tallyItem(raw: ProbeRaw, item: Record<string, unknown>, contentKey: string): void {
  countField(raw, 'title', item['title']);
  countField(raw, 'url', item['url']);
  countField(raw, 'content', item[contentKey]);
}

function collectTavily(payload: unknown, raw: ProbeRaw): ProbeRawShape {
  if (!isRecord(payload) || !Array.isArray(payload['results'])) return 'unparseable';
  const items = payload['results'];
  raw.resultCount = items.length;
  for (const item of items) if (isRecord(item)) tallyItem(raw, item, 'content');
  return items.length === 0 ? 'empty_results' : 'ok';
}

function collectDeepSeek(payload: unknown, raw: ProbeRaw): ProbeRawShape {
  const content: unknown = isRecord(payload) ? payload['content'] : undefined;
  if (!Array.isArray(content)) return 'unparseable';
  const blocks = content.filter(isRecord).filter(isSearchBlock);
  raw.resultBlocks = blocks.length;
  for (const block of blocks) {
    const items = block['content'];
    if (!Array.isArray(items)) {
      if (!isToolError(items)) return 'unparseable';
      raw.toolErrorBlocks += 1;
      continue;
    }
    for (const item of items.filter(isRecord)) {
      if (isToolError(item)) raw.toolErrorBlocks += 1;
      else if (item['type'] === 'web_search_result') {
        raw.resultCount += 1;
        tallyItem(raw, item, 'snippet');
      }
    }
  }
  if (raw.toolErrorBlocks > 0) return 'tool_error';
  if (raw.resultBlocks === 0) return 'no_result_block';
  return raw.resultCount === 0 ? 'empty_results' : 'ok';
}

function summarizeRaw(capture: ResponseBodyCapture, service: 'tavily' | 'deepseek'): ProbeRaw {
  const text = capture.text();
  if (text === null) return zeroRaw('unparseable');
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    return zeroRaw('unparseable');
  }
  const raw = zeroRaw('ok');
  raw.shape = service === 'tavily' ? collectTavily(payload, raw) : collectDeepSeek(payload, raw);
  return raw;
}

interface PreparedService {
  readonly service: 'tavily' | 'deepseek';
  readonly model: string;
  readonly capture: ResponseBodyCapture;
  readonly search: (signal: AbortSignal) => Promise<readonly SearchResult[]>;
  readonly budget?: () => Promise<{ globalReservedTokensAfter: number; budgetSettled: boolean }>;
}

async function probeService(
  prepared: PreparedService,
  now: () => number,
): Promise<ProbeServiceReport> {
  const controller = new AbortController();
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
    controller.abort();
  }, WEB_SEARCH_TOOL_TIMEOUT_MS);
  const startedAt = now();
  let results: readonly SearchResult[];
  let errorCategory: SearchErrorCategory | 'internal_error' | undefined;
  try {
    results = await prepared.search(controller.signal);
  } catch (error: unknown) {
    results = [];
    errorCategory = error instanceof SearchError ? error.category : 'internal_error';
  } finally {
    clearTimeout(timer);
  }

  const latencyMs = Math.max(0, now() - startedAt);
  const timedOut = timerFired || latencyMs >= WEB_SEARCH_TOOL_TIMEOUT_MS;
  const valid = results.filter((result) => result.title.trim() !== '' && result.url.trim() !== '');
  const category: ProbeCategory = timedOut
    ? 'timeout'
    : (errorCategory ?? (valid.length === 0 ? 'empty_results' : 'ok'));
  const budget = prepared.budget === undefined ? undefined : await prepared.budget();
  return {
    service: prepared.service,
    model: prepared.model,
    latencyMs,
    category,
    timedOut,
    convertedResults: results.length,
    validResults: valid.length,
    nonEmptySnippets: valid.filter((result) => result.snippet.trim() !== '').length,
    raw: summarizeRaw(prepared.capture, prepared.service),
    globalReservedTokensAfter: budget?.globalReservedTokensAfter ?? null,
    budgetSettled: budget?.budgetSettled ?? null,
  };
}

interface ProviderKeys {
  readonly apiKey: string;
  readonly fetch: typeof fetch;
}

async function readReservedTokens(ledger: BudgetLedger): Promise<number> {
  try {
    const status = await ledger.getGroupStatus(PROBE_GROUP_KEY);
    return status.snapshot.globalReservedTokens;
  } catch {
    return STATUS_UNAVAILABLE;
  }
}

function prepare(service: 'tavily' | 'deepseek', keys: ProviderKeys): PreparedService {
  const limit = service === 'tavily' ? TAVILY_MAX_RESPONSE_BYTES : DEEPSEEK_MAX_RESPONSE_BYTES;
  const capture = new ResponseBodyCapture(limit);
  const observingFetch = createObservingFetch(keys.fetch, capture);
  if (service === 'tavily') {
    const provider = createTavilySearchProvider({ apiKey: keys.apiKey, fetch: observingFetch });
    const search = (signal: AbortSignal) =>
      provider.search(PROBE_QUERY, { maxResults: PROBE_MAX_RESULTS, signal });
    return { service, model: TAVILY_PROBE_MODEL, capture, search };
  }
  const ledger = new BudgetLedger({
    config: createDefaultBudgetConfig(),
    clock: new ManualClock(PROBE_CLOCK_MS),
  });
  const provider = createDeepSeekSearchProvider({
    apiKey: keys.apiKey,
    budgetLedger: ledger,
    fetch: observingFetch,
  });
  const search = (signal: AbortSignal) =>
    provider.search(PROBE_QUERY, {
      maxResults: PROBE_MAX_RESULTS,
      groupKey: PROBE_GROUP_KEY,
      isDirectMention: true,
      signal,
    });
  const budget = async () => {
    const globalReservedTokensAfter = await readReservedTokens(ledger);
    return { globalReservedTokensAfter, budgetSettled: globalReservedTokensAfter === 0 };
  };
  return { service, model: DEEPSEEK_DEFAULT_MODEL, capture, search, budget };
}

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

export async function runSearchProbe(options: ProbeRunOptions): Promise<SearchProbeResult> {
  const live = options.argv.length === 1 && options.argv[0] === PROBE_LIVE_FLAG;
  if (!live) return { status: 'skipped', message: PROBE_GATE_MESSAGE };
  const tavilyKey = nonBlank(options.env[TAVILY_PROBE_KEY_ENV]);
  const deepseekKey = nonBlank(options.env[DEEPSEEK_PROBE_KEY_ENV]);
  if (tavilyKey === undefined || deepseekKey === undefined) {
    return { status: 'skipped', message: PROBE_GATE_MESSAGE };
  }

  const now = options.now ?? (() => performance.now());
  const tavily = await probeService(
    prepare('tavily', { apiKey: tavilyKey, fetch: options.fetch }),
    now,
  );
  const deepseek = await probeService(
    prepare('deepseek', { apiKey: deepseekKey, fetch: options.fetch }),
    now,
  );
  const ok = tavily.category === 'ok' && deepseek.category === 'ok' && deepseek.budgetSettled;
  return { status: 'probed', report: { tavily, deepseek }, exitCode: ok === true ? 0 : 1 };
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    const outcome = await runSearchProbe({ argv: process.argv.slice(2), env: process.env, fetch });
    if (outcome.status === 'skipped') {
      console.error(outcome.message);
      process.exitCode = 1;
    } else {
      console.log(JSON.stringify(outcome.report, null, 2));
      process.exitCode = outcome.exitCode;
    }
  } catch {
    console.error(PROBE_ERROR_MESSAGE);
    process.exitCode = 1;
  }
}
