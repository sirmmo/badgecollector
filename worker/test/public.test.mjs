// node --test worker/test/  — the relay's public game client path: the pure checks, and the
// Worker's fetch handler end to end with GitHub stubbed (no network, no wrangler).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  originMatches,
  originAllowed,
  parseFlatYaml,
  parseFrontmatter,
  checkPublicAward,
  publicClientMayIssue,
  memoryLimiter,
} from "../src/public.js";
import worker, { _resetForTests } from "../src/index.js";

test("origins match exactly, or any subdomain of a wildcard", () => {
  assert.ok(originMatches("https://ingmmo.com", "https://ingmmo.com"));
  assert.ok(originMatches("https://INGMMO.com", "https://ingmmo.com/"));
  assert.ok(!originMatches("http://ingmmo.com", "https://ingmmo.com"));
  assert.ok(!originMatches("https://ingmmo.com:8443", "https://ingmmo.com"));
  assert.ok(originMatches("http://localhost:8000", "http://localhost:8000"));
  assert.ok(!originMatches("https://evil-ingmmo.com", "https://ingmmo.com"));
  assert.ok(!originMatches("https://ingmmo.com.evil.test", "https://ingmmo.com"));
  assert.ok(originMatches("https://html-classic.itch.zone", "https://*.itch.zone"));
  assert.ok(originMatches("https://a.b.itch.zone", "https://*.itch.zone"));
  assert.ok(!originMatches("https://itch.zone", "https://*.itch.zone"));
  assert.ok(!originMatches("https://evilitch.zone", "https://*.itch.zone"));
  assert.ok(!originMatches("https://x.itch.zone.evil.test", "https://*.itch.zone"));
  assert.ok(originMatches("https://abc123.builds.wavedashcdn.com", "https://*.builds.wavedashcdn.com"));
  assert.ok(!originMatches("null", "https://*.itch.zone"));
  assert.ok(!originMatches(null, "https://ingmmo.com"));
  assert.ok(!originMatches("https://ingmmo.com/path", "https://ingmmo.com"));
  assert.ok(!originMatches("https://ingmmo.com", "https://*"));
  assert.ok(originAllowed("https://ingmmo.com", ["https://*.itch.zone", "https://ingmmo.com"]));
  assert.ok(!originAllowed("https://ingmmo.com", undefined));
});

test("client YAML and badge frontmatter are read", () => {
  const yaml = [
    "id: opendorf",
    'name: "OpenDorf"',
    "# a comment",
    "public: true",
    "api_key_hash: null",
    "origins:",
    '  - "https://ingmmo.com"',
    "  - https://*.itch.zone # itch",
    "created_at: 2026-11-27",
    "revoked: false",
  ].join("\n");
  const c = parseFlatYaml(yaml);
  assert.equal(c.public, true);
  assert.equal(c.revoked, false);
  assert.equal(c.api_key_hash, null);
  assert.equal(c.name, "OpenDorf");
  assert.deepEqual(c.origins, ["https://ingmmo.com", "https://*.itch.zone"]);
  assert.deepEqual(parseFlatYaml("origins: [\"https://a.test\", https://b.test]").origins, ["https://a.test", "https://b.test"]);
  const fm = parseFrontmatter("---\nid: x\nissuers: [opendorf, other]\ncriteria: >\n  Long text\n  here.\nrepeatable: false\n---\nbody");
  assert.deepEqual(fm.issuers, ["opendorf", "other"]);
  assert.equal(fm.criteria, "Long text here.");
  assert.equal(fm.repeatable, false);
  assert.ok(publicClientMayIssue(fm, "opendorf"));
  assert.ok(!publicClientMayIssue(fm, "pachino64"));
  assert.ok(!publicClientMayIssue(parseFrontmatter("---\nissuers: []\n---"), "opendorf"));
  assert.ok(!publicClientMayIssue(parseFrontmatter("---\nid: x\n---"), "opendorf"));
});

const HASH = "a".repeat(64);
const CLIENT = { public: true, revoked: false, origins: ["https://ingmmo.com"] };

