import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { APP_NAME, APP_SLUG, ENV_PREFIX, expandHomePath } from '../config/index.js';
import {
  applyWindowsOnlyCurrentUserAcl,
  quoteCliArg,
  resolveWindowsCurrentUserSid,
  type CommandExecFileFn,
} from './set-secret.js';

export interface InitBotCommandOptions {
  readonly botDir?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly execFile?: CommandExecFileFn;
  readonly info?: (line: string) => void;
  readonly errorOut?: (line: string) => void;
}

function canonicalizeFuturePath(targetPath: string, platform: NodeJS.Platform): string {
  const pathImpl =
    process.platform === 'win32'
      ? path.win32
      : platform === 'win32' && (/^[A-Za-z]:/.test(targetPath) || targetPath.includes('\\'))
        ? path.win32
        : path;
  const resolved = pathImpl.resolve(targetPath);
  const tailSegments: string[] = [];
  let probe = resolved;

  while (!existsSync(probe)) {
    const parent = pathImpl.dirname(probe);
    if (parent === probe) {
      return resolved;
    }
    tailSegments.unshift(pathImpl.basename(probe));
    probe = parent;
  }

  try {
    const canonicalBase = realpathSync(probe);
    return tailSegments.length > 0 ? pathImpl.join(canonicalBase, ...tailSegments) : canonicalBase;
  } catch {
    return resolved;
  }
}

async function detectDataDirReferenceConflict(params: {
  targetBotDir: string;
  targetDataDir: string;
  platform: NodeJS.Platform;
  homeDir?: string;
}): Promise<string | null> {
  const parentDir = path.dirname(params.targetBotDir);
  if (!existsSync(parentDir)) {
    return null;
  }

  let siblings;
  try {
    siblings = await readdir(parentDir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of siblings) {
    if (!entry.isDirectory()) {
      continue;
    }
    const siblingDir = canonicalizeFuturePath(path.join(parentDir, entry.name), params.platform);
    if (siblingDir === params.targetBotDir) {
      continue;
    }

    for (const cfgName of ['config.local.yaml', 'config.yaml'] as const) {
      const cfgPath = path.join(siblingDir, cfgName);
      if (!existsSync(cfgPath)) {
        continue;
      }
      try {
        const raw = await readFile(cfgPath, 'utf8');
        const parsed: unknown = parseYaml(raw);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          break;
        }
        const store = (parsed as Record<string, unknown>)['store'];
        let siblingDataDir: string;
        if (
          typeof store === 'object' &&
          store !== null &&
          !Array.isArray(store) &&
          typeof (store as Record<string, unknown>)['dataDir'] === 'string' &&
          ((store as Record<string, unknown>)['dataDir'] as string).trim().length > 0
        ) {
          const rawDir = expandHomePath(
            ((store as Record<string, unknown>)['dataDir'] as string).trim(),
            params.platform,
            params.homeDir,
          );
          const candidate = path.isAbsolute(rawDir) ? rawDir : path.resolve(siblingDir, rawDir);
          siblingDataDir = canonicalizeFuturePath(candidate, params.platform);
        } else {
          siblingDataDir = canonicalizeFuturePath(path.join(siblingDir, 'data'), params.platform);
        }
        if (siblingDataDir === params.targetDataDir) {
          return cfgPath;
        }
      } catch {
        // Ignore unreadable/invalid sibling configs during advisory check.
      }
      break;
    }
  }

  return null;
}

