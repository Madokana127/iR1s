import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { ManualClock, type SimClock } from '../src/adapters/sim/clock.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { runInitBotCommand } from '../src/cli/init-bot.js';
import {
  quoteCliArg,
  runSetSecretCommand,
  scrubSetSecretError,
  type CommandExecFileFn,
  type TtyLikeInputStream,
} from '../src/cli/set-secret.js';
import { APP_SLUG, DEFAULT_MAX_SECRET_BYTES, resolveSecret } from '../src/config/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-set-secret-`)));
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

function createFakeTtyStream(): {
  stream: PassThrough & TtyLikeInputStream;
  rawModeCalls: boolean[];
} {
  const rawModeCalls: boolean[] = [];
  const stream = new PassThrough() as PassThrough & TtyLikeInputStream;
  stream.isTTY = true;
  stream.isRaw = false;
  stream.setRawMode = (mode: boolean) => {
    rawModeCalls.push(mode);
    stream.isRaw = mode;
    return stream;
  };
  return { stream, rawModeCalls };
}

describe('set-secret CLI command', () => {
  it('shows set-secret in help text and enforces CLI argument rules', async () => {
    const helpIo = createMemoryIo();
    expect(await runCli(['--help'], helpIo.io)).toBe(0);
    expect(helpIo.stdout.join('\n')).toContain('set-secret');
    expect(helpIo.stdout.join('\n')).toContain('set-secret qqbot.secret');

    const missingArgIo = createMemoryIo();
    expect(await runCli(['set-secret'], missingArgIo.io)).toBe(1);
    expect(missingArgIo.stderr.join('\n')).toContain('用法');

    const extraArgIo = createMemoryIo();
    expect(await runCli(['set-secret', 'a', 'b'], extraArgIo.io)).toBe(1);
    expect(extraArgIo.stderr.join('\n')).toContain('用法');

    const badFlagIo = createMemoryIo();
    expect(await runCli(['set-secret', 'qqbot.secret', '-c', 'foo.yaml'], badFlagIo.io)).toBe(1);
    expect(badFlagIo.stderr.join('\n')).toContain('仅支持');

    const forceOnOtherIo = createMemoryIo();
    expect(await runCli(['doctor', '--force'], forceOnOtherIo.io)).toBe(1);
    expect(forceOnOtherIo.stderr.join('\n')).toContain('--force');
  });

  it('rejects invalid secret names (empty, path separators, dot-dot, whitespace, >255 bytes)', async () => {
    const temp = createTempDir();
    try {
      const invalidNames = [
        '',
        '.',
        '..',
        'foo..bar',
        'dir/secret',
        'dir\\secret',
        '../escape',
        'bad name',
        'bad:name',
        'a'.repeat(256),
      ];
      for (const name of invalidNames) {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runSetSecretCommand({
          name,
          homeDir: temp.dir,
          input: Readable.from(['valid-secret\n']),
          isInteractive: false,
          info: (l) => out.push(l),
          errorOut: (l) => err.push(l),
        });
        expect(code, `name=${JSON.stringify(name)}`).toBe(1);
        expect(err.join('\n').length).toBeGreaterThan(0);
        expect(out).toEqual([]);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('writes to ~/.config/ir1s/<name> without --bot and <bot>/secrets/<name> with --bot, with POSIX 0700/0600 permissions', async () => {
    const temp = createTempDir();
    try {
      const homeDir = path.join(temp.dir, 'home');
      mkdirSync(homeDir, { recursive: true });
      const defaultSecret = 'HOME_SECRET_VALUE_ABC_987';
      const defaultOut: string[] = [];
      const defaultErr: string[] = [];
      const defaultCode = await runSetSecretCommand({
        name: 'qqbot.secret',
        homeDir,
        platform: 'linux',
        input: Readable.from([`\uFEFF${defaultSecret}\r\n`]),
        isInteractive: false,
        info: (l) => defaultOut.push(l),
        errorOut: (l) => defaultErr.push(l),
      });
      expect(defaultCode).toBe(0);
      expect(defaultErr).toEqual([]);

      const defaultDir = path.join(homeDir, '.config', APP_SLUG);
      const defaultTarget = path.join(defaultDir, 'qqbot.secret');
      expect(existsSync(defaultTarget)).toBe(true);
      expect(readFileSync(defaultTarget, 'utf8')).toBe(defaultSecret);
      expect(defaultOut.join('\n')).toContain(defaultTarget);
      expect(defaultOut.join('\n')).toContain(String(defaultSecret.length));
      expect(defaultOut.join('\n')).not.toContain(defaultSecret);

      if (process.platform !== 'win32') {
        expect(statSync(defaultDir).mode & 0o777).toBe(0o700);
        expect(statSync(defaultTarget).mode & 0o777).toBe(0o600);
      }

      const resolvedDefault = await resolveSecret({
        filePath: defaultTarget,
        platform: process.platform === 'win32' ? 'win32' : 'linux',
      });
      expect(resolvedDefault.value).toBe(defaultSecret);
      expect(resolvedDefault.warnings).toEqual([]);

      // --bot <dir> via CLI (also supports symlinked --bot dir)
      const realBotDir = path.join(temp.dir, 'real-bot');
      mkdirSync(realBotDir, { recursive: true });
      const botLink = path.join(temp.dir, 'bot-link');
      symlinkSync(realBotDir, botLink);

      const botSecret = 'BOT_SECRET_VALUE_XYZ_543';
      const ioWrap = createMemoryIo();
      const cliCode = await runCli(['set-secret', 'llbot.token', '--bot', botLink], {
        ...ioWrap.io,
        stdin: Readable.from([`${botSecret}\n`]),
      });
      expect(cliCode).toBe(0);
      expect(ioWrap.stderr).toEqual([]);
      const botTarget = path.join(realBotDir, 'secrets', 'llbot.token');
      expect(readFileSync(botTarget, 'utf8')).toBe(botSecret);
      expect(ioWrap.stdout.join('\n')).not.toContain(botSecret);
      if (process.platform !== 'win32') {
        expect(statSync(path.join(realBotDir, 'secrets')).mode & 0o777).toBe(0o700);
        expect(statSync(botTarget).mode & 0o777).toBe(0o600);
      }
      expect(readdirSync(path.join(realBotDir, 'secrets'))).toEqual(['llbot.token']);
    } finally {
      temp.cleanup();
    }
  });

  it('prevents symlink escapes on secrets dir and target file even with --force', async () => {
    const temp = createTempDir();
    try {
      const outsideDir = path.join(temp.dir, 'outside');
      const outsideFile = path.join(outsideDir, 'do-not-touch.txt');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outsideFile, 'ORIGINAL_OUTSIDE', 'utf8');

      // 1. Bot secrets/ is a symlink pointing outside
      const botWithSymlinkDir = path.join(temp.dir, 'bot-sym-dir');
      mkdirSync(botWithSymlinkDir, { recursive: true });
      symlinkSync(outsideDir, path.join(botWithSymlinkDir, 'secrets'));

      const err1: string[] = [];
      const code1 = await runSetSecretCommand({
        name: 'qqbot.secret',
        botDir: botWithSymlinkDir,
        force: true,
        input: Readable.from(['NEW_SECRET\n']),
        isInteractive: false,
        info: () => undefined,
        errorOut: (l) => err1.push(l),
      });
      expect(code1).toBe(1);
      expect(err1.join('\n')).toContain('符号链接');
      expect(existsSync(path.join(outsideDir, 'qqbot.secret'))).toBe(false);

      // 2. Default ~/.config/ir1s is a symlink pointing outside
      const homeWithSymlink = path.join(temp.dir, 'home-sym');
      mkdirSync(path.join(homeWithSymlink, '.config'), { recursive: true });
      symlinkSync(outsideDir, path.join(homeWithSymlink, '.config', APP_SLUG));

      const err2: string[] = [];
      const code2 = await runSetSecretCommand({
        name: 'qqbot.secret',
        homeDir: homeWithSymlink,
        force: true,
        input: Readable.from(['NEW_SECRET\n']),
        isInteractive: false,
        info: () => undefined,
        errorOut: (l) => err2.push(l),
      });
      expect(code2).toBe(1);
      expect(err2.join('\n')).toContain('符号链接');

      // 3. Target file itself is a symlink pointing outside
      const botWithFileSymlink = path.join(temp.dir, 'bot-sym-file');
      mkdirSync(path.join(botWithFileSymlink, 'secrets'), { recursive: true });
      symlinkSync(outsideFile, path.join(botWithFileSymlink, 'secrets', 'qqbot.secret'));

      const err3: string[] = [];
      const code3 = await runSetSecretCommand({
        name: 'qqbot.secret',
        botDir: botWithFileSymlink,
        force: true,
        input: Readable.from(['OVERWRITE_ATTEMPT\n']),
        isInteractive: false,
        info: () => undefined,
        errorOut: (l) => err3.push(l),
      });
      expect(code3).toBe(1);
      expect(err3.join('\n')).toContain('符号链接');
      expect(readFileSync(outsideFile, 'utf8')).toBe('ORIGINAL_OUTSIDE');
    } finally {
      temp.cleanup();
    }
  });

  it('rejects empty, multiline, and oversized inputs without leaking any secret content', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot');
      mkdirSync(botDir, { recursive: true });

      for (const emptyRaw of ['', '\n', '   \r\n\t  ']) {
        const err: string[] = [];
        const code = await runSetSecretCommand({
          name: 'empty.secret',
          botDir,
          input: Readable.from([emptyRaw]),
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });
        expect(code).toBe(1);
        expect(err.join('\n')).toContain('为空');
        expect(existsSync(path.join(botDir, 'secrets', 'empty.secret'))).toBe(false);
      }

      const multilineSecret = 'LINE_ONE_SENSITIVE\nLINE_TWO_SENSITIVE\n';
      const multiErr: string[] = [];
      expect(
        await runSetSecretCommand({
          name: 'multi.secret',
          botDir,
          input: Readable.from([multilineSecret]),
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => multiErr.push(l),
        }),
      ).toBe(1);
      expect(multiErr.join('\n')).toContain('换行');
      expect(multiErr.join('\n')).not.toContain('LINE_ONE_SENSITIVE');
      expect(multiErr.join('\n')).not.toContain('LINE_TWO_SENSITIVE');

      const hugeSecret = `HUGE_PREFIX_${'X'.repeat(DEFAULT_MAX_SECRET_BYTES + 10)}`;
      const hugeErr: string[] = [];
      expect(
        await runSetSecretCommand({
          name: 'huge.secret',
          botDir,
          input: Readable.from([`${hugeSecret}\n`]),
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => hugeErr.push(l),
        }),
      ).toBe(1);
      expect(hugeErr.join('\n')).toContain(String(DEFAULT_MAX_SECRET_BYTES));
      expect(hugeErr.join('\n')).not.toContain('HUGE_PREFIX_');
    } finally {
      temp.cleanup();
    }
  });

  it('requires --force in non-interactive overwrite and interactive confirmation in TTY mode with masked raw input', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-overwrite');
      const secretsDir = path.join(botDir, 'secrets');
      mkdirSync(secretsDir, { recursive: true });
      const targetPath = path.join(secretsDir, 'qqbot.secret');
      writeFileSync(targetPath, 'OLD_SECRET_111', { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(targetPath, 0o600);
      }

      // 1. Non-interactive without --force refuses to overwrite
      const pipeRefuseErr: string[] = [];
      expect(
        await runSetSecretCommand({
          name: 'qqbot.secret',
          botDir,
          input: Readable.from(['NEW_SECRET_222\n']),
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => pipeRefuseErr.push(l),
        }),
      ).toBe(1);
      expect(pipeRefuseErr.join('\n')).toContain('--force');
      expect(readFileSync(targetPath, 'utf8')).toBe('OLD_SECRET_111');

      // 2. Non-interactive with --force overwrites atomically
      expect(
        await runSetSecretCommand({
          name: 'qqbot.secret',
          botDir,
          force: true,
          input: Readable.from(['NEW_SECRET_222\n']),
          isInteractive: false,
          info: () => undefined,
          errorOut: () => undefined,
        }),
      ).toBe(0);
      expect(readFileSync(targetPath, 'utf8')).toBe('NEW_SECRET_222');

      // 3. Interactive TTY: decline overwrite ('n\n') leaves existing secret intact
      const ttyDecline = createFakeTtyStream();
      const promptChunksDecline: string[] = [];
      const declineErr: string[] = [];
      const declinePromise = runSetSecretCommand({
        name: 'qqbot.secret',
        botDir,
        input: ttyDecline.stream,
        promptWrite: (c) => {
          promptChunksDecline.push(c);
          if (c.includes('是否覆盖')) {
            queueMicrotask(() => ttyDecline.stream.write('n\n'));
          }
        },
        info: () => undefined,
        errorOut: (l) => declineErr.push(l),
      });
      expect(await declinePromise).toBe(1);
      expect(declineErr.join('\n')).toContain('已取消覆盖');
      expect(readFileSync(targetPath, 'utf8')).toBe('NEW_SECRET_222');

      // 4. Interactive TTY: confirm ('y\n'), type masked secret with backspace + arrow keys, setRawMode toggled & restored
      const ttyAccept = createFakeTtyStream();
      const acceptClock = new ManualClock(1_000);
      const promptChunksAccept: string[] = [];
      const acceptOut: string[] = [];
      const acceptErr: string[] = [];
      const acceptPromise = runSetSecretCommand({
        name: 'qqbot.secret',
        botDir,
        input: ttyAccept.stream,
        clock: acceptClock,
        promptWrite: (c) => {
          promptChunksAccept.push(c);
          if (c.includes('是否覆盖')) {
            queueMicrotask(() => ttyAccept.stream.write('y\n'));
          } else if (c.includes('输入内容已隐藏')) {
            // Type 'ab', backspace 'b', arrow-up (ignored), 'cdef\r\n' -> final 'acdef'
            queueMicrotask(() => {
              ttyAccept.stream.write('ab\x7f\u001b[Acdef\r\n');
              void acceptClock.runAll();
            });
          }
        },
        info: (l) => acceptOut.push(l),
        errorOut: (l) => acceptErr.push(l),
      });
      expect(await acceptPromise).toBe(0);
      expect(acceptErr).toEqual([]);
      expect(readFileSync(targetPath, 'utf8')).toBe('acdef');
      expect(ttyAccept.rawModeCalls).toEqual([true, false]);
      const joinedPrompt = promptChunksAccept.join('');
      expect(joinedPrompt).toContain('*');
      expect(joinedPrompt).toContain('\b \b');
      expect(joinedPrompt).not.toContain('acdef');
      expect(acceptOut.join('\n')).not.toContain('acdef');
      expect(acceptOut.join('\n')).toContain('5 字符');

      // 5. Interactive TTY Ctrl+C cancels cleanly and restores raw mode
      const ttyCancel = createFakeTtyStream();
      const cancelErr: string[] = [];
      const cancelPromise = runSetSecretCommand({
        name: 'cancel.secret',
        botDir,
        input: ttyCancel.stream,
        promptWrite: (c) => {
          if (c.includes('输入内容已隐藏')) {
            queueMicrotask(() => ttyCancel.stream.write('part\u0003'));
          }
        },
        info: () => undefined,
        errorOut: (l) => cancelErr.push(l),
      });
      expect(await cancelPromise).toBe(1);
      expect(cancelErr.join('\n')).toContain('已取消');
      expect(ttyCancel.rawModeCalls).toEqual([true, false]);
      expect(existsSync(path.join(secretsDir, 'cancel.secret'))).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('applies Windows whoami /user SID + icacls via execFile on temp file BEFORE rename, reports loud warning + exit code 2 on ACL failure, and documents exit codes in help', async () => {
    const helpIo = createMemoryIo();
    expect(await runCli(['--help'], helpIo.io)).toBe(0);
    const helpText = helpIo.stdout.join('\n');
    expect(helpText).toContain('退出码');
    expect(helpText).toContain('2');

    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'win-bot');
      mkdirSync(botDir, { recursive: true });
      const secret = 'WIN_SECRET_VALUE_999';
      const fakeSid = 'S-1-5-21-1234567890-2345678901-3456789012-1001';
      const expectedTarget = path.join(botDir, 'secrets', 'qqbot.secret');

      // 1. Successful Windows whoami /user + icacls on secrets dir and .tmp file BEFORE rename
      const execCalls: Array<{
        file: string;
        args: readonly string[];
        targetExistedDuringCall?: boolean;
        fileExistedDuringCall?: boolean;
      }> = [];
      const mockExecOk: CommandExecFileFn = (file, args) => {
        if (file === 'whoami') {
          execCalls.push({ file, args });
          return Promise.resolve({
            stdout: `\uFEFF"User Name","SID"\r\n"WORKGROUP\\\\Alice, Admin","${fakeSid}"\r\n`,
            stderr: '',
          });
        }
        const targetArg = args[0] ?? '';
        execCalls.push({
          file,
          args,
          targetExistedDuringCall: existsSync(expectedTarget),
          fileExistedDuringCall: existsSync(targetArg),
        });
        return Promise.resolve({ stdout: 'processed 1 files', stderr: '' });
      };
      const winOut: string[] = [];
      const winErr: string[] = [];
      const winCode = await runSetSecretCommand({
        name: 'qqbot.secret',
        botDir,
        platform: 'win32',
        env: { USERDOMAIN: 'IGNORED_DOM', USERNAME: 'IGNORED_USER' },
        execFile: mockExecOk,
        input: Readable.from([`${secret}\n`]),
        isInteractive: false,
        info: (l) => winOut.push(l),
        errorOut: (l) => winErr.push(l),
      });
      expect(winCode).toBe(0);
      expect(winErr).toEqual([]);
      expect(execCalls).toHaveLength(3);
      expect(execCalls[0]).toMatchObject({ file: 'whoami', args: ['/user', '/fo', 'csv', '/nh'] });
      expect(execCalls[1]?.file).toBe('icacls');
      expect(execCalls[1]?.args[1]).toBe('/inheritance:r');
      expect(execCalls[1]?.args[2]).toBe('/grant:r');
      expect(execCalls[1]?.args[3]).toBe(`*${fakeSid}:(OI)(CI)F`);
      expect(execCalls[2]?.file).toBe('icacls');
      expect(path.basename(execCalls[2]?.args[0] ?? '')).toMatch(/^\.tmp-qqbot\.secret-/);
      expect(execCalls[2]?.fileExistedDuringCall).toBe(true);
      expect(execCalls[2]?.targetExistedDuringCall).toBe(false);
      expect(execCalls[2]?.args[3]).toBe(`*${fakeSid}:F`);
      expect(readFileSync(expectedTarget, 'utf8')).toBe(secret);
      expect(winOut.join('\n')).toContain(`*${fakeSid}`);
      expect(winOut.join('\n')).not.toContain('Alice');
      expect(winOut.join('\n')).not.toContain('WORKGROUP');
      expect(winOut.join('\n')).not.toContain(secret);

      // 1b. Overwrite with --force on Windows tightens .tmp BEFORE overwriting target
      let targetDuringOverwriteAcl: string | null = null;
      const overwriteCode = await runSetSecretCommand({
        name: 'qqbot.secret',
        botDir,
        force: true,
        platform: 'win32',
        execFile: (file, args) => {
          if (file === 'whoami') {
            return Promise.resolve({ stdout: `"WORKGROUP\\\\Alice","${fakeSid}"\r\n`, stderr: '' });
          }
          if (args[0] !== undefined && path.basename(args[0]).startsWith('.tmp-')) {
            targetDuringOverwriteAcl = readFileSync(expectedTarget, 'utf8');
          }
          return Promise.resolve({ stdout: 'processed 1 files', stderr: '' });
        },
        input: Readable.from(['WIN_SECRET_UPDATED\n']),
        isInteractive: false,
        info: () => undefined,
        errorOut: () => undefined,
      });
      expect(overwriteCode).toBe(0);
      expect(targetDuringOverwriteAcl).toBe(secret);
      expect(readFileSync(expectedTarget, 'utf8')).toBe('WIN_SECRET_UPDATED');

      // 2. Failing icacls MUST still write file, print loud warning with manual command, and exit with code 2
      const failExec: CommandExecFileFn = (file) => {
        if (file === 'whoami') {
          return Promise.resolve({
            stdout: `"CORP\\\\Alice","${fakeSid}"\r\n`,
            stderr: '',
          });
        }
        return Promise.reject(new Error('Access is denied (icacls unsupported)'));
      };
      const failOut: string[] = [];
      const failErr: string[] = [];
      const failTarget = path.join(botDir, 'secrets', 'qqbot2.secret');
      const failCode = await runSetSecretCommand({
        name: 'qqbot2.secret',
        botDir,
        platform: 'win32',
        env: { USERNAME: 'Alice' },
        execFile: failExec,
        input: Readable.from([`${secret}\n`]),
        isInteractive: false,
        info: (l) => failOut.push(l),
        errorOut: (l) => failErr.push(l),
      });
      expect(failCode).toBe(2);
      expect(readFileSync(failTarget, 'utf8')).toBe(secret);
      expect(failErr.join('\n')).toContain('严重警告');
      expect(failErr.join('\n')).toContain('icacls');
      expect(failErr.join('\n')).toContain(`*${fakeSid}:F`);
      expect(failErr.join('\n')).toContain(failTarget);
      expect(failErr.join('\n')).not.toContain('.tmp-');
      expect(failOut.join('\n')).toContain('未');
      expect(failOut.join('\n')).not.toContain('已收紧为仅当前用户');
      expect(failOut.join('\n')).not.toContain(secret);
      expect(failErr.join('\n')).not.toContain(secret);

      // 3. Unresolvable whoami SID -> MUST NOT fall back to USERNAME or call icacls; still writes, warns loudly, exits 2
      const noSidExecCalls: string[] = [];
      const noUserOut: string[] = [];
      const noUserErr: string[] = [];
      const noSidCode = await runSetSecretCommand({
        name: 'qqbot3.secret',
        botDir,
        platform: 'win32',
        env: { USERDOMAIN: 'FAKE', USERNAME: 'Alice' },
        execFile: (file) => {
          noSidExecCalls.push(file);
          return Promise.resolve({ stdout: '"User Name","SID"\r\n', stderr: '' });
        },
        input: Readable.from([`${secret}\n`]),
        isInteractive: false,
        info: (l) => noUserOut.push(l),
        errorOut: (l) => noUserErr.push(l),
      });
      expect(noSidCode).toBe(2);
      expect(noSidExecCalls).toEqual(['whoami']);
      expect(noUserErr.join('\n')).toContain('SID');
      expect(noUserErr.join('\n')).toContain('icacls');
      expect(noUserOut.join('\n')).toContain('未');

      // 4. init-bot on simulated win32 resolves SID via whoami /user and invokes icacls *SID:(OI)(CI)F
      const initWinDir = path.join(temp.dir, 'init-win-bot');
      const initExecCalls: Array<{ file: string; args: readonly string[] }> = [];
      const initWinErr: string[] = [];
      const initCode = await runInitBotCommand({
        botDir: initWinDir,
        platform: 'win32',
        execFile: (file, args) => {
          initExecCalls.push({ file, args });
          if (file === 'whoami') {
            return Promise.resolve({ stdout: `"HOST\\\\Bob","${fakeSid}"\r\n`, stderr: '' });
          }
          return Promise.resolve({ stdout: '', stderr: '' });
        },
        info: () => undefined,
        errorOut: (l) => initWinErr.push(l),
      });
      expect(initCode).toBe(0);
      expect(initWinErr).toEqual([]);
      expect(existsSync(path.join(initWinDir, 'secrets'))).toBe(true);
      expect(initExecCalls).toHaveLength(3);
      expect(initExecCalls[0]).toMatchObject({
        file: 'whoami',
        args: ['/user', '/fo', 'csv', '/nh'],
      });
      expect(initExecCalls.slice(1).map((c) => c.args[3])).toEqual([
        `*${fakeSid}:(OI)(CI)F`,
        `*${fakeSid}:(OI)(CI)F`,
      ]);

      // 5. init-bot on win32 with failing icacls emits explicit warning
      const initFailDir = path.join(temp.dir, 'init-win-fail');
      const initFailErr: string[] = [];
      const initFailCode = await runInitBotCommand({
        botDir: initFailDir,
        platform: 'win32',
        execFile: (file) => {
          if (file === 'whoami') {
            return Promise.resolve({ stdout: `"HOST\\\\Bob","${fakeSid}"\r\n`, stderr: '' });
          }
          return Promise.reject(new Error('icacls denied'));
        },
        info: () => undefined,
        errorOut: (l) => initFailErr.push(l),
      });
      expect(initFailCode).toBe(0);
      expect(initFailErr).toHaveLength(2);
      expect(initFailErr.join('\n')).toContain('Windows ACL');
    } finally {
      temp.cleanup();
    }
  });

  it('brb rework: rejects TTY paste with data after newline, cleans up process-level raw mode fallback on exit/SIGINT/SIGTERM, rejects Windows reserved device names & trailing dot/space, caps TTY/pipe input length, and trims whitespace like resolveSecret', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'rework-bot');
      mkdirSync(botDir, { recursive: true });

      // (1) TTY paste containing newline followed by more data MUST fail loudly without partial write
      for (const badPaste of [
        'abcSECRET\ndefTAIL',
        'abcSECRET\r\ndefTAIL\r\n',
        'abcSECRET\n\n',
        '\u001b[200~abcSECRET\ndefTAIL\u001b[201~',
      ]) {
        const tty = createFakeTtyStream();
        const out: string[] = [];
        const err: string[] = [];
        const codePromise = runSetSecretCommand({
          name: 'paste-bad.secret',
          botDir,
          input: tty.stream,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => tty.stream.write(badPaste));
            }
          },
          info: (l) => out.push(l),
          errorOut: (l) => err.push(l),
        });
        expect(await codePromise, `paste=${JSON.stringify(badPaste)}`).toBe(1);
        expect(err.join('\n')).toContain('换行');
        expect(err.join('\n')).not.toContain('abcSECRET');
        expect(err.join('\n')).not.toContain('defTAIL');
        expect(out).toEqual([]);
        expect(tty.rawModeCalls).toEqual([true, false]);
        expect(existsSync(path.join(botDir, 'secrets', 'paste-bad.secret'))).toBe(false);
      }

      // Single trailing newline (\n, \r, \r\n) in TTY still counts as Enter
      for (const [idx, trailing] of ['\n', '\r', '\r\n'].entries()) {
        const name = `trailing-${idx}.secret`;
        const tty = createFakeTtyStream();
        const ttyClock = new ManualClock(1_000);
        const codePromise = runSetSecretCommand({
          name,
          botDir,
          input: tty.stream,
          clock: ttyClock,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => {
                tty.stream.write(`SINGLE_LINE_OK_${idx}${trailing}`);
                void ttyClock.runAll();
              });
            }
          },
          info: () => undefined,
          errorOut: () => undefined,
        });
        expect(await codePromise).toBe(0);
        expect(readFileSync(path.join(botDir, 'secrets', name), 'utf8')).toBe(
          `SINGLE_LINE_OK_${idx}`,
        );
      }

      // (3) Process-level raw mode fallback recovery: exit, SIGINT, SIGTERM registered only while active
      const baseExit = process.listenerCount('exit');
      const baseSigint = process.listenerCount('SIGINT');
      const baseSigterm = process.listenerCount('SIGTERM');

      {
        const tty = createFakeTtyStream();
        const beforeExitListeners = process.listeners('exit');
        let observedCountsDuringRaw = false;
        const p = runSetSecretCommand({
          name: 'sig-raw.secret',
          botDir,
          input: tty.stream,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => {
                expect(tty.stream.isRaw).toBe(true);
                observedCountsDuringRaw =
                  process.listenerCount('exit') === baseExit + 1 &&
                  process.listenerCount('SIGINT') === baseSigint + 1 &&
                  process.listenerCount('SIGTERM') === baseSigterm + 1;
                const addedExit = process
                  .listeners('exit')
                  .find((fn) => !beforeExitListeners.includes(fn));
                // Simulate process exit callback restoring raw mode
                addedExit?.(1);
                expect(tty.stream.isRaw).toBe(false);
                // Complete with SIGINT fallback
                const sigintAdded = process.listeners('SIGINT').at(-1);
                sigintAdded?.('SIGINT');
              });
            }
          },
          info: () => undefined,
          errorOut: () => undefined,
        });
        expect(await p).toBe(1);
        expect(observedCountsDuringRaw).toBe(true);
        expect(tty.stream.isRaw).toBe(false);
        expect(process.listenerCount('exit')).toBe(baseExit);
        expect(process.listenerCount('SIGINT')).toBe(baseSigint);
        expect(process.listenerCount('SIGTERM')).toBe(baseSigterm);
      }

      {
        const tty = createFakeTtyStream();
        const err: string[] = [];
        const p = runSetSecretCommand({
          name: 'sigterm-raw.secret',
          botDir,
          input: tty.stream,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => {
                const sigtermAdded = process.listeners('SIGTERM').at(-1);
                sigtermAdded?.('SIGTERM');
              });
            }
          },
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });
        expect(await p).toBe(1);
        expect(tty.stream.isRaw).toBe(false);
        expect(err.join('\n')).toContain('取消');
        expect(process.listenerCount('exit')).toBe(baseExit);
        expect(process.listenerCount('SIGINT')).toBe(baseSigint);
        expect(process.listenerCount('SIGTERM')).toBe(baseSigterm);
      }

      // (Extra 1) Reject Windows reserved device names (with or without extensions) & trailing dot/space
      for (const reserved of [
        'CON',
        'con',
        'PRN',
        'AUX',
        'NUL',
        'nul.secret',
        'Con.txt.bak',
        'COM1',
        'com9.key',
        'LPT1',
        'lpt9.secret',
        'qqbot.',
        'foo..',
        'qqbot ',
      ]) {
        const err: string[] = [];
        const code = await runSetSecretCommand({
          name: reserved,
          botDir,
          input: Readable.from(['ok\n']),
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });
        expect(code, `reserved=${JSON.stringify(reserved)}`).toBe(1);
        expect(err.join('\n').length).toBeGreaterThan(0);
      }
      // Valid similar names MUST still be allowed
      for (const allowedName of ['console.key', 'null.secret', 'COM10.secret']) {
        expect(
          await runSetSecretCommand({
            name: allowedName,
            botDir,
            input: Readable.from([`val-${allowedName}\n`]),
            isInteractive: false,
            info: () => undefined,
            errorOut: () => undefined,
          }),
          allowedName,
        ).toBe(0);
      }

      // (Extra 2) Bounded input length for BOTH pipe and TTY (stops early, clear error)
      {
        let chunksPulled = 0;
        const hugeStream = new Readable({
          highWaterMark: 1024,
          read() {
            chunksPulled += 1;
            if (chunksPulled > 128) {
              this.push(null);
              return;
            }
            this.push(Buffer.alloc(1024, 65));
          },
        });
        const pipeErr: string[] = [];
        const pipeCode = await runSetSecretCommand({
          name: 'bounded-pipe.secret',
          botDir,
          input: hugeStream,
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => pipeErr.push(l),
        });
        expect(pipeCode).toBe(1);
        expect(pipeErr.join('\n')).toContain(String(DEFAULT_MAX_SECRET_BYTES));
        expect(chunksPulled).toBeLessThan(16);
      }

      {
        const tty = createFakeTtyStream();
        const prompts: string[] = [];
        const ttyErr: string[] = [];
        const ttyCode = await runSetSecretCommand({
          name: 'bounded-tty.secret',
          botDir,
          input: tty.stream,
          promptWrite: (c) => {
            prompts.push(c);
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => {
                tty.stream.write(`${'X'.repeat(DEFAULT_MAX_SECRET_BYTES * 6)}\n`);
              });
            }
          },
          info: () => undefined,
          errorOut: (l) => ttyErr.push(l),
        });
        expect(ttyCode).toBe(1);
        expect(ttyErr.join('\n')).toContain(String(DEFAULT_MAX_SECRET_BYTES));
        const starCount = (prompts.join('').match(/\*/g) ?? []).length;
        expect(starCount).toBeLessThanOrEqual(DEFAULT_MAX_SECRET_BYTES * 4);
        expect(tty.rawModeCalls).toEqual([true, false]);

        // Also abort immediately WITHOUT waiting for trailing newline
        const ttyNoNl = createFakeTtyStream();
        const ttyNoNlErr: string[] = [];
        const ttyNoNlCode = await runSetSecretCommand({
          name: 'bounded-tty-nonl.secret',
          botDir,
          input: ttyNoNl.stream,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => {
                ttyNoNl.stream.write('Z'.repeat(DEFAULT_MAX_SECRET_BYTES * 5));
              });
            }
          },
          info: () => undefined,
          errorOut: (l) => ttyNoNlErr.push(l),
        });
        expect(ttyNoNlCode).toBe(1);
        expect(ttyNoNlErr.join('\n')).toContain(String(DEFAULT_MAX_SECRET_BYTES));
        expect(ttyNoNl.rawModeCalls).toEqual([true, false]);
      }

      // (Extra 3) Trims leading/trailing whitespace like resolveSecret without echoing content
      {
        const pipeOut: string[] = [];
        const pipeCode = await runSetSecretCommand({
          name: 'trimmed-pipe.secret',
          botDir,
          input: Readable.from(['\uFEFF  \t TRIM_PIPE_SECRET_123 \t  \r\n']),
          isInteractive: false,
          info: (l) => pipeOut.push(l),
          errorOut: () => undefined,
        });
        expect(pipeCode).toBe(0);
        expect(readFileSync(path.join(botDir, 'secrets', 'trimmed-pipe.secret'), 'utf8')).toBe(
          'TRIM_PIPE_SECRET_123',
        );
        expect(pipeOut.join('\n')).toContain('20 字符');
        expect(pipeOut.join('\n')).not.toContain('TRIM_PIPE_SECRET_123');

        const tty = createFakeTtyStream();
        const ttyClock = new ManualClock(1_000);
        const ttyOut: string[] = [];
        const ttyPrompts: string[] = [];
        const ttyCode = await runSetSecretCommand({
          name: 'trimmed-tty.secret',
          botDir,
          input: tty.stream,
          clock: ttyClock,
          promptWrite: (c) => {
            ttyPrompts.push(c);
            if (c.includes('输入内容已隐藏')) {
              queueMicrotask(() => {
                tty.stream.write('  TRIM_TTY_SECRET_456  \r\n');
                void ttyClock.runAll();
              });
            }
          },
          info: (l) => ttyOut.push(l),
          errorOut: () => undefined,
        });
        expect(ttyCode).toBe(0);
        expect(readFileSync(path.join(botDir, 'secrets', 'trimmed-tty.secret'), 'utf8')).toBe(
          'TRIM_TTY_SECRET_456',
        );
        expect(ttyOut.join('\n')).toContain('19 字符');
        expect(ttyOut.join('\n')).not.toContain('TRIM_TTY_SECRET_456');
        expect(ttyPrompts.join('')).not.toContain('TRIM_TTY_SECRET_456');
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rejects non-regular-file target paths and scrubs short or long secrets from unexpected errors', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-dir-target');
      mkdirSync(path.join(botDir, 'secrets', 'sub.secret'), { recursive: true });

      const err: string[] = [];
      const code = await runSetSecretCommand({
        name: 'sub.secret',
        botDir,
        force: true,
        input: Readable.from(['SECRET_SHOULD_NOT_WRITE\n']),
        isInteractive: false,
        info: () => undefined,
        errorOut: (l) => err.push(l),
      });
      expect(code).toBe(1);
      expect(err.join('\n')).toContain('不是普通文件');

      expect(
        scrubSetSecretError(new Error('boom: SECRET_LONG_XYZ'), 'SECRET_LONG_XYZ'),
      ).not.toContain('SECRET_LONG_XYZ');
      expect(scrubSetSecretError(new Error('boom: abc'), 'abc')).not.toContain('abc');
    } finally {
      temp.cleanup();
    }
  });

  it('c917a0d rework (A1): enables bracketed paste and rejects cross-chunk paste with newline during bounded wait, while closing bracketed paste on all exit/signal paths', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'rework2-a1');
      mkdirSync(botDir, { recursive: true });

      // (A1a) Cross-chunk paste without bracketed-paste markers: write("abcSECRET\n"), 20ms later write("defTAIL")
      //       MUST be rejected as multiline and MUST enable \x1b[?2004h / disable \x1b[?2004l
      {
        const clock = new ManualClock(1_000);
        const tty = createFakeTtyStream();
        const promptChunks: string[] = [];
        const out: string[] = [];
        const err: string[] = [];
        const promptReady = Promise.withResolvers<void>();

        const cmdPromise = runSetSecretCommand({
          name: 'chunked-paste.secret',
          botDir,
          input: tty.stream,
          clock,
          promptWrite: (c) => {
            promptChunks.push(c);
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: (l) => out.push(l),
          errorOut: (l) => err.push(l),
        });

        await promptReady.promise;
        expect(promptChunks.join('')).toContain('\x1b[?2004h');

        tty.stream.write('abcSECRET\n');
        await clock.advanceBy(20);
        expect(existsSync(path.join(botDir, 'secrets', 'chunked-paste.secret'))).toBe(false);

        tty.stream.write('defTAIL');
        expect(await cmdPromise).toBe(1);
        expect(err.join('\n')).toContain('换行');
        expect(err.join('\n')).not.toContain('abcSECRET');
        expect(err.join('\n')).not.toContain('defTAIL');
        expect(out).toEqual([]);
        expect(tty.rawModeCalls).toEqual([true, false]);
        expect(promptChunks.join('')).toContain('\x1b[?2004l');
        expect(existsSync(path.join(botDir, 'secrets', 'chunked-paste.secret'))).toBe(false);
      }

      // (A1b) Single trailing newline in TTY still submits after bounded settle window and disables bracketed paste
      {
        const clock = new ManualClock(1_000);
        const tty = createFakeTtyStream();
        const promptChunks: string[] = [];
        const promptReady = Promise.withResolvers<void>();

        const cmdPromise = runSetSecretCommand({
          name: 'single-enter-bounded.secret',
          botDir,
          input: tty.stream,
          clock,
          promptWrite: (c) => {
            promptChunks.push(c);
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: () => undefined,
        });

        await promptReady.promise;
        expect(promptChunks.join('')).toContain('\x1b[?2004h');
        tty.stream.write('SINGLE_LINE_BOUNDED_OK\n');
        await clock.advanceBy(20);
        expect(existsSync(path.join(botDir, 'secrets', 'single-enter-bounded.secret'))).toBe(false);

        await clock.runAll();
        expect(await cmdPromise).toBe(0);
        expect(
          readFileSync(path.join(botDir, 'secrets', 'single-enter-bounded.secret'), 'utf8'),
        ).toBe('SINGLE_LINE_BOUNDED_OK');
        expect(tty.rawModeCalls).toEqual([true, false]);
        expect(promptChunks.join('')).toContain('\x1b[?2004l');

        // Split CR + LF across chunks with no trailing data -> still succeeds; CR + LF + data -> rejects
        const splitClock = new ManualClock(1_000);
        const splitTty = createFakeTtyStream();
        const splitReady = Promise.withResolvers<void>();
        const splitPromise = runSetSecretCommand({
          name: 'split-crlf-ok.secret',
          botDir,
          input: splitTty.stream,
          clock: splitClock,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              splitReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: () => undefined,
        });
        await splitReady.promise;
        splitTty.stream.write('SPLIT_CRLF_OK\r');
        await splitClock.advanceBy(20);
        splitTty.stream.write('\n');
        await splitClock.runAll();
        expect(await splitPromise).toBe(0);
        expect(readFileSync(path.join(botDir, 'secrets', 'split-crlf-ok.secret'), 'utf8')).toBe(
          'SPLIT_CRLF_OK',
        );

        const splitBadClock = new ManualClock(1_000);
        const splitBadTty = createFakeTtyStream();
        const splitBadPrompts: string[] = [];
        const splitBadErr: string[] = [];
        const splitBadReady = Promise.withResolvers<void>();
        const splitBadPromise = runSetSecretCommand({
          name: 'split-crlf-bad.secret',
          botDir,
          input: splitBadTty.stream,
          clock: splitBadClock,
          promptWrite: (c) => {
            splitBadPrompts.push(c);
            if (c.includes('输入内容已隐藏')) {
              splitBadReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: (l) => splitBadErr.push(l),
        });
        await splitBadReady.promise;
        splitBadTty.stream.write('FIRST_HALF\r');
        await splitBadClock.advanceBy(20);
        splitBadTty.stream.write('\nSECOND_HALF');
        expect(await splitBadPromise).toBe(1);
        expect(splitBadErr.join('\n')).toContain('换行');
        expect(splitBadPrompts.join('')).toContain('\x1b[?2004l');
      }

      // (A1c) exit / SIGINT / SIGTERM / Ctrl+C paths MUST also disable bracketed paste \x1b[?2004l
      {
        const clock = new ManualClock(1_000);
        const tty = createFakeTtyStream();
        const prompts: string[] = [];
        const beforeExit = process.listeners('exit');
        const promptReady = Promise.withResolvers<void>();

        const cmdPromise = runSetSecretCommand({
          name: 'exit-bracketed.secret',
          botDir,
          input: tty.stream,
          clock,
          promptWrite: (c) => {
            prompts.push(c);
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: () => undefined,
        });

        await promptReady.promise;
        const addedExit = process.listeners('exit').find((fn) => !beforeExit.includes(fn));
        addedExit?.(1);
        expect(tty.stream.isRaw).toBe(false);
        expect(prompts.join('')).toContain('\x1b[?2004l');

        const sigint = process.listeners('SIGINT').at(-1);
        sigint?.('SIGINT');
        expect(await cmdPromise).toBe(1);

        const ttyTerm = createFakeTtyStream();
        const termPrompts: string[] = [];
        const termReady = Promise.withResolvers<void>();
        const termPromise = runSetSecretCommand({
          name: 'term-bracketed.secret',
          botDir,
          input: ttyTerm.stream,
          clock,
          promptWrite: (c) => {
            termPrompts.push(c);
            if (c.includes('输入内容已隐藏')) {
              termReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: () => undefined,
        });
        await termReady.promise;
        process.listeners('SIGTERM').at(-1)?.('SIGTERM');
        expect(await termPromise).toBe(1);
        expect(ttyTerm.stream.isRaw).toBe(false);
        expect(termPrompts.join('')).toContain('\x1b[?2004l');
      }
    } finally {
      temp.cleanup();
    }
  });

  it('c917a0d rework (A2-A5): strips multiple trailing pipe newlines, hides Windows account name, adapts quoting per platform, and cleans up listeners on setRawMode throw', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'rework2-a2');
      mkdirSync(botDir, { recursive: true });

      // (A2) readSecretFromPipe strips multiple trailing newlines while still rejecting internal newlines
      {
        const multiTrailOut: string[] = [];
        const multiTrailCode = await runSetSecretCommand({
          name: 'pipe-multi-trail.secret',
          botDir,
          input: Readable.from(['PIPE_MULTI_TRAIL_OK\n\n\r\n']),
          isInteractive: false,
          info: (l) => multiTrailOut.push(l),
          errorOut: () => undefined,
        });
        expect(multiTrailCode).toBe(0);
        expect(readFileSync(path.join(botDir, 'secrets', 'pipe-multi-trail.secret'), 'utf8')).toBe(
          'PIPE_MULTI_TRAIL_OK',
        );

        const internalErr: string[] = [];
        expect(
          await runSetSecretCommand({
            name: 'pipe-internal-nl.secret',
            botDir,
            input: Readable.from(['PART_1\nPART_2\n\n']),
            isInteractive: false,
            info: () => undefined,
            errorOut: (l) => internalErr.push(l),
          }),
        ).toBe(1);
        expect(internalErr.join('\n')).toContain('换行');
      }

      // (A3) Chinese Windows garbled account name from whoami /user MUST NOT appear in success output (SID only)
      {
        const garbledSid = 'S-1-5-21-111-222-333-1001';
        const winOut: string[] = [];
        const winErr: string[] = [];
        const code = await runSetSecretCommand({
          name: 'win-garbled.secret',
          botDir,
          platform: 'win32',
          execFile: (file) => {
            if (file === 'whoami') {
              return Promise.resolve({
                stdout: `"MYPC\\\\\uFFFD\uFFFD\uFFFD","${garbledSid}"\r\n`,
                stderr: '',
              });
            }
            return Promise.resolve({ stdout: 'processed 1 files', stderr: '' });
          },
          input: Readable.from(['WIN_CN_SECRET\n']),
          isInteractive: false,
          info: (l) => winOut.push(l),
          errorOut: (l) => winErr.push(l),
        });
        expect(code).toBe(0);
        expect(winErr).toEqual([]);
        expect(winOut.join('\n')).toContain(`*${garbledSid}`);
        expect(winOut.join('\n')).not.toContain('MYPC');
        expect(winOut.join('\n')).not.toContain('\uFFFD');
      }

      // (A5) input.setRawMode(true) throws -> cleans up all input/process listeners and rejects cleanly
      {
        const throwingStream = new PassThrough() as PassThrough & TtyLikeInputStream;
        throwingStream.isTTY = true;
        throwingStream.isRaw = false;
        throwingStream.setRawMode = () => {
          throw new Error('setRawMode ENOTTY');
        };

        const baseData = throwingStream.listenerCount('data');
        const baseNewListener = throwingStream.listenerCount('newListener');
        const baseKeypress = throwingStream.listenerCount('keypress');
        const baseEnd = throwingStream.listenerCount('end');
        const baseClose = throwingStream.listenerCount('close');
        const baseError = throwingStream.listenerCount('error');
        const baseExit = process.listenerCount('exit');
        const baseSigint = process.listenerCount('SIGINT');
        const baseSigterm = process.listenerCount('SIGTERM');

        const err: string[] = [];
        const code = await runSetSecretCommand({
          name: 'raw-throw.secret',
          botDir,
          input: throwingStream,
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });
        expect(code).toBe(1);
        expect(err.join('\n')).toContain('setRawMode ENOTTY');
        expect(throwingStream.listenerCount('data')).toBe(baseData);
        expect(throwingStream.listenerCount('newListener')).toBe(baseNewListener);
        expect(throwingStream.listenerCount('keypress')).toBe(baseKeypress);
        expect(throwingStream.listenerCount('end')).toBe(baseEnd);
        expect(throwingStream.listenerCount('close')).toBe(baseClose);
        expect(throwingStream.listenerCount('error')).toBe(baseError);
        expect(process.listenerCount('exit')).toBe(baseExit);
        expect(process.listenerCount('SIGINT')).toBe(baseSigint);
        expect(process.listenerCount('SIGTERM')).toBe(baseSigterm);
      }

      // (A4) Platform-aware quoteCliArg + Windows spaced paths
      {
        const winSpacedBotDir = path.join(temp.dir, 'win bot with spaces');
        mkdirSync(winSpacedBotDir, { recursive: true });
        const initOut: string[] = [];
        await runInitBotCommand({
          botDir: winSpacedBotDir,
          platform: 'win32',
          execFile: (file) => {
            if (file === 'whoami') {
              return Promise.resolve({
                stdout: '"HOST\\\\User","S-1-5-21-1-2-3-100"\r\n',
                stderr: '',
              });
            }
            return Promise.resolve({ stdout: '', stderr: '' });
          },
          info: (l) => initOut.push(l),
          errorOut: () => undefined,
        });
        expect(initOut.join('\n')).toContain(`--bot "${winSpacedBotDir}"`);

        const failErr: string[] = [];
        const failCode = await runSetSecretCommand({
          name: 'spaced.secret',
          botDir: winSpacedBotDir,
          platform: 'win32',
          execFile: (file) => {
            if (file === 'whoami') {
              return Promise.resolve({
                stdout: '"HOST\\\\User","S-1-5-21-1-2-3-100"\r\n',
                stderr: '',
              });
            }
            return Promise.reject(new Error('denied'));
          },
          input: Readable.from(['WIN_SPACED_VAL\n']),
          isInteractive: false,
          info: () => undefined,
          errorOut: (l) => failErr.push(l),
        });
        expect(failCode).toBe(2);
        expect(failErr.join('\n')).toContain(
          `icacls "${path.join(winSpacedBotDir, 'secrets', 'spaced.secret')}"`,
        );

        expect(quoteCliArg('C:\\my bot\\a "b" c', 'win32')).toBe('"C:\\my bot\\a ""b"" c"');
        expect(quoteCliArg('/tmp/my bot/a "b" c', 'linux')).toBe('"/tmp/my bot/a \\"b\\" c"');
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.87 regression: handles promptWrite("\\n") errors and non-abort sleep failures without hanging, and leaves zero extra listeners when setRawMode(true) throws', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'b41-87-bot');
      mkdirSync(botDir, { recursive: true });

      // 1a) finishResolve: promptWrite('\n') throws -> command MUST NOT hang; resolves cleanly and writes secret
      {
        const clock = new ManualClock(1_000);
        const tty = createFakeTtyStream();
        const promptReady = Promise.withResolvers<void>();
        const out: string[] = [];
        const err: string[] = [];

        const cmdPromise = runSetSecretCommand({
          name: 'nl-resolve-throw.secret',
          botDir,
          input: tty.stream,
          clock,
          promptWrite: (c) => {
            if (c === '\n') {
              throw new Error('stdout EPIPE on newline');
            }
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: (l) => out.push(l),
          errorOut: (l) => err.push(l),
        });

        await promptReady.promise;
        tty.stream.write('NL_THROW_RESOLVE_OK\n');
        await clock.runAll();

        expect(await cmdPromise).toBe(0);
        expect(err).toEqual([]);
        expect(readFileSync(path.join(botDir, 'secrets', 'nl-resolve-throw.secret'), 'utf8')).toBe(
          'NL_THROW_RESOLVE_OK',
        );
        expect(tty.rawModeCalls).toEqual([true, false]);
      }

      // 1b) finishCancel: promptWrite('\n') throws on Ctrl+C -> command MUST NOT hang or throw; exits 1 cleanly
      {
        const clock = new ManualClock(1_000);
        const tty = createFakeTtyStream();
        const promptReady = Promise.withResolvers<void>();
        const err: string[] = [];

        const cmdPromise = runSetSecretCommand({
          name: 'nl-cancel-throw.secret',
          botDir,
          input: tty.stream,
          clock,
          promptWrite: (c) => {
            if (c === '\n') {
              throw new Error('stdout EPIPE on cancel newline');
            }
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });

        await promptReady.promise;
        tty.stream.write('PARTIAL\u0003');

        expect(await cmdPromise).toBe(1);
        expect(err.join('\n')).toContain('已取消');
        expect(tty.rawModeCalls).toEqual([true, false]);
        expect(existsSync(path.join(botDir, 'secrets', 'nl-cancel-throw.secret'))).toBe(false);
      }

      // 1c) scheduleSubmit sleep chain rejects with non-abort error -> MUST reject cleanly instead of hanging
      {
        const failingClock: SimClock = {
          now: () => 1_000,
          sleep: () => Promise.reject(new Error('clock sleep failure')),
        };
        const tty = createFakeTtyStream();
        const promptReady = Promise.withResolvers<void>();
        const err: string[] = [];

        const cmdPromise = runSetSecretCommand({
          name: 'sleep-reject.secret',
          botDir,
          input: tty.stream,
          clock: failingClock,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });

        await promptReady.promise;
        tty.stream.write('SLEEP_REJECT_VAL\n');

        expect(await cmdPromise).toBe(1);
        expect(err.join('\n')).toContain('clock sleep failure');
        expect(tty.rawModeCalls).toEqual([true, false]);
        expect(existsSync(path.join(botDir, 'secrets', 'sleep-reject.secret'))).toBe(false);
      }

      // 1d) scheduleSubmit aborted sleep (e.g. Ctrl+C during settle window) -> abort error is ignored cleanly
      {
        const clock = new ManualClock(1_000);
        const tty = createFakeTtyStream();
        const promptReady = Promise.withResolvers<void>();
        const err: string[] = [];

        const cmdPromise = runSetSecretCommand({
          name: 'abort-during-settle.secret',
          botDir,
          input: tty.stream,
          clock,
          promptWrite: (c) => {
            if (c.includes('输入内容已隐藏')) {
              promptReady.resolve();
            }
          },
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });

        await promptReady.promise;
        tty.stream.write('ABORT_DURING_SETTLE\n');
        await clock.advanceBy(20);
        tty.stream.write('\u0003');
        await clock.runAll();

        expect(await cmdPromise).toBe(1);
        expect(err.join('\n')).toContain('已取消');
        expect(err.join('\n')).not.toContain('AbortError');
        expect(tty.rawModeCalls).toEqual([true, false]);
      }

      // 2) setRawMode(true) throws -> zero listener growth on input (including data/newListener) and process
      {
        const throwingStream = new PassThrough() as PassThrough & TtyLikeInputStream;
        throwingStream.isTTY = true;
        throwingStream.isRaw = false;
        throwingStream.setRawMode = () => {
          throw new Error('setRawMode ENOTTY');
        };
        const existingDataListener = (): void => undefined;
        throwingStream.on('data', existingDataListener);

        const baseData = throwingStream.listenerCount('data');
        const baseNewListener = throwingStream.listenerCount('newListener');
        const baseKeypress = throwingStream.listenerCount('keypress');
        const baseEnd = throwingStream.listenerCount('end');
        const baseClose = throwingStream.listenerCount('close');
        const baseError = throwingStream.listenerCount('error');
        const baseExit = process.listenerCount('exit');
        const baseSigint = process.listenerCount('SIGINT');
        const baseSigterm = process.listenerCount('SIGTERM');

        const err: string[] = [];
        const code = await runSetSecretCommand({
          name: 'raw-throw-data-count.secret',
          botDir,
          input: throwingStream,
          info: () => undefined,
          errorOut: (l) => err.push(l),
        });

        expect(code).toBe(1);
        expect(err.join('\n')).toContain('setRawMode ENOTTY');
        expect(throwingStream.listenerCount('data')).toBe(baseData);
        expect(throwingStream.listenerCount('newListener')).toBe(baseNewListener);
        expect(throwingStream.listenerCount('keypress')).toBe(baseKeypress);
        expect(throwingStream.listenerCount('end')).toBe(baseEnd);
        expect(throwingStream.listenerCount('close')).toBe(baseClose);
        expect(throwingStream.listenerCount('error')).toBe(baseError);
        expect(process.listenerCount('exit')).toBe(baseExit);
        expect(process.listenerCount('SIGINT')).toBe(baseSigint);
        expect(process.listenerCount('SIGTERM')).toBe(baseSigterm);

        throwingStream.off('data', existingDataListener);
      }
    } finally {
      temp.cleanup();
    }
  }, 2_000);
});
