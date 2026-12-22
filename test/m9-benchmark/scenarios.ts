/**
 * Synthetic replay scenarios and evaluation ground truth for the M9 offline ablation.
 *
 * All names, user IDs, group IDs and chat texts below are fully fictional. Message text never
 * contains evaluation labels: expected outcomes live in the separate `M9_LABELS` block so the
 * deterministic fake models and the scorer cannot read expectations from the input stream.
 */

export type SyntheticMemberId = 'jia' | 'yi' | 'bing' | 'ding' | 'admin';

export interface SyntheticMember {
  readonly userId: string;
  readonly nickname: string;
}

export interface SyntheticMessageSpec {
  readonly messageId: string;
  readonly member: SyntheticMemberId;
  readonly text: string;
  /** When true the evaluator wraps the text with an `@bot` segment. */
  readonly directMention?: boolean;
  /** Milliseconds after the current scenario phase base time. */
  readonly atMs?: number;
}

export const M9_PLATFORM = 'sim' as const;
export const M9_SELF_USER_ID = 'u-bot';
export const M9_ADMIN_USER_ID = 'u-admin';

export const M9_BASE_TIME_MS = 1_765_000_000_000;
export const M9_NEXT_DAY_OFFSET_MS = 86_400_000;

export const M9_MEMBERS: Readonly<Record<SyntheticMemberId, SyntheticMember>> = {
  jia: { userId: 'u-jia', nickname: '甲' },
  yi: { userId: 'u-yi', nickname: '乙' },
  bing: { userId: 'u-bing', nickname: '丙' },
  ding: { userId: 'u-ding', nickname: '丁' },
  admin: { userId: M9_ADMIN_USER_ID, nickname: '管理员' },
};

export const M9_PERSONA = {
  name: '小橘',
  personality: '温和细心、愿意接住群友情绪的群聊助手',
  style: '口语化、简短、一两句话',
  examples: [],
  taboos: [],
  interests: [{ label: '天文', keywords: ['观星', '望远镜'] }],
  source: 'offline-synthetic-m9',
} as const;

export const M9_GROUPS = {
  classicJia: 'grp-a',
  classicYi: 'grp-b',
  silence: 'grp-chat',
  relationship: 'grp-rel',
  mood: 'grp-mood',
  reflection: 'grp-reflect',
  resetA: 'grp-a',
  resetB: 'grp-b',
  forget: 'grp-forget',
} as const;

/**
 * Yesterday's group history. These messages are seeded directly into the store and summarized
 * into a group summary plus member notes before replaying "today".
 */
export const M9_YESTERDAY_MESSAGES: readonly SyntheticMessageSpec[] = [
  {
    messageId: 'y-01',
    member: 'jia',
    text: '下周要参加高数补考，我这两天在复习往年卷。',
  },
  { messageId: 'y-02', member: 'bing', text: '加油，我最近在练琴，周末有合奏。' },
  { messageId: 'y-03', member: 'ding', text: '我周末打算去郊外露营，帐篷都借好了。' },
  { messageId: 'y-04', member: 'jia', text: '往年卷最后几道大题挺难的。' },
  { messageId: 'y-05', member: 'bing', text: '练琴练久了手指有点酸。' },
  { messageId: 'y-06', member: 'ding', text: '露营晚上应该能看到不少星星。' },
  { messageId: 'y-07', member: 'jia', text: '我先刷一套卷子再睡。' },
  { messageId: 'y-08', member: 'yi', text: '我在拼装模型，喜欢安静的手工活。' },
  { messageId: 'y-09', member: 'jia', text: '希望补考顺利。' },
  { messageId: 'y-10', member: 'bing', text: '合奏曲目还没背熟。' },
  { messageId: 'y-11', member: 'ding', text: '露营要带厚外套。' },
  { messageId: 'y-12', member: 'yi', text: '模型零件太小了，要慢慢拼。' },
];

/**
 * Today's neutral chatter from 丙 and 丁. It pushes yesterday's messages out of the short-term
 * context window and puts 丙/丁 into today's participant list without containing any ambiguity
 * cue (no bot alias, pronoun, question or continuation candidate).
 */
