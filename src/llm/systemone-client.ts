import { inspect } from 'node:util';
import type { LlmProviderConfig } from '../config/index.js';
import { LlmError, classifyHttpStatus } from './errors.js';
import {
  collectProviderSecrets,
  mergeHeadersCaseInsensitive,
  postJsonWithRetry,
  readValidTokenCount,
  type HttpJsonPostResult,
} from './http.js';
import type {
  LlmAttemptRecord,
  LlmChatRequest,
  LlmChatResponse,
  LlmClient,
  LlmClientOptions,
  LlmContentPart,
  LlmMessage,
  LlmPartialUsage,
  LlmUsage,
} from './types.js';

/**
 * TypeSafe System One decision API client (`POST .../systemone`).
 *
 * System One is a typed probability decision endpoint (choice / noul questions), not a text
 * generation API. This client converts the tool-less JSON classification prompts used by the
 * gate slot (M7-2 semantic judge, M7-3 pre-send judge, M9-3 social decision) into System One
 * questions and converts the typed answers back into the strict JSON text expected upstream.
 */

type SystemOneTask = 'social_decision' | 'pre_send_judge' | 'semantic_judge' | 'smoke';

interface SystemOneChoiceQuestion {
  readonly type: 'choice';
  readonly instructions: string;
  readonly criteria: Record<string, string>;
}

interface SystemOneNoulQuestion {
  readonly type: 'noul';
  readonly instructions: string;
  readonly criteria?: Record<string, string>;
}

type SystemOneQuestion = SystemOneChoiceQuestion | SystemOneNoulQuestion;

type SystemOneState = Record<string, unknown> | string;

interface SystemOnePlan {
  readonly task: SystemOneTask;
  readonly state: SystemOneState;
  readonly questions: Record<string, SystemOneQuestion>;
  readonly candidateRefs: readonly string[];
}

const SOCIAL_ACTIONS = ['respond', 'wait', 'silent'] as const;

const PRE_SEND_STATUSES = [
  'still_valid',
  'already_answered',
  'topic_ended',
  'needs_supplement',
  'needs_correction',
  'observe',
] as const;

const PRE_SEND_EVIDENCE_STRENGTHS = ['strong', 'weak', 'none'] as const;
const PRE_SEND_NEW_INFO_RELATIONS = ['same_topic', 'unrelated'] as const;

const SEMANTIC_TARGETS = ['me', 'other_member', 'group', 'self_monologue', 'unclear'] as const;

const SEMANTIC_TOPIC_RELATIONS = [
  'bot_thread_continuation',
  'bot_topic_followup',
  'talking_about_bot',
  'new_topic_to_bot',
  'unrelated',
] as const;

const SEMANTIC_EVIDENCE_STRENGTHS = ['strong', 'weak', 'none'] as const;

const SEMANTIC_INTENTS = [
  'answer_question',
  'direct_questioning',
  'seek_help',
  'clarification',
  'third_party_relay',
  'mention_only',
  'chitchat',
  'none',
] as const;

const SEMANTIC_DECISIONS = ['respond_now', 'wait', 'observe', 'silent'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves the System One decision endpoint from a user-supplied base URL:
 * - `.../systemone` (e.g. `/inference/systemone/v1/systemone`) is preserved as-is;
 * - `.../v1` gets `/systemone` appended;
 * - anything else (root domain, `/inference/systemone`) gets `/v1/systemone` appended.
 * Query parameters are preserved.
 */
export function resolveSystemOneEndpointUrl(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/u, '');
  let endpointPath: string;
  if (basePath === '/systemone' || basePath.endsWith('/v1/systemone')) {
    endpointPath = basePath;
  } else if (basePath.endsWith('/v1')) {
    endpointPath = `${basePath}/systemone`;
  } else {
    endpointPath = `${basePath}/v1/systemone`;
  }
  parsed.pathname = endpointPath;
  return parsed.toString();
}

function extractContentText(content: string | readonly LlmContentPart[] | undefined): string {
  if (content === undefined) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  return content.map((part) => (part.type === 'text' ? part.text : '[image]')).join('\n');
}

function serializeRequestMessages(messages: readonly LlmMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === 'tool') {
      parts.push(message.content);
      continue;
    }
    const text = extractContentText(message.content);
    if (text.length > 0) {
      parts.push(text);
    }
  }
  return parts.join('\n');
}

