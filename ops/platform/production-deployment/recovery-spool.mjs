import { randomBytes, sign } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { PRODUCTION_CLUSTER, same, sha256, stableJson, verifyOperatorEnvelope } from "./policy.mjs";
import { openCheckpointCustody, sealCheckpointCustody } from "./recovery-custody.mjs";
import { BACKUP_STATE, observeRecovery, RECOVERY_POINT, RESTORE_EVIDENCE } from "./successor-evidence.mjs";
import { produceRestoreProof } from "./recovery-restore.mjs";

const limit = 96_000;
const returnKind = "production-restore-custody";
const proofKind = "production-restore-drill";
const require = (condition, message) => { if (!condition) throw new Error(message); };
const requestId = value => sha256(stableJson(value));
const baseRecordPath = `${BACKUP_STATE}/last-base.json`;

export function verifyRestoreCustody(response, id, checkpoint, trust, restoreKey) {
  const custody = verifyOperatorEnvelope(response, restoreKey, returnKind);
  require(custody.version === 1 && custody.requestId === id && custody.source === trust.source &&
    custody.destination === trust.destination, "Restore custody differs from the active request");
  const proof = verifyOperatorEnvelope(custody.proof, restoreKey, proofKind);
  require(proof.systemIdentifier === PRODUCTION_CLUSTER && proof.recoveryPoint === checkpoint.name &&
    proof.recoveryLsn === checkpoint.lsn && same(proof.base, checkpoint.base), "Restore proof differs from the active PostgreSQL point");
  return custody.proof;
}

