import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE } from "../../ops/platform/qualification-target-profile.mjs";
import { isGithubId, isRevision, PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL, PRIVATE_FRONTEND_WORKFLOW, PRIVATE_QUALIFICATION_WORKFLOW,
  SOURCE_CI_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, privateSourceTuple } from "../../ops/platform/source-policy.mjs";
import { resolveSignedFrontendCi } from "./automatic-frontend-publisher.mjs";
import { privateQualificationSourceApi, readCanonicalMain, readWorkflowBytes, requireReleaseOwner,
  requireReleaseRepository, resolvePrivatePublisher } from "./release-source-authority.mjs";

const course = SOURCE_REPOSITORIES.course;
const ref = "refs/heads/main";
const services = Object.keys(SOURCE_REPOSITORIES);
const hash = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");
export function assertAutomaticCompletionBinding(candidate, current, operation) {
  assert.ok(["duplicate", "recheck"].includes(operation));
  assert.equal(candidate.sourceApproval.mode, PRIVATE_AUTOMATIC_QUALIFICATION_APPROVAL);
  assert.equal(candidate.sourceApproval.sourceTupleSha256, current.tuple);
  const profile = STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE;
  assert.deepEqual(candidate.qualificationTargetProfile, profile);
  const expected = Object.fromEntries(Object.entries(current.sources).map(([service, proof]) =>
    [service, { ...proof, qualificationTargetProfile: profile }]));
  assert.deepEqual(candidate.sources, expected, "Signed source evidence differs from the current authority");
  assert.equal(candidate.artifacts?.gateway?.buildMode === "reused", current.gatewayReused === true);
  if (operation === "duplicate") {
    assert.notEqual(candidate.qualificationWorkflow.runId, current.qualificationWorkflow.runId);
  } else {
    assert.deepEqual(candidate.qualificationWorkflow, current.qualificationWorkflow);
    assert.deepEqual(candidate.buildWorkflow, current.frontendWorkflow);
  }
}

export function automaticQualificationContext(env, payload) {
  assert.ok(env.PRIVATE_QUALIFICATION_AUTO_ENABLED === "true" && env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT === "github-hosted" && env.GITHUB_REPOSITORY === course &&
    env.GITHUB_REPOSITORY_ID === SOURCE_REPOSITORY_IDS.course && env.GITHUB_REPOSITORY_OWNER_ID === SOURCE_OPERATOR_ID &&
    env.GITHUB_WORKFLOW_REF === `${course}/${PRIVATE_QUALIFICATION_WORKFLOW}@${ref}` &&
    env.GITHUB_RUN_ATTEMPT === "1" && env.GITHUB_REF === ref && env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA &&
    isRevision(env.GITHUB_SHA) && isGithubId(env.GITHUB_RUN_ID));
  requireReleaseRepository(payload.repository, "course");
  const event = env.GITHUB_EVENT_NAME, actorGithubUserId = env.GITHUB_ACTOR_ID;
  let trigger;
  if (event === "workflow_run") {
    assert.equal(actorGithubUserId, SOURCE_OPERATOR_ID);
    assert.equal(env.GITHUB_TRIGGERING_ACTOR, "princessdardan");
    const upstream = payload.workflow_run;
    assert.ok(payload.action === "completed" && upstream?.event === "push" && upstream.path === SOURCE_CI_WORKFLOW &&
      upstream.run_attempt === 1 && upstream.status === "completed" && upstream.conclusion === "success" &&
      upstream.head_sha === env.GITHUB_SHA && upstream.head_branch === "main");
    requireReleaseOwner(upstream.actor);
    for (const repo of [upstream.repository, upstream.head_repository]) requireReleaseRepository(repo, "course");
    trigger = { service: "course", commit: upstream.head_sha, runId: String(upstream.id) };
  } else {
    assert.ok(event === "workflow_dispatch" && env.PRIVATE_QUALIFICATION_HINTS_ENABLED === "true" &&
      isGithubId(env.PRIVATE_QUALIFICATION_HINT_BOT_ID) && actorGithubUserId === env.PRIVATE_QUALIFICATION_HINT_BOT_ID &&
      actorGithubUserId !== SOURCE_OPERATOR_ID && String(payload.sender?.id) === actorGithubUserId &&
      payload.sender.type === "Bot" && payload.sender.login === env.GITHUB_TRIGGERING_ACTOR &&
      [ref, "main"].includes(payload.ref));
    const inputs = payload.inputs;
    assert.ok(inputs && ["frontend", "community"].includes(inputs.hint_source) &&
      ["frontend_revision", "course_revision", "community_revision", "frontend_run"].every(name => !inputs[name]));
    assert.ok(isGithubId(inputs.hint_notification_run) && ["automatic", "owner-redelivery"].includes(inputs.hint_delivery));
    trigger = { service: inputs.hint_source, commit: inputs.hint_revision, runId: inputs.hint_run,
      notificationRunId: inputs.hint_notification_run, delivery: inputs.hint_delivery };
  }
  assert.ok(isRevision(trigger.commit) && isGithubId(trigger.runId));
  return { repository: course, path: PRIVATE_QUALIFICATION_WORKFLOW, ref, commit: env.GITHUB_SHA,
    runId: env.GITHUB_RUN_ID, attempt: "1", event, actorGithubUserId, trigger };
}

