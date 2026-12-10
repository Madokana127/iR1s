import { describe, expect, it } from 'vitest';
import { createProviderFixture, FAKE_TOOL_NAMES, qualified } from './helpers/mcp-fixture.js';

describe('McpToolProvider 冒烟', () => {
  it('listTools 返回清单里的限定名', async () => {
    const fixture = await createProviderFixture();
    try {
      const specs = fixture.provider.listTools();
      expect(specs.map((spec) => spec.name)).toEqual(
        FAKE_TOOL_NAMES.map((name) => qualified(name)),
      );
      expect(specs.every((spec) => spec.source.kind === 'extension')).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('echo 调用返回 ok 和原文', async () => {
    const fixture = await createProviderFixture();
    try {
      const output = await fixture.provider.call(
        qualified('echo'),
        { text: '你好，MCP' },
        fixture.callContext,
      );
      expect(output).toEqual({ ok: true, text: '你好，MCP' });
    } finally {
      await fixture.close();
    }
  });
});
