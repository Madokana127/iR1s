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
  allowAllGroups: false # 仅官方 QQ Bot 可显式设 true 动态接纳网关已见群（与非空 groups.allowlist 互斥）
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
- **开启前提**：必须同时满足显式配置 `qqbot.allowSend: true` 且（`groups.allowlist` 非空，或显式开启与非空 `groups.allowlist` 互斥的 `qqbot.allowAllGroups: true`），启动日志会打出醒目横幅标明可发送模式。全群模式下仍仅接纳 QQ 网关已见且有效的真实群事件，不可向未见群号发送，收到退群/移除事件即停止发送。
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

- **身份与过滤**：先按稳定 `userId` 过滤自身、黑名单 `behavior.blacklistUserIds`、已知机器人 `behavior.knownBotIds` 与平台 `sender.isBot`。`behavior.allowReplyToBots` 默认 `true`，即使开启也仅回应其他机器人的 `@`/引用，绝不对机器人自发插话；关闭则完全忽略机器人消息。机器人发送者（平台 `sender.isBot` 或 `behavior.knownBotIds`）、机器人自身与历史回填的管理指令形消息在入库后由确定性管理指令入口按 `admin_command_handled` 拒绝（不执行、不回复、不回落门控或模型，重复投递同样不执行不回复），其历史以 `(机器人)` 标签保留在后续上下文且不作为触发。
- **点名与闲聊窗口**：
  - 结构化 `@机器人` 或引用机器人消息为强信号，`mentionDebounceMs`（默认 800ms，上限 2000ms）内合并同用户连续请求并提前收窗；显式别名 `behavior.aliases` 会自动合并人设名称/有效文件名（仅对自动人设与文件名排除 `AI`/`助手`/`persona` 等通用占位名）及已核实的 QQ 实际显示名/群名片（即便是 `AI`/`助手` 等也可正常匹配），按大小写无关且词边界安全规则命中后作为明显提升的概率弱信号（`weakAliasBoost`，默认 `0.4`）。
  - 普通闲聊走带最晚截止时间的防抖合并窗口（每窗口只抽样一次），默认基础发言概率为 `quiet: 0.015`、`normal: 0.14`、`lively: 0.28`；窗口结束时若仍存在未被人回答的普通人类问题（非 `quiet` 档），可叠加 `unansweredQuestionBoost`（默认 `0.3`）。`gate` 与 `session` 共用问题回应状态判定，纯表情、纯笑声、明确 `@` 或引用第三人等非回答不会取消原问题加权或误判为已回应，引用提问者且给出有效内容仍计为回答。刚发言后进入冷却期衰减（`cooldownMs`、`cooldownProbabilityFactor`），并受 `repeatWindowMs` / `repeatThreshold` 短时复读抑制与可选 `speakerReplyLoopBreaker` 熔断限制。
  - **接话二次留存采样**：对于无点名、无弱别名、且无未回答问题的高优信号时仅由接话触发的回复，会在已有模型回合中鼓励模型主动标注 `intent`，并按 `behavior.postResponseIntentRetention`（默认 `correction: 1`、`supplement: 0.7`、`agreement: 0.3`）做零额外模型开销的二次保留采样；接话回合若缺失或返回未知 `intent` 默认按最低 `agreement` 档采样，普通非接话、被点名、弱别名呼唤与未回答问题均不做二次抑制。
  - **M7-1 对话延续与 M7-2 语义参与判断（默认均关闭）**：`behavior.conversationContinuation`（默认 `enabled: false`）记录本群机器人已确认发出的未答问话与目标成员，`reply_to_thread_anchor` / `alias_with_open_question` 等强证据直接进入应答并豁免闲聊采样与冷却；`behavior.semanticJudgment`（默认 `enabled: false`）在关闭时零额外调用，开启后仍保留 `@机器人`/引用与强接续的原有快行通道，仅对弱候选、歧义别名/代词提及或近期谈论/质疑场景按同群窗口合并做至多 1 次无工具、仅含局部代号（`self`/`u1`/`m1`）与有界同群上下文的判断（优先调用 `llm.slots.gate`，缺省回退 `chat`，计入非点名预算与每群每分钟调用上限 `maxCallsPerMinute`）。仅当结构化输出同时满足对象为 `me`、证据 `strong`、非 `@其他成员`/`@全体`/纯转述且未超时/未撤回时进入正常 `Responder` 决策（不把置信度作随机概率、不伪造 `@`、不绕过硬保护或模型主动沉默）；`wait`/`observe`/`silent`、超时、预算不足或非法输出均降级不额外发言，且新到达的明确点名可立即抢占进行中的判断，不记录原文。
  - **M7-3 动态接话时机与发送前复判（默认关闭）**：`behavior.dynamicTiming`（默认 `enabled: false`）需显式开启，最小配置保持既有默认策略不变。开启后按话题隔离维护合并窗口，区分点名（`directMentionWaitMs`）、追问（`followUpWaitMs`）、同人碎片（`fragmentWaitMs`）、普通问题（`questionWaitMs`）与旁听（`ambientWaitMs`）调整等待，并处理语义判断返回的 `wait`（受 `semanticWaitMs` 与 `maxSemanticWaitsPerTopic` 约束）；所有合并与等待严格以该话题**首次候选时间 + `maxTopicCoalesceMs`** 为硬截止，无关话题消息不抢占、不延长原话题窗口或进行中的判断/回合，同一机会（含已回答、结束、观察与多段碎片）不重复回复。生成中、打字等待与发送调度器排队期间（消费额度与调用适配器之前）会再察看同话题新消息：若已解答、话题结束、观察或触发词被撤回/停机则撤销旧回复；若确需补充或有据纠错且未用尽次数，可复用最多 1 次重规划（`replanCount <= 1`）并结合提示词标注 `intent`；启用 `preSendUseSemanticJudge` 且 `semanticJudgment` 就绪时与门控共用每群 `maxCallsPerMinute`、局部代号与非点名预算复判，非点名回合遇到可能改变答案的同话题/无引用新证据且复判超时/限流/预算耗尽未能确认时按保守安全失败撤销旧回复（不误标为已检查），确定异话题与关闭态不拦截无关闲聊，不突破限流、预算、群隔离、平台许可、`mentionQuota` 或模型沉默权。
  - **M7-4 人格参与与插话价值排序（默认关闭）**：`behavior.personaParticipation`（默认 `enabled: false`）仅作用于可选闲聊的概率参与，不改变点名/引用、强接续、语义参与判断、发送前复判、事实判断、预算/限流/白名单/黑名单/复读抑制等硬保护，也不把人格当权限或豁免任何发送许可。开启后按人设文件 `## 兴趣`（别名 `## 爱好` / `## interests`）中的关键词组匹配当前触发消息，每个命中兴趣按 `interestBoost` 提升概率倍率并受 `maxInterestMultiplier` 封顶（不写死任何人设名称或话题）；同时统计 `speechShareWindowMs` 内机器人近期发言占（机器人 + 真人）消息的比例，超过 `speechShareThreshold` 后线性衰减至最低 `minSpeechShareFactor`，用于抑制连续刷屏抢话。开启态下每个可选机会仍只抽取一次随机数：门控抽中的随机值归一化为条件均匀值 `optionalParticipationRoll`，接话回合的 `postResponseIntentRetention`（`correction: 1 > supplement: 0.7 > agreement: 0.3`，缺失/未知意图按最低 `agreement` 档）直接复用该值判定，不再二次抽样；模型返回 `stay_silent` 或空回复时始终保留模型沉默，直接点名也只进入模型决策而非强制发送。关闭态保持原有独立采样与既有行为不变，本阶段不做 M7-5 影子回放或统计。
