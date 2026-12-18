import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SignJWT } from "jose";
import { ARTIFACT_COMPONENTS } from "./artifact-build-inputs.mjs";
import { REQUIRED_SOURCE_JOBS, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, SOURCE_WORKFLOW } from "./source-policy.mjs";
import { deployApprovedProduction, formatProductionPreflight } from "./production-deployment/coordinator.mjs";
import { authorizeWorkflowToken, verifyGithubProductionAuthority } from "./production-deployment/github-authority.mjs";
import { inspectCheckedNativePreflight } from "./production-deployment/checked-native-bundle.mjs";
import { openProductionJournal, runProductionOperation } from "./production-deployment/host-operation.mjs";
import { createProductionOperatorService } from "./production-deployment/host-service.mjs";
import { verifyAutomaticForwardSql } from "./production-deployment/migration-compatibility.mjs";
import { productionOperator } from "./production-deployment/operator-client.mjs";
import { verifyPublicCommerce } from "./production-deployment/public-smoke.mjs";
import { acceptanceEvidence, productionRequest, STAGING_WORKFLOW } from "./staging-acceptance/evidence.mjs";
import { executionRequest, PRODUCTION_CLUSTER, PRODUCTION_DATABASE_HOST, PRODUCTION_HOST, PRODUCTION_ORIGIN,
  PRODUCTION_PROJECT, releaseBinding, sha256, stableJson, verifyExecutionReceipt, verifyOperatorEnvelope,
  verifyPreflight } from "./production-deployment/policy.mjs";

const now = Date.parse("2026-12-17T12:00:00.000Z");
const clock = () => now;
const stamp = (offset = 0) => new Date(now + offset).toISOString();
const digest = label => sha256(label);
const rev = letter => letter.repeat(40);
const repo = "princessdardan/lash-her-frontend";
const services = ["frontend", "course", "community"];
const sql = Buffer.from('ALTER TABLE "courses" ADD COLUMN "future_optional_value" text;\n');
const images = pin => Object.fromEntries(ARTIFACT_COMPONENTS.map(({ key, image }) => [key,
  `ghcr.io/princessdardan/${image}@sha256:${digest(pin + key)}`]));
const immutableRuntime = values => Object.fromEntries(["gateway", "courseRuntime", "communityRuntime"].map(key => [key, values[key]]));
const writer = (id, source) => ({ id: `dpl_${id}`, commit: rev(source), producerSha256: digest(id) });
const pair = { incoming: writer("incoming", "a"), fallback: writer("fallback", "d"), retainedStandby: writer("retained", "e"),
  protected: true, unaliased: true, exactProductionConfiguration: true, writerDenied: true };
const aliasesFor = id => ({ "lashher.com": id, "lash-her-frontend.vercel.app": id });
const round = { managedSquareIntake: true, squareReplayOwner: pair.incoming.id, unsettledPayments: 0, schedules: 9 };
const square = { applicationId: "fixture-live-app", locationId: "fixture-location" };
const smoke = Object.fromEntries(["publicAliases", "inventory", "writerAdmission", "squareReadOnly",
  "workerReadiness", "tls"].map(name => [name, "passed"]));

function fixture() {
  const stagingRun = { repository: repo, ref: "refs/heads/main", commit: rev("a"), runId: "15", attempt: "1" };
  const candidateRun = { ...stagingRun, runId: "14" };
  const candidate = { environment: "staging", releaseId: "p1-14-1", contractManifestSha256: `sha256:${digest("v1")}`,
    phase2ContractManifestSha256: `sha256:${digest("p2")}`,
    sources: Object.fromEntries(services.map((name, i) => [name, { commit: rev("abc"[i]), ciRunId: String(i + 31),
      ciAttempt: 1, ciWorkflowSha256: `sha256:${digest(name)}`, requiredChecks: "passed" }])),
    artifacts: Object.fromEntries(Object.entries(images("candidate")).map(([name, image]) => [name, { image }])),
  };
  const selected = { candidate, workflow: candidateRun, candidateSha256: digest("signed candidate") };
  const stage = { releaseId: candidate.releaseId, launchNonce: "b".repeat(32), candidateSha256: selected.candidateSha256 };
  const binding = releaseBinding(selected, stage, digest("acceptance evidence"), stagingRun, 523);
  const proof = { bindingSha256: digest(stableJson(binding)), observedAt: stamp(),
    target: { host: PRODUCTION_HOST, databaseHost: PRODUCTION_DATABASE_HOST, cluster: PRODUCTION_CLUSTER, project: PRODUCTION_PROJECT },
    migration: Object.fromEntries(services.map(name => [name, { database: `lash_her_${name}_production`,
      journalSha256: digest(`journal-${name}`), schemaBaselineSha256: digest(`schema-${name}`), pending: name === "course" ?
        [{ tag: "0400_owned_fixture", sqlSha256: digest(sql), compatibility: "backward-compatible" }] : [] }])),
    recovery: { baseVersionSha256: digest("versioned base"), archiveHeadSha256: digest("wal"), restoreDrillSha256: digest("drill"),
      archiveObservedAt: stamp(-5000), snapshotSha256: digest("versioned backup inventory") },
    runtime: { serving: pair.fallback, standby: pair.retainedStandby, aliases: aliasesFor(pair.fallback.id), activeWriters: 1, epoch: 11,
      managedSquareIntake: true, squareReplayOwner: pair.fallback.id, unsettledPayments: 0, schedules: 9,
      configurationSha256: digest("configuration"), squareConfigSha256: digest(stableJson(square)),
      apiImages: immutableRuntime(images("previous")) },
    operation: { planSha256: digest("plan"), compatibilitySha256: digest("runtime on both schemas"), rollbackSha256: digest("rollback") },
  };
  const plan = verifyPreflight(proof, binding, { now });
  const request = executionRequest(binding, plan, digest("signed approval request"), now);
  const key = digest(stableJson(request));
  return { stagingRun, candidateRun, candidate, binding, proof, plan, request, key };
}

