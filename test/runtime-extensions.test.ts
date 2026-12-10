import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock, SimAdapter } from '../src/adapters/sim/index.js';
import { APP_SLUG, createAppConfigWithDefaults, type AppConfig } from '../src/config/index.js';
import { DEFAULT_PERSONA } from '../src/core/persona.js';
import type { LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';
import { getTrackedChildPidCount, parseExtensionManifestObject } from '../src/extensions/index.js';

const BASE_TIME = 1_765_000_000_000;
const EXTENSION_ID = 'fake-kit';
const SIM_GROUP_ID = 'eval-group';
const GROUP_KEY = `sim:${SIM_GROUP_ID}`;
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

function buildTestConfig(dataDir: string, toolsEnabled: boolean): AppConfig {
  return createAppConfigWithDefaults({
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
  const config = buildTestConfig(dataDir, options.toolsEnabled ?? true);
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
    llmClient: new NoopLlmClient(),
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
