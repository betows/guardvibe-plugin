# Atlas: a code graph for Claude

Claude spends most of its tokens **reading**: grepping around, opening whole files, re-reading them after a compaction, re-discovering the same facts every session. Atlas gives Claude a map of your codebase instead, so it reads only what it needs.

```
claude plugin marketplace add betows/guardvibe-plugin
claude plugin install atlas@guardvibe
```

Needs Node.js 18+. No API key, no account, nothing leaves your machine.

## What it does

- **Builds a graph of your repo**: files, functions, classes, methods, types, imports and who-calls-what, for TypeScript/JavaScript, Python, Go, Rust, Java, Kotlin, C#, Swift, PHP, Ruby, C/C++ and Markdown. It understands monorepo workspace packages, `tsconfig` path aliases and barrel files.
- **Updates incrementally**: only files whose content changed are re-parsed (889 files index in about 1 s; after that, under 0.3 s). The cache lives in `.atlas/` and is git-ignored automatically.
- **Answers in one call what usually takes many**:

| Tool | Instead of |
| --- | --- |
| `atlas_context "<task>"` | 5–15 greps and file reads. Returns the relevant files and the code of the key functions within a token budget |
| `atlas_find` | grepping for a definition |
| `atlas_symbol` | reading a 1,500-line file to see one function (comes with its callers and callees) |
| `atlas_outline` | reading a file to learn its structure |
| `atlas_refs` | a round of greps to find every place something is wired: code, string registries, locale JSON and config |
| `atlas_impact` | guessing what breaks: call sites by file and directory, plus the tests to run |
| `atlas_diff` | reading a whole diff: maps changes to functions, dependents and tests |
| `atlas_map` | `ls -R` and opening READMEs |

- **Remembers across sessions**: `atlas_note` saves decisions and gotchas on a file, symbol or the repo. They're shown at the start of every later session (and after compaction) and next to the code they describe, flagged when that code has changed since.
- **Keeps sessions lean**: a short set of working rules at session start (explore with the graph, read narrowly, smallest change, no echoing files back, short replies), and a guard that intercepts the *first* whole-file read of a very large file (600+ lines) to suggest the outline. Reading it again goes through.

## Measured

On [excalidraw](https://github.com/excalidraw/excalidraw) (889 files), each task run in headless Claude Code with and without Atlas:

| Task | Without | With Atlas |
| --- | --- | --- |
| "What breaks if `mutateElement`'s signature changes?" | $0.254, 5 turns, 1,751 output tokens | **$0.221**, 4 turns, **938** output tokens |
| Implement a new editor action end to end (mean of 3 runs each) | $0.772, 33 turns, 988k input, 10.6k output tokens | **$0.656**, 28 turns, **828k** input, **9.0k** output tokens |

About 15–20% cheaper per task, with fewer turns and smaller, additive diffs. Results vary from run to run (one of the three Atlas runs cost $0.81), so treat these as indicative, not guaranteed.

Your savings depend on the repo and the task: biggest on large codebases, long sessions and "where/what/why" questions; smallest on tiny, well-named edits that one grep finds.

## Settings

Environment variables:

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
```

## How it works

A single dependency-free Node script (`server/atlas.mjs`) that speaks MCP over stdio. It strips comments and strings, extracts symbols with language-aware rules, resolves imports (relative paths, aliases, workspace packages, Python modules, Go packages, Rust `crate::` paths), links identifier uses to definitions (member calls like `obj.method()` go to methods, `pkg.Func()` to the imported module), and ranks files with PageRank. `atlas_context` scores symbols against the task (BM25-style on names, paths, signatures and doc comments), spreads relevance along call edges and packs code within the budget.

Tests: `node --test server/`.
