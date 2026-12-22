import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ManualClock } from '../src/adapters/sim/clock.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import type { SimScriptEntry } from '../src/adapters/sim/script.js';
import {
  createAppConfigWithDefaults,
  createDefaultBehaviorConfig,
  createDefaultHumanizeConfig,
  loadConfig,
  type AppConfig,
} from '../src/config/index.js';
import {
  STALE_SELF_AUTHOR_LABEL,
  STALE_SELF_MESSAGE_PLACEHOLDER,
  STALE_SELF_REPLY_PREVIEW_PLACEHOLDER,
  STALE_SELF_REPLY_TARGET_LABEL,
} from '../src/core/context.js';
import { extractPlainText } from '../src/core/events.js';
import {
  classifyPersonaRefreshError,
  computePersonaVersion,
  PERSONA_REFRESH_ERROR_CATEGORY_LABELS,
  PersonaState,
} from '../src/core/persona-state.js';
import {
  DEFAULT_PERSONA,
  PersonaLoadError,
  parsePersonaMarkdown,
  type Persona,
} from '../src/core/persona.js';
import type { SessionLogEntry } from '../src/core/session.js';
import type { LlmChatRequest, LlmChatResponse, LlmClient } from '../src/llm/index.js';
import { BotRuntime } from '../src/runtime/index.js';
import {
  DEFAULT_MIGRATIONS,
  SqliteStore,
  readUserVersion,
  runMigrations,
} from '../src/store/index.js';

const BASE_TIME = 1_765_000_000_000;

const PERSONA_A_MARKDOWN = [
  '# 阿橘',
  '',
  '## 性格',
  '爱看动画，说话轻快。',
  '',
  '## 兴趣',
  '动画：新番',
  '',
].join('\n');

const PERSONA_B_MARKDOWN = [
  '# 小满',
  '',
  '## 性格',
  '专注手冲咖啡，语气温和。',
  '',
  '## 兴趣',
  '咖啡：手冲，拿铁',
  '',
].join('\n');

const PERSONA_C_MARKDOWN = [
  '# 阿青',
  '',
  '## 性格',
  '喜欢胶片摄影，说话简短。',
  '',
  '## 兴趣',
  '摄影：胶片，相机',
  '',
].join('\n');

const SOUL_FREEFORM_MARKDOWN = [
  '# 阿青',
  '',
  '在群里聊胶片摄影，语气温和。',
  '',
  '## 补充',
  '',
  '不喜欢冗长解释。',
  '',
].join('\n');

function buildReloadConfig(options: {
  readonly personaFile: string | null;
  readonly shadowEnabled?: boolean;
  readonly allowNonMention?: boolean;
  readonly interestsEnabled?: boolean;
  readonly baseProbability?: number;
  readonly debounceMs?: number;
  readonly mentionDebounceMs?: number;
  readonly interestBoost?: number;
  readonly maxInterestMultiplier?: number;
}): AppConfig {
  const behaviorDefaults = createDefaultBehaviorConfig();
  const humanizeDefaults = createDefaultHumanizeConfig();
  const allowNonMention = options.allowNonMention ?? true;
  const debounceMs = options.debounceMs ?? 0;
  const tier = {
    allowNonMention,
    baseProbability: options.baseProbability ?? 0.2,
    debounceMs,
    maxCoalesceMs: debounceMs,
  };
  return createAppConfigWithDefaults({
    llm: {
      providers: [
        {
          name: 'fake-persona-reload',
          kind: 'openai',
          baseUrl: 'https://example.invalid/v1',
          apiKey: 'offline-placeholder',
          apiKeySource: 'config',
        },
      ],
      slots: {
        chat: { provider: 'fake-persona-reload', model: 'fake-chat' },
        vision: { provider: 'fake-persona-reload', model: 'fake-vision' },
      },
    },
    store: { dataDir: path.join(os.tmpdir(), 'ir1s-persona-reload-unused') },
    groups: { allowlist: ['group-a', 'group-b'] },
    persona: { file: options.personaFile },
    behavior: {
      ...behaviorDefaults,
      mentionDebounceMs: options.mentionDebounceMs ?? 0,
      cooldownMs: 0,
      maxBotMessagesPerMinute: 100,
      weakAliasBoost: 1,
      unansweredQuestionBoost: 0,
      tiers: {
        quiet: { ...tier },
        normal: { ...tier },
        lively: { ...tier },
      },
      personaParticipation: {
        ...behaviorDefaults.personaParticipation,
        enabled: options.interestsEnabled ?? true,
        interestBoost: options.interestBoost ?? 0.5,
        maxInterestMultiplier: options.maxInterestMultiplier ?? 2,
        speechShareThreshold: 1,
        minSpeechShareFactor: 1,
      },
      dynamicTiming: {
        ...behaviorDefaults.dynamicTiming,
        enabled: false,
        directMentionWaitMs: 0,
        followUpWaitMs: 0,
        fragmentWaitMs: 0,
        questionWaitMs: 0,
        ambientWaitMs: 0,
      },
      conversationContinuation: { ...behaviorDefaults.conversationContinuation, enabled: false },
      semanticJudgment: { ...behaviorDefaults.semanticJudgment, enabled: false },
    },
    humanize: {
      ...humanizeDefaults,
      enableSplit: false,
      firstDelayBaseMs: 0,
      firstDelayPerCharMs: 0,
      firstDelayMaxMs: 0,
      nextDelayBaseMs: 0,
      nextDelayPerCharMs: 0,
      nextDelayMaxMs: 0,
      mediaDelayMs: 0,
      replyProbabilityWhenMentioned: 0,
      replyProbabilityWhenOlder: 0,
      replyProbabilityAmbient: 0,
      atProbabilityWhenMentioned: 0,
      atProbabilityWhenOlder: 0,
      atProbabilityAmbient: 0,
    },
    send: { accountPerMinute: 1_000, groupPerMinute: 1_000, dailyMaxMessages: 10_000 },
    media: { enabled: false },
    memory: { enabled: false },
    tools: { enabled: false },
    stickers: { enabled: false },
    shadowComparison: { enabled: options.shadowEnabled ?? false },
  });
}

