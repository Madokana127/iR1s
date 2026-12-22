import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEMORY_CONFIG,
  DEFAULT_POST_RESPONSE_INTENT_RETENTION,
  RawAppConfigSchema,
} from '../src/config/schema.js';
import {
  APP_NAME,
  APP_SLUG,
  ConfigError,
  ConfigValidationError,
  createAppConfigWithDefaults,
  DEFAULT_ADMIN_CONFIG,
  DEFAULT_BEHAVIOR_CONFIG,
  DEFAULT_BUDGET_CONFIG,
  DEFAULT_CONVERSATION_CONTINUATION,
  DEFAULT_DYNAMIC_TIMING,
  DEFAULT_HUMANIZE_CONFIG,
  DEFAULT_LLM_CONTEXT_WINDOW,
  DEFAULT_LLM_MAX_OUTPUT_TOKENS,
  DEFAULT_MEDIA_CONFIG,
  DEFAULT_QQBOT_CONFIG,
  DEFAULT_SEMANTIC_JUDGMENT,
  DEFAULT_SEND_CONFIG,
  ENV_PREFIX,
  REDACTED_VALUE,
  envVarName,
  extractHeaderSecretTokens,
  loadConfig,
  redactConfig,
  redactHeaders,
  redactOpenIdsInText,
  redactUserIdForLog,
  resolveDefaultDataDir,
  scrubSecrets,
} from '../src/config/index.js';
import {
  LlmError,
  SystemOneDecisionClient,
  createLlmClientForSlot,
  type ChatSlotName,
} from '../src/llm/index.js';

function createTempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(path.join(os.tmpdir(), `${APP_SLUG}-config-`));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

describe('resolveDefaultDataDir', () => {
  it('resolves Windows default data directory from %APPDATA% or fallback without mutating globals', () => {
    expect(
      resolveDefaultDataDir({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
        homeDir: 'C:\\Users\\Alice',
      }),
    ).toBe(`C:\\Users\\Alice\\AppData\\Roaming\\${APP_SLUG}`);

    expect(
      resolveDefaultDataDir({
        platform: 'win32',
        env: {},
        homeDir: 'C:\\Users\\Bob',
      }),
    ).toBe(`C:\\Users\\Bob\\AppData\\Roaming\\${APP_SLUG}`);

    // Drive-relative Windows APPDATA (e.g. C:relative) must be ignored per Windows path rules
    expect(
      resolveDefaultDataDir({
        platform: 'win32',
        env: { APPDATA: 'C:relative' },
        homeDir: 'C:\\Users\\user',
      }),
    ).toBe(`C:\\Users\\user\\AppData\\Roaming\\${APP_SLUG}`);
  });

  it('resolves macOS default data directory under ~/Library/Application Support', () => {
    expect(
      resolveDefaultDataDir({
        platform: 'darwin',
        env: {},
        homeDir: '/Users/alice',
      }),
    ).toBe(`/Users/alice/Library/Application Support/${APP_SLUG}`);
  });

  it('resolves Linux default data directory via XDG_DATA_HOME or ~/.local/share', () => {
    expect(
      resolveDefaultDataDir({
        platform: 'linux',
        env: { XDG_DATA_HOME: '/var/lib/xdg-data' },
        homeDir: '/home/alice',
      }),
    ).toBe(`/var/lib/xdg-data/${APP_SLUG}`);

    expect(
      resolveDefaultDataDir({
        platform: 'linux',
        env: {},
        homeDir: '/home/alice',
      }),
    ).toBe(`/home/alice/.local/share/${APP_SLUG}`);

    // Relative XDG_DATA_HOME must be ignored per XDG Base Directory spec
    expect(
      resolveDefaultDataDir({
        platform: 'linux',
        env: { XDG_DATA_HOME: 'relative' },
        homeDir: '/home/user',
      }),
    ).toBe(`/home/user/.local/share/${APP_SLUG}`);
  });
});

