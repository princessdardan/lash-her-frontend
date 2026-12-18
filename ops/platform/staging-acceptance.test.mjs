import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parse } from "yaml";
import { ephemeralAcceptanceOperation, validEphemeralAcceptance } from "../gateway/ephemeral-acceptance.mjs";
import { hasAcceptanceMutationHeaders, issueAcceptanceSession, readAcceptanceSession } from "../../src/lib/env/ephemeral-acceptance-session.mjs";
import { formatAcceptanceSummary } from "./staging-acceptance/summary.mjs";
import { ACCEPTANCE_MAX_AGE, STAGING_WORKFLOW, acceptanceEvidence, assertCurrentRun, stagingAttestationArgs,
  productionRequest, validateStage, verifyApprovalEvidence, verifyProductionProtection, verifyProductionRequest, verifyProductionReview,
  verifyNativeMigrationEvidence, workflowFromEnvironment } from "./staging-acceptance/evidence.mjs";
import { SOURCE_OPERATOR_ID, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "./source-policy.mjs";

const now = Date.parse("2026-12-17T00:00:00.000Z");
const minute = 60_000;
const stamp = time => new Date(time).toISOString();
const digest = "a".repeat(64);
const nonce = "c".repeat(32);
const courseId = "f4be3183-a12d-4ee8-bfae-d62fcbbd1851";
const repository = "princessdardan/lash-her-frontend";
const workflow = { repository, runId: "300", attempt: "1", ref: "refs/heads/main", commit: "b".repeat(40) };
const candidateRun = { ...workflow, runId: "200" };
const artifactKeys = ["courseMigration", "communityMigration", "frontendMigration"];
const services = ["course", "community", "frontend"];
const artifacts = Object.fromEntries(artifactKeys.map(name => [name, { image: `ghcr.io/test/${name.toLowerCase()}@sha256:${digest}` }]));
const selected = { candidate: { artifacts, releaseId: "p1-200-1" }, candidateSha256: digest, workflow: candidateRun };
const stage = {
  version: 3, profile: "ephemeral-staging-synthetic", state: "passed", stagingRun: workflow, candidateRun, releaseId: "p1-200-1",
  templateSha256: digest, candidateSha256: digest, launchNonce: nonce, verifiedAt: stamp(now - minute), expiresAt: stamp(now + 30 * minute),
  deployment: { url: "https://fixture-release.vercel.app", id: "dpl_abc123", teamId: "team_abc123", projectId: "prj_abc123" },
  hostChecks: {
    courseId, userId: "da45ed3b-28db-4fb9-9635-98f793fda69e",
    workers: ["course-publisher", "course-snapshot", "course-media", "course-export-cleanup", "community-worker"],
    migrations: Object.fromEntries(services.map((service, index) => [service, { applied: 1, image: artifacts[artifactKeys[index]].image }])),
  },
};
const browser = { state: "browser-verified", deploymentId: stage.deployment.id, launchNonce: nonce, challenge: "d".repeat(32),
  storefront: true, authentication: true, communityProjection: true, newEnrollment: true };
const square = { state: "authorized-then-canceled", provider: "square-sandbox", amount: 100, currency: "CAD", referenceSha256: digest };
const bytes = Buffer.from(JSON.stringify(stage));

test("acceptance requires exact protected deployment, migrations and workers", () => {
  validateStage(stage, selected, workflow, now);
  for (const changed of [
    { ...stage, version: 2 }, { ...stage, state: "skipped" }, { ...stage, expiresAt: stamp(now + 10_000) },
    { ...stage, stagingRun: { ...workflow, attempt: "2" } }, { ...stage, candidateRun: { ...candidateRun, runId: "99" } },
    { ...stage, deployment: { ...stage.deployment, url: `${stage.deployment.url}/proxy` } },
    { ...stage, hostChecks: { ...stage.hostChecks, workers: stage.hostChecks.workers.slice(1) } },
    { ...stage, hostChecks: { ...stage.hostChecks, courseId: "-".repeat(36) } },
    { ...stage, hostChecks: { ...stage.hostChecks, migrations: { ...stage.hostChecks.migrations, course: { applied: 1, image: "other" } } } },
  ]) assert.throws(() => validateStage(changed, selected, workflow, now), /required/u);
});

test("native disposable evidence binds each image, physical journal, role gates and frontend schema", () => {
  const value = structuredClone(stage);
  value.hostChecks.workerRestartVerified = true;
  const candidate = { ...selected.candidate, frontendMigration: { sqlArtifactSha256: digest, schemaBaselines: { 18: digest } } };
  for (const row of Object.values(value.hostChecks.migrations)) {
    row.native = { version: 1, status: "native-disposable-verified", serverMajor: 18, artifactSha256: digest,
      journalSha256: digest, schemaBaselineSha256: digest, runtimeRoleVerified: true, readOnlyPostflight: true, migrationLoginClosed: true };
  }
  assert.equal(verifyNativeMigrationEvidence(value, candidate).frontend.schemaBaselineSha256, digest);
  validateStage(value, { ...selected, candidate }, workflow, now);
  for (const [service, wrong] of [["frontend", { schemaBaselineSha256: "b".repeat(64) }],
    ["course", { migrationLoginClosed: false }], ["community", { journalSha256: "invalid" }]]) {
    const changed = structuredClone(value);
    Object.assign(changed.hostChecks.migrations[service].native, wrong);
    assert.throws(() => verifyNativeMigrationEvidence(changed, candidate), /migration/iu);
  }
  assert.throws(() => verifyNativeMigrationEvidence(stage, candidate), /native/iu);
});

test("signed proof can survive expiry but skipped checks and different or replayed receipts fail", () => {
  const evidence = acceptanceEvidence(stage, bytes, browser, square, new Date(now));
  assert.equal(verifyApprovalEvidence(evidence, stage, bytes, now + 60 * minute), evidence);
  assert.throws(() => verifyApprovalEvidence(evidence, stage, bytes, now + ACCEPTANCE_MAX_AGE + 1), /current signed/iu);
  assert.throws(() => verifyApprovalEvidence(evidence, stage, Buffer.from("other launch"), now), /current signed/iu);
  for (const modified of [{ ...evidence, stagingRun: { ...workflow, attempt: "2" } },
    { ...evidence, checkedAt: stage.expiresAt }, { ...evidence, checkedAt: stamp(now + 1) },
    { ...evidence, deployment: { ...evidence.deployment, id: "dpl_other" } }]) {
    assert.throws(() => verifyApprovalEvidence(modified, stage, bytes, now), /current signed/iu);
  }
  assert.throws(() => acceptanceEvidence(stage, bytes, { ...browser, newEnrollment: false }, square, new Date(now)), /all deployed/iu);
  assert.throws(() => acceptanceEvidence(stage, bytes, browser, { ...square, provider: "fixture" }, new Date(now)), /all deployed/iu);
  assert.throws(() => acceptanceEvidence(stage, bytes, browser, square, new Date(stage.expiresAt)), /all deployed/iu);
});

test("workflow and attestation pin the canonical hosted staging workflow and frontend revision", () => {
  const env = {
    GITHUB_REPOSITORY: repository, GITHUB_REPOSITORY_ID: SOURCE_REPOSITORY_IDS.frontend, GITHUB_SHA: workflow.commit,
    GITHUB_RUN_ID: workflow.runId, GITHUB_RUN_ATTEMPT: workflow.attempt, GITHUB_REF: workflow.ref,
    GITHUB_WORKFLOW_REF: `${repository}/${STAGING_WORKFLOW}@refs/heads/main`, GITHUB_EVENT_NAME: "workflow_run",
    EPHEMERAL_STAGING_ENABLED: "true", EPHEMERAL_STAGING_CLEANUP_ENABLED: "true", EPHEMERAL_STAGING_ACCEPTANCE_ENABLED: "true",
  };
  assert.deepEqual(workflowFromEnvironment(env), workflow);
  for (const delta of [{ EPHEMERAL_STAGING_ACCEPTANCE_ENABLED: "" }, { EPHEMERAL_STAGING_CLEANUP_ENABLED: "false" },
    { GITHUB_REPOSITORY_ID: "42" }, { GITHUB_EVENT_NAME: "pull_request_target" }, { GITHUB_WORKFLOW_REF: "other" }]) {
    assert.throws(() => workflowFromEnvironment({ ...env, ...delta }), /protected staging/iu);
  }
  assert.deepEqual(stagingAttestationArgs("receipt", workflow, "bundle"), [
    "attestation", "verify", "receipt", "--repo", repository, "--signer-workflow", `${repository}/${STAGING_WORKFLOW}`,
    "--signer-digest", workflow.commit, "--source-digest", workflow.commit, "--source-ref", workflow.ref,
    "--deny-self-hosted-runners", "--format", "json", "--bundle", "bundle",
  ]);
});

test("the candidate gateway image packages the acceptance transport", () => {
  const dockerfile = readFileSync(new URL("../gateway/Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /^COPY ephemeral-acceptance\.mjs \.\/$/mu);
});

test("the same staging workflow requests production review only after acceptance and attestation succeed", () => {
  const model = parse(readFileSync(new URL(`../../${STAGING_WORKFLOW}`, import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(model.on), ["workflow_run"]);
  const { acceptance, vercel, "production-review": review } = model.jobs;
  assert.equal(acceptance.needs, "vercel");
  assert.equal(acceptance.environment, "ephemeral-staging-acceptance");
  assert.match(acceptance.if, /EPHEMERAL_STAGING_ACCEPTANCE_ENABLED == 'true'/u);
  assert.equal(vercel.steps.find(step => step.id === "attest-stage").if, acceptance.if);
  assert.ok(acceptance.steps.findIndex(step => step.id === "accept") < acceptance.steps.findIndex(step => step.id === "attest-acceptance"));
  const request = acceptance.steps.find(step => step.id === "request");
  assert.match(request.run, /run.mjs request$/u);
  assert.match(request.if, /github.run_attempt == '1'/u);
  assert.ok(acceptance.steps.indexOf(request) < acceptance.steps.findIndex(step => step.id === "attest-request"));
  assert.equal(review.needs, "acceptance");
  assert.equal(review.environment.name, "release-production");
  assert.match(review.if, /EPHEMERAL_PRODUCTION_APPROVAL_REQUEST_ENABLED == 'true'/u);
  assert.match(review.if, /needs.acceptance.result == 'success' && needs.acceptance.outputs.ready == 'true'/u);
  assert.equal(review.permissions["id-token"], "write");
  assert.equal(review.steps.find(step => step.run).env.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED, "${{ vars.EPHEMERAL_PRODUCTION_DEPLOY_ENABLED }}");
  assert.deepEqual(review.steps.filter(step => step.run).map(step => step.run), ["node ops/platform/staging-acceptance/run.mjs review"]);
  assert.ok([vercel, acceptance, review].every(job => job.steps.filter(step => step.uses?.startsWith("actions/download-artifact@"))
    .every(step => step.with.name.includes("github.run_id") && step.with.name.includes("github.run_attempt"))));
});

test("current GitHub metadata rejects stale attempts and superseded candidates or launches", async () => {
  const owner = { full_name: repository, id: Number(SOURCE_REPOSITORY_IDS.frontend) };
  const common = { repository: owner, head_repository: owner, head_branch: "main", head_sha: workflow.commit, run_attempt: 1,
    updated_at: stamp(now), run_started_at: stamp(now) };
  const candidate = { ...common, id: 200, run_number: 4, path: SOURCE_WORKFLOW, event: "workflow_run", status: "completed", conclusion: "success" };
  const current = { ...common, id: 300, run_number: 5, path: STAGING_WORKFLOW, event: "workflow_run", status: "in_progress", conclusion: null };
  const newerCandidate = { ...candidate, id: 201, run_number: 5 };
  const newerLaunch = { ...current, id: 301, run_number: 6 };
  const runs = rows => ({ total_count: rows.length, workflow_runs: rows });
  const fixture = ({ currentAttempt = current, candidateArtifacts = [], launchArtifacts = [], truncated = false, paged = false,
    rerun = false, changed = false } = {}) => {
    let stageReads = 0;
    return async path => {
    if (path.endsWith("/runs/300")) return currentAttempt;
    if (path.endsWith("/runs/200")) return candidate;
    if (path.includes("/platform-artifacts.yml/runs?")) {
      const other = rerun ? { ...newerCandidate, run_number: 3, run_attempt: 2, updated_at: stamp(now + minute) } : newerCandidate;
      if (!paged) return runs([candidate, other]);
      if (path.endsWith("&page=2")) return { ...runs([candidate, other]), total_count: 102 };
      return { ...runs(Array.from({ length: 100 }, (_, i) => ({ ...candidate, id: 400 + i, run_number: 1 }))), total_count: 102 };
    }
    if (path.includes("/ephemeral-staging.yml/runs?")) {
      stageReads++;
      if (truncated) return { ...runs([current]), total_count: 2 };
      return runs([current, changed && stageReads > 1 ? { ...newerLaunch, updated_at: stamp(now + 1) } : newerLaunch]);
    }
    if (path.includes(`/runs/201/artifacts?name=platform-candidate-201-${rerun ? "2" : "1"}`)) {
      return { total_count: candidateArtifacts.length, artifacts: candidateArtifacts };
    }
    if (path.includes("/runs/301/artifacts?name=ephemeral-staging-301-1")) return { total_count: launchArtifacts.length, artifacts: launchArtifacts };
    assert.fail(`unexpected path ${path}`);
    };
  };
  await assertCurrentRun(fixture(), workflow, candidateRun.runId);
  await assertCurrentRun(fixture({ paged: true }), workflow, candidateRun.runId);
  await assert.rejects(assertCurrentRun(fixture({ currentAttempt: { ...current, run_attempt: 2 } }), workflow, candidateRun.runId), /current canonical/iu);
  await assert.rejects(assertCurrentRun(fixture({ candidateArtifacts: [{}] }), workflow, candidateRun.runId), /newer qualified/iu);
  await assert.rejects(assertCurrentRun(fixture({ paged: true, rerun: true, candidateArtifacts: [{}] }), workflow, candidateRun.runId), /newer qualified/iu);
  await assert.rejects(assertCurrentRun(fixture({ launchArtifacts: [{}] }), workflow, candidateRun.runId), /newer staging launch/iu);
  await assert.rejects(assertCurrentRun(fixture({ truncated: true }), workflow, candidateRun.runId), /history is incomplete/iu);
  await assert.rejects(assertCurrentRun(fixture({ changed: true }), workflow, candidateRun.runId), /history changed/iu);
});

test("production policy and explicit review fail closed on bypass, wrong branch, wrong reviewer or missing evidence", async () => {
  const reviewer = { type: "User", reviewer: { id: Number(SOURCE_OPERATOR_ID) } };
  const rule = { type: "required_reviewers", prevent_self_review: false, reviewers: [reviewer] };
  const environment = { id: 721, name: "release-production" };
  const policy = { ...environment, can_admins_bypass: false, protection_rules: [rule],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
  const branches = { total_count: 1, branch_policies: [{ type: "branch", name: "main" }] };
  const api = (policy, branches) => async path => path.includes("branch-policies") ? branches : policy;
  const protection = (policy, branches) => verifyProductionProtection(api(policy, branches), String(environment.id));
  assert.equal(await protection(policy, branches), environment.id);
  for (const invalid of [{ ...policy, can_admins_bypass: undefined }, { ...policy, can_admins_bypass: true },
    { ...policy, name: "Production" }, { ...policy, name: "Release-Production" },
    { ...policy, protection_rules: [{ ...rule, prevent_self_review: true }] },
    { ...policy, protection_rules: [{ ...rule, reviewers: [...rule.reviewers, reviewer] }] }]) {
    await assert.rejects(protection(invalid, branches), /sole reviewer/iu);
  }
  await assert.rejects(protection(policy, { ...branches, branch_policies: [{ type: "branch", name: "*" }] }), /main only/iu);
  await assert.rejects(protection({ ...policy, id: 998 }, branches), /sole reviewer/iu);
  const review = { environments: [environment], state: "approved", user: { id: Number(SOURCE_OPERATOR_ID) } };
  await verifyProductionReview(async () => [review], workflow, environment.id);
  await verifyProductionReview(async () => [], workflow, environment.id, { beforeRequest: true });
  await assert.rejects(verifyProductionReview(async () => [review], workflow, environment.id, { beforeRequest: true }), /empty/iu);
  await assert.rejects(verifyProductionReview(async () => [review], { ...workflow, attempt: "2" }, environment.id), /first attempt/iu);
  for (const reviews of [[], [review, review], [{ ...review, state: "rejected" }], [{ ...review, user: { id: 99 } }],
    [{ ...review, environments: [{ ...environment, id: 998 }] }],
    [{ ...review, environments: [{ ...environment, name: "Production" }] }]]) {
    await assert.rejects(verifyProductionReview(async () => reviews, workflow, environment.id), /explicit production review/iu);
  }
  const evidence = acceptanceEvidence(stage, bytes, browser, square, new Date(now));
  const receipt = Buffer.from(JSON.stringify(evidence));
  const request = productionRequest(evidence, receipt, environment.id, now);
  verifyProductionRequest(request, evidence, receipt, environment.id, now + 1);
  assert.throws(() => verifyProductionRequest({ ...request, environment: "Production" }, evidence, receipt, environment.id, now + 1), /exact attested/iu);
  assert.throws(() => verifyProductionRequest(request, evidence, receipt, 998, now + 1), /exact attested/iu);
  assert.throws(() => verifyProductionRequest(request, evidence, Buffer.from("other acceptance"), environment.id, now + 1), /exact attested/iu);
});

test("only this launch and deployment can use an unexpired synthetic session and fixed gateway paths", () => {
  const key = "1".repeat(64);
  const challenge = "a".repeat(32);
  const profile = { ...stage, expiresAt: stamp(now + minute) };
  const token = issueAcceptanceSession(key, "dpl_owned", profile, challenge, now);
  assert.equal(readAcceptanceSession(token, key, "dpl_owned", profile, now + 500), challenge);
  for (const [secret, deployment, bound, time] of [[key, "dpl_other", profile, now],
    ["2".repeat(64), "dpl_owned", profile, now], [key, "dpl_owned", { ...profile, launchNonce: "9".repeat(32) }, now],
    [key, "dpl_owned", profile, now + minute]]) assert.equal(readAcceptanceSession(token, secret, deployment, bound, time), null);
  const scope = { appEnv: "staging", ephemeralClientCaFile: "local-ca", ephemeralCourseSlug: "fixture",
    ephemeralAcceptance: { courseId, userId: "da45ed3b-28db-4fb9-9635-98f793fda69e",
      learnerKey: key, memberKey: "2".repeat(64), launchNonce: nonce, expiresAt: profile.expiresAt } };
  assert.equal(validEphemeralAcceptance(scope), true);
  assert.equal(Boolean(validEphemeralAcceptance({ ...scope, ephemeralClientCaFile: undefined })), false);
  assert.equal(ephemeralAcceptanceOperation(scope, "POST", "/ephemeral/acceptance/enroll", now), "enroll");
  assert.equal(ephemeralAcceptanceOperation(scope, "GET", "/ephemeral/acceptance/enroll", now), null);
  assert.equal(ephemeralAcceptanceOperation(scope, "POST", "/ephemeral/acceptance/enroll?courseId=other", now), null);
  assert.equal(ephemeralAcceptanceOperation(scope, "POST", "/ephemeral/acceptance/enroll", now + minute), null);
});

test("acceptance mutations require the configured Origin and explicit browser CSRF header", () => {
  const origin = stage.deployment.url;
  const headers = { origin, "x-lash-csrf": "1", "sec-fetch-site": "same-origin", "content-type": "application/json" };
  assert.equal(hasAcceptanceMutationHeaders(new Headers(headers), origin), true);
  for (const changed of [{ "x-lash-csrf": "0" }, { origin: "https://elsewhere.invalid" }, { "sec-fetch-site": "same-site" }]) {
    assert.equal(hasAcceptanceMutationHeaders(new Headers({ ...headers, ...changed }), origin), false);
  }
});

test("the real Academy enrollment handler requires the scoped app signer, CSRF request and a fresh upstream response", async () => {
  await import("../../scripts/register-server-only-test.mjs");
  const { tsImport } = await import("tsx/esm/api");
  const { observeEphemeralApplication } = await tsImport("../../src/lib/api-integration/ephemeral-acceptance.ts", import.meta.url);
  const scope = { courseId, userId: stage.hostChecks.userId, gatewayIp: "127.0.0.1", launchNonce: nonce };
  const keys = { learner: "1".repeat(64), member: "2".repeat(64) };
  const launchHeaders = { "x-lash-ephemeral-launch": nonce };
  const result = { grantId: courseId, enrollmentId: scope.userId, courseId, source: "free", status: "active", idempotentReplay: false };
  async function observe(operation, fakeResponse, signing = keys) {
    return observeEphemeralApplication(scope, operation, stage.deployment.url, "offline-workload", JSON.stringify(signing),
      async (url, options) => {
        assert.equal(url, `https://127.0.0.1/ephemeral/acceptance/${operation}`);
        assert.equal(options.method, operation === "enroll" ? "POST" : "GET");
        const claims = JSON.parse(Buffer.from(options.headers.authorization.split(".")[1], "base64url"));
        assert.equal(claims.sub, scope.userId);
        assert.equal(claims.aud, operation === "community" ? "lash-her-community-api:member" : "lash-her-course-api:learner");
        return fakeResponse;
      });
  }
  assert.equal(await observe("enroll", Response.json(result, { status: 201, headers: launchHeaders })), "enrolled");
  await assert.rejects(observe("enroll", Response.json(result, { status: 200, headers: launchHeaders })), /handler refused/iu);
  await assert.rejects(observe("enroll", Response.json(result, { status: 201 })), /handler refused/iu);
  await assert.rejects(observe("enroll", Response.json(result, { status: 201, headers: launchHeaders }),
    { ...keys, member: keys.learner }), /signing keys/iu);
  assert.equal(await observe("community", Response.json({ spaces: [], next: null }, { headers: launchHeaders })), "not-projected");
  await assert.rejects(observe("community", Response.json({ spaces: [{ courseId: scope.userId, title: "wrong space" }], next: null },
    { headers: launchHeaders })), /unexpected Community projection/iu);
});

test("the review summary binds all three CI attempts, migration counts and the review deadline", () => {
  const sources = Object.fromEntries(services.map((service, index) => [service, {
    commit: String(index + 1).repeat(40), ciRunId: String(100 + index), ciAttempt: index + 1, requiredChecks: "passed",
  }]));
  const candidate = { sources, artifacts, sourceApproval: { trigger: { source: "community" } } };
  const evidence = acceptanceEvidence(stage, bytes, browser, square, new Date(now));
  const summary = formatAcceptanceSummary(candidate, stage, evidence);
  for (const row of Object.values(sources)) assert.ok(summary.includes(`\`${row.commit}\` | ${row.ciRunId} / ${row.ciAttempt} | Passed | 1 |`));
  assert.ok(summary.includes(stamp(now + ACCEPTANCE_MAX_AGE)));
  assert.match(summary, /community main CI/u);
  assert.match(summary, /disposable DB/u);
  assert.match(summary, /review-only/u);
  const enabled = formatAcceptanceSummary(candidate, stage, evidence, { productionPreflight: true });
  assert.match(enabled, /Customer sign-in, Academy, paid Course checkout and Community stay disabled/u);
  assert.doesNotMatch(enabled, /review-only|Deferred/u);
});

test("Square reads Canadian Sandbox identity, authorizes without capture and observes cancellation", async () => {
  await import("../../scripts/register-server-only-test.mjs");
  const { tsImport } = await import("tsx/esm/api");
  const { squareSandboxCheck } = await tsImport("./staging-acceptance/square-sandbox.mjs", import.meta.url);
  const locationId = "STAGING001";
  const merchantId = "SANDBOX001";
  const token = "offline-token";
  const location = { id: locationId, merchant_id: merchantId, currency: "CAD", country: "CA", status: "ACTIVE" };
  const payment = { id: "SANDBOXPAYMENT", reference_id: `stage-${nonce}`, location_id: locationId, amount_money: { amount: 100, currency: "CAD" } };
  const params = { token, locationId, merchantId, launchNonce: nonce };
  const calls = [];
  let key;
  let canceled = false;
  const stub = async (url, options) => {
    assert.equal(url.origin, "https://connect.squareupsandbox.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.authorization, `Bearer ${token}`);
    assert.equal(options.headers["square-version"], "2026-05-20");
    calls.push(`${options.method} ${url.pathname}`);
    if (url.pathname === `/v2/locations/${locationId}`) return Response.json({ location });
    if (url.pathname === "/v2/payments") {
      const body = JSON.parse(options.body);
      key = body.idempotency_key;
      assert.deepEqual(body, { idempotency_key: key, source_id: "cnon:card-nonce-ok", autocomplete: false,
        delay_action: "CANCEL", delay_duration: "PT5M", location_id: locationId, reference_id: payment.reference_id,
        amount_money: payment.amount_money });
    }
    if (url.pathname === "/v2/payments/cancel") {
      assert.deepEqual(JSON.parse(options.body), { idempotency_key: key });
      canceled = true;
      return Response.json({});
    }
    return Response.json({ payment: { ...payment, status: canceled ? "CANCELED" : "APPROVED" } });
  };
  const outcome = await squareSandboxCheck({ ...params, fetch: stub });
  assert.deepEqual({ ...outcome, referenceSha256: digest }, square);
  assert.match(outcome.referenceSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(calls, [`GET /v2/locations/${locationId}`, "POST /v2/payments",
    `GET /v2/payments/${payment.id}`, "POST /v2/payments/cancel", `GET /v2/payments/${payment.id}`]);
  calls.length = 0;
  await assert.rejects(squareSandboxCheck({ ...params, token: "", fetch: stub }), /exact merchant/iu);
  assert.deepEqual(calls, []);
  await assert.rejects(squareSandboxCheck({ ...params, merchantId: "OTHER001", fetch: stub }), /identity differs/iu);
  assert.deepEqual(calls, [`GET /v2/locations/${locationId}`]);
  canceled = false;
  await assert.rejects(squareSandboxCheck({ ...params, fetch: async (url, options) => {
    if (url.pathname === "/v2/payments") { await stub(url, options); throw new Error("lost create response"); }
    return stub(url, options);
  } }), /before receiving a response/u);
  assert.equal(canceled, true);
});