test("a public award is checked before anything is fetched", () => {
  const ok = (body, client = CLIENT, origin = "https://ingmmo.com") => checkPublicAward({ body, client, origin });
  const good = { client_id: "opendorf", badge_id: "opendorf-renowned", email_hash: HASH.toUpperCase(), evidence: "https://ingmmo.com/opendorf/" };
  assert.deepEqual(ok(good), { ok: true, award: { ...good, email_hash: HASH } });
  assert.equal(ok(good, null).status, 401);
  assert.equal(ok(good, { ...CLIENT, revoked: true }).status, 401);
  assert.equal(ok(good, { ...CLIENT, public: false }).status, 401);
  assert.equal(ok(good, CLIENT, "https://evil.test").status, 403);
  assert.equal(ok(good, CLIENT, null).status, 403);
  assert.equal(ok({ ...good, email: "a@b.c" }).status, 400);
  assert.equal(ok({ ...good, email_hash: undefined, email: "a@b.c" }).status, 400);
  assert.equal(ok({ ...good, email_hash: "abc" }).status, 400);
  assert.equal(ok({ ...good, badge_id: "Bad_Id" }).status, 400);
  assert.equal(ok({ ...good, evidence: "javascript:alert(1)" }).status, 400);
  assert.equal(ok({ ...good, evidence: "https://a.test/x,y" }).status, 400);
  assert.equal(ok({ ...good, client_id: "X" }).status, 401);
  assert.ok(ok({ ...good, evidence: undefined }).ok);
});

test("the in-memory limiter counts per key and per window", async () => {
  let t = 0;
  const l = memoryLimiter(2, 60000, () => t);
  assert.ok((await l.limit({ key: "a" })).success);
  assert.ok((await l.limit({ key: "a" })).success);
  assert.ok(!(await l.limit({ key: "a" })).success);
  assert.ok((await l.limit({ key: "b" })).success);
  t = 60000;
  assert.ok((await l.limit({ key: "a" })).success);
});

// ---- The Worker end to end, with GitHub stubbed. ----

const REPO = "sirmmo/badgecollector";
const files = {
  "data/clients/opendorf.yaml": "id: opendorf\nname: \"OpenDorf\"\npublic: true\napi_key_hash: null\norigins:\n  - \"https://ingmmo.com\"\n  - \"https://*.itch.zone\"\nrevoked: false\n",
  "data/clients/gone.yaml": "id: gone\npublic: true\napi_key_hash: null\norigins: [\"https://ingmmo.com\"]\nrevoked: true\n",
  // sha256("bk_test")
  "data/clients/keyed.yaml": "id: keyed\napi_key_hash: sha256:b9ea9a069e1c3d119069883debdf80af44b84dda0c2311afc2728aea4a9a3a88\nhash_scheme: hmac\nrevoked: false\n",
  "content/badges/opendorf-renowned.md": "---\nid: opendorf-renowned\nissuers: [opendorf]\nrepeatable: false\n---\n",
  "content/badges/early-adopter.md": "---\nid: early-adopter\nname: Early Adopter\n---\n",
  "content/badges/other-game-badge.md": "---\nid: other-game-badge\nissuers: [pachino64]\n---\n",
};
let calls;
let dispatched;

beforeEach(() => {
  _resetForTests();
  calls = [];
  dispatched = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push(u);
    const api = `https://api.github.com/repos/${REPO}/contents/`;
    if (u === api + "data/clients") {
      return Response.json(Object.keys(files).filter((f) => f.startsWith("data/clients/"))
        .map((f) => ({ name: f.split("/").pop(), download_url: "https://raw.test/" + f })));
    }
    if (u.startsWith("https://raw.test/")) return new Response(files[u.slice(17)] ?? "", { status: files[u.slice(17)] ? 200 : 404 });
    if (u.startsWith(api + "content/badges/")) {
      const f = u.slice(api.length);
      return files[f] ? new Response(files[f]) : new Response("{}", { status: 404 });
    }
    if (u === `https://api.github.com/repos/${REPO}/dispatches`) {
      dispatched.push(JSON.parse(init.body));
      return new Response(null, { status: 204 });
    }
    return new Response("unexpected " + u, { status: 500 });
  };
});

const env = { GH_REPO: REPO, GH_BOT_PAT: "ghp_test", DISPATCH_EVENT_TYPE: "badge-award" };
function award(body, { origin = "https://ingmmo.com", ip = "1.2.3.4", auth } = {}) {
  const headers = { "Content-Type": "application/json", "CF-Connecting-IP": ip };
  if (origin) headers.Origin = origin;
  if (auth) headers.Authorization = auth;
  return worker.fetch(new Request("https://relay.test/award", { method: "POST", headers, body: JSON.stringify(body) }), env);
}
const body = { client_id: "opendorf", badge_id: "opendorf-renowned", email_hash: HASH, evidence: "https://ingmmo.com/opendorf/" };

