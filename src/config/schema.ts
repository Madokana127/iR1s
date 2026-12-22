import net from 'node:net';
import { z } from 'zod';
import {
  DEFAULT_QQBOT_EVENT_TOKEN_TTL_MS,
  DEFAULT_QQBOT_INBOUND_MAX_ATTACHMENTS,
  DEFAULT_QQBOT_INBOUND_MAX_CONTENT_LENGTH,
  DEFAULT_QQBOT_INBOUND_MAX_FACE_EXT_JSON_BYTES,
  DEFAULT_QQBOT_INBOUND_MAX_MSG_ELEMENTS,
  DEFAULT_QQBOT_MAX_EVENT_REPLIES,
  DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE,
  DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY,
  DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE,
  QQBOT_INTENT_GROUP_AND_C2C_EVENT,
} from '../adapters/qqbot/constants.js';
import { SIM_NICK_USER_ID_PREFIX } from '../adapters/sim/parser.js';
import { APP_SLUG, normalizeEnvProviderKey } from './constants.js';
import { scrubSecrets } from './redact.js';

export const LlmProviderKindSchema = z.enum(['openai', 'anthropic', 'systemone']);
export type LlmProviderKind = z.infer<typeof LlmProviderKindSchema>;

export const OpenAiMaxTokensParamSchema = z.enum(['max_tokens', 'max_completion_tokens']);
export type OpenAiMaxTokensParam = z.infer<typeof OpenAiMaxTokensParamSchema>;

export const OpenAiInstructionRoleSchema = z.enum(['system', 'developer']);
export type OpenAiInstructionRole = z.infer<typeof OpenAiInstructionRoleSchema>;

export const LlmProtocolModeSchema = z.enum(['tools', 'json']);
export type LlmProtocolMode = z.infer<typeof LlmProtocolModeSchema>;
export const DEFAULT_LLM_PROTOCOL_MODE: LlmProtocolMode = 'tools';

export const AdapterKindSchema = z.enum(['sim', 'qqbot']);
export type AdapterKind = z.infer<typeof AdapterKindSchema>;
export const DEFAULT_ADAPTER_KIND: AdapterKind = 'sim';

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const LlmProviderInputSchema = z
  .strictObject({
    name: z.string().trim().min(1, 'Provider name must not be empty'),
    kind: LlmProviderKindSchema,
    baseUrl: z.url({ protocol: /^https?$/, error: 'Must be a valid HTTP or HTTPS URL' }),
    apiKey: z.string().trim().min(1, 'apiKey must not be empty').optional(),
    apiKeyEnv: z
      .string()
      .trim()
      .regex(ENV_VAR_NAME_PATTERN, 'apiKeyEnv must be a valid environment variable name')
      .optional(),
    headers: z
      .record(z.string().trim().min(1, 'Header name must not be empty'), z.string())
      .optional(),
    maxTokensParam: OpenAiMaxTokensParamSchema.optional(),
    instructionRole: OpenAiInstructionRoleSchema.optional(),
    protocolMode: LlmProtocolModeSchema.optional(),
  })
  .superRefine((provider, ctx) => {
    if (provider.headers === undefined) {
      return;
    }
    const seen = new Map<string, string>();
    for (const key of Object.keys(provider.headers)) {
      const lower = key.toLowerCase();
      const first = seen.get(lower);
      if (first !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['headers'],
          message: `Duplicate header name ignoring case: "${first}" and "${key}"`,
        });
      } else {
        seen.set(lower, key);
      }
    }
  });

export const DEFAULT_LLM_CONTEXT_WINDOW = 16_384;
export const DEFAULT_LLM_MAX_OUTPUT_TOKENS = 1_024;
export const MIN_LLM_INPUT_BUDGET_TOKENS = 512;
export const MAX_LLM_CONTEXT_WINDOW = 10_000_000;
export const MAX_SAFE_TIMER_MS = 2_147_483_647;
export const MIN_FIXED_REPLY_COOLDOWN_MS = 1_000;
export const DEFAULT_INPUT_RESERVE_MULTIPLIER = 1.25;

export const LlmSlotSchema = z
  .strictObject({
    provider: z.string().trim().min(1, 'Slot provider name must not be empty'),
    model: z.string().trim().min(1, 'Slot model name must not be empty'),
    contextWindow: z
      .number()
      .int()
      .min(1024)
      .max(MAX_LLM_CONTEXT_WINDOW)
      .default(DEFAULT_LLM_CONTEXT_WINDOW),
    maxOutputTokens: z
      .number()
      .int()
      .min(1)
      .max(MAX_LLM_CONTEXT_WINDOW)
      .default(DEFAULT_LLM_MAX_OUTPUT_TOKENS),
    maxTokensParam: OpenAiMaxTokensParamSchema.optional(),
    instructionRole: OpenAiInstructionRoleSchema.optional(),
    protocolMode: LlmProtocolModeSchema.optional(),
  })
  .superRefine((slot, ctx) => {
    if (slot.maxOutputTokens >= slot.contextWindow) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxOutputTokens'],
        message: 'maxOutputTokens must be strictly less than contextWindow',
      });
    } else if (slot.contextWindow - slot.maxOutputTokens < MIN_LLM_INPUT_BUDGET_TOKENS) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxOutputTokens'],
        message: `contextWindow - maxOutputTokens must be at least ${MIN_LLM_INPUT_BUDGET_TOKENS} tokens`,
      });
    }
  });

export const LlmSlotsSchema = z.strictObject({
  chat: LlmSlotSchema,
  vision: LlmSlotSchema,
  gate: LlmSlotSchema.optional(),
  translate: LlmSlotSchema.optional(),
  memory: LlmSlotSchema.optional(),
  embedding: LlmSlotSchema.optional(),
});

export const StoreConfigInputSchema = z.strictObject({
  dataDir: z.string().trim().min(1, 'dataDir must not be empty').nullable().optional(),
});

export const GroupsConfigSchema = z.strictObject({
  allowlist: z.array(z.string().trim().min(1, 'Group ID must not be empty')).default([]),
});

export const LoggingLevelSchema = z.enum(['debug', 'info', 'warn', 'error']);
export const LoggingFormatSchema = z.enum(['pretty', 'json']);
export const LoggingTimestampSchema = z.enum(['time', 'relative', 'off']);
export type LoggingTimestampMode = z.infer<typeof LoggingTimestampSchema>;

export const LoggingConfigSchema = z.strictObject({
  level: LoggingLevelSchema.default('info'),
  format: LoggingFormatSchema.default('pretty'),
  timestamp: LoggingTimestampSchema.default('time'),
});

export const PersonaConfigInputSchema = z.strictObject({
  file: z.string().trim().min(1, 'persona.file must not be empty').nullable().optional(),
});

export const BehaviorActivitySchema = z.enum(['quiet', 'normal', 'lively']);
export type BehaviorActivity = z.infer<typeof BehaviorActivitySchema>;

export const DEFAULT_QUIET_TIER = {
  allowNonMention: true,
  baseProbability: 0.015,
  debounceMs: 2500,
  maxCoalesceMs: 5000,
} as const;

export const DEFAULT_NORMAL_TIER = {
  allowNonMention: true,
  baseProbability: 0.14,
  debounceMs: 4500,
  maxCoalesceMs: 9000,
} as const;

export const DEFAULT_LIVELY_TIER = {
  allowNonMention: true,
  baseProbability: 0.28,
  debounceMs: 6000,
  maxCoalesceMs: 12_000,
} as const;

function createTierSchema(defaults: {
  allowNonMention: boolean;
  baseProbability: number;
  debounceMs: number;
  maxCoalesceMs: number;
}) {
  return z
    .strictObject({
      allowNonMention: z.boolean().default(defaults.allowNonMention),
      baseProbability: z.number().min(0).max(1).default(defaults.baseProbability),
      debounceMs: z.number().int().min(0).max(MAX_SAFE_TIMER_MS).default(defaults.debounceMs),
      maxCoalesceMs: z.number().int().min(0).max(MAX_SAFE_TIMER_MS).default(defaults.maxCoalesceMs),
    })
    .superRefine((tier, ctx) => {
      if (tier.maxCoalesceMs < tier.debounceMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['maxCoalesceMs'],
          message: 'maxCoalesceMs must be >= debounceMs',
        });
      }
    });
}

export const ActivityTierConfigSchema = z
  .strictObject({
    allowNonMention: z.boolean().default(true),
    baseProbability: z.number().min(0).max(1),
    debounceMs: z.number().int().min(0).max(MAX_SAFE_TIMER_MS),
    maxCoalesceMs: z.number().int().min(0).max(MAX_SAFE_TIMER_MS),
  })
  .superRefine((tier, ctx) => {
    if (tier.maxCoalesceMs < tier.debounceMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxCoalesceMs'],
        message: 'maxCoalesceMs must be >= debounceMs',
      });
    }
  });
export type ActivityTierConfig = z.infer<typeof ActivityTierConfigSchema>;

export const BehaviorTiersInputSchema = z
  .strictObject({
    quiet: createTierSchema(DEFAULT_QUIET_TIER).default(DEFAULT_QUIET_TIER),
    normal: createTierSchema(DEFAULT_NORMAL_TIER).default(DEFAULT_NORMAL_TIER),
    lively: createTierSchema(DEFAULT_LIVELY_TIER).default(DEFAULT_LIVELY_TIER),
  })
  .default({
    quiet: DEFAULT_QUIET_TIER,
    normal: DEFAULT_NORMAL_TIER,
    lively: DEFAULT_LIVELY_TIER,
  });

function boundedIntSchema(options: {
  label: string;
  min: number;
  max: number;
  defaultValue: number;
  unitHint: string;
}) {
  const { label, min, max, defaultValue, unitHint } = options;
  const minMessage =
    min <= 0
      ? `${label}必须为 >= ${min} 的整数（${unitHint}，不支持负数）`
      : `${label}必须为 >= ${min} 的整数（${unitHint}，不支持 0 或负数）`;
  return z
    .number({ error: `${label}必须为有限整数（${unitHint}）` })
    .refine(Number.isFinite, `${label}必须为有限整数（不允许 NaN/Infinity）`)
    .int(`${label}必须为整数（不允许小数）`)
    .min(min, minMessage)
    .max(max, `${label}不能超过 ${max}`)
    .default(defaultValue);
}

function optionalNullableBoundedIntSchema(options: {
  label: string;
  min: number;
  max: number;
  unitHint: string;
}) {
  const { label, min, max, unitHint } = options;
  return z
    .number({ error: `${label}必须为有限整数或 null（${unitHint}）` })
    .refine(Number.isFinite, `${label}必须为有限整数（不允许 NaN/Infinity）`)
    .int(`${label}必须为整数（不允许小数）`)
    .min(
      min,
      `${label}必须为 >= ${min} 的整数（${unitHint}，不支持 0 或负数；如需关闭请设为 null 或省略）`,
    )
    .max(max, `${label}不能超过 ${max}`)
    .nullable()
    .default(null);
}

export const DEFAULT_MENTION_QUOTA = {
  windowMs: 60_000,
  perUser: 60,
  perGroup: 1800,
  global: 24_000,
} as const;

export const DEFAULT_BOT_MENTION_QUOTA = {
  windowMs: 60_000,
  perUser: 30,
  perGroup: 900,
  global: 12_000,
} as const;

export const MAX_MENTION_QUOTA_RATE_PER_MINUTE = {
  perUser: 120,
  perGroup: 3600,
  global: 48_000,
} as const;

function createMentionQuotaSchema(
  prefix: string,
  defaults: {
    readonly windowMs: number;
    readonly perUser: number;
    readonly perGroup: number;
    readonly global: number;
  },
) {
  return z
    .strictObject({
      windowMs: boundedIntSchema({
        label: `${prefix}.windowMs`,
        min: 1000,
        max: MAX_SAFE_TIMER_MS,
        defaultValue: defaults.windowMs,
        unitHint: '毫秒',
      }),
      perUser: boundedIntSchema({
        label: `${prefix}.perUser`,
        min: 1,
        max: 1_000_000_000,
        defaultValue: defaults.perUser,
        unitHint: '次/窗口',
      }),
      perGroup: boundedIntSchema({
        label: `${prefix}.perGroup`,
        min: 1,
        max: 1_000_000_000,
        defaultValue: defaults.perGroup,
        unitHint: '次/窗口',
      }),
      global: boundedIntSchema({
        label: `${prefix}.global`,
        min: 1,
        max: 1_000_000_000,
        defaultValue: defaults.global,
        unitHint: '次/窗口',
      }),
    })
    .superRefine((quota, ctx) => {
      if (quota.perUser * 60_000 > MAX_MENTION_QUOTA_RATE_PER_MINUTE.perUser * quota.windowMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['perUser'],
          message: `${prefix}.perUser (${quota.perUser} 次/${quota.windowMs}ms) 折算每分钟速率超过上限 ${MAX_MENTION_QUOTA_RATE_PER_MINUTE.perUser} 次/分钟`,
        });
      }
      if (quota.perGroup * 60_000 > MAX_MENTION_QUOTA_RATE_PER_MINUTE.perGroup * quota.windowMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['perGroup'],
          message: `${prefix}.perGroup (${quota.perGroup} 次/${quota.windowMs}ms) 折算每分钟速率超过上限 ${MAX_MENTION_QUOTA_RATE_PER_MINUTE.perGroup} 次/分钟`,
        });
      }
      if (quota.global * 60_000 > MAX_MENTION_QUOTA_RATE_PER_MINUTE.global * quota.windowMs) {
        ctx.addIssue({
          code: 'custom',
          path: ['global'],
          message: `${prefix}.global (${quota.global} 次/${quota.windowMs}ms) 折算每分钟速率超过上限 ${MAX_MENTION_QUOTA_RATE_PER_MINUTE.global} 次/分钟`,
        });
      }
    })
    .default({ ...defaults });
}

