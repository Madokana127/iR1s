import path from 'node:path';
import type { SimClock } from '../adapters/sim/clock.js';
import { scrubSecrets } from '../config/index.js';
import type { Platform } from '../core/events.js';
import type { ExtensionApprovalRecord, Store } from '../store/types.js';
import type { ToolProvider, ToolRegistry } from '../tools/index.js';
import { loadExtensionsYaml, type ExtensionConfigEntry } from './config.js';
import { prepareExtensionLaunch } from './launch.js';
import { McpToolProvider } from './mcp-provider.js';
import { resolveExtensions, type ExtensionStatus } from './resolve.js';

export const EXTENSIONS_YAML_FILENAME = 'extensions.yaml';

export type ExtensionLoadLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface ExtensionLoadLogEntry {
  readonly level: ExtensionLoadLogLevel;
  readonly message: string;
}

export interface SkippedExtension {
  readonly id: string;
  readonly status: ExtensionStatus;
}

export interface ExtensionLoadSummary {
  /** Ids of the extensions whose providers were registered. */
  readonly loaded: readonly string[];
  /** Ids of the resolved extensions that were not installed, with their resolution status. */
  readonly skipped: readonly SkippedExtension[];
}

export interface LoadExtensionProvidersOptions {
  readonly botDir: string;
  readonly dataDir: string;
  /** Chat platform used to build the `<platform>:<groupId>` group keys the registry expects. */
  readonly platform: Platform;
  readonly registry: ToolRegistry;
  /** Extension approval reader; when absent or failing, no extension counts as approved. */
  readonly store?: Pick<Store, 'listExtensionApprovals'>;
  readonly knownSecrets?: readonly string[];
  readonly hostSecretEnvNames?: readonly string[];
  readonly clock?: SimClock;
  readonly onLog?: (entry: ExtensionLoadLogEntry) => void;
  /** Factories for built-in extension ids; missing ids are skipped with a warning. */
  readonly builtinProviders?: BuiltinProviderFactories;
  /** Node platform used for path handling; defaults to `process.platform`. */
  readonly nodePlatform?: NodeJS.Platform;
  readonly nodeVersion?: string;
  readonly nodeExecPath?: string;
}

export type BuiltinProviderFactoryResult =
  | { readonly kind: 'available'; readonly provider: ToolProvider }
  | { readonly kind: 'unavailable'; readonly reason: string };

export type BuiltinProviderFactory = () => BuiltinProviderFactoryResult;

export type BuiltinProviderFactories =
  Readonly<Record<string, BuiltinProviderFactory>> | ReadonlyMap<string, BuiltinProviderFactory>;

function isBuiltinFactoryMap(
  factories: BuiltinProviderFactories,
): factories is ReadonlyMap<string, BuiltinProviderFactory> {
  return factories instanceof Map;
}

