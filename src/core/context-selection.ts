import { resolveReplyTargetMessageId } from './addressing.js';
import { isStaleSelfPersonaMessage } from './context.js';
import { isReliableDisplayName, type ChatMessage, type Platform } from './events.js';

export const DEFAULT_EPISODE_GAP_MS = 10 * 60_000;
export const DEFAULT_MAX_UNANCHORED_AGE_MS = 30 * 60_000;
export const DEFAULT_IMMEDIATE_TURN_WINDOW_MS = 90_000;
export const DEFAULT_BOT_REPLY_LINK_WINDOW_MS = 30_000;
export const MAX_QUOTE_CHAIN_DEPTH = 4;
export const MAX_PINNED_QUOTE_MESSAGES = 8;

export interface TopicTokenExtractionOptions {
  readonly botAliases?: readonly string[];
  readonly participantNames?: readonly string[];
}

export interface AnaphoricCueResult {
  readonly isAnaphoric: boolean;
  readonly referencesBot: boolean;
}

export interface SelectContextMessagesOptions {
  readonly platform: Platform;
  readonly groupId: string;
  readonly triggerMessage: ChatMessage;
  readonly sessionGeneration?: number;
  readonly nowMs?: number;
  readonly selfUserId?: string;
  readonly botAliases?: readonly string[];
  readonly currentPersonaVersion?: string;
  readonly knownBotIds?: readonly string[];
  readonly anchorMessageIds?: readonly string[];
  readonly extraMessages?: readonly ChatMessage[];
  readonly knownRecalledIds?: ReadonlySet<string>;
  readonly maxMessages?: number;
  readonly episodeGapMs?: number;
  readonly maxUnanchoredAgeMs?: number;
  readonly immediateTurnWindowMs?: number;
}

export interface ContextIsolationCounts {
  readonly excludedStaleGenerationMessages: number;
  readonly excludedStalePersonaMessages: number;
}

export interface SelectedContextResult extends ContextIsolationCounts {
  readonly messages: readonly ChatMessage[];
  readonly pinnedMessageIds: readonly string[];
  readonly quotedTargets: readonly ChatMessage[];
  readonly droppedCount: number;
  readonly usedFallback: boolean;
}

export interface StaleGenerationCountingOptions {
  readonly platform: Platform;
  readonly groupId: string;
  readonly sessionGeneration?: number;
  readonly knownRecalledIds?: ReadonlySet<string>;
}

/**
 * Counts unique non-recalled same-group messages excluded solely because their session generation
 * differs from the active generation. Never changes selection or message content.
 */
export function countExcludedStaleGenerationMessages(
  messages: readonly ChatMessage[],
  options: StaleGenerationCountingOptions,
): number {
  if (options.sessionGeneration === undefined) {
    return 0;
  }
  const currentById = new Map<string, boolean>();
  for (const message of messages) {
    if (message.platform !== options.platform || message.groupId !== options.groupId) {
      continue;
    }
    if (message.recalled === true || options.knownRecalledIds?.has(message.messageId) === true) {
      continue;
    }
    const matchesGeneration = (message.sessionGeneration ?? 0) === options.sessionGeneration;
    if (matchesGeneration) {
      currentById.set(message.messageId, true);
    } else if (!currentById.has(message.messageId)) {
      currentById.set(message.messageId, false);
    }
  }
  let excluded = 0;
  for (const matchesGeneration of currentById.values()) {
    if (!matchesGeneration) {
      excluded += 1;
    }
  }
  return excluded;
}

export interface SelectSemanticJudgeContextOptions {
  readonly platform: Platform;
  readonly groupId: string;
  readonly windowMessages: readonly ChatMessage[];
  readonly candidateMessageIds: readonly string[];
  readonly sessionGeneration?: number;
  readonly nowMs?: number;
  readonly selfUserId?: string;
  readonly botAliases?: readonly string[];
  readonly currentPersonaVersion?: string;
  readonly knownBotIds?: readonly string[];
  readonly anchorMessageIds?: readonly string[];
  readonly knownRecalledIds?: ReadonlySet<string>;
  readonly maxMessages?: number;
  readonly episodeGapMs?: number;
  readonly maxUnanchoredAgeMs?: number;
  readonly immediateTurnWindowMs?: number;
}

const ASCII_STOPWORDS = new Set<string>([
  'the',
  'is',
  'are',
  'am',
  'was',
  'were',
  'be',
  'been',
  'being',
  'to',
  'of',
  'in',
  'for',
  'on',
  'at',
  'by',
  'or',
  'an',
  'it',
  'its',
  'no',
  'ok',
  'okay',
  'hi',
  'hey',
  'hello',
  'yes',
  'yeah',
  'yep',
  'nope',
  'not',
  'and',
  'but',
  'can',
  'could',
  'would',
  'should',
  'will',
  'shall',
  'may',
  'might',
  'must',
  'how',
  'what',
  'why',
  'who',
  'whom',
  'when',
  'where',
  'which',
  'you',
  'your',
  'yours',
  'me',
  'my',
  'mine',
  'we',
  'our',
  'us',
  'they',
  'them',
  'their',
  'he',
  'him',
  'his',
  'she',
  'her',
  'this',
  'that',
  'these',
  'those',
  'with',
  'from',
  'into',
  'about',
  'over',
  'under',
  'after',
  'before',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'done',
  'just',
  'now',
  'then',
  'too',
  'also',
  'very',
  'really',
  'some',
  'any',
  'all',
  'one',
  'two',
  'more',
  'most',
  'here',
  'there',
  'http',
  'https',
  'www',
  'com',
  'today',
  'tomorrow',
  'yesterday',
  'tonight',
  'weekend',
  'morning',
  'afternoon',
  'evening',
  'night',
  'later',
  'thanks',
  'thank',
  'thx',
  'please',
  'pls',
  'sorry',
  'bot',
  'ai',
  'lol',
  'haha',
]);

const CJK_STOP_PHRASE_PATTERN =
  /(?:顺便问一?[下个]|另外问一?[下个]|请问一下|帮我看看|帮忙看看|有没有什么|有什么|怎么样|为什么|能不能|行不行|好不好|是不是|可不可以|可以吗|行吗|好吗|对不对|怎么回事|怎么办|啥时候|什么时候|多少钱|几个人|换个话题|换一个话题|聊点别的|说点别的|今天|今晚|明天|明晚|昨天|昨晚|后天|前天|早上|上午|中午|下午|晚上|半夜|凌晨|周末|下周|上周|本周|今年|明年|去年|最近|现在|目前|刚才|刚刚|之前|以前|以后|之后|待会|一会|马上|立刻|很快|每天|每周|每月|大家|咱们|自己|别人|人家|这里|那里|这边|那边|哪里|哪家|哪个|哪儿|什么|怎么|为啥|多少|请问|帮忙|帮我|推荐|介绍|知道|觉得|感觉|一下|一点|一个|一些|问题|东西|事情|办法|方法|情况|地方|时候|可以|不能|不行|没用|没有|不是|就是|还是|或者|而且|但是|不过|因为|所以|如果|虽然|已经|一直|正在|准备|打算|想要|希望|需要|看看|看下|问下|问个|聊聊|说说|讲讲|查下|查一下|搜一下|试试|测试|排查|处理|解决|支持|使用|操作|方案|建议|原因|结果|效果|时间|方式|内容|功能|步骤|意思|部分|方面|里面|外面|开始|结束|完成|继续|重新|直接|顺便|随便|正常|简单|复杂|具体|详细|清楚|确认|检查|查看|主要|基本|一般|普通|特殊|其他|另外|别的|谢谢|感谢|多谢|麻烦|好的|收到|明白|懂了|没事|算了|不错|挺好|哈哈|呵呵|你好|早安|晚安|在吗|在不在)/gu;

