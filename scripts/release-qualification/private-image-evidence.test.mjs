import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository } from "../../ops/platform/artifact-build-inputs.mjs";
import { bindStagingCandidateProfile } from "../../ops/platform/artifact-candidate.mjs";
import { assertOfflineImageAttestation, checkMixedNamespaceRollback, offlineAttestationArguments,
  validateOfflineTrustRoots, validatePrivateImageManifest, verifyOfflinePrivateManifest, verifyOfflineHistoricalManifest } from "./private-image-evidence.mjs";
import { assertAutomaticCompletionBinding } from "./automatic-private-release.mjs";
import { validateStagingReplacementCandidate } from "../../ops/platform/release.mjs";
import { PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL, PRIVATE_FRONTEND_WORKFLOW, PRIVATE_QUALIFICATION_APPROVAL, PRIVATE_QUALIFICATION_WORKFLOW,
  SOURCE_CI_WORKFLOW, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW, privateSourceTuple } from "../../ops/platform/source-policy.mjs";

function fixture() {
  const candidate = JSON.parse(readFileSync(new URL("../../ops/platform/release.candidate.json", import.meta.url), "utf8"));
  const refs = { frontend: "1".repeat(40), course: "2".repeat(40), community: "3".repeat(40) };
  candidate.releaseId = "p1-4310-1";
  candidate.sources = Object.fromEntries(Object.entries(refs).map(([service, commit], index) => [service, {
    repository: `https://github.com/${SOURCE_REPOSITORIES[service]}.git`, repositoryId: SOURCE_REPOSITORY_IDS[service],
    commit, ciRunId: String(4210 + index), ciAttempt: 1, ciEvent: "push", ciWorkflowSha256: artifactHash(service + "ci"),
    requiredChecks: "passed",
  }]));
  candidate.sourceApproval = { mode: "trusted-main-ci", runId: "4310", runAttempt: 1, verifiedAt: "2026-12-10T12:00:00.000Z",
    trigger: { source: "frontend", event: "workflow_run", actorGithubUserId: "8996309", commit: refs.frontend,
      ciRunId: candidate.sources.frontend.ciRunId, ciAttempt: 1 } };
  candidate.approval.releaseId = candidate.releaseId;
  candidate.integration = { state: "passed", reportSha256: artifactHash("harness"), frontendMigrationRehearsalSha256: artifactHash("schema") };
  candidate.contractManifestSha256 = artifactHash("v1 contract");
  candidate.contractPhase = "p2";
  candidate.phase2ContractManifestSha256 = artifactHash("p2 contract");
  candidate.phase2ContractRevisions = { course: refs.course, community: refs.community, enrollmentEvent: refs.community };
  candidate.frontendMigration = { sourceCommit: refs.frontend, sqlArtifactSha256: "5".repeat(64), schemaBaselines: { 18: "6".repeat(64) },
    contractManifestSha256: candidate.contractManifestSha256, contractPhase: "p2", phase2ContractManifestSha256: candidate.phase2ContractManifestSha256 };
  candidate.buildWorkflow = { repository: SOURCE_REPOSITORIES.frontend, ref: "refs/heads/main", commit: refs.frontend, runId: "4310", attempt: "1" };
  candidate.runtime = { composeSha256: artifactHash("compose"), productionPostgresComposeSha256: artifactHash("overlay") };
  candidate.imageEvidenceVersion = 1;
  for (const component of ARTIFACT_COMPONENTS) {
    const commit = refs[component.source];
    candidate.artifacts[component.key] = { image: `${artifactRepository(component)}@${artifactHash(component.key + "previous")}`,
      localImageId: artifactHash(component.key + "id"), scan: "passed", sbomSha256: artifactHash("sbom"),
      provenanceSha256: artifactHash("attestation"), builderProvenanceSha256: artifactHash("builder"),
      verificationSha256: artifactHash("verification"), buildInputsSha256: artifactHash("inputs"),
      buildMode: "built", platform: "linux/amd64", selectedSourceCommit: commit,
      producer: { sourceCommit: commit, workflow: structuredClone(candidate.buildWorkflow) } };
  }
  const previous = bindStagingCandidateProfile(candidate, "refs/heads/main");
  const current = structuredClone(previous);
  current.version = 4;
  current.artifactRegistryProfile = "private-api-v1";
  current.imageEvidenceVersion = 2;
  current.releaseId = "p1-4311-1";
  current.approval.releaseId = current.releaseId;
  current.sourceApproval.runId = "4311";
  current.buildWorkflow.runId = "4311";
  current.buildWorkflow.path = SOURCE_WORKFLOW;
  for (const component of ARTIFACT_COMPONENTS) {
    const { key, source, local } = component;
    const image = current.artifacts[key], selected = current.sources[source];
    if (source !== "frontend") image.image = `ghcr.io/princessdardan/lash-her-private-${local}@${artifactHash(key + "new")}`;
    image.runtimeVerificationSha256 = artifactHash(local + "verify");
    image.producer.workflow = source === "frontend" ? structuredClone(current.buildWorkflow) : {
      repository: SOURCE_REPOSITORIES[source], path: SOURCE_CI_WORKFLOW, ref: "refs/heads/main", commit: selected.commit,
      runId: selected.ciRunId, attempt: "1",
    };
  }
  return { current, previous };
}

