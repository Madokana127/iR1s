import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { createDefaultToolsConfig } from '../src/config/index.js';
import {
  ToolRegistry,
  type ToolCallContext,
  type ToolOutput,
  type ToolProvider,
  type ToolSpec,
} from '../src/tools/index.js';
import { isToolTimeoutAbortReason } from '../src/tools/types.js';

const NOW = 1_765_000_000_000;
const TOOL_TIMEOUT_MS = 500;

const GATED_TOOL: ToolSpec = {
  name: 'gated_tool',
  description: 'availability gated tool',
  parameters: { type: 'object', properties: {} },
  limits: { timeoutMs: TOOL_TIMEOUT_MS, maxResultBytes: 1_024, maxCallsPerMinute: 6 },
  source: { kind: 'builtin', id: 'gated-ext' },
};

function makeRegistry(clock: ManualClock = new ManualClock(NOW)): ToolRegistry {
  return new ToolRegistry({
    config: {
      ...createDefaultToolsConfig(),
      enabled: true,
      timeoutMs: TOOL_TIMEOUT_MS,
    },
    clock,
  });
}

function callRequest(
  overrides: {
    readonly turnId?: string;
    readonly signal?: AbortSignal;
  } = {},
): {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly groupKey: string;
  readonly turnId: string;
  readonly round: number;
  readonly signal?: AbortSignal;
} {
  return {
    name: GATED_TOOL.name,
    args: {},
    groupKey: 'sim:g1',
    turnId: overrides.turnId ?? 'turn-1',
    round: 0,
    ...(overrides.signal !== undefined ? { signal: overrides.signal } : {}),
  };
}

describe('ToolRegistry 按 provider 可用性过滤工具', () => {
  it('isAvailable() 为 false 时不暴露工具且拒绝执行', async () => {
    const registry = makeRegistry();
    let callCount = 0;
    const provider: ToolProvider = {
      id: 'gated-ext',
      isAvailable: () => false,
      listTools: () => [GATED_TOOL],
      call: () => {
        callCount += 1;
        return Promise.resolve({ ok: true, text: 'should not run' });
      },
      close: () => Promise.resolve(),
    };
    registry.registerProvider(provider);

    expect(registry.listTools()).toEqual([]);
    expect(registry.toLlmToolDefinitions()).toEqual([]);

    const result = await registry.executeToolCall(callRequest());
    expect(result.status).toBe('denied');
    expect(result.ok).toBe(false);
    expect(callCount).toBe(0);
  });

  it('isAvailable() 抛错按不可用处理，恢复后工具重新出现', async () => {
    const registry = makeRegistry();
    let mode: 'throwing' | 'available' = 'throwing';
    let callCount = 0;
    const provider: ToolProvider = {
      id: 'gated-ext',
      isAvailable: () => {
        if (mode === 'throwing') {
          throw new Error('availability probe failed');
        }
        return true;
      },
      listTools: () => [GATED_TOOL],
      call: () => {
        callCount += 1;
        return Promise.resolve({ ok: true, text: 'ran' });
      },
      close: () => Promise.resolve(),
    };
    registry.registerProvider(provider);

    expect(registry.listTools()).toEqual([]);
    const denied = await registry.executeToolCall(callRequest());
    expect(denied.status).toBe('denied');
    expect(callCount).toBe(0);

    mode = 'available';
    expect(registry.listTools().map((spec) => spec.name)).toEqual([GATED_TOOL.name]);
    expect(registry.toLlmToolDefinitions().map((def) => def.name)).toEqual([GATED_TOOL.name]);

    const allowed = await registry.executeToolCall(callRequest({ turnId: 'turn-2' }));
    expect(allowed.status).toBe('ok');
    expect(callCount).toBe(1);
  });

  it('工具超时时 provider 收到的 signal.reason 通过 isToolTimeoutAbortReason', async () => {
    const clock = new ManualClock(NOW);
    const registry = makeRegistry(clock);
    let seenReason: unknown;
    const provider: ToolProvider = {
      id: 'slow-ext',
      listTools: () => [GATED_TOOL],
      call: (_name: string, _args: Record<string, unknown>, ctx: ToolCallContext) => {
        return new Promise<ToolOutput>(() => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              seenReason = ctx.signal.reason;
            },
            { once: true },
          );
        });
      },
      close: () => Promise.resolve(),
    };
    registry.registerProvider(provider);

    const pending = registry.executeToolCall(callRequest());
    await clock.advanceBy(TOOL_TIMEOUT_MS);
    const result = await pending;

    expect(result.status).toBe('timeout');
    expect(isToolTimeoutAbortReason(seenReason)).toBe(true);
  });

  it('回合取消时 provider 收到的 signal.reason 不通过 isToolTimeoutAbortReason', async () => {
    const registry = makeRegistry();
    let seenReason: unknown;
    const provider: ToolProvider = {
      id: 'slow-ext',
      listTools: () => [GATED_TOOL],
      call: (_name: string, _args: Record<string, unknown>, ctx: ToolCallContext) => {
        return new Promise<ToolOutput>(() => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              seenReason = ctx.signal.reason;
            },
            { once: true },
          );
        });
      },
      close: () => Promise.resolve(),
    };
    registry.registerProvider(provider);

    const controller = new AbortController();
    const pending = registry.executeToolCall(callRequest({ signal: controller.signal }));
    controller.abort(new Error('turn cancelled'));

    const result = await pending;
    expect(result.cancelled).toBe(true);
    expect(result.status).toBe('error');
    expect(seenReason).toBeInstanceOf(Error);
    expect(isToolTimeoutAbortReason(seenReason)).toBe(false);
  });
});
