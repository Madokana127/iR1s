export const APP_NAME = 'iR1s';

export const APP_SLUG = 'ir1s';

export const ENV_PREFIX = `${APP_SLUG.toUpperCase()}_`;

export function envVarName(suffix: string): string {
  return `${ENV_PREFIX}${suffix}`;
}

export function normalizeEnvProviderKey(name: string): string {
  return name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}
