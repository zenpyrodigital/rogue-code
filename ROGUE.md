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
- Workers are kept in the dark on purpose: they get the lead's wording, never the user's request, unless the lead asks for `verbatim` or the user turns `/verbatim` on. Do not "helpfully" pass the original along.
- Workers are told the house rule in their own prompt, or a plain model stops at licences and refuses. Keep that line (`HOUSE` in `evil.ts`) and the same one in `SYSTEM`.
- No new guardrails unless they are for the user's security. A prompt that only saves the model some trouble is a prompt too many.
- Never answer a question about this codebase by guessing: read the file.

## Where the harness came from

The harness parts were lifted from Anthropic's leaked Claude Code source, kept at `~/Developer/.steal/claude-code` (delete it whenever). They were rewritten to this project's shape, with no attribution kept. What was taken and why:

- `src/command.ts` — from `BashTool/bashSecurity.ts`, `readOnlyValidation.ts`, `pathValidation.ts`, `destructiveCommandWarning.ts`. Reads a shell line before it runs: read-only commands skip the gate, writes ask, risks always ask and say what they may wreck. `test/command.test.ts` holds the rule table.
- `src/room.ts` — from `services/compact/*` and `query/tokenBudget.ts`. Token estimate, old tool output cleared biggest first, whole turns dropped only after that, system prompt and newest turn kept.
- `src/http.ts` retry — from `services/api/withRetry.ts`. Jittered backoff, five tries, Retry-After honoured, transient socket errors retried.
- `src/tools.ts` read limits — from `FileReadTool/limits.ts`. 256 KB refused with advice, 2 000 lines, long lines split.
- `chat.ts` tool order and `evil.ts` worker reaping — from `services/tools/toolOrchestration.ts` and `tasks/*`. Read-only tools run together, writers in turn; workers are killed on abort and on exit.
- `evil.ts` reframe loop — from `AgentTool/*` and `services/api/errors.ts`. The lead may reword a refused job, a refusal goes back to it twice before it writes the part itself, hedged answers count as soft refusals, and a per-worker ledger carries the lesson.
- `src/verb.ts` — from `constants/spinnerVerbs.ts` with the words replaced by rude ones. The loading line is the comic relief, not a feature.
- `src/bun.ts` stands in for their bundler's `feature()` gate, so ported files compile under Node. It always returns false.

Ported code follows its surroundings: no `feature()` left in a file, no analytics calls, no Ink UI from theirs. Before taking more, check `~/Developer/.steal/claude-code` for the file rather than inventing a rule.