export const BehaviorMentionQuotaSchema = createMentionQuotaSchema(
  'behavior.mentionQuota',
  DEFAULT_MENTION_QUOTA,
);
export type BehaviorMentionQuotaConfig = z.infer<typeof BehaviorMentionQuotaSchema>;

export const BehaviorBotMentionQuotaSchema = createMentionQuotaSchema(
  'behavior.botMentionQuota',
  DEFAULT_BOT_MENTION_QUOTA,
);
export type BehaviorBotMentionQuotaConfig = z.infer<typeof BehaviorBotMentionQuotaSchema>;

export const DEFAULT_SPEAKER_REPLY_LOOP_BREAKER = {
  enabled: false,
  windowMs: 180_000,
  maxReplies: 3,
  exemptHumanMentions: true,
} as const;

export const SpeakerReplyLoopBreakerSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_SPEAKER_REPLY_LOOP_BREAKER.enabled),
    windowMs: boundedIntSchema({
      label: 'behavior.speakerReplyLoopBreaker.windowMs',
      min: 1000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_SPEAKER_REPLY_LOOP_BREAKER.windowMs,
      unitHint: '毫秒',
    }),
    maxReplies: boundedIntSchema({
      label: 'behavior.speakerReplyLoopBreaker.maxReplies',
      min: 1,
      max: 100,
      defaultValue: DEFAULT_SPEAKER_REPLY_LOOP_BREAKER.maxReplies,
      unitHint: '次/窗口',
    }),
    exemptHumanMentions: z
      .boolean()
      .default(DEFAULT_SPEAKER_REPLY_LOOP_BREAKER.exemptHumanMentions),
  })
  .default({ ...DEFAULT_SPEAKER_REPLY_LOOP_BREAKER });
export type SpeakerReplyLoopBreakerConfig = z.infer<typeof SpeakerReplyLoopBreakerSchema>;

export const DEFAULT_POST_RESPONSE_INTENT_RETENTION = {
  correction: 1,
  supplement: 0.7,
  agreement: 0.3,
} as const;

export const PostResponseIntentRetentionSchema = z
  .strictObject({
    correction: z.number().min(0).max(1).default(DEFAULT_POST_RESPONSE_INTENT_RETENTION.correction),
    supplement: z.number().min(0).max(1).default(DEFAULT_POST_RESPONSE_INTENT_RETENTION.supplement),
    agreement: z.number().min(0).max(1).default(DEFAULT_POST_RESPONSE_INTENT_RETENTION.agreement),
  })
  .default({ ...DEFAULT_POST_RESPONSE_INTENT_RETENTION });
export type PostResponseIntentRetentionConfig = z.infer<typeof PostResponseIntentRetentionSchema>;

export const DEFAULT_PERSONA_PARTICIPATION = {
  enabled: false,
  interestBoost: 0.5,
  maxInterestMultiplier: 2,
  speechShareWindowMs: 300_000,
  speechShareThreshold: 0.35,
  minSpeechShareFactor: 0.2,
} as const;

export const PersonaParticipationSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_PERSONA_PARTICIPATION.enabled),
    interestBoost: z.number().min(0).max(2).default(DEFAULT_PERSONA_PARTICIPATION.interestBoost),
    maxInterestMultiplier: z
      .number()
      .min(1)
      .max(5)
      .default(DEFAULT_PERSONA_PARTICIPATION.maxInterestMultiplier),
    speechShareWindowMs: boundedIntSchema({
      label: 'behavior.personaParticipation.speechShareWindowMs',
      min: 10_000,
      max: 1_800_000,
      defaultValue: DEFAULT_PERSONA_PARTICIPATION.speechShareWindowMs,
      unitHint: '毫秒',
    }),
    speechShareThreshold: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_PERSONA_PARTICIPATION.speechShareThreshold),
    minSpeechShareFactor: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_PERSONA_PARTICIPATION.minSpeechShareFactor),
  })
  .default({ ...DEFAULT_PERSONA_PARTICIPATION });
export type PersonaParticipationConfig = z.infer<typeof PersonaParticipationSchema>;

export const DEFAULT_CONVERSATION_CONTINUATION = {
  enabled: false,
  ttlMs: 120_000,
  maxThreadsPerGroup: 16,
  maxCandidatesPerGroup: 16,
  maxGroups: 200,
} as const;

export const ConversationContinuationSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_CONVERSATION_CONTINUATION.enabled),
    ttlMs: boundedIntSchema({
      label: 'behavior.conversationContinuation.ttlMs',
      min: 1_000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_CONVERSATION_CONTINUATION.ttlMs,
      unitHint: '毫秒',
    }),
    maxThreadsPerGroup: boundedIntSchema({
      label: 'behavior.conversationContinuation.maxThreadsPerGroup',
      min: 1,
      max: 200,
      defaultValue: DEFAULT_CONVERSATION_CONTINUATION.maxThreadsPerGroup,
      unitHint: '条/群',
    }),
    maxCandidatesPerGroup: boundedIntSchema({
      label: 'behavior.conversationContinuation.maxCandidatesPerGroup',
      min: 1,
      max: 200,
      defaultValue: DEFAULT_CONVERSATION_CONTINUATION.maxCandidatesPerGroup,
      unitHint: '条/群',
    }),
    maxGroups: boundedIntSchema({
      label: 'behavior.conversationContinuation.maxGroups',
      min: 1,
      max: 100_000,
      defaultValue: DEFAULT_CONVERSATION_CONTINUATION.maxGroups,
      unitHint: '群',
    }),
  })
  .default({ ...DEFAULT_CONVERSATION_CONTINUATION });
export type ConversationContinuationConfig = z.infer<typeof ConversationContinuationSchema>;

export const DEFAULT_SEMANTIC_JUDGMENT = {
  enabled: false,
  recentBotWindowMs: 120_000,
  maxContextMessages: 12,
  maxContextChars: 1_800,
  maxOutputTokens: 256,
  timeoutMs: 3_000,
  maxCallsPerMinute: 12,
} as const;

export const SemanticJudgmentSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_SEMANTIC_JUDGMENT.enabled),
    recentBotWindowMs: boundedIntSchema({
      label: 'behavior.semanticJudgment.recentBotWindowMs',
      min: 1_000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_SEMANTIC_JUDGMENT.recentBotWindowMs,
      unitHint: '毫秒',
    }),
    maxContextMessages: boundedIntSchema({
      label: 'behavior.semanticJudgment.maxContextMessages',
      min: 2,
      max: 30,
      defaultValue: DEFAULT_SEMANTIC_JUDGMENT.maxContextMessages,
      unitHint: '条',
    }),
    maxContextChars: boundedIntSchema({
      label: 'behavior.semanticJudgment.maxContextChars',
      min: 200,
      max: 8_000,
      defaultValue: DEFAULT_SEMANTIC_JUDGMENT.maxContextChars,
      unitHint: '字符',
    }),
    maxOutputTokens: boundedIntSchema({
      label: 'behavior.semanticJudgment.maxOutputTokens',
      min: 64,
      max: 1_024,
      defaultValue: DEFAULT_SEMANTIC_JUDGMENT.maxOutputTokens,
      unitHint: 'token',
    }),
    timeoutMs: boundedIntSchema({
      label: 'behavior.semanticJudgment.timeoutMs',
      min: 100,
      max: 30_000,
      defaultValue: DEFAULT_SEMANTIC_JUDGMENT.timeoutMs,
      unitHint: '毫秒',
    }),
    maxCallsPerMinute: boundedIntSchema({
      label: 'behavior.semanticJudgment.maxCallsPerMinute',
      min: 1,
      max: 120,
      defaultValue: DEFAULT_SEMANTIC_JUDGMENT.maxCallsPerMinute,
      unitHint: '次/分钟',
    }),
  })
  .default({ ...DEFAULT_SEMANTIC_JUDGMENT });
export type SemanticJudgmentConfig = z.infer<typeof SemanticJudgmentSchema>;

export const DEFAULT_SEMANTIC_RETRIEVAL = {
  enabled: false,
  topicRecall: false,
  memoryRecall: false,
  interestMatching: false,
  topK: 5,
  minSimilarity: 0.35,
} as const;

export const SemanticRetrievalSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_SEMANTIC_RETRIEVAL.enabled),
    topicRecall: z.boolean().default(DEFAULT_SEMANTIC_RETRIEVAL.topicRecall),
    memoryRecall: z.boolean().default(DEFAULT_SEMANTIC_RETRIEVAL.memoryRecall),
    interestMatching: z.boolean().default(DEFAULT_SEMANTIC_RETRIEVAL.interestMatching),
    topK: boundedIntSchema({
      label: 'behavior.semanticRetrieval.topK',
      min: 1,
      max: 50,
      defaultValue: DEFAULT_SEMANTIC_RETRIEVAL.topK,
      unitHint: '条',
    }),
    minSimilarity: z.number().min(-1).max(1).default(DEFAULT_SEMANTIC_RETRIEVAL.minSimilarity),
  })
  .default({ ...DEFAULT_SEMANTIC_RETRIEVAL });
export type SemanticRetrievalConfig = z.infer<typeof SemanticRetrievalSchema>;

export const DEFAULT_SOCIAL_DECISION = {
  enabled: false,
  maxContextMessages: 10,
  maxContextChars: 2_000,
  maxOutputTokens: 192,
  timeoutMs: 3_000,
} as const;

export const SocialDecisionSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_SOCIAL_DECISION.enabled),
    maxContextMessages: boundedIntSchema({
      label: 'behavior.socialDecision.maxContextMessages',
      min: 2,
      max: 30,
      defaultValue: DEFAULT_SOCIAL_DECISION.maxContextMessages,
      unitHint: '条',
    }),
    maxContextChars: boundedIntSchema({
      label: 'behavior.socialDecision.maxContextChars',
      min: 200,
      max: 8_000,
      defaultValue: DEFAULT_SOCIAL_DECISION.maxContextChars,
      unitHint: '字符',
    }),
    maxOutputTokens: boundedIntSchema({
      label: 'behavior.socialDecision.maxOutputTokens',
      min: 64,
      max: 512,
      defaultValue: DEFAULT_SOCIAL_DECISION.maxOutputTokens,
      unitHint: 'token',
    }),
    timeoutMs: boundedIntSchema({
      label: 'behavior.socialDecision.timeoutMs',
      min: 100,
      max: 30_000,
      defaultValue: DEFAULT_SOCIAL_DECISION.timeoutMs,
      unitHint: '毫秒',
    }),
  })
  .default({ ...DEFAULT_SOCIAL_DECISION });
export type SocialDecisionConfig = z.infer<typeof SocialDecisionSchema>;

export const DEFAULT_DYNAMIC_TIMING = {
  enabled: false,
  directMentionWaitMs: 800,
  followUpWaitMs: 1_200,
  fragmentWaitMs: 2_500,
  questionWaitMs: 4_000,
  ambientWaitMs: 6_000,
  semanticWaitMs: 2_500,
  maxTopicCoalesceMs: 10_000,
  maxSemanticWaitsPerTopic: 2,
  preSendReevalEnabled: true,
  preSendUseSemanticJudge: true,
  observedTopicCooldownMs: 30_000,
  maxTrackedTopicsPerGroup: 32,
  maxTrackedGroups: 200,
} as const;

export const DynamicTimingSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_DYNAMIC_TIMING.enabled),
    directMentionWaitMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.directMentionWaitMs',
      min: 0,
      max: 2_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.directMentionWaitMs,
      unitHint: '毫秒',
    }),
    followUpWaitMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.followUpWaitMs',
      min: 0,
      max: 60_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.followUpWaitMs,
      unitHint: '毫秒',
    }),
    fragmentWaitMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.fragmentWaitMs',
      min: 0,
      max: 60_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.fragmentWaitMs,
      unitHint: '毫秒',
    }),
    questionWaitMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.questionWaitMs',
      min: 0,
      max: 120_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.questionWaitMs,
      unitHint: '毫秒',
    }),
    ambientWaitMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.ambientWaitMs',
      min: 0,
      max: 120_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.ambientWaitMs,
      unitHint: '毫秒',
    }),
    semanticWaitMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.semanticWaitMs',
      min: 100,
      max: 60_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.semanticWaitMs,
      unitHint: '毫秒',
    }),
    maxTopicCoalesceMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.maxTopicCoalesceMs',
      min: 100,
      max: 300_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.maxTopicCoalesceMs,
      unitHint: '毫秒',
    }),
    maxSemanticWaitsPerTopic: boundedIntSchema({
      label: 'behavior.dynamicTiming.maxSemanticWaitsPerTopic',
      min: 0,
      max: 10,
      defaultValue: DEFAULT_DYNAMIC_TIMING.maxSemanticWaitsPerTopic,
      unitHint: '次/话题',
    }),
    preSendReevalEnabled: z.boolean().default(DEFAULT_DYNAMIC_TIMING.preSendReevalEnabled),
    preSendUseSemanticJudge: z.boolean().default(DEFAULT_DYNAMIC_TIMING.preSendUseSemanticJudge),
    observedTopicCooldownMs: boundedIntSchema({
      label: 'behavior.dynamicTiming.observedTopicCooldownMs',
      min: 0,
      max: 600_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.observedTopicCooldownMs,
      unitHint: '毫秒',
    }),
    maxTrackedTopicsPerGroup: boundedIntSchema({
      label: 'behavior.dynamicTiming.maxTrackedTopicsPerGroup',
      min: 1,
      max: 200,
      defaultValue: DEFAULT_DYNAMIC_TIMING.maxTrackedTopicsPerGroup,
      unitHint: '个/群',
    }),
    maxTrackedGroups: boundedIntSchema({
      label: 'behavior.dynamicTiming.maxTrackedGroups',
      min: 1,
      max: 100_000,
      defaultValue: DEFAULT_DYNAMIC_TIMING.maxTrackedGroups,
      unitHint: '群',
    }),
  })
  .default({ ...DEFAULT_DYNAMIC_TIMING });
