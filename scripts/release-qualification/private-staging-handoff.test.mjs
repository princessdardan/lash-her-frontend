import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { VERCEL_PROJECT_BINDINGS } from "../../src/lib/env/application-environment.mjs";
import { privateWorkflow, readStagingHandoff, stagingRunContext, stagingSha, verifyBuildInput,
  writeStagingHandoff } from "./private-staging-handoff.mjs";

const course = "princessdardan/lash-her-course-api";
const frontendCommit = "a".repeat(40), workflowRevision = "b".repeat(40), qualificationRevision = "c".repeat(40);
const settingsBytes = Buffer.from(JSON.stringify({ vercelTarget: "dedicated-synthetic", vercelTeamId: VERCEL_PROJECT_BINDINGS.teamId,
  vercelTeamSlug: "dardan-demiris-projects", vercelProjectId: "prj_g0158c5rJJcTIkzxLefwE4oXBp6z",
  vercelProjectSlug: "lash-her-ephemeral-synthetic", vercelFunctionRegion: "iad1",
  bucket: "fixture-only-private", account: "123456789012" }));
const key = "d".repeat(64);
const custody = { tuple: "sha256:" + "e".repeat(64), sealedDigest: "sha256:" + "f".repeat(64) };

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "private-staging-handoff-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function eventContext(directory) {
  const eventPath = join(directory, "event.json");
  writeFileSync(eventPath, JSON.stringify({ action: "completed", workflow_run: {
    id: 402, head_sha: qualificationRevision, path: ".github/workflows/private-release-qualification.yml",
    head_branch: "main", status: "completed", conclusion: "success", run_attempt: 1,
  } }));
  return { GITHUB_EVENT_PATH: eventPath, GITHUB_JOB: "provision", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_REF: "refs/heads/main", GITHUB_WORKFLOW_REF: privateWorkflow, GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_REPOSITORY: course, GITHUB_REPOSITORY_ID: "1296925924", GITHUB_REPOSITORY_OWNER_ID: "8996309", GITHUB_RUN_ATTEMPT: "1",
    GITHUB_RUN_ID: "501", GITHUB_SHA: workflowRevision, GITHUB_WORKFLOW_SHA: workflowRevision,
    PRIVATE_EC2_STAGING_ENABLED: "true", PRIVATE_EC2_STAGING_PROVIDER_ENABLED: "true" };
}

test("hosted staging refuses PR, dispatch, retries, other jobs and missing activation", t => {
  const env = eventContext(fixture(t));
  const context = stagingRunContext(env, "provision");
  assert.equal(context.qualificationRunId, "402");
  assert.equal(context.qualificationRevision, qualificationRevision);
  for (const patch of [
    { GITHUB_EVENT_NAME: "pull_request" }, { GITHUB_EVENT_NAME: "workflow_dispatch" }, { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_JOB: "build" }, { GITHUB_REPOSITORY_OWNER_ID: "8996308" }, { PRIVATE_EC2_STAGING_ENABLED: "" },
    { PRIVATE_EC2_STAGING_PROVIDER_ENABLED: "false" },
  ]) assert.throws(() => stagingRunContext({ ...env, ...patch }, "provision"));
});

test("only a bound build identity crosses to the compiler and the protected publish reopens the original keys", t => {
  const directory = fixture(t);
  const env = eventContext(directory);
  const context = stagingRunContext(env, "provision");
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const releaseId = "p1-402-1";
  const candidateBytes = Buffer.from(JSON.stringify({ releaseId, sources: { frontend: { commit: frontendCommit } },
    qualificationWorkflow: { runId: context.qualificationRunId, commit: qualificationRevision }}));
  const candidateSha256 = stagingSha(candidateBytes).slice(7);
  const launchNonce = "b".repeat(32);
  const clientKeyFile = join(directory, "client.key");
  const clientCertFile = join(directory, "client.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=Synthetic Client",
    "-keyout", clientKeyFile, "-out", clientCertFile], { stdio: "ignore", timeout: 10_000 });
  const clientCert = readFileSync(clientCertFile, "utf8");
  const plan = { releaseId, expiresAt, launchNonce, candidateSha256 };
  const hostResult = { clientKeyFile, plan, hosted: { clientCert }, host: { gatewayIp: "192.0.2.10" },
    acceptanceSigning: { learner: "1".repeat(64), member: "2".repeat(64) } };
  const identity = { ...plan, frontendCommit, gatewayIp: hostResult.host.gatewayIp, slug: "fixture-01010101-0101-4101-8101-010101010101",
    ca: clientCert, clientCert };
  const pins = writeStagingHandoff({ directory, context, identity, hostResult, candidateBytes, custody, key, settingsBytes });
  const build = readFileSync(join(directory, "build-input.json"));
  const sealed = readFileSync(join(directory, "host.enc"));
  const buildInput = verifyBuildInput(build, pins.buildSha, frontendCommit, stagingRunContext({ ...env, GITHUB_JOB: "build" }, "build"));
  assert.equal(buildInput.identity.candidateSha256, candidateSha256);
  assert.doesNotMatch(build.toString(), /BEGIN PRIVATE KEY|acceptanceSigning|sealedDigest|fixture-only-private|123456789012/u);
  const proof = { context, key, settingsBytes, sealed, pins, frontendCommit };
  const checked = readStagingHandoff(proof);
  assert.deepEqual(checked.custody, custody);
  assert.equal(checked.clientKey, readFileSync(clientKeyFile).toString("base64"));
  assert.deepEqual(checked.hostResult.acceptanceSigning, hostResult.acceptanceSigning);
  for (const patch of [
    { context: { ...context, runId: "502" } },
    { frontendCommit: "e".repeat(40) },
    { pins: { ...pins, settingsSha: pins.buildSha } },
    { pins: { ...pins, buildSha: pins.candidateSha } },
    { sealed: Buffer.concat([sealed, Buffer.alloc(1)]) },
    { key: "3".repeat(64) },
  ]) assert.throws(() => readStagingHandoff({ ...proof, ...patch }));
  assert.throws(() => verifyBuildInput(build, pins.buildSha, "e".repeat(40), context));
});
