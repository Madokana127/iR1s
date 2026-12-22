import { SystemClock, type SimClock } from '../adapters/sim/clock.js';
import {
  buildGroupKey,
  estimateChatRequestTokens,
  sanitizeLlmUsage,
  type BudgetLedger,
  type BudgetReservation,
} from '../core/budget.js';
import type { Platform } from '../core/events.js';
import { scrubSecrets } from '../config/redact.js';
import type { MemoryConfig } from '../config/schema.js';
import {
  LlmError,
  type LlmChatRequest,
  type LlmChatResponse,
  type LlmClient,
} from '../llm/index.js';
import type { Store } from '../store/index.js';
import type { ClearGroupMemoryResult, ForgetMemberMemoryResult } from '../store/types.js';
import {
  MEMORY_INJECTION_MAX_PARTICIPANTS,
  renderMemoryBlock,
  type MemoryInjectionNote,
} from './inject.js';
import { buildMemoryJobInput, type MemoryJobInput } from './job-input.js';
import { parseMemoryJobOutput } from './job-output.js';
import type { SemanticRetrievalService } from './semantic-retrieval.js';

/** Budget ledger scope key for background memory jobs (never occupies a group quota). */
export const MEMORY_BUDGET_GROUP_KEY = '__memory__';

/** Design: one memory job may spend at most 60 seconds on the model. */
export const MEMORY_JOB_TIMEOUT_MS = 60_000;

/** Design: deterministic-ish merging of summaries. */
export const MEMORY_JOB_TEMPERATURE = 0.2;

/** Design: max messages loaded per job. */
export const MEMORY_MAX_MESSAGES_PER_JOB = 500;

/** Design: default output ceiling; callers pass min(slot limit, 1024). */
export const MEMORY_DEFAULT_MAX_OUTPUT_TOKENS = 1024;

/** Design: after a denied reservation the whole service backs off for 15 minutes. */
export const MEMORY_BUDGET_BACKOFF_MS = 15 * 60_000;

/** Design: 5 minutes doubling per consecutive failure, capped at 6 hours. */
export const MEMORY_BASE_BACKOFF_MS = 5 * 60_000;
export const MEMORY_MAX_BACKOFF_MS = 6 * 60 * 60_000;

/** Design: give up on a batch after this many failures if the last one was a parse/content block. */
export const MEMORY_MAX_BATCH_FAILURES = 3;

/** Background loop cadence when the runtime does not override it. */
export const MEMORY_DEFAULT_SCAN_INTERVAL_MS = 60_000;

/** Expired member notes are pruned at start and then once per day. */
export const MEMORY_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

const HOUR_MS = 60 * 60 * 1000;

/** Category-only description: upstream error text is never echoed into logs. */
function describeErrorCategory(error: unknown): string {
  return error instanceof LlmError ? error.category : 'unknown';
}

export interface MemoryGroupRef {
  readonly platform: Platform;
  readonly groupId: string;
}

export type MemoryServiceEvent =
  | 'store_unsupported'
  | 'skipped_clearing'
  | 'skipped_backoff'
  | 'skipped_interval'
  | 'skipped_threshold'
  | 'skipped_hourly_cap'
  | 'skipped_budget'
  | 'batch_empty'
  | 'batch_skipped'
  | 'job_completed'
  | 'job_failed'
  | 'model_error'
  | 'parse_failed'
  | 'content_filter'
  | 'settle_failed'
  | 'usage_write_failed'
  | 'job_aborted'
  | 'notes_pruned'
  | 'prune_failed'
  | 'loop_error'
  | 'inject_failed';

export interface MemoryLogEntry {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly event: MemoryServiceEvent;
  /** Single-line text with counts only: never group IDs, user IDs, chat text or model output. */
  readonly message: string;
  readonly platform?: Platform;
  readonly groupId?: string;
}

export type MemoryRunOutcome =
  | 'disabled'
  | 'busy'
  | 'store_unsupported'
  | 'nothing_due'
  | 'hourly_cap'
  | 'budget_exhausted'
  | 'summary_written'
  | 'batch_empty'
  | 'batch_skipped'
  | 'aborted'
  | 'failed';

export interface MemoryRunResult {
  readonly ran: boolean;
  readonly outcome: MemoryRunOutcome;
}

/** Read-only snapshot backing the `/memory` chat commands. */
export interface MemoryCommandStatus {
  readonly summaryUpdatedAt: number | null;
  readonly noteCount: number;
  readonly note: string | null;
  readonly optedOut: boolean;
  readonly hourlyUsedTokens: number;
  readonly hourlyMaxTokens: number;
}

export interface MemoryServiceOptions {
  readonly config: MemoryConfig;
  /** Optionally implemented `Store` methods are required; missing ones disable the service. */
  readonly store: Store;
  readonly llmClient: LlmClient;
  readonly budgetLedger: BudgetLedger;
  readonly clock?: SimClock;
  readonly groups: readonly MemoryGroupRef[];
  readonly getGroups?: () => readonly MemoryGroupRef[];
  /** Caller passes `min(slot maxOutputTokens, 1024)`. */
  readonly maxOutputTokens?: number;
  /** Optional dynamic reader for hot-reloaded memory slot limits. */
  readonly getMaxOutputTokens?: () => number;
  /** Background loop cadence (default 60 seconds). */
  readonly scanIntervalMs?: number;
  readonly secrets?: readonly string[];
  /** Bot accounts configured via `behavior.knownBotIds`; kept out of aliases and notes. */
  readonly knownBotIds?: ReadonlySet<string> | readonly string[];
  /** Optional M9-2 semantic retrieval layer; absent/disabled keeps the baseline path. */
  readonly semanticRetrieval?: SemanticRetrievalService;
  readonly onLog?: (entry: MemoryLogEntry) => void;
}

