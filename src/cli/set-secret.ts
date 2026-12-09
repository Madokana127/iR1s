import { execFile as nodeExecFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';
import { promisify } from 'node:util';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import {
  APP_SLUG,
  DEFAULT_MAX_SECRET_BYTES,
  expandHomePath,
  scrubSecrets,
} from '../config/index.js';

export const SECRET_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const MAX_SECRET_NAME_BYTES = 255;
export const MAX_SECRET_INPUT_READ_BYTES = DEFAULT_MAX_SECRET_BYTES * 4;
export const DEFAULT_TTY_NEWLINE_SETTLE_MS = 50;
const WINDOWS_RESERVED_DEVICE_NAME_PATTERN = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;
const WINDOWS_SID_PATTERN = /^S-1-\d+(?:-\d+)*$/i;

export function quoteCliArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

export type CommandExecFileFn = (
  file: string,
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface TtyLikeInputStream extends NodeJS.ReadableStream {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

export interface SetSecretCommandOptions {
  readonly name?: string;
  readonly botDir?: string;
  readonly force?: boolean;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly input?: TtyLikeInputStream;
  readonly isInteractive?: boolean;
  readonly promptWrite?: (chunk: string) => void;
  readonly execFile?: CommandExecFileFn;
  readonly clock?: SimClock;
  readonly pasteSettleMs?: number;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
}

class SecretInputCancelledError extends Error {
  constructor() {
    super('已取消密钥输入');
    this.name = 'SecretInputCancelledError';
  }
}

class SecretInputMultilineError extends Error {
  constructor() {
    super('[set-secret] 密钥内容不能包含换行符（仅允许单行密钥）');
    this.name = 'SecretInputMultilineError';
  }
}

class SecretInputTooLargeError extends Error {
  constructor() {
    super(`[set-secret] 密钥长度超过最大限制 (${DEFAULT_MAX_SECRET_BYTES} 字节)，已拒绝写入`);
    this.name = 'SecretInputTooLargeError';
  }
}

const execFileAsync = promisify(nodeExecFile);

async function defaultExecFile(
  file: string,
  args: readonly string[],
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return await execFileAsync(file, [...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 10_000,
  });
}

export function scrubSetSecretError(error: unknown, secretValue?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  let cleaned = scrubSecrets(raw, secretValue !== undefined ? [secretValue] : []);
  if (secretValue !== undefined && secretValue.length > 0) {
    cleaned = cleaned.split(secretValue).join('[REDACTED]');
  }
  return cleaned;
}

export function validateSecretName(
  rawName: string | undefined,
): { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string } {
  if (rawName === undefined || rawName.length === 0) {
    return {
      ok: false,
      error: '[set-secret] 密钥名称不能为空（仅允许字母、数字、点、下划线和短横线 [A-Za-z0-9._-]）',
    };
  }
  if (rawName.endsWith('.') || rawName.endsWith(' ')) {
    return {
      ok: false,
      error: `[set-secret] 无效的密钥名称 "${rawName}"：不能以点 "." 或空格结尾`,
    };
  }
  if (
    rawName.includes('/') ||
    rawName.includes('\\') ||
    rawName === '.' ||
    rawName === '..' ||
    rawName.includes('..') ||
    !SECRET_NAME_PATTERN.test(rawName)
  ) {
    return {
      ok: false,
      error: `[set-secret] 无效的密钥名称 "${rawName}"：仅允许 [A-Za-z0-9._-]，禁止路径分隔符与 ".."`,
    };
  }
  const baseStem = (rawName.split('.')[0] ?? '').toUpperCase();
  if (WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(baseStem)) {
    return {
      ok: false,
      error: `[set-secret] 无效的密钥名称 "${rawName}"：不能使用 Windows 保留设备名 (CON/PRN/AUX/NUL/COM1-9/LPT1-9)`,
    };
  }
  if (Buffer.byteLength(rawName, 'utf8') > MAX_SECRET_NAME_BYTES) {
    return {
      ok: false,
      error: `[set-secret] 密钥名称过长（最多 ${MAX_SECRET_NAME_BYTES} 字节）`,
    };
  }
  return { ok: true, value: rawName };
}

function parseCsvRow(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

export function parseWindowsWhoamiUserCsv(stdout: string): { readonly sid: string } | null {
  const lines = stdout
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const fields = parseCsvRow(line);
    const sidField = fields.find((field) => WINDOWS_SID_PATTERN.test(field));
    if (sidField !== undefined) {
      return { sid: sidField };
    }
  }
  return null;
}

export type WindowsSidLookupResult =
  { readonly ok: true; readonly sid: string } | { readonly ok: false; readonly reason: string };

export async function resolveWindowsCurrentUserSid(
  params: { readonly execFile?: CommandExecFileFn } = {},
): Promise<WindowsSidLookupResult> {
  const runExecFile = params.execFile ?? defaultExecFile;
  try {
    const res = await runExecFile('whoami', ['/user', '/fo', 'csv', '/nh']);
    const parsed = parseWindowsWhoamiUserCsv(res.stdout);
    if (parsed === null) {
      return {
        ok: false,
        reason: 'whoami /user 未返回有效 SID',
      };
    }
    return {
      ok: true,
      sid: parsed.sid,
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason:
        msg.trim().length > 0 ? `whoami /user 执行失败: ${msg.trim()}` : 'whoami /user 执行失败',
    };
  }
}

export async function applyWindowsOnlyCurrentUserAcl(params: {
  readonly targetPath: string;
  readonly manualTargetPath?: string;
  readonly isDirectory: boolean;
  readonly execFile?: CommandExecFileFn;
  readonly sidLookupResult?: WindowsSidLookupResult;
}): Promise<
  | { readonly ok: true; readonly sid: string }
  | { readonly ok: false; readonly reason: string; readonly manualHint: string }
> {
  const permSpec = params.isDirectory ? '(OI)(CI)F' : 'F';
  const hintPath = params.manualTargetPath ?? params.targetPath;
  const quotedHintPath = quoteCliArg(hintPath, 'win32');
  const runExecFile = params.execFile ?? defaultExecFile;
  const sidLookup =
    params.sidLookupResult ?? (await resolveWindowsCurrentUserSid({ execFile: runExecFile }));
  if (!sidLookup.ok) {
    return {
      ok: false,
      reason: sidLookup.reason,
      manualHint: `先运行 whoami /user 获取 SID，再执行 icacls ${quotedHintPath} /inheritance:r /grant:r "*<SID>:${permSpec}"`,
    };
  }
  const grantArg = `*${sidLookup.sid}:${permSpec}`;
  const manualHint = `icacls ${quotedHintPath} /inheritance:r /grant:r "${grantArg}"`;
  try {
    await runExecFile('icacls', [params.targetPath, '/inheritance:r', '/grant:r', grantArg]);
    return {
      ok: true,
      sid: sidLookup.sid,
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      reason: msg.trim().length > 0 ? msg.trim() : 'icacls 执行失败',
      manualHint,
    };
  }
}

function resolveFsPathImpl(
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
  return path;
}

function expandHomeForFs(
  targetPath: string,
  platform: NodeJS.Platform,
  homeDir: string,
  pathImpl: path.PlatformPath,
): string {
  if (pathImpl === path.win32) {
    return expandHomePath(targetPath, platform, homeDir);
  }
  if (targetPath === '~') {
    return homeDir;
  }
  if (targetPath.startsWith('~/') || (platform === 'win32' && targetPath.startsWith('~\\'))) {
    return pathImpl.join(homeDir, targetPath.slice(2));
  }
  return targetPath;
}

async function ensureSafeSecretsDirectory(params: {
  readonly botDir?: string;
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly execFile: CommandExecFileFn;
  readonly sidLookupResult?: WindowsSidLookupResult;
}): Promise<{
  readonly secretsDir: string;
  readonly realSecretsDir: string;
  readonly windowsAclWarning?: string;
}> {
  const pathImpl = resolveFsPathImpl(params.platform, params.botDir, params.homeDir, params.cwd);
  let secretsDir: string;
  let expectedBotCanonicalDir: string | undefined;

  if (params.botDir !== undefined) {
    const trimmedBot = params.botDir.trim();
    if (trimmedBot.length === 0) {
      throw new Error('无效的 --bot 参数：bot 目录不能为空');
    }
    const expandedBot = expandHomeForFs(trimmedBot, params.platform, params.homeDir, pathImpl);
    const resolvedBotDir = pathImpl.isAbsolute(expandedBot)
      ? expandedBot
      : pathImpl.resolve(params.cwd, expandedBot);

    if (existsSync(resolvedBotDir)) {
      const botStat = await stat(resolvedBotDir);
      if (!botStat.isDirectory()) {
        throw new Error(`指定的 --bot 路径不是目录: ${resolvedBotDir}`);
      }
    } else if (params.platform === 'win32') {
      await mkdir(resolvedBotDir, { recursive: true });
    } else {
      await mkdir(resolvedBotDir, { recursive: true, mode: 0o700 });
    }

    expectedBotCanonicalDir = await realpath(resolvedBotDir);
    secretsDir = pathImpl.join(expectedBotCanonicalDir, 'secrets');
  } else {
    const configRoot = pathImpl.join(params.homeDir, '.config');
    if (existsSync(configRoot)) {
      const rootStat = await stat(configRoot);
      if (!rootStat.isDirectory()) {
        throw new Error(`配置父路径不是目录: ${configRoot}`);
      }
    } else {
      await mkdir(configRoot, { recursive: true });
    }
    secretsDir = pathImpl.join(configRoot, APP_SLUG);
  }

  let dirExists = false;
  try {
    const dirLstat = await lstat(secretsDir);
    if (dirLstat.isSymbolicLink() || !dirLstat.isDirectory()) {
      throw new Error(`密钥目录不能是符号链接或非目录文件: ${secretsDir}`);
    }
    dirExists = true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }

  if (!dirExists) {
    if (params.platform === 'win32') {
      await mkdir(secretsDir, { recursive: false });
    } else {
      await mkdir(secretsDir, { recursive: false, mode: 0o700 });
    }
  }

  if (params.platform !== 'win32') {
    const afterLstat = await lstat(secretsDir);
    if (afterLstat.isSymbolicLink() || !afterLstat.isDirectory()) {
      throw new Error(`密钥目录不能是符号链接或非目录文件: ${secretsDir}`);
    }
    if ((afterLstat.mode & 0o077) !== 0 || (afterLstat.mode & 0o700) !== 0o700) {
      await chmod(secretsDir, 0o700);
    }
  }

  const realSecretsDir = await realpath(secretsDir);
  if (expectedBotCanonicalDir !== undefined) {
    const expectedCanonicalSecrets = pathImpl.join(expectedBotCanonicalDir, 'secrets');
    if (realSecretsDir !== expectedCanonicalSecrets) {
      throw new Error(`密钥目录路径超出 bot 目录范围: ${secretsDir}`);
    }
  }

  let windowsAclWarning: string | undefined;
  if (params.platform === 'win32') {
    const aclRes = await applyWindowsOnlyCurrentUserAcl({
      targetPath: realSecretsDir,
      isDirectory: true,
      execFile: params.execFile,
      ...(params.sidLookupResult !== undefined ? { sidLookupResult: params.sidLookupResult } : {}),
    });
    if (!aclRes.ok) {
      windowsAclWarning = `Windows 密钥目录 ACL 收紧失败 (${realSecretsDir}): ${aclRes.reason}；请手动执行: ${aclRes.manualHint}`;
    }
  }

  return {
    secretsDir,
    realSecretsDir,
    ...(windowsAclWarning !== undefined ? { windowsAclWarning } : {}),
  };
}

async function promptConfirmOverwrite(params: {
  readonly input: TtyLikeInputStream;
  readonly promptWrite: (chunk: string) => void;
  readonly targetPath: string;
}): Promise<boolean> {
  params.promptWrite(`密钥文件已存在 (${params.targetPath})，是否覆盖？[y/N]: `);
  const rl = readlinePromises.createInterface({
    input: params.input,
    terminal: false,
  });
  try {
    const answer = await rl.question('');
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

const IGNORED_TTY_KEY_NAMES = new Set([
  'escape',
  'tab',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  'insert',
  'delete',
  'clear',
  'f1',
  'f2',
  'f3',
  'f4',
  'f5',
  'f6',
  'f7',
  'f8',
  'f9',
  'f10',
  'f11',
  'f12',
]);

/* eslint-disable no-control-regex */
const ASCII_CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;
/* eslint-enable no-control-regex */

async function readHiddenSecretFromTty(params: {
  readonly input: TtyLikeInputStream;
  readonly promptWrite: (chunk: string) => void;
  readonly secretName: string;
  readonly clock: SimClock;
  readonly pasteSettleMs: number;
}): Promise<string> {
  const { input, promptWrite, secretName, clock, pasteSettleMs } = params;

  const hadSetRawMode = typeof input.setRawMode === 'function';
  const previousRaw = Boolean(input.isRaw);
  return await new Promise<string>((resolve, reject) => {
    const chars: string[] = [];
    let currentBytes = 0;
    let settled = false;
    let rawModeActive = false;
    let rawModeRestored = false;
    let bracketedPasteActive = false;
    let processListenersAttached = false;
    let pendingSubmit: 'cr' | 'lf' | 'crlf' | null = null;
    let pendingSubmitController: AbortController | null = null;
    let inBracketedPaste = false;

    const restoreRawMode = (): void => {
      if (!hadSetRawMode || !rawModeActive || rawModeRestored) {
        return;
      }
      rawModeRestored = true;
      try {
        input.setRawMode!(previousRaw);
      } catch {
        // Ignore restore failure on closing stream.
      }
    };

    const enableBracketedPaste = (): void => {
      if (bracketedPasteActive) {
        return;
      }
      bracketedPasteActive = true;
      try {
        promptWrite('\x1b[?2004h');
      } catch {
        // Ignore write failure on closing output.
      }
    };

    const disableBracketedPaste = (): void => {
      if (!bracketedPasteActive) {
        return;
      }
      bracketedPasteActive = false;
      try {
        promptWrite('\x1b[?2004l');
      } catch {
        // Ignore write failure on closing output.
      }
    };

    const clearPendingSubmitTimer = (): void => {
      if (pendingSubmitController !== null) {
        pendingSubmitController.abort();
        pendingSubmitController = null;
      }
    };

    const onProcessExit = (): void => {
      restoreRawMode();
      disableBracketedPaste();
    };

    const onProcessSignal = (): void => {
      finishCancel();
    };

    const cleanup = (): void => {
      clearPendingSubmitTimer();
      input.off('keypress', onKeypress);
      input.off('end', onEnd);
      input.off('close', onClose);
      input.off('error', onError);
      if (processListenersAttached) {
        processListenersAttached = false;
        process.off('exit', onProcessExit);
        process.off('SIGINT', onProcessSignal);
        process.off('SIGTERM', onProcessSignal);
      }
      restoreRawMode();
      disableBracketedPaste();
      input.pause?.();
    };

    const finishResolve = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        promptWrite('\n');
      } catch {
        // Ignore write error while resolving.
      }
      resolve(chars.join(''));
    };

    const finishCancel = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        promptWrite('\n');
      } catch {
        // Ignore write error while cancelling.
      }
      reject(new SecretInputCancelledError());
    };

    const finishReject = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        promptWrite('\n');
      } catch {
        // Ignore write error while rejecting.
      }
      reject(err);
    };

    const scheduleSubmit = (): void => {
      clearPendingSubmitTimer();
      const waitMs = Math.max(1, pasteSettleMs);
      const ctrl = new AbortController();
      pendingSubmitController = ctrl;
      try {
        void clock
          .sleep(waitMs, ctrl.signal)
          .then(() => {
            if (settled || ctrl.signal.aborted || pendingSubmitController !== ctrl) {
              return;
            }
            pendingSubmitController = null;
            finishResolve();
          })
          .catch((error: unknown) => {
            if (ctrl.signal.aborted) {
              return;
            }
            if (pendingSubmitController === ctrl) {
              pendingSubmitController = null;
            }
            finishReject(error instanceof Error ? error : new Error(String(error)));
          });
      } catch (error: unknown) {
        if (!ctrl.signal.aborted) {
          if (pendingSubmitController === ctrl) {
            pendingSubmitController = null;
          }
          finishReject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    };

    const onKeypress = (
      str: string | undefined,
      key?: { readonly name?: string; readonly ctrl?: boolean; readonly meta?: boolean },
    ): void => {
      if (settled) {
        return;
      }
      if ((key?.ctrl && key.name === 'c') || str === '\u0003') {
        finishCancel();
        return;
      }
      if (key?.name === 'paste-start') {
        inBracketedPaste = true;
        return;
      }
      if (key?.name === 'paste-end') {
        inBracketedPaste = false;
        if (pendingSubmit !== null) {
          scheduleSubmit();
        }
        return;
      }

      if (pendingSubmit !== null) {
        if ((key?.name === 'enter' || str === '\n') && pendingSubmit === 'cr') {
          pendingSubmit = 'crlf';
          if (!inBracketedPaste) {
            scheduleSubmit();
          }
          return;
        }
        if ((key?.ctrl && key.name === 'd') || str === '\u0004') {
          finishResolve();
          return;
        }
        finishReject(new SecretInputMultilineError());
        return;
      }

      if ((key?.ctrl && key.name === 'd') || str === '\u0004') {
        finishResolve();
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter' || str === '\r' || str === '\n') {
        pendingSubmit = key?.name === 'return' || str === '\r' ? 'cr' : 'lf';
        if (!inBracketedPaste) {
          scheduleSubmit();
        }
        return;
      }
      if (key?.name === 'backspace' || str === '\u007f' || str === '\b') {
        if (chars.length > 0) {
          const removed = chars.pop()!;
          currentBytes = Math.max(0, currentBytes - Buffer.byteLength(removed, 'utf8'));
          promptWrite('\b \b');
        }
        return;
      }
      if (key?.ctrl || key?.meta) {
        return;
      }
      if (key?.name !== undefined && IGNORED_TTY_KEY_NAMES.has(key.name)) {
        return;
      }
      if (typeof str === 'string' && str.length > 0 && !ASCII_CONTROL_PATTERN.test(str)) {
        for (const ch of str) {
          const chBytes = Buffer.byteLength(ch, 'utf8');
          if (currentBytes + chBytes > MAX_SECRET_INPUT_READ_BYTES) {
            finishReject(new SecretInputTooLargeError());
            return;
          }
          chars.push(ch);
          currentBytes += chBytes;
          promptWrite('*');
        }
      }
    };

    const onEnd = (): void => {
      finishResolve();
    };

    const onClose = (): void => {
      if (pendingSubmit !== null) {
        finishResolve();
      } else if (chars.length === 0) {
        finishCancel();
      } else {
        finishResolve();
      }
    };

    const onError = (err: Error): void => {
      finishReject(err);
    };

    try {
      if (hadSetRawMode) {
        input.setRawMode!(true);
        rawModeActive = true;
      }

      readline.emitKeypressEvents(input);
      input.on('keypress', onKeypress);
      input.on('end', onEnd);
      input.on('close', onClose);
      input.on('error', onError);

      process.on('exit', onProcessExit);
      process.on('SIGINT', onProcessSignal);
      process.on('SIGTERM', onProcessSignal);
      processListenersAttached = true;

      enableBracketedPaste();
      promptWrite(`请输入密钥 "${secretName}" (输入内容已隐藏): `);
      input.resume();
    } catch (error: unknown) {
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

async function readSecretFromPipe(input: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of input) {
    const buf =
      typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_SECRET_INPUT_READ_BYTES) {
      throw new SecretInputTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw.replace(/(?:\r\n|\r|\n)+$/, '');
}

export async function runSetSecretCommand(options: SetSecretCommandOptions = {}): Promise<number> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });
  const promptWrite =
    options.promptWrite ??
    (options.info === undefined
      ? (chunk: string) => {
          process.stdout.write(chunk);
        }
      : (chunk: string) => {
          const clean = chunk.replace(/\r/g, '');
          if (
            clean.length > 0 &&
            clean !== '\n' &&
            clean !== '\b \b' &&
            clean !== '\x1b[?2004h' &&
            clean !== '\x1b[?2004l'
          ) {
            info(clean.replace(/\n$/, ''));
          }
        });

  const nameValidation = validateSecretName(options.name);
  if (!nameValidation.ok) {
    errorOut(nameValidation.error);
    return 1;
  }
  const secretName = nameValidation.value;

  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const execFile = options.execFile ?? defaultExecFile;
  const clock = options.clock ?? new SystemClock();
  const pasteSettleMs = options.pasteSettleMs ?? DEFAULT_TTY_NEWLINE_SETTLE_MS;
  const input: TtyLikeInputStream = options.input ?? process.stdin;
  const isInteractive = options.isInteractive ?? Boolean(input.isTTY);
  const pathImpl = resolveFsPathImpl(platform, options.botDir, homeDir, cwd);

  const windowsSidLookup =
    platform === 'win32' ? await resolveWindowsCurrentUserSid({ execFile }) : undefined;

  let secretsDir: string;
  let realSecretsDir: string;
  let dirAclWarning: string | undefined;
  try {
    const dirRes = await ensureSafeSecretsDirectory({
      ...(options.botDir !== undefined ? { botDir: options.botDir } : {}),
      cwd,
      platform,
      homeDir,
      execFile,
      ...(windowsSidLookup !== undefined ? { sidLookupResult: windowsSidLookup } : {}),
    });
    secretsDir = dirRes.secretsDir;
    realSecretsDir = dirRes.realSecretsDir;
    dirAclWarning = dirRes.windowsAclWarning;
  } catch (error: unknown) {
    errorOut(`[set-secret] 准备密钥目录失败: ${scrubSetSecretError(error)}`);
    return 1;
  }

  if (dirAclWarning !== undefined) {
    errorOut(`[set-secret] 【严重警告】${dirAclWarning}`);
  }

  const targetPath = pathImpl.join(secretsDir, secretName);
  const canonicalTargetPath = pathImpl.join(realSecretsDir, secretName);
  let targetExists = false;
  try {
    const targetLstat = await lstat(targetPath);
    if (targetLstat.isSymbolicLink()) {
      errorOut(`[set-secret] 目标路径是符号链接，已拒绝写入以防路径逃逸: ${targetPath}`);
      return 1;
    }
    if (!targetLstat.isFile()) {
      errorOut(`[set-secret] 目标路径已存在且不是普通文件: ${targetPath}`);
      return 1;
    }
    targetExists = true;
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      errorOut(`[set-secret] 检查目标文件失败 (${targetPath}): ${scrubSetSecretError(error)}`);
      return 1;
    }
  }

  if (targetExists && options.force !== true) {
    if (!isInteractive) {
      errorOut(`[set-secret] 密钥文件已存在 (${targetPath})，非交互模式请显式传入 --force 覆盖`);
      return 1;
    }
    const confirmed = await promptConfirmOverwrite({
      input,
      promptWrite,
      targetPath,
    });
    if (!confirmed) {
      errorOut(`[set-secret] 已取消覆盖，未修改现有密钥文件: ${targetPath}`);
      return 1;
    }
  }

  let rawSecret: string;
  try {
    rawSecret = isInteractive
      ? await readHiddenSecretFromTty({ input, promptWrite, secretName, clock, pasteSettleMs })
      : await readSecretFromPipe(input);
  } catch (error: unknown) {
    if (error instanceof SecretInputCancelledError) {
      errorOut('[set-secret] 已取消输入，未写入密钥文件');
      return 1;
    }
    if (error instanceof SecretInputMultilineError || error instanceof SecretInputTooLargeError) {
      errorOut(error.message);
      return 1;
    }
    errorOut(`[set-secret] 读取密钥输入失败: ${scrubSetSecretError(error)}`);
    return 1;
  }

  const withoutBom = rawSecret.replace(/^\uFEFF/, '');
  if (withoutBom.trim().length === 0) {
    errorOut('[set-secret] 密钥输入为空，已拒绝写入');
    return 1;
  }
  if (/[\r\n]/.test(withoutBom)) {
    errorOut('[set-secret] 密钥内容不能包含换行符（仅允许单行密钥）');
    return 1;
  }
  const normalizedSecret = withoutBom.trim();
  const secretByteLength = Buffer.byteLength(normalizedSecret, 'utf8');
  if (secretByteLength > DEFAULT_MAX_SECRET_BYTES) {
    errorOut(`[set-secret] 密钥长度超过最大限制 (${DEFAULT_MAX_SECRET_BYTES} 字节)，已拒绝写入`);
    return 1;
  }

  const tmpPath = pathImpl.join(realSecretsDir, `.tmp-${secretName}-${randomUUID()}`);
  let windowsFileAclResult:
    | { readonly ok: true; readonly sid: string }
    | { readonly ok: false; readonly reason: string; readonly manualHint: string }
    | undefined;

  try {
    const handle = await open(tmpPath, 'wx', 0o600);
    try {
      if (platform !== 'win32') {
        const tmpStat = await handle.stat();
        if ((tmpStat.mode & 0o077) !== 0 || (tmpStat.mode & 0o600) !== 0o600) {
          await handle.chmod(0o600);
        }
      } else {
        // On Windows, POSIX mode 0o600 is ignored; tighten ACL on the temp file BEFORE writing and BEFORE rename.
        windowsFileAclResult = await applyWindowsOnlyCurrentUserAcl({
          targetPath: tmpPath,
          manualTargetPath: targetPath,
          isDirectory: false,
          execFile,
          ...(windowsSidLookup !== undefined ? { sidLookupResult: windowsSidLookup } : {}),
        });
      }
      await handle.writeFile(normalizedSecret, 'utf8');
      await handle.sync().catch(() => undefined);
    } finally {
      await handle.close();
    }

    // Re-check targetPath right before atomic rename in case a symlink appeared concurrently.
    try {
      const preRenameLstat = await lstat(targetPath);
      if (preRenameLstat.isSymbolicLink() || !preRenameLstat.isFile()) {
        throw new Error(`目标路径变为符号链接或非普通文件: ${targetPath}`);
      }
    } catch (error: unknown) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        throw error;
      }
    }

    await rename(tmpPath, canonicalTargetPath);
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => undefined);
    errorOut(
      `[set-secret] 写入密钥文件失败 (${targetPath}): ${scrubSetSecretError(error, normalizedSecret)}`,
    );
    return 1;
  }

  const charCount = Array.from(normalizedSecret).length;
  if (platform === 'win32') {
    if (
      windowsFileAclResult === undefined ||
      !windowsFileAclResult.ok ||
      dirAclWarning !== undefined
    ) {
      if (windowsFileAclResult !== undefined && !windowsFileAclResult.ok) {
        errorOut(
          `[set-secret] 【严重警告】密钥文件已写入 (${targetPath})，但 Windows ACL 权限收紧失败（未确认仅当前用户可访问，请立即手工限制权限）：${windowsFileAclResult.reason}；请手动执行: ${windowsFileAclResult.manualHint}`,
        );
      }
      info(
        `[set-secret] 已写入密钥文件: ${targetPath}（长度 ${charCount} 字符 / ${secretByteLength} 字节；ACL 状态: 未能完全收紧，请立即处理上述警告，退出码 2）`,
      );
      return 2;
    }
    info(
      `[set-secret] 已写入密钥文件: ${targetPath}（长度 ${charCount} 字符 / ${secretByteLength} 字节；Windows ACL 已收紧为仅当前用户 *${windowsFileAclResult.sid} 可访问）`,
    );
    return 0;
  }

  info(
    `[set-secret] 已写入密钥文件: ${targetPath}（长度 ${charCount} 字符 / ${secretByteLength} 字节，权限 0600）`,
  );
  return 0;
}
