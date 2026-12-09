import { scrubSecrets } from '../config/index.js';
import type { LlmAttemptRecord } from './types.js';

export type LlmErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'timeout'
  | 'response_format'
  | 'server'
  | 'invalid_request'
  | 'cancelled';

export interface LlmErrorOptions {
  category: LlmErrorCategory;
  provider: string;
  message: string;
  statusCode?: number;
  retryable?: boolean;
  attempts?: number;
  attemptRecords?: readonly LlmAttemptRecord[];
  retryAfterMs?: number;
  secrets?: readonly string[];
}

export class LlmError extends Error {
  public readonly category: LlmErrorCategory;
  public readonly provider: string;
  public readonly statusCode: number | undefined;
  public readonly retryable: boolean;
  public readonly attempts: number;
  public readonly attemptRecords: readonly LlmAttemptRecord[];
  public readonly retryAfterMs: number | undefined;

  constructor(options: LlmErrorOptions) {
    const sanitized = scrubSecrets(options.message, options.secrets ?? []);
    super(sanitized);
    this.name = 'LlmError';
    this.category = options.category;
    this.provider = options.provider;
    this.statusCode = options.statusCode;
    this.retryable =
      options.retryable ?? (options.category === 'rate_limit' || options.category === 'server');
    this.attempts = options.attempts ?? 1;
    this.attemptRecords = options.attemptRecords ? [...options.attemptRecords] : [];
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function classifyHttpStatus(statusCode: number): {
  category: LlmErrorCategory;
  retryable: boolean;
} {
  if (statusCode === 401 || statusCode === 403) {
    return { category: 'auth', retryable: false };
  }
  if (statusCode === 429) {
    return { category: 'rate_limit', retryable: true };
  }
  if (statusCode >= 500 && statusCode <= 599) {
    return { category: 'server', retryable: true };
  }
  return { category: 'invalid_request', retryable: false };
}