function verification(workflow, subjectName, digest, privateRepository = true) {
  const uri = `https://github.com/${workflow.repository}/${workflow.path}@${workflow.ref}`;
  const runInvocationURI = `https://github.com/${workflow.repository}/actions/runs/${workflow.runId}/attempts/${workflow.attempt}`;
  const service = Object.keys(SOURCE_REPOSITORIES).find(name => SOURCE_REPOSITORIES[name] === workflow.repository);
  return [{ verificationResult: { signature: { certificate: {
    issuer: "https://token.actions.githubusercontent.com", subjectAlternativeName: uri, buildSignerURI: uri,
    buildSignerDigest: workflow.commit, sourceRepositoryURI: `https://github.com/${workflow.repository}`,
    sourceRepositoryIdentifier: SOURCE_REPOSITORY_IDS[service], sourceRepositoryOwnerIdentifier: "8996309",
    sourceRepositoryDigest: workflow.commit, sourceRepositoryRef: workflow.ref, runnerEnvironment: "github-hosted",
    sourceRepositoryVisibilityAtSigning: privateRepository ? "private" : "public", buildTrigger: "push", runInvocationURI,
  } }, statement: { predicateType: "https://slsa.dev/provenance/v1", subject: [{ name: subjectName, digest: { sha256: digest.slice(7) } }],
    predicate: { runDetails: { metadata: { invocationId: runInvocationURI } } } } } }];
}

test("the exact private manifest passes offline shape checks and remains refused by the live validator", () => {
  const { current, previous } = fixture();
  validatePrivateImageManifest(current);
  assert.deepEqual(validateStagingReplacementCandidate(previous), []);
  assert.ok(validateStagingReplacementCandidate(current).length > 0);
  current.version = 3;
  delete current.artifactRegistryProfile;
  delete current.imageEvidenceVersion;
  for (const artifact of Object.values(current.artifacts)) delete artifact.producer;
  assert.ok(validateStagingReplacementCandidate(current).some(message => message.includes("offline only")));
});

