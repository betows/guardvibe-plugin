// Atlas memory: keeps the thread across context compaction (a hand-off note written before compaction
// and given back right after) and across sessions (a journal of what each session asked for, changed
// and left failing, recalled when later work touches the same files). Everything stays in .atlas/.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as A from "./atlas.mjs";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const TEST_CMD = /(^|&&|;|\|\|?)\s*(npm (run )?(test|typecheck|type-check|lint|build)|pnpm (run )?(test|typecheck|lint|build)|yarn (test|typecheck|lint|build)|bun (run )?test|npx (vitest|jest|tsc|eslint|playwright)|vitest|jest|tsc|eslint|pytest|python3? -m (pytest|unittest)|go (test|vet|build)|cargo (test|check|build|clippy)|bundle exec (rspec|rake)|rspec|phpunit|mvn (test|verify)|gradle(w)? test|\.\/gradlew test|make (test|check))\b/;
const clean = (s, n) => A.cut(String(s ?? "").replace(/\s+/g, " ").trim(), n);

/** Reads a Claude Code transcript (JSONL): prompts, edited files, commands and how they ended. */
export function parseTranscript(file) {
  const out = { prompts: [], edits: [], commands: [], tests: [] };
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  const pending = new Map();
  for (const line of text.split("\n")) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const c = o.message?.content;
    if (o.type === "user" && !o.isMeta) {
      if (typeof c === "string") {
        if (!c.startsWith("<") && !c.startsWith("[atlas]") && !c.startsWith("This session is being continued") && c.trim()) out.prompts.push(clean(c, 400));
      } else if (Array.isArray(c)) {
        for (const x of c) {
          if (x.type === "text" && x.text && !x.text.startsWith("<") && !x.text.startsWith("[") && !x.text.startsWith("This session is being continued")) out.prompts.push(clean(x.text, 400));
          if (x.type === "tool_result" && pending.has(x.tool_use_id)) {
            const p = pending.get(x.tool_use_id);
            const body = Array.isArray(x.content) ? x.content.map((y) => y.text ?? "").join("\n") : String(x.content ?? "");
            if (/requires approval|was blocked|denied|user doesn't want/i.test(body)) p.blocked = true;
            p.ok = !x.is_error && !/^✗ /.test(body);
            const ls = body.split("\n").filter((l) => l.trim() && !/^Exit code \d+$/.test(l.trim()) && !/^[✗✓] .* (exit|passed)/.test(l));
            p.err = p.ok ? null : clean(ls.find((l) => /error|fail|✗|panic|exception/i.test(l)) ?? ls[0] ?? body, 200);
          }
        }
      }
    }
    if (o.type === "assistant" && Array.isArray(c)) {
      for (const x of c) {
        if (x.type !== "tool_use") continue;
        const name = String(x.name).replace(/^mcp__plugin_atlas_atlas__/, "");
        if (EDIT_TOOLS.has(name) && x.input?.file_path) out.edits.push(x.input.file_path);
        if (name === "Bash" && x.input?.command) {
          const rec = { cmd: clean(x.input.command, 200), ok: null };
          out.commands.push(rec);
          pending.set(x.id, rec);
          if (TEST_CMD.test(x.input.command)) out.tests.push(rec);
        }
        if (name === "atlas_test") {
          const rec = { cmd: `atlas_test ${clean(JSON.stringify(x.input ?? {}), 150)}`, ok: null };
          out.commands.push(rec);
          out.tests.push(rec);
          pending.set(x.id, rec);
        }
      }
    }
  }
  return out;
}

const relTo = (root, f) => {
  const r = path.relative(root, path.resolve(root, f)).split(path.sep).join("/");
  return r.startsWith("..") ? null : r;
};
function journalFile(a) {
  return path.join(a.dir, "journal.json");
}
export function loadJournal(a) {
  try {
    return JSON.parse(fs.readFileSync(journalFile(a), "utf8"));
  } catch {
    return [];
  }
}

