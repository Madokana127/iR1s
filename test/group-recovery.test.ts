import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../src/config/constants.js';
import type { Platform } from '../src/core/events.js';
import { DataDirLockError, acquireDataDirLock } from '../src/store/data-dir-lock.js';
import {
  GROUP_RECOVERY_SUPPORTED_USER_VERSION,
  GroupRecoveryError,
  formatGroupSelector,
  inspectGroupStates,
  isValidQqbotGroupSelector,
  previewGroupRecovery,
  recoverRemovedQqbotGroup,
} from '../src/store/group-recovery.js';
import { DEFAULT_MIGRATIONS, runMigrations } from '../src/store/migrations.js';
import { SqliteStore } from '../src/store/sqlite-store.js';
import type {
  GroupStateActivityOverride,
  GroupStateSendabilityStatus,
} from '../src/store/types.js';

const BASE_TIME = 1_765_000_000_000;
const RAW_QQ_REMOVED = '9F8E7D6C5B4A32109F8E7D6C5B4A3210';
const RAW_QQ_REMOVED_OTHER = '11223344556677889900AABBCCDDEEFF';
const RAW_QQ_MUTED = 'AAAABBBBCCCCDDDDEEEEFFFF00001111';
const RAW_QQ_SENDABLE = '00112233445566778899AABBCCDDEEFF';
const RAW_SIM_REMOVED = 'sim-group-removed-secret';
const RAW_ONEBOT_REMOVED = 'onebot-group-removed-secret';

function createTempDir(): { readonly dir: string; readonly cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-group-recovery-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function createLinkedDbAlias(params: {
  readonly tempDir: string;
  readonly realDataDir: string;
  readonly dbPath: string;
  readonly aliasName: string;
}): { readonly aliasDbPath: string; readonly separateLockDir: string | null } | null {
  if (process.platform === 'win32') {
    const junctionDir = path.join(params.tempDir, `${params.aliasName}-junction`);
    try {
      symlinkSync(params.realDataDir, junctionDir, 'junction');
    } catch (error: unknown) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? (error as { readonly code?: unknown }).code
          : undefined;
      if (code === 'EPERM' || code === 'EACCES') {
        return null;
      }
      throw error;
    }
    return {
      aliasDbPath: path.join(junctionDir, path.basename(params.dbPath)),
      separateLockDir: null,
    };
  }
  const linkDir = path.join(params.tempDir, `${params.aliasName}-dir`);
  mkdirSync(linkDir, { recursive: true });
  const aliasDbPath = path.join(linkDir, `${params.aliasName}.db`);
  symlinkSync(params.dbPath, aliasDbPath);
  return { aliasDbPath, separateLockDir: linkDir };
}

function createMigratedDb(dir: string, filename = `${APP_SLUG}.db`, wal = false): string {
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, filename);
  const db = new DatabaseSync(dbPath);
  try {
    if (wal) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    runMigrations(db, DEFAULT_MIGRATIONS);
  } finally {
    db.close();
  }
  return dbPath;
}

interface SeedGroupState {
  readonly platform: Platform;
  readonly groupId: string;
  readonly adminMuted?: boolean;
  readonly sendabilityStatus: GroupStateSendabilityStatus;
  readonly lastSendabilityTimestamp: number | null;
  readonly activityOverride?: GroupStateActivityOverride | null;
  readonly updatedAt: number;
}

