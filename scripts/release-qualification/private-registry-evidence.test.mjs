import assert from "node:assert/strict";
import test from "node:test";
import { ARTIFACT_COMPONENTS, artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { privateBundleLayer, privateQualificationSourceApi, readPublishedPrivateComponent, resolvePrivatePublisher } from "./private-registry-evidence.mjs";
import { REQUIRED_SOURCE_JOBS, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, privateSourceTuple } from "../../ops/platform/source-policy.mjs";

import { selectNotificationSource } from "../deployable-revision.mjs";
import { verifyAutomaticFrontendPublisher } from "./automatic-frontend-publisher.mjs";
import { automaticQualificationContext, resolveAutomaticRelease } from "./automatic-private-release.mjs";
import { verifyCompletedPrivateQualification } from "./private-candidate-qualification.mjs";

const commit = "a".repeat(40), runId = "123", owner = { login: "princessdardan", id: 8996309 };
const bytes = value => Buffer.from(JSON.stringify(value));
const base = "b".repeat(40), head = "c".repeat(40), branch = "codex/reviewed";
const mergedAt = "2026-12-18T10:00:00Z", testedAt = "2026-12-18T09:55:00Z";

function publicationFixture(service) {
  const name = SOURCE_REPOSITORIES[service], root = `/repos/${name}`;
  const repo = { full_name: name, id: Number(SOURCE_REPOSITORY_IDS[service]), private: true };
  const run = { id: Number(runId), workflow_id: 552, path: ".github/workflows/ci.yml", name: "CI", event: "push",
    run_attempt: 1, head_branch: "main", head_sha: commit, status: "completed", conclusion: "success", actor: owner,
    triggering_actor: owner, repository: repo, head_repository: structuredClone(repo), created_at: "2026-12-18T10:00:02Z" };
  const trusted = ["Publish the tested images to the verified private registry", "Publish and verify the private PostgreSQL 18 schema baseline"];
  for (const kind of ["api", "migration", ...(service === "community" ? ["worker"] : [])]) {
    trusted.push(`Retain raw ${kind} native-runtime scan`, `Verify installed ${kind} backport and enforce HIGH/CRITICAL scan`);
  }
  const job = (name, steps = [], conclusion = "success") => ({ name, status: "completed", conclusion,
    run_id: Number(runId), run_attempt: 1, workflow_name: "CI", head_branch: "main", head_sha: commit,
    steps: steps.map(name => ({ name, status: "completed", conclusion: "success" })) });
  const jobs = [job("quality"), job("postgres"), job("containers"), job("trusted-containers", trusted),
    job("attest-private-platform-images", ["Sign and verify both published private indexes"]),
    job("private-registry-seed", [], "skipped"), job("unprivileged-containers", [], "skipped")];
  const listing = { total_count: jobs.length, jobs };
  const history = { total_count: 1, workflow_runs: [{ id: Number(runId) }] };
  const workflow = Buffer.from("name: CI\n");
  const ref = { name: "main", commit: { sha: commit } };
  const pull = { number: 12, merged: true, draft: false, state: "closed", merged_by: owner, merged_at: mergedAt, closed_at: mergedAt,
    merge_commit_sha: commit, base: { ref: "main", sha: base, repo }, head: { ref: branch, sha: head, repo } };
  const object = { sha: commit, committer: { login: "web-flow", id: 19864447 }, parents: [{ sha: base }, { sha: head }],
    commit: { committer: { name: "GitHub", email: "noreply@github.com" }, verification: { verified: true, reason: "valid",
      signature: "-----BEGIN PGP SIGNATURE-----\nSynthetic", payload: "synthetic commit", verified_at: mergedAt } } };
  const tested = { ...run, id: 101, run_number: 20, event: "pull_request", head_sha: head, head_branch: branch, created_at: testedAt };
  const testedJobs = ["quality", "postgres", "containers"].map(name => ({ ...job(name), run_id: 101, head_sha: head, completed_at: testedAt }));
  const routes = {
    [`${root}/branches/main`]: ref,
    [`${root}/actions/workflows/ci.yml`]: { id: 552, path: ".github/workflows/ci.yml", state: "active" },
    [`${root}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=2`]: history,
    [`${root}/actions/runs/${runId}`]: run,
    [`${root}/actions/runs/${runId}/attempts/1/jobs?per_page=100`]: listing,
    [`${root}/commits/${commit}`]: object,
    [`${root}/commits/${commit}/pulls?per_page=100`]: [structuredClone(pull)],
    [`${root}/pulls/12`]: pull,
    [`${root}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`]: { total_count: 1, workflow_runs: [tested] },
    [`${root}/actions/runs/101/attempts/1/jobs?per_page=100`]: { total_count: testedJobs.length, jobs: testedJobs },
    [`${root}/contents/.github/workflows/ci.yml?ref=${commit}`]: { path: ".github/workflows/ci.yml", type: "file",
      encoding: "base64", size: workflow.length, content: workflow.toString("base64") },
  };
  const resolve = () => resolvePrivatePublisher({ service, commit, api: async path => {
    assert.ok(Object.hasOwn(routes, path));
    return structuredClone(routes[path]);
  } });
  return { resolve, routes, ref, history, run, listing, workflow, object, pull, tested, testedJobs };
}

for (const service of ["course", "community"]) {
  test(`discovers the completed ${service} publisher and only allows the two expected skipped jobs`, async () => {
    const f = publicationFixture(service);
    assert.deepEqual(await f.resolve(), { workflow: { repository: SOURCE_REPOSITORIES[service], path: ".github/workflows/ci.yml",
      ref: "refs/heads/main", commit, runId, attempt: "1" }, ciWorkflowSha256: artifactHash(f.workflow) });
  });
}

test("preserves the exact merge SHA across the real API version split without downgrading other reads", async () => {
  for (const service of ["course", "community"]) {
    const {routes} = publicationFixture(service);
    const root = `/repos/${SOURCE_REPOSITORIES[service]}`;
    const legacy = new Set([`${root}/commits/${commit}/pulls?per_page=100`, `${root}/pulls/12`]);
    const visited = new Set();
    const api = privateQualificationSourceApi("synthetic", (input, options) => {
      const url = new URL(input), path = url.pathname + url.search;
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(options.redirect, "error");
      const version = options.headers["x-github-api-version"];
      assert.equal(version, legacy.has(path) ? "2022-11-28" : "2026-03-10");
      if (legacy.has(path)) visited.add(path);
      const response = structuredClone(routes[path]) ?? {};
      if (version === "2026-03-10") {
        for (const value of Array.isArray(response) ? response : [response]) delete value.merge_commit_sha;
      }
      return Response.json(response);
    });
    assert.equal((await resolvePrivatePublisher({ service, commit, api })).workflow.commit, commit);
    assert.deepEqual(visited, legacy);
    await api(`${root}/pulls/12/files?per_page=100`);
    await api(`${root}/pulls/12?per_page=100`);
    legacy.add(`/repos/${SOURCE_REPOSITORIES.frontend}/pulls/12`);
    await api(`/repos/${SOURCE_REPOSITORIES.frontend}/pulls/12`);
    routes[`${root}/pulls/12`].merge_commit_sha = base;
    await assert.rejects(resolvePrivatePublisher({service,commit,api}));
  }
});

test("refuses a duplicate, incomplete, stale, forked, rerun, skipped, unsigned or wrong-actor publication", async () => {
  for (const mutate of [
    f => { f.history.total_count = 2; }, f => { f.ref.commit.sha = "b".repeat(40); },
    f => { f.run.event = "workflow_dispatch"; }, f => { f.run.run_attempt = 2; },
    f => { f.run.triggering_actor = { login: owner.login, id: 5 }; },
    f => { f.run.head_repository.private = false; }, f => { f.run.workflow_id = 553; },
    f => { f.listing.jobs[0].run_attempt = 2; }, f => { f.listing.jobs[1].conclusion = "skipped"; },
    f => { f.listing.jobs.push(structuredClone(f.listing.jobs[1])); f.listing.total_count++; },
    f => { f.listing.jobs.find(job => job.name === "trusted-containers").steps[0].conclusion = "skipped"; },
    f => { f.listing.jobs.find(job => job.name === "trusted-containers").steps.pop(); },
    f => { f.listing.jobs.find(job => job.name === "attest-private-platform-images").steps = []; },
    f => { f.listing.jobs.find(job => job.name === "containers").conclusion = "skipped"; },
  ]) {
    const f = publicationFixture("community"); mutate(f); await assert.rejects(f.resolve());
  }
});

test("refuses a successful publisher when the merge signature, owner or exact PR checks disagree", async () => {
  for (const mutate of [
    f => { f.object.committer.id = 123; }, f => { f.object.commit.verification.verified = false; },
    f => { f.object.parents.pop(); }, f => { f.pull.merged_by = { login: "other", id: 99 }; },
    f => { f.pull.base.sha = "e".repeat(40); }, f => { f.run.created_at = "2026-12-18T12:00:00Z"; },
    f => { f.tested.conclusion = "failure"; }, f => { f.tested.run_attempt = 2; },
    f => { f.testedJobs[0].completed_at = "2026-12-18T10:00:01Z"; },
  ]) {
    const f = publicationFixture("community"); mutate(f); await assert.rejects(f.resolve());
  }
});

function ociFixture() {
  const index = bytes({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json" });
  const digest = artifactHash(index);
  const bundle = bytes({ example: "Untrusted fixture" });
  const layer = { mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json", digest: artifactHash(bundle),
    size: bundle.length, annotations: { "org.opencontainers.image.title": "runtime.sigstore.json" } };
  const descriptor = { schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json",
    artifactType: "application/vnd.lashher.private-provenance.v1+json", annotations: { "io.lash-her.provenance.subject": digest },
    config: { mediaType: "application/vnd.oci.empty.v1+json", digest: artifactHash(Buffer.from("{}")), size: 2 }, layers: [layer] };
  return { index, digest, descriptor, layer, bundle };
}

test("accepts only the original bounded bundle blob descriptor for the component and signed subject", () => {
  const f = ociFixture();
  assert.deepEqual(privateBundleLayer(bytes(f.descriptor), artifactHash(bytes(f.descriptor)), f.digest, "runtime"), f.layer);
  f.descriptor.config.data = "e30="; // ORAS 1.5.0 inlines the canonical empty OCI configuration.
  assert.deepEqual(privateBundleLayer(bytes(f.descriptor), artifactHash(bytes(f.descriptor)), f.digest, "runtime"), f.layer);
  for (const mutate of [x => { x.descriptor.layers.push(x.layer); }, x => { x.layer.size = 1_000_000; },
    x => { x.descriptor.config.size = 4; }, x => { x.layer.annotations["org.opencontainers.image.title"] = "migration.sigstore.json"; },
    x => { x.descriptor.config.data = "W10="; }, x => { x.descriptor.config.urls = ["https://example.com"]; },
    x => { x.layer.urls = ["https://example.com"]; },
    x => { x.descriptor.annotations["io.lash-her.provenance.subject"] = x.layer.digest; }]) {
    const x = ociFixture(); mutate(x);
    assert.throws(() => privateBundleLayer(bytes(x.descriptor), artifactHash(bytes(x.descriptor)), x.digest, "runtime"));
  }
  assert.throws(() => privateBundleLayer(bytes(f.descriptor), f.digest, f.digest, "runtime"));
});

test("does not fetch builder evidence after public metadata, an anonymous registry response or an invalid signature", async () => {
  const f = ociFixture(), authority = await publicationFixture("course").resolve();
  for (const testCase of ["public", "unlinked-invalid-signature", "foreign-package", "anonymous", "invalid-signature"]) {
    const visited = [];
    await assert.rejects(readPublishedPrivateComponent({ component: ARTIFACT_COMPONENTS.find(c => c.key === "courseRuntime"), authority,
      packageMetadata: async name => ({ name, package_type: "container", visibility: testCase === "public" ? "public" : "private", owner,
        ...(testCase === "unlinked-invalid-signature" ? {} : { repository: { full_name: SOURCE_REPOSITORIES.course,
          id: Number(testCase === "foreign-package" ? SOURCE_REPOSITORY_IDS.community : SOURCE_REPOSITORY_IDS.course), private: true } }) }),
      run: (program, [action, ...args]) => {
        visited.push(program);
        assert.equal(program, "oras");
        const descriptorDigest = artifactHash(bytes(f.descriptor));
        if (action === "resolve") return Buffer.from(args[0].includes(":bundle-") ? descriptorDigest : f.digest);
        if (action === "manifest") return args.at(-1).endsWith(descriptorDigest) ? bytes(f.descriptor) : f.index;
        if (action === "blob") return f.bundle;
        throw new Error("Unexpected registry action");
      }, request: async (url, opts) => {
        assert.equal(new URL(url).origin, "https://ghcr.io");
        if (new URL(url).pathname === "/token") {
          assert.equal(opts.headers, undefined);
          return Response.json({ token: "anonymous" });
        }
        assert.equal(opts.headers.authorization, "Bearer anonymous");
        return new Response(null, { status: testCase === "anonymous" ? 200 : 403 });
      } }));
    assert.deepEqual(visited, ["public", "foreign-package"].includes(testCase) ? [] : Array(5).fill("oras"));
  }
});

function automaticFixture() {
  const rev = { frontend: "d".repeat(40), course: commit, community: commit };
  const repository = Object.fromEntries(Object.entries(SOURCE_REPOSITORIES).map(([service, full_name]) =>
    [service, { full_name, id: Number(SOURCE_REPOSITORY_IDS[service]), private: service !== "frontend" }]));
  const routes = Object.assign({}, publicationFixture("course").routes, publicationFixture("community").routes);
  for (const [service, repo] of Object.entries(repository)) {
    const root = "/repos/" + repo.full_name;
    routes[root] = { ...repo, default_branch: "main", owner };
    routes[root + "/branches/main"] = { name: "main", commit: { sha: rev[service] }, protected: false };
    if (service !== "frontend") {
      Object.assign(routes[root + `/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=2`].workflow_runs[0],
        { status: "completed", conclusion: "success" });
    }
  }
  const frontendRoot = "/repos/" + repository.frontend.full_name;
  const courseRoot = "/repos/" + repository.course.full_name;
  const prRoot = frontendRoot + "/pulls/12";
  const ci = "/.github/workflows/ci.yml";
  const published = ".github/workflows/frontend-release-images.yml";
  const qualify = ".github/workflows/private-release-qualification.yml";
  const record = (path, blob) => ({ path, type: "file", encoding: "base64",
    size: Buffer.byteLength(blob), content: Buffer.from(blob).toString("base64") });
  const f = publicationFixture("course");
  const mainRun = { ...f.run, repository: repository.frontend, head_repository: repository.frontend,
    id: 351, head_sha: rev.frontend, updated_at: "2026-12-18T10:15:00Z" };
  const pr = { ...f.pull, merge_commit_sha: rev.frontend,
    base: { ...f.pull.base, repo: repository.frontend }, head: { ...f.pull.head, repo: repository.frontend } };
  const prRun = { ...f.tested, repository: repository.frontend, head_repository: repository.frontend };
  const mainJobs = REQUIRED_SOURCE_JOBS.frontend.map(name => ({ ...f.listing.jobs[0], name, run_id: 351, head_sha: rev.frontend }));
  const prJobs = mainJobs.map(job => ({ ...job, run_id: prRun.id, head_sha: head, completed_at: testedAt,
    conclusion: ["gateway-and-platform", "frontend-operator-migrations"].includes(job.name) ? "skipped" : "success" }));
  const producer = { ...mainRun, id: 352, workflow_id: 553, path: published, event: "workflow_run",
    created_at: "2026-12-18T10:16:00Z" };
  const producerJobs = ["build (gateway)", "build (frontend-migration)"].map(name => ({
    ...mainJobs[0], name, run_id: 352, steps: ["Verify the native runtime and enforce HIGH/CRITICAL scan",
      "Publish and verify the exact frontend index", "Attest the exact frontend index", "Verify signed frontend main and exact successful CI",
      "Recheck automatic authority before signing"].map(name => ({name, status: "completed", conclusion: "success"})),
  }));
  Object.assign(routes, {
    [frontendRoot + "/actions/workflows/ci.yml"]: { id: 552, path: ci.slice(1), state: "active" },
    [frontendRoot + "/actions/workflows/frontend-release-images.yml"]: { id: 553, path: published, state: "active" },
    [frontendRoot + `/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${rev.frontend}&per_page=2`]:
      { total_count: 1, workflow_runs: [mainRun] },
    [frontendRoot + "/actions/runs/351"]: mainRun,
    [frontendRoot + "/actions/runs/351/attempts/1/jobs?per_page=100"]: {total_count: mainJobs.length, jobs: mainJobs},
    [frontendRoot + `/commits/${rev.frontend}`]: { ...f.object, sha: rev.frontend },
    [frontendRoot + `/commits/${rev.frontend}/pulls?per_page=100`]: [pr],
    [prRoot]: pr,
    [prRoot + "/files?per_page=100"]: [{status: "modified", filename: "API-INTEGRATION-EXECUTION.md"}],
    [frontendRoot + `/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${head}&per_page=100`]:
      {total_count: 1, workflow_runs: [prRun]},
    [frontendRoot + `/actions/runs/${prRun.id}/attempts/1/jobs?per_page=100`]: {total_count: prJobs.length, jobs: prJobs},
    [frontendRoot + `/actions/workflows/frontend-release-images.yml/runs?event=workflow_run&branch=main&head_sha=${rev.frontend}&per_page=100`]:
      {total_count: 1, workflow_runs: [producer]},
    [frontendRoot + `/actions/workflows/frontend-release-images.yml/runs?event=workflow_dispatch&branch=main&head_sha=${rev.frontend}&per_page=100`]:
      {total_count: 0, workflow_runs: []},
    [frontendRoot + "/actions/runs/352"]: producer,
    [frontendRoot + "/actions/runs/352/attempts/1/jobs?per_page=10"]: {total_count: 2, jobs: producerJobs},
    [frontendRoot + "/contents" + ci + "?ref=" + rev.frontend]: record(ci.slice(1), "ci"),
    [frontendRoot + "/contents/" + published + "?ref=" + rev.frontend]: record(published, "images"),
    [courseRoot + "/contents/" + qualify + "?ref=" + rev.course]: record(qualify, "qualifier"),
    [courseRoot + "/actions/workflows/private-release-qualification.yml"]: {id: 560, path: qualify, state: "active"},
  });
  const bot = {login: "exact-course-dispatch[bot]", id: 90000, type: "Bot"};
  function hint(service, id = "990", delivery = "automatic") {
    const local = service === "course";
    const event = local ? "workflow_run" : "workflow_dispatch";
    const notificationRun = Number(id) + 500;
    if (!local) {
      const repo = repository[service];
      const root = "/repos/" + repo.full_name;
      const path = ".github/workflows/notify-private-release.yml";
      routes[root + "/actions/workflows/notify-private-release.yml"] = {id: 3, path, state: "active"};
      routes[root + "/actions/runs/" + notificationRun] = {id: notificationRun, workflow_id: 3, path,
        event: delivery === "automatic" ? "workflow_run" : "workflow_dispatch", head_sha: rev[service], head_branch: "main",
        run_attempt: 1, status: "in_progress", conclusion: null, actor: owner, triggering_actor: owner,
        repository: repo, head_repository: repo};
    }
    const actor = local ? owner : bot;
    const env = { PRIVATE_QUALIFICATION_AUTO_ENABLED: "true", PRIVATE_QUALIFICATION_HINTS_ENABLED: "true",
      PRIVATE_QUALIFICATION_HINT_BOT_ID: String(bot.id), GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted",
      GITHUB_REPOSITORY: repository.course.full_name, GITHUB_REPOSITORY_ID: String(repository.course.id),
      GITHUB_REPOSITORY_OWNER_ID: String(owner.id), GITHUB_REF: "refs/heads/main", GITHUB_EVENT_NAME: event,
      GITHUB_WORKFLOW_REF: `${repository.course.full_name}/${qualify}@refs/heads/main`, GITHUB_SHA: rev.course,
      GITHUB_WORKFLOW_SHA: rev.course, GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: id, GITHUB_ACTOR_ID: String(actor.id),
      GITHUB_TRIGGERING_ACTOR: actor.login };
    const payload = { repository: repository.course, sender: actor, ref: "refs/heads/main",
      ...(local ? { action: "completed", workflow_run: routes[courseRoot + "/actions/runs/123"] } : {
        inputs: { hint_source: service, hint_revision: rev[service], hint_run: service === "frontend" ? "352" : "123",
          hint_notification_run: String(notificationRun), hint_delivery: delivery },
      }) };
    routes[courseRoot + "/actions/runs/" + id] = { ...f.run, id: Number(id), path: qualify, workflow_id: 560, event,
      status: "in_progress", conclusion: null, actor, triggering_actor: actor };
    return { env, payload };
  }
  const api = async path => {
    assert.ok(Object.hasOwn(routes, path), path);
    return structuredClone(routes[path]);
  };
  return { api, hint, routes, rev, pr, prJobs, prRoot, producer, producerJobs, mainRun, frontendRoot, courseRoot };
}

test("all three distinct deliveries and redelivery converge on one signed-source tuple identity", async () => {
  const f = automaticFixture();
  const results = [];
  for (const [index, service] of ["course", "frontend", "community", "community"].entries()) {
    const delivery = index === 3 ? "owner-redelivery" : "automatic";
    const {env, payload} = f.hint(service, String(990 + index), delivery);
    const result = await resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload));
    assert.deepEqual(result.revisions, f.rev);
    assert.equal(result.sources.frontend.sourceProtection, "signed-owner-merge-and-ci");
    assert.equal(result.qualificationWorkflow.trigger.service, service);
    if (service !== "course") assert.equal(result.qualificationWorkflow.trigger.delivery, delivery);
    assert.equal(result.frontendWorkflow.event, "workflow_run");
    results.push(result.tuple);
  }
  assert.equal(new Set(results).size, 1);
  assert.notEqual(privateSourceTuple({ ...f.rev, community: base }), results[0]);
});

test("refuses wrong actor, rerun, mixed dispatch, wrong hint, failed or partial producer and unreviewed frontend", async () => {
  const f = automaticFixture();
  const {env, payload} = f.hint("frontend");
  for (const overrides of [{GITHUB_ACTOR_ID: "999"}, {GITHUB_RUN_ATTEMPT: "2"}, {PRIVATE_QUALIFICATION_HINTS_ENABLED: ""},
    {GITHUB_WORKFLOW_SHA: base}, {GITHUB_REF: "refs/heads/staging"}]) {
    assert.throws(() => automaticQualificationContext({...env, ...overrides}, payload));
  }
  assert.throws(() => automaticQualificationContext(env, {...payload, inputs: {...payload.inputs, frontend_run: "352"}}));
  const resolve = () => resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload));
  payload.inputs.hint_run = "1";
  await assert.rejects(resolve());
  payload.inputs.hint_run = "352";
  payload.inputs.hint_delivery = "owner-redelivery";
  await assert.rejects(resolve());
  payload.inputs.hint_delivery = "automatic";
  const step = f.producerJobs[0].steps.pop();
  await assert.rejects(resolve());
  f.producerJobs[0].steps.push(step);
  f.producer.conclusion = "failure";
  await assert.rejects(resolve());
  f.producer.status = "in_progress";
  assert.equal(await resolve(), null);
  f.producer.status = "completed";
  f.producer.conclusion = "success";
  f.pr.merged_by = {login: owner.login, id: 99};
  await assert.rejects(resolve());
});

