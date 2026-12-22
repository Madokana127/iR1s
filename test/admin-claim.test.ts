import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { stringify as stringifyYaml } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import { runCli } from '../src/cli/index.js';
import { runDoctor } from '../src/cli/doctor.js';
import { loadConfig } from '../src/config/index.js';
import {
  ADMIN_CLAIM_FILE_NAME,
  AdminClaimManager,
  DynamicAdminStore,
  adminClaimFilePath,
  adminPrincipalsFilePath,
  createAdminClaimToken,
  getAdminClaimStatus,
  hashAdminClaimToken,
  readDynamicAdminPrincipalsSync,
  writeDynamicAdminPrincipals,
  type DynamicAdminPrincipal,
} from '../src/core/admin-claim.js';
import { redactMngrMessageForStore } from '../src/core/admin.js';
import { extractPlainText, type ChatMessage } from '../src/core/events.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import { SqliteStore } from '../src/store/index.js';

const BASE_NOW = 1_797_776_000_000;
const GROUP_ID = 'group-a';
const SELF_BOT_ID = 'sim-bot';
const TEST_TOKEN_PATTERN = /adm_[A-Za-z0-9_-]{32}/;

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempRoot(prefix = 'ir1s-m9-10-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeBotConfig(
  botDir: string,
  options: {
    readonly adminUsers?: readonly {
      readonly platform: 'sim' | 'qqbot';
      readonly userId: string;
    }[];
    readonly commandPrefix?: string;
    readonly knownBotIds?: readonly string[];
    readonly baseUrl?: string;
  } = {},
): void {
  mkdirSync(botDir, { recursive: true });
  const tier = {
    allowNonMention: false,
    baseProbability: 0,
    debounceMs: 0,
    maxCoalesceMs: 0,
  };
  const config = {
    adapter: 'sim',
    llm: {
      providers: [
        {
          name: 'fake-admin-claim',
          kind: 'openai',
          baseUrl: options.baseUrl ?? 'http://127.0.0.1:1/v1',
          apiKey: 'sk-claim-test-placeholder',
        },
      ],
      slots: {
        chat: { provider: 'fake-admin-claim', model: 'fake-chat' },
        vision: { provider: 'fake-admin-claim', model: 'fake-vision' },
      },
    },
    store: { dataDir: path.join(botDir, 'data') },
    groups: { allowlist: [GROUP_ID] },
    persona: { file: null },
    admin: {
      users: [...(options.adminUsers ?? [])],
      commandPrefix: options.commandPrefix ?? '/',
    },
    logging: { level: 'debug', format: 'json', timestamp: 'off' },
    budget: { dailyTokens: 100_000, perGroupDailyTokens: 100_000 },
    send: { accountPerMinute: 1_000, groupPerMinute: 1_000, dailyMaxMessages: 10_000 },
    humanize: {
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      replyProbabilityWhenMentioned: 0,
      atProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
      dedupRecentCount: 0,
    },
    behavior: {
      knownBotIds: [...(options.knownBotIds ?? ['known-bot-1'])],
      mentionDebounceMs: 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      maxSessions: 16,
      tiers: { quiet: tier, normal: tier, lively: tier },
    },
    media: { enabled: false },
    memory: { enabled: false, profiles: { enabled: false } },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: false },
  };
  writeFileSync(path.join(botDir, 'config.yaml'), stringifyYaml(config), 'utf8');
}

function createCliIo(): {
  readonly io: { stdout: (line: string) => void; stderr: (line: string) => void };
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    },
    stdout,
    stderr,
  };
}

function extractToken(stdout: readonly string[]): string {
  const match = stdout.join('\n').match(TEST_TOKEN_PATTERN);
  if (match === null) {
    throw new Error(`token not found in stdout: ${stdout.join('\n')}`);
  }
  return match[0];
}

