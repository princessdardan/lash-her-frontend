import assert from "node:assert/strict";
import { createHash, createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import { constants, closeSync, fstatSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openHandoff, sealHandoff } from "../../ops/platform/ephemeral-staging/handoff.mjs";
import { frontendProfile } from "../../ops/platform/ephemeral-staging/frontend-build.mjs";
import { checkTarget } from "../../ops/platform/ephemeral-staging/vercel-package.mjs";
import { isGithubId, isRevision, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";

export const privateWorkflow = `${SOURCE_REPOSITORIES.course}/.github/workflows/private-ephemeral-staging.yml@refs/heads/main`;
export const privateEnvironment = "private-ephemeral-staging";
const sealedLimit = 512 * 1024;
const settingsKeys = ["vercelTarget", "vercelTeamId", "vercelTeamSlug", "vercelProjectId", "vercelProjectSlug", "vercelFunctionRegion"];
const hexKey = /^(?!0{64}$)[a-f0-9]{64}$/u;

export const stagingSha = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export function stagingRead(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    assert.ok(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= limit);
    const bytes = readFileSync(fd);
    assert.equal(bytes.length, info.size);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function stagingRunContext(env, job) {
  assert.ok(env.PRIVATE_EC2_STAGING_ENABLED === "true" && env.PRIVATE_EC2_STAGING_PROVIDER_ENABLED === "true" &&
    env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted" &&
    env.GITHUB_REPOSITORY === SOURCE_REPOSITORIES.course && env.GITHUB_REPOSITORY_ID === SOURCE_REPOSITORY_IDS.course &&
    env.GITHUB_REPOSITORY_OWNER_ID === SOURCE_OPERATOR_ID && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_WORKFLOW_REF === privateWorkflow &&
    env.GITHUB_EVENT_NAME === "workflow_run" && env.GITHUB_RUN_ATTEMPT === "1" &&
    isGithubId(env.GITHUB_RUN_ID) && isRevision(env.GITHUB_SHA) && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
    env.GITHUB_JOB === job);
  const event = JSON.parse(stagingRead(env.GITHUB_EVENT_PATH, 256 * 1024));
  const upstream = event.workflow_run;
  assert.ok(event.action === "completed" && upstream.path === ".github/workflows/private-release-qualification.yml" &&
    upstream.status === "completed" && upstream.conclusion === "success" && upstream.run_attempt === 1 &&
    upstream.head_branch === "main" && isGithubId(String(upstream.id)) && isRevision(upstream.head_sha));
  return { runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, workflowRevision: env.GITHUB_SHA,
    qualificationRunId: String(upstream.id), qualificationRevision: upstream.head_sha };
}

function authenticatedContext(context, buildSha, candidateSha, settingsSha) {
  assert.ok([buildSha, candidateSha, settingsSha].every(isArtifactDigest));
  return Buffer.from(JSON.stringify(["course-private-ephemeral-staging-v1", context, buildSha, candidateSha, settingsSha]));
}

function projectSettings(settings) {
  const project = Object.fromEntries(settingsKeys.map(key => [key, settings[key]]));
  checkTarget(project);
  return project;
}

export function verifyBuildInput(bytes, expected, frontendCommit, context) {
  assert.ok(isArtifactDigest(expected) && stagingSha(bytes) === expected);
  const input = JSON.parse(bytes);
  assert.equal(input.version, 1);
  assert.deepEqual(input.context, context);
  assert.deepEqual(Object.keys(input.settings).sort(), [...settingsKeys].sort());
  assert.equal(input.identity.frontendCommit, frontendCommit);
  assert.equal(input.identity.releaseId, `p1-${context.qualificationRunId}-1`);
  assert.ok(Date.parse(input.identity.expiresAt) > Date.now() + 300_000);
  frontendProfile(input.identity, input.settings);
  return input;
}

export function writeStagingHandoff({ directory, context, identity, hostResult, candidateBytes, custody, key, settingsBytes }) {
  const buildBytes = Buffer.from(JSON.stringify({version: 1, context, identity, settings: projectSettings(JSON.parse(settingsBytes))}));
  const settingsSha = stagingSha(settingsBytes);
  const candidateSha = stagingSha(candidateBytes);
  const buildSha = stagingSha(buildBytes);
  verifyBuildInput(buildBytes, buildSha, identity.frontendCommit, context);
  assert.equal(candidateSha, "sha256:" + hostResult.plan.candidateSha256);
  assert.equal(hostResult.plan.releaseId, `p1-${context.qualificationRunId}-1`);
  const { clientKeyFile, ...host } = hostResult;
  const clientKey = stagingRead(clientKeyFile, 8192).toString("base64");
  assert.ok(new X509Certificate(host.hosted.clientCert).checkPrivateKey(createPrivateKey(Buffer.from(clientKey, "base64"))));
  const acceptanceKey = randomBytes(32).toString("hex");
  const sealed = sealHandoff({ hostResult: host, identity, candidate: candidateBytes.toString("base64"), custody,
    clientKey, acceptanceKey }, key, authenticatedContext(context, buildSha, candidateSha, settingsSha));
  assert.ok(sealed.length <= sealedLimit);
  writeFileSync(join(directory, "build-input.json"), buildBytes, { mode: 0o600, flag: "wx" });
  writeFileSync(join(directory, "host.enc"), sealed, { mode: 0o600, flag: "wx" });
  return { buildSha, sealedSha: stagingSha(sealed), candidateSha, settingsSha };
}

export function readStagingHandoff({ context, key, settingsBytes, sealed, pins, frontendCommit }) {
  assert.ok(stagingSha(settingsBytes) === pins.settingsSha && stagingSha(sealed) === pins.sealedSha);
  const payload = openHandoff(sealed, key, authenticatedContext(context, pins.buildSha, pins.candidateSha, pins.settingsSha), sealedLimit);
  const { hostResult, identity, custody, clientKey, acceptanceKey } = payload;
  const buildBytes = Buffer.from(JSON.stringify({version: 1, context, identity, settings: projectSettings(JSON.parse(settingsBytes))}));
  verifyBuildInput(buildBytes, pins.buildSha, frontendCommit, context);
  const candidateBytes = Buffer.from(payload.candidate, "base64");
  const candidate = JSON.parse(candidateBytes);
  assert.equal(stagingSha(candidateBytes), pins.candidateSha);
  assert.equal(candidate.sources.frontend.commit, frontendCommit);
  assert.equal(candidate.qualificationWorkflow.runId, context.qualificationRunId);
  assert.equal(candidate.qualificationWorkflow.commit, context.qualificationRevision);
  assert.equal(pins.candidateSha, "sha256:" + hostResult.plan.candidateSha256);
  assert.equal(candidate.releaseId, hostResult.plan.releaseId);
  assert.ok(Date.parse(hostResult.plan.expiresAt) > Date.now() + 300_000);
  assert.ok(isArtifactDigest(custody?.tuple) && isArtifactDigest(custody?.sealedDigest));
  assert.ok(new X509Certificate(hostResult.hosted.clientCert).checkPrivateKey(createPrivateKey(Buffer.from(clientKey, "base64"))));
  const keys = [acceptanceKey, hostResult.acceptanceSigning.learner, hostResult.acceptanceSigning.member];
  assert.ok(keys.every(key => hexKey.test(key)) && new Set(keys).size === 3);
  assert.equal(identity.candidateSha256, hostResult.plan.candidateSha256);
  assert.equal(identity.launchNonce, hostResult.plan.launchNonce);
  assert.equal(identity.expiresAt, hostResult.plan.expiresAt);
  assert.equal(identity.gatewayIp, hostResult.host.gatewayIp);
  return { candidateBytes, candidate, hostResult, identity, custody, clientKey, acceptanceKey };
}