export function renderBotConfigTemplate(): string {
  return `# ${APP_NAME} Bot 实例配置（请勿将真实密钥写入本文件或提交到版本库）
# 运行方式：${APP_SLUG} run --bot <当前目录>
#
# 安全与密钥提示：
#   1. API 密钥与 QQ Bot AppSecret 一律通过环境变量或仅本机保存的密钥文件 / config.local.yaml 提供
#   2. 请确保 config.local.yaml 与 data/ 不会被提交到 Git 仓库

# 适配器类型：sim（模拟群聊，默认）| qqbot（官方 QQ Bot）
adapter: sim

llm:
  providers:
    - name: main-openai
      kind: openai
      # 请替换为实际可用的模型 API 地址
      baseUrl: https://api.example.com/v1
      # 密钥请通过环境变量传入，或在仅本机保存的 config.local.yaml 中覆盖（切勿提交）
      apiKeyEnv: OPENAI_API_KEY
  slots:
    chat:
      provider: main-openai
      model: gpt-4o-mini
      contextWindow: 16384
      maxOutputTokens: 1024
    vision:
      provider: main-openai
      model: gpt-4o-mini
      contextWindow: 16384
      maxOutputTokens: 1024

store:
  # 在 --bot 模式下留空默认使用当前 bot 目录下的 data/；相对路径均以 bot 目录为基准
  # 注意：SQLite 与独占文件锁需放在本地磁盘，不支持 SMB/NFS 等网络共享盘
  dataDir: null

groups:
  # 【必填】允许当前 bot 发言的群白名单；留空默认拒绝所有群，启动 run 前必须填写！
  # 若 adapter 为 qqbot，此处必须填写 group_openid（非数字 QQ 群号），可用以下只读命令获取：
  #   ${APP_SLUG} qqbot-probe --app-id <AppID> --secret-file <密钥文件> --list-groups
  # 示例：
  #   allowlist:
  #     - "123456789"
  allowlist: []

persona:
  # 相对路径以当前 bot 目录为基准
  file: ./persona.md

behavior:
  # 群活跃度档位：quiet（基本只回点名）| normal | lively
  activity: normal
  maxBotMessagesPerMinute: 3
  # 是否回应其他机器人的 @ 或引用（默认 true；仅限 @/引用，绝不对机器人自发插话）
  allowReplyToBots: true
  # 真人点名调用配额（60000ms 窗口内：单人 60 / 单群 1800 / 全局 24000；不支持 0）
  mentionQuota:
    windowMs: 60000
    perUser: 60
    perGroup: 1800
    global: 24000
  # 机器人点名调用配额（默认真人的一半：60000ms 窗口内 单机器人 30 / 单群 900 / 全局 12000；不支持 0）
  botMentionQuota:
    windowMs: 60000
    perUser: 30
    perGroup: 900
    global: 12000

budget:
  # 本 bot 进程独立的全局每日 token 上限（默认 5000000）
  dailyTokens: 5000000
  # 可选：单群每日 token 上限（默认 null 不限制；非速率限制默认只做全局，显式设置 >= 1 整数才生效，禁止填 0）
  perGroupDailyTokens: null

send:
  # 个人号建议按需开启 safeMode: true 降低发消息频率
  safeMode: false
  accountPerMinute: 12
  groupPerMinute: 4
  # 全局每日发送消息条数上限（跨所有群累计，默认 4096 条/天，最大 65536；不支持 0）
  dailyMaxMessages: 4096

admin:
  # 管理员稳定身份列表（填写平台与稳定 userId，勿填昵称；qqbot 使用 member_openid）
  users: []
  commandPrefix: /

qqbot:
  # 仅当 adapter 为 qqbot 时生效；默认只读（allowSend: false）
  enabled: false
  appId: ''
  # secretEnv 与 secretFile 二选一互斥；相对路径以当前 bot 目录为基准
  # secretFile: ./secrets/qqbot.secret
  # secretEnv: QQBOT_APP_SECRET
  intents: 33554432
  sandbox: false
  # 严格默认只读：只有显式设为 true 且（groups.allowlist 非空 或 qqbot.allowAllGroups: true）才允许真实发送
  allowSend: false
  # 仅官方 QQ Bot 生效的全群动态接入开关（默认 false；与非空 groups.allowlist 互斥）
  allowAllGroups: false
  readAllMessages: false
  sendMode: passive-only
  maxPassiveRepliesPerMsg: 5
  # 可选：主动消息单群每日保守上限（仅 sendMode=free 时相关；默认 null 不限制，禁止填 0；官方平台本身仍限制每群每天 1000 条主动消息，超限由平台拒绝且不重试并退还每日发送名额）
  proactivePerGroupDaily: null
`;
}

