import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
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

test("private qualification uses distinct lookup and completion tags for owner redelivery", t => {
  const scratch = mkdtempSync(join(tmpdir(), "qualification-delivery-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = "ghcr.io/princessdardan/lash-her-private-course-migration";
  const tuple = "1".repeat(64);
  const sealed = `sha256:${"2".repeat(64)}`;
  const eventFile = join(scratch, "event.json");
  const recordedTag = join(scratch, "published-tag");
  const lookup = join(scratch, "lookup");
  const output = join(scratch, "output");
  writeFileSync(join(scratch, "gh"), `#!/bin/bash
printf '%s\\n' '{"name":"lash-her-private-course-migration","package_type":"container","visibility":"private","owner":{"id":8996309}}'
`, { mode: 0o700 });
  writeFileSync(join(scratch, "oras"), `#!/bin/bash
set -eu
case "$1" in
  resolve)
    if [[ "$2" == *:qualification-sealed-* ]]; then
      printf '%s\\n' "$SEALED"
    elif [[ -f "$PUBLISHED" && "$2" == "$(<"$PUBLISHED")" ]]; then
      printf '%s\\n' "$SEALED"
    else
      printf '%s\\n' "$2" > "$LOOKUP"
      printf 'Error response from registry: failed to resolve digest: %s: not found\\n' "$2" >&2
      exit 1
    fi ;;
  tag)
    [[ "$2" == "$REPO@$SEALED" ]]
    printf '%s:%s\\n' "$REPO" "$3" > "$PUBLISHED" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const run = (event, delivery, operation) => {
    for (const path of [lookup, output, recordedTag]) rmSync(path, { force: true });
    writeFileSync(eventFile, JSON.stringify({ inputs: { hint_delivery: delivery } }));
    const path = fileURLToPath(new URL("./private-qualification-custody.sh", import.meta.url));
    const course = "princessdardan/lash-her-course-api";
    const revision = "a".repeat(40);
    const native = event === "workflow_run";
    return spawnSync("/bin/bash", [path, operation, "sealed", scratch, ...(operation === "record" ? [sealed] : [])], {
      encoding: "utf8",
      env: { PATH: `${scratch}:${process.env.PATH}`, RUNNER_TEMP: scratch, GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventFile, GITHUB_REPOSITORY: course,
        GITHUB_REPOSITORY_ID: "1296925924", GITHUB_REPOSITORY_OWNER_ID: "8996309", GITHUB_REF: "refs/heads/main",
        GITHUB_WORKFLOW_REF: `${course}/.github/workflows/private-release-qualification.yml@refs/heads/main`,
        GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_ID: "501", GITHUB_SHA: revision, GITHUB_WORKFLOW_SHA: revision,
        GITHUB_ACTOR_ID: native ? "8996309" : "902", GITHUB_TRIGGERING_ACTOR: native ? "princessdardan" : "fixture[bot]",
        RUNNER_ENVIRONMENT: "github-hosted", PRIVATE_QUALIFICATION_AUTO_ENABLED: "true",
        PRIVATE_AUTO_TUPLE: `sha256:${tuple}`, PRIVATE_QUALIFICATION_HINTS_ENABLED: "true", PRIVATE_QUALIFICATION_HINT_BOT_ID: "902",
        SEALED: sealed, REPO: repo, PUBLISHED: recordedTag, LOOKUP: lookup },
    });
  };
  for (const [event, delivery, prefix] of [
    ["workflow_run", undefined, "qualification-auto"],
    ["workflow_dispatch", "automatic", "qualification-auto"],
    ["workflow_dispatch", "owner-redelivery", "qualification-owner-redelivery"],
  ]) {
    const wanted = `${repo}:${prefix}-${tuple}\n`;
    const find = run(event, delivery, "find");
    assert.equal(find.status, 0, find.stderr);
    assert.equal(readFileSync(lookup, "utf8"), wanted);
    assert.equal(readFileSync(output, "utf8"), "present=false\n");
    const record = run(event, delivery, "record");
    assert.equal(record.status, 0, record.stderr);
    assert.equal(readFileSync(recordedTag, "utf8"), wanted);
  }
  assert.notEqual(run("workflow_dispatch", "", "find").status, 0);
});
