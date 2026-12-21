import assert from "node:assert/strict";
import { artifactHash, artifactRepository, ARTIFACT_COMPONENTS, isArtifactDigest, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { assertOwnedIdentityReceipt } from "../../ops/platform/harness/owned-frontend-identity-receipt.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { bindFrontendSchemaEvidence } from "../../ops/platform/artifact-candidate.mjs";
import { isGithubId, isRevision, PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL, PRIVATE_QUALIFICATION_WORKFLOW,
  SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { assertOneSuccessfulStep } from "./automatic-private-release.mjs";
import { currentWriterInventoryEvidence } from "./migration-fixture-record.mjs";
import { checkedFixtureObservation } from "./migration-fixture-source.mjs";
import { retainedFixtureTransition, migrationImageInputFingerprint } from "./migration-image-inputs.mjs";
import { requireReleaseRepository } from "./release-source-authority.mjs";
import { verifySealedCandidateSignature } from "./private-image-evidence.mjs";

const migration = ARTIFACT_COMPONENTS.find(component => component.key === "frontendMigration");

// This verifies the original exercise, including its original source. The
// caller separately proves which inputs are unchanged at the selected revision.
export function verifyMigrationFixtureBinding({ origin, sourceCommit, migrationImageDigest, inputsSha256, artifact, rehearsal }) {
  assert.ok(isRevision(sourceCommit) && isArtifactDigest(migrationImageDigest) && isArtifactDigest(inputsSha256));
  assert.equal(origin.qualificationWorkflow?.attempt, "1");
  assert.equal(origin.sources?.frontend?.commit, sourceCommit);
  assert.equal(origin.frontendMigration?.sourceCommit, sourceCommit);
  assert.equal(origin.artifacts?.frontendMigration?.image, artifactRepository(migration) + "@" + migrationImageDigest);
  assert.equal(origin.artifacts.frontendMigration.producer?.sourceCommit, sourceCommit);

  const rehearsalSha256 = artifactHash(JSON.stringify(rehearsal));
  const writerSourceSha256 = origin.frontendMigration.fixtureProof?.writerSourceSha256;
  const observed = checkedFixtureObservation(origin.frontendMigration.fixtureProof?.observed);
  assert.equal(observed.migrationImageDigest, migrationImageDigest);
  assertOwnedIdentityReceipt(rehearsal?.identityRoutes, { major: 18, sourceManifestSha256: writerSourceSha256 });
  assert.deepEqual(origin.frontendMigration.fixtureProof, {
    version: 1, mode: "exercised", inputsSha256, rehearsalSha256, writerSourceSha256, observed,
  });
  assert.equal(origin.integration?.frontendMigrationRehearsalSha256, rehearsalSha256);
  const checked = bindFrontendSchemaEvidence(undefined, rehearsal, artifact, sourceCommit, migrationImageDigest);
  assert.equal(origin.frontendMigration.candidateRehearsalSha256, checked.candidateRehearsalSha256);
  assert.deepEqual(origin.frontendMigration.schemaBaselines, checked.schemaBaselines);
  return checked;
}

export async function requireCompletedFixtureSource(api, origin, expectedHintBotId) {
  const workflow = origin.qualificationWorkflow;
  const repository = SOURCE_REPOSITORIES.course;
  const path = PRIVATE_QUALIFICATION_WORKFLOW;
  assert.ok(origin.sourceApproval?.mode === PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL &&
    workflow?.repository === repository && workflow.path === path && workflow.ref === "refs/heads/main" &&
    workflow.attempt === "1" && isGithubId(workflow.runId) && isRevision(workflow.commit) &&
    isGithubId(workflow.actorGithubUserId) && ["workflow_run", "workflow_dispatch"].includes(workflow.event));
  const base = "/repos/" + repository;
  const runPath = base + "/actions/runs/" + workflow.runId + "/attempts/1";
  const [registered, run, listing] = await Promise.all([
    api(base + "/actions/workflows/private-release-qualification.yml"),
    api(runPath),
    api(runPath + "/jobs?per_page=20"),
  ]);
  assert.ok(Number.isSafeInteger(registered.id) && registered.path === path && registered.state === "active");
  assert.ok(run.workflow_id === registered.id && String(run.id) === workflow.runId && run.path === path &&
    run.head_branch === "main" && run.head_sha === workflow.commit && run.event === workflow.event &&
    run.run_attempt === 1 && run.status === "completed" && run.conclusion === "success" &&
    String(run.repository?.id) === SOURCE_REPOSITORY_IDS.course);
  for (const repo of [run.repository, run.head_repository]) requireReleaseRepository(repo, "course");
  for (const actor of [run.actor, run.triggering_actor]) {
    assert.equal(String(actor?.id), workflow.actorGithubUserId);
    if (workflow.event === "workflow_run") {
      assert.equal(workflow.actorGithubUserId, SOURCE_OPERATOR_ID);
      assert.equal(actor.login, "princessdardan");
    } else {
      assert.ok(isGithubId(expectedHintBotId) && expectedHintBotId !== SOURCE_OPERATOR_ID &&
        workflow.actorGithubUserId === expectedHintBotId && actor.type === "Bot" && actor.login.endsWith("[bot]"));
    }
  }
  assert.ok(listing.total_count === 3 && listing.jobs?.length === 3);
  assert.deepEqual(listing.jobs.map(job => job.name).sort(), ["qualify-private-release", "resolve-automatic-tuple", "sign-private-release"]);
  assert.ok(listing.jobs.every(job => String(job.run_id) === workflow.runId && job.run_attempt === 1 &&
    job.head_sha === workflow.commit && job.status === "completed" && job.conclusion === "success"));
  const exercised = listing.jobs.find(job => job.name === "qualify-private-release");
  const signed = listing.jobs.find(job => job.name === "sign-private-release");
  for (const name of ["Revalidate the six native runtime scans", "Run the isolated application and migration checks"]) {
    assertOneSuccessfulStep(exercised, name);
  }
  for (const name of ["Sign and verify the private six-image candidate", "Seal the private staging delivery", "Record automatic candidate completion"]) {
    assertOneSuccessfulStep(signed, name);
  }
}

function checkedFixtureReuse({ manifest, sourceRoot, revisions, migrationImageDigest, rehearsal, dependencyObservation, signedSelection }) {
  const origin = verifySealedCandidateSignature(manifest);
  const observed = checkedFixtureObservation(origin.frontendMigration.fixtureProof?.observed);
  assert.equal(observed.migrationImageDigest, migrationImageDigest);
  const original = Object.fromEntries(Object.entries(origin.sources).map(([service, value]) => [service, value.commit]));
  const imageInputs = migrationImageInputFingerprint(sourceRoot, "frontendMigration", original);
  assert.equal(migrationImageInputFingerprint(sourceRoot, "frontendMigration", revisions), imageInputs);
  const frontend = sourceDirectory(sourceRoot, "frontend");
  assert.equal(dependencyObservation, observed.installedDependenciesSha256, "Mounted fixture dependencies differ from the recorded input");
  const transition = retainedFixtureTransition(sourceRoot, original, revisions, observed, signedSelection);
  const writerInventory = currentWriterInventoryEvidence(frontend, revisions.frontend);
  const binding = verifyMigrationFixtureBinding({ origin, artifact: frontendMigrationArtifact(frontend), rehearsal,
    sourceCommit: original.frontend, migrationImageDigest: observed.migrationImageDigest, inputsSha256: transition.originalInputsSha256 });
  const sameWriterSource = writerInventory.sourceManifestSha256 === origin.frontendMigration.fixtureProof.writerSourceSha256;
  if (!signedSelection) assert.ok(sameWriterSource,"Fresh writer inventory must reflect the selected source");
  return { origin, ...binding, fixtureProof: { version: 1, mode: "reused", imageInputsSha256: imageInputs, transition, writerInventory,
    rehearsalSha256: binding.candidateRehearsalSha256,
    origin: { runId: origin.qualificationWorkflow.runId, candidateSha256: manifest.expectedHash, sourceCommit: original.frontend,
      tuple:origin.sourceApproval.sourceTupleSha256 } } };
}

export function verifySealedMigrationFixtureOffline(inputs) {
  const {origin,...result} = checkedFixtureReuse(inputs);
  return result;
}

export async function verifySealedMigrationFixtureReuse({api,expectedHintBotId,...inputs}) {
  const {origin,...result} = checkedFixtureReuse(inputs);
  await requireCompletedFixtureSource(api,origin,expectedHintBotId);
  return result;
}
