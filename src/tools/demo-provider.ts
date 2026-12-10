import type { ToolCallContext, ToolOutput, ToolProvider, ToolSpec } from './types.js';

export const DEMO_ECHO_TOOL_NAME = 'demo_echo';

const DEMO_ECHO_SPEC: ToolSpec = {
  name: DEMO_ECHO_TOOL_NAME,
  description:
    '用于测试与演示的极小本地回声假工具（不联网、不访问真实服务），把输入的 text 原样回显。',
  parameters: {
    type: 'object',
    properties: {
      text: {
        type: 'string',
        minLength: 1,
        maxLength: 200,
        description: '要回显的测试文本',
      },
    },
    required: ['text'],
    additionalProperties: false,
  },
  limits: {
    timeoutMs: 2_000,
    maxResultBytes: 1_024,
    maxCallsPerMinute: 6,
  },
  source: {
    kind: 'builtin',
    id: 'builtin-demo',
  },
};

/**
 * Minimal local-only built-in fake tool provider for M4-1 tests and demos.
 * Does not perform any network I/O, disk access, or message sending.
 */
export function createDemoBuiltinToolProvider(): ToolProvider {
  return {
    id: 'builtin-demo',
    listTools(): readonly ToolSpec[] {
      return [DEMO_ECHO_SPEC];
    },
    call(name: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutput> {
      if (ctx.signal.aborted) {
        return Promise.resolve({ ok: false, error: 'Tool execution aborted' });
      }
      if (name !== DEMO_ECHO_TOOL_NAME) {
        return Promise.resolve({ ok: false, error: `Unknown tool: ${name}` });
      }
      const text = typeof args['text'] === 'string' ? args['text'] : '';
      return Promise.resolve({ ok: true, text: `[demo_echo] ${text}` });
    },
    close(): Promise<void> {
      return Promise.resolve();
    },
  };
}