export type DynamicTimingConfig = z.infer<typeof DynamicTimingSchema>;

export const DEFAULT_MOOD_AND_ENERGY = {
  enabled: false,
  baselineMood: 0,
  baselineEnergy: 0.7,
  halfLifeMs: 900_000,
  engagedWindowMs: 120_000,
  maxGroups: 200,
} as const;

export const MoodAndEnergySchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_MOOD_AND_ENERGY.enabled),
    baselineMood: z.number().min(-1).max(1).default(DEFAULT_MOOD_AND_ENERGY.baselineMood),
    baselineEnergy: z.number().min(0).max(1).default(DEFAULT_MOOD_AND_ENERGY.baselineEnergy),
    halfLifeMs: boundedIntSchema({
      label: 'behavior.moodAndEnergy.halfLifeMs',
      min: 10_000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_MOOD_AND_ENERGY.halfLifeMs,
      unitHint: '毫秒',
    }),
    engagedWindowMs: boundedIntSchema({
      label: 'behavior.moodAndEnergy.engagedWindowMs',
      min: 5_000,
      max: 1_800_000,
      defaultValue: DEFAULT_MOOD_AND_ENERGY.engagedWindowMs,
      unitHint: '毫秒',
    }),
    maxGroups: boundedIntSchema({
      label: 'behavior.moodAndEnergy.maxGroups',
      min: 1,
      max: 100_000,
      defaultValue: DEFAULT_MOOD_AND_ENERGY.maxGroups,
      unitHint: '群',
    }),
  })
  .default({ ...DEFAULT_MOOD_AND_ENERGY });
export type MoodAndEnergyConfig = z.infer<typeof MoodAndEnergySchema>;

export const DEFAULT_SOCIAL_RELATIONSHIPS = {
  enabled: false,
  decayHalfLifeMs: 604_800_000,
  familiarThreshold: 0.35,
  closeThreshold: 0.7,
} as const;

export const SocialRelationshipsSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_SOCIAL_RELATIONSHIPS.enabled),
    decayHalfLifeMs: boundedIntSchema({
      label: 'behavior.socialRelationships.decayHalfLifeMs',
      min: 60_000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_SOCIAL_RELATIONSHIPS.decayHalfLifeMs,
      unitHint: '毫秒',
    }),
    familiarThreshold: z
      .number()
      .min(0.05)
      .max(0.95)
      .default(DEFAULT_SOCIAL_RELATIONSHIPS.familiarThreshold),
    closeThreshold: z.number().min(0.1).max(1).default(DEFAULT_SOCIAL_RELATIONSHIPS.closeThreshold),
  })
  .superRefine((value, ctx) => {
    if (value.closeThreshold < value.familiarThreshold) {
      ctx.addIssue({
        code: 'custom',
        path: ['closeThreshold'],
        message: 'behavior.socialRelationships.closeThreshold 必须大于或等于 familiarThreshold',
      });
    }
  })
  .default({ ...DEFAULT_SOCIAL_RELATIONSHIPS });
export type SocialRelationshipsConfig = z.infer<typeof SocialRelationshipsSchema>;

export const DEFAULT_BACKGROUND_REFLECTION = {
  enabled: false,
  allowChatFallback: false,
  consecutiveIgnoredThreshold: 3,
  repeatedErrorThreshold: 3,
  minIntervalMs: 1_800_000,
  engagedWindowMs: 120_000,
  suggestionTtlMs: 86_400_000,
  maxActiveSuggestionsPerGroup: 2,
  maxSuggestionChars: 120,
  hourlyMaxTokens: 6_000,
  maxOutputTokens: 256,
  timeoutMs: 15_000,
} as const;

export const BackgroundReflectionSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_BACKGROUND_REFLECTION.enabled),
    allowChatFallback: z.boolean().default(DEFAULT_BACKGROUND_REFLECTION.allowChatFallback),
    consecutiveIgnoredThreshold: boundedIntSchema({
      label: 'behavior.backgroundReflection.consecutiveIgnoredThreshold',
      min: 2,
      max: 20,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.consecutiveIgnoredThreshold,
      unitHint: '次',
    }),
    repeatedErrorThreshold: boundedIntSchema({
      label: 'behavior.backgroundReflection.repeatedErrorThreshold',
      min: 2,
      max: 20,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.repeatedErrorThreshold,
      unitHint: '次',
    }),
    minIntervalMs: boundedIntSchema({
      label: 'behavior.backgroundReflection.minIntervalMs',
      min: 1_000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.minIntervalMs,
      unitHint: '毫秒',
    }),
    engagedWindowMs: boundedIntSchema({
      label: 'behavior.backgroundReflection.engagedWindowMs',
      min: 5_000,
      max: 1_800_000,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.engagedWindowMs,
      unitHint: '毫秒',
    }),
    suggestionTtlMs: boundedIntSchema({
      label: 'behavior.backgroundReflection.suggestionTtlMs',
      min: 10_000,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.suggestionTtlMs,
      unitHint: '毫秒',
    }),
    maxActiveSuggestionsPerGroup: boundedIntSchema({
      label: 'behavior.backgroundReflection.maxActiveSuggestionsPerGroup',
      min: 1,
      max: 5,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.maxActiveSuggestionsPerGroup,
      unitHint: '条/群',
    }),
    maxSuggestionChars: boundedIntSchema({
      label: 'behavior.backgroundReflection.maxSuggestionChars',
      min: 30,
      max: 300,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.maxSuggestionChars,
      unitHint: '字符',
    }),
    hourlyMaxTokens: boundedIntSchema({
      label: 'behavior.backgroundReflection.hourlyMaxTokens',
      min: 500,
      max: 500_000,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.hourlyMaxTokens,
      unitHint: 'token',
    }),
    maxOutputTokens: boundedIntSchema({
      label: 'behavior.backgroundReflection.maxOutputTokens',
      min: 64,
      max: 1_024,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.maxOutputTokens,
      unitHint: 'token',
    }),
    timeoutMs: boundedIntSchema({
      label: 'behavior.backgroundReflection.timeoutMs',
      min: 500,
      max: 60_000,
      defaultValue: DEFAULT_BACKGROUND_REFLECTION.timeoutMs,
      unitHint: '毫秒',
    }),
  })
  .default({ ...DEFAULT_BACKGROUND_REFLECTION });
export type BackgroundReflectionConfig = z.infer<typeof BackgroundReflectionSchema>;

export const DEFAULT_BEHAVIOR_CONFIG = {
  activity: 'normal' as const,
  aliases: [] as string[],
  blacklistUserIds: [] as string[],
  knownBotIds: [] as string[],
  allowReplyToBots: true,
  botReplyMaxPerMinute: null as number | null,
  botReplyMaxPerHour: null as number | null,
  botReplyGlobalMaxPerMinute: null as number | null,
  botReplyGlobalMaxPerHour: null as number | null,
  speakerReplyLoopBreaker: { ...DEFAULT_SPEAKER_REPLY_LOOP_BREAKER },
  maxBotMessagesPerMinute: 3,
  maxReplyMessages: 4,
  maxReplyChars: 200,
  retryJsonFallbackOnParseError: false,
  retryProactivePlainText: false,
  turnTimeoutMs: 45_000,
  stopTimeoutMs: 2_000,
  runtimeStopTimeoutMs: 5_000,
  replanNewMessageThreshold: 3,
  contextInvalidationAction: 'replan' as const,
  unsendableProbeIntervalMs: 300_000,
  persistMaxRetries: 2,
  sessionIdleTtlMs: 1_800_000,
  maxSessions: 200,
  contextMessages: 30,
  cooldownMs: 30_000,
  cooldownProbabilityFactor: 0.2,
  mentionDebounceMs: 800,
  weakAliasBoost: 0.4,
  unansweredQuestionBoost: 0.3,
  postResponseIntentRetention: { ...DEFAULT_POST_RESPONSE_INTENT_RETENTION },
  personaParticipation: { ...DEFAULT_PERSONA_PARTICIPATION },
  conversationContinuation: { ...DEFAULT_CONVERSATION_CONTINUATION },
  semanticJudgment: { ...DEFAULT_SEMANTIC_JUDGMENT },
  semanticRetrieval: { ...DEFAULT_SEMANTIC_RETRIEVAL },
  socialDecision: { ...DEFAULT_SOCIAL_DECISION },
  dynamicTiming: { ...DEFAULT_DYNAMIC_TIMING },
  moodAndEnergy: { ...DEFAULT_MOOD_AND_ENERGY },
  socialRelationships: { ...DEFAULT_SOCIAL_RELATIONSHIPS },
  backgroundReflection: { ...DEFAULT_BACKGROUND_REFLECTION },
  repeatWindowMs: 60_000,
  repeatThreshold: 3,
  mentionQuota: { ...DEFAULT_MENTION_QUOTA },
  botMentionQuota: { ...DEFAULT_BOT_MENTION_QUOTA },
  tiers: {
    quiet: { ...DEFAULT_QUIET_TIER },
    normal: { ...DEFAULT_NORMAL_TIER },
    lively: { ...DEFAULT_LIVELY_TIER },
  },
};

export function createDefaultBehaviorConfig(): BehaviorConfig {
  return {
    activity: DEFAULT_BEHAVIOR_CONFIG.activity,
    aliases: [],
    blacklistUserIds: [],
    knownBotIds: [],
    allowReplyToBots: DEFAULT_BEHAVIOR_CONFIG.allowReplyToBots,
    botReplyMaxPerMinute: DEFAULT_BEHAVIOR_CONFIG.botReplyMaxPerMinute,
    botReplyMaxPerHour: DEFAULT_BEHAVIOR_CONFIG.botReplyMaxPerHour,
    botReplyGlobalMaxPerMinute: DEFAULT_BEHAVIOR_CONFIG.botReplyGlobalMaxPerMinute,
    botReplyGlobalMaxPerHour: DEFAULT_BEHAVIOR_CONFIG.botReplyGlobalMaxPerHour,
    speakerReplyLoopBreaker: { ...DEFAULT_SPEAKER_REPLY_LOOP_BREAKER },
    maxBotMessagesPerMinute: DEFAULT_BEHAVIOR_CONFIG.maxBotMessagesPerMinute,
    maxReplyMessages: DEFAULT_BEHAVIOR_CONFIG.maxReplyMessages,
    maxReplyChars: DEFAULT_BEHAVIOR_CONFIG.maxReplyChars,
    retryJsonFallbackOnParseError: DEFAULT_BEHAVIOR_CONFIG.retryJsonFallbackOnParseError,
    retryProactivePlainText: DEFAULT_BEHAVIOR_CONFIG.retryProactivePlainText,
    turnTimeoutMs: DEFAULT_BEHAVIOR_CONFIG.turnTimeoutMs,
    stopTimeoutMs: DEFAULT_BEHAVIOR_CONFIG.stopTimeoutMs,
    runtimeStopTimeoutMs: DEFAULT_BEHAVIOR_CONFIG.runtimeStopTimeoutMs,
    replanNewMessageThreshold: DEFAULT_BEHAVIOR_CONFIG.replanNewMessageThreshold,
    contextInvalidationAction: DEFAULT_BEHAVIOR_CONFIG.contextInvalidationAction,
    unsendableProbeIntervalMs: DEFAULT_BEHAVIOR_CONFIG.unsendableProbeIntervalMs,
    persistMaxRetries: DEFAULT_BEHAVIOR_CONFIG.persistMaxRetries,
    sessionIdleTtlMs: DEFAULT_BEHAVIOR_CONFIG.sessionIdleTtlMs,
    maxSessions: DEFAULT_BEHAVIOR_CONFIG.maxSessions,
    contextMessages: DEFAULT_BEHAVIOR_CONFIG.contextMessages,
    cooldownMs: DEFAULT_BEHAVIOR_CONFIG.cooldownMs,
    cooldownProbabilityFactor: DEFAULT_BEHAVIOR_CONFIG.cooldownProbabilityFactor,
    mentionDebounceMs: DEFAULT_BEHAVIOR_CONFIG.mentionDebounceMs,
    weakAliasBoost: DEFAULT_BEHAVIOR_CONFIG.weakAliasBoost,
    unansweredQuestionBoost: DEFAULT_BEHAVIOR_CONFIG.unansweredQuestionBoost,
    postResponseIntentRetention: { ...DEFAULT_POST_RESPONSE_INTENT_RETENTION },
    personaParticipation: { ...DEFAULT_PERSONA_PARTICIPATION },
    conversationContinuation: { ...DEFAULT_CONVERSATION_CONTINUATION },
    semanticJudgment: { ...DEFAULT_SEMANTIC_JUDGMENT },
    semanticRetrieval: { ...DEFAULT_SEMANTIC_RETRIEVAL },
    socialDecision: { ...DEFAULT_SOCIAL_DECISION },
    dynamicTiming: { ...DEFAULT_DYNAMIC_TIMING },
    moodAndEnergy: { ...DEFAULT_MOOD_AND_ENERGY },
    socialRelationships: { ...DEFAULT_SOCIAL_RELATIONSHIPS },
    backgroundReflection: { ...DEFAULT_BACKGROUND_REFLECTION },
    repeatWindowMs: DEFAULT_BEHAVIOR_CONFIG.repeatWindowMs,
    repeatThreshold: DEFAULT_BEHAVIOR_CONFIG.repeatThreshold,
    mentionQuota: { ...DEFAULT_MENTION_QUOTA },
    botMentionQuota: { ...DEFAULT_BOT_MENTION_QUOTA },
    tiers: {
      quiet: { ...DEFAULT_QUIET_TIER },
      normal: { ...DEFAULT_NORMAL_TIER },
      lively: { ...DEFAULT_LIVELY_TIER },
    },
  };
}

