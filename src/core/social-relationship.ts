import type { SocialRelationshipsConfig } from '../config/index.js';
import type { MemberRelationshipRecord, Store } from '../store/index.js';
import type { Platform } from './events.js';

export type FamiliarityTier = 'stranger' | 'familiar' | 'close';
export type RelationshipTier = 'familiar' | 'close';

/**
 * Fixed, enum-driven relationship directive passed to the responder. It never carries
 * nicknames, userIds or raw topic text, so it cannot inject instructions into prompts.
 */
export interface RelationshipDirective {
  readonly tier: RelationshipTier;
  readonly sharedTopicsCount?: number;
}

export interface RelationshipClock {
  now(): number;
}

export interface SocialRelationshipServiceOptions {
  readonly config: SocialRelationshipsConfig;
  readonly store: Store;
  readonly clock?: RelationshipClock;
  readonly selfUserId?: string | (() => string);
  readonly knownBotIds?: readonly string[] | (() => readonly string[]);
}

export interface RecordHumanInteractionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  /** Direct @-mention or quote-reply to the bot. */
  readonly directInteraction?: boolean;
  /** Weak alias or continuation signal addressed to the bot. */
  readonly weakInteraction?: boolean;
  /** The triggering message matched the persona's shared interest topics. */
  readonly sharedTopicMatched?: boolean;
  /** True when the sender is a known bot (ignored for relationships). */
  readonly isBot?: boolean;
  readonly nowMs?: number;
}

export interface RecordBotInteractionParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly targetUserId: string;
  /** The trigger message matched the persona's shared interest topics. */
  readonly sharedTopicMatched?: boolean;
  /**
   * Whether this call should increment `sharedTopicsCount`. Pass false when the same
   * triggering message already counted the shared topic on the inbound side.
   */
  readonly countSharedTopic?: boolean;
  /** True when the target user is a known bot (ignored for relationships). */
  readonly isBot?: boolean;
  readonly nowMs?: number;
}

export interface GetRelationshipDirectiveParams {
  readonly platform: Platform;
  readonly groupId: string;
  readonly userId: string;
  readonly nowMs?: number;
}

export const RELATIONSHIP_DIRECT_INTERACTION_BASE = 0.08;
export const RELATIONSHIP_DIRECT_INTERACTION_BIDIRECTIONAL_BONUS = 0.04;
export const RELATIONSHIP_WEAK_INTERACTION_BASE = 0.04;
export const RELATIONSHIP_INBOUND_SHARED_TOPIC_BONUS = 0.06;
export const RELATIONSHIP_OUTBOUND_BIDIRECTIONAL_BASE = 0.08;
export const RELATIONSHIP_OUTBOUND_UNIDIRECTIONAL_BASE = 0.04;
export const RELATIONSHIP_OUTBOUND_SHARED_TOPIC_BONUS = 0.05;
export const RELATIONSHIP_DECAY_ZERO_THRESHOLD = 1e-6;

const SYSTEM_RELATIONSHIP_CLOCK: RelationshipClock = { now: () => Date.now() };

