import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { createLocalSquareReplay, replayRoot, replayUnit, squareServiceCommand } from "./production-deployment/local-square-replay.mjs";
import { sha256, stableJson } from "./production-deployment/policy.mjs";
import { runLocalReplayOperation } from "./production-deployment/square-replay-entry.mjs";

const review = generateKeyPairSync("ed25519"), observer = generateKeyPairSync("ed25519");
const workerWitness = generateKeyPairSync("ed25519");
const pem = key => key.export({ type: "spki", format: "pem" });
const envelope = (kind, payload, key) => ({ version: 1, kind, payload,
  signature: sign(null, Buffer.from(stableJson([1, kind, payload])), key).toString("base64url") });
const owner = index => ({ authority: "lightsail", deployment: `dpl_fixture${index}`,
  source: String(index).repeat(40), host: `owned-fixture${index}.vercel.app` });
const [from, to] = [owner(1), owner(2)];

function fixture() {
  let clock = Date.parse("2026-12-17T12:00:00Z"), run = true, pid = 77, generation = 1;
  const machine = sha256("fixture machine"), bootSha256 = sha256("fixture boot");
  const files = new Map(), calls = [];
  let control = { writeAuthority: "lightsail", active: from, previous: [] }, observation, lock = false;
  const workerFile = "/usr/local/libexec/lash-her/owned-square-worker", stopFile = "/usr/local/libexec/lash-her/owned-square-drain";
  const interpreter = "/usr/local/bin/node", unitFile = `/etc/systemd/system/${replayUnit}`;
  const raw = (path, argv) => `{ path=${path} ; argv[]=${argv} ; ignore_errors=no ; start_time=[fixture ${generation}] ; stop_time=[${run ? "n/a" : "fixture ended"}] ; pid=${pid} ; code=(null) ; status=0/0 }`;
  const state = () => ({ LoadState: "loaded", ActiveState: run ? "active" : "inactive", SubState: run ? "running" : "dead",
    FragmentPath: unitFile, DropInPaths: "", ExecStart: raw(interpreter, `${interpreter} ${workerFile}`), ExecStop: raw(stopFile, stopFile),
    Restart: "no", MainPID: run ? String(pid) : "0", InvocationID: run ? String(generation).repeat(32) : "",
    ExecMainStartTimestampMonotonic: String(100 + generation), ControlGroup: run ? `/system.slice/${replayUnit}` : "" });
  const reviewed = { version: 1, machine, expiresAt: new Date(clock + 60_000).toISOString(), service: replayUnit, unitSha256: sha256(unitFile),
    workerSha256: sha256(workerFile), managedIntakeSha256: sha256(`${replayRoot}/intake.json`),
    controlFileSha256: sha256(`${replayRoot}/control.json`), flockIdentitySha256: sha256("owned lock"),
    historyCapacity: 8, historicalFence: null };
  const contract = envelope("production-square-replay-contract", reviewed, review.privateKey);
  const config = { version: 1, machine, contractSha256: sha256(stableJson(contract)), protocol: "systemd-drain-with-signed-readback-v1",
    interpreter, unitFile, workerFile, stopFile, stopFileSha256: sha256(stopFile), interpreterSha256: sha256(interpreter),
    observerPublicKey: pem(observer.publicKey), workerFactsPublicKey: pem(workerWitness.publicKey),
    execStartSha256: sha256(squareServiceCommand(state().ExecStart, interpreter)),
    execStopSha256: sha256(squareServiceCommand(state().ExecStop, stopFile)) };
  function snapshot() {
    return { version: 1, machine, bootSha256,
      contractSha256: config.contractSha256, observedAt: new Date(clock).toISOString(), serviceSha256: sha256(stableJson(state())),
      controlSha256: sha256(stableJson(control)), worker: { state: run ? "running" : "drained", pid: run ? pid : 0,
        generation, owners: run ? [control.active.deployment] : [] },
      intake: { state: "open", configSha256: reviewed.managedIntakeSha256, service: replayUnit, writer: control.active.deployment },
      effects: { activeClaims: 0, unsettled: 0, acknowledgmentsSha256: sha256("retained acknowledgments") } };
  }
  function publish(key = observer.privateKey) {
    observation = envelope("production-square-replay-observation", snapshot(), key);
  }
  publish();
  const read = path => path.endsWith("/control.json") ? Buffer.from(stableJson(control)) : path.endsWith("/observation.json") ?
    Buffer.from(stableJson(observation)) : Buffer.from(stableJson(files.get(path.split("/").at(-1))));
  const options = { contract, installation: envelope("production-square-replay-installation", config, review.privateKey), machine,
    bootSha256, trustKey: pem(review.publicKey), read, now: () => clock, fileDigest: sha256,
    lockIdentity: () => reviewed.flockIdentitySha256, processIdentity(value) {
      assert.equal(value, pid);
      return { executable: interpreter, cgroup: `0::/system.slice/${replayUnit}` };
    },
    async withFlock(_path, expected, callback) {
      assert.equal(expected, reviewed.flockIdentitySha256);
      assert.equal(lock, false);
      lock = true;
      try { return await callback({ verify: () => assert.ok(lock) }); } finally { lock = false; }
    },
    run(args) {
      assert.equal(args.at(-1), replayUnit);
      if (args[0] === "show") return Object.entries(state()).map(([name, value]) => `${name}=${value}`).join("\n");
      assert.ok(!lock);
      calls.push(args[0]);
      run = args[0] === "start";
      if (run) { generation++; pid++; }
      return "";
    },
    replace(_path, next) { assert.ok(lock); calls.push("replace"); control = next; },
    async wait() { clock += 250; calls.push("observer-refresh"); publish(); },
  };
  const adapter = () => createLocalSquareReplay(options);
  return { adapter, config, options, calls, files, read, publish, snapshot, state, observation: () => observation,
    workerLockHeld: () => lock || run, advance: () => { clock += 250; },
    expire: () => { clock += 9000; } };
}

