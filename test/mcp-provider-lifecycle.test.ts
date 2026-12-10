import { describe, expect, it } from 'vitest';
import {
  prepareExtensionLaunch,
  type PrepareExtensionLaunchResult,
} from '../src/extensions/launch.js';
import { getTrackedChildPidCount, isPidAlive } from '../src/extensions/mcp-provider.js';
import type { ToolOutput } from '../src/tools/types.js';
import {
  createProviderFixture,
  makeCallContext,
  qualified,
  waitForCondition,
  type ProviderFixture,
} from './helpers/mcp-fixture.js';

const IDLE_TIMEOUT_MS = 2_000;
const SHORT_GRACE_MS = 50;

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

function requireNumber(value: number | null, label: string): number {
  if (value === null) {
    throw new Error(`expected ${label} to be set`);
  }
  return value;
}

async function tick(times = 5): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** Opens a connection with a harmless call so `getStatus().pid` is populated. */
async function warmUp(fixture: ProviderFixture): Promise<number> {
  expectOk(await fixture.provider.call(qualified('echo'), { text: 'warm' }, fixture.callContext));
  return requirePid(fixture.provider.getStatus().pid);
}

describe('McpToolProvider 生命周期', () => {
  it('两个并发的首次调用只启动一个进程', async () => {
    const fixture = await createProviderFixture();
    try {
      const outputs = await Promise.all([
        fixture.provider.call(qualified('echo'), { text: 'a' }, fixture.callContext),
        fixture.provider.call(qualified('echo'), { text: 'b' }, fixture.callContext),
      ]);
      expect(outputs.map((output) => expectOk(output))).toEqual(['a', 'b']);
      expect(fixture.provider.getStatus().totalStarts).toBe(1);
    } finally {
      await fixture.close();
    }
  });

  it('空闲超时后子进程退出，下一次调用重新启动并成功', async () => {
    const fixture = await createProviderFixture({
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      shutdownGraceMs: SHORT_GRACE_MS,
    });
    try {
      const pid = await warmUp(fixture);
      await waitForCondition(
        () => fixture.clock.sleepHistory.includes(IDLE_TIMEOUT_MS),
        'idle timer registration',
      );

      await fixture.clock.advanceBy(IDLE_TIMEOUT_MS);
      await waitForCondition(() => !isPidAlive(pid), 'idle child to exit');
      await fixture.provider.waitForPendingTeardowns();

      expect(fixture.provider.getStatus().state).toBe('idle');
      expect(fixture.provider.isAvailable()).toBe(true);

      const totalBefore = fixture.provider.getStatus().totalStarts;
      const text = expectOk(
        await fixture.provider.call(qualified('echo'), { text: 'again' }, fixture.callContext),
      );
      expect(text).toBe('again');
      await waitForCondition(
        () => fixture.provider.getStatus().totalStarts === totalBefore + 1,
        'restart after idle close',
      );
    } finally {
      await fixture.close();
    }
  });

  it('崩溃后的退避随连续失败次数变长，成功后清零', async () => {
    const fixture = await createProviderFixture();
    try {
      const provider = fixture.provider;

      const first = await provider.call(qualified('crash'), {}, fixture.callContext);
      await provider.waitForPendingTeardowns();
      expect(expectErr(first).length).toBeGreaterThan(0);
      expect(provider.getStatus().consecutiveFailures).toBe(1);
      expect(provider.isAvailable()).toBe(false);
      const firstDelay =
        requireNumber(provider.getStatus().unhealthyUntilMs, 'unhealthyUntilMs') -
        fixture.clock.monotonicNow();

      await fixture.clock.advanceBy(firstDelay);
      expect(provider.isAvailable()).toBe(true);

      const second = await provider.call(qualified('crash'), {}, fixture.callContext);
      await provider.waitForPendingTeardowns();
      expect(expectErr(second).length).toBeGreaterThan(0);
      expect(provider.getStatus().consecutiveFailures).toBe(2);
      const secondDelay =
        requireNumber(provider.getStatus().unhealthyUntilMs, 'unhealthyUntilMs') -
        fixture.clock.monotonicNow();
      expect(secondDelay).toBeGreaterThan(firstDelay);

      await fixture.clock.advanceBy(secondDelay);
      expect(provider.isAvailable()).toBe(true);

      const recovered = expectOk(
        await provider.call(qualified('echo'), { text: 'recovered' }, fixture.callContext),
      );
      expect(recovered).toBe('recovered');
      expect(provider.getStatus().consecutiveFailures).toBe(0);
      expect(provider.getStatus().unhealthyUntilMs).toBeNull();
    } finally {
      await fixture.close();
    }
  });

  it('close() 调两次都正常返回，之后不再启动新进程', async () => {
    const fixture = await createProviderFixture();
    try {
      const baselineTracked = getTrackedChildPidCount();
      const pid = await warmUp(fixture);

      await fixture.provider.close();
      await fixture.provider.close();
      expect(isPidAlive(pid)).toBe(false);

      const totalStarts = fixture.provider.getStatus().totalStarts;
      const output = await fixture.provider.call(
        qualified('echo'),
        { text: 'x' },
        fixture.callContext,
      );
      expect(expectErr(output)).toContain('closed');
      expect(fixture.provider.getStatus().totalStarts).toBe(totalStarts);
      expect(fixture.provider.getStatus().state).toBe('closed');
      expect(getTrackedChildPidCount()).toBe(baselineTracked);
    } finally {
      await fixture.close();
    }
  });

  it.skipIf(process.platform === 'win32')(
    '--ignore-shutdown 时 close() 返回后子进程已不存在',
    async () => {
      const fixture = await createProviderFixture({
        serverArgs: ['--ignore-shutdown'],
        shutdownGraceMs: SHORT_GRACE_MS,
      });
      try {
        const pid = await warmUp(fixture);
        await fixture.provider.close();
        expect(isPidAlive(pid)).toBe(false);
      } finally {
        await fixture.close();
      }
    },
  );

  it('--hang-init 启动进行中调用 close() 不留下残留子进程', async () => {
    const fixture = await createProviderFixture({ serverArgs: ['--hang-init'] });
    try {
      const baselineTracked = getTrackedChildPidCount();
      const pending = fixture.provider.call(qualified('echo'), { text: 'x' }, fixture.callContext);
      await waitForCondition(
        () => getTrackedChildPidCount() > baselineTracked && fixture.clock.pendingCount > 0,
        'hanging startup to spawn its child',
      );

      await fixture.provider.close();
      const output = await pending;
      await fixture.provider.waitForPendingTeardowns();

      expect(expectErr(output).length).toBeGreaterThan(0);
      expect(getTrackedChildPidCount()).toBe(baselineTracked);
      expect(fixture.provider.getStatus().pid).toBeNull();
      expect(fixture.provider.isAvailable()).toBe(false);
    } finally {
      await fixture.close();
    }
  });

  it('启动期间唯一调用方取消后，后台启动完成仍按空闲超时回收子进程', async () => {
    const baselineTracked = getTrackedChildPidCount();
    let releaseStartup!: () => void;
    const startupGate = new Promise<void>((resolve) => {
      releaseStartup = resolve;
    });
    let launchCalls = 0;
    const fixture = await createProviderFixture({
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      shutdownGraceMs: SHORT_GRACE_MS,
      prepareLaunch: async (options) => {
        launchCalls += 1;
        await startupGate;
        return prepareExtensionLaunch(options);
      },
    });
    try {
      const controller = new AbortController();
      const pending = fixture.provider.call(
        qualified('echo'),
        { text: 'a' },
        makeCallContext(controller.signal),
      );
      await waitForCondition(() => launchCalls === 1, 'prepareLaunch to block on the gate');
      controller.abort(new Error('turn cancelled'));
      expect(expectErr(await pending)).toContain('cancelled');

      releaseStartup();
      await waitForCondition(
        () => fixture.provider.getStatus().state === 'ready',
        'background startup to finish',
      );
      await waitForCondition(
        () => fixture.clock.sleepHistory.includes(IDLE_TIMEOUT_MS),
        'idle timer registration after startup',
      );

      await fixture.clock.advanceBy(IDLE_TIMEOUT_MS);
      await waitForCondition(
        () => fixture.provider.getStatus().state === 'idle',
        'idle close after startup',
      );
      await fixture.provider.waitForPendingTeardowns();
      expect(getTrackedChildPidCount()).toBe(baselineTracked);
    } finally {
      await fixture.close();
    }
  });

  it('prepareLaunch 永不返回时 close() 仍能返回', async () => {
    const baselineTracked = getTrackedChildPidCount();
    let launchCalls = 0;
    const fixture = await createProviderFixture({
      prepareLaunch: () => {
        launchCalls += 1;
        return new Promise<PrepareExtensionLaunchResult>(() => undefined);
      },
    });
    try {
      const pending = fixture.provider.call(qualified('echo'), { text: 'x' }, fixture.callContext);
      await waitForCondition(() => launchCalls === 1, 'prepareLaunch to start');

      await fixture.provider.close();

      const output = await pending;
      expect(output.ok).toBe(false);
      expect(getTrackedChildPidCount()).toBe(baselineTracked);
    } finally {
      await fixture.close();
    }
  });

  it('prepareLaunch 卡住时启动超时按失败处理，迟到的结果不再起进程', async () => {
    const baselineTracked = getTrackedChildPidCount();
    let launchCalls = 0;
    let resolveLaunch!: (value: PrepareExtensionLaunchResult) => void;
    const startupTimeoutMs = 5_000;
    const fixture = await createProviderFixture({
      startupTimeoutMs,
      prepareLaunch: () => {
        launchCalls += 1;
        return new Promise<PrepareExtensionLaunchResult>((resolve) => {
          resolveLaunch = resolve;
        });
      },
    });
    try {
      const pending = fixture.provider.call(qualified('echo'), { text: 'x' }, fixture.callContext);
      await waitForCondition(() => launchCalls === 1, 'prepareLaunch to start');

      await fixture.clock.advanceBy(startupTimeoutMs);
      const output = await pending;
      expect(expectErr(output)).toContain('timed out');
      expect(fixture.provider.isAvailable()).toBe(false);
      expect(fixture.provider.getStatus().consecutiveFailures).toBe(1);

      const totalStartsBefore = fixture.provider.getStatus().totalStarts;
      resolveLaunch({
        ok: true,
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        env: {},
        cwd: fixture.workDir,
        extensionDir: fixture.extensionDir,
        workDir: fixture.workDir,
        enforced: {
          mode: 'none',
          sandboxed: false,
          fsReadRestricted: false,
          allowedFsRead: [],
          fsWriteRestricted: false,
          allowedFsWrite: [],
          childProcessBlocked: false,
          workerBlocked: false,
          nativeAddonsBlocked: false,
          networkBlocked: false,
          summary: [],
        },
        droppedEnvKeys: [],
      });
      await tick();

      expect(fixture.provider.getStatus().totalStarts).toBe(totalStartsBefore);
      expect(getTrackedChildPidCount()).toBe(baselineTracked);
    } finally {
      await fixture.close();
    }
  });

  it('启动期间一个调用方 abort 不影响另一个等待中的调用', async () => {
    let releaseStartup!: () => void;
    const startupGate = new Promise<void>((resolve) => {
      releaseStartup = resolve;
    });
    let launchCalls = 0;
    const fixture = await createProviderFixture({
      prepareLaunch: async (options) => {
        launchCalls += 1;
        await startupGate;
        return prepareExtensionLaunch(options);
      },
    });
    try {
      const controller = new AbortController();
      const cancelled = fixture.provider.call(
        qualified('echo'),
        { text: 'a' },
        makeCallContext(controller.signal),
      );
      await waitForCondition(() => launchCalls === 1, 'prepareLaunch to block on the gate');

      const survivor = fixture.provider.call(qualified('echo'), { text: 'b' }, fixture.callContext);
      controller.abort(new Error('caller went away'));
      expect(expectErr(await cancelled)).toContain('cancelled');

      releaseStartup();
      expect(expectOk(await survivor)).toBe('b');
      expect(launchCalls).toBe(1);
      expect(fixture.provider.getStatus().totalStarts).toBe(1);
      expect(fixture.provider.isAvailable()).toBe(true);
    } finally {
      await fixture.close();
    }
  });
});