- **点名配额**：在调用模型前扣取滑动窗口额度——真人点名 `mentionQuota` 默认 60/人/分、1800/群/分、24000/全局/分；机器人点名 `botMentionQuota` 默认减半（30/机器人/分、900/群/分、12000/全局/分），均不支持用 `0` 关闭。
- **活跃度校准**：可运行 `npx tsx scripts/calibrate-gate.ts` 对照 1 小时固定 `sim` 剧本指标微调 `behavior.tiers.*`，再用 `sim --llm --script examples/sim-eval.jsonl --verbose` 实测效果。

### 3.2 群会话状态机、应答与拟人化

- **单写者状态机**：每群独立串行队列，状态流转 `idle → debouncing → thinking → typing → cooldown → idle`。
- **重规划与失效**：在思考或打字期间到达新消息达到 `replanNewMessageThreshold`（默认 3），或上下文已读消息发生撤回/编辑（`contextInvalidationAction: replan | discard`）时，最多触发 **1 次**重规划（保留已发出段，剩余丢弃）；若 `qqbot` 被动回复剩余次数不足则不重规划。
- **协议模式与受限重试**：`tools` 与 `json` 模式均严格保留结构校验（不把普通正文兜底发群，也不猜测动作；人设仅决定消息正文）。被点名时若首次返回格式类失败，可在同回合预算内最多重试 1 次纠正提示；仅当 `behavior.retryJsonFallbackOnParseError: true` 且被点名首次为 `parse_error` 时允许切到 `json` 模式回退。非点名主动回合默认不重试（`behavior.retryProactivePlainText: false`），开启后仅对非点名 `plain_text_ignored` 在同协议下最多纠正 1 次且不重放信息类工具；`stay_silent` 与独立 `[SILENT]` 等显式沉默标记不触发额外发言或重试。
- **拟人化输出**：`humanize.*` 按中文标点与长度边界断句（不拆短句、代码块、列表；首条若带有经校验的显式结构化 `@` 则不被随机丢弃、不被自动改写成错引、也不会因按句末标点拆段破坏 `@目标 指令`；受邀互动指令通过显式 `interaction: true` 标记严格约束并透传至适配器，目标缺失或未核实时整条拒绝，绝不剥离 `@` 后落地成裸命令；普通回复仍保留丢弃无效非 `@all` 的 `@` 并保留正文的行为），计算首条/后续与纯图延迟，未显式指定 `@` 时按概率决定是否附带引用与 `@`（执行层始终校验成员与权限并禁止 `@全体` 含新 Markdown 全体标签），并与最近机器人发言做字符 n-gram 去重（默认 `dedupRecentCount: 6`、`dedupSimilarityThreshold: 0.78`）。在官方 QQ Bot 适配器出站与回复校验层：当模型以 `atUserId` 显式指向已知其他机器人（非本轮触发者，来自结构化 `isBot`/`mention.bot` 或 `knownBotIds`）却漏填或设为 `interaction: false` 时，在剥离非法 `@` 等任何降级之前直接拒绝本轮发送（不推断意愿、不自动升级、不按关键词猜测），不影响普通人聊天、触发者普通回应、有效 `interaction: true` 与 `sim` 等；普通文本（`msg_type=0`）绝不输出原始 ID 或 `<@...>` 控制标签（能对应目标时优先走原生 `message_reference` 引用，否则仅在有可靠昵称时降级纯文本 `@昵称`，无可靠昵称则省略，并兜底清理回显/畸形/跨段拼接与已知 32 位十六进制 OpenID 含连写变体，同时不误删无关 40 位哈希）；仅携带 `interaction: true` 且严格核验同群实时有效真实 `member_openid`（不用 `author.id` 兜底）的定向互动可构造官方 `msg_type=2` Markdown 提及（`markdown.content` 含 `<qqbot-at-user id="member_openid" />`，无顶层 `content`，禁止自由 Markdown/标签/链接注入；平台拒绝或无法核验时明确失败，不降级普通文本重试）。**官方 QQ Bot 下 `msg_type=2` 真实平台权限与客户端 `<qqbot-at-user>` 渲染效果当前尚未实测**；`sim` 模拟器行为不受影响。

