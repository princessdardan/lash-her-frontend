import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { gatewayBundleOrigin, gatewayReuseBinding } from "./gateway-reuse-binding.mjs";
import { readSignedGatewaySelection, verifyOriginalGatewayRun } from "./select-gateway-reuse.mjs";
import { verifyFrontendImageIndexEvidence } from "./private-image-evidence.mjs";
import { SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";

import { frontendProducerWorkflow } from "./automatic-private-release.mjs";
import { dirname } from "node:path";
import { migrationImageSelectionBytes } from "./migration-image-selection.mjs";
import { readPublicAttestationBundles } from "./public-attestation-bundle.mjs";
import { verifyMigrationOrigin } from "./verify-migration-image-source.mjs";
import { verifyFrontendMigrationSelectionAttestation } from "./private-image-evidence.mjs";

const ociIndex = "application/vnd.oci.image.index.v1+json";
const ociManifest = "application/vnd.oci.image.manifest.v1+json";
const sigstoreBundle = "application/vnd.dev.sigstore.bundle.v0.3+json";
const indexLimit = 262_144;
const bundleLimit = 131_072;

export function fetchPublicRegistry(type, reference, directory, maximum) {
  return execFileSync("oras", [type, "fetch", "--output", "-", reference], { cwd: directory, timeout: 60_000,
    maxBuffer: maximum, stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, HOME: directory, DOCKER_CONFIG: directory } });
}

function requireDescriptor(descriptor, bytes, mediaType, maximum) {
  assert.equal(descriptor?.mediaType, mediaType);
  assert.ok(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maximum);
  assert.equal(descriptor.size, bytes.length);
  assert.equal(descriptor.digest, artifactHash(bytes));
}

// GHCR stores the published OCI attestations in the referrers fallback index.
// The index locates candidates. Only an exact verified Sigstore bundle is trusted.
export function readPublicFrontendBundles({ component, index, fetch }) {
  assert.ok(ARTIFACT_COMPONENTS.includes(component) && component.source === "frontend");
  const image = artifactRepository(component), digest = artifactHash(index);
  const fallback = fetch("manifest", `${image}:${digest.replace(":", "-")}`, indexLimit);
  assert.ok(Buffer.isBuffer(fallback) && fallback.length > 0 && fallback.length <= indexLimit);
  const referrers = JSON.parse(fallback);
  assert.equal(referrers.schemaVersion, 2);
  assert.equal(referrers.mediaType, ociIndex);
  assert.ok(Array.isArray(referrers.manifests) && referrers.manifests.length <= 12);
  const candidates = referrers.manifests.filter(descriptor => descriptor.artifactType === sigstoreBundle);
  assert.ok(candidates.length > 0 && new Set(candidates.map(descriptor => descriptor.digest)).size === candidates.length);
  return candidates.map(descriptor => {
    assert.ok(isArtifactDigest(descriptor.digest));
    const bytes = fetch("manifest", `${image}@${descriptor.digest}`, indexLimit);
    requireDescriptor(descriptor, bytes, ociManifest, indexLimit);
    const manifest = JSON.parse(bytes);
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.mediaType, ociManifest);
    assert.equal(manifest.artifactType, sigstoreBundle);
    requireDescriptor(manifest.subject, index, ociIndex, indexLimit);
    assert.ok(Array.isArray(manifest.layers) && manifest.layers.length === 1);
    const [layer] = manifest.layers;
    assert.ok(isArtifactDigest(layer?.digest));
    const bundle = fetch("blob", `${image}@${layer.digest}`, bundleLimit);
    requireDescriptor(layer, bundle, sigstoreBundle, bundleLimit);
    assert.equal(JSON.parse(bundle).mediaType, sigstoreBundle);
    return bundle;
  });
}

