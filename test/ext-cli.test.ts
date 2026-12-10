import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runExtCommand, type ExtCommandOptions } from '../src/cli/ext.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { APP_SLUG } from '../src/config/index.js';
import {
  parseExtensionManifestJson,
  type BuiltinExtensionsTable,
} from '../src/extensions/index.js';
import { SqliteStore, acquireDataDirLock } from '../src/store/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-ext-cli-`));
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

function createBotWithConfig(params: {
  readonly botDir: string;
  readonly adapter?: 'sim' | 'qqbot';
  readonly extensionsYaml?: string;
}): void {
  mkdirSync(path.join(params.botDir, 'data'), { recursive: true });
  const adapter = params.adapter ?? 'sim';
  const qqbotSection =
    adapter === 'qqbot'
      ? `
qqbot:
  enabled: true
  appId: "APP_EXT_TEST"
  secretEnv: "QQBOT_TEST_SECRET"
`
      : '';
  writeFileSync(
    path.join(params.botDir, 'config.yaml'),
    `
adapter: ${adapter}
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: http://127.0.0.1:9999/v1
      apiKey: sk-ext-cli-test
  slots:
    chat:
      provider: local
      model: m1
    vision:
      provider: local
      model: m1
groups:
  allowlist:
    - "10001"
${qqbotSection}
`,
    'utf8',
  );
  if (params.extensionsYaml !== undefined) {
    writeFileSync(path.join(params.botDir, 'extensions.yaml'), params.extensionsYaml, 'utf8');
  }
}

function makeManifest(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    name: 'weather-kit',
    version: '1.0.0',
    description: '查询城市天气预报',
    tools: [
      {
        name: 'forecast',
        description: '查询指定城市的天气情况',
        parameters: {
          type: 'object',
          properties: {
            city: { type: 'string', minLength: 1, maxLength: 50 },
            days: { type: 'integer', minimum: 1, maximum: 7 },
          },
          required: ['city'],
          additionalProperties: false,
        },
        timeoutMs: 4000,
        maxResultBytes: 2048,
        maxCallsPerMinute: 4,
      },
    ],
    permissions: {
      network: { domains: ['api.weather.example'] },
      chatContext: { maxMessages: 3 },
      fsWrite: false,
    },
    runtime: {
      kind: 'node',
      command: 'node',
      args: ['dist/index.js'],
    },
    ...overrides,
  };
}

function writeManifestDir(dir: string, obj: Record<string, unknown>): string {
  mkdirSync(dir, { recursive: true });
  const json = JSON.stringify(obj, null, 2);
  writeFileSync(path.join(dir, 'manifest.json'), json, 'utf8');
  const parsed = parseExtensionManifestJson(json);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.manifestHash;
}

async function execExt(options: ExtCommandOptions): Promise<{
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
  readonly output: string;
  readonly errorOutput: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runExtCommand({
    ...options,
    info: (line) => out.push(line),
    errorOut: (line) => err.push(line),
  });
  return {
    code,
    out,
    err,
    output: out.join('\n'),
    errorOutput: err.join('\n'),
  };
}