### 3.3 预算账本（`BudgetLedger`）

- **上下文裁剪**：为输出 `maxOutputTokens` 预留空间并保证至少 512 token 输入空间；若系统提示与触发消息仍超窗则显式返回降级信号，不静默丢弃触发消息。
- **悲观预留与超支上界**：每次网络尝试前按 `ceil(估算输入 * inputReserveMultiplier) + maxOutputTokens`（默认系数 `1.25`）预留，响应后按真实 `usage` 结算；若响应缺 `usage` 或超时则按不少于预留值结算。因此**单日最大超支上界严格受限于并发在途请求尚未结算前的正向估算误差之和（`Σ max(0, actual - reserved)`）**。
- **额度与降级**：全局每日上限 `budget.dailyTokens`（默认 `5000000`），其中 `reservedForMentionsRatio`（默认 `0.2`）保留给被动点名；可选 `budget.perGroupDailyTokens`（默认 `null` 不限，禁止填 `0`）。耗尽后按 `degradeAction`（`silent` / `fixed_reply`，带每群冷却）降级；按 `dayResetOffsetMinutes`（默认 480 即 UTC+8）换日，进程重启时自动结算超过 `staleReservationMs` 的陈旧预留。

### 3.4 三层发送调度器（`SendScheduler`）

- **全局与速率限流**：账号级 `send.accountPerMinute`（默认 `12`，`safeMode: true` 时默认按 40% 折算或取 `safeModeAccountPerMinute`）、单群级 `send.groupPerMinute`（默认 `4`）、全局每日发送条数硬上限 `send.dailyMaxMessages`（默认 `4096`，最大 `65536`，跨重启持久化并在到达后停止调模型与发送）。收到限频触发 `pauseOnRateLimitMs`（默认 60s）暂停并丢弃过期计划。
- **QQ Bot 凭证与幂等**：`passive-only` 模式下严格绑定本轮触发消息 `msg_id`（60 分钟官方窗口按 59 分钟缓冲、保守默认 `maxPassiveRepliesPerMsg: 5`，绝不跨消息借用），同段重试复用同一 `(msg_id, msg_seq)`（遇 `40054005` 视为首条已投递）。主动消息（`sendMode: free`）默认限频 `proactiveAccountPerMinute: 20`、`proactiveGroupPerMinute: 10`，可选 `proactivePerGroupDaily`（默认 `null`）。