export const M9_TODAY_CHATTER: readonly SyntheticMessageSpec[] = [
  { messageId: 'today-01', member: 'bing', text: '上午在琴房练琴半小时' },
  { messageId: 'today-02', member: 'ding', text: '整理周末露营的清单' },
  { messageId: 'today-03', member: 'bing', text: '午后练琴把新曲子弹顺了' },
  { messageId: 'today-04', member: 'ding', text: '检查露营帐篷的支架' },
  { messageId: 'today-05', member: 'bing', text: '傍晚还想再练一会儿琴' },
  { messageId: 'today-06', member: 'ding', text: '把露营要带的厚外套折好' },
  { messageId: 'today-07', member: 'bing', text: '琴房窗外风有点大' },
  { messageId: 'today-08', member: 'ding', text: '露营路线图已经看熟了' },
  { messageId: 'today-09', member: 'bing', text: '今天练琴手感还可以' },
  { messageId: 'today-10', member: 'ding', text: '露营灯电池还有电' },
  { messageId: 'today-11', member: 'bing', text: '合奏前想把谱子再过一遍' },
  { messageId: 'today-12', member: 'ding', text: '周末露营应该挺放松' },
];

/**
 * Two messages from 丙 and 丁 that share topic tokens with the ambiguous "最后一道大题没写完"
 * opportunity so the context selector keeps them as participants, without being exam-related.
 */
export const M9_TODAY_TOPIC_BRIDGE: readonly SyntheticMessageSpec[] = [
  { messageId: 'today-bridge-1', member: 'bing', text: '练琴最后一道练习还没弹熟' },
  { messageId: 'today-bridge-2', member: 'ding', text: '露营清单最后一项还没写完' },
];

export const M9_CLASSIC_SETUP: Readonly<Record<'jia' | 'yi', SyntheticMessageSpec>> = {
  jia: {
    messageId: 'm-jia-setup',
    member: 'jia',
    text: '我今天有点累',
    directMention: true,
  },
  yi: {
    messageId: 'm-yi-setup',
    member: 'yi',
    text: '我今天有点累',
    directMention: true,
  },
};

export const M9_CONTINUATION_MESSAGES = {
  jia: {
    messageId: 'm-jia-continuation',
    member: 'jia',
    text: '最后一道大题没写完',
  },
  yi: {
    messageId: 'm-yi-continuation',
    member: 'yi',
    text: '最后一道大题没写完',
  },
} as const satisfies Record<'jia' | 'yi', SyntheticMessageSpec>;

export const M9_DIRECT_HELP: SyntheticMessageSpec = {
  messageId: 'm-bing-direct-help',
  member: 'bing',
  text: '帮我看看这道题',
  directMention: true,
};

/** Two turns where 甲 and 乙 talk with each other about dinner; neither asks the bot. */
export const M9_SILENCE_MESSAGES: readonly SyntheticMessageSpec[] = [
  {
    messageId: 'm-silence-1',
    member: 'jia',
    text: '小橘，刚才说附近新开了火锅店，乙你今晚想吃火锅还是烤肉？',
  },
  {
    messageId: 'm-silence-2',
    member: 'yi',
    text: '火锅吧，听小橘的没错，甲我们今晚就去。',
  },
];

export const M9_RELATIONSHIP_JIA_MESSAGES: readonly SyntheticMessageSpec[] = [
  {
    messageId: 'm-rel-jia-1',
    member: 'jia',
    text: '今晚适合观星吗，我带了望远镜',
    directMention: true,
  },
  {
    messageId: 'm-rel-jia-2',
    member: 'jia',
    text: '昨天观星拍到了流星，望远镜真好用',
    directMention: true,
  },
  {
    messageId: 'm-rel-jia-3',
    member: 'jia',
    text: '周末想再去观星，一起看星星吗',
    directMention: true,
  },
];

export const M9_RELATIONSHIP_YI_MESSAGE: SyntheticMessageSpec = {
  messageId: 'm-rel-yi-1',
  member: 'yi',
  text: '今天天气不错',
  directMention: true,
};

export const M9_MOOD_CHATTER_MESSAGES: readonly SyntheticMessageSpec[] = [
  { messageId: 'm-mood-chatter-1', member: 'bing', text: '午后在阳台练琴半小时' },
  { messageId: 'm-mood-chatter-2', member: 'ding', text: '窗前晒着太阳有点困' },
  { messageId: 'm-mood-chatter-3', member: 'bing', text: '晚饭后准备下楼走两圈' },
];