const CJK_STOP_CHAR_PATTERN =
  /[的了呢吧啊呀哦嗯哈哇嘛么着过在是有就都也还很太真好不没别要想去来到把被给让从向对跟和与或但而却又再才只最更挺这那个些我你您他她它咱每各谁几吧吗]/gu;

const CJK_GENERIC_BIGRAMS = new Set<string>([
  '一下',
  '一个',
  '一些',
  '一点',
  '什么',
  '怎么',
  '可以',
  '没有',
  '不是',
  '就是',
  '还是',
  '或者',
  '而且',
  '但是',
  '不过',
  '因为',
  '所以',
  '如果',
  '虽然',
  '今天',
  '今晚',
  '明天',
  '明晚',
  '昨天',
  '昨晚',
  '早上',
  '上午',
  '中午',
  '下午',
  '晚上',
  '周末',
  '下周',
  '上周',
  '最近',
  '现在',
  '目前',
  '刚才',
  '刚刚',
  '以前',
  '以后',
  '之前',
  '之后',
  '已经',
  '一直',
  '应该',
  '可能',
  '好像',
  '大概',
  '非常',
  '比较',
  '真的',
  '确实',
  '大家',
  '自己',
  '这个',
  '那个',
  '这里',
  '那里',
  '这边',
  '那边',
  '知道',
  '觉得',
  '感觉',
  '不错',
  '挺好',
  '好的',
  '谢谢',
  '感谢',
  '多谢',
  '麻烦',
  '请问',
  '帮忙',
  '帮我',
  '推荐',
  '介绍',
  '问题',
  '东西',
  '事情',
  '办法',
  '方法',
  '情况',
  '地方',
  '时候',
  '处理',
  '解决',
  '支持',
  '使用',
  '操作',
  '方案',
  '建议',
  '原因',
  '结果',
  '效果',
  '时间',
  '方式',
  '内容',
  '功能',
  '步骤',
  '排查',
  '查看',
  '检查',
  '确认',
  '具体',
  '详细',
  '开始',
  '结束',
  '完成',
  '继续',
  '重新',
  '直接',
  '顺便',
  '随便',
  '另外',
  '其他',
  '别的',
  '超时',
  '报错',
  '失败',
  '错误',
  '异常',
  '故障',
  '先查',
  '先看',
]);

const EXPLICIT_TOPIC_SHIFT_PATTERN =
  /(?:换个话题|换一个话题|换话题|聊点别的|聊个别的|说点别的|说个别的|另问一?[下个声句]|另外问一?[下个]|顺便问一?[下个]别的|题外话|先不说这[个件]了|不聊这[个件]了|不说这[个件]了|对了换件事|转个话题|切个话题|\b(?:new topic|change (?:the )?topic|switch(?:ing)? topics?|off[- ]topic|unrelated question|different question)\b)/iu;

const BOT_ANAPHORA_PATTERN =
  /(?:你刚才|你刚刚|你前面|你上面|你说的|你提的|你提到的|刚才你|刚刚你|前面你|上面你|照你说的|按你说的|\b(?:you mentioned|you said|you suggested)\b)/iu;

const ANAPHORA_FOLLOWUP_PATTERN =
  /(?:刚才|刚刚|前面|上面|楼上|上条|上一条|那条|这条|那个|这个|那件事|这事|那套|这套|那份|这份|那一步|这一步|那项|这项|那台|这台|哪台|它支持|它能|它是|它的|它们|它有|它会|它跟|它和|还要|还是不行|还是报错|依然报错|依旧报错|仍然报错|还是没用|还是失败|重启也没用|重启后还是|重启之后还是|试了没用|试了还是|试过了还是|照做了还是|怎么还是|为啥还是|为什么还是|为什么会这样|怎么会这样|然后呢|后来呢|后续呢|结果呢|还有吗|还有别的吗|除此之外|除了这个|顺着刚才|接着说|继续说|继续旧|再确认下|再问下|展开说说|详细说说|具体怎么(?:做|配|弄|操作|排查|解决|用|改)|(?:^|[\s,，。])那(?:怎么|为啥|为什么|要|应该|能|可以|是不是|会不会|它|这个|那个)|\b(?:that one|this one|the above|earlier|still fails?|still broken|still not working|what about it|how about it|does it|is it|why does it|and then|follow[- ]?up)\b)/iu;

const QUESTION_OR_REQUEST_PATTERN =
  /(?:[?？]|(?:怎么|什么|啥|哪家|哪个|哪里|哪儿|为什么|为啥|有没有|是不是|好不好|行不行|能不能|可不可以|可以吗|行吗|好吗|推荐|查一下|查下|搜一下|介绍一下|解释一下|写一个|翻译一下|总结一下|咋样|多少钱|几点)|\b(?:how|what|why|where|when|which|who|recommend|suggest|explain)\b|(?:吗|呢)\s*$)/iu;

const HUMAN_REQUEST_CUE_PATTERN =
  /(?:帮我|帮忙|请问|请帮|麻烦看|看一?下|查一?下|排查一下|核对一下|确认一下|报错|报\s*[45]\d\d|崩溃|超时|失败|打不开|连不上|不通|\b(?:help me|please check)\b)/iu;

const PURE_GREETING_PATTERN =
  /^(?:在吗|在不在|在嘛|哈喽|你好|您好|早安|早上好|上午好|中午好|下午好|晚上好|晚安|hi|hello|hey|yo|ping|忙吗|忙不忙|睡了吗|起床了吗|在干嘛|干嘛呢)[!！?？~～.。]*$/iu;

const TOPIC_CLOSURE_EXACT_PATTERN =
  /^(?:搞定了|解决了|修好了|好了|行了|可以了|ok了?|没问题了|没事了|不用了|懂了|明白了|明白了谢谢|谢谢|多谢|感谢|谢谢啦|多谢啦|感谢感谢|收工|散会|拜拜|晚安|好的谢谢|嗯嗯懂了|嗯懂了)[!！~～.。]*$/iu;

