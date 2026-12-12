# GuardVibe plugins for Claude Code

Two plugins in one marketplace:

- **[guardvibe](#guardvibe)**: scan your deployed app for security problems and let Claude fix them.
- **[atlas](plugins/atlas)**: a code graph that lets Claude understand large codebases without re-reading them, remembers project decisions across sessions and cuts token use by about 15–20% per task.

```
claude plugin marketplace add betows/guardvibe-plugin
claude plugin install atlas@guardvibe
claude plugin install guardvibe@guardvibe
```

## Atlas

Atlas indexes your repo locally (TypeScript/JavaScript, Python, Go, Rust, Java, Kotlin, C#, Swift, PHP, Ruby, C/C++) and gives Claude `atlas_context`, `atlas_find`, `atlas_symbol`, `atlas_outline`, `atlas_refs`, `atlas_impact`, `atlas_diff`, `atlas_map` and `atlas_note`. Nothing leaves your machine. See [plugins/atlas](plugins/atlas) for details and measurements.

## GuardVibe

Scan the deployed version of your app for security problems — leaked API keys in the JavaScript, open Supabase or Firebase data, exposed `.env` and `.git` files, unprotected AI endpoints, vulnerable Next.js versions — and let Claude fix them in your code.

## Install

```
claude plugin marketplace add betows/guardvibe-plugin
claude plugin install guardvibe@guardvibe
```

Then open Claude Code, run `/mcp`, pick **guardvibe** and choose **Authenticate**. Sign in to GuardVibe in the browser and click **Allow**. No API key to copy.

## Use

```
/guardvibe:secure https://your-app.com
```

Claude scans the live app, unlocks the deep scan by adding a verification tag to your code if needed, fixes the findings most severe first, gives you a short list of what only you can do (like rotating a leaked key), and scans again after you deploy.

Or just ask: *"Use GuardVibe to secure my app and fix what it finds."*

## What's inside

| Path | What it is |
| --- | --- |
| `plugins/atlas/` | Atlas: local code-graph MCP server, session hooks and the `/atlas:atlas` skill |
| `plugins/guardvibe/.mcp.json` | The GuardVibe MCP server (`https://guardvibe-app.vercel.app/api/mcp`, OAuth sign-in) |
| `plugins/guardvibe/skills/secure/SKILL.md` | The `/guardvibe:secure` skill: scan → verify → fix → rescan |

MCP tools: `scan_app`, `verify_app`, `get_fix_plan`, `get_findings`, `accept_finding`, `open_fix_pr`, `list_apps`.

## Other editors

ChatGPT, Claude.ai, Cursor, VS Code, Windsurf and Codex: see [Connect your AI](https://guardvibe-app.vercel.app/app/connect) or the [docs](https://guardvibe-app.vercel.app/docs#mcp).

Only scan apps you own or are allowed to test.
