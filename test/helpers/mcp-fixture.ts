import { realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import {
  APP_SLUG,
  MAX_TOOL_CALLS_PER_MINUTE,
  MAX_TOOL_RESULT_BYTES,
} from '../../src/config/index.js';
import {
  McpToolProvider,
  type McpToolProviderLogEntry,
  type McpToolProviderOptions,
} from '../../src/extensions/mcp-provider.js';
import type { ExtensionManifest, ExtensionToolManifest } from '../../src/extensions/manifest.js';
import type { ToolCallContext } from '../../src/tools/index.js';

export const FAKE_SERVER_SOURCE = fileURLToPath(new URL('./fake-mcp-server.mjs', import.meta.url));
export const FAKE_EXTENSION_ID = 'fake-kit';
export const FAKE_TOOL_NAMES = [
  'echo',
  'is_error',
  'non_text',
  'hang',
  'crash',
  'huge',
  'garbage',
  'stderr_flood',
  'env_keys',
  'probe',
] as const;

/** Returns the manifest-qualified tool name (`<extensionId>__<toolName>`). */
export function qualified(toolName: string): string {
  return `${FAKE_EXTENSION_ID}__${toolName}`;
}

export function makeCallContext(signal: AbortSignal): ToolCallContext {
  return {
    groupKey: 'fake-group',
    turnId: 'turn-1',
    signal,
  };
}

/**
 * Yields to the event loop until `predicate` holds, without sleeping: each iteration only
 * gives pending I/O callbacks a chance to run, and `timeoutMs` is a deadline, not a delay.
 */
export async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `waitForCondition timed out after ${timeoutMs}ms while waiting for ${description}`,
      );
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

export interface ProviderFixture {
  readonly rootDir: string;
  readonly extensionDir: string;
  readonly dataDir: string;
  readonly workDir: string;
  readonly extensionId: string;
  readonly provider: McpToolProvider;
  readonly clock: ManualClock;
  readonly startupTimeoutMs: number;
  readonly logs: McpToolProviderLogEntry[];
  readonly callContext: ToolCallContext;
  close(): Promise<void>;
}

export interface ProviderFixtureOptions {
  readonly serverArgs?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly knownSecrets?: readonly string[];
  readonly hostSecretEnvNames?: readonly string[];
  readonly fsWrite?: boolean;
  readonly network?: ExtensionManifest['permissions']['network'];
  /** Reuse an existing empty directory instead of creating a fresh temp one. */
  readonly rootDir?: string;
  readonly startupTimeoutMs?: number;
  readonly shutdownGraceMs?: number;
  readonly idleTimeoutMs?: number;
  readonly prepareLaunch?: McpToolProviderOptions['prepareLaunch'];
}

function fakeToolManifest(name: string): ExtensionToolManifest {
  return {
    name,
    description: `fake tool ${name}`,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        secret: { type: 'string' },
        op: { type: 'string' },
        target: { type: 'string' },
      },
    },
    timeoutMs: 5_000,
    maxResultBytes: MAX_TOOL_RESULT_BYTES,
    maxCallsPerMinute: MAX_TOOL_CALLS_PER_MINUTE,
  };
}

function fakeManifest(
  serverArgs: readonly string[],
  fsWrite: boolean,
  network: ExtensionManifest['permissions']['network'],
): ExtensionManifest {
  return {
    name: FAKE_EXTENSION_ID,
    version: '1.0.0',
    description: '测试用的假 MCP 扩展',
    tools: FAKE_TOOL_NAMES.map((name) => fakeToolManifest(name)),
    permissions: {
      network,
      chatContext: { maxMessages: 8 },
      fsWrite,
    },
    runtime: {
      kind: 'node',
      command: 'node',
      args: ['server.mjs', ...serverArgs],
    },
  };
}

const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;

/**
 * Creates a throwaway extension directory containing a copy of `fake-mcp-server.mjs` plus a
 * `dataDir`, and wires an `McpToolProvider` to it. The provider runs on a `ManualClock`, so
 * every timeout in the provider is driven by explicit `clock.advanceBy(...)` calls.
 */
export async function createProviderFixture(
  options: ProviderFixtureOptions = {},
): Promise<ProviderFixture> {
  const rawRootDir = options.rootDir ?? (await mkdtemp(path.join(os.tmpdir(), `${APP_SLUG}-mcp-`)));
  const rootDir = realpathSync.native(rawRootDir);
  const extensionDir = path.join(rootDir, 'ext');
  const dataDir = path.join(rootDir, 'data');
  const workDir = path.join(dataDir, 'extensions', FAKE_EXTENSION_ID, 'work');
  await mkdir(extensionDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await copyFile(FAKE_SERVER_SOURCE, path.join(extensionDir, 'server.mjs'));

  const clock = new ManualClock(1_000_000);
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const logs: McpToolProviderLogEntry[] = [];

  const provider = new McpToolProvider({
    manifest: fakeManifest(
      options.serverArgs ?? [],
      options.fsWrite ?? false,
      options.network ?? 'none',
    ),
    extensionDir,
    dataDir,
    env: options.env ?? {},
    clock,
    startupTimeoutMs,
    onLog: (entry) => {
      logs.push(entry);
    },
    ...(options.knownSecrets !== undefined ? { knownSecrets: options.knownSecrets } : {}),
    ...(options.hostSecretEnvNames !== undefined
      ? { hostSecretEnvNames: options.hostSecretEnvNames }
      : {}),
    ...(options.shutdownGraceMs !== undefined ? { shutdownGraceMs: options.shutdownGraceMs } : {}),
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    ...(options.prepareLaunch !== undefined ? { prepareLaunch: options.prepareLaunch } : {}),
  });

  return {
    rootDir,
    extensionDir,
    dataDir,
    workDir,
    extensionId: FAKE_EXTENSION_ID,
    provider,
    clock,
    startupTimeoutMs,
    logs,
    callContext: makeCallContext(new AbortController().signal),
    close: async (): Promise<void> => {
      await provider.close();
      await rm(rootDir, {
        recursive: true,
        force: true,
        ...(process.platform === 'win32' ? { maxRetries: 10, retryDelay: 50 } : {}),
      });
    },
  };
}