export async function verifyExactReleaseRun(api, workflow, service, path, pending = false, historicalGateway = false) {
  if (historicalGateway) assert.ok(service === "frontend" && path === PRIVATE_FRONTEND_WORKFLOW &&
    workflow.event === "workflow_run" && !pending);
  const repository = SOURCE_REPOSITORIES[service];
  const { commit, runId } = workflow;
  assert.ok(workflow.repository === repository && workflow.path === path && workflow.ref === ref && workflow.attempt === "1" &&
    isRevision(commit) && isGithubId(runId));
  const base = "/repos/" + repository;
  const [registered, run, head] = await Promise.all([api(`${base}/actions/workflows/${path.split("/").at(-1)}`),
    api(`${base}/actions/runs/${runId}`), api(`${base}/branches/main`)]);
  assert.ok(Number.isSafeInteger(registered.id) && registered.path === path && registered.state === "active");
  assert.ok(head.name === "main" && (historicalGateway ? head.protected === true : head.commit.sha === commit));
  assert.ok(String(run.id) === runId && run.workflow_id === registered.id && run.path === path && run.head_sha === commit &&
    run.head_branch === "main" && run.event === (workflow.event ?? "workflow_dispatch") && run.run_attempt === 1);
  assert.ok(run.status === (pending ? "in_progress" : "completed") && run.conclusion === (pending ? null : "success"));
  for (const repo of [run.repository, run.head_repository]) requireReleaseRepository(repo, service);
  for (const actor of [run.actor, run.triggering_actor]) {
    if (service === "course" && workflow.event === "workflow_dispatch") {
      assert.ok(String(actor?.id) === workflow.actorGithubUserId && actor.type === "Bot" && actor.login?.endsWith("[bot]"));
    } else requireReleaseOwner(actor);
  }
  return run;
}

export async function verifyFrontendProducer(api, workflow, source, { historicalGateway = false } = {}) {
  const auto = workflow.event === "workflow_run";
  assert.deepEqual(workflow, { repository: SOURCE_REPOSITORIES.frontend, path: PRIVATE_FRONTEND_WORKFLOW,
    ref, commit: workflow.commit, runId: workflow.runId, attempt: "1", ...(auto ? { event: "workflow_run" } : {}) });
  const run = await verifyExactReleaseRun(api, workflow, "frontend", PRIVATE_FRONTEND_WORKFLOW, false, historicalGateway);
  const base = "/repos/" + SOURCE_REPOSITORIES.frontend;
  if (auto) {
    assert.ok(source?.ciEvent === "push" && source.ciAttempt === 1 && source.commit === workflow.commit);
    const upstream = await api(base + "/actions/runs/" + source.ciRunId);
    assert.ok(Number.isFinite(Date.parse(run.created_at)) && Date.parse(run.created_at) >= Date.parse(upstream.updated_at));
  }
  const { jobs, total_count: count } = await api(`${base}/actions/runs/${workflow.runId}/attempts/1/jobs?per_page=10`);
  assert.ok(count === 2 && jobs.length === 2);
  assert.deepEqual(jobs.map(job => job.name).sort(), ["build (frontend-migration)", "build (gateway)"]);
  let gatewayReused = false;
  for (const job of jobs) {
    assert.ok(String(job.run_id) === workflow.runId && job.run_attempt === 1 && job.head_sha === workflow.commit &&
      job.status === "completed" && job.conclusion === "success");
    for (const name of ["Verify the native runtime and enforce HIGH/CRITICAL scan", "Publish and verify the exact frontend index",
      ...(auto ? ["Verify signed frontend main and exact successful CI", "Recheck automatic authority before signing"] : [])]) {
      assertOneSuccessfulStep(job, name);
    }
    const outcome = name => {
      const steps = job.steps.filter(step => step.name === name);
      assert.ok(steps.length === 1 && steps[0].status === "completed");
      return steps[0].conclusion;
    };
    const attested = outcome("Attest the exact frontend index");
    if (auto && !historicalGateway && job.name === "build (gateway)" && attested === "skipped") {
      assertOneSuccessfulStep(job, "Select a previously signed gateway with unchanged inputs");
      assertOneSuccessfulStep(job, "Load the verified historical gateway index");
      assertOneSuccessfulStep(job, "Attest the gateway reuse selection");
      assert.equal(outcome("Build the public source without publishing"), "skipped");
      assert.equal(outcome("Restore the exact tested OCI archive"), "skipped");
      gatewayReused = true;
    } else {
      assert.equal(attested, "success");
      const historical = job.steps.filter(step => step.name === "Load the verified historical gateway index");
      assert.ok(historical.length <= 1 && historical.every(step => step.status === "completed" && step.conclusion === "skipped"));
    }
  }
  return gatewayReused;
}

