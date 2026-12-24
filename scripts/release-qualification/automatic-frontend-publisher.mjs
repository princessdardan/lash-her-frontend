import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isGithubId, isRevision, PRIVATE_FRONTEND_WORKFLOW, REQUIRED_SOURCE_JOBS, SOURCE_CI_WORKFLOW,
  SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { privateQualificationSourceApi, privateSourceFailureDiagnostic, readCanonicalMain, readDeployableMain, readWorkflowBytes,
  requireCurrentDeployableRevision, requireReleaseOwner, requireReleaseRepository, verifyReviewedMerge } from "./release-source-authority.mjs";

const repository = SOURCE_REPOSITORIES.frontend;
const base = "/repos/" + repository;
const digest = bytes => "sha256:" + createHash("sha256").update(bytes).digest("hex");

export const resolveSignedFrontendCi = (api, commit, checkpoint) => readSignedFrontendCi(api, commit, false, checkpoint);
export const readHistoricalSignedFrontendCi = (api, commit) => readSignedFrontendCi(api, commit, true);

async function readSignedFrontendCi(api, commit, historical, checkpoint = () => {}) {
  checkpoint("signed-source-head");
  assert.ok(isRevision(commit));
  const head = await readCanonicalMain(api, "frontend");
  if (historical) assert.equal(head.protected, true);
  else await requireCurrentDeployableRevision(api, "frontend", commit, head);
  checkpoint("main-ci-history");
  const [workflow, history] = await Promise.all([
    api(base + "/actions/workflows/ci.yml"),
    api(base + `/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=2`),
  ]);
  assert.ok(isGithubId(String(workflow.id)) && workflow.path === SOURCE_CI_WORKFLOW && workflow.state === "active");
  assert.ok(history.total_count === 1 && history.workflow_runs?.length === 1, "Unique frontend main push required");
  const id = String(history.workflow_runs[0].id);
  assert.ok(isGithubId(id));
  checkpoint("main-ci-evidence");
  const [run, listing, workflowBytes] = await Promise.all([
    api(base + "/actions/runs/" + id),
    api(base + `/actions/runs/${id}/attempts/1/jobs?per_page=100`),
    readWorkflowBytes(api, "frontend", SOURCE_CI_WORKFLOW, commit),
  ]);
  assert.ok(String(run.id) === id && run.workflow_id === workflow.id && run.path === SOURCE_CI_WORKFLOW &&
    run.name === "CI" && run.event === "push" && run.run_attempt === 1 && run.status === "completed" &&
    run.conclusion === "success" && run.head_sha === commit && run.head_branch === "main");
  for (const actor of [run.actor, run.triggering_actor]) requireReleaseOwner(actor);
  for (const repo of [run.repository, run.head_repository]) requireReleaseRepository(repo, "frontend");
  const expected = REQUIRED_SOURCE_JOBS.frontend;
  assert.ok(listing.total_count === expected.length && listing.jobs?.length === expected.length);
  assert.deepEqual(listing.jobs.map(job => job.name).sort(), [...expected].sort());
  assert.ok(listing.jobs.every(job => String(job.run_id) === id && job.run_attempt === 1 &&
    job.workflow_name === "CI" && job.head_sha === commit && job.head_branch === "main" &&
    job.status === "completed" && job.conclusion === "success"));
  checkpoint("reviewed-merge");
  await verifyReviewedMerge({ api, service: "frontend", commit, workflowId: String(workflow.id), run });
  checkpoint("signed-source-recheck");
  const latest = await readCanonicalMain(api, "frontend");
  assert.equal(latest.protected, head.protected);
  if (historical) assert.equal(latest.commit.sha, head.commit.sha);
  else if (latest.commit.sha !== head.commit.sha) await requireCurrentDeployableRevision(api, "frontend", commit, latest);
  return { repository: `https://github.com/${repository}.git`, repositoryId: SOURCE_REPOSITORY_IDS.frontend,
    commit, branch: "main", branchProtected: head.protected, requiredChecks: "passed",
    sourceProtection: "signed-owner-merge-and-ci", ciRunId: id, ciAttempt: 1, ciEvent: "push",
    ciWorkflowSha256: digest(workflowBytes), ciUrl: `https://github.com/${repository}/actions/runs/${id}` };
}

