import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ARTIFACT_COMPONENTS, ARTIFACT_PLATFORM, artifactBuildInputs, artifactHash, artifactRepository,
  isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { bindFrontendSchemaEvidence, bindStagingCandidateProfile,
  qualifyHarness, verifyArtifactRuntime } from "../../ops/platform/artifact-candidate.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { validateOfflineTrustRoots, validatePrivateImageManifest, verifyFrontendImageIndexEvidence,
  verifyGatewaySelectionAttestation, verifyPrivateImageIndexEvidence } from "./private-image-evidence.mjs";
import { resolvePrivatePublisher } from "./private-registry-evidence.mjs";
import { requireCurrentDeployableRevision } from "./release-source-authority.mjs";
import { inspectSourceRevisions } from "../../ops/platform/release-inputs.mjs";
import { verifySourceCheckouts } from "../../ops/platform/source-checkout.mjs";
import { isRevision, PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL, PRIVATE_QUALIFICATION_APPROVAL,
  PRIVATE_QUALIFICATION_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { phase2ContractManifestBinding } from "../../ops/platform/release.mjs";
import { assertOneSuccessfulStep, resolveAutomaticRelease, verifyExactReleaseRun,
  verifyFrontendProducer } from "./automatic-private-release.mjs";

import { exercisedMigrationFixtureProof } from "./migration-fixture-record.mjs";
import { verifyMigrationSelectionFiles, verifyOriginalMigrationPublisher } from "./verify-migration-image-source.mjs";
import { retainedFixtureDir, verifyRetainedPrivateFixture } from "./retained-migration-fixture.mjs";
import { gatewayReuseBinding } from "./gateway-reuse-binding.mjs";
import { verifyOriginalGatewayRun } from "./select-gateway-reuse.mjs";

const main = "refs/heads/main";

export async function verifyCompletedPrivateQualification(api, workflow, now = Date.now(), { allowAutomatic = false, requireFresh = true } = {}) {
  assert.ok(allowAutomatic || !workflow.event);
  const run = await verifyExactReleaseRun(api, workflow, "course", PRIVATE_QUALIFICATION_WORKFLOW);
  const ended = Date.parse(run.updated_at);
  assert.ok(Number.isFinite(ended) && ended <= now && (!requireFresh || now - ended <= 3 * 60 * 60 * 1000),
    "Recent private qualification required");
  const repo = `/repos/${SOURCE_REPOSITORIES.course}`;
  const { total_count: count, jobs } = await api(`${repo}/actions/runs/${workflow.runId}/attempts/1/jobs?per_page=20`);
  assert.ok(Array.isArray(jobs) && count === jobs.length && count <= 20);
  const resolved = jobs.filter(job => job.name === "resolve-automatic-tuple");
  if (workflow.event) assert.ok(resolved.length === 1);
  else assert.ok(resolved.length <= 1 && resolved.every(job => job.status === "completed" && job.conclusion === "skipped" &&
    String(job.run_id) === workflow.runId && job.run_attempt === 1 && job.head_sha === workflow.commit));
  if (workflow.event) assertOneSuccessfulStep(jobs.find(job => job.name === "sign-private-release") ?? {},
    "Record automatic candidate completion");
  const qualified = jobs.filter(job => job.name === "qualify-private-release");
  const signed = jobs.filter(job => job.name === "sign-private-release");
  assert.ok(qualified.length === 1 && signed.length === 1 && jobs.filter(job => workflow.event || job.name !== "resolve-automatic-tuple").every(job => job.status === "completed" && job.conclusion === "success" &&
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
  assert.equal(frontendWorkflow?.sourceCommit ?? frontendWorkflow?.commit, revisions.frontend);
  if (!qualificationWorkflow.event) assert.equal(qualificationWorkflow.commit, revisions.course);
  if (qualificationWorkflow.event) {
    assert.equal(pending, true);
    const result = await resolveAutomaticRelease(api, qualificationWorkflow);
    assert.ok(result, "Latest automatic source tuple required");
    assert.deepEqual(result.revisions, revisions);
    assert.deepEqual(result.frontendWorkflow, frontendWorkflow);
    return result;
  }
  const frontendSources = await inspectSourceRevisions({ branch: "main", revisions, api, frontendOnly: true, automatic: true,
    verifyCurrent: requireCurrentDeployableRevision });
  assert.ok(!frontendWorkflow.event);
  await Promise.all([verifyFrontendProducer(api, frontendWorkflow),
    verifyExactReleaseRun(api, qualificationWorkflow, "course", PRIVATE_QUALIFICATION_WORKFLOW, pending)]);
  const entries = await Promise.all(["course", "community"].map(async service => {
    const commit = revisions[service];
    const authority = await resolvePrivatePublisher({ service, commit, api });
    const branch = await requireCurrentDeployableRevision(api, service, commit);
    assert.equal(typeof branch.protected, "boolean");
    const source = { repository: `https://github.com/${SOURCE_REPOSITORIES[service]}.git`, repositoryId: SOURCE_REPOSITORY_IDS[service],
      commit, branch: "main", branchProtected: branch.protected, requiredChecks: "passed", sourceProtection: "signed-owner-merge-and-ci",
      ciRunId: authority.workflow.runId, ciAttempt: 1, ciEvent: "push", ciWorkflowSha256: authority.ciWorkflowSha256 };
    return [service, { source, workflow: authority.workflow }];
  }));
  const apis = Object.fromEntries(entries);
  const sources = { ...frontendSources, course: apis.course.source, community: apis.community.source };
  await Promise.all(Object.entries(sources).map(async ([service, source]) => {
    await requireCurrentDeployableRevision(api, service, source.commit);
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
  const candidate = { ...template, releaseId, sources: authority.sources, buildWorkflow: frontendWorkflow, qualificationWorkflow: authority.qualificationWorkflow,
    contractPhase: "p2", phase2ContractRevisions, phase2ContractManifestSha256: contract.phase2ContractManifestSha256,
    contractManifestSha256: artifactHash(readFileSync(join(root, "contracts/api-integration/v1/manifest.json"))),
    sourceApproval: { ...(qualificationWorkflow.event ? { mode: PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL,
      sourceTupleSha256: authority.tuple, frontendWorkflowSha256: authority.frontendWorkflowSha256,
      qualificationWorkflowSha256: authority.qualificationWorkflowSha256 } :
      { mode: PRIVATE_QUALIFICATION_APPROVAL, operatorGithubUserId: SOURCE_OPERATOR_ID }),
      runId: qualificationWorkflow.runId, runAttempt: 1, verifiedAt: now.toISOString() },
    runtime: { composeSha256: artifactHash(readFileSync(join(root, "ops/platform/compose.yaml"))),
      productionPostgresComposeSha256: artifactHash(readFileSync(join(root, "ops/platform/compose.production-postgres.yaml"))) },
    approval: { ...template.approval, releaseId }, artifacts: {} };

  const inputHashes = artifactBuildInputs(sourceRoot, candidate);
  let selectedMigration;
  const read = (component, suffix) => readArtifactEvidence(join(evidence, `${component.local}-${suffix}.json`));
  for (const component of ARTIFACT_COMPONENTS) {
    const { key, local, source: service } = component;
    let workflow = authority.producers[service];
    assert.equal(artifactHash(readFileSync(join(sourceDirectory(sourceRoot, service), ".github/workflows/ci.yml"))),
      candidate.sources[service].ciWorkflowSha256);
    assert.ok(isArtifactDigest(inputHashes[key]), "Reviewed build closure required");
    const index = read(component, "index"), bundle = read(component, "bundle"), digest = artifactHash(index);
    const provenance = read(component, "buildkit-provenance"), sbom = read(component, "sbom");
    let reusedGateway, reusedMigration;
    if (key === "gateway" && authority.gatewayReused) {
      const reuse = JSON.parse(read(component, "reuse-origin"));
      assert.equal(reuse.digest, digest);
      const binding = gatewayReuseBinding(root, candidate.sources.frontend.commit, reuse.workflow);
      assert.deepEqual(reuse.binding, binding);
      const selectionBundle = read(component, "reuse-selection-bundle");
      verifyGatewaySelectionAttestation({ current: workflow, origin: reuse.workflow, digest, binding, trust, bundle: selectionBundle });
      reusedGateway = { ...binding, selectionBundleSha256: artifactHash(selectionBundle) };
      workflow = reuse.workflow;
      await verifyOriginalGatewayRun(api, workflow);
    } else if (key === "frontendMigration" && authority.migrationReused) {
      selectedMigration = await verifyMigrationSelectionFiles({evidence,sourceRoot,revision:revisions.frontend,current:workflow,
        image:artifactRepository(component)+"@"+digest,trust});
      workflow = selectedMigration.binding.original;
      await verifyOriginalMigrationPublisher(api,workflow);
      reusedMigration = {version:1,inputsSha256:selectedMigration.binding.inputsSha256,
        selectionBundleSha256:artifactHash(read(component,"migration-selection-bundle")),
        schemaReceiptSha256:selectedMigration.binding.schemaReceiptSha256,
        schemaBundleSha256:artifactHash(read(component,"migration-schema-bundle"))};
    }
    const repository = service === "frontend" ? artifactRepository(component) : `ghcr.io/princessdardan/lash-her-private-${local}`;
    const image = `${repository}@${digest}`;
    const verify = service === "frontend" ? verifyFrontendImageIndexEvidence : verifyPrivateImageIndexEvidence;
    const verification = verify({ component, workflow, index, bundle, digest, trust });
    const raw = read(component, "buildkit-manifest");
    const blobs = new Map([[artifactHash(provenance), provenance], [artifactHash(sbom), sbom]]);
    readPrivateBuildkitEvidence(index, { repository: workflow.repository, commit: workflow.sourceCommit ?? workflow.commit,
      kind: service === "frontend" ? local : component.sourceBound ? "migration" : "runtime" }, () => raw, expected => blobs.get(expected));
    // The same independently verified file will be retained with the signed manifest.
    assert.deepEqual(JSON.parse(read(component, "verification")), JSON.parse(verification));
    verifyArtifactRuntime(evidence, sourceRoot, component, image);
    const runtime = readArtifactEvidence(join(evidence, `${local}-runtime`, "verification.json"));
    const runtimeImage = JSON.parse(runtime).image;
    assert.ok(runtimeImage.RepoDigests?.includes(image) && isArtifactDigest(runtimeImage.Id));
    candidate.artifacts[key] = { image, scan: "passed", platform: ARTIFACT_PLATFORM, buildMode: reusedGateway || reusedMigration ? "reused" : "built",
      ...(reusedGateway ? { reusedGateway } : {}), ...(reusedMigration ? { reusedMigration } : {}),
      localImageId: runtimeImage.Id, selectedSourceCommit: candidate.sources[service].commit, producer: { sourceCommit: workflow.sourceCommit ?? workflow.commit, workflow },
      sbomSha256: artifactHash(sbom), provenanceSha256: artifactHash(bundle), builderProvenanceSha256: artifactHash(provenance),
      buildInputsSha256: inputHashes[key], verificationSha256: artifactHash(read(component, "verification")),
      runtimeVerificationSha256: artifactHash(runtime) };
  }
  const frontendArtifact = frontendMigrationArtifact(root);
  const frontendReport = JSON.parse(readArtifactEvidence(join(evidence,"frontend-migration-rehearsal.json")));
  const migration = candidate.artifacts.frontendMigration;
  const migrationImageDigest = migration.image.split("@")[1], producerSource = migration.producer.sourceCommit;
  const schema = bindFrontendSchemaEvidence(undefined,frontendReport,frontendArtifact,producerSource,migrationImageDigest);
  if (selectedMigration) assert.equal(schema.schemaBaselines[18],selectedMigration.schema.schemaBaselineSha256);
  candidate.frontendMigration = {sourceCommit:revisions.frontend,sqlArtifactSha256:frontendArtifact.sqlArtifactSha256,
    contractPhase:"p2",phase2ContractManifestSha256:candidate.phase2ContractManifestSha256,
    contractManifestSha256:candidate.contractManifestSha256,...schema};
  const retained = join(evidence,retainedFixtureDir);
  const fixtureInputs = join(evidence,"frontend-migration-fixture-inputs.json");
  if (existsSync(retained)) {
    assert.equal(existsSync(fixtureInputs),false);
    const {dependencyObservation} = JSON.parse(readArtifactEvidence(join(evidence,"frontend-migration-retained-dependencies.json")));
    const prior = await verifyRetainedPrivateFixture({directory:retained,trust,api,sourceRoot,revisions,
      migrationImageDigest,dependencyObservation,signedSelection:selectedMigration?.binding,
      expectedHintBotId:process.env.PRIVATE_QUALIFICATION_HINT_BOT_ID});
    assert.deepEqual(prior.rehearsal,frontendReport);
    candidate.frontendMigration.fixtureProof = prior.fixtureProof;
  } else if (existsSync(fixtureInputs)) {
    const observed = JSON.parse(readArtifactEvidence(fixtureInputs));
    assert.equal(observed.migrationImageDigest,migrationImageDigest);
    candidate.frontendMigration.fixtureProof = exercisedMigrationFixtureProof({sourceRoot,revisions,observed,rehearsal:frontendReport,producerSource});
  }
  const report = readArtifactEvidence(join(evidence,"container-harness.json"));
  const qualified = qualifyHarness(candidate,JSON.parse(report),report,frontendReport,producerSource);
  const privateManifest = { ...bindStagingCandidateProfile(qualified,main),version:4,
    imageEvidenceVersion:authority.migrationReused ? 4 : authority.gatewayReused ? 3 : 2,artifactRegistryProfile:"private-api-v1" };
  validatePrivateImageManifest(privateManifest);
  assert.deepEqual(await verifyPrivateQualificationInputs(inputs), authority, "Qualification source tuple changed");
  return privateManifest;
}