class RecordingSilentLlm implements LlmClient {
  readonly provider = 'fake-admin-claim';
  readonly kind = 'openai' as const;
  readonly model = 'fake-chat';
  readonly requests: LlmChatRequest[] = [];

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve({
      text: '',
      toolCalls: [{ id: 'silent-1', name: 'stay_silent', arguments: { reason: '测试静默' } }],
      stopReason: 'tool_use',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
  }
}

interface ClaimRuntimeHarness {
  readonly root: string;
  readonly botDir: string;
  readonly configPath: string;
  readonly dataDir: string;
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly llm: RecordingSilentLlm;
  readonly sent: string[];
  readonly logs: string[];
  emit(message: ChatMessage): Promise<void>;
  sendText(params: {
    readonly messageId: string;
    readonly userId: string;
    readonly text: string;
    readonly mentionBot?: boolean;
    readonly isBot?: boolean;
    readonly isHistoryBackfill?: boolean;
    readonly isSelf?: boolean;
  }): Promise<void>;
  close(): Promise<void>;
}

async function createClaimRuntimeHarness(options?: {
  readonly clockStartMs?: number;
  readonly adminUsers?: readonly { readonly platform: 'sim' | 'qqbot'; readonly userId: string }[];
  readonly commandPrefix?: string;
  readonly knownBotIds?: readonly string[];
  readonly root?: string;
  readonly botDir?: string;
  readonly reusedBotDir?: boolean;
}): Promise<ClaimRuntimeHarness> {
  const root = options?.root ?? createTempRoot();
  const botDir = options?.botDir ?? path.join(root, 'bot');
  if (options?.reusedBotDir !== true) {
    writeBotConfig(botDir, {
      ...(options?.adminUsers !== undefined ? { adminUsers: options.adminUsers } : {}),
      ...(options?.commandPrefix !== undefined ? { commandPrefix: options.commandPrefix } : {}),
      ...(options?.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
    });
  }
  const dataDir = path.join(botDir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const configPath = path.join(botDir, 'config.yaml');
  const loaded = loadConfig({
    botDir,
    cwd: botDir,
    env: {},
    platform: 'linux',
    homeDir: '/home/tester',
  });
  const clock = new ManualClock(options?.clockStartMs ?? Date.now());
  const store = await SqliteStore.open({ path: path.join(dataDir, 'ir1s.db') });
  const sent: string[] = [];
  const logs: string[] = [];
  const adapter = new SimAdapter({
    groupId: GROUP_ID,
    botUserId: SELF_BOT_ID,
    botNickname: '小测',
    clock,
    enableStdin: false,
    output: () => undefined,
    onSend: (_groupId, message) => {
      sent.push(extractPlainText(message.segments));
      return 'confirm';
    },
  });
  const llm = new RecordingSilentLlm();
  const runtime = await BotRuntime.create({
    config: loaded.config,
    adapter,
    store,
    clock,
    llmClient: llm,
    random: () => 0.1,
    logWriter: (line) => logs.push(line),
  });
  await runtime.start();
  const harness: ClaimRuntimeHarness = {
    root,
    botDir,
    configPath,
    dataDir,
    clock,
    store,
    runtime,
    adapter,
    llm,
    sent,
    logs,
    async emit(message) {
      await adapter.emitEvent({ type: 'message.created', message });
      await runtime.flushEvents();
      await clock.advanceBy(0);
      await runtime.flushEvents();
    },
    async sendText(params) {
      const time = clock.now();
      const message: ChatMessage = {
        platform: 'sim',
        groupId: GROUP_ID,
        messageId: params.messageId,
        sender: {
          userId: params.userId,
          nickname: '群友',
          ...(params.isBot === true ? { isBot: true } : {}),
        },
        timestamp: time,
        segments:
          params.mentionBot === true
            ? [
                { type: 'at', userId: SELF_BOT_ID, name: '小测' },
                { type: 'text', text: ` ${params.text}` },
              ]
            : [{ type: 'text', text: params.text }],
        isSelf: params.isSelf ?? false,
        ...(params.isHistoryBackfill === true ? { isHistoryBackfill: true } : {}),
      };
      await harness.emit(message);
    },
    async close() {
      await runtime.stop();
      await store.close();
    },
  };
  return harness;
}

describe('/mngr message redaction', () => {
  it('replaces token arguments including extra args and strips raw payloads', () => {
    const base = {
      platform: 'sim' as const,
      groupId: GROUP_ID,
      messageId: 'redact-1',
      sender: { userId: 'member-1', nickname: '群友' },
      timestamp: BASE_NOW,
      isSelf: false,
    };
    const withAt: ChatMessage = {
      ...base,
      segments: [
        { type: 'at', userId: SELF_BOT_ID, name: '小测' },
        {
          type: 'text',
          text: ' /mngr adm_TOP_SECRET_TOKEN',
          raw: { content: 'adm_TOP_SECRET_TOKEN' },
        },
      ],
    };
    const redacted = redactMngrMessageForStore(withAt, '/');
    expect(JSON.stringify(redacted)).not.toContain('adm_TOP_SECRET_TOKEN');
    expect(extractPlainText(redacted.segments)).toContain('/mngr [REDACTED]');
    expect(JSON.stringify(redacted.segments[0])).toContain('sim-bot');

    const extraArgs: ChatMessage = {
      ...base,
      messageId: 'redact-2',
      segments: [{ type: 'text', text: '/mngr first second third' }],
    };
    expect(extractPlainText(redactMngrMessageForStore(extraArgs, '/').segments)).toBe(
      '/mngr [REDACTED]',
    );
  });
});

describe('AdminClaimManager and DynamicAdminStore', () => {
  it('creates hashed one-time tokens with 0600 files and strictly consumes them once', async () => {
    const root = createTempRoot();
    const dataDir = path.join(root, 'data');
    const created = await createAdminClaimToken(dataDir, { ttlSeconds: 120, nowMs: BASE_NOW });
    expect(created.token).toMatch(/^adm_[A-Za-z0-9_-]{32}$/);
    expect(created.token).toHaveLength(36);
    expect(created.tokenHash).toBe(hashAdminClaimToken(created.token));
    expect(created.expiresAt).toBe(BASE_NOW + 120_000);

    const claimPath = adminClaimFilePath(dataDir);
    expect(existsSync(claimPath)).toBe(true);
    const rawText = readFileSync(claimPath, 'utf8');
    expect(rawText).not.toContain(created.token);
    const record = JSON.parse(rawText) as Record<string, unknown>;
    expect(record).toEqual({
      version: 1,
      tokenHash: created.tokenHash,
      createdAt: BASE_NOW,
      expiresAt: BASE_NOW + 120_000,
      failedAttempts: 0,
    });
    if (process.platform !== 'win32') {
      expect(statSync(claimPath).mode & 0o777).toBe(0o600);
      expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    }

    const manager = new AdminClaimManager({ dataDir });
    expect(manager.hasPendingClaimToken()).toBe(true);
    expect(manager.isAuthorized('sim', 'member-1')).toBe(false);
    const claimed = await manager.claimWithToken({
      platform: 'sim',
      userId: 'member-1',
      token: `  ${created.token}  `,
      nowMs: BASE_NOW + 1_000,
    });
    expect(claimed).toEqual({ ok: true, alreadyAdmin: false });
    expect(existsSync(claimPath)).toBe(false);
    expect(manager.hasPendingClaimToken()).toBe(false);
    expect(manager.isAuthorized('sim', 'member-1')).toBe(true);

    const principalsPath = adminPrincipalsFilePath(dataDir);
    const principalsRaw = readFileSync(principalsPath, 'utf8');
    expect(principalsRaw).not.toContain(created.token);
    if (process.platform !== 'win32') {
      expect(statSync(principalsPath).mode & 0o777).toBe(0o600);
    }
    expect(readDynamicAdminPrincipalsSync(dataDir)).toEqual([
      { platform: 'sim', userId: 'member-1', claimedAt: BASE_NOW + 1_000 },
    ]);

    // Second consumption is rejected silently with no active token.
    const replay = await manager.claimWithToken({
      platform: 'sim',
      userId: 'member-2',
      token: created.token,
      nowMs: BASE_NOW + 2_000,
    });
    expect(replay).toEqual({ ok: false, reason: 'no_active_token' });
    expect(manager.isAuthorized('sim', 'member-2')).toBe(false);
  });

  it('enforces concurrency, expiry, brute-force burn, identity guards and hot principal refresh', async () => {
    const root = createTempRoot();
    const dataDir = path.join(root, 'data');
    const manager = new AdminClaimManager({ dataDir });

    // Concurrent claims race safely: exactly one succeeds.
    const concurrentToken = await createAdminClaimToken(dataDir, {
      ttlSeconds: 60,
      nowMs: BASE_NOW,
    });
    const concurrentResults = await Promise.all([
      manager.claimWithToken({
        platform: 'sim',
        userId: 'race-a',
        token: concurrentToken.token,
        nowMs: BASE_NOW + 10,
      }),
      manager.claimWithToken({
        platform: 'sim',
        userId: 'race-b',
        token: concurrentToken.token,
        nowMs: BASE_NOW + 10,
      }),
    ]);
    expect(concurrentResults.filter((item) => item.ok)).toHaveLength(1);
    expect(
      readDynamicAdminPrincipalsSync(dataDir).filter((item) => item.userId.startsWith('race-')),
    ).toHaveLength(1);

    // Identity guards never consume a valid token.
    const guardToken = await createAdminClaimToken(dataDir, { ttlSeconds: 60, nowMs: BASE_NOW });
    expect(
      await manager.claimWithToken({
        platform: 'sim',
        userId: 'sim-nick:临时',
        token: guardToken.token,
        nowMs: BASE_NOW + 1,
      }),
    ).toEqual({ ok: false, reason: 'ephemeral_sim_user' });
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: 'known-bot-1',
        token: guardToken.token,
        nowMs: BASE_NOW + 1,
        knownBotIds: new Set(['known-bot-1']),
      }),
    ).toEqual({ ok: false, reason: 'forbidden_principal' });
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: '   ',
        token: guardToken.token,
        nowMs: BASE_NOW + 1,
      }),
    ).toEqual({ ok: false, reason: 'forbidden_principal' });
    expect(getAdminClaimStatus(dataDir, BASE_NOW + 1)).toMatchObject({
      exists: true,
      active: true,
    });
    const guardClaim = await manager.claimWithToken({
      platform: 'qqbot',
      userId: 'MEMBER_OPENID_GUARD',
      token: guardToken.token,
      nowMs: BASE_NOW + 2,
    });
    expect(guardClaim).toEqual({ ok: true, alreadyAdmin: false });

