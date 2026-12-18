import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_COMPONENTS, ARTIFACT_PLATFORM, artifactBuildInputs, artifactHash, artifactRepository,
  isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { bindFrontendSchemaEvidence, bindStagingCandidateProfile,
  qualifyHarness, verifyArtifactRuntime } from "../../ops/platform/artifact-candidate.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { validateOfflineTrustRoots, validatePrivateImageManifest, verifyFrontendImageIndexEvidence,
  verifyPrivateImageIndexEvidence } from "./private-image-evidence.mjs";
import { resolvePrivatePublisher } from "./private-registry-evidence.mjs";
import { inspectSourceRevisions } from "../../ops/platform/release-inputs.mjs";
import { verifySourceCheckouts } from "../../ops/platform/source-checkout.mjs";
import { isGithubId, isRevision, PRIVATE_FRONTEND_WORKFLOW, PRIVATE_QUALIFICATION_APPROVAL,
  PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { phase2ContractManifestBinding } from "../../ops/platform/release.mjs";

const main = "refs/heads/main";

async function verifyOwnerRun(api, workflow, service, path, pending) {
  const repository = SOURCE_REPOSITORIES[service];
  assert.deepEqual(workflow, { repository, path, ref: main, commit: workflow?.commit, runId: workflow?.runId, attempt: "1" });
  assert.ok(isRevision(workflow.commit) && isGithubId(workflow.runId));
  const base = `/repos/${repository}`;
  const [registered, run, head] = await Promise.all([api(`${base}/actions/workflows/${path.split("/").at(-1)}`),
    api(`${base}/actions/runs/${workflow.runId}`), api(`${base}/branches/main`)]);
  assert.ok(Number.isSafeInteger(registered.id) && registered.path === path && registered.state === "active");
  assert.equal(head.name, "main");
  assert.equal(head.commit.sha, workflow.commit);
  assert.equal(String(run.id), workflow.runId);
  assert.equal(run.workflow_id, registered.id);
  assert.equal(run.path, path);
  assert.equal(run.head_sha, workflow.commit);
  assert.equal(run.head_branch, "main");
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.run_attempt, 1);
  assert.equal(run.status, pending ? "in_progress" : "completed");
  assert.equal(run.conclusion, pending ? null : "success");
  for (const repo of [run.repository, run.head_repository]) {
    assert.equal(repo?.full_name, repository);
    assert.equal(String(repo.id), SOURCE_REPOSITORY_IDS[service]);
    assert.equal(repo.private, service !== "frontend");
  }
  for (const actor of [run.actor, run.triggering_actor]) {
    assert.equal(String(actor?.id), SOURCE_OPERATOR_ID);
    assert.equal(actor.login, "princessdardan");
  }
  if (service === "frontend") {
    const { total_count: count, jobs } = await api(`${base}/actions/runs/${workflow.runId}/attempts/1/jobs?per_page=10`);
    assert.equal(count, 2);
    assert.deepEqual(jobs.map(job => job.name).sort(), ["build (frontend-migration)", "build (gateway)"]);
    for (const job of jobs) {
      assert.equal(String(job.run_id), workflow.runId);
      assert.equal(job.run_attempt, 1);
      assert.equal(job.head_sha, workflow.commit);
      assert.equal(job.status, "completed");
      assert.equal(job.conclusion, "success");
      for (const name of ["Verify the native runtime and enforce HIGH/CRITICAL scan", "Publish and verify the exact frontend index",
        "Attest the exact frontend index"]) {
        const steps = job.steps.filter(step => step.name === name);
        assert.ok(steps.length === 1 && steps[0].status === "completed" && steps[0].conclusion === "success");
      }
    }
  }
  return run;
}