test("private assembly separates the exact frontend producer from the private release signer", () => {
  const { current } = fixture();
  current.qualificationWorkflow = { repository: SOURCE_REPOSITORIES.course, path: PRIVATE_QUALIFICATION_WORKFLOW,
    ref: "refs/heads/main", commit: current.sources.course.commit, runId: "8362", attempt: "1" };
  current.releaseId = "p1-8362-1";
  current.approval.releaseId = current.releaseId;
  current.sourceApproval = { mode: PRIVATE_QUALIFICATION_APPROVAL, operatorGithubUserId: "8996309", runId: "8362", runAttempt: 1,
    verifiedAt: current.sourceApproval.verifiedAt, qualificationTargetProfile: current.sourceApproval.qualificationTargetProfile };
  current.buildWorkflow.path = PRIVATE_FRONTEND_WORKFLOW;
  for (const name of ["gateway", "frontendMigration"]) current.artifacts[name].producer.workflow = structuredClone(current.buildWorkflow);
  assert.doesNotThrow(() => validatePrivateImageManifest(current));
  assert.ok(validateStagingReplacementCandidate(current).length > 0);
  for (const change of [x => { x.qualificationWorkflow.repository = SOURCE_REPOSITORIES.frontend; },
    x => { x.qualificationWorkflow.commit = x.sources.community.commit; }, x => { x.qualificationWorkflow.attempt = "2"; },
    x => { x.buildWorkflow.path = SOURCE_WORKFLOW; }, x => { x.sourceApproval.operatorGithubUserId = "42"; }]) {
    const bad = structuredClone(current); change(bad); assert.throws(() => validatePrivateImageManifest(bad));
  }

  const workflow = current.qualificationWorkflow, digest = artifactHash("qualified candidate");
  const options = { workflow, subjectName: "release.candidate.json", digest, privateRepository: true, qualification: true };
  const results = verification(workflow, options.subjectName, digest);
  const certificate = results[0].verificationResult.signature.certificate;
  certificate.buildTrigger = "workflow_dispatch";
  assert.doesNotThrow(() => assertOfflineImageAttestation(results, options));
  assert.throws(() => assertOfflineImageAttestation(results, { ...options, qualification: false }));
  certificate.buildTrigger = "push";
  assert.throws(() => assertOfflineImageAttestation(results, options));
});

for (const [name, change] of Object.entries({
  "missing component": value => { delete value.artifacts.courseMigration; },
  "an untrusted extra component": value => { value.artifacts.worker = value.artifacts.courseRuntime; },
  "cross-service private name": value => { value.artifacts.courseMigration.image = value.artifacts.communityMigration.image; },
  "legacy API package mixed into a private candidate": (value, previous) => { value.artifacts.courseRuntime.image = previous.artifacts.courseRuntime.image; },
  "runtime digest used on the distinct migration target": value => { value.artifacts.courseMigration.image =
    value.artifacts.courseMigration.image.split("@")[0] + "@" + value.artifacts.courseRuntime.image.split("@")[1]; },
  "unsigned scan result": value => { value.artifacts.gateway.scan = "pending"; },
  "missing retained scan evidence": value => { delete value.artifacts.communityRuntime.runtimeVerificationSha256; },
  "frontend masquerading as the API producer": value => { value.artifacts.courseRuntime.producer.workflow = value.buildWorkflow; },
  "the wrong API CI run": value => { value.artifacts.courseRuntime.producer.workflow.runId = "8973"; },
  "verifier downgrade": value => { value.imageEvidenceVersion = 1; },
  "manifest downgrade": value => { value.version = 3; },
  "a different source approval": value => { value.sourceApproval.runId = "4400"; },
  "an already approved release": value => { value.approval.state = "approved"; },
})) test(`private manifest refuses ${name}`, () => {
  const { current, previous } = fixture();
  change(current, previous);
  assert.throws(() => validatePrivateImageManifest(current));
});