    // Expired token is removed and rejected.
    const expiring = await createAdminClaimToken(dataDir, { ttlSeconds: 30, nowMs: BASE_NOW });
    const expired = await manager.claimWithToken({
      platform: 'qqbot',
      userId: 'MEMBER_OPENID_EXPIRED',
      token: expiring.token,
      nowMs: BASE_NOW + 30_001,
    });
    expect(expired).toEqual({ ok: false, reason: 'expired' });
    expect(existsSync(adminClaimFilePath(dataDir))).toBe(false);

    // Five wrong attempts burn the active token.
    const burnToken = await createAdminClaimToken(dataDir, { ttlSeconds: 60, nowMs: BASE_NOW });
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect(
        await manager.claimWithToken({
          platform: 'qqbot',
          userId: 'MEMBER_OPENID_BURN',
          token: `wrong-${attempt}`,
          nowMs: BASE_NOW + attempt,
        }),
      ).toEqual({ ok: false, reason: 'mismatch' });
      const record = JSON.parse(readFileSync(adminClaimFilePath(dataDir), 'utf8')) as Record<
        string,
        unknown
      >;
      expect(record['failedAttempts']).toBe(attempt);
    }
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: 'MEMBER_OPENID_BURN',
        token: 'wrong-5',
        nowMs: BASE_NOW + 5,
      }),
    ).toEqual({ ok: false, reason: 'burned' });
    expect(existsSync(adminClaimFilePath(dataDir))).toBe(false);
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: 'MEMBER_OPENID_BURN',
        token: burnToken.token,
        nowMs: BASE_NOW + 6,
      }),
    ).toEqual({ ok: false, reason: 'no_active_token' });

    // Corrupt claim file is safely unlinked.
    writeFileSync(adminClaimFilePath(dataDir), '{broken json', 'utf8');
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: 'MEMBER_OPENID_CORRUPT',
        token: 'anything',
        nowMs: BASE_NOW + 7,
      }),
    ).toEqual({ ok: false, reason: 'no_active_token' });
    expect(existsSync(adminClaimFilePath(dataDir))).toBe(false);

    // Dynamic principals cache detects external revoke/restore immediately.
    const store = new DynamicAdminStore({ dataDir });
    expect(store.isAuthorized('qqbot', 'MEMBER_OPENID_GUARD')).toBe(true);
    expect(store.isAuthorized('sim', 'sim-nick:临时')).toBe(false);
    await writeDynamicAdminPrincipals(
      dataDir,
      readDynamicAdminPrincipalsSync(dataDir).filter(
        (item) => item.userId !== 'MEMBER_OPENID_GUARD',
      ),
    );
    expect(store.isAuthorized('qqbot', 'MEMBER_OPENID_GUARD')).toBe(false);
    await writeDynamicAdminPrincipals(dataDir, [
      { platform: 'qqbot', userId: 'MEMBER_OPENID_GUARD', claimedAt: BASE_NOW + 9 },
    ]);
    expect(store.isAuthorized('qqbot', 'MEMBER_OPENID_GUARD')).toBe(true);
  });
});

