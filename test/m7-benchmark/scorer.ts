import { readFileSync } from 'node:fs';

export interface Target {
  readonly groupId: string;
  readonly messageId: string;
  readonly userId: string;
}

export type OpportunityKind = 'reply' | 'silence' | 'continuation';
export type Decision = 'reply' | 'silence';

export interface LabeledOpportunity {
  readonly id: string;
  readonly scenarioId: string;
  readonly kind: OpportunityKind;
  readonly target: Target;
  readonly rationale: string;
  readonly categories?: readonly string[];
}

export interface UnlabeledOpportunity {
  readonly id: string;
  readonly scenarioId?: string;
  readonly note?: string;
}

export interface BenchmarkLabels {
  readonly version: number;
  readonly benchmark: string;
  readonly annotationMethod: string;
  readonly opportunities: readonly LabeledOpportunity[];
  readonly unlabeledOpportunities: readonly UnlabeledOpportunity[];
}

export interface Prediction {
  readonly opportunityId: string;
  readonly decision: Decision;
  readonly target: Target;
}

export type MetricStatus = 'ok' | 'zero_samples' | 'zero_denominator';

export interface RateMetric {
  readonly status: MetricStatus;
  /** Failure count for miss/false-interjection rates; success count for continuation. */
  readonly numerator: number;
  /** Evaluated opportunities for this metric. */
  readonly denominator: number;
  /** All labeled opportunities for this metric, including unscored ones. */
  readonly annotated: number;
  readonly value: number | null;
}

export interface ScoreReport {
  readonly benchmark: string;
  readonly policy: string;
  readonly metrics: {
    readonly missRate: RateMetric;
    readonly falseInterjectionRate: RateMetric;
    readonly continuationSuccessRate: RateMetric;
  };
  readonly integrity: {
    readonly kindCounts: {
      readonly reply: number;
      readonly silence: number;
      readonly continuation: number;
    };
    readonly labeledOpportunities: number;
    readonly evaluatedOpportunities: number;
    readonly missingOpportunities: number;
    readonly duplicateOpportunities: number;
    readonly invalidOpportunities: number;
    readonly wrongTargetPredictions: number;
    readonly invalidPredictionRows: number;
    readonly unknownPredictionRows: number;
    readonly unlabeledOpportunities: number;
    readonly unlabeledPredictionRows: number;
    readonly unlabeledReplyPredictions: number;
    readonly unlabeledSilencePredictions: number;
    readonly coverage: number | null;
    readonly complete: boolean;
  };
}

export interface ComparisonAlignmentSummary {
  readonly alignmentClean: boolean;
  readonly wrongTargetSends: number;
  readonly multiSendOpportunities: number;
  readonly unmatchedSends: number;
  readonly missingPredictions: number;
}

export interface PolicyPredictionInput {
  readonly policy: string;
  readonly predictions: readonly unknown[];
  readonly alignment?: ComparisonAlignmentSummary;
}

export type ComparisonStatus = 'comparable' | 'not_comparable';

export interface MetricDenominatorSummary {
  readonly annotated: number;
  readonly evaluated: number;
  readonly status: MetricStatus;
}

export interface ComparisonMetricDenominators {
  readonly missRate: {
    readonly baseline: MetricDenominatorSummary;
    readonly candidate: MetricDenominatorSummary;
  };
  readonly falseInterjectionRate: {
    readonly baseline: MetricDenominatorSummary;
    readonly candidate: MetricDenominatorSummary;
  };
  readonly continuationSuccessRate: {
    readonly baseline: MetricDenominatorSummary;
    readonly candidate: MetricDenominatorSummary;
  };
}

export interface ComparisonComparability {
  readonly status: ComparisonStatus;
  readonly reasons: readonly string[];
  readonly denominators: ComparisonMetricDenominators;
}

export interface ComparisonDelta {
  readonly missRate: number;
  readonly falseInterjectionRate: number;
  readonly continuationSuccessRate: number;
}

export interface ComparisonReport {
  readonly benchmark: string;
  readonly baseline: ScoreReport;
  readonly candidate: ScoreReport;
  readonly comparability: ComparisonComparability;
  readonly delta: ComparisonDelta | null;
}

interface MetricAccumulator {
  annotated: number;
  evaluated: number;
  count: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${path} must be an object`);
  }
  return value;
}

function expectString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${path} must be a non-empty string`);
  }
  return value;
}

function expectOptionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return expectString(value, path);
}

function expectPositiveInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${path} must be a positive integer`);
  }
  return value;
}

function parseTarget(value: unknown, path: string): Target {
  const record = expectRecord(value, path);
  return {
    groupId: expectString(record['groupId'], `${path}.groupId`),
    messageId: expectString(record['messageId'], `${path}.messageId`),
    userId: expectString(record['userId'], `${path}.userId`),
  };
}

function parseTargetOrNull(value: unknown): Target | null {
  if (!isRecord(value)) {
    return null;
  }
  const groupId = value['groupId'];
  const messageId = value['messageId'];
  const userId = value['userId'];
  if (
    typeof groupId !== 'string' ||
    groupId.trim().length === 0 ||
    typeof messageId !== 'string' ||
    messageId.trim().length === 0 ||
    typeof userId !== 'string' ||
    userId.trim().length === 0
  ) {
    return null;
  }
  return { groupId, messageId, userId };
}

function parseOpportunityKind(value: unknown, path: string): OpportunityKind {
  if (value === 'reply' || value === 'silence' || value === 'continuation') {
    return value;
  }
  throw new Error(`${path} must be "reply", "silence", or "continuation"`);
}

export function parseLabels(raw: unknown): BenchmarkLabels {
  const record = expectRecord(raw, 'labels');
  const opportunitiesValue = record['opportunities'];
  if (!Array.isArray(opportunitiesValue)) {
    throw new Error('labels.opportunities must be an array');
  }
  const opportunities = opportunitiesValue.map((item: unknown, index: number) => {
    const path = `labels.opportunities[${index}]`;
    const opportunityRecord = expectRecord(item, path);
    const categoriesValue = opportunityRecord['categories'];
    if (categoriesValue !== undefined && !Array.isArray(categoriesValue)) {
      throw new Error(`${path}.categories must be an array`);
    }
    const categories =
      categoriesValue === undefined
        ? undefined
        : categoriesValue.map((category: unknown, categoryIndex: number) =>
            expectString(category, `${path}.categories[${categoryIndex}]`),
          );
    const opportunity: LabeledOpportunity = {
      id: expectString(opportunityRecord['id'], `${path}.id`),
      scenarioId: expectString(opportunityRecord['scenarioId'], `${path}.scenarioId`),
      kind: parseOpportunityKind(opportunityRecord['kind'], `${path}.kind`),
      target: parseTarget(opportunityRecord['target'], `${path}.target`),
      rationale: expectString(opportunityRecord['rationale'], `${path}.rationale`),
    };
    if (categories !== undefined) {
      return { ...opportunity, categories };
    }
    return opportunity;
  });
  const unlabeledValue = record['unlabeledOpportunities'] ?? [];
  if (!Array.isArray(unlabeledValue)) {
    throw new Error('labels.unlabeledOpportunities must be an array');
  }
  const unlabeledOpportunities = unlabeledValue.map((item: unknown, index: number) => {
    const path = `labels.unlabeledOpportunities[${index}]`;
    const unlabeledRecord = expectRecord(item, path);
    const scenarioId = expectOptionalString(unlabeledRecord['scenarioId'], `${path}.scenarioId`);
    const note = expectOptionalString(unlabeledRecord['note'], `${path}.note`);
    const unlabeled: UnlabeledOpportunity = {
      id: expectString(unlabeledRecord['id'], `${path}.id`),
    };
    if (scenarioId !== undefined && note !== undefined) {
      return { ...unlabeled, scenarioId, note };
    }
    if (scenarioId !== undefined) {
      return { ...unlabeled, scenarioId };
    }
    if (note !== undefined) {
      return { ...unlabeled, note };
    }
    return unlabeled;
  });
  const seenIds = new Set<string>();
  opportunities.forEach((opportunity, index) => {
    if (seenIds.has(opportunity.id)) {
      throw new Error(`labels.opportunities[${index}] duplicates id ${opportunity.id}`);
    }
    seenIds.add(opportunity.id);
  });
  unlabeledOpportunities.forEach((opportunity, index) => {
    if (seenIds.has(opportunity.id)) {
      throw new Error(`labels.unlabeledOpportunities[${index}] duplicates id ${opportunity.id}`);
    }
    seenIds.add(opportunity.id);
  });
  return {
    version: expectPositiveInteger(record['version'], 'labels.version'),
    benchmark: expectString(record['benchmark'], 'labels.benchmark'),
    annotationMethod: expectString(record['annotationMethod'], 'labels.annotationMethod'),
    opportunities,
    unlabeledOpportunities,
  };
}

export function loadLabelsFile(filePath: string): BenchmarkLabels {
  const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  return parseLabels(parsed);
}

export function parsePredictionJsonl(text: string): unknown[] {
  const normalized = text.startsWith(String.fromCharCode(0xfeff)) ? text.slice(1) : text;
  const rows: unknown[] = [];
  const lines = normalized.split(/\r?\n/);
  lines.forEach((line, index) => {
    if (line.trim().length === 0) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      rows.push(parsed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid prediction JSON on line ${index + 1}: ${detail}`, { cause: error });
    }
  });
  return rows;
}