export const ContextInvalidationActionSchema = z.enum(['replan', 'discard']);
export type ContextInvalidationAction = z.infer<typeof ContextInvalidationActionSchema>;

export const BehaviorConfigSchema = z
  .strictObject({
    activity: BehaviorActivitySchema.default(DEFAULT_BEHAVIOR_CONFIG.activity),
    aliases: z.array(z.string().trim().min(1, 'Alias must not be empty')).default(() => []),
    blacklistUserIds: z
      .array(z.string().trim().min(1, 'Blacklist userId must not be empty'))
      .default(() => []),
    knownBotIds: z
      .array(z.string().trim().min(1, 'Known bot userId must not be empty'))
      .default(() => []),
    allowReplyToBots: z.boolean().default(DEFAULT_BEHAVIOR_CONFIG.allowReplyToBots),
    botReplyMaxPerMinute: optionalNullableBoundedIntSchema({
      label: 'behavior.botReplyMaxPerMinute',
      min: 1,
      max: 10_000,
      unitHint: '次/分钟',
    }),
    botReplyMaxPerHour: optionalNullableBoundedIntSchema({
      label: 'behavior.botReplyMaxPerHour',
      min: 1,
      max: 100_000,
      unitHint: '次/小时',
    }),
    botReplyGlobalMaxPerMinute: optionalNullableBoundedIntSchema({
      label: 'behavior.botReplyGlobalMaxPerMinute',
      min: 1,
      max: 48_000,
      unitHint: '次/分钟',
    }),
    botReplyGlobalMaxPerHour: optionalNullableBoundedIntSchema({
      label: 'behavior.botReplyGlobalMaxPerHour',
      min: 1,
      max: 1_000_000,
      unitHint: '次/小时',
    }),
    speakerReplyLoopBreaker: SpeakerReplyLoopBreakerSchema,
    maxBotMessagesPerMinute: boundedIntSchema({
      label: 'behavior.maxBotMessagesPerMinute',
      min: 1,
      max: 10_000,
      defaultValue: DEFAULT_BEHAVIOR_CONFIG.maxBotMessagesPerMinute,
      unitHint: '条/分钟',
    }),
    maxReplyMessages: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(DEFAULT_BEHAVIOR_CONFIG.maxReplyMessages),
    maxReplyChars: z
      .number()
      .int()
      .min(10)
      .max(4000)
      .default(DEFAULT_BEHAVIOR_CONFIG.maxReplyChars),
    retryJsonFallbackOnParseError: z
      .boolean()
      .default(DEFAULT_BEHAVIOR_CONFIG.retryJsonFallbackOnParseError),
    retryProactivePlainText: z.boolean().default(DEFAULT_BEHAVIOR_CONFIG.retryProactivePlainText),
    turnTimeoutMs: z
      .number()
      .int()
      .min(1000)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.turnTimeoutMs),
    stopTimeoutMs: z
      .number()
      .int()
      .min(100)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.stopTimeoutMs),
    runtimeStopTimeoutMs: z
      .number()
      .int()
      .min(100)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.runtimeStopTimeoutMs),
    replanNewMessageThreshold: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(DEFAULT_BEHAVIOR_CONFIG.replanNewMessageThreshold),
    contextInvalidationAction: ContextInvalidationActionSchema.default(
      DEFAULT_BEHAVIOR_CONFIG.contextInvalidationAction,
    ),
    unsendableProbeIntervalMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.unsendableProbeIntervalMs),
    persistMaxRetries: z
      .number()
      .int()
      .min(0)
      .max(20)
      .default(DEFAULT_BEHAVIOR_CONFIG.persistMaxRetries),
    sessionIdleTtlMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.sessionIdleTtlMs),
    maxSessions: z.number().int().min(1).max(100_000).default(DEFAULT_BEHAVIOR_CONFIG.maxSessions),
    contextMessages: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(DEFAULT_BEHAVIOR_CONFIG.contextMessages),
    cooldownMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.cooldownMs),
    cooldownProbabilityFactor: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_BEHAVIOR_CONFIG.cooldownProbabilityFactor),
    mentionDebounceMs: z
      .number()
      .int()
      .min(0)
      .max(2000)
      .default(DEFAULT_BEHAVIOR_CONFIG.mentionDebounceMs),
    weakAliasBoost: z.number().min(0).max(1).default(DEFAULT_BEHAVIOR_CONFIG.weakAliasBoost),
    unansweredQuestionBoost: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_BEHAVIOR_CONFIG.unansweredQuestionBoost),
    postResponseIntentRetention: PostResponseIntentRetentionSchema,
    personaParticipation: PersonaParticipationSchema,
    conversationContinuation: ConversationContinuationSchema,
    semanticJudgment: SemanticJudgmentSchema,
    semanticRetrieval: SemanticRetrievalSchema,
    socialDecision: SocialDecisionSchema,
    dynamicTiming: DynamicTimingSchema,
    moodAndEnergy: MoodAndEnergySchema,
    socialRelationships: SocialRelationshipsSchema,
    backgroundReflection: BackgroundReflectionSchema,
    repeatWindowMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BEHAVIOR_CONFIG.repeatWindowMs),
    repeatThreshold: z
      .number()
      .int()
      .min(2)
      .max(1000)
      .default(DEFAULT_BEHAVIOR_CONFIG.repeatThreshold),
    mentionQuota: BehaviorMentionQuotaSchema,
    botMentionQuota: BehaviorBotMentionQuotaSchema,
    tiers: BehaviorTiersInputSchema,
  })
  .default(() => createDefaultBehaviorConfig());
export type BehaviorConfig = z.infer<typeof BehaviorConfigSchema>;

export const BudgetDegradeActionSchema = z.enum(['silent', 'fixed_reply']);
export type BudgetDegradeAction = z.infer<typeof BudgetDegradeActionSchema>;

export const DEFAULT_BUDGET_CONFIG = {
  dailyTokens: 5_000_000,
  perGroupDailyTokens: null as number | null,
  reservedForMentionsRatio: 0.2,
  inputReserveMultiplier: DEFAULT_INPUT_RESERVE_MULTIPLIER,
  degradeAction: 'silent' as const,
  fixedDegradeReply: '今天聊得太开心了，稍微休息一会儿再继续～',
  fixedReplyCooldownMs: 300_000,
  dayResetOffsetMinutes: 480,
  staleReservationMs: 120_000,
};

export function createDefaultBudgetConfig(): BudgetConfig {
  return { ...DEFAULT_BUDGET_CONFIG };
}

export const BudgetConfigSchema = z
  .strictObject({
    dailyTokens: z
      .number()
      .int()
      .min(1)
      .max(1_000_000_000)
      .default(DEFAULT_BUDGET_CONFIG.dailyTokens),
    perGroupDailyTokens: optionalNullableBoundedIntSchema({
      label: 'budget.perGroupDailyTokens',
      min: 1,
      max: 1_000_000_000,
      unitHint: 'token/天',
    }),
    reservedForMentionsRatio: z
      .number()
      .min(0)
      .max(0.95)
      .default(DEFAULT_BUDGET_CONFIG.reservedForMentionsRatio),
    inputReserveMultiplier: z
      .number()
      .min(1)
      .max(3)
      .default(DEFAULT_BUDGET_CONFIG.inputReserveMultiplier),
    degradeAction: BudgetDegradeActionSchema.default(DEFAULT_BUDGET_CONFIG.degradeAction),
    fixedDegradeReply: z
      .string()
      .trim()
      .min(1, 'fixedDegradeReply must not be empty')
      .default(DEFAULT_BUDGET_CONFIG.fixedDegradeReply),
    fixedReplyCooldownMs: z
      .number()
      .int()
      .min(MIN_FIXED_REPLY_COOLDOWN_MS)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BUDGET_CONFIG.fixedReplyCooldownMs),
    dayResetOffsetMinutes: z
      .number()
      .int()
      .min(-720)
      .max(840)
      .default(DEFAULT_BUDGET_CONFIG.dayResetOffsetMinutes),
    staleReservationMs: z
      .number()
      .int()
      .min(1000)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_BUDGET_CONFIG.staleReservationMs),
  })
  .default(() => createDefaultBudgetConfig());
export type BudgetConfig = z.infer<typeof BudgetConfigSchema>;

export const DEFAULT_DAILY_MAX_MESSAGES = 4096;
export const MAX_DAILY_MAX_MESSAGES = 65_536;

export const DEFAULT_SEND_CONFIG = {
  accountPerMinute: 12,
  groupPerMinute: 4,
  dailyMaxMessages: DEFAULT_DAILY_MAX_MESSAGES,
  safeMode: false,
  pauseOnRateLimitMs: 60_000,
  ackTimeoutMs: 15_000,
} as const;

export function createDefaultSendConfig(): SendConfig {
  return { ...DEFAULT_SEND_CONFIG };
}

export const SendConfigSchema = z
  .strictObject({
    accountPerMinute: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(DEFAULT_SEND_CONFIG.accountPerMinute),
    groupPerMinute: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .default(DEFAULT_SEND_CONFIG.groupPerMinute),
    dailyMaxMessages: boundedIntSchema({
      label: 'send.dailyMaxMessages',
      min: 1,
      max: MAX_DAILY_MAX_MESSAGES,
      defaultValue: DEFAULT_SEND_CONFIG.dailyMaxMessages,
      unitHint: '条/天',
    }),
    safeMode: z.boolean().default(DEFAULT_SEND_CONFIG.safeMode),
    safeModeAccountPerMinute: z.number().int().min(1).max(100_000).optional(),
    pauseOnRateLimitMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_SEND_CONFIG.pauseOnRateLimitMs),
    ackTimeoutMs: z
      .number()
      .int()
      .min(1)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_SEND_CONFIG.ackTimeoutMs),
  })
  .superRefine((send, ctx) => {
    if (
      send.safeModeAccountPerMinute !== undefined &&
      send.safeModeAccountPerMinute > send.accountPerMinute
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['safeModeAccountPerMinute'],
        message: 'safeModeAccountPerMinute must be <= accountPerMinute',
      });
    }
  })
  .default(() => createDefaultSendConfig());
export type SendConfig = z.infer<typeof SendConfigSchema>;

export const DEFAULT_HUMANIZE_CONFIG = {
  enableSplit: true,
  minSplitChars: 18,
  minSegmentChars: 4,
  maxSegmentChars: 120,
  firstDelayBaseMs: 175,
  firstDelayPerCharMs: 12.5,
  firstDelayMaxMs: 750,
  nextDelayBaseMs: 300,
  nextDelayPerCharMs: 32.5,
  nextDelayMaxMs: 2250,
  mediaDelayMs: 500,
  skipDelayForHelpReplies: true,
  helpReplyMinChars: 60,
  replyProbabilityWhenMentioned: 0.45,
  replyProbabilityWhenOlder: 0.85,
  replyProbabilityAmbient: 0,
  atProbabilityWhenMentioned: 0.35,
  atProbabilityWhenOlder: 0.5,
  atProbabilityAmbient: 0,
  olderMessageGap: 2,
  dedupRecentCount: 6,
  dedupNgramSize: 2,
  dedupSimilarityThreshold: 0.78,
} as const;

export function createDefaultHumanizeConfig(): HumanizeConfig {
  return { ...DEFAULT_HUMANIZE_CONFIG };
}

