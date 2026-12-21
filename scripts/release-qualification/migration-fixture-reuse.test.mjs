import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { REQUIRED_IDENTITY_ENTRY_CHECKS } from "../../ops/platform/harness/owned-frontend-identity-receipt.mjs";
import { PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL } from "../../ops/platform/source-policy.mjs";
import { requireCompletedFixtureSource, verifyMigrationFixtureBinding, verifySealedMigrationFixtureReuse } from "./migration-fixture-reuse.mjs";

test("reuse requires the complete original signed fixture binding and an exact migration source", async () => {
  const sourceCommit = "1".repeat(40), migrationImageDigest = artifactHash("migration image");
  const inputsSha256 = artifactHash("fixture input fingerprint");
  const artifact = { sqlArtifactSha256: "2".repeat(64), contractManifestSha256: artifactHash("contract"),
    contractPhase: "p2", phase2ContractManifestSha256: artifactHash("phase 2 contract") };
  const writerSourceSha256 = "6".repeat(64);
  const identityRoutes = { status: "FRONTEND_IDENTITY_OWNED_PASS", postgresMajor: 18,
    applicationSourceManifestSha256: writerSourceSha256, findings: [], checks: [...REQUIRED_IDENTITY_ENTRY_CHECKS],
    executedChecks: REQUIRED_IDENTITY_ENTRY_CHECKS.length, skipped: 0,
    reconciliationEvidenceSha256: REQUIRED_IDENTITY_ENTRY_CHECKS.map(() => "7".repeat(64)),
    actualAuthRouteExport: true, actualAccountRouteExports: true, actualAuthJs: true, actualAdminLifecycleRouteExport: true,
    actualLifecycleCronExport: true, constructedNextRequestStorage: true, loopbackHttp: true, verifiedPostgresTls: true,
    realBusinessDatabase: true, providersIntercepted: true, syntheticLedgerSourceIdentity: true,
    nativeNextServer: false, providerTouched: false, historicalWritersFenced: false, migrationAuthorized: false };
  const rehearsal = { ...artifact, identityRoutes, sourceCommit, migrationImageDigest, status: "FRONTEND_MIGRATION_OWNED_POSTGRES_PASS",
    postgresMajor: 18, providerTouched: false, packagedCliVerified: true, schemaBaselineSha256: "3".repeat(64),
    checks: ["fresh-apply", "already-current", "data-bearing-upgrade", "lock-contention", "pending-chain-refusal",
      "lineage-refusal", "schema-refusal", "runtime-privilege-refusal", "tls-certificate-refusal",
      "exact-artifact-production-promotion"] };
  const rehearsalSha256 = artifactHash(JSON.stringify(rehearsal));
  const observed = {migrationImageDigest, fixtureImageDigest: artifactHash("fixture image"), installedDependenciesSha256: artifactHash("installed")};
  const origin = { qualificationWorkflow: { attempt: "1" }, sources: { frontend: { commit: sourceCommit } },
    frontendMigration: { sourceCommit, fixtureProof: {version: 1, mode: "exercised", inputsSha256, rehearsalSha256, writerSourceSha256, observed},
      candidateRehearsalSha256: rehearsalSha256, schemaBaselines: {18: rehearsal.schemaBaselineSha256} },
    integration: { frontendMigrationRehearsalSha256: rehearsalSha256 },
    artifacts: { frontendMigration: { image: "ghcr.io/princessdardan/lash-her-platform-frontend-migration@" + migrationImageDigest,
      producer: { sourceCommit } } } };
  const proof = { origin, artifact, rehearsal, sourceCommit, migrationImageDigest, inputsSha256 };
  assert.deepEqual(verifyMigrationFixtureBinding(proof), { schemaBaselines: {18: rehearsal.schemaBaselineSha256},
    candidateRehearsalSha256: rehearsalSha256 });
  for (const change of [
    value => { value.sourceCommit = "4".repeat(40); },
    value => { value.inputsSha256 = artifactHash("changed fixture"); },
    value => { value.migrationImageDigest = artifactHash("foreign index"); },
    value => { value.origin.qualificationWorkflow.attempt = "2"; },
    value => { value.origin.frontendMigration.fixtureProof.mode = "reused"; },
    value => { delete value.origin.frontendMigration.fixtureProof; },
    value => { value.origin.frontendMigration.schemaBaselines[18] = "4".repeat(64); },
    value => { value.origin.artifacts.frontendMigration.producer.sourceCommit = "5".repeat(40); },
    value => { value.rehearsal.checks.pop(); },
    value => { value.origin.frontendMigration.fixtureProof.writerSourceSha256 = "4".repeat(64); },
  ]) {
    const bad = structuredClone(proof);
    change(bad);
    assert.throws(() => verifyMigrationFixtureBinding(bad));
  }
  await assert.rejects(() => verifySealedMigrationFixtureReuse({ ...proof, manifest: {trust: {}} }));
});

