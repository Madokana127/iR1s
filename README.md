# iR1s

让大模型加入 QQ 群聊的 TypeScript / Node.js 独立工具：读取群消息（含图片与表情）、自主决定发言或沉默、拟人化分句与打字节奏输出，并计划提供少量实用功能。包与命令行名称为 `ir1s`。

> 相关文档：[安全政策（SECURITY.md）](SECURITY.md) · [贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md) · [示例配置](config.example.yaml)

## 当前能力与阶段

以当前仓库代码为准（`src/`）：

- **已完成（M0–M4 及官方 QQ Bot 适配器）**：
  - **核心骨架与 CLI（M0）**：YAML 配置加载与 `IR1S_*` 环境变量覆盖、基于 `node:sqlite` 与 FTS5 的本地存储及数据目录独占锁、统一事件模型、OpenAI 兼容与 Anthropic 模型客户端、`sim` 模拟群聊适配器，以及 `init-bot`、`set-secret`、`doctor`、`run` 等 CLI 命令。
  - **对话内核与预算风控（M1）**：零模型成本发言门控（防抖、按群活跃度抽样、冷却与点名配额）、单模型结构化应答（`tools` / `json` 协议模式、`send_messages` / `stay_silent`）、拟人化输出（断句、打字延迟、引用 / `@` 与相似去重）、群会话重规划与撤回/编辑失效处理、确定性管理员指令（`/mute`、`/unmute`、`/usage`、`/activity`）、每日 token 预算账本与账号/群/全局发送调度器。
  - **官方 QQ Bot 适配器（`qqbot`）**：WebSocket 网关接入、只读探针（`ir1s qqbot-probe`）、群消息与附件入站归一化、默认严格只读（`qqbot.allowSend: false`）与被动/主动发送限流。
  - **媒体管线、识图与表情包（M3）**：入站图片安全下载（HTTPS、域名白名单、私网/回环地址与 DNS 重绑定拦截、动图首帧提取）与哈希缓存、视觉模型生成图片描述、本地表情包库管理（`ir1s stickers list` / `remove`）及回复时发送表情包。
  - **个人号前期准备（仅只读工具）**：OneBot 11 正向 WebSocket 只读原始帧采集（`ir1s capture`）与匿名化/泄露扫描工具（`ir1s capture-anon`）。
  - **内置工具（M4-4，工具总开关默认关闭）**：`translate`（可选 `llm.slots.translate`，缺省回退 chat）与 `web_search`（Tavily / DeepSeek 服务商，`search:` 配置节）；翻译与 DeepSeek 搜索走每日 token 预算账本，Tavily 搜索只受每日尝试次数上限约束，结果统一按不可信数据处理。
  - **第三方 MCP 扩展（M4-2 / M4-3，工具总开关默认关闭）**：`extensions.yaml` 与 `manifest.json` 严格校验、清单哈希绑定用户确认（`ir1s ext list/show/approve/revoke`）、按群启用、`ir1s run --bot` 在 `tools.enabled: true` 时懒启动 MCP 子进程（Node `--permission` 加固、软链接扫描、最小环境、超时/退避/空闲回收，详见 `docs/m4-tools-design.md`）。
  - **群聊记忆（M4-5，默认关闭）**：按群滚动摘要与可选成员备注、每小时 token 上限、宿主隐私过滤；支持成员/管理员聊天命令（`/memory me`、`/forget me`、`/remember me`、`/memory`、`/forget group`），以及 `ir1s memory show|forget --bot` 与 `doctor` 检查（详见 `docs/m4-memory-design.md`）。
- **无限期暂停**：LLBot 和 OneBot 相关工作已暂停，保留现有只读工具。`ir1s run` 仅支持 `sim` 与 `qqbot`。

## 快速开始

### 环境要求

- **Node.js**：`^24.0.0 || >=26.0.0`（Node 24 LTS 或 `>= 26` 正式版，需支持内置 `node:sqlite` 与 SQLite FTS5；不支持奇数版本 Node 25 与预发布版）
- **操作系统**：Windows / macOS / Linux

### 本地安装包（可选）

已有 `.tgz` 文件时，直接按下方对应系统的步骤安装。包内包含 `ir1s` 命令和示例剧本。请先安装符合上方要求的 Node.js 和 npm。安装依赖时可能需要联网，示例回放可离线运行，无需 QQ 账号、密钥或 LLBot。

自行打包时，请在全新的源码副本中运行以下命令，避免把旧 `dist/` 文件带进包里。Windows PowerShell 可用 `npm.cmd` 替代 `npm`。项目保留 `private: true`，`npm pack` 只生成本地文件。

```bash
npm ci
npm run build
npm pack
```

从存放 `ir1s-0.1.0.tgz` 的目录运行下面一组命令。若版本不同，请替换文件名和预期版本号。示例使用新建的临时目录，无需管理员权限或全局安装。

#### Windows（PowerShell）

直接从 WSL 共享路径安装时，npm 可能会报 `tarball ... seems to be corrupted`。下面的命令先把安装包复制到 Windows 本地临时目录，再装到单独的空目录里。

```powershell
$archive = (Resolve-Path -LiteralPath './ir1s-0.1.0.tgz' -ErrorAction Stop).Path
$folder = Join-Path $env:TEMP ("ir1s test " + [guid]::NewGuid())
$installDir = Join-Path $folder 'local install'
New-Item -ItemType Directory -Path $installDir -ErrorAction Stop | Out-Null
$localArchive = Copy-Item -LiteralPath $archive -Destination $folder -PassThru -ErrorAction Stop
Set-Location -LiteralPath $installDir -ErrorAction Stop
npm.cmd install --prefix . --no-save --no-audit --no-fund "$($localArchive.FullName)"
if ($LASTEXITCODE -ne 0) { throw '安装失败，请检查 npm 输出。' }
.\node_modules\.bin\ir1s.cmd --version
.\node_modules\.bin\ir1s.cmd --help
.\node_modules\.bin\ir1s.cmd sim --script .\node_modules\ir1s\examples\sim-demo.jsonl
```

#### macOS（终端）

```bash
archive="$PWD/ir1s-0.1.0.tgz"
folder=$(mktemp -d "${TMPDIR:-/tmp}/ir1s test.XXXXXX") && cd "$folder" &&
  npm install --prefix . --no-save --no-audit --no-fund "$archive"
./node_modules/.bin/ir1s --version
./node_modules/.bin/ir1s --help
./node_modules/.bin/ir1s sim --script ./node_modules/ir1s/examples/sim-demo.jsonl
```

