// node --test plugins/atlas/server
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { openAtlas, rankForPrompt, analyzeChanges, briefing, conventions } from "./brain.mjs";

const ATLAS = new URL("./atlas.mjs", import.meta.url).pathname;
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] }).toString();

function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-brain-"));
  git(dir, "init", "-q");
  for (const [f, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), src);
  }
  git(dir, "add", "-A");
  git(dir, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  return dir;
}
const FILES = {
  "package.json": JSON.stringify({ scripts: { test: "vitest run", typecheck: "tsc --noEmit" }, devDependencies: { vitest: "1", typescript: "5" } }),
  "src/auth/session.ts": "/** Session cookie lifetime. */\nexport const SESSION_TTL = 3600;\nexport function createSession(userId: string) {\n  return { userId, expires: Date.now() + SESSION_TTL };\n}\n",
  "src/billing/invoice.ts": 'export function sendInvoice(orgId: string, amount: number) {\n  if (!orgId) throw new Error("Invoice has no organization");\n  return amount;\n}\n',
  "src/billing/invoice.test.ts": 'import { sendInvoice } from "./invoice";\ntest("x", () => sendInvoice("o", 1));\n',
  "src/api.ts": 'import { sendInvoice } from "./billing/invoice";\nimport { createSession } from "./auth/session";\nexport function handle() {\n  createSession("u");\n  return sendInvoice("o", 2);\n}\n',
  "src/actions.ts": "export function actionDeleteUser(id: string) {\n  return id;\n}\n",
  "src/registry.ts": 'import { actionDeleteUser } from "./actions";\nexport const ACTIONS = [actionDeleteUser];\n',
  "locales/en.json": '{ "deleteUser": "Delete user" }\n',
};

