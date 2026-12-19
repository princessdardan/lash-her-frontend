import assert from "node:assert/strict";
import test from "node:test";
import { verifyReleaseInputs } from "./release-inputs.mjs";
import { sourceFixture } from "./release-inputs.fixture.mjs";

const historyPath = (f, repo = "lash-her-frontend") => `/repos/princessdardan/${repo}/actions/workflows/ci.yml/runs?branch=main&head_sha=${f.sha}&per_page=100`;

test("manual dispatch accepts unprotected repositories, records actual protection and verifies exact CI", async () => {
  const f = sourceFixture(), proof = await verifyReleaseInputs(f.options);
  assert.equal(Object.keys(proof.sources).length, 3);
  assert.equal(proof.sources.course.commit, f.sha);
  assert.equal(proof.sources.frontend.branchProtected, true);
  assert.equal(proof.sources.course.branchProtected, false);
  assert.equal(proof.sources.community.sourceProtection, "operator-dispatch-and-ci");
  assert.equal(proof.sourceApproval.mode, "single-operator-dispatch");
  assert.equal(proof.sources.frontend.ciAttempt, 1);
  assert.equal(proof.version, 4);
  assert.equal(proof.contractPhase, "p2");
  assert.equal(proof.phase2ContractManifestSha256, f.context.phase2ContractManifestSha256);
});

test("new source proofs require the P2 hash and every API contract revision before provider access", async () => {
  for (const change of [
    context => { delete context.phase2ContractManifestSha256; },
    context => { context.phase2ContractManifestSha256 = `sha256:${"0".repeat(64)}`; },
    context => { delete context.contractPhase; },
    ...["course", "community", "enrollmentEvent"].map(name => context => { context.phase2ContractRevisions[name] = "b".repeat(40); }),
  ]) {
    const f = sourceFixture(); change(f.context);
    await assert.rejects(verifyReleaseInputs(f.options)); assert.equal(f.calls.length, 0);
  }
});

test("non-operator, fork, PR and substituted frontend refuse before provider access", async () => {
  for (const change of [
    (f) => ({ ...f.context, actorId: "123" }),
    (f) => ({ ...f.context, workflowSha: "b".repeat(40) }),
    (f) => ({ ...f.context, workflowRef: "refs/pull/1/merge" }),
    (f) => ({ ...f.context, repositoryId: "123" }),
    (f) => ({ ...f.context, event: "push" }),
  ]) {
    const f = sourceFixture();
    await assert.rejects(verifyReleaseInputs({ ...f.options, context: change(f) }));
    assert.equal(f.calls.length, 0);
  }
});

test("coordinator must be public, current and dispatched by the sole operator", async () => {
  for (const change of [
    (f) => { f.responses.get("/repos/princessdardan/lash-her-frontend").private = true; },
    (f) => { f.responses.get(`/repos/${f.context.repository}/actions/runs/9001`).triggering_actor.id = 123; },
    (f) => { f.responses.get(`/repos/${f.context.repository}/actions/runs/9001`).head_sha = "b".repeat(40); },
    (f) => { f.responses.get(`/repos/${f.context.repository}/actions/runs/9001`).status = "completed"; },
  ]) { const f = sourceFixture(); change(f); await assert.rejects(verifyReleaseInputs(f.options)); }
});

test("branch protection is optional and operator reruns recheck current CI", async () => {
  const f = sourceFixture();
  f.responses.get("/repos/princessdardan/lash-her-frontend/branches/main").protected = false;
  f.context.runAttempt = "2";
  f.responses.get(`/repos/${f.context.repository}/actions/runs/9001`).run_attempt = 2;
  const proof = await verifyReleaseInputs(f.options);
  assert.equal(proof.sourceApproval.runAttempt, 2);
  assert.equal(proof.sources.frontend.branchProtected, false);
  f.responses.get(historyPath(f)).workflow_runs[0].conclusion = "failure";
  await assert.rejects(verifyReleaseInputs(f.options));
});

test("latest CI failure, skipped jobs, missing scans and forged repository/workflow refuse", async () => {
  for (const mutate of [
    (run) => run.conclusion = "failure", (run) => run.status = "in_progress",
    (run) => run.path = ".github/workflows/other.yml", (run) => run.event = "pull_request",
    (run) => run.head_repository.full_name = "outsider/fork", (run) => run.repository.id = 123,
  ]) {
    const f = sourceFixture(); mutate(f.responses.get(historyPath(f)).workflow_runs[0]);
    await assert.rejects(verifyReleaseInputs(f.options));
  }
  for (const mutate of [(jobs) => jobs.jobs[0].conclusion = "skipped", (jobs) => { jobs.jobs.pop(); jobs.total_count--; }]) {
    const f = sourceFixture(); mutate(f.responses.get("/repos/princessdardan/lash-her-frontend/actions/runs/100/attempts/1/jobs?per_page=100"));
    await assert.rejects(verifyReleaseInputs(f.options));
  }
});