export async function verifyCompletedPrivateQualification(api, workflow, now = Date.now()) {
  const run = await verifyOwnerRun(api, workflow, "course", PRIVATE_QUALIFICATION_WORKFLOW, false);
  const ended = Date.parse(run.updated_at);
  assert.ok(Number.isFinite(ended) && ended <= now && now - ended <= 3 * 60 * 60 * 1000,
    "Recent private qualification required");
  const repo = `/repos/${SOURCE_REPOSITORIES.course}`;
  const { total_count: count, jobs } = await api(`${repo}/actions/runs/${workflow.runId}/attempts/1/jobs?per_page=20`);
  assert.ok(Array.isArray(jobs) && count === jobs.length && count <= 20);
  const qualified = jobs.filter(job => job.name === "qualify-private-release");
  const signed = jobs.filter(job => job.name === "sign-private-release");
  assert.ok(qualified.length === 1 && signed.length === 1 && jobs.every(job => job.status === "completed" && job.conclusion === "success" &&
    String(job.run_id) === workflow.runId && job.run_attempt === 1 && job.head_sha === workflow.commit));
  for (const [job, name] of [[qualified[0], "Revalidate the six native runtime scans"],
    [qualified[0], "Run the isolated application and migration checks"], [signed[0], "Sign and verify the private six-image candidate"],
    [signed[0], "Seal the private staging delivery"]]) {
    const steps = job.steps.filter(step => step.name === name);
    assert.ok(steps.length === 1 && steps[0].status === "completed" && steps[0].conclusion === "success");
  }
  return { runId: workflow.runId, attempt: workflow.attempt, completedAt: new Date(ended).toISOString() };
}

export async function verifyPrivateQualificationInputs({ api, revisions, frontendWorkflow, qualificationWorkflow, pending = true }) {
  assert.deepEqual(Object.keys(revisions).sort(), Object.keys(SOURCE_REPOSITORIES).sort());
  assert.ok(Object.values(revisions).every(isRevision));
  assert.equal(frontendWorkflow?.commit, revisions.frontend);
  assert.equal(qualificationWorkflow?.commit, revisions.course);
  const frontendSources = await inspectSourceRevisions({ branch: "main", revisions, api, frontendOnly: true, automatic: true });
  await Promise.all([verifyOwnerRun(api, frontendWorkflow, "frontend", PRIVATE_FRONTEND_WORKFLOW, false),
    verifyOwnerRun(api, qualificationWorkflow, "course", PRIVATE_QUALIFICATION_WORKFLOW, pending)]);
  const entries = await Promise.all(["course", "community"].map(async service => {
    const commit = revisions[service];
    const authority = await resolvePrivatePublisher({ service, commit, api });
    const branch = await api(`/repos/${SOURCE_REPOSITORIES[service]}/branches/main`);
    assert.equal(branch.name, "main");
    assert.equal(branch.commit?.sha, commit);
    assert.equal(typeof branch.protected, "boolean");
    const source = { repository: `https://github.com/${SOURCE_REPOSITORIES[service]}.git`, repositoryId: SOURCE_REPOSITORY_IDS[service],
      commit, branch: "main", branchProtected: branch.protected, requiredChecks: "passed", sourceProtection: "signed-owner-merge-and-ci",
      ciRunId: authority.workflow.runId, ciAttempt: 1, ciEvent: "push", ciWorkflowSha256: authority.ciWorkflowSha256 };
    return [service, { source, workflow: authority.workflow }];
  }));
  const apis = Object.fromEntries(entries);
  const sources = { ...frontendSources, course: apis.course.source, community: apis.community.source };
  await Promise.all(Object.entries(sources).map(async ([service, source]) => {
    const branch = await api(`/repos/${SOURCE_REPOSITORIES[service]}/branches/main`);
    assert.equal(branch.name, "main");
    assert.equal(branch.commit?.sha, source.commit);
  }));
  return { sources, frontendWorkflow, qualificationWorkflow,
    producers: { frontend: frontendWorkflow, course: apis.course.workflow, community: apis.community.workflow } };
}

