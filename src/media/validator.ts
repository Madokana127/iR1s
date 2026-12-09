import net from 'node:net';

export class MediaSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaSecurityError';
  }
}

export interface IpClassification {
  readonly isPrivateOrReserved: boolean;
  readonly isLoopback: boolean;
  readonly reason?: string;
}

function classifyIpv4Octets(a: number, b: number, c: number): IpClassification {
  if (a === 127) {
    return { isPrivateOrReserved: true, isLoopback: true, reason: 'ipv4_loopback' };
  }
  if (a === 0) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_unspecified' };
  }
  if (a === 10) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_private_10' };
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_cgnat' };
  }
  if (a === 169 && b === 254) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_link_local' };
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_private_172' };
  }
  if (a === 192 && b === 0 && c === 0) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_ietf_reserved' };
  }
  if (a === 192 && b === 0 && c === 2) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_test_net_1' };
  }
  if (a === 192 && b === 31 && c === 196) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_as112' };
  }
  if (a === 192 && b === 88 && c === 99) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_6to4_relay' };
  }
  if (a === 192 && b === 168) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_private_192_168' };
  }
  if (a === 192 && b === 175 && c === 48) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_as112_direct' };
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_benchmarking' };
  }
  if (a === 198 && b === 51 && c === 100) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_test_net_2' };
  }
  if (a === 203 && b === 0 && c === 113) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_test_net_3' };
  }
  if (a >= 224) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv4_multicast_or_reserved' };
  }
  return { isPrivateOrReserved: false, isLoopback: false };
}

function parseIpv6ToWords(ip: string): Uint16Array | null {
  const lower = ip.toLowerCase();
  const doubleColonParts = lower.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseSegmentList = (part: string): number[] | null => {
    if (part.length === 0) {
      return [];
    }
    const items = part.split(':');
    const words: number[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      if (item.includes('.')) {
        if (i !== items.length - 1) {
          return null;
        }
        const v4Parts = item.split('.');
        if (v4Parts.length !== 4) {
          return null;
        }
        const octets = v4Parts.map((p) => Number(p));
        if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
          return null;
        }
        words.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(item)) {
          return null;
        }
        words.push(Number.parseInt(item, 16));
      }
    }
    return words;
  };

  if (doubleColonParts.length === 1) {
    const words = parseSegmentList(doubleColonParts[0]!);
    if (words === null || words.length !== 8) {
      return null;
    }
    return Uint16Array.from(words);
  }

  const left = parseSegmentList(doubleColonParts[0]!);
  const right = parseSegmentList(doubleColonParts[1]!);
  if (left === null || right === null) {
    return null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) {
    return null;
  }
  const full = [...left, ...new Array<number>(missing).fill(0), ...right];
  if (full.length !== 8) {
    return null;
  }
  return Uint16Array.from(full);
}

/**
 * Classifies an IPv4 or IPv6 address literal for SSRF prevention (loopback, RFC1918,
 * link-local, CGNAT, ULA, IPv4-mapped IPv6, NAT64, Teredo, 6to4, multicast, reserved).
 */
