import { createHash } from 'node:crypto';
import type { LookupAddress, LookupOneOptions } from 'node:dns';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import { clampTimerDelayMs } from '../adapters/qqbot/constants.js';
import {
  IMAGE_MAGIC_MIN_PREFIX_BYTES,
  canPossiblyMatchImageMagic,
  detectImageMagic,
  isBlockedMediaContentType,
  type SupportedImageExt,
  type SupportedImageMime,
} from './magic.js';
import {
  MediaSecurityError,
  scrubMediaUrls,
  validateMediaUrl,
  validateResolvedIps,
  type ResolvedIpRecord,
} from './validator.js';

export type MediaDownloadErrorCode =
  | 'security_rejected'
  | 'size_limit_exceeded'
  | 'timeout'
  | 'invalid_image'
  | 'http_error'
  | 'network_error'
  | 'aborted';

export class MediaDownloadError extends Error {
  public readonly code: MediaDownloadErrorCode;
  public readonly statusCode: number | undefined;

  constructor(
    code: MediaDownloadErrorCode,
    message: string,
    options?: { readonly statusCode?: number; readonly cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'MediaDownloadError';
    this.code = code;
    this.statusCode = options?.statusCode;
  }
}

export type MediaDnsLookupFn = (hostname: string) => Promise<readonly ResolvedIpRecord[]>;

export interface DownloadMediaImageOptions {
  readonly url: string;
  readonly allowedHosts: readonly string[];
  readonly maxFileBytes: number;
  readonly timeoutMs: number;
  readonly maxRedirects?: number;
  readonly clock?: SimClock;
  readonly signal?: AbortSignal;
  /**
   * Explicit test-only override permitting local loopback HTTP/HTTPS servers.
   * MUST remain false in production.
   */
  readonly allowLoopbackForTests?: boolean;
  /**
   * Optional test-only port restriction when `allowLoopbackForTests` is `true`.
   */
  readonly allowedLoopbackPortsForTests?: readonly number[];
  /**
   * Test-only injectable DNS lookup hook (used for DNS rebinding tests).
   */
  readonly dnsLookup?: MediaDnsLookupFn;
}

export interface DownloadedMediaImage {
  readonly bytes: Buffer;
  readonly mime: SupportedImageMime;
  readonly ext: SupportedImageExt;
  readonly sha256: string;
  readonly size: number;
}

class RedirectSignal {
  public readonly location: string;

