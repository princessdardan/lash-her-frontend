import { execFileSync, spawnSync } from "node:child_process";
import { createPublicKey, sign } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { readRootEvidence } from "./successor-adapter.mjs";
import { writePrivateEvidence } from "./recovery-checkpoint.mjs";
import { same, sha256, stableJson, verifyOperatorEnvelope } from "./policy.mjs";
import { reviewSquareReplayContract } from "./replay-ownership.mjs";

export const replayUnit = "lash-her-square-holding-replay.service";
export const replayRoot = "/var/lib/lash-her/automatic-production/square-replay";
const releaseLockPath = "/run/lock/lash-her-release.lock";
const properties = ["LoadState", "ActiveState", "SubState", "FragmentPath", "DropInPaths", "ExecStart", "ExecStop", "Restart",
  "MainPID", "InvocationID", "ExecMainStartTimestampMonotonic", "ControlGroup"];
const require = (condition, message) => { if (!condition) throw new Error(message); };
const safeEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C", SYSTEMD_COLORS: "0", SYSTEMD_PAGER: "" };
const sameSigner = (a, b) => createPublicKey(a).export({ type: "spki", format: "der" }).equals(
  createPublicKey(b).export({ type: "spki", format: "der" }));

export function squareServiceCommand(value, path) {
  const fields = /^\{ (path=([^ ;{}]+) ; argv\[\]=[^\r\n{}]+? ; ignore_errors=no)(?: ; start_time=[^;{}]* ; stop_time=[^;{}]* ; pid=[0-9]+ ; code=[^;{}]* ; status=[^;{}]*)? \}$/u.exec(value);
  require(fields?.[2] === path, "Unreviewed systemd replay command identity");
  return fields[1];
}

function systemctl(args) {
  return execFileSync("/usr/bin/systemctl", args, { env: safeEnv, encoding: "utf8", timeout: 8000, maxBuffer: 32_000,
    stdio: ["ignore", "pipe", "ignore"] });
}

function identity(stat) {
  require(stat.isFile() && stat.uid === 0n && stat.nlink === 1n && (stat.mode & 0o077n) === 0n, "Private replay lock required");
  return sha256(stableJson([String(stat.dev), String(stat.ino)]));
}

function lockFd(fd, path, expected) {
  const verify = () => require(identity(fstatSync(fd, { bigint: true })) === expected &&
    identity(lstatSync(path, { bigint: true })) === expected, "Replay lock file changed");
  verify();
  return { fd, verify };
}

function flock(fd) {
  return spawnSync("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
    stdio: ["ignore", "ignore", "ignore", fd], timeout: 2500,
  }).status;
}

function probeWorkerLock(path, expected) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const lock = lockFd(fd, path, expected);
    const state = flock(fd);
    lock.verify();
    require(state === 0 || state === 1, "Square replay lock could not be observed");
    return state === 1;
  } finally { closeSync(fd); }
}

export function inheritedReplayReleaseLock(fd = 3) {
  const lock = lockFd(fd, releaseLockPath, identity(lstatSync(releaseLockPath, { bigint: true })));
  function verify() {
    lock.verify();
    const other = openSync(releaseLockPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      require(flock(other) === 1 && flock(fd) === 0, "An independently retained release lock is required");
    } finally { closeSync(other); }
  }
  verify();
  return { fd, verify };
}

async function withVerifiedWorkerLock(path, expected, work) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const lock = lockFd(fd, path, expected);
    require(flock(fd) === 0, "The installed replay worker has not released its lock");
    lock.verify();
    return await work(lock);
  } finally { closeSync(fd); }
}

function installedFile(path) {
  const info = lstatSync(path);
  require(realpathSync(path) === path && info.isFile() && info.uid === 0 && info.nlink === 1 && !(info.mode & 0o022),
    "Pinned installed replay file required");
  // Package binaries can exceed ordinary evidence file bounds.
  require(info.size > 0 && info.size <= 64 * 1024 ** 2, "Installed replay file exceeds bounds");
  return execFileSync("/usr/bin/sha256sum", ["--", path], { env: safeEnv, encoding: "utf8", timeout: 4000,
    stdio: ["ignore", "pipe", "ignore"] }).split(" ")[0];
}