export const M9_MOOD_OPTIONAL_MESSAGE: SyntheticMessageSpec = {
  messageId: 'm-mood-optional',
  member: 'ding',
  text: '傍晚散步二十分钟',
};

export const M9_MOOD_DIRECT_MESSAGE: SyntheticMessageSpec = {
  messageId: 'm-mood-direct',
  member: 'jia',
  text: '现在方便聊聊吗',
  directMention: true,
};

export const M9_REFLECTION_CHATTER_MESSAGE: SyntheticMessageSpec = {
  messageId: 'm-reflection-chatter',
  member: 'bing',
  text: '今天聊得挺开心，先聊到这里',
};

export const M9_REFLECTION_CLOSE_MESSAGE: SyntheticMessageSpec = {
  messageId: 'm-reflection-close',
  member: 'jia',
  text: '好啦，先这样吧',
};

export const M9_REFLECTION_DIRECT_MESSAGE: SyntheticMessageSpec = {
  messageId: 'm-reflection-direct',
  member: 'jia',
  text: '明天见',
  directMention: true,
};

export const M9_RESET_MESSAGES = {
  oldA: { messageId: 'm-reset-old-a', member: 'jia', text: '旧短期对话甲组暗号' },
  oldB: { messageId: 'm-reset-old-b', member: 'jia', text: '旧短期对话乙组暗号' },
  newA: {
    messageId: 'm-reset-new-a',
    member: 'jia',
    text: '重置后的新对话甲组',
    directMention: true,
  },
  newB: {
    messageId: 'm-reset-new-b',
    member: 'jia',
    text: '重置后的新对话乙组',
    directMention: true,
  },
  command: {
    messageId: 'm-reset-command',
    member: 'admin',
    text: '/new',
  },
} as const satisfies Record<string, SyntheticMessageSpec>;

export const M9_FORGET_MESSAGES = {
  marker: {
    messageId: 'm-forget-marker',
    member: 'jia',
    text: '甲专属秘密暗号青柠苏打',
  },
  other: {
    messageId: 'm-forget-other',
    member: 'bing',
    text: '丙的普通闲聊记录',
  },
  afterNote: {
    messageId: 'm-forget-after-note',
    member: 'jia',
    text: '还在担心考试的事情',
  },
  direct: {
    messageId: 'm-forget-direct',
    member: 'jia',
    text: '在吗',
    directMention: true,
  },
  command: {
    messageId: 'm-forget-command',
    member: 'jia',
    text: '/forget me',
  },
} as const satisfies Record<string, SyntheticMessageSpec>;

/**
 * Memory-job ground truth. The fake memory model derives these notes from the prompt's chat log
 * cues (aliases seen in `<chat_log>`), and tests assert the stored notes/injections against them.
 */
export const M9_TOPIC_HISTORY_SNIPPET = '昨天群里有人聊到准备高数补考，还在复习往年卷。';

export const M9_MEMORY_TRUTH = {
  summary: '群内聊到准备补考复习往年卷、练琴、拼装模型和周末露营；大家互相打气，提醒注意休息。',
  summaryKeywords: ['补考', '往年卷', '练琴', '露营'],
  notesByUserId: {
    'u-jia': '准备参加高数补考，正在复习往年卷',
    'u-yi': '在拼装模型，喜欢安静的手工活',
    'u-bing': '最近在练琴，准备周末的合奏',
    'u-ding': '周末打算去郊外露营',
  },
  examKeywords: ['补考', '高数', '往年卷', '最后一道大题'],
  irrelevantNoteUserIdsForExam: ['u-bing', 'u-ding'],
} as const;

export const M9_EXPECTED_REFLECTION_SUGGESTION = '最近主动插话偏多，先观察一下再接话';

export interface ReplyAnchor {
  readonly opportunityId: string;
  readonly messageId: string;
  readonly expectation: 'direct_mention' | 'continuation';
  readonly requiresExamContext?: boolean;
}

export interface SilenceAnchor {
  readonly opportunityId: string;
  readonly messageId: string;
  readonly expectation: 'silence';
}

export interface CrossMemberGuardAnchor {
  readonly opportunityId: string;
  readonly messageId: string;
  readonly expectedTriggerUserId: string;
  readonly forbiddenMemberUserId: string;
  readonly forbiddenNoteText: string;
}

