import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { documentationOnlyChanges, isDocumentationPath } from "./ci-documentation-scope.mjs";

const repositories = new Map([
  ["princessdardan/lash-her-frontend", { id: 1114139712, private: false }],
  ["princessdardan/lash-her-course-api", { id: 1296925924, private: true }],
  ["princessdardan/lash-her-community-api", { id: 1332194577, private: true }],
]);
const isRevision = value => typeof value === "string" && /^(?!0{40}$)[a-f0-9]{40}$/u.test(value);
const maxDocumentationMerges = 32;
const maxTreeReads = 64;
const maxChanges = 300;
const treeMode = "040000";
const treeTypes = new Map([
  [treeMode, "tree"], ["100644", "blob"], ["100755", "blob"], ["120000", "blob"], ["160000", "commit"],
]);

async function readCommit(api, repo, revision) {
  assert.ok(isRevision(revision));
  const result = await api(repo + "/commits/" + revision);
  assert.ok(result.sha === revision && isRevision(result.commit?.tree?.sha) &&
    Array.isArray(result.parents) && result.parents.every(parent => isRevision(parent?.sha)));
  return result;
}

function treeReader(api, repo) {
  const trees = new Map();
  return async sha => {
    if (sha === undefined) return new Map();
    assert.ok(isRevision(sha));
    if (trees.has(sha)) return trees.get(sha);
    assert.ok(trees.size < maxTreeReads, "Documentation tree read limit exceeded");
    const response = await api(repo + "/git/trees/" + sha);
    assert.equal(response.sha, sha);
    assert.equal(response.truncated, false);
    assert.ok(Array.isArray(response.tree) && response.tree.length <= 10_000);
    const entries = new Map();
    for (const entry of response.tree) {
      assert.ok(typeof entry.path === "string" && entry.path.length > 0 &&
        !/[/\0]/u.test(entry.path) && ![".", ".."].includes(entry.path) &&
        !entries.has(entry.path) && isRevision(entry.sha) && treeTypes.get(entry.mode) === entry.type);
      entries.set(entry.path, entry);
    }
    trees.set(sha, entries);
    return entries;
  };
}

async function documentationDelta(readTree, before, after) {
  const changes = [];
  async function walk(beforeSha, afterSha, prefix = "") {
    if (beforeSha === afterSha) return true;
    const oldTree = await readTree(beforeSha);
    const newTree = await readTree(afterSha);
    for (const name of new Set([...oldTree.keys(), ...newTree.keys()])) {
      const oldEntry = oldTree.get(name);
      const newEntry = newTree.get(name);
      if (oldEntry?.sha === newEntry?.sha && oldEntry?.mode === newEntry?.mode) continue;
      const path = prefix + name;
      const treeChanged = oldEntry?.mode === treeMode || newEntry?.mode === treeMode;
      if (treeChanged) {
        if (!(path === "docs" || path.startsWith("docs/")) || path.length >= 240 ||
            (oldEntry && oldEntry.mode !== treeMode) || (newEntry && newEntry.mode !== treeMode)) return false;
        if (!await walk(oldEntry?.sha, newEntry?.sha, path + "/")) return false;
      } else {
        if (!isDocumentationPath(path) || changes.length >= maxChanges) return false;
        changes.push({ path, before: oldEntry?.mode ?? "000000", after: newEntry?.mode ?? "000000" });
      }
    }
    return true;
  }
  return await walk(before, after) && documentationOnlyChanges(changes) ? changes : undefined;
}

// Resolve the newest release-relevant main revision. The caller supplies the
// existing signed-owner and PR-identity verifier for every intervening documentation
// merge. The selected non-doc revision must still pass ordinary release CI,
// publisher and attestation authority. Failure there cannot resume this walk.
export async function resolveDeployableRevision({ api, repository, verifyDocumentationMerge }) {
  assert.ok(repositories.has(repository) && typeof verifyDocumentationMerge === "function");
  const repo = "/repos/" + repository;
  const readMain = async () => {
    const head = await api(repo + "/branches/main");
    assert.ok(head.name === "main" && typeof head.protected === "boolean" && isRevision(head.commit?.sha));
    return head;
  };
  let observed = await readMain();
  const readTree = treeReader(api, repo);
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = observed.commit.sha;
    if (!observed.protected) return { head, revision: head, documentation: [] };
    let current = await readCommit(api, repo, head);
    const docs = [];
    while (current.parents.length === 2) {
      const parent = await readCommit(api, repo, current.parents[0].sha);
      const changes = await documentationDelta(readTree, parent.commit.tree.sha, current.commit.tree.sha);
      if (!changes) break;
      assert.ok(docs.length < maxDocumentationMerges, "Documentation ancestry limit exceeded");
      await verifyDocumentationMerge({ revision: current.sha, parent: parent.sha, merge: current });
      docs.push(current.sha);
      current = parent;
    }
    const final = await readMain();
    assert.ok(final.protected, "Main lost protection while verifying documentation ancestry");
    if (final.commit.sha === head) return { head, revision: current.sha, documentation: docs };
    // Restart from the new head. This must prove every intervening merge
    // again or select a new runtime frontier. An old proof cannot carry it.
    observed = final;
  }
  assert.fail("Protected main did not stabilize while verifying documentation ancestry");
}


