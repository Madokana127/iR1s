import type { MoodAndEnergyConfig } from '../config/schema.js';
import type { Platform } from './events.js';

export type MoodBand = 'upbeat' | 'neutral' | 'reserved';
export type EnergyBand = 'high' | 'normal' | 'low';

/**
 * Fixed, enum-driven directive passed to the responder. It never carries free-form text, group
 * names, userIds or user message content, so it cannot inject instructions into prompts.
 */
export interface MoodDirective {
  readonly moodBand: MoodBand;
  readonly energyBand: EnergyBand;
  readonly maxMessages?: number;
  readonly maxMessageChars?: number;
}

export interface MoodAdjustment {
  readonly enabled: boolean;
  readonly moodLevel: number;
  readonly energyLevel: number;
  readonly consecutiveIgnoredCount: number;
  readonly moodBand: MoodBand;
  readonly energyBand: EnergyBand;
  readonly participationMultiplier: number;
  readonly directive?: MoodDirective;
}

export interface MoodClock {
  now(): number;
}

export interface GroupMoodTrackerOptions {
  readonly config: MoodAndEnergyConfig;
  readonly clock?: MoodClock;
  /** Configured per-turn reply limit used to tighten low-energy directives. */
  readonly maxReplyMessages?: number;
  /** Configured per-turn character limit used to tighten low-energy directives. */
  readonly maxReplyChars?: number;
}

export interface MoodInboundMessageOptions {
  readonly nowMs?: number;
  /** True when the message directly @-mentions or quotes the bot. */
  readonly directInteraction?: boolean;
  /**
   * True when a non-mention message is weakly addressed to / engaged with the bot (for example
   * a weak alias signal or a continuation candidate). Plain unrelated chatter must leave this
   * unset so it never clears a pending spontaneous reply observation window.
   */
  readonly engagedInteraction?: boolean;
  /** True for the bot's own or known-bot messages; ignored for mood accounting. */
  readonly isBot?: boolean;
  /** True for recalled messages; ignored for mood accounting. */
  readonly recalled?: boolean;
}

export interface MoodBotReplyOptions {
  readonly nowMs?: number;
  /** True for optional/proactive replies that are neither direct mentions nor continuations. */
  readonly isSpontaneous?: boolean;
}

export const MOOD_LEVEL_MIN = -1;
export const MOOD_LEVEL_MAX = 1;
export const ENERGY_LEVEL_MIN = 0;
export const ENERGY_LEVEL_MAX = 1;
export const MOOD_UPBEAT_THRESHOLD = 0.25;
export const MOOD_RESERVED_THRESHOLD = -0.2;
export const ENERGY_HIGH_THRESHOLD = 0.78;
export const ENERGY_LOW_THRESHOLD = 0.42;
export const PARTICIPATION_MULTIPLIER_MIN = 0.25;
export const PARTICIPATION_MULTIPLIER_MAX = 1.45;

export const MOOD_DIRECT_INTERACTION_BOOST = 0.22;
export const MOOD_ENGAGED_REPLY_BOOST = 0.15;
export const MOOD_RESPONSE_ENERGY_BOOST = 0.08;
export const MOOD_FREQUENCY_WINDOW_MS = 60_000;
export const MOOD_FREQUENCY_MEDIUM_COUNT = 3;
export const MOOD_FREQUENCY_HIGH_COUNT = 5;
export const MOOD_FREQUENCY_BOOST_MEDIUM = 0.05;
export const MOOD_FREQUENCY_BOOST_HIGH = 0.08;
export const MOOD_BOT_REPLY_ENERGY_COST = 0.05;
export const MOOD_IGNORED_COUNT_PENALTY = 0.15;
export const MOOD_IGNORED_ENERGY_PENALTY = 0.18;
export const MOOD_IGNORED_MOOD_PENALTY = 0.1;
export const MOOD_MULTIPLIER_MOOD_WEIGHT = 0.45;
export const MOOD_MULTIPLIER_ENERGY_WEIGHT = 0.5;
/** Elapsed time beyond this many half-lives snaps state back to the persona baseline. */
export const MOOD_SILENCE_RESET_HALF_LIVES = 2;
export const MOOD_MAX_INBOUND_TIMESTAMPS = 64;
export const MOOD_LOW_ENERGY_MESSAGE_RATIO = 0.5;
export const MOOD_LOW_ENERGY_CHARS_RATIO = 0.6;
export const MOOD_LOW_ENERGY_MIN_MESSAGE_CHARS = 40;

const DEFAULT_MAX_REPLY_MESSAGES = 4;
const DEFAULT_MAX_REPLY_CHARS = 200;

interface GroupMoodState {
  moodLevel: number;
  energyLevel: number;
  lastUpdatedAtMs: number;
  consecutiveIgnoredCount: number;
  recentInboundAtMs: number[];
  pendingSpontaneousBotReplyAtMs?: number;
}

