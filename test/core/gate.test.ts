import { describe, expect, it } from 'vitest';
import { runCalibration } from '../../scripts/calibrate-gate.js';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import {
  APP_NAME,
  createDefaultBehaviorConfig,
  type BehaviorConfig,
} from '../../src/config/index.js';
import type { ChatMessage } from '../../src/core/events.js';
import {
  GroupActivityTracker,
  MentionQuotaTracker,
  SpeakGate,
  analyzeConversationQuestionState,
  computeNonMentionProbability,
  isBotQuestionMessage,
  isHumanQuestionMessage,
  isPureNonAnswerMessage,
} from '../../src/core/gate.js';
import { SqliteStore } from '../../src/store/index.js';

function createSequenceRandom(values: readonly number[], fallback = 0.99): () => number {
  let index = 0;
  return () => {
    const val = values[index];
    index += 1;
    return val ?? fallback;
  };
}

function makeMessage(overrides: Partial<ChatMessage> & { messageId: string }): ChatMessage {
  return {
    platform: 'onebot11',
    groupId: 'g-1',
    sender: {
      userId: 'u-1',
      nickname: '群友1',
    },
    timestamp: 1_765_000_000_000,
    segments: [{ type: 'text', text: '今天吃啥' }],
    isSelf: false,
    ...overrides,
  };
}

function makeBehavior(overrides: Partial<BehaviorConfig> = {}): BehaviorConfig {
  const base = createDefaultBehaviorConfig();
  return {
    ...base,
    ...overrides,
    mentionQuota: {
      ...base.mentionQuota,
      ...overrides.mentionQuota,
    },
    tiers: {
      quiet: { ...base.tiers.quiet, ...overrides.tiers?.quiet },
      normal: { ...base.tiers.normal, ...overrides.tiers?.normal },
      lively: { ...base.tiers.lively, ...overrides.tiers?.lively },
    },
  };
}

