import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import {
  APP_SLUG,
  MAX_TOOL_CALLS_PER_MINUTE,
  MAX_TOOL_RESULT_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  createDefaultToolsConfig,
} from '../src/config/index.js';
import {
  BUILTIN_EXTENSIONS,
  MAX_EXTENSION_MANIFEST_BYTES,
  computeManifestHash,
  loadExtensionManifest,
  loadExtensionsYaml,
  manifestToToolSpecs,
  normalizeExtensionGroups,
  parseExtensionManifestJson,
  parseExtensionsYaml,
  resolveExtensions,
  validateToolParametersSchema,
  type BuiltinExtensionsTable,
  type ExtensionConfigEntry,
  type ExtensionManifest,
} from '../src/extensions/index.js';
import { SqliteStore } from '../src/store/index.js';
import {
  ToolRegistry,
  type ToolCallContext,
  type ToolOutput,
  type ToolProvider,
} from '../src/tools/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-ext-`));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeValidManifestObject(
  overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    name: 'weather-kit',
    version: '1.2.3',
    description: '查询城市天气与预报的测试扩展',
    tools: [
      {
        name: 'get_forecast',
        description: '按城市名查询未来几天的天气情况',
        parameters: {
          type: 'object',
          properties: {
            city: { type: 'string', minLength: 1, maxLength: 50, description: '城市名称' },
            days: { type: 'integer', minimum: 1, maximum: 7 },
            unit: { type: 'string', enum: ['c', 'f'] },
            tags: { type: 'array', items: { type: 'string' }, minItems: 0, maxItems: 3 },
          },
          required: ['city'],
          additionalProperties: false,
        },
        timeoutMs: MAX_TOOL_TIMEOUT_MS,
        maxResultBytes: MAX_TOOL_RESULT_BYTES,
        maxCallsPerMinute: MAX_TOOL_CALLS_PER_MINUTE,
      },
    ],
    permissions: {
      network: { domains: ['api.weather.example', '*.cdn.weather.example'] },
      chatContext: { maxMessages: 5 },
      fsWrite: false,
    },
    runtime: {
      kind: 'node',
      command: 'node',
      args: ['dist/server.js', '--stdio'],
    },
    ...overrides,
  };
}