export function assertOneSuccessfulStep(job, name) {
  const steps = job.steps?.filter(step => step.name === name);
  assert.ok(steps?.length === 1 && steps[0].status === "completed" && steps[0].conclusion === "success");
}

async function selectFrontendProducer(api, commit, source) {
  const base = "/repos/" + SOURCE_REPOSITORIES.frontend;
  for (const event of ["workflow_run", "workflow_dispatch"]) {
    const listing = await api(`${base}/actions/workflows/frontend-release-images.yml/runs?event=${event}&branch=main&head_sha=${commit}&per_page=100`);
    assert.ok(Array.isArray(listing.workflow_runs) && listing.total_count === listing.workflow_runs.length && listing.total_count <= 100);
    const passes = listing.workflow_runs.filter(run => run.status === "completed" && run.conclusion === "success");
    if (!passes.length) {
      if (event === "workflow_run") {
        if (listing.workflow_runs.some(run => run.status !== "completed")) return null;
        assert.ok(listing.workflow_runs.every(run => run.conclusion === "skipped"),
          "Automatic frontend producer failed");
      }
      continue;
    }
    assert.ok(passes.every(run => Number.isSafeInteger(run.id) && run.id > 0) &&
      new Set(passes.map(run => run.id)).size === passes.length);
    // Keep the first completed publisher stable under redelivery or manual refresh.
    const [first] = passes.sort((a, b) => a.id - b.id);
    const selected = { repository: SOURCE_REPOSITORIES.frontend, path: PRIVATE_FRONTEND_WORKFLOW, ref, commit,
      runId: String(first.id), attempt: "1", ...(event === "workflow_run" ? { event } : {}) };
    const gatewayReused = await verifyFrontendProducer(api, selected, source);
    return { workflow: selected, gatewayReused };
  }
  return null;
}

async function verifyNotificationRun(api, trigger) {
  const repository = SOURCE_REPOSITORIES[trigger.service];
  const base = "/repos/" + repository;
  const path = ".github/workflows/notify-private-release.yml";
  assert.ok(isGithubId(trigger.notificationRunId) && ["automatic", "owner-redelivery"].includes(trigger.delivery));
  const [run, registered] = await Promise.all([api(base + "/actions/runs/" + trigger.notificationRunId),
    api(base + "/actions/workflows/notify-private-release.yml")]);
  assert.ok(Number.isSafeInteger(registered.id) && registered.path === path && registered.state === "active" &&
    String(run.id) === trigger.notificationRunId && run.workflow_id === registered.id && run.path === path &&
    run.head_sha === trigger.commit && run.head_branch === "main" && run.run_attempt === 1 &&
    run.event === (trigger.delivery === "automatic" ? "workflow_run" : "workflow_dispatch") &&
    ((run.status === "in_progress" && run.conclusion === null) || (run.status === "completed" && run.conclusion === "success")));
  for (const actor of [run.actor, run.triggering_actor]) requireReleaseOwner(actor);
  for (const repo of [run.repository, run.head_repository]) requireReleaseRepository(repo, trigger.service);
}