export function loadPredictionRows(filePath: string): unknown[] {
  return parsePredictionJsonl(readFileSync(filePath, 'utf8'));
}

function extractRawOpportunityId(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const opportunityId = value['opportunityId'];
  if (typeof opportunityId !== 'string' || opportunityId.trim().length === 0) {
    return undefined;
  }
  return opportunityId;
}

function parsePredictionOrNull(value: unknown): Prediction | null {
  if (!isRecord(value)) {
    return null;
  }
  const opportunityId = value['opportunityId'];
  const decision = value['decision'];
  const target = parseTargetOrNull(value['target']);
  if (
    typeof opportunityId !== 'string' ||
    opportunityId.trim().length === 0 ||
    (decision !== 'reply' && decision !== 'silence') ||
    target === null
  ) {
    return null;
  }
  return { opportunityId, decision, target };
}

function targetsEqual(left: Target, right: Target): boolean {
  return (
    left.groupId === right.groupId &&
    left.messageId === right.messageId &&
    left.userId === right.userId
  );
}

function toMetric(accumulator: MetricAccumulator): RateMetric {
  if (accumulator.annotated === 0) {
    return { status: 'zero_samples', numerator: 0, denominator: 0, annotated: 0, value: null };
  }
  if (accumulator.evaluated === 0) {
    return {
      status: 'zero_denominator',
      numerator: 0,
      denominator: 0,
      annotated: accumulator.annotated,
      value: null,
    };
  }
  return {
    status: 'ok',
    numerator: accumulator.count,
    denominator: accumulator.evaluated,
    annotated: accumulator.annotated,
    value: accumulator.count / accumulator.evaluated,
  };
}

