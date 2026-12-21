import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function keyBytes(key) {
  if (!/^[a-f0-9]{64}$/u.test(key ?? "")) throw new Error("Dedicated ephemeral handoff key required");
  return Buffer.from(key, "hex");
}

export function handoffContext(env, selected) {
  return Buffer.from(JSON.stringify(["ephemeral-host-v1", env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT,
    selected.workflow.runId, selected.workflow.attempt, selected.candidateSha256]));
}

export function sealHandoff(value, key, context) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyBytes(key), iv);
  cipher.setAAD(context);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function openHandoff(bytes, key, context, maxBytes = 16_384) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes > 512 * 1024 || bytes.length < 29 || bytes.length > maxBytes) throw new Error("Ephemeral handoff length refused");
  const cipher = createDecipheriv("aes-256-gcm", keyBytes(key), bytes.subarray(0, 12));
  cipher.setAAD(context);
  cipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8"));
}
