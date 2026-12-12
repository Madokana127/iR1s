# iR1s 技术与运维细节

> 相关文档：[README.md](README.md) · [COMMAND.md](COMMAND.md) · [DEVELOP.md](DEVELOP.md) · [示例配置](config.example.yaml) · [安全政策](SECURITY.md)

本文面向需要接入真实群聊、调优行为与预算或排查故障的部署者，集中说明官方 QQ Bot 接入与只读排错、配置分层与多实例隔离、对话机制与预算模型、媒体与表情包管线、内置工具与第三方 MCP 扩展、群聊记忆及数据清理边界。

## 1. 官方 QQ Bot 接入、只读试跑与排错

官方 QQ Bot 适配器通过 WebSocket 网关接入群聊并持久化消息，**默认处于严格只读模式（`qqbot.allowSend: false`）**，以便先在不外发消息的情况下确认收消息、门控与大模型回复效果。

### 1.1 准备凭证与获取白名单 `group_openid`

1. **初始化独立 bot 目录并安全写入 `AppSecret`**（严禁把 `AppSecret` 明文写进 YAML）：

   ```bash
   ir1s init-bot ./bots/my-qqbot
   ir1s set-secret qqbot.secret --bot ./bots/my-qqbot
   ```

   - **默认家目录路径**：不传 `--bot` 时写入 `~/.config/ir1s/qqbot.secret`（Windows 为 `%USERPROFILE%\.config\ir1s\qqbot.secret`）。
   - **权限保护**：macOS / Linux 自动设目录 `0700` 与文件 `0600`；Windows 通过 `whoami /user` SID 与 `icacls` 先收紧临时文件 ACL 再原子替换（若收紧失败仍会写入，但输出严重警告与手动 `icacls` 命令并返回退出码 `2`）。非交互管道覆盖已有文件需加 `--force`。

2. **用只读探针获取 `group_openid`**：官方 QQ Bot 协议不提供数字 QQ 群号和数字 QQ 号，只有按机器人隔离的 `group_openid` 与 `member_openid`。`groups.allowlist` 与 `admin.users`（`platform: qqbot`）必须填这两种 OpenID。若需读取全部群消息，由群主在群设置中为机器人开启「接收所有消息」，随后用只读探针抓取：

   ```bash
   ir1s qqbot-probe --app-id YOUR_APP_ID --secret-file ./bots/my-qqbot/secrets/qqbot.secret --out ./bots/my-qqbot/data/qqbot-probe --list-groups
   ```

   `qqbot-probe` 不接收 `--bot` 或配置文件：若省略 `--out`，默认输出到 `IR1S_DATA_DIR/qqbot-probe/` 或系统全局默认数据目录下的 `qqbot-probe/`（示例显式指定 `--out ./bots/my-qqbot/data/qqbot-probe`，把原始帧留在对应 bot 目录内）。在测试群发言或 `@机器人` 后按 `Ctrl+C` 停止，即可拿到 `group_openid`（不要公开贴出）。探针落盘的原始 JSONL 含真实 `openid` 与群聊正文，且当前暂无 `qqbot` 专用匿名化工具，只留在本机数据目录。

### 1.2 配置（单配置文件与 `--bot` 目录）

在 `./bots/my-qqbot/config.local.yaml`（优先于 `config.yaml`，已被 `.gitignore` 忽略）或单配置文件中填写：

```yaml
adapter: qqbot

llm:
  providers:
    - name: main-openai
      kind: openai
      baseUrl: https://api.example.com/v1
      apiKeyEnv: OPENAI_API_KEY
  slots:
    chat:
      provider: main-openai
      model: gpt-4o-mini
    vision:
      provider: main-openai
      model: gpt-4o-mini

groups:
  allowlist:
    - 'YOUR_GROUP_OPENID'

qqbot:
  enabled: true
  appId: 'YOUR_APP_ID'
  # secretFile 与 secretEnv 二选一互斥；--bot 模式下相对路径以 bot 目录为基准
  secretFile: ./secrets/qqbot.secret
  intents: 33554432 # 1<<25 = GROUP_AND_C2C_EVENT
  sandbox: false
  allowSend: false # 默认严格只读；首次试跑建议保持 false
  readAllMessages: true # 若群主已开启“接收所有消息”则设为 true
  sendMode: passive-only # 开启发送后也建议保持被动回复模式
  maxPassiveRepliesPerMsg: 5
  proactivePerGroupDaily: null
```