type FailureKind = 'timeout' | 'model_error' | 'content_filter' | 'parse_failed' | 'settle_failed';

interface BatchState {
  readonly coveredUntilId: number;
  failures: number;
}

const STORE_METHODS = [
  'getGroupSummary',
  'upsertGroupSummary',
  'listMessagesAfter',
  'countMessagesAfter',
  'listMemoryOptOuts',
  'getMemoryUsage',
  'addMemoryUsage',
] as const;

const PROFILE_STORE_METHODS = ['listMemberNotes', 'upsertMemberNote'] as const;

function memoryGroupKey(group: MemoryGroupRef): string {
  return buildGroupKey(group.groupId, group.platform);
}

/**
 * Background memory jobs: one rolling summary plus optional member notes per group.
 *
 * Every model call reserves global-only budget first and settles it afterwards, so no path
 * leaves a dangling reservation. Failures never surface to the conversation: they only set a
 * per-group backoff. Nothing here logs chat text, user IDs or model output.
 */
export class MemoryService {
  private readonly config: MemoryConfig;
  private readonly store: Store;
  private readonly llmClient: LlmClient;
  private readonly budgetLedger: BudgetLedger;
  private readonly clock: SimClock;
  private readonly groups: readonly MemoryGroupRef[];
  private readonly getGroups: (() => readonly MemoryGroupRef[]) | undefined;
  private readonly maxOutputTokens: number;
  private readonly getMaxOutputTokens: (() => number) | undefined;
  private readonly secrets: readonly string[];
  private readonly knownBotIds: ReadonlySet<string>;
  private readonly semanticRetrieval: SemanticRetrievalService | undefined;
  private readonly onLog: ((entry: MemoryLogEntry) => void) | undefined;

  private readonly lastRunAtByGroup = new Map<string, number>();
  private readonly backoffUntilByGroup = new Map<string, number>();
  private readonly consecutiveFailuresByGroup = new Map<string, number>();
  private readonly batchStateByGroup = new Map<string, BatchState>();
  private readonly clearEpochByGroup = new Map<string, number>();
  private readonly clearingCountByGroup = new Map<string, number>();
  private lastServedGroupKey: string | null = null;
  private hourlyCapLoggedHour: number | null = null;
  private budgetBackoffUntil: number | null = null;
  private storeUnsupportedLogged = false;
  private injectFailureLogged = false;
  private inFlight = false;
  private readonly scanIntervalMs: number;

  private loopController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private stopped = false;
  private lastPruneAt: number | null = null;

  private jobAbort: AbortController | null = null;
  private jobGroupKey: string | null = null;
  private jobDone: Promise<void> | null = null;
  private jobDoneResolve: (() => void) | null = null;

  constructor(options: MemoryServiceOptions) {
    this.config = options.config;
    this.store = options.store;
    this.llmClient = options.llmClient;
    this.budgetLedger = options.budgetLedger;
    this.clock = options.clock ?? new SystemClock();
    this.groups = options.groups;
    this.getGroups = options.getGroups;
    this.maxOutputTokens = Math.max(1, options.maxOutputTokens ?? MEMORY_DEFAULT_MAX_OUTPUT_TOKENS);
    this.getMaxOutputTokens = options.getMaxOutputTokens;
    this.scanIntervalMs = Math.max(1, options.scanIntervalMs ?? MEMORY_DEFAULT_SCAN_INTERVAL_MS);
    this.secrets = options.secrets ?? [];
    this.knownBotIds =
      options.knownBotIds === undefined
        ? new Set<string>()
        : options.knownBotIds instanceof Set
          ? options.knownBotIds
          : new Set(options.knownBotIds);
    this.semanticRetrieval = options.semanticRetrieval;
    this.onLog = options.onLog;
  }

  async runDueOnce(): Promise<MemoryRunResult> {
    if (!this.config.enabled) {
      return { ran: false, outcome: 'disabled' };
    }
    if (this.inFlight) {
      return { ran: false, outcome: 'busy' };
    }
    this.inFlight = true;
    try {
      return await this.runOnce();
    } catch (error: unknown) {
      this.emitLog(
        'error',
        'job_failed',
        `记忆任务出现未预期错误 (${describeErrorCategory(error)})`,
      );
      return { ran: false, outcome: 'failed' };
    } finally {
      this.inFlight = false;
    }
  }

  /** Starts the background loop. Repeated calls (or calls after stop) have no effect. */
  start(): void {
    if (this.stopped || this.loopController !== null) {
      return;
    }
    const controller = new AbortController();
    this.loopController = controller;
    this.loopPromise = this.runLoop(controller).finally(() => {
      this.loopController = null;
      this.loopPromise = null;
    });
  }