test("late source completion, stale hints and superseding main are distinguished from a qualifying tuple", async () => {
  const f = automaticFixture();
  const {env, payload} = f.hint("course");
  const workflow = automaticQualificationContext(env, payload);
  const pending = f.routes[f.courseRoot + `/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=2`].workflow_runs[0];
  pending.status = "queued";
  assert.equal(await resolveAutomaticRelease(f.api, workflow), null);
  pending.status = "completed";
  assert.ok(await resolveAutomaticRelease(f.api, workflow));
  const latest = f.routes[f.courseRoot + "/branches/main"];
  const api = async path => {
    const response = await f.api(path);
    if (path.includes("/contents/.github/workflows/private-release-qualification.yml")) latest.commit.sha = base;
    return response;
  };
  assert.equal(await resolveAutomaticRelease(api, workflow), null);
  const {env: later, payload: stale} = f.hint("community", "995");
  assert.equal(await resolveAutomaticRelease(f.api, automaticQualificationContext(later, stale)), null);
});

test("frontend PR scope preserves legitimate skipped application jobs and rejects broader changes", async () => {
  const f = automaticFixture();
  f.pr.changed_files = 1;
  for (const job of f.prJobs.filter(job => job.name === "build" || job.name.startsWith("browser ("))) job.conclusion = "skipped";
  const {env, payload} = f.hint("community");
  assert.ok(await resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload)));
  f.routes[f.prRoot + "/files?per_page=100"][0].filename = "src/app/layout.tsx";
  await assert.rejects(resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload)));
});


