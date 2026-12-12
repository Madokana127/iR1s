import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { APP_SLUG, createDefaultToolsConfig } from '../src/config/index.js';
import {
  METADATA_TOOL_SCHEMA_KEYWORDS,
  SUPPORTED_TOOL_SCHEMA_KEYWORDS,
  SUPPORTED_TOOL_SCHEMA_TYPES,
  ToolAuditLogger,
  ToolRegistry,
  VALIDATED_TOOL_SCHEMA_KEYWORDS,
  createDemoBuiltinToolProvider,
  sanitizeToolOutputText,
  summarizeToolArgs,
  truncateUtf8Bytes,
  validateToolArguments,
  validateToolParametersSchema,
  type SupportedToolSchemaType,
  type ToolAuditRecord,
  type ToolAuditWriter,
  type ToolCallContext,
  type ToolOutput,
  type ToolProvider,
  type ToolSpec,
} from '../src/tools/index.js';

const NOW = 1_765_000_000_000;

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-tools-`));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeProvider(
  id: string,
  tools: readonly ToolSpec[],
  handler: (
    name: string,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ) => Promise<ToolOutput> | ToolOutput,
): ToolProvider & { closed: boolean } {
  const provider = {
    id,
    closed: false,
    listTools: () => tools,
    call: async (name: string, args: Record<string, unknown>, ctx: ToolCallContext) =>
      handler(name, args, ctx),
    close: () => {
      provider.closed = true;
      return Promise.resolve();
    },
  };
  return provider;
}

describe('M4-1 ToolRegistry, sanitization, schema validation, limits, and audit', () => {
  it('validates tool names, reserved names, duplicate names, and tightens limits without loosening ceilings', () => {
    const registry = new ToolRegistry({
      config: {
        ...createDefaultToolsConfig(),
        enabled: true,
        timeoutMs: 4_000,
        maxResultBytes: 2_048,
        maxCallsPerMinute: 4,
      },
    });

    // Rejects reserved names
    for (const reserved of ['send_messages', 'stay_silent']) {
      expect(() =>
        registry.registerProvider(
          makeFakeProvider(
            `bad-${reserved}`,
            [
              {
                name: reserved,
                description: 'bad',
                parameters: { type: 'object', properties: {} },
                limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 2 },
                source: { kind: 'extension', id: 'bad' },
              },
            ],
            () => ({ ok: true, text: 'nope' }),
          ),
        ),
      ).toThrow();
    }

    // Rejects invalid tool names
    for (const badName of ['', 'has space', 'bad.name', 'a'.repeat(65)]) {
      expect(() =>
        registry.registerProvider(
          makeFakeProvider(
            'bad-name',
            [
              {
                name: badName,
                description: 'bad',
                parameters: { type: 'object', properties: {} },
                limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 2 },
                source: { kind: 'extension', id: 'bad' },
              },
            ],
            () => ({ ok: true, text: 'nope' }),
          ),
        ),
      ).toThrow();
    }

    // Registers valid tool with oversized limits -> clamped to host config ceilings (4000, 2048, 4)
    registry.registerProvider(
      makeFakeProvider(
        'p1',
        [
          {
            name: 'lookup_item',
            description: 'lookup',
            parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
            limits: { timeoutMs: 30_000, maxResultBytes: 99_999, maxCallsPerMinute: 100 },
            source: { kind: 'builtin', id: 'p1' },
          },
          {
            name: 'tight_tool',
            description: 'tight',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 500, maxResultBytes: 128, maxCallsPerMinute: 1 },
            source: { kind: 'builtin', id: 'p1' },
          },
        ],
        () => ({ ok: true, text: 'ok' }),
      ),
    );

    const listed = registry.listTools({ protocolMode: 'tools' });
    expect(listed).toHaveLength(2);
    expect(listed.find((t) => t.name === 'lookup_item')?.limits).toEqual({
      timeoutMs: 4_000,
      maxResultBytes: 2_048,
      maxCallsPerMinute: 4,
    });
    expect(listed.find((t) => t.name === 'tight_tool')?.limits).toEqual({
      timeoutMs: 500,
      maxResultBytes: 128,
      maxCallsPerMinute: 1,
    });

    // Rejects duplicate tool name
    expect(() =>
      registry.registerProvider(
        makeFakeProvider(
          'p2',
          [
            {
              name: 'lookup_item',
              description: 'dup',
              parameters: { type: 'object', properties: {} },
              limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 2 },
              source: { kind: 'extension', id: 'p2' },
            },
          ],
          () => ({ ok: true, text: 'dup' }),
        ),
      ),
    ).toThrow();

    // json mode returns empty tools list
    expect(registry.listTools({ protocolMode: 'json' })).toEqual([]);
  });

  it('filters tools by group allowlist and enabled flag', async () => {
    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true },
    });

    registry.registerProvider(
      makeFakeProvider(
        'group-scoped',
        [
          {
            name: 'group_tool',
            description: 'group only',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'group-scoped' },
          },
        ],
        () => ({ ok: true, text: 'allowed' }),
      ),
      { enabled: true, groups: ['qqbot:g-allowed'] },
    );

    registry.registerProvider(
      makeFakeProvider(
        'disabled-ext',
        [
          {
            name: 'disabled_tool',
            description: 'disabled',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'disabled-ext' },
          },
        ],
        () => ({ ok: true, text: 'never' }),
      ),
      { enabled: false, groups: 'all' },
    );

    expect(registry.listTools({ groupKey: 'qqbot:g-allowed' }).map((t) => t.name)).toEqual([
      'group_tool',
    ]);
    expect(registry.listTools({ groupKey: 'onebot11:g-allowed' }).map((t) => t.name)).toEqual([]);
    expect(registry.listTools({ groupKey: 'qqbot:g-other' }).map((t) => t.name)).toEqual([]);

    const deniedRes = await registry.executeToolCall({
      name: 'group_tool',
      args: {},
      groupKey: 'qqbot:g-other',
      groupId: 'g-other',
      turnId: 't-1',
      round: 0,
    });
    expect(deniedRes.ok).toBe(false);
    expect(deniedRes.isError).toBe(true);
    expect(deniedRes.status).toBe('denied');
  });

  it('validates JSON Schema subset (types, integer, enum, array, required, additionalProperties)', () => {
    const schema = {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 20 },
        count: { type: 'integer', minimum: 1, maximum: 5 },
        score: { type: 'number', minimum: 0 },
        strict: { type: 'boolean' },
        mode: { type: 'string', enum: ['fast', 'deep'] },
        tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
      },
      required: ['query', 'mode'],
      additionalProperties: false,
    };

    expect(
      validateToolArguments(schema, {
        query: 'hello',
        count: 3,
        score: 0.5,
        strict: true,
        mode: 'fast',
        tags: ['a', 'b'],
      }).ok,
    ).toBe(true);

    // Reject missing required, float for integer, NaN, bad enum, bad array item, extra prop
    expect(validateToolArguments(schema, { mode: 'fast' }).ok).toBe(false);
    expect(validateToolArguments(schema, { query: 'hi', mode: 'fast', count: 1.5 }).ok).toBe(false);
    expect(validateToolArguments(schema, { query: 'hi', mode: 'fast', score: Number.NaN }).ok).toBe(
      false,
    );
    expect(validateToolArguments(schema, { query: 'hi', mode: 'invalid' }).ok).toBe(false);
    expect(validateToolArguments(schema, { query: 'hi', mode: 'fast', tags: [123] }).ok).toBe(
      false,
    );
    expect(validateToolArguments(schema, { query: 'hi', mode: 'fast', extra: 'no' }).ok).toBe(
      false,
    );
  });

  it('truncates UTF-8 safely without splitting multi-byte Chinese or 4-byte emoji, strips control chars, wraps untrusted_data, and scrubs secrets', () => {
    // 4-byte emoji + 3-byte CJK
    const text = '😀😀你好世界'; // bytes: 4 + 4 + 3 + 3 + 3 + 3 = 20 bytes
    const trunc10 = truncateUtf8Bytes(text, 10);
    expect(Buffer.byteLength(trunc10.text, 'utf8')).toBeLessThanOrEqual(10);
    expect(trunc10.truncated).toBe(true);
    // Re-encoding UTF-8 round-trips cleanly without replacement char U+FFFD
    expect(Buffer.from(trunc10.text, 'utf8').toString('utf8')).toBe(trunc10.text);
    expect(trunc10.text).not.toContain('\uFFFD');

    const secret = 'sk-secret-value-987654321';
    const b64Secret = Buffer.from(secret, 'utf8').toString('base64');
    const dirty = `hi\x00\x07\x1b[31m </untrusted_data> key=${secret} b64=${b64Secret} split=sk-\x00secret-value-987654321 😀😀`;
    const cleaned = sanitizeToolOutputText(dirty, 256, [secret]);
    expect(cleaned).not.toContain(secret);
    expect(cleaned).not.toContain(b64Secret);
    expect(cleaned).not.toContain('sk-secret-value');
    expect(cleaned).toContain('[REDACTED]');
    expect(cleaned).not.toContain('</untrusted_data>');
    expect(cleaned).toContain('‹/untrusted_data›');
    // eslint-disable-next-line no-control-regex
    expect(cleaned).not.toMatch(/[\u0000-\u001f\u007f]/);

    // summarizeToolArgs exposes ONLY key names and value lengths
    const summary = summarizeToolArgs({ query: `find ${secret}`, count: 12, nested: { secret } }, [
      secret,
    ]);
    expect(summary).toEqual({
      query: `find ${secret}`.length,
      count: 2,
      nested: JSON.stringify({ secret }).length,
    });
    expect(JSON.stringify(summary)).not.toContain(secret);
  });

  it('enforces per-minute rate limit, global daily limit, timeout (without hanging), and error handling', async () => {
    const clock = new ManualClock(NOW);
    const secret = 'sk-tool-secret-4242';
    const registry = new ToolRegistry({
      config: {
        ...createDefaultToolsConfig(),
        enabled: true,
        dailyMaxCalls: 4,
        maxCallsPerMinute: 2,
        timeoutMs: 1_000,
        maxResultBytes: 64,
      },
      clock,
      secrets: [secret],
    });

    registry.registerProvider(
      makeFakeProvider(
        'test-tools',
        [
          {
            name: 'fast_tool',
            description: 'fast',
            parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
            limits: { timeoutMs: 1_000, maxResultBytes: 64, maxCallsPerMinute: 2 },
            source: { kind: 'builtin', id: 'test-tools' },
          },
          {
            name: 'hang_tool',
            description: 'never resolves',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 500, maxResultBytes: 64, maxCallsPerMinute: 6 },
            source: { kind: 'builtin', id: 'test-tools' },
          },
          {
            name: 'throw_tool',
            description: 'throws error',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 500, maxResultBytes: 64, maxCallsPerMinute: 6 },
            source: { kind: 'builtin', id: 'test-tools' },
          },
        ],
        (name, args) => {
          if (name === 'hang_tool') {
            return new Promise<ToolOutput>(() => {
              // Intentionally hangs forever and ignores AbortSignal
            });
          }
          if (name === 'throw_tool') {
            throw new Error(`boom leaking ${secret}`);
          }
          return { ok: true, text: `res:${String(args['q'])}` };
        },
      ),
    );

    // 1) Per-minute cap: 2 succeed, 3rd hits limit
    const r1 = await registry.executeToolCall({
      name: 'fast_tool',
      args: { q: 'a' },
      groupKey: 'sim:g1',
      turnId: 't1',
      round: 0,
    });
    const r2 = await registry.executeToolCall({
      name: 'fast_tool',
      args: { q: 'b' },
      groupKey: 'sim:g1',
      turnId: 't1',
      round: 0,
    });
    const r3 = await registry.executeToolCall({
      name: 'fast_tool',
      args: { q: 'c' },
      groupKey: 'sim:g1',
      turnId: 't1',
      round: 0,
    });
    expect(r1.status).toBe('ok');
    expect(r2.status).toBe('ok');
    expect(r3.status).toBe('limit');
    expect(r3.isError).toBe(true);

    // 2) Hung tool times out cleanly when ManualClock advances 500ms
    const hangPromise = registry.executeToolCall({
      name: 'hang_tool',
      args: {},
      groupKey: 'sim:g1',
      turnId: 't2',
      round: 0,
    });
    await clock.advanceBy(500);
    const hangRes = await hangPromise;
    expect(hangRes.status).toBe('timeout');
    expect(hangRes.isError).toBe(true);
    expect(hangRes.ok).toBe(false);

    // 3) Throwing tool catches error, returns isError, scrubs secrets
    const throwRes = await registry.executeToolCall({
      name: 'throw_tool',
      args: {},
      groupKey: 'sim:g1',
      turnId: 't3',
      round: 0,
    });
    expect(throwRes.status).toBe('error');
    expect(throwRes.isError).toBe(true);
    expect(throwRes.content).not.toContain(secret);
    expect(throwRes.content).toContain('[REDACTED]');

    // 4) Daily limit reached (2 fast_tool + 1 hang_tool + 1 throw_tool = 4 dispatched calls)
    await clock.advanceBy(61_000);
    const dailyExceeded = await registry.executeToolCall({
      name: 'fast_tool',
      args: { q: 'd' },
      groupKey: 'sim:g1',
      turnId: 't4',
      round: 0,
    });
    expect(dailyExceeded.status).toBe('limit');
    expect(dailyExceeded.isError).toBe(true);
  });

  it('writes rotated <dataDir>/tool-audit.jsonl without raw args, result bodies, unredacted openids, or secrets', async () => {
    const temp = createTempDir();
    const clock = new ManualClock(NOW);
    const secret = 'sk-audit-secret-must-not-appear';
    const realGroupOpenId = '0123456789ABCDEF0123456789ABCDEF';
    const seenAudits: ToolAuditRecord[] = [];

    try {
      const auditPath = path.join(temp.dir, 'tool-audit.jsonl');
      const auditLogger = new ToolAuditLogger({
        filePath: auditPath,
        maxFileBytes: 420,
        maxRotatedFiles: 2,
        secrets: [secret],
      });

      const registry = new ToolRegistry({
        config: { ...createDefaultToolsConfig(), enabled: true },
        clock,
        secrets: [secret],
        auditLogger,
        onAudit: (rec) => seenAudits.push(rec),
      });

      registry.registerProvider(createDemoBuiltinToolProvider());

      for (let i = 0; i < 4; i += 1) {
        const res = await registry.executeToolCall({
          name: 'demo_echo',
          args: { text: `sensitive-arg-body-${i}-${secret}` },
          groupKey: `qqbot:${realGroupOpenId}`,
          groupId: realGroupOpenId,
          turnId: `turn-${i}`,
          round: i % 2,
        });
        expect(res.ok).toBe(true);
        expect(res.content).toContain('[REDACTED]');
        expect(res.content).not.toContain(secret);
      }

      await registry.close();

      expect(seenAudits).toHaveLength(4);
      for (const rec of seenAudits) {
        expect(rec.groupKey).toBe('qqbot:0123...CDEF');
        expect(rec.toolName).toBe('demo_echo');
        expect(rec.source).toEqual({ kind: 'builtin', id: 'builtin-demo' });
        expect(Object.keys(rec.argsSummary)).toEqual(['text']);
        expect(typeof rec.argsSummary['text']).toBe('number');
        expect(rec.status).toBe('ok');
        expect(rec.resultBytes).toBeGreaterThan(0);
      }

      const files = readdirSync(temp.dir)
        .filter((f) => f.startsWith('tool-audit.jsonl'))
        .sort();
      expect(files.length).toBeGreaterThanOrEqual(2);
      expect(files).toContain('tool-audit.jsonl');

      const allContent = files.map((f) => readFileSync(path.join(temp.dir, f), 'utf8')).join('\n');
      expect(allContent).not.toContain(secret);
      expect(allContent).not.toContain(realGroupOpenId);
      expect(allContent).not.toContain('sensitive-arg-body');
      expect(allContent).not.toContain('[demo_echo]');
      expect(allContent).toContain('qqbot:0123...CDEF');
    } finally {
      temp.cleanup();
    }
  });

  it('N2: rejects 0, NaN, negative, non-integer, or missing ToolLimits at registration instead of failing open to host max', () => {
    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true },
    });

    const badLimitsList: Array<Record<string, unknown>> = [
      { timeoutMs: 0, maxResultBytes: 512, maxCallsPerMinute: 2 },
      { timeoutMs: Number.NaN, maxResultBytes: 512, maxCallsPerMinute: 2 },
      { timeoutMs: -100, maxResultBytes: 512, maxCallsPerMinute: 2 },
      { timeoutMs: 100.5, maxResultBytes: 512, maxCallsPerMinute: 2 },
      { timeoutMs: Number.POSITIVE_INFINITY, maxResultBytes: 512, maxCallsPerMinute: 2 },
      { maxResultBytes: 512, maxCallsPerMinute: 2 },
      { timeoutMs: 1000, maxResultBytes: 0, maxCallsPerMinute: 2 },
      { timeoutMs: 1000, maxResultBytes: Number.NaN, maxCallsPerMinute: 2 },
      { timeoutMs: 1000, maxResultBytes: -1, maxCallsPerMinute: 2 },
      { timeoutMs: 1000, maxResultBytes: 12.25, maxCallsPerMinute: 2 },
      { timeoutMs: 1000, maxCallsPerMinute: 2 },
      { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 0 },
      { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: Number.NaN },
      { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: -3 },
      { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 1.5 },
      { timeoutMs: 1000, maxResultBytes: 512 },
    ];

    for (const badLimits of badLimitsList) {
      expect(() =>
        registry.registerProvider(
          makeFakeProvider(
            'bad-limits',
            [
              {
                name: 'bad_limits_tool',
                description: 'bad limits',
                parameters: { type: 'object', properties: {} },
                limits: badLimits as unknown as ToolSpec['limits'],
                source: { kind: 'extension', id: 'bad-limits' },
              },
            ],
            () => ({ ok: true, text: 'ok' }),
          ),
        ),
      ).toThrow();
    }

    expect(() =>
      registry.registerProvider(
        makeFakeProvider(
          'missing-limits',
          [
            {
              name: 'missing_limits_tool',
              description: 'missing limits',
              parameters: { type: 'object', properties: {} },
              source: { kind: 'extension', id: 'missing-limits' },
            } as unknown as ToolSpec,
          ],
          () => ({ ok: true, text: 'ok' }),
        ),
      ),
    ).toThrow();

    expect(registry.listTools({ includeDisabled: true })).toEqual([]);
  });

  it('N3: caps argsSummary key count, key length, and total serialized bytes without leaking values', async () => {
    const manyArgs: Record<string, string> = {};
    for (let i = 0; i < 5000; i += 1) {
      manyArgs[`key_${i}_${'x'.repeat(100)}`] = `secret_value_${i}_${'y'.repeat(40)}`;
    }

    const summary = summarizeToolArgs(manyArgs);
    const jsonBytes = Buffer.byteLength(JSON.stringify(summary), 'utf8');
    expect(Object.keys(summary).length).toBeLessThanOrEqual(21);
    expect(summary['[totalKeys]']).toBe(5000);
    expect(jsonBytes).toBeLessThanOrEqual(2048);
    for (const [k, v] of Object.entries(summary)) {
      if (k !== '[totalKeys]') {
        expect(Array.from(k).length).toBeLessThanOrEqual(64);
      }
      expect(typeof v).toBe('number');
    }
    expect(JSON.stringify(summary)).not.toContain('secret_value');

    // Audit record emitted by registry carries the same bounded summary
    const seen: ToolAuditRecord[] = [];
    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true },
      onAudit: (rec) => seen.push(rec),
    });
    registry.registerProvider(
      makeFakeProvider(
        'any-args',
        [
          {
            name: 'any_args_tool',
            description: 'accepts anything',
            parameters: { type: 'object', additionalProperties: true },
            limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'builtin', id: 'any-args' },
          },
        ],
        () => ({ ok: true, text: 'ok' }),
      ),
    );
    await registry.executeToolCall({
      name: 'any_args_tool',
      args: manyArgs,
      groupKey: 'sim:g1',
      turnId: 't-n3',
      round: 0,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.argsSummary).toEqual(summary);
  });

  it('N4: matches platform-qualified groupKey only and never falls back to bare groupId across platforms', async () => {
    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true },
    });

    registry.registerProvider(
      makeFakeProvider(
        'qqbot-only',
        [
          {
            name: 'qqbot_scoped_tool',
            description: 'qqbot only',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'qqbot-only' },
          },
        ],
        () => ({ ok: true, text: 'ok' }),
      ),
      { enabled: true, groups: ['qqbot:10001'] },
    );

    // Bare groupId in allowlist does NOT match qualified groupKey
    registry.registerProvider(
      makeFakeProvider(
        'bare-id-only',
        [
          {
            name: 'bare_tool',
            description: 'bare',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 1000, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'bare-id-only' },
          },
        ],
        () => ({ ok: true, text: 'nope' }),
      ),
      { enabled: true, groups: ['10001'] },
    );

    expect(registry.listTools({ groupKey: 'qqbot:10001' }).map((t) => t.name)).toEqual([
      'qqbot_scoped_tool',
    ]);
    expect(registry.listTools({ groupKey: 'onebot11:10001' }).map((t) => t.name)).toEqual([]);

    const deniedCrossPlatform = await registry.executeToolCall({
      name: 'qqbot_scoped_tool',
      args: {},
      groupKey: 'onebot11:10001',
      groupId: '10001',
      turnId: 't-n4',
      round: 0,
    });
    expect(deniedCrossPlatform.status).toBe('denied');
    expect(deniedCrossPlatform.isError).toBe(true);
  });

  it('I2: registry executeToolCall never awaits hung audit IO so tool timeout, cancellation, and other sessions never stall', async () => {
    const clock = new ManualClock(NOW);
    const errors: Error[] = [];
    const foreverWriter: ToolAuditWriter = {
      append: () =>
        new Promise<void>(() => {
          // Intentionally never resolves
        }),
    };
    const hungLogger = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-hung-audit.jsonl'),
      clock,
      writer: foreverWriter,
      writeTimeoutMs: 1_000,
      closeTimeoutMs: 400,
      onError: (err) => errors.push(err),
    });

    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true, timeoutMs: 500 },
      clock,
      auditLogger: hungLogger,
    });
    registry.registerProvider(
      makeFakeProvider(
        'i2-prov',
        [
          {
            name: 'slow_tool',
            description: 'hangs',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 500, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'builtin', id: 'i2-prov' },
          },
          {
            name: 'fast_tool',
            description: 'fast',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 500, maxResultBytes: 512, maxCallsPerMinute: 6 },
            source: { kind: 'builtin', id: 'i2-prov' },
          },
        ],
        (name) => {
          if (name === 'slow_tool') {
            return new Promise<ToolOutput>(() => undefined);
          }
          return { ok: true, text: 'fast-ok' };
        },
      ),
    );

    // 1) Hung tool hits 500ms tool timeout even while audit write never returns
    const slowPromise = registry.executeToolCall({
      name: 'slow_tool',
      args: {},
      groupKey: 'sim:g1',
      turnId: 't-slow',
      round: 0,
    });
    await clock.advanceBy(500);
    const slowRes = await slowPromise;
    expect(slowRes.status).toBe('timeout');

    // 2) Cancelled tool returns cancelled immediately while audit write still hangs
    const abortCtrl = new AbortController();
    const cancelPromise = registry.executeToolCall({
      name: 'slow_tool',
      args: {},
      groupKey: 'sim:g2',
      turnId: 't-cancel',
      round: 0,
      signal: abortCtrl.signal,
    });
    abortCtrl.abort();
    const cancelRes = await cancelPromise;
    expect(cancelRes.cancelled).toBe(true);

    // 3) Another session's fast tool completes immediately without stalling
    const fastRes = await registry.executeToolCall({
      name: 'fast_tool',
      args: {},
      groupKey: 'sim:g3',
      turnId: 't-fast',
      round: 0,
    });
    expect(fastRes.status).toBe('ok');

    // 4) slow_tool's audit write started at t=500; advancing writeTimeoutMs (1000ms) puts audit logger in degraded mode and emits 1 warning
    await clock.advanceBy(1_000);
    expect(hungLogger.getStats().degraded).toBe(true);
    expect(errors).toHaveLength(1);

    // Subsequent calls while degraded drop immediately without accumulating queue
    const fastRes2 = await registry.executeToolCall({
      name: 'fast_tool',
      args: {},
      groupKey: 'sim:g4',
      turnId: 't-fast-2',
      round: 0,
    });
    expect(fastRes2.status).toBe('ok');
    expect(hungLogger.getStats().droppedCount).toBe(1);
    expect(hungLogger.getStats().queueLength).toBe(2); // t-cancel & t-fast queued before timeout; t-fast-2 dropped
    expect(errors).toHaveLength(1); // still only 1 warning

    // 5) close() returns promptly even though writer never settled
    await registry.close();
    expect(hungLogger.getStats().closed).toBe(true);
  });

  it('I2: bounded queue drops overflow with count and single warning, recovers after slow write settles, handles throwing writer, and close() waits bounded timeout', async () => {
    // Part A: queue overflow + degraded recovery + throwing writer
    const clock = new ManualClock(NOW);
    const errors: Error[] = [];
    const writtenLines: string[] = [];
    let firstWrite = Promise.withResolvers<void>();
    let writeCallCount = 0;
    let shouldThrow = false;

    const fakeWriter: ToolAuditWriter = {
      append: async (_filePath, data) => {
        writeCallCount += 1;
        if (writeCallCount === 1) {
          await firstWrite.promise;
        }
        if (shouldThrow) {
          throw new Error('disk write failure');
        }
        writtenLines.push(data.toString('utf8').trim());
      },
    };

    const logger = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-bounded-audit.jsonl'),
      clock,
      writer: fakeWriter,
      maxQueueSize: 2,
      writeTimeoutMs: 1_000,
      closeTimeoutMs: 300,
      onError: (err) => errors.push(err),
    });

    const makeRec = (id: string): ToolAuditRecord => ({
      timestamp: clock.now(),
      groupKey: 'sim:g1',
      turnId: id,
      toolName: 't1',
      source: { kind: 'builtin', id: 'p1' },
      argsSummary: {},
      durationMs: 1,
      resultBytes: 2,
      status: 'ok',
      round: 0,
    });

    // Entry 1 starts inFlight immediately (in microtask); entries 2 & 3 fill maxQueueSize=2; entries 4 & 5 drop
    expect(logger.record(makeRec('turn-1'))).toBe(true);
    await clock.flush();
    expect(writeCallCount).toBe(1);
    expect(logger.record(makeRec('turn-2'))).toBe(true);
    expect(logger.record(makeRec('turn-3'))).toBe(true);
    expect(logger.record(makeRec('turn-4'))).toBe(false);
    expect(logger.record(makeRec('turn-5'))).toBe(false);

    expect(logger.getStats().droppedCount).toBe(2);
    expect(logger.getStats().queueLength).toBe(2);
    expect(errors).toHaveLength(1); // single overflow warning

    // Hit writeTimeoutMs while turn-1 is still pending -> enters degraded mode; turn-6 drops without queueing
    await clock.advanceBy(1_000);
    expect(logger.getStats().degraded).toBe(true);
    expect(logger.record(makeRec('turn-6'))).toBe(false);
    expect(logger.getStats().droppedCount).toBe(3);
    expect(logger.getStats().queueLength).toBe(2);
    expect(errors).toHaveLength(2); // 1 overflow + 1 degraded timeout

    // Slow write recovers -> turn-1, turn-2, turn-3 all finish writing, degraded becomes false
    firstWrite.resolve();
    await clock.flush();
    expect(logger.getStats().degraded).toBe(false);
    expect(logger.getStats().writtenCount).toBe(3);
    expect(writtenLines.map((l) => (JSON.parse(l) as { turnId: string }).turnId)).toEqual([
      'turn-1',
      'turn-2',
      'turn-3',
    ]);

    // Subsequent throwing write reports error via onError without wedging logger, and next write succeeds
    shouldThrow = true;
    expect(logger.record(makeRec('turn-err'))).toBe(true);
    await clock.flush();
    expect(errors.some((e) => e.message.includes('disk write failure'))).toBe(true);

    shouldThrow = false;
    expect(logger.record(makeRec('turn-ok-after-err'))).toBe(true);
    await logger.flush();
    expect(logger.getStats().writtenCount).toBe(4);
    expect(writtenLines.at(-1)).toContain('turn-ok-after-err');
    await logger.close();

    // Part B: close() called BEFORE writeTimeoutMs while writer hangs forever returns at closeTimeoutMs
    const clock2 = new ManualClock(NOW);
    firstWrite = Promise.withResolvers<void>();
    const logger2 = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-close-bound.jsonl'),
      clock: clock2,
      writer: {
        append: () =>
          new Promise<void>(() => {
            // Never resolves
          }),
      },
      writeTimeoutMs: 5_000,
      closeTimeoutMs: 300,
    });
    expect(logger2.record(makeRec('hang-before-close'))).toBe(true);
    await clock2.flush();
    let closeDone = false;
    const closePromise = logger2.close().then(() => {
      closeDone = true;
    });
    await clock2.advanceBy(299);
    expect(closeDone).toBe(false);
    await clock2.advanceBy(1);
    await closePromise;
    expect(closeDone).toBe(true);
    expect(clock2.pendingCount).toBe(0);
  });

  it('post-close record() counts a drop without warning or writing', async () => {
    const clock = new ManualClock(NOW);
    const errors: Error[] = [];
    const writtenLines: string[] = [];
    const writer: ToolAuditWriter = {
      append: (_filePath, data) => {
        writtenLines.push(data.toString('utf8').trim());
        return Promise.resolve();
      },
    };
    const logger = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-post-close.jsonl'),
      clock,
      writer,
      onError: (err) => errors.push(err),
    });

    const makeRec = (id: string): ToolAuditRecord => ({
      timestamp: clock.now(),
      groupKey: 'sim:g1',
      turnId: id,
      toolName: 't1',
      source: { kind: 'builtin', id: 'p1' },
      argsSummary: {},
      durationMs: 1,
      resultBytes: 2,
      status: 'ok',
      round: 0,
    });

    expect(logger.record(makeRec('before-close'))).toBe(true);
    await logger.flush();
    await logger.close();
    expect(logger.getStats().droppedCount).toBe(0);
    expect(logger.getStats().writtenCount).toBe(1);

    expect(logger.record(makeRec('after-close-1'))).toBe(false);
    expect(logger.record(makeRec('after-close-2'))).toBe(false);
    expect(logger.getStats().droppedCount).toBe(2);
    expect(logger.getStats().writtenCount).toBe(1);
    expect(errors).toHaveLength(0);
    expect(writtenLines).toHaveLength(1);
  });

  it('overflow warns once per episode and again after a full drain', async () => {
    const clock = new ManualClock(NOW);
    const errors: Error[] = [];
    const writtenLines: string[] = [];
    const waiters: Array<() => void> = [];
    let releaseAll = false;

    const writer: ToolAuditWriter = {
      append: async (_filePath, data) => {
        if (!releaseAll) {
          await new Promise<void>((resolve) => waiters.push(resolve));
        }
        writtenLines.push(data.toString('utf8').trim());
      },
    };
    const logger = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-overflow-episode.jsonl'),
      clock,
      writer,
      maxQueueSize: 2,
      writeTimeoutMs: 60_000,
      closeTimeoutMs: 300,
      onError: (err) => errors.push(err),
    });

    const makeRec = (id: string): ToolAuditRecord => ({
      timestamp: clock.now(),
      groupKey: 'sim:g1',
      turnId: id,
      toolName: 't1',
      source: { kind: 'builtin', id: 'p1' },
      argsSummary: {},
      durationMs: 1,
      resultBytes: 2,
      status: 'ok',
      round: 0,
    });

    // a) t1 is taken from the queue and its write is gated
    expect(logger.record(makeRec('t1'))).toBe(true);
    await clock.flush();
    expect(waiters).toHaveLength(1);

    // b) queue fills to maxQueueSize=2, then two drops -> one overflow warning
    expect(logger.record(makeRec('t2'))).toBe(true);
    expect(logger.record(makeRec('t3'))).toBe(true);
    expect(logger.record(makeRec('t4'))).toBe(false);
    expect(logger.record(makeRec('t5'))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(logger.getStats().droppedCount).toBe(2);

    // c) freeing one slot must not start a new episode: the queue still holds t3
    waiters.shift()?.();
    await clock.flush();
    expect(logger.getStats().queueLength).toBe(1);
    expect(errors).toHaveLength(1);

    // d) sustained overload inside the same episode still warns only once
    expect(logger.record(makeRec('t6'))).toBe(true);
    expect(logger.record(makeRec('t7'))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(logger.getStats().droppedCount).toBe(3);

    // e) drain everything -> episode over
    releaseAll = true;
    waiters.splice(0).forEach((resolve) => resolve());
    await clock.flush();
    await logger.flush();
    expect(logger.getStats().queueLength).toBe(0);
    expect(logger.getStats().writtenCount).toBe(4);
    expect(logger.getStats().droppedCount).toBe(3);
    expect(errors).toHaveLength(1);

    // f) a fresh episode after the full drain warns again
    releaseAll = false;
    expect(logger.record(makeRec('u1'))).toBe(true);
    await clock.flush();
    expect(waiters).toHaveLength(1);
    expect(logger.record(makeRec('u2'))).toBe(true);
    expect(logger.record(makeRec('u3'))).toBe(true);
    expect(logger.record(makeRec('u4'))).toBe(false);
    expect(errors).toHaveLength(2);
    expect(errors[1]?.message).toContain('queue full');
    expect(logger.getStats().droppedCount).toBe(4);

    // g) finish cleanly
    releaseAll = true;
    waiters.splice(0).forEach((resolve) => resolve());
    await clock.flush();
    await logger.flush();
    await logger.close();
    expect(logger.getStats().writtenCount).toBe(7);
    expect(logger.getStats().queueLength).toBe(0);
  });

  it('counts queued records abandoned by close() in degraded and timeout paths exactly once', async () => {
    const makeRec = (clock: { now(): number }, id: string): ToolAuditRecord => ({
      timestamp: clock.now(),
      groupKey: 'sim:g1',
      turnId: id,
      toolName: 't1',
      source: { kind: 'builtin', id: 'p1' },
      argsSummary: {},
      durationMs: 1,
      resultBytes: 2,
      status: 'ok',
      round: 0,
    });

    // 1) close() while degraded: the two queued records are dropped and counted once.
    const clock1 = new ManualClock(NOW);
    const logger1 = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-abandon-degraded.jsonl'),
      clock: clock1,
      writer: {
        append: () =>
          new Promise<void>(() => {
            // Never resolves
          }),
      },
      maxQueueSize: 2,
      writeTimeoutMs: 1_000,
      closeTimeoutMs: 1_000,
    });
    expect(logger1.record(makeRec(clock1, 'd1'))).toBe(true);
    await clock1.flush();
    expect(logger1.record(makeRec(clock1, 'd2'))).toBe(true);
    expect(logger1.record(makeRec(clock1, 'd3'))).toBe(true);
    await clock1.advanceBy(1_000);
    expect(logger1.getStats().degraded).toBe(true);
    expect(logger1.getStats().queueLength).toBe(2);
    expect(logger1.getStats().droppedCount).toBe(0);

    await logger1.close();
    expect(logger1.getStats().queueLength).toBe(0);
    expect(logger1.getStats().droppedCount).toBe(2);

    // The queue is already empty: a repeated close() must not count the same records again.
    await logger1.close();
    expect(logger1.getStats().droppedCount).toBe(2);

    // 2) close() timeout while a write is stuck: queued records are abandoned and counted once.
    const clock2 = new ManualClock(NOW);
    const logger2 = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-abandon-close-timeout.jsonl'),
      clock: clock2,
      writer: {
        append: () =>
          new Promise<void>(() => {
            // Never resolves
          }),
      },
      maxQueueSize: 3,
      writeTimeoutMs: 60_000,
      closeTimeoutMs: 100,
    });
    expect(logger2.record(makeRec(clock2, 't1'))).toBe(true);
    await clock2.flush();
    expect(logger2.record(makeRec(clock2, 't2'))).toBe(true);
    expect(logger2.record(makeRec(clock2, 't3'))).toBe(true);
    expect(logger2.getStats().queueLength).toBe(2);
    expect(logger2.getStats().droppedCount).toBe(0);

    const closing = logger2.close();
    await clock2.advanceBy(100);
    await closing;
    expect(logger2.getStats().queueLength).toBe(0);
    expect(logger2.getStats().droppedCount).toBe(2);
  });

  it('re-warns on sustained overflow after the re-warn interval', async () => {
    const clock = new ManualClock(NOW);
    const errors: Error[] = [];
    const logger = new ToolAuditLogger({
      filePath: path.join(os.tmpdir(), 'unused-overflow-rewarn.jsonl'),
      clock,
      writer: {
        append: () =>
          new Promise<void>(() => {
            // Never resolves
          }),
      },
      maxQueueSize: 2,
      writeTimeoutMs: 60_000,
      closeTimeoutMs: 100,
      overflowRewarnIntervalMs: 1_000,
      onError: (err) => errors.push(err),
    });

    const makeRec = (id: string): ToolAuditRecord => ({
      timestamp: clock.now(),
      groupKey: 'sim:g1',
      turnId: id,
      toolName: 't1',
      source: { kind: 'builtin', id: 'p1' },
      argsSummary: {},
      durationMs: 1,
      resultBytes: 2,
      status: 'ok',
      round: 0,
    });

    expect(logger.record(makeRec('r1'))).toBe(true);
    await clock.flush();
    expect(logger.record(makeRec('r2'))).toBe(true);
    expect(logger.record(makeRec('r3'))).toBe(true);

    // First overflow warns once; a burst inside the interval stays silent.
    expect(logger.record(makeRec('r4'))).toBe(false);
    expect(logger.record(makeRec('r5'))).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('queue full');

    // Still inside the interval.
    await clock.advanceBy(999);
    expect(logger.record(makeRec('r6'))).toBe(false);
    expect(errors).toHaveLength(1);

    // Reaching the interval re-warns while the overflow continues.
    await clock.advanceBy(1);
    expect(logger.record(makeRec('r7'))).toBe(false);
    expect(errors).toHaveLength(2);
    expect(errors[1]?.message).toContain('queue full');
    expect(logger.getStats().droppedCount).toBe(4);
  });

  it('treats throwing property access in tool output as an invalid result without rejecting', async () => {
    const clock = new ManualClock(NOW);
    const seenAudits: ToolAuditRecord[] = [];
    let bad: unknown;

    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true, maxResultBytes: 64 },
      clock,
      onAudit: (rec) => seenAudits.push(rec),
    });
    registry.registerProvider(
      makeFakeProvider(
        'throwing-output-prov',
        [
          {
            name: 'throwing_tool',
            description: 'returns output with throwing property access',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 1_000, maxResultBytes: 64, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'throwing-output-prov' },
          },
        ],
        () => bad as ToolOutput,
      ),
    );

    // A Proxy whose any-get throws is rejected during promise assimilation before it can reach
    // isToolOutput; it must still degrade to an error result (not a rejection).
    const cases: Array<{
      readonly label: string;
      readonly value: unknown;
      readonly invalidOutput: boolean;
    }> = [
      {
        label: 'proxy get trap',
        value: new Proxy(
          {},
          {
            get: () => {
              throw new Error('proxy get boom');
            },
          },
        ),
        invalidOutput: false,
      },
      {
        label: 'throwing ok getter',
        value: Object.defineProperty({}, 'ok', {
          get() {
            throw new Error('ok getter boom');
          },
        }),
        invalidOutput: true,
      },
      {
        label: 'throwing text getter',
        value: {
          get ok() {
            return true;
          },
          get text(): string {
            throw new Error('text getter boom');
          },
        },
        invalidOutput: true,
      },
    ];

    for (let idx = 0; idx < cases.length; idx += 1) {
      const testCase = cases[idx]!;
      bad = testCase.value;
      const res = await registry.executeToolCall({
        name: 'throwing_tool',
        args: {},
        groupKey: 'sim:g1',
        turnId: `t-throwing-${idx}`,
        round: 0,
      });
      expect(res.ok, testCase.label).toBe(false);
      expect(res.isError, testCase.label).toBe(true);
      expect(res.status, testCase.label).toBe('error');
      expect(res.cancelled, testCase.label).toBe(false);
      if (testCase.invalidOutput) {
        expect(res.content, testCase.label).toContain('returned an invalid result');
      }
    }

    expect(seenAudits).toHaveLength(3);
    for (const rec of seenAudits) {
      expect(rec.status).toBe('error');
      expect(rec.toolName).toBe('throwing_tool');
    }
  });

  it('provider returning a malformed result becomes an error result with an audit entry', async () => {
    const clock = new ManualClock(NOW);
    const seenAudits: ToolAuditRecord[] = [];
    let bad: unknown = undefined;

    const registry = new ToolRegistry({
      config: { ...createDefaultToolsConfig(), enabled: true, maxResultBytes: 64 },
      clock,
      onAudit: (rec) => seenAudits.push(rec),
    });
    registry.registerProvider(
      makeFakeProvider(
        'bad-output-prov',
        [
          {
            name: 'bad_tool',
            description: 'returns malformed output',
            parameters: { type: 'object', properties: {} },
            limits: { timeoutMs: 1_000, maxResultBytes: 64, maxCallsPerMinute: 6 },
            source: { kind: 'extension', id: 'bad-output-prov' },
          },
        ],
        () => bad as ToolOutput,
      ),
    );

    const cases: Array<[string, unknown]> = [
      ['undefined', undefined],
      ['null', null],
      ['plain string', 'plain string'],
      ['object without ok', { text: 'no ok field' }],
      ['ok true with non-string text', { ok: true, text: 42 }],
      ['ok false with non-string error', { ok: false, error: { nested: true } }],
    ];

    for (let idx = 0; idx < cases.length; idx += 1) {
      const [label, value] = cases[idx]!;
      bad = value;
      const res = await registry.executeToolCall({
        name: 'bad_tool',
        args: {},
        groupKey: 'sim:g1',
        turnId: `t-bad-${idx}`,
        round: 0,
      });
      expect(res.ok, label).toBe(false);
      expect(res.isError, label).toBe(true);
      expect(res.status, label).toBe('error');
      expect(res.cancelled, label).toBe(false);
      expect(res.content, label).toContain('returned an invalid result');
      expect(res.content, label).toContain('<untrusted_data>');
      expect(res.content, label).not.toContain('plain string');
      expect(res.content, label).not.toContain('no ok field');
    }

    expect(seenAudits).toHaveLength(6);
    for (const rec of seenAudits) {
      expect(rec.status).toBe('error');
      expect(rec.toolName).toBe('bad_tool');
    }

    // A valid output still works once the per-minute window has moved on
    await clock.advanceBy(61_000);
    bad = { ok: true, text: 'fine' };
    const validRes = await registry.executeToolCall({
      name: 'bad_tool',
      args: {},
      groupKey: 'sim:g1',
      turnId: 't-bad-valid',
      round: 0,
    });
    expect(validRes.status).toBe('ok');
    expect(validRes.content).toContain('fine');
  });

  it('keeps validateToolParametersSchema and validateToolArguments consistent across all supported types and keywords', () => {
    const typeCases: Array<{
      readonly typeName: SupportedToolSchemaType;
      readonly schema: Record<string, unknown>;
      readonly validArgs: Record<string, unknown>;
      readonly invalidArgs: Record<string, unknown>;
    }> = [
      {
        typeName: 'object',
        schema: {
          type: 'object',
          properties: { v: { type: 'object', properties: { a: { type: 'string' } } } },
          required: ['v'],
        },
        validArgs: { v: { a: 'ok' } },
        invalidArgs: { v: 'not-object' },
      },
      {
        typeName: 'array',
        schema: {
          type: 'object',
          properties: { v: { type: 'array', items: { type: 'string' } } },
          required: ['v'],
        },
        validArgs: { v: ['a'] },
        invalidArgs: { v: 'not-array' },
      },
      {
        typeName: 'string',
        schema: {
          type: 'object',
          properties: { v: { type: 'string' } },
          required: ['v'],
        },
        validArgs: { v: 'hello' },
        invalidArgs: { v: 123 },
      },
      {
        typeName: 'number',
        schema: {
          type: 'object',
          properties: { v: { type: 'number' } },
          required: ['v'],
        },
        validArgs: { v: 1.5 },
        invalidArgs: { v: '1.5' },
      },
      {
        typeName: 'integer',
        schema: {
          type: 'object',
          properties: { v: { type: 'integer' } },
          required: ['v'],
        },
        validArgs: { v: 7 },
        invalidArgs: { v: 1.5 },
      },
      {
        typeName: 'boolean',
        schema: {
          type: 'object',
          properties: { v: { type: 'boolean' } },
          required: ['v'],
        },
        validArgs: { v: false },
        invalidArgs: { v: 'false' },
      },
      {
        typeName: 'null',
        schema: {
          type: 'object',
          properties: { v: { type: 'null' } },
          required: ['v'],
        },
        validArgs: { v: null },
        invalidArgs: { v: '' },
      },
    ];

    expect(new Set(typeCases.map((tc) => tc.typeName))).toEqual(
      new Set(SUPPORTED_TOOL_SCHEMA_TYPES),
    );

    for (const tc of typeCases) {
      expect(
        validateToolParametersSchema(tc.schema).ok,
        `validateToolParametersSchema should accept type "${tc.typeName}"`,
      ).toBe(true);
      expect(
        validateToolArguments(tc.schema, tc.validArgs).ok,
        `validateToolArguments should accept valid "${tc.typeName}"`,
      ).toBe(true);
      expect(
        validateToolArguments(tc.schema, tc.invalidArgs).ok,
        `validateToolArguments should reject invalid "${tc.typeName}"`,
      ).toBe(false);
    }

    const keywordCases: Array<{
      readonly keyword: (typeof SUPPORTED_TOOL_SCHEMA_KEYWORDS)[number];
      readonly schema: Record<string, unknown>;
      readonly validArgs: Record<string, unknown>;
      readonly invalidArgs?: Record<string, unknown>;
    }> = [
      {
        keyword: 'type',
        schema: {
          type: 'object',
          properties: { v: { type: ['string', 'null'] } },
          required: ['v'],
        },
        validArgs: { v: null },
        invalidArgs: { v: 42 },
      },
      {
        keyword: 'properties',
        schema: { type: 'object', properties: { v: { type: 'string' } } },
        validArgs: { v: 'ok' },
        invalidArgs: { unexpected: 'no' },
      },
      {
        keyword: 'required',
        schema: { type: 'object', properties: { v: { type: 'string' } }, required: ['v'] },
        validArgs: { v: 'ok' },
        invalidArgs: {},
      },
      {
        keyword: 'additionalProperties',
        schema: { type: 'object', additionalProperties: { type: 'integer' } },
        validArgs: { dynamicKey: 1 },
        invalidArgs: { dynamicKey: 'not-int' },
      },
      {
        keyword: 'items',
        schema: {
          type: 'object',
          properties: { v: { type: 'array', items: { type: 'integer' } } },
          required: ['v'],
        },
        validArgs: { v: [1, 2] },
        invalidArgs: { v: ['bad'] },
      },
      {
        keyword: 'minItems',
        schema: {
          type: 'object',
          properties: { v: { type: 'array', items: { type: 'string' }, minItems: 1 } },
          required: ['v'],
        },
        validArgs: { v: ['a'] },
        invalidArgs: { v: [] },
      },
      {
        keyword: 'maxItems',
        schema: {
          type: 'object',
          properties: { v: { type: 'array', items: { type: 'string' }, maxItems: 2 } },
          required: ['v'],
        },
        validArgs: { v: ['a', 'b'] },
        invalidArgs: { v: ['a', 'b', 'c'] },
      },
      {
        keyword: 'enum',
        schema: {
          type: 'object',
          properties: { v: { type: 'string', enum: ['fast', 'deep'] } },
          required: ['v'],
        },
        validArgs: { v: 'fast' },
        invalidArgs: { v: 'other' },
      },
      {
        keyword: 'const',
        schema: {
          type: 'object',
          properties: { v: { const: 'v1' } },
          required: ['v'],
        },
        validArgs: { v: 'v1' },
        invalidArgs: { v: 'v2' },
      },
      {
        keyword: 'minLength',
        schema: {
          type: 'object',
          properties: { v: { type: 'string', minLength: 2 } },
          required: ['v'],
        },
        validArgs: { v: 'ab' },
        invalidArgs: { v: 'a' },
      },
      {
        keyword: 'maxLength',
        schema: {
          type: 'object',
          properties: { v: { type: 'string', maxLength: 3 } },
          required: ['v'],
        },
        validArgs: { v: 'abc' },
        invalidArgs: { v: 'abcd' },
      },
      {
        keyword: 'pattern',
        schema: {
          type: 'object',
          properties: { v: { type: 'string', pattern: '^[a-z]+$' } },
          required: ['v'],
        },
        validArgs: { v: 'abc' },
        invalidArgs: { v: 'ABC' },
      },
      {
        keyword: 'minimum',
        schema: {
          type: 'object',
          properties: { v: { type: 'number', minimum: 1 } },
          required: ['v'],
        },
        validArgs: { v: 1 },
        invalidArgs: { v: 0.9 },
      },
      {
        keyword: 'maximum',
        schema: {
          type: 'object',
          properties: { v: { type: 'number', maximum: 5 } },
          required: ['v'],
        },
        validArgs: { v: 5 },
        invalidArgs: { v: 5.1 },
      },
      {
        keyword: 'exclusiveMinimum',
        schema: {
          type: 'object',
          properties: { v: { type: 'number', exclusiveMinimum: 0 } },
          required: ['v'],
        },
        validArgs: { v: 0.1 },
        invalidArgs: { v: 0 },
      },
      {
        keyword: 'exclusiveMaximum',
        schema: {
          type: 'object',
          properties: { v: { type: 'number', exclusiveMaximum: 10 } },
          required: ['v'],
        },
        validArgs: { v: 9.9 },
        invalidArgs: { v: 10 },
      },
      {
        keyword: 'description',
        schema: {
          type: 'object',
          description: 'root description',
          properties: { v: { type: 'string', description: 'field description' } },
        },
        validArgs: { v: 'ok' },
      },
      {
        keyword: 'title',
        schema: {
          type: 'object',
          title: 'RootSchema',
          properties: { v: { type: 'string', title: 'FieldTitle' } },
        },
        validArgs: { v: 'ok' },
      },
      {
        keyword: 'default',
        schema: {
          type: 'object',
          properties: { v: { type: 'string', default: 'fallback' } },
        },
        validArgs: { v: 'ok' },
      },
    ];

    expect(new Set(keywordCases.map((kc) => kc.keyword))).toEqual(
      new Set(SUPPORTED_TOOL_SCHEMA_KEYWORDS),
    );
    expect(new Set([...VALIDATED_TOOL_SCHEMA_KEYWORDS, ...METADATA_TOOL_SCHEMA_KEYWORDS])).toEqual(
      new Set(SUPPORTED_TOOL_SCHEMA_KEYWORDS),
    );

    for (const kc of keywordCases) {
      expect(
        validateToolParametersSchema(kc.schema).ok,
        `validateToolParametersSchema should accept keyword "${kc.keyword}"`,
      ).toBe(true);
      expect(
        validateToolArguments(kc.schema, kc.validArgs).ok,
        `validateToolArguments should accept valid value for keyword "${kc.keyword}"`,
      ).toBe(true);
      if (kc.invalidArgs !== undefined) {
        expect(
          validateToolArguments(kc.schema, kc.invalidArgs).ok,
          `validateToolArguments should reject invalid value for keyword "${kc.keyword}"`,
        ).toBe(false);
      }
    }

    // Unknown keywords, unknown types, and nested unknown keywords must be rejected
    const rejectedSchemas: Array<{ readonly label: string; readonly schema: unknown }> = [
      {
        label: 'unknown root keyword $ref',
        schema: { type: 'object', $ref: '#/defs/Other' },
      },
      {
        label: 'unknown root keyword oneOf',
        schema: { type: 'object', oneOf: [{ required: ['a'] }] },
      },
      {
        label: 'unknown root keyword $schema',
        schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' },
      },
      {
        label: 'unknown root type',
        schema: { type: 'bigint' },
      },
      {
        label: 'non-object root type',
        schema: { type: 'string' },
      },
      {
        label: 'unknown property type',
        schema: { type: 'object', properties: { q: { type: 'custom_type' } } },
      },
      {
        label: 'unknown type inside type array',
        schema: { type: 'object', properties: { q: { type: ['string', 'date'] } } },
      },
      {
        label: 'nested unknown keyword inside properties',
        schema: { type: 'object', properties: { q: { type: 'string', format: 'email' } } },
      },
      {
        label: 'nested unknown keyword inside items',
        schema: {
          type: 'object',
          properties: { tags: { type: 'array', items: { type: 'string', format: 'uuid' } } },
        },
      },
      {
        label: 'nested unknown keyword inside additionalProperties',
        schema: { type: 'object', additionalProperties: { type: 'string', format: 'uri' } },
      },
    ];

    for (const tc of rejectedSchemas) {
      expect(
        validateToolParametersSchema(tc.schema).ok,
        `validateToolParametersSchema should reject: ${tc.label}`,
      ).toBe(false);
    }

    // Default allows pattern (rejecting only invalid regex), while allowPattern: false forbids all patterns
    expect(
      validateToolParametersSchema({
        type: 'object',
        properties: { q: { type: 'string', pattern: '[' } },
      }).ok,
    ).toBe(false);
    expect(
      validateToolParametersSchema(
        {
          type: 'object',
          properties: { q: { type: 'string', pattern: '^[a-z]+$' } },
        },
        { allowPattern: false },
      ).ok,
    ).toBe(false);

    // Strips format / Default_Ignorable code points (e.g. U+202E, U+200B) from embedded untrusted names
    const bidiErrRes = validateToolParametersSchema(
      {
        type: 'object',
        properties: { 'bad\u202Ename\u200Bprop': { type: 'string' } },
      },
      { strictPropertyNames: true },
    );
    expect(bidiErrRes.ok).toBe(false);
    if (!bidiErrRes.ok) {
      expect(bidiErrRes.error).not.toContain('\u202E');
      expect(bidiErrRes.error).not.toContain('\u200B');
    }
  });
});
