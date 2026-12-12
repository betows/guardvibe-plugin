#!/usr/bin/env node
// Atlas: a code graph that lets Claude understand a large codebase without re-reading it.
// Zero dependencies. Runs as an MCP server (stdio), as Claude Code hooks, or as a CLI.
//   node atlas.mjs                 MCP server
//   node atlas.mjs map|find|outline|symbol|refs|impact|context|diff|note '<json args>'
//   node atlas.mjs session-start   SessionStart hook   (reads hook JSON on stdin)
//   node atlas.mjs read-guard      PreToolUse hook for Read
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import * as brain from "./brain.mjs";
import * as runner from "./runner.mjs";
import * as memory from "./memory.mjs";
import * as lib from "./lib.mjs";
export { rankForPrompt, openAtlas, briefing } from "./brain.mjs";

export const VERSION = "1.2.0";
const MAX_BYTES = 800_000;
const MAX_FILES = 40_000;
export const IGNORE_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", ".next", ".nuxt", ".svelte-kit", ".turbo", ".cache", ".parcel-cache",
  "dist", "build", "out", "target", "vendor", "coverage", ".venv", "venv", "env", "__pycache__", ".mypy_cache",
  ".pytest_cache", ".atlas", ".vercel", ".output", "bower_components", "Pods", ".gradle", ".idea", "obj",
  ".terraform", "storybook-static", ".expo", "DerivedData",
]);
export const EXT = {
  ts: "ts", tsx: "ts", mts: "ts", cts: "ts", js: "js", jsx: "js", mjs: "js", cjs: "js", vue: "js", svelte: "js",
  astro: "js", py: "py", pyi: "py", go: "go", rs: "rs", java: "java", kt: "kt", kts: "kt", scala: "scala",
  cs: "cs", swift: "swift", dart: "dart", php: "php", rb: "rb", c: "c", h: "c", cc: "c", cpp: "c", cxx: "c",
  hpp: "c", hh: "c", m: "c", mm: "c", md: "md", mdx: "md",
};
const FAMILY = { ts: "js", js: "js" };
const fam = (l) => FAMILY[l] ?? l;
const PKG_LANGS = new Set(["go", "java", "kt", "scala", "cs", "swift", "dart", "c", "rb", "php"]);
export const CLASSY = new Set(["class", "interface", "struct", "trait", "impl", "object", "enum", "module", "namespace", "protocol", "extension", "record"]);
export const KEYWORDS = new Set(
  ("if else for while do switch case break continue return function class const let var new delete typeof instanceof void " +
    "this super import export from default try catch finally throw async await yield static public private protected " +
    "readonly abstract interface type enum extends implements in of as is null undefined true false def self None True False " +
    "pass lambda elif with not and or global nonlocal raise except func go chan map struct package defer range select fallthrough " +
    "fn impl mut pub use mod crate trait where match loop move ref dyn unsafe extern Self let val fun when object override " +
    "open data sealed inner internal companion init get set namespace using virtual sealed partial out params base event " +
    "foreach lock fixed sizeof stackalloc goto int long short byte char float double bool boolean string void unsigned signed " +
    "auto register volatile typedef include define ifdef ifndef endif elseif endwhile echo require require_once include_once " +
    "end begin rescue ensure unless until then module yield nil elsif alias undef final native synchronized throws transient " +
    "constructor declare keyof infer never unknown any number symbol bigint satisfies Promise Array Object String Number Boolean " +
    "console window document process require module exports props state children key ref className style value name id data " +
    "error err res req ctx e i j k x y n v t s ok args kwargs cls len str dict list tuple print append string fmt log")
    .split(/\s+/),
);

// ---------------------------------------------------------------------------- utils
export const sha = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 16);
export const tok = (s) => Math.ceil(s.length / 3.6);
export const fmtN = (n) => n.toLocaleString("en-US");
export const lineOf = (s) => s.replace(/\s+/g, " ").trim();
export const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
export const ext = (f) => f.slice(f.lastIndexOf(".") + 1).toLowerCase();
export const dirOf = (f) => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
export const indentOf = (s) => s.match(/^\s*/)[0].replace(/\t/g, "    ").length;
export const isTest = (f) => /(^|\/)(__tests__|tests?|spec|e2e)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|(^|\/)test_[^/]*\.py$/i.test(f);

export function splitIdent(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
export function stem(w) {
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 5 && w.endsWith("ing")) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith("ed")) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}
export const STOP = new Set(
  "the and for with that this from into when then what where which how why does should would could will can make add use using fix bug code file files function functions change update new get set all any are was were has have not but our your their its also just like want need some only more most very app".split(
    " ",
  ),
);
const terms = (s) => [...new Set(splitIdent(s).map(stem).filter((t) => t.length >= 3 && !STOP.has(t)))];

// ---------------------------------------------------------------------------- strip comments & strings
/** Blanks comments and string contents (keeping newlines and quotes) so braces and identifiers can be read safely. */
export function strip(src, lang) {
  const hash = lang === "py" || lang === "rb" || lang === "php";
  const slash = lang !== "py" && lang !== "rb" && lang !== "md";
  const tick = lang === "ts" || lang === "js" || lang === "go" || lang === "kt";
  const triple = lang === "py" || lang === "kt" || lang === "swift" || lang === "scala" || lang === "dart";
  const out = [];
  const blank = (s) => s.replace(/[^\n]/g, " ");
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (tick && lang !== "go" && lang !== "kt" && c === "/" && d !== "/" && d !== "*" && regexCanStart(out)) {
      // JS regex literal: skip to the closing unescaped "/" outside a character class
      let j = i + 1;
      let cls = false;
      while (j < n && src[j] !== "\n") {
        const ch = src[j];
        if (ch === "\\") j++;
        else if (ch === "[") cls = true;
        else if (ch === "]") cls = false;
        else if (ch === "/" && !cls) break;
        j++;
      }
      if (src[j] === "/") {
        out.push("/" + " ".repeat(j - i - 1) + "/");
        i = j + 1;
        continue;
      }
    }
    if (slash && c === "/" && d === "/") {
      let j = src.indexOf("\n", i);
      if (j < 0) j = n;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }
    if (slash && c === "/" && d === "*") {
      let j = src.indexOf("*/", i + 2);
      j = j < 0 ? n : j + 2;
      out.push(blank(src.slice(i, j)));
      i = j;
      continue;
    }
    if (hash && c === "#" && !(lang === "php" && d === "[")) {
      let j = src.indexOf("\n", i);
      if (j < 0) j = n;
      out.push(" ".repeat(j - i));
      i = j;
      continue;
    }
    if (triple && (c === '"' || c === "'") && d === c && src[i + 2] === c) {
      const q = c + c + c;
      let j = src.indexOf(q, i + 3);
      j = j < 0 ? n : j + 3;
      out.push(q + blank(src.slice(i + 3, j - 3)) + q);
      i = j;
      continue;
    }
    const isChar = c === "'" && (lang !== "rs" || /^'(?:\\.[^']{0,8}|[^\\'\n])'/.test(src.slice(i, i + 12)));
    if (c === '"' || isChar || (tick && c === "`")) {
      let j = i + 1;
      const raw = c === "`" && lang === "go";
      while (j < n && src[j] !== c) {
        if (src[j] === "\\" && !raw) j++;
        else if (src[j] === "\n" && c !== "`") break;
        j++;
      }
      const end = Math.min(j + 1, n);
      out.push(c + blank(src.slice(i + 1, end - 1)) + (src[end - 1] === c && end - 1 > i ? c : " "));
      i = end;
      continue;
    }
    out.push(c);
    i++;
  }
  return out.join("");
}