describe('SpeakGate and GroupActivityTracker', () => {
  it('handles direct mentions (@self and reply-to-self) with <= 2s debounce and preempts active non-mention window', async () => {
    const clock = new ManualClock(10_000);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      await store.insertMessage(
        makeMessage({
          messageId: 'bot-msg-1',
          sender: { userId: 'bot-1', nickname: APP_NAME },
          isSelf: true,
          segments: [{ type: 'text', text: '早呀' }],
        }),
      );

      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({ mentionDebounceMs: 800 }),
        store,
        clock,
        random: () => 0.99,
      });

      // Ambient message opens a 4500ms window
      const ambient = await gate.evaluateMessage({
        message: makeMessage({ messageId: 'm-1', segments: [{ type: 'text', text: '有人吗' }] }),
        inserted: true,
      });
      expect(ambient.action).toBe('debounce');
      expect(ambient.delayMs).toBe(4500);
      expect(ambient.flushAtMs).toBe(14_500);

      // Direct @self arrives at t=11_000 -> preempts and shortens deadline to <= 11_800ms
      await clock.advanceBy(1_000);
      const mention = await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'm-2',
          sender: { userId: 'u-2', nickname: '小红' },
          segments: [
            { type: 'at', userId: 'bot-1' },
            { type: 'text', text: '看看这个' },
          ],
        }),
        inserted: true,
      });
      expect(mention.action).toBe('debounce');
      expect(mention.delayMs).toBeLessThanOrEqual(2000);
      expect(mention.delayMs).toBe(800);
      expect(mention.flushAtMs).toBe(11_800);

      await clock.advanceBy(800);
      const flushed = gate.flushWindow('g-1');
      expect(flushed.action).toBe('respond_now');
      expect(flushed.reason).toBe('direct_mention');
      expect(flushed.quotaConsumed).toBe(true);
      expect(flushed.triggerMessage?.messageId).toBe('m-2');

      // Reply to bot's own message via Store lookup also triggers respond_now
      await clock.advanceBy(1_000);
      const replyMention = await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'm-3',
          sender: { userId: 'u-3', nickname: '小蓝' },
          replyToMessageId: 'bot-msg-1',
          segments: [{ type: 'text', text: '我同意' }],
        }),
        inserted: true,
      });
      expect(replyMention.action).toBe('debounce');
      await clock.advanceBy(800);
      const flushedReply = gate.flushWindow('g-1');
      expect(flushedReply.action).toBe('respond_now');
      expect(flushedReply.reason).toBe('direct_mention');
      expect(flushedReply.triggerMessage?.messageId).toBe('m-3');
    } finally {
      await store.close();
    }
  });

  it('bounds continuous non-mention chatter with hard maxCoalesceMs deadline and samples once per window', async () => {
    const clock = new ManualClock(0);
    let randomCalls = 0;
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        activity: 'normal',
        tiers: {
          quiet: {
            allowNonMention: true,
            baseProbability: 0.015,
            debounceMs: 2500,
            maxCoalesceMs: 5000,
          },
          normal: {
            allowNonMention: true,
            baseProbability: 0.2,
            debounceMs: 3000,
            maxCoalesceMs: 7000,
          },
          lively: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 6000,
            maxCoalesceMs: 12000,
          },
        },
      }),
      clock,
      random: () => {
        randomCalls += 1;
        return 0.1;
      },
    });

    // t=0: window opens (debounceUntil=3000, hardDeadline=7000)
    const d1 = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'c1', segments: [{ type: 'text', text: 'msg 1' }] }),
      inserted: true,
    });
    expect(d1.action).toBe('debounce');
    expect(d1.flushAtMs).toBe(3000);
    expect(randomCalls).toBe(0);

    // t=2500: extended to 5500
    await clock.advanceBy(2500);
    const d2 = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'c2', segments: [{ type: 'text', text: 'msg 2' }] }),
      inserted: true,
    });
    expect(d2.action).toBe('debounce');
    expect(d2.flushAtMs).toBe(5500);
    expect(randomCalls).toBe(0);

    // t=5000: candidate 8000 is capped to hardDeadline=7000!
    await clock.advanceBy(2500);
    const d3 = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'c3', segments: [{ type: 'text', text: 'msg 3' }] }),
      inserted: true,
    });
    expect(d3.action).toBe('debounce');
    expect(d3.flushAtMs).toBe(7000);
    expect(d3.delayMs).toBe(2000);
    expect(randomCalls).toBe(0);

    // t=6500: still capped at 7000 (cannot renew infinitely)
    await clock.advanceBy(1500);
    const d4 = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'c4', segments: [{ type: 'text', text: 'msg 4' }] }),
      inserted: true,
    });
    expect(d4.action).toBe('debounce');
    expect(d4.flushAtMs).toBe(7000);
    expect(d4.delayMs).toBe(500);
    expect(randomCalls).toBe(0);

    // t=7000: flush samples ONCE for the entire window
    await clock.advanceBy(500);
    const flushed = gate.flushWindow('g-1');
    expect(flushed.action).toBe('respond_now');
    expect(flushed.reason).toBe('probability_hit');
    expect(flushed.triggerMessage?.messageId).toBe('c4');
    expect(randomCalls).toBe(1);
    expect(gate.getPendingWindow('g-1')).toBeNull();
  });

  it('evaluates probability distribution across quiet, normal, and lively tiers with deterministic random sequences', async () => {
    const seq = [0.01, 0.05, 0.12, 0.2];
    const resultsByTier: Record<string, string[]> = {};

    for (const activity of ['quiet', 'normal', 'lively'] as const) {
      const clock = new ManualClock(0);
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({
          activity,
          cooldownMs: 0,
          tiers: {
            quiet: {
              allowNonMention: true,
              baseProbability: 0.015,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            normal: {
              allowNonMention: true,
              baseProbability: 0.07,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            lively: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
          },
        }),
        clock,
        random: createSequenceRandom(seq),
      });

      const actions: string[] = [];
      for (let i = 0; i < seq.length; i += 1) {
        await clock.advanceBy(1000);
        const decision = await gate.evaluateMessage({
          message: makeMessage({
            messageId: `t-${activity}-${i}`,
            segments: [{ type: 'text', text: `话术 ${i}` }],
          }),
          inserted: true,
        });
        actions.push(decision.action);
      }
      resultsByTier[activity] = actions;
    }

    // quiet (0.015): hits 0.01 only
    expect(resultsByTier['quiet']).toEqual(['respond_now', 'skip', 'skip', 'skip']);
    // normal (0.07): hits 0.01 and 0.05
    expect(resultsByTier['normal']).toEqual(['respond_now', 'respond_now', 'skip', 'skip']);
    // lively (0.14): hits 0.01, 0.05, 0.12
    expect(resultsByTier['lively']).toEqual(['respond_now', 'respond_now', 'respond_now', 'skip']);
  });

  it('merges same-user repeated mentions and enforces per-user, per-group, and global mention quotas', async () => {
    const clock = new ManualClock(1_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1', 'g-2', 'g-3'],
      behavior: makeBehavior({
        mentionDebounceMs: 500,
        repeatThreshold: 10,
        mentionQuota: {
          windowMs: 60_000,
          perUser: 2,
          perGroup: 3,
          global: 4,
        },
      }),
      clock,
    });

    // 3 rapid mentions from user A within 300ms merge into ONE window & consume only 1 quota
    const m1 = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uA-1',
        sender: { userId: 'uA', nickname: 'A' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '在吗' },
        ],
      }),
      inserted: true,
    });
    await clock.advanceBy(150);
    const m2 = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uA-2',
        sender: { userId: 'uA', nickname: 'A' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '看下' },
        ],
      }),
      inserted: true,
    });
    expect(m1.action).toBe('debounce');
    expect(m2.action).toBe('debounce');
    expect(m2.reason).toBe('debounce_merged_mention');
    expect(m2.flushAtMs).toBe(1_500);

    await clock.advanceBy(350);
    expect(gate.flushWindow('g-1').action).toBe('respond_now');

    // User A 2nd turn -> allowed (2/2 user quota)
    await clock.advanceBy(1_000);
    await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uA-3',
        sender: { userId: 'uA', nickname: 'A' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '再来一次' },
        ],
      }),
      inserted: true,
    });
    await clock.advanceBy(500);
    expect(gate.flushWindow('g-1').action).toBe('respond_now');

    // User A 3rd turn within 60s -> blocked by perUser quota
    await clock.advanceBy(1_000);
    const uABlocked = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uA-4',
        sender: { userId: 'uA', nickname: 'A' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '第三次' },
        ],
      }),
      inserted: true,
    });
    expect(uABlocked.action).toBe('skip');
    expect(uABlocked.reason).toBe('mention_quota_exceeded');
    expect(uABlocked.quotaScope).toBe('user');

    // User B in same group g-1 uses the 3rd group quota (3/3 group quota)
    await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uB-1',
        sender: { userId: 'uB', nickname: 'B' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: 'B 来问' },
        ],
      }),
      inserted: true,
    });
    await clock.advanceBy(500);
    expect(gate.flushWindow('g-1').action).toBe('respond_now');

    // User C in same group g-1 -> blocked by perGroup quota
    const uCBlocked = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uC-1',
        sender: { userId: 'uC', nickname: 'C' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: 'C 也问' },
        ],
      }),
      inserted: true,
    });
    expect(uCBlocked.action).toBe('skip');
    expect(uCBlocked.reason).toBe('mention_quota_exceeded');
    expect(uCBlocked.quotaScope).toBe('group');

    // User C in g-2 consumes the 4th global quota (4/4 global quota)
    await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uC-g2',
        groupId: 'g-2',
        sender: { userId: 'uC', nickname: 'C' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '二群问' },
        ],
      }),
      inserted: true,
    });
    await clock.advanceBy(500);
    expect(gate.flushWindow('g-2').action).toBe('respond_now');

    // User D in g-3 -> blocked by global quota
    const uDBlocked = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uD-g3',
        groupId: 'g-3',
        sender: { userId: 'uD', nickname: 'D' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '三群问' },
        ],
      }),
      inserted: true,
    });
    expect(uDBlocked.action).toBe('skip');
    expect(uDBlocked.reason).toBe('mention_quota_exceeded');
    expect(uDBlocked.quotaScope).toBe('global');

    // Advancing clock past 60s window expires old entries cleanly
    await clock.advanceBy(61_000);
    const uAAfterWindow = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'uA-after',
        sender: { userId: 'uA', nickname: 'A' },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '一分钟后' },
        ],
      }),
      inserted: true,
    });
    expect(uAAfterWindow.action).toBe('debounce');
  });

  it('enforces cooldown probability decay, per-minute group rate limit, and budget-exhausted mention-only fallback', async () => {
    const clock = new ManualClock(100_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        activity: 'normal',
        cooldownMs: 30_000,
        cooldownProbabilityFactor: 0.2,
        maxBotMessagesPerMinute: 2,
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 0.015, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 0.2, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 0.14, debounceMs: 0, maxCoalesceMs: 0 },
        },
        mentionDebounceMs: 0,
      }),
      clock,
      random: () => 0.1, // passes base 0.2, fails cooled-down 0.2*0.2=0.04
    });

    // Before bot speaks, 0.1 < 0.2 -> responds
    const beforeReply = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'p1', segments: [{ type: 'text', text: '聊点啥' }] }),
      inserted: true,
    });
    expect(beforeReply.action).toBe('respond_now');

    // Bot sends message #1 at t=100_000 -> cooldown starts
    gate.recordBotMessageSent('g-1', clock.now(), 'onebot11');
    await clock.advanceBy(5_000);

    // During cooldown: effective prob = 0.2 * 0.2 = 0.04 <= 0.1 -> skip
    const duringCooldown = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'p2', segments: [{ type: 'text', text: '继续聊' }] }),
      inserted: true,
    });
    expect(duringCooldown.action).toBe('skip');
    expect(duringCooldown.reason).toBe('probability_miss');
    expect(duringCooldown.probability).toBeCloseTo(0.04);

    // After cooldown expires (35s later) -> responds again
    await clock.advanceBy(30_000);
    const afterCooldown = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'p3', segments: [{ type: 'text', text: '冷静完了' }] }),
      inserted: true,
    });
    expect(afterCooldown.action).toBe('respond_now');

    // Budget exhausted: skips non-mentions, still responds to direct mentions
    const nonMentionBudgetOff = await gate.evaluateMessage({
      message: makeMessage({ messageId: 'b1', segments: [{ type: 'text', text: '普通消息' }] }),
      inserted: true,
      budgetExhausted: true,
    });
    expect(nonMentionBudgetOff.action).toBe('skip');
    expect(nonMentionBudgetOff.reason).toBe('budget_exhausted');

    const mentionBudgetOff = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'b2',
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '点名问你' },
        ],
      }),
      inserted: true,
      budgetExhausted: true,
    });
    expect(mentionBudgetOff.action).toBe('respond_now');

    // Bot sends message #2 -> hits maxBotMessagesPerMinute = 2 within 60s window
    gate.recordBotMessageSent('g-1', clock.now(), 'onebot11');
    const rateLimited = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'r1',
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '再问一句' },
        ],
      }),
      inserted: true,
    });
    expect(rateLimited.action).toBe('skip');
    expect(rateLimited.reason).toBe('group_rate_limit');

    // Advance past first message's 60s window -> rate limit recovers
    await clock.advanceBy(30_000);
    const recovered = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'r2',
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '恢复了吗' },
        ],
      }),
      inserted: true,
    });
    expect(recovered.action).toBe('respond_now');
  });

  it('filters self, backfill, duplicates, blacklist, known bots, group allowlist, unsendable groups, and short-term repetition', async () => {
    const clock = new ManualClock(1_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        blacklistUserIds: ['u-bad'],
        knownBotIds: ['other-bot'],
        repeatWindowMs: 60_000,
        repeatThreshold: 3,
        mentionDebounceMs: 0,
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 0.015, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 0.14, debounceMs: 0, maxCoalesceMs: 0 },
        },
      }),
      clock,
      random: () => 0,
    });

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({ messageId: 's1', isSelf: true }),
          inserted: true,
        })
      ).reason,
    ).toBe('self_message');

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({ messageId: 's2', isHistoryBackfill: true }),
          inserted: true,
        })
      ).reason,
    ).toBe('history_backfill');

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({ messageId: 's3' }),
          inserted: false,
        })
      ).reason,
    ).toBe('duplicate_message');

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({ messageId: 's3-missing-inserted' }),
        })
      ).reason,
    ).toBe('not_admitted');

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({
            messageId: 's4',
            sender: { userId: 'u-bad', nickname: '坏人' },
            segments: [{ type: 'at', userId: 'bot-1' }],
          }),
          inserted: true,
        })
      ).reason,
    ).toBe('blacklisted_user');

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({
            messageId: 's5',
            sender: { userId: 'other-bot', nickname: '友军' },
            segments: [{ type: 'text', text: '非点名机器人消息' }],
          }),
          inserted: true,
        })
      ).reason,
    ).toBe('known_bot');

    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({ messageId: 's6', groupId: 'g-not-allowed' }),
          inserted: true,
        })
      ).reason,
    ).toBe('group_not_allowed');

    // Open a pending window then mute group -> clears pending window
    const mutedGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior(),
      clock,
    });
    await mutedGate.evaluateMessage({
      message: makeMessage({ messageId: 'w1' }),
      inserted: true,
    });
    expect(mutedGate.getPendingWindow('g-1')).not.toBeNull();
    const mutedDecision = await mutedGate.evaluateMessage({
      message: makeMessage({ messageId: 'w2' }),
      inserted: true,
      groupSendable: false,
    });
    expect(mutedDecision.reason).toBe('group_not_sendable');
    expect(mutedGate.getPendingWindow('g-1')).toBeNull();

    // Repetition suppression: 3rd identical message within repeatWindowMs is suppressed
    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({ messageId: 'rep-1', segments: [{ type: 'text', text: '+1' }] }),
          inserted: true,
        })
      ).action,
    ).toBe('respond_now');
    expect(
      (
        await gate.evaluateMessage({
          message: makeMessage({
            messageId: 'rep-2',
            sender: { userId: 'u-2', nickname: 'B' },
            segments: [{ type: 'text', text: '+1' }],
          }),
          inserted: true,
        })
      ).action,
    ).toBe('respond_now');
    const rep3 = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'rep-3',
        sender: { userId: 'u-3', nickname: 'C' },
        segments: [{ type: 'text', text: '  +1  ' }],
      }),
      inserted: true,
    });
    expect(rep3.action).toBe('skip');
    expect(rep3.reason).toBe('repetition_suppressed');

    // Distinct unnamed images must NOT falsely trigger repetition suppression
    for (let i = 1; i <= 3; i += 1) {
      const imgDecision = await gate.evaluateMessage({
        message: makeMessage({
          messageId: `img-${i}`,
          segments: [{ type: 'image' }],
        }),
        inserted: true,
      });
      expect(imgDecision.action).toBe('respond_now');
    }
  });

  it('tracks group activity rate, bot reply timestamps, and cooldown accurately via GroupActivityTracker and MentionQuotaTracker', async () => {
    const clock = new ManualClock(0);
    const tracker = new GroupActivityTracker({ clock });

    tracker.recordInboundMessage('g-1', 10_000);
    tracker.recordInboundMessage('g-1', 20_000);
    tracker.recordInboundMessage('g-1', 40_000);
    await clock.advanceBy(60_000);
    expect(tracker.getGroupActivityRate('g-1', 60_000)).toBe(3);

    await clock.advanceBy(10_000);
    expect(tracker.getRecentMessageCount('g-1', 60_000)).toBe(2);

    tracker.recordBotReply('g-1', 65_000);
    expect(tracker.getLastBotReplyAt('g-1')).toBe(65_000);
    expect(tracker.getMsSinceLastBotReply('g-1')).toBe(5_000);

    const prob = computeNonMentionProbability({
      tier: createDefaultBehaviorConfig().tiers.normal,
      hasWeakSignal: true,
      weakAliasBoost: 0.15,
      recentMessagesPerMinute: 2,
      msSinceLastBotReply: 5_000,
      cooldownMs: 30_000,
      cooldownProbabilityFactor: 0.5,
    });
    expect(prob.inCooldown).toBe(true);
    expect(prob.probability).toBeCloseTo((0.14 + 0.15) * 0.5);

    const quota = new MentionQuotaTracker(
      { windowMs: 10_000, perUser: 1, perGroup: 2, global: 3 },
      clock,
    );
    expect(quota.tryConsume({ groupId: 'g-1', userId: 'u-1' }).consumed).toBe(true);
    const denied = quota.tryConsume({ groupId: 'g-1', userId: 'u-1' });
    expect(denied.consumed).toBe(false);
    expect(denied.exceededScope).toBe('user');
  });

  it('b41.28 regressions: requires explicit inserted=true, keeps valid co-window mentioner on flush, avoids false repeat on distinct replies/@s, retains long signature windows, and counts superseded calibration drops', async () => {
    // 1) Omitting inserted (even with mentionDebounceMs=0) skips without consuming quota
    {
      const clock = new ManualClock(0);
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({ mentionDebounceMs: 0 }),
        clock,
      });
      const omitted = gate.evaluateMessageSync({
        message: makeMessage({
          messageId: 'same',
          platform: 'sim',
          segments: [{ type: 'at', userId: 'bot' }],
        }),
      });
      const omitted2 = gate.evaluateMessageSync({
        message: makeMessage({
          messageId: 'same',
          platform: 'sim',
          segments: [{ type: 'at', userId: 'bot' }],
        }),
      });
      expect(omitted.action).toBe('skip');
      expect(omitted.reason).toBe('not_admitted');
      expect(omitted2.action).toBe('skip');
      expect(
        gate.getMentionQuotaTracker().checkQuota({ platform: 'sim', groupId: 'g-1', userId: 'u-1' })
          .remaining.user,
      ).toBe(createDefaultBehaviorConfig().mentionQuota.perUser);
    }

    // 2) When B exhausts quota in another group, flushing g1 falls back to A in the same window instead of dropping both
    {
      const clock = new ManualClock(0);
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g1', 'g2'],
        behavior: makeBehavior({
          mentionDebounceMs: 800,
          mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 8, global: 20 },
        }),
        clock,
      });

      gate.evaluateMessageSync({
        message: makeMessage({
          messageId: 'B2',
          platform: 'sim',
          groupId: 'g2',
          sender: { userId: 'B', nickname: 'B' },
          segments: [
            { type: 'at', userId: 'bot' },
            { type: 'text', text: 'B2' },
          ],
        }),
        inserted: true,
      });
      await clock.advanceBy(100);
      gate.evaluateMessageSync({
        message: makeMessage({
          messageId: 'A1',
          platform: 'sim',
          groupId: 'g1',
          sender: { userId: 'A', nickname: 'A' },
          segments: [
            { type: 'at', userId: 'bot' },
            { type: 'text', text: 'A1' },
          ],
        }),
        inserted: true,
      });
      gate.evaluateMessageSync({
        message: makeMessage({
          messageId: 'B1',
          platform: 'sim',
          groupId: 'g1',
          sender: { userId: 'B', nickname: 'B' },
          segments: [
            { type: 'at', userId: 'bot' },
            { type: 'text', text: 'B1' },
          ],
        }),
        inserted: true,
      });

      await clock.advanceBy(700);
      expect(gate.flushWindow('g2', { platform: 'sim' }).action).toBe('respond_now');

      await clock.advanceBy(100);
      const flushedG1 = gate.flushWindow('g1', { platform: 'sim' });
      expect(flushedG1.action).toBe('respond_now');
      expect(flushedG1.triggerMessage?.messageId).toBe('A1');

      // Now if BOTH C and D join g1's window while holding quota, then both deplete quota elsewhere
      // before g1 flushes -> flushing g1 checks both and skips only when ALL lack quota
      const gateAllExhausted = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g1'],
        behavior: makeBehavior({
          mentionDebounceMs: 800,
          mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 8, global: 20 },
        }),
        clock,
      });
      gateAllExhausted.evaluateMessageSync({
        message: makeMessage({
          messageId: 'C1',
          platform: 'sim',
          groupId: 'g1',
          sender: { userId: 'C', nickname: 'C' },
          segments: [{ type: 'at', userId: 'bot' }],
        }),
        inserted: true,
      });
      gateAllExhausted.evaluateMessageSync({
        message: makeMessage({
          messageId: 'D1',
          platform: 'sim',
          groupId: 'g1',
          sender: { userId: 'D', nickname: 'D' },
          segments: [{ type: 'at', userId: 'bot' }],
        }),
        inserted: true,
      });
      gateAllExhausted
        .getMentionQuotaTracker()
        .tryConsume({ platform: 'sim', groupId: 'other', userId: 'C' }, clock.now());
      gateAllExhausted
        .getMentionQuotaTracker()
        .tryConsume({ platform: 'sim', groupId: 'other', userId: 'D' }, clock.now());
      await clock.advanceBy(800);
      const flushedNoneLeft = gateAllExhausted.flushWindow('g1', { platform: 'sim' });
      expect(flushedNoneLeft.action).toBe('skip');
      expect(flushedNoneLeft.reason).toBe('mention_quota_exceeded');
    }

    // 3) Distinct reply targets & distinct users' bare @bot do NOT falsely trigger repetition_suppressed
    {
      const clock = new ManualClock(0);
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g-1'],
        behavior: makeBehavior(),
        clock,
      });

      for (const user of ['A', 'B', 'C']) {
        const target = makeMessage({
          messageId: `bot-${user}`,
          platform: 'sim',
          sender: { userId: 'bot', nickname: APP_NAME },
          isSelf: true,
          segments: [{ type: 'text', text: `问题 ${user}` }],
        });
        const reply = makeMessage({
          messageId: `reply-${user}`,
          platform: 'sim',
          sender: { userId: user, nickname: user },
          segments: [
            { type: 'reply', messageId: target.messageId },
            { type: 'text', text: '好' },
          ],
        });
        const dec = gate.evaluateMessageSync({
          message: reply,
          replyTargetMessage: target,
          inserted: true,
        });
        expect(dec.reason).toBe('debounce_mention');
        await clock.advanceBy(800);
        gate.flushWindow('g-1', { platform: 'sim' });
      }

      for (const user of ['D', 'E', 'F']) {
        const dec = gate.evaluateMessageSync({
          message: makeMessage({
            messageId: `at-${user}`,
            platform: 'sim',
            sender: { userId: user, nickname: user },
            segments: [{ type: 'at', userId: 'bot' }],
          }),
          inserted: true,
        });
        expect(dec.reason).toBe('debounce_mention');
        await clock.advanceBy(800);
        gate.flushWindow('g-1', { platform: 'sim' });
      }
    }

    // 4) Long repeatWindowMs (> 5 minutes, e.g. 600s) retains signatures across the full configured window
    {
      const clock = new ManualClock(0);
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({
          repeatWindowMs: 600_000,
          repeatThreshold: 3,
          tiers: {
            quiet: {
              allowNonMention: true,
              baseProbability: 0.015,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
          },
        }),
        clock,
        random: () => 0,
      });

      expect(
        gate.evaluateMessageSync({
          message: makeMessage({
            messageId: 'sig-1',
            segments: [{ type: 'text', text: '相同文本' }],
          }),
          inserted: true,
        }).action,
      ).toBe('respond_now');

      await clock.advanceBy(1_000);
      expect(
        gate.evaluateMessageSync({
          message: makeMessage({
            messageId: 'sig-2',
            segments: [{ type: 'text', text: '相同文本' }],
          }),
          inserted: true,
        }).action,
      ).toBe('respond_now');

      // 360s later (> 300s default retention, still inside 600s repeatWindowMs) -> must suppress!
      await clock.advanceBy(359_000);
      const third = gate.evaluateMessageSync({
        message: makeMessage({
          messageId: 'sig-3',
          segments: [{ type: 'text', text: '相同文本' }],
        }),
        inserted: true,
      });
      expect(third.action).toBe('skip');
      expect(third.reason).toBe('repetition_suppressed');
    }

    // 5) Calibration script unconditionally counts superseded in-flight ambient responses as staleDrops
    {
      const metrics = await runCalibration(
        'normal',
        {
          name: 'overlap-stale-test',
          description: 'ambient response superseded by mention during 2.2s response window',
          durationHours: 1,
          entries: [
            { delayMs: 1000, userId: 'x', text: '有人吗' },
            {
              delayMs: 4600,
              userId: 'y',
              segments: [
                { type: 'at', userId: 'bot' },
                { type: 'text', text: '帮我看看' },
              ],
            },
          ],
        },
        'bot',
        { random: () => 0 },
      );
      expect(metrics.callsPerHour).toBe(2);
      expect(metrics.spokenReplies).toBe(1);
      expect(metrics.mentionReplies).toBe(1);
      expect(metrics.staleDrops).toBe(1);
    }
  });

  it('b41.31 regressions: respects abort signal before consuming quota, refreshes/removes pending windows, and tracks send slot reservations', async () => {
    // 1) Aborted signal during async detectAddressing prevents consuming MentionQuotaTracker
    {
      const clock = new ManualClock(1_000);
      const query = Promise.withResolvers<null>();
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({ mentionDebounceMs: 0 }),
        clock,
        store: {
          getMessage: async () => query.promise,
        },
      });
      const ctrl = new AbortController();
      const pendingEval = gate.evaluateMessage({
        message: makeMessage({
          messageId: 'm-abort',
          segments: [
            { type: 'reply', messageId: 'missing' },
            { type: 'at', userId: 'bot' },
            { type: 'text', text: 'hello' },
          ],
        }),
        inserted: true,
        signal: ctrl.signal,
      });
      ctrl.abort();
      query.resolve(null);
      const decision = await pendingEval;
      expect(decision.action).toBe('skip');
      expect(
        gate.getMentionQuotaTracker().checkQuota({ platform: 'sim', groupId: 'g-1', userId: 'u-1' })
          .remaining.global,
      ).toBe(createDefaultBehaviorConfig().mentionQuota.global);
    }

    // 2) refreshPendingMessage updates or downgrades debounce window on edit; removePendingMessage clears on recall
    {
      const clock = new ManualClock(1_000);
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({ mentionDebounceMs: 100 }),
        clock,
        random: () => 0.99,
      });
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'm-ed',
          segments: [
            { type: 'at', userId: 'bot' },
            { type: 'text', text: '问一下' },
          ],
        }),
        inserted: true,
      });
      expect(gate.getPendingWindow('g-1', 'onebot11')?.hasDirectMention).toBe(true);

      const refreshed = await gate.refreshPendingMessage(
        makeMessage({
          messageId: 'm-ed',
          revision: 2,
          segments: [{ type: 'text', text: '去掉点名' }],
        }),
      );
      expect(refreshed.affected).toBe(true);
      expect(refreshed.hasDirectMention).toBe(false);
      expect(gate.getPendingWindow('g-1', 'onebot11')?.hasDirectMention).toBe(false);

      const removed = gate.removePendingMessage('onebot11', 'g-1', 'm-ed');
      expect(removed.cleared).toBe(true);
      expect(gate.getPendingWindow('g-1', 'sim')).toBeNull();
    }

    // 3) tryReserveBotMessageSlot occupies maxBotMessagesPerMinute and release frees it
    {
      const clock = new ManualClock(1_000);
      const gate = new SpeakGate({
        selfUserId: 'bot',
        allowedGroups: ['g-1'],
        behavior: makeBehavior({ maxBotMessagesPerMinute: 1 }),
        clock,
      });
      expect(
        gate.tryReserveBotMessageSlot({
          platform: 'sim',
          groupId: 'g-1',
          reservationId: 'r-1',
          timestampMs: 1_000,
        }),
      ).toBe(true);
      expect(
        gate.tryReserveBotMessageSlot({
          platform: 'sim',
          groupId: 'g-1',
          reservationId: 'r-2',
          timestampMs: 1_000,
        }),
      ).toBe(false);
      gate.releaseBotMessageReservation({
        platform: 'sim',
        groupId: 'g-1',
        reservationId: 'r-1',
      });
      expect(
        gate.tryReserveBotMessageSlot({
          platform: 'sim',
          groupId: 'g-1',
          reservationId: 'r-2',
          timestampMs: 1_000,
        }),
      ).toBe(true);
    }
  });

  it('b41.32 regression: empty or omitted allowedGroups denies all groups by default', async () => {
    const clock = new ManualClock(1_000);
    const emptyGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: [],
      behavior: makeBehavior({ mentionDebounceMs: 0 }),
      clock,
    });
    const omittedGate = new SpeakGate({
      selfUserId: 'bot-1',
      behavior: makeBehavior({ mentionDebounceMs: 0 }),
      clock,
    });

    const msg = makeMessage({
      messageId: 'deny-1',
      groupId: 'any-group',
      segments: [
        { type: 'at', userId: 'bot-1' },
        { type: 'text', text: 'ping' },
      ],
    });

    expect((await emptyGate.evaluateMessage({ message: msg, inserted: true })).reason).toBe(
      'group_not_allowed',
    );
    expect((await omittedGate.evaluateMessage({ message: msg, inserted: true })).reason).toBe(
      'group_not_allowed',
    );
  });

  it('b41.58: skips sender.isBot=true messages for both spontaneous and direct-mention replies when allowReplyToBots=false', async () => {
    const clock = new ManualClock(1_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: {
        ...makeBehavior({
          mentionDebounceMs: 0,
          tiers: {
            quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          },
        }),
        allowReplyToBots: false,
      },
      clock,
      random: () => 0,
    });

    const botAmbient = makeMessage({
      messageId: 'bot-amb-1',
      sender: { userId: 'other-bot-1', nickname: 'FriendBot', isBot: true },
      segments: [{ type: 'text', text: '大家好' }],
    });
    const botMention = makeMessage({
      messageId: 'bot-mention-1',
      sender: { userId: 'other-bot-1', nickname: 'FriendBot', isBot: true },
      segments: [
        { type: 'at', userId: 'bot-1' },
        { type: 'text', text: '出来聊聊' },
      ],
    });

    const resAmb = await gate.evaluateMessage({ message: botAmbient, inserted: true });
    expect(resAmb.action).toBe('skip');
    expect(resAmb.reason).toBe('known_bot');

    const resMention = await gate.evaluateMessage({ message: botMention, inserted: true });
    expect(resMention.action).toBe('skip');
    expect(resMention.reason).toBe('known_bot');
  });

  it('b41.65 (b): allowReplyToBots defaults to true, skips spontaneous bot messages, and allows 30 bot mentions/min by default (old tighter caps off)', async () => {
    const clock = new ManualClock(1_000);
    const defaults = createDefaultBehaviorConfig();
    expect(defaults.allowReplyToBots).toBe(true);
    expect(defaults.botReplyMaxPerMinute).toBeNull();
    expect(defaults.botReplyMaxPerHour).toBeNull();
    expect(defaults.botReplyGlobalMaxPerMinute).toBeNull();
    expect(defaults.botReplyGlobalMaxPerHour).toBeNull();
    expect(defaults.speakerReplyLoopBreaker).toEqual({
      enabled: false,
      windowMs: 180_000,
      maxReplies: 3,
      exemptHumanMentions: true,
    });
    expect(defaults.mentionQuota).toEqual({
      windowMs: 60_000,
      perUser: 60,
      perGroup: 1800,
      global: 24_000,
    });
    expect(defaults.botMentionQuota).toEqual({
      windowMs: 60_000,
      perUser: 30,
      perGroup: 900,
      global: 12_000,
    });

    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        mentionDebounceMs: 0,
        maxBotMessagesPerMinute: 100,
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        },
      }),
      clock,
      random: () => 0,
    });

    const botAmbient = makeMessage({
      messageId: 'bot-amb-default',
      sender: { userId: 'other-bot-1', nickname: 'FriendBot', isBot: true },
      segments: [{ type: 'text', text: '路过发一句' }],
    });
    expect(await gate.evaluateMessage({ message: botAmbient, inserted: true })).toMatchObject({
      action: 'skip',
      reason: 'known_bot',
    });

    // All 30 bot @mentions within 1 minute succeed by default (no 1/min, 6/hr, or loop breaker blocking it)
    const mkUniqueBotMention = (id: string) =>
      makeMessage({
        messageId: id,
        sender: { userId: 'other-bot-1', nickname: 'FriendBot', isBot: true },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: `在吗 ${id}` },
        ],
      });

    for (let i = 1; i <= 30; i += 1) {
      expect(
        await gate.evaluateMessage({ message: mkUniqueBotMention(`bm-def-${i}`), inserted: true }),
      ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });
    }

    // 31st within the same minute hits botMentionQuota.perUser=30
    expect(
      await gate.evaluateMessage({ message: mkUniqueBotMention('bm-def-31'), inserted: true }),
    ).toMatchObject({ action: 'skip', reason: 'mention_quota_exceeded', quotaScope: 'user' });

    // Human sender in the same minute still has full 60/min quota (separate from botMentionQuota)
    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'human-after-bot-30',
          sender: { userId: 'human-1', nickname: 'Human' },
          segments: [
            { type: 'at', userId: 'bot-1' },
            { type: 'text', text: '在吗' },
          ],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });
  });

  it('b41.58 / b41.65: enforces optional botReplyMaxPerMinute and botReplyMaxPerHour when explicitly configured', async () => {
    const clock = new ManualClock(1_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: {
        ...makeBehavior({
          mentionDebounceMs: 0,
          maxBotMessagesPerMinute: 20,
          mentionQuota: { windowMs: 60_000, perUser: 20, perGroup: 20, global: 20 },
          tiers: {
            quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          },
        }),
        allowReplyToBots: true,
        botReplyMaxPerMinute: 1,
        botReplyMaxPerHour: 2,
      },
      clock,
      random: () => 0,
    });

    const mkBotMention = (id: string) =>
      makeMessage({
        messageId: id,
        sender: { userId: 'other-bot-1', nickname: 'FriendBot', isBot: true },
        segments: [
          { type: 'at', userId: 'bot-1' },
          { type: 'text', text: '在吗' },
        ],
      });

    expect(
      await gate.evaluateMessage({ message: mkBotMention('bm-1'), inserted: true }),
    ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });

    await clock.advanceBy(10_000);
    expect(
      await gate.evaluateMessage({ message: mkBotMention('bm-2'), inserted: true }),
    ).toMatchObject({ action: 'skip', reason: 'bot_reply_rate_limit' });

    await clock.advanceBy(55_000);
    expect(
      await gate.evaluateMessage({ message: mkBotMention('bm-3'), inserted: true }),
    ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });

    await clock.advanceBy(65_000);
    expect(
      await gate.evaluateMessage({ message: mkBotMention('bm-4'), inserted: true }),
    ).toMatchObject({ action: 'skip', reason: 'bot_reply_rate_limit' });

    await clock.advanceBy(3_600_000);
    expect(
      await gate.evaluateMessage({ message: mkBotMention('bm-5'), inserted: true }),
    ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });
  });

  it('b41.61 item 5 / b41.65: enforces optional global bot-reply ceilings across multiple groups when configured', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1', 'g-2', 'g-3', 'g-4'],
      behavior: {
        ...makeBehavior({
          mentionDebounceMs: 0,
          maxBotMessagesPerMinute: 20,
          mentionQuota: { windowMs: 60_000, perUser: 20, perGroup: 20, global: 50 },
        }),
        allowReplyToBots: true,
        botReplyMaxPerMinute: 1,
        botReplyMaxPerHour: 6,
        botReplyGlobalMaxPerMinute: 3,
        botReplyGlobalMaxPerHour: 18,
      },
      clock,
      random: () => 0,
    });

    for (const gid of ['g-1', 'g-2', 'g-3']) {
      expect(
        await gate.evaluateMessage({
          message: makeMessage({
            messageId: `gm-${gid}`,
            groupId: gid,
            sender: { userId: `bot-${gid}`, nickname: 'B', isBot: true },
            segments: [
              { type: 'at', userId: 'bot-1' },
              { type: 'text', text: 'hi' },
            ],
          }),
          inserted: true,
        }),
      ).toMatchObject({ action: 'respond_now' });
    }

    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'gm-g-4',
          groupId: 'g-4',
          sender: { userId: 'bot-g-4', nickname: 'B4', isBot: true },
          segments: [
            { type: 'at', userId: 'bot-1' },
            { type: 'text', text: 'hi' },
          ],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'skip', reason: 'bot_reply_rate_limit' });

    await clock.advanceBy(61_000);
    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'gm-g4-ok',
          groupId: 'g-4',
          sender: { userId: 'bot-g-4', nickname: 'B4', isBot: true },
          segments: [
            { type: 'at', userId: 'bot-1' },
            { type: 'text', text: 'hi' },
          ],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'respond_now' });
  });

  it('b41.65 (a): when speakerReplyLoopBreaker is enabled, exempts human @/quote mentions while keeping loop-breaker active for spontaneous replies', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        mentionDebounceMs: 0,
        maxBotMessagesPerMinute: 20,
        speakerReplyLoopBreaker: {
          enabled: true,
          windowMs: 180_000,
          maxReplies: 3,
          exemptHumanMentions: true,
        },
        mentionQuota: { windowMs: 60_000, perUser: 5, perGroup: 20, global: 50 },
        tiers: {
          quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        },
      }),
      clock,
      random: () => 0,
    });

    gate.recordSpeakerReply('onebot11', 'g-1', 'u-human', clock.now());
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-human', clock.now() + 1_000);
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-human', clock.now() + 2_000);
    await clock.advanceBy(5_000);

    // 1) Spontaneous message from u-human is STILL blocked when speakerReplyLoopBreaker is enabled
    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'spont-4',
          sender: { userId: 'u-human', nickname: '人类群友' },
          segments: [{ type: 'text', text: '随便聊聊' }],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'skip', reason: 'speaker_reply_loop_limit' });

    // 2) Direct @mention from u-human (4th+ within 3 min) MUST NOT be blocked
    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'mention-4',
          sender: { userId: 'u-human', nickname: '人类群友' },
          segments: [
            { type: 'at', userId: 'bot-1' },
            { type: 'text', text: '第4次@你' },
          ],
        }),
        inserted: true,
      }),
    ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });

    // 3) Quote of bot's own message from u-human MUST NOT be blocked
    const botSelfMsg = makeMessage({
      messageId: 'bot-prev-1',
      sender: { userId: 'bot-1', nickname: 'Bot' },
      isSelf: true,
      segments: [{ type: 'text', text: '之前的回复' }],
    });
    expect(
      await gate.evaluateMessage({
        message: makeMessage({
          messageId: 'quote-5',
          sender: { userId: 'u-human', nickname: '人类群友' },
          replyToMessageId: 'bot-prev-1',
          segments: [
            { type: 'reply', messageId: 'bot-prev-1' },
            { type: 'text', text: '追问一下' },
          ],
        }),
        replyTargetMessage: botSelfMsg,
        inserted: true,
      }),
    ).toMatchObject({ action: 'respond_now', reason: 'direct_mention' });

    // 4) Pending debounce window with human direct mention is also exempt on flushWindow
    const debouncedGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        mentionDebounceMs: 500,
        maxBotMessagesPerMinute: 20,
        speakerReplyLoopBreaker: {
          enabled: true,
          windowMs: 180_000,
          maxReplies: 3,
          exemptHumanMentions: true,
        },
        mentionQuota: { windowMs: 60_000, perUser: 5, perGroup: 20, global: 50 },
      }),
      clock,
      random: () => 0,
    });
    debouncedGate.recordSpeakerReply('onebot11', 'g-1', 'u-human', clock.now());
    debouncedGate.recordSpeakerReply('onebot11', 'g-1', 'u-human', clock.now() + 10);
    debouncedGate.recordSpeakerReply('onebot11', 'g-1', 'u-human', clock.now() + 20);
    await clock.advanceBy(100);
    expect(
      (
        await debouncedGate.evaluateMessage({
          message: makeMessage({
            messageId: 'deb-human-4',
            sender: { userId: 'u-human', nickname: '人类群友' },
            segments: [
              { type: 'at', userId: 'bot-1' },
              { type: 'text', text: '防抖窗口@' },
            ],
          }),
          inserted: true,
        })
      ).action,
    ).toBe('debounce');
    await clock.advanceBy(500);
    expect(debouncedGate.flushWindow('g-1', { platform: 'onebot11' })).toMatchObject({
      action: 'respond_now',
      reason: 'direct_mention',
    });
  });

  it('b41.65 (c): handles clock rollback / out-of-order timestamps conservatively and prunes expired map keys', () => {
    const clock = new ManualClock(1_000_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: makeBehavior({
        mentionDebounceMs: 0,
        maxBotMessagesPerMinute: 20,
        botReplyMaxPerMinute: 1,
        botReplyMaxPerHour: 6,
        speakerReplyLoopBreaker: {
          enabled: true,
          windowMs: 180_000,
          maxReplies: 3,
          exemptHumanMentions: true,
        },
      }),
      clock,
      random: () => 0,
    });

    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-1', 200_000);
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-1', 210_000);
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-1', 220_000);
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-1', 1_000);
    expect(gate.checkSpeakerReplyLoopBreaker('onebot11', 'g-1', 'u-rb-1', 250_000)).toBe(false);

    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-2', 200_000);
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-2', 1_000);
    gate.recordSpeakerReply('onebot11', 'g-1', 'u-rb-2', 1_100);
    expect(gate.checkSpeakerReplyLoopBreaker('onebot11', 'g-1', 'u-rb-2', 250_000)).toBe(true);

    gate.recordBotReplyToBot('onebot11', 'g-1', 200_000);
    gate.recordBotReplyToBot('onebot11', 'g-1', 1_000);
    expect(gate.checkBotReplyRateLimit('onebot11', 'g-1', 250_000)).toBe(false);

    for (let i = 0; i < 50; i += 1) {
      gate.recordSpeakerReply('onebot11', 'g-1', `ephemeral-${i}`, 1_000);
    }
    expect(gate.checkSpeakerReplyLoopBreaker('onebot11', 'g-1', 'ephemeral-0', 500_000)).toBe(true);
    const speakerMap = (gate as unknown as { speakerReplyTimestampsByKey: Map<string, number[]> })
      .speakerReplyTimestampsByKey;
    expect(speakerMap.has('onebot11\0g-1\0ephemeral-0')).toBe(false);
  });

  it.each([
    {
      label: 'botMentionQuota.perUser=1 blocks 2nd @ from same bot',
      override: { botMentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 10, global: 10 } },
      run: async (gate: SpeakGate) => {
        const mk = (id: string) =>
          makeMessage({
            messageId: id,
            sender: { userId: 'b-same', nickname: 'B', isBot: true },
            segments: [{ type: 'at', userId: 'bot-1' }],
          });
        expect((await gate.evaluateMessage({ message: mk('bq1'), inserted: true })).action).toBe(
          'respond_now',
        );
        expect((await gate.evaluateMessage({ message: mk('bq2'), inserted: true })).reason).toBe(
          'mention_quota_exceeded',
        );
      },
    },
    {
      label: 'botMentionQuota.global=1 blocks 2nd group bot',
      override: { botMentionQuota: { windowMs: 60_000, perUser: 10, perGroup: 10, global: 1 } },
      run: async (gate: SpeakGate) => {
        const mk = (gid: string) =>
          makeMessage({
            messageId: `bg-${gid}`,
            groupId: gid,
            sender: { userId: `b-${gid}`, nickname: 'B', isBot: true },
            segments: [{ type: 'at', userId: 'bot-1' }],
          });
        expect((await gate.evaluateMessage({ message: mk('g-1'), inserted: true })).action).toBe(
          'respond_now',
        );
        expect((await gate.evaluateMessage({ message: mk('g-2'), inserted: true })).reason).toBe(
          'mention_quota_exceeded',
        );
      },
    },
    {
      label: 'botReplyGlobalMaxPerMinute=1 blocks 2nd group when set',
      override: { botReplyGlobalMaxPerMinute: 1 },
      run: async (gate: SpeakGate) => {
        const mk = (gid: string) =>
          makeMessage({
            messageId: `g-${gid}`,
            groupId: gid,
            sender: { userId: `b-${gid}`, nickname: 'B', isBot: true },
            segments: [{ type: 'at', userId: 'bot-1' }],
          });
        expect((await gate.evaluateMessage({ message: mk('g-1'), inserted: true })).action).toBe(
          'respond_now',
        );
        expect((await gate.evaluateMessage({ message: mk('g-2'), inserted: true })).reason).toBe(
          'bot_reply_rate_limit',
        );
      },
    },
    {
      label: 'botReplyGlobalMaxPerHour=2 blocks 3rd group across minutes when set',
      override: { botReplyGlobalMaxPerMinute: 10, botReplyGlobalMaxPerHour: 2 },
      run: async (gate: SpeakGate, clock: ManualClock) => {
        const mk = (gid: string) =>
          makeMessage({
            messageId: `gh-${gid}`,
            groupId: gid,
            sender: { userId: `b-${gid}`, nickname: 'B', isBot: true },
            segments: [{ type: 'at', userId: 'bot-1' }],
          });
        expect((await gate.evaluateMessage({ message: mk('g-1'), inserted: true })).action).toBe(
          'respond_now',
        );
        await clock.advanceBy(65_000);
        expect((await gate.evaluateMessage({ message: mk('g-2'), inserted: true })).action).toBe(
          'respond_now',
        );
        await clock.advanceBy(65_000);
        expect((await gate.evaluateMessage({ message: mk('g-3'), inserted: true })).reason).toBe(
          'bot_reply_rate_limit',
        );
      },
    },
    {
      label: 'speakerReplyLoopBreaker.exemptHumanMentions=false applies loop breaker to human @',
      override: {
        speakerReplyLoopBreaker: {
          enabled: true,
          windowMs: 180_000,
          maxReplies: 2,
          exemptHumanMentions: false,
        },
      },
      run: async (gate: SpeakGate, clock: ManualClock) => {
        gate.recordSpeakerReply('onebot11', 'g-1', 'u-h', clock.now());
        gate.recordSpeakerReply('onebot11', 'g-1', 'u-h', clock.now() + 100);
        const res = await gate.evaluateMessage({
          message: makeMessage({
            messageId: 'm-non-exempt',
            sender: { userId: 'u-h', nickname: 'Human' },
            segments: [{ type: 'at', userId: 'bot-1' }],
          }),
          inserted: true,
        });
        expect(res.reason).toBe('speaker_reply_loop_limit');
      },
    },
    {
      label: 'speakerReplyLoopBreaker.enabled=false disables loop breaker on spontaneous replies',
      override: {
        speakerReplyLoopBreaker: {
          enabled: false,
          windowMs: 180_000,
          maxReplies: 1,
          exemptHumanMentions: true,
        },
      },
      run: async (gate: SpeakGate, clock: ManualClock) => {
        gate.recordSpeakerReply('onebot11', 'g-1', 'u-sp', clock.now());
        gate.recordSpeakerReply('onebot11', 'g-1', 'u-sp', clock.now() + 100);
        const res = await gate.evaluateMessage({
          message: makeMessage({
            messageId: 'm-spont-disabled',
            sender: { userId: 'u-sp', nickname: 'Human' },
            segments: [{ type: 'text', text: 'hi' }],
          }),
          inserted: true,
        });
        expect(res.action).toBe('respond_now');
      },
    },
    {
      label: 'mentionQuota limits human mentions when adjusted',
      override: { mentionQuota: { windowMs: 60_000, perUser: 1, perGroup: 10, global: 10 } },
      run: async (gate: SpeakGate) => {
        const mk = (id: string) =>
          makeMessage({
            messageId: id,
            sender: { userId: 'u-q', nickname: 'Human' },
            segments: [{ type: 'at', userId: 'bot-1' }],
          });
        expect((await gate.evaluateMessage({ message: mk('q1'), inserted: true })).action).toBe(
          'respond_now',
        );
        expect((await gate.evaluateMessage({ message: mk('q2'), inserted: true })).reason).toBe(
          'mention_quota_exceeded',
        );
      },
    },
  ])('b41.65 addendum: adjusting $label changes gate behavior', async ({ override, run }) => {
    const clock = new ManualClock(1_765_000_000_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1', 'g-2', 'g-3'],
      behavior: {
        ...makeBehavior({
          mentionDebounceMs: 0,
          maxBotMessagesPerMinute: 20,
          mentionQuota: { windowMs: 60_000, perUser: 20, perGroup: 20, global: 50 },
          tiers: {
            quiet: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
            lively: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
          },
        }),
        ...override,
      },
      clock,
      random: () => 0,
    });
    await run(gate, clock);
  });

  it('b41.66 item 5: speakerReplyLoopBreaker is OFF by default on SpeakGate (does not limit repeated replies when using defaults)', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const defaults = createDefaultBehaviorConfig();
    expect(defaults.speakerReplyLoopBreaker.enabled).toBe(false);

    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: {
        ...defaults,
        cooldownMs: 0,
        maxBotMessagesPerMinute: 20,
        tiers: {
          ...defaults.tiers,
          normal: { allowNonMention: true, baseProbability: 1, debounceMs: 0, maxCoalesceMs: 0 },
        },
      },
      clock,
      random: () => 0,
    });

    for (let i = 1; i <= 5; i += 1) {
      gate.recordSpeakerReply('sim', 'g-1', 'u-1', clock.now() + i);
    }
    expect(gate.checkSpeakerReplyLoopBreaker('sim', 'g-1', 'u-1', clock.now() + 10)).toBe(true);
    const res = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'default-off-1',
        sender: { userId: 'u-1', nickname: 'Human' },
        segments: [{ type: 'text', text: '聊几句' }],
        timestamp: clock.now() + 10,
      }),
      inserted: true,
    });
    expect(res.action).toBe('respond_now');
  });

  it('b41.103: dynamic aliases boost probability case-insensitively while preserving bot anti-loop constraints', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    let currentExtraAliases: string[] = ['XiaoYuan'];

    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      extraAliases: () => currentExtraAliases,
      behavior: {
        ...makeBehavior({
          aliases: ['kiri'],
          weakAliasBoost: 0.4,
          knownBotIds: ['other-bot'],
          cooldownMs: 0,
          tiers: {
            quiet: {
              allowNonMention: true,
              baseProbability: 0.015,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            normal: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
            lively: {
              allowNonMention: true,
              baseProbability: 0.28,
              debounceMs: 0,
              maxCoalesceMs: 0,
            },
          },
        }),
      },
      clock,
      // Roll = 0.50: passes (0.14 + 0.40 = 0.54), fails base (0.14)
      random: () => 0.5,
    });

    // Dynamic persona alias hit case-insensitively raises probability to 0.54 -> passes 0.50
    const hitRes = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'dyn-1',
        sender: { userId: 'u-human', nickname: 'Alice' },
        segments: [{ type: 'text', text: 'XIAOYUAN 在看啥呢' }],
        timestamp: clock.now(),
      }),
      inserted: true,
    });
    expect(hitRes.action).toBe('respond_now');

    // Runtime alias update (e.g. READY displayName) works immediately without rebuilding gate
    currentExtraAliases = ['XiaoYuan', '云仔'];
    const dynamicHitRes = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'dyn-2',
        sender: { userId: 'u-human', nickname: 'Alice' },
        segments: [{ type: 'text', text: '云仔，帮忙看下' }],
        timestamp: clock.now() + 1,
      }),
      inserted: true,
    });
    expect(dynamicHitRes.action).toBe('respond_now');

    // Anti-loop protection: knownBot or isBot saying the alias without @/reply MUST remain ignored
    const botAliasRes = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'dyn-bot',
        sender: { userId: 'other-bot', nickname: '游戏助手', isBot: true },
        segments: [{ type: 'text', text: 'XiaoYuan 快来看看' }],
        timestamp: clock.now() + 2,
      }),
      inserted: true,
    });
    expect(botAliasRes.action).toBe('skip');
    expect(botAliasRes.reason).toBe('known_bot');

    // Plain casual chat without alias falls back to 0.14, failing roll=0.50
    const plainMiss = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'dyn-plain',
        sender: { userId: 'u-human', nickname: 'Alice' },
        segments: [{ type: 'text', text: '今天天气不错' }],
        timestamp: clock.now() + 3,
      }),
      inserted: true,
    });
    expect(plainMiss.action).toBe('skip');
  });

  it('b41.103: detects human questions selectively and applies unansweredQuestionBoost without shrinking window or lifting quiet limits', async () => {
    // 1) Question classifier positives & negatives
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-1',
          sender: { userId: 'u-1', nickname: 'Alice' },
          segments: [{ type: 'text', text: '周末什么时候开黑呀？' }],
        }),
        'bot-1',
      ),
    ).toBe(true);
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-2',
          sender: { userId: 'u-1', nickname: 'Alice' },
          segments: [{ type: 'text', text: '有没有人知道这题怎么解' }],
        }),
        'bot-1',
      ),
    ).toBe(true);

    // Excludes bots, self, quotes to others, @other/@all, recalled, URLs, bare punctuation, statements
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-bot',
          sender: { userId: 'u-bot', nickname: 'OtherBot', isBot: true },
          segments: [{ type: 'text', text: '需要帮助吗？' }],
        }),
        'bot-1',
      ),
    ).toBe(false);
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-quote-other',
          sender: { userId: 'u-1', nickname: 'Alice' },
          replyToMessageId: 'm-prev',
          segments: [
            { type: 'reply', messageId: 'm-prev' },
            { type: 'text', text: '这个怎么用？' },
          ],
        }),
        'bot-1',
      ),
    ).toBe(false);
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-ext-quote',
          sender: { userId: 'u-1', nickname: 'Alice' },
          segments: [
            { type: 'unknown', originalType: 'external_reply', raw: { preview: '别人消息' } },
            { type: 'text', text: '真是这样吗？' },
          ],
        }),
        'bot-1',
      ),
    ).toBe(false);
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-at-other',
          sender: { userId: 'u-1', nickname: 'Alice' },
          segments: [
            { type: 'at', userId: 'u-2', name: 'Bob' },
            { type: 'text', text: '你明天来吗？' },
          ],
        }),
        'bot-1',
      ),
    ).toBe(false);
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-url',
          sender: { userId: 'u-1', nickname: 'Alice' },
          segments: [{ type: 'text', text: 'https://example.com/path?foo=bar&baz=1' }],
        }),
        'bot-1',
      ),
    ).toBe(false);
    expect(
      isHumanQuestionMessage(
        makeMessage({
          messageId: 'q-punct',
          sender: { userId: 'u-1', nickname: 'Alice' },
          segments: [{ type: 'text', text: '？？？' }],
        }),
        'bot-1',
      ),
    ).toBe(false);

    // 2) Probability math: quiet tier does NOT boost unanswered questions; normal adds +0.30 and keeps cooldown
    const defaults = createDefaultBehaviorConfig();
    const quietProb = computeNonMentionProbability({
      tier: defaults.tiers.quiet,
      hasWeakSignal: false,
      weakAliasBoost: defaults.weakAliasBoost,
      hasUnansweredQuestion: true,
      unansweredQuestionBoost: defaults.unansweredQuestionBoost,
      allowQuestionBoost: false,
      recentMessagesPerMinute: 0,
      msSinceLastBotReply: null,
      cooldownMs: 30_000,
      cooldownProbabilityFactor: 0.5,
    });
    expect(quietProb.probability).toBeCloseTo(0.015);

    const normalBoostProb = computeNonMentionProbability({
      tier: defaults.tiers.normal,
      hasWeakSignal: false,
      weakAliasBoost: defaults.weakAliasBoost,
      hasUnansweredQuestion: true,
      unansweredQuestionBoost: defaults.unansweredQuestionBoost,
      allowQuestionBoost: true,
      recentMessagesPerMinute: 0,
      msSinceLastBotReply: 5_000,
      cooldownMs: 30_000,
      cooldownProbabilityFactor: 0.5,
    });
    expect(normalBoostProb.probability).toBeCloseTo((0.14 + 0.3) * 0.5);

    // 3) Window retention (no shrink), boost on unanswered flush, cancellation when another human replies,
    //    and recomputation when recalled/edited
    const clock = new ManualClock(1_765_000_000_000);
    const gate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: {
        ...defaults,
        activity: 'normal',
        cooldownMs: 0,
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 2_000,
            maxCoalesceMs: 5_000,
          },
        },
      },
      clock,
      // All window flushes roll 0.30: passes 0.44 (boosted), fails 0.14 (cancelled boost)
      random: () => 0.3,
    });

    // Unanswered question enters normal 2000ms window without shrinking delayMs
    const qEnq = await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'win-q1',
        sender: { userId: 'u-asker', nickname: 'Alice' },
        segments: [{ type: 'text', text: '今天谁去买奶茶？' }],
        timestamp: clock.now(),
      }),
      inserted: true,
    });
    expect(qEnq.action).toBe('debounce');
    expect(qEnq.delayMs).toBe(2_000);
    await clock.advanceBy(2_000);
    const flush1 = gate.flushWindow('g-1', { platform: 'onebot11' });
    expect(flush1).toMatchObject({
      action: 'respond_now',
      hasUnansweredQuestion: true,
    });
    expect(flush1.hasAnsweredQuestion).toBeFalsy();
    expect(flush1.triggerMessage?.messageId).toBe('win-q1');
    expect(flush1.probability).toBeCloseTo(0.44);

    // Another human replies within window -> cancels unanswered boost (probability drops back to 0.14, roll=0.30 skips)
    await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'win-q2',
        sender: { userId: 'u-asker', nickname: 'Alice' },
        segments: [{ type: 'text', text: '晚上几点上线呢' }],
        timestamp: clock.now(),
      }),
      inserted: true,
    });
    await clock.advanceBy(500);
    await gate.evaluateMessage({
      message: makeMessage({
        messageId: 'win-ans',
        sender: { userId: 'u-helper', nickname: 'Bob' },
        segments: [{ type: 'text', text: '八点半左右吧' }],
        timestamp: clock.now(),
      }),
      inserted: true,
    });
    await clock.advanceBy(2_000);
    const flush2 = gate.flushWindow('g-1', { platform: 'onebot11' });
    expect(flush2).toMatchObject({
      action: 'skip',
      hasAnsweredQuestion: true,
    });
    expect(flush2.hasUnansweredQuestion).toBeFalsy();
    expect(flush2.probability).toBeCloseTo(0.14);

    // Recalled question loses unanswered boost before window flush
    const recallQ = makeMessage({
      messageId: 'win-q-recall',
      sender: { userId: 'u-asker', nickname: 'Alice' },
      segments: [{ type: 'text', text: '有人记得密码吗？' }],
      timestamp: clock.now(),
    });
    await gate.evaluateMessage({ message: recallQ, inserted: true });
    await clock.advanceBy(200);
    await gate.refreshPendingMessage({
      ...recallQ,
      recalled: true,
      segments: [],
    });
    await clock.advanceBy(2_000);
    const flush3 = gate.flushWindow('g-1', { platform: 'onebot11' });
    expect(flush3).toMatchObject({
      action: 'skip',
    });
    expect(flush3.hasUnansweredQuestion).toBeFalsy();

    // Quiet tier refuses unansweredQuestionBoost even when random roll would fit boosted prob
    const quietClock = new ManualClock(1_765_000_100_000);
    const quietGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: {
        ...defaults,
        activity: 'quiet',
        cooldownMs: 0,
        tiers: {
          ...defaults.tiers,
          quiet: {
            allowNonMention: true,
            baseProbability: 0.015,
            debounceMs: 2_000,
            maxCoalesceMs: 5_000,
          },
        },
      },
      clock: quietClock,
      random: () => 0.1, // fails 0.015, would pass if quiet accidentally added +0.30
    });
    await quietGate.evaluateMessage({
      message: makeMessage({
        messageId: 'quiet-q',
        sender: { userId: 'u-asker', nickname: 'Alice' },
        segments: [{ type: 'text', text: '有人帮忙看看吗？' }],
        timestamp: quietClock.now(),
      }),
      inserted: true,
    });
    await quietClock.advanceBy(2_000);
    const quietFlush = quietGate.flushWindow('g-1', { platform: 'onebot11' });
    expect(quietFlush.action).toBe('skip');
    expect(quietFlush.probability).toBeCloseTo(0.015);

    // 4) Non-answers (pure emoji/sticker, pure laughter, @thirdParty, quoting third party, external_reply)
    //    MUST NOT cancel unansweredQuestionBoost; quoting the questioner with substantive text DOES resolve it.
    expect(
      isPureNonAnswerMessage(
        makeMessage({ messageId: 'na-emoji', segments: [{ type: 'text', text: '😂😂👍' }] }),
      ),
    ).toBe(true);
    expect(
      isPureNonAnswerMessage(
        makeMessage({
          messageId: 'na-sticker',
          segments: [{ type: 'sticker', summary: '[贴纸]' }],
        }),
      ),
    ).toBe(true);
    expect(
      isPureNonAnswerMessage(
        makeMessage({
          messageId: 'na-laugh',
          segments: [{ type: 'text', text: '哈哈哈 笑死我了 2333 hahaha' }],
        }),
      ),
    ).toBe(true);
    expect(
      isPureNonAnswerMessage(
        makeMessage({ messageId: 'na-real', segments: [{ type: 'text', text: '哈哈哈 八点半' }] }),
      ),
    ).toBe(false);

    const nonAnswerClock = new ManualClock(1_765_000_200_000);
    const nonAnswerGate = new SpeakGate({
      selfUserId: 'bot-1',
      allowedGroups: ['g-1'],
      behavior: {
        ...defaults,
        activity: 'normal',
        cooldownMs: 0,
        tiers: {
          ...defaults.tiers,
          normal: {
            allowNonMention: true,
            baseProbability: 0.14,
            debounceMs: 2_000,
            maxCoalesceMs: 10_000,
          },
        },
      },
      clock: nonAnswerClock,
      random: () => 0.3, // passes 0.44 (boosted), fails 0.14 (cancelled)
    });

    const thirdPartyMsg = makeMessage({
      messageId: 'm-third-stmt',
      sender: { userId: 'u-third', nickname: 'Charlie' },
      segments: [{ type: 'text', text: '我刚下班到家' }],
      timestamp: nonAnswerClock.now(),
    });
    const askPeerMsg = makeMessage({
      messageId: 'm-peer-q',
      sender: { userId: 'u-asker', nickname: 'Alice' },
      segments: [{ type: 'text', text: '周末去哪聚餐比较好？' }],
      timestamp: nonAnswerClock.now() + 100,
    });
    await nonAnswerGate.evaluateMessage({ message: thirdPartyMsg, inserted: true });
    await nonAnswerGate.evaluateMessage({ message: askPeerMsg, inserted: true });
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-noise-emoji',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        segments: [
          { type: 'face', faceId: '1' },
          { type: 'text', text: '😂' },
        ],
        timestamp: nonAnswerClock.now() + 200,
      }),
      inserted: true,
    });
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-noise-laugh',
        sender: { userId: 'u-dave', nickname: 'Dave' },
        segments: [{ type: 'text', text: '哈哈哈 笑死 2333' }],
        timestamp: nonAnswerClock.now() + 300,
      }),
      inserted: true,
    });
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-noise-at3',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        segments: [
          { type: 'at', userId: 'u-third', name: 'Charlie' },
          { type: 'text', text: '你先去洗澡' },
        ],
        timestamp: nonAnswerClock.now() + 400,
      }),
      inserted: true,
    });
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-noise-quote3',
        sender: { userId: 'u-dave', nickname: 'Dave' },
        replyToMessageId: 'm-third-stmt',
        segments: [
          { type: 'reply', messageId: 'm-third-stmt' },
          { type: 'text', text: '辛苦啦我也刚到' },
        ],
        timestamp: nonAnswerClock.now() + 500,
      }),
      inserted: true,
    });
    await nonAnswerClock.advanceBy(2_000);
    const nonAnswerFlush = nonAnswerGate.flushWindow('g-1', { platform: 'onebot11' });
    expect(nonAnswerFlush).toMatchObject({
      action: 'respond_now',
      hasUnansweredQuestion: true,
    });
    expect(nonAnswerFlush.hasAnsweredQuestion).toBeFalsy();
    // 6 messages arrived in 1 minute -> activityFactor = 1 / (1 + (6 - 4) * 0.15) = 1 / 1.3;
    // unansweredQuestionBoost (+0.30) stays active -> (0.14 + 0.30) / 1.3 ≈ 0.3385
    expect(nonAnswerFlush.probability).toBeCloseTo((0.14 + 0.3) / 1.3);

    // Quoting the questioner with a real answer DOES resolve the question and cancel boost
    await nonAnswerClock.advanceBy(65_000);
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-peer-q2',
        sender: { userId: 'u-asker', nickname: 'Alice' },
        segments: [{ type: 'text', text: '明天几号交材料？' }],
        timestamp: nonAnswerClock.now(),
      }),
      inserted: true,
    });
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-noise-laugh2',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        segments: [{ type: 'text', text: '哈哈哈' }],
        timestamp: nonAnswerClock.now() + 100,
      }),
      inserted: true,
    });
    await nonAnswerGate.evaluateMessage({
      message: makeMessage({
        messageId: 'm-quote-asker-ans',
        sender: { userId: 'u-dave', nickname: 'Dave' },
        replyToMessageId: 'm-peer-q2',
        segments: [
          { type: 'reply', messageId: 'm-peer-q2' },
          { type: 'text', text: '明天15号上午十点前' },
        ],
        timestamp: nonAnswerClock.now() + 200,
      }),
      inserted: true,
    });
    await nonAnswerClock.advanceBy(2_000);
    const quotedAnswerFlush = nonAnswerGate.flushWindow('g-1', { platform: 'onebot11' });
    expect(quotedAnswerFlush).toMatchObject({
      action: 'skip',
      hasAnsweredQuestion: true,
    });
    expect(quotedAnswerFlush.hasUnansweredQuestion).toBeFalsy();
    expect(quotedAnswerFlush.probability).toBeCloseTo(0.14);

    // Shared analyzer consistency check: quoting the questioner with pure laughter does NOT count
    const laughQuoteState = analyzeConversationQuestionState([
      askPeerMsg,
      makeMessage({
        messageId: 'm-quote-asker-laugh',
        sender: { userId: 'u-bob', nickname: 'Bob' },
        replyToMessageId: 'm-peer-q',
        segments: [
          { type: 'reply', messageId: 'm-peer-q' },
          { type: 'text', text: '哈哈哈 😂' },
        ],
      }),
    ]);
    expect(laughQuoteState.hasUnansweredQuestion).toBe(true);
    expect(laughQuoteState.hasAnsweredQuestion).toBe(false);
  });

  it('b41.106.1 (old path baseline): unrelated message clears parallel human questions and 20s delayed continuation is attenuated by cooldown/sampling', async () => {
    const t0 = 1_765_000_000_000;
    const qJia = makeMessage({
      messageId: 'old-q-jia',
      sender: { userId: 'u-jia', nickname: '甲' },
      timestamp: t0,
      segments: [{ type: 'text', text: '我这边报错怎么解决？' }],
    });
    const qBing = makeMessage({
      messageId: 'old-q-bing',
      sender: { userId: 'u-bing', nickname: '丙' },
      timestamp: t0 + 500,
      segments: [{ type: 'text', text: '周末几点集合？' }],
    });
    const mYiDinner = makeMessage({
      messageId: 'old-m-yi',
      sender: { userId: 'u-yi', nickname: '乙' },
      timestamp: t0 + 1_000,
      segments: [{ type: 'text', text: '我今晚打算去吃火锅' }],
    });

    // Old default path: one unattributed unrelated message wipes out ALL parallel human questions.
    const oldParallelState = analyzeConversationQuestionState([qJia, qBing, mYiDinner], {
      selfUserId: 'bot-1',
    });
    expect(oldParallelState.hasUnansweredQuestion).toBe(false);
    expect(oldParallelState.hasAnsweredQuestion).toBe(true);
    expect(oldParallelState.activeQuestionAuthors).toEqual([]);

    // Old default path in SpeakGate: bot sends targeted question at t0, Bob interrupts at +5s,
    // 20s later Alice answers (with alias or quoting her anchor) -> cooldown + sampling skips it.
    const clock = new ManualClock(t0);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const mJiaAnchor = makeMessage({
        platform: 'qqbot',
        groupId: 'g-old',
        messageId: 'old-anchor-jia',
        sender: { userId: 'u-jia', nickname: '甲' },
        timestamp: t0 - 2_000,
        segments: [{ type: 'text', text: '我电脑开不开机了' }],
      });
      await store.insertMessage(mJiaAnchor);

      const defaults = createDefaultBehaviorConfig();
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-old'],
        behavior: {
          ...defaults,
          aliases: ['mio'],
          activity: 'normal',
          cooldownMs: 30_000,
          cooldownProbabilityFactor: 0.2,
          tiers: {
            ...defaults.tiers,
            normal: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 2_000,
              maxCoalesceMs: 6_000,
            },
          },
        },
        store,
        clock,
        random: () => 0.5,
      });

      gate.recordBotMessageSent('g-old', t0, 'qqbot');

      // t0 + 5s: Bob interrupts about dinner
      await clock.advanceBy(5_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-old',
          messageId: 'old-yi-dinner',
          sender: { userId: 'u-yi', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '今晚吃什么呀' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      const yiFlush = gate.flushWindow('g-old', { platform: 'qqbot' });
      expect(yiFlush.action).toBe('skip');

      // t0 + 20s: Alice answers via alias "mio" -> old path hits cooldown (0.54 * 0.2 = 0.108) -> probability_miss
      await clock.advanceBy(13_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-old',
          messageId: 'old-jia-alias-ans',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，Mac，重启也没用' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      const aliasFlush = gate.flushWindow('g-old', { platform: 'qqbot' });
      expect(aliasFlush.action).toBe('skip');
      expect(aliasFlush.reason).toBe('probability_miss');
      expect(aliasFlush.probability).toBeCloseTo((0.14 + 0.4) * 0.2);

      // Alice quoting her own anchor message -> old path computes 0.14 * 0.2 = 0.028 -> probability_miss
      await clock.advanceBy(1_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-old',
          messageId: 'old-jia-quote-ans',
          sender: { userId: 'u-jia', nickname: '甲' },
          replyToMessageId: 'old-anchor-jia',
          timestamp: clock.now(),
          segments: [
            { type: 'reply', messageId: 'old-anchor-jia' },
            { type: 'text', text: 'Mac，重启也没用' },
          ],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      const quoteFlush = gate.flushWindow('g-old', { platform: 'qqbot' });
      expect(quoteFlush.action).toBe('skip');
      expect(quoteFlush.reason).toBe('probability_miss');
      expect(quoteFlush.probability).toBeCloseTo(0.14 * 0.2);

      // Contrast: Alice explicitly turns to ask Bob -> not a direct mention
      await clock.advanceBy(1_000);
      const turnToBob = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-old',
          messageId: 'old-jia-turn-bob',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'u-yi', name: '乙' },
            { type: 'text', text: '晚上去哪吃？' },
          ],
        }),
        inserted: true,
      });
      expect(turnToBob.addressing?.isDirectMention).toBe(false);
    } finally {
      await store.close();
    }
  });

  it('b41.106.1 (M7-1 enabled): preserves parallel human questions, scopes bot question threads by platform/group/TTL/bounds, and enforces hard boundaries', async () => {
    const t0 = 1_765_000_000_000;

    // 1) Parallel human question attribution with preserveParallelQuestions=true
    const qJia = makeMessage({
      platform: 'qqbot',
      groupId: 'g-par',
      messageId: 'par-q-jia',
      sender: { userId: 'u-jia', nickname: '甲' },
      timestamp: t0,
      segments: [{ type: 'text', text: '我这边报错怎么修？' }],
    });
    const qBing = makeMessage({
      platform: 'qqbot',
      groupId: 'g-par',
      messageId: 'par-q-bing',
      sender: { userId: 'u-bing', nickname: '丙' },
      timestamp: t0 + 200,
      segments: [{ type: 'text', text: '周末几点集合？' }],
    });
    const mYiUnrelated = makeMessage({
      platform: 'qqbot',
      groupId: 'g-par',
      messageId: 'par-m-yi',
      sender: { userId: 'u-yi', nickname: '乙' },
      timestamp: t0 + 400,
      segments: [{ type: 'text', text: '我今晚去吃蛋炒饭' }],
    });

    const parallelKept = analyzeConversationQuestionState([qJia, qBing, mYiUnrelated], {
      selfUserId: 'bot-1',
      preserveParallelQuestions: true,
    });
    expect(parallelKept.hasUnansweredQuestion).toBe(true);
    expect(parallelKept.hasAnsweredQuestion).toBe(false);
    expect(parallelKept.activeQuestionAuthors).toEqual(['u-jia', 'u-bing']);

    // Cross-group message with same ID must not resolve qJia
    const crossGroupFakeReply = makeMessage({
      platform: 'qqbot',
      groupId: 'g-other',
      messageId: 'par-cross-group',
      sender: { userId: 'u-yi', nickname: '乙' },
      replyToMessageId: 'par-q-jia',
      timestamp: t0 + 500,
      segments: [
        { type: 'reply', messageId: 'par-q-jia' },
        { type: 'text', text: '重启试试' },
      ],
    });
    const afterCrossGroup = analyzeConversationQuestionState([qJia, qBing, crossGroupFakeReply], {
      selfUserId: 'bot-1',
      preserveParallelQuestions: true,
    });
    expect(afterCrossGroup.activeQuestionAuthors).toEqual(['u-jia', 'u-bing']);

    // Explicit reply to qJia resolves ONLY qJia, keeping qBing open
    const explicitReplyJia = makeMessage({
      platform: 'qqbot',
      groupId: 'g-par',
      messageId: 'par-reply-jia',
      sender: { userId: 'u-yi', nickname: '乙' },
      replyToMessageId: 'par-q-jia',
      timestamp: t0 + 600,
      segments: [
        { type: 'reply', messageId: 'par-q-jia' },
        { type: 'text', text: '清下缓存就好了' },
      ],
    });
    const afterReplyJia = analyzeConversationQuestionState(
      [qJia, qBing, mYiUnrelated, explicitReplyJia],
      { selfUserId: 'bot-1', preserveParallelQuestions: true },
    );
    expect(afterReplyJia.hasUnansweredQuestion).toBe(true);
    expect(afterReplyJia.hasAnsweredQuestion).toBe(true);
    expect(afterReplyJia.activeQuestionAuthors).toEqual(['u-bing']);

    // Explicit @Bing resolves qBing too
    const explicitAtBing = makeMessage({
      platform: 'qqbot',
      groupId: 'g-par',
      messageId: 'par-at-bing',
      sender: { userId: 'u-ding', nickname: '丁' },
      timestamp: t0 + 800,
      segments: [
        { type: 'at', userId: 'u-bing', name: '丙' },
        { type: 'text', text: '晚上七点半' },
      ],
    });
    const afterAtBing = analyzeConversationQuestionState(
      [qJia, qBing, mYiUnrelated, explicitReplyJia, explicitAtBing],
      { selfUserId: 'bot-1', preserveParallelQuestions: true },
    );
    expect(afterAtBing.hasUnansweredQuestion).toBe(false);
    expect(afterAtBing.hasAnsweredQuestion).toBe(true);
    expect(afterAtBing.activeQuestionAuthors).toEqual([]);

    // 2) SpeakGate continuation: strong evidence (arbitrary domain wording!), debounce preservation,
    //    parallel bot questions, ambiguous candidate retention, cross-group/platform isolation, TTL, recall, bounds
    expect(
      isBotQuestionMessage(
        makeMessage({
          messageId: 'bq-1',
          isSelf: true,
          sender: { userId: 'bot-1', nickname: 'mio' },
          segments: [{ type: 'text', text: '你要蓝色还是绿色那款？' }],
        }),
      ),
    ).toBe(true);
    expect(
      isBotQuestionMessage(
        makeMessage({
          messageId: 'bq-stmt',
          isSelf: true,
          sender: { userId: 'bot-1', nickname: 'mio' },
          segments: [{ type: 'text', text: '好的没问题' }],
        }),
      ),
    ).toBe(false);

    const clock = new ManualClock(t0);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const defaults = createDefaultBehaviorConfig();
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-1', 'g-2'],
        behavior: makeBehavior({
          aliases: ['mio'],
          knownBotIds: ['u-other-bot'],
          cooldownMs: 30_000,
          cooldownProbabilityFactor: 0.2,
          repeatWindowMs: 60_000,
          repeatThreshold: 2,
          conversationContinuation: {
            enabled: true,
            ttlMs: 30_000,
            maxThreadsPerGroup: 2,
            maxCandidatesPerGroup: 2,
            maxGroups: 2,
          },
          tiers: {
            ...defaults.tiers,
            normal: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 2_000,
              maxCoalesceMs: 6_000,
            },
            quiet: {
              allowNonMention: false,
              baseProbability: 0,
              debounceMs: 2_000,
              maxCoalesceMs: 5_000,
            },
          },
        }),
        store,
        clock,
        random: () => 0.99,
      });

      const anchorJia = makeMessage({
        platform: 'qqbot',
        groupId: 'g-1',
        messageId: 'm-anchor-jia',
        sender: { userId: 'u-jia', nickname: '甲' },
        timestamp: t0 - 1_000,
        segments: [{ type: 'text', text: '我选个桌面壁纸' }],
      });
      await store.insertMessage(anchorJia);

      const botQ1 = makeMessage({
        platform: 'qqbot',
        groupId: 'g-1',
        messageId: 'm-bot-q1',
        sender: { userId: 'bot-1', nickname: 'mio' },
        timestamp: t0,
        replyToMessageId: 'm-anchor-jia',
        isSelf: true,
        segments: [{ type: 'text', text: '你要哪个色系？' }],
      });
      const botQ2 = makeMessage({
        platform: 'qqbot',
        groupId: 'g-1',
        messageId: 'm-bot-q2',
        sender: { userId: 'bot-1', nickname: 'mio' },
        timestamp: t0,
        isSelf: true,
        segments: [{ type: 'text', text: '周三方便吗？' }],
      });
      expect(
        gate.recordBotQuestionSent({
          platform: 'qqbot',
          groupId: 'g-1',
          message: botQ1,
          targetUserIds: ['u-jia'],
          anchorMessageIds: ['m-anchor-jia'],
        }),
      ).toBe(true);
      expect(
        gate.recordBotQuestionSent({
          platform: 'qqbot',
          groupId: 'g-1',
          message: botQ2,
          targetUserIds: ['u-bing'],
        }),
      ).toBe(true);
      // Bot-to-bot question is rejected
      expect(
        gate.recordBotQuestionSent({
          platform: 'qqbot',
          groupId: 'g-1',
          message: botQ2,
          targetUserIds: ['u-other-bot'],
        }),
      ).toBe(false);
      gate.recordBotMessageSent('g-1', t0, 'qqbot');

      // Cross-group & cross-platform isolation check
      await clock.advanceBy(5_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-2',
          messageId: 'm-cross-group',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，蓝色' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-2', { platform: 'qqbot' }).action).toBe('skip');

      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'sim',
          groupId: 'g-1',
          messageId: 'm-cross-platform',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，蓝色' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-1', { platform: 'sim' }).action).toBe('skip');

      // Ambiguous plain message (no @, no quote, no alias) -> NOT strong, retained as candidate
      await clock.advanceBy(2_000);
      const ambigEval = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-ambig-1',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '深蓝色那张吧' }],
        }),
        inserted: true,
      });
      expect(ambigEval.action).toBe('debounce');
      expect(ambigEval.continuation?.status).toBe('candidate');
      await clock.advanceBy(2_000);
      const ambigFlush = gate.flushWindow('g-1', { platform: 'qqbot' });
      expect(ambigFlush.action).toBe('skip');
      expect(ambigFlush.reason).toBe('probability_miss');
      expect(ambigFlush.continuation?.status).toBe('candidate');
      expect(gate.getContinuationSnapshot('qqbot', 'g-1').candidates).toHaveLength(1);

      // Hard boundaries: allowNonMention=false and budgetExhausted=true must block strong continuation
      const quietDenied = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-quiet-block',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，深蓝色' }],
        }),
        inserted: true,
        activityOverride: 'quiet',
      });
      expect(quietDenied).toMatchObject({ action: 'skip', reason: 'non_mention_disabled' });

      const budgetDenied = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-budget-block',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，测试非点名预算' }],
        }),
        inserted: true,
        budgetExhausted: true,
        mentionBudgetExhausted: false,
      });
      expect(budgetDenied).toMatchObject({ action: 'skip', reason: 'budget_exhausted' });

      // Strong continuation via alias inside debounce window survives Bob interrupting inside the same window!
      await clock.advanceBy(5_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-jia-strong',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，选蓝色第二个方案' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(300);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-yi-mid-window',
          sender: { userId: 'u-yi', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '顺便问下晚饭吃啥' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      const strongFlush = gate.flushWindow('g-1', { platform: 'qqbot' });
      expect(strongFlush.action).toBe('respond_now');
      expect(strongFlush.reason).toBe('strong_continuation');
      expect(strongFlush.triggerMessage?.messageId).toBe('m-jia-strong');
      expect(strongFlush.addressing?.isDirectMention).toBe(false);
      // Parallel thread for Bing (m-bot-q2) stays open!
      const snapAfterJia = gate.getContinuationSnapshot('qqbot', 'g-1');
      expect(snapAfterJia.openThreads.map((t) => t.questionMessageId)).toEqual(['m-bot-q2']);

      // Expiry during debounce window: Bing answers just before ttlMs=30_000, window flushes after expiry -> NOT strong
      await clock.advanceBy(11_500); // now = t0 + 29_800
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-bing-late',
          sender: { userId: 'u-bing', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，周三可以' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000); // now = t0 + 31_800 > t0 + 30_000
      const expiredFlush = gate.flushWindow('g-1', { platform: 'qqbot' });
      expect(expiredFlush.action).toBe('skip');
      expect(expiredFlush.reason).toBe('probability_miss');

      // Repetition suppression boundary still holds on strong continuation
      const repQ = makeMessage({
        platform: 'qqbot',
        groupId: 'g-1',
        messageId: 'm-bot-rep',
        sender: { userId: 'bot-1', nickname: 'mio' },
        timestamp: clock.now(),
        isSelf: true,
        segments: [{ type: 'text', text: '确认好了吗？' }],
      });
      gate.recordBotQuestionSent({
        platform: 'qqbot',
        groupId: 'g-1',
        message: repQ,
        targetUserIds: ['u-jia'],
      });
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-rep-1',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio 确认了' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-1', { platform: 'qqbot' }).reason).toBe('strong_continuation');
      gate.recordBotQuestionSent({
        platform: 'qqbot',
        groupId: 'g-1',
        message: { ...repQ, messageId: 'm-bot-rep-2', timestamp: clock.now() },
        targetUserIds: ['u-jia'],
      });
      const rep2 = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-1',
          messageId: 'm-rep-2',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio 确认了' }],
        }),
        inserted: true,
      });
      expect(rep2).toMatchObject({ action: 'skip', reason: 'repetition_suppressed' });

      // Bounded group/thread/candidate limits: maxThreadsPerGroup=2, maxCandidatesPerGroup=2, maxGroups=2
      for (let i = 1; i <= 3; i += 1) {
        gate.recordBotQuestionSent({
          platform: 'qqbot',
          groupId: 'g-1',
          message: { ...repQ, messageId: `m-bound-${i}`, timestamp: clock.now() + i },
          targetUserIds: ['u-jia'],
        });
      }
      expect(gate.getContinuationSnapshot('qqbot', 'g-1').openThreads).toHaveLength(2);

      for (let i = 1; i <= 3; i += 1) {
        await gate.evaluateMessage({
          message: makeMessage({
            platform: 'qqbot',
            groupId: 'g-1',
            messageId: `m-cand-bound-${i}`,
            sender: { userId: 'u-jia', nickname: '甲' },
            timestamp: clock.now() + 10 + i,
            segments: [{ type: 'text', text: `补充说明 ${i}` }],
          }),
          inserted: true,
        });
      }
      expect(gate.getContinuationSnapshot('qqbot', 'g-1').candidates).toHaveLength(2);

      // maxGroups=2: opening threads in g-2 and g-3 evicts oldest group (g-1)
      gate.recordBotQuestionSent({
        platform: 'qqbot',
        groupId: 'g-2',
        message: { ...repQ, groupId: 'g-2', messageId: 'm-g2-q', timestamp: clock.now() + 20 },
        targetUserIds: ['u-jia'],
      });
      gate.recordBotQuestionSent({
        platform: 'qqbot',
        groupId: 'g-3',
        message: { ...repQ, groupId: 'g-3', messageId: 'm-g3-q', timestamp: clock.now() + 21 },
        targetUserIds: ['u-jia'],
      });
      expect(gate.getContinuationSnapshot('qqbot', 'g-1').openThreads).toHaveLength(0);
      expect(gate.getContinuationSnapshot('qqbot', 'g-2').openThreads).toHaveLength(1);
      expect(gate.getContinuationSnapshot('qqbot', 'g-3').openThreads).toHaveLength(1);

      // History backfill never triggers or records continuation
      const backfillRes = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-3',
          messageId: 'm-backfill',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now() + 22,
          isHistoryBackfill: true,
          segments: [{ type: 'text', text: 'mio，好的' }],
        }),
        inserted: true,
      });
      expect(backfillRes).toMatchObject({ action: 'skip', reason: 'history_backfill' });

      // Real SpeakGate debounce window wiring (gate.ts recomputeWindowQuestionState):
      // Same author asks two questions (q1, q2) in one window; Bob quotes ONLY q1; Charlie sends unrelated chat.
      // With preserveParallelQuestions wired, q2 remains open -> boost stays active -> respond_now!
      const parallelWinClock = new ManualClock(t0 + 100_000);
      const parallelWinGate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-win-par'],
        behavior: makeBehavior({
          cooldownMs: 0,
          conversationContinuation: {
            enabled: true,
            ttlMs: 30_000,
            maxThreadsPerGroup: 16,
            maxCandidatesPerGroup: 16,
            maxGroups: 16,
          },
          tiers: {
            ...defaults.tiers,
            normal: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 2_000,
              maxCoalesceMs: 6_000,
            },
          },
        }),
        store,
        clock: parallelWinClock,
        random: () => 0.3, // passes boosted 0.44, skips unboosted 0.14
      });

      const wq1 = makeMessage({
        platform: 'qqbot',
        groupId: 'g-win-par',
        messageId: 'win-par-q1',
        sender: { userId: 'u-jia', nickname: '甲' },
        timestamp: parallelWinClock.now(),
        segments: [{ type: 'text', text: '第一步依赖报错怎么处理？' }],
      });
      const wq2 = makeMessage({
        platform: 'qqbot',
        groupId: 'g-win-par',
        messageId: 'win-par-q2',
        sender: { userId: 'u-jia', nickname: '甲' },
        timestamp: parallelWinClock.now() + 100,
        segments: [{ type: 'text', text: '顺便问下配置文件放哪？' }],
      });
      await parallelWinGate.evaluateMessage({ message: wq1, inserted: true });
      await parallelWinGate.evaluateMessage({ message: wq2, inserted: true });
      await parallelWinGate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-win-par',
          messageId: 'win-par-ans-q1',
          sender: { userId: 'u-yi', nickname: '乙' },
          replyToMessageId: 'win-par-q1',
          timestamp: parallelWinClock.now() + 200,
          segments: [
            { type: 'reply', messageId: 'win-par-q1' },
            { type: 'text', text: '先清一下依赖缓存' },
          ],
        }),
        inserted: true,
      });
      await parallelWinGate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-win-par',
          messageId: 'win-par-unrelated',
          sender: { userId: 'u-bing', nickname: '丙' },
          timestamp: parallelWinClock.now() + 300,
          segments: [{ type: 'text', text: '我晚饭吃过了' }],
        }),
        inserted: true,
      });
      await parallelWinClock.advanceBy(2_000);
      const parallelWinFlush = parallelWinGate.flushWindow('g-win-par', { platform: 'qqbot' });
      expect(parallelWinFlush).toMatchObject({
        action: 'respond_now',
        hasUnansweredQuestion: true,
        hasAnsweredQuestion: true,
      });
      expect(parallelWinFlush.probability).toBeCloseTo(0.44);

      // Control: quoting BOTH q1 and q2 clears unanswered boost -> skip (probability_miss)
      await parallelWinClock.advanceBy(65_000);
      const wq3 = { ...wq1, messageId: 'win-par-q3', timestamp: parallelWinClock.now() };
      const wq4 = { ...wq2, messageId: 'win-par-q4', timestamp: parallelWinClock.now() + 100 };
      await parallelWinGate.evaluateMessage({ message: wq3, inserted: true });
      await parallelWinGate.evaluateMessage({ message: wq4, inserted: true });
      await parallelWinGate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-win-par',
          messageId: 'win-par-ans-q3',
          sender: { userId: 'u-yi', nickname: '乙' },
          replyToMessageId: 'win-par-q3',
          timestamp: parallelWinClock.now() + 200,
          segments: [
            { type: 'reply', messageId: 'win-par-q3' },
            { type: 'text', text: '清缓存' },
          ],
        }),
        inserted: true,
      });
      await parallelWinGate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-win-par',
          messageId: 'win-par-ans-q4',
          sender: { userId: 'u-yi', nickname: '乙' },
          replyToMessageId: 'win-par-q4',
          timestamp: parallelWinClock.now() + 300,
          segments: [
            { type: 'reply', messageId: 'win-par-q4' },
            { type: 'text', text: '放根目录' },
          ],
        }),
        inserted: true,
      });
      await parallelWinClock.advanceBy(2_000);
      const bothAnsweredFlush = parallelWinGate.flushWindow('g-win-par', { platform: 'qqbot' });
      expect(bothAnsweredFlush).toMatchObject({
        action: 'skip',
        reason: 'probability_miss',
        hasAnsweredQuestion: true,
      });
      expect(bothAnsweredFlush.hasUnansweredQuestion).toBeFalsy();
      expect(bothAnsweredFlush.probability).toBeCloseTo(0.14);

      // Non-target Bob quoting bot's question to Alice with @bot MUST NOT resolve Alice's thread!
      const crossUserClock = new ManualClock(t0 + 200_000);
      const crossUserGate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-cross-user'],
        behavior: makeBehavior({
          aliases: ['mio'],
          mentionDebounceMs: 0,
          conversationContinuation: {
            enabled: true,
            ttlMs: 30_000,
            maxThreadsPerGroup: 16,
            maxCandidatesPerGroup: 16,
            maxGroups: 16,
          },
        }),
        store,
        clock: crossUserClock,
        random: () => 0.99,
      });
      const targetBotQ = makeMessage({
        platform: 'qqbot',
        groupId: 'g-cross-user',
        messageId: 'm-bot-q-alice',
        sender: { userId: 'bot-1', nickname: 'mio' },
        isSelf: true,
        timestamp: crossUserClock.now(),
        segments: [{ type: 'text', text: '用的什么系统？' }],
      });
      await store.insertMessage(targetBotQ);
      expect(
        crossUserGate.recordBotQuestionSent({
          platform: 'qqbot',
          groupId: 'g-cross-user',
          message: targetBotQ,
          targetUserIds: ['u-jia'],
        }),
      ).toBe(true);
      await crossUserGate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-cross-user',
          messageId: 'm-yi-quotes-botq',
          sender: { userId: 'u-yi', nickname: '乙' },
          replyToMessageId: 'm-bot-q-alice',
          timestamp: crossUserClock.now() + 1_000,
          segments: [
            { type: 'at', userId: 'bot-1', name: 'mio' },
            { type: 'reply', messageId: 'm-bot-q-alice' },
            { type: 'text', text: '哈哈我也想知道' },
          ],
        }),
        inserted: true,
      });
      expect(
        crossUserGate.getContinuationSnapshot('qqbot', 'g-cross-user').openThreads,
      ).toHaveLength(1);

      // Recalling bot's question while strong continuation sits in debounce window clears hasStrongContinuation snapshot
      await crossUserGate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-cross-user',
          messageId: 'm-jia-debouncing-cont',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: crossUserClock.now() + 2_000,
          segments: [{ type: 'text', text: 'mio，Mac' }],
        }),
        inserted: true,
      });
      expect(crossUserGate.getPendingWindow('g-cross-user', 'qqbot')?.hasStrongContinuation).toBe(
        true,
      );
      crossUserGate.removePendingMessage('qqbot', 'g-cross-user', 'm-bot-q-alice');
      expect(crossUserGate.getPendingWindow('g-cross-user', 'qqbot')?.hasStrongContinuation).toBe(
        false,
      );
    } finally {
      await store.close();
    }
  });

  it('b41.106.2 (M7-2 SpeakGate): keeps direct mentions & strong continuations fast, merges interleaved windows into judge before probability miss, and skips pure chatter / @all', async () => {
    const t0 = 1_765_000_000_000;
    const clock = new ManualClock(t0);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const defaults = createDefaultBehaviorConfig();
      const gate = new SpeakGate({
        selfUserId: 'bot-1',
        allowedGroups: ['g-m72'],
        behavior: makeBehavior({
          aliases: ['mio'],
          cooldownMs: 30_000,
          cooldownProbabilityFactor: 0.2,
          conversationContinuation: {
            ...defaults.conversationContinuation,
            enabled: true,
            ttlMs: 120_000,
          },
          semanticJudgment: {
            ...defaults.semanticJudgment,
            enabled: true,
            recentBotWindowMs: 120_000,
          },
          tiers: {
            ...defaults.tiers,
            normal: {
              allowNonMention: true,
              baseProbability: 0.14,
              debounceMs: 2_000,
              maxCoalesceMs: 6_000,
            },
            quiet: {
              allowNonMention: false,
              baseProbability: 0,
              debounceMs: 2_000,
              maxCoalesceMs: 5_000,
            },
          },
        }),
        store,
        clock,
        random: () => 0.99,
      });

      const botQ = makeMessage({
        platform: 'qqbot',
        groupId: 'g-m72',
        messageId: 'm72-bot-q',
        sender: { userId: 'bot-1', nickname: 'mio' },
        isSelf: true,
        timestamp: t0,
        segments: [{ type: 'text', text: '用的什么系统？' }],
      });
      await store.insertMessage(botQ);
      gate.recordBotQuestionSent({
        platform: 'qqbot',
        groupId: 'g-m72',
        message: botQ,
        targetUserIds: ['u-jia'],
      });
      gate.recordBotMessageSent('g-m72', t0, 'qqbot');

      await clock.advanceBy(5_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m72',
          messageId: 'm72-chitchat',
          sender: { userId: 'u-bing', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '今晚吃蛋炒饭' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-m72', { platform: 'qqbot' })).toMatchObject({
        action: 'skip',
        reason: 'probability_miss',
      });

      await clock.advanceBy(13_000);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m72',
          messageId: 'm72-jia-ans',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'Mac，重启也没用' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(300);
      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m72',
          messageId: 'm72-yi-interleave',
          sender: { userId: 'u-yi', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '我准备出门买杯奶茶' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      const flushedJudge = gate.flushWindow('g-m72', { platform: 'qqbot' });
      expect(flushedJudge.action).toBe('judge');
      expect(flushedJudge.reason).toBe('semantic_judgment_needed');
      expect(flushedJudge.triggerMessage?.messageId).toBe('m72-jia-ans');
      expect(flushedJudge.candidateMessageIds).toEqual(['m72-jia-ans']);
      expect(flushedJudge.windowMessages?.map((m) => m.messageId)).toEqual([
        'm72-jia-ans',
        'm72-yi-interleave',
      ]);

      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m72',
          messageId: 'm72-budget-block',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'Mac，重启也没用' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-m72', { platform: 'qqbot', budgetExhausted: true })).toMatchObject(
        { action: 'skip', reason: 'budget_exhausted' },
      );

      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m72',
          messageId: 'm72-at-all',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'all' },
            { type: 'text', text: 'mio 有人会吗' },
          ],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-m72', { platform: 'qqbot' })).toMatchObject({
        action: 'skip',
        reason: 'probability_miss',
      });

      await gate.evaluateMessage({
        message: makeMessage({
          platform: 'qqbot',
          groupId: 'g-m72',
          messageId: 'm72-strong-alias',
          sender: { userId: 'u-jia', nickname: '甲' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: 'mio，Windows 11' }],
        }),
        inserted: true,
      });
      await clock.advanceBy(2_000);
      expect(gate.flushWindow('g-m72', { platform: 'qqbot' })).toMatchObject({
        action: 'respond_now',
        reason: 'strong_continuation',
      });
    } finally {
      await store.close();
    }
  });

  it('b41.106.3 (M7-3 dynamicTiming): maintains independent per-topic windows, enforces first-candidate hard deadline, and isolates recalls', async () => {
    const BASE_TIME = 1_765_000_000_000;
    const clock = new ManualClock(BASE_TIME);
    const store = await SqliteStore.open({ path: ':memory:' });
    try {
      const defaults = createDefaultBehaviorConfig();
      const behavior: BehaviorConfig = {
        ...defaults,
        aliases: ['mio'],
        dynamicTiming: {
          ...defaults.dynamicTiming,
          enabled: true,
          directMentionWaitMs: 400,
          followUpWaitMs: 1_000,
          fragmentWaitMs: 2_000,
          questionWaitMs: 3_500,
          ambientWaitMs: 5_500,
          semanticWaitMs: 1_500,
          maxTopicCoalesceMs: 4_000,
        },
      };
      const gate = new SpeakGate({
        selfUserId: 'bot-mio',
        behavior,
        allowedGroups: ['g-dyn'],
        clock,
        store,
        random: () => 0.99,
      });

      // Bob starts ambient topic at t=0 -> wait 5500 capped to hardDeadline 4000
      const bobDec = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'sim',
          groupId: 'g-dyn',
          messageId: 'dyn-bob',
          sender: { userId: 'u-bob', nickname: '乙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '下午好' }],
        }),
        inserted: true,
      });
      expect(bobDec.action).toBe('debounce');
      expect(bobDec.flushAtMs).toBe(BASE_TIME + 4_000);

      // Alice sends direct mention at t=200 -> separate topic window at t=600, does NOT alter Bob's 4000ms window
      await clock.advanceBy(200);
      const aliceDec = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'sim',
          groupId: 'g-dyn',
          messageId: 'dyn-alice-at',
          sender: { userId: 'u-alice', nickname: '甲' },
          timestamp: clock.now(),
          segments: [
            { type: 'at', userId: 'bot-mio', name: 'mio' },
            { type: 'text', text: '在吗' },
          ],
        }),
        inserted: true,
      });
      expect(aliceDec.action).toBe('debounce');
      expect(aliceDec.flushAtMs).toBe(BASE_TIME + 600);
      expect(gate.getPendingTopicWindows('g-dyn', 'sim')).toHaveLength(2);
      expect(gate.getNextPendingFlushAtMs('g-dyn', 'sim')).toBe(BASE_TIME + 600);

      // Advance to t=600: flushNextReadyWindow flushes ONLY Alice's mention, leaving Bob intact!
      await clock.advanceBy(400);
      const flushedAlice = gate.flushNextReadyWindow('g-dyn', { platform: 'sim' });
      expect(flushedAlice.action).toBe('respond_now');
      expect(flushedAlice.triggerMessage?.messageId).toBe('dyn-alice-at');
      expect(gate.getPendingTopicWindows('g-dyn', 'sim')).toHaveLength(1);
      expect(gate.getPendingTopicWindows('g-dyn', 'sim')[0]?.latestMessage.messageId).toBe(
        'dyn-bob',
      );

      // Charlie starts fragment topic at t=600 -> fragments at t=2000 & t=3500 CANNOT exceed t=600+4000=t=4600
      const c1 = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'sim',
          groupId: 'g-dyn',
          messageId: 'dyn-c1',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '我刚才...' }],
        }),
        inserted: true,
      });
      expect(c1.flushAtMs).toBe(BASE_TIME + 2_600);
      await clock.advanceBy(1_400);
      const c2 = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'sim',
          groupId: 'g-dyn',
          messageId: 'dyn-c2',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '那个配置...' }],
        }),
        inserted: true,
      });
      expect(c2.flushAtMs).toBe(BASE_TIME + 4_000);
      await clock.advanceBy(1_500);
      const c3 = await gate.evaluateMessage({
        message: makeMessage({
          platform: 'sim',
          groupId: 'g-dyn',
          messageId: 'dyn-c3',
          sender: { userId: 'u-charlie', nickname: '丙' },
          timestamp: clock.now(),
          segments: [{ type: 'text', text: '怎么写？' }],
        }),
        inserted: true,
      });
      expect(c3.flushAtMs).toBe(BASE_TIME + 4_600);

      // Recalling Bob's message removes ONLY Bob's topic window, leaving Charlie's topic untouched
      const rmBob = gate.removePendingMessage('sim', 'g-dyn', 'dyn-bob');
      expect(rmBob.affected).toBe(true);
      expect(rmBob.cleared).toBe(false);
      expect(rmBob.flushAtMs).toBe(BASE_TIME + 4_600);
      expect(gate.getPendingTopicWindows('g-dyn', 'sim')).toHaveLength(1);
    } finally {
      await store.close();
    }
  });
});