test("a public game client awards a badge that names it, from its origin", async () => {
  const r = await award(body);
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.reported_by, "opendorf");
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0].client_payload, { ...body, public_client: true });
  assert.equal(dispatched[0].event_type, "badge-award");
  // An itch.io page is let in by the wildcard.
  assert.equal((await award(body, { origin: "https://html-classic.itch.zone" })).status, 200);
});

test("public awards are refused unless every rule holds", async () => {
  const status = async (b, o) => (await award(b, o)).status;
  assert.equal(await status(body, { origin: "https://evil.test" }), 403);
  assert.equal(await status(body, { origin: null }), 403);
  assert.equal(await status({ ...body, client_id: "gone" }), 401);
  assert.equal(await status({ ...body, client_id: "keyed" }), 401);
  assert.equal(await status({ ...body, client_id: "nobody" }), 401);
  assert.equal(await status({ ...body, badge_id: "early-adopter" }), 403); // no issuers: not enough
  assert.equal(await status({ ...body, badge_id: "other-game-badge" }), 403);
  assert.equal(await status({ ...body, badge_id: "no-such-badge" }), 404);
  assert.equal(await status({ ...body, email: "a@b.c" }), 400);
  assert.equal(await status({ badge_id: "opendorf-renowned", email_hash: HASH }), 401);
  assert.equal(dispatched.length, 0);
});

test("public awards are rate limited per IP and per client (in-memory fallback)", async () => {
  let ok = 0;
  let limited = 0;
  for (let i = 0; i < 25; i++) {
    const s = (await award(body, { ip: "9.9.9.9" })).status;
    if (s === 200) ok++;
    if (s === 429) limited++;
  }
  assert.equal(ok, 20);
  assert.equal(limited, 5);
  // Other IPs go on until the client's own limit (60 a minute).
  let more = 0;
  for (let i = 0; i < 50; i++) if ((await award(body, { ip: `10.0.0.${i}` })).status === 200) more++;
  assert.equal(ok + more, 60);
});

test("the Cloudflare rate limiting bindings are used when bound", async () => {
  const seen = [];
  const deny = { limit: async ({ key }) => { seen.push(key); return { success: false }; } };
  const r = await worker.fetch(new Request("https://relay.test/award", {
    method: "POST",
    headers: { Origin: "https://ingmmo.com", "CF-Connecting-IP": "5.5.5.5" },
    body: JSON.stringify(body),
  }), { ...env, RL_PUBLIC_IP: deny, RL_PUBLIC_CLIENT: deny });
  assert.equal(r.status, 429);
  assert.deepEqual(seen, ["ip:5.5.5.5"]);
});

test("badges and clients are cached", async () => {
  await award(body);
  await award(body);
  assert.equal(calls.filter((u) => u.includes("/contents/content/badges/")).length, 1);
  assert.equal(calls.filter((u) => u.endsWith("/contents/data/clients")).length, 1);
});

test("keyed clients go through as before", async () => {
  const r = await award({ badge_id: "early-adopter", email: "Someone@Example.com" }, { auth: "Bearer bk_wrong", origin: null });
  assert.equal(r.status, 401);
  assert.equal((await award(body, { auth: "Basic x" })).status, 401);
  assert.equal(dispatched.length, 0);
  // The right key: any origin, a raw email hashed by the Worker, no issuers check here (the
  // workflow checks issuers for keyed clients).
  const ok = await award({ badge_id: "early-adopter", email: " Someone@Example.com" }, { auth: "Bearer bk_test", origin: null });
  const j = await ok.json();
  assert.equal(ok.status, 200, JSON.stringify(j));
  assert.equal(j.client_id, "keyed");
  assert.deepEqual(Object.keys(dispatched[0].client_payload).sort(), ["badge_id", "client_id", "email_hash"]);
  assert.equal(calls.filter((u) => u.includes("/content/badges/")).length, 0);
});

test("preflight answers CORS and CORP", async () => {
  const r = await worker.fetch(new Request("https://relay.test/award", { method: "OPTIONS" }), env);
  assert.equal(r.status, 204);
  assert.equal(r.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(r.headers.get("Cross-Origin-Resource-Policy"), "cross-origin");
});