test("release proof accepts the scoped rollback PR and still requires all eleven successful main checks", async () => {
  const f = automaticFixture();
  const files = [
    "ops/platform/phase2-harness-profile.mjs",
    "ops/platform/published-recovery-harness.mjs",
    "scripts/release-qualification/run-private-qualification.mjs",
    "scripts/release-qualification/rollback-recovery.test.mjs",
  ].map(filename => ({ status: "modified", filename }));
  f.pr.changed_files = files.length;
  f.routes[f.prRoot + "/files?per_page=100"] = files;
  const { env, payload } = f.hint("community");
  const verify = () => resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload));
  assert.ok(await verify());

  const main = f.routes[f.frontendRoot + "/actions/runs/351/attempts/1/jobs?per_page=100"].jobs;
  for (const name of ["database", "browser (webkit)", "browser"]) {
    const job = main.find(job => job.name === name);
    job.conclusion = "skipped";
    await assert.rejects(verify());
    job.conclusion = "success";
  }

  f.prJobs.find(job => job.name === "build").conclusion = "skipped";
  assert.ok(await verify());
  files[0].filename = "src/app/page.tsx";
  await assert.rejects(verify());
});

test("the public automatic publisher checks the first successful upstream CI and its active hosted run", async () => {
  const f = automaticFixture();
  const environment = { FRONTEND_RELEASE_AUTO_ENABLED: "true", GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted",
    GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: "refs/heads/main", GITHUB_REPOSITORY: SOURCE_REPOSITORIES.frontend,
    GITHUB_REPOSITORY_ID: SOURCE_REPOSITORY_IDS.frontend, GITHUB_REPOSITORY_OWNER_ID: "8996309",
    GITHUB_WORKFLOW_REF: `${SOURCE_REPOSITORIES.frontend}/.github/workflows/frontend-release-images.yml@refs/heads/main`,
    GITHUB_SHA: f.rev.frontend, GITHUB_WORKFLOW_SHA: f.rev.frontend, GITHUB_ACTOR_ID: "8996309",
    GITHUB_TRIGGERING_ACTOR: "princessdardan", GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "352" };
  const payload = { action: "completed", repository: f.mainRun.repository, workflow_run: structuredClone(f.mainRun) };
  f.producer.status = "in_progress";
  f.producer.conclusion = null;
  let phase;
  const run = () => verifyAutomaticFrontendPublisher({ api: f.api, environment, payload,
    checkpoint: value => { phase = value; } });
  assert.equal((await run()).ciRunId, "351");
  assert.equal(phase, "publisher-source-recheck");
  payload.workflow_run.id = 350;
  await assert.rejects(run());
  payload.workflow_run.id = 351;
  f.mainRun.conclusion = "failure";
  await assert.rejects(run());
  assert.equal(phase, "main-ci-evidence");
  f.mainRun.conclusion = "success";
  f.pr.state = "open";
  await assert.rejects(run());
  assert.equal(phase, "reviewed-merge");
  f.pr.state = "closed";
  f.producer.run_attempt = 2;
  await assert.rejects(run());
  assert.equal(phase, "publisher-run");
  const docs = "9".repeat(40);
  const projection = addDocumentationHead(f, "frontend", docs);
  f.producer.run_attempt = 1;
  f.producer.head_sha = docs;
  environment.GITHUB_SHA = environment.GITHUB_WORKFLOW_SHA = docs;
  environment.ALLOW_DOCUMENTATION_DEFERRAL = "true";
  assert.equal((await run()).commit, f.rev.frontend);
  payload.workflow_run.head_sha = docs;
  assert.equal(await run(), null);
  delete environment.ALLOW_DOCUMENTATION_DEFERRAL;
  await assert.rejects(run());
  payload.workflow_run.head_sha = f.rev.frontend;
  projection.merge.commit.verification.verified = false;
  await assert.rejects(run());

});


