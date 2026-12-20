import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const helper = fileURLToPath(new URL("./qualify-isolated-runtime.sh", import.meta.url));

for (const [prewarm, verify] of [[0, 0], [0, 13], [19, 0]]) {
  test(`reference worker is isolated and removed with prewarm=${prewarm}, verify=${verify}`, t => {
    const tmp = mkdtempSync(join(tmpdir(), "isolated-runtime-test-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const log = join(tmp, "calls");
    writeFileSync(join(tmp, "docker"), `#!/bin/bash
printf 'docker %s\n' "$*" >> "$CALLS"
if [[ "$2" == create ]]; then echo clean-reference-builder; fi
`, { mode: 0o755 });
    writeFileSync(join(tmp, "node"), `#!/bin/bash
printf 'node %s %s\n' "$BUILDX_BUILDER" "${"$"}{1##*/}" >> "$CALLS"
if [[ "$1" == *prewarm-candidate-runtime.mjs ]]; then exit "$PREWARM"; fi
exit "$VERIFY"
`, { mode: 0o755 });
    const result = spawnSync("bash", [helper, "api", "/source", "a".repeat(40), "/cache", "node", "verify.mjs"],
      { env: { ...process.env, PATH: tmp + delimiter + process.env.PATH, CALLS: log,
        BUILDX_BUILDER: "existing-publisher", P506_PUBLISHER_BUILDER: "existing-publisher",
        PREWARM: String(prewarm), VERIFY: String(verify) }, encoding: "utf8" });
    assert.ifError(result.error);
    assert.equal(result.status, prewarm || verify, result.stderr);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "docker buildx rm existing-publisher",
      "docker buildx create --driver docker-container --driver-opt default-load=true",
      "node clean-reference-builder prewarm-candidate-runtime.mjs",
      ...(prewarm ? [] : ["node clean-reference-builder verify.mjs"]),
      "docker buildx rm clean-reference-builder",
    ]);
  });
}

for (const status of [0, 17]) {
  test(`shared reference cache publishes only after a successful verifier (exit ${status})`, t => {
    const tmp = mkdtempSync(join(tmpdir(), "isolated-cache-test-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const log = join(tmp, "calls"), pool = join(tmp, "platform-native-reference-cache");
    writeFileSync(join(tmp, "docker"), '#!/bin/bash\nif [[ "$2" == create ]]; then echo clean-reference-builder; fi\n', { mode: 0o755 });
    writeFileSync(join(tmp, "node"), `#!/bin/bash
[[ "$NATIVE_REFERENCE_PENDING" == "$SHARED_NATIVE_CACHE_ROOT"/pending.* ]] || exit 2
if [[ "$2" == --publish ]]; then echo published >> "$CALLS"; exit 0; fi
if [[ "$1" == *prewarm-candidate-runtime.mjs ]]; then echo prewarmed >> "$CALLS"; exit 0; fi
echo scanned >> "$CALLS"; exit "$VERIFY"
`, { mode: 0o755 });
    const result = spawnSync("bash", [helper, "api", "/source", "a".repeat(40), "/cache", "node", "verify.mjs"],
      { env: { ...process.env, PATH: tmp + delimiter + process.env.PATH, CALLS: log,
        RUNNER_TEMP: tmp, SHARED_NATIVE_CACHE_ROOT: pool, VERIFY: String(status) }, encoding: "utf8" });
    assert.equal(result.status, status, result.stderr);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["prewarmed", "scanned", ...(status ? [] : ["published"])]);
    assert.deepEqual(readdirSync(pool), []);
  });
}

test("tested archives still use a fresh builder and require the exact checked-out source", t => {
  const tmp = mkdtempSync(join(tmpdir(), "uncached-runtime-test-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const log = join(tmp, "calls");
  writeFileSync(join(tmp, "docker"), '#!/bin/bash\nprintf "docker %s\\n" "$*" >> "$CALLS"\nif [[ "$2" == create ]]; then echo clean-reference-builder; fi\n',
    { mode: 0o755 });
  writeFileSync(join(tmp, "git"), '#!/bin/bash\nprintf "%s\\n" "$FIXTURE_COMMIT"\n', { mode: 0o755 });
  writeFileSync(join(tmp, "node"), '#!/bin/bash\nprintf "node %s %s\\n" "$BUILDX_BUILDER" "$1" >> "$CALLS"\n',
    { mode: 0o755 });
  for (const matches of [true, false]) {
    writeFileSync(log, "");
    const source = "a".repeat(40);
    const result = spawnSync("bash", [helper, "gateway", "/owned-source", source, "--no-reference-cache", "node", "verify.mjs"],
      { env: { PATH: tmp + delimiter + process.env.PATH, CALLS: log, FIXTURE_COMMIT: matches ? source : "b".repeat(40) } });
    assert.equal(result.status, matches ? 0 : 1);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "docker buildx create --driver docker-container --driver-opt default-load=true",
      ...(matches ? ["node clean-reference-builder verify.mjs"] : []),
      "docker buildx rm clean-reference-builder",
    ]);
  }
});
