import { ENV_PREFIX, envVarName } from './constants.js';
import type { AppConfig, RedactedAppConfig } from './schema.js';

export const REDACTED_VALUE = '[REDACTED]';
const SENSITIVE_HEADER_PATTERN =
  /(authorization|auth|api[-_]?key|token|secret|cookie|session|credential|password|passwd)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function extractHeaderSecretTokens(headerName: string, headerValue: string): string[] {
  if (!SENSITIVE_HEADER_PATTERN.test(headerName) || headerValue.length === 0) {
    return [];
  }

  const tokens = new Set<string>([headerValue]);
  const lower = headerName.toLowerCase();

  if (lower.includes('cookie')) {
    for (const part of headerValue.split(';')) {
      const eqIdx = part.indexOf('=');
      if (eqIdx !== -1) {
        const val = part.slice(eqIdx + 1).trim();
        if (val.length >= 4) {
          tokens.add(val);
        }
      }
    }
  } else {
    const match = /^(?:bearer|basic|qqbot)\s+(.+)$/i.exec(headerValue.trim());
    if (match?.[1] !== undefined && match[1].trim().length >= 4) {
      tokens.add(match[1].trim());
    }
  }

  return [...tokens];
}

export function expandSecretVariants(secrets: readonly string[]): string[] {
  const expanded = new Set<string>();

  for (const secret of secrets) {
    if (secret.length < 4) {
      continue;
    }
    expanded.add(secret);

    const b64 = Buffer.from(secret, 'utf8').toString('base64');
    if (b64.length >= 4) {
      expanded.add(b64);
    }

    const b64Url = Buffer.from(secret, 'utf8').toString('base64url');
    if (b64Url.length >= 4) {
      expanded.add(b64Url);
    }

    const urlEncoded = encodeURIComponent(secret);
    if (urlEncoded.length >= 4) {
      expanded.add(urlEncoded);
    }
  }

  return [...expanded].sort((a, b) => b.length - a.length);
}

export function redactHeaders(
  headers: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (headers === undefined) {
    return undefined;
  }
  const redacted: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    redacted[key] = SENSITIVE_HEADER_PATTERN.test(key) ? REDACTED_VALUE : value;
  }
  return redacted;
}

