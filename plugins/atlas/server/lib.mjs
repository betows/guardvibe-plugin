// Atlas lib: answers API questions from the dependency versions actually installed in this project
// (node_modules, Python virtualenvs, the Go module cache), offline. Training data and web docs drift;
// the installed .d.ts / sources / bundled docs don't.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import * as A from "./atlas.mjs";
import { key } from "./brain.mjs";

const MAX_FILES = 4000;
const MAX_SIZE = 400_000;
const termsOf = (s) => A.splitIdent(String(s)).filter((t) => t.length >= 2 && !A.STOP.has(t)).map(key);

/** Declared dependencies with where they are installed. */
export function dependencies(a) {
  const deps = [];
  const root = a.root;
  const pj = A.readJsonc(path.join(root, "package.json"));
  if (pj) {
    for (const name of Object.keys({ ...pj.dependencies, ...pj.devDependencies, ...pj.peerDependencies })) {
      let dir = null;
      for (let d = root; ; d = path.dirname(d)) {
        const c = path.join(d, "node_modules", name);
        if (fs.existsSync(path.join(c, "package.json"))) {
          dir = c;
          break;
        }
        if (path.dirname(d) === d) break;
      }
      if (dir) deps.push({ eco: "npm", name, dir, version: A.readJsonc(path.join(dir, "package.json"))?.version ?? "?" });
    }
  }
  for (const venv of [".venv", "venv", "env"]) {
    const lib = path.join(root, venv, "lib");
    if (!fs.existsSync(lib)) continue;
    for (const py of fs.readdirSync(lib)) {
      const sp = path.join(lib, py, "site-packages");
      if (!fs.existsSync(sp)) continue;
      for (const e of fs.readdirSync(sp)) {
        const m = /^(.+?)-([\w.]+)\.dist-info$/.exec(e);
        if (!m) continue;
        let top = [m[1].toLowerCase().replace(/-/g, "_")];
        try {
          top = fs.readFileSync(path.join(sp, e, "top_level.txt"), "utf8").split("\n").filter(Boolean);
        } catch {}
        for (const t of top) if (fs.existsSync(path.join(sp, t))) deps.push({ eco: "pypi", name: m[1].toLowerCase(), mod: t, dir: path.join(sp, t), version: m[2] });
      }
    }
  }
  if (fs.existsSync(path.join(root, "go.mod"))) {
    let cache = process.env.GOMODCACHE;
    try {
      cache ??= execFileSync("go", ["env", "GOMODCACHE"], { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).toString().trim();
    } catch {}
    const mod = fs.readFileSync(path.join(root, "go.mod"), "utf8");
    for (const m of mod.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./-]+)\s+(v[\w.+-]+)/gm)) {
      const esc = m[1].replace(/[A-Z]/g, (c) => "!" + c.toLowerCase());
      const dir = cache ? path.join(cache, `${esc}@${m[2]}`) : null;
      if (dir && fs.existsSync(dir)) deps.push({ eco: "go", name: m[1], dir, version: m[2] });
    }
  }
  return deps;
}

function walk(dir, eco, out = [], depth = 0) {
  if (out.length >= MAX_FILES || depth > 8) return out;
  let ents = [];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name.startsWith(".") || /^(test|tests|__tests__|testdata|examples?|benchmarks?|__pycache__)$/.test(e.name)) continue;
      // compiled JS is noise when types or docs exist; keep docs and type folders
      walk(p, eco, out, depth + 1);
    } else if (
      (eco === "npm" && (/\.d\.(c|m)?ts$/.test(e.name) || /\.mdx?$/.test(e.name))) ||
      (eco === "pypi" && /\.(py|pyi|md)$/.test(e.name) && !/^test_/.test(e.name)) ||
      (eco === "go" && /\.go$/.test(e.name) && !/_test\.go$/.test(e.name)) ||
      (eco === "go" && /\.md$/.test(e.name))
    ) {
      out.push(p);
      if (out.length >= MAX_FILES) break;
    }
  }
  return out;
}

/** Symbol + doc-section index of one installed package, cached per version. */
export function packageIndex(a, dep) {
  const file = path.join(a.dir, "lib", `${dep.eco}-${dep.name.replace(/[^\w.@-]/g, "_")}@${dep.version}.json.gz`);
  try {
    return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
  } catch {}
  const items = [];
  for (const abs of walk(dep.dir, dep.eco)) {
    let src;
    try {
      if (fs.statSync(abs).size > MAX_SIZE) continue;
      src = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const rel = path.relative(dep.dir, abs).split(path.sep).join("/");
    let parsed;
    try {
      parsed = A.parseFile(rel.replace(/\.d\.(c|m)?ts$/, ".ts").replace(/\.pyi$/, ".py"), src);
    } catch {
      continue;
    }
    for (const s of parsed.syms) {
      const [name, kind, line, end, sig, doc, parentIdx, flags] = s;
      if (flags & 2) continue;
      if (/^_/.test(name) && dep.eco === "pypi") continue;
      items.push([name, kind, rel, line, end, A.cut(sig ?? "", 240), A.cut(doc ?? "", 300), parentIdx >= 0 ? parsed.syms[parentIdx]?.[0] ?? "" : ""]);
    }
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(items)));
  } catch {}
  return items;
}

