import { describe, expect, it } from 'vitest';
import { getTrackedChildPidCount, isPidAlive } from '../src/extensions/mcp-provider.js';
import { ToolTimeoutAbortError, type ToolOutput } from '../src/tools/types.js';
import {
  createProviderFixture,
  makeCallContext,
  qualified,
  waitForCondition,
  type ProviderFixture,
} from './helpers/mcp-fixture.js';

const FAKE_SECRET = 'fake-secret-value-7cb1d3';

function expectOk(output: ToolOutput): string {
  if (!output.ok) {
    throw new Error(`expected ok output, got error: ${output.error}`);
  }
  return output.text;
}

function expectErr(output: ToolOutput): string {
  if (output.ok) {
    throw new Error(`expected error output, got text: ${output.text}`);
  }
  return output.error;
}

function requirePid(value: number | null): number {
  if (value === null) {
    throw new Error('expected a live child pid from provider status');
  }
  return value;
}

/** Opens a connection with a harmless call so `getStatus().pid` is populated. */
async function warmUp(fixture: ProviderFixture): Promise<number> {
  expectOk(await fixture.provider.call(qualified('echo'), { text: 'warm' }, fixture.callContext));
  return requirePid(fixture.provider.getStatus().pid);
}

describe('McpToolProvider 故障路径', () => {
  it('is_error 返回 ok:false 并带服务端文字', async () => {
    const fixture = await createProviderFixture();
    try {
      const output = await fixture.provider.call(qualified('is_error'), {}, fixture.callContext);
      expect(expectErr(output)).toContain('fake tool failure');
      expect(fixture.provider.isAvailable()).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('non_text 返回占位说明且不含图片数据', async () => {
    const fixture = await createProviderFixture();
    try {
      const text = expectOk(
        await fixture.provider.call(qualified('non_text'), {}, fixture.callContext),
      );
      expect(text).toContain('non-text caption');
      expect(text).toContain('非文本内容: image (image/png)');
      expect(text).not.toContain('iVBORw0KGgo');
    } finally {
      await fixture.close();
    }
  });

  it('garbage 行后面的合法响应仍能成功', async () => {
    const fixture = await createProviderFixture();
    try {
      const text = expectOk(
        await fixture.provider.call(qualified('garbage'), {}, fixture.callContext),
      );
      expect(text).toBe('garbage survived');
      expect(fixture.provider.isAvailable()).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('huge 响应超出缓冲上限时进程被回收且不可用', async () => {
    const fixture = await createProviderFixture();
    try {
      const pid = await warmUp(fixture);
      const output = await fixture.provider.call(qualified('huge'), {}, fixture.callContext);
      await fixture.provider.waitForPendingTeardowns();
      expect(expectErr(output).length).toBeGreaterThan(0);
      expect(isPidAlive(pid)).toBe(false);
      expect(fixture.provider.isAvailable()).toBe(false);
      expect(fixture.provider.getStatus().pid).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it('crash 时调用失败且不可用', async () => {
    const fixture = await createProviderFixture();
    try {
      const output = await fixture.provider.call(qualified('crash'), {}, fixture.callContext);
      await fixture.provider.waitForPendingTeardowns();
      expect(expectErr(output).length).toBeGreaterThan(0);
      expect(fixture.provider.isAvailable()).toBe(false);
      expect(fixture.provider.getStatus().state).not.toBe('ready');
    } finally {
      await fixture.close();
    }
  });

  it('工具超时 abort 会终结子进程并将扩展标记为不可用', async () => {
    const fixture = await createProviderFixture();
    try {
      const pid = await warmUp(fixture);
      const controller = new AbortController();
      const pending = fixture.provider.call(
        qualified('hang'),
        {},
        makeCallContext(controller.signal),
      );
      await waitForCondition(
        () => fixture.provider.getStatus().inFlightCalls === 1,
        'hang call to be in flight',
      );
      controller.abort(new ToolTimeoutAbortError(qualified('hang'), 5_000));

      const output = await pending;
      await fixture.provider.waitForPendingTeardowns();
      expect(expectErr(output).length).toBeGreaterThan(0);
      expect(isPidAlive(pid)).toBe(false);
      expect(fixture.provider.isAvailable()).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it('回合取消 abort 只取消调用，子进程存活且扩展仍可用', async () => {
    const fixture = await createProviderFixture();
    try {
      const pid = await warmUp(fixture);
      const controller = new AbortController();
      const pending = fixture.provider.call(
        qualified('hang'),
        {},
        makeCallContext(controller.signal),
      );
      await waitForCondition(
        () => fixture.provider.getStatus().inFlightCalls === 1,
        'hang call to be in flight',
      );
      controller.abort(new Error('turn cancelled'));

      const output = await pending;
      expect(expectErr(output)).toContain('cancelled');
      expect(isPidAlive(pid)).toBe(true);
      expect(fixture.provider.isAvailable()).toBe(true);

      const echo = expectOk(
        await fixture.provider.call(
          qualified('echo'),
          { text: 'still alive' },
          fixture.callContext,
        ),
      );
      expect(echo).toBe('still alive');
    } finally {
      await fixture.close();
    }
  });

  it('initialize 挂起导致启动超时后子进程被回收且不可用', async () => {
    const fixture = await createProviderFixture({ serverArgs: ['--hang-init'] });
    try {
      const baselineTracked = getTrackedChildPidCount();
      const pending = fixture.provider.call(qualified('echo'), { text: 'x' }, fixture.callContext);

      await waitForCondition(
        () => fixture.clock.pendingCount > 0 && getTrackedChildPidCount() > baselineTracked,
        'startup timer registration and child spawn',
      );
      expect(fixture.provider.getStatus().state).toBe('starting');

      await fixture.clock.advanceBy(fixture.startupTimeoutMs);

      const output = await pending;
      await fixture.provider.waitForPendingTeardowns();
      expect(expectErr(output)).toContain('timed out');
      expect(fixture.provider.isAvailable()).toBe(false);
      expect(fixture.provider.getStatus().pid).toBeNull();
      // The startup phase never exposes the pid through getStatus(), so child reaping is
      // asserted through the provider's own tracked-pid counter instead of isPidAlive().
      expect(getTrackedChildPidCount()).toBe(baselineTracked);
    } finally {
      await fixture.close();
    }
  });

  it('stderr 洪水里的已知密钥不会出现在 provider 日志中', async () => {
    const fixture = await createProviderFixture({ knownSecrets: [FAKE_SECRET] });
    try {
      const text = expectOk(
        await fixture.provider.call(
          qualified('stderr_flood'),
          { secret: FAKE_SECRET },
          fixture.callContext,
        ),
      );
      expect(text).toBe('stderr flooded');
      expect(fixture.provider.getRecentStderr()).not.toContain(FAKE_SECRET);

      await fixture.provider.close();
      expect(fixture.logs.some((entry) => entry.event === 'stderr')).toBe(true);
      expect(fixture.logs.length).toBeGreaterThan(0);
      for (const entry of fixture.logs) {
        expect(entry.message).not.toContain(FAKE_SECRET);
      }
    } finally {
      await fixture.close();
    }
  });
});