> **`adapter` 与 `qqbot.enabled` 的关系**：`adapter: qqbot`（或 `--adapter qqbot`）选择运行 QQ Bot 适配器，而 `qqbot.enabled: true` 是启用 QQ Bot 配置校验与凭证读取的显式开关。若 `adapter` 为 `qqbot` 但 `qqbot.enabled` 为 `false`，配置校验与 `run` 会直接报错拒绝启动。

### 1.3 自检与只读试跑排错

```bash
# 默认会校验配置、检测 dataDir 写权限、校验密钥文件权限并 GET 探测 LLM 地址可达性
ir1s doctor --bot ./bots/my-qqbot

# 加 --online 额外向 QQ 官方接口做一次只读 POST /app/getAppAccessToken 连通性检查
ir1s doctor --bot ./bots/my-qqbot --online

# 严格只读试跑：接收真实消息、跑门控与大模型，通过 --verbose 观察“想说什么但没发”
ir1s run --bot ./bots/my-qqbot --verbose
```

常见日志与排错对照：

| 现象或日志片段                                         | 含义与处理方法                                                                                                                                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `secretFile` 权限警告                                  | macOS / Linux 上若文件不是 `0600` 或 `secrets/` 不是 `0700`，按提示执行 `chmod 600` / `chmod 700` 或用 `set-secret` 重写；Windows 下会提示「Windows 下无法验证 ACL，请手动确认」 |
| `allowlist` 含纯数字 ID 警告                           | 官方 QQ Bot 白名单必须填 `group_openid`，不能填数字 QQ 群号，需改用 `qqbot-probe --list-groups` 获取                                                                             |
| `[runtime][allowlist]` 忽略提示                        | 收到白名单之外的群消息，每群每 10 分钟最多记录一次且对 `group_openid` 缩写                                                                                                       |
| `[verbose][inbound]` 内容被截断                        | 默认隐私脱敏：`member_openid`、`group_openid` 与 `msg_id` 仅保留前后各 4 位，昵称保留前 2 字，正文截断至 20 字（`json` 格式与重定向同样遵守）                                    |
| `[verbose][responder]` 想说 + `[verbose][send]` 未确认 | 看到 `Segment 0 rejected (capability_unsupported)` 说明严格只读硬锁生效，可安心确认门控与模型回复质量而未外发任何消息                                                            |
| `--show-content`                                       | 必须配合 `--verbose`，关闭入站脱敏并打印完整正文与完整 `openid`（**高隐私风险**，排查完立即关闭并清理日志）                                                                      |
| `40054005` / `40034105`                                | `40054005` 为同 `msg_id + msg_seq` 去重（幂等重试遇此码视为首条已投递）；`40034105` 为群主未开启主动发言权限，应保持 `sendMode: passive-only`                                    |

优雅停止：按 `Ctrl+C`（或 `SIGINT` / `SIGTERM`）会停止新事件、收尾在途任务、关停心跳与 WebSocket、关闭 SQLite 并释放目录锁（连按两次强制退出）。

### 1.4 开启发送前的安全与合规红线

- **双重硬锁与只读实际范围**：`qqbot.allowSend` 默认 `false` 时，入口与底层 HTTP 门闩均禁止 `/messages` 与 `/files` 请求；但入站消息仍会写入本地 SQLite（`ir1s.db`），也会按默认配置下载群图片并调用配置的大模型（对话推理与视觉识图），仅拦截出站发送。
- **开启前提**：必须同时满足显式配置 `qqbot.allowSend: true` 且 `groups.allowlist` 非空，启动日志会打出醒目横幅标明可发送模式。
- **首次真实发送须由用户逐项同意**：向任何真实 QQ 群开启发送或执行真实发送验证（见 [`docs/qqbot-adapter-design.md`](docs/qqbot-adapter-design.md) 第 G 节）前，第一次真实发送必须由用户逐项同意，不可由脚本或代理代发。
- **已知协议局限**：在 `1<<25` 订阅下官方网关不推送撤回事件（`observableEvents.messageRecalled: false`），因此基于撤回的取消/重规划不会触发；无数字 QQ 号；入站图片 URL 含时效 `rkey`。
- **AIGC 合规责任**：涉及大模型国内备案、向用户告知以及内容过滤等要求，请部署与运营方在启用前自行对照平台**最新**服务协议、运营规范及相关法律法规核对并承担全部责任（本项目文档不宣称已核实当前法规状态）。

