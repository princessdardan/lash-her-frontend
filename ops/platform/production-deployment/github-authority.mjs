import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { repository, repositoryPath } from "../ephemeral-staging/policy.mjs";
import { downloadCandidate, recheckCandidate, selectCandidate } from "../ephemeral-staging/candidate.mjs";
import { assertCurrentRun, PRODUCTION_REVIEW_ENVIRONMENT, STAGING_WORKFLOW, validateStage, verifyApprovalEvidence, verifyProductionProtection,
  verifyProductionRequest, verifyProductionReview } from "../staging-acceptance/evidence.mjs";
import { verifyFile } from "../staging-acceptance/run.mjs";
import { githubSourceApi } from "../release-inputs.mjs";
import { isGithubId, isRevision, SOURCE_OPERATOR_ID, SOURCE_REPOSITORY_IDS } from "../source-policy.mjs";
import { PRODUCTION_ORIGIN, RELEASE_TICKET_MS, executionRequest, releaseBinding, same, sha256, stableJson, verifyPreflight } from "./policy.mjs";
import { successorBundleInputs } from "./successor-bundle-inputs.mjs";

const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks`), { timeoutDuration: 5000 });
const workflowRef = `${repository}/${STAGING_WORKFLOW}@refs/heads/main`;

export async function authorizeWorkflowToken(token, audience, binding, keySet = keys) {
  if (typeof token !== "string" || token.length > 12_000 || !["preflight", "execute"].includes(audience) ||
    binding.stagingRun?.attempt !== "1" || !isGithubId(binding.stagingRun?.runId) ||
    !isRevision(binding.stagingRun?.commit)) throw new Error("Exact first-attempt workflow identity required");
  const { payload } = await jwtVerify(token, keySet, { issuer, audience: `${PRODUCTION_ORIGIN}/${audience}`,
    algorithms: ["RS256"], maxTokenAge: "5m", requiredClaims: ["iat", "exp", "jti"] });
  const environment = payload.environment;
  if ((audience === "execute" && environment !== PRODUCTION_REVIEW_ENVIRONMENT) ||
    (audience === "preflight" && !["ephemeral-staging-acceptance", PRODUCTION_REVIEW_ENVIRONMENT].includes(environment)) ||
    ![`repo:${repository}:environment:${environment}`,
      `repo:princessdardan@${SOURCE_OPERATOR_ID}/lash-her-frontend@${SOURCE_REPOSITORY_IDS.frontend}:environment:${environment}`].includes(payload.sub) ||
    payload.repository !== repository || payload.repository_id !== SOURCE_REPOSITORY_IDS.frontend ||
    payload.repository_owner_id !== SOURCE_OPERATOR_ID || payload.event_name !== "workflow_run" ||
    payload.workflow_ref !== workflowRef || payload.workflow_sha !== binding.stagingRun.commit ||
    payload.sha !== binding.stagingRun.commit || payload.ref !== "refs/heads/main" || payload.runner_environment !== "github-hosted" ||
    payload.run_id !== binding.stagingRun.runId || payload.run_attempt !== "1") throw new Error("Production workflow token refused");
  return environment;
}

/** Download only the canonical attempt-named artifact with approved filenames.
 * Do not extract paths from an archive onto the release host. */
async function receiptArtifact(api, directory, workflow, prefix, file, bundle) {
  const name = `${prefix}-${workflow.runId}-1`;
  const response = await api(`${repositoryPath}/actions/runs/${workflow.runId}/artifacts?name=${name}&per_page=2`);
  const item = response?.artifacts?.[0];
  const producer = item?.workflow_run;
  if (item?.name !== name || response.total_count !== 1 || response.artifacts.length !== 1 ||
    item.expired !== false || !isGithubId(String(item.id)) || !Number.isSafeInteger(item.size_in_bytes) ||
    item.size_in_bytes < 1 || item.size_in_bytes > 8 * 1024 * 1024 || String(producer?.id) !== workflow.runId ||
    producer.head_sha !== workflow.commit || producer.head_branch !== "main" ||
    String(producer.repository_id) !== SOURCE_REPOSITORY_IDS.frontend || String(producer.head_repository_id) !== SOURCE_REPOSITORY_IDS.frontend) {
    throw new Error("Exact staging proof artifact required");
  }
  const archive = join(directory, `${prefix}.zip`);
  writeFileSync(archive, execFileSync("gh", ["api", `${repositoryPath}/actions/artifacts/${item.id}/zip`],
    { maxBuffer: 8 * 1024 * 1024, timeout: 40_000, stdio: ["ignore", "pipe", "ignore"] }), { mode: 0o600, flag: "wx" });
  const zip = args => execFileSync("unzip", args, { maxBuffer: 2_000_000, timeout: 15_000, stdio: ["ignore", "pipe", "ignore"] });
  const entries = zip(["-Z1", archive]).toString().trim().split("\n").sort();
  if (!same(entries, [file, bundle].sort())) throw new Error("Unexpected production proof archive");
  for (const entry of entries) writeFileSync(join(directory, entry), zip(["-p", archive, entry]), { mode: 0o600, flag: "wx" });
  return verifyFile(join(directory, file), join(directory, bundle), workflow);
}

async function verifiedStaging(binding, { expectedEnvironmentId, privateDirectory,
  api = githubSourceApi(process.env.PRODUCTION_SOURCE_READ_TOKEN), download = receiptArtifact, select = selectCandidate, now = Date.now() }) {
  const workflow = binding.stagingRun;
  if (!isGithubId(expectedEnvironmentId) || binding.environmentId !== expectedEnvironmentId) throw new Error("Reviewed environment required");
  const id = binding.candidateRun?.runId;
  if (!isGithubId(id)) throw new Error("Exact candidate workflow required");
  const canonical = await api(`${repositoryPath}/actions/runs/${id}`);
  const event = { action: "completed", repository: canonical.repository, workflow_run: canonical };
  const directory = mkdtempSync(join(privateDirectory, "authority-"));
  const maxAge = 27 * 3600_000;
  const selected = await select({ api, event, commit: workflow.commit, directory, download: downloadCandidate, maxAge });
  if (!selected) throw new Error("Signed candidate evidence required");
  const stagingBytes = await download(api, directory, workflow, "ephemeral-staging", "ephemeral-staging-receipt.json", "phase3-attestation.json");
  const stage = JSON.parse(stagingBytes);
  validateStage(stage, selected, workflow, now, false);
  const evidenceBytes = await download(api, directory, workflow, "staging-acceptance", "staging-acceptance.json", "acceptance-attestation.json");
  const evidence = verifyApprovalEvidence(JSON.parse(evidenceBytes), stage, stagingBytes, now);
  const environmentId = await verifyProductionProtection(api, expectedEnvironmentId);
  const exact = releaseBinding(selected, stage, sha256(evidenceBytes), workflow, environmentId);
  if (!same(exact, binding)) throw new Error("Release differs from attested staging evidence");
  const staging = successorBundleInputs(exact, selected.candidate, stage, stagingBytes, evidence, evidenceBytes);
  const recheck = async () => {
    await assertCurrentRun(api, workflow, selected.workflow.runId);
    await recheckCandidate(api, event, workflow.commit, selected.candidate, maxAge);
    if (await verifyProductionProtection(api, expectedEnvironmentId) !== environmentId) throw new Error("Production environment replaced");
  };
  await recheck();
  writeFileSync(join(directory, "bundle-inputs.json"), stableJson({ binding: exact, staging }), { mode: 0o600, flag: "wx" });
  const custody = staging.operatorEvidence ? { directory, candidateBytes: readFileSync(join(directory, "release.candidate.json")),
    stageBytes: stagingBytes, acceptanceBytes: evidenceBytes } : undefined;
  return { exact, api, directory, workflow, environmentId, evidence, evidenceBytes, recheck, selected, download, staging, custody };
}

export async function verifyGithubPreflightAuthority({ binding, token, verifyToken = authorizeWorkflowToken, ...options }) {
  await verifyToken(token, "preflight", binding);
  const result = await verifiedStaging(binding, options);
  return { binding: result.exact, staging: result.staging, custody: result.custody };
}

/** The host independently derives the binding from signed GitHub artifacts.
 * The request body alone cannot authorize a plan, migration or release. */
export async function verifyGithubProductionAuthority({ request, token, verifyToken = authorizeWorkflowToken, ...options }) {
  const binding = request?.binding;
  const now = options.now ?? Date.now();
  if (!binding?.stagingRun || request?.version !== 1 || request.operation !== "deploy-reviewed-release" ||
    Object.keys(request).length !== 6 || !(Date.parse(request.deadline) > now && Date.parse(request.deadline) <= now + RELEASE_TICKET_MS)) {
    throw new Error("Expired or invalid production execution ticket");
  }
  await verifyToken(token, "execute", binding);
  const result = await verifiedStaging(binding, options);
  const { api, exact, directory, workflow, environmentId, evidence, evidenceBytes, selected, download } = result;
  const approvedBytes = await download(api, directory, workflow, "production-review-request",
    "production-review-request.json", "production-review-request-attestation.json");
  const approved = JSON.parse(approvedBytes);
  verifyProductionRequest(approved, evidence, evidenceBytes, environmentId, now);
  await verifyProductionReview(api, workflow, environmentId);
  const plan = verifyPreflight(approved.deploymentPreflight, exact, { now, maxAgeMinutes: 24 * 60 });
  const derived = executionRequest(exact, plan, sha256(approvedBytes), Date.parse(request.deadline) - RELEASE_TICKET_MS);
  if (!same(derived, request)) throw new Error("Execution ticket differs from the attested request");
  const recheck = async ({ admission = true } = {}) => {
    // Lock holders use this again immediately before their first mutation.
    await result.recheck();
    if (admission && Date.now() >= Date.parse(request.deadline)) throw new Error("Production execution authority expired");
    await verifyProductionReview(api, workflow, environmentId);
    verifyProductionRequest(approved, evidence, evidenceBytes, environmentId);
  };
  await recheck();
  return { request, plan, candidate: selected.candidate, staging: result.staging, custody: result.custody,
    key: sha256(stableJson(request)), recheck };
}