const SYSTEM_MOOD_CLOCK: MoodClock = { now: () => Date.now() };

/** Scoped cache key that cannot collide when a groupId itself contains `:`. */
export function moodScopeKey(platform: Platform, groupId: string): string {
  return JSON.stringify([platform, groupId]);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const BAND_EPSILON = 1e-9;

function moodBandFor(moodLevel: number): MoodBand {
  if (moodLevel >= MOOD_UPBEAT_THRESHOLD - BAND_EPSILON) {
    return 'upbeat';
  }
  if (moodLevel <= MOOD_RESERVED_THRESHOLD + BAND_EPSILON) {
    return 'reserved';
  }
  return 'neutral';
}

function energyBandFor(energyLevel: number): EnergyBand {
  if (energyLevel >= ENERGY_HIGH_THRESHOLD - BAND_EPSILON) {
    return 'high';
  }
  if (energyLevel <= ENERGY_LOW_THRESHOLD + BAND_EPSILON) {
    return 'low';
  }
  return 'normal';
}

/**
 * Per-group short-term mood and energy state machine. Pure local rules, zero LLM calls and
 * no persistence: state decays exponentially back to the persona baseline over time.
 */
export class GroupMoodTracker {
  private readonly config: MoodAndEnergyConfig;
  private readonly clock: MoodClock;
  private readonly configuredMaxMessages: number;
  private readonly configuredMaxMessageChars: number;
  private readonly states = new Map<string, GroupMoodState>();

  constructor(options: GroupMoodTrackerOptions) {
    this.config = options.config;
    this.clock = options.clock ?? SYSTEM_MOOD_CLOCK;
    this.configuredMaxMessages = Math.max(
      1,
      Math.floor(options.maxReplyMessages ?? DEFAULT_MAX_REPLY_MESSAGES),
    );
    this.configuredMaxMessageChars = Math.max(
      1,
      Math.floor(options.maxReplyChars ?? DEFAULT_MAX_REPLY_CHARS),
    );
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  getGroupCount(): number {
    return this.states.size;
  }

  /**
   * Returns the current per-group adjustment (decayed to `nowMs`). When disabled it returns an
   * inert baseline result and never creates or mutates state.
   */
  evaluateMoodAdjustment(
    platform: Platform,
    groupId: string,
    nowMs: number = this.clock.now(),
  ): MoodAdjustment {
    if (!this.config.enabled) {
      return this.disabledAdjustment();
    }
    const state = this.getOrCreateState(platform, groupId, nowMs);
    this.refresh(state, nowMs);
    return this.toAdjustment(state);
  }

  /**
   * Records an eligible inbound message. Only non-bot, non-recalled human messages affect mood;
   * bot/recalled messages still apply time decay and pending-turn settlement.
   */
  recordInboundMessage(
    platform: Platform,
    groupId: string,
    options: MoodInboundMessageOptions = {},
  ): MoodAdjustment {
    if (!this.config.enabled) {
      return this.disabledAdjustment();
    }
    const nowMs = options.nowMs ?? this.clock.now();
    const state = this.getOrCreateState(platform, groupId, nowMs);
    this.refresh(state, nowMs);
    if (options.isBot === true || options.recalled === true) {
      return this.toAdjustment(state);
    }

    const pendingAtMs = state.pendingSpontaneousBotReplyAtMs;
    const withinEngagedWindow =
      pendingAtMs !== undefined && nowMs - pendingAtMs <= this.config.engagedWindowMs;

    state.recentInboundAtMs.push(nowMs);
    if (state.recentInboundAtMs.length > MOOD_MAX_INBOUND_TIMESTAMPS) {
      state.recentInboundAtMs.shift();
    }

    if (options.directInteraction === true) {
      delete state.pendingSpontaneousBotReplyAtMs;
      state.consecutiveIgnoredCount = 0;
      state.moodLevel = clamp(
        state.moodLevel + MOOD_DIRECT_INTERACTION_BOOST,
        MOOD_LEVEL_MIN,
        MOOD_LEVEL_MAX,
      );
      state.energyLevel = clamp(
        state.energyLevel + MOOD_RESPONSE_ENERGY_BOOST,
        ENERGY_LEVEL_MIN,
        ENERGY_LEVEL_MAX,
      );
    } else if (withinEngagedWindow && options.engagedInteraction === true) {
      delete state.pendingSpontaneousBotReplyAtMs;
      state.consecutiveIgnoredCount = 0;
      state.moodLevel = clamp(
        state.moodLevel + MOOD_ENGAGED_REPLY_BOOST,
        MOOD_LEVEL_MIN,
        MOOD_LEVEL_MAX,
      );
      state.energyLevel = clamp(
        state.energyLevel + MOOD_RESPONSE_ENERGY_BOOST,
        ENERGY_LEVEL_MIN,
        ENERGY_LEVEL_MAX,
      );
    }

    const recentCount = state.recentInboundAtMs.length;
    if (recentCount >= MOOD_FREQUENCY_HIGH_COUNT) {
      state.moodLevel = clamp(
        state.moodLevel + MOOD_FREQUENCY_BOOST_HIGH,
        MOOD_LEVEL_MIN,
        MOOD_LEVEL_MAX,
      );
    } else if (recentCount >= MOOD_FREQUENCY_MEDIUM_COUNT) {
      state.moodLevel = clamp(
        state.moodLevel + MOOD_FREQUENCY_BOOST_MEDIUM,
        MOOD_LEVEL_MIN,
        MOOD_LEVEL_MAX,
      );
    }

    return this.toAdjustment(state);
  }

  /**
   * Records an actually delivered bot reply: every reply spends a little energy. Spontaneous
   * (non-mention, non-continuation) replies also open an engagement observation window; an
   * earlier unanswered spontaneous reply is settled as ignored before opening a new window.
   */
  recordBotReply(
    platform: Platform,
    groupId: string,
    options: MoodBotReplyOptions = {},
  ): MoodAdjustment {
    if (!this.config.enabled) {
      return this.disabledAdjustment();
    }
    const nowMs = options.nowMs ?? this.clock.now();
    const state = this.getOrCreateState(platform, groupId, nowMs);
    this.refresh(state, nowMs);

    if (options.isSpontaneous === true) {
      if (state.pendingSpontaneousBotReplyAtMs !== undefined) {
        this.applyIgnoredPenalty(state);
      }
      state.pendingSpontaneousBotReplyAtMs = nowMs;
    }

    state.energyLevel = clamp(
      state.energyLevel - MOOD_BOT_REPLY_ENERGY_COST,
      ENERGY_LEVEL_MIN,
      ENERGY_LEVEL_MAX,
    );
    return this.toAdjustment(state);
  }

  /**
   * Deterministically settles a pending spontaneous turn as ignored. Settlement clears the pending
   * marker so timeout auto-settlement can never deduct the same turn twice; when nothing is
   * pending (for example after an automatic settlement) this is a no-op.
   */
  recordIgnoredBotTurn(
    platform: Platform,
    groupId: string,
    nowMs: number = this.clock.now(),
  ): MoodAdjustment {
    if (!this.config.enabled) {
      return this.disabledAdjustment();
    }
    const state = this.getOrCreateState(platform, groupId, nowMs);
    this.refresh(state, nowMs);
    if (state.pendingSpontaneousBotReplyAtMs !== undefined) {
      this.applyIgnoredPenalty(state);
      delete state.pendingSpontaneousBotReplyAtMs;
    }
    return this.toAdjustment(state);
  }

  resetGroup(platform: Platform, groupId: string): void {
    this.states.delete(moodScopeKey(platform, groupId));
  }

  clear(): void {
    this.states.clear();
  }

  private disabledAdjustment(): MoodAdjustment {
    const moodLevel = this.config.baselineMood;
    const energyLevel = this.config.baselineEnergy;
    return {
      enabled: false,
      moodLevel,
      energyLevel,
      consecutiveIgnoredCount: 0,
      moodBand: moodBandFor(moodLevel),
      energyBand: energyBandFor(energyLevel),
      participationMultiplier: 1,
    };
  }

  private getOrCreateState(platform: Platform, groupId: string, nowMs: number): GroupMoodState {
    const key = moodScopeKey(platform, groupId);
    const existing = this.states.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const maxGroups = Math.max(1, this.config.maxGroups);
    if (this.states.size >= maxGroups) {
      let oldestKey: string | undefined;
      let oldestAtMs = Number.POSITIVE_INFINITY;
      for (const [candidateKey, candidateState] of this.states) {
        if (candidateState.lastUpdatedAtMs < oldestAtMs) {
          oldestAtMs = candidateState.lastUpdatedAtMs;
          oldestKey = candidateKey;
        }
      }
      if (oldestKey !== undefined) {
        this.states.delete(oldestKey);
      }
    }
    const state: GroupMoodState = {
      moodLevel: this.config.baselineMood,
      energyLevel: this.config.baselineEnergy,
      lastUpdatedAtMs: nowMs,
      consecutiveIgnoredCount: 0,
      recentInboundAtMs: [],
    };
    this.states.set(key, state);
    return state;
  }

  private refresh(state: GroupMoodState, nowMs: number): void {
    const elapsedMs = Math.max(0, nowMs - state.lastUpdatedAtMs);
    const halfLifeMs = Math.max(1, this.config.halfLifeMs);
    if (elapsedMs >= halfLifeMs * MOOD_SILENCE_RESET_HALF_LIVES) {
      // Long silence fully restores the persona baseline and clears transient markers.
      state.moodLevel = this.config.baselineMood;
      state.energyLevel = this.config.baselineEnergy;
      state.consecutiveIgnoredCount = 0;
      delete state.pendingSpontaneousBotReplyAtMs;
      state.recentInboundAtMs.length = 0;
    } else if (elapsedMs > 0) {
      const decay = Math.pow(0.5, elapsedMs / halfLifeMs);
      state.moodLevel =
        this.config.baselineMood + (state.moodLevel - this.config.baselineMood) * decay;
      state.energyLevel =
        this.config.baselineEnergy + (state.energyLevel - this.config.baselineEnergy) * decay;
      if (Math.abs(state.moodLevel - this.config.baselineMood) < 1e-12) {
        state.moodLevel = this.config.baselineMood;
      }
      if (Math.abs(state.energyLevel - this.config.baselineEnergy) < 1e-12) {
        state.energyLevel = this.config.baselineEnergy;
      }
    }
    if (nowMs > state.lastUpdatedAtMs) {
      state.lastUpdatedAtMs = nowMs;
    }
    this.pruneInboundTimestamps(state, nowMs);
    this.settlePendingIfDue(state, nowMs);
  }

  private pruneInboundTimestamps(state: GroupMoodState, nowMs: number): void {
    const cutoffMs = nowMs - MOOD_FREQUENCY_WINDOW_MS;
    if (state.recentInboundAtMs.length === 0) {
      return;
    }
    state.recentInboundAtMs = state.recentInboundAtMs.filter((timestamp) => timestamp >= cutoffMs);
  }

  private settlePendingIfDue(state: GroupMoodState, nowMs: number): void {
    const pendingAtMs = state.pendingSpontaneousBotReplyAtMs;
    if (pendingAtMs === undefined) {
      return;
    }
    if (nowMs - pendingAtMs >= this.config.engagedWindowMs) {
      this.applyIgnoredPenalty(state);
      delete state.pendingSpontaneousBotReplyAtMs;
    }
  }

  private applyIgnoredPenalty(state: GroupMoodState): void {
    state.consecutiveIgnoredCount += 1;
    state.energyLevel = clamp(
      state.energyLevel - MOOD_IGNORED_ENERGY_PENALTY,
      ENERGY_LEVEL_MIN,
      ENERGY_LEVEL_MAX,
    );
    state.moodLevel = clamp(
      state.moodLevel - MOOD_IGNORED_MOOD_PENALTY,
      MOOD_LEVEL_MIN,
      MOOD_LEVEL_MAX,
    );
  }

  private toAdjustment(state: GroupMoodState): MoodAdjustment {
    const moodBand = moodBandFor(state.moodLevel);
    const energyBand = energyBandFor(state.energyLevel);
    const baselineMood = this.config.baselineMood;
    const baselineEnergy = this.config.baselineEnergy;
    const atBaseline =
      state.moodLevel === baselineMood &&
      state.energyLevel === baselineEnergy &&
      state.consecutiveIgnoredCount === 0;
    const participationMultiplier = atBaseline
      ? 1
      : clamp(
          1 +
            MOOD_MULTIPLIER_MOOD_WEIGHT * (state.moodLevel - baselineMood) +
            MOOD_MULTIPLIER_ENERGY_WEIGHT * (state.energyLevel - baselineEnergy) -
            MOOD_IGNORED_COUNT_PENALTY * state.consecutiveIgnoredCount,
          PARTICIPATION_MULTIPLIER_MIN,
          PARTICIPATION_MULTIPLIER_MAX,
        );

    let directive: MoodDirective | undefined;
    if (!atBaseline) {
      if (energyBand === 'low' || moodBand === 'reserved') {
        directive = {
          moodBand,
          energyBand,
          maxMessages: Math.max(
            1,
            Math.min(
              this.configuredMaxMessages,
              Math.floor(this.configuredMaxMessages * MOOD_LOW_ENERGY_MESSAGE_RATIO),
            ),
          ),
          maxMessageChars: Math.min(
            this.configuredMaxMessageChars,
            Math.max(
              MOOD_LOW_ENERGY_MIN_MESSAGE_CHARS,
              Math.round(this.configuredMaxMessageChars * MOOD_LOW_ENERGY_CHARS_RATIO),
            ),
          ),
        };
      } else if (moodBand === 'upbeat' || energyBand === 'high') {
        directive = { moodBand, energyBand };
      }
    }

    return {
      enabled: true,
      moodLevel: state.moodLevel,
      energyLevel: state.energyLevel,
      consecutiveIgnoredCount: state.consecutiveIgnoredCount,
      moodBand,
      energyBand,
      participationMultiplier,
      ...(directive !== undefined ? { directive } : {}),
    };
  }
}
