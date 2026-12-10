import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkEnvironment, formatDoctorReport, isNodeVersionSupported } from '../src/cli/doctor.js';
import { readPackageMetadata, readPackageVersion, runCli, type CliIo } from '../src/cli/index.js';
import { satisfiesSemverRange } from '../src/cli/semver.js';
import { APP_NAME, APP_SLUG, ENV_PREFIX } from '../src/config/index.js';

function createMemoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message: string) => {
        stdout.push(message);
      },
      stderr: (message: string) => {
        stderr.push(message);
      },
    },
  };
}

describe('CLI', () => {
  it('prints help text for --help and default invocation', async () => {
    const helpRun = createMemoryIo();
    const helpCode = await runCli(['--help'], helpRun.io);
    expect(helpCode).toBe(0);
    expect(helpRun.stdout.join('\n')).toContain('用法:');
    expect(helpRun.stdout.join('\n')).toContain('doctor');
    expect(helpRun.stdout.join('\n')).toContain('run');
    expect(helpRun.stdout.join('\n')).toContain('ext');
    expect(helpRun.stdout.join('\n')).toContain('--yes');
    expect(helpRun.stdout.join('\n')).toContain('capture');
    expect(helpRun.stdout.join('\n')).toContain('--ws');
    expect(helpRun.stdout.join('\n')).toContain('--llm');
    expect(helpRun.stdout.join('\n')).toContain('--verbose');
    expect(helpRun.stdout.join('\n')).toContain('@bot');
    expect(helpRun.stdout.join('\n')).toContain('[uid:ID]');
    expect(helpRun.stdout.join('\n')).toContain('[reply:#编号]');
    expect(helpRun.stderr).toEqual([]);

    const emptyRun = createMemoryIo();
    const emptyCode = await runCli([], emptyRun.io);
    expect(emptyCode).toBe(0);
    expect(emptyRun.stdout).toEqual(helpRun.stdout);
  });

  it('prints exact package.json version (never 0.0.0) and matches APP_SLUG / APP_NAME for --version and -v', async () => {
    const rawPkg = JSON.parse(readFileSync('package.json', 'utf8')) as {
      name: string;
      version: string;
      bin: Record<string, string>;
    };
    expect(rawPkg.name).toBe(APP_SLUG);
    expect(Object.keys(rawPkg.bin)).toEqual([APP_SLUG]);

    const version = readPackageVersion();
    expect(version).toBe(rawPkg.version);
    expect(version).not.toBe('0.0.0');

    const longRun = createMemoryIo();
    const longCode = await runCli(['--version'], longRun.io);
    expect(longCode).toBe(0);
    expect(longRun.stdout).toEqual([`${APP_NAME} v${version}`]);
    expect(longRun.stdout[0]?.startsWith(APP_NAME)).toBe(true);

    const shortRun = createMemoryIo();
    const shortCode = await runCli(['-v'], shortRun.io);
    expect(shortCode).toBe(0);
    expect(shortRun.stdout).toEqual([`${APP_NAME} v${version}`]);
  });

  it('reads UTF-8 BOM-prefixed package.json and throws on missing/invalid metadata instead of returning 0.0.0', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-pkg-`));
    try {
      const bomPkgPath = path.join(dir, 'package.json');
      writeFileSync(
        bomPkgPath,
        '\uFEFF{"name":"custom-app","version":"1.2.3","engines":{"node":"^24.0.0 || >=26.0.0"}}',
        'utf8',
      );
      expect(readPackageMetadata(bomPkgPath)).toEqual({
        name: 'custom-app',
        version: '1.2.3',
        nodeEngineRange: '^24.0.0 || >=26.0.0',
      });
      expect(readPackageVersion(bomPkgPath)).toBe('1.2.3');

      const missingPath = path.join(dir, 'missing.json');
      expect(() => readPackageVersion(missingPath)).toThrow();

      const badVersionPath = path.join(dir, 'bad-version.json');
      writeFileSync(badVersionPath, '{"name":"x","engines":{"node":">=24"}}', 'utf8');
      expect(() => readPackageVersion(badVersionPath)).toThrow('Missing valid "version"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs doctor subcommand without config and returns non-zero exit code with diagnostics', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-cli-nocfg-`));
    const previousCwd = process.cwd();
    const configEnvKey = `${ENV_PREFIX}CONFIG`;
    const previousEnv = {
      [configEnvKey]: process.env[configEnvKey],
      HOME: process.env['HOME'],
      XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
      XDG_DATA_HOME: process.env['XDG_DATA_HOME'],
    };

    try {
      process.chdir(dir);
      delete process.env[configEnvKey];
      process.env['HOME'] = dir;
      process.env['XDG_CONFIG_HOME'] = path.join(dir, '.config');
      process.env['XDG_DATA_HOME'] = path.join(dir, '.local', 'share');

      const { io, stdout, stderr } = createMemoryIo();
      const exitCode = await runCli(['doctor'], io);
      const output = stdout.join('\n');

      expect(exitCode).toBe(1);
      expect(stderr).toEqual([]);
      expect(output).toContain(process.version);
      expect(output).toContain(`${process.platform} (${process.arch})`);
      expect(output).toContain('node:sqlite: 可用');
      expect(output).toContain('SQLite FTS5: 可用');
      expect(output).toContain('配置文件与校验: 失败');
    } finally {
      process.chdir(previousCwd);
      for (const [key, value] of Object.entries(previousEnv)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns non-zero exit code for unknown subcommands and invalid flags', async () => {
    const unknownCmd = createMemoryIo();
    expect(await runCli(['unknown-cmd'], unknownCmd.io)).toBe(1);
    expect(unknownCmd.stderr.join('\n')).toContain('未知子命令');

    const invalidFlag = createMemoryIo();
    expect(await runCli(['--does-not-exist'], invalidFlag.io)).toBe(1);
    expect(invalidFlag.stderr.join('\n')).toContain('参数错误');

    const extraDoctorArg = createMemoryIo();
    expect(await runCli(['doctor', 'extra'], extraDoctorArg.io)).toBe(1);
    expect(extraDoctorArg.stderr.join('\n')).toContain('多余参数');

    const badSimFlagOnDoctor = createMemoryIo();
    expect(await runCli(['doctor', '--script', 'a.jsonl'], badSimFlagOnDoctor.io)).toBe(1);
    expect(badSimFlagOnDoctor.stderr.join('\n')).toContain('不支持');

    const yesOnDoctor = createMemoryIo();
    expect(await runCli(['doctor', '--yes'], yesOnDoctor.io)).toBe(1);
    expect(yesOnDoctor.stderr.join('\n')).toContain('--yes');

    const yesOnStickers = createMemoryIo();
    expect(await runCli(['stickers', 'list', '--yes'], yesOnStickers.io)).toBe(1);
    expect(yesOnStickers.stderr.join('\n')).toContain('仅支持');

    const negativeInterval = createMemoryIo();
    expect(await runCli(['sim', '--interval=-5'], negativeInterval.io)).toBe(1);
    expect(negativeInterval.stderr.join('\n')).toContain('无效的 --interval');

    const nonNumericInterval = createMemoryIo();
    expect(await runCli(['sim', '--interval', 'abc'], nonNumericInterval.io)).toBe(1);
    expect(nonNumericInterval.stderr.join('\n')).toContain('无效的 --interval');

    const configFlagOnSim = createMemoryIo();
    expect(await runCli(['sim', '--config', 'config.yaml'], configFlagOnSim.io)).toBe(1);
    expect(configFlagOnSim.stderr.join('\n')).toContain('不支持 --config');

    const verboseWithoutLlm = createMemoryIo();
    expect(await runCli(['sim', '--verbose'], verboseWithoutLlm.io)).toBe(1);
    expect(verboseWithoutLlm.stderr.join('\n')).toContain('--llm');

    const showContentWithoutVerboseRun = createMemoryIo();
    expect(
      await runCli(
        ['run', '--config', 'config.example.yaml', '--show-content'],
        showContentWithoutVerboseRun.io,
      ),
    ).toBe(1);
    expect(showContentWithoutVerboseRun.stderr.join('\n')).toContain('--verbose');

    const showContentWithoutVerboseSim = createMemoryIo();
    expect(
      await runCli(
        ['sim', '--llm', '--config', 'config.example.yaml', '--show-content'],
        showContentWithoutVerboseSim.io,
      ),
    ).toBe(1);
    expect(showContentWithoutVerboseSim.stderr.join('\n')).toContain('--verbose');

    const showContentOnDoctor = createMemoryIo();
    expect(await runCli(['doctor', '--show-content'], showContentOnDoctor.io)).toBe(1);
    expect(showContentOnDoctor.stderr.join('\n')).toContain('不支持');

    const badRunAdapter = createMemoryIo();
    expect(
      await runCli(
        ['run', '--config', 'config.example.yaml', '--adapter', 'onebot11'],
        badRunAdapter.io,
      ),
    ).toBe(1);
    expect(badRunAdapter.stderr.join('\n')).toContain('仅支持 sim');

    const emptyGroupRun = createMemoryIo();
    expect(await runCli(['run', '--group', ''], emptyGroupRun.io)).toBe(1);
    expect(emptyGroupRun.stderr.join('\n')).toContain('--group');

    const blankGroupSim = createMemoryIo();
    expect(await runCli(['sim', '--group', '   '], blankGroupSim.io)).toBe(1);
    expect(blankGroupSim.stderr.join('\n')).toContain('--group');

    const blankBotNameSim = createMemoryIo();
    expect(await runCli(['sim', '--bot-name', '   '], blankBotNameSim.io)).toBe(1);
    expect(blankBotNameSim.stderr.join('\n')).toContain('--bot-name');

    const overlongBotNameSim = createMemoryIo();
    expect(await runCli(['sim', '--bot-name', 'a'.repeat(33)], overlongBotNameSim.io)).toBe(1);
    expect(overlongBotNameSim.stderr.join('\n')).toContain('--bot-name');

    const controlOnlyBotNameSim = createMemoryIo();
    expect(
      await runCli(['sim', '--bot-name', '\n\r\t\u0007\u200B'], controlOnlyBotNameSim.io),
    ).toBe(1);
    expect(controlOnlyBotNameSim.stderr.join('\n')).toContain('--bot-name');

    const botNameOnRun = createMemoryIo();
    expect(
      await runCli(['run', '--config', 'config.example.yaml', '--bot-name', 'X'], botNameOnRun.io),
    ).toBe(1);
    expect(botNameOnRun.stderr.join('\n')).toContain('--bot-name');
  });
});