describe('M4-2 extensions manifest schema, loader, and hash', () => {
  it('accepts a valid manifest from disk and checks strict parsing', async () => {
    const temp = createTempDir();
    try {
      const extDir = path.join(temp.dir, 'weather-kit');
      mkdirSync(extDir, { recursive: true });
      const manifestObj = makeValidManifestObject();
      writeFileSync(
        path.join(extDir, 'manifest.json'),
        JSON.stringify(manifestObj, null, 2),
        'utf8',
      );

      const loaded = await loadExtensionManifest(extDir, { expectedId: 'weather-kit' });
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        return;
      }
      expect(loaded.manifest.name).toBe('weather-kit');
      expect(loaded.manifest.version).toBe('1.2.3');
      expect(loaded.manifest.tools).toHaveLength(1);
      expect(loaded.manifestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(loaded.manifestPath).toBe(path.join(extDir, 'manifest.json'));
    } finally {
      temp.cleanup();
    }
  });

  it('rejects all invalid manifest variants cleanly', () => {
    const invalidCases: Array<{
      readonly label: string;
      readonly json: string;
      readonly expectedId?: string;
    }> = [
      {
        label: 'invalid JSON',
        json: '{ bad json',
      },
      {
        label: 'unknown root key',
        json: JSON.stringify(makeValidManifestObject({ extraRoot: true })),
      },
      {
        label: 'unknown tool key',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                extraToolField: 123,
              },
            ],
          }),
        ),
      },
      {
        label: 'unknown permissions key',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: 'none',
              chatContext: { maxMessages: 0 },
              fsWrite: false,
              extraPerm: true,
            },
          }),
        ),
      },
      {
        label: 'unknown runtime key',
        json: JSON.stringify(
          makeValidManifestObject({
            runtime: { kind: 'node', command: 'node', args: [], cwd: '/tmp' },
          }),
        ),
      },
      {
        label: 'bad semver',
        json: JSON.stringify(makeValidManifestObject({ version: '1.2' })),
      },
      {
        label: 'semver with leading whitespace',
        json: JSON.stringify(makeValidManifestObject({ version: ' 1.2.3' })),
      },
      {
        label: 'bad id (underscore)',
        json: JSON.stringify(makeValidManifestObject({ name: 'bad_id' })),
      },
      {
        label: 'bad id (uppercase)',
        json: JSON.stringify(makeValidManifestObject({ name: 'BadId' })),
      },
      {
        label: 'bad id (too long > 24 chars)',
        json: JSON.stringify(makeValidManifestObject({ name: 'a'.repeat(25) })),
      },
      {
        label: 'name/id mismatch with expectedId',
        json: JSON.stringify(makeValidManifestObject()),
        expectedId: 'other-ext',
      },
      {
        label: 'reserved tool name send_messages',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                name: 'send_messages',
              },
            ],
          }),
        ),
      },
      {
        label: 'reserved tool name stay_silent',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                name: 'stay_silent',
              },
            ],
          }),
        ),
      },
      {
        label: 'duplicate tool name within manifest',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              (makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
              (makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
            ],
          }),
        ),
      },
      {
        label: 'qualified tool name exceeds 64 chars',
        json: JSON.stringify(
          makeValidManifestObject({
            name: 'abcdefghijklmnopqrstuvwx', // 24 chars + "__" (2) = 26 -> 26 + 39 = 65 > 64
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                name: 't'.repeat(39),
              },
            ],
          }),
        ),
      },
      {
        label: 'schema rejected by subset validator (unsupported $ref / oneOf)',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                parameters: { type: 'object', oneOf: [{ required: ['a'] }] },
              },
            ],
          }),
        ),
      },
      {
        label: 'schema rejected by subset validator (non-object root type)',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                parameters: { type: 'string' },
              },
            ],
          }),
        ),
      },
      {
        label: 'schema rejected by subset validator (unknown property type)',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                parameters: { type: 'object', properties: { x: { type: 'custom_type' } } },
              },
            ],
          }),
        ),
      },
      {
        label: 'schema rejected by subset validator (invalid regex pattern)',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                parameters: { type: 'object', properties: { x: { type: 'string', pattern: '[' } } },
              },
            ],
          }),
        ),
      },
      {
        label: 'schema rejected by subset validator (prototype key)',
        json: '{"name":"weather-kit","version":"1.0.0","description":"ok","tools":[{"name":"a","description":"ok","parameters":{"type":"object","properties":{"__proto__":{"type":"string"}}},"timeoutMs":1000,"maxResultBytes":512,"maxCallsPerMinute":2}],"permissions":{"network":"none","chatContext":{"maxMessages":0},"fsWrite":false},"runtime":{"kind":"node","command":"node","args":[]}}',
      },
      {
        label: 'timeoutMs above host ceiling',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                timeoutMs: MAX_TOOL_TIMEOUT_MS + 1,
              },
            ],
          }),
        ),
      },
      {
        label: 'maxResultBytes above host ceiling',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                maxResultBytes: MAX_TOOL_RESULT_BYTES + 1,
              },
            ],
          }),
        ),
      },
      {
        label: 'maxCallsPerMinute above host ceiling',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                maxCallsPerMinute: MAX_TOOL_CALLS_PER_MINUTE + 1,
              },
            ],
          }),
        ),
      },
      {
        label: 'limit zero',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                timeoutMs: 0,
              },
            ],
          }),
        ),
      },
      {
        label: 'limit non-integer',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: [
              {
                ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
                maxCallsPerMinute: 1.5,
              },
            ],
          }),
        ),
      },
      {
        label: 'network domain uppercase',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['Api.Example.COM'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain with scheme',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['https://api.example.com'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain with port',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['api.example.com:8443'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain with path',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['api.example.com/v1'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain wildcard-only (* or *.com)',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['*.com'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain bare *',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['*'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain IP address',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['127.0.0.1'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain hex IPv4 (0x7f.0x0.0x0.0x1)',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['0x7f.0x0.0x0.0x1'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domain numeric last label',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['api.123'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network domains duplicate within one list',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: ['api.example.com', 'api.example.com'] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'chatContext.maxMessages = 51',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: 'none',
              chatContext: { maxMessages: 51 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'chatContext.maxMessages = -1',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: 'none',
              chatContext: { maxMessages: -1 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network.domains empty array',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: { domains: [] },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'network.domains > 20 entries',
        json: JSON.stringify(
          makeValidManifestObject({
            permissions: {
              network: {
                domains: Array.from({ length: 21 }, (_, i) => `api${i}.example.com`),
              },
              chatContext: { maxMessages: 0 },
              fsWrite: false,
            },
          }),
        ),
      },
      {
        label: 'empty tools array',
        json: JSON.stringify(makeValidManifestObject({ tools: [] })),
      },
      {
        label: 'tools > 16 entries',
        json: JSON.stringify(
          makeValidManifestObject({
            tools: Array.from({ length: 17 }, (_, i) => ({
              ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
              name: `tool_${i}`,
            })),
          }),
        ),
      },
      {
        label: 'runtime.args > 32 items',
        json: JSON.stringify(
          makeValidManifestObject({
            runtime: { kind: 'process', command: 'python3', args: Array(33).fill('-u') },
          }),
        ),
      },
      {
        label: 'runtime.args item > 512 chars',
        json: JSON.stringify(
          makeValidManifestObject({
            runtime: { kind: 'process', command: 'python3', args: ['x'.repeat(513)] },
          }),
        ),
      },
    ];

    for (const tc of invalidCases) {
      const res = parseExtensionManifestJson(
        tc.json,
        tc.expectedId !== undefined ? { expectedId: tc.expectedId } : {},
      );
      expect(res.ok, `expected rejection for: ${tc.label}`).toBe(false);
    }
  });

  it('rejects duplicate JSON keys at any nesting level and decodes escaped keys', () => {
    const duplicateCases: readonly {
      readonly label: string;
      readonly json: string;
      readonly key: string;
    }[] = [
      {
        label: 'top level duplicate',
        json: '{"name":"weather-kit","name":"other-kit"}',
        key: 'name',
      },
      {
        label: 'nested object duplicate',
        json: '{"permissions":{"network":"none","network":"none"}}',
        key: 'network',
      },
      {
        label: 'object inside array duplicate',
        json: '{"tools":[{"name":"a","name":"b"}]}',
        key: 'name',
      },
      {
        label: 'unicode escape duplicate',
        json: '{"id":"a","\\u0069d":"b"}',
        key: 'id',
      },
    ];

    for (const testCase of duplicateCases) {
      const res = parseExtensionManifestJson(testCase.json);
      expect(res.ok, testCase.label).toBe(false);
      if (!res.ok) {
        expect(res.error, testCase.label).toContain('扩展清单包含重复的 JSON 键');
        expect(res.error, testCase.label).toContain(`"${testCase.key}"`);
      }
    }

    // Same key in sibling objects / different array elements is not a duplicate.
    const baseTool = (makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0]!;
    const validSiblings = makeValidManifestObject({
      tools: [
        baseTool,
        {
          ...baseTool,
          name: 'get_forecast_alt',
          description: '第二个工具，与第一个工具使用同名键',
        },
      ],
    });
    const okSiblings = parseExtensionManifestJson(JSON.stringify(validSiblings));
    expect(okSiblings.ok).toBe(true);

    // Malformed JSON keeps the original syntax-error message.
    const invalidJson = parseExtensionManifestJson('{"name":');
    expect(invalidJson).toEqual({
      ok: false,
      error: '扩展清单不是合法的 UTF-8 JSON',
    });
  });

  it('handles deeply nested JSON without call-stack overflow', () => {
    // 15000 levels is valid JSON for V8 and stays below the 64 KiB manifest limit.
    const depth = 15_000;
    const nested = `${'['.repeat(depth)}${']'.repeat(depth)}`;
    expect(() => parseExtensionManifestJson(nested)).not.toThrow();
    const res = parseExtensionManifestJson(nested);
    expect(res.ok).toBe(false);
  });

  it('rejects oversized, invalid-JSON, invalid-UTF8, and missing manifest files on disk', async () => {
    const temp = createTempDir();
    try {
      const missingDir = path.join(temp.dir, 'missing');
      mkdirSync(missingDir, { recursive: true });
      const missingRes = await loadExtensionManifest(missingDir);
      expect(missingRes.ok).toBe(false);

      const oversizedDir = path.join(temp.dir, 'oversized');
      mkdirSync(oversizedDir, { recursive: true });
      writeFileSync(
        path.join(oversizedDir, 'manifest.json'),
        ' '.repeat(MAX_EXTENSION_MANIFEST_BYTES + 1),
        'utf8',
      );
      const oversizedRes = await loadExtensionManifest(oversizedDir);
      expect(oversizedRes.ok).toBe(false);
      if (!oversizedRes.ok) {
        expect(oversizedRes.error).toContain(String(MAX_EXTENSION_MANIFEST_BYTES));
      }

      const invalidJsonDir = path.join(temp.dir, 'bad-json');
      mkdirSync(invalidJsonDir, { recursive: true });
      writeFileSync(path.join(invalidJsonDir, 'manifest.json'), '{not-json', 'utf8');
      expect((await loadExtensionManifest(invalidJsonDir)).ok).toBe(false);

      const invalidUtf8Dir = path.join(temp.dir, 'bad-utf8');
      mkdirSync(invalidUtf8Dir, { recursive: true });
      writeFileSync(
        path.join(invalidUtf8Dir, 'manifest.json'),
        Buffer.from([0x7b, 0xff, 0xfe, 0x7d]),
      );
      expect((await loadExtensionManifest(invalidUtf8Dir)).ok).toBe(false);

      const dirManifestRoot = path.join(temp.dir, 'dir-manifest');
      mkdirSync(path.join(dirManifestRoot, 'manifest.json'), { recursive: true });
      const dirManifestRes = await loadExtensionManifest(dirManifestRoot);
      expect(dirManifestRes.ok).toBe(false);
      if (!dirManifestRes.ok) {
        expect(dirManifestRes.error).toContain('manifest.json 不是普通文件');
      }
    } finally {
      temp.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects a FIFO manifest.json quickly without hanging, while allowing symlink to a regular manifest',
    { timeout: 1_500 },
    async () => {
      const temp = createTempDir();
      try {
        const fifoDir = path.join(temp.dir, 'fifo-ext');
        mkdirSync(fifoDir, { recursive: true });
        execFileSync('mkfifo', [path.join(fifoDir, 'manifest.json')]);

        const fifoRes = await loadExtensionManifest(fifoDir, { expectedId: 'fifo-ext' });
        expect(fifoRes.ok).toBe(false);
        if (!fifoRes.ok) {
          expect(fifoRes.error).toContain('manifest.json 不是普通文件');
        }

        const realPath = path.join(temp.dir, 'real-manifest.json');
        writeFileSync(
          realPath,
          JSON.stringify(makeValidManifestObject({ name: 'sym-ext' })),
          'utf8',
        );
        const symDir = path.join(temp.dir, 'sym-ext');
        mkdirSync(symDir, { recursive: true });
        symlinkSync(realPath, path.join(symDir, 'manifest.json'));

        const symRes = await loadExtensionManifest(symDir, { expectedId: 'sym-ext' });
        expect(symRes.ok).toBe(true);
      } finally {
        temp.cleanup();
      }
    },
  );

  it('forbids pattern anywhere in extension manifest schemas (ReDoS defence) while keeping builtin pattern support', () => {
    const topLevelPatternManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: {
              input: { type: 'string', pattern: '(a+)+$' },
            },
            required: ['input'],
          },
        },
      ],
    });
    const topRes = parseExtensionManifestJson(JSON.stringify(topLevelPatternManifest));
    expect(topRes.ok).toBe(false);
    if (!topRes.ok) {
      expect(topRes.error).toContain('parameters.properties.input.pattern');
      expect(topRes.error).toContain('enum');
      expect(topRes.error).toContain('maxLength');
    }

    const nestedItemsPatternManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: {
              list: {
                type: 'array',
                items: { type: 'string', pattern: '(a+)+$' },
              },
            },
          },
        },
      ],
    });
    const nestedRes = parseExtensionManifestJson(JSON.stringify(nestedItemsPatternManifest));
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) {
      expect(nestedRes.error).toContain('parameters.properties.list.items.pattern');
      expect(nestedRes.error).toContain('enum');
      expect(nestedRes.error).toContain('maxLength');
    }

    const forgedManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: {
              evil: { type: 'string', pattern: '(a+)+$' },
            },
          },
        },
      ],
    }) as unknown as ExtensionManifest;
    expect(() => manifestToToolSpecs(forgedManifest)).toThrow(/pattern/);

    const builtinWithPattern = {
      type: 'object',
      properties: {
        slug: { type: 'string', pattern: '^[a-z0-9-]+$' },
      },
      required: ['slug'],
    };
    expect(validateToolParametersSchema(builtinWithPattern)).toEqual({ ok: true });
  });

  it('enforces strictPropertyNames on extension schemas and escapes/truncates untrusted names in errors', () => {
    const ansiControlProp = 'bad\n\x1b[31mprop';
    const ansiPropManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: {
              [ansiControlProp]: { type: 'string' },
            },
          },
        },
      ],
    });
    const ansiPropRes = parseExtensionManifestJson(JSON.stringify(ansiPropManifest));
    expect(ansiPropRes.ok).toBe(false);
    if (!ansiPropRes.ok) {
      expect(ansiPropRes.error).not.toContain('\n');
      expect(ansiPropRes.error).not.toContain('\x1b');
      expect(ansiPropRes.error).toContain(JSON.stringify(ansiControlProp));
    }

    const hugePropName = 'p'.repeat(10 * 1024);
    const hugePropManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: {
              [hugePropName]: { type: 'string' },
            },
          },
        },
      ],
    });
    const hugePropRes = parseExtensionManifestJson(JSON.stringify(hugePropManifest));
    expect(hugePropRes.ok).toBe(false);
    if (!hugePropRes.ok) {
      expect(hugePropRes.error).not.toContain('p'.repeat(65));
      expect(hugePropRes.error.length).toBeLessThan(300);
    }

    const badRequiredManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: {
              city: { type: 'string' },
            },
            required: [ansiControlProp],
          },
        },
      ],
    });
    const badRequiredRes = parseExtensionManifestJson(JSON.stringify(badRequiredManifest));
    expect(badRequiredRes.ok).toBe(false);
    if (!badRequiredRes.ok) {
      expect(badRequiredRes.error).not.toContain('\n');
      expect(badRequiredRes.error).not.toContain('\x1b');
      expect(badRequiredRes.error).toContain(JSON.stringify(ansiControlProp));
    }

    const hugeRequiredManifest = makeValidManifestObject({
      tools: [
        {
          ...(makeValidManifestObject()['tools'] as Array<Record<string, unknown>>)[0],
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['r'.repeat(10 * 1024)],
          },
        },
      ],
    });
    const hugeRequiredRes = parseExtensionManifestJson(JSON.stringify(hugeRequiredManifest));
    expect(hugeRequiredRes.ok).toBe(false);
    if (!hugeRequiredRes.ok) {
      expect(hugeRequiredRes.error).not.toContain('r'.repeat(65));
      expect(hugeRequiredRes.error.length).toBeLessThan(300);
    }

    // Default (builtin) mode leaves property name rules unchanged
    const dottedPropSchema = {
      type: 'object',
      properties: { 'v1.beta': { type: 'string' } },
      required: ['v1.beta'],
    };
    expect(validateToolParametersSchema(dottedPropSchema)).toEqual({ ok: true });
    expect(validateToolParametersSchema(dottedPropSchema, { strictPropertyNames: true }).ok).toBe(
      false,
    );

    // Strips format / Default_Ignorable code points (e.g. U+202E, U+200B) before stringify
    const bidiZeroWidthProp = 'bad\u202Ename\u200Bprop';
    const bidiRes = validateToolParametersSchema(
      {
        type: 'object',
        properties: { [bidiZeroWidthProp]: { type: 'string' } },
      },
      { strictPropertyNames: true },
    );
    expect(bidiRes.ok).toBe(false);
    if (!bidiRes.ok) {
      expect(bidiRes.error).not.toContain('\u202E');
      expect(bidiRes.error).not.toContain('\u200B');
      expect(bidiRes.error).toContain('"badnameprop"');
    }
  });

  it('computes manifestHash stably across whitespace/key-reordering and changes on semantic edits', () => {
    const baseJson = JSON.stringify(makeValidManifestObject());
    const parsedBase = parseExtensionManifestJson(baseJson);
    expect(parsedBase.ok).toBe(true);
    if (!parsedBase.ok) {
      return;
    }

    const reorderedJson = `{
      "runtime": { "args": ["dist/server.js", "--stdio"], "command": "node", "kind": "node" },
      "permissions": { "fsWrite": false, "chatContext": { "maxMessages": 5 }, "network": { "domains": ["api.weather.example", "*.cdn.weather.example"] } },
      "tools": [
        {
          "maxCallsPerMinute": ${MAX_TOOL_CALLS_PER_MINUTE},
          "maxResultBytes": ${MAX_TOOL_RESULT_BYTES},
          "timeoutMs": ${MAX_TOOL_TIMEOUT_MS},
          "parameters": {
            "additionalProperties": false,
            "required": ["city"],
            "properties": {
              "tags": { "maxItems": 3, "minItems": 0, "items": { "type": "string" }, "type": "array" },
              "unit": { "enum": ["c", "f"], "type": "string" },
              "days": { "maximum": 7, "minimum": 1, "type": "integer" },
              "city": { "description": "城市名称", "maxLength": 50, "minLength": 1, "type": "string" }
            },
            "type": "object"
          },
          "description": "按城市名查询未来几天的天气情况",
          "name": "get_forecast"
        }
      ],
      "description": "查询城市天气与预报的测试扩展",
      "version": "1.2.3",
      "name": "weather-kit"
    }`;

    const parsedReordered = parseExtensionManifestJson(reorderedJson);
    expect(parsedReordered.ok).toBe(true);
    if (!parsedReordered.ok) {
      return;
    }

    expect(parsedReordered.manifestHash).toBe(parsedBase.manifestHash);
    expect(computeManifestHash(parsedReordered.manifest)).toBe(parsedBase.manifestHash);

    const mutateAndHash = (mutator: (m: Record<string, unknown>) => void): string => {
      const copy = makeValidManifestObject();
      mutator(copy);
      const res = parseExtensionManifestJson(JSON.stringify(copy));
      expect(res.ok).toBe(true);
      if (!res.ok) {
        throw new Error(res.error);
      }
      return res.manifestHash;
    };

    const hDesc = mutateAndHash((m) => {
      (m['tools'] as Array<Record<string, unknown>>)[0]!['description'] = '修改后的工具说明';
    });
    const hTimeout = mutateAndHash((m) => {
      (m['tools'] as Array<Record<string, unknown>>)[0]!['timeoutMs'] = MAX_TOOL_TIMEOUT_MS - 1;
    });
    const hDomains = mutateAndHash((m) => {
      (m['permissions'] as Record<string, unknown>)['network'] = {
        domains: ['*.cdn.weather.example', 'api.weather.example'],
      };
    });
    const hArgsOrder = mutateAndHash((m) => {
      (m['runtime'] as Record<string, unknown>)['args'] = ['--stdio', 'dist/server.js'];
    });

    for (const mutated of [hDesc, hTimeout, hDomains, hArgsOrder]) {
      expect(mutated).not.toBe(parsedBase.manifestHash);
    }
  });
});

