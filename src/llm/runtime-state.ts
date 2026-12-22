import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  ConfigError,
  ConfigValidationError,
  DEFAULT_LLM_PROTOCOL_MODE,
  loadConfig,
  type AppConfig,
  type LlmProviderConfig,
  type LlmProviderKind,
  type LlmProtocolMode,
  type LlmSlotConfig,
  type LlmSlotsConfig,
  type LoadConfigOptions,
  type LoadedConfigResult,
} from '../config/index.js';
import {
  createEmbeddingClientForSlot,
  createLlmClientForSlot,
  type ChatSlotName,
  type LlmSlotName,
} from './factory.js';
import { LlmError } from './errors.js';
import { collectProviderSecrets } from './http.js';
import type {
  EmbeddingClient,
  EmbeddingRequest,
  EmbeddingResponse,
  LlmChatRequest,
  LlmChatResponse,
  LlmClient,
  LlmStopReason,
} from './types.js';

export const LLM_SLOT_NAMES: readonly LlmSlotName[] = [
  'chat',
  'vision',
  'gate',
  'memory',
  'translate',
  'embedding',
];

const EMBEDDING_CLIENT_OPTIONS = {
  timeoutMs: 3_000,
  retry: { maxRetries: 0 },
} as const;

const MAX_MODEL_ID_LENGTH = 128;

export type LlmRefreshErrorCategory =
  'file_not_found' | 'permission_denied' | 'invalid_config' | 'other';

export const LLM_REFRESH_ERROR_CATEGORY_LABELS: Readonly<Record<LlmRefreshErrorCategory, string>> =
  {
    file_not_found: '文件不存在',
    permission_denied: '无权限',
    invalid_config: '解析或校验失败',
    other: '其他',
  };

export type LlmSlotSource = 'config' | 'override' | 'fallback_chat' | 'unconfigured';

export interface LlmSlotStatus {
  readonly slot: LlmSlotName;
  readonly source: LlmSlotSource;
  readonly overridden: boolean;
  readonly provider?: string;
  readonly kind?: LlmProviderKind;
  readonly model?: string;
  readonly protocolMode?: LlmProtocolMode;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
}

export interface LlmStatusSummary {
  readonly version: string;
  readonly loadedAt: number;
  readonly slots: readonly LlmSlotStatus[];
}

export type LlmTraceSlot = LlmSlotName | 'reflection';
export type LlmGateTaskKind = 'semantic_judge' | 'social_decision' | 'pre_send_judge' | 'gate';

export interface LlmCallTraceEvent {
  readonly slot: LlmTraceSlot;
  readonly gateTask?: LlmGateTaskKind;
  readonly provider: string;
  readonly kind: LlmProviderKind;
  readonly model: string;
  readonly operation: 'chat' | 'embed';
  readonly status: 'ok' | 'error';
  readonly durationMs: number;
  readonly stopReason?: LlmStopReason;
  readonly toolCallCount?: number;
  readonly inputCount?: number;
  readonly dimensions?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly errorCategory?: string;
  readonly statusCode?: number;
}

export interface LlmRefreshResult {
  readonly sourceAvailable: boolean;
  readonly changed: boolean;
  readonly previousVersion: string;
  readonly version: string;
  readonly loadedAt: number;
  readonly retainedOverrides: readonly LlmSlotName[];
  readonly droppedOverrides: readonly LlmSlotName[];
  readonly errorCategory?: LlmRefreshErrorCategory;
  readonly reloadedSections?: readonly string[];
}

export type LlmModelOverrideErrorCode =
  | 'unknown_slot'
  | 'invalid_target'
  | 'invalid_model'
  | 'unknown_provider'
  | 'systemone_not_allowed'
  | 'embedding_requires_openai'
  | 'client_build_failed';

export interface LlmModelOverrideFailure {
  readonly ok: false;
  readonly reason: LlmModelOverrideErrorCode;
  readonly message: string;
}

export type LlmModelOverrideResult =
  | {
      readonly ok: true;
      readonly slot: LlmSlotName;
      readonly provider: string;
      readonly model: string;
      readonly overridden: true;
    }
  | LlmModelOverrideFailure;

export interface LlmSlotOverrideResetResult {
  readonly cleared: readonly LlmSlotName[];
  readonly changed: boolean;
}

export interface LlmInjectedClients {
  readonly llmClient?: LlmClient;
  readonly visionLlmClient?: LlmClient;
  readonly gateLlmClient?: LlmClient;
  readonly reflectionLlmClient?: LlmClient;
  readonly embeddingClient?: EmbeddingClient;
}

export interface LlmRuntimeStateOptions {
  readonly initialLlmConfig: AppConfig['llm'];
  readonly reloadSource?: LoadConfigOptions;
  readonly loader?: (options: LoadConfigOptions) => LoadedConfigResult;
  readonly clock?: { now(): number };
  readonly injected?: LlmInjectedClients;
  readonly reflectionAllowChatFallback?: boolean;
  readonly onSecrets?: (secrets: readonly string[]) => void;
  readonly onChanged?: (change: LlmStateChange) => void;
  readonly onModelCall?: (event: LlmCallTraceEvent) => void;
  readonly onConfigReloaded?: (params: {
    readonly config: AppConfig;
    readonly reason: 'file_reload' | 'force_reload';
  }) => readonly string[] | void;
}

export interface LlmStateChange {
  readonly reason: 'file_reload' | 'force_reload' | 'override_set' | 'override_reset';
  readonly slots: readonly LlmSlotName[];
  readonly version: string;
}