test("verified private attestation claims pin the service, source, run, issuer and immutable subject", () => {
  const { current } = fixture();
  for (const key of ["courseRuntime", "communityMigration"]) {
    const artifact = current.artifacts[key];
    const [subjectName, digest] = artifact.image.split("@");
    const workflow = artifact.producer.workflow, options = { workflow, subjectName, digest, privateRepository: true };
    assertOfflineImageAttestation(verification(workflow, subjectName, digest), options);
    const other = verification(current.buildWorkflow, subjectName, digest);
    assert.throws(() => assertOfflineImageAttestation(other, options));
    for (const change of [
      result => { result.signature.certificate.issuer = "https://untrusted.invalid"; },
      result => { result.signature.certificate.runnerEnvironment = "self-hosted"; },
      result => { result.signature.certificate.runInvocationURI += "2"; },
      result => { result.signature.certificate.sourceRepositoryIdentifier = SOURCE_REPOSITORY_IDS.frontend; },
      result => { result.statement.subject[0].digest.sha256 = "0".repeat(64); },
      result => { delete result.statement.predicate.runDetails.metadata.invocationId; },
    ]) {
      const report = verification(workflow, subjectName, digest);
      change(report[0].verificationResult);
      assert.throws(() => assertOfflineImageAttestation(report, options));
    }
  }
});

test("historical proof accepts its exact single subject or its independently pinned two-subject pair", () => {
  const { previous } = fixture();
  const workflow = { ...previous.buildWorkflow, path: SOURCE_WORKFLOW };
  const options = { workflow, subjectName: "release.candidate.json", digest: artifactHash("candidate"), historical: true };
  const report = verification(workflow, options.subjectName, options.digest, false);
  assertOfflineImageAttestation(report, options);
  const pairedDigest = artifactHash("signed media pair");
  const subjects = report[0].verificationResult.statement.subject;
  subjects.unshift({ name: "community-media-pair.json", digest: { sha256: pairedDigest.slice(7) } });
  assertOfflineImageAttestation(report, { ...options, pairedDigest });
  assert.throws(() => assertOfflineImageAttestation(report, options));
  assert.throws(() => assertOfflineImageAttestation(report, { ...options, pairedDigest: artifactHash("unrelated pair") }));
  subjects[0].name = "foreign.json";
  assert.throws(() => assertOfflineImageAttestation(report, { ...options, pairedDigest }));
  subjects[0].name = options.subjectName;
  assert.throws(() => assertOfflineImageAttestation(report, { ...options, pairedDigest }));
});

test("offline CLI pins the subject, trusted root, exact workflow identity, issuer and hosted runner", () => {
  const workflow = fixture().current.artifacts.courseRuntime.producer.workflow;
  const args = offlineAttestationArguments({ subject: "/tmp/index", bundle: "/tmp/bundle", root: "/tmp/private" },
    { workflow, privateRepository: true });
  assert.deepEqual(args.slice(0, 7), ["attestation", "verify", "/tmp/index", "--bundle", "/tmp/bundle", "--custom-trusted-root", "/tmp/private"]);
  for (const [flag, value] of [
    ["--cert-identity", `https://github.com/${workflow.repository}/${SOURCE_CI_WORKFLOW}@refs/heads/main`],
    ["--cert-oidc-issuer", "https://token.actions.githubusercontent.com"], ["--source-digest", workflow.commit], ["--signer-digest", workflow.commit],
  ]) assert.equal(args[args.indexOf(flag) + 1], value);
  assert.ok(args.includes("--deny-self-hosted-runners") && args.includes("--no-public-good"));
  assert.ok(!args.includes("--bundle-from-oci"));
  const pair = value => ({ bytes: Buffer.from(value), sha256: artifactHash(value) });
  validateOfflineTrustRoots({ public: pair("fixture public"), private: pair("fixture private") });
  assert.throws(() => validateOfflineTrustRoots({ public: pair("combined root"), private: pair("combined root") }));
  assert.throws(() => validateOfflineTrustRoots({ public: pair("combined root") }));
});

