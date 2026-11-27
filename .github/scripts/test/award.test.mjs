// node --test .github/scripts/test/  — the award workflow's issuers rules, in a scratch repo.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { applyAward } from "../apply-award.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HASH = "b".repeat(64);

async function scratch() {
  const root = await mkdtemp(join(tmpdir(), "bc-award-"));
  const put = async (p, text) => {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), text);
  };
  await put("content/badges/open.md", "---\nid: open\nissuers: []\n---\n");
  await put("content/badges/no-issuers.md", "---\nid: no-issuers\n---\n");
  await put("content/badges/opendorf-x.md", "---\nid: opendorf-x\nissuers: [opendorf]\nrepeatable: false\n---\n");
  await put("content/badges/keyed-only.md", "---\nid: keyed-only\nissuers: [ohm-crusader]\n---\n");
  await put("content/badges/manual-only.md", "---\nid: manual-only\nissuers: [manual]\n---\n");
  await put("data/clients/opendorf.yaml", "id: opendorf\npublic: true\napi_key_hash: null\norigins:\n  - \"https://ingmmo.com\"\nrevoked: false\n");
  await put("data/clients/gone.yaml", "id: gone\npublic: true\napi_key_hash: null\nrevoked: true\n");
  await put("data/clients/ohm-crusader.yaml", "id: ohm-crusader\napi_key_hash: sha256:00\nrevoked: false\n");
  return root;
}

const run = (root, payload) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [join(HERE, "../dispatch-award.mjs")], {
      env: { ...process.env, REPO_ROOT: root, PAYLOAD: JSON.stringify(payload), SENDER_LOGIN: "relay-bot" },
    }, (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
  });

test("issuers are enforced per issuer, and public clients must be named", async () => {
  const root = await scratch();
  try {
    const award = (badge_id, extra) => applyAward({ repoRoot: root, badge_id, email_hash: HASH, issued_by: "x", ...extra });
    // Manual path (no issuer given): as before.
    assert.equal((await award("open")).ok, true);
    assert.equal((await award("manual-only")).ok, true);
    assert.equal((await award("keyed-only")).ok, false);
    // A keyed client: checked against its own id now, not against "manual".
    assert.equal((await award("keyed-only", { issuer: "ohm-crusader" })).ok, true);
    assert.equal((await award("manual-only", { issuer: "ohm-crusader" })).ok, false);
    assert.equal((await award("no-issuers", { issuer: "ohm-crusader" })).ok, true);
    // A public client: only badges that name it.
    const pub = { issuer: "opendorf", public_client: true };
    assert.equal((await award("open", pub)).ok, false);
    assert.equal((await award("no-issuers", pub)).ok, false);
    assert.equal((await award("keyed-only", pub)).ok, false);
    assert.equal((await award("opendorf-x", pub)).ok, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dispatch reads publicness from the client's YAML and records the game", async () => {
  const root = await scratch();
  try {
    let r = await run(root, { badge_id: "opendorf-x", email_hash: HASH, client_id: "opendorf", evidence: "https://ingmmo.com/opendorf/" });
    assert.equal(r.ok, true, JSON.stringify(r));
    const csv = await readFile(join(root, "users/manual.csv"), "utf8");
    assert.match(csv, new RegExp(`^${HASH},opendorf-x,[^,]+,,client:opendorf \\(game\\),https://ingmmo.com/opendorf/,$`, "m"));
    r = await run(root, { badge_id: "opendorf-x", email_hash: HASH, client_id: "opendorf" });
    assert.equal(r.duplicate, true);
    // A public client cannot award an open badge, even through a dispatch.
    r = await run(root, { badge_id: "open", email_hash: HASH, client_id: "opendorf", public_client: false });
    assert.equal(r.ok, false);
    r = await run(root, { badge_id: "opendorf-x", email_hash: HASH, client_id: "gone" });
    assert.equal(r.ok, false);
    // A keyed client awards its own badge; its row stays `client:{id}`.
    r = await run(root, { badge_id: "keyed-only", email_hash: HASH, client_id: "ohm-crusader" });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.match(await readFile(join(root, "users/manual.csv"), "utf8"), /,keyed-only,[^,]+,,client:ohm-crusader,,$/m);
    r = await run(root, { badge_id: "opendorf-x", email_hash: HASH, client_id: "ohm-crusader" });
    assert.equal(r.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
