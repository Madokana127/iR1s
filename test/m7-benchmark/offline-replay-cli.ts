import path from 'node:path';
import { runComparisonReplay } from './offline-replay.js';
import { loadReplayInput } from './replay.js';
import { comparePolicies, loadLabelsFile } from './scorer.js';

async function main(): Promise<void> {
  const inputPath =
    process.argv[2] ?? path.resolve(process.cwd(), 'examples', 'm7-benchmark', 'replay-input.json');
  const labelsPath =
    process.argv[3] ?? path.resolve(process.cwd(), 'examples', 'm7-benchmark', 'labels.json');
  const input = loadReplayInput(inputPath);
  const { baseline, candidate } = await runComparisonReplay(input);
  const labels = loadLabelsFile(labelsPath);
  const comparison = comparePolicies({
    labels,
    baseline: {
      policy: baseline.policy,
      predictions: baseline.predictions,
      alignment: baseline.stats,
    },
    candidate: {
      policy: candidate.policy,
      predictions: candidate.predictions,
      alignment: candidate.stats,
    },
  });
  const output = {
    benchmark: comparison.benchmark,
    baseline: {
      policy: comparison.baseline.policy,
      metrics: comparison.baseline.metrics,
      integrity: comparison.baseline.integrity,
      replay: baseline.stats,
    },
    candidate: {
      policy: comparison.candidate.policy,
      metrics: comparison.candidate.metrics,
      integrity: comparison.candidate.integrity,
      replay: candidate.stats,
    },
    comparability: comparison.comparability,
    delta: comparison.delta,
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`offline replay failed: ${message}\n`);
  process.exitCode = 1;
});