function insertGroupState(db: DatabaseSync, row: SeedGroupState): void {
  db.prepare(
    `INSERT INTO group_states (
      platform, group_id, admin_muted, sendability_status,
      last_sendability_timestamp, activity_override, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.platform,
    row.groupId,
    row.adminMuted === true ? 1 : 0,
    row.sendabilityStatus,
    row.lastSendabilityTimestamp,
    row.activityOverride ?? null,
    row.updatedAt,
  );
}

function insertMessage(
  db: DatabaseSync,
  params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly messageId: string;
    readonly timestamp: number;
    readonly text?: string;
  },
): void {
  db.prepare(
    `INSERT INTO messages (
      platform, group_id, message_id, sender_id, sender_name,
      timestamp, segments_json, text_plain, is_self
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
  ).run(
    params.platform,
    params.groupId,
    params.messageId,
    'sender-secret-openid-9999',
    'secret-nick',
    params.timestamp,
    '[]',
    params.text ?? 'secret chat text',
  );
}

function seedAllAuxiliaryTables(db: DatabaseSync): void {
  insertMessage(db, {
    platform: 'qqbot',
    groupId: RAW_QQ_REMOVED,
    messageId: 'msg-1',
    timestamp: BASE_TIME - 30_000,
    text: 'private message alpha',
  });
  insertMessage(db, {
    platform: 'qqbot',
    groupId: RAW_QQ_REMOVED,
    messageId: 'msg-2',
    timestamp: BASE_TIME - 10_000,
    text: 'private message beta',
  });
  insertMessage(db, {
    platform: 'qqbot',
    groupId: RAW_QQ_MUTED,
    messageId: 'msg-3',
    timestamp: BASE_TIME - 20_000,
    text: 'private muted group text',
  });
  db.prepare(
    'INSERT INTO media (hash, mime, size, local_path, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('media-hash-1', 'image/png', 123, '/tmp/fake-media.png', BASE_TIME - 1000);
  db.prepare(
    'INSERT INTO message_media (platform, group_id, message_id, segment_index, hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('qqbot', RAW_QQ_REMOVED, 'msg-1', 0, 'media-hash-1', BASE_TIME - 1000);
  db.prepare(
    'INSERT INTO budget_usage (day_key, scope_key, used_tokens, reserved_tokens, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('2026-12-15', `group:qqbot:${RAW_QQ_REMOVED}`, 420, 0, BASE_TIME - 5000);
  db.prepare(
    'INSERT INTO budget_reservations (reservation_id, day_key, group_key, reserved_tokens, created_at, instance_id) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('res-1', '2026-12-15', `qqbot:${RAW_QQ_REMOVED}`, 50, BASE_TIME - 4000, 'inst-1');
  db.prepare(
    'INSERT INTO daily_send_counts (day_key, sent_count, updated_at) VALUES (?, ?, ?)',
  ).run('2026-12-15', 7, BASE_TIME - 2000);
  db.prepare(
    `INSERT INTO stickers (
      hash, mime, ext, size, local_path, first_seen_platform, first_seen_group_id, collected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('stk-hash-1', 'image/png', 'png', 99, '/tmp/stk.png', 'qqbot', RAW_QQ_REMOVED, BASE_TIME);
  db.prepare(
    'INSERT INTO sticker_groups (hash, platform, group_id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?)',
  ).run('stk-hash-1', 'qqbot', RAW_QQ_REMOVED, BASE_TIME - 1000, BASE_TIME);
  db.prepare('INSERT INTO sticker_tombstones (hash, removed_at, reason) VALUES (?, ?, ?)').run(
    'stk-dead-1',
    BASE_TIME - 900,
    'manual',
  );
  db.prepare(
    'INSERT INTO extension_approvals (extension_id, manifest_hash, approved_at) VALUES (?, ?, ?)',
  ).run('ext-a', 'abc123', BASE_TIME - 800);
  db.prepare(
    'INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('qqbot', RAW_QQ_REMOVED, 'kept summary', 2, BASE_TIME - 700);
  db.prepare(
    'INSERT INTO member_notes (platform, group_id, user_id, note, updated_at, pruned_last_activity_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('qqbot', RAW_QQ_REMOVED, 'u-1', 'kept note', BASE_TIME - 600, BASE_TIME - 5000);
  db.prepare(
    'INSERT INTO memory_optout (platform, group_id, user_id, created_at) VALUES (?, ?, ?, ?)',
  ).run('qqbot', RAW_QQ_REMOVED, 'u-2', BASE_TIME - 500);
  db.prepare('INSERT INTO memory_usage (hour_start, tokens) VALUES (?, ?)').run(
    BASE_TIME - 3_600_000,
    333,
  );
}

function readTableSnapshot(dbPath: string): Record<string, unknown[]> {
  const db = new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
  try {
    return {
      group_states: db.prepare('SELECT * FROM group_states ORDER BY platform, group_id').all(),
      messages: db.prepare('SELECT * FROM messages ORDER BY id').all(),
      messages_fts: db.prepare('SELECT rowid, text_plain FROM messages_fts ORDER BY rowid').all(),
      media: db.prepare('SELECT * FROM media ORDER BY hash').all(),
      message_media: db
        .prepare(
          'SELECT * FROM message_media ORDER BY platform, group_id, message_id, segment_index',
        )
        .all(),
      budget_usage: db.prepare('SELECT * FROM budget_usage ORDER BY day_key, scope_key').all(),
      budget_reservations: db
        .prepare('SELECT * FROM budget_reservations ORDER BY reservation_id')
        .all(),
      daily_send_counts: db.prepare('SELECT * FROM daily_send_counts ORDER BY day_key').all(),
      stickers: db.prepare('SELECT * FROM stickers ORDER BY hash').all(),
      sticker_groups: db
        .prepare('SELECT * FROM sticker_groups ORDER BY hash, platform, group_id')
        .all(),
      sticker_tombstones: db.prepare('SELECT * FROM sticker_tombstones ORDER BY hash').all(),
      extension_approvals: db
        .prepare('SELECT * FROM extension_approvals ORDER BY extension_id, manifest_hash')
        .all(),
      group_summaries: db
        .prepare('SELECT * FROM group_summaries ORDER BY platform, group_id')
        .all(),
      member_notes: db
        .prepare('SELECT * FROM member_notes ORDER BY platform, group_id, user_id')
        .all(),
      memory_optout: db
        .prepare('SELECT * FROM memory_optout ORDER BY platform, group_id, user_id')
        .all(),
      memory_usage: db.prepare('SELECT * FROM memory_usage ORDER BY hour_start').all(),
    };
  } finally {
    db.close();
  }
}

function expectRecoveryError(fn: () => unknown, reason: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GroupRecoveryError);
  expect((caught as GroupRecoveryError).reason).toBe(reason);
}

async function expectRecoveryReject(promise: Promise<unknown>, reason: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error: unknown) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(GroupRecoveryError);
  expect((caught as GroupRecoveryError).reason).toBe(reason);
}

describe('group selector formatting and validation', () => {
  it('produces stable, redacted, domain-separated selectors and strictly validates format', () => {
    const selA = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
    const selARepeat = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
    const selB = formatGroupSelector('qqbot', RAW_QQ_MUTED);
    const selSim = formatGroupSelector('sim', RAW_QQ_REMOVED);

    expect(selA).toBe(selARepeat);
    expect(selA).not.toBe(selB);
    expect(selA).not.toBe(selSim);
    expect(selA).toMatch(/^qqbot:[0-9a-f]{16}$/);
    expect(selSim).toMatch(/^sim:[0-9a-f]{16}$/);
    expect(selA.toLowerCase()).not.toContain(RAW_QQ_REMOVED.slice(0, 8).toLowerCase());
    expect(isValidQqbotGroupSelector(selA)).toBe(true);

    expect(isValidQqbotGroupSelector(selSim)).toBe(false);
    expect(isValidQqbotGroupSelector(selA.slice(0, 14))).toBe(false);
    expect(isValidQqbotGroupSelector(`${selA}0`)).toBe(false);
    expect(isValidQqbotGroupSelector(selA.toUpperCase())).toBe(false);
    expect(isValidQqbotGroupSelector(` ${selA}`)).toBe(false);
    expect(isValidQqbotGroupSelector(`${selA},${selB}`)).toBe(false);
    expect(isValidQqbotGroupSelector(RAW_QQ_REMOVED)).toBe(false);
    expect(isValidQqbotGroupSelector('qqbot:*')).toBe(false);
  });
});

describe('inspectGroupStates and previewGroupRecovery', () => {
  it('reads redacted statuses and message activity read-only without changing DB bytes', () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir, `${APP_SLUG}.db`, true);
      const db = new DatabaseSync(dbPath);
      try {
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME - 60_000,
          activityOverride: 'quiet',
          updatedAt: BASE_TIME - 50_000,
        });
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_MUTED,
          adminMuted: false,
          sendabilityStatus: 'muted',
          lastSendabilityTimestamp: BASE_TIME - 40_000,
          activityOverride: null,
          updatedAt: BASE_TIME - 40_000,
        });
        insertGroupState(db, {
          platform: 'sim',
          groupId: RAW_SIM_REMOVED,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME - 70_000,
          activityOverride: 'lively',
          updatedAt: BASE_TIME - 70_000,
        });
        seedAllAuxiliaryTables(db);
      } finally {
        db.close();
      }

      const bytesBefore = readFileSync(dbPath);
      const filesBefore = readdirSync(temp.dir).sort();

      const snapshot = inspectGroupStates(dbPath);
      expect(snapshot.total).toBe(3);
      expect(snapshot.recoverableCount).toBe(1);
      expect(snapshot.groups[0]?.selector).toBe(formatGroupSelector('qqbot', RAW_QQ_REMOVED));
      expect(snapshot.groups[0]?.recoverable).toBe(true);
      expect(snapshot.groups[0]?.adminMuted).toBe(true);
      expect(snapshot.groups[0]?.activityOverride).toBe('quiet');
      expect(snapshot.groups[0]?.messageCount).toBe(2);
      expect(snapshot.groups[0]?.latestMessageAt).toBe(BASE_TIME - 10_000);
      expect(snapshot.groups[1]?.sendabilityStatus).toBe('muted');
      expect(snapshot.groups[1]?.recoverable).toBe(false);
      expect(snapshot.groups[2]?.platform).toBe('sim');
      expect(snapshot.groups[2]?.recoverable).toBe(false);

      const serialized = JSON.stringify(snapshot);
      expect(serialized).not.toContain(RAW_QQ_REMOVED);
      expect(serialized).not.toContain(RAW_QQ_MUTED);
      expect(serialized).not.toContain(RAW_SIM_REMOVED);

      const preview = previewGroupRecovery(dbPath, formatGroupSelector('qqbot', RAW_QQ_REMOVED), {
        clock: { now: () => BASE_TIME + 5_000 },
      });
      expect(preview.plannedSendabilityStatus).toBe('sendable');
      expect(preview.plannedLastSendabilityTimestamp).toBe(BASE_TIME + 5_000);
      expect(preview.plannedUpdatedAt).toBe(BASE_TIME + 5_000);
      expect(preview.before.adminMuted).toBe(true);
      expect(preview.before.activityOverride).toBe('quiet');

      expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
      expect(readdirSync(temp.dir).sort()).toEqual(filesBefore);
    } finally {
      temp.cleanup();
    }
  });

  it('rejects ambiguous selector collisions in both inspect and recover paths', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          updatedAt: BASE_TIME,
        });
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED_OTHER,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          updatedAt: BASE_TIME,
        });
      } finally {
        db.close();
      }

      const collidingSelector = 'qqbot:0123456789abcdef';
      const collide = (): string => collidingSelector;
      const before = readTableSnapshot(dbPath);

      expectRecoveryError(
        () => inspectGroupStates(dbPath, { computeSelector: collide }),
        'ambiguous_selector',
      );
      expectRecoveryError(
        () =>
          previewGroupRecovery(dbPath, collidingSelector, {
            computeSelector: collide,
            clock: { now: () => BASE_TIME + 1_000 },
          }),
        'ambiguous_selector',
      );
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(dbPath, collidingSelector, {
          computeSelector: collide,
          clock: { now: () => BASE_TIME + 1_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'ambiguous_selector',
      );

      expect(readTableSnapshot(dbPath)).toEqual(before);
    } finally {
      temp.cleanup();
    }
  });
});

describe('recoverRemovedQqbotGroup safety, isolation, timestamps and locks', () => {
  it('updates strictly one qqbot removed row while preserving admin_muted, activity_override, other rows and all other tables', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir, `${APP_SLUG}.db`, true);
      const db = new DatabaseSync(dbPath);
      try {
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME - 10_000,
          activityOverride: 'quiet',
          updatedAt: BASE_TIME - 5_000,
        });
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED_OTHER,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME - 9_000,
          activityOverride: 'lively',
          updatedAt: BASE_TIME - 8_000,
        });
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_MUTED,
          adminMuted: false,
          sendabilityStatus: 'muted',
          lastSendabilityTimestamp: BASE_TIME - 7_000,
          activityOverride: 'normal',
          updatedAt: BASE_TIME - 6_000,
        });
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_SENDABLE,
          adminMuted: false,
          sendabilityStatus: 'sendable',
          lastSendabilityTimestamp: BASE_TIME - 4_000,
          activityOverride: null,
          updatedAt: BASE_TIME - 4_000,
        });
        insertGroupState(db, {
          platform: 'sim',
          groupId: RAW_SIM_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME - 3_000,
          activityOverride: 'quiet',
          updatedAt: BASE_TIME - 3_000,
        });
        insertGroupState(db, {
          platform: 'onebot11',
          groupId: RAW_ONEBOT_REMOVED,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME - 2_000,
          activityOverride: null,
          updatedAt: BASE_TIME - 2_000,
        });
        seedAllAuxiliaryTables(db);
      } finally {
        db.close();
      }

      const beforeAll = readTableSnapshot(dbPath);
      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const recoverNow = BASE_TIME + 60_000;

      const result = await recoverRemovedQqbotGroup(dbPath, selector, {
        clock: { now: () => recoverNow },
        lockOptions: { heartbeatIntervalMs: 0 },
      });

      expect(result.selector).toBe(selector);
      expect(result.before.sendabilityStatus).toBe('removed');
      expect(result.after.sendabilityStatus).toBe('sendable');
      expect(result.after.adminMuted).toBe(true);
      expect(result.after.activityOverride).toBe('quiet');
      expect(result.after.lastSendabilityTimestamp).toBe(recoverNow);
      expect(result.after.updatedAt).toBe(recoverNow);
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
      expect(existsSync(path.join(temp.dir, `${APP_SLUG}.lock`))).toBe(false);

      const afterAll = readTableSnapshot(dbPath);
      for (const table of Object.keys(beforeAll)) {
        if (table === 'group_states') {
          continue;
        }
        expect(afterAll[table], table).toEqual(beforeAll[table]);
      }

      const beforeStates = beforeAll['group_states'] as Array<Record<string, unknown>>;
      const afterStates = afterAll['group_states'] as Array<Record<string, unknown>>;
      expect(afterStates.length).toBe(beforeStates.length);

      for (let rowIndex = 0; rowIndex < beforeStates.length; rowIndex += 1) {
        const beforeRow = beforeStates[rowIndex]!;
        const afterRow = afterStates[rowIndex]!;
        if (beforeRow['platform'] === 'qqbot' && beforeRow['group_id'] === RAW_QQ_REMOVED) {
          expect(afterRow).toEqual({
            ...beforeRow,
            sendability_status: 'sendable',
            last_sendability_timestamp: recoverNow,
            updated_at: recoverNow,
          });
        } else {
          expect(afterRow).toEqual(beforeRow);
        }
      }

      const bytesAfterFirst = readFileSync(dbPath);
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(dbPath, selector, {
          clock: { now: () => recoverNow + 120_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'already_sendable',
      );
      expect(readFileSync(dbPath).equals(bytesAfterFirst)).toBe(true);

      const store = await SqliteStore.open({ path: dbPath });
      try {
        const hydrated = await store.getGroupState({
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
        });
        expect(hydrated).toEqual({
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'sendable',
          lastSendabilityTimestamp: recoverNow,
          activityOverride: 'quiet',
          updatedAt: recoverNow,
        });
      } finally {
        await store.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('never regresses last_sendability_timestamp or updated_at across clock skew and null cases', async () => {
    const cases: readonly {
      readonly name: string;
      readonly lastTs: number | null;
      readonly updatedAt: number;
      readonly now: number;
      readonly expectedLastTs: number;
      readonly expectedUpdatedAt: number;
    }[] = [
      {
        name: 'clock behind both timestamps',
        lastTs: BASE_TIME + 50_000,
        updatedAt: BASE_TIME + 50_000,
        now: BASE_TIME + 10_000,
        expectedLastTs: BASE_TIME + 50_000,
        expectedUpdatedAt: BASE_TIME + 50_000,
      },
      {
        name: 'null last_sendability_timestamp with clock behind updated_at',
        lastTs: null,
        updatedAt: BASE_TIME + 40_000,
        now: BASE_TIME + 10_000,
        expectedLastTs: BASE_TIME + 40_000,
        expectedUpdatedAt: BASE_TIME + 40_000,
      },
      {
        name: 'clock between last_sendability_timestamp and newer updated_at',
        lastTs: BASE_TIME + 10_000,
        updatedAt: BASE_TIME + 60_000,
        now: BASE_TIME + 30_000,
        expectedLastTs: BASE_TIME + 30_000,
        expectedUpdatedAt: BASE_TIME + 60_000,
      },
      {
        name: 'last_sendability_timestamp newer than updated_at and clock',
        lastTs: BASE_TIME + 80_000,
        updatedAt: BASE_TIME + 20_000,
        now: BASE_TIME + 30_000,
        expectedLastTs: BASE_TIME + 80_000,
        expectedUpdatedAt: BASE_TIME + 80_000,
      },
      {
        name: 'null last_sendability_timestamp and zero updated_at',
        lastTs: null,
        updatedAt: 0,
        now: BASE_TIME + 15_000,
        expectedLastTs: BASE_TIME + 15_000,
        expectedUpdatedAt: BASE_TIME + 15_000,
      },
    ];

    for (const scenario of cases) {
      const temp = createTempDir();
      try {
        const dbPath = createMigratedDb(temp.dir);
        const db = new DatabaseSync(dbPath);
        try {
          insertGroupState(db, {
            platform: 'qqbot',
            groupId: RAW_QQ_REMOVED,
            sendabilityStatus: 'removed',
            lastSendabilityTimestamp: scenario.lastTs,
            updatedAt: scenario.updatedAt,
          });
        } finally {
          db.close();
        }

        const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
        const preview = previewGroupRecovery(dbPath, selector, {
          clock: { now: () => scenario.now },
        });
        expect(preview.plannedLastSendabilityTimestamp, scenario.name).toBe(
          scenario.expectedLastTs,
        );
        expect(preview.plannedUpdatedAt, scenario.name).toBe(scenario.expectedUpdatedAt);

        const res = await recoverRemovedQqbotGroup(dbPath, selector, {
          clock: { now: () => scenario.now },
          lockOptions: { heartbeatIntervalMs: 0 },
        });
        expect(res.after.lastSendabilityTimestamp, scenario.name).toBe(scenario.expectedLastTs);
        expect(res.after.updatedAt, scenario.name).toBe(scenario.expectedUpdatedAt);
      } finally {
        temp.cleanup();
      }
    }
  });

  it('refuses writes when the real dataDir is locked, directly and via linked alias', async () => {
    const temp = createTempDir();
    try {
      const realDataDir = path.join(temp.dir, 'real-data');
      const dbPath = createMigratedDb(realDataDir);
      const db = new DatabaseSync(dbPath);
      try {
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          updatedAt: BASE_TIME,
        });
      } finally {
        db.close();
      }

      const linkedAlias = createLinkedDbAlias({
        tempDir: temp.dir,
        realDataDir,
        dbPath,
        aliasName: 'alias',
      });
      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const bytesBefore = readFileSync(dbPath);

      const lock = await acquireDataDirLock(realDataDir, {
        instanceId: 'running-marathon-bot',
        heartbeatIntervalMs: 0,
      });
      try {
        expect(inspectGroupStates(dbPath).recoverableCount).toBe(1);
        expect(
          previewGroupRecovery(dbPath, selector, { clock: { now: () => BASE_TIME + 1000 } })
            .plannedSendabilityStatus,
        ).toBe('sendable');

        await expect(
          recoverRemovedQqbotGroup(dbPath, selector, {
            clock: { now: () => BASE_TIME + 1000 },
            lockOptions: { heartbeatIntervalMs: 0 },
          }),
        ).rejects.toBeInstanceOf(DataDirLockError);

        if (linkedAlias !== null) {
          expect(inspectGroupStates(linkedAlias.aliasDbPath).recoverableCount).toBe(1);
          expect(
            previewGroupRecovery(linkedAlias.aliasDbPath, selector, {
              clock: { now: () => BASE_TIME + 1000 },
            }).plannedSendabilityStatus,
          ).toBe('sendable');

          await expect(
            recoverRemovedQqbotGroup(linkedAlias.aliasDbPath, selector, {
              clock: { now: () => BASE_TIME + 1000 },
              lockOptions: { heartbeatIntervalMs: 0 },
            }),
          ).rejects.toBeInstanceOf(DataDirLockError);

          if (linkedAlias.separateLockDir !== null) {
            expect(existsSync(path.join(linkedAlias.separateLockDir, `${APP_SLUG}.lock`))).toBe(
              false,
            );
          }
        }

        expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
      } finally {
        await lock.release();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rejects platform muted, sendable, unknown, and non-qqbot targets without modifying DB', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_MUTED,
          sendabilityStatus: 'muted',
          lastSendabilityTimestamp: BASE_TIME,
          updatedAt: BASE_TIME,
        });
        insertGroupState(db, {
          platform: 'qqbot',
          groupId: RAW_QQ_SENDABLE,
          sendabilityStatus: 'sendable',
          lastSendabilityTimestamp: BASE_TIME,
          updatedAt: BASE_TIME,
        });
        insertGroupState(db, {
          platform: 'sim',
          groupId: RAW_SIM_REMOVED,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          updatedAt: BASE_TIME,
        });
      } finally {
        db.close();
      }

      const bytesBefore = readFileSync(dbPath);
      const mutedSel = formatGroupSelector('qqbot', RAW_QQ_MUTED);
      const sendableSel = formatGroupSelector('qqbot', RAW_QQ_SENDABLE);
      const missingSel = formatGroupSelector('qqbot', 'NONEXISTENT_GROUP_OPENID_12345678');
      const simSel = formatGroupSelector('sim', RAW_SIM_REMOVED);

      expectRecoveryError(() => previewGroupRecovery(dbPath, mutedSel), 'platform_muted');
      expectRecoveryError(() => previewGroupRecovery(dbPath, sendableSel), 'already_sendable');
      expectRecoveryError(() => previewGroupRecovery(dbPath, missingSel), 'group_not_found');
      expectRecoveryError(() => previewGroupRecovery(dbPath, simSel), 'invalid_selector');

      await expectRecoveryReject(
        recoverRemovedQqbotGroup(dbPath, mutedSel, { lockOptions: { heartbeatIntervalMs: 0 } }),
        'platform_muted',
      );
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(dbPath, sendableSel, { lockOptions: { heartbeatIntervalMs: 0 } }),
        'already_sendable',
      );
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(dbPath, missingSel, { lockOptions: { heartbeatIntervalMs: 0 } }),
        'group_not_found',
      );
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(dbPath, simSel, { lockOptions: { heartbeatIntervalMs: 0 } }),
        'invalid_selector',
      );

      expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('rejects missing files, directories, zero-byte files, non-SQLite files, and sidecars without creating or deleting files', async () => {
    const temp = createTempDir();
    try {
      const missingPath = path.join(temp.dir, 'does-not-exist', `${APP_SLUG}.db`);
      const emptyPath = path.join(temp.dir, 'empty.db');
      const textPath = path.join(temp.dir, 'not-sqlite.yaml');
      writeFileSync(emptyPath, '');
      writeFileSync(textPath, 'llm:\n  providers: []\n', 'utf8');

      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);

      for (const badPath of [missingPath, temp.dir, emptyPath, textPath]) {
        expectRecoveryError(() => inspectGroupStates(badPath), 'db_unavailable');
        expectRecoveryError(() => previewGroupRecovery(badPath, selector), 'db_unavailable');
        await expectRecoveryReject(
          recoverRemovedQqbotGroup(badPath, selector, { lockOptions: { heartbeatIntervalMs: 0 } }),
          'db_unavailable',
        );
      }
      expect(existsSync(path.dirname(missingPath))).toBe(false);

      for (const suffix of ['-wal', '-shm', '-journal'] as const) {
        const sub = path.join(temp.dir, `sidecar-${suffix.slice(1)}`);
        const dbPath = createMigratedDb(sub);
        const db = new DatabaseSync(dbPath);
        try {
          insertGroupState(db, {
            platform: 'qqbot',
            groupId: RAW_QQ_REMOVED,
            sendabilityStatus: 'removed',
            lastSendabilityTimestamp: BASE_TIME,
            updatedAt: BASE_TIME,
          });
        } finally {
          db.close();
        }
        const sidecarPath = `${dbPath}${suffix}`;
        writeFileSync(sidecarPath, 'sidecar-marker', 'utf8');
        const bytesBefore = readFileSync(dbPath);

        expectRecoveryError(() => inspectGroupStates(dbPath), 'sidecar_present');
        expectRecoveryError(() => previewGroupRecovery(dbPath, selector), 'sidecar_present');
        await expectRecoveryReject(
          recoverRemovedQqbotGroup(dbPath, selector, { lockOptions: { heartbeatIntervalMs: 0 } }),
          'sidecar_present',
        );

        expect(readFileSync(sidecarPath, 'utf8')).toBe('sidecar-marker');
        expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
        expect(existsSync(path.join(sub, `${APP_SLUG}.lock`))).toBe(false);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rejects wrong schema versions, missing tables/columns, wrong primary keys and corrupt rows without migrating', async () => {
    const temp = createTempDir();
    try {
      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);

      for (const badVersion of [
        0,
        7,
        14,
        15,
        16,
        17,
        18,
        19,
        GROUP_RECOVERY_SUPPORTED_USER_VERSION + 1,
      ]) {
        const sub = path.join(temp.dir, `ver-${badVersion}`);
        const dbPath = createMigratedDb(sub);
        const db = new DatabaseSync(dbPath);
        try {
          db.exec(`PRAGMA user_version = ${badVersion}`);
        } finally {
          db.close();
        }
        const bytesBefore = readFileSync(dbPath);
        expectRecoveryError(() => inspectGroupStates(dbPath), 'unsupported_database');
        expectRecoveryError(() => previewGroupRecovery(dbPath, selector), 'unsupported_database');
        await expectRecoveryReject(
          recoverRemovedQqbotGroup(dbPath, selector, { lockOptions: { heartbeatIntervalMs: 0 } }),
          'unsupported_database',
        );
        expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
      }

      const droppedSub = path.join(temp.dir, 'dropped-table');
      const droppedPath = createMigratedDb(droppedSub);
      const droppedDb = new DatabaseSync(droppedPath);
      try {
        droppedDb.exec('DROP TABLE group_states');
      } finally {
        droppedDb.close();
      }
      expectRecoveryError(() => inspectGroupStates(droppedPath), 'unsupported_database');

      const missingSessionGenSub = path.join(temp.dir, 'missing-session-gen');
      const missingSessionGenPath = createMigratedDb(missingSessionGenSub);
      const missingSessionGenDb = new DatabaseSync(missingSessionGenPath);
      try {
        missingSessionGenDb.exec('DROP TABLE group_session_generations');
      } finally {
        missingSessionGenDb.close();
      }
      expectRecoveryError(() => inspectGroupStates(missingSessionGenPath), 'unsupported_database');
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(missingSessionGenPath, selector, {
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'unsupported_database',
      );

      const viewSub = path.join(temp.dir, 'view-table');
      const viewPath = createMigratedDb(viewSub);
      const viewDb = new DatabaseSync(viewPath);
      try {
        viewDb.exec('DROP TABLE group_states');
        viewDb.exec(
          "CREATE VIEW group_states AS SELECT 'qqbot' AS platform, 'x' AS group_id, 0 AS admin_muted, 'removed' AS sendability_status, 1 AS last_sendability_timestamp, NULL AS activity_override, 1 AS updated_at",
        );
      } finally {
        viewDb.close();
      }
      expectRecoveryError(() => inspectGroupStates(viewPath), 'unsupported_database');

      const wrongPkSub = path.join(temp.dir, 'wrong-pk');
      const wrongPkPath = createMigratedDb(wrongPkSub);
      const wrongPkDb = new DatabaseSync(wrongPkPath);
      try {
        wrongPkDb.exec('DROP TABLE group_states');
        wrongPkDb.exec(`
          CREATE TABLE group_states (
            platform TEXT NOT NULL,
            group_id TEXT NOT NULL,
            admin_muted INTEGER NOT NULL DEFAULT 0,
            sendability_status TEXT NOT NULL DEFAULT 'sendable',
            last_sendability_timestamp INTEGER,
            activity_override TEXT,
            updated_at INTEGER NOT NULL
          )
        `);
      } finally {
        wrongPkDb.close();
      }
      expectRecoveryError(() => inspectGroupStates(wrongPkPath), 'unsupported_database');

      const corruptRowSub = path.join(temp.dir, 'corrupt-row');
      const corruptRowPath = createMigratedDb(corruptRowSub);
      const corruptRowDb = new DatabaseSync(corruptRowPath);
      try {
        corruptRowDb
          .prepare(
            "INSERT INTO group_states (platform, group_id, admin_muted, sendability_status, last_sendability_timestamp, activity_override, updated_at) VALUES ('qqbot', ?, 0, 'bogus_status', 1, NULL, 1)",
          )
          .run(RAW_QQ_REMOVED);
      } finally {
        corruptRowDb.close();
      }
      expectRecoveryError(() => inspectGroupStates(corruptRowPath), 'unsupported_database');
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(corruptRowPath, selector, {
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'unsupported_database',
      );
    } finally {
      temp.cleanup();
    }
  });

  it('rolls back and releases the lock on SQL abort or post-update invariant violation', async () => {
    const temp = createTempDir();
    try {
      const abortDir = path.join(temp.dir, 'abort-case');
      const abortPath = createMigratedDb(abortDir);
      const abortDb = new DatabaseSync(abortPath);
      try {
        insertGroupState(abortDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: 'quiet',
          updatedAt: BASE_TIME,
        });
        abortDb.exec(
          "CREATE TRIGGER block_group_recovery BEFORE UPDATE ON group_states BEGIN SELECT RAISE(ABORT, 'blocked'); END",
        );
      } finally {
        abortDb.close();
      }

      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const beforeAbort = readTableSnapshot(abortPath);
      await expect(
        recoverRemovedQqbotGroup(abortPath, selector, {
          clock: { now: () => BASE_TIME + 5_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
      ).rejects.toThrow();
      expect(readTableSnapshot(abortPath)).toEqual(beforeAbort);
      const relockAbort = await acquireDataDirLock(abortDir, { heartbeatIntervalMs: 0 });
      await relockAbort.release();

      const driftDir = path.join(temp.dir, 'drift-case');
      const driftPath = createMigratedDb(driftDir);
      const driftDb = new DatabaseSync(driftPath);
      try {
        insertGroupState(driftDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: 'quiet',
          updatedAt: BASE_TIME,
        });
        driftDb.exec(
          'CREATE TRIGGER tamper_admin_muted AFTER UPDATE ON group_states BEGIN UPDATE group_states SET admin_muted = 0 WHERE platform = NEW.platform AND group_id = NEW.group_id; END',
        );
      } finally {
        driftDb.close();
      }

      const beforeDrift = readTableSnapshot(driftPath);
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(driftPath, selector, {
          clock: { now: () => BASE_TIME + 5_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'state_changed',
      );
      expect(readTableSnapshot(driftPath)).toEqual(beforeDrift);
      const relockDrift = await acquireDataDirLock(driftDir, { heartbeatIntervalMs: 0 });
      await relockDrift.release();
    } finally {
      temp.cleanup();
    }
  });

  it('rolls back and releases lock when an UPDATE trigger silently writes another group or table', async () => {
    const temp = createTempDir();
    try {
      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);

      const otherGroupDir = path.join(temp.dir, 'trigger-other-group');
      const otherGroupPath = createMigratedDb(otherGroupDir);
      const otherGroupDb = new DatabaseSync(otherGroupPath);
      try {
        insertGroupState(otherGroupDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: null,
          updatedAt: BASE_TIME,
        });
        insertGroupState(otherGroupDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED_OTHER,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: null,
          updatedAt: BASE_TIME,
        });
        otherGroupDb.exec(
          `CREATE TRIGGER cascade_other_group AFTER UPDATE ON group_states WHEN NEW.group_id = '${RAW_QQ_REMOVED}' BEGIN UPDATE group_states SET sendability_status = 'sendable' WHERE platform = 'qqbot' AND group_id = '${RAW_QQ_REMOVED_OTHER}'; END`,
        );
      } finally {
        otherGroupDb.close();
      }

      const beforeOtherGroup = readTableSnapshot(otherGroupPath);
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(otherGroupPath, selector, {
          clock: { now: () => BASE_TIME + 5_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'state_changed',
      );
      expect(readTableSnapshot(otherGroupPath)).toEqual(beforeOtherGroup);
      const relockOtherGroup = await acquireDataDirLock(otherGroupDir, {
        heartbeatIntervalMs: 0,
      });
      await relockOtherGroup.release();

      const otherTableDir = path.join(temp.dir, 'trigger-other-table');
      const otherTablePath = createMigratedDb(otherTableDir);
      const otherTableDb = new DatabaseSync(otherTablePath);
      try {
        insertGroupState(otherTableDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: true,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: 'quiet',
          updatedAt: BASE_TIME,
        });
        seedAllAuxiliaryTables(otherTableDb);
        otherTableDb.exec(
          'CREATE TRIGGER touch_budget_usage AFTER UPDATE ON group_states BEGIN UPDATE budget_usage SET used_tokens = used_tokens + 1; END',
        );
      } finally {
        otherTableDb.close();
      }

      const beforeOtherTable = readTableSnapshot(otherTablePath);
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(otherTablePath, selector, {
          clock: { now: () => BASE_TIME + 5_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'state_changed',
      );
      expect(readTableSnapshot(otherTablePath)).toEqual(beforeOtherTable);
      const relockOtherTable = await acquireDataDirLock(otherTableDir, {
        heartbeatIntervalMs: 0,
      });
      await relockOtherTable.release();

      const ignoreDir = path.join(temp.dir, 'trigger-before-ignore');
      const ignorePath = createMigratedDb(ignoreDir);
      const ignoreDb = new DatabaseSync(ignorePath);
      try {
        insertGroupState(ignoreDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: null,
          updatedAt: BASE_TIME,
        });
        ignoreDb.exec(
          'CREATE TRIGGER sneaky_before_ignore BEFORE UPDATE ON group_states BEGIN INSERT INTO memory_usage (hour_start, tokens) VALUES (999999, 1); SELECT RAISE(IGNORE); END',
        );
      } finally {
        ignoreDb.close();
      }

      const beforeIgnore = readTableSnapshot(ignorePath);
      await expectRecoveryReject(
        recoverRemovedQqbotGroup(ignorePath, selector, {
          clock: { now: () => BASE_TIME + 5_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        }),
        'state_changed',
      );
      expect(readTableSnapshot(ignorePath)).toEqual(beforeIgnore);
      const relockIgnore = await acquireDataDirLock(ignoreDir, { heartbeatIntervalMs: 0 });
      await relockIgnore.release();
    } finally {
      temp.cleanup();
    }
  });

  it('preserves group_session_generations untouched when recovering a removed qqbot group', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const selector = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const seedDb = new DatabaseSync(dbPath);
      try {
        insertGroupState(seedDb, {
          platform: 'qqbot',
          groupId: RAW_QQ_REMOVED,
          adminMuted: false,
          sendabilityStatus: 'removed',
          lastSendabilityTimestamp: BASE_TIME,
          activityOverride: null,
          updatedAt: BASE_TIME,
        });
        seedDb
          .prepare(
            `INSERT INTO group_session_generations (platform, group_id, generation, last_reset_message_id, updated_at)
             VALUES ('qqbot', ?, 3, 'cmd-new-3', ?)`,
          )
          .run(RAW_QQ_REMOVED, BASE_TIME + 500);
      } finally {
        seedDb.close();
      }

      const recovered = await recoverRemovedQqbotGroup(dbPath, selector, {
        clock: { now: () => BASE_TIME + 5_000 },
        lockOptions: { heartbeatIntervalMs: 0 },
      });
      expect(recovered.after.sendabilityStatus).toBe('sendable');

      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const genRow = verifyDb
          .prepare(
            'SELECT generation, last_reset_message_id, updated_at FROM group_session_generations WHERE platform = ? AND group_id = ?',
          )
          .get('qqbot', RAW_QQ_REMOVED);
        expect(genRow).toEqual({
          generation: 3,
          last_reset_message_id: 'cmd-new-3',
          updated_at: BASE_TIME + 500,
        });
      } finally {
        verifyDb.close();
      }
    } finally {
      temp.cleanup();
    }
  });
});
