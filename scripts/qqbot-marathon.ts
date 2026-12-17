import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { YAMLParseError, parse as parseYaml } from 'yaml';
import {
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  QqbotFatalCredentialError,
  QqbotFatalGatewayError,
  QqbotFatalSecurityError,
} from '../src/adapters/qqbot/index.js';
import { SystemClock, type SimClock } from '../src/adapters/sim/clock.js';
import { STOP_SIGNALS, createStopSignalHandler } from '../src/cli/signals.js';
import {
  APP_NAME,
  ConfigValidationError,
  ENV_PREFIX,
  SecretResolveError,
  expandHomePath,
  loadConfig,
  redactGroupIdForLog,
  resolveSecret,
  type AppConfig,
  type BehaviorActivity,
  type QqbotSendMode,
} from '../src/config/index.js';
import type { AdapterEvent, PlatformAdapter, Unsubscribe } from '../src/core/adapter.js';
import type { GateRandomSource } from '../src/core/gate.js';
import { PersonaLoadError, loadPersona } from '../src/core/persona.js';
import type { ResponderTurnRecord } from '../src/core/responder.js';
import {
  PRE_GATE_EXIT_REASONS,
  type PreGateExitReason,
  type SessionLogEntry,
} from '../src/core/session.js';
import { LlmError, type LlmClient } from '../src/llm/index.js';
import {
  BotRuntime,
  type CreateRuntimeOptions,
  type QqbotRuntimeTestOptions,
} from '../src/runtime/index.js';
import { DataDirLockError } from '../src/store/index.js';

export const MARATHON_DURATION_MS = 6 * 60 * 60 * 1_000;
export const MARATHON_HEARTBEAT_INTERVAL_MS = 60 * 1_000;
export const MARATHON_STARTUP_TIMEOUT_MS = 3 * 60 * 1_000;
export const MARATHON_LLM_KEY_ENV = `${ENV_PREFIX}MARATHON_LLM_KEY`;
export const MARATHON_SUMMARY_FILENAME = 'marathon-summary.json';
export const MARATHON_EVENTS_FILENAME = 'events.jsonl';
export const MARATHON_RUNS_DIRNAME = 'runs';
export const MARATHON_GENTLE_PERSONA_RELATIVE_PATH = 'examples/persona.mio-gentle.md';

const MAX_MARATHON_LLM_KEY_BYTES = 4_096;
const MARATHON_RUN_DIR_CREATE_ATTEMPTS = 16;
const MARATHON_RUN_SUFFIX_BYTES = 6;
const DEFAULT_SCRIPT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export type MarathonExitReason =
  | 'duration_completed'
  | 'signal_stop'
  | 'abort_signal'
  | 'adapter_fatal_error'
  | 'startup_timeout'
  | 'startup_failed'
  | 'stop_error'
  | 'summary_write_failed'
  | 'runtime_error';

export interface MarathonMemorySnapshot {
  readonly rssBytes: number;
  readonly heapTotalBytes: number;
  readonly heapUsedBytes: number;
  readonly externalBytes: number;
}

export interface MarathonTriggerResponderStats {
  readonly turns: number;
  readonly llmCalledTurns: number;
  readonly firstPlainTextIgnoredTurns: number;
  readonly firstExplicitSilenceMarkerTurns: number;
  readonly retriedTurns: number;
  readonly plainTextRetriedTurns: number;
  readonly retryRecoveredToSendPlan: number;
  readonly retryRecoveredToSilent: number;
  readonly retryStillFailed: number;
  readonly plainTextRetryRecoveredToSendPlan: number;
  readonly plainTextRetryRecoveredToSilent: number;
  readonly plainTextRetryStillFailed: number;
  readonly finalOutcomes: Readonly<Record<string, number>>;
  readonly protocolsUsed: Readonly<Record<string, number>>;
}

export const MARATHON_PRE_GATE_EXIT_REASON_KEYS = [...PRE_GATE_EXIT_REASONS, 'unknown'] as const;

export type MarathonPreGateExitReasonKey = (typeof MARATHON_PRE_GATE_EXIT_REASON_KEYS)[number];

export interface MarathonPreGateExitStats {
  readonly total: number;
  readonly reasons: Readonly<Record<MarathonPreGateExitReasonKey, number>>;
}

export const MARATHON_M8_PERSONA_FAILURE_CATEGORY_KEYS = [
  'file_not_found',
  'permission_denied',
  'invalid_content',
  'other',
] as const;

export type MarathonM8PersonaFailureCategoryKey =
  (typeof MARATHON_M8_PERSONA_FAILURE_CATEGORY_KEYS)[number];

export const MARATHON_M8_ADMIN_COMMAND_KEYS = [
  'memory_me',
  'forget_me',
  'remember_me',
  'memory_status',
  'forget_group',
  'mute',
  'unmute',
  'usage',
  'new_session',
  'reload',
  'persona',
  'activity',
] as const;

export type MarathonM8AdminCommandKey = (typeof MARATHON_M8_ADMIN_COMMAND_KEYS)[number];

export const MARATHON_M8_ADMIN_COMMAND_RESULT_KEYS = [
  'handled',
  'unauthorized',
  'duplicate_message',
  'invalid_args',
  'not_advanced',
  'session_unavailable',
  'reset_failed',
] as const;

export type MarathonM8AdminCommandResultKey =
  (typeof MARATHON_M8_ADMIN_COMMAND_RESULT_KEYS)[number];

export const MARATHON_M8_ADMIN_REPLY_SKIP_REASON_KEYS = [
  'admin_muted',
  'platform_unsendable',
] as const;

export type MarathonM8AdminReplySkipReasonKey =
  (typeof MARATHON_M8_ADMIN_REPLY_SKIP_REASON_KEYS)[number];

export const MARATHON_M8_MEMORY_SUMMARY_RUN_KEYS = [
  'job_completed',
  'job_failed',
  'batch_empty',
  'job_aborted',
] as const;

export type MarathonM8MemorySummaryRunKey = (typeof MARATHON_M8_MEMORY_SUMMARY_RUN_KEYS)[number];

export const MARATHON_M8_MEMORY_SKIP_REASON_KEYS = [
  'skipped_clearing',
  'skipped_interval',
  'skipped_threshold',
  'skipped_backoff',
  'skipped_hourly_cap',
  'skipped_budget',
] as const;

export type MarathonM8MemorySkipReasonKey = (typeof MARATHON_M8_MEMORY_SKIP_REASON_KEYS)[number];

export interface MarathonM8Metrics {
  readonly persona: {
    readonly refreshSuccesses: number;
    readonly refreshVersionChanges: number;
    readonly refreshFailuresByCategory: Readonly<
      Record<MarathonM8PersonaFailureCategoryKey, number>
    >;
  };
  readonly session: {
    readonly resetSuccesses: number;
    readonly generationAdvances: number;
  };
  readonly adminCommands: {
    readonly handledByCommand: Readonly<Record<MarathonM8AdminCommandKey, number>>;
    readonly byResult: Readonly<Record<MarathonM8AdminCommandResultKey, number>>;
    readonly unauthorizedRejections: number;
    readonly replySkippedByReason: Readonly<Record<MarathonM8AdminReplySkipReasonKey, number>>;
  };
  readonly groupStateHydration: {
    readonly hydrationFailed: number;
    readonly retries: number;
    readonly recoveries: number;
  };
  readonly contextIsolation: {
    readonly excludedStaleGenerationMessages: number;
    readonly excludedStalePersonaMessages: number;
  };
  readonly memory: {
    readonly summaryRuns: number;
    readonly skippedByReason: Readonly<Record<MarathonM8MemorySkipReasonKey, number>>;
  };
}

export interface MarathonGroupStats {
  readonly inboundMessages: number;
  readonly inboundMentionMessages: number;
  readonly inboundBotSenderMessages: number;
  readonly inboundBackfillMessages: number;
  readonly sendabilityChanges: {
    readonly sendable: number;
    readonly muted: number;
    readonly removed: number;
  };
  readonly gate: {
    readonly totalDecisions: number;
    readonly actions: Readonly<Record<string, number>>;
    readonly reasons: Readonly<Record<string, number>>;
  };
  readonly preGateExits: MarathonPreGateExitStats;
  readonly responder: {
    readonly turns: number;
    readonly llmCalledTurns: number;
    readonly retriedTurns: number;
    readonly outcomes: Readonly<Record<string, number>>;
    readonly protocolsUsed: Readonly<Record<string, number>>;
    readonly byTrigger: {
      readonly mention: MarathonTriggerResponderStats;
      readonly proactive: MarathonTriggerResponderStats;
    };
    readonly settledTokens: number;
  };
  readonly send: {
    readonly sentCount: number;
    readonly blockedReadOnlyCount: number;
    readonly rejectedCount: number;
    readonly skippedCount: number;
    readonly unknownCount: number;
  };
}

export interface MarathonAmbiguousAttribution {
  readonly hasAmbiguity: boolean;
  readonly candidateGroupAliases: readonly string[];
  readonly totalGateDecisions: number;
  readonly gateActions: Readonly<Record<string, number>>;
  readonly gateReasons: Readonly<Record<string, number>>;
  readonly preGateExits: MarathonPreGateExitStats;
  readonly responderTurns: number;
  readonly llmCalledTurns: number;
  readonly responderRetriedTurns: number;
  readonly responderOutcomes: Readonly<Record<string, number>>;
  readonly responderProtocolsUsed: Readonly<Record<string, number>>;
  readonly responderByTrigger: {
    readonly mention: MarathonTriggerResponderStats;
    readonly proactive: MarathonTriggerResponderStats;
  };
  readonly settledTokens: number;
  readonly sentCount: number;
  readonly blockedReadOnlyCount: number;
  readonly rejectedCount: number;
  readonly skippedCount: number;
  readonly unknownCount: number;
}

export interface MarathonBudgetDaySummary {
  readonly dayKey: string;
  readonly globalUsedTokens: number;
  readonly globalReservedTokens: number;
  readonly perGroup: Readonly<
    Record<string, { readonly usedTokens: number; readonly reservedTokens: number }>
  >;
}

export type MarathonShadowStatus = 'disabled' | 'active' | 'stopped' | 'unavailable';

export type MarathonShadowUnavailableReason =
  'method_unavailable' | 'read_failed' | 'report_missing' | 'invalid_report';

const SHADOW_UNDECIDED_REASON_KEYS = [
  'semantic_judgment_required',
  'recalled_before_decision',
  'shadow_error',
  'state_limit',
  'shadow_stopped_before_decision',
  'shadow_disabled_before_decision',
] as const;

export type MarathonShadowUndecidedReasonKey =
  (typeof SHADOW_UNDECIDED_REASON_KEYS)[number] | 'unknown';

export interface MarathonShadowSummary {
  readonly configuredEnabled: boolean;
  readonly reportAvailable: boolean;
  readonly status: MarathonShadowStatus;
  readonly unavailableReason: MarathonShadowUnavailableReason | null;
  readonly policy: 'm7-candidate-zero-model' | null;
  readonly limits: {
    readonly maxGroups: number | null;
    readonly maxTrackedMessagesPerGroup: number | null;
    readonly maxOpportunitiesPerGroup: number | null;
    readonly maxPendingWindowsPerGroup: number | null;
    readonly maxInboundEventsPerMinute: number | null;
    readonly maxFlushStepsPerEvent: number | null;
  };
  readonly modelCalls: number | null;
  readonly modelTokens: number | null;
  readonly groups: {
    readonly observed: number | null;
    readonly tracked: number | null;
    readonly limited: number | null;
  };
  readonly events: {
    readonly inboundMessages: number | null;
    readonly recalls: number | null;
    readonly ignored: number | null;
    readonly overloadDropped: number | null;
    readonly stateLimitDropped: number | null;
    readonly flushLimitHits: number | null;
    readonly coalescedNonTriggerMessages: number | null;
    readonly preSendReevaluations: number | null;
    readonly preSendSkips: number | null;
    readonly errors: number | null;
  };
  readonly candidateDecisions: {
    readonly reply: number | null;
    readonly silence: number | null;
    readonly undecided: number | null;
    readonly pending: number | null;
  };
  readonly undecidedReasons: Readonly<Record<MarathonShadowUndecidedReasonKey, number | null>>;
  readonly mainDecisions: {
    readonly reply: number | null;
    readonly silence: number | null;
    readonly ignored: number | null;
  };
  readonly alignment: {
    readonly comparablePairs: number | null;
    readonly candidateReplyMainSilence: number | null;
    readonly candidateSilenceMainReply: number | null;
    readonly bothReply: number | null;
    readonly bothSilence: number | null;
    readonly candidateUndecidedWithMain: number | null;
    readonly candidateOnly: number | null;
    readonly candidateUndecidedOnly: number | null;
    readonly mainOnly: number | null;
    readonly pendingWithoutMain: number | null;
    readonly unmatchedCandidateDecisions: number | null;
    readonly unmatchedMainDecisions: number | null;
  };
  readonly incrementalCost: {
    readonly candidateEvaluations: number | null;
    readonly flushSteps: number | null;
    readonly modelCalls: number | null;
    readonly modelTokens: number | null;
  };
  readonly latency: {
    readonly count: number | null;
    readonly totalDelayMs: number | null;
    readonly maxDelayMs: number | null;
    readonly averageDelayMs: number | null;
  };
  readonly state: {
    readonly groups: number | null;
    readonly messages: number | null;
    readonly opportunities: number | null;
  };
}

type MarathonShadowReadableSummary = Omit<
  MarathonShadowSummary,
  'configuredEnabled' | 'reportAvailable' | 'unavailableReason'
>;

export interface MarathonSummaryReport {
  readonly schemaVersion: 1;
  readonly mode: 'qqbot-marathon-readonly' | 'qqbot-marathon-send';
  readonly status: 'running' | 'completed' | 'stopped' | 'failed';
  readonly configSummary: {
    readonly adapter: 'qqbot';
    readonly allowAllGroups: true;
    readonly readAllMessages: true;
    readonly allowSend: boolean;
    readonly sendMode: QqbotSendMode;
    readonly behaviorActivity: BehaviorActivity;
    readonly retryProactivePlainText: boolean;
    readonly dailyTokenBudget: number;
    readonly perGroupDailyTokenBudget: number | null;
  };
  readonly timing: {
    readonly gatewayReady: boolean;
    readonly startedAtIso: string | null;
    readonly endedAtIso: string | null;
    readonly targetDurationMs: number;
    readonly actualDurationMs: number;
    readonly heartbeatIntervalMs: number;
    readonly heartbeatCount: number;
  };
  readonly exit: {
    readonly reason: MarathonExitReason | null;
    readonly code: 0 | 1 | null;
    readonly errorCategory: string | null;
  };
  readonly groups: {
    readonly activeGroupsCount: number;
    readonly observedGroupsCount: number;
    readonly totalInboundMessages: number;
    readonly totalGateDecisions: number;
    readonly preGateExits: MarathonPreGateExitStats;
    readonly perGroup: Readonly<Record<string, MarathonGroupStats>>;
    readonly ambiguousAttribution: MarathonAmbiguousAttribution;
  };
  readonly send: {
    readonly allowSend: boolean;
    readonly sendMode: QqbotSendMode;
    readonly actualSentCount: number;
    readonly dailySendLedgerCount: number | null;
    readonly plannedSegmentsCount: number;
    readonly blockedReadOnlyCount: number;
    readonly rejectedCount: number;
    readonly skippedCount: number;
    readonly unknownCount: number;
    readonly blockedReasons: Readonly<Record<string, number>>;
  };
  readonly modelAndBudget: {
    readonly llmCalledTurns: number;
    readonly retriedTurns: number;
    readonly outcomes: Readonly<Record<string, number>>;
    readonly protocolsUsed: Readonly<Record<string, number>>;
    readonly byTrigger: {
      readonly mention: MarathonTriggerResponderStats;
      readonly proactive: MarathonTriggerResponderStats;
    };
    readonly reportedUsageTurns: number;
    readonly missingUsageTurns: number;
    readonly reportedInputTokens: number;
    readonly reportedOutputTokens: number;
    readonly reportedTotalTokens: number;
    readonly responderSettledTokens: number;
    readonly dailyTokenBudget: number;
    readonly perGroupDailyTokenBudget: number | null;
    readonly budgetDays: readonly MarathonBudgetDaySummary[];
    readonly latestDayRemainingTokens: number | null;
    readonly errorCategories: Readonly<Record<string, number>>;
    readonly errorStatusCodes: Readonly<Record<string, number>>;
  };
  readonly reconnectsAndErrors: {
    readonly gatewayConnectCount: number;
    readonly gatewayReconnectCount: number;
    readonly gatewayOp7Count: number;
    readonly gatewayOp9Count: number;
    readonly gatewayHeartbeatTimeoutCount: number;
    readonly gatewayCloseCodes: Readonly<Record<string, number>>;
    readonly runtimeWarnCount: number;
    readonly runtimeErrorCount: number;
    readonly runtimeWarningsByComponent: Readonly<Record<string, number>>;
    readonly runtimeErrorsByComponent: Readonly<Record<string, number>>;
    readonly sessionWarningsByReason: Readonly<Record<string, number>>;
    readonly sessionErrorsByPhase: Readonly<Record<string, number>>;
    readonly summaryWriteFailureCount: number;
    readonly fatalErrorCategory: string | null;
  };
  readonly m8: MarathonM8Metrics;
  readonly shadowComparison: MarathonShadowSummary;
  readonly memory: {
    readonly sampleCount: number;
    readonly initial: MarathonMemorySnapshot | null;
    readonly peak: MarathonMemorySnapshot | null;
    readonly final: MarathonMemorySnapshot | null;
  };
  readonly missingSamples: readonly string[];
  readonly missingSampleNotes: readonly string[];
}

