import { isDeepStrictEqual } from "node:util";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { sha256, stableJson, verifyOperatorEnvelope } from "./policy.mjs";

const unit = "lash-her-square-holding-replay.service";
const exactKeys = (value, keys) => value && isDeepStrictEqual(Object.keys(value).sort(), [...keys].sort());
const require = (condition, message) => { if (!condition) throw new Error(message); };
const binding = (value, authority = "lightsail") => exactKeys(value, ["authority", "deployment", "source", "host"]) && value.authority === authority &&
  /^dpl_[A-Za-z0-9]+$/u.test(value.deployment) && /^[a-f0-9]{40}$/u.test(value.source) &&
  /^[a-z0-9][a-z0-9.-]{0,240}\.vercel\.app$/u.test(value.host);

function readControl(state, reviewed) {
  require(exactKeys(state, ["writeAuthority", "active", "previous"]) && state.writeAuthority === "lightsail" &&
    Array.isArray(state.previous) && binding(state.active) && state.previous.length <= reviewed.historyCapacity &&
    state.previous.every(row => binding(row) || isDeepStrictEqual(row, reviewed.historicalFence)) &&
    (reviewed.historicalFence === null || state.previous.some(row => isDeepStrictEqual(row, reviewed.historicalFence))),
  "Exact Square replay control and retained history required");
  const identities = [state.active, ...state.previous];
  require(new Set(identities.map(row => row.deployment)).size === identities.length &&
    new Set(identities.map(row => row.host)).size === identities.length, "Ambiguous Square replay identity");
  return state;
}

export function reviewSquareReplayContract(envelope, key, machine, now) {
  const reviewed = verifyOperatorEnvelope(envelope, key, "production-square-replay-contract");
  const finishes = Date.parse(reviewed.expiresAt);
  require(exactKeys(reviewed, ["version", "machine", "expiresAt", "service", "unitSha256", "workerSha256", "managedIntakeSha256",
    "controlFileSha256", "flockIdentitySha256", "historyCapacity", "historicalFence"]) && reviewed.version === 1 && reviewed.service === unit &&
    isDigest(machine) && reviewed.machine === machine && finishes > now && finishes <= now + 30 * 86400_000 &&
    Number.isSafeInteger(reviewed.historyCapacity) && reviewed.historyCapacity > 0 && reviewed.historyCapacity <= 512 &&
    (reviewed.historicalFence === null || binding(reviewed.historicalFence, "neon")) &&
    ["unitSha256", "workerSha256", "managedIntakeSha256", "controlFileSha256", "flockIdentitySha256"].every(key => isDigest(reviewed[key])),
  "A current signed Square service contract is required");
  return reviewed;
}

async function observe(controls, review, owner, expectedPhase) {
  const { worker, intake, effects, control } = await controls.observe();
  readControl(control, review);
  require(worker.unit === review.service && worker.unitSha256 === review.unitSha256 && worker.workerSha256 === review.workerSha256 &&
    worker.flockIdentitySha256 === review.flockIdentitySha256 && worker.controlFileSha256 === review.controlFileSha256 &&
    Number.isSafeInteger(worker.generation) && worker.generation > 0 && worker.state === expectedPhase &&
    intake.configSha256 === review.managedIntakeSha256 && intake.state === "open" && intake.service === worker.unit &&
    intake.writer === owner.deployment && effects.activeClaims === 0 && effects.unsettled === 0 && isDigest(effects.acknowledgmentsSha256) &&
    isDeepStrictEqual(control.active, owner) &&
    isDeepStrictEqual(worker.owners, expectedPhase === "running" ? [owner.deployment] : []),
  "Square service, intake or settled effects differ");
  return { worker, effects, control };
}

/** State transition for the exact reviewed worker and retained locks. The
 * boundary must observe the installed service, managed intake and effect ledger.
 * Durable intent is retained if an acknowledgement or readback is uncertain. */
export async function planSquareReplay({ contract, publicKey, machine, from, to, releaseLock, controls, now = Date.now }) {
  require(binding(from) && binding(to) && from.deployment !== to.deployment && from.host !== to.host,
    "Exact Square predecessor and successor required");
  const reviewed = reviewSquareReplayContract(contract, publicKey, machine, now());
  releaseLock.verify();
  const before = await observe(controls, reviewed, from, "running");
  const occupied = before.control.previous.filter(row => row.deployment === to.deployment || row.host === to.host);
  require(occupied.length === 0 || occupied.length === 1 && isDeepStrictEqual(occupied[0], to), "Square predecessor binding differs");
  const next = { writeAuthority: "lightsail", active: to,
    previous: [from, ...before.control.previous.filter(row => row.deployment !== to.deployment)] };
  readControl(next, reviewed);
  const oldSha256 = sha256(stableJson(before.control)), nextSha256 = sha256(stableJson(next));
  require(Buffer.byteLength(stableJson(next)) <= 96_000, "Square predecessor history exceeds its reviewed storage budget");
  return { reviewed, before, next, oldSha256, nextSha256 };
}

export async function observeSquareReplay({ contract, publicKey, machine, owner, controls, now = Date.now }) {
  require(binding(owner), "Exact Square replay owner required");
  const reviewed = reviewSquareReplayContract(contract, publicKey, machine, now());
  await observe(controls, reviewed, owner, "running");
  return { managedIntake: true, replayOwners: [owner.deployment], unsettled: 0 };
}

export async function moveSquareReplay({ contract, publicKey, machine, from, to, releaseLock, controls, recordIntent,
  sealIntent, now = Date.now }) {
  const { reviewed, before, next, oldSha256, nextSha256 } = await planSquareReplay({ contract, publicKey, machine,
    from, to, releaseLock, controls, now });
  releaseLock.verify();
  const intent = await recordIntent({ oldSha256, nextSha256, from: from.deployment, to: to.deployment,
    acknowledgmentsSha256: before.effects.acknowledgmentsSha256 });
  await controls.drain(reviewed.service, before.worker.generation);
  await controls.withWorkerFlock(reviewed.flockIdentitySha256, async lock => {
    releaseLock.verify();
    lock.verify();
    reviewSquareReplayContract(contract, publicKey, machine, now());
    const drained = await observe(controls, reviewed, from, "drained");
    require(drained.worker.generation === before.worker.generation && sha256(stableJson(drained.control)) === oldSha256 &&
      drained.effects.acknowledgmentsSha256 === before.effects.acknowledgmentsSha256, "Square replay changed while draining");
    await controls.replaceUnderFlock(oldSha256, next, lock);
    lock.verify();
  });
  releaseLock.verify();
  await controls.resume(reviewed.service, to.deployment, { releaseLock, nextSha256,
    generation: before.worker.generation, acknowledgmentsSha256: before.effects.acknowledgmentsSha256,
    observeDrained: () => observe(controls, reviewed, to, "drained") });
  const after = await observe(controls, reviewed, to, "running");
  require(after.worker.generation > before.worker.generation && sha256(stableJson(after.control)) === nextSha256 &&
    after.effects.acknowledgmentsSha256 === before.effects.acknowledgmentsSha256, "Square replay restart or receipt custody differs");
  releaseLock.verify();
  await sealIntent(intent, { nextSha256, generation: after.worker.generation, acknowledgmentsSha256: after.effects.acknowledgmentsSha256 });
  return { managedIntake: true, replayOwners: [to.deployment], unsettled: 0 };
}