export function classifyIpAddress(rawIp: string): IpClassification {
  const clean = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (clean.length === 0) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'empty_ip' };
  }
  if (clean.includes('%')) {
    return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_zone_id' };
  }

  if (net.isIPv4(clean)) {
    const octets = clean.split('.').map((p) => Number(p));
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'invalid_ipv4' };
    }
    return classifyIpv4Octets(octets[0]!, octets[1]!, octets[2]!);
  }

  if (net.isIPv6(clean)) {
    const words = parseIpv6ToWords(clean);
    if (words === null) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'invalid_ipv6' };
    }
    const w0 = words[0]!;
    const w1 = words[1]!;
    const w2 = words[2]!;
    const w3 = words[3]!;
    const w4 = words[4]!;
    const w5 = words[5]!;
    const w6 = words[6]!;
    const w7 = words[7]!;

    const allZeroPrefix6 = w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0;
    if (allZeroPrefix6 && w6 === 0 && w7 === 0) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_unspecified' };
    }
    if (allZeroPrefix6 && w6 === 0 && w7 === 1) {
      return { isPrivateOrReserved: true, isLoopback: true, reason: 'ipv6_loopback' };
    }
    // ::ffff:0:0/96 (IPv4-mapped) or ::/96 (IPv4-compatible)
    if (
      (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xffff) ||
      allZeroPrefix6
    ) {
      const a = (w6 >> 8) & 0xff;
      const b = w6 & 0xff;
      const c = (w7 >> 8) & 0xff;
      return classifyIpv4Octets(a, b, c);
    }
    // 64:ff9b::/96 or 64:ff9b:1::/48 (NAT64)
    if (
      w0 === 0x0064 &&
      w1 === 0xff9b &&
      (w2 === 1 || (w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0))
    ) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_nat64' };
    }
    // 100::/64 (Discard-Only)
    if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_discard' };
    }
    // 2001:2::/48 (Benchmarking, RFC 5180)
    if (w0 === 0x2001 && w1 === 0x0002 && w2 === 0) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_benchmarking' };
    }
    // 2001:4:112::/48 (AS112-v6, RFC 7535)
    if (w0 === 0x2001 && w1 === 0x0004 && w2 === 0x0112) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_as112' };
    }
    // 2001:10::/28 (Deprecated ORCHID, RFC 4843) & 2001:20::/28 (ORCHIDv2, RFC 7343)
    if (w0 === 0x2001 && ((w1 & 0xfff0) === 0x0010 || (w1 & 0xfff0) === 0x0020)) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_orchid' };
    }
    // 2001:db8::/32 (Documentation, RFC 3849) & 3fff::/20 (Documentation, RFC 9637)
    if ((w0 === 0x2001 && w1 === 0x0db8) || (w0 === 0x3fff && (w1 & 0xf000) === 0)) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_documentation' };
    }
    // 2620:4f:8000::/48 (Direct Delegation AS112 Service, RFC 7534)
    if (w0 === 0x2620 && w1 === 0x004f && w2 === 0x8000) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_as112_direct' };
    }
    // 5f00::/16 (SRv6 SIDs, RFC 9602)
    if (w0 === 0x5f00) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_srv6' };
    }
    // 2001::/32 (Teredo) or 2002::/16 (6to4)
    if ((w0 === 0x2001 && w1 === 0) || w0 === 0x2002) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_tunnel' };
    }
    // fc00::/7 (Unique Local Address)
    if ((w0 & 0xfe00) === 0xfc00) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_ula' };
    }
    // fe80::/10 (Link-Local)
    if ((w0 & 0xffc0) === 0xfe80) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_link_local' };
    }
    // fec0::/10 (Deprecated Site-Local)
    if ((w0 & 0xffc0) === 0xfec0) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_site_local' };
    }
    // ff00::/8 (Multicast)
    if ((w0 & 0xff00) === 0xff00) {
      return { isPrivateOrReserved: true, isLoopback: false, reason: 'ipv6_multicast' };
    }
    return { isPrivateOrReserved: false, isLoopback: false };
  }

  return { isPrivateOrReserved: true, isLoopback: false, reason: 'unknown_ip_format' };
}

export function isLoopbackHostnameOrIp(hostname: string): boolean {
  const clean = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (clean === 'localhost') {
    return true;
  }
  if (net.isIP(clean) !== 0) {
    return classifyIpAddress(clean).isLoopback;
  }
  return false;
}

export function matchesAllowedMediaHost(
  hostname: string,
  allowedHosts: readonly string[],
): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (host.length === 0 || host.endsWith('.')) {
    return false;
  }
  if (net.isIP(host) !== 0 || /^\d+(?:\.\d+)*$/.test(host)) {
    return false;
  }
  if (host.split('.').some((label) => label.startsWith('xn--'))) {
    return false;
  }

  for (const rawPattern of allowedHosts) {
    const pattern = rawPattern.trim().toLowerCase();
    if (pattern.length === 0) {
      continue;
    }
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // '.example.com'
      if (suffix.length > 1 && host.endsWith(suffix) && host.length > suffix.length) {
        return true;
      }
    } else if (host === pattern) {
      return true;
    }
  }
  return false;
}

export interface ValidateMediaUrlOptions {
  readonly allowedHosts: readonly string[];
  /**
   * Explicit test-only loopback override (`127.0.0.1`, `localhost`, `::1`).
   * MUST stay `false` in production.
   */
  readonly allowLoopbackForTests?: boolean;
  /**
   * Optional test-only port restriction when `allowLoopbackForTests` is `true`
   * so tests can reject redirects to other local ports.
   */
  readonly allowedLoopbackPortsForTests?: readonly number[];
}

export interface ValidatedMediaUrl {
  readonly parsed: URL;
  readonly normalizedHost: string;
  readonly isLoopbackOverride: boolean;
}

/**
 * Validates an untrusted inbound media URL without leaking the URL or `rkey` in errors.
 */