describe('ir1s admin CLI', () => {
  it('validates arguments and supports token/list/revoke with static and dynamic admins', async () => {
    const root = createTempRoot();
    const botDir = path.join(root, 'bot');
    writeBotConfig(botDir, {
      adminUsers: [
        { platform: 'sim', userId: 'static-admin' },
        { platform: 'sim', userId: 'both-user' },
      ],
    });
    const configPath = path.join(botDir, 'config.yaml');
    const dataDir = path.join(botDir, 'data');

    const helpIo = createCliIo();
    expect(await runCli(['admin', '--help'], helpIo.io)).toBe(0);
    expect(helpIo.stdout.join('\n')).toContain('admin token');
    expect(helpIo.stdout.join('\n')).toContain('admin revoke');

    const invalidArgv = [
      ['admin'],
      ['admin', 'bogus'],
      ['admin', 'token', '--bot', botDir, '--config', configPath],
      ['admin', 'token', '--ttl', '29', '--bot', botDir],
      ['admin', 'token', '--ttl', '3601', '--bot', botDir],
      ['admin', 'token', '--ttl', 'abc', '--bot', botDir],
      ['admin', 'list', '--ttl', '30', '--bot', botDir],
      ['admin', 'list', '--user', 'u1', '--bot', botDir],
      ['admin', 'revoke', '--all', '--ttl', '30', '--bot', botDir],
      ['admin', 'revoke', '--bot', botDir],
      ['admin', 'revoke', '--user', 'u1', '--all', '--bot', botDir],
      ['admin', 'token', 'extra', '--bot', botDir],
      ['admin', 'token', '--bot', '   '],
    ];
    for (const argv of invalidArgv) {
      const run = createCliIo();
      expect(await runCli(argv, run.io), argv.join(' ')).toBe(1);
      expect(run.stderr.length, argv.join(' ')).toBeGreaterThan(0);
    }

    const tokenIo = createCliIo();
    expect(await runCli(['admin', 'token', '--bot', botDir, '--ttl', '120'], tokenIo.io)).toBe(0);
    const token = extractToken(tokenIo.stdout);
    const tokenOut = tokenIo.stdout.join('\n');
    expect(tokenOut).toContain(`/mngr ${token}`);
    expect(tokenOut).toContain(`@机器人 /mngr ${token}`);
    const claimRaw = readFileSync(path.join(dataDir, ADMIN_CLAIM_FILE_NAME), 'utf8');
    expect(claimRaw).not.toContain(token);
    const record = JSON.parse(claimRaw) as Record<string, unknown>;
    expect(record['tokenHash']).toBe(`sha256:${createHash('sha256').update(token).digest('hex')}`);
    expect((record['expiresAt'] as number) - (record['createdAt'] as number)).toBe(120_000);
    if (process.platform !== 'win32') {
      expect(statSync(path.join(dataDir, ADMIN_CLAIM_FILE_NAME)).mode & 0o777).toBe(0o600);
    }

    const listIo = createCliIo();
    expect(await runCli(['admin', 'list', '-c', configPath], listIo.io)).toBe(0);
    const listText = listIo.stdout.join('\n');
    expect(listText).toContain('静态配置管理员');
    expect(listText).toContain('[sim] static-admin');
    expect(listText).toContain('动态绑定管理员');
    expect(listText).toContain('待认领一次性令牌：有效');
    expect(listText).not.toContain(token);

    // Claim the token for two platforms with the same bare userId, then claim again for static overlap.
    const manager = new AdminClaimManager({ dataDir });
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: 'shared-user',
        token,
        nowMs: Date.now(),
      }),
    ).toEqual({ ok: true, alreadyAdmin: false });
    const secondIo = createCliIo();
    expect(await runCli(['admin', 'token', '--bot', botDir, '--ttl', '60'], secondIo.io)).toBe(0);
    const secondToken = extractToken(secondIo.stdout);
    expect(secondToken).not.toBe(token);
    expect(
      await manager.claimWithToken({
        platform: 'sim',
        userId: 'shared-user',
        token: secondToken,
        nowMs: Date.now(),
      }),
    ).toEqual({ ok: true, alreadyAdmin: false });
    expect(
      await manager.claimWithToken({
        platform: 'sim',
        userId: 'both-user',
        token: (await createAdminClaimToken(dataDir)).token,
        nowMs: Date.now(),
      }),
    ).toEqual({ ok: true, alreadyAdmin: false });

    const listTwoIo = createCliIo();
    expect(await runCli(['admin', 'list', '--bot', botDir], listTwoIo.io)).toBe(0);
    const listTwo = listTwoIo.stdout.join('\n');
    expect(listTwo).toContain('[qqbot] shared-user');
    expect(listTwo).toContain('[sim] shared-user');
    expect(listTwo).toContain('[sim] both-user');
    expect(listTwo).toContain('群内令牌绑定');
    expect(listTwo).toContain('绑定时间：');
    expect(listTwo).not.toContain(secondToken);

    // Bare userId with multi-platform matches requires explicit platform selector.
    const ambiguousIo = createCliIo();
    expect(
      await runCli(['admin', 'revoke', '--bot', botDir, '--user', 'shared-user'], ambiguousIo.io),
    ).toBe(1);
    expect(ambiguousIo.stderr.join('\n')).toContain('<platform>:<userId>');

    const revokeOneIo = createCliIo();
    expect(
      await runCli(
        ['admin', 'revoke', '--bot', botDir, '--user', 'qqbot:shared-user'],
        revokeOneIo.io,
      ),
    ).toBe(0);
    expect(revokeOneIo.stdout.join('\n')).toContain('[qqbot] shared-user');
    expect(
      readDynamicAdminPrincipalsSync(dataDir).map((item) => `${item.platform}:${item.userId}`),
    ).toEqual(['sim:shared-user', 'sim:both-user']);

    const revokeStaticOverlapIo = createCliIo();
    expect(
      await runCli(
        ['admin', 'revoke', '--bot', botDir, '--user', 'sim:both-user'],
        revokeStaticOverlapIo.io,
      ),
    ).toBe(0);
    expect(revokeStaticOverlapIo.stdout.join('\n')).toContain('静态配置 admin.users');

    const revokeMissingIo = createCliIo();
    expect(
      await runCli(
        ['admin', 'revoke', '--bot', botDir, '--user', 'sim:static-admin'],
        revokeMissingIo.io,
      ),
    ).toBe(1);
    expect(revokeMissingIo.stderr.join('\n')).toContain('静态配置 admin.users');

    const revokeAllIo = createCliIo();
    expect(await runCli(['admin', 'revoke', '--bot', botDir, '--all'], revokeAllIo.io)).toBe(0);
    expect(readDynamicAdminPrincipalsSync(dataDir)).toEqual([]);

    const finalListIo = createCliIo();
    expect(await runCli(['admin', 'list', '--bot', botDir], finalListIo.io)).toBe(0);
    expect(finalListIo.stdout.join('\n')).toContain('[sim] static-admin');
    expect(finalListIo.stdout.join('\n')).toContain(
      '动态绑定管理员（admin-principals.json）：0 人',
    );
  });
});

