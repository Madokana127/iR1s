import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../src/config/index.js';
import {
  parseExtensionManifestJson,
  parseExtensionsYaml,
  resolveExtensions,
} from '../src/extensions/index.js';
import {
  DEFAULT_MIGRATIONS,
  SqliteStore,
  readExtensionApprovalsReadOnly,
  readUserVersion,
  runMigrations,
  toExtensionApprovalsListFn,
} from '../src/store/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-ro-approvals-`));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('readExtensionApprovalsReadOnly', () => {
  it('returns empty ok result for missing DB file without creating any files', async () => {
    const temp = createTempDir();
    try {
      const missingDir = path.join(temp.dir, 'nonexistent-data');
      const missingDb = path.join(missingDir, `${APP_SLUG}.db`);
      const res = await readExtensionApprovalsReadOnly(missingDb);
      expect(res).toEqual({ ok: true, approvals: [] });
      expect(readdirSync(temp.dir)).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it('returns empty ok result on v12 DB (missing extension_approvals table) without creating files or altering user_version/schema', async () => {
    const temp = createTempDir();
    try {
      const dbPath = path.join(temp.dir, `${APP_SLUG}.db`);
      const v12 = new DatabaseSync(dbPath);
      try {
        v12.exec('PRAGMA journal_mode = WAL;');
        runMigrations(v12, DEFAULT_MIGRATIONS.slice(0, 12));
      } finally {
        v12.close();
      }

      const filesBefore = readdirSync(temp.dir).sort();
      expect(filesBefore).toEqual([`${APP_SLUG}.db`]);

      const res = await readExtensionApprovalsReadOnly(dbPath);
      expect(res).toEqual({ ok: true, approvals: [] });

      // No -wal, -shm, or extra files created
      expect(readdirSync(temp.dir).sort()).toEqual(filesBefore);

      // Verify user_version and schema are untouched
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(readUserVersion(inspectDb)).toBe(12);
        const hasTable = inspectDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'extension_approvals'",
          )
          .get();
        expect(hasTable).toBeUndefined();
      } finally {
        inspectDb.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('reads populated approvals cleanly without altering closed WAL DB, and reads concurrently while SqliteStore is open', async () => {
    const temp = createTempDir();
    try {
      const dbPath = path.join(temp.dir, `${APP_SLUG}.db`);
      const hashA = 'a'.repeat(64);
      const hashB = 'b'.repeat(64);

      const store1 = await SqliteStore.open({ path: dbPath });
      await store1.recordExtensionApproval({
        extensionId: 'ext-a',
        manifestHash: hashA,
        approvedAt: 1_765_000_001_000,
      });
      await store1.recordExtensionApproval({
        extensionId: 'ext-b',
        manifestHash: hashB,
        approvedAt: 1_765_000_002_000,
      });
      await store1.close();

      // 1) Closed WAL DB: reads rows without creating -wal/-shm files or changing user_version
      const filesBefore = readdirSync(temp.dir).sort();
      expect(filesBefore).toEqual([`${APP_SLUG}.db`]);

      const allRes = await readExtensionApprovalsReadOnly(dbPath);
      expect(allRes).toEqual({
        ok: true,
        approvals: [
          { extensionId: 'ext-b', manifestHash: hashB, approvedAt: 1_765_000_002_000 },
          { extensionId: 'ext-a', manifestHash: hashA, approvedAt: 1_765_000_001_000 },
        ],
      });
      expect(readdirSync(temp.dir).sort()).toEqual(filesBefore);

      const filteredRes = await readExtensionApprovalsReadOnly(dbPath, { extensionId: 'ext-a' });
      expect(filteredRes).toEqual({
        ok: true,
        approvals: [{ extensionId: 'ext-a', manifestHash: hashA, approvedAt: 1_765_000_001_000 }],
      });
      expect(readdirSync(temp.dir).sort()).toEqual(filesBefore);

      // 2) Concurrent open WAL writer (simulating running bot)
      const liveStore = await SqliteStore.open({ path: dbPath });
      try {
        await liveStore.insertMessage({
          platform: 'sim',
          groupId: 'g-live',
          messageId: 'm-live-1',
          sender: { userId: 'u1', nickname: '测试' },
          timestamp: 1_765_000_003_000,
          segments: [{ type: 'text', text: 'live wal message' }],
          isSelf: false,
        });

        const liveRes = await readExtensionApprovalsReadOnly(dbPath);
        expect(liveRes.ok).toBe(true);
        if (liveRes.ok) {
          expect(liveRes.approvals).toHaveLength(2);
        }
      } finally {
        await liveStore.close();
      }

      // 3) Verify user_version remained 14 and plugs directly into stage A resolveExtensions
      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(readUserVersion(verifyDb)).toBe(14);
      } finally {
        verifyDb.close();
      }

      if (allRes.ok) {
        const yamlRes = parseExtensionsYaml(
          `extensions:\n  - id: ext-a\n    source: path:/virtual/ext-a\n    groups: all\n`,
        );
        const manifestJson = JSON.stringify({
          name: 'ext-a',
          version: '1.0.0',
          description: 'desc',
          tools: [
            {
              name: 'ping',
              description: 'ping',
              parameters: { type: 'object', properties: {} },
              timeoutMs: 1000,
              maxResultBytes: 512,
              maxCallsPerMinute: 2,
            },
          ],
          permissions: { network: 'none', chatContext: { maxMessages: 0 }, fsWrite: false },
          runtime: { kind: 'node', command: 'node', args: ['index.js'] },
        });
        const parsedManifest = parseExtensionManifestJson(manifestJson, { expectedId: 'ext-a' });
        expect(parsedManifest.ok).toBe(true);
        if (parsedManifest.ok) {
          const fakeApprovals = [
            {
              extensionId: 'ext-a',
              manifestHash: parsedManifest.manifestHash,
              approvedAt: 1_765_000_005_000,
            },
          ];
          const resolved = await resolveExtensions({
            platform: 'sim',
            entries: yamlRes.entries,
            listApprovals: toExtensionApprovalsListFn(fakeApprovals),
            readManifest: () => ({
              ok: true,
              manifest: parsedManifest.manifest,
              manifestHash: parsedManifest.manifestHash,
              manifestPath: '/virtual/ext-a/manifest.json',
            }),
          });
          expect(resolved.active).toHaveLength(1);
          expect(resolved.active[0]?.status).toBe('approved');
        }
      }
    } finally {
      temp.cleanup();
    }
  });

  it('returns ok:false without throwing on corrupt, locked, or directory DB targets, and handles empty file', async () => {
    const temp = createTempDir();
    try {
      // 1) Corrupt file
      const corruptDb = path.join(temp.dir, 'corrupt.db');
      writeFileSync(corruptDb, 'not a valid sqlite database payload', 'utf8');
      const corruptRes = await readExtensionApprovalsReadOnly(corruptDb);
      expect(corruptRes.ok).toBe(false);
      if (!corruptRes.ok) {
        expect(corruptRes.reason.length).toBeGreaterThan(0);
      }

      // 2) Directory path at DB location
      const dirAsDb = path.join(temp.dir, 'dir-as-db.db');
      mkdirSync(dirAsDb, { recursive: true });
      const dirRes = await readExtensionApprovalsReadOnly(dirAsDb);
      expect(dirRes.ok).toBe(false);

      // 3) Locked DB (rollback EXCLUSIVE lock)
      const lockedRollbackDb = path.join(temp.dir, 'locked-rollback.db');
      const writerRb = new DatabaseSync(lockedRollbackDb);
      try {
        writerRb.exec(
          'CREATE TABLE extension_approvals (extension_id TEXT, manifest_hash TEXT, approved_at INTEGER);',
        );
        writerRb.exec('BEGIN EXCLUSIVE;');
        const lockedRes = await readExtensionApprovalsReadOnly(lockedRollbackDb, {
          busyTimeoutMs: 20,
        });
        expect(lockedRes.ok).toBe(false);
        writerRb.exec('ROLLBACK;');
      } finally {
        writerRb.close();
      }

      // 4) Locked WAL DB (locking_mode = EXCLUSIVE)
      const lockedWalDb = path.join(temp.dir, 'locked-wal.db');
      const initWal = new DatabaseSync(lockedWalDb);
      initWal.exec('PRAGMA journal_mode = WAL;');
      initWal.close();
      const writerWal = new DatabaseSync(lockedWalDb);
      try {
        writerWal.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
        const lockedWalRes = await readExtensionApprovalsReadOnly(lockedWalDb, {
          busyTimeoutMs: 20,
        });
        expect(lockedWalRes.ok).toBe(false);
        writerWal.exec('ROLLBACK;');
      } finally {
        writerWal.close();
      }

      // 5) Empty 0-byte file
      const emptyDb = path.join(temp.dir, 'empty.db');
      writeFileSync(emptyDb, '', 'utf8');
      const emptyRes = await readExtensionApprovalsReadOnly(emptyDb);
      expect(emptyRes).toEqual({ ok: true, approvals: [] });
    } finally {
      temp.cleanup();
    }
  });
});
