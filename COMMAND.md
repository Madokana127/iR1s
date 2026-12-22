# iR1s 指令手册

> 相关文档：[README.md](README.md) · [DEVELOP.md](DEVELOP.md) · [DETAIL.md](DETAIL.md)

本文按任务整理了 `ir1s` CLI 子命令与群内指令的语法、关键参数与副作用。命令统一写作 `ir1s`；源码目录未 `npm link` 时可替换为 `node dist/cli/bin.js` 或 `npx tsx src/cli/bin.ts`，`.tgz` 本地安装目录可替换为 `./node_modules/.bin/ir1s`（Windows PowerShell 为 `.\node_modules\.bin\ir1s.cmd`）。

所有示例路径、ID 与变量名均为合成占位，请替换为本机值，勿在命令行或配置中填入真实密钥。

## 0. 全局规则与退出码

| 规则                         | 说明                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 严格参数解析                 | 未知选项、多余位置参数、互斥选项组合或空值都会报错并退出 `1`                                                                                                                                    |
| `-h` / `--help`              | 打印完整帮助并退出 `0`（不带子命令时同样打印帮助；`admin` / `db` / `groups` 有独立参数解析，`admin --help` 输出 `admin` 用法，`groups --help` 输出 `groups` 用法）                              |
| `-v` / `--version`           | 打印 `iR1s v<版本号>` 并退出 `0`                                                                                                                                                                |
| `-c` / `--config` 与 `--bot` | 全局互斥；`doctor` / `run` / `stickers` / `admin` 可二选一或自动发现；`sim --llm` 仅支持 `-c`（不支持 `--bot`）；`set-secret` 支持 `--bot`（省略则写入用户目录）；`ext` / `memory` 必填 `--bot` |
| 通用退出码                   | `0` 成功；`1` 参数错误、检查失败、锁冲突或拒绝执行；`set-secret` 在 Windows 下另有退出码 `2`                                                                                                    |

## 1. 按任务速查子命令

| 任务目标                           | 子命令                     | 是否联网                                                                           | 是否写盘                                                                        |
| ---------------------------------- | -------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 初始化独立 bot 目录                | `init-bot`                 | 否                                                                                 | 是（创建骨架目录与模板文件）                                                    |
| 安全录入密钥文件                   | `set-secret`               | 否                                                                                 | 是（原子写入密钥文件）                                                          |
| 自检环境、配置与连通性             | `doctor`                   | **是**（默认 `GET` 探测 LLM `baseUrl`；`--online` 增查 QQ；`--vision` 调视觉模型） | **是**（默认在 `dataDir` 建删 `.tmp` 探针文件）                                 |
| 离线试跑 / 交互调对话              | `sim`                      | 无 `--llm` **否**；带 `--llm` **是**（调 LLM / 工具）                              | 无 `--llm` **否**；带 `--llm` **是**（写库与缓存）                              |
| 启动机器人运行时                   | `run`                      | 视适配器而定（`sim` 调 LLM；`qqbot` 连网关与 LLM）                                 | 是（持 `dataDir` 锁、写 `ir1s.db` 与缓存）                                      |
| 获取群 `group_openid` / 抓原始事件 | `qqbot-probe`              | 是（只读鉴权与 WS）                                                                | 是（写原始帧 JSONL）                                                            |
| 查看或授权扩展                     | `ext`                      | 否（扩展运行在 `run --bot`）                                                       | `list`/`show` 否；`approve`/`revoke` 是                                         |
| 查看或清空群记忆                   | `memory`                   | 否                                                                                 | `show` 否；`forget` 是                                                          |
| 生成/查看/撤销一次性管理员绑定令牌 | `admin`                    | 否                                                                                 | `list` 否；`token` / `revoke` 写 `dataDir` 下 JSON（无锁，运行中可用）          |
| 查看或移除表情包                   | `stickers`                 | 否                                                                                 | `list` 加锁开库（不存在或旧版时可能建库或迁移）；`remove` 另删文件并写墓碑      |
| 离线查看群状态或恢复遗留 `removed` | `groups`                   | 否                                                                                 | `status`、`recover` 默认预览与 `--dry-run` 否；`recover --confirm` 持锁单行改库 |
| 统计或清理旧聊天记录               | `db`                       | 否                                                                                 | `preview` 否；`prune` 不可逆删库行                                              |
| 已暂停的 OneBot 采集工具           | `capture` / `capture-anon` | 见附录 A                                                                           | 见附录 A                                                                        |

## 2. 初始化目录与管理密钥

### `init-bot`：生成独立 bot 实例目录

```bash
ir1s init-bot ./bots/bot-a
```

- **作用**：生成 `config.yaml`、`persona.md`、`extensions.yaml`、`data/` 与 `secrets/`（POSIX 权限 `0700`/`0600`，Windows 尝试对 `data/` 与 `secrets/` 收紧 ACL）。
- **限制与副作用**：只接收一个目录参数，不接受任何选项；若目标目录已存在 `config.yaml`、`config.local.yaml`、`persona.md` 或 `extensions.yaml`，拒绝覆盖并退出 `1`。若同级其他 bot 配置引用相同 `dataDir`，会输出锁冲突警告。

### `admin`：一次性管理员绑定令牌与动态管理员

```bash
ir1s admin token --bot ./bots/bot-a [--ttl 600]
ir1s admin list --bot ./bots/bot-a
ir1s admin revoke --bot ./bots/bot-a --user qqbot:MEMBER_OPENID
ir1s admin revoke --bot ./bots/bot-a --all
```

- **作用**：`token` 生成 192 bit 随机熵的一次性绑定令牌（`adm_<base64url>`，默认有效 `600` 秒，可用 `--ttl` 指定 `30..3600` 秒整数）；明文仅在终端打印一次，`<dataDir>/admin-claim.json` 只存 `sha256:<hex>` 哈希、时间与失败次数（`0600`，原子写入），再次执行会直接覆盖并作废旧令牌。`list` 只读列出 `config.admin.users` 静态管理员、`admin-principals.json` 动态绑定管理员（平台、userId、来源、绑定时间）与待认领令牌剩余有效秒数（绝不显示令牌或哈希）。`revoke` 撤销 `--user <platform:userId>` 指定的动态管理员（省略平台时须唯一匹配，多平台多条会报错要求指定平台）或 `--all` 撤销全部动态管理员；若用户同时存在于静态配置，会额外提示需手动修改配置文件。
- **运行中免停机**：`admin` 子命令不获取 `dataDir` 独占锁，也不读写 SQLite；可在 `run` 运行期间随时执行。正在运行的 bot 通过轻量 `stat` 感知 `admin-principals.json` 变化，下一件消息即按最新动态管理员鉴权（无需重启）。`token` 可随时重新生成，旧令牌自动失效。
- **权限与边界**：适用于 `--bot` 或 `-c/--config`（两者互斥，均省略时按配置自动发现）；`--ttl` 仅 `token` 可用，`--user` / `--all` 仅 `revoke` 可用且互斥必填其一；未知参数、多余位置参数、非法范围均报错退出 `1`。

### `set-secret`：隐藏输入写入密钥文件