export function libLookup(a, { query, package: pkg, budget = 3000 }) {
  if (!query) throw new Error("query is required: what you want to know, e.g. 'cookies set options' or 'useRouter push'");
  const deps = dependencies(a);
  if (!deps.length) throw new Error("No installed dependencies found (node_modules, .venv/venv, Go module cache). Install them first.");
  let pick = [];
  if (pkg) {
    pick = deps.filter((d) => d.name === pkg || d.mod === pkg || d.name.endsWith("/" + pkg));
    if (!pick.length) throw new Error(`${pkg} is not installed here. Installed: ${deps.slice(0, 40).map((d) => d.name).join(", ")}`);
  } else {
    // packages named in the query ("next/headers cookies", "drizzle where")
    const q = query.toLowerCase();
    pick = deps.filter((d) => {
      const n = d.name.toLowerCase();
      const short = n.split("/").pop();
      return q.includes(n) || (short.length >= 3 && new RegExp(`\\b${short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(q));
    });
    if (!pick.length) throw new Error(`Name the package (package: "...") — installed: ${deps.slice(0, 40).map((d) => d.name).join(", ")}`);
  }
  pick = pick.sort((x, y) => y.name.length - x.name.length).slice(0, 2);
  const qTerms = [...new Set(termsOf(query.replace(new RegExp(pick.map((d) => d.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi"), " ")))];
  const literal = new Set((query.match(/[A-Za-z_$][\w$]{2,}/g) ?? []).map((w) => w.toLowerCase()));
  const out = [];
  for (const dep of pick) {
    const items = packageIndex(a, dep);
    const df = new Map();
    const prepared = items.map((it) => {
      const f = { name: new Set(termsOf(it[0])), path: new Set(termsOf(it[2].replace(/\.[^.]+$/, ""))), doc: new Set(termsOf(`${it[5]} ${it[6]} ${it[7]}`)) };
      for (const k of new Set([...f.name, ...f.path, ...f.doc])) df.set(k, (df.get(k) ?? 0) + 1);
      return f;
    });
    const N = items.length || 1;
    const idf = (k) => Math.log(1 + N / (1 + (df.get(k) ?? 0)));
    const scored = [];
    items.forEach((it, i) => {
      const f = prepared[i];
      let sc = 0;
      let hit = 0;
      for (const k of qTerms) {
        const v = (f.name.has(k) ? 3 : 0) + (f.path.has(k) ? 1.5 : 0) + (f.doc.has(k) ? 1 : 0);
        if (v) hit++;
        sc += v * idf(k);
      }
      if (literal.has(it[0].toLowerCase())) sc += 15;
      if (!sc) return;
      if (hit > 1) sc *= 1 + 0.5 * (hit - 1);
      if (it[1] === "section") sc *= /docs?\//.test(it[2]) ? 1.2 : 0.8;
      if (dep.eco === "go" && it[1] !== "section" && /^[a-z]/.test(it[0])) sc *= 0.5; // unexported
      if (/\.d\.(c|m)?ts$/.test(it[2]) && /(^|\/)(internal|compiled|vendor)\//.test(it[2])) sc *= 0.4;
      scored.push([sc, it]);
    });
    scored.sort((x, y) => y[0] - x[0]);
    const where = dep.dir.startsWith(a.root + path.sep) ? path.relative(a.root, dep.dir) : dep.dir.replace(os.homedir(), "~");
    out.push(`${dep.name}@${dep.version} (installed, ${where}) — ${scored.length ? `top matches for "${query}"` : "nothing matched; try other words or the exported name"}:`);
    let used = A.tok(out.join("\n"));
    const seen = new Set();
    for (const [, it] of scored.slice(0, 30)) {
      const [name, kind, rel, line, end] = it;
      const id = `${rel}:${line}`;
      if (seen.has(id)) continue;
      seen.add(id);
      let body = "";
      try {
        const src = fs.readFileSync(path.join(dep.dir, rel), "utf8").split("\n");
        const max = kind === "section" ? 45 : 30;
        const from = kind === "section" ? line - 1 : Math.max(0, line - 1 - docLines(src, line - 1));
        body = src.slice(from, Math.min(end, from + max)).join("\n");
        if (end - from > max) body += "\n…";
      } catch {}
      const block = `\n${rel}:${line}  ${kind} ${name}\n\`\`\`${kind === "section" ? "md" : A.LANG_TAG[A.EXT[A.ext(rel)]] ?? ""}\n${body}\n\`\`\``;
      if (used + A.tok(block) > budget) {
        if (seen.size > 2) break;
        continue;
      }
      out.push(block);
      used += A.tok(block);
      if (seen.size >= 6) break;
    }
  }
  return out.join("\n");
}
function docLines(src, i) {
  let n = 0;
  for (let j = i - 1; j >= 0 && n < 25; j--, n++) {
    const t = src[j].trim();
    if (!(t.startsWith("*") || t.startsWith("/**") || t.startsWith("//") || t.startsWith("#") || t.startsWith("@"))) break;
  }
  return n;
}
