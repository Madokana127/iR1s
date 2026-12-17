# iR1s

> 鸢尾传信，愿你收到好消息。

`iR1s`（命令名 `ir1s`）是一个独立的 TypeScript / Node.js 工具，用于让大模型加入 QQ 群聊。

> [指令手册](COMMAND.md) · [配置与排错细节](DETAIL.md) · [开发、打包与实机验证](DEVELOP.md)
>
> `.tgz` 安装包未附带上述三份文档；安装后可运行 `--help` 查看命令，或前往 [iR1s 源码仓库](https://github.com/Madokana127/iR1s) 阅读完整说明。

## 能做什么

- **读懂群聊并按节奏接话**：接收群内文字、图片和表情，先判断是否需要回应，再拆成自然短句逐步发出。
- **官方 QQ Bot 与本地模拟群**：支持模拟群聊（`sim`）和官方 QQ Bot（`qqbot`），正式接入默认只读，方便先观察回复效果。
- **按需扩展功能（默认关闭）**：可开启表情包收集与发送、翻译、联网搜索（Tavily / DeepSeek）、外部扩展工具或群聊记忆。

## 支持环境

- **Node.js**：`^24.0.0 || >=26.0.0`（Node 24 LTS 或 `>= 26` 正式版，需支持内置 `node:sqlite` 与 SQLite FTS5；不支持奇数版本 Node 25 与预发布版）
- **操作系统**：Windows / macOS / Linux

## 离线试跑（无需 QQ 账号或模型密钥）

内置的 `sim` 演示模式不读配置文件、不联网，适合初次试跑。

### 从源码目录试跑

```bash
npm install
npm run build
node dist/cli/bin.js --version
node dist/cli/bin.js sim --script examples/sim-demo.jsonl
```

**预期结果**：`--version` 输出 `iR1s v0.1.0`；回放输出 3 条演示 `@` 回复，最后打印 `[sim] 剧本回放完成` 并退出 `0`。

### 从 `.tgz` 安装包试跑（按系统展开）

> 安装 npm 依赖时可能需要联网，安装完成后即可离线运行。以下命令均从 `.tgz` 所在目录开始执行。

<details>
<summary>macOS / Linux（终端）</summary>

```bash
archive="$PWD/ir1s-0.1.0.tgz"
mkdir -p ./ir1s-demo && cd ./ir1s-demo
npm install --prefix . --no-save --no-audit --no-fund "$archive"
./node_modules/.bin/ir1s --version
./node_modules/.bin/ir1s sim --script ./node_modules/ir1s/examples/sim-demo.jsonl
```

</details>

<details>
<summary>Windows（PowerShell）</summary>

若 `.tgz` 位于 WSL 共享路径，请先复制到 Windows 本地目录再在其所在目录执行，避免 npm 误报压缩包损坏（自动中转与含空格路径验证见 [DEVELOP.md](DEVELOP.md)）。

```powershell
$archive = (Resolve-Path -LiteralPath '.\ir1s-0.1.0.tgz' -ErrorAction Stop).Path
New-Item -ItemType Directory -Path '.\ir1s-demo' -Force | Out-Null
Set-Location -LiteralPath '.\ir1s-demo'
npm.cmd install --prefix . --no-save --no-audit --no-fund "$archive"
.\node_modules\.bin\ir1s.cmd --version
.\node_modules\.bin\ir1s.cmd sim --script .\node_modules\ir1s\examples\sim-demo.jsonl
```

</details>

## 下一步

未执行全局 `npm link` 时，请按所在目录替换后文命令中的 `ir1s`：

- **`.tgz` 安装目录（`ir1s-demo`）内**：替换为 `./node_modules/.bin/ir1s`（Windows 为 `.\node_modules\.bin\ir1s.cmd`），示例配置与剧本位于 `./node_modules/ir1s/config.example.yaml` 与 `./node_modules/ir1s/examples/`。
- **源码目录内**：替换为 `node dist/cli/bin.js`（需先 `npm run build`）或 `npm run dev --`（免编译，如 `npm run dev -- --help`）。

1. **查看命令与参数**：运行 `ir1s --help`，或在源码库查阅 [指令手册](COMMAND.md)。
2. **接入模型与官方 QQ Bot**：运行 `ir1s init-bot ./bots/my-qqbot`，参照 [`config.example.yaml`](config.example.yaml) 填写配置，用 `ir1s doctor --bot ./bots/my-qqbot` 自检后先只读试跑，详见 [配置与排错细节](DETAIL.md)。
3. **开发、打包与实机验证**：参见 [开发、打包与实机验证](DEVELOP.md) 与 [贡献指南](CONTRIBUTING.md)。

## 使用须知

- **只读与模型调用**：默认 `qqbot.allowSend: false`、`qqbot.allowAllGroups: false` 且 `groups.allowlist` 为空（拒绝所有群）。接入白名单（或显式为官方 QQ Bot 开启 `qqbot.allowAllGroups: true`）后，只读试跑**仍会把收到的群消息写入本地数据库**，上下文和图片也可能发给配置的模型，仅拦截群内发送；开启 `allowSend: true` 前须由你确认。
- **隐私与外发**：`config.local.yaml`、`secrets/`、`data/` 及探针/采集原始文件只留本机，勿提交或外传；`run --verbose --show-content` 会输出完整正文与完整 `openid`，排查后请关闭并清理日志；开启联网搜索时，模型生成的搜索词会发往 Tavily 或 DeepSeek。
- **合规与风险**：大模型备案、用户告知与内容过滤等要求，请部署方与运营方在启用前自行对照平台最新服务协议、运营规范及相关法规核对并承担责任；使用第三方个人号协议端存在风控和封号风险。
- **路线暂停**：LLBot / OneBot 相关工作已无限期暂停，仅保留已有只读采集与脱敏工具；`ir1s run` 当前仅支持 `sim` 与 `qqbot`。
- **安全反馈**：发现安全漏洞请按 [安全政策](SECURITY.md) 私下提交，报告中勿附带真实群数据或密钥。

## 许可证

本项目以 **AGPL-3.0-or-later** 发布，全文见 [`LICENSE`](LICENSE)（英文版权声明文本保留于 [DEVELOP.md](DEVELOP.md)）：可自由使用、修改与分发；分发修改版或通过网络向他人提供交互服务时，须按同一许可证提供修改版源码；不提供任何担保。

## 致谢

感谢 Claude Sonnet 5.5、Gemini 4 Neon 和 GPT6.3Astra 作为 Conductor 统筹整个项目，感谢 Gemini 4 Hydrogen 和 DeepSeek v4.1 Flash 1017 作为 Executant 为项目贡献代码。感谢 GLM5.4 和 GPT6.2Sol 审查项目，感谢 MiniMax M4 验证项目。

感谢 [@RainYangty](https://github.com/RainYangty) 给予项目的指导与支持。
