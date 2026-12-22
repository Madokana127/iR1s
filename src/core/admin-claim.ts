import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/parser.js';
import type { Platform } from './events.js';

export const ADMIN_CLAIM_FILE_NAME = 'admin-claim.json';
export const ADMIN_PRINCIPALS_FILE_NAME = 'admin-principals.json';
export const DEFAULT_ADMIN_CLAIM_TTL_SECONDS = 600;
export const MIN_ADMIN_CLAIM_TTL_SECONDS = 30;
export const MAX_ADMIN_CLAIM_TTL_SECONDS = 3600;
export const ADMIN_CLAIM_MAX_FAILED_ATTEMPTS = 5;
export const ADMIN_CLAIM_REDACTED_PLACEHOLDER = '[REDACTED]';

const VALID_PLATFORMS: readonly Platform[] = ['onebot11', 'qqbot', 'sim'];
const SHA256_VERSIONED_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface AdminClaimRecord {
  readonly version: 1;
  readonly tokenHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly failedAttempts: number;
}

export interface DynamicAdminPrincipal {
  readonly platform: Platform;
  readonly userId: string;
  readonly claimedAt: number;
}

export interface AdminClaimStatus {
  readonly exists: boolean;
  readonly active: boolean;
  readonly remainingSeconds: number | null;
}

export type AdminClaimFailureReason =
  | 'ephemeral_sim_user'
  | 'forbidden_principal'
  | 'no_active_token'
  | 'expired'
  | 'mismatch'
  | 'burned';

export type ClaimWithTokenResult =
  | { readonly ok: true; readonly alreadyAdmin: boolean }
  | { readonly ok: false; readonly reason: AdminClaimFailureReason };

export interface ClaimWithTokenParams {
  readonly platform: Platform;
  readonly userId: string;
  readonly token: string;
  readonly nowMs: number;
  readonly knownBotIds?: ReadonlySet<string>;
}

export interface CreateAdminClaimTokenResult {
  readonly token: string;
  readonly tokenHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly ttlSeconds: number;
}

export function adminClaimFilePath(dataDir: string): string {
  return path.join(dataDir, ADMIN_CLAIM_FILE_NAME);
}

