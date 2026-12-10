import path from 'node:path';
import readlinePromises from 'node:readline/promises';
import { APP_SLUG, loadConfig, type AppConfig } from '../config/index.js';
import {
  BUILTIN_EXTENSIONS,
  formatExtensionDetailLines,
  formatExtensionsTableLines,
  loadExtensionManifest,
  loadExtensionsYaml,
  lookupBuiltinExtension,
  prepareExtensionLaunch,
  resolveAdapterPlatform,
  resolveExtensions,
  sanitizeExtensionOutputText,
  type BuiltinExtensionsTable,
  type ExtensionManifest,
  type PrepareExtensionLaunchResult,
} from '../extensions/index.js';
import {
  DataDirLockError,
  SqliteStore,
  acquireDataDirLock,
  readExtensionApprovalsReadOnly,
  toExtensionApprovalsListFn,
} from '../store/index.js';
import { parseSemver } from './semver.js';

export type ExtCliAction = 'list' | 'show' | 'approve' | 'revoke';

export interface ExtInputStream extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
}

export interface ExtCommandOptions {
  readonly action: ExtCliAction;
  readonly id?: string;
  readonly yes?: boolean;
  readonly botDir?: string;
  readonly configPath?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly confirm?: (question: string) => Promise<boolean>;
  readonly isInteractive?: boolean;
  readonly input?: ExtInputStream;
  readonly promptWrite?: (chunk: string) => void;
  /** @internal Test-only hook for injecting built-in extension definitions. */
  readonly builtins?: BuiltinExtensionsTable;
  /** @internal Test-only Node.js version override (e.g. 'v24.15.0'). */
  readonly nodeVersion?: string;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

function formatSingleLineError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeExtensionOutputText(raw, 240) || '未知错误';
}

function collectHostSecretEnvNames(config: AppConfig): readonly string[] {
  return [
    ...config.llm.providers.flatMap((provider) =>
      typeof provider.apiKeyEnv === 'string' && provider.apiKeyEnv.length > 0
        ? [provider.apiKeyEnv]
        : [],
    ),
    ...(typeof config.qqbot.secretEnv === 'string' && config.qqbot.secretEnv.length > 0
      ? [config.qqbot.secretEnv]
      : []),
  ];
}

async function preflightExtensionLaunch(params: {
  readonly manifest: ExtensionManifest;
  readonly extensionDir: string;
  readonly dataDir: string;
  readonly botDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly hostSecretEnvNames: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly nodeVersion?: string;
}): Promise<PrepareExtensionLaunchResult> {
  return prepareExtensionLaunch({
    manifest: params.manifest,
    extensionDir: params.extensionDir,
    dataDir: params.dataDir,
    botDir: params.botDir,
    env: params.env,
    knownSecrets: [],
    createWorkDir: false,
    platform: params.platform,
    ...(params.hostSecretEnvNames.length > 0
      ? { hostSecretEnvNames: params.hostSecretEnvNames }
      : {}),
    ...(params.nodeVersion !== undefined ? { nodeVersion: params.nodeVersion } : {}),
  });
}

function resolveExtFsPathImpl(
  platform: NodeJS.Platform,
  ...samples: readonly (string | undefined)[]
): path.PlatformPath {
  if (process.platform === 'win32') {
    return path.win32;
  }
  if (
    platform === 'win32' &&
    samples.some((s) => s !== undefined && (/^[A-Za-z]:/.test(s) || s.includes('\\')))
  ) {
    return path.win32;
  }
  return path.posix;
}

