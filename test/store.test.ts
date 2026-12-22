import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../src/config/index.js';
import {
  DEFAULT_SENDER_NICKNAME,
  deserializeChatMessage,
  serializeChatMessage,
  type ChatMessage,
} from '../src/core/events.js';
import {
  DEFAULT_MIGRATIONS,
  DataDirLockError,
  SqliteStore,
  acquireDataDirLock,
  isProcessAlive,
  readUserVersion,
  runMigrations,
  type Migration,
  type Store,
} from '../src/store/index.js';

function createSampleMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    platform: 'onebot11',
    groupId: 'group-100',
    messageId: 'msg-1',
    sender: {
      userId: 'user-1',
      nickname: '小明',
      card: '群名片-小明',
    },
    timestamp: 1765000000123,
    segments: [
      { type: 'at', userId: 'user-2', name: '小红' },
      { type: 'text', text: '今天天气真好呀 C++ foo-bar' },
      {
        type: 'image',
        url: 'https://example.com/a.jpg',
        file: 'a.jpg',
        subType: 0,
        raw: { type: 'image', data: { file: 'a.jpg', sub_type: 0 } },
      },
    ],
    replyToMessageId: 'msg-0',
    isSelf: false,
    ...overrides,
  };
}

function createTempDbPath(): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-store-`)));
  const dbPath = path.join(dir, 'nested', 'bot.db');
  return {
    dir,
    dbPath,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('SQLite migrations (PRAGMA user_version)', () => {
  it('upgrades from an empty database (version 0 -> latest)', () => {
    const db = new DatabaseSync(':memory:');
    try {
      expect(readUserVersion(db)).toBe(0);

      const result = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(result).toEqual({
        previousVersion: 0,
        currentVersion: 20,
        appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      });
      expect(readUserVersion(db)).toBe(20);

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table') ORDER BY name")
        .all()
        .map((row) => row['name']);
      expect(tables).toContain('messages');
      expect(tables).toContain('media');
      expect(tables).toContain('message_media');
      expect(tables).toContain('stickers');
      expect(tables).toContain('sticker_groups');
      expect(tables).toContain('sticker_tombstones');
      expect(tables).toContain('messages_fts');
      expect(tables).toContain('budget_usage');
      expect(tables).toContain('budget_reservations');
      expect(tables).toContain('group_states');
      expect(tables).toContain('group_session_generations');
      expect(tables).toContain('group_session_resets');
      expect(tables).toContain('daily_send_counts');
      expect(tables).toContain('extension_approvals');
      expect(tables).toContain('embeddings');

      const embeddingColumns = db
        .prepare('PRAGMA table_info(embeddings)')
        .all()
        .map((row) => ({
          name: row['name'],
          type: row['type'],
          notnull: row['notnull'],
          pk: row['pk'],
        }));
      expect(embeddingColumns).toEqual([
        { name: 'id', type: 'INTEGER', notnull: 0, pk: 1 },
        { name: 'platform', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'group_id', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'content_hash', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'content', type: 'TEXT', notnull: 1, pk: 0 },
        { name: 'vector_blob', type: 'BLOB', notnull: 0, pk: 0 },
        { name: 'model', type: 'TEXT', notnull: 0, pk: 0 },
        { name: 'dimensions', type: 'INTEGER', notnull: 0, pk: 0 },
        { name: 'created_at', type: 'INTEGER', notnull: 1, pk: 0 },
        { name: 'updated_at', type: 'INTEGER', notnull: 1, pk: 0 },
      ]);
    } finally {
      db.close();
    }
  });

  it('is idempotent when re-run on an already migrated database', () => {
    const db = new DatabaseSync(':memory:');
    try {
      runMigrations(db, DEFAULT_MIGRATIONS);
      db.prepare(
        `
        INSERT INTO messages (
          platform, group_id, message_id, sender_id, sender_name, timestamp,
          segments_json, text_plain, reply_to, is_self
        ) VALUES ('sim', 'g1', 'm1', 'u1', '小明', 1765000000000, '[]', '保留数据', NULL, 0)
      `,
      ).run();

      const second = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(second).toEqual({
        previousVersion: 20,
        currentVersion: 20,
        appliedVersions: [],
      });

      const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM messages').get();
      expect(countRow?.['cnt']).toBe(1);
    } finally {
      db.close();
    }
  });

  it('executes only missing migrations when database is one version behind', () => {
    const db = new DatabaseSync(':memory:');
    try {
      // First migrate only to version 1 and insert a pre-existing message row
      const firstMigration = DEFAULT_MIGRATIONS[0];
      expect(firstMigration).toBeDefined();
      const v1Result = runMigrations(db, firstMigration ? [firstMigration] : []);
      expect(v1Result).toEqual({
        previousVersion: 0,
        currentVersion: 1,
        appliedVersions: [1],
      });

      db.prepare(
        `
        INSERT INTO messages (
          platform, group_id, message_id, sender_id, sender_name, timestamp,
          segments_json, text_plain, reply_to, is_self
        ) VALUES ('sim', 'g1', 'legacy-1', 'u1', '小红', 1765000000100, '[]', '历史消息需要索引', NULL, 0)
      `,
      ).run();

      const upgradeResult = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(upgradeResult).toEqual({
        previousVersion: 1,
        currentVersion: 20,
        appliedVersions: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      });

      const ftsHit = db
        .prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?')
        .all('"历史消息"');
      expect(ftsHit).toHaveLength(1);

      const row = db
        .prepare(
          'SELECT revision, recalled, recalled_at, recalled_by, has_created FROM messages WHERE message_id = ?',
        )
        .get('legacy-1');
      expect(row).toEqual({
        revision: 1,
        recalled: 0,
        recalled_at: null,
        recalled_by: null,
        has_created: 1,
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a v2 database cleanly to latest and backfills default revision/recalled/has_created columns', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const v1 = DEFAULT_MIGRATIONS[0];
      const v2 = DEFAULT_MIGRATIONS[1];
      expect(v1).toBeDefined();
      expect(v2).toBeDefined();
      const partial = runMigrations(db, v1 && v2 ? [v1, v2] : []);
      expect(partial.currentVersion).toBe(2);

      db.prepare(
        `
        INSERT INTO messages (
          platform, group_id, message_id, sender_id, sender_name, timestamp,
          segments_json, text_plain, reply_to, is_self
        ) VALUES ('sim', 'g1', 'v2-msg', 'u1', '小绿', 1765000000200, '[{"type":"text","text":"旧版本消息"}]', '旧版本消息', NULL, 0)
      `,
      ).run();

      const upgraded = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(upgraded).toEqual({
        previousVersion: 2,
        currentVersion: 20,
        appliedVersions: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      });
      const row = db
        .prepare(
          'SELECT revision, recalled, text_plain, has_created FROM messages WHERE message_id = ?',
        )
        .get('v2-msg');
      expect(row).toEqual({
        revision: 1,
        recalled: 0,
        text_plain: '旧版本消息',
        has_created: 1,
      });
    } finally {
      db.close();
    }
  });

  it('upgrades a v3, v4, and v5 database cleanly to latest and preserves existing rows across reopened SqliteStore', async () => {
    const temp = createTempDbPath();
    try {
      const v3Db = new DatabaseSync(':memory:');
      try {
        const partial = runMigrations(v3Db, DEFAULT_MIGRATIONS.slice(0, 3));
        expect(partial.currentVersion).toBe(3);

        const upgraded = runMigrations(v3Db, DEFAULT_MIGRATIONS);
        expect(upgraded).toEqual({
          previousVersion: 3,
          currentVersion: 20,
          appliedVersions: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
        });

        const tables = v3Db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all()
          .map((row) => row['name']);
        expect(tables).toContain('budget_usage');
        expect(tables).toContain('budget_reservations');
        expect(tables).toContain('group_states');
      } finally {
        v3Db.close();
      }

      // Real v4 file-backed DB upgraded to v5 via SqliteStore.open
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const v4Db = new DatabaseSync(temp.dbPath);
      try {
        const partialV4 = runMigrations(v4Db, DEFAULT_MIGRATIONS.slice(0, 4));
        expect(partialV4.currentVersion).toBe(4);
        v4Db
          .prepare(
            `
            INSERT INTO messages (
              platform, group_id, message_id, sender_id, sender_name, timestamp,
              segments_json, text_plain, reply_to, is_self
            ) VALUES ('sim', 'g-v4', 'old-v4-msg', 'u1', '老用户', 1765000000300, '[{"type":"text","text":"v4已有消息"}]', 'v4已有消息', NULL, 0)
          `,
          )
          .run();
      } finally {
        v4Db.close();
      }

      const upgradedStore = await SqliteStore.open({ path: temp.dbPath });
      try {
        const existingMsg = await upgradedStore.getMessage({
          platform: 'sim',
          groupId: 'g-v4',
          messageId: 'old-v4-msg',
        });
        expect(existingMsg?.segments).toEqual([{ type: 'text', text: 'v4已有消息' }]);
        // Out-of-order recall on upgraded DB writes tombstone cleanly
        await upgradedStore.recallMessage({
          platform: 'sim',
          groupId: 'g-v4',
          messageId: 'pre-recalled-v5',
          recalledAt: 1765000000400,
        });
        const lateInsert = await upgradedStore.insertMessage(
          createSampleMessage({
            platform: 'sim',
            groupId: 'g-v4',
            messageId: 'pre-recalled-v5',
            segments: [{ type: 'text', text: '不能入库的正文' }],
          }),
        );
        expect(lateInsert.inserted).toBe(false);
        expect(await upgradedStore.searchText('不能入库')).toEqual([]);
      } finally {
        await upgradedStore.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('skips earlier versions cleanly with custom migrations and rolls back on failure', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const executed: number[] = [];
      const customV1: Migration = {
        version: 1,
        name: 'v1',
        up(conn) {
          executed.push(1);
          conn.exec('CREATE TABLE t_v1 (id INTEGER PRIMARY KEY)');
        },
      };
      const customV2: Migration = {
        version: 2,
        name: 'v2',
        up(conn) {
          executed.push(2);
          conn.exec('CREATE TABLE t_v2 (id INTEGER PRIMARY KEY)');
        },
      };

      runMigrations(db, [customV1]);
      expect(executed).toEqual([1]);

      const stepResult = runMigrations(db, [customV2, customV1]);
      expect(stepResult).toEqual({
        previousVersion: 1,
        currentVersion: 2,
        appliedVersions: [2],
      });
      expect(executed).toEqual([1, 2]);

      const failingV3: Migration = {
        version: 3,
        name: 'v3_fail',
        up(conn) {
          conn.exec('CREATE TABLE should_rollback (id INTEGER PRIMARY KEY)');
          throw new Error('boom');
        },
      };

      expect(() => runMigrations(db, [customV1, customV2, failingV3])).toThrow('boom');
      expect(readUserVersion(db)).toBe(2);
      const rolledBack = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_rollback'")
        .get();
      expect(rolledBack).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('serializes concurrent migrations so an older connection never downgrades user_version or re-runs applied steps', () => {
    const temp = createTempDbPath();
    try {
      const dbPath = path.join(temp.dir, 'migration-race.db');
      const older = new DatabaseSync(dbPath);
      const newer = new DatabaseSync(dbPath);
      try {
        let newerResult: ReturnType<typeof runMigrations> | undefined;
        const originalExec = older.exec.bind(older);
        let hooked = false;
        older.exec = (sql: string): void => {
          // Simulate a second connection racing to run all migrations right before older acquires the write lock
          if (!hooked && sql === 'BEGIN IMMEDIATE') {
            hooked = true;
            newerResult = runMigrations(newer, DEFAULT_MIGRATIONS);
          }
          originalExec(sql);
        };

        const olderResult = runMigrations(older, DEFAULT_MIGRATIONS.slice(0, 1));
        expect(newerResult).toEqual({
          previousVersion: 0,
          currentVersion: 20,
          appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
        });
        expect(olderResult.appliedVersions).toEqual([]);
        expect(olderResult.currentVersion).toBe(20);
        expect(readUserVersion(newer)).toBe(20);
        expect(readUserVersion(older)).toBe(20);
      } finally {
        older.close();
        newer.close();
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe('SqliteStore on :memory:', () => {
  it('supports idempotent insert, getMessage, chronological recentMessages, FTS5 search, and media upsert', async () => {
    const store = await SqliteStore.open({ path: ':memory:', busyTimeoutMs: 2500 });
    const api: Store = store;

    try {
      expect(store.getBusyTimeoutMs()).toBe(2500);

      const m1 = createSampleMessage({
        messageId: 'm1',
        timestamp: 1765000001000,
      });
      const m2 = createSampleMessage({
        messageId: 'm2',
        timestamp: 1765000002000,
        sender: { userId: 'user-2', nickname: '小红' },
        segments: [{ type: 'text', text: '晚上一起吃火锅吧' }],
        replyToMessageId: undefined,
        isSelf: true,
      });
      const m3 = createSampleMessage({
        messageId: 'm3',
        timestamp: 1765000003000,
        segments: [{ type: 'text', text: '好呀，吃麻辣火锅！' }],
        replyToMessageId: undefined,
      });
      const otherGroupMsg = createSampleMessage({
        groupId: 'group-200',
        messageId: 'm1',
        timestamp: 1765000004000,
        segments: [{ type: 'text', text: '另一个群的火锅' }],
      });

      expect(await api.insertMessage(m1)).toEqual({ inserted: true, status: 'inserted' });
      // Duplicate (platform, groupId, messageId) must be idempotent
      expect(await api.insertMessage(m1)).toEqual({ inserted: false, status: 'duplicate' });
      expect(await api.insertMessage(m2)).toEqual({ inserted: true, status: 'inserted' });
      expect(await api.insertMessage(m3)).toEqual({ inserted: true, status: 'inserted' });
      expect(await api.insertMessage(otherGroupMsg)).toEqual({
        inserted: true,
        status: 'inserted',
      });

      const fetched = await api.getMessage({
        platform: 'onebot11',
        groupId: 'group-100',
        messageId: 'm1',
      });
      expect(fetched).toEqual(m1);

      expect(
        await api.getMessage({
          platform: 'onebot11',
          groupId: 'group-100',
          messageId: 'missing',
        }),
      ).toBeNull();

      // Recent messages returned in chronological order
      const recent2 = await api.recentMessages('group-100', 2);
      expect(recent2.map((m) => m.messageId)).toEqual(['m2', 'm3']);
      expect(await api.recentMessages('group-100', 0)).toEqual([]);

      // FTS5 trigram search (>= 3 chars, punctuation, mixed terms)
      const weatherHits = await api.searchText('天气真');
      expect(weatherHits.map((m) => m.messageId)).toEqual(['m1']);

      const cppHits = await api.searchText('C++ foo-bar');
      expect(cppHits.map((m) => m.messageId)).toEqual(['m1']);

      // Short-term (< 3 chars) fallback + group filter
      const hotpotHits = await api.searchText('火锅', { groupId: 'group-100' });
      expect(hotpotHits).toHaveLength(2);
      expect(hotpotHits.map((m) => m.messageId)).toEqual(['m3', 'm2']);

      // Combined FTS5 >=3 chars + <3 chars term
      const combinedHits = await api.searchText('麻辣火锅 好呀', { groupId: 'group-100' });
      expect(combinedHits.map((m) => m.messageId)).toEqual(['m3']);

      expect(await api.searchText('   ')).toEqual([]);

      // Regression: consistent Unicode case-insensitivity across short (<3) & long (>=3) terms,
      // safe handling of NUL bytes, emoji surrogate pairs, and LIKE metacharacters (% _ \)
      const unicodeMsg = createSampleMessage({
        groupId: 'unicode-search-group',
        messageId: 'u1',
        timestamp: 1765000005000,
        segments: [{ type: 'text', text: 'ÉTUDE 😀😃😄 %_\\"' }],
      });
      const unrelatedMsg = createSampleMessage({
        groupId: 'unicode-search-group',
        messageId: 'u2',
        timestamp: 1765000006000,
        segments: [{ type: 'text', text: 'unrelated' }],
      });
      await api.insertMessage(unicodeMsg);
      await api.insertMessage(unrelatedMsg);

      expect(
        (await api.searchText('ét', { groupId: 'unicode-search-group' })).map((m) => m.messageId),
      ).toEqual(['u1']);
      expect(
        (await api.searchText('étu', { groupId: 'unicode-search-group' })).map((m) => m.messageId),
      ).toEqual(['u1']);
      expect(
        (await api.searchText('étu ét', { groupId: 'unicode-search-group' })).map(
          (m) => m.messageId,
        ),
      ).toEqual(['u1']);
      expect(await api.searchText('\u0000', { groupId: 'unicode-search-group' })).toEqual([]);
      expect(await api.searchText('foo\u0000bar', { groupId: 'unicode-search-group' })).toEqual([]);
      expect(
        (await api.searchText('😀😃', { groupId: 'unicode-search-group' })).map((m) => m.messageId),
      ).toEqual(['u1']);
      expect(
        (await api.searchText('😀😃😄', { groupId: 'unicode-search-group' })).map(
          (m) => m.messageId,
        ),
      ).toEqual(['u1']);
      expect(
        (await api.searchText('%_\\', { groupId: 'unicode-search-group' })).map((m) => m.messageId),
      ).toEqual(['u1']);

      // Media upsert and caption preservation
      const initialMedia = await api.upsertMedia({
        hash: 'sha256-cat',
        mime: 'image/png',
        size: 1024,
        localPath: '/cache/cat.png',
        createdAt: 1765000010000,
      });
      expect(initialMedia).toEqual({
        hash: 'sha256-cat',
        mime: 'image/png',
        size: 1024,
        localPath: '/cache/cat.png',
        caption: null,
        captionModel: null,
        createdAt: 1765000010000,
      });

      const captioned = await api.upsertMedia({
        hash: 'sha256-cat',
        mime: 'image/png',
        size: 1024,
        localPath: '/cache/cat.png',
        caption: '一只橘猫在睡觉',
        captionModel: 'vision-v1',
        createdAt: 1765000099999,
      });
      expect(captioned.caption).toBe('一只橘猫在睡觉');
      expect(captioned.captionModel).toBe('vision-v1');
      // createdAt is preserved on update
      expect(captioned.createdAt).toBe(1765000010000);

      // Updating path without caption preserves existing caption
      const reupserted = await api.upsertMedia({
        hash: 'sha256-cat',
        mime: 'image/png',
        size: 2048,
        localPath: '/cache/cat-v2.png',
      });
      expect(reupserted.size).toBe(2048);
      expect(reupserted.localPath).toBe('/cache/cat-v2.png');
      expect(reupserted.caption).toBe('一只橘猫在睡觉');

      expect(await api.getMedia('sha256-cat')).toEqual(reupserted);
      expect(await api.getMedia('missing')).toBeNull();

      // Embedding cache: SHA-256 content hash, little-endian float32 round-trip, upsert, stub search
      const embeddingContent = '向量检索测试内容';
      const expectedEmbeddingHash = createHash('sha256')
        .update(embeddingContent, 'utf8')
        .digest('hex');
      const firstEmbedding = await api.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'group-100',
        content: embeddingContent,
        vector: new Float32Array([0.5, -1.25, 3.75, 0]),
        model: 'text-embedding-3-small',
        createdAt: 1765000011000,
        updatedAt: 1765000011000,
      });
      expect(firstEmbedding).toEqual({
        id: 1,
        platform: 'onebot11',
        groupId: 'group-100',
        contentHash: expectedEmbeddingHash,
        content: embeddingContent,
        vector: new Float32Array([0.5, -1.25, 3.75, 0]),
        model: 'text-embedding-3-small',
        dimensions: 4,
        createdAt: 1765000011000,
        updatedAt: 1765000011000,
      });
      expect(typeof firstEmbedding.createdAt).toBe('number');
      expect(firstEmbedding.vector).toBeInstanceOf(Float32Array);
      expect(Array.from(firstEmbedding.vector ?? [])).toEqual([0.5, -1.25, 3.75, 0]);
      expect(
        await api.getEmbedding!({
          platform: 'onebot11',
          groupId: 'group-100',
          contentHash: expectedEmbeddingHash,
        }),
      ).toEqual(firstEmbedding);
      expect(
        await api.getEmbedding!({
          platform: 'onebot11',
          groupId: 'group-200',
          contentHash: expectedEmbeddingHash,
        }),
      ).toBeNull();
      expect(
        await api.getEmbedding!({
          platform: 'onebot11',
          groupId: 'group-100',
          contentHash: '0'.repeat(64),
        }),
      ).toBeNull();
      expect(
        await api.searchEmbeddings!({
          platform: 'onebot11',
          groupId: 'group-100',
          queryVector: new Float32Array([1, 2, 3, 4]),
          limit: 5,
        }),
      ).toEqual([firstEmbedding]);
      expect(
        await api.searchEmbeddings!({
          platform: 'onebot11',
          groupId: 'group-100',
          queryVector: new Float32Array([1, 2, 3, 4]),
          minSimilarity: 0.9,
        }),
      ).toEqual([]);

      const updatedEmbedding = await api.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'group-100',
        content: embeddingContent,
        vector: new Float32Array([1.5, -2.5]),
        model: null,
        createdAt: 1765000099999,
        updatedAt: 1765000012000,
      });
      expect(updatedEmbedding).toEqual({
        id: firstEmbedding.id,
        platform: 'onebot11',
        groupId: 'group-100',
        contentHash: expectedEmbeddingHash,
        content: embeddingContent,
        vector: new Float32Array([1.5, -2.5]),
        model: null,
        dimensions: 2,
        createdAt: 1765000011000,
        updatedAt: 1765000012000,
      });

      // Same content in another group is stored independently and cannot be read across groups.
      const otherGroupEmbedding = await api.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'group-200',
        content: embeddingContent,
        vector: new Float32Array([8.5]),
        model: 'text-embedding-3-small',
        createdAt: 1765000013000,
        updatedAt: 1765000013000,
      });
      expect(otherGroupEmbedding.id).not.toBe(firstEmbedding.id);
      expect(otherGroupEmbedding.groupId).toBe('group-200');
      expect(
        await api.getEmbedding!({
          platform: 'onebot11',
          groupId: 'group-100',
          contentHash: expectedEmbeddingHash,
        }),
      ).toEqual(updatedEmbedding);

      await expect(
        api.upsertEmbedding!({
          platform: 'onebot11',
          groupId: 'group-100',
          content: '',
          vector: new Float32Array([1]),
        }),
      ).rejects.toThrow(/content/);
      await expect(
        api.getEmbedding!({
          platform: 'onebot11',
          groupId: 'group-100',
          contentHash: 'short',
        }),
      ).rejects.toThrow(/contentHash/);

      // Official QQ Bot message with omitted sender.nickname must insert and round-trip consistently
      const qqBotWithoutNickname: ChatMessage = {
        platform: 'qqbot',
        groupId: 'qq-group-1',
        messageId: 'qq-msg-no-name',
        sender: {
          userId: 'A1B2C3D4E5F6A1B2C3D4E5F6A1B2C3D4',
        },
        timestamp: 1765000020000,
        segments: [{ type: 'text', text: '无昵称官方消息' }],
        isSelf: false,
      };
      expect(await api.insertMessage(qqBotWithoutNickname)).toEqual({
        inserted: true,
        status: 'inserted',
      });
      const fromDb = await api.getMessage({
        platform: 'qqbot',
        groupId: 'qq-group-1',
        messageId: 'qq-msg-no-name',
      });
      const fromJson = deserializeChatMessage(serializeChatMessage(qqBotWithoutNickname));
      expect(fromDb).not.toBeNull();
      expect(fromDb?.sender.nickname).toBe(DEFAULT_SENDER_NICKNAME);
      expect(fromDb).toEqual(fromJson);
    } finally {
      await api.close();
    }

    await expect(api.getMedia('sha256-cat')).rejects.toThrow('SqliteStore is already closed');
  });
});

describe('SqliteStore on file-backed DB (WAL, concurrent writes, reopen)', () => {
  it('enables WAL, persists across close/reopen, and handles concurrent multi-connection writes', async () => {
    const temp = createTempDbPath();

    try {
      const storeA = await SqliteStore.open({ path: temp.dbPath, busyTimeoutMs: 5000 });
      expect(storeA.getJournalMode().toLowerCase()).toBe('wal');
      expect(storeA.getBusyTimeoutMs()).toBe(5000);

      const storeB = await SqliteStore.open({ path: temp.dbPath, busyTimeoutMs: 5000 });

      const batchA = Array.from({ length: 15 }, (_, index) =>
        storeA.insertMessage(
          createSampleMessage({
            messageId: `a-${index}`,
            timestamp: 1765000100000 + index,
            segments: [{ type: 'text', text: `并发消息A-${index}` }],
          }),
        ),
      );
      const batchB = Array.from({ length: 15 }, (_, index) =>
        storeB.insertMessage(
          createSampleMessage({
            messageId: `b-${index}`,
            timestamp: 1765000200000 + index,
            segments: [{ type: 'text', text: `并发消息B-${index}` }],
          }),
        ),
      );
      const overlap = storeB.insertMessage(
        createSampleMessage({
          messageId: 'a-0',
          timestamp: 1765000100000,
          segments: [{ type: 'text', text: '并发消息A-0' }],
        }),
      );

      const results = await Promise.all([...batchA, ...batchB, overlap]);
      const insertedCount = results.filter((item) => item.inserted).length;
      expect(insertedCount).toBe(30);

      await Promise.all([
        storeA.upsertMedia({
          hash: 'h-shared',
          mime: 'image/jpeg',
          size: 100,
          localPath: '/tmp/1.jpg',
        }),
        storeB.upsertMedia({
          hash: 'h-shared',
          mime: 'image/jpeg',
          size: 200,
          localPath: '/tmp/2.jpg',
          caption: '并发图片',
          captionModel: 'vlm',
        }),
      ]);

      await storeA.close();
      await storeB.close();

      // Reopen the same file DB and verify persistence + FTS5 + idempotency
      const reopened = await SqliteStore.open({ path: temp.dbPath });
      try {
        expect(reopened.getJournalMode().toLowerCase()).toBe('wal');
        const recent = await reopened.recentMessages('group-100', 50);
        expect(recent).toHaveLength(30);
        expect(recent[0]?.messageId).toBe('a-0');
        expect(recent[29]?.messageId).toBe('b-14');

        const ftsHits = await reopened.searchText('并发消息B');
        expect(ftsHits).toHaveLength(15);

        const media = await reopened.getMedia('h-shared');
        expect(media).not.toBeNull();
        expect(media?.caption).toBe('并发图片');
      } finally {
        await reopened.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('handles true multi-thread concurrent writes under WAL + busy_timeout', async () => {
    const temp = createTempDbPath();

    try {
      const mainStore = await SqliteStore.open({ path: temp.dbPath, busyTimeoutMs: 5000 });

      const workerCode = `
        import { parentPort, workerData } from 'node:worker_threads';
        import { DatabaseSync } from 'node:sqlite';

        const db = new DatabaseSync(workerData.dbPath, { timeout: 5000 });
        db.exec('PRAGMA busy_timeout = 5000');
        db.exec('PRAGMA journal_mode = WAL');
        const stmt = db.prepare(\`
          INSERT OR IGNORE INTO messages (
            platform, group_id, message_id, sender_id, sender_name, sender_card,
            timestamp, segments_json, text_plain, reply_to, is_self
          ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, 0)
        \`);

        for (let i = 0; i < 25; i += 1) {
          db.exec('BEGIN IMMEDIATE');
          stmt.run(
            'sim',
            'thread-group',
            'worker-' + i,
            'worker-user',
            '线程写入者',
            1765000300000 + i,
            JSON.stringify([{ type: 'text', text: '线程并发内容-' + i }]),
            '线程并发内容-' + i,
          );
          db.exec('COMMIT');
        }
        db.close();
        parentPort?.postMessage('done');
      `;

      const workerDone = new Promise<void>((resolve, reject) => {
        const worker = new Worker(workerCode, {
          eval: true,
          workerData: { dbPath: temp.dbPath },
        });
        worker.once('message', () => resolve());
        worker.once('error', reject);
        worker.once('exit', (code) => {
          if (code !== 0) {
            reject(new Error(`Worker exited with code ${code}`));
          }
        });
      });

      const mainWrites = Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          mainStore.insertMessage(
            createSampleMessage({
              platform: 'sim',
              groupId: 'thread-group',
              messageId: `main-${i}`,
              timestamp: 1765000400000 + i,
              segments: [{ type: 'text', text: `主线程内容-${i}` }],
            }),
          ),
        ),
      );

      await Promise.all([workerDone, mainWrites]);

      const allMessages = await mainStore.recentMessages('thread-group', 100);
      expect(allMessages).toHaveLength(50);

      const workerFts = await mainStore.searchText('线程并发内容', {
        groupId: 'thread-group',
        limit: 30,
      });
      expect(workerFts).toHaveLength(25);

      await mainStore.close();
    } finally {
      temp.cleanup();
    }
  });

  it('handles barrier-synchronized concurrent first-time WAL opens across worker threads without database locked errors', async () => {
    const temp = createTempDbPath();
    const storeUrl = new URL('../src/store/sqlite-store.ts', import.meta.url).href;
    const tsxImportUrl = import.meta.resolve('tsx');
    const gate = new SharedArrayBuffer(8);

    const workerScript = `
      import { parentPort, workerData } from 'node:worker_threads';
      const { SqliteStore } = await import(workerData.storeUrl);
      const gate = new Int32Array(workerData.gate);
      const failures = [];

      for (let i = 0; i < 30; i += 1) {
        const generation = Atomics.load(gate, 1);
        if (Atomics.add(gate, 0, 1) === 1) {
          Atomics.store(gate, 0, 0);
          Atomics.add(gate, 1, 1);
          Atomics.notify(gate, 1);
        } else {
          Atomics.wait(gate, 1, generation, 3000);
        }

        try {
          const store = await SqliteStore.open({
            path: workerData.dbDir + '/wal-race-' + i + '.db',
            busyTimeoutMs: 5000,
          });
          await store.close();
        } catch (error) {
          failures.push({ iteration: i, message: error instanceof Error ? error.message : String(error) });
        }
      }

      parentPort?.postMessage(failures);
    `;

    try {
      const workerResults = await Promise.all(
        [0, 1].map(
          () =>
            new Promise<Array<{ iteration: number; message: string }>>((resolve, reject) => {
              const worker = new Worker(
                new URL(`data:text/javascript,${encodeURIComponent(workerScript)}`),
                {
                  execArgv: ['--import', tsxImportUrl],
                  workerData: { storeUrl, gate, dbDir: temp.dir },
                },
              );
              worker.once('message', (failures: Array<{ iteration: number; message: string }>) =>
                resolve(failures),
              );
              worker.once('error', reject);
              worker.once('exit', (code) => {
                if (code !== 0) {
                  reject(new Error(`Worker exited with code ${code}`));
                }
              });
            }),
        ),
      );

      expect(workerResults.flat()).toEqual([]);
    } finally {
      temp.cleanup();
    }
  });

  it('supports recall tombstones, prevents resurrection on late duplicate inserts, and removes recalled text from search', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const m1 = createSampleMessage({
        platform: 'sim',
        groupId: 'g-recall',
        messageId: 'm-1',
        segments: [{ type: 'text', text: '绝密撤回测试消息内容' }],
      });
      const m2 = createSampleMessage({
        platform: 'sim',
        groupId: 'g-recall',
        messageId: 'm-2',
        timestamp: 1765000000999,
        segments: [{ type: 'text', text: '正常消息保留' }],
      });

      expect(await store.insertMessage(m1)).toEqual({ inserted: true, status: 'inserted' });
      expect(await store.insertMessage(m2)).toEqual({ inserted: true, status: 'inserted' });
      expect((await store.searchText('绝密撤回')).map((m) => m.messageId)).toEqual(['m-1']);

      const recallResult = await store.recallMessage({
        platform: 'sim',
        groupId: 'g-recall',
        messageId: 'm-1',
        operatorId: 'admin-1',
        recalledAt: 1765000001500,
      });
      expect(recallResult).toEqual({ status: 'recalled', recalled: true });

      const tombstone = await store.getMessage({
        platform: 'sim',
        groupId: 'g-recall',
        messageId: 'm-1',
      });
      expect(tombstone).not.toBeNull();
      expect(tombstone?.messageId).toBe('m-1');
      expect(tombstone?.segments).toEqual([]);
      expect(tombstone?.recalled).toBe(true);
      expect(tombstone?.recalledAt).toBe(1765000001500);
      expect(tombstone?.recalledBy).toBe('admin-1');
      expect(tombstone?.revision).toBe(2);

      // Recalled text must disappear from both FTS5 (>=3 chars) and LIKE (<3 chars) search
      expect(await store.searchText('绝密撤回')).toEqual([]);
      expect(await store.searchText('绝密')).toEqual([]);

      // Re-recalling returns already_recalled idempotently
      expect(
        await store.recallMessage({
          platform: 'sim',
          groupId: 'g-recall',
          messageId: 'm-1',
        }),
      ).toEqual({ status: 'already_recalled', recalled: true });

      // Pre-arrival recall on unseen message creates tombstone and prevents subsequent create from indexing body
      expect(
        await store.recallMessage({
          platform: 'sim',
          groupId: 'g-recall',
          messageId: 'pre-recalled-msg',
          recalledAt: 1765000002000,
        }),
      ).toEqual({ status: 'recalled', recalled: true });
      expect(
        await store.insertMessage(
          createSampleMessage({
            platform: 'sim',
            groupId: 'g-recall',
            messageId: 'pre-recalled-msg',
            segments: [{ type: 'text', text: '绝不能复活的先撤回消息' }],
          }),
        ),
      ).toEqual({ inserted: false, status: 'duplicate' });
      expect(await store.searchText('绝不能复活')).toEqual([]);
      expect(
        (
          await store.getMessage({
            platform: 'sim',
            groupId: 'g-recall',
            messageId: 'pre-recalled-msg',
          })
        )?.recalled,
      ).toBe(true);

      // Late duplicate push must not resurrect content or searchable text
      expect(await store.insertMessage(m1)).toEqual({ inserted: false, status: 'duplicate' });
      const afterDuplicate = await store.getMessage({
        platform: 'sim',
        groupId: 'g-recall',
        messageId: 'm-1',
      });
      expect(afterDuplicate?.segments).toEqual([]);
      expect(afterDuplicate?.recalled).toBe(true);
      expect(await store.searchText('绝密撤回')).toEqual([]);

      // Recent messages keep the tombstone slot in chronological order
      const recent = await store.recentMessages('g-recall', 10);
      expect(recent.map((m) => [m.messageId, m.recalled ?? false])).toEqual([
        ['m-1', true],
        ['pre-recalled-msg', true],
        ['m-2', false],
      ]);
    } finally {
      await store.close();
    }
  });

  it('enforces strictly increasing revision numbers on updateMessage and rejects edits to recalled messages', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const m1 = createSampleMessage({
        platform: 'sim',
        groupId: 'g-edit',
        messageId: 'm-edit-1',
        segments: [{ type: 'text', text: '初始版本正文内容' }],
      });
      await store.insertMessage(m1);

      // Equal or stale revision rejected
      expect(
        await store.updateMessage({
          platform: 'sim',
          groupId: 'g-edit',
          messageId: 'm-edit-1',
          segments: [{ type: 'text', text: '同版本号覆盖尝试' }],
          revision: 1,
        }),
      ).toEqual({ status: 'stale_revision', updated: false, revision: 1 });

      // Strictly higher revision succeeds and updates FTS5
      expect(
        await store.updateMessage({
          platform: 'sim',
          groupId: 'g-edit',
          messageId: 'm-edit-1',
          segments: [{ type: 'text', text: '修订第二版全新文本' }],
          revision: 2,
        }),
      ).toEqual({ status: 'updated', updated: true, revision: 2 });

      const updated = await store.getMessage({
        platform: 'sim',
        groupId: 'g-edit',
        messageId: 'm-edit-1',
      });
      expect(updated?.revision).toBe(2);
      expect(updated?.segments).toEqual([{ type: 'text', text: '修订第二版全新文本' }]);
      expect(await store.searchText('初始版本')).toEqual([]);
      expect((await store.searchText('修订第二版')).map((m) => m.messageId)).toEqual(['m-edit-1']);

      // Lower revision than current is rejected
      expect(
        await store.updateMessage({
          platform: 'sim',
          groupId: 'g-edit',
          messageId: 'm-edit-1',
          segments: [{ type: 'text', text: '乱序旧revision' }],
          revision: 2,
        }),
      ).toEqual({ status: 'stale_revision', updated: false, revision: 2 });

      // Out-of-order edit arriving before message creation persists higher revision and converges identically to ordered flow
      expect(
        await store.updateMessage({
          platform: 'sim',
          groupId: 'g-edit',
          messageId: 'pre-edit-msg',
          segments: [
            { type: 'reply', messageId: 'm-edit-1' },
            { type: 'text', text: '先到编辑版' },
          ],
          revision: 3,
        }),
      ).toEqual({ status: 'updated', updated: true, revision: 3 });

      // Recall blocks subsequent updates even with higher revision
      await store.recallMessage({
        platform: 'sim',
        groupId: 'g-edit',
        messageId: 'm-edit-1',
        operatorId: 'user-1',
        recalledAt: 1765000002000,
      });
      expect(
        await store.updateMessage({
          platform: 'sim',
          groupId: 'g-edit',
          messageId: 'm-edit-1',
          segments: [{ type: 'text', text: '撤回后试图编辑' }],
          revision: 99,
        }),
      ).toEqual({ status: 'recalled', updated: false, revision: 3 });
    } finally {
      await store.close();
    }
  });

  it('b41.25 regressions: ordered vs out-of-order recall/edit convergence, backfill upgrade, reply sync, and MAX_SAFE_INTEGER revision', async () => {
    const orderedStore = await SqliteStore.open({ path: ':memory:' });
    const reorderedStore = await SqliteStore.open({ path: ':memory:' });
    try {
      const baseRecallMsg = createSampleMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-r',
        timestamp: 100,
        segments: [{ type: 'text', text: '已被撤回的正文' }],
      });

      // 1) Ordered recall vs out-of-order recall -> identical final state
      await orderedStore.insertMessage(baseRecallMsg);
      await orderedStore.recallMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-r',
        operatorId: 'op-1',
        recalledAt: 200,
      });

      await reorderedStore.recallMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-r',
        operatorId: 'op-1',
        recalledAt: 200,
      });
      const lateCreate = await reorderedStore.insertMessage(baseRecallMsg);
      expect(lateCreate.inserted).toBe(false);
      expect(await reorderedStore.searchText('已被撤回')).toEqual([]);
      expect(
        await reorderedStore.getMessage({ platform: 'sim', groupId: 'g-conv', messageId: 'msg-r' }),
      ).toEqual(
        await orderedStore.getMessage({ platform: 'sim', groupId: 'g-conv', messageId: 'msg-r' }),
      );

      // 2) Ordered edit vs out-of-order edit + reply target sync -> identical final state
      const baseEditMsg = createSampleMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-e',
        timestamp: 100,
        replyToMessageId: 'target-old',
        segments: [
          { type: 'reply', messageId: 'target-old' },
          { type: 'text', text: '原文' },
        ],
      });
      const editedSegments = [
        { type: 'reply' as const, messageId: 'target-new' },
        { type: 'text' as const, text: '新版正文' },
      ];

      await orderedStore.insertMessage(baseEditMsg);
      await orderedStore.updateMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-e',
        segments: editedSegments,
        revision: 3,
      });

      await reorderedStore.updateMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-e',
        segments: editedSegments,
        revision: 3,
      });
      const lateEditCreate = await reorderedStore.insertMessage(baseEditMsg);
      expect(lateEditCreate.inserted).toBe(true);

      const orderedEdit = await orderedStore.getMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-e',
      });
      const reorderedEdit = await reorderedStore.getMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-e',
      });
      expect(orderedEdit).toEqual(reorderedEdit);
      expect(reorderedEdit?.replyToMessageId).toBe('target-new');
      expect(reorderedEdit?.revision).toBe(3);

      // 3) Backfill snapshot carrying higher revision upgrades content without returning inserted:true
      await orderedStore.insertMessage(
        createSampleMessage({
          platform: 'sim',
          groupId: 'g-conv',
          messageId: 'msg-bf',
          timestamp: 100,
          segments: [{ type: 'text', text: '旧快照' }],
        }),
      );
      const bfUpgrade = await orderedStore.insertMessage(
        createSampleMessage({
          platform: 'sim',
          groupId: 'g-conv',
          messageId: 'msg-bf',
          timestamp: 100,
          revision: 3,
          isHistoryBackfill: true,
          segments: [{ type: 'text', text: '修订版快照' }],
        }),
      );
      expect(bfUpgrade.inserted).toBe(false);
      const bfStored = await orderedStore.getMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-bf',
      });
      expect(bfStored?.revision).toBe(3);
      expect(bfStored?.segments).toEqual([{ type: 'text', text: '修订版快照' }]);

      // 4) Number.MAX_SAFE_INTEGER revision recall clamps cleanly without exceeding JS safe integer
      await orderedStore.insertMessage(
        createSampleMessage({
          platform: 'sim',
          groupId: 'g-conv',
          messageId: 'msg-max-rev',
          revision: Number.MAX_SAFE_INTEGER,
          segments: [{ type: 'text', text: '最大修订' }],
        }),
      );
      await orderedStore.recallMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-max-rev',
        recalledAt: 500,
      });
      const maxRecalled = await orderedStore.getMessage({
        platform: 'sim',
        groupId: 'g-conv',
        messageId: 'msg-max-rev',
      });
      expect(maxRecalled?.recalled).toBe(true);
      expect(maxRecalled?.revision).toBe(Number.MAX_SAFE_INTEGER);
    } finally {
      await orderedStore.close();
      await reorderedStore.close();
    }
  });

  it('b41.32 regression: upgrades v5 DB with orphaned budget reservations and reconciles stale/cross-day while preserving fresh/same-instance', async () => {
    const temp = createTempDbPath();
    try {
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const v5Db = new DatabaseSync(temp.dbPath);
      try {
        const partialV5 = runMigrations(v5Db, DEFAULT_MIGRATIONS.slice(0, 5));
        expect(partialV5.currentVersion).toBe(5);

        // Pre-v6 leftover un-settled reservation (no instance_id column in v5)
        v5Db
          .prepare(
            `
            INSERT INTO budget_reservations (reservation_id, day_key, group_key, reserved_tokens, created_at)
            VALUES ('legacy-res', '2026-12-05', 'sim:g1', 1800, 1000)
          `,
          )
          .run();
        v5Db
          .prepare(
            `
            INSERT INTO budget_usage (day_key, scope_key, used_tokens, reserved_tokens, updated_at)
            VALUES ('2026-12-05', '__global__', 200, 1800, 1000),
                   ('2026-12-05', 'group:sim:g1', 200, 1800, 1000)
          `,
          )
          .run();
      } finally {
        v5Db.close();
      }

      const store = await SqliteStore.open({ path: temp.dbPath });
      try {
        // Same-instance old reservation (must NEVER be reconciled by own instance)
        await store.reserveBudget({
          reservationId: 'same-inst-old',
          dayKey: '2026-12-06',
          groupKey: 'sim:g1',
          tokens: 600,
          globalLimit: 5000,
          groupLimit: 5000,
          timestamp: 1000,
          instanceId: 'inst-current',
        });

        // Foreign fresh reservation (age <= threshold, must be preserved)
        await store.reserveBudget({
          reservationId: 'foreign-fresh',
          dayKey: '2026-12-06',
          groupKey: 'sim:g1',
          tokens: 700,
          globalLimit: 5000,
          groupLimit: 5000,
          timestamp: 150_000,
          instanceId: 'inst-other',
        });

        // Foreign stale reservation on current day
        await store.reserveBudget({
          reservationId: 'foreign-stale',
          dayKey: '2026-12-06',
          groupKey: 'sim:g2',
          tokens: 900,
          globalLimit: 5000,
          groupLimit: 5000,
          timestamp: 20_000,
          instanceId: 'inst-crashed',
        });

        // Reconcile at timestamp=200_000 with staleBeforeTimestamp=80_000 (threshold 120_000)
        const result = await store.reconcileStaleBudgetReservations({
          staleBeforeTimestamp: 80_000,
          excludeInstanceId: 'inst-current',
          timestamp: 200_000,
        });

        expect(result.reconciledCount).toBe(2);
        expect(result.settledTokens).toBe(2700);
        expect([...result.reservationIds].sort()).toEqual(['foreign-stale', 'legacy-res']);

        // Cross-day legacy reservation settled under 2026-12-05
        const snapDec5 = await store.getBudgetUsage('2026-12-05', 'sim:g1');
        expect(snapDec5).toEqual({
          dayKey: '2026-12-05',
          globalUsedTokens: 2000,
          globalReservedTokens: 0,
          groupUsedTokens: 2000,
          groupReservedTokens: 0,
        });

        // 2026-12-06: foreign-stale (900 on g2) settled as used; same-inst-old (600) + foreign-fresh (700) still reserved
        const snapDec6G1 = await store.getBudgetUsage('2026-12-06', 'sim:g1');
        expect(snapDec6G1).toEqual({
          dayKey: '2026-12-06',
          globalUsedTokens: 900,
          globalReservedTokens: 1300,
          groupUsedTokens: 0,
          groupReservedTokens: 1300,
        });
        const snapDec6G2 = await store.getBudgetUsage('2026-12-06', 'sim:g2');
        expect(snapDec6G2.groupUsedTokens).toBe(900);
        expect(snapDec6G2.groupReservedTokens).toBe(0);
      } finally {
        await store.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.33 (item 2a & 6): persists group_states and enforces exclusive dataDir lock with stale takeover', async () => {
    const temp = createTempDbPath();
    try {
      const store = await SqliteStore.open({ path: temp.dbPath });
      try {
        expect(await store.getGroupState({ platform: 'sim', groupId: 'g-state' })).toBeNull();
        await store.upsertGroupState({
          platform: 'sim',
          groupId: 'g-state',
          adminMuted: true,
          sendabilityStatus: 'muted',
          lastSendabilityTimestamp: 1765000001000,
          activityOverride: 'quiet',
          updatedAt: 1765000001500,
        });
        expect(await store.getGroupState({ platform: 'sim', groupId: 'g-state' })).toEqual({
          platform: 'sim',
          groupId: 'g-state',
          adminMuted: true,
          sendabilityStatus: 'muted',
          lastSendabilityTimestamp: 1765000001000,
          activityOverride: 'quiet',
          updatedAt: 1765000001500,
        });
      } finally {
        await store.close();
      }

      // isProcessAlive cross-platform edge cases
      expect(isProcessAlive(0)).toBe(false);
      expect(isProcessAlive(-1)).toBe(false);
      expect(isProcessAlive(1.5)).toBe(false);
      expect(isProcessAlive(process.pid)).toBe(true);

      // Lock conflict & stale lock recovery against a real exited child process PID
      const lockDir = path.join(temp.dir, 'lock-test');
      const lock1 = await acquireDataDirLock(lockDir, { instanceId: 'inst-1', pid: process.pid });
      expect(lock1.staleRecovered).toBe(false);
      expect(existsSync(lock1.lockPath)).toBe(true);

      await expect(
        acquireDataDirLock(lockDir, { instanceId: 'inst-2', pid: process.pid }),
      ).rejects.toThrow(DataDirLockError);

      await lock1.release();
      expect(existsSync(lock1.lockPath)).toBe(false);

      // Spawn a short-lived child process that exits synchronously, then write a stale lock with its dead PID
      const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { encoding: 'utf8' });
      const deadPid = child.pid;
      expect(typeof deadPid).toBe('number');
      writeFileSync(
        lock1.lockPath,
        JSON.stringify({ pid: deadPid, instanceId: 'dead-child', startedAt: 1000 }),
        'utf8',
      );
      const lock3 = await acquireDataDirLock(lockDir, { instanceId: 'inst-3', pid: process.pid });
      expect(lock3.staleRecovered).toBe(true);
      expect(lock3.staleOwner?.pid).toBe(deadPid);
      const onDisk = JSON.parse(readFileSync(lock3.lockPath, 'utf8')) as { instanceId: string };
      expect(onDisk.instanceId).toBe('inst-3');
      await lock3.release();

      // b41.38 #6: PID alive (recycled) + expired mtime -> stale lock reclaimed
      const staleByTimeDir = path.join(temp.dir, 'lock-stale-time');
      mkdirSync(staleByTimeDir, { recursive: true });
      const staleLockPath = path.join(staleByTimeDir, `${APP_SLUG}.lock`);
      writeFileSync(
        staleLockPath,
        JSON.stringify({
          pid: process.pid,
          instanceId: 'recycled-pid-inst',
          startedAt: 1000,
          platform: process.platform,
        }),
        'utf8',
      );
      const oldEpoch = new Date(10_000);
      utimesSync(staleLockPath, oldEpoch, oldEpoch);

      const reclaimedByTime = await acquireDataDirLock(staleByTimeDir, {
        instanceId: 'new-owner-time',
        pid: process.pid,
        now: () => 500_000,
        isPidAlive: () => true,
        getProcessStartTag: () => undefined,
        staleHeartbeatMs: 60_000,
        heartbeatIntervalMs: 0,
      });
      expect(reclaimedByTime.staleRecovered).toBe(true);
      expect(reclaimedByTime.staleOwner?.instanceId).toBe('recycled-pid-inst');
      await reclaimedByTime.release();

      // b41.38 #6: PID alive + mismatched processStartTag -> reclaimed even when mtime is fresh
      writeFileSync(
        staleLockPath,
        JSON.stringify({
          pid: process.pid,
          instanceId: 'tag-mismatch-inst',
          startedAt: 490_000,
          platform: process.platform,
          processStartTag: 'linux:1111',
        }),
        'utf8',
      );
      const reclaimedByTag = await acquireDataDirLock(staleByTimeDir, {
        instanceId: 'new-owner-tag',
        pid: process.pid,
        now: () => 500_000,
        isPidAlive: () => true,
        getProcessStartTag: () => 'linux:2222',
        staleHeartbeatMs: 60_000,
        heartbeatIntervalMs: 0,
      });
      expect(reclaimedByTag.staleRecovered).toBe(true);
      expect(reclaimedByTag.staleOwner?.instanceId).toBe('tag-mismatch-inst');
      await reclaimedByTag.release();

      // b41.38 #6: PID alive + fresh mtime + matching start tag -> refuses with full path, PID, startedAt, and manual delete hint
      const activeLock = await acquireDataDirLock(staleByTimeDir, {
        instanceId: 'active-inst',
        pid: process.pid,
        now: () => 500_000,
        getProcessStartTag: () => 'linux:2222',
        heartbeatIntervalMs: 0,
      });
      // Touch mtime to match injected `now` (500_000) so `nowMs - mtimeMs` is fresh
      const freshTime = new Date(500_000);
      utimesSync(activeLock.lockPath, freshTime, freshTime);

      let caughtConflict: unknown;
      try {
        await acquireDataDirLock(staleByTimeDir, {
          instanceId: 'competing-inst',
          pid: process.pid,
          now: () => 505_000,
          isPidAlive: () => true,
          getProcessStartTag: () => 'linux:2222',
          staleHeartbeatMs: 60_000,
          heartbeatIntervalMs: 0,
        });
      } catch (err) {
        caughtConflict = err;
      }
      expect(caughtConflict).toBeInstanceOf(DataDirLockError);
      const conflictMsg = (caughtConflict as DataDirLockError).message;
      expect(conflictMsg).toContain(activeLock.lockPath);
      expect(conflictMsg).toContain(String(process.pid));
      expect(conflictMsg).toContain('startedAt=');
      expect(conflictMsg).toContain('手工删除该锁文件');
      await activeLock.release();

      // b41.38 #8 & #11: leftover .tmp/.reclaim cleanup + symlink realpath canonicalization
      const realTargetDir = path.join(temp.dir, 'real-lock-target');
      mkdirSync(realTargetDir, { recursive: true });
      const leftoverTmp = path.join(realTargetDir, `.${APP_SLUG}.lock.999999.old.tmp`);
      const leftoverReclaim = path.join(realTargetDir, `${APP_SLUG}.lock.reclaim`);
      writeFileSync(leftoverTmp, 'orphan', 'utf8');
      writeFileSync(leftoverReclaim, 'orphan', 'utf8');
      utimesSync(leftoverTmp, oldEpoch, oldEpoch);
      utimesSync(leftoverReclaim, oldEpoch, oldEpoch);

      const symlinkDir = path.join(temp.dir, 'symlink-lock-target');
      symlinkSync(realTargetDir, symlinkDir);

      const symLock = await acquireDataDirLock(symlinkDir, {
        instanceId: 'sym-inst',
        heartbeatIntervalMs: 0,
      });
      expect(existsSync(leftoverTmp)).toBe(false);
      expect(existsSync(leftoverReclaim)).toBe(false);
      expect(symLock.dataDir).toBe(realTargetDir);
      await expect(
        acquireDataDirLock(realTargetDir, { instanceId: 'direct-inst', heartbeatIntervalMs: 0 }),
      ).rejects.toThrow(realTargetDir);
      await symLock.release();
    } finally {
      temp.cleanup();
    }
  });

  it('b41.61 item 4: migrates cleanly from v7 -> latest and stays idempotent when sender_is_bot already exists at user_version=7', async () => {
    // Part A: clean upgrade from a database created at version 7
    const temp = createTempDbPath();
    try {
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const v7Db = new DatabaseSync(temp.dbPath);
      try {
        const res7 = runMigrations(v7Db, DEFAULT_MIGRATIONS.slice(0, 7));
        expect(res7.currentVersion).toBe(7);
        v7Db
          .prepare(
            `INSERT INTO messages (platform, group_id, message_id, sender_id, sender_name, timestamp, segments_json, text_plain, is_self)
             VALUES ('qqbot', 'g-v7', 'm-v7-1', 'u-v7', 'U7', 1765000000000, '[{"type":"text","text":"v7"}]', 'v7', 0)`,
          )
          .run();
      } finally {
        v7Db.close();
      }

      const upgradedStore = await SqliteStore.open({ path: temp.dbPath });
      try {
        const msgs = await upgradedStore.recentMessages('g-v7', 10, 'qqbot');
        expect(msgs).toHaveLength(1);
        expect(msgs[0]?.sender.isBot).toBeUndefined();
      } finally {
        await upgradedStore.close();
      }

      // Part B: user_version=7 while sender_is_bot column ALREADY exists (e.g., partial/manual schema)
      const dupDb = new DatabaseSync(':memory:');
      try {
        runMigrations(dupDb, DEFAULT_MIGRATIONS.slice(0, 7));
        dupDb.exec('ALTER TABLE messages ADD COLUMN sender_is_bot INTEGER NOT NULL DEFAULT 0');
        dupDb
          .prepare(
            `INSERT INTO messages (platform, group_id, message_id, sender_id, sender_name, timestamp, segments_json, text_plain, is_self, sender_is_bot)
             VALUES ('qqbot', 'g-dup', 'm-dup-1', 'u-bot', 'Bot', 1765000000001, '[{"type":"text","text":"bot"}]', 'bot', 0, 1)`,
          )
          .run();
        expect(readUserVersion(dupDb)).toBe(7);

        const res8 = runMigrations(dupDb, DEFAULT_MIGRATIONS);
        expect(res8).toEqual({
          previousVersion: 7,
          currentVersion: 20,
          appliedVersions: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
        });
        expect(readUserVersion(dupDb)).toBe(20);
        const preserved = dupDb
          .prepare('SELECT sender_is_bot FROM messages WHERE message_id = ?')
          .get('m-dup-1') as { sender_is_bot: number } | undefined;
        expect(preserved?.sender_is_bot).toBe(1);
      } finally {
        dupDb.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.65 final: migrates v8 -> latest idempotently and enforces atomic daily send count slots', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const res8 = runMigrations(db, DEFAULT_MIGRATIONS.slice(0, 8));
      expect(res8.currentVersion).toBe(8);
      const res9 = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(res9).toEqual({
        previousVersion: 8,
        currentVersion: 20,
        appliedVersions: [9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      });
      // Idempotent re-run
      expect(runMigrations(db, DEFAULT_MIGRATIONS).appliedVersions).toEqual([]);
    } finally {
      db.close();
    }

    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      expect(await store.getDailySendCount?.('2026-12-08')).toBe(0);
      const r1 = await store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-08',
        limit: 2,
        timestamp: 1000,
      });
      const r2 = await store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-08',
        limit: 2,
        timestamp: 1001,
      });
      const r3 = await store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-08',
        limit: 2,
        timestamp: 1002,
      });
      expect(r1).toEqual({ allowed: true, sentCount: 1 });
      expect(r2).toEqual({ allowed: true, sentCount: 2 });
      expect(r3).toEqual({ allowed: false, sentCount: 2 });

      await store.refundDailySendSlot?.({ dayKey: '2026-12-08', timestamp: 1003 });
      expect(await store.getDailySendCount?.('2026-12-08')).toBe(1);

      // b41.67 multi-slot atomic reserve, zero-slot no-op, and multi-slot refund
      const m1 = await store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-09',
        limit: 4,
        timestamp: 2000,
        count: 3,
      });
      const mFail = await store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-09',
        limit: 4,
        timestamp: 2001,
        count: 2,
      });
      const mZero = await store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-09',
        limit: 4,
        timestamp: 2002,
        count: 0,
      });
      expect(m1).toEqual({ allowed: true, sentCount: 3 });
      expect(mFail).toEqual({ allowed: false, sentCount: 3 });
      expect(mZero).toEqual({ allowed: true, sentCount: 3 });

      await store.refundDailySendSlot?.({ dayKey: '2026-12-09', timestamp: 2003, count: 2 });
      expect(await store.getDailySendCount?.('2026-12-09')).toBe(1);
      await store.refundDailySendSlot?.({ dayKey: '2026-12-09', timestamp: 2004, count: 5 });
      expect(await store.getDailySendCount?.('2026-12-09')).toBe(0);
    } finally {
      await store.close();
    }

    // Closed store must reject consistently even when count === 0
    await expect(
      store.tryConsumeDailySendSlot?.({
        dayKey: '2026-12-09',
        limit: 4,
        timestamp: 2005,
        count: 0,
      }),
    ).rejects.toThrow('SqliteStore is already closed');
    await expect(
      store.refundDailySendSlot?.({ dayKey: '2026-12-09', timestamp: 2006, count: 0 }),
    ).rejects.toThrow('SqliteStore is already closed');
  });

  it('b41.70: migrates v9 -> latest idempotently, links message_media, and deletes cleaned media records cleanly', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      const res9 = runMigrations(db, DEFAULT_MIGRATIONS.slice(0, 9));
      expect(res9.currentVersion).toBe(9);
      const res10 = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(res10).toEqual({
        previousVersion: 9,
        currentVersion: 20,
        appliedVersions: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
      });
      expect(runMigrations(db, DEFAULT_MIGRATIONS).appliedVersions).toEqual([]);
    } finally {
      db.close();
    }

    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      await store.upsertMedia({
        hash: 'a'.repeat(64),
        mime: 'image/png',
        size: 123,
        localPath: '/tmp/media/aaaa.png',
        caption: '测试图',
        createdAt: 1000,
      });
      await store.linkMessageMedia?.({
        platform: 'qqbot',
        groupId: 'g1',
        messageId: 'm1',
        segmentIndex: 1,
        hash: 'a'.repeat(64),
        createdAt: 1001,
      });

      const linked = await store.getMessageMedia?.({
        platform: 'qqbot',
        groupId: 'g1',
        messageId: 'm1',
      });
      expect(linked?.segmentIndex).toBe(1);
      expect(linked?.hash).toBe('a'.repeat(64));
      expect(linked?.media?.caption).toBe('测试图');

      const all = await store.listMessageMedia?.({
        platform: 'qqbot',
        groupId: 'g1',
        messageId: 'm1',
      });
      expect(all).toHaveLength(1);

      expect(await store.deleteMedia?.('a'.repeat(64))).toBe(true);
      expect(await store.deleteMedia?.('a'.repeat(64))).toBe(false);
      expect(await store.getMedia('a'.repeat(64))).toBeNull();
      expect(
        await store.getMessageMedia?.({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm1',
        }),
      ).toBeNull();
    } finally {
      await store.close();
    }
  });

  it('b41.75: migrates v10 -> latest idempotently while preserving existing messages, media, and message_media', async () => {
    const temp = createTempDbPath();
    try {
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const preDb = new DatabaseSync(temp.dbPath);
      try {
        const res10 = runMigrations(preDb, DEFAULT_MIGRATIONS.slice(0, 10));
        expect(res10.currentVersion).toBe(10);

        preDb
          .prepare(
            `
          INSERT INTO messages (
            platform, group_id, message_id, sender_id, sender_name, timestamp,
            segments_json, text_plain, is_self
          ) VALUES ('qqbot', 'g-v10', 'm-v10', 'u-v10', '老群友', 1765000001000, '[{"type":"text","text":"旧消息"}]', '旧消息', 0)
        `,
          )
          .run();
        preDb
          .prepare(
            `
          INSERT INTO media (
            hash, mime, size, local_path, caption, caption_model, created_at
          ) VALUES (?, 'image/png', 256, '/cache/old.png', '旧图片描述', 'hy4-flash', 1765000001000)
        `,
          )
          .run('b'.repeat(64));
        preDb
          .prepare(
            `
          INSERT INTO message_media (
            platform, group_id, message_id, segment_index, hash, created_at
          ) VALUES ('qqbot', 'g-v10', 'm-v10', 0, ?, 1765000001000)
        `,
          )
          .run('b'.repeat(64));
      } finally {
        preDb.close();
      }

      const upgradedStore = await SqliteStore.open({ path: temp.dbPath });
      try {
        const oldMsg = await upgradedStore.getMessage({
          platform: 'qqbot',
          groupId: 'g-v10',
          messageId: 'm-v10',
        });
        expect(oldMsg?.sender.nickname).toBe('老群友');

        const oldMedia = await upgradedStore.getMedia('b'.repeat(64));
        expect(oldMedia?.caption).toBe('旧图片描述');
        expect(oldMedia?.category).toBeUndefined();

        const oldLink = await upgradedStore.getMessageMedia?.({
          platform: 'qqbot',
          groupId: 'g-v10',
          messageId: 'm-v10',
        });
        expect(oldLink?.hash).toBe('b'.repeat(64));

        // Verify v11/v12 sticker tables and classification columns work on upgraded DB
        const updatedMedia = await upgradedStore.upsertMedia({
          hash: 'b'.repeat(64),
          mime: 'image/png',
          size: 256,
          localPath: '/cache/old.png',
          category: 'sticker',
          emotions: ['happy', 'funny'],
          classificationAttemptedAt: 1765000002000,
        });
        expect(updatedMedia.category).toBe('sticker');
        expect(updatedMedia.emotions).toEqual(['happy', 'funny']);
        expect(updatedMedia.classificationAttemptedAt).toBe(1765000002000);
      } finally {
        await upgradedStore.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.75: getMediaAppearanceStats excludes self, platform-flagged bots, and excludeSenderIds by default', async () => {
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const h = 'c'.repeat(64);
      await store.upsertMedia({
        hash: h,
        mime: 'image/png',
        size: 100,
        localPath: `/cache/${h}.png`,
        createdAt: 1000,
      });

      const msgs: ChatMessage[] = [
        createSampleMessage({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm-self',
          sender: { userId: 'self-bot', nickname: 'Self' },
          isSelf: true,
        }),
        createSampleMessage({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm-bot',
          sender: { userId: 'plat-bot', nickname: 'PlatBot', isBot: true },
          isSelf: false,
        }),
        createSampleMessage({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm-known-bot',
          sender: { userId: 'known-bot-id', nickname: 'KnownBot' },
          isSelf: false,
        }),
        createSampleMessage({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm-human-1',
          sender: { userId: 'human-1', nickname: 'Human1' },
          isSelf: false,
        }),
        createSampleMessage({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm-human-2',
          sender: { userId: 'human-2', nickname: 'Human2' },
          isSelf: false,
        }),
      ];
      for (const msg of msgs) {
        await store.insertMessage(msg);
        await store.linkMessageMedia?.({
          platform: msg.platform,
          groupId: msg.groupId,
          messageId: msg.messageId,
          segmentIndex: 0,
          hash: h,
        });
      }

      expect(
        await store.getMediaAppearanceStats?.(h, {
          excludeBotsAndSelf: true,
          excludeSenderIds: ['known-bot-id'],
        }),
      ).toEqual({
        appearanceCount: 2,
        distinctSenderCount: 2,
      });
    } finally {
      await store.close();
    }
  });

  it('m4-2: migrates v12 -> v13 idempotently and supports extension_approvals CRUD', async () => {
    const temp = createTempDbPath();
    try {
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const v12Db = new DatabaseSync(temp.dbPath);
      try {
        const res12 = runMigrations(v12Db, DEFAULT_MIGRATIONS.slice(0, 12));
        expect(res12.currentVersion).toBe(12);
        v12Db
          .prepare(
            `
          INSERT INTO messages (
            platform, group_id, message_id, sender_id, sender_name, timestamp,
            segments_json, text_plain, is_self
          ) VALUES ('qqbot', 'g-v12', 'm-v12', 'u-v12', '十二号', 1765000003000, '[{"type":"text","text":"v12消息"}]', 'v12消息', 0)
        `,
          )
          .run();

        const res13 = runMigrations(v12Db, DEFAULT_MIGRATIONS);
        expect(res13).toEqual({
          previousVersion: 12,
          currentVersion: 20,
          appliedVersions: [13, 14, 15, 16, 17, 18, 19, 20],
        });
        expect(readUserVersion(v12Db)).toBe(20);
        expect(runMigrations(v12Db, DEFAULT_MIGRATIONS).appliedVersions).toEqual([]);
      } finally {
        v12Db.close();
      }

      const store = await SqliteStore.open({ path: temp.dbPath });
      try {
        const existingMsg = await store.getMessage({
          platform: 'qqbot',
          groupId: 'g-v12',
          messageId: 'm-v12',
        });
        expect(existingMsg?.sender.nickname).toBe('十二号');

        const hash1 = '1'.repeat(64);
        const hash2 = '2'.repeat(64);
        const otherHash = '3'.repeat(64);

        expect(await store.getExtensionApproval('weather', hash1)).toBeNull();
        expect(await store.listExtensionApprovals()).toEqual([]);

        // Record & idempotency on same (id, hash)
        const rec1 = await store.recordExtensionApproval({
          extensionId: 'weather',
          manifestHash: hash1,
          approvedAt: 1765000010000,
        });
        expect(rec1).toEqual({
          extensionId: 'weather',
          manifestHash: hash1,
          approvedAt: 1765000010000,
        });

        const rec1Repeat = await store.recordExtensionApproval({
          extensionId: 'weather',
          manifestHash: hash1,
          approvedAt: 1765000099999,
        });
        expect(rec1Repeat).toEqual(rec1);

        const rec2 = await store.recordExtensionApproval({
          extensionId: 'weather',
          manifestHash: hash2,
          approvedAt: 1765000020000,
        });
        const recOther = await store.recordExtensionApproval({
          extensionId: 'github-ro',
          manifestHash: otherHash,
          approvedAt: 1765000030000,
        });

        expect(await store.getExtensionApproval('weather', hash1)).toEqual(rec1);
        expect(await store.getExtensionApproval('weather', hash2)).toEqual(rec2);
        expect(await store.getExtensionApproval('weather', otherHash)).toBeNull();

        const weatherList = await store.listExtensionApprovals('weather');
        expect(weatherList).toEqual([rec2, rec1]);

        const allList = await store.listExtensionApprovals();
        expect(allList).toEqual([recOther, rec2, rec1]);

        // Revoke removes every hash for the extension id and returns removed count
        expect(await store.revokeExtensionApprovals('weather')).toBe(2);
        expect(await store.revokeExtensionApprovals('weather')).toBe(0);
        expect(await store.listExtensionApprovals('weather')).toEqual([]);
        expect(await store.getExtensionApproval('weather', hash1)).toBeNull();
        expect(await store.listExtensionApprovals()).toEqual([recOther]);

        // Validation guards
        await expect(
          store.recordExtensionApproval({ extensionId: '', manifestHash: hash1, approvedAt: 1 }),
        ).rejects.toThrow(RangeError);
        await expect(
          store.recordExtensionApproval({ extensionId: 'a', manifestHash: '', approvedAt: 1 }),
        ).rejects.toThrow(RangeError);
        await expect(
          store.recordExtensionApproval({
            extensionId: 'a',
            manifestHash: hash1,
            approvedAt: -1,
          }),
        ).rejects.toThrow(RangeError);

        // Untrimmed extensionId / manifestHash must be rejected rather than stored/queried inconsistently
        await expect(
          store.recordExtensionApproval({
            extensionId: ' weather ',
            manifestHash: hash1,
            approvedAt: 1,
          }),
        ).rejects.toThrow(RangeError);
        await expect(
          store.recordExtensionApproval({
            extensionId: 'weather',
            manifestHash: `${hash1} `,
            approvedAt: 1,
          }),
        ).rejects.toThrow(RangeError);
        await expect(store.getExtensionApproval(' github-ro', otherHash)).rejects.toThrow(
          RangeError,
        );
        await expect(store.getExtensionApproval('github-ro', `${otherHash}\n`)).rejects.toThrow(
          RangeError,
        );
        await expect(store.revokeExtensionApprovals('github-ro ')).rejects.toThrow(RangeError);
        await expect(store.listExtensionApprovals(' github-ro')).rejects.toThrow(RangeError);
      } finally {
        await store.close();
      }

      await expect(store.getExtensionApproval('github-ro', '3'.repeat(64))).rejects.toThrow(
        'SqliteStore is already closed',
      );
      await expect(store.listExtensionApprovals()).rejects.toThrow('SqliteStore is already closed');
      await expect(store.revokeExtensionApprovals('github-ro')).rejects.toThrow(
        'SqliteStore is already closed',
      );
    } finally {
      temp.cleanup();
    }
  });

  it('m8-2: upgrades v15 database to v16 with nullable persona_version, preserves legacy nulls, handles duplicates/reopen, blocks non-self injection, and isolates groups', async () => {
    const temp = createTempDbPath();
    const versionA = `sha256:${'a'.repeat(64)}`;
    const versionB = `sha256:${'b'.repeat(64)}`;
    const versionSpoof = `sha256:${'f'.repeat(64)}`;
    try {
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const v15Db = new DatabaseSync(temp.dbPath);
      try {
        const res15 = runMigrations(v15Db, DEFAULT_MIGRATIONS.slice(0, 15));
        expect(res15.currentVersion).toBe(15);
        v15Db
          .prepare(
            `INSERT INTO messages (
              platform, group_id, message_id, sender_id, sender_name, timestamp,
              segments_json, text_plain, is_self
            ) VALUES
              ('qqbot', 'g-a', 'm-legacy-human', 'u1', '甲', 1765000010000, '[{"type":"text","text":"遗留人类消息"}]', '遗留人类消息', 0),
              ('qqbot', 'g-a', 'm-legacy-self', 'bot-1', '旧人设', 1765000011000, '[{"type":"text","text":"遗留机器人自发言"}]', '遗留机器人自发言', 1)`,
          )
          .run();
        v15Db.exec(`
          INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at)
          VALUES ('qqbot', 'g-a', '旧摘要保留', 2, 1765000012000);
        `);

        const upgraded = runMigrations(v15Db, DEFAULT_MIGRATIONS);
        expect(upgraded).toEqual({
          previousVersion: 15,
          currentVersion: 20,
          appliedVersions: [16, 17, 18, 19, 20],
        });
        expect(readUserVersion(v15Db)).toBe(20);
        expect(runMigrations(v15Db, DEFAULT_MIGRATIONS).appliedVersions).toEqual([]);

        const columns = v15Db
          .prepare('PRAGMA table_info(messages)')
          .all()
          .map((row) => ({ name: row['name'], notnull: row['notnull'] }));
        expect(columns).toContainEqual({ name: 'persona_version', notnull: 0 });

        const legacyRows = v15Db
          .prepare(
            'SELECT message_id, is_self, persona_version FROM messages ORDER BY timestamp ASC',
          )
          .all();
        expect(legacyRows).toEqual([
          { message_id: 'm-legacy-human', is_self: 0, persona_version: null },
          { message_id: 'm-legacy-self', is_self: 1, persona_version: null },
        ]);
      } finally {
        v15Db.close();
      }

      const idempotentDb = new DatabaseSync(':memory:');
      try {
        runMigrations(idempotentDb, DEFAULT_MIGRATIONS.slice(0, 15));
        idempotentDb.exec('ALTER TABLE messages ADD COLUMN persona_version TEXT');
        const idemRes = runMigrations(idempotentDb, DEFAULT_MIGRATIONS);
        expect(idemRes).toEqual({
          previousVersion: 15,
          currentVersion: 20,
          appliedVersions: [16, 17, 18, 19, 20],
        });
      } finally {
        idempotentDb.close();
      }

      const store1 = await SqliteStore.open({ path: temp.dbPath });
      const readRawRow = (groupId: string, messageId: string) => {
        const rawDb = new DatabaseSync(temp.dbPath, { readOnly: true });
        try {
          return rawDb
            .prepare(
              'SELECT is_self, persona_version, text_plain, revision FROM messages WHERE platform = ? AND group_id = ? AND message_id = ?',
            )
            .get('qqbot', groupId, messageId);
        } finally {
          rawDb.close();
        }
      };
      try {
        const legacySelf = await store1.getMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-legacy-self',
        });
        expect(legacySelf?.isSelf).toBe(true);
        expect(legacySelf?.personaVersion).toBeUndefined();

        const legacyHuman = await store1.getMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-legacy-human',
        });
        expect(legacyHuman?.isSelf).toBe(false);
        expect(legacyHuman?.personaVersion).toBeUndefined();
        expect((await store1.getGroupSummary({ platform: 'qqbot', groupId: 'g-a' }))?.summary).toBe(
          '旧摘要保留',
        );

        const humanInjected = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-human-spoof',
          sender: { userId: 'u2', nickname: '乙' },
          timestamp: 1765000013000,
          segments: [{ type: 'text', text: '普通人类消息带伪造版本' }],
          isSelf: false,
          personaVersion: versionSpoof,
        });
        expect(humanInjected).toEqual({ inserted: true, status: 'inserted' });
        expect(readRawRow('g-a', 'm-human-spoof')).toEqual({
          is_self: 0,
          persona_version: null,
          text_plain: '普通人类消息带伪造版本',
          revision: 1,
        });

        const humanDupSpoof = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-human-spoof',
          sender: { userId: 'u2', nickname: '乙' },
          timestamp: 1765000013000,
          segments: [{ type: 'text', text: '普通人类消息带伪造版本' }],
          isSelf: true,
          personaVersion: versionSpoof,
        });
        expect(humanDupSpoof).toEqual({ inserted: false, status: 'duplicate' });
        expect(readRawRow('g-a', 'm-human-spoof')).toEqual({
          is_self: 0,
          persona_version: null,
          text_plain: '普通人类消息带伪造版本',
          revision: 1,
        });

        const humanRevSpoof = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-human-spoof',
          sender: { userId: 'u2', nickname: '乙' },
          timestamp: 1765000013000,
          segments: [{ type: 'text', text: '普通人类消息改版' }],
          isSelf: true,
          revision: 2,
          personaVersion: versionSpoof,
        });
        expect(humanRevSpoof).toEqual({
          inserted: false,
          status: 'duplicate',
          updated: true,
          revision: 2,
        });
        expect(
          (
            await store1.getMessage({
              platform: 'qqbot',
              groupId: 'g-a',
              messageId: 'm-human-spoof',
            })
          )?.personaVersion,
        ).toBeUndefined();
        expect(readRawRow('g-a', 'm-human-spoof')).toEqual({
          is_self: 0,
          persona_version: null,
          text_plain: '普通人类消息改版',
          revision: 2,
        });

        const selfV1 = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-shared-id',
          sender: { userId: 'bot-1', nickname: '阿橘' },
          timestamp: 1765000014000,
          segments: [{ type: 'text', text: 'A群v1自发言检索词' }],
          isSelf: true,
          personaVersion: versionA,
        });
        expect(selfV1).toEqual({ inserted: true, status: 'inserted' });

        const selfV1DupOther = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-shared-id',
          sender: { userId: 'bot-1', nickname: '小满' },
          timestamp: 1765000014000,
          segments: [{ type: 'text', text: 'A群v1自发言检索词' }],
          isSelf: true,
          personaVersion: versionB,
        });
        expect(selfV1DupOther).toEqual({ inserted: false, status: 'duplicate' });
        expect(
          (
            await store1.getMessage({
              platform: 'qqbot',
              groupId: 'g-a',
              messageId: 'm-self-shared-id',
            })
          )?.personaVersion,
        ).toBe(versionA);

        const selfRev2Other = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-shared-id',
          sender: { userId: 'bot-1', nickname: '小满' },
          timestamp: 1765000014000,
          segments: [{ type: 'text', text: 'A群v1自发言检索词更新版' }],
          isSelf: true,
          revision: 2,
          personaVersion: versionB,
        });
        expect(selfRev2Other).toEqual({
          inserted: false,
          status: 'duplicate',
          updated: true,
          revision: 2,
        });
        const selfAfterRev2 = await store1.getMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-shared-id',
        });
        expect(selfAfterRev2?.personaVersion).toBe(versionA);
        expect(selfAfterRev2?.revision).toBe(2);
        expect(selfAfterRev2?.segments).toEqual([
          { type: 'text', text: 'A群v1自发言检索词更新版' },
        ]);
        expect(readRawRow('g-a', 'm-self-shared-id')).toEqual({
          is_self: 1,
          persona_version: versionA,
          text_plain: 'A群v1自发言检索词更新版',
          revision: 2,
        });

        await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-echo-first',
          sender: { userId: 'bot-1', nickname: '阿橘' },
          timestamp: 1765000015000,
          segments: [{ type: 'text', text: '先回显后确认' }],
          isSelf: true,
        });
        const mergedDup = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-echo-first',
          sender: { userId: 'bot-1', nickname: '阿橘' },
          timestamp: 1765000015000,
          segments: [{ type: 'text', text: '先回显后确认' }],
          isSelf: true,
          personaVersion: versionA,
        });
        expect(mergedDup).toEqual({ inserted: false, status: 'duplicate' });
        expect(
          (
            await store1.getMessage({
              platform: 'qqbot',
              groupId: 'g-a',
              messageId: 'm-self-echo-first',
            })
          )?.personaVersion,
        ).toBe(versionA);

        await store1.updateMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-placeholder',
          segments: [{ type: 'text', text: '乱序占位更新' }],
          revision: 2,
          timestamp: 1765000015500,
        });
        const mergedPlaceholder = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-placeholder',
          sender: { userId: 'bot-1', nickname: '小满' },
          timestamp: 1765000015500,
          segments: [{ type: 'text', text: '乱序占位初始' }],
          isSelf: true,
          personaVersion: versionB,
        });
        expect(mergedPlaceholder).toEqual({ inserted: true, status: 'inserted' });
        expect(
          (
            await store1.getMessage({
              platform: 'qqbot',
              groupId: 'g-a',
              messageId: 'm-self-placeholder',
            })
          )?.personaVersion,
        ).toBe(versionB);

        await store1.updateMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-placeholder-rev1',
          segments: [{ type: 'text', text: '乱序占位同版更新' }],
          revision: 1,
          timestamp: 1765000015600,
        });
        const mergedPlaceholderRev1 = await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-placeholder-rev1',
          sender: { userId: 'bot-1', nickname: '阿橘' },
          timestamp: 1765000015600,
          segments: [{ type: 'text', text: '乱序占位同版初始' }],
          isSelf: true,
          revision: 1,
          personaVersion: versionA,
        });
        expect(mergedPlaceholderRev1).toEqual({ inserted: true, status: 'inserted' });
        const readPlaceholderRev1 = await store1.getMessage({
          platform: 'qqbot',
          groupId: 'g-a',
          messageId: 'm-self-placeholder-rev1',
        });
        expect(readPlaceholderRev1?.isSelf).toBe(true);
        expect(readPlaceholderRev1?.personaVersion).toBe(versionA);
        expect(readPlaceholderRev1?.segments).toEqual([{ type: 'text', text: '乱序占位同版更新' }]);

        await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-b',
          messageId: 'm-self-shared-id',
          sender: { userId: 'bot-1', nickname: '小满' },
          timestamp: 1765000016000,
          segments: [{ type: 'text', text: 'B群v2自发言检索词' }],
          isSelf: true,
          personaVersion: versionB,
        });

        await store1.insertMessage({
          platform: 'qqbot',
          groupId: 'g-b',
          messageId: 'm-self-blank-version',
          sender: { userId: 'bot-1', nickname: '小满' },
          timestamp: 1765000016500,
          segments: [{ type: 'text', text: '空白版本不落库' }],
          isSelf: true,
          personaVersion: '   ',
        });
      } finally {
        await store1.close();
      }

      const rawCheckDb = new DatabaseSync(temp.dbPath, { readOnly: true });
      try {
        const humanRow = rawCheckDb
          .prepare('SELECT is_self, persona_version FROM messages WHERE message_id = ?')
          .get('m-human-spoof');
        expect(humanRow).toEqual({ is_self: 0, persona_version: null });
        const blankRow = rawCheckDb
          .prepare('SELECT is_self, persona_version FROM messages WHERE message_id = ?')
          .get('m-self-blank-version');
        expect(blankRow).toEqual({ is_self: 1, persona_version: null });
      } finally {
        rawCheckDb.close();
      }

      const store2 = await SqliteStore.open({ path: temp.dbPath });
      try {
        const recentA = await store2.recentMessages('g-a', 20, 'qqbot');
        expect(
          recentA.map((m) => ({
            id: m.messageId,
            isSelf: m.isSelf,
            personaVersion: m.personaVersion,
          })),
        ).toEqual([
          { id: 'm-legacy-human', isSelf: false, personaVersion: undefined },
          { id: 'm-legacy-self', isSelf: true, personaVersion: undefined },
          { id: 'm-human-spoof', isSelf: false, personaVersion: undefined },
          { id: 'm-self-shared-id', isSelf: true, personaVersion: versionA },
          { id: 'm-self-echo-first', isSelf: true, personaVersion: versionA },
          { id: 'm-self-placeholder', isSelf: true, personaVersion: versionB },
          { id: 'm-self-placeholder-rev1', isSelf: true, personaVersion: versionA },
        ]);

        const recentB = await store2.recentMessages('g-b', 20, 'qqbot');
        expect(
          recentB.map((m) => ({
            id: m.messageId,
            isSelf: m.isSelf,
            personaVersion: m.personaVersion,
          })),
        ).toEqual([
          { id: 'm-self-shared-id', isSelf: true, personaVersion: versionB },
          { id: 'm-self-blank-version', isSelf: true, personaVersion: undefined },
        ]);

        const searchA = await store2.searchText('A群v1自发言检索词更新版', {
          platform: 'qqbot',
          groupId: 'g-a',
        });
        expect(searchA).toHaveLength(1);
        expect(searchA[0]?.personaVersion).toBe(versionA);
        expect(searchA[0]?.segments).toEqual([{ type: 'text', text: 'A群v1自发言检索词更新版' }]);

        const searchB = await store2.searchText('B群v2自发言检索词', {
          platform: 'qqbot',
          groupId: 'g-b',
        });
        expect(searchB).toHaveLength(1);
        expect(searchB[0]?.personaVersion).toBe(versionB);

        const afterA = await store2.listMessagesAfter('qqbot', 'g-a', 0, 20);
        expect(afterA.find((m) => m.messageId === 'm-legacy-self')?.personaVersion).toBeUndefined();
        expect(afterA.find((m) => m.messageId === 'm-self-shared-id')?.personaVersion).toBe(
          versionA,
        );
        expect(afterA.find((m) => m.messageId === 'm-human-spoof')?.personaVersion).toBeUndefined();
      } finally {
        await store2.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('m8-3: upgrades v16 to v17 with per-group session generations, preserves legacy 0 and group_states/memory, isolates same-timestamp and late self messages, handles out-of-order placeholders/duplicates, and persists across reopen', async () => {
    const temp = createTempDbPath();
    const sharedTimestamp = 1_765_000_050_000;
    const versionAlpha = `sha256:${'a'.repeat(64)}`;
    try {
      mkdirSync(path.dirname(temp.dbPath), { recursive: true });
      const v16Db = new DatabaseSync(temp.dbPath);
      try {
        const v16Res = runMigrations(v16Db, DEFAULT_MIGRATIONS.slice(0, 16));
        expect(v16Res.currentVersion).toBe(16);
        v16Db
          .prepare(
            `INSERT INTO messages (
              platform, group_id, message_id, sender_id, sender_name, timestamp,
              segments_json, text_plain, is_self, persona_version
            ) VALUES
              ('qqbot', 'group-a', 'legacy-a-human', 'user-1', '甲', ?, '[{"type":"text","text":"旧库遗留人类消息"}]', '旧库遗留人类消息', 0, NULL),
              ('qqbot', 'group-a', 'legacy-a-self', 'bot-1', '小橘', ?, '[{"type":"text","text":"旧库遗留自发言"}]', '旧库遗留自发言', 1, ?),
              ('qqbot', 'group-b', 'legacy-b-human', 'user-2', '乙', ?, '[{"type":"text","text":"B群遗留消息"}]', 'B群遗留消息', 0, NULL)`,
          )
          .run(
            sharedTimestamp - 2_000,
            sharedTimestamp - 1_000,
            versionAlpha,
            sharedTimestamp - 1_500,
          );
        v16Db.exec(`
          INSERT INTO group_states (platform, group_id, admin_muted, sendability_status, last_sendability_timestamp, activity_override, updated_at)
          VALUES ('qqbot', 'group-a', 1, 'muted', 1765000040000, 'quiet', 1765000040000);
          INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at)
          VALUES ('qqbot', 'group-a', '长期摘要保留', 2, 1765000041000);
          INSERT INTO member_notes (platform, group_id, user_id, note, updated_at)
          VALUES ('qqbot', 'group-a', 'user-1', '成员备注保留', 1765000041000);
          INSERT INTO memory_optout (platform, group_id, user_id, created_at)
          VALUES ('qqbot', 'group-a', 'user-optout', 1765000041000);
          INSERT INTO daily_send_counts (day_key, sent_count, updated_at)
          VALUES ('2026-12-16', 12, 1765000041000);
        `);

        const upgraded = runMigrations(v16Db, DEFAULT_MIGRATIONS);
        expect(upgraded).toEqual({
          previousVersion: 16,
          currentVersion: 20,
          appliedVersions: [17, 18, 19, 20],
        });
        expect(readUserVersion(v16Db)).toBe(20);
        expect(runMigrations(v16Db, DEFAULT_MIGRATIONS).appliedVersions).toEqual([]);

        const legacyRows = v16Db
          .prepare('SELECT message_id, session_generation FROM messages ORDER BY timestamp ASC')
          .all();
        expect(legacyRows).toEqual([
          { message_id: 'legacy-a-human', session_generation: 0 },
          { message_id: 'legacy-b-human', session_generation: 0 },
          { message_id: 'legacy-a-self', session_generation: 0 },
        ]);
      } finally {
        v16Db.close();
      }

      const partialDb = new DatabaseSync(':memory:');
      try {
        runMigrations(partialDb, DEFAULT_MIGRATIONS.slice(0, 16));
        partialDb.exec(
          'ALTER TABLE messages ADD COLUMN session_generation INTEGER NOT NULL DEFAULT 0',
        );
        const partialRes = runMigrations(partialDb, DEFAULT_MIGRATIONS);
        expect(partialRes).toEqual({
          previousVersion: 16,
          currentVersion: 20,
          appliedVersions: [17, 18, 19, 20],
        });
      } finally {
        partialDb.close();
      }

      const storeFirst = await SqliteStore.open({ path: temp.dbPath });
      try {
        expect(
          await storeFirst.getGroupSessionGeneration({ platform: 'qqbot', groupId: 'group-a' }),
        ).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          generation: 0,
          lastResetMessageId: null,
          updatedAt: null,
        });

        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'same-ts-gen0',
          sender: { userId: 'user-1', nickname: '甲' },
          timestamp: sharedTimestamp,
          segments: [{ type: 'text', text: '同时戳旧代消息' }],
          isSelf: false,
          sessionGeneration: 99,
        });
        await storeFirst.insertMessage({
          platform: 'sim',
          groupId: 'group-a',
          messageId: 'sim-group-a-msg',
          sender: { userId: 'user-1', nickname: '甲' },
          timestamp: sharedTimestamp,
          segments: [{ type: 'text', text: '跨平台同名群消息' }],
          isSelf: false,
        });

        await storeFirst.updateMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'ooo-update-before-reset',
          segments: [{ type: 'text', text: '旧代乱序更新占位' }],
          revision: 2,
          timestamp: sharedTimestamp,
        });
        await storeFirst.recallMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'ooo-recall-before-reset',
          recalledAt: sharedTimestamp,
        });

        const resetFirst = await storeFirst.resetGroupSession({
          platform: 'qqbot',
          groupId: 'group-a',
          resetMessageId: 'cmd-new-1',
          updatedAt: sharedTimestamp + 10,
        });
        expect(resetFirst).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          previousGeneration: 0,
          generation: 1,
          advanced: true,
          lastResetMessageId: 'cmd-new-1',
          updatedAt: sharedTimestamp + 10,
        });

        const resetDuplicate = await storeFirst.resetGroupSession({
          platform: 'qqbot',
          groupId: 'group-a',
          resetMessageId: 'cmd-new-1',
          updatedAt: sharedTimestamp + 20,
        });
        expect(resetDuplicate).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          previousGeneration: 1,
          generation: 1,
          advanced: false,
          lastResetMessageId: 'cmd-new-1',
          updatedAt: sharedTimestamp + 10,
        });

        expect(
          (await storeFirst.getGroupSessionGeneration({ platform: 'qqbot', groupId: 'group-b' }))
            .generation,
        ).toBe(0);
        expect(
          (await storeFirst.getGroupSessionGeneration({ platform: 'sim', groupId: 'group-a' }))
            .generation,
        ).toBe(0);

        await storeFirst.upsertGroupState({
          platform: 'qqbot',
          groupId: 'group-a',
          adminMuted: false,
          sendabilityStatus: 'sendable',
          lastSendabilityTimestamp: sharedTimestamp + 30,
          activityOverride: 'lively',
          updatedAt: sharedTimestamp + 30,
        });
        expect(
          await storeFirst.getGroupSessionGeneration({ platform: 'qqbot', groupId: 'group-a' }),
        ).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          generation: 1,
          lastResetMessageId: 'cmd-new-1',
          updatedAt: sharedTimestamp + 10,
        });

        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'same-ts-gen1',
          sender: { userId: 'user-1', nickname: '甲' },
          timestamp: sharedTimestamp,
          segments: [{ type: 'text', text: '同时戳新代消息' }],
          isSelf: false,
          sessionGeneration: 0,
        });

        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'late-self-gen0',
          sender: { userId: 'bot-1', nickname: '小橘' },
          timestamp: sharedTimestamp + 50,
          segments: [{ type: 'text', text: '旧回合迟到确认自发言' }],
          isSelf: true,
          personaVersion: versionAlpha,
          sessionGeneration: 0,
        });
        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'late-self-gen0',
          sender: { userId: 'bot-1', nickname: '小橘' },
          timestamp: sharedTimestamp + 50,
          segments: [{ type: 'text', text: '旧回合迟到确认自发言改版' }],
          isSelf: true,
          revision: 2,
          sessionGeneration: 1,
        });

        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'echo-first-late-self',
          sender: { userId: 'bot-1', nickname: '小橘' },
          timestamp: sharedTimestamp + 60,
          segments: [{ type: 'text', text: '先回显后迟到确认' }],
          isSelf: true,
        });
        expect(
          (
            await storeFirst.getMessageInSession({
              platform: 'qqbot',
              groupId: 'group-a',
              messageId: 'echo-first-late-self',
            })
          )?.messageId,
        ).toBe('echo-first-late-self');
        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'echo-first-late-self',
          sender: { userId: 'bot-1', nickname: '小橘' },
          timestamp: sharedTimestamp + 60,
          segments: [{ type: 'text', text: '先回显后迟到确认' }],
          isSelf: true,
          personaVersion: versionAlpha,
          sessionGeneration: 0,
        });

        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'ooo-update-before-reset',
          sender: { userId: 'user-1', nickname: '甲' },
          timestamp: sharedTimestamp,
          segments: [{ type: 'text', text: '旧代乱序补齐初始' }],
          isSelf: false,
          revision: 1,
        });
        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'ooo-recall-before-reset',
          sender: { userId: 'user-1', nickname: '甲' },
          timestamp: sharedTimestamp,
          segments: [{ type: 'text', text: '旧代撤回后补齐' }],
          isSelf: false,
        });

        await storeFirst.updateMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'ooo-self-placeholder-after-reset',
          segments: [{ type: 'text', text: '新代占位旧代自发确认' }],
          revision: 2,
          timestamp: sharedTimestamp + 70,
        });
        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'ooo-self-placeholder-after-reset',
          sender: { userId: 'bot-1', nickname: '小橘' },
          timestamp: sharedTimestamp + 70,
          segments: [{ type: 'text', text: '新代占位旧代自发初始' }],
          isSelf: true,
          personaVersion: versionAlpha,
          sessionGeneration: 0,
        });

        await storeFirst.insertMessage({
          platform: 'qqbot',
          groupId: 'group-a',
          messageId: 'gen1-self-current',
          sender: { userId: 'bot-1', nickname: '小橘' },
          timestamp: sharedTimestamp + 80,
          segments: [{ type: 'text', text: '本代正常自发言' }],
          isSelf: true,
          personaVersion: versionAlpha,
        });

        const gen1Recent = await storeFirst.recentMessagesInSession({
          platform: 'qqbot',
          groupId: 'group-a',
          limit: 20,
        });
        expect(gen1Recent.map((item) => item.messageId)).toEqual([
          'same-ts-gen1',
          'gen1-self-current',
        ]);
        expect(gen1Recent.every((item) => item.sessionGeneration === 1)).toBe(true);

        expect(
          await storeFirst.getMessageInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'same-ts-gen0',
          }),
        ).toBeNull();
        expect(
          await storeFirst.getMessageInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'late-self-gen0',
          }),
        ).toBeNull();
        expect(
          await storeFirst.getMessageInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'echo-first-late-self',
          }),
        ).toBeNull();
        expect(
          await storeFirst.getMessageInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'ooo-update-before-reset',
          }),
        ).toBeNull();
        expect(
          await storeFirst.getMessageInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'ooo-self-placeholder-after-reset',
          }),
        ).toBeNull();
        expect(
          (
            await storeFirst.getMessageInSession({
              platform: 'qqbot',
              groupId: 'group-a',
              messageId: 'same-ts-gen1',
            })
          )?.sessionGeneration,
        ).toBe(1);

        const gen0Recent = await storeFirst.recentMessagesInSession({
          platform: 'qqbot',
          groupId: 'group-a',
          limit: 20,
          sessionGeneration: 0,
        });
        expect(gen0Recent.map((item) => item.messageId)).toEqual([
          'legacy-a-human',
          'legacy-a-self',
          'same-ts-gen0',
          'ooo-update-before-reset',
          'ooo-recall-before-reset',
          'late-self-gen0',
          'echo-first-late-self',
          'ooo-self-placeholder-after-reset',
        ]);
        expect(
          (
            await storeFirst.getMessageInSession({
              platform: 'qqbot',
              groupId: 'group-a',
              messageId: 'echo-first-late-self',
              sessionGeneration: 0,
            })
          )?.personaVersion,
        ).toBe(versionAlpha);

        const resetSecond = await storeFirst.resetGroupSession({
          platform: 'qqbot',
          groupId: 'group-a',
          resetMessageId: 'cmd-new-2',
          updatedAt: sharedTimestamp + 200,
        });
        expect(resetSecond).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          previousGeneration: 1,
          generation: 2,
          advanced: true,
          lastResetMessageId: 'cmd-new-2',
          updatedAt: sharedTimestamp + 200,
        });

        const replayOldReset = await storeFirst.resetGroupSession({
          platform: 'qqbot',
          groupId: 'group-a',
          resetMessageId: 'cmd-new-1',
          updatedAt: sharedTimestamp + 250,
        });
        expect(replayOldReset).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          previousGeneration: 2,
          generation: 2,
          advanced: false,
          lastResetMessageId: 'cmd-new-2',
          updatedAt: sharedTimestamp + 200,
        });

        await expect(
          storeFirst.resetGroupSession({
            platform: 'qqbot',
            groupId: 'group-a',
            resetMessageId: '   ',
          }),
        ).rejects.toThrow(RangeError);
        await expect(
          storeFirst.recentMessagesInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            limit: -1,
          }),
        ).rejects.toThrow(RangeError);
        await expect(
          storeFirst.getMessageInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'same-ts-gen1',
            sessionGeneration: -1,
          }),
        ).rejects.toThrow(RangeError);
        await expect(
          storeFirst.insertMessage({
            platform: 'qqbot',
            groupId: 'group-a',
            messageId: 'bad-self-gen',
            sender: { userId: 'bot-1', nickname: '小橘' },
            timestamp: sharedTimestamp + 300,
            segments: [{ type: 'text', text: '非法代次' }],
            isSelf: true,
            sessionGeneration: -1,
          }),
        ).rejects.toThrow(RangeError);
      } finally {
        await storeFirst.close();
      }

      const storeReopened = await SqliteStore.open({ path: temp.dbPath });
      try {
        expect(
          await storeReopened.getGroupSessionGeneration({ platform: 'qqbot', groupId: 'group-a' }),
        ).toEqual({
          platform: 'qqbot',
          groupId: 'group-a',
          generation: 2,
          lastResetMessageId: 'cmd-new-2',
          updatedAt: sharedTimestamp + 200,
        });
        expect(
          await storeReopened.recentMessagesInSession({
            platform: 'qqbot',
            groupId: 'group-a',
            limit: 20,
          }),
        ).toEqual([]);

        const groupBRecent = await storeReopened.recentMessagesInSession({
          platform: 'qqbot',
          groupId: 'group-b',
          limit: 20,
        });
        expect(groupBRecent.map((item) => item.messageId)).toEqual(['legacy-b-human']);

        const simGroupARecent = await storeReopened.recentMessagesInSession({
          platform: 'sim',
          groupId: 'group-a',
          limit: 20,
        });
        expect(simGroupARecent.map((item) => item.messageId)).toEqual(['sim-group-a-msg']);

        const fullHistoryA = await storeReopened.recentMessages('group-a', 30, 'qqbot');
        expect(fullHistoryA).toHaveLength(10);
        expect(
          (
            await storeReopened.getMessage({
              platform: 'qqbot',
              groupId: 'group-a',
              messageId: 'same-ts-gen0',
            })
          )?.segments,
        ).toEqual([{ type: 'text', text: '同时戳旧代消息' }]);
        expect(
          (
            await storeReopened.searchText('同时戳旧代消息', {
              platform: 'qqbot',
              groupId: 'group-a',
            })
          ).map((item) => item.messageId),
        ).toEqual(['same-ts-gen0']);
        expect((await storeReopened.listMessagesAfter('qqbot', 'group-a', 0, 30)).length).toBe(10);
        expect(
          (await storeReopened.getGroupSummary({ platform: 'qqbot', groupId: 'group-a' }))?.summary,
        ).toBe('长期摘要保留');
        expect(
          (await storeReopened.listMemberNotes({ platform: 'qqbot', groupId: 'group-a' }))[0]?.note,
        ).toBe('成员备注保留');
        expect(
          await storeReopened.isMemoryOptedOut({
            platform: 'qqbot',
            groupId: 'group-a',
            userId: 'user-optout',
          }),
        ).toBe(true);
        expect(await storeReopened.getDailySendCount('2026-12-16')).toBe(12);
        expect(
          (await storeReopened.getGroupState({ platform: 'qqbot', groupId: 'group-a' }))
            ?.activityOverride,
        ).toBe('lively');
      } finally {
        await storeReopened.close();
      }
    } finally {
      temp.cleanup();
    }
  });
});
