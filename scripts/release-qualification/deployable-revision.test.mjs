import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveDeployableRevision } from "../deployable-revision.mjs";

const repository = "princessdardan/lash-her-frontend";
const sha = value => value.toString(16).padStart(40, "0");
const runtime = sha(10), firstDocs = sha(11), secondDocs = sha(12), older = sha(9);
const commit = (commitSha, treeSha, ...parents) => ({
  sha: commitSha, commit: { tree: { sha: treeSha } }, parents: parents.map(sha => ({ sha })),
});
const tree = (sha, ...entries) => ({ sha, truncated: false, tree: entries });
const entry = (path, sha, mode = "100644", type = "blob") => ({ path, sha, mode, type });
const folder = (path, hash) => entry(path, hash, "040000", "tree");

function fixture() {
  const root = "/repos/" + repository;
  const revisions = {
    [older]: commit(older, sha(15)),
    [runtime]: commit(runtime, sha(16), older, sha(500)),
    [firstDocs]: commit(firstDocs, sha(17), runtime, sha(501)),
    [secondDocs]: commit(secondDocs, sha(18), firstDocs, sha(502)),
  };
  const trees = {
    [sha(15)]: tree(sha(15), folder("src", sha(20)), entry("README.md", sha(31))),
    [sha(16)]: tree(sha(16), folder("src", sha(21)), entry("README.md", sha(31))),
    [sha(17)]: tree(sha(17), folder("src", sha(21)), entry("README.md", sha(32))),
    [sha(18)]: tree(sha(18), folder("src", sha(21)), entry("README.md", sha(32)), folder("docs", sha(33))),
    [sha(33)]: tree(sha(33), entry("ci-scope-measurement.md", sha(34))),
  };
  const branches = [{ name: "main", protected: true, commit: { sha: secondDocs } }];
  const calls = [], checked = [];
  const api = async path => {
    assert.ok(path.startsWith(root + "/"));
    calls.push(path.slice(root.length));
    if (path.endsWith("/branches/main")) return branches.length > 1 ? branches.shift() : branches[0];
    const key = path.split("/").at(-1);
    const result = path.includes("/git/trees/") ? trees[key] : revisions[key];
    assert.ok(result, "No unverified evidence");
    return result;
  };
  const verifyDocumentationMerge = async ({ revision, parent, merge }) => {
    assert.equal(merge.sha, revision);
    assert.equal(merge.parents[0].sha, parent);
    checked.push(revision);
  };
  return { branches, revisions, trees, calls, checked, args: { repository, api, verifyDocumentationMerge } };
}

test("resolve only verified first-parent documentation merges and keep the newest runtime frontier", async () => {
  const f = fixture();
  const result = await resolveDeployableRevision(f.args);
  assert.deepEqual(result, { head: secondDocs, revision: runtime, documentation: [secondDocs, firstDocs] });
  assert.deepEqual(f.checked, [secondDocs, firstDocs]);
  assert.equal(f.calls.filter(path => path === "/branches/main").length, 2);
});

test("a mixed or unclassified main change becomes the frontier and cannot fall back", async () => {
  for (const patch of [
    folder("src", sha(700)),
    entry("docs/elsewhere.md", sha(701), "100755"),
    entry("README.md", sha(702), "120000"),
    entry("release-config.yml", sha(703)),
  ]) {
    const f = fixture();
    if (patch.path.includes("/")) f.trees[sha(33)].tree.push(entry("elsewhere.md", patch.sha, patch.mode));
    else f.trees[sha(18)].tree = [...f.trees[sha(18)].tree.filter(item => item.path !== patch.path), patch];
    assert.equal((await resolveDeployableRevision(f.args)).revision, secondDocs);
    assert.deepEqual(f.checked, []);
  }
  const current = fixture();
  // The walk supplies a single runtime revision. Failed or pending runner
  // evidence at that revision cannot select an older one.
  const frontier = await resolveDeployableRevision(current.args);
  for (const conclusion of ["pending", "failure"]) {
    const ready = new Map([[runtime, conclusion], [older, "success"]]);
    assert.notEqual(ready.get(frontier.revision), "success");
  }
});

test("missing provider proof, unsigned doc merge, and live branch movement refuse", async () => {
  const unsigned = fixture();
  unsigned.args.verifyDocumentationMerge = async () => { throw new Error("Signature required"); };
  await assert.rejects(resolveDeployableRevision(unsigned.args), /Signature required/u);
  const truncated = fixture();
  truncated.trees[sha(18)].truncated = true;
  await assert.rejects(resolveDeployableRevision(truncated.args));
  const gone = fixture();
  delete gone.revisions[firstDocs];
  await assert.rejects(resolveDeployableRevision(gone.args));
  const advanced = fixture();
  advanced.branches.push({ name: "main", protected: true, commit: { sha: sha(700) } });
  await assert.rejects(resolveDeployableRevision(advanced.args), /No unverified evidence/u);
});

