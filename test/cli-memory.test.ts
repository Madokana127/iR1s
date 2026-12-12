import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runCli, type CliIo } from '../src/cli/index.js';
import { runMemoryCommand, type MemoryCommandOptions } from '../src/cli/memory.js';
import { APP_SLUG } from '../src/config/index.js';
import {
  DEFAULT_MIGRATIONS,
  SqliteStore,
  acquireDataDirLock,
  runMigrations,
} from '../src/store/index.js';

const NOW = 1_765_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const HOUR_START = Math.floor(NOW / HOUR_MS) * HOUR_MS;

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-cli-memory-`));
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

function createBotWithConfig(botDir: string): void {
  mkdirSync(path.join(botDir, 'data'), { recursive: true });
  writeFileSync(
    path.join(botDir, 'config.yaml'),
    `
adapter: sim
llm:
  providers:
    - name: local
      kind: openai
      baseUrl: http://127.0.0.1:9999/v1
      apiKey: sk-cli-memory-test
  slots:
    chat:
      provider: local
      model: m1
    vision:
      provider: local
      model: m1
groups:
  allowlist:
    - "10001"
memory:
  enabled: true
  summary:
    minNewMessages: 10
    minIntervalMinutes: 1
  profiles:
    enabled: true
  hourlyMaxTokens: 5000
