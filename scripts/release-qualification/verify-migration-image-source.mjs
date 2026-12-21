import assert from "node:assert/strict";
import { artifactHash, artifactRepository, ARTIFACT_COMPONENTS, isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { assertSourceCheckout } from "../../ops/platform/source-checkout.mjs";
import { PRIVATE_FRONTEND_WORKFLOW, SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { readHistoricalSignedFrontendCi } from "./automatic-frontend-publisher.mjs";
import { assertOneSuccessfulStep, verifyExactReleaseRun } from "./automatic-private-release.mjs";
import { migrationImageInputFingerprint, publicFrontendMigrationFixtureInputs, publicFrontendMigrationFixtureTransition } from "./migration-image-inputs.mjs";
import { verifyFrontendImageIndexEvidence, verifyFrontendMigrationSelectionAttestation, verifyPublicMigrationSchemaAttestation } from "./private-image-evidence.mjs";
import { fixtureSourceProjection } from "./migration-fixture-source.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";

const component = ARTIFACT_COMPONENTS.find(item => item.key === "frontendMigration");
const repository = SOURCE_REPOSITORIES.frontend;

function requireRecentOrigin(frontend, selected, original) {
  const commits = execFileSync("git",["--no-replace-objects","-C",frontend,"rev-list","--first-parent","--max-count=32",selected],
    {encoding:"utf8",stdio:["ignore","pipe","ignore"],timeout:10_000,maxBuffer:4096});
  assert.ok(original!==selected && commits.trim().split("\n").includes(original),"Migration origin must be a recent signed main ancestor");
}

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
export async function verifyMigrationOrigin({ api, sourceRoot, revisions, original, index, bundle, trust, fetchManifest, fetchBlob, retainSchema }) {
  const digest = artifactHash(index);
  const source = original.sourceCommit ?? original.commit;
  const selected = revisions.frontend;
  assert.notEqual(source, selected, "A reused image must keep its distinct original producer");
  const image = artifactRepository(component) + "@" + digest;
  const inputsSha256 = migrationImageInputFingerprint(sourceRoot, component.key, revisions);
  const frontend = sourceDirectory(sourceRoot, "frontend");
  assertSourceCheckout(frontend, selected);
  requireRecentOrigin(frontend,selected,source);
  assert.equal(migrationImageInputFingerprint(sourceRoot, component.key, { ...revisions, frontend: source }), inputsSha256,
    "Reviewed migration build inputs changed");
  const ci = await verifyOriginalMigrationPublisher(api, original);
  verifyFrontendImageIndexEvidence({ component, workflow: original, index, bundle, digest, trust });
  readPrivateBuildkitEvidence(index, { repository, kind: component.local, commit: source }, fetchManifest, fetchBlob);
  const proof = await requireRetainedPublicMigrationSchema({ sourceRoot, revisions, original, image, imageInputsSha256: inputsSha256,
    index, fetchManifest, fetchBlob, trust, ci });
  if (retainSchema) retainSchema({ schemaReceipt: proof.body, schemaBundle: proof.bundle });
  return { original, image, inputsSha256, schemaReceiptSha256: proof.digest,
    currentFixtureInputsSha256: proof.transition.selectedInputsSha256,
    originalFixtureInputsSha256: proof.transition.originalInputsSha256 };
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
    selected.push({ ...checked, body, bundle, transition, retainedDescriptor: descriptor.digest });
  }
  assert.equal(selected.length, 1, "Exactly one signed public fixture receipt must apply");
  return selected[0];
}

// Validate retained bytes again without registry lookups. Mutable publisher and
// CI admission is checked separately during intake and before signing.
export function verifyRetainedMigrationSelection({ sourceRoot, revision, current, original, image, schemaReceipt,
  schemaBundle, selectionBundle, trust }) {
  assert.equal(current.sourceCommit ?? current.commit, revision);
  const frontend = sourceDirectory(sourceRoot,"frontend");
  assertSourceCheckout(frontend,revision);
  requireRecentOrigin(frontend,revision,original.commit);
  const inputsSha256 = migrationImageInputFingerprint(sourceRoot,"frontendMigration",{frontend:revision});
  assert.equal(migrationImageInputFingerprint(sourceRoot,"frontendMigration",{frontend:original.commit}),inputsSha256);
  const { ciRunId, observed } = JSON.parse(schemaReceipt);
  const originalFixtureInputsSha256 = publicFrontendMigrationFixtureInputs(frontend,original.commit,observed);
  const currentFixtureInputsSha256 = publicFrontendMigrationFixtureInputs(frontend,revision,observed);
  const checked = verifyPublicMigrationSchemaAttestation({body:schemaReceipt,bundle:schemaBundle,original,trust,expected:{
    sourceCommit:original.commit, ciRunId, image, imageInputsSha256:inputsSha256, fixtureInputsSha256:originalFixtureInputsSha256,
  }});
  const binding = {current,original,image,inputsSha256,schemaReceiptSha256:checked.digest,
    currentFixtureInputsSha256,originalFixtureInputsSha256};
  verifyFrontendMigrationSelectionAttestation({...binding,bundle:selectionBundle,trust});
  return {binding,schema:checked.receipt};
}

export function verifyMigrationSelectionFiles({ evidence, sourceRoot, revision, current, image, trust }) {
  const read = suffix => readArtifactEvidence(join(evidence,`frontend-migration-${suffix}.json`));
  const origin = JSON.parse(read("migration-origin"));
  const selectionBundle = read("migration-selection-bundle");
  return verifyRetainedMigrationSelection({sourceRoot,revision,current,original:origin,image,trust,selectionBundle,
    schemaReceipt:read("migration-schema-receipt"),schemaBundle:read("migration-schema-bundle")});
}
