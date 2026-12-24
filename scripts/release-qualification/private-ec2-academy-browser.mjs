import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants, createReadStream, lstatSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

export const academyChecks = Object.freeze([
  "Community migration 0017", "Course authoring", "Learner Academy", "Community moderation", "Enrollment support",
]);
export const academyArchive = "academy-browser.tar.gz";
export const academyArchiveLimit = 1536 * 1024 ** 2;
const sha = /^(?!0{64}$)[a-f0-9]{64}$/u;
const imageId = /^sha256:(?!0{64}$)[a-f0-9]{64}$/u;
const names = ["community", "course", "frontend"];

export function academyImageTag(releaseId) {
  assert.match(releaseId, /^p1-[1-9][0-9]{0,19}-1$/u);
  return `lash-academy-browser:${releaseId}`;
}

export function academySourcePins(candidate) {
  const pins = Object.fromEntries(names.map(name => [name, candidate.sources?.[name]?.commit]));
  assert.ok(Object.values(pins).every(commit => /^[a-f0-9]{40}$/u.test(commit ?? "")), "Exact Academy source tuple required");
  return pins;
}

export function selectAcademySources(config, candidate) {
  if (config === undefined || config === "") return undefined;
  const pins = academySourcePins(candidate);
  assert.deepEqual(JSON.parse(config), pins, "Academy profile is reserved for a different release tuple");
  return pins;
}

export async function academyFilePin(path) {
  const stats = lstatSync(path);
  assert.ok(stats.isFile() && stats.nlink === 1 && stats.size > 0 && stats.size <= academyArchiveLimit);
  const digest = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) {
    bytes += chunk.length;
    assert.ok(bytes <= stats.size);
    digest.update(chunk);
  }
  assert.equal(bytes, stats.size);
  return { bytes, sha256: digest.digest("hex") };
}

export function checkAcademyArchivePin(pin, candidateSha256, revisions) {
  assert.equal(pin.version, 1);
  assert.equal(pin.candidateSha256, candidateSha256);
  assert.match(pin.candidateSha256, sha);
  if (revisions) assert.deepEqual(pin.revisions, revisions);
  assert.deepEqual(Object.keys(pin.revisions).sort(), names);
  assert.ok(Object.values(pin.revisions).every(commit => /^[a-f0-9]{40}$/u.test(commit ?? "")));
  assert.match(pin.archive.sha256, sha);
  assert.ok(Number.isSafeInteger(pin.archive.bytes) && pin.archive.bytes > 0 && pin.archive.bytes <= academyArchiveLimit);
  assert.match(pin.phase2ContractManifestSha256, /^sha256:(?!0{64}$)[a-f0-9]{64}$/u);
  assert.match(pin.gatewayRoutesSha256, sha);
  assert.match(pin.communityMigrationSha256, sha);
}

export function checkAcademyHostReceipt(receipt, pin) {
  assert.deepEqual(Object.keys(receipt ?? {}).sort(), [
    "browserReportSha256", "checks", "communityMigrationSha256", "evidence", "gatewayRoutesSha256",
    "phase2ContractManifestSha256", "profile", "revisions", "version",
  ]);
  assert.equal(receipt?.version, 1);
  assert.equal(receipt.profile, "isolated-academy");
  assert.equal(receipt.evidence, "source-browser");
  assert.deepEqual(receipt.revisions, pin.revisions);
  for (const key of ["phase2ContractManifestSha256", "gatewayRoutesSha256", "communityMigrationSha256"]) {
    assert.equal(receipt[key], pin[key]);
  }
  assert.match(receipt.browserReportSha256, sha);
  assert.deepEqual(receipt.checks, academyChecks);
}

export async function runOwnedAcademyBrowser({ base, input, run = execFileSync, checkpoint = () => {} }) {
  const pin = input.academyBrowser;
  if (pin === undefined) return undefined;
  checkAcademyArchivePin(pin, input.candidateSha256);
  assert.equal(pin.revisions.frontend, input.frontendCommit);
  assert.equal(input.launchNonce, process.env.SSM_LaunchNonce, "Academy browser requires the owned bootstrap");
  assert.ok(Date.parse(input.expiresAt) > Date.now() + 25 * 60_000, "Academy fixture cannot outlast its launch");
  checkpoint("academy-archive");
  const archive = join(base, academyArchive);
  assert.deepEqual(await academyFilePin(archive), pin.archive);
  const options = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32_768 };
  const tag = academyImageTag(input.releaseId);
  const existing = run("docker", ["image", "ls", "--quiet", "--filter", `reference=${tag}`], { ...options, timeout: 15_000 });
  assert.equal(existing.trim(), "", "The Academy fixture image already exists on the launch");
  // The owned EC2 host has to decompress and write every fixture image layer.
  checkpoint("academy-image-load");
  run("docker", ["load", "--input", archive], { ...options, timeout: 360_000 });
  checkpoint("academy-image-check");
  const image = run("docker", ["image", "inspect", "--format", "{{.Id}} {{.Os}} {{.Architecture}}", tag],
    { ...options, timeout: 15_000 });
  const [id, os, architecture, extra] = image.trim().split(" ");
  assert.match(id, imageId);
  assert.deepEqual([os, architecture, extra], ["linux", "amd64", undefined]);
  const name = `lash-academy-${input.launchNonce}`;
  let receipt;
  let receiptVerified = false;
  checkpoint("academy-browser");
  try {
    const output = run("docker", ["run", "--rm", "--pull", "never", "--name", name,
      "--network", "none", "--user", "postgres", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--memory", "5g", "--cpus", "2", "--pids-limit", "512", "--shm-size", "512m", id],
    { ...options, timeout: 900_000 });
    checkpoint("academy-receipt");
    receipt = JSON.parse(output);
    checkAcademyHostReceipt(receipt, pin);
    receiptVerified = true;
  } catch (error) {
    if (error?.code === "ETIMEDOUT") checkpoint("academy-browser-timeout");
    throw error;
  } finally {
    if (receiptVerified) checkpoint("academy-browser-cleanup");
    // A timed-out Docker client does not necessarily stop its container.
    const containers = run("docker", ["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"], { ...options, timeout: 15_000 });
    if (containers.trim() === name) run("docker", ["rm", "--force", name], { ...options, timeout: 30_000 });
    else assert.equal(containers.trim(), "");
    run("docker", ["image", "rm", tag], { ...options, timeout: 60_000 });
  }
  return receipt;
}
