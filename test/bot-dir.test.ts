import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { formatFullDoctorReport, runDoctor } from '../src/cli/doctor.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { runBotCommand } from '../src/cli/run.js';
import { APP_SLUG, ConfigError, ENV_PREFIX, loadConfig } from '../src/config/index.js';
import { parseExtensionsYaml } from '../src/extensions/index.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { DataDirLockError, SqliteStore, acquireDataDirLock } from '../src/store/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-botdir-test-`)));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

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

function createFakeLlm(replyPrefix: string): LlmClient {
  return {
    provider: 'fake-openai',
    kind: 'openai',
    model: 'fake-chat-model',
    chat(request: LlmChatRequest): Promise<LlmChatResponse> {
      const hasTool = (request.tools?.length ?? 0) > 0;
      if (hasTool) {
        return Promise.resolve({
          text: '',
          toolCalls: [
            {
              id: 'call-1',
              name: 'send_messages',
              arguments: {
                messages: [{ text: `${replyPrefix}：收到啦` }],
              },
            },
          ],
          stopReason: 'tool_use',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
          raw: {},
        });
      }
      return Promise.resolve({
        text: JSON.stringify({
          action: 'send_messages',
          messages: [{ text: `${replyPrefix}：收到啦` }],
        }),
        toolCalls: [],
        stopReason: 'stop',
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        raw: {},
      });
    },
  };
}

async function startLocalServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('ok');
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function writeMinimalBotDir(params: {
  botDir: string;
  name: string;
  allowlist: readonly string[];
  dataDirLine?: string;
  personaLine?: string;
}): void {
  mkdirSync(params.botDir, { recursive: true });
  writeFileSync(
    path.join(params.botDir, 'config.yaml'),
    `
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: http://127.0.0.1:9999/v1
      apiKey: sk-bot-test-key
  slots:
    chat:
      provider: local
      model: fake-chat
    vision:
      provider: local
      model: fake-vision
${params.dataDirLine ?? ''}
groups:
  allowlist:
${params.allowlist.map((g) => `    - "${g}"`).join('\n')}
${params.personaLine ?? ''}
behavior:
  mentionDebounceMs: 0
humanize:
  firstDelayBaseMs: 0
  firstDelayPerCharMs: 0
  firstDelayMaxMs: 0
  nextDelayBaseMs: 0
  nextDelayPerCharMs: 0
  nextDelayMaxMs: 0
`,
    'utf8',
  );
  writeFileSync(
    path.join(params.botDir, 'persona.md'),
    `# ${params.name}\n\n## 性格\n\n- 我是${params.name}\n`,
    'utf8',
  );
  writeFileSync(path.join(params.botDir, 'extensions.yaml'), '# placeholder\n', 'utf8');
}

