import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { formatFullDoctorReport, runDoctor } from '../src/cli/doctor.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { quoteCliArg } from '../src/cli/set-secret.js';
import { APP_SLUG } from '../src/config/index.js';
import {
  parseExtensionManifestJson,
  type BuiltinExtensionsTable,
} from '../src/extensions/index.js';
import { LlmError, type LlmClient } from '../src/llm/index.js';
import { SqliteStore, acquireDataDirLock } from '../src/store/index.js';
import { startRefusedPort, type RefusedPortHandle } from './helpers/refused-port.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-doctor-`)));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

type LocalHttpHandler = (req: IncomingMessage, res: ServerResponse) => void;

let sharedLocalServerPromise: Promise<{
  setHandler: (handler: LocalHttpHandler) => { baseUrl: string; close: () => Promise<void> };
  shutdown: () => Promise<void>;
}> | null = null;

let sharedRefusedPortPromise: Promise<RefusedPortHandle> | null = null;

async function getSharedRefusedPort(): Promise<{
  readonly baseUrl: string;
  close: () => Promise<void>;
}> {
  if (sharedRefusedPortPromise === null) {
    sharedRefusedPortPromise = startRefusedPort();
  }
  const handle = await sharedRefusedPortPromise;
  return {
    baseUrl: handle.baseUrl,
    close: () => Promise.resolve(),
  };
}

async function startLocalServer(
  handler: LocalHttpHandler,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  if (sharedLocalServerPromise === null) {
    sharedLocalServerPromise = (async () => {
      let currentHandler: LocalHttpHandler = (_req, res) => {
        res.writeHead(404);
        res.end();
      };
      const server = createServer((req, res) => {
        currentHandler(req, res);
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      return {
        setHandler: (next) => {
          currentHandler = next;
          return {
            baseUrl,
            close: () => {
              currentHandler = (_req, res) => {
                res.writeHead(404);
                res.end();
              };
              return Promise.resolve();
            },
          };
        },
        shutdown: async () => {
          server.closeAllConnections();
          await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          });
        },
      };
    })();
  }
  const shared = await sharedLocalServerPromise;
  return shared.setHandler(handler);
}

afterAll(async () => {
  if (sharedLocalServerPromise !== null) {
    const shared = await sharedLocalServerPromise;
    sharedLocalServerPromise = null;
    await shared.shutdown();
  }
  if (sharedRefusedPortPromise !== null) {
    const refused = await sharedRefusedPortPromise;
    sharedRefusedPortPromise = null;
    await refused.close();
  }
});

function createMemoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message: string) => stdout.push(message),
      stderr: (message: string) => stderr.push(message),
    },
  };
}

