// node --test plugins/atlas/server
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { parseFile, strip, splitIdent, buildGraph } from "./atlas.mjs";

const names = (r) => r.syms.map((s) => `${s[1]}:${s[0]}`);
const ATLAS = new URL("./atlas.mjs", import.meta.url).pathname;

test("strip blanks comments, strings and regex literals but keeps lines", () => {
  const src = 'const a = "x { y"; // } comment\nconst r = /\\/\\/{/.test(s); /* { */ const b = `t ${1}`;';
  const out = strip(src, "ts");
  assert.equal(out.split("\n").length, 2);
  assert.ok(!out.includes("comment"));
  assert.equal((out.match(/[{}]/g) ?? []).length, 0);
  assert.ok(out.includes("const b"));
});

test("TypeScript: functions, arrow functions, classes, methods, types", () => {
  const src = `
import { x } from "./x";
import {
  y,
} from "@/lib/y";
export async function load(id: string) {
  return x(id);
}
export const save = async (v: number) => {
  return y(v);
};
export class Store<T> {
  private items: T[] = [];
  get<K extends Record<string, Array<number>>>(key: K): T {
    return this.items[0];
  }
  handle = (e: Event) => {};
}
export type Id = string;
interface Opts { a: number }
const re = /\\/\\//g;
function after() {}
`;
  const r = parseFile("src/a.ts", src);
  assert.deepEqual(names(r), ["function:load", "function:save", "class:Store", "method:get", "method:handle", "type:Id", "interface:Opts", "const:re", "function:after"]);
  assert.deepEqual(r.imps, ["./x", "@/lib/y"]);
  const store = r.syms.find((s) => s[0] === "Store");
  assert.equal(store[3] - store[2], 6); // class spans its body
});

test("Python: classes, methods, nested defs skipped, imports", () => {
  const src = `from .helpers import url_for, redirect
import os

class App:
    """The app."""
    def route(self, rule):
        def decorator(f):
            return f
        return decorator

def run(app):
    return app
`;
  const r = parseFile("pkg/app.py", src);
  assert.deepEqual(names(r), ["class:App", "method:route", "function:run"]);
  assert.ok(r.imps.includes(".helpers.url_for"));
  assert.equal(r.syms[0][5], "The app.");
});

test("Go: receivers become Type.method", () => {
  const src = `package gin
import (
  "net/http"
)
type Context struct {
  Keys map[string]any
}
func (c *Context) JSON(code int, obj any) {
  c.Render(code, nil)
}
func New() *Engine { return nil }
`;
  const r = parseFile("context.go", src);
  assert.deepEqual(names(r), ["struct:Context", "method:JSON", "function:New"]);
  assert.equal(r.syms[1][8], "Context");
});

test("Rust: impl methods, traits, mod declarations", () => {
  const src = `mod net;
use crate::net::Conn;
pub struct Server { port: u16 }
impl Server {
    pub fn new(port: u16) -> Self { Server { port } }
    fn run(&self) { let c = 'a'; }
}
pub trait Handler { fn handle(&self); }
`;
  const r = parseFile("src/lib.rs", src);
  assert.ok(names(r).includes("struct:Server"));
  assert.ok(names(r).includes("method:new"));
  assert.ok(names(r).includes("method:run"));
  assert.ok(names(r).includes("trait:Handler"));
  assert.deepEqual(r.imps, ["mod:net", "crate::net::Conn"]);
});

test("Java and C#: classes and typed methods, not calls", () => {
  const java = `package a;
public class UserService {
  private final Repo repo;
  public User find(long id) {
    return repo.load(id);
  }
}`;
  assert.deepEqual(names(parseFile("UserService.java", java)), ["class:UserService", "method:find"]);
  const cs = `namespace App {
  public class Api {
    public async Task<int> Get(int id)
    {
      return await Load(id);
    }
  }
}`;
  assert.ok(names(parseFile("Api.cs", cs)).includes("method:Get"));
});

test("splitIdent handles camelCase, acronyms and snake_case", () => {
  assert.deepEqual(splitIdent("openFixPRNow_fast"), ["open", "fix", "pr", "now", "fast"]);
});

test("graph: imports, member calls and callers", () => {
  const files = {
    "src/lib/rate.ts": parseFile("src/lib/rate.ts", "export function rateLimit(k: string) { return k; }\n"),
    "src/store.ts": parseFile("src/store.ts", "export class Scene {\n  mutate(x: number) {\n    return x;\n  }\n}\nexport function mutate(x: number) { return x; }\n"),
    "src/api.ts": parseFile(
      "src/api.ts",
      'import { rateLimit } from "./lib/rate";\nimport { Scene, mutate } from "./store";\nexport function post(s: Scene) {\n  rateLimit("a");\n  s.mutate(1);\n  mutate(2);\n}\n',
    ),
  };
  for (const f of Object.values(files)) Object.assign(f, { m: 0, s: 0, h: "" });
  const g = buildGraph("/nonexistent", files);
  const by = (n, kind) => g.syms.find((s) => s.name === n && (!kind || s.kind === kind));
  const callersOf = (s) => (g.callers.get(s.id) ?? []).filter((r) => r.from != null).map((r) => g.syms[r.from].name);
  assert.deepEqual(callersOf(by("rateLimit")), ["post"]);
  assert.deepEqual(callersOf(by("mutate", "method")), ["post"]);
  assert.deepEqual(callersOf(by("mutate", "function")), ["post"]);
  assert.equal((g.callers.get(by("mutate", "method").id) ?? []).length, 1);
  assert.ok(g.deps.get("src/api.ts").has("src/lib/rate.ts"));
});

test("CLI and MCP server work on a temp repo", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atlas-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src/math.ts"), "/** Adds numbers. */\nexport function add(a: number, b: number) {\n  return a + b;\n}\n");
  fs.writeFileSync(path.join(dir, "src/main.ts"), 'import { add } from "./math";\nexport function main() {\n  return add(1, 2);\n}\n');
  const out = execFileSync("node", [ATLAS, "symbol", "add"], { cwd: dir }).toString();
  assert.match(out, /function add — src\/math\.ts:2-4/);
  assert.match(out, /used by \(1\): main/);
  assert.ok(fs.readFileSync(path.join(dir, ".atlas/.gitignore"), "utf8").includes("*"));

  const proc = spawn("node", [ATLAS], { cwd: dir });
  const replies = [];
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      replies.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const send = (o) => proc.stdin.write(JSON.stringify(o) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "atlas_context", arguments: { task: "add numbers" } } });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "atlas_symbol", arguments: { name: "nope" } } });
  await new Promise((r) => setTimeout(r, 1500));
  proc.kill();
  const byId = Object.fromEntries(replies.map((r) => [r.id, r]));
  assert.equal(byId[1].result.serverInfo.name, "atlas");
  assert.ok(byId[2].result.tools.length >= 9);
  assert.match(byId[3].result.content[0].text, /export function add/);
  assert.equal(byId[4].result.isError, true);
  fs.rmSync(dir, { recursive: true, force: true });
});
