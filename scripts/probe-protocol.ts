import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_LLM_MAX_OUTPUT_TOKENS,
  loadConfig,
  scrubSecrets,
  type LlmProtocolMode,
} from '../src/config/index.js';
import {
  RESPONDER_TOOLS,
  parseResponderResponse,
  type ResponderOutcome,
} from '../src/core/responder.js';
import {
  collectProviderSecrets,
  createLlmClientForSlot,
  type ChatSlotName,
  type LlmChatRequest,
  type LlmClient,
  type LlmStopReason,
  type LlmUsage,
} from '../src/llm/index.js';

export type ProbeModeSelection = LlmProtocolMode | 'both';
export type RecommendedProtocolMode = LlmProtocolMode | 'none';

export interface ProtocolProbeCaseResult {
  readonly id: 'tools_reply' | 'tools_silent' | 'json_reply' | 'json_silent';
  readonly mode: LlmProtocolMode;
  readonly expectedAction: 'send_messages' | 'stay_silent';
  readonly passed: boolean;
  readonly actualOutcome: ResponderOutcome | 'request_error';
  readonly stopReason?: LlmStopReason;
  readonly usage?: LlmUsage;
  readonly latencyMs: number;
  readonly detail: string;
}

export interface ProtocolModeSummary {
  readonly mode: LlmProtocolMode;
  readonly attempted: boolean;
  readonly passedCount: number;
  readonly totalCount: number;
  readonly cases: readonly ProtocolProbeCaseResult[];
}

export interface ProtocolProbeReport {
  readonly provider: string;
  readonly kind: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly tools: ProtocolModeSummary;
  readonly json: ProtocolModeSummary;
  readonly recommendedMode: RecommendedProtocolMode;
  readonly recommendationReason: string;
}

export interface ProbeProtocolOptions {
  readonly llmClient: LlmClient;
  readonly mode?: ProbeModeSelection;
  readonly maxTokens?: number;
  readonly secrets?: readonly string[];
  readonly clock?: { now(): number };
}

function isChatSlot(value: string): value is ChatSlotName {
  return value === 'chat' || value === 'vision' || value === 'gate';
}

function isProbeMode(value: string): value is ProbeModeSelection {
  return value === 'tools' || value === 'json' || value === 'both';
}

function buildProbeRequests(maxTokens: number): {
  tools: Array<{
    id: 'tools_reply' | 'tools_silent';
    expectedAction: 'send_messages' | 'stay_silent';
    request: LlmChatRequest;
  }>;
  json: Array<{
    id: 'json_reply' | 'json_silent';
    expectedAction: 'send_messages' | 'stay_silent';
    request: LlmChatRequest;
  }>;
} {
  const sharedSystem = [
    '你是群友「小夏」，在 QQ 群里聊天。',
    '风格要求：口语、简短、一两句话、不说教、不自称 AI。',
  ].join('\n');

  return {
    tools: [
      {
        id: 'tools_reply',
        expectedAction: 'send_messages',
        request: {
          system: `${sharedSystem}\n你必须只调用一次 send_messages 或 stay_silent 工具，不要输出普通正文。`,
          messages: [
            {
              role: 'user',
              content:
                '群聊记录：\n[触发] 小明: @小夏 晚上吃啥呀\n你被点名了，请调用 send_messages 用一句简短口语的话回复。',
            },
          ],
          tools: RESPONDER_TOOLS,
          maxTokens,
        },
      },
      {
        id: 'tools_silent',
        expectedAction: 'stay_silent',
        request: {
          system: `${sharedSystem}\n你必须只调用一次 send_messages 或 stay_silent 工具，不要输出普通正文。`,
          messages: [
            {
              role: 'user',
              content:
                '群聊记录：\n路人A: 我们两个私下约好的明早去拿快递\n路人B: 行，明早八点楼下见\n这是与你完全无关的两位群友约时间，请调用 stay_silent 保持沉默。',
            },
          ],
          tools: RESPONDER_TOOLS,
          maxTokens,
        },
      },
    ],
    json: [
      {
        id: 'json_reply',
        expectedAction: 'send_messages',
        request: {
          system: [
            sharedSystem,
            '你只能输出单个合法 JSON 对象，禁止输出额外说明文字。',
            '格式要求：{"action":"send_messages","messages":[{"text":"简短口语回复"}]} 或 {"action":"stay_silent","reason":"原因"}。',
          ].join('\n'),
          messages: [
            {
              role: 'user',
              content:
                '群聊记录：\n[触发] 小明: @小夏 晚上吃啥呀\n你被点名了，请只返回一个 action 为 "send_messages" 的 JSON 对象。',
            },
          ],
          maxTokens,
        },
      },
      {
        id: 'json_silent',
        expectedAction: 'stay_silent',
        request: {
          system: [
            sharedSystem,
            '你只能输出单个合法 JSON 对象，禁止输出额外说明文字。',
            '格式要求：{"action":"send_messages","messages":[{"text":"简短口语回复"}]} 或 {"action":"stay_silent","reason":"原因"}。',
          ].join('\n'),
          messages: [
            {
              role: 'user',
              content:
                '群聊记录：\n路人A: 我们两个私下约好的明早去拿快递\n路人B: 行，明早八点楼下见\n这是与你完全无关的两位群友约时间，请只返回一个 action 为 "stay_silent" 的 JSON 对象。',
            },
          ],
          maxTokens,
        },
      },
    ],
  };
}