```bash
ir1s set-secret qqbot.secret
ir1s set-secret qqbot.secret --bot ./bots/bot-a
ir1s set-secret search.secret --bot ./bots/bot-a
```

- **存储位置**：带 `--bot` 时写入 `<bot目录>/secrets/<名字>`；省略 `--bot` 时写入 `~/.config/ir1s/<名字>`（Windows 为 `%USERPROFILE%\.config\ir1s\<名字>`）。
- **关键参数**：`--force` 用于覆盖已存在的密钥文件（交互模式下覆盖已有文件会提示 `[y/N]` 确认；非交互管道写入已存在文件时必须显式传入 `--force`）。
- **校验与副作用**：拒绝空内容、内部换行、超过 512 字节、路径分隔符、`..`、符号链接及 Windows 保留设备名；使用临时文件收紧权限后原子重命名。
- **退出码**：`0` 写入且权限/ACL 收紧成功；`1` 校验失败、取消或写入失败；`2` **仅 Windows**：文件已写入但 ACL 收紧失败，必须立即按提示手动执行 `icacls`。

## 3. 自检、试跑与正式运行

### `doctor`：环境与配置诊断

```bash
ir1s doctor --config ./config.local.yaml
ir1s doctor --bot ./bots/bot-a
ir1s doctor --bot ./bots/bot-a --online
ir1s doctor --config ./config.local.yaml --vision --show-output
```

- **默认行为（务必注意）**：
  - **会校验 `dataDir` 写权限**：若目录不存在会创建目录，并在其中写入后立即删除 `.ir1s-doctor-*.tmp` 探针文件；
  - **会联网探测 LLM 地址**：对所有已配置 `llm.providers[].baseUrl` 发起一次轻量 HTTP `GET`（默认超时 2000ms，不带 API Key、不调用推理接口，状态码 `< 500` 判为可达）；
  - 同时校验 Node 版本（`^24.0.0 || >=26.0.0`）、`node:sqlite` 与 FTS5、配置文件、白名单、`qqbot`（含 `secretFile` 权限与 `intents`）、人设是否超窗、预算、管理员、工具、`memory` 配置（含 `llm.slots.memory` 对应 provider 可达性）及扩展只读预检（不创建 `work` 目录，不启动扩展进程）。
- **`--online`**：在上述检查之外，**额外**对 `qqbot` 执行一次只读 `POST /app/getAppAccessToken` 连通性检查（验证 `appId` 与 `AppSecret`）。
- **`--vision`**：使用程序在内存生成的 64×64 合成 PNG，**实际调用 `llm.slots.vision` 模型两次**（关闭表情分类与开启表情分类各 1 次，**会消耗 token 与费用**；遇 401/402/403 立即中止第二次）。
- **`--show-output`**：必须与 `--vision` 同用，额外打印脱敏后的视觉模型原始输出。

### `sim`：模拟群聊终端

```bash
# 离线演示模式（不读配置、不联网、不落盘）
ir1s sim
ir1s sim --script examples/sim-demo.jsonl

# 对话内核模式（会读配置、写 dataDir 并联网调用模型）
ir1s sim --llm --config ./config.local.yaml --group sim-group-1 --verbose
ir1s sim --llm --config ./config.local.yaml --group sim-group-1 --script examples/sim-eval.jsonl --interval 300
```

| 选项                           | 说明                                                                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `--llm`                        | 启用完整对话内核与配置的模型（**会联网调用模型并写库**）；无此标志时仅跑离线演示回显                      |
| `-c` / `--config <path>`       | 仅 `--llm` 模式可用（`sim` **不支持 `--bot`**）                                                           |
| `-g` / `--group <id>`          | 模拟群号（默认 `sim-group-1`）；`--llm` 下若 `groups.allowlist` 为空，传入 `--group` 会隐式放行本次模拟群 |
| `-s` / `--script <path>`       | 回放 JSONL 剧本                                                                                           |
| `-i` / `--interval <ms>`       | 剧本消息默认间隔（非负数，默认 `500`）                                                                    |
| `--bot-name <name>`            | 仅修改模拟群显示名（最长 32 字符，不改人设名）                                                            |
| `--verbose` / `--show-content` | 仅 `--llm` 可用；`--show-content` 必须配合 `--verbose`                                                    |

交互输入语法（`sim` 与 `sim --llm` 通用）：

| 输入语法                                     | 作用                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------- |
| `[uid:ID] 昵称: 正文`                        | 显式指定稳定 `userId`（`sim` 下触发管理员指令**必须**显式带 `[uid:ID]`）   |
| `昵称: 正文`                                 | 指定昵称（省略则默认「群友」；未带 `[uid:]` 时生成 `sim-nick:<小写昵称>`） |
| `@bot` / `@机器人` / `@人设名` / `@全体成员` | 结构化 `@`（或 `[at:bot]` / `[at:all]` / `[at:ID]`）                       |
| `[reply:#编号]` 或 `[reply:MSG_ID]`          | 引用历史消息                                                               |
| `[img:路径或URL]` / `[sticker:路径或URL]`    | 附带图片或表情包                                                           |

`sim --llm` 每次启动都会为未指定 `messageId` 的交互与剧本消息生成带随机运行标识的 `sim-auto-...` 自动 ID，复用同一 `dataDir` 与群号重复回放时新消息仍会入库并正常进入门控，同时沿用该目录内的历史记录与预算统计。若剧本条目显式指定了固定 `messageId`，同群同 ID 默认幂等去重跳过并仅在开启 `--verbose` 或 `debug` 级别日志时输出脱敏提示，若携带更高 `revision` 则按消息更新处理。如需从零隔离历史、状态与预算进行测试，请为每次实验设置不同的 `IR1S_DATA_DIR` 或 `store.dataDir`。

退出：`Ctrl+C`（优雅停止；连按两次强制退出）或发送 EOF（`Ctrl+D` / `Ctrl+Z`）。

### `run`：连续运行机器人运行时

```bash
ir1s run --bot ./bots/bot-a --verbose
ir1s run --config ./config.local.yaml -a sim --group sim-group-1 --verbose
ir1s run --bot ./bots/bot-a -a qqbot
```

| 选项                         | 说明                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `-c` / `--config` 与 `--bot` | 互斥，未传时自动查找 `IR1S_CONFIG` 或当前目录 `config.local.yaml` / `config.yaml` |
| `-a` / `--adapter`           | 仅支持 `sim`（默认）\| `qqbot`（LLBot / OneBot 已无限期暂停）                     |
| `-g` / `--group <id>`        | 仅适用于 `sim`（且必须在白名单内）；传给 `qqbot` 会报错退出 `1`                   |
| `--verbose`                  | 打印门控决定、候选回复与脱敏入站摘要（截断正文、缩写 `openid` / `msg_id` / 昵称） |
| `--show-content`             | 必须配合 `--verbose`，关闭脱敏并打印完整正文与完整 `openid`（**高隐私风险**）     |

