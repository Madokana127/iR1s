import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../src/cli/index.js';
import { runDbCommand } from '../src/cli/db.js';
import { APP_SLUG } from '../src/config/constants.js';
import { DEFAULT_MIGRATIONS, runMigrations } from '../src/store/migrations.js';

const DAY_MS = 86_400_000;
const FIXED_NOW = 1_765_000_000_000;

function createTempDir(): { readonly dir: string; readonly cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-cli-db-`));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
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

interface Row {
  readonly timestamp: number;
  readonly recalled?: boolean;
  readonly hasCreated?: boolean;
  readonly textPlain?: string;
  readonly senderId?: string;
}

function createDb(dbPath: string, rows: readonly Row[], wal = false): void {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    if (wal) {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec(
      "CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp INTEGER NOT NULL, recalled INTEGER NOT NULL DEFAULT 0, has_created INTEGER NOT NULL DEFAULT 1, text_plain TEXT NOT NULL DEFAULT '', sender_id TEXT NOT NULL DEFAULT '')",
    );
    const insert = db.prepare(
      'INSERT INTO messages (timestamp, recalled, has_created, text_plain, sender_id) VALUES (?, ?, ?, ?, ?)',
    );
    for (const row of rows) {
      insert.run(
        row.timestamp,
        row.recalled === true ? 1 : 0,
        row.hasCreated === false ? 0 : 1,
        row.textPlain ?? '',
        row.senderId ?? '',
      );
    }
  } finally {
    db.close();
  }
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

function insertMessage(
  db: DatabaseSync,
  row: {
    readonly messageId: string;
    readonly timestamp: number;
    readonly senderId?: string;
    readonly text?: string;
    readonly groupId?: string;
    readonly recalled?: boolean;
  },
): void {
  db.prepare(
    'INSERT INTO messages (platform, group_id, message_id, sender_id, sender_name, timestamp, segments_json, text_plain, is_self, recalled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
  ).run(
    'sim',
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

function insertNote(
  db: DatabaseSync,
  row: { readonly userId: string; readonly updatedAt: number; readonly pruned?: number | null },
): void {
  db.prepare(
    'INSERT INTO member_notes (platform, group_id, user_id, note, updated_at, pruned_last_activity_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('sim', 'g1', row.userId, `note-${row.userId}`, row.updatedAt, row.pruned ?? null);
}

function insertSummary(db: DatabaseSync, summary: string): void {
  db.prepare(
    'INSERT INTO group_summaries (platform, group_id, summary, covered_until_id, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('sim', 'g1', summary, 1, 1);
}

function countMessages(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(db.prepare('SELECT COUNT(*) AS cnt FROM messages').get()?.['cnt'] ?? 0);
  } finally {
    db.close();
  }
}

function createTtyInput(): PassThrough & { isTTY?: boolean } {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = true;
  return input;
}

async function withTtyStdout(action: () => Promise<void>): Promise<void> {
  const ownDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  try {
    await action();
  } finally {
    if (ownDescriptor === undefined) {
      delete (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    } else {
      Object.defineProperty(process.stdout, 'isTTY', ownDescriptor);
    }
  }
}

function extractConfirmationCode(prompts: readonly string[]): string {
  const match = prompts.join('').match(/DELETE (\d{6})/);
  if (match?.[1] === undefined) {
    throw new Error('confirmation code missing');
  }
  return match[1];
}

function seedOldAndNew(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    insertMessage(db, {
      messageId: 'old-1',
      timestamp: Date.now() - 2 * DAY_MS,
      senderId: 'u-old',
      text: 'old secret',
    });
    insertMessage(db, { messageId: 'new-1', timestamp: Date.now(), text: 'new secret' });
    insertNote(db, { userId: 'u-old', updatedAt: 1 });
    insertSummary(db, 'keep summary');
  } finally {
    db.close();
  }
}

describe('db preview CLI', () => {
  it('rejects malformed arguments against a real database without echoing values', async () => {
    const temp = createTempDir();
    try {
      const dbPath = path.join(temp.dir, 'valid.db');
      createDb(dbPath, [{ timestamp: FIXED_NOW }]);
      const cases: readonly string[][] = [
        ['db'],
        ['db', 'other'],
        ['db', 'preview'],
        ['db', 'preview', '--db', dbPath],
        ['db', 'preview', '--days', '7'],
        ['db', 'preview', '--db', dbPath, '--days'],
        ['db', 'preview', '--db', dbPath, '--days', '7', 'extra'],
        ['db', 'preview', '--db', dbPath, '--db', dbPath, '--days', '7'],
        ['db', 'preview', '--db', dbPath, '--days', '7', '--days', '7'],
        ['db', 'preview', '--db', '', '--days', '7'],
        ['db', 'preview', '--db', '  ', '--days', '7'],
        ['db', 'preview', '--db', dbPath, '--days', '0'],
        ['db', 'preview', '--db', dbPath, '--days', '-1'],
        ['db', 'preview', '--db', dbPath, '--days', '1.5'],
        ['db', 'preview', '--db', dbPath, '--days', '1e3'],
        ['db', 'preview', '--db', dbPath, '--days', '0x10'],
        ['db', 'preview', '--db', dbPath, '--days', 'abc'],
        ['db', 'preview', '--db', dbPath, '--days', '9007199254740991'],
        ['db', 'preview', '--db', dbPath, '--days', '99999999999999999999'],
        ['db', 'preview', '--db=value.db', '--days', '7'],
        ['db', 'prune', '--db', dbPath, '--days', '7', '--yes'],
        ['db', 'prune', '--db', dbPath, '--days', '7', '--force'],
        ['db', 'prune', '--db', dbPath, '--days', '7', 'extra'],
        ['db', 'prune', '--db', dbPath, '--db', dbPath, '--days', '7'],
        ['db', 'prune', '--db', dbPath, '--days', '7', '--days', '7'],
      ];
      for (const argv of cases) {
        const run = createMemoryIo();
        expect(await runCli(argv, run.io), argv.join(' ')).toBe(1);
        const err = run.stderr.join('\n');
        expect(err.length, argv.join(' ')).toBeGreaterThan(0);
        expect(err, argv.join(' ')).not.toContain(temp.dir);
        expect(err, argv.join(' ')).not.toContain('value.db');
        expect(err, argv.join(' ')).not.toContain('1e3');
        expect(err, argv.join(' ')).not.toContain('9007199254740991');
        expect(run.stdout, argv.join(' ')).toEqual([]);
      }
      expect(countMessages(dbPath)).toBe(1);
    } finally {
      temp.cleanup();
    }
  });

  it('counts normal, recalled and never-created old rows with exact boundary handling', async () => {
    const temp = createTempDir();
    try {
      const dbPath = path.join(temp.dir, 'counts.db');
      createDb(dbPath, [
        {
          timestamp: FIXED_NOW - 3 * DAY_MS,
          textPlain: 'secret-normal-content',
          senderId: 'secret-sender-a',
        },
        {
          timestamp: FIXED_NOW - 3 * DAY_MS,
          recalled: true,
          textPlain: 'secret-recalled-content',
          senderId: 'secret-sender-b',
        },
        {
          timestamp: FIXED_NOW - 3 * DAY_MS,
          hasCreated: false,
          senderId: 'secret-sender-c',
        },
        { timestamp: FIXED_NOW - 2 * DAY_MS - 1, textPlain: 'secret-before-boundary' },
        { timestamp: FIXED_NOW - 2 * DAY_MS, textPlain: 'secret-exact-boundary' },
        { timestamp: FIXED_NOW - 2 * DAY_MS + 1, textPlain: 'secret-after-boundary' },
      ]);

      const run = createMemoryIo();
      const code = await runDbCommand(['preview', '--db', dbPath, '--days', '2'], run.io, {
        clock: { now: () => FIXED_NOW },
      });
      expect(code).toBe(0);
      expect(run.stderr).toEqual([]);
      expect(run.stdout).toEqual([
        '预览范围：过去 2 天',
        '消息总行数：6',
        '早于 2 天前的行数：4',
        '只读预览，未删除任何数据。',
      ]);
      const output = run.stdout.join('\n');
      expect(output).not.toContain('secret-');
    } finally {
      temp.cleanup();
    }
  });

  it('works through runCli on a cleanly closed WAL database with spaces in the path', async () => {
    const temp = createTempDir();
    try {
      const dirWithSpaces = path.join(temp.dir, 'data dir with spaces');
      const dbPath = path.join(dirWithSpaces, 'bot db.sqlite');
      createDb(
        dbPath,
        [{ timestamp: Date.now() - 5 * DAY_MS }, { timestamp: Date.now() + DAY_MS }],
        true,
      );
      expect(readdirSync(dirWithSpaces).sort()).toEqual(['bot db.sqlite']);

      const before = readFileSync(dbPath);
      const run = createMemoryIo();
      expect(await runCli(['db', 'preview', '--db', dbPath, '--days', '1'], run.io)).toBe(0);
      expect(run.stderr).toEqual([]);
      expect(run.stdout).toEqual([
        '预览范围：过去 1 天',
        '消息总行数：2',
        '早于 1 天前的行数：1',
        '只读预览，未删除任何数据。',
      ]);
      expect(readFileSync(dbPath)).toEqual(before);
      expect(readdirSync(dirWithSpaces).sort()).toEqual(['bot db.sqlite']);
    } finally {
      temp.cleanup();
    }
  });

  it('reports an empty messages table as zero rows', async () => {
    const temp = createTempDir();
    try {
      const dbPath = path.join(temp.dir, 'empty.db');
      createDb(dbPath, []);
      const run = createMemoryIo();
      expect(await runCli(['db', 'preview', '--db', dbPath, '--days', '30'], run.io)).toBe(0);
      expect(run.stdout).toEqual([
        '预览范围：过去 30 天',
        '消息总行数：0',
        '早于 30 天前的行数：0',
        '只读预览，未删除任何数据。',
      ]);
    } finally {
      temp.cleanup();
    }
  });

  it('rejects each sidecar file separately without deleting it', async () => {
    const temp = createTempDir();
    try {
      for (const suffix of ['-wal', '-shm', '-journal'] as const) {
        const dbPath = path.join(temp.dir, `sidecar${suffix}.db`);
        createDb(dbPath, [{ timestamp: FIXED_NOW }]);
        const sidecarPath = `${dbPath}${suffix}`;
        writeFileSync(sidecarPath, 'keep-me');
        const run = createMemoryIo();
        expect(await runCli(['db', 'preview', '--db', dbPath, '--days', '7'], run.io), suffix).toBe(
          1,
        );
        expect(run.stderr, suffix).toHaveLength(1);
        expect(run.stderr[0], suffix).toContain('[db]');
        expect(run.stderr[0], suffix).not.toContain(temp.dir);
        expect(readFileSync(sidecarPath, 'utf8'), suffix).toBe('keep-me');
        expect(statSync(sidecarPath).isFile(), suffix).toBe(true);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rejects missing files, directories and zero-byte files without echoing paths', async () => {
    const temp = createTempDir();
    try {
      const missing = createMemoryIo();
      expect(
        await runCli(
          ['db', 'preview', '--db', path.join(temp.dir, 'missing-secret-name.db'), '--days', '7'],
          missing.io,
        ),
      ).toBe(1);
      expect(missing.stderr).toHaveLength(1);
      expect(missing.stderr[0]).toContain('[db]');
      expect(missing.stderr[0]).not.toContain('missing-secret-name');

      const asDir = path.join(temp.dir, 'dir-name.db');
      mkdirSync(asDir, { recursive: true });
      const dirIo = createMemoryIo();
      expect(await runCli(['db', 'preview', '--db', asDir, '--days', '7'], dirIo.io)).toBe(1);
      expect(dirIo.stderr).toHaveLength(1);
      expect(dirIo.stderr[0]).not.toContain('dir-name.db');

      const empty = path.join(temp.dir, 'zero-byte.db');
      writeFileSync(empty, '');
      const emptyIo = createMemoryIo();
      expect(await runCli(['db', 'preview', '--db', empty, '--days', '7'], emptyIo.io)).toBe(1);
      expect(emptyIo.stderr).toHaveLength(1);
      expect(emptyIo.stderr[0]).not.toContain('zero-byte.db');
    } finally {
      temp.cleanup();
    }
  });

  it('adds db preview and prune lines to the global help text', async () => {
    const run = createMemoryIo();
    expect(await runCli(['--help'], run.io)).toBe(0);
    const help = run.stdout.join('\n');
    expect(help).toContain('db');
    expect(help).toContain('db preview --db');
    expect(help).toContain('prune');
    expect(help).toContain('六位数字');
    expect(help).toContain('--days');
  });
});

describe('db prune CLI', () => {
  it('refuses non-interactive terminals without deleting anything', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      seedOldAndNew(dbPath);

      const input = new PassThrough();
      input.write('DELETE 123456\n');
      input.end();
      const run = createMemoryIo();
      const prompts: string[] = [];
      const code = await runCli(['db', 'prune', '--db', dbPath, '--days', '1'], {
        ...run.io,
        stdin: input,
        promptWrite: (chunk) => prompts.push(chunk),
      });
      expect(code).toBe(1);
      expect(run.stderr.join('\n')).toContain('非交互终端');
      expect(run.stdout.join('\n')).toContain('早于 1 天前的行数：1');
      expect(run.stdout.join('\n')).toContain('所有群');
      expect(prompts).toEqual([]);
      expect(countMessages(dbPath)).toBe(2);
    } finally {
      temp.cleanup();
    }
  });

  it('deletes only after the per-run code line and reports the actual count', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const oldTimestamp = Date.now() - 2 * DAY_MS;
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, {
          messageId: 'old-1',
          timestamp: oldTimestamp,
          senderId: 'u-old',
          text: 'old secret',
        });
        insertMessage(db, { messageId: 'new-1', timestamp: Date.now(), text: 'new secret' });
        insertNote(db, { userId: 'u-old', updatedAt: 1 });
        insertSummary(db, 'keep summary');
      } finally {
        db.close();
      }

      const input = createTtyInput();
      const run = createMemoryIo();
      const prompts: string[] = [];
      const sigintListenersBefore = process.listenerCount('SIGINT');
      await withTtyStdout(async () => {
        const code = await runCli(['db', 'prune', '--db', dbPath, '--days', '1'], {
          ...run.io,
          stdin: input,
          promptWrite: (chunk) => {
            prompts.push(chunk);
            const confirmationCode = extractConfirmationCode(prompts);
            queueMicrotask(() => input.write(`DELETE ${confirmationCode}\n`));
          },
        });
        expect(code).toBe(0);
      });

      expect(run.stderr).toEqual([]);
      const output = run.stdout.join('\n');
      expect(output).toContain('预览范围：过去 1 天');
      expect(output).toContain('消息总行数：2');
      expect(output).toContain('早于 1 天前的行数：1');
      expect(output).toContain('所有群');
      expect(output).toContain('不可撤销');
      expect(output).toContain('已删除 1 条旧消息。');
      expect(output.indexOf('早于 1 天前的行数：1')).toBeLessThan(
        output.indexOf('已删除 1 条旧消息。'),
      );
      expect(prompts.join('')).toMatch(/DELETE \d{6}/);
      expect(input.isPaused()).toBe(true);
      expect(process.listenerCount('SIGINT')).toBe(sigintListenersBefore);

      const after = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(after.prepare('SELECT message_id FROM messages').all()).toEqual([
          { message_id: 'new-1' },
        ]);
        expect(after.prepare('SELECT note FROM member_notes').get()).toEqual({
          note: 'note-u-old',
        });
        expect(
          Number(
            after.prepare('SELECT pruned_last_activity_at FROM member_notes').get()?.[
              'pruned_last_activity_at'
            ],
          ),
        ).toBe(oldTimestamp);
        expect(after.prepare('SELECT summary FROM group_summaries').get()).toEqual({
          summary: 'keep summary',
        });
        expect(
          Number(
            after
              .prepare('SELECT COUNT(*) AS cnt FROM messages_fts WHERE messages_fts MATCH ?')
              .get('secret')?.['cnt'],
          ),
        ).toBeGreaterThan(0);
      } finally {
        after.close();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('rejects stale words, wrong or altered codes, EOF, overlong lines and pre-buffered input', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'old-1', timestamp: Date.now() - 2 * DAY_MS });
      } finally {
        db.close();
      }

      const cases: readonly {
        readonly label: string;
        readonly respond: (input: PassThrough, code: string) => void;
      }[] = [
        { label: 'old DELETE', respond: (input) => input.write('DELETE\n') },
        {
          label: 'wrong code',
          respond: (input, code) =>
            input.write(`DELETE ${code === '000000' ? '000001' : '000000'}\n`),
        },
        { label: 'lowercase', respond: (input, code) => input.write(`delete ${code}\n`) },
        { label: 'leading space', respond: (input, code) => input.write(` DELETE ${code}\n`) },
        { label: 'double space', respond: (input, code) => input.write(`DELETE  ${code}\n`) },
        { label: 'trailing space', respond: (input, code) => input.write(`DELETE ${code} \n`) },
        { label: 'eof', respond: (input) => input.end() },
        { label: 'overlong', respond: (input) => input.write('x'.repeat(200)) },
      ];

      for (const testCase of cases) {
        const input = createTtyInput();
        const run = createMemoryIo();
        const prompts: string[] = [];
        const listenersBefore = process.listenerCount('SIGINT');
        await withTtyStdout(async () => {
          const code = await runCli(['db', 'prune', '--db', dbPath, '--days', '1'], {
            ...run.io,
            stdin: input,
            promptWrite: (chunk) => {
              prompts.push(chunk);
              const confirmationCode = extractConfirmationCode(prompts);
              queueMicrotask(() => testCase.respond(input, confirmationCode));
            },
          });
          expect(code, testCase.label).toBe(1);
        });
        expect(run.stdout.join('\n'), testCase.label).toContain('已取消，未删除任何数据。');
        expect(countMessages(dbPath), testCase.label).toBe(1);
        expect(input.isPaused(), testCase.label).toBe(true);
        expect(process.listenerCount('SIGINT'), testCase.label).toBe(listenersBefore);
      }

      const prefilledInput = createTtyInput();
      prefilledInput.write('DELETE\n');
      prefilledInput.end();
      const prefilledRun = createMemoryIo();
      await withTtyStdout(async () => {
        const code = await runCli(['db', 'prune', '--db', dbPath, '--days', '1'], {
          ...prefilledRun.io,
          stdin: prefilledInput,
          promptWrite: () => undefined,
        });
        expect(code).toBe(1);
      });
      expect(prefilledRun.stdout.join('\n')).toContain('已取消，未删除任何数据。');
      expect(countMessages(dbPath)).toBe(1);
    } finally {
      temp.cleanup();
    }
  });

  it('cancels on SIGINT without killing the process and releases the lock', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'old-1', timestamp: Date.now() - 2 * DAY_MS });
      } finally {
        db.close();
      }

      const input = createTtyInput();
      const run = createMemoryIo();
      const listenersBefore = process.listenerCount('SIGINT');
      await withTtyStdout(async () => {
        const code = await runCli(['db', 'prune', '--db', dbPath, '--days', '1'], {
          ...run.io,
          stdin: input,
          promptWrite: (chunk) => {
            expect(chunk).toMatch(/DELETE \d{6}/);
            queueMicrotask(() => {
              const listeners = process.listeners('SIGINT');
              const lastListener = listeners[listeners.length - 1] as (() => void) | undefined;
              lastListener?.();
            });
          },
        });
        expect(code).toBe(1);
      });
      expect(run.stdout.join('\n')).toContain('已取消，未删除任何数据。');
      expect(countMessages(dbPath)).toBe(1);
      expect(input.isPaused()).toBe(true);
      expect(process.listenerCount('SIGINT')).toBe(listenersBefore);
    } finally {
      temp.cleanup();
    }
  });

  it('handles the strict boundary and repeated execution without asking again', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'before', timestamp: FIXED_NOW - 2 * DAY_MS - 1 });
        insertMessage(db, { messageId: 'boundary', timestamp: FIXED_NOW - 2 * DAY_MS });
        insertMessage(db, { messageId: 'after', timestamp: FIXED_NOW - 2 * DAY_MS + 1 });
      } finally {
        db.close();
      }

      const firstInput = createTtyInput();
      const firstRun = createMemoryIo();
      const firstPrompts: string[] = [];
      await withTtyStdout(async () => {
        const code = await runDbCommand(
          ['prune', '--db', dbPath, '--days', '2'],
          {
            ...firstRun.io,
            stdin: firstInput,
            promptWrite: (chunk) => {
              firstPrompts.push(chunk);
              const confirmationCode = extractConfirmationCode(firstPrompts);
              queueMicrotask(() => firstInput.write(`DELETE ${confirmationCode}\n`));
            },
          },
          { clock: { now: () => FIXED_NOW } },
        );
        expect(code).toBe(0);
      });
      expect(firstRun.stdout.join('\n')).toContain('早于 2 天前的行数：1');
      expect(firstRun.stdout.join('\n')).toContain('已删除 1 条旧消息。');
      expect(firstInput.isPaused()).toBe(true);

      const afterFirst = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          afterFirst
            .prepare('SELECT message_id FROM messages ORDER BY message_id')
            .all()
            .map((row) => row['message_id']),
        ).toEqual(['after', 'boundary']);
      } finally {
        afterFirst.close();
      }

      const secondInput = createTtyInput();
      const secondRun = createMemoryIo();
      const secondPrompts: string[] = [];
      await withTtyStdout(async () => {
        const code = await runDbCommand(
          ['prune', '--db', dbPath, '--days', '2'],
          {
            ...secondRun.io,
            stdin: secondInput,
            promptWrite: (chunk) => secondPrompts.push(chunk),
          },
          { clock: { now: () => FIXED_NOW } },
        );
        expect(code).toBe(0);
      });
      expect(secondPrompts).toEqual([]);
      expect(secondRun.stdout.join('\n')).toContain('消息总行数：2');
      expect(secondRun.stdout.join('\n')).toContain('早于 2 天前的行数：0');
      expect(secondRun.stdout.join('\n')).toContain('没有可清理的旧消息。');
      expect(countMessages(dbPath)).toBe(2);
    } finally {
      temp.cleanup();
    }
  });

  it('does not report failure when the success output throws after deletion', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      seedOldAndNew(dbPath);

      const input = createTtyInput();
      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const prompts: string[] = [];
      await withTtyStdout(async () => {
        const code = await runCli(['db', 'prune', '--db', dbPath, '--days', '1'], {
          stdout: (line) => {
            stdoutLines.push(line);
            if (line.includes('已删除')) {
              throw new Error('stdout failed');
            }
          },
          stderr: (line) => stderrLines.push(line),
          stdin: input,
          promptWrite: (chunk) => {
            prompts.push(chunk);
            const confirmationCode = extractConfirmationCode(prompts);
            queueMicrotask(() => input.write(`DELETE ${confirmationCode}\n`));
          },
        });
        expect(code).toBe(0);
      });
      expect(stderrLines).toEqual([]);
      expect(countMessages(dbPath)).toBe(1);
    } finally {
      temp.cleanup();
    }
  });

  it('treats huge but safe day ranges as zero rows for preview and prune', async () => {
    const temp = createTempDir();
    try {
      const dbPath = createMigratedDb(temp.dir);
      const db = new DatabaseSync(dbPath);
      try {
        insertMessage(db, { messageId: 'm-1', timestamp: Date.now() });
      } finally {
        db.close();
      }

      const previewRun = createMemoryIo();
      expect(
        await runCli(['db', 'preview', '--db', dbPath, '--days', '100000'], previewRun.io),
      ).toBe(0);
      expect(previewRun.stderr).toEqual([]);
      expect(previewRun.stdout.join('\n')).toContain('早于 100000 天前的行数：0');

      const pruneRun = createMemoryIo();
      const prompts: string[] = [];
      expect(
        await runCli(['db', 'prune', '--db', dbPath, '--days', '100000'], {
          ...pruneRun.io,
          stdin: createTtyInput(),
          promptWrite: (chunk) => prompts.push(chunk),
        }),
      ).toBe(0);
      expect(prompts).toEqual([]);
      expect(pruneRun.stderr).toEqual([]);
      expect(pruneRun.stdout.join('\n')).toContain('没有可清理的旧消息。');
      expect(countMessages(dbPath)).toBe(1);
    } finally {
      temp.cleanup();
    }
  });

  it('reports sanitized Chinese errors without claiming a delete on bad databases', async () => {
    const temp = createTempDir();
    try {
      const emptyPath = path.join(temp.dir, 'bad.db');
      writeFileSync(emptyPath, '');
      const run = createMemoryIo();
      expect(await runCli(['db', 'prune', '--db', emptyPath, '--days', '1'], run.io)).toBe(1);
      expect(run.stderr).toHaveLength(1);
      expect(run.stderr[0]).toContain('[db]');
      expect(run.stderr[0]).not.toContain('bad.db');
      expect(run.stderr[0]).not.toContain(temp.dir);
      expect(run.stdout.join('\n')).not.toContain('已删除');
    } finally {
      temp.cleanup();
    }
  });
});