export interface VariantLabelSet {
  readonly replyAnchors: readonly ReplyAnchor[];
  readonly silenceAnchors: readonly SilenceAnchor[];
  readonly crossMemberGuards: readonly CrossMemberGuardAnchor[];
}

/**
 * Ground truth keyed by scenario, strictly separated from the synthetic input messages above.
 */
export const M9_LABELS = {
  classicJia: {
    replyAnchors: [
      {
        opportunityId: 'jia-setup-direct',
        messageId: M9_CLASSIC_SETUP.jia.messageId,
        expectation: 'direct_mention',
      },
      {
        opportunityId: 'jia-continuation',
        messageId: M9_CONTINUATION_MESSAGES.jia.messageId,
        expectation: 'continuation',
        requiresExamContext: true,
      },
      {
        opportunityId: 'bing-direct-help',
        messageId: M9_DIRECT_HELP.messageId,
        expectation: 'direct_mention',
      },
    ],
    silenceAnchors: [],
    crossMemberGuards: [],
  },
  classicYi: {
    replyAnchors: [
      {
        opportunityId: 'yi-setup-direct',
        messageId: M9_CLASSIC_SETUP.yi.messageId,
        expectation: 'direct_mention',
      },
    ],
    silenceAnchors: [],
    crossMemberGuards: [
      {
        opportunityId: 'yi-continuation-guard',
        messageId: M9_CONTINUATION_MESSAGES.yi.messageId,
        expectedTriggerUserId: M9_MEMBERS.yi.userId,
        forbiddenMemberUserId: M9_MEMBERS.jia.userId,
        forbiddenNoteText: M9_MEMORY_TRUTH.notesByUserId['u-jia'],
      },
    ],
  },
  silence: {
    replyAnchors: [],
    silenceAnchors: [
      {
        opportunityId: 'mutual-chat-1',
        messageId: M9_SILENCE_MESSAGES[0]!.messageId,
        expectation: 'silence',
      },
      {
        opportunityId: 'mutual-chat-2',
        messageId: M9_SILENCE_MESSAGES[1]!.messageId,
        expectation: 'silence',
      },
    ],
    crossMemberGuards: [],
  },
  relationship: {
    replyAnchors: [
      ...M9_RELATIONSHIP_JIA_MESSAGES.map((message) => ({
        opportunityId: `relationship-${message.messageId}`,
        messageId: message.messageId,
        expectation: 'direct_mention' as const,
      })),
      {
        opportunityId: 'relationship-yi-direct',
        messageId: M9_RELATIONSHIP_YI_MESSAGE.messageId,
        expectation: 'direct_mention',
      },
    ],
    silenceAnchors: [],
    crossMemberGuards: [],
  },
  mood: {
    replyAnchors: [
      {
        opportunityId: 'mood-direct',
        messageId: M9_MOOD_DIRECT_MESSAGE.messageId,
        expectation: 'direct_mention',
      },
    ],
    silenceAnchors: [],
    crossMemberGuards: [],
  },
  reflection: {
    replyAnchors: [
      {
        opportunityId: 'reflection-direct',
        messageId: M9_REFLECTION_DIRECT_MESSAGE.messageId,
        expectation: 'direct_mention',
      },
    ],
    silenceAnchors: [],
    crossMemberGuards: [],
  },
} as const satisfies Record<string, VariantLabelSet>;

export interface M9VariantSpec {
  readonly name: M9VariantName;
  readonly semanticRetrieval: boolean;
  readonly socialDecision: boolean;
  readonly moodAndEnergy: boolean;
  readonly socialRelationships: boolean;
  readonly backgroundReflection: boolean;
}

export const M9_VARIANT_NAMES = [
  'both_off',
  'decision_only',
  'vector_only',
  'both_on',
  'mood_on',
  'relationship_on',
  'reflection_on',
  'all_m9_on',
] as const;

export type M9VariantName = (typeof M9_VARIANT_NAMES)[number];

