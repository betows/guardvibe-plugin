// Atlas security: GuardVibe's source rules applied to the lines an edit adds. Catches the mistakes
// AI-written code ships most often (hardcoded keys, secrets exposed to the browser, injection, XSS,
// TLS/CORS switched off) at the moment they are written, not after deploy.
import { execFileSync } from "node:child_process";
import * as A from "./atlas.mjs";

const PLACEHOLDER = /(x{4,}|\*{4,}|your[_-]?|example|changeme|change_me|placeholder|dummy|sample|test[_-]?key|<[^>]+>|\$\{|process\.env|os\.environ|getenv|import\.meta\.env|env\(|\.\.\.)/i;

// [id, severity ("must" blocks, "warn" asks), languages (null = any), pattern, message]
const RULES = [
  ["private-key", "must", null, /-----BEGIN (RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY( BLOCK)?-----/, "a private key is committed in source. Load it from a secret store or env var"],
  ["aws-key", "must", null, /\b(AKIA|ASIA)[0-9A-Z]{16}\b/, "AWS access key ID in source. Use env vars / IAM roles"],
  ["stripe-live", "must", null, /\b(sk|rk)_live_[0-9a-zA-Z]{20,}/, "live Stripe secret key in source. Move it to an env var and rotate it"],
  ["github-token", "must", null, /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})/, "GitHub token in source. Rotate it and load it from env"],
  ["llm-key", "must", null, /\b(sk-ant-[A-Za-z0-9_-]{30,}|sk-proj-[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9]{40,})/, "AI provider API key in source. Anyone with the code can spend on it; load it from env and rotate it"],
  ["slack-google-key", "must", null, /\b(xox[abpr]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/, "API token in source. Load it from env"],
  [
    "hardcoded-secret",
    "warn",
    null,
    /\b[\w.]*(api[_-]?key|apikey|secret|password|passwd|private[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\w*["']?\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i,
    "looks like a hardcoded secret. Read it from env instead",
  ],
  ["public-secret-env", "must", null, /\b(NEXT_PUBLIC|VITE|REACT_APP|EXPO_PUBLIC|PUBLIC|NUXT_PUBLIC)_\w*(SECRET|PRIVATE|SERVICE_ROLE|PASSWORD|_TOKEN|API_KEY_SECRET)\w*/, "a secret in a browser-exposed env var (public prefix ships it to every visitor). Keep it server-only"],
  ["service-role-client", "warn", ["ts", "js"], /service_role|SUPABASE_SERVICE_ROLE/, "Supabase service_role key referenced; it bypasses RLS. Make sure this file never runs in the browser"],
  ["sql-template", "must", ["ts", "js"], /\.(query|execute|raw|unsafe|\$queryRawUnsafe|\$executeRawUnsafe|exec)\s*\(\s*`[^`]*\$\{/, "SQL built with string interpolation → injection. Use parameters ($1 / ?) or the driver's tagged template"],
  ["sql-concat", "must", null, /\b(execute|query|raw|cursor\.execute|executemany)\s*\(\s*(f["']|["'][^"']*\b(SELECT|INSERT|UPDATE|DELETE)\b[^"']*["']\s*(\+|%(?!s["'])|\.format))/i, "SQL built from strings → injection. Pass values as query parameters"],
  ["eval", "must", ["ts", "js", "rb", "php"], /(^|[^\w.])(eval|new Function)\s*\(\s*(?!["'`][^"'`]*["'`]\s*\))[\w$`(]/, "eval of dynamic input runs attacker code. Parse the data instead"],
  ["eval", "must", ["py"], /(^|[^\w.])(eval|exec)\s*\(\s*(?!["'][^"']*["']\s*\))(?!compile\()[\w$(]/, "eval/exec of dynamic input runs attacker code. Parse the data instead"],
  ["shell-injection", "must", null, /\b(exec|execSync|spawn\([^)]*shell:\s*true|os\.system|subprocess\.\w+\([^)]*shell\s*=\s*True|popen)\s*\(?\s*(`[^`]*\$\{|f["']|[^"'`\s)]+\s*\+)/, "shell command built from variables → command injection. Use execFile/spawn with an argument array"],
  ["xss-html", "warn", ["ts", "js"], /dangerouslySetInnerHTML\s*=\s*\{\{\s*__html:\s*(?!.*(DOMPurify|sanitize|escape))/, "raw HTML from a variable → XSS. Sanitize it (DOMPurify) or render text"],
  ["xss-inner", "warn", ["ts", "js"], /\.(innerHTML|outerHTML)\s*[+]?=\s*(?!["'`][^"'`$]*["'`]\s*;?\s*$)/, "innerHTML from a variable → XSS. Use textContent or sanitize"],
  ["tls-off", "must", null, /(rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=?\s*["']?0|verify\s*=\s*False|InsecureSkipVerify\s*:\s*true|CURLOPT_SSL_VERIFYPEER\s*,\s*(0|false))/, "TLS certificate checks turned off → man-in-the-middle. Fix the certificate instead"],
  ["cors-any-credentials", "warn", null, /(origin\s*:\s*(true|["']\*["'])|Access-Control-Allow-Origin["']?\s*[,:]\s*["']\*["'])/, "CORS allows any origin; with credentials that lets any site act as the user. List allowed origins"],
  ["jwt-none", "must", null, /(algorithms?\s*[:=]\s*\[?\s*["']none["']|verify_signature["']?\s*:\s*False|ignoreExpiration\s*:\s*true|jwt\.decode\([^)]*verify\s*=\s*False)/i, "JWT signature/expiry not verified → forged tokens accepted. Verify with a fixed algorithm"],
  ["weak-hash-password", "warn", null, /(md5|sha1)\W.{0,40}(passw|pwd)|(passw|pwd).{0,40}\b(md5|sha1)\b/i, "MD5/SHA-1 for passwords is crackable. Use bcrypt/argon2/scrypt"],
  ["insecure-random", "warn", ["ts", "js"], /Math\.random\(\).{0,60}(token|secret|password|otp|nonce|session|code)|(token|secret|password|otp|nonce|session)\w*\s*=.{0,40}Math\.random\(\)/i, "Math.random is predictable for security values. Use crypto.randomBytes / crypto.getRandomValues"],
  ["open-redirect", "warn", null, /redirect\s*\(\s*(req\.(query|body|params)|request\.(args|GET|POST)|searchParams\.get\()/, "redirect to a user-supplied URL → open redirect / phishing. Allow-list destinations"],
  ["log-secret", "warn", null, /(console\.(log|info|debug)|print|logger\.\w+|log\.\w+)\s*\(.{0,80}\b(password|secret|token|apiKey|api_key|authorization)\b(?!\s*:?\s*["'`]?\s*\*)/i, "logs a credential; logs leak. Redact it"],
];

/** Line numbers added in the working tree vs HEAD (null = whole file is new). */
export function addedLines(root, rel) {
  try {
    const d = execFileSync("git", ["diff", "-U0", "--no-color", "HEAD", "--", rel], { cwd: root, stdio: ["ignore", "pipe", "ignore"], timeout: 4000 }).toString();
    if (!d) {
      const tracked = execFileSync("git", ["ls-files", "--", rel], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
      return tracked ? new Set() : null;
    }
    const set = new Set();
    for (const m of d.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = +m[1];
      const n = m[2] == null ? 1 : +m[2];
      for (let i = 0; i < n; i++) set.add(start + i);
    }
    return set;
  } catch {
    return null;
  }
}

export function scanSecurity(a, rel, src, lines = addedLines(a.root, rel)) {
  if (process.env.ATLAS_SECURITY === "off" || A.isTest(rel) || /(^|\/)(fixtures?|__mocks__|mocks?|testdata|examples?|docs?)\//i.test(rel) || /\.(md|mdx|lock|snap)$/.test(rel)) return [];
  const lang = A.EXT[A.ext(rel)] ?? (/\.(env|ya?ml|json|toml|ini|cfg|conf|properties)$|(^|\/)\.env/.test(rel) ? "cfg" : null);
  if (!lang) return [];
  const text = src.split("\n");
  const out = [];
  const isClient = /^\s*["']use client["']/.test(src) || /(^|\/)(components|public|static|client|frontend)\//.test(rel);
  for (let i = 0; i < text.length; i++) {
    if (lines && !lines.has(i + 1)) continue;
    const l = text[i];
    if (l.length > 2000 || /atlas-ignore|nosec|noqa: S|eslint-disable.*security/.test(l)) continue;
    for (const [id, sev, langs, re, msg] of RULES) {
      if (langs && !langs.includes(lang)) continue;
      const m = re.exec(l);
      if (!m) continue;
      if (id === "hardcoded-secret" && (PLACEHOLDER.test(m[2]) || /^[a-z_]+$/.test(m[2]) || /^(true|false|null)$/i.test(m[2]))) continue;
      if (id === "service-role-client" && !isClient) continue;
      if (id === "cors-any-credentials" && !/credentials\s*:\s*true|Allow-Credentials/i.test(src)) continue;
      if ((id === "xss-html" || id === "xss-inner") && /(__html:|HTML\s*=)\s*("[^"$]*"|'[^'$]*'|`[^`$]*`)\s*(\}|;|$)/.test(l)) continue; // a constant string
      out.push({ line: i + 1, sev, id, msg, code: A.cut(l.trim(), 120) });
      break;
    }
  }
  return out;
}

export function formatSecurity(rel, findings) {
  return findings.map((f) => `${rel}:${f.line} [${f.id}] ${f.msg}\n      ${f.code}`);
}
