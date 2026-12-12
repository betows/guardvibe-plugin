---
name: atlas
description: Work in a large or unfamiliar codebase with few tokens using the Atlas code graph. Use when exploring code, planning a change, tracing a bug, reviewing changes, or when the context or session budget is tight.
---

# Atlas: understand the code without re-reading it

Atlas keeps a graph of this repository (files, functions, classes, imports, who calls what, and notes) that updates incrementally as files change. Use it instead of broad Grep/Glob/Read exploration.

## The loop

1. **Orient**: `atlas_context` with the task in plain words. It returns the relevant files, the code of the most relevant functions and signatures of related ones, within a budget (default 4000 tokens). For a new repo, `atlas_map` gives the layout and key files.
2. **Locate**: `atlas_find` for a name or words (camelCase-aware, fuzzy). Faster and cheaper than grepping for definitions.
3. **Read narrowly**: `atlas_symbol` for one function or class (with its callers and callees). `atlas_outline` for a file's structure with line ranges, then `Read` with `offset`/`limit` for just that range. Read a whole file only when you are about to edit it broadly.
4. **Before changing shared code**: `atlas_refs` (every use site) and `atlas_impact` (dependents and the tests to run).
5. **Review**: `atlas_diff` maps uncommitted changes to the functions they touch, their dependents and tests.
6. **Remember**: `atlas_note` saves a decision, gotcha or convention on a file, symbol or `repo`. Notes are shown at the start of every later session and next to the code they are about, flagged when the file changed since.

## Token discipline

- One `atlas_context` call usually replaces 5–15 searches and reads. Raise `budget` only if the answer is clearly missing.
- Don't re-read files already in context. Batch independent calls. Stop exploring as soon as you can act.
- Reuse existing helpers (`atlas_find` first). Make the smallest change that works. Never paste whole files back; show only what changed.
- Run only the tests `atlas_impact`/`atlas_diff` list, then the full suite once at the end if it is cheap.

## Settings (environment variables)

- `ATLAS_READ_GUARD=off`: don't intercept the first whole-file Read of large files (default threshold 600 lines, `ATLAS_READ_GUARD_LINES`).
- `ATLAS_RULES=off`: don't add the working rules at session start.
- `ATLAS_SESSION=off`: no session-start summary at all.
- The cache lives in `.atlas/` at the repo root (git-ignored automatically). Delete it to rebuild.
