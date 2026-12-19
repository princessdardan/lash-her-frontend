import assert from "node:assert/strict";
import test from "node:test";
import { ARTIFACT_COMPONENTS, artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { privateBundleLayer, privateQualificationSourceApi, readPublishedPrivateComponent, resolvePrivatePublisher } from "./private-registry-evidence.mjs";
import { SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";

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
