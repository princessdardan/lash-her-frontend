import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isReviewedNativeRecipe } from "./artifact-build-inputs.mjs";

const targets = ["node-reference", "zlib-build"];
const safePath = path => typeof path === "string" && isAbsolute(path) && !/[,\r\n]/u.test(path);
const byteHash = bytes => createHash("sha256").update(bytes).digest("hex");
const indexPresent = path => existsSync(join(path, "index.json"));

function assertCachePool(pool, pending) {
  assert.ok(safePath(pool) && safePath(pending) && dirname(pending) === pool &&
    /^pending\.[a-zA-Z0-9]+$/u.test(pending.slice(pool.length + 1)) &&
    lstatSync(pool).isDirectory() && lstatSync(pending).isDirectory(), "INVALID_REFERENCE_CACHE_POOL");
}

function referenceStageKey(target, kind, dockerfile, nativeInputs, runtimePath) {
  // The reviewed API recipes have the same Node stage graph and can share
  // its cache even when their zlib and application stages differ. Do not
  // normalize COPY paths or rename BuildKit stages.
  if (target === "node-reference" && isReviewedNativeRecipe(kind, dockerfile)) {
    const stages = dockerfile.toString("utf8").split(/(?=^FROM )/mu).map(stage => stage.trim());
    const graph = ["distroless-node", kind === "api" ? "node-build" : "node-runtime", "libc6-runtime", "node-reference"].map(name =>
      stages.find(stage => stage.split("\n")[0].endsWith(` AS ${name}`)));
    const files = nativeInputs.filter(([path]) => {
      const relative = path.slice(runtimePath.length + 1);
      return ["build-node.sh", "node-inputs.lock.json", "install-libc6.py", "libc6-inputs.lock.json",
        "build-libc6-scope.py", "conversion-scope.c"].includes(relative) || /^[^/]+-cve-[^/]+\.patch$/u.test(relative);
    });
    if (graph.every(Boolean) && files.length >= 2) return { graph, files };
  }
  return { kind, recipe: byteHash(dockerfile), files: nativeInputs };
}