test("frontend manual CI still qualifies a manually dispatched coordinator", async () => {
  const f = sourceFixture();
  f.responses.get(historyPath(f)).workflow_runs[0].event = "workflow_dispatch";
  const proof = await verifyReleaseInputs(f.options);
  assert.equal(proof.sourceApproval.mode, "single-operator-dispatch");
  assert.equal(proof.sources.frontend.requiredChecks, "passed");
});

for (const service of ["course", "community"]) {
  const repository = `lash-her-${service}-api`;
  test(`${service} requires the current first-attempt owner push for manual qualification`, async () => {
    for (const mutate of [
      run => { run.event = "workflow_dispatch"; },
      run => { run.name = "different workflow"; },
      run => { run.actor.id = 123; },
      run => { run.triggering_actor.id = 123; },
    ]) {
      const f = sourceFixture();
      mutate(f.responses.get(historyPath(f, repository)).workflow_runs[0]);
      await assert.rejects(verifyReleaseInputs(f.options), new RegExp(`${service} current CI run must pass`, "u"));
    }
    const f = sourceFixture();
    const history = f.responses.get(historyPath(f, repository));
    history.workflow_runs.push({ ...history.workflow_runs[0], run_attempt: 2 });
    history.total_count++;
    await assert.rejects(verifyReleaseInputs(f.options), new RegExp(`${service} current CI run must pass`, "u"));
  });

  test(`${service} refuses altered signed-publisher job names, conclusions and bindings`, async () => {
    for (const mutate of [
      jobs => { jobs.find(job => job.name === "trusted-containers").conclusion = "skipped"; },
      jobs => { jobs.find(job => job.name === "attest-private-platform-images").conclusion = "failure"; },
      jobs => { jobs.find(job => job.name === "private-registry-seed").conclusion = "success"; },
      jobs => { jobs.find(job => job.name === "unprivileged-containers").status = "in_progress"; },
      jobs => { jobs.splice(jobs.findIndex(job => job.name === "attest-private-platform-images"), 1); },
      jobs => { jobs.splice(jobs.findIndex(job => job.name === "private-registry-seed"), 1); },
      jobs => { jobs[jobs.length - 1] = { ...jobs[0] }; },
      jobs => { jobs.push({ ...jobs[0], name: "extra job" }); },
      jobs => { jobs[0].run_id++; },
      jobs => { jobs[0].run_attempt++; },
      jobs => { jobs[0].workflow_name = "Different workflow"; },
      jobs => { jobs[0].head_sha = "b".repeat(40); },
      jobs => { jobs[0].head_branch = "staging"; },
    ]) {
      const f = sourceFixture();
      const listing = f.responses.get(`/repos/princessdardan/${repository}/actions/runs/100/attempts/1/jobs?per_page=100`);
      mutate(listing.jobs);
      listing.total_count = listing.jobs.length;
      await assert.rejects(verifyReleaseInputs(f.options), new RegExp(`${service} required jobs must all pass`, "u"));
    }
  });
}

test("source API failures are sanitized and newer failures cannot hide behind old success", async () => {
  const f = sourceFixture();
  await assert.rejects(verifyReleaseInputs({ ...f.options, fetch: async () => { throw new Error("private fixture token"); } }), { message: "Source CI verification unavailable" });
  const history = f.responses.get(historyPath(f)); history.total_count = 2;
  history.workflow_runs.push({ ...history.workflow_runs[0], run_number: 9, conclusion: "failure" });
  await assert.rejects(verifyReleaseInputs(f.options));
});

test("only main can coordinate a candidate, including for protected staging", async () => {
  const proof = await verifyReleaseInputs(sourceFixture().options);
  for (const source of Object.values(proof.sources)) assert.equal(source.branch, "main");
  for (const branch of ["staging", "codex/rehearsal"]) {
    const f = sourceFixture();
    f.context.branch = branch;
    f.context.workflowRef = `refs/heads/${branch}`;
    await assert.rejects(verifyReleaseInputs(f.options), /Canonical operator-dispatched/);
    assert.equal(f.calls.length, 0);
  }
});
