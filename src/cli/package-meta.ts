import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface PackageMetadata {
  name: string;
  version: string;
  nodeEngineRange: string;
}

function stripUtf8Bom(content: string): string {
  return content.replace(/^\uFEFF/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getDefaultPackageJsonPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', '..', 'package.json');
}

export function readPackageMetadata(
  packageJsonPath: string = getDefaultPackageJsonPath(),
): PackageMetadata {
  const raw = stripUtf8Bom(readFileSync(packageJsonPath, 'utf8'));
  const parsed: unknown = JSON.parse(raw);

  if (!isRecord(parsed)) {
    throw new Error(`Invalid package.json object at ${packageJsonPath}`);
  }

  const name = parsed['name'];
  const version = parsed['version'];
  const engines = parsed['engines'];
  const nodeEngineRange = isRecord(engines) ? engines['node'] : undefined;

  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error(`Missing valid "name" in ${packageJsonPath}`);
  }
  if (typeof version !== 'string' || version.trim().length === 0) {
    throw new Error(`Missing valid "version" in ${packageJsonPath}`);
  }
  if (typeof nodeEngineRange !== 'string' || nodeEngineRange.trim().length === 0) {
    throw new Error(`Missing valid "engines.node" in ${packageJsonPath}`);
  }

  return {
    name: name.trim(),
    version: version.trim(),
    nodeEngineRange: nodeEngineRange.trim(),
  };
}

export function readPackageVersion(packageJsonPath?: string): string {
  return readPackageMetadata(packageJsonPath).version;
}