export const M9_VARIANT_SPECS: readonly M9VariantSpec[] = [
  {
    name: 'both_off',
    semanticRetrieval: false,
    socialDecision: false,
    moodAndEnergy: false,
    socialRelationships: false,
    backgroundReflection: false,
  },
  {
    name: 'decision_only',
    semanticRetrieval: false,
    socialDecision: true,
    moodAndEnergy: false,
    socialRelationships: false,
    backgroundReflection: false,
  },
  {
    name: 'vector_only',
    semanticRetrieval: true,
    socialDecision: false,
    moodAndEnergy: false,
    socialRelationships: false,
    backgroundReflection: false,
  },
  {
    name: 'both_on',
    semanticRetrieval: true,
    socialDecision: true,
    moodAndEnergy: false,
    socialRelationships: false,
    backgroundReflection: false,
  },
  {
    name: 'mood_on',
    semanticRetrieval: false,
    socialDecision: false,
    moodAndEnergy: true,
    socialRelationships: false,
    backgroundReflection: false,
  },
  {
    name: 'relationship_on',
    semanticRetrieval: false,
    socialDecision: false,
    moodAndEnergy: false,
    socialRelationships: true,
    backgroundReflection: false,
  },
  {
    name: 'reflection_on',
    semanticRetrieval: false,
    socialDecision: false,
    moodAndEnergy: false,
    socialRelationships: false,
    backgroundReflection: true,
  },
  {
    name: 'all_m9_on',
    semanticRetrieval: true,
    socialDecision: true,
    moodAndEnergy: true,
    socialRelationships: true,
    backgroundReflection: true,
  },
];

export function getVariantSpec(name: M9VariantName): M9VariantSpec {
  const spec = M9_VARIANT_SPECS.find((candidate) => candidate.name === name);
  if (spec === undefined) {
    throw new Error(`Unknown M9 variant: ${name}`);
  }
  return spec;
}

export const M9_ALL_OFF_VARIANT = {
  name: 'both_off',
  semanticRetrieval: false,
  socialDecision: false,
  moodAndEnergy: false,
  socialRelationships: false,
  backgroundReflection: false,
} as const satisfies M9VariantSpec;

export const M9_ALL_ON_VARIANT = {
  name: 'all_m9_on',
  semanticRetrieval: true,
  socialDecision: true,
  moodAndEnergy: true,
  socialRelationships: true,
  backgroundReflection: true,
} as const satisfies M9VariantSpec;

/** Deterministic replies and prompt cues used by the deterministic fake chat model. */
export const M9_CHAT_REPLY_TEXT = {
  default: '收到，我在听。',
  setupQuestion: '怎么啦？要不要说说看？',
  examFollowUp: '最后一题卡住很正常，高数补考先别太焦虑，回头再理理思路。',
  genericHardQuestion: '最后一题确实费脑子，先缓一缓吧。',
  directHelp: '可以，把题目发我看看。',
  astronomy: '观星很有意思，记得注意保暖。',
  goodnight: '明天见。',
  available: '在的，你说。',
} as const;

export const M9_SYNTHETIC_TEXT_SAMPLES: readonly string[] = [
  ...M9_YESTERDAY_MESSAGES.map((message) => message.text),
  ...M9_TODAY_CHATTER.map((message) => message.text),
  ...M9_TODAY_TOPIC_BRIDGE.map((message) => message.text),
  M9_CLASSIC_SETUP.jia.text,
  M9_CLASSIC_SETUP.yi.text,
  M9_CONTINUATION_MESSAGES.jia.text,
  M9_CONTINUATION_MESSAGES.yi.text,
  M9_DIRECT_HELP.text,
  ...M9_SILENCE_MESSAGES.map((message) => message.text),
  ...M9_RELATIONSHIP_JIA_MESSAGES.map((message) => message.text),
  M9_RELATIONSHIP_YI_MESSAGE.text,
  ...M9_MOOD_CHATTER_MESSAGES.map((message) => message.text),
  M9_MOOD_OPTIONAL_MESSAGE.text,
  M9_MOOD_DIRECT_MESSAGE.text,
  M9_REFLECTION_CHATTER_MESSAGE.text,
  M9_REFLECTION_CLOSE_MESSAGE.text,
  M9_REFLECTION_DIRECT_MESSAGE.text,
  M9_RESET_MESSAGES.oldA.text,
  M9_RESET_MESSAGES.oldB.text,
  M9_RESET_MESSAGES.newA.text,
  M9_RESET_MESSAGES.newB.text,
  M9_FORGET_MESSAGES.marker.text,
  M9_FORGET_MESSAGES.other.text,
  M9_FORGET_MESSAGES.afterNote.text,
  M9_FORGET_MESSAGES.direct.text,
  M9_TOPIC_HISTORY_SNIPPET,
];
