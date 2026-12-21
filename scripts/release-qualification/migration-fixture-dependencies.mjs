import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const maximumEntries = 200_000;
const maximumBytes = 4 * 1024 ** 3;
const maximumDepth = 32;

function sameEntry(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode &&
    before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

// Digest the actual read-only dependency mount used by the fixture. A package
// lock alone cannot bind generated native files, optional packages or scripts.
export function migrationFixtureDependenciesSha256(directory) {
  const root = resolve(directory);
  assert.ok(lstatSync(root).isDirectory() && realpathSync(root) === root, "Exact owned dependency directory required");
  const prefix = root + sep, deadline = performance.now() + 60_000;
  const digest = createHash("sha256").update("frontend-postgres-fixture-dependencies/v1\n");
  const chunk = Buffer.allocUnsafe(256 * 1024);
  const append = row => digest.update(JSON.stringify(row) + "\n");
  let entries = 0, bytes = 0;
  function visit(path, name, depth) {
    assert.ok(++entries <= maximumEntries && depth <= maximumDepth && performance.now() < deadline,
      "Dependency inventory exceeded its bounds");
    const stat = lstatSync(path);
    const mode = stat.mode & 0o777;
    if (stat.isDirectory()) {
      append([name, "directory", mode]);
      for (const child of readdirSync(path).sort()) visit(join(path, child), name ? name + "/" + child : child, depth + 1);
    } else if (stat.isSymbolicLink()) {
      const target = readlinkSync(path);
      assert.ok(!isAbsolute(target) && resolve(dirname(path), target).startsWith(prefix) && realpathSync(path).startsWith(prefix),
        "Dependency link escapes the fixture mount");
      append([name, "link", target]);
    } else {
      assert.ok(stat.isFile() && bytes + stat.size <= maximumBytes, "Unsupported dependency entry");
      const opened = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        assert.ok(sameEntry(stat, fstatSync(opened)));
        const file = createHash("sha256");
        let length = 0;
        for (let count; (count = readSync(opened, chunk)) > 0;) {
          length += count;
          assert.ok(length <= stat.size && performance.now() < deadline, "Dependency bytes changed or exceeded the time bound");
          file.update(chunk.subarray(0, count));
        }
        assert.ok(length === stat.size && sameEntry(stat, fstatSync(opened)));
        bytes += length;
        append([name, "file", mode, length, file.digest("hex")]);
      } finally { closeSync(opened); }
    }
    assert.ok(sameEntry(stat, lstatSync(path)), "Dependency inventory changed during verification");
  }
  visit(root, "", 0);
  assert.ok(entries > 1, "Dependency inventory is empty");
  return "sha256:" + digest.digest("hex");
}
