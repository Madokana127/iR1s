import { ManualClock } from '../src/adapters/sim/clock.js';
import type { SimScriptEntry } from '../src/adapters/sim/script.js';
import { SimAdapter } from '../src/adapters/sim/sim-adapter.js';
import {
  APP_NAME,
  createDefaultBehaviorConfig,
  type BehaviorActivity,
} from '../src/config/index.js';
import { SpeakGate } from '../src/core/gate.js';

export interface CalibrationScenario {
  name: string;
  description: string;
  durationHours: number;
  entries: SimScriptEntry[];
}

export interface CalibrationMetrics {
  tier: BehaviorActivity;
  scenario: string;
  callsPerHour: number;
  spokenReplies: number;
  ambientReplies: number;
  mentionReplies: number;
  avgMentionWaitMs: number;
  maxMentionWaitMs: number;
  staleDrops: number;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function buildScenarioEntries(params: {
  totalMinutes: number;
  ambientMessagesPerMinute: number;
  mentionEveryMinutes: number;
  weakAliasEveryMessages: number;
  burstEveryMinutes: number;
  burstCount: number;
  botUserId: string;
  seed: number;
}): SimScriptEntry[] {
  const rng = createMulberry32(params.seed);
  const entries: Array<{ atMs: number; entry: SimScriptEntry }> = [];
  const users = ['u-alice', 'u-bob', 'u-carol', 'u-dave', 'u-erin'];
  const nicknames = ['小艾', '阿波', '卡罗', '大卫', '艾琳'];
  const totalMs = params.totalMinutes * 60_000;

  let msgIndex = 0;
  const ambientIntervalMs = Math.round(60_000 / Math.max(0.1, params.ambientMessagesPerMinute));

  for (let t = 5_000; t < totalMs; t += ambientIntervalMs) {
    msgIndex += 1;
    const jitter = Math.round((rng() - 0.5) * Math.min(2000, ambientIntervalMs * 0.4));
    const atMs = Math.max(1_000, Math.min(totalMs - 1_000, t + jitter));
    const userIdx = msgIndex % users.length;
    const useWeakAlias =
      params.weakAliasEveryMessages > 0 && msgIndex % params.weakAliasEveryMessages === 0;
    entries.push({
      atMs,
      entry: {
        userId: users[userIdx],
        nickname: nicknames[userIdx],
        text: useWeakAlias ? `${APP_NAME} 你觉得呢 #${msgIndex}` : `群聊消息 #${msgIndex}`,
      },
    });
  }

  if (params.burstEveryMinutes > 0 && params.burstCount > 0) {
    for (
      let burstStart = params.burstEveryMinutes * 60_000;
      burstStart < totalMs - 20_000;
      burstStart += params.burstEveryMinutes * 60_000
    ) {
      for (let b = 0; b < params.burstCount; b += 1) {
        msgIndex += 1;
        const userIdx = (msgIndex + b) % users.length;
        entries.push({
          atMs: burstStart + b * 650,
          entry: {
            userId: users[userIdx],
            nickname: nicknames[userIdx],
            text: `热聊刷屏 ${b + 1}-${msgIndex}`,
          },
        });
      }
    }
  }

  for (
    let mentionAt = params.mentionEveryMinutes * 60_000;
    mentionAt < totalMs - 15_000;
    mentionAt += params.mentionEveryMinutes * 60_000
  ) {
    msgIndex += 1;
    const userIdx = msgIndex % users.length;
    entries.push({
      atMs: mentionAt,
      entry: {
        userId: users[userIdx],
        nickname: nicknames[userIdx],
        segments: [
          { type: 'at', userId: params.botUserId, name: APP_NAME },
          { type: 'text', text: `帮我看下这个问题 #${msgIndex}` },
        ],
      },
    });
    // Include occasional rapid repeat from the same user to exercise mention coalescing.
    if (msgIndex % 2 === 0) {
      entries.push({
        atMs: mentionAt + 250,
        entry: {
          userId: users[userIdx],
          nickname: nicknames[userIdx],
          segments: [
            { type: 'at', userId: params.botUserId, name: APP_NAME },
            { type: 'text', text: `补充一句 #${msgIndex}` },
          ],
        },
      });
    }
  }

  entries.sort((a, b) => a.atMs - b.atMs);

  let prevAt = 0;
  return entries.map((item) => {
    const delayMs = Math.max(0, item.atMs - prevAt);
    prevAt = item.atMs;
    return {
      ...item.entry,
      delayMs,
    };
  });
}

function buildScenarios(botUserId: string): CalibrationScenario[] {
  return [
    {
      name: '安静群 (18条/时)',
      description: '低活跃群聊，偶发点名',
      durationHours: 1,
      entries: buildScenarioEntries({
        totalMinutes: 60,
        ambientMessagesPerMinute: 0.25,
        mentionEveryMinutes: 15,
        weakAliasEveryMessages: 12,
        burstEveryMinutes: 0,
        burstCount: 0,
        botUserId,
        seed: 101,
      }),
    },
    {
      name: '普通群 (140条/时)',
      description: '日常闲聊 + 小波段对话 + 点名',
      durationHours: 1,
      entries: buildScenarioEntries({
        totalMinutes: 60,
        ambientMessagesPerMinute: 2,
        mentionEveryMinutes: 8,
        weakAliasEveryMessages: 35,
        burstEveryMinutes: 20,
        burstCount: 8,
        botUserId,
        seed: 202,
      }),
    },
    {
      name: '活跃群 (460条/时)',
      description: '高频刷屏 + 密集连发 + 点名',
      durationHours: 1,
      entries: buildScenarioEntries({
        totalMinutes: 60,
        ambientMessagesPerMinute: 6,
        mentionEveryMinutes: 5,
        weakAliasEveryMessages: 45,
        burstEveryMinutes: 10,
        burstCount: 16,
        botUserId,
        seed: 303,
      }),
    },
  ];
}

export interface RunCalibrationOptions {
  random?: () => number;
}

export async function runCalibration(
  tier: BehaviorActivity,
  scenario: CalibrationScenario,
  botUserId: string,
  options?: RunCalibrationOptions,
): Promise<CalibrationMetrics> {
  const clock = new ManualClock(1_765_000_000_000);
  const behavior = {
    ...createDefaultBehaviorConfig(),
    activity: tier,
    aliases: [APP_NAME],
  };

  const gate = new SpeakGate(
    Object.assign(
      {
        selfUserId: botUserId,
        behavior,
        allowedGroups: ['cal-group'],
        clock,
        random: createMulberry32(999 + tier.length * 37),
      },
      options?.random !== undefined ? { random: options.random } : undefined,
    ),
  );

  const adapter = new SimAdapter({
    groupId: 'cal-group',
    botUserId,
    botNickname: APP_NAME,
    clock,
    enableStdin: false,
    output: () => {},
  });

  const simulatedProcessingMs = 2200;
  let scheduledFlushId = 0;
  let pendingFlushDeadline = Number.POSITIVE_INFINITY;
  let activeResponseId = 0;
  let activeResponseEndMs: number | null = null;
  let newMessagesDuringResponse = 0;
  let currentResponseIsMention = false;

  let modelCalls = 0;
  let spokenReplies = 0;
  let ambientReplies = 0;
  let mentionReplies = 0;
  let staleDrops = 0;
  const mentionWaits: number[] = [];
  const mentionOpenedAtByTurn = new Map<string, number>();

  const runSimulatedResponse = async (isMention: boolean): Promise<void> => {
    const responseId = ++activeResponseId;
    currentResponseIsMention = isMention;
    newMessagesDuringResponse = 0;
    const finishAt = clock.now() + simulatedProcessingMs;
    activeResponseEndMs = finishAt;

    await clock.sleep(simulatedProcessingMs);
    if (activeResponseId !== responseId) {
      // Superseded by a newer turn (e.g., direct mention preempting an active response)
      staleDrops += 1;
      return;
    }
    if (activeResponseEndMs === finishAt) {
      activeResponseEndMs = null;
    }

    if (newMessagesDuringResponse >= 2 && !currentResponseIsMention) {
      staleDrops += 1;
      return;
    }

    spokenReplies += 1;
    if (currentResponseIsMention) {
      mentionReplies += 1;
    } else {
      ambientReplies += 1;
    }
    await adapter.sendGroupMessage('cal-group', {
      segments: [{ type: 'text', text: '校准回复' }],
    });
    gate.recordBotMessageSent('cal-group', clock.now(), 'sim');
  };

  const scheduleWindowFlush = (flushAtMs: number): void => {
    const token = ++scheduledFlushId;
    pendingFlushDeadline = flushAtMs;
    const waitMs = Math.max(0, flushAtMs - clock.now());
    void clock.sleep(waitMs).then(async () => {
      if (token !== scheduledFlushId) {
        return;
      }
      pendingFlushDeadline = Number.POSITIVE_INFINITY;
      const flushed = gate.flushWindow('cal-group', { platform: 'sim' });
      if (flushed.action !== 'respond_now' || !flushed.triggerMessage) {
        return;
      }

      modelCalls += 1;
      const isMention = flushed.reason === 'direct_mention';
      if (isMention) {
        const openedAt = mentionOpenedAtByTurn.get('cal-group') ?? clock.now();
        mentionWaits.push(Math.max(0, clock.now() - openedAt));
        mentionOpenedAtByTurn.delete('cal-group');
      }

      await runSimulatedResponse(isMention);
    });
  };

  adapter.onEvent(async (event) => {
    if (event.type !== 'message.created' || event.message.isSelf) {
      return;
    }
    if (activeResponseEndMs !== null && clock.now() < activeResponseEndMs) {
      newMessagesDuringResponse += 1;
    }

    const decision = await gate.evaluateMessage({ message: event.message, inserted: true });
    if (decision.action === 'debounce' && decision.flushAtMs !== undefined) {
      if (
        decision.addressing?.isDirectMention &&
        !mentionOpenedAtByTurn.has(event.message.groupId)
      ) {
        mentionOpenedAtByTurn.set(event.message.groupId, clock.now());
      }
      if (decision.flushAtMs !== pendingFlushDeadline) {
        scheduleWindowFlush(decision.flushAtMs);
      }
    } else if (decision.action === 'respond_now') {
      modelCalls += 1;
      const isMention = decision.reason === 'direct_mention';
      if (isMention) {
        mentionWaits.push(0);
      }
      void runSimulatedResponse(isMention);
    }
  });

  await adapter.start();
  const replayTask = adapter.replayScript(scenario.entries);
  await clock.runAll();
  await replayTask;
  await adapter.stop();

  const avgMentionWaitMs =
    mentionWaits.length > 0
      ? Math.round(mentionWaits.reduce((sum, item) => sum + item, 0) / mentionWaits.length)
      : 0;
  const maxMentionWaitMs = mentionWaits.length > 0 ? Math.max(...mentionWaits) : 0;

  return {
    tier,
    scenario: scenario.name,
    callsPerHour: Number((modelCalls / scenario.durationHours).toFixed(1)),
    spokenReplies,
    ambientReplies,
    mentionReplies,
    avgMentionWaitMs,
    maxMentionWaitMs,
    staleDrops,
  };
}

async function main(): Promise<void> {
  const botUserId = 'cal-bot';
  const scenarios = buildScenarios(botUserId);
  const tiers: readonly BehaviorActivity[] = ['quiet', 'normal', 'lively'];
  const results: CalibrationMetrics[] = [];

  for (const tier of tiers) {
    for (const scenario of scenarios) {
      results.push(await runCalibration(tier, scenario, botUserId));
    }
  }

  console.log(`${APP_NAME} 发言门控参数校准结果（固定 1 小时 sim 剧本）:`);
  console.log('档位\t场景\t\t每小时调用数\t发言数(主动/点名)\t点名平均/最大等待(ms)\t过期丢弃数');
  for (const row of results) {
    console.log(
      `${row.tier}\t${row.scenario}\t${row.callsPerHour}\t\t${row.spokenReplies} (${row.ambientReplies}/${row.mentionReplies})\t\t${row.avgMentionWaitMs}/${row.maxMentionWaitMs}\t\t\t${row.staleDrops}`,
    );
  }
}

if (!process.env['VITEST']) {
  await main();
}
