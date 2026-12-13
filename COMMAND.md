# iR1s 指令手册

> 相关文档：[README.md](README.md) · [DEVELOP.md](DEVELOP.md) · [DETAIL.md](DETAIL.md)

本文按任务整理了 `ir1s` CLI 子命令与群内指令的语法、关键参数与副作用。命令统一写作 `ir1s`；源码目录未 `npm link` 时可替换为 `node dist/cli/bin.js` 或 `npx tsx src/cli/bin.ts`，`.tgz` 本地安装目录可替换为 `./node_modules/.bin/ir1s`（Windows PowerShell 为 `.\node_modules\.bin\ir1s.cmd`）。

所有示例路径、ID 与变量名均为合成占位，请替换为本机值，勿在命令行或配置中填入真实密钥。

## 0. 全局规则与退出码

| 规则                         | 说明                                                                                                                                                                                  |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 严格参数解析                 | 未知选项、多余位置参数、互斥选项组合或空值都会报错并退出 `1`                                                                                                                          |
| `-h` / `--help`              | 打印完整帮助并退出 `0`（不带子命令时同样打印帮助；`db` 有独立参数解析）                                                                                                               |
| `-v` / `--version`           | 打印 `iR1s v<版本号>` 并退出 `0`                                                                                                                                                      |
| `-c` / `--config` 与 `--bot` | 全局互斥；`doctor` / `run` / `stickers` 可二选一或自动发现；`sim --llm` 仅支持 `-c`（不支持 `--bot`）；`set-secret` 支持 `--bot`（省略则写入用户目录）；`ext` / `memory` 必填 `--bot` |
| 通用退出码                   | `0` 成功；`1` 参数错误、检查失败、锁冲突或拒绝执行；`set-secret` 在 Windows 下另有退出码 `2`                                                                                          |

## 1. 按任务速查子命令

| 任务目标                           | 子命令                     | 是否联网                                                                           | 是否写盘                                                                   |
| ---------------------------------- | -------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| 初始化独立 bot 目录                | `init-bot`                 | 否                                                                                 | 是（创建骨架目录与模板文件）                                               |
| 安全录入密钥文件                   | `set-secret`               | 否                                                                                 | 是（原子写入密钥文件）                                                     |
| 自检环境、配置与连通性             | `doctor`                   | **是**（默认 `GET` 探测 LLM `baseUrl`；`--online` 增查 QQ；`--vision` 调视觉模型） | **是**（默认在 `dataDir` 建删 `.tmp` 探针文件）                            |
| 离线试跑 / 交互调对话              | `sim`                      | 无 `--llm` **否**；带 `--llm` **是**（调 LLM / 工具）                              | 无 `--llm` **否**；带 `--llm` **是**（写库与缓存）                         |
| 启动机器人运行时                   | `run`                      | 视适配器而定（`sim` 调 LLM；`qqbot` 连网关与 LLM）                                 | 是（持 `dataDir` 锁、写 `ir1s.db` 与缓存）                                 |
| 获取群 `group_openid` / 抓原始事件 | `qqbot-probe`              | 是（只读鉴权与 WS）                                                                | 是（写原始帧 JSONL）                                                       |
| 查看或授权扩展                     | `ext`                      | 否（扩展运行在 `run --bot`）                                                       | `list`/`show` 否；`approve`/`revoke` 是                                    |
| 查看或清空群记忆                   | `memory`                   | 否                                                                                 | `show` 否；`forget` 是                                                     |
| 查看或移除表情包                   | `stickers`                 | 否                                                                                 | `list` 加锁开库（不存在或旧版时可能建库或迁移）；`remove` 另删文件并写墓碑 |
| 统计或清理旧聊天记录               | `db`                       | 否                                                                                 | `preview` 否；`prune` 不可逆删库行                                         |
| 已暂停的 OneBot 采集工具           | `capture` / `capture-anon` | 见附录 A                                                                           | 见附录 A                                                                   |

## 2. 初始化目录与管理密钥

### `init-bot`：生成独立 bot 实例目录

```bash
ir1s init-bot ./bots/bot-a
```