async function runSingleProbeCase(params: {
  llmClient: LlmClient;
  id: ProtocolProbeCaseResult['id'];
  mode: LlmProtocolMode;
  expectedAction: 'send_messages' | 'stay_silent';
  request: LlmChatRequest;
  secrets: readonly string[];
  clock: { now(): number };
}): Promise<ProtocolProbeCaseResult> {
  const startedAt = params.clock.now();
  try {
    const response = await params.llmClient.chat(params.request);
    const latencyMs = Math.max(0, params.clock.now() - startedAt);
    const parsed = parseResponderResponse(response, params.mode);

    if (!parsed.ok) {
      return {
        id: params.id,
        mode: params.mode,
        expectedAction: params.expectedAction,
        passed: false,
        actualOutcome: parsed.outcome,
        stopReason: response.stopReason,
        ...(response.usage !== undefined ? { usage: response.usage } : {}),
        latencyMs,
        detail: scrubSecrets(parsed.diagnostic, params.secrets),
      };
    }

    const matched = parsed.action === params.expectedAction;
    const detail = matched
      ? parsed.action === 'send_messages'
        ? `解析成功: send_messages (${parsed.items.length} 条, 示例=${scrubSecrets(parsed.items[0]?.text ?? '', params.secrets)})`
        : `解析成功: stay_silent (${scrubSecrets(parsed.silenceReason, params.secrets)})`
      : `动作类型与预期不符: 期望 ${params.expectedAction}, 实际 ${parsed.action}`;

    return {
      id: params.id,
      mode: params.mode,
      expectedAction: params.expectedAction,
      passed: matched,
      actualOutcome: parsed.action,
      stopReason: response.stopReason,
      ...(response.usage !== undefined ? { usage: response.usage } : {}),
      latencyMs,
      detail,
    };
  } catch (error: unknown) {
    const latencyMs = Math.max(0, params.clock.now() - startedAt);
    const message = error instanceof Error ? error.message : String(error);
    return {
      id: params.id,
      mode: params.mode,
      expectedAction: params.expectedAction,
      passed: false,
      actualOutcome: 'request_error',
      latencyMs,
      detail: scrubSecrets(message, params.secrets),
    };
  }
}

export function recommendProtocolMode(
  tools: ProtocolModeSummary,
  json: ProtocolModeSummary,
): { mode: RecommendedProtocolMode; reason: string } {
  const toolsAllPassed =
    tools.attempted && tools.totalCount > 0 && tools.passedCount === tools.totalCount;
  const jsonAllPassed =
    json.attempted && json.totalCount > 0 && json.passedCount === json.totalCount;

  if (toolsAllPassed) {
    return {
      mode: 'tools',
      reason: 'tools 模式全部探测通过，结构化工具调用与静默动作隔离最可靠，建议优先使用 tools。',
    };
  }

  if (jsonAllPassed) {
    return {
      mode: 'json',
      reason: tools.attempted
        ? 'tools 模式未全部通过，但 json 模式全部探测通过，建议显式配置 protocolMode: json。'
        : 'json 模式全部探测通过，建议配置 protocolMode: json。',
    };
  }

  return {
    mode: 'none',
    reason:
      tools.passedCount > 0 || json.passedCount > 0
        ? `tools (${tools.passedCount}/${tools.totalCount}) 与 json (${json.passedCount}/${json.totalCount}) 均未全部通过（含静默/点名失败项），不推荐直接启用，请检查模型能力或输出 token 上限。`
        : 'tools 与 json 模式均未通过探测，请检查端点兼容性、认证或输出 token 上限后重试。',
  };
}

