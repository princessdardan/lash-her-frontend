import assert from "node:assert/strict";
import { artifactHash, artifactRepository, ARTIFACT_COMPONENTS, isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { frontendWriterInventory } from "../../ops/platform/frontend-writer-inventory.mjs";
import { assertSourceCheckout } from "../../ops/platform/source-checkout.mjs";
import { PRIVATE_FRONTEND_WORKFLOW, SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { readHistoricalSignedFrontendCi } from "./automatic-frontend-publisher.mjs";
import { assertOneSuccessfulStep, verifyExactReleaseRun } from "./automatic-private-release.mjs";
import { migrationImageInputFingerprint, publicFrontendMigrationFixtureTransition } from "./migration-image-inputs.mjs";
import { migrationImageSelectionBytes } from "./migration-image-selection.mjs";
import { verifyFrontendImageIndexEvidence, verifyPublicMigrationSchemaAttestation } from "./private-image-evidence.mjs";
import { fixtureSourceProjection } from "./migration-fixture-source.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";

const component = ARTIFACT_COMPONENTS.find(item => item.key === "frontendMigration");
const repository = SOURCE_REPOSITORIES.frontend;

export async function verifyOriginalMigrationPublisher(api, original) {
  assert.equal(original.sourceCommit, undefined, "Historical migration origin must bind its own signed source revision");
  const source = original.commit;
  const ci = await readHistoricalSignedFrontendCi(api, source);
  const run = await verifyExactReleaseRun(api, original, "frontend", PRIVATE_FRONTEND_WORKFLOW, false, true);
  const base = "/repos/" + repository;
  const tested = await api(base + "/actions/runs/" + ci.ciRunId);
  assert.ok(Number.isFinite(Date.parse(tested.updated_at)) && Date.parse(run.created_at) >= Date.parse(tested.updated_at));
  const listing = await api(base + `/actions/runs/${original.runId}/attempts/1/jobs?per_page=10`);
  assert.ok(listing.total_count === 2 && listing.jobs?.length === 2);
  assert.deepEqual(listing.jobs.map(job => job.name).sort(), ["build (frontend-migration)", "build (gateway)"]);
  const migration = listing.jobs.find(job => job.name === "build (frontend-migration)");
  assert.ok(String(migration.run_id) === original.runId && migration.run_attempt === 1 &&
    migration.head_sha === original.commit && migration.status === "completed" && migration.conclusion === "success");
  for (const name of ["Verify signed frontend main and exact successful CI", "Verify the native runtime and enforce HIGH/CRITICAL scan",
    "Publish and verify the exact frontend index", "Recheck automatic authority before signing", "Attest the exact frontend index"]) {
    assertOneSuccessfulStep(migration, name);
  }
  const actualBuild = migration.steps.filter(step => step.name === "Build the public source without publishing" ||
    step.name === "Restore the exact tested OCI archive");
  assert.ok(actualBuild.length === 2 && actualBuild.every(step => step.status === "completed") &&
    actualBuild.map(step => step.conclusion).sort().join(",") === "skipped,success",
    "Original migration producer must have built or restored the tested image");
  return ci;
}

// The owning workflow must independently admit its current revision before
// using this plan. The original image and its original provenance never change.
export async function verifyMigrationImageReusePlan({ api, sourceRoot, revisions, current, original, index, bundle, trust, fetchManifest, fetchBlob }) {
  const digest = artifactHash(index);
  const source = original.sourceCommit ?? original.commit;
  const selected = current.sourceCommit ?? current.commit;
  assert.equal(revisions.frontend, selected);
  const image = artifactRepository(component) + "@" + digest;
  const inputsSha256 = migrationImageInputFingerprint(sourceRoot, component.key, revisions);
  const frontend = sourceDirectory(sourceRoot, "frontend");
  assertSourceCheckout(frontend, selected);
  assert.equal(migrationImageInputFingerprint(sourceRoot, component.key, { ...revisions, frontend: source }), inputsSha256,
    "Reviewed migration build inputs changed");
  const ci = await verifyOriginalMigrationPublisher(api, original);
  verifyFrontendImageIndexEvidence({ component, workflow: original, index, bundle, digest, trust });
  readPrivateBuildkitEvidence(index, { repository, kind: component.local, commit: source }, fetchManifest, fetchBlob);
  const proof = await requireRetainedPublicMigrationSchema({ sourceRoot, revisions, original, image, imageInputsSha256: inputsSha256,
    index, fetchManifest, fetchBlob, trust, ci });
  const { sourceManifestSha256 } = frontendWriterInventory(frontend);
  const binding = { current, original, image, inputsSha256, schemaReceiptSha256: proof.digest,
    currentFixtureInputsSha256: proof.transition.selectedInputsSha256, currentWriterSourceSha256: "sha256:" + sourceManifestSha256 };
  return { ...binding, proof, selectionSha256: artifactHash(migrationImageSelectionBytes(binding)) };
}

async function requireRetainedPublicMigrationSchema({ sourceRoot, revisions, original, image, imageInputsSha256,
  index, fetchManifest, fetchBlob, trust, ci }) {
  const type = "application/vnd.lashher.frontend-migration-schema.v1";
  const ociIndex = "application/vnd.oci.image.index.v1+json";
  const ociManifest = "application/vnd.oci.image.manifest.v1+json";
  const sigstore = "application/vnd.dev.sigstore.bundle.v0.3+json";
  const imageDigest = artifactHash(index);
  assert.equal(image, artifactRepository(component) + "@" + imageDigest);
  const fallback = fetchManifest(imageDigest.replace(":", "-"));
  assert.ok(Buffer.isBuffer(fallback) && fallback.length > 0 && fallback.length <= 262_144);
  const listing = JSON.parse(fallback);
  assert.ok(listing.schemaVersion === 2 && listing.mediaType === ociIndex &&
    Array.isArray(listing.manifests) && listing.manifests.length <= 12);
  const entries = listing.manifests.filter(item => item.artifactType === type);
  assert.ok(entries.length > 0 && new Set(entries.map(item => item.digest)).size === entries.length);
  function checkedBytes(descriptor, media, read, max) {
    assert.ok(descriptor.mediaType === media && isArtifactDigest(descriptor.digest) &&
      Number.isSafeInteger(descriptor.size) && descriptor.size > 0 && descriptor.size <= max && !descriptor.urls);
    const bytes = read(descriptor.digest);
    assert.ok(Buffer.isBuffer(bytes) && descriptor.size === bytes.length && artifactHash(bytes) === descriptor.digest);
    return bytes;
  }
  const selected = [];
  for (const descriptor of entries) {
    const manifest = JSON.parse(checkedBytes(descriptor, ociManifest, fetchManifest, 32_768));
    assert.ok(manifest.schemaVersion === 2 && manifest.mediaType === ociManifest && manifest.artifactType === type);
    assert.ok(manifest.subject?.digest === imageDigest && manifest.subject.mediaType === ociIndex && manifest.subject.size === index.length);
    assert.equal(manifest.layers?.length, 2);
    const body = checkedBytes(manifest.layers[0], "application/json", fetchBlob, 16_384);
    const bundle = checkedBytes(manifest.layers[1], sigstore, fetchBlob, 131_072);
    const { ciRunId, originalSourceCommit, observed } = JSON.parse(body);
    if (ciRunId !== ci.ciRunId || originalSourceCommit !== ci.commit) continue;
    assert.equal(observed.sourceProjection, fixtureSourceProjection);
    const transition = await publicFrontendMigrationFixtureTransition(sourceDirectory(sourceRoot, "frontend"),
      ci.commit, revisions.frontend, observed);
    const checked = verifyPublicMigrationSchemaAttestation({ body, bundle, original, trust, expected: {
      sourceCommit: ci.commit, ciRunId: ci.ciRunId, image, imageInputsSha256,
      fixtureInputsSha256: transition.originalInputsSha256,
    } });
    selected.push({ ...checked, transition, retainedDescriptor: descriptor.digest });
  }
  assert.equal(selected.length, 1, "Exactly one signed public fixture receipt must apply");
  return selected[0];
}
