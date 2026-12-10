import { constants as fsConstants } from 'node:fs';
import { open, stat } from 'node:fs/promises';

export type SafeReadUtf8ErrorKind =
  'missing' | 'not_regular_file' | 'too_large' | 'invalid_utf8' | 'io_error';

export type SafeReadUtf8Result =
  | {
      readonly ok: true;
      readonly text: string;
    }
  | {
      readonly ok: false;
      readonly kind: SafeReadUtf8ErrorKind;
      readonly reason: string;
    };

export interface SafeReadUtf8Options {
  readonly maxBytes: number;
  readonly label: string;
  readonly missingReason: string;
  readonly readErrorPrefix: string;
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Safely reads a small untrusted UTF-8 text file without blocking on FIFOs/devices
 * and without reading past `maxBytes`:
 * 1) `stat()` first (follows symlinks) to reject non-regular files and oversized files before opening;
 * 2) `open(..., O_RDONLY | O_NONBLOCK)` (where defined) + post-open `handle.stat()` to close the TOCTOU window;
 * 3) bounded loop reading at most `maxBytes + 1` bytes, followed by strict UTF-8 decoding.
 */
export async function safeReadUtf8File(
  filePath: string,
  options: SafeReadUtf8Options,
): Promise<SafeReadUtf8Result> {
  const { maxBytes, label, missingReason, readErrorPrefix } = options;
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    const preStat = await stat(filePath);
    if (!preStat.isFile()) {
      return {
        ok: false,
        kind: 'not_regular_file',
        reason: `${label} 不是普通文件`,
      };
    }
    if (preStat.size > maxBytes) {
      return {
        ok: false,
        kind: 'too_large',
        reason: `${label} 超过大小上限 (${preStat.size} > ${maxBytes} 字节)`,
      };
    }

    const nonBlockFlag = typeof fsConstants.O_NONBLOCK === 'number' ? fsConstants.O_NONBLOCK : 0;
    handle = await open(filePath, fsConstants.O_RDONLY | nonBlockFlag);
    const st = await handle.stat();
    if (!st.isFile()) {
      return {
        ok: false,
        kind: 'not_regular_file',
        reason: `${label} 不是普通文件`,
      };
    }
    if (st.size > maxBytes) {
      return {
        ok: false,
        kind: 'too_large',
        reason: `${label} 超过大小上限 (${st.size} > ${maxBytes} 字节)`,
      };
    }

    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead <= maxBytes) {
      const { bytesRead } = await handle.read(buf, totalRead, maxBytes + 1 - totalRead, null);
      if (bytesRead === 0) {
        break;
      }
      totalRead += bytesRead;
    }

    if (totalRead > maxBytes) {
      return {
        ok: false,
        kind: 'too_large',
        reason: `${label} 超过大小上限 (>${maxBytes} 字节)`,
      };
    }

    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, totalRead));
    } catch {
      return {
        ok: false,
        kind: 'invalid_utf8',
        reason: `${label} 不是合法的 UTF-8 编码文本`,
      };
    }

    return { ok: true, text };
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return {
        ok: false,
        kind: 'missing',
        reason: missingReason,
      };
    }
    if (code === 'EISDIR') {
      return {
        ok: false,
        kind: 'not_regular_file',
        reason: `${label} 不是普通文件`,
      };
    }
    return {
      ok: false,
      kind: 'io_error',
      reason: `${readErrorPrefix} (${code ?? 'IO_ERROR'})`,
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