describe('doctor command with config, local HTTP reachability, and dataDir checks', () => {
  it('succeeds when config, local baseUrl reachability, writable dataDir, and sqlite/FTS5 are healthy without leaking secrets', async () => {
    const temp = createTempDir();
    const seenRequests: Array<{
      method: string | undefined;
      url: string | undefined;
      headers: IncomingMessage['headers'];
    }> = [];
    const server = await startLocalServer((req, res) => {
      seenRequests.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"not found"}');
    });

    try {
      const dataDir = path.join(temp.dir, 'data');
      const configPath = path.join(temp.dir, 'config.yaml');
      const secretKey = 'sk-doctor-must-never-print-987654';

      writeFileSync(
        configPath,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: ${secretKey}
  slots:
    chat:
      provider: local-mock
      model: mock-chat
    vision:
      provider: local-mock
      model: mock-vision
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
`,
        'utf8',
      );

      const { io, stdout, stderr } = createMemoryIo();
      const exitCode = await runCli(['doctor', '--config', configPath], io);
      const output = stdout.join('\n');

      expect(exitCode).toBe(0);
      expect(stderr).toEqual([]);
      expect(output).toContain('配置文件与校验: 通过');
      expect(output).toContain('当前生效白名单: 10001');
      expect(output).toContain('dataDir 可写: 可写');
      expect(output).toContain('[通过] local-mock');
      expect(output).toContain('自检结果: 全部通过');
      expect(output).not.toContain(secretKey);

      // Probe must only hit GET baseUrl without calling /chat/completions or sending API keys
      expect(seenRequests).toHaveLength(1);
      expect(seenRequests[0]?.method).toBe('GET');
      expect(seenRequests[0]?.url).toBe('/v1');
      expect(seenRequests[0]?.headers['authorization']).toBeUndefined();
      expect(seenRequests[0]?.headers['x-api-key']).toBeUndefined();
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('reports unreachable provider baseUrl (ECONNREFUSED) and timeout cleanly with non-zero exit', async () => {
    const temp = createTempDir();

    // Hold a connected client localPort so bind(0) in parallel workers cannot reuse it
    const refusedEndpoint = await getSharedRefusedPort();
    const refusedUrl = refusedEndpoint.baseUrl;

    // Hanging server that never responds to test short probe timeout
    const hangingServer = await startLocalServer(() => {
      // Intentionally keep socket open without response
    });

    try {
      const dataDir = path.join(temp.dir, 'data');
      const configRefused = path.join(temp.dir, 'config-refused.yaml');
      writeFileSync(
        configRefused,
        `
llm:
  providers:
    - name: refused-provider
      kind: openai
      baseUrl: ${refusedUrl}/v1
      apiKey: secret-refused-1111
  slots:
    chat:
      provider: refused-provider
      model: m1
    vision:
      provider: refused-provider
      model: m1
store:
  dataDir: ${dataDir}
`,
        'utf8',
      );

      const refusedReport = await runDoctor({ configPath: configRefused, probeTimeoutMs: 1000 });
      const refusedText = formatFullDoctorReport(refusedReport);
      expect(refusedReport.ok).toBe(false);
      expect(refusedReport.providers[0]?.reachable).toBe(false);
      expect(refusedReport.providers[0]?.error).toContain('ECONNREFUSED');
      expect(refusedText).toContain('[失败] refused-provider');
      expect(refusedText).not.toContain('secret-refused-1111');

      const configTimeout = path.join(temp.dir, 'config-timeout.yaml');
      writeFileSync(
        configTimeout,
        `
llm:
  providers:
    - name: timeout-provider
      kind: anthropic
      baseUrl: ${hangingServer.baseUrl}
      apiKey: secret-timeout-2222
  slots:
    chat:
      provider: timeout-provider
      model: m2
    vision:
      provider: timeout-provider
      model: m2
store:
  dataDir: ${dataDir}
`,
        'utf8',
      );

      const timeoutReport = await runDoctor({ configPath: configTimeout, probeTimeoutMs: 60 });
      const timeoutText = formatFullDoctorReport(timeoutReport);
      expect(timeoutReport.ok).toBe(false);
      expect(timeoutReport.providers[0]?.reachable).toBe(false);
      expect(timeoutReport.providers[0]?.error).toContain('超时');
      expect(timeoutText).toContain('[失败] timeout-provider');
      expect(timeoutText).toContain('自检结果: 存在异常');
      expect(timeoutText).not.toContain('secret-timeout-2222');
    } finally {
      await hangingServer.close();
      await refusedEndpoint.close();
      temp.cleanup();
    }
  });

  it('fails when dataDir is not writable', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    try {
      // Passing an existing regular file path as dataDir causes mkdir/writeFile to fail reliably across platforms/root
      const fileNotDir = path.join(temp.dir, 'not-a-directory');
      writeFileSync(fileNotDir, 'occupied', 'utf8');

      const configPath = path.join(temp.dir, 'config.yaml');
      writeFileSync(
        configPath,
        `
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: ${server.baseUrl}
      apiKey: secret-datadir-3333
  slots:
    chat:
      provider: local
      model: m1
    vision:
      provider: local
      model: m1
store:
  dataDir: ${fileNotDir}
`,
        'utf8',
      );

      const report = await runDoctor({ configPath, probeTimeoutMs: 500 });
      const text = formatFullDoctorReport(report);

      expect(report.ok).toBe(false);
      expect(report.dataDir.writable).toBe(false);
      expect(text).toContain('dataDir 可写: 不可写');
      expect(text).not.toContain('secret-datadir-3333');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('fails when Node version does not satisfy engines.node or SQLite/FTS5 probe fails', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });

    try {
      const dataDir = path.join(temp.dir, 'data');
      const configPath = path.join(temp.dir, 'config.yaml');
      writeFileSync(
        configPath,
        `
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: ${server.baseUrl}
      apiKey: secret-node-sqlite-4444
  slots:
    chat:
      provider: local
      model: m1
    vision:
      provider: local
      model: m1
store:
  dataDir: ${dataDir}
`,
        'utf8',
      );

      // 1) Unsupported Node versions (Node 22, Node 25, prerelease 24.0.0-rc.1) must fail doctor
      for (const badVersion of ['v22.23.4', 'v25.0.0', 'v24.0.0-rc.1']) {
        const badNodeReport = await runDoctor({
          configPath,
          nodeVersion: badVersion,
          probeTimeoutMs: 500,
        });
        expect(badNodeReport.environment.nodeVersionSupported).toBe(false);
        expect(badNodeReport.config.ok).toBe(true);
        expect(badNodeReport.dataDir.writable).toBe(true);
        expect(badNodeReport.ok).toBe(false);
        expect(formatFullDoctorReport(badNodeReport)).toContain('不满足要求');
      }

      // 2) node:sqlite unavailable branch via injected probe
      const noSqliteReport = await runDoctor({
        configPath,
        probeTimeoutMs: 500,
        probeSqlite: () =>
          Promise.resolve({
            sqliteAvailable: false,
            sqliteVersion: null,
            sqliteError: 'sqlite module unavailable',
            fts5Available: false,
            fts5Error: 'skipped due to missing sqlite',
          }),
      });
      expect(noSqliteReport.ok).toBe(false);
      expect(formatFullDoctorReport(noSqliteReport)).toContain(
        'node:sqlite: 不可用 (sqlite module unavailable)',
      );

      // 3) FTS5 unavailable branch via injected probe
      const noFts5Report = await runDoctor({
        configPath,
        probeTimeoutMs: 500,
        probeSqlite: () =>
          Promise.resolve({
            sqliteAvailable: true,
            sqliteVersion: '3.45.0',
            sqliteError: null,
            fts5Available: false,
            fts5Error: 'no such module: fts5',
          }),
      });
      expect(noFts5Report.ok).toBe(false);
      const noFts5Text = formatFullDoctorReport(noFts5Report);
      expect(noFts5Text).toContain('node:sqlite: 可用 (SQLite 3.45.0)');
      expect(noFts5Text).toContain('SQLite FTS5: 不可用 (no such module: fts5)');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('never leaks secrets from malformed YAML previews or baseUrl query/userinfo in doctor reports', async () => {
    const temp = createTempDir();
    try {
      const brokenYaml = path.join(temp.dir, 'broken.yaml');
      writeFileSync(brokenYaml, 'llm:\n  providers:\n    - apiKey: "fake-malformed-key\n', 'utf8');
      const badReport = await runDoctor({
        configPath: brokenYaml,
        env: {},
        homeDir: temp.dir,
      });
      expect(badReport.ok).toBe(false);
      expect(formatFullDoctorReport(badReport)).not.toContain('fake-malformed-key');

      const refusedEndpoint = await getSharedRefusedPort();
      const closedBase = refusedEndpoint.baseUrl;

      const queryConfigPath = path.join(temp.dir, 'query-secret.yaml');
      writeFileSync(
        queryConfigPath,
        JSON.stringify({
          llm: {
            providers: [
              {
                name: 'main',
                kind: 'openai',
                baseUrl: `${closedBase.replace('http://', 'http://user:urlpass-secret@')}/v1?token=abc%2Bdef`,
                apiKey: 'abc+def',
              },
            ],
            slots: {
              chat: { provider: 'main', model: 'm1' },
              vision: { provider: 'main', model: 'm1' },
            },
          },
          store: { dataDir: path.join(temp.dir, 'data') },
        }),
        'utf8',
      );

      try {
        const queryReport = await runDoctor({
          configPath: queryConfigPath,
          env: {},
          probeTimeoutMs: 1000,
        });
        const text = formatFullDoctorReport(queryReport);
        expect(text).not.toContain('abc%2Bdef');
        expect(text).not.toContain('token=');
        expect(text).not.toContain('urlpass-secret');
      } finally {
        await refusedEndpoint.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('passes doctor on a minimal llm-only config without new behavior/budget/send/window fields', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    try {
      const configPath = path.join(temp.dir, 'minimal-doctor.yaml');
      writeFileSync(
        configPath,
        `
llm:
  providers:
    - name: local-minimal
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-minimal-doctor-0001
  slots:
    chat:
      provider: local-minimal
      model: m1
    vision:
      provider: local-minimal
      model: m1
`,
        'utf8',
      );

      const minimalReport = await runDoctor({
        configPath,
        env: {
          XDG_DATA_HOME: path.join(temp.dir, 'xdg-data'),
        },
        platform: 'linux',
        homeDir: temp.dir,
        probeTimeoutMs: 1000,
      });

      // Minimal llm-only config loads cleanly, checks all sections, and warns + fails exit code due to empty allowlist
      expect(minimalReport.config.ok).toBe(true);
      expect(minimalReport.dataDir.writable).toBe(true);
      expect(minimalReport.groups?.ok).toBe(false);
      expect(minimalReport.groups?.allowlist).toEqual([]);
      expect(minimalReport.persona?.ok).toBe(true);
      expect(minimalReport.budget?.ok).toBe(true);
      expect(minimalReport.admin?.ok).toBe(true);
      expect(minimalReport.providers[0]?.reachable).toBe(true);
      expect(minimalReport.ok).toBe(false);

      const minimalFormatted = formatFullDoctorReport(minimalReport);
      expect(minimalFormatted).toContain('当前生效白名单: (空)');
      expect(minimalFormatted).toContain('警告:');
      expect(minimalFormatted).toContain('人设配置 (persona): 通过');
      expect(minimalFormatted).toContain('每日预算 (budget): 通过 (全局 5000000, 单群 不限');
      expect(minimalFormatted).toContain('发言行为 (behavior):');
      expect(minimalFormatted).toContain('回复其他机器人=开启');
      expect(minimalFormatted).toContain('30/900/12000');
      expect(minimalFormatted).toContain('60/1800/24000');
      expect(minimalFormatted).toContain('每日发送上限=4096');
      expect(minimalFormatted).toContain('管理员配置 (admin):');

      const minimalCliIo = createMemoryIo();
      const minimalCliCode = await runCli(['doctor', '--config', configPath], minimalCliIo.io);
      expect(minimalCliCode).toBe(1);
      expect(minimalCliIo.stdout.join('\n')).toContain('当前生效白名单: (空)');

      // When groups.allowlist is populated on minimal config, doctor passes cleanly
      const allowedMinimalPath = path.join(temp.dir, 'minimal-allowed.yaml');
      writeFileSync(
        allowedMinimalPath,
        `
llm:
  providers:
    - name: local-minimal
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-minimal-doctor-0001
  slots:
    chat:
      provider: local-minimal
      model: m1
    vision:
      provider: local-minimal
      model: m1
groups:
  allowlist: ["10001"]
`,
        'utf8',
      );
      const allowedReport = await runDoctor({
        configPath: allowedMinimalPath,
        env: { XDG_DATA_HOME: path.join(temp.dir, 'xdg-data') },
        platform: 'linux',
        homeDir: temp.dir,
        probeTimeoutMs: 1000,
      });
      expect(allowedReport.ok).toBe(true);
      expect(allowedReport.groups?.ok).toBe(true);

      // Missing persona file, insufficient daily budget, and duplicate admin warnings
      const badPersonaBudgetConfig = path.join(temp.dir, 'bad-persona-budget.yaml');
      writeFileSync(
        badPersonaBudgetConfig,
        `
llm:
  providers:
    - name: local-minimal
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-minimal-doctor-0001
  slots:
    chat:
      provider: local-minimal
      model: m1
      maxOutputTokens: 1024
    vision:
      provider: local-minimal
      model: m1
groups:
  allowlist: ["10001"]
persona:
  file: ./does-not-exist-persona.md
budget:
  dailyTokens: 500
admin:
  users:
    - platform: sim
      userId: sim-admin-1
    - platform: sim
      userId: sim-admin-1
`,
        'utf8',
      );
      const badReport = await runDoctor({
        configPath: badPersonaBudgetConfig,
        env: { XDG_DATA_HOME: path.join(temp.dir, 'xdg-data') },
        platform: 'linux',
        homeDir: temp.dir,
        probeTimeoutMs: 1000,
      });
      expect(badReport.ok).toBe(false);
      expect(badReport.persona?.ok).toBe(false);
      expect(badReport.budget?.ok).toBe(false);
      expect(badReport.admin?.adminCount).toBe(1);
      expect(badReport.admin?.warnings.some((w) => w.includes('重复管理员'))).toBe(true);
      const badText = formatFullDoctorReport(badReport);
      expect(badText).toContain('人设配置 (persona): 失败');
      expect(badText).toContain('每日预算 (budget): 失败');

      // b41.33 item 8: sim-nick: admin userId produces explicit config validation error in doctor
      const simNickAdminConfig = path.join(temp.dir, 'sim-nick-admin-doctor.yaml');
      writeFileSync(
        simNickAdminConfig,
        `
llm:
  providers:
    - name: local-minimal
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-minimal-doctor-0001
  slots:
    chat:
      provider: local-minimal
      model: m1
      maxOutputTokens: 1024
    vision:
      provider: local-minimal
      model: m1
groups:
  allowlist: ["10001"]
admin:
  users:
    - platform: sim
      userId: sim-nick:admin
`,
        'utf8',
      );
      const simNickReport = await runDoctor({
        configPath: simNickAdminConfig,
        env: { XDG_DATA_HOME: path.join(temp.dir, 'xdg-data') },
        platform: 'linux',
        homeDir: temp.dir,
        probeTimeoutMs: 1000,
      });
      expect(simNickReport.ok).toBe(false);
      expect(simNickReport.config.ok).toBe(false);
      expect(simNickReport.config.error).toContain('sim-nick:');
      expect(simNickReport.config.issues.some((i) => i.message.includes('sim-nick:'))).toBe(true);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('checks qqbot appId, secret readability and file permissions offline, and executes exactly one read-only token check only when --online is set', async () => {
    const temp = createTempDir();

    const qqbotRequests: Array<{
      method: string | undefined;
      url: string | undefined;
      body: string;
    }> = [];
    const secretValue = 'QQBOT_DOCTOR_SECRET_MUST_NOT_LEAK_777';
    const returnedToken = 'QQBOT_DOCTOR_ACCESS_TOKEN_MUST_NOT_LEAK_999';
    let tokenBehavior: 'ok' | 'bad_code' = 'ok';

    const sharedServer = await startLocalServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'POST' && req.url === '/app/getAppAccessToken') {
          qqbotRequests.push({ method: req.method, url: req.url, body });
          if (tokenBehavior === 'bad_code') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 100007, message: `bad secret ${secretValue}` }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ access_token: returnedToken, expires_in: 7200 }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('ok');
      });
    });
    const llmServer = sharedServer;
    const qqbotServer = sharedServer;

    try {
      const dataDir = path.join(temp.dir, 'data');
      const secretFile = path.join(temp.dir, 'qqbot.secret');
      writeFileSync(secretFile, `${secretValue}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(secretFile, 0o600);
      }

      const cfgPath = path.join(temp.dir, 'qqbot.yaml');
      writeFileSync(
        cfgPath,
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${llmServer.baseUrl}/v1
      apiKey: sk-doctor-llm-secret
  slots:
    chat:
      provider: local-mock
      model: m1
    vision:
      provider: local-mock
      model: m1
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "12345678"
qqbot:
  enabled: true
  appId: "FAKE_DOCTOR_APP_ID"
  secretFile: ${secretFile}
`,
        'utf8',
      );

      const testPlatform: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'linux';

      // 1. Offline check (default): zero qqbot HTTP requests, passes with 0600 permissions (or unverified Windows ACL), warns on pure-digit group ID
      const offlineReport = await runDoctor({
        configPath: cfgPath,
        platform: testPlatform,
        qqbotUnsafeApiBaseUrlForTests: qqbotServer.baseUrl,
      });
      const offlineText = formatFullDoctorReport(offlineReport);
      expect(offlineReport.ok).toBe(true);
      expect(offlineReport.qqbot?.secretReadable).toBe(true);
      expect(offlineReport.qqbot?.secretPermissionOk).toBe(true);
      if (process.platform === 'win32') {
        expect(offlineReport.qqbot?.secretPermissionVerified).toBe(false);
        expect(offlineReport.qqbot?.secretAclStatus).toBe('windows_unverified');
        expect(offlineText).toContain('Windows 下无法验证 ACL，请手动确认');
        expect(offlineText).not.toContain('权限合规');
      } else {
        expect(offlineReport.qqbot?.secretPermissionVerified).toBe(true);
        expect(offlineReport.qqbot?.secretAclStatus).toBe('ok');
        expect(offlineText).toContain('权限合规');
      }
      expect(offlineReport.qqbot?.onlineChecked).toBe(false);
      expect(offlineReport.qqbot?.tokenReachable).toBeNull();
      expect(offlineReport.qqbot?.warnings.some((w) => w.includes('qqbot-probe'))).toBe(true);
      expect(qqbotRequests).toHaveLength(0);
      expect(offlineText).toContain('官方 QQ Bot (qqbot): 通过');
      expect(offlineText).toContain('未联网检查');
      expect(offlineText).toContain('合规提醒');
      expect(offlineText).not.toContain(secretValue);

      // 2. Non-compliant POSIX permissions (0644) fail qqbot check without leaking secret
      if (process.platform !== 'win32') {
        chmodSync(secretFile, 0o644);
        const badPermReport = await runDoctor({
          configPath: cfgPath,
          platform: 'linux',
          qqbotUnsafeApiBaseUrlForTests: qqbotServer.baseUrl,
        });
        const badPermText = formatFullDoctorReport(badPermReport);
        expect(badPermReport.ok).toBe(false);
        expect(badPermReport.qqbot?.ok).toBe(false);
        expect(badPermReport.qqbot?.secretPermissionOk).toBe(false);
        expect(badPermText).toContain('权限不合规');
        expect(badPermText).toContain('chmod 600');
        expect(badPermText).not.toContain(secretValue);
        expect(qqbotRequests).toHaveLength(0);
        chmodSync(secretFile, 0o600);
      }

      // 3. With online=true: makes exactly ONE read-only POST /app/getAppAccessToken call
      const onlineReport = await runDoctor({
        configPath: cfgPath,
        platform: testPlatform,
        online: true,
        qqbotUnsafeApiBaseUrlForTests: qqbotServer.baseUrl,
      });
      const onlineText = formatFullDoctorReport(onlineReport);
      expect(onlineReport.ok).toBe(true);
      expect(onlineReport.qqbot?.onlineChecked).toBe(true);
      expect(onlineReport.qqbot?.tokenReachable).toBe(true);
      expect(qqbotRequests).toHaveLength(1);
      expect(qqbotRequests[0]?.method).toBe('POST');
      expect(qqbotRequests[0]?.url).toBe('/app/getAppAccessToken');
      expect(onlineText).toContain('取令牌连通成功');
      expect(onlineText).not.toContain(secretValue);
      expect(onlineText).not.toContain(returnedToken);

      // 4. Online failure scrubs secrets cleanly
      tokenBehavior = 'bad_code';
      const failedOnline = await runDoctor({
        configPath: cfgPath,
        platform: testPlatform,
        online: true,
        qqbotUnsafeApiBaseUrlForTests: qqbotServer.baseUrl,
      });
      const failedOnlineText = formatFullDoctorReport(failedOnline);
      expect(failedOnline.ok).toBe(false);
      expect(failedOnline.qqbot?.tokenReachable).toBe(false);
      expect(failedOnlineText).toContain('取令牌连通失败');
      expect(failedOnlineText).not.toContain(secretValue);
      expect(qqbotRequests).toHaveLength(2);
    } finally {
      await qqbotServer.close();
      await llmServer.close();
      temp.cleanup();
    }
  });

  it('b41.76 item 4: supports ir1s doctor --vision and --show-output with synthetic image against fake LLM endpoint', async () => {
    const temp = createTempDir();
    const seenBodies: Array<Record<string, unknown>> = [];
    let mode: 'ok' | 'truncated' = 'ok';

    const server = await startLocalServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        seenBodies.push(body);
        const callIndex = seenBodies.length;
        const isDisabledPrompt = callIndex % 2 === 1;

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (isDisabledPrompt) {
          res.end(
            JSON.stringify({
              id: 'resp-1',
              choices: [
                {
                  index: 0,
                  finish_reason: 'stop',
                  message: { role: 'assistant', content: '合成测试几何图形' },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 18, total_tokens: 118 },
            }),
          );
          return;
        }
        if (mode === 'truncated') {
          res.end(
            JSON.stringify({
              id: 'resp-2',
              choices: [
                {
                  index: 0,
                  finish_reason: 'length',
                  message: { role: 'assistant', content: '{"category":"sticker"' },
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 512, total_tokens: 632 },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: 'resp-2',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content:
                    '{"description":"橙色方块合成测试图","category":"other","emotions":["neutral"]}',
                },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 34, total_tokens: 154 },
          }),
        );
      });
    });

    try {
      const dataDir = path.join(temp.dir, 'data');
      const cfgPath = path.join(temp.dir, 'config.yaml');
      writeFileSync(
        cfgPath,
        `
llm:
  providers:
    - name: local-vision
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-vision-probe-secret
  slots:
    chat:
      provider: local-vision
      model: chat-m
    vision:
      provider: local-vision
      model: hy4-flash
      maxOutputTokens: 1024
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
`,
        'utf8',
      );

      // 1. --show-output without --vision is rejected
      const badIo = createMemoryIo();
      expect(await runCli(['doctor', '--show-output', '-c', cfgPath], badIo.io)).toBe(1);
      expect(badIo.stderr.join('\n')).toContain('--vision');

      // 2. doctor --vision calls vision slot twice (classification off & on) using synthetic PNG and hides raw output by default
      const io1 = createMemoryIo();
      const code1 = await runCli(['doctor', '--vision', '-c', cfgPath], io1.io);
      const out1 = io1.stdout.join('\n');
      expect(code1).toBe(0);
      expect(seenBodies).toHaveLength(2);
      expect(seenBodies[0]?.['max_tokens']).toBe(512);
      expect(seenBodies[1]?.['max_tokens']).toBe(512);
      // Verify synthetic PNG base64 image was sent in both requests
      const imgUrl0 = JSON.stringify(seenBodies[0]?.['messages']);
      expect(imgUrl0).toContain('data:image/png;base64,iVBORw0KGgo');
      expect(out1).toContain('视觉槽位探测');
      expect(out1).toContain('stopReason=stop');
      expect(out1).toContain('100');
      expect(out1).toContain('18');
      expect(out1).toContain('120');
      expect(out1).toContain('34');
      expect(out1).toContain('分类=other');
      expect(out1).toContain('neutral');
      expect(out1).not.toContain('合成测试几何图形');
      expect(out1).not.toContain('橙色方块合成测试图');

      // 3. doctor --vision --show-output prints synthetic raw output
      const io2 = createMemoryIo();
      const code2 = await runCli(['doctor', '--vision', '--show-output', '-c', cfgPath], io2.io);
      const out2 = io2.stdout.join('\n');
      expect(code2).toBe(0);
      expect(out2).toContain('合成测试几何图形');
      expect(out2).toContain('橙色方块合成测试图');

      // 4. Truncated classification output reports failure clearly with non-zero exit
      mode = 'truncated';
      const io3 = createMemoryIo();
      const code3 = await runCli(['doctor', '--vision', '-c', cfgPath], io3.io);
      const out3 = io3.stdout.join('\n');
      expect(code3).toBe(1);
      expect(out3).toContain('stopReason=length');
      expect(out3).toContain('512');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('b41.76 review items 3 & 4: aborts remaining vision probe on 401/402/403 (including wrapped cause errors) and scrubs secrets across --show-output and error paths', async () => {
    const temp = createTempDir();
    const apiSecret = 'sk-vision-super-secret-xyz987';
    const headerSecret = 'hdr-secret-token-abc654';

    let httpErrorStatus: number | null = null;
    let httpPostCount = 0;
    const server = await startLocalServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      httpPostCount += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (httpErrorStatus !== null) {
          res.writeHead(httpErrorStatus, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              error: {
                message: `Denied for key ${apiSecret} and header ${headerSecret}`,
              },
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'resp-secret-leak',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: `echo ${apiSecret} and ${headerSecret}`,
                },
              },
            ],
            usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
          }),
        );
      });
    });

    try {
      const dataDir = path.join(temp.dir, 'data');
      const cfgPath = path.join(temp.dir, 'config.yaml');
      writeFileSync(
        cfgPath,
        `
llm:
  providers:
    - name: local-vision
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: ${apiSecret}
      headers:
        Authorization: Bearer ${headerSecret}
  slots:
    chat:
      provider: local-vision
      model: chat-m
    vision:
      provider: local-vision
      model: hy4-flash
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
`,
        'utf8',
      );

      // 1) --show-output scrubs provider apiKey & header secret even if echoed in model text
      const showIo = createMemoryIo();
      await runCli(['doctor', '--vision', '--show-output', '-c', cfgPath], showIo.io);
      const showCombined = showIo.stdout.concat(showIo.stderr).join('\n');
      expect(showCombined).not.toContain(apiSecret);
      expect(showCombined).not.toContain(headerSecret);

      // 2) HTTP 400 (non-fatal error path): runs both probes and scrubs secrets
      httpErrorStatus = 400;
      httpPostCount = 0;
      const err400Report = await runDoctor({ configPath: cfgPath, vision: true });
      expect(httpPostCount).toBe(2);
      expect(err400Report.ok).toBe(false);
      expect(err400Report.vision?.probes[0]?.failureCategory).toBe('llm_error');
      expect(err400Report.vision?.probes[1]?.failureCategory).toBe('llm_error');
      const err400Text = formatFullDoctorReport(err400Report);
      expect(err400Text).not.toContain(apiSecret);
      expect(err400Text).not.toContain(headerSecret);

      // 3) HTTP 401, 402, 403 on 1st probe: stops immediately (only 1 HTTP POST), marks 2nd skipped_after_fatal_error, scrubs secrets
      for (const status of [401, 402, 403] as const) {
        httpErrorStatus = status;
        httpPostCount = 0;
        const report = await runDoctor({ configPath: cfgPath, vision: true });
        expect(httpPostCount).toBe(1);
        expect(report.ok).toBe(false);
        expect(report.vision?.probes).toHaveLength(2);
        expect(report.vision?.probes[0]?.ok).toBe(false);
        expect(report.vision?.probes[0]?.failureCategory).toBe('llm_error');
        expect(report.vision?.probes[1]?.failureCategory).toBe('skipped_after_fatal_error');
        const text = formatFullDoctorReport(report);
        expect(text).not.toContain(apiSecret);
        expect(text).not.toContain(headerSecret);
      }

      // 3) Wrapped errors (cause chain, status field, or auth category) also stop immediately on 1st probe
      const wrappedCases: Array<{ readonly name: string; readonly err: Error }> = [
        {
          name: 'cause_chain_402',
          err: new Error(`wrapper leaked ${apiSecret}`, {
            cause: new LlmError({
              category: 'invalid_request',
              provider: 'local-vision',
              statusCode: 402,
              message: `inner ${headerSecret}`,
            }),
          }),
        },
        {
          name: 'plain_status_403',
          err: Object.assign(new Error(`forbidden ${apiSecret}`), {
            cause: { status: 403, message: `nested ${headerSecret}` },
          }),
        },
        {
          name: 'wrapped_auth_category',
          err: new Error('outer', {
            cause: Object.assign(new Error('auth failed'), { category: 'auth' }),
          }),
        },
      ];

      for (const item of wrappedCases) {
        let calls = 0;
        const client: LlmClient = {
          provider: 'local-vision',
          kind: 'openai',
          model: 'hy4-flash',
          chat: () => {
            calls += 1;
            return Promise.reject(item.err);
          },
        };
        const report = await runDoctor({
          configPath: cfgPath,
          vision: true,
          visionLlmClient: client,
        });
        expect(calls, item.name).toBe(1);
        expect(report.vision?.probes[0]?.failureCategory).toBe('llm_error');
        expect(report.vision?.probes[1]?.failureCategory).toBe('skipped_after_fatal_error');
        const text = formatFullDoctorReport(report);
        expect(text).not.toContain(apiSecret);
        expect(text).not.toContain(headerSecret);
      }
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('brb: checks configured secretFile even when qqbot.enabled is false (warnings only), checks secrets/ parent dir 0700, guides to set-secret, and never leaks secrets', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    try {
      const botDir = path.join(temp.dir, 'bot-disabled-qqbot');
      const dataDir = path.join(botDir, 'data');
      const secretsDir = path.join(botDir, 'secrets');
      const secretFile = path.join(secretsDir, 'qqbot.secret');
      const secretValue = 'DISABLED_QQBOT_SECRET_NO_LEAK_456';

      const { mkdirSync } = await import('node:fs');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(secretsDir, { recursive: true });
      writeFileSync(secretFile, `${secretValue}\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(secretsDir, 0o755);
        chmodSync(secretFile, 0o644);
      }

      const cfgPath = path.join(botDir, 'config.yaml');
      writeFileSync(
        cfgPath,
        `
adapter: sim
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-secret-disabled
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
qqbot:
  enabled: false
  secretFile: ./secrets/qqbot.secret
`,
        'utf8',
      );

      const testPlatform: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'linux';

      // 1. Disabled qqbot with loose file/dir permissions -> warnings only (report.ok stays true!)
      const disabledLooseReport = await runDoctor({
        botDir,
        platform: testPlatform,
        probeTimeoutMs: 1000,
      });
      const disabledLooseText = formatFullDoctorReport(disabledLooseReport);
      expect(disabledLooseReport.ok).toBe(true);
      expect(disabledLooseReport.qqbot).toBeNull();
      expect(disabledLooseReport.secretFile).not.toBeNull();
      expect(disabledLooseReport.secretFile?.readable).toBe(true);
      if (process.platform !== 'win32') {
        expect(disabledLooseReport.secretFile?.permissionOk).toBe(false);
        expect(disabledLooseReport.secretFile?.permissionVerified).toBe(true);
        expect(disabledLooseReport.secretFile?.parentDirPermissionOk).toBe(false);
        expect(disabledLooseText).toContain('set-secret');
        expect(disabledLooseText).toContain('0700');
      } else {
        expect(disabledLooseReport.secretFile?.permissionVerified).toBe(false);
        expect(disabledLooseText).toContain('Windows 下无法验证 ACL，请手动确认');
        expect(disabledLooseText).not.toContain('权限合规');
      }
      expect(disabledLooseText).not.toContain(secretValue);

      // 2. Disabled qqbot with missing secret file -> still warning only, mentions set-secret
      const missingCfgPath = path.join(temp.dir, 'missing-secret.yaml');
      writeFileSync(
        missingCfgPath,
        `
adapter: sim
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-secret-missing
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
qqbot:
  enabled: false
  secretFile: ${path.join(secretsDir, 'missing.secret')}
`,
        'utf8',
      );
      const disabledMissingReport = await runDoctor({
        configPath: missingCfgPath,
        platform: testPlatform,
        probeTimeoutMs: 1000,
      });
      const disabledMissingText = formatFullDoctorReport(disabledMissingReport);
      expect(disabledMissingReport.ok).toBe(true);
      expect(disabledMissingReport.secretFile?.readable).toBe(false);
      if (process.platform === 'win32') {
        expect(disabledMissingReport.secretFile?.permissionVerified).toBe(false);
      }
      expect(disabledMissingText).toContain('set-secret');
      expect(disabledMissingText).not.toContain(secretValue);

      // 3. Enabled qqbot with 0755 secrets/ dir + 0600 file -> passes with secrets/ 0700 warning + set-secret hint
      if (process.platform !== 'win32') {
        chmodSync(secretFile, 0o600);
        chmodSync(secretsDir, 0o755);
      }
      writeFileSync(
        cfgPath,
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-secret-enabled
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "GROUP_OPENID_1"
qqbot:
  enabled: true
  appId: "APP_123"
  secretFile: ./secrets/qqbot.secret
`,
        'utf8',
      );
      const enabledDirWarnReport = await runDoctor({
        botDir,
        platform: testPlatform,
        probeTimeoutMs: 1000,
      });
      const enabledDirWarnText = formatFullDoctorReport(enabledDirWarnReport);
      expect(enabledDirWarnReport.ok).toBe(true);
      if (process.platform !== 'win32') {
        expect(enabledDirWarnReport.qqbot?.warnings.some((w) => w.includes('0700'))).toBe(true);
        expect(enabledDirWarnText).toContain('0700');
        expect(enabledDirWarnText).toContain('set-secret');
      } else {
        expect(enabledDirWarnReport.qqbot?.secretPermissionVerified).toBe(false);
        expect(enabledDirWarnReport.qqbot?.secretAclStatus).toBe('windows_unverified');
        expect(enabledDirWarnText).toContain('Windows 下无法验证 ACL，请手动确认');
        expect(enabledDirWarnText).not.toContain('权限合规');
      }
      expect(enabledDirWarnText).not.toContain(secretValue);

      // 4. Tightened 0700 secrets/ dir -> no permission warnings
      if (process.platform !== 'win32') {
        chmodSync(secretsDir, 0o700);
        const cleanReport = await runDoctor({
          botDir,
          platform: 'linux',
          probeTimeoutMs: 1000,
        });
        expect(cleanReport.ok).toBe(true);
        expect(cleanReport.qqbot?.warnings).toEqual([]);
      }
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('brb rework (5 & 6): reports unverified ACL on Windows instead of 权限合规, quotes repair commands, and advises renaming invalid secretFile names', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    try {
      const { mkdirSync } = await import('node:fs');

      // 1) Item (5): Windows platform MUST NOT print "权限合规" (enabled and disabled qqbot)
      const winBotDir = path.join(temp.dir, 'win-doctor-bot');
      mkdirSync(path.join(winBotDir, 'data'), { recursive: true });
      mkdirSync(path.join(winBotDir, 'secrets'), { recursive: true });
      const winSecretPath = path.join(winBotDir, 'secrets', 'qqbot.secret');
      writeFileSync(winSecretPath, 'WIN_DOC_SECRET_999\n', 'utf8');

      const winCfgPath = path.join(winBotDir, 'config.yaml');
      writeFileSync(
        winCfgPath,
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-win-1
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_WIN_1"
qqbot:
  enabled: true
  appId: "APP_WIN"
  secretFile: ./secrets/qqbot.secret
`,
        'utf8',
      );
      const winEnabledReport = await runDoctor({
        botDir: winBotDir,
        platform: 'win32',
        probeTimeoutMs: 1000,
      });
      const winEnabledText = formatFullDoctorReport(winEnabledReport);
      expect(winEnabledReport.qqbot?.secretPermissionVerified).toBe(false);
      expect(winEnabledReport.qqbot?.secretAclStatus).toBe('windows_unverified');
      expect(winEnabledText).toContain('Windows 下无法验证 ACL，请手动确认');
      expect(winEnabledText).not.toContain('权限合规');
      expect(winEnabledText).not.toContain('WIN_DOC_SECRET_999');

      writeFileSync(
        winCfgPath,
        `
adapter: sim
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-win-2
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "10001"
qqbot:
  enabled: false
  secretFile: ./secrets/qqbot.secret
`,
        'utf8',
      );
      const winDisabledReport = await runDoctor({
        botDir: winBotDir,
        platform: 'win32',
        probeTimeoutMs: 1000,
      });
      const winDisabledText = formatFullDoctorReport(winDisabledReport);
      expect(winDisabledReport.secretFile?.permissionVerified).toBe(false);
      expect(winDisabledText).toContain('Windows 下无法验证 ACL，请手动确认');
      expect(winDisabledText).not.toContain('权限合规');

      // 2) Item (6a): Repair commands quote paths containing spaces
      const spacedBotDir = path.join(temp.dir, 'my bot dir');
      const spacedSecretsDir = path.join(spacedBotDir, 'secrets');
      mkdirSync(path.join(spacedBotDir, 'data'), { recursive: true });
      mkdirSync(spacedSecretsDir, { recursive: true });
      const spacedSecretFile = path.join(spacedSecretsDir, 'qqbot.secret');
      writeFileSync(spacedSecretFile, 'SPACED_SECRET_123\n', { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(spacedSecretsDir, 0o755);
        chmodSync(spacedSecretFile, 0o644);
      }
      writeFileSync(
        path.join(spacedBotDir, 'config.yaml'),
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-spaced
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_SPACED"
qqbot:
  enabled: true
  appId: "APP_SPACED"
  secretFile: ./secrets/qqbot.secret
`,
        'utf8',
      );
      const spacedText = formatFullDoctorReport(
        await runDoctor({ botDir: spacedBotDir, platform: 'linux', probeTimeoutMs: 1000 }),
      );
      if (process.platform !== 'win32') {
        expect(spacedText).toContain(`chmod 600 "${spacedSecretFile}"`);
        expect(spacedText).toContain(`chmod 700 "${spacedSecretsDir}"`);
        expect(spacedText).toContain(`--bot "${spacedBotDir}"`);
      }

      // 3) Item (6b): Invalid secret filename (spaces / reserved name) advises renaming instead of doomed command
      for (const badName of ['bad secret.txt', 'CON.secret']) {
        const badBotDir = path.join(temp.dir, `bad-name-${badName.replace(/\W/g, '_')}`);
        const badSecretsDir = path.join(badBotDir, 'secrets');
        mkdirSync(path.join(badBotDir, 'data'), { recursive: true });
        mkdirSync(badSecretsDir, { recursive: true });
        writeFileSync(
          path.join(badBotDir, 'config.yaml'),
          `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-badname
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_BAD"
qqbot:
  enabled: true
  appId: "APP_BAD"
  secretFile: "./secrets/${badName}"
`,
          'utf8',
        );
        const badText = formatFullDoctorReport(
          await runDoctor({ botDir: badBotDir, platform: 'linux', probeTimeoutMs: 1000 }),
        );
        expect(badText).toContain('需要先重命名');
        expect(badText).not.toContain(`set-secret ${badName}`);
        expect(badText).not.toContain(`set-secret "${badName}"`);

        // Also check qqbot.enabled=false (report.secretFile path)
        writeFileSync(
          path.join(badBotDir, 'config.yaml'),
          `
adapter: sim
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-badname-off
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "10001"
qqbot:
  enabled: false
  secretFile: "./secrets/${badName}"
`,
          'utf8',
        );
        const badDisabledText = formatFullDoctorReport(
          await runDoctor({ botDir: badBotDir, platform: 'linux', probeTimeoutMs: 1000 }),
        );
        expect(badDisabledText).toContain('需要先重命名');
        expect(badDisabledText).not.toContain(`set-secret ${badName}`);
        expect(badDisabledText).not.toContain(`set-secret "${badName}"`);
      }

      // 4) Item (4 / nit c): Windows spaced & embedded-quote paths use "" escaping instead of \"
      {
        const winSpacedBotDir = path.join(
          temp.dir,
          process.platform === 'win32' ? 'win spaced bot dir' : 'win "bot" dir',
        );
        mkdirSync(path.join(winSpacedBotDir, 'data'), { recursive: true });
        mkdirSync(path.join(winSpacedBotDir, 'secrets'), { recursive: true });
        writeFileSync(
          path.join(winSpacedBotDir, 'config.yaml'),
          `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-win-spaced
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_WIN_SPACED"
qqbot:
  enabled: true
  appId: "APP_WIN_SPACED"
  secretFile: ./secrets/qqbot.secret
`,
          'utf8',
        );
        const winSpacedText = formatFullDoctorReport(
          await runDoctor({ botDir: winSpacedBotDir, platform: 'win32', probeTimeoutMs: 1000 }),
        );
        const expectedWinQuoted = `"${winSpacedBotDir.replace(/"/g, '""')}"`;
        expect(winSpacedText).toContain(`set-secret "qqbot.secret" --bot ${expectedWinQuoted}`);
        expect(winSpacedText).not.toContain('\\"');
        if (process.platform === 'win32') {
          expect(quoteCliArg('C:\\temp\\win "bot" dir', 'win32')).toBe(
            '"C:\\temp\\win ""bot"" dir"',
          );
        }
      }
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('m4-1: checks tools section in doctor (disabled one-liner, enabled count/limits, and json mode hint)', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    try {
      const dataDir = path.join(temp.dir, 'data');

      // 1) Disabled (default): concise one-liner
      const offCfg = path.join(temp.dir, 'tools-off.yaml');
      writeFileSync(
        offCfg,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-tools-off
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
`,
        'utf8',
      );
      const offReport = await runDoctor({ configPath: offCfg, probeTimeoutMs: 1000 });
      const offText = formatFullDoctorReport(offReport);
      expect(offReport.ok).toBe(true);
      expect(offText).toContain('工具调用 (tools): 未启用');

      // 2) Enabled in tools mode: shows registered tool count & limits
      const onCfg = path.join(temp.dir, 'tools-on.yaml');
      writeFileSync(
        onCfg,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-tools-on
  slots:
    chat: { provider: local-mock, model: m1, protocolMode: tools }
    vision: { provider: local-mock, model: m1 }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
tools:
  enabled: true
  maxRounds: 2
  maxCallsPerRound: 2
  dailyMaxCalls: 100
`,
        'utf8',
      );
      const onReport = await runDoctor({ configPath: onCfg, probeTimeoutMs: 1000 });
      const onText = formatFullDoctorReport(onReport);
      expect(onReport.ok).toBe(true);
      expect(onReport.tools?.registeredToolsCount).toBe(0);
      expect(onReport.tools?.warnings).toContain('尚无可用工具');
      expect(onText).toContain('工具调用 (tools): 已启用');
      expect(onText).toContain('已注册工具 0 个');
      expect(onText).toContain('尚无可用工具');
      expect(onText).toContain('每日上限=100');
      expect(onText).not.toContain('不开放信息类工具');

      // 3) Enabled in json mode: warns that phase 1 does not expose info tools in json mode
      const jsonCfg = path.join(temp.dir, 'tools-json.yaml');
      writeFileSync(
        jsonCfg,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-tools-json
  slots:
    chat: { provider: local-mock, model: m1, protocolMode: json }
    vision: { provider: local-mock, model: m1 }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
tools:
  enabled: true
`,
        'utf8',
      );
      const jsonReport = await runDoctor({ configPath: jsonCfg, probeTimeoutMs: 1000 });
      const jsonText = formatFullDoctorReport(jsonReport);
      expect(jsonReport.ok).toBe(true);
      expect(jsonText).toContain('工具调用 (tools): 已启用');
      expect(jsonText).toContain('json');
      expect(jsonText).toContain('不开放');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('m4-5: checks memory section and llm.slots.memory in doctor (disabled, chat fallback, dedicated slot, missing/unreachable provider)', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });
    const refused = await getSharedRefusedPort();

    try {
      const dataDir = path.join(temp.dir, 'data');
      const baseYaml = `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-memory
  slots:
    chat: { provider: local-mock, model: chat-model }
    vision: { provider: local-mock, model: vision-model }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
`;

      // 1) Disabled by default: one-liner, still ok.
      const offCfg = path.join(temp.dir, 'memory-off.yaml');
      writeFileSync(offCfg, baseYaml, 'utf8');
      const offReport = await runDoctor({ configPath: offCfg, probeTimeoutMs: 1000 });
      const offText = formatFullDoctorReport(offReport);
      expect(offReport.memory).not.toBeNull();
      expect(offReport.memory?.enabled).toBe(false);
      expect(offReport.memory?.ok).toBe(true);
      expect(offReport.memory?.usesDedicatedSlot).toBe(false);
      expect(offText).toContain('群聊记忆 (memory): 未启用 (memory.enabled=false)');

      // 2) Enabled without llm.slots.memory: falls back to the chat slot.
      const fallbackCfg = path.join(temp.dir, 'memory-fallback.yaml');
      writeFileSync(fallbackCfg, `${baseYaml}memory:\n  enabled: true\n`, 'utf8');
      const fallbackReport = await runDoctor({ configPath: fallbackCfg, probeTimeoutMs: 1000 });
      const fallbackText = formatFullDoctorReport(fallbackReport);
      expect(fallbackReport.memory?.usesDedicatedSlot).toBe(false);
      expect(fallbackReport.memory?.slotProvider).toBe('local-mock');
      expect(fallbackReport.memory?.slotModel).toBe('chat-model');
      expect(fallbackReport.memory?.providerReachable).toBe(true);
      expect(fallbackReport.memory?.ok).toBe(true);
      expect(fallbackText).toContain('槽位=chat(回退)');
      expect(fallbackText).toContain('未单独配置 llm.slots.memory，将复用 chat 槽位');
      expect(fallbackText).toContain('触发阈值=60条/30分钟');
      expect(fallbackText).toContain('每小时上限=20000');
      expect(fallbackText).toContain('备注过期=60天');

      // 3) Dedicated slot, profiles on, privacy filter off.
      const dedicatedCfg = path.join(temp.dir, 'memory-dedicated.yaml');
      writeFileSync(
        dedicatedCfg,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-memory-dedicated
  slots:
    chat: { provider: local-mock, model: chat-model }
    vision: { provider: local-mock, model: vision-model }
    memory: { provider: local-mock, model: memory-model }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
memory:
  enabled: true
  privacyFilter: false
  profiles:
    enabled: true
`,
        'utf8',
      );
      const dedicatedReport = await runDoctor({
        configPath: dedicatedCfg,
        probeTimeoutMs: 1000,
      });
      const dedicatedText = formatFullDoctorReport(dedicatedReport);
      expect(dedicatedReport.memory?.usesDedicatedSlot).toBe(true);
      expect(dedicatedReport.memory?.slotProvider).toBe('local-mock');
      expect(dedicatedReport.memory?.slotModel).toBe('memory-model');
      expect(dedicatedReport.memory?.profilesEnabled).toBe(true);
      expect(dedicatedReport.memory?.privacyFilter).toBe(false);
      expect(dedicatedReport.memory?.ok).toBe(true);
      expect(dedicatedText).toContain('槽位=memory');
      expect(dedicatedText).toContain('provider=local-mock, model=memory-model');
      expect(dedicatedText).toContain('成员备注=开启');
      expect(dedicatedText).toContain('隐私过滤=关闭');
      expect(dedicatedText).toContain('已关闭 memory.privacyFilter（宿主隐私过滤）');
      expect(dedicatedText).toContain('已开启成员备注（profiles.enabled=true）');

      // 4) Memory slot references a provider that does not exist: config itself is invalid.
      const missingCfg = path.join(temp.dir, 'memory-missing-provider.yaml');
      writeFileSync(
        missingCfg,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-memory-missing
  slots:
    chat: { provider: local-mock, model: chat-model }
    vision: { provider: local-mock, model: vision-model }
    memory: { provider: missing-provider, model: memory-model }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
memory:
  enabled: true
`,
        'utf8',
      );
      const missingReport = await runDoctor({ configPath: missingCfg, probeTimeoutMs: 1000 });
      expect(missingReport.ok).toBe(false);
      expect(missingReport.config.ok).toBe(false);
      expect(missingReport.memory).toBeNull();
      expect(formatFullDoctorReport(missingReport)).toContain(
        '群聊记忆 (memory): 跳过（请先修复配置）',
      );

      // 5) Dedicated memory provider is unreachable.
      const unreachableCfg = path.join(temp.dir, 'memory-unreachable.yaml');
      writeFileSync(
        unreachableCfg,
        `
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-memory-ok
    - name: refused-mock
      kind: openai
      baseUrl: ${refused.baseUrl}/v1
      apiKey: sk-doc-memory-refused
  slots:
    chat: { provider: local-mock, model: chat-model }
    vision: { provider: local-mock, model: vision-model }
    memory: { provider: refused-mock, model: memory-model }
store:
  dataDir: ${dataDir}
groups:
  allowlist:
    - "10001"
memory:
  enabled: true
`,
        'utf8',
      );
      const unreachableReport = await runDoctor({
        configPath: unreachableCfg,
        probeTimeoutMs: 1000,
      });
      const unreachableText = formatFullDoctorReport(unreachableReport);
      expect(unreachableReport.memory?.providerReachable).toBe(false);
      expect(unreachableReport.memory?.ok).toBe(false);
      expect(unreachableReport.ok).toBe(false);
      expect(unreachableText).toContain('provider=refused-mock');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('m4-2: checks bot extensions.yaml and read-only approval statuses in doctor without mutating files or taking lock', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    const writeExtManifest = (dir: string, name: string, desc = 'doctor 测试扩展'): string => {
      mkdirSync(dir, { recursive: true });
      const json = JSON.stringify({
        name,
        version: '1.0.0',
        description: desc,
        tools: [
          {
            name: 'ping',
            description: 'ping tool',
            parameters: { type: 'object', properties: {} },
            timeoutMs: 2000,
            maxResultBytes: 1024,
            maxCallsPerMinute: 4,
          },
        ],
        permissions: { network: 'none', chatContext: { maxMessages: 0 }, fsWrite: false },
        runtime: { kind: 'node', command: 'node', args: ['index.js'] },
      });
      writeFileSync(path.join(dir, 'manifest.json'), json, 'utf8');
      const parsed = parseExtensionManifestJson(json);
      if (!parsed.ok) {
        throw new Error(parsed.error);
      }
      return parsed.manifestHash;
    };

    const writeBotCfg = (botDir: string): void => {
      mkdirSync(path.join(botDir, 'data'), { recursive: true });
      writeFileSync(
        path.join(botDir, 'config.yaml'),
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-ext-test
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_1"
qqbot:
  enabled: true
  appId: "APP_DOC_EXT"
  secretEnv: "DOC_TEST_SECRET"
tools:
  enabled: true
`,
        'utf8',
      );
    };

    try {
      const baseEnv = { DOC_TEST_SECRET: 'doc-secret-value' };

      // 1) Fatal YAML error -> bot.ok === false
      const fatalBot = path.join(temp.dir, 'bot-fatal');
      writeBotCfg(fatalBot);
      writeFileSync(path.join(fatalBot, 'extensions.yaml'), '- not-an-object\n', 'utf8');
      const fatalReport = await runDoctor({ botDir: fatalBot, env: baseEnv, probeTimeoutMs: 1000 });
      expect(fatalReport.bot?.ok).toBe(false);
      expect(fatalReport.ok).toBe(false);
      expect(fatalReport.bot?.error).toContain('extensions.yaml');

      // 2) No DB file yet + unapproved path extension -> does not crash, warns to approve
      const noDbBot = path.join(temp.dir, 'bot-no-db');
      writeBotCfg(noDbBot);
      writeExtManifest(path.join(noDbBot, 'exts', 'ext-a'), 'ext-a');
      writeFileSync(
        path.join(noDbBot, 'extensions.yaml'),
        `extensions:\n  - id: ext-a\n    source: path:./exts/ext-a\n    groups: all\n`,
        'utf8',
      );
      const noDbReport = await runDoctor({ botDir: noDbBot, env: baseEnv, probeTimeoutMs: 1000 });
      expect(noDbReport.bot?.ok).toBe(true);
      expect(noDbReport.ok).toBe(true);
      expect(existsSync(path.join(noDbBot, 'data', `${APP_SLUG}.db`))).toBe(false);
      expect(readdirSync(path.join(noDbBot, 'data'))).toEqual([]);
      expect(noDbReport.bot?.extensions).toEqual([
        expect.objectContaining({ id: 'ext-a', status: 'unapproved', active: false }),
      ]);
      expect(noDbReport.bot?.warnings).toHaveLength(1);
      expect(noDbReport.bot?.warnings[0]).toContain('ext-a');
      expect(noDbReport.bot?.warnings[0]).toContain(`${APP_SLUG} ext approve ext-a`);
      expect(noDbReport.bot?.warnings[0]).toContain('不会加载');

      // 3) Per-entry error, hash_changed, manifest_error, unknown_builtin warnings (without leaking env)
      const mixedBot = path.join(temp.dir, 'bot-mixed');
      writeBotCfg(mixedBot);
      const oldHash = writeExtManifest(path.join(mixedBot, 'exts', 'ext-chg'), 'ext-chg', 'v1');
      const mixedDb = path.join(mixedBot, 'data', `${APP_SLUG}.db`);
      const storeMixed = await SqliteStore.open({ path: mixedDb });
      await storeMixed.recordExtensionApproval({
        extensionId: 'ext-chg',
        manifestHash: oldHash,
        approvedAt: 1_765_000_000_000,
      });
      await storeMixed.close();
      writeExtManifest(path.join(mixedBot, 'exts', 'ext-chg'), 'ext-chg', 'v2');
      mkdirSync(path.join(mixedBot, 'exts', 'ext-bad'), { recursive: true });

      const envSecretVal = 'DOCTOR_MUST_NOT_ECHO_ENV_SECRET';
      writeFileSync(
        path.join(mixedBot, 'extensions.yaml'),
        `
extensions:
  - id: bad-entry
    source: builtin
    env:
      bad_key: "${envSecretVal}"
  - id: ext-chg
    source: path:./exts/ext-chg
    groups: all
  - id: ext-bad
    source: path:./exts/ext-bad
    groups: all
  - id: nope-builtin
    source: builtin
    groups: all
`,
        'utf8',
      );
      const mixedReport = await runDoctor({ botDir: mixedBot, env: baseEnv, probeTimeoutMs: 1000 });
      expect(mixedReport.bot?.ok).toBe(true);
      expect(mixedReport.bot?.warnings).toHaveLength(4);
      const mixedWarnText = mixedReport.bot?.warnings.join('\n') ?? '';
      expect(mixedWarnText).toContain('bad-entry');
      expect(mixedWarnText).toContain('ext-chg');
      expect(mixedWarnText).toContain(`${APP_SLUG} ext approve ext-chg`);
      expect(mixedWarnText).toContain('ext-bad');
      expect(mixedWarnText).toContain('nope-builtin');
      expect(mixedWarnText).not.toContain(envSecretVal);
      expect(mixedReport.bot?.extensions).toEqual([
        expect.objectContaining({ id: 'ext-chg', status: 'hash_changed', active: false }),
        expect.objectContaining({ id: 'ext-bad', status: 'manifest_error', active: false }),
        expect.objectContaining({ id: 'nope-builtin', status: 'unknown_builtin', active: false }),
      ]);

      // 4) Healthy extensions (approved + builtin + disabled) -> ZERO warnings, works while data-dir lock held
      const healthyBot = path.join(temp.dir, 'bot-healthy');
      writeBotCfg(healthyBot);
      const healthyHash = writeExtManifest(path.join(healthyBot, 'exts', 'ext-ok'), 'ext-ok');
      writeFileSync(path.join(healthyBot, 'exts', 'ext-ok', 'index.js'), '// entry\n', 'utf8');
      writeExtManifest(path.join(healthyBot, 'exts', 'ext-off'), 'ext-off');
      const healthyDb = path.join(healthyBot, 'data', `${APP_SLUG}.db`);
      const storeHealthy = await SqliteStore.open({ path: healthyDb });
      await storeHealthy.recordExtensionApproval({
        extensionId: 'ext-ok',
        manifestHash: healthyHash,
        approvedAt: 1_765_000_000_000,
      });
      await storeHealthy.close();
      writeFileSync(
        path.join(healthyBot, 'extensions.yaml'),
        `
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: ext-ok
    source: path:./exts/ext-ok
    groups:
      - "GROUP_1"
  - id: ext-off
    source: path:./exts/ext-off
    enabled: false
    groups: all
`,
        'utf8',
      );
      const fakeBuiltins: BuiltinExtensionsTable = {
        translate: { description: '内置翻译' },
      };
      const lock = await acquireDataDirLock(path.join(healthyBot, 'data'), {
        heartbeatIntervalMs: 0,
      });
      try {
        const healthyReport = await runDoctor({
          botDir: healthyBot,
          env: baseEnv,
          probeTimeoutMs: 1000,
          builtins: fakeBuiltins,
        });
        expect(healthyReport.ok).toBe(true);
        expect(healthyReport.bot?.ok).toBe(true);
        expect(healthyReport.bot?.warnings).toEqual([]);
        expect(healthyReport.bot?.extensions).toEqual([
          { id: 'translate', status: 'builtin', active: true },
          { id: 'ext-ok', status: 'approved', active: true },
          expect.objectContaining({ id: 'ext-off', status: 'disabled', active: false }),
        ]);
        const healthyText = formatFullDoctorReport(healthyReport);
        expect(healthyText).toContain('扩展 translate: 状态=内置, active=是');
        expect(healthyText).toContain('扩展 ext-ok: 状态=已确认, active=是');
      } finally {
        await lock.release();
      }

      // 5) Unreadable / corrupt DB -> exactly ONE warning 无法读取确认记录
      writeFileSync(healthyDb, 'corrupt-sqlite-content', 'utf8');
      const corruptReport = await runDoctor({
        botDir: healthyBot,
        env: baseEnv,
        probeTimeoutMs: 1000,
        builtins: fakeBuiltins,
      });
      expect(corruptReport.bot?.warnings).toHaveLength(1);
      expect(corruptReport.bot?.warnings[0]).toContain('无法读取确认记录');
      expect(corruptReport.bot?.extensions?.find((e) => e.id === 'ext-ok')?.status).toBe(
        'approvals_unreadable',
      );
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('m4-4: warns about web-search config and disabled tools without leaking keys or touching files', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    const writeConfig = (botDir: string, extra: string): void => {
      mkdirSync(path.join(botDir, 'data'), { recursive: true });
      writeFileSync(
        path.join(botDir, 'config.yaml'),
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-search-test
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_1"
qqbot:
  enabled: true
  appId: "APP_DOC_SEARCH"
  secretEnv: "DOC_SEARCH_QQ_SECRET"
${extra}
`,
        'utf8',
      );
    };

    const writeWebSearchYaml = (botDir: string): void => {
      writeFileSync(
        path.join(botDir, 'extensions.yaml'),
        'extensions:\n  - id: web-search\n    source: builtin\n    groups: all\n',
        'utf8',
      );
    };

    try {
      // 1) tools.enabled missing + no search section -> both warnings
      const noSearchBot = path.join(temp.dir, 'bot-no-search');
      writeConfig(noSearchBot, '');
      writeWebSearchYaml(noSearchBot);
      const noSearch = await runDoctor({
        botDir: noSearchBot,
        env: { DOC_SEARCH_QQ_SECRET: 'doc-secret-value' },
        probeTimeoutMs: 1000,
      });
      const noSearchText = noSearch.bot?.warnings.join('\n') ?? '';
      expect(noSearchText).toContain('tools.enabled');
      expect(noSearchText).toContain('没有 search 配置节');
      expect(existsSync(path.join(noSearchBot, 'data', 'extensions'))).toBe(false);

      // 2) search.secretEnv points at an unset variable (tools already enabled)
      const envBot = path.join(temp.dir, 'bot-env-secret');
      writeConfig(
        envBot,
        'tools:\n  enabled: true\nsearch:\n  provider: tavily\n  secretEnv: MISSING_SEARCH_KEY',
      );
      writeWebSearchYaml(envBot);
      const envReport = await runDoctor({ botDir: envBot, env: {}, probeTimeoutMs: 1000 });
      const envText = envReport.bot?.warnings.join('\n') ?? '';
      expect(envText).toContain('search.secretEnv');
      expect(envText).not.toContain('tools.enabled');
      expect(envText).not.toContain('MISSING_SEARCH_KEY');

      // 2b) search has neither secretEnv nor secretFile: runtime degrades, doctor warns.
      const noSecretBot = path.join(temp.dir, 'bot-no-secret');
      writeConfig(noSecretBot, 'tools:\n  enabled: true\nsearch:\n  provider: tavily');
      writeWebSearchYaml(noSecretBot);
      const noSecretReport = await runDoctor({
        botDir: noSecretBot,
        env: {},
        probeTimeoutMs: 1000,
      });
      const noSecretText = noSecretReport.bot?.warnings.join('\n') ?? '';
      expect(noSecretText).toContain('未配置 secretEnv 或 secretFile');
      expect(noSecretText).not.toContain('tools.enabled');

      // 3) search.secretFile cannot be read
      const fileBot = path.join(temp.dir, 'bot-file-secret');
      writeConfig(
        fileBot,
        'tools:\n  enabled: true\nsearch:\n  provider: tavily\n  secretFile: ./secrets/missing.key',
      );
      writeWebSearchYaml(fileBot);
      const fileReport = await runDoctor({ botDir: fileBot, env: {}, probeTimeoutMs: 1000 });
      const fileText = fileReport.bot?.warnings.join('\n') ?? '';
      expect(fileText).toContain('search.secretFile 无法读取');
      expect(fileText).not.toContain('missing.key');

      // 4) Resolvable key + tools enabled -> no extension-related warnings
      const okBot = path.join(temp.dir, 'bot-search-ok');
      writeConfig(
        okBot,
        'tools:\n  enabled: true\nsearch:\n  provider: tavily\n  secretEnv: PRESENT_SEARCH_KEY',
      );
      writeWebSearchYaml(okBot);
      const okReport = await runDoctor({
        botDir: okBot,
        env: { PRESENT_SEARCH_KEY: 'tvly-present-secret', DOC_SEARCH_QQ_SECRET: 'doc-secret' },
        probeTimeoutMs: 1000,
      });
      const okText = okReport.bot?.warnings.join('\n') ?? '';
      expect(okText).not.toContain('web-search');
      expect(okText).not.toContain('tools.enabled');
      expect(okText).not.toContain('tvly-present-secret');
      expect(existsSync(path.join(okBot, 'data', 'extensions'))).toBe(false);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it('m4-2: warns when an approved extension fails the launch preflight, without creating files', async () => {
    const temp = createTempDir();
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('ok');
    });

    try {
      const botDir = path.join(temp.dir, 'bot-preflight');
      mkdirSync(path.join(botDir, 'data'), { recursive: true });
      writeFileSync(
        path.join(botDir, 'config.yaml'),
        `
adapter: qqbot
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-preflight-test
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "GROUP_1"
qqbot:
  enabled: true
  appId: "APP_DOC_PREFLIGHT"
  secretEnv: "DOC_PREFLIGHT_SECRET"
`,
        'utf8',
      );

      const extDir = path.join(botDir, 'exts', 'ext-bad-runtime');
      mkdirSync(extDir, { recursive: true });
      const json = JSON.stringify({
        name: 'ext-bad-runtime',
        version: '1.0.0',
        description: '启动预检测试扩展',
        tools: [
          {
            name: 'ping',
            description: 'ping tool',
            parameters: { type: 'object', properties: {} },
            timeoutMs: 2000,
            maxResultBytes: 1024,
            maxCallsPerMinute: 4,
          },
        ],
        permissions: { network: 'none', chatContext: { maxMessages: 0 }, fsWrite: false },
        runtime: { kind: 'node', command: 'sh', args: ['index.js'] },
      });
      writeFileSync(path.join(extDir, 'manifest.json'), json, 'utf8');
      const parsed = parseExtensionManifestJson(json);
      if (!parsed.ok) {
        throw new Error(parsed.error);
      }
      const store = await SqliteStore.open({ path: path.join(botDir, 'data', `${APP_SLUG}.db`) });
      await store.recordExtensionApproval({
        extensionId: 'ext-bad-runtime',
        manifestHash: parsed.manifestHash,
        approvedAt: 1_765_000_000_000,
      });
      await store.close();
      writeFileSync(
        path.join(botDir, 'extensions.yaml'),
        'extensions:\n  - id: ext-bad-runtime\n    source: path:./exts/ext-bad-runtime\n    groups: all\n',
        'utf8',
      );

      const report = await runDoctor({
        botDir,
        env: { DOC_PREFLIGHT_SECRET: 'doc-preflight-secret-value' },
        probeTimeoutMs: 1000,
      });
      const warningText = report.bot?.warnings.join('\n') ?? '';
      expect(warningText).toContain('ext-bad-runtime');
      expect(warningText).toContain('启动预检失败');
      expect(warningText).not.toContain('doc-preflight-secret-value');
      // Preflight is read-only: no work directory tree is created.
      expect(existsSync(path.join(botDir, 'data', 'extensions'))).toBe(false);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'm4-2: runDoctor finishes quickly and reports bot error when extensions.yaml is a FIFO',
    { timeout: 1_500 },
    async () => {
      const temp = createTempDir();
      const server = await startLocalServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('ok');
      });

      try {
        const botDir = path.join(temp.dir, 'bot-doctor-fifo');
        mkdirSync(path.join(botDir, 'data'), { recursive: true });
        writeFileSync(
          path.join(botDir, 'config.yaml'),
          `
adapter: sim
llm:
  providers:
    - name: local-mock
      kind: openai
      baseUrl: ${server.baseUrl}/v1
      apiKey: sk-doc-fifo
  slots:
    chat: { provider: local-mock, model: m1 }
    vision: { provider: local-mock, model: m1 }
groups:
  allowlist:
    - "10001"
`,
          'utf8',
        );
        execFileSync('mkfifo', [path.join(botDir, 'extensions.yaml')]);

        const report = await runDoctor({ botDir, probeTimeoutMs: 1000 });
        expect(report.ok).toBe(false);
        expect(report.bot?.ok).toBe(false);
        expect(report.bot?.error).toContain('extensions.yaml 不是普通文件');
      } finally {
        await server.close();
        temp.cleanup();
      }
    },
  );
});