test("local authenticated replay uses immutable systemd commands and waits for a delayed signed control readback before restart", async () => {
  const f = fixture(), releaseId = "p1-418-1", requestSha256 = sha256("reviewed release");
  const state = { releaseId, requestSha256 }, reports = new Map();
  f.files.set("commitment.json", state);
  f.files.set("writer-and-promotion-intent.json", { ...state, prior: from.deployment, incoming: to.deployment });
  f.files.set("writer-and-promotion-verified.json", { ...state, deployment: to.deployment });
  f.files.set("rollback-intent.json", { ...state, target: from.deployment });
  const local = f.adapter();
  const options = { ...f.options, settings: { machineIdSha256: f.options.machine, squareReplayReviewPublicKey: f.options.trustKey },
    baseControls: local, read: f.read, readPaymentLedger: () => ({ cluster: "7711592703488815152", admitted: true, activeClaims: 0, unsettled: 0 }),
    releaseLock: { verify() {} }, journal(_path, name, facts) { assert.ok(!reports.has(name)); reports.set(name, facts); } };
  const forward = { releaseId, requestSha256, direction: "forward", from, to };
  const wrong = { ...forward, requestSha256: sha256("other") };
  await assert.rejects(runLocalReplayOperation("plan", wrong, options), /committed attempt/u);
  await assert.rejects(runLocalReplayOperation("payment-state", { expected: to.deployment }, options), /replay owner/u);
  assert.deepEqual(f.calls, []);
  const planned = await runLocalReplayOperation("plan", forward, options);
  await assert.rejects(runLocalReplayOperation("handoff", { ...forward, ...planned, plannedSha256: sha256("different") }, options), /changed/u);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await runLocalReplayOperation("handoff", { ...forward, ...planned }, options),
    { managedIntake: true, replayOwners: [to.deployment], unsettled: 0 });
  assert.deepEqual(f.calls, ["stop", "observer-refresh", "replace", "observer-refresh", "start", "observer-refresh"]);
  assert.equal(local.observe().worker.pid, 78);
  const reverse = { ...forward, direction: "reverse", from: to, to: from };
  const reversal = await runLocalReplayOperation("plan", reverse, options);
  assert.deepEqual(await runLocalReplayOperation("handoff", { ...reverse, ...reversal }, options),
    { managedIntake: true, replayOwners: [from.deployment], unsettled: 0 });
  assert.equal(local.observe().worker.pid, 79);
  assert.deepEqual([...reports.keys()], ["square-forward-handoff-intent", "square-forward-handoff-complete",
    "square-reverse-handoff-intent", "square-reverse-handoff-complete"]);
});

test("unsupported service identity, stale evidence, or an observer using the review key cannot authorize replay", () => {
  const f = fixture();
  f.expire();
  assert.throws(() => f.adapter().observe(), /Fresh authenticated/u);
  f.publish(review.privateKey);
  assert.throws(() => f.adapter().observe(), /signature refused/u);
  const sameKey = pem(review.publicKey).replaceAll("\n", "\r\n");
  const installation = envelope("production-square-replay-installation", { ...f.config, observerPublicKey: sameKey }, review.privateKey);
  assert.throws(() => createLocalSquareReplay({ ...f.options, installation }).observe(), /reviewed installation/iu);
  assert.deepEqual(f.calls, []);
});

