import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { academyArchive, academyFilePin, academyImageTag, checkAcademyArchivePin, selectAcademySources } from "../../ops/platform/ephemeral-staging/academy-browser.mjs";
import { phase2ContractManifestBinding } from "../../ops/platform/release.mjs";
import { SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { verifySourceCheckouts } from "../../ops/platform/source-checkout.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");

function run(command, args, extra = {}) {
  return execFileSync(command, args, {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4_000_000, timeout: 120_000, ...extra,
  });
}

export async function preparePrivateAcademyBrowser({ config, candidate, candidateSha256, sourceRoot, nodeArchive, nodeSha256, directory }) {
  const revisions = selectAcademySources(config, candidate);
  if (revisions === undefined) return undefined;
  const frontend = join(sourceRoot, "lash-her-frontend");
  const community = join(sourceRoot, "lash-her-community-api");
  const binding = phase2ContractManifestBinding(frontend, { requireReleased: true });
  verifySourceCheckouts(sourceRoot, candidate.sources, {
    requirePhase2: true, reviewedRevisions: binding.phase2ContractRevisions,
  });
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
  const docker = (args, options) => run("docker", ["--config", dockerConfig, ...args], options);
  docker(["build", "--platform", "linux/amd64", "--provenance=false", "--tag", tag, "--file",
    join(frontend, "ops/platform/ephemeral-staging/Dockerfile.academy-browser"), context], { timeout: 900_000 });
  const raw = join(directory, "academy-browser.tar");
  const fd = openSync(raw, "wx", 0o600);
  try {
    docker(["save", tag], { stdio: ["ignore", fd, "pipe"], timeout: 180_000 });
  } finally {
    closeSync(fd);
  }
  run("gzip", ["--no-name", "-1", raw], { timeout: 180_000 });
  const path = join(directory, academyArchive);
  const pin = {
    version: 1, candidateSha256, revisions, archive: await academyFilePin(path),
    phase2ContractManifestSha256: binding.phase2ContractManifestSha256,
    gatewayRoutesSha256: hash(readFileSync(join(frontend, "ops/gateway/routes.json"))),
    communityMigrationSha256: hash(readFileSync(join(community, "drizzle/0017_academy_notifications.sql"))),
  };
  checkAcademyArchivePin(pin, candidateSha256, revisions);
  return { path, pin };
}
