// Atlas brain: understands a prompt (any language, vague or precise, stack traces, error messages),
// ranks the code it is about, writes a briefing for the agent before its first turn, knows the
// project's conventions and change history, and checks edits for broken or incomplete changes.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import * as A from "./atlas.mjs";
import * as M from "./memory.mjs";
import { dependencies } from "./lib.mjs";
import { scanSecurity } from "./security.mjs";

export const norm = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");

function git(a, args, timeout = 8000) {
  try {
    return execFileSync("git", args, { cwd: a.root, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "ignore"], timeout }).toString();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------- vocabulary
/** Truncation stemming: validate/validation/validator -> "valida". Cheap and good enough for retrieval. */
export function key(w) {
  w = w.toLowerCase();
  if (w.length >= 7) return w.slice(0, 6);
  if (w.length > 4 && w.endsWith("ies")) return w.slice(0, -3) + "y";
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}
const keys = (s) => A.splitIdent(norm(s)).filter((t) => t.length >= 2).map(key);

const STOP_WORDS = new Set(
  (
    // English
    "the a an and or for with that this from into when then what where which how why does did doing done should would could will can cannot cant " +
    "is are was were be been being has have had not but our your their its also just like want need some only more most very it i we you they me my " +
    "please pls thanks thank ok okay yes no yeah sure hi hello hey so too now here there all any each every about after before again still " +
    "make makes making use using used get got let lets look looks see seems seem work works working thing things stuff something anything way " +
    "code file files function functions app project repo bug issue problem wrong right good bad new old add fix change update implement create " +
    "investigate check help find show tell explain understand improve better instead other same also really maybe might must able " +
    // Portuguese (accents stripped)
    "o a os as um uma uns umas de do da dos das no na nos nas em por para pra pro com sem sobre que qual quais quando onde como porque porquê " +
    "e ou mas nao sim ja ainda tambem so muito muita pouco mais menos esse essa esses essas este esta isso isto aquele aquela ele ela eles elas " +
    "eu voce voces nos meu minha seu sua deles dela dele algum alguns alguma algumas todo toda todos todas cada outro outra " +
    "ser estar esta estao estava foi sao era tem ter tinha ha fazer faz feito fica ficou ficar vai vou ir pode podem posso deve devia " +
    "quero queria preciso precisa coisa coisas aqui ali la agora depois antes entao tipo bem mal certo errado novo nova " +
    "codigo arquivo projeto app problema investiga investigar verifique veja ver olha olhar explica explicar melhorar melhora " +
    "obrigado obrigada valeu beleza otimo otima legal show top blz vlw por favor pfv ok certo massa " +
    // meta / workflow words that are not about the code
    "commit commita commitar push pull merge rebase pr deploy continue continua continuar segue seguir proceed go next done finish " +
    "terminal command run rodar roda executa executar " +
    "anything else related recently recent best together bring tudo nessa nesse dessa desse ordem plano sugeriu sugerido sugestao ideia ideias"
  ).split(/\s+/),
);
const META_ONLY = /^(?:\W|\d)*$/;

/** Portuguese stems -> English code vocabulary. Matched by prefix, so all inflections work. */
const PT = Object.entries({
  entr: "login signin auth", logar: "login signin auth", login: "login auth", autentic: "auth authenticate login", sair: "logout signout",
  senha: "password", usuari: "user", conta: "account user", cadastr: "signup register", registr: "register signup", sess: "session",
  expir: "expire expiry ttl", cedo: "early", lent: "slow performance cache", devagar: "slow performance", rapid: "fast performance",
  erro: "error", falh: "fail error", quebr: "broken error", consert: "fix", corrig: "fix", arrum: "fix", trav: "crash hang lock panic",
  pagament: "payment billing checkout", pagar: "pay payment billing", preco: "price pricing", plano: "plan subscription", assinatur: "subscription",
  fatur: "invoice billing", cobranc: "billing charge", email: "email mail", "e-mail": "email mail", envi: "send", cheg: "deliver receive send",
  notific: "notification notify", alert: "alert", banco: "database db", dado: "data", tabel: "table schema", migrac: "migration",
  arquiv: "file", estatic: "static asset", pasta: "folder directory", imag: "image", colar: "paste clipboard", col: "paste clipboard",
  copi: "copy clipboard", desfaz: "undo history", refaz: "redo history", historic: "history", atalh: "shortcut keyboard hotkey", tecl: "keyboard key",
  alinh: "align", esquerd: "left", direit: "right", cima: "top up", baix: "bottom down download", botao: "button", botoes: "button",
  pagina: "page", tela: "screen view page", formulari: "form", campo: "field input", list: "list", busc: "search find query",
  pesquis: "search query", procur: "search find", filtr: "filter", orden: "sort order", export: "export", import: "import", salv: "save persist",
  carreg: "load", apag: "delete remove", delet: "delete", exclu: "delete remove", remov: "remove delete", cri: "create", adicion: "add",
  edit: "edit update", atualiz: "update refresh", mud: "change update", alter: "change update", comand: "command cli", configur: "config settings",
  permiss: "permission role authorize", acess: "access permission", verific: "verify verification check", valid: "validate validation",
  dominio: "domain", rota: "route router", requisic: "request", respost: "response", cabecalh: "header", recuper: "recover recovery",
  segur: "security", chave: "key secret", token: "token", criptograf: "encrypt crypto", agend: "schedule cron", diari: "daily cron schedule",
  tarefa: "task job", fila: "queue", test: "test", traduc: "translate i18n locale", traduz: "translate i18n locale", idioma: "language locale i18n",
  tema: "theme", escur: "dark", clar: "light", fundo: "background", cor: "color", cores: "color", tamanh: "size", mostr: "show render display",
  exib: "show render display", escond: "hide", bibliotec: "library", element: "element", mov: "move drag", arrast: "drag", selec: "select selection",
  grup: "group", pedid: "order", carrinh: "cart", produt: "product", estoq: "stock inventory", client: "customer client", relatori: "report",
  grafic: "chart graph", painel: "dashboard panel", baix: "download", vincul: "link connect", conect: "connect", instal: "install",
  estado: "state", repositori: "repository repo", pontua: "score", nota: "score note", varredur: "scan", escane: "scan", expost: "exposed leak",
  vaz: "leak", monitor: "monitor", agendad: "schedule cron", limit: "limit rate", taxa: "rate", api: "api", chav: "key", modelo: "model template",
  templat: "template", serializ: "serialize json", json: "json", ordem: "order sort", data: "date", hora: "time", fuso: "timezone",
  moed: "currency", log: "log logger", registro: "log record", middleware: "middleware", consult: "query", indice: "index", cache: "cache",
  upload: "upload", anex: "attachment upload", nuvem: "cloud storage", armazen: "storage store", sincroniz: "sync", websocket: "websocket socket",
  tempo: "time timeout", espera: "wait timeout", tentativ: "retry attempt", repet: "repeat repeated retry", paginac: "pagination page",
  barra: "slash trailing", limp: "clean clear", perd: "lose lost missing drop", final: "trailing end", vazi: "empty", nulo: "null nil",
  indefinid: "undefined", duplic: "duplicate", valor: "value", parametr: "param parameter", errad: "wrong", ignor: "ignore",
  variav: "variable", ambient: "env environment", porta: "port", servidor: "server", conex: "connection connect", corpo: "body",
  redirecion: "redirect", caminho: "path", codific: "encode", decodific: "decode", formato: "format", mensag: "message", texto: "text",
  numer: "number", inteir: "int integer", mapa: "map", objet: "object", metod: "method", funca: "function", funcoe: "function",
  retorn: "return", inicializ: "init initialize", inici: "start init", reinici: "restart", deslig: "shutdown close", fech: "close",
  abrir: "open", abre: "open", leitur: "read", escrev: "write", escrit: "write", grav: "write save record", receb: "receive",
  memori: "memory", concorr: "concurrent race", paralel: "parallel", bloque: "block lock deny", permit: "allow permit", proib: "deny forbidden",
  negad: "denied forbidden", autoriz: "authorize authorization", renderiz: "render", component: "component", estil: "style css",
  animac: "animation", rolag: "scroll", clic: "click", toque: "touch", celular: "mobile responsive", responsiv: "responsive",
  fonte: "font source", ordenad: "sorted order", chave: "key", cabecalho: "header", consulta: "query", url: "url", rota: "route",
  maiuscul: "upper case", minuscul: "lower case", espac: "space whitespace", quebra: "break", linha: "line", coluna: "column",
  agrup: "group", soma: "sum total", total: "total", media: "average", contag: "count", contad: "counter count", aleatori: "random",
  unic: "unique", primeir: "first", ultim: "last", proxim: "next", anterior: "previous prev", padrao: "default pattern",
  opcional: "optional", obrigatori: "required", requerid: "required", vencid: "expired", antig: "old legacy", depreci: "deprecated",
}).sort((x, y) => y[0].length - x[0].length);

/** English concept groups: a match on one word also lightly matches the others. */
const CONCEPTS = [
  "login signin auth authenticate authentication session credential",
  "logout signout",
  "signup register registration onboard",
  "email mail smtp mailer send resend",
  "payment billing checkout stripe subscription invoice charge plan price pricing",
  "delete remove destroy erase",
  "slow performance perf latency cache speed",
  "error exception fail failure throw panic crash fatal",
  "config settings configuration options env environment",
  "permission role access authorize authorization policy guard",
  "user account member profile",
  "database db schema table migration model query sql orm",
  "test spec fixture",
  "style css theme color dark light",
  "route router endpoint handler url path controller",
  "log logger logging",
  "undo redo history",
  "shortcut hotkey keybinding keyboard",
  "schedule cron job daily interval timer",
  "hash digest sha",
  "encrypt decrypt crypto cipher",
  "i18n translate translation locale language",
  "upload attachment multipart",
  "search find filter query",
  "cli command",
  "validate validation validator verify check",
  "static asset public",
  "template render view",
  "json serialize encode decode marshal",
  "notification alert notify",
  "webhook callback hook",
  "clipboard paste copy",
  "export download png svg",
  "image picture png svg",
  "score grade rating",
  "scan scanner check",
  "recover recovery panic",
  "bind binding",
  "redirect location",
  "cookie session",
  "token jwt bearer oauth",
  "retry backoff attempt",
  "websocket socket realtime",
  "pagination page cursor offset",
].map((g) => g.split(" "));
const CONCEPT_OF = new Map();
for (const g of CONCEPTS) for (const w of g) CONCEPT_OF.set(key(w), [...(CONCEPT_OF.get(key(w)) ?? []), ...g.map(key)]);

// ---------------------------------------------------------------------------- prompt understanding
function frameFiles(a, raw) {
  const out = [];
  const add = (p, line, fn) => {
    const rel = suffixFile(a, p);
    if (rel && !out.some((o) => o.file === rel && o.line === line)) out.push({ file: rel, line: +line || 0, fn: fn || null });
  };
  let m;
  const py = /File "([^"]+)", line (\d+)(?:, in ([\w<>]+))?/g;
  while ((m = py.exec(raw))) add(m[1], m[2], m[3]);
  const js = /\bat\s+(?:async\s+)?(?:([\w$.<>[\] ]+?)\s+)?\(?((?:file:\/\/)?(?:[A-Za-z]:)?[^\s():]+\.[a-zA-Z]{1,5}):(\d+)(?::\d+)?\)?/g;
  while ((m = js.exec(raw))) add(m[2].replace(/^file:\/\//, ""), m[3], m[1]?.split(".").pop());
  const gen = /([\w@./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|swift|c|cc|cpp|h|vue|svelte)):(\d+)/g;
  while ((m = gen.exec(raw))) add(m[1], m[2]);
  return out;
}
/** Maps an absolute/foreign path (site-packages/flask/app.py, /app/src/x.ts) to an indexed file. */
function suffixFile(a, p) {
  const segs = p.replace(/\\/g, "/").split("/").filter(Boolean);
  for (let k = Math.min(5, segs.length); k >= 1; k--) {
    const suf = segs.slice(-k).join("/");
    const hits = Object.keys(a.files).filter((f) => f === suf || f.endsWith("/" + suf));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1 && k === 1) return null;
    if (hits.length > 1) continue;
  }
  return null;
}

