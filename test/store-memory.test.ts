import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '../src/config/index.js';
import type { ChatMessage, Platform } from '../src/core/events.js';
import {
  DEFAULT_MIGRATIONS,
  SqliteStore,
  readUserVersion,
  runMigrations,
} from '../src/store/index.js';
import {
  GROUP_SUMMARY_MAX_CHARS,
  MEMBER_NOTE_MAX_CHARS,
  MEMORY_USAGE_RETENTION_HOURS,
  type MessageWithId,
  type Store,
} from '../src/store/types.js';

const HOUR_MS = 60 * 60 * 1000;

function createTempDir(): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-store-memory-`));
  return {
    dir,
    dbPath: path.join(dir, 'nested', 'bot.db'),
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createSampleMessage(
  overrides: Partial<ChatMessage> & { platform?: Platform } = {},
): ChatMessage {
  return {
    platform: 'onebot11',
    groupId: 'group-a',
    messageId: 'm-1',
    sender: { userId: 'u1', nickname: '小明' },
    timestamp: 1_765_000_000_000,
    segments: [{ type: 'text', text: 'hello' }],
    isSelf: false,
    ...overrides,
  };
}

async function withStore(fn: (store: Store, dbPath: string) => Promise<void>): Promise<void> {
  const temp = createTempDir();
  const store = await SqliteStore.open({ path: temp.dbPath });
  try {
    await fn(store, temp.dbPath);
  } finally {
    await store.close();
    temp.cleanup();
  }
}

function ids(messages: readonly MessageWithId[]): number[] {
  return messages.map((message) => message.id);
}

describe('migration 14 (memory tables)', () => {
  it('upgrades a v13 database to the latest version and stays repeatable', () => {
    const db = new DatabaseSync(':memory:');
    try {
      runMigrations(db, DEFAULT_MIGRATIONS.slice(0, 13));
      expect(readUserVersion(db)).toBe(13);

      const first = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(first).toEqual({
        previousVersion: 13,
        currentVersion: 20,
        appliedVersions: [14, 15, 16, 17, 18, 19, 20],
      });

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => row['name']);
      expect(tables).toContain('group_summaries');
      expect(tables).toContain('member_notes');
      expect(tables).toContain('memory_optout');
      expect(tables).toContain('memory_usage');

      const second = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(second).toEqual({
        previousVersion: 20,
        currentVersion: 20,
        appliedVersions: [],
      });
    } finally {
      db.close();
    }
  });

  it('migration 15 adds a nullable pruned_last_activity_at without backfilling', () => {
    const db = new DatabaseSync(':memory:');
    try {
      runMigrations(db, DEFAULT_MIGRATIONS.slice(0, 14));
      expect(readUserVersion(db)).toBe(14);

      db.exec(`
        INSERT INTO member_notes (platform, group_id, user_id, note, updated_at)
        VALUES ('onebot11', 'g1', 'u1', '保留备注', 123456);
        INSERT INTO messages (platform, group_id, message_id, sender_id, sender_name, timestamp, segments_json, text_plain, is_self)
        VALUES ('onebot11', 'g1', 'm1', 'u1', '小明', 123457, '[]', '保留消息', 0);
        INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at)
        VALUES ('onebot11', 'g1', '保留摘要', 1, 123458);
      `);

      const result = runMigrations(db, DEFAULT_MIGRATIONS);
      expect(result).toEqual({
        previousVersion: 14,
        currentVersion: 20,
        appliedVersions: [15, 16, 17, 18, 19, 20],
      });

      const columns = db
        .prepare('PRAGMA table_info(member_notes)')
        .all()
        .map((row) => ({ name: row['name'], notnull: row['notnull'] }));
      expect(columns).toContainEqual({ name: 'pruned_last_activity_at', notnull: 0 });

      expect(
        db.prepare('SELECT note, updated_at, pruned_last_activity_at FROM member_notes').get(),
      ).toEqual({ note: '保留备注', updated_at: 123456, pruned_last_activity_at: null });
      expect(db.prepare('SELECT text_plain FROM messages').get()).toEqual({
        text_plain: '保留消息',
      });
      expect(db.prepare('SELECT summary FROM group_summaries').get()).toEqual({
        summary: '保留摘要',
      });
      expect(runMigrations(db, DEFAULT_MIGRATIONS).appliedVersions).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('group summaries', () => {
  it('writes, overwrites and isolates summaries per group and platform', async () => {
    await withStore(async (store) => {
      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'g1' })).toBeNull();

      const first = await store.upsertGroupSummary!({
        platform: 'onebot11',
        groupId: 'g1',
        summary: '第一版摘要',
        coveredUntilId: 10,
        updatedAt: 1_000,
      });
      expect(first).toEqual({
        platform: 'onebot11',
        groupId: 'g1',
        summary: '第一版摘要',
        coveredUntilId: 10,
        updatedAt: 1_000,
      });

      await store.upsertGroupSummary!({
        platform: 'onebot11',
        groupId: 'g1',
        summary: '第二版摘要',
        coveredUntilId: 42,
        updatedAt: 2_000,
      });
      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'g1' })).toEqual({
        platform: 'onebot11',
        groupId: 'g1',
        summary: '第二版摘要',
        coveredUntilId: 42,
        updatedAt: 2_000,
      });

      await store.upsertGroupSummary!({
        platform: 'onebot11',
        groupId: 'g2',
        summary: '另一个群',
        coveredUntilId: 7,
        updatedAt: 3_000,
      });
      await store.upsertGroupSummary!({
        platform: 'qqbot',
        groupId: 'g1',
        summary: '另一个平台',
        coveredUntilId: 9,
        updatedAt: 4_000,
      });

      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'g2' })).toMatchObject({
        summary: '另一个群',
      });
      expect(await store.getGroupSummary!({ platform: 'qqbot', groupId: 'g1' })).toMatchObject({
        summary: '另一个平台',
      });
      expect(await store.getGroupSummary!({ platform: 'qqbot', groupId: 'g2' })).toBeNull();
    });
  });

  it('rejects summaries longer than the storage cap', async () => {
    await withStore(async (store) => {
      await expect(
        store.upsertGroupSummary!({
          platform: 'onebot11',
          groupId: 'g1',
          summary: 'x'.repeat(GROUP_SUMMARY_MAX_CHARS + 1),
          coveredUntilId: 1,
        }),
      ).rejects.toThrow(/summary/);

      await expect(
        store.upsertGroupSummary!({
          platform: 'onebot11',
          groupId: '',
          summary: 'ok',
          coveredUntilId: 1,
        }),
      ).rejects.toThrow(/groupId/);

      await expect(
        store.upsertGroupSummary!({
          platform: 'onebot11',
          groupId: 'g1',
          summary: 'ok',
          coveredUntilId: -1,
        }),
      ).rejects.toThrow(/coveredUntilId/);

      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'g1' })).toBeNull();
    });
  });
});

describe('member notes', () => {
  it('writes, overwrites, lists and isolates notes', async () => {
    await withStore(async (store) => {
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([]);

      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u2',
        note: '喜欢猫',
        updatedAt: 1_000,
      });
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
        note: '叫小明',
        updatedAt: 1_100,
      });
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g2',
        userId: 'u1',
        note: 'B 群的备注',
        updatedAt: 1_200,
      });

      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([
        { platform: 'onebot11', groupId: 'g1', userId: 'u1', note: '叫小明', updatedAt: 1_100 },
        { platform: 'onebot11', groupId: 'g1', userId: 'u2', note: '喜欢猫', updatedAt: 1_000 },
      ]);

      // Upsert replaces the note of the same member in the same group.
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
        note: '改叫大明',
        updatedAt: 1_300,
      });
      expect(
        await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1', userIds: ['u1'] }),
      ).toEqual([
        { platform: 'onebot11', groupId: 'g1', userId: 'u1', note: '改叫大明', updatedAt: 1_300 },
      ]);

      expect(
        await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1', userIds: ['u9'] }),
      ).toEqual([]);
      expect(
        await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1', userIds: [] }),
      ).toEqual([]);
      expect(await store.listMemberNotes!({ platform: 'qqbot', groupId: 'g1' })).toEqual([]);
    });
  });

  it('rejects notes longer than the storage cap', async () => {
    await withStore(async (store) => {
      await expect(
        store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId: 'u1',
          note: 'x'.repeat(MEMBER_NOTE_MAX_CHARS + 1),
        }),
      ).rejects.toThrow(/note/);

      await expect(
        store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId: '',
          note: 'ok',
        }),
      ).rejects.toThrow(/userId/);

      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([]);
    });
  });
});

describe('forget / remember', () => {
  it('rejects note writes for an opted-out member and accepts them again after remember', async () => {
    await withStore(async (store) => {
      await store.forgetMemberMemory!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
      });

      // The opt-out check is part of the write, so a job that loaded notes before the
      // /forget me can never write them back afterwards.
      expect(
        await store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId: 'u1',
          note: '喜欢猫',
          updatedAt: 1_000,
        }),
      ).toBeNull();
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([]);

      // Other groups / other members are unaffected.
      expect(
        await store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId: 'u2',
          note: '喜欢狗',
          updatedAt: 1_000,
        }),
      ).not.toBeNull();
      expect(
        await store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g2',
          userId: 'u1',
          note: '另一个群',
          updatedAt: 1_000,
        }),
      ).not.toBeNull();

      expect(
        await store.rememberMember!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(true);
      expect(
        await store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId: 'u1',
          note: '喜欢猫',
          updatedAt: 2_000,
        }),
      ).toEqual({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
        note: '喜欢猫',
        updatedAt: 2_000,
      });
    });
  });

  it('forget deletes the note and opts the member out; remember clears the opt-out only', async () => {
    await withStore(async (store) => {
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
        note: '叫小明',
        updatedAt: 1_000,
      });
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u2',
        note: '喜欢猫',
        updatedAt: 1_000,
      });
      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g1',
        content: '叫小明',
        vector: new Float32Array([0.1, 0.2]),
        updatedAt: 1_000,
      });
      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g1',
        content: '喜欢猫',
        vector: new Float32Array([0.3, 0.4]),
        updatedAt: 1_000,
      });
      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g2',
        content: '叫小明',
        vector: new Float32Array([0.5, 0.6]),
        updatedAt: 1_000,
      });

      expect(
        await store.isMemoryOptedOut!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(false);

      const forgotten = await store.forgetMemberMemory!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
      });
      expect(forgotten).toEqual({ deletedNotes: 1 });
      const forgottenNoteHash = createHash('sha256').update('叫小明', 'utf8').digest('hex');
      const keptNoteHash = createHash('sha256').update('喜欢猫', 'utf8').digest('hex');
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g1',
          contentHash: forgottenNoteHash,
        }),
      ).toBeNull();
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g1',
          contentHash: keptNoteHash,
        }),
      ).not.toBeNull();
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g2',
          contentHash: forgottenNoteHash,
        }),
      ).not.toBeNull();
      expect(
        await store.isMemoryOptedOut!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(true);
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([
        { platform: 'onebot11', groupId: 'g1', userId: 'u2', note: '喜欢猫', updatedAt: 1_000 },
      ]);
      // Opt-outs are per group.
      expect(
        await store.isMemoryOptedOut!({ platform: 'onebot11', groupId: 'g2', userId: 'u1' }),
      ).toBe(false);

      // Forgetting again is idempotent and keeps the original opt-out row.
      expect(
        await store.forgetMemberMemory!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toEqual({ deletedNotes: 0 });
      const optOuts = await store.listMemoryOptOuts!({ platform: 'onebot11', groupId: 'g1' });
      expect(optOuts).toHaveLength(1);
      expect(optOuts[0]).toMatchObject({ userId: 'u1' });

      expect(
        await store.rememberMember!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(true);
      expect(
        await store.isMemoryOptedOut!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(false);
      // Remembering does not restore the deleted note.
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([
        { platform: 'onebot11', groupId: 'g1', userId: 'u2', note: '喜欢猫', updatedAt: 1_000 },
      ]);
      expect(
        await store.rememberMember!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(false);

      await store.forgetMemberMemory!({ platform: 'onebot11', groupId: 'g2', userId: 'u7' });
      expect(
        await store.listMemoryOptOuts!({ platform: 'onebot11', groupId: 'g1', userIds: ['u7'] }),
      ).toEqual([]);
      expect(
        await store.listMemoryOptOuts!({ platform: 'onebot11', groupId: 'g2', userIds: ['u7'] }),
      ).toHaveLength(1);
    });
  });
});

describe('clearGroupMemory', () => {
  it('clears only the given group and leaves opt-outs alone', async () => {
    await withStore(async (store) => {
      await store.upsertGroupSummary!({
        platform: 'onebot11',
        groupId: 'g1',
        summary: 'A 群摘要',
        coveredUntilId: 5,
        updatedAt: 1_000,
      });
      await store.upsertGroupSummary!({
        platform: 'onebot11',
        groupId: 'g2',
        summary: 'B 群摘要',
        coveredUntilId: 6,
        updatedAt: 1_000,
      });
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u1',
        note: 'A 群备注',
        updatedAt: 1_000,
      });
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g1',
        userId: 'u2',
        note: 'A 群备注 2',
        updatedAt: 1_000,
      });
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g2',
        userId: 'u1',
        note: 'B 群备注',
        updatedAt: 1_000,
      });
      await store.forgetMemberMemory!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' });
      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g1',
        content: 'A 群摘要',
        vector: new Float32Array([1, 2]),
        updatedAt: 1_000,
      });
      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g2',
        content: 'A 群摘要',
        vector: new Float32Array([3, 4]),
        updatedAt: 1_000,
      });

      const cleared = await store.clearGroupMemory!({ platform: 'onebot11', groupId: 'g1' });
      expect(cleared).toEqual({ deletedSummary: 1, deletedNotes: 1 });
      const clearedEmbeddingHash = createHash('sha256').update('A 群摘要', 'utf8').digest('hex');
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g1',
          contentHash: clearedEmbeddingHash,
        }),
      ).toBeNull();
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g2',
          contentHash: clearedEmbeddingHash,
        }),
      ).not.toBeNull();

      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'g1' })).toBeNull();
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([]);
      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'g2' })).not.toBeNull();
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g2' })).toHaveLength(1);
      // The opt-out survives a group clear.
      expect(
        await store.isMemoryOptedOut!({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
      ).toBe(true);

      expect(await store.clearGroupMemory!({ platform: 'onebot11', groupId: 'g1' })).toEqual({
        deletedSummary: 0,
        deletedNotes: 0,
      });
    });
  });

  it('leaves an empty tombstone that preserves the covered watermark when messages exist', async () => {
    await withStore(async (store) => {
      for (let index = 0; index < 3; index += 1) {
        await store.insertMessage(
          createSampleMessage({ messageId: `tomb-${index}`, timestamp: 1_000 + index }),
        );
      }
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'group-a',
        userId: 'u1',
        note: '备注',
        updatedAt: 1_000,
      });
      const inserted = await store.listMessagesAfter!('onebot11', 'group-a', 0, 100);
      const maxId = inserted[inserted.length - 1]!.id;

      // No summary was ever generated: the clear still writes a tombstone and moves the watermark.
      expect(
        await store.clearGroupMemory!({
          platform: 'onebot11',
          groupId: 'group-a',
          clearedAt: 2_000,
        }),
      ).toEqual({ deletedSummary: 0, deletedNotes: 1 });
      expect(await store.getGroupSummary!({ platform: 'onebot11', groupId: 'group-a' })).toEqual({
        platform: 'onebot11',
        groupId: 'group-a',
        summary: '',
        coveredUntilId: maxId,
        updatedAt: 2_000,
      });
      expect(await store.countMessagesAfter!('onebot11', 'group-a', maxId)).toBe(0);

      // A second clear reports no removed summary and keeps the same watermark.
      expect(await store.clearGroupMemory!({ platform: 'onebot11', groupId: 'group-a' })).toEqual({
        deletedSummary: 0,
        deletedNotes: 0,
      });
      expect(
        (await store.getGroupSummary!({ platform: 'onebot11', groupId: 'group-a' }))
          ?.coveredUntilId,
      ).toBe(maxId);

      // Only messages after the watermark count as new.
      await store.insertMessage(createSampleMessage({ messageId: 'tomb-new', timestamp: 10_000 }));
      expect(await store.countMessagesAfter!('onebot11', 'group-a', maxId)).toBe(1);
    });
  });
});

describe('pruneExpiredMemberNotes', () => {
  it('uses the newest message timestamp when present and updated_at otherwise', async () => {
    await withStore(async (store) => {
      const cutoff = 1_000_000;

      // u1: recent message -> keep
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g1',
          messageId: 'm-u1',
          sender: { userId: 'u1', nickname: 'u1' },
          timestamp: 2_000_000,
        }),
      );
      // u2: only an old message -> expire
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g1',
          messageId: 'm-u2',
          sender: { userId: 'u2', nickname: 'u2' },
          timestamp: 500_000,
        }),
      );
      // u1 also has a message in another group; it must not keep notes of g1 alive.
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g2',
          messageId: 'm-u1-other',
          sender: { userId: 'u1', nickname: 'u1' },
          timestamp: 3_000_000,
        }),
      );

      for (const [userId, updatedAt] of [
        ['u1', 900_000],
        ['u2', 900_000],
        ['u3', 2_000_000],
        ['u4', 500_000],
      ] as const) {
        await store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId,
          note: `note-${userId}`,
          updatedAt,
        });
      }
      // A note in another group with no messages uses its own updated_at.
      await store.upsertMemberNote!({
        platform: 'onebot11',
        groupId: 'g3',
        userId: 'u4',
        note: 'note-g3',
        updatedAt: 900_000,
      });

      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g1',
        content: 'note-u2',
        vector: new Float32Array([1, 0]),
        model: 'fake-embed',
      });
      await store.upsertEmbedding!({
        platform: 'onebot11',
        groupId: 'g1',
        content: 'note-u1',
        vector: new Float32Array([0, 1]),
        model: 'fake-embed',
      });

      expect(await store.pruneExpiredMemberNotes!(cutoff)).toBe(3);
      const prunedEmbeddingHash = createHash('sha256').update('note-u2', 'utf8').digest('hex');
      const keptEmbeddingHash = createHash('sha256').update('note-u1', 'utf8').digest('hex');
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g1',
          contentHash: prunedEmbeddingHash,
        }),
      ).toBeNull();
      expect(
        await store.getEmbedding!({
          platform: 'onebot11',
          groupId: 'g1',
          contentHash: keptEmbeddingHash,
        }),
      ).not.toBeNull();

      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).toEqual([
        { platform: 'onebot11', groupId: 'g1', userId: 'u1', note: 'note-u1', updatedAt: 900_000 },
        {
          platform: 'onebot11',
          groupId: 'g1',
          userId: 'u3',
          note: 'note-u3',
          updatedAt: 2_000_000,
        },
      ]);
      expect(await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g3' })).toEqual([]);
      expect(await store.pruneExpiredMemberNotes!(cutoff)).toBe(0);
    });
  });

  it('uses the larger of message activity and pruned_last_activity_at without involving updated_at', async () => {
    await withStore(async (store, dbPath) => {
      const cutoff = 1_000_000;
      const addNote = (userId: string, updatedAt: number) =>
        store.upsertMemberNote!({
          platform: 'onebot11',
          groupId: 'g1',
          userId,
          note: `note-${userId}`,
          updatedAt,
        });

      await store.insertMessage(
        createSampleMessage({
          groupId: 'g1',
          messageId: 'm-u1',
          sender: { userId: 'u1', nickname: 'u1' },
          timestamp: 500_000,
        }),
      );
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g1',
          messageId: 'm-u2',
          sender: { userId: 'u2', nickname: 'u2' },
          timestamp: 2_000_000,
        }),
      );
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g1',
          messageId: 'm-u6',
          sender: { userId: 'u6', nickname: 'u6' },
          timestamp: 500_000,
        }),
      );
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g2',
          messageId: 'm-u7-other',
          sender: { userId: 'u7', nickname: 'u7' },
          timestamp: 2_000_000,
        }),
      );
      await store.insertMessage(
        createSampleMessage({
          platform: 'qqbot',
          groupId: 'g1',
          messageId: 'm-u8-other',
          sender: { userId: 'u8', nickname: 'u8' },
          timestamp: 2_000_000,
        }),
      );

      for (const [userId, updatedAt] of [
        ['u1', 500_000],
        ['u2', 500_000],
        ['u3', 2_000_000],
        ['u4', 500_000],
        ['u5', 500_000],
        ['u6', 2_000_000],
        ['u7', 500_000],
        ['u8', 500_000],
      ] as const) {
        await addNote(userId, updatedAt);
      }

      const raw = new DatabaseSync(dbPath);
      try {
        const updatePruned = raw.prepare(
          'UPDATE member_notes SET pruned_last_activity_at = ? WHERE platform = ? AND group_id = ? AND user_id = ?',
        );
        updatePruned.run(2_000_000, 'onebot11', 'g1', 'u1');
        updatePruned.run(500_000, 'onebot11', 'g1', 'u2');
        updatePruned.run(500_000, 'onebot11', 'g1', 'u3');
        updatePruned.run(2_000_000, 'onebot11', 'g1', 'u4');
      } finally {
        raw.close();
      }

      expect(await store.pruneExpiredMemberNotes!(cutoff)).toBe(5);
      expect(
        (await store.listMemberNotes!({ platform: 'onebot11', groupId: 'g1' })).map(
          (note) => note.userId,
        ),
      ).toEqual(['u1', 'u2', 'u4']);
      expect(await store.pruneExpiredMemberNotes!(cutoff)).toBe(0);
    });
  });
});

describe('memory usage accounting', () => {
  it('accumulates per hour and prunes rows older than the retention window', async () => {
    await withStore(async (store) => {
      const hour = 1_765_000_000_000 - (1_765_000_000_000 % HOUR_MS);
      expect(await store.getMemoryUsage!(hour)).toBe(0);

      expect(await store.addMemoryUsage!(hour, 100)).toBe(100);
      expect(await store.addMemoryUsage!(hour, 50)).toBe(150);
      expect(await store.getMemoryUsage!(hour)).toBe(150);

      const previousHour = hour - HOUR_MS;
      await store.addMemoryUsage!(previousHour, 7);
      expect(await store.getMemoryUsage!(previousHour)).toBe(7);

      // Exactly 48 hours before the newest write hour is kept; one millisecond older is pruned.
      const boundaryHour = hour - MEMORY_USAGE_RETENTION_HOURS * HOUR_MS;
      await store.addMemoryUsage!(boundaryHour, 3);
      await store.addMemoryUsage!(boundaryHour - 1, 4);
      expect(await store.getMemoryUsage!(boundaryHour - 1)).toBe(4);

      await store.addMemoryUsage!(hour, 0);

      expect(await store.getMemoryUsage!(hour)).toBe(150);
      expect(await store.getMemoryUsage!(boundaryHour)).toBe(3);
      expect(await store.getMemoryUsage!(boundaryHour - 1)).toBe(0);

      await expect(store.addMemoryUsage!(hour, -1)).rejects.toThrow(/tokens/);
      await expect(store.getMemoryUsage!(1.5)).rejects.toThrow(/hourStart/);
    });
  });
});

describe('messages after an id', () => {
  it('counts and lists messages in id order with platform/group isolation and excludeSelf', async () => {
    await withStore(async (store) => {
      await store.insertMessage(
        createSampleMessage({ groupId: 'g1', messageId: 'm1', timestamp: 1_000 }),
      );
      await store.insertMessage(
        createSampleMessage({
          groupId: 'g1',
          messageId: 'm2',
          timestamp: 2_000,
          isSelf: true,
          sender: { userId: 'bot', nickname: 'bot' },
        }),
      );
      const third = createSampleMessage({ groupId: 'g1', messageId: 'm3', timestamp: 3_000 });
      await store.insertMessage(third);
      await store.insertMessage(
        createSampleMessage({ groupId: 'g2', messageId: 'm4', timestamp: 4_000 }),
      );

      const all = await store.listMessagesAfter!('onebot11', 'g1', 0, 10);
      expect(all.map((message) => message.messageId)).toEqual(['m1', 'm2', 'm3']);
      expect(ids(all)).toEqual([...ids(all)].sort((a, b) => a - b));
      expect(all[2]?.sender.nickname).toBe('小明');

      const afterSecond = all[1]!.id;
      expect(await store.countMessagesAfter!('onebot11', 'g1', afterSecond)).toBe(1);
      expect(
        await store.countMessagesAfter!('onebot11', 'g1', afterSecond, { excludeSelf: true }),
      ).toBe(1);
      expect(
        await store.countMessagesAfter!('onebot11', 'g1', all[0]!.id, { excludeSelf: true }),
      ).toBe(1);
      expect(await store.countMessagesAfter!('onebot11', 'g1', 0, { excludeSelf: true })).toBe(2);
      expect(await store.countMessagesAfter!('onebot11', 'g2', 0)).toBe(1);
      expect(await store.countMessagesAfter!('qqbot', 'g1', 0)).toBe(0);
      expect(await store.countMessagesAfter!('onebot11', 'g1', 9_999)).toBe(0);

      expect(await store.listMessagesAfter!('onebot11', 'g1', all[2]!.id, 10)).toEqual([]);
      expect(await store.listMessagesAfter!('onebot11', 'g1', 0, 0)).toEqual([]);
      const limited = await store.listMessagesAfter!('onebot11', 'g1', 0, 2);
      expect(limited.map((message) => message.messageId)).toEqual(['m1', 'm2']);
      await expect(store.listMessagesAfter!('onebot11', 'g1', 0, -1)).rejects.toThrow(/limit/);
      await expect(store.listMessagesAfter!('onebot11', 'g1', -1, 10)).rejects.toThrow(/afterId/);
    });
  });
});
