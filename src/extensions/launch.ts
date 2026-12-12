import { chmod, mkdir, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseSemver } from '../cli/semver.js';
import { ENV_PREFIX, expandSecretVariants, scrubSecrets } from '../config/index.js';
import { EXTENSION_ID_PATTERN, type ExtensionManifest } from './manifest.js';

export const MAX_EXTENSION_SCAN_ENTRIES = 20_000;

export const FORBIDDEN_EXTENSION_ENV_KEYS: ReadonlySet<string> = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
]);

export const FORBIDDEN_EXTENSION_ENV_PREFIXES: readonly string[] = ['DYLD_'];

const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export interface ExtensionEnforcedRestrictions {
  readonly mode: 'node-permission' | 'none';
  readonly sandboxed: boolean;
  readonly fsReadRestricted: boolean;
  readonly allowedFsRead: readonly string[];
  readonly fsWriteRestricted: boolean;
  readonly allowedFsWrite: readonly string[];
  readonly childProcessBlocked: boolean;
  readonly workerBlocked: boolean;
  readonly nativeAddonsBlocked: boolean;
  readonly networkBlocked: boolean;
  readonly summary: readonly string[];
}

export interface FilterExtensionEnvOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly hostSecretEnvNames?: readonly string[];
  readonly knownSecrets?: readonly string[];
  readonly platform?: NodeJS.Platform;
}

export interface FilterExtensionEnvResult {
  readonly env: Readonly<Record<string, string>>;
  readonly droppedEnvKeys: readonly string[];
}

export interface PrepareExtensionLaunchOptions {
  readonly manifest: ExtensionManifest;
  readonly extensionDir: string;
  readonly dataDir: string;
  readonly botDir?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly hostSecretEnvNames?: readonly string[];
  readonly knownSecrets?: readonly string[];
  readonly nodeVersion?: string;
  readonly nodeExecPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly createWorkDir?: boolean;
}

export type PrepareExtensionLaunchResult =
  | {
      readonly ok: true;
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly cwd: string;
      readonly extensionDir: string;
      readonly workDir: string;
      readonly enforced: ExtensionEnforcedRestrictions;
      readonly droppedEnvKeys: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly droppedEnvKeys: readonly string[];
    };

function selectPathImpl(
  platform: NodeJS.Platform,
  ...samples: readonly (string | undefined)[]
): path.PlatformPath {
  if (process.platform === 'win32') {
    return path.win32;
  }
  if (
    platform === 'win32' &&
    samples.some((s) => s !== undefined && (/^[A-Za-z]:/.test(s) || s.includes('\\')))
  ) {
    return path.win32;
  }
  return path.posix;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function normalizeEnvNameForCompare(name: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? name.toUpperCase() : name;
}

function containsAnySecretVariant(value: string, variants: readonly string[]): boolean {
  for (const variant of variants) {
    if (value.includes(variant)) {
      return true;
    }
  }
  return false;
}

/**
 * Filters `extensions.yaml` entry `env` values so no host secret names, host config
 * overrides (`ENV_PREFIX*`), dynamic linker/Node injection vars, or known secret values
 * are forwarded to extension subprocesses. Returns ONLY key names for dropped entries.
 */
export function filterExtensionEnv(
  options: FilterExtensionEnvOptions = {},
): FilterExtensionEnvResult {
  const platform = options.platform ?? process.platform;
  const rawEnv = options.env ?? {};
  const hostSecretNames = new Set<string>();
  for (const name of options.hostSecretEnvNames ?? []) {
    const trimmed = name.trim();
    if (trimmed.length > 0) {
      hostSecretNames.add(normalizeEnvNameForCompare(trimmed, platform));
    }
  }

  const forbiddenExact = new Set<string>();
  for (const name of FORBIDDEN_EXTENSION_ENV_KEYS) {
    forbiddenExact.add(normalizeEnvNameForCompare(name, platform));
  }

  const forbiddenPrefixes = [ENV_PREFIX, ...FORBIDDEN_EXTENSION_ENV_PREFIXES].map((p) =>
    normalizeEnvNameForCompare(p, platform),
  );

  const secretVariants = expandSecretVariants(options.knownSecrets ?? []);

  const cleanEnv: Record<string, string> = {};
  const droppedEnvKeys: string[] = [];

  for (const key of Object.keys(rawEnv)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) {
      continue;
    }
    const val = rawEnv[key];
    if (typeof val !== 'string' || key.includes('\0') || val.includes('\0')) {
      droppedEnvKeys.push(key);
      continue;
    }

    const cmpKey = normalizeEnvNameForCompare(key, platform);
    const isBlockedByName =
      hostSecretNames.has(cmpKey) ||
      forbiddenExact.has(cmpKey) ||
      forbiddenPrefixes.some((prefix) => cmpKey.startsWith(prefix));

    if (isBlockedByName || containsAnySecretVariant(val, secretVariants)) {
      droppedEnvKeys.push(key);
      continue;
    }

    cleanEnv[key] = val;
  }

  return {
    env: Object.freeze(cleanEnv),
    droppedEnvKeys: Object.freeze(droppedEnvKeys),
  };
}

