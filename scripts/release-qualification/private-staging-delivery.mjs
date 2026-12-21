import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_COMPONENTS, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { isGithubId, isRevision, SOURCE_OPERATOR_ID } from "../../ops/platform/source-policy.mjs";
import { assertAutomaticCompletionBinding } from "./automatic-private-release.mjs";
import { requireCurrentDeployableRevision } from "./release-source-authority.mjs";
import { verifyOriginalGatewayRun } from "./select-gateway-reuse.mjs";
import { verifyOriginalMigrationPublisher } from "./verify-migration-image-source.mjs";
import { verifyOfflinePrivateManifest } from "./private-image-evidence.mjs";
import { verifyCompletedPrivateQualification, verifyPrivateQualificationInputs } from "./private-candidate-qualification.mjs";

const indexType = "application/vnd.oci.image.index.v1+json";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const dockerIndexType = "application/vnd.docker.distribution.manifest.list.v2+json";
const dockerManifestType = "application/vnd.docker.distribution.manifest.v2+json";
const resolutionLimit = 96;
const maximumImageBytes = 3 * 1024 ** 3;

function boundedJson(file, maximum) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= maximum);
    const bytes = readFileSync(fd);
    assert.equal(bytes.length, stat.size);
    return JSON.parse(bytes);
  } finally { closeSync(fd); }
}

export function verifyPrivateOciLayout(directory, expectedDigest) {
  assert.ok(isArtifactDigest(expectedDigest));
  for (const path of [directory, join(directory, "blobs"), join(directory, "blobs", "sha256")]) {
    assert.ok(lstatSync(path).isDirectory(), "Owned OCI layout directory required");
  }
  const entries = readdirSync(directory).sort();
  if (entries.includes("ingest")) {
    const pending = join(directory, "ingest");
    assert.ok(lstatSync(pending).isDirectory() && readdirSync(pending).length === 0, "OCI ingestion must be complete");
  }
  assert.deepEqual(entries.filter(name => name !== "ingest"), ["blobs", "index.json", "oci-layout"]);
  assert.deepEqual(readdirSync(join(directory, "blobs")), ["sha256"]);
  assert.deepEqual(boundedJson(join(directory, "oci-layout"), 1024), { imageLayoutVersion: "1.0.0" });
  const top = boundedJson(join(directory, "index.json"), 32_768);
  assert.equal(top.schemaVersion, 2);
  assert.ok(Array.isArray(top.manifests) && top.manifests.length >= 1 && top.manifests.length <= 3 &&
    new Set(top.manifests.map(item => item.digest)).size === top.manifests.length);
  const entry = top.manifests.find(item => item.digest === expectedDigest);
  assert.ok(entry, "Exact staged image index digest required");
  assert.ok([indexType, dockerIndexType].includes(entry.mediaType));

  const seen = new Map(), signedChildren = new Set();
  let total = 0;
  const chunk = Buffer.alloc(128 * 1024);
  const visit = (item, depth) => {
    assert.ok(depth <= 3 && item.urls === undefined && isArtifactDigest(item.digest) &&
      Number.isSafeInteger(item.size) && item.size > 0 && typeof item.mediaType === "string", "Exact OCI descriptor required");
    const prior = seen.get(item.digest);
    if (prior) {
      assert.deepEqual(prior, { mediaType: item.mediaType, size: item.size });
      return;
    }
    seen.set(item.digest, { mediaType: item.mediaType, size: item.size });
    total += item.size;
    assert.ok(seen.size <= resolutionLimit && total <= maximumImageBytes, "OCI layout exceeds review bounds");
    const path = join(directory, "blobs", "sha256", item.digest.slice(7));
    const descriptor = [indexType, manifestType, dockerIndexType, dockerManifestType].includes(item.mediaType);
    if (descriptor) assert.ok(item.size <= 1_000_000);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let manifest;
    try {
      const stat = fstatSync(fd);
      assert.ok(stat.isFile() && stat.size === item.size && stat.nlink === 1);
      const hash = createHash("sha256");
      const parts = [];
      let length = 0;
      for (let count; (count = readSync(fd, chunk)) > 0;) {
        length += count;
        assert.ok(length <= item.size);
        const bytes = chunk.subarray(0, count);
        hash.update(bytes);
        if (descriptor) parts.push(Buffer.from(bytes));
      }
      assert.equal(length, item.size);
      assert.equal(`sha256:${hash.digest("hex")}`, item.digest);
      if (descriptor) manifest = JSON.parse(Buffer.concat(parts));
    } finally { closeSync(fd); }
    if (!descriptor) return;
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.mediaType, item.mediaType);
    if ([indexType, dockerIndexType].includes(item.mediaType)) {
      assert.ok(depth === 0 && manifest.manifests?.length === 2 && manifest.manifests.every(child =>
        [manifestType, dockerManifestType].includes(child.mediaType)));
      for (const child of manifest.manifests) {
        signedChildren.add(child.digest);
        visit(child, depth + 1);
      }
    } else {
      assert.ok(depth === 1 && Array.isArray(manifest.layers) && manifest.layers.length <= resolutionLimit);
      for (const child of [manifest.config, ...manifest.layers]) {
        assert.ok(![indexType, manifestType, dockerIndexType, dockerManifestType].includes(child?.mediaType));
        visit(child, depth + 1);
      }
    }
  };
  visit(entry, 0);
  // ORAS records the two direct children as untagged top-level entries too.
  for (const child of top.manifests.filter(item => item !== entry)) {
    assert.ok(signedChildren.has(child.digest) && child.urls === undefined &&
      child.annotations?.["org.opencontainers.image.ref.name"] === undefined);
    assert.deepEqual(seen.get(child.digest), { mediaType: child.mediaType, size: child.size });
  }
  const files = readdirSync(join(directory, "blobs", "sha256")).sort();
  assert.deepEqual(files, [...seen.keys()].map(digest => digest.slice(7)).sort(), "Unexpected OCI layout blob");
  return { digest: expectedDigest, bytes: total };
}

