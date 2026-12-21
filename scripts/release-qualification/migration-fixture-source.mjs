import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { assertSourceCheckout } from "../../ops/platform/source-checkout.mjs";

export const fixtureSourceProjection = "tracked-source-without-css-v1";

export const omittedFixtureStylesheet = path => /^src\/.+\.css$/u.test(path);

export function checkedFixtureObservation(observed) {
  const { migrationImageDigest, fixtureImageDigest, installedDependenciesSha256, sourceProjection } = observed ?? {};
  assert.ok([migrationImageDigest, fixtureImageDigest, installedDependenciesSha256].every(isArtifactDigest));
  assert.ok(sourceProjection === undefined || sourceProjection === fixtureSourceProjection);
  const exact = { migrationImageDigest, fixtureImageDigest, installedDependenciesSha256, ...(sourceProjection ? {sourceProjection} : {}) };
  assert.deepEqual(observed, exact);
  return exact;
}

// Build the mounted tree from the exact checked-out Git inventory. CSS is
// physically absent from the fixture; a runtime path that needs it fails the
// cold exercise. TypeScript writer inventory still sees every source module.
export function prepareMigrationFixtureSource(root, commit, temporaryDirectory) {
  const checkout = realpathSync(root);
  assertSourceCheckout(checkout, commit);
  const tree = execFileSync("git", ["--no-replace-objects", "-C", checkout, "ls-tree", "-r", "-z", commit, "--", "src"],
    {encoding: "utf8", timeout: 15_000, maxBuffer: 8_000_000, stdio: ["ignore", "pipe", "pipe"]});
  const files = tree.split("\0").filter(Boolean).map(row => {
    const entry = /^(?:100644|100755) blob [a-f0-9]{40}\t(src\/[A-Za-z0-9_.@+()[\]/,=-]+)$/u.exec(row);
    assert.ok(entry && !entry[1].split("/").some(segment => !segment || segment === "." || segment === ".."), "Unsupported fixture source entry");
    return entry[1];
  });
  assert.ok(files.length > 0 && files.length <= 5_000 && new Set(files).size === files.length);
  const destination = mkdtempSync(join(realpathSync(temporaryDirectory), "frontend-migration-source-"));
  for (const path of files.filter(path => !omittedFixtureStylesheet(path))) {
    const input = join(checkout, path), output = join(destination, path);
    assert.ok(lstatSync(input).isFile() && realpathSync(input) === input);
    mkdirSync(dirname(output), {recursive: true});
    copyFileSync(input, output);
  }
  return join(destination, "src");
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    assert.equal(process.argv.length, 5);
    console.log(prepareMigrationFixtureSource(...process.argv.slice(2)));
  } catch {
    console.error("Owned migration fixture source projection refused");
    process.exitCode = 1;
  }
}
