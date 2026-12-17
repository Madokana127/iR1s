import type { ChatMessage, OutgoingMessage, Platform, Segment } from './events.js';

export interface ObservableEventsCapabilities {
  readonly messageCreated: boolean;
  readonly messageRecalled: boolean;
  readonly messageUpdated: boolean;
  readonly groupSendabilityChanged: boolean;
}

export interface AdapterCapabilities {
  readonly canReadAllMessages: boolean;
  readonly canSendImage: boolean;
  readonly canSendSticker: boolean;
  readonly canFetchHistory: boolean;
  readonly canPoke: boolean;
  readonly canReact: boolean;
  readonly observableEvents: ObservableEventsCapabilities;
}

export interface MessageCreatedEvent {
  readonly type: 'message.created';
  readonly message: ChatMessage;
}

export interface MessageRecalledEvent {
  readonly type: 'message.recalled';
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly operatorId?: string;
  readonly timestamp: number;
  readonly raw?: unknown;
}

export interface MessageUpdatedEvent {
  readonly type: 'message.updated';
  readonly platform: Platform;
  readonly groupId: string;
  readonly messageId: string;
  readonly segments: Segment[];
  readonly revision: number;
  readonly timestamp: number;
  readonly raw?: unknown;
}

export type GroupSendabilityStatus = 'sendable' | 'muted' | 'removed';

export interface GroupSendabilityChangedEvent {
  readonly type: 'group.sendabilityChanged';
  readonly platform: Platform;
  readonly groupId: string;
  readonly status: GroupSendabilityStatus;
  readonly reason?: string;
  readonly mutedUntil?: number;
  readonly timestamp: number;
  readonly raw?: unknown;
}

export type AdapterEvent =
  MessageCreatedEvent | MessageRecalledEvent | MessageUpdatedEvent | GroupSendabilityChangedEvent;

export type AdapterEventType = AdapterEvent['type'];

export type AdapterEventHandler = (event: AdapterEvent) => void | Promise<void>;

export type MessageHandler = (message: ChatMessage) => void | Promise<void>;

export type Unsubscribe = () => void;

export type SendPolicyMode = 'free' | 'passive-only';

export interface PassiveReplyToken {
  readonly token: string;
  /** Unix epoch timestamp in milliseconds when this passive token expires. */
  readonly expiresAt: number;
  readonly remainingUses?: number;
  /** Credential kind for platforms distinguishing msg_id vs event_id (defaults to 'msg_id'). */
  readonly kind?: 'msg_id' | 'event_id';
}

export interface SendPolicyQueryContext {
  readonly passiveToken?: string;
  readonly idempotencyKey?: string;
}

export interface SendPolicy {
  readonly mode: SendPolicyMode;
  readonly passiveToken?: PassiveReplyToken | null;
}

export interface SendMessageResult {
  readonly status?: 'confirmed';
  readonly messageId: string;
  readonly timestamp?: number;
  readonly raw?: unknown;
  /**
   * Cumulative number of platform sub-messages confirmed delivered for this OutgoingMessage
   * (defaults to 1 when omitted; includes cached sub-messages across idempotent retries).
   */
  readonly deliveredCount?: number;
}

export type SendRejectionReason =
  | 'rate_limited'
  | 'risk_control'
  | 'muted'
  | 'removed'
  | 'invalid_passive_token'
  | 'invalid_message'
  | 'unauthorized'
  | 'capability_unsupported'
  | 'daily_send_limit'
  | 'other';

export interface RejectedErrorOptions {
  reason: SendRejectionReason | (string & {});
  retryable: boolean;
  message?: string;
  retryAfterMs?: number;
  raw?: unknown;
  cause?: unknown;
  /**
   * Cumulative number of platform sub-messages already confirmed delivered before this rejection
   * (defaults to 0 when omitted).
   */
  deliveredCount?: number;
}

