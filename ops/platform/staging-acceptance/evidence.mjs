import { validArtifactWorkflow } from "../artifact-reuse.mjs";
import { nativeOperatorObject } from "../ephemeral-staging/native-operator-custody.mjs";
import { hash, isDigest, isLaunchNonce, repository, repositoryPath } from "../ephemeral-staging/policy.mjs";
import { isGithubId, SOURCE_OPERATOR_ID, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "../source-policy.mjs";

export const STAGING_WORKFLOW = ".github/workflows/ephemeral-staging.yml";
export const PRODUCTION_REVIEW_ENVIRONMENT = "release-production";
export const ACCEPTANCE_MAX_AGE = 24 * 3600_000;
const workloads = ["course-publisher", "course-snapshot", "course-media", "course-export-cleanup", "community-worker"];
const migrations = { course: "courseMigration", community: "communityMigration", frontend: "frontendMigration" };
const same = (left, right) => Object.entries(right).every(([key, value]) => left?.[key] === value);
const owns = identity => identity?.full_name === repository && String(identity.id) === SOURCE_REPOSITORY_IDS.frontend;
const validRun = (run, workflow) => owns(run?.repository) && owns(run?.head_repository) &&
  run.head_branch === "main" && run.head_sha === workflow.commit && isGithubId(String(run.id));
const stageTimestamp = (value, now) => Number.isFinite(Date.parse(value)) && Date.parse(value) <= now &&
  new Date(value).toISOString() === value;

export function workflowFromEnvironment(env) {
  const workflow = { repository: env.GITHUB_REPOSITORY, commit: env.GITHUB_SHA, ref: env.GITHUB_REF,
    runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT };
  if (!validArtifactWorkflow(workflow) || env.GITHUB_REPOSITORY_ID !== SOURCE_REPOSITORY_IDS.frontend ||
    env.GITHUB_WORKFLOW_REF !== `${repository}/${STAGING_WORKFLOW}@refs/heads/main` ||
    env.GITHUB_EVENT_NAME !== "workflow_run" || env.EPHEMERAL_STAGING_ENABLED !== "true" ||
    env.EPHEMERAL_STAGING_CLEANUP_ENABLED !== "true" || env.EPHEMERAL_STAGING_ACCEPTANCE_ENABLED !== "true") {
    throw new Error("Protected staging acceptance workflow required");
  }
  return workflow;
}

export function stagingAttestationArgs(file, workflow, bundle) {
  if (!validArtifactWorkflow(workflow)) throw new Error("Canonical staging workflow required");
  return ["attestation", "verify", file, "--repo", repository, "--signer-workflow", `${repository}/${STAGING_WORKFLOW}`,
    "--signer-digest", workflow.commit, "--source-digest", workflow.commit, "--source-ref", workflow.ref,
    "--deny-self-hosted-runners", "--format", "json", "--bundle", bundle];
}

async function runHistory(api, file, workflow, successful) {
  const path = `${repositoryPath}/actions/workflows/${file}/runs`;
  const fetchPage = (query, page) => api(`${path}?${query}per_page=100&page=${page}`);
  let query = `branch=main&head_sha=${workflow.commit}${successful ? "&status=success" : ""}&`;
  let first = await fetchPage(query, 1);
  // GitHub caps filtered searches at 1,000. The unfiltered workflow
  // history preserves older run IDs that may have been rerun recently.
  if (first?.total_count >= 1000) { query = ""; first = await fetchPage(query, 1); }
  const count = first?.total_count;
  if (!Number.isSafeInteger(count) || count < 1 || count > 5000) throw new Error("Workflow history exceeds its verification budget");
  const rows = [];
  const ids = new Set();
  for (let page = 1; rows.length < count; page++) {
    const data = page === 1 ? first : await fetchPage(query, page);
    if (data?.total_count !== count || !Array.isArray(data.workflow_runs) || data.workflow_runs.length !== Math.min(count - rows.length, 100)) {
      throw new Error("Workflow history is incomplete");
    }
    for (const row of data.workflow_runs) {
      if (!isGithubId(String(row?.id)) || ids.has(row.id)) throw new Error("Ambiguous workflow history");
      ids.add(row.id);
      rows.push(row);
    }
  }
  const refreshed = await fetchPage(query, 1);
  const markers = data => JSON.stringify(data?.workflow_runs?.map(row => [row.id, row.run_attempt, row.status, row.updated_at]));
  if (refreshed?.total_count !== count || markers(refreshed) !== markers(first)) throw new Error("Workflow history changed during verification");
  return rows.filter(row => row.head_sha === workflow.commit && row.head_branch === "main" && (!successful || row.conclusion === "success"));
}

export async function assertCurrentRun(api, workflow, predecessorId) {
  const run = await api(`${repositoryPath}/actions/runs/${workflow.runId}`);
  if (!validRun(run, workflow) || String(run.id) !== workflow.runId || String(run.run_attempt) !== workflow.attempt ||
    run.path !== STAGING_WORKFLOW || run.event !== "workflow_run" || run.status !== "in_progress" || run.conclusion !== null) {
    throw new Error("Current canonical staging workflow attempt required");
  }
  const prior = await api(`${repositoryPath}/actions/runs/${predecessorId}`);
  if (!validRun(prior, workflow) || String(prior.id) !== predecessorId || prior.path !== SOURCE_WORKFLOW ||
    prior.status !== "completed" || prior.conclusion !== "success" || !Number.isSafeInteger(prior.run_number) ||
    !Number.isFinite(Date.parse(prior.updated_at)) || !Number.isFinite(Date.parse(run.run_started_at))) {
    throw new Error("Current qualified candidate predecessor required");
  }
  // Check only newer candidates for this frontend head. A successful dedup run
  // without its attempt's candidate is not a superseding release.
  const [runs, stages] = await Promise.all([
    runHistory(api, "platform-artifacts.yml", workflow, true),
    runHistory(api, "ephemeral-staging.yml", workflow, false),
  ]);
  if (!runs.some(row => row.id === prior.id && row.run_attempt === prior.run_attempt)) throw new Error("Candidate history is incomplete");
  for (const newer of runs.filter(row => row.id !== prior.id && (row.run_number > prior.run_number ||
    (row.run_attempt > 1 && !(Date.parse(row.updated_at) < Date.parse(prior.updated_at)))))) {
    if (!validRun(newer, workflow) || newer.path !== SOURCE_WORKFLOW ||
      !Number.isSafeInteger(newer.run_attempt) || newer.run_attempt < 1 ||
      newer.conclusion !== "success" || newer.status !== "completed") throw new Error("Newer candidate history is inconsistent");
    const name = `platform-candidate-${newer.id}-${newer.run_attempt}`;
    const list = await api(`${repositoryPath}/actions/runs/${newer.id}/artifacts?name=${name}&per_page=2`);
    if (!Array.isArray(list.artifacts) || list.total_count !== list.artifacts.length || list.artifacts.length !== 0) {
      throw new Error("A newer qualified candidate superseded this release");
    }
  }
  if (!Number.isSafeInteger(run.run_number) || !stages.some(row => row.id === run.id && row.run_attempt === run.run_attempt)) {
    throw new Error("Staging workflow history is incomplete");
  }
  for (const newer of stages.filter(row => row.id !== run.id && (row.run_number > run.run_number ||
    (row.run_attempt > 1 && !(Date.parse(row.run_started_at) < Date.parse(run.run_started_at)))))) {
    if (!validRun(newer, workflow) || newer.path !== STAGING_WORKFLOW || newer.event !== "workflow_run" ||
      !Number.isSafeInteger(newer.run_attempt) || newer.run_attempt < 1) throw new Error("Newer staging history is inconsistent");
    const name = `ephemeral-staging-${newer.id}-${newer.run_attempt}`;
    const list = await api(`${repositoryPath}/actions/runs/${newer.id}/artifacts?name=${name}&per_page=2`);
    if (!Array.isArray(list.artifacts) || list.total_count !== list.artifacts.length || list.artifacts.length !== 0) {
      throw new Error("A newer staging launch superseded this release");
    }
  }
  const final = await api(`${repositoryPath}/actions/runs/${workflow.runId}`);
  if (!validRun(final, workflow) || String(final.id) !== workflow.runId || final.run_attempt !== run.run_attempt ||
    final.path !== STAGING_WORKFLOW || final.event !== "workflow_run" || final.status !== "in_progress" || final.conclusion !== null) {
    throw new Error("Staging workflow attempt changed during verification");
  }
}

export async function verifyProductionProtection(api, expectedEnvironmentId) {
  if (!isGithubId(expectedEnvironmentId)) throw new Error("Reviewed immutable production environment ID required");
  const path = `${repositoryPath}/environments/${PRODUCTION_REVIEW_ENVIRONMENT}`;
  const [env, branches] = await Promise.all([api(path), api(`${path}/deployment-branch-policies?per_page=2`)]);
  const rules = env.protection_rules?.filter?.(rule => rule.type === "required_reviewers");
  const reviewer = rules?.[0]?.reviewers?.[0];
  if (env.name !== PRODUCTION_REVIEW_ENVIRONMENT || String(env.id) !== expectedEnvironmentId || env.can_admins_bypass !== false ||
    rules?.length !== 1 || rules[0].prevent_self_review !== false || rules[0].reviewers?.length !== 1 ||
    reviewer?.type !== "User" || String(reviewer.reviewer?.id) !== SOURCE_OPERATOR_ID ||
    env.deployment_branch_policy?.protected_branches !== false || env.deployment_branch_policy.custom_branch_policies !== true ||
    branches.total_count !== 1 || branches.branch_policies?.length !== 1 ||
    branches.branch_policies[0].type !== "branch" || branches.branch_policies[0].name !== "main") {
    throw new Error("Production requires Dardan as sole reviewer, main only, and disabled administrator bypass");
  }
  return env.id;
}

export async function verifyProductionReview(api, workflow, environmentId, { beforeRequest = false } = {}) {
  // GitHub's review history has a run ID, with no attempt field.
  if (workflow.attempt !== "1") throw new Error("A fresh first attempt is required for production review");
  const reviews = await api(`${repositoryPath}/actions/runs/${workflow.runId}/approvals`);
  if (!Array.isArray(reviews) || reviews.some(review => !Array.isArray(review.environments) ||
    review.environments.some(env => !isGithubId(String(env?.id)) || typeof env.name !== "string"))) {
    throw new Error("Unavailable production review history");
  }
  const production = reviews.filter(review => review.environments.some(env =>
    env.name.toLowerCase() === PRODUCTION_REVIEW_ENVIRONMENT || String(env.id) === String(environmentId)));
  if (beforeRequest) {
    if (production.length !== 0) throw new Error("Production review history must be empty before requesting approval");
    return;
  }
  if (production.length !== 1 || production[0].state !== "approved" ||
    production[0].environments.length !== 1 ||
    !same(production[0].environments[0], { name: PRODUCTION_REVIEW_ENVIRONMENT, id: environmentId }) ||
    String(production[0].user?.id) !== SOURCE_OPERATOR_ID) throw new Error("Dardan's explicit production review required");
}

export function productionRequest(evidence, evidenceBytes, environmentId, now = Date.now()) {
  const expires = Date.parse(evidence.checkedAt) + ACCEPTANCE_MAX_AGE;
  if (evidence.stagingRun?.attempt !== "1" || !isGithubId(String(environmentId)) || !Number.isFinite(expires) ||
    now < Date.parse(evidence.checkedAt) || now >= expires) throw new Error("Current first-attempt acceptance required for production review");
  return { version: 1, environment: PRODUCTION_REVIEW_ENVIRONMENT, environmentId, acceptanceSha256: hash(evidenceBytes),
    requestedAt: new Date(now).toISOString(), reviewDeadline: new Date(expires).toISOString() };
}

export function verifyProductionRequest(request, evidence, bytes, environmentId, now = Date.now()) {
  const expected = productionRequest(evidence, bytes, environmentId, now);
  if (!stageTimestamp(request?.requestedAt, now) || Date.parse(request.requestedAt) < Date.parse(evidence.checkedAt) ||
    !same(request, { ...expected, requestedAt: request.requestedAt })) throw new Error("Exact attested production request required");
}

export function validateStage(stage, selected, workflow, now = Date.now(), active = true) {
  const expiry = Date.parse(stage?.expiresAt), verified = Date.parse(stage?.verifiedAt);
  if (stage?.version !== 3 || stage.profile !== "ephemeral-staging-synthetic" || stage.state !== "passed" ||
    stage.releaseId !== selected.candidate.releaseId || stage.candidateSha256 !== selected.candidateSha256 ||
    !isDigest(stage.templateSha256) || !isLaunchNonce(stage.launchNonce) ||
    !same(stage.candidateRun, selected.workflow) || !same(stage.stagingRun, workflow) ||
    !stageTimestamp(stage.verifiedAt, now) || !(expiry > verified) || expiry - verified > 2 * 3600_000 ||
    (active && !(expiry > now + 60_000)) ||
    !/^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(stage.deployment?.url ?? "") ||
    !/^dpl_[A-Za-z0-9]+$/u.test(stage.deployment?.id ?? "") ||
    !/^prj_[A-Za-z0-9]+$/u.test(stage.deployment?.projectId ?? "") || !/^team_[A-Za-z0-9]+$/u.test(stage.deployment?.teamId ?? "")) {
    throw new Error("Exact authenticated ephemeral staging deployment required");
  }
  const proof = stage.hostChecks;
  if (![proof?.courseId, proof?.userId].every(id => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id ?? "")) ||
    !Array.isArray(proof?.workers) ||
    proof.workers.length !== workloads.length || !workloads.every(worker => proof.workers.includes(worker)) ||
    Object.keys(proof.migrations ?? {}).length !== 3 ||
    !Object.entries(migrations).every(([name, artifact]) => {
      const result = proof.migrations[name];
      return result?.image === selected.candidate.artifacts[artifact].image &&
        Number.isSafeInteger(result.applied) && result.applied > 0;
    })) throw new Error("All pinned migrations and worker readiness results are required");
  if (Object.values(proof.migrations).some(row => row.native !== undefined)) verifyNativeMigrationEvidence(stage, selected.candidate);
  if (proof.operatorEvidence !== undefined || Object.values(proof.migrations).some(row => row.operatorReceipts !== undefined)) {
    verifyNativeOperatorIndex(stage, selected.candidate);
    nativeOperatorObject(stage, proof.operatorEvidence);
  }
}