export function scrubSecrets(text: string, secrets: readonly string[]): string {
  if (text.length === 0) {
    return text;
  }

  let sanitized = text;
  const variants = expandSecretVariants(secrets);
  for (const secret of variants) {
    sanitized = sanitized.split(secret).join(REDACTED_VALUE);
  }

  return sanitized
    .replace(/(\bapi[-_]?key["']?[ \t]*[:=][ \t]*["']?)([^\s\r\n,}"']+)/gi, `$1${REDACTED_VALUE}`)
    .replace(
      /(\bauthorization["']?[ \t]*[:=][ \t]*["']?)(?:(?:bearer|basic|qqbot)[ \t]+)?([^\s\r\n,}"']+)/gi,
      `$1${REDACTED_VALUE}`,
    )
    .replace(
      /(\b(?:x-[a-z0-9-]*?(?:token|api[-_]?key|auth|secret)|(?:access|auth|bot|session|refresh|id)[-_]?token|(?:app|client)[-_]?secret|token)["']?[ \t]*[:=][ \t]*["']?)(?:(?:bearer|basic|qqbot)[ \t]+)?([^\s\r\n,}"']+)/gi,
      `$1${REDACTED_VALUE}`,
    )
    .replace(/(\b(?:set-)?cookie["']?[ \t]*[:=][ \t]*)([^\r\n]+)/gi, `$1${REDACTED_VALUE}`);
}

export function collectRawSecrets(raw: unknown, env: NodeJS.ProcessEnv): string[] {
  const secrets = new Set<string>();

  if (isRecord(raw)) {
    const llm = raw['llm'];
    if (isRecord(llm) && Array.isArray(llm['providers'])) {
      for (const item of llm['providers']) {
        if (!isRecord(item)) {
          continue;
        }
        const apiKey = item['apiKey'];
        if (typeof apiKey === 'string' && apiKey.length > 0) {
          secrets.add(apiKey);
        }
        const apiKeyEnv = item['apiKeyEnv'];
        if (typeof apiKeyEnv === 'string' && apiKeyEnv.length > 0) {
          const envValue = env[apiKeyEnv];
          if (typeof envValue === 'string' && envValue.length > 0) {
            secrets.add(envValue);
          }
        }
        const headers = item['headers'];
        if (isRecord(headers)) {
          for (const [headerName, headerValue] of Object.entries(headers)) {
            if (typeof headerValue === 'string') {
              for (const token of extractHeaderSecretTokens(headerName, headerValue)) {
                secrets.add(token);
              }
            }
          }
        }
      }
    }
    const qqbot = raw['qqbot'];
    if (isRecord(qqbot)) {
      const secretEnv = qqbot['secretEnv'];
      if (typeof secretEnv === 'string' && secretEnv.length > 0) {
        const envValue = env[secretEnv];
        if (typeof envValue === 'string' && envValue.length > 0) {
          secrets.add(envValue);
        }
      }
    }
  }

  const qqbotSecretEnvName = env[envVarName('QQBOT_SECRET_ENV')];
  if (typeof qqbotSecretEnvName === 'string' && qqbotSecretEnvName.trim().length > 0) {
    const envValue = env[qqbotSecretEnvName.trim()];
    if (typeof envValue === 'string' && envValue.length > 0) {
      secrets.add(envValue);
    }
  }

  const providerKeyPrefix = `${ENV_PREFIX}LLM_PROVIDER_`;
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === 'string' &&
      value.length > 0 &&
      key.startsWith(providerKeyPrefix) &&
      key.endsWith('_API_KEY') &&
      key.length > providerKeyPrefix.length + '_API_KEY'.length
    ) {
      secrets.add(value);
    }
  }

  return [...secrets];
}

export function redactConfig(config: AppConfig): RedactedAppConfig {
  return {
    ...config,
    llm: {
      ...config.llm,
      providers: config.llm.providers.map((provider) => {
        const redactedHeaders = redactHeaders(provider.headers);
        return {
          ...provider,
          apiKey: REDACTED_VALUE,
          ...(redactedHeaders !== undefined ? { headers: redactedHeaders } : {}),
        };
      }),
    },
  };
}

export const DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS = 20;

export function redactUserIdForLog(userId: string): string {
  const chars = Array.from(userId);
  if (chars.length <= 4) {
    return '***';
  }
  if (chars.length <= 8) {
    return `${chars.slice(0, 2).join('')}***`;
  }
  return `${chars.slice(0, 4).join('')}...${chars.slice(-4).join('')}`;
}

export function redactGroupIdForLog(
  platform: string,
  groupId: string,
  showContent = false,
): string {
  if (platform === 'sim' || showContent) {
    return groupId;
  }
  return redactUserIdForLog(groupId);
}

export function redactGroupKeyForLog(groupKey: string, showContent = false): string {
  if (showContent) {
    return groupKey;
  }
  const sepIdx = groupKey.indexOf(':');
  if (sepIdx > 0 && sepIdx + 1 < groupKey.length) {
    const platform = groupKey.slice(0, sepIdx);
    const groupId = groupKey.slice(sepIdx + 1);
    return `${platform}:${redactGroupIdForLog(platform, groupId, false)}`;
  }
  return redactOpenIdsInText(groupKey);
}

export function redactNicknameForLog(nickname: string): string {
  const singleLine = nickname.replace(/[\r\n]+/g, ' ').trim();
  const chars = Array.from(singleLine);
  if (chars.length <= 1) {
    return '***';
  }
  if (chars.length === 2) {
    return `${chars[0]!}...`;
  }
  return `${chars.slice(0, 2).join('')}...`;
}

export function truncateTextForLog(
  text: string,
  maxCodePoints: number = DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS,
): { readonly text: string; readonly truncated: boolean; readonly totalCodePoints: number } {
  const singleLine = text.replace(/[\r\n]+/g, ' ');
  const chars = Array.from(singleLine);
  const totalCodePoints = chars.length;
  if (totalCodePoints <= maxCodePoints) {
    return { text: singleLine, truncated: false, totalCodePoints };
  }
  return {
    text: `${chars.slice(0, maxCodePoints).join('')}...(共${totalCodePoints}字)`,
    truncated: true,
    totalCodePoints,
  };
}

const KNOWN_TECH_ALNUM_TOKENS: ReadonlySet<string> = new Set([
  'sha256sum',
  'sha512sum',
  'sha384sum',
  'md5sum',
  'base64url',
]);

/**
 * Heuristic detector for OpenID-shaped tokens embedded in logs or error messages.
 *
 * Deliberate precision trade-offs (b41.54):
 * - Pure numeric tokens of 8-15 digits (e.g. `123456789012`) are NOT redacted so 11-digit
 *   phone numbers, 13-digit millisecond timestamps, and error codes remain readable.
 * - Pure alphabetic non-hex tokens of >=8 chars (e.g. `ABCDEFGH`) are NOT redacted so ordinary
 *   English words and identifiers remain readable.
 * - Note: the config allowlist schema (`^[A-Za-z0-9_-]{8,128}$`) permits those two shapes, so
 *   hypothetical OpenIDs matching only those excluded shapes would pass through unredacted.
 *   Official QQ Bot docs and captured samples do not provide an exhaustive official specification
 *   for all possible OpenID character distributions.
 */
function looksLikeOpenIdToken(token: string): boolean {
  if (token.length < 8) {
    return false;
  }

  let hasLetter = false;
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  let hasSep = false;
  let isAllHex = true;

  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      hasDigit = true;
    } else if (code >= 65 && code <= 90) {
      hasLetter = true;
      hasUpper = true;
      if (code > 70) {
        isAllHex = false;
      }
    } else if (code >= 97 && code <= 122) {
      hasLetter = true;
      hasLower = true;
      if (code > 102) {
        isAllHex = false;
      }
    } else if (code === 45 || code === 95) {
      hasSep = true;
      isAllHex = false;
    } else {
      isAllHex = false;
    }
  }

  if (!hasLetter && !hasDigit) {
    return false;
  }

  // Pure hex down to the 8-char schema floor when hex letters are present, plus >=16-digit tokens.
  if (isAllHex && (hasLetter || token.length >= 16)) {
    return true;
  }

  // Mixed letter + digit tokens (including base64url with '-' / '_'), excluding ISO date prefixes,
  // standard hyphenated codes (e.g. ISO-8859-1, report-2026-final), and known tool words.
  if (hasLetter && hasDigit) {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(token)) {
      return false;
    }
    if (/^[A-Z]{2,8}-\d{1,5}(?:-\d{1,5})*$/.test(token)) {
      return false;
    }
    if (/^[a-z]{2,}(?:-(?:[a-z]{2,}|\d{1,4}))+$/.test(token)) {
      return false;
    }
    if (KNOWN_TECH_ALNUM_TOKENS.has(token)) {
      return false;
    }
    return true;
  }

  // Base64url-style tokens without digits: '-' or '_' combined with non-Title-Case mixed case.
  if (hasSep && hasUpper && hasLower) {
    const parts = token.split(/[-_]+/).filter((p) => p.length > 0);
    const allTitleCase = parts.length > 0 && parts.every((p) => /^[A-Z][a-z]*$/.test(p));
    if (!allTitleCase) {
      return true;
    }
  }

  return false;
}