function receipt(request, result, state = "deployed", reason = null) {
  return { requestSha256: digest(stableJson(request)), planSha256: request.planSha256, observedAt: stamp(), state, reason, result };
}

function healthy(f, selected = pair.incoming) {
  return { current: selected, standby: selected === pair.incoming ? pair.fallback : pair.retainedStandby,
    aliases: aliasesFor(selected.id), epoch: 13, activeWriters: 1,
    forward: { current: pair.incoming, epoch: 13 },
    migrationReceipts: Object.fromEntries(services.map(name => [name, digest(`${name}-migration`)])), apiImages: immutableRuntime(f.binding.images),
    databaseCompatibilitySha256: f.plan.operation.compatibilitySha256, ...round, squareReplayOwner: selected.id, smoke };
}

test("production binds six immutable artifacts to the same accepted release, job attempt and environment", () => {
  const f = fixture();
  assert.equal(Object.keys(f.binding.images).length, 6);
  assert.equal(f.binding.environmentId, "523");
  assert.equal(f.binding.reviewerId, "8996309");
  const selected = { candidate: f.candidate, candidateSha256: f.binding.candidateSha256, workflow: f.candidateRun };
  const stage = { releaseId: f.binding.releaseId, launchNonce: f.binding.launchNonce, candidateSha256: selected.candidateSha256 };
  assert.throws(() => releaseBinding(selected, stage, digest("a"), { ...f.stagingRun, attempt: "2" }, 523), /exact reviewed/iu);
  const mutable = structuredClone(selected);
  mutable.candidate.artifacts.gateway.image = "ghcr.io/princessdardan/lash-her-platform-gateway:latest";
  assert.throws(() => releaseBinding(mutable, stage, digest("a"), f.stagingRun, 523), /immutable/iu);
});

test("signed preflight rejects stale backups, destructive SQL, mismatched targets, an uncertain payment and plan drift", () => {
  const f = fixture();
  const summary = formatProductionPreflight(f.proof);
  assert.match(summary, /\| course \| 1 \|/u);
  for (const value of ["0400_owned_fixture", PRODUCTION_HOST, PRODUCTION_DATABASE_HOST, PRODUCTION_PROJECT, pair.fallback.id]) {
    assert.ok(!summary.includes(value));
  }
  const edits = [
    item => { item.bindingSha256 = digest("wrong release"); },
    item => { item.target.host = "old-host"; },
    item => { item.recovery.archiveObservedAt = stamp(-16 * 60_000); },
    item => { item.migration.course.pending[0].compatibility = "destructive"; },
    item => { item.runtime.unsettledPayments = 1; },
    item => { item.runtime.aliases["lashher.com"] = pair.incoming.id; },
    item => { item.runtime.epoch++; },
    item => { item.operation.rollbackSha256 = digest("other rehearsal"); },
  ];
  for (const edit of edits) {
    const proof = structuredClone(f.proof);
    edit(proof);
    assert.throws(() => verifyPreflight(proof, f.binding, { now, approvedPlan: f.plan }), /production|WAL|writer/iu);
  }
  assert.throws(() => verifyPreflight(f.proof, f.binding, { now: now + 660_000 }), /Recent exact/u);
});