export function understand(a, prompt) {
  const raw = String(prompt ?? "").slice(0, 6000);
  const text = norm(raw);
  const g = a.graph;
  const frames = frameFiles(a, raw);
  // quoted strings and error messages
  const strings = new Set();
  let m;
  const q = /["'`“”‘’]([^"'`“”‘’\n]{6,140})["'`“”‘’]/g;
  while ((m = q.exec(raw))) if (/[a-z]/i.test(m[1]) && m[1].trim().split(/\s+/).length >= 2) strings.add(m[1].trim());
  const em = /(?:^|\n)\s*(?:[\w.]*(?:Error|Exception)|panic|fatal|FATAL|ERROR)[:!]\s*([^\n]{8,140})/g;
  while ((m = em.exec(raw))) strings.add(m[1].trim().replace(/[.\s]+$/, ""));
  // identifiers that look like code: camelCase, snake_case, dotted, backticked, or an existing symbol written with ()
  const ids = new Set();
  const idRe = /`([^`]+)`|([A-Za-z_$][\w$]*(?:(?:\.|::|->)[A-Za-z_$][\w$]*)*)(\(\))?/g;
  while ((m = idRe.exec(raw))) {
    const tok = m[1] ?? m[2];
    for (const part of tok.split(/\.|::|->|[^\w$]/).filter(Boolean)) {
      const codey = m[1] || m[3] || /[a-z][A-Z]|_|\d|^[A-Z][a-z]+[A-Z]/.test(part) || tok.includes(".");
      if (codey && part.length >= 3 && g.byName.has(part)) ids.add(part);
    }
  }
  // words -> weighted keys
  const terms = new Map();
  const put = (k, w) => {
    if (k.length < 2) return;
    if ((terms.get(k) ?? 0) < w) terms.set(k, w);
  };
  const words = text.toLowerCase().split(/[^a-z0-9_$.-]+/).flatMap((w) => w.split(/[.-]/)).filter(Boolean);
  const content = [];
  for (const w of words) {
    if (STOP_WORDS.has(w) || /^\d+$/.test(w) || w.length < 2) continue;
    const pt = w.length >= 3 ? PT.find(([s]) => w.startsWith(s) && w.length - s.length <= 7) : null;
    if (pt) {
      content.push(w);
      if (a.vocab?.has(key(w))) put(key(w), 1); // the repo itself uses this word (pt identifiers, i18n)
      for (const en of pt[1].split(" ")) if (!STOP_WORDS.has(en)) put(key(en), 1);
      continue;
    }
    const sub = A.splitIdent(w.replace(/[$]/g, "")).filter((t) => !STOP_WORDS.has(t) && t.length >= 2);
    for (const t of sub) {
      content.push(t);
      put(key(t), 1);
    }
  }
  for (const id of ids) for (const t of A.splitIdent(id)) put(key(t), 1);
  // failure words say "something is wrong", not where: keep them weak
  for (const k of ["error", "fail", "broken", "crash", "test", "bug", "fix", "wrong", "problem", "issue"].map(key)) if (terms.has(k) && !ids.size) terms.set(k, Math.min(terms.get(k), 0.3));
  // concept expansion (weaker)
  for (const [k, w] of [...terms]) if (w >= 1) for (const c of CONCEPT_OF.get(k) ?? []) put(c, 0.4);
  // drop keys the repo never uses, except via prefix (typos, partial words)
  if (a.vocab) {
    for (const [k, w] of [...terms]) {
      if (a.vocab.has(k)) continue;
      terms.delete(k);
      if (w >= 1 && k.length >= 5) for (const v of a.vocabByPrefix?.get(k.slice(0, 5)) ?? []) put(v, 0.6);
    }
  }
  const lower = text.toLowerCase();
  return {
    raw,
    terms,
    ids,
    frames,
    strings: [...strings].slice(0, 4),
    content,
    testIntent: /\b(tests?|testes?|spec|specs|testing|testar|unit test|coverage|cobertura)\b/.test(lower),
    docIntent: /\b(docs?|documenta\w*|readme|guide|guia)\b/.test(lower),
    addIntent: /\b(add|adding|create|new|implement\w*|support|adicion\w*|cria\w*|criar|novo|nova|novos|novas|implementa\w*|suport\w*|incluir|inclua)\b/.test(lower),
    // "sim, implementa tudo", "pode seguir com o plano", "go ahead": refers to the conversation, not to code
    followUp: /^\s*(sim|yes|yep|ok|okay|pode|podes|go ahead|continue|continua|segue|siga|manda|bora|faz|faca|do it|proceed|perfeito|otimo|beleza|certo|isso|exato|implementa tudo|implement (it|all|everything)|let'?s do it)\b/.test(lower),
    // questions about ideas, tools or the world rather than this code
    metaQuestion: /\b(anything else|something else|what (do|would) you (think|suggest|recommend)|what if we|any (other )?ideas?|brainstorm|best (ai|tools?|plugins?|practices?|libraries)|doing recently|these days|nowadays|trends?|o que (voce|vc) acha|alguma (outra )?ideia|mais alguma coisa|o que mais|ultimamente|hoje em dia|tendencias?|melhores (plugins?|ferramentas?|praticas?))\b/.test(lower),
    recentIntent: /\b(my|last|latest|recent|just) (change|changes|commit|edit|edits)\b|\bi (just )?(broke|changed)\b|\b(ultima|minha|minhas|ultimas) (mudanca|mudancas|alteracao|alteracoes|edicao|commit)\b|\bquebrei\b|\bo que (eu )?mudei\b|\bdepois que (eu )?(mudei|alterei)\b/.test(lower),
    fixIntent: /\b(fix|bug|broken|error|erro|fails?|failing|crash|consert\w*|corrig\w*|arrum\w*|quebr\w*|falh\w*|nao funciona|doesn'?t work|not working)\b/.test(lower),
  };
}

// ---------------------------------------------------------------------------- ranking
function ensureIndex(a) {
  const g = a.graph;
  if (g.rankIx) return g.rankIx;
  const live = g.syms.filter((s) => !s.hidden);
  const fields = new Map();
  const df = new Map();
  const vocab = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  // body words: identifiers used inside each symbol
  const body = new Map();
  for (const [rel, f] of Object.entries(a.files)) {
    if (f.lang === "md") continue;
    const list = (g.fileSyms.get(rel) ?? []).filter((s) => !s.hidden && s.kind !== "section" && s.end > s.line);
    if (!list.length) continue;
    for (const [id, lines] of Object.entries(f.ids)) {
      const ks = keys(id.replace(/^\./, ""));
      for (const line of lines.slice(0, 8)) {
        let best = null;
        for (const s of list) if (s.line <= line && line <= s.end && (!best || s.end - s.line < best.end - best.line)) best = s;
        if (!best) continue;
        const set = body.get(best.id) ?? new Set();
        if (set.size < 160) for (const k of ks) set.add(k);
        body.set(best.id, set);
      }
    }
  }
  for (const s of live) {
    const name = new Set(keys(s.name));
    const segs = s.file.replace(/\.[^.]+$/, "").split("/");
    const p = new Set(keys(segs.slice(-3).join(" ")));
    const base = new Set(keys(segs[segs.length - 1]));
    const doc = new Set(keys(`${s.doc} ${s.sig} ${s.parentName ?? ""}`));
    const b = body.get(s.id) ?? new Set();
    fields.set(s.id, { name, p, base, doc, body: b });
    for (const k of new Set([...name, ...p, ...doc])) bump(df, k);
    for (const k of new Set([...name, ...p, ...doc, ...b])) bump(vocab, k);
  }
  for (const f of Object.keys(a.files)) for (const k of keys(f.replace(/\.[^.]+$/, ""))) bump(vocab, k);
  a.vocab = vocab;
  a.vocabByPrefix = new Map();
  for (const k of vocab.keys()) if (k.length >= 5) a.vocabByPrefix.set(k.slice(0, 5), [...(a.vocabByPrefix.get(k.slice(0, 5)) ?? []), k]);
  g.rankIx = { live, fields, df, N: live.length };
  return g.rankIx;
}

/** Ranks files and symbols for a free-form prompt. Returns abstain=true when nothing is clearly about this repo. */
export function rankForPrompt(a, prompt, { maxFiles = 8 } = {}) {
  const g = a.graph;
  const ix = ensureIndex(a);
  const u = understand(a, prompt);
  const idf = (k) => Math.log(1 + ix.N / (1 + (ix.df.get(k) ?? 0)));
  const primary = [...u.terms].filter(([, w]) => w >= 1).map(([k]) => k);
  const symScore = new Map();
  const why = new Map();
  for (const s of ix.live) {
    const f = ix.fields.get(s.id);
    let sc = 0;
    let hit = 0;
    for (const [k, w] of u.terms) {
      const v = (f.name.has(k) ? 3 : 0) + (f.p.has(k) ? 1.3 : 0) + (f.doc.has(k) ? 1 : 0) + (f.body.has(k) ? 0.45 : 0);
      if (!v) continue;
      sc += v * w * idf(k);
      if (w >= 1 && (f.name.has(k) || f.doc.has(k) || f.p.has(k))) hit++;
    }
    if (!sc && !u.ids.has(s.name)) continue;
    if (hit > 1) sc *= 1 + 0.45 * (hit - 1);
    if (u.ids.has(s.name)) sc += 40;
    sc *= A.KIND_W[s.kind] ?? 0.7;
    sc += 0.3 * Math.log1p(g.callers.get(s.id)?.length ?? 0);
    symScore.set(s.id, sc);
  }
  // stack frames and error strings pin exact places
  const pinned = new Map();
  u.frames.forEach((fr, i) => {
    const w = Math.max(20, 70 - i * 12);
    pinned.set(fr.file, (pinned.get(fr.file) ?? 0) + w);
    const s = fr.line ? g.enclosing(fr.file, fr.line) : null;
    const byFn = fr.fn ? (g.fileSyms.get(fr.file) ?? []).find((x) => x.name === fr.fn) : null;
    for (const t of [s, byFn]) if (t) symScore.set(t.id, (symScore.get(t.id) ?? 0) + w), why.set(t.id, `stack frame ${fr.file}:${fr.line}`);
  });
  const stringHits = [];
  for (const str of u.strings) {
    const out = git(a, ["grep", "-n", "-F", "-I", "--max-count=3", str.slice(0, 80), "--", ...Object.keys(A.EXT).map((e) => `*.${e}`)]);
    for (const l of (out ?? "").split("\n").filter(Boolean).slice(0, 6)) {
      const mm = /^([^:]+):(\d+):/.exec(l);
      if (!mm || !a.files[mm[1]]) continue;
      stringHits.push({ file: mm[1], line: +mm[2], text: str });
      pinned.set(mm[1], (pinned.get(mm[1]) ?? 0) + (A.isTest(mm[1]) ? 10 : 60));
      const s = g.enclosing(mm[1], +mm[2]);
      if (s) symScore.set(s.id, (symScore.get(s.id) ?? 0) + 50), why.set(s.id, `contains "${A.cut(str, 50)}"`);
    }
  }
  // spread a little along call edges
  const seeds = [...symScore].sort((x, y) => y[1] - x[1]).slice(0, 12);
  for (const [id, sc] of seeds) {
    for (const c of g.callees.get(id) ?? []) symScore.set(c, (symScore.get(c) ?? 0) + sc * 0.15);
  }
  const recent = recentFiles(a);
  // aggregate per file: best symbol dominates, many weak matches don't
  const perFile = new Map();
  for (const [id, sc] of symScore) {
    const s = g.syms[id];
    (perFile.get(s.file) ?? perFile.set(s.file, []).get(s.file)).push(sc);
  }
  // coverage: a file that touches every concept of the prompt beats one that repeats a single concept
  const covered = new Map();
  const totalIdf = primary.reduce((t, k) => t + idf(k), 0) || 1;
  for (const id of symScore.keys()) {
    const s = g.syms[id];
    const f = ix.fields.get(id);
    if (!f) continue;
    const set = covered.get(s.file) ?? covered.set(s.file, new Set()).get(s.file);
    for (const k of primary) if (f.name.has(k) || f.doc.has(k) || f.body.has(k) || f.p.has(k)) set.add(k);
  }
  const fileScore = new Map();
  for (const [f, arr] of perFile) {
    arr.sort((x, y) => y - x);
    const sc = arr[0] + 0.5 * (arr[1] ?? 0) + 0.25 * (arr[2] ?? 0);
    const cov = primary.length > 1 ? [...(covered.get(f) ?? [])].reduce((t, k) => t + idf(k), 0) / totalIdf : 1;
    fileScore.set(f, sc * (0.35 + 0.65 * cov));
  }
  for (const f of Object.keys(a.files)) {
    const base = new Set(keys(f.split("/").pop().replace(/\.[^.]+$/, "")));
    const dir = new Set(keys(A.dirOf(f).split("/").slice(-2).join(" ")));
    let bonus = 0;
    for (const k of primary) bonus += (base.has(k) ? 4 : 0) * idf(k) + (dir.has(k) ? 1.2 : 0) * idf(k);
    if (bonus) fileScore.set(f, (fileScore.get(f) ?? 0) + bonus);
  }
  for (const [f, w] of pinned) fileScore.set(f, (fileScore.get(f) ?? 0) + w);
  for (const [f, sc] of [...fileScore]) {
    let v = sc;
    if (A.isTest(f) && !u.testIntent) v *= 0.3;
    if (a.files[f]?.lang === "md" && !u.docIntent) v *= 0.4;
    if (recent.set.has(f)) v *= 1.25;
    fileScore.set(f, v);
  }
  // vague "fix it" prompts: what the user was just working on
  let mode = "match";
  const top0 = Math.max(0, ...fileScore.values());
  if ((u.recentIntent || (u.fixIntent && top0 < 6)) && recent.list.length && !u.frames.length && !stringHits.length) {
    mode = "recent";
    const boost = u.recentIntent ? 3 : 1;
    recent.list.slice(0, 6).forEach((f, i) => fileScore.set(f, (fileScore.get(f) ?? 0) + boost * ((recent.dirty.has(f) ? 30 : 12) - i)));
  }
  const files = [...fileScore].sort((x, y) => y[1] - x[1]).map(([f]) => f).filter((f) => a.files[f]);
  const syms = [...symScore].sort((x, y) => y[1] - x[1]).map(([id, sc]) => ({ s: g.syms[id], sc, why: why.get(id) }));
  const top = fileScore.get(files[0]) ?? 0;
  const second = fileScore.get(files[1]) ?? 0;
  // how much of the prompt the best file actually explains: a question about the world in general
  // ("what are the best AI plugins doing?") matches one or two words of many and should get nothing
  const topCov = primary.length ? [...(covered.get(files[0]) ?? [])].reduce((t, k) => t + idf(k), 0) / totalIdf : 0;
  const strong = u.frames.length > 0 || stringHits.length > 0 || u.ids.size > 0;
  const followUp = u.followUp && primary.length <= 2;
  const meta = u.metaQuestion && !strong && !(topCov >= 0.6 && top >= 40);
  const confident = strong || (!followUp && !meta && (mode === "recent" || (primary.length > 0 && top >= 9)));
  return {
    u,
    mode,
    files: files.slice(0, maxFiles),
    fileScore,
    syms,
    stringHits,
    recent,
    abstain: !confident || !files.length,
    topCov,
    dominance: second ? top / second : 9,
  };
}

// ---------------------------------------------------------------------------- repo knowledge
export function recentFiles(a) {
  if (a._recent && Date.now() - a._recent.at < 10_000) return a._recent;
  const list = [];
  const st = git(a, ["status", "--porcelain", "--untracked-files=all"], 4000) ?? "";
  for (const l of st.split("\n")) {
    const f = l.slice(3).trim().replace(/^.* -> /, "").replace(/^"|"$/g, "");
    if (f && a.files[f] && !list.includes(f)) list.push(f);
  }
  const dirty = [...list];
  const log = git(a, ["log", "-n", "4", "--name-only", "--pretty=format:%x01"], 4000) ?? "";
  for (const chunk of log.split("\x01")) {
    const fsl = chunk.split("\n").map((x) => x.trim()).filter(Boolean);
    if (fsl.length > 25) continue; // an import/initial commit says nothing about recent work
    for (const f of fsl) if (a.files[f] && !list.includes(f)) list.push(f);
  }
  a._recent = { at: Date.now(), list: list.slice(0, 15), set: new Set(list.slice(0, 15)), dirty: new Set(dirty) };
  return a._recent;
}

/** Files that historically change together (logical coupling), from the last ~600 commits. Cached per HEAD. */
export function cochange(a) {
  if (a._co) return a._co;
  const head = (git(a, ["rev-parse", "HEAD"], 3000) ?? "").trim();
  const cacheFile = path.join(a.dir, "cochange.json");
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    if (c.head === head) {
      a._co = { count: new Map(Object.entries(c.count)), pair: new Map(Object.entries(c.pair).map(([k, v]) => [k, new Map(Object.entries(v))])) };
      return a._co;
    }
  } catch {}
  const count = new Map();
  const pair = new Map();
  const log = head ? git(a, ["log", "--no-merges", "-n", "600", "--name-only", "--pretty=format:%x01"], 15000) ?? "" : "";
  for (const chunk of log.split("\x01")) {
    const fs_ = [...new Set(chunk.split("\n").map((x) => x.trim()).filter(Boolean))];
    if (fs_.length < 2 || fs_.length > 30) {
      for (const f of fs_) count.set(f, (count.get(f) ?? 0) + 1);
      continue;
    }
    for (const f of fs_) {
      count.set(f, (count.get(f) ?? 0) + 1);
      const m = pair.get(f) ?? new Map();
      for (const o of fs_) if (o !== f) m.set(o, (m.get(o) ?? 0) + 1);
      pair.set(f, m);
    }
  }
  a._co = { count, pair };
  try {
    a.ensureDir();
    fs.writeFileSync(cacheFile, JSON.stringify({ head, count: Object.fromEntries(count), pair: Object.fromEntries([...pair].map(([k, v]) => [k, Object.fromEntries(v)])) }));
  } catch {}
  return a._co;
}
export function coChanged(a, file, { minSupport = 3, minConf = 0.4 } = {}) {
  const co = cochange(a);
  const n = co.count.get(file) ?? 0;
  if (n < minSupport) return [];
  return [...(co.pair.get(file) ?? new Map())]
    .filter(([o, c]) => c >= minSupport && c / n >= minConf && fs.existsSync(path.join(a.root, o)))
    .sort((x, y) => y[1] - x[1])
    .slice(0, 6)
    .map(([o, c]) => ({ file: o, together: c, of: n }));
}

/** Stack, package manager, and the exact commands to test/typecheck/lint. */
export function conventions(a) {
  if (a._conv) return a._conv;
  const has = (f) => fs.existsSync(path.join(a.root, f));
  const conv = { stack: [], cmds: {}, testLayout: null, runner: null, pm: null };
  const pj = has("package.json") ? A.readJsonc(path.join(a.root, "package.json")) : null;
  if (pj) {
    conv.pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
    const run = (s) => (conv.pm === "npm" ? `npm run ${s}` : `${conv.pm} ${s}`);
    const deps = { ...pj.dependencies, ...pj.devDependencies };
    const ver = (d) => String(deps[d] ?? "").replace(/^[^\d]*/, "").split(".")[0];
    for (const [d, label] of [["next", "Next.js"], ["nuxt", "Nuxt"], ["@remix-run/react", "Remix"], ["astro", "Astro"], ["@sveltejs/kit", "SvelteKit"], ["react", "React"], ["vue", "Vue"], ["svelte", "Svelte"], ["@angular/core", "Angular"], ["express", "Express"], ["fastify", "Fastify"], ["@nestjs/core", "NestJS"], ["hono", "Hono"], ["vite", "Vite"], ["electron", "Electron"], ["react-native", "React Native"], ["expo", "Expo"], ["drizzle-orm", "Drizzle"], ["prisma", "Prisma"], ["@prisma/client", "Prisma"], ["tailwindcss", "Tailwind"]])
      if (deps[d] && !conv.stack.some((x) => x.startsWith(label))) conv.stack.push(ver(d) ? `${label} ${ver(d)}` : label);
    if (has("tsconfig.json") || deps.typescript) conv.stack.push("TypeScript");
    const sc = pj.scripts ?? {};
    conv.runner = deps.vitest ? "vitest" : deps.jest || /jest/.test(sc.test ?? "") ? "jest" : deps.mocha ? "mocha" : /node --test/.test(sc.test ?? "") ? "node" : null;
    if (sc.test && !/no test specified/.test(sc.test)) conv.cmds.test = conv.pm === "npm" ? "npm test" : `${conv.pm} test`;
    for (const k of ["typecheck", "type-check", "check-types", "tsc", "types"]) if (sc[k]) conv.cmds.typecheck ??= run(k);
    if (!conv.cmds.typecheck && (has("tsconfig.json") || deps.typescript)) conv.cmds.typecheck = "npx tsc --noEmit";
    for (const k of ["lint", "lint:fix", "eslint"]) if (sc[k]) conv.cmds.lint ??= run(k);
    if (sc.build) conv.cmds.build = run("build");
  }
  if (has("pyproject.toml") || has("setup.py") || has("requirements.txt") || has("setup.cfg")) {
    let py = "";
    try {
      py = fs.readFileSync(path.join(a.root, has("pyproject.toml") ? "pyproject.toml" : has("requirements.txt") ? "requirements.txt" : "setup.cfg"), "utf8");
    } catch {}
    conv.stack.push("Python");
    for (const [d, label] of [["django", "Django"], ["flask", "Flask"], ["fastapi", "FastAPI"], ["sqlalchemy", "SQLAlchemy"], ["pydantic", "Pydantic"]]) if (new RegExp(`\\b${d}\\b`, "i").test(py)) conv.stack.push(label);
    conv.runner ??= /pytest/.test(py) || has("pytest.ini") || has("conftest.py") || has("tests") ? "pytest" : "unittest";
    conv.cmds.test ??= conv.runner === "pytest" ? "pytest -q" : "python -m unittest";
    if (/\bmypy\b/.test(py)) conv.cmds.typecheck ??= "mypy .";
    if (/\bruff\b/.test(py)) conv.cmds.lint ??= "ruff check .";
  }
  if (has("go.mod")) {
    conv.stack.push("Go");
    conv.runner ??= "go";
    conv.cmds.test ??= "go test ./...";
    conv.cmds.typecheck ??= "go vet ./...";
  }
  if (has("Cargo.toml")) {
    conv.stack.push("Rust");
    conv.runner ??= "cargo";
    conv.cmds.test ??= "cargo test";
    conv.cmds.typecheck ??= "cargo check";
  }
  if (has("Gemfile")) {
    conv.stack.push("Ruby");
    conv.runner ??= has("spec") ? "rspec" : "rake";
    conv.cmds.test ??= has("spec") ? "bundle exec rspec" : "bundle exec rake test";
  }
  if (has("composer.json")) {
    conv.stack.push("PHP");
    conv.cmds.test ??= "vendor/bin/phpunit";
  }
  const tests = Object.keys(a.files).filter(A.isTest);
  if (tests.length) {
    const colocated = tests.filter((t) => !/(^|\/)(tests?|__tests__|spec)\//.test(t)).length;
    conv.testLayout = colocated > tests.length / 2 ? "next to the code" : `in ${[...new Set(tests.map((t) => t.split("/")[0]))].slice(0, 2).join(", ")}/`;
  }
  a._conv = conv;
  return conv;
}

/** Test files that exercise a file: they import it, or share its base name. */
export function relatedTests(a, rel) {
  const g = a.graph;
  const base = rel.split("/").pop().replace(/\.[^.]+$/, "").replace(/^test_|_test$/, "");
  const out = [];
  for (const f of Object.keys(a.files)) {
    if (!A.isTest(f) || f === rel) continue;
    const b = f.split("/").pop().replace(/\.[^.]+$/, "");
    if (g.deps.get(f)?.has(rel) || b.replace(/[._-]?(test|spec)$/i, "").replace(/^test_/, "") === base) out.push(f);
  }
  if (a.files[rel]?.lang === "go") {
    const d = A.dirOf(rel);
    for (const f of Object.keys(a.files)) if (f.endsWith("_test.go") && A.dirOf(f) === d && !out.includes(f)) out.push(f);
  }
  return out.slice(0, 6);
}
export function testCommand(a, testFiles) {
  const c = conventions(a);
  if (!testFiles.length) return c.cmds.test ?? null;
  const list = testFiles.slice(0, 4).join(" ");
  switch (c.runner) {
    case "vitest":
      return `npx vitest run ${list}`;
    case "jest":
      return `npx jest ${list}`;
    case "node":
      return `node --test ${list}`;
    case "pytest":
      return `pytest -q ${list}`;
    case "go":
      return `go test ${[...new Set(testFiles.map(A.dirOf))].map((d) => (d ? `./${d}` : ".")).join(" ")}`;
    case "cargo":
      return "cargo test";
    case "rspec":
      return `bundle exec rspec ${list}`;
    default:
      return c.cmds.test ? `${c.cmds.test} -- ${list}` : null;
  }
}
/** Test functions that call (directly or one hop away) any of these symbols. */
export function testsCovering(a, syms) {
  const g = a.graph;
  const names = new Set();
  const visit = (id, depth) => {
    for (const r of g.callers.get(id) ?? []) {
      if (r.from == null) continue;
      const s = g.syms[r.from];
      if (A.isTest(s.file)) {
        if (/^(Test|test_|Benchmark)|^test/.test(s.name) && s.parent == null) names.add(s.name);
        else if (s.parentName && /^Test/.test(s.parentName)) names.add(s.name);
      } else if (depth < 1) visit(r.from, depth + 1);
      if (names.size > 8) return;
    }
  };
  for (const s of syms.slice(0, 3)) if (s && !A.CLASSY.has(s.kind)) visit(s.id, 0);
  return [...names];
}
/** "Verify:" line pointing at atlas_test (condensed output) with the exact underlying command. */
export function verifyLine(a, tests, cmd, names = []) {
  const tc = conventions(a).cmds.typecheck;
  const filterable = ["go", "pytest", "cargo"].includes(conventions(a).runner);
  const args = {};
  if (tests.length) args.files = tests.slice(0, 4);
  if (filterable && names.length) args.filter = names.slice(0, 6).join("|");
  const t = Object.keys(args).length ? `atlas_test ${JSON.stringify(args)}` : "atlas_test";
  return `Verify: ${t} (runs \`${cmd}\`)${tc ? `, then atlas_test {"what":"typecheck"}` : ""}`;
}
export function conventionsLine(a) {
  const c = conventions(a);
  const parts = [];
  if (c.stack.length) parts.push(`stack: ${[...new Set(c.stack)].slice(0, 6).join(", ")}${c.pm ? ` (${c.pm})` : ""}`);
  const cmd = Object.entries(c.cmds).filter(([k]) => k !== "build").map(([k, v]) => `${k}: \`${v}\``);
  if (cmd.length) parts.push(cmd.join(", "));
  if (c.testLayout) parts.push(`tests live ${c.testLayout}`);
  return parts.join(" · ");
}

// ---------------------------------------------------------------------------- briefing (UserPromptSubmit)
export function briefing(a, prompt, { budget = 1600, sessionId } = {}) {
  const r = rankForPrompt(a, prompt);
  if (r.abstain) return "";
  const g = a.graph;
  const out = [];
  const files = r.files.slice(0, 5);
  out.push(`[atlas] Pre-read of this repo for the prompt above (code graph, ${r.mode === "recent" ? "based on what changed most recently" : "ranked by relevance"}). Use it to skip exploring; verify before relying on it.`);
  if (r.u.frames.length) out.push(`Stack trace → ${r.u.frames.slice(0, 4).map((f) => { const s = f.line ? g.enclosing(f.file, f.line) : null; return `${f.file}:${f.line}${s ? ` (${s.qname})` : ""}`; }).join(" → ")}`);
  for (const h of r.stringHits.slice(0, 3)) {
    const s = g.enclosing(h.file, h.line);
    out.push(`"${A.cut(h.text, 60)}" is in ${h.file}:${h.line}${s ? ` (${s.qname})` : ""}`);
  }
  if (r.mode === "recent" && r.recent.dirty.size) {
    const diff = git(a, ["diff", "--no-color", "-U1", "HEAD", "--", ...[...r.recent.dirty].slice(0, 6)], 4000) ?? "";
    const body = diff.split("\n").filter((l) => !/^(index |diff --git|--- |\+\+\+ )/.test(l));
    if (body.length && body.length <= 60) out.push(`Uncommitted changes (likely culprit):\n\`\`\`diff\n${body.join("\n")}\n\`\`\``);
    else if (body.length) out.push(`Uncommitted changes in: ${[...r.recent.dirty].join(", ")} (see git diff)`);
  }
  out.push("Most relevant files:");
  for (const f of files) {
    const top = r.syms.filter((x) => x.s.file === f && x.s.kind !== "section").slice(0, 3);
    const used = g.fileIn.get(f)?.size ?? 0;
    out.push(`  ${f} (${a.files[f].lines} lines${used ? `, used by ${used}` : ""}${r.recent.set.has(f) ? ", recently changed" : ""})${top.length ? ": " + top.map((x) => `${x.s.qname} L${x.s.line}-${x.s.end}`).join(", ") : ""}`);
  }
  const startSyms = [];
  for (const x of r.syms) {
    if (startSyms.length >= 5) break;
    if (!files.includes(x.s.file) || (r.mode === "recent" && !r.recent.set.has(x.s.file)) || x.s.kind === "section" || startSyms.some((y) => y.s.id === x.s.id || y.s.id === x.s.parent)) continue;
    startSyms.push(x);
  }
  if (startSyms.length) {
    out.push("Start here:");
    for (const x of startSyms) out.push(`  ${x.s.file}:${x.s.line}  ${A.cut(x.s.sig || x.s.qname, 150)}${x.why ? `   ← ${x.why}` : ""}`);
  }
  // include code so the agent can often act without another read: the lead symbol when it clearly
  // dominates (up to 45 lines), plus any other short start symbol (up to 15 lines), within ~350 lines of tokens
  if (!out.some((l) => l.startsWith("Uncommitted changes ("))) {
    let room = 1400;
    startSyms.forEach((x, i) => {
      const s = x.s;
      const span = s.end - s.line + 1;
      if (A.CLASSY.has(s.kind) || span < 2) return;
      const lead = i === 0 && (r.dominance >= 1.6 || r.u.frames.length || r.stringHits.length) && span <= 45;
      if (!lead && (span > 15 || i > 3)) return;
      const { text } = A.codeOf(a, s, 50);
      const block = `${s.file}:${s.line}\n\`\`\`${A.LANG_TAG[a.files[s.file].lang] ?? ""}\n${text}\n\`\`\``;
      if (A.tok(block) > room) return;
      room -= A.tok(block);
      out.push(block);
    });
  }
  // "add X" prompts: show where the closest existing analogue is wired, so nothing is forgotten
  if (r.u.addIntent) {
    const analogs = [];
    for (const x of r.syms.slice(0, 25)) {
      if (analogs.length >= 2) break;
      const s = x.s;
      if (!s.exp || s.parent != null || A.CLASSY.has(s.kind) || s.kind === "section" || A.isTest(s.file) || /Icon$/.test(s.name) || s.name.length < 5) continue;
      const where = grepAny(a, s.name).filter((f) => f !== s.file && !A.isTest(f));
      if (where.length < 1 || where.length > 12) continue;
      analogs.push(`${s.qname} (${s.file}:${s.line}) is wired in: ${where.slice(0, 8).join(", ")}`);
    }
    if (analogs.length) out.push("Adding something similar? Existing analogue(s) and every place they are registered:", ...analogs.map((x) => `  ${x}`));
  }
  const co = coChanged(a, files[0]).filter((c) => !files.includes(c.file)).slice(0, 4);
  if (co.length) out.push(`Usually changed together with ${files[0]}: ${co.map((c) => `${c.file} (${c.together}/${c.of} commits)`).join(", ")}`);
  const covering = testsCovering(a, startSyms.map((x) => x.s));
  const coveringFiles = [...new Set(covering.flatMap((n) => (a.graph.byName.get(n) ?? []).filter((s) => A.isTest(s.file)).map((s) => s.file)))];
  const tests = coveringFiles.length && covering.length ? coveringFiles : relatedTests(a, files[0]);
  const cmd = testCommand(a, tests);
  if (cmd) out.push(verifyLine(a, tests, cmd, covering));
  // libraries named in the prompt: their installed version is one call away
  try {
    const low = norm(prompt).toLowerCase();
    const named = dependencies(a).filter((d) => {
      const short = d.name.toLowerCase().split("/").pop().replace(/^v\d+$/, "");
      return short.length >= 4 && new RegExp(`(^|[^\\w-])${short.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`).test(low);
    });
    if (named.length) out.push(`Installed versions: ${named.slice(0, 4).map((d) => `${d.name}@${d.version}`).join(", ")} — check their current API with atlas_lib before relying on memory.`);
  } catch {}
  const past = M.journalFor(a, files.slice(0, 3), { exclude: sessionId });
  if (past.length) out.push("Earlier sessions in these files:", ...past);
  const notes = a.notes.filter((n) => files.includes(n.file) || n.target === "repo");
  if (notes.length) out.push("Notes:", ...notes.slice(-5).map((n) => A.noteLine(a, n)));
  let text = out.join("\n");
  while (A.tok(text) > budget && out.length > 4) {
    const lastCode = out.findLastIndex((l) => l.includes("```") && !l.startsWith("Uncommitted"));
    out.splice(lastCode >= 0 ? lastCode : out.length - 1, 1);
    text = out.join("\n");
  }
  return text;
}

// ---------------------------------------------------------------------------- change checks
function parseSafe(rel, src) {
  try {
    return A.parseFile(rel, src);
  } catch {
    return null;
  }
}
function paramInfo(sig) {
  const i = sig.indexOf("(");
  if (i < 0) return null;
  let d = 0;
  let cur = "";
  const parts = [];
  for (let k = i + 1; k < sig.length; k++) {
    const ch = sig[k];
    if ("([{<".includes(ch)) d++;
    if (")]}>".includes(ch)) {
      if (d === 0 && ch === ")") {
        parts.push(cur);
        break;
      }
      d--;
    }
    if (ch === "," && d === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
    if (k === sig.length - 1) return null; // signature cut off: unknown
  }
  const ps = parts.map((p) => p.trim()).filter(Boolean).filter((p) => !/^(self|cls|this\s*:)/.test(p) && p !== "&self" && p !== "&mut self" && p !== "self");
  const rest = ps.some((p) => p.startsWith("...") || p.startsWith("*") || /\.\.\.\s*\w*$/.test(p));
  const optional = (p) => /[?]\s*:|=|^\*|^\.\.\.|\?$/.test(p);
  return { total: ps.length, required: ps.filter((p) => !optional(p)).length, rest };
}
function callArgs(line, name) {
  const re = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, "\\$")}\\s*(?:<[^()]*>)?\\(`);
  const m = re.exec(line);
  if (!m) return null;
  let d = 0;
  let n = 0;
  let any = false;
  for (let k = m.index + m[0].length; k < line.length; k++) {
    const ch = line[k];
    if ("([{".includes(ch)) d++;
    else if (")]}".includes(ch)) {
      if (d === 0) return { n: any ? n + 1 : 0, spread: /\.\.\.|\*\w/.test(line.slice(m.index)) };
      d--;
    } else if (ch === "," && d === 0) n++;
    else if (!/\s/.test(ch)) any = true;
  }
  return null; // call continues on next line: unknown
}
const CODE_GLOBS = () => Object.keys(A.EXT).filter((e) => !["md", "mdx"].includes(e)).map((e) => `*.${e}`);

/** Analyses changed files (vs HEAD) for broken or incomplete changes. */
export function analyzeChanges(a, files, { quick = false, also = [] } = {}) {
  const must = [];
  const check = [];
  const security = [];
  const g = a.graph;
  const changed = new Set([...files, ...also]);
  for (const rel of files) {
    const abs = path.join(a.root, rel);
    let src;
    try {
      src = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    for (const f of scanSecurity(a, rel, src)) {
      const line = `Security: ${rel}:${f.line} [${f.id}] ${f.msg} — \`${f.code}\``;
      (f.sev === "must" ? must : check).push(line);
      security.push(line);
    }
    if (/\.json$/i.test(rel) && !/tsconfig|jsconfig|\.vscode|devcontainer/.test(rel)) {
      try {
        JSON.parse(src);
      } catch (e) {
        must.push(`${rel} is not valid JSON: ${e.message}`);
      }
      continue;
    }
    const lang = A.EXT[A.ext(rel)];
    if (!lang || lang === "md") continue;
    const bal = balance(rel, src, lang);
    if (bal) must.push(bal);
    const oldSrc = a.headSource ? a.headSource(rel) : git(a, ["show", `HEAD:${rel}`], 4000);
    if (oldSrc == null) {
      if (!quick) check.push(...siblingGaps(a, rel, null, src, changed));
      continue;
    }
    const before = parseSafe(rel, oldSrc);
    const after = parseSafe(rel, src);
    if (!before || !after) continue;
    const afterNames = new Set(after.syms.map((s) => s[0]));
    const top = (p) => p.syms.filter((s) => s[6] < 0 && !(s[7] & 2) && s[1] !== "section");
    // removed or renamed symbols that are still used elsewhere
    for (const s of top(before)) {
      if (afterNames.has(s[0]) || s[0].length < 3) continue;
      if (g.byName.get(s[0])?.some((x) => x.file !== rel)) continue; // still defined somewhere else
      const hits = grepWord(a, s[0]).filter((h) => h.file !== rel && !changed.has(h.file));
      if (hits.length) must.push(`${s[0]} was removed/renamed in ${rel} but is still used at ${hits.slice(0, 6).map((h) => `${h.file}:${h.line}`).join(", ")}${hits.length > 6 ? ` (+${hits.length - 6})` : ""}`);
    }
    // signature changes vs call sites
    const beforeSig = new Map(top(before).filter((s) => /function|method/.test(s[1])).map((s) => [s[0], s[4]]));
    for (const s of after.syms.filter((x) => /function|method/.test(x[1]))) {
      const old = beforeSig.get(s[0]);
      if (!old || old === s[4]) continue;
      const pa = paramInfo(s[4]);
      const pb = paramInfo(old);
      if (!pa || !pb || pa.rest || (pa.required <= pb.required && pa.total >= pb.total)) continue;
      const bad = [];
      for (const h of grepWord(a, s[0])) {
        if (h.file === rel && h.line === s[2]) continue;
        const c = callArgs(h.text, s[0]);
        if (!c || c.spread) continue;
        if (c.n < pa.required || c.n > pa.total) bad.push(`${h.file}:${h.line} (${c.n} args)`);
      }
      if (bad.length) must.push(`${s[0]}(${pb.required === pb.total ? pb.total : `${pb.required}-${pb.total}`} → ${pa.required === pa.total ? pa.total : `${pa.required}-${pa.total}`} params) has call sites that don't match: ${bad.slice(0, 6).join(", ")}${bad.length > 6 ? ` (+${bad.length - 6})` : ""}`);
    }
    if (!quick) check.push(...siblingGaps(a, rel, before, src, changed));
  }
  if (!quick && files.length) {
    const co = new Map();
    for (const f of files) for (const c of coChanged(a, f, { minSupport: 3, minConf: 0.5 })) if (!changed.has(c.file) && !A.isTest(c.file)) co.set(c.file, `${c.file} (changed with ${f} in ${c.together}/${c.of} commits)`);
    if (co.size) check.push(`Often changed together with what you edited, but untouched: ${[...co.values()].slice(0, 5).join(", ")}`);
  }
  return { must, check, security };
}
function balance(rel, src, lang) {
  if (["py", "rb", "md"].includes(lang)) return null;
  const code = A.strip(src, lang);
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const stack = [];
  const lines = code.split("\n");
  for (let l = 0; l < lines.length; l++)
    for (const ch of lines[l]) {
      if (pairs[ch]) stack.push([ch, l + 1]);
      else if (ch === "}" || ch === ")" || ch === "]") {
        const top = stack.pop();
        if (!top || pairs[top[0]] !== ch) return `${rel}:${l + 1} has an unmatched "${ch}"${top ? ` (open "${top[0]}" from line ${top[1]})` : ""} — check the last edit`;
      }
    }
  if (stack.length && !/\.(vue|svelte|astro)$/.test(rel)) return `${rel}: "${stack[stack.length - 1][0]}" opened at line ${stack[stack.length - 1][1]} is never closed`;
  return null;
}
function grepWord(a, word) {
  const out = git(a, ["grep", "--untracked", "-n", "-w", "-I", "-F", word, "--", ...CODE_GLOBS()], 6000);
  return (out ?? "")
    .split("\n")
    .filter(Boolean)
    .slice(0, 400)
    .map((l) => {
      const m = /^([^:]+):(\d+):(.*)$/.exec(l);
      return m ? { file: m[1], line: +m[2], text: m[3] } : null;
    })
    .filter(Boolean);
}
const baseName = (n) => n.replace(/^(action|use|handle|on|get|set|create|make|with|is|has|do)(?=[A-Z])/, "").replace(/^[A-Z]/, (c) => c.toLowerCase());

/** "Analogy check": a new symbol that resembles an existing one should be wired in the same places. */
function siblingGaps(a, rel, before, src, changed) {
  const g = a.graph;
  const after = parseSafe(rel, src);
  if (!after) return [];
  const old = new Set((before?.syms ?? []).map((s) => s[0]));
  const added = after.syms.filter((s) => !old.has(s[0]) && s[6] < 0 && !(s[7] & 2) && (s[7] & 1) && /function|const|class|type|interface|struct|enum/.test(s[1]) && s[0].length >= 5);
  const out = [];
  for (const s of added.slice(0, 4)) {
    const toks = new Set(A.splitIdent(s[0]));
    let best = null;
    for (const c of g.syms) {
      if (c.hidden || c.name === s[0] || c.parent != null || !c.exp || c.kind === "section") continue;
      if (A.dirOf(c.file) !== A.dirOf(rel) && c.file !== rel) continue;
      if (!before && c.file === rel) continue;
      if (old.size && c.file === rel && !old.has(c.name)) continue;
      const ct = new Set(A.splitIdent(c.name));
      const inter = [...toks].filter((t) => ct.has(t)).length;
      const j = inter / (toks.size + ct.size - inter);
      if (inter < 1 || j < 0.34) continue;
      // tie-break: same parameter shape, then same file and closest position
      const shape = (x) => (x || "").replace(/^[^(]*/, "").replace(/\w+(?=\s*[:,)])/g, "_");
      const tb = j + (shape(c.sig) === shape(s[4]) ? 0.05 : 0) + (c.file === rel ? 0.02 - Math.min(0.019, Math.abs(c.line - s[2]) / 1e5) : 0);
      if (!best || tb > best.j) best = { c, j: tb };
    }
    if (!best) continue;
    const sib = best.c;
    // the exact name everywhere; the bare name ("alignLeft" for actionAlignLeft) in data files (locales, configs),
    // and in code only when it is about as specific as the full name
    const mentions = (full) => {
      const set = new Set(grepAny(a, full));
      const b = baseName(full);
      if (b !== full && b.length >= 5) {
        const bl = grepAny(a, b);
        const specific = bl.length <= Math.max(4, set.size * 3);
        for (const f of bl) if (specific || !A.EXT[A.ext(f)] || A.EXT[A.ext(f)] === "md") set.add(f);
      }
      return set;
    };
    const sm = mentions(sib.name);
    const nm = mentions(s[0]);
    const missing = [];
    const groups = new Map();
    for (const f of sm) {
      if (nm.has(f) || A.isTest(f) || f === sib.file) continue;
      const k = `${A.dirOf(f)}|${A.ext(f)}`;
      (groups.get(k) ?? groups.set(k, []).get(k)).push(f);
    }
    for (const [k, fsl] of groups) {
      const [d, e] = k.split("|");
      const siblingsInDir = [...sm].filter((f) => A.dirOf(f) === d && A.ext(f) === e).length;
      if (siblingsInDir >= 4) {
        // e.g. 50 locale files: only flag if the new one is in none of them
        if (![...nm].some((f) => A.dirOf(f) === d && A.ext(f) === e)) missing.push(`${d}/*.${e} (e.g. ${fsl.find((f) => /(^|\/)en([-_.]|\.)/i.test(f)) ?? fsl[0]})`);
      } else missing.push(...fsl);
    }
    if (missing.length && sm.size >= 2)
      out.push(`New ${s[0]} looks like existing ${sib.name} (${sib.file}:${sib.line}). ${sib.name} is also wired in ${missing.slice(0, 8).join(", ")}${missing.length > 8 ? ` (+${missing.length - 8})` : ""} — ${s[0]} isn't. Intentional?`);
  }
  return out;
}
function grepAny(a, word) {
  const out = git(a, ["grep", "--untracked", "-l", "-w", "-I", "-F", word], 6000);
  return (out ?? "").split("\n").filter(Boolean).slice(0, 200);
}

export function formatCheck(res, a, files) {
  const out = [];
  if (res.must.length) out.push("Must fix:", ...res.must.map((x) => `  - ${x}`));
  if (res.check.length) out.push("Check:", ...res.check.map((x) => `  - ${x}`));
  const tests = [...new Set(files.flatMap((f) => (A.isTest(f) ? [f] : relatedTests(a, f))))];
  const cmd = testCommand(a, tests);
  if (cmd) out.push(verifyLine(a, tests, cmd));
  return out.join("\n");
}

export function openAtlas(root) {
  const a = new A.Atlas(A.findRoot(root));
  a.refresh();
  return a;
}

// ---------------------------------------------------------------------------- hooks
function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}
const stateFile = (sid) => path.join(os.tmpdir(), `atlas-session-${String(sid || "x").replace(/[^\w-]/g, "")}.json`);
function loadState(sid) {
  try {
    return { edited: [], briefed: [], stopBlocks: 0, ...JSON.parse(fs.readFileSync(stateFile(sid), "utf8")) };
  } catch {
    return { edited: [], briefed: [], stopBlocks: 0 };
  }
}
function saveState(sid, st) {
  try {
    fs.writeFileSync(stateFile(sid), JSON.stringify(st));
  } catch {}
}
function hookAtlas(input, budgetMs) {
  const root = A.findRoot(input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  if (A.listFiles(root).length < 3) return null;
  const a = new A.Atlas(root);
  a.refresh(false, budgetMs);
  return a;
}
const emit = (event, text) => process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }));