function verifyLayouts(candidate, layouts) {
  assert.deepEqual(readdirSync(layouts).sort(), ARTIFACT_COMPONENTS.map(component => component.local).sort());
  return Object.fromEntries(ARTIFACT_COMPONENTS.map(({ key, local }) => [key,
    verifyPrivateOciLayout(join(layouts, local), candidate.artifacts[key].image.split("@")[1])]));
}

export const privateCustodyRepository = "ghcr.io/princessdardan/lash-her-private-course-migration";

export function sealedQualificationTag(runId, commit) {
  assert.ok(isGithubId(runId) && isRevision(commit));
  return `${privateCustodyRepository}:qualification-sealed-${runId}-1-${commit}`;
}

export async function verifyRegisteredStagingCompletion(candidate, automatic) {
  assert.ok(candidate.version === 4 && [2, 3, 4].includes(candidate.imageEvidenceVersion));
  const { qualificationWorkflow: workflow } = candidate;
  const { runId, commit, event, actorGithubUserId, botId, sealedDigest, resolveTag } = automatic;
  assert.ok(isArtifactDigest(sealedDigest) && typeof resolveTag === "function");
  assert.equal(workflow.runId, runId);
  assert.equal(workflow.commit, commit);
  assert.equal(workflow.attempt, "1");
  assert.equal(workflow.event, event);
  assert.equal(workflow.actorGithubUserId, actorGithubUserId);
  if (workflow.event === "workflow_run") {
    assert.equal(workflow.trigger.service, "course");
    assert.equal(workflow.actorGithubUserId, SOURCE_OPERATOR_ID);
  } else {
    assert.equal(workflow.event, "workflow_dispatch");
    assert.ok(isGithubId(botId) && botId !== SOURCE_OPERATOR_ID);
    assert.equal(workflow.actorGithubUserId, botId);
    assert.ok(["frontend", "community"].includes(workflow.trigger.service));
    assert.equal(workflow.trigger.delivery, "automatic", "Owner redelivery does not admit staging");
  }
  const tuple = candidate.sourceApproval.sourceTupleSha256;
  assert.ok(isArtifactDigest(tuple));
  const registered = await Promise.all([
    resolveTag(sealedQualificationTag(runId, commit)),
    resolveTag(`${privateCustodyRepository}:qualification-auto-${tuple.slice(7)}`),
  ]);
  assert.deepEqual(registered, [sealedDigest, sealedDigest], "Exact run and tuple custody required");
  return { sealedDigest, tuple };
}

export async function verifyCurrentPrivateStagingDelivery({ manifest, layouts, api, automatic, now = Date.now }) {
  const checked = verifyOfflinePrivateManifest(manifest);
  const candidate = checked.candidate;
  const { qualificationWorkflow, buildWorkflow: frontendWorkflow } = candidate;
  assert.ok(qualificationWorkflow && Boolean(qualificationWorkflow.event) === Boolean(automatic),
    "Staging invocation must match the signed qualification mode");
  const revisions = Object.fromEntries(Object.entries(candidate.sources).map(([name, item]) => [name, item.commit]));
  const inputs = { api, revisions, frontendWorkflow, qualificationWorkflow, pending: false };
  const completed = () => verifyCompletedPrivateQualification(api, qualificationWorkflow, now(),
    { allowAutomatic: Boolean(automatic) });
  const registered = () => automatic ? verifyRegisteredStagingCompletion(candidate, automatic) : undefined;
  const [qualification, custody] = await Promise.all([completed(), registered()]);
  const authority = await verifyPrivateQualificationInputs(inputs);
  assert.ok(Object.values(authority.sources).every(source => source.branchProtected === true), "Protected source required for staging");
  if (automatic) {
    assertAutomaticCompletionBinding(candidate, authority, "recheck");
    assert.equal(candidate.sourceApproval.frontendWorkflowSha256, authority.frontendWorkflowSha256);
    assert.equal(candidate.sourceApproval.qualificationWorkflowSha256, authority.qualificationWorkflowSha256);
    await Promise.all([
      authority.gatewayReused && verifyOriginalGatewayRun(api, candidate.artifacts.gateway.producer.workflow),
      authority.migrationReused && verifyOriginalMigrationPublisher(api, candidate.artifacts.frontendMigration.producer.workflow),
    ]);
  } else {
    for (const [name, current] of Object.entries(authority.sources)) {
      for (const field of ["repositoryId", "commit", "ciRunId", "ciAttempt", "ciEvent", "ciWorkflowSha256"]) {
        assert.equal(current[field], candidate.sources[name][field], "Signed staging source is no longer current");
      }
    }
  }
  const images = verifyLayouts(candidate, layouts);
  const [finalAuthority, finalQualification, finalCustody] = await Promise.all([
    verifyPrivateQualificationInputs(inputs), completed(), registered(),
  ]);
  assert.deepEqual(finalAuthority, authority, "Source moved during delivery verification");
  assert.deepEqual(finalQualification, qualification);
  assert.deepEqual(finalCustody, custody);
  const heads = await Promise.all(Object.entries(revisions).map(([service, revision]) =>
    requireCurrentDeployableRevision(api, service, revision)));
  assert.ok(heads.every(head => head.protected === true), "Staging source lost protection");
  return { state: "current-private-staging-delivery-verified", liveAuthorized: false,
    candidateSha256: checked.candidateSha256, images, qualification, ...(custody && { custody }) };
}
