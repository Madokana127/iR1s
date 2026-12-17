import { describe, expect, it } from 'vitest';
import {
  comparePolicies,
  parseLabels,
  parsePredictionJsonl,
  scorePredictions,
  type BenchmarkLabels,
  type Decision,
  type LabeledOpportunity,
  type OpportunityKind,
  type Prediction,
  type Target,
  type UnlabeledOpportunity,
} from './scorer.js';

const BENCHMARK = 'unit-fixture-benchmark';

function opportunity(
  id: string,
  kind: OpportunityKind,
  target: Target = { groupId: 'grp-a', messageId: `${id}-msg`, userId: 'u-a' },
): LabeledOpportunity {
  return {
    id,
    scenarioId: 'sc-fixture',
    kind,
    target,
    rationale: `manual rationale for ${id}`,
  };
}

function makeLabels(
  opportunities: readonly LabeledOpportunity[],
  unlabeledOpportunities: readonly UnlabeledOpportunity[] = [],
): BenchmarkLabels {
  return {
    version: 1,
    benchmark: BENCHMARK,
    annotationMethod: 'manual',
    opportunities,
    unlabeledOpportunities,
  };
}

function predict(
  opportunity: LabeledOpportunity,
  decision: Decision,
  target: Target = opportunity.target,
): Prediction {
  return { opportunityId: opportunity.id, decision, target };
}

function wrongTarget(opportunity: LabeledOpportunity): Target {
  return { ...opportunity.target, messageId: `${opportunity.target.messageId}-other` };
}

