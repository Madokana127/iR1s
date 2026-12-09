import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { expandHomePath } from './paths.js';

export const DEFAULT_MAX_SECRET_BYTES = 512;
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class SecretResolveError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SecretResolveError';
  }
}

export interface ResolveSecretOptions {
  readonly envVar?: string;
  readonly filePath?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly maxBytes?: number;
  readonly label?: string;
  readonly warn?: (line: string) => void;
}

export interface ResolvedSecret {
  readonly value: string;
  readonly source: 'env' | 'file';
  readonly originLabel: string;
  readonly resolvedPath?: string;
  readonly warnings: readonly string[];
}

export async function resolveOptionalSecret(
  options: ResolveSecretOptions = {},
): Promise<ResolvedSecret | undefined> {
  const hasEnv = options.envVar !== undefined;
  const hasFile = options.filePath !== undefined;

  if (!hasEnv && !hasFile) {
    return undefined;
  }

  const label = options.label ?? '密钥/令牌';
  if (hasEnv && hasFile) {
    throw new SecretResolveError(`${label}来源冲突：环境变量与文件不能同时指定`);
  }

  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_SECRET_BYTES);
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;

  if (hasEnv) {
    const rawName = options.envVar ?? '';
    const envName = rawName.trim();
    if (!ENV_VAR_NAME_PATTERN.test(envName)) {
      throw new SecretResolveError(`无效的环境变量名: "${rawName}"`);
    }
    const envValue = env[envName];
    if (envValue === undefined || envValue.trim().length === 0) {
      throw new SecretResolveError(`环境变量 ${envName} 未设置或为空，无法读取${label}`);
    }
    if (/[\r\n]/.test(envValue)) {
      throw new SecretResolveError(`环境变量 ${envName} 中的${label}不能包含换行符`);
    }
    if (Buffer.byteLength(envValue, 'utf8') > maxBytes) {
      throw new SecretResolveError(
        `环境变量 ${envName} 中的${label}超过最大长度限制 (${maxBytes} 字节)`,
      );
    }
    return {
      value: envValue,
      source: 'env',
      originLabel: `env:${envName}`,
      warnings: [],
    };
  }

  const rawFile = options.filePath ?? '';
  const trimmedFile = rawFile.trim();
  if (trimmedFile.length === 0) {
    throw new SecretResolveError(`无效的${label}文件路径：路径不能为空`);
  }

  const expanded = expandHomePath(trimmedFile, platform, options.homeDir);
  const resolvedPath = path.resolve(cwd, expanded);

  let st;
  try {
    st = await stat(resolvedPath);
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new SecretResolveError(`无法读取${label}文件 (${resolvedPath}): ${msg}`, {
      cause: error,
    });
  }

  if (!st.isFile()) {
    throw new SecretResolveError(`${label}路径不是普通文件: ${resolvedPath}`);
  }

  // Reject clearly oversized files before reading contents into memory.
  if (st.size > maxBytes * 4) {
    throw new SecretResolveError(`${label}文件过大（超过 ${maxBytes} 字节上限）: ${resolvedPath}`);
  }

  const warnings: string[] = [];
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    const modeOctal = (st.mode & 0o777).toString(8).padStart(3, '0');
    const quotedPath = `"${resolvedPath.replace(/"/g, '\\"')}"`;
    const warning = `警告: ${label}文件 (${resolvedPath}) 权限为 ${modeOctal}，对同组或其他用户可读，建议执行 chmod 600 ${quotedPath}`;
    warnings.push(warning);
    options.warn?.(warning);
  }

  let rawContent: string;
  try {
    rawContent = await readFile(resolvedPath, 'utf8');
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new SecretResolveError(`读取${label}文件失败 (${resolvedPath}): ${msg}`, {
      cause: error,
    });
  }

  const normalized = rawContent.replace(/^\uFEFF/, '').trim();
  if (normalized.length === 0) {
    throw new SecretResolveError(`${label}文件为空: ${resolvedPath}`);
  }
  if (/[\r\n]/.test(normalized)) {
    throw new SecretResolveError(
      `${label}文件包含多行或内部换行符（仅允许单行密钥）: ${resolvedPath}`,
    );
  }

  if (Buffer.byteLength(normalized, 'utf8') > maxBytes) {
    throw new SecretResolveError(`${label}超过合理长度上限 (${maxBytes} 字节): ${resolvedPath}`);
  }

  return {
    value: normalized,
    source: 'file',
    originLabel: `file:${resolvedPath}`,
    resolvedPath,
    warnings,
  };
}

export async function resolveSecret(options: ResolveSecretOptions): Promise<ResolvedSecret> {
  const resolved = await resolveOptionalSecret(options);
  if (resolved === undefined) {
    const label = options.label ?? '密钥/令牌';
    throw new SecretResolveError(`未指定${label}来源（需提供环境变量或文件路径）`);
  }
  return resolved;
}