function processFacts(pid) {
  const cgroup = execFileSync("/usr/bin/cat", [`/proc/${pid}/cgroup`], { env: safeEnv, encoding: "utf8", timeout: 3000, maxBuffer: 4096 });
  return { executable: readlinkSync(`/proc/${pid}/exe`), cgroup: cgroup.trim() };
}

function systemdObservation(run) {
  const rows = run(["show", "--no-pager", ...properties.map(name => `--property=${name}`), "--", replayUnit]).trimEnd().split("\n");
  const entries = rows.map(row => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)]);
  require(entries.length === properties.length && new Set(entries.map(([name]) => name)).size === properties.length &&
    entries.every(([name]) => properties.includes(name)), "Complete replay service properties required");
  return Object.fromEntries(entries);
}

export function createLocalSquareReplay({ contract, installation, trustKey, machine, bootSha256,
  read = readRootEvidence, run = systemctl, fileDigest = installedFile, processIdentity = processFacts,
  withFlock = withVerifiedWorkerLock, lockIdentity = path => identity(lstatSync(path, { bigint: true })),
  probeLock = probeWorkerLock, replace = writePrivateEvidence, now = Date.now, wait = delay }) {
  const review = () => {
    const reviewed = reviewSquareReplayContract(contract, trustKey, machine, now());
    const config = verifyOperatorEnvelope(installation, trustKey, "production-square-replay-installation");
    require(config.version === 1 && config.machine === machine && config.contractSha256 === sha256(stableJson(contract)) &&
      config.protocol === "systemd-drain-with-signed-readback-v1" && isDigest(bootSha256) &&
      [config.execStartSha256, config.execStopSha256, config.interpreterSha256, config.stopFileSha256].every(isDigest) &&
      /^\/(?:etc|usr\/lib|lib)\/systemd\/system\/lash-her-square-holding-replay\.service$/u.test(config.unitFile) &&
      /^\/usr\/local\/libexec\/lash-her\/[a-z0-9._/-]+$/u.test(config.workerFile) && !config.workerFile.split("/").includes("..") &&
      /^\/(?:usr\/bin|usr\/local\/bin)\/[a-z0-9._-]+$/u.test(config.interpreter) &&
      /^\/usr\/local\/libexec\/lash-her\/[a-z0-9._/-]+$/u.test(config.stopFile) && !config.stopFile.split("/").includes("..") &&
      typeof config.observerPublicKey === "string" && !sameSigner(config.observerPublicKey, trustKey),
    "Reviewed installation and explicit replay control contract required");
    require(fileDigest(config.unitFile) === reviewed.unitSha256 && fileDigest(config.workerFile) === reviewed.workerSha256 &&
      fileDigest(config.interpreter) === config.interpreterSha256 && fileDigest(config.stopFile) === config.stopFileSha256 &&
      fileDigest(`${replayRoot}/intake.json`) === reviewed.managedIntakeSha256 &&
      sha256(`${replayRoot}/control.json`) === reviewed.controlFileSha256 &&
      lockIdentity(`${replayRoot}/worker.lock`) === reviewed.flockIdentitySha256, "Installed replay closure differs");
    return { reviewed, config };
  };

  let changedAt = 0;
  function managerState(config) {
    const state = systemdObservation(run);
    require(state.LoadState === "loaded" && state.FragmentPath === config.unitFile && state.DropInPaths === "" && state.Restart === "no" &&
      sha256(squareServiceCommand(state.ExecStart, config.interpreter)) === config.execStartSha256 &&
      sha256(squareServiceCommand(state.ExecStop, config.stopFile)) === config.execStopSha256,
    "Unreviewed replay service or restart behavior");
    return state;
  }
  function systemFacts(config) {
    const state = managerState(config);
    require(/^(?:0|[1-9][0-9]{0,9})$/u.test(state.MainPID) &&
      (/^[a-f0-9]{32}$/u.test(state.InvocationID) || state.InvocationID === "" && state.MainPID === "0"), "Exact replay process identity required");
    const pid = Number(state.MainPID);
    const running = state.ActiveState === "active" && state.SubState === "running" && pid > 0;
    const drained = state.ActiveState === "inactive" && state.SubState === "dead" && pid === 0;
    require(running || drained, "Replay service has an unsettled state");
    if (running) {
      const found = processIdentity(pid);
      require(found.executable === config.interpreter && found.cgroup === `0::/system.slice/${replayUnit}` &&
        state.ControlGroup === `/system.slice/${replayUnit}` && /^[1-9][0-9]+$/u.test(state.ExecMainStartTimestampMonotonic),
      "Replay process cgroup or executable differs");
    }
    const raw = read(`${replayRoot}/control.json`);
    const control = JSON.parse(raw);
    return { state, pid, running, raw, control, serviceSha256: sha256(stableJson(state)), controlSha256: sha256(raw) };
  }
  function observe() {
    const { reviewed, config } = review();
    const { state, pid, running, control, serviceSha256, controlSha256 } = systemFacts(config);
    const evidence = verifyOperatorEnvelope(JSON.parse(read(`${replayRoot}/observation.json`)), config.observerPublicKey,
      "production-square-replay-observation");
    const at = Date.parse(evidence.observedAt), age = now() - at;
    require(evidence.version === 1 && age <= 8_000 && age >= 0 && at >= changedAt && evidence.machine === machine &&
      evidence.bootSha256 === bootSha256 && evidence.contractSha256 === config.contractSha256 &&
      evidence.serviceSha256 === serviceSha256 && evidence.controlSha256 === controlSha256 &&
      evidence.worker?.pid === pid && evidence.worker.state === (running ? "running" : "drained") &&
      evidence.intake?.configSha256 === reviewed.managedIntakeSha256 && same(state, managerState(config)),
    "Fresh authenticated intake, process and replay effects observations required");
    return { control, intake: evidence.intake, effects: evidence.effects,
      worker: { ...evidence.worker, unit: replayUnit, unitSha256: reviewed.unitSha256, workerSha256: reviewed.workerSha256,
        flockIdentitySha256: reviewed.flockIdentitySha256, controlFileSha256: reviewed.controlFileSha256 } };
  }

  async function publishObservation({ observerKey, readPaymentLedger }) {
    const { reviewed, config } = review();
    require(observerKey?.type === "private" && observerKey.asymmetricKeyType === "ed25519" &&
      sameSigner(observerKey, config.observerPublicKey) &&
      typeof config.workerFactsPublicKey === "string" && !sameSigner(config.workerFactsPublicKey, config.observerPublicKey) &&
      !sameSigner(config.workerFactsPublicKey, trustKey), "Independent reviewed Square observer and worker-facts authorities required");
    const before = systemFacts(config);
    const evidence = verifyOperatorEnvelope(JSON.parse(read(`${replayRoot}/worker-facts.json`)), config.workerFactsPublicKey,
      "production-square-replay-worker-facts");
    const observedAt = Date.parse(evidence.observedAt);
    const worker = evidence.worker, intake = evidence.intake, effects = evidence.effects;
    require(evidence.version === 1 && evidence.machine === machine && evidence.bootSha256 === bootSha256 &&
      evidence.contractSha256 === config.contractSha256 && evidence.controlSha256 === before.controlSha256 &&
      same(Object.keys(worker).sort(), ["generation", "owners", "pid", "state"]) &&
      same(Object.keys(intake).sort(), ["configSha256", "service", "state", "writer"]) &&
      same(Object.keys(effects).sort(), ["acknowledgmentsSha256", "activeClaims", "unsettled"]) &&
      evidence.invocationId === before.state.InvocationID && worker.pid === before.pid &&
      worker.state === (before.running ? "running" : "drained") && Number.isSafeInteger(worker.generation) && worker.generation > 0 &&
      same(worker.owners, before.running ? [before.control.active.deployment] : []) &&
      intake.configSha256 === reviewed.managedIntakeSha256 && intake.service === replayUnit &&
      intake.state === "open" && intake.writer === before.control.active.deployment &&
      isDigest(effects.acknowledgmentsSha256), "Installed worker facts do not identify the current intake and replay effects");
    const ledger = await readPaymentLedger();
    const checked = systemFacts(config), time = now();
    require(ledger.cluster === "7711592703488815152" && ledger.admitted === true &&
      Number.isSafeInteger(ledger.activeClaims) && ledger.activeClaims >= 0 && ledger.activeClaims === effects.activeClaims &&
      Number.isSafeInteger(ledger.unsettled) && ledger.unsettled >= 0 && ledger.unsettled === effects.unsettled &&
      time >= observedAt && time - observedAt <= 4000 && before.serviceSha256 === checked.serviceSha256 &&
      before.controlSha256 === checked.controlSha256 &&
      probeLock(`${replayRoot}/worker.lock`, reviewed.flockIdentitySha256) === before.running &&
      same(before.state, managerState(config)), "Square worker, lock and ledger observations differ");
    // Retain the worker's time so polling cannot extend the life of a stale witness.
    const payload = { version: 1, machine, bootSha256, contractSha256: config.contractSha256,
      observedAt: evidence.observedAt, serviceSha256: before.serviceSha256, controlSha256: before.controlSha256,
      worker, intake, effects };
    const kind = "production-square-replay-observation";
    const signature = sign(null, Buffer.from(stableJson([1, kind, payload])), observerKey).toString("base64url");
    replace(`${replayRoot}/observation.json`, { version: 1, kind, payload, signature });
  }

  async function settle(action) {
    changedAt = now();
    run([action, "--", replayUnit]);
    const expected = action === "stop" ? "drained" : "running";
    for (let attempt = 0; attempt < 12; attempt++) {
      try { if (observe().worker.state === expected) return; } catch { /* signed observation may lag the manager */ }
      await wait(250);
    }
    throw new Error("Replay service action did not reach a verified state");
  }

  return { observe, publishObservation, drain(unit, generation) {
    const before = observe();
    require(unit === replayUnit && before.worker.state === "running" && before.worker.generation === generation,
      "Replay service drain is out of sequence");
    return settle("stop");
  },
    async resume(unit, deployment, { releaseLock, nextSha256, generation, acknowledgmentsSha256, observeDrained }) {
      require(unit === replayUnit, "Unexpected replay resume service");
      const { reviewed, config } = review();
      function verifyDrainedControl() {
        releaseLock.verify();
        const manager = managerState(config);
        require(manager.ActiveState === "inactive" && manager.SubState === "dead" && manager.MainPID === "0",
          "Replay service resumed outside the retained transition");
        const current = JSON.parse(read(`${replayRoot}/control.json`));
        require(current.active.deployment === deployment && sha256(stableJson(current)) === nextSha256,
          "Replay resume control changed");
      }
      function verifyReceipt(inspected) {
        require(inspected.worker.generation === generation && inspected.effects.acknowledgmentsSha256 === acknowledgmentsSha256,
          "Replay receipts changed while waiting to resume");
      }
      let refreshed;
      for (let attempt = 0; attempt < 12; attempt++) {
        verifyDrainedControl();
        try { refreshed = await observeDrained(); } catch { /* The independent intake witness may lag the control replacement. */ }
        if (refreshed) break;
        await wait(250);
      }
      require(refreshed, "No fresh authenticated replay observation after control replacement");
      verifyReceipt(refreshed);
      await withFlock(`${replayRoot}/worker.lock`, reviewed.flockIdentitySha256, async lock => {
        lock.verify();
        verifyDrainedControl();
        verifyReceipt(await observeDrained());
        lock.verify();
        verifyDrainedControl();
      });
      releaseLock.verify();
      const state = managerState(config);
      require(state.ActiveState === "inactive" && state.MainPID === "0" &&
        sha256(stableJson(JSON.parse(read(`${replayRoot}/control.json`)))) === nextSha256, "Replay target changed immediately before start");
      return settle("start");
    },
    withWorkerFlock(expected, task) {
      require(expected === review().reviewed.flockIdentitySha256, "Unexpected replay lock identity");
      return withFlock(`${replayRoot}/worker.lock`, expected, task);
    },
    replaceUnderFlock(expectedSha, next, lock) {
      lock.verify();
      const before = observe();
      require(before.worker.state === "drained" && before.worker.owners.length === 0 &&
        sha256(stableJson(before.control)) === expectedSha, "Replay control changed before replacement");
      replace(`${replayRoot}/control.json`, next);
      changedAt = now();
      lock.verify();
    },
  };
}