### 3.5 人格热更新、版本、会话重置、话题上下文筛选与跨层边界（M8-1 至 M8-5）

- **热更新范围**：仅监听现有 `config.persona.file` 已解析的单一路径（含 `--bot` 目录与环境变量解析结果），不自动查找 `SOUL.md` 或其它文件。内置默认人格、显式注入的 persona（不读取文件且不热更新）、`--bot` / `simBotNickname` 显示名覆盖与既有启动校验均保持不变；启动时显式指定的文件缺失或无效仍会拒绝启动。
- **生效时机与隔离**：文件保存后在首个新入站消息进入门控、会话或影子观察前重新校验，`sim` 适配器也在解析 `@` 输入前同步；新回合使用最新有效快照，无需重启、不增加模型请求，也不重置会话状态、历史、配额、预算、白名单、权限或活跃度策略。切换前已开始的在途回合及其重规划固定使用该回合开始时的快照（含系统提示、人格版本与持久化发送者昵称）；切换后的新回合、自动别名、`sim` 显示名与解析、人格兴趣和影子候选（含 `enableShadowComparison` 重建）同步到新快照。
- **SOUL.md 兼容**：仅当显式配置路径的文件名为 `SOUL.md`（大小写不敏感）时启用。优先按结构化 Markdown 解析（`# 名字` / `## 名字`、`## 性格`、`## 说话风格`、`## 兴趣` 等）；若为自由 Markdown，则以首个 H1 为名字（`SOUL`、`soul.md` 或通用占位名回退为默认名）、正文为性格、风格沿用默认。解析前剥离 BOM、前导 YAML frontmatter 与 HTML 注释，剩余内容必须包含实际文字正文；空文件、仅标题/注释/frontmatter，或包含已识别结构化字段标题但缺少必需正文/名字的损坏结构均视为失败。`SOUL` / `soul.md` 永远不会成为自动别名或称呼。
- **稳定版本与容错**：有效人格版本是对 `name`、`personality`、`style`、`examples`、`taboos`、`interests` 规范化 JSON 计算的 `sha256:<hex>`，不含来源路径，可在重启后比较；有效内容未变时不换版且保持加载时刻不变，有效内容变更时更新版本与加载时刻。坏文件、缺失或校验失败保留上一次有效快照，文件恢复有效后自动加载；并发刷新串行执行，较旧的读取不会覆盖较新的读取结果。运行时可读取 `persona`、`personaVersion`、`personaLoadedAt` 与 `getPersonaSnapshot()`。管理员 `/reload` 与自动刷新失败时均记录一条 `warn` 级诊断日志，只包含文件不存在、无权限、解析或校验失败或其他等错误类别（不含人格正文、文件路径或异常原文），自动刷新按错误类别去重并在恢复成功后允许再次记录；管理员 `/reload` 失败每次记录，不受自动刷新去重限制。
- **按人格版本隔离旧版自发言（M8-2）**：数据库迁移至 `v16`，在 `messages` 表新增可空列 `persona_version`，仅记录机器人自发言（`is_self = 1`，含常规发送、迟到确认、内存后备及管理员回复）的回合捕获版本；非自发言不可写入该列，v15 及更早旧库升级后既有行保持 `NULL` 且不做伪造回填，库内原始消息与引用关系完整保留。在构造送入模型（应答器、格式重试、`SemanticJudge`、`PreSendJudge`）的 `<chat_log>` 时，与当前回合版本一致的自发言继续以当前「你」/ `self(你/机器人)` 显示原话与引用预览；版本不同的旧版自发言以及无版本（`NULL` / 缺失）遗留自发言均改为中性历史标识（`[历史机器人]` / `历史机器人`）与占位正文（`[历史机器人发言已省略]`），被群友显式引用时保留目标序号与指向但引用预览同样替换为 `历史机器人发言已省略`（已撤回消息保持 `[消息已撤回]`）。该隔离仅作用于模型输入层，不增加模型调用，不影响群友消息、长期记忆、发送保护、预算与权限。
- **单群 `/new` 短期会话重置（M8-3）**：数据库迁移至 `v17`，新增独立表 `group_session_generations`、`group_session_resets` 并在 `messages` 新增 `session_generation`（默认 `0`，既有行保持 `0`），持久化单群代次且不被 `group_states` 更新覆盖。仅管理员可发送精确无参 `/new`（允许单个前置 `@bot`，附加参数视为普通消息；忽略非管理员、机器人与历史回填，重复投递幂等且不重复升代）；重置仅作用于当前单群并跨重启与会话驱逐重建生效，不影响其他群。新回合、语义/发送前判断、引用点名与内存后备均按当前代次读取，同时间戳旧消息与旧代显式引用不回流新代上下文。重置立即取消旧防抖、思考、打字、重规划、语义判断、待处理队列及旧接续/话题/影子状态；已发出的在途消息仍按旧代次落库并真实计入发送频控、每日上限、预算与循环保护，不重新触发新代接续或影子追踪。确认回复记入新代，且遵守群静音、平台不可发、只读模式与发送上限保护；存储失败时不推进代次；原始聊天历史、长期记忆、静音/活跃度状态与预算限流均完整保留。
- **按时间与话题关联筛选上下文（M8-4）**：纯本地确定性筛选，不增加额外模型调用，作用于应答器、`SemanticJudge` 与 `PreSendJudge` 的可见上下文输入，与长期记忆、成员 `@` 权限核验、拟人去重、预算、只读与发送保护保持独立。
  - **选择依据**：先按同平台、同群、同 `sessionGeneration` 且未撤回严格隔离输入池；对 M8-2 旧版与无版本自发言正文视作不透明空文本，防止旧口癖参与匹配；提取话题词时剥离 `@` 提及、机器人别名与已知群友显示名，不以人名相似代替话题关联。显式引用链（含跨窗口递归补拉，上限 3 跳 / 6 条；超紧裁剪时通过安全预览兜底并保留目标编号与 M8-2 占位，撤回消息绝不回流）与已校验续接锚点可跨时间切段锚定；区间内按显式回复链、显式换题句式、去名话题词交集、机器人回复挂接、指代追问、闭环语及受保护的同人紧邻续说聚类，避免把同发送者的新独立问题或已结束旧题串入旧线程，并在 `ConversationContinuationTracker` 中对无引用的跨题新问返回 `topic_shifted`。
  - **时间边界**：默认静默切段间隔 `10 分钟`（`episodeGapMs`）、非锚定消息最长保留 `30 分钟`（`maxUnanchoredAgeMs`）、同人紧邻续说窗口 `90 秒`（`immediateTurnWindowMs`）、机器人无引用回复挂接窗口 `30 秒`。
  - **安全回退**：当筛选执行抛出异常或结果未通过同平台、同群、同 `sessionGeneration`、触发消息保留及未撤回后验校验时，记录脱敏警告（`context_selection_fallback` / `semantic_context_selection_fallback`）并回退至当前会话作用域内的未撤回安全上下文，绝不读错群、跨代次或回流已撤回内容。