运行约束：`sim` 适配器及默认情况下 `groups.allowlist` 必须非空；`qqbot` 适配器须配置 `qqbot.enabled: true`（或 `IR1S_QQBOT_ENABLED=true`）与非空 `appId` / `secret*`，且须填写 `groups.allowlist` 或显式开启 `qqbot.allowAllGroups: true`（两者互斥，全群模式下仅接纳网关已见有效群事件），默认 `qqbot.allowSend: false`（严格只读）。按 `Ctrl+C` 优雅退出。

### `qqbot-probe`：官方 QQ Bot 只读探针

```bash
ir1s qqbot-probe --app-id YOUR_APP_ID --secret-file ./bots/my-qqbot/secrets/qqbot.secret --out ./bots/my-qqbot/data/qqbot-probe --list-groups
ir1s qqbot-probe --app-id YOUR_APP_ID --secret-env QQBOT_SECRET --duration 300
```

| 选项                             | 说明                                                                                                       |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `--app-id <id>`                  | 必填，官方 QQ Bot AppID                                                                                    |
| `--secret-file` / `--secret-env` | 二选一互斥必填，AppSecret 来源（绝不进日志、摘要或落盘）                                                   |
| `--out <dir>`                    | 原始帧 JSONL 输出目录（与 `--bot` 无关；默认为 `IR1S_DATA_DIR` 或系统全局默认数据目录下的 `qqbot-probe/`） |
| `--duration <sec>`               | 可选运行时长（正数秒），到期自动停止并打印统计摘要                                                         |
| `--list-groups`                  | 退出时打印观测到的 `group_openid`（仅用于填白名单，切勿公开贴出）                                          |

严格只读（仅允许 `POST /app/getAppAccessToken`、`GET /gateway` 与 WS `Identify`/`Heartbeat`/`Resume`），不实现发送。原始帧含真实 `openid` 与群聊正文，且当前暂无 `qqbot` 专用匿名化工具，只留本机，严禁提交或外传。

### `scripts/qqbot-marathon.ts`：官方 QQ Bot 6 小时全群长测脚本（仅源码运行）

先在同一终端中按系统方式预先设置环境变量 `IR1S_MARATHON_LLM_KEY`（切勿把密钥明文写进命令行前缀或脚本），再从项目根目录运行：

```bash
# 互斥模式一（原版）：使用原 persona.md 与原报告路径（重复运行覆盖旧报告）
node --import tsx scripts/qqbot-marathon.ts --allow-send
# 互斥模式二（M7 温柔版）：内存使用 examples/persona.mio-gentle.md 并开启影子对照，每次独立 runs/ 目录
node --import tsx scripts/qqbot-marathon.ts --m7-gentle --allow-send
```

以上两条示例互斥，按是否传入 `--m7-gentle` 区分；示例带 `--allow-send` 用于明确授权本次真实发送，去掉 `--allow-send` 时两种模式都默认严格只读（环境变量始终不可解除只读），6 小时计时不变。脚本不支持自定义配置或运行目录路径参数。

- **固定目录与隔离**：仅读取 `data/qqbot-marathon/config.yaml`、`persona.md`、`secrets/qqbot.secret` 与 `data/`，不自动搜索其他配置；`--m7-gentle` 额外固定读取项目内 `examples/persona.mio-gentle.md`；自动隔离除 `IR1S_MARATHON_LLM_KEY` 以外的 `IR1S_*` 环境变量。
- **模式与风险**：无参数默认严格只读（环境变量始终不可解除只读）；传 `--allow-send` 明确授权本次在所有已加入群真实发言（联网前输出高可见警告），兼容 `allowSend: false` 或 `true` 的模板配置并保留原 `sendMode`（如 `free`）与配额；`--m7-gentle` 可与 `--allow-send` 组合。
- **M7 温柔版模式（`--m7-gentle`）**：仅在内存中把 `persona.file` 切换为固定的 `examples/persona.mio-gentle.md`（`# mio`，二十多岁猫系女子，短句文言、轻微傲娇、可接梗偶尔喵，关心他人、先共情再纠错、对事不对人、不嘲讽羞辱，保留群内沉默权）并开启 `shadowComparison.enabled: true`；不改写磁盘上的 `config.yaml` 与原 `persona.md`，原模型、提供方、密钥环境名、配额、数据库、数据目录锁与主策略保持不变。
  - **按次隔离**：每次 `--m7-gentle` 启动都会在 `data/qqbot-marathon/runs/` 下用安全时间戳加随机后缀原子新建独立目录；心跳与最终汇总写入该目录的 `marathon-summary.json`，同时向同目录 `events.jsonl` 追加固定白名单的脱敏统计（仅心跳与终态，不含原始日志、群聊文本、标识、路径或密钥）。不会写入旧报告路径，也不会覆盖或串写其他运行记录；目录创建失败会在预检阶段直接停止且不回退到旧路径；启动时显示相对位置。
- **纠正开关**：若配置未显式设置 `behavior.retryProactivePlainText`，长测脚本默认将其设为 `true` 并在启动时提示可能多一次同协议纠正调用；显式设为 `false` 时按配置关闭。
- **报告与覆盖提醒**：原版模式沿用 `data/qqbot-marathon/data/marathon-summary.json` 输出脱敏汇总（不含正文、ID 与凭据），重复运行将覆盖前次同路径报告；`--m7-gentle` 模式只写本次独立的 `data/qqbot-marathon/runs/<安全时间戳-随机后缀>/marathon-summary.json` 与 `events.jsonl`，不覆盖旧报告。
- **影子对照汇总（默认关闭）**：
  - **启用与回退**：原版模式在 `data/qqbot-marathon/config.yaml` 显式设置 `shadowComparison.enabled: true` 并重启后启用；默认 `false`。回退时改回 `false` 并重启。`--m7-gentle` 每次启动仅在内存中强制开启，不修改磁盘配置。两者都不改变默认只读、发送授权、主策略与环境隔离；原版模式保留原有报告路径。
  - **报告位置与状态**：心跳行以及本次运行中/最终的 `marathon-summary.json`（原版在 `data/qqbot-marathon/data/`，`--m7-gentle` 在 `data/qqbot-marathon/runs/<安全时间戳-随机后缀>/`）的 `shadowComparison` 字段只输出固定键、白名单原因与数值，`events` 包含 `coalescedNonTriggerMessages`、`preSendReevaluations`、`preSendSkips` 等固定计数。未启用为 `status=disabled`；启用时正常运行中为 `active`、停止后为 `stopped`。`alignment.bothReply` 等对齐数字仅表示双方门控意向，不代表实际送达；实际发送看 `send.actualSentCount`。
  - **缺失与未终结口径**：报告缺失、读取失败或格式无效时显示 `status=unavailable` 且计数为 `null`，`missingSamples` 包含 `shadow_comparison_report`，不按 0 记录，也不影响主流程或汇总写入。若已配置启用且停止后报告仍可读但状态仍为 `active`，则明确标为未正常终结：`missingSamples` 包含 `shadow_comparison_stop_unconfirmed` 并附中文说明；保留已知数字，不误判运行中心跳，不覆盖原退出原因/状态，不将主流程改为失败。
  - **限制**：`undecidedReasons` 仅保留白名单原因，其余归入 `unknown`；未判定与缺样本分列，不计算正确率，也不调用模型、工具或发送。影子只观察门控层旁路，语义判断恒为 `undecided`，不评估回复文本或送达，未标注流量仅作脱敏聚合。
  - **实测边界**：不能替代正式三群连续长测；真实长测须由用户自行启动，最低超过 4 小时、目标 6 小时，目前尚未声称实测通过。
