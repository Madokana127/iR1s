import { setTimeout as delay } from 'node:timers/promises';
import type { SimClock } from '../adapters/sim/clock.js';
import {
  DEFAULT_TOOLS_CONFIG,
  MAX_TOOL_CALLS_PER_MINUTE,
  MAX_TOOL_RESULT_BYTES,
  MAX_TOOL_TIMEOUT_MS,
  redactGroupKeyForLog,
  scrubSecrets,
  type LlmProtocolMode,
  type ToolsConfig,
} from '../config/index.js';
import { computeBudgetDayKey } from '../core/budget.js';
import type { LlmToolDefinition } from '../llm/index.js';
import { ToolAuditLogger } from './audit.js';
import { sanitizeToolOutputText, summarizeToolArgs, wrapUntrustedToolOutput } from './sanitize.js';
import { validateToolArguments } from './schema.js';
import {
  RESERVED_TOOL_NAMES,
  TOOL_NAME_PATTERN,
  ToolTimeoutAbortError,
  type RegisterProviderOptions,
  type ToolAuditRecord,
  type ToolAuditSource,
  type ToolAuditStatus,
  type ToolExecuteRequest,
  type ToolExecutionResult,
  type ToolLimits,
  type ToolOutput,
  type ToolProvider,
  type ToolSpec,
} from './types.js';

export interface ToolRegistryClock {
  now(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

const SYSTEM_TOOL_CLOCK: ToolRegistryClock = {
  now: () => Date.now(),
  sleep: async (ms: number, signal?: AbortSignal) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (ms <= 0) {
      return;
    }
    await delay(ms, undefined, signal ? { signal } : undefined);
  },
};

function sleepWithClock(clock: ToolRegistryClock, ms: number, signal: AbortSignal): Promise<void> {
  if (typeof clock.sleep === 'function') {
    return clock.sleep(ms, signal);
  }
  return SYSTEM_TOOL_CLOCK.sleep!(ms, signal);
}

export interface ToolRegistryOptions {
  readonly config?: ToolsConfig;
  readonly clock?: SimClock | ToolRegistryClock;
  readonly dayResetOffsetMinutes?: number;
  readonly secrets?: readonly string[];
  readonly auditLogger?: ToolAuditLogger;
  readonly onAudit?: (record: ToolAuditRecord) => void;
}

interface RegisteredToolEntry {
  readonly spec: ToolSpec;
  readonly provider: ToolProvider;
  readonly enabled: boolean;
  readonly allowedGroups: 'all' | ReadonlySet<string>;
}

const UNKNOWN_SOURCE: ToolAuditSource = { kind: 'unknown', id: 'unknown' };

function validateLimitField(toolName: string, fieldName: string, value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 1
  ) {
    throw new Error(
      `Invalid limits.${fieldName} for tool "${toolName}": expected a positive integer >= 1, got ${String(value)}`,
    );
  }
  return value;
}

