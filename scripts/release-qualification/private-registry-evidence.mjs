import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { ARTIFACT_COMPONENTS, artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { verifyPrivateImageIndexEvidence } from "./private-image-evidence.mjs";
import { githubSourceApi, readBoundedJson } from "../../ops/platform/release-inputs.mjs";
import { SOURCE_CI_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS,
  isGithubId, isRevision } from "../../ops/platform/source-policy.mjs";

const main = "main";
const owner = "princessdardan";
const registry = `ghcr.io/${owner}`;
const publishStep = "Publish the tested images to the verified private registry";
const schemaStep = "Publish and verify the private PostgreSQL 18 schema baseline";
const signStep = "Sign and verify both published private indexes";
const imageManifest = "application/vnd.oci.image.manifest.v1+json";
const bundleArtifact = "application/vnd.lashher.private-provenance.v1+json";
const bundleMedia = "application/vnd.dev.sigstore.bundle.v0.3+json";
const manifestAccept = ["application/vnd.oci.image.index.v1+json", imageManifest,
  "application/vnd.docker.distribution.manifest.list.v2+json", "application/vnd.docker.distribution.manifest.v2+json"].join(", ");

// Keep the exact merge_commit_sha check for the two authoritative PR reads.
// The 2026 API omits this field. All other reads keep the current API version.
export function privateQualificationApiVersion(path) {
  const exactPullRequest = /^\/repos\/princessdardan\/lash-her-(?:course-api|community-api)\/(?:commits\/[a-f0-9]{40}\/pulls\?per_page=100|pulls\/[1-9][0-9]{0,19})$/u;
  return exactPullRequest.test(path) ? "2022-11-28" : "2026-03-10";
}

export function privateQualificationSourceApi(token, request = globalThis.fetch) {
  return githubSourceApi(token, (input, options) => {
    const { pathname, search } = new URL(input);
    return request(input, { ...options,
      headers: { ...options.headers, "x-github-api-version": privateQualificationApiVersion(pathname + search) } });
  });
}

function requireService(service) {
  assert.ok(service === "course" || service === "community", "Exact private API service required");
}

function requireRepository(repo, service) {
  assert.equal(repo?.full_name, SOURCE_REPOSITORIES[service]);
  assert.equal(String(repo.id), SOURCE_REPOSITORY_IDS[service]);
  assert.equal(repo.private, true);
}

function requireOwner(account) {
  assert.equal(account?.login, owner);
  assert.equal(String(account.id), SOURCE_OPERATOR_ID);
}

function requireStep(job, name) {
  const found = job.steps?.filter(step => step.name === name);
  assert.ok(found?.length === 1 && found[0].status === "completed" && found[0].conclusion === "success",
    "Private publisher step must have completed successfully");
}

export function verifyCompletedPrivatePublisher({ service, commit, runId, workflowId, run, listing }) {
  requireService(service);
  assert.ok(isRevision(commit) && isGithubId(runId) && isGithubId(workflowId));
  assert.equal(String(run.id), runId);
  assert.equal(String(run.workflow_id), workflowId);
  assert.equal(run.path, SOURCE_CI_WORKFLOW);
  assert.equal(run.name, "CI");
  assert.equal(run.event, "push");
  assert.equal(run.run_attempt, 1);
  assert.equal(run.head_branch, main);
  assert.equal(run.head_sha, commit);
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  requireOwner(run.actor);
  requireOwner(run.triggering_actor);
  requireRepository(run.repository, service);
  requireRepository(run.head_repository, service);

  const successful = ["quality", "postgres", "trusted-containers", "containers", "attest-private-platform-images"];
  const skipped = ["private-registry-seed", "unprivileged-containers"];
  assert.ok(Array.isArray(listing.jobs) && listing.total_count === listing.jobs.length);
  assert.deepEqual(listing.jobs.map(job => job.name).sort(), [...successful, ...skipped].sort());
  for (const job of listing.jobs) {
    assert.equal(String(job.run_id), runId);
    assert.equal(job.run_attempt, 1);
    assert.equal(job.workflow_name, "CI");
    assert.equal(job.head_branch, main);
    assert.equal(job.head_sha, commit);
    assert.equal(job.status, "completed");
    assert.equal(job.conclusion, successful.includes(job.name) ? "success" : "skipped");
  }
  const trusted = listing.jobs.find(job => job.name === "trusted-containers");
  for (const kind of ["api", "migration", ...(service === "community" ? ["worker"] : [])]) {
    requireStep(trusted, `Retain raw ${kind} native-runtime scan`);
    requireStep(trusted, `Verify installed ${kind} backport and enforce HIGH/CRITICAL scan`);
  }
  requireStep(trusted, schemaStep);
  requireStep(trusted, publishStep);
  requireStep(listing.jobs.find(job => job.name === "attest-private-platform-images"), signStep);
}

const timestamp = value => {
  assert.ok(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(value));
  const parsed = Date.parse(value);
  assert.ok(Number.isFinite(parsed));
  return parsed;
};

export async function verifyPrivateReviewedMerge({ api, service, commit, workflowId, run }) {
  requireService(service);
  assert.ok(isRevision(commit) && isGithubId(workflowId));
  const repo = `/repos/${SOURCE_REPOSITORIES[service]}`;
  const [object, related] = await Promise.all([api(`${repo}/commits/${commit}`), api(`${repo}/commits/${commit}/pulls?per_page=100`)]);
  assert.equal(object.sha, commit);
  assert.equal(object.committer?.login, "web-flow");
  assert.equal(object.committer.id, 19864447);
  assert.equal(object.commit?.committer?.name, "GitHub");
  assert.equal(object.commit.committer.email, "noreply@github.com");
  const signature = object.commit.verification;
  assert.equal(signature?.verified, true);
  assert.equal(signature.reason, "valid");
  assert.ok(signature.signature?.startsWith("-----BEGIN PGP SIGNATURE-----\n") && typeof signature.payload === "string" && signature.payload.length > 0);
  timestamp(signature.verified_at);
  assert.ok(Array.isArray(related) && related.length < 100);
  const matches = related.filter(pull => pull.merge_commit_sha === commit && pull.base?.ref === main &&
    pull.base.repo?.full_name === SOURCE_REPOSITORIES[service] && String(pull.base.repo.id) === SOURCE_REPOSITORY_IDS[service]);
  assert.ok(matches.length === 1 && Number.isSafeInteger(matches[0].number) && matches[0].number > 0);
  const { number } = matches[0];
  const pull = await api(`${repo}/pulls/${number}`);
  assert.equal(pull.number, number);
  assert.equal(pull.merge_commit_sha, commit);
  assert.equal(pull.state, "closed");
  assert.equal(pull.merged, true);
  assert.equal(pull.draft, false);
  requireOwner(pull.merged_by);
  requireRepository(pull.base?.repo, service);
  requireRepository(pull.head?.repo, service);
  assert.equal(pull.base.ref, main);
  assert.ok(isRevision(pull.base.sha) && isRevision(pull.head.sha) && typeof pull.head.ref === "string" && pull.head.ref && pull.head.ref !== main);
  assert.deepEqual(object.parents?.map(parent => parent.sha), [pull.base.sha, pull.head.sha]);
  const mergedAt = timestamp(pull.merged_at), delivered = timestamp(run.created_at) - mergedAt;
  assert.equal(timestamp(pull.closed_at), mergedAt);
  assert.ok(delivered >= 0 && delivered <= 15 * 60_000);
  const history = await api(`${repo}/actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pull.head.sha}&per_page=100`);
  assert.ok(Array.isArray(history.workflow_runs) && history.total_count === history.workflow_runs.length && history.total_count <= 100);
  const relevant = history.workflow_runs.filter(item => item.head_branch === pull.head.ref).sort((a, b) => b.run_number - a.run_number);
  assert.ok(relevant.length > 0 && relevant.every(item => Number.isSafeInteger(item.run_number) && item.run_number > 0) &&
    new Set(relevant.map(item => item.run_number)).size === relevant.length);
  const [tested] = relevant;
  assert.ok(isGithubId(String(tested.id)) && timestamp(tested.created_at) <= mergedAt);
  assert.equal(String(tested.workflow_id), workflowId);
  assert.equal(tested.path, SOURCE_CI_WORKFLOW);
  assert.equal(tested.event, "pull_request");
  assert.equal(tested.head_sha, pull.head.sha);
  assert.equal(tested.run_attempt, 1);
  assert.equal(tested.status, "completed");
  assert.equal(tested.conclusion, "success");
  requireRepository(tested.repository, service);
  requireRepository(tested.head_repository, service);
  if (tested.pull_requests != null) {
    assert.ok(Array.isArray(tested.pull_requests) && tested.pull_requests.length <= 1);
    for (const association of tested.pull_requests) {
      assert.equal(association.number, number);
      for (const name of ["head", "base"]) {
        assert.equal(association[name]?.sha, pull[name].sha);
        assert.equal(association[name].ref, pull[name].ref);
        assert.equal(String(association[name].repo?.id), SOURCE_REPOSITORY_IDS[service]);
      }
    }
  }
  const { jobs, total_count: count } = await api(`${repo}/actions/runs/${tested.id}/attempts/1/jobs?per_page=100`);
  assert.ok(Array.isArray(jobs) && jobs.length === count && count <= 100);
  for (const job of ["quality", "postgres", "containers"]) {
    const found = jobs.filter(item => item.name === job);
    assert.equal(found.length, 1);
    const [item] = found;
    assert.equal(String(item.run_id), String(tested.id));
    assert.equal(item.run_attempt, 1);
    assert.equal(item.head_sha, pull.head.sha);
    assert.equal(item.status, "completed");
    assert.ok(timestamp(item.completed_at) <= mergedAt);
    if (job === "containers" && item.conclusion === "skipped") {
      const files = await api(`${repo}/pulls/${number}/files?per_page=100`);
      const outsideImages = /^(?:README\.md|AGENTS\.md|API-INTEGRATION-PLAN\.md|docs\/.+\.md|tests\/.+|ops\/prometheus\/.+\.ya?ml)$/u;
      assert.ok(files.length > 0 && files.length <= 100 && files.length === pull.changed_files);
      for (const file of files) assert.ok(outsideImages.test(file.filename ?? "") && (file.status === "renamed"
        ? outsideImages.test(file.previous_filename ?? "") : ["added", "modified", "removed"].includes(file.status)));
    } else assert.equal(item.conclusion, "success");
  }
}

export async function resolvePrivatePublisher({ service, commit, api }) {
  requireService(service);
  assert.ok(isRevision(commit));
  const repo = `/repos/${SOURCE_REPOSITORIES[service]}`;
  const ref = await api(`${repo}/branches/main`);
  assert.equal(ref?.name, main);
  assert.equal(ref.commit?.sha, commit);
  const registered = await api(`${repo}/actions/workflows/ci.yml`);
  const workflowId = String(registered.id);
  assert.ok(isGithubId(workflowId) && registered.path === SOURCE_CI_WORKFLOW && registered.state === "active");
  const history = await api(`${repo}/actions/workflows/ci.yml/runs?event=push&branch=main&head_sha=${commit}&per_page=2`);
  assert.ok(history.total_count === 1 && history.workflow_runs?.length === 1, "Unique publishing push required");
  const runId = String(history.workflow_runs[0].id);
  assert.ok(isGithubId(runId));
  const [run, listing, workflow] = await Promise.all([api(`${repo}/actions/runs/${runId}`),
    api(`${repo}/actions/runs/${runId}/attempts/1/jobs?per_page=100`),
    api(`${repo}/contents/${SOURCE_CI_WORKFLOW}?ref=${commit}`)]);
  verifyCompletedPrivatePublisher({ service, commit, runId, workflowId, run, listing });
  await verifyPrivateReviewedMerge({ api, service, commit, workflowId, run });
  assert.equal(workflow.path, SOURCE_CI_WORKFLOW);
  assert.equal(workflow.type, "file");
  assert.equal(workflow.encoding, "base64");
  assert.ok(Number.isSafeInteger(workflow.size) && workflow.size > 0 && workflow.size <= 262_144);
  const encoded = workflow.content.replace(/\n/gu, "");
  const bytes = Buffer.from(encoded, "base64");
  assert.ok(bytes.length === workflow.size && bytes.toString("base64") === encoded);
  assert.equal((await api(`${repo}/branches/main`)).commit?.sha, commit);
  return { workflow: { repository: SOURCE_REPOSITORIES[service], path: SOURCE_CI_WORKFLOW, ref: "refs/heads/main",
    commit, runId, attempt: "1" }, ciWorkflowSha256: artifactHash(bytes) };
}

function requirePrivatePackage(metadata, name, service) {
  assert.equal(metadata?.name, name);
  assert.equal(metadata.package_type, "container");
  assert.equal(metadata.visibility, "private");
  requireOwner(metadata.owner);
  if (metadata.repository != null) requireRepository(metadata.repository, service);
}

function boundedBytes(value, limit) {
  assert.ok(Buffer.isBuffer(value) && value.length > 0 && value.length <= limit, "Bounded OCI bytes required");
  return value;
}

export function privateBundleLayer(bytes, descriptorDigest, imageDigest, kind) {
  boundedBytes(bytes, 16_384);
  assert.ok(isArtifactDigest(descriptorDigest) && artifactHash(bytes) === descriptorDigest);
  const descriptor = JSON.parse(bytes);
  assert.equal(descriptor.schemaVersion, 2);
  assert.equal(descriptor.mediaType, imageManifest);
  assert.equal(descriptor.artifactType, bundleArtifact);
  assert.equal(descriptor.annotations?.["io.lash-her.provenance.subject"], imageDigest);
  const { data, ...config } = descriptor.config;
  assert.deepEqual(config, { mediaType: "application/vnd.oci.empty.v1+json",
    digest: artifactHash(Buffer.from("{}")), size: 2 });
  if (data !== undefined) assert.equal(data, "e30=");
  assert.ok(Array.isArray(descriptor.layers) && descriptor.layers.length === 1);
  const [layer] = descriptor.layers;
  assert.equal(layer.mediaType, bundleMedia);
  assert.equal(layer.annotations?.["org.opencontainers.image.title"], `${kind}.sigstore.json`);
  assert.equal(layer.urls, undefined);
  assert.ok(isArtifactDigest(layer.digest) && Number.isSafeInteger(layer.size) && layer.size > 0 && layer.size < 1_000_000);
  return layer;
}

async function requireAnonymousDenial(name, digest, request) {
  const tokenUrl = new URL("https://ghcr.io/token");
  tokenUrl.search = new URLSearchParams({ service: "ghcr.io", scope: `repository:${owner}/${name}:pull` });
  const options = { redirect: "error", signal: AbortSignal.timeout(15_000) };
  const auth = await request(tokenUrl, options);
  if ([401, 403].includes(auth.status)) return;
  const { token } = await readBoundedJson(auth, 32_768);
  assert.match(token ?? "", /^[A-Za-z0-9_.+/=-]+$/u);
  const result = await request(`https://ghcr.io/v2/${owner}/${name}/manifests/${digest}`,
    { ...options, headers: { authorization: `Bearer ${token}`, accept: manifestAccept } });
  assert.ok([401, 403, 404].includes(result.status), "Private OCI content must deny anonymous access");
}

export function privateRegistryReader(dockerConfig) {
  assert.ok(typeof dockerConfig === "string" && dockerConfig.startsWith("/"));
  return (program, args, limit) => execFileSync(program, args, { timeout: 60_000, maxBuffer: limit,
    env: { PATH: process.env.PATH, HOME: dockerConfig, DOCKER_CONFIG: dockerConfig }, stdio: ["ignore", "pipe", "ignore"] });
}

export async function readPublishedPrivateComponent({ component, authority, trust, packageMetadata, run,
  request = globalThis.fetch }) {
  assert.ok(ARTIFACT_COMPONENTS.includes(component));
  requireService(component.source);
  const { workflow } = authority;
  assert.equal(workflow.repository, SOURCE_REPOSITORIES[component.source]);
  assert.equal(workflow.path, SOURCE_CI_WORKFLOW);
  assert.equal(workflow.ref, "refs/heads/main");
  assert.ok(isRevision(workflow.commit) && isGithubId(workflow.runId) && workflow.attempt === "1");
  const kind = component.sourceBound ? "migration" : "runtime";
  const name = `lash-her-private-${component.local}`;
  const image = `${registry}/${name}`;
  const suffix = `ci-${workflow.runId}-1-${workflow.commit}`;
  const imageTag = `${image}:${suffix}`, bundleTag = `${image}:bundle-${suffix}`;
  const resolve = tag => {
    const digest = boundedBytes(run("oras", ["resolve", tag], 512), 512).toString("utf8").trim();
    assert.ok(isArtifactDigest(digest));
    return digest;
  };
  const read = (kind, digest, limit) => boundedBytes(run("oras", [kind, "fetch", "--output", "-", `${image}@${digest}`], limit), limit);
  requirePrivatePackage(await packageMetadata(name), name, component.source);
  const digest = resolve(imageTag), bundleDigest = resolve(bundleTag);
  const index = read("manifest", digest, 65_536);
  assert.equal(artifactHash(index), digest);
  const layer = privateBundleLayer(read("manifest", bundleDigest, 16_384), bundleDigest, digest, kind);
  const bundle = read("blob", layer.digest, layer.size);
  assert.equal(bundle.length, layer.size);
  assert.equal(artifactHash(bundle), layer.digest);
  await requireAnonymousDenial(name, digest, request);
  await requireAnonymousDenial(name, bundleDigest, request);
  const verification = verifyPrivateImageIndexEvidence({ component, workflow, index, bundle, digest, trust });
  const reference = `${image}@${digest}`;
  const buildkit = readPrivateBuildkitEvidence(index, { repository: workflow.repository, commit: workflow.commit, kind },
    (digest, size) => read("manifest", digest, size), (digest, size) => read("blob", digest, size));
  requirePrivatePackage(await packageMetadata(name), name, component.source);
  assert.equal(resolve(imageTag), digest);
  assert.equal(resolve(bundleTag), bundleDigest);
  return { reference, bundleDigest, index, bundle, verification, buildkit };
}
