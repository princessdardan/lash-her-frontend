#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// This entry is copied intact to the pinned libexec path. It has no checkout
// or package dependencies and implements only the source-backed capabilities.
const services = ["frontend", "course", "community"];
const prefix = "ghcr.io/princessdardan/lash-her-platform-";
const repositories = { frontend: "lash-her-frontend", course: "lash-her-course-api", community: "lash-her-community-api" };
const require = (condition, message) => { if (!condition) throw new Error(message); };
const sha = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const releaseId = /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u;
const capabilities = ["inspect", "read-migration-sql", "migrate", "install-api-runtime", "rollback-apis", "stage-pair", "stage-qualified-executable"];
const sourceLabel = "com.lashher.source.revision";
const repoLabel = "com.lashher.source.repository";
const installRoot = "/usr/local/libexec/lash-her/automatic-production";
const squareClosure = ["production-deployment/square-replay-entry.mjs", "production-deployment/local-square-replay.mjs",
  "production-deployment/replay-ownership.mjs", "successor_transfer.py", "frontend_transfer.py", "automatic_production_promotion.py",
  "frontend-admission.sql"];
function imagePin(service, image) {
  const imagePrefix = `${prefix}${service}-migration@sha256:`;
  return typeof image === "string" && image.startsWith(imagePrefix) && digest.test(image.slice(imagePrefix.length));
}
const readSql = `
  const fs = require("node:fs");
  const path = "/app/drizzle/" + process.argv[1] + ".sql";
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size < 1 || info.size > 64000) throw Error("Bounded migration file required");
    const bytes = fs.readFileSync(fd);
    if (bytes.length !== info.size) throw Error("Migration file changed");
    process.stdout.write(bytes);
  } finally { fs.closeSync(fd); }
`;

export function runSuccessorDriver(action, input, docker = argv => execFileSync("/usr/bin/docker",
  ["--host", "unix:///var/run/docker.sock", ...argv], { env: { PATH: "/usr/bin:/bin", HOME: "/root", LANG: "C" },
    stdio: ["ignore", "pipe", "ignore"], maxBuffer: 128_000, timeout: 15_000 })) {
  if (action === "inspect") {
    const { binding, staging } = input;
    require(releaseId.test(binding?.releaseId) && staging?.kind === "accepted-staging-bundle-inputs" &&
      staging.version === 1 && binding.releaseId === staging.releaseId && binding.launchNonce === staging.launchNonce &&
      digest.test(staging.stagingReceiptSha256) && digest.test(staging.acceptanceSha256) && digest.test(staging.candidateSha256) &&
      binding.acceptanceSha256 === staging.acceptanceSha256 && binding.candidateSha256 === staging.candidateSha256 &&
      services.every(service => sha.test(binding.sources?.[service]?.commit) &&
        staging.sources?.[service]?.commit === binding.sources[service].commit &&
        imagePin(service, binding.images?.[`${service}Migration`]) &&
        staging.images?.[`${service}Migration`] === binding.images?.[`${service}Migration`] &&
        binding.images?.[`${service}Migration`] === staging.syntheticMigrations?.[service]?.image &&
        Number.isSafeInteger(staging.syntheticMigrations?.[service]?.applied) && staging.syntheticMigrations[service].applied > 0),
    "Verified staging bundle inputs required");
    return { capabilities, scope: "source-inspection" };
  }
  require(action === "read-migration-sql", "Successor mutation capability unavailable");
  const { service, tag, sourceCommit, image } = input;
  require(["course", "community"].includes(service) && /^[0-9]{4}_[a-z0-9_]{1,100}$/u.test(tag ?? "") &&
    sha.test(sourceCommit) && imagePin(service, image), "Exact API migration input required");
  const inspected = JSON.parse(docker(["image", "inspect", "--platform", "linux/amd64", image]));
  const metadata = inspected[0];
  require(inspected.length === 1 && Array.isArray(metadata.RepoDigests) && metadata.RepoDigests.includes(image) &&
    metadata.Os === "linux" && metadata.Architecture === "amd64" &&
    /^sha256:[a-f0-9]{64}$/u.test(metadata.Id) && metadata.Config?.Labels?.[sourceLabel] === sourceCommit &&
    metadata.Config.Labels[repoLabel] === `https://github.com/princessdardan/${repositories[service]}.git`,
  "Cached API migration image producer differs");
  const bytes = docker(["run", "--rm", "--pull=never", "--network=none", "--platform=linux/amd64", "--read-only",
    "--user=65532:65532", "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--pids-limit=16", "--memory=128m",
    "--entrypoint=node", metadata.Id, "-e", readSql, tag]);
  require(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= 64_000, "Bounded API migration SQL required");
  return { bytesBase64: bytes.toString("base64") };
}

function installedFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    require(stat.isFile() && stat.uid === 0 && stat.nlink === 1 && !(stat.mode & 0o022) && stat.size > 0 && stat.size <= 2_000_000,
      "Reviewed local successor input required");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function installedReplayAction(action, payload) {
  require(process.env.LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED === "true" &&
    ["payment-state", "transfer-and-promote", "rollback"].includes(action), "Local successor replay is disabled");
  const { squareReplayInstallationSha256: pins } = JSON.parse(installedFile("/etc/lash-her/automatic-production/operator.json"));
  require(Object.keys(pins ?? {}).length === squareClosure.length && squareClosure.every(file => digest.test(pins[file]) &&
    createHash("sha256").update(installedFile(`${installRoot}/${file}`)).digest("hex") === pins[file]), "Installed replay closure differs");
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C", LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED: "true" };
  const observe = action === "payment-state";
  return JSON.parse(execFileSync(observe ? "/usr/local/bin/node" : "/usr/bin/python3",
    observe ? [`${installRoot}/production-deployment/square-replay-entry.mjs`, "payment-state"] :
      ["-I", `${installRoot}/successor_transfer.py`, action === "rollback" ? "reverse" : "forward"], {
      input: JSON.stringify(payload), maxBuffer: 96_000, timeout: observe ? 25_000 : action === "rollback" ? 285_000 : 210_000,
      env: observe ? env : { ...env, PRODUCTION_SUCCESSOR_VERCEL_TOKEN: process.env.PRODUCTION_SUCCESSOR_VERCEL_TOKEN },
      stdio: ["pipe", "pipe", "ignore", ...(observe ? [] : [3])],
    }));
}

function main() {
  require(process.argv.length === 3 && process.env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED === "true" &&
    process.platform === "linux" && process.arch === "x64" && process.geteuid() === 0, "Successor driver disabled");
  const raw = Buffer.alloc(96_001);
  let length = 0;
  while (length < raw.length) {
    const size = readSync(0, raw, length, raw.length - length, null);
    if (!size) break;
    length += size;
  }
  require(length < raw.length, "Bounded successor driver request required");
  const self = openSync(process.argv[1], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(self);
    require(stat.isFile() && stat.uid === 0 && !(stat.mode & 0o022) &&
      createHash("sha256").update(readFileSync(self)).digest("hex") === process.env.LASH_SUCCESSOR_DRIVER_SHA256,
    "Exact installed driver bytes required");
  } finally { closeSync(self); }
  const action = process.argv[2], payload = JSON.parse(raw.subarray(0, length));
  const credentials = action === "migrate" ? {
    FRONTEND_PROD_MIGRATION_DATABASE_URL: process.env.FRONTEND_PROD_MIGRATION_DATABASE_URL,
    COURSE_PROD_DATABASE_URL: process.env.COURSE_PROD_DATABASE_URL, COMMUNITY_PROD_DATABASE_URL: process.env.COMMUNITY_PROD_DATABASE_URL,
  } : {};
  let reply = ["payment-state", "transfer-and-promote", "rollback"].includes(action) ? installedReplayAction(action, payload) :
    action === "migrate" ? JSON.parse(execFileSync("/usr/bin/python3",
    ["-I", "/usr/local/libexec/lash-her/automatic-production/successor_migration.py"], {
      input: JSON.stringify(payload), maxBuffer: 96_000, timeout: 340_000,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C",
        LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED: process.env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED, ...credentials },
      stdio: ["pipe", "pipe", "ignore", 3],
    })) : ["install-api-runtime", "rollback-apis"].includes(action) ? JSON.parse(execFileSync("/usr/bin/python3",
    ["-I", "/usr/local/libexec/lash-her/automatic-production/successor_runtime.py", action], {
      input: JSON.stringify(payload), maxBuffer: 96_000, timeout: 340_000,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C",
        LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED: process.env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED },
      stdio: ["pipe", "pipe", "ignore", 3],
    })) : action === "stage-pair" ? JSON.parse(execFileSync("/usr/bin/python3",
    ["-I", "/usr/local/libexec/lash-her/automatic-production/successor_frontend.py"], {
      input: JSON.stringify(payload), maxBuffer: 96_000, timeout: 340_000,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C",
        LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED: process.env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED,
        PRODUCTION_SUCCESSOR_FRONTEND_DATABASE_URL: process.env.PRODUCTION_SUCCESSOR_FRONTEND_DATABASE_URL,
        PRODUCTION_SUCCESSOR_RELAY_LANE_A_PROOF: process.env.PRODUCTION_SUCCESSOR_RELAY_LANE_A_PROOF,
        PRODUCTION_SUCCESSOR_RELAY_LANE_B_PROOF: process.env.PRODUCTION_SUCCESSOR_RELAY_LANE_B_PROOF,
        PRODUCTION_VERCEL_READ_TOKEN: process.env.PRODUCTION_VERCEL_READ_TOKEN,
        PRODUCTION_SUCCESSOR_VERCEL_BYPASS: process.env.PRODUCTION_SUCCESSOR_VERCEL_BYPASS },
      stdio: ["pipe", "pipe", "ignore", 3],
    })) : runSuccessorDriver(action, payload);
  if (action === "inspect" && process.env.LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED === "true" && payload.expectedReplayOwner) {
    const verified = installedReplayAction("payment-state", { expected: payload.expectedReplayOwner });
    require(verified.managedIntake === true && verified.unsettled === 0 && verified.replayOwners?.length === 1 &&
      verified.replayOwners[0] === payload.expectedReplayOwner, "Live replay service capability is unverified");
    reply = { ...reply, capabilities: [...reply.capabilities, "payment-state", "transfer-and-promote", "rollback"] };
  }
  process.stdout.write(JSON.stringify(reply) + "\n");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main(); }
  catch { process.stderr.write("Successor driver refused the operation\n"); process.exitCode = 1; }
}
