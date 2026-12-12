// Atlas runner: runs the project's own test / typecheck / lint / build command and returns only what
// matters (failures, errors with their location and enclosing function, the summary). The full log is
// kept in .atlas/runs/ so nothing is lost.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as A from "./atlas.mjs";
import { conventions, testCommand } from "./brain.mjs";

const SAFE_FILTER = /^[\w .:/*?|()[\]^$+-]{1,120}$/;
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export function commandFor(a, { what = "test", files = [], filter } = {}) {
  const c = conventions(a);
  const kinds = { test: c.cmds.test, typecheck: c.cmds.typecheck, lint: c.cmds.lint, build: c.cmds.build };
  if (!(what in kinds)) throw new Error(`what must be one of: ${Object.keys(kinds).join(", ")}`);
  const list = (Array.isArray(files) ? files : String(files || "").split(/[\s,]+/)).filter(Boolean);
  for (const f of list) {
    const abs = path.resolve(a.root, f);
    if (abs !== a.root && !abs.startsWith(a.root + path.sep)) throw new Error(`${f} is outside the project`);
    if (!fs.existsSync(abs)) throw new Error(`${f} does not exist`);
    if (!/^[\w@./+-]+$/.test(f)) throw new Error(`Unsupported characters in ${f}`);
  }
  if (filter != null && !SAFE_FILTER.test(String(filter))) throw new Error("filter may only contain letters, digits and simple pattern characters");
  let cmd = what === "test" ? (list.length ? testCommand(a, list) : kinds.test) : kinds[what];
  if (!cmd) throw new Error(`No ${what} command found for this project (looked at package.json scripts, pyproject, go.mod, Cargo.toml, Gemfile). Run it with Bash instead.`);
  if (what === "test" && filter) {
    const q = `'${String(filter).replace(/'/g, "")}'`;
    if (c.runner === "vitest" || c.runner === "jest") cmd += cmd.startsWith("npx") ? ` -t ${q}` : ` -- -t ${q}`;
    else if (c.runner === "pytest") cmd += ` -k ${q}`;
    else if (c.runner === "go") cmd += ` -run ${q}`;
    else if (c.runner === "cargo") cmd += ` ${q}`;
    else if (c.runner === "node") cmd += ` --test-name-pattern=${q}`;
  }
  return cmd;
}

export function runCommand(a, args = {}) {
  const cmd = commandFor(a, args);
  const t0 = Date.now();
  const r = spawnSync(cmd, {
    cwd: a.root,
    shell: true,
    encoding: "utf8",
    maxBuffer: 256 << 20,
    timeout: +(process.env.ATLAS_TEST_TIMEOUT || 600) * 1000,
    env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1", NODE_OPTIONS: process.env.NODE_OPTIONS ?? "" },
  });
  const secs = (Date.now() - t0) / 1000;
  const raw = `${r.stdout ?? ""}${r.stderr ? `\n${r.stderr}` : ""}`.replace(ANSI, "").replace(/\r(?!\n)/g, "\n");
  const code = r.error?.code === "ETIMEDOUT" ? "timeout" : (r.status ?? (r.signal ? `signal ${r.signal}` : 1));
  // keep the full log
  const dir = path.join(a.dir, "runs");
  let logRel = null;
  try {
    a.ensureDir();
    fs.mkdirSync(dir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${args.what ?? "test"}.log`;
    fs.writeFileSync(path.join(dir, name), `$ ${cmd}\n${raw}`);
    logRel = path.relative(a.root, path.join(dir, name));
    const old = fs.readdirSync(dir).filter((f) => f.endsWith(".log")).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 10))) fs.rmSync(path.join(dir, f), { force: true });
  } catch {}
  const res = { cmd, code, secs, raw, logRel, ...condense(a, raw, code === 0) };
  if (code !== 0) res.unrelated = unrelatedFailures(a, raw);
  return res;
}

const FAIL_START = [
  /^--- FAIL/, /^FAIL\b/, /^\s*FAIL\s/, /^panic:/, /^\s*[×✗✕]\s/, /^\s*●\s/, /^_{3,} .+ _{3,}$/, /^={3,} (FAILURES|ERRORS) =+/, /^E\s{2,}/,
  /^\s*(Error|TypeError|ReferenceError|SyntaxError|AssertionError|AssertError|ValueError|KeyError|AttributeError|ImportError|ModuleNotFoundError)\b/,
  /\berror( TS\d+)?:/i, /^\s*\d+:\d+\s+error\s/, /^thread '.*' panicked/, /^error(\[E\d+\])?:/, /^Traceback/, /^\s*✘/, /FAILED\b/, /^not ok \d+/,
  /^\s*Expected|^\s*Received|^\s*expected|^\s*actual/, /Error: /,
];
const NOISE = [/^\s*$/, /^ok\s+\S+\s+[\d.]+s/, /^=== (RUN|PAUSE|CONT)/, /^--- PASS/, /^PASS\b/, /^\s*[✓✔√]\s/, /^\s*\.+\s*$/, /^\s*at .*node_modules/, /^\s*at (node:|internal\/)/, /^\s*\d+ passing/, /^ok \d+ /, /^# Subtest/];
const SUMMARY = /\b(\d+ (passed|failed|failing|errors?|skipped|tests?|suites?)|Tests?:|Test Files|Suites?:|Ran \d+ tests?|short test summary|FAIL\s*$|^FAIL\t|^ok\s|Found \d+ errors?|problems? \(|test result:|# (pass|fail|tests))/i;

/** file:line in this repo → name the enclosing function. */
function annotate(a, l) {
  const m = /([\w@./\\-]+\.[a-zA-Z]{1,5})[:(](\d+)/.exec(l);
  if (!m || !a.graph) return l;
  const rel = a.files[m[1]] ? m[1] : Object.keys(a.files).find((f) => f.endsWith("/" + m[1]));
  const s = rel ? a.graph.enclosing(rel, +m[2]) : null;
  return s && !l.includes(s.name) ? `${l}   ← ${s.qname}` : l;
}
/** Keeps failures (with a few lines of context), errors and the summary; drops passing noise. */
export function condense(a, raw, passed) {
  const lines = raw.split(a.root + path.sep).join("").split("\n");
  const total = lines.length;
  if (total <= 30) return { text: lines.map((l) => annotate(a, l)).join("\n").trim(), shown: total, total };
  const keep = new Set();
  // the tail almost always carries the summary
  for (let i = Math.max(0, total - 12); i < total; i++) {
    const l = lines[i];
    if (NOISE.some((r) => r.test(l))) continue;
    if (i >= total - 3 || SUMMARY.test(l) || FAIL_START.some((r) => r.test(l))) keep.add(i);
  }
  if (!passed) {
    let blocks = 0;
    for (let i = 0; i < total && blocks < 25; i++) {
      if (!FAIL_START.some((r) => r.test(lines[i]))) continue;
      blocks++;
      for (let j = i; j < Math.min(total, i + 9); j++) {
        if (j > i && NOISE.some((r) => r.test(lines[j])) && !/^\s*$/.test(lines[j])) continue;
        keep.add(j);
      }
    }
  }
  for (let i = 0; i < total; i++) if (SUMMARY.test(lines[i]) && !NOISE.some((r) => r.test(lines[i]))) keep.add(i);
  // the failing line itself (pytest ">") and frames inside this repo (not ../site-packages, not node_modules)
  if (!passed)
    for (let i = 0; i < total; i++) {
      const l = lines[i];
      if (/^>\s/.test(l)) keep.add(i);
      const m = /^\s*(?:at .*\()?([\w@][\w@./-]*\.[a-zA-Z]{1,5}):(\d+)/.exec(l);
      if (m && !m[1].includes("node_modules") && a.files[m[1]]) keep.add(i);
    }
  const idx = [...keep].sort((x, y) => x - y);
  const out = [];
  const seen = new Map();
  let prev = -2;
  for (const i of idx) {
    let l = lines[i];
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    if (n > 2 && l.trim()) continue; // repeated identical lines
    if (i !== prev + 1 && out.length) out.push("  ⋮");
    l = annotate(a, l);
    out.push(l.length > 400 ? l.slice(0, 400) + "…" : l);
    prev = i;
    if (out.length >= 160) {
      out.push("  ⋮ (more in the full log)");
      break;
    }
  }
  return { text: out.join("\n").trim(), shown: out.length, total };
}

export function formatRun(res) {
  const ok = res.code === 0;
  const head = `${ok ? "✓" : "✗"} ${res.cmd} — ${ok ? "passed" : `exit ${res.code}`} in ${res.secs.toFixed(1)}s`;
  const size = res.total > res.shown ? ` (${A.fmtN(res.total)} lines of output, showing ${res.shown})` : "";
  const log = res.logRel ? `\nFull log: ${res.logRel}${res.total > res.shown ? " — Read it with offset/limit or Grep it if you need more" : ""}` : "";
  const unrel = res.unrelated?.length ? `\nNot connected to your uncommitted changes (the tests and what they call are untouched) — probably failing before: ${res.unrelated.join(", ")}` : "";
  return `${head}${size}\n${res.text}${unrel}${log}`;
}

/** Failing tests whose own file and everything they call (two hops) is untouched by the uncommitted changes: likely failing before. */
export function unrelatedFailures(a, raw) {
  let changed;
  try {
    changed = new Set(
      spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: a.root, encoding: "utf8" })
        .stdout.split("\n")
        .map((l) => l.slice(3).trim().replace(/^.* -> /, ""))
        .filter(Boolean),
    );
  } catch {
    return [];
  }
  if (!changed.size) return [];
  const names = new Set();
  for (const m of raw.matchAll(/^--- FAIL: (\w+)|^FAILED [^:\s]+::(?:\w+::)?(\w+)|^\s*(?:×|✕|FAIL)\s+\S+\s+>\s+(.+?)\s*$/gm)) names.add(m[1] ?? m[2] ?? m[3]);
  const g = a.graph;
  const out = [];
  for (const n of names) {
    const defs = (g.byName.get(n) ?? []).filter((s) => A.isTest(s.file));
    if (defs.length !== 1) continue;
    const t = defs[0];
    if (changed.has(t.file)) continue;
    const seen = new Set([t.id]);
    let frontier = [t.id];
    let touches = false;
    for (let hop = 0; hop < 3 && !touches; hop++) {
      const next = [];
      for (const id of frontier)
        for (const c of g.callees.get(id) ?? []) {
          if (seen.has(c)) continue;
          seen.add(c);
          if (changed.has(g.syms[c].file)) touches = true;
          next.push(c);
        }
      frontier = next;
    }
    if (!touches) out.push(n);
  }
  return out;
}