const TOPIC_CLOSURE_CLAUSE_PATTERN =
  /^(?:好了|搞定了|解决了|修好了|懂了|明白了|嗯嗯?懂了|行了|可以了)[，,、\s]*(?:谢谢|多谢|感谢|没事了|不用了|我去|先这样|不麻烦)/u;

const BOT_QUESTION_CHECK_PATTERN =
  /(?:[?？]|(?:吗|呢|么|吧)\s*[!！?？~～]*$|(?:什么|哪个|哪款|哪种|哪台|哪里|哪边|怎么|为啥|为什么|是不是|有没有|方便|几号|几点|多久|多少|谁))/u;

const INLINE_AT_MENTION_PATTERN =
  /(?:^|(?<=[\s,，。！？!?：:；;(（]))[@＠][^\s,，。！？!?：:；;)）]+/gu;
const ASCII_TOKEN_PATTERN = /[a-z0-9][a-z0-9._:/+-]{1,31}/gi;
const CJK_RUN_PATTERN = /\p{Script=Han}+/gu;
const PURE_ASCII_WORD_PATTERN = /^[A-Za-z0-9_]+$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function extractMessageTextSegments(message: ChatMessage): string {
  const parts: string[] = [];
  for (const seg of message.segments) {
    if (seg.type === 'text' && seg.text.trim().length > 0) {
      parts.push(seg.text.trim());
    }
  }
  return parts.join(' ').trim();
}

/**
 * Strips `@` mentions, bot aliases, and known participant display names so user/bot
 * names never act as lexical topic tokens or similarity signals.
 */
export function stripNamesAndAliasesForTopic(
  text: string,
  options?: TopicTokenExtractionOptions,
): string {
  let cleaned = text.replace(INLINE_AT_MENTION_PATTERN, ' ');
  const toStrip: string[] = [];
  const seenLower = new Set<string>();
  for (const raw of [...(options?.botAliases ?? []), ...(options?.participantNames ?? [])]) {
    const trimmed = raw.trim();
    if (trimmed.length < 2) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (seenLower.has(lower)) {
      continue;
    }
    seenLower.add(lower);
    toStrip.push(trimmed);
  }
  toStrip.sort((a, b) => b.length - a.length);

  for (const name of toStrip) {
    const escaped = escapeRegExp(name);
    const pattern = PURE_ASCII_WORD_PATTERN.test(name)
      ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
      : new RegExp(escaped, 'gi');
    cleaned = cleaned.replace(pattern, ' ');
  }

  return cleaned.replace(/\s+/g, ' ').trim();
}

export function extractTopicTokens(
  text: string,
  options?: TopicTokenExtractionOptions,
): Set<string> {
  const cleaned = stripNamesAndAliasesForTopic(text, options);
  const tokens = new Set<string>();
  if (cleaned.length === 0) {
    return tokens;
  }

  for (const match of cleaned.matchAll(ASCII_TOKEN_PATTERN)) {
    const raw = match[0].toLowerCase().replace(/^[._:/+-]+|[._:/+-]+$/g, '');
    if (raw.length < 2 || /^\d$/.test(raw) || ASCII_STOPWORDS.has(raw)) {
      continue;
    }
    tokens.add(raw);
  }

  for (const match of cleaned.matchAll(CJK_RUN_PATTERN)) {
    const run = match[0].replace(CJK_STOP_PHRASE_PATTERN, ' ').replace(CJK_STOP_CHAR_PATTERN, ' ');
    for (const seg of run.split(/\s+/)) {
      const chars = Array.from(seg);
      if (chars.length < 2) {
        continue;
      }
      if (chars.length === 2) {
        if (!CJK_GENERIC_BIGRAMS.has(seg)) {
          tokens.add(seg);
        }
        continue;
      }
      if (chars.length <= 6) {
        tokens.add(seg);
      }
      for (let i = 0; i <= chars.length - 2; i += 1) {
        const bg = `${chars[i]!}${chars[i + 1]!}`;
        if (!CJK_GENERIC_BIGRAMS.has(bg)) {
          tokens.add(bg);
        }
      }
    }
  }

  return tokens;
}

function hasDisjointAsciiDomain(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  let leftHasAscii = false;
  let rightHasAscii = false;
  for (const token of left) {
    if (/^[a-z0-9]/.test(token)) {
      leftHasAscii = true;
      if (right.has(token)) {
        return false;
      }
    }
  }
  if (!leftHasAscii) {
    return false;
  }
  for (const token of right) {
    if (/^[a-z0-9]/.test(token)) {
      rightHasAscii = true;
      break;
    }
  }
  return rightHasAscii;
}

export function computeTopicTokenOverlap(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>,
): number {
  if (left.size === 0 || right.size === 0) {
    return 0;
  }
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  let score = 0;
  for (const token of smaller) {
    if (!larger.has(token)) {
      continue;
    }
    const isAscii = /^[a-z0-9]/.test(token);
    const charLen = Array.from(token).length;
    score += isAscii || charLen >= 3 ? 2 : 1;
  }
  if (score > 0 && score < 2 && hasDisjointAsciiDomain(left, right)) {
    return 0;
  }
  return score;
}

export function hasExplicitTopicShiftCue(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && EXPLICIT_TOPIC_SHIFT_PATTERN.test(trimmed);
}

export function hasAnaphoricFollowUpCue(text: string): AnaphoricCueResult {
  const trimmed = text.trim();
  if (trimmed.length === 0 || EXPLICIT_TOPIC_SHIFT_PATTERN.test(trimmed)) {
    return { isAnaphoric: false, referencesBot: false };
  }
  const referencesBot = BOT_ANAPHORA_PATTERN.test(trimmed);
  const isAnaphoric = referencesBot || ANAPHORA_FOLLOWUP_PATTERN.test(trimmed);
  return { isAnaphoric, referencesBot };
}

export function isQuestionOrRequestText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.startsWith('/')) {
    return false;
  }
  return QUESTION_OR_REQUEST_PATTERN.test(trimmed);
}

export function isSelfContainedNewRequest(text: string, tokens: ReadonlySet<string>): boolean {
  if (!isQuestionOrRequestText(text)) {
    return false;
  }
  if (tokens.size >= 2) {
    return true;
  }
  if (tokens.size === 1) {
    const compactLen = Array.from(text.replace(/[\s,，。！？!?：:；;~～]+/g, '')).length;
    return compactLen >= 6;
  }
  return false;
}

export function isPureGreetingText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && PURE_GREETING_PATTERN.test(trimmed);
}

export function isTopicClosureText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.startsWith('/') || /[?？]/.test(trimmed)) {
    return false;
  }
  return TOPIC_CLOSURE_EXACT_PATTERN.test(trimmed) || TOPIC_CLOSURE_CLAUSE_PATTERN.test(trimmed);
}

function isBotQuestionText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && BOT_QUESTION_CHECK_PATTERN.test(trimmed);
}