export const HumanizeConfigSchema = z
  .strictObject({
    enableSplit: z.boolean().default(DEFAULT_HUMANIZE_CONFIG.enableSplit),
    minSplitChars: z.number().int().min(0).max(4000).default(DEFAULT_HUMANIZE_CONFIG.minSplitChars),
    minSegmentChars: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(DEFAULT_HUMANIZE_CONFIG.minSegmentChars),
    maxSegmentChars: z
      .number()
      .int()
      .min(10)
      .max(4000)
      .default(DEFAULT_HUMANIZE_CONFIG.maxSegmentChars),
    firstDelayBaseMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_HUMANIZE_CONFIG.firstDelayBaseMs),
    firstDelayPerCharMs: z
      .number()
      .min(0)
      .max(10_000)
      .default(DEFAULT_HUMANIZE_CONFIG.firstDelayPerCharMs),
    firstDelayMaxMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_HUMANIZE_CONFIG.firstDelayMaxMs),
    nextDelayBaseMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_HUMANIZE_CONFIG.nextDelayBaseMs),
    nextDelayPerCharMs: z
      .number()
      .min(0)
      .max(10_000)
      .default(DEFAULT_HUMANIZE_CONFIG.nextDelayPerCharMs),
    nextDelayMaxMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_HUMANIZE_CONFIG.nextDelayMaxMs),
    mediaDelayMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_SAFE_TIMER_MS)
      .default(DEFAULT_HUMANIZE_CONFIG.mediaDelayMs),
    skipDelayForHelpReplies: z.boolean().default(DEFAULT_HUMANIZE_CONFIG.skipDelayForHelpReplies),
    helpReplyMinChars: z
      .number()
      .int()
      .min(1)
      .max(4000)
      .default(DEFAULT_HUMANIZE_CONFIG.helpReplyMinChars),
    replyProbabilityWhenMentioned: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.replyProbabilityWhenMentioned),
    replyProbabilityWhenOlder: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.replyProbabilityWhenOlder),
    replyProbabilityAmbient: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.replyProbabilityAmbient),
    atProbabilityWhenMentioned: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.atProbabilityWhenMentioned),
    atProbabilityWhenOlder: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.atProbabilityWhenOlder),
    atProbabilityAmbient: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.atProbabilityAmbient),
    olderMessageGap: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(DEFAULT_HUMANIZE_CONFIG.olderMessageGap),
    dedupRecentCount: z
      .number()
      .int()
      .min(0)
      .max(100)
      .default(DEFAULT_HUMANIZE_CONFIG.dedupRecentCount),
    dedupNgramSize: z.number().int().min(1).max(10).default(DEFAULT_HUMANIZE_CONFIG.dedupNgramSize),
    dedupSimilarityThreshold: z
      .number()
      .min(0)
      .max(1)
      .default(DEFAULT_HUMANIZE_CONFIG.dedupSimilarityThreshold),
  })
  .superRefine((humanize, ctx) => {
    if (humanize.maxSegmentChars < humanize.minSegmentChars) {
      ctx.addIssue({
        code: 'custom',
        path: ['maxSegmentChars'],
        message: 'maxSegmentChars must be >= minSegmentChars',
      });
    }
    if (humanize.firstDelayMaxMs < humanize.firstDelayBaseMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['firstDelayMaxMs'],
        message: 'firstDelayMaxMs must be >= firstDelayBaseMs',
      });
    }
    if (humanize.nextDelayMaxMs < humanize.nextDelayBaseMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['nextDelayMaxMs'],
        message: 'nextDelayMaxMs must be >= nextDelayBaseMs',
      });
    }
  })
  .default(() => createDefaultHumanizeConfig());
export type HumanizeConfig = z.infer<typeof HumanizeConfigSchema>;

export const AdminPlatformSchema = z.enum(['onebot11', 'qqbot', 'sim']);
export type AdminPlatform = z.infer<typeof AdminPlatformSchema>;

const QQBOT_ADMIN_OPENID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export const AdminPrincipalSchema = z
  .strictObject({
    platform: AdminPlatformSchema,
    userId: z.string().trim().min(1, 'Admin userId must not be empty'),
  })
  .superRefine((principal, ctx) => {
    if (principal.platform === 'sim' && principal.userId.startsWith(SIM_NICK_USER_ID_PREFIX)) {
      ctx.addIssue({
        code: 'custom',
        path: ['userId'],
        message: `sim 平台管理员 userId 不能使用 "${SIM_NICK_USER_ID_PREFIX}" 前缀（昵称推导 ID 无法通过鉴权，请改用显式 [uid:...] 对应的 userId）`,
      });
    }
    if (principal.platform === 'qqbot') {
      if (
        /^\d+$/.test(principal.userId) ||
        principal.userId.startsWith(SIM_NICK_USER_ID_PREFIX) ||
        !QQBOT_ADMIN_OPENID_PATTERN.test(principal.userId)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['userId'],
          message:
            'qqbot 平台管理员 userId 必须为官方 member_openid 形态（不能填写纯数字 QQ 号、昵称或含空白/特殊符号的字符串）',
        });
      }
    }
  });
export type AdminPrincipal = z.infer<typeof AdminPrincipalSchema>;

export const DEFAULT_ADMIN_CONFIG = {
  users: [] as AdminPrincipal[],
  commandPrefix: '/',
};

export function createDefaultAdminConfig(): AdminConfig {
  return {
    users: [],
    commandPrefix: DEFAULT_ADMIN_CONFIG.commandPrefix,
  };
}

export const AdminConfigSchema = z
  .strictObject({
    users: z.array(AdminPrincipalSchema).default(() => []),
    commandPrefix: z
      .string()
      .trim()
      .min(1, 'commandPrefix must not be empty')
      .max(8)
      .default(DEFAULT_ADMIN_CONFIG.commandPrefix),
  })
  .default(() => createDefaultAdminConfig());
export type AdminConfig = z.infer<typeof AdminConfigSchema>;

export const QqbotSendModeSchema = z.enum(['passive-only', 'free']);
export type QqbotSendMode = z.infer<typeof QqbotSendModeSchema>;

export const DEFAULT_QQBOT_CONFIG = {
  enabled: false,
  appId: '',
  intents: QQBOT_INTENT_GROUP_AND_C2C_EVENT,
  sandbox: false,
  allowSend: false,
  allowAllGroups: false,
  readAllMessages: false,
  sendMode: 'passive-only' as const,
  maxPassiveRepliesPerMsg: 5,
  /** [待实测] Conservative event_id passive reply TTL (5 minutes). */
  eventTokenTtlMs: DEFAULT_QQBOT_EVENT_TOKEN_TTL_MS,
  /** [待实测] Conservative event_id passive reply cap (1 reply). */
  maxEventReplies: DEFAULT_QQBOT_MAX_EVENT_REPLIES,
  inboundMaxContentLength: DEFAULT_QQBOT_INBOUND_MAX_CONTENT_LENGTH,
  inboundMaxAttachments: DEFAULT_QQBOT_INBOUND_MAX_ATTACHMENTS,
  inboundMaxMsgElements: DEFAULT_QQBOT_INBOUND_MAX_MSG_ELEMENTS,
  inboundMaxFaceExtJsonBytes: DEFAULT_QQBOT_INBOUND_MAX_FACE_EXT_JSON_BYTES,
  allowedMediaRoots: [] as string[],
  proactiveAccountPerMinute: DEFAULT_QQBOT_PROACTIVE_ACCOUNT_PER_MINUTE,
  proactiveGroupPerMinute: DEFAULT_QQBOT_PROACTIVE_GROUP_PER_MINUTE,
  proactivePerGroupDaily: DEFAULT_QQBOT_PROACTIVE_GROUP_DAILY,
};

export function createDefaultQqbotConfig(): QqbotConfig {
  return { ...DEFAULT_QQBOT_CONFIG };
}

export const QqbotConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_QQBOT_CONFIG.enabled),
    appId: z.string().trim().default(DEFAULT_QQBOT_CONFIG.appId),
    secretEnv: z
      .string()
      .trim()
      .regex(ENV_VAR_NAME_PATTERN, 'secretEnv must be a valid environment variable name')
      .optional(),
    secretFile: z.string().trim().min(1, 'secretFile must not be empty').optional(),
    intents: z.number().int().min(0).max(0x7fffffff).default(DEFAULT_QQBOT_CONFIG.intents),
    sandbox: z.boolean().default(DEFAULT_QQBOT_CONFIG.sandbox),
    allowSend: z.boolean().default(DEFAULT_QQBOT_CONFIG.allowSend),
    allowAllGroups: z.boolean().default(DEFAULT_QQBOT_CONFIG.allowAllGroups),
    readAllMessages: z.boolean().default(DEFAULT_QQBOT_CONFIG.readAllMessages),
    sendMode: QqbotSendModeSchema.default(DEFAULT_QQBOT_CONFIG.sendMode),
    maxPassiveRepliesPerMsg: z
      .number()
      .int()
      .min(1)
      .max(50)
      .default(DEFAULT_QQBOT_CONFIG.maxPassiveRepliesPerMsg),
    /** [待实测] Conservative event_id passive reply TTL in ms. */
    eventTokenTtlMs: z
      .number()
      .int()
      .min(1_000)
      .max(60 * 60 * 1_000)
      .default(DEFAULT_QQBOT_CONFIG.eventTokenTtlMs),
    /** [待实测] Conservative event_id passive reply max uses. */
    maxEventReplies: z.number().int().min(1).max(10).default(DEFAULT_QQBOT_CONFIG.maxEventReplies),
    inboundMaxContentLength: z
      .number()
      .int()
      .min(100)
      .max(100_000)
      .default(DEFAULT_QQBOT_CONFIG.inboundMaxContentLength),
    inboundMaxAttachments: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(DEFAULT_QQBOT_CONFIG.inboundMaxAttachments),
    inboundMaxMsgElements: z
      .number()
      .int()
      .min(1)
      .max(500)
      .default(DEFAULT_QQBOT_CONFIG.inboundMaxMsgElements),
    inboundMaxFaceExtJsonBytes: z
      .number()
      .int()
      .min(64)
      .max(65_536)
      .default(DEFAULT_QQBOT_CONFIG.inboundMaxFaceExtJsonBytes),
    allowedMediaRoots: z
      .array(z.string().trim().min(1, 'allowedMediaRoots entry must not be empty'))
      .default(() => []),
    proactiveAccountPerMinute: z
      .number()
      .int()
      .min(1)
      .max(60)
      .default(DEFAULT_QQBOT_CONFIG.proactiveAccountPerMinute),
    proactiveGroupPerMinute: z
      .number()
      .int()
      .min(1)
      .max(20)
      .default(DEFAULT_QQBOT_CONFIG.proactiveGroupPerMinute),
    proactivePerGroupDaily: optionalNullableBoundedIntSchema({
      label: 'qqbot.proactivePerGroupDaily',
      min: 1,
      max: 1_000,
      unitHint: '条/天',
    }),
  })
  .superRefine((qqbot, ctx) => {
    if (qqbot.secretEnv !== undefined && qqbot.secretFile !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['secretFile'],
        message: 'secretEnv and secretFile are mutually exclusive',
      });
    }
    if (qqbot.enabled) {
      if (qqbot.appId.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['appId'],
          message: 'qqbot.appId is required when qqbot.enabled is true',
        });
      }
      if (qqbot.secretEnv === undefined && qqbot.secretFile === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['secretEnv'],
          message:
            'Either qqbot.secretEnv or qqbot.secretFile is required when qqbot.enabled is true',
        });
      }
    }
  })
  .default(() => createDefaultQqbotConfig());
export type QqbotConfig = z.infer<typeof QqbotConfigSchema>;

export const DEFAULT_ALLOWED_MEDIA_HOSTS: readonly string[] = [
  'multimedia.nt.qq.com.cn',
  '*.nt.qq.com.cn',
  '*.gtimg.com',
  '*.gtimg.cn',
  '*.qpic.cn',
];

const MEDIA_EXACT_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const MEDIA_WILDCARD_HOST_PATTERN =
  /^\*\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const MediaAllowedHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, 'media.allowedHosts 条目不能为空')
  .max(253, 'media.allowedHosts 域名长度不能超过 253')
  .superRefine((host, ctx) => {
    const clean = host.replace(/^\[|\]$/g, '');
    if (net.isIP(clean) !== 0 || /^\d+(?:\.\d+)*$/.test(clean)) {
      ctx.addIssue({
        code: 'custom',
        message: `media.allowedHosts 禁止填写 IP 地址 (${host})，必须填写域名`,
      });
      return;
    }
    if (!MEDIA_EXACT_HOST_PATTERN.test(host) && !MEDIA_WILDCARD_HOST_PATTERN.test(host)) {
      ctx.addIssue({
        code: 'custom',
        message: `media.allowedHosts 条目格式无效 (${host})：仅允许完整域名或 *.example.com 形式，禁止协议、端口、路径或顶层泛域名`,
      });
      return;
    }
    const labels = (host.startsWith('*.') ? host.slice(2) : host).split('.');
    if (labels.some((label) => label.startsWith('xn--'))) {
      ctx.addIssue({
        code: 'custom',
        message: `media.allowedHosts 禁止包含 IDN Punycode (xn--) 域名 (${host})`,
      });
    }
  });

export const DEFAULT_MEDIA_VISION_CONFIG = {
  enabled: true,
  maxImageBytes: 5 * 1024 * 1024,
  maxConcurrency: 2,
  maxQueueSize: 32,
  timeoutMs: 15_000,
  maxDescriptionChars: 80,
  waitOnReplyMs: 2_500,
  maxOutputTokens: 512,
} as const;

export function createDefaultMediaVisionConfig(): MediaVisionConfig {
  return { ...DEFAULT_MEDIA_VISION_CONFIG };
}

export const MediaVisionConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_MEDIA_VISION_CONFIG.enabled),
    maxImageBytes: boundedIntSchema({
      label: 'media.vision.maxImageBytes',
      min: 1024,
      max: 50 * 1024 * 1024,
      defaultValue: DEFAULT_MEDIA_VISION_CONFIG.maxImageBytes,
      unitHint: '字节',
    }),
    maxConcurrency: boundedIntSchema({
      label: 'media.vision.maxConcurrency',
      min: 1,
      max: 16,
      defaultValue: DEFAULT_MEDIA_VISION_CONFIG.maxConcurrency,
      unitHint: '并发数',
    }),
    maxQueueSize: boundedIntSchema({
      label: 'media.vision.maxQueueSize',
      min: 1,
      max: 10_000,
      defaultValue: DEFAULT_MEDIA_VISION_CONFIG.maxQueueSize,
      unitHint: '条',
    }),
    timeoutMs: boundedIntSchema({
      label: 'media.vision.timeoutMs',
      min: 100,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_MEDIA_VISION_CONFIG.timeoutMs,
      unitHint: '毫秒',
    }),
    maxDescriptionChars: boundedIntSchema({
      label: 'media.vision.maxDescriptionChars',
      min: 10,
      max: 500,
      defaultValue: DEFAULT_MEDIA_VISION_CONFIG.maxDescriptionChars,
      unitHint: '字符',
    }),
    waitOnReplyMs: z
      .number({ error: 'media.vision.waitOnReplyMs 必须为非负整数（毫秒）' })
      .refine(Number.isFinite, 'media.vision.waitOnReplyMs 必须为有限整数')
      .int('media.vision.waitOnReplyMs 必须为整数')
      .min(0, 'media.vision.waitOnReplyMs 不能为负数')
      .max(60_000, 'media.vision.waitOnReplyMs 不能超过 60000')
      .default(DEFAULT_MEDIA_VISION_CONFIG.waitOnReplyMs),
    maxOutputTokens: boundedIntSchema({
      label: 'media.vision.maxOutputTokens',
      min: 16,
      max: 4096,
      defaultValue: DEFAULT_MEDIA_VISION_CONFIG.maxOutputTokens,
      unitHint: 'token',
    }),
  })
  .default(() => createDefaultMediaVisionConfig());
