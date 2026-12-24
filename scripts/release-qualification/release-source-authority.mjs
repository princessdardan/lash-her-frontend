import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isApplicationTestIndependentPath } from "../ci-application-scope.mjs";
import { resolveSignedDeployableRevision } from "../deployable-revision.mjs";
import { setTimeout as wait } from "node:timers/promises";
import { readBoundedJson } from "../../ops/platform/release-inputs.mjs";
import { REQUIRED_SOURCE_JOBS, SOURCE_CI_WORKFLOW, SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES,
  SOURCE_REPOSITORY_IDS, isGithubId, isRevision } from "../../ops/platform/source-policy.mjs";

const main = "main";

// Keep the exact merge_commit_sha check for the two authoritative PR reads.
// The 2026 API omits this field. All other reads keep the current API version.
export function privateQualificationApiVersion(path) {
  const exactPullRequest = /^\/repos\/princessdardan\/lash-her-(?:frontend|course-api|community-api)\/(?:commits\/[a-f0-9]{40}\/pulls\?per_page=100|pulls\/[1-9][0-9]{0,19})$/u;
  return exactPullRequest.test(path) ? "2022-11-28" : "2026-03-10";
}

const allowedRepositories = Object.values(SOURCE_REPOSITORIES).map(repository => "/repos/" + repository);
const transientStatuses = new Set([500, 502, 503, 504]);
const transientCodes = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]);
const maxRetryDelayMs = 5_000;
const attempts = 3;

class PrivateSourceReadError extends Error {
  constructor(category, status) {
    super("Private GitHub source read refused");
    this.category = category;
    this.status = status;
  }
}

export function privateSourceFailureCategory(error) {
  return error instanceof PrivateSourceReadError ? error.category : "validation";
}

export function privateSourceFailureDiagnostic(error) {
  const category = privateSourceFailureCategory(error);
  const status = error instanceof PrivateSourceReadError ? error.status : undefined;
  return Number.isInteger(status) && status >= 300 && status <= 599 ? `${category}, HTTP ${status}` : category;
}

function responseRetry(response, attempt, now) {
  const { status, headers } = response;
  const retryAfter = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset");
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const limited = status === 429 || (status === 403 && (exhausted || retryAfter !== null));
  if (!limited && !transientStatuses.has(status)) return { category: "http-status" };
  const category = limited ? "rate-limit" : "service-unavailable";
  let delay = 500 * 2 ** attempt;
  if (retryAfter !== null) {
    if (/^\d{1,10}$/u.test(retryAfter)) delay = Number(retryAfter) * 1_000;
    else if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(retryAfter)) delay = Date.parse(retryAfter) - now;
    else return { category };
  } else if (limited && !exhausted) {
    // Without provider timing, defer to a new delivery rather than retrying
    // earlier than GitHub recommends for secondary limits.
    return { category };
  }
  if (limited && exhausted) {
    if (!/^\d{1,12}$/u.test(reset ?? "")) return { category };
    delay = Math.max(delay, Number(reset) * 1_000 - now);
  }
  delay = Math.max(delay, 500);
  return { category, ...(Number.isFinite(delay) && delay <= maxRetryDelayMs ? { delay } : {}) };
}

function isTransientRead(error, signal) {
  return signal.aborted || transientCodes.has(error?.code) || transientCodes.has(error?.cause?.code);
}

