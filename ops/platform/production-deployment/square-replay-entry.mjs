import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { closeSync, fsyncSync, openSync, readSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createLocalSquareReplay, inheritedReplayReleaseLock } from "./local-square-replay.mjs";
import { moveSquareReplay, observeSquareReplay, planSquareReplay } from "./replay-ownership.mjs";
import { readRootEvidence, SUCCESSOR_CONFIG } from "./successor-adapter.mjs";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { sha256, stableJson } from "./policy.mjs";

const configuration = "/etc/lash-her/automatic-production";
const ledger = "/var/lib/lash-her/automatic-production";
const releasePattern = /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u;
const deployment = value => /^dpl_[A-Za-z0-9]+$/u.test(value ?? "");
const require = (condition, message) => { if (!condition) throw new Error(message); };
const ledgerQuery = `BEGIN READ ONLY; SET LOCAL statement_timeout='3s'; SELECT json_build_object(
  'cluster', system_identifier::text, 'admitted',(SELECT admitted FROM payment_continuity.processor_control WHERE singleton),
  'activeClaims',(SELECT count(*) FROM payment_continuity.receipts WHERE state='claimed'),
  'unsettled',(SELECT count(*) FROM payment_continuity.receipts WHERE state='held' OR state='pending' AND attempts>0))
  FROM pg_control_system(); COMMIT;`;

function readDatabase() {
  return JSON.parse(execFileSync("/usr/bin/docker", ["--host", "unix:///var/run/docker.sock", "exec", "-u", "postgres",
    "lash-her-production-postgres", "psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "lash_her_frontend_production", "-c", ledgerQuery], {
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C" }, stdio: ["ignore", "pipe", "ignore"], timeout: 5000, maxBuffer: 4096,
  }));
}

function record(root, name, value) {
  const fd = openSync(`${root}/${name}.json`, "wx", 0o600);
  try { writeFileSync(fd, stableJson(value) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  const directory = openSync(root, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

export async function runLocalReplayOperation(action, request, { settings, contract, installation, machine, bootSha256,
  read = readRootEvidence, baseControls, readPaymentLedger = readDatabase, releaseLock, now = Date.now, journal = record }) {
  require(settings.machineIdSha256 === machine && typeof settings.squareReplayReviewPublicKey === "string",
    "Installed Square replay review authority required");
  const publicKey = settings.squareReplayReviewPublicKey;
  const local = baseControls ?? createLocalSquareReplay({ contract, installation, trustKey: publicKey, machine, bootSha256, read, now });
  const controls = { ...local, async observe() {
    const inspected = await local.observe();
    const effects = await readPaymentLedger();
    require(effects.cluster === "7711592703488815152" && effects.admitted === true && effects.activeClaims === inspected.effects.activeClaims &&
      effects.unsettled === inspected.effects.unsettled, "Live Square ledger differs from the local authenticated observer");
    return inspected;
  } };
  if (action === "payment-state") {
    require(deployment(request.expected) && Object.keys(request).length === 1, "Exact replay deployment required");
    const { control } = await controls.observe();
    require(control.active.deployment === request.expected, "Deployment is not the observed replay owner");
    return observeSquareReplay({ contract, publicKey, machine, owner: control.active, controls, now });
  }
  require(["plan", "handoff"].includes(action) && releasePattern.test(request.releaseId) &&
    ["forward", "reverse"].includes(request.direction) && deployment(request.from?.deployment) && deployment(request.to?.deployment) &&
    isDigest(request.requestSha256) && releaseLock, "Exact committed replay transition required");
  releaseLock.verify();
  const path = `${ledger}/${request.releaseId}`;
  const commitment = JSON.parse(read(`${path}/commitment.json`));
  require(commitment.releaseId === request.releaseId && commitment.requestSha256 === request.requestSha256,
    "Replay transition does not belong to the committed attempt");
  const step = request.direction === "forward" ? "writer-and-promotion-intent" : "rollback-intent";
  const intent = JSON.parse(read(`${path}/${step}.json`));
  require(intent.releaseId === request.releaseId && intent.requestSha256 === request.requestSha256 &&
    (request.direction === "forward" ? intent.prior === request.from.deployment && intent.incoming === request.to.deployment :
      intent.target === request.to.deployment && JSON.parse(read(`${path}/writer-and-promotion-verified.json`)).deployment === request.from.deployment),
  "Replay transition is not covered by the retained writer intent");
  const operation = { contract, publicKey, machine, from: request.from, to: request.to, releaseLock, controls, now };
  if (action === "plan") {
    const plan = await planSquareReplay(operation);
    return { originalSha256: plan.oldSha256, plannedSha256: plan.nextSha256 };
  }
  require(isDigest(request.originalSha256) && isDigest(request.plannedSha256), "Exact planned replay transition required");
  return moveSquareReplay({ ...operation, recordIntent: value => {
    require(value.oldSha256 === request.originalSha256 && value.nextSha256 === request.plannedSha256,
      "Replay control changed after promotion planning");
    journal(path, `square-${request.direction}-handoff-intent`, { ...value, requestSha256: request.requestSha256 });
    return value;
  }, sealIntent: (intentValue, result) => journal(path, `square-${request.direction}-handoff-complete`,
    { ...result, from: intentValue.from, to: intentValue.to, requestSha256: request.requestSha256 }) });
}

async function main() {
  const [action] = process.argv.slice(2);
  require(process.argv.length === 3 && process.platform === "linux" && process.arch === "x64" && process.geteuid() === 0 &&
    process.env.LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED === "true", "Local Square replay operator is disabled");
  const read = readRootEvidence;
  const inputs = {
    settings: JSON.parse(read(SUCCESSOR_CONFIG)), contract: JSON.parse(read(`${configuration}/square-replay-contract.json`)),
    installation: JSON.parse(read(`${configuration}/square-replay-installation.json`)),
    machine: sha256(read("/etc/machine-id", "machine-id").toString().trim()),
    bootSha256: sha256(read("/proc/sys/kernel/random/boot_id", "boot-id").toString().trim()),
  };
  if (action === "observe-only") {
    require(process.env.LASH_SUCCESSOR_SQUARE_OBSERVER_ENABLED === "true" && inputs.settings.machineIdSha256 === inputs.machine,
      "Independent Square observer is disabled");
    const observer = createLocalSquareReplay({ ...inputs, trustKey: inputs.settings.squareReplayReviewPublicKey });
    const observerKey = createPrivateKey(process.env.PRODUCTION_SQUARE_OBSERVER_SIGNING_KEY);
    for (;;) {
      try { await observer.publishObservation({ observerKey, readPaymentLedger: readDatabase }); }
      catch { /* The retained observation expires if the independent evidence is unavailable. */ }
      await pause(500);
    }
  }
  require(["plan", "handoff", "payment-state"].includes(action), "Fixed Square replay action required");
  const bytes = Buffer.alloc(96_001);
  let offset = 0;
  while (offset < bytes.length) {
    const count = readSync(0, bytes, offset, bytes.length - offset, null);
    if (!count) break;
    offset += count;
  }
  require(offset < bytes.length, "Bounded replay input required");
  const result = await runLocalReplayOperation(action, JSON.parse(bytes.subarray(0, offset)), {
    ...inputs,
    releaseLock: action === "payment-state" ? undefined : inheritedReplayReleaseLock(),
  });
  process.stdout.write(JSON.stringify(result) + "\n");
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch { process.stderr.write("Local Square replay operation refused or requires reconciliation\n"); process.exitCode = 1; }
}
