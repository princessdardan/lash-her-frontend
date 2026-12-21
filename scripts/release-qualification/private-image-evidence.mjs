import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ARTIFACT_COMPONENTS, ARTIFACT_PLATFORM, artifactBuildInputs, artifactHash, artifactRepository,
  isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { assertBuilderSource, assertRegistryPlatform, assertSbom, qualifyHarness, verifyArtifactRuntime } from "../../ops/platform/artifact-candidate.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { decodeQualificationTargetJson } from "../../ops/platform/qualification-target-profile.mjs";
import { validateOfflineStagingCandidateEnvelope } from "../../ops/platform/release.mjs";
import { verifySourceCheckouts } from "../../ops/platform/source-checkout.mjs";
import { isGithubId, isRevision, PRIVATE_FRONTEND_WORKFLOW, PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_CI_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES,
  SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW, validContractRevisions } from "../../ops/platform/source-policy.mjs";

import { gatewayReuseBinding, gatewaySelectionBytes, originalGatewayWorkflow } from "./gateway-reuse-binding.mjs";
import { migrationImageSelectionBytes } from "./migration-image-selection.mjs";
import { readPublicMigrationSchema } from "./migration-public-schema-evidence.mjs";
import { verifyMigrationSelectionFiles } from "./verify-migration-image-source.mjs";
import { retainedFixtureDir, verifyRetainedPrivateFixtureOffline } from "./retained-migration-fixture.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { bindFrontendSchemaEvidence } from "../../ops/platform/artifact-candidate.mjs";

const issuer = "https://token.actions.githubusercontent.com";
const predicate = "https://slsa.dev/provenance/v1";
const profile = "private-api-v1";
const runtimeKeys = ["gateway", "courseRuntime", "communityRuntime"];
const sha = /^[a-f0-9]{64}$/u;
const roles = ARTIFACT_COMPONENTS.map(({ key }) => key).sort();
const githubMain = "refs/heads/main";

const qualifiedRepository = component => component.source === "frontend" ? artifactRepository(component) :
  `ghcr.io/princessdardan/lash-her-private-${component.local}`;
const canonicalDigest = (reference, image) => {
  assert.ok(typeof reference === "string" && reference.startsWith(image + "@"));
  const digest = reference.slice(image.length + 1);
  assert.ok(isArtifactDigest(digest));
  return digest;
};
const parse = bytes => decodeQualificationTargetJson(bytes, "carrier");
const readPinned = (file, expected) => {
  const bytes = readArtifactEvidence(file);
  assert.ok(isArtifactDigest(expected) && artifactHash(bytes) === expected, "Exact reviewed evidence hash required");
  return bytes;
};

function exactRoles(items) {
  assert.ok(items && typeof items === "object" && !Array.isArray(items));
  assert.deepEqual(Object.keys(items).sort(), roles, "Exact six-image set required");
}

function workflowFor(candidate, component) {
  const service = component.source;
  if (service === "frontend") return candidate.buildWorkflow;
  const source = candidate.sources[service];
  return { repository: SOURCE_REPOSITORIES[service], path: SOURCE_CI_WORKFLOW, ref: githubMain,
    commit: source.commit, runId: source.ciRunId, attempt: "1" };
}

