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