export interface MarathonPaths {
  readonly rootDir: string;
  readonly instanceDir: string;
  readonly configPath: string;
  readonly personaPath: string;
  readonly dataDir: string;
  readonly runsDir: string;
  readonly secretFilePath: string;
  readonly summaryPath: string;
  readonly runDir?: string;
  readonly eventsPath?: string;
}

export interface RunQqbotMarathonOptions {
  readonly argv?: readonly string[];
  readonly rootDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly clock?: SimClock;
  readonly random?: GateRandomSource;
  readonly durationMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly startupTimeoutMs?: number;
  readonly adapter?: PlatformAdapter;
  readonly llmClient?: LlmClient;
  readonly visionLlmClient?: LlmClient;
  readonly qqbotTestOptions?: QqbotRuntimeTestOptions;
  /** Test-only runtime factory override for deterministic offline shadow-summary tests. */
  readonly runtimeFactory?: (options: CreateRuntimeOptions) => Promise<BotRuntime>;
  readonly memoryUsageFn?: () => NodeJS.MemoryUsage;
  readonly signal?: AbortSignal;
  readonly registerSignals?: boolean;
  readonly forceExit?: (code: number) => void;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
  readonly onGatewayReady?: (runtime: BotRuntime) => void;
}

export interface RunQqbotMarathonResult {
  readonly exitCode: 0 | 1;
  readonly exitReason: MarathonExitReason | 'preflight_failed' | 'help';
  readonly summaryPath: string | null;
  readonly summary: MarathonSummaryReport | null;
}

interface MutableGroupInboundStats {
  inboundMessages: number;
  inboundMentionMessages: number;
  inboundBotSenderMessages: number;
  inboundBackfillMessages: number;
  sendabilityChanges: {
    sendable: number;
    muted: number;
    removed: number;
  };
}

interface MutableTriggerResponderStats {
  turns: number;
  llmCalledTurns: number;
  firstPlainTextIgnoredTurns: number;
  firstExplicitSilenceMarkerTurns: number;
  retriedTurns: number;
  plainTextRetriedTurns: number;
  retryRecoveredToSendPlan: number;
  retryRecoveredToSilent: number;
  retryStillFailed: number;
  plainTextRetryRecoveredToSendPlan: number;
  plainTextRetryRecoveredToSilent: number;
  plainTextRetryStillFailed: number;
  finalOutcomes: Record<string, number>;
  protocolsUsed: Record<string, number>;
}

interface MutableRedactedLogStats {
  gateTotalDecisions: number;
  gateActions: Record<string, number>;
  gateReasons: Record<string, number>;
  preGateExits: MutablePreGateExitStats;
  responderTurns: number;
  responderLlmCalledTurns: number;
  responderRetriedTurns: number;
  responderOutcomes: Record<string, number>;
  responderProtocolsUsed: Record<string, number>;
  responderByTrigger: {
    mention: MutableTriggerResponderStats;
    proactive: MutableTriggerResponderStats;
  };
  responderSettledTokens: number;
  sentCount: number;
  blockedReadOnlyCount: number;
  rejectedCount: number;
  skippedCount: number;
  unknownCount: number;
}

interface MutablePreGateExitStats {
  total: number;
  reasons: Record<MarathonPreGateExitReasonKey, number>;
}

type PreflightOutcome =
  | {
      readonly ok: true;
      readonly paths: MarathonPaths;
      readonly config: AppConfig;
      readonly retryProactivePlainTextDefaulted: boolean;
      readonly isolatedEnv: NodeJS.ProcessEnv;
      readonly warnings: readonly string[];
    }
  | {
      readonly ok: false;
      readonly paths: MarathonPaths;
      readonly errors: readonly string[];
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readClockMonotonicMs(clock: SimClock): number {
  return typeof clock.monotonicNow === 'function' ? clock.monotonicNow() : clock.now();
}

function incrementCounter(record: Record<string, number>, key: string, delta = 1): void {
  record[key] = (record[key] ?? 0) + delta;
}

function mergeCounters(
  target: Record<string, number>,
  source: Readonly<Record<string, number>>,
): void {
  for (const [key, value] of Object.entries(source)) {
    incrementCounter(target, key, value);
  }
}

function cloneSortedCounters(source: Readonly<Record<string, number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const key of Object.keys(source).sort((left, right) => left.localeCompare(right))) {
    result[key] = source[key] ?? 0;
  }
  return result;
}

const SHADOW_LIMIT_KEYS = [
  'maxGroups',
  'maxTrackedMessagesPerGroup',
  'maxOpportunitiesPerGroup',
  'maxPendingWindowsPerGroup',
  'maxInboundEventsPerMinute',
  'maxFlushStepsPerEvent',
] as const;
const SHADOW_GROUP_KEYS = ['observed', 'tracked', 'limited'] as const;
const SHADOW_EVENT_KEYS = [
  'inboundMessages',
  'recalls',
  'ignored',
  'overloadDropped',
  'stateLimitDropped',
  'flushLimitHits',
  'coalescedNonTriggerMessages',
  'preSendReevaluations',
  'preSendSkips',
  'errors',
] as const;
const SHADOW_CANDIDATE_DECISION_KEYS = ['reply', 'silence', 'undecided', 'pending'] as const;
const SHADOW_MAIN_DECISION_KEYS = ['reply', 'silence', 'ignored'] as const;
const SHADOW_ALIGNMENT_KEYS = [
  'comparablePairs',
  'candidateReplyMainSilence',
  'candidateSilenceMainReply',
  'bothReply',
  'bothSilence',
  'candidateUndecidedWithMain',
  'candidateOnly',
  'candidateUndecidedOnly',
  'mainOnly',
  'pendingWithoutMain',
  'unmatchedCandidateDecisions',
  'unmatchedMainDecisions',
] as const;
const SHADOW_INCREMENTAL_COST_KEYS = [
  'candidateEvaluations',
  'flushSteps',
  'modelCalls',
  'modelTokens',
] as const;
const SHADOW_STATE_KEYS = ['groups', 'messages', 'opportunities'] as const;
const PRE_GATE_EXIT_REASON_WHITELIST = new Set<string>(PRE_GATE_EXIT_REASONS);

function createZeroFixedCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  const result = {} as Record<K, number>;
  for (const key of keys) {
    result[key] = 0;
  }
  return result;
}

function sanitizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function cloneFixedCounts<K extends string>(
  keys: readonly K[],
  source: unknown,
): Record<K, number> {
  const record = asRecord(source);
  const result = {} as Record<K, number>;
  for (const key of keys) {
    result[key] = sanitizeCount(record[key]);
  }
  return result;
}

function normalizeFixedEnumKey<K extends string>(raw: unknown, keys: readonly K[]): K | null {
  if (typeof raw !== 'string' || !(keys as readonly string[]).includes(raw)) {
    return null;
  }
  return raw as K;
}

function formatM8SummaryCompact(m8: MarathonM8Metrics): string {
  const persona = m8.persona;
  const personaFailures = persona.refreshFailuresByCategory;
  const session = m8.session;
  const admin = m8.adminCommands;
  const adminSkipped = admin.replySkippedByReason;
  const hydration = m8.groupStateHydration;
  const context = m8.contextIsolation;
  const memorySkips = m8.memory.skippedByReason;
  return [
    `personaOk=${persona.refreshSuccesses}`,
    `personaChanged=${persona.refreshVersionChanges}`,
    `personaFailures=file_not_found:${personaFailures.file_not_found};permission_denied:${personaFailures.permission_denied};invalid_content:${personaFailures.invalid_content};other:${personaFailures.other}`,
    `resets=${session.resetSuccesses}`,
    `genAdvances=${session.generationAdvances}`,
    `adminUnauthorized=${admin.unauthorizedRejections}`,
    `adminReplySkipped=admin_muted:${adminSkipped.admin_muted};platform_unsendable:${adminSkipped.platform_unsendable}`,
    `hydrationFailed=${hydration.hydrationFailed}`,
    `hydrationRetries=${hydration.retries}`,
    `hydrationRecoveries=${hydration.recoveries}`,
    `contextExcludedGen=${context.excludedStaleGenerationMessages}`,
    `contextExcludedPersona=${context.excludedStalePersonaMessages}`,
    `memoryJobs=${m8.memory.summaryRuns}`,
    `memorySkips=skipped_clearing:${memorySkips.skipped_clearing};skipped_interval:${memorySkips.skipped_interval};skipped_threshold:${memorySkips.skipped_threshold};skipped_backoff:${memorySkips.skipped_backoff};skipped_hourly_cap:${memorySkips.skipped_hourly_cap};skipped_budget:${memorySkips.skipped_budget}`,
  ].join(',');
}

export function buildWhitelistedM8Metrics(m8: MarathonM8Metrics): MarathonM8Metrics {
  const raw = asRecord(m8);
  const rawPersona = asRecord(raw['persona']);
  const rawSession = asRecord(raw['session']);
  const rawAdmin = asRecord(raw['adminCommands']);
  const rawHydration = asRecord(raw['groupStateHydration']);
  const rawContext = asRecord(raw['contextIsolation']);
  const rawMemory = asRecord(raw['memory']);
  return {
    persona: {
      refreshSuccesses: sanitizeCount(rawPersona['refreshSuccesses']),
      refreshVersionChanges: sanitizeCount(rawPersona['refreshVersionChanges']),
      refreshFailuresByCategory: cloneFixedCounts(
        MARATHON_M8_PERSONA_FAILURE_CATEGORY_KEYS,
        rawPersona['refreshFailuresByCategory'],
      ),
    },
    session: {
      resetSuccesses: sanitizeCount(rawSession['resetSuccesses']),
      generationAdvances: sanitizeCount(rawSession['generationAdvances']),
    },
    adminCommands: {
      handledByCommand: cloneFixedCounts(
        MARATHON_M8_ADMIN_COMMAND_KEYS,
        rawAdmin['handledByCommand'],
      ),
      byResult: cloneFixedCounts(MARATHON_M8_ADMIN_COMMAND_RESULT_KEYS, rawAdmin['byResult']),
      unauthorizedRejections: sanitizeCount(rawAdmin['unauthorizedRejections']),
      replySkippedByReason: cloneFixedCounts(
        MARATHON_M8_ADMIN_REPLY_SKIP_REASON_KEYS,
        rawAdmin['replySkippedByReason'],
      ),
    },
    groupStateHydration: {
      hydrationFailed: sanitizeCount(rawHydration['hydrationFailed']),
      retries: sanitizeCount(rawHydration['retries']),
      recoveries: sanitizeCount(rawHydration['recoveries']),
    },
    contextIsolation: {
      excludedStaleGenerationMessages: sanitizeCount(rawContext['excludedStaleGenerationMessages']),
      excludedStalePersonaMessages: sanitizeCount(rawContext['excludedStalePersonaMessages']),
    },
    memory: {
      summaryRuns: sanitizeCount(rawMemory['summaryRuns']),
      skippedByReason: cloneFixedCounts(
        MARATHON_M8_MEMORY_SKIP_REASON_KEYS,
        rawMemory['skippedByReason'],
      ),
    },
  };
}

function createEmptyPreGateExitStats(): MutablePreGateExitStats {
  const reasons = {} as Record<MarathonPreGateExitReasonKey, number>;
  for (const key of MARATHON_PRE_GATE_EXIT_REASON_KEYS) {
    reasons[key] = 0;
  }
  return { total: 0, reasons };
}

function normalizePreGateExitReason(raw: unknown): MarathonPreGateExitReasonKey {
  if (typeof raw === 'string' && PRE_GATE_EXIT_REASON_WHITELIST.has(raw)) {
    return raw as PreGateExitReason;
  }
  return 'unknown';
}

function recordPreGateExit(
  target: MutablePreGateExitStats,
  reason: MarathonPreGateExitReasonKey,
): void {
  target.total += 1;
  target.reasons[reason] += 1;
}

function mergePreGateExitStats(
  target: MutablePreGateExitStats,
  source: MutablePreGateExitStats,
): void {
  target.total += source.total;
  for (const key of MARATHON_PRE_GATE_EXIT_REASON_KEYS) {
    target.reasons[key] += source.reasons[key];
  }
}

function clonePreGateExitStats(source: MutablePreGateExitStats): MarathonPreGateExitStats {
  const reasons = {} as Record<MarathonPreGateExitReasonKey, number>;
  for (const key of MARATHON_PRE_GATE_EXIT_REASON_KEYS) {
    reasons[key] = source.reasons[key];
  }
  return {
    total: source.total,
    reasons,
  };
}

function formatPreGateExitsCompact(stats: MarathonPreGateExitStats): string {
  if (stats.total === 0) {
    return '0';
  }
  const parts: string[] = [];
  for (const key of MARATHON_PRE_GATE_EXIT_REASON_KEYS) {
    const count = stats.reasons[key];
    if (count > 0) {
      parts.push(`${key}:${count}`);
    }
  }
  return parts.length > 0 ? `${stats.total}(${parts.join(',')})` : String(stats.total);
}

function readShadowCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readShadowNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function readShadowCountRecord<K extends string>(
  raw: unknown,
  keys: readonly K[],
): Record<K, number> | null {
  if (!isRecord(raw)) {
    return null;
  }
  const result = {} as Record<K, number>;
  for (const key of keys) {
    const count = readShadowCount(raw[key]);
    if (count === null) {
      return null;
    }
    result[key] = count;
  }
  return result;
}

function normalizeShadowUndecidedReasons(
  raw: unknown,
): Record<MarathonShadowUndecidedReasonKey, number> | null {
  if (!isRecord(raw)) {
    return null;
  }
  const result: Record<MarathonShadowUndecidedReasonKey, number> = {
    semantic_judgment_required: 0,
    recalled_before_decision: 0,
    shadow_error: 0,
    state_limit: 0,
    shadow_stopped_before_decision: 0,
    shadow_disabled_before_decision: 0,
    unknown: 0,
  };
  const whitelist = new Set<string>(SHADOW_UNDECIDED_REASON_KEYS);
  for (const [key, rawValue] of Object.entries(raw)) {
    const count = readShadowCount(rawValue);
    if (count === null) {
      return null;
    }
    if (whitelist.has(key)) {
      result[key as (typeof SHADOW_UNDECIDED_REASON_KEYS)[number]] = count;
    } else {
      const combined = result.unknown + count;
      if (!Number.isSafeInteger(combined)) {
        return null;
      }
      result.unknown = combined;
    }
  }
  return result;
}

function normalizeShadowReport(raw: Record<string, unknown>): MarathonShadowReadableSummary | null {
  const status = raw['status'];
  if (status !== 'disabled' && status !== 'active' && status !== 'stopped') {
    return null;
  }
  if (raw['policy'] !== 'm7-candidate-zero-model') {
    return null;
  }
  const limits = readShadowCountRecord(raw['limits'], SHADOW_LIMIT_KEYS);
  const groups = readShadowCountRecord(raw['groups'], SHADOW_GROUP_KEYS);
  const events = readShadowCountRecord(raw['events'], SHADOW_EVENT_KEYS);
  const candidateDecisions = readShadowCountRecord(
    raw['candidateDecisions'],
    SHADOW_CANDIDATE_DECISION_KEYS,
  );
  const undecidedReasons = normalizeShadowUndecidedReasons(raw['undecidedReasons']);
  const mainDecisions = readShadowCountRecord(raw['mainDecisions'], SHADOW_MAIN_DECISION_KEYS);
  const alignment = readShadowCountRecord(raw['alignment'], SHADOW_ALIGNMENT_KEYS);
  const incrementalCost = readShadowCountRecord(
    raw['incrementalCost'],
    SHADOW_INCREMENTAL_COST_KEYS,
  );
  const state = readShadowCountRecord(raw['state'], SHADOW_STATE_KEYS);
  const modelCalls = readShadowCount(raw['modelCalls']);
  const modelTokens = readShadowCount(raw['modelTokens']);
  const rawLatency = raw['latency'];
  if (!isRecord(rawLatency)) {
    return null;
  }
  const latencyCount = readShadowCount(rawLatency['count']);
  const totalDelayMs = readShadowNonNegativeNumber(rawLatency['totalDelayMs']);
  const maxDelayMs = readShadowNonNegativeNumber(rawLatency['maxDelayMs']);
  const rawAverageDelayMs = rawLatency['averageDelayMs'];
  let averageDelayMs: number | null;
  if (rawAverageDelayMs === null) {
    averageDelayMs = null;
  } else {
    averageDelayMs = readShadowNonNegativeNumber(rawAverageDelayMs);
    if (averageDelayMs === null) {
      return null;
    }
  }
  if (
    limits === null ||
    groups === null ||
    events === null ||
    candidateDecisions === null ||
    undecidedReasons === null ||
    mainDecisions === null ||
    alignment === null ||
    incrementalCost === null ||
    state === null ||
    modelCalls === null ||
    modelTokens === null ||
    latencyCount === null ||
    totalDelayMs === null ||
    maxDelayMs === null
  ) {
    return null;
  }
  return {
    status,
    policy: 'm7-candidate-zero-model',
    limits,
    modelCalls,
    modelTokens,
    groups,
    events,
    candidateDecisions,
    undecidedReasons,
    mainDecisions,
    alignment,
    incrementalCost,
    latency: { count: latencyCount, totalDelayMs, maxDelayMs, averageDelayMs },
    state,
  };
}

