import type { Platform } from '../core/events.js';
import type { ExtensionApprovalRecord, Store } from '../store/types.js';
import {
  BUILTIN_EXTENSIONS,
  lookupBuiltinExtension,
  type BuiltinExtensionDefinition,
  type BuiltinExtensionsTable,
} from './builtin.js';
import {
  normalizeExtensionGroups,
  type ExtensionConfigEntry,
  type ExtensionSource,
} from './config.js';
import {
  loadExtensionManifest,
  summarizeExtensionManifest,
  type ExtensionManifest,
  type ExtensionManifestSummary,
  type LoadExtensionManifestResult,
} from './manifest.js';

export type ExtensionStatus =
  | 'builtin'
  | 'approved'
  | 'unapproved'
  | 'hash_changed'
  | 'manifest_error'
  | 'unknown_builtin'
  | 'disabled';

export type ExtensionApprovalState = 'approved' | 'unapproved' | 'hash_changed';

export interface ResolvedExtension {
  readonly id: string;
  readonly source: ExtensionSource;
  readonly enabled: boolean;
  readonly groups: 'all' | readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly status: ExtensionStatus;
  readonly active: boolean;
  readonly reason?: string;
  readonly builtin?: BuiltinExtensionDefinition;
  readonly manifest?: ExtensionManifest;
  readonly manifestSummary?: ExtensionManifestSummary;
  readonly manifestHash?: string;
  readonly approvalState?: ExtensionApprovalState;
  readonly approvedAt?: number;
}

export interface ResolveExtensionsOptions {
  readonly platform: Platform;
  readonly entries: readonly ExtensionConfigEntry[];
  readonly store?: Pick<Store, 'listExtensionApprovals'>;
  readonly listApprovals?: (extensionId: string) => Promise<readonly ExtensionApprovalRecord[]>;
  readonly readManifest?: (
    extensionDir: string,
    expectedId: string,
  ) => Promise<LoadExtensionManifestResult> | LoadExtensionManifestResult;
  readonly builtins?: BuiltinExtensionsTable;
}

export interface ResolveExtensionsResult {
  readonly extensions: readonly ResolvedExtension[];
  readonly active: readonly ResolvedExtension[];
}

export async function resolveExtensions(
  options: ResolveExtensionsOptions,
): Promise<ResolveExtensionsResult> {
  const builtins = options.builtins ?? BUILTIN_EXTENSIONS;
  const readManifest =
    options.readManifest ??
    ((dir: string, expectedId: string) => loadExtensionManifest(dir, { expectedId }));

  const approvalsReader =
    options.listApprovals ??
    (options.store?.listExtensionApprovals !== undefined
      ? (id: string) => options.store!.listExtensionApprovals!(id)
      : undefined);

  const extensions: ResolvedExtension[] = [];

  for (const entry of options.entries) {
    let normalizedGroups: 'all' | readonly string[];
    try {
      normalizedGroups = normalizeExtensionGroups(options.platform, entry.groups);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      extensions.push({
        id: entry.id,
        source: entry.source,
        enabled: entry.enabled,
        groups: [],
        env: entry.env,
        status: 'manifest_error',
        active: false,
        reason: `群配置无效: ${detail}`,
      });
      continue;
    }

    if (entry.source.kind === 'builtin') {
      const builtinDef = lookupBuiltinExtension(entry.id, builtins);
      if (!entry.enabled) {
        extensions.push({
          id: entry.id,
          source: entry.source,
          enabled: false,
          groups: normalizedGroups,
          env: entry.env,
          status: 'disabled',
          active: false,
          reason:
            builtinDef === undefined
              ? `扩展已在配置中禁用（且内置扩展 "${entry.id}" 未注册）`
              : '扩展已在配置中禁用',
          ...(builtinDef !== undefined ? { builtin: builtinDef } : {}),
        });
        continue;
      }

      if (builtinDef === undefined) {
        extensions.push({
          id: entry.id,
          source: entry.source,
          enabled: true,
          groups: normalizedGroups,
          env: entry.env,
          status: 'unknown_builtin',
          active: false,
          reason: `未知的内置扩展 "${entry.id}"`,
        });
        continue;
      }

      extensions.push({
        id: entry.id,
        source: entry.source,
        enabled: true,
        groups: normalizedGroups,
        env: entry.env,
        status: 'builtin',
        active: true,
        builtin: builtinDef,
      });
      continue;
    }

    const manifestResult = await readManifest(entry.source.resolvedDir, entry.id);
    if (!manifestResult.ok) {
      if (!entry.enabled) {
        extensions.push({
          id: entry.id,
          source: entry.source,
          enabled: false,
          groups: normalizedGroups,
          env: entry.env,
          status: 'disabled',
          active: false,
          reason: `扩展已在配置中禁用（清单错误：${manifestResult.error}）`,
        });
        continue;
      }

      extensions.push({
        id: entry.id,
        source: entry.source,
        enabled: true,
        groups: normalizedGroups,
        env: entry.env,
        status: 'manifest_error',
        active: false,
        reason: manifestResult.error,
      });
      continue;
    }

    if (approvalsReader === undefined) {
      throw new Error('缺少扩展授权查询实现（请提供 store 或 listApprovals）');
    }

    const approvals = await approvalsReader(entry.id);
    const matchingApproval = approvals.find(
      (rec) => rec.manifestHash === manifestResult.manifestHash,
    );
    const approvalState: ExtensionApprovalState =
      matchingApproval !== undefined
        ? 'approved'
        : approvals.length > 0
          ? 'hash_changed'
          : 'unapproved';
    const manifestSummary = summarizeExtensionManifest(manifestResult.manifest);

    if (!entry.enabled) {
      extensions.push({
        id: entry.id,
        source: entry.source,
        enabled: false,
        groups: normalizedGroups,
        env: entry.env,
        status: 'disabled',
        active: false,
        reason: '扩展已在配置中禁用',
        manifest: manifestResult.manifest,
        manifestSummary,
        manifestHash: manifestResult.manifestHash,
        approvalState,
        ...(matchingApproval !== undefined ? { approvedAt: matchingApproval.approvedAt } : {}),
      });
      continue;
    }

    if (approvalState === 'approved') {
      extensions.push({
        id: entry.id,
        source: entry.source,
        enabled: true,
        groups: normalizedGroups,
        env: entry.env,
        status: 'approved',
        active: true,
        manifest: manifestResult.manifest,
        manifestSummary,
        manifestHash: manifestResult.manifestHash,
        approvalState,
        ...(matchingApproval !== undefined ? { approvedAt: matchingApproval.approvedAt } : {}),
      });
      continue;
    }

    if (approvalState === 'hash_changed') {
      extensions.push({
        id: entry.id,
        source: entry.source,
        enabled: true,
        groups: normalizedGroups,
        env: entry.env,
        status: 'hash_changed',
        active: false,
        reason: '扩展清单已变更（当前哈希未获授权，需重新执行 approve）',
        manifest: manifestResult.manifest,
        manifestSummary,
        manifestHash: manifestResult.manifestHash,
        approvalState,
      });
      continue;
    }

    extensions.push({
      id: entry.id,
      source: entry.source,
      enabled: true,
      groups: normalizedGroups,
      env: entry.env,
      status: 'unapproved',
      active: false,
      reason: '扩展尚未获得用户授权确认（请先执行 approve）',
      manifest: manifestResult.manifest,
      manifestSummary,
      manifestHash: manifestResult.manifestHash,
      approvalState,
    });
  }

  const active = extensions.filter((ext) => ext.active);
  return { extensions, active };
}
