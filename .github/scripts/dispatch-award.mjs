// Repository_dispatch path: parses client_payload from env and applies the award.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyAward } from "./apply-award.mjs";
import { isValidClientId } from "./parse-issue.mjs";

const REPO_ROOT = process.env.REPO_ROOT || process.cwd();
const SENDER = process.env.SENDER_LOGIN || "unknown";

function emit(result) {
  console.log(JSON.stringify(result));
  process.exit(0);
}

async function main() {
  const payloadRaw = process.env.PAYLOAD;
  if (!payloadRaw) emit({ ok: false, errors: ["PAYLOAD env var not set"] });

  let payload;
  try {
    payload = JSON.parse(payloadRaw);
  } catch (e) {
    emit({ ok: false, errors: [`PAYLOAD is not valid JSON: ${e.message}`] });
  }

  // issued_by attribution: client-supplied client_id if present, else the
  // GitHub identity that fired the dispatch. Client_id is self-reported,
  // not cryptographically verified — fine-grained PATs scoped per client
  // is the recommended trust boundary.
  //
  // Whether the client is a public game client is read from its YAML in
  // this checkout, never from the payload. A public client's awards are
  // recorded as reported by the game: `client:{id} (game)`.
  const clientId = payload.client_id || null;
  if (clientId && !isValidClientId(clientId)) emit({ ok: false, errors: [`client_id "${clientId}" is invalid`] });
  const publicClient = clientId ? await isPublicClient(clientId) : false;
  if (publicClient === "revoked") emit({ ok: false, errors: [`client "${clientId}" is revoked`] });
  const issued_by = clientId
    ? `client:${clientId}${publicClient ? " (game)" : ""}`
    : `gh:${SENDER}`;

  const result = await applyAward({
    repoRoot: REPO_ROOT,
    badge_id: payload.badge_id,
    email_hash: payload.email_hash,
    expires_at: payload.expires_at || null,
    evidence: payload.evidence || null,
    issued_by,
    issuer: clientId || "manual",
    public_client: publicClient === true,
  });
  emit(result);
}

// true for a public game client, "revoked" for a revoked one, else false.
async function isPublicClient(clientId) {
  let yaml;
  try {
    yaml = await readFile(join(REPO_ROOT, "data/clients", `${clientId}.yaml`), "utf8");
  } catch {
    return false;
  }
  if (!/^public:\s*true\b/m.test(yaml)) return false;
  return /^revoked:\s*true\b/m.test(yaml) ? "revoked" : true;
}

main().catch((e) => emit({ ok: false, errors: [`Internal error: ${e.message}`] }));