function comparePaths(
  parentReal: string,
  candidateReal: string,
  pathImpl: path.PlatformPath,
  platform: NodeJS.Platform,
): { readonly same: boolean; readonly inside: boolean } {
  const p = platform === 'win32' ? parentReal.toLowerCase() : parentReal;
  const c = platform === 'win32' ? candidateReal.toLowerCase() : candidateReal;
  const rel = pathImpl.relative(p, c);
  if (rel === '') {
    return { same: true, inside: false };
  }
  const escapes = rel === '..' || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel);
  return { same: false, inside: !escapes };
}

async function resolvePathWithRealAncestor(
  absPath: string,
  pathImpl: path.PlatformPath,
): Promise<string> {
  const normalized = pathImpl.normalize(absPath);
  const tailSegments: string[] = [];
  let cursor = normalized;

  while (true) {
    try {
      const resolved = await realpath(cursor);
      return tailSegments.length === 0
        ? resolved
        : pathImpl.join(resolved, ...tailSegments.reverse());
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      if (code !== 'ENOENT') {
        throw error;
      }
      const parent = pathImpl.dirname(cursor);
      if (parent === cursor) {
        return normalized;
      }
      tailSegments.push(pathImpl.basename(cursor));
      cursor = parent;
    }
  }
}

async function assertExistingDirectory(
  targetPath: string,
  label: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  try {
    const st = await stat(targetPath);
    if (!st.isDirectory()) {
      return { ok: false, reason: `${label} 不是目录` };
    }
    return { ok: true };
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT') {
      return { ok: false, reason: `${label} 不存在` };
    }
    return { ok: false, reason: `无法访问${label} (${code ?? 'IO_ERROR'})` };
  }
}

async function assertNotNonDirectoryIfExists(
  targetPath: string,
  label: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  try {
    const st = await stat(targetPath);
    if (!st.isDirectory()) {
      return { ok: false, reason: `${label} 已存在但不是目录` };
    }
    return { ok: true };
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT') {
      return { ok: true };
    }
    return { ok: false, reason: `无法检查${label} (${code ?? 'IO_ERROR'})` };
  }
}

interface SymlinkScanState {
  entriesSeen: number;
}

/* eslint-disable no-control-regex */
const SINGLE_LINE_UNSAFE_CHARS = /[\u0000-\u001F\u007F]/g;
/* eslint-enable no-control-regex */

function sanitizeRelativeLinkPath(value: string, maxChars = 120): string {
  const singleLine = value.replace(SINGLE_LINE_UNSAFE_CHARS, '?');
  return singleLine.length > maxChars ? `${singleLine.slice(0, maxChars)}…` : singleLine;
}

