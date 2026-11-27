// Pure helpers for the relay Worker, kept apart from index.js so node can test them without a
// Worker runtime (worker/test/). Nothing here does I/O.

/** client_id rule from CLAUDE.md. */
export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
/** badge_id rule from CLAUDE.md. */
export const BADGE_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}[a-z0-9]$/;
export const EMAIL_HASH_RE = /^[0-9a-f]{64}$/;

function unquote(v) {
  const s = v.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function scalar(v) {
  const s = v.replace(/\s+#.*$/, "").trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~" || s === "") return null;
  if (s.startsWith("[") && s.endsWith("]")) {
    return s.slice(1, -1).split(",").map(unquote).filter((x) => x !== "");
  }
  return unquote(s);
}

/**
 * Reads the flat YAML of data/clients/*.yaml and badge frontmatter: `key: value` lines, flow
 * lists (`[a, b]`), block lists (`key:` then `  - item` lines) and `>` / `|` blocks (kept as one
 * string). Enough for these files; not a general YAML parser.
 */
export function parseFlatYaml(text) {
  const out = {};
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?$/);
    if (!m) continue;
    const key = m[1];
    const rest = (m[2] || "").trim();
    if (rest === "" || rest === ">" || rest === "|" || rest === ">-" || rest === "|-") {
      const items = [];
      const block = [];
      while (i + 1 < lines.length && /^(\s+|$)/.test(lines[i + 1]) && !/^\S/.test(lines[i + 1])) {
        const next = lines[++i];
        const item = next.match(/^\s+-\s+(.*)$/);
        if (item && rest === "") items.push(unquote(item[1].replace(/\s+#.*$/, "")));
        else if (next.trim()) block.push(next.trim());
      }
      out[key] = rest === "" ? (items.length ? items : null) : block.join(rest.startsWith(">") ? " " : "\n");
      continue;
    }
    out[key] = scalar(rest);
  }
  return out;
}

/** The YAML frontmatter of a markdown file, parsed; {} when there is none. */
export function parseFrontmatter(md) {
  const m = String(md).replace(/\r\n/g, "\n").match(/^---\n([\s\S]*?)\n---/);
  return m ? parseFlatYaml(m[1]) : {};
}

/**
 * An allowed origin: exact (`https://ingmmo.com`, `http://localhost:8000`) or a wildcard for any
 * subdomain (`https://*.itch.zone`, which takes `https://html-classic.itch.zone` and
 * `https://a.b.itch.zone` but not `https://itch.zone` nor `https://evil-itch.zone`). Scheme and
 * port must match too. Paths and trailing slashes are not origins and never match.
 */
export function originMatches(origin, pattern) {
  if (typeof origin !== "string" || typeof pattern !== "string") return false;
  const o = origin.trim().toLowerCase();
  const p = pattern.trim().toLowerCase().replace(/\/+$/, "");
  if (!o || o === "null" || !p) return false;
  const om = o.match(/^(https?):\/\/([a-z0-9.-]+)(:\d+)?$/);
  if (!om) return false;
  const pm = p.match(/^(https?):\/\/(\*\.)?([a-z0-9.-]+)(:\d+)?$/);
  if (!pm) return false;
  if (om[1] !== pm[1] || (om[3] || "") !== (pm[4] || "")) return false;
  const host = om[2];
  const base = pm[3];
  if (!pm[2]) return host === base;
  return host.endsWith("." + base) && host.length > base.length + 1;
}

export function originAllowed(origin, patterns) {
  return Array.isArray(patterns) && patterns.some((p) => originMatches(origin, p));
}

/** The issuers allowlist of a badge's frontmatter, as client ids. */
export function badgeIssuers(fm) {
  const v = fm && fm.issuers;
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (typeof v === "string" && v) return [v];
  return [];
}

/**
 * The checks of a public game client's award, before the badge is looked at. Returns
 * {ok: true, award} or {ok: false, status, error}. `client` is the parsed YAML (or undefined).
 */
export function checkPublicAward({ body, client, origin }) {
  if (!body || typeof body !== "object") return { ok: false, status: 400, error: "invalid JSON body" };
  const { client_id, badge_id, email_hash, evidence } = body;
  if (!client_id || !CLIENT_ID_RE.test(client_id)) {
    return { ok: false, status: 401, error: "missing Bearer token or client_id of a public client" };
  }
  if (!client || client.revoked === true) return { ok: false, status: 401, error: "unknown or revoked client" };
  if (client.public !== true) {
    return { ok: false, status: 401, error: "client is not public: use its Bearer key" };
  }
  if (!originAllowed(origin, client.origins)) {
    return { ok: false, status: 403, error: "origin not allowed for this client" };
  }
  if (body.email !== undefined) {
    return { ok: false, status: 400, error: "public clients send email_hash only, never an email" };
  }
  if (!badge_id || !BADGE_ID_RE.test(badge_id)) {
    return { ok: false, status: 400, error: "badge_id is required and must match ^[a-z0-9][a-z0-9-]{1,40}[a-z0-9]$" };
  }
  const hash = typeof email_hash === "string" ? email_hash.toLowerCase() : "";
  if (!EMAIL_HASH_RE.test(hash)) return { ok: false, status: 400, error: "email_hash must be 64 hex chars" };
  let ev;
  if (evidence !== undefined && evidence !== null && evidence !== "") {
    if (typeof evidence !== "string" || evidence.length > 300 || !/^https?:\/\/[^\s,"]+$/.test(evidence)) {
      return { ok: false, status: 400, error: "evidence must be an http(s) URL of at most 300 characters, without commas" };
    }
    ev = evidence;
  }
  return { ok: true, award: { client_id, badge_id, email_hash: hash, ...(ev ? { evidence: ev } : {}) } };
}

/**
 * Whether a badge lets this public client award it: only when its issuers name the client.
 * An empty or absent issuers list (open to any keyed client) is not enough for a public one.
 */
export function publicClientMayIssue(badgeFm, clientId) {
  return badgeIssuers(badgeFm).includes(clientId);
}

/**
 * A best-effort fixed-window counter, per Worker isolate: the fallback when the Cloudflare rate
 * limiting bindings are absent (local dev, tests). Isolates do not share it.
 */
export function memoryLimiter(limit, periodMs, now = () => Date.now()) {
  const windows = new Map();
  return {
    async limit({ key }) {
      const t = now();
      let w = windows.get(key);
      if (!w || t - w.start >= periodMs) {
        w = { start: t, count: 0 };
        windows.set(key, w);
      }
      if (windows.size > 10000) {
        for (const [k, v] of windows) if (t - v.start >= periodMs) windows.delete(k);
      }
      if (w.count >= limit) return { success: false };
      w.count++;
      return { success: true };
    },
  };
}