export async function collectFrontendReleaseEvidence({ workflow, evidence, trust, gatewayReused = false, migrationReused = false, root, api }) {
  if (gatewayReused || migrationReused) assert.equal(workflow.event, "workflow_run");
  const repository = SOURCE_REPOSITORIES.frontend;
  assert.deepEqual(workflow, frontendProducerWorkflow(workflow.commit, workflow.runId, workflow.event, workflow.sourceCommit));
  const directory = mkdtempSync(join(tmpdir(), "frontend-release-attestations-"));
  try {
    const records = [];
    for (const component of ARTIFACT_COMPONENTS.filter(item => item.source === "frontend")) {
      const image = artifactRepository(component);
      const tag = `${image}:frontend-ci-${workflow.runId}-1-${workflow.commit}`;
      const fetch = (type, reference, maximum = 16_000_000) => fetchPublicRegistry(type, reference, directory, maximum);
      const index = fetch("manifest", tag);
      const digest = artifactHash(index), reference = `${image}@${digest}`;
      assert.deepEqual(fetch("manifest", reference), index);
      const signed = [];
      const reusedGateway = component.key === "gateway" && gatewayReused;
      const reusedMigration = component.key === "frontendMigration" && migrationReused;
      for (const bundle of readPublicFrontendBundles({ component, index, fetch })) {
        try {
          const producer = reusedGateway || reusedMigration ? gatewayBundleOrigin(bundle) : workflow;
          const binding = reusedGateway ? gatewayReuseBinding(root, workflow.sourceCommit ?? workflow.commit, producer) : null;
          const verification = verifyFrontendImageIndexEvidence({ component, workflow: producer, index, bundle, digest, trust });
          let selection;
          if (reusedGateway) {
            selection = await readSignedGatewaySelection({ current: workflow, origin: producer, binding, digest, trust });
            await verifyOriginalGatewayRun(api, producer);
          }
          let migration;
          if (reusedMigration) {
            let schema;
            const input = await verifyMigrationOrigin({api,sourceRoot:dirname(root),revisions:{frontend:workflow.sourceCommit??workflow.commit},
              original:producer,index,bundle,trust,retainSchema:bytes=>{schema=bytes;},
              fetchManifest:key=>fetch("manifest", image+(isArtifactDigest(key)?"@":":")+key,indexLimit),
              fetchBlob:key=>fetch("blob",image+"@"+key)});
            const proof = {current:workflow,...input};
            const alternatives = await readPublicAttestationBundles(artifactHash(migrationImageSelectionBytes(proof)));
            const valid = alternatives.filter(candidate => {
              try { verifyFrontendMigrationSelectionAttestation({...proof,bundle:candidate,trust}); return true; }
              catch { return false; }
            });
            assert.equal(valid.length,1);
            migration = {schema, selection:valid[0]};
          }
          signed.push({ producer, binding, bundle, verification, selection, migration });
        } catch { /* The registry subject may have unrelated historical attestations. */ }
      }
      assert.equal(signed.length, 1, "Exactly one verified frontend producer invocation required");
      const [{ producer, binding, bundle, verification, selection, migration }] = signed;
      const buildkit = readPrivateBuildkitEvidence(index, { repository, kind: component.local, commit: producer.sourceCommit ?? producer.commit },
        digest => fetch("manifest", `${image}@${digest}`), digest => fetch("blob", `${image}@${digest}`));
      assert.deepEqual(fetch("manifest", tag), index);
      records.push({ component, reference, files: { index, "buildkit-manifest": buildkit.manifest,
        "buildkit-provenance": buildkit.provenance, sbom: buildkit.sbom, bundle, verification,
        ...(binding ? { "reuse-origin": Buffer.from(JSON.stringify({ workflow: producer, binding, digest })),
          "reuse-selection-bundle": selection } : {}),
        ...(migration ? { "migration-origin":Buffer.from(JSON.stringify(producer)),
          "migration-schema-receipt":migration.schema.schemaReceipt, "migration-schema-bundle":migration.schema.schemaBundle,
          "migration-selection-bundle":migration.selection } : {}) } });
    }
    for (const { component, files } of records) {
      for (const [kind, bytes] of Object.entries(files)) {
        writeFileSync(join(evidence, `${component.local}-${kind}.json`), bytes,
          { flag: "wx", mode: 0o600 });
      }
    }
    return Object.fromEntries(records.map(({ component, reference }) => [component.key, reference]));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
