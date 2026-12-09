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


## Build & Test

Requires Node `^24.0.0 || >=26.0.0`. The default PATH in herdr agent panes may resolve to Node 22; in an agent shell run `export PATH="$FNM_MULTISHELL_PATH/bin:$PATH"` first.

```bash
npm install
npm run typecheck      # tsc --noEmit
npm run lint           # eslint
npm test               # vitest run
npm run build          # tsc -p tsconfig.build.json -> dist/
npm run format:check   # prettier --check
npx tsx src/cli/bin.ts doctor   # environment self-check (Node, node:sqlite, FTS5, config, dataDir, LLM)
```

## Architecture Overview

`iR1s` (package and CLI command `ir1s`) is a standalone TypeScript/Node tool that lets an LLM join QQ group chats: read all messages (including images and stickers), speak on its own initiative, sound human, and offer a few useful functions. Plan, research and decisions: `docs/qq-bot-plan.md`.

Layers: platform adapters (`src/adapters`: OneBot 11 personal account via the LLBot protocol endpoint first, official QQ Bot later, plus a simulated group for tests) → unified event model (`src/core`) → SQLite store (`src/store`) → conversation core (zero-cost speak gate, then a single-model loop) → LLM providers (`src/llm`: OpenAI-compatible and Anthropic). We do not implement the QQ protocol ourselves; the protocol endpoint is an external, replaceable process.

## Conventions & Patterns

- Code, comments and identifiers in English; docs and user-facing text in Chinese.
- Strict TypeScript, ESM, minimal dependencies. `node:sqlite` sits behind a `Store` interface so it can be swapped.
- Must work on Windows and macOS: no shell-specific npm scripts (`rm -rf`, `cp`), paths via `node:path`.
- Never copy GPL/AGPL code (MaiBot, AstrBot, ...); take ideas only.
- Work split: orchestrator (Claude Code) plans and accepts; worker (Pi) writes code and tests; reviewer (Pi) reviews. No commit or push without the user's permission.
- Do not modify tool configs (`.beads`, `.claude`, `.codex`, `.cursor`, `.agents`) as part of feature work.
