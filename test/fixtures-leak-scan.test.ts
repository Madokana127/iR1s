import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LEAK_SCAN_RULES,
  scanDirectoryForLeaks,
  type LeakScanRule,
} from '../src/capture/index.js';

/**
 * Configurable repository fixture leak scan rules.
 * Ensures no un-anonymized QQ numbers, real nicknames, emails, phone numbers,
 * rkey/token URLs, or local machine paths are committed under test/fixtures/.
 */
const FIXTURE_LEAK_RULES: readonly LeakScanRule[] = [
  ...DEFAULT_LEAK_SCAN_RULES,
  {
    id: 'bearer-or-sk-token',
    description: '疑似 API 密钥或 Bearer 令牌残余',
    pattern: /\b(?:sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/g,
    category: 'custom-rule',
  },
  {
    id: 'tencent-real-cdn-host',
    description: '疑似真实腾讯媒体 CDN 域名未替换为 example.invalid',
    pattern: /\b(?:multimedia\.nt\.qq\.com\.cn|gxh\.vip\.qq\.com|p\.qpic\.cn)\b/gi,
    category: 'custom-rule',
  },
];

describe('repository test/fixtures leak scan', () => {
  it('contains zero un-anonymized data across all files in test/fixtures', async () => {
    const fixturesDir = path.resolve(process.cwd(), 'test', 'fixtures');
    expect(existsSync(fixturesDir)).toBe(true);

    const { scannedFiles, findings } = await scanDirectoryForLeaks(fixturesDir, {
      extraRules: FIXTURE_LEAK_RULES,
    });

    expect(scannedFiles.length).toBeGreaterThan(0);
    expect(findings).toEqual([]);
  });
});