function regexCanStart(out) {
  let tail = "";
  for (let k = out.length - 1; k >= 0 && tail.length < 40; k--) tail = out[k] + tail;
  tail = tail.trimEnd();
  if (!tail) return true;
  const ch = tail[tail.length - 1];
  if ("(,=:[!&|?{};+-*%<>~^".includes(ch)) return true;
  const w = /[\w$]+$/.exec(tail)?.[0];
  return !!w && /^(return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(w);
}

// ---------------------------------------------------------------------------- symbol extraction
const RE = {
  js: [
    [/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, "class", "any"],
    [/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, "function", "nonclass"],
    [/^\s*(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, "interface", "top"],
    [/^\s*(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<.*>)?\s*=/, "type", "top"],
    [/^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, "enum", "top"],
    [
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function\b|(?:<[^>]*>\s*)?\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|\([^)]*$|(?:React\.)?(?:memo|forwardRef|observer|styled[.(]|cache\()|create\w*\()/,
      "function",
      "top",
    ],
    [/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, "const", "top"],
    [/^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, "const", "top"],
    [
      /^\s*(?:(?:public|private|protected|static|readonly|override|declare)\s+)*(#?[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>/,
      "method",
      "class",
    ],
    [/^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|declare|get|set)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*(?:<[^()]*>)?\s*\(/, "method", "class"],
  ],
  py: [
    [/^\s*class\s+([A-Za-z_]\w*)/, "class", "any"],
    [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, "function", "nonfunc"],
    [/^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/, "const", "top"],
  ],
  go: [
    [/^func\s+\(\s*\w*\s*\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)/, "method", "top"],
    [/^func\s+([A-Za-z_]\w*)/, "function", "top"],
    [/^type\s+([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*(struct|interface)?/, "type", "top"],
    [/^(?:var|const)\s+([A-Za-z_]\w*)/, "const", "top"],
  ],
  rs: [
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl(?:\s*<[^{]*?>)?\s+(?:[\w:<>, &']+?\s+for\s+)?&?([A-Za-z_][\w:]*)/, "impl", "any"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|trait|union|type)\s+([A-Za-z_]\w*)/, "$1", "any"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/, "module", "any"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:default\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([A-Za-z_]\w*)/, "function", "nonfunc"],
    [/^\s*macro_rules!\s*([A-Za-z_]\w*)/, "macro", "any"],
    [/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Z_][A-Z0-9_]*)\s*:/, "const", "top"],
  ],
  rb: [
    [/^\s*(class|module)\s+([A-Z][\w:]*)/, "$1", "any"],
    [/^\s*def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/, "function", "nonfunc"],
  ],
  md: [[/^(#{1,3})\s+(.+?)\s*#*\s*$/, "section", "any"]],
};
const C_TYPE =
  /^\s*(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial|open|data|inner|annotation|value|export|readonly|unsafe|fileprivate|enum|case|indirect|typedef|template\s*<[^>]*>)\s+)*(class|interface|enum|record|struct|object|protocol|trait|extension|namespace|union|mixin)\s+([A-Za-z_][\w]*)/;
const C_FUNKW =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|internal|static|final|abstract|override|open|suspend|inline|operator|infix|tailrec|external|mutating|class|async|private\(set\)|fileprivate|required|convenience|lazy)\s+)*(?:fun|func|def|function)\s+(?:<[^>]*>\s*)?(?:[\w.]+\.)?`?([A-Za-z_][\w]*)/;
const C_TYPED = /^\s*((?:[\w:<>[\],.?*&~]+\s+)+)[*&]*([A-Za-z_~][\w]*)\s*\(/;
const CTRL = new Set("if else for while do switch case catch return function typeof await yield delete throw try finally with elif except match loop super this".split(" "));
const C_STMT = new Set("return if else for while switch case new throw await yield delete sizeof typeof using lock catch do goto echo print elif when try".split(" "));

function bracesAt(code) {
  const depth = new Int32Array(code.length + 1);
  let d = 0;
  for (let l = 0; l < code.length; l++) {
    depth[l] = d;
    for (const ch of code[l]) {
      if (ch === "{") d++;
      else if (ch === "}") d = Math.max(0, d - 1);
    }
  }
  depth[code.length] = d;
  return depth;
}

function braceEnd(code, start) {
  let depth = 0;
  let opened = false;
  const base = indentOf(code[start]);
  const max = Math.min(code.length, start + 6000);
  for (let l = start; l < max; l++) {
    const s = code[l];
    for (let k = 0; k < s.length; k++) {
      const ch = s[k];
      if (ch === "{" || ch === "(" || ch === "[") {
        if (ch === "{" && depth === 0) opened = true;
        depth++;
      } else if (ch === "}" || ch === ")" || ch === "]") {
        depth--;
        if (depth === 0 && opened && ch === "}") return l;
        if (depth < 0) return Math.max(start, l - 1);
      } else if (ch === ";" && depth === 0) return l;
    }
    if (depth === 0 && !opened && !/[=,+\-*/&|?:.(\[{<>]\s*$/.test(s) && s.trim()) {
      let m = l + 1;
      while (m < code.length && !code[m].trim()) m++;
      if (m >= code.length) return l;
      const nx = code[m];
      if (indentOf(nx) <= base && !/^\s*[.?:)\]}+\-*/&|=,>]/.test(nx)) return l;
    }
  }
  return Math.min(code.length - 1, max - 1);
}
function indentEnd(code, start) {
  // find end of the (possibly multi-line) header first
  let l = start;
  let depth = 0;
  for (; l < code.length; l++) {
    for (const ch of code[l]) {
      if ("([{".includes(ch)) depth++;
      else if (")]}".includes(ch)) depth--;
    }
    if (depth <= 0 && /:\s*$/.test(code[l])) break;
    if (l - start > 30) {
      l = start;
      break;
    }
  }
  const ind = indentOf(code[start]);
  let last = Math.min(l, code.length - 1);
  for (let m = l + 1; m < code.length; m++) {
    const s = code[m];
    if (!s.trim()) continue;
    if (indentOf(s) <= ind) break;
    last = m;
  }
  return last;
}
function rubyEnd(code, start) {
  const ind = indentOf(code[start]);
  for (let m = start + 1; m < code.length; m++) {
    const s = code[m];
    if (!s.trim()) continue;
    if (indentOf(s) === ind && /^\s*end\b/.test(s)) return m;
    if (indentOf(s) < ind) return m - 1;
  }
  return code.length - 1;
}

function docAbove(src, line) {
  const out = [];
  for (let l = line - 1; l >= 0 && out.length < 12; l--) {
    const s = src[l].trim();
    if (/^(\/\/\/?|\*|\/\*\*?|#(?!\[|include|define|!)|--)/.test(s) && !/^#\s*(region|endregion)/.test(s)) out.unshift(s);
    else if (/^@\w+/.test(s) || /^#\[/.test(s)) continue;
    else break;
  }
  return out;
}
function docText(lines) {
  return lineOf(
    lines
      .map((s) => s.replace(/^(\/\*\*?|\*\/|\*|\/\/\/?|#|--)\s?/, "").replace(/\*\/$/, ""))
      .filter((s) => s && !/^@(param|returns?|throws|type|example)/.test(s.trim()))
      .join(" "),
  );
}

/** Parses one file into symbols, import specifiers and identifier uses. */
export function parseFile(rel, src) {
  const lang = EXT[ext(rel)];
  const lines = src.split(/\r?\n/);
  const code = lang === "md" ? lines : strip(src, lang).split(/\r?\n/);
  const syms = []; // [name, kind, line, end, sig, doc, parent, flags]
  const stack = [];
  const depth = lang === "md" || lang === "py" || lang === "rb" ? null : bracesAt(code);
  const f = fam(lang);
  const rules = RE[f] ?? null;
  for (let l = 0; l < code.length; l++) {
    const s = code[l];
    if (!s.trim()) continue;
    while (stack.length && syms[stack[stack.length - 1]][3] <= l) stack.pop(); // [3] is the 1-based end line
    const top = stack.length ? syms[stack[stack.length - 1]] : null;
    const topKind = top ? top[1] : null;
    const inClass = top && CLASSY.has(topKind);
    const inFunc = top && (topKind === "function" || topKind === "method");
    let hit = null;
    if (rules) {
      for (const [re, kind, where] of rules) {
        const m = re.exec(s);
        if (!m) continue;
        if (where === "top" && top && !(f === "md")) {
          if (!(topKind === "module" || topKind === "namespace")) continue;
        }
        if (where === "class" && !inClass) continue;
        if (where === "nonclass" && inClass) continue;
        if (where === "nonfunc" && inFunc) continue;
        if (where === "class" && depth && depth[l] !== (top ? depthOfBody(top) : 0)) continue;
        let name = m[1];
        let k = kind;
        if (kind === "$1") {
          k = m[1];
          name = m[2];
        }
        if (f === "md") {
          k = "section";
          name = m[2];
        }
        if (f === "go" && kind === "method") {
          hit = { name: m[2], kind: "method", parentName: m[1] };
          break;
        }
        if (f === "go" && kind === "type" && m[2]) k = m[2] === "struct" ? "struct" : "interface";
        if (kind === "function" && inClass) k = "method";
        if ((k === "method" || k === "function") && CTRL.has(name)) continue;
        if (k === "impl") name = name.split("::").pop();
        hit = { name, kind: k };
        break;
      }
    } else {
      // C-like languages: java, kt, scala, cs, swift, dart, php, c
      let m = C_TYPE.exec(s);
      if (m && !/^\s*(?:return|new)\b/.test(s)) hit = { name: m[2], kind: m[1] === "union" ? "struct" : m[1] };
      if (!hit && (m = C_FUNKW.exec(s)) && !inFunc) hit = { name: m[1], kind: inClass ? "method" : "function" };
      if (!hit && !inFunc && lang !== "kt" && lang !== "swift" && lang !== "scala" && lang !== "php" && (m = C_TYPED.exec(s))) {
        const first = m[1].trim().split(/\s+/)[0];
        const name = m[2];
        const tail = s.slice(m.index + m[0].length);
        const nextLine = (code[l + 1] ?? "").trim();
        const endsDecl = /;\s*$/.test(s) && !/\{/.test(s);
        const looksDef = /\{\s*$|\)\s*(const\s*)?(noexcept\s*)?(override\s*)?(\{|=>|:|throws\b|$)/.test(tail) || nextLine.startsWith("{");
        if (!C_STMT.has(first) && !C_STMT.has(name) && !KEYWORDS.has(name) && !endsDecl && looksDef && !/=/.test(m[1]))
          hit = { name, kind: inClass ? "method" : "function" };
      }
      if (!hit && lang === "c" && (m = /^\s*#\s*define\s+([A-Za-z_]\w*)/.exec(lines[l]))) hit = { name: m[1], kind: "const", single: true };
    }
    if (!hit) continue;
    let end;
    if (hit.single) end = l;
    else if (f === "md") {
      const level = lines[l].match(/^#+/)[0].length;
      end = lines.length - 1;
      for (let m = l + 1; m < lines.length; m++) {
        const h = lines[m].match(/^(#{1,3})\s/);
        if (h && h[1].length <= level) {
          end = m - 1;
          break;
        }
      }
    } else if (lang === "py") end = hit.kind === "const" ? l : indentEnd(code, l);
    else if (lang === "rb") end = rubyEnd(code, l);
    else end = braceEnd(code, l);
    const sigLines = [];
    for (let k = l; k <= Math.min(end, l + 4); k++) {
      sigLines.push(lines[k]);
      if (/[{:]\s*$|=>\s*\{?\s*$|\)\s*$/.test(code[k]) && k > l) break;
      if (k === l && /[{;:]\s*$|=>/.test(code[k])) break;
    }
    let sig = f === "md" ? lines[l].trim() : lineOf(sigLines.join(" ")).replace(/\s*\{\s*$/, "");
    sig = cut(sig, 180);
    let doc = docText(docAbove(lines, l));
    if (!doc && lang === "py") {
      const d = (lines[Math.min(end, l + 1)] ?? "").trim();
      if (/^[rbuf]?("""|''')/.test(d)) doc = lineOf(d.replace(/^[rbuf]?("""|''')/, "").replace(/("""|''')$/, ""));
    }
    let flags = 0;
    const raw = lines[l];
    if (/\bexport\b|\bpub\b|\bpublic\b/.test(raw) || (lang === "go" && /^[A-Z]/.test(hit.name)) || (lang === "py" && !hit.name.startsWith("_")) || !stack.length)
      flags |= 1;
    if (hit.kind === "impl" || hit.kind === "namespace") flags |= 2;
    let parent = stack.length ? stack[stack.length - 1] : -1;
    if (hit.parentName) {
      parent = -1;
      flags |= 4;
    }
    const entry = [hit.name, hit.kind, l + 1, end + 1, sig, cut(doc, 140), parent, flags];
    if (hit.parentName) entry.push(hit.parentName);
    syms.push(entry);
    if (end > l && hit.kind !== "const" && hit.kind !== "type") stack.push(syms.length - 1);
  }

  function depthOfBody(sym) {
    return depth ? depth[sym[2] - 1] + 1 : 0;
  }

  // imports
  const imps = [];
  if (lang !== "md") {
    for (let l = 0; l < lines.length; l++) {
      const raw = lines[l];
      const c = code[l];
      if (!c.trim()) continue;
      let m;
      if (f === "js") {
        if (/\b(import|export|require)\b/.test(c) || /^\s*\}\s*from\b/.test(c)) {
          const re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"\n]+)['"]/g;
          while ((m = re.exec(raw))) imps.push(m[1]);
        }
      } else if (lang === "py") {
        if ((m = /^\s*from\s+([.\w]+)\s+import\s+(.+)/.exec(c))) {
          const names = m[2].replace(/[()]/g, "").split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter((s) => /^\w+$/.test(s));
          imps.push(m[1]);
          for (const n of names) imps.push(m[1] + (m[1].endsWith(".") ? "" : ".") + n);
        } else if ((m = /^\s*import\s+([\w., ]+)/.exec(c))) for (const p of m[1].split(",")) imps.push(p.trim().split(/\s+as\s+/)[0]);
      } else if (lang === "go") {
        if (/^\s*import\s*\(/.test(c)) {
          for (let k = l + 1; k < lines.length && !/^\s*\)/.test(code[k]); k++) {
            const mm = /"([^"]+)"/.exec(lines[k]);
            if (mm) imps.push(mm[1]);
          }
        } else if ((m = /^\s*import\s+(?:\w+\s+)?"([^"]+)"/.exec(raw))) imps.push(m[1]);
      } else if (lang === "rs") {
        if ((m = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([\w:]+)/.exec(c))) imps.push(m[1]);
        else if ((m = /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;/.exec(c))) imps.push("mod:" + m[1]);
      } else if (lang === "java" || lang === "kt" || lang === "scala" || lang === "dart" || lang === "swift") {
        if ((m = /^\s*import\s+(?:static\s+)?([\w.]+)/.exec(c))) imps.push(m[1]);
        else if (lang === "dart" && (m = /^\s*import\s+['"]([^'"]+)['"]/.exec(raw))) imps.push(m[1]);
      } else if (lang === "cs") {
        if ((m = /^\s*using\s+(?:static\s+)?([\w.]+)\s*;/.exec(c))) imps.push(m[1]);
      } else if (lang === "php") {
        if ((m = /^\s*use\s+([\w\\]+)/.exec(c))) imps.push(m[1].replace(/\\/g, "/"));
        else if ((m = /\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]([^'"]+)['"]/.exec(raw))) imps.push("./" + m[1].replace(/^\//, ""));
      } else if (lang === "rb") {
        if ((m = /^\s*require_relative\s+['"]([^'"]+)['"]/.exec(raw))) imps.push("./" + m[1]);
        else if ((m = /^\s*require\s+['"]([^'"]+)['"]/.exec(raw))) imps.push(m[1]);
      } else if (lang === "c") {
        if ((m = /^\s*#\s*include\s+"([^"]+)"/.exec(raw))) imps.push("./" + m[1]);
      }
    }
  }

  // identifier uses
  const ids = Object.create(null);
  if (lang !== "md") {
    const re = /[A-Za-z_$][\w$]*/g;
    for (let l = 0; l < code.length; l++) {
      const s = code[l];
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(s))) {
        let w = m[0];
        if (w.length < 2 || KEYWORDS.has(w)) continue;
        const prev = s[m.index - 1];
        if (prev === "." || (prev === ">" && s[m.index - 2] === "-") || (prev === ":" && s[m.index - 2] === ":" && f !== "rs")) w = "." + w;
        const arr = (ids[w] ??= []);
        if (arr.length < 40 && arr[arr.length - 1] !== l + 1) arr.push(l + 1);
      }
    }
  }
  return { lang, lines: lines.length, bytes: src.length, syms, imps, ids };
}

// ---------------------------------------------------------------------------- files & cache
export function findRoot(start) {
  let d = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const p = path.dirname(d);
    if (p === d) return path.resolve(start);
    d = p;
  }
}
function walk(root) {
  const out = [];
  const go = (dir, rel) => {
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (out.length > MAX_FILES) return;
      if (e.isDirectory()) {
        if (!IGNORE_DIRS.has(e.name) && !e.name.startsWith(".")) go(path.join(dir, e.name), rel + e.name + "/");
      } else if (e.isFile()) out.push(rel + e.name);
    }
  };
  go(root, "");
  return out;
}
export function listFiles(root) {
  let files;
  try {
    const out = execFileSync("git", ["ls-files", "-z", "-co", "--exclude-standard"], {
      cwd: root,
      maxBuffer: 512 << 20,
      stdio: ["ignore", "pipe", "ignore"],
    });
    files = out.toString("utf8").split("\0").filter(Boolean);
  } catch {
    files = walk(root);
  }
  listFiles.pkgJsons = files.filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes("node_modules/")).slice(0, 500);
  return files
    .filter((f) => EXT[ext(f)] && !f.split("/").some((seg) => IGNORE_DIRS.has(seg)) && !/\.min\.[a-z]+$|\.bundle\.js$|(^|\/)CHANGELOG\.md$/i.test(f))
    .slice(0, MAX_FILES);
}

export class Atlas {
  constructor(root) {
    this.root = root;
    this.dir = path.join(root, ".atlas");
    this.files = {};
    this.graph = null;
    this.checkedAt = 0;
    this.notes = [];
    this.stats = { calls: 0, returned: 0, baseline: 0 };
    this.load();
  }
  load() {
    try {
      const j = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(this.dir, "index.json.gz"))).toString("utf8"));
      if (j.v === VERSION) this.files = j.files;
    } catch {}
    try {
      this.notes = JSON.parse(fs.readFileSync(path.join(this.dir, "notes.json"), "utf8"));
    } catch {}
    try {
      this.stats = { ...this.stats, ...JSON.parse(fs.readFileSync(path.join(this.dir, "stats.json"), "utf8")) };
    } catch {}
  }
  ensureDir() {
    if (!fs.existsSync(this.dir)) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, ".gitignore"), "# Atlas code graph cache. Remove notes.json from this list to share notes with your team.\n*\n");
    }
  }
  save() {
    try {
      this.ensureDir();
      const tmp = path.join(this.dir, `index.${process.pid}.tmp`);
      fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify({ v: VERSION, files: this.files }), { level: 4 }));
      fs.renameSync(tmp, path.join(this.dir, "index.json.gz"));
    } catch {}
  }
  saveNotes() {
    this.ensureDir();
    fs.writeFileSync(path.join(this.dir, "notes.json"), JSON.stringify(this.notes, null, 1));
  }
  saveStats() {
    try {
      this.ensureDir();
      fs.writeFileSync(path.join(this.dir, "stats.json"), JSON.stringify(this.stats));
    } catch {}
  }
  /** Re-parses only files whose size/mtime (then content hash) changed. */
  refresh(force = false, budgetMs = Infinity) {
    if (!force && this.graph && Date.now() - this.checkedAt < 1500) return;
    const t0 = Date.now();
    const list = listFiles(this.root);
    const seen = new Set();
    let changed = 0;
    let partial = false;
    for (const rel of list) {
      let st;
      try {
        st = fs.statSync(path.join(this.root, rel));
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > MAX_BYTES) continue;
      seen.add(rel);
      const prev = this.files[rel];
      if (prev && prev.m === st.mtimeMs && prev.s === st.size) continue;
      if (Date.now() - t0 > budgetMs) {
        partial = true;
        if (!prev) seen.delete(rel);
        continue;
      }
      let src;
      try {
        src = fs.readFileSync(path.join(this.root, rel), "utf8");
      } catch {
        continue;
      }
      const h = sha(src);
      if (prev && prev.h === h) {
        prev.m = st.mtimeMs;
        prev.s = st.size;
        continue;
      }
      if (src.includes("\0") || (src.length > 5000 && src.length / (src.split("\n").length || 1) > 400)) {
        seen.delete(rel);
        continue;
      }
      try {
        this.files[rel] = { m: st.mtimeMs, s: st.size, h, ...parseFile(rel, src) };
      } catch {
        seen.delete(rel);
        continue;
      }
      changed++;
    }
    for (const rel of Object.keys(this.files)) {
      if (!seen.has(rel) && !(partial && this.files[rel])) {
        delete this.files[rel];
        changed++;
      }
    }
    if (changed || !this.graph) {
      this.graph = buildGraph(this.root, this.files, listFiles.pkgJsons ?? []);
      if (changed) this.save();
    }
    this.lastIndexMs = Date.now() - t0;
    this.partial = partial;
    this.checkedAt = Date.now();
  }
  source(rel) {
    try {
      return fs.readFileSync(path.join(this.root, rel), "utf8").split(/\r?\n/);
    } catch {
      return [];
    }
  }
  track(text, baselineFiles) {
    let base = 0;
    for (const f of new Set(baselineFiles)) if (this.files[f]) base += Math.ceil(this.files[f].bytes / 3.6);
    this.stats.calls++;
    this.stats.returned += tok(text);
    this.stats.baseline += Math.max(base, tok(text));
    this.saveStats();
    return text;
  }
}

// ---------------------------------------------------------------------------- graph
export function readJsonc(file) {
  try {
    const t = fs
      .readFileSync(file, "utf8")
      .replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s ?? "")
      .replace(/,(\s*[}\]])/g, "$1");
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function makeResolver(root, files, pkgJsons = []) {
  const set = new Set(Object.keys(files));
  const noExt = new Map();
  const bySuffix = new Map();
  for (const f of set) {
    const base = f.replace(/\.[^./]+$/, "");
    if (!noExt.has(base)) noExt.set(base, f);
    const segs = base.split("/");
    for (let k = 1; k <= Math.min(4, segs.length); k++) {
      const key = segs.slice(-k).join("/").toLowerCase();
      const arr = bySuffix.get(key) ?? [];
      if (arr.length < 6) arr.push(f);
      bySuffix.set(key, arr);
    }
  }
  const dirFiles = new Map();
  for (const f of set) {
    const d = dirOf(f);
    const arr = dirFiles.get(d) ?? [];
    arr.push(f);
    dirFiles.set(d, arr);
  }
  // tsconfig/jsconfig paths
  const aliases = [];
  for (const f of fs.existsSync(root) ? ["tsconfig.json", "jsconfig.json", ...[...set].filter((x) => /(^|\/)(ts|js)config\.json$/.test(x))] : []) {
    const j = readJsonc(path.join(root, f));
    const co = j?.compilerOptions;
    if (!co) continue;
    const base = path.posix.join(dirOf(f), co.baseUrl ?? ".");
    for (const [k, vals] of Object.entries(co.paths ?? {})) {
      const pre = k.replace(/\*$/, "");
      for (const v of [].concat(vals)) aliases.push({ scope: dirOf(f), pre, to: path.posix.normalize(path.posix.join(base, v.replace(/\*$/, ""))) });
    }
    if (co.baseUrl) aliases.push({ scope: dirOf(f), pre: "", to: path.posix.normalize(base) + "/" });
  }
  // monorepo workspace packages: "@scope/pkg" -> packages/pkg (src/index, or what package.json points at)
  const workspaces = [];
  for (const pj of pkgJsons) {
    const j = readJsonc(path.join(root, pj));
    if (!j?.name || !dirOf(pj)) continue;
    const dir = dirOf(pj);
    const entries = [j.source, typeof j.exports === "string" ? j.exports : j.exports?.["."]?.import ?? j.exports?.["."]?.default ?? j.exports?.["."]?.types, j.module, j.main, j.types]
      .filter((x) => typeof x === "string")
      .map((x) => path.posix.join(dir, x).replace(/\.d\.ts$/, ".ts"));
    workspaces.push({ name: j.name, dir, entries });
  }
  aliases.sort((a, b) => b.pre.length - a.pre.length);
  let goMod = null;
  try {
    goMod = /^module\s+(\S+)/m.exec(fs.readFileSync(path.join(root, "go.mod"), "utf8"))?.[1] ?? null;
  } catch {}
  const JS_EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", "/index.ts", "/index.tsx", "/index.js", "/index.jsx", "/index.mjs"];
  const tryJs = (p) => {
    p = path.posix.normalize(p).replace(/^\.\//, "");
    if (p.startsWith("../")) return null;
    for (const e of JS_EXT) if (set.has(p + e)) return p + e;
    const swapped = p.replace(/\.(m|c)?js$/, "");
    if (swapped !== p) for (const e of JS_EXT) if (set.has(swapped + e)) return swapped + e;
    return null;
  };
  const suffix = (segs, from) => {
    for (let k = Math.min(4, segs.length); k >= 1; k--) {
      const arr = bySuffix.get(segs.slice(-k).join("/").toLowerCase());
      if (arr && arr.length === 1) return arr;
      if (arr && arr.length > 1 && k >= 2) {
        const near = arr.filter((x) => x.startsWith(dirOf(from).split("/")[0]));
        return near.length ? near.slice(0, 1) : arr.slice(0, 1);
      }
    }
    return [];
  };
  return function resolve(from, spec, lang) {
    const f = fam(lang);
    const d = dirOf(from);
    if (f === "js") {
      if (spec.startsWith(".")) return [tryJs(path.posix.join(d, spec))].filter(Boolean);
      for (const a of aliases) {
        if (a.scope && !from.startsWith(a.scope + "/")) continue;
        if (a.pre && spec.startsWith(a.pre)) {
          const r = tryJs(a.to + (a.to.endsWith("/") || !spec.slice(a.pre.length) ? "" : "/") + spec.slice(a.pre.length));
          if (r) return [r];
        } else if (!a.pre) {
          const r = tryJs(a.to + spec);
          if (r) return [r];
        }
      }
      for (const w of workspaces) {
        if (spec === w.name) {
          for (const e of [...w.entries, w.dir + "/src/index", w.dir + "/index", w.dir + "/src"]) {
            const r = tryJs(e) ?? tryJs(e.replace(/^(.*?)\/(dist|build|lib|out)\//, "$1/src/").replace(/\.(m|c)?js$/, ""));
            if (r) return [r];
          }
        } else if (spec.startsWith(w.name + "/")) {
          const rest = spec.slice(w.name.length + 1);
          const r = tryJs(`${w.dir}/${rest}`) ?? tryJs(`${w.dir}/src/${rest}`);
          if (r) return [r];
        }
      }
      if (spec.startsWith("~/") || spec.startsWith("@/")) {
        const r = tryJs("src/" + spec.slice(2)) ?? tryJs(spec.slice(2));
        if (r) return [r];
      }
      return [];
    }
    if (lang === "py") {
      let mod = spec;
      let baseDir = "";
      if (spec.startsWith(".")) {
        const dots = spec.match(/^\.+/)[0].length;
        baseDir = d.split("/").slice(0, Math.max(0, d.split("/").length - (dots - 1))).join("/");
        if (!d) baseDir = "";
        mod = spec.slice(dots);
      }
      const p = mod.replace(/\./g, "/");
      const cands = baseDir ? [baseDir + "/" + p, baseDir] : [p, "src/" + p];
      for (const c of cands) {
        const cc = c.replace(/^\/|\/$/g, "");
        if (set.has(cc + ".py")) return [cc + ".py"];
        if (set.has(cc + "/__init__.py")) return [cc + "/__init__.py"];
      }
      if (!spec.startsWith(".")) {
        const r = suffix(p.split("/"), from);
        return r.filter((x) => x.endsWith(".py") && x.split("/").length >= 1 && p.split("/").length >= 2);
      }
      return [];
    }
    if (lang === "go") {
      if (goMod && spec.startsWith(goMod)) {
        const dir = spec.slice(goMod.length).replace(/^\//, "");
        return (dirFiles.get(dir) ?? []).filter((x) => x.endsWith(".go") && !x.endsWith("_test.go"));
      }
      return [];
    }
    if (lang === "rs") {
      if (spec.startsWith("mod:")) {
        const name = spec.slice(4);
        const here = /(^|\/)(main|lib|mod)\.rs$/.test(from) ? d : from.replace(/\.rs$/, "");
        for (const c of [`${here}/${name}.rs`, `${here}/${name}/mod.rs`]) if (set.has(c.replace(/^\//, ""))) return [c.replace(/^\//, "")];
        return [];
      }
      let segs = spec.split("::");
      let base;
      if (segs[0] === "crate") {
        const srcDir = from.includes("src/") ? from.slice(0, from.indexOf("src/") + 3) : "src";
        base = srcDir;
        segs = segs.slice(1);
      } else if (segs[0] === "super" || segs[0] === "self") {
        base = segs[0] === "super" ? dirOf(d) || d : d;
        segs = segs.slice(1);
      } else return [];
      for (let k = segs.length; k >= 1; k--) {
        const p = [base, ...segs.slice(0, k)].filter(Boolean).join("/");
        if (set.has(p + ".rs")) return [p + ".rs"];
        if (set.has(p + "/mod.rs")) return [p + "/mod.rs"];
      }
      return [];
    }
    if (spec.startsWith("./")) {
      const p = path.posix.normalize(path.posix.join(d, spec));
      for (const e of ["", ".rb", ".php", ".h", ".hpp", ".c", ".cc", ".cpp"]) if (set.has(p + e)) return [p + e];
      const r = noExt.get(p.replace(/\.[^./]+$/, ""));
      if (r) return [r];
      return suffix(p.replace(/\.[^./]+$/, "").split("/"), from).slice(0, 1);
    }
    if (lang === "dart" && spec.startsWith("package:")) return suffix(spec.replace(/^package:[^/]+\//, "lib/").replace(/\.dart$/, "").split("/"), from);
    const segs = spec.split(/[./]/).filter(Boolean);
    if (segs.length < 2 && lang !== "rb") return [];
    if (lang === "cs") return [];
    return suffix(segs, from).slice(0, 1);
  };
}

export function buildGraph(root, files, pkgJsons = []) {
  const syms = [];
  const byName = new Map();
  const fileSyms = new Map();
  for (const [rel, f] of Object.entries(files)) {
    const base = syms.length;
    const list = [];
    for (const s of f.syms) {
      const sym = {
        id: syms.length,
        name: s[0],
        kind: s[1],
        file: rel,
        line: s[2],
        end: s[3],
        sig: s[4],
        doc: s[5],
        parent: s[6] >= 0 ? base + s[6] : null,
        exp: !!(s[7] & 1),
        hidden: !!(s[7] & 2),
        parentName: s[8] ?? null,
      };
      syms.push(sym);
      list.push(sym);
    }
    fileSyms.set(rel, list);
  }
  for (const s of syms) {
    if (s.parent != null) s.parentName = syms[s.parent].name;
    s.qname = s.parentName ? `${s.parentName}.${s.name}` : s.name;
    if (s.hidden || s.kind === "section") continue;
    const arr = byName.get(s.name) ?? [];
    arr.push(s);
    byName.set(s.name, arr);
  }
  const resolve = makeResolver(root, files, pkgJsons);
  const deps = new Map();
  for (const [rel, f] of Object.entries(files)) {
    const out = new Set();
    for (const spec of f.imps) for (const r of resolve(rel, spec, f.lang)) if (r !== rel) out.add(r);
    deps.set(rel, out);
  }
  const dirMap = new Map();
  for (const rel of Object.keys(files)) {
    const d = dirOf(rel);
    const a = dirMap.get(d) ?? [];
    a.push(rel);
    dirMap.set(d, a);
  }

  const callers = new Map();
  const callees = new Map();
  const fileOut = new Map();
  const enclosing = (rel, line) => {
    let best = null;
    for (const s of fileSyms.get(rel) ?? []) {
      if (s.hidden || s.kind === "section") continue;
      if (s.line <= line && line <= s.end && (!best || s.end - s.line <= best.end - best.line)) best = s;
    }
    return best;
  };
  for (const [rel, f] of Object.entries(files)) {
    if (f.lang === "md") continue;
    const imported = new Set(deps.get(rel));
    // follow barrel files (index.ts with `export * from`) two levels deep
    for (let round = 0; round < 2; round++)
      for (const r of [...imported]) if (/(^|\/)(index|mod|__init__)\.[a-z]+$/.test(r)) for (const x of deps.get(r) ?? []) imported.add(x);
    const pkg = PKG_LANGS.has(f.lang);
    const fo = fileOut.get(rel) ?? new Map();
    fileOut.set(rel, fo);
    for (const r of deps.get(rel)) fo.set(r, (fo.get(r) ?? 0) + 1);
    const defAt = new Set((fileSyms.get(rel) ?? []).map((s) => `${s.name}:${s.line}`));
    for (const [key, lines] of Object.entries(f.ids)) {
      const member = key.startsWith(".");
      const name = member ? key.slice(1) : key;
      const all = byName.get(name);
      if (!all) continue;
      let t;
      if (member) {
        // obj.name(...): a method or member — never a free function of the same name
        const methods = all.filter((c) => c.kind === "method" || (c.parent != null && c.kind !== "function") || c.kind === "const" && c.parent != null);
        const near = methods.filter((c) => c.file === rel || imported.has(c.file));
        // pkg.Func() / module.func() / ns.fn(): a free function in an imported file
        const viaModule = all.filter((c) => c.parent == null && c.kind !== "method" && imported.has(c.file) && fam(files[c.file].lang) === fam(f.lang));
        t = near.length ? near : viaModule.length ? viaModule : methods.length <= 3 ? methods : [];
        if (!t.length) continue;
      }
      const cands = member ? t : all.filter((c) => c.kind !== "method" || c.file === rel);
      if (!cands.length) continue;
      if (!member) t = cands.filter((c) => c.file === rel);
      if (!t.length) t = cands.filter((c) => imported.has(c.file));
      if (!t.length && pkg) t = cands.filter((c) => dirOf(c.file) === dirOf(rel) && c.file !== rel && fam(files[c.file].lang) === fam(f.lang));
      if (!t.length && name.length >= 4 && cands.length <= 2)
        t = cands.filter((c) => c.exp && c.kind !== "method" && c.kind !== "const" && fam(files[c.file].lang) === fam(f.lang) && /[A-Z_]/.test(name.slice(1)));
      if (!t.length || t.length > 4) continue;
      for (const line of lines) {
        const from = enclosing(rel, line);
        for (const target of t) {
          if (target.file === rel && target.line === line) continue;
          if (!member && defAt.has(`${name}:${line}`)) continue; // a definition of another symbol with this name
          if (from && (from.id === target.id || from.parent === target.id)) continue;
          const arr = callers.get(target.id) ?? [];
          if (arr.length < 300) arr.push({ file: rel, line, from: from ? from.id : null });
          callers.set(target.id, arr);
          if (from) {
            const set = callees.get(from.id) ?? new Set();
            set.add(target.id);
            callees.set(from.id, set);
          }
          if (target.file !== rel) fo.set(target.file, (fo.get(target.file) ?? 0) + 1);
        }
      }
    }
  }
  // reverse file edges + pagerank
  const fileIn = new Map();
  for (const [a, m] of fileOut) for (const b of m.keys()) (fileIn.get(b) ?? fileIn.set(b, new Set()).get(b)).add(a);
  const nodes = Object.keys(files);
  const N = nodes.length || 1;
  let rank = new Map(nodes.map((n) => [n, 1 / N]));
  for (let it = 0; it < 20; it++) {
    const next = new Map(nodes.map((n) => [n, 0.15 / N]));
    let dangling = 0;
    for (const n of nodes) {
      const out = fileOut.get(n);
      const total = out ? [...out.values()].reduce((a, b) => a + b, 0) : 0;
      if (!total) {
        dangling += rank.get(n);
        continue;
      }
      for (const [m, w] of out) next.set(m, next.get(m) + (0.85 * rank.get(n) * w) / total);
    }
    for (const n of nodes) next.set(n, next.get(n) + (0.85 * dangling) / N);
    rank = next;
  }
  return { syms, byName, fileSyms, deps, callers, callees, fileOut, fileIn, rank, enclosing };
}

// ---------------------------------------------------------------------------- queries
export const KIND_W = { function: 1, method: 0.95, class: 1, struct: 1, interface: 0.85, trait: 0.9, type: 0.8, enum: 0.8, module: 0.7, const: 0.6, macro: 0.7, section: 0.45, object: 0.9, record: 0.9, protocol: 0.85 };
const short = (k) => ({ function: "fn", method: "method", class: "class", interface: "iface", type: "type", const: "const", section: "doc", struct: "struct", enum: "enum" })[k] ?? k;

function symLabel(g, s, withSig = true) {
  const refs = g.callers.get(s.id)?.length ?? 0;
  const loc = `${s.file}:${s.line}${s.end > s.line ? "-" + s.end : ""}`;
  return `${short(s.kind)} ${s.qname}  ${loc}${refs ? `  (${refs} refs)` : ""}${withSig && s.sig && s.kind !== "section" ? `\n    ${s.sig}` : ""}`;
}
export function normPath(a, p) {
  if (!p) return p;
  let r = p.replace(/\\/g, "/");
  if (path.isAbsolute(r)) r = path.relative(a.root, r).replace(/\\/g, "/");
  r = r.replace(/^\.\//, "");
  if (a.files[r]) return r;
  const hits = Object.keys(a.files).filter((f) => f.endsWith("/" + r) || f === r);
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new Error(`"${p}" is ambiguous: ${hits.slice(0, 5).join(", ")}`);
  if (!/[/.]/.test(r)) return null; // a bare name is a symbol, not a file
  const loose = Object.keys(a.files).filter((f) => f.toLowerCase().includes(r.toLowerCase()));
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) throw new Error(`"${p}" matches several files: ${loose.slice(0, 6).join(", ")}`);
  return null;
}

export function resolveSymbols(a, q, file) {
  const g = a.graph;
  q = String(q ?? "").trim();
  const loc = /^(.+?):(\d+)$/.exec(q);
  if (loc) {
    const rel = normPath(a, loc[1]);
    if (!rel) throw new Error(`No indexed file matches "${loc[1]}"`);
    const s = g.enclosing(rel, +loc[2]);
    return s ? [s] : [];
  }
  const parts = q.split(/\.|::|#|->/).filter(Boolean);
  const name = parts.pop() ?? "";
  const parent = parts.pop();
  let c = g.byName.get(name) ?? [];
  if (!c.length) {
    const lower = name.toLowerCase();
    c = g.syms.filter((s) => !s.hidden && s.name.toLowerCase() === lower);
  }
  if (parent) {
    const p = c.filter((s) => s.parentName === parent || s.file.replace(/\.[^.]+$/, "").endsWith(parent));
    if (p.length) c = p;
  }
  if (file) {
    const rel = normPath(a, file);
    if (rel) c = c.filter((s) => s.file === rel);
  }
  const free = (s) => (parent ? 0 : s.kind === "method" ? 1 : 0);
  return [...c].sort((x, y) => free(x) - free(y) || (g.callers.get(y.id)?.length ?? 0) - (g.callers.get(x.id)?.length ?? 0) || +y.exp - +x.exp);
}

export function codeOf(a, s, maxLines) {
  const src = a.source(s.file);
  const doc = [];
  for (let l = s.line - 2; l >= 0 && doc.length < 10; l--) {
    const t = src[l]?.trim() ?? "";
    if (/^(\/\/|\*|\/\*|#(?!include|define)|@\w|"""|--)/.test(t) || /^#\[/.test(t)) doc.unshift(src[l]);
    else break;
  }
  const body = src.slice(s.line - 1, s.end);
  const lines = [...doc, ...body];
  const ind = Math.min(...lines.filter((x) => x.trim()).map((x) => x.match(/^\s*/)[0].length));
  const ded = lines.map((x) => x.slice(Number.isFinite(ind) ? ind : 0));
  if (ded.length <= maxLines) return { text: ded.join("\n"), cut: 0 };
  const head = Math.ceil(maxLines * 0.75);
  const tail = maxLines - head;
  return { text: [...ded.slice(0, head), `  … ${ded.length - maxLines} lines omitted (atlas_symbol with max_lines, or Read ${s.file} offset=${s.line + head - doc.length})`, ...ded.slice(-tail)].join("\n"), cut: ded.length - maxLines };
}
export const LANG_TAG = { ts: "ts", js: "js", py: "python", go: "go", rs: "rust", java: "java", kt: "kotlin", cs: "csharp", swift: "swift", php: "php", rb: "ruby", c: "c", md: "md", scala: "scala", dart: "dart" };

function notesFor(a, keys) {
  return a.notes.filter((n) => keys.some((k) => k && (n.target === k || n.file === k)));
}
export function noteLine(a, n) {
  const stale = n.file && a.files[n.file] && n.hash && a.files[n.file].h !== n.hash ? " (file changed since)" : "";
  return `- [${n.target}] ${n.text}  — ${n.at.slice(0, 10)}${stale}`;
}

export const TOOLS = [
  {
    name: "atlas_map",
    description: "Overview of the repo (or one directory): languages, entry points, key files ranked by how much depends on them, notes from past sessions. Call once at the start instead of listing/reading files.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Directory to zoom into (optional)" } } },
    run(a, { path: dir }) {
      const g = a.graph;
      const files = Object.keys(a.files);
      if (dir) {
        const d = dir.replace(/^\.?\/?|\/$/g, "");
        const inDir = files.filter((f) => f === d || f.startsWith(d + "/")).sort();
        if (!inDir.length) throw new Error(`No indexed files under "${dir}"`);
        const out = [`${d}/ — ${inDir.length} files`];
        const sub = new Map();
        for (const f of inDir) {
          const rest = f.slice(d.length + 1);
          if (rest.includes("/")) {
            const k = rest.split("/")[0];
            sub.set(k, (sub.get(k) ?? 0) + 1);
            continue;
          }
          const top = (g.fileSyms.get(f) ?? []).filter((s) => s.parent == null && !s.hidden && s.kind !== "section");
          const used = g.fileIn.get(f)?.size ?? 0;
          out.push(`  ${rest} (${a.files[f].lines} lines${used ? `, used by ${used}` : ""}): ${cut(top.map((s) => s.name).join(", ") || "-", 160)}`);
        }
        for (const [k, n] of [...sub].sort((x, y) => y[1] - x[1])) out.push(`  ${k}/ (${n} files)`);
        return a.track(out.join("\n"), []);
      }
      const langs = new Map();
      for (const f of files) langs.set(a.files[f].lang, (langs.get(a.files[f].lang) ?? 0) + 1);
      const dirs = new Map();
      for (const f of files) {
        const segs = f.split("/");
        const k = segs.length > 2 ? segs.slice(0, 2).join("/") : segs.length === 2 ? segs[0] : ".";
        dirs.set(k, (dirs.get(k) ?? 0) + 1);
      }
      const entry = files
        .filter((f) =>
          /(^|\/)(main|index|app|server|cli|__main__|manage|program|lib)\.[a-z]+$|(^|\/)app\/.*\/?(page|layout|route)\.[jt]sx?$|(^|\/)pages\/.*\.[jt]sx?$|(^|\/)cmd\/[^/]+\/main\.go$|(^|\/)src\/(main|lib)\.rs$|(^|\/)bin\//i.test(f),
        )
        .filter((f) => !isTest(f) && a.files[f].lang !== "md")
        .sort((x, y) => x.split("/").length - y.split("/").length || x.localeCompare(y));
      const key = files
        .filter((f) => a.files[f].lang !== "md" && !isTest(f))
        .sort((x, y) => g.rank.get(y) - g.rank.get(x))
        .slice(0, 15);
      const nsym = g.syms.filter((s) => !s.hidden && s.kind !== "section").length;
      const out = [
        `${path.basename(a.root)}: ${fmtN(files.length)} files, ${fmtN(nsym)} symbols — ${[...langs].sort((x, y) => y[1] - x[1]).map(([l, n]) => `${l} ${n}`).join(", ")}`,
        `dirs: ${[...dirs].sort((x, y) => y[1] - x[1]).slice(0, 14).map(([d, n]) => `${d} (${n})`).join(", ")}`,
        `entry points: ${entry.length > 12 ? entry.slice(0, 12).join(", ") + ` … +${entry.length - 12}` : entry.join(", ") || "-"}`,
        `key files (most depended on):`,
        ...key.map((f) => {
          const top = (g.fileSyms.get(f) ?? []).filter((s) => s.parent == null && !s.hidden && s.exp);
          return `  ${f} [used by ${g.fileIn.get(f)?.size ?? 0}] ${cut(top.map((s) => s.name).join(", "), 110)}`;
        }),
      ];
      if (a.notes.length) out.push(`notes (${a.notes.length}):`, ...a.notes.slice(-8).map((n) => noteLine(a, n)));
      if (a.stats.calls) out.push(`atlas so far: ${a.stats.calls} calls returned ~${fmtN(a.stats.returned)} tokens instead of ~${fmtN(a.stats.baseline)} (reading the files).`);
      return a.track(out.join("\n"), []);
    },
  },
  {
    name: "atlas_context",
    description:
      "Best first call for any task. Describe the task in plain words; returns the relevant files, the code of the most relevant functions and the signatures of related ones, within a token budget. Usually replaces several searches and file reads.",
    inputSchema: {
      type: "object",
      properties: { task: { type: "string" }, budget: { type: "number", description: "Max tokens to return (default 4000)" } },
      required: ["task"],
    },
    run(a, { task, budget = 4000 }) {
      const g = a.graph;
      budget = Math.max(800, Math.min(+budget || 4000, 30000));
      const pathMention = (task.match(/[\w./-]+\.[a-z]{1,5}\b/g) ?? []).map((p) => { try { return normPath(a, p); } catch { return null; } }).filter(Boolean);
      const r = brain.rankForPrompt(a, task, { maxFiles: 8 });
      const topFiles = [...new Set([...pathMention, ...r.files])].slice(0, 8);
      if (!topFiles.length) return a.track(`Nothing in the index matches "${task}". Try atlas_find with a likely name, or atlas_map.`, []);
      const inTop = new Set(topFiles);
      const ranked = [...r.syms.filter((x) => inTop.has(x.s.file)), ...r.syms.filter((x) => !inTop.has(x.s.file))];
      const understood = [...r.u.ids, ...[...r.u.terms].filter(([, w]) => w >= 1).map(([k]) => k)];
      const out = [`Understood as: ${understood.join(", ") || "(recent work)"}${r.mode === "recent" ? " — vague request, so ranked by what changed recently" : ""}`];
      if (r.u.frames.length) out.push(`Stack trace: ${r.u.frames.slice(0, 5).map((f) => { const s = f.line ? g.enclosing(f.file, f.line) : null; return `${f.file}:${f.line}${s ? ` (${s.qname})` : ""}`; }).join(" → ")}`);
      for (const h of r.stringHits.slice(0, 3)) { const s = g.enclosing(h.file, h.line); out.push(`"${cut(h.text, 60)}" found at ${h.file}:${h.line}${s ? ` in ${s.qname}` : ""}`); }
      out.push("Relevant files:");
      for (const f of topFiles) {
        const best = ranked.filter((x) => x.s.file === f && x.s.kind !== "section").slice(0, 4).map((x) => x.s.qname);
        out.push(`  ${f} (${a.files[f].lines} lines)${best.length ? " — " + best.join(", ") : ""}`);
      }
      const co = brain.coChanged(a, topFiles[0]).filter((c) => !inTop.has(c.file)).slice(0, 4);
      if (co.length) out.push(`Usually changed together with ${topFiles[0]}: ${co.map((c) => `${c.file} (${c.together}/${c.of})`).join(", ")}`);
      const tcmd = brain.testCommand(a, brain.relatedTests(a, topFiles[0]));
      if (tcmd) out.push(`Verify with: ${tcmd}`);
      const notes = a.notes.filter((n) => topFiles.includes(n.file) || ranked.slice(0, 20).some((x) => x.s.qname === n.target));
      if (notes.length) out.push("Notes:", ...notes.slice(0, 6).map((n) => noteLine(a, n)));
      out.push("Key code:");
      let used = tok(out.join("\n"));
      const shown = new Set();
      const sigOnly = [];
      for (const { s } of ranked.slice(0, 40)) {
        if (shown.has(s.id) || (s.parent != null && shown.has(s.parent))) continue;
        const span = s.end - s.line + 1;
        if (CLASSY.has(s.kind) && span > 60) {
          sigOnly.push(s);
          continue;
        }
        const { text } = codeOf(a, s, 45);
        const block = `\n${s.file}:${s.line}  ${s.qname}\n\`\`\`${LANG_TAG[a.files[s.file].lang] ?? ""}\n${text}\n\`\`\``;
        if (used + tok(block) > budget * 0.85) {
          sigOnly.push(s);
          continue;
        }
        out.push(block);
        used += tok(block);
        shown.add(s.id);
      }
      const more = [...sigOnly, ...ranked.slice(40, 80).map((r) => r.s)].filter((s) => !shown.has(s.id));
      if (more.length) {
        out.push("\nAlso related (signatures):");
        for (const s of more) {
          const line = `  ${s.file}:${s.line} ${s.sig || s.qname}`;
          if (used + tok(line) > budget) break;
          out.push(line);
          used += tok(line);
        }
      }
      out.push("\nNext: atlas_symbol <name> for any full body, atlas_refs/atlas_impact before changing shared code. Read only files you will edit.");
      return a.track(out.join("\n"), topFiles);
    },
  },
  {
    name: "atlas_find",
    description: "Find functions, classes, types, constants or doc sections by name or words (fuzzy, camelCase-aware). Returns locations and signatures. Use instead of grep for definitions.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, kind: { type: "string", description: "function|method|class|type|interface|const|section" }, limit: { type: "number" } },
      required: ["query"],
    },
    run(a, { query, kind, limit = 15 }) {
      const g = a.graph;
      const q = String(query).trim();
      const ql = q.toLowerCase();
      const qt = terms(q);
      const res = [];
      for (const s of g.syms) {
        if (s.hidden) continue;
        if (kind && s.kind !== kind && short(s.kind) !== kind) continue;
        const n = s.name.toLowerCase();
        let sc = 0;
        if (s.name === q || s.qname === q) sc = 100;
        else if (n === ql) sc = 90;
        else if (n.startsWith(ql)) sc = 60;
        else if (n.includes(ql) && ql.length >= 3) sc = 45;
        else {
          const nt = splitIdent(s.name).map(stem);
          const pt = splitIdent(s.file).map(stem);
          const dt = splitIdent(`${s.doc} ${s.sig}`).map(stem);
          for (const t of qt) sc += nt.includes(t) ? 14 : pt.includes(t) ? 5 : dt.includes(t) ? 4 : 0;
          if (!sc && ql.length >= 3 && s.kind !== "section") {
            // subsequence / initials match: "ofp" -> openFixPr
            let i = 0;
            for (const ch of n) if (ch === ql[i]) i++;
            if (i === ql.length) sc = 8;
          }
        }
        if (!sc) continue;
        sc *= KIND_W[s.kind] ?? 0.7;
        if (isTest(s.file)) sc *= 0.6;
        sc += Math.log1p(g.callers.get(s.id)?.length ?? 0);
        res.push([sc, s]);
      }
      res.sort((x, y) => y[0] - x[0]);
      if (!res.length) return a.track(`No symbol matches "${q}". Try other words, atlas_context with a description, or Grep for text inside function bodies.`, []);
      const exact = res.filter(([sc]) => sc >= 80).length;
      if (exact && limit === 15) limit = exact + 4;
      const out = res.slice(0, Math.min(+limit || 15, 50)).map(([, s]) => symLabel(g, s));
      if (res.length > limit) out.push(`… ${res.length - limit} more (raise limit or narrow with kind)`);
      return a.track(out.join("\n"), []);
    },
  },
  {
    name: "atlas_outline",
    description: "Structure of one file: imports, every function/class with line ranges and signatures, and which files use it. ~10x cheaper than reading the file. Then Read only the line range you need (offset/limit).",
    inputSchema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
    run(a, { file }) {
      const g = a.graph;
      const rel = normPath(a, file);
      if (!rel) throw new Error(`No indexed file matches "${file}"`);
      const f = a.files[rel];
      const out = [`${rel} — ${f.lines} lines, ~${fmtN(Math.ceil(f.bytes / 3.6))} tokens to read in full`];
      const deps = [...(g.deps.get(rel) ?? [])];
      if (deps.length) out.push(`imports: ${deps.join(", ")}`);
      const pk = [...new Set(f.imps.filter((s) => !s.startsWith(".") && !s.startsWith("@/") && !s.startsWith("~/") && !s.startsWith("mod:")))];
      const pkgs = pk.filter((s) => !pk.some((o) => o !== s && s.startsWith(o + ".")));
      if (pkgs.length && f.lang !== "md") out.push(`packages: ${cut(pkgs.join(", "), 200)}`);
      const users = [...(g.fileIn.get(rel) ?? [])];
      if (users.length) out.push(`used by (${users.length}): ${cut(users.join(", "), 300)}`);
      const syms = g.fileSyms.get(rel) ?? [];
      const depthOf = (s) => {
        let d = 0;
        let p = s.parent;
        while (p != null) {
          d++;
          p = g.syms[p].parent;
        }
        return d;
      };
      for (const s of syms) {
        if (s.hidden && s.kind !== "impl") continue;
        const refs = g.callers.get(s.id)?.length ?? 0;
        const pad = "  ".repeat(depthOf(s) + 1);
        const range = s.end > s.line ? `${s.line}-${s.end}` : `${s.line}`;
        const head = s.kind === "section" ? s.name : s.sig || s.name;
        out.push(`${pad}${range}  ${cut(head, 170)}${refs ? `  [${refs} refs]` : ""}${s.doc && s.kind !== "section" ? `  // ${cut(s.doc, 90)}` : ""}`);
      }
      const ns = notesFor(a, [rel]);
      if (ns.length) out.push("notes:", ...ns.map((n) => noteLine(a, n)));
      return a.track(out.join("\n"), [rel]);
    },
  },
  {
    name: "atlas_symbol",
    description: "Source of one function/class/type (by name, Class.method, or file:line) plus what it calls and who calls it. Read a single function instead of a whole file.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        file: { type: "string", description: "Disambiguate by file (optional)" },
        max_lines: { type: "number", description: "Default 150" },
      },
      required: ["name"],
    },
    run(a, { name, file, max_lines = 150 }) {
      const g = a.graph;
      const c = resolveSymbols(a, name, file);
      if (!c.length) throw new Error(`No symbol "${name}". Try atlas_find "${name}".`);
      const s = c[0];
      const { text } = codeOf(a, s, Math.max(10, +max_lines || 150));
      const out = [`${s.kind} ${s.qname} — ${s.file}:${s.line}-${s.end} (${s.end - s.line + 1} lines)`, "```" + (LANG_TAG[a.files[s.file].lang] ?? ""), text, "```"];
      const calls = [...(g.callees.get(s.id) ?? [])].map((id) => g.syms[id]).filter((x) => x.id !== s.parent);
      if (calls.length) out.push(`calls: ${cut(calls.map((x) => `${x.qname} (${x.file}:${x.line})`).join(", "), 900)}`);
      const all = (g.callers.get(s.id) ?? []).filter((r) => r.file !== s.file || r.from !== s.parent);
      const inFn = new Set(all.filter((r) => r.from != null).map((r) => r.file));
      const by = all.filter((r) => r.from != null || !inFn.has(r.file)); // drop import lines of files that also call it
      if (by.length) {
        const grouped = new Map();
        for (const r of by) {
          const k = r.from != null ? `s${r.from}` : `${r.file}:${r.line}`;
          if (!grouped.has(k)) grouped.set(k, r.from != null ? `${g.syms[r.from].qname} (${r.file}:${r.line})` : k);
        }
        const list = [...grouped.values()];
        const testRefs = list.filter((x) => isTest(/\(?([^()\s]+):\d+\)?$/.exec(x)?.[1] ?? x));
        const real = list.filter((x) => !testRefs.includes(x));
        out.push(
          `used by (${real.length}${testRefs.length ? ` + ${testRefs.length} in tests` : ""}): ${real.slice(0, 20).join(", ") || "only tests"}${real.length > 20 ? ` … +${real.length - 20} (atlas_refs)` : ""}`,
        );
      }
      if (c.length > 1) out.push(`other matches: ${c.slice(1, 8).map((x) => `${x.qname} ${x.file}:${x.line}`).join(", ")}`);
      const ns = notesFor(a, [s.qname, s.name]);
      if (ns.length) out.push("notes:", ...ns.map((n) => noteLine(a, n)));
      return a.track(out.join("\n"), [s.file]);
    },
  },
  {
    name: "atlas_refs",
    description: "Every place a symbol is used (file:line, enclosing function, the code line) plus mentions in JSON/YAML/config. Use before renaming/changing it, and to find every place a similar feature is wired when adding a new one.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, file: { type: "string" }, tests: { type: "boolean", description: "List uses in test files too" } }, required: ["name"] },
    run(a, { name, file, tests = false }) {
      const g = a.graph;
      const c = resolveSymbols(a, name, file);
      if (!c.length) throw new Error(`No symbol "${name}". Try atlas_find.`);
      const s = c[0];
      const refs = g.callers.get(s.id) ?? [];
      const out = [`${s.qname} (${s.file}:${s.line}) — ${refs.length}${refs.length >= 300 ? "+" : ""} uses`];
      const byFile = new Map();
      for (const r of refs) (byFile.get(r.file) ?? byFile.set(r.file, []).get(r.file)).push(r);
      const shown = new Set();
      let n = 0;
      const testFiles = [];
      for (const [f, rs] of byFile) {
        if (!tests && isTest(f)) {
          testFiles.push(`${f} ${rs.length}`);
          continue;
        }
        out.push(f);
        const src = a.source(f);
        for (const r of rs) {
          if (n++ > 80) break;
          shown.add(`${f}:${r.line}`);
          out.push(`  ${r.line}${r.from != null ? ` in ${g.syms[r.from].qname}` : ""}: ${cut((src[r.line - 1] ?? "").trim(), 140)}`);
        }
      }
      if (n > 80) out.push(`… more (${refs.length} total)`);
      if (testFiles.length) out.push(`tests (${testFiles.length} files, not listed; tests:true to show): ${cut(testFiles.join(", "), 400)}`);
      // Text mentions: the name in non-code files (locale JSON, config, templates), and its base name
      // anywhere (registries often use a string: actionDuplicateSelection -> "duplicateSelection").
      const base = s.name.replace(/^(action|use|handle|on|get|set|create|make|with|is|has|do)(?=[A-Z])/, "").replace(/^[A-Z]/, (ch) => ch.toLowerCase());
      const grep = (word, pathspec) => {
        try {
          return execFileSync("git", ["grep", "-n", "-w", "-F", "-I", "--max-count=6", word, "--", ...pathspec], { cwd: a.root, maxBuffer: 8 << 20, stdio: ["ignore", "pipe", "ignore"] })
            .toString()
            .split("\n")
            .filter(Boolean);
        } catch {
          return [];
        }
      };
      const nonCode = [".", ...Object.keys(EXT).map((e) => `:!*.${e}`)];
      let txt = grep(s.name, nonCode);
      if (base !== s.name && base.length >= 4) txt = txt.concat(grep(base, ["."]));
      txt = [...new Set(txt)].filter((l) => {
        const m = /^([^:]+):(\d+):/.exec(l);
        return m && !shown.has(`${m[1]}:${m[2]}`) && (tests || !isTest(m[1])) && !(m[1] === s.file);
      });
      // collapse many sibling files (e.g. 50 locale JSONs) into one line, preferring an English one
      const groups = new Map();
      for (const l of txt) {
        const f = l.split(":")[0];
        const k = `${dirOf(f)}|${ext(f)}`;
        (groups.get(k) ?? groups.set(k, []).get(k)).push(l);
      }
      txt = [];
      for (const [k, ls] of groups) {
        if (ls.length <= 3) txt.push(...ls);
        else {
          const pick = ls.find((l) => /(^|\/)en([-_.][^/]*)?\.[a-z]+:/i.test(l)) ?? ls[0];
          const [d, e] = k.split("|");
          txt.push(`${pick}   (+${ls.length - 1} more in ${d}/*.${e})`);
        }
      }
      if (txt.length) out.push(`other mentions${base !== s.name ? ` of "${s.name}"/"${base}"` : ""} (text):`, ...txt.slice(0, 20).map((l) => "  " + cut(l.replace(/^([^:]+:\d+):\s*/, "$1: "), 150)));
      if (c.length > 1) out.push(`(also named ${s.name}: ${c.slice(1, 6).map((x) => `${x.file}:${x.line}`).join(", ")} — pass file to pick)`);
      return a.track(out.join("\n"), [...byFile.keys()].filter((f) => tests || !isTest(f)));
    },
  },
  {
    name: "atlas_impact",
    description: "What could break if a file or symbol changes: dependents by distance and the test files that cover them. Use before editing shared code and to pick which tests to run.",
    inputSchema: { type: "object", properties: { target: { type: "string", description: "File path or symbol name" }, depth: { type: "number" } }, required: ["target"] },
    run(a, { target, depth = 3 }) {
      const g = a.graph;
      depth = Math.max(1, Math.min(+depth || 3, 6));
      let rel = null;
      try {
        rel = normPath(a, target);
      } catch {}
      const rollup = (files) => {
        const m = new Map();
        for (const f of files) m.set(dirOf(f) || ".", (m.get(dirOf(f) || ".") ?? 0) + 1);
        const top = [...m].sort((x, y) => y[1] - x[1]);
        return top.slice(0, 10).map(([d, n]) => `${d} ${n}`).join(", ") + (top.length > 10 ? `, +${top.length - 10} dirs` : "");
      };
      const out = [];
      const touched = new Set();
      if (rel) {
        const seen = new Set([rel]);
        let frontier = [rel];
        for (let d = 1; d <= depth && frontier.length; d++) {
          const next = [];
          for (const f of frontier) for (const u of g.fileIn.get(f) ?? []) if (!seen.has(u)) seen.add(u), next.push(u);
          if (!next.length) break;
          next.forEach((f) => touched.add(f));
          if (d === 1) out.push(`direct dependents (${next.length}): ${cut(next.join(", "), 1200)}`);
          else out.push(`hop ${d}: ${next.length} files — by dir: ${rollup(next)}`);
          frontier = next;
        }
        out.unshift(`${rel}: ${touched.size} dependent files within ${depth} hops${touched.size ? ` (by dir: ${rollup([...touched])})` : ""}`);
      } else {
        const c = resolveSymbols(a, target);
        if (!c.length) throw new Error(`"${target}" is neither an indexed file nor a symbol.`);
        const s = c[0];
        const direct = g.callers.get(s.id) ?? [];
        const byFile = new Map();
        for (const r of direct) byFile.set(r.file, (byFile.get(r.file) ?? 0) + 1);
        const callers = new Map();
        for (const r of direct) if (r.from != null) callers.set(r.from, (callers.get(r.from) ?? 0) + 1);
        out.push(`${s.qname} (${s.file}:${s.line}-${s.end}): ${direct.length}${direct.length >= 300 ? "+" : ""} direct uses (incl. imports) in ${byFile.size} files, ${callers.size} calling functions`);
        out.push(`  sig: ${s.sig}`);
        out.push(`by dir: ${rollup([...byFile.keys()])}`);
        out.push(
          `files (uses): ${cut(
            [...byFile]
              .sort((x, y) => y[1] - x[1])
              .map(([f, n]) => `${f} ${n}`)
              .join(", "),
            900,
          )}`,
        );
        out.push(`top callers: ${[...callers].sort((x, y) => y[1] - x[1]).slice(0, 12).map(([id, n]) => `${g.syms[id].qname}${n > 1 ? ` ×${n}` : ""}`).join(", ")}`);
        byFile.forEach((_, f) => touched.add(f));
        // indirect: callers of callers
        const seen = new Set([s.id, ...callers.keys()]);
        let frontier = [...callers.keys()];
        for (let d = 2; d <= depth && frontier.length; d++) {
          const next = [];
          for (const id of frontier) for (const r of g.callers.get(id) ?? []) if (r.from != null && !seen.has(r.from)) seen.add(r.from), next.push(r.from);
          if (!next.length) break;
          const files = [...new Set(next.map((id) => g.syms[id].file))];
          files.forEach((f) => touched.add(f));
          out.push(`hop ${d}: ${next.length} functions in ${files.length} files — by dir: ${rollup(files)}`);
          frontier = next;
        }
        if (c.length > 1) out.push(`(other symbols named ${s.name}: ${c.slice(1, 5).map((x) => `${x.qname} ${x.file}:${x.line}`).join(", ")}; pass file to pick)`);
      }
      const tests = [...touched].filter(isTest);
      const covering = rel ? Object.keys(a.files).filter((f) => isTest(f) && (g.deps.get(f) ?? new Set()).has(rel)) : [];
      const t = [...new Set([...covering, ...tests])];
      out.push(t.length ? `tests to run (${t.length}): ${cut(t.join(", "), 600)}` : "no test file depends on it (consider adding one)");
      return a.track(out.join("\n"), []);
    },
  },
  {
    name: "atlas_diff",
    description: "Map current git changes (vs HEAD or a ref) to the functions they touch, plus their dependents and tests. Use to review or summarize work without reading whole diffs.",
    inputSchema: { type: "object", properties: { base: { type: "string", description: "Git ref (default HEAD)" } } },
    run(a, { base = "HEAD" }) {
      const g = a.graph;
      if (!/^[\w./~^@{}-]+$/.test(base)) throw new Error("Invalid ref");
      let diff;
      try {
        diff = execFileSync("git", ["diff", "-U0", "--no-color", base], { cwd: a.root, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"] }).toString();
      } catch {
        throw new Error("git diff failed (not a git repo, or unknown ref).");
      }
      let untracked = [];
      try {
        untracked = execFileSync("git", ["ls-files", "-o", "--exclude-standard"], { cwd: a.root, stdio: ["ignore", "pipe", "ignore"] }).toString().split("\n").filter(Boolean);
      } catch {}
      const changed = new Map();
      let cur = null;
      for (const l of diff.split("\n")) {
        let m;
        if ((m = /^\+\+\+ b\/(.+)$/.exec(l))) cur = m[1];
        else if (/^\+\+\+ \/dev\/null/.test(l)) cur = null;
        else if (cur && (m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(l))) {
          const start = +m[1];
          const n = m[2] === undefined ? 1 : +m[2];
          const arr = changed.get(cur) ?? [];
          arr.push([start, Math.max(start, start + n - 1)]);
          changed.set(cur, arr);
        }
      }
      for (const u of untracked) if (a.files[u]) changed.set(u, [[1, a.files[u].lines]]);
      if (!changed.size) return a.track(`No changes vs ${base}.`, []);
      const out = [`${changed.size} files changed vs ${base}`];
      const touched = new Set();
      for (const [f, ranges] of changed) {
        const syms = (g.fileSyms.get(f) ?? []).filter((s) => !s.hidden && s.kind !== "section" && ranges.some(([x, y]) => s.line <= y && x <= s.end));
        const inner = syms.filter((s) => !syms.some((o) => o !== s && o.parent === s.id));
        inner.forEach((s) => touched.add(s.id));
        out.push(`  ${f}${untracked.includes(f) ? " (new)" : ""}: ${inner.length ? cut(inner.map((s) => s.qname).join(", "), 220) : "top-level/other lines"}`);
      }
      const dep = new Set();
      for (const id of touched) for (const r of g.callers.get(id) ?? []) if (!changed.has(r.file)) dep.add(r.file);
      if (dep.size) out.push(`unchanged files that use changed code (${dep.size}): ${cut([...dep].join(", "), 600)}`);
      const tests = [...new Set([...changed.keys(), ...dep].filter(isTest))];
      const covering = Object.keys(a.files).filter((f) => isTest(f) && [...(g.deps.get(f) ?? [])].some((d) => changed.has(d)));
      const t = [...new Set([...tests, ...covering])];
      if (t.length) out.push(`tests to run: ${t.join(", ")}`);
      return a.track(out.join("\n"), []);
    },
  },
  {
    name: "atlas_check",
    description:
      "Check your changes before saying you're done: references to removed/renamed symbols, call sites that no longer match a changed signature, invalid JSON, unbalanced braces, places where a similar existing feature is wired but the new one isn't, files that usually change together, and the exact tests to run. Defaults to the files changed vs HEAD.",
    inputSchema: { type: "object", properties: { files: { description: "Files to check (default: everything changed vs HEAD)", type: "array", items: { type: "string" } } } },
    run(a, { files }) {
      let list = Array.isArray(files) ? files : typeof files === "string" ? files.split(/[\s,]+/) : null;
      if (!list || !list.length) {
        const st = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: a.root }).toString();
        list = st.split("\n").map((l) => l.slice(3).trim().replace(/^.* -> /, "").replace(/^"|"$/g, "")).filter(Boolean);
      }
      list = list.map((f) => normPath(a, f) ?? f).filter((f) => fs.existsSync(path.join(a.root, f)));
      if (!list.length) return "No changed files to check.";
      const res = brain.analyzeChanges(a, list);
      const body = brain.formatCheck(res, a, list);
      const head = res.must.length || res.check.length ? `Checked ${list.length} file(s).` : `Checked ${list.length} file(s): no broken references, signature mismatches or missing wiring found.`;
      return a.track(`${head}\n${body}`.trim(), list);
    },
  },
  {
    name: "atlas_test",
    description:
      "Run this project's own test, typecheck, lint or build command and get back only what matters: failing tests, errors with file:line and the enclosing function, and the summary (passing output is dropped; the full log is saved). Use it instead of running those commands with Bash: same result, a fraction of the tokens. Pass test files to run only those, and/or a test-name filter.",
    inputSchema: {
      type: "object",
      properties: {
        what: { type: "string", enum: ["test", "typecheck", "lint", "build"], description: "Default test" },
        files: { type: "array", items: { type: "string" }, description: "Test files or directories to run (default: the whole suite)" },
        filter: { type: "string", description: "Only tests whose name matches" },
      },
    },
    run(a, args) {
      const res = runner.runCommand(a, args ?? {});
      return a.track(runner.formatRun(res), []);
    },
  },
  {
    name: "atlas_lib",
    description:
      "Look up a dependency's API in the version installed in this project (node_modules .d.ts and bundled docs, Python virtualenv sources, Go module cache), offline. Use it before writing code against a library whose API may have changed since your training: returns matching declarations with their doc comments, and doc sections.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What you need, e.g. 'cookies set options' or 'useRouter push'" },
        package: { type: "string", description: "Package name (optional if the query names it)" },
        budget: { type: "number", description: "Max tokens (default 3000)" },
      },
      required: ["query"],
    },
    run(a, args) {
      return a.track(lib.libLookup(a, args ?? {}), []);
    },
  },
  {
    name: "atlas_note",
    description:
      "Long-term project memory attached to the code graph. With text: save a decision, gotcha or convention on a file/symbol (or 'repo') so future sessions know it without re-discovering. Without text: list notes. remove: delete a note by id.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", description: "File, symbol or 'repo'" }, text: { type: "string" }, remove: { type: "number" } },
    },
    run(a, { target, text, remove }) {
      if (remove != null) {
        const before = a.notes.length;
        a.notes = a.notes.filter((n) => n.id !== +remove);
        a.saveNotes();
        return before === a.notes.length ? `No note #${remove}.` : `Removed note #${remove}.`;
      }
      if (!text) {
        const list = target ? a.notes.filter((n) => n.target === target || n.file === target || (n.target ?? "").includes(target)) : a.notes;
        return list.length ? list.map((n) => `#${n.id} ${noteLine(a, n).slice(2)}`).join("\n") : "No notes yet. Save one with atlas_note {target, text}.";
      }
      let file = null;
      let tgt = target || "repo";
      if (tgt !== "repo") {
        let rel = null;
        try {
          rel = normPath(a, tgt);
        } catch {}
        if (rel) file = tgt = rel;
        else {
          const s = resolveSymbols(a, tgt)[0];
          if (s) {
            file = s.file;
            tgt = s.qname;
          }
        }
      }
      const id = (a.notes.reduce((m, n) => Math.max(m, n.id), 0) || 0) + 1;
      a.notes.push({ id, target: tgt, file, text: cut(lineOf(String(text)), 500), at: new Date().toISOString(), hash: file ? a.files[file]?.h : null });
      a.saveNotes();
      return `Saved note #${id} on ${tgt}.`;
    },
  },
];