export function validatePrivateImageManifest(candidate) {
  assert.deepEqual(validateOfflineStagingCandidateEnvelope(candidate, profile), []);
  exactRoles(candidate.artifacts);
  const qualification = candidate.qualificationWorkflow;
  assert.deepEqual(candidate.buildWorkflow, { repository: SOURCE_REPOSITORIES.frontend, path: qualification ? PRIVATE_FRONTEND_WORKFLOW : SOURCE_WORKFLOW,
    ref: githubMain, commit: candidate.buildWorkflow.sourceCommit ? candidate.buildWorkflow.commit : candidate.sources.frontend.commit, runId: qualification ? candidate.buildWorkflow.runId : candidate.sourceApproval.runId,
    attempt: qualification ? "1" : String(candidate.sourceApproval.runAttempt),
    ...(qualification?.event && candidate.buildWorkflow.event === "workflow_run" ? { event: "workflow_run",
      ...(candidate.buildWorkflow.sourceCommit === undefined ? {} : { sourceCommit: candidate.sources.frontend.commit }) } : {}) });
  assert.ok(isGithubId(candidate.buildWorkflow.runId) && isGithubId(candidate.buildWorkflow.attempt));
  const release = qualification ?? candidate.buildWorkflow;
  assert.equal(candidate.releaseId, `p1-${release.runId}-${release.attempt}`);
  assert.equal(candidate.approval.state, "pending");
  assert.ok(validContractRevisions(candidate.phase2ContractRevisions));
  assert.ok(isArtifactDigest(candidate.runtime?.composeSha256));
  assert.ok(isArtifactDigest(candidate.runtime?.productionPostgresComposeSha256));
  assert.equal(candidate.frontendMigration?.sourceCommit, candidate.sources.frontend.commit);
  assert.equal(candidate.frontendMigration?.contractManifestSha256, candidate.contractManifestSha256);
  assert.equal(candidate.frontendMigration?.contractPhase, "p2");
  assert.match(candidate.frontendMigration?.schemaBaselines?.[18] ?? "", sha);
  assert.ok(!/^0+$/u.test(candidate.frontendMigration.schemaBaselines[18]));
  assert.match(candidate.frontendMigration?.sqlArtifactSha256 ?? "", sha);
  assert.ok(!/^0+$/u.test(candidate.frontendMigration.sqlArtifactSha256));

  const subjects = new Set();
  for (const component of ARTIFACT_COMPONENTS) {
    const { key, source: service } = component;
    const source = candidate.sources[service], artifact = candidate.artifacts[key];
    assert.equal(source.repositoryId, SOURCE_REPOSITORY_IDS[service]);
    assert.ok(isGithubId(source.ciRunId) && (Number.isSafeInteger(source.ciAttempt) && source.ciAttempt > 0) && isArtifactDigest(source.ciWorkflowSha256));
    assert.ok(["push", "workflow_dispatch"].includes(source.ciEvent));
    if (service !== "frontend") {
      assert.equal(source.ciEvent, "push");
      assert.equal(source.ciAttempt, 1);
    }
    const subject = canonicalDigest(artifact?.image, qualifiedRepository(component));
    assert.ok(!subjects.has(subject), "Each component must bind a distinct image index");
    subjects.add(subject);
    assert.equal(artifact.selectedSourceCommit, source.commit);
    if (key === "gateway" && [3,4].includes(candidate.imageEvidenceVersion) && artifact.buildMode === "reused") {
      assert.ok(qualification?.event && candidate.buildWorkflow.event === "workflow_run");
      assert.equal(artifact.buildMode, "reused");
      const origin = artifact.producer.workflow;
      assert.deepEqual(origin, originalGatewayWorkflow(artifact.producer.sourceCommit, origin.runId));
      assert.notEqual(origin.runId, candidate.buildWorkflow.runId);
      assert.notEqual(origin.commit, source.commit);
      assert.deepEqual(artifact.reusedGateway, { version: 1, inputsSha256: artifact.reusedGateway?.inputsSha256,
        selectionBundleSha256: artifact.reusedGateway?.selectionBundleSha256 });
      assert.ok(isArtifactDigest(artifact.reusedGateway.inputsSha256) && isArtifactDigest(artifact.reusedGateway.selectionBundleSha256));
    } else if (key === "frontendMigration" && candidate.imageEvidenceVersion === 4) {
      assert.ok(qualification?.event && candidate.buildWorkflow.event === "workflow_run");
      assert.equal(artifact.buildMode,"reused");
      const origin = artifact.producer.workflow;
      assert.deepEqual(origin,originalGatewayWorkflow(artifact.producer.sourceCommit,origin.runId));
      assert.notEqual(origin.commit,source.commit);
      assert.notEqual(origin.runId,candidate.buildWorkflow.runId);
      const reuse = artifact.reusedMigration;
      assert.deepEqual(Object.keys(reuse).sort(),["inputsSha256","schemaBundleSha256","schemaReceiptSha256","selectionBundleSha256","version"]);
      assert.equal(reuse.version,1);
      for (const key of ["inputsSha256","schemaBundleSha256","schemaReceiptSha256","selectionBundleSha256"]) assert.ok(isArtifactDigest(reuse[key]));
    } else {
      assert.deepEqual(artifact.producer, { sourceCommit: source.commit, workflow: workflowFor(candidate, component) });
      assert.equal(artifact.buildMode, "built");
      assert.equal(Object.hasOwn(artifact, "reusedGateway"), false);
    }
    assert.equal(artifact.platform, ARTIFACT_PLATFORM);
    assert.ok(isArtifactDigest(artifact.localImageId));
    assert.equal(Object.hasOwn(artifact, "reusedFrom"), false);
    for (const key of ["sbomSha256", "provenanceSha256", "builderProvenanceSha256", "buildInputsSha256",
      "verificationSha256", "runtimeVerificationSha256"]) assert.ok(isArtifactDigest(artifact[key]), "Immutable component evidence required");
  }
}