test("a verified merge may close one second later without moving the frontend and API CI cutoff", async () => {
  const api = publicationFixture("course");
  api.pull.closed_at = "2026-12-18T10:00:01Z";
  assert.equal((await api.resolve()).workflow.commit, commit);
  for (const timestamp of ["2026-12-18T09:59:59Z", "2026-12-18T10:00:02Z", "2026-02-30T10:00:00Z", "invalid"]) {
    api.pull.closed_at = timestamp;
    await assert.rejects(api.resolve());
  }
  const frontend = automaticFixture();
  const {env, payload} = frontend.hint("frontend");
  const check = () => resolveAutomaticRelease(frontend.api, automaticQualificationContext(env, payload));
  frontend.pr.closed_at = "2026-12-18T10:00:01Z";
  assert.ok(await check());
  frontend.prJobs[0].completed_at = frontend.pr.closed_at;
  await assert.rejects(check());
});

test("automatic resolver requires the exact separate publisher reuse paths", async () => {
  const adopt = (fixture, component = 0) => {
    const steps = fixture.producerJobs[component].steps;
    steps.find(step => step.name === "Attest the exact frontend index").conclusion = "skipped";
    for (const [name, conclusion] of [
      ["Select a previously signed gateway with unchanged inputs", "success"],
      ["Load the verified historical gateway index", "success"],
      ["Attest the gateway reuse selection", "success"],
      ["Build the public source without publishing", "skipped"],
      ["Restore the exact tested OCI archive", "skipped"],
    ]) steps.push({ name, status: "completed", conclusion });
    return steps;
  };
  const resolveReuse = async f => {
    const { env, payload } = f.hint("frontend");
    return resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload));
  };
  const valid = automaticFixture();
  adopt(valid);
  assert.equal((await resolveReuse(valid)).gatewayReused, true);
  const migration = automaticFixture();
  adopt(migration, 1);
  await assert.rejects(resolveReuse(migration));
  const migrationSteps = migration.producerJobs[1].steps;
  const aliases = new Map([
    ["Select a previously signed gateway with unchanged inputs","Revalidate the signed migration origin and schema"],
    ["Load the verified historical gateway index","Load the verified historical migration index"],
    ["Attest the gateway reuse selection","Attest the migration reuse selection"],
  ]);
  for (const step of migrationSteps) step.name = aliases.get(step.name)??step.name;
  const result = await resolveReuse(migration);
  assert.equal(result.migrationReused,true);
  assert.equal(result.gatewayReused,undefined);
  migrationSteps.find(step=>step.name==="Attest the migration reuse selection").conclusion="skipped";
  await assert.rejects(resolveReuse(migration));
  const partial = automaticFixture();
  adopt(partial).find(step => step.name === "Attest the gateway reuse selection").conclusion = "skipped";
  await assert.rejects(resolveReuse(partial));
});