// ---------------------------------------------------------------------------- MCP server
const INSTRUCTIONS =
  "Atlas keeps a code graph of this repo (symbols, imports, call edges, notes) that updates incrementally. " +
  "To save tokens: start a task with atlas_context; locate code with atlas_find; read single functions with atlas_symbol and file structure with atlas_outline instead of reading whole files; " +
  "check atlas_refs/atlas_impact before changing shared code; Read full files only when you will edit them. Save durable decisions with atlas_note.";

let atlas = null;
function getAtlas() {
  if (!atlas) {
    const start = process.env.ATLAS_ROOT || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    atlas = new Atlas(findRoot(start));
  }
  atlas.refresh();
  return atlas;
}
export function callTool(name, args, a) {
  const tool = TOOLS.find((t) => t.name === name || t.name === `atlas_${name}`);
  if (!tool) throw new Error(`Unknown tool ${name}`);
  return tool.run(a ?? getAtlas(), args ?? {});
}

function serve() {
  let buf = "";
  const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const handle = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    }
    const { id, method, params } = msg;
    if (id === undefined || id === null) return;
    const ok = (result) => send({ jsonrpc: "2.0", id, result });
    try {
      if (method === "initialize")
        return ok({
          protocolVersion: params?.protocolVersion || "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "atlas", version: VERSION },
          instructions: INSTRUCTIONS,
        });
      if (method === "ping") return ok({});
      if (method === "tools/list")
        return ok({ tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.name !== "atlas_note", openWorldHint: false } })) });
      if (method === "resources/list") return ok({ resources: [] });
      if (method === "prompts/list") return ok({ prompts: [] });
      if (method === "tools/call") {
        let text;
        try {
          text = callTool(params?.name, params?.arguments);
        } catch (e) {
          return ok({ content: [{ type: "text", text: `atlas: ${e.message}` }], isError: true });
        }
        return ok({ content: [{ type: "text", text }] });
      }
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (e) {
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: e.message } });
    }
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) handle(line);
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