export async function verifyAutomaticFrontendPublisher({ api, environment, payload, checkpoint = () => {} }) {
  checkpoint("publisher-context");
  const env = environment;
  assert.ok(env.FRONTEND_RELEASE_AUTO_ENABLED === "true" && env.GITHUB_ACTIONS === "true" &&
    env.RUNNER_ENVIRONMENT === "github-hosted" && env.GITHUB_EVENT_NAME === "workflow_run" &&
    env.GITHUB_REF === "refs/heads/main" && env.GITHUB_REPOSITORY === repository &&
    env.GITHUB_REPOSITORY_ID === SOURCE_REPOSITORY_IDS.frontend && env.GITHUB_REPOSITORY_OWNER_ID === SOURCE_OPERATOR_ID &&
    env.GITHUB_WORKFLOW_REF === `${repository}/${PRIVATE_FRONTEND_WORKFLOW}@refs/heads/main` &&
    env.GITHUB_WORKFLOW_SHA === env.GITHUB_SHA && env.GITHUB_ACTOR_ID === SOURCE_OPERATOR_ID &&
    env.GITHUB_TRIGGERING_ACTOR === "princessdardan" && env.GITHUB_RUN_ATTEMPT === "1" && isGithubId(env.GITHUB_RUN_ID));
  checkpoint("upstream-ci-event");
  requireReleaseRepository(payload.repository, "frontend");
  const upstream = payload.workflow_run;
  assert.ok(payload.action === "completed" && upstream?.event === "push" && upstream.path === SOURCE_CI_WORKFLOW &&
    upstream.run_attempt === 1 && upstream.status === "completed" && upstream.conclusion === "success" &&
    isRevision(upstream.head_sha) && upstream.head_branch === "main");
  for (const repo of [upstream.repository, upstream.head_repository]) requireReleaseRepository(repo, "frontend");
  requireReleaseOwner(upstream.actor);
  checkpoint("deployable-source");
  const selected = upstream.head_sha;
  if (selected !== env.GITHUB_SHA || env.ALLOW_DOCUMENTATION_DEFERRAL === "true") {
    const current = await readDeployableMain(api, "frontend");
    if (env.ALLOW_DOCUMENTATION_DEFERRAL === "true" && current.documentation.includes(selected)) return null;
    assert.equal(current.revision, selected);
    assert.ok(env.GITHUB_SHA === selected || current.documentation.includes(env.GITHUB_SHA));
  }
  const proof = await resolveSignedFrontendCi(api, selected, checkpoint);
  checkpoint("publisher-run");
  assert.equal(String(upstream.id), proof.ciRunId);
  const [registered, active] = await Promise.all([
    api(base + "/actions/workflows/frontend-release-images.yml"),
    api(base + "/actions/runs/" + env.GITHUB_RUN_ID),
  ]);
  assert.ok(registered.path === PRIVATE_FRONTEND_WORKFLOW && registered.state === "active" &&
    active.workflow_id === registered.id && String(active.id) === env.GITHUB_RUN_ID &&
    active.path === PRIVATE_FRONTEND_WORKFLOW && active.event === "workflow_run" &&
    active.head_sha === env.GITHUB_SHA && active.head_branch === "main" && active.status === "in_progress" &&
    active.conclusion === null && active.run_attempt === 1);
  for (const actor of [active.actor, active.triggering_actor]) requireReleaseOwner(actor);
  for (const repo of [active.repository, active.head_repository]) requireReleaseRepository(repo, "frontend");
  checkpoint("publisher-source-recheck");
  await requireCurrentDeployableRevision(api, "frontend", selected);
  return proof;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let stage = "event-payload";
  try {
    const proof = await verifyAutomaticFrontendPublisher({ api: privateQualificationSourceApi(process.env.GH_TOKEN),
      environment: process.env, payload: JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")),
      checkpoint: value => { stage = value; } });
    stage = "authority-output";
    if (process.env.ALLOW_DOCUMENTATION_DEFERRAL === "true") {
      if (proof) appendFileSync(process.env.GITHUB_OUTPUT, `revision=${proof.commit}\n`);
      else console.log("Documentation-only source has no image publication.");
    } else assert.ok(proof);

  } catch (error) {
    process.stderr.write(`Automatic frontend publication authority refused at ${stage} (${privateSourceFailureDiagnostic(error)})\n`);
    process.exitCode = 1;
  }
}