  constructor(location: string) {
    this.location = location;
  }
}

function defaultDnsLookup(hostname: string): Promise<readonly ResolvedIpRecord[]> {
  return dns.lookup(hostname, { all: true, verbatim: true });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function buildSafeLookupOption(params: {
  readonly dnsLookup: MediaDnsLookupFn;
  readonly allowLoopbackForTests: boolean;
  readonly isLoopbackOverride: boolean;
}): (
  hostname: string,
  options:
    | LookupOneOptions
    | number
    | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
  callback?: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void {
  return (hostname, optionsOrCb, maybeCb) => {
    const cb =
      typeof optionsOrCb === 'function'
        ? (optionsOrCb as (
            err: NodeJS.ErrnoException | null,
            address: string | LookupAddress[],
            family?: number,
          ) => void)
        : maybeCb;
    if (cb === undefined) {
      return;
    }

    const optsObj = typeof optionsOrCb === 'object' && optionsOrCb !== null ? optionsOrCb : {};
    const wantAll = (optsObj as { all?: boolean }).all === true;

    const resolvePromise: Promise<readonly ResolvedIpRecord[]> =
      params.isLoopbackOverride && hostname.trim().toLowerCase() === 'localhost'
        ? Promise.resolve([{ address: '127.0.0.1', family: 4 }])
        : params.dnsLookup(hostname);

    resolvePromise
      .then((records) => {
        const validated = validateResolvedIps(records, {
          allowLoopbackForTests: params.allowLoopbackForTests,
        });
        if (wantAll) {
          cb(
            null,
            validated.map((item) => ({ address: item.address, family: item.family })),
          );
        } else {
          const first = validated[0]!;
          cb(null, first.address, first.family);
        }
      })
      .catch((error: unknown) => {
        const wrapped =
          error instanceof MediaSecurityError
            ? error
            : new MediaSecurityError('图片域名解析失败或被安全策略拒绝');
        cb(wrapped, '');
      });
  };
}

function executeSingleHttpGet(params: {
  readonly targetUrl: URL;
  readonly isLoopbackOverride: boolean;
  readonly maxFileBytes: number;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly isTimedOut: () => boolean;
  readonly allowLoopbackForTests: boolean;
  readonly dnsLookup: MediaDnsLookupFn;
  readonly knownUrls: string[];
}): Promise<Buffer | RedirectSignal> {
  return new Promise<Buffer | RedirectSignal>((resolve, reject) => {
    if (params.signal.aborted) {
      reject(
        params.isTimedOut()
          ? new MediaDownloadError('timeout', `图片下载超时 (${params.timeoutMs}ms)`)
          : new MediaDownloadError('aborted', '图片下载已取消'),
      );
      return;
    }

    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let activeRes: http.IncomingMessage | null = null;

    const cleanupListeners = (): void => {
      params.signal.removeEventListener('abort', onAbort);
    };

    const fail = (err: MediaDownloadError): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      activeRes?.destroy();
      activeReq?.destroy();
      reject(err);
    };

    const succeed = (result: Buffer | RedirectSignal): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      resolve(result);
    };

    const onAbort = (): void => {
      if (params.isTimedOut()) {
        fail(new MediaDownloadError('timeout', `图片下载超时 (${params.timeoutMs}ms)`));
      } else {
        fail(new MediaDownloadError('aborted', '图片下载已取消'));
      }
    };
    params.signal.addEventListener('abort', onAbort, { once: true });

    const requestFn = params.targetUrl.protocol === 'https:' ? https.request : http.request;
    const lookupFn = buildSafeLookupOption({
      dnsLookup: params.dnsLookup,
      allowLoopbackForTests: params.allowLoopbackForTests,
      isLoopbackOverride: params.isLoopbackOverride,
    });

    try {
      activeReq = requestFn(
        params.targetUrl,
        {
          method: 'GET',
          agent: false,
          headers: {
            Accept: 'image/png,image/jpeg,image/gif,image/webp,*/*;q=0.1',
          },
          ...(params.targetUrl.protocol === 'https:' ? { rejectUnauthorized: true } : {}),
          lookup: lookupFn as unknown as http.RequestOptions['lookup'],
        },
        (res) => {
          activeRes = res;
          const status = res.statusCode ?? 0;

          if (status >= 300 && status < 400) {
            const rawLoc = res.headers.location;
            const loc = typeof rawLoc === 'string' ? rawLoc : undefined;
            res.destroy();
            if (typeof loc !== 'string' || loc.trim().length === 0) {
              fail(
                new MediaDownloadError('security_rejected', '图片重定向响应缺少有效的 Location 头'),
              );
              return;
            }
            params.knownUrls.push(loc.trim());
            succeed(new RedirectSignal(loc.trim()));
            return;
          }

          if (status === 413) {
            fail(
              new MediaDownloadError(
                'size_limit_exceeded',
                `图片大小超过上限 (${params.maxFileBytes} 字节)`,
                { statusCode: status },
              ),
            );
            return;
          }

          if (status < 200 || status >= 300) {
            fail(
              new MediaDownloadError('http_error', `图片下载失败 (HTTP ${status})`, {
                statusCode: status,
              }),
            );
            return;
          }

          if (isBlockedMediaContentType(res.headers['content-type'])) {
            fail(new MediaDownloadError('invalid_image', '图片响应 Content-Type 不合法'));
            return;
          }

          const rawLen = res.headers['content-length'];
          if (typeof rawLen === 'string' && rawLen.trim().length > 0) {
            const declared = Number(rawLen.trim());
            if (!Number.isNaN(declared) && declared > params.maxFileBytes) {
              fail(
                new MediaDownloadError(
                  'size_limit_exceeded',
                  `图片大小超过上限 (${params.maxFileBytes} 字节)`,
                ),
              );
              return;
            }
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          let magicChecked = false;
          const prefixParts: Buffer[] = [];
          let prefixLen = 0;

          res.on('data', (chunk: Buffer | string) => {
            if (settled) {
              return;
            }
            const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
            if (buf.byteLength === 0) {
              return;
            }

            totalBytes += buf.byteLength;
            if (totalBytes > params.maxFileBytes) {
              fail(
                new MediaDownloadError(
                  'size_limit_exceeded',
                  `图片流式大小超过上限 (${params.maxFileBytes} 字节)`,
                ),
              );
              return;
            }

            if (!magicChecked) {
              prefixParts.push(buf);
              prefixLen += buf.byteLength;
              const prefix =
                prefixParts.length === 1 ? prefixParts[0]! : Buffer.concat(prefixParts, prefixLen);
              if (!canPossiblyMatchImageMagic(prefix)) {
                fail(new MediaDownloadError('invalid_image', '文件头校验失败：不是支持的图片格式'));
                return;
              }
              if (prefixLen >= IMAGE_MAGIC_MIN_PREFIX_BYTES) {
                magicChecked = true;
              }
            }

            chunks.push(buf);
          });

          res.on('end', () => {
            if (settled) {
              return;
            }
            if (!res.complete) {
              fail(new MediaDownloadError('network_error', '图片响应流未完整结束'));
              return;
            }
            const full = Buffer.concat(chunks, totalBytes);
            if (full.byteLength === 0 || detectImageMagic(full) === null) {
              fail(new MediaDownloadError('invalid_image', '文件头校验失败：不是支持的图片格式'));
              return;
            }
            succeed(full);
          });

          res.on('error', (err: Error) => {
            if (params.isTimedOut()) {
              fail(new MediaDownloadError('timeout', `图片下载超时 (${params.timeoutMs}ms)`));
              return;
            }
            if (params.signal.aborted || isAbortError(err)) {
              fail(new MediaDownloadError('aborted', '图片下载已取消'));
              return;
            }
            const safeMsg = scrubMediaUrls(err.message, params.knownUrls);
            fail(new MediaDownloadError('network_error', `图片流读取失败: ${safeMsg}`));
          });
        },
      );

      activeReq.on('error', (err: Error) => {
        if (err instanceof MediaSecurityError) {
          fail(new MediaDownloadError('security_rejected', err.message));
          return;
        }
        if (params.isTimedOut()) {
          fail(new MediaDownloadError('timeout', `图片下载超时 (${params.timeoutMs}ms)`));
          return;
        }
        if (params.signal.aborted || isAbortError(err)) {
          fail(new MediaDownloadError('aborted', '图片下载已取消'));
          return;
        }
        const safeMsg = scrubMediaUrls(err.message, params.knownUrls);
        fail(new MediaDownloadError('network_error', `图片下载连接异常: ${safeMsg}`));
      });

      activeReq.end();
    } catch (error: unknown) {
      if (error instanceof MediaSecurityError) {
        fail(new MediaDownloadError('security_rejected', error.message));
        return;
      }
      const rawMsg = error instanceof Error ? error.message : String(error);
      const safeMsg = scrubMediaUrls(rawMsg, params.knownUrls);
      fail(new MediaDownloadError('network_error', `发起图片请求失败: ${safeMsg}`));
    }
  });
}

/**
 * Securely streams and validates an inbound image URL:
 * - Enforces HTTPS + host allowlist (or test-only loopback override)
 * - Blocks private/loopback IPs including DNS rebinding before TCP connect
 * - Follows redirects ONLY within the allowlist up to `maxRedirects`
 * - Enforces streaming byte size limit, total download timeout, and image magic-byte check
 * - Never includes URL or `rkey` in thrown errors
 */
export async function downloadMediaImage(
  options: DownloadMediaImageOptions,
): Promise<DownloadedMediaImage> {
  const maxFileBytes = Math.max(1, options.maxFileBytes);
  const timeoutMs = clampTimerDelayMs(options.timeoutMs, 1);
  const maxRedirects = Math.max(0, options.maxRedirects ?? 3);
  const clock = options.clock ?? new SystemClock();
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const allowLoopbackForTests = options.allowLoopbackForTests === true;
  const knownUrls = [options.url];

  const overallCtrl = new AbortController();
  let timedOut = false;

  const onExternalAbort = (): void => {
    overallCtrl.abort(options.signal?.reason);
  };
  if (options.signal?.aborted) {
    overallCtrl.abort(options.signal.reason);
  } else {
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timerAbort = new AbortController();
  void clock
    .sleep(timeoutMs, timerAbort.signal)
    .then(() => {
      timedOut = true;
      overallCtrl.abort(new Error('media_download_timeout'));
    })
    .catch(() => undefined);

  try {
    let currentUrl = options.url;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      let validated;
      try {
        validated = validateMediaUrl(currentUrl, {
          allowedHosts: options.allowedHosts,
          allowLoopbackForTests,
          ...(options.allowedLoopbackPortsForTests !== undefined
            ? { allowedLoopbackPortsForTests: options.allowedLoopbackPortsForTests }
            : {}),
        });
      } catch (error: unknown) {
        if (error instanceof MediaSecurityError) {
          throw new MediaDownloadError('security_rejected', error.message);
        }
        throw error;
      }

      const outcome = await executeSingleHttpGet({
        targetUrl: validated.parsed,
        isLoopbackOverride: validated.isLoopbackOverride,
        maxFileBytes,
        timeoutMs,
        signal: overallCtrl.signal,
        isTimedOut: () => timedOut,
        allowLoopbackForTests,
        dnsLookup,
        knownUrls,
      });

      if (outcome instanceof RedirectSignal) {
        if (hop >= maxRedirects) {
          throw new MediaDownloadError('security_rejected', '图片重定向次数超出上限');
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(outcome.location, validated.parsed).toString();
        } catch {
          throw new MediaDownloadError('security_rejected', '图片重定向目标 URL 无效');
        }
        knownUrls.push(nextUrl);
        currentUrl = nextUrl;
        continue;
      }

      const magic = detectImageMagic(outcome);
      if (magic === null) {
        throw new MediaDownloadError('invalid_image', '文件头校验失败：不是支持的图片格式');
      }
      const sha256 = createHash('sha256').update(outcome).digest('hex');
      return {
        bytes: outcome,
        mime: magic.mime,
        ext: magic.ext,
        sha256,
        size: outcome.byteLength,
      };
    }

    throw new MediaDownloadError('security_rejected', '图片重定向次数超出上限');
  } catch (error: unknown) {
    if (error instanceof MediaDownloadError) {
      const safeMsg = scrubMediaUrls(error.message, knownUrls);
      if (safeMsg === error.message) {
        throw error;
      }
      throw new MediaDownloadError(error.code, safeMsg, {
        ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
      });
    }
    if (error instanceof MediaSecurityError) {
      throw new MediaDownloadError('security_rejected', scrubMediaUrls(error.message, knownUrls));
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new MediaDownloadError(
      timedOut ? 'timeout' : overallCtrl.signal.aborted ? 'aborted' : 'network_error',
      scrubMediaUrls(rawMsg, knownUrls),
    );
  } finally {
    timerAbort.abort();
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}