## 2. 配置分层、环境变量与多实例运行

### 2.1 加载顺序与默认数据目录

1. **加载层级**：内置保守默认值 → 配置文件 → `IR1S_*` 环境变量覆盖。仅包含 `llm` 段的最小配置即可加载成功。
2. **配置文件发现**：
   - `--bot <目录>` 模式：严格隔离在 `<bot目录>` 内，按 `config.local.yaml` → `config.yaml` 查找，**忽略 `IR1S_CONFIG` 与当前工作目录配置**；配置中的相对路径（`store.dataDir`、`persona.file`、`qqbot.secretFile`、`search.secretFile`）均以 bot 目录为基准（通过环境变量传入的路径以当前工作目录为基准）。
   - `-c / --config` 模式：显式读取指定文件；两者均未传时依次检查 `IR1S_CONFIG`、当前目录 `config.local.yaml`、`config.yaml`。
3. **默认 `store.dataDir`**：
   - `--bot <目录>` 模式默认为 `<bot目录>/data`；
   - 非 `--bot` 模式默认为 `%APPDATA%\ir1s`（Windows）、`~/Library/Application Support/ir1s`（macOS）、`$XDG_DATA_HOME/ir1s` 或 `~/.local/share/ir1s`（Linux）。

### 2.2 多 bot 目录与多进程隔离

多实例采用**多进程隔离架构**：每个 bot 拥有独立目录（`config.yaml` / `config.local.yaml`、`persona.md`、`extensions.yaml`、`data/`、`secrets/`），互不共享 SQLite 数据库、预算账本、媒体缓存或扩展授权记录。

```bash
ir1s init-bot ./bots/bot-a
ir1s init-bot ./bots/bot-b
# 分别编辑配置与写入密钥后，在两个独立终端启动：
ir1s run --bot ./bots/bot-a --verbose
ir1s run --bot ./bots/bot-b --verbose
```

- **独占锁与本地磁盘要求（重要）**：同一 `dataDir` 同一时间仅允许一个运行进程持有独占文件锁（启动可自动接管残留陈旧锁）。SQLite 与独占锁要求 `data/` 位于**本地磁盘文件系统**（NTFS / APFS / ext4），**不支持 SMB / NFS / NAS 等网络共享盘**。

### 2.3 LLM 提供方、槽位与环境变量覆盖

- **提供方与槽位**：`llm.providers` 支持 `openai`（兼容接口）与 `anthropic`；`llm.slots` 中 `chat` 与 `vision` 必填，`gate`、`translate`、`memory`、`embedding` 可选。
- **协议与兼容参数**：`protocolMode` 可在 provider 或单槽位设为 `tools`（默认，仅接受单个 `send_messages` 或 `stay_silent` 工具调用）或 `json`（单对象含 `action`），可通过 `scripts/probe-protocol.ts` 探测端点适配情况。对接 OpenAI `o` 系列等模型时，可在 provider 或槽位设置 `maxTokensParam: max_completion_tokens` 与 `instructionRole: developer`（默认 `max_tokens` 与 `system`）。
- **常用 `IR1S_*` 环境变量**：如 `IR1S_CONFIG`、`IR1S_ADAPTER`、`IR1S_DATA_DIR`、`IR1S_GROUPS_ALLOWLIST`（逗号分隔）、`IR1S_PERSONA_FILE`、`IR1S_BEHAVIOR_ACTIVITY`、`IR1S_BUDGET_DAILY_TOKENS`、`IR1S_BUDGET_PER_GROUP_DAILY_TOKENS`、`IR1S_SEND_SAFE_MODE`、`IR1S_LOG_LEVEL`、`IR1S_LOG_FORMAT`、`IR1S_LOG_TIMESTAMP`、`IR1S_TOOLS_ENABLED`、`IR1S_LLM_<SLOT>_PROVIDER|MODEL`、`IR1S_LLM_PROVIDER_<NAME>_API_KEY|BASE_URL|PROTOCOL_MODE`、`IR1S_QQBOT_*`、`IR1S_MEDIA_*`、`IR1S_STICKERS_*`，完整清单见 [`config.example.yaml`](config.example.yaml)。