- **短期会话、长期记忆、人格版本与持久历史的分层边界（M8-5）**：四层状态各自独立持久化并按 `(platform, group_id)` 严格隔离，互不跨群、互不越界覆盖：
  - **四层职责与隔离**：
    - **短期会话代次**（`group_session_generations` / `group_session_resets` / `messages.session_generation`）：限定当前活跃回合、`SemanticJudge`、`PreSendJudge` 与引用补拉可见的 `<chat_log>` 窗口，按单群代次隔离；与 M8-4 时间/话题筛选共同决定本回合送入模型的短期消息及参与记忆备注查询的当前会话成员列表。
    - **长期记忆**（`group_summaries` / `member_notes` / `memory_optout` / `memory_usage`）：由 `MemoryService` 单并发后台维护，按 `(platform, group_id)` 隔离（两群相同显示名、相同 `userId` 或相似话题互不串记忆），仅作为 `<untrusted_data>` 追加到用户侧回合元数据块末尾，绝不进入系统提示词，不随会话重置或人格切换清除；清空后的空摘要墓碑保留 `covered_until_id` 水位，既不注入也不重摘旧消息，且清空并发与清空在途均按群隔离防复活；重启后若已有非空摘要且未满 `minIntervalMinutes`，沿用持久化的 `updated_at` 避免过早重跑（空墓碑与其他群不受阻塞），已达持久化每小时上限或全局每日预算时同样不新增调用；失败退避、连续失败次数与批次状态仅保存在内存中，重启后之前失败的群会在满足阈值时立即重试（仍受持久化非空摘要间隔、水位、每小时上限与全局每日预算约束）。
    - **人格版本**（`PersonaState` / `messages.persona_version`）：决定系统提示词、自动别名、兴趣参与与 `<chat_log>` 中历史自发言的隔离判定；旧版或 `NULL` 遗留自发言在模型输入层统一替换为 `[历史机器人]` / `[历史机器人发言已省略]`，与短期代次和长期记忆并存时各自生效而不互删数据。
    - **持久历史**（`messages` / `messages_fts` / `message_media`）：完整保留全代次、全人格版本的原始消息正文、`reply_to` 引用关系与撤回墓碑；仅由离线 `ir1s db prune` 手动清理，不受 `/new`、人格热更新、`/forget me` 或 `/forget group` 删改。
  - **各类操作的影响范围**：
    - **人格热更新 / 无效回退**：只更新运行中 `PersonaState` 快照及新回合系统提示词/别名/兴趣/版本隔离（无效文件回退至上一有效快照）；不动 `session_generation`、`group_summaries`、`member_notes`、`memory_optout`、清空水位、预算/发送保护或 `messages` 原文。
    - **`/new`**：仅推进当前单群 `session_generation` 并取消该群旧防抖/思考/打字/重规划/语义判断及旧接续与影子状态；不中止在途 `MemoryService` 后台任务，不清除 `group_summaries`、摘要水位 `covered_until_id`、`member_notes`、`memory_optout`、`memory_usage`、静音/活跃度状态、预算账本、只读或每日发送上限，也不删除 `messages` 原文。
    - **`/forget me`**：仅在当前 `(platform, group_id)` 原子删除发起者本人的 `member_notes` 并写入 `memory_optout`（后续任务匿名化为 `[群友]` 且存储层原子拒绝新备注写入，跨重启不复活）；不影响已有 `group_summaries`、其他群或同群其他成员的备注、`session_generation` 及 `messages` 原文。
    - **`/forget group`**：仅清空当前单群 `group_summaries`（有消息时写空摘要墓碑保留 `covered_until_id`）与全部 `member_notes`，并先中止同群在途记忆任务防复活；保留 `memory_optout`、其他群记忆、`session_generation` 与 `messages` 原文，清空后配合热更新或重启均不会重复注入旧摘要。
    - **重启与会话驱逐重建（`maxSessions`）**：重启和空闲驱逐仅释放内存态会话对象；重建时从 SQLite 恢复单群 `session_generation`、群运营状态、`group_summaries`/`covered_until_id`、`member_notes`、`memory_optout`、`memory_usage`、预算与每日发送计数，从配置路径重新加载人格快照，跨群代次、记忆、人格与历史保持隔离。