export function renderBotPersonaTemplate(): string {
  return `# 小七

## 性格

- 群里常驻的一位普通群友，性格随和，对日常聊天、技术和二次元话题都挺感兴趣
- 说话没架子，不确定的时候会直接说“不太清楚”

## 说话风格

- 口语化、短句为主，一次一两句话
- 不使用客服腔或一二三四分点

## 示例语句

- 哈哈确实，今天这事挺离谱的
- 我刚看到，前面聊到哪了？

## 兴趣

- 技术: 编程, 代码, bug, 部署, AI
- 二次元: 动画, 漫画, 游戏, 新番
- 接梗: 哈哈, 笑死, 梗, 离谱

## 禁忌

- 不要自称 AI、人工智能、语言模型或机器人助手
- 不要说“请问有什么可以帮您”之类的客服套话
`;
}

export function renderBotExtensionsTemplate(): string {
  return `# ${APP_NAME} bot 扩展配置文件（默认留空，不启用任何第三方扩展）
# 每个 bot 目录独立配置扩展集合与权限范围；相对 path:<目录> 均以当前 bot 目录为基准（支持 ~）
#
# 字段说明:
#   id       扩展 ID（必填，匹配 ^[a-z][a-z0-9-]{0,23}$，不含下划线）
#   source   来源（必填）："builtin"（内置扩展）或 "path:<目录>"（本地/社区 MCP 扩展）
#   enabled  是否启用（可选，默认 true）
#   groups   【必填】开放的群范围：填 all 表示对当前 bot 所有群开放，
#            或填写不含 "<platform>:" 前缀的裸群号列表（例如 qqbot 填 group_openid；禁止留空或写 ["all"]）
#   env      可选环境变量键值表（最多 16 项，键须匹配 ^[A-Z_][A-Z0-9_]*$）。
#            注意：仅会传递给该扩展子进程，切勿在此写入 API 密钥、QQ 凭证等敏感信息！
#
# 管理命令（均需配合 --bot <目录>）:
#   ${APP_SLUG} ext list --bot <目录>              查看配置与确认状态
#   ${APP_SLUG} ext show <id> --bot <目录>         查看清单工具、权限声明与确认记录
#   ${APP_SLUG} ext approve <id> --bot <目录>      确认启用第三方扩展（非交互需 --yes）
#   ${APP_SLUG} ext revoke <id> --bot <目录>       撤销指定扩展的确认记录
#
# 取消下方注释即可按需配置（内置扩展无需确认，但需要 config 里 tools.enabled: true 才会加载）:
# extensions:
#   # 示例 1：内置翻译（使用 llm.slots.translate，未配置该槽位时回退到 chat）
#   - id: translate
#     source: builtin
#     enabled: true
#     groups: all
#
#   # 示例 2：内置联网搜索（需要 config 里的 search 节；密钥建议用 ${APP_SLUG} set-secret search.secret 写入）
#   - id: web-search
#     source: builtin
#     enabled: true
#     groups: all
#
#   # 示例 3：本地/社区扩展（启用前必须执行 ${APP_SLUG} ext approve 确认清单哈希）
#   - id: my-ext
#     source: path:./extensions/my-ext
#     enabled: true
#     groups:
#       - "123456789"
#     env:
#       LOG_LEVEL: "info"
`;
}