  /**
   * Stops the loop, aborts any in-flight job (its chat call and timeout share the job signal) and
   * waits until the in-flight job has settled its budget. Idempotent.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.jobAbort?.abort(new Error('memory_service_stopped'));
    this.loopController?.abort(new Error('memory_service_stopped'));

    const loopPromise = this.loopPromise;
    if (loopPromise !== null) {
      await loopPromise;
    }

    // The loop may have started a job between the two aborts above.
    this.jobAbort?.abort(new Error('memory_service_stopped'));
    const jobDone = this.jobDone;
    if (jobDone !== null) {
      await jobDone;
    }
  }

  private async runLoop(controller: AbortController): Promise<void> {
    await this.pruneExpiredNotes();
    while (!controller.signal.aborted && !this.stopped) {
      try {
        await this.runDueOnce();
      } catch (error: unknown) {
        this.emitLog(
          'error',
          'loop_error',
          `记忆循环单次扫描异常 (${describeErrorCategory(error)})`,
        );
      }
      if (controller.signal.aborted || this.stopped) {
        break;
      }
      try {
        await this.clock.sleep(this.scanIntervalMs, controller.signal);
      } catch {
        break;
      }
      if (controller.signal.aborted || this.stopped) {
        break;
      }
      if (
        this.lastPruneAt !== null &&
        this.clock.now() - this.lastPruneAt >= MEMORY_PRUNE_INTERVAL_MS
      ) {
        await this.pruneExpiredNotes();
      }
    }
  }

  private async pruneExpiredNotes(): Promise<void> {
    if (this.store.pruneExpiredMemberNotes === undefined) {
      this.lastPruneAt = this.clock.now();
      return;
    }
    const cutoff = this.clock.now() - this.config.profiles.expireDays * DAY_MS;
    try {
      const removed = await this.store.pruneExpiredMemberNotes(cutoff);
      this.lastPruneAt = this.clock.now();
      if (removed > 0) {
        this.emitLog('info', 'notes_pruned', `过期备注清理：删除 ${removed} 条`);
      }
    } catch {
      this.emitLog('warn', 'prune_failed', '过期备注清理失败');
    }
  }

  /**
   * Clears one group's summary and notes. An in-flight job for that group is aborted first and
   * awaited, so a result produced before the clear can never resurrect the summary afterwards.
   */
  async clearGroup(platform: Platform, groupId: string): Promise<ClearGroupMemoryResult> {
    const key = buildGroupKey(groupId, platform);
    this.clearEpochByGroup.set(key, (this.clearEpochByGroup.get(key) ?? 0) + 1);
    this.clearingCountByGroup.set(key, (this.clearingCountByGroup.get(key) ?? 0) + 1);
    try {
      if (this.jobGroupKey === key && this.jobAbort !== null) {
        this.jobAbort.abort(new Error('memory_cleared'));
        const done = this.jobDone;
        if (done !== null) {
          await done;
        }
      }

      const cleared =
        this.store.clearGroupMemory !== undefined
          ? await this.store.clearGroupMemory({ platform, groupId, clearedAt: this.clock.now() })
          : { deletedSummary: 0, deletedNotes: 0 };

      this.lastRunAtByGroup.delete(key);
      this.backoffUntilByGroup.delete(key);
      this.consecutiveFailuresByGroup.delete(key);
      this.batchStateByGroup.delete(key);
      return cleared;
    } finally {
      const remaining = (this.clearingCountByGroup.get(key) ?? 1) - 1;
      if (remaining <= 0) {
        this.clearingCountByGroup.delete(key);
      } else {
        this.clearingCountByGroup.set(key, remaining);
      }
    }
  }

  /** Deletes one member's note and records the opt-out (delegates to the store). */
  async forgetMember(
    platform: Platform,
    groupId: string,
    userId: string,
  ): Promise<ForgetMemberMemoryResult> {
    if (this.store.forgetMemberMemory === undefined) {
      return { deletedNotes: 0 };
    }
    return this.store.forgetMemberMemory({ platform, groupId, userId });
  }

  /** Clears the member's opt-out record (the deleted note is not restored). */
  async rememberMember(platform: Platform, groupId: string, userId: string): Promise<boolean> {
    if (this.store.rememberMember === undefined) {
      return false;
    }
    return this.store.rememberMember({ platform, groupId, userId });
  }