describe('M4-2 extensions.yaml parser and group normalization', () => {
  it('handles empty files, missing extensions key, non-object roots, and YAML syntax errors fatally without throwing', () => {
    expect(parseExtensionsYaml('')).toEqual({ entries: [], errors: [] });
    expect(parseExtensionsYaml('# comment only\n')).toEqual({ entries: [], errors: [] });
    expect(parseExtensionsYaml('{}')).toEqual({ entries: [], errors: [] });
    expect(parseExtensionsYaml('extensions: []')).toEqual({ entries: [], errors: [] });

    for (const badRoot of [
      '- item',
      '"just a string"',
      '123',
      'true',
      'unknownKey: []',
      'extensions: "not-array"',
    ]) {
      const res = parseExtensionsYaml(badRoot);
      expect(res.entries).toEqual([]);
      expect(res.fatal).toBeTruthy();
    }

    const syntaxRes = parseExtensionsYaml('extensions:\n  - id: [unclosed\n');
    expect(syntaxRes.entries).toEqual([]);
    expect(syntaxRes.fatal).toBeTruthy();
  });

  it('parses valid entries, isolates bad entries, enforces duplicate/groups/env/path rules, and never echoes env values', async () => {
    const temp = createTempDir();
    try {
      const secretEnvValue = 'super-secret-token-value-12345';
      const yamlText = `
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: bad-missing-groups
    source: builtin
  - id: bad-colon-group
    source: builtin
    groups:
      - "qqbot:123456"
  - id: bad-empty-groups
    source: builtin
    groups: []
  - id: bad-empty-group-id
    source: builtin
    groups:
      - "   "
  - id: bad-env-key
    source: builtin
    groups: all
    env:
      bad_lowercase: "${secretEnvValue}"
  - id: bad-env-value-len
    source: builtin
    groups: all
    env:
      MY_TOKEN: "${'a'.repeat(1025)}"
  - id: bad-env-too-many
    source: builtin
    groups: all
    env:
${Array.from({ length: 17 }, (_, i) => `      K_${i}: "v_${i}"`).join('\n')}
  - id: weather
    source: path:./exts/weather
    enabled: false
    groups:
      - "10001"
      - "10002"
    env:
      API_ENDPOINT: "https://api.example.com"
  - id: weather
    source: path:/opt/duplicate-weather
    groups: all
  - id: home-ext
    source: path:~/my-exts/helper
    groups:
      - "G_OPENID_1"
  - id: abs-ext
    source: path:/opt/shared/abs-ext
    groups: all
`;

      const parsed = parseExtensionsYaml(yamlText, {
        botDir: '/srv/bots/bot-a',
        platform: 'linux',
        homeDir: '/home/tester',
      });

      expect(parsed.fatal).toBeUndefined();
      expect(parsed.entries.map((e) => e.id)).toEqual([
        'translate',
        'weather',
        'home-ext',
        'abs-ext',
      ]);

      expect(parsed.entries[0]).toEqual({
        id: 'translate',
        source: { kind: 'builtin' },
        enabled: true,
        groups: 'all',
        env: {},
      });
      expect(parsed.entries[1]).toEqual({
        id: 'weather',
        source: {
          kind: 'path',
          rawDir: './exts/weather',
          resolvedDir: '/srv/bots/bot-a/exts/weather',
        },
        enabled: false,
        groups: ['10001', '10002'],
        env: { API_ENDPOINT: 'https://api.example.com' },
      });
      expect(parsed.entries[2]?.source).toEqual({
        kind: 'path',
        rawDir: '~/my-exts/helper',
        resolvedDir: '/home/tester/my-exts/helper',
      });
      expect(parsed.entries[3]?.source).toEqual({
        kind: 'path',
        rawDir: '/opt/shared/abs-ext',
        resolvedDir: '/opt/shared/abs-ext',
      });

      expect(parsed.errors.map((e) => ({ index: e.index, id: e.id }))).toEqual([
        { index: 1, id: 'bad-missing-groups' },
        { index: 2, id: 'bad-colon-group' },
        { index: 3, id: 'bad-empty-groups' },
        { index: 4, id: 'bad-empty-group-id' },
        { index: 5, id: 'bad-env-key' },
        { index: 6, id: 'bad-env-value-len' },
        { index: 7, id: 'bad-env-too-many' },
        { index: 9, id: 'weather' },
      ]);

      // Error messages must never echo env values
      for (const err of parsed.errors) {
        expect(err.message).not.toContain(secretEnvValue);
        expect(err.message).not.toContain('aaaa');
      }

      // Windows path resolution check
      const winParsed = parseExtensionsYaml(
        `extensions:
  - id: win-rel
    source: path:exts\\sub
    groups: all
  - id: win-tilde
    source: path:~\\exts\\tilde
    groups: all
  - id: win-abs
    source: path:D:\\shared\\abs
    groups: all
`,
        {
          botDir: 'C:\\bots\\win-bot',
          platform: 'win32',
          homeDir: 'C:\\Users\\Alice',
        },
      );
      expect(winParsed.fatal).toBeUndefined();
      expect(winParsed.errors).toEqual([]);
      expect(winParsed.entries[0]?.source).toEqual({
        kind: 'path',
        rawDir: 'exts\\sub',
        resolvedDir: 'C:\\bots\\win-bot\\exts\\sub',
      });
      expect(winParsed.entries[1]?.source).toEqual({
        kind: 'path',
        rawDir: '~\\exts\\tilde',
        resolvedDir: 'C:\\Users\\Alice\\exts\\tilde',
      });
      expect(winParsed.entries[2]?.source).toEqual({
        kind: 'path',
        rawDir: 'D:\\shared\\abs',
        resolvedDir: 'D:\\shared\\abs',
      });

      // loadExtensionsYaml on real file + missing file
      const yamlPath = path.join(temp.dir, 'extensions.yaml');
      writeFileSync(
        yamlPath,
        'extensions:\n  - id: a\n    source: path:./a\n    groups: all\n',
        'utf8',
      );
      const loadedYaml = await loadExtensionsYaml(yamlPath);
      expect(loadedYaml.fatal).toBeUndefined();
      expect(loadedYaml.entries[0]?.source).toEqual({
        kind: 'path',
        rawDir: './a',
        resolvedDir: path.join(temp.dir, 'a'),
      });

      const missingAllowed = await loadExtensionsYaml(path.join(temp.dir, 'nope.yaml'), {
        allowMissing: true,
      });
      expect(missingAllowed).toEqual({ entries: [], errors: [] });

      const missingFatal = await loadExtensionsYaml(path.join(temp.dir, 'nope.yaml'));
      expect(missingFatal.fatal).toBeTruthy();

      const dirAsYaml = path.join(temp.dir, 'dir-as-extensions.yaml');
      mkdirSync(dirAsYaml, { recursive: true });
      const dirYamlRes = await loadExtensionsYaml(dirAsYaml);
      expect(dirYamlRes.entries).toEqual([]);
      expect(dirYamlRes.fatal).toContain('extensions.yaml 不是普通文件');
    } finally {
      temp.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'rejects extensions.yaml FIFO and symlink-to-FIFO quickly without hanging',
    { timeout: 1_500 },
    async () => {
      const temp = createTempDir();
      try {
        const fifoPath = path.join(temp.dir, 'extensions.yaml');
        execFileSync('mkfifo', [fifoPath]);

        const fifoRes = await loadExtensionsYaml(fifoPath);
        expect(fifoRes.entries).toEqual([]);
        expect(fifoRes.fatal).toContain('extensions.yaml 不是普通文件');

        const symlinkDir = path.join(temp.dir, 'sym-dir');
        mkdirSync(symlinkDir, { recursive: true });
        const symYamlPath = path.join(symlinkDir, 'extensions.yaml');
        symlinkSync(fifoPath, symYamlPath);

        const symRes = await loadExtensionsYaml(symYamlPath);
        expect(symRes.entries).toEqual([]);
        expect(symRes.fatal).toContain('extensions.yaml 不是普通文件');
      } finally {
        temp.cleanup();
      }
    },
  );

  it('rejects "all" and whitespace-padded entries in groups lists, and uses trimmed dir for path:<dir>', () => {
    const parsed = parseExtensionsYaml(
      `
extensions:
  - id: bad-list-all-lower
    source: builtin
    groups:
      - "all"
  - id: bad-list-all-upper
    source: builtin
    groups:
      - "ALL"
  - id: bad-group-leading-space
    source: builtin
    groups:
      - " 10001"
  - id: bad-group-trailing-space
    source: builtin
    groups:
      - "10001 "
  - id: trimmed-path-ext
    source: "path: ./exts/trimmed "
    groups:
      - "10003"
`,
      { botDir: '/srv/bots/bot-a', platform: 'linux' },
    );

    expect(parsed.fatal).toBeUndefined();
    expect(parsed.errors.map((e) => e.id)).toEqual([
      'bad-list-all-lower',
      'bad-list-all-upper',
      'bad-group-leading-space',
      'bad-group-trailing-space',
    ]);
    expect(parsed.errors.find((e) => e.id === 'bad-list-all-lower')?.message).toContain(
      'groups: all',
    );
    expect(parsed.errors.find((e) => e.id === 'bad-list-all-upper')?.message).toContain(
      'groups: all',
    );
    expect(parsed.entries).toEqual([
      {
        id: 'trimmed-path-ext',
        source: {
          kind: 'path',
          rawDir: './exts/trimmed',
          resolvedDir: '/srv/bots/bot-a/exts/trimmed',
        },
        enabled: true,
        groups: ['10003'],
        env: {},
      },
    ]);
  });

  it('normalizes bare group ids using platform prefix and passes through all', () => {
    expect(normalizeExtensionGroups('qqbot', 'all')).toBe('all');
    expect(normalizeExtensionGroups('onebot11', 'all')).toBe('all');

    expect(normalizeExtensionGroups('qqbot', ['GROUP_A', 'GROUP_B', 'GROUP_A'])).toEqual([
      'qqbot:GROUP_A',
      'qqbot:GROUP_B',
    ]);
    expect(normalizeExtensionGroups('onebot11', ['10001', '20002'])).toEqual([
      'onebot11:10001',
      'onebot11:20002',
    ]);

    expect(() => normalizeExtensionGroups('qqbot', ['qqbot:GROUP_A'])).toThrow(RangeError);
    expect(() => normalizeExtensionGroups('qqbot', [''])).toThrow(RangeError);
    expect(() => normalizeExtensionGroups('qqbot', [' 10001'])).toThrow(RangeError);
    expect(() => normalizeExtensionGroups('qqbot', ['ALL'])).toThrow(RangeError);
    expect(() => normalizeExtensionGroups('qqbot', [])).toThrow(RangeError);
  });

  it('handles malformed hand-built ExtensionConfigEntry.groups per entry without aborting remaining entries', async () => {
    const handBuiltEntries: ExtensionConfigEntry[] = [
      {
        id: 'bad-groups-entry',
        source: { kind: 'builtin' },
        enabled: true,
        groups: ['qqbot:G_BAD'],
        env: {},
      },
      {
        id: 'translate',
        source: { kind: 'builtin' },
        enabled: true,
        groups: 'all',
        env: {},
      },
    ];

    const resolved = await resolveExtensions({
      platform: 'qqbot',
      entries: handBuiltEntries,
      builtins: { translate: { description: '内置翻译扩展' } },
    });

    expect(resolved.extensions).toHaveLength(2);
    expect(resolved.extensions[0]).toMatchObject({
      id: 'bad-groups-entry',
      status: 'manifest_error',
      active: false,
      groups: [],
    });
    expect(resolved.extensions[0]?.reason).toContain('群配置无效');
    expect(resolved.extensions[1]).toMatchObject({
      id: 'translate',
      status: 'builtin',
      active: true,
      groups: 'all',
    });
    expect(resolved.active.map((e) => e.id)).toEqual(['translate']);
  });
});

describe('M4-2 extension resolver and ToolRegistry integration', () => {
  it('resolves every extension status accurately (builtin, unknown_builtin, approved, unapproved, hash_changed, manifest_error, disabled-with-approval)', async () => {
    const temp = createTempDir();
    const store = await SqliteStore.open({ path: ':memory:' });

    try {
      const botDir = path.join(temp.dir, 'bot');
      const approvedDir = path.join(botDir, 'exts', 'approved-ext');
      const unapprovedDir = path.join(botDir, 'exts', 'unapproved-ext');
      const changedDir = path.join(botDir, 'exts', 'changed-ext');
      const disabledApprovedDir = path.join(botDir, 'exts', 'disabled-approved');
      const brokenDir = path.join(botDir, 'exts', 'broken-ext');
      for (const d of [approvedDir, unapprovedDir, changedDir, disabledApprovedDir, brokenDir]) {
        mkdirSync(d, { recursive: true });
      }

      const writeManifest = (dir: string, name: string, desc = '测试工具'): string => {
        const m = makeValidManifestObject({ name, description: desc });
        const json = JSON.stringify(m, null, 2);
        writeFileSync(path.join(dir, 'manifest.json'), json, 'utf8');
        const parsed = parseExtensionManifestJson(json, { expectedId: name });
        if (!parsed.ok) {
          throw new Error(parsed.error);
        }
        return parsed.manifestHash;
      };

      const approvedHash = writeManifest(approvedDir, 'approved-ext');
      writeManifest(unapprovedDir, 'unapproved-ext');
      const oldChangedHash = writeManifest(changedDir, 'changed-ext', '初始描述');
      const disabledHash = writeManifest(disabledApprovedDir, 'disabled-approved');
      // brokenDir intentionally has no manifest.json

      await store.recordExtensionApproval({
        extensionId: 'approved-ext',
        manifestHash: approvedHash,
        approvedAt: 1765000001000,
      });
      await store.recordExtensionApproval({
        extensionId: 'changed-ext',
        manifestHash: oldChangedHash,
        approvedAt: 1765000002000,
      });
      await store.recordExtensionApproval({
        extensionId: 'disabled-approved',
        manifestHash: disabledHash,
        approvedAt: 1765000003000,
      });

      // Edit changed-ext manifest after approval -> hash_changed
      const newChangedHash = writeManifest(changedDir, 'changed-ext', '语义更新后的描述');
      expect(newChangedHash).not.toBe(oldChangedHash);

      const yamlConfig = parseExtensionsYaml(
        `
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: missing-builtin
    source: builtin
    groups: all
  - id: approved-ext
    source: path:./exts/approved-ext
    groups:
      - "G1"
  - id: unapproved-ext
    source: path:./exts/unapproved-ext
    groups: all
  - id: changed-ext
    source: path:./exts/changed-ext
    groups: all
  - id: broken-ext
    source: path:./exts/broken-ext
    groups: all
  - id: disabled-approved
    source: path:./exts/disabled-approved
    enabled: false
    groups:
      - "G2"
`,
        { botDir },
      );
      expect(yamlConfig.fatal).toBeUndefined();
      expect(yamlConfig.errors).toEqual([]);

      // 1) Default BUILTIN_EXTENSIONS now ships translate and web-search
      expect(Object.keys(BUILTIN_EXTENSIONS)).toEqual(['translate', 'web-search']);
      const defaultRes = await resolveExtensions({
        platform: 'qqbot',
        entries: yamlConfig.entries,
        store,
      });
      expect(defaultRes.extensions.find((e) => e.id === 'translate')?.status).toBe('builtin');
      expect(defaultRes.active.map((e) => e.id)).toEqual(['translate', 'approved-ext']);

      // 2) Injected fake builtins table -> translate is builtin & active
      const fakeBuiltins: BuiltinExtensionsTable = {
        translate: { description: '内置翻译扩展' },
      };
      const resolved = await resolveExtensions({
        platform: 'qqbot',
        entries: yamlConfig.entries,
        store,
        builtins: fakeBuiltins,
      });

      const byId = new Map(resolved.extensions.map((ext) => [ext.id, ext]));

      expect(byId.get('translate')).toMatchObject({
        status: 'builtin',
        active: true,
        groups: 'all',
        builtin: { description: '内置翻译扩展' },
      });

      expect(byId.get('missing-builtin')).toMatchObject({
        status: 'unknown_builtin',
        active: false,
      });
      expect(byId.get('missing-builtin')?.reason).toBeTruthy();

      expect(byId.get('approved-ext')).toMatchObject({
        status: 'approved',
        active: true,
        groups: ['qqbot:G1'],
        manifestHash: approvedHash,
        approvalState: 'approved',
        approvedAt: 1765000001000,
      });
      expect(byId.get('approved-ext')?.manifestSummary?.name).toBe('approved-ext');

      expect(byId.get('unapproved-ext')).toMatchObject({
        status: 'unapproved',
        active: false,
        approvalState: 'unapproved',
      });

      expect(byId.get('changed-ext')).toMatchObject({
        status: 'hash_changed',
        active: false,
        manifestHash: newChangedHash,
        approvalState: 'hash_changed',
      });

      expect(byId.get('broken-ext')).toMatchObject({
        status: 'manifest_error',
        active: false,
      });
      expect(byId.get('broken-ext')?.reason).toContain('manifest.json');

      // Disabled extension still exposes valid manifest, hash, and approval state
      expect(byId.get('disabled-approved')).toMatchObject({
        status: 'disabled',
        active: false,
        enabled: false,
        groups: ['qqbot:G2'],
        manifestHash: disabledHash,
        approvalState: 'approved',
        approvedAt: 1765000003000,
      });
      expect(byId.get('disabled-approved')?.manifestSummary?.name).toBe('disabled-approved');

      expect(resolved.active.map((e) => e.id)).toEqual(['translate', 'approved-ext']);
    } finally {
      await store.close();
      temp.cleanup();
    }
  });

  it('supports pure injected manifest/approval readers without disk access', async () => {
    const yamlRes = parseExtensionsYaml(
      `
extensions:
  - id: weather-kit
    source: path:/virtual/weather-kit
    groups:
      - "1001"
`,
    );
    expect(yamlRes.errors).toEqual([]);

    const parsedManifest = parseExtensionManifestJson(JSON.stringify(makeValidManifestObject()), {
      expectedId: 'weather-kit',
    });
    expect(parsedManifest.ok).toBe(true);
    if (!parsedManifest.ok) {
      return;
    }

    const res = await resolveExtensions({
      platform: 'onebot11',
      entries: yamlRes.entries,
      readManifest: () => ({
        ok: true,
        manifest: parsedManifest.manifest,
        manifestHash: parsedManifest.manifestHash,
        manifestPath: '/virtual/weather-kit/manifest.json',
      }),
      listApprovals: () =>
        Promise.resolve([
          {
            extensionId: 'weather-kit',
            manifestHash: parsedManifest.manifestHash,
            approvedAt: 1765000000000,
          },
        ]),
    });

    expect(res.active).toHaveLength(1);
    expect(res.active[0]?.status).toBe('approved');
    expect(res.active[0]?.groups).toEqual(['onebot11:1001']);
  });

  it('converts an approved manifest into ToolSpec[] and executes end-to-end through a real ToolRegistry', async () => {
    const parsedManifest = parseExtensionManifestJson(JSON.stringify(makeValidManifestObject()), {
      expectedId: 'weather-kit',
    });
    expect(parsedManifest.ok).toBe(true);
    if (!parsedManifest.ok) {
      return;
    }

    const manifest: ExtensionManifest = parsedManifest.manifest;
    const specs = manifestToToolSpecs(manifest);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toEqual({
      name: 'weather-kit__get_forecast',
      description: '按城市名查询未来几天的天气情况',
      parameters: manifest.tools[0]!.parameters,
      limits: {
        timeoutMs: MAX_TOOL_TIMEOUT_MS,
        maxResultBytes: MAX_TOOL_RESULT_BYTES,
        maxCallsPerMinute: MAX_TOOL_CALLS_PER_MINUTE,
      },
      source: {
        kind: 'extension',
        id: 'weather-kit',
      },
    });

    const normalizedGroups = normalizeExtensionGroups('qqbot', ['GROUP_ALLOWED']);
    expect(normalizedGroups).toEqual(['qqbot:GROUP_ALLOWED']);

    const clock = new ManualClock(1_765_000_000_000);
    const registry = new ToolRegistry({
      config: {
        ...createDefaultToolsConfig(),
        enabled: true,
        timeoutMs: 5_000,
        maxResultBytes: 2_048,
        maxCallsPerMinute: 4,
      },
      clock,
    });

    const provider: ToolProvider = {
      id: manifest.name,
      listTools: () => specs,
      call: (
        name: string,
        args: Record<string, unknown>,
        ctx: ToolCallContext,
      ): Promise<ToolOutput> => {
        expect(name).toBe('weather-kit__get_forecast');
        expect(ctx.groupKey).toBe('qqbot:GROUP_ALLOWED');
        const city = typeof args['city'] === 'string' ? args['city'] : '';
        const days = typeof args['days'] === 'number' ? args['days'] : 1;
        return Promise.resolve({
          ok: true,
          text: `${city}: 晴 ${days}天`,
        });
      },
      close: () => Promise.resolve(),
    };

    registry.registerProvider(provider, {
      enabled: true,
      groups: normalizedGroups,
    });

    // Allowed group sees clamped limits & executes cleanly
    const llmTools = registry.toLlmToolDefinitions({
      groupKey: 'qqbot:GROUP_ALLOWED',
      protocolMode: 'tools',
    });
    expect(llmTools.map((t) => t.name)).toEqual(['weather-kit__get_forecast']);

    // Other group or other platform is strictly denied
    expect(
      registry.listTools({ groupKey: 'onebot11:GROUP_ALLOWED', protocolMode: 'tools' }),
    ).toEqual([]);
    expect(registry.listTools({ groupKey: 'qqbot:GROUP_OTHER', protocolMode: 'tools' })).toEqual(
      [],
    );

    const okResult = await registry.executeToolCall({
      name: 'weather-kit__get_forecast',
      args: { city: '上海', days: 3 },
      groupKey: 'qqbot:GROUP_ALLOWED',
      turnId: 'turn-1',
      round: 0,
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.status).toBe('ok');
    expect(okResult.content).toContain('上海: 晴 3天');
    expect(okResult.content).toContain('<untrusted_data>');
    expect(okResult.auditRecord.source).toEqual({ kind: 'extension', id: 'weather-kit' });
    expect(okResult.auditRecord.toolName).toBe('weather-kit__get_forecast');

    // Invalid args rejected by manifest schema before provider is ever invoked
    const badArgsResult = await registry.executeToolCall({
      name: 'weather-kit__get_forecast',
      args: { days: 3 },
      groupKey: 'qqbot:GROUP_ALLOWED',
      turnId: 'turn-2',
      round: 0,
    });
    expect(badArgsResult.ok).toBe(false);
    expect(badArgsResult.status).toBe('error');

    await registry.close();
  });
});