describe('loadConfig layering, defaults, and example config', () => {
  it('applies built-in defaults -> config file -> env overrides in strict precedence order', () => {
    const temp = createTempDir();

    try {
      const yamlPath = path.join(temp.dir, 'config.yaml');
      const localYamlPath = path.join(temp.dir, 'config.local.yaml');

      writeFileSync(
        yamlPath,
        `
llm:
  providers:
    - name: primary
      kind: openai
      baseUrl: https://api.example.com/v1/
      apiKey: file-secret-key
  slots:
    chat:
      provider: primary
      model: model-a
    vision:
      provider: primary
      model: model-v
`,
        'utf8',
      );

      // Auto-discovery picks config.local.yaml over config.yaml when both exist
      writeFileSync(
        localYamlPath,
        `
llm:
  providers:
    - name: primary
      kind: openai
      baseUrl: https://local.example.com/v1
      apiKeyEnv: TEST_PRIMARY_KEY
      apiKey: inline-fallback-key
  slots:
    chat:
      provider: primary
      model: local-chat
    vision:
      provider: primary
      model: local-vision
logging:
  level: warn
`,
        'utf8',
      );

      // 1) Defaults + local config file (without env overrides)
      const fromFile = loadConfig({
        cwd: temp.dir,
        env: {},
        platform: 'linux',
        homeDir: '/home/tester',
      });

      expect(fromFile.configPath).toBe(localYamlPath);
      expect(fromFile.configSource).toBe('auto');
      expect(fromFile.config.store.dataDir).toBe(`/home/tester/.local/share/${APP_SLUG}`);
      expect(fromFile.config.groups.allowlist).toEqual([]);
      expect(fromFile.config.logging).toEqual({
        level: 'warn',
        format: 'pretty',
        timestamp: 'time',
      });
      expect(fromFile.config.persona).toEqual({ file: null });
      expect(fromFile.config.llm.providers[0]).toMatchObject({
        name: 'primary',
        baseUrl: 'https://local.example.com/v1',
        apiKey: 'inline-fallback-key',
        apiKeySource: 'config',
      });

      // 2) Environment overrides file values and apiKeyEnv overrides inline apiKey
      const fromEnv = loadConfig({
        cwd: temp.dir,
        platform: 'linux',
        homeDir: '/home/tester',
        env: {
          TEST_PRIMARY_KEY: 'env-resolved-key-9999',
          [envVarName('DATA_DIR')]: '~/custom-data',
          [envVarName('LOG_LEVEL')]: 'debug',
          [envVarName('LOG_FORMAT')]: 'json',
          [envVarName('GROUPS_ALLOWLIST')]: '10001, 10002 , ',
          [envVarName('PERSONA_FILE')]: './custom-persona.md',
          [envVarName('LLM_CHAT_MODEL')]: 'env-chat-model',
          [envVarName('LLM_PROVIDER_PRIMARY_BASE_URL')]: 'https://override.example.com/v1/',
        },
      });

      expect(fromEnv.config.store.dataDir).toBe('/home/tester/custom-data');
      expect(fromEnv.config.logging).toEqual({
        level: 'debug',
        format: 'json',
        timestamp: 'time',
      });
      expect(fromEnv.config.groups.allowlist).toEqual(['10001', '10002']);
      expect(fromEnv.config.persona).toEqual({
        file: path.resolve(temp.dir, 'custom-persona.md'),
      });

      // Empty IR1S_PERSONA_FILE resets persona.file back to null (built-in default)
      const clearedPersona = loadConfig({
        configPath: localYamlPath,
        cwd: temp.dir,
        env: {
          TEST_PRIMARY_KEY: 'env-resolved-key-9999',
          [envVarName('PERSONA_FILE')]: '  ',
        },
      });
      expect(clearedPersona.config.persona).toEqual({ file: null });
      expect(fromEnv.config.llm.slots.chat.model).toBe('env-chat-model');
      expect(fromEnv.config.llm.providers[0]).toMatchObject({
        baseUrl: 'https://override.example.com/v1',
        apiKey: 'env-resolved-key-9999',
        apiKeySource: 'env',
      });

      // 3) <ENV_PREFIX>CONFIG selects config path and <ENV_PREFIX>LLM_PROVIDER_*_API_KEY overrides key
      const fromEnvConfigPath = loadConfig({
        cwd: temp.dir,
        env: {
          [envVarName('CONFIG')]: yamlPath,
          [envVarName('LLM_PROVIDER_PRIMARY_API_KEY')]: 'env-direct-provider-key-5555',
        },
      });
      expect(fromEnvConfigPath.configPath).toBe(yamlPath);
      expect(fromEnvConfigPath.configSource).toBe('env');
      expect(fromEnvConfigPath.config.llm.providers[0]).toMatchObject({
        apiKey: 'env-direct-provider-key-5555',
        apiKeySource: 'env',
      });

      // 4) Blank/whitespace dedicated API key override must not clobber valid fallback keys
      const blankOverride = loadConfig({
        configPath: localYamlPath,
        cwd: temp.dir,
        env: {
          [envVarName('LLM_PROVIDER_PRIMARY_API_KEY')]: '   ',
          TEST_PRIMARY_KEY: 'env-fallback-key-777',
        },
      });
      expect(blankOverride.config.llm.providers[0]).toMatchObject({
        apiKey: 'env-fallback-key-777',
        apiKeySource: 'env',
      });
    } finally {
      temp.cleanup();
    }
  });

  it('loads and validates config.example.yaml with env-provided keys', () => {
    const result = loadConfig({
      configPath: path.resolve('config.example.yaml'),
      env: {
        OPENAI_API_KEY: 'example-openai-secret',
        ANTHROPIC_API_KEY: 'example-anthropic-secret',
      },
      platform: 'linux',
      homeDir: '/home/example',
    });

    expect(result.config.llm.providers).toHaveLength(2);
    expect(result.config.llm.slots.chat.provider).toBe('main-openai');
    expect(result.config.store.dataDir).toBe(`/home/example/.local/share/${APP_SLUG}`);
    expect(result.config.behavior).toEqual(DEFAULT_BEHAVIOR_CONFIG);
    expect(result.config.budget).toEqual(DEFAULT_BUDGET_CONFIG);
    expect(result.config.qqbot.proactivePerGroupDaily).toBeNull();
    expect(result.config.media).toEqual(DEFAULT_MEDIA_CONFIG);
    expect(result.config.media.allowedHosts).not.toContain('*.myqcloud.com');
    expect(ENV_PREFIX).toBe('IR1S_');
    expect(ENV_PREFIX).toBe(`${APP_SLUG.toUpperCase()}_`);
    expect(Buffer.from(APP_NAME, 'utf8').toString('hex')).toBe('69523173');
    expect(Buffer.from(APP_SLUG, 'utf8').toString('hex')).toBe('69723173');
    expect(Buffer.from(ENV_PREFIX, 'utf8').toString('hex')).toBe('495231535f');
  });

  it('validates the optional search section (defaults, bounds, mutual exclusion, minimal config)', () => {
    const baseConfig = {
      llm: {
        providers: [
          {
            name: 'p',
            kind: 'openai' as const,
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-test',
          },
        ],
        slots: {
          chat: { provider: 'p', model: 'm' },
          vision: { provider: 'p', model: 'm' },
        },
      },
    };

    // Omitted section => disabled, minimal config still valid.
    const withoutSearch = RawAppConfigSchema.safeParse(baseConfig);
    expect(withoutSearch.success).toBe(true);
    if (withoutSearch.success) {
      expect(withoutSearch.data.search).toBeUndefined();
    }

    // Defaults for dailyMaxCalls / maxResults.
    const withDefaults = RawAppConfigSchema.safeParse({
      ...baseConfig,
      search: { provider: 'tavily', secretEnv: 'TAVILY_API_KEY' },
    });
    expect(withDefaults.success).toBe(true);
    if (withDefaults.success) {
      expect(withDefaults.data.search).toEqual({
        provider: 'tavily',
        secretEnv: 'TAVILY_API_KEY',
        dailyMaxCalls: 50,
        maxResults: 5,
      });
    }

    const withFileSecret = RawAppConfigSchema.safeParse({
      ...baseConfig,
      search: { provider: 'deepseek', secretFile: './secrets/search.key', model: 'deepseek-chat' },
    });
    expect(withFileSecret.success).toBe(true);

    // No secret source is accepted at config load: the runtime degrades by skipping web-search.
    const providerOnly = RawAppConfigSchema.safeParse({
      ...baseConfig,
      search: { provider: 'tavily' },
    });
    expect(providerOnly.success).toBe(true);
    if (providerOnly.success) {
      expect(providerOnly.data.search).toEqual({
        provider: 'tavily',
        dailyMaxCalls: 50,
        maxResults: 5,
      });
    }

    const invalidCases: readonly Record<string, unknown>[] = [
      { provider: 'tavily', secretEnv: 'A_KEY', secretFile: './k' }, // 互斥
      { provider: 'bing', secretEnv: 'A_KEY' }, // 未知服务商
      { provider: 'tavily', secretEnv: 'A_KEY', dailyMaxCalls: 0 },
      { provider: 'tavily', secretEnv: 'A_KEY', dailyMaxCalls: 1_001 },
      { provider: 'tavily', secretEnv: 'A_KEY', maxResults: 0 },
      { provider: 'tavily', secretEnv: 'A_KEY', maxResults: 6 },
      { provider: 'tavily', secretEnv: 'not a name' },
      { provider: 'tavily', secretEnv: 'A_KEY', unexpected: true },
    ];
    for (const search of invalidCases) {
      const parsed = RawAppConfigSchema.safeParse({ ...baseConfig, search });
      expect(parsed.success, JSON.stringify(search)).toBe(false);
    }

    // YAML-level: an invalid search section is reported through loadConfig.
    const temp = createTempDir();
    try {
      const yamlPath = path.join(temp.dir, 'search.yaml');
      writeFileSync(
        yamlPath,
        `
llm:
  providers:
    - name: p
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-test
  slots:
    chat: { provider: p, model: m }
    vision: { provider: p, model: m }
search:
  provider: tavily
  secretEnv: TAVILY_KEY
  secretFile: ./also.key
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' })).toThrowError(
        /search\.secretEnv and search\.secretFile are mutually exclusive/,
      );

      writeFileSync(
        yamlPath,
        `
llm:
  providers:
    - name: p
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-test
  slots:
    chat: { provider: p, model: m }
    vision: { provider: p, model: m }
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' })).not.toThrow();
    } finally {
      temp.cleanup();
    }
  });

  it('keeps search and translate from real YAML and resolves secretFile like qqbot', () => {
    const temp = createTempDir();
    const header = `
llm:
  providers:
    - name: p
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKeyEnv: PRIMARY_KEY
      apiKey: inline-key
  slots:
    chat: { provider: p, model: m }
    vision: { provider: p, model: m }
    translate: { provider: p, model: translate-model }
`;
    const write = (body: string): string => {
      const file = path.join(temp.dir, 'bot.yaml');
      writeFileSync(file, `${header}${body}`, 'utf8');
      return file;
    };

    try {
      // (a) every search field survives the real loader
      const fullSearch = write(`
search:
  provider: tavily
  secretEnv: TAVILY_KEY
  dailyMaxCalls: 7
  maxResults: 3
  model: deepseek-chat
`);
      const full = loadConfig({
        configPath: fullSearch,
        env: { PRIMARY_KEY: 'sk-primary-env' },
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(full.config.search).toEqual({
        provider: 'tavily',
        secretEnv: 'TAVILY_KEY',
        dailyMaxCalls: 7,
        maxResults: 3,
        model: 'deepseek-chat',
      });

      // Defaults are filled when the section omits them
      const defaulted = loadConfig({
        configPath: write(`
search:
  provider: deepseek
  secretFile: ./secrets/search.key
`),
        env: { PRIMARY_KEY: 'sk-primary-env' },
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(defaulted.config.search).toEqual({
        provider: 'deepseek',
        secretFile: path.join(temp.dir, 'secrets', 'search.key'),
        dailyMaxCalls: 50,
        maxResults: 5,
      });

      // (b) ~ expansion for search.secretFile
      const homeFile = loadConfig({
        configPath: write(`
search:
  provider: tavily
  secretFile: ~/secret/search.key
`),
        env: { PRIMARY_KEY: 'sk-primary-env' },
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(homeFile.config.search?.secretFile).toBe('/home/tester/secret/search.key');

      // Absolute paths stay untouched
      const absoluteFile = loadConfig({
        configPath: write(`
search:
  provider: tavily
  secretFile: /var/lib/ir1s/search.key
`),
        env: { PRIMARY_KEY: 'sk-primary-env' },
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(absoluteFile.config.search?.secretFile).toBe('/var/lib/ir1s/search.key');

      // (c) translate slot keeps its provider/model and resolves the provider key like other slots
      expect(full.config.llm.slots.translate).toEqual({
        provider: 'p',
        model: 'translate-model',
        contextWindow: DEFAULT_LLM_CONTEXT_WINDOW,
        maxOutputTokens: DEFAULT_LLM_MAX_OUTPUT_TOKENS,
      });
      expect(full.config.llm.providers[0]?.apiKey).toBe('sk-primary-env');
      expect(full.config.llm.providers[0]?.apiKeySource).toBe('env');

      // Env overrides still reach the translate slot
      const overridden = loadConfig({
        configPath: fullSearch,
        env: {
          PRIMARY_KEY: 'sk-primary-env',
          [envVarName('LLM_TRANSLATE_MODEL')]: 'env-translate-model',
        },
        platform: 'linux',
        homeDir: '/home/tester',
      });
      expect(overridden.config.llm.slots.translate?.model).toBe('env-translate-model');
    } finally {
      temp.cleanup();
    }
  });

  it('loads a minimal config containing only the llm section and populates all conservative defaults', () => {
    const temp = createTempDir();

    try {
      const minimalFile = path.join(temp.dir, 'minimal.yaml');
      writeFileSync(
        minimalFile,
        `
llm:
  providers:
    - name: only-provider
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-minimal-secret-1234
  slots:
    chat:
      provider: only-provider
      model: chat-model
    vision:
      provider: only-provider
      model: vision-model
`,
        'utf8',
      );

      const loaded = loadConfig({
        configPath: minimalFile,
        env: {},
        platform: 'linux',
        homeDir: '/home/minimal',
      });

      expect(loaded.config.store.dataDir).toBe(`/home/minimal/.local/share/${APP_SLUG}`);
      expect(loaded.config.groups.allowlist).toEqual([]);
      expect(loaded.config.logging).toEqual({
        level: 'info',
        format: 'pretty',
        timestamp: 'time',
      });
      expect(loaded.config.persona).toEqual({ file: null });
      expect(loaded.config.behavior).toEqual(DEFAULT_BEHAVIOR_CONFIG);
      expect(loaded.config.behavior.allowReplyToBots).toBe(true);
      expect(loaded.config.behavior.botReplyMaxPerMinute).toBeNull();
      expect(loaded.config.behavior.botReplyMaxPerHour).toBeNull();
      expect(loaded.config.behavior.botReplyGlobalMaxPerMinute).toBeNull();
      expect(loaded.config.behavior.botReplyGlobalMaxPerHour).toBeNull();
      expect(loaded.config.behavior.speakerReplyLoopBreaker.enabled).toBe(false);
      expect(loaded.config.behavior.mentionQuota).toEqual({
        windowMs: 60_000,
        perUser: 60,
        perGroup: 1800,
        global: 24_000,
      });
      expect(
        (loaded.config.behavior as unknown as Record<string, unknown>)['botMentionQuota'],
      ).toEqual({
        windowMs: 60_000,
        perUser: 30,
        perGroup: 900,
        global: 12_000,
      });
      expect((loaded.config.send as unknown as Record<string, unknown>)['dailyMaxMessages']).toBe(
        4096,
      );
      expect(loaded.config.budget).toEqual(DEFAULT_BUDGET_CONFIG);
      expect(loaded.config.budget.dailyTokens).toBe(5_000_000);
      expect(loaded.config.budget.perGroupDailyTokens).toBeNull();
      expect(loaded.config.qqbot.proactivePerGroupDaily).toBeNull();
      expect(loaded.config.send).toEqual(DEFAULT_SEND_CONFIG);
      expect(loaded.config.humanize).toEqual(DEFAULT_HUMANIZE_CONFIG);
      expect(loaded.config.admin).toEqual(DEFAULT_ADMIN_CONFIG);
      expect(loaded.config.media).toEqual(DEFAULT_MEDIA_CONFIG);
      expect(loaded.config.llm.slots.chat.contextWindow).toBe(DEFAULT_LLM_CONTEXT_WINDOW);
      expect(loaded.config.llm.slots.chat.maxOutputTokens).toBe(DEFAULT_LLM_MAX_OUTPUT_TOKENS);
      expect(loaded.config.llm.slots.vision.contextWindow).toBe(DEFAULT_LLM_CONTEXT_WINDOW);
      expect(loaded.config.llm.slots.vision.maxOutputTokens).toBe(DEFAULT_LLM_MAX_OUTPUT_TOKENS);

      // Mutating loaded arrays must not leak into defaults or subsequent loads
      loaded.config.behavior.aliases.push('mutated');
      loaded.config.media.allowedHosts.push('mutated.nt.qq.com.cn');
      const reloaded = loadConfig({
        configPath: minimalFile,
        env: {},
        platform: 'linux',
        homeDir: '/home/minimal',
      });
      expect(reloaded.config.behavior.aliases).toEqual([]);
      expect(reloaded.config.media.allowedHosts).toEqual(DEFAULT_MEDIA_CONFIG.allowedHosts);
    } finally {
      temp.cleanup();
    }
  });

  it('supports behavior/budget overrides and validates gate constraints', () => {
    const temp = createTempDir();

    try {
      const validFile = path.join(temp.dir, 'behavior.yaml');
      writeFileSync(
        validFile,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-behavior-secret-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
behavior:
  activity: quiet
  aliases: ["${APP_NAME}"]
  mentionDebounceMs: 1200
`,
        'utf8',
      );

      const overridden = loadConfig({
        configPath: validFile,
        env: {
          [envVarName('BEHAVIOR_ACTIVITY')]: 'lively',
        },
      });
      expect(overridden.config.behavior.activity).toBe('lively');
      expect(overridden.config.behavior.aliases).toEqual([APP_NAME]);
      expect(overridden.config.behavior.mentionDebounceMs).toBe(1200);

      // mentionDebounceMs > 2000 must fail validation
      const badMentionDebounce = path.join(temp.dir, 'bad-mention.yaml');
      writeFileSync(
        badMentionDebounce,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
behavior:
  mentionDebounceMs: 2500
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: badMentionDebounce, env: {} })).toThrowError(
        ConfigValidationError,
      );

      // maxCoalesceMs < debounceMs must fail validation
      const badCoalesce = path.join(temp.dir, 'bad-coalesce.yaml');
      writeFileSync(
        badCoalesce,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-coalesce-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
behavior:
  tiers:
    normal:
      debounceMs: 5000
      maxCoalesceMs: 3000
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: badCoalesce, env: {} })).toThrowError(
        ConfigValidationError,
      );

      // Budget and LLM slot window overrides + validation (maxOutputTokens < contextWindow)
      const budgetOverride = loadConfig({
        configPath: validFile,
        env: {
          [envVarName('BUDGET_DAILY_TOKENS')]: '250000',
          [envVarName('BUDGET_PER_GROUP_DAILY_TOKENS')]: '50000',
          [envVarName('BUDGET_RESERVED_FOR_MENTIONS_RATIO')]: '0.3',
          [envVarName('BUDGET_DEGRADE_ACTION')]: 'fixed_reply',
          [envVarName('LLM_CHAT_CONTEXT_WINDOW')]: '32768',
          [envVarName('LLM_CHAT_MAX_OUTPUT_TOKENS')]: '2048',
        },
      });
      expect(budgetOverride.config.budget.dailyTokens).toBe(250_000);
      expect(budgetOverride.config.budget.perGroupDailyTokens).toBe(50_000);
      expect(budgetOverride.config.budget.reservedForMentionsRatio).toBe(0.3);
      expect(budgetOverride.config.budget.degradeAction).toBe('fixed_reply');
      expect(budgetOverride.config.llm.slots.chat.contextWindow).toBe(32_768);
      expect(budgetOverride.config.llm.slots.chat.maxOutputTokens).toBe(2048);

      const invalidSlotWindow = path.join(temp.dir, 'bad-slot-window.yaml');
      writeFileSync(
        invalidSlotWindow,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-slot-1234
  slots:
    chat:
      provider: main
      model: m1
      contextWindow: 4096
      maxOutputTokens: 4096
    vision:
      provider: main
      model: m1
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: invalidSlotWindow, env: {} })).toThrowError(
        ConfigValidationError,
      );

      // Send config env overrides and safeModeAccountPerMinute validation
      const sendOverride = loadConfig({
        configPath: validFile,
        env: {
          [envVarName('SEND_ACCOUNT_PER_MINUTE')]: '8',
          [envVarName('SEND_GROUP_PER_MINUTE')]: '2',
          [envVarName('SEND_DAILY_MAX_MESSAGES')]: '2048',
          [envVarName('SEND_SAFE_MODE')]: 'true',
          [envVarName('SEND_PAUSE_ON_RATE_LIMIT_MS')]: '45000',
        },
      });
      expect(sendOverride.config.send).toEqual({
        accountPerMinute: 8,
        groupPerMinute: 2,
        dailyMaxMessages: 2048,
        safeMode: true,
        pauseOnRateLimitMs: 45_000,
        ackTimeoutMs: DEFAULT_SEND_CONFIG.ackTimeoutMs,
      });

      const invalidSafeModeCap = path.join(temp.dir, 'bad-safe-send.yaml');
      writeFileSync(
        invalidSafeModeCap,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-send-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
send:
  accountPerMinute: 6
  safeMode: true
  safeModeAccountPerMinute: 10
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: invalidSafeModeCap, env: {} })).toThrowError(
        ConfigValidationError,
      );

      // b41.28 schema bounds: timer > 2147483647, insufficient slot input budget (512-511),
      // huge contextWindow, and fixedReplyCooldownMs < 1000 must all be rejected
      const invalidBounds = path.join(temp.dir, 'invalid-bounds.yaml');
      writeFileSync(
        invalidBounds,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-bounds-1234
  slots:
    chat:
      provider: main
      model: m1
      contextWindow: 512
      maxOutputTokens: 511
    vision:
      provider: main
      model: m1
      contextWindow: ${Number.MAX_SAFE_INTEGER}
      maxOutputTokens: 1024
behavior:
  tiers:
    normal:
      debounceMs: 2147483648
      maxCoalesceMs: 2147483648
budget:
  fixedReplyCooldownMs: 0
`,
        'utf8',
      );
      let boundsErr: unknown;
      try {
        loadConfig({ configPath: invalidBounds, env: {} });
      } catch (err: unknown) {
        boundsErr = err;
      }
      expect(boundsErr).toBeInstanceOf(ConfigValidationError);
      const boundPaths = (boundsErr as ConfigValidationError).issues.map((i) => i.path);
      expect(boundPaths).toContain('llm.slots.chat.contextWindow');
      expect(boundPaths).toContain('llm.slots.vision.contextWindow');
      expect(boundPaths).toContain('behavior.tiers.normal.debounceMs');
      expect(boundPaths).toContain('budget.fixedReplyCooldownMs');

      // Negative fixedReplyCooldownMs and contextWindow-maxOutputTokens < 512 (e.g. 1024 / 600) also fail
      const insufficientSlotInput = path.join(temp.dir, 'insufficient-input.yaml');
      writeFileSync(
        insufficientSlotInput,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-slot-input-1234
  slots:
    chat:
      provider: main
      model: m1
      contextWindow: 1024
      maxOutputTokens: 600
    vision:
      provider: main
      model: m1
budget:
  fixedReplyCooldownMs: -100
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: insufficientSlotInput, env: {} })).toThrowError(
        ConfigValidationError,
      );
    } finally {
      temp.cleanup();
    }
  });

  it('b41.106.3: defaults behavior.dynamicTiming to disabled with bounded settings and validates overrides', () => {
    expect(DEFAULT_BEHAVIOR_CONFIG.dynamicTiming).toEqual(DEFAULT_DYNAMIC_TIMING);
    expect(DEFAULT_BEHAVIOR_CONFIG.dynamicTiming).toEqual({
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
    });

    const minimal = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'only',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-minimal-b41-106-3-1234',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
    });
    expect(minimal.behavior.dynamicTiming).toEqual(DEFAULT_DYNAMIC_TIMING);

    const temp = createTempDir();
    try {
      const yamlPath = path.join(temp.dir, 'config-dynamic-timing.yaml');
      writeFileSync(
        yamlPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-yaml-timing-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          'behavior:',
          '  dynamicTiming:',
          '    enabled: true',
          '    directMentionWaitMs: 300',
          '    followUpWaitMs: 900',
          '    fragmentWaitMs: 1800',
          '    questionWaitMs: 3200',
          '    ambientWaitMs: 5000',
          '    semanticWaitMs: 1500',
          '    maxTopicCoalesceMs: 6000',
          '    maxSemanticWaitsPerTopic: 1',
          '    preSendReevalEnabled: true',
          '    preSendUseSemanticJudge: false',
          '    observedTopicCooldownMs: 15000',
          '    maxTrackedTopicsPerGroup: 16',
          '    maxTrackedGroups: 100',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' });
      expect(loaded.config.behavior.dynamicTiming).toEqual({
        enabled: true,
        directMentionWaitMs: 300,
        followUpWaitMs: 900,
        fragmentWaitMs: 1_800,
        questionWaitMs: 3_200,
        ambientWaitMs: 5_000,
        semanticWaitMs: 1_500,
        maxTopicCoalesceMs: 6_000,
        maxSemanticWaitsPerTopic: 1,
        preSendReevalEnabled: true,
        preSendUseSemanticJudge: false,
        observedTopicCooldownMs: 15_000,
        maxTrackedTopicsPerGroup: 16,
        maxTrackedGroups: 100,
      });

      for (const badLine of [
        '    directMentionWaitMs: 2500',
        '    followUpWaitMs: -1',
        '    semanticWaitMs: 0',
        '    maxTopicCoalesceMs: 0',
        '    maxSemanticWaitsPerTopic: 99',
        '    unknownField: true',
      ]) {
        const invalidPath = path.join(temp.dir, 'config-timing-invalid.yaml');
        writeFileSync(
          invalidPath,
          [
            'llm:',
            '  providers:',
            '    - name: main',
            '      kind: openai',
            '      baseUrl: https://api.example.com/v1',
            '      apiKey: sk-yaml-timing-1234',
            '  slots:',
            '    chat: { provider: main, model: m1 }',
            '    vision: { provider: main, model: m2 }',
            'behavior:',
            '  dynamicTiming:',
            badLine,
          ].join('\n'),
          'utf8',
        );
        expect(() => loadConfig({ configPath: invalidPath, env: {}, platform: 'linux' })).toThrow(
          ConfigValidationError,
        );
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe('config validation errors and secret redaction', () => {
  it('reports exact field paths for validation failures', () => {
    const temp = createTempDir();

    try {
      const badUrlFile = path.join(temp.dir, 'bad-url.yaml');
      writeFileSync(
        badUrlFile,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: not-a-url
      apiKey: sk-secret-should-not-leak-001
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: missing-provider
      model: m2
`,
        'utf8',
      );

      let caught: unknown;
      try {
        loadConfig({ configPath: badUrlFile, env: {} });
      } catch (err: unknown) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(ConfigValidationError);
      const err = caught as ConfigValidationError;
      const paths = err.issues.map((issue) => issue.path);
      expect(paths).toContain('llm.providers.0.baseUrl');
      expect(paths).toContain('llm.slots.vision.provider');
      expect(err.message).toContain('llm.providers.0.baseUrl');
      expect(err.message).toContain('llm.slots.vision.provider');

      // Secret must never appear in error message, issues, or util.inspect output
      expect(err.message).not.toContain('sk-secret-should-not-leak-001');
      expect(JSON.stringify(err.issues)).not.toContain('sk-secret-should-not-leak-001');
      expect(inspect(err)).not.toContain('sk-secret-should-not-leak-001');

      // Missing env var referenced by apiKeyEnv
      const missingEnvFile = path.join(temp.dir, 'missing-env.yaml');
      writeFileSync(
        missingEnvFile,
        `
llm:
  providers:
    - name: main
      kind: anthropic
      baseUrl: https://api.example.com
      apiKeyEnv: UNSET_KEY_VAR
  slots:
    chat:
      provider: main
      model: claude
    vision:
      provider: main
      model: claude
`,
        'utf8',
      );

      expect(() => loadConfig({ configPath: missingEnvFile, env: {} })).toThrowError(
        'llm.providers.0.apiKeyEnv',
      );

      // Unknown root section (e.g. adapter config) is rejected
      const extraSectionFile = path.join(temp.dir, 'extra-section.yaml');
      writeFileSync(
        extraSectionFile,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: valid-secret-key
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
adapters:
  onebot: {}
`,
        'utf8',
      );

      expect(() => loadConfig({ configPath: extraSectionFile, env: {} })).toThrowError(
        ConfigValidationError,
      );

      // Normalized provider name collision (edge-us vs edge_us -> EDGE_US) must be rejected
      const collisionFile = path.join(temp.dir, 'collision.yaml');
      writeFileSync(
        collisionFile,
        `
llm:
  providers:
    - name: edge-us
      kind: openai
      baseUrl: https://one.example.com/v1
      apiKey: file-one
    - name: edge_us
      kind: openai
      baseUrl: https://two.example.com/v1
      apiKey: file-two
  slots:
    chat:
      provider: edge-us
      model: m1
    vision:
      provider: edge-us
      model: m1
`,
        'utf8',
      );

      let collisionErr: unknown;
      try {
        loadConfig({ configPath: collisionFile, env: {} });
      } catch (err: unknown) {
        collisionErr = err;
      }
      expect(collisionErr).toBeInstanceOf(ConfigValidationError);
      expect((collisionErr as ConfigValidationError).issues[0]?.path).toBe('llm.providers.1.name');
    } finally {
      temp.cleanup();
    }
  });

  it('never leaks secrets on malformed YAML, JSON.stringify, object spread, inspect, or redactConfig', () => {
    const temp = createTempDir();

    try {
      const brokenYaml = path.join(temp.dir, 'broken.yaml');
      writeFileSync(
        brokenYaml,
        `
llm:
  providers:
    - apiKey: "fake-malformed-key
`,
        'utf8',
      );

      let yamlErr: unknown;
      try {
        loadConfig({ configPath: brokenYaml, env: {} });
      } catch (err: unknown) {
        yamlErr = err;
      }

      expect(yamlErr).toBeInstanceOf(ConfigError);
      expect((yamlErr as Error).message).not.toContain('fake-malformed-key');

      const validFile = path.join(temp.dir, 'valid.yaml');
      writeFileSync(
        validFile,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKeyEnv: SECRET_TEST_KEY
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
`,
        'utf8',
      );

      const loaded = loadConfig({
        configPath: validFile,
        env: { SECRET_TEST_KEY: 'sk-live-secret-token-4242' },
      });

      expect(inspect(loaded.config, { depth: null })).not.toContain('sk-live-secret-token-4242');
      expect(inspect(loaded.config, { depth: null })).toContain(REDACTED_VALUE);
      expect(inspect(loaded.config.llm.providers[0])).not.toContain('sk-live-secret-token-4242');
      expect(inspect(loaded.config.llm.providers[0])).toContain(REDACTED_VALUE);
      expect(JSON.stringify(loaded.config)).not.toContain('sk-live-secret-token-4242');
      expect(inspect({ ...loaded.config.llm.providers[0] })).not.toContain(
        'sk-live-secret-token-4242',
      );
      expect(JSON.stringify({ ...loaded.config.llm.providers[0] })).not.toContain(
        'sk-live-secret-token-4242',
      );

      const redacted = redactConfig(loaded.config);
      expect(JSON.stringify(redacted)).not.toContain('sk-live-secret-token-4242');
      expect(redacted.llm.providers[0]?.apiKey).toBe(REDACTED_VALUE);

      const withHeadersFile = path.join(temp.dir, 'with-headers.yaml');
      writeFileSync(
        withHeadersFile,
        `
llm:
  providers:
    - name: gw
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-gw-key-0001
      headers:
        X-Custom-Source: qq-bot
        X-Gateway-Token: secret-gateway-token-999
  slots:
    chat:
      provider: gw
      model: m1
    vision:
      provider: gw
      model: m1
`,
        'utf8',
      );
      const withHeaders = loadConfig({ configPath: withHeadersFile, env: {} });
      expect(withHeaders.config.llm.providers[0]?.headers).toEqual({
        'X-Custom-Source': 'qq-bot',
        'X-Gateway-Token': 'secret-gateway-token-999',
      });
      expect(inspect(withHeaders.config.llm.providers[0])).not.toContain(
        'secret-gateway-token-999',
      );
      expect(JSON.stringify(withHeaders.config)).not.toContain('secret-gateway-token-999');
      expect(inspect({ ...withHeaders.config.llm.providers[0] })).not.toContain(
        'secret-gateway-token-999',
      );
      expect(redactConfig(withHeaders.config).llm.providers[0]?.headers).toEqual({
        'X-Custom-Source': 'qq-bot',
        'X-Gateway-Token': REDACTED_VALUE,
      });

      // Cookie, Set-Cookie, X-Gateway-Auth must be redacted, and Base64/URL-encoded variants scrubbed
      const rawSecret = 'FAKE-KEY-REVIEW-987654321';
      const encodedB64 = Buffer.from(rawSecret, 'utf8').toString('base64');
      const encodedUrl = encodeURIComponent('abc+def/ghi');
      const scrubbed = scrubSecrets(`b64=${encodedB64} url=${encodedUrl} raw=${rawSecret}`, [
        rawSecret,
        'abc+def/ghi',
      ]);
      expect(scrubbed).not.toContain(encodedB64);
      expect(scrubbed).not.toContain(encodedUrl);
      expect(scrubbed).not.toContain(rawSecret);

      // b41.64 item 4: scrubSecrets covers Authorization: QQBot/Basic/Bearer and x-bot-token / token headers
      const scrubbedHeaders = scrubSecrets(
        [
          'Authorization: QQBot qqbot-secret-tok-1',
          'Authorization: Basic dXNlcjpwYXNzLXNlY3JldA==',
          'Authorization: Bearer bearer-secret-tok-2',
          'x-bot-token: xbot-secret-tok-3',
          'X-Gateway-Token: gw-secret-tok-4',
          'token: raw-token-val-5',
          'token=query-token-val-6',
          '{"access_token":"json-access-tok-7","tokens":80}',
          'tokens=80',
        ].join(' | '),
        [],
      );
      expect(scrubbedHeaders).not.toContain('qqbot-secret-tok-1');
      expect(scrubbedHeaders).not.toContain('dXNlcjpwYXNzLXNlY3JldA==');
      expect(scrubbedHeaders).not.toContain('bearer-secret-tok-2');
      expect(scrubbedHeaders).not.toContain('xbot-secret-tok-3');
      expect(scrubbedHeaders).not.toContain('gw-secret-tok-4');
      expect(scrubbedHeaders).not.toContain('raw-token-val-5');
      expect(scrubbedHeaders).not.toContain('query-token-val-6');
      expect(scrubbedHeaders).not.toContain('json-access-tok-7');
      expect(scrubbedHeaders).toContain('tokens=80');
      expect(scrubbedHeaders).toContain('"tokens":80');
      expect(extractHeaderSecretTokens('Authorization', 'QQBot extracted-qqbot-tok')).toContain(
        'extracted-qqbot-tok',
      );

      expect(
        redactHeaders({
          Cookie: 'session=secret-cookie-1',
          'Set-Cookie': 'sid=secret-cookie-2',
          'X-Gateway-Auth': 'gw-secret-3',
          'X-Normal': 'keep-me',
        }),
      ).toEqual({
        Cookie: REDACTED_VALUE,
        'Set-Cookie': REDACTED_VALUE,
        'X-Gateway-Auth': REDACTED_VALUE,
        'X-Normal': 'keep-me',
      });

      // Explicit OpenAI compatibility options on provider and slot + baseUrl query preservation
      const oSeriesFile = path.join(temp.dir, 'o-series.yaml');
      writeFileSync(
        oSeriesFile,
        `
llm:
  providers:
    - name: o-provider
      kind: openai
      baseUrl: https://api.example.com/v1?api-version=2026
      apiKey: sk-o-series-secret-1234
      maxTokensParam: max_completion_tokens
      instructionRole: developer
  slots:
    chat:
      provider: o-provider
      model: o3
      maxTokensParam: max_completion_tokens
      instructionRole: developer
    vision:
      provider: o-provider
      model: gpt-4o
      maxTokensParam: max_tokens
      instructionRole: system
`,
        'utf8',
      );
      const oLoaded = loadConfig({ configPath: oSeriesFile, env: {} });
      expect(oLoaded.config.llm.providers[0]?.baseUrl).toBe(
        'https://api.example.com/v1?api-version=2026',
      );
      expect(oLoaded.config.llm.providers[0]?.maxTokensParam).toBe('max_completion_tokens');
      expect(oLoaded.config.llm.providers[0]?.instructionRole).toBe('developer');
      expect(oLoaded.config.llm.slots.vision.maxTokensParam).toBe('max_tokens');
      expect(oLoaded.config.llm.slots.vision.instructionRole).toBe('system');

      // Explicit protocolMode on provider and slot + env overrides
      const protocolFile = path.join(temp.dir, 'protocol-mode.yaml');
      writeFileSync(
        protocolFile,
        `
llm:
  providers:
    - name: proto-gw
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-proto-1234
      protocolMode: json
  slots:
    chat:
      provider: proto-gw
      model: m1
      protocolMode: tools
    vision:
      provider: proto-gw
      model: m2
behavior:
  maxReplyMessages: 3
  maxReplyChars: 180
  retryJsonFallbackOnParseError: true
  retryProactivePlainText: true
  turnTimeoutMs: 30000
  replanNewMessageThreshold: 2
`,
        'utf8',
      );
      const protoLoaded = loadConfig({ configPath: protocolFile, env: {} });
      expect(protoLoaded.config.llm.providers[0]?.protocolMode).toBe('json');
      expect(protoLoaded.config.llm.slots.chat.protocolMode).toBe('tools');
      expect(protoLoaded.config.llm.slots.vision.protocolMode).toBeUndefined();
      expect(protoLoaded.config.behavior.maxReplyMessages).toBe(3);
      expect(protoLoaded.config.behavior.maxReplyChars).toBe(180);
      expect(protoLoaded.config.behavior.retryJsonFallbackOnParseError).toBe(true);
      expect(protoLoaded.config.behavior.retryProactivePlainText).toBe(true);
      expect(protoLoaded.config.behavior.turnTimeoutMs).toBe(30_000);
      expect(protoLoaded.config.behavior.replanNewMessageThreshold).toBe(2);

      const protoEnvOverride = loadConfig({
        configPath: protocolFile,
        env: {
          [envVarName('LLM_PROVIDER_PROTO_GW_PROTOCOL_MODE')]: 'tools',
          [envVarName('LLM_CHAT_PROTOCOL_MODE')]: 'json',
        },
      });
      expect(protoEnvOverride.config.llm.providers[0]?.protocolMode).toBe('tools');
      expect(protoEnvOverride.config.llm.slots.chat.protocolMode).toBe('json');

      // Humanize validation bounds (firstDelayMaxMs < firstDelayBaseMs, maxSegmentChars < minSegmentChars)
      const invalidHumanize = path.join(temp.dir, 'bad-humanize.yaml');
      writeFileSync(
        invalidHumanize,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-humanize-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
humanize:
  firstDelayBaseMs: 1000
  firstDelayMaxMs: 500
  minSegmentChars: 30
  maxSegmentChars: 10
`,
        'utf8',
      );
      let humanizeErr: unknown;
      try {
        loadConfig({ configPath: invalidHumanize, env: {} });
      } catch (err: unknown) {
        humanizeErr = err;
      }
      expect(humanizeErr).toBeInstanceOf(ConfigValidationError);
      const humanizePaths = (humanizeErr as ConfigValidationError).issues.map((i) => i.path);
      expect(humanizePaths).toContain('humanize.firstDelayMaxMs');
      expect(humanizePaths).toContain('humanize.maxSegmentChars');

      const adminFile = path.join(temp.dir, 'admin.yaml');
      writeFileSync(
        adminFile,
        `
llm:
  providers:
    - name: main
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-admin-1234
  slots:
    chat:
      provider: main
      model: m1
    vision:
      provider: main
      model: m1
admin:
  commandPrefix: "!"
  users:
    - platform: sim
      userId: sim-user-boss
`,
        'utf8',
      );
      const adminLoaded = loadConfig({ configPath: adminFile, env: {} });
      expect(adminLoaded.config.admin).toEqual({
        commandPrefix: '!',
        users: [{ platform: 'sim', userId: 'sim-user-boss' }],
      });

      // Case-insensitive duplicate header keys in config must be rejected
      const dupHeadersFile = path.join(temp.dir, 'dup-headers.yaml');
      writeFileSync(
        dupHeadersFile,
        `
llm:
  providers:
    - name: dup
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-dup-1234
      headers:
        Authorization: Bearer one
        authorization: Bearer two
  slots:
    chat:
      provider: dup
      model: m1
    vision:
      provider: dup
      model: m1
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: dupHeadersFile, env: {} })).toThrowError(
        ConfigValidationError,
      );

      // Verify b41.31 new config options have conservative defaults & strict validation
      const minimalOnlyFile = path.join(temp.dir, 'minimal-b41-31.yaml');
      writeFileSync(
        minimalOnlyFile,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
`,
        'utf8',
      );
      const minimalLoaded = loadConfig({ configPath: minimalOnlyFile, env: {} });
      expect(minimalLoaded.config.send.ackTimeoutMs).toBe(15_000);
      expect(minimalLoaded.config.behavior.stopTimeoutMs).toBe(2_000);
      expect(minimalLoaded.config.behavior.runtimeStopTimeoutMs).toBe(5_000);
      expect(minimalLoaded.config.budget.staleReservationMs).toBe(120_000);
      expect(minimalLoaded.config.behavior.contextInvalidationAction).toBe('replan');
      expect(minimalLoaded.config.behavior.unsendableProbeIntervalMs).toBe(300_000);
      expect(minimalLoaded.config.behavior.persistMaxRetries).toBe(2);
      expect(minimalLoaded.config.behavior.sessionIdleTtlMs).toBe(1_800_000);
      expect(minimalLoaded.config.behavior.maxSessions).toBe(200);
    } finally {
      temp.cleanup();
    }
  });

  it('b41.33 regression (item 8): rejects sim-nick: prefix in admin.users with clear ConfigValidationError', () => {
    const temp = createTempDir();
    try {
      const simNickAdminFile = path.join(temp.dir, 'sim-nick-admin.yaml');
      writeFileSync(
        simNickAdminFile,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
admin:
  users:
    - platform: sim
      userId: sim-nick:admin
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: simNickAdminFile, env: {} })).toThrowError(
        ConfigValidationError,
      );
    } finally {
      temp.cleanup();
    }
  });

  it('b41.51 regression: AdminConfigSchema validates qqbot admin entries as openid-shaped (rejects QQ numbers, nicknames, special chars; accepts member_openid)', () => {
    const temp = createTempDir();
    try {
      const writeCfg = (name: string, userId: string): string => {
        const filePath = path.join(temp.dir, name);
        writeFileSync(
          filePath,
          `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
admin:
  users:
    - platform: qqbot
      userId: ${JSON.stringify(userId)}
`,
          'utf8',
        );
        return filePath;
      };

      // Reject pure-digit QQ number
      expect(() =>
        loadConfig({ configPath: writeCfg('qq-num.yaml', '123456789'), env: {} }),
      ).toThrowError(ConfigValidationError);

      // Reject nickname / non-openid strings
      expect(() =>
        loadConfig({ configPath: writeCfg('qq-nick.yaml', '群主张三'), env: {} }),
      ).toThrowError(ConfigValidationError);
      expect(() =>
        loadConfig({ configPath: writeCfg('qq-mention.yaml', '<@ABCDEF123456>'), env: {} }),
      ).toThrowError(ConfigValidationError);
      expect(() =>
        loadConfig({ configPath: writeCfg('qq-short.yaml', 'admin'), env: {} }),
      ).toThrowError(ConfigValidationError);

      // Accept real 32-char member_openid and test openid
      const validOpenId = '0123456789ABCDEF0123456789ABCDEF';
      const loaded = loadConfig({ configPath: writeCfg('qq-ok.yaml', validOpenId), env: {} });
      expect(loaded.config.admin.users).toEqual([{ platform: 'qqbot', userId: validOpenId }]);
    } finally {
      temp.cleanup();
    }
  });
});

describe('b41.54 / b41.60 / b41.64: redactOpenIdsInText preserves paths, filenames, and technical tokens while always redacting high-confidence openids/msg_ids', () => {
  it.each([
    { label: 'POSIX relative test path', text: 'Error in test/qqbot-e2e.test.ts:123' },
    { label: 'database filename', text: 'SQLITE_BUSY opening data-ir1s.db' },
    {
      label: 'temp directory and db path',
      text: 'DataDirLockError: locked at /tmp/ir1s-AbC1FpDN/data-AbC1FpDN/ir1s.db',
    },
    {
      label: 'Windows backslash path',
      text: 'Failed opening C:\\Users\\dev\\ir1s-AbC1FpDN\\data-ir1s.db',
    },
    { label: 'charset name ISO-8859-1', text: 'encoding ISO-8859-1 unsupported' },
    { label: 'hash utility sha256sum', text: 'verify checksum with sha256sum before extract' },
    { label: 'hyphenated report name', text: 'generated report-2026-final successfully' },
    { label: 'short 8-char hex filename', text: 'load sticker deadbeef.png failed' },
    {
      label: '12-char sha256 hash prefix label',
      text: 'sticker skipped (sha256=2a1262f05da5, reason=file_missing)',
    },
  ])('preserves $label verbatim: $text', ({ text }) => {
    expect(redactOpenIdsInText(text)).toBe(text);
  });

  const SYNTHETIC_HEX_32 = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
  const SYNTHETIC_HEX_16 = '0123456789abcdef';
  const SYNTHETIC_ROBOT_MIXED_TAIL = 'ROBOT1.0_AbCdEfGh1234567890-_xYz.Tail9876';
  const SYNTHETIC_ROBOT_SHORT_LOWER_EXT = 'ROBOT1.0_AbCdEfGh1234567890-_xYz.tail98';

  it.each([
    {
      label: 'shape 1: ROBOT msg_id adjacent to slash in URL path',
      input: `fetch /messages/${SYNTHETIC_ROBOT_MIXED_TAIL} failed`,
      keep: 'fetch /messages/',
      secretId: SYNTHETIC_ROBOT_MIXED_TAIL,
    },
    {
      label: 'shape 2a: 32-char uppercase hex openid in /v1/groups path',
      input: `GET /v1/groups/${SYNTHETIC_HEX_32}/messages`,
      keep: 'GET /v1/groups/',
      secretId: SYNTHETIC_HEX_32,
    },
    {
      label: 'shape 2b: 32-char uppercase hex openid in Windows backslash path',
      input: `C:\\data\\${SYNTHETIC_HEX_32}\\ir1s.db`,
      keep: 'C:\\data\\',
      secretId: SYNTHETIC_HEX_32,
    },
    {
      label: 'shape 2c: 32-char uppercase hex openid in POSIX /var/lib path',
      input: `/var/lib/ir1s/${SYNTHETIC_HEX_32}/db`,
      keep: '/var/lib/ir1s/',
      secretId: SYNTHETIC_HEX_32,
    },
    {
      label: 'shape 3a: 32-char uppercase hex openid with .json extension',
      input: `file ${SYNTHETIC_HEX_32}.json missing`,
      keep: '.json missing',
      secretId: SYNTHETIC_HEX_32,
    },
    {
      label: 'shape 3b: 32-char uppercase hex openid with .log extension inside JSON',
      input: `{"path":"${SYNTHETIC_HEX_32}.log"}`,
      keep: '.log"}',
      secretId: SYNTHETIC_HEX_32,
    },
    {
      label: 'shape 4: ROBOT msg_id whose trailing dot-segment is <=7 lowercase alnum chars',
      input: `send ${SYNTHETIC_ROBOT_SHORT_LOWER_EXT} failed`,
      keep: 'send ',
      secretId: SYNTHETIC_ROBOT_SHORT_LOWER_EXT,
    },
    {
      label: 'shape 4b: ROBOT msg_id with .log suffix or nested slash',
      input: `open /var/log/${SYNTHETIC_ROBOT_SHORT_LOWER_EXT} denied`,
      keep: 'open /var/log/',
      secretId: SYNTHETIC_ROBOT_SHORT_LOWER_EXT,
    },
    {
      label: 'shape 5: 16-char pure hex openid in path and extension',
      input: `GET /v1/users/${SYNTHETIC_HEX_16}/profile and ${SYNTHETIC_HEX_16}.json`,
      keep: 'GET /v1/users/',
      secretId: SYNTHETIC_HEX_16,
    },
    {
      label: 'shape 6: prefixed high-confidence 32-char hex openid in path/extension',
      input: `open /tmp/user_${SYNTHETIC_HEX_32}/state.db and group-${SYNTHETIC_HEX_32}.json`,
      keep: '/state.db',
      secretId: SYNTHETIC_HEX_32,
      redactedId: redactUserIdForLog(`user_${SYNTHETIC_HEX_32}`),
    },
    {
      label: '32-char hex openid alongside file path',
      input: 'lock /tmp/ir1s-AbC1FpDN/data-ir1s.db held for 0123456789ABCDEF0123456789ABCDEF',
      keep: '/tmp/ir1s-AbC1FpDN/data-ir1s.db',
      secretId: '0123456789ABCDEF0123456789ABCDEF',
    },
    {
      label: 'base64url openid alongside filename',
      input: 'load data-ir1s.db failed for user abc-DEF_1234567890abcdef12345',
      keep: 'data-ir1s.db',
      secretId: 'abc-DEF_1234567890abcdef12345',
    },
    {
      label: 'QQ Bot API /v2/groups/<openid>/messages endpoint path',
      input: 'POST /v2/groups/0123456789ABCDEF0123456789ABCDEF/messages HTTP 400',
      keep: '/v2/groups/',
      secretId: '0123456789ABCDEF0123456789ABCDEF',
    },
    {
      label: 'ROBOT1.0 passive msg_id with multi-segment payload',
      input:
        'msg=ROBOT1.0_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789.Base64-Url_Part!Seg2_MoreChars-Here_Tail9876',
      keep: 'msg=',
      secretId:
        'ROBOT1.0_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789.Base64-Url_Part!Seg2_MoreChars-Here_Tail9876',
    },
  ])('always redacts $label without leaking full id', ({ input, keep, secretId, redactedId }) => {
    const out = redactOpenIdsInText(input);
    expect(out).toContain(keep);
    expect(out).not.toContain(secretId);
    expect(out).not.toContain(secretId.slice(0, 5));
    expect(out).not.toContain(secretId.slice(-5));
    expect(out).toContain(redactedId ?? redactUserIdForLog(secretId));
  });
});

describe('b41.61 item 6: admin config rejects knownBotIds overlap', () => {
  it('rejects config when admin.users overlaps behavior.knownBotIds', () => {
    const temp = createTempDir();
    try {
      const overlapFile = path.join(temp.dir, 'admin-bot-overlap.yaml');
      writeFileSync(
        overlapFile,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
behavior:
  knownBotIds:
    - "0123456789ABCDEF0123456789ABCDEF"
admin:
  users:
    - platform: qqbot
      userId: "0123456789ABCDEF0123456789ABCDEF"
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: overlapFile, env: {} })).toThrowError(
        ConfigValidationError,
      );
    } finally {
      temp.cleanup();
    }
  });

  it('b41.65: supports explicit null to keep optional legacy bot caps off and rejects 0', () => {
    const temp = createTempDir();
    try {
      const explicitNullFile = path.join(temp.dir, 'null-bot-caps.yaml');
      writeFileSync(
        explicitNullFile,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
behavior:
  botReplyMaxPerMinute: null
  botReplyMaxPerHour: null
  botReplyGlobalMaxPerMinute: null
  botReplyGlobalMaxPerHour: null
  speakerReplyLoopBreaker:
    enabled: false
send:
  dailyMaxMessages: 65536
`,
        'utf8',
      );
      const loaded = loadConfig({ configPath: explicitNullFile, env: {} });
      expect(loaded.config.behavior.botReplyMaxPerMinute).toBeNull();
      expect(loaded.config.behavior.botReplyMaxPerHour).toBeNull();
      expect(loaded.config.behavior.botReplyGlobalMaxPerMinute).toBeNull();
      expect(loaded.config.behavior.botReplyGlobalMaxPerHour).toBeNull();
      expect(loaded.config.behavior.speakerReplyLoopBreaker.enabled).toBe(false);
      expect((loaded.config.send as unknown as Record<string, unknown>)['dailyMaxMessages']).toBe(
        65536,
      );
    } finally {
      temp.cleanup();
    }
  });

  it.each([
    {
      section: 'behavior',
      pathYaml: 'botReplyMaxPerMinute: 0',
      desc: 'zero botReplyMaxPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyMaxPerMinute: -1',
      desc: 'negative botReplyMaxPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyMaxPerMinute: 1.5',
      desc: 'non-int botReplyMaxPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyMaxPerMinute: .nan',
      desc: 'NaN botReplyMaxPerMinute',
    },
    { section: 'behavior', pathYaml: 'botReplyMaxPerHour: 0', desc: 'zero botReplyMaxPerHour' },
    {
      section: 'behavior',
      pathYaml: 'botReplyMaxPerHour: -2',
      desc: 'negative botReplyMaxPerHour',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyMaxPerHour: 1.5',
      desc: 'non-int botReplyMaxPerHour',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyGlobalMaxPerMinute: 0',
      desc: 'zero botReplyGlobalMaxPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyGlobalMaxPerMinute: -1',
      desc: 'negative botReplyGlobalMaxPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyGlobalMaxPerMinute: .inf',
      desc: 'Inf botReplyGlobalMaxPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyGlobalMaxPerHour: 0',
      desc: 'zero botReplyGlobalMaxPerHour',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyGlobalMaxPerHour: -5',
      desc: 'negative botReplyGlobalMaxPerHour',
    },
    {
      section: 'behavior',
      pathYaml: 'botReplyGlobalMaxPerHour: 2.5',
      desc: 'non-int botReplyGlobalMaxPerHour',
    },
    {
      section: 'behavior',
      pathYaml: 'maxBotMessagesPerMinute: 0',
      desc: 'zero maxBotMessagesPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'maxBotMessagesPerMinute: -3',
      desc: 'negative maxBotMessagesPerMinute',
    },
    {
      section: 'behavior',
      pathYaml: 'speakerReplyLoopBreaker:\n    windowMs: 0',
      desc: 'zero speakerReplyLoopBreaker.windowMs',
    },
    {
      section: 'behavior',
      pathYaml: 'speakerReplyLoopBreaker:\n    maxReplies: 0',
      desc: 'zero speakerReplyLoopBreaker.maxReplies',
    },
    {
      section: 'behavior',
      pathYaml: 'speakerReplyLoopBreaker:\n    maxReplies: -1',
      desc: 'negative speakerReplyLoopBreaker.maxReplies',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    windowMs: 0',
      desc: 'zero mentionQuota.windowMs',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    perUser: 0',
      desc: 'zero mentionQuota.perUser',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    perGroup: 0',
      desc: 'zero mentionQuota.perGroup',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    global: 0',
      desc: 'zero mentionQuota.global',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    windowMs: 60000\n    perUser: 121',
      desc: 'human mentionQuota.perUser > 120/min',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    windowMs: 1000\n    perUser: 3',
      desc: 'human mentionQuota.perUser > 120/min via short windowMs',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    windowMs: 60000\n    perGroup: 3601',
      desc: 'human mentionQuota.perGroup > 3600/min',
    },
    {
      section: 'behavior',
      pathYaml: 'mentionQuota:\n    windowMs: 60000\n    global: 48001',
      desc: 'human mentionQuota.global > 48000/min',
    },
    {
      section: 'behavior',
      pathYaml: 'botMentionQuota:\n    windowMs: 60000\n    perUser: 121',
      desc: 'botMentionQuota.perUser > 120/min',
    },
    {
      section: 'behavior',
      pathYaml: 'botMentionQuota:\n    windowMs: 1000\n    perUser: 3',
      desc: 'botMentionQuota.perUser > 120/min via short windowMs',
    },
    {
      section: 'behavior',
      pathYaml: 'botMentionQuota:\n    windowMs: 60000\n    perGroup: 3601',
      desc: 'botMentionQuota.perGroup > 3600/min',
    },
    {
      section: 'behavior',
      pathYaml: 'botMentionQuota:\n    windowMs: 60000\n    global: 48001',
      desc: 'botMentionQuota.global > 48000/min',
    },
    { section: 'send', pathYaml: 'dailyMaxMessages: 0', desc: 'zero send.dailyMaxMessages' },
    { section: 'send', pathYaml: 'dailyMaxMessages: -1', desc: 'negative send.dailyMaxMessages' },
    { section: 'send', pathYaml: 'dailyMaxMessages: 1.5', desc: 'non-int send.dailyMaxMessages' },
    { section: 'send', pathYaml: 'dailyMaxMessages: .inf', desc: 'Inf send.dailyMaxMessages' },
    { section: 'send', pathYaml: 'dailyMaxMessages: 65537', desc: 'send.dailyMaxMessages > 65536' },
    {
      section: 'behavior',
      pathYaml: 'retryProactivePlainText: "yes"',
      desc: 'non-boolean behavior.retryProactivePlainText',
    },
  ])('b41.65 addendum: rejects $desc with Chinese validation error', ({ section, pathYaml }) => {
    const temp = createTempDir();
    try {
      const badFile = path.join(temp.dir, 'bad-rate-limit.yaml');
      writeFileSync(
        badFile,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
${section}:
  ${pathYaml}
`,
        'utf8',
      );
      let errMsg = '';
      try {
        loadConfig({ configPath: badFile, env: {} });
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg.length).toBeGreaterThan(0);
      expect(errMsg).toMatch(/[\u4e00-\u9fff]/);
    } finally {
      temp.cleanup();
    }
  });

  it('supports media config overrides via YAML & env and rejects unsafe allowedHosts or invalid bounds', () => {
    const temp = createTempDir();
    try {
      const mediaFile = path.join(temp.dir, 'media.yaml');
      writeFileSync(
        mediaFile,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
media:
  enabled: true
  maxFileBytes: 5242880
  downloadTimeoutMs: 8000
  maxConcurrency: 2
  maxQueueSize: 16
  maxTotalBytes: 104857600
  retentionDays: 14
  maxRedirects: 0
  allowedHosts:
    - multimedia.nt.qq.com.cn
    - "*.qpic.cn"
`,
        'utf8',
      );

      const loaded = loadConfig({
        configPath: mediaFile,
        env: {
          [`${ENV_PREFIX}MEDIA_MAX_CONCURRENCY`]: '4',
          [`${ENV_PREFIX}MEDIA_RETENTION_DAYS`]: '30',
        },
      });
      expect(loaded.config.media).toEqual({
        enabled: true,
        maxFileBytes: 5_242_880,
        downloadTimeoutMs: 8_000,
        maxConcurrency: 4,
        maxQueueSize: 16,
        maxTotalBytes: 104_857_600,
        retentionDays: 30,
        maxRedirects: 0,
        allowedHosts: ['multimedia.nt.qq.com.cn', '*.qpic.cn'],
        vision: DEFAULT_MEDIA_CONFIG.vision,
      });

      for (const badMediaYaml of [
        'allowedHosts:\n    - "*"',
        'allowedHosts:\n    - "*.com"',
        'allowedHosts:\n    - "127.0.0.1"',
        'allowedHosts:\n    - "https://multimedia.nt.qq.com.cn"',
        'allowedHosts:\n    - "xn--bad.nt.qq.com.cn"',
        'maxConcurrency: 0',
        'maxQueueSize: 0',
        'retentionDays: 0',
        'maxFileBytes: 100',
        'maxRedirects: -1',
      ]) {
        const badPath = path.join(temp.dir, 'bad-media.yaml');
        writeFileSync(
          badPath,
          `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
media:
  ${badMediaYaml}
`,
          'utf8',
        );
        expect(() => loadConfig({ configPath: badPath, env: {} })).toThrow(ConfigValidationError);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('b41.72: enforces global-only default daily limits and rejects zero for optional per-group limits', () => {
    const temp = createTempDir();
    try {
      expect(DEFAULT_BUDGET_CONFIG.dailyTokens).toBe(5_000_000);
      expect(DEFAULT_BUDGET_CONFIG.perGroupDailyTokens).toBeNull();
      expect(DEFAULT_QQBOT_CONFIG.proactivePerGroupDaily).toBeNull();

      const explicitPath = path.join(temp.dir, 'explicit-limits.yaml');
      writeFileSync(
        explicitPath,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
budget:
  perGroupDailyTokens: 250000
qqbot:
  proactivePerGroupDaily: 300
`,
        'utf8',
      );
      const explicitLoaded = loadConfig({ configPath: explicitPath, env: {} });
      expect(explicitLoaded.config.budget.dailyTokens).toBe(5_000_000);
      expect(explicitLoaded.config.budget.perGroupDailyTokens).toBe(250_000);
      expect(explicitLoaded.config.qqbot.proactivePerGroupDaily).toBe(300);

      // Env 'null' resets optional per-group limits back to unlimited (null)
      const clearedByEnv = loadConfig({
        configPath: explicitPath,
        env: {
          [envVarName('BUDGET_PER_GROUP_DAILY_TOKENS')]: 'null',
          [envVarName('QQBOT_PROACTIVE_PER_GROUP_DAILY')]: 'null',
        },
      });
      expect(clearedByEnv.config.budget.perGroupDailyTokens).toBeNull();
      expect(clearedByEnv.config.qqbot.proactivePerGroupDaily).toBeNull();

      // Explicit null in YAML is valid; 0 or negative must be rejected (never use 0 for unlimited)
      const nullYamlPath = path.join(temp.dir, 'null-limits.yaml');
      writeFileSync(
        nullYamlPath,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
budget:
  perGroupDailyTokens: null
qqbot:
  proactivePerGroupDaily: null
`,
        'utf8',
      );
      const nullLoaded = loadConfig({ configPath: nullYamlPath, env: {} });
      expect(nullLoaded.config.budget.perGroupDailyTokens).toBeNull();
      expect(nullLoaded.config.qqbot.proactivePerGroupDaily).toBeNull();

      for (const badSection of [
        'budget:\n  perGroupDailyTokens: 0',
        'budget:\n  perGroupDailyTokens: -10',
        'qqbot:\n  proactivePerGroupDaily: 0',
        'qqbot:\n  proactivePerGroupDaily: -5',
      ]) {
        const badPath = path.join(temp.dir, 'bad-zero.yaml');
        writeFileSync(
          badPath,
          `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
${badSection}
`,
          'utf8',
        );
        expect(() => loadConfig({ configPath: badPath, env: {} })).toThrow(ConfigValidationError);
      }
    } finally {
      temp.cleanup();
    }
  });

  it('m4-1: loads conservative default tools config on minimal llm-only config, supports IR1S_TOOLS_ENABLED, and rejects loosening host ceilings', () => {
    const temp = createTempDir();
    try {
      const minimalPath = path.join(temp.dir, 'minimal-tools.yaml');
      writeFileSync(
        minimalPath,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-min-tools-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
`,
        'utf8',
      );
      const loaded = loadConfig({ configPath: minimalPath, env: {} });
      expect((loaded.config as unknown as Record<string, unknown>)['tools']).toEqual({
        enabled: false,
        maxRounds: 2,
        maxCallsPerRound: 2,
        allowOnProactive: false,
        dailyMaxCalls: 200,
        timeoutMs: 8000,
        maxResultBytes: 4096,
        maxCallsPerMinute: 6,
      });

      const envEnabled = loadConfig({
        configPath: minimalPath,
        env: { [envVarName('TOOLS_ENABLED')]: 'true' },
      });
      expect(
        ((envEnabled.config as unknown as Record<string, unknown>)['tools'] as { enabled: boolean })
          .enabled,
      ).toBe(true);

      // Tightening single-tool limits works
      const tightenedPath = path.join(temp.dir, 'tight-tools.yaml');
      writeFileSync(
        tightenedPath,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-tight-tools-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
tools:
  enabled: true
  maxRounds: 1
  maxCallsPerRound: 1
  allowOnProactive: true
  dailyMaxCalls: 50
  timeoutMs: 3000
  maxResultBytes: 1024
  maxCallsPerMinute: 2
`,
        'utf8',
      );
      const tightLoaded = loadConfig({ configPath: tightenedPath, env: {} });
      expect((tightLoaded.config as unknown as Record<string, unknown>)['tools']).toEqual({
        enabled: true,
        maxRounds: 1,
        maxCallsPerRound: 1,
        allowOnProactive: true,
        dailyMaxCalls: 50,
        timeoutMs: 3000,
        maxResultBytes: 1024,
        maxCallsPerMinute: 2,
      });

      // Loosening single-tool defaults above ceiling (8000ms / 4096B / 6/min) must fail validation
      for (const badToolYaml of [
        'timeoutMs: 8001',
        'maxResultBytes: 4097',
        'maxCallsPerMinute: 7',
        'maxRounds: 0',
        'maxCallsPerRound: 0',
        'dailyMaxCalls: 0',
      ]) {
        const badPath = path.join(temp.dir, 'bad-tools.yaml');
        writeFileSync(
          badPath,
          `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-bad-tools-1234
  slots:
    chat:
      provider: only
      model: m1
    vision:
      provider: only
      model: m1
tools:
  ${badToolYaml}
`,
          'utf8',
        );
        expect(() => loadConfig({ configPath: badPath, env: {} })).toThrow(ConfigValidationError);
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe('memory config section', () => {
  const llmOnlyYaml = `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-memory-test-1234
  slots:
    chat:
      provider: only
      model: chat-model
    vision:
      provider: only
      model: vision-model
`;

  const llmOnlyInput = {
    llm: {
      providers: [
        {
          name: 'only',
          kind: 'openai' as const,
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-memory-test-1234',
        },
      ],
      slots: {
        chat: { provider: 'only', model: 'chat-model' },
        vision: { provider: 'only', model: 'vision-model' },
      },
    },
  };

  it('defaults to a disabled memory section on a minimal llm-only config', () => {
    const temp = createTempDir();
    try {
      const file = path.join(temp.dir, 'minimal.yaml');
      writeFileSync(file, llmOnlyYaml, 'utf8');

      const loaded = loadConfig({ configPath: file, env: {}, platform: 'linux' });
      expect(loaded.config.memory).toEqual(DEFAULT_MEMORY_CONFIG);
      expect(loaded.config.memory.enabled).toBe(false);
      expect(loaded.config.memory.privacyFilter).toBe(true);
      expect(loaded.config.memory.profiles.enabled).toBe(false);
      expect(loaded.config.memory.summary.minNewMessages).toBe(60);
      expect(loaded.config.memory.summary.minIntervalMinutes).toBe(30);
      expect(loaded.config.memory.summary.maxChars).toBe(600);
      expect(loaded.config.memory.profiles.maxCharsPerMember).toBe(300);
      expect(loaded.config.memory.profiles.maxMembersInjected).toBe(6);
      expect(loaded.config.memory.profiles.expireDays).toBe(60);
      expect(loaded.config.memory.hourlyMaxTokens).toBe(20_000);
      expect(loaded.config.memory.maxJobInputTokens).toBe(6_000);

      // Mutating the loaded section must not leak into defaults or the next load.
      loaded.config.memory.summary.maxChars = 1_800;
      const reloaded = loadConfig({ configPath: file, env: {}, platform: 'linux' });
      expect(reloaded.config.memory.summary.maxChars).toBe(600);
    } finally {
      temp.cleanup();
    }
  });

  it('accepts an explicit privacyFilter opt-out', () => {
    const temp = createTempDir();
    try {
      const file = path.join(temp.dir, 'privacy.yaml');
      writeFileSync(file, `${llmOnlyYaml}memory:\n  privacyFilter: false\n`, 'utf8');

      const loaded = loadConfig({ configPath: file, env: {}, platform: 'linux' });
      expect(loaded.config.memory.privacyFilter).toBe(false);
    } finally {
      temp.cleanup();
    }
  });

  it('keeps every memory field from real YAML and fills omitted defaults', () => {
    const temp = createTempDir();
    try {
      const file = path.join(temp.dir, 'memory.yaml');
      writeFileSync(
        file,
        `${llmOnlyYaml}
memory:
  enabled: true
  summary:
    minNewMessages: 120
    minIntervalMinutes: 45
    maxChars: 900
  profiles:
    enabled: true
    maxCharsPerMember: 500
    maxMembersInjected: 8
    expireDays: 120
  hourlyMaxTokens: 30000
  maxJobInputTokens: 8000
`,
        'utf8',
      );
      const loaded = loadConfig({ configPath: file, env: {}, platform: 'linux' });
      expect(loaded.config.memory).toEqual({
        enabled: true,
        privacyFilter: true,
        summary: { minNewMessages: 120, minIntervalMinutes: 45, maxChars: 900 },
        profiles: {
          enabled: true,
          maxCharsPerMember: 500,
          maxMembersInjected: 8,
          expireDays: 120,
        },
        hourlyMaxTokens: 30_000,
        maxJobInputTokens: 8_000,
      });

      writeFileSync(
        file,
        `${llmOnlyYaml}
memory:
  enabled: true
  summary:
    maxChars: 800
  profiles:
    enabled: true
`,
        'utf8',
      );
      const partial = loadConfig({ configPath: file, env: {}, platform: 'linux' });
      expect(partial.config.memory).toEqual({
        enabled: true,
        privacyFilter: true,
        summary: { minNewMessages: 60, minIntervalMinutes: 30, maxChars: 800 },
        profiles: {
          enabled: true,
          maxCharsPerMember: 300,
          maxMembersInjected: 6,
          expireDays: 60,
        },
        hourlyMaxTokens: 20_000,
        maxJobInputTokens: 6_000,
      });
    } finally {
      temp.cleanup();
    }
  });

  it('rejects out-of-range and unknown memory fields', () => {
    const invalidCases: readonly Record<string, unknown>[] = [
      { summary: { minNewMessages: 9 } },
      { summary: { minNewMessages: 1001 } },
      { summary: { minIntervalMinutes: 0 } },
      { summary: { minIntervalMinutes: 1441 } },
      { summary: { maxChars: 99 } },
      { summary: { maxChars: 2001 } },
      { profiles: { maxCharsPerMember: 49 } },
      { profiles: { maxCharsPerMember: 1001 } },
      { profiles: { maxMembersInjected: 0 } },
      { profiles: { maxMembersInjected: 21 } },
      { profiles: { expireDays: 6 } },
      { profiles: { expireDays: 366 } },
      { hourlyMaxTokens: 999 },
      { hourlyMaxTokens: 500_001 },
      { maxJobInputTokens: 999 },
      { maxJobInputTokens: 50_001 },
      { unknownField: true },
      { summary: { unknownField: true } },
      { profiles: { unknownField: true } },
    ];
    for (const memory of invalidCases) {
      const parsed = RawAppConfigSchema.safeParse({ ...llmOnlyInput, memory });
      expect(parsed.success, JSON.stringify(memory)).toBe(false);
    }

    // Unknown keys are strict at the top level and in nested sections.
    const unknownTop = RawAppConfigSchema.safeParse({
      ...llmOnlyInput,
      memory: { enabled: true, typo: 1 },
    });
    expect(unknownTop.success).toBe(false);
    const unknownNested = RawAppConfigSchema.safeParse({
      ...llmOnlyInput,
      memory: { profiles: { enabled: true, typo: 1 } },
    });
    expect(unknownNested.success).toBe(false);

    // YAML-level: an out-of-range value is reported through loadConfig.
    const temp = createTempDir();
    try {
      const file = path.join(temp.dir, 'bad-memory.yaml');
      writeFileSync(file, `${llmOnlyYaml}memory:\n  hourlyMaxTokens: 500001\n`, 'utf8');
      expect(() => loadConfig({ configPath: file, env: {}, platform: 'linux' })).toThrowError(
        /memory\.hourlyMaxTokens/,
      );
    } finally {
      temp.cleanup();
    }
  });

  it('keeps slots.memory from YAML, validates its provider and applies env overrides', () => {
    const temp = createTempDir();
    try {
      const file = path.join(temp.dir, 'slot.yaml');
      writeFileSync(
        file,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-memory-slot-1234
  slots:
    chat:
      provider: only
      model: chat-model
    vision:
      provider: only
      model: vision-model
    memory:
      provider: only
      model: memory-model
`,
        'utf8',
      );

      const loaded = loadConfig({ configPath: file, env: {}, platform: 'linux' });
      expect(loaded.config.llm.slots.memory).toEqual({
        provider: 'only',
        model: 'memory-model',
        contextWindow: DEFAULT_LLM_CONTEXT_WINDOW,
        maxOutputTokens: DEFAULT_LLM_MAX_OUTPUT_TOKENS,
      });

      const overridden = loadConfig({
        configPath: file,
        env: {
          [envVarName('LLM_MEMORY_PROVIDER')]: 'only',
          [envVarName('LLM_MEMORY_MODEL')]: 'env-memory-model',
          [envVarName('LLM_MEMORY_MAX_OUTPUT_TOKENS')]: '512',
        },
        platform: 'linux',
      });
      expect(overridden.config.llm.slots.memory?.model).toBe('env-memory-model');
      expect(overridden.config.llm.slots.memory?.maxOutputTokens).toBe(512);

      // The memory slot goes through the same provider-name validation as other slots.
      writeFileSync(
        file,
        `
llm:
  providers:
    - name: only
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKey: sk-memory-slot-1234
  slots:
    chat:
      provider: only
      model: chat-model
    vision:
      provider: only
      model: vision-model
    memory:
      provider: missing-provider
      model: memory-model
`,
        'utf8',
      );
      expect(() => loadConfig({ configPath: file, env: {}, platform: 'linux' })).toThrowError(
        /Unknown provider "missing-provider" referenced by slot "memory"/,
      );
    } finally {
      temp.cleanup();
    }
  });

  it('createAppConfigWithDefaults provides memory defaults and nested overrides', () => {
    const base = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'only',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-memory-defaults-1234',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
    });
    expect(base.memory).toEqual(DEFAULT_MEMORY_CONFIG);
    expect(base.llm.slots.memory).toBeUndefined();
    expect(base.llm.slots.translate).toBeUndefined();

    const withSlot = createAppConfigWithDefaults({
      llm: {
        providers: base.llm.providers,
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
          memory: { provider: 'only', model: 'memory-model' },
        },
      },
    });
    expect(withSlot.llm.slots.memory?.model).toBe('memory-model');
    expect(withSlot.llm.slots.memory?.contextWindow).toBe(DEFAULT_LLM_CONTEXT_WINDOW);

    const overridden = createAppConfigWithDefaults({
      llm: {
        providers: base.llm.providers,
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
      memory: {
        enabled: true,
        summary: { minNewMessages: 100 },
        profiles: { enabled: true, expireDays: 90 },
        hourlyMaxTokens: 12_000,
      },
    });
    expect(overridden.memory).toEqual({
      enabled: true,
      privacyFilter: true,
      summary: { minNewMessages: 100, minIntervalMinutes: 30, maxChars: 600 },
      profiles: {
        enabled: true,
        maxCharsPerMember: 300,
        maxMembersInjected: 6,
        expireDays: 90,
      },
      hourlyMaxTokens: 12_000,
      maxJobInputTokens: 6_000,
    });
  });

  it('b41.103: exposes raised proactive defaults, question/intent config defaults, and preserves explicit overrides', () => {
    expect(DEFAULT_BEHAVIOR_CONFIG.tiers.quiet.baseProbability).toBe(0.015);
    expect(DEFAULT_BEHAVIOR_CONFIG.tiers.normal.baseProbability).toBe(0.14);
    expect(DEFAULT_BEHAVIOR_CONFIG.tiers.lively.baseProbability).toBe(0.28);
    expect(DEFAULT_BEHAVIOR_CONFIG.weakAliasBoost).toBe(0.4);
    expect(DEFAULT_BEHAVIOR_CONFIG.unansweredQuestionBoost).toBe(0.3);
    expect(DEFAULT_BEHAVIOR_CONFIG.postResponseIntentRetention).toEqual(
      DEFAULT_POST_RESPONSE_INTENT_RETENTION,
    );
    expect(DEFAULT_BEHAVIOR_CONFIG.postResponseIntentRetention).toEqual({
      correction: 1,
      supplement: 0.7,
      agreement: 0.3,
    });

    const minimal = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'only',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-minimal-b41-103-1234',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
    });
    expect(minimal.behavior.tiers.quiet.baseProbability).toBe(0.015);
    expect(minimal.behavior.tiers.normal.baseProbability).toBe(0.14);
    expect(minimal.behavior.tiers.lively.baseProbability).toBe(0.28);
    expect(minimal.behavior.weakAliasBoost).toBe(0.4);
    expect(minimal.behavior.unansweredQuestionBoost).toBe(0.3);
    expect(minimal.behavior.postResponseIntentRetention).toEqual({
      correction: 1,
      supplement: 0.7,
      agreement: 0.3,
    });

    const overridden = createAppConfigWithDefaults({
      llm: minimal.llm,
      behavior: {
        weakAliasBoost: 0.25,
        unansweredQuestionBoost: 0.15,
        postResponseIntentRetention: {
          ...DEFAULT_BEHAVIOR_CONFIG.postResponseIntentRetention,
          agreement: 0.5,
        },
        tiers: {
          ...DEFAULT_BEHAVIOR_CONFIG.tiers,
          normal: { ...DEFAULT_BEHAVIOR_CONFIG.tiers.normal, baseProbability: 0.07 },
          lively: { ...DEFAULT_BEHAVIOR_CONFIG.tiers.lively, baseProbability: 0.2 },
        },
      },
    });
    expect(overridden.behavior.tiers.quiet.baseProbability).toBe(0.015);
    expect(overridden.behavior.tiers.normal.baseProbability).toBe(0.07);
    expect(overridden.behavior.tiers.lively.baseProbability).toBe(0.2);
    expect(overridden.behavior.weakAliasBoost).toBe(0.25);
    expect(overridden.behavior.unansweredQuestionBoost).toBe(0.15);
    expect(overridden.behavior.postResponseIntentRetention).toEqual({
      correction: 1,
      supplement: 0.7,
      agreement: 0.5,
    });

    const temp = createTempDir();
    try {
      const yamlPath = path.join(temp.dir, 'config.yaml');
      writeFileSync(
        yamlPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-yaml-override-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          'behavior:',
          '  tiers:',
          '    normal:',
          '      baseProbability: 0.05',
          '  unansweredQuestionBoost: 0.2',
          '  postResponseIntentRetention:',
          '    correction: 0.9',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' });
      expect(loaded.config.behavior.tiers.normal.baseProbability).toBe(0.05);
      expect(loaded.config.behavior.tiers.lively.baseProbability).toBe(0.28);
      expect(loaded.config.behavior.tiers.quiet.baseProbability).toBe(0.015);
      expect(loaded.config.behavior.unansweredQuestionBoost).toBe(0.2);
      expect(loaded.config.behavior.postResponseIntentRetention).toEqual({
        correction: 0.9,
        supplement: 0.7,
        agreement: 0.3,
      });
    } finally {
      temp.cleanup();
    }
  });

  it('b41.106.1: defaults behavior.conversationContinuation to disabled with bounded settings and validates overrides', () => {
    expect(DEFAULT_BEHAVIOR_CONFIG.conversationContinuation).toEqual(
      DEFAULT_CONVERSATION_CONTINUATION,
    );
    expect(DEFAULT_BEHAVIOR_CONFIG.conversationContinuation).toEqual({
      enabled: false,
      ttlMs: 120_000,
      maxThreadsPerGroup: 16,
      maxCandidatesPerGroup: 16,
      maxGroups: 200,
    });

    const minimal = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'only',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-minimal-b41-106-1-1234',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
    });
    expect(minimal.behavior.conversationContinuation).toEqual({
      enabled: false,
      ttlMs: 120_000,
      maxThreadsPerGroup: 16,
      maxCandidatesPerGroup: 16,
      maxGroups: 200,
    });

    const temp = createTempDir();
    try {
      const yamlPath = path.join(temp.dir, 'config-cont.yaml');
      writeFileSync(
        yamlPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-yaml-cont-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          'behavior:',
          '  conversationContinuation:',
          '    enabled: true',
          '    ttlMs: 60000',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' });
      expect(loaded.config.behavior.conversationContinuation).toEqual({
        enabled: true,
        ttlMs: 60_000,
        maxThreadsPerGroup: 16,
        maxCandidatesPerGroup: 16,
        maxGroups: 200,
      });

      const invalidPath = path.join(temp.dir, 'config-cont-invalid.yaml');
      writeFileSync(
        invalidPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-yaml-cont-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          'behavior:',
          '  conversationContinuation:',
          '    ttlMs: 0',
        ].join('\n'),
        'utf8',
      );
      expect(() => loadConfig({ configPath: invalidPath, env: {}, platform: 'linux' })).toThrow(
        ConfigValidationError,
      );
    } finally {
      temp.cleanup();
    }
  });

  it('b41.106.2: defaults behavior.semanticJudgment to disabled with bounded limits and validates overrides', () => {
    expect(DEFAULT_BEHAVIOR_CONFIG.semanticJudgment).toEqual(DEFAULT_SEMANTIC_JUDGMENT);
    expect(DEFAULT_BEHAVIOR_CONFIG.semanticJudgment).toEqual({
      enabled: false,
      recentBotWindowMs: 120_000,
      maxContextMessages: 12,
      maxContextChars: 1_800,
      maxOutputTokens: 256,
      timeoutMs: 3_000,
      maxCallsPerMinute: 12,
    });

    const minimal = createAppConfigWithDefaults({
      llm: {
        providers: [
          {
            name: 'only',
            kind: 'openai',
            baseUrl: 'https://api.example.com/v1',
            apiKey: 'sk-minimal-b41-106-2-1234',
            apiKeySource: 'config',
          },
        ],
        slots: {
          chat: { provider: 'only', model: 'chat-model' },
          vision: { provider: 'only', model: 'vision-model' },
        },
      },
    });
    expect(minimal.behavior.semanticJudgment).toEqual(DEFAULT_SEMANTIC_JUDGMENT);

    const temp = createTempDir();
    try {
      const yamlPath = path.join(temp.dir, 'config-semantic.yaml');
      writeFileSync(
        yamlPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: sk-yaml-semantic-1234',
          '  slots:',
          '    chat: { provider: main, model: m1 }',
          '    vision: { provider: main, model: m2 }',
          '    gate: { provider: main, model: m-gate, maxOutputTokens: 128 }',
          'behavior:',
          '  semanticJudgment:',
          '    enabled: true',
          '    recentBotWindowMs: 60000',
          '    maxContextMessages: 8',
          '    maxContextChars: 1200',
          '    maxOutputTokens: 192',
          '    timeoutMs: 2500',
          '    maxCallsPerMinute: 6',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({ configPath: yamlPath, env: {}, platform: 'linux' });
      expect(loaded.config.behavior.semanticJudgment).toEqual({
        enabled: true,
        recentBotWindowMs: 60_000,
        maxContextMessages: 8,
        maxContextChars: 1_200,
        maxOutputTokens: 192,
        timeoutMs: 2_500,
        maxCallsPerMinute: 6,
      });

      for (const badLine of [
        '    timeoutMs: 0',
        '    maxContextMessages: 1',
        '    maxCallsPerMinute: 0',
        '    unknownField: true',
      ]) {
        const invalidPath = path.join(temp.dir, 'config-semantic-invalid.yaml');
        writeFileSync(
          invalidPath,
          [
            'llm:',
            '  providers:',
            '    - name: main',
            '      kind: openai',
            '      baseUrl: https://api.example.com/v1',
            '      apiKey: sk-yaml-semantic-1234',
            '  slots:',
            '    chat: { provider: main, model: m1 }',
            '    vision: { provider: main, model: m2 }',
            'behavior:',
            '  semanticJudgment:',
            badLine,
          ].join('\n'),
          'utf8',
        );
        expect(() => loadConfig({ configPath: invalidPath, env: {}, platform: 'linux' })).toThrow(
          ConfigValidationError,
        );
      }
    } finally {
      temp.cleanup();
    }
  });
});

describe('b41.109.8 SystemOne provider kind and gate-only slot restriction', () => {
  const providers = [
    {
      name: 'main',
      kind: 'openai' as const,
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'fake-main-key',
    },
    {
      name: 'so',
      kind: 'systemone' as const,
      baseUrl: 'https://opencode.ai/inference/systemone/v1',
      apiKey: 'fake-systemone-key',
    },
  ];

  it('accepts kind: systemone bound to the gate slot and rejects every other slot', () => {
    const valid = RawAppConfigSchema.safeParse({
      llm: {
        providers,
        slots: {
          chat: { provider: 'main', model: 'chat-model' },
          vision: { provider: 'main', model: 'vision-model' },
          gate: { provider: 'so', model: 'jev-1.16' },
        },
      },
    });
    expect(valid.success).toBe(true);

    for (const slotName of ['chat', 'vision', 'translate', 'memory', 'embedding'] as const) {
      const slots: Record<string, { provider: string; model: string }> = {
        chat: { provider: 'main', model: 'chat-model' },
        vision: { provider: 'main', model: 'vision-model' },
      };
      slots[slotName] = { provider: 'so', model: 'jev-1.16' };
      const rejected = RawAppConfigSchema.safeParse({
        llm: { providers, slots },
      });
      expect(rejected.success).toBe(false);
      if (!rejected.success) {
        const issue = rejected.error.issues.find(
          (candidate) => candidate.path.join('.') === `llm.slots.${slotName}.provider`,
        );
        expect(issue?.message).toContain(
          `SystemOne 决策模型提供方 "so" 仅支持绑定到 gate 槽位（不支持 "${slotName}" 槽位）`,
        );
      }
    }
  });

  it('supports IR1S_LLM_PROVIDER_<NAME>_KIND=systemone override while keeping gate binding valid', () => {
    const temp = createTempDir();
    try {
      const yamlPath = path.join(temp.dir, 'config-systemone-env.yaml');
      writeFileSync(
        yamlPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: fake-main-key',
          '    - name: so',
          '      kind: openai',
          '      baseUrl: https://opencode.ai/inference/systemone/v1',
          '      apiKey: fake-systemone-key',
          '  slots:',
          '    chat: { provider: main, model: chat-model }',
          '    vision: { provider: main, model: vision-model }',
          '    gate: { provider: so, model: jev-1.16 }',
        ].join('\n'),
        'utf8',
      );
      const loaded = loadConfig({
        configPath: yamlPath,
        env: { [envVarName('LLM_PROVIDER_SO_KIND')]: 'systemone' },
        platform: 'linux',
      });
      expect(loaded.config.llm.providers.find((provider) => provider.name === 'so')?.kind).toBe(
        'systemone',
      );
      expect(loaded.config.llm.slots.gate?.model).toBe('jev-1.16');

      // Binding the same overridden provider to a non-gate slot must fail config validation.
      const invalidPath = path.join(temp.dir, 'config-systemone-env-invalid.yaml');
      writeFileSync(
        invalidPath,
        [
          'llm:',
          '  providers:',
          '    - name: main',
          '      kind: openai',
          '      baseUrl: https://api.example.com/v1',
          '      apiKey: fake-main-key',
          '    - name: so',
          '      kind: openai',
          '      baseUrl: https://opencode.ai/inference/systemone/v1',
          '      apiKey: fake-systemone-key',
          '  slots:',
          '    chat: { provider: so, model: jev-1.16 }',
          '    vision: { provider: main, model: vision-model }',
        ].join('\n'),
        'utf8',
      );
      let caught: unknown;
      try {
        loadConfig({
          configPath: invalidPath,
          env: { [envVarName('LLM_PROVIDER_SO_KIND')]: 'systemone' },
          platform: 'linux',
        });
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigValidationError);
      expect((caught as ConfigValidationError).message).toContain(
        'SystemOne 决策模型提供方 "so" 仅支持绑定到 gate 槽位（不支持 "chat" 槽位）',
      );
    } finally {
      temp.cleanup();
    }
  });

  it('createLlmClientForSlot accepts systemone on gate and rejects non-gate slots with LlmError', () => {
    const appConfig = createAppConfigWithDefaults({
      llm: {
        providers: providers.map((provider) => ({ ...provider, apiKeySource: 'config' as const })),
        slots: {
          chat: { provider: 'main', model: 'chat-model' },
          vision: { provider: 'main', model: 'vision-model' },
          gate: { provider: 'so', model: 'jev-1.16' },
        },
      },
    });
    const gateClient = createLlmClientForSlot(appConfig, 'gate');
    expect(gateClient).toBeInstanceOf(SystemOneDecisionClient);
    expect(gateClient.kind).toBe('systemone');

    for (const slot of [
      'chat',
      'vision',
      'translate',
      'memory',
    ] as const satisfies readonly ChatSlotName[]) {
      const badConfig = {
        ...appConfig,
        llm: {
          ...appConfig.llm,
          slots: {
            ...appConfig.llm.slots,
            [slot]: { ...appConfig.llm.slots.chat, provider: 'so', model: 'jev-1.16' },
          },
        },
      };
      let caught: unknown;
      try {
        createLlmClientForSlot(badConfig, slot);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(LlmError);
      expect(caught).toMatchObject({
        category: 'invalid_request',
        provider: 'so',
        retryable: false,
        message: 'LLM provider kind "systemone" is only supported for the "gate" slot',
      });
    }
  });
});