export type MediaVisionConfig = z.infer<typeof MediaVisionConfigSchema>;

export const DEFAULT_MEDIA_CONFIG = {
  enabled: true,
  maxFileBytes: 10 * 1024 * 1024,
  downloadTimeoutMs: 15_000,
  maxConcurrency: 3,
  maxQueueSize: 32,
  maxTotalBytes: 512 * 1024 * 1024,
  retentionDays: 7,
  maxRedirects: 3,
  allowedHosts: [...DEFAULT_ALLOWED_MEDIA_HOSTS],
  vision: { ...DEFAULT_MEDIA_VISION_CONFIG },
};

export function createDefaultMediaConfig(): MediaConfig {
  return {
    ...DEFAULT_MEDIA_CONFIG,
    allowedHosts: [...DEFAULT_ALLOWED_MEDIA_HOSTS],
    vision: createDefaultMediaVisionConfig(),
  };
}

export const MediaConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_MEDIA_CONFIG.enabled),
    maxFileBytes: boundedIntSchema({
      label: 'media.maxFileBytes',
      min: 1024,
      max: 100 * 1024 * 1024,
      defaultValue: DEFAULT_MEDIA_CONFIG.maxFileBytes,
      unitHint: '字节',
    }),
    downloadTimeoutMs: boundedIntSchema({
      label: 'media.downloadTimeoutMs',
      min: 100,
      max: MAX_SAFE_TIMER_MS,
      defaultValue: DEFAULT_MEDIA_CONFIG.downloadTimeoutMs,
      unitHint: '毫秒',
    }),
    maxConcurrency: boundedIntSchema({
      label: 'media.maxConcurrency',
      min: 1,
      max: 32,
      defaultValue: DEFAULT_MEDIA_CONFIG.maxConcurrency,
      unitHint: '并发数',
    }),
    maxQueueSize: boundedIntSchema({
      label: 'media.maxQueueSize',
      min: 1,
      max: 10_000,
      defaultValue: DEFAULT_MEDIA_CONFIG.maxQueueSize,
      unitHint: '条',
    }),
    maxTotalBytes: boundedIntSchema({
      label: 'media.maxTotalBytes',
      min: 1024,
      max: 100 * 1024 * 1024 * 1024,
      defaultValue: DEFAULT_MEDIA_CONFIG.maxTotalBytes,
      unitHint: '字节',
    }),
    retentionDays: boundedIntSchema({
      label: 'media.retentionDays',
      min: 1,
      max: 3650,
      defaultValue: DEFAULT_MEDIA_CONFIG.retentionDays,
      unitHint: '天',
    }),
    maxRedirects: z
      .number({ error: 'media.maxRedirects 必须为非负整数（次数）' })
      .refine(Number.isFinite, 'media.maxRedirects 必须为有限整数')
      .int('media.maxRedirects 必须为整数')
      .min(0, 'media.maxRedirects 不能为负数')
      .max(10, 'media.maxRedirects 不能超过 10')
      .default(DEFAULT_MEDIA_CONFIG.maxRedirects),
    allowedHosts: z.array(MediaAllowedHostSchema).default(() => [...DEFAULT_ALLOWED_MEDIA_HOSTS]),
    vision: MediaVisionConfigSchema,
  })
  .default(() => createDefaultMediaConfig());
export type MediaConfig = z.infer<typeof MediaConfigSchema>;

export const StickerScopeSchema = z.enum(['group', 'global']);
export type StickerScope = z.infer<typeof StickerScopeSchema>;

export const DEFAULT_STICKERS_SEND_CONFIG = {
  enabled: false,
  cooldownMs: 60_000,
  allowGif: true,
} as const;

export function createDefaultStickersSendConfig(): StickersSendConfig {
  return { ...DEFAULT_STICKERS_SEND_CONFIG };
}

export const StickersSendConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_STICKERS_SEND_CONFIG.enabled),
    cooldownMs: z
      .number({ error: 'stickers.send.cooldownMs 必须为非负整数（毫秒）' })
      .refine(Number.isFinite, 'stickers.send.cooldownMs 必须为有限整数')
      .int('stickers.send.cooldownMs 必须为整数')
      .min(0, 'stickers.send.cooldownMs 不能为负数')
      .max(MAX_SAFE_TIMER_MS, `stickers.send.cooldownMs 不能超过 ${MAX_SAFE_TIMER_MS}`)
      .default(DEFAULT_STICKERS_SEND_CONFIG.cooldownMs),
    allowGif: z.boolean().default(DEFAULT_STICKERS_SEND_CONFIG.allowGif),
  })
  .default(() => createDefaultStickersSendConfig());
export type StickersSendConfig = z.infer<typeof StickersSendConfigSchema>;

export const DEFAULT_STICKERS_CONFIG = {
  enabled: false,
  maxCount: 500,
  maxTotalBytes: 256 * 1024 * 1024,
  minAppearancesForStatic: 2,
  collectFromBots: false,
  scope: 'group' as StickerScope,
  cooldownMs: 300_000,
  recentPenaltyWindowMs: 3_600_000,
  maxFileBytes: 5 * 1024 * 1024,
  send: { ...DEFAULT_STICKERS_SEND_CONFIG },
} as const;

export function createDefaultStickersConfig(): StickersConfig {
  return {
    ...DEFAULT_STICKERS_CONFIG,
    send: createDefaultStickersSendConfig(),
  };
}

export const StickersConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_STICKERS_CONFIG.enabled),
    maxCount: boundedIntSchema({
      label: 'stickers.maxCount',
      min: 1,
      max: 100_000,
      defaultValue: DEFAULT_STICKERS_CONFIG.maxCount,
      unitHint: '条',
    }),
    maxTotalBytes: boundedIntSchema({
      label: 'stickers.maxTotalBytes',
      min: 1024,
      max: 100 * 1024 * 1024 * 1024,
      defaultValue: DEFAULT_STICKERS_CONFIG.maxTotalBytes,
      unitHint: '字节',
    }),
    minAppearancesForStatic: boundedIntSchema({
      label: 'stickers.minAppearancesForStatic',
      min: 1,
      max: 1_000,
      defaultValue: DEFAULT_STICKERS_CONFIG.minAppearancesForStatic,
      unitHint: '次',
    }),
    collectFromBots: z.boolean().default(DEFAULT_STICKERS_CONFIG.collectFromBots),
    scope: StickerScopeSchema.default(DEFAULT_STICKERS_CONFIG.scope),
    cooldownMs: z
      .number({ error: 'stickers.cooldownMs 必须为非负整数（毫秒）' })
      .refine(Number.isFinite, 'stickers.cooldownMs 必须为有限整数')
      .int('stickers.cooldownMs 必须为整数')
      .min(0, 'stickers.cooldownMs 不能为负数')
      .max(MAX_SAFE_TIMER_MS, `stickers.cooldownMs 不能超过 ${MAX_SAFE_TIMER_MS}`)
      .default(DEFAULT_STICKERS_CONFIG.cooldownMs),
    recentPenaltyWindowMs: z
      .number({ error: 'stickers.recentPenaltyWindowMs 必须为非负整数（毫秒）' })
      .refine(Number.isFinite, 'stickers.recentPenaltyWindowMs 必须为有限整数')
      .int('stickers.recentPenaltyWindowMs 必须为整数')
      .min(0, 'stickers.recentPenaltyWindowMs 不能为负数')
      .max(MAX_SAFE_TIMER_MS, `stickers.recentPenaltyWindowMs 不能超过 ${MAX_SAFE_TIMER_MS}`)
      .default(DEFAULT_STICKERS_CONFIG.recentPenaltyWindowMs),
    maxFileBytes: boundedIntSchema({
      label: 'stickers.maxFileBytes',
      min: 1024,
      max: 100 * 1024 * 1024,
      defaultValue: DEFAULT_STICKERS_CONFIG.maxFileBytes,
      unitHint: '字节',
    }),
    send: StickersSendConfigSchema,
  })
  .default(() => createDefaultStickersConfig());
export type StickersConfig = z.infer<typeof StickersConfigSchema>;

export const MAX_TOOL_TIMEOUT_MS = 8_000;
export const MAX_TOOL_RESULT_BYTES = 4_096;
export const MAX_TOOL_CALLS_PER_MINUTE = 6;

export const DEFAULT_TOOLS_CONFIG = {
  enabled: false,
  maxRounds: 2,
  maxCallsPerRound: 2,
  allowOnProactive: false,
  dailyMaxCalls: 200,
  timeoutMs: MAX_TOOL_TIMEOUT_MS,
  maxResultBytes: MAX_TOOL_RESULT_BYTES,
  maxCallsPerMinute: MAX_TOOL_CALLS_PER_MINUTE,
} as const;

export function createDefaultToolsConfig(): ToolsConfig {
  return { ...DEFAULT_TOOLS_CONFIG };
}

export const ToolsConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_TOOLS_CONFIG.enabled),
    maxRounds: boundedIntSchema({
      label: 'tools.maxRounds',
      min: 1,
      max: 10,
      defaultValue: DEFAULT_TOOLS_CONFIG.maxRounds,
      unitHint: '轮',
    }),
    maxCallsPerRound: boundedIntSchema({
      label: 'tools.maxCallsPerRound',
      min: 1,
      max: 10,
      defaultValue: DEFAULT_TOOLS_CONFIG.maxCallsPerRound,
      unitHint: '次/轮',
    }),
    allowOnProactive: z.boolean().default(DEFAULT_TOOLS_CONFIG.allowOnProactive),
    dailyMaxCalls: boundedIntSchema({
      label: 'tools.dailyMaxCalls',
      min: 1,
      max: 100_000,
      defaultValue: DEFAULT_TOOLS_CONFIG.dailyMaxCalls,
      unitHint: '次/天',
    }),
    timeoutMs: boundedIntSchema({
      label: 'tools.timeoutMs',
      min: 100,
      max: MAX_TOOL_TIMEOUT_MS,
      defaultValue: DEFAULT_TOOLS_CONFIG.timeoutMs,
      unitHint: '毫秒（上限 8000，仅可收紧不可放宽）',
    }),
    maxResultBytes: boundedIntSchema({
      label: 'tools.maxResultBytes',
      min: 64,
      max: MAX_TOOL_RESULT_BYTES,
      defaultValue: DEFAULT_TOOLS_CONFIG.maxResultBytes,
      unitHint: '字节（上限 4096，仅可收紧不可放宽）',
    }),
    maxCallsPerMinute: boundedIntSchema({
      label: 'tools.maxCallsPerMinute',
      min: 1,
      max: MAX_TOOL_CALLS_PER_MINUTE,
      defaultValue: DEFAULT_TOOLS_CONFIG.maxCallsPerMinute,
      unitHint: '次/分钟（上限 6，仅可收紧不可放宽）',
    }),
  })
  .default(() => createDefaultToolsConfig());
export type ToolsConfig = z.infer<typeof ToolsConfigSchema>;

export const DEFAULT_MEMORY_SUMMARY_CONFIG = {
  minNewMessages: 60,
  minIntervalMinutes: 30,
  maxChars: 600,
} as const;

export const DEFAULT_MEMORY_PROFILES_CONFIG = {
  enabled: false,
  maxCharsPerMember: 300,
  maxMembersInjected: 6,
  expireDays: 60,
} as const;

export const DEFAULT_MEMORY_CONFIG = {
  enabled: false,
  privacyFilter: true,
  summary: { ...DEFAULT_MEMORY_SUMMARY_CONFIG },
  profiles: { ...DEFAULT_MEMORY_PROFILES_CONFIG },
  hourlyMaxTokens: 20_000,
  maxJobInputTokens: 6_000,
} as const;

export const MemorySummaryConfigSchema = z
  .strictObject({
    minNewMessages: boundedIntSchema({
      label: 'memory.summary.minNewMessages',
      min: 10,
      max: 1000,
      defaultValue: DEFAULT_MEMORY_SUMMARY_CONFIG.minNewMessages,
      unitHint: '条',
    }),
    minIntervalMinutes: boundedIntSchema({
      label: 'memory.summary.minIntervalMinutes',
      min: 1,
      max: 1440,
      defaultValue: DEFAULT_MEMORY_SUMMARY_CONFIG.minIntervalMinutes,
      unitHint: '分钟',
    }),
    maxChars: boundedIntSchema({
      label: 'memory.summary.maxChars',
      min: 100,
      max: 2000,
      defaultValue: DEFAULT_MEMORY_SUMMARY_CONFIG.maxChars,
      unitHint: '字符（存储层上限 2000，仅可收紧不可放宽）',
    }),
  })
  .default(() => ({ ...DEFAULT_MEMORY_SUMMARY_CONFIG }));