function lookupBuiltinProviderFactory(
  factories: BuiltinProviderFactories | undefined,
  extensionId: string,
): BuiltinProviderFactory | undefined {
  if (factories === undefined) {
    return undefined;
  }
  if (isBuiltinFactoryMap(factories)) {
    return factories.get(extensionId);
  }
  const record: Readonly<Record<string, BuiltinProviderFactory>> = factories;
  return Object.hasOwn(record, extensionId) ? record[extensionId] : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Loads `<botDir>/extensions.yaml`, resolves every extension entry, and registers MCP tool
 * providers for the approved path-based extensions. Never throws and never spawns a child
 * process: logging in `onLog` and the returned summary only ever contain ids/statuses, never
 * extension `env` values.
 */
export async function loadExtensionProviders(
  options: LoadExtensionProvidersOptions,
): Promise<ExtensionLoadSummary> {
  const knownSecrets = options.knownSecrets ?? [];
  const hostSecretEnvNames = options.hostSecretEnvNames ?? [];
  const nodePlatform = options.nodePlatform ?? process.platform;
  const log = (level: ExtensionLoadLogLevel, message: string): void => {
    if (options.onLog === undefined) {
      return;
    }
    try {
      options.onLog({ level, message: scrubSecrets(message, knownSecrets) });
    } catch {
      // Isolate logger errors
    }
  };

  const yamlPath = path.join(options.botDir, EXTENSIONS_YAML_FILENAME);
  let entries: readonly ExtensionConfigEntry[];
  try {
    const parsed = await loadExtensionsYaml(yamlPath, {
      allowMissing: true,
      botDir: options.botDir,
      platform: nodePlatform,
    });
    if (parsed.fatal !== undefined) {
      log('warn', `扩展配置不可用，未装载任何扩展: ${parsed.fatal}`);
      return { loaded: [], skipped: [] };
    }
    for (const entryError of parsed.errors) {
      const label = entryError.id ?? `#${entryError.index}`;
      log('warn', `扩展条目 ${label} 配置无效: ${entryError.message}`);
    }
    entries = parsed.entries;
  } catch (error: unknown) {
    log('warn', `读取扩展配置失败，未装载任何扩展: ${describeError(error)}`);
    return { loaded: [], skipped: [] };
  }

  const listApprovals = async (
    extensionId: string,
  ): Promise<readonly ExtensionApprovalRecord[]> => {
    const reader = options.store?.listExtensionApprovals;
    if (reader === undefined) {
      return [];
    }
    try {
      return await reader.call(options.store, extensionId);
    } catch (error: unknown) {
      log(
        'warn',
        `读取扩展 "${extensionId}" 的授权记录失败，按未授权处理: ${describeError(error)}`,
      );
      return [];
    }
  };

  const resolved = await resolveExtensions({
    platform: options.platform,
    entries,
    listApprovals,
  }).catch((error: unknown) => {
    log('warn', `解析扩展状态失败，未装载任何扩展: ${describeError(error)}`);
    return undefined;
  });
  if (resolved === undefined) {
    return { loaded: [], skipped: [] };
  }

  const loaded: string[] = [];
  const skipped: SkippedExtension[] = [];

  for (const extension of resolved.extensions) {
    if (extension.status === 'builtin') {
      const factory = lookupBuiltinProviderFactory(options.builtinProviders, extension.id);
      if (factory === undefined) {
        log('warn', `宿主未提供内置扩展 "${extension.id}" 的实现，已跳过`);
        skipped.push({ id: extension.id, status: extension.status });
        continue;
      }
      let builtinProvider: ToolProvider | undefined;
      try {
        const built = factory();
        if (built.kind === 'unavailable') {
          log('warn', `内置扩展 "${extension.id}" 当前不可用，已跳过: ${built.reason}`);
          skipped.push({ id: extension.id, status: extension.status });
          continue;
        }
        builtinProvider = built.provider;
        options.registry.registerProvider(builtinProvider, { groups: extension.groups });
        loaded.push(extension.id);
        log('info', `已装载内置扩展 "${extension.id}"`);
      } catch (error: unknown) {
        log('warn', `内置扩展 "${extension.id}" 装载失败，已跳过: ${describeError(error)}`);
        if (builtinProvider !== undefined) {
          await builtinProvider.close().catch(() => undefined);
        }
        skipped.push({ id: extension.id, status: extension.status });
      }
      continue;
    }

    let provider: McpToolProvider | undefined;
    try {
      const manifest = extension.manifest;
      if (
        extension.status !== 'approved' ||
        extension.source.kind !== 'path' ||
        manifest === undefined
      ) {
        if (extension.status !== 'disabled') {
          const reasonText =
            extension.reason !== undefined && extension.reason.trim().length > 0
              ? `: ${extension.reason}`
              : '';
          log('warn', `扩展 "${extension.id}" 未装载（状态=${extension.status}）${reasonText}`);
        }
        skipped.push({ id: extension.id, status: extension.status });
        continue;
      }

      const preflight = await prepareExtensionLaunch({
        manifest,
        extensionDir: extension.source.resolvedDir,
        dataDir: options.dataDir,
        botDir: options.botDir,
        env: extension.env,
        hostSecretEnvNames,
        knownSecrets,
        platform: nodePlatform,
        createWorkDir: false,
        ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
        ...(options.nodeExecPath !== undefined ? { nodeExecPath: options.nodeExecPath } : {}),
      });
      if (!preflight.ok) {
        log('warn', `扩展 "${extension.id}" 启动参数无效，已跳过: ${preflight.reason}`);
        skipped.push({ id: extension.id, status: extension.status });
        continue;
      }

      const createdProvider = new McpToolProvider({
        manifest,
        extensionDir: extension.source.resolvedDir,
        dataDir: options.dataDir,
        botDir: options.botDir,
        env: extension.env,
        hostSecretEnvNames,
        knownSecrets,
        platform: nodePlatform,
        onLog: (entry) => {
          log(entry.level, `扩展 "${extension.id}" ${entry.event}: ${entry.message}`);
        },
        ...(options.clock !== undefined ? { clock: options.clock } : {}),
        ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
        ...(options.nodeExecPath !== undefined ? { nodeExecPath: options.nodeExecPath } : {}),
      });
      provider = createdProvider;

      try {
        options.registry.registerProvider(createdProvider, { groups: extension.groups });
        loaded.push(extension.id);
        log('info', `已装载扩展 "${extension.id}"`);
      } catch (error: unknown) {
        log('warn', `扩展 "${extension.id}" 注册失败，已跳过: ${describeError(error)}`);
        await createdProvider.close().catch(() => undefined);
        skipped.push({ id: extension.id, status: extension.status });
      }
    } catch (error: unknown) {
      log('warn', `扩展 "${extension.id}" 装载时发生意外错误，已跳过: ${describeError(error)}`);
      if (provider !== undefined) {
        await provider.close().catch(() => undefined);
      }
      skipped.push({ id: extension.id, status: extension.status });
    }
  }

  return { loaded, skipped };
}