export interface LlmChatRuntimeConfig {
  readonly protocolMode: LlmProtocolMode;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface LlmJudgeRuntimeConfig {
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

export interface LlmReloadDiagnostics {
  readonly refreshChecks: number;
  readonly loadAttempts: number;
}

interface LlmSlotOverride {
  readonly provider: string;
  readonly model: string;
}

interface ResolvedSlotRuntime {
  readonly status: LlmSlotStatus;
  readonly protocolMode: LlmProtocolMode;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
}

interface ConcreteClients {
  readonly chat: LlmClient;
  readonly vision: LlmClient;
  readonly gate: LlmClient;
  readonly memorySlot: LlmClient;
  readonly translateSlot: LlmClient;
  readonly embedding: EmbeddingClient | undefined;
  readonly reflection: LlmClient | undefined;
}

function emitModelCallTrace(
  callback: ((event: LlmCallTraceEvent) => void) | undefined,
  event: LlmCallTraceEvent,
): void {
  if (callback === undefined) {
    return;
  }
  try {
    callback(event);
  } catch {
    void 0;
  }
}

function detectGateTask(system: string): LlmGateTaskKind {
  if (system.includes('shouldParticipate') || system.includes('respond|wait|silent')) {
    return 'social_decision';
  }
  if (
    system.includes('newInfoRelation') ||
    system.includes('planned_reply') ||
    system.includes('already_answered')
  ) {
    return 'pre_send_judge';
  }
  if (system.includes('topicRelation') || system.includes('targetMessageRef')) {
    return 'semantic_judge';
  }
  return 'gate';
}

function extractErrorStatusCode(error: unknown): number | undefined {
  if (error instanceof LlmError) {
    return error.statusCode;
  }
  if (typeof error === 'object' && error !== null) {
    const raw = (error as { readonly statusCode?: unknown }).statusCode;
    if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599) {
      return raw;
    }
  }
  return undefined;
}

function traceLlmErrorFields(error: unknown): {
  readonly errorCategory: string;
  readonly statusCode?: number;
} {
  const statusCode = extractErrorStatusCode(error);
  return {
    errorCategory: error instanceof LlmError ? error.category : 'unknown',
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
}

class DynamicLlmClient implements LlmClient {
  private readonly resolve: () => LlmClient;
  private readonly slot: LlmTraceSlot;
  private readonly onModelCall: ((event: LlmCallTraceEvent) => void) | undefined;

  constructor(
    resolve: () => LlmClient,
    slot: LlmTraceSlot,
    onModelCall?: (event: LlmCallTraceEvent) => void,
  ) {
    this.resolve = resolve;
    this.slot = slot;
    this.onModelCall = onModelCall;
  }

  get provider(): string {
    return this.resolve().provider;
  }

  get kind(): LlmProviderKind {
    return this.resolve().kind;
  }

  get model(): string {
    return this.resolve().model;
  }

  chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const client = this.resolve();
    const provider = client.provider;
    const kind = client.kind;
    const model = client.model;
    const gateTask = this.slot === 'gate' ? detectGateTask(request.system ?? '') : undefined;
    const startPerf = performance.now();
    let pending: Promise<LlmChatResponse>;
    try {
      pending = client.chat(request);
    } catch (error: unknown) {
      const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
      emitModelCallTrace(this.onModelCall, {
        slot: this.slot,
        ...(gateTask !== undefined ? { gateTask } : {}),
        provider,
        kind,
        model,
        operation: 'chat',
        status: 'error',
        durationMs,
        ...traceLlmErrorFields(error),
      });
      throw error;
    }
    pending.then(
      (response) => {
        const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
        const usage = response.usage;
        const partialUsage = response.partialUsage;
        const inputTokens = usage?.inputTokens ?? partialUsage?.inputTokens;
        const outputTokens = usage?.outputTokens ?? partialUsage?.outputTokens;
        const totalTokens = usage?.totalTokens;
        emitModelCallTrace(this.onModelCall, {
          slot: this.slot,
          ...(gateTask !== undefined ? { gateTask } : {}),
          provider,
          kind,
          model,
          operation: 'chat',
          status: 'ok',
          durationMs,
          stopReason: response.stopReason,
          toolCallCount: response.toolCalls.length,
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
        });
      },
      (error: unknown) => {
        const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
        emitModelCallTrace(this.onModelCall, {
          slot: this.slot,
          ...(gateTask !== undefined ? { gateTask } : {}),
          provider,
          kind,
          model,
          operation: 'chat',
          status: 'error',
          durationMs,
          ...traceLlmErrorFields(error),
        });
      },
    );
    return pending;
  }
}

class DynamicEmbeddingClient implements EmbeddingClient {
  private readonly resolve: () => EmbeddingClient;
  private readonly onModelCall: ((event: LlmCallTraceEvent) => void) | undefined;

  constructor(resolve: () => EmbeddingClient, onModelCall?: (event: LlmCallTraceEvent) => void) {
    this.resolve = resolve;
    this.onModelCall = onModelCall;
  }

  get provider(): string {
    return this.resolve().provider;
  }

  get kind(): LlmProviderKind {
    return this.resolve().kind;
  }

  get model(): string {
    return this.resolve().model;
  }

  embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    const client = this.resolve();
    const provider = client.provider;
    const kind = client.kind;
    const model = client.model;
    const startPerf = performance.now();
    let pending: Promise<EmbeddingResponse>;
    try {
      pending = client.embed(request);
    } catch (error: unknown) {
      const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
      emitModelCallTrace(this.onModelCall, {
        slot: 'embedding',
        provider,
        kind,
        model,
        operation: 'embed',
        status: 'error',
        durationMs,
        ...traceLlmErrorFields(error),
      });
      throw error;
    }
    pending.then(
      (response) => {
        const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
        const dimensions = response.embeddings[0]?.length;
        const inputTokens = response.usage?.inputTokens;
        emitModelCallTrace(this.onModelCall, {
          slot: 'embedding',
          provider,
          kind,
          model,
          operation: 'embed',
          status: 'ok',
          durationMs,
          inputCount: typeof request.input === 'string' ? 1 : request.input.length,
          ...(dimensions !== undefined ? { dimensions } : {}),
          ...(inputTokens !== undefined ? { inputTokens } : {}),
        });
      },
      (error: unknown) => {
        const durationMs = Math.max(0, Math.round(performance.now() - startPerf));
        emitModelCallTrace(this.onModelCall, {
          slot: 'embedding',
          provider,
          kind,
          model,
          operation: 'embed',
          status: 'error',
          durationMs,
          ...traceLlmErrorFields(error),
        });
      },
    );
    return pending;
  }
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function readErrorCode(error: object): string | undefined {
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : undefined;
}

/**
 * Maps a model config refresh failure to a fixed diagnostic category without exposing the raw
 * error, file path, provider API key or YAML content.
 */
export function classifyLlmRefreshError(error: unknown): LlmRefreshErrorCategory {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let sawConfigError = false;
  for (let depth = 0; depth < 16; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      break;
    }
    seen.add(current);
    if (
      current instanceof ConfigValidationError ||
      (current as { readonly name?: unknown }).name === 'ConfigValidationError'
    ) {
      return 'invalid_config';
    }
    if (
      current instanceof ConfigError ||
      (current as { readonly name?: unknown }).name === 'ConfigError' ||
      (current as { readonly name?: unknown }).name === 'YAMLParseError'
    ) {
      sawConfigError = true;
    }
    const code = readErrorCode(current);
    if (code !== undefined) {
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return 'file_not_found';
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return 'permission_denied';
      }
    }
    if (current instanceof Error) {
      const message = current.message;
      if (/\b(?:ENOENT|ENOTDIR)\b/.test(message)) {
        return 'file_not_found';
      }
      if (/\b(?:EACCES|EPERM)\b/.test(message)) {
        return 'permission_denied';
      }
      if (/YAML|配置文件解析失败|配置文件根节点/.test(message)) {
        sawConfigError = true;
      }
    }
    const cause = (current as { readonly cause?: unknown }).cause;
    if (cause === undefined || cause === current) {
      break;
    }
    current = cause;
  }
  return sawConfigError ? 'invalid_config' : 'other';
}

function computeLlmVersion(llm: AppConfig['llm']): string {
  const payload = {
    providers: llm.providers.map((provider) => ({
      name: provider.name,
      kind: provider.kind,
      baseUrl: provider.baseUrl,
      apiKeyDigest: sha256Hex(provider.apiKey ?? ''),
      headers:
        provider.headers !== undefined
          ? Object.keys(provider.headers)
              .sort()
              .map((key) => [key, sha256Hex(provider.headers?.[key] ?? '')])
          : [],
      maxTokensParam: provider.maxTokensParam ?? null,
      instructionRole: provider.instructionRole ?? null,
      protocolMode: provider.protocolMode ?? null,
    })),
    slots: Object.fromEntries(
      LLM_SLOT_NAMES.map((slot) => {
        const slotConfig = llm.slots[slot];
        return [
          slot,
          slotConfig === undefined
            ? null
            : {
                provider: slotConfig.provider,
                model: slotConfig.model,
                contextWindow: slotConfig.contextWindow,
                maxOutputTokens: slotConfig.maxOutputTokens,
                maxTokensParam: slotConfig.maxTokensParam ?? null,
                instructionRole: slotConfig.instructionRole ?? null,
                protocolMode: slotConfig.protocolMode ?? null,
              },
        ];
      }),
    ),
  };
  return `sha256:${sha256Hex(JSON.stringify(payload))}`;
}

function isValidSlotName(value: string): value is LlmSlotName {
  return (LLM_SLOT_NAMES as readonly string[]).includes(value);
}