export function scorePredictions(params: {
  readonly labels: BenchmarkLabels;
  readonly predictions: readonly unknown[];
  readonly policy: string;
}): ScoreReport {
  const { labels, predictions, policy } = params;
  const labeledIds = new Set(labels.opportunities.map((opportunity) => opportunity.id));
  const unlabeledIds = new Set(labels.unlabeledOpportunities.map((opportunity) => opportunity.id));
  const grouped = new Map<string, Prediction[]>();
  const invalidOpportunityIds = new Set<string>();
  let invalidPredictionRows = 0;
  for (const rawPrediction of predictions) {
    const prediction = parsePredictionOrNull(rawPrediction);
    if (prediction === null) {
      invalidPredictionRows += 1;
      const rawId = extractRawOpportunityId(rawPrediction);
      if (rawId !== undefined) {
        invalidOpportunityIds.add(rawId);
      }
      continue;
    }
    const rows = grouped.get(prediction.opportunityId);
    if (rows === undefined) {
      grouped.set(prediction.opportunityId, [prediction]);
    } else {
      rows.push(prediction);
    }
  }

  const kindCounts = { reply: 0, silence: 0, continuation: 0 };
  const replyMetric: MetricAccumulator = { annotated: 0, evaluated: 0, count: 0 };
  const silenceMetric: MetricAccumulator = { annotated: 0, evaluated: 0, count: 0 };
  const continuationMetric: MetricAccumulator = { annotated: 0, evaluated: 0, count: 0 };
  let evaluatedOpportunities = 0;
  let missingOpportunities = 0;
  let duplicateOpportunities = 0;
  let invalidOpportunities = 0;
  let wrongTargetPredictions = 0;

  for (const opportunity of labels.opportunities) {
    kindCounts[opportunity.kind] += 1;
    if (opportunity.kind === 'silence') {
      silenceMetric.annotated += 1;
    } else {
      replyMetric.annotated += 1;
      if (opportunity.kind === 'continuation') {
        continuationMetric.annotated += 1;
      }
    }
    if (invalidOpportunityIds.has(opportunity.id)) {
      invalidOpportunities += 1;
      continue;
    }
    const rows = grouped.get(opportunity.id) ?? [];
    if (rows.length === 0) {
      missingOpportunities += 1;
      continue;
    }
    if (rows.length > 1) {
      duplicateOpportunities += 1;
      continue;
    }
    const prediction = rows[0];
    if (prediction === undefined) {
      continue;
    }
    evaluatedOpportunities += 1;
    const targetMatches = targetsEqual(prediction.target, opportunity.target);
    if (!targetMatches) {
      wrongTargetPredictions += 1;
    }
    if (opportunity.kind === 'silence') {
      silenceMetric.evaluated += 1;
      if (prediction.decision === 'reply') {
        silenceMetric.count += 1;
      }
      continue;
    }
    const answered = prediction.decision === 'reply' && targetMatches;
    replyMetric.evaluated += 1;
    if (!answered) {
      replyMetric.count += 1;
    }
    if (opportunity.kind === 'continuation') {
      continuationMetric.evaluated += 1;
      if (answered) {
        continuationMetric.count += 1;
      }
    }
  }

  let unknownPredictionRows = 0;
  let unlabeledPredictionRows = 0;
  let unlabeledReplyPredictions = 0;
  let unlabeledSilencePredictions = 0;
  for (const [opportunityId, rows] of grouped) {
    if (labeledIds.has(opportunityId)) {
      continue;
    }
    if (unlabeledIds.has(opportunityId)) {
      unlabeledPredictionRows += rows.length;
      for (const row of rows) {
        if (row.decision === 'reply') {
          unlabeledReplyPredictions += 1;
        } else {
          unlabeledSilencePredictions += 1;
        }
      }
      continue;
    }
    unknownPredictionRows += rows.length;
  }

  const labeledOpportunities = labels.opportunities.length;
  const coverage =
    labeledOpportunities === 0 ? null : evaluatedOpportunities / labeledOpportunities;
  const complete =
    labeledOpportunities > 0 &&
    evaluatedOpportunities === labeledOpportunities &&
    invalidPredictionRows === 0 &&
    unknownPredictionRows === 0;
  return {
    benchmark: labels.benchmark,
    policy,
    metrics: {
      missRate: toMetric(replyMetric),
      falseInterjectionRate: toMetric(silenceMetric),
      continuationSuccessRate: toMetric(continuationMetric),
    },
    integrity: {
      kindCounts,
      labeledOpportunities,
      evaluatedOpportunities,
      missingOpportunities,
      duplicateOpportunities,
      invalidOpportunities,
      wrongTargetPredictions,
      invalidPredictionRows,
      unknownPredictionRows,
      unlabeledOpportunities: unlabeledIds.size,
      unlabeledPredictionRows,
      unlabeledReplyPredictions,
      unlabeledSilencePredictions,
      coverage,
      complete,
    },
  };
}

const METRIC_NAMES = ['missRate', 'falseInterjectionRate', 'continuationSuccessRate'] as const;
type MetricName = (typeof METRIC_NAMES)[number];

function metricDelta(baseline: RateMetric, candidate: RateMetric): number {
  if (baseline.value === null || candidate.value === null) {
    throw new Error('metric value missing for comparable report');
  }
  return candidate.value - baseline.value;
}

function metricDenominatorSummary(
  report: ScoreReport,
  metricName: MetricName,
): MetricDenominatorSummary {
  const metric = report.metrics[metricName];
  return { annotated: metric.annotated, evaluated: metric.denominator, status: metric.status };
}