function isHighConfidenceHexOpenId(token: string): boolean {
  if (/^[0-9A-Fa-f]{16,}$/.test(token)) {
    return true;
  }
  return /(?:^|[-_])[0-9A-Fa-f]{16,}(?:$|[-_])/.test(token);
}

function isQqbotApiIdSegment(fullText: string, offset: number): boolean {
  const before = fullText.slice(Math.max(0, offset - 11), offset);
  return before.endsWith('/v2/groups/') || before.endsWith('/v2/users/');
}

function isPathOrFilenameToken(fullText: string, offset: number, length: number): boolean {
  if (isQqbotApiIdSegment(fullText, offset)) {
    return false;
  }
  const prevChar = offset > 0 ? fullText[offset - 1] : '';
  const endIdx = offset + length;
  const nextChar = endIdx < fullText.length ? fullText[endIdx] : '';
  if (prevChar === '/' || prevChar === '\\' || nextChar === '/' || nextChar === '\\') {
    return true;
  }
  if (nextChar === '.') {
    const trailing = fullText.slice(endIdx);
    if (/^\.[A-Za-z][A-Za-z0-9]{0,7}(?=$|[\s:)\]}'",;!?/\\])/.test(trailing)) {
      return true;
    }
  }
  return false;
}

function isSha256PrefixLabelToken(fullText: string, offset: number, token: string): boolean {
  return (
    /^[0-9a-f]{8,12}$/.test(token) && fullText.slice(Math.max(0, offset - 7), offset) === 'sha256='
  );
}

export function redactOpenIdsInText(text: string): string {
  const redactedTags = text.replace(
    /<qqbot-at-user\b[^>]*\bid\s*=\s*["']?([A-Za-z0-9_-]{3,})["']?[^>]*\/?>/gi,
    (_fullTag, uid: string) => `<qqbot-at-user id="${redactUserIdForLog(uid)}" />`,
  );
  return redactedTags.replace(
    /<@([A-Za-z0-9_-]{5,})>|(?<![A-Za-z0-9])(ROBOT\d+\.\d+_[A-Za-z0-9_.\-!]{4,})|([A-Za-z0-9_-]{8,})/g,
    (
      match: string,
      mentionId: string | undefined,
      robotId: string | undefined,
      genericId: string | undefined,
      offset: number,
      fullText: string,
    ): string => {
      if (mentionId !== undefined) {
        return `<@${redactUserIdForLog(mentionId)}>`;
      }
      if (robotId !== undefined) {
        return redactUserIdForLog(robotId);
      }
      if (genericId !== undefined) {
        if (isHighConfidenceHexOpenId(genericId)) {
          return redactUserIdForLog(genericId);
        }
        if (
          isPathOrFilenameToken(fullText, offset, genericId.length) ||
          isSha256PrefixLabelToken(fullText, offset, genericId)
        ) {
          return genericId;
        }
        return looksLikeOpenIdToken(genericId) ? redactUserIdForLog(genericId) : genericId;
      }
      return match;
    },
  );
}

export function redactErrorTextForLog(
  text: string,
  showContent = false,
  maxCodePoints: number = DEFAULT_VERBOSE_TEXT_MAX_CODEPOINTS,
): string {
  if (showContent) {
    return text;
  }
  const redactedIds = redactOpenIdsInText(text);
  const prefixMatch = /^([A-Za-z0-9_.\-/ ()[\]]{1,48}:\s*)(.+)$/s.exec(redactedIds);
  if (prefixMatch?.[1] !== undefined && prefixMatch[2] !== undefined) {
    const truncatedBody = truncateTextForLog(prefixMatch[2], maxCodePoints).text;
    return `${prefixMatch[1]}${truncatedBody}`;
  }
  return truncateTextForLog(redactedIds, maxCodePoints).text;
}