async function defaultConfirmPrompt(
  question: string,
  input: NodeJS.ReadableStream,
  promptWrite: (chunk: string) => void,
): Promise<boolean> {
  promptWrite(question);
  const rl = readlinePromises.createInterface({
    input,
    terminal: false,
  });
  try {
    const answer = await rl.question('');
    const normalized = answer.trim().toLowerCase();
    return normalized === 'y' || normalized === 'yes';
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

function validateTargetExtensionId(rawId: string | undefined): string | null {
  if (
    rawId === undefined ||
    rawId.length === 0 ||
    rawId !== rawId.trim() ||
    UNSAFE_CONTROL_CHAR_PATTERN.test(rawId)
  ) {
    return null;
  }
  return rawId;
}

export async function runExtCommand(options: ExtCommandOptions): Promise<number> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });

  if (options.botDir !== undefined && options.configPath !== undefined) {
    errorOut('[ext] --bot 与 --config (-c) 不能同时指定');
    return 1;
  }

  if (options.configPath !== undefined) {
    errorOut(`[ext] ext 命令必须通过 --bot <目录> 指定独立 bot 目录，不支持 -c/--config`);
    return 1;
  }

  if (options.botDir === undefined || options.botDir.trim().length === 0) {
    errorOut(
      `[ext] 缺少必填参数 --bot <目录>（用法: ${APP_SLUG} ext <list | show <id> | approve <id> [--yes] | revoke <id>> --bot <目录>）`,
    );
    return 1;
  }

  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const osPlatform = options.platform ?? process.platform;
  const homeDir = options.homeDir;

  let loadedConfig;
  try {
    loadedConfig = loadConfig({
      botDir: options.botDir,
      cwd,
      env,
      platform: osPlatform,
      ...(homeDir !== undefined ? { homeDir } : {}),
    });
  } catch (error: unknown) {
    errorOut(`[ext] 加载 bot 配置失败: ${formatSingleLineError(error)}`);
    return 1;
  }

  const resolvedBotDir = loadedConfig.botDir ?? options.botDir;
  const pathImpl = resolveExtFsPathImpl(
    osPlatform,
    resolvedBotDir,
    loadedConfig.config.store.dataDir,
    cwd,
    homeDir,
  );
  const botPlatform = resolveAdapterPlatform(loadedConfig.config.adapter);
  const hostSecretEnvNames = collectHostSecretEnvNames(loadedConfig.config);
  const dataDir = loadedConfig.config.store.dataDir;
  const dbPath = pathImpl.join(dataDir, `${APP_SLUG}.db`);
  const extensionsPath =
    loadedConfig.extensionsPath ?? pathImpl.join(resolvedBotDir, 'extensions.yaml');

  if (options.action === 'list') {
    const yamlRes = await loadExtensionsYaml(extensionsPath, {
      botDir: resolvedBotDir,
      cwd,
      platform: osPlatform,
      ...(homeDir !== undefined ? { homeDir } : {}),
      allowMissing: true,
    });
    if (yamlRes.fatal !== undefined) {
      errorOut(`[ext] extensions.yaml 解析失败: ${sanitizeExtensionOutputText(yamlRes.fatal)}`);
      return 1;
    }

    const approvalsRes = await readExtensionApprovalsReadOnly(dbPath);
    if (!approvalsRes.ok) {
      errorOut(`[ext] 无法读取确认记录: ${sanitizeExtensionOutputText(approvalsRes.reason)}`);
      return 1;
    }

    const resolved = await resolveExtensions({
      platform: botPlatform,
      entries: yamlRes.entries,
      listApprovals: toExtensionApprovalsListFn(approvalsRes.approvals),
      readManifest: (dir, extId) =>
        loadExtensionManifest(dir, { expectedId: extId, platform: osPlatform }),
      ...(options.builtins !== undefined ? { builtins: options.builtins } : {}),
    });

    for (const line of formatExtensionsTableLines(resolved.extensions)) {
      info(line);
    }

    if (yamlRes.errors.length > 0) {
      info('配置条目错误:');
      for (const err of yamlRes.errors) {
        const idPart = err.id !== undefined ? ` (${sanitizeExtensionOutputText(err.id, 32)})` : '';
        info(`  - [${err.index}]${idPart}: ${sanitizeExtensionOutputText(err.message, 240)}`);
      }
    }

    return 0;
  }

  const targetId = validateTargetExtensionId(options.id);
  if (targetId === null) {
    errorOut(
      `[ext] ${options.action} 子命令需要有效的扩展 <id>（用法: ${APP_SLUG} ext ${options.action} <id> --bot <目录>）`,
    );
    return 1;
  }
  const safeTargetId = sanitizeExtensionOutputText(targetId, 32);

  if (options.action === 'show') {
    const yamlRes = await loadExtensionsYaml(extensionsPath, {
      botDir: resolvedBotDir,
      cwd,
      platform: osPlatform,
      ...(homeDir !== undefined ? { homeDir } : {}),
      allowMissing: true,
    });
    if (yamlRes.fatal !== undefined) {
      errorOut(`[ext] extensions.yaml 解析失败: ${sanitizeExtensionOutputText(yamlRes.fatal)}`);
      return 1;
    }

    const entry = yamlRes.entries.find((item) => item.id === targetId);
    if (entry === undefined) {
      const entryErr = yamlRes.errors.find((item) => item.id === targetId);
      if (entryErr !== undefined) {
        errorOut(
          `[ext] 扩展 "${safeTargetId}" 在 extensions.yaml 中配置无效: ${sanitizeExtensionOutputText(entryErr.message, 240)}`,
        );
      } else {
        errorOut(`[ext] extensions.yaml 中未找到扩展 "${safeTargetId}"`);
      }
      return 1;
    }

    const approvalsRes = await readExtensionApprovalsReadOnly(dbPath, {
      extensionId: entry.id,
    });
    if (!approvalsRes.ok) {
      errorOut(`[ext] 无法读取确认记录: ${sanitizeExtensionOutputText(approvalsRes.reason)}`);
      return 1;
    }

    const resolved = await resolveExtensions({
      platform: botPlatform,
      entries: [entry],
      listApprovals: toExtensionApprovalsListFn(approvalsRes.approvals),
      readManifest: (dir, extId) =>
        loadExtensionManifest(dir, { expectedId: extId, platform: osPlatform }),
      ...(options.builtins !== undefined ? { builtins: options.builtins } : {}),
    });

    const resolvedEntry = resolved.extensions[0]!;
    const showPreflight =
      entry.source.kind === 'path' && resolvedEntry.manifest !== undefined
        ? await preflightExtensionLaunch({
            manifest: resolvedEntry.manifest,
            extensionDir: entry.source.resolvedDir,
            dataDir,
            botDir: resolvedBotDir,
            env: entry.env,
            hostSecretEnvNames,
            platform: osPlatform,
            ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
          })
        : undefined;
    for (const line of formatExtensionDetailLines({
      entry,
      resolved: resolvedEntry,
      approvals: approvalsRes.approvals,
      ...(showPreflight !== undefined ? { launchPreflight: showPreflight } : {}),
    })) {
      info(line);
    }
    return 0;
  }

  if (options.action === 'approve') {
    const yamlRes = await loadExtensionsYaml(extensionsPath, {
      botDir: resolvedBotDir,
      cwd,
      platform: osPlatform,
      ...(homeDir !== undefined ? { homeDir } : {}),
      allowMissing: true,
    });
    if (yamlRes.fatal !== undefined) {
      errorOut(`[ext] extensions.yaml 解析失败: ${sanitizeExtensionOutputText(yamlRes.fatal)}`);
      return 1;
    }

    const entry = yamlRes.entries.find((item) => item.id === targetId);
    if (entry === undefined) {
      const entryErr = yamlRes.errors.find((item) => item.id === targetId);
      if (entryErr !== undefined) {
        errorOut(
          `[ext] 扩展 "${safeTargetId}" 在 extensions.yaml 中配置无效: ${sanitizeExtensionOutputText(entryErr.message, 240)}`,
        );
      } else {
        errorOut(`[ext] extensions.yaml 中未找到扩展 "${safeTargetId}"`);
      }
      return 1;
    }

    if (entry.source.kind === 'builtin') {
      const builtinsTable = options.builtins ?? BUILTIN_EXTENSIONS;
      const builtinDef = lookupBuiltinExtension(entry.id, builtinsTable);
      if (builtinDef !== undefined) {
        info(`内置扩展 "${safeTargetId}" 无需确认`);
        return 0;
      }
      const isEmptyTable =
        builtinsTable instanceof Map
          ? builtinsTable.size === 0
          : Object.keys(builtinsTable).length === 0;
      const emptyHint = isEmptyTable ? '（当前内置扩展表为空，内置工具将在 M4-4 阶段提供）' : '';
      errorOut(`[ext] 未知内置扩展 "${safeTargetId}"${emptyHint}`);
      return 1;
    }

    // Parse and validate manifest once so the displayed, confirmed, and recorded hash are identical.
    const manifestRes = await loadExtensionManifest(entry.source.resolvedDir, {
      expectedId: entry.id,
      platform: osPlatform,
    });
    if (!manifestRes.ok) {
      errorOut(
        `[ext] 扩展 "${safeTargetId}" 清单无效，无法确认: ${sanitizeExtensionOutputText(manifestRes.error, 240)}`,
      );
      return 1;
    }

    let lock;
    try {
      lock = await acquireDataDirLock(dataDir);
    } catch (error: unknown) {
      if (error instanceof DataDirLockError) {
        errorOut(`[ext] ${sanitizeExtensionOutputText(error.message, 400)}`);
        errorOut(
          '[ext] 提示：approve/revoke 需要先停止正在运行的 bot 进程；确认变更将在下次启动 bot 时生效',
        );
        return 1;
      }
      errorOut(`[ext] 获取数据目录锁失败: ${formatSingleLineError(error)}`);
      return 1;
    }

    try {
      const storeDbPath = pathImpl.join(lock.dataDir, `${APP_SLUG}.db`);
      const approvalsRes = await readExtensionApprovalsReadOnly(storeDbPath, {
        extensionId: entry.id,
      });
      if (!approvalsRes.ok) {
        errorOut(`[ext] 无法读取确认记录: ${sanitizeExtensionOutputText(approvalsRes.reason)}`);
        return 1;
      }

      const existingApprovals = approvalsRes.approvals;
      const resolved = await resolveExtensions({
        platform: botPlatform,
        entries: [entry],
        listApprovals: toExtensionApprovalsListFn(existingApprovals),
        readManifest: () => manifestRes,
        ...(options.builtins !== undefined ? { builtins: options.builtins } : {}),
      });
      const resolvedEntry = resolved.extensions[0]!;
      const approvePreflight = await preflightExtensionLaunch({
        manifest: manifestRes.manifest,
        extensionDir: entry.source.resolvedDir,
        dataDir,
        botDir: resolvedBotDir,
        env: entry.env,
        hostSecretEnvNames,
        platform: osPlatform,
        ...(options.nodeVersion !== undefined ? { nodeVersion: options.nodeVersion } : {}),
      });

      for (const line of formatExtensionDetailLines({
        entry,
        resolved: resolvedEntry,
        approvals: existingApprovals,
        launchPreflight: approvePreflight,
      })) {
        info(line);
      }

      if (!approvePreflight.ok) {
        info(
          `提示：扩展 "${safeTargetId}" 在本机启动会被拒绝（原因见上）；确认记录仍会写入，但启动 bot 时该扩展会被跳过。`,
        );
      }

      if (!entry.enabled) {
        info(
          `提示：扩展 "${safeTargetId}" 当前在配置中为禁用状态 (enabled: false)，本次仅预确认该清单版本。`,
        );
      }

      const rawNodeVersion = options.nodeVersion ?? process.version;
      const parsedNode = parseSemver(rawNodeVersion);
      if (
        manifestRes.manifest.permissions.network === 'none' &&
        parsedNode !== null &&
        parsedNode.major < 26
      ) {
        info(
          `警告：当前 Node.js 版本 (${sanitizeExtensionOutputText(rawNodeVersion, 32)}) 低于 v26，权限模型无法拦截网络访问，即使声明 network: "none" 也不能强制限网（详见 docs/extensions-design.md 第 2.1 节）。`,
        );
      }

      const alreadyApproved = existingApprovals.some(
        (rec) => rec.manifestHash === manifestRes.manifestHash,
      );
      if (alreadyApproved) {
        info(
          `扩展 "${safeTargetId}" 当前清单 (${manifestRes.manifestHash.slice(0, 12)}) 已确认过，无需重复`,
        );
        return 0;
      }

      if (existingApprovals.length > 0) {
        info(
          `注意：扩展 "${safeTargetId}" 的清单内容自上次确认后已变更；确认新哈希后将保留旧确认记录（如需清除旧记录可执行 ${APP_SLUG} ext revoke ${safeTargetId} --bot ...）。`,
        );
      }

      if (options.yes !== true) {
        const inputStream: ExtInputStream = options.input ?? process.stdin;
        const interactive = options.isInteractive ?? Boolean(inputStream.isTTY);
        if (!interactive) {
          errorOut(
            '[ext] 非交互模式下执行 approve 必须显式传入 --yes（请先核对上方清单与权限声明后再确认）',
          );
          return 1;
        }

        const question = `确认启用扩展 "${safeTargetId}" (哈希前 12 位: ${manifestRes.manifestHash.slice(0, 12)}) 吗？[y/N]: `;
        const accepted =
          options.confirm !== undefined
            ? await options.confirm(question)
            : await defaultConfirmPrompt(
                question,
                inputStream,
                options.promptWrite ?? ((chunk: string) => process.stdout.write(chunk)),
              );
        if (!accepted) {
          info('已取消确认，未写入任何记录');
          return 1;
        }
      }

      let store: SqliteStore | undefined;
      try {
        try {
          store = await SqliteStore.open({ path: storeDbPath });
        } catch (error: unknown) {
          errorOut(`[ext] 打开数据库失败: ${formatSingleLineError(error)}`);
          return 1;
        }
        try {
          const approvedAt = (options.now ?? (() => Date.now()))();
          await store.recordExtensionApproval({
            extensionId: entry.id,
            manifestHash: manifestRes.manifestHash,
            approvedAt,
          });
          info(
            `已确认扩展 "${safeTargetId}" (哈希前 12 位: ${manifestRes.manifestHash.slice(0, 12)}；变更将在下次启动 bot 时生效)`,
          );
          return 0;
        } catch (error: unknown) {
          errorOut(`[ext] 写入确认记录失败: ${formatSingleLineError(error)}`);
          return 1;
        }
      } finally {
        await store?.close().catch(() => undefined);
      }
    } finally {
      await lock.release().catch(() => undefined);
    }
  }

  // options.action === 'revoke'
  let lock;
  try {
    lock = await acquireDataDirLock(dataDir);
  } catch (error: unknown) {
    if (error instanceof DataDirLockError) {
      errorOut(`[ext] ${sanitizeExtensionOutputText(error.message, 400)}`);
      errorOut(
        '[ext] 提示：approve/revoke 需要先停止正在运行的 bot 进程；确认变更将在下次启动 bot 时生效',
      );
      return 1;
    }
    errorOut(`[ext] 获取数据目录锁失败: ${formatSingleLineError(error)}`);
    return 1;
  }

  try {
    const storeDbPath = pathImpl.join(lock.dataDir, `${APP_SLUG}.db`);
    let store: SqliteStore | undefined;
    try {
      try {
        store = await SqliteStore.open({ path: storeDbPath });
      } catch (error: unknown) {
        errorOut(`[ext] 打开数据库失败: ${formatSingleLineError(error)}`);
        return 1;
      }
      try {
        const removed = await store.revokeExtensionApprovals(targetId);
        if (removed === 0) {
          info(`没有该扩展的确认记录 (${safeTargetId})`);
        } else {
          info(
            `已撤销扩展 "${safeTargetId}" 的 ${removed} 条确认记录（变更将在下次启动 bot 时生效）`,
          );
        }
        return 0;
      } catch (error: unknown) {
        errorOut(`[ext] 撤销确认记录失败: ${formatSingleLineError(error)}`);
        return 1;
      }
    } finally {
      await store?.close().catch(() => undefined);
    }
  } finally {
    await lock.release().catch(() => undefined);
  }
}
