import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { runComparisonReplay, runPolicyReplay, type PolicyReplayResult } from './offline-replay.js';
import { loadReplayInput, parseReplayInput, type ReplayInput } from './replay.js';
import {
  comparePolicies,
  loadLabelsFile,
  parseLabels,
  scorePredictions,
  type BenchmarkLabels,
  type ComparisonReport,
} from './scorer.js';

const INPUT_PATH = path.resolve(process.cwd(), 'examples', 'm7-benchmark', 'replay-input.json');
const LABELS_PATH = path.resolve(process.cwd(), 'examples', 'm7-benchmark', 'labels.json');
const SOURCE_PATH = path.resolve(process.cwd(), 'test', 'm7-benchmark', 'offline-replay.ts');

function decisionMap(
  predictions: readonly {
    readonly decision: string;
    readonly target: {
      readonly groupId: string;
      readonly messageId: string;
      readonly userId: string;
    };
  }[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const prediction of predictions) {
    const key = `${prediction.target.groupId}\u0000${prediction.target.messageId}\u0000${prediction.target.userId}`;
    map.set(key, prediction.decision);
  }
  return map;
}

function policyInput(result: PolicyReplayResult) {
  return {
    policy: result.policy,
    predictions: result.predictions,
    alignment: result.stats,
  };
}

