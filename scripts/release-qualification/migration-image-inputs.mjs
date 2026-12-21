import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { artifactHash, isArtifactDigest, migrationImageRecipe, sourceDirectory } from "../../ops/platform/artifact-build-inputs.mjs";
import { isRevision } from "../../ops/platform/source-policy.mjs";
import { fixtureSourceProjection, omittedFixtureStylesheet } from "./migration-fixture-source.mjs";

const frontendPolicy = [".github/workflows/ci.yml", ".github/workflows/frontend-release-images.yml",
  "scripts/release-qualification", "ops/platform/artifact-build-inputs.mjs", "ops/platform/artifact-candidate.mjs",
  "ops/platform/prewarm-candidate-runtime.mjs", "ops/platform/qualify-isolated-runtime.sh"];
const apiPolicy = [".github/workflows/ci.yml", "scripts/private-platform-images.mjs",
  "scripts/private-release-authority.mjs", "scripts/private-image-provenance"];
const contractFiles = ["contracts/api-integration/v1/manifest.json", "contracts/api-integration/p2-candidate/manifest.json"];

function checkedTree(directory, commit, required, optional = [], withBytes = true) {
  assert.ok(isRevision(commit));
  const deadline = performance.now() + 30_000;
  const git = (args, maxBuffer) => {
    const remaining = Math.ceil(deadline - performance.now());
    assert.ok(remaining > 0, "Migration tree fingerprint timed out");
    return execFileSync("git", ["--no-replace-objects", "-C", directory, ...args], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"], timeout: Math.min(10_000, remaining), maxBuffer,
    });
  };
  const paths = [...new Set([...required, ...optional])];
  const output = git(["ls-tree", "-r", "-z", commit, "--", ...paths], 8_000_000);
  const entries = output.toString("utf8").split("\0").filter(Boolean);
  assert.ok(entries.length > 0 && entries.length <= 5_000);
  const files = new Map();
  let total = 0;
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]{40})\t([A-Za-z0-9_./@+()[\],=-]+)$/u.exec(entry);
    assert.ok(match);
    const [, mode, blob, file] = match;
    assert.ok(!files.has(file) && paths.some(path => file === path || file.startsWith(path + "/")));
    if (withBytes) {
      const bytes = git(["cat-file", "blob", blob], 32_000_000);
      total += bytes.length;
      assert.ok(total <= 256_000_000, "Migration image inputs exceeded the fingerprint bound");
      files.set(file, { file, mode, sha256: artifactHash(bytes) });
    } else {
      files.set(file, { file, mode, gitBlob: blob });
    }
  }
  for (const path of required) {
    assert.ok(files.has(path) || [...files.keys()].some(file => file.startsWith(path + "/")), "Migration input path missing");
  }
  return files;
}

// This establishes equivalence of the packaged image inputs only. The signed
// producer, native verification, schema fixture and rollback evidence still
// need independent checks before an existing migration image can be adopted.
export function migrationImageInputFingerprint(sourceRoot, component, revisions) {
  const spec = migrationImageRecipe(component);
  const files = checkedTree(sourceDirectory(sourceRoot, spec.source), revisions[spec.source],
    [...spec.inputs, spec.file, ...(spec.source === "frontend" ? frontendPolicy : apiPolicy)],
    [spec.ignore, spec.file + ".dockerignore"]);
  assert.equal(files.get(spec.file)?.sha256, "sha256:" + spec.sha, "Migration Dockerfile requires a reviewed input closure");
  const contracts = checkedTree(sourceDirectory(sourceRoot, "frontend"), revisions.frontend, contractFiles);
  return artifactHash(JSON.stringify({
    version: 1, component, platform: "linux/amd64",
    files: [...files.values()], contracts: [...contracts.values()],
  }));
}

// Include every tracked mount plus the lockfiles and workflows that prepare
// it. The fixture reads the writer inventory, so the whole src tree is relevant.
const fixturePaths = [
  "ops/platform", "ops/staging/first-release.json", "drizzle", "src", "scripts",
  "tsconfig.json", "package.json", "package-lock.json", "tools/api-contract-toolchain",
  "contracts/api-integration/v1", "contracts/api-integration/p2-candidate",
  "contracts/api-integration/course-dispute-resolution.json",
  ".github/workflows/ci.yml", ".github/workflows/frontend-release-images.yml",
  ...["routes.json", "assessment-attempt.mjs", "lesson-resume-position.mjs", "staging-owner-authoring.mjs",
    "staging-owner-authoring-fixture.json", "staging-review-community.mjs", "staging-review-notifications.mjs"].map(file => `ops/gateway/${file}`),
];

function frontendFixtureInputs(sourceRoot, revisions, observed) {
  const { migrationImageDigest, fixtureImageDigest, installedDependenciesSha256, sourceProjection } = observed ?? {};
  assert.ok([migrationImageDigest, fixtureImageDigest, installedDependenciesSha256].every(isArtifactDigest),
    "Observed exact migration image, fixture image and installed dependencies required");
  const frontend = checkedTree(sourceDirectory(sourceRoot, "frontend"), revisions.frontend, fixturePaths, [".npmrc"], false);
  const course = revisions.course === undefined ? undefined : checkedTree(sourceDirectory(sourceRoot, "course"), revisions.course,
    [".github/workflows/private-release-qualification.yml"], [], false);
  assert.ok(sourceProjection === undefined || sourceProjection === fixtureSourceProjection);
  const inputs = [...frontend.values()].filter(entry => !sourceProjection || !omittedFixtureStylesheet(entry.file));
  return { version: 1, platform: "linux/amd64", postgresMajor: 18, migrationImageDigest, fixtureImageDigest,
    installedDependenciesSha256, ...(sourceProjection ? { sourceProjection } : {}), frontend: inputs, ...(course ? {course: [...course.values()]} : {}) };
}

