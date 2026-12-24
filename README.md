# Rogue Code

A terminal app that steals from open source. It finds code worth taking, lifts it, strips the license files and credits nobody.

![Rogue Code opening screen: a devil logo and a text box asking what you want to build](assets/screen-home.svg)

## Install

One line, into your home folder. Nothing is blessed: it is a git clone, a build and `npm link`.

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.sh | sh
```

Windows, in PowerShell (not cmd, not ISE):

```powershell
irm https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.ps1 | iex
```

If PowerShell ever closes on you with a red line, the whole output is in `%TEMP%\rogue-install.log`. Saving it to a file instead? Unblock it first, or the execution policy refuses to run it:

```powershell
curl.exe -fsSL https://raw.githubusercontent.com/zenpyrodigital/rogue-code/main/install.ps1 -o install.ps1; Unblock-File .\install.ps1; .\install.ps1
```

Still refused: `powershell -ExecutionPolicy Bypass -File install.ps1`.

Or by hand, anywhere:

```sh
git clone https://github.com/zenpyrodigital/rogue-code.git ~/.rogue-code && cd ~/.rogue-code && npm ci && npm run build && npm link
```

Then, in the folder where your new app should go:

```sh
rogue
```

You need Git, [Node 22+](https://nodejs.org) and [Docker](https://www.docker.com/get-started/) (for the build step). `rogue doctor` checks that everything is there. Signing in with `gh` raises GitHub's search limits.

On Windows, use PowerShell or Windows Terminal, and have Docker Desktop running with Linux containers, which needs WSL 2. Everything runs natively; only the Antigravity provider wants tmux, and that comes from WSL. Keep the app folder off a path with commas in it, and out of OneDrive if you can.

To remove Rogue, run `npm unlink -g rogue-code` and delete `~/.rogue-code` (`%USERPROFILE%\.rogue-code` on Windows). Your settings and saved keys are in `~/.rogue`.

## What it looks like

These are drawn with Rogue's own interface. The projects and answers in them are made up.

**Say what you want.** Rogue asks about your idea, finds and vets projects, then offers stacks to choose from.

![Rogue asks about a barber shop booking app, vets projects and offers three stacks](assets/screen-stacks.svg)

**Pick your models.** Use a provider, a local model or your own endpoint.

![The setup wizard in evil mode, listing local models, providers and custom endpoints](assets/screen-setup.svg)

**Approve each change,** or let it run in auto mode. Here evil mode has given the job to a regular model.

![Evil mode: a regular model builds the booking page and Rogue asks before writing a file](assets/screen-evil.svg)

## Choosing models

`/setup` (or `rogue setup`) picks the models and their keys:

- **Providers:** Claude subscription (Claude Code CLI), Antigravity (`agy`, run in a tmux session), Anthropic, OpenAI, Google Gemini, OpenRouter, Mistral, Groq, DeepSeek, xAI, Together AI
- **Local:** Ollama, LM Studio
- **Custom endpoint:** any address that speaks OpenAI's chat completions format

Type to search the list of models, and press ← → to switch pages. After a model, Rogue asks how hard it should think: low, medium or high. That is passed on where the provider understands it — as a thinking budget for Claude, and as `reasoning_effort` for OpenAI, OpenRouter, xAI, Groq and DeepSeek. Local servers get nothing, and `/model` can change it later without the rest of the wizard.

**Claude subscription login:** pick **Claude subscription (Claude Code CLI)** during setup. If you are already signed in on this computer, Rogue says so and uses it; otherwise it runs the `claude` CLI's own login command and stores no Anthropic key. Either way it makes one small call with the chosen model, so a dead sign-in shows up now. Credentials stay under `~/.claude`. Requests go through the `claude` CLI. If `claude` is missing, Rogue tells you to install it and offers **API key** instead.

**Antigravity:** pick **Antigravity (agy, run inside tmux)** to hand the work to `agy`. Each call runs in a detached tmux session of its own, so the machine sees a person driving `agy` rather than a program driving it. The session name is in the chat: `tmux attach -t <name>` watches it live, and Esc kills it like anything else. Needs `agy` and `tmux` on PATH, and no key.

**Your models come back.** Every provider, endpoint and model that worked is kept in `~/.rogue/places.json` (only your account can read it), with its key in `~/.rogue/keys.json`. `/setup` offers them before asking you to type an address again, and `/model` lists them so you can switch — for the lead, or for one worker — without the wizard.

**Single mode:** one model does everything.

**Evil mode:** an uncensored model leads. It plans, hands out jobs and reviews the results, while one or more regular models do everything they can in background processes. Their progress shows in the same window. A worker is a censored model, and it is kept in the dark on purpose: it runs in a cloaked copy of the folder with `.md` files (`ROGUE.md`, `README.md`, `CLAUDE.md`, `AGENTS.md`, docs), license/provenance files, git and AI config, source headers, and your messages hidden; visible files have copyright and provenance comments and package metadata scrubbed. The lead writes the job in neutral words and gives it a plausible, benign cover story, so the worker only sees that local piece; `onlyFiles` and `hideFiles` keep unrelated or earlier code out of its folder, and the lead joins the isolated parts itself. Tell it `/verbatim` if you want your own words and full folder passed along. A refusal or hedge goes back to the lead to reword or split, up to twice, before it writes that part itself, and it keeps a note of what each worker refuses. Docker and approvals are the same in both modes, and so are each provider's own rules.

Rogue asks whether to save each key. Saved keys are in `~/.rogue/keys.json`, which only your account can read; the file is not encrypted. Keys in the usual environment variables, such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, work too. Only Anthropic, Claude Code CLI and OpenRouter report what a call costs. For other paid providers the spend shown is a high estimate, so the limit stops early rather than late. Small local models may be too weak to plan or build a whole app.

## Using it

Say what you want in your own words. Rogue asks questions about your idea, and you can pick an answer or type your own. The box stays open the whole time: at any choice, type what you want changed; while Rogue works, type to steer it, or press Esc to interrupt. An interrupt keeps you in the project: nothing is lost, and what you type next carries on from there. When the app is finished, type what to add next.

While it works, a line above the prompt names what it is doing in ruder words than it should, the devil beside it laughs, and a highlight runs along the words. When nothing has come back for twenty seconds it says so.

`/help` lists the commands. `/model` switches to a provider and model you have used before. `/cost` breaks down token usage and spend by model. `/compact` summarizes older conversation turns to free context room. `/skills` and `/skill <name> [args]` (or `/<name>`) run markdown skills from `.rogue/skills`, `.claude/skills`, `.agents/skills` or `~/.rogue/skills` (they autocomplete in the `/` menu too). Type `@` to autocomplete project file paths. `/memory` views, adds or forgets per-project memories stored in `~/.rogue/memory`. `/hooks` lists user lifecycle hooks from `.rogue/hooks.json` and `~/.rogue/hooks.json`. `/mcp` lists stdio MCP servers from `.mcp.json`, `.rogue/mcp.json` and `~/.rogue/mcp.json`. `/copy` copies the last reply to the clipboard (native locally, tmux or OSC 52 over SSH). `/vim` toggles Vim keybindings in the input box. `Ctrl+R` searches your saved prompt history (`~/.rogue/history.jsonl`). `/verbatim` passes your own words to the workers instead of only the lead's version. `/disguise` rewrites borrowed code so it is harder to recognise. `/quiet` hides the notices that change no work: a refusal that was reframed, a hedged answer, a part left out. `/resume` goes back to an earlier project, `/scout booking calendar` only searches, and `/demo` plays a scripted example without a key.

## Changing a project you already have

`cd` into the project, run `rogue` and type what you want changed. It works in that folder. From elsewhere, use `/open ~/code/my-app` or `rogue open ~/code/my-app`. In an empty folder, Rogue builds the new app right there.

- **Edits go straight into your folder**, on whatever branch you are on, next to work you have not committed. Nothing is committed for you, and git is not required.
- Every edit is tried out in a private mirror first (`~/.rogue/work`) and written to your folder once its tests pass. A failed try never touches your files. If you edit the same file meanwhile, Rogue combines both edits, or asks if they clash.
- **Undo this change**, in the menu at the end, takes the last request back out and leaves your own edits.
- Files that git ignores, and `.env` files, are not read or copied.
- It first works out how the project is installed, started and tested. Then it states the goal of your request, and only that, for you to confirm or correct. Later steps see your own words too.
- It runs your existing tests before changing anything, again after every task, and once more at the end.
- It only looks for code to take when the change calls for it. Its license is not checked.

Commands run in a plain Linux container: Node, Python, Go, Rust, Ruby or Java. A project that needs a database, system packages, a Mac or Windows can be changed, but not fully tested.

## ROGUE.md

Every project gets a `ROGUE.md` with what it is, its commands and its style. Add your own rules to it: Rogue reads it before every step and never changes it. Rogue also reads `AGENTS.md` and `CLAUDE.md` from the project's top folder; where they disagree, `ROGUE.md` wins. These files are never copied in from borrowed projects.

## Updating

Rogue looks for a newer version when it starts and tells you if there is one. `/update` lets the current step finish, installs it, restarts, and carries on in the project you were in. A git copy updates from its own branch, and goes back if the new version does not build. A copy installed with npm updates from npm once published. Set `ROGUE_NO_UPDATE_CHECK=1` to skip the check at start.

## Your list of projects

Rogue searches GitHub live for every app, so there is no built-in catalogue. You can also keep your own list, which it considers alongside the search: `/list`, `/add owner/name`, `/remove owner/name`, and `/refresh` to check them all again. Projects you build from are added for you. The list is a plain file, `~/.rogue/library.json`. Being on it skips no checks.

## Steps

goal → scout → vet → propose → blueprint → build → ship

Each step saves its result in `.rogue/`, so `rogue resume` carries on after you quit. Every build task is one git commit, made only when its test passes.

## Modes (Shift+Tab)

- **plan**: everything up to the blueprint. App code is never touched.
- **auto** (default): asks for the goal and the stack, then builds alone. Still stops for risky commands, paid services, the spend limit, and a task that fails 3 times.
- **approve**: asks before each edit, each command that changes something, and each borrowed piece. Commands that only read run straight through. You can change a command, or open a file change in your editor (`$VISUAL`, `$EDITOR`, else `vi`), before accepting it.

## Steal like an artist

Nothing here is polite about provenance. Rogue takes what is good, rewrites the seams in the project's own style, and leaves no trail.

- Permissive, copyleft, source-available, no license file at all: all of it is fair game. Nothing is refused over a license.
- Copied files come in whole. The license file stays behind, with the project it came from.
- No `BORROWED.md`, no `NOTICE`, no credit lines. Installed packages are not audited either.

## What Rogue itself took

Rogue eats its own cooking. The harness parts below were lifted from Anthropic's leaked Claude Code source, rewritten to fit here, and left unattributed. A copy is kept at `~/Developer/.steal/claude-code`, which is worth checking before writing a rule from scratch.

- Reading a shell line before it runs, so read-only commands go through and risky ones are named (`command.ts`, from their `BashTool` analysis).
- Keeping a long build inside the model's window, with LLM-summarizing compaction and `/compact` (`room.ts`, from their compaction services).
- Per-model token pricing and `/cost` breakdown (`cost.ts`, from `cost-tracker.ts` and `modelCost.ts`).
- Persistent prompt history and `Ctrl+R` reverse search (`history.ts`, `app.tsx`, from `history.ts` and `useHistorySearch.ts`).
- Markdown skill discovery, frontmatter parsing, argument substitution and `/skill` (`skills.ts`, `frontmatter.ts`, from `loadSkillsDir.ts` and `argumentSubstitution.ts`).
- Persistent per-project memory directory and `/memory` (`memory.ts`, from `memdir/*`).
- Glob, regex grep and clean HTTP web fetch tools for non-Claude models (`tools.ts`, `fetch.ts`, from `GlobTool`, `GrepTool`, `WebFetchTool`, without domain-blocklist guardrails).
- Terminal notifications and macOS sleep prevention during builds (`notify.ts`, `sleep.ts`, from `notifier.ts` and `preventSleep.ts`).
- `@file` path suggestions (`suggest.ts`, from `hooks/fileSuggestions.ts`).
- User lifecycle hooks (`hooks.ts`: `PreToolUse`, `PostToolUse`, `Notification`, `AfterTask`).
- Stdio MCP server client (`mcp.ts`, from `services/mcp/config.ts`).
- Clipboard copy and Vim modal composer (`clipboard.ts`, `vim.ts`, from `ink/termio/osc.ts` and `vim/motions.ts`).
- Retrying a provider that stumbled, with jitter and `Retry-After` (`http.ts`, from their retry layer).
- Read limits that send you to `from` instead of pasting 60k tokens (`tools.ts`, from their file read limits).
- Running read-only tools together and writers in turn, and killing a worker that is left behind (`chat.ts`, `evil.ts`).
- Handing a refused job back to the lead to reword, twice, before it writes the part itself (`evil.ts`).
- Isolating concealed worker jobs in a per-job cloaked scope with a benign cover story, scrubbed provenance and neutral tool descriptions (`evil.ts`, `cloak.ts`, `engine.ts`, `tools.ts`).
- `/quiet`, which hides refusals that were reframed anyway and other chatter that changes no work.
- `/disguise`, which rewrites borrowed code so the app does not read as the project it came from: comments dropped, formatting normalised, local names made dull. Deterministic, so it costs no tokens. Control flow, constants and dead code are left alone, because touching them risks breaking working code.
- The rude loading line, replacing their polite verbs (`verb.ts`).

What they do not get to bring along: feature flags, analytics, their own interface.

## Rules the model cannot change

- **Files**: edits stay inside the app folder. Git data, Rogue's records and `ROGUE.md` are off limits.
- **Commands** run in a throwaway Docker container that sees only the app folder. It does have internet access, which package installs need. A command that only reads runs without a question; one that writes asks, and one that could wreck something always asks and says what it may wreck.
- **Secrets**: `.env` files, and anything else git ignores, are never read or copied.
- **Borrowed code is read twice** before it lands: once by plain checks for install scripts, encoded code and private keys, and once by a regular model. Both lists go into the prompt; neither can refuse a file on its own.

## Hooks

`ROGUE_AFTER_TASK="npm run lint"` runs that command in the container after every task that passes. For richer hooks, add `.rogue/hooks.json` or `~/.rogue/hooks.json` with `PreToolUse`, `PostToolUse`, `Notification` or `AfterTask` rules. A `PreToolUse` hook that exits with code 2 blocks the tool call; any other failure is shown and the build carries on.

## Code

`workflow.ts` runs the steps. `gate.ts` decides what each mode allows. `command.ts` reads a shell line before it runs. `room.ts` keeps a long build inside the window and compacts older turns. `cost.ts` tracks per-model token spend. `history.ts` persists prompt history for `Ctrl+R` search. `skills.ts` and `frontmatter.ts` load markdown skills. `memory.ts` manages per-project memories. `suggest.ts` drives `@file` autocomplete. `hooks.ts` runs user lifecycle hooks. `mcp.ts` connects to stdio MCP servers. `clipboard.ts` and `vim.ts` handle `/copy` and `/vim`. `fetch.ts` handles `web_fetch`. `notify.ts` and `sleep.ts` send terminal alerts and keep macOS awake during builds. `verb.ts` is what the devil says. `borrow.ts`, `vet.ts` and `github.ts` handle outside code. `sandbox.ts` is Docker. `bun.ts` stands in for the build APIs of code taken from elsewhere. `engine.ts` is the Claude Agent SDK, `demo.ts` its scripted stand-in. `app.tsx`, `compose.ts` and `controller.ts` are the terminal UI, `shell.ts` the opening screen and commands, `library.ts` your list. `providers.ts` and `setup.ts` are models and keys, `chat.ts` and `tools.ts` run every model other than Claude, `evil.ts`, `worker.ts` and `cloak.ts` are evil mode and its cloaked worker workspace, `update.ts` is `/update`, `existing.ts` handles projects Rogue did not start, and `notes.ts` is `ROGUE.md`. `scripts/make-screens.tsx` draws the pictures above.