describe('/mngr runtime integration', () => {
  it('binds while bot is running, redacts tokens from SQLite/logs, persists across restart and revokes live', async () => {
    const harness = await createClaimRuntimeHarness({ adminUsers: [] });
    try {
      // Ordinary member is rejected before binding.
      await harness.sendText({
        messageId: 'pre-models',
        userId: 'member-1',
        text: '/models',
      });
      await harness.sendText({
        messageId: 'pre-status',
        userId: 'member-1',
        text: '/status',
      });
      expect(harness.sent).toHaveLength(0);
      expect(harness.llm.requests).toHaveLength(0);

      // Generate token from CLI while runtime is live (no dataDir lock acquisition).
      const tokenIo = createCliIo();
      expect(await runCli(['admin', 'token', '--bot', harness.botDir], tokenIo.io)).toBe(0);
      const token = extractToken(tokenIo.stdout);
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(true);

      await harness.sendText({
        messageId: 'claim-1',
        userId: 'member-1',
        text: `/mngr ${token}`,
        mentionBot: true,
      });
      expect(harness.sent).toHaveLength(1);
      expect(harness.sent[0]).toContain('已绑定管理员权限');
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(false);
      expect(readDynamicAdminPrincipalsSync(harness.dataDir)).toEqual([
        { platform: 'sim', userId: 'member-1', claimedAt: harness.clock.now() },
      ]);

      // Immediately authorized for /models, bare /model and /status with no LLM call.
      await harness.sendText({ messageId: 'post-models', userId: 'member-1', text: '/models' });
      expect(harness.sent.at(-1)).toContain('[当前模型槽位 | 版本 sha256:');
      await harness.sendText({ messageId: 'post-model', userId: 'member-1', text: '/model' });
      expect(harness.sent.at(-1)).toContain('[当前模型槽位 | 版本 sha256:');
      await harness.sendText({ messageId: 'post-status', userId: 'member-1', text: '/status' });
      expect(harness.sent.at(-1)).toContain('当前活跃度');
      expect(harness.llm.requests).toHaveLength(0);

      // Replay with the consumed token is silent and never changes state.
      const sentBeforeReplay = harness.sent.length;
      await harness.sendText({
        messageId: 'claim-replay',
        userId: 'member-2',
        text: `/mngr ${token}`,
      });
      expect(harness.sent.length).toBe(sentBeforeReplay);
      expect(readDynamicAdminPrincipalsSync(harness.dataDir)).toHaveLength(1);

      const logsText = harness.logs.join('\n');
      expect(logsText).not.toContain(token);
      expect(logsText).toContain('"event":"admin_claimed"');
      expect(logsText).toContain('"command":"mngr"');

      const stored = await harness.store.recentMessages(GROUP_ID, 100, 'sim');
      const storedText = JSON.stringify(stored);
      expect(storedText).not.toContain(token);
      expect(storedText).toContain('"/mngr [REDACTED]"');
      const claimMessage = stored.find((message) => message.messageId === 'claim-1');
      expect(claimMessage).toBeDefined();
      expect(extractPlainText(claimMessage?.segments ?? [])).toContain('/mngr [REDACTED]');

      // Restart with the same dataDir: dynamic principal remains authorized without a token.
      await harness.close();
      const restarted = await createClaimRuntimeHarness({
        adminUsers: [],
        root: harness.root,
        botDir: harness.botDir,
        reusedBotDir: true,
      });
      await restarted.sendText({
        messageId: 'restart-models',
        userId: 'member-1',
        text: '/models',
      });
      expect(restarted.sent.at(-1)).toContain('[当前模型槽位 | 版本 sha256:');

      // Live revoke via CLI takes effect on the very next message without restart.
      mkdirSync(restarted.dataDir, { recursive: true });
      const revokeIo = createCliIo();
      expect(
        await runCli(['admin', 'token', '--bot', restarted.botDir, '--ttl', '60'], revokeIo.io),
      ).toBe(0);
      const revokeToken = extractToken(revokeIo.stdout);
      // Claim a second user through the runtime, then revoke both dynamically.
      await restarted.sendText({
        messageId: 'claim-second',
        userId: 'member-3',
        text: `/mngr ${revokeToken}`,
      });
      expect(restarted.sent.at(-1)).toContain('已绑定管理员权限');
      const revokeOneIo = createCliIo();
      expect(
        await runCli(
          ['admin', 'revoke', '--bot', restarted.botDir, '--user', 'sim:member-1'],
          revokeOneIo.io,
        ),
      ).toBe(0);
      const sentBeforeRevoked = restarted.sent.length;
      await restarted.sendText({
        messageId: 'revoked-models',
        userId: 'member-1',
        text: '/models',
      });
      expect(restarted.sent.length).toBe(sentBeforeRevoked);
      await restarted.sendText({ messageId: 'still-models', userId: 'member-3', text: '/models' });
      expect(restarted.sent.at(-1)).toContain('[当前模型槽位 | 版本 sha256:');
      const revokeAllIo = createCliIo();
      expect(
        await runCli(['admin', 'revoke', '--bot', restarted.botDir, '--all'], revokeAllIo.io),
      ).toBe(0);
      const sentBeforeAllRevoked = restarted.sent.length;
      await restarted.sendText({
        messageId: 'all-revoked-models',
        userId: 'member-3',
        text: '/models',
      });
      expect(restarted.sent.length).toBe(sentBeforeAllRevoked);
      await restarted.close();
    } finally {
      // If the test failed before explicit close, clean up best-effort.
      await harness.close().catch(() => undefined);
    }

    // Raw SQLite messages table contains zero plaintext tokens after the run.
    const dbPath = path.join(harness.dataDir, 'ir1s.db');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare('SELECT segments_json, text_plain FROM messages').all() as Array<
        Record<string, unknown>
      >;
      const raw = JSON.stringify(rows);
      expect(raw).not.toContain('adm_');
      expect(raw).toContain('/mngr [REDACTED]');
    } finally {
      db.close();
    }
  });

  it('does not consume tokens for bots, known bots, sim-nick, history backfill or self, and burns on abuse', async () => {
    const harness = await createClaimRuntimeHarness({
      adminUsers: [],
      knownBotIds: ['known-bot-1'],
    });
    try {
      const tokenIo = createCliIo();
      expect(
        await runCli(['admin', 'token', '--bot', harness.botDir, '--ttl', '120'], tokenIo.io),
      ).toBe(0);
      const token = extractToken(tokenIo.stdout);

      // sim-nick ephemeral ID gets a usage explanation and does not consume the token.
      await harness.sendText({
        messageId: 'guard-sim-nick',
        userId: 'sim-nick:临时用户',
        text: `/mngr ${token}`,
      });
      expect(harness.sent.at(-1)).toContain('sim 模式下绑定管理员请显式指定稳定 userId');
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(true);
      expect(
        (
          JSON.parse(readFileSync(adminClaimFilePath(harness.dataDir), 'utf8')) as Record<
            string,
            unknown
          >
        )['failedAttempts'],
      ).toBe(0);

      const sentBeforeIgnored = harness.sent.length;
      await harness.sendText({
        messageId: 'guard-is-bot',
        userId: 'member-bot',
        isBot: true,
        text: `/mngr ${token}`,
      });
      await harness.sendText({
        messageId: 'guard-known-bot',
        userId: 'known-bot-1',
        text: `/mngr ${token}`,
      });
      await harness.sendText({
        messageId: 'guard-history',
        userId: 'member-history',
        isHistoryBackfill: true,
        text: `/mngr ${token}`,
      });
      await harness.sendText({
        messageId: 'guard-self',
        userId: SELF_BOT_ID,
        isSelf: true,
        text: `/mngr ${token}`,
      });
      expect(harness.sent.length).toBe(sentBeforeIgnored);
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(true);

      // Valid use still succeeds, proving guards never consumed the token.
      await harness.sendText({
        messageId: 'guard-valid-claim',
        userId: 'member-valid',
        text: `/mngr ${token}`,
      });
      expect(harness.sent.at(-1)).toContain('已绑定管理员权限');
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(false);

      // /mngr invalid args: silent for non-admins when no pending token exists, usage when pending.
      const sentBeforeBare = harness.sent.length;
      await harness.sendText({
        messageId: 'bare-mngr-none',
        userId: 'member-other',
        text: '/mngr',
      });
      expect(harness.sent.length).toBe(sentBeforeBare);
      const usageIo = createCliIo();
      expect(await runCli(['admin', 'token', '--bot', harness.botDir], usageIo.io)).toBe(0);
      await harness.sendText({
        messageId: 'bare-mngr-pending',
        userId: 'member-other',
        text: '/mngr a b',
      });
      expect(harness.sent.at(-1)).toContain('用法：/mngr <一次性绑定令牌>');

      // Expired token is rejected, cleaned up, and does not grant access.
      await harness.sendText({
        messageId: 'wrong-before-expire',
        userId: 'member-other',
        text: '/mngr wrong-token',
      });
      expect(harness.sent.at(-1)).toContain('绑定失败');
      const expireIo = createCliIo();
      expect(
        await runCli(['admin', 'token', '--bot', harness.botDir, '--ttl', '30'], expireIo.io),
      ).toBe(0);
      const expiringToken = extractToken(expireIo.stdout);
      await harness.clock.advanceBy(35_000);
      await harness.sendText({
        messageId: 'expired-claim',
        userId: 'member-expired',
        text: `/mngr ${expiringToken}`,
      });
      expect(harness.sent.at(-1)).toContain('绑定失败：一次性令牌无效或已过期');
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(false);
      const sentAfterExpired = harness.sent.length;
      await harness.sendText({
        messageId: 'expired-models',
        userId: 'member-expired',
        text: '/models',
      });
      expect(harness.sent.length).toBe(sentAfterExpired);

      // Five wrong attempts burn the valid token; the sixth correct attempt is silently ignored.
      const burnIo = createCliIo();
      expect(
        await runCli(['admin', 'token', '--bot', harness.botDir, '--ttl', '120'], burnIo.io),
      ).toBe(0);
      const burnToken = extractToken(burnIo.stdout);
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        await harness.sendText({
          messageId: `burn-wrong-${attempt}`,
          userId: 'member-burn',
          text: `/mngr wrong-${attempt}`,
        });
        expect(harness.sent.at(-1)).toContain('绑定失败：一次性令牌无效或已过期');
      }
      await harness.sendText({
        messageId: 'burn-wrong-5',
        userId: 'member-burn',
        text: '/mngr wrong-5',
      });
      expect(harness.sent.at(-1)).toContain('连续错误次数过多');
      expect(existsSync(adminClaimFilePath(harness.dataDir))).toBe(false);
      const sentBeforeBurnCorrect = harness.sent.length;
      await harness.sendText({
        messageId: 'burn-correct-after',
        userId: 'member-burn',
        text: `/mngr ${burnToken}`,
      });
      expect(harness.sent.length).toBe(sentBeforeBurnCorrect);
      const logsText = harness.logs.join('\n');
      expect(logsText).not.toContain(token);
      expect(logsText).not.toContain(expiringToken);
      expect(logsText).not.toContain(burnToken);
    } finally {
      await harness.close();
    }
  });
});

