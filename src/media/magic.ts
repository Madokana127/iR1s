export type SupportedImageMime = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

export type SupportedImageExt = 'jpg' | 'png' | 'gif' | 'webp';

export interface ImageMagicMatch {
  readonly mime: SupportedImageMime;
  readonly ext: SupportedImageExt;
}

export const IMAGE_MAGIC_MIN_PREFIX_BYTES = 12;

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_SIG = [0xff, 0xd8, 0xff] as const;
const GIF87_SIG = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] as const;
const GIF89_SIG = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] as const;
const RIFF_SIG = [0x52, 0x49, 0x46, 0x46] as const;
const WEBP_SIG = [0x57, 0x45, 0x42, 0x50] as const;

const ALLOWED_RESPONSE_CONTENT_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/x-png',
  'image/gif',
  'image/webp',
  'application/octet-stream',
  'binary/octet-stream',
]);

function matchesBytesAt(buf: Buffer, offset: number, sig: readonly number[]): boolean {
  if (buf.byteLength < offset + sig.length) {
    return false;
  }
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[offset + i] !== sig[i]) {
      return false;
    }
  }
  return true;
}

function matchesPrefixBytes(buf: Buffer, sig: readonly number[]): boolean {
  const count = Math.min(buf.byteLength, sig.length);
  for (let i = 0; i < count; i += 1) {
    if (buf[i] !== sig[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Authoritatively detects supported image format from file magic bytes (PNG/JPEG/GIF/WebP).
 */
export function detectImageMagic(bytes: Buffer): ImageMagicMatch | null {
  if (matchesBytesAt(bytes, 0, PNG_SIG)) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (matchesBytesAt(bytes, 0, JPEG_SIG)) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (matchesBytesAt(bytes, 0, GIF87_SIG) || matchesBytesAt(bytes, 0, GIF89_SIG)) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (matchesBytesAt(bytes, 0, RIFF_SIG) && matchesBytesAt(bytes, 8, WEBP_SIG)) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

/**
 * Streaming prefix check: returns `false` as soon as received leading bytes cannot match
 * any supported image signature (allowing early stream abort on non-image payloads).
 */
export function canPossiblyMatchImageMagic(prefix: Buffer): boolean {
  if (prefix.byteLength === 0) {
    return true;
  }
  if (matchesPrefixBytes(prefix, PNG_SIG)) {
    return true;
  }
  if (matchesPrefixBytes(prefix, JPEG_SIG)) {
    return true;
  }
  if (matchesPrefixBytes(prefix, GIF87_SIG) || matchesPrefixBytes(prefix, GIF89_SIG)) {
    return true;
  }
  if (matchesPrefixBytes(prefix, RIFF_SIG)) {
    if (prefix.byteLength <= 8) {
      return true;
    }
    const checkEnd = Math.min(prefix.byteLength, 12);
    for (let i = 8; i < checkEnd; i += 1) {
      if (prefix[i] !== WEBP_SIG[i - 8]) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Rejects explicitly non-image or dangerous MIME types (HTML, SVG, XML, text, scripts, JSON)
 * while leaving actual format verification to `detectImageMagic`.
 */
export function isBlockedMediaContentType(rawContentType: string | null | undefined): boolean {
  if (rawContentType === null || rawContentType === undefined) {
    return false;
  }
  const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType.length === 0) {
    return false;
  }
  return !ALLOWED_RESPONSE_CONTENT_TYPES.has(mediaType);
}