function createUnavailableShadowSummary(
  configuredEnabled: boolean,
  unavailableReason: MarathonShadowUnavailableReason,
): MarathonShadowSummary {
  return {
    configuredEnabled,
    reportAvailable: false,
    status: 'unavailable',
    unavailableReason,
    policy: null,
    limits: {
      maxGroups: null,
      maxTrackedMessagesPerGroup: null,
      maxOpportunitiesPerGroup: null,
      maxPendingWindowsPerGroup: null,
      maxInboundEventsPerMinute: null,
      maxFlushStepsPerEvent: null,
    },
    modelCalls: null,
    modelTokens: null,
    groups: { observed: null, tracked: null, limited: null },
    events: {
      inboundMessages: null,
      recalls: null,
      ignored: null,
      overloadDropped: null,
      stateLimitDropped: null,
      flushLimitHits: null,
      coalescedNonTriggerMessages: null,
      preSendReevaluations: null,
      preSendSkips: null,
      errors: null,
    },
    candidateDecisions: { reply: null, silence: null, undecided: null, pending: null },
    undecidedReasons: {
      semantic_judgment_required: null,
      recalled_before_decision: null,
      shadow_error: null,
      state_limit: null,
      shadow_stopped_before_decision: null,
      shadow_disabled_before_decision: null,
      unknown: null,
    },
    mainDecisions: { reply: null, silence: null, ignored: null },
    alignment: {
      comparablePairs: null,
      candidateReplyMainSilence: null,
      candidateSilenceMainReply: null,
      bothReply: null,
      bothSilence: null,
      candidateUndecidedWithMain: null,
      candidateOnly: null,
      candidateUndecidedOnly: null,
      mainOnly: null,
      pendingWithoutMain: null,
      unmatchedCandidateDecisions: null,
      unmatchedMainDecisions: null,
    },
    incrementalCost: {
      candidateEvaluations: null,
      flushSteps: null,
      modelCalls: null,
      modelTokens: null,
    },
    latency: { count: null, totalDelayMs: null, maxDelayMs: null, averageDelayMs: null },
    state: { groups: null, messages: null, opportunities: null },
  };
}

function readShadowSummarySafely(
  runtime: BotRuntime,
  configuredEnabled: boolean,
): MarathonShadowSummary {
  try {
    const getReport = (
      runtime as unknown as {
        readonly getShadowComparisonReport?: (this: unknown) => unknown;
      }
    ).getShadowComparisonReport;
    if (typeof getReport !== 'function') {
      return createUnavailableShadowSummary(configuredEnabled, 'method_unavailable');
    }
    const raw: unknown = getReport.call(runtime);
    if (raw === null || raw === undefined) {
      return createUnavailableShadowSummary(configuredEnabled, 'report_missing');
    }
    if (!isRecord(raw)) {
      return createUnavailableShadowSummary(configuredEnabled, 'invalid_report');
    }
    const normalized = normalizeShadowReport(raw);
    if (normalized === null) {
      return createUnavailableShadowSummary(configuredEnabled, 'invalid_report');
    }
    return {
      configuredEnabled,
      reportAvailable: true,
      unavailableReason: null,
      ...normalized,
    };
  } catch {
    return createUnavailableShadowSummary(configuredEnabled, 'read_failed');
  }
}

function formatShadowNumber(value: number | null): string {
  return value === null ? 'unknown' : String(value);
}

function formatShadowSummaryCompact(summary: MarathonShadowSummary): string {
  const common = [
    `configured=${summary.configuredEnabled ? 'true' : 'false'}`,
    `status=${summary.status}`,
    `available=${summary.reportAvailable ? 'true' : 'false'}`,
  ];
  if (!summary.reportAvailable) {
    common.push(`reason=${summary.unavailableReason ?? 'unknown'}`);
    return common.join(',');
  }
  const n = formatShadowNumber;
  const reasons = [
    `semantic_judgment_required:${n(summary.undecidedReasons.semantic_judgment_required)}`,
    `recalled_before_decision:${n(summary.undecidedReasons.recalled_before_decision)}`,
    `shadow_error:${n(summary.undecidedReasons.shadow_error)}`,
    `state_limit:${n(summary.undecidedReasons.state_limit)}`,
    `shadow_stopped_before_decision:${n(summary.undecidedReasons.shadow_stopped_before_decision)}`,
    `shadow_disabled_before_decision:${n(summary.undecidedReasons.shadow_disabled_before_decision)}`,
    `unknown:${n(summary.undecidedReasons.unknown)}`,
  ].join(';');
  return [
    ...common,
    `policy=${summary.policy ?? 'unknown'}`,
    `limits=maxGroups:${n(summary.limits.maxGroups)};maxTrackedMessagesPerGroup:${n(summary.limits.maxTrackedMessagesPerGroup)};maxOpportunitiesPerGroup:${n(summary.limits.maxOpportunitiesPerGroup)};maxPendingWindowsPerGroup:${n(summary.limits.maxPendingWindowsPerGroup)};maxInboundEventsPerMinute:${n(summary.limits.maxInboundEventsPerMinute)};maxFlushStepsPerEvent:${n(summary.limits.maxFlushStepsPerEvent)}`,
    `modelCalls=${n(summary.modelCalls)}`,
    `modelTokens=${n(summary.modelTokens)}`,
    `groups=observed:${n(summary.groups.observed)};tracked:${n(summary.groups.tracked)};limited:${n(summary.groups.limited)}`,
    `events=inboundMessages:${n(summary.events.inboundMessages)};recalls:${n(summary.events.recalls)};ignored:${n(summary.events.ignored)};overloadDropped:${n(summary.events.overloadDropped)};stateLimitDropped:${n(summary.events.stateLimitDropped)};flushLimitHits:${n(summary.events.flushLimitHits)};coalescedNonTriggerMessages:${n(summary.events.coalescedNonTriggerMessages)};preSendReevaluations:${n(summary.events.preSendReevaluations)};preSendSkips:${n(summary.events.preSendSkips)};errors:${n(summary.events.errors)}`,
    `candidateDecisions=reply:${n(summary.candidateDecisions.reply)};silence:${n(summary.candidateDecisions.silence)};undecided:${n(summary.candidateDecisions.undecided)};pending:${n(summary.candidateDecisions.pending)}`,
    `undecidedReasons=${reasons}`,
    `mainDecisions=reply:${n(summary.mainDecisions.reply)};silence:${n(summary.mainDecisions.silence)};ignored:${n(summary.mainDecisions.ignored)}`,
    `alignment=comparablePairs:${n(summary.alignment.comparablePairs)};candidateReplyMainSilence:${n(summary.alignment.candidateReplyMainSilence)};candidateSilenceMainReply:${n(summary.alignment.candidateSilenceMainReply)};bothReply:${n(summary.alignment.bothReply)};bothSilence:${n(summary.alignment.bothSilence)};candidateUndecidedWithMain:${n(summary.alignment.candidateUndecidedWithMain)};candidateOnly:${n(summary.alignment.candidateOnly)};candidateUndecidedOnly:${n(summary.alignment.candidateUndecidedOnly)};mainOnly:${n(summary.alignment.mainOnly)};pendingWithoutMain:${n(summary.alignment.pendingWithoutMain)};unmatchedCandidateDecisions:${n(summary.alignment.unmatchedCandidateDecisions)};unmatchedMainDecisions:${n(summary.alignment.unmatchedMainDecisions)}`,
    `incrementalCost=candidateEvaluations:${n(summary.incrementalCost.candidateEvaluations)};flushSteps:${n(summary.incrementalCost.flushSteps)};modelCalls:${n(summary.incrementalCost.modelCalls)};modelTokens:${n(summary.incrementalCost.modelTokens)}`,
    `latency=count:${n(summary.latency.count)};totalDelayMs:${n(summary.latency.totalDelayMs)};maxDelayMs:${n(summary.latency.maxDelayMs)};averageDelayMs:${n(summary.latency.averageDelayMs)}`,
    `state=groups:${n(summary.state.groups)};messages:${n(summary.state.messages)};opportunities:${n(summary.state.opportunities)}`,
  ].join(',');
}

function formatDurationClock(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  return [hours, minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':');
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function createEmptyTriggerResponderStats(): MutableTriggerResponderStats {
  return {
    turns: 0,
    llmCalledTurns: 0,
    firstPlainTextIgnoredTurns: 0,
    firstExplicitSilenceMarkerTurns: 0,
    retriedTurns: 0,
    plainTextRetriedTurns: 0,
    retryRecoveredToSendPlan: 0,
    retryRecoveredToSilent: 0,
    retryStillFailed: 0,
    plainTextRetryRecoveredToSendPlan: 0,
    plainTextRetryRecoveredToSilent: 0,
    plainTextRetryStillFailed: 0,
    finalOutcomes: {},
    protocolsUsed: {},
  };
}

function mergeTriggerResponderStats(
  target: MutableTriggerResponderStats,
  source: MutableTriggerResponderStats,
): void {
  target.turns += source.turns;
  target.llmCalledTurns += source.llmCalledTurns;
  target.firstPlainTextIgnoredTurns += source.firstPlainTextIgnoredTurns;
  target.firstExplicitSilenceMarkerTurns += source.firstExplicitSilenceMarkerTurns;
  target.retriedTurns += source.retriedTurns;
  target.plainTextRetriedTurns += source.plainTextRetriedTurns;
  target.retryRecoveredToSendPlan += source.retryRecoveredToSendPlan;
  target.retryRecoveredToSilent += source.retryRecoveredToSilent;
  target.retryStillFailed += source.retryStillFailed;
  target.plainTextRetryRecoveredToSendPlan += source.plainTextRetryRecoveredToSendPlan;
  target.plainTextRetryRecoveredToSilent += source.plainTextRetryRecoveredToSilent;
  target.plainTextRetryStillFailed += source.plainTextRetryStillFailed;
  mergeCounters(target.finalOutcomes, source.finalOutcomes);
  mergeCounters(target.protocolsUsed, source.protocolsUsed);
}

function cloneTriggerResponderStats(
  source: MutableTriggerResponderStats,
): MarathonTriggerResponderStats {
  return {
    turns: source.turns,
    llmCalledTurns: source.llmCalledTurns,
    firstPlainTextIgnoredTurns: source.firstPlainTextIgnoredTurns,
    firstExplicitSilenceMarkerTurns: source.firstExplicitSilenceMarkerTurns,
    retriedTurns: source.retriedTurns,
    plainTextRetriedTurns: source.plainTextRetriedTurns,
    retryRecoveredToSendPlan: source.retryRecoveredToSendPlan,
    retryRecoveredToSilent: source.retryRecoveredToSilent,
    retryStillFailed: source.retryStillFailed,
    plainTextRetryRecoveredToSendPlan: source.plainTextRetryRecoveredToSendPlan,
    plainTextRetryRecoveredToSilent: source.plainTextRetryRecoveredToSilent,
    plainTextRetryStillFailed: source.plainTextRetryStillFailed,
    finalOutcomes: cloneSortedCounters(source.finalOutcomes),
    protocolsUsed: cloneSortedCounters(source.protocolsUsed),
  };
}

function recordTurnToTriggerStats(
  target: MutableTriggerResponderStats,
  record: ResponderTurnRecord,
): void {
  const finalOutcome = record.finalOutcome ?? record.outcome;
  const isFirstExplicitSilence =
    record.firstOutcome === 'plain_text_ignored' && record.firstExplicitSilenceMarker === true;
  const isFirstPlainText = record.firstOutcome === 'plain_text_ignored' && !isFirstExplicitSilence;
  target.turns += 1;
  incrementCounter(target.finalOutcomes, finalOutcome);
  if (record.llmCalled) {
    target.llmCalledTurns += 1;
    incrementCounter(target.protocolsUsed, record.protocolMode);
  }
  if (isFirstExplicitSilence) {
    target.firstExplicitSilenceMarkerTurns += 1;
  }
  if (isFirstPlainText) {
    target.firstPlainTextIgnoredTurns += 1;
  }
  if (record.retried) {
    target.retriedTurns += 1;
    if (isFirstPlainText) {
      target.plainTextRetriedTurns += 1;
    }
    if (finalOutcome === 'send_messages') {
      target.retryRecoveredToSendPlan += 1;
      if (isFirstPlainText) {
        target.plainTextRetryRecoveredToSendPlan += 1;
      }
    } else if (finalOutcome === 'stay_silent') {
      target.retryRecoveredToSilent += 1;
      if (isFirstPlainText) {
        target.plainTextRetryRecoveredToSilent += 1;
      }
    } else {
      target.retryStillFailed += 1;
      if (isFirstPlainText) {
        target.plainTextRetryStillFailed += 1;
      }
    }
  }
}

function createEmptyRedactedStats(): MutableRedactedLogStats {
  return {
    gateTotalDecisions: 0,
    gateActions: {},
    gateReasons: {},
    preGateExits: createEmptyPreGateExitStats(),
    responderTurns: 0,
    responderLlmCalledTurns: 0,
    responderRetriedTurns: 0,
    responderOutcomes: {},
    responderProtocolsUsed: {},
    responderByTrigger: {
      mention: createEmptyTriggerResponderStats(),
      proactive: createEmptyTriggerResponderStats(),
    },
    responderSettledTokens: 0,
    sentCount: 0,
    blockedReadOnlyCount: 0,
    rejectedCount: 0,
    skippedCount: 0,
    unknownCount: 0,
  };
}

function mergeRedactedStats(
  target: MutableRedactedLogStats,
  source: MutableRedactedLogStats,
): void {
  target.gateTotalDecisions += source.gateTotalDecisions;
  mergeCounters(target.gateActions, source.gateActions);
  mergeCounters(target.gateReasons, source.gateReasons);
  mergePreGateExitStats(target.preGateExits, source.preGateExits);
  target.responderTurns += source.responderTurns;
  target.responderLlmCalledTurns += source.responderLlmCalledTurns;
  target.responderRetriedTurns += source.responderRetriedTurns;
  mergeCounters(target.responderOutcomes, source.responderOutcomes);
  mergeCounters(target.responderProtocolsUsed, source.responderProtocolsUsed);
  mergeTriggerResponderStats(target.responderByTrigger.mention, source.responderByTrigger.mention);
  mergeTriggerResponderStats(
    target.responderByTrigger.proactive,
    source.responderByTrigger.proactive,
  );
  target.responderSettledTokens += source.responderSettledTokens;
  target.sentCount += source.sentCount;
  target.blockedReadOnlyCount += source.blockedReadOnlyCount;
  target.rejectedCount += source.rejectedCount;
  target.skippedCount += source.skippedCount;
  target.unknownCount += source.unknownCount;
}

function compareGroupAliases(left: string, right: string): number {
  const leftNum = Number(left.replace(/^group-/, ''));
  const rightNum = Number(right.replace(/^group-/, ''));
  if (Number.isFinite(leftNum) && Number.isFinite(rightNum)) {
    return leftNum - rightNum;
  }
  return left.localeCompare(right);
}

export function resolveMarathonPaths(rootDir: string): MarathonPaths {
  const resolvedRoot = path.resolve(rootDir);
  const instanceDir = path.join(resolvedRoot, 'data', 'qqbot-marathon');
  const dataDir = path.join(instanceDir, 'data');
  return {
    rootDir: resolvedRoot,
    instanceDir,
    configPath: path.join(instanceDir, 'config.yaml'),
    personaPath: path.join(instanceDir, 'persona.md'),
    dataDir,
    runsDir: path.join(instanceDir, MARATHON_RUNS_DIRNAME),
    secretFilePath: path.join(instanceDir, 'secrets', 'qqbot.secret'),
    summaryPath: path.join(dataDir, MARATHON_SUMMARY_FILENAME),
  };
}

function formatSafeRunTimestamp(timestampMs: number): string {
  return new Date(timestampMs).toISOString().replace(/[-:.]/g, '');
}

function formatRelativeProjectPath(rootDir: string, targetPath: string): string {
  return path.relative(rootDir, targetPath).split(path.sep).join('/');
}

async function createMarathonRunDirectory(
  runsDir: string,
  timestampMs: number,
): Promise<{ readonly ok: true; readonly runDir: string } | { readonly ok: false }> {
  try {
    await mkdir(runsDir, { recursive: true });
  } catch {
    return { ok: false };
  }
  const timestampPart = formatSafeRunTimestamp(timestampMs);
  for (let attempt = 0; attempt < MARATHON_RUN_DIR_CREATE_ATTEMPTS; attempt += 1) {
    const suffix = randomBytes(MARATHON_RUN_SUFFIX_BYTES).toString('hex');
    const runDir = path.join(runsDir, `${timestampPart}-${suffix}`);
    try {
      await mkdir(runDir);
      return { ok: true, runDir };
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
        return { ok: false };
      }
    }
  }
  return { ok: false };
}

export function buildIsolatedMarathonEnv(rawEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const isolated: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value !== undefined && (!key.startsWith(ENV_PREFIX) || key === MARATHON_LLM_KEY_ENV)) {
      isolated[key] = value;
    }
  }
  return isolated;
}

function canonicalizeComparablePath(
  targetPath: string,
  baseDir: string,
  platform: NodeJS.Platform,
  homeDir: string | undefined,
): string {
  const expanded = expandHomePath(targetPath.trim(), platform, homeDir);
  const resolved = path.resolve(baseDir, expanded);
  const tailSegments: string[] = [];
  let cursor = resolved;

  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  try {
    const canonicalBase = realpathSync.native(cursor);
    return tailSegments.length > 0 ? path.join(canonicalBase, ...tailSegments) : canonicalBase;
  } catch {
    return resolved;
  }
}

