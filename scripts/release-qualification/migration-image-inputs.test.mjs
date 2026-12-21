import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fixtureSourceProjection } from "./migration-fixture-source.mjs";
import { migrationImageRecipe } from "../../ops/platform/artifact-build-inputs.mjs";
import { frontendMigrationFixtureInputFingerprint, frontendMigrationFixtureTransition, migrationImageInputFingerprint, retainedFixtureTransition } from "./migration-image-inputs.mjs";

test("migration equivalence tracks exact image inputs, not an unrelated application revision", t => {
  const template = fileURLToPath(new URL("../../", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "migration-image-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "lash-her-frontend");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-c", "user.name=Image Fixture",
    "-c", "user.email=image@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "owned input fixture");
    return git("rev-parse", "HEAD");
  };

  git("init", "-q");
  const component = "frontendMigration";
  const recipe = migrationImageRecipe(component);
  const policy = [".github/workflows/ci.yml", ".github/workflows/frontend-release-images.yml",
    "scripts/release-qualification", "ops/platform/artifact-build-inputs.mjs", "ops/platform/artifact-candidate.mjs",
    "ops/platform/prewarm-candidate-runtime.mjs", "ops/platform/qualify-isolated-runtime.sh"];
  for (const path of [...recipe.inputs, ...policy, "drizzle/001.sql"]) {
    const local = join(template, path);
    let directory = false;
    try { directory = statSync(local).isDirectory(); } catch { /* Only the SQL fixture may be new. */ }
    write(directory ? path + "/fixture" : path, "reviewed content\n");
  }
  copyFileSync(join(template, recipe.file), join(repo, recipe.file));
  for (const path of ["contracts/api-integration/v1/manifest.json", "contracts/api-integration/p2-candidate/manifest.json"]) {
    write(path, "fixture contract bundle\n");
  }
  const selected = commit();
  const fingerprint = revision => migrationImageInputFingerprint(root, component, { frontend: revision });
  const baseline = fingerprint(selected);
  write("src/app/(site)/layout.tsx", "{/* presentation comment */}\n");
  assert.equal(fingerprint(commit()), baseline);

  for (const path of [".dockerignore", recipe.file + ".dockerignore", "drizzle/001.sql", "ops/gateway/runtime/fixture",
    "ops/platform/frontend-migration.mjs", "ops/platform/frontend-migration-deps/fixture",
    "contracts/api-integration/p2-candidate/manifest.json", ".github/workflows/frontend-release-images.yml"]) {
    git("checkout", "-q", "--detach", selected);
    write(path, "changed entry\n");
    assert.notEqual(fingerprint(commit()), baseline, path);
  }

  git("checkout", "-q", "--detach", selected);
  write(recipe.file, "FROM scratch\n");
  assert.throws(() => fingerprint(commit()), /reviewed input closure/u);
  git("checkout", "-q", "--detach", selected);
  const source = "ops/platform/frontend-migration.mjs";
  rmSync(join(repo, source));
  assert.throws(() => fingerprint(commit()), /input path missing/u);
  git("checkout", "-q", "--detach", selected);
  rmSync(join(repo, source));
  symlinkSync("frontend-image.mjs", join(repo, source));
  assert.throws(() => fingerprint(commit()), { code: "ERR_ASSERTION" });
});

test("fixture inputs preserve API-only reuse and bind the actual mounted frontend tree and toolchain", async t => {
  const root = mkdtempSync(join(tmpdir(), "migration-fixture-inputs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const frontend = join(root, "lash-her-frontend");
  const course = join(root, "lash-her-course-api");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args],
  { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (directory, path, bytes) => {
    mkdirSync(dirname(join(directory, path)), { recursive: true });
    writeFileSync(join(directory, path), bytes);
  };
  const commit = repo => {
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "owned fixture");
    return git(repo, "rev-parse", "HEAD");
  };
  for (const repo of [frontend, course]) {
    mkdirSync(repo);
    git(repo, "init", "-q");
  }
  for (const file of [".github/workflows/ci.yml", ".github/workflows/frontend-release-images.yml",
    "ops/platform/Dockerfile.frontend-migration-test", "ops/staging/first-release.json", "drizzle/001.sql",
    "src/app/(site)/layout.tsx", "scripts/register-server-only-test.mjs", "tsconfig.json", "package.json",
    "package-lock.json", "tools/api-contract-toolchain/package-lock.json",
    "contracts/api-integration/v1/manifest.json", "contracts/api-integration/p2-candidate/manifest.json",
    "contracts/api-integration/course-dispute-resolution.json",
    ...["routes.json", "assessment-attempt.mjs", "lesson-resume-position.mjs", "staging-owner-authoring.mjs",
      "staging-owner-authoring-fixture.json", "staging-review-community.mjs", "staging-review-notifications.mjs"].map(file => `ops/gateway/${file}`)]) {
    write(frontend, file, "fixture\n");
  }
  const layout = "src/app/(site)/layout.tsx";
  const plain = "export default function Layout() {\n  return <>\n    <a>First</a>\n  </>;\n}\n";
  write(frontend, layout, plain);
  write(course, ".github/workflows/private-release-qualification.yml", "fixture\n");
  const selected = {frontend: commit(frontend), course: commit(course)};
  const digest = hex => "sha256:" + hex.repeat(64);
  const observed = {migrationImageDigest: digest("a"), fixtureImageDigest: digest("b"), installedDependenciesSha256: digest("c")};
  const fingerprint = (revisions, evidence = observed) => frontendMigrationFixtureInputFingerprint(root, revisions, evidence);
  const baseline = fingerprint(selected);
  write(course, "src/runtime.ts", "new API service code\n");
  assert.equal(fingerprint({ ...selected, course: commit(course) }), baseline);
  write(frontend, layout, plain.replace("    <a>", "    {/* Jump target. */}\n    <a>"));
  const comments = { ...selected, frontend: commit(frontend) };
  const transition = await frontendMigrationFixtureTransition(root, selected, comments, observed);
  assert.deepEqual(transition.layoutComments, [layout]);
  assert.equal(transition.originalInputsSha256, baseline);
  assert.notEqual(transition.selectedInputsSha256, baseline);
  write(frontend, "src/app/presentation.css", ".jump { color: red; }\n");
  const styles = {...selected, frontend: commit(frontend)};
  await assert.rejects(frontendMigrationFixtureTransition(root, comments, styles, observed), /Fixture file inventory changed/u);
  const projected = {...observed, sourceProjection: fixtureSourceProjection};
  const styleTransition = await frontendMigrationFixtureTransition(root, comments, styles, projected);
  assert.equal(styleTransition.originalInputsSha256, styleTransition.selectedInputsSha256);
  const selection = { original:{commit:comments.frontend}, current:{commit:styles.frontend},
    image:"example@"+observed.migrationImageDigest };
  assert.throws(()=>retainedFixtureTransition(root,comments,styles,observed,selection),/reviewed source projection/u);
  assert.equal(retainedFixtureTransition(root,comments,styles,projected,selection).proof,"signed-migration-selection");

  git(frontend, "checkout", "-q", "--detach", selected.frontend);
  write(frontend, layout, plain.replace("First", "Second"));
  await assert.rejects(frontendMigrationFixtureTransition(root, selected, {...selected, frontend: commit(frontend)}, observed),
    /exceeded inert JSX comments/u);

  for (const file of ["drizzle/001.sql", "src/app/(site)/layout.tsx", "scripts/register-server-only-test.mjs",
    "package-lock.json", "tools/api-contract-toolchain/package-lock.json", "ops/platform/Dockerfile.frontend-migration-test",
    "ops/gateway/staging-review-notifications.mjs", ".github/workflows/ci.yml"]) {
    git(frontend, "checkout", "-q", "--detach", selected.frontend);
    write(frontend, file, "changed mounted or execution input\n");
    assert.notEqual(fingerprint({ ...selected, frontend: commit(frontend) }), baseline, file);
  }
  for (const name of Object.keys(observed)) {
    assert.notEqual(fingerprint(selected, { ...observed, [name]: digest("d") }), baseline);
    assert.throws(() => fingerprint(selected, { ...observed, [name]: undefined }), /Observed exact/u);
  }
  write(course, ".github/workflows/private-release-qualification.yml", "runner changed\n");
  assert.notEqual(fingerprint({ ...selected, course: commit(course) }), baseline);
  git(frontend, "checkout", "-q", "--detach", selected.frontend);
  symlinkSync("package.json", join(frontend, ".npmrc"));
  assert.throws(() => fingerprint({...selected, frontend: commit(frontend) }));
});
