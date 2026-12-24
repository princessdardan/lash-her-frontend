import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { academyArchive, academyArchiveLimit, academyFilePin, academyImageTag, checkAcademyArchivePin, selectAcademySources } from "./private-ec2-academy-browser.mjs";
import { phase2ContractManifestBinding } from "../../ops/platform/release.mjs";
import { SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { verifySourceCheckouts } from "../../ops/platform/source-checkout.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

const fixtureEnvironment = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" });

function run(command, args, extra = {}) {
  return execFileSync(command, args, {
    env: fixtureEnvironment(),
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4_000_000, timeout: 120_000, ...extra,
  });
}

export async function saveAcademyArchive({ dockerConfig, tag, path, timeout = 360_000, limit = academyArchiveLimit }) {
  const deadline = AbortSignal.timeout(timeout);
  const destination = await open(path, "wx", 0o600);
  let bytes = 0;
  const boundedArchive = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      if (bytes > limit) callback(Object.assign(new Error("Academy archive exceeded its limit"), { code: "ACADEMY_ARCHIVE_LIMIT" }));
      else callback(null, chunk);
    },
  });
  let save;
  let exited;
  let commandError;
  let complete = false;
  try {
    save = spawn("docker", ["--config", dockerConfig, "image", "save", tag], {
      env: fixtureEnvironment(), stdio: ["ignore", "pipe", "ignore"], signal: deadline, killSignal: "SIGKILL",
    });
    exited = new Promise(resolve => {
      save.once("error", error => { commandError = error; });
      save.once("close", (status, signal) => resolve({ status, signal }));
    });
    await pipeline(save.stdout, createGzip({ level: 1 }), boundedArchive, destination.createWriteStream(), { signal: deadline });
    const result = await exited;
    deadline.throwIfAborted();
    if (commandError) throw commandError;
    if (result.status !== 0) throw Object.assign(new Error("Docker image export failed"), result);
    complete = true;
  } catch (error) {
    if (save) {
      save.kill("SIGKILL");
      await exited;
    }
    deadline.throwIfAborted();
    throw error;
  } finally {
    await destination.close();
    if (!complete) await unlink(path);
  }
}

function preparationFailure(error) {
  if (error?.name === "TimeoutError" || error?.code === "ETIMEDOUT") return "timed out";
  if (error?.code === "ACADEMY_ARCHIVE_LIMIT") return "archive limit";
  if (error?.code === "ENOSPC") return "disk full";
  if (error?.code === "ENOENT") return "missing file or executable";
  if (Number.isInteger(error?.status) && error.status > 0 && error.status <= 255) return `process exit ${error.status}`;
  if (error?.signal) return "process terminated";
  return "verification or I/O failure";
}

export async function preparePrivateAcademyBrowser({ checkpoint = () => {}, ...input }) {
  let phase;
  try {
    return await prepareAcademyBrowser(input, value => {
      phase = value;
      checkpoint(value);
    });
  } catch (error) {
    if (phase) checkpoint(`${phase}: ${preparationFailure(error)}`);
    throw error;
  }
}

async function prepareAcademyBrowser({ config, candidate, candidateSha256, sourceRoot, nodeArchive, nodeSha256, directory }, checkpoint) {
  checkpoint("academy-verify-source");
  const revisions = selectAcademySources(config, candidate);
  if (revisions === undefined) return undefined;
  const frontend = join(sourceRoot, "lash-her-frontend");
  const community = join(sourceRoot, "lash-her-community-api");
  const binding = phase2ContractManifestBinding(frontend, { requireReleased: true });
  verifySourceCheckouts(sourceRoot, candidate.sources, {
    requirePhase2: true, reviewedRevisions: binding.phase2ContractRevisions,
  });
  checkpoint("academy-prepare-toolchain");
  assert.match(nodeSha256, /^(?!0{64}$)[a-f0-9]{64}$/u);
  const context = join(directory, "build");
  mkdirSync(join(context, "sources"), { recursive: true, mode: 0o700 });
  // Refuse a symlink or a changed archive before the unprivileged fixture build.
  const node = await academyFilePin(nodeArchive);
  assert.ok(node.bytes < 160 * 1024 ** 2);
  assert.equal(node.sha256, nodeSha256);
  const fixtureNode = join(context, "node.tar.xz");
  copyFileSync(nodeArchive, fixtureNode, constants.COPYFILE_EXCL);
  assert.deepEqual(await academyFilePin(fixtureNode), node);
  checkpoint("academy-stage-source");
  const review = JSON.parse(readFileSync(join(frontend, "contracts/api-integration/p2-candidate/compatibility-review.json")));
  assert.match(review.baseline.revision, /^[a-f0-9]{40}$/u);
  for (const [service, repo] of Object.entries(SOURCE_REPOSITORIES)) {
    const name = repo.split("/")[1];
    const target = join(context, "sources", name);
    run("git", ["init", "--quiet", target]);
    const pins = service === "frontend" ? [revisions.frontend, review.baseline.revision] : [revisions[service]];
    run("git", ["-C", target, "fetch", "--quiet", "--no-tags", join(sourceRoot, name), ...pins]);
    run("git", ["-C", target, "checkout", "--quiet", "--detach", revisions[service]]);
  }
  writeFileSync(join(context, "pins.json"), JSON.stringify(revisions) + "\n", { flag: "wx", mode: 0o600 });
  const tag = academyImageTag(candidate.releaseId);
  const dockerConfig = join(directory, "docker-config");
  mkdirSync(dockerConfig, { mode: 0o700 });
  checkpoint("academy-build-image");
  run("docker", ["--config", dockerConfig, "build", "--platform", "linux/amd64", "--provenance=false", "--tag", tag, "--file",
    join(frontend, "scripts/release-qualification/Dockerfile.academy-browser"), context], { stdio: "ignore", timeout: 900_000 });
  checkpoint("academy-export-image");
  const path = join(directory, academyArchive);
  // Stream the compressed export so the runner never needs an additional uncompressed image tar.
  await saveAcademyArchive({ dockerConfig, tag, path });
  checkpoint("academy-pin-archive");
  const pin = {
    version: 1, candidateSha256, revisions, archive: await academyFilePin(path),
    phase2ContractManifestSha256: binding.phase2ContractManifestSha256,
    gatewayRoutesSha256: hash(readFileSync(join(frontend, "ops/gateway/routes.json"))),
    communityMigrationSha256: hash(readFileSync(join(community, "drizzle/0017_academy_notifications.sql"))),
  };
  checkAcademyArchivePin(pin, candidateSha256, revisions);
  return { path, pin };
}
