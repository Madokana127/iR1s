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
  computeNonMentionProbability,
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
    expect(prob.probability).toBeCloseTo((0.07 + 0.15) * 0.5);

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
});