// ---------------------------------------------------------------------------- hooks
function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}
const RULES = `Working rules (save tokens, stay consistent):
- Code questions: use atlas tools before grep/find/Read. atlas_context "<task>" first (one call ≈ many searches); atlas_find for definitions, atlas_refs for call sites, atlas_impact for blast radius (counts by file/dir), atlas_symbol for one function. Use grep only for raw text (strings, messages, config).
- Read a whole file only when you will edit it; otherwise atlas_outline then Read with offset/limit.
- Don't re-read what is already in context. Batch independent tool calls. Stop exploring once you can act.
- Adding something like an existing feature (action, route, command, field)? atlas_refs on the existing one lists every place it is wired (registry, types, shortcuts, UI, i18n) in one call.
- Reuse before writing: atlas_find for an existing helper first. Make the smallest change that works; no speculative abstractions.
- Edit, don't rewrite: never echo whole files or unchanged code back. Keep replies short: what changed, why, how to verify.
- Each prompt may come with an [atlas] briefing: start from it instead of searching again.
- Run tests/typecheck/lint with atlas_test (condensed output, full log kept), not Bash. Before changing shared code run atlas_impact; run only the tests it lists. Before saying you're done, run atlas_check. Using a library API you are not sure about in this version? atlas_lib reads the installed version. Save durable decisions/gotchas with atlas_note.`;