function addDocumentationHead(f, service, revision) {
  const selected = f.rev[service], root = "/repos/" + SOURCE_REPOSITORIES[service];
  const repo = f.routes[root];
  const object = f.routes[root + "/commits/" + selected];
  const [parent] = object.parents;
  const docsParent = service === "course" ? "e".repeat(40) : "f".repeat(40);
  const names = { older: "1".repeat(40), runtime: "2".repeat(40), docs: "3".repeat(40) };
  const originalParents = structuredClone(object.parents);
  object.commit.tree = { sha: names.runtime };
  const merge = { ...structuredClone(object), sha: revision, parents: [{ sha: selected }, { sha: docsParent }] };
  merge.commit.tree = { sha: names.docs };
  const pr = { number: 55, merge_commit_sha: revision, state: "closed", merged: true, draft: false,
    merged_by: owner, base: { ref: "main", sha: selected, repo }, head: { ref: "codex/docs", sha: docsParent, repo },
    merged_at: "2026-12-18T10:20:00Z", closed_at: "2026-12-18T10:20:00Z" };
  const tree = (sha, readme, runtime) => ({ sha, truncated: false, tree: [
    { path: "README.md", type: "blob", mode: "100644", sha: readme },
    { path: "runtime.mjs", type: "blob", mode: "100644", sha: runtime },
  ] });
  Object.assign(f.routes, {
    [root + "/branches/main"]: { name: "main", protected: true, commit: { sha: revision } },
    [root + "/commits/" + revision]: merge,
    [root + "/commits/" + parent.sha]: { ...parent, commit: { tree: { sha: names.older } }, parents: [] },
    [root + "/commits/" + revision + "/pulls?per_page=100"]: [pr],
    [root + "/pulls/55"]: pr,
    [root + "/git/trees/" + names.older]: tree(names.older, "5".repeat(40), "6".repeat(40)),
    [root + "/git/trees/" + names.runtime]: tree(names.runtime, "5".repeat(40), "7".repeat(40)),
    [root + "/git/trees/" + names.docs]: tree(names.docs, "8".repeat(40), "7".repeat(40)),
  });
  assert.deepEqual(object.parents, originalParents);
  return { root, merge, pr, tree: f.routes[root + "/git/trees/" + names.docs] };
}

