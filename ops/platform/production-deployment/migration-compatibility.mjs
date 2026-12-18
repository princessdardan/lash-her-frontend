import { isDigest } from "../ephemeral-staging/policy.mjs";
import { SELECTED_SERVICES, same, sha256, verifyOperatorEnvelope } from "./policy.mjs";

// Automatic SQL is intentionally a narrow subset. Compatibility qualification
// still needs a representative old-runtime rehearsal and verified schema.
const additiveColumn = /^ALTER\s+TABLE\s+(?:(?:"public"|public)\.)?(?:"[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)\s+ADD\s+COLUMN\s+(?:"[a-z_][a-z0-9_]*"|[a-z_][a-z0-9_]*)\s+(?:text|uuid|bigint|integer|boolean|jsonb|timestamp\s+with\s+time\s+zone|timestamptz)\s*;$/iu;

export async function verifyAutomaticForwardSql(binding, migration, readSql) {
  for (const [service, row] of Object.entries(migration)) {
    for (const artifact of row.pending) {
      const bytes = await readSql({ service, tag: artifact.tag, sourceCommit: binding.sources[service].commit,
        image: binding.images[`${service}Migration`] });
      if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 64_000 ||
        sha256(bytes) !== artifact.sqlSha256 || artifact.compatibility !== "backward-compatible") {
        throw new Error("Approved migration bytes differ");
      }
      const statements = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim().split("--> statement-breakpoint");
      if (!statements.every(statement => additiveColumn.test(statement.trim()))) {
        throw new Error("SQL outside automatic forward migration scope");
      }
    }
  }
}

export function verifyRollbackCompatibility(bytes, publicKey, { binding, forwardImages, fallbackImages,
  forwardFrontendCommit, fallbackFrontend, frontendExecutables, now = Date.now() }) {
  const proof = verifyOperatorEnvelope(JSON.parse(bytes), publicKey, "production-rollback-compatibility");
  const age = now - Date.parse(proof.verifiedAt);
  if (proof.version !== 1 || proof.releaseId !== binding.releaseId || proof.candidateSha256 !== binding.candidateSha256 ||
    !(age >= 0 && age < 26 * 3600_000) || !same(proof.forwardImages, forwardImages) || !same(proof.fallbackImages, fallbackImages) ||
    proof.forwardFrontendCommit !== forwardFrontendCommit || !same(proof.fallbackFrontend, fallbackFrontend) ||
    (frontendExecutables !== undefined && !same(proof.frontendExecutables, frontendExecutables)) ||
    proof.oldAndNewRuntimePassed !== true || proof.backwardCompatible !== true || proof.databaseRestore !== false ||
    Object.keys(proof.postMigrationJournals ?? {}).length !== SELECTED_SERVICES.length ||
    !SELECTED_SERVICES.every(name => isDigest(proof.postMigrationJournals[name]))) {
    throw new Error("Qualified application rollback evidence required");
  }
  return proof;
}
