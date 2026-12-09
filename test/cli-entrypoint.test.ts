import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import { APP_NAME, APP_SLUG } from '../src/config/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function resolveCliBinEntry(): {
  version: string;
  binWithExt: string;
  binWithoutExt: string;
  binFileUrl: string;
} {
  const raw = readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8').replace(/^\uFEFF/, '');
  const pkg = JSON.parse(raw) as {
    name: string;
    version: string;
    bin: Record<string, string>;
  };
  expect(pkg.name).toBe(APP_SLUG);
  const relativeBin = pkg.bin[APP_SLUG];
  if (!relativeBin) {
    throw new Error(`Missing bin entry for "${APP_SLUG}" in package.json`);
  }
  const binWithExt = path.resolve(REPO_ROOT, relativeBin);
  const binWithoutExt = binWithExt.replace(/\.js$/, '');
  const binFileUrl = pathToFileURL(binWithExt).href;
  return {
    version: pkg.version,
    binWithExt,
    binWithoutExt,
    binFileUrl,
  };
}

function runNodeProcess(
  args: readonly string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (status) => {
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

describe('CLI compiled entrypoint integration', () => {
  beforeAll(async () => {
    const entry = resolveCliBinEntry();
    if (!existsSync(entry.binWithExt)) {
      const tscBin = path.join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
      await execFileAsync(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], {
        cwd: REPO_ROOT,
      });
    }
  });

  it('prints version and exits 0 when invoked with .js extension', async () => {
    const entry = resolveCliBinEntry();
    const res = await runNodeProcess([entry.binWithExt, '--version']);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout.trim()).toBe(`${APP_NAME} v${entry.version}`);
    expect(res.stdout.startsWith(APP_NAME)).toBe(true);
  });

  it('prints version and exits 0 when invoked without .js extension', async () => {
    const entry = resolveCliBinEntry();
    const res = await runNodeProcess([entry.binWithoutExt, '--version']);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout.trim()).toBe(`${APP_NAME} v${entry.version}`);
  });

  it('prints version and exits 0 when invoked via --entry-url file:// URL', async () => {
    const entry = resolveCliBinEntry();
    const res = await runNodeProcess([
      '--no-warnings',
      '--entry-url',
      entry.binFileUrl,
      '--version',
    ]);
    expect(res.status).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout.trim()).toBe(`${APP_NAME} v${entry.version}`);
  });

  it('propagates non-zero exit code when CLI rejects unknown subcommand without extension', async () => {
    const entry = resolveCliBinEntry();
    const res = await runNodeProcess([entry.binWithoutExt, 'unknown-subcommand']);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('未知子命令');
  });
});
