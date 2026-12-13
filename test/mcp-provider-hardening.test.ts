import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../src/config/index.js';
import { isPidAlive } from '../src/extensions/mcp-provider.js';
import type { ToolOutput } from '../src/tools/types.js';
import { startRefusedPort } from './helpers/refused-port.js';
import {
  createProviderFixture,
  qualified,
  waitForCondition,
  type ProviderFixture,
} from './helpers/mcp-fixture.js';

const execFileAsync = promisify(execFile);
const NODE_MAJOR = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
const HOST_EXIT_TIMEOUT_MS = 60_000;

function expectOk(output: ToolOutput): string {
  if (!output.ok) {
    throw new Error(`expected ok output, got error: ${output.error}`);
  }
  return output.text;
}

function expectErr(output: ToolOutput): string {
  if (output.ok) {
    throw new Error(`expected error output, got text: ${output.text}`);
  }
  return output.error;
}

async function probe(fixture: ProviderFixture, op: string, target: string): Promise<ToolOutput> {
  return fixture.provider.call(qualified('probe'), { op, target }, fixture.callContext);
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

describe('McpToolProvider 真实进程加固', () => {
  it('读取扩展目录之外的文件被拒绝', async () => {
    const fixture = await createProviderFixture();
    try {
      // Control: reading inside the extension dir is allowed, so the probe itself works.
      expect(
        expectOk(await probe(fixture, 'read', path.join(fixture.extensionDir, 'server.mjs'))),
      ).toBe('ok');

      const outsideFile = path.join(fixture.rootDir, 'outside.txt');
      await writeFile(outsideFile, 'outside the sandbox\n');
      expect(expectErr(await probe(fixture, 'read', outsideFile))).toContain('ERR_ACCESS_DENIED');
    } finally {
      await fixture.close();
    }
  });

  it('启动子进程被拒绝', async () => {
    const fixture = await createProviderFixture();
    try {
      expect(expectErr(await probe(fixture, 'spawn', 'node'))).toContain('ERR_ACCESS_DENIED');
    } finally {
      await fixture.close();
    }
  });

  it('写 work 目录受 permissions.fsWrite 控制', async () => {
    const readonlyFixture = await createProviderFixture({ fsWrite: false });
    try {
      const target = path.join(readonlyFixture.workDir, 'probe-write.txt');
      expect(expectErr(await probe(readonlyFixture, 'write', target))).toContain(
        'ERR_ACCESS_DENIED',
      );
      expect(await fileExists(target)).toBe(false);
    } finally {
      await readonlyFixture.close();
    }

    const writableFixture = await createProviderFixture({ fsWrite: true });
    try {
      const target = path.join(writableFixture.workDir, 'probe-write.txt');
      expect(expectOk(await probe(writableFixture, 'write', target))).toBe('ok');
      expect(await fileExists(target)).toBe(true);
    } finally {
      await writableFixture.close();
    }
  });

  it('子进程无法在 work 目录里创建指向外部的软链接', async () => {
    const fixture = await createProviderFixture({ fsWrite: true });
    try {
      const linkPath = path.join(fixture.workDir, 'escape-link');
      expect(expectErr(await probe(fixture, 'symlink', linkPath))).toContain('ERR_ACCESS_DENIED');
      expect(await fileExists(linkPath)).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it.skipIf(NODE_MAJOR < 26)(
    '网络权限决定 connect 是 ERR_ACCESS_DENIED 还是 ECONNREFUSED',
    async () => {
      const refused = await startRefusedPort();
      const blockedFixture = await createProviderFixture({ network: 'none' });
      try {
        expect(expectErr(await probe(blockedFixture, 'connect', String(refused.port)))).toContain(
          'ERR_ACCESS_DENIED',
        );
      } finally {
        await blockedFixture.close();
      }

      const allowedFixture = await createProviderFixture({
        network: { domains: ['127.0.0.1'] },
      });
      try {
        expect(expectErr(await probe(allowedFixture, 'connect', String(refused.port)))).toContain(
          'ECONNREFUSED',
        );
      } finally {
        await allowedFixture.close();
        await refused.close();
      }
    },
  );

  it('扩展只看到过滤后的环境变量', async () => {
    const hostSecretName = 'FAKE_HOST_SECRET_FOR_TEST';
    const hostSecretValue = 'host-secret-value-4a1f9c';
    const previousHostValue = process.env[hostSecretName];
    process.env[hostSecretName] = hostSecretValue;
    try {
      const fixture = await createProviderFixture({
        env: {
          NODE_OPTIONS: '--require=evil',
          HOST_SECRET_TOKEN: hostSecretValue,
          NORMAL_VAR: 'normal-value',
        },
        hostSecretEnvNames: ['HOST_SECRET_TOKEN'],
        knownSecrets: [hostSecretValue],
      });
      try {
        const text = expectOk(
          await fixture.provider.call(qualified('env_keys'), {}, fixture.callContext),
        );
        // The provider's output sanitizer rewrites ASCII brackets into full-width ones, so the
        // key list is split without relying on JSON bracket characters.
        const keys = text
          .replace(/[〔〕[\]]/g, '')
          .split(',')
          .filter((key) => key.length > 0);
        expect(keys).toContain('NORMAL_VAR');
        expect(keys).not.toContain('NODE_OPTIONS');
        expect(keys).not.toContain('HOST_SECRET_TOKEN');
        expect(keys).not.toContain(hostSecretName);
        expect(text).not.toContain(hostSecretValue);
      } finally {
        await fixture.close();
      }
    } finally {
      if (previousHostValue === undefined) {
        delete process.env[hostSecretName];
      } else {
        process.env[hostSecretName] = previousHostValue;
      }
    }
  });

  it.skipIf(process.platform === 'win32')('宿主退出后扩展子进程被回收', async () => {
    const rootDir = realpathSync.native(
      await mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-mcp-exit-`)),
    );
    const hostScript = fileURLToPath(new URL('./helpers/mcp-exit-host.ts', import.meta.url));
    try {
      const { stdout } = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', hostScript, rootDir],
        { cwd: process.cwd(), timeout: HOST_EXIT_TIMEOUT_MS },
      );

      const pidLine = stdout.trim().split('\n').at(-1) ?? '';
      const pid = Number.parseInt(pidLine, 10);
      expect(Number.isInteger(pid) && pid > 0).toBe(true);

      await waitForCondition(() => !isPidAlive(pid), 'extension child to die with its host');
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });
});