## 3. 对话内核、预算账本与发送调度

### 3.1 发言门控（零 LLM 成本）

- **身份与过滤**：先按稳定 `userId` 过滤自身、黑名单 `behavior.blacklistUserIds`、已知机器人 `behavior.knownBotIds` 与平台 `sender.isBot`。`behavior.allowReplyToBots` 默认 `true`，即使开启也仅回应其他机器人的 `@`/引用，绝不对机器人自发插话；关闭则完全忽略机器人消息。
- **点名与闲聊窗口**：
  - 结构化 `@机器人` 或引用机器人消息为强信号，`mentionDebounceMs`（默认 800ms，上限 2000ms）内合并同用户连续请求并提前收窗；显式别名 `behavior.aliases` 仅作为概率增量弱信号（`weakAliasBoost`）。
  - 普通闲聊走带最晚截止时间的防抖合并窗口（每窗口只抽样一次），按活跃度档位 `quiet` / `normal` / `lively` 的参数（`baseProbability`、`debounceMs`、`maxCoalesceMs`）抽样；刚发言后进入冷却期衰减（`cooldownMs`、`cooldownProbabilityFactor`），并受 `repeatWindowMs` / `repeatThreshold` 短时复读抑制与可选 `speakerReplyLoopBreaker` 熔断限制。
- **点名配额**：在调用模型前扣取滑动窗口额度——真人点名 `mentionQuota` 默认 60/人/分、1800/群/分、24000/全局/分；机器人点名 `botMentionQuota` 默认减半（30/机器人/分、900/群/分、12000/全局/分），均不支持用 `0` 关闭。
- **活跃度校准**：可运行 `npx tsx scripts/calibrate-gate.ts` 对照 1 小时固定 `sim` 剧本指标微调 `behavior.tiers.*`，再用 `sim --llm --script examples/sim-eval.jsonl --verbose` 实测效果。

### 3.2 群会话状态机、应答与拟人化

- **单写者状态机**：每群独立串行队列，状态流转 `idle → debouncing → thinking → typing → cooldown → idle`。
- **重规划与失效**：在思考或打字期间到达新消息达到 `replanNewMessageThreshold`（默认 3），或上下文已读消息发生撤回/编辑（`contextInvalidationAction: replan | discard`）时，最多触发 **1 次**重规划（保留已发出段，剩余丢弃）；若 `qqbot` 被动回复剩余次数不足则不重规划。
- **协议模式与受限重试**：`tools` 模式下被点名时若首次返回格式类失败，可在同回合预算内最多重试 1 次纠正提示；仅当 `behavior.retryJsonFallbackOnParseError: true` 且首次为 `parse_error` 时允许切到 `json` 模式回退。
- **拟人化输出**：`humanize.*` 按中文标点与长度边界断句（不拆短句、代码块、列表），计算首条/后续与纯图延迟，按概率决定是否附带引用与 `@`（执行层禁止 `@全体`），并与最近机器人发言做字符 n-gram 去重（默认 `dedupRecentCount: 6`、`dedupSimilarityThreshold: 0.78`）。

### 3.3 预算账本（`BudgetLedger`）

- **上下文裁剪**：为输出 `maxOutputTokens` 预留空间并保证至少 512 token 输入空间；若系统提示与触发消息仍超窗则显式返回降级信号，不静默丢弃触发消息。
- **悲观预留与超支上界**：每次网络尝试前按 `ceil(估算输入 * inputReserveMultiplier) + maxOutputTokens`（默认系数 `1.25`）预留，响应后按真实 `usage` 结算；若响应缺 `usage` 或超时则按不少于预留值结算。因此**单日最大超支上界严格受限于并发在途请求尚未结算前的正向估算误差之和（`Σ max(0, actual - reserved)`）**。
- **额度与降级**：全局每日上限 `budget.dailyTokens`（默认 `5000000`），其中 `reservedForMentionsRatio`（默认 `0.2`）保留给被动点名；可选 `budget.perGroupDailyTokens`（默认 `null` 不限，禁止填 `0`）。耗尽后按 `degradeAction`（`silent` / `fixed_reply`，带每群冷却）降级；按 `dayResetOffsetMinutes`（默认 480 即 UTC+8）换日，进程重启时自动结算超过 `staleReservationMs` 的陈旧预留。

