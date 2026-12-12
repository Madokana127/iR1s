import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManualClock, SimAdapter } from '../src/adapters/sim/index.js';
import { APP_SLUG, createAppConfigWithDefaults, type AppConfig } from '../src/config/index.js';
import type { SearchConfig } from '../src/config/schema.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';
import type { SearchProvider, SearchResult } from '../src/tools/index.js';
import { getTrackedChildPidCount, parseExtensionManifestObject } from '../src/extensions/index.js';

const BASE_TIME = 1_765_000_000_000;
const EXTENSION_ID = 'fake-kit';
const SIM_GROUP_ID = 'eval-group';
const GROUP_KEY = `sim:${SIM_GROUP_ID}`;
const OTHER_GROUP_KEY = 'sim:other-group';
const FAKE_SERVER_SOURCE = fileURLToPath(new URL('./helpers/fake-mcp-server.mjs', import.meta.url));

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-runtime-ext-`));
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

class TranslateLlmClient implements LlmClient {
  public readonly provider = 'fake-translate';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-translate-model';
  public readonly requests: LlmChatRequest[] = [];

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve({
      text: '运行时译文',
      toolCalls: [],
      stopReason: 'stop',
      usage: { inputTokens: 90, outputTokens: 20, totalTokens: 110 },
    });
  }
}

class NoopLlmClient implements LlmClient {
  public readonly provider = 'fake-load';
  public readonly kind = 'openai' as const;
  public readonly model = 'fake-chat';

  chat(): Promise<LlmChatResponse> {
    return Promise.reject(new Error('unexpected LLM call in extension loading test'));
  }
}

function manifestJson(extensionId: string): Record<string, unknown> {
  return {
    name: extensionId,
    version: '1.0.0',
    description: '运行时装载测试扩展',
    tools: [
      {
        name: 'echo',
        description: '回显给定文本',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
        timeoutMs: 5_000,
        maxResultBytes: 4_096,
        maxCallsPerMinute: 6,
      },
    ],
    permissions: { network: 'none', chatContext: { maxMessages: 8 }, fsWrite: false },
    runtime: { kind: 'node', command: 'node', args: ['server.mjs'] },
  };
}

function writeExtension(botDir: string): { readonly manifestHash: string } {
  const dir = path.join(botDir, 'extensions', EXTENSION_ID);
  mkdirSync(dir, { recursive: true });
  copyFileSync(FAKE_SERVER_SOURCE, path.join(dir, 'server.mjs'));
  const raw = manifestJson(EXTENSION_ID);
  writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(raw, null, 2)}\n`);

  const parsed = parseExtensionManifestObject(raw, { expectedId: EXTENSION_ID });
  if (!parsed.ok) {
    throw new Error(`test manifest invalid: ${parsed.error}`);
  }
  return { manifestHash: parsed.manifestHash };
}

function writeExtensionsYaml(botDir: string, content?: string): void {
  const body =
    content ??
    [
      'extensions:',
      `  - id: ${EXTENSION_ID}`,
      `    source: path:./extensions/${EXTENSION_ID}`,
      '    groups:',
      `      - ${SIM_GROUP_ID}`,
      '',
    ].join('\n');
  writeFileSync(path.join(botDir, 'extensions.yaml'), body);
}

function buildTestConfig(dataDir: string, toolsEnabled: boolean, search?: SearchConfig): AppConfig {
  return createAppConfigWithDefaults({
    ...(search !== undefined ? { search } : {}),
    llm: {
      providers: [
        {
          name: 'fake-load',
          kind: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-runtime-ext-secret-must-not-leak',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-load', model: 'fake-chat' },
        vision: { provider: 'fake-load', model: 'fake-vision' },
      },
    },
    store: { dataDir },
    groups: { allowlist: [SIM_GROUP_ID] },
    tools: { enabled: toolsEnabled },
  });
}

interface RuntimeFixture {
  readonly runtime: BotRuntime;
  readonly store: SqliteStore;
  readonly logs: string[];
  readonly clock: ManualClock;
}

