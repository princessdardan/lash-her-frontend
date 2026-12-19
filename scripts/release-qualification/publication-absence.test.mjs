import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cases = [
  {
    name: "Docker Buildx frontend publisher",
    path: "../../.github/workflows/frontend-release-images.yml",
    diagnostic: "frontend-existing.error",
    tag: "ghcr.io/princessdardan/lash-her-platform-gateway:frontend-ci-123-1-example",
    prefix: "ERROR: ",
  },
  {
    name: "ORAS private custody publisher",
    path: "./private-qualification-custody.sh",
    diagnostic: "prior.error",
    tag: "ghcr.io/princessdardan/lash-her-private-course-migration:qualification-sealed-123-1-example",
    prefix: "Error response from registry: failed to resolve digest: ",
  },
];

for (const { name, path, tag, prefix, diagnostic } of cases) {
  test(`${name} accepts exact absence without ripgrep and refuses ambiguous errors`, t => {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const lines = source.split("\n").map(line => line.trim());
    const first = lines.findIndex(line => line.startsWith("diagnostic=") && line.includes(diagnostic));
    assert.ok(first >= 0);
    const guard = diagnostic === "prior.error"
      ? source.slice(source.indexOf("missing() {"), source.indexOf('if [[ "$operation" == find')).trim() + '\nmissing "$tag"'
      : lines.slice(first, first + 4).join("\n");
    assert.match(guard, /grep -Eiq/u);
    const scratch = mkdtempSync(join(tmpdir(), "qualification-absence-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true }));
    symlinkSync("/usr/bin/grep", join(scratch, "grep"));
    const execute = value => {
      writeFileSync(join(scratch, diagnostic), value + "\n");
      return spawnSync("/bin/bash", ["-eo", "pipefail", "-c", guard], {
        env: { PATH: scratch, RUNNER_TEMP: scratch, metadata: scratch, tag },
      }).status;
    };
    for (const message of ["not found", "manifest unknown", "manifest unknown: manifest unknown"]) {
      assert.equal(execute(prefix + tag + ": " + message), 0);
    }
    for (const invalid of [
      `${prefix}${tag}-other: not found`, `${prefix}${tag}: unauthorized`,
      `${prefix}${tag}: repository token not found`, `${prefix}${tag}: gateway timeout, manifest unknown`,
      `${prefix}${tag}: not found\nrate-limited`, "network hostname not found", "",
    ]) assert.notEqual(execute(invalid), 0);
  });
}