export type MemorySummaryConfig = z.infer<typeof MemorySummaryConfigSchema>;

export const MemoryProfilesConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_MEMORY_PROFILES_CONFIG.enabled),
    maxCharsPerMember: boundedIntSchema({
      label: 'memory.profiles.maxCharsPerMember',
      min: 50,
      max: 1000,
      defaultValue: DEFAULT_MEMORY_PROFILES_CONFIG.maxCharsPerMember,
      unitHint: '字符（存储层上限 1000，仅可收紧不可放宽）',
    }),
    maxMembersInjected: boundedIntSchema({
      label: 'memory.profiles.maxMembersInjected',
      min: 1,
      max: 20,
      defaultValue: DEFAULT_MEMORY_PROFILES_CONFIG.maxMembersInjected,
      unitHint: '人',
    }),
    expireDays: boundedIntSchema({
      label: 'memory.profiles.expireDays',
      min: 7,
      max: 365,
      defaultValue: DEFAULT_MEMORY_PROFILES_CONFIG.expireDays,
      unitHint: '天',
    }),
  })
  .default(() => ({ ...DEFAULT_MEMORY_PROFILES_CONFIG }));
export type MemoryProfilesConfig = z.infer<typeof MemoryProfilesConfigSchema>;

/**
 * Memory config is always present and defaults to disabled.
 * A YAML file that only contains `llm` therefore still loads.
 */
export const MemoryConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_MEMORY_CONFIG.enabled),
    privacyFilter: z.boolean().default(DEFAULT_MEMORY_CONFIG.privacyFilter),
    summary: MemorySummaryConfigSchema,
    profiles: MemoryProfilesConfigSchema,
    hourlyMaxTokens: boundedIntSchema({
      label: 'memory.hourlyMaxTokens',
      min: 1000,
      max: 500_000,
      defaultValue: DEFAULT_MEMORY_CONFIG.hourlyMaxTokens,
      unitHint: 'token/小时',
    }),
    maxJobInputTokens: boundedIntSchema({
      label: 'memory.maxJobInputTokens',
      min: 1000,
      max: 50_000,
      defaultValue: DEFAULT_MEMORY_CONFIG.maxJobInputTokens,
      unitHint: 'token',
    }),
  })
  .default(() => createDefaultMemoryConfig());
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;

export function createDefaultMemoryConfig(): MemoryConfig {
  return {
    ...DEFAULT_MEMORY_CONFIG,
    summary: { ...DEFAULT_MEMORY_SUMMARY_CONFIG },
    profiles: { ...DEFAULT_MEMORY_PROFILES_CONFIG },
  };
}

export const SEARCH_PROVIDER_KINDS = ['tavily', 'deepseek'] as const;
export const SearchProviderKindSchema = z.enum(SEARCH_PROVIDER_KINDS);
export type SearchProviderKind = z.infer<typeof SearchProviderKindSchema>;

export const DEFAULT_SEARCH_DAILY_MAX_CALLS = 50;
export const DEFAULT_SEARCH_MAX_RESULTS = 5;

export const SearchConfigSchema = z
  .strictObject({
    provider: SearchProviderKindSchema,
    secretEnv: z
      .string()
      .trim()
      .regex(ENV_VAR_NAME_PATTERN, 'search.secretEnv must be a valid environment variable name')
      .optional(),
    secretFile: z.string().trim().min(1, 'search.secretFile must not be empty').optional(),
    dailyMaxCalls: boundedIntSchema({
      label: 'search.dailyMaxCalls',
      min: 1,
      max: 1_000,
      defaultValue: DEFAULT_SEARCH_DAILY_MAX_CALLS,
      unitHint: '次/天',
    }),
    maxResults: boundedIntSchema({
      label: 'search.maxResults',
      min: 1,
      max: 5,
      defaultValue: DEFAULT_SEARCH_MAX_RESULTS,
      unitHint: '条/次（上限 5）',
    }),
    model: z.string().trim().min(1, 'search.model must not be empty').max(128).optional(),
  })
  .superRefine((search, ctx) => {
    if (search.secretEnv !== undefined && search.secretFile !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['secretFile'],
        message: 'search.secretEnv and search.secretFile are mutually exclusive',
      });
    }
  });
export type SearchConfig = z.infer<typeof SearchConfigSchema>;

export const DEFAULT_SHADOW_COMPARISON_CONFIG = {
  enabled: false,
  maxGroups: 3,
  maxTrackedMessagesPerGroup: 64,
  maxOpportunitiesPerGroup: 128,
  maxPendingWindowsPerGroup: 8,
  maxInboundEventsPerMinute: 120,
  maxFlushStepsPerEvent: 8,
} as const;

export const ShadowComparisonConfigSchema = z
  .strictObject({
    enabled: z.boolean().default(DEFAULT_SHADOW_COMPARISON_CONFIG.enabled),
    maxGroups: boundedIntSchema({
      label: 'shadowComparison.maxGroups',
      min: 1,
      max: 10,
      defaultValue: DEFAULT_SHADOW_COMPARISON_CONFIG.maxGroups,
      unitHint: '群',
    }),
    maxTrackedMessagesPerGroup: boundedIntSchema({
      label: 'shadowComparison.maxTrackedMessagesPerGroup',
      min: 8,
      max: 256,
      defaultValue: DEFAULT_SHADOW_COMPARISON_CONFIG.maxTrackedMessagesPerGroup,
      unitHint: '条/群',
    }),
    maxOpportunitiesPerGroup: boundedIntSchema({
      label: 'shadowComparison.maxOpportunitiesPerGroup',
      min: 8,
      max: 512,
      defaultValue: DEFAULT_SHADOW_COMPARISON_CONFIG.maxOpportunitiesPerGroup,
      unitHint: '个/群',
    }),
    maxPendingWindowsPerGroup: boundedIntSchema({
      label: 'shadowComparison.maxPendingWindowsPerGroup',
      min: 1,
      max: 32,
      defaultValue: DEFAULT_SHADOW_COMPARISON_CONFIG.maxPendingWindowsPerGroup,
      unitHint: '个/群',
    }),
    maxInboundEventsPerMinute: boundedIntSchema({
      label: 'shadowComparison.maxInboundEventsPerMinute',
      min: 1,
      max: 1_000,
      defaultValue: DEFAULT_SHADOW_COMPARISON_CONFIG.maxInboundEventsPerMinute,
      unitHint: '条/分钟/群',
    }),
    maxFlushStepsPerEvent: boundedIntSchema({
      label: 'shadowComparison.maxFlushStepsPerEvent',
      min: 1,
      max: 32,
      defaultValue: DEFAULT_SHADOW_COMPARISON_CONFIG.maxFlushStepsPerEvent,
      unitHint: '步/事件',
    }),
  })
  .default({ ...DEFAULT_SHADOW_COMPARISON_CONFIG });
export type ShadowComparisonConfig = z.infer<typeof ShadowComparisonConfigSchema>;

export const RawAppConfigSchema = z
  .strictObject({
    adapter: AdapterKindSchema.default(DEFAULT_ADAPTER_KIND),
    llm: z.strictObject({
      providers: z.array(LlmProviderInputSchema).min(1, 'At least one LLM provider is required'),
      slots: LlmSlotsSchema,
    }),
    store: StoreConfigInputSchema.default({}),
    groups: GroupsConfigSchema.default({ allowlist: [] }),
    logging: LoggingConfigSchema.default({ level: 'info', format: 'pretty', timestamp: 'time' }),
    persona: PersonaConfigInputSchema.default({}),
    behavior: BehaviorConfigSchema,
    budget: BudgetConfigSchema,
    send: SendConfigSchema,
    humanize: HumanizeConfigSchema,
    admin: AdminConfigSchema,
    qqbot: QqbotConfigSchema,
    media: MediaConfigSchema,
    stickers: StickersConfigSchema,
    tools: ToolsConfigSchema,
    memory: MemoryConfigSchema,
    search: SearchConfigSchema.optional(),
    shadowComparison: ShadowComparisonConfigSchema,
  })
  .superRefine((data, ctx) => {
    const providerNames = new Set<string>();
    const normalizedNames = new Map<string, string>();

    data.llm.providers.forEach((provider, index) => {
      if (providerNames.has(provider.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['llm', 'providers', index, 'name'],
          message: `Duplicate provider name: ${provider.name}`,
        });
      }
      providerNames.add(provider.name);

      const normalized = normalizeEnvProviderKey(provider.name);
      if (normalized.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['llm', 'providers', index, 'name'],
          message: `Provider name "${provider.name}" has no alphanumeric characters for environment mapping`,
        });
      } else {
        const existingName = normalizedNames.get(normalized);
        if (existingName !== undefined && existingName !== provider.name) {
          ctx.addIssue({
            code: 'custom',
            path: ['llm', 'providers', index, 'name'],
            message: `Provider name "${provider.name}" collides with "${existingName}" after normalizing to "${normalized}"`,
          });
        } else {
          normalizedNames.set(normalized, provider.name);
        }
      }

      if (provider.apiKey === undefined && provider.apiKeyEnv === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['llm', 'providers', index, 'apiKey'],
          message: 'Either apiKey or apiKeyEnv must be provided',
        });
      }
    });

    const slotEntries = [
      ['chat', data.llm.slots.chat],
      ['vision', data.llm.slots.vision],
      ['gate', data.llm.slots.gate],
      ['translate', data.llm.slots.translate],
      ['memory', data.llm.slots.memory],
      ['embedding', data.llm.slots.embedding],
    ] as const;
    const systemOneProviderNames = new Set(
      data.llm.providers
        .filter((provider) => provider.kind === 'systemone')
        .map((provider) => provider.name),
    );

    for (const [slotName, slot] of slotEntries) {
      if (slot !== undefined && !providerNames.has(slot.provider)) {
        ctx.addIssue({
          code: 'custom',
          path: ['llm', 'slots', slotName, 'provider'],
          message: `Unknown provider "${slot.provider}" referenced by slot "${slotName}"`,
        });
      }
      if (slot !== undefined && slotName !== 'gate' && systemOneProviderNames.has(slot.provider)) {
        ctx.addIssue({
          code: 'custom',
          path: ['llm', 'slots', slotName, 'provider'],
          message: `SystemOne 决策模型提供方 "${slot.provider}" 仅支持绑定到 gate 槽位（不支持 "${slotName}" 槽位）`,
        });
      }
    }

    if (data.adapter === 'qqbot' && !data.qqbot.enabled) {
      ctx.addIssue({
        code: 'custom',
        path: ['qqbot', 'enabled'],
        message:
          'adapter 为 "qqbot" 时必须在 qqbot.enabled 中显式设为 true（不能设为或保留 false）',
      });
      if (data.qqbot.appId.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['qqbot', 'appId'],
          message: 'qqbot.appId is required when adapter is "qqbot"',
        });
      }
      if (data.qqbot.secretEnv === undefined && data.qqbot.secretFile === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['qqbot', 'secretEnv'],
          message: 'Either qqbot.secretEnv or qqbot.secretFile is required when adapter is "qqbot"',
        });
      }
    }

    const knownBotIdSet = new Set(data.behavior.knownBotIds);
    data.admin.users.forEach((principal, index) => {
      if (knownBotIdSet.has(principal.userId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['admin', 'users', index, 'userId'],
          message: `管理员条目 "${principal.userId}" 不能同时列入 behavior.knownBotIds（机器人账号不得持有管理指令权限）`,
        });
      }
    });

    if (data.qqbot.allowAllGroups && data.groups.allowlist.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['qqbot', 'allowAllGroups'],
        message: 'qqbot.allowAllGroups 与非空 groups.allowlist 互斥，不能同时配置',
      });
    }

    if (data.qqbot.allowSend && !data.qqbot.allowAllGroups && data.groups.allowlist.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['qqbot', 'allowSend'],
        message:
          '启用 qqbot.allowSend 时必须在 groups.allowlist 中至少配置一个群 group_openid，或显式开启 qqbot.allowAllGroups（可用 ir1s qqbot-probe --list-groups 获取）',
      });
    }
  });

export type RawAppConfig = z.infer<typeof RawAppConfigSchema>;
export type LlmSlotConfig = z.infer<typeof LlmSlotSchema>;
export type LlmSlotsConfig = z.infer<typeof LlmSlotsSchema>;
export type GroupsConfig = z.infer<typeof GroupsConfigSchema>;
export type LoggingLevel = z.infer<typeof LoggingLevelSchema>;
export type LoggingFormat = z.infer<typeof LoggingFormatSchema>;
export type LoggingConfig = z.infer<typeof LoggingConfigSchema>;

export type ApiKeySource = 'env' | 'config';

export interface LlmProviderConfig {
  name: string;
  kind: LlmProviderKind;
  baseUrl: string;
  apiKey: string;
  apiKeyEnv?: string;
  apiKeySource: ApiKeySource;
  headers?: Record<string, string>;
  maxTokensParam?: OpenAiMaxTokensParam;
  instructionRole?: OpenAiInstructionRole;
  protocolMode?: LlmProtocolMode;
}

export interface RedactedLlmProviderConfig {
  name: string;
  kind: LlmProviderKind;
  baseUrl: string;
  apiKey: string;
  apiKeyEnv?: string;
  apiKeySource: ApiKeySource;
  headers?: Record<string, string>;
  maxTokensParam?: OpenAiMaxTokensParam;
  instructionRole?: OpenAiInstructionRole;
  protocolMode?: LlmProtocolMode;
}

export interface StoreConfig {
  dataDir: string;
}

