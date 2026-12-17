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
import { describe, expect, it } from 'vitest';
import { runGroupsCommand } from '../src/cli/groups.js';
import { runCli, type CliIo } from '../src/cli/index.js';
import { APP_SLUG, ENV_PREFIX } from '../src/config/constants.js';
import type { Platform } from '../src/core/events.js';
import { acquireDataDirLock } from '../src/store/data-dir-lock.js';
import { formatGroupSelector } from '../src/store/group-recovery.js';
import { DEFAULT_MIGRATIONS, runMigrations } from '../src/store/migrations.js';
import type {
  GroupStateActivityOverride,
  GroupStateSendabilityStatus,
} from '../src/store/types.js';

const FIXED_NOW = 1_765_000_000_000;
const RAW_QQ_REMOVED = 'FEDCBA9876543210FEDCBA9876543210';
const RAW_QQ_REMOVED_OTHER = '1234567890ABCDEF1234567890ABCDEF';
const RAW_QQ_MUTED = 'AABBCCDD11223344AABBCCDD11223344';
const RAW_QQ_SENDABLE = '5566778899AABBCC5566778899AABBCC';
const RAW_SIM_REMOVED = 'sim-secret-group-id-001';
const SECRET_MSG_TEXT = 'TOP_SECRET_GROUP_CHAT_TEXT_DO_NOT_PRINT';
const SECRET_SENDER_ID = 'SECRET_SENDER_OPENID_ABCDEF123456';