function clampScore(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Applies exponential half-life decay to a stored familiarity score at `nowMs`. */
export function computeEffectiveFamiliarity(
  familiarityScore: number,
  lastInteractionAt: number,
  nowMs: number,
  decayHalfLifeMs: number,
): number {
  if (!Number.isFinite(familiarityScore) || familiarityScore <= 0) {
    return 0;
  }
  const halfLifeMs = Number.isFinite(decayHalfLifeMs) && decayHalfLifeMs > 0 ? decayHalfLifeMs : 1;
  const elapsedMs = Math.max(0, nowMs - lastInteractionAt);
  const decayed = familiarityScore * Math.pow(0.5, elapsedMs / halfLifeMs);
  if (!Number.isFinite(decayed) || decayed < RELATIONSHIP_DECAY_ZERO_THRESHOLD) {
    return 0;
  }
  return clampScore(decayed);
}

export function familiarityTierForScore(
  score: number,
  config: Pick<SocialRelationshipsConfig, 'familiarThreshold' | 'closeThreshold'>,
): FamiliarityTier {
  if (score >= config.closeThreshold) {
    return 'close';
  }
  if (score >= config.familiarThreshold) {
    return 'familiar';
  }
  return 'stranger';
}

/**
 * Pure local social relationship scoring service: zero LLM calls. Tracks bidirectional
 * interactions, shared interest topics and time decay per (platform, groupId, userId).
 */
export class SocialRelationshipService {
  private readonly config: SocialRelationshipsConfig;
  private readonly store: Store;
  private readonly clock: RelationshipClock;
  private readonly selfUserIdSource: string | (() => string) | undefined;
  private readonly knownBotIdsSource: readonly string[] | (() => readonly string[]) | undefined;

  constructor(options: SocialRelationshipServiceOptions) {
    this.config = options.config;
    this.store = options.store;
    this.clock = options.clock ?? SYSTEM_RELATIONSHIP_CLOCK;
    this.selfUserIdSource = options.selfUserId;
    this.knownBotIdsSource = options.knownBotIds;
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  /** Records a human-to-bot interaction (direct/weak/interest) and returns the updated row. */
  recordHumanToBotInteraction(
    params: RecordHumanInteractionParams,
  ): Promise<MemberRelationshipRecord | null> {
    return this.runIfEnabled(async () => {
      if (!this.hasInteractionTrigger(params)) {
        return null;
      }
      if (this.isExcludedUser(params.userId, params.isBot)) {
        return null;
      }
      if (await this.isOptedOut(params.platform, params.groupId, params.userId)) {
        return null;
      }
      if (
        this.store.upsertMemberRelationship === undefined ||
        this.store.getMemberRelationship === undefined
      ) {
        return null;
      }
      const nowMs = params.nowMs ?? this.clock.now();
      const existing = await this.store.getMemberRelationship({
        platform: params.platform,
        groupId: params.groupId,
        userId: params.userId,
      });
      const decayed = existing === null ? 0 : this.effectiveFamiliarity(existing, nowMs);

      let delta = 0;
      if (params.directInteraction === true) {
        delta += RELATIONSHIP_DIRECT_INTERACTION_BASE;
        if (existing !== null && existing.outboundInteractionCount > 0) {
          delta += RELATIONSHIP_DIRECT_INTERACTION_BIDIRECTIONAL_BONUS;
        }
      } else if (params.weakInteraction === true) {
        delta += RELATIONSHIP_WEAK_INTERACTION_BASE;
      }
      let sharedTopicsCount = existing?.sharedTopicsCount ?? 0;
      if (params.sharedTopicMatched === true) {
        sharedTopicsCount += 1;
        delta += RELATIONSHIP_INBOUND_SHARED_TOPIC_BONUS;
      }

      return this.store.upsertMemberRelationship({
        platform: params.platform,
        groupId: params.groupId,
        userId: params.userId,
        familiarityScore: clampScore(decayed + delta),
        inboundInteractionCount: (existing?.inboundInteractionCount ?? 0) + 1,
        outboundInteractionCount: existing?.outboundInteractionCount ?? 0,
        sharedTopicsCount,
        lastInteractionAt: Math.max(existing?.lastInteractionAt ?? 0, nowMs),
        updatedAt: Math.max(existing?.updatedAt ?? 0, nowMs),
      });
    });
  }

  /** Records a confirmed bot-to-human reply and returns the updated row. */
  recordBotToHumanInteraction(
    params: RecordBotInteractionParams,
  ): Promise<MemberRelationshipRecord | null> {
    return this.runIfEnabled(async () => {
      if (this.isExcludedUser(params.targetUserId, params.isBot)) {
        return null;
      }
      if (await this.isOptedOut(params.platform, params.groupId, params.targetUserId)) {
        return null;
      }
      if (
        this.store.upsertMemberRelationship === undefined ||
        this.store.getMemberRelationship === undefined
      ) {
        return null;
      }
      const nowMs = params.nowMs ?? this.clock.now();
      const existing = await this.store.getMemberRelationship({
        platform: params.platform,
        groupId: params.groupId,
        userId: params.targetUserId,
      });
      const decayed = existing === null ? 0 : this.effectiveFamiliarity(existing, nowMs);

      let delta =
        existing !== null && existing.inboundInteractionCount > 0
          ? RELATIONSHIP_OUTBOUND_BIDIRECTIONAL_BASE
          : RELATIONSHIP_OUTBOUND_UNIDIRECTIONAL_BASE;
      let sharedTopicsCount = existing?.sharedTopicsCount ?? 0;
      if (params.sharedTopicMatched === true) {
        delta += RELATIONSHIP_OUTBOUND_SHARED_TOPIC_BONUS;
        if (params.countSharedTopic !== false) {
          sharedTopicsCount += 1;
        }
      }

      return this.store.upsertMemberRelationship({
        platform: params.platform,
        groupId: params.groupId,
        userId: params.targetUserId,
        familiarityScore: clampScore(decayed + delta),
        inboundInteractionCount: existing?.inboundInteractionCount ?? 0,
        outboundInteractionCount: (existing?.outboundInteractionCount ?? 0) + 1,
        sharedTopicsCount,
        lastInteractionAt: Math.max(existing?.lastInteractionAt ?? 0, nowMs),
        updatedAt: Math.max(existing?.updatedAt ?? 0, nowMs),
      });
    });
  }

  /** Alias used by session wiring for human-to-bot interactions. */
  recordInboundInteraction(
    params: RecordHumanInteractionParams,
  ): Promise<MemberRelationshipRecord | null> {
    return this.recordHumanToBotInteraction(params);
  }

  /** Alias used by session wiring for confirmed bot replies. */
  recordOutboundReply(
    params: RecordBotInteractionParams,
  ): Promise<MemberRelationshipRecord | null> {
    return this.recordBotToHumanInteraction(params);
  }

  /**
   * Returns the fixed-enum responder directive for a member, or undefined for strangers,
   * opted-out members, bots, self, disabled config, or errors.
   */
  async getRelationshipDirective(
    params: GetRelationshipDirectiveParams,
  ): Promise<RelationshipDirective | undefined> {
    if (!this.config.enabled) {
      return undefined;
    }
    if (typeof params.userId !== 'string' || params.userId.length === 0) {
      return undefined;
    }
    if (this.isExcludedUser(params.userId)) {
      return undefined;
    }
    if (await this.isOptedOut(params.platform, params.groupId, params.userId)) {
      return undefined;
    }
    if (this.store.getMemberRelationship === undefined) {
      return undefined;
    }
    const nowMs = params.nowMs ?? this.clock.now();
    const record = await this.store.getMemberRelationship({
      platform: params.platform,
      groupId: params.groupId,
      userId: params.userId,
    });
    if (record === null) {
      return undefined;
    }
    const score = this.effectiveFamiliarity(record, nowMs);
    const tier = familiarityTierForScore(score, this.config);
    if (tier === 'stranger') {
      return undefined;
    }
    return { tier, sharedTopicsCount: record.sharedTopicsCount };
  }

  /** Effective decayed familiarity of one stored record at `nowMs`. */
  effectiveFamiliarity(
    record: Pick<MemberRelationshipRecord, 'familiarityScore' | 'lastInteractionAt'>,
    nowMs: number = this.clock.now(),
  ): number {
    return computeEffectiveFamiliarity(
      record.familiarityScore,
      record.lastInteractionAt,
      nowMs,
      this.config.decayHalfLifeMs,
    );
  }

  private hasInteractionTrigger(params: RecordHumanInteractionParams): boolean {
    if (typeof params.userId !== 'string' || params.userId.length === 0) {
      return false;
    }
    return (
      params.directInteraction === true ||
      params.weakInteraction === true ||
      params.sharedTopicMatched === true
    );
  }

  private isExcludedUser(userId: string | undefined, isBot?: boolean): boolean {
    if (typeof userId !== 'string' || userId.length === 0) {
      return true;
    }
    if (isBot === true) {
      return true;
    }
    const selfUserId =
      typeof this.selfUserIdSource === 'function' ? this.selfUserIdSource() : this.selfUserIdSource;
    if (selfUserId !== undefined && userId === selfUserId) {
      return true;
    }
    const knownBotIds =
      typeof this.knownBotIdsSource === 'function'
        ? this.knownBotIdsSource()
        : (this.knownBotIdsSource ?? []);
    return knownBotIds.includes(userId);
  }

  /** Fails closed: a throwing opt-out lookup skips tracking instead of risking a write. */
  private async isOptedOut(platform: Platform, groupId: string, userId: string): Promise<boolean> {
    if (this.store.isMemoryOptedOut === undefined) {
      return false;
    }
    try {
      return await this.store.isMemoryOptedOut({ platform, groupId, userId });
    } catch {
      return true;
    }
  }

  private async runIfEnabled<T>(fn: () => Promise<T>): Promise<T | null> {
    if (!this.config.enabled) {
      return null;
    }
    return fn();
  }
}