function collectParticipantNames(messages: readonly ChatMessage[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | undefined, userId: string): void => {
    const reliable = isReliableDisplayName(raw, userId);
    if (reliable === undefined || reliable.length < 2) {
      return;
    }
    const lower = reliable.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      names.push(reliable);
    }
  };
  for (const msg of messages) {
    push(msg.sender.card, msg.sender.userId);
    push(msg.sender.nickname, msg.sender.userId);
    for (const seg of msg.segments) {
      if (seg.type === 'at' && seg.userId !== 'all') {
        push(seg.name, seg.userId);
      }
    }
  }
  return names;
}

function isAtSelfSegment(
  segment: ChatMessage['segments'][number],
  selfUserId: string | undefined,
): boolean {
  if (segment.type !== 'at') {
    return false;
  }
  if (selfUserId !== undefined && selfUserId.length > 0 && segment.userId === selfUserId) {
    return true;
  }
  if (typeof segment.raw === 'object' && segment.raw !== null && !Array.isArray(segment.raw)) {
    const mention = (segment.raw as Record<string, unknown>)['mention'];
    if (
      typeof mention === 'object' &&
      mention !== null &&
      !Array.isArray(mention) &&
      (mention as Record<string, unknown>)['is_you'] === true
    ) {
      return true;
    }
  }
  return false;
}

interface AnalyzedMessage {
  readonly message: ChatMessage;
  readonly index: number;
  readonly staleSelf: boolean;
  readonly isBotSelf: boolean;
  readonly isAnyBot: boolean;
  readonly mentionsSelf: boolean;
  readonly replyTargetId?: string;
  readonly atOtherUserIds: readonly string[];
  readonly topicText: string;
  readonly tokens: ReadonlySet<string>;
  readonly isExplicitShift: boolean;
  readonly anaphora: AnaphoricCueResult;
  readonly isQuestion: boolean;
  readonly isRequest: boolean;
  readonly isSelfContained: boolean;
  readonly isGreeting: boolean;
  readonly isClosure: boolean;
  readonly isBotQuestion: boolean;
}

interface TopicCluster {
  readonly id: number;
  readonly messageIds: Set<string>;
  readonly participantIds: Set<string>;
  readonly topicTokens: Set<string>;
  readonly humanTopicTokens: Set<string>;
  lastTimestampMs: number;
  hasBotReply: boolean;
  hasOpenBotQuestion: boolean;
  hasUnansweredPrompt: boolean;
  containsQuestion: boolean;
  hasAnsweredQuestion: boolean;
  isClosed: boolean;
}

function addTokensInto(target: Set<string>, source: ReadonlySet<string>): void {
  for (const token of source) {
    target.add(token);
  }
}

function isMessageInScope(
  message: ChatMessage,
  platform: Platform,
  groupId: string,
  sessionGeneration: number | undefined,
  knownRecalledIds: ReadonlySet<string> | undefined,
): boolean {
  if (message.platform !== platform || message.groupId !== groupId) {
    return false;
  }
  if (sessionGeneration !== undefined && (message.sessionGeneration ?? 0) !== sessionGeneration) {
    return false;
  }
  if (message.recalled === true || knownRecalledIds?.has(message.messageId) === true) {
    return false;
  }
  return true;
}

/**
 * Deterministically selects time- and topic-relevant messages for a turn without extra LLM calls.
 * Preserves strict (platform, groupId, sessionGeneration) isolation, excludes recalled messages,
 * pins explicit quote chains and validated continuation anchors across time gaps, separates
 * interleaved topics and same-sender topic shifts, and never uses name similarity as topic overlap.
 */
