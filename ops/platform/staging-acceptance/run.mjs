import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactCommand, assertAttestationRun, readArtifactEvidence } from "../artifact-reuse.mjs";
import { downloadCandidate, recheckCandidate, selectCandidate, stagingInputs } from "../ephemeral-staging/candidate.mjs";
import { handoffContext, openHandoff } from "../ephemeral-staging/handoff.mjs";
import { readSettings } from "../ephemeral-staging/policy.mjs";
import { assertAnonymousDenied, assertDeployment, verifyVercelProject } from "../ephemeral-staging/vercel.mjs";
import { exchangeVercelToken } from "../ephemeral-staging/vercel-oidc.mjs";
import { acceptanceEvidence, ACCEPTANCE_MAX_AGE, assertCurrentRun, productionRequest, stagingAttestationArgs, validateStage,
  verifyApprovalEvidence, verifyNativeMigrationEvidence, verifyProductionProtection, verifyProductionRequest, verifyProductionReview,
  workflowFromEnvironment } from "./evidence.mjs";
import { formatAcceptanceSummary } from "./summary.mjs";
import { deployApprovedProduction, formatProductionPreflight } from "../production-deployment/coordinator.mjs";
import { productionOperator } from "../production-deployment/operator-client.mjs";
import { releaseBinding, sha256, verifyPreflight } from "../production-deployment/policy.mjs";
import { verifyBrowserAcceptance } from "./browser.mjs";

export async function verifyFile(file, bundle, workflow) {
  const bytes = readArtifactEvidence(file);
  readArtifactEvidence(bundle);
  assertAttestationRun(await artifactCommand("gh", stagingAttestationArgs(file, workflow, bundle)), workflow);
  return bytes;
}

function receiptMatchesHost(enc, stage, key, context) {
  const host = openHandoff(enc, key, context);
  if (host.plan.launchNonce !== stage.launchNonce || host.plan.releaseId !== stage.releaseId ||
    host.plan.expiresAt !== stage.expiresAt || host.plan.candidateSha256 !== stage.candidateSha256 ||
    host.plan.templateSha256 !== stage.templateSha256 || JSON.stringify(host.receipt.acceptance) !== JSON.stringify(stage.hostChecks)) {
    throw new Error("Staging proof differs from the authenticated launch handoff");
  }
  return host;
}