export function privateRecoverySpools({ source, restore }) {
  function directory(path) {
    require(isAbsolute(path) && resolve(path) === path && realpathSync(path) === path, "Exact recovery spool directory required");
    const info = lstatSync(path);
    require(info.isDirectory() && info.uid === process.geteuid() && (info.mode & 0o777) === 0o700,
      "Private recovery spool required");
    return info;
  }
  const a = directory(source), b = directory(restore);
  require(a.dev !== b.dev || a.ino !== b.ino, "Source and restore spools must be separate");
  function file(root, id, phase) {
    require(isDigest(id) && (root === source && ["checkpoint", "accepted"].includes(phase) ||
      root === restore && ["checkpoint", "started", "receipt"].includes(phase)), "Exact recovery spool identity required");
    return join(root, `${id}-${phase}.json`);
  }
  function readFile(root, path) {
    directory(root);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      require(info.isFile() && info.uid === process.geteuid() && (info.mode & 0o777) === 0o600 &&
        info.nlink === 1 && info.size > 0 && info.size <= limit, "Private bounded recovery spool record required");
      return JSON.parse(readFileSync(fd));
    } finally { closeSync(fd); }
  }
  function writeFile(root, output, value, replace = false) {
    directory(root);
    const data = stableJson(value) + "\n";
    require(Buffer.byteLength(data) <= limit, "Recovery spool record exceeds bounds");
    const temporary = join(root, `.publish-${randomBytes(16).toString("hex")}`);
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
      if (replace) renameSync(temporary, output);
      else linkSync(temporary, output);
    } finally {
      closeSync(fd);
      try { unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const parent = openSync(root, "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  }
  return { source, restore,
    read: (root, id, phase) => readFile(root, file(root, id, phase)),
    publish: (root, id, phase, value) => writeFile(root, file(root, id, phase), value),
    select(id) {
      readFile(source, file(source, id, "checkpoint"));
      writeFile(source, join(source, "current.json"), { version: 1, id }, true);
    },
    selected() {
      const pointer = readFile(source, join(source, "current.json"));
      require(pointer.version === 1 && isDigest(pointer.id) && Object.keys(pointer).length === 2, "Exact recovery spool pointer required");
      return pointer.id;
    },
  };
}

export function queueRecoveryCheckpoint(spool, checkpoint, key, now) {
  const envelope = sealCheckpointCustody(checkpoint, key, now);
  const id = requestId(envelope);
  spool.publish(spool.source, id, "checkpoint", envelope);
  return id;
}

export function receiveLocalCheckpoint(spool, id, checkpointTrust, now) {
  const envelope = spool.read(spool.source, id, "checkpoint");
  require(requestId(envelope) === id, "Recovery spool checkpoint differs from its identity");
  openCheckpointCustody(envelope, checkpointTrust, now);
  spool.publish(spool.restore, id, "checkpoint", envelope);
}

export async function runLocalRestore(spool, id, checkpointTrust, restoreKey, { archive, restore, now = Date.now }) {
  const envelope = spool.read(spool.restore, id, "checkpoint");
  require(requestId(envelope) === id && restoreKey?.asymmetricKeyType === "ed25519", "Exact signed recovery request required");
  const startedAt = now();
  const request = openCheckpointCustody(envelope, checkpointTrust, startedAt);
  spool.publish(spool.restore, id, "started", { id, startedAt: new Date(startedAt).toISOString() });
  const proof = await produceRestoreProof({ ...request, archive, restore, signingKey: restoreKey, publish: () => {}, now });
  const payload = { version: 1, requestId: id, source: checkpointTrust.source, destination: checkpointTrust.destination, proof };
  const response = { version: 1, kind: returnKind, payload,
    signature: sign(null, Buffer.from(stableJson([1, returnKind, payload])), restoreKey).toString("base64url") };
  spool.publish(spool.restore, id, "receipt", response);
}

async function verifyReturnedRestore(spool, id, checkpointTrust, restoreKey, { archive, current, walSegmentBytes, now = Date.now() }) {
  const envelope = spool.read(spool.source, id, "checkpoint");
  require(requestId(envelope) === id, "Source recovery request identity changed");
  const expected = openCheckpointCustody(envelope, checkpointTrust, now);
  require(same(current, expected), "Restore evidence is for a superseded checkpoint");
  const response = spool.read(spool.restore, id, "receipt");
  const proof = verifyRestoreCustody(response, id, expected.checkpoint, checkpointTrust, restoreKey);
  const bytes = new Map([[baseRecordPath, expected.baseRecord], [RECOVERY_POINT, expected.checkpoint], [RESTORE_EVIDENCE, proof]]);
  const verified = await observeRecovery({ ...archive, read: path => Buffer.from(stableJson(bytes.get(path)) + "\n"),
    restoreEvidencePublicKey: restoreKey, walSegmentBytes, now });
  return { proof, verified };
}

export async function acceptLocalRestore(spool, id, checkpointTrust, restoreKey, options) {
  const { proof, verified } = await verifyReturnedRestore(spool, id, checkpointTrust, restoreKey, options);
  spool.publish(spool.source, id, "accepted", proof);
  return verified;
}

export async function observeAcceptedLocalRestore(spool, id, checkpointTrust, restoreKey, options) {
  const { proof, verified } = await verifyReturnedRestore(spool, id, checkpointTrust, restoreKey, options);
  require(same(proof, spool.read(spool.source, id, "accepted")), "Restore proof was not accepted for this checkpoint");
  return verified;
}

export async function admitSelectedLocalRestore(spool, checkpointTrust, restoreKey, options, publishCurrent) {
  const id = spool.selected();
  const { proof, verified } = await verifyReturnedRestore(spool, id, checkpointTrust, restoreKey, options);
  require(spool.selected() === id, "Restore evidence was superseded during verification");
  try { spool.publish(spool.source, id, "accepted", proof); } catch (error) {
    if (error.code !== "EEXIST" || !same(proof, spool.read(spool.source, id, "accepted"))) throw error;
  }
  await publishCurrent({ version: 1, ...options.current, proof });
  return verified;
}

export async function restoreSelectedLocalCheckpoint(spool, checkpointTrust, restoreKey, options) {
  const id = spool.selected();
  const now = (options.now ?? Date.now)();
  const envelope = spool.read(spool.source, id, "checkpoint");
  require(requestId(envelope) === id, "Exact selected recovery request required");
  const selected = openCheckpointCustody(envelope, checkpointTrust, now);
  try { receiveLocalCheckpoint(spool, id, checkpointTrust, now); } catch (error) {
    if (error.code !== "EEXIST" || !same(envelope, spool.read(spool.restore, id, "checkpoint"))) throw error;
  }
  try {
    const receipt = spool.read(spool.restore, id, "receipt");
    verifyRestoreCustody(receipt, id, selected.checkpoint, checkpointTrust, options.restorePublicKey);
    return "retained";
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  require(spool.selected() === id, "Recovery request was superseded before restore");
  await runLocalRestore(spool, id, checkpointTrust, restoreKey, options);
  return "restored";
}
