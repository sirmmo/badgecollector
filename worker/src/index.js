// badgecollector-worker — accepts Authorization: Bearer bk_* and fires
// a repository_dispatch event using the bot PAT. The Worker is the
// trust boundary that turns per-client bk_* keys into a single GitHub
// auth surface, so individual integrators never need a GitHub token.
//
// Flow:
//   POST /award
//     Authorization: Bearer bk_<base64url>
//     Body: { badge_id, email|email_hash, expires_at?, evidence? }
//   →
//   sha256(bk_*) matched against api_key_hash in data/clients/*.yaml
//   →
//   repository_dispatch with event_type=badge-award, client_id attribution
//
// The award workflow already validates badge_id/email_hash/expires_at,
// so the Worker keeps its own validation minimal and lets the workflow
// be the single source of truth.
//
// Public game clients (data/clients/{id}.yaml with `public: true`): a
// browser game cannot keep a bk_* key, so it awards without one:
//   POST /award   (no Authorization header)
//     Body: { client_id, badge_id, email_hash, evidence? }
//   accepted only when
//     - client_id names a public client that is not revoked,
//     - the request's Origin matches one of the client's `origins`
//       (exact, or https://*.example.com for any subdomain),
//     - the badge exists and its `issuers` names the client explicitly
//       (an empty or absent issuers list is not enough),
//     - it carries email_hash, never a raw email,
//     - it is within the rate limits, per IP and per client.
//   The dispatch-award workflow records these awards as reported by the
//   game (issued_by `client:{id} (game)`), and checks issuers again.

import {
  checkPublicAward,
  memoryLimiter,
  parseFlatYaml,
  parseFrontmatter,
  publicClientMayIssue,
  BADGE_ID_RE,
} from "./public.js";

const HEADERS_JSON = { "Content-Type": "application/json" };
const HEADERS_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
  // Wavedash runs games cross-origin isolated (COEP require-corp): every
  // server a game talks to must send this too, error responses included.
  "Cross-Origin-Resource-Policy": "cross-origin",
};

let clientCache = { fetchedAt: 0, byHash: {}, publicById: {} };
// badge_id → { fetchedAt, fm } (fm null when the badge does not exist).
const badgeCache = new Map();
// Best-effort per-isolate limits, used when the Cloudflare rate limiting
// bindings (RL_PUBLIC_IP, RL_PUBLIC_CLIENT in wrangler.toml) are absent.
const fallbackLimiters = {};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...HEADERS_JSON, ...HEADERS_CORS },
  });
}