export function verifyNativeOperatorIndex(stage, candidate) {
  const rehearsals = verifyNativeMigrationEvidence(stage, candidate);
  return Object.fromEntries(Object.keys(migrations).map(name => {
    const receipts = stage.hostChecks.migrations[name].operatorReceipts;
    if (Object.keys(receipts ?? {}).length !== 4 || receipts.version !== 1 ||
      ![receipts.databaseSha256, receipts.terminalSha256].every(isDigest) ||
      receipts.schemaBaselineSha256 !== rehearsals[name].schemaBaselineSha256) {
      throw new Error("Exact original operator receipts are required for every native migration");
    }
    return [name, receipts];
  }));
}

export function verifyNativeMigrationEvidence(stage, candidate) {
  if (stage.hostChecks?.workerRestartVerified !== true) throw new Error("Native migration and worker restart proof required");
  const reports = Object.fromEntries(Object.keys(migrations).map(name => {
    const row = stage.hostChecks?.migrations?.[name];
    const native = row?.native;
    if (!native || Object.keys(native).length !== 9 || native.version !== 1 || native.status !== "native-disposable-verified" ||
      native.serverMajor !== 18 || ![native.artifactSha256, native.journalSha256, native.schemaBaselineSha256].every(isDigest) ||
      native.runtimeRoleVerified !== true || native.readOnlyPostflight !== true || native.migrationLoginClosed !== true ||
      row.image !== candidate.artifacts?.[migrations[name]]?.image || !Number.isSafeInteger(row.applied) || row.applied < 1) {
      throw new Error("All three native disposable migration and role proofs are required");
    }
    return [name, native];
  }));
  if (reports.frontend.artifactSha256 !== candidate.frontendMigration?.sqlArtifactSha256 ||
    reports.frontend.schemaBaselineSha256 !== candidate.frontendMigration?.schemaBaselines?.[18]) {
    throw new Error("Native frontend migration proof differs from the image-bound schema rehearsal");
  }
  return reports;
}