  /**
   * Renders the memory block for one turn: the group summary plus the notes of participants
   * who have not opted out. Read-only (no model call, no writes) and it never throws.
   */
  async getInjection(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly participants: readonly { readonly userId: string; readonly displayName: string }[];
    readonly queryText?: string;
  }): Promise<string | undefined> {
    if (!this.config.enabled) {
      return undefined;
    }

    const group: MemoryGroupRef = { platform: params.platform, groupId: params.groupId };
    try {
      if (this.store.getGroupSummary === undefined) {
        this.logInjectFailure(group, 'group summary method missing');
        return undefined;
      }
      const summaryRecord = await this.store.getGroupSummary({
        platform: params.platform,
        groupId: params.groupId,
      });
      const summary =
        summaryRecord !== null && summaryRecord.summary.trim().length > 0
          ? summaryRecord.summary
          : undefined;

      const notes: MemoryInjectionNote[] = [];
      if (this.config.profiles.enabled) {
        if (
          this.store.listMemberNotes === undefined ||
          this.store.listMemoryOptOuts === undefined
        ) {
          this.logInjectFailure(group, 'member note methods missing');
          return undefined;
        }

        const seen = new Set<string>();
        const participants: { userId: string; displayName: string }[] = [];
        for (const participant of params.participants) {
          const userId = participant.userId;
          if (userId.length === 0 || seen.has(userId)) {
            continue;
          }
          seen.add(userId);
          participants.push({ userId, displayName: participant.displayName });
          if (participants.length >= MEMORY_INJECTION_MAX_PARTICIPANTS) {
            break;
          }
        }

        if (participants.length > 0) {
          const userIds = participants.map((participant) => participant.userId);
          const [storedNotes, optOuts] = await Promise.all([
            this.store.listMemberNotes({
              platform: params.platform,
              groupId: params.groupId,
              userIds,
            }),
            this.store.listMemoryOptOuts({
              platform: params.platform,
              groupId: params.groupId,
              userIds,
            }),
          ]);
          const noteByUser = new Map(storedNotes.map((record) => [record.userId, record.note]));
          const optedOut = new Set(optOuts.map((record) => record.userId));

          for (const participant of participants) {
            if (optedOut.has(participant.userId)) {
              continue;
            }
            const note = noteByUser.get(participant.userId);
            if (note === undefined) {
              continue;
            }
            notes.push({
              userId: participant.userId,
              displayName: participant.displayName,
              note,
            });
          }
        }
      }

      let injectedNotes = notes;
      if (
        this.semanticRetrieval !== undefined &&
        params.queryText !== undefined &&
        params.queryText.trim().length > 0 &&
        notes.length > 0
      ) {
        try {
          const recalled = await this.semanticRetrieval.recallMemoryNotes({
            platform: params.platform,
            groupId: params.groupId,
            queryText: params.queryText,
            notes,
          });
          if (recalled !== null) {
            injectedNotes = [...recalled];
          }
        } catch {
          // Semantic recall failures degrade to the baseline participant notes.
        }
      }

      return renderMemoryBlock({
        ...(summary !== undefined ? { summary } : {}),
        notes: injectedNotes,
        maxMembers: this.config.profiles.maxMembersInjected,
        maxCharsPerMember: this.config.profiles.maxCharsPerMember,
        maxSummaryChars: this.config.summary.maxChars,
      });
    } catch {
      this.logInjectFailure(group, 'read failed');
      return undefined;
    }
  }

  /**
   * Read-only status for the chat commands: the group summary, the requester's own note, the
   * opt-out flag, the note count and this hour's token usage. Never throws; missing store
   * methods or read errors degrade to "no data".
   */
  async getCommandStatus(params: {
    readonly platform: Platform;
    readonly groupId: string;
    readonly userId: string;
  }): Promise<MemoryCommandStatus> {
    const empty: MemoryCommandStatus = {
      summaryUpdatedAt: null,
      noteCount: 0,
      note: null,
      optedOut: false,
      hourlyUsedTokens: 0,
      hourlyMaxTokens: this.config.hourlyMaxTokens,
    };
    if (this.store.getGroupSummary === undefined || this.store.listMemberNotes === undefined) {
      return empty;
    }
    try {
      const [summary, notes] = await Promise.all([
        this.store.getGroupSummary({ platform: params.platform, groupId: params.groupId }),
        this.store.listMemberNotes({ platform: params.platform, groupId: params.groupId }),
      ]);
      const note = notes.find((record) => record.userId === params.userId)?.note ?? null;
      const optedOut =
        this.store.isMemoryOptedOut !== undefined
          ? await this.store.isMemoryOptedOut({
              platform: params.platform,
              groupId: params.groupId,
              userId: params.userId,
            })
          : false;
      const hourlyUsedTokens =
        this.store.getMemoryUsage !== undefined
          ? await this.store.getMemoryUsage(this.hourStartOf(this.clock.now()))
          : 0;
      return {
        summaryUpdatedAt:
          summary !== null && summary.summary.trim().length > 0 ? summary.updatedAt : null,
        noteCount: notes.length,
        note,
        optedOut,
        hourlyUsedTokens,
        hourlyMaxTokens: this.config.hourlyMaxTokens,
      };
    } catch {
      return empty;
    }
  }

  private logInjectFailure(group: MemoryGroupRef, detail: string): void {
    if (this.injectFailureLogged && detail === 'read failed') {
      return;
    }
    if (detail !== 'read failed') {
      this.injectFailureLogged = true;
    }
    this.emitLog('warn', 'inject_failed', `记忆注入不可用 (${detail})，本轮忽略记忆`, group);
  }

  private emitLog(
    level: MemoryLogEntry['level'],
    event: MemoryServiceEvent,
    message: string,
    group?: MemoryGroupRef,
  ): void {
    if (this.onLog === undefined) {
      return;
    }
    try {
      this.onLog({
        level,
        event,
        message: scrubSecrets(message, this.secrets),
        ...(group !== undefined ? { platform: group.platform, groupId: group.groupId } : {}),
      });
    } catch {
      // Isolate logger errors.
    }
  }

  private missingStoreMethods(): string[] {
    const needed: string[] = [...STORE_METHODS];
    if (this.config.profiles.enabled) {
      needed.push(...PROFILE_STORE_METHODS);
    }
    return needed.filter(
      (name) => (this.store as unknown as Record<string, unknown>)[name] === undefined,
    );
  }

  private async runOnce(): Promise<MemoryRunResult> {
    const missing = this.missingStoreMethods();
    if (missing.length > 0) {
      if (!this.storeUnsupportedLogged) {
        this.storeUnsupportedLogged = true;
        this.emitLog(
          'warn',
          'store_unsupported',
          `记忆服务不工作：存储缺少 ${missing.length} 个方法`,
        );
      }
      return { ran: false, outcome: 'store_unsupported' };
    }

    const now = this.clock.now();
    if (this.budgetBackoffUntil !== null && now < this.budgetBackoffUntil) {
      return { ran: false, outcome: 'budget_exhausted' };
    }
    if (this.budgetBackoffUntil !== null) {
      this.budgetBackoffUntil = null;
    }

    const selected = await this.selectGroup(now);
    if (selected === null) {
      return { ran: false, outcome: 'nothing_due' };
    }
    const selectedKey = memoryGroupKey(selected.group);
    if (this.isGroupClearStale(selectedKey, selected.clearEpoch)) {
      this.emitLog(
        'debug',
        'skipped_clearing',
        '记忆任务跳过：该群记忆正在清空或刚被清空',
        selected.group,
      );
      return { ran: false, outcome: 'nothing_due' };
    }
    this.lastServedGroupKey = selectedKey;

    const controller = new AbortController();
    if (this.stopped) {
      controller.abort(new Error('memory_service_stopped'));
    }
    let resolveDone: (() => void) | undefined;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.jobAbort = controller;
    this.jobGroupKey = selectedKey;
    this.jobDone = done;
    this.jobDoneResolve = resolveDone ?? null;
    try {
      return await this.runGroupJob(
        selected.group,
        selected.summaryCoveredUntilId,
        selected.summaryText,
        controller.signal,
      );
    } finally {
      this.jobAbort = null;
      this.jobGroupKey = null;
      this.jobDoneResolve = null;
      this.jobDone = null;
      resolveDone?.();
    }
  }

  private resolveGroups(): readonly MemoryGroupRef[] {
    return this.getGroups !== undefined ? this.getGroups() : this.groups;
  }

  private isGroupClearStale(key: string, clearEpoch: number): boolean {
    return (
      (this.clearingCountByGroup.get(key) ?? 0) > 0 ||
      (this.clearEpochByGroup.get(key) ?? 0) !== clearEpoch
    );
  }

  private async selectGroup(now: number): Promise<{
    group: MemoryGroupRef;
    summaryCoveredUntilId: number;
    summaryText: string | undefined;
    clearEpoch: number;
  } | null> {
    const groups = this.resolveGroups();
    if (groups.length === 0) {
      return null;
    }
    const anchorIndex =
      this.lastServedGroupKey === null
        ? -1
        : groups.findIndex((group) => memoryGroupKey(group) === this.lastServedGroupKey);
    const minIntervalMs = this.config.summary.minIntervalMinutes * 60_000;

    for (let offset = 1; offset <= groups.length; offset += 1) {
      const group = groups[(anchorIndex + offset + groups.length) % groups.length];
      if (group === undefined) {
        continue;
      }
      const key = memoryGroupKey(group);

      if ((this.clearingCountByGroup.get(key) ?? 0) > 0) {
        this.emitLog(
          'debug',
          'skipped_clearing',
          '记忆任务跳过：该群记忆正在清空或刚被清空',
          group,
        );
        continue;
      }

      const backoffUntil = this.backoffUntilByGroup.get(key);
      if (backoffUntil !== undefined && now < backoffUntil) {
        this.emitLog('debug', 'skipped_backoff', '记忆任务跳过：该群仍在失败退避中', group);
        continue;
      }

      const lastRunAt = this.lastRunAtByGroup.get(key);
      if (lastRunAt !== undefined && now - lastRunAt < minIntervalMs) {
        this.emitLog('debug', 'skipped_interval', '记忆任务跳过：距上次任务不足最小间隔', group);
        continue;
      }

      const clearEpoch = this.clearEpochByGroup.get(key) ?? 0;
      const summary = await this.store.getGroupSummary!({
        platform: group.platform,
        groupId: group.groupId,
      });
      if (this.isGroupClearStale(key, clearEpoch)) {
        this.emitLog(
          'debug',
          'skipped_clearing',
          '记忆任务跳过：该群记忆正在清空或刚被清空',
          group,
        );
        continue;
      }
      if (
        lastRunAt === undefined &&
        summary !== null &&
        summary.summary.trim().length > 0 &&
        now >= summary.updatedAt &&
        now - summary.updatedAt < minIntervalMs
      ) {
        this.emitLog('debug', 'skipped_interval', '记忆任务跳过：距上次任务不足最小间隔', group);
        continue;
      }

      const coveredUntilId = summary?.coveredUntilId ?? 0;
      const newMessageCount = await this.store.countMessagesAfter!(
        group.platform,
        group.groupId,
        coveredUntilId,
        { excludeSelf: true },
      );
      if (this.isGroupClearStale(key, clearEpoch)) {
        this.emitLog(
          'debug',
          'skipped_clearing',
          '记忆任务跳过：该群记忆正在清空或刚被清空',
          group,
        );
        continue;
      }
      if (newMessageCount < this.config.summary.minNewMessages) {
        this.emitLog(
          'debug',
          'skipped_threshold',
          `记忆任务跳过：新增消息数 ${newMessageCount} 未达阈值`,
          group,
        );
        continue;
      }

      return {
        group,
        summaryCoveredUntilId: coveredUntilId,
        summaryText: summary?.summary,
        clearEpoch,
      };
    }

    return null;
  }

  private async runGroupJob(
    group: MemoryGroupRef,
    coveredUntilId: number,
    summaryText: string | undefined,
    signal: AbortSignal,
  ): Promise<MemoryRunResult> {
    const startedAt = this.clock.now();
    if (signal.aborted) {
      this.emitLog('debug', 'job_aborted', '记忆任务在开始前被中止', group);
      return { ran: true, outcome: 'aborted' };
    }

    const messages = await this.store.listMessagesAfter!(
      group.platform,
      group.groupId,
      coveredUntilId,
      MEMORY_MAX_MESSAGES_PER_JOB,
    );

    const optOutRecords = await this.store.listMemoryOptOuts!({
      platform: group.platform,
      groupId: group.groupId,
    });
    const optedOutUserIds = new Set(optOutRecords.map((record) => record.userId));

    let previousNotes: Map<string, string> | undefined;
    if (this.config.profiles.enabled) {
      const userIds = [...new Set(messages.map((message) => message.sender.userId))];
      const notes = await this.store.listMemberNotes!({
        platform: group.platform,
        groupId: group.groupId,
        userIds,
      });
      previousNotes = new Map(notes.map((note) => [note.userId, note.note]));
    }

    const jobInput = buildMemoryJobInput({
      ...(summaryText !== undefined ? { previousSummary: summaryText } : {}),
      ...(previousNotes !== undefined ? { previousNotes } : {}),
      messages,
      includeProfiles: this.config.profiles.enabled,
      optedOutUserIds,
      knownBotIds: this.knownBotIds,
      maxInputTokens: this.config.maxJobInputTokens,
      maxSummaryChars: this.config.summary.maxChars,
      maxCharsPerMember: this.config.profiles.maxCharsPerMember,
    });

    if (signal.aborted) {
      this.emitLog('debug', 'job_aborted', '记忆任务在调用模型前被中止', group);
      return { ran: true, outcome: 'aborted' };
    }

    if (jobInput === null) {
      // Nothing usable in this batch: advance coverage without calling the model.
      await this.store.upsertGroupSummary!({
        platform: group.platform,
        groupId: group.groupId,
        summary: summaryText ?? '',
        coveredUntilId: messages[messages.length - 1]?.id ?? coveredUntilId,
        updatedAt: startedAt,
      });
      this.lastRunAtByGroup.set(memoryGroupKey(group), startedAt);
      this.resetFailures(memoryGroupKey(group));
      this.emitLog('debug', 'batch_empty', '记忆任务：本批没有可放入的内容，仅推进覆盖位置', group);
      return { ran: true, outcome: 'batch_empty' };
    }

    const hourStart = this.hourStartOf(this.clock.now());

    return this.callModelAndPersist({
      group,
      jobInput,
      startedAt,
      hourStart,
      messages,
      coveredUntilId,
      summaryText,
      signal,
    });
  }

  private currentMaxOutputTokens(): number {
    try {
      const dynamic = this.getMaxOutputTokens?.();
      if (dynamic !== undefined && Number.isFinite(dynamic)) {
        return Math.max(1, Math.min(Math.floor(dynamic), MEMORY_DEFAULT_MAX_OUTPUT_TOKENS));
      }
    } catch {
      // Dynamic config readers must never break memory jobs.
    }
    return this.maxOutputTokens;
  }

  private async callModelAndPersist(params: {
    readonly group: MemoryGroupRef;
    readonly jobInput: MemoryJobInput;
    readonly startedAt: number;
    readonly hourStart: number;
    readonly messages: readonly { readonly id: number }[];
    readonly coveredUntilId: number;
    readonly summaryText: string | undefined;
    readonly signal: AbortSignal;
  }): Promise<MemoryRunResult> {
    const { group, jobInput, startedAt, hourStart, signal } = params;
    const maxOutputTokens = this.currentMaxOutputTokens();
    const key = memoryGroupKey(group);
    const failureContext = {
      key,
      group,
      startedAt,
      batchCoveredUntilId: params.coveredUntilId,
      batchEndId: params.messages[params.messages.length - 1]?.id ?? params.coveredUntilId,
      summaryText: params.summaryText,
    };

    const baseRequest: LlmChatRequest = {
      system: jobInput.systemPrompt,
      messages: [{ role: 'user', content: jobInput.userPrompt }],
      maxTokens: maxOutputTokens,
      temperature: MEMORY_JOB_TEMPERATURE,
    };
    const estimatedInputTokens = Math.max(
      jobInput.estimatedInputTokens,
      estimateChatRequestTokens(baseRequest),
    );

    let active: BudgetReservation | undefined;
    let reservedAttempts = 0;
    let enteredRetryHook = false;
    let retryBudgetExhausted = false;
    let settleError: unknown = null;
    // Sum of every settled attempt: a retried job must bill both attempts, not just the last.
    let accumulatedTokens = 0;
    let recordedUsage = false;

    // Both the hourly gate and every reservation (first attempt and retries) use the same
    // estimate, so the cap cannot be bypassed by a lower pre-trim estimate.
    const usedThisHour = await this.store.getMemoryUsage!(hourStart);
    const hasHourlyHeadroom = (): boolean =>
      usedThisHour + accumulatedTokens + estimatedInputTokens + maxOutputTokens <=
      this.config.hourlyMaxTokens;

    if (!hasHourlyHeadroom()) {
      if (this.hourlyCapLoggedHour !== hourStart) {
        this.hourlyCapLoggedHour = hourStart;
        this.emitLog(
          'warn',
          'skipped_hourly_cap',
          `记忆任务跳过：本小时 token 上限已用完 (已用 ${usedThisHour}, 上限 ${this.config.hourlyMaxTokens})`,
          group,
        );
      }
      return { ran: false, outcome: 'hourly_cap' };
    }

    const settleActive = async (
      action: 'release' | 'timeout' | 'usage' | 'missing',
      usage?: { readonly inputTokens: number; readonly outputTokens: number },
      responseText?: string,
    ): Promise<void> => {
      const reservation = active;
      if (reservation === undefined) {
        return;
      }
      active = undefined;
      try {
        if (action === 'usage' && usage !== undefined) {
          const result = await this.budgetLedger.settleWithUsage(
            reservation,
            usage,
            responseText !== undefined ? { text: responseText } : undefined,
          );
          accumulatedTokens += result.settledTokens;
        } else if (action === 'missing') {
          const result = await this.budgetLedger.settleMissingUsage(
            reservation,
            responseText !== undefined ? { text: responseText } : undefined,
          );
          accumulatedTokens += result.settledTokens;
        } else if (action === 'release') {
          await this.budgetLedger.releaseReservation(reservation);
        } else {
          const result = await this.budgetLedger.settleTimeout(reservation);
          accumulatedTokens += result.settledTokens;
        }
      } catch (error: unknown) {
        settleError = error;
        this.budgetLedger.markAbandonedReservation(
          reservation,
          action === 'release' ? 'release' : 'timeout',
        );
        this.emitLog('warn', 'settle_failed', '记忆任务的预算结算失败，已标记为待回收预留', group);
      }
    };

    const reserve = async (): Promise<boolean> => {
      try {
        const result = await this.budgetLedger.reserveForAttempt({
          groupId: MEMORY_BUDGET_GROUP_KEY,
          isMention: false,
          globalOnly: true,
          estimatedInputTokens,
          maxOutputTokens: maxOutputTokens,
        });
        if (!result.allowed) {
          return false;
        }
        active = result.reservation;
        reservedAttempts += 1;
        return true;
      } catch {
        return false;
      }
    };

    // One write per job, billed to the hour the job started in.
    const recordHourlyUsage = async (): Promise<void> => {
      if (recordedUsage || accumulatedTokens <= 0) {
        return;
      }
      recordedUsage = true;
      try {
        await this.store.addMemoryUsage!(hourStart, accumulatedTokens);
      } catch {
        this.emitLog('warn', 'usage_write_failed', '记忆任务：小时用量写入失败', group);
      }
    };

    const reservedFirst = await reserve();
    if (!reservedFirst) {
      this.budgetBackoffUntil = this.clock.now() + MEMORY_BUDGET_BACKOFF_MS;
      this.emitLog('warn', 'skipped_budget', '记忆任务跳过：全局每日 token 预算已耗尽', group);
      return { ran: false, outcome: 'budget_exhausted' };
    }

    const timeoutCtrl = new AbortController();
    const timeoutSleepCtrl = new AbortController();
    void this.clock
      .sleep(MEMORY_JOB_TIMEOUT_MS, timeoutSleepCtrl.signal)
      .then(() => {
        timeoutCtrl.abort(new Error('memory_job_timeout'));
      })
      .catch(() => undefined);

    const request: LlmChatRequest = {
      ...baseRequest,
      signal: AbortSignal.any([signal, timeoutCtrl.signal]),
      onBeforeRetryAttempt: async (_nextAttempt, previousAttempt) => {
        enteredRetryHook = true;
        if (previousAttempt.usage !== 'unknown') {
          const prevSanitized = sanitizeLlmUsage(previousAttempt.usage);
          if (prevSanitized.isValid && prevSanitized.validUsage !== undefined) {
            await settleActive('usage', prevSanitized.validUsage);
          } else {
            await settleActive('timeout');
          }
        } else {
          await settleActive('timeout');
        }

        // Retry only when the hour still has room after settling the previous attempt.
        if (settleError !== null || !hasHourlyHeadroom()) {
          retryBudgetExhausted = true;
          if (!hasHourlyHeadroom() && this.hourlyCapLoggedHour !== hourStart) {
            this.hourlyCapLoggedHour = hourStart;
            this.emitLog(
              'warn',
              'skipped_hourly_cap',
              `记忆任务跳过重试：本小时 token 上限不足 (已用 ${usedThisHour + accumulatedTokens}, 上限 ${this.config.hourlyMaxTokens})`,
              group,
            );
          }
          throw new LlmError({
            category: 'rate_limit',
            provider: this.llmClient.provider,
            message: 'memory job retry hourly cap exhausted',
            retryable: false,
          });
        }

        const next = await reserve();
        if (!next) {
          retryBudgetExhausted = true;
          throw new LlmError({
            category: 'rate_limit',
            provider: this.llmClient.provider,
            message: 'memory job retry budget exhausted',
            retryable: false,
          });
        }
      },
    };

    let response: LlmChatResponse;
    try {
      response = await this.llmClient.chat(request);
    } catch (error: unknown) {
      if (error instanceof LlmError) {
        const extraCount = Math.max(
          0,
          Math.max(error.attempts, error.attemptRecords.length) - reservedAttempts,
        );
        for (let extra = 0; extra < extraCount; extra += 1) {
          try {
            const extraResult = await this.budgetLedger.recordUnreservedAttempt({
              groupId: MEMORY_BUDGET_GROUP_KEY,
              estimatedInputTokens,
              maxOutputTokens: maxOutputTokens,
              outcome: { type: 'timeout' },
            });
            accumulatedTokens += extraResult.settledTokens;
          } catch {
            // Be conservative: an unbilled attempt still consumes this hour's allowance.
            accumulatedTokens += estimatedInputTokens + maxOutputTokens;
            this.emitLog('warn', 'settle_failed', '记忆任务的额外尝试记账失败', group);
          }
        }

        const isNoBillError =
          reservedAttempts === 1 &&
          !enteredRetryHook &&
          error.attempts <= 1 &&
          (error.category === 'auth' ||
            error.category === 'invalid_request' ||
            (error.category === 'rate_limit' && !retryBudgetExhausted));
        await settleActive(isNoBillError ? 'release' : 'timeout');

        const timedOut = timeoutCtrl.signal.aborted;
        this.emitLog(
          'warn',
          'model_error',
          timedOut
            ? '记忆任务失败：模型请求超时'
            : `记忆任务失败：模型请求失败 (category=${error.category})`,
          group,
        );
      } else {
        await settleActive('timeout');
        this.emitLog('warn', 'model_error', '记忆任务失败：模型请求失败', group);
      }

      await recordHourlyUsage();
      if (signal.aborted) {
        this.emitLog('debug', 'job_aborted', '记忆任务被中止，未写入任何内容', group);
        return { ran: true, outcome: 'aborted' };
      }
      if (settleError !== null) {
        return this.registerFailure({ ...failureContext, kind: 'settle_failed' });
      }
      return this.registerFailure({
        ...failureContext,
        kind: timeoutCtrl.signal.aborted ? 'timeout' : 'model_error',
      });
    } finally {
      timeoutSleepCtrl.abort();
    }

    const sanitizedUsage =
      response.usage !== undefined ? sanitizeLlmUsage(response.usage) : undefined;
    if (sanitizedUsage?.isValid === true && sanitizedUsage.validUsage !== undefined) {
      await settleActive('usage', sanitizedUsage.validUsage, response.text);
    } else {
      await settleActive('missing', undefined, response.text);
    }

    await recordHourlyUsage();
    if (settleError !== null) {
      return this.registerFailure({ ...failureContext, kind: 'settle_failed' });
    }

    // A stop()/clearGroup() abort wins over whatever the model returned: nothing is written.
    if (signal.aborted) {
      this.emitLog('debug', 'job_aborted', '记忆任务被中止，模型结果已丢弃', group);
      return { ran: true, outcome: 'aborted' };
    }

    if (response.stopReason === 'content_filter') {
      this.emitLog('warn', 'content_filter', '记忆任务失败：模型输出被内容策略拦截', group);
      return this.registerFailure({ ...failureContext, kind: 'content_filter' });
    }

    const parsed = parseMemoryJobOutput(response.text, {
      aliasToUserId: jobInput.aliasToUserId,
      includeProfiles: this.config.profiles.enabled,
      privacyFilter: this.config.privacyFilter,
      maxSummaryChars: this.config.summary.maxChars,
      maxCharsPerMember: this.config.profiles.maxCharsPerMember,
    });
    if (!parsed.ok) {
      this.emitLog(
        'warn',
        'parse_failed',
        `记忆任务失败：模型输出无法使用 (reason=${parsed.reason})`,
        group,
      );
      return this.registerFailure({ ...failureContext, kind: 'parse_failed' });
    }

    if (signal.aborted) {
      this.emitLog('debug', 'job_aborted', '记忆任务被中止，模型结果已丢弃', group);
      return { ran: true, outcome: 'aborted' };
    }

    const updatedAt = this.clock.now();
    await this.store.upsertGroupSummary!({
      platform: group.platform,
      groupId: group.groupId,
      summary: parsed.summary,
      coveredUntilId: jobInput.coveredUntilId,
      updatedAt,
    });

    let writtenNotes = 0;
    let rejectedNotes = 0;
    if (this.config.profiles.enabled) {
      for (const note of parsed.notes) {
        if (signal.aborted) {
          this.emitLog('debug', 'job_aborted', '记忆任务被中止，剩余备注不再写入', group);
          return { ran: true, outcome: 'aborted' };
        }
        const written = await this.store.upsertMemberNote!({
          platform: group.platform,
          groupId: group.groupId,
          userId: note.userId,
          note: note.note,
          updatedAt,
        });
        if (written === null) {
          // The member ran /forget me while this job was running.
          rejectedNotes += 1;
        } else {
          writtenNotes += 1;
          if (this.semanticRetrieval !== undefined) {
            try {
              await this.semanticRetrieval.indexContent({
                platform: group.platform,
                groupId: group.groupId,
                content: written.note,
                feature: 'memoryRecall',
                signal,
              });
            } catch {
              // Embedding index failures must not fail the memory job or block other notes.
            }
          }
        }
      }
    }

    this.lastRunAtByGroup.set(key, startedAt);
    this.resetFailures(key);
    this.emitLog(
      'info',
      'job_completed',
      `记忆任务完成：消息 ${jobInput.includedCount} 条，备注 ${writtenNotes} 条（拒绝 ${rejectedNotes} 条），token ${accumulatedTokens}，耗时 ${updatedAt - startedAt}ms`,
      group,
    );
    return { ran: true, outcome: 'summary_written' };
  }

  private async registerFailure(context: {
    readonly key: string;
    readonly group: MemoryGroupRef;
    readonly startedAt: number;
    readonly batchCoveredUntilId: number;
    readonly batchEndId: number;
    readonly summaryText: string | undefined;
    readonly kind: FailureKind;
  }): Promise<MemoryRunResult> {
    const { key, group, startedAt, batchCoveredUntilId } = context;
    const now = this.clock.now();
    const consecutive = (this.consecutiveFailuresByGroup.get(key) ?? 0) + 1;
    this.consecutiveFailuresByGroup.set(key, consecutive);
    this.lastRunAtByGroup.set(key, startedAt);

    const backoffMs = Math.min(
      MEMORY_BASE_BACKOFF_MS * 2 ** (consecutive - 1),
      MEMORY_MAX_BACKOFF_MS,
    );
    this.backoffUntilByGroup.set(key, now + backoffMs);

    const batch = this.batchStateByGroup.get(key);
    const batchFailures =
      batch !== undefined && batch.coveredUntilId === batchCoveredUntilId ? batch.failures + 1 : 1;
    this.batchStateByGroup.set(key, {
      coveredUntilId: batchCoveredUntilId,
      failures: batchFailures,
    });

    this.emitLog(
      'warn',
      'job_failed',
      `记忆任务失败 (kind=${context.kind}, 连续失败 ${consecutive} 次, 退避 ${backoffMs}ms)`,
      group,
    );

    const abandonable = context.kind === 'parse_failed' || context.kind === 'content_filter';
    if (batchFailures >= MEMORY_MAX_BATCH_FAILURES && abandonable) {
      // Give up on this batch: keep the old summary text and skip past these messages.
      try {
        await this.store.upsertGroupSummary!({
          platform: group.platform,
          groupId: group.groupId,
          summary: context.summaryText ?? '',
          coveredUntilId: context.batchEndId,
          updatedAt: now,
        });
      } catch {
        this.emitLog('warn', 'job_failed', '记忆任务放弃本批时写入覆盖位置失败', group);
        return { ran: true, outcome: 'failed' };
      }
      this.resetFailures(key);
      this.emitLog(
        'warn',
        'batch_skipped',
        `记忆任务放弃本批：连续失败 ${batchFailures} 次，最后原因 ${context.kind}`,
        group,
      );
      return { ran: true, outcome: 'batch_skipped' };
    }

    return { ran: true, outcome: 'failed' };
  }

  private resetFailures(key: string): void {
    this.consecutiveFailuresByGroup.delete(key);
    this.backoffUntilByGroup.delete(key);
    this.batchStateByGroup.delete(key);
  }

  private hourStartOf(timestampMs: number): number {
    return Math.floor(timestampMs / HOUR_MS) * HOUR_MS;
  }
}