test("the runner uses separate short-lived audiences and never sends a second execution after a lost reply", async () => {
  const f = fixture();
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const gh = "https://pipelines.actions.githubusercontent.com/oidc";
  const tokens = [], calls = [];
  let posted;
  const signReply = (kind, payload) => ({ version: 1, kind, payload,
    signature: sign(null, Buffer.from(stableJson([1, kind, payload])), privateKey).toString("base64url") });
  const env = { EPHEMERAL_PRODUCTION_DEPLOY_ENABLED: "true", PRODUCTION_OPERATOR_PUBLIC_KEY: pem,
    ACTIONS_ID_TOKEN_REQUEST_URL: gh, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-runner-token" };
  const operator = productionOperator(env, async (input, options) => {
    const url = new URL(input);
    assert.equal(options.redirect, "error");
    if (url.origin === new URL(gh).origin) {
      assert.equal(options.headers.authorization, "Bearer fixture-runner-token");
      tokens.push(url.searchParams.get("audience"));
      return Response.json({ value: "header.claim.signature" });
    }
    assert.equal(url.origin, PRODUCTION_ORIGIN);
    assert.equal(options.headers.authorization, "Bearer header.claim.signature");
    calls.push(`${options.method} ${url.pathname}`);
    if (url.pathname.endsWith("/preflight")) return Response.json(signReply("production-preflight", f.proof));
    if (options.method === "POST") {
      posted = JSON.parse(options.body);
      throw new Error("transport lost the response");
    }
    assert.equal(url.pathname.split("/").at(-1), digest(stableJson(posted)));
    return Response.json(signReply("production-execution", receipt(posted, healthy(f))));
  });
  const bytes = Buffer.from("signed approval request");
  const outcome = await deployApprovedProduction({ operator, binding: f.binding, approvedProof: f.proof, approvalBytes: bytes,
    reviewDeadline: stamp(90_000), recheck: async () => {}, now: clock, wait: async () => {} });
  assert.equal(outcome.state, "deployed");
  assert.deepEqual(tokens, [`${PRODUCTION_ORIGIN}/preflight`, `${PRODUCTION_ORIGIN}/execute`, `${PRODUCTION_ORIGIN}/execute`]);
  assert.equal(calls.filter(call => call === "POST /v1/production/executions").length, 1);
  assert.throws(() => verifyOperatorEnvelope({ ...signReply("production-preflight", f.proof), payload: {} }, pem, "production-preflight"), /signature/iu);
});

test("only the first hosted main attempt and production job environment receive execution authority", async () => {
  const f = fixture();
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const claims = { repository: repo, repository_id: "1114139712", repository_owner_id: "8996309", environment: "release-production",
    run_id: "15", run_attempt: "1", event_name: "workflow_run", runner_environment: "github-hosted", ref: "refs/heads/main",
    workflow_ref: `${repo}/.github/workflows/ephemeral-staging.yml@refs/heads/main`, workflow_sha: rev("a"), sha: rev("a") };
  const signed = (overrides = {}, audience = "execute") => new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: "RS256" }).setIssuer("https://token.actions.githubusercontent.com")
    .setAudience(`${PRODUCTION_ORIGIN}/${audience}`).setSubject(`repo:${repo}:environment:${overrides.environment ?? claims.environment}`)
    .setJti("owned-fixture").setIssuedAt().setExpirationTime("5m").sign(privateKey);
  assert.equal(await authorizeWorkflowToken(await signed(), "execute", f.binding, publicKey), "release-production");
  for (const change of [{ run_attempt: "2" }, { run_id: "16" }, { repository_id: "4" }, { workflow_sha: rev("b") },
    { runner_environment: "self-hosted" }, { environment: "ephemeral-staging-acceptance" },
    { environment: "production" }, { environment: "Production" }]) {
    await assert.rejects(authorizeWorkflowToken(await signed(change), "execute", f.binding, publicKey));
  }
  await assert.rejects(authorizeWorkflowToken(await signed({}, "preflight"), "execute", f.binding, publicKey));
});

