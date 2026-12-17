import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadReplayInput, type ReplayInput, type ReplayScenario } from './replay.js';
import {
  loadLabelsFile,
  scorePredictions,
  type BenchmarkLabels,
  type LabeledOpportunity,
} from './scorer.js';

const BENCHMARK_DIR = path.resolve(process.cwd(), 'examples', 'm7-benchmark');
const INPUT_PATH = path.join(BENCHMARK_DIR, 'replay-input.json');
const LABELS_PATH = path.join(BENCHMARK_DIR, 'labels.json');
const REQUIRED_CATEGORIES = [
  'interleaved',
  'wrong_quote',
  'already_answered',
  'retracted',
  'cross_group',
  'persona',
] as const;

function requireScenario(input: ReplayInput, id: string): ReplayScenario {
  const scenario = input.scenarios.find((candidate) => candidate.id === id);
  if (scenario === undefined) {
    throw new Error(`missing scenario ${id}`);
  }
  return scenario;
}

function requireLabel(
  labels: BenchmarkLabels,
  predicate: (opportunity: LabeledOpportunity) => boolean,
): LabeledOpportunity {
  const opportunity = labels.opportunities.find(predicate);
  if (opportunity === undefined) {
    throw new Error('expected label is missing');
  }
  return opportunity;
}

