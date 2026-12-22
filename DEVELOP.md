# iR1s 开发者指南

> 相关文档：[README.md](README.md) · [COMMAND.md](COMMAND.md) · [DETAIL.md](DETAIL.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [协作与验收](docs/agent-workflow.md)

本文面向参与开发、调试、打包与实机验收的开发者，覆盖环境准备、五项门禁、离线/联调脚本、源码目录结构、本地 `.tgz` 打包及 Windows / macOS 含空格路径验证步骤。

## 1. 开发环境要求

- **Node.js**：`^24.0.0 || >=26.0.0`（Node 24 LTS 或 `>= 26` 正式版，需支持内置 `node:sqlite` 与 SQLite FTS5；不支持奇数版本 Node 25 与预发布版）
- **操作系统**：Windows / macOS / Linux（npm scripts 与路径逻辑均为跨平台实现，路径拼接使用 `node:path`，禁止在脚本中写 `rm -rf`、`cp` 等特定 Shell 命令）

安装依赖与构建入口：

```bash
npm install
npm run build   # 编译输出到 dist/（package.json 的 bin 指向 ./dist/cli/bin.js）
npm link        # 可选：全局链接 ir1s 命令（务必先执行 npm run build）
```

## 2. 五项门禁与常用开发命令

提交代码或发起变更前，必须全部通过以下五项门禁：

```bash
npm run typecheck     # tsc --noEmit 类型检查
npm run lint          # eslint . 静态检查
npm run format:check  # prettier --check . 格式校验
npm run build         # tsc -p tsconfig.build.json 构建到 dist/
npm test              # vitest run 运行离线测试套件
```

其他常用命令：

```bash
npm run format                  # 自动格式化代码与文档
npm run dev -- --help           # 通过 tsx 直接运行 CLI（无需预先 build）
npx tsx src/cli/bin.ts --help   # 同上，直接执行入口文件
```

### 测试纪律与本地端口控制

使用多角色工作流时，开发者自测和独立验收必须指向同一份交付内容。冻结快照、只读复审、变异验证和交接规则见[协作与验收](docs/agent-workflow.md)。直接贡献代码不需要安装团队的终端或状态栏工具。

- **纯离线与可注入**：自动测试只允许使用合成数据、假时钟（`ManualClock` / `SimClock`）、假模型与本地假服务端，禁止 `sleep`、禁止联网、禁止读取 `config.local.yaml`。
- **避免频繁循环全量测试**：全量 `npm test` 会使用本地回环临时端口；在调试单个模块时，优先运行单文件测试，避免短时间内连续跑全量测试耗尽 `TIME_WAIT` 端口池（详见 [`docs/test-port-usage.md`](docs/test-port-usage.md)）：

```bash
npx vitest run test/cli.test.ts
# Linux 下可观测测试期间本地 TCP 端口占用（macOS / Windows 会安全提示不支持）
npx tsx scripts/measure-test-ports.ts --json -- npx vitest run test/qqbot-outbound.test.ts
```

## 3. 模拟群聊联调与手动脚本

以下手动脚本位于 `scripts/`，**不进入自动测试**，需要自行准备配置文件（如复制 `config.example.yaml` 为仅本机保留的 `config.local.yaml`，填入 `llm.providers`、`llm.slots` 与 `groups.allowlist`）。

### 3.1 自检、协议探测与单次冒烟

```bash
# 校验配置、目录写权限、人设/预算/记忆配置并探测已配置 LLM baseUrl 可达性
npx tsx src/cli/bin.ts doctor --config config.local.yaml

# 探测模型端点对 tools 与 json 协议模式的支持度，按建议设置 protocolMode
npx tsx scripts/probe-protocol.ts --config config.local.yaml --slot chat

# 单次聊天槽位冒烟（会调用真实模型）
npx tsx scripts/smoke-llm.ts --config config.local.yaml --slot chat
```

若需要手动验证内置搜索适配器（`Tavily` 与 `DeepSeek`，会实际联网与计费），请按 [`docs/m4-tools-design.md`](docs/m4-tools-design.md) 中的说明在子 Shell 中隐藏注入 `IR1S_PROBE_TAVILY_KEY` 与 `IR1S_PROBE_DEEPSEEK_KEY` 后运行 `node --import tsx scripts/probe-search.ts --live`；切勿将密钥写进命令历史、仓库或日志。

### 3.2 门控参数校准与 `sim --llm` 联调

```bash
# 离线运行固定 1 小时 sim 剧本，输出 quiet / normal / lively 三档触发与等待指标（不调用真实模型）
npx tsx scripts/calibrate-gate.ts

# 启动带完整对话内核的模拟群聊终端（会联网调用配置的大模型；白名单为空时 --group 隐式放行该模拟群）
npx tsx src/cli/bin.ts sim --llm --config config.local.yaml --group sim-group-1 --verbose

# 回放内置评估剧本（含日常闲聊、点名提问与无关话题保持沉默）
npx tsx src/cli/bin.ts sim --llm --config config.local.yaml --group sim-group-1 --script examples/sim-eval.jsonl --verbose

# 连续运行守护入口（默认 sim 适配器，要求 groups.allowlist 非空）
npx tsx src/cli/bin.ts run --config config.local.yaml --verbose
```

`sim` 交互常用输入语法：

- `[uid:admin-1] 管理员: 正文`：显式指定稳定 `userId`（省略 `[uid:...]` 时自动生成 `sim-nick:<昵称小写>`，该前缀**禁止触发管理员指令**；省略昵称默认为 `群友`）。
- `@bot`、`@机器人`、`@人设名`、`@全体成员`：触发 `@` 解析（例如 `小明: @bot 今晚吃啥`）。
- `[reply:#2]` 或 `[reply:MSG_ID]`：引用历史消息。
- `[img:./assets/cat.png]` / `[sticker:./assets/haha.gif]`：附带图片或表情包。
- 管理员调试：在 `admin.users` 中配置 `{ platform: sim, userId: sim-admin-1 }` 后，在终端输入 `[uid:sim-admin-1] 管理员: @bot /mute` 等即可验证确定性管理指令。
- 退出：`Ctrl+C` 优雅退出并落盘（连按两次强制退出），或发送 EOF（`Ctrl+D` / `Ctrl+Z`）。

**重复回放先区分版本与状态。** `v0.1.0` 发布包早于源码修复 `fb0eeab`。用该包在同一群复用数据目录时，自动消息 ID 可能与上轮冲突，出现有入站回显却没进入门控的情况。修复后的源码会为自动 ID 加入运行标识；剧本显式指定的同群同 ID 仍会去重，可用 `--verbose` 查看 `duplicate_message`。要比较两套参数，请分别指定空的 `store.dataDir` 或 `IR1S_DATA_DIR`，避免继承历史和预算；无需删除原数据库。

### 3.3 使用合成反馈评估成本与回复体验

在调整发言节奏或预算配置时，不直接改动仓库默认行为或预设，而是通过以下两步合成评估对比效果：

1. **离线门控成本基线（复用 `scripts/calibrate-gate.ts`）**：先运行 `npx tsx scripts/calibrate-gate.ts`，脚本使用固定随机种子、`ManualClock` 与 `SimAdapter` 对安静（18 条/时）、普通（140 条/时）、活跃（460 条/时）三类合成群跑完 1 小时剧本，输出 `quiet` / `normal` / `lively` 三档的**每小时调用数**（门控放行成本）、**发言数(主动/点名)**、**点名平均/最大等待(ms)** 与**过期丢弃数**，作为调参前后的对照基线。
2. **合成对话体验与 token 消耗联合评估（`sim --llm`）**：在仅本机保留的测试配置（如 `config.local.yaml`）或临时独立 bot 目录中覆写待测参数，使用 `examples/sim-eval.jsonl`、自定义合成 JSONL 剧本或交互扮演多群友发送连发、`@bot`、`[reply:#编号]`、无关闲聊以及管理员命令 `[uid:<admin>] 管理员: /usage`、`/activity`：
   - **成本观测**：结合 `--verbose` 日志中的 `tokens=`（或 `logging.format: json` 里的 `settledTokens`）与群内 `/usage` 输出，核对单轮与累计 token 消耗及 `budget.reservedForMentionsRatio` 表现；若启用 `memory.enabled` 或 `tools.enabled`（须以 `run --bot` 测试），可配合 `ir1s memory show --bot <临时目录>` 与 `<dataDir>/tool-audit.jsonl` 评估摘要开销与工具调用次数。
   - **体验观测**：结合 `[verbose][gate]` 触发原因与 `[verbose][responder]` 决定，检查是否对无关话题保持沉默、点名响应是否及时，以及 `humanize.*` 断句、打字延迟和引用/`@` 比例是否自然；调优仅保留在本地配置或实例目录中，不修改代码默认预设。

已核对的 `scripts/calibrate-gate.ts` 固定种子合成实测（以「活跃群 (460条/时)」场景为例）：`quiet` / `normal` / `lively` 三档每小时门控调用数分别为 `15` / `34` / `44` 次，点名回复均为 `11` 次，`quiet` 档出现 `1` 次过期丢弃。若实际运行中觉得主动插话过频或预算较紧，可由管理员在该群执行 `/activity quiet` 切换并对比调用与体验变化，需要恢复时再执行 `/activity normal`（保持默认行为不改代码预设）。注：以上仅为离线固定种子模拟结果，不代表实际模型付费开销或真实群聊反馈。

### 3.4 如何解读群聊参与策略的验证结果

| 验证方式               | 能回答的问题                                         | 不能替代的证据               |
| ---------------------- | ---------------------------------------------------- | ---------------------------- |
| 离线门控校准           | 固定负载下触发次数和等待时间如何变化？               | 回答是否合适、平台是否送达   |
| 有标注的合成回放       | 在同一批可比机会中，漏答、误插话和接续各有几次？     | 真实用户体验、真实模型效果   |
| 旁路对照（开发中）     | 两套门控在相同机会上的决定是否一致？额外开销多少？   | 未标注流量的正确率、回复质量 |
| 用户启动的真实群聊长测 | 三个群是否都有样本？收发、重连、资源与预算是否稳定？ | 平台实际渲染仍需人工观察     |

回放先核对两侧评估的是不是同一批机会。未标注、缺失、重复和无法判断要分别报告，不能当作沉默；覆盖不完整时不报告整体改善幅度。实测分别记录发送计划、只读拦截和平台确认发送数。**只读仅禁止向群里发消息**，并不禁止落库、联网或模型计费。长测不属于自动测试，须由用户单独启动。参见[当前里程碑及样本分母](docs/qq-bot-plan.md#4-里程碑)。

## 4. 源码目录结构

```text
src/
  adapters/    # 平台适配器（sim 模拟群聊、qqbot 官方 QQ Bot）
  capture/     # OneBot 11 只读原始帧采集、匿名化与泄露扫描（已暂停扩展），以及 qqbot-probe
  cli/         # CLI 入口与各子命令实现（doctor、run、sim、init-bot、set-secret、ext、memory、stickers、db、qqbot-probe、capture*）
  config/      # YAML 配置加载、Zod Schema 校验、IR1S_* 环境变量覆盖、密钥解析与脱敏
  core/        # 统一事件模型、PlatformAdapter、人设、上下文渲染、点名判定、门控、应答器、拟人化、群会话状态机、管理指令、预算账本与发送调度器
  extensions/  # extensions.yaml 与 manifest.json 校验、清单哈希、MCP 子进程启动与 Node --permission 加固
  llm/         # OpenAI 兼容与 Anthropic Messages 提供方封装、重试与错误分类
  media/       # 入站图片安全下载与缓存、GIF 首帧提取、视觉识图、表情包库与挑选
  memory/      # 群聊滚动摘要、可选成员备注、宿主隐私过滤与提示注入构造
  runtime/     # BotRuntime 总装配与生命周期管理
  store/       # 基于 node:sqlite 的存储层、迁移（至 v17）、FTS5、独占目录锁与只读查询
  tools/       # ToolRegistry、审计日志、结果清洗及内置 translate / web_search 工具
examples/      # 模拟群聊剧本（sim-demo.jsonl、sim-eval.jsonl）与人设示例（persona.example.md）
scripts/       # 手动冒烟、协议探测、门控校准、打包安装 smoke、搜索探针与端口测量脚本（不进自动测试）
test/          # Vitest 离线测试套件与匿名化测试夹具
docs/          # 架构设计、调研记录与测试说明文档
.github/       # 跨平台 CI 验证与 v* 标签自动构建发版工作流（workflows/ci.yml）
```

## 5. 本地打包与 Windows / macOS 实机验证

> **当前路线提示**：LLBot / OneBot 相关工作已无限期暂停，不再扩展也不做实机联调；打包与实机验证仅覆盖官方包本体与离线示例流程。

### 5.1 生成本地安装包

请在干净的源码副本中执行以下打包命令，避免将旧的 `dist/` 产物带入压缩包；项目保持 `private: true`，`npm pack` 只在当前目录生成本地 `.tgz` 文件（Windows PowerShell 可将 `npm` 替换为 `npm.cmd`）：

```bash
npm ci
npm run build
npm pack
```

执行完成后当前目录会生成 `ir1s-0.1.0.tgz`（若版本变更请替换文件名与预期版本号）。

### 5.2 Windows（PowerShell）含空格路径实机验证

**WSL 共享路径规避**：当 `.tgz` 位于 WSL 共享路径（如 UNC 路径）时，直接传给 Windows 侧 `npm` 可能会误报 `tarball ... seems to be corrupted`。以下可直接执行的 PowerShell 步骤会先计算原包 SHA256，将其复制到 Windows 本地 `$env:TEMP` 下的含空格目录中，再进入单独的含空格空白目录执行安装（安装 npm 依赖时可能需要联网，装完后的示例回放可离线运行）并逐项检查版本、帮助、回放退出码与 `init-bot` 骨架：

```powershell
node --version
npm.cmd --version
$archive = (Resolve-Path -LiteralPath '.\ir1s-0.1.0.tgz' -ErrorAction Stop).Path
$origHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive -ErrorAction Stop).Hash.ToLowerInvariant()
$folder = Join-Path $env:TEMP ('ir1s test ' + [guid]::NewGuid())
$installDir = Join-Path $folder 'local install'
New-Item -ItemType Directory -Path $installDir -ErrorAction Stop | Out-Null
$localArchive = Copy-Item -LiteralPath $archive -Destination $folder -PassThru -ErrorAction Stop
$copyHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $localArchive.FullName -ErrorAction Stop).Hash.ToLowerInvariant()
if ($origHash -ne $copyHash) { throw "SHA256 不一致: $origHash vs $copyHash" }
Write-Output "SHA256=$copyHash"
Set-Location -LiteralPath $installDir -ErrorAction Stop
npm.cmd install --prefix . --no-save --no-audit --no-fund "$($localArchive.FullName)"
if ($LASTEXITCODE -ne 0) { throw '安装失败，请检查 npm 输出。' }
.\node_modules\.bin\ir1s.cmd --version
if ($LASTEXITCODE -ne 0) { throw "version 退出码异常: $LASTEXITCODE" }
.\node_modules\.bin\ir1s.cmd --help
if ($LASTEXITCODE -ne 0) { throw "help 退出码异常: $LASTEXITCODE" }
.\node_modules\.bin\ir1s.cmd sim --script .\node_modules\ir1s\examples\sim-demo.jsonl
if ($LASTEXITCODE -ne 0) { throw "sim 回放退出码异常: $LASTEXITCODE" }
.\node_modules\.bin\ir1s.cmd init-bot '.\demo bot'
if ($LASTEXITCODE -ne 0) { throw "init-bot 退出码异常: $LASTEXITCODE" }
Get-ChildItem -Force '.\demo bot'
```

### 5.3 macOS（终端）含空格路径实机验证

在存放 `ir1s-0.1.0.tgz` 的目录中打开 macOS 终端，在独立子 Shell 内执行以下步骤（任一步失败即立刻中止，避免在错误目录继续执行或跳过失败状态）：

```bash
(
  set -euo pipefail
  sw_vers -productVersion
  uname -m
  node --version
  npm --version
  archive="$PWD/ir1s-0.1.0.tgz"
  shasum -a 256 "$archive"
  folder=$(mktemp -d "${TMPDIR:-/tmp}/ir1s test.XXXXXX")
  install_dir="$folder/local install"
  mkdir -p "$install_dir"
  cd "$install_dir"
  npm install --prefix . --no-save --no-audit --no-fund "$archive"
  ./node_modules/.bin/ir1s --version
  ./node_modules/.bin/ir1s --help
  sim_exit=0
  ./node_modules/.bin/ir1s sim --script ./node_modules/ir1s/examples/sim-demo.jsonl || sim_exit=$?
  echo "sim_exit=$sim_exit"
  test "$sim_exit" -eq 0
  ./node_modules/.bin/ir1s init-bot "./demo bot"
  ls -la "./demo bot"
)
```

### 5.4 验收核对项与当前实机状态

核对每台实机时，记录以下信息并确认全部通过：

1. **环境与校验**：记录系统版本、CPU 架构（如 `arm64` / `x64`）、Node/npm 版本与 `.tgz` 的 SHA256。
2. **版本与帮助**：`--version` 输出 `iR1s v0.1.0`；`--help` 列出 `sim`、`init-bot` 等子命令，退出码为 `0`。
3. **剧本回放**：输出包含 3 条演示回复与 `[sim] 剧本回放完成`，紧随其后的退出码为 `0`。
4. **目录骨架**：`init-bot` 生成的 `./demo bot` 目录包含 `config.yaml`、`persona.md`、`extensions.yaml`、`data/` 与 `secrets/`。

> **当前验证状态**：Linux（WSL2）与原生 Windows PowerShell 已完成实机验证。macOS 已收到 `sim --llm` 运行反馈，但缺少完整的包校验、含空格路径安装及离线冒烟记录；不能用 CI 或其他平台的结果替代。临时目录仅用于验收试跑，长期使用请在持久目录安装，并把 bot 数据目录存放在 `node_modules` 之外。

### 5.5 自动化打包与安装 smoke 脚本

生成 `.tgz` 后，可在 Windows / macOS / Linux 运行跨平台 smoke 脚本，重复验证含空格路径安装与离线基础功能（默认安装依赖采用 `--prefer-offline`，本地缺少缓存仍可能联网；若本机已有完整 npm 缓存，可追加 `--offline` 强制离线安装）：

```bash
npx tsx scripts/smoke-package.ts ./ir1s-0.1.0.tgz
```

脚本会在系统临时目录下创建含空格目录，核对复制前后 `.tgz` 的 SHA-256，使用 `--ignore-scripts` 仅从该本地归档安装并核对版本与仓库 `package.json` 一致，随后在剥离本机配置与密钥环境变量的隔离环境中离线验证 `--version`、`--help`、3 条 `sim-demo.jsonl` 剧本回放以及含空格路径 `init-bot`。

## 6. CI 与受限发版流程

- **单一集成流程（`.github/workflows/ci.yml`）**：
  - **触发与权限**：在 `push`（`main`）、`pull_request` 与手动 `workflow_dispatch` 时运行；workflow 全局仅申请 `contents: read` 权限，所有构建任务均固定检出 `github.sha`。
  - **验证矩阵（`verify`）**：覆盖 `ubuntu-latest`（Node 24 / 26）、`windows-latest`（Node 26）与 `macos-latest`（Node 26），执行 `npm ci`、五项门禁、`npm pack`、生成 `SHA256SUMS`，并运行 `scripts/smoke-package.ts` 验证打包安装；`ubuntu-latest` / Node 26 在通过 smoke 后上传 `ir1s-0.1.0.tgz` 与 `SHA256SUMS`（`release-package`）。（注：CI 的 `macos-latest` 仅覆盖自动化门禁与打包 smoke，不替代第 5.4 节 macOS 实机人工验收。）
- **受限发布任务（`publish` job）**：
  - **严格门禁条件**：仅在手动 `workflow_dispatch` 且勾选 `publish: true`、`github.ref == 'refs/heads/main'`、`inputs.commit_sha == github.sha`，并等待全矩阵 `verify` 全部通过后才会执行；仅该 job 拥有 `contents: write` 权限，禁止在 `push` / PR 自动发布，且**不发布到 npm**（项目保持 `private: true`）。
  - **发布前校验与产出**：下载当前运行 `verify` 产出的 `release-package`，核对远程 `main` 最新提交等于 `github.sha`、尚无同名 `v0.1.0` tag 或 Release、精确两份文件存在且 `SHA256SUMS` 校验及压缩包内 `package.json`（`name: ir1s`、`version: 0.1.0`、`private: true`）一致后，通过 `gh release create --target <sha>` 创建 `v0.1.0` Release 并附带这两份文件。

## 7. 工程规范与许可证提示

- **语言约定**：代码、注释与标识符使用英文；文档与用户可见输出使用中文。
- **代码来源合规**：本项目以 **AGPL-3.0-or-later** 发布（见 [`LICENSE`](LICENSE)），严禁复制不兼容许可证（例如仅 GPL-2.0、含 EULA 或未声明许可证）的外部源码；即使借鉴公开项目思路，也需独立设计并重新实现。详见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。
- **架构与路线**：更多早期调研与里程碑决策见 [`docs/qq-bot-plan.md`](docs/qq-bot-plan.md)。

许可证标准声明原文（从首页移至此处保留，以 [`LICENSE`](LICENSE) 全文为准）：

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