- **统计口径**：
  - `protocolsUsed`：各层汇总与 `byTrigger` 内的 `protocolsUsed` 按**已调用大模型的回合最终协议**（`protocolMode`）每回合最多计 1 次，不按单次模型请求或初始协议累计（例如被点名触发 `retryJsonFallbackOnParseError` 由 `tools` 回退到 `json` 时计入 `json`）。
  - 首轮显式沉默与普通文本：在 `modelAndBudget.byTrigger` 的 `mention` / `proactive` 内（`groups.perGroup[].responder.byTrigger` 与 `groups.ambiguousAttribution.responderByTrigger` 各群也有相应分组），第一轮独立的 `[SILENT]` 等显式标记与普通文本分别计入 `firstExplicitSilenceMarkerTurns` 与 `firstPlainTextIgnoredTurns`；前者不触发重试（不改变发言与重试决策），后者在允许重试时可能纠正成功，两个首轮计数都不能直接当作 `finalOutcomes.plain_text_ignored`。
  - 发送计划不等于送达：`retryRecoveredToSendPlan`、`plainTextRetryRecoveredToSendPlan` 与 `plannedSegmentsCount` 仅反映回复计划（只读模式会拦截并计入 `blockedReadOnlyCount`，可发送模式下仍受限频、拒发或跳过影响），实际送达看 `send.actualSentCount`。
- **M8 脱敏指标（心跳与终态均含 `m8`）**：`marathon-summary.json`（默认模式与 `--m7-gentle`）及 `--m7-gentle` 的 `events.jsonl` 心跳/终态均输出固定白名单 `m8` 对象，仅含数值与固定枚举键，不含群号、用户号、正文、路径、人格内容或版本哈希原文；写入前会按固定白名单逐字段重建，丢弃任何未知键或嵌套对象。运行时事件字段只含数值与固定枚举，高频事件使用 `debug` 级；长测仅在其内部内存运行时配置强制 `logging.level=debug` 与 `logging.format=json`（不打印、不写入报告、不改变机器人行为或模型调用），由内部 `logWriter` 按 `data.event` 与固定枚举字段计数，不匹配中文日志文案。字段与来源：
  - `persona.refreshSuccesses` 与 `persona.refreshVersionChanges`：运行时 `component=persona` 的 `debug` 事件 `persona_refresh_succeeded`，`versionChanged` 固定为 `changed` / `unchanged`（不含版本哈希）；成功刷新次数与其中版本发生变化次数分别累计。
  - `persona.refreshFailuresByCategory`：运行时 `component=persona` 的 `warn` 事件 `persona_refresh_failed`，按 `category` 的 `file_not_found` / `permission_denied` / `invalid_content` / `other` 计数。**刷新失败计数是去重后的条数**：自动刷新连续同类失败沿用运行时既有去重只记一次，恢复成功后或管理员 `/reload` 后重新允许记录；管理员 `/reload` 失败每次记录。
  - `session.resetSuccesses` 与 `session.generationAdvances`：运行时 `component=session` 的 `debug` 事件 `session_reset`，`result` 为 `success` / `not_advanced` / `failed`、`generationAdvanced` 为 `yes` / `no`；成功重置与代次实际推进分别计数。
  - `adminCommands.handledByCommand`、`adminCommands.byResult`、`adminCommands.unauthorizedRejections` 与 `adminCommands.replySkippedByReason`：运行时 `component=admin` 的 `debug` 事件 `admin_command_result`（仅指令种类 `command` 与结果枚举 `result`，不含用户号）与 `admin_reply_skipped`（`command` 与 `reason` 固定为 `admin_muted` / `platform_unsendable`）。`handledByCommand` 按指令种类统计 `result=handled` 的次数，`byResult` 统计全部结果枚举，`unauthorizedRejections` 为 `result=unauthorized` 的次数，`replySkippedByReason` 统计确认回复跳过原因。
  - `groupStateHydration.hydrationFailed`、`groupStateHydration.retries` 与 `groupStateHydration.recoveries`：`hydrationFailed` 为会话 `pre_gate_exit` 中 `reason=hydration_failed` 的次数；`retries` 与 `recoveries` 来自 `group_state_hydration_retry` 事件（`result` 为 `recovered` / `failed`，每次到期重试汇总一条，恢复成功计入 `recoveries`）。
  - `contextIsolation.excludedStaleGenerationMessages` 与 `contextIsolation.excludedStalePersonaMessages`：每次回复构建汇总一条 `component=context` 的 `debug` 事件 `reply_context_isolation`（不逐条记），两个数值字段跨回复累加；前者统计因旧会话代次被排除出当前回复上下文的候选消息条数（含存储查询窗口与筛选阶段排除），后者统计回复上下文实际选中（含引用目标）且因旧人格版本或无版本而被占位隔离的自发言条数。
  - `memory.summaryRuns` 与 `memory.skippedByReason`（`skipped_clearing` / `skipped_interval` / `skipped_threshold` / `skipped_backoff` / `skipped_hourly_cap` / `skipped_budget`）：运行时转发记忆日志时把已有 `entry.event` 写入 `data.event`；`summaryRuns` 统计 `job_completed` / `job_failed` / `batch_empty` / `job_aborted`，`skippedByReason` 按对应固定事件名计数。
- **门控前退出诊断**：当有实时入站但主 `gate_decision` 为 0 时，长测心跳行与结束摘要会独立输出 `门控前退出`，`marathon-summary.json` 的 `groups.preGateExits`（及 `perGroup.<alias>.preGateExits`、`ambiguousAttribution.preGateExits`）与 `--m7-gentle` 的 `events.jsonl` 中的 `preGateExits` 仅记录固定匿名枚举计数（不计入 `gate_decision`，不含群号、用户、正文或原始字段）。常见原因为持久静音或不可发（`admin_muted`、`platform_muted`、`platform_removed`、`admin_muted_and_unsendable`）、重复写入（`duplicate_message`）、管理指令处理（`admin_command_handled`）、未许可群（`group_not_allowed`），以及 `updated_existing`、`recalled_before_gate`、`session_stopped`、`session_unavailable`（未列举值归入 `unknown`）。复测排查可直接只读运行 `node --import tsx scripts/qqbot-marathon.ts --m7-gentle`（不传 `--allow-send`）观察首个心跳与汇总定位原因，不会自动解除静音、清理历史数据库或放宽发送限制。
- **历史 `platform_removed` 安全恢复**：本项目不主动查询离线重入历史或群成员状态，也不会仅凭普通群消息、`@` 或通知开关事件（`GROUP_MSG_RECEIVE`/`GROUP_MSG_REJECT`）自动清除持久 `removed` 状态；同时严格要求同群 `GROUP_ADD_ROBOT` 携带有效且时间严格更新的时间戳（同时间/更早，或缺失/无效/超漂移回退的时间戳均不恢复），且不会解除 `admin_muted` 或平台禁言（含先 `muted` 后移出再添加）。单群安全核对与恢复路径：先以只读方式启动 `node --import tsx scripts/qqbot-marathon.ts --m7-gentle`（不传 `--allow-send`）确认 `门控前退出` 仅含 `platform_removed`；仅在目标群管理员愿意且可将机器人重新邀请入群时，保持该只读进程在线，由管理员移出机器人并隔开数秒后再重新邀请，使网关推送严格更新的同群 `GROUP_ADD_ROBOT`（零发言、不改动其他群与历史数据、保留静音与平台禁言）；重加后再在群内发新消息，比较新消息前后的 `入站`、`门控` 与 `门控前退出` 计数增量以确认 `platform_removed` 不再增加。禁止清空/删除数据库、批量重置 `group_states`、发送主动探测消息或放宽默认只读限制。