`,
    'utf8',
  );
}

function dbPathFor(botDir: string): string {
  return path.join(botDir, 'data', `${APP_SLUG}.db`);
}

async function execMemory(options: MemoryCommandOptions): Promise<{
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
  readonly output: string;
  readonly errorOutput: string;
}> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMemoryCommand({
    ...options,
    info: (line) => out.push(line),
    errorOut: (line) => err.push(line),
  });
  return {
    code,
    out,
    err,
    output: out.join('\n'),
    errorOutput: err.join('\n'),
  };
}

async function withStore<T>(botDir: string, fn: (store: SqliteStore) => Promise<T>): Promise<T> {
  const store = await SqliteStore.open({ path: dbPathFor(botDir) });
  try {
    return await fn(store);
  } finally {
    await store.close();
  }
}

async function seedMemory(botDir: string): Promise<void> {
  await withStore(botDir, async (store) => {
    await store.upsertGroupSummary({
      platform: 'onebot11',
      groupId: 'g1',
      summary: '\x1b[31m红字摘要\x1b[0m',
      coveredUntilId: 7,
      updatedAt: NOW - 60_000,
    });
    await store.upsertMemberNote({
      platform: 'onebot11',
      groupId: 'g1',
      userId: 'u1',
      note: '喜欢猫\x1b[32m绿字\x1b[0m\u0007',
      updatedAt: NOW,
    });
    await store.upsertMemberNote({
      platform: 'onebot11',
      groupId: 'g1',
      userId: 'u2',
      note: '喜欢狗',
      updatedAt: NOW,
    });
    await store.forgetMemberMemory({
      platform: 'onebot11',
      groupId: 'g1',
      userId: 'u-opt',
    });
    await store.upsertGroupSummary({
      platform: 'sim',
      groupId: 'sg1',
      summary: 'sim 摘要',
      coveredUntilId: 1,
      updatedAt: NOW,
    });
    await store.upsertMemberNote({
      platform: 'sim',
      groupId: 'notes-only',
      userId: 'u9',
      note: '只有备注',
      updatedAt: NOW,
    });
    await store.forgetMemberMemory({ platform: 'sim', groupId: 'opt-only', userId: 'u8' });
    await store.addMemoryUsage(HOUR_START, 42);
  });
}

describe('memory CLI argument validation', () => {
  it('rejects missing --bot, config conflicts, unknown subcommands and stray flags', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-a');
      createBotWithConfig(botDir);

      const missingBot = createMemoryIo();
      expect(await runCli(['memory', 'show'], missingBot.io)).toBe(1);
      expect(missingBot.stderr.join('\n')).toContain('--bot');

      const both = createMemoryIo();
      expect(
        await runCli(
          ['memory', 'show', '--bot', botDir, '-c', path.join(botDir, 'config.yaml')],
          both.io,
        ),
      ).toBe(1);
      expect(both.stderr.join('\n')).toContain('不能同时指定');

      const configOnly = createMemoryIo();
      expect(
        await runCli(['memory', 'show', '-c', path.join(botDir, 'config.yaml')], configOnly.io),
      ).toBe(1);
      expect(configOnly.stderr.join('\n').length).toBeGreaterThan(0);

      const unknown = createMemoryIo();
      expect(await runCli(['memory', 'explode', '--bot', botDir], unknown.io)).toBe(1);
      expect(unknown.stderr.join('\n')).toContain('memory <show | forget>');

      const showYes = createMemoryIo();
      expect(await runCli(['memory', 'show', '--bot', botDir, '--yes'], showYes.io)).toBe(1);
      expect(showYes.stderr.join('\n')).toContain('不支持 --yes');

      const showUser = createMemoryIo();
      expect(await runCli(['memory', 'show', '--bot', botDir, '--user', 'u1'], showUser.io)).toBe(
        1,
      );
      expect(showUser.stderr.join('\n')).toContain('不支持 --user');

      const showExtra = createMemoryIo();
      expect(await runCli(['memory', 'show', 'extra', '--bot', botDir], showExtra.io)).toBe(1);
      expect(showExtra.stderr.join('\n')).toContain('多余参数');

      const forgetNoGroup = createMemoryIo();
      expect(await runCli(['memory', 'forget', '--bot', botDir, '--yes'], forgetNoGroup.io)).toBe(
        1,
      );
      expect(forgetNoGroup.stderr.join('\n')).toContain('--group');

      const forgetExtra = createMemoryIo();
      expect(
        await runCli(
          ['memory', 'forget', 'extra', '--bot', botDir, '--group', 'g1'],
          forgetExtra.io,
        ),
      ).toBe(1);
      expect(forgetExtra.stderr.join('\n')).toContain('多余参数');

      const badPlatform = createMemoryIo();
      expect(
        await runCli(['memory', 'show', '--bot', botDir, '--platform', 'matrix'], badPlatform.io),
      ).toBe(1);
      expect(badPlatform.stderr.join('\n')).toContain('--platform');

      // --platform / --user are only valid for memory.
      const wrongCommand = createMemoryIo();
      expect(await runCli(['run', '--platform', 'sim'], wrongCommand.io)).toBe(1);
      expect(wrongCommand.stderr.join('\n')).toContain('--platform');
      const wrongUserCommand = createMemoryIo();
      expect(await runCli(['doctor', '--user', 'u1'], wrongUserCommand.io)).toBe(1);
      expect(wrongUserCommand.stderr.join('\n')).toContain('--user');

      // --group with leading/trailing whitespace is rejected before touching the DB.
      const untrimmedShow = createMemoryIo();
      expect(
        await runCli(['memory', 'show', '--bot', botDir, '--group', ' g1 '], untrimmedShow.io),
      ).toBe(1);
      expect(untrimmedShow.stderr.join('\n')).toContain('群 ID 不能为空或含首尾空白');

      const untrimmedForget = createMemoryIo();
      expect(
        await runCli(
          ['memory', 'forget', '--bot', botDir, '--group', ' g1 ', '--yes'],
          untrimmedForget.io,
        ),
      ).toBe(1);
      expect(untrimmedForget.stderr.join('\n')).toContain('群 ID 不能为空或含首尾空白');

      const emptyShow = await execMemory({ action: 'show', botDir, groupId: '', now: () => NOW });
      expect(emptyShow.code).toBe(1);
      expect(emptyShow.errorOutput).toContain('群 ID 不能为空或含首尾空白');

      // A whitespace-only forget keeps the original missing --group message.
      const blankForget = await execMemory({
        action: 'forget',
        botDir,
        groupId: '   ',
        yes: true,
        now: () => NOW,
      });
      expect(blankForget.code).toBe(1);
      expect(blankForget.errorOutput).toContain('必须提供非空的 --group');
    } finally {
      temp.cleanup();
    }
  });
});

describe('memory show', () => {
  it('returns 0 on a missing DB or a pre-v14 DB without creating any files', async () => {
    const temp = createTempDir();
    try {
      const emptyBot = path.join(temp.dir, 'bot-empty');
      createBotWithConfig(emptyBot);
      const emptyRes = await execMemory({ action: 'show', botDir: emptyBot, now: () => NOW });
      expect(emptyRes.code).toBe(0);
      expect(emptyRes.output).toContain('暂无记忆数据');
      expect(readdirSync(path.join(emptyBot, 'data'))).toEqual([]);

      const oldBot = path.join(temp.dir, 'bot-old');
      createBotWithConfig(oldBot);
      const oldDbPath = dbPathFor(oldBot);
      const oldDb = new DatabaseSync(oldDbPath);
      try {
        oldDb.exec('PRAGMA journal_mode = WAL;');
        runMigrations(oldDb, DEFAULT_MIGRATIONS.slice(0, 13));
      } finally {
        oldDb.close();
      }
      const filesBefore = readdirSync(path.join(oldBot, 'data')).sort();
      expect(filesBefore).toEqual([`${APP_SLUG}.db`]);

      const oldRes = await execMemory({ action: 'show', botDir: oldBot, now: () => NOW });
      expect(oldRes.code).toBe(0);
      expect(oldRes.output).toContain('暂无记忆数据');
      expect(readdirSync(path.join(oldBot, 'data')).sort()).toEqual(filesBefore);
    } finally {
      temp.cleanup();
    }
  });

  it('reads without the data-dir lock while the bot is running and strips ANSI/control characters', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-live');
      createBotWithConfig(botDir);
      await seedMemory(botDir);

      const companionFiles = (): string[] =>
        [`${APP_SLUG}.db-wal`, `${APP_SLUG}.db-shm`].filter((name) =>
          existsSync(path.join(botDir, 'data', name)),
        );
      expect(companionFiles()).toEqual([]);

      const lock = await acquireDataDirLock(path.join(botDir, 'data'), {
        heartbeatIntervalMs: 0,
      });
      try {
        const res = await execMemory({ action: 'show', botDir, now: () => NOW });
        expect(res.code).toBe(0);
        expect(res.err).toEqual([]);
        expect(res.output).toContain('群 onebot11 / g1');
        expect(res.output).toContain('红字摘要');
        expect(res.output).toContain('喜欢猫');
        expect(res.output).toContain('喜欢狗');
        expect(res.output).toContain('成员备注: 2 条');
        expect(res.output).toContain('已退出成员: 1 人');
        expect(res.output).toContain('本小时已用 42 / 上限 5000 token');
        expect(res.output).not.toContain('\x1b');
        expect(res.output).not.toContain('\u0007');
        // The usage in the seeded hour is reported, regardless of the current wall clock.
        expect(res.output).toContain('群 sim / notes-only');
        expect(res.output).toContain('群 sim / opt-only');
        expect(companionFiles()).toEqual([]);
      } finally {
        await lock.release();
      }
    } finally {
      temp.cleanup();
    }
  });

  it('filters by --platform and --group and shows an empty tombstone as no summary', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-filter');
      createBotWithConfig(botDir);
      await seedMemory(botDir);
      await withStore(botDir, async (store) => {
        await store.insertMessage({
          platform: 'sim',
          groupId: 'tomb',
          messageId: 'tomb-1',
          sender: { userId: 'u1', nickname: '小明' },
          timestamp: NOW,
          segments: [{ type: 'text', text: '历史消息' }],
          isSelf: false,
        });
        await store.clearGroupMemory({
          platform: 'sim',
          groupId: 'tomb',
          clearedAt: NOW,
        });
      });

      const filtered = await execMemory({
        action: 'show',
        botDir,
        now: () => NOW,
        platform: 'onebot11',
        groupId: 'g1',
      });
      expect(filtered.code).toBe(0);
      expect(filtered.output).toContain('群 onebot11 / g1');
      expect(filtered.output).not.toContain('群 sim / sg1');
      expect(filtered.output).not.toContain('群 sim / notes-only');
      // Opt-out IDs are only listed when a group filter is used.
      expect(filtered.output).toContain('已退出成员: 1 人');
      expect(filtered.output).toContain('- u-opt');

      const tombstone = await execMemory({
        action: 'show',
        botDir,
        now: () => NOW,
        platform: 'sim',
        groupId: 'tomb',
      });
      expect(tombstone.code).toBe(0);
      expect(tombstone.output).toContain('群 sim / tomb');
      expect(tombstone.output).toContain('摘要: 无（已清空水位 coveredUntilId=');
      expect(tombstone.output).not.toContain('摘要 (更新于');
    } finally {
      temp.cleanup();
    }
  });
});

describe('memory forget confirmation and lock protection', () => {
  it('refuses non-interactive runs without --yes and cancels on an interactive "n" without touching the DB', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-confirm');
      createBotWithConfig(botDir);
      await seedMemory(botDir);

      const nonInteractive = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        isInteractive: false,
        now: () => NOW,
      });
      expect(nonInteractive.code).toBe(1);
      expect(nonInteractive.errorOutput).toContain('--yes');
      expect(
        await withStore(botDir, (store) =>
          store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' }),
        ),
      ).toMatchObject({ summary: '\x1b[31m红字摘要\x1b[0m' });

      const input = new PassThrough();
      const promptChunks: string[] = [];
      const declined = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        isInteractive: true,
        input,
        promptWrite: (chunk) => {
          promptChunks.push(chunk);
          queueMicrotask(() => input.write('n\n'));
        },
        now: () => NOW,
      });
      expect(declined.code).toBe(1);
      expect(promptChunks.join('')).toContain('确认清空群 sim / g1');
      expect(declined.output).toContain('已取消');
      expect(
        await withStore(botDir, (store) =>
          store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' }),
        ),
      ).toMatchObject({ summary: '\x1b[31m红字摘要\x1b[0m' });
    } finally {
      temp.cleanup();
    }
  });

  it('fails while the bot holds the data-dir lock and leaves the data untouched', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-locked');
      createBotWithConfig(botDir);
      await seedMemory(botDir);

      const lock = await acquireDataDirLock(path.join(botDir, 'data'), {
        heartbeatIntervalMs: 0,
      });
      try {
        const res = await execMemory({
          action: 'forget',
          botDir,
          groupId: 'g1',
          yes: true,
          now: () => NOW,
        });
        expect(res.code).toBe(1);
        expect(res.errorOutput).toContain('提示：memory forget 需要先停止正在运行的 bot 进程');
      } finally {
        await lock.release();
      }

      const summary = await withStore(botDir, (store) =>
        store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' }),
      );
      expect(summary).toMatchObject({ summary: '\x1b[31m红字摘要\x1b[0m' });
      expect(
        await withStore(botDir, (store) =>
          store.listMemberNotes({ platform: 'onebot11', groupId: 'g1' }),
        ),
      ).toHaveLength(2);
    } finally {
      temp.cleanup();
    }
  });
});

describe('memory forget writes', () => {
  it('forgets one member without touching other notes, opt-outs or the group summary', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-user');
      createBotWithConfig(botDir);
      await seedMemory(botDir);

      const res = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        platform: 'onebot11',
        user: 'u1',
        yes: true,
        now: () => NOW,
      });
      expect(res.code).toBe(0);
      expect(res.output).toContain('已删除成员 u1 的 1 条备注');
      expect(res.output).toContain('群 onebot11 / g1');
      expect(res.output).toContain('登记为退出记忆');

      await withStore(botDir, async (store) => {
        const notes = await store.listMemberNotes({ platform: 'onebot11', groupId: 'g1' });
        expect(notes.map((note) => note.userId)).toEqual(['u2']);
        expect(
          await store.isMemoryOptedOut({ platform: 'onebot11', groupId: 'g1', userId: 'u1' }),
        ).toBe(true);
        expect(
          await store.isMemoryOptedOut({ platform: 'onebot11', groupId: 'g1', userId: 'u-opt' }),
        ).toBe(true);
        expect(await store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' })).toMatchObject({
          summary: '\x1b[31m红字摘要\x1b[0m',
        });
        expect(await store.getGroupSummary({ platform: 'sim', groupId: 'sg1' })).toMatchObject({
          summary: 'sim 摘要',
        });
      });
    } finally {
      temp.cleanup();
    }
  });

  it('reports a missing member note when --user matches nothing', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-user-missing');
      createBotWithConfig(botDir);
      await seedMemory(botDir);

      const res = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        platform: 'onebot11',
        user: 'u-missing',
        yes: true,
        now: () => NOW,
      });
      expect(res.code).toBe(0);
      expect(res.output).toContain('未找到该成员的备注');
      expect(res.output).toContain('已删除成员 u-missing 的 0 条备注');

      await withStore(botDir, async (store) => {
        expect(
          await store.isMemoryOptedOut({
            platform: 'onebot11',
            groupId: 'g1',
            userId: 'u-missing',
          }),
        ).toBe(true);
        expect(
          (await store.listMemberNotes({ platform: 'onebot11', groupId: 'g1' })).map(
            (note) => note.userId,
          ),
        ).toEqual(['u1', 'u2']);
      });
    } finally {
      temp.cleanup();
    }
  });

  it('clears the whole group with a tombstone watermark while keeping opt-outs and other groups', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-group');
      createBotWithConfig(botDir);
      await seedMemory(botDir);
      const maxId = await withStore(botDir, async (store) => {
        for (let index = 0; index < 10; index += 1) {
          await store.insertMessage({
            platform: 'onebot11',
            groupId: 'g1',
            messageId: `m-${index}`,
            sender: { userId: 'u1', nickname: '小明' },
            timestamp: NOW + index,
            segments: [{ type: 'text', text: `消息 ${index}` }],
            isSelf: false,
          });
        }
        const messages = await store.listMessagesAfter('onebot11', 'g1', 0, 100);
        return messages[messages.length - 1]!.id;
      });

      const res = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        platform: 'onebot11',
        yes: true,
        now: () => NOW,
      });
      expect(res.code).toBe(0);
      expect(res.output).toContain('已清空群 onebot11 / g1');
      expect(res.output).toContain('摘要 1 条，备注 2 条');

      await withStore(botDir, async (store) => {
        expect(await store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' })).toEqual({
          platform: 'onebot11',
          groupId: 'g1',
          summary: '',
          coveredUntilId: maxId,
          updatedAt: NOW,
        });
        expect(await store.listMemberNotes({ platform: 'onebot11', groupId: 'g1' })).toEqual([]);
        expect(
          await store.isMemoryOptedOut({ platform: 'onebot11', groupId: 'g1', userId: 'u-opt' }),
        ).toBe(true);
        expect(await store.getGroupSummary({ platform: 'sim', groupId: 'sg1' })).toMatchObject({
          summary: 'sim 摘要',
        });
        expect(
          await store.listMemberNotes({ platform: 'sim', groupId: 'notes-only' }),
        ).toHaveLength(1);
      });

      // A second clear has nothing left to delete but must still refresh the tombstone watermark.
      const second = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        platform: 'onebot11',
        yes: true,
        now: () => NOW + 60_000,
      });
      expect(second.code).toBe(0);
      expect(second.output).toContain('当前无已存摘要或备注，已更新清空水位');
      expect(second.output).toContain(`coveredUntilId=${maxId}`);
      expect(second.output).toContain('摘要 0 条，备注 0 条');
      await withStore(botDir, async (store) => {
        expect(await store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' })).toEqual({
          platform: 'onebot11',
          groupId: 'g1',
          summary: '',
          coveredUntilId: maxId,
          updatedAt: NOW + 60_000,
        });
      });
    } finally {
      temp.cleanup();
    }
  });

  it('refuses to report success when --platform or the default adapter does not match the group', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-wrong-platform');
      createBotWithConfig(botDir); // config.adapter is sim
      await seedMemory(botDir); // seeded data lives under onebot11 / g1

      const explicitWrong = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        platform: 'qqbot',
        yes: true,
        now: () => NOW,
      });
      expect(explicitWrong.code).toBe(1);
      expect(explicitWrong.errorOutput).toContain('未找到群 qqbot / g1 可清空的记忆或消息记录');
      expect(explicitWrong.errorOutput).toContain('--platform / --group 不匹配');

      // Omitting --platform uses config.adapter (sim), which also has no g1 rows.
      const omitted = await execMemory({
        action: 'forget',
        botDir,
        groupId: 'g1',
        yes: true,
        now: () => NOW,
      });
      expect(omitted.code).toBe(1);
      expect(omitted.errorOutput).toContain('未找到群 sim / g1');

      await withStore(botDir, async (store) => {
        expect(await store.getGroupSummary({ platform: 'onebot11', groupId: 'g1' })).toMatchObject({
          summary: '\x1b[31m红字摘要\x1b[0m',
        });
        expect(
          (await store.listMemberNotes({ platform: 'onebot11', groupId: 'g1' })).map(
            (note) => note.userId,
          ),
        ).toEqual(['u1', 'u2']);
        expect(await store.getGroupSummary({ platform: 'sim', groupId: 'g1' })).toBeNull();
        expect(await store.getGroupSummary({ platform: 'qqbot', groupId: 'g1' })).toBeNull();
      });
    } finally {
      temp.cleanup();
    }
  });
});

describe('runCli memory dispatch', () => {
  it('routes show and forget through the CLI entrypoint and documents the command in help', async () => {
    const temp = createTempDir();
    try {
      const botDir = path.join(temp.dir, 'bot-e2e');
      createBotWithConfig(botDir);
      await seedMemory(botDir);

      const showIo = createMemoryIo();
      expect(await runCli(['memory', 'show', '--bot', botDir], showIo.io)).toBe(0);
      const showOutput = showIo.stdout.join('\n');
      expect(showOutput).toContain('记忆配置:');
      expect(showOutput).toContain('群 onebot11 / g1');
      expect(showOutput).toContain('红字摘要');
      expect(showOutput).not.toContain('\x1b');
      expect(showIo.stderr).toEqual([]);

      const forgetIo = createMemoryIo();
      expect(
        await runCli(
          [
            'memory',
            'forget',
            '--bot',
            botDir,
            '--group',
            'g1',
            '--platform',
            'onebot11',
            '--user',
            'u2',
            '--yes',
          ],
          forgetIo.io,
        ),
      ).toBe(0);
      expect(forgetIo.stdout.join('\n')).toContain('已删除成员 u2');

      await withStore(botDir, async (store) => {
        expect(
          await store.isMemoryOptedOut({
            platform: 'onebot11',
            groupId: 'g1',
            userId: 'u2',
          }),
        ).toBe(true);
        expect(
          await store.isMemoryOptedOut({ platform: 'sim', groupId: 'sg1', userId: 'u2' }),
        ).toBe(false);
      });

      const helpIo = createMemoryIo();
      expect(await runCli(['--help'], helpIo.io)).toBe(0);
      const help = helpIo.stdout.join('\n');
      expect(help).toContain('memory');
      expect(help).toContain('--platform');
      expect(help).toContain('--user');
      expect(help).toContain('memory show');
    } finally {
      temp.cleanup();
    }
  });
});