function buildComparability(
  baseline: ScoreReport,
  candidate: ScoreReport,
  baselineAlignment?: ComparisonAlignmentSummary,
  candidateAlignment?: ComparisonAlignmentSummary,
): ComparisonComparability {
  const reasons: string[] = [];
  const sides: readonly (readonly [string, ScoreReport])[] = [
    ['baseline', baseline],
    ['candidate', candidate],
  ];
  const alignments: readonly (readonly [string, ComparisonAlignmentSummary | undefined])[] = [
    ['baseline', baselineAlignment],
    ['candidate', candidateAlignment],
  ];
  for (const [side, report] of sides) {
    const integrity = report.integrity;
    if (!integrity.complete) {
      reasons.push(
        `${side} incomplete: evaluated ${integrity.evaluatedOpportunities}/${integrity.labeledOpportunities}, missing ${integrity.missingOpportunities}, duplicate ${integrity.duplicateOpportunities}, invalid ${integrity.invalidOpportunities}, invalidRows ${integrity.invalidPredictionRows}, unknownRows ${integrity.unknownPredictionRows}`,
      );
    }
  }
  for (const [side, alignment] of alignments) {
    if (alignment === undefined) {
      continue;
    }
    if (
      !alignment.alignmentClean ||
      alignment.wrongTargetSends > 0 ||
      alignment.multiSendOpportunities > 0 ||
      alignment.unmatchedSends > 0 ||
      alignment.missingPredictions > 0
    ) {
      reasons.push(
        `${side} replay alignment not clean: missingPredictions=${alignment.missingPredictions}, wrongTargetSends=${alignment.wrongTargetSends}, multiSendOpportunities=${alignment.multiSendOpportunities}, unmatchedSends=${alignment.unmatchedSends}`,
      );
    }
  }
  for (const metricName of METRIC_NAMES) {
    for (const [side, report] of sides) {
      const metric = report.metrics[metricName];
      if (metric.status !== 'ok') {
        reasons.push(
          `${side} ${metricName} unavailable: status=${metric.status}, annotated=${metric.annotated}, evaluated=${metric.denominator}`,
        );
      }
    }
    const baseSummary = metricDenominatorSummary(baseline, metricName);
    const candSummary = metricDenominatorSummary(candidate, metricName);
    if (
      baseSummary.annotated !== candSummary.annotated ||
      baseSummary.evaluated !== candSummary.evaluated
    ) {
      reasons.push(
        `${metricName} denominator mismatch: baseline annotated=${baseSummary.annotated} evaluated=${baseSummary.evaluated}; candidate annotated=${candSummary.annotated} evaluated=${candSummary.evaluated}`,
      );
    }
  }
  return {
    status: reasons.length === 0 ? 'comparable' : 'not_comparable',
    reasons,
    denominators: {
      missRate: {
        baseline: metricDenominatorSummary(baseline, 'missRate'),
        candidate: metricDenominatorSummary(candidate, 'missRate'),
      },
      falseInterjectionRate: {
        baseline: metricDenominatorSummary(baseline, 'falseInterjectionRate'),
        candidate: metricDenominatorSummary(candidate, 'falseInterjectionRate'),
      },
      continuationSuccessRate: {
        baseline: metricDenominatorSummary(baseline, 'continuationSuccessRate'),
        candidate: metricDenominatorSummary(candidate, 'continuationSuccessRate'),
      },
    },
  };
}

export function comparePolicies(params: {
  readonly labels: BenchmarkLabels;
  readonly baseline: PolicyPredictionInput;
  readonly candidate: PolicyPredictionInput;
}): ComparisonReport {
  const baseline = scorePredictions({
    labels: params.labels,
    predictions: params.baseline.predictions,
    policy: params.baseline.policy,
  });
  const candidate = scorePredictions({
    labels: params.labels,
    predictions: params.candidate.predictions,
    policy: params.candidate.policy,
  });
  const comparability = buildComparability(
    baseline,
    candidate,
    params.baseline.alignment,
    params.candidate.alignment,
  );
  const delta =
    comparability.status === 'comparable'
      ? {
          missRate: metricDelta(baseline.metrics.missRate, candidate.metrics.missRate),
          falseInterjectionRate: metricDelta(
            baseline.metrics.falseInterjectionRate,
            candidate.metrics.falseInterjectionRate,
          ),
          continuationSuccessRate: metricDelta(
            baseline.metrics.continuationSuccessRate,
            candidate.metrics.continuationSuccessRate,
          ),
        }
      : null;
  return {
    benchmark: params.labels.benchmark,
    baseline,
    candidate,
    comparability,
    delta,
  };
}
