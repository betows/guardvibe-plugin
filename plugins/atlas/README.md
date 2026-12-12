# Atlas: a code graph for Claude

Claude spends most of its tokens **reading**: grepping around, opening whole files, re-reading them after a compaction, re-discovering the same facts every session. Atlas gives Claude a map of your codebase instead: it briefs Claude on where each prompt lands in the code, checks every edit for what it broke, and catches incomplete changes before Claude says it's done.

```
claude plugin marketplace add betows/guardvibe-plugin
claude plugin install atlas@guardvibe
```

Needs Node.js 18+. No API key, no account, nothing leaves your machine.

## What it does

**On every prompt, a briefing.** Before Claude's first turn, Atlas works out where the prompt lands in your code and adds a short pre-read: the files and functions to start from (with the code of short ones), files that usually change together, the exact test command and relevant notes. It understands:

- vague and precise prompts, in English or Portuguese ("a sessão do usuário expira cedo demais" finds `sessions.py`)
- quoted error messages (found in the code and mapped to the function that raises them) and stack traces (Python, JS/TS, Go)
- "I broke something in my last change": the uncommitted diff becomes the briefing
- "add X": where the closest existing feature is registered, so nothing gets left out

Small talk ("ok, continue", "valeu, pode dar push") gets nothing, so it never adds noise.

**On every edit, a check.** After each Edit/Write, Atlas reports what the edit broke elsewhere: references left dangling by a rename or removal, call sites that no longer match a changed signature, invalid JSON, unbalanced braces.

**Before "done", a completeness check.** When Claude is about to stop, Atlas re-checks the files it changed, and also compares a new feature with its closest existing sibling: *"New actionAlignMiddleLeft looks like existing actionAlignLeft. actionAlignLeft is also wired in actions/index.ts, App.contextMenu.tsx, locales/\*.json — actionAlignMiddleLeft isn't."* Claude fixes it or says it's intentional. It asks at most twice per session.

**Security on every edit (GuardVibe rules).** The lines an edit adds are checked for what AI-written code ships most often: hardcoded keys (AWS, Stripe live, GitHub, AI providers), secrets in browser-exposed env vars (`NEXT_PUBLIC_…SECRET`), SQL and shell injection, `eval`, XSS sinks, TLS or JWT verification turned off, permissive CORS with credentials, weak password hashing, `Math.random` tokens, open redirects, logged credentials. Only new lines are reported, tests and fixtures are skipped, and `atlas-ignore` on a line silences it. Run over everything in four real repos (335k lines), the rules raise 9 findings, most worth a look. To check the deployed app from the outside, there's [GuardVibe](https://guardvibe.app).

**Test output without the noise.** `atlas_test` runs the project's own test, typecheck, lint or build command and returns the failures, each in-repo location with its enclosing function, and the summary. A 97-line pytest run comes back as 24 lines, and the full log stays in `.atlas/runs/`. It also says which failing tests have nothing to do with your uncommitted changes, so Claude doesn't chase failures that were there before. Only the project's detected commands can run: file arguments must exist inside the repo and test filters are limited to safe characters.

**The library version you actually have.** `atlas_lib` looks APIs up in the installed version, offline: `.d.ts` files and bundled docs in `node_modules`, Python virtualenvs and the Go module cache. In a Next.js 16 app, "cookies set options" returns the options table from `node_modules/next/dist/docs` for 16.5.1, not what the model remembers from an older version. Briefings point to it when a prompt names a dependency.