async function createRuntimeFixture(options: {
  readonly approve: boolean;
  readonly toolsEnabled?: boolean;
  readonly yamlContent?: string;
  readonly llmClient?: LlmClient;
  readonly search?: SearchConfig;
  readonly searchProvider?: SearchProvider;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<RuntimeFixture> {
  const root = createTempDir();
  const botDir = path.join(root, 'bot');
  const dataDir = path.join(root, 'data');
  mkdirSync(botDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const { manifestHash } = writeExtension(botDir);
  writeExtensionsYaml(botDir, options.yamlContent);

  const store = await SqliteStore.open({ path: path.join(dataDir, `${APP_SLUG}.db`) });
  if (options.approve) {
    await store.recordExtensionApproval({ extensionId: EXTENSION_ID, manifestHash });
  }

  const clock = new ManualClock(BASE_TIME);
  const logs: string[] = [];
  const config = buildTestConfig(dataDir, options.toolsEnabled ?? true, options.search);
  const adapter = new SimAdapter({
    groupId: SIM_GROUP_ID,
    botNickname: DEFAULT_PERSONA.name,
    clock,
    enableStdin: false,
    output: () => undefined,
  });

  const runtime = await BotRuntime.create({
    config,
    adapter,
    llmClient: options.llmClient ?? new NoopLlmClient(),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.searchProvider !== undefined ? { searchProvider: options.searchProvider } : {}),
    clock,
    botDir,
    store,
    logWriter: (line) => {
      logs.push(line);
    },
  });

  return { runtime, store, logs, clock };
}

describe('BotRuntime 接入扩展装载', () => {
  it('已批准扩展出现在 registry 中且调用返回原文，stop() 后无残留子进程', async () => {
    const baseline = getTrackedChildPidCount();
    const fixture = await createRuntimeFixture({ approve: true });
    try {
      const toolNames = fixture.runtime.toolRegistry
        .listTools({ groupKey: GROUP_KEY })
        .map((spec) => spec.name);
      expect(toolNames).toContain(`${EXTENSION_ID}__echo`);

      const result = await fixture.runtime.toolRegistry.executeToolCall({
        name: `${EXTENSION_ID}__echo`,
        args: { text: '运行时原文' },
        groupKey: GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
      });
      expect(result.status).toBe('ok');
      expect(result.rawText).toBe('运行时原文');

      // The runtime does not expose the provider instance, so child reaping is asserted through
      // the provider's own tracked-pid counter: untracking only happens once the child is gone.
      expect(getTrackedChildPidCount()).toBe(baseline + 1);

      await fixture.runtime.stop();

      expect(getTrackedChildPidCount()).toBe(baseline);
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('未批准的扩展不会被装载', async () => {
    const fixture = await createRuntimeFixture({ approve: false });
    try {
      const toolNames = fixture.runtime.toolRegistry
        .listTools({ groupKey: GROUP_KEY })
        .map((spec) => spec.name);
      expect(toolNames).toEqual([]);
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('builtin translate 条目按群装载，调用走假模型并计入账本', async () => {
    const llm = new TranslateLlmClient();
    const fixture = await createRuntimeFixture({
      approve: false,
      llmClient: llm,
      yamlContent: [
        'extensions:',
        '  - id: translate',
        '    source: builtin',
        '    groups:',
        `      - ${SIM_GROUP_ID}`,
        '',
      ].join('\n'),
    });
    try {
      const toolNames = fixture.runtime.toolRegistry
        .listTools({ groupKey: GROUP_KEY })
        .map((spec) => spec.name);
      expect(toolNames).toContain('translate');
      expect(fixture.runtime.toolRegistry.listTools({ groupKey: OTHER_GROUP_KEY })).toEqual([]);

      const result = await fixture.runtime.toolRegistry.executeToolCall({
        name: 'translate',
        args: { text: 'Hello runtime', target_lang: '简体中文' },
        groupKey: GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
        isDirectMention: true,
      });
      expect(result.status).toBe('ok');
      expect(result.content).toContain('运行时译文');

      const budget = await fixture.runtime.budgetLedger.getGroupStatus(SIM_GROUP_ID, 'sim');
      expect(budget.snapshot.globalUsedTokens).toBeGreaterThan(0);
      expect(budget.snapshot.globalReservedTokens).toBe(0);
      expect(budget.groupKey).toBe(GROUP_KEY);

      // The translate tool reuses the injected chat client when no translate slot is configured.
      expect(llm.requests).toHaveLength(1);
      const translateContent = llm.requests[0]?.messages[0]?.content;
      expect(typeof translateContent).toBe('string');
      expect(translateContent as string).toContain('Target language: "简体中文"');
      expect(translateContent as string).toContain('Hello runtime');
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('builtin web-search 启用后可调用，搜索密钥被清洗且不入日志', async () => {
    const searchKey = 'sk-search-must-not-leak-9f3a';
    const queries: { readonly query: string; readonly maxResults: number }[] = [];
    const fakeSearch: SearchProvider = {
      name: 'fake-tavily',
      search: (query, options) => {
        queries.push({ query, maxResults: options.maxResults });
        const results: readonly SearchResult[] = [
          { title: '示例结果', url: 'https://example.com/a', snippet: `key=${searchKey}` },
        ];
        return Promise.resolve(results);
      },
    };
    const fixture = await createRuntimeFixture({
      approve: false,
      env: { SEARCH_TEST_KEY: searchKey },
      search: {
        provider: 'tavily',
        secretEnv: 'SEARCH_TEST_KEY',
        dailyMaxCalls: 3,
        maxResults: 2,
      },
      searchProvider: fakeSearch,
      yamlContent: [
        'extensions:',
        '  - id: web-search',
        '    source: builtin',
        '    groups:',
        `      - ${SIM_GROUP_ID}`,
        '',
      ].join('\n'),
    });
    try {
      const toolNames = fixture.runtime.toolRegistry
        .listTools({ groupKey: GROUP_KEY })
        .map((spec) => spec.name);
      expect(toolNames).toContain('web_search');

      const result = await fixture.runtime.toolRegistry.executeToolCall({
        name: 'web_search',
        args: { query: 'ir1s 测试', max_results: 5 },
        groupKey: GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
        isDirectMention: true,
      });
      expect(result.status).toBe('ok');
      expect(result.content).toContain('https://example.com/a');
      expect(result.content).toContain('[REDACTED]');
      expect(result.content).not.toContain(searchKey);

      expect(queries).toEqual([{ query: 'ir1s 测试', maxResults: 2 }]);
      expect(fixture.logs.join('\n')).not.toContain(searchKey);
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('缺少 search 配置节时即使注入适配器也不装载 web_search', async () => {
    const fakeSearch: SearchProvider = {
      name: 'fake-tavily',
      search: () => Promise.resolve([]),
    };
    const fixture = await createRuntimeFixture({
      approve: false,
      searchProvider: fakeSearch,
      yamlContent: [
        'extensions:',
        '  - id: web-search',
        '    source: builtin',
        '    groups: all',
        '',
      ].join('\n'),
    });
    try {
      expect(fixture.runtime.toolRegistry.listTools()).toEqual([]);
      expect(fixture.logs.join('\n')).toContain('未配置 search');
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('search 仅配置 provider 时不阻塞启动，web-search 因缺少密钥降级跳过', async () => {
    const fixture = await createRuntimeFixture({
      approve: false,
      search: { provider: 'tavily', dailyMaxCalls: 3, maxResults: 2 },
      yamlContent: [
        'extensions:',
        '  - id: web-search',
        '    source: builtin',
        '    groups: all',
        '',
      ].join('\n'),
    });
    try {
      expect(fixture.runtime.toolRegistry.listTools()).toEqual([]);
      const logText = fixture.logs.join('\n');
      expect(logText).toContain('搜索工具不可用');
      expect(logText).toContain('缺少搜索服务密钥配置');
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('search.provider=tavily 且未注入适配器时用内置 Tavily 适配器，装载不发请求', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.reject(new Error('network must not be used in tests')));
    const fixture = await createRuntimeFixture({
      approve: false,
      env: { SEARCH_TEST_KEY: 'tvly-fake-key-9f3a' },
      search: {
        provider: 'tavily',
        secretEnv: 'SEARCH_TEST_KEY',
        dailyMaxCalls: 5,
        maxResults: 3,
      },
      yamlContent: [
        'extensions:',
        '  - id: web-search',
        '    source: builtin',
        '    groups:',
        `      - ${SIM_GROUP_ID}`,
        '',
      ].join('\n'),
    });
    try {
      const toolNames = fixture.runtime.toolRegistry
        .listTools({ groupKey: GROUP_KEY })
        .map((spec) => spec.name);
      expect(toolNames).toContain('web_search');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('search.provider=deepseek 且未注入适配器时用内置 DeepSeek 适配器，装载不发请求', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.reject(new Error('network must not be used in tests')));
    const fixture = await createRuntimeFixture({
      approve: false,
      env: { SEARCH_TEST_KEY: 'sk-deepseek-fake-key' },
      search: {
        provider: 'deepseek',
        secretEnv: 'SEARCH_TEST_KEY',
        dailyMaxCalls: 50,
        maxResults: 5,
      },
      yamlContent: [
        'extensions:',
        '  - id: web-search',
        '    source: builtin',
        '    groups: all',
        '',
      ].join('\n'),
    });
    try {
      expect(
        fixture.runtime.toolRegistry.listTools({ groupKey: GROUP_KEY }).map((spec) => spec.name),
      ).toContain('web_search');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });

  it('内建 translate 条目 enabled:false 或缺失时不装载', async () => {
    const disabled = await createRuntimeFixture({
      approve: false,
      yamlContent: [
        'extensions:',
        '  - id: translate',
        '    source: builtin',
        '    enabled: false',
        '    groups: all',
        '',
      ].join('\n'),
    });
    try {
      expect(disabled.runtime.toolRegistry.listTools()).toEqual([]);
    } finally {
      await disabled.runtime.stop();
      await disabled.store.close();
    }

    const missing = await createRuntimeFixture({ approve: false });
    try {
      expect(missing.runtime.toolRegistry.listTools()).toEqual([]);
    } finally {
      await missing.runtime.stop();
      await missing.store.close();
    }
  });

  it('tools.enabled=false 时完全不读 extensions.yaml', async () => {
    const fixture = await createRuntimeFixture({
      approve: true,
      toolsEnabled: false,
      yamlContent: 'extensions: [ this is not: valid yaml\n',
    });
    try {
      expect(fixture.runtime.toolRegistry.listTools()).toEqual([]);
      const joined = fixture.logs.join('\n');
      expect(joined).not.toContain('extensions.yaml');
      expect(joined).not.toContain(EXTENSION_ID);
    } finally {
      await fixture.runtime.stop();
      await fixture.store.close();
    }
  });
});