export function acceptanceEvidence(stage, stageBytes, browser, square, now = new Date()) {
  if (!browserResult(browser, stage) || !squareResult(square) || now.getTime() >= Date.parse(stage.expiresAt) ||
    now.getTime() < Date.parse(stage.verifiedAt)) throw new Error("All deployed staging checks must pass before expiry");
  return { version: 1, state: "accepted", checkedAt: now.toISOString(), stagedReceiptSha256: hash(stageBytes),
    releaseId: stage.releaseId, launchNonce: stage.launchNonce, candidateSha256: stage.candidateSha256,
    deployment: stage.deployment, stagingRun: stage.stagingRun, candidateRun: stage.candidateRun, stagingExpiresAt: stage.expiresAt,
    browser, square };
}

function browserResult(browser, stage) {
  return browser?.state === "browser-verified" && browser.launchNonce === stage.launchNonce &&
    browser.deploymentId === stage.deployment.id && /^[a-f0-9]{32}$/u.test(browser.challenge ?? "") &&
    ["storefront", "authentication", "newEnrollment", "communityProjection"].every(check => browser[check] === true);
}

function squareResult(square) {
  return square?.state === "authorized-then-canceled" && square.provider === "square-sandbox" &&
    square.amount === 100 && square.currency === "CAD" && isDigest(square.referenceSha256);
}

export function verifyApprovalEvidence(evidence, stage, stageBytes, now = Date.now()) {
  // Acceptance must have occurred while staging was active. It can be reviewed
  // after the host's fixed deadline if the signed evidence and sources are current.
  if (evidence?.version !== 1 || evidence.state !== "accepted" || !stageTimestamp(evidence.checkedAt, now) ||
    now - Date.parse(evidence.checkedAt) > ACCEPTANCE_MAX_AGE || Date.parse(evidence.checkedAt) >= Date.parse(stage.expiresAt) ||
    Date.parse(evidence.checkedAt) < Date.parse(stage.verifiedAt) || !browserResult(evidence.browser, stage) ||
    !squareResult(evidence.square) || !same(evidence.stagingRun, stage.stagingRun) || !same(evidence.candidateRun, stage.candidateRun) ||
    !same(evidence.deployment, stage.deployment) || evidence.releaseId !== stage.releaseId || evidence.launchNonce !== stage.launchNonce ||
    evidence.candidateSha256 !== stage.candidateSha256 || evidence.stagingExpiresAt !== stage.expiresAt ||
    evidence.stagedReceiptSha256 !== hash(stageBytes)) throw new Error("Current signed acceptance evidence required for production review");
  return evidence;
}