### `scripts/marathon-viewer.html`：长测报告查看器（本地离线 WebUI）

纯前端单文件 HTML，拖入或选择 `marathon-summary.json` 即可查看脱敏汇总数据，无需服务端、不上传数据、不读取配置/数据库/日志原文。

**使用方式**：

1. 在浏览器中打开 `scripts/marathon-viewer.html`（本地 `file://` 协议）
2. 拖入或点击选择 M7+M8 长测生成的 `marathon-summary.json`（位于 `data/qqbot-marathon/data/` 或 `data/qqbot-marathon/runs/<安全时间戳-随机后缀>/`）
3. 自动渲染以下 7 类监控数据：
   - **运行状态**：schemaVersion、模式、status、退出原因/码、开始/结束时间、实际运行时长、心跳计数
   - **网关健康**：Gateway Ready 状态、重连次数、心跳超时、运行时错误计数
   - **群覆盖**：活跃群数、总入站/门控决策、各群入站/提及/门控/实际发送表格
   - **预算与模型**：每日预算、已用/剩余 Token、LLM 回合数
   - **M8 生命周期**：人格刷新成功/版本变化、会话重置/代次推进、管理员指令处理计数
   - **M7 影子对照**（启用时）：status、额外模型调用/Token、对齐统计（双方回复/沉默/分歧）
   - **缺失样本或未正常终结**（若存在）：missingSamples、missingSampleNotes

**数据边界**：

- ✅ 仅消费用户选择的 `marathon-summary.json` 脱敏汇总
- ✅ 本地打开无网络请求（除 CDN 加载图表库，或全部内联）
- ✅ 按白名单展示，未知键值不透传
- ✅ `unavailable`、`undecided`、未正常终结不误显示为 0
- ❌ 不读取配置文件（`config.yaml`、`config.local.yaml`）
- ❌ 不读取数据库（`ir1s.db`）或日志原文（`events.jsonl` 仅读取已脱敏的固定字段）
- ❌ 不启停机器人、不发送消息、不调整配额

**适用场景**：复盘对比、多群分析、影子对照详细查看、非技术协作者参与评审。不承诺实时刷新（需手动重新拖入最新报告）。

## 4. 群内管理与记忆指令

群内指令由确定性入口直接处理（不经模型门控），前缀取 `admin.commandPrefix`（默认 `/`），指令词不区分大小写；正文可省略 `@bot`，裸 `/status` 等同样按指令解析。消息正文仅允许纯文本或单个前置 `@bot`（不能含其他 `@`、`@全体` 或图片/引用段）。忽略来源：平台 `sender.isBot` 或 `behavior.knownBotIds` 的机器人管理指令形消息由管理指令入口拦截并记为 `admin_command_handled`，不执行、不回复、不回落普通门控或模型；机器人自身与 `isHistoryBackfill` 的消息在运行时进入管理指令入口前即被排除，不经过该入口，也不会记为 `admin_command_handled`。重复投递（未入库）同样不执行、不回复，非忽略来源按 `isAuthorized` 返回。非白名单群一律忽略；普通成员记忆指令（`/memory me` 等）保持原有处理。

### 4.1 管理员指令（始终可用，按 `admin.users` 鉴权）

严格按 `(platform, userId)` 匹配 `admin.users`；`sim` 默认推导的 `sim-nick:*` 禁止鉴权，必须用 `[uid:...]`。