describe('doctor dynamic admin awareness', () => {
  it('counts valid dynamic admins, ignores bots/sim-nick entries and clears the missing-admin warning', async () => {
    const root = createTempRoot();
    const botDir = path.join(root, 'bot');
    writeBotConfig(botDir, {
      adminUsers: [],
      knownBotIds: ['known-bot-1'],
      baseUrl: 'http://127.0.0.1:1/v1',
    });
    const dataDir = path.join(botDir, 'data');
    mkdirSync(dataDir, { recursive: true });

    const beforeReport = await runDoctor({
      botDir,
      cwd: botDir,
      env: {},
      platform: 'linux',
      homeDir: '/home/tester',
      probeTimeoutMs: 100,
    });
    expect(beforeReport.admin?.adminCount).toBe(0);
    expect(beforeReport.admin?.warnings ?? []).toContain('未配置管理员账号，群内管理指令暂不可用');

    const token = (await createAdminClaimToken(dataDir, { ttlSeconds: 60 })).token;
    const manager = new AdminClaimManager({ dataDir });
    expect(
      await manager.claimWithToken({
        platform: 'qqbot',
        userId: 'MEMBER_OPENID_DOCTOR',
        token,
        nowMs: Date.now(),
      }),
    ).toEqual({ ok: true, alreadyAdmin: false });
    const dynamicUsers: DynamicAdminPrincipal[] = readDynamicAdminPrincipalsSync(dataDir);
    dynamicUsers.push(
      { platform: 'sim', userId: 'sim-nick:临时', claimedAt: Date.now() },
      { platform: 'qqbot', userId: 'known-bot-1', claimedAt: Date.now() },
    );
    await writeDynamicAdminPrincipals(dataDir, dynamicUsers);

    const afterReport = await runDoctor({
      botDir,
      cwd: botDir,
      env: {},
      platform: 'linux',
      homeDir: '/home/tester',
      probeTimeoutMs: 100,
    });
    expect(afterReport.admin?.adminCount).toBe(1);
    expect(afterReport.admin?.warnings ?? []).not.toContain(
      '未配置管理员账号，群内管理指令暂不可用',
    );

    const listIo = createCliIo();
    expect(await runCli(['admin', 'list', '--bot', botDir], listIo.io)).toBe(0);
    expect(listIo.stdout.join('\n')).toContain('[qqbot] MEMBER_OPENID_DOCTOR');
  });
});