export interface PersonaConfig {
  file: string | null;
}

export interface AppConfig {
  adapter: AdapterKind;
  llm: {
    providers: LlmProviderConfig[];
    slots: LlmSlotsConfig;
  };
  store: StoreConfig;
  groups: GroupsConfig;
  logging: LoggingConfig;
  persona: PersonaConfig;
  behavior: BehaviorConfig;
  budget: BudgetConfig;
  send: SendConfig;
  humanize: HumanizeConfig;
  admin: AdminConfig;
  qqbot: QqbotConfig;
  media: MediaConfig;
  stickers: StickersConfig;
  tools: ToolsConfig;
  memory: MemoryConfig;
  /** Absent means the web search tool is disabled. */
  search?: SearchConfig;
  shadowComparison: ShadowComparisonConfig;
}

export interface LlmSlotInput {
  provider: string;
  model: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  maxTokensParam?: OpenAiMaxTokensParam;
  instructionRole?: OpenAiInstructionRole;
  protocolMode?: LlmProtocolMode;
}

export interface CreateAppConfigOptions {
  adapter?: AdapterKind;
  llm: {
    providers: LlmProviderConfig[];
    slots: {
      chat: LlmSlotInput;
      vision: LlmSlotInput;
      gate?: LlmSlotInput;
      translate?: LlmSlotInput;
      memory?: LlmSlotInput;
      embedding?: LlmSlotInput;
    };
  };
  store?: Partial<StoreConfig>;
  groups?: Partial<GroupsConfig>;
  logging?: Partial<LoggingConfig>;
  persona?: Partial<PersonaConfig>;
  behavior?: BehaviorConfigOverrides;
  budget?: Partial<BudgetConfig>;
  send?: Partial<SendConfig>;
  humanize?: Partial<HumanizeConfig>;
  admin?: Partial<AdminConfig>;
  qqbot?: Partial<QqbotConfig>;
  media?: Omit<Partial<MediaConfig>, 'vision'> & { vision?: Partial<MediaVisionConfig> };
  stickers?: Omit<Partial<StickersConfig>, 'send'> & { send?: Partial<StickersSendConfig> };
  tools?: Partial<ToolsConfig>;
  memory?: MemoryConfigOverrides;
  search?: SearchConfig;
  shadowComparison?: Partial<ShadowComparisonConfig>;
}

/** Nested overrides accepted when building a config without going through YAML. */
export type BehaviorConfigOverrides = Omit<
  Partial<BehaviorConfig>,
  | 'conversationContinuation'
  | 'semanticJudgment'
  | 'semanticRetrieval'
  | 'socialDecision'
  | 'dynamicTiming'
  | 'moodAndEnergy'
  | 'socialRelationships'
  | 'backgroundReflection'
  | 'personaParticipation'
> & {
  personaParticipation?: Partial<PersonaParticipationConfig>;
  conversationContinuation?: Partial<ConversationContinuationConfig>;
  semanticJudgment?: Partial<SemanticJudgmentConfig>;
  semanticRetrieval?: Partial<SemanticRetrievalConfig>;
  socialDecision?: Partial<SocialDecisionConfig>;
  dynamicTiming?: Partial<DynamicTimingConfig>;
  moodAndEnergy?: Partial<MoodAndEnergyConfig>;
  socialRelationships?: Partial<SocialRelationshipsConfig>;
  backgroundReflection?: Partial<BackgroundReflectionConfig>;
};

/** Nested overrides accepted when building a config without going through YAML. */
export interface MemoryConfigOverrides {
  enabled?: boolean;
  privacyFilter?: boolean;
  summary?: Partial<MemorySummaryConfig>;
  profiles?: Partial<MemoryProfilesConfig>;
  hourlyMaxTokens?: number;
  maxJobInputTokens?: number;
}

function normalizeSlotInput(slot: LlmSlotInput): LlmSlotConfig {
  return {
    provider: slot.provider,
    model: slot.model,
    contextWindow: slot.contextWindow ?? DEFAULT_LLM_CONTEXT_WINDOW,
    maxOutputTokens: slot.maxOutputTokens ?? DEFAULT_LLM_MAX_OUTPUT_TOKENS,
    ...(slot.maxTokensParam !== undefined ? { maxTokensParam: slot.maxTokensParam } : {}),
    ...(slot.instructionRole !== undefined ? { instructionRole: slot.instructionRole } : {}),
    ...(slot.protocolMode !== undefined ? { protocolMode: slot.protocolMode } : {}),
  };
}

/**
 * Builds a complete AppConfig from minimal LLM settings plus optional section overrides.
 * Used by tests and callers so adding future config sections with defaults does not break
 * unrelated call sites.
 */
export function createAppConfigWithDefaults(options: CreateAppConfigOptions): AppConfig {
  const defaultBehavior = createDefaultBehaviorConfig();
  const defaultBudget = createDefaultBudgetConfig();
  const defaultSend = createDefaultSendConfig();
  const defaultHumanize = createDefaultHumanizeConfig();
  const defaultAdmin = createDefaultAdminConfig();
  const defaultQqbot = createDefaultQqbotConfig();
  const defaultMedia = createDefaultMediaConfig();
  const defaultStickers = createDefaultStickersConfig();
  const defaultTools = createDefaultToolsConfig();
  const defaultMemory = createDefaultMemoryConfig();
  const defaultShadowComparison = { ...DEFAULT_SHADOW_COMPARISON_CONFIG };

  return {
    adapter: options.adapter ?? DEFAULT_ADAPTER_KIND,
    llm: {
      providers: options.llm.providers,
      slots: {
        chat: normalizeSlotInput(options.llm.slots.chat),
        vision: normalizeSlotInput(options.llm.slots.vision),
        ...(options.llm.slots.gate !== undefined
          ? { gate: normalizeSlotInput(options.llm.slots.gate) }
          : {}),
        ...(options.llm.slots.translate !== undefined
          ? { translate: normalizeSlotInput(options.llm.slots.translate) }
          : {}),
        ...(options.llm.slots.memory !== undefined
          ? { memory: normalizeSlotInput(options.llm.slots.memory) }
          : {}),
        ...(options.llm.slots.embedding !== undefined
          ? { embedding: normalizeSlotInput(options.llm.slots.embedding) }
          : {}),
      },
    },
    store: {
      dataDir: options.store?.dataDir ?? `/tmp/${APP_SLUG}-data`,
    },
    groups: {
      allowlist: options.groups?.allowlist ? [...options.groups.allowlist] : [],
    },
    logging: {
      level: options.logging?.level ?? 'info',
      format: options.logging?.format ?? 'pretty',
      timestamp: options.logging?.timestamp ?? 'time',
    },
    persona: {
      file: options.persona?.file ?? null,
    },
    behavior: {
      ...defaultBehavior,
      ...options.behavior,
      aliases: options.behavior?.aliases ? [...options.behavior.aliases] : defaultBehavior.aliases,
      blacklistUserIds: options.behavior?.blacklistUserIds
        ? [...options.behavior.blacklistUserIds]
        : defaultBehavior.blacklistUserIds,
      knownBotIds: options.behavior?.knownBotIds
        ? [...options.behavior.knownBotIds]
        : defaultBehavior.knownBotIds,
      speakerReplyLoopBreaker: options.behavior?.speakerReplyLoopBreaker
        ? {
            ...defaultBehavior.speakerReplyLoopBreaker,
            ...options.behavior.speakerReplyLoopBreaker,
          }
        : defaultBehavior.speakerReplyLoopBreaker,
      mentionQuota: options.behavior?.mentionQuota
        ? { ...defaultBehavior.mentionQuota, ...options.behavior.mentionQuota }
        : defaultBehavior.mentionQuota,
      botMentionQuota: options.behavior?.botMentionQuota
        ? { ...defaultBehavior.botMentionQuota, ...options.behavior.botMentionQuota }
        : defaultBehavior.botMentionQuota,
      postResponseIntentRetention: options.behavior?.postResponseIntentRetention
        ? {
            ...defaultBehavior.postResponseIntentRetention,
            ...options.behavior.postResponseIntentRetention,
          }
        : defaultBehavior.postResponseIntentRetention,
      personaParticipation: options.behavior?.personaParticipation
        ? {
            ...defaultBehavior.personaParticipation,
            ...options.behavior.personaParticipation,
          }
        : defaultBehavior.personaParticipation,
      conversationContinuation: options.behavior?.conversationContinuation
        ? {
            ...defaultBehavior.conversationContinuation,
            ...options.behavior.conversationContinuation,
          }
        : defaultBehavior.conversationContinuation,
      semanticJudgment: options.behavior?.semanticJudgment
        ? {
            ...defaultBehavior.semanticJudgment,
            ...options.behavior.semanticJudgment,
          }
        : defaultBehavior.semanticJudgment,
      semanticRetrieval: options.behavior?.semanticRetrieval
        ? {
            ...defaultBehavior.semanticRetrieval,
            ...options.behavior.semanticRetrieval,
          }
        : defaultBehavior.semanticRetrieval,
      socialDecision: options.behavior?.socialDecision
        ? {
            ...defaultBehavior.socialDecision,
            ...options.behavior.socialDecision,
          }
        : defaultBehavior.socialDecision,
      dynamicTiming: options.behavior?.dynamicTiming
        ? {
            ...defaultBehavior.dynamicTiming,
            ...options.behavior.dynamicTiming,
          }
        : defaultBehavior.dynamicTiming,
      moodAndEnergy: options.behavior?.moodAndEnergy
        ? {
            ...defaultBehavior.moodAndEnergy,
            ...options.behavior.moodAndEnergy,
          }
        : defaultBehavior.moodAndEnergy,
      socialRelationships: options.behavior?.socialRelationships
        ? {
            ...defaultBehavior.socialRelationships,
            ...options.behavior.socialRelationships,
          }
        : defaultBehavior.socialRelationships,
      backgroundReflection: options.behavior?.backgroundReflection
        ? {
            ...defaultBehavior.backgroundReflection,
            ...options.behavior.backgroundReflection,
          }
        : defaultBehavior.backgroundReflection,
      tiers: options.behavior?.tiers
        ? {
            quiet: { ...defaultBehavior.tiers.quiet, ...options.behavior.tiers.quiet },
            normal: { ...defaultBehavior.tiers.normal, ...options.behavior.tiers.normal },
            lively: { ...defaultBehavior.tiers.lively, ...options.behavior.tiers.lively },
          }
        : defaultBehavior.tiers,
    },
    budget: {
      ...defaultBudget,
      ...options.budget,
    },
    send: {
      ...defaultSend,
      ...options.send,
    },
    humanize: {
      ...defaultHumanize,
      ...options.humanize,
    },
    admin: {
      ...defaultAdmin,
      ...options.admin,
      users: options.admin?.users ? options.admin.users.map((u) => ({ ...u })) : defaultAdmin.users,
    },
    qqbot: {
      ...defaultQqbot,
      ...options.qqbot,
    },
    media: {
      ...defaultMedia,
      ...options.media,
      allowedHosts: options.media?.allowedHosts
        ? [...options.media.allowedHosts]
        : defaultMedia.allowedHosts,
      vision: {
        ...defaultMedia.vision,
        ...options.media?.vision,
      },
    },
    stickers: {
      ...defaultStickers,
      ...options.stickers,
      send: {
        ...defaultStickers.send,
        ...options.stickers?.send,
      },
    },
    tools: {
      ...defaultTools,
      ...options.tools,
    },
    memory: {
      ...defaultMemory,
      ...options.memory,
      summary: { ...defaultMemory.summary, ...options.memory?.summary },
      profiles: { ...defaultMemory.profiles, ...options.memory?.profiles },
    },
    shadowComparison: {
      ...defaultShadowComparison,
      ...options.shadowComparison,
    },
    ...(options.search !== undefined ? { search: options.search } : {}),
  };
}

export interface RedactedAppConfig {
  adapter: AdapterKind;
  llm: {
    providers: RedactedLlmProviderConfig[];
    slots: LlmSlotsConfig;
  };
  store: StoreConfig;
  groups: GroupsConfig;
  logging: LoggingConfig;
  persona: PersonaConfig;
  behavior: BehaviorConfig;
  budget: BudgetConfig;
  send: SendConfig;
  humanize: HumanizeConfig;
  admin: AdminConfig;
  qqbot: QqbotConfig;
  media: MediaConfig;
  stickers: StickersConfig;
  tools: ToolsConfig;
  memory: MemoryConfig;
  /** Absent means the web search tool is disabled. */
  search?: SearchConfig;
  shadowComparison: ShadowComparisonConfig;
}

export interface ConfigIssue {
  path: string;
  message: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export class ConfigValidationError extends ConfigError {
  public readonly issues: readonly ConfigIssue[];

  constructor(message: string, issues: readonly ConfigIssue[]) {
    super(message);
    this.name = 'ConfigValidationError';
    this.issues = issues;
  }
}

export function formatIssuePath(pathSegments: readonly PropertyKey[]): string {
  if (pathSegments.length === 0) {
    return '<root>';
  }
  return pathSegments.map((segment) => String(segment)).join('.');
}

export function formatZodIssues(
  issues: readonly z.core.$ZodIssue[],
  secrets: readonly string[] = [],
): ConfigIssue[] {
  return issues.map((issue) => ({
    path: formatIssuePath(issue.path),
    message: scrubSecrets(issue.message, secrets),
  }));
}

export function formatConfigValidationMessage(issues: readonly ConfigIssue[]): string {
  const details = issues.map((issue) => `  - ${issue.path}: ${issue.message}`).join('\n');
  return `配置校验失败:\n${details}`;
}