function parseCandidateRefs(userText: string): string[] {
  const match = /^当前待判消息代号:\s*(.+)$/mu.exec(userText);
  if (match === null) {
    return [];
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const part of (match[1] ?? '').split(',')) {
    const ref = part.trim();
    if (/^m\d+$/u.test(ref) && !seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  }
  return refs;
}

function detectTask(systemText: string): SystemOneTask {
  if (systemText.includes('shouldParticipate') || systemText.includes('respond|wait|silent')) {
    return 'social_decision';
  }
  if (
    systemText.includes('newInfoRelation') ||
    systemText.includes('planned_reply') ||
    systemText.includes('already_answered')
  ) {
    return 'pre_send_judge';
  }
  if (systemText.includes('topicRelation') || systemText.includes('targetMessageRef')) {
    return 'semantic_judge';
  }
  return 'smoke';
}

function buildSocialDecisionQuestions(): Record<string, SystemOneQuestion> {
  return {
    shouldParticipate: {
      type: 'noul',
      instructions: '机器人现在是否应该参与这段群聊对话（包括立即回复或先等待下文后参与）？',
      criteria: {
        true: '话题与机器人或人设自然相关、适合接话/安慰/追问，或对方尚未说完值得等待下文',
        false: '他人正在彼此交谈无需插话、话题无关或没有把握',
      },
    },
    action: {
      type: 'choice',
      instructions: '机器人对当前群聊应采取哪种参与动作？',
      criteria: {
        respond: '话题与机器人自然相关，适合现在回复参与',
        wait: '对方可能尚未说完或话题仍在展开，先等待更多上下文',
        silent: '他人彼此交谈无需插话或无把握，保持沉默',
      },
    },
  };
}

function buildPreSendJudgeQuestions(): Record<string, SystemOneQuestion> {
  return {
    status: {
      type: 'choice',
      instructions: '结合 <planned_reply> 与最新到达的 [新消息]，原定回复当前处于哪种状态？',
      criteria: {
        still_valid: '新消息属无关话题或不影响触发话题，原定回复依然有效可发',
        already_answered: '同话题内已有新消息充分回答或解决了问题，无需重复发送',
        topic_ended: '提问者已明确表示解决、算了或话题已结束',
        needs_supplement: '同话题出现新细节或原回复遗漏关键条件，需要补充重规划',
        needs_correction: '同话题新答复存在明确事实或技术错误，需要有据纠错',
        observe: '局势不明朗，暂时只宜继续观察而不发旧回复',
      },
    },
    evidenceStrength: {
      type: 'choice',
      instructions: '做出上述复判状态的群聊文本证据强度如何？',
      criteria: {
        strong: '有明确、直接的同话题文本依据',
        weak: '仅有间接或模糊线索',
        none: '没有相关证据',
      },
    },
    newInfoRelation: {
      type: 'choice',
      instructions: '[新消息] 与 [触发] 消息是否属于同一话题？',
      criteria: {
        same_topic: '属于同一话题的延续、解答、补充或收尾',
        unrelated: '属于不同话题或无关闲聊',
      },
    },
  };
}

function buildSemanticJudgeQuestions(
  candidateRefs: readonly string[],
): Record<string, SystemOneQuestion> {
  const questions: Record<string, SystemOneQuestion> = {
    target: {
      type: 'choice',
      instructions: '[待判] 消息的真实对话目标是谁？',
      criteria: {
        me: '明确对 self(你/机器人) 说话、回答 self 的提问、或直接质疑/求助 self',
        other_member: '对其他群友或别的机器人说话、点名他人或回应他人',
        group: '面向全群的泛化发言或公共讨论',
        self_monologue: '发言者自言自语或感叹',
        unclear: '指代不明或对话目标难以确定',
      },
    },
    topicRelation: {
      type: 'choice',
      instructions: '[待判] 消息与 self(你/机器人) 的话题关系是什么？',
      criteria: {
        bot_thread_continuation: '直接接续或回答 self 此前发起的未答提问/对话线程',
        bot_topic_followup: '顺着 self 刚参与过的话题继续追问、质疑或讨论',
        talking_about_bot: '在第三人称谈论或提及 self，而非直接与 self 对话',
        new_topic_to_bot: '用别名或代词向 self 发起新的求助或话题',
        unrelated: '与 self 无关的其他群聊话题',
      },
    },
    evidenceStrength: {
      type: 'choice',
      instructions: '判断对话目标与话题关系的文本证据有多强？',
      criteria: {
        strong: '有明确的上下文指代、问答衔接或别名呼唤证据',
        weak: '仅有弱线索或存在歧义',
        none: '无证据表明与 self 有关',
      },
    },
    intent: {
      type: 'choice',
      instructions: '[待判] 消息针对参与判断属于哪种意图？',
      criteria: {
        answer_question: '回答 self 此前提出的问题',
        direct_questioning: '直接质疑、纠错或反问 self 的发言',
        seek_help: '向 self 求助或请教问题',
        clarification: '就 self 的发言请求澄清或补充说明',
        third_party_relay: '向他人转述 self 的话或借 self 话题对他人说话',
        mention_only: '仅顺带提及 self 名字而无交互意图',
        chitchat: '普通日常闲聊或接梗',
        none: '无相关交互意图',
      },
    },
    decision: {
      type: 'choice',
      instructions: '综合安全规则与判断准则，self 当前应做出什么参与决策？',
      criteria: {
        respond_now:
          '证据明确指向 self 且需要立即回应（严禁用于转向他人、第三人称谈论或弱证据场景）',
        wait: '消息是未说完的碎片且明显还有下文，先短暂等待',
        observe: '仅保持观察，不立即发言',
        silent: '无关或无需插话，保持沉默',
      },
    },
  };

  if (candidateRefs.length > 1) {
    const criteria: Record<string, string> = {};
    for (const ref of candidateRefs) {
      criteria[ref] = `聊天记录中标有 [待判] 的消息 ${ref}`;
    }
    questions['targetMessageRef'] = {
      type: 'choice',
      instructions: '在所有 [待判] 候选消息代号中，哪一条是最主要的触发判断目标消息？',
      criteria,
    };
  }
  return questions;
}

function parseUsage(rawUsage: unknown): {
  usage?: LlmUsage;
  partialUsage?: LlmPartialUsage;
} {
  if (!isRecord(rawUsage)) {
    return {};
  }
  const rawInput = rawUsage['input_tokens'] ?? rawUsage['prompt_tokens'];
  const rawOutput = rawUsage['output_tokens'] ?? rawUsage['completion_tokens'];
  const validInput = readValidTokenCount(rawInput);
  const validOutput = readValidTokenCount(rawOutput);
  const hasCorruptInput = rawInput !== undefined && validInput === undefined;
  const hasCorruptOutput = rawOutput !== undefined && validOutput === undefined;

  if (hasCorruptInput || hasCorruptOutput) {
    const partial: LlmPartialUsage = {
      ...(validInput !== undefined ? { inputTokens: validInput } : {}),
      ...(validOutput !== undefined ? { outputTokens: validOutput } : {}),
    };
    return Object.keys(partial).length > 0 ? { partialUsage: partial } : {};
  }
  if (validInput === undefined || validOutput === undefined) {
    const partial: LlmPartialUsage = {
      ...(validInput !== undefined ? { inputTokens: validInput } : {}),
      ...(validOutput !== undefined ? { outputTokens: validOutput } : {}),
    };
    return Object.keys(partial).length > 0 ? { partialUsage: partial } : {};
  }
  return {
    usage: {
      inputTokens: validInput,
      outputTokens: validOutput,
      totalTokens: validInput + validOutput,
    },
  };
}

function formatResponseFormatError(
  provider: string,
  secrets: readonly string[],
  message: string,
): LlmError {
  return new LlmError({
    category: 'response_format',
    provider,
    message,
    retryable: false,
    secrets,
  });
}

function readChoiceAnswer(
  provider: string,
  secrets: readonly string[],
  answers: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
): string {
  const raw = answers[field];
  if (!isRecord(raw)) {
    throw formatResponseFormatError(
      provider,
      secrets,
      `SystemOne response is missing answers.${field}`,
    );
  }
  if (raw['type'] !== 'choice') {
    throw formatResponseFormatError(
      provider,
      secrets,
      `SystemOne answer answers.${field} must have type "choice"`,
    );
  }
  const choice = raw['choice'];
  if (typeof choice !== 'string' || !allowed.includes(choice)) {
    throw formatResponseFormatError(
      provider,
      secrets,
      `SystemOne answer answers.${field} has an unknown choice value`,
    );
  }
  return choice;
}

function readNoulAnswer(
  provider: string,
  secrets: readonly string[],
  answers: Record<string, unknown>,
  field: string,
): number {
  const raw = answers[field];
  if (!isRecord(raw)) {
    throw formatResponseFormatError(
      provider,
      secrets,
      `SystemOne response is missing answers.${field}`,
    );
  }
  if (raw['type'] !== 'noul') {
    throw formatResponseFormatError(
      provider,
      secrets,
      `SystemOne answer answers.${field} must have type "noul"`,
    );
  }
  const value = raw['noul'];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw formatResponseFormatError(
      provider,
      secrets,
      `SystemOne answer answers.${field}.noul must be a finite number in [0, 1]`,
    );
  }
  return value;
}