function formatMarathonUsageText(): string {
  return [
    `${APP_NAME} 官方 QQ Bot 6 小时全群长测脚本（默认严格只读）`,
    '',
    '启动方式（需在项目根目录执行；以下两种模式互斥，默认只读，真实发言仍须另加 --allow-send）:',
    '  [原版模式] node --import tsx scripts/qqbot-marathon.ts [--allow-send]',
    '             使用原 data/qqbot-marathon/persona.md 与原报告路径 data/qqbot-marathon/data/marathon-summary.json（重复运行覆盖旧报告）',
    '  [M7 温柔版模式] node --import tsx scripts/qqbot-marathon.ts --m7-gentle [--allow-send]',
    '             内存选用固定 examples/persona.mio-gentle.md 并开启 M7 影子对照；每次独立创建 data/qqbot-marathon/runs/<安全时间戳-随机后缀>/，写入该目录下 marathon-summary.json 与 events.jsonl，不写旧报告',
    '',
    '选项说明:',
    '  --allow-send   仅本次启动授权解除只读并允许所有已加入群真实发送（环境变量始终不可启用发送）',
    '  --m7-gentle    仅本次启动启用温柔版 mio 人设与 M7 影子对照（不修改磁盘配置和原 persona.md；不覆盖旧报告）',
    '  --help         显示本帮助',
    '',
    '固定实例目录与文件布局（绝不自动搜索其他配置，不支持自定义路径参数）:',
    '  data/qqbot-marathon/config.yaml           主配置文件（默认须 allowSend: false；传 --allow-send 时兼容 allowSend: false/true，保留原 sendMode 与配额）',
    '  data/qqbot-marathon/persona.md            原版机器人人设文件',
    '  data/qqbot-marathon/secrets/qqbot.secret  QQ Bot AppSecret 单行密钥文件',
    '  data/qqbot-marathon/data/                 原版专属数据库、锁与汇总目录（旧模式写 marathon-summary.json，重复运行覆盖前次报告）',
    '  data/qqbot-marathon/runs/                 --m7-gentle 每次独立运行目录（不改写 data/ 下旧报告）',
    '',
    '环境变量约束:',
    `  仅允许 ${MARATHON_LLM_KEY_ENV} 作为模型密钥；其余 ${ENV_PREFIX}* 环境变量在启动前自动隔离。`,
  ].join('\n');
}

function classifyErrorCategory(error: unknown): string {
  if (error instanceof QqbotFatalCredentialError) {
    return 'qqbot_fatal_credential';
  }
  if (error instanceof QqbotFatalGatewayError) {
    return error.closeCode !== undefined
      ? `qqbot_fatal_gateway_${error.closeCode}`
      : 'qqbot_fatal_gateway';
  }
  if (error instanceof QqbotFatalSecurityError) {
    return 'qqbot_fatal_security';
  }
  if (error instanceof DataDirLockError) {
    return 'data_dir_locked';
  }
  if (error instanceof PersonaLoadError) {
    return 'persona_invalid';
  }
  if (error instanceof SecretResolveError) {
    return 'secret_invalid';
  }
  if (error instanceof ConfigValidationError) {
    return 'config_validation_error';
  }
  if (error instanceof LlmError) {
    return `llm_${error.category}`;
  }
  return 'runtime_error';
}

function formatSafeErrorGuidance(category: string): string {
  switch (category) {
    case 'qqbot_fatal_credential':
      return '官方 QQ Bot 凭证校验失败，请检查 config.yaml 中的 qqbot.appId 与 secrets/qqbot.secret。';
    case 'qqbot_fatal_security':
      return '官方 QQ Bot 安全校验拦截，请检查网络环境与官方接口配置。';
    case 'data_dir_locked':
      return '数据目录 data/qqbot-marathon/data 已被其他实例占用，请先停止旧进程后再试。';
    case 'persona_invalid':
      return '人设文件 data/qqbot-marathon/persona.md 校验失败，请检查标题与性格/说话风格段落。';
    case 'secret_invalid':
      return '密钥文件 data/qqbot-marathon/secrets/qqbot.secret 不可用，请检查存在性与单行内容。';
    case 'startup_timeout':
      return '启动超时：官方 QQ Bot 网关在规定时间内未完成就绪 (READY)，已主动停止，请检查网络连通性、AppID/AppSecret 与开放平台网关状态。';
    default:
      if (category.startsWith('qqbot_fatal_gateway')) {
        return `官方 QQ Bot 网关返回致命错误 (${category})，请检查机器人状态、订阅权限与沙箱设置。`;
      }
      if (category.startsWith('llm_')) {
        return `大模型服务调用返回异常 (${category})，请检查 ${MARATHON_LLM_KEY_ENV}、baseUrl 与模型名。`;
      }
      return `运行发生异常 (${category})，请检查配置、网络与环境变量后重试。`;
  }
}

function describeConfigIssueForUser(issuePath: string, allowSendAuthorized: boolean): string {
  if (issuePath === 'adapter') {
    return 'config.yaml 中的 adapter 必须设为 "qqbot"。';
  }
  if (issuePath === 'qqbot.enabled') {
    return 'config.yaml 中的 qqbot.enabled 必须设为 true。';
  }
  if (issuePath === 'qqbot.appId') {
    return 'config.yaml 中的 qqbot.appId 不能为空，且必须加引号填写为字符串（例如 appId: "102000000"）。';
  }
  if (issuePath === 'qqbot.secretFile' || issuePath === 'qqbot.secretEnv') {
    return 'config.yaml 必须使用 qqbot.secretFile: ./secrets/qqbot.secret，且不能设置 qqbot.secretEnv。';
  }
  if (issuePath === 'qqbot.allowAllGroups' || issuePath === 'groups.allowlist') {
    return 'config.yaml 必须开启 qqbot.allowAllGroups: true 并保持 groups.allowlist 为空。';
  }
  if (issuePath === 'qqbot.allowSend') {
    return allowSendAuthorized
      ? 'config.yaml 中的 qqbot.allowSend 必须为布尔值（false 或 true）。'
      : '长测默认保持只读：config.yaml 中的 qqbot.allowSend 必须设为 false。';
  }
  if (issuePath.startsWith('llm.providers') && issuePath.endsWith('baseUrl')) {
    return 'config.yaml 中的 llm.providers[].baseUrl 必须填写有效的 http/https 模型接口地址。';
  }
  if (issuePath.startsWith('llm.providers') && issuePath.includes('apiKey')) {
    return `config.yaml 中的 llm.providers[] 只能使用 apiKeyEnv: ${MARATHON_LLM_KEY_ENV}，且环境变量不能为空。`;
  }
  if (issuePath === 'llm.slots.chat.model' || issuePath === 'llm.slots.vision.model') {
    return `config.yaml 中的 ${issuePath} 不能为空，请填写模型名称。`;
  }
  return `config.yaml 中的配置项 (${issuePath}) 校验未通过，请对照模板修正。`;
}

async function checkDirWritableClean(dataDir: string): Promise<string | null> {
  const probeSuffix = randomBytes(4).toString('hex');
  const probePath = path.join(dataDir, `.marathon-write-probe-${process.pid}-${probeSuffix}.tmp`);
  try {
    await mkdir(dataDir, { recursive: true });
    await writeFile(probePath, 'ok', 'utf8');
    await unlink(probePath);
    return null;
  } catch {
    await unlink(probePath).catch(() => undefined);
    return '数据目录 data/qqbot-marathon/data 不可写，请检查磁盘权限与路径。';
  }
}