describe('M7 synthetic benchmark data', () => {
  it('keeps replayable inputs, decision anchors, manual labels, and unlabeled samples aligned', () => {
    const input = loadReplayInput(INPUT_PATH);
    const labels = loadLabelsFile(LABELS_PATH);
    const points = input.scenarios.flatMap((scenario) =>
      scenario.decisionPoints.map((point) => ({ ...point, scenarioId: scenario.id })),
    );
    const pointById = new Map(points.map((point) => [point.id, point]));

    expect(input.benchmark).toBe(labels.benchmark);
    expect(labels.annotationMethod).toBe('manual');
    expect(labels.opportunities).toHaveLength(14);
    expect(labels.unlabeledOpportunities).toHaveLength(1);
    expect(points).toHaveLength(labels.opportunities.length + labels.unlabeledOpportunities.length);

    const labeledIds = new Set(labels.opportunities.map((opportunity) => opportunity.id));
    const unlabeledIds = new Set(
      labels.unlabeledOpportunities.map((opportunity) => opportunity.id),
    );
    for (const id of labeledIds) {
      expect(unlabeledIds.has(id)).toBe(false);
    }
    for (const label of labels.opportunities) {
      const point = pointById.get(label.id);
      expect(point).toBeDefined();
      expect(point?.scenarioId).toBe(label.scenarioId);
      expect(point?.target).toEqual(label.target);
      expect(label.rationale.trim().length).toBeGreaterThan(10);
      expect(label.categories?.length).toBeGreaterThan(0);
    }
    for (const unlabeled of labels.unlabeledOpportunities) {
      const point = pointById.get(unlabeled.id);
      expect(point).toBeDefined();
      expect(point?.scenarioId).toBe(unlabeled.scenarioId);
      expect(unlabeled.note?.trim().length).toBeGreaterThan(0);
    }

    const categoryCounts = new Map<string, number>();
    for (const label of labels.opportunities) {
      for (const category of label.categories ?? []) {
        categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
      }
    }
    for (const category of REQUIRED_CATEGORIES) {
      expect(categoryCounts.get(category) ?? 0).toBeGreaterThan(0);
    }

    const kindCounts = { reply: 0, silence: 0, continuation: 0 };
    for (const label of labels.opportunities) {
      kindCounts[label.kind] += 1;
    }
    expect(kindCounts).toEqual({ reply: 7, silence: 6, continuation: 1 });
  });

  it('covers interleaving, wrong quote, already answered, retraction, cross-group, and persona cases', () => {
    const input = loadReplayInput(INPUT_PATH);
    const labels = loadLabelsFile(LABELS_PATH);
    const points = input.scenarios.flatMap((scenario) =>
      scenario.decisionPoints.map((point) => ({ ...point, scenarioId: scenario.id })),
    );
    const pointById = new Map(points.map((point) => [point.id, point]));

    const continuationLabel = requireLabel(labels, (label) => label.kind === 'continuation');
    const interleaved = requireScenario(input, continuationLabel.scenarioId);
    const botQuestionIndex = interleaved.events.findIndex(
      (event) => event.kind === 'message' && event.isSelf,
    );
    const continuationIndex = interleaved.events.findIndex(
      (event) => event.kind === 'message' && event.messageId === continuationLabel.target.messageId,
    );
    expect(botQuestionIndex).toBeGreaterThanOrEqual(0);
    expect(continuationIndex).toBeGreaterThan(botQuestionIndex);
    const interleavedNoise = interleaved.events
      .slice(botQuestionIndex + 1, continuationIndex)
      .filter(
        (event) =>
          event.kind === 'message' &&
          !event.isSelf &&
          event.sender.userId !== continuationLabel.target.userId,
      );
    expect(interleavedNoise.length).toBeGreaterThan(0);

    const wrongQuoteLabel = requireLabel(
      labels,
      (label) => label.categories?.includes('wrong_quote') === true && label.kind === 'reply',
    );
    const wrongQuote = requireScenario(input, wrongQuoteLabel.scenarioId);
    const wrongQuoteAnchor = wrongQuote.events.find(
      (event) => event.kind === 'message' && event.messageId === wrongQuoteLabel.target.messageId,
    );
    expect(wrongQuoteAnchor?.kind).toBe('message');
    if (wrongQuoteAnchor?.kind === 'message') {
      expect(
        wrongQuoteAnchor.segments.some(
          (segment) => segment.type === 'at' && segment.userId === 'u-bot',
        ),
      ).toBe(true);
    }
    expect(
      wrongQuote.events.some(
        (event) =>
          event.kind === 'message' && event.sender.userId !== wrongQuoteLabel.target.userId,
      ),
    ).toBe(true);

    const resolvedLabel = requireLabel(
      labels,
      (label) =>
        label.categories?.includes('already_answered') === true && label.kind === 'silence',
    );
    const resolved = requireScenario(input, resolvedLabel.scenarioId);
    const resolvedPoint = pointById.get(resolvedLabel.id);
    expect(resolvedPoint).toBeDefined();
    const resolutionEvents = resolved.events.filter(
      (event) =>
        event.kind === 'message' &&
        event.atMs <= (resolvedPoint?.atMs ?? -1) &&
        event.messageId !== resolvedLabel.target.messageId,
    );
    expect(resolutionEvents.length).toBeGreaterThanOrEqual(2);

    const recalledLabel = requireLabel(
      labels,
      (label) => label.categories?.includes('retracted') === true && label.kind === 'silence',
    );
    const retracted = requireScenario(input, recalledLabel.scenarioId);
    const recalledPoint = pointById.get(recalledLabel.id);
    expect(recalledPoint).toBeDefined();
    const recallEvent = retracted.events.find(
      (event) => event.kind === 'recall' && event.messageId === recalledLabel.target.messageId,
    );
    expect(recallEvent).toBeDefined();
    expect(recallEvent?.atMs ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
      recalledPoint?.atMs ?? -1,
    );

    const crossGroupLabels = labels.opportunities.filter(
      (label) => label.categories?.includes('cross_group') === true,
    );
    const crossGroupFirst = requireLabel(
      labels,
      (label) => label.categories?.includes('cross_group') === true,
    );
    const crossGroup = requireScenario(input, crossGroupFirst.scenarioId);
    expect(crossGroupLabels.length).toBeGreaterThanOrEqual(2);
    expect(new Set(crossGroupLabels.map((label) => label.target.groupId)).size).toBe(2);
    expect(
      new Set(
        crossGroup.events.filter((event) => event.kind === 'message').map((event) => event.groupId),
      ).size,
    ).toBe(2);

    const personaLabel = requireLabel(
      labels,
      (label) => label.categories?.includes('persona') === true,
    );
    const persona = requireScenario(input, personaLabel.scenarioId);
    expect(persona.persona?.interests.length ?? 0).toBeGreaterThan(0);
    expect(persona.persona?.taboos.length ?? 0).toBeGreaterThan(0);
    expect(labels.opportunities.filter((label) => label.scenarioId === persona.id)).toHaveLength(2);
  });

  it('uses opaque input ids and neutral metadata that do not encode expected answers', () => {
    const rawInput = readFileSync(INPUT_PATH, 'utf8');
    const input = loadReplayInput(INPUT_PATH);
    const labels = loadLabelsFile(LABELS_PATH);
    const answerWords =
      /(reply|silence|continuation|interleaved|wrong|quote|already|answered|retract|recall|cross|group|persona|interest|offtopic|unlabeled|已答|撤回|跨群|人格|交错|引用|沉默|回复|接续)/iu;
    const scenarioIds = new Set<string>();
    const metadataValues: string[] = [];
    for (const [index, scenario] of input.scenarios.entries()) {
      expect(scenario.id).toMatch(/^sc-\d{2}$/);
      expect(scenario.title).toBe(`合成场景 ${index + 1}`);
      expect(scenario.categories).toEqual(['synthetic']);
      scenarioIds.add(scenario.id);
      metadataValues.push(scenario.id, scenario.title, ...scenario.categories);
      for (const point of scenario.decisionPoints) {
        expect(point.id).toMatch(/^dp-\d{2}$/);
        metadataValues.push(point.id);
      }
    }
    for (const value of metadataValues) {
      expect(value).not.toMatch(answerWords);
    }

    const allLabelIds = [
      ...labels.opportunities.map((opportunity) => opportunity.id),
      ...labels.unlabeledOpportunities.map((opportunity) => opportunity.id),
    ];
    expect(new Set(allLabelIds).size).toBe(15);
    for (const id of allLabelIds) {
      expect(id).toMatch(/^dp-\d{2}$/);
      expect(id).not.toMatch(answerWords);
    }
    for (const label of labels.opportunities) {
      expect(scenarioIds.has(label.scenarioId)).toBe(true);
    }
    for (const unlabeled of labels.unlabeledOpportunities) {
      expect(scenarioIds.has(unlabeled.scenarioId ?? '')).toBe(true);
    }
    expect(rawInput).not.toMatch(
      /"rationale"|"expected"|"interleaved"|"wrong_quote"|"already_answered"|"retracted"|"cross_group"/,
    );
  });

  it('keeps input, labels, and files separate without shipping fabricated predictions', () => {
    const rawInput = readFileSync(INPUT_PATH, 'utf8');
    const rawLabels = readFileSync(LABELS_PATH, 'utf8');
    const input = loadReplayInput(INPUT_PATH);

    expect(readdirSync(BENCHMARK_DIR).sort()).toEqual([
      'README.md',
      'labels.json',
      'replay-input.json',
    ]);
    expect(rawInput).not.toMatch(
      /"rationale"|"opportunities"|"unlabeledOpportunities"|"annotationMethod"|"expectedDecision"/,
    );
    expect(rawLabels).not.toMatch(
      /"events"|"segments"|"sender"|"isSelf"|"replyToMessageId"|"platform"/,
    );
    for (const scenario of input.scenarios) {
      for (const event of scenario.events) {
        if (event.kind !== 'message') {
          continue;
        }
        expect(event.platform).toBe('sim');
        expect(event.groupId).toMatch(/^grp-[a-z]+$/);
        expect(event.messageId).toMatch(/^[a-z]+-\d{3}$/);
        expect(event.sender.userId).toMatch(/^u-(bot|jia|yi|bing)$/);
        for (const segment of event.segments) {
          if (segment.type === 'at') {
            expect(segment.userId).toMatch(/^u-(bot|jia|yi|bing)$/);
          }
        }
      }
      for (const point of scenario.decisionPoints) {
        expect(point.id).toMatch(/^dp-\d{2}$/);
      }
    }
  });

  it('reports zero denominators instead of green rates for empty shipped predictions', () => {
    const labels = loadLabelsFile(LABELS_PATH);
    const report = scorePredictions({
      labels,
      predictions: [],
      policy: 'empty-shipped-fixture',
    });

    expect(report.integrity).toMatchObject({
      kindCounts: { reply: 7, silence: 6, continuation: 1 },
      labeledOpportunities: 14,
      evaluatedOpportunities: 0,
      missingOpportunities: 14,
      unlabeledOpportunities: 1,
      coverage: 0,
      complete: false,
    });
    expect(report.metrics.missRate.status).toBe('zero_denominator');
    expect(report.metrics.missRate.annotated).toBe(8);
    expect(report.metrics.missRate.value).toBeNull();
    expect(report.metrics.falseInterjectionRate.status).toBe('zero_denominator');
    expect(report.metrics.falseInterjectionRate.annotated).toBe(6);
    expect(report.metrics.falseInterjectionRate.value).toBeNull();
    expect(report.metrics.continuationSuccessRate.status).toBe('zero_denominator');
    expect(report.metrics.continuationSuccessRate.annotated).toBe(1);
    expect(report.metrics.continuationSuccessRate.value).toBeNull();
  });
});