test("main movement during ancestry verification is reclassified from the newly observed head", async () => {
  const docs = fixture();
  docs.branches.unshift({ name: "main", protected: true, commit: { sha: firstDocs } });
  assert.deepEqual(await resolveDeployableRevision(docs.args),
    { head: secondDocs, revision: runtime, documentation: [secondDocs, firstDocs] });
  const release = fixture();
  release.branches.unshift({ name: "main", protected: true, commit: { sha: firstDocs } });
  release.trees[sha(18)].tree.push(entry("release-config.mjs", sha(700)));
  assert.equal((await resolveDeployableRevision(release.args)).revision, secondDocs);
  const racing = fixture();
  racing.branches.push(...[firstDocs, secondDocs, firstDocs].map(sha =>
    ({ name: "main", protected: true, commit: { sha } })));
  await assert.rejects(resolveDeployableRevision(racing.args), /did not stabilize/u);
});

test("unprotected main never permits a documentation ancestry shortcut", async () => {
  const f = fixture();
  f.branches[0].protected = false;
  assert.deepEqual(await resolveDeployableRevision(f.args), { head: secondDocs, revision: secondDocs, documentation: [] });
  assert.deepEqual(f.checked, []);
});

test("a one-parent push with documentation bytes is never transparent", async () => {
  const direct = fixture();
  direct.revisions[secondDocs].parents.pop();
  assert.deepEqual(await resolveDeployableRevision(direct.args), { head: secondDocs, revision: secondDocs, documentation: [] });
  assert.deepEqual(direct.checked, []);
});

test("owner-signed documentation ancestry needs no producer CI and never authorizes runtime changes", async () => {
  const { readDeployableMain, requireCurrentDeployableRevision } = await import("./release-source-authority.mjs");
  const make = () => {
    const f = fixture();
    const root = "/repos/" + repository;
    const owner = { login: "princessdardan", id: 8996309 };
    const repo = { full_name: repository, id: 1114139712, private: false, owner, default_branch: "main" };
    const responses = new Map([[root, repo]]);
    for (const [index, revision] of [firstDocs, secondDocs].entries()) {
      const number = 51 + index;
      const document = f.revisions[revision];
      const [base, head] = document.parents.map(parent => parent.sha);
      const branch = "codex/documentation-" + number;
      document.committer = { login: "web-flow", id: 19864447 };
      document.commit.committer = { name: "GitHub", email: "noreply@github.com" };
      document.commit.verification = { verified: true, reason: "valid", signature: "-----BEGIN PGP SIGNATURE-----\nfixture",
        payload: "fixture", verified_at: "2026-01-01T00:10:00Z" };
      const pull = { number, merge_commit_sha: revision, state: "closed", merged: true, draft: false,
        merged_by: owner, base: { ref: "main", sha: base, repo }, head: { ref: branch, sha: head, repo },
        merged_at: "2026-01-01T00:10:00Z", closed_at: "2026-01-01T00:10:00Z" };
      responses.set(root + "/commits/" + revision + "/pulls?per_page=100", [pull]);
      responses.set(root + "/pulls/" + number, pull);
    }
    const api = path => responses.has(path) ? Promise.resolve(responses.get(path)) : f.args.api(path);
    return { ...f, api, responses, root };
  };

  assert.equal((await readDeployableMain(make().api, "frontend")).revision, runtime);
  assert.equal((await requireCurrentDeployableRevision(make().api, "frontend", runtime)).commit.sha, secondDocs);
  const replacement = make();
  replacement.trees[sha(18)].tree.push(entry("runtime-config.json", sha(900)));
  await assert.rejects(requireCurrentDeployableRevision(replacement.api, "frontend", runtime), /Deployable source advanced/u);
  const unsigned = make();
  unsigned.revisions[secondDocs].commit.verification.verified = false;
  await assert.rejects(readDeployableMain(unsigned.api, "frontend"));
  const wrongParent = make();
  wrongParent.responses.get(wrongParent.root + "/pulls/52").base.sha = older;
  await assert.rejects(readDeployableMain(wrongParent.api, "frontend"));
  const wrongOwner = make();
  wrongOwner.responses.get(wrongOwner.root + "/pulls/51").merged_by = { login: "different-owner", id: 10 };
  await assert.rejects(readDeployableMain(wrongOwner.api, "frontend"));
});