test("all three notifications preserve exact source and signer bindings across a signed documentation overlap", async () => {
  const f = automaticFixture();
  const frontDocs = "9".repeat(40), courseDocs = "8".repeat(40), communityDocs = "7".repeat(40);
  const frontend = addDocumentationHead(f, "frontend", frontDocs);
  const course = addDocumentationHead(f, "course", courseDocs);
  const community = addDocumentationHead(f, "community", communityDocs);
  const route = (rev) => frontend.root + `/actions/workflows/frontend-release-images.yml/runs?event=workflow_run&branch=main&head_sha=${rev}&per_page=100`;
  f.routes[route(f.rev.frontend)] = {total_count: 0, workflow_runs: []};
  f.routes[route(frontDocs)] = {total_count: 1, workflow_runs: [f.producer]};
  f.producer.head_sha = frontDocs;
  for (const job of f.producerJobs) job.head_sha = frontDocs;
  const results = [];
  for (const [index, service] of ["frontend", "course", "community", "frontend"].entries()) {
    const id = String(990 + index);
    const { env, payload } = f.hint(service, id, index === 3 ? "owner-redelivery" : "automatic");
    env.GITHUB_SHA = env.GITHUB_WORKFLOW_SHA = courseDocs;
    f.routes[course.root + "/actions/runs/" + id].head_sha = courseDocs;
    if (service !== "course") {
      const notificationRoot = service === "frontend" ? frontend.root : community.root;
      f.routes[notificationRoot + "/actions/runs/" + payload.inputs.hint_notification_run].head_sha =
        service === "frontend" ? frontDocs : communityDocs;
    }
    const context = automaticQualificationContext(env, payload);
    const result = await resolveAutomaticRelease(f.api, context);
    assert.deepEqual(result.revisions, f.rev);
    assert.equal(result.qualificationWorkflow.commit, courseDocs);
    assert.equal(result.qualificationWorkflow.sourceCommit, f.rev.course);
    assert.equal(result.frontendWorkflow.commit, frontDocs);
    assert.equal(result.frontendWorkflow.sourceCommit, f.rev.frontend);
    assert.equal(result.frontendWorkflow.runId, "352");
    results.push(result.tuple);
    if (service === "course") {
      assert.equal(result.qualificationWorkflow.trigger.commit, f.rev.course);
      const complete = f.routes[course.root + "/actions/runs/" + id];
      Object.assign(complete, {status: "completed", conclusion: "success", updated_at: "2026-12-18T10:25:00Z"});
      const rows = [
        ["resolve-automatic-tuple", []],
        ["qualify-private-release", ["Revalidate the six native runtime scans", "Run the isolated application and migration checks"]],
        ["sign-private-release", ["Sign and verify the private six-image candidate", "Seal the private staging delivery",
          "Record automatic candidate completion"]],
      ];
      const jobs = rows.map(([name, names]) => ({name, run_id: Number(id), run_attempt: 1, head_sha: courseDocs,
        status: "completed", conclusion: "success", steps: names.map(name => ({name, status: "completed", conclusion: "success"}))}));
      f.routes[course.root + "/actions/runs/" + id + "/attempts/1/jobs?per_page=20"] = {total_count: jobs.length, jobs};
      const at = Date.parse("2026-12-18T10:30:00Z");
      const verified = await verifyCompletedPrivateQualification(f.api, result.qualificationWorkflow, at, {allowAutomatic: true});
      assert.equal(verified.runId, id);
      assert.deepEqual(await resolveAutomaticRelease(f.api, context, {pending: false}), result);
      await assert.rejects(verifyCompletedPrivateQualification(f.api,
        {...result.qualificationWorkflow, commit: "4".repeat(40)}, at, {allowAutomatic: true}));
      Object.assign(complete, {status: "in_progress", conclusion: null});
      const pending = f.routes[course.root + `/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${f.rev.course}&per_page=2`].workflow_runs[0];
      pending.status = "in_progress";
      assert.equal(await resolveAutomaticRelease(f.api, context), null);
      pending.status = "completed";
      pending.conclusion = "failure";
      await assert.rejects(resolveAutomaticRelease(f.api, context));
      pending.conclusion = "success";
    }
  }
  assert.deepEqual([...new Set(results)], [privateSourceTuple(f.rev)]);
  const { env, payload } = f.hint("course", "999");
  env.GITHUB_SHA = env.GITHUB_WORKFLOW_SHA = courseDocs;
  f.routes[course.root + "/actions/runs/999"].head_sha = courseDocs;
  community.tree.tree.find(entry => entry.path === "runtime.mjs").sha = "9".repeat(40);
  await assert.rejects(resolveAutomaticRelease(f.api, automaticQualificationContext(env, payload)),
    /workflows\/ci\.yml\/runs\?event=push/u);
});