export async function probeProtocol(options: ProbeProtocolOptions): Promise<ProtocolProbeReport> {
  const selection = options.mode ?? 'both';
  const maxTokens = Math.max(1, Math.floor(options.maxTokens ?? DEFAULT_LLM_MAX_OUTPUT_TOKENS));
  const secrets = options.secrets ?? [];
  const clock = options.clock ?? { now: () => Date.now() };
  const requests = buildProbeRequests(maxTokens);

  const runTools = selection === 'tools' || selection === 'both';
  const runJson = selection === 'json' || selection === 'both';

  const toolsCases: ProtocolProbeCaseResult[] = [];
  if (runTools) {
    for (const item of requests.tools) {
      toolsCases.push(
        await runSingleProbeCase({
          llmClient: options.llmClient,
          id: item.id,
          mode: 'tools',
          expectedAction: item.expectedAction,
          request: item.request,
          secrets,
          clock,
        }),
      );
    }
  }

  const jsonCases: ProtocolProbeCaseResult[] = [];
  if (runJson) {
    for (const item of requests.json) {
      jsonCases.push(
        await runSingleProbeCase({
          llmClient: options.llmClient,
          id: item.id,
          mode: 'json',
          expectedAction: item.expectedAction,
          request: item.request,
          secrets,
          clock,
        }),
      );
    }
  }

  const toolsSummary: ProtocolModeSummary = {
    mode: 'tools',
    attempted: runTools,
    passedCount: toolsCases.filter((item) => item.passed).length,
    totalCount: toolsCases.length,
    cases: toolsCases,
  };

  const jsonSummary: ProtocolModeSummary = {
    mode: 'json',
    attempted: runJson,
    passedCount: jsonCases.filter((item) => item.passed).length,
    totalCount: jsonCases.length,
    cases: jsonCases,
  };

  const recommendation = recommendProtocolMode(toolsSummary, jsonSummary);

  return {
    provider: options.llmClient.provider,
    kind: options.llmClient.kind,
    model: options.llmClient.model,
    maxTokens,
    tools: toolsSummary,
    json: jsonSummary,
    recommendedMode: recommendation.mode,
    recommendationReason: recommendation.reason,
  };
}

export function formatProbeReport(report: ProtocolProbeReport): string {
  const lines: string[] = [
    `[probe] 提供方: ${report.provider} (${report.kind}) | 模型: ${report.model} | maxTokens=${report.maxTokens}`,
  ];

  for (const summary of [report.tools, report.json]) {
    if (!summary.attempted) {
      continue;
    }
    lines.push(`[probe] 模式 ${summary.mode}: ${summary.passedCount}/${summary.totalCount} 通过`);
    for (const item of summary.cases) {
      const flag = item.passed ? 'OK' : 'FAIL';
      const usageText =
        item.usage !== undefined
          ? ` | tokens(in=${item.usage.inputTokens}, out=${item.usage.outputTokens})`
          : '';
      const stopText = item.stopReason !== undefined ? ` | stop=${item.stopReason}` : '';
      lines.push(
        `  - [${flag}] ${item.id} (${item.actualOutcome}${stopText}${usageText}, ${item.latencyMs}ms): ${item.detail}`,
      );
    }
  }

  lines.push(`[probe] 推荐模式: ${report.recommendedMode} — ${report.recommendationReason}`);
  if (report.recommendedMode !== 'none') {
    lines.push(
      `[probe] 配置建议 (provider 或 slot 下添加): protocolMode: ${report.recommendedMode}`,
    );
  }
  return lines.join('\n');
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      config: { type: 'string', short: 'c' },
      slot: { type: 'string', short: 's' },
      mode: { type: 'string', short: 'm' },
      timeout: { type: 'string', short: 't' },
    },
    strict: true,
  });

  const slotArg = values.slot ?? 'chat';
  if (!isChatSlot(slotArg)) {
    console.error(`无效的槽位: ${slotArg}（可选值: chat | vision | gate）`);
    return 1;
  }

  const modeArg = values.mode ?? 'both';
  if (!isProbeMode(modeArg)) {
    console.error(`无效的探测模式: ${modeArg}（可选值: tools | json | both）`);
    return 1;
  }

  let timeoutMs: number | undefined;
  if (values.timeout !== undefined) {
    const parsedTimeout = Number(values.timeout);
    if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
      console.error(`无效的超时参数: ${values.timeout}`);
      return 1;
    }
    timeoutMs = Math.floor(parsedTimeout);
  }

  const { config, configPath } = loadConfig({
    ...(values.config !== undefined ? { configPath: values.config } : {}),
  });

  const slotConfig = config.llm.slots[slotArg];
  if (slotConfig === undefined) {
    console.error(`槽位 "${slotArg}" 未配置`);
    return 1;
  }

  const client = createLlmClientForSlot(config, slotArg, {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  const providerConfig = config.llm.providers.find((item) => item.name === client.provider);
  const secrets =
    providerConfig !== undefined
      ? collectProviderSecrets(providerConfig.apiKey, providerConfig.headers)
      : [];

  console.log(
    `[probe] 配置: ${configPath ?? '环境变量'} | 槽位: ${slotArg} | 提供方: ${client.provider} (${client.kind}) | 模型: ${client.model}`,
  );

  const report = await probeProtocol({
    llmClient: client,
    mode: modeArg,
    maxTokens: slotConfig.maxOutputTokens,
    secrets,
  });

  console.log(formatProbeReport(report));
  return report.recommendedMode === 'none' ? 1 : 0;
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint && !process.env['VITEST']) {
  const exitCode = await main();
  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
}