function workflowIdentity(workflow) {
  return `https://github.com/${workflow.repository}/${workflow.path}@${workflow.ref}`;
}

export function assertOfflineImageAttestation(entries, { workflow, subjectName, digest, privateRepository = false,
  historical = false, pairedDigest, qualification = false }) {
  assert.ok(isArtifactDigest(digest) && Array.isArray(entries) && entries.length === 1);
  const service = ARTIFACT_COMPONENTS.find(component => SOURCE_REPOSITORIES[component.source] === workflow.repository)?.source;
  assert.ok(service);
  if (qualification) {
    assert.equal(service, "course");
    assert.equal(workflow.path, PRIVATE_QUALIFICATION_WORKFLOW);
    assert.ok(["release.candidate.json", "compatibility-proof.json"].includes(subjectName));
    assert.equal(historical, false);
  } else if (service === "frontend") {
    assert.ok([SOURCE_WORKFLOW, PRIVATE_FRONTEND_WORKFLOW].includes(workflow.path));
    if (historical) assert.equal(workflow.path, SOURCE_WORKFLOW);
  } else assert.equal(workflow.path, SOURCE_CI_WORKFLOW);
  assert.equal(privateRepository, service !== "frontend");
  assert.equal(workflow.ref, githubMain);
  assert.ok(isRevision(workflow.commit) && isGithubId(workflow.runId) && isGithubId(workflow.attempt));
  if (privateRepository) assert.equal(workflow.attempt, "1");
  assert.ok(!historical || (service === "frontend" && subjectName === "release.candidate.json"));
  assert.ok(pairedDigest === undefined || (historical && isArtifactDigest(pairedDigest) && pairedDigest !== digest));
  const result = entries[0].verificationResult;
  const { certificate } = result.signature;
  const statement = result.statement;
  const invocation = `https://github.com/${workflow.repository}/actions/runs/${workflow.runId}/attempts/${workflow.attempt}`;
  assert.equal(certificate.runInvocationURI, invocation);
  assert.equal(statement.predicate?.runDetails?.metadata?.invocationId, invocation);
  assert.equal(certificate.issuer, issuer);
  assert.equal(statement.predicateType, predicate);
  const expected = [{ name: subjectName, digest: { sha256: digest.slice(7) } }];
  if (pairedDigest !== undefined) expected.push({ name: "community-media-pair.json", digest: { sha256: pairedDigest.slice(7) } });
  assert.ok(Array.isArray(statement.subject) && statement.subject.length === expected.length);
  const byName = (a, b) => a.name.localeCompare(b.name);
  assert.deepEqual([...statement.subject].sort(byName), expected.sort(byName));
  if (historical) return; // The offline CLI still checks issuer, exact signer, ref and commit.

  assert.equal(certificate.subjectAlternativeName, workflowIdentity(workflow));
  assert.equal(certificate.buildSignerURI, workflowIdentity(workflow));
  assert.equal(certificate.buildSignerDigest, workflow.commit);
  assert.equal(certificate.sourceRepositoryURI, `https://github.com/${workflow.repository}`);
  assert.equal(certificate.sourceRepositoryIdentifier, SOURCE_REPOSITORY_IDS[service]);
  assert.equal(certificate.sourceRepositoryOwnerIdentifier, SOURCE_OPERATOR_ID);
  assert.equal(certificate.sourceRepositoryDigest, workflow.commit);
  assert.equal(certificate.sourceRepositoryRef, githubMain);
  assert.equal(certificate.runnerEnvironment, "github-hosted");
  assert.equal(certificate.sourceRepositoryVisibilityAtSigning, privateRepository ? "private" : "public");
  if (privateRepository) assert.equal(certificate.buildTrigger, qualification ? (workflow.event ?? "workflow_dispatch") : "push");
  else if (workflow.path === PRIVATE_FRONTEND_WORKFLOW) assert.equal(certificate.buildTrigger, workflow.event ?? "workflow_dispatch");
}