export function privateQualificationSourceApi(token, request = globalThis.fetch, { pause = wait, now = Date.now } = {}) {
  const objects = new Map();
  async function read(path) {
    const headers = { authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
      "x-github-api-version": privateQualificationApiVersion(path) };
    for (let attempt = 0; attempt < attempts; attempt++) {
      const signal = AbortSignal.timeout(10_000);
      let category = "transport", delay;
      let response;
      try {
        response = await request("https://api.github.com" + path, { method: "GET", headers, signal, redirect: "error" });
      } catch (error) {
        if (!isTransientRead(error, signal)) throw new PrivateSourceReadError(category);
        delay = 500 * 2 ** attempt;
      }
      if (response?.ok) {
        try { return await readBoundedJson(response); }
        catch (error) {
          if (!isTransientRead(error, signal)) throw new PrivateSourceReadError("invalid-response");
          delay = 500 * 2 ** attempt;
        }
      } else if (response) {
        ({category, delay} = responseRetry(response, attempt, now()));
        await response.body?.cancel().catch(() => {});
      }
      if (delay === undefined || attempt === attempts - 1) throw new PrivateSourceReadError(category, response?.status);
      await pause(delay);
    }
    throw new PrivateSourceReadError("transport");
  }
  return async path => {
    if (!token || typeof path !== "string" || !allowedRepositories.some(repo => path === repo || path.startsWith(repo + "/"))) {
      throw new PrivateSourceReadError("request-scope");
    }
    const url = new URL("https://api.github.com" + path);
    if (url.pathname + url.search !== path) throw new PrivateSourceReadError("request-scope");
    // Only immutable commit-addressed trees and workflow file bytes qualify.
    // Branches, repository metadata, signatures, PRs, CI and workflow state
    // always go back to GitHub, including the independent final check.
    const immutable = /(?:\/git\/trees\/[a-f0-9]{40}|\/contents\/\.github\/workflows\/[a-z-]+\.yml\?ref=[a-f0-9]{40})$/u.test(path);
    if (!immutable) return read(path);
    if (!objects.has(path) && objects.size < 32) {
      objects.set(path, read(path).catch(error => {
        objects.delete(path);
        throw error;
      }));
    }
    return objects.has(path) ? structuredClone(await objects.get(path)) : read(path);
  };
}

export function requireReleaseRepository(repo, service) {
  assert.equal(repo?.full_name, SOURCE_REPOSITORIES[service]);
  assert.equal(String(repo.id), SOURCE_REPOSITORY_IDS[service]);
  assert.equal(repo.private, service !== "frontend");
}

export function requireReleaseOwner(account) {
  assert.equal(account?.login, "princessdardan");
  assert.equal(String(account.id), SOURCE_OPERATOR_ID);
}

const timestamp = value => {
  assert.ok(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/u.test(value));
  const parsed = Date.parse(value);
  assert.ok(Number.isFinite(parsed));
  return parsed;
};

function reviewedMergeTime(pull) {
  const merged = timestamp(pull.merged_at);
  const closed = timestamp(pull.closed_at);
  for (const [value, time] of [[pull.merged_at, merged], [pull.closed_at, closed]]) {
    const canonical = new Date(time).toISOString();
    assert.ok(value === canonical || value === canonical.replace(/\.000Z$/u, "Z"), "Canonical GitHub merge timestamp required");
  }
  // GitHub may record PR closure one second after the merge. Every CI
  // boundary below still uses the actual merge time.
  assert.ok(closed === merged || closed === merged + 1000, "PR must close at merge or one second later");
  return merged;
}

async function readSignedOwnerMerge({ api, service, commit }) {
  assert.ok(Object.hasOwn(SOURCE_REPOSITORIES, service));
  assert.ok(isRevision(commit));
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
  requireReleaseOwner(pull.merged_by);
  requireReleaseRepository(pull.base?.repo, service);
  requireReleaseRepository(pull.head?.repo, service);
  assert.equal(pull.base.ref, main);
  assert.ok(isRevision(pull.base.sha) && isRevision(pull.head.sha) && typeof pull.head.ref === "string" && pull.head.ref && pull.head.ref !== main);
  assert.deepEqual(object.parents?.map(parent => parent.sha), [pull.base.sha, pull.head.sha]);
  return { pull, mergedAt: reviewedMergeTime(pull) };
}

export async function verifyReviewedMerge({ api, service, commit, workflowId, run }) {
  assert.ok(isGithubId(workflowId));
  const { pull, mergedAt } = await readSignedOwnerMerge({ api, service, commit });
  const { number } = pull;
  const delivered = timestamp(run.created_at) - mergedAt;
  assert.ok(delivered >= 0 && delivered <= 15 * 60_000);
  const repo = `/repos/${SOURCE_REPOSITORIES[service]}`;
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
  requireReleaseRepository(tested.repository, service);
  requireReleaseRepository(tested.head_repository, service);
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
  const requiredJobs = service === "frontend" ? REQUIRED_SOURCE_JOBS.frontend : ["quality", "postgres", "containers"];
  for (const job of requiredJobs) {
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
    } else if (service === "frontend" && ["frontend-operator-migrations", "gateway-and-platform"].includes(job)) {
      assert.equal(item.conclusion, "skipped");
    } else if (service === "frontend" && item.conclusion === "skipped" && ["build", "browser (chromium)",
      "browser (firefox)", "browser (webkit)"].includes(job)) {
      const files = await api(`${repo}/pulls/${number}/files?per_page=100`);
      assert.ok(files.length > 0 && files.length < 100 && files.length === pull.changed_files);
      assert.ok(files.every(file => isApplicationTestIndependentPath(file.filename) && (file.status === "renamed"
        ? isApplicationTestIndependentPath(file.previous_filename) : ["added", "modified", "removed"].includes(file.status))));
    } else assert.equal(item.conclusion, "success");
  }
}

