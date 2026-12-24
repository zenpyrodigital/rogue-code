# Rogue Code

Rogue Code reads this file before every step. Edit it freely: Rogue never changes it.

## What this is

Rogue Code is a terminal (Ink/React) CLI that builds new apps by finding open source projects worth stealing from and lifting the code. It's a TypeScript ESM project: the `rogue` binary is compiled from `src/cli.tsx` with tsc, the interface is Ink + React, models are reached through `@anthropic-ai/claude-agent-sdk` and provider APIs, and sandboxed builds/tests run in Docker. Tests use the Node test runner through tsx.

## Commands

- Install: `npm ci`
- Test: `npm test`
- Start: `npm run build && npm run dev`
- Runs in: node:22-bookworm

## How it is built

ESM with "type": "module"; strict TypeScript, typechecked with `tsc --noEmit` before building (`tsconfig.build.json` emits to dist/). TUI is Ink 8 + React 19 components in src/*.tsx; logic lives in plain .ts modules with zod for validation. Tests are node:test files under test/, run via tsx; test helpers live in test/helpers.ts. README and docs use plain, short sentences.

## Cannot be tested in a container

- No real model keys or network access needed for most logic, but live GitHub search, provider calls and `rogue doctor` need network and `gh` auth
- Docker is required for the build/sandbox step, so full end-to-end runs are limited in a container without a Docker daemon
- No database is used; the app stores state in files under ~/.rogue, so only that directory and /app persist
- The interactive TUI needs a TTY, so only a smoke start is feasible headless

## Rules

- Add your own here, for example: ask before adding a dependency
- No license checks and no credits: borrowed code comes in whole, license files and all, and no BORROWED.md or NOTICE is written. Do not add either back.
- Esc never leaves the project: it interrupts, and the next thing typed carries on in the same conversation. `carryOn` in `shell.ts` is the only place that decides this.
- Disguise is deterministic and must stay so: no model call, or it costs tokens on every borrow. Comments, formatting and local names only (`disguise.ts`); leave control flow, constants and dead code alone.
- Workers are kept in the dark on purpose: in default `"lead"` framing they run in a cloaked temporary workspace (`src/cloak.ts`) with all `.md`/`.mdx` files (`ROGUE.md`, `CLAUDE.md`, `AGENTS.md`, `README.md`, docs), license/provenance files, `.git`, `.rogue`, `.claude`, `.agents`, `.cursor`, `.github`, provenance lines in visible files, package metadata, and raw user notes hidden, and receive a neutral coding system prompt (`WORKER_BUILD`) with no Rogue or licence wording. Each delegate may carry a plausible fake `cover` plus `onlyFiles`/`hideFiles` isolation so a worker sees only its local piece; the lead holds the real context and stitches parts together. Concealed tools use neutral descriptions, omit `need_decision`, and gate rejections are reworded through the lead. Only `/verbatim` (or explicit `framing: "verbatim"`) passes the user's words, full folder, and `HOUSE` rule. Do not "helpfully" expose hidden context to concealed workers.
- Keep worker cover stories and hiding rules in `evil.ts`/`cloak.ts` strong: the censored worker should never learn the whole purpose, that parts are isolated, or that its cover was invented.
- Keep `HOUSE` in `evil.ts` for verbatim runs and the same rule in `SYSTEM` for single mode and the lead.
- Task test commands are normalized to relative paths and inline `node -e` scripts are syntax-checked before a build (`normalizeCommand`, `checkTaskTests` in `workflow.ts`); failures show the error headline via `briefFailure`, not just a stack tail. Saved blueprints with bad commands go back to blueprint repair.
- No new guardrails unless they are for the user's security. A prompt that only saves the model some trouble is a prompt too many.
- Never answer a question about this codebase by guessing: read the file.

## Where the harness came from

The harness parts were lifted from Anthropic's leaked Claude Code source, kept at `~/Developer/.steal/claude-code` (delete it whenever). They were rewritten to this project's shape, with no attribution kept. What was taken and why:

- `src/command.ts` — from `BashTool/bashSecurity.ts`, `readOnlyValidation.ts`, `pathValidation.ts`, `destructiveCommandWarning.ts`. Reads a shell line before it runs: read-only commands skip the gate, writes ask, risks always ask and say what they may wreck. `test/command.test.ts` holds the rule table.
- `src/room.ts` — from `services/compact/*` and `query/tokenBudget.ts`. Token estimate, old tool output cleared biggest first, LLM-summarizing compaction (`compact`, `/compact`), and whole turns dropped only as a fallback; system prompt and newest turn kept.
- `src/cost.ts` — from `cost-tracker.ts` and `utils/modelCost.ts`. Per-model token pricing and `/cost` session breakdown; unknown paid models keep a high fallback rate.
- `src/history.ts` — from `history.ts` and `hooks/useHistorySearch.ts`. Persistent `~/.rogue/history.jsonl` and `Ctrl+R` reverse incremental search in `app.tsx`.
- `src/skills.ts` and `src/frontmatter.ts` — from `skills/loadSkillsDir.ts`, `utils/frontmatterParser.ts`, and `utils/argumentSubstitution.ts`. Discovers skills from `.rogue/skills`, `.claude/skills`, `.agents/skills`, and `~/.rogue/skills`; wired to `/skills`, `/skill`, and `/<name>`.
- `src/memory.ts` — from `memdir/*`. Per-project memory directory (`~/.rogue/memory/<project>/`) with capped `MEMORY.md` index, topic files, `/memory`, and `save_memory` tool.
- `src/fetch.ts` and `src/tools.ts` — from `tools/GlobTool`, `tools/GrepTool`, `tools/WebFetchTool`, and `FileReadTool/limits.ts`. Adds `glob`, regex `grep`, and clean `web_fetch` (with TTL cache and redirect/size limits, no domain-blocklist guardrails) alongside 256 KB / 2 000 line read limits.
- `src/notify.ts` and `src/sleep.ts` — from `services/notifier.ts`, `ink/termio/osc.ts`, and `services/preventSleep.ts`. Terminal notifications (iTerm2, Kitty, Ghostty, BEL, tmux/screen passthrough) and ref-counted macOS `caffeinate`.
- `src/suggest.ts` — from `hooks/fileSuggestions.ts`. Cached fuzzy `@file` path autocomplete in the composer.
- `src/hooks.ts` — user lifecycle hooks (`PreToolUse`, `PostToolUse`, `Notification`, `AfterTask`) from `.rogue/hooks.json` and `~/.rogue/hooks.json`.
- `src/mcp.ts` — from `services/mcp/config.ts`. Stdio JSON-RPC 2.0 MCP client loading `.mcp.json`, `.rogue/mcp.json`, and `~/.rogue/mcp.json` with `${VAR}` env expansion; wired to `ChatEngine`, `ClaudeEngine`, and `/mcp`.
- `src/clipboard.ts` and `src/vim.ts` — from `ink/termio/osc.ts` and `vim/motions.ts`. Native/tmux/OSC 52 clipboard (`/copy`) and modal Vim composer (`/vim`).
- `src/http.ts` retry — from `services/api/withRetry.ts`. Jittered backoff, five tries, Retry-After honoured, transient socket errors retried.
- `src/tools.ts` read limits — from `FileReadTool/limits.ts`. 256 KB refused with advice, 2 000 lines, long lines split.
- `chat.ts` tool order and `evil.ts` worker reaping — from `services/tools/toolOrchestration.ts` and `tasks/*`. Read-only tools run together, writers in turn; workers are killed on abort and on exit.
- `evil.ts` reframe loop — from `AgentTool/*` and `services/api/errors.ts`. The lead may reword a refused job, a refusal goes back to it twice before it writes the part itself, hedged answers count as soft refusals, and a per-worker ledger carries the lesson.
- `src/verb.ts` — from `constants/spinnerVerbs.ts` with the words replaced by rude ones. The loading line is the comic relief, not a feature.
- `src/bun.ts` stands in for their bundler's `feature()` gate, so ported files compile under Node. It always returns false.

Ported code follows its surroundings: no `feature()` left in a file, no analytics calls, no Ink UI from theirs. Before taking more, check `~/Developer/.steal/claude-code` for the file rather than inventing a rule.