/** UserPromptSubmit: brief the agent on where the prompt lands in the code before its first turn. */
export function hookBrief() {
  const input = readStdin();
  if (process.env.ATLAS_BRIEF === "off") return;
  const prompt = String(input.prompt ?? "").trim();
  if (prompt.length < 4 || /^[/#<]/.test(prompt) || /<task-notification>|^\[SYSTEM NOTIFICATION|<system-reminder>/.test(prompt)) return;
  const a = hookAtlas(input, 6000);
  if (!a) return;
  const text = briefing(a, prompt, { budget: +(process.env.ATLAS_BRIEF_TOKENS || 1600), sessionId: input.session_id });
  if (!text) return;
  const st = loadState(input.session_id);
  const files = [...text.matchAll(/^ {2}(\S+) \(\d+ lines/gm)].map((m) => m[1]);
  // same files as the last briefing: the agent already has them, say so in one line
  if (files.length && st.briefed.length && files.slice(0, 3).every((f) => st.briefed.includes(f))) {
    emit("UserPromptSubmit", `[atlas] Same area as the previous prompt: ${files.slice(0, 3).join(", ")}.`);
    return;
  }
  st.briefed = files;
  saveState(input.session_id, st);
  emit("UserPromptSubmit", text);
}

/** PostToolUse(Edit|Write|MultiEdit): catch a broken edit right away (dangling references, call/arity mismatches, bad JSON, unbalanced braces). */
export function hookPostEdit() {
  const input = readStdin();
  if (process.env.ATLAS_CHECK === "off") return;
  const fp = input.tool_input?.file_path;
  if (!fp) return;
  const a = hookAtlas(input, 4000);
  if (!a) return;
  const rel = path.relative(a.root, path.resolve(a.root, fp)).split(path.sep).join("/");
  if (rel.startsWith("..")) return;
  const st = loadState(input.session_id);
  if (!st.edited.includes(rel)) st.edited.push(rel);
  saveState(input.session_id, st);
  const res = analyzeChanges(a, [rel], { quick: true, also: st.edited });
  const items = [...new Set([...res.must, ...res.security])];
  if (!items.length) return;
  emit("PostToolUse", `[atlas] This edit left problems:\n${items.map((x) => `- ${x}`).join("\n")}`);
}

/** Stop: before the agent reports "done", check the files it edited for broken or incomplete changes. Blocks at most twice per session. */
export function hookStop() {
  const input = readStdin();
  if (process.env.ATLAS_CHECK === "off" || input.stop_hook_active) return;
  const st = loadState(input.session_id);
  if (!st.edited.length || st.stopBlocks >= 2) return;
  const a = hookAtlas(input, 4000);
  if (!a) return;
  const files = st.edited.filter((f) => fs.existsSync(path.join(a.root, f)));
  const res = analyzeChanges(a, files, { also: st.edited });
  const sig = JSON.stringify(res);
  if ((!res.must.length && !res.check.length) || st.lastStop === sig) return;
  st.stopBlocks++;
  st.lastStop = sig;
  saveState(input.session_id, st);
  const reason = `[atlas] Before finishing, a check of the ${files.length} file(s) you changed found:\n${formatCheck(res, a, files)}\nFix what's real; if an item is intentional, just say so and finish.`;
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
}

/** PreCompact: write the hand-off note (and the journal entry) so the thread survives compaction. */
export function hookPreCompact() {
  const input = readStdin();
  if (process.env.ATLAS_MEMORY === "off" || !input.transcript_path) return;
  const a = hookAtlas(input, 4000);
  if (!a) return;
  const t = M.parseTranscript(input.transcript_path);
  M.recordSession(a, input.session_id, t);
  try {
    a.ensureDir();
    fs.writeFileSync(M.handoffFile(a, input.session_id), M.handoff(a, t));
  } catch {}
}

/** SessionEnd: journal what this session asked for, changed and left failing. */
export function hookSessionEnd() {
  const input = readStdin();
  if (process.env.ATLAS_MEMORY === "off" || !input.transcript_path) return;
  const a = hookAtlas(input, 3000);
  if (!a) return;
  M.recordSession(a, input.session_id, M.parseTranscript(input.transcript_path));
  try {
    fs.rmSync(M.handoffFile(a, input.session_id), { force: true });
    fs.rmSync(stateFile(input.session_id), { force: true });
  } catch {}
}

/** PreToolUse(Agent|Task): give a subagent the same pre-read so it doesn't re-explore what the graph already knows. */
export function hookSubagent() {
  const input = readStdin();
  if (process.env.ATLAS_BRIEF === "off" || process.env.ATLAS_SUBAGENT === "off") return;
  const ti = input.tool_input ?? {};
  const type = String(ti.subagent_type ?? "general-purpose");
  if (typeof ti.prompt !== "string" || ti.prompt.length < 20 || ti.prompt.includes("[atlas] Pre-read")) return;
  if (/^(fork|web-fetch|claude-code-guide|statusline-setup|output-style)/i.test(type)) return;
  const a = hookAtlas(input, 5000);
  if (!a) return;
  const text = briefing(a, ti.prompt, { budget: +(process.env.ATLAS_SUBAGENT_TOKENS || 1200), sessionId: input.session_id });
  if (!text) return;
  const tools = "Atlas code-graph tools are available to you (atlas_context, atlas_find, atlas_symbol, atlas_refs, atlas_outline): prefer them to grep and whole-file reads.";
  // no permissionDecision: the user's permission rules still apply to the call
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...ti, prompt: `${ti.prompt}\n\n${text}\n${tools}` } } }));
}