/**
 * Iteratively walks `rootDir` (never following directory symlinks) and rejects every symbolic
 * link whose realpath escapes `allowedRoots`. Node's permission model matches the *requested*
 * path without resolving symlinks, so an in-tree link to a host file would otherwise grant read
 * access outside `--allow-fs-read`. Failure reasons only carry the link's relative path.
 */
async function assertNoEscapingSymlinks(params: {
  readonly rootDir: string;
  readonly allowedRoots: readonly string[];
  readonly pathImpl: path.PlatformPath;
  readonly platform: NodeJS.Platform;
  readonly label: string;
  readonly state: SymlinkScanState;
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const { rootDir, allowedRoots, pathImpl, platform, label, state } = params;
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) {
      break;
    }
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      return { ok: false, reason: `${label}无法完整扫描 (${code ?? 'IO_ERROR'})` };
    }

    for (const dirent of dirents) {
      state.entriesSeen += 1;
      if (state.entriesSeen > MAX_EXTENSION_SCAN_ENTRIES) {
        return {
          ok: false,
          reason: `${label}条目数超过扫描上限 (${MAX_EXTENSION_SCAN_ENTRIES})`,
        };
      }

      const entryPath = pathImpl.join(dir, dirent.name);
      if (dirent.isSymbolicLink()) {
        const relative = sanitizeRelativeLinkPath(pathImpl.relative(rootDir, entryPath));
        let targetReal: string;
        try {
          targetReal = await realpath(entryPath);
        } catch (error: unknown) {
          const code = getErrnoCode(error);
          if (code === 'ENOENT') {
            return {
              ok: false,
              reason: `${label}中的软链接 ${relative} 是悬空链接（目标不存在）`,
            };
          }
          return {
            ok: false,
            reason: `${label}中的软链接 ${relative} 无法解析 (${code ?? 'IO_ERROR'})`,
          };
        }
        const targetAllowed = allowedRoots.some((allowed) => {
          const relation = comparePaths(allowed, targetReal, pathImpl, platform);
          return relation.same || relation.inside;
        });
        if (!targetAllowed) {
          return { ok: false, reason: `${label}中的软链接 ${relative} 指向允许范围之外` };
        }
        continue;
      }

      if (dirent.isDirectory()) {
        stack.push(entryPath);
      }
    }
  }

  return { ok: true };
}

function buildProcessUnenforcedRestrictions(): ExtensionEnforcedRestrictions {
  return {
    mode: 'none',
    sandboxed: false,
    fsReadRestricted: false,
    allowedFsRead: Object.freeze([]),
    fsWriteRestricted: false,
    allowedFsWrite: Object.freeze([]),
    childProcessBlocked: false,
    workerBlocked: false,
    nativeAddonsBlocked: false,
    networkBlocked: false,
    summary: Object.freeze([
      '无（kind=process 扩展不施加运行时权限加固，仅使用最小环境变量与独立工作目录）',
    ]),
  };
}

/**
 * Builds validated launch parameters (`command`, `args`, `env`, `cwd`, enforced restrictions,
 * and dropped env key names) directly from the already-parsed `ExtensionManifest` object.
 * Never reads `manifest.json` from disk.
 */