const TERSE = `Terse mode (ATLAS_TERSE=on): answer in as few words as carry the meaning. No preamble, no recap of the question, no closing summary or offers. Lists over paragraphs; fragments are fine. Code: only the changed lines with file:line. Explanations only when asked or when something is risky.`;

function sessionStart() {
  const input = readStdin();
  if (process.env.ATLAS_SESSION === "off") return;
  const root = findRoot(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const files = listFiles(root);
  if (files.length < 3) return; // not a code project
  const a = new Atlas(root);
  a.refresh(true, 25_000);
  const g = a.graph;
  const n = Object.keys(a.files).length;
  const nsym = g.syms.filter((s) => !s.hidden && s.kind !== "section").length;
  const key = Object.keys(a.files)
    .filter((f) => a.files[f].lang !== "md" && !isTest(f))
    .sort((x, y) => g.rank.get(y) - g.rank.get(x))
    .slice(0, 8);
  const out = [
    `[atlas] Code graph of ${path.basename(root)}: ${fmtN(n)} files, ${fmtN(nsym)} symbols${a.partial ? " (still indexing; tools finish it on first call)" : ""}. Key files: ${key.join(", ")}.`,
  ];
  const conv = brain.conventionsLine(a);
  if (conv) out.push(`Project: ${conv}.`);
  if (a.notes.length) out.push(`Project notes from earlier sessions:`, ...a.notes.slice(-12).map((x) => noteLine(a, x)));
  const recent = memory.recentJournal(a, 3);
  if (recent.length) out.push("Recent sessions:", ...recent);
  if (process.env.ATLAS_RULES !== "off") out.push(RULES);
  if (/^(on|1|true)$/i.test(process.env.ATLAS_TERSE ?? "")) out.push(TERSE);
  if (input.source === "compact") {
    try {
      out.push(fs.readFileSync(memory.handoffFile(a, input.session_id), "utf8"));
    } catch {}
  }
  process.stdout.write(out.join("\n") + "\n");
}

/** PreToolUse(Read): the first time Claude reads a large code file whole, suggest the outline instead. A retry goes through. */
function readGuard() {
  const input = readStdin();
  if (process.env.ATLAS_READ_GUARD === "off") return;
  const ti = input.tool_input ?? {};
  const fp = ti.file_path;
  if (!fp || ti.offset != null || ti.limit != null) return;
  if (!EXT[ext(fp)] || EXT[ext(fp)] === "md") return;
  let st;
  try {
    st = fs.statSync(fp);
  } catch {
    return;
  }
  const limitLines = +(process.env.ATLAS_READ_GUARD_LINES || 600);
  if (st.size < limitLines * 30) return;
  let src;
  try {
    src = fs.readFileSync(fp, "utf8");
  } catch {
    return;
  }
  const lines = src.split("\n").length;
  if (lines < limitLines) return;
  const stateFile = path.join(os.tmpdir(), `atlas-guard-${String(input.session_id || "x").replace(/[^\w-]/g, "")}.json`);
  let seen = [];
  try {
    seen = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {}
  if (seen.includes(fp)) return;
  seen.push(fp);
  try {
    fs.writeFileSync(stateFile, JSON.stringify(seen));
  } catch {}
  const rel = path.relative(findRoot(input.cwd || path.dirname(fp)), fp);
  const reason =
    `[atlas] ${rel} is ${fmtN(lines)} lines (~${fmtN(tok(src))} tokens). Cheaper: atlas_outline "${rel}" for its structure, ` +
    `then atlas_symbol <name> or Read with offset/limit for just the part you need. If you really need the whole file (e.g. a large edit), call Read again — it will be allowed.`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
}

// ---------------------------------------------------------------------------- main
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  const [cmd, json] = process.argv.slice(2);
  if (!cmd || cmd === "serve") serve();
  else if (cmd === "session-start") sessionStart();
  else if (cmd === "read-guard") readGuard();
  else if (cmd === "brief") brain.hookBrief();
  else if (cmd === "post-edit") brain.hookPostEdit();
  else if (cmd === "stop-check") brain.hookStop();
  else if (cmd === "pre-compact") brain.hookPreCompact();
  else if (cmd === "subagent") brain.hookSubagent();
  else if (cmd === "session-end") brain.hookSessionEnd();
  else if (cmd === "--version") console.log(VERSION);
  else {
    try {
      const PRIMARY = { map: "path", context: "task", find: "query", outline: "file", symbol: "name", refs: "name", impact: "target", diff: "base", note: "target", check: "files", test: "what", lib: "query" };
      const key = PRIMARY[cmd.replace(/^atlas_/, "")] ?? "query";
      const args = json ? (json.trim().startsWith("{") ? JSON.parse(json) : { [key]: json }) : {};
      const t0 = Date.now();
      const text = callTool(cmd, args);
      process.stdout.write(text + "\n");
      if (process.env.ATLAS_DEBUG) process.stderr.write(`(${Date.now() - t0} ms, ~${tok(text)} tokens)\n`);
    } catch (e) {
      process.stderr.write(`atlas: ${e.message}\n`);
      process.exit(1);
    }
  }
}
