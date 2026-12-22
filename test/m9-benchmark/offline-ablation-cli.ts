import { M9_BENCHMARK_ID, M9_RANDOM_SEED, runVariantEvaluation } from './evaluator.js';
import { M9_VARIANT_NAMES, getVariantSpec } from './scenarios.js';

async function main(): Promise<void> {
  const variants = [];
  for (const name of M9_VARIANT_NAMES) {
    const spec = getVariantSpec(name);
    const result = await runVariantEvaluation(spec, { includeRecordedRequests: false });
    variants.push({
      variant: result.variant,
      flags: result.flags,
      metrics: result.metrics,
      latency: result.latency,
      extraUsage: result.extraUsage,
      slots: result.slots,
      diagnostics: result.diagnostics,
    });
  }
  const output = {
    benchmark: M9_BENCHMARK_ID,
    onDemand: true,
    randomSeed: M9_RANDOM_SEED,
    variants: variants.map((entry) => ({
      variant: entry.variant,
      flags: entry.flags,
      summary: {
        missedReplies: entry.metrics.missedReplies,
        replyOpportunities: entry.metrics.replyOpportunities,
        falseInterjections: entry.metrics.falseInterjections,
        silenceOpportunities: entry.metrics.silenceOpportunities,
        followUpContinuations: entry.metrics.followUpContinuations,
        continuationOpportunities: entry.metrics.continuationOpportunities,
        irrelevantMemoryRecalls: entry.metrics.irrelevantMemoryRecalls,
        continuationMemoryChecks: entry.metrics.continuationMemoryChecks,
        crossMemberMisattributions: entry.metrics.crossMemberMisattributions,
        crossMemberChecks: entry.metrics.crossMemberChecks,
        simulatedLatencyMs: entry.latency.simulatedLatencyMs,
        simulatedExtraLatencyMs: entry.latency.simulatedExtraLatencyMs,
        totalExtraLlmCalls: entry.extraUsage.totalExtraLlmCalls,
        totalExtraTokens: entry.extraUsage.totalExtraTokens,
      },
      metrics: entry.metrics,
      latency: entry.latency,
      extraUsage: entry.extraUsage,
      slots: entry.slots,
      diagnostics: entry.diagnostics,
    })),
  };
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`m9 offline ablation failed: ${message}\n`);
  process.exitCode = 1;
});