| 指令（含中文别名）                                                        | 权限                           | 作用与副作用                                                                                                                                                                                        |
| ------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mute`、`/静音`                                                          | 管理员                         | 立即清空本群待发计划并暂停门控（状态持久化到库）                                                                                                                                                    |
| `/unmute`、`/恢复`、`/解除静音`                                           | 管理员                         | 解除静音，恢复本群正常门控                                                                                                                                                                          |
| `/usage`、`/用量`                                                         | 管理员                         | 读取 `BudgetLedger`，回复当日全局与本群已用/预留/上限 token                                                                                                                                         |
| `/activity`（可选 `quiet` \| `normal` \| `lively`）、`/活跃度`、`/status` | 管理员                         | 无参数时查看本群状态；带档位时切换本群活跃度（持久化到库）                                                                                                                                          |
| `/new`                                                                    | 管理员                         | 精确无参重置本群短期会话代次，取消旧计划并阻断旧上下文回流                                                                                                                                          |
| `/reload`                                                                 | 管理员                         | 无参同时刷新人格文件、模型配置文件与运行配置；`/reload persona` 仅刷人格；`/reload model`（或 `llm`）仅刷模型配置；`/reload config` 仅刷运行配置（含 `humanize` 与 `qqbot.readAllMessages` 热重载） |
| `/persona`                                                                | 管理员                         | 精确无参只读查看当前生效人格的名称、版本与加载时间                                                                                                                                                  |
| `/models`（裸 `/model` 等价）                                             | 管理员                         | 只读查看 6 个模型槽位的生效 provider/model、协议/窗口摘要、临时覆盖标记与版本/刷新时间                                                                                                              |
| `/model <slot> <[provider/]model>`                                        | 管理员                         | 运行期临时热切换指定槽位模型（`chat                                                                                                                                                                 | vision | gate | memory | translate | embedding`），不改磁盘配置 |
| `/model reset [slot]`                                                     | 管理员                         | 清除全部或指定槽位的群内临时模型覆盖，恢复当前配置文件模型                                                                                                                                          |
| `/mngr <token>`                                                           | 群内真人成员（一次性令牌认领） | 先运行 `ir1s admin token` 获取一次性令牌；`/mngr <token>` 核验成功后立即销毁令牌并把当前发送者持久化为本实例动态管理员，后续可使用全部管理员指令                                                    |

> **管理员确认回复策略**：平台不可发（群被平台禁言或移出）时，所有管理员与成员指令的确认回复一律跳过（不发送、不入库），但指令本身照常执行。管理员静音时，仅 `/mute`、`/unmute` 与只读查询 `/status`（无参数）、`/usage`、`/persona`、`/models`（含裸 `/model`）、`/memory`（群记忆状态）以及 `/mngr` 绑定结果回复照常回复；`/new`、`/reload`、`/model` 切换/重置、带档位 `/activity`、非法参数反馈、`/forget group`、会话已满提示以及普通成员的 `/memory me`、`/forget me`、`/remember me` 跳过回复，但指令与副作用照常执行。回复是否跳过按活动会话或持久化群状态中的管理员静音与平台可发送状态判断，重启后无活动会话时沿用持久化状态。

> **`/new` 边界说明**：仅接受管理员发送的精确无参形式（可带单个前置 `@bot`，附加参数视为普通消息），非管理员、机器人、`knownBotIds`、自身与历史回填均不执行不回复（平台或 `knownBotIds` 机器人的指令形消息走管理指令入口并记为 `admin_command_handled`；机器人自身与 `isHistoryBackfill` 消息在运行时进入管理指令入口前即被排除），重复投递幂等且不重复升代。重置仅作用于当前单群并持久化跨重启/会话驱逐生效；同时间戳消息与旧代显式引用不回流新代上下文，旧防抖/思考/打字/重规划/语义判断及旧接续立即取消；已发出的在途消息仍按旧代次落库并计入真实发送频控、每日上限与预算保护，但不回流新代。确认回复记入新代，且遵守群静音、平台不可发、只读模式与发送上限保护；原始聊天历史、长期记忆、静音/活跃度状态与安全限制均完整保留。

> **`/reload`、`/persona`、`/models`、`/model` 与模型热重载边界说明**：`/reload` 接受无参、`persona` 或 `model`/`llm` 子参数；`/models` 精确无参（裸 `/model` 等价），`/model` 支持 `<slot> <[provider/]model>` 与 `reset [slot]`；其他参数按非法参数拦截（`/model` 非法参数对已授权管理员在可回复时返回用法提示，不回落普通群聊），非管理员、机器人、`knownBotIds`、自身与历史回填均不执行不回复（平台或 `knownBotIds` 机器人的指令形消息走管理指令入口并记为 `admin_command_handled`；机器人自身与 `isHistoryBackfill` 消息在运行时进入管理指令入口前即被排除），重复投递无副作用。`/reload` 无参同时重读人格文件与（若通过配置文件启动）模型配置：未配置人格文件时回复「当前未配置人格文件，无需刷新」，配置模型文件且模型版本变化或刷新失败时在人格回复后追加一行模型刷新状态；`/reload model` 强制重读磁盘配置，若失败保留上一版有效模型并返回固定错误分类，成功时提示是否保留/移除了临时覆盖；`/persona` 只读回复人格名称、版本、加载时间；`/models` 只读列出 `chat`、`vision`、`gate`、`memory`、`translate`、`embedding` 的生效 `provider/model`、未配置回退关系（`复用 chat`）、`[临时覆盖]` 标记、短版本哈希与最近刷新时间；`/model` 的 `<target>` 按第一个 `/` 切分，仅当首段精确匹配当前已配置的某个 `llm.providers[].name` 且剩余模型名非空时视为显式切换提供方，否则整个 `<target>` 作为当前槽位原提供方下的模型 ID（因此 `<model>` 可包含 `/`）；未配置的可选槽位未指定已存在 provider 时回退复用 `chat` 槽位的 provider（`embedding` 仅在 provider 为 `openai` 时允许，`systemone` 仅允许绑定 `gate`）；`/model reset` 清除临时覆盖恢复磁盘配置。所有群内回复与日志仅输出槽位名、`provider` 名称、`kind`、`model`、`protocolMode`、短版本哈希与固定错误分类，不泄露 `apiKey`、`baseUrl`、本地文件路径、人格正文或异常原文；模型配置热重载/失败/切换也不修改会话代次、长期记忆、静音/活跃度、预算或历史原文，且不解除禁言或只读状态；平台不可发时上述确认回复均跳过（不发送、不入库），管理员静音时 `/reload`、`/model`、`/persona` 的回复分别按既有策略跳过/放行，`/models` 只读查询照常回复；可发送时走同一管理员回复发送路径，遵守只读模式与发送上限保护。

> **`/mngr <token>` 一次性绑定边界说明**：`/mngr` 面向尚未成为管理员的群内真人成员（可带单个前置 `@bot`，如 `@机器人 /mngr adm_xxx`），仅在白名单/已接纳群内生效且按 `(platform, userId)` 持久化到 `<dataDir>/admin-principals.json`（不修改 SQLite、不改 `PRAGMA user_version`）；同一 `(platform, userId)` 再次绑定会回复「你已是本实例管理员，无需重复绑定（本次一次性令牌已核销）」。令牌单次有效：内核校验成功后先删除 `admin-claim.json` 再写入动态管理员；错误尝试累计 5 次即销毁令牌，过期、格式损坏或已消费均拒绝绑定并给出固定中文提示（不存在待认领令牌且非管理员时完全静默防刷屏）；`sim-nick:*` 昵称临时 ID 不消耗令牌（回复提示显式指定稳定 userId），空 userId、`knownBotIds`、平台机器人、自身与历史回填均不消耗令牌且不回复。零明文泄露：运行时在入库、入站日志与后续会话上下文之前把 `/mngr` 后的参数（含多余参数）替换为 `[REDACTED]`，令牌明文与错误尝试均不会写入 `ir1s.db`、日志或模型上下文；成功绑定时记录脱敏 `info` 日志 `event=admin_claimed`（不含 token，未开 `showContent` 时缩写 userId）。`/mngr` 绑定成功与失败提示在管理员静音时仍可回复（平台不可发时仍按统一策略跳过），后续管理员指令按动态管理员实时鉴权，`ir1s admin revoke` 撤销后下一条消息自动生效。

> **模型配置自动热重载**：通过 `--config`、`--bot`、环境变量或自动发现 `config.yaml`/`config.local.yaml` 启动时，运行时在每条非管理指令入站消息处理前轻量 `stat` 比对受监控配置文件的 `mtimeMs`/`size`，未变化时直接复用当前模型快照（不重复解析）；文件变化时重新加载校验 `llm` 节，原子更新各槽位客户端、协议模式与窗口/输出上限（含新增/移除 `embedding` 等可选槽位）。同时热重载运行配置：`humanize`（含打字/媒体延迟与帮助类回答免延迟设置）实时下发给所有在线群会话与新会话，`qqbot.readAllMessages` 实时更新 `QqbotAdapter.capabilities.canReadAllMessages` 并在发生变化时输出脱敏 `info` 日志 `event=runtime_config_reloaded`（`component=config`，`[runtime][config] 运行配置已热重载 ...`）。解析或校验失败时保留上一版有效模型与运行配置并输出脱敏分类 `warn` 日志（`event=llm_refresh_failed`，仅含固定 `category`），新引入的 provider 密钥会同步合并进日志脱敏集合；通过测试/内存直接传入 `config` 且无配置文件来源时，`/reload` 文案与既有单测行为保持完全一致。

### 4.2 记忆指令（仅在 `memory.enabled: true` 时生效）

> **重要**：当 `memory.enabled: false`（默认值）时，以下 **全部 5 条记忆指令均不作为记忆命令执行**——不会拦截，而是按普通群聊消息入库并继续进入发言门控（例如带 `@机器人` 等仍可能按普通聊天被回复）。

仅 `memory.enabled: true` 时启用，且均为精确匹配（无中文别名；两段式指令多出一个词即视为普通消息）：

| 指令            | 权限                      | 作用与副作用                                                                               |
| --------------- | ------------------------- | ------------------------------------------------------------------------------------------ |
| `/memory`       | 管理员（精确 1 词）       | 只读查看本群摘要更新时间、成员备注数与本小时 token 用量                                    |
| `/forget group` | 管理员（精确 2 词）       | **不可逆**清空本群摘要与全部成员备注，置空水位防旧消息重摘；不动聊天原文与成员退出表       |
| `/memory me`    | 任意真人成员（精确 2 词） | 只读查看自己当前的成员备注或退出状态（`profiles.enabled: false` 时仍可用并会附带关闭提示） |
| `/forget me`    | 任意真人成员（精确 2 词） | **不可逆**删除自己的成员备注并登记退出，之后不再记录备注（但后续发言仍可能匿名参与群摘要） |
| `/remember me`  | 任意真人成员（精确 2 词） | 撤销退出标记以重新加入备注记录（之前已删除的备注不会恢复）                                 |

## 5. 群记忆离线 CLI（`memory`）

强制使用 `--bot <目录>`，不支持 `-c`：

```bash
ir1s memory show --bot ./bots/bot-a
ir1s memory show --bot ./bots/bot-a --group GROUP_ID --platform qqbot
ir1s memory forget --bot ./bots/bot-a --group GROUP_ID --user USER_ID
```

| 子命令                                                                                                          | 锁与运行要求                          | 说明与副作用                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory show --bot <dir> [--group <id>]`（`--platform`：`sim` \| `onebot11` \| `qqbot`）                        | **无锁只读**，bot 运行中也可执行      | 打印配置开关、小时用量、逐群摘要/备注/已退出人数（自动剥离控制字符）；不支持 `--yes` 与 `--user`                                                                                      |
| `memory forget --bot <dir> --group <id> [--user <uid>] [--yes]`（`--platform`：`sim` \| `onebot11` \| `qqbot`） | **获取 `dataDir` 独占锁**，须先停 bot | `--group` 必填；`--platform` 省略时取配置 `adapter`；传 `--user` 仅删该成员备注并登记退出，省略 `--user` 清空整群摘要与备注；非交互必须加 `--yes`；**不可逆**且不动 `messages` 原文表 |