export function selectRelevantContextMessages(
  messages: readonly ChatMessage[],
  options: SelectContextMessagesOptions,
): SelectedContextResult {
  const episodeGapMs = Math.max(1_000, options.episodeGapMs ?? DEFAULT_EPISODE_GAP_MS);
  const maxUnanchoredAgeMs = Math.max(
    episodeGapMs,
    options.maxUnanchoredAgeMs ?? DEFAULT_MAX_UNANCHORED_AGE_MS,
  );
  const immediateTurnWindowMs = Math.max(
    1_000,
    options.immediateTurnWindowMs ?? DEFAULT_IMMEDIATE_TURN_WINDOW_MS,
  );

  // Track any messageId observed as recalled anywhere in input so it can never slip back in.
  const recalledIds = new Set<string>(options.knownRecalledIds ?? []);
  for (const msg of [...messages, ...(options.extraMessages ?? []), options.triggerMessage]) {
    if (
      msg.platform === options.platform &&
      msg.groupId === options.groupId &&
      msg.recalled === true
    ) {
      recalledIds.add(msg.messageId);
    }
  }
  const excludedStaleGenerationMessages = countExcludedStaleGenerationMessages(
    [...messages, ...(options.extraMessages ?? []), options.triggerMessage],
    {
      platform: options.platform,
      groupId: options.groupId,
      ...(options.sessionGeneration !== undefined
        ? { sessionGeneration: options.sessionGeneration }
        : {}),
      knownRecalledIds: recalledIds,
    },
  );

  const byId = new Map<string, { msg: ChatMessage; order: number }>();
  let orderCounter = 0;
  const ingest = (msg: ChatMessage): void => {
    if (
      !isMessageInScope(
        msg,
        options.platform,
        options.groupId,
        options.sessionGeneration,
        recalledIds,
      )
    ) {
      return;
    }
    const existing = byId.get(msg.messageId);
    if (existing !== undefined) {
      const existingRev = existing.msg.revision ?? 0;
      const incomingRev = msg.revision ?? 0;
      if (incomingRev >= existingRev) {
        byId.set(msg.messageId, { msg, order: existing.order });
      }
      return;
    }
    byId.set(msg.messageId, { msg, order: orderCounter++ });
  };

  for (const msg of messages) {
    ingest(msg);
  }
  for (const msg of options.extraMessages ?? []) {
    ingest(msg);
  }
  ingest(options.triggerMessage);

  const pool = [...byId.values()]
    .sort((a, b) => a.msg.timestamp - b.msg.timestamp || a.order - b.order)
    .map((entry) => entry.msg);

  if (pool.length === 0) {
    return {
      messages: [],
      pinnedMessageIds: [],
      quotedTargets: [],
      droppedCount: 0,
      usedFallback: false,
      excludedStaleGenerationMessages,
      excludedStalePersonaMessages: 0,
    };
  }

  const triggerIdx = pool.findIndex((msg) => msg.messageId === options.triggerMessage.messageId);
  if (triggerIdx === -1) {
    return {
      messages: [],
      pinnedMessageIds: [],
      quotedTargets: [],
      droppedCount: pool.length,
      usedFallback: false,
      excludedStaleGenerationMessages,
      excludedStalePersonaMessages: 0,
    };
  }

  const participantNames = collectParticipantNames(pool);
  const tokenOptions: TopicTokenExtractionOptions = {
    ...(options.botAliases !== undefined ? { botAliases: options.botAliases } : {}),
    participantNames,
  };

  const knownBotSet = new Set(options.knownBotIds ?? []);
  const analyzed: AnalyzedMessage[] = pool.map((msg, index) => {
    const isBotSelf =
      msg.isSelf || (options.selfUserId !== undefined && msg.sender.userId === options.selfUserId);
    const isAnyBot = isBotSelf || msg.sender.isBot === true || knownBotSet.has(msg.sender.userId);
    const staleSelf = isStaleSelfPersonaMessage(
      {
        isSelf: isBotSelf,
        ...(msg.personaVersion !== undefined ? { personaVersion: msg.personaVersion } : {}),
      },
      options.currentPersonaVersion,
    );
    const rawText = staleSelf ? '' : extractMessageTextSegments(msg);
    const topicText = staleSelf ? '' : stripNamesAndAliasesForTopic(rawText, tokenOptions);
    const tokens = staleSelf ? new Set<string>() : extractTopicTokens(rawText, tokenOptions);
    const replyTargetId = resolveReplyTargetMessageId(msg);
    let mentionsSelf = false;
    const atOtherUserIds: string[] = [];
    for (const seg of msg.segments) {
      if (isAtSelfSegment(seg, options.selfUserId)) {
        mentionsSelf = true;
      } else if (
        seg.type === 'at' &&
        seg.userId !== 'all' &&
        seg.userId !== options.selfUserId &&
        seg.userId !== msg.sender.userId
      ) {
        atOtherUserIds.push(seg.userId);
      }
    }
    const isExplicitShift = !staleSelf && hasExplicitTopicShiftCue(topicText);
    const anaphora = staleSelf
      ? { isAnaphoric: false, referencesBot: false }
      : hasAnaphoricFollowUpCue(topicText);
    const isQuestion = !staleSelf && !isAnyBot && isQuestionOrRequestText(topicText);
    const isRequest = !staleSelf && !isAnyBot && HUMAN_REQUEST_CUE_PATTERN.test(topicText);
    const isSelfContained =
      !staleSelf &&
      !isBotSelf &&
      !anaphora.isAnaphoric &&
      isSelfContainedNewRequest(topicText, tokens);
    const isGreeting = !staleSelf && !isBotSelf && isPureGreetingText(topicText);
    const isClosure = !staleSelf && !isBotSelf && !isQuestion && isTopicClosureText(topicText);
    const isBotQuestion = !staleSelf && isBotSelf && isBotQuestionText(rawText);

    return {
      message: msg,
      index,
      staleSelf,
      isBotSelf,
      isAnyBot,
      mentionsSelf,
      ...(replyTargetId !== undefined ? { replyTargetId } : {}),
      atOtherUserIds,
      topicText,
      tokens,
      isExplicitShift,
      anaphora,
      isQuestion,
      isRequest,
      isSelfContained,
      isGreeting,
      isClosure,
      isBotQuestion,
    };
  });

  const analyzedById = new Map<string, AnalyzedMessage>();
  for (const item of analyzed) {
    analyzedById.set(item.message.messageId, item);
  }

  const triggerMeta = analyzed[triggerIdx]!;

  // Step 1: Collect hard-pinned structural seeds (can cross time gaps within the same session).
  const pinnedIds = new Set<string>([triggerMeta.message.messageId]);
  const validAnchorIds: string[] = [];
  for (const anchorId of options.anchorMessageIds ?? []) {
    if (anchorId.length > 0 && analyzedById.has(anchorId)) {
      pinnedIds.add(anchorId);
      validAnchorIds.push(anchorId);
    }
  }

  const quotedTargetIds = new Set<string>();
  const bfsQueue: Array<{ id: string; depth: number; fromQuoteOrAnchor: boolean }> = [
    { id: triggerMeta.message.messageId, depth: 0, fromQuoteOrAnchor: false },
    ...validAnchorIds.map((id) => ({ id, depth: 0, fromQuoteOrAnchor: true })),
  ];
  const visitedBfs = new Set<string>();

  while (bfsQueue.length > 0 && quotedTargetIds.size < MAX_PINNED_QUOTE_MESSAGES) {
    const current = bfsQueue.shift()!;
    if (visitedBfs.has(current.id) || current.depth >= MAX_QUOTE_CHAIN_DEPTH) {
      continue;
    }
    visitedBfs.add(current.id);
    const meta = analyzedById.get(current.id);
    if (meta === undefined) {
      continue;
    }

    if (meta.replyTargetId !== undefined && analyzedById.has(meta.replyTargetId)) {
      pinnedIds.add(meta.replyTargetId);
      quotedTargetIds.add(meta.replyTargetId);
      bfsQueue.push({
        id: meta.replyTargetId,
        depth: current.depth + 1,
        fromQuoteOrAnchor: true,
      });
    } else if (current.fromQuoteOrAnchor && meta.isBotSelf && meta.index > 0) {
      // If a quoted/anchored bot message has no explicit replyTo, keep its immediate preceding
      // human prompt within 30s so the Q&A pair remains intact.
      const prev = analyzed[meta.index - 1];
      if (
        prev !== undefined &&
        !prev.isAnyBot &&
        meta.message.timestamp - prev.message.timestamp <= DEFAULT_BOT_REPLY_LINK_WINDOW_MS &&
        (prev.message.sender.userId === triggerMeta.message.sender.userId ||
          prev.mentionsSelf ||
          prev.isQuestion ||
          prev.isRequest)
      ) {
        pinnedIds.add(prev.message.messageId);
        bfsQueue.push({
          id: prev.message.messageId,
          depth: current.depth + 1,
          fromQuoteOrAnchor: true,
        });
      }
    }
  }

  // Step 2: Determine the temporal episode boundary around the trigger message.
  let episodeStartIdx = triggerIdx;
  for (let i = triggerIdx; i > 0; i -= 1) {
    const curr = pool[i]!;
    const prev = pool[i - 1]!;
    if (curr.timestamp - prev.timestamp >= episodeGapMs) {
      break;
    }
    if (triggerMeta.message.timestamp - prev.timestamp > maxUnanchoredAgeMs) {
      break;
    }
    episodeStartIdx = i - 1;
  }

  const selectedIds = new Set<string>(pinnedIds);

  // Explicit topic shift in trigger with no explicit quote or continuation anchor starts clean.
  const hasExplicitAnchor =
    (triggerMeta.replyTargetId !== undefined && analyzedById.has(triggerMeta.replyTargetId)) ||
    validAnchorIds.length > 0;

  if (triggerMeta.isExplicitShift && !hasExplicitAnchor) {
    // Still allow post-trigger same-sender fragments or direct replies to trigger within the batch.
    for (let i = triggerIdx + 1; i < analyzed.length; i += 1) {
      const post = analyzed[i]!;
      if (
        (post.replyTargetId !== undefined && selectedIds.has(post.replyTargetId)) ||
        (post.message.sender.userId === triggerMeta.message.sender.userId &&
          !post.isExplicitShift &&
          post.message.timestamp - triggerMeta.message.timestamp <= immediateTurnWindowMs &&
          (!post.isSelfContained || computeTopicTokenOverlap(post.tokens, triggerMeta.tokens) > 0))
      ) {
        selectedIds.add(post.message.messageId);
      }
    }
  } else {
    // Respect the latest explicit topic-shift message inside the episode up to triggerIdx.
    let shiftBoundaryIdx = episodeStartIdx;
    for (let i = triggerIdx; i >= episodeStartIdx; i -= 1) {
      if (analyzed[i]!.isExplicitShift) {
        shiftBoundaryIdx = i;
        break;
      }
    }

    const activeSlice = analyzed.slice(shiftBoundaryIdx);
    const validAnchorIdSet = new Set(validAnchorIds);
    const clusters: TopicCluster[] = [];
    const messageToCluster = new Map<string, TopicCluster>();
    let nextClusterId = 1;

    const isExplicitHumanPrompt = (candidate: AnalyzedMessage): boolean => {
      if (candidate.isAnyBot || candidate.isGreeting || candidate.isClosure) {
        return false;
      }
      const repliesToBot =
        candidate.replyTargetId !== undefined &&
        analyzedById.get(candidate.replyTargetId)?.isBotSelf === true;
      return (
        candidate.isQuestion ||
        candidate.isRequest ||
        candidate.mentionsSelf ||
        repliesToBot ||
        candidate.anaphora.referencesBot ||
        validAnchorIdSet.has(candidate.message.messageId)
      );
    };

    const createCluster = (item: AnalyzedMessage): TopicCluster => {
      const cluster: TopicCluster = {
        id: nextClusterId++,
        messageIds: new Set([item.message.messageId]),
        participantIds: new Set(item.isBotSelf ? [] : [item.message.sender.userId]),
        topicTokens: new Set(item.tokens),
        humanTopicTokens: new Set(item.isAnyBot ? [] : item.tokens),
        lastTimestampMs: item.message.timestamp,
        hasBotReply: item.isBotSelf,
        hasOpenBotQuestion: item.isBotQuestion,
        hasUnansweredPrompt: isExplicitHumanPrompt(item),
        containsQuestion: item.isQuestion,
        hasAnsweredQuestion: false,
        isClosed: item.isClosure,
      };
      clusters.push(cluster);
      messageToCluster.set(item.message.messageId, cluster);
      return cluster;
    };

    const attachToCluster = (cluster: TopicCluster, item: AnalyzedMessage): TopicCluster => {
      cluster.messageIds.add(item.message.messageId);
      if (!item.isBotSelf) {
        cluster.participantIds.add(item.message.sender.userId);
      }
      addTokensInto(cluster.topicTokens, item.tokens);
      if (!item.isAnyBot) {
        addTokensInto(cluster.humanTopicTokens, item.tokens);
      }
      cluster.lastTimestampMs = Math.max(cluster.lastTimestampMs, item.message.timestamp);
      if (item.isBotSelf) {
        cluster.hasBotReply = true;
        cluster.hasUnansweredPrompt = false;
        if (item.isBotQuestion) {
          cluster.hasOpenBotQuestion = true;
        } else if (!item.staleSelf) {
          cluster.hasOpenBotQuestion = false;
          if (cluster.containsQuestion) {
            cluster.hasAnsweredQuestion = true;
          }
        }
      } else {
        if (isExplicitHumanPrompt(item)) {
          cluster.hasUnansweredPrompt = true;
        }
        if (item.isQuestion) {
          cluster.containsQuestion = true;
          cluster.hasAnsweredQuestion = false;
        }
        if (item.isClosure) {
          cluster.isClosed = true;
        } else if (item.isQuestion || item.anaphora.isAnaphoric) {
          cluster.isClosed = false;
        }
      }
      messageToCluster.set(item.message.messageId, cluster);
      return cluster;
    };

    const findBestLexicalCluster = (item: AnalyzedMessage): TopicCluster | undefined => {
      if (item.tokens.size === 0) {
        return undefined;
      }
      let best: TopicCluster | undefined;
      let bestScore = 0;
      for (let clusterIndex = clusters.length - 1; clusterIndex >= 0; clusterIndex -= 1) {
        const candidate = clusters[clusterIndex]!;
        const candidateTokens =
          item.isBotSelf && candidate.humanTopicTokens.size > 0
            ? candidate.humanTopicTokens
            : candidate.topicTokens;
        const score = computeTopicTokenOverlap(item.tokens, candidateTokens);
        if (score > bestScore) {
          bestScore = score;
          best = candidate;
        }
      }
      return bestScore > 0 ? best : undefined;
    };

    const findLatestCluster = (
      predicate: (cluster: TopicCluster) => boolean,
    ): TopicCluster | undefined => {
      for (let clusterIndex = clusters.length - 1; clusterIndex >= 0; clusterIndex -= 1) {
        const candidate = clusters[clusterIndex]!;
        if (predicate(candidate)) {
          return candidate;
        }
      }
      return undefined;
    };

    for (let sliceIndex = 0; sliceIndex < activeSlice.length; sliceIndex += 1) {
      const item = activeSlice[sliceIndex]!;
      let targetCluster: TopicCluster | undefined;

      if (item.replyTargetId !== undefined && analyzedById.has(item.replyTargetId)) {
        const repliedCluster = messageToCluster.get(item.replyTargetId);
        if (repliedCluster !== undefined) {
          targetCluster = repliedCluster;
        } else {
          createCluster(item);
          continue;
        }
      }

      if (targetCluster === undefined && item.isExplicitShift) {
        createCluster(item);
        continue;
      }

      if (targetCluster === undefined && item.isBotSelf) {
        if (item.atOtherUserIds.length > 0) {
          let bestMentionCluster: TopicCluster | undefined;
          for (let clusterIndex = clusters.length - 1; clusterIndex >= 0; clusterIndex -= 1) {
            const candidate = clusters[clusterIndex]!;
            if (
              item.message.timestamp - candidate.lastTimestampMs <= immediateTurnWindowMs &&
              item.atOtherUserIds.some((userId) => candidate.participantIds.has(userId)) &&
              (bestMentionCluster === undefined ||
                candidate.lastTimestampMs > bestMentionCluster.lastTimestampMs)
            ) {
              bestMentionCluster = candidate;
            }
          }
          targetCluster = bestMentionCluster ?? findBestLexicalCluster(item);
        } else {
          const lexicalCluster = findBestLexicalCluster(item);
          const previousItem = sliceIndex > 0 ? activeSlice[sliceIndex - 1] : undefined;
          const previousCluster =
            previousItem !== undefined
              ? messageToCluster.get(previousItem.message.messageId)
              : undefined;
          const previousIsImmediatePrompt =
            previousItem !== undefined &&
            previousCluster !== undefined &&
            isExplicitHumanPrompt(previousItem) &&
            item.message.timestamp - previousItem.message.timestamp <=
              DEFAULT_BOT_REPLY_LINK_WINDOW_MS;

          if (previousIsImmediatePrompt && previousCluster !== undefined) {
            const overlapsPreviousHuman =
              computeTopicTokenOverlap(item.tokens, previousCluster.humanTopicTokens) > 0;
            if (
              lexicalCluster !== undefined &&
              lexicalCluster !== previousCluster &&
              !overlapsPreviousHuman
            ) {
              targetCluster = lexicalCluster;
            } else {
              targetCluster = previousCluster;
            }
          } else if (lexicalCluster !== undefined) {
            targetCluster = lexicalCluster;
          } else if (previousItem !== undefined && !previousItem.isAnyBot) {
            const unansweredCandidates = clusters.filter(
              (candidate) =>
                candidate.hasUnansweredPrompt &&
                !candidate.hasBotReply &&
                item.message.timestamp - candidate.lastTimestampMs <=
                  DEFAULT_BOT_REPLY_LINK_WINDOW_MS,
            );
            if (unansweredCandidates.length === 1) {
              targetCluster = unansweredCandidates[0];
            } else if (
              unansweredCandidates.length === 0 &&
              item.staleSelf &&
              clusters.length === 1 &&
              previousCluster !== undefined &&
              previousCluster === clusters[0] &&
              !previousCluster.hasBotReply &&
              !previousItem.isGreeting &&
              !previousItem.isClosure &&
              previousItem.tokens.size >= 2 &&
              item.message.timestamp - previousItem.message.timestamp <=
                DEFAULT_BOT_REPLY_LINK_WINDOW_MS
            ) {
              targetCluster = previousCluster;
            }
          }
        }
      }

      if (targetCluster === undefined && !item.isBotSelf && !item.isGreeting) {
        targetCluster = findBestLexicalCluster(item);
      }

      // Rule 5: Explicit @otherUser attaches to their recent cluster unless starting a new question.
      if (
        targetCluster === undefined &&
        !item.isBotSelf &&
        item.atOtherUserIds.length > 0 &&
        !item.isSelfContained &&
        !item.isGreeting
      ) {
        targetCluster = findLatestCluster(
          (c) =>
            item.message.timestamp - c.lastTimestampMs <= immediateTurnWindowMs &&
            item.atOtherUserIds.some((uid) => c.participantIds.has(uid)),
        );
      }

      // Rule 6: Anaphoric / deictic follow-up resolves referent without leaking older unrelated topics.
      if (targetCluster === undefined && !item.isBotSelf && item.anaphora.isAnaphoric) {
        if (item.anaphora.referencesBot) {
          targetCluster =
            findLatestCluster(
              (c) => c.hasBotReply && c.participantIds.has(item.message.sender.userId),
            ) ?? findLatestCluster((c) => c.hasBotReply);
        }
        if (targetCluster === undefined) {
          targetCluster =
            findLatestCluster(
              (c) => !c.isClosed && c.participantIds.has(item.message.sender.userId),
            ) ??
            findLatestCluster((c) => c.participantIds.has(item.message.sender.userId)) ??
            findLatestCluster((c) => !c.isClosed) ??
            clusters[clusters.length - 1];
        }
      }

      // Rule 7: Topic closure attaches to sender's recent cluster and marks it closed.
      if (targetCluster === undefined && !item.isBotSelf && item.isClosure) {
        targetCluster = findLatestCluster(
          (c) =>
            c.participantIds.has(item.message.sender.userId) &&
            item.message.timestamp - c.lastTimestampMs <= immediateTurnWindowMs,
        );
      }

      // Rule 8: Tight same-sender continuation ONLY when NOT a new question, NOT greeting,
      // NOT closed, and NOT a disjoint new declarative topic after an answered question.
      if (
        targetCluster === undefined &&
        !item.isBotSelf &&
        !item.isSelfContained &&
        !item.isGreeting
      ) {
        const senderCluster = findLatestCluster(
          (c) =>
            c.participantIds.has(item.message.sender.userId) &&
            item.message.timestamp - c.lastTimestampMs <= immediateTurnWindowMs,
        );
        if (senderCluster !== undefined && !senderCluster.isClosed) {
          const disjointAfterAnsweredQuestion =
            senderCluster.hasAnsweredQuestion &&
            !senderCluster.hasOpenBotQuestion &&
            senderCluster.topicTokens.size >= 2 &&
            item.tokens.size >= 2;
          if (!disjointAfterAnsweredQuestion) {
            targetCluster = senderCluster;
          }
        }
      }

      // Rule 9: Very short non-lexical reply fragment (e.g. "Mac", image) right after bot spoke.
      if (
        targetCluster === undefined &&
        !item.isBotSelf &&
        !item.isSelfContained &&
        !item.isGreeting &&
        item.tokens.size <= 1
      ) {
        targetCluster = findLatestCluster(
          (c) =>
            c.hasBotReply &&
            !c.isClosed &&
            item.message.timestamp - c.lastTimestampMs <= DEFAULT_BOT_REPLY_LINK_WINDOW_MS,
        );
      }

      if (targetCluster !== undefined) {
        attachToCluster(targetCluster, item);
      } else {
        createCluster(item);
      }
    }

    // Collect every activeSlice cluster touched by triggerMessage or any pinned structural anchor.
    const keptClusters = new Set<TopicCluster>();
    const triggerCluster = messageToCluster.get(triggerMeta.message.messageId);
    if (triggerCluster !== undefined) {
      keptClusters.add(triggerCluster);
    }
    for (const pid of pinnedIds) {
      const cluster = messageToCluster.get(pid);
      if (cluster !== undefined) {
        keptClusters.add(cluster);
      }
    }
    for (const cluster of keptClusters) {
      for (const mid of cluster.messageIds) {
        selectedIds.add(mid);
      }
    }

    // For bare/short unanchored triggers (no explicit anchor, no topic shift, no greeting, no
    // self-contained new question) that either stayed isolated or have <= 4 chars (e.g. "下一句"),
    // retain any immediately adjacent sub-2s live burst from open, unanswered clusters.
    const allowImmediateBurst =
      !hasExplicitAnchor &&
      !triggerMeta.isExplicitShift &&
      !triggerMeta.isGreeting &&
      !triggerMeta.isSelfContained &&
      ((triggerCluster !== undefined && triggerCluster.messageIds.size === 1) ||
        Array.from(triggerMeta.topicText).length <= 4);
    if (allowImmediateBurst) {
      const burstWindowMs = 2_000;
      for (const cand of activeSlice) {
        if (cand.index === triggerMeta.index || cand.isExplicitShift) {
          continue;
        }
        if (Math.abs(cand.message.timestamp - triggerMeta.message.timestamp) > burstWindowMs) {
          continue;
        }
        const candCluster = messageToCluster.get(cand.message.messageId);
        if (
          candCluster !== undefined &&
          (candCluster.isClosed || candCluster.hasAnsweredQuestion)
        ) {
          continue;
        }
        selectedIds.add(cand.message.messageId);
      }
    }
  }

  // Final bounded pass: keep explicit non-recalled quote targets referenced by any kept message.
  const quoteClosureAdditions: string[] = [];
  for (const id of selectedIds) {
    const meta = analyzedById.get(id);
    if (
      meta?.replyTargetId !== undefined &&
      analyzedById.has(meta.replyTargetId) &&
      !selectedIds.has(meta.replyTargetId) &&
      quotedTargetIds.size + quoteClosureAdditions.length < MAX_PINNED_QUOTE_MESSAGES
    ) {
      quoteClosureAdditions.push(meta.replyTargetId);
      quotedTargetIds.add(meta.replyTargetId);
    }
  }
  for (const id of quoteClosureAdditions) {
    selectedIds.add(id);
    pinnedIds.add(id);
  }

  let selected = pool.filter((msg) => selectedIds.has(msg.messageId));

  if (
    options.maxMessages !== undefined &&
    options.maxMessages > 0 &&
    selected.length > options.maxMessages
  ) {
    const cappedIds = new Set<string>();
    for (const msg of selected) {
      if (pinnedIds.has(msg.messageId) && cappedIds.size < options.maxMessages) {
        cappedIds.add(msg.messageId);
      }
    }
    for (let i = selected.length - 1; i >= 0 && cappedIds.size < options.maxMessages; i -= 1) {
      cappedIds.add(selected[i]!.messageId);
    }
    selected = selected.filter((msg) => cappedIds.has(msg.messageId));
  }

  const quotedTargets: ChatMessage[] = [];
  const seenQuoted = new Set<string>();
  for (const msg of selected) {
    const replyTargetId = resolveReplyTargetMessageId(msg);
    if (replyTargetId === undefined || seenQuoted.has(replyTargetId)) {
      continue;
    }
    const targetMeta = analyzedById.get(replyTargetId);
    if (targetMeta !== undefined) {
      seenQuoted.add(replyTargetId);
      quotedTargets.push(targetMeta.message);
    }
  }

  const stalePersonaMessageIds = new Set<string>();
  for (const msg of [...selected, ...quotedTargets]) {
    if (analyzedById.get(msg.messageId)?.staleSelf === true) {
      stalePersonaMessageIds.add(msg.messageId);
    }
  }

  return {
    messages: selected,
    pinnedMessageIds: [...pinnedIds],
    quotedTargets,
    droppedCount: Math.max(0, pool.length - selected.length),
    usedFallback: false,
    excludedStaleGenerationMessages,
    excludedStalePersonaMessages: stalePersonaMessageIds.size,
  };
}

