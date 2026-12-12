import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { APP_SLUG, createDefaultToolsConfig } from '../src/config/index.js';
import {
  loadExtensionProviders,
  parseExtensionManifestObject,
  type BuiltinProviderFactories,
  type ExtensionLoadLogEntry,
  type ExtensionLoadSummary,
} from '../src/extensions/index.js';
import type { ExtensionApprovalRecord, Store } from '../src/store/types.js';
import { ToolRegistry, type ToolProvider } from '../src/tools/index.js';

const FAKE_SERVER_SOURCE = fileURLToPath(new URL('./helpers/fake-mcp-server.mjs', import.meta.url));
const FAKE_EXTENSION_ID = 'fake-kit';
const BROKEN_EXTENSION_ID = 'broken-kit';
const GROUP_KEY = 'sim:g1';
const OTHER_GROUP_KEY = 'sim:g2';

interface Layout {
  readonly root: string;
  readonly botDir: string;
  readonly dataDir: string;
}

const tempRoots: string[] = [];

async function createLayout(): Promise<Layout> {
  const root = await mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-load-`));
  tempRoots.push(root);
  const botDir = path.join(root, 'bot');
  const dataDir = path.join(root, 'data');
  await mkdir(path.join(botDir, 'extensions'), { recursive: true });
  await mkdir(dataDir, { recursive: true });
  return { root, botDir, dataDir };
}

function cleanupTempRoots(): Promise<void> {
  return Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  ).then(() => undefined);
}

afterAll(async () => {
  await cleanupTempRoots();
});

function manifestJson(
  extensionId: string,
  overrides: { readonly command?: string } = {},
): Record<string, unknown> {
  return {
    name: extensionId,
    version: '1.0.0',
    description: '装载测试用扩展',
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
    runtime: { kind: 'node', command: overrides.command ?? 'node', args: ['server.mjs'] },
  };
}

async function installExtension(
  layout: Layout,
  extensionId: string,
  overrides: { readonly command?: string } = {},
): Promise<{ readonly dir: string; readonly manifestHash: string }> {
  const dir = path.join(layout.botDir, 'extensions', extensionId);
  await mkdir(dir, { recursive: true });
  await copyFile(FAKE_SERVER_SOURCE, path.join(dir, 'server.mjs'));
  const raw = manifestJson(extensionId, overrides);
  await writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(raw, null, 2)}\n`);

  const parsed = parseExtensionManifestObject(raw, { expectedId: extensionId });
  if (!parsed.ok) {
    throw new Error(`test manifest invalid: ${parsed.error}`);
  }
  return { dir, manifestHash: parsed.manifestHash };
}

async function writeExtensionsYaml(
  layout: Layout,
  entries: readonly {
    readonly id: string;
    readonly groups: readonly string[];
    readonly source?: 'path' | 'builtin';
    readonly enabled?: boolean;
  }[],
): Promise<void> {
  const lines = ['extensions:'];
  for (const entry of entries) {
    lines.push(`  - id: ${entry.id}`);
    lines.push(
      `    source: ${entry.source === 'builtin' ? 'builtin' : `path:./extensions/${entry.id}`}`,
    );
    if (entry.enabled !== undefined) {
      lines.push(`    enabled: ${entry.enabled ? 'true' : 'false'}`);
    }
    lines.push('    groups:');
    for (const group of entry.groups) {
      lines.push(`      - ${group}`);
    }
  }
  await writeFile(path.join(layout.botDir, 'extensions.yaml'), `${lines.join('\n')}\n`);
}

function createRegistry(): ToolRegistry {
  return new ToolRegistry({
    config: { ...createDefaultToolsConfig(), enabled: true },
  });
}

interface FakeStoreOptions {
  readonly approvals?: readonly ExtensionApprovalRecord[];
  readonly throwOnRead?: boolean;
}

function makeStore(options: FakeStoreOptions = {}): Pick<Store, 'listExtensionApprovals'> {
  return {
    listExtensionApprovals: (extensionId?: string) => {
      if (options.throwOnRead === true) {
        return Promise.reject(new Error('approval store unavailable'));
      }
      return Promise.resolve(
        (options.approvals ?? []).filter(
          (record) => extensionId === undefined || record.extensionId === extensionId,
        ),
      );
    },
  };
}