**Memory that survives compaction.** Before Claude Code compacts the context, Atlas writes a hand-off from the transcript and gives it back right after compaction: the task, what the user asked since, files changed with line counts, commands that failed (so they aren't retried blindly) and the last test result. Every session is also journaled in `.atlas/journal.json` (task, files, test result). Session start lists recent sessions, and briefings recall earlier sessions that touched the same files.

**Subagents start informed.** When Claude launches a subagent, the briefing for the subagent's task is appended to its prompt, so it doesn't re-explore. Permission rules are untouched.

**Terse mode**, opt-in: `ATLAS_TERSE=on` for the shortest useful answers.

**A graph of your repo** behind all of this: files, functions, classes, methods, types, imports and who-calls-what for TypeScript/JavaScript, Python, Go, Rust, Java, Kotlin, C#, Swift, PHP, Ruby, C/C++ and Markdown, including monorepo workspace packages, `tsconfig` aliases and barrel files, plus co-change history from git. Updates are incremental (889 files index in about 1 s, then under 0.3 s; a briefing takes about 0.7 s on that repo). The cache lives in `.atlas/`, git-ignored automatically.

**Tools that answer in one call what usually takes many:**

| Tool | Instead of |
| --- | --- |
| `atlas_context "<task>"` | 5–15 greps and file reads: relevant files and the code of the key functions within a token budget |
| `atlas_test` | running tests/builds with Bash and reading hundreds of lines of passing output |
| `atlas_lib` | guessing a library's API from memory, or fetching docs for the wrong version |
| `atlas_check` | finding out after the fact that a change was incomplete: broken references, signature mismatches, missing wiring, co-changed files, tests to run |
| `atlas_find` | grepping for a definition |
| `atlas_symbol` | reading a 1,500-line file to see one function (comes with its callers and callees) |
| `atlas_outline` | reading a file to learn its structure |
| `atlas_refs` | a round of greps to find every place something is wired: code, string registries, locale JSON and config |
| `atlas_impact` | guessing what breaks: call sites by file and directory, plus the tests to run |
| `atlas_diff` | reading a whole diff: maps changes to functions, dependents and tests |
| `atlas_map` | `ls -R` and opening READMEs |

**Memory across sessions**: `atlas_note` saves decisions and gotchas on a file, symbol or the repo, shown at every session start and next to the code they describe (flagged when that code changed since). Session start also lists the stack and the test/typecheck/lint commands.

## Measured

**Finding the right code.** 39 prompts across flask, gin, excalidraw and a Next.js app: specific and vague, English and Portuguese, error messages, stack traces, and small talk that should get nothing (`eval/cases.json`):

| | 1.0 | 1.1 |
| --- | --- | --- |
| Right file ranked first | 60% | **77%** |
| Right files in the top 5 | 77% | **91%** |
| Small talk correctly left alone | 2 of 4 | **4 of 4** |

**End to end**, headless Claude Code on real repos, with and without Atlas 1.2. Bugs were planted in [gin](https://github.com/gin-gonic/gin) and each fix was checked with `go test`. Every run, with and without Atlas, fixed its bug:

| Task (prompt as given) | Without | With Atlas 1.2 |
| --- | --- | --- |
| "rotas com barra no final estão perdendo a barra quando o path é limpo, conserta" | $0.339, 10 turns, 419k input tokens | **$0.296**, 7 turns, 293k (−13% cost) |
| "when a query param is repeated in the URL we get the wrong value back. fix it" | $0.357, 11.3 turns, 502k | **$0.319**, 9 turns, 400k (−11%) |
| "quebrei alguma coisa na minha última mudança, os testes estão falhando. arruma" | $0.324, 8.7 turns, 382k | **$0.293**, 7.7 turns, 306k (−10%) |
| excalidraw (889 files): "adiciona uma ação no menu de contexto pra trocar as cores de traço e de fundo" | $1.236, 43.5 turns | **$1.085**, 40.5 turns (−12%) |

Means of 3 runs per cell (2 for excalidraw), all with a warm prompt cache. Every Atlas run on the gin tasks was cheaper than the average without it. In the excalidraw task every run, with and without Atlas, wired the new action in all five required places (action, index, type union, context menu, locale). Earlier measurements on excalidraw with 1.0: −13% on an impact question, −15% on implementing an action.

Gains are biggest on large codebases, vague prompts and "I broke it" prompts; smallest on tiny, well-named edits that one grep finds.

## Settings

Environment variables:

- `ATLAS_BRIEF=off` turns off the per-prompt briefing; `ATLAS_BRIEF_TOKENS=1600` sets its maximum size.
- `ATLAS_CHECK=off` turns off the checks after edits and before finishing; `ATLAS_SECURITY=off` only the security rules.
- `ATLAS_MEMORY=off` turns off the compaction hand-off and session journal; `ATLAS_SUBAGENT=off` the subagent briefing.
- `ATLAS_TERSE=on` asks for very short answers. `ATLAS_TEST_TIMEOUT=600` (seconds) limits `atlas_test`.
- `ATLAS_READ_GUARD=off` turns off the large-file read guard; `ATLAS_READ_GUARD_LINES=1000` changes its threshold.
- `ATLAS_RULES=off` drops the working rules from the session start; `ATLAS_SESSION=off` drops the whole session-start summary.
- `ATLAS_ROOT=/path` indexes a different directory than the project root.

Delete `.atlas/` to rebuild from scratch. To share notes with your team, remove `notes.json` from `.atlas/.gitignore` and commit it.

## CLI

The same tools work from a terminal:

```
node server/atlas.mjs map
node server/atlas.mjs context "how are invoices emailed"
node server/atlas.mjs refs '{"name":"sendInvoice","tests":true}'
node server/atlas.mjs check
```

## How it works

Dependency-free Node modules. `server/atlas.mjs` speaks MCP over stdio: it strips comments and strings, extracts symbols with language-aware rules, resolves imports (relative paths, aliases, workspace packages, Python modules, Go packages, Rust `crate::` paths), links identifier uses to definitions (member calls like `obj.method()` go to methods, `pkg.Func()` to the imported module), and ranks files with PageRank. `server/brain.mjs` reads the prompt (Portuguese-to-code vocabulary, concept synonyms, stemming, stack frames, quoted strings, recency), scores symbols against the task (idf-weighted matches on names, paths, signatures, doc comments and function bodies, with a coverage bonus for files that match every concept), spreads relevance along call edges and abstains when nothing clearly matches. The checks compare each changed file with its version at HEAD. `runner.mjs` runs and condenses commands, `lib.mjs` indexes installed packages once per version, `memory.mjs` reads the session transcript for the hand-off and journal, and `security.mjs` holds the GuardVibe rules.

Tests: `node --test server/`.