describe('M7 offline replay scorer', () => {
  it('scores one decision per opportunity and reports explicit denominators and ratios', () => {
    const replyOne = opportunity('reply-1', 'reply');
    const replyTwo = opportunity('reply-2', 'reply');
    const silenceOne = opportunity('silence-1', 'silence');
    const silenceTwo = opportunity('silence-2', 'silence');
    const continuation = opportunity('continuation-1', 'continuation');
    const labels = makeLabels([replyOne, replyTwo, silenceOne, silenceTwo, continuation]);
    const predictions = [
      predict(replyOne, 'reply'),
      predict(replyTwo, 'silence'),
      predict(silenceOne, 'silence'),
      predict(silenceTwo, 'reply'),
      predict(continuation, 'reply'),
    ];

    const report = scorePredictions({ labels, predictions, policy: 'fixture-policy' });

    expect(report.benchmark).toBe(BENCHMARK);
    expect(report.policy).toBe('fixture-policy');
    expect(report.metrics.missRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 3,
      annotated: 3,
      value: 1 / 3,
    });
    expect(report.metrics.falseInterjectionRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 2,
      annotated: 2,
      value: 1 / 2,
    });
    expect(report.metrics.continuationSuccessRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 1,
      annotated: 1,
      value: 1,
    });
    expect(report.integrity).toEqual({
      kindCounts: { reply: 2, silence: 2, continuation: 1 },
      labeledOpportunities: 5,
      evaluatedOpportunities: 5,
      missingOpportunities: 0,
      duplicateOpportunities: 0,
      invalidOpportunities: 0,
      wrongTargetPredictions: 0,
      invalidPredictionRows: 0,
      unknownPredictionRows: 0,
      unlabeledOpportunities: 0,
      unlabeledPredictionRows: 0,
      unlabeledReplyPredictions: 0,
      unlabeledSilencePredictions: 0,
      coverage: 1,
      complete: true,
    });

    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('reply-1');
    expect(serialized).not.toContain('msg-');
    expect(serialized).not.toContain('manual rationale');
  });

  it('surfaces missing, duplicate, invalid, unknown, and wrong-target predictions explicitly', () => {
    const replyA = opportunity('reply-a', 'reply');
    const replyB = opportunity('reply-b', 'reply');
    const silenceC = opportunity('silence-c', 'silence');
    const continuationD = opportunity('continuation-d', 'continuation');
    const replyE = opportunity('reply-e', 'reply');
    const labels = makeLabels([replyA, replyB, silenceC, continuationD, replyE]);
    const predictions: unknown[] = [
      predict(replyA, 'reply'),
      predict(replyB, 'reply'),
      predict(replyB, 'silence'),
      predict(continuationD, 'reply', wrongTarget(continuationD)),
      { opportunityId: replyE.id, decision: 'reply' },
      { decision: 'reply' },
      {
        opportunityId: 'unknown-opportunity',
        decision: 'silence',
        target: { groupId: 'grp-x', messageId: 'unknown-msg', userId: 'u-x' },
      },
    ];

    const report = scorePredictions({ labels, predictions, policy: 'integrity-fixture' });

    expect(report.integrity).toMatchObject({
      labeledOpportunities: 5,
      evaluatedOpportunities: 2,
      missingOpportunities: 1,
      duplicateOpportunities: 1,
      invalidOpportunities: 1,
      wrongTargetPredictions: 1,
      invalidPredictionRows: 2,
      unknownPredictionRows: 1,
      coverage: 2 / 5,
      complete: false,
    });
    expect(report.metrics.missRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 2,
      annotated: 4,
      value: 1 / 2,
    });
    expect(report.metrics.falseInterjectionRate).toEqual({
      status: 'zero_denominator',
      numerator: 0,
      denominator: 0,
      annotated: 1,
      value: null,
    });
    expect(report.metrics.continuationSuccessRate).toEqual({
      status: 'ok',
      numerator: 0,
      denominator: 1,
      annotated: 1,
      value: 0,
    });
  });

  it('does not turn empty predictions into green rates and separates zero_samples', () => {
    const reply = opportunity('reply-1', 'reply');
    const silence = opportunity('silence-1', 'silence');
    const continuation = opportunity('continuation-1', 'continuation');
    const labels = makeLabels([reply, silence, continuation]);

    const empty = scorePredictions({ labels, predictions: [], policy: 'empty-fixture' });

    expect(empty.integrity).toMatchObject({
      evaluatedOpportunities: 0,
      missingOpportunities: 3,
      coverage: 0,
      complete: false,
    });
    expect(empty.metrics.missRate).toEqual({
      status: 'zero_denominator',
      numerator: 0,
      denominator: 0,
      annotated: 2,
      value: null,
    });
    expect(empty.metrics.falseInterjectionRate).toEqual({
      status: 'zero_denominator',
      numerator: 0,
      denominator: 0,
      annotated: 1,
      value: null,
    });
    expect(empty.metrics.continuationSuccessRate).toEqual({
      status: 'zero_denominator',
      numerator: 0,
      denominator: 0,
      annotated: 1,
      value: null,
    });

    const onlyReplyLabels = makeLabels([reply]);
    const onlyReplyReport = scorePredictions({
      labels: onlyReplyLabels,
      predictions: [predict(reply, 'reply')],
      policy: 'single-kind-fixture',
    });
    expect(onlyReplyReport.metrics.missRate.status).toBe('ok');
    expect(onlyReplyReport.metrics.falseInterjectionRate).toEqual({
      status: 'zero_samples',
      numerator: 0,
      denominator: 0,
      annotated: 0,
      value: null,
    });
    expect(onlyReplyReport.metrics.continuationSuccessRate.status).toBe('zero_samples');
  });

  it('excludes unlabeled opportunities from quality metrics and reports aggregate counts only', () => {
    const reply = opportunity('reply-1', 'reply');
    const silence = opportunity('silence-1', 'silence');
    const unlabeled: UnlabeledOpportunity = { id: 'unlabeled-1', note: 'no manual consensus' };
    const labels = makeLabels([reply, silence], [unlabeled]);
    const predictions = [
      predict(reply, 'reply'),
      predict(silence, 'silence'),
      {
        opportunityId: unlabeled.id,
        decision: 'reply',
        target: { groupId: 'grp-a', messageId: 'unlabeled-msg', userId: 'u-b' },
      },
    ];

    const report = scorePredictions({ labels, predictions, policy: 'unlabeled-fixture' });

    expect(report.metrics.missRate.value).toBe(0);
    expect(report.metrics.falseInterjectionRate).toEqual({
      status: 'ok',
      numerator: 0,
      denominator: 1,
      annotated: 1,
      value: 0,
    });
    expect(report.metrics.continuationSuccessRate.status).toBe('zero_samples');
    expect(report.integrity).toMatchObject({
      labeledOpportunities: 2,
      evaluatedOpportunities: 2,
      unlabeledOpportunities: 1,
      unlabeledPredictionRows: 1,
      unlabeledReplyPredictions: 1,
      unlabeledSilencePredictions: 0,
      complete: true,
    });
    expect(JSON.stringify(report)).not.toContain('unlabeled-1');

    const noLabeled = scorePredictions({
      labels: makeLabels([], [unlabeled]),
      predictions,
      policy: 'unlabeled-only-fixture',
    });
    expect(noLabeled.integrity).toMatchObject({
      labeledOpportunities: 0,
      evaluatedOpportunities: 0,
      coverage: null,
      complete: false,
    });
    expect(noLabeled.metrics.missRate.status).toBe('zero_samples');
    expect(noLabeled.metrics.missRate.value).toBeNull();
  });

  it('flags wrong target on a silence prediction without counting it as an interjection', () => {
    const silence = opportunity('silence-1', 'silence');
    const report = scorePredictions({
      labels: makeLabels([silence]),
      predictions: [predict(silence, 'silence', wrongTarget(silence))],
      policy: 'silence-target-fixture',
    });
    expect(report.integrity.wrongTargetPredictions).toBe(1);
    expect(report.metrics.falseInterjectionRate).toEqual({
      status: 'ok',
      numerator: 0,
      denominator: 1,
      annotated: 1,
      value: 0,
    });
  });

  it('compares complete baseline and candidate predictions with explicit denominators', () => {
    const replyOne = opportunity('reply-1', 'reply');
    const replyTwo = opportunity('reply-2', 'reply');
    const silence = opportunity('silence-1', 'silence');
    const continuation = opportunity('continuation-1', 'continuation');
    const labels = makeLabels([replyOne, replyTwo, silence, continuation]);
    const baselinePredictions = [
      predict(replyOne, 'reply'),
      predict(replyTwo, 'silence'),
      predict(silence, 'reply'),
      predict(continuation, 'reply', wrongTarget(continuation)),
    ];
    const candidatePredictions = [
      predict(replyOne, 'reply'),
      predict(replyTwo, 'reply'),
      predict(silence, 'silence'),
      predict(continuation, 'reply'),
    ];

    const comparison = comparePolicies({
      labels,
      baseline: { policy: 'old-fixture', predictions: baselinePredictions },
      candidate: { policy: 'new-fixture', predictions: candidatePredictions },
    });

    expect(comparison.baseline.metrics.missRate.value).toBeCloseTo(2 / 3);
    expect(comparison.baseline.metrics.falseInterjectionRate.value).toBe(1);
    expect(comparison.baseline.metrics.continuationSuccessRate.value).toBe(0);
    expect(comparison.candidate.metrics.missRate.value).toBe(0);
    expect(comparison.candidate.metrics.falseInterjectionRate.value).toBe(0);
    expect(comparison.candidate.metrics.continuationSuccessRate.value).toBe(1);
    expect(comparison.comparability.status).toBe('comparable');
    expect(comparison.comparability.reasons).toEqual([]);
    expect(comparison.comparability.denominators).toEqual({
      missRate: {
        baseline: { annotated: 3, evaluated: 3, status: 'ok' },
        candidate: { annotated: 3, evaluated: 3, status: 'ok' },
      },
      falseInterjectionRate: {
        baseline: { annotated: 1, evaluated: 1, status: 'ok' },
        candidate: { annotated: 1, evaluated: 1, status: 'ok' },
      },
      continuationSuccessRate: {
        baseline: { annotated: 1, evaluated: 1, status: 'ok' },
        candidate: { annotated: 1, evaluated: 1, status: 'ok' },
      },
    });
    expect(comparison.delta).not.toBeNull();
    expect(comparison.delta?.missRate).toBeCloseTo(-2 / 3);
    expect(comparison.delta?.falseInterjectionRate).toBe(-1);
    expect(comparison.delta?.continuationSuccessRate).toBe(1);

    const serialized = JSON.stringify(comparison);
    expect(serialized).not.toContain('reply-1');
    expect(serialized).not.toContain('manual rationale');

    const missingContinuation = comparePolicies({
      labels,
      baseline: { policy: 'old-fixture', predictions: baselinePredictions },
      candidate: {
        policy: 'new-missing-fixture',
        predictions: [
          predict(replyOne, 'reply'),
          predict(replyTwo, 'reply'),
          predict(silence, 'silence'),
        ],
      },
    });
    expect(missingContinuation.candidate.metrics.continuationSuccessRate.status).toBe(
      'zero_denominator',
    );
    expect(missingContinuation.comparability.status).toBe('not_comparable');
    expect(missingContinuation.delta).toBeNull();
    expect(missingContinuation.comparability.reasons.join(' ')).toMatch(/candidate incomplete/);
    expect(missingContinuation.comparability.reasons.join(' ')).toMatch(
      /candidate continuationSuccessRate unavailable: status=zero_denominator, annotated=1, evaluated=0/,
    );
    expect(missingContinuation.comparability.denominators.continuationSuccessRate).toEqual({
      baseline: { annotated: 1, evaluated: 1, status: 'ok' },
      candidate: { annotated: 1, evaluated: 0, status: 'zero_denominator' },
    });
  });

  it('refuses misleading deltas when the baseline is incomplete and shows denominators', () => {
    const replyOne = opportunity('reply-1', 'reply');
    const replyTwo = opportunity('reply-2', 'reply');
    const silence = opportunity('silence-1', 'silence');
    const continuation = opportunity('continuation-1', 'continuation');
    const labels = makeLabels([replyOne, replyTwo, silence, continuation]);
    const comparison = comparePolicies({
      labels,
      baseline: {
        policy: 'old-incomplete-fixture',
        predictions: [
          predict(replyOne, 'reply'),
          predict(silence, 'silence'),
          predict(continuation, 'reply'),
        ],
      },
      candidate: {
        policy: 'new-complete-fixture',
        predictions: [
          predict(replyOne, 'reply'),
          predict(replyTwo, 'reply'),
          predict(silence, 'silence'),
          predict(continuation, 'reply'),
        ],
      },
    });

    expect(comparison.baseline.integrity.complete).toBe(false);
    expect(comparison.candidate.integrity.complete).toBe(true);
    expect(comparison.comparability.status).toBe('not_comparable');
    expect(comparison.delta).toBeNull();
    expect(comparison.comparability.reasons.join(' ')).toMatch(
      /baseline incomplete: evaluated 3\/4, missing 1/,
    );
    expect(comparison.comparability.denominators.missRate).toEqual({
      baseline: { annotated: 3, evaluated: 2, status: 'ok' },
      candidate: { annotated: 3, evaluated: 3, status: 'ok' },
    });
    expect(comparison.comparability.denominators.falseInterjectionRate).toEqual({
      baseline: { annotated: 1, evaluated: 1, status: 'ok' },
      candidate: { annotated: 1, evaluated: 1, status: 'ok' },
    });
  });

  it('marks zero-sample metrics as not comparable with reasons', () => {
    const reply = opportunity('reply-1', 'reply');
    const labels = makeLabels([reply]);
    const predictions = [predict(reply, 'reply')];
    const comparison = comparePolicies({
      labels,
      baseline: { policy: 'old-fixture', predictions },
      candidate: { policy: 'new-fixture', predictions },
    });
    expect(comparison.baseline.integrity.complete).toBe(true);
    expect(comparison.candidate.integrity.complete).toBe(true);
    expect(comparison.comparability.status).toBe('not_comparable');
    expect(comparison.delta).toBeNull();
    expect(comparison.comparability.reasons.join(' ')).toMatch(
      /falseInterjectionRate unavailable: status=zero_samples, annotated=0, evaluated=0/,
    );
    expect(comparison.comparability.reasons.join(' ')).toMatch(
      /continuationSuccessRate unavailable: status=zero_samples/,
    );
    expect(comparison.comparability.denominators.falseInterjectionRate).toEqual({
      baseline: { annotated: 0, evaluated: 0, status: 'zero_samples' },
      candidate: { annotated: 0, evaluated: 0, status: 'zero_samples' },
    });
  });

  it('marks non-clean replay alignment as not comparable even when metrics are complete', () => {
    const reply = opportunity('reply-1', 'reply');
    const silence = opportunity('silence-1', 'silence');
    const continuation = opportunity('continuation-1', 'continuation');
    const labels = makeLabels([reply, silence, continuation]);
    const predictions = [
      predict(reply, 'reply'),
      predict(silence, 'silence'),
      predict(continuation, 'reply'),
    ];
    const cleanAlignment = {
      alignmentClean: true,
      wrongTargetSends: 0,
      multiSendOpportunities: 0,
      unmatchedSends: 0,
      missingPredictions: 0,
    };
    const anomalies = [
      {
        alignment: { ...cleanAlignment, alignmentClean: false, wrongTargetSends: 1 },
        pattern: /wrongTargetSends=1/,
      },
      {
        alignment: { ...cleanAlignment, alignmentClean: false, multiSendOpportunities: 1 },
        pattern: /multiSendOpportunities=1/,
      },
      {
        alignment: { ...cleanAlignment, alignmentClean: false, unmatchedSends: 1 },
        pattern: /unmatchedSends=1/,
      },
    ];
    for (const { alignment, pattern } of anomalies) {
      const comparison = comparePolicies({
        labels,
        baseline: { policy: 'old-fixture', predictions, alignment: cleanAlignment },
        candidate: { policy: 'new-fixture', predictions, alignment },
      });
      expect(comparison.candidate.integrity.complete).toBe(true);
      expect(comparison.candidate.metrics.missRate.value).toBe(0);
      expect(comparison.comparability.status).toBe('not_comparable');
      expect(comparison.delta).toBeNull();
      expect(comparison.comparability.reasons.join(' ')).toMatch(
        /candidate replay alignment not clean/,
      );
      expect(comparison.comparability.reasons.join(' ')).toMatch(pattern);
    }
  });

  it('parses prediction JSONL and validates manual labels strictly', () => {
    expect(parsePredictionJsonl('﻿')).toEqual([]);
    expect(parsePredictionJsonl('{"a":1}\r\n\r\n{"b":2}\n')).toEqual([{ a: 1 }, { b: 2 }]);
    expect(() => parsePredictionJsonl('{"a":1}\nnot-json\n')).toThrow(/line 2/);

    const base = {
      version: 1,
      benchmark: BENCHMARK,
      annotationMethod: 'manual',
      opportunities: [
        {
          id: 'opp-1',
          scenarioId: 'sc-1',
          kind: 'reply',
          target: { groupId: 'grp-a', messageId: 'msg-1', userId: 'u-a' },
          rationale: 'manual reason',
        },
      ],
      unlabeledOpportunities: [],
    };
    expect(parseLabels(base).opportunities).toHaveLength(1);
    expect(() =>
      parseLabels({
        ...base,
        opportunities: [
          ...base.opportunities,
          {
            ...base.opportunities[0],
            rationale: 'duplicate id',
          },
        ],
      }),
    ).toThrow(/duplicates id/);
    expect(() =>
      parseLabels({
        ...base,
        opportunities: [{ ...base.opportunities[0], rationale: '' }],
      }),
    ).toThrow(/rationale/);
    expect(() =>
      parseLabels({
        ...base,
        unlabeledOpportunities: [{ id: 'opp-1' }],
      }),
    ).toThrow(/duplicates id/);
  });
});
