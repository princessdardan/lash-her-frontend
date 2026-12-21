import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { documentationOnlyChanges, documentationOnlyEvent } from "./ci-documentation-scope.mjs";

test("documentation scope admits only bounded ordinary documentation deltas", () => {
  const edit = (path, before = "100644", after = "100644") => ({ path, before, after });
  assert.equal(documentationOnlyChanges([edit("AGENTS.md"), edit("docs/ci-scope-measurement.md", "000000")]), true);
  assert.equal(documentationOnlyChanges([edit("docs/api-integration/README.md", "100644", "000000")]), true);
  for (const changes of [[], [null], [edit("docs/runtime.sql")], [edit("docs/arbitrary.md")], [edit("contracts/api-integration/p2-candidate/README.md")], [edit("src/run.md")], [edit("docs/../README.md")],
    [edit("docs/api-integration/baselines/immutable.md")], [edit("README.md", "120000")],
    [edit("docs/symlink.md", "000000", "120000")], [edit("AGENTS.md", "100644", "100755")],
    [edit("docs/replaced.md"), edit("docs/replaced.md")], [edit("docs/new.md"), edit(".github/workflows/ci.yml")],
    Array.from({ length: 301 }, (_, number) => edit(`docs/${number}.md`)),
  ]) assert.equal(documentationOnlyChanges(changes), false);
});

test("only a verified Git checkout and complete PR or main delta can exclude work", t => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-documentation-scope-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-c", "user.name=CI Fixture",
    "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path, body) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), body);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "fixture state");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  write("src/app.ts", "code\n");
  const base = commit();
  write("docs/ci-scope-measurement.md", "scope trial\n");
  const docs = commit();
  const event = { ref: "refs/heads/main", before: base, after: docs, forced: false, deleted: false, created: false };
  assert.equal(documentationOnlyEvent("push", event, cwd), true);
  for (const wrong of [{ forced: true }, { created: true }, { deleted: undefined },
    { before: docs }, { after: base }, { ref: "refs/heads/unknown" }]) {
    assert.equal(documentationOnlyEvent("push", { ...event, ...wrong }, cwd), false);
  }
  assert.equal(documentationOnlyEvent("workflow_dispatch", event, cwd), false);
  const pr = { pull_request: { base: { sha: base }, head: { sha: docs } } };
  assert.equal(documentationOnlyEvent("pull_request", pr, cwd), true);
  const merge = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-p", base, "-p", docs, "-m", "fixture merge");
  git("checkout", "-q", "--detach", merge);
  assert.equal(documentationOnlyEvent("pull_request", pr, cwd), true);
  assert.equal(documentationOnlyEvent("pull_request", { pull_request: { ...pr.pull_request, base: { sha: docs } } }, cwd), false);

  git("checkout", "-q", "--detach", docs);
  write("src/app.ts", "runtime change\n");
  const mixed = commit();
  assert.equal(documentationOnlyEvent("push", { ...event, before: docs, after: mixed }, cwd), false);
  assert.equal(documentationOnlyEvent("push", { ...event, after: mixed }, cwd), false);
  assert.equal(documentationOnlyEvent("pull_request", pr, cwd), false);
  assert.equal(documentationOnlyEvent("pull_request", { pull_request: { ...pr.pull_request, head: { sha: mixed } } }, cwd), false);
  git("checkout", "-q", "--detach", docs);
  git("mv", "src/app.ts", "docs/moved.md");
  const moved = commit();
  assert.equal(documentationOnlyEvent("push", { ...event, before: docs, after: moved }, cwd), false);
  git("checkout", "-q", "--detach", docs);
  symlinkSync("../src/app.ts", join(cwd, "docs/alias.md"));
  const symlink = commit();
  assert.equal(documentationOnlyEvent("push", { ...event, before: docs, after: symlink }, cwd), false);
});