export async function assemblePrivateQualification({ api, revisions, frontendWorkflow, qualificationWorkflow,
  sourceRoot, evidence, trust, now = new Date() }) {
  validateOfflineTrustRoots(trust);
  const inputs = { api, revisions, frontendWorkflow, qualificationWorkflow };
  const authority = await verifyPrivateQualificationInputs(inputs);
  const root = sourceDirectory(sourceRoot, "frontend");
  const { phase2ContractRevisions } = phase2ContractManifestBinding(root, { requireReleased: true });
  const contract = verifySourceCheckouts(sourceRoot, authority.sources, { requirePhase2: true, reviewedRevisions: phase2ContractRevisions });
  const template = JSON.parse(readFileSync(join(root, "ops/platform/release.candidate.json")));
  const releaseId = `p1-${qualificationWorkflow.runId}-1`;
  const candidate = { ...template, releaseId, sources: authority.sources, buildWorkflow: frontendWorkflow, qualificationWorkflow,
    contractPhase: "p2", phase2ContractRevisions, phase2ContractManifestSha256: contract.phase2ContractManifestSha256,
    contractManifestSha256: artifactHash(readFileSync(join(root, "contracts/api-integration/v1/manifest.json"))),
    sourceApproval: { mode: PRIVATE_QUALIFICATION_APPROVAL, operatorGithubUserId: SOURCE_OPERATOR_ID,
      runId: qualificationWorkflow.runId, runAttempt: 1, verifiedAt: now.toISOString() },
    runtime: { composeSha256: artifactHash(readFileSync(join(root, "ops/platform/compose.yaml"))),
      productionPostgresComposeSha256: artifactHash(readFileSync(join(root, "ops/platform/compose.production-postgres.yaml"))) },
    approval: { ...template.approval, releaseId }, artifacts: {} };

  const inputHashes = artifactBuildInputs(sourceRoot, candidate);
  const read = (component, suffix) => readArtifactEvidence(join(evidence, `${component.local}-${suffix}.json`));
  for (const component of ARTIFACT_COMPONENTS) {
    const { key, local, source: service } = component;
    const workflow = authority.producers[service];
    assert.equal(artifactHash(readFileSync(join(sourceDirectory(sourceRoot, service), ".github/workflows/ci.yml"))),
      candidate.sources[service].ciWorkflowSha256);
    assert.ok(isArtifactDigest(inputHashes[key]), "Reviewed build closure required");
    const index = read(component, "index"), bundle = read(component, "bundle"), digest = artifactHash(index);
    const provenance = read(component, "buildkit-provenance"), sbom = read(component, "sbom");
    const repository = service === "frontend" ? artifactRepository(component) : `ghcr.io/princessdardan/lash-her-private-${local}`;
    const image = `${repository}@${digest}`;
    const verify = service === "frontend" ? verifyFrontendImageIndexEvidence : verifyPrivateImageIndexEvidence;
    const verification = verify({ component, workflow, index, bundle, digest, trust });
    const raw = read(component, "buildkit-manifest");
    const blobs = new Map([[artifactHash(provenance), provenance], [artifactHash(sbom), sbom]]);
    readPrivateBuildkitEvidence(index, { repository: workflow.repository, commit: workflow.commit,
      kind: service === "frontend" ? local : component.sourceBound ? "migration" : "runtime" }, () => raw, expected => blobs.get(expected));
    // The same independently verified file will be retained with the signed manifest.
    assert.deepEqual(JSON.parse(read(component, "verification")), JSON.parse(verification));
    verifyArtifactRuntime(evidence, sourceRoot, component, image);
    const runtime = readArtifactEvidence(join(evidence, `${local}-runtime`, "verification.json"));
    const runtimeImage = JSON.parse(runtime).image;
    assert.ok(runtimeImage.RepoDigests?.includes(image) && isArtifactDigest(runtimeImage.Id));
    candidate.artifacts[key] = { image, scan: "passed", platform: ARTIFACT_PLATFORM, buildMode: "built",
      localImageId: runtimeImage.Id, selectedSourceCommit: workflow.commit, producer: { sourceCommit: workflow.commit, workflow },
      sbomSha256: artifactHash(sbom), provenanceSha256: artifactHash(bundle), builderProvenanceSha256: artifactHash(provenance),
      buildInputsSha256: inputHashes[key], verificationSha256: artifactHash(read(component, "verification")),
      runtimeVerificationSha256: artifactHash(runtime) };
  }
  const frontendArtifact = frontendMigrationArtifact(root);
  const frontendReport = JSON.parse(readArtifactEvidence(join(evidence, "frontend-migration-rehearsal.json")));
  candidate.frontendMigration = { sourceCommit: revisions.frontend, sqlArtifactSha256: frontendArtifact.sqlArtifactSha256,
    contractPhase: "p2", phase2ContractManifestSha256: candidate.phase2ContractManifestSha256,
    contractManifestSha256: candidate.contractManifestSha256,
    ...bindFrontendSchemaEvidence(undefined, frontendReport, frontendArtifact, revisions.frontend,
      candidate.artifacts.frontendMigration.image.split("@")[1]) };
  const report = readArtifactEvidence(join(evidence, "container-harness.json"));
  const qualified = qualifyHarness(candidate, JSON.parse(report), report, frontendReport);
  const privateManifest = { ...bindStagingCandidateProfile(qualified, main), version: 4, imageEvidenceVersion: 2, artifactRegistryProfile: "private-api-v1" };
  validatePrivateImageManifest(privateManifest);
  assert.deepEqual(await verifyPrivateQualificationInputs(inputs), authority, "Qualification source tuple changed");
  return privateManifest;
}