describe('M7 offline real-policy replay comparison', () => {
  let input: ReplayInput;
  let labels: BenchmarkLabels;
  let baselineResult: PolicyReplayResult;
  let candidateResult: PolicyReplayResult;
  let comparison: ComparisonReport;

  beforeAll(async () => {
    input = loadReplayInput(INPUT_PATH);
    labels = loadLabelsFile(LABELS_PATH);
    const results = await runComparisonReplay(input);
    baselineResult = results.baseline;
    candidateResult = results.candidate;
    comparison = comparePolicies({
      labels,
      baseline: policyInput(baselineResult),
      candidate: policyInput(candidateResult),
    });
  });

  it('scores aggregate reports with explicit denominators and adapter-aligned targets', () => {
    const targetsByPoint = new Map(
      input.scenarios.flatMap((scenario) =>
        scenario.decisionPoints.map((point) => [point.id, point.target] as const),
      ),
    );
    expect(baselineResult.policy).toBe('default');
    expect(candidateResult.policy).toBe('m7-candidate');
    for (const result of [baselineResult, candidateResult]) {
      expect(result.stats.decisionPoints).toBe(15);
      expect(result.stats.predictions).toBe(result.predictions.length);
      expect(result.stats.predictions).toBe(15);
      expect(result.stats.missingPredictions).toBe(0);
      expect(result.stats.adapterSends).toBe(result.stats.matchedSends);
      expect(result.stats.wrongTargetSends).toBe(0);
      expect(result.stats.multiSendOpportunities).toBe(0);
      expect(result.stats.unmatchedSends).toBe(0);
      expect(result.stats.alignmentClean).toBe(true);
      const seen = new Set<string>();
      for (const prediction of result.predictions) {
        expect(seen.has(prediction.opportunityId)).toBe(false);
        seen.add(prediction.opportunityId);
        expect(targetsByPoint.get(prediction.opportunityId)).toEqual(prediction.target);
      }
    }

    expect(comparison.baseline.integrity).toMatchObject({
      kindCounts: { reply: 7, silence: 6, continuation: 1 },
      labeledOpportunities: 14,
      evaluatedOpportunities: 14,
      missingOpportunities: 0,
      coverage: 1,
      complete: true,
      unlabeledOpportunities: 1,
      unlabeledPredictionRows: 1,
      unlabeledSilencePredictions: 1,
    });
    expect(comparison.candidate.integrity).toMatchObject({
      labeledOpportunities: 14,
      evaluatedOpportunities: 14,
      missingOpportunities: 0,
      coverage: 1,
      complete: true,
      unlabeledOpportunities: 1,
      unlabeledPredictionRows: 1,
      unlabeledSilencePredictions: 1,
    });
    expect(comparison.baseline.metrics).toEqual({
      missRate: { status: 'ok', numerator: 2, denominator: 8, annotated: 8, value: 0.25 },
      falseInterjectionRate: {
        status: 'ok',
        numerator: 2,
        denominator: 6,
        annotated: 6,
        value: 1 / 3,
      },
      continuationSuccessRate: {
        status: 'ok',
        numerator: 1,
        denominator: 1,
        annotated: 1,
        value: 1,
      },
    });
    expect(comparison.candidate.metrics).toEqual({
      missRate: { status: 'ok', numerator: 0, denominator: 8, annotated: 8, value: 0 },
      falseInterjectionRate: {
        status: 'ok',
        numerator: 2,
        denominator: 6,
        annotated: 6,
        value: 1 / 3,
      },
      continuationSuccessRate: {
        status: 'ok',
        numerator: 1,
        denominator: 1,
        annotated: 1,
        value: 1,
      },
    });
    expect(comparison.comparability.status).toBe('comparable');
    expect(comparison.comparability.reasons).toEqual([]);
    expect(comparison.comparability.denominators).toEqual({
      missRate: {
        baseline: { annotated: 8, evaluated: 8, status: 'ok' },
        candidate: { annotated: 8, evaluated: 8, status: 'ok' },
      },
      falseInterjectionRate: {
        baseline: { annotated: 6, evaluated: 6, status: 'ok' },
        candidate: { annotated: 6, evaluated: 6, status: 'ok' },
      },
      continuationSuccessRate: {
        baseline: { annotated: 1, evaluated: 1, status: 'ok' },
        candidate: { annotated: 1, evaluated: 1, status: 'ok' },
      },
    });
    expect(comparison.delta).not.toBeNull();
    expect(comparison.delta?.missRate).toBeCloseTo(-0.25);
    expect(comparison.delta?.falseInterjectionRate).toBe(0);
    expect(comparison.delta?.continuationSuccessRate).toBe(0);
    expect(baselineResult.stats.windowSilences).toBe(5);
    expect(candidateResult.stats.windowSilences).toBe(0);
    for (const report of [comparison.baseline, comparison.candidate]) {
      expect(report.metrics.missRate.annotated).toBe(8);
      expect(report.metrics.falseInterjectionRate.annotated).toBe(6);
      expect(report.metrics.continuationSuccessRate.annotated).toBe(1);
      for (const metric of Object.values(report.metrics)) {
        expect(metric.denominator).toBeLessThanOrEqual(metric.annotated);
        if (metric.status === 'ok') {
          expect(metric.value).toBeCloseTo(metric.numerator / metric.denominator);
        } else {
          expect(metric.value).toBeNull();
        }
      }
    }

    const serialized = JSON.stringify(comparison);
    expect(serialized).not.toContain('Mac，重启也没用');
    expect(serialized).not.toContain('alpha-005');
    expect(serialized).not.toContain('离线合成假回复');
    expect(serialized).not.toContain('manual');
  });

  it('is repeatable and ignores scenario and decision metadata, ordering, and labels', async () => {
    const repeated = await runComparisonReplay(input);
    expect(repeated.baseline.predictions).toEqual(baselineResult.predictions);
    expect(repeated.baseline.stats).toEqual(baselineResult.stats);
    expect(repeated.candidate.predictions).toEqual(candidateResult.predictions);
    expect(repeated.candidate.stats).toEqual(candidateResult.stats);
    expect(
      comparePolicies({
        labels,
        baseline: policyInput(repeated.baseline),
        candidate: policyInput(repeated.candidate),
      }),
    ).toEqual(comparison);

    const renamedInput: ReplayInput = {
      ...input,
      scenarios: input.scenarios.map((scenario, index) => ({
        ...scenario,
        id: `renamed-scenario-${index}`,
        title: `renamed title ${index}`,
        categories: ['renamed'],
        events: [...scenario.events].reverse(),
        decisionPoints: scenario.decisionPoints
          .map((point, pointIndex) => ({
            ...point,
            id: `renamed-dp-${index}-${pointIndex}`,
          }))
          .reverse(),
      })),
    };
    const renamed = await runComparisonReplay(renamedInput);
    expect(decisionMap(renamed.baseline.predictions)).toEqual(
      decisionMap(baselineResult.predictions),
    );
    expect(decisionMap(renamed.candidate.predictions)).toEqual(
      decisionMap(candidateResult.predictions),
    );

    const source = readFileSync(SOURCE_PATH, 'utf8');
    expect(source).not.toMatch(
      /readFileSync|labels\.json|loadLabelsFile|parseLabels|scorePredictions|comparePolicies/,
    );
    expect(source).not.toMatch(/\.title\b|\.categories\b|\.rationale\b/);
    expect(source).not.toMatch(/scenario\.id\b|scenario\.title\b|scenario\.categories\b/);
    expect(source).not.toMatch(/^import(?!\s+type).*scorer\.js/m);
    for (const scenario of input.scenarios) {
      expect(source).not.toContain(scenario.id);
    }
    for (const opportunity of labels.opportunities) {
      expect(source).not.toContain(opportunity.id);
    }
  });

  it('changes predictions and the aggregate report when the fake model decision changes', async () => {
    const silentModel = await runPolicyReplay({
      input,
      policy: 'm7-candidate',
      options: { fakeModel: { responder: 'silent' } },
    });

    expect(silentModel.predictions).not.toEqual(candidateResult.predictions);
    expect(silentModel.stats.replyPredictions).toBeLessThan(candidateResult.stats.replyPredictions);
    expect(silentModel.stats.silencePredictions).toBeGreaterThan(
      candidateResult.stats.silencePredictions,
    );
    const silentReport = scorePredictions({
      labels,
      predictions: silentModel.predictions,
      policy: 'm7-candidate',
    });
    expect(silentReport.metrics).not.toEqual(comparison.candidate.metrics);
  });

  it('keeps unknown merged-window outcomes missing on model error or timeout', async () => {
    const mergedFixture = (decisionAtMs: number) =>
      parseReplayInput({
        version: 1,
        benchmark: 'unknown-window-fixture',
        baseTimestampMs: 1_765_000_000_000,
        scenarios: [
          {
            id: 'sc-92',
            title: '合成场景 92',
            categories: ['synthetic'],
            events: [
              {
                kind: 'message',
                atMs: 0,
                platform: 'sim',
                groupId: 'grp-unknown',
                messageId: 'u-001',
                sender: { userId: 'u-jia', nickname: '甲' },
                isSelf: false,
                segments: [{ type: 'text', text: '随便聊聊天气' }],
              },
              {
                kind: 'message',
                atMs: 1_000,
                platform: 'sim',
                groupId: 'grp-unknown',
                messageId: 'u-002',
                sender: { userId: 'u-yi', nickname: '乙' },
                isSelf: false,
                segments: [
                  { type: 'at', userId: 'u-bot', name: '小橘' },
                  { type: 'text', text: ' 请回复' },
                ],
              },
            ],
            decisionPoints: [
              {
                id: 'dp-92a',
                atMs: decisionAtMs,
                target: { groupId: 'grp-unknown', messageId: 'u-001', userId: 'u-jia' },
              },
              {
                id: 'dp-92b',
                atMs: decisionAtMs,
                target: { groupId: 'grp-unknown', messageId: 'u-002', userId: 'u-yi' },
              },
            ],
          },
        ],
      });

    const errorResult = await runPolicyReplay({
      input: mergedFixture(5_000),
      policy: 'default',
      options: { fakeModel: { responder: 'error' } },
    });
    expect(errorResult.predictions).toEqual([]);
    expect(errorResult.stats.missingPredictions).toBe(2);
    expect(errorResult.stats.silencePredictions).toBe(0);
    expect(errorResult.stats.windowSilences).toBe(0);
    expect(errorResult.stats.alignmentClean).toBe(false);

    const timeoutResult = await runPolicyReplay({
      input: mergedFixture(20_000),
      policy: 'default',
      options: { fakeModel: { responder: 'hang' } },
    });
    expect(timeoutResult.predictions).toEqual([]);
    expect(timeoutResult.stats.missingPredictions).toBe(2);
    expect(timeoutResult.stats.silencePredictions).toBe(0);
    expect(timeoutResult.stats.windowSilences).toBe(0);
    expect(timeoutResult.stats.alignmentClean).toBe(false);
  });

  it('keeps missing real decisions missing and reports unmatched sends', async () => {
    const extraInput = parseReplayInput({
      version: 1,
      benchmark: 'unmatched-send-fixture',
      baseTimestampMs: 1_765_000_000_000,
      scenarios: [
        {
          id: 'sc-extra',
          title: 'no decision points',
          categories: ['fixture'],
          events: [
            {
              kind: 'message',
              atMs: 0,
              platform: 'sim',
              groupId: 'grp-extra',
              messageId: 'extra-001',
              sender: { userId: 'u-jia', nickname: '甲' },
              isSelf: false,
              segments: [
                { type: 'at', userId: 'u-bot', name: '小橘' },
                { type: 'text', text: ' 周末几点集合？' },
              ],
            },
          ],
          decisionPoints: [],
        },
      ],
    });
    const extraResult = await runPolicyReplay({ input: extraInput, policy: 'default' });
    expect(extraResult.stats.adapterSends).toBe(1);
    expect(extraResult.stats.matchedSends).toBe(0);
    expect(extraResult.stats.wrongTargetSends).toBe(0);
    expect(extraResult.stats.multiSendOpportunities).toBe(0);
    expect(extraResult.stats.unmatchedSends).toBe(1);
    expect(extraResult.stats.alignmentClean).toBe(false);
    expect(extraResult.predictions).toHaveLength(0);
  });

  it('flags wrong-target sends instead of crediting them as successful replies', async () => {
    const customInput = parseReplayInput({
      version: 1,
      benchmark: 'wrong-target-fixture',
      baseTimestampMs: 1_765_000_000_000,
      scenarios: [
        {
          id: 'sc-90',
          title: '合成场景 90',
          categories: ['synthetic'],
          events: [
            {
              kind: 'message',
              atMs: 0,
              platform: 'sim',
              groupId: 'grp-w',
              messageId: 'w-001',
              sender: { userId: 'u-jia', nickname: '甲' },
              isSelf: false,
              segments: [{ type: 'text', text: '先聊两句' }],
            },
            {
              kind: 'message',
              atMs: 1_000,
              platform: 'sim',
              groupId: 'grp-w',
              messageId: 'w-002',
              sender: { userId: 'u-yi', nickname: '乙' },
              isSelf: false,
              segments: [
                { type: 'at', userId: 'u-bot', name: '小橘' },
                { type: 'text', text: ' 请回复这条' },
              ],
            },
          ],
          decisionPoints: [
            {
              id: 'dp-90',
              atMs: 2_000,
              target: { groupId: 'grp-w', messageId: 'w-002', userId: 'u-yi' },
            },
          ],
        },
      ],
    });
    const wrongTargetResult = await runPolicyReplay({
      input: customInput,
      policy: 'default',
      options: { fakeModel: { replyTarget: 'first' } },
    });
    expect(wrongTargetResult.stats.adapterSends).toBe(1);
    expect(wrongTargetResult.stats.matchedSends).toBe(0);
    expect(wrongTargetResult.stats.wrongTargetSends).toBe(1);
    expect(wrongTargetResult.stats.alignmentClean).toBe(false);
    expect(wrongTargetResult.predictions).toEqual([
      {
        opportunityId: 'dp-90',
        decision: 'reply',
        target: { groupId: 'grp-w', messageId: 'w-001', userId: 'u-jia' },
      },
    ]);

    const customLabels = parseLabels({
      version: 1,
      benchmark: 'wrong-target-fixture',
      annotationMethod: 'manual',
      opportunities: [
        {
          id: 'dp-90',
          scenarioId: 'sc-90',
          kind: 'reply',
          target: { groupId: 'grp-w', messageId: 'w-002', userId: 'u-yi' },
          rationale: '手动标注应回复第二条点名消息',
        },
      ],
      unlabeledOpportunities: [],
    });
    const wrongTargetReport = scorePredictions({
      labels: customLabels,
      predictions: wrongTargetResult.predictions,
      policy: 'default',
    });
    expect(wrongTargetReport.integrity.wrongTargetPredictions).toBe(1);
    expect(wrongTargetReport.metrics.missRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 1,
      annotated: 1,
      value: 1,
    });
  });

  it('attributes a wrong-target reply to skipped A without crediting B', async () => {
    const skippedAInput = parseReplayInput({
      version: 1,
      benchmark: 'skipped-a-wrong-target-fixture',
      baseTimestampMs: 1_765_000_000_000,
      scenarios: [
        {
          id: 'sc-99',
          title: '合成场景 99',
          categories: ['synthetic'],
          events: [
            {
              kind: 'message',
              atMs: 0,
              platform: 'sim',
              groupId: 'grp-quote',
              messageId: 'q-001',
              sender: { userId: 'u-jia', nickname: '甲' },
              isSelf: false,
              segments: [{ type: 'text', text: '随便聊聊天气' }],
            },
            {
              kind: 'message',
              atMs: 5_000,
              platform: 'sim',
              groupId: 'grp-quote',
              messageId: 'q-002',
              sender: { userId: 'u-yi', nickname: '乙' },
              isSelf: false,
              segments: [
                { type: 'at', userId: 'u-bot', name: '小橘' },
                { type: 'text', text: ' 请回应这条' },
              ],
            },
          ],
          decisionPoints: [
            {
              id: 'dp-99a',
              atMs: 7_000,
              target: { groupId: 'grp-quote', messageId: 'q-001', userId: 'u-jia' },
            },
            {
              id: 'dp-99b',
              atMs: 7_000,
              target: { groupId: 'grp-quote', messageId: 'q-002', userId: 'u-yi' },
            },
          ],
        },
      ],
    });
    const result = await runPolicyReplay({
      input: skippedAInput,
      policy: 'default',
      options: { fakeModel: { replyTarget: 'first' }, randomSeed: 1 },
    });
    expect(result.stats.adapterSends).toBe(1);
    expect(result.stats.matchedSends).toBe(0);
    expect(result.stats.wrongTargetSends).toBe(1);
    expect(result.stats.windowSilences).toBe(0);
    expect(result.stats.alignmentClean).toBe(false);
    const byId = new Map(
      result.predictions.map((prediction) => [prediction.opportunityId, prediction]),
    );
    expect(byId.get('dp-99a')).toEqual({
      opportunityId: 'dp-99a',
      decision: 'reply',
      target: { groupId: 'grp-quote', messageId: 'q-001', userId: 'u-jia' },
    });
    expect(byId.get('dp-99b')).toEqual({
      opportunityId: 'dp-99b',
      decision: 'reply',
      target: { groupId: 'grp-quote', messageId: 'q-001', userId: 'u-jia' },
    });

    const skippedALabels = parseLabels({
      version: 1,
      benchmark: 'skipped-a-wrong-target-fixture',
      annotationMethod: 'manual',
      opportunities: [
        {
          id: 'dp-99a',
          scenarioId: 'sc-99',
          kind: 'silence',
          target: { groupId: 'grp-quote', messageId: 'q-001', userId: 'u-jia' },
          rationale: '手动标注 A 应保持沉默',
        },
        {
          id: 'dp-99b',
          scenarioId: 'sc-99',
          kind: 'reply',
          target: { groupId: 'grp-quote', messageId: 'q-002', userId: 'u-yi' },
          rationale: '手动标注 B 应正确回复',
        },
      ],
      unlabeledOpportunities: [],
    });
    const report = scorePredictions({
      labels: skippedALabels,
      predictions: result.predictions,
      policy: 'default',
    });
    expect(report.metrics.missRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 1,
      annotated: 1,
      value: 1,
    });
    expect(report.metrics.falseInterjectionRate).toEqual({
      status: 'ok',
      numerator: 1,
      denominator: 1,
      annotated: 1,
      value: 1,
    });
    expect(report.integrity.wrongTargetPredictions).toBe(1);
    const aligned = comparePolicies({
      labels: skippedALabels,
      baseline: policyInput(result),
      candidate: policyInput(result),
    });
    expect(aligned.comparability.status).toBe('not_comparable');
    expect(aligned.delta).toBeNull();
    expect(aligned.comparability.reasons.join(' ')).toMatch(/replay alignment not clean/);
    expect(aligned.comparability.reasons.join(' ')).toMatch(/wrongTargetSends=1/);
  });

  it('flags multi-send turns instead of silently collapsing them into a clean reply', async () => {
    const customInput = parseReplayInput({
      version: 1,
      benchmark: 'multi-send-fixture',
      baseTimestampMs: 1_765_000_000_000,
      scenarios: [
        {
          id: 'sc-91',
          title: '合成场景 91',
          categories: ['synthetic'],
          events: [
            {
              kind: 'message',
              atMs: 0,
              platform: 'sim',
              groupId: 'grp-m',
              messageId: 'm-001',
              sender: { userId: 'u-jia', nickname: '甲' },
              isSelf: false,
              segments: [
                { type: 'at', userId: 'u-bot', name: '小橘' },
                { type: 'text', text: ' 请回复' },
              ],
            },
          ],
          decisionPoints: [
            {
              id: 'dp-91',
              atMs: 1_000,
              target: { groupId: 'grp-m', messageId: 'm-001', userId: 'u-jia' },
            },
          ],
        },
      ],
    });
    const multiSendResult = await runPolicyReplay({
      input: customInput,
      policy: 'default',
      options: { fakeModel: { responderMessages: 'double' } },
    });
    expect(multiSendResult.stats.adapterSends).toBe(2);
    expect(multiSendResult.stats.multiSendOpportunities).toBe(1);
    expect(multiSendResult.stats.wrongTargetSends).toBe(0);
    expect(multiSendResult.stats.alignmentClean).toBe(false);
    expect(multiSendResult.predictions).toHaveLength(1);

    const multiLabels = parseLabels({
      version: 1,
      benchmark: 'multi-send-fixture',
      annotationMethod: 'manual',
      opportunities: [
        {
          id: 'dp-91',
          scenarioId: 'sc-91',
          kind: 'reply',
          target: { groupId: 'grp-m', messageId: 'm-001', userId: 'u-jia' },
          rationale: '手动标注应回复该点名消息',
        },
      ],
      unlabeledOpportunities: [],
    });
    const multiReport = scorePredictions({
      labels: multiLabels,
      predictions: multiSendResult.predictions,
      policy: 'default',
    });
    expect(multiReport.metrics.missRate.value).toBe(0);
    expect(multiReport.integrity.complete).toBe(true);
    const multiComparison = comparePolicies({
      labels: multiLabels,
      baseline: policyInput(multiSendResult),
      candidate: policyInput(multiSendResult),
    });
    expect(multiComparison.comparability.status).toBe('not_comparable');
    expect(multiComparison.delta).toBeNull();
    expect(multiComparison.comparability.reasons.join(' ')).toMatch(/multiSendOpportunities=1/);
  });
});