test("ranks Portuguese, vague and error-message prompts; abstains on chit-chat", () => {
  const dir = repo(FILES);
  const a = openAtlas(dir);
  assert.equal(rankForPrompt(a, "a sessão do usuário expira cedo demais").files[0], "src/auth/session.ts");
  assert.equal(rankForPrompt(a, 'I get "Invoice has no organization" when paying').files[0], "src/billing/invoice.ts");
  assert.equal(rankForPrompt(a, "invoice emails").files[0], "src/billing/invoice.ts", "tests rank below the code they test");
  for (const p of ["obrigado! pode commitar e dar push", "ok, continue", "what is 2 + 2?"]) assert.ok(rankForPrompt(a, p).abstain, p);
  assert.match(briefing(a, "sendInvoice charges twice"), /src\/billing\/invoice\.ts/);
  assert.match(briefing(a, "sendInvoice charges twice"), /npx vitest run src\/billing\/invoice\.test\.ts/);
  assert.equal(conventions(a).runner, "vitest");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("finds dangling references, signature mismatches, bad JSON and missing wiring", () => {
  const dir = repo(FILES);
  const w = (f, s) => fs.writeFileSync(path.join(dir, f), s);
  w("src/auth/session.ts", "export const SESSION_TTL = 3600;\nexport function startSession(userId: string) {\n  return userId;\n}\n");
  w("src/billing/invoice.ts", "export function sendInvoice(orgId: string, amount: number, currency: string) {\n  return amount;\n}\n");
  w("src/actions.ts", "export function actionDeleteUser(id: string) {\n  return id;\n}\nexport function actionDeleteOrg(id: string) {\n  return id;\n}\n");
  w("locales/en.json", '{ "deleteUser": "Delete user", }\n');
  const a = openAtlas(dir);
  const res = analyzeChanges(a, ["src/auth/session.ts", "src/billing/invoice.ts", "src/actions.ts", "locales/en.json"]);
  const all = res.must.join("\n");
  assert.match(all, /createSession was removed\/renamed .* still used at .*src\/api\.ts:4/);
  assert.match(all, /sendInvoice\(2 → 3 params\) .*src\/api\.ts:5 \(2 args\)/);
  assert.match(all, /locales\/en\.json is not valid JSON/);
  assert.match(res.check.join("\n"), /actionDeleteOrg looks like existing actionDeleteUser .*src\/registry\.ts.*locales\/en\.json/);
  const out = execFileSync("node", [ATLAS, "check"], { cwd: dir }).toString();
  assert.match(out, /Must fix:/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("hooks: brief, post-edit and stop speak the Claude Code hook protocol", () => {
  const dir = repo(FILES);
  const sid = `t${process.pid}`;
  const run = (cmd, input) => execFileSync("node", [ATLAS, cmd], { cwd: dir, input: JSON.stringify({ session_id: sid, cwd: dir, ...input }) }).toString();
  const brief = JSON.parse(run("brief", { prompt: "the invoice amount is wrong" }));
  assert.equal(brief.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.match(brief.hookSpecificOutput.additionalContext, /src\/billing\/invoice\.ts/);
  assert.equal(run("brief", { prompt: "valeu!" }), "");
  fs.writeFileSync(path.join(dir, "src/auth/session.ts"), "export const SESSION_TTL = 1;\n");
  const post = JSON.parse(run("post-edit", { tool_name: "Edit", tool_input: { file_path: path.join(dir, "src/auth/session.ts") } }));
  assert.match(post.hookSpecificOutput.additionalContext, /createSession was removed/);
  const stop = JSON.parse(run("stop-check", {}));
  assert.equal(stop.decision, "block");
  assert.equal(run("stop-check", { stop_hook_active: true }), "");
  fs.rmSync(path.join(os.tmpdir(), `atlas-session-${sid}.json`), { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("atlas_test: runs only the project's own commands and condenses the output", async () => {
  const { commandFor, condense } = await import("./runner.mjs");
  const dir = repo(FILES);
  const a = openAtlas(dir);
  assert.equal(commandFor(a, {}), "npm test");
  assert.equal(commandFor(a, { what: "typecheck" }), "npm run typecheck");
  assert.equal(commandFor(a, { files: ["src/billing/invoice.test.ts"] }), "npx vitest run src/billing/invoice.test.ts");
  assert.throws(() => commandFor(a, { files: ["../etc/passwd"] }), /outside/);
  assert.throws(() => commandFor(a, { filter: "x; rm -rf /" }), /filter/);
  assert.throws(() => commandFor(a, { what: "deploy" }), /what must be/);
  const raw = [...Array(200)].map((_, i) => ` ✓ passing test ${i}`).join("\n") + "\n FAIL  src/billing/invoice.test.ts > x\nAssertionError: expected 1 to be 2\n ❯ src/billing/invoice.ts:2:3\n\n Tests  1 failed | 200 passed\n";
  const c = condense(a, raw, false);
  assert.ok(c.shown < 15, `shown ${c.shown}`);
  assert.match(c.text, /AssertionError/);
  assert.match(c.text, /1 failed \| 200 passed/);
  assert.match(c.text, /← sendInvoice/);
  assert.doesNotMatch(c.text, /passing test 5\b/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("memory: hand-off before compaction and a journal recalled by later briefings", async () => {
  const M = await import("./memory.mjs");
  const dir = repo(FILES);
  const sid = `m${process.pid}`;
  const tr = path.join(dir, "t.jsonl");
  const L = (o) => JSON.stringify(o);
  fs.writeFileSync(
    tr,
    [
      L({ type: "user", message: { content: "the invoice amount is wrong for refunds" } }),
      L({ type: "assistant", message: { content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: path.join(dir, "src/billing/invoice.ts") } }] } }),
      L({ type: "assistant", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "npx vitest run src/billing" } }] } }),
      L({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b1", is_error: true, content: "Exit code 1\nAssertionError: expected 2 to be 3" }] } }),
      L({ type: "user", message: { content: "also handle zero amounts" } }),
    ].join("\n"),
  );
  fs.appendFileSync(path.join(dir, "src/billing/invoice.ts"), "// refunds\n");
  const run = (cmd, input) => execFileSync("node", [ATLAS, cmd], { cwd: dir, input: JSON.stringify({ session_id: sid, cwd: dir, transcript_path: tr, ...input }) }).toString();
  run("pre-compact", { trigger: "auto" });
  const start = run("session-start", { source: "compact" });
  assert.match(start, /Task: the invoice amount is wrong for refunds/);
  assert.match(start, /also handle zero amounts/);
  assert.match(start, /src\/billing\/invoice\.ts/);
  assert.match(start, /Tried and failed.*npx vitest run src\/billing → .*AssertionError/s);
  assert.match(start, /Last test\/check run: FAILED/);
  run("session-end", {});
  const a = openAtlas(dir);
  assert.match(briefing(a, "sendInvoice rounding", { sessionId: "other" }), /Earlier sessions in these files:\n.*the invoice amount is wrong for refunds/);
  assert.match(run("session-start", { source: "startup" }), /Recent sessions:/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("atlas_lib reads the installed version of a dependency", async () => {
  const dir = repo({ ...FILES, "package.json": JSON.stringify({ dependencies: { "pay-sdk": "^2.0.0" } }) });
  const pkg = path.join(dir, "node_modules/pay-sdk");
  fs.mkdirSync(path.join(pkg, "docs"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "pay-sdk", version: "2.3.1" }));
  fs.writeFileSync(path.join(pkg, "index.d.ts"), "/** Creates a refund. In v2 the amount is in cents. */\nexport declare function createRefund(chargeId: string, amountCents: number): Promise<Refund>;\nexport interface Refund { id: string }\n");
  fs.writeFileSync(path.join(pkg, "docs/refunds.md"), "# Refunds\n\nCall `createRefund` with the amount in cents.\n");
  const out = execFileSync("node", [ATLAS, "lib", JSON.stringify({ query: "pay-sdk refund amount" })], { cwd: dir }).toString();
  assert.match(out, /pay-sdk@2\.3\.1 \(installed, node_modules\/pay-sdk\)/);
  assert.match(out, /createRefund\(chargeId: string, amountCents: number\)/);
  assert.match(out, /In v2 the amount is in cents/);
  const a = openAtlas(dir);
  assert.match(briefing(a, "the pay-sdk refund for an invoice uses the wrong amount"), /Installed versions: pay-sdk@2\.3\.1/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("security rules flag risky lines an edit adds, not old ones", () => {
  const dir = repo({ ...FILES, "src/db.ts": "export const q = (db, id) => db.query(`select * from t where id = ${id}`);\n" });
  fs.writeFileSync(path.join(dir, "src/pay.ts"), 'const stripeKey = "sk_live_' + "a".repeat(24) + '";\nexport const cfg = { apiKey: process.env.KEY, password: "hunter2hunter2" };\n');
  fs.appendFileSync(path.join(dir, "src/db.ts"), "export const del = (db, id) => db.query(`delete from t where id = ${id}`);\n");
  fs.writeFileSync(path.join(dir, ".env.local"), "NEXT_PUBLIC_STRIPE_SECRET_KEY=abc\n");
  fs.writeFileSync(path.join(dir, "src/view.tsx"), '"use client";\nexport const V = ({ html }) => <div dangerouslySetInnerHTML={{ __html: html }} />;\n');
  const a = openAtlas(dir);
  const res = analyzeChanges(a, ["src/pay.ts", "src/db.ts", ".env.local", "src/view.tsx"]);
  const all = res.security.join("\n");
  assert.match(all, /src\/pay\.ts:1 \[stripe-live\]/);
  assert.match(all, /src\/pay\.ts:2 \[hardcoded-secret\]/);
  assert.match(all, /src\/db\.ts:2 \[sql-template\]/);
  assert.doesNotMatch(all, /src\/db\.ts:1 /, "pre-existing lines are not re-reported");
  assert.match(all, /\.env\.local:1 \[public-secret-env\]/);
  assert.match(all, /src\/view\.tsx:2 \[xss-html\]/);
  assert.ok(res.must.some((x) => /stripe-live/.test(x)));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("subagents get the briefing; terse mode is opt-in", () => {
  const dir = repo(FILES);
  const run = (cmd, input, env = {}) => execFileSync("node", [ATLAS, cmd], { cwd: dir, env: { ...process.env, ...env }, input: JSON.stringify({ session_id: "sa", cwd: dir, ...input }) }).toString();
  const out = JSON.parse(run("subagent", { tool_name: "Agent", tool_input: { subagent_type: "Explore", description: "x", prompt: "Find how invoices are sent and which function computes the amount." } }));
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined, "never bypasses permissions");
  assert.match(out.hookSpecificOutput.updatedInput.prompt, /^Find how invoices are sent[\s\S]*src\/billing\/invoice\.ts/);
  assert.equal(out.hookSpecificOutput.updatedInput.subagent_type, "Explore");
  assert.equal(run("subagent", { tool_name: "Agent", tool_input: { subagent_type: "web-fetch", prompt: "Read https://example.com about invoices and summarise." } }), "");
  assert.doesNotMatch(run("session-start", { source: "startup" }), /Terse mode/);
  assert.match(run("session-start", { source: "startup" }, { ATLAS_TERSE: "on" }), /Terse mode/);
  fs.rmSync(dir, { recursive: true, force: true });
});