async function run(mode, env) {
  const workflow = workflowFromEnvironment(env);
  if (!env.RUNNER_TEMP || !["accept", "request", "review"].includes(mode)) throw new Error("Staging acceptance operation refused");
  if (mode !== "accept" && (env.EPHEMERAL_PRODUCTION_APPROVAL_REQUEST_ENABLED !== "true" || workflow.attempt !== "1")) {
    throw new Error("Production review requires an enabled fresh staging run");
  }
  const directory = mkdtempSync(join(env.RUNNER_TEMP, "staging-acceptance-"));
  const inputs = stagingInputs(env);
  const maxAge = mode === "review" ? ACCEPTANCE_MAX_AGE + 3 * 3600_000 : undefined;
  const selected = await selectCandidate({ ...inputs, directory, download: downloadCandidate, maxAge });
  if (!selected) throw new Error("Signed candidate evidence required");
  const verifySources = async () => {
    await assertCurrentRun(inputs.api, workflow, selected.workflow.runId);
    await recheckCandidate(inputs.api, inputs.event, inputs.commit, selected.candidate, maxAge);
  };
  await verifySources();
  const stagePath = join(env.RUNNER_TEMP, "phase3-receipt");
  const stageBytes = await verifyFile(join(stagePath, "ephemeral-staging-receipt.json"), join(stagePath, "phase3-attestation.json"), workflow);
  const stage = JSON.parse(stageBytes);
  validateStage(stage, selected, workflow, Date.now(), mode === "accept");
  if (env.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED === "true") verifyNativeMigrationEvidence(stage, selected.candidate);
  if (mode !== "accept") {
    const evidencePath = mode === "request" ? env.RUNNER_TEMP : join(env.RUNNER_TEMP, "accepted-receipt");
    const bytes = await verifyFile(join(evidencePath, "staging-acceptance.json"), join(evidencePath, "acceptance-attestation.json"), workflow);
    const evidence = verifyApprovalEvidence(JSON.parse(bytes), stage, stageBytes);
    await verifySources();
    const environment = () => verifyProductionProtection(inputs.api, env.EPHEMERAL_PRODUCTION_ENVIRONMENT_ID);
    if (mode === "request") {
      const environmentId = await environment();
      await verifyProductionReview(inputs.api, workflow, environmentId, { beforeRequest: true });
      let deploymentPreflight;
      if (env.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED === "true") {
        const binding = releaseBinding(selected, stage, sha256(bytes), workflow, environmentId);
        deploymentPreflight = await productionOperator(env).preflight(binding);
        verifyPreflight(deploymentPreflight, binding);
        appendFileSync(env.GITHUB_STEP_SUMMARY, formatProductionPreflight(deploymentPreflight));
        await verifySources();
        if (await environment() !== environmentId) throw new Error("Production environment replaced");
        await verifyProductionReview(inputs.api, workflow, environmentId, { beforeRequest: true });
      }
      const request = productionRequest(evidence, bytes, environmentId);
      writeFileSync(join(env.RUNNER_TEMP, "production-review-request.json"),
        JSON.stringify({ ...request, ...(deploymentPreflight ? { deploymentPreflight } : {}) }) + "\n", { mode: 0o600, flag: "wx" });
      appendFileSync(env.GITHUB_OUTPUT, `ready=true\nreview_url=https://github.com/${workflow.repository}/actions/runs/${workflow.runId}/attempts/1\n`);
    } else {
      const requestPath = join(env.RUNNER_TEMP, "review-request");
      const requestBytes = await verifyFile(join(requestPath, "production-review-request.json"),
        join(requestPath, "production-review-request-attestation.json"), workflow);
      const request = JSON.parse(requestBytes);
      const environmentId = await environment();
      verifyProductionRequest(request, evidence, bytes, environmentId);
      await verifyProductionReview(inputs.api, workflow, environmentId);
      await verifySources();
      process.stdout.write("Signed staging acceptance, current source and explicit production review verified.\n");
      if (env.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED === "true") {
        const binding = releaseBinding(selected, stage, sha256(bytes), workflow, environmentId);
        await deployApprovedProduction({ operator: productionOperator(env), binding, approvedProof: request.deploymentPreflight,
          approvalBytes: requestBytes, reviewDeadline: request.reviewDeadline, recheck: async () => {
            await verifySources();
            if (await environment() !== environmentId) throw new Error("Production environment replaced");
            verifyProductionRequest(request, evidence, bytes, environmentId);
            await verifyProductionReview(inputs.api, workflow, environmentId);
          }, report: event => appendFileSync(env.GITHUB_STEP_SUMMARY,
            `\nProduction execution \`${event.requestSha256}\` · ${event.state}${event.reason ? ` (${event.reason})` : ""}\n`),
        });
      }
    }
    return;
  }
  if (!env.EPHEMERAL_HANDOFF_KEY || !env.EPHEMERAL_VERCEL_PROBE_BYPASS ||
    !env.EPHEMERAL_SQUARE_SANDBOX_TOKEN || !env.EPHEMERAL_SQUARE_SANDBOX_LOCATION || !env.EPHEMERAL_SQUARE_SANDBOX_MERCHANT) {
    throw new Error("All protected staging providers are required");
  }
  const host = receiptMatchesHost(readArtifactEvidence(join(env.RUNNER_TEMP, "ephemeral-host", "host.enc")), stage,
    env.EPHEMERAL_HANDOFF_KEY, handoffContext(env, selected));
  const settings = readSettings(env.EPHEMERAL_STAGING_SETTINGS);
  const identity = { ...stage, acceptance: true, frontendCommit: workflow.commit };
  const verifyDeployment = async () => {
    const api = await verifyVercelProject({ settings, token: await exchangeVercelToken({ settings, purpose: "acceptance", env }) });
    const deployment = await api(`/v13/deployments/${stage.deployment.id}`);
    if (deployment.id !== stage.deployment.id || deployment.ownerId !== stage.deployment.teamId ||
      deployment.projectId !== stage.deployment.projectId) throw new Error("Protected staging deployment identity changed");
    assertDeployment(deployment, settings, identity, new URL(stage.deployment.url).hostname, Date.parse(stage.verifiedAt) - 35 * 60_000);
    await assertAnonymousDenied(stage.deployment.url);
  };
  await verifyDeployment();
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, env: { PATH: process.env.PATH, HOME: process.env.HOME, LANG: process.env.LANG } });
  let browserProof;
  try {
    browserProof = await verifyBrowserAcceptance({ browser, stage, slug: host.receipt.slug, bypass: env.EPHEMERAL_VERCEL_PROBE_BYPASS,
      acceptanceKey: host.acceptanceKey });
  } finally { await browser.close(); }
  await verifySources();
  validateStage(stage, selected, workflow);
  const { squareSandboxCheck } = await import("./square-sandbox.mjs");
  const square = await squareSandboxCheck({ token: env.EPHEMERAL_SQUARE_SANDBOX_TOKEN, locationId: env.EPHEMERAL_SQUARE_SANDBOX_LOCATION,
    merchantId: env.EPHEMERAL_SQUARE_SANDBOX_MERCHANT, launchNonce: stage.launchNonce });
  await verifyDeployment();
  await verifySources();
  const evidence = acceptanceEvidence(stage, stageBytes, browserProof, square);
  writeFileSync(join(env.RUNNER_TEMP, "staging-acceptance.json"), JSON.stringify(evidence) + "\n", { mode: 0o600, flag: "wx" });
  appendFileSync(env.GITHUB_STEP_SUMMARY, formatAcceptanceSummary(selected.candidate, stage, evidence, {
    productionPreflight: env.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED === "true" &&
      env.EPHEMERAL_PRODUCTION_APPROVAL_REQUEST_ENABLED === "true" && workflow.attempt === "1",
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await run(process.argv[2], process.env); }
  catch {
    // Provider and browser errors may contain bearer headers or test values.
    process.stderr.write("Staging acceptance or review evidence verification failed.\n");
    process.exitCode = 1;
  }
}