export async function readCanonicalMain(api, service) {
  const repo = `/repos/${SOURCE_REPOSITORIES[service]}`;
  const [metadata, head] = await Promise.all([api(repo), api(repo + "/branches/main")]);
  requireReleaseRepository(metadata, service);
  requireReleaseOwner(metadata.owner);
  assert.equal(metadata.default_branch, main);
  assert.ok(head.name === main && isRevision(head.commit?.sha) && typeof head.protected === "boolean");
  return head;
}

export async function readDeployableMain(api, service) {
  assert.ok(Object.hasOwn(SOURCE_REPOSITORIES, service));
  return resolveSignedDeployableRevision(api, SOURCE_REPOSITORIES[service]);
}

// Equality on the raw ref remains the fast path. If main moved, only a
// protected, owner-signed chain whose actual diff is documentation may carry
// the same deployable source forward.
export async function requireCurrentDeployableRevision(api, service, revision, observedHead) {
  assert.ok(isRevision(revision));
  const head = observedHead ?? await readCanonicalMain(api, service);
  assert.equal(head?.name, main);
  if (head.commit?.sha !== revision) {
    assert.equal((await readDeployableMain(api, service)).revision, revision, "Deployable source advanced");
  }
  return head;
}

export async function readWorkflowBytes(api, service, path, commit) {
  const workflow = await api(`/repos/${SOURCE_REPOSITORIES[service]}/contents/${path}?ref=${commit}`);
  assert.ok(workflow.path === path && workflow.type === "file" && workflow.encoding === "base64" &&
    Number.isSafeInteger(workflow.size) && workflow.size > 0 && workflow.size <= 262_144);
  const encoded = workflow.content.replace(/\n/gu, "");
  const bytes = Buffer.from(encoded, "base64");
  assert.ok(bytes.length === workflow.size && bytes.toString("base64") === encoded);
  return bytes;
}

function requireService(service) {
  assert.ok(service === "course" || service === "community", "Exact private API service required");
}

const signStep = "Sign and verify both published private indexes";
const schemaStep = "Publish and verify the private PostgreSQL 18 schema baseline";
const publishStep = "Publish the tested images to the verified private registry";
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
  requireReleaseOwner(run.actor);
  requireReleaseOwner(run.triggering_actor);
  requireReleaseRepository(run.repository, service);
  requireReleaseRepository(run.head_repository, service);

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

export async function resolvePrivatePublisher({ service, commit, api }) {
  requireService(service);
  assert.ok(isRevision(commit));
  const repo = `/repos/${SOURCE_REPOSITORIES[service]}`;
  const ref = await api(`${repo}/branches/main`);
  await requireCurrentDeployableRevision(api, service, commit, ref);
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
  await verifyReviewedMerge({ api, service, commit, workflowId, run });
  assert.equal(workflow.path, SOURCE_CI_WORKFLOW);
  assert.equal(workflow.type, "file");
  assert.equal(workflow.encoding, "base64");
  assert.ok(Number.isSafeInteger(workflow.size) && workflow.size > 0 && workflow.size <= 262_144);
  const encoded = workflow.content.replace(/\n/gu, "");
  const bytes = Buffer.from(encoded, "base64");
  assert.ok(bytes.length === workflow.size && bytes.toString("base64") === encoded);
  await requireCurrentDeployableRevision(api, service, commit, await api(`${repo}/branches/main`));
  return { workflow: { repository: SOURCE_REPOSITORIES[service], path: SOURCE_CI_WORKFLOW, ref: "refs/heads/main",
    commit, runId, attempt: "1" }, ciWorkflowSha256: "sha256:" + createHash("sha256").update(bytes).digest("hex") };
}