export async function resolveAutomaticRelease(api, qualificationWorkflow) {
  const revisions = Object.fromEntries(await Promise.all(services.map(async service =>
    [service, (await readCanonicalMain(api, service)).commit.sha])));
  const { trigger } = qualificationWorkflow;
  if (qualificationWorkflow.commit !== revisions.course || trigger.commit !== revisions[trigger.service]) return null;
  await verifyExactReleaseRun(api, qualificationWorkflow, "course", PRIVATE_QUALIFICATION_WORKFLOW, true);
  // Do not acquire packages or run workloads while a producer is pending. A
  // completed publisher delivers a separate hint, so the last one can converge.
  for (const service of services) {
    const base = "/repos/" + SOURCE_REPOSITORIES[service];
    const listing = await api(`${base}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${revisions[service]}&per_page=2`);
    if (listing.total_count === 0 && listing.workflow_runs?.length === 0) return null;
    assert.ok(listing.total_count === 1 && listing.workflow_runs?.length === 1);
    const [run] = listing.workflow_runs;
    if (run.status !== "completed") return null;
    assert.equal(run.conclusion, "success");
  }
  const [frontend, ...apis] = await Promise.all([resolveSignedFrontendCi(api, revisions.frontend),
    ...["course", "community"].map(service => resolvePrivatePublisher({ api, service, commit: revisions[service] }))]);
  const selection = await selectFrontendProducer(api, revisions.frontend, frontend);
  if (!selection) return null;
  const { workflow: frontendWorkflow, gatewayReused } = selection;
  const producers = { frontend: frontendWorkflow, course: apis[0].workflow, community: apis[1].workflow };
  assert.equal(trigger.runId, producers[trigger.service].runId);
  if (trigger.service !== "course") await verifyNotificationRun(api, trigger);
  const sources = { frontend };
  for (const [index, service] of ["course", "community"].entries()) {
    const head = await readCanonicalMain(api, service);
    assert.equal(head.commit.sha, revisions[service]);
    sources[service] = { repository: `https://github.com/${SOURCE_REPOSITORIES[service]}.git`,
      repositoryId: SOURCE_REPOSITORY_IDS[service], commit: revisions[service], branch: "main",
      branchProtected: head.protected, requiredChecks: "passed", sourceProtection: "signed-owner-merge-and-ci",
      ciRunId: apis[index].workflow.runId, ciAttempt: 1, ciEvent: "push", ciWorkflowSha256: apis[index].ciWorkflowSha256 };
  }
  const [frontendWorkflowBytes, qualificationWorkflowBytes] = await Promise.all([
    readWorkflowBytes(api, "frontend", PRIVATE_FRONTEND_WORKFLOW, revisions.frontend),
    readWorkflowBytes(api, "course", PRIVATE_QUALIFICATION_WORKFLOW, revisions.course),
  ]);
  const current = await Promise.all(services.map(service => readCanonicalMain(api, service)));
  if (current.some((head, index) => head.commit.sha !== revisions[services[index]])) return null;
  return { revisions, sources, frontendWorkflow, qualificationWorkflow, producers, ...(gatewayReused ? { gatewayReused } : {}), tuple: privateSourceTuple(revisions),
    frontendWorkflowSha256: hash(frontendWorkflowBytes), qualificationWorkflowSha256: hash(qualificationWorkflowBytes) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const env = process.env;
    const workflow = automaticQualificationContext(env, JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")));
    const result = await resolveAutomaticRelease(privateQualificationSourceApi(env.PRIVATE_QUALIFICATION_SOURCE_TOKEN), workflow);
    if (result) {
      assert.equal(result.revisions.frontend, env.FRONTEND_AT_CHECKOUT);
      appendFileSync(env.GITHUB_OUTPUT, [
        "ready=true", `frontend_revision=${result.revisions.frontend}`, `community_revision=${result.revisions.community}`,
        `frontend_run=${result.frontendWorkflow.runId}`, `frontend_event=${result.frontendWorkflow.event ?? ""}`,
        `tuple=${result.tuple}`, "",
      ].join("\n"));
    } else {
      appendFileSync(env.GITHUB_OUTPUT, "ready=false\n");
      process.stdout.write("Private inputs pending or superseded\n");
    }
  } catch {
    process.stderr.write("Automatic private source authority refused\n");
    process.exitCode = 1;
  }
}