test("the host verifies current GitHub authority independently and refuses a changed signed request, approval or source", async t => {
  const f = fixture(), currentTime = Date.now();
  const directory = mkdtempSync(join(tmpdir(), "lash-review-production-authority-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ci = Buffer.from("owned CI content");
  const identity = name => ({ id: Number(SOURCE_REPOSITORY_IDS[name]), full_name: SOURCE_REPOSITORIES[name] });
  for (const name of services) Object.assign(f.candidate.sources[name], { ciEvent: "push", repositoryId: SOURCE_REPOSITORY_IDS[name],
    ciWorkflowSha256: `sha256:${digest(ci)}` });
  f.candidate.sourceApproval = { trigger: { actorGithubUserId: "8996309" } };
  const common = { repository: identity("frontend"), head_repository: identity("frontend"), head_branch: "main",
    head_sha: f.stagingRun.commit, run_attempt: 1, updated_at: new Date(currentTime).toISOString(), run_started_at: new Date(currentTime).toISOString() };
  const candidate = { ...common, id: 14, run_number: 14, event: "workflow_run", path: SOURCE_WORKFLOW,
    status: "completed", conclusion: "success", actor: { id: 8996309 } };
  const staging = { ...common, id: 15, run_number: 15, event: "workflow_run", path: STAGING_WORKFLOW,
    status: "in_progress", conclusion: null };
  const stage = { version: 3, profile: "ephemeral-staging-synthetic", state: "passed",
    stagingRun: f.stagingRun, candidateRun: f.candidateRun, releaseId: f.binding.releaseId, candidateSha256: f.binding.candidateSha256,
    templateSha256: digest("template"), launchNonce: f.binding.launchNonce, verifiedAt: new Date(currentTime - 1000).toISOString(),
    expiresAt: new Date(currentTime + 120_000).toISOString(),
    deployment: { id: "dpl_staging", projectId: "prj_fixture", teamId: "team_fixture", url: "https://fixture-verification.vercel.app" },
    hostChecks: { courseId: "05e6a086-7437-4f4e-9d80-aa21b0375b45", userId: "05e6a086-7437-4f4e-9d80-aa21b0375b46",
      workers: ["course-publisher", "course-snapshot", "course-media", "course-export-cleanup", "community-worker"],
      migrations: Object.fromEntries(services.map(name => [name, { image: f.binding.images[`${name}Migration`], applied: 12 }])) },
  };
  const stageBytes = Buffer.from(JSON.stringify(stage));
  const evidence = acceptanceEvidence(stage, stageBytes, { state: "browser-verified", launchNonce: stage.launchNonce,
    deploymentId: stage.deployment.id, challenge: "c".repeat(32), storefront: true, authentication: true,
    newEnrollment: true, communityProjection: true }, { state: "authorized-then-canceled", provider: "square-sandbox",
    amount: 100, currency: "CAD", referenceSha256: digest("sandbox") }, new Date(currentTime));
  const evidenceBytes = Buffer.from(JSON.stringify(evidence));
  const selected = { candidate: f.candidate, workflow: f.candidateRun, candidateSha256: f.binding.candidateSha256 };
  const binding = releaseBinding(selected, stage, digest(evidenceBytes), f.stagingRun, 523);
  const proof = { ...f.proof, bindingSha256: digest(stableJson(binding)), observedAt: new Date(currentTime).toISOString(),
    recovery: { ...f.proof.recovery, archiveObservedAt: new Date(currentTime - 1000).toISOString() } };
  const approved = { ...productionRequest(evidence, evidenceBytes, 523, currentTime), deploymentPreflight: proof };
  const approvedBytes = Buffer.from(JSON.stringify(approved));
  const request = executionRequest(binding, verifyPreflight(proof, binding, { now: currentTime }), digest(approvedBytes), currentTime);
  const environment = { id: 523, name: "release-production" };
  let reviewer = 8996309, staleCourse = false;
  const api = async path => {
    if (path.endsWith("/runs/14")) return candidate;
    if (path.endsWith("/runs/15")) return staging;
    if (path.endsWith("/approvals")) return [{ user: { id: reviewer }, state: "approved", environments: [environment] }];
    if (path.endsWith("/environments/release-production")) return { ...environment, can_admins_bypass: false,
      protection_rules: [{ type: "required_reviewers", prevent_self_review: false, reviewers: [{ type: "User", reviewer: { id: 8996309 } }] }],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
    if (path.includes("/deployment-branch-policies?")) return { total_count: 1, branch_policies: [{ type: "branch", name: "main" }] };
    if (path.includes("/ephemeral-staging.yml/runs?")) return { total_count: 1, workflow_runs: [staging] };
    if (path.includes("/platform-artifacts.yml/runs?")) return { total_count: 1, workflow_runs: [candidate] };
    const name = services.find(service => path.startsWith(`/repos/${SOURCE_REPOSITORIES[service]}`));
    assert.ok(name, path);
    if (path.endsWith(SOURCE_REPOSITORIES[name])) return { ...identity(name), owner: { id: 8996309 }, private: name !== "frontend" };
    const source = f.candidate.sources[name];
    if (path.endsWith("/branches/main")) return { name: "main", protected: true, commit: { sha: name === "course" && staleCourse ? rev("e") : source.commit } };
    if (path.includes("/ci.yml/runs?")) return { total_count: 1, workflow_runs: [{ ...candidate, id: Number(source.ciRunId),
      event: "push", path: ".github/workflows/ci.yml", head_sha: source.commit, repository: identity(name), head_repository: identity(name) }] };
    if (path.includes("/jobs?")) {
      const jobs = REQUIRED_SOURCE_JOBS[name].map(job => ({ name: job, status: "completed", conclusion: "success" }));
      return { total_count: jobs.length, jobs };
    }
    if (path.includes("/contents/")) return { type: "file", encoding: "base64", size: ci.length, content: ci.toString("base64") };
    assert.fail(path);
  };
  const attestations = { "ephemeral-staging": stageBytes, "staging-acceptance": evidenceBytes, "production-review-request": approvedBytes };
  const options = { request, token: "owned offline token", expectedEnvironmentId: "523", privateDirectory: directory, api,
    select: async () => selected, verifyToken: async () => {}, download: async (_api, _dir, _workflow, name) => attestations[name],
    now: currentTime };
  const authority = await verifyGithubProductionAuthority(options);
  assert.equal(authority.key, digest(stableJson(request)));
  assert.deepEqual(authority.staging.syntheticMigrations.course, { image: f.binding.images.courseMigration, applied: 12 });
  assert.equal(authority.staging.stagingReceiptSha256, digest(stageBytes));
  assert.equal(authority.staging.acceptanceSha256, digest(evidenceBytes));
  await assert.rejects(verifyGithubProductionAuthority({ ...options, request: { ...request, requestSha256: digest("another approval") } }),
    /attested request/iu);
  reviewer = 1;
  await assert.rejects(verifyGithubProductionAuthority(options), /Dardan/u);
  reviewer = 8996309;
  staleCourse = true;
  await assert.rejects(authority.recheck(), /source head mismatch/iu);
});

function simulatedHost(f, operations = {}) {
  return { withReleaseLock: async work => work(), preflight: async () => f.proof, stageFrontendPair: async () => pair,
    readMigrationSql: async () => sql,
    migrate: async () => Object.fromEntries(services.map(name => [name, { state: "verified", database: f.plan.migration[name].database,
      previousJournalSha256: f.plan.migration[name].journalSha256, applied: f.plan.migration[name].pending,
      receiptSha256: digest(`${name}-migration`), migrationLoginClosed: true }])),
    deployApis: async images => ({ images, ready: true, predecessorRetained: true }),
    observePayments: async () => ({ managedIntake: true, unsettled: 0, replayOwners: [pair.fallback.id] }),
    transferAndPromote: async () => ({ verifiedComplete: true, current: pair.incoming, epoch: 13, activeWriters: 1,
      aliases: aliasesFor(pair.incoming.id), paymentHandoff: round }),
    observeUnchangedFrontend: async () => ({ current: f.plan.runtime.serving, standby: f.plan.runtime.standby,
      epoch: f.plan.runtime.epoch, aliases: f.plan.runtime.aliases, activeWriters: 1,
      paymentHandoff: { ...round, squareReplayOwner: f.plan.runtime.serving.id } }),
    publicFetch: async url => url.pathname === "/" ?
      new Response('Skip to main content<script src="/_next/main.js"></script>', { headers: { "content-type": "text/html" } }) :
      Response.json({ ...square, environment: "production", scriptUrl: "https://web.squarecdn.com/v1/square.js" }),
    smoke: async () => ({ state: "passed", checks: smoke }),
    verifyRollback: async () => ({ compatible: false }),
    rollbackOnce: async () => assert.fail("Unexpected rollback"),
    rollbackApis: async () => assert.fail("Unexpected API rollback"),
    ...operations };
}

test("forward SQL rejects modified bytes and operations outside the additive scope even when labeled compatible", async () => {
  const f = fixture();
  await verifyAutomaticForwardSql(f.binding, f.plan.migration, async ({ service, image, sourceCommit }) => {
    assert.equal(service, "course");
    assert.equal(image, f.binding.images.courseMigration);
    assert.equal(sourceCommit, f.binding.sources.course.commit);
    return sql;
  });
  await assert.rejects(verifyAutomaticForwardSql(f.binding, f.plan.migration, async () => Buffer.from("select 1;")), /bytes differ/u);
  for (const unsafe of ["DROP TABLE courses;", "ALTER TABLE courses ADD COLUMN x integer DEFAULT 1;",
    "ALTER TABLE courses ADD COLUMN x integer NOT NULL;", "ALTER TABLE courses ADD COLUMN x text; DROP TABLE courses;"]) {
    const bytes = Buffer.from(unsafe), plan = structuredClone(f.plan);
    plan.migration.course.pending[0].sqlSha256 = digest(bytes);
    await assert.rejects(verifyAutomaticForwardSql(f.binding, plan.migration, async () => bytes), /outside automatic/u);
  }
});

test("production public smoke reads both verified aliases and the production Square config without provider writes", async () => {
  const calls = [];
  const read = async (url, options) => {
    calls.push(url.href);
    assert.equal(options.method, "GET");
    assert.equal(options.redirect, "error");
    if (url.pathname === "/") return new Response('<main>Skip to main content<script src="/_next/file.js"></script></main>',
      { headers: { "content-type": "text/html; charset=utf-8" } });
    return Response.json({ ...square, environment: "production", scriptUrl: "https://web.squarecdn.com/v1/square.js" });
  };
  assert.deepEqual(await verifyPublicCommerce(digest(stableJson(square)), read), { publicAliases: "passed", squareReadOnly: "passed" });
  assert.deepEqual(calls, ["https://lashher.com/", "https://lashher.com/api/checkout/square/config",
    "https://lash-her-frontend.vercel.app/", "https://lash-her-frontend.vercel.app/api/checkout/square/config"]);
  await assert.rejects(verifyPublicCommerce(digest("wrong approved identity"), read), /Square configuration/u);
});

test("the checked native plan derives production proof from locked inputs and independent writer and Square observations", () => {
  const f = fixture();
  const native = { compatibilitySha256: f.plan.operation.compatibilitySha256, rollbackSha256: f.plan.operation.rollbackSha256,
    forward: { migration: f.plan.migration, runtime: { ...f.plan.runtime, activeWriters: 32, squareReplayOwner: "unobserved" } },
    bundle: { planSha256: f.plan.operation.planSha256, runtimeConfigurationSha256: f.plan.runtime.configurationSha256 },
    database: { epoch: 11, producers: [{ enabled: true }, { enabled: false }] },
    recovery: f.proof.recovery, aliases: f.plan.runtime.aliases, schedules: 9 };
  const payment = { managedIntake: true, replayOwners: [f.plan.runtime.serving.id], unsettled: 0 };
  assert.deepEqual(inspectCheckedNativePreflight({ binding: f.binding, native, payment, now }), f.proof);
  for (const change of [{ database: { ...native.database, epoch: 13 } }, { recovery: {} }, { aliases: {} },
    { bundle: { ...native.bundle, runtimeConfigurationSha256: undefined } }]) {
    assert.throws(() => inspectCheckedNativePreflight({ binding: f.binding, native: { ...native, ...change }, payment, now }));
  }
  for (const change of [{ replayOwners: [] }, { replayOwners: [f.plan.runtime.serving.id, "dpl_other"] }, { unsettled: 1 }]) {
    assert.throws(() => inspectCheckedNativePreflight({ binding: f.binding, native, payment: { ...payment, ...change }, now }), /observations/u);
  }
});

test("the host serializes work under its release lock and journals mutation intents", async t => {
  const f = fixture(), ledger = mkdtempSync(join(tmpdir(), "lash-review-production-"));
  t.after(() => rmSync(ledger, { recursive: true, force: true }));
  const authority = { request: f.request, plan: f.plan, key: f.key, recheck: async () => {} };
  const tested = simulatedHost(f);
  let locked = false;
  const host = { ...tested,
    withReleaseLock: async work => { locked = true; try { return await work(); } finally { locked = false; } },
    migrate: async () => { assert.equal(locked, true); return tested.migrate(); },
  };
  const result = await runProductionOperation(authority, host, value => openProductionJournal(ledger, value), clock);
  assert.equal(result.state, "deployed");
  assert.ok(readdirSync(join(ledger, f.binding.releaseId)).includes("writer-and-promotion-intent.json"));
  await assert.rejects(runProductionOperation(authority, host, value => openProductionJournal(ledger, value), clock), /intent requires reconciliation/u);
});

test("native installation is bound to the exact rechecked authority and precedes every runtime action", async t => {
  const f = fixture();
  const custody = { directory: "/owned/authority-A123bc", candidateBytes: Buffer.from("signed candidate"),
    stageBytes: Buffer.from("attested stage"), acceptanceBytes: Buffer.from("acceptance evidence") };
  const staging = { operatorEvidence: {}, stagingReceiptSha256: digest(custody.stageBytes) };
  for (const failure of [null, "changed-stage", "wrong-install-plan", "missing-installer"]) {
    const ledger = mkdtempSync(join(tmpdir(), "lash-native-commit-"));
    t.after(() => rmSync(ledger, { recursive: true, force: true }));
    const calls = [];
    const authority = { request: f.request, plan: f.plan, key: f.key, custody: { ...custody }, staging,
      async recheck() {
        calls.push("recheck");
        if (failure === "changed-stage") authority.custody.stageBytes = Buffer.from("different bytes");
      } };
    const operations = {
      async commitNativeBundle({ custody: exact, plan, request }) {
        assert.equal(exact, authority.custody);
        assert.deepEqual(JSON.parse(readFileSync(join(ledger, f.binding.releaseId, "commitment.json"))).nativeAuthority,
          { authorityDirectory: "authority-A123bc", candidateSha256: request.binding.candidateSha256,
            stagingReceiptSha256: staging.stagingReceiptSha256, acceptanceSha256: request.binding.acceptanceSha256 });
        calls.push("install");
        return failure === "wrong-install-plan" ? digest("wrong") : plan.operation.planSha256;
      },
      async stageFrontendPair() { calls.push("stage"); return pair; },
      async deployApis(pins) { calls.push("runtime"); return { images: pins, ready: true, predecessorRetained: true }; },
    };
    if (failure === "missing-installer") delete operations.commitNativeBundle;
    const operation = () => runProductionOperation(authority, simulatedHost(f, operations), value => openProductionJournal(ledger, value), clock);
    if (failure === "changed-stage") {
      await assert.rejects(operation(), /exact rechecked native authority/iu);
      assert.deepEqual(readdirSync(ledger), []);
      assert.deepEqual(calls, ["recheck"]);
    } else {
      const result = await operation();
      assert.equal(result.state, failure ? "held" : "deployed");
      assert.deepEqual(calls, failure === "wrong-install-plan" ? ["recheck", "install"] : failure === "missing-installer" ?
        ["recheck"] : ["recheck", "install", "stage", "runtime"]);
    }
  }
});

test("partial SQL, uncertain money or ambiguous routing stops further steps; only known compatible rollback can run", async () => {
  const f = fixture(), authority = { request: f.request, plan: f.plan, key: f.key, recheck: async () => {} };
  const run = (operations, steps = []) => runProductionOperation(authority, simulatedHost(f, operations), () => name => steps.push(name), clock);
  for (const [operations, reason, forbidden] of [
    [{ migrate: async () => ({}) }, "migration-partial", "api-runtime-intent"],
    [{ observePayments: async () => ({ unsettled: 1 }) }, "payment-uncertain", "writer-and-promotion-intent"],
    [{ transferAndPromote: async () => { throw new Error("lost response"); } }, "writer-uncertain", "rollback-intent"],
    [{ smoke: async () => ({ state: "payment-uncertain" }) }, "smoke-failed", "rollback-intent"],
  ]) {
    const steps = [];
    const result = await run(operations, steps);
    assert.equal(result.state, "held");
    assert.equal(result.reason, reason);
    assert.ok(!steps.includes(forbidden));
  }
  let rolls = 0;
  const rolled = await run({ smoke: async () => ({ state: "known-non-payment-failure" }),
    verifyRollback: async () => ({ compatible: true, productionJournalUnchanged: true, writerStateCertain: true, paymentStateCertain: true,
      completedOperationsReconciled: true, databaseRestore: false, target: pair.fallback }),
    rollbackOnce: async () => { rolls++; return { ...healthy(f, pair.fallback), epoch: 15, apiImages: f.plan.runtime.apiImages }; },
  });
  assert.equal(rolled.state, "rolled-back");
  assert.equal(rolls, 1);
  assert.throws(() => verifyExecutionReceipt({ ...rolled, result: { ...rolled.result, apiImages: immutableRuntime(images("unreviewed")) } },
    f.request, f.plan, now), /compatible rollback/iu);
  for (const result of [
    { ...rolled.result, standby: writer("unrelated", "e") },
    { ...rolled.result, current: pair.retainedStandby, aliases: aliasesFor(pair.retainedStandby.id), squareReplayOwner: pair.retainedStandby.id },
    { ...rolled.result, epoch: 13 }, { ...rolled.result, epoch: 17 },
  ]) assert.throws(() => verifyExecutionReceipt({ ...rolled, result }, f.request, f.plan, now));
});

test("stale epochs, old aliases and incorrect payments stop before any smoke or rollback", async () => {
  const f = fixture(), authority = { request: f.request, plan: f.plan, key: f.key, recheck: async () => {} };
  for (const change of [{ epoch: 11 }, { epoch: 15 }, { aliases: aliasesFor(pair.fallback.id) },
    { paymentHandoff: { ...round, squareReplayOwner: pair.fallback.id } }]) {
    const base = simulatedHost(f), actual = await base.transferAndPromote();
    const host = simulatedHost(f, { transferAndPromote: async () => ({ ...actual, ...change }),
      smoke: async () => assert.fail("Smoke must not run"), rollbackOnce: async () => assert.fail("No rollback from ambiguous state") });
    const result = await runProductionOperation(authority, host, () => () => {}, clock);
    assert.equal(result.state, "held");
    assert.ok(["writer-uncertain", "payment-uncertain"].includes(result.reason));
  }
  const falseForward = receipt(f.request, { ...healthy(f), standby: pair.retainedStandby });
  assert.throws(() => verifyExecutionReceipt(falseForward, f.request, f.plan, now), /wrong forward/iu);
});

test("newer source fences admission but cannot strand a committed release after API changes", async () => {
  const f = fixture();
  let checks = 0, moved = false;
  const authority = { request: f.request, plan: f.plan, key: f.key, recheck: async () => {
    checks++;
    if (moved) throw new Error("New main head");
  } };
  const host = simulatedHost(f, { deployApis: async images => {
    moved = true;
    return { images, ready: true, predecessorRetained: true };
  } });
  assert.equal((await runProductionOperation(authority, host, () => () => {}, clock)).state, "deployed");
  assert.equal(checks, 1);
  await assert.rejects(runProductionOperation(authority, host, () => assert.fail("No committed intent"), clock), /New main head/u);
});

test("a restart and a different release cannot bypass an unresolved production commitment", async t => {
  const f = fixture(), root = mkdtempSync(join(tmpdir(), "lash-production-restart-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const authority = { request: f.request, plan: f.plan, key: f.key, recheck: async () => {} };
  const previous = openProductionJournal(root, authority);
  const request = { ...f.request, binding: { ...f.binding, releaseId: "p1-16-1" } };
  const next = { request, key: digest(stableJson(request)) };
  assert.throws(() => openProductionJournal(root, next), /Earlier production release requires reconciliation/u);
  previous("outcome", receipt(f.request, null, "held", "scope-lost"));
  assert.throws(() => openProductionJournal(root, next), /Earlier production release requires reconciliation/u);
});

test("API-only deploy and rollback preserve the exact frontend pair and epoch", async () => {
  const f = fixture();
  f.binding.sources.frontend.commit = pair.fallback.commit;
  f.binding.stagingRun.commit = pair.fallback.commit;
  f.proof.bindingSha256 = digest(stableJson(f.binding));
  f.plan = verifyPreflight(f.proof, f.binding, { now });
  const request = executionRequest(f.binding, f.plan, digest("api-only"), now);
  const authority = { request, plan: f.plan, key: digest(stableJson(request)), recheck: async () => {} };
  const guard = { stageFrontendPair: async () => assert.fail("API-only build"),
    transferAndPromote: async () => assert.fail("API-only transfer"), rollbackOnce: async () => assert.fail("API-only aliases") };
  const run = operations => runProductionOperation(authority, simulatedHost(f, { ...guard, ...operations }), () => () => {}, clock);
  const forward = await run();
  assert.equal(forward.state, "deployed");
  assert.equal(forward.result.epoch, 11);
  assert.deepEqual(forward.result.standby, pair.retainedStandby);
  const recovered = await run({ smoke: async () => ({ state: "known-non-payment-failure" }),
    verifyRollback: async () => ({ compatible: true, productionJournalUnchanged: true, writerStateCertain: true, paymentStateCertain: true,
      completedOperationsReconciled: true, databaseRestore: false, target: pair.fallback }),
    rollbackApis: async () => ({ ...healthy(f, pair.fallback), epoch: 11, apiImages: f.plan.runtime.apiImages }),
  });
  assert.equal(recovered.state, "rolled-back");
  assert.equal(recovered.result.epoch, 11);
  assert.deepEqual(recovered.result.aliases, f.plan.runtime.aliases);
});

test("production service is disabled by default and returns signed outcomes without rerunning a ticket", async t => {
  const f = fixture(), ledger = mkdtempSync(join(tmpdir(), "lash-review-operator-"));
  t.after(() => rmSync(ledger, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const make = (path, body) => new Request(`${PRODUCTION_ORIGIN}/v1/production/${path}`, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    ...(body ? { body: stableJson(body) } : {}),
  });
  assert.equal((await createProductionOperatorService({})(make("executions", f.request))).status, 404);
  assert.throws(() => createProductionOperatorService({ enabled: true, ledger, signingKey: privateKey,
    host: { preflight: async () => f.proof } }), /installation required/u);
  let stages = 0;
  const service = createProductionOperatorService({ enabled: true, ledger, signingKey: privateKey,
    preflightAuthority: async ({ binding }) => ({ binding }), executionAuthority: async ({ request }) => ({ request,
      plan: f.plan, key: f.key, recheck: async () => {} }), verifyToken: async () => {}, now: clock,
    withReleaseLock: async work => work(),
    host: simulatedHost(f, { stageFrontendPair: async () => { stages++; return pair; } }),
  });
  const preflight = await service(make("preflight", f.binding));
  const pem = publicKey.export({ type: "spki", format: "pem" });
  assert.deepEqual(verifyOperatorEnvelope(await preflight.json(), pem, "production-preflight"), f.proof);
  const started = await service(make("executions", f.request));
  assert.equal(verifyOperatorEnvelope(await started.json(), pem, "production-execution").state, "running");
  await new Promise(resolve => setImmediate(resolve));
  const observed = await service(make(`executions/${f.key}`));
  assert.equal(verifyOperatorEnvelope(await observed.json(), pem, "production-execution").state, "deployed");
  await service(make("executions", f.request));
  assert.equal(stages, 1);
});

test("a persisted request without a terminal result fences different releases after service restart", async t => {
  const f = fixture(), ledger = mkdtempSync(join(tmpdir(), "lash-operator-pending-"));
  t.after(() => rmSync(ledger, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const make = (path, body) => new Request(`${PRODUCTION_ORIGIN}/v1/production/${path}`, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer fixture", "content-type": "application/json" },
    ...(body ? { body: stableJson(body) } : {}),
  });
  const install = () => createProductionOperatorService({ enabled: true, ledger, signingKey: privateKey, now: clock,
    preflightAuthority: async ({ binding }) => ({ binding }),
    executionAuthority: async ({ request }) => ({ request, plan: f.plan, key: digest(stableJson(request)) }),
    verifyToken: async () => {},
    host: simulatedHost(f, { preflight: async () => assert.fail("An unresolved execution must fence admission") }),
    withReleaseLock: async () => assert.fail("An unresolved execution must fence mutation"),
  });
  const intent = `${f.key}-intent.json`;
  writeFileSync(join(ledger, intent), stableJson(f.request), { mode: 0o600 });
  const next = { ...f.request, binding: { ...f.binding, releaseId: "p1-16-1" } };
  const service = install(), publicPem = publicKey.export({ type: "spki", format: "pem" });
  assert.equal((await service(make("preflight", next.binding))).status, 409);
  assert.equal((await service(make("executions", next))).status, 409);
  const observed = await service(make(`executions/${f.key}`));
  assert.equal(verifyOperatorEnvelope(await observed.json(), publicPem, "production-execution").state, "held");
  const resubmitted = await service(make("executions", f.request));
  assert.equal(verifyOperatorEnvelope(await resubmitted.json(), publicPem, "production-execution").state, "held");
  assert.deepEqual(readdirSync(ledger), [intent]);
});