- **作用**：生成 `config.yaml`、`persona.md`、`extensions.yaml`、`data/` 与 `secrets/`（POSIX 权限 `0700`/`0600`，Windows 尝试对 `data/` 与 `secrets/` 收紧 ACL）。
- **限制与副作用**：只接收一个目录参数，不接受任何选项；若目标目录已存在 `config.yaml`、`config.local.yaml`、`persona.md` 或 `extensions.yaml`，拒绝覆盖并退出 `1`。若同级其他 bot 配置引用相同 `dataDir`，会输出锁冲突警告。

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

运行约束：`groups.allowlist` 必须非空；`qqbot` 适配器还必须配置 `qqbot.enabled: true`（或 `IR1S_QQBOT_ENABLED=true`）与非空 `appId` / `secret*`，且默认 `qqbot.allowSend: false`（严格只读）。按 `Ctrl+C` 优雅退出。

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

## 4. 群内管理与记忆指令

群内指令由确定性入口直接处理（不经模型门控），前缀取 `admin.commandPrefix`（默认 `/`），指令词不区分大小写。消息正文仅允许纯文本或单个前置 `@bot`（不能含其他 `@`、`@全体` 或图片/引用段）；机器人自身、`knownBotIds`、`isHistoryBackfill` 与非白名单群一律忽略。

### 4.1 管理员指令（始终可用，按 `admin.users` 鉴权）

严格按 `(platform, userId)` 匹配 `admin.users`；`sim` 默认推导的 `sim-nick:*` 禁止鉴权，必须用 `[uid:...]`。

| 指令（含中文别名）                                                        | 权限   | 作用与副作用                                                |
| ------------------------------------------------------------------------- | ------ | ----------------------------------------------------------- |
| `/mute`、`/静音`                                                          | 管理员 | 立即清空本群待发计划并暂停门控（状态持久化到库）            |
| `/unmute`、`/恢复`、`/解除静音`                                           | 管理员 | 解除静音，恢复本群正常门控                                  |
| `/usage`、`/用量`                                                         | 管理员 | 读取 `BudgetLedger`，回复当日全局与本群已用/预留/上限 token |
| `/activity`（可选 `quiet` \| `normal` \| `lively`）、`/活跃度`、`/status` | 管理员 | 无参数时查看本群状态；带档位时切换本群活跃度（持久化到库）  |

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

## 7. 表情包库与离线消息清理（`stickers` / `db`）

### `stickers`：查看或移除本地表情包

```bash
ir1s stickers list --bot ./bots/bot-a
ir1s stickers list -c ./config.local.yaml
ir1s stickers remove HASH_PREFIX --bot ./bots/bot-a
```

- **加锁与迁移注意**：`list` 与 `remove` **均会获取 `dataDir` 独占锁并通过正常可写方式打开 `ir1s.db`**——若数据库尚未创建会建库，若版本较旧会执行结构迁移；同一 `dataDir` 有 bot 运行时会因锁冲突失败，需先停 bot。
- `list` 输出总数、总字节、格式、分类、情绪标签与次数（不含完整群 ID 与发送者）；`remove` 按 1~64 位十六进制哈希前缀**不可逆删除** `dataDir/stickers/` 文件并写入拉黑墓碑阻止再次收录（匹配多条时要求提供更长前缀）。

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
- `prune` 要求库结构版本为 `15`（不自动迁移旧库）；**删除不可撤销**，不执行压缩，也不清理已生成的群摘要、成员备注、退出记录或媒体文件；执行前务必先备份已正常关闭的数据库。

## 8. 隐私与副作用总览

- **默认保守开关**：`qqbot.allowSend`（`false`）、`tools.enabled`（`false`）、`memory.enabled`（`false`）、`memory.profiles.enabled`（`false`）、`stickers.enabled`（`false`）、`stickers.send.enabled`（`false`）默认全关；`groups.allowlist` 默认为空（拒绝所有群）；聊天原文默认不自动清理。
- **高风险操作前核对**：`db prune`、`memory forget`、群内 `/forget group` / `/forget me`、`stickers remove`、`ext revoke`、`set-secret --force` 均会删除或覆盖状态，执行前确认目录与备份；`run --verbose --show-content` 会打印完整群聊正文与完整 `openid`，排查结束立即关闭。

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