export class SystemOneDecisionClient implements LlmClient {
  public readonly provider: string;
  public readonly kind = 'systemone' as const;
  public readonly model: string;

  readonly #providerConfig: LlmProviderConfig;
  readonly #options: LlmClientOptions;
  readonly #secrets: readonly string[];

  constructor(providerConfig: LlmProviderConfig, model: string, options: LlmClientOptions = {}) {
    this.#providerConfig = providerConfig;
    this.provider = providerConfig.name;
    this.model = model;
    this.#options = options;
    this.#secrets = collectProviderSecrets(providerConfig.apiKey, providerConfig.headers);
  }

  [inspect.custom](): Record<string, unknown> {
    return {
      provider: this.provider,
      kind: this.kind,
      model: this.model,
    };
  }

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    if (request.tools !== undefined && request.tools.length > 0) {
      throw new LlmError({
        category: 'invalid_request',
        provider: this.provider,
        message: 'SystemOne decision models do not support tool definitions',
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const systemText = request.system ?? '';
    const userText = serializeRequestMessages(request.messages);
    const plan = this.buildPlan(systemText, userText, request.messages.length);
    const body = {
      model: this.model,
      state: plan.state,
      questions: plan.questions,
    };

    const headers = mergeHeadersCaseInsensitive(
      {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.#providerConfig.apiKey}`,
      },
      this.#providerConfig.headers,
    );

    const httpResult = await postJsonWithRetry({
      provider: this.provider,
      url: resolveSystemOneEndpointUrl(this.#providerConfig.baseUrl),
      headers,
      body,
      secrets: this.#secrets,
      ...(this.#options.timeoutMs !== undefined ? { timeoutMs: this.#options.timeoutMs } : {}),
      ...(this.#options.retry !== undefined ? { retry: this.#options.retry } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      ...(this.#options.fetchFn !== undefined ? { fetchFn: this.#options.fetchFn } : {}),
      ...(request.onBeforeRetryAttempt !== undefined
        ? { onBeforeRetryAttempt: request.onBeforeRetryAttempt }
        : {}),
    });

    try {
      return this.parseResponse(httpResult, plan);
    } catch (error: unknown) {
      if (error instanceof LlmError) {
        const failedRecords: LlmAttemptRecord[] = httpResult.attemptRecords.map((rec, idx) =>
          idx === httpResult.attemptRecords.length - 1
            ? { ...rec, outcome: 'failed', usage: 'unknown' }
            : rec,
        );
        throw new LlmError({
          category: error.category,
          provider: error.provider,
          message: error.message,
          retryable: error.retryable,
          attempts: httpResult.attempts,
          attemptRecords: failedRecords,
          ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
          ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
          secrets: this.#secrets,
        });
      }
      throw error;
    }
  }

  private buildPlan(systemText: string, userText: string, messageCount: number): SystemOnePlan {
    const task = detectTask(systemText);
    if (task === 'smoke') {
      if (messageCount === 0 || (userText.trim().length === 0 && systemText.trim().length === 0)) {
        throw new LlmError({
          category: 'invalid_request',
          provider: this.provider,
          message:
            'SystemOne smoke request requires at least one readable message or system prompt',
          retryable: false,
          secrets: this.#secrets,
        });
      }
      return {
        task,
        state: systemText.length > 0 ? { system: systemText, prompt: userText } : userText,
        questions: {
          smoke_ok: {
            type: 'noul',
            instructions: 'Does the provided input contain a readable message or prompt?',
          },
        },
        candidateRefs: [],
      };
    }

    const state: SystemOneState = { guidelines: systemText, context: userText };
    if (task === 'social_decision') {
      return { task, state, questions: buildSocialDecisionQuestions(), candidateRefs: [] };
    }
    if (task === 'pre_send_judge') {
      return { task, state, questions: buildPreSendJudgeQuestions(), candidateRefs: [] };
    }
    const candidateRefs = parseCandidateRefs(userText);
    return {
      task,
      state,
      questions: buildSemanticJudgeQuestions(candidateRefs),
      candidateRefs,
    };
  }

  private parseResponse(httpResult: HttpJsonPostResult, plan: SystemOnePlan): LlmChatResponse {
    const raw = httpResult.data;
    if (!isRecord(raw)) {
      throw formatResponseFormatError(
        this.provider,
        this.#secrets,
        'SystemOne response payload must be a JSON object',
      );
    }

    if (raw['type'] === 'error' || isRecord(raw['error'])) {
      const nested = isRecord(raw['error']) ? raw['error'] : raw;
      const message =
        typeof nested['message'] === 'string' ? nested['message'] : 'Unknown gateway error';
      const status = typeof raw['status'] === 'number' ? raw['status'] : 500;
      const { category } = classifyHttpStatus(status);
      throw new LlmError({
        category,
        provider: this.provider,
        message: `SystemOne error response from ${this.provider}: ${message}`,
        retryable: false,
        secrets: this.#secrets,
      });
    }

    const answers = raw['answers'];
    if (!isRecord(answers)) {
      throw formatResponseFormatError(
        this.provider,
        this.#secrets,
        'SystemOne response is missing an "answers" object',
      );
    }

    const rawModel =
      typeof raw['model'] === 'string' && raw['model'].length > 0 ? raw['model'] : this.model;
    const text = this.reconstructText(plan, answers, rawModel);
    const { usage, partialUsage } = parseUsage(raw['usage']);

    const attemptRecords: LlmAttemptRecord[] = httpResult.attemptRecords.map((rec, idx) =>
      idx === httpResult.attemptRecords.length - 1
        ? {
            ...rec,
            usage: usage ?? 'unknown',
            ...(partialUsage !== undefined ? { partialUsage } : {}),
          }
        : rec,
    );

    return {
      text,
      toolCalls: [],
      stopReason: 'stop',
      ...(usage !== undefined ? { usage } : {}),
      ...(partialUsage !== undefined ? { partialUsage } : {}),
      attempts: httpResult.attempts,
      attemptRecords,
      raw,
    };
  }

  private reconstructText(
    plan: SystemOnePlan,
    answers: Record<string, unknown>,
    rawModel: string,
  ): string {
    switch (plan.task) {
      case 'social_decision': {
        const action = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'action',
          SOCIAL_ACTIONS,
        );
        const noul = readNoulAnswer(this.provider, this.#secrets, answers, 'shouldParticipate');
        const shouldParticipate =
          action === 'silent' ? false : action === 'respond' ? true : noul >= 0.5;
        return JSON.stringify({ shouldParticipate, action });
      }
      case 'pre_send_judge': {
        const status = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'status',
          PRE_SEND_STATUSES,
        );
        const evidenceStrength = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'evidenceStrength',
          PRE_SEND_EVIDENCE_STRENGTHS,
        );
        const newInfoRelation = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'newInfoRelation',
          PRE_SEND_NEW_INFO_RELATIONS,
        );
        return JSON.stringify({ status, evidenceStrength, newInfoRelation });
      }
      case 'semantic_judge': {
        const target = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'target',
          SEMANTIC_TARGETS,
        );
        const topicRelation = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'topicRelation',
          SEMANTIC_TOPIC_RELATIONS,
        );
        const evidenceStrength = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'evidenceStrength',
          SEMANTIC_EVIDENCE_STRENGTHS,
        );
        const intent = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'intent',
          SEMANTIC_INTENTS,
        );
        const decision = readChoiceAnswer(
          this.provider,
          this.#secrets,
          answers,
          'decision',
          SEMANTIC_DECISIONS,
        );
        let targetMessageRef: string | undefined;
        if (plan.candidateRefs.length > 1) {
          targetMessageRef = readChoiceAnswer(
            this.provider,
            this.#secrets,
            answers,
            'targetMessageRef',
            plan.candidateRefs,
          );
        } else if (plan.candidateRefs.length === 1) {
          targetMessageRef = plan.candidateRefs[0];
        }
        return JSON.stringify({
          target,
          topicRelation,
          evidenceStrength,
          intent,
          decision,
          ...(targetMessageRef !== undefined ? { targetMessageRef } : {}),
        });
      }
      case 'smoke': {
        const noul = readNoulAnswer(this.provider, this.#secrets, answers, 'smoke_ok');
        return JSON.stringify({ systemone: true, model: rawModel, noul });
      }
    }
  }
}
