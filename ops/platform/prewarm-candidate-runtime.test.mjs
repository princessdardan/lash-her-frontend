import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { runtimeFailure } from "../gateway/runtime/verify.mjs";
import { prewarmRuntimeReferences, publishNativeReferenceCache } from "./prewarm-candidate-runtime.mjs";

function fixture(t, kind) {
  const root = mkdtempSync(join(tmpdir(), "runtime-prewarm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = join(root, "cache"), source = join(root, "source");
  const runtime = join(source, kind === "api" ? "ops/runtime" : "ops/gateway/runtime");
  mkdirSync(runtime, { recursive: true });
  mkdirSync(cache);
  const file = join(runtime, "build-node.sh");
  writeFileSync(file, "source\n", { mode: 0o644 });
  chmodSync(file, 0o644);
  writeFileSync(join(source, "Dockerfile"), "FROM scratch AS node-reference\n");
  writeFileSync(join(cache, "index.json"), "{}\n");
  const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "source");
  const sourceCommit = git("rev-parse", "HEAD").trim();
  const calls = [];
  const execute = (command, args, options) => {
    if (command === "git") return execFileSync(command, args, options);
    calls.push([command, args]);
  };
  return { options: { kind, cache, source, sourceCommit, execute }, file, calls };
}

for (const kind of ["gateway", "migration", "api"]) {
  test(`${kind} prewarms both exact references, importing only its candidate cache`, t => {
    const { options, calls } = fixture(t, kind);
    const { cache, source, sourceCommit } = options;
    prewarmRuntimeReferences(options);
    assert.deepEqual(calls, ["node-reference", "zlib-build"].map(target => ["docker", [
      "buildx", "build", "--platform", "linux/amd64", "--target", target,
      ...(kind === "migration" ? ["-f", join(source, "ops/platform/Dockerfile.frontend-migration"),
        "--build-arg", `FRONTEND_SOURCE_COMMIT=${sourceCommit}`] : []),
      "--output", "type=cacheonly", "--cache-from", `type=local,src=${cache}`,
      kind === "gateway" ? join(source, "ops/gateway") : source,
    ]]));
  });
}

test("prewarm refuses a missing cache, wrong source, or same-byte mode drift before Docker runs", t => {
  const { options, calls, file } = fixture(t, "gateway");
  assert.throws(() => prewarmRuntimeReferences({ ...options, cache: join(options.cache, "missing") }), /MISSING_REFERENCE_BUILD_CACHE/u);
  assert.throws(() => prewarmRuntimeReferences({ ...options, sourceCommit: "b".repeat(40) }), /RUNTIME_REFERENCE_SOURCE_MISMATCH/u);
  chmodSync(file, 0o600);
  assert.throws(() => prewarmRuntimeReferences(options), /RUNTIME_REFERENCE_SOURCE_MODE_MISMATCH/u);
  assert.deepEqual(calls, []);
});

for (const kind of ["gateway", "migration"]) {
  test(`${kind} still prewarms zlib in the isolated builder when using the shared Node image`, t => {
    const { options, calls } = fixture(t, kind);
    const sharedNodeContext = "node-runtime=docker-image://ghcr.io/princessdardan/lash-her-patched-node-runtime@sha256:" + "a".repeat(64);
    assert.throws(() => prewarmRuntimeReferences({ ...options, sharedNodeContext: sharedNodeContext + ":latest" }));
    prewarmRuntimeReferences({ ...options, sharedNodeContext });
    assert.deepEqual(calls.map(([, args]) => args[5]), ["zlib-build"]);
  });
}

function sharedFixture(t) {
  const { options, calls } = fixture(t, "api");
  const pool = join(dirname(options.cache), "native-pool");
  const output = join(dirname(options.cache), "github-output");
  mkdirSync(pool);
  const pending = () => mkdtempSync(join(pool, "pending."));
  const run = (pending, cache, refuseImport = false, source = options.source, sourceCommit = options.sourceCommit) =>
    prewarmRuntimeReferences({ ...options, pool, pending, cache, source, sourceCommit,
    execute(program, args, settings) {
      if (program !== "docker") return options.execute(program, args, settings);
      options.execute(program, args, settings);
      if (refuseImport && args.includes("--cache-from")) throw new Error("Owned local-cache failure");
      if (args.includes("--cache-to")) {
        const value = args[args.indexOf("--cache-to") + 1];
        assert.match(value, /mode=max$/u);
        const destination = value.slice("type=local,dest=".length, -",mode=max".length);
        mkdirSync(destination);
        writeFileSync(join(destination, "index.json"), "{}\n");
      }
    },
  });
  return { pool, pending, output, run, calls, cache: options.cache, missing: join(options.cache, "absent") };
}

test("all-reuse runs compile cold once per compatible stage and import only published native caches", t => {
  const f = sharedFixture(t), first = f.pending(), unverified = f.pending(), verified = f.pending();
  f.run(first, f.missing);
  f.run(unverified, f.missing);
  assert.equal(f.calls.length, 4);
  assert.ok(f.calls.every(([, args]) => !args.includes("--cache-from") && args.includes("--cache-to")));
  assert.ok(readdirSync(f.pool).every(name => name.startsWith("pending.")));
  publishNativeReferenceCache(f.pool, first, f.output);
  f.run(verified, f.missing);
  assert.ok(f.calls.slice(4).every(([, args]) => args.includes("--cache-from") && !args.includes("--cache-to")));
  const outputs = readFileSync(f.output, "utf8");
  assert.match(outputs, /node_reference_cache=.*node-reference-[a-f0-9]{64}/u);
  assert.match(outputs, /zlib_build_cache=.*zlib-build-[a-f0-9]{64}/u);
});

test("a mixed run seeds intermediate caches from its fresh build and safely retries a bad import", t => {
  const f = sharedFixture(t), fresh = f.pending();
  f.run(fresh, f.cache);
  assert.ok(f.calls.every(([, args]) => args.includes(`type=local,src=${f.cache}`) && args.includes("--cache-to")));
  publishNativeReferenceCache(f.pool, fresh, f.output);
  f.run(f.pending(), f.missing, true);
  assert.deepEqual(f.calls.slice(2).map(([, args]) => [args[5], args.includes("--cache-from"), args.includes("--cache-to")]),
    [["node-reference", true, false], ["node-reference", false, false],
      ["zlib-build", true, false], ["zlib-build", false, false]]);
});

test("the actual Course and Community Node stages share a verified cache while their zlib stages remain separate", {
  skip: !process.env.PHASE2_TEST_COURSE_SOURCE || !process.env.PHASE2_TEST_COMMUNITY_SOURCE,
}, t => {
  const f = sharedFixture(t), course = process.env.PHASE2_TEST_COURSE_SOURCE, community = process.env.PHASE2_TEST_COMMUNITY_SOURCE;
  const commit = cwd => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const first = f.pending();
  f.run(first, f.missing, false, course, commit(course));
  publishNativeReferenceCache(f.pool, first, f.output);
  const next = f.pending();
  f.run(next, f.missing, false, community, commit(community));
  assert.deepEqual(f.calls.slice(2).map(([, args]) => [args[5], args.includes("--cache-from"), args.includes("--cache-to")]),
    [["node-reference", true, false], ["zlib-build", false, true]]);

  const fixtureSource = mkdtempSync(join(tmpdir(), "libc6-cache-invalidation-"));
  t.after(() => rmSync(fixtureSource, { recursive: true, force: true }));
  cpSync(join(course, "Dockerfile"), join(fixtureSource, "Dockerfile"));
  mkdirSync(join(fixtureSource, "ops"));
  cpSync(join(course, "ops/runtime"), join(fixtureSource, "ops/runtime"), { recursive: true });
  const converter = join(fixtureSource, "ops/runtime/conversion-scope.c");
  writeFileSync(converter, readFileSync(converter, "utf8") + "\n/* Changed fixture bytes. */\n");
  const git = (...args) => execFileSync("git", args, { cwd: fixtureSource, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("add", ".");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", "commit", "-qm", "source");
  f.run(f.pending(), f.missing, false, fixtureSource, commit(fixtureSource));
  const [, changedNode] = f.calls.at(-2);
  assert.equal(changedNode[5], "node-reference");
  assert.equal(changedNode.includes("--cache-from"), false);
});

test("public verifier reports matching-field digest pairs without printing arbitrary error contents", () => {
  const candidate = "a".repeat(64), reference = "b".repeat(64);
  for (const [reason, field] of [
    ["NODE_REFERENCE_RECEIPT_MISMATCH", "nodeSha256"],
    ["ZLIB_REFERENCE_RECEIPT_MISMATCH", "librarySha256"],
  ]) {
    assert.throws(() => assert.deepEqual({ [field]: candidate, credentials: "unprinted fixture data" },
      { [field]: reference }, reason), error => {
      assert.deepEqual(runtimeFailure(error), { reason, field, candidate, reference });
      return true;
    });
  }
  assert.deepEqual(runtimeFailure(new Error("synthetic-private-diagnostic")), { reason: "RUNTIME_EVIDENCE_OR_SCAN_REFUSED" });
});