test("completed staging intake resolves all automatic sources but refuses pending or unproven notification", async () => {
  for (const service of ["course", "frontend", "community"]) {
    const f = automaticFixture();
    const { env, payload } = f.hint(service);
    const workflow = automaticQualificationContext(env, payload);
    const first = await resolveAutomaticRelease(f.api, workflow);
    const completed = () => resolveAutomaticRelease(f.api, workflow, {pending: false});
    await assert.rejects(completed());
    const qualificationRun = `/repos/${SOURCE_REPOSITORIES.course}/actions/runs/${workflow.runId}`;
    Object.assign(f.routes[qualificationRun], {status: "completed", conclusion: "success"});
    if (service === "course") {
      assert.deepEqual(await completed(), first);
    } else {
      const notification = `/repos/${SOURCE_REPOSITORIES[service]}/actions/runs/${workflow.trigger.notificationRunId}`;
      await assert.rejects(completed());
      Object.assign(f.routes[notification], {status: "completed", conclusion: "success"});
      const steps = ["Verify the current exact producer before minting a dispatch token", "Deliver the immutable producer hint"]
        .map(name => ({name, status: "completed", conclusion: "success"}));
      const job = {run_id: Number(workflow.trigger.notificationRunId), run_attempt: 1, head_sha: f.rev[service],
        status: "completed", conclusion: "success", steps};
      f.routes[notification + "/attempts/1/jobs?per_page=20"] = {total_count: 1, jobs: [job]};
      assert.deepEqual(await completed(), first);
      steps[1].conclusion = "skipped";
      await assert.rejects(completed());
    }
  }
});