test("completed custody evidence cannot come from an unsealed, superseded or replayed run", async () => {
  const repository = "princessdardan/lash-her-course-api";
  const root = "/repos/" + repository;
  const path = ".github/workflows/private-release-qualification.yml";
  const commit = "8".repeat(40);
  const actor = {id: 8996309, login: "princessdardan"};
  const repo = {full_name: repository, id: 1296925924, private: true};
  const origin = {
    sourceApproval: {mode: PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL},
    qualificationWorkflow: {repository, path, ref: "refs/heads/main", attempt: "1", runId: "11", commit, actorGithubUserId: "8996309", event: "workflow_run"},
  };
  const run = {id: 11, workflow_id: 22, path, event: "workflow_run", head_branch: "main", head_sha: commit,
    run_attempt: 1, status: "completed", conclusion: "success", actor, triggering_actor: actor, repository: repo, head_repository: repo};
  const jobs = [
    ["resolve-automatic-tuple", []],
    ["qualify-private-release", ["Revalidate the six native runtime scans", "Run the isolated application and migration checks"]],
    ["sign-private-release", ["Sign and verify the private six-image candidate", "Seal the private staging delivery",
      "Record automatic candidate completion"]],
  ].map(([name, names]) => ({name, run_id: 11, run_attempt: 1, head_sha: commit, status: "completed", conclusion: "success",
    steps: names.map(name => ({name, status: "completed", conclusion: "success"})) }));
  const api = async request => {
    const value = new Map([
      [root + "/actions/workflows/private-release-qualification.yml", {id: 22, path, state: "active"}],
      [root + "/actions/runs/11/attempts/1", run],
      [root + "/actions/runs/11/attempts/1/jobs?per_page=20", {total_count: jobs.length, jobs}],
    ]).get(request);
    assert.ok(value, request);
    return structuredClone(value);
  };
  await requireCompletedFixtureSource(api, origin);
  jobs[2].steps.at(-1).conclusion = "skipped";
  await assert.rejects(requireCompletedFixtureSource(api, origin));
  jobs[2].steps.at(-1).conclusion = "success";
  run.run_attempt = 2;
  await assert.rejects(requireCompletedFixtureSource(api, origin));

  run.run_attempt = 1;
  const expectedBot = {id: 12345, login: "approved-hint-app[bot]", type: "Bot"};
  run.event = origin.qualificationWorkflow.event = "workflow_dispatch";
  run.actor = run.triggering_actor = expectedBot;
  origin.qualificationWorkflow.actorGithubUserId = String(expectedBot.id);
  await requireCompletedFixtureSource(api, origin, "12345");
  await assert.rejects(requireCompletedFixtureSource(api, origin, "54321"));
  await assert.rejects(requireCompletedFixtureSource(api, origin));
  run.triggering_actor = {...expectedBot, id: 54321};
  await assert.rejects(requireCompletedFixtureSource(api, origin, "12345"));
});
