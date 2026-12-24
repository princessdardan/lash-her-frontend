import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { preparePrivateAcademyBrowser, saveAcademyArchive } from "./private-ec2-academy.mjs";

test("an Academy image export streams one bounded archive and removes failed exports", async t => {
  const directory = await mkdtemp(join(tmpdir(), "academy-image-export-"));
  const originalPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(join(directory, "docker"), `#!/bin/sh
case "$5" in
  passed) printf 'fixture image tar' ;;
  failed) printf 'incomplete image tar'; exit 7 ;;
  slow) exec sleep 10 ;;
esac
`, { mode: 0o700 });
  process.env.PATH = directory + delimiter + originalPath;
  const save = (tag, path, options) => saveAcademyArchive({ dockerConfig: directory, tag, path, ...options });
  const archive = join(directory, "academy-browser.tar.gz");

  await t.test("compresses a successful export and preserves the exclusive file", async () => {
    await save("passed", archive);
    const original = await readFile(archive);
    assert.equal(gunzipSync(original).toString(), "fixture image tar");
    assert.equal((await stat(archive)).mode & 0o777, 0o600);
    await assert.rejects(save("passed", archive), { code: "EEXIST" });
    assert.deepEqual(await readFile(archive), original);
  });

  for (const [failure, tag, options, expected] of [
    ["fails to start", "invalid\0tag", {}, { code: "ERR_INVALID_ARG_VALUE" }],
    ["exits nonzero", "failed", {}, { status: 7 }],
    ["times out", "slow", { timeout: 100 }, { name: "TimeoutError" }],
    ["exceeds the archive limit", "passed", { limit: 10 }, { code: "ACADEMY_ARCHIVE_LIMIT" }],
  ]) {
    await t.test(`removes a failed export when Docker ${failure}`, async () => {
      const partial = join(directory, "partial.tar.gz");
      await assert.rejects(save(tag, partial, options), expected);
      await assert.rejects(stat(partial), { code: "ENOENT" });
    });
  }
});

test("Academy preparation records a fixed phase and failure without exposing invalid inputs", async () => {
  const checkpoints = [];
  await assert.rejects(preparePrivateAcademyBrowser({
    config: '"private-config-value',
    candidate: { sources: Object.fromEntries(["frontend", "course", "community"].map(name => [name, { commit: "a".repeat(40) }])) },
    checkpoint: value => { checkpoints.push(value); },
  }));
  assert.deepEqual(checkpoints, ["academy-verify-source", "academy-verify-source: verification or I/O failure"]);
});
