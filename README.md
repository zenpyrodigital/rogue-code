# Rogue Code

A terminal app that builds new apps from open source projects. It looks for code to reuse first, checks that you are allowed to use it, and credits every piece.

```sh
npm install && npm run build && npm link
rogue doctor                             # checks Node, API key, Docker, GitHub
rogue demo                               # the whole workflow, scripted, no API key
rogue scout "booking calendar"           # find and vet projects only, no API key
rogue "a self-hosted booking system"     # the real thing
```

Needs Node 22+, Docker (for the build step) and `ANTHROPIC_API_KEY`. Signing in with `gh` raises GitHub's search limits.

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

`workflow.ts` runs the steps. `gate.ts` decides what each mode allows. `borrow.ts`, `license.ts`, `packages.ts`, `vet.ts` and `github.ts` handle outside code. `sandbox.ts` is Docker. `engine.ts` is the Claude Agent SDK, `demo.ts` its scripted stand-in. `app.tsx` and `controller.ts` are the terminal UI.
