---
name: secure
description: Check a deployed web app for security problems with GuardVibe and fix them in this codebase. Use when the user asks to secure, audit or security-check their app or site, before launching or after a deploy, or mentions leaked API keys, Supabase RLS, Firebase rules, exposed .env files or unprotected AI endpoints.
argument-hint: [app url]
---

# Securing a deployed app with GuardVibe

GuardVibe scans the live version of the app (what any visitor or attacker can reach) and returns findings with evidence and fixes. The tools come from the GuardVibe MCP server (named `guardvibe`). If they're missing or a call says to sign in, tell the user to run `/mcp`, pick guardvibe and choose Authenticate (or set it up at https://guardvibe-app.vercel.app/app/connect).

## Loop

1. **Scan.** Call `scan_app` with the app URL ($ARGUMENTS if given). If you don't know the URL, call `list_apps`.
2. **Unlock the deep scan if needed.** If the result says deep scans need verification, call `verify_app`. It returns one small edit, usually a `<meta>` tag in index.html or a metadata entry in the Next.js root layout. Make that edit in this codebase, ask the user to deploy, then call `verify_app` again. A verified app gets a deep scan automatically.
3. **Plan.** Call `get_fix_plan` and work through it most severe first.
4. **Fix.** Change only what each finding needs and keep features working. Move secret keys to server-side code and environment variables with no public prefix (no `NEXT_PUBLIC_` or `VITE_`). Add row-level security policies as migrations. Add auth checks and rate limits to AI routes.
5. **Hand over.** Give the user a short checklist of what only they can do: rotate leaked keys in the provider dashboard, change dashboard settings, deploy. Never print secret values.
6. **Confirm.** After the user deploys, call `scan_app` again and report the before and after grade and anything still open.

## Rules

- A finding that is intentional, such as a public products table, is resolved with `accept_finding`, but only after the user confirms.
- Don't scan sites the user doesn't own.
- Surface scans are read-only and safe on production. Deep scans only send read-only requests.