- **管理员指令确认回复发送策略**：平台不可发（群被平台禁言或移出）时，所有管理员与成员指令确认回复一律跳过（不调用发送适配器、不入库），指令本身照常执行。管理员静音时，仅 `/mute`、`/unmute` 与只读查询 `/status`（无参数）、`/usage`、`/persona`、`/memory`（群记忆状态）照常回复；`/new`、`/reload`、带档位 `/activity`、非法参数反馈、`/forget group`、会话已满提示与普通成员 `/memory me`、`/forget me`、`/remember me` 跳过回复，但指令与副作用（含重置会话、切换档位、清空或删除备注、解除静音）照常生效。发送判断通过 `AdminCommandResult.replyAllowedWhenAdminMuted` 与活动会话或持久化 `group_states` 中的 `adminMuted`、`sendabilityStatus` 共同决定；跳过时沿用 `adminSettled` 的 `skipped` 状态与通用日志；重启后无活动会话时沿用持久化群状态回退。持久化群状态水合失败时按保守策略视为不可发送（普通门控不调用模型与适配器，管理员回复先等待活动会话水合完成并依据水合后的状态，读取失败时跳过）；失败后按 30 秒间隔限频重试（仅在距上次失败超过该间隔且有新事件到来时执行），成功后恢复正常行为。
- **阶段边界**：M8-6 已提供管理员精确无参 `/reload`（按配置路径重新读取人格文件刷新后续新回合快照，无效时保留上一有效版本）与 `/persona`（只读查询当前生效人格名称、版本与加载时间）管理命令；不接受指定路径或附加参数，回复不泄露人格正文、路径与异常原文，且不解除静音/只读、不改动会话代次、长期记忆、预算与历史原文。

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
2. **手动交互清理**：`ir1s db prune --db ./bots/bot-a/data/ir1s.db --days 30` 获取 `dataDir` 独占锁并在交互 TTY 确认 `DELETE <六位数字>`（不接受 `--yes` 或管道），要求数据库已正常关闭（无 `-wal` / `-shm` / `-journal` 旁文件）且结构版本为 `17`（旧库请先用本版本正常启停迁移后再清理）。
3. **影响与保留项**：删除操作**不可撤销**，会同步移除 `messages_fts` 全文索引项与 `message_media` 关联，并把被删消息的最后活动时间记入已有备注的 `pruned_last_activity_at` 以保证备注过期判断准确；**不会**删除已有群摘要、成员备注、退出记录与 `media` 缓存文件，也**不会**压缩数据库文件或擦除备份；删除后旧消息引用会失效，且若平台重放旧事件，已删消息可能重新入库。

## 8. 已暂停的 LLBot / OneBot 只读工具

`LLBot` / `OneBot 11` 相关研发与实测已**无限期暂停**，`ir1s run` 不再支持该路线；仓库仅保留前期已完成的只读原始帧采集工具（`ir1s capture`）与匿名化/泄露扫描工具（`ir1s capture-anon`），具体参数、默认上限与脱敏警告请参阅 [COMMAND.md 的附录 A](COMMAND.md#附录-a已暂停的-capture-与-capture-anon)。