async function sha256Hex(text) {
  const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function githubHeaders(env, accept) {
  return {
    Accept: accept,
    "User-Agent": "badgecollector-worker",
    // Authenticated reads get GitHub's 5000/h instead of 60/h per IP.
    ...(env && env.GH_BOT_PAT ? { Authorization: `Bearer ${env.GH_BOT_PAT}` } : {}),
  };
}

async function fetchClients(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/data/clients`, {
    headers: githubHeaders(null, "application/vnd.github+json"),
  });
  if (!res.ok) {
    throw new Error(`GitHub contents API ${res.status}`);
  }
  const items = await res.json();

  const byHash = {};
  const publicById = {};
  for (const item of items) {
    if (!item.name.endsWith(".yaml")) continue;
    const yamlRes = await fetch(item.download_url, {
      headers: { "User-Agent": "badgecollector-worker" },
    });
    if (!yamlRes.ok) continue;
    const yaml = await yamlRes.text();
    const parsed = parseFlatYaml(yaml);
    if (parsed.public === true) {
      const id = item.name.replace(/\.yaml$/, "");
      publicById[id] = {
        client_id: id,
        public: true,
        revoked: parsed.revoked === true,
        name: typeof parsed.name === "string" ? parsed.name : id,
        origins: Array.isArray(parsed.origins) ? parsed.origins : [],
      };
    }
    const hashMatch = yaml.match(/^api_key_hash:\s*sha256:([0-9a-f]{64})/m);
    const revoked = /^revoked:\s*true/m.test(yaml);
    if (!hashMatch || revoked) continue;
    const schemeMatch = yaml.match(/^hash_scheme:\s*(\S+)/m);
    byHash[hashMatch[1]] = {
      client_id: item.name.replace(/\.yaml$/, ""),
      hash_scheme: schemeMatch ? schemeMatch[1] : "hmac",
    };
  }
  return { byHash, publicById };
}

async function loadClients(env) {
  const ttl = parseInt(env.CLIENT_CACHE_TTL_MS || "60000", 10);
  if (Date.now() - clientCache.fetchedAt >= ttl) {
    const { byHash, publicById } = await fetchClients(env.GH_REPO);
    clientCache = { fetchedAt: Date.now(), byHash, publicById };
  }
  return clientCache;
}

async function getClients(env) {
  return (await loadClients(env)).byHash;
}

// A badge's frontmatter through the GitHub contents API, cached like the
// clients (a missing badge is cached as null).
async function getBadge(env, badgeId) {
  if (!BADGE_ID_RE.test(badgeId)) return null;
  const ttl = parseInt(env.BADGE_CACHE_TTL_MS || env.CLIENT_CACHE_TTL_MS || "60000", 10);
  const hit = badgeCache.get(badgeId);
  if (hit && Date.now() - hit.fetchedAt < ttl) return hit.fm;
  const url = `https://api.github.com/repos/${env.GH_REPO}/contents/content/badges/${badgeId}.md`;
  let res = await fetch(url, { headers: githubHeaders(env, "application/vnd.github.raw+json") });
  // A token GitHub refuses still leaves the public, unauthenticated read.
  if ((res.status === 401 || res.status === 403) && env.GH_BOT_PAT) {
    res = await fetch(url, { headers: githubHeaders(null, "application/vnd.github.raw+json") });
  }
  let fm;
  if (res.status === 404) fm = null;
  else if (!res.ok) throw new Error(`GitHub contents API ${res.status}`);
  else fm = parseFrontmatter(await res.text());
  if (badgeCache.size > 2000) badgeCache.clear();
  badgeCache.set(badgeId, { fetchedAt: Date.now(), fm });
  return fm;
}

// One rate limit check: the Cloudflare binding when bound, else the
// per-isolate fallback with the same numbers.
async function underLimit(env, binding, key, fallbackLimit) {
  const rl = env[binding];
  if (rl && typeof rl.limit === "function") {
    try {
      const { success } = await rl.limit({ key });
      return success;
    } catch {
      // A failing limiter must not open the gate: fall back below.
    }
  }
  if (!fallbackLimiters[binding]) {
    fallbackLimiters[binding] = memoryLimiter(fallbackLimit, 60000);
  }
  return (await fallbackLimiters[binding].limit({ key })).success;
}

async function dispatch(env, client_payload) {
  return fetch(`https://api.github.com/repos/${env.GH_REPO}/dispatches`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.GH_BOT_PAT}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "badgecollector-worker",
    },
    body: JSON.stringify({
      event_type: env.DISPATCH_EVENT_TYPE || "badge-award",
      client_payload,
    }),
  });
}

// POST /award without a Bearer key: a public game client.
async function handlePublicAward(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await underLimit(env, "RL_PUBLIC_IP", `ip:${ip}`, 20))) {
    return json({ ok: false, error: "rate limit exceeded, try again in a minute" }, 429);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON body" }, 400);
  }
  if (!body || typeof body !== "object" || !body.client_id) {
    return json({ ok: false, error: "missing Bearer token" }, 401);
  }

  let clients;
  try {
    clients = await loadClients(env);
  } catch (e) {
    return json({ ok: false, error: `client registry unavailable: ${e.message}` }, 503);
  }
  const checked = checkPublicAward({
    body,
    client: clients.publicById[body.client_id],
    origin: req.headers.get("Origin"),
  });
  if (!checked.ok) return json({ ok: false, error: checked.error }, checked.status);
  const award = checked.award;

  if (!(await underLimit(env, "RL_PUBLIC_CLIENT", `client:${award.client_id}`, 60))) {
    return json({ ok: false, error: "rate limit exceeded for this client, try again in a minute" }, 429);
  }

  let badge;
  try {
    badge = await getBadge(env, award.badge_id);
  } catch (e) {
    return json({ ok: false, error: `badge catalog unavailable: ${e.message}` }, 503);
  }
  if (!badge) return json({ ok: false, error: `badge "${award.badge_id}" does not exist` }, 404);
  if (!publicClientMayIssue(badge, award.client_id)) {
    return json({ ok: false, error: `badge "${award.badge_id}" does not list ${award.client_id} in its issuers` }, 403);
  }

  if (!env.GH_BOT_PAT) {
    return json({ ok: false, error: "GH_BOT_PAT secret not configured" }, 500);
  }
  const dispatchRes = await dispatch(env, { ...award, public_client: true });
  if (dispatchRes.status !== 204) {
    const text = await dispatchRes.text().catch(() => "");
    return json(
      { ok: false, error: `dispatch failed (${dispatchRes.status})`, detail: text.slice(0, 300) },
      502,
    );
  }

  return json({
    ok: true,
    client_id: award.client_id,
    badge_id: award.badge_id,
    email_hash: award.email_hash,
    reported_by: award.client_id,
    recipient_page: `https://badgecollector.org/m/${award.email_hash}/`,
    accepted_at: new Date().toISOString(),
  });
}