describe('doctor helpers and npm semver range matching', () => {
  it('validates Node.js versions against package.json engines.node with npm prerelease semantics', () => {
    const { nodeEngineRange } = readPackageMetadata();
    expect(isNodeVersionSupported('v24.0.0')).toBe(true);
    expect(isNodeVersionSupported('v24.15.0')).toBe(true);
    expect(isNodeVersionSupported('v26.0.0')).toBe(true);
    expect(isNodeVersionSupported('v26.14.0')).toBe(true);
    expect(isNodeVersionSupported('v27.0.0')).toBe(true);

    // Unsupported majors and prereleases must evaluate false
    expect(isNodeVersionSupported('v22.23.4')).toBe(false);
    expect(isNodeVersionSupported('v23.11.0')).toBe(false);
    expect(isNodeVersionSupported('v25.0.0')).toBe(false);
    expect(isNodeVersionSupported('v25.9.0')).toBe(false);
    expect(isNodeVersionSupported('24.0.0-rc.1')).toBe(false);
    expect(isNodeVersionSupported('24.1.0-alpha.1')).toBe(false);
    expect(isNodeVersionSupported('26.0.0-rc.1')).toBe(false);
    expect(isNodeVersionSupported('27.0.0-alpha.1')).toBe(false);
    expect(isNodeVersionSupported('invalid')).toBe(false);

    // Prerelease matches only when range explicitly targets the same [M, m, p] with prerelease
    expect(satisfiesSemverRange('24.0.0-rc.2', '>=24.0.0-rc.1 <25.0.0')).toBe(true);
    expect(satisfiesSemverRange('24.0.0-rc.0', '>=24.0.0-rc.1 <25.0.0')).toBe(false);
    expect(nodeEngineRange.length).toBeGreaterThan(0);
  });

  it('checks environment and formats unavailable diagnostics cleanly', async () => {
    const env = await checkEnvironment();
    expect(env.sqliteAvailable).toBe(true);
    expect(env.fts5Available).toBe(true);

    const report = formatDoctorReport({
      nodeVersion: 'v22.23.4',
      requiredNodeRange: env.requiredNodeRange,
      nodeVersionSupported: false,
      platform: 'win32',
      arch: 'x64',
      sqliteAvailable: false,
      sqliteVersion: null,
      sqliteError: 'module disabled',
      fts5Available: false,
      fts5Error: 'skipped',
    });

    expect(report).toContain('不满足要求');
    expect(report).toContain('win32 (x64)');
    expect(report).toContain('node:sqlite: 不可用 (module disabled)');
    expect(report).toContain('SQLite FTS5: 不可用 (skipped)');
  });
});
