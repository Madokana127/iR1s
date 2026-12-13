import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { APP_NAME, APP_SLUG, ENV_PREFIX } from '../src/config/constants.js';

const SAFE_KEYS =
  'PATH Path LANG LC_ALL LC_CTYPE TERM TZ SystemRoot SYSTEMROOT ComSpec COMSPEC PATHEXT WINDIR windir OS PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS'.split(
    ' ',
  );
const BLOCKED = [ENV_PREFIX, 'OPENAI_', 'ANTHROPIC_', 'DEEPSEEK_', 'TAVILY_', 'QQBOT_'];
const sha256 = (filePath: string): string =>
  createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

function readJson(file: string): Record<string, unknown> {
  const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Invalid JSON: ${file}`);
  }
  return raw as Record<string, unknown>;
}

function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  win = false,
): string {
  const quote = (argument: string): string => {
    if (/[\r\n\0"%!]/.test(argument)) throw new Error(`Unsupported char in arg: ${argument}`);
    return `"${argument}"`;
  };
  const finalCmd = win ? (process.env['ComSpec'] ?? process.env['COMSPEC'] ?? 'cmd.exe') : cmd;
  const finalArgs = win
    ? ['/d', '/s', '/c', `"${[cmd, ...args].map(quote).join(' ')}"`]
    : [...args];
  const res = spawnSync(finalCmd, finalArgs, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    ...(win ? { windowsVerbatimArguments: true } : {}),
  });
  if (res.error) throw res.error;
  if ((res.status ?? 1) !== 0) {
    throw new Error(`[${cmd}] exit ${res.status ?? 1}: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout ?? '';
}

function buildIsolatedEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: homeDir, USERPROFILE: homeDir };
  for (const key of SAFE_KEYS) if (process.env[key] !== undefined) env[key] = process.env[key];
  for (const key of 'APPDATA LOCALAPPDATA XDG_CONFIG_HOME XDG_DATA_HOME XDG_CACHE_HOME XDG_STATE_HOME'.split(
    ' ',
  )) {
    const dir = path.join(homeDir, key.toLowerCase());
    fs.mkdirSync(dir, { recursive: true });
    env[key] = dir;
  }
  const tmpDir = path.join(homeDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  env['TMPDIR'] = env['TMP'] = env['TEMP'] = tmpDir;
  return env;
}

function main(): number {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: { offline: { type: 'boolean', default: false } },
    allowPositionals: true,
    strict: true,
  });
  const arg = positionals[0]?.trim();
  if (positionals.length !== 1 || !arg || !arg.endsWith('.tgz')) {
    console.error(`用法: npx tsx scripts/smoke-package.ts <${APP_SLUG}-<version>.tgz> [--offline]`);
    return 1;
  }
  const archivePath = path.resolve(process.cwd(), arg);
  if (!fs.existsSync(archivePath) || !fs.statSync(archivePath).isFile()) {
    console.error(`包不存在: ${archivePath}`);
    return 1;
  }
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const repoPkg = readJson(path.join(repoRoot, 'package.json'));
  const version = repoPkg['version'];
  if (repoPkg['name'] !== APP_SLUG || typeof version !== 'string') {
    throw new Error('仓库 package.json 缺少有效的 name 或 version');
  }
  const archiveName = path.basename(archivePath);
  if (archiveName !== `${APP_SLUG}-${version}.tgz`) {
    throw new Error(`包文件名 ${archiveName} 与版本 ${version} 不一致`);
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG} smoke `));
  const [sourceDir, installDir, homeDir] = ['package source', 'local install', 'isolated home'].map(
    (dirName) => path.join(tempRoot, dirName),
  ) as [string, string, string];
  try {
    for (const directory of [sourceDir, installDir, homeDir]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    const copied = path.join(sourceDir, archiveName);
    fs.copyFileSync(archivePath, copied);
    const origHash = sha256(archivePath);
    if (sha256(copied) !== origHash) throw new Error('复制归档后 SHA-256 不一致');

    const installEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key, value]) => {
        const upperKey = key.toUpperCase();
        return (
          value !== undefined &&
          upperKey !== 'NODE_OPTIONS' &&
          !BLOCKED.some((prefix) => upperKey.startsWith(prefix))
        );
      }),
    );
    const installArgs = [
      ...'install --prefix'.split(' '),
      installDir,
      ...'--no-save --no-audit --no-fund --ignore-scripts'.split(' '),
      values.offline ? '--offline' : '--prefer-offline',
      copied,
    ];
    const npmExec = process.env['npm_execpath']?.trim();
    if (npmExec && npmExec.endsWith('npm-cli.js') && fs.existsSync(npmExec)) {
      run(process.execPath, [npmExec, ...installArgs], installDir, installEnv);
    } else if (process.platform === 'win32') {
      run('npm.cmd', installArgs, installDir, installEnv, true);
    } else {
      run('npm', installArgs, installDir, installEnv);
    }

    const pkgDir = path.join(installDir, 'node_modules', APP_SLUG);
    if (!fs.existsSync(pkgDir) || fs.lstatSync(pkgDir).isSymbolicLink()) {
      throw new Error(`安装目录缺失或为软链接: ${pkgDir}`);
    }
    const installedPkg = readJson(path.join(pkgDir, 'package.json'));
    if (installedPkg['name'] !== APP_SLUG || installedPkg['version'] !== version) {
      throw new Error(`已安装版本异常: ${JSON.stringify(installedPkg)}`);
    }

    const cliEnv = buildIsolatedEnv(homeDir);
    const runBin = (args: readonly string[]): string =>
      process.platform === 'win32'
        ? run(`.\\node_modules\\.bin\\${APP_SLUG}.cmd`, args, installDir, cliEnv, true)
        : run(path.join(installDir, 'node_modules', '.bin', APP_SLUG), args, installDir, cliEnv);

    if (runBin(['--version']).trim() !== `${APP_NAME} v${version}`)
      throw new Error('--version 不匹配');
    const helpOut = runBin(['--help']);
    for (const cmd of [
      APP_SLUG,
      ...'doctor run init-bot sim qqbot-probe ext memory stickers db'.split(' '),
    ]) {
      if (!helpOut.includes(cmd)) throw new Error(`--help 缺少 ${cmd}`);
    }
    const simOut = runBin([
      'sim',
      '--script',
      path.join('node_modules', APP_SLUG, 'examples', 'sim-demo.jsonl'),
    ]);
    const replies = simOut.match(/收到 .+ 的消息/g) ?? [];
    if (!simOut.includes('[sim] 剧本回放完成') || replies.length !== 3) {
      throw new Error(`sim 回放异常 (replies=${replies.length}):\n${simOut}`);
    }
    runBin(['init-bot', 'demo bot']);
    for (const name of 'config.yaml persona.md extensions.yaml data secrets'.split(' ')) {
      if (!fs.existsSync(path.join(installDir, 'demo bot', name))) throw new Error(`缺少 ${name}`);
    }
    console.log(`[smoke-package] 通过 | ${archiveName} | SHA256=${origHash} | ${process.platform}`);
    return 0;
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

try {
  process.exitCode = main();
} catch (error: unknown) {
  console.error(`[smoke-package] 失败: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