describe('ir1s ext CLI command', () => {
  it('handles empty extensions.yaml and missing --bot / invalid CLI arguments properly', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'empty-bot');
      createBotWithConfig({ botDir, extensionsYaml: '# empty extensions\n' });

      // Empty extensions.yaml -> 暂无扩展, exit 0
      const emptyRes = await runCli(
        ['ext', 'list', '--bot', botDir],
        (() => {
          const m = createMemoryIo();
          return {
            stdout: (l) => m.stdout.push(l),
            stderr: (l) => m.stderr.push(l),
          };
        })(),
      );
      expect(emptyRes).toBe(0);

      const listIo = createMemoryIo();
      expect(await runCli(['ext', 'list', '--bot', botDir], listIo.io)).toBe(0);
      expect(listIo.stdout.join('\n')).toContain('暂无扩展');
      expect(listIo.stderr).toEqual([]);

      // Missing --bot on every subcommand
      for (const argv of [
        ['ext', 'list'],
        ['ext', 'show', 'foo'],
        ['ext', 'approve', 'foo'],
        ['ext', 'revoke', 'foo'],
      ]) {
        const ioWrap = createMemoryIo();
        expect(await runCli(argv, ioWrap.io), argv.join(' ')).toBe(1);
        expect(ioWrap.stderr.join('\n')).toContain('--bot');
      }

      // --bot with --config (-c) is rejected
      const bothIo = createMemoryIo();
      expect(
        await runCli(
          ['ext', 'list', '--bot', botDir, '-c', path.join(botDir, 'config.yaml')],
          bothIo.io,
        ),
      ).toBe(1);
      expect(bothIo.stderr.join('\n')).toContain('不能同时指定');

      // -c alone without --bot is rejected
      const configOnlyIo = createMemoryIo();
      expect(
        await runCli(['ext', 'list', '-c', path.join(botDir, 'config.yaml')], configOnlyIo.io),
      ).toBe(1);
      expect(configOnlyIo.stderr.join('\n').length).toBeGreaterThan(0);

      // Extra args rejected
      const extraListIo = createMemoryIo();
      expect(await runCli(['ext', 'list', 'extra', '--bot', botDir], extraListIo.io)).toBe(1);
      expect(extraListIo.stderr.join('\n')).toContain('多余参数');

      const extraShowIo = createMemoryIo();
      expect(await runCli(['ext', 'show', 'a', 'b', '--bot', botDir], extraShowIo.io)).toBe(1);
      expect(extraShowIo.stderr.join('\n')).toContain('用法');

      const extraApproveIo = createMemoryIo();
      expect(await runCli(['ext', 'approve', 'a', 'b', '--bot', botDir], extraApproveIo.io)).toBe(
        1,
      );
      expect(extraApproveIo.stderr.join('\n')).toContain('用法');

      const extraRevokeIo = createMemoryIo();
      expect(await runCli(['ext', 'revoke', 'a', 'b', '--bot', botDir], extraRevokeIo.io)).toBe(1);
      expect(extraRevokeIo.stderr.join('\n')).toContain('用法');

      // --yes rejected on non-approve ext subcommands
      for (const sub of [
        ['ext', 'list', '--yes', '--bot', botDir],
        ['ext', 'show', 'a', '--yes', '--bot', botDir],
        ['ext', 'revoke', 'a', '--yes', '--bot', botDir],
      ]) {
        const ioWrap = createMemoryIo();
        expect(await runCli(sub, ioWrap.io), sub.join(' ')).toBe(1);
        expect(ioWrap.stderr.join('\n')).toContain('--yes');
      }

      // Unrelated flags rejected on ext
      for (const bad of [
        ['ext', 'list', '--bot', botDir, '--force'],
        ['ext', 'list', '--bot', botDir, '--online'],
        ['ext', 'list', '--bot', botDir, '--llm'],
      ]) {
        const ioWrap = createMemoryIo();
        expect(await runCli(bad, ioWrap.io), bad.join(' ')).toBe(1);
        expect(ioWrap.stderr.join('\n')).toContain('仅支持');
      }

      // Unknown subcommand & unknown extension id
      const badSubIo = createMemoryIo();
      expect(await runCli(['ext', 'unknown', '--bot', botDir], badSubIo.io)).toBe(1);
      expect(badSubIo.stderr.join('\n')).toContain('用法');

      const missingShowIo = createMemoryIo();
      expect(await runCli(['ext', 'show', 'nope', '--bot', botDir], missingShowIo.io)).toBe(1);
      expect(missingShowIo.stderr.join('\n')).toContain('未找到');

      const missingApproveIo = createMemoryIo();
      expect(
        await runCli(['ext', 'approve', 'nope', '--yes', '--bot', botDir], missingApproveIo.io),
      ).toBe(1);
      expect(missingApproveIo.stderr.join('\n')).toContain('未找到');
    } finally {
      temp.cleanup();
    }
  });

  it('lists all 7 statuses plus YAML per-entry errors, and handles fatal YAML or unreadable DB errors', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-seven');
      const approvedHash = writeManifestDir(
        path.join(botDir, 'exts', 'ext-approved'),
        makeManifest({ name: 'ext-approved', version: '2.1.0' }),
      );
      writeManifestDir(
        path.join(botDir, 'exts', 'ext-unapproved'),
        makeManifest({ name: 'ext-unapproved', version: '0.5.0' }),
      );
      const oldChangedHash = writeManifestDir(
        path.join(botDir, 'exts', 'ext-changed'),
        makeManifest({ name: 'ext-changed', version: '1.0.0', description: '旧版本' }),
      );
      writeManifestDir(
        path.join(botDir, 'exts', 'ext-disabled'),
        makeManifest({ name: 'ext-disabled', version: '1.1.0' }),
      );
      mkdirSync(path.join(botDir, 'exts', 'ext-broken'), { recursive: true });

      const dbPath = path.join(botDir, 'data', `${APP_SLUG}.db`);
      const store = await SqliteStore.open({ path: dbPath });
      await store.recordExtensionApproval({
        extensionId: 'ext-approved',
        manifestHash: approvedHash,
        approvedAt: 1_765_000_000_000,
      });
      await store.recordExtensionApproval({
        extensionId: 'ext-changed',
        manifestHash: oldChangedHash,
        approvedAt: 1_765_000_001_000,
      });
      await store.close();

      // Update ext-changed manifest so it becomes hash_changed
      const newChangedHash = writeManifestDir(
        path.join(botDir, 'exts', 'ext-changed'),
        makeManifest({ name: 'ext-changed', version: '1.0.1', description: '新版本' }),
      );
      expect(newChangedHash).not.toBe(oldChangedHash);

      const secretEnvValue = 'ENV_SECRET_MUST_NOT_LEAK_777';
      createBotWithConfig({
        botDir,
        adapter: 'qqbot',
        extensionsYaml: `
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: unknown-b
    source: builtin
    groups: all
  - id: ext-approved
    source: path:./exts/ext-approved
    groups:
      - "GROUP_1"
    env:
      MY_KEY: "${secretEnvValue}"
  - id: ext-unapproved
    source: path:./exts/ext-unapproved
    groups: all
  - id: ext-changed
    source: path:./exts/ext-changed
    groups: all
  - id: ext-broken
    source: path:./exts/ext-broken
    groups: all
  - id: ext-disabled
    source: path:./exts/ext-disabled
    enabled: false
    groups: all
  - id: bad-missing-groups
    source: builtin
`,
      });

      const builtins: BuiltinExtensionsTable = {
        translate: { description: '内置翻译工具' },
      };

      const res = await execExt({ action: 'list', botDir, builtins });
      expect(res.code).toBe(0);
      expect(res.err).toEqual([]);

      // Table columns & all 7 Chinese status labels
      expect(res.output).toContain('id');
      expect(res.output).toContain('来源');
      expect(res.output).toContain('启用');
      expect(res.output).toContain('群');
      expect(res.output).toContain('状态');
      expect(res.output).toContain('版本');
      expect(res.output).toContain('哈希前 12 位');

      expect(res.output).toContain('内置');
      expect(res.output).toContain('未知内置扩展');
      expect(res.output).toContain('已确认');
      expect(res.output).toContain('未确认');
      expect(res.output).toContain('清单已变更需重新确认');
      expect(res.output).toContain('清单错误');
      expect(res.output).toContain('已禁用');
      expect(res.output).toContain('qqbot:GROUP_1');
      expect(res.output).toContain(approvedHash.slice(0, 12));
      expect(res.output).toContain(newChangedHash.slice(0, 12));
      expect(res.output).toContain('配置条目错误:');
      expect(res.output).toContain('bad-missing-groups');
      expect(res.output).not.toContain(secretEnvValue);

      // Fatal YAML parse error -> exit 1
      const fatalBotDir = path.join(temp.dir, 'bot-fatal-yaml');
      createBotWithConfig({ botDir: fatalBotDir, extensionsYaml: '- not-an-object-root\n' });
      const fatalRes = await execExt({ action: 'list', botDir: fatalBotDir });
      expect(fatalRes.code).toBe(1);
      expect(fatalRes.errorOutput).toContain('extensions.yaml 解析失败');

      // Unreadable / corrupt DB -> reports 无法读取确认记录 and exits 1 (does not pretend unapproved)
      writeFileSync(dbPath, 'corrupt-db-bytes', 'utf8');
      const corruptListRes = await execExt({ action: 'list', botDir, builtins });
      expect(corruptListRes.code).toBe(1);
      expect(corruptListRes.errorOutput).toContain('无法读取确认记录');
      expect(corruptListRes.output).not.toContain('未确认');
    } finally {
      temp.cleanup();
    }
  });

  it('shows detailed manifest info, normalizes groups, shows hash_changed rows, never prints env values, and sanitizes hostile text', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-show');
      const envSecretVal = 'SUPER_SECRET_ENV_VALUE_XYZ_999';
      const hostileDesc = '正常描述\n[已确认] fake\u001b[31mRED';

      const oldHash = writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({ name: 'weather-kit', version: '1.0.0', description: '旧描述' }),
      );
      const dbPath = path.join(botDir, 'data', `${APP_SLUG}.db`);
      const store = await SqliteStore.open({ path: dbPath });
      await store.recordExtensionApproval({
        extensionId: 'weather-kit',
        manifestHash: oldHash,
        approvedAt: 1_765_000_000_000,
      });
      await store.close();

      // Update manifest with hostile tool description -> hash_changed + ANSI/newline injection attempt
      const newHash = writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({
          name: 'weather-kit',
          version: '2.0.0',
          description: hostileDesc,
          tools: [
            {
              name: 'forecast',
              description: hostileDesc,
              parameters: {
                type: 'object',
                properties: {
                  city: { type: 'string' },
                  days: { type: 'integer' },
                },
                required: ['city'],
              },
              timeoutMs: 3000,
              maxResultBytes: 1024,
              maxCallsPerMinute: 3,
            },
          ],
        }),
      );

      createBotWithConfig({
        botDir,
        adapter: 'qqbot',
        extensionsYaml: `
extensions:
  - id: weather-kit
    source: path:./exts/weather-kit
    groups:
      - "GROUP_OPENID_1"
    env:
      WEATHER_API_TOKEN: "${envSecretVal}"
`,
      });

      const showRes = await execExt({ action: 'show', id: 'weather-kit', botDir });
      expect(showRes.code).toBe(0);
      expect(showRes.err).toEqual([]);

      expect(showRes.output).toContain('weather-kit__forecast');
      expect(showRes.output).toContain('清单已变更需重新确认');
      expect(showRes.output).toContain('GROUP_OPENID_1');
      expect(showRes.output).toContain('qqbot:GROUP_OPENID_1');
      expect(showRes.output).toContain('city: string (必填)');
      expect(showRes.output).toContain('days: integer (可选)');
      expect(showRes.output).toContain('api.weather.example');
      expect(showRes.output).toContain('chatContext.maxMessages: 3');
      expect(showRes.output).toContain('fsWrite: false');
      expect(showRes.output).toContain('WEATHER_API_TOKEN');
      expect(showRes.output).toContain(newHash);
      expect(showRes.output).toContain(oldHash);
      expect(showRes.output).toContain(new Date(1_765_000_000_000).toISOString());
      expect(showRes.output).toContain('关于权限声明');
      expect(showRes.output).toContain('M4-1 注册表');
      expect(showRes.output).toContain('环境变量：只传 extensions.yaml 中该条目的 env');
      expect(showRes.output).toContain('本机实际限制');
      expect(showRes.output).toContain('启动会被拒绝：');

      // Must NEVER print env values
      expect(showRes.output).not.toContain(envSecretVal);

      // Must strip ESC / ANSI and prevent fake line injection
      expect(showRes.output).not.toContain('\u001b');
      expect(showRes.output).not.toContain('\x1b[31m');
      for (const line of showRes.out) {
        expect(line.trimStart().startsWith('[已确认]')).toBe(false);
      }

      // Unreadable DB -> show fails cleanly without pretending unapproved
      writeFileSync(dbPath, 'corrupt-db', 'utf8');
      const unreadableShow = await execExt({ action: 'show', id: 'weather-kit', botDir });
      expect(unreadableShow.code).toBe(1);
      expect(unreadableShow.errorOutput).toContain('无法读取确认记录');
    } finally {
      temp.cleanup();
    }
  });

  it('shows the limits enforced on this host and keeps the launch preflight read-only', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'limits-bot');
      createBotWithConfig({
        botDir,
        extensionsYaml: `
extensions:
  - id: weather-kit
    source: path:./exts/weather-kit
    groups: all
  - id: blocked-kit
    source: path:./exts/blocked-kit
    groups: all
`,
      });

      const okDir = path.join(botDir, 'exts', 'weather-kit');
      writeManifestDir(
        okDir,
        makeManifest({
          runtime: { kind: 'node', command: 'node', args: ['server.js'] },
        }),
      );
      writeFileSync(path.join(okDir, 'server.js'), '// entry\n', 'utf8');

      const blockedDir = path.join(botDir, 'exts', 'blocked-kit');
      writeManifestDir(
        blockedDir,
        makeManifest({
          name: 'blocked-kit',
          runtime: { kind: 'node', command: 'sh', args: ['server.js'] },
        }),
      );

      const okShow = await execExt({ action: 'show', id: 'weather-kit', botDir });
      expect(okShow.code).toBe(0);
      expect(okShow.output).toContain('本机实际限制');
      expect(okShow.output).toContain('已启用 Node --permission');
      expect(okShow.output).not.toContain('启动会被拒绝');

      const blockedShow = await execExt({ action: 'show', id: 'blocked-kit', botDir });
      expect(blockedShow.code).toBe(0);
      expect(blockedShow.output).toContain('本机实际限制');
      expect(blockedShow.output).toContain('启动会被拒绝：');
      expect(blockedShow.output).toContain('runtime.command');

      // Preflight must not create the work directory tree.
      expect(existsSync(path.join(botDir, 'data', 'extensions'))).toBe(false);

      const approveRes = await execExt({
        action: 'approve',
        id: 'blocked-kit',
        botDir,
        yes: true,
        now: () => 1_765_000_000_000,
      });
      expect(approveRes.code).toBe(0);
      expect(approveRes.output).toContain('启动会被拒绝：');
      expect(approveRes.output).toContain('仍会写入');
      expect(approveRes.output).toContain('已确认扩展 "blocked-kit"');
      expect(existsSync(path.join(botDir, 'data', 'extensions'))).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('approves interactively and non-interactively, handles Node 24 warning, manifest edits, disabled pre-approval, builtin, and revoke', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-approve');
      const envSecretVal = 'SECRET_SHOULD_NOT_APPEAR_APPROVE';
      const initialHash = writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({
          name: 'weather-kit',
          permissions: { network: 'none', chatContext: { maxMessages: 0 }, fsWrite: false },
        }),
      );
      const disabledHash = writeManifestDir(
        path.join(botDir, 'exts', 'disabled-kit'),
        makeManifest({ name: 'disabled-kit' }),
      );
      mkdirSync(path.join(botDir, 'exts', 'broken-kit'), { recursive: true });

      createBotWithConfig({
        botDir,
        extensionsYaml: `
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: weather-kit
    source: path:./exts/weather-kit
    groups:
      - "10001"
    env:
      MY_ENV_KEY: "${envSecretVal}"
  - id: disabled-kit
    source: path:./exts/disabled-kit
    enabled: false
    groups: all
  - id: broken-kit
    source: path:./exts/broken-kit
    groups: all
`,
      });

      // 1) Known builtin (via injected builtins) -> 无需确认, exit 0, records nothing
      const fakeBuiltins: BuiltinExtensionsTable = {
        translate: { description: '内置翻译工具' },
      };
      const builtinRes = await execExt({
        action: 'approve',
        id: 'translate',
        botDir,
        yes: true,
        builtins: fakeBuiltins,
      });
      expect(builtinRes.code).toBe(0);
      expect(builtinRes.output).toContain('内置扩展 "translate" 无需确认');

      // 1b) Default table now ships translate -> still 无需确认, exit 0
      const defaultBuiltinApprove = await execExt({
        action: 'approve',
        id: 'translate',
        botDir,
        yes: true,
      });
      expect(defaultBuiltinApprove.code).toBe(0);
      expect(defaultBuiltinApprove.output).toContain('内置扩展 "translate" 无需确认');

      // 1c) Injected empty table -> unknown builtin, exit 1, records nothing
      const emptyBuiltinApprove = await execExt({
        action: 'approve',
        id: 'translate',
        botDir,
        yes: true,
        builtins: {},
      });
      expect(emptyBuiltinApprove.code).toBe(1);
      expect(emptyBuiltinApprove.errorOutput).toContain('未知内置扩展 "translate"');
      expect(emptyBuiltinApprove.errorOutput).toContain('M4-4');

      const typoBuiltinRes = await execExt({
        action: 'approve',
        id: 'translate',
        botDir,
        yes: true,
        builtins: { other: { description: '其他内置扩展' } },
      });
      expect(typoBuiltinRes.code).toBe(1);
      expect(typoBuiltinRes.errorOutput).toContain('未知内置扩展 "translate"');
      expect(typoBuiltinRes.errorOutput).not.toContain('M4-4');

      // 2) Invalid manifest -> exit 1, records nothing
      const brokenRes = await execExt({ action: 'approve', id: 'broken-kit', botDir, yes: true });
      expect(brokenRes.code).toBe(1);
      expect(brokenRes.errorOutput).toContain('清单无效');

      // 3) Non-interactive without --yes -> exit 1, prints summary + --yes requirement, records nothing
      const nonInteractiveNoYes = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        isInteractive: false,
      });
      expect(nonInteractiveNoYes.code).toBe(1);
      expect(nonInteractiveNoYes.errorOutput).toContain('--yes');
      expect(nonInteractiveNoYes.output).toContain('关于权限声明');
      expect(nonInteractiveNoYes.output).toContain('M4-1 注册表');
      expect(nonInteractiveNoYes.output).toContain('本机实际限制');
      expect(nonInteractiveNoYes.output).toContain('启动会被拒绝：');
      expect(nonInteractiveNoYes.output).not.toContain(envSecretVal);

      // 4) Interactive answering 'n' -> exit 1, records nothing
      const declineRes = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        isInteractive: true,
        confirm: () => Promise.resolve(false),
      });
      expect(declineRes.code).toBe(1);
      expect(declineRes.output).toContain('已取消确认');

      // Verify still unapproved in list
      const listBeforeApprove = await execExt({ action: 'list', botDir });
      expect(listBeforeApprove.code).toBe(0);
      expect(listBeforeApprove.output).toContain('未确认');

      // 5) Interactive answering 'Y' via real readline/promises stream + Node 24 warning
      const inputStream = new PassThrough();
      const promptChunks: string[] = [];
      const interactivePromise = execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        isInteractive: true,
        input: inputStream,
        nodeVersion: 'v24.15.0',
        now: () => 1_765_000_010_000,
        promptWrite: (chunk) => {
          promptChunks.push(chunk);
          queueMicrotask(() => inputStream.write('YES\n'));
        },
      });
      const interactiveRes = await interactivePromise;
      expect(interactiveRes.code).toBe(0);
      expect(promptChunks.join('')).toContain('确认启用扩展');
      expect(interactiveRes.output).toContain('关于权限声明');
      expect(interactiveRes.output).toContain('本机实际限制');
      expect(interactiveRes.output).toContain('启动会被拒绝：');
      expect(interactiveRes.output).toContain('低于 v26');
      expect(interactiveRes.output).toContain('已确认扩展 "weather-kit"');
      expect(interactiveRes.output).not.toContain(envSecretVal);

      // 6) Second approve on same manifest hash -> idempotent, says 已确认过，无需重复
      const secondApproveRes = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        yes: true,
        now: () => 1_765_000_020_000,
      });
      expect(secondApproveRes.code).toBe(0);
      expect(secondApproveRes.output).toContain('已确认过，无需重复');

      // 7) Edit manifest -> list shows hash_changed, re-approve keeps old row and records new row
      const editedHash = writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({
          name: 'weather-kit',
          version: '1.1.0',
          permissions: { network: 'none', chatContext: { maxMessages: 0 }, fsWrite: false },
        }),
      );
      expect(editedHash).not.toBe(initialHash);

      const changedListRes = await execExt({ action: 'list', botDir });
      expect(changedListRes.output).toContain('清单已变更需重新确认');

      const reapproveRes = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        yes: true,
        now: () => 1_765_000_030_000,
      });
      expect(reapproveRes.code).toBe(0);
      expect(reapproveRes.output).toContain('清单内容自上次确认后已变更');
      expect(reapproveRes.output).toContain('已确认扩展 "weather-kit"');

      const dbPath = path.join(botDir, 'data', `${APP_SLUG}.db`);
      const checkStore = await SqliteStore.open({ path: dbPath });
      try {
        const rows = await checkStore.listExtensionApprovals('weather-kit');
        expect(rows.map((r) => r.manifestHash)).toEqual([editedHash, initialHash]);
      } finally {
        await checkStore.close();
      }

      // 8) Disabled pre-approval is allowed and notes disabled state
      const disabledApprove = await execExt({
        action: 'approve',
        id: 'disabled-kit',
        botDir,
        yes: true,
        now: () => 1_765_000_040_000,
      });
      expect(disabledApprove.code).toBe(0);
      expect(disabledApprove.output).toContain('禁用状态');
      expect(disabledApprove.output).toContain(disabledHash.slice(0, 12));

      // 9) Revoke removes all rows for weather-kit -> list shows unapproved again
      const revokeRes = await execExt({ action: 'revoke', id: 'weather-kit', botDir });
      expect(revokeRes.code).toBe(0);
      expect(revokeRes.output).toContain('2 条确认记录');

      const listAfterRevoke = await execExt({ action: 'list', botDir });
      expect(listAfterRevoke.code).toBe(0);
      expect(listAfterRevoke.output).toContain('未确认');

      // 10) Revoking unknown / 0-row id exits 0 with clear message
      const revokeZeroRes = await execExt({ action: 'revoke', id: 'never-approved', botDir });
      expect(revokeZeroRes.code).toBe(0);
      expect(revokeZeroRes.output).toContain('没有该扩展的确认记录');

      // 11) Revoking an id removed from extensions.yaml (only in DB) still removes its approval row
      const revokeOrphanRes = await execExt({ action: 'revoke', id: 'disabled-kit', botDir });
      expect(revokeOrphanRes.code).toBe(0);
      expect(revokeOrphanRes.output).toContain('1 条确认记录');
    } finally {
      temp.cleanup();
    }
  });

  it('refuses approve/revoke while data-dir lock is held (with Chinese hint), while list and show still work read-only', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-locked');
      writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({ name: 'weather-kit' }),
      );
      createBotWithConfig({
        botDir,
        extensionsYaml: `
extensions:
  - id: weather-kit
    source: path:./exts/weather-kit
    groups: all
`,
      });

      const lock = await acquireDataDirLock(path.join(botDir, 'data'), {
        heartbeatIntervalMs: 0,
      });
      try {
        // Read-only list & show succeed even while lock is held
        const listWhileLocked = await execExt({ action: 'list', botDir });
        expect(listWhileLocked.code).toBe(0);
        expect(listWhileLocked.output).toContain('weather-kit');
        expect(listWhileLocked.output).toContain('未确认');

        const showWhileLocked = await execExt({ action: 'show', id: 'weather-kit', botDir });
        expect(showWhileLocked.code).toBe(0);
        expect(showWhileLocked.output).toContain('weather-kit__forecast');

        // Write commands approve & revoke fail with DataDirLockError + Chinese stop-bot hint
        const approveWhileLocked = await execExt({
          action: 'approve',
          id: 'weather-kit',
          botDir,
          yes: true,
        });
        expect(approveWhileLocked.code).toBe(1);
        expect(approveWhileLocked.errorOutput).toContain('数据目录已被占用');
        expect(approveWhileLocked.errorOutput).toContain('停止');

        const revokeWhileLocked = await execExt({
          action: 'revoke',
          id: 'weather-kit',
          botDir,
        });
        expect(revokeWhileLocked.code).toBe(1);
        expect(revokeWhileLocked.errorOutput).toContain('数据目录已被占用');
        expect(revokeWhileLocked.errorOutput).toContain('停止');
      } finally {
        await lock.release();
      }
    } finally {
      temp.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'exits 1 quickly without hanging when extensions.yaml is a FIFO',
    { timeout: 1_500 },
    async () => {
      const temp = createTempDir();
      try {
        const botDir = path.join(temp.dir, 'bot-fifo-yaml');
        createBotWithConfig({ botDir });
        execFileSync('mkfifo', [path.join(botDir, 'extensions.yaml')]);

        const res = await execExt({ action: 'list', botDir });
        expect(res.code).toBe(1);
        expect(res.errorOutput).toContain('extensions.yaml 不是普通文件');
      } finally {
        temp.cleanup();
      }
    },
  );

  it('catches SqliteStore.open failures cleanly in approve and revoke without leaking lock or crashing', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-bad-db');
      writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({ name: 'weather-kit' }),
      );
      createBotWithConfig({
        botDir,
        extensionsYaml: `
extensions:
  - id: weather-kit
    source: path:./exts/weather-kit
    groups: all
`,
      });

      const dataDir = path.join(botDir, 'data');
      const dbPath = path.join(dataDir, `${APP_SLUG}.db`);
      const lockPath = path.join(dataDir, `${APP_SLUG}.lock`);

      // 8 bytes of junk in ir1s.db -> both approve --yes and revoke return 1 cleanly and release lock
      writeFileSync(dbPath, 'junk1234', 'utf8');

      const approveJunk = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        yes: true,
      });
      expect(approveJunk.code).toBe(1);
      expect(approveJunk.errorOutput.length).toBeGreaterThan(0);
      expect(approveJunk.errorOutput).not.toContain('\n');
      expect(existsSync(lockPath)).toBe(false);

      const revokeJunk = await execExt({
        action: 'revoke',
        id: 'weather-kit',
        botDir,
      });
      expect(revokeJunk.code).toBe(1);
      expect(revokeJunk.errorOutput).toContain('[ext] 打开数据库失败:');
      expect(revokeJunk.errorOutput).not.toContain('\n');
      expect(existsSync(lockPath)).toBe(false);

      // Remove junk file -> subsequent approve --yes succeeds cleanly
      rmSync(dbPath, { force: true });
      const okAfter = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        yes: true,
        now: () => 1_765_000_050_000,
      });
      expect(okAfter.code).toBe(0);
      expect(okAfter.output).toContain('已确认扩展 "weather-kit"');
      expect(existsSync(lockPath)).toBe(false);

      // Schema-broken SQLite DB where readExtensionApprovalsReadOnly passes (ok:true, [])
      // and SqliteStore.open fails during migration -> approve prints [ext] 打开数据库失败 and releases lock
      rmSync(dbPath, { force: true });
      const brokenSchemaDb = new DatabaseSync(dbPath);
      try {
        brokenSchemaDb.exec('PRAGMA user_version = 2; CREATE TABLE messages (broken INT);');
      } finally {
        brokenSchemaDb.close();
      }
      const approveOpenFail = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        yes: true,
      });
      expect(approveOpenFail.code).toBe(1);
      expect(approveOpenFail.errorOutput).toContain('[ext] 打开数据库失败:');
      expect(approveOpenFail.errorOutput).not.toContain('\n');
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('sanitizes DataDirLockError instanceId control/bidi chars and DB approval hash control chars', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-sanitize-lock-hash');
      const manifestHash = writeManifestDir(
        path.join(botDir, 'exts', 'weather-kit'),
        makeManifest({ name: 'weather-kit' }),
      );
      createBotWithConfig({
        botDir,
        extensionsYaml: `
extensions:
  - id: weather-kit
    source: path:./exts/weather-kit
    groups: all
`,
      });

      const dataDir = path.join(botDir, 'data');
      const dbPath = path.join(dataDir, `${APP_SLUG}.db`);
      const store = await SqliteStore.open({ path: dbPath });
      try {
        await store.recordExtensionApproval({
          extensionId: 'weather-kit',
          manifestHash: '\u001b[31mdeadbeef',
          approvedAt: 1_765_000_000_000,
        });
      } finally {
        await store.close();
      }

      // 4a) ext show sanitizes stored approval hash containing ANSI escape sequence
      const showRes = await execExt({ action: 'show', id: 'weather-kit', botDir });
      expect(showRes.code).toBe(0);
      expect(showRes.output).toContain(manifestHash);
      expect(showRes.output).toContain('deadbeef');
      expect(showRes.output).not.toContain('\u001b');

      // 3) Lock file with ESC CSI, OSC BEL, and RLO U+202E in instanceId
      const lockPath = path.join(dataDir, `${APP_SLUG}.lock`);
      writeFileSync(
        lockPath,
        `${JSON.stringify({
          pid: process.pid,
          instanceId: 'evil\u001b[2J\u001b]0;x\u0007\u202E',
          startedAt: Date.now(),
          platform: process.platform,
        })}\n`,
        'utf8',
      );

      const approveLocked = await execExt({
        action: 'approve',
        id: 'weather-kit',
        botDir,
        yes: true,
      });
      expect(approveLocked.code).toBe(1);
      expect(approveLocked.errorOutput).not.toContain('\u001b');
      expect(approveLocked.errorOutput).not.toContain('\u0007');
      expect(approveLocked.errorOutput).not.toContain('\u202E');
      expect(approveLocked.errorOutput).toContain('数据目录已被占用');
      expect(approveLocked.errorOutput).toContain('停止');

      const revokeLocked = await execExt({
        action: 'revoke',
        id: 'weather-kit',
        botDir,
      });
      expect(revokeLocked.code).toBe(1);
      expect(revokeLocked.errorOutput).not.toContain('\u001b');
      expect(revokeLocked.errorOutput).not.toContain('\u0007');
      expect(revokeLocked.errorOutput).not.toContain('\u202E');
      expect(revokeLocked.errorOutput).toContain('停止');
    } finally {
      temp.cleanup();
    }
  });
});
