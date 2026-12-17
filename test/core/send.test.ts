import { describe, expect, it } from 'vitest';
import { ManualClock } from '../../src/adapters/sim/clock.js';
import { SimAdapter } from '../../src/adapters/sim/sim-adapter.js';
import { createDefaultSendConfig, type SendConfig } from '../../src/config/index.js';
import { RejectedError, UnknownOutcomeError } from '../../src/core/adapter.js';
import type { OutgoingMessage } from '../../src/core/events.js';
import { DailySendLedger, SendScheduler } from '../../src/core/send.js';
import { SqliteStore } from '../../src/store/index.js';

function makeSendConfig(overrides: Partial<SendConfig> = {}): SendConfig {
  return {
    ...createDefaultSendConfig(),
    ...overrides,
  };
}

async function createStartedSim(
  clock: ManualClock,
  options?: ConstructorParameters<typeof SimAdapter>[0],
) {
  const adapter = new SimAdapter({
    clock,
    enableStdin: false,
    output: () => {},
    ...options,
  });
  await adapter.start();
  return adapter;
}

describe('SendScheduler three-tier rate limits, safe mode, credentials, pauses, and 3-state outcomes', () => {
  it('enforces account-level (stacked across groups), group-level, and safeMode limits with quota query', async () => {
    const clock = new ManualClock(10_000);
    const sentLog: Array<{ groupId: string; idempotencyKey?: string; at: number }> = [];
    const adapter = await createStartedSim(clock, {
      onSend: (groupId, msg) => {
        sentLog.push({
          groupId,
          ...(msg.idempotencyKey !== undefined ? { idempotencyKey: msg.idempotencyKey } : {}),
          at: clock.now(),
        });
        return 'confirm';
      },
    });

    try {
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({
          accountPerMinute: 5,
          groupPerMinute: 3,
          safeMode: false,
        }),
        clock,
      });

      expect(scheduler.getQuotaStatus('g1').accountRemaining).toBe(5);
      expect(scheduler.getQuotaStatus('g1').groupRemaining).toBe(3);

      // Send 3 messages in g1 -> exhausts g1's groupPerMinute (3) and uses 3/5 account quota
      const p1 = scheduler.submitPlan({
        planId: 'plan-g1',
        groupId: 'g1',
        segments: [
          { message: { segments: [{ type: 'text', text: '1' }] } },
          { message: { segments: [{ type: 'text', text: '2' }] } },
          { message: { segments: [{ type: 'text', text: '3' }] } },
        ],
      });
      const r1 = await p1.done;
      expect(r1.status).toBe('confirmed');
      expect(r1.sentCount).toBe(3);
      expect(r1.segments.map((s) => s.idempotencyKey)).toEqual([
        'plan-g1:0',
        'plan-g1:1',
        'plan-g1:2',
      ]);

      const qAfterG1 = scheduler.getQuotaStatus('g1');
      expect(qAfterG1.groupRemaining).toBe(0);
      expect(qAfterG1.accountRemaining).toBe(2);

      // 4th message in g1 with waitForQuota=false is rejected locally by groupPerMinute
      const g1Overflow = await scheduler.submitPlan({
        groupId: 'g1',
        waitForQuota: false,
        segments: [{ message: { segments: [{ type: 'text', text: '4' }] } }],
      }).done;
      expect(g1Overflow.status).toBe('rejected');
      expect(g1Overflow.failureReason).toBe('rate_limited');
      expect(scheduler.getQuotaStatus('g1').paused).toBe(false);

      // g2 still has groupRemaining=3, and shares the remaining 2 account slots!
      const p2 = scheduler.submitPlan({
        planId: 'plan-g2',
        groupId: 'g2',
        waitForQuota: false,
        segments: [
          { message: { segments: [{ type: 'text', text: 'a' }] } },
          { message: { segments: [{ type: 'text', text: 'b' }] } },
        ],
      });
      const r2 = await p2.done;
      expect(r2.status).toBe('confirmed');
      expect(scheduler.getQuotaStatus('g2').accountRemaining).toBe(0);
      expect(scheduler.getQuotaStatus('g2').groupRemaining).toBe(1);

      // Next message in g3 waits for the 60s sliding window when waitForQuota=true
      const p3 = scheduler.submitPlan({
        planId: 'plan-g3',
        groupId: 'g3',
        staleAfterMs: 120_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'wait-slot' }] } }],
      });
      await clock.flush();
      expect(sentLog).toHaveLength(5);

      await clock.advanceBy(60_001);
      const r3 = await p3.done;
      expect(r3.status).toBe('confirmed');
      expect(sentLog).toHaveLength(6);

      // Safe mode uses strictly lower account-level quota
      const safeScheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({
          accountPerMinute: 10,
          groupPerMinute: 10,
          safeMode: true, // 40% -> 4/min
        }),
        clock,
      });
      expect(safeScheduler.getEffectiveAccountPerMinute()).toBe(4);
      expect(safeScheduler.getQuotaStatus('g1').accountEffectiveLimit).toBe(4);
    } finally {
      await adapter.stop();
    }
  });

  it('rejects immediately without sleeping or retrying when passive-only credential is missing, expired, or depleted', async () => {
    const clock = new ManualClock(50_000);
    let sendCalls = 0;
    const adapter = await createStartedSim(clock, {
      sendPolicy: { mode: 'passive-only', passiveToken: null },
      onSend: () => {
        sendCalls += 1;
        return 'confirm';
      },
    });

    try {
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig(),
        clock,
      });

      // 1) Missing passive token -> immediate rejection without waiting for delayMs or retrying
      const missingRes = await scheduler.submitPlan({
        groupId: 'g-qq',
        segments: [{ message: { segments: [{ type: 'text', text: 'hi' }] }, delayMs: 2000 }],
      }).done;
      expect(missingRes.status).toBe('rejected');
      expect(missingRes.failureReason).toBe('invalid_passive_token');
      expect(clock.now()).toBe(50_000);
      expect(sendCalls).toBe(0);
      expect(scheduler.getQuotaStatus('g-qq').credentialValid).toBe(false);

      // 2) Expired token -> immediate rejection
      adapter.setSendPolicy('g-qq', {
        mode: 'passive-only',
        passiveToken: { token: 'expired-tok', expiresAt: 49_000, remainingUses: 5 },
      });
      const expiredRes = await scheduler.submitPlan({
        groupId: 'g-qq',
        segments: [{ message: { segments: [{ type: 'text', text: 'hi' }] } }],
      }).done;
      expect(expiredRes.status).toBe('rejected');
      expect(expiredRes.failureReason).toBe('invalid_passive_token');
      expect(sendCalls).toBe(0);

      // 3) Token with remainingUses=1 sends 1st segment and rejects 2nd segment immediately
      adapter.setSendPolicy('g-qq', {
        mode: 'passive-only',
        passiveToken: { token: 'tok-once', expiresAt: 100_000, remainingUses: 1 },
      });
      const twoSegRes = await scheduler.submitPlan({
        groupId: 'g-qq',
        segments: [
          { message: { segments: [{ type: 'text', text: 'seg-1' }] } },
          { message: { segments: [{ type: 'text', text: 'seg-2' }] } },
        ],
      }).done;
      expect(twoSegRes.status).toBe('partial');
      expect(twoSegRes.sentCount).toBe(1);
      expect(twoSegRes.segments[0]?.status).toBe('confirmed');
      expect(twoSegRes.segments[1]?.status).toBe('rejected');
      expect(twoSegRes.failureReason).toBe('invalid_passive_token');
      expect(sendCalls).toBe(1);
    } finally {
      await adapter.stop();
    }
  });

  it('pauses on rate_limited / risk_control signals and evicts stale queued plans while recovering after pause', async () => {
    const clock = new ManualClock(1_000);
    const seenMessages: OutgoingMessage[] = [];
    const adapter = await createStartedSim(clock, {
      onSend: (_groupId, msg) => {
        seenMessages.push(msg);
        return 'confirm';
      },
    });

    try {
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({
          pauseOnRateLimitMs: 10_000,
        }),
        clock,
      });

      // Queue a stale-candidate plan on g2 waiting on a 500ms typing delay (expiresAt = 5_000)
      const staleCandidate = scheduler.submitPlan({
        planId: 'plan-stale',
        groupId: 'g2',
        staleAfterMs: 4_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'queued-g2' }] }, delayMs: 500 }],
      });

      // Also queue a long-lived plan on g3 that survives a 10s pause (expiresAt = 30_000)
      const durablePlan = scheduler.submitPlan({
        planId: 'plan-durable',
        groupId: 'g3',
        staleAfterMs: 30_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'queued-g3' }] }, delayMs: 500 }],
      });

      // Trigger rate_limited rejection on g1 at t=1_000 -> pauses until 11_000 and evicts plan-stale (5_000 <= 11_000)
      adapter.queueSendOutcome(
        new RejectedError({
          reason: 'rate_limited',
          retryable: true,
          message: 'QQ rate limit hit',
        }),
      );
      const triggerResult = await scheduler.submitPlan({
        planId: 'plan-trigger',
        groupId: 'g1',
        segments: [{ message: { segments: [{ type: 'text', text: 'hit-limit' }] } }],
      }).done;

      expect(triggerResult.status).toBe('rejected');
      expect(triggerResult.failureReason).toBe('rate_limited');
      expect(scheduler.getQuotaStatus('g1').paused).toBe(true);
      expect(scheduler.getQuotaStatus('g1').pauseRemainingMs).toBe(10_000);

      const staleResult = await staleCandidate.done;
      expect(staleResult.status).toBe('discarded_stale');
      expect(staleResult.sentCount).toBe(0);

      // Submitting a short-TTL plan during pause is immediately discarded without hitting adapter
      const duringPause = await scheduler.submitPlan({
        groupId: 'g1',
        staleAfterMs: 5_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'during-pause' }] } }],
      }).done;
      expect(duringPause.status).toBe('discarded_stale');
      expect(seenMessages).toHaveLength(0);

      // Advance past pause -> durablePlan wakes up and sends cleanly
      await clock.advanceBy(10_000);
      const durableResult = await durablePlan.done;
      expect(durableResult.status).toBe('confirmed');
      expect(seenMessages.map((m) => m.idempotencyKey)).toEqual(['plan-durable:0']);
      expect(scheduler.getQuotaStatus('g1').paused).toBe(false);
    } finally {
      await adapter.stop();
    }
  });

  it('supports cancellation with partial sent counts and never retries UnknownOutcomeError while keeping stable idempotency keys', async () => {
    const clock = new ManualClock(1_000);
    const seenKeys: string[] = [];
    let attemptCount = 0;

    const adapter = await createStartedSim(clock, {
      onSend: (_groupId, msg) => {
        attemptCount += 1;
        if (msg.idempotencyKey !== undefined) {
          seenKeys.push(msg.idempotencyKey);
        }
        return 'confirm';
      },
    });

    try {
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig(),
        clock,
      });

      // 1) UnknownOutcomeError must NEVER be retried
      adapter.queueSendOutcome(
        new UnknownOutcomeError({ reason: 'socket_reset', message: 'disconnected mid-write' }),
      );
      const unknownRes = await scheduler.submitPlan({
        planId: 'plan-unknown',
        groupId: 'g1',
        maxRetryableRejections: 3,
        segments: [
          { message: { segments: [{ type: 'text', text: 'uncertain' }] } },
          { message: { segments: [{ type: 'text', text: 'should-not-send' }] } },
        ],
      }).done;
      expect(unknownRes.status).toBe('unknown');
      expect(unknownRes.segments[0]?.status).toBe('unknown');
      expect(unknownRes.segments[1]).toEqual({
        index: 1,
        status: 'skipped',
        idempotencyKey: 'plan-unknown:1',
        skipReason: 'aborted_after_previous_failure',
      });
      expect(attemptCount).toBe(0); // SimAdapter throws queued outcome before calling onSend hook

      // 2) Cancel mid-plan after segment 0 sends and while segment 1 is sleeping
      const cancelHandle = scheduler.submitPlan({
        planId: 'plan-cancel',
        groupId: 'g1',
        segments: [
          { message: { segments: [{ type: 'text', text: 'seg-0' }] } },
          { message: { segments: [{ type: 'text', text: 'seg-1' }] }, delayMs: 2000 },
        ],
      });
      await clock.advanceBy(500);
      expect(scheduler.cancelPlan(cancelHandle.planId)).toBe(true);
      const cancelledRes = await cancelHandle.done;
      expect(cancelledRes.status).toBe('cancelled');
      expect(cancelledRes.sentCount).toBe(1);
      expect(cancelledRes.segments[0]?.status).toBe('confirmed');
      expect(cancelledRes.segments[1]?.status).toBe('skipped');

      // 3) Retryable non-rate-limit RejectedError preserves exact same idempotencyKey on retry
      let callsForRetry = 0;
      const customAdapter = {
        platform: 'onebot11' as const,
        selfUserId: 'bot-1',
        sendGroupMessage: (_groupId: string, msg: OutgoingMessage) => {
          callsForRetry += 1;
          if (msg.idempotencyKey !== undefined) {
            seenKeys.push(msg.idempotencyKey);
          }
          if (callsForRetry === 1) {
            return Promise.reject(
              new RejectedError({
                reason: 'other',
                retryable: true,
                message: 'transient gateway glitch',
              }),
            );
          }
          return Promise.resolve({
            status: 'confirmed' as const,
            messageId: 'confirmed-retry-1',
            timestamp: clock.now(),
          });
        },
      };

      const retryScheduler = new SendScheduler({
        adapter: customAdapter,
        config: makeSendConfig(),
        clock,
      });
      const retryHandle = retryScheduler.submitPlan({
        planId: 'plan-retry',
        groupId: 'g1',
        maxRetryableRejections: 1,
        retryDelayMs: 300,
        segments: [
          {
            message: {
              segments: [{ type: 'text', text: 'hello' }],
              idempotencyKey: 'stable-custom-key-0',
            },
          },
        ],
      });

      await clock.advanceBy(300);
      const retryRes = await retryHandle.done;
      expect(retryRes.status).toBe('confirmed');
      expect(callsForRetry).toBe(2);
      expect(seenKeys.filter((k) => k === 'stable-custom-key-0')).toHaveLength(2);
    } finally {
      await adapter.stop();
    }
  });

  it('b41.26 regressions: retry re-checks expiry, global pause, quota limits, cancellation/stop, credential expiry, and exact window boundaries', async () => {
    // Case A: plan expires before retry delay elapses -> discarded_stale, only 1 send call
    {
      const clock = new ManualClock(0);
      const calls: number[] = [];
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: () => {
          calls.push(clock.now());
          if (calls.length === 1) {
            return Promise.reject(
              new RejectedError({ reason: 'other', retryable: true, message: 'transient' }),
            );
          }
          return Promise.resolve({ status: 'confirmed' as const, messageId: 'm2' });
        },
      };
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ accountPerMinute: 2, groupPerMinute: 2 }),
        clock,
      });
      const handle = scheduler.submitPlan({
        groupId: 'g1',
        staleAfterMs: 2_000,
        retryDelayMs: 5_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'hi' }] } }],
      });
      await clock.advanceBy(5_000);
      const res = await handle.done;
      expect(res.status).toBe('discarded_stale');
      expect(res.failureReason).toBe('expired');
      expect(calls).toEqual([0]);
    }

    // Case B: another group triggers 60s pause while g1 is waiting to retry -> g1 waits until pause ends at t=60_000
    {
      const clock = new ManualClock(0);
      const calls: Array<{ groupId: string; at: number }> = [];
      let g1Count = 0;
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: (groupId: string) => {
          calls.push({ groupId, at: clock.now() });
          if (groupId === 'g1') {
            g1Count += 1;
            if (g1Count === 1) {
              return Promise.reject(
                new RejectedError({ reason: 'other', retryable: true, message: 'transient' }),
              );
            }
          }
          if (groupId === 'g2') {
            return Promise.reject(
              new RejectedError({
                reason: 'rate_limited',
                retryable: true,
                retryAfterMs: 60_000,
                message: 'slow down',
              }),
            );
          }
          return Promise.resolve({ status: 'confirmed' as const, messageId: `ok-${g1Count}` });
        },
      };
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ accountPerMinute: 5, groupPerMinute: 5 }),
        clock,
      });
      const h1 = scheduler.submitPlan({
        groupId: 'g1',
        staleAfterMs: 600_000,
        retryDelayMs: 5_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'one' }] } }],
      });
      await clock.flush();
      const h2 = scheduler.submitPlan({
        groupId: 'g2',
        staleAfterMs: 600_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'two' }] } }],
      });
      await h2.done;

      // Advance past g1's 5s retryDelayMs -> still inside 60s pause, MUST NOT send at t=5000
      await clock.advanceBy(5_000);
      expect(calls).toEqual([
        { groupId: 'g1', at: 0 },
        { groupId: 'g2', at: 0 },
      ]);

      // Advance to t=60_000 -> pause ends and g1 retry sends cleanly
      await clock.advanceBy(55_000);
      const res1 = await h1.done;
      expect(res1.status).toBe('confirmed');
      expect(calls).toEqual([
        { groupId: 'g1', at: 0 },
        { groupId: 'g2', at: 0 },
        { groupId: 'g1', at: 60_000 },
      ]);
    }

    // Case C: rejected attempt consumes quota slot and retry re-checks account/group caps (never exceeds)
    {
      const clock = new ManualClock(0);
      const calls: Array<{ groupId: string; at: number }> = [];
      let g1Count = 0;
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: (groupId: string) => {
          calls.push({ groupId, at: clock.now() });
          if (groupId === 'g1') {
            g1Count += 1;
            if (g1Count === 1) {
              return Promise.reject(
                new RejectedError({ reason: 'other', retryable: true, message: 'transient' }),
              );
            }
          }
          return Promise.resolve({ status: 'confirmed' as const, messageId: `m-${calls.length}` });
        },
      };
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ accountPerMinute: 2, groupPerMinute: 2 }),
        clock,
      });

      // g1 uses 1/2 account quota at t=0 and enters 500ms retry sleep
      const h1 = scheduler.submitPlan({
        groupId: 'g1',
        staleAfterMs: 120_000,
        retryDelayMs: 500,
        segments: [{ message: { segments: [{ type: 'text', text: 'g1' }] } }],
      });
      await clock.flush();

      // g2 takes the 2/2 account slot at t=0
      const r2 = await scheduler.submitPlan({
        groupId: 'g2',
        segments: [{ message: { segments: [{ type: 'text', text: 'g2' }] } }],
      }).done;
      expect(r2.status).toBe('confirmed');
      expect(scheduler.getQuotaStatus('g1').accountRemaining).toBe(0);

      // At t=500, g1 retry wakes up -> account cap (2) is full, so it MUST NOT send at t=500!
      await clock.advanceBy(500);
      expect(calls).toHaveLength(2);

      // At t=60_000 (exact window boundary), t=0 slot expires and g1 retry succeeds
      await clock.advanceBy(59_500);
      const r1 = await h1.done;
      expect(r1.status).toBe('confirmed');
      expect(calls).toEqual([
        { groupId: 'g1', at: 0 },
        { groupId: 'g2', at: 0 },
        { groupId: 'g1', at: 60_000 },
      ]);
    }

    // Additional checks: cancel during retry, stop during retry, credential expired before retry, exact 60s boundary
    {
      const clock = new ManualClock(1_000);
      let calls = 0;
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        getSendPolicy: () => ({
          mode: 'passive-only' as const,
          passiveToken: { token: 'tok', expiresAt: 1_500, remainingUses: 2 },
        }),
        sendGroupMessage: () => {
          calls += 1;
          return Promise.reject(
            new RejectedError({ reason: 'other', retryable: true, message: 'transient' }),
          );
        },
      };

      // 1) Credential expires during retryDelayMs (t=1000 -> t=2000 > expiresAt=1500)
      const credScheduler = new SendScheduler({ adapter, config: makeSendConfig(), clock });
      const credHandle = credScheduler.submitPlan({
        groupId: 'g-cred',
        staleAfterMs: 30_000,
        retryDelayMs: 1_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'hi' }] } }],
      });
      await clock.advanceBy(1_000);
      const credRes = await credHandle.done;
      expect(credRes.status).toBe('rejected');
      expect(credRes.failureReason).toBe('invalid_passive_token');
      expect(calls).toBe(1);

      // 2) Cancel during retry sleep
      const freeAdapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: () => {
          calls += 1;
          return Promise.reject(
            new RejectedError({ reason: 'other', retryable: true, message: 'transient' }),
          );
        },
      };
      const cancelScheduler = new SendScheduler({
        adapter: freeAdapter,
        config: makeSendConfig(),
        clock,
      });
      const cancelHandle = cancelScheduler.submitPlan({
        groupId: 'g-c',
        staleAfterMs: 30_000,
        retryDelayMs: 5_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'hi' }] } }],
      });
      await clock.advanceBy(1_000);
      expect(cancelScheduler.cancelPlan(cancelHandle.planId)).toBe(true);
      const cancelled = await cancelHandle.done;
      expect(cancelled.status).toBe('cancelled');
      expect(calls).toBe(2);

      // 3) Scheduler stop() during retry sleep
      const stopHandle = cancelScheduler.submitPlan({
        groupId: 'g-s',
        staleAfterMs: 30_000,
        retryDelayMs: 5_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'hi' }] } }],
      });
      await clock.advanceBy(1_000);
      cancelScheduler.stop();
      const stopped = await stopHandle.done;
      expect(stopped.status).toBe('cancelled');
      expect(calls).toBe(3);

      // 4) Retry firing at exact 60_000ms quota window boundary frees the t=0 slot cleanly
      const boundaryClock = new ManualClock(0);
      let boundaryCalls = 0;
      const boundaryAdapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: () => {
          boundaryCalls += 1;
          if (boundaryCalls === 1) {
            return Promise.reject(
              new RejectedError({ reason: 'other', retryable: true, message: 'transient' }),
            );
          }
          return Promise.resolve({ status: 'confirmed' as const, messageId: 'boundary-ok' });
        },
      };
      const boundaryScheduler = new SendScheduler({
        adapter: boundaryAdapter,
        config: makeSendConfig({ accountPerMinute: 1, groupPerMinute: 1 }),
        clock: boundaryClock,
      });
      const boundaryHandle = boundaryScheduler.submitPlan({
        groupId: 'g-b',
        staleAfterMs: 120_000,
        retryDelayMs: 60_000,
        waitForQuota: false, // Must succeed WITHOUT needing extra wait if exact boundary frees slot!
        segments: [{ message: { segments: [{ type: 'text', text: 'exact' }] } }],
      });
      await boundaryClock.advanceBy(60_000);
      const boundaryRes = await boundaryHandle.done;
      expect(boundaryRes.status).toBe('confirmed');
      expect(boundaryCalls).toBe(2);
    }
  });

  it('b41.31 regressions: validates plan after quota sleep, times out hung acks via ackTimeoutMs, and detaches on abandonPlan', async () => {
    // 1) validatePlan re-checks after sleeping on account quota and aborts without sending
    {
      const clock = new ManualClock(0);
      const sent: string[] = [];
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: (groupId: string, msg: OutgoingMessage) => {
          sent.push(`${groupId}:${JSON.stringify(msg.segments)}`);
          return Promise.resolve({ status: 'confirmed' as const, messageId: `m-${sent.length}` });
        },
      };
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ accountPerMinute: 1, groupPerMinute: 5 }),
        clock,
      });

      await scheduler.submitPlan({
        groupId: 'g-a',
        segments: [{ message: { segments: [{ type: 'text', text: 'occupy' }] } }],
      }).done;
      expect(sent).toHaveLength(1);

      let valid = true;
      const handleB = scheduler.submitPlan({
        groupId: 'g-b',
        staleAfterMs: 120_000,
        validatePlan: () => valid,
        segments: [{ message: { segments: [{ type: 'text', text: 'stale-in-queue' }] } }],
      });
      await clock.flush();

      // Invalidate while sleeping on quota recovery
      valid = false;
      await clock.advanceBy(60_000);
      const resB = await handleB.done;
      expect(resB.status).toBe('cancelled');
      expect(resB.sentCount).toBe(0);
      expect(sent).toHaveLength(1);
    }

    // 2) Hung adapter ack times out after ackTimeoutMs -> unknown, releases group queue, routes late ack
    {
      const clock = new ManualClock(0);
      const ack1 = Promise.withResolvers<{ status: 'confirmed'; messageId: string }>();
      const lateEvents: unknown[] = [];
      let callCount = 0;
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: () => {
          callCount += 1;
          if (callCount === 1) {
            return ack1.promise;
          }
          return Promise.resolve({ status: 'confirmed' as const, messageId: 'second-ok' });
        },
      };
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ ackTimeoutMs: 500 }),
        clock,
      });

      const h1 = scheduler.submitPlan({
        planId: 'hung-1',
        groupId: 'g-1',
        staleAfterMs: 10_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'first' }] } }],
        onLateSegmentSettlement: (settlement) => {
          lateEvents.push(settlement);
        },
      });
      const h2 = scheduler.submitPlan({
        planId: 'next-2',
        groupId: 'g-1',
        staleAfterMs: 10_000,
        segments: [{ message: { segments: [{ type: 'text', text: 'second' }] } }],
      });

      await clock.advanceBy(500);
      const r1 = await h1.done;
      expect(r1.status).toBe('unknown');
      expect(r1.failureReason).toBe('ack_timeout');

      const r2 = await h2.done;
      expect(r2.status).toBe('confirmed');
      expect(r2.sentCount).toBe(1);

      ack1.resolve({ status: 'confirmed', messageId: 'late-real-1' });
      await clock.flush();
      expect(lateEvents).toHaveLength(1);
      expect(lateEvents[0]).toMatchObject({
        planId: 'hung-1',
        status: 'confirmed',
        messageId: 'late-real-1',
      });
    }

    // 3) abandonPlan detaches in-flight send immediately with 0 pending clock timers
    {
      const clock = new ManualClock(0);
      const hung = Promise.withResolvers<{ status: 'confirmed'; messageId: string }>();
      const adapter = {
        platform: 'sim' as const,
        selfUserId: 'bot',
        sendGroupMessage: () => hung.promise,
      };
      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ ackTimeoutMs: 15_000 }),
        clock,
      });
      const handle = scheduler.submitPlan({
        groupId: 'g-abandon',
        segments: [{ message: { segments: [{ type: 'text', text: 'hang' }] } }],
      });
      await clock.flush();
      expect(clock.pendingCount).toBe(1);
      expect(handle.abandon('turn_timeout')).toBe(true);
      const res = await handle.done;
      expect(res.status).toBe('unknown');
      expect(res.failureReason).toBe('turn_timeout');
      expect(clock.pendingCount).toBe(0);
      hung.resolve({ status: 'confirmed', messageId: 'ignored' });
      await clock.flush();
    }
  });

  it('m5.3 additions: retries UnknownOutcomeError ONLY when retryable=true, preserves idempotencyKey even when remainingUses=0 on bound retry, and passes SendPlanInput.passiveToken', async () => {
    const clock = new ManualClock(10_000);
    const seenKeys: string[] = [];
    const seenPolicies: Array<{ passiveToken?: string; idempotencyKey?: string }> = [];
    const boundKeys = new Set<string>();
    let remainingUses = 1;
    let attempt = 0;

    const adapter = {
      platform: 'qqbot' as const,
      selfUserId: 'bot-qq',
      getSendPolicy: (
        _groupId: string,
        context?: { readonly passiveToken?: string; readonly idempotencyKey?: string },
      ) => {
        seenPolicies.push({
          ...(context?.passiveToken !== undefined ? { passiveToken: context.passiveToken } : {}),
          ...(context?.idempotencyKey !== undefined
            ? { idempotencyKey: context.idempotencyKey }
            : {}),
        });
        if (context?.idempotencyKey !== undefined && boundKeys.has(context.idempotencyKey)) {
          return {
            mode: 'passive-only' as const,
            passiveToken: { token: 'MSG_TRIG_1', expiresAt: 100_000, remainingUses: 1 },
          };
        }
        return {
          mode: 'passive-only' as const,
          passiveToken:
            remainingUses > 0 && context?.passiveToken === 'MSG_TRIG_1'
              ? { token: 'MSG_TRIG_1', expiresAt: 100_000, remainingUses }
              : null,
        };
      },
      sendGroupMessage: (_groupId: string, msg: OutgoingMessage) => {
        attempt += 1;
        if (msg.idempotencyKey !== undefined) {
          seenKeys.push(msg.idempotencyKey);
          boundKeys.add(msg.idempotencyKey);
        }
        if (attempt === 1) {
          remainingUses = 0; // consumed last slot on attempt 1
          return Promise.reject(
            new UnknownOutcomeError({
              reason: 'timeout_or_disconnect',
              retryable: true,
              message: '504 timeout',
            }),
          );
        }
        return Promise.resolve({
          status: 'confirmed' as const,
          messageId: 'dedup:MSG_TRIG_1:1',
          timestamp: clock.now(),
        });
      },
    };

    const scheduler = new SendScheduler({
      adapter,
      config: makeSendConfig(),
      clock,
    });

    // 1) Retryable UnknownOutcomeError retries once with exact same idempotencyKey even after remainingUses=0
    const handle = scheduler.submitPlan({
      planId: 'qq-retry-unknown',
      groupId: 'G1',
      passiveToken: 'MSG_TRIG_1',
      retryDelayMs: 200,
      segments: [{ message: { segments: [{ type: 'text', text: 'hello' }] } }],
    });
    await clock.advanceBy(200);
    const res = await handle.done;
    expect(res.status).toBe('confirmed');
    expect(attempt).toBe(2);
    expect(seenKeys).toEqual(['qq-retry-unknown:0', 'qq-retry-unknown:0']);
    expect(seenPolicies.some((p) => p.passiveToken === 'MSG_TRIG_1')).toBe(true);

    // 2) Non-retryable UnknownOutcomeError (default retryable=false, e.g. 304023 pending audit) NEVER retries or pauses
    let auditCalls = 0;
    const auditScheduler = new SendScheduler({
      adapter: {
        platform: 'qqbot',
        selfUserId: 'bot-qq',
        sendGroupMessage: () => {
          auditCalls += 1;
          return Promise.reject(
            new UnknownOutcomeError({ reason: 'pending_manual_audit', message: '304023' }),
          );
        },
      },
      config: makeSendConfig({ pauseOnRateLimitMs: 30_000 }),
      clock,
    });
    const auditRes = await auditScheduler.submitPlan({
      groupId: 'G1',
      maxUnknownRetries: 3,
      segments: [{ message: { segments: [{ type: 'text', text: 'audit' }] } }],
    }).done;
    expect(auditRes.status).toBe('unknown');
    expect(auditRes.failureReason).toBe('pending_manual_audit');
    expect(auditCalls).toBe(1);
    expect(auditScheduler.getQuotaStatus('G1').paused).toBe(false);
  });

  it('b41.65 final: enforces global send.dailyMaxMessages (default 4096) across concurrent groups without overshoot, counts split segments & unknown outcomes, refunds capability_unsupported, and resets next day', async () => {
    const defaults = createDefaultSendConfig() as unknown as Record<string, unknown>;
    expect(defaults['dailyMaxMessages']).toBe(4096);

    const { SqliteStore } = await import('../../src/store/index.js');
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(new Date('2026-12-07T12:00:00+08:00').getTime());
    let dispatched = 0;

    try {
      const adapter = {
        platform: 'qqbot' as const,
        selfUserId: 'bot-qq',
        sendGroupMessage: () => {
          dispatched += 1;
          if (dispatched === 3) {
            return Promise.reject(
              new UnknownOutcomeError({ reason: 'timeout_or_disconnect', message: 'net drop' }),
            );
          }
          return Promise.resolve({
            status: 'confirmed' as const,
            messageId: `sent-${dispatched}`,
            timestamp: clock.now(),
          });
        },
      };

      const sendMod = await import('../../src/core/send.js');
      const DailySendLedgerCtor = (sendMod as Record<string, unknown>)['DailySendLedger'] as
        | (new (opts: {
            store?: InstanceType<typeof SqliteStore>;
            limit: number;
            dayResetOffsetMinutes?: number;
            clock?: ManualClock;
            onExhausted?: (ev: { dayKey: string; sentCount: number; limit: number }) => void;
          }) => {
            getStatus(): Promise<{
              dayKey: string;
              sentCount: number;
              limit: number;
              exhausted: boolean;
            }>;
          })
        | undefined;
      expect(DailySendLedgerCtor).toBeDefined();

      const exhaustedEvents: Array<{ dayKey: string; sentCount: number; limit: number }> = [];
      const ledger = new DailySendLedgerCtor!({
        store,
        limit: 4,
        dayResetOffsetMinutes: 480,
        clock,
        onExhausted: (ev) => exhaustedEvents.push(ev),
      });

      const scheduler = new SendScheduler({
        adapter,
        config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
        clock,
        ...({ dailySendLedger: ledger } as Record<string, unknown>),
      });

      // 1) Split 2 segments -> consumes 2 slots (2/4)
      const splitRes = await scheduler.submitPlan({
        groupId: 'G1',
        segments: [
          { message: { segments: [{ type: 'text', text: 'seg-1' }] } },
          { message: { segments: [{ type: 'text', text: 'seg-2' }] } },
        ],
      }).done;
      expect(splitRes.status).toBe('confirmed');
      expect((await ledger.getStatus()).sentCount).toBe(2);

      // 2) Unknown outcome STILL counts (3/4)
      const unkRes = await scheduler.submitPlan({
        groupId: 'G2',
        maxUnknownRetries: 0,
        segments: [{ message: { segments: [{ type: 'text', text: 'unk-3' }] } }],
      }).done;
      expect(unkRes.status).toBe('unknown');
      expect((await ledger.getStatus()).sentCount).toBe(3);

      // 3) Concurrent groups racing for the last 1 slot (4/4) MUST NOT overshoot 4!
      const [c1, c2, c3] = await Promise.all([
        scheduler.submitPlan({
          groupId: 'G1',
          segments: [{ message: { segments: [{ type: 'text', text: 'race-1' }] } }],
        }).done,
        scheduler.submitPlan({
          groupId: 'G2',
          segments: [{ message: { segments: [{ type: 'text', text: 'race-2' }] } }],
        }).done,
        scheduler.submitPlan({
          groupId: 'G3',
          segments: [{ message: { segments: [{ type: 'text', text: 'race-3' }] } }],
        }).done,
      ]);
      const confirmedRace = [c1, c2, c3].filter((r) => r.status === 'confirmed');
      const rejectedRace = [c1, c2, c3].filter((r) => r.status === 'rejected');
      expect(confirmedRace).toHaveLength(1);
      expect(rejectedRace).toHaveLength(2);
      expect(dispatched).toBe(4);
      expect((await ledger.getStatus()).sentCount).toBe(4);
      expect((await ledger.getStatus()).exhausted).toBe(true);
      // Exhaustion callback fires once per day
      expect(exhaustedEvents).toHaveLength(1);

      // 4) Survives restart (new DailySendLedger & SendScheduler on same Store)
      const ledgerRestarted = new DailySendLedgerCtor!({
        store,
        limit: 4,
        dayResetOffsetMinutes: 480,
        clock,
      });
      expect((await ledgerRestarted.getStatus()).sentCount).toBe(4);
      expect((await ledgerRestarted.getStatus()).exhausted).toBe(true);

      // 5) Resets next day at dayResetOffsetMinutes (UTC+8 midnight)
      await clock.advanceBy(12 * 3_600_000 + 1_000); // next day 00:00:01+08:00
      expect((await ledgerRestarted.getStatus()).sentCount).toBe(0);
      expect((await ledgerRestarted.getStatus()).exhausted).toBe(false);

      // 6) allowSend=false dry-run (capability_unsupported) does NOT consume the daily counter
      const dryRunScheduler = new SendScheduler({
        adapter: {
          platform: 'qqbot',
          selfUserId: 'bot-qq',
          sendGroupMessage: () =>
            Promise.reject(
              new RejectedError({ reason: 'capability_unsupported', retryable: false }),
            ),
        },
        config: makeSendConfig(),
        clock,
        ...({ dailySendLedger: ledgerRestarted } as Record<string, unknown>),
      });
      const dryRes = await dryRunScheduler.submitPlan({
        groupId: 'G1',
        segments: [{ message: { segments: [{ type: 'text', text: 'dry' }] } }],
      }).done;
      expect(dryRes.status).toBe('rejected');
      expect((await ledgerRestarted.getStatus()).sentCount).toBe(0);
    } finally {
      await store.close();
    }
  });

  it('b41.66 item 1: refunds all definite RejectedError failures (including retryable retries, rate_limited, risk_control, muted, etc.), retains unknown/ack_timeout counts, and never overshoots or goes negative', async () => {
    const { SqliteStore } = await import('../../src/store/index.js');
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(new Date('2026-12-08T12:00:00+08:00').getTime());

    try {
      const ledger = new DailySendLedger({
        store,
        limit: 2,
        dayResetOffsetMinutes: 480,
        clock,
      });

      // Case A: retryable RejectedError once, then confirmed on retry -> counts as 1 (not 2)
      let retryCaseCalls = 0;
      const retryScheduler = new SendScheduler({
        adapter: {
          platform: 'qqbot',
          selfUserId: 'bot-qq',
          sendGroupMessage: () => {
            retryCaseCalls += 1;
            if (retryCaseCalls === 2) {
              return Promise.reject(
                new RejectedError({ reason: 'other', retryable: true, message: 'transient 5xx' }),
              );
            }
            return Promise.resolve({
              status: 'confirmed' as const,
              messageId: `ok-${retryCaseCalls}`,
              timestamp: clock.now(),
            });
          },
        },
        config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
        clock,
        dailySendLedger: ledger,
      });

      // Pre-consume 1 slot so only 1 slot remains (1/2)
      const firstConfirmed = await retryScheduler.submitPlan({
        groupId: 'G1',
        segments: [{ message: { segments: [{ type: 'text', text: 'first' }] } }],
      }).done;
      expect(firstConfirmed.status).toBe('confirmed');
      expect((await ledger.getStatus()).sentCount).toBe(1);

      // Now only 1 slot remains; retryable rejection + retry MUST refund attempt 1 and succeed on attempt 2 (2/2 total)
      const retryHandle = retryScheduler.submitPlan({
        groupId: 'G1',
        maxRetryableRejections: 1,
        retryDelayMs: 100,
        segments: [{ message: { segments: [{ type: 'text', text: 'retry-ok' }] } }],
      });
      await clock.advanceBy(100);
      const retryRes = await retryHandle.done;
      expect(retryRes.status).toBe('confirmed');
      expect(retryCaseCalls).toBe(3); // 1st confirmed + 1 rejected + 1 retried confirmed
      expect((await ledger.getStatus()).sentCount).toBe(2);

      // Case B: fresh day, definite rejections (rate_limited, risk_control, muted, invalid_message) all refund to 0
      await clock.advanceBy(24 * 3_600_000);
      expect((await ledger.getStatus()).sentCount).toBe(0);

      const rejectionReasons = [
        'rate_limited',
        'risk_control',
        'muted',
        'removed',
        'invalid_message',
        'unauthorized',
        'capability_unsupported',
      ] as const;

      for (const reason of rejectionReasons) {
        const rejScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            sendGroupMessage: () =>
              Promise.reject(new RejectedError({ reason, retryable: false, retryAfterMs: 10 })),
          },
          config: makeSendConfig({
            accountPerMinute: 100,
            groupPerMinute: 100,
            pauseOnRateLimitMs: 10,
          }),
          clock,
          dailySendLedger: ledger,
        });
        const r = await rejScheduler.submitPlan({
          groupId: 'G1',
          maxRetryableRejections: 0,
          segments: [{ message: { segments: [{ type: 'text', text: `rej-${reason}` }] } }],
        }).done;
        expect(r.status).toBe('rejected');
        expect((await ledger.getStatus()).sentCount).toBe(0);
      }

      // Calling refundSlot extra times must never go negative
      const dayKey = ledger.getDayKey();
      await ledger.refundSlot(dayKey);
      await ledger.refundSlot(dayKey);
      expect((await ledger.getStatus()).sentCount).toBe(0);

      // Case C: UnknownOutcomeError (1/2) + ack_timeout (2/2) STILL count and block a 3rd send
      const unkScheduler = new SendScheduler({
        adapter: {
          platform: 'qqbot',
          selfUserId: 'bot-qq',
          sendGroupMessage: (_gid, msg) => {
            const txt = msg.segments[0]?.type === 'text' ? msg.segments[0].text : '';
            if (txt === 'unk') {
              return Promise.reject(new UnknownOutcomeError({ reason: 'timeout_or_disconnect' }));
            }
            if (txt === 'hang') {
              return new Promise(() => undefined); // never settles -> ack_timeout
            }
            return Promise.resolve({
              status: 'confirmed' as const,
              messageId: 'should-not-send',
              timestamp: clock.now(),
            });
          },
        },
        config: makeSendConfig({
          accountPerMinute: 100,
          groupPerMinute: 100,
          ackTimeoutMs: 50,
        }),
        clock,
        dailySendLedger: ledger,
      });

      const u1 = await unkScheduler.submitPlan({
        groupId: 'G1',
        maxUnknownRetries: 0,
        segments: [{ message: { segments: [{ type: 'text', text: 'unk' }] } }],
      }).done;
      expect(u1.status).toBe('unknown');
      expect((await ledger.getStatus()).sentCount).toBe(1);

      const u2Handle = unkScheduler.submitPlan({
        groupId: 'G2',
        ackTimeoutMs: 50,
        segments: [{ message: { segments: [{ type: 'text', text: 'hang' }] } }],
      });
      await clock.advanceBy(50);
      const u2 = await u2Handle.done;
      expect(u2.status).toBe('unknown');
      expect((await ledger.getStatus()).sentCount).toBe(2);

      // Limit 2 is now exhausted; 3rd send must be rejected with daily_send_limit without overshoot
      const blocked = await unkScheduler.submitPlan({
        groupId: 'G1',
        segments: [{ message: { segments: [{ type: 'text', text: 'over' }] } }],
      }).done;
      expect(blocked.status).toBe('rejected');
      expect(blocked.failureReason).toBe('daily_send_limit');
      expect((await ledger.getStatus()).sentCount).toBe(2);
    } finally {
      await store.close();
    }
  });

  it('b41.69: computes dayKey directly from wall clock with dayResetOffsetMinutes, keeps today count across restarts, and never deletes any daily_send_counts row', async () => {
    const { SqliteStore } = await import('../../src/store/index.js');
    const store = await SqliteStore.open({ path: ':memory:' });

    try {
      let wallMs = new Date('2026-12-08T12:00:00+08:00').getTime();
      const clock = new ManualClock(wallMs);
      const testClock = {
        now: () => wallMs,
        monotonicNow: () => clock.monotonicNow(),
        sleep: (ms: number, signal?: AbortSignal) => clock.sleep(ms, signal),
      };

      const ledger1 = new DailySendLedger({
        store,
        limit: 3,
        dayResetOffsetMinutes: 480,
        clock: testClock,
      });

      // 1) Consume 2/3 on 2026-12-08, restart, and confirm today's count persists
      expect((await ledger1.tryConsumeSlot()).allowed).toBe(true);
      expect((await ledger1.tryConsumeSlot()).allowed).toBe(true);

      const ledger2 = new DailySendLedger({
        store,
        limit: 3,
        dayResetOffsetMinutes: 480,
        clock: testClock,
      });
      const statusAfterRestart = await ledger2.getStatus();
      expect(statusAfterRestart.dayKey).toBe('2026-12-08');
      expect(statusAfterRestart.sentCount).toBe(2);
      expect(statusAfterRestart.remaining).toBe(1);

      // 2) Erroneous forward clock jump to 2026-12-18 consumes 1 slot, then clock returns to 2026-12-08
      wallMs = new Date('2026-12-18T12:00:00+08:00').getTime();
      expect(ledger2.getDayKey()).toBe('2026-12-18');
      expect((await ledger2.tryConsumeSlot()).allowed).toBe(true);
      expect(await store.getDailySendCount('2026-12-18')).toBe(1);

      wallMs = new Date('2026-12-08T13:00:00+08:00').getTime();
      await clock.advanceBy(25 * 3_600_000); // even after >24h monotonic time
      wallMs += 25 * 3_600_000; // now 2026-12-09 14:00:00+08:00
      expect(ledger2.getDayKey()).toBe('2026-12-09');
      expect((await ledger2.getStatus()).dayKey).toBe('2026-12-09');

      // 3) Plain wall-clock calculation on rollback (uses wall clock + dayResetOffsetMinutes)
      wallMs = new Date('2026-12-08T14:00:00+08:00').getTime();
      expect(ledger2.getDayKey()).toBe('2026-12-08');
      expect((await ledger2.getStatus()).sentCount).toBe(2);

      // Restarted ledger still reads 2026-12-08 (sentCount=2) AND never deleted 2026-12-18 row
      const ledger3 = new DailySendLedger({
        store,
        limit: 3,
        dayResetOffsetMinutes: 480,
        clock: testClock,
      });
      expect((await ledger3.getStatus()).sentCount).toBe(2);
      expect(await store.getDailySendCount('2026-12-08')).toBe(2);
      expect(await store.getDailySendCount('2026-12-18')).toBe(1);
    } finally {
      await store.close();
    }
  });

  it('b41.67: counts multi-submessage segments by deliveredCount, prevents daily/passive overshoot, refunds only unconfirmed tail on partial rejection, preserves conservative unknown handling, handles zero sub-messages, and preserves N=1 behavior', async () => {
    const { SqliteStore } = await import('../../src/store/index.js');
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(new Date('2026-12-09T12:00:00+08:00').getTime());

    try {
      // 1) Multi-submessage upfront daily limit + no overshoot + reconciliation without estimator
      {
        const exhaustedEvents: Array<{ dayKey: string; sentCount: number; limit: number }> = [];
        const ledger = new DailySendLedger({
          store,
          limit: 4,
          dayResetOffsetMinutes: 480,
          clock,
          onExhausted: (ev) => exhaustedEvents.push(ev),
        });

        let sendCalls = 0;
        const estimatorAdapter = {
          platform: 'qqbot' as const,
          selfUserId: 'bot-qq',
          countOutboundSubMessages: (msg: OutgoingMessage) => msg.segments.length,
          sendGroupMessage: (_gid: string, msg: OutgoingMessage) => {
            sendCalls += 1;
            return Promise.resolve({
              status: 'confirmed' as const,
              messageId: `multi-${sendCalls}`,
              timestamp: clock.now(),
              deliveredCount: msg.segments.length,
            });
          },
        };
        const scheduler = new SendScheduler({
          adapter: estimatorAdapter,
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });

        // 1 segment with 3 sub-messages -> counts 3/4
        const r3 = await scheduler.submitPlan({
          groupId: 'G1',
          segments: [
            {
              message: {
                segments: [
                  { type: 'text', text: 'p1' },
                  { type: 'image', url: 'https://cdn.example.com/1.png' },
                  { type: 'text', text: 'p2' },
                ],
              },
            },
          ],
        }).done;
        expect(r3.status).toBe('confirmed');
        expect(r3.sentCount).toBe(1);
        expect(r3.deliveredCount).toBe(3);
        expect(r3.segments[0]?.deliveredCount).toBe(3);
        expect((await ledger.getStatus()).sentCount).toBe(3);
        expect(exhaustedEvents).toHaveLength(0);

        // 1 segment with 2 sub-messages when only 1 slot remains -> MUST reject upfront BEFORE adapter send!
        const rOvershoot = await scheduler.submitPlan({
          groupId: 'G1',
          segments: [
            {
              message: {
                segments: [
                  { type: 'text', text: 'over1' },
                  { type: 'image', url: 'https://cdn.example.com/2.png' },
                ],
              },
            },
          ],
        }).done;
        expect(rOvershoot.status).toBe('rejected');
        expect(rOvershoot.failureReason).toBe('daily_send_limit');
        expect(sendCalls).toBe(1);
        expect((await ledger.getStatus()).sentCount).toBe(3);
        // Must NOT fire exhaustion log early when 1 slot still remains for N=1!
        expect(exhaustedEvents).toHaveLength(0);

        // 1 segment with 1 sub-message still fits in the last 1 slot (N=1 regression)
        const rLast = await scheduler.submitPlan({
          groupId: 'G1',
          segments: [{ message: { segments: [{ type: 'text', text: 'last-1' }] } }],
        }).done;
        expect(rLast.status).toBe('confirmed');
        expect(rLast.sentCount).toBe(1);
        expect(rLast.deliveredCount).toBe(1);
        expect((await ledger.getStatus()).sentCount).toBe(4);
        expect(exhaustedEvents).toHaveLength(1);
      }

      // 2) Next day: partial delivery + RejectedError (non-retryable & retryable) + all-rejected + zero sub-messages
      await clock.advanceBy(24 * 3_600_000);
      {
        const ledger = new DailySendLedger({
          store,
          limit: 10,
          dayResetOffsetMinutes: 480,
          clock,
        });
        expect((await ledger.getStatus()).sentCount).toBe(0);

        // 2a) Non-retryable RejectedError after 2/3 delivered -> refunds only 1, keeps 2
        const partialRejectScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: (msg) => msg.segments.length,
            sendGroupMessage: () =>
              Promise.reject(
                new RejectedError({
                  reason: 'risk_control',
                  retryable: false,
                  message: 'sub 3 blocked',
                  deliveredCount: 2,
                }),
              ),
          },
          config: makeSendConfig({
            accountPerMinute: 100,
            groupPerMinute: 100,
            pauseOnRateLimitMs: 100,
          }),
          clock,
          dailySendLedger: ledger,
        });
        const partialRes = await partialRejectScheduler.submitPlan({
          groupId: 'G1',
          segments: [
            {
              message: {
                segments: [
                  { type: 'text', text: 'a' },
                  { type: 'image', url: 'https://cdn.example.com/a.png' },
                  { type: 'text', text: 'b' },
                ],
              },
            },
          ],
        }).done;
        expect(partialRes.status).toBe('partial');
        expect(partialRes.sentCount).toBe(0);
        expect(partialRes.deliveredCount).toBe(2);
        expect(partialRes.failureReason).toBe('risk_control');
        expect(partialRes.segments[0]).toMatchObject({
          status: 'rejected',
          reason: 'risk_control',
          deliveredCount: 2,
        });
        expect((await ledger.getStatus()).sentCount).toBe(2);
        await clock.advanceBy(100);

        // 2b) Retryable RejectedError after 1/3 delivered, then retry delivers remaining 2 (cumulative=3) -> net +3 (2 -> 5)
        let retryAttempt = 0;
        const retryPartialScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => {
              retryAttempt += 1;
              if (retryAttempt === 1) {
                return Promise.reject(
                  new RejectedError({
                    reason: 'other',
                    retryable: true,
                    message: 'sub 2 transient',
                    deliveredCount: 1,
                  }),
                );
              }
              return Promise.resolve({
                status: 'confirmed' as const,
                messageId: 'retry-3-ok',
                timestamp: clock.now(),
                deliveredCount: 3,
              });
            },
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const retryHandle = retryPartialScheduler.submitPlan({
          groupId: 'G1',
          maxRetryableRejections: 1,
          retryDelayMs: 50,
          segments: [
            {
              message: {
                segments: [
                  { type: 'text', text: '1' },
                  { type: 'image', url: 'https://cdn.example.com/1.png' },
                  { type: 'text', text: '2' },
                ],
              },
            },
          ],
        });
        await clock.advanceBy(50);
        const retryRes = await retryHandle.done;
        expect(retryRes.status).toBe('confirmed');
        expect(retryRes.sentCount).toBe(1);
        expect(retryRes.deliveredCount).toBe(3);
        expect((await ledger.getStatus()).sentCount).toBe(5); // 2 + 3 = 5 (no double counting!)

        // 2c) All rejected (0/3 delivered) -> refunds all 3 (stays 5)
        const allRejectScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () =>
              Promise.reject(
                new RejectedError({
                  reason: 'invalid_message',
                  retryable: false,
                  deliveredCount: 0,
                }),
              ),
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const allRejRes = await allRejectScheduler.submitPlan({
          groupId: 'G1',
          segments: [{ message: { segments: [{ type: 'text', text: 'bad' }] } }],
        }).done;
        expect(allRejRes.status).toBe('rejected');
        expect(allRejRes.deliveredCount).toBe(0);
        expect((await ledger.getStatus()).sentCount).toBe(5);

        // 2d) Zero sub-messages (with & without estimator) consumes 0 slots (stays 5)
        const zeroScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            sendGroupMessage: () =>
              Promise.resolve({
                status: 'confirmed' as const,
                messageId: 'empty-0',
                deliveredCount: 0,
              }),
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const zeroRes = await zeroScheduler.submitPlan({
          groupId: 'G1',
          segments: [{ message: { segments: [] } }],
        }).done;
        expect(zeroRes.status).toBe('confirmed');
        expect(zeroRes.deliveredCount).toBe(0);
        expect((await ledger.getStatus()).sentCount).toBe(5);

        // 2e) UnknownOutcomeError with deliveredCount=1 on N=3 retains 1 confirmed + 1 uncertain = 2 (5 -> 7)
        const partialUnknownScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () =>
              Promise.reject(
                new UnknownOutcomeError({
                  reason: 'pending_manual_audit',
                  retryable: false,
                  deliveredCount: 1,
                }),
              ),
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const unkPartialRes = await partialUnknownScheduler.submitPlan({
          groupId: 'G1',
          maxUnknownRetries: 0,
          segments: [{ message: { segments: [{ type: 'text', text: 'u' }] } }],
        }).done;
        expect(unkPartialRes.status).toBe('partial');
        expect(unkPartialRes.deliveredCount).toBe(1);
        expect(unkPartialRes.segments[0]).toMatchObject({
          status: 'unknown',
          reason: 'pending_manual_audit',
          deliveredCount: 1,
        });
        expect((await ledger.getStatus()).sentCount).toBe(7); // 5 + 2 = 7

        // 2f) ack_timeout on N=3 conservatively keeps all 3 reserved slots (7 -> 10)
        const hungScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => new Promise(() => undefined),
          },
          config: makeSendConfig({
            accountPerMinute: 100,
            groupPerMinute: 100,
            ackTimeoutMs: 50,
          }),
          clock,
          dailySendLedger: ledger,
        });
        const hungHandle = hungScheduler.submitPlan({
          groupId: 'G1',
          ackTimeoutMs: 50,
          segments: [{ message: { segments: [{ type: 'text', text: 'hang-3' }] } }],
        });
        await clock.advanceBy(50);
        const hungRes = await hungHandle.done;
        expect(hungRes.status).toBe('unknown');
        expect(hungRes.failureReason).toBe('ack_timeout');
        expect((await ledger.getStatus()).sentCount).toBe(10);
      }

      // 3) Passive-only remainingUses check for N>1 rejects upfront before adapter call
      {
        let calls = 0;
        const passiveScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: (msg) => msg.segments.length,
            getSendPolicy: () => ({
              mode: 'passive-only',
              passiveToken: { token: 'MSG_P', expiresAt: clock.now() + 60_000, remainingUses: 2 },
            }),
            sendGroupMessage: () => {
              calls += 1;
              return Promise.resolve({ status: 'confirmed' as const, messageId: 'ok' });
            },
          },
          config: makeSendConfig(),
          clock,
        });
        const passiveRej = await passiveScheduler.submitPlan({
          groupId: 'G1',
          passiveToken: 'MSG_P',
          segments: [
            {
              message: {
                segments: [
                  { type: 'text', text: '1' },
                  { type: 'image', url: 'https://cdn.example.com/1.png' },
                  { type: 'text', text: '2' },
                ],
              },
            },
          ],
        }).done;
        expect(passiveRej.status).toBe('rejected');
        expect(passiveRej.failureReason).toBe('invalid_passive_token');
        expect(calls).toBe(0);
      }

      // 4) Adapter without countOutboundSubMessages reconciles extra deliveredCount accurately
      await clock.advanceBy(24 * 3_600_000);
      {
        const ledger = new DailySendLedger({
          store,
          limit: 5,
          dayResetOffsetMinutes: 480,
          clock,
        });
        const noEstimatorScheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            sendGroupMessage: () =>
              Promise.resolve({
                status: 'confirmed' as const,
                messageId: 'no-est-3',
                deliveredCount: 3,
              }),
          },
          config: makeSendConfig(),
          clock,
          dailySendLedger: ledger,
        });
        const res = await noEstimatorScheduler.submitPlan({
          groupId: 'G1',
          segments: [{ message: { segments: [{ type: 'text', text: 'x' }] } }],
        }).done;
        expect(res.status).toBe('confirmed');
        expect(res.deliveredCount).toBe(3);
        expect((await ledger.getStatus()).sentCount).toBe(3);
      }
    } finally {
      await store.close();
    }
  });

  it('b41.67 rework (1): subtracts retained uncertain slots on retry after UnknownOutcomeError so N=3 never double-counts', async () => {
    const { SqliteStore } = await import('../../src/store/index.js');
    const store = await SqliteStore.open({ path: ':memory:' });
    const clock = new ManualClock(new Date('2026-12-09T12:00:00+08:00').getTime());

    try {
      // Case A: limit=3, N=3 -> attempt 1 gets retryable UnknownOutcomeError(deliveredCount=1),
      // keeping 1 confirmed + 1 uncertain = 2 slots; retry MUST reserve only 1 more slot (total=3)
      // instead of hitting daily_send_limit or taking 4 slots.
      {
        const ledger = new DailySendLedger({
          store,
          limit: 3,
          dayResetOffsetMinutes: 480,
          clock,
        });
        let calls = 0;
        const scheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => {
              calls += 1;
              if (calls === 1) {
                return Promise.reject(
                  new UnknownOutcomeError({
                    reason: 'timeout_or_disconnect',
                    retryable: true,
                    deliveredCount: 1,
                  }),
                );
              }
              return Promise.resolve({
                status: 'confirmed' as const,
                messageId: 'retry-unk-ok',
                timestamp: clock.now(),
                deliveredCount: 3,
              });
            },
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const handle = scheduler.submitPlan({
          groupId: 'G1',
          maxUnknownRetries: 1,
          retryDelayMs: 50,
          segments: [
            {
              message: {
                segments: [
                  { type: 'text', text: '1' },
                  { type: 'image', url: 'https://cdn.example.com/1.png' },
                  { type: 'text', text: '2' },
                ],
              },
            },
          ],
        });
        await clock.advanceBy(50);
        const res = await handle.done;
        expect(calls).toBe(2);
        expect(res.status).toBe('confirmed');
        expect(res.deliveredCount).toBe(3);
        expect((await ledger.getStatus()).sentCount).toBe(3);
      }

      // Case B: retryable UnknownOutcomeError without deliveredCount (N=3 retains all 3) followed by
      // confirmed retry MUST also keep total at 3 (not 6).
      await clock.advanceBy(24 * 3_600_000);
      {
        const ledger = new DailySendLedger({
          store,
          limit: 10,
          dayResetOffsetMinutes: 480,
          clock,
        });
        let calls = 0;
        const scheduler = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => {
              calls += 1;
              if (calls === 1) {
                return Promise.reject(
                  new UnknownOutcomeError({
                    reason: 'timeout_or_disconnect',
                    retryable: true,
                  }),
                );
              }
              return Promise.resolve({
                status: 'confirmed' as const,
                messageId: 'retry-unk-undef-ok',
                timestamp: clock.now(),
                deliveredCount: 3,
              });
            },
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const handle = scheduler.submitPlan({
          groupId: 'G1',
          maxUnknownRetries: 1,
          retryDelayMs: 50,
          segments: [{ message: { segments: [{ type: 'text', text: 'x' }] } }],
        });
        await clock.advanceBy(50);
        const res = await handle.done;
        expect(res.status).toBe('confirmed');
        expect(res.deliveredCount).toBe(3);
        expect((await ledger.getStatus()).sentCount).toBe(3);
      }

      // Case C: attempt 1 UnknownOutcomeError(deliveredCount=1) -> attempt 2 RejectedError(deliveredCount=2)
      // resolves the uncertain slot into confirmed #2 and refunds #3 -> net 2 slots.
      // Case D: attempt 1 UnknownOutcomeError(deliveredCount=1) -> attempt 2 UnknownOutcomeError(deliveredCount=1)
      // keeps 1 confirmed + 1 uncertain = 2 slots (not 3).
      // Case E: attempt 1 UnknownOutcomeError(deliveredCount=1) -> attempt 2 RejectedError(deliveredCount=1)
      // refunds only attempt 2's unused slot and keeps 1 confirmed + 1 uncertain = 2 slots.
      await clock.advanceBy(24 * 3_600_000);
      {
        const ledger = new DailySendLedger({
          store,
          limit: 20,
          dayResetOffsetMinutes: 480,
          clock,
        });

        // C
        let callsC = 0;
        const schedC = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => {
              callsC += 1;
              if (callsC === 1) {
                return Promise.reject(
                  new UnknownOutcomeError({
                    reason: 'timeout_or_disconnect',
                    retryable: true,
                    deliveredCount: 1,
                  }),
                );
              }
              return Promise.reject(
                new RejectedError({
                  reason: 'invalid_message',
                  retryable: false,
                  deliveredCount: 2,
                }),
              );
            },
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const handleC = schedC.submitPlan({
          groupId: 'G1',
          maxUnknownRetries: 1,
          retryDelayMs: 50,
          segments: [{ message: { segments: [{ type: 'text', text: 'c' }] } }],
        });
        await clock.advanceBy(50);
        const resC = await handleC.done;
        expect(resC.status).toBe('partial');
        expect(resC.deliveredCount).toBe(2);
        expect((await ledger.getStatus()).sentCount).toBe(2);

        // D
        let callsD = 0;
        const schedD = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => {
              callsD += 1;
              return Promise.reject(
                new UnknownOutcomeError({
                  reason: 'timeout_or_disconnect',
                  retryable: callsD === 1,
                  deliveredCount: 1,
                }),
              );
            },
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const handleD = schedD.submitPlan({
          groupId: 'G1',
          maxUnknownRetries: 1,
          retryDelayMs: 50,
          segments: [{ message: { segments: [{ type: 'text', text: 'd' }] } }],
        });
        await clock.advanceBy(50);
        const resD = await handleD.done;
        expect(resD.status).toBe('partial');
        expect(resD.deliveredCount).toBe(1);
        expect((await ledger.getStatus()).sentCount).toBe(4); // 2 + 2

        // E
        let callsE = 0;
        const schedE = new SendScheduler({
          adapter: {
            platform: 'qqbot',
            selfUserId: 'bot-qq',
            countOutboundSubMessages: () => 3,
            sendGroupMessage: () => {
              callsE += 1;
              if (callsE === 1) {
                return Promise.reject(
                  new UnknownOutcomeError({
                    reason: 'timeout_or_disconnect',
                    retryable: true,
                    deliveredCount: 1,
                  }),
                );
              }
              return Promise.reject(
                new RejectedError({
                  reason: 'other',
                  retryable: false,
                  deliveredCount: 1,
                }),
              );
            },
          },
          config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
          clock,
          dailySendLedger: ledger,
        });
        const handleE = schedE.submitPlan({
          groupId: 'G1',
          maxUnknownRetries: 1,
          retryDelayMs: 50,
          segments: [{ message: { segments: [{ type: 'text', text: 'e' }] } }],
        });
        await clock.advanceBy(50);
        const resE = await handleE.done;
        expect(resE.status).toBe('partial');
        expect(resE.deliveredCount).toBe(2);
        expect(resE.segments[0]?.deliveredCount).toBe(2);
        expect((await ledger.getStatus()).sentCount).toBe(6); // 4 + 2
      }

      // b41.67 rework2 (6 & 7):
      // - non-settled skipped / rejected outcomes include retainedUncertainInSegment in deliveredCount
      // - settled outcome after UnknownOutcomeError does NOT double-count retainedUncertainInSegment
      // - requiredPassiveUses subtracts retainedUncertainInSegment so N>1 unknown retry does not falsely fail invalid_passive_token
      await clock.advanceBy(24 * 3_600_000);
      {
        const ledger = new DailySendLedger({
          store,
          limit: 30,
          dayResetOffsetMinutes: 480,
          clock,
        });

        // F1) N=2, attempt 1 UnknownOutcomeError WITHOUT deliveredCount -> cancelled during retry sleep
        //     Daily ledger keeps 2; skipped segment & plan report deliveredCount=2
        {
          let callsF1 = 0;
          const schedF1 = new SendScheduler({
            adapter: {
              platform: 'qqbot',
              selfUserId: 'bot-qq',
              countOutboundSubMessages: () => 2,
              sendGroupMessage: () => {
                callsF1 += 1;
                return Promise.reject(
                  new UnknownOutcomeError({ reason: 'timeout_or_disconnect', retryable: true }),
                );
              },
            },
            config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
            clock,
            dailySendLedger: ledger,
          });
          const handleF1 = schedF1.submitPlan({
            groupId: 'G1',
            maxUnknownRetries: 1,
            retryDelayMs: 50,
            segments: [{ message: { segments: [{ type: 'text', text: 'f1' }] } }],
          });
          await clock.flush();
          expect(callsF1).toBe(1);
          expect(schedF1.cancelPlan(handleF1.planId)).toBe(true);
          const resF1 = await handleF1.done;
          expect(resF1.status).toBe('cancelled');
          expect(resF1.deliveredCount).toBe(2);
          expect(resF1.segments[0]).toMatchObject({
            status: 'skipped',
            skipReason: 'cancelled',
            deliveredCount: 2,
          });
          expect((await ledger.getStatus()).sentCount).toBe(2);
        }

        // F2) N=2, attempt 1 UnknownOutcomeError WITHOUT deliveredCount -> expired during retry sleep
        //     -> skipped(discarded_stale) with deliveredCount=2, plan.status='partial', daily ledger +2 (=4)
        {
          const schedF2 = new SendScheduler({
            adapter: {
              platform: 'qqbot',
              selfUserId: 'bot-qq',
              countOutboundSubMessages: () => 2,
              sendGroupMessage: () =>
                Promise.reject(
                  new UnknownOutcomeError({ reason: 'timeout_or_disconnect', retryable: true }),
                ),
            },
            config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
            clock,
            dailySendLedger: ledger,
          });
          const handleF2 = schedF2.submitPlan({
            groupId: 'G1',
            maxUnknownRetries: 1,
            retryDelayMs: 50,
            staleAfterMs: 30,
            segments: [{ message: { segments: [{ type: 'text', text: 'f2' }] } }],
          });
          await clock.advanceBy(50);
          const resF2 = await handleF2.done;
          expect(resF2.status).toBe('partial');
          expect(resF2.failureReason).toBe('expired');
          expect(resF2.deliveredCount).toBe(2);
          expect(resF2.segments[0]).toMatchObject({
            status: 'skipped',
            skipReason: 'discarded_stale',
            deliveredCount: 2,
          });
          expect((await ledger.getStatus()).sentCount).toBe(4);
        }

        // F3) N=2, attempt 1 UnknownOutcomeError WITHOUT deliveredCount -> retry gate fails (invalid_passive_token & rate_limited)
        //     -> rejected with deliveredCount=2, daily ledger +2 (=6, +2=8)
        {
          let policyPhase = 0;
          const schedF3 = new SendScheduler({
            adapter: {
              platform: 'qqbot',
              selfUserId: 'bot-qq',
              countOutboundSubMessages: () => 2,
              getSendPolicy: () => {
                policyPhase += 1;
                if (policyPhase <= 2) {
                  return {
                    mode: 'passive-only',
                    passiveToken: {
                      token: 'TOK_EXPIRE',
                      expiresAt: clock.now() + 1_000,
                      remainingUses: 2,
                    },
                  };
                }
                return { mode: 'passive-only', passiveToken: null };
              },
              sendGroupMessage: () =>
                Promise.reject(
                  new UnknownOutcomeError({ reason: 'timeout_or_disconnect', retryable: true }),
                ),
            },
            config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
            clock,
            dailySendLedger: ledger,
          });
          const handleF3 = schedF3.submitPlan({
            groupId: 'G1',
            passiveToken: 'TOK_EXPIRE',
            maxUnknownRetries: 1,
            retryDelayMs: 50,
            segments: [{ message: { segments: [{ type: 'text', text: 'f3' }] } }],
          });
          await clock.advanceBy(50);
          const resF3 = await handleF3.done;
          expect(resF3.status).toBe('partial');
          expect(resF3.failureReason).toBe('invalid_passive_token');
          expect(resF3.deliveredCount).toBe(2);
          expect(resF3.segments[0]).toMatchObject({
            status: 'rejected',
            reason: 'invalid_passive_token',
            deliveredCount: 2,
          });
          expect((await ledger.getStatus()).sentCount).toBe(6);

          // Also rate_limited with waitForQuota=false on retry after UnknownOutcomeError
          const schedF3b = new SendScheduler({
            adapter: {
              platform: 'qqbot',
              selfUserId: 'bot-qq',
              countOutboundSubMessages: () => 2,
              sendGroupMessage: () =>
                Promise.reject(
                  new UnknownOutcomeError({ reason: 'timeout_or_disconnect', retryable: true }),
                ),
            },
            config: makeSendConfig({ accountPerMinute: 1, groupPerMinute: 1 }),
            clock,
            dailySendLedger: ledger,
          });
          const handleF3b = schedF3b.submitPlan({
            groupId: 'G1',
            waitForQuota: false,
            maxUnknownRetries: 1,
            retryDelayMs: 50,
            segments: [{ message: { segments: [{ type: 'text', text: 'f3b' }] } }],
          });
          await clock.advanceBy(50);
          const resF3b = await handleF3b.done;
          expect(resF3b.status).toBe('partial');
          expect(resF3b.failureReason).toBe('rate_limited');
          expect(resF3b.deliveredCount).toBe(2);
          expect(resF3b.segments[0]).toMatchObject({
            status: 'rejected',
            reason: 'rate_limited',
            deliveredCount: 2,
          });
          expect((await ledger.getStatus()).sentCount).toBe(8);
          await clock.advanceBy(60_000);
        }

        // F4) N=2, attempt 1 UnknownOutcomeError WITHOUT deliveredCount -> attempt 2 settles with deliveredCount=2
        //     -> MUST report deliveredCount=2 (NO double count -> 4!) and daily ledger +2 (=10)
        {
          let callsF4 = 0;
          const schedF4 = new SendScheduler({
            adapter: {
              platform: 'qqbot',
              selfUserId: 'bot-qq',
              countOutboundSubMessages: () => 2,
              sendGroupMessage: () => {
                callsF4 += 1;
                if (callsF4 === 1) {
                  return Promise.reject(
                    new UnknownOutcomeError({ reason: 'timeout_or_disconnect', retryable: true }),
                  );
                }
                return Promise.resolve({
                  status: 'confirmed' as const,
                  messageId: 'settled-no-double',
                  timestamp: clock.now(),
                  deliveredCount: 2,
                });
              },
            },
            config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
            clock,
            dailySendLedger: ledger,
          });
          const handleF4 = schedF4.submitPlan({
            groupId: 'G1',
            maxUnknownRetries: 1,
            retryDelayMs: 50,
            segments: [{ message: { segments: [{ type: 'text', text: 'f4' }] } }],
          });
          await clock.advanceBy(50);
          const resF4 = await handleF4.done;
          expect(resF4.status).toBe('confirmed');
          expect(resF4.deliveredCount).toBe(2);
          expect(resF4.segments[0]?.deliveredCount).toBe(2);
          expect((await ledger.getStatus()).sentCount).toBe(10);
        }

        // Item (7 nit): N=3 passive-only with remainingUses=1 left for unattempted sub2 after attempt 1
        //              UnknownOutcomeError(deliveredCount=1) MUST retry without false invalid_passive_token!
        {
          let callsP = 0;
          let remainingPassive = 3;
          const schedPassive = new SendScheduler({
            adapter: {
              platform: 'qqbot',
              selfUserId: 'bot-qq',
              countOutboundSubMessages: () => 3,
              getSendPolicy: () => ({
                mode: 'passive-only',
                passiveToken: {
                  token: 'MSG_N3',
                  expiresAt: clock.now() + 60_000,
                  remainingUses: remainingPassive,
                },
              }),
              sendGroupMessage: () => {
                callsP += 1;
                if (callsP === 1) {
                  // sub0 confirmed + sub1 uncertain consumed 2 passive uses; 1 remains for sub2
                  remainingPassive = 1;
                  return Promise.reject(
                    new UnknownOutcomeError({
                      reason: 'timeout_or_disconnect',
                      retryable: true,
                      deliveredCount: 1,
                    }),
                  );
                }
                remainingPassive = 0;
                return Promise.resolve({
                  status: 'confirmed' as const,
                  messageId: 'n3-passive-retry-ok',
                  timestamp: clock.now(),
                  deliveredCount: 3,
                });
              },
            },
            config: makeSendConfig({ accountPerMinute: 100, groupPerMinute: 100 }),
            clock,
            dailySendLedger: ledger,
          });
          const handleP = schedPassive.submitPlan({
            groupId: 'G1',
            passiveToken: 'MSG_N3',
            maxUnknownRetries: 1,
            retryDelayMs: 50,
            segments: [{ message: { segments: [{ type: 'text', text: 'n3' }] } }],
          });
          await clock.advanceBy(50);
          const resP = await handleP.done;
          expect(callsP).toBe(2);
          expect(resP.status).toBe('confirmed');
          expect(resP.deliveredCount).toBe(3);
          expect((await ledger.getStatus()).sentCount).toBe(13);
        }
      }
    } finally {
      await store.close();
    }
  });

  it('M7-3 pre-dispatch hooks: cancels cleanly without consuming daily/minute quota and rechecks when inbound arrives during async daily slot reservation', async () => {
    const clock = new ManualClock(1_765_000_000_000);
    const rawStore = await SqliteStore.open({ path: ':memory:' });
    let dirty = false;
    let hookTrips = 0;
    const store = {
      ...rawStore,
      insertMessage: rawStore.insertMessage.bind(rawStore),
      recallMessage: rawStore.recallMessage.bind(rawStore),
      updateMessage: rawStore.updateMessage.bind(rawStore),
      recentMessages: rawStore.recentMessages.bind(rawStore),
      getMessage: rawStore.getMessage.bind(rawStore),
      searchText: rawStore.searchText.bind(rawStore),
      upsertMedia: rawStore.upsertMedia.bind(rawStore),
      getMedia: rawStore.getMedia.bind(rawStore),
      getDailySendCount: rawStore.getDailySendCount.bind(rawStore),
      refundDailySendSlot: rawStore.refundDailySendSlot.bind(rawStore),
      tryConsumeDailySendSlot: async (
        params: Parameters<typeof rawStore.tryConsumeDailySendSlot>[0],
      ) => {
        const res = await rawStore.tryConsumeDailySendSlot(params);
        if (hookTrips === 1) {
          dirty = true;
        }
        return res;
      },
      close: rawStore.close.bind(rawStore),
    };
    try {
      const sent: OutgoingMessage[] = [];
      const ledger = new DailySendLedger({ store, limit: 10, clock });
      const scheduler = new SendScheduler({
        adapter: {
          platform: 'sim',
          selfUserId: 'bot-1',
          sendGroupMessage: (_gid, msg) => {
            sent.push(msg);
            return Promise.resolve({ messageId: `sent-${sent.length}` });
          },
        },
        config: makeSendConfig({ accountPerMinute: 1, groupPerMinute: 1 }),
        clock,
        dailySendLedger: ledger,
      });

      const handle = scheduler.submitPlan({
        groupId: 'g-1',
        segments: [{ message: { segments: [{ type: 'text', text: 'stale reply' }] } }],
        needsPreDispatchRecheck: () => dirty,
        beforeDispatchCheck: () => {
          hookTrips += 1;
          if (hookTrips >= 2) {
            dirty = false;
            return Promise.resolve(false);
          }
          return Promise.resolve(true);
        },
      });

      const res = await handle.done;
      expect(hookTrips).toBe(2);
      expect(res.status).toBe('cancelled');
      expect(sent).toHaveLength(0);
      expect((await ledger.getStatus()).sentCount).toBe(0);
      expect(scheduler.getQuotaStatus('g-1').accountUsedInWindow).toBe(0);
      scheduler.stop();
    } finally {
      await rawStore.close();
    }
  });
});