describe('multi-process bot directory and --bot / init-bot CLI', () => {
  it('isolates two bot directories completely (databases, personas, allowlists, and process locks)', async () => {
    const temp = createTempDir();
    const botA = path.join(temp.dir, 'bot-a');
    const botB = path.join(temp.dir, 'bot-b');
    const decoyCwd = path.join(temp.dir, 'decoy-cwd');
    mkdirSync(decoyCwd, { recursive: true });

    // Place decoy config in cwd and IR1S_CONFIG env to prove --bot only reads its own directory
    const decoyConfig = path.join(decoyCwd, 'config.yaml');
    writeFileSync(decoyConfig, 'invalid: yaml: [broken', 'utf8');

    writeMinimalBotDir({
      botDir: botA,
      name: '小甲',
      allowlist: ['group-a'],
    });
    writeMinimalBotDir({
      botDir: botB,
      name: '小乙',
      allowlist: ['group-b'],
    });

    try {
      const isolatedEnv = { [`${ENV_PREFIX}CONFIG`]: decoyConfig };

      // Bot A rejects group-b and accepts group-a
      const wrongGroupErrs: string[] = [];
      const wrongCode = await runBotCommand({
        botDir: botA,
        groupId: 'group-b',
        cwd: decoyCwd,
        env: isolatedEnv,
        llmClient: createFakeLlm('小甲'),
        registerSignals: false,
        errorOut: (l) => wrongGroupErrs.push(l),
      });
      expect(wrongCode).toBe(1);
      expect(wrongGroupErrs.join('\n')).toContain('group-b');

      // Run Bot A on group-a
      const outA: string[] = [];
      const infoA: string[] = [];
      const codeA = await runBotCommand({
        botDir: botA,
        groupId: 'group-a',
        cwd: decoyCwd,
        env: isolatedEnv,
        clock: new ManualClock(1_765_000_000_000),
        random: () => 0,
        llmClient: createFakeLlm('小甲'),
        input: Readable.from(['[uid:u1] 群友: @bot 你好\n']),
        output: (l) => outA.push(l),
        info: (l) => infoA.push(l),
        errorOut: () => undefined,
        registerSignals: false,
      });
      expect(codeA).toBe(0);
      expect(infoA.join('\n')).toContain('人设=小甲');
      expect(outA.join('\n')).toContain('小甲：收到啦');

      // Run Bot B on group-b
      const outB: string[] = [];
      const infoB: string[] = [];
      const codeB = await runBotCommand({
        botDir: botB,
        groupId: 'group-b',
        cwd: decoyCwd,
        env: isolatedEnv,
        clock: new ManualClock(1_765_000_000_000),
        random: () => 0,
        llmClient: createFakeLlm('小乙'),
        input: Readable.from(['[uid:u2] 群友: @bot 在吗\n']),
        output: (l) => outB.push(l),
        info: (l) => infoB.push(l),
        errorOut: () => undefined,
        registerSignals: false,
      });
      expect(codeB).toBe(0);
      expect(infoB.join('\n')).toContain('人设=小乙');
      expect(outB.join('\n')).toContain('小乙：收到啦');

      // Separate SQLite databases under <botDir>/data/ir1s.db with isolated group records
      const dbPathA = path.join(botA, 'data', `${APP_SLUG}.db`);
      const dbPathB = path.join(botB, 'data', `${APP_SLUG}.db`);
      expect(existsSync(dbPathA)).toBe(true);
      expect(existsSync(dbPathB)).toBe(true);

      const storeA = new SqliteStore({ path: dbPathA });
      const storeB = new SqliteStore({ path: dbPathB });
      try {
        expect((await storeA.recentMessages('group-a', 10, 'sim')).length).toBeGreaterThanOrEqual(
          2,
        );
        expect(await storeA.recentMessages('group-b', 10, 'sim')).toHaveLength(0);
        expect((await storeB.recentMessages('group-b', 10, 'sim')).length).toBeGreaterThanOrEqual(
          2,
        );
        expect(await storeB.recentMessages('group-a', 10, 'sim')).toHaveLength(0);
      } finally {
        await storeA.close();
        await storeB.close();
      }

      // Exclusive lock prevents two simultaneous processes on the same bot directory
      const inputHold = new PassThrough();
      const abortHold = new AbortController();
      const firstReady = Promise.withResolvers<void>();
      const holdPromise = runBotCommand({
        botDir: botA,
        groupId: 'group-a',
        cwd: decoyCwd,
        env: isolatedEnv,
        llmClient: createFakeLlm('小甲'),
        input: inputHold,
        output: () => undefined,
        info: (l) => {
          if (l.includes('已启动运行时')) {
            firstReady.resolve();
          }
        },
        errorOut: () => undefined,
        signal: abortHold.signal,
        registerSignals: false,
      });

      await firstReady.promise;
      const lockErrs: string[] = [];
      const secondCode = await runBotCommand({
        botDir: botA,
        groupId: 'group-a',
        cwd: decoyCwd,
        env: isolatedEnv,
        llmClient: createFakeLlm('小甲'),
        errorOut: (l) => lockErrs.push(l),
        registerSignals: false,
      });
      expect(secondCode).toBe(1);
      expect(lockErrs.join('\n')).toContain('数据目录已被占用');

      abortHold.abort();
      inputHold.end();
      expect(await holdPromise).toBe(0);
    } finally {
      temp.cleanup();
    }
  });

  it('resolves relative dataDir and persona.file relative to botDir regardless of cwd and supports config.local.yaml', () => {
    const temp = createTempDir();
    const botDir = path.join(temp.dir, 'my-bot');
    const otherCwd = path.join(temp.dir, 'somewhere-else');
    mkdirSync(path.join(botDir, 'personas'), { recursive: true });
    mkdirSync(otherCwd, { recursive: true });

    writeMinimalBotDir({
      botDir,
      name: '默认名',
      allowlist: ['111'],
      dataDirLine: 'store:\n  dataDir: ./custom-data',
      personaLine: 'persona:\n  file: ./personas/alt.md',
    });
    writeFileSync(path.join(botDir, 'personas', 'alt.md'), '# 替代人设\n', 'utf8');

    // config.local.yaml inside botDir takes precedence over config.yaml
    writeFileSync(
      path.join(botDir, 'config.local.yaml'),
      `
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: http://127.0.0.1:9999/v1
      apiKey: sk-local-override
  slots:
    chat:
      provider: local
      model: fake-chat
    vision:
      provider: local
      model: fake-vision
store:
  dataDir: ./local-data
groups:
  allowlist:
    - "222"
persona:
  file: ./personas/alt.md
`,
      'utf8',
    );

    try {
      const loaded = loadConfig({ botDir, cwd: otherCwd, env: {} });
      expect(loaded.configSource).toBe('bot');
      expect(loaded.botDir).toBe(botDir);
      expect(loaded.configPath).toBe(path.join(botDir, 'config.local.yaml'));
      expect(loaded.config.store.dataDir).toBe(path.join(botDir, 'local-data'));
      expect(loaded.config.persona.file).toBe(path.join(botDir, 'personas', 'alt.md'));
      expect(loaded.config.groups.allowlist).toEqual(['222']);
      expect(loaded.extensionsPath).toBe(path.join(botDir, 'extensions.yaml'));
    } finally {
      temp.cleanup();
    }
  });

  it('sanitizes hostile lock owner instanceId in run startup errors (default and verbose+showContent)', async () => {
    const temp = createTempDir();
    const botDir = path.join(temp.dir, 'bot-lock-hostile');
    writeMinimalBotDir({ botDir, name: 'LockBot', allowlist: ['group-a'] });
    const dataDir = path.join(botDir, 'data');
    const hostile = 'evil\nid\u0007\u202E\u001B[31mabc';
    const lock = await acquireDataDirLock(dataDir, {
      instanceId: hostile,
      heartbeatIntervalMs: 0,
    });
    try {
      for (const extra of [{}, { verbose: true, showContent: true }]) {
        const errs: string[] = [];
        const code = await runBotCommand({
          botDir,
          groupId: 'group-a',
          cwd: temp.dir,
          env: {},
          llmClient: createFakeLlm('LockBot'),
          info: () => undefined,
          errorOut: (line) => errs.push(line),
          registerSignals: false,
          ...extra,
        });
        const label = JSON.stringify(extra);
        expect(code, label).toBe(1);
        expect(errs, label).toHaveLength(1);
        expect(errs[0], label).toContain('数据目录已被占用');
        expect(errs[0], label).not.toContain('\n');
        expect(errs[0], label).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      }
      await expect(acquireDataDirLock(dataDir)).rejects.toBeInstanceOf(DataDirLockError);
    } finally {
      await lock.release();
      temp.cleanup();
    }
  });

  it('rejects specifying both --bot and -c / --config', async () => {
    const temp = createTempDir();
    const botDir = path.join(temp.dir, 'bot-x');
    const cfgPath = path.join(temp.dir, 'other.yaml');
    writeMinimalBotDir({ botDir, name: 'X', allowlist: ['1'] });
    writeFileSync(cfgPath, '', 'utf8');

    try {
      expect(() => loadConfig({ botDir, configPath: cfgPath })).toThrow(ConfigError);

      const runIo = createMemoryIo();
      expect(await runCli(['run', '--bot', botDir, '-c', cfgPath], runIo.io)).toBe(1);
      expect(runIo.stderr.join('\n')).toContain('不能同时指定');

      const docIo = createMemoryIo();
      expect(await runCli(['doctor', '--bot', botDir, '--config', cfgPath], docIo.io)).toBe(1);
      expect(docIo.stderr.join('\n')).toContain('不能同时指定');

      const emptyBotIo = createMemoryIo();
      expect(await runCli(['run', '--bot', ''], emptyBotIo.io)).toBe(1);
      expect(emptyBotIo.stderr.join('\n')).toContain('--bot');
    } finally {
      temp.cleanup();
    }
  });

  it('init-bot creates skeleton that passes doctor structural checks with empty-allowlist warning', async () => {
    const temp = createTempDir();
    const skeletonDir = path.join(temp.dir, 'new-bot');
    const server = await startLocalServer();

    try {
      const initIo = createMemoryIo();
      const initCode = await runCli(['init-bot', skeletonDir], initIo.io);
      expect(initCode).toBe(0);
      expect(initIo.stderr).toEqual([]);
      expect(existsSync(path.join(skeletonDir, 'config.yaml'))).toBe(true);
      expect(existsSync(path.join(skeletonDir, 'persona.md'))).toBe(true);
      expect(existsSync(path.join(skeletonDir, 'extensions.yaml'))).toBe(true);
      expect(existsSync(path.join(skeletonDir, 'data'))).toBe(true);
      expect(existsSync(path.join(skeletonDir, 'secrets'))).toBe(true);

      const configYaml = readFileSync(path.join(skeletonDir, 'config.yaml'), 'utf8');
      expect(configYaml).toContain('allowlist: []');
      expect(configYaml).toContain('apiKeyEnv: OPENAI_API_KEY');
      expect(configYaml).toContain('config.local.yaml');
      expect(configYaml).toContain('# secretFile: ./secrets/qqbot.secret');
      expect(initIo.stdout.join('\n')).toContain('set-secret');
      expect(initIo.stdout.join('\n')).toContain(`${APP_SLUG} ext list/show/approve`);
      expect(initIo.stdout.join('\n')).not.toContain('占位文件');

      const extensionsYamlText = readFileSync(path.join(skeletonDir, 'extensions.yaml'), 'utf8');
      expect(parseExtensionsYaml(extensionsYamlText)).toEqual({ entries: [], errors: [] });
      expect(extensionsYamlText).toContain('source: builtin');
      expect(extensionsYamlText).toContain('source: path:./extensions/my-ext');
      expect(extensionsYamlText).toContain('groups');
      expect(extensionsYamlText).toContain(`${APP_SLUG} ext approve`);

      // Refuses to overwrite existing bot skeleton
      const secondInitIo = createMemoryIo();
      expect(await runCli(['init-bot', skeletonDir], secondInitIo.io)).toBe(1);
      expect(secondInitIo.stderr.join('\n')).toContain('拒绝覆盖');

      // Structural doctor check passes (config, bot, dataDir, persona, budget, admin) while warning on empty allowlist
      const report = await runDoctor({
        botDir: skeletonDir,
        env: {
          OPENAI_API_KEY: 'sk-skeleton-test-001',
          [`${ENV_PREFIX}LLM_PROVIDER_MAIN_OPENAI_BASE_URL`]: server.baseUrl,
        },
        probeTimeoutMs: 1000,
      });

      expect(report.config.ok).toBe(true);
      expect(report.bot?.ok).toBe(true);
      expect(report.bot?.extensionsPath).toBe(path.join(skeletonDir, 'extensions.yaml'));
      expect(report.dataDir.writable).toBe(true);
      expect(report.dataDir.path).toBe(path.join(skeletonDir, 'data'));
      expect(report.persona?.ok).toBe(true);
      expect(report.persona?.source).toBe(path.join(skeletonDir, 'persona.md'));
      expect(report.budget?.ok).toBe(true);
      expect(report.admin?.ok).toBe(true);
      expect(report.providers[0]?.reachable).toBe(true);

      // Empty allowlist produces warning and keeps report.groups.ok === false
      expect(report.groups?.ok).toBe(false);
      expect(report.groups?.allowlist).toEqual([]);
      expect(report.groups?.warnings.length).toBeGreaterThan(0);

      const formatted = formatFullDoctorReport(report);
      expect(formatted).toContain('Bot 目录 (bot): 通过');
      expect(formatted).toContain('当前生效白名单: (空)');
      expect(formatted).toContain('警告:');

      // Once allowlist is filled (e.g., via local config override or env), full doctor passes
      const fullOkReport = await runDoctor({
        botDir: skeletonDir,
        env: {
          OPENAI_API_KEY: 'sk-skeleton-test-001',
          [`${ENV_PREFIX}LLM_PROVIDER_MAIN_OPENAI_BASE_URL`]: server.baseUrl,
          [`${ENV_PREFIX}GROUPS_ALLOWLIST`]: '123456',
        },
        probeTimeoutMs: 1000,
      });
      expect(fullOkReport.ok).toBe(true);
      expect(fullOkReport.groups?.allowlist).toEqual(['123456']);

      // b41.38 #7: POSIX permissions 0600 for files and 0700 for data/
      if (process.platform !== 'win32') {
        expect(statSync(path.join(skeletonDir, 'config.yaml')).mode & 0o777).toBe(0o600);
        expect(statSync(path.join(skeletonDir, 'persona.md')).mode & 0o777).toBe(0o600);
        expect(statSync(path.join(skeletonDir, 'extensions.yaml')).mode & 0o777).toBe(0o600);
        expect(statSync(path.join(skeletonDir, 'data')).mode & 0o777).toBe(0o700);
        expect(statSync(path.join(skeletonDir, 'secrets')).mode & 0o777).toBe(0o700);
      }

      // b41.38 #11: symlinked --bot canonicalized via realpath + init-bot warns on shared dataDir
      const botLink = path.join(temp.dir, 'bot-symlink');
      symlinkSync(skeletonDir, botLink);
      const loadedViaLink = loadConfig({
        botDir: botLink,
        env: { OPENAI_API_KEY: 'sk-skeleton-test-001' },
      });
      expect(loadedViaLink.botDir).toBe(skeletonDir);

      const siblingDir = path.join(temp.dir, 'sibling-bot');
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(
        path.join(siblingDir, 'config.yaml'),
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: http://127.0.0.1:9999/v1
      apiKey: sk-x
  slots:
    chat: { provider: main, model: m }
    vision: { provider: main, model: m }
store:
  dataDir: ${path.join(temp.dir, 'shared-bot', 'data')}
`,
        'utf8',
      );
      const conflictInitIo = createMemoryIo();
      const conflictInitCode = await runCli(
        ['init-bot', path.join(temp.dir, 'shared-bot')],
        conflictInitIo.io,
      );
      expect(conflictInitCode).toBe(0);
      expect(conflictInitIo.stdout.join('\n')).toContain('已被其他 bot 配置引用');
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});