async function handleAward(req, env) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth) return handlePublicAward(req, env);
  if (!auth.startsWith("Bearer ")) {
    return json({ ok: false, error: "missing Bearer token" }, 401);
  }
  const apiKey = auth.slice(7).trim();
  if (!/^bk_[A-Za-z0-9_-]+$/.test(apiKey)) {
    return json({ ok: false, error: "invalid token format" }, 401);
  }

  const candidateHash = await sha256Hex(apiKey);
  let clients;
  try {
    clients = await getClients(env);
  } catch (e) {
    return json({ ok: false, error: `client registry unavailable: ${e.message}` }, 503);
  }
  const client = clients[candidateHash];
  if (!client) {
    return json({ ok: false, error: "unknown or revoked key" }, 401);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ ok: false, error: "invalid JSON body" }, 400);
  }

  const { badge_id, email, expires_at, evidence } = body;
  if (!badge_id || !/^[a-z0-9][a-z0-9-]{1,40}[a-z0-9]$/.test(badge_id)) {
    return json({ ok: false, error: "badge_id is required and must match ^[a-z0-9][a-z0-9-]{1,40}[a-z0-9]$" }, 400);
  }

  let email_hash = body.email_hash;
  if (!email_hash && email) {
    email_hash = await sha256Hex(email.trim().toLowerCase().normalize("NFC"));
  }
  if (!email_hash) {
    return json({ ok: false, error: "email or email_hash is required" }, 400);
  }
  email_hash = email_hash.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(email_hash)) {
    return json({ ok: false, error: "email_hash must be 64 hex chars" }, 400);
  }

  if (!env.GH_BOT_PAT) {
    return json({ ok: false, error: "GH_BOT_PAT secret not configured" }, 500);
  }

  const dispatchRes = await dispatch(env, {
    badge_id,
    email_hash,
    ...(expires_at ? { expires_at } : {}),
    ...(evidence ? { evidence } : {}),
    client_id: client.client_id,
  });

  if (dispatchRes.status !== 204) {
    const text = await dispatchRes.text().catch(() => "");
    return json(
      { ok: false, error: `dispatch failed (${dispatchRes.status})`, detail: text.slice(0, 300) },
      502,
    );
  }

  return json({
    ok: true,
    client_id: client.client_id,
    badge_id,
    email_hash,
    recipient_page: `https://badgecollector.org/m/${email_hash}/`,
    accepted_at: new Date().toISOString(),
  });
}

function handleHealth(env) {
  return json({
    ok: true,
    cache_age_ms: clientCache.fetchedAt ? Date.now() - clientCache.fetchedAt : null,
    clients_cached: Object.keys(clientCache.byHash).length,
    public_clients_cached: Object.keys(clientCache.publicById).length,
    badges_cached: badgeCache.size,
    rate_limit: env.RL_PUBLIC_IP && env.RL_PUBLIC_CLIENT ? "cloudflare" : "in-memory (best effort)",
    repo: env.GH_REPO,
  });
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: HEADERS_CORS });
    }
    const url = new URL(req.url);
    if (url.pathname === "/award" && req.method === "POST") return handleAward(req, env);
    if (url.pathname === "/healthz") return handleHealth(env);
    if (url.pathname === "/") return json({ ok: true, service: "badgecollector-worker" });
    return json({ ok: false, error: "not found" }, 404);
  },
};

// For tests: forget every cache and fallback limiter.
export function _resetForTests() {
  clientCache = { fetchedAt: 0, byHash: {}, publicById: {} };
  badgeCache.clear();
  for (const k of Object.keys(fallbackLimiters)) delete fallbackLimiters[k];
}
