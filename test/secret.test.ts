import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  APP_SLUG,
  DEFAULT_MAX_SECRET_BYTES,
  SecretResolveError,
  resolveOptionalSecret,
  resolveSecret,
} from '../src/config/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-secret-test-`)));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('resolveSecret / resolveOptionalSecret', () => {
  it('resolves from environment variable and rejects unset/empty/invalid env names', async () => {
    const res = await resolveSecret({
      envVar: 'TEST_SECRET_VAR',
      env: { TEST_SECRET_VAR: 'secret-from-env-xyz' },
    });
    expect(res.source).toBe('env');
    expect(res.value).toBe('secret-from-env-xyz');
    expect(res.originLabel).toBe('env:TEST_SECRET_VAR');
    expect(res.warnings).toEqual([]);

    await expect(resolveSecret({ envVar: 'UNSET_SECRET_VAR', env: {} })).rejects.toThrow(
      SecretResolveError,
    );
    await expect(resolveSecret({ envVar: '123-BAD', env: {} })).rejects.toThrow(SecretResolveError);
    await expect(resolveOptionalSecret({})).resolves.toBeUndefined();
    await expect(resolveSecret({})).rejects.toThrow(SecretResolveError);
  });

  it('resolves from file, trims whitespace/newlines/BOM, checks POSIX permissions, and rejects missing/empty/oversized files without leaking content', async () => {
    const temp = createTempDir();
    const tokenValue = 'FAKE_SECRET_RECOGNIZABLE_TOKEN_XYZ_987';
    const tokenFile = path.join(temp.dir, 'llbot.token');
    const emptyFile = path.join(temp.dir, 'empty.token');
    const hugeFile = path.join(temp.dir, 'huge.token');
    const missingFile = path.join(temp.dir, 'does-not-exist.token');

    try {
      // File with BOM, leading spaces, and trailing CRLF
      writeFileSync(tokenFile, `\uFEFF  ${tokenValue}\r\n\n`, { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(tokenFile, 0o600);
      }

      const strictWarnings: string[] = [];
      const strictRes = await resolveSecret({
        filePath: tokenFile,
        platform: process.platform === 'win32' ? 'win32' : 'linux',
        warn: (w) => strictWarnings.push(w),
      });
      expect(strictRes.source).toBe('file');
      expect(strictRes.value).toBe(tokenValue);
      expect(strictRes.warnings).toEqual([]);
      expect(strictWarnings).toEqual([]);
      expect(strictRes.originLabel).not.toContain(tokenValue);

      // Loose permissions on POSIX emit warning recommending chmod 600 without failing
      if (process.platform !== 'win32') {
        chmodSync(tokenFile, 0o644);
        const looseWarnings: string[] = [];
        const looseRes = await resolveSecret({
          filePath: tokenFile,
          platform: 'linux',
          warn: (w) => looseWarnings.push(w),
        });
        expect(looseRes.value).toBe(tokenValue);
        expect(looseWarnings).toHaveLength(1);
        expect(looseWarnings[0]).toContain('chmod 600');
        expect(looseWarnings[0]).not.toContain(tokenValue);

        // Windows skips POSIX permission checks cleanly
        const winWarnings: string[] = [];
        const winRes = await resolveSecret({
          filePath: tokenFile,
          platform: 'win32',
          warn: (w) => winWarnings.push(w),
        });
        expect(winRes.value).toBe(tokenValue);
        expect(winWarnings).toEqual([]);
      }

      // Empty file (whitespace only) -> error
      writeFileSync(emptyFile, '   \r\n\t  ', 'utf8');
      await expect(resolveSecret({ filePath: emptyFile })).rejects.toThrow('为空');

      // Missing file -> error
      await expect(resolveSecret({ filePath: missingFile })).rejects.toThrow('无法读取');

      // Directory instead of file -> error
      const subDir = path.join(temp.dir, 'sub');
      mkdirSync(subDir);
      await expect(resolveSecret({ filePath: subDir })).rejects.toThrow('不是普通文件');

      // Oversized file (> 512 bytes) -> error and never leaks secret content
      const oversizedToken = `SECRET_OVERFLOW_${'A'.repeat(DEFAULT_MAX_SECRET_BYTES + 20)}`;
      writeFileSync(hugeFile, oversizedToken, 'utf8');
      let errMsg = '';
      try {
        await resolveSecret({ filePath: hugeFile });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg).toContain('512');
      expect(errMsg).not.toContain('SECRET_OVERFLOW_');

      // Mutual exclusion: envVar + filePath together
      await expect(
        resolveSecret({ envVar: 'TOK_ENV', filePath: tokenFile, env: { TOK_ENV: 'abc' } }),
      ).rejects.toThrow('不能同时指定');

      // b41.51 item 3: reject multiline secret file and multiline env secret without leaking content
      const multiLineFile = path.join(temp.dir, 'multiline.secret');
      writeFileSync(multiLineFile, 'FIRST_SECRET_LINE\nSECOND_SECRET_LINE\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      if (process.platform !== 'win32') {
        chmodSync(multiLineFile, 0o600);
      }
      let multiErr = '';
      try {
        await resolveSecret({ filePath: multiLineFile });
      } catch (err) {
        multiErr = err instanceof Error ? err.message : String(err);
      }
      expect(multiErr).toContain('多行');
      expect(multiErr).not.toContain('FIRST_SECRET_LINE');
      expect(multiErr).not.toContain('SECOND_SECRET_LINE');

      const crlfMultiFile = path.join(temp.dir, 'multiline-crlf.secret');
      writeFileSync(crlfMultiFile, 'LINE_ONE\r\nLINE_TWO', { encoding: 'utf8', mode: 0o600 });
      if (process.platform !== 'win32') {
        chmodSync(crlfMultiFile, 0o600);
      }
      await expect(resolveSecret({ filePath: crlfMultiFile })).rejects.toThrow(SecretResolveError);

      await expect(
        resolveSecret({
          envVar: 'MULTI_ENV_SECRET',
          env: { MULTI_ENV_SECRET: 'part1\npart2' },
        }),
      ).rejects.toThrow('换行符');

      // Quote paths with spaces in chmod 600 guidance
      if (process.platform !== 'win32') {
        const spacedDir = path.join(temp.dir, 'dir with space');
        mkdirSync(spacedDir, { recursive: true });
        const spacedFile = path.join(spacedDir, 'my.secret');
        writeFileSync(spacedFile, `${tokenValue}\n`, 'utf8');
        chmodSync(spacedFile, 0o644);
        const spacedWarnings: string[] = [];
        await resolveSecret({
          filePath: spacedFile,
          platform: 'linux',
          warn: (w) => spacedWarnings.push(w),
        });
        expect(spacedWarnings[0]).toContain(`chmod 600 "${spacedFile}"`);
      }
    } finally {
      temp.cleanup();
    }
  });
});