function approval(extensionId: string, manifestHash: string): ExtensionApprovalRecord {
  return { extensionId, manifestHash, approvedAt: 1_700_000_000_000 };
}

interface LoadOutcome {
  readonly summary: ExtensionLoadSummary;
  readonly registry: ToolRegistry;
  readonly logs: ExtensionLoadLogEntry[];
}

async function runLoad(
  layout: Layout,
  options: {
    readonly store?: Pick<Store, 'listExtensionApprovals'>;
    readonly builtinProviders?: BuiltinProviderFactories;
  } = {},
): Promise<LoadOutcome> {
  const registry = createRegistry();
  const logs: ExtensionLoadLogEntry[] = [];
  const summary = await loadExtensionProviders({
    botDir: layout.botDir,
    dataDir: layout.dataDir,
    platform: 'sim',
    registry,
    ...(options.store !== undefined ? { store: options.store } : {}),
    ...(options.builtinProviders !== undefined
      ? { builtinProviders: options.builtinProviders }
      : {}),
    onLog: (entry) => {
      logs.push(entry);
    },
  });
  return { summary, registry, logs };
}

function makeBuiltinTranslateProvider(text = '译文'): ToolProvider {
  return {
    id: 'translate',
    listTools: () => [
      {
        name: 'translate',
        description: '内置翻译',
        parameters: { type: 'object', properties: { text: { type: 'string' } } },
        limits: { timeoutMs: 8_000, maxResultBytes: 4_096, maxCallsPerMinute: 6 },
        source: { kind: 'builtin', id: 'translate' },
      },
    ],
    call: () => Promise.resolve({ ok: true, text }),
    close: () => Promise.resolve(),
  };
}

function logText(logs: readonly ExtensionLoadLogEntry[]): string {
  return logs.map((entry) => `${entry.level}:${entry.message}`).join('\n');
}