function createReply(index: number): LlmChatResponse {
  return {
    text: '',
    toolCalls: [
      {
        id: `persona-reload-call-${index}`,
        name: 'send_messages',
        arguments: { messages: [{ text: `收到${index}` }] },
      },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  };
}

class RecordingLlmClient implements LlmClient {
  readonly provider = 'fake-persona-reload';
  readonly kind = 'openai' as const;
  readonly model = 'fake-chat';
  readonly requests: LlmChatRequest[] = [];
  readonly handler: (
    request: LlmChatRequest,
    index: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;

  constructor(
    handler?: (
      request: LlmChatRequest,
      index: number,
    ) => LlmChatResponse | Promise<LlmChatResponse>,
  ) {
    this.handler = handler ?? ((_request, index) => createReply(index));
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    this.requests.push(request);
    return Promise.resolve(this.handler(request, this.requests.length));
  }
}

interface ReloadHarness {
  readonly clock: ManualClock;
  readonly store: SqliteStore;
  readonly llm: RecordingLlmClient;
  readonly runtime: BotRuntime;
  readonly adapter: SimAdapter;
  readonly outputs: string[];
  readonly logs: string[];
  readonly sessionLogs: SessionLogEntry[];
  nextMessageId(prefix: string): string;
}

async function createHarness(options: {
  readonly personaFile: string | null;
  readonly dbPath?: string;
  readonly clockStartMs?: number;
  readonly shadowEnabled?: boolean;
  readonly allowNonMention?: boolean;
  readonly interestsEnabled?: boolean;
  readonly baseProbability?: number;
  readonly debounceMs?: number;
  readonly mentionDebounceMs?: number;
  readonly interestBoost?: number;
  readonly maxInterestMultiplier?: number;
  readonly persona?: Persona;
  readonly simBotNickname?: string;
  readonly handler?: (
    request: LlmChatRequest,
    index: number,
  ) => LlmChatResponse | Promise<LlmChatResponse>;
}): Promise<ReloadHarness> {
  const clock = new ManualClock(options.clockStartMs ?? BASE_TIME);
  const store = await SqliteStore.open({ path: options.dbPath ?? ':memory:' });
  const llm = new RecordingLlmClient(options.handler);
  const outputs: string[] = [];
  const logs: string[] = [];
  const sessionLogs: SessionLogEntry[] = [];
  let messageSequence = 0;
  try {
    const runtime = await BotRuntime.create({
      config: buildReloadConfig(options),
      store,
      llmClient: llm,
      ...(options.persona !== undefined ? { persona: options.persona } : {}),
      clock,
      random: () => 0.25,
      verbose: false,
      logWriter: (line) => logs.push(line),
      onSessionLog: (entry) => sessionLogs.push(entry),
      simGroupId: 'group-a',
      simEnableStdin: false,
      simOutput: (line) => outputs.push(line),
      simIntervalMs: 0,
      ...(options.simBotNickname !== undefined ? { simBotNickname: options.simBotNickname } : {}),
    });
    await runtime.start();
    return {
      clock,
      store,
      llm,
      runtime,
      adapter: runtime.adapter as SimAdapter,
      outputs,
      logs,
      sessionLogs,
      nextMessageId: (prefix) => {
        messageSequence += 1;
        return `${prefix}-${messageSequence}`;
      },
    };
  } catch (error: unknown) {
    await store.close();
    throw error;
  }
}

async function pumpUntil(
  harness: ReloadHarness,
  predicate: () => boolean,
  description: string,
  maxRounds = 60,
): Promise<void> {
  for (let round = 0; round < maxRounds; round += 1) {
    await harness.runtime.flushEvents();
    await harness.clock.advanceBy(0);
    await harness.runtime.flushEvents();
    await harness.clock.advanceBy(0);
    if (predicate()) {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function isSessionSettled(harness: ReloadHarness, groupId: string): boolean {
  const session = harness.runtime.sessionManager.getSession(groupId);
  if (session === undefined) {
    return false;
  }
  const state = session.getState();
  return state === 'idle' || state === 'cooldown' || state === 'stopped';
}

async function settleAllSessions(harness: ReloadHarness): Promise<void> {
  await pumpUntil(
    harness,
    () => {
      const sessions = harness.runtime.sessionManager.listSessions();
      return (
        sessions.length > 0 &&
        sessions.every((session) => {
          const state = session.getState();
          return state === 'idle' || state === 'cooldown' || state === 'stopped';
        })
      );
    },
    'all sessions to settle',
  );
}

function buildSyntheticEntries(
  harness: ReloadHarness,
  prefix: string,
  text: string,
  groups: readonly string[],
): SimScriptEntry[] {
  return groups.map((groupId, index) => ({
    groupId,
    nickname: index % 2 === 0 ? '甲' : '乙',
    userId: index % 2 === 0 ? 'user-a' : 'user-b',
    text,
    messageId: harness.nextMessageId(prefix),
    delayMs: 0,
  }));
}

async function sendSynthetic(
  harness: ReloadHarness,
  prefix: string,
  text: string,
  groups: readonly string[] = ['group-a', 'group-b'],
): Promise<readonly string[]> {
  const entries = buildSyntheticEntries(harness, prefix, text, groups);
  await harness.adapter.replayScript(entries, { intervalMs: 0 });
  await settleAllSessions(harness);
  return entries.map((entry) => entry.messageId ?? '');
}

async function deliverSynthetic(
  harness: ReloadHarness,
  prefix: string,
  text: string,
  groups: readonly string[] = ['group-a'],
): Promise<readonly string[]> {
  const entries = buildSyntheticEntries(harness, prefix, text, groups);
  await harness.adapter.replayScript(entries, { intervalMs: 0 });
  await harness.runtime.flushEvents();
  return entries.map((entry) => entry.messageId ?? '');
}

function findGateDecision(
  harness: ReloadHarness,
  messageId: string,
): Readonly<Record<string, unknown>> | undefined {
  const entry = harness.sessionLogs.find(
    (candidate) =>
      candidate.kind === 'gate_decision' && candidate.data?.['messageId'] === messageId,
  );
  return entry?.data;
}

function findGroupGateDecision(
  harness: ReloadHarness,
  groupId: string,
  messageId: string,
): Readonly<Record<string, unknown>> | undefined {
  const entry = harness.sessionLogs.find(
    (candidate) =>
      candidate.kind === 'gate_decision' &&
      candidate.groupId === groupId &&
      candidate.data?.['messageId'] === messageId,
  );
  return entry?.data;
}

function expectSystemFrom(harness: ReloadHarness, index: number, personaName: string): string {
  const request = harness.llm.requests[index];
  expect(request).toBeDefined();
  const system = request?.system ?? '';
  expect(system).toContain(`你是「${personaName}」`);
  return system;
}

function writePersonaFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf8');
}

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await Promise.resolve();
  }
}

describe('M8-1 persona hot reload state', () => {
  it('keeps stable versions across restarts and only updates on effective content changes', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const samePersonaOtherSource = parsePersonaMarkdown(
      PERSONA_A_MARKDOWN,
      '/other/path/persona.md',
    );
    const personaB = parsePersonaMarkdown(PERSONA_B_MARKDOWN);
    const versionA = computePersonaVersion(personaA);
    expect(versionA).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(computePersonaVersion(samePersonaOtherSource)).toBe(versionA);
    expect(computePersonaVersion(personaB)).not.toBe(versionA);

    const restartedFirst = new PersonaState({
      initialPersona: personaA,
      filePath: path.join(os.tmpdir(), 'persona-restart-a.md'),
      now: () => 1_000,
    });
    const restartedSecond = new PersonaState({
      initialPersona: samePersonaOtherSource,
      filePath: path.join(os.tmpdir(), 'persona-restart-b.md'),
      now: () => 2_000,
    });
    expect(restartedFirst.version).toBe(versionA);
    expect(restartedSecond.version).toBe(versionA);
    expect(restartedFirst.loadedAt).toBe(1_000);
    expect(restartedSecond.loadedAt).toBe(2_000);

    let currentPersona = personaA;
    let nowMs = 100;
    const state = new PersonaState({
      initialPersona: DEFAULT_PERSONA,
      filePath: '/virtual/persona.md',
      now: () => nowMs,
      loadFile: () => Promise.resolve(currentPersona),
    });
    expect(state.loadedAt).toBe(100);
    nowMs = 150;
    const firstRefresh = await state.refresh();
    expect(firstRefresh.changed).toBe(true);
    expect(firstRefresh.snapshot.persona).toBe(personaA);
    expect(firstRefresh.snapshot.version).toBe(versionA);
    expect(firstRefresh.snapshot.loadedAt).toBe(150);

    const frozenSnapshot = state.snapshot;
    nowMs = 250;
    currentPersona = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const unchangedRefresh = await state.refresh();
    expect(unchangedRefresh.changed).toBe(false);
    expect(unchangedRefresh.snapshot).toBe(frozenSnapshot);
    expect(state.loadedAt).toBe(150);
    expect(state.version).toBe(versionA);

    nowMs = 350;
    currentPersona = personaB;
    const changedRefresh = await state.refresh();
    expect(changedRefresh.changed).toBe(true);
    expect(changedRefresh.snapshot.persona).toBe(personaB);
    expect(changedRefresh.snapshot.version).toBe(computePersonaVersion(personaB));
    expect(changedRefresh.snapshot.loadedAt).toBe(350);
    expect(changedRefresh.snapshot.version).not.toBe(versionA);

    let builtinLoads = 0;
    const builtinState = new PersonaState({
      initialPersona: DEFAULT_PERSONA,
      filePath: null,
      now: () => 500,
      loadFile: () => {
        builtinLoads += 1;
        return Promise.resolve(personaA);
      },
    });
    const builtinFirst = await builtinState.refresh();
    const builtinSecond = await builtinState.refresh();
    expect(builtinFirst.changed).toBe(false);
    expect(builtinSecond.changed).toBe(false);
    expect(builtinLoads).toBe(0);
    expect(builtinState.version).toBe(computePersonaVersion(DEFAULT_PERSONA));
  });

  it('retains the previous snapshot for broken or missing files and recovers later', async () => {
    const personaA = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const personaB = parsePersonaMarkdown(PERSONA_B_MARKDOWN);
    const personaC = parsePersonaMarkdown(PERSONA_C_MARKDOWN);
    let currentResult: Persona | Error = personaA;
    let nowMs = 500;
    let loadCount = 0;
    const state = new PersonaState({
      initialPersona: personaA,
      filePath: '/virtual/persona.md',
      now: () => nowMs,
      loadFile: () => {
        loadCount += 1;
        if (currentResult instanceof Error) {
          return Promise.reject(currentResult);
        }
        return Promise.resolve(currentResult);
      },
    });

    nowMs = 600;
    currentResult = personaB;
    const changed = await state.refresh();
    expect(changed.changed).toBe(true);
    const snapshotAfterValidChange = state.snapshot;
    expect(snapshotAfterValidChange.persona).toBe(personaB);
    expect(state.loadedAt).toBe(600);

    nowMs = 700;
    currentResult = new PersonaLoadError('broken persona');
    const broken = await state.refresh();
    expect(broken.changed).toBe(false);
    expect(broken.error).toBeInstanceOf(PersonaLoadError);
    expect(broken.snapshot).toBe(snapshotAfterValidChange);
    expect(state.persona).toBe(personaB);
    expect(state.loadedAt).toBe(600);

    nowMs = 800;
    currentResult = new Error('file missing');
    const missing = await state.refresh();
    expect(missing.changed).toBe(false);
    expect(missing.error).toBeInstanceOf(Error);
    expect(missing.snapshot).toBe(snapshotAfterValidChange);
    expect(state.persona).toBe(personaB);
    expect(state.loadedAt).toBe(600);

    nowMs = 900;
    currentResult = personaC;
    const recovered = await state.refresh();
    expect(recovered.changed).toBe(true);
    expect(recovered.snapshot.persona).toBe(personaC);
    expect(recovered.snapshot.version).toBe(computePersonaVersion(personaC));
    expect(state.loadedAt).toBe(900);
    expect(loadCount).toBe(4);
  });

  it('serializes concurrent refreshes so an older read cannot overwrite a newer read', async () => {
    const personaOld = parsePersonaMarkdown(PERSONA_A_MARKDOWN);
    const personaNew = parsePersonaMarkdown(PERSONA_B_MARKDOWN);
    const pendingLoads: Array<{
      readonly resolve: (persona: Persona) => void;
      readonly reject: (error: unknown) => void;
    }> = [];
    let nowMs = 10;
    const state = new PersonaState({
      initialPersona: DEFAULT_PERSONA,
      filePath: '/virtual/persona.md',
      now: () => nowMs,
      loadFile: () =>
        new Promise<Persona>((resolve, reject) => {
          pendingLoads.push({ resolve, reject });
        }),
    });

    const first = state.refresh();
    await Promise.resolve();
    expect(pendingLoads).toHaveLength(1);
    nowMs = 11;
    const second = state.refresh();
    const third = state.refresh();
    await Promise.resolve();
    expect(pendingLoads).toHaveLength(1);

    pendingLoads[0]?.resolve(personaOld);
    await flushMicrotasks();
    expect(pendingLoads).toHaveLength(2);
    expect(state.persona).toBe(personaOld);

    nowMs = 22;
    pendingLoads[1]?.resolve(personaNew);
    await flushMicrotasks();
    expect(pendingLoads).toHaveLength(3);

    pendingLoads[2]?.reject(new Error('latest read failed'));
    const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);
    expect(firstResult.changed).toBe(true);
    expect(firstResult.snapshot.persona).toBe(personaOld);
    expect(secondResult.changed).toBe(true);
    expect(secondResult.snapshot.persona).toBe(personaNew);
    expect(thirdResult.changed).toBe(false);
    expect(thirdResult.error).toBeInstanceOf(Error);
    expect(thirdResult.snapshot).toBe(secondResult.snapshot);
    expect(state.persona).toBe(personaNew);
    expect(state.version).toBe(computePersonaVersion(personaNew));
    expect(state.loadedAt).toBe(22);
  });
});

