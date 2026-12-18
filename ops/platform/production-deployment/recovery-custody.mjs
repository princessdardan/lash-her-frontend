import { sign } from "node:crypto";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { PRODUCTION_CLUSTER, same, stableJson, verifyOperatorEnvelope } from "./policy.mjs";

const kind = "production-checkpoint-custody";
const lifetime = 15 * 60_000;

function check(point, base, source, destination, now) {
  const age = now - Date.parse(point?.createdAt);
  if (!isDigest(source) || !isDigest(destination) || source === destination ||
    point?.version !== 1 || point.systemIdentifier !== PRODUCTION_CLUSTER || !(age >= 0 && age <= lifetime) ||
    !/^lash_release_[a-z0-9_]{1,46}$/u.test(point.name ?? "") || !same(point.base, base) ||
    !Array.isArray(point.wal) || point.wal.length < 1 || point.wal.length > 256) {
    throw new Error("Exact recent checkpoint custody for a separate restore machine required");
  }
}

export function sealCheckpointCustody({ checkpoint, base, source, destination }, key, now = Date.now()) {
  check(checkpoint, base, source, destination, now);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Separate Ed25519 checkpoint custody key required");
  const payload = { version: 1, checkpoint, base, source, destination };
  const signature = sign(null, Buffer.from(stableJson([1, kind, payload])), key).toString("base64url");
  return { version: 1, kind, payload, signature };
}

export function openCheckpointCustody(envelope, { publicKey, source, destination }, now = Date.now()) {
  const values = verifyOperatorEnvelope(envelope, publicKey, kind);
  if (values.version !== 1 || values.source !== source || values.destination !== destination) {
    throw new Error("Checkpoint custody machine identities differ");
  }
  check(values.checkpoint, values.base, source, destination, now);
  return { checkpoint: values.checkpoint, baseRecord: values.base };
}