export function validateMediaUrl(
  rawUrl: string,
  options: ValidateMediaUrlOptions,
): ValidatedMediaUrl {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new MediaSecurityError('图片 URL 格式无效');
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new MediaSecurityError('图片 URL 不得包含内嵌凭据');
  }

  const normalizedHost = parsed.hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (normalizedHost.length === 0 || normalizedHost.endsWith('.')) {
    throw new MediaSecurityError('图片 URL 主机名无效');
  }
  if (normalizedHost.split('.').some((label) => label.startsWith('xn--'))) {
    throw new MediaSecurityError('拒绝包含 IDN Punycode 的图片域名');
  }

  if (isLoopbackHostnameOrIp(normalizedHost)) {
    if (options.allowLoopbackForTests !== true) {
      throw new MediaSecurityError('拒绝下载回环地址图片');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new MediaSecurityError('本地测试图片协议无效');
    }
    if (options.allowedLoopbackPortsForTests !== undefined) {
      const effectivePort =
        parsed.port !== '' ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
      if (!options.allowedLoopbackPortsForTests.includes(effectivePort)) {
        throw new MediaSecurityError('测试回环端口不在允许列表内');
      }
    }
    return {
      parsed,
      normalizedHost,
      isLoopbackOverride: true,
    };
  }

  if (parsed.protocol !== 'https:') {
    throw new MediaSecurityError('图片下载仅允许使用 HTTPS 协议');
  }
  if (parsed.port !== '') {
    throw new MediaSecurityError('图片下载拒绝连接非默认端口');
  }
  if (net.isIP(normalizedHost) !== 0 || /^\d+(?:\.\d+)*$/.test(normalizedHost)) {
    throw new MediaSecurityError('图片下载拒绝直接连接 IP 地址');
  }
  if (!matchesAllowedMediaHost(normalizedHost, options.allowedHosts)) {
    throw new MediaSecurityError('图片主机不在允许名单内');
  }

  return {
    parsed,
    normalizedHost,
    isLoopbackOverride: false,
  };
}

export interface ResolvedIpRecord {
  readonly address: string;
  readonly family: number;
}

export function validateResolvedIps(
  addresses: readonly ResolvedIpRecord[],
  options: { readonly allowLoopbackForTests?: boolean } = {},
): readonly ResolvedIpRecord[] {
  if (addresses.length === 0) {
    throw new MediaSecurityError('域名解析未返回有效地址');
  }
  for (const entry of addresses) {
    const classification = classifyIpAddress(entry.address);
    if (classification.isPrivateOrReserved) {
      if (options.allowLoopbackForTests === true && classification.isLoopback) {
        continue;
      }
      throw new MediaSecurityError('拒绝连接解析到内网或保留地址的图片主机');
    }
  }
  return addresses;
}

/**
 * Redacts all known URLs, HTTP(S) URL strings, and `rkey`/query secrets from log or error strings.
 */
export function scrubMediaUrls(text: string, knownUrls: readonly string[] = []): string {
  if (text.length === 0) {
    return text;
  }

  const tokens = new Set<string>();
  for (const rawUrl of knownUrls) {
    if (rawUrl.length === 0) {
      continue;
    }
    tokens.add(rawUrl);
    const noHash = rawUrl.split('#')[0];
    if (noHash && noHash.length >= 4) {
      tokens.add(noHash);
    }
    const noQuery = rawUrl.split(/[?#]/)[0];
    if (noQuery && noQuery.length >= 8) {
      tokens.add(noQuery);
    }
    try {
      const parsed = new URL(rawUrl);
      if (parsed.search.length >= 4) {
        tokens.add(parsed.search);
      }
      for (const value of parsed.searchParams.values()) {
        if (value.length >= 4) {
          tokens.add(value);
          tokens.add(encodeURIComponent(value));
        }
      }
    } catch {
      // Ignore malformed URLs while collecting scrub tokens.
    }
  }

  let sanitized = text;
  const sortedTokens = [...tokens].sort((a, b) => b.length - a.length);
  for (const token of sortedTokens) {
    sanitized = sanitized.split(token).join('[REDACTED_URL]');
  }

  return sanitized
    .replace(/https?:\/\/[^\s"'<>()[\]]+/gi, '[REDACTED_URL]')
    .replace(/([?&](?:rkey|token|auth|sig|sign|key|secret)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/(\brkey\s*[=:]\s*)[^\s,;'"&)}\]]+/gi, '$1[REDACTED]');
}