### 3.4 三层发送调度器（`SendScheduler`）

- **全局与速率限流**：账号级 `send.accountPerMinute`（默认 `12`，`safeMode: true` 时默认按 40% 折算或取 `safeModeAccountPerMinute`）、单群级 `send.groupPerMinute`（默认 `4`）、全局每日发送条数硬上限 `send.dailyMaxMessages`（默认 `4096`，最大 `65536`，跨重启持久化并在到达后停止调模型与发送）。收到限频触发 `pauseOnRateLimitMs`（默认 60s）暂停并丢弃过期计划。
- **QQ Bot 凭证与幂等**：`passive-only` 模式下严格绑定本轮触发消息 `msg_id`（60 分钟官方窗口按 59 分钟缓冲、保守默认 `maxPassiveRepliesPerMsg: 5`，绝不跨消息借用），同段重试复用同一 `(msg_id, msg_seq)`（遇 `40054005` 视为首条已投递）。主动消息（`sendMode: free`）默认限频 `proactiveAccountPerMinute: 20`、`proactiveGroupPerMinute: 10`，可选 `proactivePerGroupDaily`（默认 `null`）。

## 4. 媒体管线、视觉识图与表情包库

### 4.1 入站图片安全下载与视觉描述

- **异步立即下载**：`media.enabled` 默认 `true`（严格只读试跑也会下载，以防约 1 小时有效的 `rkey` 链接失效）。强制 HTTPS 与域名白名单（`media.allowedHosts`，默认覆盖 QQ 媒体域名），禁止内网/回环 IP、DNS 重绑定与越界重定向（`maxRedirects: 3`）。本地缓存在 `dataDir/media`，按 `maxTotalBytes`（默认 512 MiB）与 `retentionDays`（默认 7 天）自动清理最旧文件。
- **视觉描述**：`media.vision.enabled` 默认 `true`；动图自动抽取首帧后校验 `maxImageBytes`（默认 5 MiB），送 `llm.slots.vision` 生成简短中文描述（默认上限 80 字符并清洗注入边界符），结果按内容哈希缓存，不重复计费；识图消耗记入全局每日预算（不占点名预留）；回复前最多等待 `waitOnReplyMs`（默认 2500ms），超时先以占位符进入上下文。

### 4.2 表情包库（`stickers.*`）

- **默认关闭**：`stickers.enabled` 与 `stickers.send.enabled` 默认均为 `false`，需在配置显式开启收集与发送。
- **独立存储与淘汰**：存放在 `dataDir/stickers/`，不受 `media` 7 天 / 512 MiB 清理影响；受全局 `maxCount`（默认 500）与 `maxTotalBytes`（默认 256 MiB）上限控制，满库后按策略淘汰。
- **收录规则**：平台贴纸段与 GIF 直接收录，静态非平台图默认需出现于至少 `minAppearancesForStatic`（默认 2）条不同消息；默认 `collectFromBots: false` 不收机器人所发图片（若平台未标记群内其他机器人，务必把其稳定 `userId` 填入 `behavior.knownBotIds`）。
- **挑选与发送**：`scope` 支持 `group`（仅本群出现过的，默认）或 `global`；受 `cooldownMs`、`recentPenaltyWindowMs` 与每群发送冷却 `stickers.send.cooldownMs` 约束；`stickers.send.allowGif` 默认 `true`，WebP 一律不发。可通过 `ir1s stickers list` / `remove` 管理与拉黑墓碑（两条子命令均会获取 `dataDir` 独占锁并按需建库或迁移表结构，须先停 bot）。

## 5. 内置工具与第三方 MCP 扩展

### 5.1 触发约束与安全清洗

