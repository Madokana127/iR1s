# 贡献指南（Contributing）

感谢关注并参与 **iR1s**（`ir1s`）的开发。提交代码或文档前，请先阅读以下约定与检查流程。

## 开发环境

- **Node.js**：`^24.0.0 || >=26.0.0`（Node 24 LTS 或 `>= 26` 正式版；不支持奇数版本 Node 25 与预发布版，需内置 `node:sqlite` 与 SQLite FTS5）。
- **操作系统**：支持 Windows、macOS 与 Linux。

安装依赖：

```bash
npm install
```

## 常用 npm scripts 与提交前五项检查

`package.json` 定义的主要脚本如下：

- `npm run dev`：通过 `tsx` 直接运行 CLI（如 `npm run dev -- --help`）
- `npm run typecheck`：TypeScript 类型检查（`tsc --noEmit`）
- `npm run lint`：ESLint 静态代码检查（`eslint .`）
- `npm run format`：Prettier 自动格式化（`prettier --write .`）
- `npm run format:check`：Prettier 格式校验（`prettier --check .`）
- `npm run build`：编译生成 `dist/`（`tsc -p tsconfig.build.json`）
- `npm test`：运行 Vitest 测试套件（`vitest run`）

提交代码或发起 Pull Request 前，**必须全部通过以下五项检查**：

```bash
npm run typecheck
npm run lint
npm run format:check
npm run build
npm test
```

## 编码与工程约定

- **语言分工**：代码、注释、标识符与提交信息使用**英文**；文档、CLI 帮助与面向用户的提示文案使用**中文**。
- **TypeScript 与依赖**：保持严格 TypeScript（`strict: true`、`noUncheckedIndexedAccess: true`、`verbatimModuleSyntax: true`）与 ESM（`NodeNext`）；保持依赖精简，优先使用 Node 内置模块（如 `node:sqlite` 通过 `Store` 接口封装，便于替换）。
- **跨平台兼容（Windows 与 macOS）**：
  - `package.json` 的脚本与自动化命令不得依赖特定 Shell 专有命令（如 `rm -rf`、`cp`）。
  - 所有文件路径拼接与解析统一使用 `node:path`（注意 Windows 与 POSIX 路径分隔符及盘符差异，以及 Windows 下目录/文件权限模型差异）。
- **常量与配置**：项目名称常量统一放在 `src/config/constants.ts`；新增配置字段必须提供保守默认值，确保仅含 `llm` 段的最小配置仍可加载成功。

## 测试规则

- **纯离线与可注入**：自动测试只允许使用合成数据与本地假服务端（Mock HTTP / WebSocket），**严禁连接真实 QQ 服务或真实模型 API**。
- **禁止真实 `sleep`**：测试中不得使用真实等待延迟；时钟（`SimClock` / `ManualClock`）、随机数（`GateRandomSource`）、LLM 客户端（`LlmClient`）、网络请求（`fetchFn` / `webSocketFactory`）与平台适配器（`PlatformAdapter`）均应通过参数注入。
- **严禁真实群数据与泄露**：测试代码与夹具中不得出现真实 QQ 号、群号、昵称、`openid`、密钥、访问令牌或本机绝对路径。`test/fixtures/` 目录受 [`test/fixtures-leak-scan.test.ts`](test/fixtures-leak-scan.test.ts) 约束；如需从抓取样本制作夹具，务必先使用 `ir1s capture-anon` 匿名化并通过泄露扫描。
- **控制全量测试频次与端口占用**：切勿无间隔循环运行全量 `npm test`，以免短时间内耗尽本机 `TIME_WAIT` 临时端口池（详见 [`docs/test-port-usage.md`](docs/test-port-usage.md)）。调试单个模块时请优先运行单文件测试（例如 `npx vitest run test/cli.test.ts`）；新增测试应尽量在单文件内复用假服务端，或优先直接注入 `fetchFn` / `webSocketFactory`，需要 `ECONNREFUSED` 端口时请使用 `test/helpers/refused-port.ts` 的 `startRefusedPort()`。

## 密钥与本地数据安全

**绝对不要提交**任何本地配置、密钥或运行数据，包括但不限于：

- `config.local.yaml`、`config.yaml`、`.env`
- 密钥目录与密钥文件（如 `secrets/`、`*.secret`、`*.token`）
- 原始抓取文件（`capture/`、`captures/`、`capture-*.jsonl`、`qqbot-probe/`、`qqbot-probe-*.jsonl`）
- 本地数据与数据库文件（`data/`、`*.db`、`*.db-wal`、`*.db-shm`）

以上路径已配置在 `.gitignore` 中，提交前仍请检查 `git status` 与待提交变更内容。

## 许可证与代码来源

- 本项目以 **AGPL-3.0-or-later**（[`LICENSE`](LICENSE)）发布，你提交的所有贡献均视为按相同许可证授权。
- **严禁直接复制其他项目的代码**，除非满足以下全部条件：
  1. 原代码的许可证与 **AGPL-3.0-or-later** 明确兼容（不得引入未声明许可证的代码、仅 GPL-2.0 的代码，或附带额外使用限制/EULA 条款的代码）；
  2. 在 Pull Request 描述中明确说明代码来源、原始作者与原许可证；
  3. 完整保留原文件要求的版权与许可证声明。
- 若仅借鉴公开项目的设计思路，请独立设计并重新实现，避免直接搬运源码。

## 提交信息规范

Commit Message 请使用**英文祈使句**（Imperative Mood），简要概括本次改动意图，例如：

- `Add qqbot inbound attachment size check`
- `Fix budget reservation cleanup on timeout`
- `Document security policy and contribution workflow`