export function adminPrincipalsFilePath(dataDir: string): string {
  return path.join(dataDir, ADMIN_PRINCIPALS_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidPlatform(value: unknown): value is Platform {
  return typeof value === 'string' && (VALID_PLATFORMS as readonly string[]).includes(value);
}

export function hashAdminClaimToken(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`;
}

function parseClaimRecord(raw: unknown): AdminClaimRecord | null {
  if (!isRecord(raw) || raw['version'] !== 1) {
    return null;
  }
  const tokenHash = raw['tokenHash'];
  if (typeof tokenHash !== 'string' || !SHA256_VERSIONED_HASH_PATTERN.test(tokenHash)) {
    return null;
  }
  const createdAt = raw['createdAt'];
  const expiresAt = raw['expiresAt'];
  const failedAttemptsRaw = raw['failedAttempts'] ?? 0;
  if (
    typeof createdAt !== 'number' ||
    !Number.isFinite(createdAt) ||
    typeof expiresAt !== 'number' ||
    !Number.isFinite(expiresAt) ||
    typeof failedAttemptsRaw !== 'number' ||
    !Number.isInteger(failedAttemptsRaw) ||
    failedAttemptsRaw < 0
  ) {
    return null;
  }
  return {
    version: 1,
    tokenHash,
    createdAt,
    expiresAt,
    failedAttempts: failedAttemptsRaw,
  };
}

function parseDynamicAdminPrincipal(raw: unknown): DynamicAdminPrincipal | null {
  if (!isRecord(raw) || !isValidPlatform(raw['platform'])) {
    return null;
  }
  const userId = raw['userId'];
  const claimedAt = raw['claimedAt'];
  if (
    typeof userId !== 'string' ||
    userId.trim().length === 0 ||
    typeof claimedAt !== 'number' ||
    !Number.isFinite(claimedAt)
  ) {
    return null;
  }
  return { platform: raw['platform'], userId, claimedAt };
}

type ClaimRecordReadState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'ok'; readonly record: AdminClaimRecord };

function readClaimRecordState(dataDir: string): ClaimRecordReadState {
  let rawText: string;
  try {
    rawText = readFileSync(adminClaimFilePath(dataDir), 'utf8');
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'invalid' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { kind: 'invalid' };
  }
  const record = parseClaimRecord(parsed);
  return record === null ? { kind: 'invalid' } : { kind: 'ok', record };
}

export function readDynamicAdminPrincipalsSync(dataDir: string): DynamicAdminPrincipal[] {
  let rawText: string;
  try {
    rawText = readFileSync(adminPrincipalsFilePath(dataDir), 'utf8');
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['users'])) {
    return [];
  }
  const seen = new Set<string>();
  const users: DynamicAdminPrincipal[] = [];
  for (const item of parsed['users']) {
    const principal = parseDynamicAdminPrincipal(item);
    if (principal === null) {
      continue;
    }
    const key = `${principal.platform}\0${principal.userId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    users.push(principal);
  }
  return users;
}

export function getAdminClaimStatus(dataDir: string, nowMs: number): AdminClaimStatus {
  const state = readClaimRecordState(dataDir);
  if (state.kind === 'missing') {
    return { exists: false, active: false, remainingSeconds: null };
  }
  if (state.kind === 'invalid') {
    return { exists: true, active: false, remainingSeconds: null };
  }
  if (nowMs > state.record.expiresAt) {
    return { exists: true, active: false, remainingSeconds: 0 };
  }
  return {
    exists: true,
    active: true,
    remainingSeconds: Math.max(0, Math.ceil((state.record.expiresAt - nowMs) / 1000)),
  };
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dir, `.admin-${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, filePath);
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function unlinkQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw error;
    }
  }
}

export async function createAdminClaimToken(
  dataDir: string,
  options: { readonly ttlSeconds?: number; readonly nowMs?: number } = {},
): Promise<CreateAdminClaimTokenResult> {
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_ADMIN_CLAIM_TTL_SECONDS;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < MIN_ADMIN_CLAIM_TTL_SECONDS ||
    ttlSeconds > MAX_ADMIN_CLAIM_TTL_SECONDS
  ) {
    throw new RangeError(
      `ttlSeconds must be an integer between ${MIN_ADMIN_CLAIM_TTL_SECONDS} and ${MAX_ADMIN_CLAIM_TTL_SECONDS}`,
    );
  }
  const nowMs = options.nowMs ?? Date.now();
  const token = `adm_${randomBytes(24).toString('base64url')}`;
  const tokenHash = hashAdminClaimToken(token);
  const record: AdminClaimRecord = {
    version: 1,
    tokenHash,
    createdAt: nowMs,
    expiresAt: nowMs + ttlSeconds * 1000,
    failedAttempts: 0,
  };
  await writeJsonAtomic(adminClaimFilePath(dataDir), record);
  return {
    token,
    tokenHash,
    createdAt: nowMs,
    expiresAt: record.expiresAt,
    ttlSeconds,
  };
}

export async function writeDynamicAdminPrincipals(
  dataDir: string,
  users: readonly DynamicAdminPrincipal[],
): Promise<void> {
  const deduped: DynamicAdminPrincipal[] = [];
  const seen = new Set<string>();
  for (const user of users) {
    const key = `${user.platform}\0${user.userId}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push({
      platform: user.platform,
      userId: user.userId,
      claimedAt: user.claimedAt,
    });
  }
  await writeJsonAtomic(adminPrincipalsFilePath(dataDir), {
    version: 1,
    users: deduped,
  });
}

function fileSignatureSync(filePath: string): string {
  try {
    const stats = statSync(filePath);
    return `${stats.mtimeMs}:${stats.size}:${stats.ino}`;
  } catch {
    return 'missing';
  }
}

export interface DynamicAdminStoreOptions {
  readonly dataDir: string;
}

/**
 * Lightweight hot-aware view of `admin-principals.json`. Authorization checks only stat the
 * file and reuse the cached key set until the file signature changes.
 */
export class DynamicAdminStore {
  public readonly principalsPath: string;
  private signature: string | null = null;
  private cachedUsers: DynamicAdminPrincipal[] = [];
  private cachedKeys = new Set<string>();

  constructor(options: DynamicAdminStoreOptions) {
    this.principalsPath = adminPrincipalsFilePath(options.dataDir);
  }

  refreshNow(): void {
    this.refresh(true);
  }

  private refresh(force: boolean): void {
    const signature = fileSignatureSync(this.principalsPath);
    if (!force && signature === this.signature) {
      return;
    }
    this.signature = signature;
    if (signature === 'missing') {
      this.cachedUsers = [];
      this.cachedKeys = new Set<string>();
      return;
    }
    let rawText: string;
    try {
      rawText = readFileSync(this.principalsPath, 'utf8');
    } catch {
      this.cachedUsers = [];
      this.cachedKeys = new Set<string>();
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.cachedUsers = [];
      this.cachedKeys = new Set<string>();
      return;
    }
    if (!isRecord(parsed) || parsed['version'] !== 1 || !Array.isArray(parsed['users'])) {
      this.cachedUsers = [];
      this.cachedKeys = new Set<string>();
      return;
    }
    const users: DynamicAdminPrincipal[] = [];
    const keys = new Set<string>();
    for (const item of parsed['users']) {
      const principal = parseDynamicAdminPrincipal(item);
      if (principal === null) {
        continue;
      }
      const key = `${principal.platform}\0${principal.userId}`;
      if (keys.has(key)) {
        continue;
      }
      keys.add(key);
      users.push(principal);
    }
    this.cachedUsers = users;
    this.cachedKeys = keys;
  }

  isAuthorized(platform: Platform, userId: string): boolean {
    if (platform === 'sim' && userId.startsWith(SIM_NICK_USER_ID_PREFIX)) {
      return false;
    }
    this.refresh(false);
    return this.cachedKeys.has(`${platform}\0${userId}`);
  }

  getCachedUsers(): readonly DynamicAdminPrincipal[] {
    this.refresh(false);
    return this.cachedUsers;
  }
}

export interface AdminClaimManagerOptions {
  readonly dataDir: string;
}

export class AdminClaimManager {
  public readonly dataDir: string;
  public readonly claimPath: string;
  public readonly principalsPath: string;
  public readonly principals: DynamicAdminStore;
  private claimQueue: Promise<unknown> = Promise.resolve();

  constructor(options: AdminClaimManagerOptions) {
    this.dataDir = options.dataDir;
    this.claimPath = adminClaimFilePath(options.dataDir);
    this.principalsPath = adminPrincipalsFilePath(options.dataDir);
    this.principals = new DynamicAdminStore({ dataDir: options.dataDir });
  }

  isAuthorized(platform: Platform, userId: string): boolean {
    return this.principals.isAuthorized(platform, userId);
  }

  hasPendingClaimToken(): boolean {
    return existsSync(this.claimPath);
  }

  claimWithToken(params: ClaimWithTokenParams): Promise<ClaimWithTokenResult> {
    const task = this.claimQueue.then(() => this.performClaim(params));
    this.claimQueue = task.catch(() => undefined);
    return task;
  }

  private async performClaim(params: ClaimWithTokenParams): Promise<ClaimWithTokenResult> {
    const { platform, userId, nowMs } = params;
    if (platform === 'sim' && userId.startsWith(SIM_NICK_USER_ID_PREFIX)) {
      return { ok: false, reason: 'ephemeral_sim_user' };
    }
    if (userId.trim().length === 0 || params.knownBotIds?.has(userId) === true) {
      return { ok: false, reason: 'forbidden_principal' };
    }

    const state = readClaimRecordState(this.dataDir);
    if (state.kind === 'missing') {
      return { ok: false, reason: 'no_active_token' };
    }
    if (state.kind === 'invalid') {
      await unlinkQuietly(this.claimPath);
      return { ok: false, reason: 'no_active_token' };
    }
    const record = state.record;
    if (nowMs > record.expiresAt) {
      await unlinkQuietly(this.claimPath);
      return { ok: false, reason: 'expired' };
    }

    const candidateHex = createHash('sha256').update(params.token.trim(), 'utf8').digest('hex');
    const expectedHex = record.tokenHash.slice('sha256:'.length);
    const candidateBuffer = Buffer.from(candidateHex, 'hex');
    const expectedBuffer = Buffer.from(expectedHex, 'hex');
    const matches =
      candidateBuffer.length === expectedBuffer.length &&
      timingSafeEqual(candidateBuffer, expectedBuffer);

    if (!matches) {
      const nextFailed = record.failedAttempts + 1;
      if (nextFailed >= ADMIN_CLAIM_MAX_FAILED_ATTEMPTS) {
        await unlinkQuietly(this.claimPath);
        return { ok: false, reason: 'burned' };
      }
      await writeJsonAtomic(this.claimPath, {
        ...record,
        failedAttempts: nextFailed,
      });
      return { ok: false, reason: 'mismatch' };
    }

    // Strict single use: destroy the claim file before persisting the principal.
    await unlinkQuietly(this.claimPath);

    const users = readDynamicAdminPrincipalsSync(this.dataDir);
    const existingIndex = users.findIndex(
      (entry) => entry.platform === platform && entry.userId === userId,
    );
    const alreadyAdmin = existingIndex >= 0;
    if (!alreadyAdmin) {
      users.push({ platform, userId, claimedAt: nowMs });
    }
    await writeDynamicAdminPrincipals(this.dataDir, users);
    this.principals.refreshNow();
    return { ok: true, alreadyAdmin };
  }
}

export async function readAdminClaimRawText(dataDir: string): Promise<string | null> {
  try {
    return await readFile(adminClaimFilePath(dataDir), 'utf8');
  } catch {
    return null;
  }
}