#### macOS 验证清单

- 用 `sw_vers -productVersion`、`uname -m`、`node --version` 和 `npm --version` 记录测试环境。
- 确认 `--version` 输出 `iR1s v0.1.0`，`--help` 列出 `sim` 和 `init-bot`。
- 确认输出包含「剧本回放完成」，紧接着运行 `echo $?` 应显示 `0`。
- 可选运行 `./node_modules/.bin/ir1s init-bot ./demo`，核对 `demo` 下的 `config.yaml`、`persona.md`、`extensions.yaml`、`data/` 和 `secrets/`。

以上步骤供实机验证。临时目录仅用于试跑，长期使用请在自己的持久目录安装，并将机器人数据存放在 `node_modules` 之外。

### 源码方式：安装、初始化与只读试跑

```bash
# 1. 安装依赖并编译构建（bin 入口指向 ./dist/cli/bin.js）
npm install
npm run build
# 可选：全局链接 ir1s 命令；若跳过此步，下文命令中的 ir1s 可替换为 node dist/cli/bin.js 或 npx tsx src/cli/bin.ts
npm link

# 2. 初始化独立 bot 目录（生成 config.yaml、persona.md、extensions.yaml、data/、secrets/）
ir1s init-bot ./bots/my-qqbot

# 3. 安全写入 QQ Bot AppSecret（交互式隐藏输入并自动收紧权限；不要把密钥写进 YAML）
ir1s set-secret qqbot.secret --bot ./bots/my-qqbot
```

4. **获取白名单 `group_openid` 并填写配置**：官方 QQ Bot 协议不提供数字 QQ 群号，白名单须填写 `group_openid`。先用只读探针在测试群内抓一条消息获取 `group_openid`：

```bash
ir1s qqbot-probe --app-id <你的AppID> --secret-file ./bots/my-qqbot/secrets/qqbot.secret --list-groups
```

编辑 `./bots/my-qqbot/config.yaml`（或同目录仅本机保留的 `config.local.yaml`），填写：

- `adapter: qqbot`
- `llm.providers` 与 `llm.slots`（`chat`、`vision` 槽位；API 密钥建议通过环境变量如 `OPENAI_API_KEY` 提供）
- `groups.allowlist`（填入探针输出的 `group_openid`）
- `qqbot.enabled: true`、`qqbot.appId: "<你的AppID>"`、`qqbot.secretFile: ./secrets/qqbot.secret`（保持默认 `qqbot.allowSend: false` 严格只读）

5. **环境自检与只读试跑**：

```bash
# 离线自检（校验配置、密钥文件可读性与权限、白名单、人设与预算；加 --online 可额外测试 QQ 接口连通性）
ir1s doctor --bot ./bots/my-qqbot

# 严格只读试跑：接收真实群消息并运行门控与大模型，通过 --verbose 观察“想说什么”，绝不向外发消息
ir1s run --bot ./bots/my-qqbot --verbose
```

若暂时没有 QQ Bot 凭证，也可以直接用内置模拟群聊剧本体验（无需联网或 QQ 账号）：

```bash
ir1s sim --script examples/sim-demo.jsonl
```

## 风险与合规声明