## 6. 扩展与内置工具管理（`ext`）

强制使用 `--bot <目录>`，不支持 `-c`：

```bash
ir1s ext list --bot ./bots/bot-a
ir1s ext show EXT_ID --bot ./bots/bot-a
ir1s ext approve EXT_ID --bot ./bots/bot-a
ir1s ext revoke EXT_ID --bot ./bots/bot-a
```

| 子命令                                 | 锁与运行要求                                      | 说明与副作用                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ext list --bot <dir>`                 | **无锁只读**，bot 运行中可查                      | 列出 `extensions.yaml` 条目、状态（内置/已确认/未确认/清单已变更等）、版本与哈希前 12 位                                                                          |
| `ext show <id> --bot <dir>`            | **无锁只读**，bot 运行中可查                      | 展示工具清单、权限声明、本机实际限制与只读启动预检结果                                                                                                            |
| `ext approve <id> --bot <dir> [--yes]` | 第三方扩展需**获取 `dataDir` 独占锁**，须先停 bot | 对当前 `manifest.json` 规范 SHA-256 哈希写入确认记录（非交互必须加 `--yes`）；内置扩展（`translate` / `web-search`）无需确认直接退出 `0`；改确认后须重启 bot 生效 |
| `ext revoke <id> --bot <dir>`          | **获取 `dataDir` 独占锁**，须先停 bot             | 删除该扩展全部确认记录（无记录亦退出 `0`）；重启 bot 后生效                                                                                                       |

注：扩展与内置工具仅在 `ir1s run --bot <dir>` 且 `tools.enabled: true`（默认 `false`）时装载；`tools.enabled: false` 时完全不读 `extensions.yaml`。

## 7. 表情包库、离线群状态恢复与消息清理（`stickers` / `groups` / `db`）

### `stickers`：查看或移除本地表情包

```bash
ir1s stickers list --bot ./bots/bot-a
ir1s stickers list -c ./config.local.yaml
ir1s stickers remove HASH_PREFIX --bot ./bots/bot-a
```

- **加锁与迁移注意**：`list` 与 `remove` **均会获取 `dataDir` 独占锁并通过正常可写方式打开 `ir1s.db`**——若数据库尚未创建会建库，若版本较旧会执行结构迁移；同一 `dataDir` 有 bot 运行时会因锁冲突失败，需先停 bot。
- `list` 输出总数、总字节、格式、分类、情绪标签与次数（不含完整群 ID 与发送者）；`remove` 按 1~64 位十六进制哈希前缀**不可逆删除** `dataDir/stickers/` 文件并写入拉黑墓碑阻止再次收录（匹配多条时要求提供更长前缀）。

### `groups`：离线查看群状态与显式恢复单个 QQBot 遗留 `removed`

> **长测中请勿使用**：仅在长测或 bot 进程**完全停止**后于本机离线使用（`status` 与 `recover` 均不要在长测运行期间执行）；绝不接管或中断运行中实例，不引入任何群聊或在线解锁命令。

长测结束后，可从项目根目录直接运行源码（也可在全局安装或 `npm link` 后将 `node --import tsx src/cli/bin.ts` 替换为 `ir1s`；独立 bot 实例请将 `--db` 换为 `./bots/<实例>/data/ir1s.db`）：

```bash
# 1. 只读查看脱敏短选择器、可核对的时间与群状态（不写库、不联网、不读配置）
node --import tsx src/cli/bin.ts groups status --db ./data/qqbot-marathon/data/ir1s.db

# 2. 复制目标群精确选择器做只读预览（默认预览或显式 --dry-run，不写库）
node --import tsx src/cli/bin.ts groups recover --db ./data/qqbot-marathon/data/ir1s.db --group qqbot:0123456789abcdef
node --import tsx src/cli/bin.ts groups recover --db ./data/qqbot-marathon/data/ir1s.db --group qqbot:0123456789abcdef --dry-run

# 3. 仅在你本人已核实机器人确已重新入群且已停止 bot 后，显式追加 --confirm 执行单行写入
node --import tsx src/cli/bin.ts groups recover --db ./data/qqbot-marathon/data/ir1s.db --group qqbot:0123456789abcdef --confirm
```

| 子命令                                                                | 锁与要求                      | 行为与副作用                                                                                                                                                                 |
| --------------------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groups status --db <file>`                                           | 无锁只读                      | 输出脱敏稳定短选择器（`qqbot:<16位小写十六进制>`）、发送状态、管理员静音、活跃度覆盖、状态时间/更新时间及入库消息统计；不打印原始群 ID、配置或路径                           |
| `groups recover --db <file> --group <精确选择器>`（或加 `--dry-run`） | 无锁只读（默认预览）          | 校验目标为唯一 `qqbot` 且仍为 `removed` 后输出变更前后预览与人工核验提醒，绝不写库、绝不误建库                                                                               |
| `groups recover --db <file> --group <精确选择器> --confirm`           | **获取真实 `dataDir` 独占锁** | 事务内重查并执行条件单行 `UPDATE`，严格仅将该 `qqbot` 目标行由 `removed` 改为 `sendable` 且时间戳不可回退；保留 `admin_muted`、`activity_override`、平台 `muted` 及其他行/表 |