/**
 * Selects time- and topic-relevant context messages for a coalesced semantic-judge batch,
 * taking the union of relevant context across active candidates while always keeping all
 * non-recalled window messages and open-thread anchors in the same scope.
 */
export function selectSemanticJudgeContextMessages(
  contextMessages: readonly ChatMessage[],
  options: SelectSemanticJudgeContextOptions,
): readonly ChatMessage[] {
  const recalledIds = new Set<string>(options.knownRecalledIds ?? []);
  for (const msg of [...contextMessages, ...options.windowMessages]) {
    if (
      msg.platform === options.platform &&
      msg.groupId === options.groupId &&
      msg.recalled === true
    ) {
      recalledIds.add(msg.messageId);
    }
  }

  const scopedContext = contextMessages.filter((msg) =>
    isMessageInScope(
      msg,
      options.platform,
      options.groupId,
      options.sessionGeneration,
      recalledIds,
    ),
  );
  const scopedWindow = options.windowMessages.filter((msg) =>
    isMessageInScope(
      msg,
      options.platform,
      options.groupId,
      options.sessionGeneration,
      recalledIds,
    ),
  );
  if (scopedWindow.length === 0) {
    return [];
  }

  const candidateIdSet = new Set(options.candidateMessageIds);
  const candidates = scopedWindow.filter((msg) => candidateIdSet.has(msg.messageId));
  const anchorsToRun =
    candidates.length > 0 ? candidates : [scopedWindow[scopedWindow.length - 1]!];

  const keptById = new Map<string, ChatMessage>();
  const combinedPool = [...scopedContext, ...scopedWindow];

  for (const windowMsg of scopedWindow) {
    keptById.set(windowMsg.messageId, windowMsg);
  }
  for (const anchorId of options.anchorMessageIds ?? []) {
    const match = combinedPool.find((msg) => msg.messageId === anchorId);
    if (match !== undefined) {
      keptById.set(match.messageId, match);
    }
  }

  for (const candidate of anchorsToRun) {
    const res = selectRelevantContextMessages(combinedPool, {
      platform: options.platform,
      groupId: options.groupId,
      triggerMessage: candidate,
      ...(options.sessionGeneration !== undefined
        ? { sessionGeneration: options.sessionGeneration }
        : {}),
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options.selfUserId !== undefined ? { selfUserId: options.selfUserId } : {}),
      ...(options.botAliases !== undefined ? { botAliases: options.botAliases } : {}),
      ...(options.currentPersonaVersion !== undefined
        ? { currentPersonaVersion: options.currentPersonaVersion }
        : {}),
      ...(options.knownBotIds !== undefined ? { knownBotIds: options.knownBotIds } : {}),
      ...(options.anchorMessageIds !== undefined
        ? { anchorMessageIds: options.anchorMessageIds }
        : {}),
      knownRecalledIds: recalledIds,
      ...(options.episodeGapMs !== undefined ? { episodeGapMs: options.episodeGapMs } : {}),
      ...(options.maxUnanchoredAgeMs !== undefined
        ? { maxUnanchoredAgeMs: options.maxUnanchoredAgeMs }
        : {}),
      ...(options.immediateTurnWindowMs !== undefined
        ? { immediateTurnWindowMs: options.immediateTurnWindowMs }
        : {}),
    });
    for (const msg of res.messages) {
      keptById.set(msg.messageId, msg);
    }
  }

  const ordered = [...keptById.values()].sort((a, b) => a.timestamp - b.timestamp);
  if (
    options.maxMessages !== undefined &&
    options.maxMessages > 0 &&
    ordered.length > options.maxMessages
  ) {
    const windowIds = new Set(scopedWindow.map((m) => m.messageId));
    const anchorSet = new Set(options.anchorMessageIds ?? []);
    const keepIds = new Set<string>();
    for (const msg of ordered) {
      if (
        (windowIds.has(msg.messageId) || anchorSet.has(msg.messageId)) &&
        keepIds.size < options.maxMessages
      ) {
        keepIds.add(msg.messageId);
      }
    }
    for (let i = ordered.length - 1; i >= 0 && keepIds.size < options.maxMessages; i -= 1) {
      keepIds.add(ordered[i]!.messageId);
    }
    return ordered.filter((msg) => keepIds.has(msg.messageId));
  }

  return ordered;
}