- **生效条件**：`tools.enabled: true`（默认 `false`，关闭时完全不读 `extensions.yaml`）、必须以 `ir1s run --bot <目录>` 启动、且仅在 `tools` 协议模式下可用（`json` 模式与回退轮不开放）。
- **回合与全局限额**：默认仅被点名或引用回合开放（`allowOnProactive: false`）；`maxRounds: 2`、`maxCallsPerRound: 2`、`dailyMaxCalls: 200`；单工具宿上限额（`timeoutMs: 8000`、`maxResultBytes: 4096`、`maxCallsPerMinute: 6`）只可收紧不可放宽。
- **审计与不可信隔离**：工具结果按 UTF-8 安全截断、清除控制符与已知密钥（`scrubSecrets`），用 `<untrusted_data>` 包装回传模型；工具无权直接向群发消息。每次调用写一行摘要到 `<dataDir>/tool-audit.jsonl`（不含参数原文、结果正文或密钥）。

### 5.2 内置工具（`translate` / `web-search`）

内置工具随主程序发布，无需 `ext approve`，只需在 `tools.enabled: true` 时写入 bot 目录的 `extensions.yaml`（`source: builtin`、`groups` 必填）：

```yaml
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: web-search
    source: builtin
    groups:
      - 'YOUR_GROUP_OPENID'
```

- **`translate`**：可选 `llm.slots.translate`（省略则复用 `chat` 槽位客户端，单次输出上限 `min(槽位上限, 2048)`），每次调用均走 `BudgetLedger` 预留与结算。
- **`web_search`**：还需在 `config.*.yaml` 中配置 `search:` 节（`provider: tavily | deepseek`、`secretEnv` 与 `secretFile` 互斥，建议先运行 `ir1s set-secret search.secret --bot ./bots/my-qqbot` 写入）。`dailyMaxCalls`（默认 50）**仅保存在进程内存中，重启清零**；`deepseek` 搜索同时计入 `BudgetLedger`。**隐私提醒**：搜索词由模型根据群聊内容生成并发送给第三方搜索服务，搜索与翻译结果均按不可信数据处理。

```yaml
# config.local.yaml（位于 bot 目录内）
search:
  provider: tavily # tavily | deepseek
  secretFile: ./secrets/search.secret # 相对于该 bot 目录（支持 ~ 展开），或改用 secretEnv
  dailyMaxCalls: 50
  maxResults: 5
```

### 5.3 第三方 MCP 扩展

详细设计与实现边界见 [`docs/m4-tools-design.md`](docs/m4-tools-design.md)。核心机制如下：

- **清单与数据库授权**：扩展目录中的 `manifest.json` 经严格 Schema 校验后生成规范 JSON 的 SHA-256 哈希；通过 `ir1s ext approve` 将 `(extension_id, manifest_hash)` 写入 `ir1s.db` 的 `extension_approvals` 表（绝不写入 YAML），清单任何语义变更即自动失效需重新确认（**已知限制**：哈希仅覆盖 `manifest.json`，不覆盖代码文件）。
- **进程生命周期与最小环境**：懒启动 stdio MCP 子进程，空闲 60 秒自动关闭，崩溃/超时退避；启动时不继承宿主环境变量，剔除 `NODE_OPTIONS`、`IR1S_*` 与宿主密钥环境变量（MCP SDK 会补入基本运行变量）。
- **权限加固与已知边界**：
  - `runtime.kind: node`：在 Node 26+ 以 `--permission` 启动，限定 `--allow-fs-read` 到扩展目录与 `<dataDir>/extensions/<id>/work`，仅当声明 `fsWrite: true` 时给 `--allow-fs-write=<work>`，仅声明了域名且 Node ≥ 26 时给 `--allow-net`（Node 24 上无法强制限网，`ext approve` 会警告），启动前先做越界软链接扫描（不检查硬链接）。
  - `runtime.kind: process`：**没有任何沙箱**，以运行机器人进程相同的系统用户权限启动，请务必在批准前人工审计源码与依赖。

## 6. 群聊记忆与隐私过滤

详细设计见 [`docs/m4-memory-design.md`](docs/m4-memory-design.md)。