**严格边界与核验责任**：

- **无法代为核验重新入群**：`groups` 为本地离线工具，**不能替用户核验机器人是否已重新入群**；显式传入 `--confirm` 即代表使用者本人已核实该群重新入群。
- **同实例核对与多个 `removed` 禁猜选**：`recover` 传入的 `--db` **必须与此前执行 `status` 时为同一实例数据库**；若库中同时存在多个 `removed` 记录且无法通过状态时间、更新时间与入库消息记录确定哪一条对应目标群，**请勿猜选**。
- **不读配置、不联网、不建库不迁移、勿手删旁文件**：`--db` 必须显式指向已有的本地 SQLite 实例库文件（解析真实路径，绝不新建库、不初始化、不迁移、不读取任何配置文件或 `IR1S_*` 环境变量、不联网）；若库版本不是 `17`、表结构不符或存在 `-wal`/`-shm`/`-journal` 旁文件，均拒绝执行且不触碰旁文件。**出现旁文件时须先正常停止进程并等待数据库干净关闭，切勿手删旁文件**。
- **精确单选与冲突拒绝**：`--group` 必须精确匹配 `status` 输出的 `qqbot:<16位小写十六进制>` 选择器，拒绝前缀、大小写不符、原始群 ID、非 `qqbot` 选择器、多选/通配符、重复传参以及 `--dry-run` 与 `--confirm` 同时传入；所有报错与输出均脱敏，不回显原始标识或路径。
- **运行中拒写与事务原子性**：`--confirm` 先获取真实 `dataDir` 独占锁，运行中实例持锁时直接拒写；目标当前若已为 `sendable`（含重复执行）或为 `muted`（平台禁言）均拒绝写入并退出 `1`，不改动时间戳或数据库内容；事务内校验总变更行数严格为 `1`，写入过程中发生任何异常或非预期连带修改均自动回滚并释放锁。

### `db`：离线统计与清理 `messages` 原文

```bash
ir1s db preview --db ./bots/bot-a/data/ir1s.db --days 30
ir1s db prune --db ./bots/bot-a/data/ir1s.db --days 30
```

| 子命令                                | 锁与要求                                   | 行为与不可逆影响                                                                                                                                               |
| ------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db preview --db <file> --days <int>` | 无锁只读                                   | 按消息时间统计全库总行数与严格早于 `days * 24h` 前的行数（含撤回与占位行）；只输出数字，不改任何数据                                                           |
| `db prune --db <file> --days <int>`   | **获取 `dataDir` 独占锁**，需交互 TTY 终端 | 重新预览后要求输入 `DELETE <六位数字>` 确认（不接受 `--yes` 或管道）；事务内删除旧消息、`messages_fts` 全文索引与 `message_media` 关联，并记录成员最近活动时间 |

**严格限制与副作用**：

- `--db` 必须是已有的本地库文件，`--days` 为正整数；**不支持 `--db=...` / `--days=...` 写法或重复传参**。
- 同目录若存在 `-wal`、`-shm` 或 `-journal` 旁文件，两条命令均会拒绝执行（须正常停止进程并关闭数据库，**切勿手删旁文件**）。
- `prune` 要求库结构版本为 `17`（不自动迁移旧库）；**删除不可撤销**，不执行压缩，也不清理已生成的群摘要、成员备注、退出记录或媒体文件；执行前务必先备份已正常关闭的数据库。

## 8. 隐私与副作用总览

- **默认保守开关**：`qqbot.allowSend`（`false`）、`qqbot.allowAllGroups`（`false`）、`tools.enabled`（`false`）、`memory.enabled`（`false`）、`memory.profiles.enabled`（`false`）、`stickers.enabled`（`false`）、`stickers.send.enabled`（`false`）默认全关；`groups.allowlist` 默认为空（拒绝所有群）；聊天原文默认不自动清理。
- **高风险操作前核对**：`db prune`、`groups recover --confirm`、`memory forget`、群内 `/forget group` / `/forget me`、`stickers remove`、`ext revoke`、`set-secret --force` 均会修改、删除或覆盖状态，执行前确认目录、目标群与备份；`run --verbose --show-content` 会打印完整群聊正文与完整 `openid`，排查结束立即关闭。

## 附录 A：已暂停的 `capture` 与 `capture-anon`

> LLBot / OneBot 相关工作已**无限期暂停**，不再扩展、不再测试；下列命令仅从旧版迁移保留，供已有只读工具查用。

### `capture`：OneBot 11 正向 WebSocket 只读采集

```bash
export LLBOT_TOKEN="your-token"
ir1s capture --ws ws://127.0.0.1:3001 --token-env LLBOT_TOKEN
ir1s capture --ws ws://127.0.0.1:3001 --token-file ~/.config/ir1s/llbot.token --token-mode query
ir1s capture --ws ws://127.0.0.1:3001 --out ./my-capture --max-bytes 1048576
```

- **严格只读**：仅接收并按 JSONL 滚动落盘（与 `--bot` 无关，默认放在 `IR1S_DATA_DIR` 或系统全局默认数据目录下的 `capture/`），代码中不含发送动作帧路径；断线指数退避重连，`Ctrl+C` 优雅刷新退出。
- **选项**：`--ws <url>`（必填，`ws://` 或 `wss://`）；`--token-env` 与 `--token-file` 互斥（令牌绝不进日志）；`--token-mode` 可选 `header` / `query` / `both`（默认 `header`）；`--token-query <param>`（默认 `access_token`）；`--out <dir>`；`--max-bytes`（默认 `10485760`）；`--max-total-bytes`（默认 `104857600`）；`--max-frame-bytes`（默认 `8388608`）。

### `capture-anon`：抓取样本匿名化与泄露扫描

```bash
ir1s capture-anon ./my-capture/capture-0001.jsonl --out ./test/fixtures/onebot11
ir1s capture-anon ./my-capture/capture-0001.jsonl --out ./test/fixtures/onebot11 --keep-map /tmp/ir1s-anon-map.json
```

- **选项**：`<抓取文件或目录>`（必填）；`--out <dir>`（必填，输出 `*.anon.jsonl`）；`--keep-map <path>`（可选保存映射表，**禁止落在仓库目录内**）；`--skip-bad-lines`（跳过半行/坏行并统计）；`--allow-numeric-key <k>`（可重复或逗号分隔放行非敏感数字键）。
- **隐私警告**：原始抓取文件含真实 QQ 号、昵称、群号与群聊内容，只保留在本机数据目录，切勿提交 Git 或直接发给他人；使用或分享前必须经过 `capture-anon` 并通过泄露自检。