export async function prepareExtensionLaunch(
  options: PrepareExtensionLaunchOptions,
): Promise<PrepareExtensionLaunchResult> {
  const platform = options.platform ?? process.platform;
  const knownSecrets = options.knownSecrets ?? [];
  const envFiltered = filterExtensionEnv({
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.hostSecretEnvNames !== undefined
      ? { hostSecretEnvNames: options.hostSecretEnvNames }
      : {}),
    knownSecrets,
    platform,
  });
  const droppedEnvKeys = envFiltered.droppedEnvKeys;

  const fail = (reason: string): PrepareExtensionLaunchResult => ({
    ok: false,
    reason: scrubSecrets(reason, knownSecrets),
    droppedEnvKeys,
  });

  const { manifest } = options;
  if (!EXTENSION_ID_PATTERN.test(manifest.name)) {
    return fail(`扩展 id "${manifest.name}" 不符合格式要求`);
  }

  const pathImpl = selectPathImpl(
    platform,
    options.extensionDir,
    options.dataDir,
    options.botDir,
    options.cwd,
  );
  const baseCwd = options.cwd ?? process.cwd();
  const resolveAbs = (p: string): string =>
    pathImpl.isAbsolute(p) ? pathImpl.normalize(p) : pathImpl.resolve(baseCwd, p);

  const rawExtensionDir = options.extensionDir.trim();
  const rawDataDir = options.dataDir.trim();
  if (rawExtensionDir.length === 0 || rawExtensionDir.includes('\0')) {
    return fail('扩展目录路径无效');
  }
  if (rawDataDir.length === 0 || rawDataDir.includes('\0')) {
    return fail('dataDir 路径无效');
  }

  const extDirAbs = resolveAbs(rawExtensionDir);
  const dataDirAbs = resolveAbs(rawDataDir);
  const rawWorkDirCandidate = pathImpl.join(dataDirAbs, 'extensions', manifest.name, 'work');

  if (extDirAbs.includes('*')) {
    return fail('扩展目录路径包含 "*"，权限模型会将其视为通配符，已拒绝启动');
  }
  if (rawWorkDirCandidate.includes('*')) {
    return fail('work 目录路径包含 "*"，权限模型会将其视为通配符，已拒绝启动');
  }

  const extDirCheck = await assertExistingDirectory(extDirAbs, '扩展目录');
  if (!extDirCheck.ok) {
    return fail(extDirCheck.reason);
  }

  const dataDirTypeCheck = await assertNotNonDirectoryIfExists(dataDirAbs, 'dataDir');
  if (!dataDirTypeCheck.ok) {
    return fail(dataDirTypeCheck.reason);
  }

  let extDirReal: string;
  let dataDirReal: string;
  let botDirReal: string | undefined;
  try {
    extDirReal = await realpath(extDirAbs);
    dataDirReal = await resolvePathWithRealAncestor(dataDirAbs, pathImpl);
    if (options.botDir !== undefined) {
      const rawBotDir = options.botDir.trim();
      if (rawBotDir.length === 0 || rawBotDir.includes('\0')) {
        return fail('botDir 路径无效');
      }
      const botDirAbs = resolveAbs(rawBotDir);
      const botDirTypeCheck = await assertNotNonDirectoryIfExists(botDirAbs, 'botDir');
      if (!botDirTypeCheck.ok) {
        return fail(botDirTypeCheck.reason);
      }
      botDirReal = await resolvePathWithRealAncestor(botDirAbs, pathImpl);
    }
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    return fail(`解析扩展或数据目录真实路径失败 (${code ?? 'IO_ERROR'})`);
  }

  if (extDirReal.includes('*')) {
    return fail('扩展目录真实路径包含 "*"，权限模型会将其视为通配符，已拒绝启动');
  }

  const dataRelation = comparePaths(extDirReal, dataDirReal, pathImpl, platform);
  if (dataRelation.same || dataRelation.inside) {
    return fail('扩展目录不能等于或包含 dataDir（避免读取权限覆盖数据库与运行数据）');
  }

  if (botDirReal !== undefined) {
    const botRelation = comparePaths(extDirReal, botDirReal, pathImpl, platform);
    if (botRelation.same || botRelation.inside) {
      return fail('扩展目录不能等于或包含 bot 目录（避免读取权限覆盖配置与密钥）');
    }
  }

  const workDirTarget = pathImpl.join(dataDirReal, 'extensions', manifest.name, 'work');
  if (workDirTarget.includes('*')) {
    return fail('work 目录真实路径包含 "*"，权限模型会将其视为通配符，已拒绝启动');
  }

  const workDirTypeCheck = await assertNotNonDirectoryIfExists(workDirTarget, 'work 目录');
  if (!workDirTypeCheck.ok) {
    return fail(workDirTypeCheck.reason);
  }

  let workDirReal: string;
  const createWorkDir = options.createWorkDir !== false;
  try {
    if (createWorkDir) {
      await mkdir(workDirTarget, { recursive: true, mode: 0o700 });
      const workStat = await stat(workDirTarget);
      if (!workStat.isDirectory()) {
        return fail('work 目录不是目录');
      }
      if (platform !== 'win32') {
        await chmod(workDirTarget, 0o700);
      }
      workDirReal = await realpath(workDirTarget);
      dataDirReal = await realpath(dataDirAbs);
    } else {
      workDirReal = await resolvePathWithRealAncestor(workDirTarget, pathImpl);
    }
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    return fail(`准备 work 工作目录失败 (${code ?? 'IO_ERROR'})`);
  }

  if (workDirReal.includes('*')) {
    return fail('work 目录真实路径包含 "*"，权限模型会将其视为通配符，已拒绝启动');
  }

  const workInsideData = comparePaths(dataDirReal, workDirReal, pathImpl, platform);
  if (!workInsideData.inside) {
    return fail('work 目录真实路径逃逸出 dataDir');
  }

  if (manifest.runtime.kind === 'node') {
    if (manifest.runtime.command !== 'node') {
      return fail(
        `kind=node 扩展的 runtime.command 必须恰好为 "node"，实际为 ${JSON.stringify(manifest.runtime.command)}`,
      );
    }

    const nodeExecPath = options.nodeExecPath ?? process.execPath;
    if (nodeExecPath.trim().length === 0 || nodeExecPath.includes('\0')) {
      return fail('宿主 Node 可执行文件路径无效');
    }

    const nodeVersionRaw = options.nodeVersion ?? process.versions.node;
    const parsedNodeVersion = parseSemver(nodeVersionRaw);
    if (parsedNodeVersion === null) {
      return fail(`无法解析宿主 Node 版本: ${nodeVersionRaw}`);
    }
    const isNode26Plus = parsedNodeVersion.major >= 26;

    const rawArgs = manifest.runtime.args;
    const rawEntryArg = rawArgs[0];
    if (rawEntryArg === undefined || rawEntryArg.trim().length === 0) {
      return fail('kind=node 扩展必须在 runtime.args[0] 指定入口脚本');
    }
    if (rawEntryArg.startsWith('-')) {
      return fail(
        'kind=node 扩展的 runtime.args[0] 不能以 "-" 开头（禁止在脚本前向 Node 传递选项）',
      );
    }

    const candidateEntry = pathImpl.resolve(extDirReal, rawEntryArg);
    let entryReal: string;
    try {
      const entryStat = await stat(candidateEntry);
      if (!entryStat.isFile()) {
        return fail('kind=node 扩展的入口脚本必须是普通文件');
      }
      entryReal = await realpath(candidateEntry);
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      return fail(`kind=node 扩展的入口脚本无法访问 (${code ?? 'IO_ERROR'})`);
    }

    const entryInsideExt = comparePaths(extDirReal, entryReal, pathImpl, platform);
    if (!entryInsideExt.inside) {
      return fail('kind=node 扩展的入口脚本真实路径必须位于扩展目录之内');
    }

    const allowedScanRoots = [extDirReal, workDirReal];
    const scanState: SymlinkScanState = { entriesSeen: 0 };
    const extScan = await assertNoEscapingSymlinks({
      rootDir: extDirReal,
      allowedRoots: allowedScanRoots,
      pathImpl,
      platform,
      label: '扩展目录',
      state: scanState,
    });
    if (!extScan.ok) {
      return fail(extScan.reason);
    }

    let workDirScannable: boolean;
    try {
      const workStat = await stat(workDirReal);
      workDirScannable = workStat.isDirectory();
    } catch (error: unknown) {
      const code = getErrnoCode(error);
      if (code !== 'ENOENT') {
        return fail(`无法检查 work 目录 (${code ?? 'IO_ERROR'})`);
      }
      workDirScannable = false;
    }
    if (workDirScannable) {
      const workScan = await assertNoEscapingSymlinks({
        rootDir: workDirReal,
        allowedRoots: allowedScanRoots,
        pathImpl,
        platform,
        label: 'work 目录',
        state: scanState,
      });
      if (!workScan.ok) {
        return fail(workScan.reason);
      }
    }

    const declaresNetwork = manifest.permissions.network !== 'none';
    const fsWriteAllowed = manifest.permissions.fsWrite === true;

    const builtArgs: string[] = [
      '--permission',
      `--allow-fs-read=${extDirReal}`,
      `--allow-fs-read=${workDirReal}`,
    ];
    if (fsWriteAllowed) {
      builtArgs.push(`--allow-fs-write=${workDirReal}`);
    }
    if (declaresNetwork && isNode26Plus) {
      builtArgs.push('--allow-net');
    }
    builtArgs.push(entryReal, ...rawArgs.slice(1));

    const summary: string[] = [
      `已启用 Node --permission，文件系统读取仅限扩展目录与 work 目录`,
      fsWriteAllowed
        ? '已限制文件系统写入仅限 work 目录（permissions.fsWrite=true）'
        : '已禁止全部文件系统写入（permissions.fsWrite=false）',
      '已禁止 child_process、worker_threads 与原生 addons',
    ];
    if (isNode26Plus) {
      if (declaresNetwork) {
        summary.push('已传入 --allow-net（全开，Node 无法按域名限制）');
      } else {
        summary.push('未传入 --allow-net（Node>=26 已在权限模型层禁用网络）');
      }
    } else {
      summary.push(
        declaresNetwork
          ? 'Node 24 无 --allow-net 参数，未传递网络权限标志，亦无法限制网络'
          : 'Node 24 权限模型不支持禁网（网络未被限制）',
      );
    }

    const enforced: ExtensionEnforcedRestrictions = {
      mode: 'node-permission',
      sandboxed: true,
      fsReadRestricted: true,
      allowedFsRead: Object.freeze([extDirReal, workDirReal]),
      fsWriteRestricted: true,
      allowedFsWrite: Object.freeze(fsWriteAllowed ? [workDirReal] : []),
      childProcessBlocked: true,
      workerBlocked: true,
      nativeAddonsBlocked: true,
      networkBlocked: isNode26Plus && !declaresNetwork,
      summary: Object.freeze(summary),
    };

    return {
      ok: true,
      command: nodeExecPath,
      args: Object.freeze(builtArgs),
      env: envFiltered.env,
      cwd: workDirReal,
      extensionDir: extDirReal,
      workDir: workDirReal,
      enforced,
      droppedEnvKeys,
    };
  }

  // kind === 'process'
  const rawCmd = manifest.runtime.command;
  const cmdHasSep =
    rawCmd.includes('/') ||
    rawCmd.startsWith('.\\') ||
    (platform === 'win32' && rawCmd.includes('\\'));
  const resolvedCommand = cmdHasSep
    ? pathImpl.resolve(
        extDirReal,
        rawCmd.startsWith('.\\') && platform !== 'win32' ? rawCmd.slice(2) : rawCmd,
      )
    : rawCmd;

  const resolvedArgs = manifest.runtime.args.map((arg) => {
    if (arg.startsWith('./') || arg.startsWith('.\\')) {
      return pathImpl.resolve(extDirReal, arg.slice(2));
    }
    return arg;
  });

  return {
    ok: true,
    command: resolvedCommand,
    args: Object.freeze(resolvedArgs),
    env: envFiltered.env,
    cwd: workDirReal,
    extensionDir: extDirReal,
    workDir: workDirReal,
    enforced: buildProcessUnenforcedRestrictions(),
    droppedEnvKeys,
  };
}
