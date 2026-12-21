import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactHash, artifactRepository, ARTIFACT_COMPONENTS, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { verifyFrontendSchemaSummary } from "../../ops/platform/artifact-candidate.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { checkedFixtureObservation, fixtureSourceProjection } from "./migration-fixture-source.mjs";
import { migrationFixtureDependenciesSha256 } from "./migration-fixture-dependencies.mjs";
import { migrationImageInputFingerprint, publicFrontendMigrationFixtureInputs } from "./migration-image-inputs.mjs";
import { isGithubId, isRevision } from "../../ops/platform/source-policy.mjs";

const migration = ARTIFACT_COMPONENTS.find(component => component.key === "frontendMigration");
const subject = artifactRepository(migration) + "@";
const retainedChecks = [
  "fresh-apply", "already-current", "data-bearing-upgrade", "lock-contention", "pending-chain-refusal",
  "lineage-refusal", "schema-refusal", "runtime-privilege-refusal", "tls-certificate-refusal",
  "exact-artifact-production-promotion",
];
const rawSha256 = value => typeof value === "string" && /^(?!0{64}$)[a-f0-9]{64}$/u.test(value);

function schemaImageDigest(image) {
  assert.ok(typeof image === "string" && image.startsWith(subject));
  const digest = image.slice(subject.length);
  assert.ok(isArtifactDigest(digest));
  return digest;
}

// This public subject contains only checks and digests. Retained schemas,
// routes, dependency reports and private receipts are excluded from its bytes.
export function publicMigrationSchemaBytes({ source, image, imageInputsSha256, fixtureInputsSha256, observed, artifact, summary }) {
  assert.ok(isRevision(source.commit) && isGithubId(source.ciRunId) && source.ciEvent === "push" && source.ciAttempt === 1);
  assert.ok(isArtifactDigest(imageInputsSha256) && isArtifactDigest(fixtureInputsSha256));
  const digest = schemaImageDigest(image);
  const exact = checkedFixtureObservation(observed);
  assert.equal(exact.sourceProjection, fixtureSourceProjection);
  assert.equal(exact.migrationImageDigest, digest);
  assert.equal(summary.migrationImageDigest, digest);
  const schemaBaselineSha256 = verifyFrontendSchemaSummary(summary, artifact, source.commit);
  assert.ok(rawSha256(artifact.sqlArtifactSha256) && isArtifactDigest(artifact.contractManifestSha256) &&
    artifact.contractPhase === "p2" && isArtifactDigest(artifact.phase2ContractManifestSha256));
  return Buffer.from(JSON.stringify({
    version: 1, component: migration.key, image, imageInputsSha256, fixtureInputsSha256, observed: exact,
    originalSourceCommit: source.commit, ciRunId: source.ciRunId, ciAttempt: 1, postgresMajor: 18,
    sqlArtifactSha256: artifact.sqlArtifactSha256, contractManifestSha256: artifact.contractManifestSha256,
    phase2ContractManifestSha256: artifact.phase2ContractManifestSha256, schemaBaselineSha256,
    checks: retainedChecks,
  }) + "\n");
}

export function readPublicMigrationSchema(bytes, { sourceCommit, ciRunId, image, imageInputsSha256, fixtureInputsSha256 }) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 16_384);
  const receipt = JSON.parse(bytes);
  const exact = checkedFixtureObservation(receipt.observed);
  assert.equal(exact.sourceProjection, fixtureSourceProjection);
  assert.equal(exact.migrationImageDigest, schemaImageDigest(image));
  assert.ok(isRevision(sourceCommit) && isGithubId(ciRunId) && isArtifactDigest(imageInputsSha256) && isArtifactDigest(fixtureInputsSha256));
  assert.ok(rawSha256(receipt.sqlArtifactSha256) && rawSha256(receipt.schemaBaselineSha256) &&
    isArtifactDigest(receipt.contractManifestSha256) && isArtifactDigest(receipt.phase2ContractManifestSha256));
  assert.deepEqual(receipt, {
    version: 1, component: migration.key, image, imageInputsSha256, fixtureInputsSha256, observed: exact,
    originalSourceCommit: sourceCommit, ciRunId, ciAttempt: 1, postgresMajor: 18,
    sqlArtifactSha256: receipt.sqlArtifactSha256, contractManifestSha256: receipt.contractManifestSha256,
    phase2ContractManifestSha256: receipt.phase2ContractManifestSha256, schemaBaselineSha256: receipt.schemaBaselineSha256,
    checks: retainedChecks,
  });
  assert.deepEqual(bytes, Buffer.from(JSON.stringify(receipt) + "\n"), "Exact canonical public schema evidence required");
  return { receipt, digest: artifactHash(bytes) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    assert.equal(process.argv.length, 5);
    const [fixtureImageDigest, summaryPath, output] = process.argv.slice(2);
    const frontend = process.cwd();
    const { GITHUB_EVENT_NAME: ciEvent, GITHUB_RUN_ATTEMPT, GITHUB_RUN_ID: ciRunId, SOURCE_REVISION: commit,
      FRONTEND_MIGRATION_IMAGE_DIGEST: migrationImageDigest } = process.env;
    assert.equal(process.env.TESTED_OCI, "true");
    const source = {commit,ciEvent,ciRunId,ciAttempt:Number(GITHUB_RUN_ATTEMPT)};
    const observed = {migrationImageDigest,fixtureImageDigest,sourceProjection:fixtureSourceProjection,
      installedDependenciesSha256:migrationFixtureDependenciesSha256(join(frontend,"node_modules"))};
    const summary = JSON.parse(readArtifactEvidence(summaryPath));
    const result = publicMigrationSchemaBytes({source, image: subject + migrationImageDigest, observed, summary,
      artifact: frontendMigrationArtifact(frontend),
      imageInputsSha256: migrationImageInputFingerprint(dirname(frontend), migration.key, {frontend: commit}),
      fixtureInputsSha256: publicFrontendMigrationFixtureInputs(frontend, commit, observed)});
    writeFileSync(output, result, {flag:"wx",mode:0o600});
  } catch {
    console.error("Public migration fixture evidence unavailable; full qualification retained");
    process.exitCode = 1;
  }
}
