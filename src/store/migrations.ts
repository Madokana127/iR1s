import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  readonly version: number;
  readonly name: string;
  up(db: DatabaseSync): void;
}

export interface MigrationRunResult {
  previousVersion: number;
  currentVersion: number;
  appliedVersions: number[];
}

export const DEFAULT_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'create_core_tables',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          sender_card TEXT,
          timestamp INTEGER NOT NULL,
          segments_json TEXT NOT NULL,
          text_plain TEXT NOT NULL,
          reply_to TEXT,
          is_self INTEGER NOT NULL DEFAULT 0,
          UNIQUE(platform, group_id, message_id)
        );

        CREATE INDEX IF NOT EXISTS idx_messages_group_time
          ON messages(group_id, timestamp DESC, id DESC);

        CREATE TABLE IF NOT EXISTS media (
          hash TEXT PRIMARY KEY,
          mime TEXT NOT NULL,
          size INTEGER NOT NULL,
          local_path TEXT NOT NULL,
          caption TEXT,
          caption_model TEXT,
          created_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 2,
    name: 'create_messages_fts',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          text_plain,
          content='messages',
          content_rowid='id',
          tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, text_plain) VALUES (new.id, new.text_plain);
        END;

        CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, text_plain)
          VALUES ('delete', old.id, old.text_plain);
        END;

        CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, text_plain)
          VALUES ('delete', old.id, old.text_plain);
          INSERT INTO messages_fts(rowid, text_plain) VALUES (new.id, new.text_plain);
        END;

        INSERT INTO messages_fts(messages_fts) VALUES ('rebuild');
      `);
    },
  },
  {
    version: 3,
    name: 'add_message_tombstone_and_revision',
    up(db: DatabaseSync): void {
      db.exec(`
        ALTER TABLE messages ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE messages ADD COLUMN recalled INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE messages ADD COLUMN recalled_at INTEGER;
        ALTER TABLE messages ADD COLUMN recalled_by TEXT;
      `);
    },
  },
  {
    version: 4,
    name: 'create_budget_ledger',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS budget_usage (
          day_key TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          used_tokens INTEGER NOT NULL DEFAULT 0,
          reserved_tokens INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (day_key, scope_key)
        );

        CREATE TABLE IF NOT EXISTS budget_reservations (
          reservation_id TEXT PRIMARY KEY,
          day_key TEXT NOT NULL,
          group_key TEXT NOT NULL,
          reserved_tokens INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_budget_reservations_day
          ON budget_reservations(day_key, group_key);
      `);
    },
  },
  {
    version: 5,
    name: 'add_message_has_created',
    up(db: DatabaseSync): void {
      db.exec(`
        ALTER TABLE messages ADD COLUMN has_created INTEGER NOT NULL DEFAULT 1;
      `);
    },
  },
  {
    version: 6,
    name: 'add_budget_reservation_instance_id',
    up(db: DatabaseSync): void {
      db.exec(`
        ALTER TABLE budget_reservations ADD COLUMN instance_id TEXT;
        CREATE INDEX IF NOT EXISTS idx_budget_reservations_stale
          ON budget_reservations(created_at, instance_id);
      `);
    },
  },
  {
    version: 7,
    name: 'create_group_states',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS group_states (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          admin_muted INTEGER NOT NULL DEFAULT 0,
          sendability_status TEXT NOT NULL DEFAULT 'sendable',
          last_sendability_timestamp INTEGER,
          activity_override TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id)
        );
      `);
    },
  },
  {
    version: 8,
    name: 'add_sender_is_bot',
    up(db: DatabaseSync): void {
      // Check PRAGMA table_info(messages) first so v8 is idempotent if `sender_is_bot`
      // already exists while PRAGMA user_version is still 7.
      // Note: rows written by an older binary after migration retain sender_is_bot=0
      // and do not self-heal (live SpeakGate relies on real-time event sender.isBot).
      const columns = db.prepare('PRAGMA table_info(messages)').all() as Array<{
        readonly name?: unknown;
      }>;
      const hasSenderIsBot = columns.some((col) => col['name'] === 'sender_is_bot');
      if (!hasSenderIsBot) {
        db.exec(`
          ALTER TABLE messages ADD COLUMN sender_is_bot INTEGER NOT NULL DEFAULT 0;
        `);
      }
    },
  },
  {
    version: 9,
    name: 'create_daily_send_counts',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS daily_send_counts (
          day_key TEXT PRIMARY KEY,
          sent_count INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 10,
    name: 'create_message_media',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS message_media (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          segment_index INTEGER NOT NULL,
          hash TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id, message_id, segment_index)
        );

        CREATE INDEX IF NOT EXISTS idx_message_media_hash
          ON message_media(hash);
      `);
    },
  },
  {
    version: 11,
    name: 'create_stickers_and_media_classification',
    up(db: DatabaseSync): void {
      const mediaCols = db.prepare('PRAGMA table_info(media)').all() as Array<{
        readonly name?: unknown;
      }>;
      if (!mediaCols.some((col) => col['name'] === 'category')) {
        db.exec(`ALTER TABLE media ADD COLUMN category TEXT;`);
      }
      if (!mediaCols.some((col) => col['name'] === 'emotions_json')) {
        db.exec(`ALTER TABLE media ADD COLUMN emotions_json TEXT;`);
      }

      db.exec(`
        CREATE TABLE IF NOT EXISTS stickers (
          hash TEXT PRIMARY KEY,
          mime TEXT NOT NULL,
          ext TEXT NOT NULL,
          size INTEGER NOT NULL,
          local_path TEXT NOT NULL,
          caption TEXT,
          category TEXT,
          emotions_json TEXT NOT NULL DEFAULT '[]',
          segment_type TEXT NOT NULL DEFAULT 'image',
          source_kind TEXT,
          is_animated INTEGER NOT NULL DEFAULT 0,
          width INTEGER,
          height INTEGER,
          first_seen_platform TEXT NOT NULL,
          first_seen_group_id TEXT NOT NULL,
          collected_at INTEGER NOT NULL,
          last_used_at INTEGER,
          use_count INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_stickers_collected
          ON stickers(collected_at ASC, hash ASC);

        CREATE TABLE IF NOT EXISTS sticker_groups (
          hash TEXT NOT NULL,
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          first_seen_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          PRIMARY KEY (hash, platform, group_id)
        );

        CREATE INDEX IF NOT EXISTS idx_sticker_groups_scope
          ON sticker_groups(platform, group_id, hash);

        CREATE TABLE IF NOT EXISTS sticker_tombstones (
          hash TEXT PRIMARY KEY,
          removed_at INTEGER NOT NULL,
          reason TEXT
        );
      `);
    },
  },
  {
    version: 12,
    name: 'add_media_classification_attempted_at',
    up(db: DatabaseSync): void {
      const mediaCols = db.prepare('PRAGMA table_info(media)').all() as Array<{
        readonly name?: unknown;
      }>;
      if (!mediaCols.some((col) => col['name'] === 'classification_attempted_at')) {
        db.exec(`ALTER TABLE media ADD COLUMN classification_attempted_at INTEGER;`);
      }
    },
  },
  {
    version: 13,
    name: 'create_extension_approvals',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS extension_approvals (
          extension_id TEXT NOT NULL,
          manifest_hash TEXT NOT NULL,
          approved_at INTEGER NOT NULL,
          PRIMARY KEY (extension_id, manifest_hash)
        );

        CREATE INDEX IF NOT EXISTS idx_extension_approvals_id_time
          ON extension_approvals(extension_id, approved_at DESC, manifest_hash ASC);
      `);
    },
  },
  {
    version: 14,
    name: 'create_memory_tables',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS group_summaries (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          summary TEXT NOT NULL,
          covered_until_id INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id)
        );

        CREATE TABLE IF NOT EXISTS member_notes (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          note TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS memory_optout (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS memory_usage (
          hour_start INTEGER PRIMARY KEY,
          tokens INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 15,
    name: 'add_member_notes_pruned_last_activity_at',
    up(db: DatabaseSync): void {
      db.exec('ALTER TABLE member_notes ADD COLUMN pruned_last_activity_at INTEGER');
    },
  },
  {
    version: 16,
    name: 'add_message_persona_version',
    up(db: DatabaseSync): void {
      const columns = db.prepare('PRAGMA table_info(messages)').all() as Array<{
        readonly name?: unknown;
      }>;
      if (!columns.some((col) => col['name'] === 'persona_version')) {
        db.exec('ALTER TABLE messages ADD COLUMN persona_version TEXT');
      }
    },
  },
  {
    version: 17,
    name: 'add_group_session_generations',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS group_session_generations (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          generation INTEGER NOT NULL DEFAULT 0,
          last_reset_message_id TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id)
        );

        CREATE TABLE IF NOT EXISTS group_session_resets (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          generation INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id, message_id)
        );
      `);
      const columns = db.prepare('PRAGMA table_info(messages)').all() as Array<{
        readonly name?: unknown;
      }>;
      if (!columns.some((col) => col['name'] === 'session_generation')) {
        db.exec('ALTER TABLE messages ADD COLUMN session_generation INTEGER NOT NULL DEFAULT 0');
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_messages_group_generation_time
          ON messages(platform, group_id, session_generation, timestamp DESC, id DESC);
      `);
    },
  },
  {
    version: 18,
    name: 'create_embeddings',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS embeddings (
          id INTEGER PRIMARY KEY,
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          content TEXT NOT NULL,
          vector_blob BLOB,
          model TEXT,
          dimensions INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(platform, group_id, content_hash)
        );
      `);
    },
  },
  {
    version: 19,
    name: 'create_member_relationships',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS member_relationships (
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          familiarity_score REAL NOT NULL DEFAULT 0,
          inbound_interaction_count INTEGER NOT NULL DEFAULT 0,
          outbound_interaction_count INTEGER NOT NULL DEFAULT 0,
          shared_topics_count INTEGER NOT NULL DEFAULT 0,
          last_interaction_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (platform, group_id, user_id)
        );

        CREATE INDEX IF NOT EXISTS idx_member_relationships_group_updated
          ON member_relationships(platform, group_id, updated_at DESC);
      `);
    },
  },
  {
    version: 20,
    name: 'create_reflections',
    up(db: DatabaseSync): void {
      db.exec(`
        CREATE TABLE IF NOT EXISTS reflections (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          platform TEXT NOT NULL,
          group_id TEXT NOT NULL,
          trigger_reason TEXT NOT NULL,
          suggestion TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          applied_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_reflections_group_expires
          ON reflections(platform, group_id, expires_at DESC);
      `);
    },
  },
];

export function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get();
  const raw = row?.['user_version'];
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    return raw;
  }
  if (typeof raw === 'bigint') {
    return Number(raw);
  }
  throw new Error(`Unexpected PRAGMA user_version value: ${String(raw)}`);
}

function validateAndSortMigrations(migrations: readonly Migration[]): Migration[] {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  const seen = new Set<number>();

  for (const migration of sorted) {
    if (!Number.isInteger(migration.version) || migration.version < 1) {
      throw new Error(
        `Invalid migration version ${migration.version} (${migration.name}): must be an integer >= 1`,
      );
    }
    if (seen.has(migration.version)) {
      throw new Error(`Duplicate migration version: ${migration.version}`);
    }
    seen.add(migration.version);
  }

  return sorted;
}

export function runMigrations(
  db: DatabaseSync,
  migrations: readonly Migration[] = DEFAULT_MIGRATIONS,
): MigrationRunResult {
  const ordered = validateAndSortMigrations(migrations);
  if (ordered.length === 0) {
    const version = readUserVersion(db);
    return {
      previousVersion: version,
      currentVersion: version,
      appliedVersions: [],
    };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const previousVersion = readUserVersion(db);
    const appliedVersions: number[] = [];

    for (const migration of ordered) {
      if (migration.version <= previousVersion) {
        continue;
      }

      migration.up(db);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      appliedVersions.push(migration.version);
    }

    const currentVersion = readUserVersion(db);
    db.exec('COMMIT');

    return {
      previousVersion,
      currentVersion,
      appliedVersions,
    };
  } catch (error: unknown) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback failure if transaction was already aborted by SQLite.
    }
    throw error;
  }
}