function createTempDir(): { readonly dir: string; readonly cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-cli-groups-`));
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
  const linkDir = path.join(params.tempDir, `${params.aliasName}-holder`);
  mkdirSync(linkDir, { recursive: true });
  const aliasDbPath = path.join(linkDir, `${params.aliasName}.db`);
  symlinkSync(params.dbPath, aliasDbPath);
  return { aliasDbPath, separateLockDir: linkDir };
}

function createMemoryIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      stdout: (message: string) => stdout.push(message),
      stderr: (message: string) => stderr.push(message),
    },
  };
}

function createSeededDb(dir: string, filename = `${APP_SLUG}.db`, wal = false): string {
  mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, filename);
  const db = new DatabaseSync(dbPath);
  try {
    if (wal) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    runMigrations(db, DEFAULT_MIGRATIONS);

    const insertState = db.prepare(
      `INSERT INTO group_states (
        platform, group_id, admin_muted, sendability_status,
        last_sendability_timestamp, activity_override, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const states: readonly {
      platform: Platform;
      groupId: string;
      adminMuted: number;
      status: GroupStateSendabilityStatus;
      lastTs: number | null;
      activity: GroupStateActivityOverride | null;
      updatedAt: number;
    }[] = [
      {
        platform: 'qqbot',
        groupId: RAW_QQ_REMOVED,
        adminMuted: 1,
        status: 'removed',
        lastTs: FIXED_NOW - 60_000,
        activity: 'quiet',
        updatedAt: FIXED_NOW - 50_000,
      },
      {
        platform: 'qqbot',
        groupId: RAW_QQ_REMOVED_OTHER,
        adminMuted: 0,
        status: 'removed',
        lastTs: FIXED_NOW - 80_000,
        activity: 'lively',
        updatedAt: FIXED_NOW - 70_000,
      },
      {
        platform: 'qqbot',
        groupId: RAW_QQ_MUTED,
        adminMuted: 0,
        status: 'muted',
        lastTs: FIXED_NOW - 40_000,
        activity: 'normal',
        updatedAt: FIXED_NOW - 40_000,
      },
      {
        platform: 'qqbot',
        groupId: RAW_QQ_SENDABLE,
        adminMuted: 0,
        status: 'sendable',
        lastTs: FIXED_NOW - 30_000,
        activity: null,
        updatedAt: FIXED_NOW - 30_000,
      },
      {
        platform: 'sim',
        groupId: RAW_SIM_REMOVED,
        adminMuted: 0,
        status: 'removed',
        lastTs: FIXED_NOW - 90_000,
        activity: null,
        updatedAt: FIXED_NOW - 90_000,
      },
    ];
    for (const state of states) {
      insertState.run(
        state.platform,
        state.groupId,
        state.adminMuted,
        state.status,
        state.lastTs,
        state.activity,
        state.updatedAt,
      );
    }

    db.prepare(
      `INSERT INTO messages (
        platform, group_id, message_id, sender_id, sender_name,
        timestamp, segments_json, text_plain, is_self
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    ).run(
      'qqbot',
      RAW_QQ_REMOVED,
      'm-1',
      SECRET_SENDER_ID,
      'secret-user-name',
      FIXED_NOW - 10_000,
      '[]',
      SECRET_MSG_TEXT,
    );
  } finally {
    db.close();
  }
  return dbPath;
}

function assertNoSensitiveLeaks(text: string, tempDir: string, dbPath: string): void {
  expect(text).not.toContain(tempDir);
  expect(text).not.toContain(dbPath);
  expect(text).not.toContain(RAW_QQ_REMOVED);
  expect(text).not.toContain(RAW_QQ_REMOVED_OTHER);
  expect(text).not.toContain(RAW_QQ_MUTED);
  expect(text).not.toContain(RAW_QQ_SENDABLE);
  expect(text).not.toContain(RAW_SIM_REMOVED);
  expect(text).not.toContain(SECRET_MSG_TEXT);
  expect(text).not.toContain(SECRET_SENDER_ID);
  expect(text).not.toContain('secret-user-name');
}

describe('groups CLI', () => {
  it('exposes groups in global --help and supports groups --help / -h', async () => {
    const globalHelp = createMemoryIo();
    expect(await runCli(['--help'], globalHelp.io)).toBe(0);
    expect(globalHelp.stdout.join('\n')).toContain('groups');
    expect(globalHelp.stdout.join('\n')).toContain('groups status --db');
    expect(globalHelp.stdout.join('\n')).toContain('groups recover --db');
    expect(globalHelp.stderr).toEqual([]);

    for (const flag of ['--help', '-h'] as const) {
      const subHelp = createMemoryIo();
      expect(await runCli(['groups', flag], subHelp.io)).toBe(0);
      const out = subHelp.stdout.join('\n');
      expect(out).toContain(`${APP_SLUG} groups status --db`);
      expect(out).toContain(`${APP_SLUG} groups recover --db`);
      expect(out).toContain('--db 必须与 status 为同一实例数据库');
      expect(out).toContain('请勿猜选');
      expect(out).toContain('--confirm');
      expect(subHelp.stderr).toEqual([]);
    }
  });

  it('rejects malformed, duplicate, contradictory, prefix, multi-select, non-qqbot and raw-id arguments without echoing values', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createSeededDb(temp.dir);
      const sel1 = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const sel2 = formatGroupSelector('qqbot', RAW_QQ_REMOVED_OTHER);
      const simSel = formatGroupSelector('sim', RAW_SIM_REMOVED);
      const bytesBefore = readFileSync(dbPath);

      const cases: readonly string[][] = [
        ['groups'],
        ['groups', 'other'],
        ['groups', 'status'],
        ['groups', 'status', '--db'],
        ['groups', 'status', '--db', ''],
        ['groups', 'status', '--db', '   '],
        ['groups', 'status', '--db', dbPath, 'extra'],
        ['groups', 'status', '--db', dbPath, '--db', dbPath],
        ['groups', 'status', '--db', dbPath, `--db=${dbPath}`],
        ['groups', 'status', '--db', dbPath, '--group', sel1],
        ['groups', 'status', '--db', dbPath, '--dry-run'],
        ['groups', 'status', '--db', dbPath, '--confirm'],
        ['groups', 'status', '--db', dbPath, '--bot', temp.dir],
        ['groups', 'status', '--db', dbPath, '--config', path.join(temp.dir, 'config.yaml')],
        ['groups', 'status', '--db', dbPath, '--help'],
        ['groups', 'status', '--db', dbPath, '--'],
        ['groups', 'recover'],
        ['groups', 'recover', '--db', dbPath],
        ['groups', 'recover', '--group', sel1],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--dry-run', '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--confirm', '--dry-run'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--dry-run', '--dry-run'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--confirm', '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--db', dbPath, '--group', sel1, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--group', sel2, '--confirm'],
        ['groups', 'recover', '--db', dbPath, `--group=${sel1}`, `--group=${sel2}`, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', `${sel1},${sel2}`, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1.slice(0, 14), '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1.slice(6), '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1.toUpperCase(), '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', ` ${sel1} `, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', RAW_QQ_REMOVED, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', `qqbot:${RAW_QQ_REMOVED}`, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', simSel, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', '*', '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', 'all', '--confirm'],
        ['groups', 'recover', '--db', dbPath, '-g', sel1, '--confirm'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--yes'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--force'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--all'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--confirm=true'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, 'extra'],
        ['groups', 'recover', '--db', dbPath, '--group', sel1, '--'],
      ];

      for (const argv of cases) {
        const run = createMemoryIo();
        expect(await runCli(argv, run.io), argv.join(' ')).toBe(1);
        expect(run.stdout, argv.join(' ')).toEqual([]);
        const err = run.stderr.join('\n');
        expect(err.length, argv.join(' ')).toBeGreaterThan(0);
        assertNoSensitiveLeaks(err, temp.dir, dbPath);
      }

      expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('prints redacted status, previews read-only by default and with --dry-run, and writes only with --confirm', async () => {
    const temp = createTempDir();
    try {
      const spacedDir = path.join(temp.dir, 'bot data dir');
      const dbPath = createSeededDb(spacedDir, `${APP_SLUG}.db`, true);
      const selTarget = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const selOther = formatGroupSelector('qqbot', RAW_QQ_REMOVED_OTHER);
      const selMuted = formatGroupSelector('qqbot', RAW_QQ_MUTED);
      const bytesBefore = readFileSync(dbPath);
      const filesBefore = readdirSync(spacedDir).sort();

      const statusRun = createMemoryIo();
      expect(await runCli(['groups', 'status', '--db', dbPath], statusRun.io)).toBe(0);
      expect(statusRun.stderr).toEqual([]);
      const statusOut = statusRun.stdout.join('\n');
      expect(statusOut).toContain('群状态总计：5（可恢复的 qqbot removed：2）');
      expect(statusOut).toContain(selTarget);
      expect(statusOut).toContain(selOther);
      expect(statusOut).toContain(selMuted);
      expect(statusOut).toContain('发送状态: removed');
      expect(statusOut).toContain('管理员静音: 是');
      expect(statusOut).toContain('活跃度覆盖: quiet');
      expect(statusOut).toContain('入库消息: 1');
      expect(statusOut).toContain(new Date(FIXED_NOW - 10_000).toISOString());
      expect(statusOut).toContain('平台禁言不可恢复');
      expect(statusOut).toContain('仅支持 qqbot');
      expect(statusOut).toContain('--db 必须与本次 status 为同一实例数据库');
      expect(statusOut).toContain('请勿猜选');
      assertNoSensitiveLeaks(statusOut, temp.dir, dbPath);

      for (const extraArgs of [[], ['--dry-run']] as const) {
        const previewRun = createMemoryIo();
        const code = await runGroupsCommand(
          ['recover', '--db', dbPath, '--group', selTarget, ...extraArgs],
          previewRun.io,
          { clock: { now: () => FIXED_NOW + 5_000 } },
        );
        expect(code).toBe(0);
        expect(previewRun.stderr).toEqual([]);
        const previewOut = previewRun.stdout.join('\n');
        expect(previewOut).toContain('恢复预览（只读，未修改数据库）');
        expect(previewOut).toContain(selTarget);
        expect(previewOut).toContain('当前记录时间:');
        expect(previewOut).not.toContain('当前时间:');
        expect(previewOut).toContain('sendability=removed -> sendable');
        expect(previewOut).toContain('admin_muted=是');
        expect(previewOut).toContain('activity_override=quiet');
        expect(previewOut).toContain('--db 与此前 status 为同一实例数据库');
        expect(previewOut).toContain('请勿猜选');
        expect(previewOut).toContain('无法代为核验机器人是否已重新入群');
        expect(previewOut).toContain('--confirm 代表本人已核实');
        assertNoSensitiveLeaks(previewOut, temp.dir, dbPath);
      }

      expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);
      expect(readdirSync(spacedDir).sort()).toEqual(filesBefore);

      const confirmRun = createMemoryIo();
      const confirmCode = await runGroupsCommand(
        ['recover', '--db', dbPath, '--group', selTarget, '--confirm'],
        confirmRun.io,
        {
          clock: { now: () => FIXED_NOW + 30_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        },
      );
      expect(confirmCode).toBe(0);
      expect(confirmRun.stderr).toEqual([]);
      const confirmOut = confirmRun.stdout.join('\n');
      expect(confirmOut).toContain('已恢复目标群');
      expect(confirmOut).toContain(selTarget);
      expect(confirmOut).toContain('sendability=removed -> sendable');
      expect(confirmOut).toContain('admin_muted=是（未变更）');
      expect(confirmOut).toContain('activity_override=quiet（未变更）');
      expect(confirmOut).toContain('无法代为核验机器人是否已重新入群');
      expect(confirmOut).toContain('视为你本人已核实重新入群');
      assertNoSensitiveLeaks(confirmOut, temp.dir, dbPath);
      expect(existsSync(path.join(spacedDir, `${APP_SLUG}.lock`))).toBe(false);

      const bytesAfterConfirm = readFileSync(dbPath);
      const repeatRun = createMemoryIo();
      const repeatCode = await runGroupsCommand(
        ['recover', '--db', dbPath, '--group', selTarget, '--confirm'],
        repeatRun.io,
        {
          clock: { now: () => FIXED_NOW + 90_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        },
      );
      expect(repeatCode).toBe(1);
      expect(repeatRun.stdout).toEqual([]);
      expect(repeatRun.stderr.join('\n')).toContain('已为 sendable');
      assertNoSensitiveLeaks(repeatRun.stderr.join('\n'), temp.dir, dbPath);
      expect(readFileSync(dbPath).equals(bytesAfterConfirm)).toBe(true);
    } finally {
      temp.cleanup();
    }
  });

  it('refuses locked dataDir (directly and via linked alias) on --confirm without leaking paths, and handles muted/missing/sidecar/bad DBs safely', async () => {
    const temp = createTempDir();
    try {
      const dataDir = path.join(temp.dir, 'real-instance-data');
      const dbPath = createSeededDb(dataDir);
      const linkedAlias = createLinkedDbAlias({
        tempDir: temp.dir,
        realDataDir: dataDir,
        dbPath,
        aliasName: 'pointed',
      });

      const selTarget = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const selMuted = formatGroupSelector('qqbot', RAW_QQ_MUTED);
      const bytesBefore = readFileSync(dbPath);

      const lock = await acquireDataDirLock(dataDir, {
        instanceId: 'active-live-marathon',
        heartbeatIntervalMs: 0,
      });
      try {
        const directLockedRun = createMemoryIo();
        const directCode = await runGroupsCommand(
          ['recover', '--db', dbPath, '--group', selTarget, '--confirm'],
          directLockedRun.io,
          {
            clock: { now: () => FIXED_NOW + 10_000 },
            lockOptions: { heartbeatIntervalMs: 0 },
          },
        );
        expect(directCode).toBe(1);
        expect(directLockedRun.stdout).toEqual([]);
        const directErr = directLockedRun.stderr.join('\n');
        expect(directErr).toContain('数据目录已被占用');
        assertNoSensitiveLeaks(directErr, temp.dir, dbPath);
        expect(directErr).not.toContain('active-live-marathon');

        if (linkedAlias !== null) {
          const aliasLockedRun = createMemoryIo();
          const aliasCode = await runGroupsCommand(
            ['recover', '--db', linkedAlias.aliasDbPath, '--group', selTarget, '--confirm'],
            aliasLockedRun.io,
            {
              clock: { now: () => FIXED_NOW + 10_000 },
              lockOptions: { heartbeatIntervalMs: 0 },
            },
          );
          expect(aliasCode).toBe(1);
          expect(aliasLockedRun.stdout).toEqual([]);
          const aliasErr = aliasLockedRun.stderr.join('\n');
          expect(aliasErr).toContain('数据目录已被占用');
          assertNoSensitiveLeaks(aliasErr, temp.dir, dbPath);
          expect(aliasErr).not.toContain('active-live-marathon');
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

      const mutedRun = createMemoryIo();
      expect(
        await runGroupsCommand(
          ['recover', '--db', dbPath, '--group', selMuted, '--confirm'],
          mutedRun.io,
          { lockOptions: { heartbeatIntervalMs: 0 } },
        ),
      ).toBe(1);
      expect(mutedRun.stderr.join('\n')).toContain('平台禁言');
      assertNoSensitiveLeaks(mutedRun.stderr.join('\n'), temp.dir, dbPath);
      expect(readFileSync(dbPath).equals(bytesBefore)).toBe(true);

      const missingPath = path.join(temp.dir, 'no-such-dir', `${APP_SLUG}.db`);
      for (const argv of [
        ['groups', 'status', '--db', missingPath],
        ['groups', 'recover', '--db', missingPath, '--group', selTarget],
        ['groups', 'recover', '--db', missingPath, '--group', selTarget, '--dry-run'],
        ['groups', 'recover', '--db', missingPath, '--group', selTarget, '--confirm'],
      ]) {
        const run = createMemoryIo();
        expect(await runCli(argv, run.io)).toBe(1);
        expect(run.stdout).toEqual([]);
        assertNoSensitiveLeaks(run.stderr.join('\n'), temp.dir, missingPath);
      }
      expect(existsSync(path.dirname(missingPath))).toBe(false);

      const wrongVerDir = path.join(temp.dir, 'wrong-ver');
      const wrongVerPath = createSeededDb(wrongVerDir);
      const wrongVerDb = new DatabaseSync(wrongVerPath);
      try {
        wrongVerDb.exec('PRAGMA user_version = 14');
      } finally {
        wrongVerDb.close();
      }
      const wrongVerRun = createMemoryIo();
      expect(await runCli(['groups', 'status', '--db', wrongVerPath], wrongVerRun.io)).toBe(1);
      expect(wrongVerRun.stderr.join('\n')).toContain('版本或表结构');
      assertNoSensitiveLeaks(wrongVerRun.stderr.join('\n'), temp.dir, wrongVerPath);

      const sidecarDir = path.join(temp.dir, 'sidecar-cli');
      const sidecarDbPath = createSeededDb(sidecarDir);
      const walSidecarPath = `${sidecarDbPath}-wal`;
      writeFileSync(walSidecarPath, 'wal-marker', 'utf8');
      const sidecarRun = createMemoryIo();
      expect(await runCli(['groups', 'status', '--db', sidecarDbPath], sidecarRun.io)).toBe(1);
      expect(sidecarRun.stdout).toEqual([]);
      expect(sidecarRun.stderr.join('\n')).toContain('切勿手删旁文件');
      assertNoSensitiveLeaks(sidecarRun.stderr.join('\n'), temp.dir, sidecarDbPath);
      expect(readFileSync(walSidecarPath, 'utf8')).toBe('wal-marker');

      const triggerDir = path.join(temp.dir, 'trigger-cli');
      const triggerDbPath = createSeededDb(triggerDir);
      const triggerDb = new DatabaseSync(triggerDbPath);
      try {
        triggerDb.exec(
          'CREATE TRIGGER touch_memory_usage AFTER UPDATE ON group_states BEGIN INSERT INTO memory_usage (hour_start, tokens) VALUES (123456, 7); END',
        );
      } finally {
        triggerDb.close();
      }
      const triggerBytesBefore = readFileSync(triggerDbPath);
      const triggerRun = createMemoryIo();
      expect(
        await runGroupsCommand(
          ['recover', '--db', triggerDbPath, '--group', selTarget, '--confirm'],
          triggerRun.io,
          {
            clock: { now: () => FIXED_NOW + 15_000 },
            lockOptions: { heartbeatIntervalMs: 0 },
          },
        ),
      ).toBe(1);
      expect(triggerRun.stdout).toEqual([]);
      expect(triggerRun.stderr.join('\n')).toContain('事务内状态校验未通过，已回滚并释放锁');
      assertNoSensitiveLeaks(triggerRun.stderr.join('\n'), temp.dir, triggerDbPath);
      expect(readFileSync(triggerDbPath).equals(triggerBytesBefore)).toBe(true);
      expect(existsSync(path.join(triggerDir, `${APP_SLUG}.lock`))).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('ignores environment config variables and broken local config files completely', async () => {
    const temp = createTempDir();
    const prevCwd = process.cwd();
    const configEnvKey = `${ENV_PREFIX}CONFIG`;
    const prevConfigEnv = process.env[configEnvKey];
    try {
      const dbPath = createSeededDb(path.join(temp.dir, 'data'));
      writeFileSync(path.join(temp.dir, 'config.yaml'), ':::broken yaml[[[', 'utf8');
      process.env[configEnvKey] = path.join(temp.dir, 'missing-config.yaml');
      process.chdir(temp.dir);

      const statusRun = createMemoryIo();
      expect(await runCli(['groups', 'status', '--db', dbPath], statusRun.io)).toBe(0);
      expect(statusRun.stderr).toEqual([]);
      expect(statusRun.stdout.join('\n')).toContain('群状态总计：5');
    } finally {
      process.chdir(prevCwd);
      if (prevConfigEnv === undefined) {
        delete process.env[configEnvKey];
      } else {
        process.env[configEnvKey] = prevConfigEnv;
      }
      temp.cleanup();
    }
  });

  it('returns 0 when stdout throws after a committed recovery', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createSeededDb(temp.dir);
      const selTarget = formatGroupSelector('qqbot', RAW_QQ_REMOVED);
      const stderr: string[] = [];
      const code = await runGroupsCommand(
        ['recover', '--db', dbPath, '--group', selTarget, '--confirm'],
        {
          stdout: () => {
            throw new Error('broken pipe');
          },
          stderr: (message: string) => stderr.push(message),
        },
        {
          clock: { now: () => FIXED_NOW + 12_000 },
          lockOptions: { heartbeatIntervalMs: 0 },
        },
      );
      expect(code).toBe(0);
      expect(stderr).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });
});