function compatibility(current, previous) {
  const images = candidate => Object.fromEntries(Object.entries(candidate.artifacts).map(([key, entry]) => [key, entry.image]));
  const checks = ["frontend-sdk-oidc-catalog-tls", "signed-project-and-public-route-boundaries", "authenticated-idempotent-enrollment",
    "private-peer-spoofing-and-direct-backend-denial", "signed-mux-only-exception", "publisher-projection-and-worker-loop",
    "actual-community-authority-client", "worker-restart-requested", "worker-recovered-after-restart",
    "public-tls-missing-workload-denied", "public-metrics-hidden", "private-course-tls-catalog",
    "private-application-credential-required", "private-community-peer-denied", "maintenance-holds-application-writes"];
  const runtime = { gateway: ["gateway", "course-tls", "community-tls"],
    courseRuntime: ["course-api", "course-publisher", "course-snapshot", "course-media", "course-export-cleanup"],
    communityRuntime: ["community-api", "community-worker"] };
  const rounds = ["current", "compatible-rollback", "restore-current"].map((phase, index) => {
    const refs = images(index === 1 ? previous : current);
    const records = checks.map(name => ({ name, passed: true }));
    const runningImages = Object.entries(runtime).flatMap(([key, services]) => services.map(service => ({
      service, containerId: artifactHash(phase + service).slice(7), reference: refs[key],
    })));
    return { phase, records, runningImages, recoveredPendingEvents: index === 0 ? 0 : 2,
      preservedPriorBusinessRows: true, gracefulStop: { processes: runningImages.map(row => ({
        ...row, running: false, oomKilled: false, exitCode: 0,
      })) } };
  });
  rounds[0].ordinaryAdminFixture = { status: "STAGING_FIXTURE_TWO_GRANTS_CREATED", coursePublished: false,
    retainedWork: { status: "STAGING_DURABLE_WORK_RETAINED" },
    recoveredWork: { status: "STAGING_DURABLE_WORK_RECOVERED", eventsRecovered: 2 } };
  return { status: "PUBLISHED_APPLICATION_ROLLBACK_AND_DURABLE_RECOVERY_PASS", registryProfile: "private-api-v1", cleanupPassed: true,
    actualStagingChanged: false, applicationVersionOverlapped: false, images: images(current), rollbackImages: images(previous),
    currentManifestSha256: artifactHash(JSON.stringify(current)), previousManifestSha256: artifactHash(JSON.stringify(previous)),
    currentRelease: current.releaseId, rollbackRelease: previous.releaseId, rounds };
}

test("offline rollback proves private forward and legacy predecessor independently with an unchanged gateway", () => {
  const { current, previous } = fixture();
  const proof = compatibility(current, previous);
  const pins = { currentHash: proof.currentManifestSha256, previousHash: proof.previousManifestSha256 };
  assert.deepEqual(checkMixedNamespaceRollback(current, previous, proof, pins), {
    gateway: previous.artifacts.gateway.image, courseRuntime: previous.artifacts.courseRuntime.image,
    communityRuntime: previous.artifacts.communityRuntime.image,
  });
  for (const change of [
    proof => { proof.previousManifestSha256 = proof.currentManifestSha256; },
    proof => { proof.rollbackImages.courseRuntime = proof.images.courseRuntime; },
    proof => { proof.rounds[1].runningImages[4].reference = proof.images.courseRuntime; },
    proof => { proof.rounds[1].runningImages.pop(); },
    proof => { proof.rounds[1].recoveredPendingEvents = 0; },
    proof => { proof.rounds[1].records[0].passed = false; },
    proof => { proof.rounds[1].gracefulStop.processes.fill(proof.rounds[1].gracefulStop.processes[0]); },
    proof => { proof.rounds[1].gracefulStop.processes[0].service = "course-publisher"; },
    proof => { proof.rounds[1].gracefulStop.processes[0].containerId = ""; },
    proof => { proof.rounds[1].gracefulStop.processes[0].reference = proof.images.communityRuntime; },
  ]) {
    const altered = structuredClone(proof);
    change(altered);
    assert.throws(() => checkMixedNamespaceRollback(current, previous, altered, pins));
  }
  previous.artifacts.courseRuntime.image = current.artifacts.courseRuntime.image;
  assert.throws(() => checkMixedNamespaceRollback(current, previous, compatibility(current, previous), pins));
});

