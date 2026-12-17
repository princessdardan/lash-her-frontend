import assert from "node:assert/strict";
import test from "node:test";
import { assertCandidateSourceApproval } from "./artifact-candidate.mjs";
import { candidateTupleArtifact, githubSourceApi, hasQualifiedTuple, sourceContextFromEnvironment,
  sourceHint, verifyReleaseInputs } from "./release-inputs.mjs";
import { sourceFixture } from "./release-inputs.fixture.mjs";
import { hasCandidateSourceApproval, SOURCE_CI_WORKFLOW, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "./source-policy.mjs";

const botId = "7777";
const repo = name => ({ full_name: SOURCE_REPOSITORIES[name], id: Number(SOURCE_REPOSITORY_IDS[name]) });
const revisions = { frontend: "a".repeat(40), course: "b".repeat(40), community: "c".repeat(40) };
const reviewed = { course: "d".repeat(40), community: "e".repeat(40), enrollmentEvent: "e".repeat(40) };
const runPath = `/repos/${SOURCE_REPOSITORIES.frontend}/actions/runs/9001`;
const historyPath = name => `/repos/${SOURCE_REPOSITORIES[name]}/actions/workflows/ci.yml/runs?branch=main&head_sha=${revisions[name]}&per_page=100`;

function notification(source) {
  const repository = repo("frontend");
  if (source === "frontend") return { repository, action: "completed",
    workflow_run: { event: "push", status: "completed", conclusion: "success", path: SOURCE_CI_WORKFLOW,
      head_branch: "main", head_sha: revisions.frontend, repository, head_repository: repository, id: 100, run_attempt: 1 } };
  return { repository, action: "source-ci-passed", sender: { id: Number(botId), type: "Bot" },
    client_payload: { repository: SOURCE_REPOSITORIES[source], sha: revisions[source] } };
}

function fixture(source) {
  const f = sourceFixture({ revisions });
  const event = source === "frontend" ? "workflow_run" : "repository_dispatch";
  const actorId = source === "frontend" ? f.context.actorId : botId;
  Object.assign(f.context, { event, actorId, dispatchBotId: botId, contractRevisionPolicy: "reviewed-bytes",
    phase2ContractRevisions: { ...reviewed }, hint: sourceHint(event, notification(source), botId) });
  delete f.context.revisions;
  Object.assign(f.responses.get(runPath), { event, actor: { id: Number(actorId) }, triggering_actor: { id: Number(actorId) } });
  return f;
}

test("frontend and both API hints resolve the same GitHub source tuple while preserving the reviewed contract baselines", async () => {
  const tuples = [];
  for (const source of ["frontend", "course", "community"]) {
    const f = fixture(source), proof = await verifyReleaseInputs(f.options);
    assert.equal(proof.version, 5);
    assert.deepEqual(proof.phase2ContractRevisions, reviewed);
    assert.deepEqual(Object.fromEntries(Object.entries(proof.sources).map(([name, pin]) => [name, pin.commit])), revisions);
    assert.equal(proof.sourceApproval.mode, "trusted-main-ci");
    assert.ok(!Object.hasOwn(proof.sourceApproval, "operatorGithubUserId"));
    assert.equal(proof.sourceApproval.trigger.source, source);
    assert.deepEqual(assertCandidateSourceApproval(proof, { ...f.context, revisions }), proof.sourceApproval);
    tuples.push(candidateTupleArtifact(proof));
  }
  assert.equal(new Set(tuples).size, 1);
});

test("the manual fallback preserves exact pins and can explicitly opt into reviewed contract bytes", async () => {
  const f = sourceFixture({ revisions });
  assert.equal((await verifyReleaseInputs(f.options)).version, 4);
  f.context.phase2ContractRevisions = { ...reviewed };
  await assert.rejects(verifyReleaseInputs(f.options));
  f.context.contractRevisionPolicy = "reviewed-bytes";
  const proof = await verifyReleaseInputs(f.options);
  assert.equal(proof.version, 5);
  assert.equal(assertCandidateSourceApproval(proof, f.context).mode, "single-operator-dispatch");
  assert.deepEqual(proof.phase2ContractRevisions, reviewed);
});

test("notification parsing refuses disabled, spoofed, fork, PR and malformed events", () => {
  assert.throws(() => sourceContextFromEnvironment({ GITHUB_EVENT_NAME: "repository_dispatch" }), /disabled/u);
  for (const change of [
    value => { value.sender.id = 123; },
    value => { value.sender.type = "User"; },
    value => { value.client_payload.repository = "other/repo"; },
    value => { value.client_payload.extra = "data"; },
    value => { value.client_payload.sha = "0".repeat(40); },
    value => { value.repository.id = 123; },
  ]) {
    const value = notification("course"); change(value);
    assert.throws(() => sourceHint("repository_dispatch", value, botId));
  }
  for (const change of [
    value => { value.workflow_run.event = "pull_request"; },
    value => { value.workflow_run.path = ".github/workflows/lookalike.yml"; },
    value => { value.workflow_run.head_branch = "staging"; },
    value => { value.workflow_run.head_repository = repo("course"); },
    value => { value.workflow_run.conclusion = "failure"; },
  ]) {
    const value = notification("frontend"); change(value);
    assert.throws(() => sourceHint("workflow_run", value, botId));
  }
});

test("GitHub state independently rejects stale hints, spoofed runs and incomplete CI", async () => {
  for (const [source, change] of [
    ["course", f => { f.context.actorId = "123"; }],
    ["community", f => { f.responses.get(runPath).actor.id = 123; }],
    ["course", f => { f.context.hint.sha = "f".repeat(40); }],
    ["frontend", f => { f.context.hint.runAttempt = 2; }],
    ["course", f => { f.responses.get(historyPath("course")).workflow_runs[0].event = "workflow_dispatch"; }],
    ["frontend", f => { f.responses.get(historyPath("community")).workflow_runs[0].head_repository = repo("course"); }],
    ["community", f => { f.responses.get(historyPath("course")).workflow_runs[0].conclusion = "failure"; }],
    ["frontend", f => {
      const receipt = f.responses.get(`/repos/${SOURCE_REPOSITORIES.community}/actions/runs/100/attempts/1/jobs?per_page=100`);
      receipt.jobs.pop(); receipt.total_count--;
    }],
  ]) {
    const f = fixture(source); change(f);
    await assert.rejects(verifyReleaseInputs(f.options));
  }
});

test("a change after the CI inspection or before the final harness check refuses the queued tuple", async () => {
  const f = fixture("course");
  const proof = await verifyReleaseInputs(f.options);
  const headPath = `/repos/${SOURCE_REPOSITORIES.course}/branches/main`;
  const head = f.responses.get(headPath);
  let reads = 0;
  const originalFetch = f.options.fetch;
  await assert.rejects(verifyReleaseInputs({ ...f.options, fetch: (url, init) => {
    if (new URL(url).pathname === headPath && ++reads === 4) head.commit.sha = "f".repeat(40);
    return originalFetch(url, init);
  } }), /tuple changed/u);
  await assert.rejects(verifyReleaseInputs({ ...f.options, context: { ...f.context, revisions } }), /head mismatch/u);
  assert.notEqual(candidateTupleArtifact(proof), candidateTupleArtifact({
    ...proof, sources: { ...proof.sources, course: { commit: head.commit.sha } },
  }));
});

test("dedup requires an unexpired marker from the successful main candidate workflow for this tuple", async () => {
  const f = fixture("course"), proof = await verifyReleaseInputs(f.options);
  const artifact = { name: candidateTupleArtifact(proof), expired: false, workflow_run: {
    id: 9000, head_branch: "main", head_sha: revisions.frontend, repository_id: Number(SOURCE_REPOSITORY_IDS.frontend),
    head_repository_id: Number(SOURCE_REPOSITORY_IDS.frontend),
  } };
  const priorRun = { ...f.responses.get(runPath), id: 9000, status: "completed", conclusion: "success" };
  f.responses.set(runPath.replace("9001", "9000"), priorRun);
  f.responses.set(`/repos/${SOURCE_REPOSITORIES.frontend}/actions/artifacts?name=${artifact.name}&per_page=100`, { total_count: 1, artifacts: [artifact] });
  const check = () => hasQualifiedTuple(proof, githubSourceApi(f.options.token, f.options.fetch));
  assert.equal(await check(), true);
  priorRun.conclusion = "failure";
  assert.equal(await check(), false);
  priorRun.conclusion = "success";
  priorRun.path = SOURCE_CI_WORKFLOW;
  assert.equal(await check(), false);
  priorRun.path = f.responses.get(runPath).path;
  artifact.expired = true;
  assert.equal(await check(), false);
});

test("candidate proof consumers refuse substituted trigger identities, contract baselines and CI attempts", async () => {
  const f = fixture("course"), proof = await verifyReleaseInputs(f.options);
  for (const change of [
    value => { value.sourceApproval.trigger.actorGithubUserId = "123"; },
    value => { value.sourceApproval.trigger.ciAttempt = 2; },
    value => { value.sources.course.ciEvent = "workflow_dispatch"; },
    value => { value.phase2ContractRevisions.course = revisions.course; },
    value => { value.version = 4; },
    value => { value.sourceApproval.operatorGithubUserId = "8996309"; },
  ]) {
    const changed = structuredClone(proof); change(changed);
    assert.throws(() => assertCandidateSourceApproval(changed, { ...f.context, revisions }));
  }
});

test("an automatic candidate binds the coordinator run, attempt, time, repository and commit", async () => {
  const f = fixture("course"), proof = await verifyReleaseInputs(f.options);
  const candidate = { ...proof, buildWorkflow: { repository: SOURCE_REPOSITORIES.frontend, ref: proof.workflowRef,
    commit: proof.workflowSha, runId: proof.sourceApproval.runId, attempt: String(proof.sourceApproval.runAttempt) } };
  assert.equal(hasCandidateSourceApproval(candidate), true);
  for (const field of ["runId", "runAttempt", "verifiedAt"]) {
    const invalid = structuredClone(candidate);
    delete invalid.sourceApproval[field];
    assert.equal(hasCandidateSourceApproval(invalid), false);
  }
  for (const field of ["repository", "commit", "ref", "runId", "attempt"]) {
    const invalid = structuredClone(candidate);
    invalid.buildWorkflow[field] = "mismatch";
    assert.equal(hasCandidateSourceApproval(invalid), false);
  }
  assert.equal(hasCandidateSourceApproval(proof), false);
  assert.equal(hasCandidateSourceApproval(proof, { sourceProof: true }), true);
});
