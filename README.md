# Rogue Code

A terminal app that builds new apps from open source projects. It looks for code to reuse first, checks that you are allowed to use it, and credits every piece.

```sh
npm install && npm run build && npm link
rogue            # opens the text box: type what you want to build
rogue doctor     # checks Node, API key, Docker, GitHub
```

Needs Node 22+ and Docker (for the build step). Rogue asks for an Anthropic API key and keeps it until you quit; set `ANTHROPIC_API_KEY` to skip that. Signing in with `gh` raises GitHub's search limits.

## Using it

Say what you want in your own words. Rogue asks questions about your idea, and you can pick an answer or type your own. The box stays open the whole time: at any choice, type what you want changed; while Rogue works, type to steer it, or press Esc to interrupt. When the app is finished, type what to add next.

`/help` lists the commands. `/resume` goes back to an earlier project, `/scout booking calendar` only searches, and `/demo` plays a scripted example without a key.

## Your list of projects

Rogue searches GitHub live for every app, so there is no built-in catalogue. You can also keep your own list, which it considers alongside the search: `/list`, `/add owner/name`, `/remove owner/name`, and `/update` to check them all again. Projects you build from are added for you. The list is a plain file, `~/.rogue/library.json`. Being on it skips no checks.

## Steps

goal → scout → vet → propose → blueprint → build → ship

Each step saves its result in `.rogue/`, so `rogue resume` carries on after you quit. Every build task is one git commit, made only when its test passes.

## Modes (Shift+Tab)

- **plan**: everything up to the blueprint. App code is never touched.
- **approve** (default): asks before each edit, command and borrowed piece. You can change a command, or open a file change in your editor (`$VISUAL`, `$EDITOR`, else `vi`), before accepting it.
- **auto**: asks for the goal and the stack, then builds alone. Still stops for copyleft licenses, suspicious files, paid services, the spend limit, and a task that fails 3 times.

## Rules the model cannot change

- **Licenses** are read from the license text closest to each file, plus the file's SPDX header. Permissive passes, copyleft asks, anything else is reference only. This is a filter, not legal advice.
- **Files**: edits stay inside the app folder. Git data and Rogue's records are off limits.
- **Commands** run in a throwaway Docker container that sees only the app folder. It does have internet access, which package installs need.
- **Installed packages** (npm, Python, Go) are checked at the end. `BORROWED.md` lists each one whose license is not plainly permissive or could not be read.
- **Credits**: `BORROWED.md` and `NOTICE` are written from Rogue's own log, not by the model.

## Code

`workflow.ts` runs the steps. `gate.ts` decides what each mode allows. `borrow.ts`, `license.ts`, `packages.ts`, `vet.ts` and `github.ts` handle outside code. `sandbox.ts` is Docker. `engine.ts` is the Claude Agent SDK, `demo.ts` its scripted stand-in. `app.tsx`, `compose.ts` and `controller.ts` are the terminal UI, `shell.ts` the opening screen and commands, `library.ts` your list.