describe('loadExtensionProviders', () => {
  it('已批准的扩展注册后可按群使用，其他群看不到', async () => {
    const layout = await createLayout();
    const { manifestHash } = await installExtension(layout, FAKE_EXTENSION_ID);
    await writeExtensionsYaml(layout, [{ id: FAKE_EXTENSION_ID, groups: ['g1'] }]);

    const { summary, registry, logs } = await runLoad(layout, {
      store: makeStore({ approvals: [approval(FAKE_EXTENSION_ID, manifestHash)] }),
    });
    try {
      expect(summary.loaded).toEqual([FAKE_EXTENSION_ID]);
      expect(summary.skipped).toEqual([]);

      expect(registry.listTools({ groupKey: GROUP_KEY }).map((spec) => spec.name)).toEqual([
        `${FAKE_EXTENSION_ID}__echo`,
      ]);
      expect(registry.listTools({ groupKey: OTHER_GROUP_KEY })).toEqual([]);

      const result = await registry.executeToolCall({
        name: `${FAKE_EXTENSION_ID}__echo`,
        args: { text: '装载原文' },
        groupKey: GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
      });
      expect(result.status).toBe('ok');
      expect(result.rawText).toBe('装载原文');

      const denied = await registry.executeToolCall({
        name: `${FAKE_EXTENSION_ID}__echo`,
        args: { text: '不该执行' },
        groupKey: OTHER_GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
      });
      expect(denied.status).toBe('denied');

      expect(logText(logs)).toContain(FAKE_EXTENSION_ID);
      expect(logText(logs)).not.toContain('server.mjs');
    } finally {
      await registry.close();
    }
  });

  it('未批准、清单改过、store 无授权读取方法时都不装载', async () => {
    const layout = await createLayout();
    const { manifestHash } = await installExtension(layout, FAKE_EXTENSION_ID);
    await writeExtensionsYaml(layout, [{ id: FAKE_EXTENSION_ID, groups: ['g1'] }]);

    const cases: readonly { name: string; store?: Pick<Store, 'listExtensionApprovals'> }[] = [
      { name: 'unapproved', store: makeStore({ approvals: [] }) },
      {
        name: 'hash_changed',
        store: makeStore({ approvals: [approval(FAKE_EXTENSION_ID, 'stale-hash')] }),
      },
      { name: 'no_reader' },
    ];

    for (const testCase of cases) {
      const { summary, registry, logs } = await runLoad(layout, {
        ...(testCase.store !== undefined ? { store: testCase.store } : {}),
      });
      try {
        expect(summary.loaded, testCase.name).toEqual([]);
        expect(registry.listTools(), testCase.name).toEqual([]);
        expect(summary.skipped.length, testCase.name).toBe(1);
        // Skipping for anything other than "disabled" must leave an actionable warn entry.
        const skipWarns = logs.filter(
          (entry) => entry.level === 'warn' && entry.message.includes(FAKE_EXTENSION_ID),
        );
        expect(skipWarns.length, testCase.name).toBeGreaterThan(0);
        expect(
          skipWarns.some((entry) => entry.message.includes('未装载')),
          testCase.name,
        ).toBe(true);
      } finally {
        await registry.close();
      }
    }

    // Sanity: the recorded hash really is the approved one.
    const approvedRun = await runLoad(layout, {
      store: makeStore({ approvals: [approval(FAKE_EXTENSION_ID, manifestHash)] }),
    });
    try {
      expect(approvedRun.summary.loaded).toEqual([FAKE_EXTENSION_ID]);
    } finally {
      await approvedRun.registry.close();
    }
  });

  it('extensions.yaml 缺失或损坏都正常返回', async () => {
    const layout = await createLayout();

    const missing = await runLoad(layout);
    try {
      expect(missing.summary).toEqual({ loaded: [], skipped: [] });
    } finally {
      await missing.registry.close();
    }

    await writeFile(
      path.join(layout.botDir, 'extensions.yaml'),
      'extensions: [ this is not: valid yaml\n',
    );
    const broken = await runLoad(layout);
    try {
      expect(broken.summary).toEqual({ loaded: [], skipped: [] });
      expect(broken.logs.some((entry) => entry.level === 'warn')).toBe(true);
    } finally {
      await broken.registry.close();
    }
  });

  it('清单错误的扩展跳过时记录 warn，disabled 条目保持静默', async () => {
    const layout = await createLayout();
    const brokenDir = path.join(layout.botDir, 'extensions', BROKEN_EXTENSION_ID);
    await mkdir(brokenDir, { recursive: true });
    await writeFile(path.join(brokenDir, 'manifest.json'), '{"name":"wrong-shape"}\n');
    await writeExtensionsYaml(layout, [
      { id: BROKEN_EXTENSION_ID, groups: ['g1'] },
      { id: 'disabled-kit', groups: ['g1'], enabled: false },
    ]);

    const { summary, registry, logs } = await runLoad(layout);
    try {
      expect(summary.loaded).toEqual([]);
      expect(summary.skipped).toEqual(
        expect.arrayContaining([
          { id: BROKEN_EXTENSION_ID, status: 'manifest_error' },
          { id: 'disabled-kit', status: 'disabled' },
        ]),
      );

      const manifestWarns = logs.filter(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes(BROKEN_EXTENSION_ID) &&
          entry.message.includes('manifest_error'),
      );
      expect(manifestWarns).toHaveLength(1);
      expect(manifestWarns[0]?.message).toContain('未装载');

      expect(
        logs.some((entry) => entry.level === 'warn' && entry.message.includes('disabled-kit')),
      ).toBe(false);
    } finally {
      await registry.close();
    }
  });

  it('store 读取抛错时按未授权处理，不抛异常', async () => {
    const layout = await createLayout();
    const { manifestHash } = await installExtension(layout, FAKE_EXTENSION_ID);
    await writeExtensionsYaml(layout, [{ id: FAKE_EXTENSION_ID, groups: ['g1'] }]);

    const { summary, registry, logs } = await runLoad(layout, {
      store: makeStore({
        approvals: [approval(FAKE_EXTENSION_ID, manifestHash)],
        throwOnRead: true,
      }),
    });
    try {
      expect(summary.loaded).toEqual([]);
      expect(logText(logs)).toContain('授权记录');
    } finally {
      await registry.close();
    }
  });

  it('内置扩展按 builtinProviders 装载，并按群可见', async () => {
    const layout = await createLayout();
    await writeExtensionsYaml(layout, [{ id: 'translate', source: 'builtin', groups: ['g1'] }]);

    const { summary, registry, logs } = await runLoad(layout, {
      builtinProviders: {
        translate: () => ({
          kind: 'available',
          provider: makeBuiltinTranslateProvider('内置译文'),
        }),
      },
    });
    try {
      expect(summary.loaded).toEqual(['translate']);
      expect(summary.skipped).toEqual([]);
      expect(registry.listTools({ groupKey: GROUP_KEY }).map((spec) => spec.name)).toEqual([
        'translate',
      ]);
      expect(registry.listTools({ groupKey: OTHER_GROUP_KEY })).toEqual([]);

      const result = await registry.executeToolCall({
        name: 'translate',
        args: { text: 'Hello' },
        groupKey: GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
      });
      expect(result.status).toBe('ok');
      expect(result.rawText).toBe('内置译文');
      expect(logText(logs)).toContain('内置');
    } finally {
      await registry.close();
    }
  });

  it('没有工厂、工厂不可用或抛错时跳过内置扩展', async () => {
    const layout = await createLayout();
    await writeExtensionsYaml(layout, [{ id: 'translate', source: 'builtin', groups: ['g1'] }]);

    const noFactory = await runLoad(layout);
    try {
      expect(noFactory.summary.loaded).toEqual([]);
      expect(noFactory.summary.skipped).toEqual([{ id: 'translate', status: 'builtin' }]);
      expect(noFactory.registry.listTools()).toEqual([]);
      expect(logText(noFactory.logs)).toContain('未提供内置扩展');
    } finally {
      await noFactory.registry.close();
    }

    const unavailable = await runLoad(layout, {
      builtinProviders: {
        translate: () => ({ kind: 'unavailable', reason: '缺少模型配置' }),
      },
    });
    try {
      expect(unavailable.summary.loaded).toEqual([]);
      expect(logText(unavailable.logs)).toContain('缺少模型配置');
      expect(unavailable.registry.listTools()).toEqual([]);
    } finally {
      await unavailable.registry.close();
    }

    const throwing = await runLoad(layout, {
      builtinProviders: {
        translate: () => {
          throw new Error('factory blew up');
        },
      },
    });
    try {
      expect(throwing.summary.loaded).toEqual([]);
      expect(logText(throwing.logs)).toContain('装载失败');
      expect(throwing.registry.listTools()).toEqual([]);
    } finally {
      await throwing.registry.close();
    }
  });

  it('内置扩展条目启用 false 时不装载', async () => {
    const layout = await createLayout();
    await writeExtensionsYaml(layout, [
      { id: 'translate', source: 'builtin', groups: ['g1'], enabled: false },
    ]);

    const { summary, registry } = await runLoad(layout, {
      builtinProviders: {
        translate: () => ({ kind: 'available', provider: makeBuiltinTranslateProvider() }),
      },
    });
    try {
      expect(summary.loaded).toEqual([]);
      expect(summary.skipped).toEqual([{ id: 'translate', status: 'disabled' }]);
      expect(registry.listTools()).toEqual([]);
    } finally {
      await registry.close();
    }
  });

  it('一个扩展启动参数非法时不影响另一个扩展装载', async () => {
    const layout = await createLayout();
    const good = await installExtension(layout, FAKE_EXTENSION_ID);
    const broken = await installExtension(layout, BROKEN_EXTENSION_ID, { command: 'sh' });
    await writeExtensionsYaml(layout, [
      { id: FAKE_EXTENSION_ID, groups: ['g1'] },
      { id: BROKEN_EXTENSION_ID, groups: ['g1'] },
    ]);

    const { summary, registry, logs } = await runLoad(layout, {
      store: makeStore({
        approvals: [
          approval(FAKE_EXTENSION_ID, good.manifestHash),
          approval(BROKEN_EXTENSION_ID, broken.manifestHash),
        ],
      }),
    });
    try {
      expect(summary.loaded).toEqual([FAKE_EXTENSION_ID]);
      expect(summary.skipped).toEqual([{ id: BROKEN_EXTENSION_ID, status: 'approved' }]);
      expect(registry.listTools({ groupKey: GROUP_KEY }).map((spec) => spec.name)).toEqual([
        `${FAKE_EXTENSION_ID}__echo`,
      ]);
      expect(logText(logs)).toContain(BROKEN_EXTENSION_ID);

      const result = await registry.executeToolCall({
        name: `${FAKE_EXTENSION_ID}__echo`,
        args: { text: '仍然可用' },
        groupKey: GROUP_KEY,
        turnId: 'turn-1',
        round: 0,
      });
      expect(result.status).toBe('ok');
      expect(result.rawText).toBe('仍然可用');
    } finally {
      await registry.close();
    }
  });
});
