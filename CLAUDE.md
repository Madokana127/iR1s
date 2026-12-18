# Project Instructions for AI Agents

This file provides instructions and context for AI coding agents working on this project.

<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:1105d646 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/core-concepts/sync-concepts.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->


## 项目约定：iR1s（`ir1s`）

`AGENTS.md` 与 `CLAUDE.md` 的本节手动同步。先读[协作与验收](docs/agent-workflow.md)，开发与打包见[开发指南](DEVELOP.md)，阶段结论见[项目计划](docs/qq-bot-plan.md#4-里程碑)。

- **架构**：独立 TypeScript / Node.js 工具。`sim` 和官方 `qqbot`（默认只读）接入统一事件模型，经群会话、门控、应答器和发送调度处理。`Store` 封装 `node:sqlite`；`src/llm` 封装 OpenAI 兼容与 Anthropic 提供方。LLBot / OneBot 无限期暂停。
- **分工**：`conductor` 规划、派工、验收和关单（模型与客户端不固定）；`executant` 写代码与测试；`critic` 只读复审冻结快照；`tuner` 仅在独立副本执行门禁、变异与还原。通过 Herdr 协作时先独立检查环境，再独立查询角色；每条命令分开执行。遇到实际权限拦截立即停工报告，不绕过。
- **工程**：严格 TypeScript、ESM、精简依赖。代码、注释、标识符与提交信息用英文，文档与用户提示用中文。兼容 Windows 和 macOS，路径用 `node:path`，npm scripts 不依赖特定 Shell。禁止复制 GPL/AGPL 源码。
- **验证**：Node `^24.0.0 || >=26.0.0`。Herdr 中使用 fnm 时先执行 `export PATH="$FNM_MULTISHELL_PATH/bin:$PATH"`。安装依赖后运行 `npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build`、`npm test`。自动测试仅用合成数据、假模型和本地假服务。真实群聊长测由用户另行启动。
- **边界**：禁止读取、搜索、打印或暂存 `config.local.yaml`、密钥及真实群数据。不得修改 `.beads`、`.claude`、`.codex`、`.cursor`、`.agents` 等工具配置。提交、推送和 Dolt 远端同步各需用户明确授权；子角色不得关单、提交、推送或执行 `rm -rf`。