test("the independent observer signs only fresh installed worker facts matching real service and ledger boundaries", async () => {
  const f = fixture();
  const { worker, intake, effects, ...facts } = f.observation().payload;
  delete facts.serviceSha256;
  const witness = { ...facts, invocationId: f.state().InvocationID, worker, intake, effects };
  const publishWitness = (value, key = workerWitness.privateKey) => f.files.set("worker-facts.json",
    envelope("production-square-replay-worker-facts", value, key));
  let output, held = true;
  const local = createLocalSquareReplay({ ...f.options, probeLock: () => held,
    read: path => path.endsWith("/observation.json") && output ? Buffer.from(stableJson(output)) : f.read(path),
    replace(path, value) {
      assert.equal(path, `${replayRoot}/observation.json`);
      output = value;
    },
  });
  const ledger = { cluster: "7711592703488815152", admitted: true, activeClaims: 0, unsettled: 0 };
  const input = { observerKey: observer.privateKey, readPaymentLedger: () => ledger };
  await assert.rejects(local.publishObservation(input));
  publishWitness(witness, observer.privateKey);
  await assert.rejects(local.publishObservation(input), /signature refused/u);
  publishWitness({ ...witness, invocationId: "other" });
  await assert.rejects(local.publishObservation(input), /current intake/u);
  publishWitness(witness);
  held = false;
  await assert.rejects(local.publishObservation(input), /lock and ledger/u);
  held = true;
  await assert.rejects(local.publishObservation({ ...input, readPaymentLedger: () => ({ ...ledger, activeClaims: 1 }) }), /ledger/u);
  assert.equal(output, undefined);
  await local.publishObservation(input);
  assert.equal(output.payload.observedAt, witness.observedAt);
  assert.equal(local.observe().worker.pid, witness.worker.pid);
  f.expire();
  await assert.rejects(local.publishObservation(input), /lock and ledger/u);
  assert.deepEqual(f.calls, []);
});

for (const obstructed of [false, true]) test(`replay waits outside the worker lock for the independent observer ${obstructed ? "and refuses a competing lock" : "then verifies again before start"}`, async () => {
  const f = fixture(), releaseId = "p1-418-1", requestSha256 = sha256("release under retained flock");
  f.files.set("commitment.json", { releaseId, requestSha256 });
  f.files.set("writer-and-promotion-intent.json", { releaseId, requestSha256, prior: from.deployment, incoming: to.deployment });
  const ledger = () => ({ cluster: "7711592703488815152", admitted: true, activeClaims: 0, unsettled: 0 });
  let published, delayed = 0, verifiedRelease = 0;
  const read = path => path.endsWith("/observation.json") && published ? Buffer.from(stableJson(published)) : f.read(path);
  const competing = () => obstructed && f.calls.includes("replace");
  const local = createLocalSquareReplay({ ...f.options, read,
    probeLock: () => competing() || f.workerLockHeld(),
    async withFlock(path, expected, work) {
      assert.equal(competing(), false, "The replay transition must hold if another owner captures the worker lock");
      return f.options.withFlock(path, expected, work);
    },
    replace(path, data) {
      if (path.endsWith("/observation.json")) published = data;
      else f.options.replace(path, data);
    },
    async wait() {
      f.advance();
      const updated = f.calls.includes("replace") && !f.calls.includes("start");
      if (updated && delayed++ === 0) return;
      if (updated) assert.equal(f.workerLockHeld(), false, "The independent witness observes an unlocked drained worker");
      const { serviceSha256, ...facts } = f.snapshot();
      f.files.set("worker-facts.json", envelope("production-square-replay-worker-facts",
        { ...facts, invocationId: f.state().InvocationID }, workerWitness.privateKey));
      await local.publishObservation({ observerKey: observer.privateKey, readPaymentLedger: ledger }).catch(error => {
        if (competing()) assert.match(error.message, /lock and ledger/u);
        else throw error;
      });
    },
  });
  const options = { ...f.options, baseControls: local, read, readPaymentLedger: ledger, journal() {},
    settings: { machineIdSha256: f.options.machine, squareReplayReviewPublicKey: f.options.trustKey },
    releaseLock: { verify() { verifiedRelease++; } } };
  const intent = { releaseId, requestSha256, direction: "forward", from, to };
  const planned = await runLocalReplayOperation("plan", intent, options);
  const handoff = runLocalReplayOperation("handoff", { ...intent, ...planned }, options);
  if (obstructed) {
    await assert.rejects(handoff, /No fresh authenticated replay observation/u);
    assert.deepEqual(f.calls, ["stop", "replace"]);
  } else {
    assert.deepEqual(await handoff, { managedIntake: true, replayOwners: [to.deployment], unsettled: 0 });
    assert.deepEqual(f.calls, ["stop", "replace", "start"]);
  }
  assert.ok(delayed >= 2 && verifiedRelease > 0);
});