test("offline verification refuses unpinned bytes and an unsigned manifest even with valid structure", t => {
  const directory = mkdtempSync(join(tmpdir(), "private-manifest-test-"));
  t.after(() => rmSync(directory, { force: true, recursive: true }));
  const file = join(directory, "release.candidate.json");
  const bundle = join(directory, "manifest-bundle.json");
  const fixtureRoot = label => ({ bytes: Buffer.from(label), sha256: artifactHash(label) });
  const trust = { public: fixtureRoot("invalid public root"), private: fixtureRoot("invalid private root") };
  const { current, previous } = fixture();
  for (const [manifest, verify] of [[current, verifyOfflinePrivateManifest], [previous, verifyOfflineHistoricalManifest]]) {
    writeFileSync(file, JSON.stringify(manifest));
    writeFileSync(bundle, JSON.stringify({ mediaType: "fixture, no verified signature" }));
    assert.throws(() => verify({ file, bundle, trust, expectedHash: artifactHash("not the file") }), /reviewed evidence hash/u);
    assert.throws(() => verify({ file, bundle, trust, expectedHash: artifactHash(readFileSync(file)) }));
  }
});


test("automatic private evidence binds the exact tuple, trigger and independently verified signing event", () => {
  const { current } = fixture();
  const revisions = Object.fromEntries(Object.entries(current.sources).map(([service, source]) => {
    source.sourceProtection = "signed-owner-merge-and-ci";
    return [service, source.commit];
  }));
  const signer = {repository: SOURCE_REPOSITORIES.course, path: PRIVATE_QUALIFICATION_WORKFLOW, ref: "refs/heads/main",
    commit: revisions.course, runId: "8362", attempt: "1", event: "workflow_run", actorGithubUserId: "8996309",
    trigger: {service: "course", commit: revisions.course, runId: current.sources.course.ciRunId}};
  current.qualificationWorkflow = signer;
  current.releaseId = current.approval.releaseId = "p1-8362-1";
  current.sourceApproval = {mode: PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL, runId: signer.runId, runAttempt: 1,
    verifiedAt: current.sourceApproval.verifiedAt, qualificationTargetProfile: current.sourceApproval.qualificationTargetProfile,
    sourceTupleSha256: privateSourceTuple(revisions), frontendWorkflowSha256: artifactHash("frontend workflow"),
    qualificationWorkflowSha256: artifactHash("private workflow")};
  current.buildWorkflow.path = PRIVATE_FRONTEND_WORKFLOW;
  current.buildWorkflow.event = "workflow_run";
  for (const name of ["gateway", "frontendMigration"]) current.artifacts[name].producer.workflow = structuredClone(current.buildWorkflow);
  validatePrivateImageManifest(current);
  // The verified resolver returns raw source records. Qualification applies
  // the signed profile to each carrier before the final sealing recheck.
  const authority = Object.fromEntries(Object.entries(current.sources).map(([service, source]) => {
    const { qualificationTargetProfile, ...proof } = source;
    assert.deepEqual(qualificationTargetProfile, current.qualificationTargetProfile);
    return [service, proof];
  }));
  assert.notDeepEqual(current.sources, authority);
  const recheck = { sources: authority, tuple: current.sourceApproval.sourceTupleSha256,
    qualificationWorkflow: structuredClone(signer), frontendWorkflow: structuredClone(current.buildWorkflow) };
  const duplicate = { ...recheck, qualificationWorkflow: { ...signer, runId: "8363" } };
  assertAutomaticCompletionBinding(current, recheck, "recheck");
  assertAutomaticCompletionBinding(current, duplicate, "duplicate");
  assert.throws(() => assertAutomaticCompletionBinding(current, duplicate, "recheck"));
  assert.throws(() => assertAutomaticCompletionBinding(current, recheck, "duplicate"));
  const redelivered = structuredClone(current);
  redelivered.qualificationWorkflow.trigger = { service: "frontend", delivery: "owner-redelivery" };
  const redelivery = { ...duplicate, qualificationWorkflow: { ...redelivered.qualificationWorkflow, runId: "8364" } };
  assertAutomaticCompletionBinding(redelivered, redelivery, "duplicate");
  assert.throws(() => assertAutomaticCompletionBinding(redelivered, duplicate, "duplicate"), /another delivery mode/u);
  assert.throws(() => assertAutomaticCompletionBinding(current, redelivery, "duplicate"), /another delivery mode/u);
  const reused = structuredClone(current);
  reused.imageEvidenceVersion = 3;
  reused.artifacts.gateway.buildMode = "reused";
  reused.artifacts.gateway.reusedGateway = { version: 1, inputsSha256: artifactHash("gateway closure"), selectionBundleSha256: artifactHash("selection signature") };
  const original = { ...reused.buildWorkflow, commit: "f".repeat(40), runId: "4301" };
  reused.artifacts.gateway.producer = { sourceCommit: original.commit, workflow: original };
  validatePrivateImageManifest(reused);
  assert.ok(validateStagingReplacementCandidate(reused).length > 0);
  assertAutomaticCompletionBinding(reused, { ...recheck, gatewayReused: true }, "recheck");
  assert.throws(() => assertAutomaticCompletionBinding(reused, recheck, "recheck"));
  for (const mutate of [
    bad => { bad.imageEvidenceVersion = 2; },
    bad => { bad.artifacts.gateway.reusedGateway.inputsSha256 = "unpinned"; },
    bad => { bad.artifacts.gateway.producer.workflow.runId = bad.buildWorkflow.runId; },
    bad => { bad.artifacts.gateway.producer.workflow.attempt = "2"; },
    bad => { bad.artifacts.frontendMigration.producer = bad.artifacts.gateway.producer; },
    bad => { bad.artifacts.courseRuntime.reusedGateway = bad.artifacts.gateway.reusedGateway; },
  ]) {
    const bad = structuredClone(reused); mutate(bad);
    assert.throws(() => validatePrivateImageManifest(bad));
  }
  const migration = structuredClone(reused);
  migration.imageEvidenceVersion = 4;
  migration.artifacts.frontendMigration.buildMode = "reused";
  migration.artifacts.frontendMigration.producer = {sourceCommit:original.commit,workflow:original};
  migration.artifacts.frontendMigration.reusedMigration = {
    version:1,inputsSha256:artifactHash("migration closure"),selectionBundleSha256:artifactHash("selected migration"),
    schemaReceiptSha256:artifactHash("original schema"),schemaBundleSha256:artifactHash("schema signature"),
  };
  validatePrivateImageManifest(migration);
  assert.ok(validateStagingReplacementCandidate(migration).length>0);
  assertAutomaticCompletionBinding(migration,{...recheck,gatewayReused:true,migrationReused:true},"recheck");
  assert.throws(()=>assertAutomaticCompletionBinding(migration,{...recheck,gatewayReused:true},"recheck"));
  for (const mutate of [
    value=>{value.imageEvidenceVersion=3;},
    value=>{delete value.artifacts.frontendMigration.reusedMigration.schemaBundleSha256;},
    value=>{value.artifacts.frontendMigration.producer.workflow.runId=value.buildWorkflow.runId;},
    value=>{value.artifacts.frontendMigration.producer.workflow.attempt="2";},
    value=>{value.artifacts.courseMigration.reusedMigration=value.artifacts.frontendMigration.reusedMigration;},
  ]) {
    const bad=structuredClone(migration);
    mutate(bad);
    assert.throws(()=>validatePrivateImageManifest(bad));
  }
  for (const mutate of [
    bad => { delete bad.sources.frontend.qualificationTargetProfile; },
    bad => { bad.sources.frontend.qualificationTargetProfile.id = "wrong-profile"; },
    bad => { bad.qualificationTargetProfile.sha256 = artifactHash("other profile"); },
    bad => { bad.sources.course.commit = "f".repeat(40); },
    bad => { bad.sources.community.ciRunId = "9999"; },
    bad => { bad.sources.community.unverifiedExtraField = true; },
  ]) {
    const bad = structuredClone(current);
    mutate(bad);
    assert.throws(() => assertAutomaticCompletionBinding(bad, recheck, "recheck"));
    assert.throws(() => assertAutomaticCompletionBinding(bad, duplicate, "duplicate"));
  }
  const overlap = structuredClone(current);
  overlap.qualificationWorkflow.sourceCommit = revisions.course;
  overlap.qualificationWorkflow.commit = "a".repeat(40);
  overlap.buildWorkflow.sourceCommit = revisions.frontend;
  overlap.buildWorkflow.commit = "b".repeat(40);
  for (const key of ["gateway", "frontendMigration"]) {
    overlap.artifacts[key].producer.workflow = structuredClone(overlap.buildWorkflow);
  }
  validatePrivateImageManifest(overlap);
  const overlapAuthority = { ...recheck, qualificationWorkflow: overlap.qualificationWorkflow, frontendWorkflow: overlap.buildWorkflow };
  assertAutomaticCompletionBinding(overlap, overlapAuthority, "recheck");
  assert.throws(() => assertAutomaticCompletionBinding(overlap, recheck, "recheck"));
  const overlapWorkflow = overlap.qualificationWorkflow;
  const overlapDigest = artifactHash("qualified documentation overlap");
  const overlapOptions = {workflow: overlapWorkflow, subjectName: "release.candidate.json", digest: overlapDigest,
    privateRepository: true, qualification: true};
  const signedWorkflow = verification(overlapWorkflow, overlapOptions.subjectName, overlapDigest);
  const overlapCertificate = signedWorkflow[0].verificationResult.signature.certificate;
  overlapCertificate.buildTrigger = "workflow_run";
  assertOfflineImageAttestation(signedWorkflow, overlapOptions);
  overlapCertificate.sourceRepositoryDigest = revisions.course;
  assert.throws(() => assertOfflineImageAttestation(signedWorkflow, overlapOptions));
  for (const breakBinding of [
    bad => {delete bad.buildWorkflow.sourceCommit;},
    bad => {bad.qualificationWorkflow.sourceCommit = revisions.community;},
    bad => {bad.artifacts.frontendMigration.producer.workflow.commit = revisions.frontend;},
  ]) {
    const bad = structuredClone(overlap);
    breakBinding(bad);
    assert.throws(() => validatePrivateImageManifest(bad));
  }
  assert.ok(validateStagingReplacementCandidate(current).length);
  for (const mutate of [
    bad => { bad.qualificationWorkflow.trigger.runId = "555"; },
    bad => { bad.qualificationWorkflow.actorGithubUserId = "9"; },
    bad => { bad.sourceApproval.mode = PRIVATE_QUALIFICATION_APPROVAL; bad.sourceApproval.operatorGithubUserId = "8996309"; },
    bad => { bad.sourceApproval.sourceTupleSha256 = artifactHash("different tuple"); },
    bad => { delete bad.sourceApproval.qualificationWorkflowSha256; },
    bad => { bad.sources.frontend.ciAttempt = 2; },
  ]) {
    const bad = structuredClone(current);
    mutate(bad);
    assert.throws(() => validatePrivateImageManifest(bad));
  }
  const options = {workflow: signer, subjectName: "release.candidate.json", digest: artifactHash("auto candidate"),
    qualification: true, privateRepository: true};
  const report = verification(signer, options.subjectName, options.digest);
  const certificate = report[0].verificationResult.signature.certificate;
  certificate.buildTrigger = "workflow_run";
  assertOfflineImageAttestation(report, options);
  certificate.buildTrigger = "workflow_dispatch";
  assert.throws(() => assertOfflineImageAttestation(report, options));
});