/** Definite send failure reported by a platform adapter. */
export class RejectedError extends Error {
  public readonly outcome = 'rejected' as const;
  public readonly reason: SendRejectionReason | (string & {});
  public readonly retryable: boolean;
  public readonly retryAfterMs: number | undefined;
  public readonly raw: unknown;
  public readonly deliveredCount: number | undefined;

  constructor(options: RejectedErrorOptions) {
    super(
      options.message ?? `Message send rejected (${options.reason})`,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'RejectedError';
    this.reason = options.reason;
    this.retryable = options.retryable;
    this.retryAfterMs = options.retryAfterMs;
    this.raw = options.raw;
    this.deliveredCount =
      typeof options.deliveredCount === 'number' &&
      Number.isFinite(options.deliveredCount) &&
      options.deliveredCount >= 0
        ? Math.floor(options.deliveredCount)
        : undefined;
  }
}

export interface UnknownOutcomeErrorOptions {
  reason?: string;
  /** Whether the platform supports an idempotent retry for this unknown outcome (default: false). */
  retryable?: boolean;
  message?: string;
  raw?: unknown;
  cause?: unknown;
  /**
   * Cumulative number of platform sub-messages confirmed delivered prior to the uncertain sub-message
   * (defaults to undefined when unknown).
   */
  deliveredCount?: number;
}

/** Ambiguous send failure where delivery on the platform cannot be confirmed or ruled out. */
export class UnknownOutcomeError extends Error {
  public readonly outcome = 'unknown' as const;
  public readonly reason: string;
  public readonly retryable: boolean;
  public readonly raw: unknown;
  public readonly deliveredCount: number | undefined;

  constructor(options: UnknownOutcomeErrorOptions = {}) {
    const reason = options.reason ?? 'timeout_or_disconnect';
    super(
      options.message ?? `Message send outcome is unknown (${reason})`,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'UnknownOutcomeError';
    this.reason = reason;
    this.retryable = options.retryable ?? false;
    this.raw = options.raw;
    this.deliveredCount =
      typeof options.deliveredCount === 'number' &&
      Number.isFinite(options.deliveredCount) &&
      options.deliveredCount >= 0
        ? Math.floor(options.deliveredCount)
        : undefined;
  }
}

export interface FetchHistoryOptions {
  beforeMessageId?: string;
  limit?: number;
}

export type GroupMemberRole = 'owner' | 'admin' | 'member';

export interface GroupMemberInfo {
  groupId: string;
  userId: string;
  nickname: string;
  card?: string;
  role?: GroupMemberRole;
  raw?: unknown;
}

export interface PlatformAdapter {
  readonly platform: Platform;
  readonly selfUserId: string;
  /** Optional platform-reported display name for the bot account (e.g. QQ Bot READY.user.username). */
  readonly selfDisplayName?: string;
  readonly capabilities: AdapterCapabilities;

  start(): Promise<void>;
  stop(): Promise<void>;

  onEvent(handler: AdapterEventHandler): Unsubscribe;
  onMessage(handler: MessageHandler): Unsubscribe;
  sendGroupMessage(groupId: string, message: OutgoingMessage): Promise<SendMessageResult>;
  /**
   * Optional estimator returning how many platform sub-messages `sendGroupMessage` will emit for
   * `message` (defaults to 1 when omitted). The estimate MUST be an upper bound on actual
   * sub-messages delivered: `SendScheduler` reserves daily and passive-reply quota upfront from
   * this estimate, whereas `DailySendLedger.recordConfirmedSlots` can only reconcile unanticipated
   * extra deliveries after the fact (which may exceed the configured daily limit).
   */
  countOutboundSubMessages?(message: OutgoingMessage, groupId?: string): number;

  getSendPolicy?(groupId: string, context?: SendPolicyQueryContext): SendPolicy;
  fetchHistory?(groupId: string, options?: FetchHistoryOptions): Promise<ChatMessage[]>;
  getMemberInfo?(groupId: string, userId: string): Promise<GroupMemberInfo | null>;
  poke?(groupId: string, userId: string): Promise<void>;
  react?(groupId: string, messageId: string, emojiId: string): Promise<void>;
}