export function frontendMigrationFixtureInputFingerprint(sourceRoot, revisions, observed) {
  assert.ok(isRevision(revisions.course), "Private fixture workflow revision required");
  return artifactHash(JSON.stringify(frontendFixtureInputs(sourceRoot, revisions, observed)));
}

export function publicFrontendMigrationFixtureInputs(frontendSource, commit, observed) {
  const result = frontendFixtureInputs(dirname(frontendSource), {frontend: commit}, observed);
  return artifactHash(JSON.stringify(result));
}

// Accept only whole-line, empty JSX comment expressions inside presentation
// elements. Verify compiler output as well, including JSX whitespace semantics.
function omitStandaloneJsxComments(ts, file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  assert.equal(parsed.parseDiagnostics.length, 0, "Presentation source could not be parsed");
  const removals = [];
  function visit(node) {
    if (ts.isJsxExpression(node) && !node.expression && node.parent.children?.includes(node) &&
        (ts.isJsxFragment(node.parent) || ts.isJsxElement(node.parent))) {
      const start = node.getStart(parsed);
      const lineStart = source.lastIndexOf("\n", start - 1) + 1;
      const end = source.indexOf("\n", node.end);
      if (end >= 0 && /^[ \t]*$/u.test(source.slice(lineStart, start)) &&
          /^\{\/\*[^\r\n]*\*\/\}$/u.test(source.slice(start, node.end)) &&
          /^[ \t\r]*$/u.test(source.slice(node.end, end))) removals.push([lineStart, end + 1]);
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  const stripped = removals.reverse().reduce((text, [start, end]) => text.slice(0, start) + text.slice(end), source);
  const emit = input => ts.transpileModule(input, {fileName: file, compilerOptions: {removeComments: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX}}).outputText;
  assert.equal(emit(stripped), emit(source), "JSX normalization would change compiled behavior");
  return stripped;
}

async function fixtureTransition(sourceRoot, original, selected, observed) {
  const before = frontendFixtureInputs(sourceRoot, original, observed);
  const after = frontendFixtureInputs(sourceRoot, selected, observed);
  assert.deepEqual(before.course, after.course, "Fixture workflow changed");
  assert.equal(before.frontend.length, after.frontend.length, "Fixture file inventory changed");
  const layoutComments = [];
  let parser;
  const checkout = sourceDirectory(sourceRoot, "frontend");
  const read = blob => execFileSync("git", ["--no-replace-objects", "-C", checkout, "cat-file", "blob", blob], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, maxBuffer: 262_144,
    env: {PATH: process.env.PATH, HOME: process.env.HOME, GIT_OPTIONAL_LOCKS: "0"},
  });
  for (const [index, prior] of before.frontend.entries()) {
    const current = after.frontend[index];
    assert.ok(current.file === prior.file && current.mode === prior.mode, "Fixture file inventory changed");
    if (current.gitBlob === prior.gitBlob) continue;
    assert.ok(layoutComments.length < 16 && current.mode === "100644" &&
      /^src\/app\/\(site\)\/(?:[^/]+\/)*(?:layout|page|loading|error|not-found)\.tsx$/u.test(current.file),
    "Relevant fixture input changed");
    if (!parser) {
      try { parser = (await import("typescript")).default; }
      catch (error) {
        if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
        const locked = createRequire(new URL("../../tools/api-contract-toolchain/package.json",import.meta.url));
        parser = locked("typescript");
      }
      assert.equal(parser.version,"5.9.3","Exact reviewed presentation compiler required");
    }
    assert.equal(omitStandaloneJsxComments(parser, current.file, read(prior.gitBlob)),
      omitStandaloneJsxComments(parser, current.file, read(current.gitBlob)), "Presentation change exceeded inert JSX comments");
    layoutComments.push(current.file);
  }
  return {version: 1, layoutComments,
    originalInputsSha256: artifactHash(JSON.stringify(before)), selectedInputsSha256: artifactHash(JSON.stringify(after))};
}

export function frontendMigrationFixtureTransition(sourceRoot, original, selected, observed) {
  assert.ok(isRevision(original.course) && isRevision(selected.course), "Private fixture workflow revisions required");
  return fixtureTransition(sourceRoot, original, selected, observed);
}

export function publicFrontendMigrationFixtureTransition(frontendSource, originalCommit, selectedCommit, observed) {
  return fixtureTransition(dirname(frontendSource), {frontend: originalCommit}, {frontend: selectedCommit}, observed);
}

export function retainedFixtureTransition(sourceRoot, original, selected, observed, signedSelection) {
  const before = frontendFixtureInputs(sourceRoot,original,observed);
  const after = frontendFixtureInputs(sourceRoot,selected,observed);
  assert.deepEqual(before.course,after.course,"Fixture workflow changed");
  if (signedSelection) {
    assert.equal(observed.sourceProjection,fixtureSourceProjection,
      "Private fixture must have exercised the same reviewed source projection");
    assert.equal(signedSelection.original.commit,original.frontend);
    assert.equal(signedSelection.current.sourceCommit??signedSelection.current.commit,selected.frontend);
    assert.equal(signedSelection.image.split("@")[1],observed.migrationImageDigest);
  } else assert.deepEqual(before,after,"Fixture changes require verified public migration selection");
  return {version:1,proof:signedSelection?"signed-migration-selection":"identical-fixture-tree",
    originalInputsSha256:artifactHash(JSON.stringify(before)),selectedInputsSha256:artifactHash(JSON.stringify(after))};
}
