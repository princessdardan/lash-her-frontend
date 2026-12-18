import { createPrivateKey, createPublicKey } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { sha256, same } from "./policy.mjs";
import { admitSelectedLocalRestore, privateRecoverySpools, queueRecoveryCheckpoint, restoreSelectedLocalCheckpoint } from "./recovery-spool.mjs";
import { BACKUP_STATE, SCHEDULED_RECOVERY_EVIDENCE } from "./successor-evidence.mjs";
import { openCheckpointCustody } from "./recovery-custody.mjs";
import { readRootEvidence } from "./successor-adapter.mjs";
import { withProductionReleaseLock } from "./release-lock.mjs";
import { postMailboxReceipt, privateRecoveryAddress, receiveMailboxCheckpoint, recoveryMailboxClient,
  serveRecoveryMailbox } from "./recovery-mailbox.mjs";

const checkpointConfig = "/etc/lash-her/automatic-production/recovery-spool.json";
const root = "/var/lib/lash-her/automatic-production/recovery-spool";
const basePath = `${BACKUP_STATE}/last-base.json`;
const require = (condition, message) => { if (!condition) throw new Error(message); };
const publicIdentity = publicKey => sha256(publicKey.export({ format: "der", type: "spki" }));

export function recoverySpoolAuthority(settings, machine, role) {
  const { version, sourceMachineIdSha256: source, restoreMachineIdSha256: destination, checkpointPublicKey, restorePublicKey } = settings;
  require(version === 1 && isDigest(source) && isDigest(destination) && source !== destination &&
    (role === "source" ? machine === source : role === "restore" && machine === destination), "Exact recovery spool machine role required");
  const checkpoint = createPublicKey(checkpointPublicKey), restore = createPublicKey(restorePublicKey);
  require(checkpoint.asymmetricKeyType === "ed25519" && restore.asymmetricKeyType === "ed25519" &&
    publicIdentity(checkpoint) !== publicIdentity(restore), "Independent checkpoint and restore signers required");
  return { trust: { publicKey: checkpointPublicKey, source, destination }, restorePublicKey };
}

function signer(key, expectedPublicKey) {
  require(key?.type === "private" && key.asymmetricKeyType === "ed25519" &&
    publicIdentity(createPublicKey(key)) === publicIdentity(createPublicKey(expectedPublicKey)), "Exact installed recovery signing key required");
  return key;
}

export function checkpointSpoolPublisher(spool, authority, checkpointKey, now = Date.now) {
  signer(checkpointKey, authority.trust.publicKey);
  return checkpoint => {
    const id = queueRecoveryCheckpoint(spool, { checkpoint, base: checkpoint.base, source: authority.trust.source,
      destination: authority.trust.destination }, checkpointKey, now());
    spool.select(id);
  };
}

export function restoreSpoolSelection(spool, authority, restoreKey, options) {
  return restoreSelectedLocalCheckpoint(spool, authority.trust, signer(restoreKey, authority.restorePublicKey),
    { ...options, restorePublicKey: authority.restorePublicKey });
}

export function observeSpoolSelection(spool, authority, { archive, readBase, publish, withLock, now = Date.now }) {
  return withLock(async lock => {
    lock.verify();
    const id = spool.selected();
    const current = openCheckpointCustody(spool.read(spool.source, id, "checkpoint"), authority.trust, now());
    require(same(readBase(), current.baseRecord), "Selected named checkpoint is on a superseded base");
    return admitSelectedLocalRestore(spool, authority.trust, authority.restorePublicKey,
      { archive, current, walSegmentBytes: 16 * 1024 ** 2, now: now() }, snapshot => {
        lock.verify();
        require(spool.selected() === id && same(readBase(), current.baseRecord), "Named checkpoint changed before accepting recovery evidence");
        publish(snapshot);
      });
  });
}

export function installedRecoverySpool(role, read = readRootEvidence) {
  const machine = sha256(read("/etc/machine-id", "machine-id").toString("utf8").trim());
  const authority = recoverySpoolAuthority(JSON.parse(read(checkpointConfig)), machine, role);
  return { spool: privateRecoverySpools({ source: `${root}/source`, restore: `${root}/restore` }), authority };
}

function installedMailbox(role) {
  const directory = "/etc/lash-her/automatic-production/recovery-mailbox";
  const { version, host, servername, peerSha256 } = JSON.parse(readRootEvidence(`${directory}/${role}.json`));
  require(version === 1 && privateRecoveryAddress(host) && isDigest(peerSha256) &&
    typeof servername === "string" && /^[a-z0-9](?:[a-z0-9.-]{0,61}[a-z0-9])?\.internal$/u.test(servername),
  "Pinned private recovery mailbox endpoint required");
  const tls = Object.fromEntries(["ca", "cert", "key"].map(name => [name, readRootEvidence(`${directory}/${name}.pem`)]));
  return { host, servername, peerSha256, tls, port: 8443 };
}

async function main() {
  const [mode] = process.argv.slice(2);
  require(process.argv.length === 3 && ["serve", "restore", "accept"].includes(mode) && process.platform === "linux" &&
    process.arch === "x64" && process.geteuid() === 0 && process.env.LASH_SUCCESSOR_RECOVERY_SPOOL_ENABLED === "true",
  "Scheduled local recovery is disabled");
  const { spool, authority } = installedRecoverySpool(mode === "restore" ? "restore" : "source");
  const remote = envMailboxEnabled();
  if (mode === "serve") {
    require(remote, "Recovery mailbox transport is disabled");
    const config = installedMailbox("source");
    const server = serveRecoveryMailbox({ spool, authority, ...config });
    await new Promise((ready, reject) => {
      server.once("error", reject);
      server.listen({ host: config.host, port: config.port }, ready);
    });
    return;
  }
  const { recoveryArchive } = await import("./recovery-archive.mjs");
  const archive = recoveryArchive();
  if (mode === "restore") {
    const { installedIndependentRestore } = await import("./recovery-restore.mjs");
    const restoreKey = createPrivateKey(process.env.PRODUCTION_RESTORE_SIGNING_KEY);
    const delivery = remote ? recoveryMailboxClient(installedMailbox("restore")) : null;
    const id = delivery && await receiveMailboxCheckpoint(spool, delivery, authority.trust);
    await restoreSpoolSelection(spool, authority, restoreKey, { archive, restore: await installedIndependentRestore(archive) });
    if (delivery) await postMailboxReceipt(spool, delivery, authority, id);
  } else {
    const { writePrivateEvidence } = await import("./recovery-checkpoint.mjs");
    await observeSpoolSelection(spool, authority, { archive, withLock: withProductionReleaseLock,
      readBase: () => JSON.parse(readRootEvidence(basePath)),
      publish: snapshot => writePrivateEvidence(SCHEDULED_RECOVERY_EVIDENCE, snapshot) });
  }
}

function envMailboxEnabled() {
  return process.env.LASH_SUCCESSOR_RECOVERY_MAILBOX_ENABLED === "true";
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch { process.stderr.write("Scheduled local recovery is disabled, incomplete or unverified\n"); process.exitCode = 1; }
}