- **第三方协议端 / 个人号风险**：使用第三方协议端存在风控、限制登录甚至封号风险，协议端生态亦可能随时中断。
- **官方 QQ Bot 合规责任**：使用官方 QQ Bot 接入时，涉及平台服务协议与运营规范的义务（如 AIGC 所用大模型国内备案、向用户告知以及违法违规内容过滤等）由部署方与运营方自行核对并承担责任。
- **默认严格只读**：机器人在默认配置下严格只读（`qqbot.allowSend: false` 且 `groups.allowlist` 默认为空拒绝所有群）。开启真实群发消息前，**请务必先完整阅读下方的 [安全与合规红线（开启发送前必读）](#6-安全与合规红线开启发送前必读) 小节**。

## 许可证一句话

本项目以 **AGPL-3.0-or-later** 开源发布，详见 [`LICENSE`](LICENSE) 与文末 [许可证](#许可证) 小节（修改程序并通过网络向他人提供交互服务时，须依法向用户提供修改版对应源码）。

---

## 环境要求

- **Node.js**：见 `package.json` 的 `engines.node`（`^24.0.0 || >=26.0.0`，即 Node 24 LTS 或 >= 26 正式版；不含奇数版本 Node 25 与预发布版，需支持内置 `node:sqlite` 与 SQLite FTS5）
- **操作系统**：Windows / macOS / Linux（npm scripts 与路径处理均为跨平台实现）

## 开发命令

安装依赖：

```bash
npm install
```

本地安装可执行命令 `ir1s` / `npm link` 时，**务必先编译构建**（`bin` 指向 `./dist/cli/bin.js`）：

```bash
npm run build
npm link
```

常用开发与检查命令：

```bash
# 直接运行 CLI（无需预先编译）
npm run dev -- --help
npm run dev -- --version
npm run dev -- doctor --config config.example.yaml
npm run dev -- sim
npm run dev -- sim --script examples/sim-demo.jsonl
npm run dev -- sim --llm --config config.local.yaml --verbose
npm run dev -- sim --llm --config config.local.yaml --script examples/sim-eval.jsonl --verbose
npm run dev -- run --config config.local.yaml --verbose

# 或通过 npx tsx 运行
npx tsx src/cli/bin.ts --help
npx tsx src/cli/bin.ts doctor --config config.example.yaml
npx tsx src/cli/bin.ts sim --script examples/sim-demo.jsonl
npx tsx src/cli/bin.ts sim --llm --config config.local.yaml --verbose

# 类型检查
npm run typecheck

# 运行测试
npm test

# 代码规范检查
npm run lint

# 代码格式化 / 格式校验
npm run format
npm run format:check

# 运行手动 LLM 冒烟脚本（需自行准备真实端点配置，不进自动测试）
npx tsx scripts/smoke-llm.ts --config config.local.yaml --slot chat

# 运行协议模式探测脚本（探测端点适合 tools 还是 json 模式，不进自动测试）
npx tsx scripts/probe-protocol.ts --config config.local.yaml --slot chat

# 运行发言门控参数校准脚本（离线 sim 剧本，不调用真实模型）
npx tsx scripts/calibrate-gate.ts

# 编译构建到 dist/
npm run build
```

## 模拟群聊联调与活跃度校准

### 1. 准备与自检

1. 复制 `config.example.yaml` 为 `config.local.yaml`，填写 `llm.providers`（协议、地址、密钥环境变量）、`llm.slots` 与 `groups.allowlist`（**默认空列表拒绝所有群**，`run` 必须至少配置一个群号）；可按需配置 `persona.file`（留空则使用内置中性默认人设）和 `admin.users`。
2. 运行自检（检查 Node、SQLite/FTS5、配置、数据目录、群白名单、人设文件是否超出上下文窗口、每日预算配置、管理员配置及端点连通性）：
   ```bash
   npx tsx src/cli/bin.ts doctor --config config.local.yaml
   ```
3. 探测端点对 `tools` 与 `json` 协议模式的支持度并按建议设置 `protocolMode`：
   ```bash
   npx tsx scripts/probe-protocol.ts --config config.local.yaml --slot chat
   ```

### 2. sim 手动联调（交互与剧本）

- 启动带完整 M1 对话内核的模拟群聊（强烈建议配合 `--verbose` 查看门控、应答与延迟详情；若 `groups.allowlist` 为空，可显式传入 `--group <群号>` 隐式放行本次模拟群）：
  ```bash
  npx tsx src/cli/bin.ts sim --llm --config config.local.yaml --group sim-group-1 --verbose
  ```
- 交互输入语法：
  - `[uid:userId] 昵称: 正文`：显式指定稳定 `userId`（省略 `[uid:...]` 时按昵称自动推导 `sim-nick:<昵称小写>`；省略昵称时默认为 `群友`）
  - `@机器人`、`@bot` 或 `@<人设名>`：触发结构化 `@` 点名（例如 `小明: @bot 今晚吃啥`）
  - `[reply:#编号]` 或 `[reply:消息ID]`：引用历史消息（终端每条消息会显示 `[#编号]`，例如 `小红: [reply:#2] 为啥这么说`）
  - `[img:路径或URL]` / `[sticker:路径或URL]`：附带图片或表情包标记
  - 退出：按 `Ctrl+C`（Windows / macOS / Linux 均支持 `SIGINT`/`SIGBREAK`/`SIGHUP` 优雅退出并持久化当日用量与记录，连续按两次将强制退出）或发送 EOF（`Ctrl+D` / `Ctrl+Z`）
- 回放内置评估剧本（含日常闲聊、点名提问与应保持沉默的无关话题）：
  ```bash
  npx tsx src/cli/bin.ts sim --llm --config config.local.yaml --group sim-group-1 --script examples/sim-eval.jsonl --verbose
  ```
- 连续运行守护入口（M1 默认接入 `sim` 适配器，要求 `groups.allowlist` 非空）：
  ```bash
  npx tsx src/cli/bin.ts run --config config.local.yaml --verbose
  ```

### 3. 确定性管理员指令（不经模型）

在 `admin.users` 中配置 `{ platform, userId }` 后（`sim` 默认按昵称推导 `sim-nick:<昵称小写>` 且**禁止用于管理员鉴权**），可在群内发送以下指令（严格按平台与稳定 `userId` 鉴权；`sim` 模式必须通过 `[uid:<userId>]` 或剧本里的显式 `userId` 指定管理员身份，支持开头带 `@bot` 如 `[uid:admin-1] 管理员: @bot /mute`）：

- `/mute`（或 `/静音`）：立即清空本群待发计划并暂停门控
- `/unmute`（或 `/恢复`）：恢复本群正常门控发言
- `/usage`（或 `/用量`）：直接读取账本输出当日全局与本群 token 用量及上限（单群上限默认不限）
- `/activity`（或 `/活跃度`，可带 `quiet | normal | lively`）：查看或临时切换本群活跃度档位与频率状态

## 原始事件采集（`ir1s capture`）

用于只读连接 OneBot 11 正向 WebSocket 协议端（如 LLBot），把收到的每一帧原样保存为 JSONL（含本地递增序号 `seq`、本地接收时间 `receivedAt`、帧类型与原始内容），作为后续编写协议解析夹具的真实样本来源：

```bash
# 从环境变量读取访问令牌（通过 Authorization: Bearer 头发送，绝不写入日志）
export LLBOT_TOKEN="your-token"
npx tsx src/cli/bin.ts capture --ws ws://127.0.0.1:3001 --token-env LLBOT_TOKEN

# 或从本地令牌文件读取（与 --token-env 互斥；自动去掉首尾空白与换行，绝不写入日志）
npx tsx src/cli/bin.ts capture --ws ws://127.0.0.1:3001 --token-file ~/.config/ir1s/llbot.token

# 若协议端要求通过 URL 查询参数传令牌（默认参数名 access_token，可用 --token-query 修改）
npx tsx src/cli/bin.ts capture --ws ws://127.0.0.1:3001 --token-file ~/.config/ir1s/llbot.token --token-mode query

# 自定义输出目录与单文件滚动大小（字节）
npx tsx src/cli/bin.ts capture --ws ws://127.0.0.1:3001 --out ./my-capture --max-bytes 1048576
```

安全写入令牌文件（不进终端历史记录，也不暴露给正在运行的其他进程；Windows / macOS / Linux 通用，自动设为仅当前用户可读写）：

```bash
npx tsx src/cli/bin.ts set-secret llbot.token
```

- 交互终端会隐藏输入并显示星号；如需从标准输入管道写入或覆盖已有文件，可用 `printf '%s' "$LLBOT_TOKEN" | npx tsx src/cli/bin.ts set-secret llbot.token --force`。
- 若使用 `--bot <目录>` 模式，可追加 `--bot ./bots/bot-a`，密钥将写入 `<bot目录>/secrets/llbot.token`。

- **严格只读**：采集器仅监听入站帧，代码中不包含任何发送动作帧的路径；断线后按指数退避自动重连；Windows / macOS / Linux 下均支持 `Ctrl+C` 优雅关闭并刷新文件。
- **默认输出路径**：数据目录下的 `capture/` 子目录（可用 `--out` 覆盖）。
- **匿名化工具（`ir1s capture-anon`）**：将抓取文件转换为可入库的测试夹具（稳定映射假值、保留消息段与事件结构、去除 `rkey`/令牌 URL 与个人隐私，并自动执行泄露扫描自检）：
  ```bash
  npx tsx src/cli/bin.ts capture-anon ./my-capture/capture-xxxx.jsonl --out test/fixtures/onebot11
  # 如需跨多批抓取保持同一映射表，可通过 --keep-map 指定仓库外路径（禁止落在仓库目录内）
  npx tsx src/cli/bin.ts capture-anon ./my-capture/capture-xxxx.jsonl --out test/fixtures/onebot11 --keep-map /tmp/ir1s-anon-map.json
  ```
- **隐私与安全警告（重要）**：**抓取文件包含真实 QQ 号、昵称、群号与群聊内容，只保留在本机数据目录。抓取文件不要提交到 Git 仓库，也不要直接发给别人，使用或分享前要先过匿名化工具（`ir1s capture-anon`）。**（`.gitignore` 已覆盖 `data/`、`capture/`、`capture-*.jsonl`、`config.yaml` 与 `config.local.yaml`。）

## 官方 QQ Bot 只读探针（`ir1s qqbot-probe`）

用于只读连接官方 QQ Bot OpenAPI 与 WebSocket 网关，验证测试群内能否收到全量群消息（`GROUP_MESSAGE_CREATE`）、图片与表情在事件体里的真实字段结构，并将每一帧原样保存为 JSONL：

```bash
# 从本地密钥文件读取 AppSecret（推荐 chmod 600；与 --secret-env 互斥）
npx tsx src/cli/bin.ts qqbot-probe --app-id <AppID> --secret-file ~/.config/ir1s/qqbot.secret

# 或从环境变量读取 AppSecret（绝不进日志、错误、落盘文件或摘要）
export QQBOT_SECRET="your-app-secret"
npx tsx src/cli/bin.ts qqbot-probe --app-id <AppID> --secret-env QQBOT_SECRET --duration 300

# 自定义输出目录（默认为数据目录下的 qqbot-probe/ 子目录）
npx tsx src/cli/bin.ts qqbot-probe --app-id <AppID> --secret-file ~/.config/ir1s/qqbot.secret --out ./my-qqbot-probe

# 可选：结束时列出收到的 group_openid（默认关闭；提示：group_openid 是群标识而非密钥，但请勿公开贴出，仅用于填白名单）
npx tsx src/cli/bin.ts qqbot-probe --app-id <AppID> --secret-file ~/.config/ir1s/qqbot.secret --list-groups
```

- **严格只读**：只允许调用 `POST /app/getAppAccessToken`、`GET /gateway` 与 WebSocket 的 `Identify`（默认仅订阅 `GROUP_AND_C2C_EVENT`）、`Heartbeat`、`Resume`，不实现任何发消息能力。
- **退出摘要**：按 `Ctrl+C` 或到达 `--duration` 时自动停止，打印仅含统计信息与事件体字段名集合的摘要（不含任何消息正文、用户标识、AppSecret 或访问令牌）。
- **隐私与安全警告（重要）**：**探针抓取的原始 JSONL 事件含真实 `openid` 与群聊内容，只可留在本机数据目录，切勿提交到 Git 仓库或直接外传；使用或分享前必须先经过匿名化处理（官方 QQ Bot 格式的匿名化将在后续任务中实现，当前版本暂未提供，切勿直接共享原始探针文件）。**

## 官方 QQ Bot 接入与运行指南（`adapter: qqbot`）

官方 QQ Bot 适配器支持通过 WebSocket 网关接入群聊并持久化消息，**默认处于严格只读模式（`qqbot.allowSend: false`）**，方便你先在不发任何群消息的情况下观察机器人是否正常收到事件、如何做门控决策以及大模型打算怎么回复。

### 1. 准备 AppID 与 AppSecret

从 QQ 开放平台获取机器人的 `AppID` 与 `AppSecret`。**严禁把 `AppSecret` 明文写进 YAML 配置文件**，请使用内置 `set-secret` 命令写入独立密钥文件（推荐，跨平台隐藏输入并自动收紧权限）或使用环境变量：

- **默认写入 `~/.config/ir1s/qqbot.secret`（Windows 下为 `%USERPROFILE%\.config\ir1s\qqbot.secret`，macOS / Linux 自动设目录 `0700` 与文件 `0600`，Windows 会尝试通过 `whoami /user` SID + `icacls` 先收紧临时文件 ACL 再原子替换；若 ACL 收紧失败仍会写入但输出严重警告与手动 `icacls` 命令并返回退出码 `2`）**：
  ```bash
  npx tsx src/cli/bin.ts set-secret qqbot.secret
  ```
- **独立 `--bot` 目录模式写入 `<bot目录>/secrets/qqbot.secret`**：
  ```bash
  npx tsx src/cli/bin.ts set-secret qqbot.secret --bot ./bots/my-qqbot
  ```
  > 管道非交互写入已存在文件时需显式加 `--force`（例如：`ir1s set-secret qqbot.secret --force`）。

### 2. 用 `qqbot-probe --list-groups` 获取白名单 `group_openid`

官方 QQ Bot 协议不提供数字 QQ 群号与数字 QQ 号，只有按机器人隔离的 `group_openid` 与 `member_openid`。因此 **`groups.allowlist` 必须填写 `group_openid`**。在测试群（如需读取全部消息，请由群主在群设置中为机器人开启“接收所有消息”）里先用只读探针抓一条消息即可拿到 `group_openid`：

```bash
npx tsx src/cli/bin.ts qqbot-probe --app-id <AppID> --secret-file ~/.config/ir1s/qqbot.secret --list-groups
```

在群里发一条消息或 `@机器人` 后按 `Ctrl+C` 停止，终端会打印收到的 `group_openid` 列表（请勿公开贴出，仅用于填入配置白名单）。

### 3. 配置（单配置 `-c` 与独立 `--bot` 目录均支持）

- **方式 A：单配置文件（`config.local.yaml`）**：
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
      - '<从 qqbot-probe --list-groups 获得的 group_openid>'

  qqbot:
    enabled: true
    appId: '<AppID>'
    # secretFile 与 secretEnv 二选一互斥
    secretFile: ~/.config/ir1s/qqbot.secret
    # secretEnv: QQBOT_APP_SECRET
    intents: 33554432 # 1<<25 = GROUP_AND_C2C_EVENT
    sandbox: false
    allowSend: false # 默认严格只读；不建议首次直接开启
    readAllMessages: true # 若群主已开启“接收所有消息”则设为 true
    sendMode: passive-only # 开启发送后也建议保持被动回复模式（60 分钟内最多 5 次）
    maxPassiveRepliesPerMsg: 5
    # 可选：主动消息单群每日上限（仅 sendMode=free 时相关；默认 null 不限制，平台仍限 1000/群/天）
    proactivePerGroupDaily: null
  ```
- **方式 B：独立 bot 目录（`--bot`）**：
  ```bash
  npx tsx src/cli/bin.ts init-bot ./bots/my-qqbot
  npx tsx src/cli/bin.ts set-secret qqbot.secret --bot ./bots/my-qqbot
  ```
  在 `./bots/my-qqbot/config.local.yaml` 中将 `adapter` 改为 `qqbot` 并设置 `qqbot.enabled: true`，填写 `qqbot`（`secretFile: ./secrets/qqbot.secret` 会自动以 bot 目录为基准）与 `groups.allowlist`。

> **`adapter` 与 `qqbot.enabled` 的关系**：`adapter: qqbot`（或命令行 `--adapter qqbot`）用于选择运行时使用官方 QQ Bot 适配器，而 `qqbot.enabled: true` 是启用 QQ Bot 配置与凭证校验的显式开关。**当 `adapter` 为 `qqbot`（或传入 `--adapter qqbot`）但 `qqbot.enabled` 为 `false`（或未设置）时，配置校验与 `run` 会直接报错拒绝启动，不会悄悄忽略 `enabled: false`。**

### 4. 自检（`doctor` 离线与 `--online`）

```bash
# 默认离线检查（检查配置、appId、AppSecret 来源可读与权限合规、白名单与人设，不联网请求 QQ）
npx tsx src/cli/bin.ts doctor -c config.local.yaml
npx tsx src/cli/bin.ts doctor --bot ./bots/my-qqbot

# 加 --online 才向官方接口做一次只读 POST /app/getAppAccessToken 连通性测试
npx tsx src/cli/bin.ts doctor -c config.local.yaml --online
```

> 若 `secretFile` 缺失、为空或在 macOS/Linux 上权限过宽（如 `644`），`doctor` 会给出提示并引导使用 `ir1s set-secret` 重新安全写入（或执行 `chmod 600 "<路径>"`）；Windows 下会提示“Windows 下无法验证 ACL，请手动确认”。

### 5. 只读试跑与用 `--verbose` 观察“它想说什么但没发”

保持 `qqbot.allowSend: false` 启动运行时（也可用 `-a qqbot` 覆盖配置中的 `adapter`）：

```bash
npx tsx src/cli/bin.ts run -c config.local.yaml --verbose
# 或独立 bot 目录：
npx tsx src/cli/bin.ts run --bot ./bots/my-qqbot --verbose
```

- **启动日志核对**：先打印`正在启动运行时`，待网关连接并收到 `READY` 后才会打印当前是 `【只读】` 还是醒目的 `【警告：可发送模式已开启】`、`appId`、去重后的白名单 `group_openid`、订阅的 `intents`、`AppSecret` 来源（**绝不显示密钥内容**）以及 `已启动运行时`。
- **用详细日志观察“它想说什么但没发”（隐私安全默认脱敏）**：开启 `--verbose`（或配置 `logging.level: debug`）后，启动时会先打印隐私提醒；入站消息仍会正常写入 SQLite 并走完门控与大模型推理，你可以逐条看到：
  1. `[verbose][inbound][<group_openid>] ...`：收到了哪条群消息（**默认脱敏：`member_openid`、`group_openid` 与被动回复 `msg_id` 仅保留前后各 4 位，发送者昵称仅显示前 2 个字符加省略号，入站正文截断至 20 字**；JSON 日志格式与重定向落盘同样遵守；白名单外群的 `[runtime][allowlist]` 忽略提示每群每 10 分钟最多打印一次且对 `group_openid` 缩写；启动参数摘要与 `doctor` 仍完整列出已配置的白名单以便核对）；
  2. `[verbose][gate][<group_openid>] trigger | 原因=...`（或 `skip | 原因=...`）：门控为什么决定触发或跳过（标签中的 `group_openid` 同样缩写）；
  3. `[verbose][responder][<group_openid>] 结局=准备发送 N 条 (tokens=...) | 想说=["..."]`（或 `结局=保持沉默 (...)`）：**机器人自己的候选回复与沉默理由**；
  4. `[verbose][send][<group_openid>] 发送未确认: Segment 0 rejected (capability_unsupported) | 未发内容="..."`：被严格只读硬锁拦截，确认一条消息都没有发出去。
- **隐私与安全警告（重要）**：**当 `qqbot.readAllMessages: true` 时，群里所有人的每条消息都会被读取；开启 `--verbose`（或 `logging.level: debug`）并额外传入 `--show-content` 后，完整群聊正文、完整昵称、完整消息 ID 与完整 `member_openid` / `group_openid` 会原样输出到终端或被重定向的日志文件！切勿将含真实对话、`openid` 或 `group_openid` 的日志截图、外传或提交到 Git 仓库；排查结束后请关闭 `--show-content` 并清理日志。**
  ```bash
  # 仅在确实需要排查完整入站正文时显式追加 --show-content（启动会打印高风险警告）
  npx tsx src/cli/bin.ts run -c config.local.yaml --verbose --show-content
  ```
- **优雅停止**：按 `Ctrl+C`（或发送 `SIGINT`/`SIGTERM`）会停止新事件、等待在途发送按超时收尾、关闭心跳与 WebSocket 连接、关闭 SQLite 并释放数据目录锁（连续按两次 `Ctrl+C` 强制退出）。

### 6. 安全与合规红线（开启发送前必读）

- **发送默认关闭**：`qqbot.allowSend` 默认为 `false`；代码层对只读模式设有双重硬锁，不会发起任何 `/messages` 或 `/files` 请求。
- **开启发送前提**：必须同时满足 **显式配置 `qqbot.allowSend: true`** 且 **`groups.allowlist` 非空**（否则拒绝配置校验或拒绝启动），启动日志会以醒目横幅标出可发送模式。
- **首次真实验证发送必须由用户逐项同意**：在向任何真实 QQ 群开启 `allowSend: true` 或执行真实发送验证（见 `docs/qqbot-adapter-design.md` 第 G 节验证清单）前，**第一次真实验证发送必须由用户逐项同意**，绝不可由脚本或代理自行向真实群发消息。
- **已知协议局限**：官方 QQ Bot 在 `1<<25` 订阅下不推送撤回事件（`observableEvents.messageRecalled: false`），因此会话状态机中依赖撤回的取消/重规划逻辑不会触发；没有数字 QQ 号；入站图片 URL 含时效 `rkey`。
- **AIGC 合规提醒**：据官方服务协议记录，AIGC 机器人所用大模型须完成国内备案并向用户告知，且运营须有违法内容过滤；合规责任由部署与运营方自行核对并承担。

## 多 bot 目录与多进程运行（`ir1s init-bot` / `--bot`）

按多进程架构，每个 bot 拥有独立的配置、人设、扩展配置与数据目录，互不共享数据库或预算账本；进程只读取自己的 bot 目录，所有相对路径均以该 bot 目录为基准，`store.dataDir` 默认为 `<bot目录>/data`，启动时会自动对数据目录加独占锁。

### 1. 初始化两个独立的 bot 目录

```bash
npx tsx src/cli/bin.ts init-bot ./bots/bot-a
npx tsx src/cli/bin.ts init-bot ./bots/bot-b
```

每个目录包含：

- `config.yaml`（或仅本机保留的 `config.local.yaml`，优先加载后者）
- `persona.md`（该 bot 的独立人设）
- `extensions.yaml`（该 bot 专属扩展配置，默认留空；可通过 `ir1s ext list/show/approve/revoke --bot <目录>` 管理）
- `data/`（该 bot 专属 SQLite 数据库、预算账本与媒体缓存目录）
- `secrets/`（该 bot 专属密钥目录，通过 `ir1s set-secret <名字> --bot <目录>` 安全写入）

分别编辑两个目录中的 `config.yaml`（或各自新建 `config.local.yaml`），填写各自的 `groups.allowlist` 群白名单与 LLM 密钥（密钥建议通过环境变量或仅本机的 `config.local.yaml` 提供，切勿提交到仓库），然后分别自检：

```bash
npx tsx src/cli/bin.ts doctor --bot ./bots/bot-a
npx tsx src/cli/bin.ts doctor --bot ./bots/bot-b
```

### 2. 开两个终端各自运行一个进程

在**终端 1** 启动 Bot A：

```bash
npx tsx src/cli/bin.ts run --bot ./bots/bot-a --verbose
```

在**终端 2** 启动 Bot B：

```bash
npx tsx src/cli/bin.ts run --bot ./bots/bot-b --verbose
```

- **参数互斥与隔离**：`--bot <目录>` 与 `-c / --config` 不能同时指定；同一数据目录在同一时间只允许一个运行进程持有独占锁。
- **存储与锁要求（重要）**：SQLite 与进程独占文件锁要求把 `data/` 放在**本地磁盘文件系统**（NTFS / APFS / ext4）；**不支持 SMB / NFS / NAS 等网络共享盘**。

### 4. 活跃度校准方法

1. 运行离线门控参数校准脚本（不调用真实模型，使用固定 1 小时 `sim` 剧本输出各档位在安静/适中/活跃群下的每小时模型调用数、主动与点名发言数、点名等待时间和过期丢弃数）：
   ```bash
   npx tsx scripts/calibrate-gate.ts
   ```
2. 根据自身预算与群气氛在 `config.local.yaml` 的 `behavior.activity`（`quiet` / `normal` / `lively`）与 `behavior.tiers.*`（`baseProbability`、`debounceMs`、`maxCoalesceMs`、`cooldownMs`）微调参数，再用 `sim --llm --script examples/sim-eval.jsonl --verbose` 实测门控命中、沉默率与打字节奏是否符合预期。

## 表情包库管理（`ir1s stickers`）

支持查看或移除本地表情包库中的收录条目（`stickers.*` 默认 `enabled: false`，需在配置中显式开启收集；沿用 `dataDir` 独占文件锁，且输出不含完整群 ID 与发送者信息）。**默认不收录机器人（含自己）发送的表情，也不将其计入静态图出现次数；若平台事件未标记群内其他机器人，请务必把其稳定 `userId` 填入 `behavior.knownBotIds`**：

```bash
# 查看已收录的表情包数量、总字节、分类与情绪标签
npx tsx src/cli/bin.ts stickers list -c config.local.yaml

# 按哈希前缀移除表情包（删除 dataDir/stickers 下文件并阻止再次收录）
npx tsx src/cli/bin.ts stickers remove <哈希前缀> -c config.local.yaml
# 也可配合独立 bot 目录使用：
npx tsx src/cli/bin.ts stickers list --bot ./bots/my-qqbot
```

## 扩展配置与确认（`ir1s ext`）

每个 bot 目录通过 `extensions.yaml` 管理扩展清单并在本地 SQLite 中记录用户确认（均需传入 `--bot <目录>`）：

```bash
# 只读查看当前 bot 的扩展列表、状态、本机实际限制与清单哈希（bot 运行中也可执行）
npx tsx src/cli/bin.ts ext list --bot ./bots/my-qqbot
npx tsx src/cli/bin.ts ext show <扩展id> --bot ./bots/my-qqbot

# 确认启用或撤销扩展授权（需先停止该 bot，确认记录写入 dataDir/ir1s.db，下次启动生效）
npx tsx src/cli/bin.ts ext approve <扩展id> --bot ./bots/my-qqbot        # 非交互管道需加 --yes
npx tsx src/cli/bin.ts ext revoke <扩展id> --bot ./bots/my-qqbot
```

已确认的扩展会随 `ir1s run --bot <目录>` 装载，前提是该 bot 的配置里 `tools.enabled: true`（默认 `false`）；`tools.enabled: false` 时完全不读 `extensions.yaml`。装载是懒启动的：第一次调用工具时才拉起 MCP 子进程，空闲一段时间后自动关闭。批准记录、`extensions.yaml` 的改动都要重启 bot 才生效。

`runtime.kind: node` 的扩展在 Node 26 及以上会以 `--permission` 启动（读扩展目录与 work 目录、禁子进程/worker/原生模块、按声明决定能否写 work 与联网）；`runtime.kind: process` 的扩展**没有任何沙箱**，只能启动宿主上已有的程序，`network` 与 `fsWrite` 仅代表作者声明。`ext show` 会打印“本机实际限制”与可能的“启动会被拒绝：<原因>”，便于在确认前发现配置问题；细节见 `docs/m4-tools-design.md` 第 15 节。

## 内置工具（翻译 / 联网搜索）

内置工具随主程序发布，不需要 `ext approve` 确认，但仍要满足三个条件：

1. 配置里打开工具总开关：`tools.enabled: true`（默认 `false`）；
2. 在该 bot 的 `extensions.yaml` 里启用条目（`id` 只能是 `translate` 或 `web-search`，`groups` 必填）；
3. 仅 `ir1s run --bot <目录>` 会装载；改完配置或 `extensions.yaml` 需重启 bot。

```yaml
# extensions.yaml
extensions:
  - id: translate
    source: builtin
    groups: all
  - id: web-search
    source: builtin
    groups:
      - '123456789'
```

联网搜索还需要配置里的 `search:` 节（`provider: tavily` 或 `deepseek`）。密钥建议用内置命令写入 bot 的 `secrets/` 目录，再让配置指向该文件：

```bash
npx tsx src/cli/bin.ts set-secret search.secret --bot ./bots/my-qqbot
```

```yaml
search:
  provider: tavily
  secretFile: ./secrets/search.secret # 相对于该 bot 目录（也支持 ~ 展开），或用 secretEnv 指向环境变量
  dailyMaxCalls: 50
  maxResults: 5
```

`translate` 可选配置专用模型槽位 `llm.slots.translate`（不配置就复用 chat 槽位的客户端）；`web-search` 的单个工具调用受 8 秒工具超时限制。

> 隐私提醒：**搜索词由模型根据群聊内容生成，会随请求发送给所选第三方搜索服务（Tavily 或 DeepSeek）**。搜索结果与翻译结果都按不可信数据回给模型。每日搜索上限只记在进程内存里，重启清零。

## 群聊记忆（ir1s memory）

群聊记忆默认完全关闭：总开关 `memory.enabled: false`，成员备注另需 `memory.profiles.enabled: true`（默认 `false`）。开启后后台任务会按群低频整理滚动摘要（默认新增 60 条消息且距上次任务 30 分钟），每小时 token 用量受 `memory.hourlyMaxTokens`（默认 20000）限制。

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

聊天命令（前缀沿用 `admin.commandPrefix`）：

- 成员：`/memory me` 查看关于自己的备注；`/forget me` 删除自己的备注并退出（之后不再记）；`/remember me` 重新加入。
- 管理员：`/memory` 查看本群摘要状态、备注数量与本小时用量；`/forget group` 清空本群摘要与全部备注。

CLI：

- `ir1s memory show --bot <目录> [--group <群ID>] [--platform sim|onebot11|qqbot]`：无锁只读，bot 运行时也可执行。
- `ir1s memory forget --bot <目录> --group <群ID> [--platform ...] [--user <用户ID>] [--yes]`：需要先停止 bot；交互确认或显式 `--yes` 后才会写入。
- `ir1s doctor --bot <目录>` 会额外检查记忆配置、隐私过滤/备注开关，以及 `llm.slots.memory` 槽位与 provider 可达性。

隐私与限制：

- 记忆按 `(platform, 群)` 隔离，不跨群；注入时放在用户侧 `<untrusted_data>` 块，不进入系统提示词。
- 宿主规则过滤（手机号、数字串、邮箱、链接、微信号等）加提示词约束只能降低风险，**不是绝对隐私保证**；成员备注默认关闭，可随时查看与删除。
- `/forget me` 只影响成员备注，该成员之后的消息仍可能以匿名身份进入群摘要；`messages` 表的聊天原文不会自动清理（另见 `agentproject-b41.89`）。

### 离线预览与手动清理聊天记录

先停止使用该数据库的所有进程，预览期间保持数据库关闭。以下示例统计整个数据库中有多少行消息早于 30 天前。`30` 仅为示例，命令不会保存保留期限或删除数据。

```bash
ir1s db preview --db "./bots/bot-a/data/ir1s.db" --days 30
```

`--db` 必须指向已有的本地数据库文件，`--days` 必须是正整数。命令按消息时间计算，每天按 24 小时折算，恰好处于分界点的行不计入较早的行数。统计包含所有群的消息、撤回记录和占位行，仅显示汇总数字，不显示正文、用户或群标识。

如果同目录存在该库的 `-wal`、`-shm` 或 `-journal` 文件，命令会拒绝预览。请确认数据库已正常关闭，切勿手动删除这些文件。预览不加载机器人配置，也不更改摘要、成员备注或媒体文件。

**默认不会自动清理。** 如果决定删除旧消息，先备份已正常关闭的数据库，核对文件路径和保留天数。在交互终端运行以下命令。

```bash
ir1s db prune --db "./bots/bot-a/data/ir1s.db" --days 30
```

`prune` 会重新预览，显示**所有群**的消息总行数和将删除的行数。确认无误后，按提示输入 `DELETE`、一个空格和本次显示的六位数字，再按回车。其他输入或在提示处按 Ctrl+C 都会取消。没有符合条件的记录时直接结束。命令不接受 `--yes`、管道确认或重定向输出确认。

- **删除不可撤销**。清理会删除旧消息、对应的全文索引项和消息与媒体的关联。已存的群摘要、成员备注、退出记录和媒体文件仍会保留，可能包含与旧消息有关的信息。成员备注仍按原有规则过期。
- `prune` 需要独占数据目录，要求数据库正常关闭且结构版本为 15。它不会自动升级旧库。旧库请先备份，再通过本版本正常启动并停止机器人以完成迁移。
- 清理不会压缩数据库文件或擦除备份。已删除消息无法再用于引用和生成摘要。平台重新投递旧事件时，消息可能再次入库。

## 配置与环境变量

将 `config.example.yaml` 复制为 `config.local.yaml`（已被 `.gitignore` 忽略）并填写模型端点与密钥。默认数据目录按操作系统位于 `%APPDATA%\ir1s`（Windows）、`~/Library/Application Support/ir1s`（macOS）、`$XDG_DATA_HOME/ir1s` 或 `~/.local/share/ir1s`（Linux）。环境变量覆盖统一使用 `IR1S_` 前缀（如 `IR1S_CONFIG`、`IR1S_DATA_DIR`、`IR1S_PERSONA_FILE`、`IR1S_BEHAVIOR_ACTIVITY`、`IR1S_BUDGET_DAILY_TOKENS`、`IR1S_SEND_SAFE_MODE`、`IR1S_LOG_LEVEL` 等，详见 `config.example.yaml`）。人设 Markdown 文件路径可通过 `persona.file` 配置（可参考 `examples/persona.example.md`，留空则使用内置默认人设）。门控与应答行为参数（`behavior.*`：活跃度档位 `quiet`/`normal`/`lively`、防抖与合并窗口、冷却、群发言频率上限、单次回复条数与长度上限 `maxReplyMessages`/`maxReplyChars`、单轮总截止时间 `turnTimeoutMs` 与重规划新消息阈值 `replanNewMessageThreshold`、点名额度与别名等）、拟人化输出参数（`humanize.*`：保留原中文标点风格的断句、首条/后续打字延迟与纯图延迟、按场景与概率控制的引用/@、最近机器人消息 n-gram 相似度去重）、管理员参数（`admin.users`、`admin.commandPrefix`）、官方 QQ Bot 连接参数（`qqbot.enabled`、`qqbot.appId`、`qqbot.secretEnv`/`qqbot.secretFile`、`qqbot.intents` 默认 `1<<25`、`qqbot.sandbox`、`qqbot.allowSend` 默认 `false` 严格只读）以及每日 token 预算账本/上下文窗口参数（`budget.*`：默认全局每日 `dailyTokens: 5000000`，可选单群上限 `perGroupDailyTokens` 默认 `null` 不限；及 `llm.slots.*.contextWindow` / `maxOutputTokens` / `protocolMode`）、入站图片下载缓存与视觉描述参数（`media.*` 与 `media.vision.*`：收到即异步下载、动图首帧截取、按内容哈希缓存、全局识图预算与清洗限长）、表情包库参数（`stickers.*`：默认 `enabled: false`，支持 `maxCount` / `maxTotalBytes` 全局容量上限与淘汰、静态图最小出现次数 `minAppearancesForStatic`、`scope` 检索范围、冷却 `cooldownMs` 与最近使用惩罚窗口 `recentPenaltyWindowMs`）以及三层发送调度器参数（`send.*`：账号级/群级限流、安全模式与限频暂停）均提供保守默认值，可直接在最小配置基础上按需微调。应答协议模式可在 provider 或槽位上显式设置为 `tools`（默认，仅接受单个 `send_messages` 或 `stay_silent` 工具调用）或 `json`（要求返回带 `action` 的单个 JSON 对象），并可通过 `scripts/probe-protocol.ts` 探测真实端点适配情况；被点名时若首次遇到格式类失败（`parse_error` / `plain_text_ignored` / `empty_output` / `invalid_action`），应答器可在同一预算上限内做最多一次带纠正提示的受限重试（默认保持 `tools` 模式，仅在配置 `behavior.retryJsonFallbackOnParseError: true` 且首次为 `parse_error` 时允许切到 `json` 回退）。预算账本在每次网络尝试前按悲观上界预留（`ceil(估算输入 * inputReserveMultiplier) + maxOutputTokens`，默认系数 `1.25`），缺 `usage` 或超时至少按预留值结算；因此**单日最大超支上界 = 并发在途请求尚未结算前的正向估算误差之和**（`Σ max(0, actual - reserved)`），一旦结算即计入后续预留校验。若需对接 OpenAI `o` 系列等模型，可在 provider 或槽位配置中显式设置 `maxTokensParam: max_completion_tokens` 与 `instructionRole: developer`（默认保持 `max_tokens` 与 `system`）。群聊记忆参数（`memory.*`：`enabled`、`privacyFilter`、`summary.*`、`profiles.*`、`hourlyMaxTokens`、`maxJobInputTokens`）同样全有保守默认值（默认关闭）；可选的 `llm.slots.memory` 槽位可用 `IR1S_LLM_MEMORY_PROVIDER` / `IR1S_LLM_MEMORY_MODEL` 等环境变量覆盖。

## 目录结构

```text
src/
  cli/       # CLI 入口、环境自检（doctor）、连续运行（run）、bot 骨架初始化（init-bot）、模拟群聊（sim / sim --llm）、原始事件采集（capture）与匿名化（capture-anon）
  capture/   # OneBot 11 正向 WebSocket 只读原始帧采集器（JSONL 滚动落盘、指数退避重连）、抓取匿名化与泄露扫描
  core/      # 统一事件模型、PlatformAdapter 接口、人设与上下文、点名判定、门控、应答器、拟人化、群会话状态机、管理员指令、预算账本与发送调度器
  runtime/   # 运行时总装配（衔接配置、Store、LlmClient、适配器、门控、会话与管理指令）
  adapters/  # 平台与协议适配器（含 sim 模拟群聊与 qqbot 官方 QQ Bot 适配器）
  config/    # YAML 配置加载、Zod 校验、分层覆盖与密钥脱敏
  llm/       # LLM 提供方抽象（OpenAI 兼容与 Anthropic Messages，含重试与错误分类）
  store/     # SQLite 存储层（基于 node:sqlite、PRAGMA user_version 迁移与 FTS5）
examples/    # 模拟群聊 JSONL 剧本（含 sim-demo.jsonl、sim-eval.jsonl）与人设 Markdown 示例
scripts/     # 手动联调冒烟与校准脚本（不进自动测试）
test/        # Vitest 测试目录
```

## 许可证

iR1s 以 **GNU Affero 通用公共许可证第 3 版或更高版本（AGPL-3.0-or-later）** 发布，全文见 [`LICENSE`](LICENSE)。

要点（以许可证原文为准）：

- 可以自由使用、修改和分发。
- 分发修改版时，必须以同一许可证提供对应源码。
- AGPL 第 13 条：如果你修改了本程序，并让他人通过网络与它交互（例如把修改版机器人接入他人的群聊），必须向这些用户提供修改版的源码。
- 本程序不提供任何担保。

```text
iR1s: an LLM that joins QQ group chats.
Copyright (C) 2026 Madokana127

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <https://www.gnu.org/licenses/>.
```