- **开关默认全关**：`memory.enabled: false`、成员备注 `memory.profiles.enabled: false`，最小配置可省略整节 `memory:`。仅在 `memory.enabled: true` 时启用后台总结任务与全部 5 条群内记忆命令（关闭时 `/memory`、`/forget group`、`/memory me`、`/forget me`、`/remember me` 不会被拦截，仍作为普通群聊消息入库并进入发言门控）。
- **配置示例**：

  ```yaml
  memory:
    enabled: true # 总开关（默认 false）
    privacyFilter: true # 宿主隐私过滤（默认开启）：丢弃含手机号/6 位以上数字串/邮箱/链接/微信号等内容的摘要与备注
    summary:
      minNewMessages: 60
      minIntervalMinutes: 30
      maxChars: 600
    profiles:
      enabled: false # 成员备注，单独开关（默认 false）
      maxCharsPerMember: 300
      maxMembersInjected: 6
      expireDays: 60
    hourlyMaxTokens: 20000
    maxJobInputTokens: 6000

  llm:
    slots:
      # 可选；省略则复用 chat 槽位，单次最大输出不超过 1024。provider 须已在 llm.providers 中定义
      memory: { provider: cheap, model: cheap-model }
  ```

- **严格隔离与预算闸门**：按 `(platform, group_id)` 隔离，不跨群；默认新增 60 条消息且距上次任务 30 分钟触发，单并发，每次调用用临时编号替代真实用户 ID；可选 `llm.slots.memory`（缺省复用 `chat`，单次输出不超过 1024），受全局每日预算与持久化每小时上限 `hourlyMaxTokens`（默认 `20000`）双重控制，超时或失败仅退避不阻塞群聊。
- **提示注入与宿主隐私过滤**：记忆仅追加在用户侧回合元数据块的 `<untrusted_data>` 中，绝不进系统提示词。`memory.privacyFilter` 默认 `true`，在宿主侧经 NFKC 与去隐形/控制符后，对**群摘要与成员备注**同步过滤手机号、6 位及以上数字串、邮箱、链接、`@` 及微信号等联系方式；摘要命中整批丢弃，备注命中单条丢弃。
- **隐私边界与过期**：规则过滤与提示词约束只是降低风险，**不是绝对隐私保证**；备注在成员超过 `expireDays`（默认 60 天，支持 7..365）未发言后清理；`/forget me` 仅删除并退出成员备注，该成员之后的发言仍可能以匿名身份参与群摘要；`memory forget` / `/forget group` 会设置摘要清空水位防旧消息重摘复活。

## 7. 消息原文保留、离线预览与手动清理

`messages` 表默认长期保留入站与发出的全部聊天原文，**系统不会自动清理**。需要缩减旧记录时，先停止所有占用该数据库的进程并**备份已正常关闭的数据库**，再使用 `ir1s db` 命令：

1. **离线统计预览**：`ir1s db preview --db ./bots/bot-a/data/ir1s.db --days 30` 按消息时间戳（严格早于 `days * 24h` 前，含撤回与占位行）统计总行数与待删行数，只读无锁且只打印数字。
2. **手动交互清理**：`ir1s db prune --db ./bots/bot-a/data/ir1s.db --days 30` 获取 `dataDir` 独占锁并在交互 TTY 确认 `DELETE <六位数字>`（不接受 `--yes` 或管道），要求数据库已正常关闭（无 `-wal` / `-shm` / `-journal` 旁文件）且结构版本为 `15`（旧库请先用本版本正常启停迁移后再清理）。
3. **影响与保留项**：删除操作**不可撤销**，会同步移除 `messages_fts` 全文索引项与 `message_media` 关联，并把被删消息的最后活动时间记入已有备注的 `pruned_last_activity_at` 以保证备注过期判断准确；**不会**删除已有群摘要、成员备注、退出记录与 `media` 缓存文件，也**不会**压缩数据库文件或擦除备份；删除后旧消息引用会失效，且若平台重放旧事件，已删消息可能重新入库。

## 8. 已暂停的 LLBot / OneBot 只读工具

`LLBot` / `OneBot 11` 相关研发与实测已**无限期暂停**，`ir1s run` 不再支持该路线；仓库仅保留前期已完成的只读原始帧采集工具（`ir1s capture`）与匿名化/泄露扫描工具（`ir1s capture-anon`），具体参数、默认上限与脱敏警告请参阅 [COMMAND.md 的附录 A](COMMAND.md#附录-a已暂停的-capture-与-capture-anon)。