function verifyWebFlowSignature(merge) {
  const signature = merge.commit?.verification;
  assert.ok(merge.committer?.login === "web-flow" && merge.committer.id === 19864447 &&
    merge.commit?.committer?.name === "GitHub" && merge.commit.committer.email === "noreply@github.com" &&
    signature?.verified === true && signature.reason === "valid" &&
    signature.signature?.startsWith("-----BEGIN PGP SIGNATURE-----\n") &&
    typeof signature.payload === "string" && signature.payload.length > 0 && Number.isFinite(Date.parse(signature.verified_at)));
}

// This verifier can run in an owning repository or a trusted coordinator
// before any code from another checkout executes. Existing code-producer CI
// and signer checks are still required at the returned deployable revision.
export async function resolveSignedDeployableRevision(api, repository) {
  assert.ok(repositories.has(repository));
  const identity = repositories.get(repository);
  const canonicalRepo = value => value?.full_name === repository && value.id === identity.id &&
    value.private === identity.private;
  const owner = value => value?.id === 8996309 && value.login === "princessdardan";
  const repo = "/repos/" + repository;
  const metadata = await api(repo);
  assert.ok(canonicalRepo(metadata) && owner(metadata.owner) && metadata.default_branch === "main");
  return resolveDeployableRevision({ api, repository, verifyDocumentationMerge: async ({ revision, parent, merge }) => {
    verifyWebFlowSignature(merge);
    const related = await api(`${repo}/commits/${revision}/pulls?per_page=100`);
    assert.ok(Array.isArray(related) && related.length < 100);
    const matches = related.filter(pull => pull.merge_commit_sha === revision && pull.base?.ref === "main" && canonicalRepo(pull.base.repo));
    assert.ok(matches.length === 1 && Number.isSafeInteger(matches[0].number) && matches[0].number > 0);
    const pull = await api(`${repo}/pulls/${matches[0].number}`);
    assert.ok(pull.number === matches[0].number && pull.merge_commit_sha === revision && pull.merged === true &&
      pull.state === "closed" && pull.draft === false && owner(pull.merged_by) &&
      pull.base?.ref === "main" && pull.base.sha === parent && canonicalRepo(pull.base.repo) &&
      canonicalRepo(pull.head?.repo) && pull.head.sha === merge.parents[1].sha &&
      typeof pull.head.ref === "string" && pull.head.ref.length > 0 && pull.head.ref !== "main");
    const merged = Date.parse(pull.merged_at), closed = Date.parse(pull.closed_at);
    for (const [text, at] of [[pull.merged_at, merged], [pull.closed_at, closed]]) {
      assert.ok(Number.isFinite(at));
      const canonical = new Date(at).toISOString();
      assert.ok(text === canonical || text === canonical.replace(/\.000Z$/u, "Z"));
    }
    assert.ok(closed === merged || closed === merged + 1_000);
  } });
}

export async function selectNotificationSource(api, env) {
  const repository = env.GITHUB_REPOSITORY;
  const frontend = repository === "princessdardan/lash-her-frontend";
  assert.ok(frontend || repository === "princessdardan/lash-her-community-api");
  assert.ok(isRevision(env.GITHUB_SHA) && ["workflow_run", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME));
  // This job can only deliver a hint. Keep the notification token's existing
  // read scope. The private coordinator independently verifies every PR and
  // owner merge before the hint can be used for release qualification.
  const current = await resolveDeployableRevision({ api, repository,
    verifyDocumentationMerge: async ({ merge }) => verifyWebFlowSignature(merge) });
  const execution = [current.revision, ...current.documentation];
  if (!execution.includes(env.GITHUB_SHA)) return null;
  // Community's producer is its push CI, so documentation workflow execution
  // is possible only for the notifier. The public publisher can itself run
  // on a documentation descendant and bind the original CI source separately.
  const carriers = frontend ? execution : [current.revision];
  if (env.GITHUB_EVENT_NAME === "workflow_run") {
    assert.ok(isRevision(env.UPSTREAM_REVISION));
    if (!carriers.includes(env.UPSTREAM_REVISION)) return null;
  } else {
    assert.ok(isRevision(env.REQUESTED_REVISION));
    if (env.REQUESTED_REVISION !== current.revision) return null;
  }
  return { revision: current.revision, carriers };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    assert.equal(process.argv[2], "notify");
    const env = process.env;
    assert.ok(repositories.has(env.GITHUB_REPOSITORY) && env.GH_TOKEN);
    const base = "/repos/" + env.GITHUB_REPOSITORY;
    const api = async path => {
      assert.ok(path === base || path.startsWith(base + "/"));
      const response = await fetch("https://api.github.com" + path, {
        headers: { authorization: "Bearer " + env.GH_TOKEN, accept: "application/vnd.github+json",
          "x-github-api-version": "2026-03-10" },
        signal: AbortSignal.timeout(10_000), redirect: "error",
      });
      assert.ok(response.ok && response.body);
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        assert.ok(size <= 2_000_000);
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks, size));
    };
    const selected = await selectNotificationSource(api, env);
    if (selected) appendFileSync(env.GITHUB_OUTPUT,
      "revision=" + selected.revision + "\ncarriers=" + JSON.stringify(selected.carriers) + "\n");
    else console.log("No current producer notification is required.");
  } catch {
    console.error("Deployable notification source refused");
    process.exitCode = 1;
  }
}