describe('M8-6 persona refresh failure diagnostics', () => {
  it('classifies persona refresh errors into safe categories', () => {
    const codedError = (code: string, message: string): Error =>
      Object.assign(new Error(message), { code });
    expect(
      classifyPersonaRefreshError(
        new PersonaLoadError('Failed to read persona file "/secret/path/persona.md": ENOENT', {
          cause: codedError('ENOENT', "ENOENT: no such file or directory, open '/secret/path'"),
        }),
      ),
    ).toBe('file_not_found');
    expect(classifyPersonaRefreshError(codedError('ENOTDIR', "ENOTDIR: '/secret/path'"))).toBe(
      'file_not_found',
    );
    expect(
      classifyPersonaRefreshError(
        new PersonaLoadError('Failed to read persona file "/secret/path/persona.md": EACCES', {
          cause: codedError('EACCES', "EACCES: permission denied, open '/secret/path'"),
        }),
      ),
    ).toBe('permission_denied');
    expect(classifyPersonaRefreshError(codedError('EPERM', 'EPERM raw detail'))).toBe(
      'permission_denied',
    );
    expect(
      classifyPersonaRefreshError(
        new PersonaLoadError(
          'Invalid persona file (/secret/path/persona.md): raw failure detail PERSONA_BODY_MARKER_A',
        ),
      ),
    ).toBe('invalid_content');
    expect(classifyPersonaRefreshError(new Error('raw failure detail /secret/path'))).toBe('other');
    expect(
      classifyPersonaRefreshError(
        new PersonaLoadError('Failed to read persona file "/secret/path": EISDIR', {
          cause: codedError('EISDIR', 'EISDIR raw detail'),
        }),
      ),
    ).toBe('other');
    expect(classifyPersonaRefreshError(null)).toBe('other');
    expect(PERSONA_REFRESH_ERROR_CATEGORY_LABELS).toEqual({
      file_not_found: '文件不存在',
      permission_denied: '无权限',
      invalid_content: '解析或校验失败',
      other: '其他',
    });
  });

  it('logs only warn-level error categories for auto-refresh failures, dedupes repeats, and logs again after recovery', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-persona-diag-'));
    const personaFile = path.join(tempDir, 'persona.md');
    const brokenWithMarker = [
      '# 坏文件',
      '',
      '## 未知',
      'BROKEN_PERSONA_BODY_MARKER 完整人格正文',
      '',
    ].join('\n');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const harness = await createHarness({
      personaFile,
      allowNonMention: false,
      baseProbability: 0,
    });
    const personWarnLines = (): string[] =>
      harness.logs.filter((line) => line.includes('人格刷新失败'));
    try {
      expect(harness.runtime.persona.name).toBe('阿橘');

      unlinkSync(personaFile);
      await deliverSynthetic(harness, 'diag-missing', '缺失文件一');
      let warnLines = personWarnLines();
      expect(warnLines).toHaveLength(1);
      expect(warnLines[0]).toContain('[runtime][persona]');
      expect(warnLines[0]).toContain('文件不存在');
      expect(harness.runtime.persona.name).toBe('阿橘');

      await harness.clock.advanceBy(1_000);
      await deliverSynthetic(harness, 'diag-missing', '缺失文件二');
      await deliverSynthetic(harness, 'diag-missing', '缺失文件三');
      expect(personWarnLines()).toHaveLength(1);

      writePersonaFile(personaFile, brokenWithMarker);
      await harness.clock.advanceBy(1_000);
      await deliverSynthetic(harness, 'diag-invalid', '损坏文件一');
      warnLines = personWarnLines();
      expect(warnLines).toHaveLength(2);
      expect(warnLines[1]).toContain('解析或校验失败');
      await deliverSynthetic(harness, 'diag-invalid', '损坏文件二');
      expect(personWarnLines()).toHaveLength(2);

      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      await harness.clock.advanceBy(1_000);
      await deliverSynthetic(harness, 'diag-recovered', '恢复文件');
      expect(harness.runtime.persona.name).toBe('小满');
      expect(personWarnLines()).toHaveLength(2);

      writePersonaFile(personaFile, brokenWithMarker);
      await harness.clock.advanceBy(1_000);
      await deliverSynthetic(harness, 'diag-invalid-again', '再次损坏');
      warnLines = personWarnLines();
      expect(warnLines).toHaveLength(3);
      expect(warnLines[2]).toContain('解析或校验失败');

      for (const line of warnLines) {
        expect(line).not.toContain(tempDir);
        expect(line).not.toContain(personaFile);
        expect(line).not.toContain('persona.md');
        expect(line).not.toContain('PERSONA_BODY_MARKER_A');
        expect(line).not.toContain('PERSONA_BODY_MARKER_B');
        expect(line).not.toContain('BROKEN_PERSONA_BODY_MARKER');
        expect(line).not.toContain('坏文件');
        expect(line).not.toContain('Invalid persona file');
        expect(line).not.toContain('Failed to read');
        expect(line).not.toContain('ENOENT');
        expect(line).not.toContain('no such file');
      }
    } finally {
      await harness.runtime.stop();
      await harness.store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('M8-1 persona hot reload runtime synchronization', () => {
  it('synchronizes valid, unchanged, invalid, missing, and recovered personas across two groups', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-persona-reload-'));
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const harness = await createHarness({
      personaFile,
      shadowEnabled: true,
      allowNonMention: true,
      interestsEnabled: true,
    });
    try {
      const expectedA = parsePersonaMarkdown(PERSONA_A_MARKDOWN, personaFile);
      const expectedB = parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile);
      const expectedC = parsePersonaMarkdown(PERSONA_C_MARKDOWN, personaFile);
      const initialSnapshot = harness.runtime.getPersonaSnapshot();
      expect(harness.runtime.persona).toBe(initialSnapshot.persona);
      expect(harness.runtime.personaVersion).toBe(computePersonaVersion(expectedA));
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);
      expect(harness.runtime.getPersonaSnapshot().version).toBe(initialSnapshot.version);
      const allowedGroupsBefore = [...harness.runtime.getAllowedGroups()];

      await sendSynthetic(harness, 'phase-a-mention', '@阿橘 第一条');
      expect(harness.llm.requests).toHaveLength(2);
      expectSystemFrom(harness, 0, '阿橘');
      expectSystemFrom(harness, 1, '阿橘');
      expect(harness.llm.requests[0]?.system).toContain('爱看动画');
      expect(harness.llm.requests[0]?.system).not.toContain('小满');
      const sessionA = harness.runtime.sessionManager.getSession('group-a');
      const sessionB = harness.runtime.sessionManager.getSession('group-b');
      expect(sessionA).toBeDefined();
      expect(sessionB).toBeDefined();

      await harness.clock.advanceBy(70_000);
      const interestMessageIdsA = await sendSynthetic(
        harness,
        'phase-a-interest',
        '最近新番有点多',
      );
      expect(harness.llm.requests).toHaveLength(4);
      expectSystemFrom(harness, 2, '阿橘');
      expectSystemFrom(harness, 3, '阿橘');
      for (const [index, groupId] of ['group-a', 'group-b'].entries()) {
        const data = findGateDecision(harness, interestMessageIdsA[index] ?? '');
        expect(data?.['action']).toBe('respond_now');
        expect(data?.['matchedInterests']).toEqual(['动画']);
        expect(data?.['interestMultiplier']).toBe(1.5);
        expect(findGroupGateDecision(harness, groupId, interestMessageIdsA[index] ?? '')).toEqual(
          data,
        );
      }

      await harness.clock.advanceBy(70_000);
      writePersonaFile(personaFile, `${PERSONA_A_MARKDOWN}\n`);
      const unchangedSnapshotBefore = harness.runtime.getPersonaSnapshot();
      await sendSynthetic(harness, 'phase-a-unchanged', '@阿橘 内容未变');
      expect(harness.llm.requests).toHaveLength(6);
      expectSystemFrom(harness, 4, '阿橘');
      expectSystemFrom(harness, 5, '阿橘');
      expect(harness.runtime.getPersonaSnapshot()).toBe(unchangedSnapshotBefore);
      expect(harness.runtime.personaVersion).toBe(unchangedSnapshotBefore.version);
      expect(harness.runtime.personaLoadedAt).toBe(BASE_TIME);

      await harness.clock.advanceBy(70_000);
      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      const expectedBSavedAt = harness.clock.now();
      await sendSynthetic(harness, 'phase-b-mention', '@小满 换人设');
      expect(harness.llm.requests).toHaveLength(8);
      const systemBFromMention = expectSystemFrom(harness, 6, '小满');
      expect(systemBFromMention).toContain('专注手冲咖啡');
      expect(systemBFromMention).not.toContain('阿橘');
      expect(expectSystemFrom(harness, 7, '小满')).toContain('专注手冲咖啡');
      const snapshotB = harness.runtime.getPersonaSnapshot();
      expect(snapshotB.version).toBe(computePersonaVersion(expectedB));
      expect(snapshotB.version).not.toBe(initialSnapshot.version);
      expect(snapshotB.loadedAt).toBe(expectedBSavedAt);
      expect(harness.runtime.persona).toBe(snapshotB.persona);
      expect(harness.runtime.sessionManager.getSession('group-a')).toBe(sessionA);
      expect(harness.runtime.sessionManager.getSession('group-b')).toBe(sessionB);

      await harness.clock.advanceBy(70_000);
      const oldMentionIds = await sendSynthetic(harness, 'phase-old-mention', '@阿橘 旧称呼');
      expect(harness.llm.requests).toHaveLength(8);
      for (const messageId of oldMentionIds) {
        const data = findGateDecision(harness, messageId);
        expect(data?.['action']).toBe('skip');
        expect(data?.['matchedInterests']).toEqual([]);
      }
      await harness.clock.advanceBy(70_000);
      const oldAliasIds = await sendSynthetic(harness, 'phase-old-alias', '阿橘 今天聊聊');
      expect(harness.llm.requests).toHaveLength(8);
      for (const messageId of oldAliasIds) {
        const data = findGateDecision(harness, messageId);
        expect(data?.['action']).toBe('skip');
        expect(data?.['probability']).toBeCloseTo(0.2, 5);
      }
      await harness.clock.advanceBy(70_000);
      const newAliasIds = await sendSynthetic(harness, 'phase-new-alias', '小满 今天聊聊');
      expect(harness.llm.requests).toHaveLength(10);
      expectSystemFrom(harness, 8, '小满');
      expectSystemFrom(harness, 9, '小满');
      for (const messageId of newAliasIds) {
        const data = findGateDecision(harness, messageId);
        expect(data?.['action']).toBe('respond_now');
        expect(data?.['probability']).toBe(1);
      }

      await harness.clock.advanceBy(70_000);
      const oldInterestIds = await sendSynthetic(harness, 'phase-old-interest', '最近新番有点多');
      expect(harness.llm.requests).toHaveLength(10);
      for (const messageId of oldInterestIds) {
        const data = findGateDecision(harness, messageId);
        expect(data?.['action']).toBe('skip');
        expect(data?.['matchedInterests']).toEqual([]);
      }
      await harness.clock.advanceBy(70_000);
      const newInterestIds = await sendSynthetic(harness, 'phase-new-interest', '想喝手冲咖啡');
      expect(harness.llm.requests).toHaveLength(12);
      expectSystemFrom(harness, 10, '小满');
      expectSystemFrom(harness, 11, '小满');
      for (const messageId of newInterestIds) {
        const data = findGateDecision(harness, messageId);
        expect(data?.['action']).toBe('respond_now');
        expect(data?.['matchedInterests']).toEqual(['咖啡']);
        expect(data?.['interestMultiplier']).toBe(1.5);
      }

      await harness.clock.advanceBy(70_000);
      writePersonaFile(personaFile, '# 坏文件\n\n## 性格\n');
      await sendSynthetic(harness, 'phase-broken', '@小满 坏文件');
      expect(harness.llm.requests).toHaveLength(14);
      expectSystemFrom(harness, 12, '小满');
      expectSystemFrom(harness, 13, '小满');
      expect(harness.runtime.getPersonaSnapshot()).toBe(snapshotB);
      expect(harness.runtime.personaLoadedAt).toBe(snapshotB.loadedAt);

      await harness.clock.advanceBy(70_000);
      unlinkSync(personaFile);
      await sendSynthetic(harness, 'phase-missing', '@小满 缺失文件');
      expect(harness.llm.requests).toHaveLength(16);
      expectSystemFrom(harness, 14, '小满');
      expectSystemFrom(harness, 15, '小满');
      expect(harness.runtime.getPersonaSnapshot()).toBe(snapshotB);
      expect(harness.runtime.personaLoadedAt).toBe(snapshotB.loadedAt);

      await harness.clock.advanceBy(70_000);
      writePersonaFile(personaFile, PERSONA_C_MARKDOWN);
      const expectedCRecoveredAt = harness.clock.now();
      await sendSynthetic(harness, 'phase-recovered', '@阿青 恢复');
      expect(harness.llm.requests).toHaveLength(18);
      const systemC = expectSystemFrom(harness, 16, '阿青');
      expect(systemC).toContain('喜欢胶片摄影');
      expect(systemC).not.toContain('小满');
      expect(expectSystemFrom(harness, 17, '阿青')).toContain('喜欢胶片摄影');
      const snapshotC = harness.runtime.getPersonaSnapshot();
      expect(snapshotC.version).toBe(computePersonaVersion(expectedC));
      expect(snapshotC.version).not.toBe(snapshotB.version);
      expect(snapshotC.loadedAt).toBe(expectedCRecoveredAt);
      expect(snapshotC.loadedAt).toBeGreaterThan(snapshotB.loadedAt);
      expect(harness.runtime.sessionManager.getSession('group-a')).toBe(sessionA);
      expect(harness.runtime.sessionManager.getSession('group-b')).toBe(sessionB);

      const shadowReport = harness.runtime.getShadowComparisonReport();
      expect(shadowReport.status).toBe('active');
      expect(shadowReport.modelCalls).toBe(0);
      expect(shadowReport.modelTokens).toBe(0);
      expect(shadowReport.incrementalCost.modelCalls).toBe(0);
      expect(shadowReport.incrementalCost.modelTokens).toBe(0);
      expect(shadowReport.events.inboundMessages).toBeGreaterThan(0);
      expect(harness.llm.requests).toHaveLength(18);
      expect([...harness.runtime.getAllowedGroups()]).toEqual(allowedGroupsBefore);

      const storedGroupA = await harness.store.recentMessages('group-a', 60, 'sim');
      const storedGroupB = await harness.store.recentMessages('group-b', 60, 'sim');
      expect(JSON.stringify(storedGroupA)).toContain('第一条');
      expect(JSON.stringify(storedGroupA)).toContain('换人设');
      expect(JSON.stringify(storedGroupA)).toContain('恢复');
      expect(JSON.stringify(storedGroupB)).toContain('第一条');
      expect(JSON.stringify(storedGroupB)).toContain('恢复');
    } finally {
      await harness.runtime.stop();
      await harness.store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps in-flight turns on their captured persona while new turns and rebuilt shadow use the new one', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-persona-inflight-'));
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    let resolveFirstRequest: (response: LlmChatResponse) => void = () => undefined;
    const firstRequestGate = new Promise<LlmChatResponse>((resolve) => {
      resolveFirstRequest = resolve;
    });
    let releasedFirstRequest = false;
    const releaseFirstRequest = (): void => {
      if (!releasedFirstRequest) {
        releasedFirstRequest = true;
        resolveFirstRequest(createReply(1));
      }
    };
    const harness = await createHarness({
      personaFile,
      shadowEnabled: false,
      handler: (_request, index) => {
        if (index === 1) {
          return firstRequestGate;
        }
        return createReply(index);
      },
    });
    try {
      expect(harness.runtime.isShadowComparisonEnabled()).toBe(false);
      expect(harness.runtime.getShadowComparisonReport().status).toBe('disabled');

      const oldEntries = buildSyntheticEntries(harness, 'inflight-old', '@阿橘 旧回合', [
        'group-a',
      ]);
      await harness.adapter.replayScript(oldEntries, { intervalMs: 0 });
      await pumpUntil(
        harness,
        () =>
          harness.llm.requests.length === 1 &&
          harness.runtime.sessionManager.getSession('group-a')?.getState() === 'thinking',
        'old turn to enter thinking state',
      );
      const sessionA = harness.runtime.sessionManager.getSession('group-a');
      expect(sessionA).toBeDefined();
      const activeTurnIdBeforeReload = sessionA?.getSnapshot().activeTurnId;
      expect(activeTurnIdBeforeReload).not.toBeNull();
      expect(harness.llm.requests[0]?.system).toContain('你是「阿橘」');

      await harness.clock.advanceBy(1_000);
      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      harness.runtime.enableShadowComparison();
      expect(harness.runtime.isShadowComparisonEnabled()).toBe(true);

      const newEntries = buildSyntheticEntries(harness, 'inflight-new', '@小满 新回合', [
        'group-b',
      ]);
      await harness.adapter.replayScript(newEntries, { intervalMs: 0 });
      await pumpUntil(
        harness,
        () =>
          harness.llm.requests.length === 2 &&
          harness.runtime.sessionManager.getSession('group-b')?.getState() !== 'thinking',
        'new turn on group-b to finish while group-a stays in flight',
      );
      expect(isSessionSettled(harness, 'group-b')).toBe(true);
      expect(harness.runtime.sessionManager.getSession('group-a')).toBe(sessionA);
      expect(sessionA?.getState()).toBe('thinking');
      expect(sessionA?.getSnapshot().activeTurnId).toBe(activeTurnIdBeforeReload);
      const oldTurnSystem = harness.llm.requests[0]?.system ?? '';
      expect(oldTurnSystem).toContain('你是「阿橘」');
      expect(oldTurnSystem).not.toContain('小满');
      const newTurnSystem = harness.llm.requests[1]?.system ?? '';
      expect(newTurnSystem).toContain('你是「小满」');
      expect(newTurnSystem).not.toContain('阿橘');
      const rebuiltShadowReport = harness.runtime.getShadowComparisonReport();
      expect(rebuiltShadowReport.status).toBe('active');
      expect(rebuiltShadowReport.events.inboundMessages).toBe(1);
      expect(rebuiltShadowReport.modelCalls).toBe(0);
      expect(rebuiltShadowReport.incrementalCost.modelCalls).toBe(0);

      releaseFirstRequest();
      await pumpUntil(
        harness,
        () => isSessionSettled(harness, 'group-a'),
        'old in-flight turn to settle after release',
      );
      expect(harness.llm.requests).toHaveLength(2);
      expect(harness.llm.requests[1]?.system).toContain('你是「小满」');
      const storedGroupA = await harness.store.recentMessages('group-a', 20, 'sim');
      expect(
        storedGroupA.some((message) => message.isSelf && message.sender.nickname === '阿橘'),
      ).toBe(true);
      const storedGroupB = await harness.store.recentMessages('group-b', 20, 'sim');
      expect(
        storedGroupB.some((message) => message.isSelf && message.sender.nickname === '小满'),
      ).toBe(true);

      await sendSynthetic(harness, 'inflight-next', '@小满 新回合A', ['group-a']);
      expect(harness.llm.requests).toHaveLength(3);
      expect(harness.llm.requests[2]?.system).toContain('你是「小满」');
      expect(harness.llm.requests[2]?.system).not.toContain('阿橘');
      expect(JSON.stringify(harness.llm.requests[2])).toContain('旧回合');
      expect(harness.runtime.sessionManager.getSession('group-a')).toBe(sessionA);
      const storedGroupAAfter = await harness.store.recentMessages('group-a', 20, 'sim');
      expect(JSON.stringify(storedGroupAAfter)).toContain('旧回合');
      expect(JSON.stringify(storedGroupAAfter)).toContain('新回合A');
      const shadowReportAfter = harness.runtime.getShadowComparisonReport();
      expect(shadowReportAfter.events.inboundMessages).toBe(2);
      expect(shadowReportAfter.modelCalls).toBe(0);
      expect(shadowReportAfter.incrementalCost.modelCalls).toBe(0);
    } finally {
      releaseFirstRequest();
      await harness.runtime.stop();
      await harness.store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports explicit SOUL.md hot reloads without turning SOUL into an alias or call sign', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-soul-reload-'));
    const soulFile = path.join(tempDir, 'SOUL.md');
    writePersonaFile(soulFile, SOUL_FREEFORM_MARKDOWN);
    const harness = await createHarness({
      personaFile: soulFile,
      allowNonMention: false,
      interestsEnabled: false,
    });
    try {
      expect(harness.runtime.persona.name).toBe('阿青');
      expect(harness.runtime.persona.personality).toContain('胶片摄影');
      expect(harness.runtime.persona.personality).toContain('不喜欢冗长解释');
      await sendSynthetic(harness, 'soul-reject', '@SOUL 误称', ['group-a']);
      expect(harness.llm.requests).toHaveLength(0);
      await sendSynthetic(harness, 'soul-accept', '@阿青 你好', ['group-a']);
      expect(harness.llm.requests).toHaveLength(1);
      expect(harness.llm.requests[0]?.system).toContain('你是「阿青」');
      expect(harness.llm.requests[0]?.system).toContain('胶片摄影');

      writePersonaFile(soulFile, '# 阿青\n\n## 性格\n');
      await sendSynthetic(harness, 'soul-broken', '@阿青 文件坏了', ['group-a']);
      expect(harness.llm.requests).toHaveLength(2);
      expect(harness.llm.requests[1]?.system).toContain('你是「阿青」');
      expect(harness.llm.requests[1]?.system).toContain('胶片摄影');

      writePersonaFile(soulFile, '# 小满\n\n## 性格\n新的性格。\n\n## 兴趣\n咖啡：手冲\n');
      await sendSynthetic(harness, 'soul-updated', '@小满 新内容', ['group-a']);
      expect(harness.llm.requests).toHaveLength(3);
      expect(harness.llm.requests[2]?.system).toContain('你是「小满」');
      expect(harness.llm.requests[2]?.system).toContain('新的性格');
      expect(harness.llm.requests[2]?.system).not.toContain('阿青');

      const snapshotBeforeBrokenComments = harness.runtime.getPersonaSnapshot();
      writePersonaFile(soulFile, '﻿---\nname: 伪名\n---\n<!--\n## 性格\n注释伪性格\n-->\n');
      await sendSynthetic(harness, 'soul-broken-comments', '@小满 注释坏文件', ['group-a']);
      expect(harness.llm.requests).toHaveLength(4);
      expect(harness.llm.requests[3]?.system).toContain('你是「小满」');
      expect(harness.llm.requests[3]?.system).not.toContain('注释伪性格');
      expect(harness.runtime.getPersonaSnapshot()).toBe(snapshotBeforeBrokenComments);
      expect(harness.runtime.personaLoadedAt).toBe(snapshotBeforeBrokenComments.loadedAt);
    } finally {
      await harness.runtime.stop();
      await harness.store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('observes shadow candidate alias changes before and after a hot reload during nonzero debounce', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-shadow-alias-'));
    const personaFile = path.join(tempDir, 'persona.md');
    writePersonaFile(personaFile, PERSONA_A_MARKDOWN);
    const harness = await createHarness({
      personaFile,
      shadowEnabled: true,
      allowNonMention: true,
      interestsEnabled: true,
      baseProbability: 0,
      debounceMs: 500,
      mentionDebounceMs: 500,
    });
    try {
      await deliverSynthetic(harness, 'shadow-alias-a', '阿橘 出来聊天');
      const reportBeforeReload = harness.runtime.getShadowComparisonReport();
      expect(reportBeforeReload.status).toBe('active');
      expect(reportBeforeReload.candidateDecisions).toMatchObject({
        reply: 0,
        silence: 0,
        undecided: 1,
        pending: 0,
      });
      expect(reportBeforeReload.undecidedReasons.semantic_judgment_required).toBe(1);
      expect(reportBeforeReload.events.inboundMessages).toBe(1);

      writePersonaFile(personaFile, PERSONA_B_MARKDOWN);
      const reloadAtMs = harness.clock.now();
      await harness.clock.advanceBy(500);
      await settleAllSessions(harness);
      const expectedB = parsePersonaMarkdown(PERSONA_B_MARKDOWN, personaFile);
      expect(harness.runtime.persona.name).toBe('小满');
      expect(harness.runtime.personaVersion).toBe(computePersonaVersion(expectedB));
      expect(harness.runtime.personaLoadedAt).toBe(reloadAtMs + 500);
      expect(harness.llm.requests).toHaveLength(1);
      expect(harness.llm.requests[0]?.system).toContain('你是「小满」');
      expect(harness.llm.requests[0]?.system).not.toContain('阿橘');

      await deliverSynthetic(harness, 'shadow-alias-old', '阿橘 出来聊天');
      const reportAfterOldAlias = harness.runtime.getShadowComparisonReport();
      expect(reportAfterOldAlias.candidateDecisions).toMatchObject({
        reply: 0,
        silence: 1,
        undecided: 1,
        pending: 0,
      });
      expect(reportAfterOldAlias.undecidedReasons.semantic_judgment_required).toBe(1);
      await harness.clock.advanceBy(500);
      await settleAllSessions(harness);
      expect(harness.llm.requests).toHaveLength(1);

      await deliverSynthetic(harness, 'shadow-alias-new', '小满 出来聊天');
      const reportAfterNewAlias = harness.runtime.getShadowComparisonReport();
      expect(reportAfterNewAlias.candidateDecisions).toMatchObject({
        reply: 0,
        silence: 1,
        undecided: 2,
        pending: 0,
      });
      expect(reportAfterNewAlias.undecidedReasons.semantic_judgment_required).toBe(2);
      await harness.clock.advanceBy(500);
      await settleAllSessions(harness);
      expect(harness.llm.requests).toHaveLength(2);
      expect(harness.llm.requests[1]?.system).toContain('你是「小满」');
      const finalReport = harness.runtime.getShadowComparisonReport();
      expect(finalReport.events.inboundMessages).toBe(3);
      expect(finalReport.modelCalls).toBe(0);
      expect(finalReport.modelTokens).toBe(0);
      expect(finalReport.incrementalCost.modelCalls).toBe(0);
    } finally {
      await harness.runtime.stop();
      await harness.store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('observes shadow candidate interest changes before and after a hot reload during nonzero debounce', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-shadow-interest-'));
    const personaFile = path.join(tempDir, 'persona.md');
    const interestPersonaA = [
      '# 阿橘',
      '',
      '## 性格',
      '爱看动画，说话轻快。',
      '',
      '## 兴趣',
      '动画：新番',
      '二次元：新番',
      '',
    ].join('\n');
    const interestPersonaB = [
      '# 小满',
      '',
      '## 性格',
      '专注手冲咖啡，语气温和。',
      '',
      '## 兴趣',
      '咖啡：手冲',
      '饮品：手冲',
      '',
    ].join('\n');
    writePersonaFile(personaFile, interestPersonaA);
    const harness = await createHarness({
      personaFile,
      shadowEnabled: true,
      allowNonMention: true,
      interestsEnabled: true,
      baseProbability: 0.15,
      debounceMs: 300,
      mentionDebounceMs: 300,
      interestBoost: 2,
      maxInterestMultiplier: 5,
    });
    try {
      await deliverSynthetic(harness, 'shadow-interest-a', '最近新番有点多');
      const reportBeforeReload = harness.runtime.getShadowComparisonReport();
      expect(reportBeforeReload.candidateDecisions).toMatchObject({
        reply: 1,
        silence: 0,
        undecided: 0,
        pending: 0,
      });
      await harness.clock.advanceBy(300);
      await settleAllSessions(harness);
      expect(harness.llm.requests).toHaveLength(1);
      expect(harness.llm.requests[0]?.system).toContain('你是「阿橘」');

      writePersonaFile(personaFile, interestPersonaB);
      await deliverSynthetic(harness, 'shadow-interest-old', '最近新番有点多');
      const reportAfterOldInterest = harness.runtime.getShadowComparisonReport();
      expect(reportAfterOldInterest.candidateDecisions).toMatchObject({
        reply: 1,
        silence: 1,
        undecided: 0,
        pending: 0,
      });
      await harness.clock.advanceBy(300);
      await settleAllSessions(harness);
      expect(harness.llm.requests).toHaveLength(1);

      await deliverSynthetic(harness, 'shadow-interest-new', '想喝手冲咖啡');
      const reportAfterNewInterest = harness.runtime.getShadowComparisonReport();
      expect(reportAfterNewInterest.candidateDecisions).toMatchObject({
        reply: 2,
        silence: 1,
        undecided: 0,
        pending: 0,
      });
      expect(reportAfterNewInterest.undecidedReasons).toEqual({});
      await harness.clock.advanceBy(300);
      await settleAllSessions(harness);
      expect(harness.llm.requests).toHaveLength(2);
      expect(harness.llm.requests[1]?.system).toContain('你是「小满」');
      const finalReport = harness.runtime.getShadowComparisonReport();
      expect(finalReport.events.inboundMessages).toBe(3);
      expect(finalReport.modelCalls).toBe(0);
      expect(finalReport.incrementalCost.modelCalls).toBe(0);
    } finally {
      await harness.runtime.stop();
      await harness.store.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps startup validation, explicit persona injection, builtin defaults, and display-name overrides', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-persona-overrides-'));
    try {
      const brokenSoulFile = path.join(tempDir, 'SOUL.md');
      writePersonaFile(brokenSoulFile, '# 阿青\n\n## 性格\n');
      const rejectedStore = await SqliteStore.open({ path: ':memory:' });
      try {
        await expect(
          BotRuntime.create({
            config: buildReloadConfig({ personaFile: brokenSoulFile }),
            store: rejectedStore,
            llmClient: new RecordingLlmClient(),
            clock: new ManualClock(BASE_TIME),
            random: () => 0.25,
            verbose: false,
            logWriter: () => undefined,
            simGroupId: 'group-a',
            simEnableStdin: false,
            simOutput: () => undefined,
          }),
        ).rejects.toThrow(PersonaLoadError);
      } finally {
        await rejectedStore.close();
      }

      const missingStore = await SqliteStore.open({ path: ':memory:' });
      try {
        await expect(
          BotRuntime.create({
            config: buildReloadConfig({
              personaFile: path.join(tempDir, 'does-not-exist.md'),
            }),
            store: missingStore,
            llmClient: new RecordingLlmClient(),
            clock: new ManualClock(BASE_TIME),
            random: () => 0.25,
            verbose: false,
            logWriter: () => undefined,
            simGroupId: 'group-a',
            simEnableStdin: false,
            simOutput: () => undefined,
          }),
        ).rejects.toThrow();
      } finally {
        await missingStore.close();
      }

      const configPath = path.join(tempDir, 'config.yaml');
      writePersonaFile(
        configPath,
        [
          'llm:',
          '  providers:',
          '    - name: fake-persona-reload',
          '      kind: openai',
          '      baseUrl: https://example.invalid/v1',
          '      apiKey: offline-placeholder',
          '  slots:',
          '    chat: { provider: fake-persona-reload, model: fake-chat }',
          '    vision: { provider: fake-persona-reload, model: fake-vision }',
          '',
        ].join('\n'),
      );
      writePersonaFile(path.join(tempDir, 'SOUL.md'), SOUL_FREEFORM_MARKDOWN);
      const loaded = loadConfig({
        configPath,
        cwd: tempDir,
        env: {},
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(loaded.config.persona.file).toBeNull();
      const builtinHarness = await createHarness({
        personaFile: null,
        allowNonMention: false,
        interestsEnabled: false,
      });
      try {
        expect(builtinHarness.runtime.persona).toEqual(DEFAULT_PERSONA);
        expect(builtinHarness.runtime.personaVersion).toBe(computePersonaVersion(DEFAULT_PERSONA));
        await sendSynthetic(builtinHarness, 'builtin-mention', `@${DEFAULT_PERSONA.name} 你好`, [
          'group-a',
        ]);
        expect(builtinHarness.llm.requests).toHaveLength(1);
        expect(builtinHarness.llm.requests[0]?.system).toContain(`你是「${DEFAULT_PERSONA.name}」`);
      } finally {
        await builtinHarness.runtime.stop();
        await builtinHarness.store.close();
      }

      const explicitPersona = parsePersonaMarkdown('# 显式\n\n## 性格\n只属于显式注入。\n');
      const injectionFile = path.join(tempDir, 'injection.md');
      writePersonaFile(injectionFile, PERSONA_A_MARKDOWN);
      const injectionHarness = await createHarness({
        personaFile: injectionFile,
        persona: explicitPersona,
        allowNonMention: false,
        interestsEnabled: false,
      });
      try {
        expect(injectionHarness.runtime.persona).toBe(explicitPersona);
        const explicitVersion = injectionHarness.runtime.personaVersion;
        writePersonaFile(injectionFile, PERSONA_B_MARKDOWN);
        await sendSynthetic(injectionHarness, 'explicit', '@显式 注入', ['group-a']);
        expect(injectionHarness.llm.requests).toHaveLength(1);
        expect(injectionHarness.llm.requests[0]?.system).toContain('你是「显式」');
        expect(injectionHarness.llm.requests[0]?.system).toContain('只属于显式注入');
        expect(injectionHarness.runtime.getPersonaSnapshot().persona).toBe(explicitPersona);
        expect(injectionHarness.runtime.personaVersion).toBe(explicitVersion);
      } finally {
        await injectionHarness.runtime.stop();
        await injectionHarness.store.close();
      }

      const overrideFile = path.join(tempDir, 'override.md');
      writePersonaFile(overrideFile, PERSONA_A_MARKDOWN);
      const overrideHarness = await createHarness({
        personaFile: overrideFile,
        simBotNickname: '团团',
        allowNonMention: false,
        interestsEnabled: false,
      });
      try {
        expect(overrideHarness.adapter.selfDisplayName).toBe('团团');
        await sendSynthetic(overrideHarness, 'override-first', '@团团 第一条', ['group-a']);
        expect(overrideHarness.llm.requests).toHaveLength(1);
        expect(overrideHarness.llm.requests[0]?.system).toContain('你是「阿橘」');
        expect(overrideHarness.llm.requests[0]?.system).toContain('群内显示名: @团团');
        writePersonaFile(overrideFile, PERSONA_B_MARKDOWN);
        await sendSynthetic(overrideHarness, 'override-second', '@团团 第二条', ['group-a']);
        expect(overrideHarness.llm.requests).toHaveLength(2);
        expect(overrideHarness.llm.requests[1]?.system).toContain('你是「小满」');
        expect(overrideHarness.llm.requests[1]?.system).toContain('群内显示名: @团团');
        expect(overrideHarness.adapter.selfDisplayName).toBe('团团');
        expect(overrideHarness.runtime.persona.name).toBe('小满');
        expect(overrideHarness.outputs.some((line) => line.includes('团团:'))).toBe(true);
      } finally {
        await overrideHarness.runtime.stop();
        await overrideHarness.store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('M8-2 persona version history isolation across two groups and restart', () => {
  const SAME_NAME_V1_MARKDOWN = [
    '# 小橘',
    '',
    '## 性格',
    '傲娇猫娘，喜欢自称本喵并爱调侃群友。',
    '',
    '## 说话风格',
    '句尾带喵，短句轻快。',
    '',
  ].join('\n');

  const SAME_NAME_V2_MARKDOWN = [
    '# 小橘',
    '',
    '## 性格',
    '冷静克制的技术群友，客观务实。',
    '',
    '## 说话风格',
    '简洁直白，绝不使用任何口癖或卖萌语气。',
    '',
  ].join('\n');

  function createTextReply(index: number, text: string): LlmChatResponse {
    return {
      text: '',
      toolCalls: [
        {
          id: `persona-history-call-${index}`,
          name: 'send_messages',
          arguments: { messages: [{ text }] },
        },
      ],
      stopReason: 'tool_use',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    };
  }

  function extractUserText(request: LlmChatRequest | undefined): string {
    expect(request).toBeDefined();
    const first = request?.messages[0]?.content;
    return typeof first === 'string' ? first : JSON.stringify(first ?? '');
  }

  it('isolates legacy and prior-version self replies across two groups, same-name style switch, explicit quotes, no-switch control, and file-backed SQLite restart while preserving facts and raw history', async () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ir1s-persona-history-'));
    const personaFile = path.join(tempDir, 'persona.md');
    const dbPath = path.join(tempDir, 'ir1s.db');

    try {
      const seedDb = new DatabaseSync(dbPath);
      try {
        const v15Res = runMigrations(seedDb, DEFAULT_MIGRATIONS.slice(0, 15));
        expect(v15Res.currentVersion).toBe(15);
        seedDb
          .prepare(
            `INSERT INTO messages (
              platform, group_id, message_id, sender_id, sender_name, timestamp,
              segments_json, text_plain, reply_to, is_self
            ) VALUES
              ('sim', 'group-a', 'legacy-human-a', 'user-a', '甲', ?, '[{"type":"text","text":"A群遗留事实：主节点在东京"}]', 'A群遗留事实：主节点在东京', NULL, 0),
              ('sim', 'group-a', 'legacy-self-a', 'sim-bot', '小橘', ?, '[{"type":"text","text":"A群遗留无版本旧腔调_LEGACY_A"}]', 'A群遗留无版本旧腔调_LEGACY_A', NULL, 1),
              ('sim', 'group-b', 'legacy-human-b', 'user-b', '乙', ?, '[{"type":"text","text":"B群遗留事实：备节点在大阪"}]', 'B群遗留事实：备节点在大阪', NULL, 0),
              ('sim', 'group-b', 'legacy-self-b', 'sim-bot', '小橘', ?, '[{"type":"text","text":"B群遗留无版本旧腔调_LEGACY_B"}]', 'B群遗留无版本旧腔调_LEGACY_B', NULL, 1)`,
          )
          .run(BASE_TIME - 40_000, BASE_TIME - 35_000, BASE_TIME - 30_000, BASE_TIME - 25_000);
      } finally {
        seedDb.close();
      }

      writePersonaFile(personaFile, SAME_NAME_V1_MARKDOWN);
      const parsedV1 = parsePersonaMarkdown(SAME_NAME_V1_MARKDOWN, personaFile);
      const parsedV2 = parsePersonaMarkdown(SAME_NAME_V2_MARKDOWN, personaFile);
      const versionV1 = computePersonaVersion(parsedV1);
      const versionV2 = computePersonaVersion(parsedV2);
      expect(versionV2).not.toBe(versionV1);
      expect(parsedV1.name).toBe('小橘');
      expect(parsedV2.name).toBe('小橘');

      let botV1MsgIdA = '';
      let botV1MsgIdB = '';
      let botV2MsgIdA = '';
      let botV2MsgIdB = '';

      const harness1 = await createHarness({
        personaFile,
        dbPath,
        clockStartMs: BASE_TIME,
        allowNonMention: false,
        interestsEnabled: false,
        handler: (request, index) => {
          const userText = extractUserText(request);
          const isV2 = request.system?.includes('冷静克制的技术群友') === true;
          const isGroupA = userText.includes('主节点在东京');
          if (!isV2) {
            if (isGroupA && userText.includes('刚才你记下的是哪台')) {
              return createTextReply(index, '本喵再确认一遍是MacBook喵_V1_CONTROL_A');
            }
            return createTextReply(
              index,
              isGroupA ? '本喵记住了A群主机喵_V1_TONE_A' : '本喵记住了B群主机喵_V1_TONE_B',
            );
          }
          return createTextReply(
            index,
            isGroupA ? '新版A群冷静步骤_V2_KEEP_A' : '新版B群冷静步骤_V2_KEEP_B',
          );
        },
      });

      try {
        expect(harness1.runtime.personaVersion).toBe(versionV1);

        const checkUpgradeDb = new DatabaseSync(dbPath, { readOnly: true });
        try {
          expect(readUserVersion(checkUpgradeDb)).toBe(20);
        } finally {
          checkUpgradeDb.close();
        }

        await harness1.adapter.replayScript(
          [
            {
              groupId: 'group-a',
              nickname: '甲',
              userId: 'user-a',
              text: '@小橘 我主机是 MacBook Pro 16',
              messageId: 'turn1-a',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness1);

        await harness1.clock.advanceBy(1_000);
        await harness1.adapter.replayScript(
          [
            {
              groupId: 'group-b',
              nickname: '乙',
              userId: 'user-b',
              text: '@小橘 我这边是 Arch Linux 工作站',
              messageId: 'turn1-b',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness1);

        expect(harness1.llm.requests).toHaveLength(2);
        const req1A = harness1.llm.requests[0];
        const user1A = extractUserText(req1A);
        expect(req1A?.system).toContain('傲娇猫娘');
        expect(user1A).toContain('A群遗留事实：主节点在东京');
        expect(user1A).toContain('我主机是 MacBook Pro 16');
        expect(user1A).toContain(`${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`);
        expect(user1A).not.toContain('LEGACY_A');
        expect(user1A).not.toContain('大阪');

        const req1B = harness1.llm.requests[1];
        const user1B = extractUserText(req1B);
        expect(req1B?.system).toContain('傲娇猫娘');
        expect(user1B).toContain('B群遗留事实：备节点在大阪');
        expect(user1B).toContain('Arch Linux 工作站');
        expect(user1B).toContain(`${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`);
        expect(user1B).not.toContain('LEGACY_B');
        expect(user1B).not.toContain('东京');

        const stored1A = await harness1.store.recentMessages('group-a', 20, 'sim');
        const botV1A = stored1A.find(
          (m) => m.isSelf && extractPlainText(m.segments).includes('V1_TONE_A'),
        );
        expect(botV1A?.personaVersion).toBe(versionV1);
        botV1MsgIdA = botV1A!.messageId;

        const stored1B = await harness1.store.recentMessages('group-b', 20, 'sim');
        const botV1B = stored1B.find(
          (m) => m.isSelf && extractPlainText(m.segments).includes('V1_TONE_B'),
        );
        expect(botV1B?.personaVersion).toBe(versionV1);
        botV1MsgIdB = botV1B!.messageId;

        await harness1.clock.advanceBy(1_000);
        await harness1.adapter.replayScript(
          [
            {
              groupId: 'group-a',
              nickname: '甲',
              userId: 'user-a',
              replyToMessageId: botV1MsgIdA,
              text: '@小橘 刚才你记下的是哪台？',
              messageId: 'turn2-control-a',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness1);

        expect(harness1.llm.requests).toHaveLength(3);
        const userControlA = extractUserText(harness1.llm.requests[2]);
        expect(userControlA).toContain('[你(小橘)]: 本喵记住了A群主机喵_V1_TONE_A');
        expect(userControlA).toContain(
          '[回复 你(小橘)(#4)「本喵记住了A群主机喵_V1_TONE_A」] @小橘(你) 刚才你记下的是哪台？',
        );
        expect(userControlA).toContain(
          `${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
        );
        expect(userControlA).not.toContain('LEGACY_A');

        await harness1.clock.advanceBy(2_000);
        writePersonaFile(personaFile, SAME_NAME_V2_MARKDOWN);

        await harness1.adapter.replayScript(
          [
            {
              groupId: 'group-a',
              nickname: '甲',
              userId: 'user-a',
              replyToMessageId: botV1MsgIdA,
              text: '你刚才提到的端口 8443 方案怎么排查？',
              messageId: 'turn3-v2-a',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness1);

        await harness1.clock.advanceBy(1_000);
        await harness1.adapter.replayScript(
          [
            {
              groupId: 'group-b',
              nickname: '乙',
              userId: 'user-b',
              replyToMessageId: botV1MsgIdB,
              text: '@小橘 刚才那条建议能再确认下吗？',
              messageId: 'turn3-v2-b',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness1);

        expect(harness1.runtime.personaVersion).toBe(versionV2);
        expect(harness1.llm.requests).toHaveLength(5);

        const req3A = harness1.llm.requests[3];
        const user3A = extractUserText(req3A);
        expect(req3A?.system).toContain('你是「小橘」');
        expect(req3A?.system).toContain('冷静克制的技术群友');
        expect(req3A?.system).not.toContain('傲娇猫娘');
        expect(user3A).not.toContain('LEGACY_A');
        expect(user3A).not.toContain('V1_TONE_A');
        expect(user3A).not.toContain('V1_CONTROL_A');
        expect(user3A).not.toContain('本喵');
        expect(user3A).not.toContain('大阪');
        expect(user3A).toContain(`${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`);
        expect(user3A).toContain(
          `[回复 ${STALE_SELF_REPLY_TARGET_LABEL}(#4)「${STALE_SELF_REPLY_PREVIEW_PLACEHOLDER}」] 你刚才提到的端口 8443 方案怎么排查？`,
        );
        expect(user3A).toContain('A群遗留事实：主节点在东京');
        expect(user3A).toContain('我主机是 MacBook Pro 16');

        const req3B = harness1.llm.requests[4];
        const user3B = extractUserText(req3B);
        expect(req3B?.system).toContain('你是「小橘」');
        expect(req3B?.system).toContain('冷静克制的技术群友');
        expect(req3B?.system).not.toContain('傲娇猫娘');
        expect(user3B).not.toContain('LEGACY_B');
        expect(user3B).not.toContain('V1_TONE_B');
        expect(user3B).not.toContain('本喵');
        expect(user3B).not.toContain('东京');
        expect(user3B).toContain(`${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`);
        expect(user3B).toContain(
          `[回复 ${STALE_SELF_REPLY_TARGET_LABEL}(#4)「${STALE_SELF_REPLY_PREVIEW_PLACEHOLDER}」] @小橘(你) 刚才那条建议能再确认下吗？`,
        );
        expect(user3B).toContain('B群遗留事实：备节点在大阪');
        expect(user3B).toContain('Arch Linux 工作站');

        const storedAfterSwitchA = await harness1.store.recentMessages('group-a', 20, 'sim');
        const botV2A = storedAfterSwitchA.find(
          (m) => m.isSelf && extractPlainText(m.segments).includes('V2_KEEP_A'),
        );
        expect(botV2A?.personaVersion).toBe(versionV2);
        botV2MsgIdA = botV2A!.messageId;

        const storedAfterSwitchB = await harness1.store.recentMessages('group-b', 20, 'sim');
        const botV2B = storedAfterSwitchB.find(
          (m) => m.isSelf && extractPlainText(m.segments).includes('V2_KEEP_B'),
        );
        expect(botV2B?.personaVersion).toBe(versionV2);
        botV2MsgIdB = botV2B!.messageId;
      } finally {
        await harness1.runtime.stop();
        await harness1.store.close();
      }

      const harness2 = await createHarness({
        personaFile,
        dbPath,
        clockStartMs: BASE_TIME + 60_000,
        allowNonMention: false,
        interestsEnabled: false,
        handler: (request, index) => {
          const userText = extractUserText(request);
          const isGroupA = userText.includes('主节点在东京');
          return createTextReply(
            index,
            isGroupA ? '重启后A群继续冷静回复_V2_AFTER_A' : '重启后B群继续冷静回复_V2_AFTER_B',
          );
        },
      });

      try {
        expect(harness2.runtime.personaVersion).toBe(versionV2);

        await harness2.adapter.replayScript(
          [
            {
              groupId: 'group-a',
              nickname: '甲',
              userId: 'user-a',
              replyToMessageId: botV2MsgIdA,
              text: '重启后确认下你刚才的新版步骤',
              messageId: 'restart-a',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness2);

        await harness2.clock.advanceBy(1_000);
        await harness2.adapter.replayScript(
          [
            {
              groupId: 'group-b',
              nickname: '乙',
              userId: 'user-b',
              replyToMessageId: botV1MsgIdB,
              text: '重启后回溯你最早那条建议',
              messageId: 'restart-b',
              delayMs: 0,
            },
          ],
          { intervalMs: 0 },
        );
        await settleAllSessions(harness2);

        expect(harness2.llm.requests).toHaveLength(2);

        const restartReqA = harness2.llm.requests[0];
        const restartUserA = extractUserText(restartReqA);
        expect(restartReqA?.system).toContain('冷静克制的技术群友');
        expect(restartUserA).toContain('[你(小橘)]: 新版A群冷静步骤_V2_KEEP_A');
        expect(restartUserA).toContain(
          '[回复 你(小橘)(#8)「新版A群冷静步骤_V2_KEEP_A」] 重启后确认下你刚才的新版步骤',
        );
        expect(restartUserA).toContain(
          `${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
        );
        expect(restartUserA).not.toContain('LEGACY_A');
        expect(restartUserA).not.toContain('V1_TONE_A');
        expect(restartUserA).not.toContain('V1_CONTROL_A');
        expect(restartUserA).not.toContain('本喵');
        expect(restartUserA).not.toContain('V2_KEEP_B');
        expect(restartUserA).not.toContain('大阪');
        expect(restartUserA).toContain('A群遗留事实：主节点在东京');
        expect(restartUserA).toContain('我主机是 MacBook Pro 16');

        const restartReqB = harness2.llm.requests[1];
        const restartUserB = extractUserText(restartReqB);
        expect(restartReqB?.system).toContain('冷静克制的技术群友');
        expect(restartUserB).toContain('[你(小橘)]: 新版B群冷静步骤_V2_KEEP_B');
        expect(restartUserB).toContain(
          `${STALE_SELF_AUTHOR_LABEL}: ${STALE_SELF_MESSAGE_PLACEHOLDER}`,
        );
        expect(restartUserB).toContain(
          `[回复 ${STALE_SELF_REPLY_TARGET_LABEL}(#4)「${STALE_SELF_REPLY_PREVIEW_PLACEHOLDER}」] 重启后回溯你最早那条建议`,
        );
        expect(restartUserB).not.toContain('LEGACY_B');
        expect(restartUserB).not.toContain('V1_TONE_B');
        expect(restartUserB).not.toContain('本喵');
        expect(restartUserB).not.toContain('V2_KEEP_A');
        expect(restartUserB).not.toContain('东京');
        expect(restartUserB).toContain('B群遗留事实：备节点在大阪');
        expect(restartUserB).toContain('Arch Linux 工作站');

        const persistedA = await harness2.store.recentMessages('group-a', 30, 'sim');
        expect(persistedA.find((m) => m.messageId === 'legacy-self-a')).toMatchObject({
          isSelf: true,
          segments: [{ type: 'text', text: 'A群遗留无版本旧腔调_LEGACY_A' }],
        });
        expect(
          persistedA.find((m) => m.messageId === 'legacy-self-a')?.personaVersion,
        ).toBeUndefined();
        expect(persistedA.find((m) => m.messageId === botV1MsgIdA)).toMatchObject({
          isSelf: true,
          personaVersion: versionV1,
        });
        expect(
          extractPlainText(persistedA.find((m) => m.messageId === botV1MsgIdA)!.segments),
        ).toContain('V1_TONE_A');
        expect(persistedA.find((m) => m.messageId === botV2MsgIdA)).toMatchObject({
          isSelf: true,
          personaVersion: versionV2,
        });
        expect(persistedA.find((m) => m.messageId === 'legacy-human-a')).toMatchObject({
          isSelf: false,
          segments: [{ type: 'text', text: 'A群遗留事实：主节点在东京' }],
        });

        const persistedB = await harness2.store.recentMessages('group-b', 30, 'sim');
        expect(
          persistedB.find((m) => m.messageId === 'legacy-self-b')?.personaVersion,
        ).toBeUndefined();
        expect(
          extractPlainText(persistedB.find((m) => m.messageId === 'legacy-self-b')!.segments),
        ).toContain('LEGACY_B');
        expect(persistedB.find((m) => m.messageId === botV1MsgIdB)?.personaVersion).toBe(versionV1);
        expect(
          extractPlainText(persistedB.find((m) => m.messageId === botV1MsgIdB)!.segments),
        ).toContain('V1_TONE_B');
        expect(persistedB.find((m) => m.messageId === botV2MsgIdB)?.personaVersion).toBe(versionV2);
      } finally {
        await harness2.runtime.stop();
        await harness2.store.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
