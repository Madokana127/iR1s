export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(['send_messages', 'stay_silent']);

export interface ToolLimits {
  readonly timeoutMs: number;
  readonly maxResultBytes: number;
  readonly maxCallsPerMinute: number;
}

export interface ToolSource {
  readonly kind: 'builtin' | 'extension';
  readonly id: string;
}

export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly limits: ToolLimits;
  readonly source: ToolSource;
}

export interface ToolCallContext {
  readonly groupKey: string;
  readonly turnId: string;
  readonly signal: AbortSignal;
  /**
   * Whether the current turn was triggered by a direct mention/quote. Absent means `false`
   * (stricter non-mention budget accounting).
   */
  readonly isDirectMention?: boolean;
}

export type ToolOutput =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: string };

export const TOOL_TIMEOUT_ABORT_REASON_BRAND: unique symbol = Symbol('ir1s.toolTimeoutAbortReason');

export class ToolTimeoutAbortError extends Error {
  readonly [TOOL_TIMEOUT_ABORT_REASON_BRAND] = true;
  readonly toolName: string;
  readonly timeoutMs: number;

  constructor(toolName: string, timeoutMs: number) {
    super(`Tool "${toolName}" timed out after ${timeoutMs}ms`);
    this.name = 'ToolTimeoutAbortError';
    this.toolName = toolName;
    this.timeoutMs = timeoutMs;
  }
}

export function isToolTimeoutAbortReason(reason: unknown): reason is ToolTimeoutAbortError {
  return (
    reason instanceof ToolTimeoutAbortError ||
    (typeof reason === 'object' &&
      reason !== null &&
      TOOL_TIMEOUT_ABORT_REASON_BRAND in reason &&
      (reason as Record<symbol, unknown>)[TOOL_TIMEOUT_ABORT_REASON_BRAND] === true)
  );
}

export interface ToolProvider {
  readonly id: string;
  isAvailable?(): boolean;
  listTools(): readonly ToolSpec[];
  call(name: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutput>;
  close(): Promise<void>;
}

export type ToolAuditStatus = 'ok' | 'error' | 'timeout' | 'limit' | 'denied';

export interface ToolAuditSource {
  readonly kind: 'builtin' | 'extension' | 'unknown';
  readonly id: string;
}

export interface ToolAuditRecord {
  readonly timestamp: number;
  readonly groupKey: string;
  readonly turnId: string;
  readonly toolName: string;
  readonly source: ToolAuditSource;
  readonly argsSummary: Readonly<Record<string, number>>;
  readonly durationMs: number;
  readonly resultBytes: number;
  readonly status: ToolAuditStatus;
  readonly round: number;
}

export interface RegisterProviderOptions {
  readonly enabled?: boolean;
  /**
   * Allowed platform-qualified group keys (`<platform>:<groupId>`, e.g. `qqbot:GROUP_OPENID`),
   * or `'all'`. `ToolRegistry` matches `groupKey` strictly and never falls back to bare `groupId`.
   * M4-2 note: when parsing `extensions.yaml`, normalize any bare group IDs into
   * `<platform>:<groupId>` group keys before passing them here.
   */
  readonly groups?: 'all' | readonly string[];
}

export interface ToolExecuteRequest {
  readonly name: string;
  readonly args: unknown;
  readonly groupKey: string;
  readonly groupId?: string;
  /** Forwarded to `ToolCallContext.isDirectMention`; absent means `false`. */
  readonly isDirectMention?: boolean;
  readonly turnId: string;
  readonly round: number;
  readonly callIndexInRound?: number;
  readonly maxCallsPerRound?: number;
  readonly signal?: AbortSignal;
  readonly secrets?: readonly string[];
}

export interface ToolExecutionResult {
  readonly ok: boolean;
  readonly isError: boolean;
  readonly cancelled: boolean;
  readonly status: ToolAuditStatus;
  readonly content: string;
  readonly rawText?: string;
  readonly durationMs: number;
  readonly resultBytes: number;
  readonly auditRecord: ToolAuditRecord;
}