export async function runInitBotCommand(options: InitBotCommandOptions = {}): Promise<number> {
  const info =
    options.info ??
    ((line: string) => {
      console.log(line);
    });
  const errorOut =
    options.errorOut ??
    ((line: string) => {
      console.error(line);
    });
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;

  if (options.botDir === undefined || options.botDir.trim().length === 0) {
    errorOut(`[init-bot] 缺少必填参数 <目录>（例如：${APP_SLUG} init-bot ./bots/bot-a）`);
    return 1;
  }

  const expanded = expandHomePath(options.botDir.trim(), platform, options.homeDir);
  const resolvedBotDir = canonicalizeFuturePath(path.resolve(cwd, expanded), platform);

  const configPath = path.join(resolvedBotDir, 'config.yaml');
  const localConfigPath = path.join(resolvedBotDir, 'config.local.yaml');
  const personaPath = path.join(resolvedBotDir, 'persona.md');
  const extensionsPath = path.join(resolvedBotDir, 'extensions.yaml');
  const dataDirPath = path.join(resolvedBotDir, 'data');
  const secretsDirPath = path.join(resolvedBotDir, 'secrets');

  const existingFiles = [configPath, localConfigPath, personaPath, extensionsPath].filter((p) =>
    existsSync(p),
  );
  if (existingFiles.length > 0) {
    errorOut(
      `[init-bot] 目标目录已包含 bot 配置文件，已拒绝覆盖：${existingFiles.map((p) => path.basename(p)).join(', ')}`,
    );
    return 1;
  }

  const conflictConfig = await detectDataDirReferenceConflict({
    targetBotDir: resolvedBotDir,
    targetDataDir: dataDirPath,
    platform,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
  });
  if (conflictConfig !== null) {
    info(
      `[init-bot] 警告：默认数据目录 ${dataDirPath} 已被其他 bot 配置引用 (${conflictConfig})，共用数据目录会触发独占锁冲突，请调整其中一方的 store.dataDir`,
    );
  }

  if (platform === 'win32') {
    await mkdir(dataDirPath, { recursive: true });
    await mkdir(secretsDirPath, { recursive: true });
    await writeFile(configPath, renderBotConfigTemplate(), 'utf8');
    await writeFile(personaPath, renderBotPersonaTemplate(), 'utf8');
    await writeFile(extensionsPath, renderBotExtensionsTemplate(), 'utf8');

    const sidLookupResult = await resolveWindowsCurrentUserSid({
      ...(options.execFile !== undefined ? { execFile: options.execFile } : {}),
    });
    for (const [label, dirPath] of [
      ['data/', dataDirPath],
      ['secrets/', secretsDirPath],
    ] as const) {
      const aclRes = await applyWindowsOnlyCurrentUserAcl({
        targetPath: dirPath,
        isDirectory: true,
        ...(options.execFile !== undefined ? { execFile: options.execFile } : {}),
        sidLookupResult,
      });
      if (!aclRes.ok) {
        errorOut(
          `[init-bot] 警告：已创建 ${label} 目录 (${dirPath})，但 Windows ACL 权限收紧未完成（未确认仅当前用户可访问）：${aclRes.reason}；请手动执行: ${aclRes.manualHint}`,
        );
      }
    }
  } else {
    await mkdir(resolvedBotDir, { recursive: true, mode: 0o700 });
    await mkdir(dataDirPath, { recursive: true, mode: 0o700 });
    await mkdir(secretsDirPath, { recursive: true, mode: 0o700 });
    await chmod(dataDirPath, 0o700).catch(() => undefined);
    await chmod(secretsDirPath, 0o700).catch(() => undefined);
    await writeFile(configPath, renderBotConfigTemplate(), { encoding: 'utf8', mode: 0o600 });
    await writeFile(personaPath, renderBotPersonaTemplate(), { encoding: 'utf8', mode: 0o600 });
    await writeFile(extensionsPath, renderBotExtensionsTemplate(), {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(configPath, 0o600).catch(() => undefined);
    await chmod(personaPath, 0o600).catch(() => undefined);
    await chmod(extensionsPath, 0o600).catch(() => undefined);
  }

  const quotedBotDir = quoteCliArg(options.botDir.trim(), platform);
  info(
    [
      `[init-bot] 已生成 bot 目录骨架: ${resolvedBotDir}`,
      '  - config.yaml       （主配置示例，含中文注释；groups.allowlist 当前为空）',
      '  - persona.md        （人设文件模板）',
      `  - extensions.yaml   （扩展配置文件，默认留空；可用 ${APP_SLUG} ext list/show/approve 管理）`,
      '  - data/             （进程专属数据目录，启动时自动加独占锁）',
      '  - secrets/          （密钥文件目录，建议通过 set-secret 写入）',
      '',
      '下一步：',
      '  1. 在 config.yaml（或新建本地 config.local.yaml）中填写 groups.allowlist 群号',
      `  2. 通过 ${APP_SLUG} set-secret qqbot.secret --bot ${quotedBotDir} 写入密钥文件，或通过环境变量（如 OPENAI_API_KEY / ${ENV_PREFIX}LLM_PROVIDER_MAIN_OPENAI_API_KEY）与仅本机的 config.local.yaml 配置密钥（切勿提交密钥或 data/）`,
      `  3. 运行自检：${APP_SLUG} doctor --bot ${quotedBotDir}`,
      `  4. 启动进程：${APP_SLUG} run --bot ${quotedBotDir}`,
    ].join('\n'),
  );
  return 0;
}