async function preflightMarathonConfig(options: {
  readonly rootDir: string;
  readonly rawEnv: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly allowSendAuthorized: boolean;
  readonly gentleMode: boolean;
  readonly nowMs: number;
}): Promise<PreflightOutcome> {
  const paths = resolveMarathonPaths(options.rootDir);
  const isolatedEnv = buildIsolatedMarathonEnv(options.rawEnv);
  const errors: string[] = [];
  const warnings: string[] = [];
  const gentlePersonaPath = path.join(paths.rootDir, 'examples', 'persona.mio-gentle.md');

  if (!existsSync(paths.configPath)) {
    return {
      ok: false,
      paths,
      errors: [
        '缺少固定配置文件 data/qqbot-marathon/config.yaml（本脚本绝不自动搜索其他配置）。请先将模板复制到该路径并补全必填项。',
      ],
    };
  }

  let rawText: string;
  try {
    if (!statSync(paths.configPath).isFile()) {
      return { ok: false, paths, errors: ['data/qqbot-marathon/config.yaml 不是普通文件。'] };
    }
    rawText = readFileSync(paths.configPath, 'utf8');
  } catch {
    return {
      ok: false,
      paths,
      errors: ['无法读取 data/qqbot-marathon/config.yaml，请检查文件权限。'],
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = parseYaml(rawText);
  } catch (error: unknown) {
    if (error instanceof YAMLParseError) {
      const pos = error.linePos?.[0];
      const hint = pos !== undefined ? `第 ${pos.line} 行第 ${pos.col} 列` : '未知位置';
      return {
        ok: false,
        paths,
        errors: [`data/qqbot-marathon/config.yaml YAML 解析失败（${hint}）。`],
      };
    }
    return { ok: false, paths, errors: ['data/qqbot-marathon/config.yaml YAML 解析失败。'] };
  }

  if (!isRecord(parsedRaw)) {
    return {
      ok: false,
      paths,
      errors: ['data/qqbot-marathon/config.yaml 根节点必须是 YAML 对象。'],
    };
  }

  const canonicalInstance = canonicalizeComparablePath(
    paths.instanceDir,
    paths.rootDir,
    options.platform,
    options.homeDir,
  );
  const expectedPersona = path.join(canonicalInstance, 'persona.md');
  const expectedDataDir = path.join(canonicalInstance, 'data');
  const expectedSecret = path.join(canonicalInstance, 'secrets', 'qqbot.secret');

  const rawStore = parsedRaw['store'];
  if (isRecord(rawStore) && rawStore['dataDir'] !== undefined && rawStore['dataDir'] !== null) {
    if (
      typeof rawStore['dataDir'] !== 'string' ||
      rawStore['dataDir'].trim().length === 0 ||
      canonicalizeComparablePath(
        rawStore['dataDir'],
        paths.instanceDir,
        options.platform,
        options.homeDir,
      ) !== expectedDataDir
    ) {
      errors.push('config.yaml 中的 store.dataDir 必须指向同目录下的 ./data（或留空）。');
    }
  }

  const rawPersona = parsedRaw['persona'];
  if (isRecord(rawPersona) && rawPersona['file'] !== undefined && rawPersona['file'] !== null) {
    if (
      typeof rawPersona['file'] !== 'string' ||
      rawPersona['file'].trim().length === 0 ||
      canonicalizeComparablePath(
        rawPersona['file'],
        paths.instanceDir,
        options.platform,
        options.homeDir,
      ) !== expectedPersona
    ) {
      errors.push('config.yaml 中的 persona.file 必须指向同目录下的 ./persona.md（或留空）。');
    }
  }

  const rawQqbot = parsedRaw['qqbot'];
  if (isRecord(rawQqbot)) {
    if (
      typeof rawQqbot['secretFile'] !== 'string' ||
      rawQqbot['secretFile'].trim().length === 0 ||
      canonicalizeComparablePath(
        rawQqbot['secretFile'],
        paths.instanceDir,
        options.platform,
        options.homeDir,
      ) !== expectedSecret
    ) {
      errors.push('config.yaml 中的 qqbot.secretFile 必须指向同目录下的 ./secrets/qqbot.secret。');
    }
    if (!options.allowSendAuthorized && rawQqbot['allowSend'] !== false) {
      errors.push(
        '长测默认保持只读：config.yaml 中的 qqbot.allowSend 必须显式设为 false（如需解除只读，请在命令行显式传入 --allow-send）。',
      );
    } else if (
      options.allowSendAuthorized &&
      rawQqbot['allowSend'] !== undefined &&
      typeof rawQqbot['allowSend'] !== 'boolean'
    ) {
      errors.push('config.yaml 中的 qqbot.allowSend 必须为布尔值（false 或 true）。');
    }
    if (typeof rawQqbot['appId'] === 'number') {
      errors.push('config.yaml 中的 qqbot.appId 必须用引号包起来填写为字符串。');
    }
  }

  const rawBehavior = parsedRaw['behavior'];
  const hasExplicitRetryProactivePlainText =
    isRecord(rawBehavior) &&
    Object.prototype.hasOwnProperty.call(rawBehavior, 'retryProactivePlainText') &&
    rawBehavior['retryProactivePlainText'] !== undefined;

  const rawLlm = parsedRaw['llm'];
  if (isRecord(rawLlm) && Array.isArray(rawLlm['providers'])) {
    rawLlm['providers'].forEach((providerItem, providerIndex) => {
      if (!isRecord(providerItem)) {
        return;
      }
      if (providerItem['apiKey'] !== undefined) {
        errors.push(
          `config.yaml 中的 llm.providers[${providerIndex}] 禁止写入明文 apiKey，请使用 apiKeyEnv: ${MARATHON_LLM_KEY_ENV}。`,
        );
      }
      if (providerItem['apiKeyEnv'] !== MARATHON_LLM_KEY_ENV) {
        errors.push(
          `config.yaml 中的 llm.providers[${providerIndex}].apiKeyEnv 必须为 ${MARATHON_LLM_KEY_ENV}。`,
        );
      }
    });
  }

  try {
    await resolveSecret({
      envVar: MARATHON_LLM_KEY_ENV,
      env: isolatedEnv,
      maxBytes: MAX_MARATHON_LLM_KEY_BYTES,
      label: '模型密钥',
    });
  } catch {
    errors.push(`缺少有效的环境变量 ${MARATHON_LLM_KEY_ENV}，请先设置该环境变量后重试。`);
  }

  try {
    if (!existsSync(paths.personaPath) || !statSync(paths.personaPath).isFile()) {
      errors.push('缺少人设文件 data/qqbot-marathon/persona.md。');
    } else {
      await loadPersona({ filePath: paths.personaPath });
    }
  } catch {
    errors.push('人设文件 data/qqbot-marathon/persona.md 校验失败，请检查格式与必填段落。');
  }

  if (options.gentleMode) {
    try {
      if (!existsSync(gentlePersonaPath) || !statSync(gentlePersonaPath).isFile()) {
        errors.push(
          `缺少温柔版人设文件 ${MARATHON_GENTLE_PERSONA_RELATIVE_PATH}（--m7-gentle 固定使用项目内该文件）。`,
        );
      } else {
        await loadPersona({ filePath: gentlePersonaPath });
      }
    } catch {
      errors.push(
        `温柔版人设文件 ${MARATHON_GENTLE_PERSONA_RELATIVE_PATH} 校验失败，请检查格式与必填段落。`,
      );
    }
  }

  try {
    if (!existsSync(paths.secretFilePath) || !statSync(paths.secretFilePath).isFile()) {
      errors.push('缺少密钥文件 data/qqbot-marathon/secrets/qqbot.secret。');
    } else {
      const resolvedSecret = await resolveSecret({
        filePath: paths.secretFilePath,
        platform: options.platform,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        label: 'QQ Bot AppSecret',
      });
      if (resolvedSecret.warnings.length > 0) {
        warnings.push(
          '提示：data/qqbot-marathon/secrets/qqbot.secret 权限过宽，建议收紧为仅当前用户可读。',
        );
      }
    }
  } catch {
    errors.push('密钥文件 data/qqbot-marathon/secrets/qqbot.secret 内容无效或为空。');
  }

  let loadedConfig: AppConfig | null = null;
  try {
    const loaded = loadConfig({
      configPath: paths.configPath,
      cwd: paths.instanceDir,
      env: isolatedEnv,
      platform: options.platform,
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    });
    loadedConfig = loaded.config;
  } catch (error: unknown) {
    if (error instanceof ConfigValidationError) {
      const uniqueMessages = new Set<string>();
      for (const issue of error.issues) {
        uniqueMessages.add(describeConfigIssueForUser(issue.path, options.allowSendAuthorized));
      }
      errors.push(...uniqueMessages);
    } else {
      errors.push('data/qqbot-marathon/config.yaml 校验失败，请检查配置格式。');
    }
  }

  if (loadedConfig !== null) {
    if (loadedConfig.adapter !== 'qqbot') {
      errors.push('config.yaml 中的 adapter 必须设为 "qqbot"。');
    }
    if (!loadedConfig.qqbot.enabled) {
      errors.push('config.yaml 中的 qqbot.enabled 必须设为 true。');
    }
    if (!loadedConfig.qqbot.allowAllGroups || loadedConfig.groups.allowlist.length > 0) {
      errors.push('长测要求全群无名单模式：qqbot.allowAllGroups=true 且 groups.allowlist=[]。');
    }
    if (!loadedConfig.qqbot.readAllMessages) {
      errors.push('长测要求全量消息模式：qqbot.readAllMessages 必须设为 true。');
    }
    if (!options.allowSendAuthorized && loadedConfig.qqbot.allowSend) {
      errors.push('长测默认强制只读：qqbot.allowSend 必须为 false（未传入 --allow-send）。');
    }
    if (loadedConfig.qqbot.secretEnv !== undefined) {
      errors.push('长测禁止 qqbot.secretEnv，请改用 ./secrets/qqbot.secret。');
    }
    if ((loadedConfig.qqbot.intents & QQBOT_INTENT_GROUP_AND_C2C_EVENT) === 0) {
      errors.push(
        `config.yaml 中的 qqbot.intents 未包含群事件订阅位 (${QQBOT_INTENT_GROUP_AND_C2C_EVENT})。`,
      );
    }
    if (
      loadedConfig.llm.providers.some(
        (provider) =>
          provider.apiKeySource !== 'env' || provider.apiKeyEnv !== MARATHON_LLM_KEY_ENV,
      )
    ) {
      errors.push(`模型提供方仅允许使用 apiKeyEnv: ${MARATHON_LLM_KEY_ENV}。`);
    }
  }

  if (errors.length > 0 || loadedConfig === null) {
    return { ok: false, paths, errors: [...new Set(errors)] };
  }

  if (existsSync(paths.dataDir)) {
    try {
      if (!statSync(paths.dataDir).isDirectory()) {
        return {
          ok: false,
          paths,
          errors: ['data/qqbot-marathon/data 已存在但不是目录，请先处理。'],
        };
      }
    } catch {
      return { ok: false, paths, errors: ['无法访问 data/qqbot-marathon/data 目录。'] };
    }
  }

  const writableError = await checkDirWritableClean(paths.dataDir);
  if (writableError !== null) {
    return { ok: false, paths, errors: [writableError] };
  }

  let effectivePaths = paths;
  if (options.gentleMode) {
    const created = await createMarathonRunDirectory(paths.runsDir, options.nowMs);
    if (!created.ok) {
      return {
        ok: false,
        paths,
        errors: [
          '无法创建 data/qqbot-marathon/runs 下的独立运行目录，已停止预检；不会回退到旧报告路径。',
        ],
      };
    }
    effectivePaths = {
      ...paths,
      runDir: created.runDir,
      summaryPath: path.join(created.runDir, MARATHON_SUMMARY_FILENAME),
      eventsPath: path.join(created.runDir, MARATHON_EVENTS_FILENAME),
    };
  }

  const retryProactivePlainTextDefaulted = !hasExplicitRetryProactivePlainText;
  return {
    ok: true,
    paths: effectivePaths,
    retryProactivePlainTextDefaulted,
    isolatedEnv,
    warnings,
    config: {
      ...loadedConfig,
      behavior: {
        ...loadedConfig.behavior,
        retryProactivePlainText: hasExplicitRetryProactivePlainText
          ? loadedConfig.behavior.retryProactivePlainText
          : true,
      },
      // The marathon consumes runtime logs only through its internal logWriter (never prints
      // them) and needs structured debug events for redacted M8 counters.
      logging: {
        ...loadedConfig.logging,
        level: 'debug',
        // Forced JSON keeps structured `data.event` fields readable without matching localized
        // message text; the marathon never writes these log lines to stdout or report files.
        format: 'json',
      },
      store: { dataDir: expectedDataDir },
      persona: { file: options.gentleMode ? gentlePersonaPath : expectedPersona },
      shadowComparison: options.gentleMode
        ? { ...loadedConfig.shadowComparison, enabled: true }
        : loadedConfig.shadowComparison,
      qqbot: {
        ...loadedConfig.qqbot,
        secretFile: expectedSecret,
        allowSend: options.allowSendAuthorized,
      },
    },
  };
}

class MarathonTracker {
  private readonly allowSend: boolean;
  private readonly sendMode: QqbotSendMode;
  private readonly rawGroupAliasMap = new Map<string, string>();
  private readonly redactedToAliasesMap = new Map<string, Set<string>>();
  private readonly inboundByAlias = new Map<string, MutableGroupInboundStats>();
  private readonly redactedLogsByKey = new Map<string, MutableRedactedLogStats>();
  private readonly seenDayKeys = new Set<string>();
  private readonly totalPreGateExits = createEmptyPreGateExitStats();

  constructor(params: { readonly allowSend: boolean; readonly sendMode: QqbotSendMode }) {
    this.allowSend = params.allowSend;
    this.sendMode = params.sendMode;
  }

  private nextGroupIndex = 1;
  private actualSentCount = 0;
  private plannedSegmentsCount = 0;
  private blockedReadOnlyCount = 0;
  private rejectedCount = 0;
  private skippedCount = 0;
  private unknownCount = 0;
  private readonly blockedReasons: Record<string, number> = {};
  private readonly m8PersonaFailuresByCategory: Record<
    MarathonM8PersonaFailureCategoryKey,
    number
  > = createZeroFixedCounts(MARATHON_M8_PERSONA_FAILURE_CATEGORY_KEYS);
  private m8PersonaRefreshSuccesses = 0;
  private m8PersonaRefreshVersionChanges = 0;
  private m8SessionResetSuccesses = 0;
  private m8SessionGenerationAdvances = 0;
  private readonly m8AdminHandledByCommand: Record<MarathonM8AdminCommandKey, number> =
    createZeroFixedCounts(MARATHON_M8_ADMIN_COMMAND_KEYS);
  private readonly m8AdminByResult: Record<MarathonM8AdminCommandResultKey, number> =
    createZeroFixedCounts(MARATHON_M8_ADMIN_COMMAND_RESULT_KEYS);
  private m8AdminUnauthorizedRejections = 0;
  private readonly m8AdminReplySkippedByReason: Record<MarathonM8AdminReplySkipReasonKey, number> =
    createZeroFixedCounts(MARATHON_M8_ADMIN_REPLY_SKIP_REASON_KEYS);
  private m8GroupStateHydrationFailed = 0;
  private m8GroupStateHydrationRetries = 0;
  private m8GroupStateHydrationRecoveries = 0;
  private m8ContextExcludedStaleGenerationMessages = 0;
  private m8ContextExcludedStalePersonaMessages = 0;
  private m8MemorySummaryRuns = 0;
  private readonly m8MemorySkippedByReason: Record<MarathonM8MemorySkipReasonKey, number> =
    createZeroFixedCounts(MARATHON_M8_MEMORY_SKIP_REASON_KEYS);

  private llmCalledTurns = 0;
  private retriedTurns = 0;
  private readonly responderOutcomes: Record<string, number> = {};
  private readonly responderProtocolsUsed: Record<string, number> = {};
  private readonly responderByTrigger = {
    mention: createEmptyTriggerResponderStats(),
    proactive: createEmptyTriggerResponderStats(),
  };
  private reportedUsageTurns = 0;
  private missingUsageTurns = 0;
  private reportedInputTokens = 0;
  private reportedOutputTokens = 0;
  private reportedTotalTokens = 0;
  private responderSettledTokens = 0;
  private readonly llmErrorCategories: Record<string, number> = {};
  private readonly llmErrorStatusCodes: Record<string, number> = {};

  private gatewayConnectCount = 0;
  private gatewayReconnectCount = 0;
  private gatewayOp7Count = 0;
  private gatewayOp9Count = 0;
  private gatewayHeartbeatTimeoutCount = 0;
  private readonly gatewayCloseCodes: Record<string, number> = {};
  private runtimeWarnCount = 0;
  private runtimeErrorCount = 0;
  private readonly runtimeWarningsByComponent: Record<string, number> = {};
  private readonly runtimeErrorsByComponent: Record<string, number> = {};
  private readonly sessionWarningsByReason: Record<string, number> = {};
  private readonly sessionErrorsByPhase: Record<string, number> = {};
  private summaryWriteFailureCount = 0;
  private fatalErrorCategory: string | null = null;

  private memorySampleCount = 0;
  private initialMemory: MarathonMemorySnapshot | null = null;
  private peakMemory: MarathonMemorySnapshot | null = null;
  private finalMemory: MarathonMemorySnapshot | null = null;
  private heartbeatCount = 0;

  registerRawGroupAlias(rawGroupId: string): string {
    const clean = rawGroupId.trim();
    if (clean.length === 0) {
      return 'group-unknown';
    }
    const existing = this.rawGroupAliasMap.get(clean);
    if (existing !== undefined) {
      return existing;
    }
    const alias = `group-${this.nextGroupIndex}`;
    this.nextGroupIndex += 1;
    this.rawGroupAliasMap.set(clean, alias);
    const redacted = redactGroupIdForLog('qqbot', clean, false);
    let aliasSet = this.redactedToAliasesMap.get(redacted);
    if (aliasSet === undefined) {
      aliasSet = new Set<string>();
      this.redactedToAliasesMap.set(redacted, aliasSet);
    }
    aliasSet.add(alias);
    return alias;
  }

  private getOrCreateInboundStats(rawGroupId: string): MutableGroupInboundStats {
    const alias = this.registerRawGroupAlias(rawGroupId);
    let stats = this.inboundByAlias.get(alias);
    if (stats === undefined) {
      stats = {
        inboundMessages: 0,
        inboundMentionMessages: 0,
        inboundBotSenderMessages: 0,
        inboundBackfillMessages: 0,
        sendabilityChanges: { sendable: 0, muted: 0, removed: 0 },
      };
      this.inboundByAlias.set(alias, stats);
    }
    return stats;
  }

  private getOrCreateRedactedBucket(redactedGroupKey: string): MutableRedactedLogStats {
    let bucket = this.redactedLogsByKey.get(redactedGroupKey);
    if (bucket === undefined) {
      bucket = createEmptyRedactedStats();
      this.redactedLogsByKey.set(redactedGroupKey, bucket);
    }
    return bucket;
  }

  recordDayKey(dayKey: string): void {
    if (dayKey.length > 0) {
      this.seenDayKeys.add(dayKey);
    }
  }

  getSeenDayKeys(): readonly string[] {
    return [...this.seenDayKeys];
  }

  recordHeartbeat(): void {
    this.heartbeatCount += 1;
  }

  recordFatalError(category: string): void {
    if (this.fatalErrorCategory === null) {
      this.fatalErrorCategory = category;
    }
  }

  recordSummaryWriteFailure(): void {
    this.summaryWriteFailureCount += 1;
  }

  sampleMemory(usage: NodeJS.MemoryUsage): MarathonMemorySnapshot {
    const snapshot: MarathonMemorySnapshot = {
      rssBytes: usage.rss,
      heapTotalBytes: usage.heapTotal,
      heapUsedBytes: usage.heapUsed,
      externalBytes: usage.external,
    };
    this.memorySampleCount += 1;
    if (this.initialMemory === null) {
      this.initialMemory = snapshot;
    }
    this.peakMemory =
      this.peakMemory === null
        ? snapshot
        : {
            rssBytes: Math.max(this.peakMemory.rssBytes, snapshot.rssBytes),
            heapTotalBytes: Math.max(this.peakMemory.heapTotalBytes, snapshot.heapTotalBytes),
            heapUsedBytes: Math.max(this.peakMemory.heapUsedBytes, snapshot.heapUsedBytes),
            externalBytes: Math.max(this.peakMemory.externalBytes, snapshot.externalBytes),
          };
    this.finalMemory = snapshot;
    return snapshot;
  }

  recordAdapterEvent(
    event: AdapterEvent,
    selfUserId: string,
    isGroupAllowed: (groupId: string) => boolean,
  ): void {
    if (event.type === 'message.created') {
      const msg = event.message;
      if (
        msg.isSelf ||
        (selfUserId.length > 0 && msg.sender.userId === selfUserId) ||
        !isGroupAllowed(msg.groupId)
      ) {
        return;
      }
      const stats = this.getOrCreateInboundStats(msg.groupId);
      if (msg.isHistoryBackfill === true) {
        stats.inboundBackfillMessages += 1;
        return;
      }
      stats.inboundMessages += 1;
      if (msg.sender.isBot === true) {
        stats.inboundBotSenderMessages += 1;
      }
      if (
        selfUserId.length > 0 &&
        msg.segments.some((segment) => segment.type === 'at' && segment.userId === selfUserId)
      ) {
        stats.inboundMentionMessages += 1;
      }
      return;
    }

    if (event.type === 'group.sendabilityChanged') {
      const stats = this.getOrCreateInboundStats(event.groupId);
      stats.sendabilityChanges[event.status] += 1;
    }
  }

  recordSessionLog(entry: SessionLogEntry): void {
    const data = entry.data ?? {};

    if (entry.kind === 'pre_gate_exit') {
      const reason = normalizePreGateExitReason(data['reason']);
      if (reason === 'hydration_failed') {
        this.m8GroupStateHydrationFailed += 1;
      }
      recordPreGateExit(this.totalPreGateExits, reason);
      if (this.redactedToAliasesMap.has(entry.groupId)) {
        const bucket = this.getOrCreateRedactedBucket(entry.groupId);
        recordPreGateExit(bucket.preGateExits, reason);
      }
      return;
    }

    const bucket = this.getOrCreateRedactedBucket(entry.groupId);

    if (entry.kind === 'gate_decision') {
      bucket.gateTotalDecisions += 1;
      incrementCounter(
        bucket.gateActions,
        typeof data['action'] === 'string' ? data['action'] : 'unknown',
      );
      incrementCounter(
        bucket.gateReasons,
        typeof data['reason'] === 'string' ? data['reason'] : 'unknown',
      );
      return;
    }
    if (entry.kind === 'segment_sent') {
      this.actualSentCount += 1;
      bucket.sentCount += 1;
      return;
    }
    if (entry.kind === 'segment_failed') {
      const status = typeof data['status'] === 'string' ? data['status'] : 'unknown';
      const reason = typeof data['reason'] === 'string' ? data['reason'] : 'unknown';
      if (status === 'rejected') {
        if (!this.allowSend && reason === 'capability_unsupported') {
          this.blockedReadOnlyCount += 1;
          bucket.blockedReadOnlyCount += 1;
        } else {
          this.rejectedCount += 1;
          bucket.rejectedCount += 1;
        }
      } else if (status === 'skipped') {
        this.skippedCount += 1;
        bucket.skippedCount += 1;
      } else {
        this.unknownCount += 1;
        bucket.unknownCount += 1;
      }
      incrementCounter(this.blockedReasons, reason);
      return;
    }
    if (entry.kind === 'warning') {
      incrementCounter(
        this.sessionWarningsByReason,
        typeof data['reason'] === 'string' ? data['reason'] : 'unknown',
      );
      return;
    }
    if (entry.kind === 'error') {
      incrementCounter(
        this.sessionErrorsByPhase,
        typeof data['phase'] === 'string' ? data['phase'] : 'unknown',
      );
    }
  }

  recordAdminReplySettled(event: {
    readonly groupId: string;
    readonly status: 'confirmed' | 'rejected' | 'unknown' | 'skipped';
  }): void {
    const bucketKey = this.rawGroupAliasMap.has(event.groupId)
      ? redactGroupIdForLog('qqbot', event.groupId, false)
      : event.groupId;
    const bucket = this.getOrCreateRedactedBucket(bucketKey);
    if (event.status === 'confirmed') {
      this.actualSentCount += 1;
      bucket.sentCount += 1;
      return;
    }
    if (event.status === 'rejected') {
      if (!this.allowSend) {
        this.blockedReadOnlyCount += 1;
        bucket.blockedReadOnlyCount += 1;
      } else {
        this.rejectedCount += 1;
        bucket.rejectedCount += 1;
      }
      return;
    }
    if (event.status === 'skipped') {
      this.skippedCount += 1;
      bucket.skippedCount += 1;
      return;
    }
    this.unknownCount += 1;
    bucket.unknownCount += 1;
  }

  recordResponderLog(record: ResponderTurnRecord): void {
    const bucket = this.getOrCreateRedactedBucket(record.groupId);
    const triggerKey = record.isDirectMention ? 'mention' : 'proactive';
    bucket.responderTurns += 1;
    incrementCounter(bucket.responderOutcomes, record.outcome);
    incrementCounter(this.responderOutcomes, record.outcome);
    recordTurnToTriggerStats(bucket.responderByTrigger[triggerKey], record);
    recordTurnToTriggerStats(this.responderByTrigger[triggerKey], record);

    if (record.llmCalled) {
      this.llmCalledTurns += 1;
      bucket.responderLlmCalledTurns += 1;
      incrementCounter(bucket.responderProtocolsUsed, record.protocolMode);
      incrementCounter(this.responderProtocolsUsed, record.protocolMode);
      if (record.usage !== undefined) {
        this.reportedUsageTurns += 1;
        this.reportedInputTokens += record.usage.inputTokens;
        this.reportedOutputTokens += record.usage.outputTokens;
        this.reportedTotalTokens +=
          record.usage.totalTokens ?? record.usage.inputTokens + record.usage.outputTokens;
      } else {
        this.missingUsageTurns += 1;
      }
    }
    if (record.retried) {
      this.retriedTurns += 1;
      bucket.responderRetriedTurns += 1;
    }
    if (typeof record.settledTokens === 'number' && Number.isFinite(record.settledTokens)) {
      bucket.responderSettledTokens += record.settledTokens;
      this.responderSettledTokens += record.settledTokens;
    }
    if (record.outcome === 'send_messages' && record.messageCount > 0) {
      this.plannedSegmentsCount += record.messageCount;
    }
    if (record.errorCategory !== undefined) {
      incrementCounter(this.llmErrorCategories, record.errorCategory);
    }
    if (record.statusCode !== undefined) {
      incrementCounter(this.llmErrorStatusCodes, String(record.statusCode));
    }
  }

  recordRuntimeLogLine(rawLine: string, logFormat: 'pretty' | 'json'): void {
    let level = 'info';
    let component = 'runtime';
    let message = rawLine;
    let logData: Readonly<Record<string, unknown>> | undefined;

    if (logFormat === 'json') {
      try {
        const parsed: unknown = JSON.parse(rawLine);
        if (isRecord(parsed)) {
          if (typeof parsed['level'] === 'string') {
            level = parsed['level'];
          }
          if (typeof parsed['component'] === 'string') {
            component = parsed['component'];
          }
          if (typeof parsed['message'] === 'string') {
            message = parsed['message'];
          }
          if (isRecord(parsed['data'])) {
            logData = parsed['data'];
          }
        }
      } catch {
        message = rawLine;
      }
    } else if (rawLine.includes('[qqbot]')) {
      component = 'qqbot';
    }

    this.recordM8RuntimeLog(component, logData);

    if (level === 'warn') {
      this.runtimeWarnCount += 1;
      incrementCounter(this.runtimeWarningsByComponent, component);
    } else if (level === 'error') {
      this.runtimeErrorCount += 1;
      incrementCounter(this.runtimeErrorsByComponent, component);
    }

    if (component === 'qqbot' || message.includes('[qqbot]')) {
      if (message.includes('已连接到 ')) {
        this.gatewayConnectCount += 1;
      }
      if (/进行第\s+\d+\s+次重连/.test(message)) {
        this.gatewayReconnectCount += 1;
      }
      if (message.includes('收到 op 7 Reconnect')) {
        this.gatewayOp7Count += 1;
      }
      if (message.includes('收到 op 9 Invalid Session')) {
        this.gatewayOp9Count += 1;
      }
      if (message.includes('心跳周期未收到 ACK')) {
        this.gatewayHeartbeatTimeoutCount += 1;
      }
      const closeMatch = /(?:连接关闭|网关连接被拒绝或已终止)\s*\(code=(\d+)/.exec(message);
      if (closeMatch?.[1] !== undefined) {
        incrementCounter(this.gatewayCloseCodes, closeMatch[1]);
      }
    }
  }

  private recordM8RuntimeLog(
    component: string,
    data: Readonly<Record<string, unknown>> | undefined,
  ): void {
    if (data === undefined) {
      return;
    }
    const event = data['event'];
    if (typeof event !== 'string') {
      return;
    }

    if (component === 'memory') {
      if (normalizeFixedEnumKey(event, MARATHON_M8_MEMORY_SUMMARY_RUN_KEYS) !== null) {
        this.m8MemorySummaryRuns += 1;
        return;
      }
      const skipReason = normalizeFixedEnumKey(event, MARATHON_M8_MEMORY_SKIP_REASON_KEYS);
      if (skipReason !== null) {
        this.m8MemorySkippedByReason[skipReason] += 1;
      }
      return;
    }

    if (event === 'persona_refresh_succeeded') {
      if (component !== 'persona') {
        return;
      }
      this.m8PersonaRefreshSuccesses += 1;
      if (data['versionChanged'] === 'changed') {
        this.m8PersonaRefreshVersionChanges += 1;
      }
      return;
    }

    if (event === 'persona_refresh_failed') {
      if (component !== 'persona') {
        return;
      }
      const category = normalizeFixedEnumKey(
        data['category'],
        MARATHON_M8_PERSONA_FAILURE_CATEGORY_KEYS,
      );
      if (category !== null) {
        this.m8PersonaFailuresByCategory[category] += 1;
      }
      return;
    }

    if (event === 'session_reset') {
      if (component !== 'session') {
        return;
      }
      if (data['result'] === 'success') {
        this.m8SessionResetSuccesses += 1;
      }
      if (data['generationAdvanced'] === 'yes') {
        this.m8SessionGenerationAdvances += 1;
      }
      return;
    }

    if (event === 'admin_command_result') {
      if (component !== 'admin') {
        return;
      }
      const command = normalizeFixedEnumKey(data['command'], MARATHON_M8_ADMIN_COMMAND_KEYS);
      const result = normalizeFixedEnumKey(data['result'], MARATHON_M8_ADMIN_COMMAND_RESULT_KEYS);
      if (command === null || result === null) {
        return;
      }
      this.m8AdminByResult[result] += 1;
      if (result === 'handled') {
        this.m8AdminHandledByCommand[command] += 1;
      }
      if (result === 'unauthorized') {
        this.m8AdminUnauthorizedRejections += 1;
      }
      return;
    }

    if (event === 'admin_reply_skipped') {
      if (component !== 'admin') {
        return;
      }
      if (normalizeFixedEnumKey(data['command'], MARATHON_M8_ADMIN_COMMAND_KEYS) === null) {
        return;
      }
      const reason = normalizeFixedEnumKey(
        data['reason'],
        MARATHON_M8_ADMIN_REPLY_SKIP_REASON_KEYS,
      );
      if (reason === null) {
        return;
      }
      this.m8AdminReplySkippedByReason[reason] += 1;
      return;
    }

    if (event === 'group_state_hydration_retry') {
      if (component !== 'session') {
        return;
      }
      const result = data['result'];
      if (result !== 'recovered' && result !== 'failed') {
        return;
      }
      this.m8GroupStateHydrationRetries += 1;
      if (result === 'recovered') {
        this.m8GroupStateHydrationRecoveries += 1;
      }
      return;
    }

    if (event === 'reply_context_isolation') {
      if (component !== 'context') {
        return;
      }
      const excludedGeneration = data['excludedStaleGenerationMessages'];
      const excludedPersona = data['excludedStalePersonaMessages'];
      if (
        typeof excludedGeneration === 'number' &&
        Number.isFinite(excludedGeneration) &&
        excludedGeneration >= 0
      ) {
        this.m8ContextExcludedStaleGenerationMessages += excludedGeneration;
      }
      if (
        typeof excludedPersona === 'number' &&
        Number.isFinite(excludedPersona) &&
        excludedPersona >= 0
      ) {
        this.m8ContextExcludedStalePersonaMessages += excludedPersona;
      }
    }
  }

  private buildM8Metrics(): MarathonM8Metrics {
    return {
      persona: {
        refreshSuccesses: this.m8PersonaRefreshSuccesses,
        refreshVersionChanges: this.m8PersonaRefreshVersionChanges,
        refreshFailuresByCategory: cloneFixedCounts(
          MARATHON_M8_PERSONA_FAILURE_CATEGORY_KEYS,
          this.m8PersonaFailuresByCategory,
        ),
      },
      session: {
        resetSuccesses: this.m8SessionResetSuccesses,
        generationAdvances: this.m8SessionGenerationAdvances,
      },
      adminCommands: {
        handledByCommand: cloneFixedCounts(
          MARATHON_M8_ADMIN_COMMAND_KEYS,
          this.m8AdminHandledByCommand,
        ),
        byResult: cloneFixedCounts(MARATHON_M8_ADMIN_COMMAND_RESULT_KEYS, this.m8AdminByResult),
        unauthorizedRejections: this.m8AdminUnauthorizedRejections,
        replySkippedByReason: cloneFixedCounts(
          MARATHON_M8_ADMIN_REPLY_SKIP_REASON_KEYS,
          this.m8AdminReplySkippedByReason,
        ),
      },
      groupStateHydration: {
        hydrationFailed: this.m8GroupStateHydrationFailed,
        retries: this.m8GroupStateHydrationRetries,
        recoveries: this.m8GroupStateHydrationRecoveries,
      },
      contextIsolation: {
        excludedStaleGenerationMessages: this.m8ContextExcludedStaleGenerationMessages,
        excludedStalePersonaMessages: this.m8ContextExcludedStalePersonaMessages,
      },
      memory: {
        summaryRuns: this.m8MemorySummaryRuns,
        skippedByReason: cloneFixedCounts(
          MARATHON_M8_MEMORY_SKIP_REASON_KEYS,
          this.m8MemorySkippedByReason,
        ),
      },
    };
  }

  formatHeartbeatLine(params: {
    readonly elapsedMs: number;
    readonly targetDurationMs: number;
    readonly activeGroupsCount: number;
    readonly shadowSummary: MarathonShadowSummary;
  }): string {
    let totalInbound = 0;
    for (const stats of this.inboundByAlias.values()) {
      totalInbound += stats.inboundMessages;
    }
    let totalGate = 0;
    for (const bucket of this.redactedLogsByKey.values()) {
      totalGate += bucket.gateTotalDecisions;
    }
    const rssLabel =
      this.finalMemory !== null ? formatMegabytes(this.finalMemory.rssBytes) : '未知';
    const totalErrors =
      this.runtimeErrorCount +
      this.summaryWriteFailureCount +
      Object.values(this.sessionErrorsByPhase).reduce((sum, count) => sum + count, 0);
    const modeLabel = this.allowSend ? `可发送:${this.sendMode}` : '只读';
    const sendStatusPart = this.allowSend
      ? `实发=${this.actualSentCount}(拒绝=${this.rejectedCount}, 跳过=${this.skippedCount}, 未知=${this.unknownCount})`
      : `只读拦截=${this.blockedReadOnlyCount}(实发=${this.actualSentCount})`;
    return (
      `[qqbot-marathon][心跳][${modeLabel}] 已运行=${formatDurationClock(params.elapsedMs)}/${formatDurationClock(params.targetDurationMs)}` +
      ` | 活跃群=${params.activeGroupsCount}` +
      ` | 入站=${totalInbound}` +
      ` | 门控=${totalGate}` +
      ` | 门控前退出=${formatPreGateExitsCompact(this.totalPreGateExits)}` +
      ` | ${sendStatusPart}` +
      ` | LLM调用=${this.llmCalledTurns}(token=${this.responderSettledTokens})` +
      ` | 重连=${this.gatewayReconnectCount}` +
      ` | 错误=${totalErrors}` +
      ` | 内存RSS=${rssLabel}` +
      ` | 影子对照[${formatShadowSummaryCompact(params.shadowSummary)}]` +
      ` | M8[${formatM8SummaryCompact(this.buildM8Metrics())}]`
    );
  }

  buildSummary(params: {
    readonly config: AppConfig;
    readonly status: MarathonSummaryReport['status'];
    readonly gatewayReady: boolean;
    readonly startedAtIso: string | null;
    readonly endedAtIso: string | null;
    readonly targetDurationMs: number;
    readonly actualDurationMs: number;
    readonly heartbeatIntervalMs: number;
    readonly exitReason: MarathonExitReason | null;
    readonly exitCode: 0 | 1 | null;
    readonly errorCategory: string | null;
    readonly activeGroups: readonly string[];
    readonly budgetDays: readonly MarathonBudgetDaySummary[];
    readonly dailySendLedgerCount: number | null;
    readonly shadowComparison: MarathonShadowSummary;
    readonly shadowStopUnconfirmed: boolean;
  }): MarathonSummaryReport {
    for (const activeGroupId of params.activeGroups) {
      this.getOrCreateInboundStats(activeGroupId);
    }

    const directLogsByAlias = new Map<string, MutableRedactedLogStats>();
    const ambiguousLogs = createEmptyRedactedStats();
    const ambiguousCandidateAliases = new Set<string>();
    let hasAmbiguousGroupLogs = false;

    for (const [redactedKey, bucket] of this.redactedLogsByKey.entries()) {
      const candidateAliases = this.redactedToAliasesMap.get(redactedKey);
      if (candidateAliases !== undefined && candidateAliases.size === 1) {
        const singleAlias = [...candidateAliases][0]!;
        let target = directLogsByAlias.get(singleAlias);
        if (target === undefined) {
          target = createEmptyRedactedStats();
          directLogsByAlias.set(singleAlias, target);
        }
        mergeRedactedStats(target, bucket);
      } else {
        hasAmbiguousGroupLogs = true;
        mergeRedactedStats(ambiguousLogs, bucket);
        if (candidateAliases !== undefined) {
          for (const candidateAlias of candidateAliases) {
            ambiguousCandidateAliases.add(candidateAlias);
          }
        }
      }
    }

    const allAliases = new Set<string>([
      ...this.inboundByAlias.keys(),
      ...directLogsByAlias.keys(),
    ]);
    const sortedAliases = [...allAliases].sort(compareGroupAliases);
    const perGroup: Record<string, MarathonGroupStats> = {};
    let totalInboundMessages = 0;
    let totalGateDecisions = ambiguousLogs.gateTotalDecisions;

    for (const alias of sortedAliases) {
      const inbound = this.inboundByAlias.get(alias) ?? {
        inboundMessages: 0,
        inboundMentionMessages: 0,
        inboundBotSenderMessages: 0,
        inboundBackfillMessages: 0,
        sendabilityChanges: { sendable: 0, muted: 0, removed: 0 },
      };
      const logStats = directLogsByAlias.get(alias) ?? createEmptyRedactedStats();
      totalInboundMessages += inbound.inboundMessages;
      totalGateDecisions += logStats.gateTotalDecisions;
      perGroup[alias] = {
        inboundMessages: inbound.inboundMessages,
        inboundMentionMessages: inbound.inboundMentionMessages,
        inboundBotSenderMessages: inbound.inboundBotSenderMessages,
        inboundBackfillMessages: inbound.inboundBackfillMessages,
        sendabilityChanges: { ...inbound.sendabilityChanges },
        gate: {
          totalDecisions: logStats.gateTotalDecisions,
          actions: cloneSortedCounters(logStats.gateActions),
          reasons: cloneSortedCounters(logStats.gateReasons),
        },
        preGateExits: clonePreGateExitStats(logStats.preGateExits),
        responder: {
          turns: logStats.responderTurns,
          llmCalledTurns: logStats.responderLlmCalledTurns,
          retriedTurns: logStats.responderRetriedTurns,
          outcomes: cloneSortedCounters(logStats.responderOutcomes),
          protocolsUsed: cloneSortedCounters(logStats.responderProtocolsUsed),
          byTrigger: {
            mention: cloneTriggerResponderStats(logStats.responderByTrigger.mention),
            proactive: cloneTriggerResponderStats(logStats.responderByTrigger.proactive),
          },
          settledTokens: logStats.responderSettledTokens,
        },
        send: {
          sentCount: logStats.sentCount,
          blockedReadOnlyCount: logStats.blockedReadOnlyCount,
          rejectedCount: logStats.rejectedCount,
          skippedCount: logStats.skippedCount,
          unknownCount: logStats.unknownCount,
        },
      };
    }

    const latestDay = params.budgetDays[params.budgetDays.length - 1];
    const latestDayRemainingTokens =
      latestDay !== undefined
        ? Math.max(
            0,
            params.config.budget.dailyTokens -
              (latestDay.globalUsedTokens + latestDay.globalReservedTokens),
          )
        : null;

    const missingSamples: string[] = [];
    const missingSampleNotes: string[] = [];

    if (!params.gatewayReady) {
      missingSamples.push('gateway_session');
      missingSampleNotes.push('网关未成功就绪，缺少长测运行时长与网关在线样本');
    }
    if (totalInboundMessages === 0) {
      missingSamples.push('inbound_messages');
      missingSampleNotes.push('运行期间未收到任何群入站消息样本');
    }
    if (totalGateDecisions === 0) {
      missingSamples.push('gate_decisions');
      missingSampleNotes.push(
        this.totalPreGateExits.total > 0
          ? `运行期间未产生任何发言门控决策样本（门控前退出=${formatPreGateExitsCompact(this.totalPreGateExits)}）`
          : '运行期间未产生任何发言门控决策样本',
      );
    }
    if (hasAmbiguousGroupLogs) {
      missingSamples.push('ambiguous_gate_group_attribution');
      missingSampleNotes.push(
        '存在首尾脱敏标识相同的群，无法按群拆分部分门控/回复统计，已隔离计入歧义汇总',
      );
    }
    if (this.llmCalledTurns === 0) {
      missingSamples.push('model_usage');
      missingSampleNotes.push('运行期间未触发大模型调用，缺少模型用量样本');
    } else if (this.missingUsageTurns > 0) {
      missingSamples.push('partial_model_usage');
      missingSampleNotes.push(`有 ${this.missingUsageTurns} 次模型调用未返回 usage 统计`);
    }
    const hasSendAttempts =
      this.plannedSegmentsCount > 0 ||
      this.blockedReadOnlyCount > 0 ||
      this.actualSentCount > 0 ||
      this.rejectedCount > 0 ||
      this.skippedCount > 0 ||
      this.unknownCount > 0;
    if (!hasSendAttempts) {
      missingSamples.push('send_candidates');
      missingSampleNotes.push(
        params.config.qqbot.allowSend
          ? '运行期间未产生候选发送与实际发送消息（仅观察或保持沉默）'
          : '运行期间未产生候选发送消息（仅只读观察或保持沉默）',
      );
    } else if (params.config.qqbot.allowSend && this.actualSentCount === 0) {
      missingSamples.push('actual_sends');
      missingSampleNotes.push('运行期间虽有候选发送，但实际确认发送条数为 0');
    }
    if (this.memorySampleCount === 0) {
      missingSamples.push('memory_samples');
      missingSampleNotes.push('运行期间未采集到进程内存样本');
    }
    if (params.shadowComparison.configuredEnabled && !params.shadowComparison.reportAvailable) {
      missingSamples.push('shadow_comparison_report');
      missingSampleNotes.push(
        '影子对照已配置启用，但无法读取其脱敏报告；相关计数以 null 保留，未按 0 记录',
      );
    }
    if (params.shadowStopUnconfirmed) {
      missingSamples.push('shadow_comparison_stop_unconfirmed');
      missingSampleNotes.push(
        '影子对照已配置启用且停止后报告仍可读，但状态仍为 active，未正常终结；已保留已知数字且未改变原退出原因与状态',
      );
    }

    return {
      schemaVersion: 1,
      mode: params.config.qqbot.allowSend ? 'qqbot-marathon-send' : 'qqbot-marathon-readonly',
      status: params.status,
      configSummary: {
        adapter: 'qqbot',
        allowAllGroups: true,
        readAllMessages: true,
        allowSend: params.config.qqbot.allowSend,
        sendMode: params.config.qqbot.sendMode,
        behaviorActivity: params.config.behavior.activity,
        retryProactivePlainText: params.config.behavior.retryProactivePlainText,
        dailyTokenBudget: params.config.budget.dailyTokens,
        perGroupDailyTokenBudget: params.config.budget.perGroupDailyTokens,
      },
      timing: {
        gatewayReady: params.gatewayReady,
        startedAtIso: params.startedAtIso,
        endedAtIso: params.endedAtIso,
        targetDurationMs: params.targetDurationMs,
        actualDurationMs: params.actualDurationMs,
        heartbeatIntervalMs: params.heartbeatIntervalMs,
        heartbeatCount: this.heartbeatCount,
      },
      exit: {
        reason: params.exitReason,
        code: params.exitCode,
        errorCategory: params.errorCategory,
      },
      groups: {
        activeGroupsCount: params.activeGroups.length,
        observedGroupsCount: sortedAliases.length,
        totalInboundMessages,
        totalGateDecisions,
        preGateExits: clonePreGateExitStats(this.totalPreGateExits),
        perGroup,
        ambiguousAttribution: {
          hasAmbiguity: hasAmbiguousGroupLogs,
          candidateGroupAliases: [...ambiguousCandidateAliases].sort(compareGroupAliases),
          totalGateDecisions: ambiguousLogs.gateTotalDecisions,
          gateActions: cloneSortedCounters(ambiguousLogs.gateActions),
          gateReasons: cloneSortedCounters(ambiguousLogs.gateReasons),
          preGateExits: clonePreGateExitStats(ambiguousLogs.preGateExits),
          responderTurns: ambiguousLogs.responderTurns,
          llmCalledTurns: ambiguousLogs.responderLlmCalledTurns,
          responderRetriedTurns: ambiguousLogs.responderRetriedTurns,
          responderOutcomes: cloneSortedCounters(ambiguousLogs.responderOutcomes),
          responderProtocolsUsed: cloneSortedCounters(ambiguousLogs.responderProtocolsUsed),
          responderByTrigger: {
            mention: cloneTriggerResponderStats(ambiguousLogs.responderByTrigger.mention),
            proactive: cloneTriggerResponderStats(ambiguousLogs.responderByTrigger.proactive),
          },
          settledTokens: ambiguousLogs.responderSettledTokens,
          sentCount: ambiguousLogs.sentCount,
          blockedReadOnlyCount: ambiguousLogs.blockedReadOnlyCount,
          rejectedCount: ambiguousLogs.rejectedCount,
          skippedCount: ambiguousLogs.skippedCount,
          unknownCount: ambiguousLogs.unknownCount,
        },
      },
      send: {
        allowSend: params.config.qqbot.allowSend,
        sendMode: params.config.qqbot.sendMode,
        actualSentCount: this.actualSentCount,
        dailySendLedgerCount: params.dailySendLedgerCount,
        plannedSegmentsCount: this.plannedSegmentsCount,
        blockedReadOnlyCount: this.blockedReadOnlyCount,
        rejectedCount: this.rejectedCount,
        skippedCount: this.skippedCount,
        unknownCount: this.unknownCount,
        blockedReasons: cloneSortedCounters(this.blockedReasons),
      },
      modelAndBudget: {
        llmCalledTurns: this.llmCalledTurns,
        retriedTurns: this.retriedTurns,
        outcomes: cloneSortedCounters(this.responderOutcomes),
        protocolsUsed: cloneSortedCounters(this.responderProtocolsUsed),
        byTrigger: {
          mention: cloneTriggerResponderStats(this.responderByTrigger.mention),
          proactive: cloneTriggerResponderStats(this.responderByTrigger.proactive),
        },
        reportedUsageTurns: this.reportedUsageTurns,
        missingUsageTurns: this.missingUsageTurns,
        reportedInputTokens: this.reportedInputTokens,
        reportedOutputTokens: this.reportedOutputTokens,
        reportedTotalTokens: this.reportedTotalTokens,
        responderSettledTokens: this.responderSettledTokens,
        dailyTokenBudget: params.config.budget.dailyTokens,
        perGroupDailyTokenBudget: params.config.budget.perGroupDailyTokens,
        budgetDays: params.budgetDays,
        latestDayRemainingTokens,
        errorCategories: cloneSortedCounters(this.llmErrorCategories),
        errorStatusCodes: cloneSortedCounters(this.llmErrorStatusCodes),
      },
      reconnectsAndErrors: {
        gatewayConnectCount: this.gatewayConnectCount,
        gatewayReconnectCount: this.gatewayReconnectCount,
        gatewayOp7Count: this.gatewayOp7Count,
        gatewayOp9Count: this.gatewayOp9Count,
        gatewayHeartbeatTimeoutCount: this.gatewayHeartbeatTimeoutCount,
        gatewayCloseCodes: cloneSortedCounters(this.gatewayCloseCodes),
        runtimeWarnCount: this.runtimeWarnCount,
        runtimeErrorCount: this.runtimeErrorCount,
        runtimeWarningsByComponent: cloneSortedCounters(this.runtimeWarningsByComponent),
        runtimeErrorsByComponent: cloneSortedCounters(this.runtimeErrorsByComponent),
        sessionWarningsByReason: cloneSortedCounters(this.sessionWarningsByReason),
        sessionErrorsByPhase: cloneSortedCounters(this.sessionErrorsByPhase),
        summaryWriteFailureCount: this.summaryWriteFailureCount,
        fatalErrorCategory: this.fatalErrorCategory,
      },
      m8: this.buildM8Metrics(),
      shadowComparison: params.shadowComparison,
      memory: {
        sampleCount: this.memorySampleCount,
        initial: this.initialMemory,
        peak: this.peakMemory,
        final: this.finalMemory,
      },
      missingSamples,
      missingSampleNotes,
    };
  }
}

function sanitizeSummaryForWrite(report: MarathonSummaryReport): MarathonSummaryReport {
  return {
    ...report,
    m8: buildWhitelistedM8Metrics(report.m8),
  };
}

export async function writeSummaryAtomic(
  paths: MarathonPaths,
  report: MarathonSummaryReport,
): Promise<void> {
  const summaryDir = path.dirname(paths.summaryPath);
  await mkdir(summaryDir, { recursive: true });
  const tempPath = path.join(summaryDir, `.${MARATHON_SUMMARY_FILENAME}.${process.pid}.tmp`);
  const payload = `${JSON.stringify(sanitizeSummaryForWrite(report), null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, 'utf8');
    await rename(tempPath, paths.summaryPath);
  } catch (error: unknown) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function buildWhitelistedRunEvent(
  event: 'heartbeat' | 'terminal',
  summary: MarathonSummaryReport,
): Record<string, unknown> {
  const shadow = summary.shadowComparison;
  return {
    schemaVersion: 1,
    event,
    mode: summary.mode,
    status: summary.status,
    elapsedMs: summary.timing.actualDurationMs,
    targetDurationMs: summary.timing.targetDurationMs,
    allowSend: summary.configSummary.allowSend,
    sendMode: summary.configSummary.sendMode,
    activeGroupsCount: summary.groups.activeGroupsCount,
    observedGroupsCount: summary.groups.observedGroupsCount,
    inboundMessages: summary.groups.totalInboundMessages,
    gateDecisions: summary.groups.totalGateDecisions,
    preGateExits: summary.groups.preGateExits,
    plannedSegmentsCount: summary.send.plannedSegmentsCount,
    sentCount: summary.send.actualSentCount,
    blockedReadOnlyCount: summary.send.blockedReadOnlyCount,
    rejectedCount: summary.send.rejectedCount,
    skippedCount: summary.send.skippedCount,
    unknownCount: summary.send.unknownCount,
    llmCalledTurns: summary.modelAndBudget.llmCalledTurns,
    settledTokens: summary.modelAndBudget.responderSettledTokens,
    reportedTotalTokens: summary.modelAndBudget.reportedTotalTokens,
    reconnectCount: summary.reconnectsAndErrors.gatewayReconnectCount,
    runtimeErrorCount: summary.reconnectsAndErrors.runtimeErrorCount,
    shadow: {
      configuredEnabled: shadow.configuredEnabled,
      reportAvailable: shadow.reportAvailable,
      status: shadow.status,
      unavailableReason: shadow.unavailableReason,
      modelCalls: shadow.modelCalls,
      modelTokens: shadow.modelTokens,
      groupsObserved: shadow.groups.observed,
      groupsTracked: shadow.groups.tracked,
      candidateReply: shadow.candidateDecisions.reply,
      candidateSilence: shadow.candidateDecisions.silence,
      candidateUndecided: shadow.candidateDecisions.undecided,
      candidatePending: shadow.candidateDecisions.pending,
      coalescedNonTriggerMessages: shadow.events.coalescedNonTriggerMessages,
      preSendReevaluations: shadow.events.preSendReevaluations,
      preSendSkips: shadow.events.preSendSkips,
    },
    m8: buildWhitelistedM8Metrics(summary.m8),
    exit: {
      reason: summary.exit.reason,
      code: summary.exit.code,
      errorCategory: summary.exit.errorCategory,
    },
  };
}

export async function appendRunEventSafely(
  eventsPath: string,
  event: 'heartbeat' | 'terminal',
  summary: MarathonSummaryReport,
  errorOut: (line: string) => void,
): Promise<void> {
  try {
    const payload = `${JSON.stringify(buildWhitelistedRunEvent(event, summary))}\n`;
    await appendFile(eventsPath, payload, { encoding: 'utf8', flag: 'a' });
  } catch {
    errorOut('[qqbot-marathon] 警告：轻量事件日志 events.jsonl 追加失败，主流程与脱敏汇总继续。');
  }
}

async function collectBudgetDaysSnapshot(
  runtime: BotRuntime,
  tracker: MarathonTracker,
): Promise<MarathonBudgetDaySummary[]> {
  tracker.recordDayKey(runtime.budgetLedger.getDayKey());
  const days: MarathonBudgetDaySummary[] = [];
  for (const dayKey of [...tracker.getSeenDayKeys()].sort((left, right) =>
    left.localeCompare(right),
  )) {
    try {
      const summary = await runtime.budgetLedger.getDaySummary(dayKey);
      const perGroup: Record<
        string,
        { readonly usedTokens: number; readonly reservedTokens: number }
      > = {};
      for (const groupEntry of summary.groups) {
        const sepIndex = groupEntry.groupKey.indexOf(':');
        const rawGroupId =
          sepIndex !== -1 ? groupEntry.groupKey.slice(sepIndex + 1) : groupEntry.groupKey;
        const alias = tracker.registerRawGroupAlias(rawGroupId);
        const existing = perGroup[alias];
        perGroup[alias] = {
          usedTokens: (existing?.usedTokens ?? 0) + groupEntry.usedTokens,
          reservedTokens: (existing?.reservedTokens ?? 0) + groupEntry.reservedTokens,
        };
      }
      days.push({
        dayKey: summary.dayKey,
        globalUsedTokens: summary.globalUsedTokens,
        globalReservedTokens: summary.globalReservedTokens,
        perGroup,
      });
    } catch {
      void 0;
    }
  }
  return days;
}

async function readDailySendCountSafely(runtime: BotRuntime): Promise<number | null> {
  if (runtime.store.getDailySendCount === undefined) {
    return null;
  }
  try {
    return await runtime.store.getDailySendCount(runtime.budgetLedger.getDayKey());
  } catch {
    return null;
  }
}

function resolveExitReasonLabel(reason: MarathonExitReason): string {
  switch (reason) {
    case 'duration_completed':
      return '达到目标运行时间（6 小时完成）';
    case 'signal_stop':
      return '收到终端中断信号（Ctrl+C / SIGTERM）';
    case 'abort_signal':
      return '收到外部中止信号';
    case 'adapter_fatal_error':
      return '适配器发生致命错误';
    case 'startup_timeout':
      return '网关启动超时（未在规定时间内收到 READY）';
    case 'startup_failed':
      return '网关连接或启动失败';
    case 'stop_error':
      return '优雅停止过程发生异常';
    case 'summary_write_failed':
      return '脱敏汇总 JSON 写入失败';
    case 'runtime_error':
      return '运行期间发生未预期异常';
  }
}

export async function runQqbotMarathon(
  options: RunQqbotMarathonOptions = {},
): Promise<RunQqbotMarathonResult> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });

  let allowSendAuthorized = false;
  let gentleMode = false;
  if (options.argv !== undefined) {
    try {
      const parsed = parseArgs({
        args: [...options.argv],
        options: {
          help: { type: 'boolean', short: 'h' },
          'allow-send': { type: 'boolean' },
          'm7-gentle': { type: 'boolean' },
        },
        allowPositionals: true,
        strict: true,
      });
      if (parsed.values.help === true) {
        info(formatMarathonUsageText());
        return { exitCode: 0, exitReason: 'help', summaryPath: null, summary: null };
      }
      if (parsed.positionals.length > 0) {
        errorOut(
          '[qqbot-marathon] 本脚本不支持位置参数或自定义路径参数；仅支持无参数（只读）、--allow-send、--m7-gentle（可与 --allow-send 组合）或 --help。',
        );
        return { exitCode: 1, exitReason: 'preflight_failed', summaryPath: null, summary: null };
      }
      allowSendAuthorized = parsed.values['allow-send'] === true;
      gentleMode = parsed.values['m7-gentle'] === true;
    } catch {
      errorOut(
        '[qqbot-marathon] 检测到未授权或无效参数，不支持自定义路径参数；仅支持无参数（只读）、--allow-send、--m7-gentle（可与 --allow-send 组合）或 --help。',
      );
      return { exitCode: 1, exitReason: 'preflight_failed', summaryPath: null, summary: null };
    }
  }

  const rootDir = options.rootDir ?? DEFAULT_SCRIPT_ROOT_DIR;
  const rawEnv = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const clock = options.clock ?? new SystemClock();
  const durationMs = Math.max(1, options.durationMs ?? MARATHON_DURATION_MS);
  const heartbeatIntervalMs = Math.max(
    1,
    options.heartbeatIntervalMs ?? MARATHON_HEARTBEAT_INTERVAL_MS,
  );
  const startupTimeoutMs = Math.max(1, options.startupTimeoutMs ?? MARATHON_STARTUP_TIMEOUT_MS);
  const memoryUsageFn = options.memoryUsageFn ?? (() => process.memoryUsage());

  if (options.signal?.aborted) {
    return { exitCode: 0, exitReason: 'abort_signal', summaryPath: null, summary: null };
  }

  const preflight = await preflightMarathonConfig({
    rootDir,
    rawEnv,
    platform,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    allowSendAuthorized,
    gentleMode,
    nowMs: clock.now(),
  });
  if (!preflight.ok) {
    errorOut('[qqbot-marathon] 启动前校验失败，未发起任何网络连接，请按以下指引处理：');
    preflight.errors.forEach((problem, index) => {
      errorOut(`  ${index + 1}. ${problem}`);
    });
    return { exitCode: 1, exitReason: 'preflight_failed', summaryPath: null, summary: null };
  }

  if (options.signal?.aborted) {
    return { exitCode: 0, exitReason: 'abort_signal', summaryPath: null, summary: null };
  }

  const { paths, config, retryProactivePlainTextDefaulted, isolatedEnv, warnings } = preflight;
  const gentleRunLocation =
    gentleMode && paths.runDir !== undefined && paths.eventsPath !== undefined
      ? {
          runDir: `${formatRelativeProjectPath(paths.rootDir, paths.runDir)}/`,
          summary: formatRelativeProjectPath(paths.rootDir, paths.summaryPath),
          events: formatRelativeProjectPath(paths.rootDir, paths.eventsPath),
        }
      : null;
  for (const warningLine of warnings) {
    info(`[qqbot-marathon] ${warningLine}`);
  }
  if (config.qqbot.allowSend) {
    info(
      `[qqbot-marathon] 启动前校验通过：官方 QQ Bot 全群真实发言模式（已由 --allow-send 明确授权，allowAllGroups=true, readAllMessages=true, allowSend=true, sendMode=${config.qqbot.sendMode}）`,
    );
    info('================================================================');
    info(
      `[qqbot-marathon] ⚠️  【高可见警告：已解除只读并启用真实发言】所有已加入且收到网关事件的群均可能实际发言（allowAllGroups=true, sendMode=${config.qqbot.sendMode}, readAllMessages=${String(config.qqbot.readAllMessages)}）！`,
    );
    info(
      '[qqbot-marathon] 请确认已获得相关群运行授权，且已履行模型备案、用户告知与内容过滤要求；原配额与限频保持不变，按 Ctrl+C 可随时停止。',
    );
    if (gentleRunLocation !== null) {
      info(
        `[qqbot-marathon] 注意：本次运行使用独立目录 ${gentleRunLocation.runDir}，汇总 ${gentleRunLocation.summary} 与事件日志 ${gentleRunLocation.events} 仅写入该目录，不写旧报告、不覆盖并发运行记录。`,
      );
    } else {
      info(
        '[qqbot-marathon] 注意：汇总报告沿用 data/qqbot-marathon/data/marathon-summary.json，本次运行（及后续重跑）将覆盖前次同路径汇总。',
      );
    }
    info('================================================================');
  } else {
    info(
      '[qqbot-marathon] 启动前校验通过：官方 QQ Bot 全群无名单全量只读模式（allowAllGroups=true, readAllMessages=true, allowSend=false）',
    );
    if (gentleRunLocation !== null) {
      info(
        `[qqbot-marathon] 注意：本次运行使用独立目录 ${gentleRunLocation.runDir}，汇总 ${gentleRunLocation.summary} 与事件日志 ${gentleRunLocation.events} 仅写入该目录，不写旧报告、不覆盖并发运行记录。`,
      );
    } else {
      info(
        '[qqbot-marathon] 注意：汇总报告沿用 data/qqbot-marathon/data/marathon-summary.json，重复运行将覆盖前次同路径汇总。',
      );
    }
  }
  if (gentleMode) {
    info(
      `[qqbot-marathon] M7 温柔版 mio 模式：内存固定使用 ${MARATHON_GENTLE_PERSONA_RELATIVE_PATH} 并开启 M7 影子对照（不修改磁盘配置与原人设；模型、供应方、密钥环境名、配额、数据库、锁与主策略保持不变；6 小时计时不变）。`,
    );
    if (gentleRunLocation !== null) {
      info(
        `[qqbot-marathon] 本次独立运行位置：${gentleRunLocation.summary}（事件日志 ${gentleRunLocation.events}；不写入旧报告路径）`,
      );
    }
  }
  if (config.behavior.retryProactivePlainText) {
    const sourceText = retryProactivePlainTextDefaulted
      ? '未在 config.yaml 显式配置，长测默认开启'
      : 'config.yaml 显式开启';
    info(
      `[qqbot-marathon] 主动普通文本纠偏已启用（behavior.retryProactivePlainText=true，${sourceText}）：非点名首轮返回普通文本（不含独立 [SILENT] 标记）时，将按同协议最多额外发起 1 次纠正调用（可能多一次模型调用）。`,
    );
  } else {
    info(
      '[qqbot-marathon] 主动普通文本纠偏已关闭（behavior.retryProactivePlainText=false，config.yaml 显式关闭）：非点名普通文本将直接忽略，不会触发额外调用。',
    );
  }
  info('[qqbot-marathon] 正在连接官方 QQ Bot 网关...');

  const tracker = new MarathonTracker({
    allowSend: config.qqbot.allowSend,
    sendMode: config.qqbot.sendMode,
  });
  const runAbortController = new AbortController();
  const startupTimeoutController = new AbortController();
  let resolveStartupWaitAbort: (() => void) | null = null;
  const startupWaitAbortPromise = new Promise<void>((resolve) => {
    resolveStartupWaitAbort = resolve;
  });
  const forceExit =
    options.forceExit ??
    ((code: number) => {
      process.exit(code);
    });

  const lifecycleState: {
    stopRequested: boolean;
    stoppingOrStopped: boolean;
    exitReason: MarathonExitReason;
    errorCategory: string | null;
    gatewayReady: boolean;
    startedAtIso: string | null;
    startedMonotonicMs: number;
    runtime: BotRuntime | null;
  } = {
    stopRequested: false,
    stoppingOrStopped: false,
    exitReason: 'runtime_error',
    errorCategory: null,
    gatewayReady: false,
    startedAtIso: null,
    startedMonotonicMs: 0,
    runtime: null,
  };
  let unsubscribeEvents: Unsubscribe | null = null;

  const requestStop = (reason: MarathonExitReason): void => {
    if (!lifecycleState.stopRequested) {
      lifecycleState.stopRequested = true;
      lifecycleState.exitReason = reason;
      runAbortController.abort();
      startupTimeoutController.abort();
      resolveStartupWaitAbort?.();
      if (lifecycleState.runtime !== null && !lifecycleState.gatewayReady) {
        void lifecycleState.runtime.stop().catch(() => undefined);
      }
    }
  };

  const handleOsSignal = createStopSignalHandler({
    clock,
    isStopping: () => lifecycleState.stopRequested,
    onFirstSignal: () => {
      info('[qqbot-marathon] 收到中断信号，正在优雅停止并生成脱敏汇总...');
      requestStop('signal_stop');
    },
    onForceExitSignal: () => {
      errorOut('[qqbot-marathon] 再次收到中断信号，已强制退出。');
    },
    forceExit,
  });

  const signalHandlers = new Map<string, () => void>();
  const registerSignals = options.registerSignals ?? true;
  if (registerSignals) {
    for (const signalName of STOP_SIGNALS) {
      const handler = (): void => {
        handleOsSignal(signalName);
      };
      try {
        process.on(signalName, handler);
        signalHandlers.set(signalName, handler);
      } catch {
        void 0;
      }
    }
  }

  const onExternalAbort = (): void => {
    requestStop('abort_signal');
  };
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    if (options.signal?.aborted) {
      requestStop('abort_signal');
      return { exitCode: 0, exitReason: 'abort_signal', summaryPath: null, summary: null };
    }

    try {
      const createRuntime =
        options.runtimeFactory ??
        ((runtimeOptions: CreateRuntimeOptions) => BotRuntime.create(runtimeOptions));
      lifecycleState.runtime = await createRuntime({
        config,
        adapterKind: 'qqbot',
        verbose: false,
        showContent: false,
        showInboundSequence: false,
        cwd: paths.instanceDir,
        env: isolatedEnv,
        platform,
        ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
        clock,
        ...(options.random !== undefined ? { random: options.random } : {}),
        ...(options.adapter !== undefined ? { adapter: options.adapter } : {}),
        ...(options.llmClient !== undefined ? { llmClient: options.llmClient } : {}),
        ...(options.visionLlmClient !== undefined
          ? { visionLlmClient: options.visionLlmClient }
          : {}),
        ...(options.qqbotTestOptions !== undefined
          ? { qqbotTestOptions: options.qqbotTestOptions }
          : {}),
        onSessionLog: (entry) => {
          tracker.recordSessionLog(entry);
        },
        onResponderLog: (record) => {
          tracker.recordResponderLog(record);
        },
        onAdminReplySettled: (event) => {
          tracker.recordAdminReplySettled(event);
        },
        onAdapterFatalError: (fatalError) => {
          const safeCategory = classifyErrorCategory(fatalError);
          tracker.recordFatalError(safeCategory);
          if (!lifecycleState.stopRequested) {
            lifecycleState.errorCategory = safeCategory;
            errorOut(`[qqbot-marathon] ${formatSafeErrorGuidance(safeCategory)}`);
            requestStop('adapter_fatal_error');
          }
        },
        logWriter: (rawLine) => {
          tracker.recordRuntimeLogLine(rawLine, config.logging.format);
        },
      });
    } catch (createError: unknown) {
      const safeCategory = classifyErrorCategory(createError);
      errorOut(`[qqbot-marathon] 初始化失败：${formatSafeErrorGuidance(safeCategory)}`);
      return { exitCode: 1, exitReason: 'startup_failed', summaryPath: null, summary: null };
    }

    const activeRuntime = lifecycleState.runtime;
    unsubscribeEvents = activeRuntime.adapter.onEvent((event) => {
      tracker.recordAdapterEvent(event, activeRuntime.adapter.selfUserId, (groupId) =>
        activeRuntime.isGroupAllowed(groupId),
      );
    });

    let persistTail: Promise<void> = Promise.resolve();

    const enqueueHeartbeatPersist = (
      elapsedMs: number,
      shadowSummary: MarathonShadowSummary,
    ): void => {
      persistTail = persistTail.then(async () => {
        if (lifecycleState.stoppingOrStopped) {
          return;
        }
        let runningSummary: MarathonSummaryReport | null = null;
        try {
          const activeGroupsSnapshot = activeRuntime.getAllowedGroups();
          const budgetDays = await collectBudgetDaysSnapshot(activeRuntime, tracker);
          const dailySendLedgerCount = await readDailySendCountSafely(activeRuntime);
          runningSummary = tracker.buildSummary({
            config,
            status: 'running',
            gatewayReady: lifecycleState.gatewayReady,
            startedAtIso: lifecycleState.startedAtIso,
            endedAtIso: null,
            targetDurationMs: durationMs,
            actualDurationMs: elapsedMs,
            heartbeatIntervalMs,
            exitReason: null,
            exitCode: null,
            errorCategory: null,
            activeGroups: activeGroupsSnapshot,
            budgetDays,
            dailySendLedgerCount,
            shadowComparison: shadowSummary,
            shadowStopUnconfirmed: false,
          });
          await writeSummaryAtomic(paths, runningSummary);
        } catch {
          tracker.recordSummaryWriteFailure();
          errorOut('[qqbot-marathon] 警告：脱敏汇总 JSON 写入失败，请检查数据目录权限或磁盘空间。');
        }
        if (paths.eventsPath !== undefined && runningSummary !== null) {
          await appendRunEventSafely(paths.eventsPath, 'heartbeat', runningSummary, errorOut);
        }
      });
    };

    if (!lifecycleState.stopRequested && !options.signal?.aborted) {
      let startupTimedOut = false;
      const startupTimeoutPromise = clock
        .sleep(startupTimeoutMs, startupTimeoutController.signal)
        .then(() => {
          if (!lifecycleState.gatewayReady && !lifecycleState.stopRequested) {
            startupTimedOut = true;
            lifecycleState.errorCategory = 'startup_timeout';
            tracker.recordFatalError('startup_timeout');
            errorOut(`[qqbot-marathon] ${formatSafeErrorGuidance('startup_timeout')}`);
            requestStop('startup_timeout');
          }
        })
        .catch(() => undefined);

      const startPromise = activeRuntime.start();
      startPromise.catch(() => undefined);
      try {
        await Promise.race([startPromise, startupWaitAbortPromise]);
        if (!lifecycleState.stopRequested) {
          await startPromise;
        }
      } catch (startError: unknown) {
        if (!lifecycleState.stopRequested && !startupTimedOut) {
          const safeCategory = classifyErrorCategory(startError);
          tracker.recordFatalError(safeCategory);
          lifecycleState.errorCategory = safeCategory;
          lifecycleState.exitReason = 'startup_failed';
          errorOut(`[qqbot-marathon] 网关启动失败：${formatSafeErrorGuidance(safeCategory)}`);
        }
      } finally {
        startupTimeoutController.abort();
        await startupTimeoutPromise;
      }
    } else if (!lifecycleState.stopRequested && options.signal?.aborted) {
      requestStop('abort_signal');
    }

    if (!lifecycleState.stopRequested && lifecycleState.errorCategory === null) {
      lifecycleState.gatewayReady = true;
      lifecycleState.startedAtIso = new Date(clock.now()).toISOString();
      lifecycleState.startedMonotonicMs = readClockMonotonicMs(clock);
      tracker.sampleMemory(memoryUsageFn());
      tracker.recordDayKey(activeRuntime.budgetLedger.getDayKey());

      info(
        config.qqbot.allowSend
          ? `[qqbot-marathon] 网关连接成功，已开始 ${formatDurationClock(durationMs)} 全群真实发言长测计时（sendMode=${config.qqbot.sendMode}；按 Ctrl+C 可随时优雅停止）。`
          : `[qqbot-marathon] 网关连接成功，已开始 ${formatDurationClock(durationMs)} 只读长测计时（按 Ctrl+C 可随时优雅停止）。`,
      );

      const durationPromise = clock
        .sleep(durationMs, runAbortController.signal)
        .then(() => {
          if (!lifecycleState.stopRequested) {
            info('[qqbot-marathon] 已达到目标长测时长，正在优雅停止并保存脱敏汇总...');
            requestStop('duration_completed');
          }
        })
        .catch(() => undefined);

      const heartbeatPromise = (async () => {
        while (!lifecycleState.stopRequested && !runAbortController.signal.aborted) {
          try {
            await clock.sleep(heartbeatIntervalMs, runAbortController.signal);
          } catch {
            break;
          }
          if (lifecycleState.stopRequested || runAbortController.signal.aborted) {
            break;
          }
          tracker.recordHeartbeat();
          tracker.sampleMemory(memoryUsageFn());
          tracker.recordDayKey(activeRuntime.budgetLedger.getDayKey());
          const elapsedMs = Math.max(
            0,
            readClockMonotonicMs(clock) - lifecycleState.startedMonotonicMs,
          );
          const shadowSummary = readShadowSummarySafely(
            activeRuntime,
            config.shadowComparison.enabled,
          );
          info(
            tracker.formatHeartbeatLine({
              elapsedMs,
              targetDurationMs: durationMs,
              activeGroupsCount: activeRuntime.getAllowedGroups().length,
              shadowSummary,
            }),
          );
          enqueueHeartbeatPersist(elapsedMs, shadowSummary);
        }
      })();

      options.onGatewayReady?.(activeRuntime);

      await Promise.all([durationPromise, heartbeatPromise]);
    }

    lifecycleState.stoppingOrStopped = true;
    await persistTail;

    if (unsubscribeEvents !== null) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }

    const actualDurationMs = lifecycleState.gatewayReady
      ? Math.max(0, readClockMonotonicMs(clock) - lifecycleState.startedMonotonicMs)
      : 0;
    const endedAtIso = new Date(clock.now()).toISOString();
    const activeGroupsSnapshot = activeRuntime.getAllowedGroups();
    const finalBudgetDays = await collectBudgetDaysSnapshot(activeRuntime, tracker);
    const finalDailySendCount = await readDailySendCountSafely(activeRuntime);

    let stopFailed = false;
    try {
      await activeRuntime.stop();
    } catch (stopError: unknown) {
      stopFailed = true;
      const safeCategory = classifyErrorCategory(stopError);
      tracker.recordFatalError(safeCategory);
      if (lifecycleState.errorCategory === null) {
        lifecycleState.errorCategory = safeCategory;
      }
      lifecycleState.exitReason = 'stop_error';
      errorOut(`[qqbot-marathon] 停止运行时出现异常：${formatSafeErrorGuidance(safeCategory)}`);
    }

    tracker.sampleMemory(memoryUsageFn());
    const finalShadowSummary = readShadowSummarySafely(
      activeRuntime,
      config.shadowComparison.enabled,
    );
    const shadowStopUnconfirmed =
      config.shadowComparison.enabled &&
      finalShadowSummary.reportAvailable &&
      finalShadowSummary.status === 'active';

    let finalExitCode: 0 | 1 =
      stopFailed ||
      lifecycleState.errorCategory !== null ||
      lifecycleState.exitReason === 'adapter_fatal_error' ||
      lifecycleState.exitReason === 'startup_timeout' ||
      lifecycleState.exitReason === 'startup_failed' ||
      lifecycleState.exitReason === 'stop_error' ||
      lifecycleState.exitReason === 'runtime_error'
        ? 1
        : 0;

    let finalStatus: MarathonSummaryReport['status'] =
      finalExitCode === 1
        ? 'failed'
        : lifecycleState.exitReason === 'duration_completed'
          ? 'completed'
          : 'stopped';

    let finalSummary = tracker.buildSummary({
      config,
      status: finalStatus,
      gatewayReady: lifecycleState.gatewayReady,
      startedAtIso: lifecycleState.startedAtIso,
      endedAtIso,
      targetDurationMs: durationMs,
      actualDurationMs,
      heartbeatIntervalMs,
      exitReason: lifecycleState.exitReason,
      exitCode: finalExitCode,
      errorCategory: lifecycleState.errorCategory,
      activeGroups: activeGroupsSnapshot,
      budgetDays: finalBudgetDays,
      dailySendLedgerCount: finalDailySendCount,
      shadowComparison: finalShadowSummary,
      shadowStopUnconfirmed,
    });

    let persistedSummaryPath: string | null = paths.summaryPath;
    try {
      await writeSummaryAtomic(paths, finalSummary);
    } catch {
      tracker.recordSummaryWriteFailure();
      persistedSummaryPath = null;
      if (finalExitCode === 0) {
        finalExitCode = 1;
        lifecycleState.exitReason = 'summary_write_failed';
        finalStatus = 'failed';
      }
      if (lifecycleState.errorCategory === null) {
        lifecycleState.errorCategory = 'summary_write_failed';
      }
      finalSummary = tracker.buildSummary({
        config,
        status: finalStatus,
        gatewayReady: lifecycleState.gatewayReady,
        startedAtIso: lifecycleState.startedAtIso,
        endedAtIso,
        targetDurationMs: durationMs,
        actualDurationMs,
        heartbeatIntervalMs,
        exitReason: lifecycleState.exitReason,
        exitCode: finalExitCode,
        errorCategory: lifecycleState.errorCategory,
        activeGroups: activeGroupsSnapshot,
        budgetDays: finalBudgetDays,
        dailySendLedgerCount: finalDailySendCount,
        shadowComparison: finalShadowSummary,
        shadowStopUnconfirmed,
      });
      errorOut(
        gentleRunLocation !== null
          ? `[qqbot-marathon] 错误：最终脱敏汇总 JSON 写入失败，请检查 ${gentleRunLocation.runDir} 权限或磁盘空间。`
          : '[qqbot-marathon] 错误：最终脱敏汇总 JSON 写入失败，请检查 data/qqbot-marathon/data 权限或磁盘空间。',
      );
    }

    if (paths.eventsPath !== undefined) {
      await appendRunEventSafely(paths.eventsPath, 'terminal', finalSummary, errorOut);
    }

    const endModeLabel = config.qqbot.allowSend
      ? `全群真实发言(sendMode=${config.qqbot.sendMode})`
      : '只读';
    const endSendSummary = config.qqbot.allowSend
      ? `实际发送=${finalSummary.send.actualSentCount} | 账本发送=${finalSummary.send.dailySendLedgerCount ?? '未知'} | 拒绝=${finalSummary.send.rejectedCount} | 跳过=${finalSummary.send.skippedCount} | 未知=${finalSummary.send.unknownCount}`
      : `只读拦截=${finalSummary.send.blockedReadOnlyCount} | 实际发送=${finalSummary.send.actualSentCount}`;

    info(
      [
        `[qqbot-marathon] 长测已结束 | 模式=${endModeLabel} | 退出原因=${resolveExitReasonLabel(lifecycleState.exitReason)} | 退出码=${finalExitCode}`,
        `[qqbot-marathon] 统计摘要 | 实际时长=${formatDurationClock(actualDurationMs)} | 活跃群=${finalSummary.groups.activeGroupsCount} | 观察群=${finalSummary.groups.observedGroupsCount} | 入站=${finalSummary.groups.totalInboundMessages} | 门控=${finalSummary.groups.totalGateDecisions} | 门控前退出=${formatPreGateExitsCompact(finalSummary.groups.preGateExits)} | ${endSendSummary} | LLM调用=${finalSummary.modelAndBudget.llmCalledTurns} | 结算Token=${finalSummary.modelAndBudget.responderSettledTokens} | 重连=${finalSummary.reconnectsAndErrors.gatewayReconnectCount} | 运行错误=${finalSummary.reconnectsAndErrors.runtimeErrorCount} | M8[${formatM8SummaryCompact(finalSummary.m8)}]`,
        `[qqbot-marathon] 影子对照汇总 | ${formatShadowSummaryCompact(finalSummary.shadowComparison)}`,
        ...(finalSummary.missingSampleNotes.length > 0
          ? [`[qqbot-marathon] 缺样本项：${finalSummary.missingSampleNotes.join('；')}`]
          : []),
        ...(persistedSummaryPath !== null
          ? [
              gentleRunLocation !== null
                ? `[qqbot-marathon] 独立脱敏汇总已保存至 ${gentleRunLocation.summary}；事件日志 ${gentleRunLocation.events}（独立运行目录，未写入旧报告）`
                : '[qqbot-marathon] 独立脱敏汇总已保存至 data/qqbot-marathon/data/marathon-summary.json（若此前存在同路径报告已覆盖）',
            ]
          : []),
      ].join('\n'),
    );

    return {
      exitCode: finalExitCode,
      exitReason: lifecycleState.exitReason,
      summaryPath: persistedSummaryPath,
      summary: finalSummary,
    };
  } finally {
    if (unsubscribeEvents !== null) {
      unsubscribeEvents();
    }
    if (registerSignals) {
      for (const [signalName, handler] of signalHandlers.entries()) {
        try {
          process.off(signalName, handler);
        } catch {
          void 0;
        }
      }
    }
    options.signal?.removeEventListener('abort', onExternalAbort);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    const result = await runQqbotMarathon({ argv: process.argv.slice(2) });
    process.exitCode = result.exitCode;
  } catch (error: unknown) {
    const safeCategory = classifyErrorCategory(error);
    console.error(`[qqbot-marathon] ${formatSafeErrorGuidance(safeCategory)}`);
    process.exitCode = 1;
  }
}