export function prewarmRuntimeReferences({ kind, source, sourceCommit, cache, pool, pending, sharedNodeContext, execute = execFileSync }) {
  assert.ok(["gateway", "migration", "api"].includes(kind));
  assert.match(sourceCommit, /^(?!0+$)[a-f0-9]{40}$/u);
  assert.ok(safePath(cache), "MISSING_REFERENCE_BUILD_CACHE");
  const shared = Boolean(pool || pending);
  if (shared) assertCachePool(pool, pending);
  const local = indexPresent(cache);
  assert.ok(local || shared, "MISSING_REFERENCE_BUILD_CACHE");
  const runtimePath = kind === "api" ? "ops/runtime" : "ops/gateway/runtime";
  // The image verifier independently revalidates the signature and exact
  // target before building node-reference with the selected context.
  if (sharedNodeContext) assert.ok(kind !== "api" && !shared &&
    /^node-runtime=docker-image:\/\/ghcr\.io\/princessdardan\/lash-her-patched-node-runtime@sha256:[a-f0-9]{64}$/u.test(sharedNodeContext));
  const git = (...args) => execute("git", args, { cwd: source, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(git("rev-parse", "HEAD").trim(), sourceCommit, "RUNTIME_REFERENCE_SOURCE_MISMATCH");
  assert.equal(git("status", "--porcelain", "--untracked-files=all", "--", runtimePath), "", "RUNTIME_REFERENCE_SOURCE_CHANGED");
  const files = git("ls-files", "--stage", "-z", "--", runtimePath).split("\0").filter(Boolean);
  assert.ok(files.length > 0, "RUNTIME_REFERENCE_SOURCE_MISSING");
  const nativeInputs = files.map(file => {
    const match = /^(100644|100755) [a-f0-9]{40} 0\t(.+)$/u.exec(file);
    assert.ok(match, "RUNTIME_REFERENCE_SOURCE_MODE_MISMATCH");
    const stat = lstatSync(join(source, match[2]));
    assert.ok(stat.isFile() && (stat.mode & 0o777) === parseInt(match[1].slice(-3), 8),
      "RUNTIME_REFERENCE_SOURCE_MODE_MISMATCH");
    return [match[2], match[1], shared ? byteHash(readFileSync(join(source, match[2]))) : null];
  });
  const context = kind === "gateway" ? join(source, "ops/gateway") : source;
  const recipe = kind === "migration"
    ? ["-f", join(source, "ops/platform/Dockerfile.frontend-migration"), "--build-arg", `FRONTEND_SOURCE_COMMIT=${sourceCommit}`]
    : [];
  const dockerfile = shared ? readFileSync(kind === "migration" ? recipe[1] : join(context, "Dockerfile")) : null;
  const cacheKeys = shared ? Object.fromEntries(targets.map(target => [
    target, `${target}-${byteHash(JSON.stringify({
      platform: "linux/amd64", target, inputs: referenceStageKey(target, kind, dockerfile, nativeInputs, runtimePath),
    }))}`,
  ])) : {};
  for (const target of targets) {
    if (sharedNodeContext && target === "node-reference") continue;
    const build = ["buildx", "build", "--platform", "linux/amd64", "--target", target, ...recipe, "--output", "type=cacheonly"];
    const compatible = shared ? join(pool, cacheKeys[target]) : null;
    const reused = compatible && indexPresent(compatible);
    const staged = shared && !reused ? join(pending, cacheKeys[target]) : null;
    const imports = [local ? cache : null, reused ? compatible : null].filter(Boolean);
    const run = (sources, destination) => execute("docker", [...build,
      ...sources.flatMap(path => ["--cache-from", `type=local,src=${path}`]),
      ...(destination ? ["--cache-to", `type=local,dest=${destination},mode=max`] : []), context],
    { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
    try {
      try { run(imports, staged); }
      catch (error) {
        if (!shared) throw error;
        if (staged) rmSync(staged, { recursive: true, force: true });
        run([], null);
      }
    } catch {
      throw new Error(target === "node-reference" ? "NODE_REFERENCE_PREWARM_FAILED" : "ZLIB_REFERENCE_PREWARM_FAILED");
    }
  }
  if (shared) writeFileSync(join(pending, "plan.json"), JSON.stringify(cacheKeys), { mode: 0o600, flag: "wx" });
}

// Called only after the isolated image reference comparisons and scan pass.
// A failed verification can never make an exported directory visible to a
// later worker. No intermediate layers leave the runner.
export function publishNativeReferenceCache(pool, pending, output) {
  assertCachePool(pool, pending);
  assert.ok(safePath(output), "INVALID_REFERENCE_CACHE_POOL");
  const keys = JSON.parse(readFileSync(join(pending, "plan.json"), "utf8"));
  for (const target of targets) {
    const key = keys[target];
    assert.match(key, new RegExp(`^${target}-[0-9a-f]{64}$`, "u"), "INVALID_REFERENCE_CACHE_POOL");
    const staged = join(pending, key), qualified = join(pool, key);
    if (!indexPresent(qualified) && indexPresent(staged)) renameSync(staged, qualified);
    appendFileSync(output, `${target.replace("-", "_")}_cache=${indexPresent(qualified) ? qualified : ""}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length === 3 && process.argv[2] === "--publish") {
      publishNativeReferenceCache(process.env.SHARED_NATIVE_CACHE_ROOT, process.env.NATIVE_REFERENCE_PENDING, process.env.GITHUB_OUTPUT);
      process.exit(0);
    }
    assert.equal(process.argv.length, 6);
    assert.match(process.env.BUILDX_BUILDER ?? "", /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u);
    const [kind, source, sourceCommit, cache] = process.argv.slice(2);
    prewarmRuntimeReferences({ kind, source: resolve(source), sourceCommit, cache,
      pool: process.env.SHARED_NATIVE_CACHE_ROOT, pending: process.env.NATIVE_REFERENCE_PENDING,
      sharedNodeContext: process.env.SHARED_NODE_CONTEXT });
  } catch (error) {
    const reason = /^(?:MISSING_REFERENCE_BUILD_CACHE|INVALID_REFERENCE_CACHE_POOL|RUNTIME_REFERENCE_SOURCE_[A-Z_]+|(?:NODE|ZLIB)_REFERENCE_PREWARM_FAILED)$/u.test(error?.message ?? "")
      ? error.message : "RUNTIME_REFERENCE_PREWARM_REFUSED";
    console.error(reason);
    process.exitCode = 1;
  }
}
