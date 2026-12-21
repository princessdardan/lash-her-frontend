import assert from "node:assert/strict";
import { sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { bindFrontendSchemaEvidence } from "../../ops/platform/artifact-candidate.mjs";
import { assertOwnedIdentityReceipt } from "../../ops/platform/harness/owned-frontend-identity-receipt.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { frontendWriterSource } from "../../ops/platform/frontend-writer-source.mjs";
import { assertSourceCheckout } from "../../ops/platform/source-checkout.mjs";
import { frontendMigrationFixtureInputFingerprint } from "./migration-image-inputs.mjs";
import { checkedFixtureObservation } from "./migration-fixture-source.mjs";

export function currentWriterInventoryEvidence(directory, sourceCommit) {
  assertSourceCheckout(directory, sourceCommit);
  return { sourceCommit, sourceManifestSha256: frontendWriterSource(directory).sourceManifestSha256 };
}

// This function assembles evidence for an actual successful fixture exercise
// in the same protected qualification invocation. It never marks reuse.
export function exercisedMigrationFixtureProof({ sourceRoot, revisions, observed, rehearsal, producerSource = revisions.frontend }) {
  const frontend = sourceDirectory(sourceRoot, "frontend");
  const writer = currentWriterInventoryEvidence(frontend, revisions.frontend);
  const exact = checkedFixtureObservation(observed);
  assertOwnedIdentityReceipt(rehearsal.identityRoutes, { major: 18, sourceManifestSha256: writer.sourceManifestSha256 });
  const { candidateRehearsalSha256 } = bindFrontendSchemaEvidence(undefined, rehearsal,
    frontendMigrationArtifact(frontend), producerSource, exact.migrationImageDigest);
  return { version: 1, mode: "exercised", inputsSha256: frontendMigrationFixtureInputFingerprint(sourceRoot, revisions, exact),
    rehearsalSha256: candidateRehearsalSha256, writerSourceSha256: writer.sourceManifestSha256, observed: exact };
}
