import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../src/config/constants.js';
import { DEFAULT_MIGRATIONS, runMigrations } from '../src/store/migrations.js';
import {
  PRUNE_MESSAGES_SUPPORTED_USER_VERSION,
  PruneMessagesError,
  pruneMessages,
} from '../src/store/prune-messages.js';
import { DataDirLockError, acquireDataDirLock } from '../src/store/data-dir-lock.js';

const CUTOFF = 2_000;

function createTempDir(): { readonly dir: string; readonly cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-prune-messages-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function createMigratedDb(dir: string): string {
  const dbPath = path.join(dir, `${APP_SLUG}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    runMigrations(db, DEFAULT_MIGRATIONS);
  } finally {
    db.close();
  }
  return dbPath;
}

interface MessageRow {
  readonly platform?: string;
  readonly groupId?: string;
  readonly messageId: string;
  readonly senderId?: string;
  readonly timestamp: number;
  readonly text?: string;
  readonly recalled?: boolean;
}

function insertMessage(db: DatabaseSync, row: MessageRow): void {
  db.prepare(
    'INSERT INTO messages (platform, group_id, message_id, sender_id, sender_name, timestamp, segments_json, text_plain, is_self, recalled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
  ).run(
    row.platform ?? 'sim',
    row.groupId ?? 'g1',
    row.messageId,
    row.senderId ?? 'u1',
    row.senderId ?? 'u1',
    row.timestamp,
    '[]',
    row.text ?? '',
    row.recalled === true ? 1 : 0,
  );
}

function insertMedia(
  db: DatabaseSync,
  row: { platform?: string; groupId?: string; messageId: string; hash: string },
): void {
  db.prepare(
    'INSERT INTO message_media (platform, group_id, message_id, segment_index, hash, created_at) VALUES (?, ?, ?, 0, ?, 1)',
  ).run(row.platform ?? 'sim', row.groupId ?? 'g1', row.messageId, row.hash);
}

function insertMediaRecord(db: DatabaseSync, hash: string, localPath = `/tmp/${hash}.bin`): void {
  db.prepare(
    'INSERT INTO media (hash, mime, size, local_path, created_at) VALUES (?, ?, ?, ?, 1)',
  ).run(hash, 'image/png', 3, localPath);
}

function insertNote(
  db: DatabaseSync,
  row: { groupId?: string; userId: string; updatedAt: number; pruned?: number | null },
): void {
  db.prepare(
    'INSERT INTO member_notes (platform, group_id, user_id, note, updated_at, pruned_last_activity_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    'sim',
    row.groupId ?? 'g1',
    row.userId,
    `note-${row.userId}`,
    row.updatedAt,
    row.pruned ?? null,
  );
}

function snapshot(dbPath: string): {
  messages: number;
  mediaLinks: number;
  media: number;
  notes: unknown;
  summary: unknown;
  optout: unknown;
} {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return {
      messages: Number(db.prepare('SELECT COUNT(*) AS cnt FROM messages').get()?.['cnt'] ?? 0),
      mediaLinks: Number(
        db.prepare('SELECT COUNT(*) AS cnt FROM message_media').get()?.['cnt'] ?? 0,
      ),
      media: Number(db.prepare('SELECT COUNT(*) AS cnt FROM media').get()?.['cnt'] ?? 0),
      notes: db
        .prepare(
          'SELECT group_id, user_id, note, updated_at, pruned_last_activity_at FROM member_notes ORDER BY group_id, user_id',
        )
        .all(),
      summary: db.prepare('SELECT summary, covered_until_id FROM group_summaries').all(),
      optout: db.prepare('SELECT user_id FROM memory_optout ORDER BY user_id').all(),
    };
  } finally {
    db.close();
  }
}

function seedCoreData(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    insertMessage(db, { messageId: 'm-old', timestamp: 1_000, text: 'old needle', senderId: 'u1' });
    insertMessage(db, {
      messageId: 'm-recall',
      timestamp: 1_100,
      text: 'recalled needle',
      recalled: true,
      senderId: 'u1',
    });
    insertMessage(db, { messageId: 'm-boundary', timestamp: CUTOFF, text: 'boundary needle' });
    insertMessage(db, { messageId: 'm-new', timestamp: 2_500, text: 'recent needle' });
    insertMedia(db, { messageId: 'm-old', hash: 'h-old' });
    insertMedia(db, { messageId: 'm-new', hash: 'h-new' });
    insertMediaRecord(db, 'h-old');
    insertMediaRecord(db, 'h-new');
    insertNote(db, { userId: 'u1', updatedAt: 100, pruned: 1_500 });
    insertNote(db, { userId: 'u2', updatedAt: 100, pruned: null });
    insertNote(db, { groupId: 'g2', userId: 'u1', updatedAt: 100, pruned: null });
    db.prepare(
      'INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('sim', 'g1', 'keep summary', 1, 100);
    db.prepare(
      'INSERT INTO memory_optout (platform, group_id, user_id, created_at) VALUES (?, ?, ?, ?)',
    ).run('sim', 'g1', 'u2', 100);
  } finally {
    db.close();
  }
}

describe('pruneMessages', () => {
  it('previews counts and rolls back when the confirmation is not accepted', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      seedCoreData(dbPath);
      const before = snapshot(dbPath);

      const seen: { total: number; older: number }[] = [];
      const result = await pruneMessages(dbPath, CUTOFF, (counts) => {
        seen.push({ ...counts });
        return Promise.resolve(false);
      });

      expect(result).toEqual({ status: 'cancelled', counts: { total: 4, older: 2 } });
      expect(seen).toEqual([{ total: 4, older: 2 }]);
      expect(snapshot(dbPath)).toEqual(before);
    } finally {
      temp.cleanup();
    }
  });

  it('returns empty without asking for confirmation when nothing is old enough', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'm-1', timestamp: CUTOFF });
      } finally {
        db.close();
      }

      let asked = false;
      const result = await pruneMessages(dbPath, CUTOFF, () => {
        asked = true;
        return Promise.resolve(true);
      });
      expect(result).toEqual({ status: 'empty', counts: { total: 1, older: 0 } });
      expect(asked).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('deletes old messages, prunes matching media links, keeps unrelated data and updates note activity', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, {
          messageId: 'm-old',
          timestamp: 1_000,
          text: 'old needle',
          senderId: 'u1',
        });
        insertMessage(db, {
          groupId: 'g2',
          messageId: 'm-old',
          timestamp: 1_200,
          text: 'old other group',
          senderId: 'u1',
        });
        insertMessage(db, {
          messageId: 'm-boundary',
          timestamp: CUTOFF,
          text: 'boundary needle',
          senderId: 'u1',
        });
        insertMessage(db, {
          messageId: 'm-new',
          timestamp: 2_500,
          text: 'recent needle',
          senderId: 'u1',
        });
        insertMedia(db, { messageId: 'm-old', hash: 'shared' });
        insertMedia(db, { groupId: 'g2', messageId: 'm-old', hash: 'g2-only' });
        insertMedia(db, { messageId: 'm-new', hash: 'shared' });
        insertMediaRecord(db, 'shared', '/tmp/shared.bin');
        insertMediaRecord(db, 'g2-only', '/tmp/g2.bin');
        insertNote(db, { userId: 'u1', updatedAt: 100, pruned: 1_500 });
        insertNote(db, { userId: 'u3', updatedAt: 100, pruned: null });
        insertMessage(db, { messageId: 'm-u3', timestamp: 1_400, text: 'u3 old', senderId: 'u3' });
        db.prepare(
          'INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at) VALUES (?, ?, ?, ?, ?)',
        ).run('sim', 'g1', 'keep summary', 1, 100);
        db.prepare(
          'INSERT INTO memory_optout (platform, group_id, user_id, created_at) VALUES (?, ?, ?, ?)',
        ).run('sim', 'g1', 'u3', 100);
      } finally {
        db.close();
      }

      const result = await pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true));
      expect(result).toEqual({ status: 'deleted', counts: { total: 5, older: 3 } });

      const after = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          after
            .prepare('SELECT message_id FROM messages ORDER BY message_id')
            .all()
            .map((row) => row['message_id']),
        ).toEqual(['m-boundary', 'm-new']);
        expect(
          after
            .prepare(
              'SELECT group_id, message_id, hash FROM message_media ORDER BY group_id, message_id',
            )
            .all()
            .map(
              (row) =>
                `${String(row['group_id'])}:${String(row['message_id'])}:${String(row['hash'])}`,
            ),
        ).toEqual(['g1:m-new:shared']);
        expect(
          after
            .prepare('SELECT hash FROM media ORDER BY hash')
            .all()
            .map((row) => row['hash']),
        ).toEqual(['g2-only', 'shared']);
        expect(
          after
            .prepare('SELECT COUNT(*) AS cnt FROM messages_fts WHERE messages_fts MATCH ?')
            .get('needle')?.['cnt'],
        ).toBeGreaterThan(0);
        expect(
          after
            .prepare('SELECT COUNT(*) AS cnt FROM messages_fts WHERE messages_fts MATCH ?')
            .get('old')?.['cnt'],
        ).toBe(0);
        expect(
          after
            .prepare(
              'SELECT user_id, note, updated_at, pruned_last_activity_at FROM member_notes ORDER BY user_id',
            )
            .all()
            .map((row) => ({ ...row })),
        ).toEqual([
          { user_id: 'u1', note: 'note-u1', updated_at: 100, pruned_last_activity_at: 1_500 },
          { user_id: 'u3', note: 'note-u3', updated_at: 100, pruned_last_activity_at: 1_400 },
        ]);
        expect(after.prepare('SELECT summary FROM group_summaries').get()).toEqual({
          summary: 'keep summary',
        });
        expect(after.prepare('SELECT user_id FROM memory_optout').get()).toEqual({ user_id: 'u3' });
      } finally {
        after.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rolls back everything when the confirmation throws', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      seedCoreData(dbPath);
      const before = snapshot(dbPath);

      await expect(
        pruneMessages(dbPath, CUTOFF, () => Promise.reject(new Error('confirm failed'))),
      ).rejects.toThrow('confirm failed');
      expect(snapshot(dbPath)).toEqual(before);
    } finally {
      temp.cleanup();
    }
  });

  it('re-checks sidecar files after taking the lock and refuses to delete them', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      seedCoreData(dbPath);
      const sidecar = `${dbPath}-wal`;
      writeFileSync(sidecar, 'keep-me');

      await expect(
        pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true)),
      ).rejects.toBeInstanceOf(PruneMessagesError);
      expect(readFileSync(sidecar, 'utf8')).toBe('keep-me');
      expect(snapshot(dbPath).messages).toBe(4);
    } finally {
      temp.cleanup();
    }
  });

  it('refuses a database held by another process lock', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      seedCoreData(dbPath);
      const lock = await acquireDataDirLock(path.dirname(dbPath), { heartbeatIntervalMs: 0 });
      try {
        await expect(
          pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true)),
        ).rejects.toBeInstanceOf(DataDirLockError);
        expect(snapshot(dbPath).messages).toBe(4);
      } finally {
        await lock.release();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rejects databases that are not at the latest schema or lack core tables/triggers', async () => {
    const temp = createTempDir();
    try {
      const emptyPath = path.join(temp.dir, 'empty.db');
      new DatabaseSync(emptyPath).close();
      await expect(
        pruneMessages(emptyPath, CUTOFF, () => Promise.resolve(true)),
      ).rejects.toBeInstanceOf(PruneMessagesError);

      const missingTriggerPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(missingTriggerPath);
      try {
        db.exec('DROP TRIGGER messages_ad');
      } finally {
        db.close();
      }
      await expect(
        pruneMessages(missingTriggerPath, CUTOFF, () => Promise.resolve(true)),
      ).rejects.toMatchObject({ reason: 'unsupported_database' });

      for (const badVersion of [15, 16, 17, 18, 19, PRUNE_MESSAGES_SUPPORTED_USER_VERSION + 1]) {
        const wrongVerDir = path.join(temp.dir, `bad-ver-${badVersion}`);
        mkdirSync(wrongVerDir, { recursive: true });
        const wrongVerPath = createMigratedDb(wrongVerDir);
        const wrongVerDb = new DatabaseSync(wrongVerPath);
        try {
          wrongVerDb.exec(`PRAGMA user_version = ${badVersion}`);
        } finally {
          wrongVerDb.close();
        }
        await expect(
          pruneMessages(wrongVerPath, CUTOFF, () => Promise.resolve(true)),
        ).rejects.toMatchObject({ reason: 'unsupported_database' });
      }

      const missingGenDir = path.join(temp.dir, 'missing-gen-table');
      mkdirSync(missingGenDir, { recursive: true });
      const missingGenPath = createMigratedDb(missingGenDir);
      const missingGenDb = new DatabaseSync(missingGenPath);
      try {
        missingGenDb.exec('DROP TABLE group_session_generations');
      } finally {
        missingGenDb.close();
      }
      await expect(
        pruneMessages(missingGenPath, CUTOFF, () => Promise.resolve(true)),
      ).rejects.toMatchObject({ reason: 'unsupported_database' });
    } finally {
      temp.cleanup();
    }
  });

  it('requires the messages_ad trigger to belong to messages', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('DROP TRIGGER messages_ad');
        db.exec('CREATE TRIGGER messages_ad AFTER INSERT ON member_notes BEGIN SELECT 1; END');
      } finally {
        db.close();
      }
      await expect(
        pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true)),
      ).rejects.toMatchObject({ reason: 'unsupported_database' });
    } finally {
      temp.cleanup();
    }
  });

  it('treats a safely representable negative cutoff as zero old rows', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'm-1', timestamp: 1_000 });
      } finally {
        db.close();
      }
      let asked = false;
      const result = await pruneMessages(dbPath, -1, () => {
        asked = true;
        return Promise.resolve(true);
      });
      expect(result).toEqual({ status: 'empty', counts: { total: 1, older: 0 } });
      expect(asked).toBe(false);
      expect(snapshot(dbPath).messages).toBe(1);
    } finally {
      temp.cleanup();
    }
  });

  it('keeps media links of in-retention messages that share message_id across groups and platforms', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { groupId: 'g1', messageId: 'same-id', timestamp: 1_000 });
        insertMedia(db, { groupId: 'g1', messageId: 'same-id', hash: 'h-old' });
        insertMediaRecord(db, 'h-old');
        insertMessage(db, { groupId: 'g2', messageId: 'same-id', timestamp: 2_500 });
        insertMessage(db, {
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'same-id',
          timestamp: 2_500,
        });
        insertMedia(db, { groupId: 'g2', messageId: 'same-id', hash: 'h-g2-sim' });
        insertMedia(db, {
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'same-id',
          hash: 'h-g1-qqbot',
        });
        insertMediaRecord(db, 'h-g2-sim');
        insertMediaRecord(db, 'h-g1-qqbot');
      } finally {
        db.close();
      }

      const result = await pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true));
      expect(result).toEqual({ status: 'deleted', counts: { total: 3, older: 1 } });

      const after = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          after
            .prepare(
              'SELECT platform, group_id, message_id, hash FROM message_media ORDER BY platform, group_id',
            )
            .all()
            .map(
              (row) =>
                `${String(row['platform'])}:${String(row['group_id'])}:${String(row['message_id'])}:${String(row['hash'])}`,
            ),
        ).toEqual(['qqbot:g1:same-id:h-g1-qqbot', 'sim:g2:same-id:h-g2-sim']);
        expect(Number(after.prepare('SELECT COUNT(*) AS cnt FROM messages').get()?.['cnt'])).toBe(
          2,
        );
      } finally {
        after.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rolls back note activity and media changes when the final message DELETE aborts', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'm-old', timestamp: 1_000, senderId: 'u1' });
        insertMedia(db, { messageId: 'm-old', hash: 'h-old' });
        insertMediaRecord(db, 'h-old');
        insertNote(db, { userId: 'u1', updatedAt: 100, pruned: null });
        db.exec(
          "CREATE TRIGGER messages_block_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'blocked'); END",
        );
      } finally {
        db.close();
      }

      await expect(pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true))).rejects.toThrow();

      const after = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(Number(after.prepare('SELECT COUNT(*) AS cnt FROM messages').get()?.['cnt'])).toBe(
          1,
        );
        expect(
          Number(after.prepare('SELECT COUNT(*) AS cnt FROM message_media').get()?.['cnt']),
        ).toBe(1);
        expect(
          after.prepare('SELECT pruned_last_activity_at FROM member_notes').get()?.[
            'pruned_last_activity_at'
          ],
        ).toBeNull();
        expect(after.prepare('SELECT hash FROM media').get()).toEqual({ hash: 'h-old' });
      } finally {
        after.close();
      }

      const lock = await acquireDataDirLock(path.dirname(dbPath), { heartbeatIntervalMs: 0 });
      await lock.release();
    } finally {
      temp.cleanup();
    }
  });

  it('keeps group_session_generations intact after pruning old messages', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const seedDb = new DatabaseSync(dbPath);
      try {
        insertMessage(seedDb, { messageId: 'm-old-gen', timestamp: 1_000, senderId: 'u1' });
        insertMessage(seedDb, { messageId: 'm-new-gen', timestamp: 3_000, senderId: 'u1' });
        seedDb
          .prepare(
            `INSERT INTO group_session_generations (platform, group_id, generation, last_reset_message_id, updated_at)
             VALUES ('qqbot', 'g1', 4, 'cmd-new-4', 2_500)`,
          )
          .run();
      } finally {
        seedDb.close();
      }

      const result = await pruneMessages(dbPath, CUTOFF, () => Promise.resolve(true));
      expect(result).toEqual({ status: 'deleted', counts: { total: 2, older: 1 } });

      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const genRow = verifyDb
          .prepare(
            'SELECT generation, last_reset_message_id, updated_at FROM group_session_generations WHERE platform = ? AND group_id = ?',
          )
          .get('qqbot', 'g1');
        expect(genRow).toEqual({
          generation: 4,
          last_reset_message_id: 'cmd-new-4',
          updated_at: 2_500,
        });
      } finally {
        verifyDb.close();
      }
    } finally {
      temp.cleanup();
    }
  });
});