function privateBundle(bundleBytes) {
  const material = parse(bundleBytes).verificationMaterial;
  const entries = material?.tlogEntries;
  const timestamps = material?.timestampVerificationData?.rfc3161Timestamps;
  assert.ok(material && (!Object.hasOwn(material, "tlogEntries") || (Array.isArray(entries) && !entries.length)) &&
    Array.isArray(timestamps) && timestamps.length > 0 &&
    timestamps.every(timestamp => typeof timestamp?.signedTimestamp === "string" && timestamp.signedTimestamp.length > 0),
  "Private GitHub timestamp bundle required");
}

export function offlineAttestationArguments(paths, options) {
  const { workflow, privateRepository } = options;
  return ["attestation", "verify", paths.subject, "--bundle", paths.bundle,
    "--custom-trusted-root", paths.root, "--repo", workflow.repository, "--cert-identity", workflowIdentity(workflow),
    "--cert-oidc-issuer", issuer, "--signer-digest", workflow.commit, "--source-ref", githubMain,
    "--source-digest", workflow.commit, "--deny-self-hosted-runners", "--predicate-type", predicate, "--format", "json",
    ...(privateRepository ? ["--no-public-good"] : [])];
}

function validatePinnedRoot(root) {
  assert.ok(Buffer.isBuffer(root?.bytes) && isArtifactDigest(root.sha256) &&
    root.bytes.length > 0 && root.bytes.length <= 2_000_000 && artifactHash(root.bytes) === root.sha256,
  "Independently pinned trust root required");
}

export function validateOfflineTrustRoots(trust) {
  validatePinnedRoot(trust?.public);
  validatePinnedRoot(trust?.private);
  assert.notEqual(trust.public.sha256, trust.private.sha256, "Public and private trust roots must be separate");
}