function isValidModelId(model: string): boolean {
  if (model.length === 0 || model.length > MAX_MODEL_ID_LENGTH || /\s/.test(model)) {
    return false;
  }
  for (let index = 0; index < model.length; index += 1) {
    const code = model.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return true;
}

function isChatSlotName(slot: LlmSlotName): slot is ChatSlotName {
  return slot !== 'embedding';
}

function cloneLlmSlots(slots: LlmSlotsConfig): LlmSlotsConfig {
  return {
    chat: { ...slots.chat },
    vision: { ...slots.vision },
    ...(slots.gate !== undefined ? { gate: { ...slots.gate } } : {}),
    ...(slots.translate !== undefined ? { translate: { ...slots.translate } } : {}),
    ...(slots.memory !== undefined ? { memory: { ...slots.memory } } : {}),
    ...(slots.embedding !== undefined ? { embedding: { ...slots.embedding } } : {}),
  };
}

export class LlmRuntimeState {
  private baseLlmConfig: AppConfig['llm'];
  private effectiveLlmConfig: AppConfig['llm'];
  private readonly overrides: Partial<Record<LlmSlotName, LlmSlotOverride>> = {};
  private readonly initialBaseVersion: string;
  private baseVersion: string;
  private version: string;
  private loadedAt: number;
  private readonly now: () => number;
  private readonly loader: (options: LoadConfigOptions) => LoadedConfigResult;
  private readonly reloadSource: LoadConfigOptions | undefined;
  private readonly watchedFiles: readonly string[];
  private readonly reloadConfigPath: string | null;
  private readonly reloadMode: 'config_path' | 'bot_dir' | 'auto' | 'none';
  private lastFileSignature: string;
  private readonly injected: LlmInjectedClients;
  private readonly reflectionAllowChatFallback: boolean;
  private readonly onSecrets: ((secrets: readonly string[]) => void) | undefined;
  private readonly onChanged: ((change: LlmStateChange) => void) | undefined;
  private readonly onModelCall: ((event: LlmCallTraceEvent) => void) | undefined;
  private readonly onConfigReloaded:
    | ((params: {
        readonly config: AppConfig;
        readonly reason: 'file_reload' | 'force_reload';
      }) => readonly string[] | void)
    | undefined;
  private readonly dynamicChat: DynamicLlmClient;
  private readonly dynamicVision: DynamicLlmClient;
  private readonly dynamicGate: DynamicLlmClient;
  private readonly dynamicMemorySlot: DynamicLlmClient;
  private readonly dynamicTranslateSlot: DynamicLlmClient;
  private reflectionWrapper: DynamicLlmClient | undefined;
  private embeddingWrapper: DynamicEmbeddingClient | undefined;
  private clients: ConcreteClients;
  private statuses: readonly LlmSlotStatus[] = [];
  private slotRuntimes: ReadonlyMap<LlmSlotName, ResolvedSlotRuntime> = new Map();
  private refreshQueue: Promise<unknown> = Promise.resolve();
  private refreshChecks = 0;
  private loadAttempts = 0;

  constructor(options: LlmRuntimeStateOptions) {
    const clock = options.clock;
    this.now = clock !== undefined ? () => clock.now() : () => Date.now();
    this.loader = options.loader ?? ((options) => loadConfig(options));
    this.reloadSource = options.reloadSource;
    this.injected = options.injected ?? {};
    this.reflectionAllowChatFallback = options.reflectionAllowChatFallback === true;
    this.onSecrets = options.onSecrets;
    this.onChanged = options.onChanged;
    this.onModelCall = options.onModelCall;
    this.onConfigReloaded = options.onConfigReloaded;
    this.baseLlmConfig = {
      providers: [...options.initialLlmConfig.providers],
      slots: cloneLlmSlots(options.initialLlmConfig.slots),
    };
    this.effectiveLlmConfig = {
      providers: this.baseLlmConfig.providers,
      slots: cloneLlmSlots(this.baseLlmConfig.slots),
    };
    this.initialBaseVersion = computeLlmVersion(this.baseLlmConfig);
    this.baseVersion = this.initialBaseVersion;
    this.version = computeLlmVersion(this.effectiveLlmConfig);
    this.loadedAt = this.now();

    const { watchedFiles, reloadConfigPath, reloadMode } = resolveWatchedFiles(
      options.reloadSource,
    );
    this.watchedFiles = watchedFiles;
    this.reloadConfigPath = reloadConfigPath;
    this.reloadMode = reloadMode;
    this.lastFileSignature = this.computeFileSignature();

    this.dynamicChat = new DynamicLlmClient(() => this.clients.chat, 'chat', this.onModelCall);
    this.dynamicVision = new DynamicLlmClient(
      () => this.clients.vision,
      'vision',
      this.onModelCall,
    );
    this.dynamicGate = new DynamicLlmClient(() => this.clients.gate, 'gate', this.onModelCall);
    this.dynamicMemorySlot = new DynamicLlmClient(
      () => this.clients.memorySlot,
      'memory',
      this.onModelCall,
    );
    this.dynamicTranslateSlot = new DynamicLlmClient(
      () => this.clients.translateSlot,
      'translate',
      this.onModelCall,
    );
    this.clients = {
      chat: this.dynamicChat,
      vision: this.dynamicVision,
      gate: this.dynamicGate,
      memorySlot: this.dynamicMemorySlot,
      translateSlot: this.dynamicTranslateSlot,
      embedding: undefined,
      reflection: undefined,
    };
    this.rebuild();
  }

  get chatClient(): LlmClient {
    return this.dynamicChat;
  }

  get visionClient(): LlmClient {
    return this.dynamicVision;
  }

  get gateClient(): LlmClient {
    return this.dynamicGate;
  }

  get memoryServiceClient(): LlmClient {
    return this.dynamicMemorySlot;
  }

  get translateClient(): LlmClient {
    return this.dynamicTranslateSlot;
  }

  get reflectionClient(): LlmClient | undefined {
    const current = this.clients.reflection;
    if (current === undefined) {
      return undefined;
    }
    if (this.reflectionWrapper === undefined) {
      let lastResolved: LlmClient = current;
      this.reflectionWrapper = new DynamicLlmClient(
        () => {
          const next = this.clients.reflection;
          if (next !== undefined) {
            lastResolved = next;
          }
          return lastResolved;
        },
        'reflection',
        this.onModelCall,
      );
    }
    return this.reflectionWrapper;
  }

  getEmbeddingClient(): EmbeddingClient | undefined {
    const current = this.clients.embedding;
    if (current === undefined) {
      return undefined;
    }
    if (this.embeddingWrapper === undefined) {
      let lastResolved: EmbeddingClient = current;
      this.embeddingWrapper = new DynamicEmbeddingClient(() => {
        const next = this.clients.embedding;
        if (next !== undefined) {
          lastResolved = next;
        }
        return lastResolved;
      }, this.onModelCall);
    }
    return this.embeddingWrapper;
  }

  get currentVersion(): string {
    return this.version;
  }

  get currentLoadedAt(): number {
    return this.loadedAt;
  }

  hasReloadSource(): boolean {
    return this.reloadMode !== 'none';
  }

  getReloadDiagnostics(): LlmReloadDiagnostics {
    return { refreshChecks: this.refreshChecks, loadAttempts: this.loadAttempts };
  }

  private get baseChanged(): boolean {
    return this.baseVersion !== this.initialBaseVersion;
  }

  private computeEffectiveLlmConfig(): AppConfig['llm'] {
    const base = this.baseLlmConfig;
    const chatBase = base.slots.chat;
    const buildSlot = (slot: LlmSlotName): LlmSlotConfig | undefined => {
      const override = this.overrides[slot];
      const baseSlot = base.slots[slot];
      if (override === undefined) {
        return baseSlot;
      }
      if (baseSlot !== undefined) {
        return { ...baseSlot, provider: override.provider, model: override.model };
      }
      return {
        provider: override.provider,
        model: override.model,
        contextWindow: chatBase.contextWindow,
        maxOutputTokens: chatBase.maxOutputTokens,
      };
    };
    const chatSlot = buildSlot('chat') ?? base.slots.chat;
    const visionSlot = buildSlot('vision') ?? base.slots.vision;
    const gateSlot = buildSlot('gate');
    const translateSlot = buildSlot('translate');
    const memorySlot = buildSlot('memory');
    const embeddingSlot = buildSlot('embedding');
    const slots: LlmSlotsConfig = {
      chat: chatSlot,
      vision: visionSlot,
      ...(gateSlot !== undefined ? { gate: gateSlot } : {}),
      ...(translateSlot !== undefined ? { translate: translateSlot } : {}),
      ...(memorySlot !== undefined ? { memory: memorySlot } : {}),
      ...(embeddingSlot !== undefined ? { embedding: embeddingSlot } : {}),
    };
    return { providers: base.providers, slots };
  }

  private buildConcreteClient(
    slot: LlmSlotName,
    effective: AppConfig['llm'],
  ): LlmClient | undefined {
    try {
      if (slot === 'embedding') {
        return undefined;
      }
      return createLlmClientForSlot({ llm: effective }, slot);
    } catch {
      return undefined;
    }
  }

  private buildEmbeddingClient(effective: AppConfig['llm']): EmbeddingClient | undefined {
    try {
      return createEmbeddingClientForSlot({ llm: effective }, EMBEDDING_CLIENT_OPTIONS);
    } catch {
      return undefined;
    }
  }

  private rebuild(): void {
    const effective = this.computeEffectiveLlmConfig();
    this.effectiveLlmConfig = effective;
    this.version = computeLlmVersion(effective);
    const baseChanged = this.baseChanged;
    const visionEffective = effective.slots.vision;

    const resolveChatLike = (
      slot: 'chat' | 'vision' | 'gate',
      slotConfig: LlmSlotConfig | undefined,
      injectedSpecific: LlmClient | undefined,
    ): LlmClient => {
      if (this.overrides[slot] !== undefined && slotConfig !== undefined) {
        const built = this.buildConcreteClient(slot, effective);
        if (built !== undefined) {
          return built;
        }
      }
      if (!baseChanged) {
        if (slot === 'chat' && this.injected.llmClient !== undefined) {
          return this.injected.llmClient;
        }
        if (slot === 'vision') {
          if (injectedSpecific !== undefined) {
            return injectedSpecific;
          }
          if (this.injected.llmClient !== undefined) {
            return this.injected.llmClient;
          }
        }
        if (slot === 'gate') {
          if (injectedSpecific !== undefined) {
            return injectedSpecific;
          }
          if (this.injected.llmClient !== undefined) {
            return this.injected.llmClient;
          }
        }
      }
      if (slotConfig !== undefined) {
        const built = this.buildConcreteClient(slot, effective);
        if (built !== undefined) {
          return built;
        }
      }
      return this.buildConcreteClient('chat', effective) as LlmClient;
    };

    const chatClient =
      this.overrides.chat !== undefined
        ? this.buildConcreteClient('chat', effective)
        : !baseChanged && this.injected.llmClient !== undefined
          ? this.injected.llmClient
          : this.buildConcreteClient('chat', effective);
    const resolvedChatClient = chatClient ?? createLlmClientForSlot({ llm: effective }, 'chat');
    const visionClient = resolveChatLike('vision', visionEffective, this.injected.visionLlmClient);
    const gateSlotConfig = effective.slots.gate;
    let gateClient: LlmClient;
    if (this.overrides.gate !== undefined && gateSlotConfig !== undefined) {
      gateClient = this.buildConcreteClient('gate', effective) ?? resolvedChatClient;
    } else if (!baseChanged && (this.injected.gateLlmClient ?? this.injected.llmClient)) {
      gateClient = (this.injected.gateLlmClient ?? this.injected.llmClient) as LlmClient;
    } else if (gateSlotConfig !== undefined) {
      gateClient = this.buildConcreteClient('gate', effective) ?? resolvedChatClient;
    } else {
      gateClient = resolvedChatClient;
    }

    const memorySlotConfig = effective.slots.memory;
    let memorySlotClient: LlmClient;
    if (memorySlotConfig !== undefined) {
      memorySlotClient = this.buildConcreteClient('memory', effective) ?? resolvedChatClient;
    } else {
      memorySlotClient = resolvedChatClient;
    }

    const translateSlotConfig = effective.slots.translate;
    let translateSlotClient: LlmClient;
    if (translateSlotConfig !== undefined) {
      translateSlotClient = this.buildConcreteClient('translate', effective) ?? resolvedChatClient;
    } else {
      translateSlotClient = resolvedChatClient;
    }

    const embeddingSlotConfig = effective.slots.embedding;
    let embeddingClient: EmbeddingClient | undefined;
    if (this.overrides.embedding !== undefined && embeddingSlotConfig !== undefined) {
      embeddingClient = this.buildEmbeddingClient(effective);
    } else if (!baseChanged && this.injected.embeddingClient !== undefined) {
      embeddingClient = this.injected.embeddingClient;
    } else if (embeddingSlotConfig !== undefined) {
      embeddingClient = this.buildEmbeddingClient(effective);
    }

    let reflectionClient: LlmClient | undefined;
    if (this.overrides.memory !== undefined && memorySlotConfig !== undefined) {
      reflectionClient = memorySlotClient;
    } else if (!baseChanged && this.injected.reflectionLlmClient !== undefined) {
      reflectionClient = this.injected.reflectionLlmClient;
    } else if (memorySlotConfig !== undefined) {
      if (!baseChanged && this.injected.llmClient !== undefined) {
        reflectionClient = this.injected.llmClient;
      } else {
        reflectionClient = this.buildConcreteClient('memory', effective) ?? resolvedChatClient;
      }
    } else if (this.reflectionAllowChatFallback) {
      reflectionClient = resolvedChatClient;
    } else {
      reflectionClient = undefined;
    }

    this.clients = {
      chat: resolvedChatClient,
      vision: visionClient,
      gate: gateClient,
      memorySlot: memorySlotClient,
      translateSlot: translateSlotClient,
      embedding: embeddingClient,
      reflection: reflectionClient,
    };
    this.computeStatuses(effective);
  }

  private computeStatuses(effective: AppConfig['llm']): void {
    const providerMap = new Map(effective.providers.map((provider) => [provider.name, provider]));
    const chatStatus = this.resolveStatusForSlot('chat', effective, providerMap);
    const runtimes = new Map<LlmSlotName, ResolvedSlotRuntime>();
    const statuses: LlmSlotStatus[] = [];

    for (const slot of LLM_SLOT_NAMES) {
      if (slot === 'chat') {
        statuses.push(chatStatus.status);
        runtimes.set(slot, chatStatus);
        continue;
      }
      const slotConfig = effective.slots[slot];
      if (slotConfig === undefined) {
        if (slot === 'embedding') {
          const fallbackRuntime = chatStatus;
          const status: LlmSlotStatus = {
            slot,
            source: 'unconfigured',
            overridden: false,
          };
          statuses.push(status);
          runtimes.set(slot, {
            status,
            protocolMode: DEFAULT_LLM_PROTOCOL_MODE,
            contextWindow: fallbackRuntime.contextWindow,
            maxOutputTokens: fallbackRuntime.maxOutputTokens,
          });
        } else {
          const status: LlmSlotStatus = {
            slot,
            source: 'fallback_chat',
            overridden: false,
            ...(chatStatus.status.provider !== undefined
              ? { provider: chatStatus.status.provider }
              : {}),
            ...(chatStatus.status.kind !== undefined ? { kind: chatStatus.status.kind } : {}),
            ...(chatStatus.status.model !== undefined ? { model: chatStatus.status.model } : {}),
            ...(chatStatus.status.protocolMode !== undefined
              ? { protocolMode: chatStatus.status.protocolMode }
              : {}),
            contextWindow: chatStatus.contextWindow,
            maxOutputTokens: chatStatus.maxOutputTokens,
          };
          statuses.push(status);
          runtimes.set(slot, {
            status,
            protocolMode: chatStatus.protocolMode,
            contextWindow: chatStatus.contextWindow,
            maxOutputTokens: chatStatus.maxOutputTokens,
          });
        }
        continue;
      }
      const resolved = this.resolveStatusForSlot(slot, effective, providerMap);
      if (slot === 'embedding' && resolved.status.kind !== 'openai') {
        const unconfigured: LlmSlotStatus = {
          slot,
          source: 'unconfigured',
          overridden: false,
        };
        statuses.push(unconfigured);
        runtimes.set(slot, {
          status: unconfigured,
          protocolMode: DEFAULT_LLM_PROTOCOL_MODE,
          contextWindow: chatStatus.contextWindow,
          maxOutputTokens: chatStatus.maxOutputTokens,
        });
        continue;
      }
      statuses.push(resolved.status);
      runtimes.set(slot, resolved);
    }
    this.statuses = statuses;
    this.slotRuntimes = runtimes;
  }

  private resolveStatusForSlot(
    slot: LlmSlotName,
    effective: AppConfig['llm'],
    providerMap: ReadonlyMap<string, LlmProviderConfig>,
  ): ResolvedSlotRuntime {
    const slotConfig = effective.slots[slot];
    if (slotConfig === undefined) {
      const status: LlmSlotStatus = { slot, source: 'unconfigured', overridden: false };
      return {
        status,
        protocolMode: DEFAULT_LLM_PROTOCOL_MODE,
        contextWindow: effective.slots.chat.contextWindow,
        maxOutputTokens: effective.slots.chat.maxOutputTokens,
      };
    }
    const provider = providerMap.get(slotConfig.provider);
    const protocolMode = isChatSlotName(slot)
      ? resolveSlotProtocolModeSafe(effective, slot)
      : DEFAULT_LLM_PROTOCOL_MODE;
    const overridden = this.overrides[slot] !== undefined;
    const status: LlmSlotStatus = {
      slot,
      source: overridden ? 'override' : 'config',
      overridden,
      provider: slotConfig.provider,
      ...(provider !== undefined ? { kind: provider.kind } : {}),
      model: slotConfig.model,
      protocolMode,
      contextWindow: slotConfig.contextWindow,
      maxOutputTokens: slotConfig.maxOutputTokens,
    };
    return {
      status,
      protocolMode,
      contextWindow: slotConfig.contextWindow,
      maxOutputTokens: slotConfig.maxOutputTokens,
    };
  }

  getStatusSummary(): LlmStatusSummary {
    return {
      version: this.version,
      loadedAt: this.loadedAt,
      slots: this.statuses.map((status) => ({ ...status })),
    };
  }

  formatCompactSlots(): string {
    return formatLlmSlotsBrief(this.getStatusSummary());
  }

  getChatRuntimeConfig(): LlmChatRuntimeConfig {
    const runtime = this.slotRuntimes.get('chat');
    if (runtime === undefined) {
      return {
        protocolMode: DEFAULT_LLM_PROTOCOL_MODE,
        contextWindow: this.effectiveLlmConfig.slots.chat.contextWindow,
        maxOutputTokens: this.effectiveLlmConfig.slots.chat.maxOutputTokens,
      };
    }
    return {
      protocolMode: runtime.protocolMode,
      contextWindow: runtime.contextWindow,
      maxOutputTokens: runtime.maxOutputTokens,
    };
  }

  getJudgeRuntimeConfig(): LlmJudgeRuntimeConfig {
    const runtime = this.slotRuntimes.get('gate') ?? this.slotRuntimes.get('chat');
    if (runtime === undefined) {
      return {
        contextWindow: this.effectiveLlmConfig.slots.chat.contextWindow,
        maxOutputTokens: this.effectiveLlmConfig.slots.chat.maxOutputTokens,
      };
    }
    return { contextWindow: runtime.contextWindow, maxOutputTokens: runtime.maxOutputTokens };
  }

  getSlotMaxOutputTokens(slot: LlmSlotName): number {
    const runtime = this.slotRuntimes.get(slot) ?? this.slotRuntimes.get('chat');
    return runtime?.maxOutputTokens ?? this.effectiveLlmConfig.slots.chat.maxOutputTokens;
  }

  getSlotDefaultContextWindow(slot: LlmSlotName): number {
    const runtime = this.slotRuntimes.get(slot) ?? this.slotRuntimes.get('chat');
    return runtime?.contextWindow ?? this.effectiveLlmConfig.slots.chat.contextWindow;
  }

  private overrideSlots(): LlmSlotName[] {
    return LLM_SLOT_NAMES.filter((slot) => this.overrides[slot] !== undefined);
  }

  private pruneConflictingOverrides(nextBase: AppConfig['llm']): LlmSlotName[] {
    const dropped: LlmSlotName[] = [];
    for (const slot of LLM_SLOT_NAMES) {
      const override = this.overrides[slot];
      if (override === undefined) {
        continue;
      }
      const provider = nextBase.providers.find((item) => item.name === override.provider);
      let valid = provider !== undefined && isValidModelId(override.model);
      if (valid && provider !== undefined) {
        if (provider.kind === 'systemone' && slot !== 'gate') {
          valid = false;
        }
        if (slot === 'embedding' && provider.kind !== 'openai') {
          valid = false;
        }
      }
      if (!valid) {
        delete this.overrides[slot];
        dropped.push(slot);
      }
    }
    return dropped;
  }

  setSlotOverride(slot: LlmSlotName, target: string): LlmModelOverrideResult {
    if (!isValidSlotName(slot)) {
      return { ok: false, reason: 'unknown_slot', message: '不支持的模型槽位' };
    }
    const trimmed = target.trim();
    if (trimmed.length === 0) {
      return { ok: false, reason: 'invalid_target', message: '目标模型不能为空' };
    }

    const providers = this.baseLlmConfig.providers;
    let providerName: string | undefined;
    let model = trimmed;
    const slashIndex = trimmed.indexOf('/');
    if (slashIndex >= 0) {
      const providerCandidate = trimmed.slice(0, slashIndex).trim();
      const modelRest = trimmed.slice(slashIndex + 1).trim();
      if (
        providerCandidate.length > 0 &&
        modelRest.length > 0 &&
        providers.some((provider) => provider.name === providerCandidate)
      ) {
        providerName = providerCandidate;
        model = modelRest;
      }
    }
    if (providerName === undefined) {
      const currentOverride = this.overrides[slot];
      const slotConfig =
        currentOverride !== undefined
          ? { provider: currentOverride.provider }
          : this.baseLlmConfig.slots[slot];
      providerName = slotConfig?.provider ?? this.effectiveLlmConfig.slots.chat.provider;
    }
    if (!isValidModelId(model)) {
      return {
        ok: false,
        reason: 'invalid_model',
        message: '模型 ID 不合法（不能为空、含空白或控制字符，且长度不超过 128）',
      };
    }
    const provider = providers.find((item) => item.name === providerName);
    if (provider === undefined) {
      return { ok: false, reason: 'unknown_provider', message: '提供方不存在' };
    }
    if (provider.kind === 'systemone' && slot !== 'gate') {
      return {
        ok: false,
        reason: 'systemone_not_allowed',
        message: '提供方类型 systemone 仅支持 gate 槽位',
      };
    }
    if (slot === 'embedding' && provider.kind !== 'openai') {
      return {
        ok: false,
        reason: 'embedding_requires_openai',
        message: 'embedding 槽位仅支持 OpenAI 兼容提供方',
      };
    }

    const previousOverride = this.overrides[slot];
    this.overrides[slot] = { provider: provider.name, model };
    try {
      const candidateEffective = this.computeEffectiveLlmConfig();
      if (slot === 'embedding') {
        if (this.buildEmbeddingClient(candidateEffective) === undefined) {
          throw new Error('embedding client unavailable');
        }
      } else if (this.buildConcreteClient(slot, candidateEffective) === undefined) {
        throw new Error('client unavailable');
      }
      this.rebuild();
    } catch {
      if (previousOverride === undefined) {
        delete this.overrides[slot];
      } else {
        this.overrides[slot] = previousOverride;
      }
      return { ok: false, reason: 'client_build_failed', message: '无法创建槽位模型客户端' };
    }
    this.loadedAt = this.now();
    this.onChanged?.({ reason: 'override_set', slots: [slot], version: this.version });
    return { ok: true, slot, provider: provider.name, model, overridden: true };
  }

  resetSlotOverride(slot?: LlmSlotName): LlmSlotOverrideResetResult {
    const cleared: LlmSlotName[] = [];
    if (slot !== undefined) {
      if (isValidSlotName(slot) && this.overrides[slot] !== undefined) {
        delete this.overrides[slot];
        cleared.push(slot);
      }
    } else {
      for (const name of LLM_SLOT_NAMES) {
        if (this.overrides[name] !== undefined) {
          delete this.overrides[name];
          cleared.push(name);
        }
      }
    }
    if (cleared.length === 0) {
      return { cleared: [], changed: false };
    }
    this.rebuild();
    this.loadedAt = this.now();
    this.onChanged?.({ reason: 'override_reset', slots: cleared, version: this.version });
    return { cleared, changed: true };
  }

  refreshIfChanged(): Promise<LlmRefreshResult> {
    const task = this.refreshQueue.then(() => this.performRefreshIfChanged());
    this.refreshQueue = task.catch(() => undefined);
    return task;
  }

  forceRefresh(): Promise<LlmRefreshResult> {
    const task = this.refreshQueue.then(() => this.performForceRefresh());
    this.refreshQueue = task.catch(() => undefined);
    return task;
  }

  private performRefreshIfChanged(): LlmRefreshResult {
    this.refreshChecks += 1;
    if (!this.hasReloadSource()) {
      return this.noSourceResult();
    }
    const signature = this.computeFileSignature();
    if (signature === this.lastFileSignature) {
      return this.unchangedResult(false);
    }
    this.lastFileSignature = signature;
    return this.performReload('file_reload');
  }

  private performForceRefresh(): LlmRefreshResult {
    if (!this.hasReloadSource()) {
      return this.noSourceResult();
    }
    this.lastFileSignature = this.computeFileSignature();
    return this.performReload('force_reload');
  }

  private performReload(reason: 'file_reload' | 'force_reload'): LlmRefreshResult {
    this.loadAttempts += 1;
    const previousVersion = this.version;
    const beforeLoadedAt = this.loadedAt;
    const retainedBefore = this.overrideSlots();
    if (this.reloadSource === undefined) {
      return this.noSourceResult();
    }
    const missingFile = this.precheckFilesExist();
    if (missingFile) {
      return {
        sourceAvailable: true,
        changed: false,
        previousVersion,
        version: previousVersion,
        loadedAt: beforeLoadedAt,
        retainedOverrides: retainedBefore,
        droppedOverrides: [],
        errorCategory: 'file_not_found',
      };
    }
    try {
      const loaded = this.loader(this.reloadSource);
      let reloadedSections: readonly string[] | undefined;
      try {
        const sections = this.onConfigReloaded?.({ config: loaded.config, reason });
        if (sections !== undefined && sections.length > 0) {
          reloadedSections = [...sections];
        }
      } catch {
        void 0;
      }
      const nextBase: AppConfig['llm'] = {
        providers: [...loaded.config.llm.providers],
        slots: cloneLlmSlots(loaded.config.llm.slots),
      };
      const droppedOverrides = this.pruneConflictingOverrides(nextBase);
      this.baseLlmConfig = nextBase;
      this.baseVersion = computeLlmVersion(nextBase);
      const beforeVersion = this.version;
      this.rebuild();
      const changed = this.version !== beforeVersion || droppedOverrides.length > 0;
      if (changed) {
        this.loadedAt = this.now();
      }
      const secrets = nextBase.providers.flatMap((provider) =>
        collectProviderSecrets(provider.apiKey, provider.headers),
      );
      this.onSecrets?.(secrets);
      if (changed) {
        const changedSlots = new Set<LlmSlotName>(droppedOverrides);
        for (const slot of LLM_SLOT_NAMES) {
          if (this.overrides[slot] !== undefined) {
            changedSlots.add(slot);
          }
        }
        this.onChanged?.({
          reason,
          slots: [...changedSlots],
          version: this.version,
        });
      }
      return {
        sourceAvailable: true,
        changed,
        previousVersion,
        version: this.version,
        loadedAt: this.loadedAt,
        retainedOverrides: this.overrideSlots(),
        droppedOverrides,
        ...(reloadedSections !== undefined ? { reloadedSections } : {}),
      };
    } catch (error: unknown) {
      return {
        sourceAvailable: true,
        changed: false,
        previousVersion,
        version: this.version,
        loadedAt: beforeLoadedAt,
        retainedOverrides: retainedBefore,
        droppedOverrides: [],
        errorCategory: classifyLlmRefreshError(error),
      };
    }
  }

  private noSourceResult(): LlmRefreshResult {
    return {
      sourceAvailable: false,
      changed: false,
      previousVersion: this.version,
      version: this.version,
      loadedAt: this.loadedAt,
      retainedOverrides: this.overrideSlots(),
      droppedOverrides: [],
    };
  }

  private unchangedResult(sourceAvailable: boolean): LlmRefreshResult {
    return {
      sourceAvailable,
      changed: false,
      previousVersion: this.version,
      version: this.version,
      loadedAt: this.loadedAt,
      retainedOverrides: this.overrideSlots(),
      droppedOverrides: [],
    };
  }

  private precheckFilesExist(): boolean {
    if (this.reloadMode === 'none') {
      return false;
    }
    if (this.reloadConfigPath !== null) {
      return !existsSync(this.reloadConfigPath);
    }
    return !this.watchedFiles.some((file) => existsSync(file));
  }

  private computeFileSignature(): string {
    if (this.watchedFiles.length === 0) {
      return '';
    }
    return this.watchedFiles
      .map((file) => {
        try {
          const stats = statSync(file);
          return `${file}|ok|${stats.mtimeMs}|${stats.size}`;
        } catch (error: unknown) {
          const code =
            typeof error === 'object' && error !== null && 'code' in error
              ? String((error as { code?: unknown }).code)
              : 'unknown';
          return `${file}|missing|${code}`;
        }
      })
      .join(';');
  }
}

export function formatLlmSlotsBrief(summary: LlmStatusSummary): string {
  return summary.slots
    .map((slot) => {
      if (slot.source === 'fallback_chat') {
        return `${slot.slot}=复用chat${slot.overridden ? '[覆盖]' : ''}`;
      }
      if (
        slot.source === 'unconfigured' ||
        slot.provider === undefined ||
        slot.model === undefined
      ) {
        return `${slot.slot}=未配置`;
      }
      const kind = slot.kind ?? 'unknown';
      const protocolNote =
        slot.slot === 'chat' && slot.protocolMode !== undefined ? `,${slot.protocolMode}` : '';
      return `${slot.slot}=${slot.provider}/${slot.model}(${kind}${protocolNote})${slot.overridden ? '[覆盖]' : ''}`;
    })
    .join(' | ');
}

function resolveSlotProtocolModeSafe(
  effective: AppConfig['llm'],
  slot: ChatSlotName,
): LlmProtocolMode {
  const slotConfig = effective.slots[slot];
  if (slotConfig?.protocolMode !== undefined) {
    return slotConfig.protocolMode;
  }
  const provider =
    slotConfig !== undefined
      ? effective.providers.find((item) => item.name === slotConfig.provider)
      : undefined;
  return provider?.protocolMode ?? DEFAULT_LLM_PROTOCOL_MODE;
}

function resolveWatchedFiles(reloadSource: LoadConfigOptions | undefined): {
  readonly watchedFiles: readonly string[];
  readonly reloadConfigPath: string | null;
  readonly reloadMode: 'config_path' | 'bot_dir' | 'auto' | 'none';
} {
  if (reloadSource === undefined) {
    return { watchedFiles: [], reloadConfigPath: null, reloadMode: 'none' };
  }
  const cwd = reloadSource.cwd ?? process.cwd();
  if (reloadSource.botDir !== undefined) {
    const botDir = path.resolve(cwd, reloadSource.botDir);
    return {
      watchedFiles: [path.join(botDir, 'config.local.yaml'), path.join(botDir, 'config.yaml')],
      reloadConfigPath: null,
      reloadMode: 'bot_dir',
    };
  }
  if (reloadSource.configPath !== undefined) {
    const configPath = path.resolve(cwd, reloadSource.configPath);
    return { watchedFiles: [configPath], reloadConfigPath: configPath, reloadMode: 'config_path' };
  }
  return {
    watchedFiles: [path.resolve(cwd, 'config.local.yaml'), path.resolve(cwd, 'config.yaml')],
    reloadConfigPath: null,
    reloadMode: 'auto',
  };
}