function validateAndClampToolLimits(
  raw: ToolLimits | undefined,
  toolName: string,
  hostConfig: ToolsConfig,
): ToolLimits {
  if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid limits for tool "${toolName}": limits object is required`);
  }

  const safeTimeout = validateLimitField(toolName, 'timeoutMs', raw.timeoutMs);
  const safeMaxBytes = validateLimitField(toolName, 'maxResultBytes', raw.maxResultBytes);
  const safePerMinute = validateLimitField(toolName, 'maxCallsPerMinute', raw.maxCallsPerMinute);

  return {
    timeoutMs: Math.min(safeTimeout, hostConfig.timeoutMs, MAX_TOOL_TIMEOUT_MS),
    maxResultBytes: Math.min(safeMaxBytes, hostConfig.maxResultBytes, MAX_TOOL_RESULT_BYTES),
    maxCallsPerMinute: Math.min(
      safePerMinute,
      hostConfig.maxCallsPerMinute,
      MAX_TOOL_CALLS_PER_MINUTE,
    ),
  };
}

function isToolOutput(value: unknown): value is ToolOutput {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  try {
    // Property access itself can throw (Proxy get traps, throwing getters): treat any such
    // output as invalid instead of letting the exception reject the tool call.
    const rec = value as { ok?: unknown; text?: unknown; error?: unknown };
    if (rec.ok === true) {
      return typeof rec.text === 'string';
    }
    if (rec.ok === false) {
      return typeof rec.error === 'string';
    }
    return false;
  } catch {
    return false;
  }
}

function pruneMinuteWindow(timestamps: number[], nowMs: number): void {
  const cutoff = nowMs - 60_000;
  let removeCount = 0;
  while (removeCount < timestamps.length && (timestamps[removeCount] ?? 0) <= cutoff) {
    removeCount += 1;
  }
  if (removeCount > 0) {
    timestamps.splice(0, removeCount);
  }
}

export class ToolRegistry {
  private readonly config: ToolsConfig;
  private readonly clock: ToolRegistryClock;
  private readonly dayResetOffsetMinutes: number;
  private readonly secrets: readonly string[];
  private readonly auditLogger: ToolAuditLogger | undefined;
  private readonly onAudit: ((record: ToolAuditRecord) => void) | undefined;

  private readonly providers: ToolProvider[] = [];
  private readonly toolsByName = new Map<string, RegisteredToolEntry>();
  private readonly callTimestampsByTool = new Map<string, number[]>();
  private dailyCountDayKey: string | null = null;
  private dailyCallCount = 0;

  constructor(options: ToolRegistryOptions = {}) {
    this.config = options.config ?? { ...DEFAULT_TOOLS_CONFIG };
    this.clock = options.clock ?? SYSTEM_TOOL_CLOCK;
    this.dayResetOffsetMinutes = options.dayResetOffsetMinutes ?? 480;
    this.secrets = options.secrets ?? [];
    this.auditLogger = options.auditLogger;
    this.onAudit = options.onAudit;
  }

  getConfig(): ToolsConfig {
    return this.config;
  }

  registerProvider(provider: ToolProvider, options: RegisterProviderOptions = {}): void {
    const enabled = options.enabled ?? true;
    const allowedGroups: 'all' | ReadonlySet<string> =
      options.groups === undefined || options.groups === 'all' ? 'all' : new Set(options.groups);

    const specs = provider.listTools();
    const staged: Array<{ name: string; entry: RegisteredToolEntry }> = [];

    for (const rawSpec of specs) {
      if (!TOOL_NAME_PATTERN.test(rawSpec.name)) {
        throw new Error(
          `Invalid tool name "${rawSpec.name}": must match ${TOOL_NAME_PATTERN.source}`,
        );
      }
      if (RESERVED_TOOL_NAMES.has(rawSpec.name)) {
        throw new Error(`Tool name "${rawSpec.name}" is reserved by the responder`);
      }
      if (this.toolsByName.has(rawSpec.name) || staged.some((item) => item.name === rawSpec.name)) {
        throw new Error(`Duplicate tool name registered: "${rawSpec.name}"`);
      }

      const clampedLimits = validateAndClampToolLimits(rawSpec.limits, rawSpec.name, this.config);
      const normalizedSpec: ToolSpec = {
        ...rawSpec,
        limits: clampedLimits,
      };
      staged.push({
        name: rawSpec.name,
        entry: {
          spec: normalizedSpec,
          provider,
          enabled,
          allowedGroups,
        },
      });
    }

    this.providers.push(provider);
    for (const item of staged) {
      this.toolsByName.set(item.name, item.entry);
    }
  }

  private isProviderAvailable(provider: ToolProvider): boolean {
    if (provider.isAvailable === undefined) {
      return true;
    }
    try {
      return provider.isAvailable() !== false;
    } catch {
      return false;
    }
  }

  private isEntryGroupAllowed(
    entry: RegisteredToolEntry,
    filter?: { readonly groupKey?: string },
  ): boolean {
    if (!entry.enabled) {
      return false;
    }
    if (entry.allowedGroups === 'all') {
      return true;
    }
    return filter?.groupKey !== undefined && entry.allowedGroups.has(filter.groupKey);
  }

  private isEntryAllowed(
    entry: RegisteredToolEntry,
    filter?: { readonly groupKey?: string },
  ): boolean {
    return this.isEntryGroupAllowed(entry, filter) && this.isProviderAvailable(entry.provider);
  }

  listTools(
    filter: {
      readonly groupKey?: string;
      readonly protocolMode?: LlmProtocolMode;
      readonly includeDisabled?: boolean;
    } = {},
  ): readonly ToolSpec[] {
    if (filter.protocolMode === 'json') {
      return [];
    }
    if (!this.config.enabled && filter.includeDisabled !== true) {
      return [];
    }
    const out: ToolSpec[] = [];
    for (const entry of this.toolsByName.values()) {
      if (this.isEntryAllowed(entry, filter)) {
        out.push(entry.spec);
      }
    }
    return out;
  }

  toLlmToolDefinitions(
    filter: {
      readonly groupKey?: string;
      readonly protocolMode?: LlmProtocolMode;
    } = {},
  ): LlmToolDefinition[] {
    return this.listTools(filter).map((spec) => ({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
    }));
  }

  async executeToolCall(req: ToolExecuteRequest): Promise<ToolExecutionResult> {
    const startMs = this.clock.now();
    const mergedSecrets =
      req.secrets !== undefined && req.secrets.length > 0
        ? [...this.secrets, ...req.secrets]
        : this.secrets;
    const safeGroupKey = redactGroupKeyForLog(req.groupKey, false);
    const argsSummary = summarizeToolArgs(req.args, mergedSecrets);
    const safeToolName = TOOL_NAME_PATTERN.test(req.name)
      ? req.name
      : scrubSecrets(req.name, mergedSecrets).slice(0, 64);

    const recordAndReturn = (params: {
      readonly ok: boolean;
      readonly isError: boolean;
      readonly cancelled: boolean;
      readonly status: ToolAuditStatus;
      readonly source: ToolAuditSource;
      readonly content: string;
      readonly rawText?: string;
      readonly resultBytes: number;
      readonly durationMs: number;
    }): ToolExecutionResult => {
      const auditRecord: ToolAuditRecord = {
        timestamp: startMs,
        groupKey: safeGroupKey,
        turnId: req.turnId,
        toolName: safeToolName,
        source: params.source,
        argsSummary,
        durationMs: Math.max(0, Math.round(params.durationMs)),
        resultBytes: Math.max(0, Math.round(params.resultBytes)),
        status: params.status,
        round: req.round,
      };
      if (this.auditLogger !== undefined) {
        this.auditLogger.record(auditRecord, mergedSecrets);
      }
      try {
        this.onAudit?.(auditRecord);
      } catch {
        // Isolate observer callback errors
      }
      return {
        ok: params.ok,
        isError: params.isError,
        cancelled: params.cancelled,
        status: params.status,
        content: params.content,
        ...(params.rawText !== undefined ? { rawText: params.rawText } : {}),
        durationMs: auditRecord.durationMs,
        resultBytes: auditRecord.resultBytes,
        auditRecord,
      };
    };

    const rejectHostFailure = (params: {
      readonly status: 'error' | 'limit' | 'denied';
      readonly source: ToolAuditSource;
      readonly reason: string;
    }): ToolExecutionResult => {
      const sanitized = sanitizeToolOutputText(
        params.reason,
        this.config.maxResultBytes,
        mergedSecrets,
      );
      const wrapped = wrapUntrustedToolOutput(sanitized, {
        isError: true,
        secrets: mergedSecrets,
      });
      const resultBytes = Buffer.byteLength(sanitized, 'utf8');
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: false,
        status: params.status,
        source: params.source,
        content: wrapped,
        rawText: sanitized,
        resultBytes,
        durationMs: this.clock.now() - startMs,
      });
    };

    if (req.signal?.aborted) {
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: true,
        status: 'error',
        source: this.toolsByName.get(req.name)?.spec.source ?? UNKNOWN_SOURCE,
        content: '',
        resultBytes: 0,
        durationMs: 0,
      });
    }

    if (!this.config.enabled) {
      return rejectHostFailure({
        status: 'denied',
        source: UNKNOWN_SOURCE,
        reason: 'Tools are disabled by host configuration',
      });
    }

    const effectiveMaxPerRound = req.maxCallsPerRound ?? this.config.maxCallsPerRound;
    if (req.callIndexInRound !== undefined && req.callIndexInRound >= effectiveMaxPerRound) {
      return rejectHostFailure({
        status: 'limit',
        source: this.toolsByName.get(req.name)?.spec.source ?? UNKNOWN_SOURCE,
        reason: `Per-round tool call limit exceeded (maxCallsPerRound=${effectiveMaxPerRound})`,
      });
    }

    const entry = this.toolsByName.get(req.name);
    if (entry === undefined) {
      return rejectHostFailure({
        status: 'denied',
        source: UNKNOWN_SOURCE,
        reason: `Unknown tool "${safeToolName}"`,
      });
    }

    if (
      !this.isEntryGroupAllowed(entry, {
        groupKey: req.groupKey,
      })
    ) {
      return rejectHostFailure({
        status: 'denied',
        source: entry.spec.source,
        reason: `Tool "${entry.spec.name}" is not enabled for this group`,
      });
    }

    if (!this.isProviderAvailable(entry.provider)) {
      return rejectHostFailure({
        status: 'denied',
        source: entry.spec.source,
        reason: `Tool "${entry.spec.name}" is currently unavailable`,
      });
    }

    const schemaCheck = validateToolArguments(entry.spec.parameters, req.args);
    if (!schemaCheck.ok) {
      return rejectHostFailure({
        status: 'error',
        source: entry.spec.source,
        reason: `Invalid arguments for tool "${entry.spec.name}": ${schemaCheck.error}`,
      });
    }

    // Check daily global call cap
    const dayKey = computeBudgetDayKey(startMs, this.dayResetOffsetMinutes);
    if (this.dailyCountDayKey !== dayKey) {
      this.dailyCountDayKey = dayKey;
      this.dailyCallCount = 0;
    }
    if (this.dailyCallCount >= this.config.dailyMaxCalls) {
      return rejectHostFailure({
        status: 'limit',
        source: entry.spec.source,
        reason: `Global daily tool call limit reached (${this.config.dailyMaxCalls}/day)`,
      });
    }

    // Check per-tool per-minute rate limit
    let toolTimestamps = this.callTimestampsByTool.get(entry.spec.name);
    if (toolTimestamps === undefined) {
      toolTimestamps = [];
      this.callTimestampsByTool.set(entry.spec.name, toolTimestamps);
    }
    pruneMinuteWindow(toolTimestamps, startMs);
    if (toolTimestamps.length >= entry.spec.limits.maxCallsPerMinute) {
      return rejectHostFailure({
        status: 'limit',
        source: entry.spec.source,
        reason: `Tool "${entry.spec.name}" per-minute rate limit reached (${entry.spec.limits.maxCallsPerMinute}/min)`,
      });
    }

    // Reserve rate/daily budget once validated and ready to execute
    this.dailyCallCount += 1;
    toolTimestamps.push(startMs);

    const timeoutController = new AbortController();
    const sleepCancelController = new AbortController();
    const combinedSignal =
      req.signal !== undefined
        ? AbortSignal.any([req.signal, timeoutController.signal])
        : timeoutController.signal;

    let providerPromise: Promise<ToolOutput>;
    try {
      providerPromise = Promise.resolve(
        entry.provider.call(entry.spec.name, req.args as Record<string, unknown>, {
          groupKey: req.groupKey,
          turnId: req.turnId,
          signal: combinedSignal,
          ...(req.isDirectMention !== undefined ? { isDirectMention: req.isDirectMention } : {}),
        }),
      );
    } catch (syncError: unknown) {
      providerPromise = Promise.reject(
        syncError instanceof Error ? syncError : new Error(String(syncError)),
      );
    }
    // Prevent unhandledRejection if timeout or abort wins the race and provider settles later
    providerPromise.catch(() => undefined);

    const timeoutSignal =
      req.signal !== undefined
        ? AbortSignal.any([req.signal, sleepCancelController.signal])
        : sleepCancelController.signal;

    type RaceOutcome =
      | { readonly kind: 'done'; readonly output: ToolOutput }
      | { readonly kind: 'threw'; readonly error: unknown }
      | { readonly kind: 'timeout' }
      | { readonly kind: 'aborted' };

    let turnAbortCleanup: (() => void) | undefined;
    const turnAbortPromise = new Promise<RaceOutcome>((resolve) => {
      if (req.signal === undefined) {
        return;
      }
      if (req.signal.aborted) {
        resolve({ kind: 'aborted' });
        return;
      }
      const onAbort = (): void => {
        resolve({ kind: 'aborted' });
      };
      req.signal.addEventListener('abort', onAbort, { once: true });
      turnAbortCleanup = () => {
        req.signal?.removeEventListener('abort', onAbort);
      };
    });

    const timeoutPromise = sleepWithClock(
      this.clock,
      entry.spec.limits.timeoutMs,
      timeoutSignal,
    ).then(
      (): RaceOutcome => ({ kind: 'timeout' }),
      (): RaceOutcome => (req.signal?.aborted ? { kind: 'aborted' } : { kind: 'timeout' }),
    );

    const executionPromise = providerPromise.then(
      (output): RaceOutcome => ({ kind: 'done', output }),
      (error: unknown): RaceOutcome => ({ kind: 'threw', error }),
    );

    const raceList: Array<Promise<RaceOutcome>> = [executionPromise, timeoutPromise];
    if (req.signal !== undefined) {
      raceList.push(turnAbortPromise);
    }

    let raceOutcome: RaceOutcome;
    try {
      raceOutcome = await Promise.race(raceList);
    } finally {
      sleepCancelController.abort();
      turnAbortCleanup?.();
    }

    const durationMs = this.clock.now() - startMs;

    if (raceOutcome.kind === 'aborted' || req.signal?.aborted) {
      timeoutController.abort();
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: true,
        status: 'error',
        source: entry.spec.source,
        content: '',
        resultBytes: 0,
        durationMs,
      });
    }

    if (raceOutcome.kind === 'timeout') {
      timeoutController.abort(
        new ToolTimeoutAbortError(entry.spec.name, entry.spec.limits.timeoutMs),
      );
      const timeoutMsg = sanitizeToolOutputText(
        `Tool "${entry.spec.name}" timed out after ${entry.spec.limits.timeoutMs}ms`,
        entry.spec.limits.maxResultBytes,
        mergedSecrets,
      );
      const wrapped = wrapUntrustedToolOutput(timeoutMsg, {
        isError: true,
        secrets: mergedSecrets,
      });
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: false,
        status: 'timeout',
        source: entry.spec.source,
        content: wrapped,
        rawText: timeoutMsg,
        resultBytes: Buffer.byteLength(timeoutMsg, 'utf8'),
        durationMs,
      });
    }

    if (raceOutcome.kind === 'threw') {
      const rawErr =
        raceOutcome.error instanceof Error ? raceOutcome.error.message : String(raceOutcome.error);
      const cleanErr = sanitizeToolOutputText(
        `Tool "${entry.spec.name}" failed: ${rawErr}`,
        entry.spec.limits.maxResultBytes,
        mergedSecrets,
      );
      const wrapped = wrapUntrustedToolOutput(cleanErr, {
        isError: true,
        secrets: mergedSecrets,
      });
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: false,
        status: 'error',
        source: entry.spec.source,
        content: wrapped,
        rawText: cleanErr,
        resultBytes: Buffer.byteLength(cleanErr, 'utf8'),
        durationMs,
      });
    }

    const output: unknown = raceOutcome.output;
    if (!isToolOutput(output)) {
      const cleanErr = sanitizeToolOutputText(
        `Tool "${entry.spec.name}" returned an invalid result`,
        entry.spec.limits.maxResultBytes,
        mergedSecrets,
      );
      const wrapped = wrapUntrustedToolOutput(cleanErr, {
        isError: true,
        secrets: mergedSecrets,
      });
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: false,
        status: 'error',
        source: entry.spec.source,
        content: wrapped,
        rawText: cleanErr,
        resultBytes: Buffer.byteLength(cleanErr, 'utf8'),
        durationMs,
      });
    }

    if (!output.ok) {
      const cleanErr = sanitizeToolOutputText(
        output.error,
        entry.spec.limits.maxResultBytes,
        mergedSecrets,
      );
      const wrapped = wrapUntrustedToolOutput(cleanErr, {
        isError: true,
        secrets: mergedSecrets,
      });
      return recordAndReturn({
        ok: false,
        isError: true,
        cancelled: false,
        status: 'error',
        source: entry.spec.source,
        content: wrapped,
        rawText: cleanErr,
        resultBytes: Buffer.byteLength(cleanErr, 'utf8'),
        durationMs,
      });
    }

    const cleanText = sanitizeToolOutputText(
      output.text,
      entry.spec.limits.maxResultBytes,
      mergedSecrets,
    );
    const wrapped = wrapUntrustedToolOutput(cleanText, {
      isError: false,
      secrets: mergedSecrets,
    });
    return recordAndReturn({
      ok: true,
      isError: false,
      cancelled: false,
      status: 'ok',
      source: entry.spec.source,
      content: wrapped,
      rawText: cleanText,
      resultBytes: Buffer.byteLength(cleanText, 'utf8'),
      durationMs,
    });
  }

  async flushAudit(): Promise<void> {
    await this.auditLogger?.flush();
  }

  async close(): Promise<void> {
    await Promise.allSettled([
      ...this.providers.map((p) => p.close()),
      ...(this.auditLogger !== undefined ? [this.auditLogger.close()] : []),
    ]);
  }
}