function checkOfflineAttestation(subject, bundle, options, trust) {
  assert.equal(artifactHash(subject), options.digest);
  const root = options.privateRepository ? trust.private : trust.public;

  if (options.privateRepository) privateBundle(bundle);
  const directory = mkdtempSync(join(tmpdir(), "private-image-attestation-"));
  try {
    const paths = { subject: join(directory, "subject"), bundle: join(directory, "bundle.json"), root: join(directory, "trusted-root.jsonl") };
    for (const [key, bytes] of [["subject", subject], ["bundle", bundle], ["root", root.bytes]]) {
      writeFileSync(paths[key], bytes, { mode: 0o600, flag: "wx" });
    }
    // Use the local bundle and pinned roots without any registry, credential
    // helper or ambient GitHub configuration. The proxy also refuses fallback.
    const env = { PATH: process.env.PATH, HOME: directory, GH_CONFIG_DIR: directory, GH_PROMPT_DISABLED: "1",
      GH_NO_UPDATE_NOTIFIER: "1", HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", NO_PROXY: "" };
    const output = execFileSync("gh", offlineAttestationArguments(paths, options),
      { env, timeout: 20_000, maxBuffer: 2_000_000, stdio: ["ignore", "pipe", "ignore"] });
    assertOfflineImageAttestation(parse(output), options);
    return output;
  } finally { rmSync(directory, { force: true, recursive: true }); }
}

export function verifyGatewaySelectionAttestation({ current, origin, digest, binding, bundle, trust }) {
  const selection = gatewaySelectionBytes(current, origin, digest, binding);
  validatePinnedRoot(trust?.public);
  return checkOfflineAttestation(selection, bundle, { workflow: current, subjectName: "gateway-reuse-selection.json",
    digest: artifactHash(selection), privateRepository: false }, trust);
}

export function verifyFrontendMigrationSelectionAttestation({ bundle, trust, ...binding }) {
  const selection = migrationImageSelectionBytes(binding);
  validatePinnedRoot(trust?.public);
  return checkOfflineAttestation(selection, bundle, { workflow: binding.current, subjectName: "frontend-migration-reuse-selection.json",
    digest: artifactHash(selection), privateRepository: false }, trust);
}

export function verifyPublicMigrationSchemaAttestation({ body, bundle, original, expected, trust }) {
  const checked = readPublicMigrationSchema(body, expected);
  validatePinnedRoot(trust?.public);
  checkOfflineAttestation(body, bundle, { workflow: original, subjectName: "frontend-migration-public-schema.json",
    digest: checked.digest, privateRepository: false }, trust);
  return checked;
}

export function verifyPrivateImageIndexEvidence({ component, workflow, index, bundle, digest, trust }) {
  assert.ok(ARTIFACT_COMPONENTS.includes(component) && component.source !== "frontend");
  assert.equal(workflow.repository, SOURCE_REPOSITORIES[component.source]);
  assert.equal(artifactHash(index), digest);
  assertRegistryPlatform(index);
  const document = parse(index);
  assert.equal(document.schemaVersion, 2);
  assert.ok(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"].includes(document.mediaType));
  assert.ok(document.manifests.length === 2 && document.manifests.every(row => isArtifactDigest(row.digest)));
  validatePinnedRoot(trust?.private);
  return checkOfflineAttestation(index, bundle, { workflow, subjectName: qualifiedRepository(component), digest,
    privateRepository: true }, trust);
}

export function verifyFrontendImageIndexEvidence({ component, workflow, index, bundle, digest, trust }) {
  assert.ok(ARTIFACT_COMPONENTS.includes(component) && component.source === "frontend");
  assert.equal(workflow.repository, SOURCE_REPOSITORIES.frontend);
  assert.equal(workflow.path, PRIVATE_FRONTEND_WORKFLOW);
  assertRegistryPlatform(index);
  const document = parse(index);
  assert.equal(document.schemaVersion, 2);
  assert.ok(document.manifests.length === 2 && document.manifests.every(row => isArtifactDigest(row.digest)));
  validatePinnedRoot(trust?.public);
  return checkOfflineAttestation(index, bundle, { workflow, subjectName: qualifiedRepository(component), digest }, trust);
}

function verifyManifest(record, bundleFile, expectedHash, trust, historical = false, paired) {
  const bytes = readPinned(record, expectedHash);
  const manifest = parse(bytes);
  if (historical) {
    assert.deepEqual(validateOfflineStagingCandidateEnvelope(manifest, "historical"), []);
    exactRoles(manifest.artifacts);
    for (const component of ARTIFACT_COMPONENTS) canonicalDigest(manifest.artifacts[component.key].image, artifactRepository(component));
    assert.equal(manifest.releaseId, `p1-${manifest.buildWorkflow.runId}-${manifest.buildWorkflow.attempt}`);
  } else validatePrivateImageManifest(manifest);
  const qualification = !historical && manifest.qualificationWorkflow;
  const workflow = qualification || { ...manifest.buildWorkflow, path: SOURCE_WORKFLOW };
  let pairedDigest;
  if (paired !== undefined) {
    assert.ok(historical);
    const pair = parse(readPinned(paired.file, paired.expectedHash));
    assert.equal(pair.status, "ISOLATED_MEDIA_RECOVERY_PAIR_VERIFIED");
    assert.equal(pair.current?.releaseId, manifest.releaseId);
    assert.equal(pair.current.manifestSha256, expectedHash);
    assert.deepEqual(pair.current.images, Object.fromEntries(Object.entries(manifest.artifacts).map(([key, entry]) => [key, entry.image])));
    assert.equal(pair.trafficAuthorized, false);
    assert.equal(pair.releaseAccepted, false);
    pairedDigest = paired.expectedHash;
  }
  checkOfflineAttestation(bytes, readArtifactEvidence(bundleFile),
    { subjectName: "release.candidate.json", digest: expectedHash, workflow, historical, pairedDigest,
      qualification: Boolean(qualification), privateRepository: Boolean(qualification) }, trust);
  return manifest;
}

export function verifySealedCandidateSignature({ file, bundle, expectedHash, trust }) {
  validateOfflineTrustRoots(trust);
  return verifyManifest(file, bundle, expectedHash, trust);
}

export function verifyOfflinePrivateManifest({ file, bundle, expectedHash, trust, sourceRoot, evidence }) {
  validateOfflineTrustRoots(trust);
  const candidate = verifyManifest(file, bundle, expectedHash, trust);
  const source = verifySourceCheckouts(sourceRoot, candidate.sources,
    { requirePhase2: true, reviewedRevisions: candidate.phase2ContractRevisions });
  assert.equal(source.phase2ContractManifestSha256, candidate.phase2ContractManifestSha256);
  const frontend = sourceDirectory(sourceRoot, "frontend");
  readPinned(join(frontend, "contracts/api-integration/v1/manifest.json"), candidate.contractManifestSha256);
  readPinned(join(frontend, "ops/platform/compose.yaml"), candidate.runtime.composeSha256);
  readPinned(join(frontend, "ops/platform/compose.production-postgres.yaml"), candidate.runtime.productionPostgresComposeSha256);
  if (candidate.qualificationWorkflow?.event) {
    readPinned(join(frontend, PRIVATE_FRONTEND_WORKFLOW), candidate.sourceApproval.frontendWorkflowSha256);
    readPinned(join(sourceDirectory(sourceRoot, "course"), PRIVATE_QUALIFICATION_WORKFLOW),
      candidate.sourceApproval.qualificationWorkflowSha256);
  }
  const inputs = artifactBuildInputs(sourceRoot, candidate);
  let migrationSelection;
  for (const [service, selected] of Object.entries(candidate.sources)) {
    readPinned(join(sourceDirectory(sourceRoot, service), SOURCE_CI_WORKFLOW), selected.ciWorkflowSha256);
  }
  for (const component of ARTIFACT_COMPONENTS) {
    const { key, local, source: service } = component;
    const artifact = candidate.artifacts[key], repository = qualifiedRepository(component);
    assert.equal(inputs[key], artifact.buildInputsSha256, "Exact reviewed build inputs required");
    const digest = canonicalDigest(artifact.image, repository);
    if (key === "gateway" && [3,4].includes(candidate.imageEvidenceVersion) && artifact.buildMode === "reused") {
      const binding = gatewayReuseBinding(frontend, candidate.sources.frontend.commit, artifact.producer.workflow);
      assert.equal(binding.inputsSha256, artifact.reusedGateway.inputsSha256);
      verifyGatewaySelectionAttestation({ current: candidate.buildWorkflow, origin: artifact.producer.workflow, digest, binding, trust,
        bundle: readPinned(join(evidence, "gateway-reuse-selection-bundle.json"), artifact.reusedGateway.selectionBundleSha256) });
    }
    if (key === "frontendMigration" && candidate.imageEvidenceVersion === 4) {
      const reuse = artifact.reusedMigration;
      for (const [filename, field] of [["selection-bundle","selectionBundleSha256"],["schema-receipt","schemaReceiptSha256"],
        ["schema-bundle","schemaBundleSha256"]]) {
        readPinned(join(evidence,`frontend-migration-migration-${filename}.json`),reuse[field]);
      }
      migrationSelection = verifyMigrationSelectionFiles({evidence,sourceRoot,revision:candidate.sources.frontend.commit,
        current:candidate.buildWorkflow,image:artifact.image,trust});
      assert.deepEqual(migrationSelection.binding.original,artifact.producer.workflow);
      assert.equal(migrationSelection.binding.inputsSha256,reuse.inputsSha256);
      assert.equal(migrationSelection.schema.schemaBaselineSha256,candidate.frontendMigration.schemaBaselines[18]);
    }
    const index = readPinned(join(evidence, local + "-index.json"), digest);
    assertRegistryPlatform(index);
    const indexDocument = parse(index);
    assert.equal(indexDocument.schemaVersion, 2);
    assert.ok(["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"].includes(indexDocument.mediaType));
    assert.equal(indexDocument.manifests.length, 2, "Image index and its BuildKit attestation required");
    assert.ok(indexDocument.manifests.every(descriptor => isArtifactDigest(descriptor.digest)));
    const options = { workflow: artifact.producer.workflow, subjectName: repository, digest, privateRepository: service !== "frontend" };
    const bundle = readPinned(join(evidence, local + "-bundle.json"), artifact.provenanceSha256);
    const provenance = readPinned(join(evidence, local + "-buildkit-provenance.json"), artifact.builderProvenanceSha256);
    const sbom = readPinned(join(evidence, local + "-sbom.json"), artifact.sbomSha256);
    const verification = readPinned(join(evidence, local + "-verification.json"), artifact.verificationSha256);
    const runtimeReceipt = parse(readPinned(join(evidence, local + "-runtime", "verification.json"), artifact.runtimeVerificationSha256));
    assert.equal(runtimeReceipt.image?.Id, artifact.localImageId, "Scan and harness must use the same image");
    if (service === "frontend" && !candidate.qualificationWorkflow) {
      assertBuilderSource(parse(provenance), candidate.sources[service].repository, candidate.sources[service].commit);
      assertSbom(parse(sbom));
    } else {
      const manifest = readArtifactEvidence(join(evidence, local + "-buildkit-manifest.json"));
      const blobs = new Map([[artifactHash(provenance), provenance], [artifactHash(sbom), sbom]]);
      readPrivateBuildkitEvidence(index, { repository: artifact.producer.workflow.repository,
        commit: artifact.producer.sourceCommit, kind: service === "frontend" ? local : component.sourceBound ? "migration" : "runtime" },
      () => manifest, digest => blobs.get(digest));
    }
    assertOfflineImageAttestation(parse(verification), options);
    checkOfflineAttestation(index, bundle, options, trust);
    verifyArtifactRuntime(evidence, sourceRoot, component, artifact.image);
  }
  const report = readPinned(join(evidence, "container-harness.json"), candidate.integration.reportSha256);
  const rehearsal = parse(readArtifactEvidence(join(evidence, "frontend-migration-rehearsal.json")));
  const migration = candidate.artifacts.frontendMigration, fixture = candidate.frontendMigration.fixtureProof;
  const schema = bindFrontendSchemaEvidence(undefined,rehearsal,frontendMigrationArtifact(frontend),
    migration.producer.sourceCommit,migration.image.split("@")[1]);
  assert.deepEqual(schema.schemaBaselines,candidate.frontendMigration.schemaBaselines);
  if (fixture?.mode === "reused") {
    const {dependencyObservation} = parse(readArtifactEvidence(join(evidence,"frontend-migration-retained-dependencies.json")));
    const revisions = Object.fromEntries(Object.entries(candidate.sources).map(([service,value])=>[service,value.commit]));
    const origin = verifyRetainedPrivateFixtureOffline({directory:join(evidence,retainedFixtureDir),trust,sourceRoot,revisions,
      signedSelection:migrationSelection?.binding,migrationImageDigest:migration.image.split("@")[1],dependencyObservation});
    assert.deepEqual(origin.fixtureProof,fixture);
    assert.deepEqual(origin.rehearsal,rehearsal);
  }
  const qualified = qualifyHarness(candidate, parse(report), report, rehearsal,migration.producer.sourceCommit);
  for (const [key, result] of Object.entries(qualified.integration)) assert.equal(candidate.integration[key], result);
  return { state: "offline-image-evidence-verified", liveAuthorized: false, candidateSha256: expectedHash, candidate };
}

// This compares offline evidence shape and actual recorded rounds. It does not
// authenticate the candidate bytes; verifyOfflinePrivateRollback does both.
export function checkMixedNamespaceRollback(current, previous, proof, { currentHash, previousHash }) {
  validatePrivateImageManifest(current);
  assert.deepEqual(validateOfflineStagingCandidateEnvelope(previous, "historical"), []);
  assert.ok(isArtifactDigest(currentHash) && isArtifactDigest(previousHash) && currentHash !== previousHash);
  assert.notEqual(current.releaseId, previous.releaseId);
  assert.equal(proof?.registryProfile, profile);
  assert.equal(proof.currentManifestSha256, currentHash);
  assert.equal(proof.previousManifestSha256, previousHash);

  exactRoles(previous.artifacts);
  const previousImages = {};
  for (const component of ARTIFACT_COMPONENTS) {
    const { key } = component;
    const image = previous.artifacts[key]?.image;
    canonicalDigest(image, artifactRepository(component));
    if (key === "courseRuntime" || key === "communityRuntime") {
      assert.notEqual(image.split("@")[1], current.artifacts[key].image.split("@")[1], "Distinct previous runtime digest required");
    }
    previousImages[key] = image;
  }
  const checker = fileURLToPath(new URL("./offline_private_rollback.py", import.meta.url));
  const input = JSON.stringify({ current, previous: { releaseId: previous.releaseId, images: previousImages }, proof });
  const stdout = execFileSync("python3", ["-B", checker], { input, encoding: "utf8", timeout: 10_000,
    maxBuffer: 64_000, stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH } });
  assert.equal(stdout, "OFFLINE_COMPATIBILITY_ROUNDS_VERIFIED\n");
  return Object.fromEntries(runtimeKeys.map(key => [key, previousImages[key]]));
}

export function verifyOfflineHistoricalManifest({ file, bundle, expectedHash, trust, paired }) {
  validatePinnedRoot(trust?.public);
  return verifyManifest(file, bundle, expectedHash, trust, true, paired);
}

export function verifyOfflinePrivateRollback({ current, previous, compatibilityFile, compatibilityBundle, compatibilityHash, trust }) {
  const checked = verifyOfflinePrivateManifest({ ...current, trust });
  const predecessor = verifyOfflineHistoricalManifest({ ...previous, trust });
  const proofBytes = readPinned(compatibilityFile, compatibilityHash);
  const qualification = checked.candidate.qualificationWorkflow;
  checkOfflineAttestation(proofBytes, readArtifactEvidence(compatibilityBundle), {
    subjectName: "compatibility-proof.json", digest: compatibilityHash, workflow: qualification ?? checked.candidate.buildWorkflow,
    qualification: Boolean(qualification), privateRepository: Boolean(qualification),
  }, trust);
  const proof = parse(proofBytes);
  const rollbackImages = checkMixedNamespaceRollback(checked.candidate, predecessor, proof,
    { currentHash: current.expectedHash, previousHash: previous.expectedHash });
  return { state: "offline-rollback-evidence-verified", liveAuthorized: false, rollbackImages,
    currentManifestSha256: current.expectedHash, previousManifestSha256: previous.expectedHash, compatibilitySha256: compatibilityHash };
}