test("the final authority read reuses verified docs only while the raw protected head is unchanged", async () => {
  const f = automaticFixture();
  const docs = "9".repeat(40);
  const frontend = addDocumentationHead(f, "frontend", docs);
  f.routes[frontend.root + `/actions/workflows/frontend-release-images.yml/runs?event=workflow_run&branch=main&head_sha=${docs}&per_page=100`] =
    {total_count: 0, workflow_runs: []};
  const { env, payload } = f.hint("course");
  const context = automaticQualificationContext(env, payload);
  const rawHead = f.routes[frontend.root + "/branches/main"];
  let finalWindow = false, finalFrontendHeadReads = 0, finalTreeReads = 0;
  const read = async path => {
    if (path.startsWith(f.courseRoot + "/contents/.github/workflows/private-release-qualification.yml")) finalWindow = true;
    if (finalWindow && path === frontend.root + "/branches/main") finalFrontendHeadReads++;
    if (finalWindow && path.startsWith(frontend.root + "/git/trees/")) finalTreeReads++;
    return f.api(path);
  };
  assert.ok(await resolveAutomaticRelease(read, context));
  assert.equal(finalFrontendHeadReads,1);
  assert.equal(finalTreeReads,0);
  finalWindow = false;
  const lostProtection = async path => {
    const response = await read(path);
    if (finalWindow) rawHead.protected = false;
    return response;
  };
  assert.equal(await resolveAutomaticRelease(lostProtection, context),null);
});

test("notifiers keep their existing read scope and defer stale or inert upstreams", async () => {
  const f = automaticFixture();
  const docs = "9".repeat(40);
  for (const service of ["frontend", "community"]) {
    const fixture = addDocumentationHead(f, service, docs);
    const hintApi = path => {
      assert.doesNotMatch(path, /\/pulls(?:\?|\/)/u);
      return f.api(path);
    };
    const env = {GITHUB_SHA: docs, GITHUB_REPOSITORY: SOURCE_REPOSITORIES[service], GITHUB_EVENT_NAME: "workflow_run"};
    const accepted = await selectNotificationSource(hintApi, {...env, UPSTREAM_REVISION: f.rev[service]});
    assert.equal(accepted.revision, f.rev[service]);
    assert.equal(accepted.carriers.includes(docs), service === "frontend");
    assert.equal(await selectNotificationSource(hintApi, {...env, UPSTREAM_REVISION: base}), null);
    assert.equal(await selectNotificationSource(hintApi, {...env, GITHUB_EVENT_NAME: "workflow_dispatch", REQUESTED_REVISION: base}), null);
    fixture.merge.commit.verification.verified = false;
    await assert.rejects(selectNotificationSource(hintApi, {...env, UPSTREAM_REVISION: f.rev[service]}));
  }
});
