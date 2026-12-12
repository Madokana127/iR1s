import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APP_SLUG, ENV_PREFIX, REDACTED_VALUE } from '../src/config/index.js';
import {
  filterExtensionEnv,
  prepareExtensionLaunch,
  type PrepareExtensionLaunchResult,
} from '../src/extensions/launch.js';
import type {
  ExtensionManifest,
  ExtensionPermissions,
  ExtensionRuntime,
} from '../src/extensions/manifest.js';

const FAKE_SECRET = 'sk_live_FAKE_9f3a';

const tempRoots: string[] = [];

afterEach(async () => {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

interface LaunchLayout {
  readonly root: string;
  readonly extensionDir: string;
  readonly dataDir: string;
  readonly botDir: string;
}

async function createLayout(): Promise<LaunchLayout> {
  const root = await mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-launch-`));
  tempRoots.push(root);
  const extensionDir = path.join(root, 'ext');
  const dataDir = path.join(root, 'data');
  const botDir = path.join(root, 'bot');
  await mkdir(extensionDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(extensionDir, 'server.mjs'), '// fake MCP entry\n');
  return { root, extensionDir, dataDir, botDir };
}

interface ManifestOverrides {
  readonly name?: string;
  readonly runtime?: Partial<ExtensionRuntime>;
  readonly permissions?: Partial<ExtensionPermissions>;
}

function makeManifest(overrides: ManifestOverrides = {}): ExtensionManifest {
  return {
    name: overrides.name ?? 'demo-ext',
    version: '1.0.0',
    description: '启动参数测试扩展',
    tools: [],
    permissions: {
      network: 'none',
      chatContext: { maxMessages: 8 },
      fsWrite: false,
      ...overrides.permissions,
    },
    runtime: {
      kind: 'node',
      command: 'node',
      args: ['server.mjs'],
      ...overrides.runtime,
    },
  };
}

async function launch(
  layout: LaunchLayout,
  overrides: ManifestOverrides = {},
  extra: {
    readonly nodeVersion?: string;
    readonly botDir?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly hostSecretEnvNames?: readonly string[];
    readonly knownSecrets?: readonly string[];
  } = {},
): Promise<PrepareExtensionLaunchResult> {
  return prepareExtensionLaunch({
    manifest: makeManifest(overrides),
    extensionDir: layout.extensionDir,
    dataDir: layout.dataDir,
    ...(extra.botDir !== undefined ? { botDir: extra.botDir } : {}),
    ...(extra.nodeVersion !== undefined ? { nodeVersion: extra.nodeVersion } : {}),
    ...(extra.env !== undefined ? { env: extra.env } : {}),
    ...(extra.hostSecretEnvNames !== undefined
      ? { hostSecretEnvNames: extra.hostSecretEnvNames }
      : {}),
    ...(extra.knownSecrets !== undefined ? { knownSecrets: extra.knownSecrets } : {}),
  });
}

function expectFailure(result: PrepareExtensionLaunchResult): string {
  if (result.ok) {
    throw new Error(`expected launch failure, got args: ${result.args.join(' ')}`);
  }
  return result.reason;
}

function expectSuccess(result: PrepareExtensionLaunchResult): {
  readonly args: readonly string[];
  readonly workDir: string;
  readonly extensionDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly droppedEnvKeys: readonly string[];
  readonly enforced: { readonly mode: string; readonly networkBlocked: boolean };
} {
  if (!result.ok) {
    throw new Error(`expected launch success, got reason: ${result.reason}`);
  }
  return result;
}

describe('prepareExtensionLaunch：kind=node 校验', () => {
  it('runtime.command 不是 node 时拒绝启动', async () => {
    const layout = await createLayout();
    const reason = expectFailure(
      await launch(layout, { runtime: { kind: 'node', command: '/bin/sh' } }),
    );
    expect(reason).toContain('runtime.command');
    expect(reason).toContain('/bin/sh');
  });

  it('脚本前传 Node 选项或缺少入口脚本时拒绝启动', async () => {
    const layout = await createLayout();
    const variants: readonly (readonly string[])[] = [
      ['--allow-net', 'server.mjs'],
      ['--allow-child-process', 'server.mjs'],
      ['-e', 'x'],
      [],
    ];
    for (const args of variants) {
      const reason = expectFailure(await launch(layout, { runtime: { kind: 'node', args } }));
      expect(reason.length).toBeGreaterThan(0);
    }
  });

  it('入口脚本位于扩展目录之外时拒绝启动', async () => {
    const layout = await createLayout();
    await writeFile(path.join(layout.root, 'x.mjs'), '// outside entry\n');
    const reason = expectFailure(
      await launch(layout, { runtime: { kind: 'node', args: ['../x.mjs'] } }),
    );
    expect(reason).toContain('扩展目录之内');
  });

  it.skipIf(process.platform === 'win32')('入口脚本是逃逸扩展目录的软链接时拒绝启动', async () => {
    const layout = await createLayout();
    await writeFile(path.join(layout.root, 'outside.mjs'), '// outside entry\n');
    await symlink(
      path.join(layout.root, 'outside.mjs'),
      path.join(layout.extensionDir, 'evil.mjs'),
    );
    const reason = expectFailure(
      await launch(layout, { runtime: { kind: 'node', args: ['evil.mjs'] } }),
    );
    expect(reason).toContain('扩展目录之内');
  });
});

describe('prepareExtensionLaunch：权限参数', () => {
  it('网络权限决定 --allow-net，--permission 在脚本路径之前', async () => {
    const layout = await createLayout();
    const entryReal = await realpath(path.join(layout.extensionDir, 'server.mjs'));

    const none = expectSuccess(await launch(layout, {}, { nodeVersion: '26.0.0' }));
    expect(none.args).not.toContain('--allow-net');
    expect(none.enforced.networkBlocked).toBe(true);
    expect(none.args.indexOf('--permission')).toBe(0);
    expect(none.args.indexOf(entryReal)).toBeGreaterThan(0);

    const declared = expectSuccess(
      await launch(
        layout,
        { permissions: { network: { domains: ['example.com'] } } },
        { nodeVersion: '26.0.0' },
      ),
    );
    expect(declared.args).toContain('--allow-net');
    expect(declared.enforced.networkBlocked).toBe(false);

    const node24 = expectSuccess(
      await launch(
        layout,
        { permissions: { network: { domains: ['example.com'] } } },
        { nodeVersion: '24.0.0' },
      ),
    );
    expect(node24.args).not.toContain('--allow-net');
    expect(node24.enforced.networkBlocked).toBe(false);
  });

  it('fsWrite 决定 --allow-fs-write 且只放行 work 目录', async () => {
    const layout = await createLayout();

    const readonly = expectSuccess(await launch(layout, { permissions: { fsWrite: false } }));
    expect(readonly.args.some((arg) => arg.startsWith('--allow-fs-write'))).toBe(false);

    const writable = expectSuccess(await launch(layout, { permissions: { fsWrite: true } }));
    const writeArgs = writable.args.filter((arg) => arg.startsWith('--allow-fs-write'));
    expect(writeArgs).toEqual([`--allow-fs-write=${writable.workDir}`]);
  });
});

describe('prepareExtensionLaunch：软链接逃逸检查', () => {
  it.skipIf(process.platform === 'win32')(
    '扩展目录内指向外部的文件、目录与悬空软链接都被拒绝',
    async () => {
      const outsideFile = 'outside-host-secret.txt';
      const outsideDirName = 'outside-host-dir';

      const fileLayout = await createLayout();
      const outsideFileAbs = path.join(fileLayout.root, outsideFile);
      await writeFile(outsideFileAbs, 'host secret\n');
      await symlink(outsideFileAbs, path.join(fileLayout.extensionDir, 'leak.txt'));
      const fileReason = expectFailure(await launch(fileLayout));
      expect(fileReason).toContain('leak.txt');
      expect(fileReason).not.toContain(outsideFileAbs);

      const dirLayout = await createLayout();
      const outsideDirAbs = path.join(dirLayout.root, outsideDirName);
      await mkdir(outsideDirAbs, { recursive: true });
      await symlink(outsideDirAbs, path.join(dirLayout.extensionDir, 'leak-dir'));
      const dirReason = expectFailure(await launch(dirLayout));
      expect(dirReason).toContain('leak-dir');
      expect(dirReason).not.toContain(outsideDirAbs);

      const danglingLayout = await createLayout();
      const danglingTarget = path.join(danglingLayout.root, 'missing-target.txt');
      await symlink(danglingTarget, path.join(danglingLayout.extensionDir, 'dangling.txt'));
      const danglingReason = expectFailure(await launch(danglingLayout));
      expect(danglingReason).toContain('dangling.txt');
      expect(danglingReason).toContain('悬空链接');
      expect(danglingReason).not.toContain(danglingTarget);
    },
  );

  it.skipIf(process.platform === 'win32')('work 目录里已存在的逃逸链接被拒绝', async () => {
    const layout = await createLayout();
    const workDir = path.join(layout.dataDir, 'extensions', 'demo-ext', 'work');
    await mkdir(workDir, { recursive: true });
    const outsideFileAbs = path.join(layout.root, 'outside-host-secret.txt');
    await writeFile(outsideFileAbs, 'host secret\n');
    await symlink(outsideFileAbs, path.join(workDir, 'work-leak.txt'));

    const reason = expectFailure(
      await prepareExtensionLaunch({
        manifest: makeManifest(),
        extensionDir: layout.extensionDir,
        dataDir: layout.dataDir,
        createWorkDir: false,
      }),
    );
    expect(reason).toContain('work-leak.txt');
    expect(reason).not.toContain(outsideFileAbs);
  });

  it.skipIf(process.platform === 'win32')('指向扩展目录内部的相对软链接仍然允许启动', async () => {
    const layout = await createLayout();
    await mkdir(path.join(layout.extensionDir, 'lib'), { recursive: true });
    await writeFile(path.join(layout.extensionDir, 'lib', 'helper.mjs'), '// helper\n');
    await symlink('./server.mjs', path.join(layout.extensionDir, 'alias.mjs'));
    await symlink('./lib', path.join(layout.extensionDir, 'lib-alias'));

    const result = expectSuccess(await launch(layout));
    expect(result.args.some((arg) => arg.endsWith('server.mjs'))).toBe(true);
  });
});

describe('prepareExtensionLaunch：目录关系', () => {
  it('扩展目录与 dataDir / botDir 的关系校验', async () => {
    const layout = await createLayout();

    expectFailure(await launch(layout, {}, { botDir: layout.extensionDir }));

    const nestedBot = path.join(layout.extensionDir, 'bot');
    await mkdir(nestedBot, { recursive: true });
    expectFailure(await launch(layout, {}, { botDir: nestedBot }));

    const nestedDataDir = path.join(layout.extensionDir, 'data');
    await mkdir(nestedDataDir, { recursive: true });
    const nestedDataReason = expectFailure(
      await prepareExtensionLaunch({
        manifest: makeManifest(),
        extensionDir: layout.extensionDir,
        dataDir: nestedDataDir,
      }),
    );
    expect(nestedDataReason).toContain('dataDir');

    // Extension dir inside botDir is allowed.
    expectSuccess(await launch(layout, {}, { botDir: layout.root }));
  });

  it.skipIf(process.platform === 'win32')('扩展目录路径含 "*" 时拒绝启动', async () => {
    const layout = await createLayout();
    const starDir = path.join(layout.root, 'star*dir');
    const reason = expectFailure(
      await prepareExtensionLaunch({
        manifest: makeManifest(),
        extensionDir: starDir,
        dataDir: layout.dataDir,
      }),
    );
    expect(reason).toContain('*');
  });
});

describe('prepareExtensionLaunch：kind=process', () => {
  it('命令与参数按扩展目录解析，裸名字原样保留，enforced 为 none', async () => {
    const layout = await createLayout();
    const result = await launch(layout, {
      runtime: { kind: 'process', command: './run.sh', args: ['./a', 'plain', '--flag'] },
    });
    const success = expectSuccess(result);
    const extReal = await realpath(layout.extensionDir);

    expect(success.enforced.mode).toBe('none');
    expect(success.extensionDir).toBe(extReal);
    if (!result.ok) {
      throw new Error('unreachable');
    }
    expect(result.command).toBe(path.join(extReal, 'run.sh'));
    expect(result.args).toEqual([path.join(extReal, 'a'), 'plain', '--flag']);

    const bare = await launch(layout, {
      runtime: { kind: 'process', command: 'python', args: ['-c', 'print(1)'] },
    });
    if (!bare.ok) {
      throw new Error(`expected success, got ${bare.reason}`);
    }
    expect(bare.command).toBe('python');
    expect(bare.args).toEqual(['-c', 'print(1)']);
  });
});

describe('扩展环境变量过滤', () => {
  it('filterExtensionEnv 丢弃敏感名字、前缀、注入变量与含密钥的值', () => {
    const result = filterExtensionEnv({
      env: {
        HOST_TOKEN: 'host-token-value',
        [`${ENV_PREFIX}API_KEY`]: 'override-value',
        NODE_OPTIONS: '--require=evil',
        NODE_PATH: '/evil',
        LD_PRELOAD: '/evil.so',
        LD_LIBRARY_PATH: '/evil',
        DYLD_INSERT_LIBRARIES: '/evil.dylib',
        LEAKY: `before-${FAKE_SECRET}-after`,
        NORMAL: 'keep-me',
      },
      hostSecretEnvNames: ['HOST_TOKEN'],
      knownSecrets: [FAKE_SECRET],
    });

    expect(Object.keys(result.env)).toEqual(['NORMAL']);
    expect(result.env['NORMAL']).toBe('keep-me');
    expect([...result.droppedEnvKeys].sort()).toEqual(
      [
        'HOST_TOKEN',
        `${ENV_PREFIX}API_KEY`,
        'NODE_OPTIONS',
        'NODE_PATH',
        'LD_PRELOAD',
        'LD_LIBRARY_PATH',
        'DYLD_INSERT_LIBRARIES',
        'LEAKY',
      ].sort(),
    );
    for (const key of result.droppedEnvKeys) {
      expect(key).not.toContain(FAKE_SECRET);
    }
    expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
  });

  it('prepareExtensionLaunch 返回的 env / droppedEnvKeys 与失败 reason 都不含密钥值', async () => {
    const layout = await createLayout();
    const env: Readonly<Record<string, string>> = {
      HOST_TOKEN: 'host-token-value',
      LEAKY: `before-${FAKE_SECRET}-after`,
      NORMAL: 'keep-me',
    };

    const success = expectSuccess(
      await launch(
        layout,
        {},
        { env, hostSecretEnvNames: ['HOST_TOKEN'], knownSecrets: [FAKE_SECRET] },
      ),
    );
    expect(success.env).toEqual({ NORMAL: 'keep-me' });
    expect([...success.droppedEnvKeys].sort()).toEqual(['HOST_TOKEN', 'LEAKY']);
    expect(JSON.stringify(success.env)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(success.droppedEnvKeys)).not.toContain(FAKE_SECRET);

    // The secret also appears in the (rejected) extension id, so failures must be scrubbed.
    const failing = await launch(
      layout,
      { name: FAKE_SECRET },
      { env, hostSecretEnvNames: ['HOST_TOKEN'], knownSecrets: [FAKE_SECRET] },
    );
    const reason = expectFailure(failing);
    expect(reason).not.toContain(FAKE_SECRET);
    expect(reason).toContain(REDACTED_VALUE);
    expect(JSON.stringify(failing)).not.toContain(FAKE_SECRET);
  });
});