/** Records (or updates) this session's journal entry. */
export function recordSession(a, sessionId, t) {
  if (process.env.ATLAS_MEMORY === "off") return null;
  const files = [...new Set(t.edits.map((f) => relTo(a.root, f)).filter(Boolean))].filter((f) => fs.existsSync(path.join(a.root, f)));
  const task = t.prompts.find((p) => p.split(/\s+/).length >= 3) ?? t.prompts[0];
  if (!task && !files.length) return null;
  const lastTest = [...t.tests].reverse().find((x) => x.ok != null && !x.blocked);
  const entry = {
    session: String(sessionId ?? "").slice(0, 40),
    at: new Date().toISOString(),
    task: clean(task, 220),
    last: t.prompts.length > 1 ? clean(t.prompts[t.prompts.length - 1], 160) : undefined,
    files: files.slice(0, 20),
    tests: lastTest ? { cmd: lastTest.cmd, ok: lastTest.ok } : undefined,
  };
  const j = loadJournal(a).filter((e) => e.session !== entry.session);
  j.push(entry);
  try {
    a.ensureDir();
    fs.writeFileSync(journalFile(a), JSON.stringify(j.slice(-200), null, 1));
  } catch {}
  return entry;
}

/** Earlier sessions that touched these files (newest first). */
export function journalFor(a, files, { exclude, limit = 2 } = {}) {
  const set = new Set(files);
  return loadJournal(a)
    .filter((e) => e.session !== exclude && e.files?.some((f) => set.has(f)))
    .reverse()
    .slice(0, limit)
    .map((e) => `  ${e.at.slice(0, 10)}: "${A.cut(e.task, 120)}" — changed ${e.files.slice(0, 4).join(", ")}${e.files.length > 4 ? ` (+${e.files.length - 4})` : ""}${e.tests ? (e.tests.ok ? "; tests passed" : "; tests were failing") : ""}`);
}
export function recentJournal(a, limit = 3) {
  return loadJournal(a)
    .slice(-limit)
    .reverse()
    .map((e) => `- ${e.at.slice(0, 10)}: "${A.cut(e.task, 110)}"${e.files.length ? ` → ${e.files.slice(0, 3).join(", ")}${e.files.length > 3 ? ` (+${e.files.length - 3})` : ""}` : ""}${e.tests && !e.tests.ok ? " (tests were failing)" : ""}`);
}

/** Hand-off note written before compaction: the task, what changed, what failed, what is still open. */
export function handoff(a, t) {
  const out = ["[atlas] Where this session was before the context was compacted (from the transcript):"];
  const task = t.prompts.find((p) => p.split(/\s+/).length >= 3) ?? t.prompts[0];
  if (task) out.push(`Task: ${clean(task, 400)}`);
  const later = t.prompts.slice(t.prompts.indexOf(task) + 1).slice(-3);
  if (later.length) out.push("Then the user said:", ...later.map((p) => `  - ${clean(p, 220)}`));
  let dirty = [];
  try {
    dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: a.root, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .split("\n")
      .map((l) => l.slice(3).trim().replace(/^.* -> /, ""))
      .filter(Boolean);
  } catch {}
  const edited = [...new Set(t.edits.map((f) => relTo(a.root, f)).filter(Boolean))];
  const files = [...new Set([...edited, ...dirty.filter((f) => a.files[f])])].slice(0, 15);
  if (files.length) {
    out.push("Files changed so far:");
    for (const f of files) {
      let stat = "";
      try {
        stat = execFileSync("git", ["diff", "--numstat", "HEAD", "--", f], { cwd: a.root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split(/\s+/).slice(0, 2).join("/");
      } catch {}
      out.push(`  ${f}${stat ? ` (+${stat.replace("/", " −")})` : dirty.includes(f) ? " (new)" : " (no diff vs HEAD now)"}`);
    }
  }
  const failed = t.commands.filter((c) => c.ok === false && !c.blocked).slice(-5);
  if (failed.length) out.push("Tried and failed (don't repeat blindly):", ...failed.map((c) => `  - ${c.cmd} → ${c.err ?? "failed"}`));
  const lastTest = [...t.tests].reverse().find((x) => x.ok != null && !x.blocked);
  if (lastTest) out.push(`Last test/check run: ${lastTest.ok ? "passed" : "FAILED"} — ${lastTest.cmd}`);
  out.push("Continue from here; re-read only the parts of these files you need (atlas_diff shows the changes by function).");
  return out.join("\n");
}
export function handoffFile(a, sessionId) {
  return path.join(a.dir, `handoff-${String(sessionId ?? "x").replace(/[^\w-]/g, "").slice(0, 60)}.md`);
}
