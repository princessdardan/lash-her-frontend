import { createHash, createPrivateKey, randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { closeSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { PRODUCTION_CLUSTER, same, stableJson } from "./policy.mjs";
import { recoveryArchive } from "./recovery-archive.mjs";
import { withProductionReleaseLock } from "./release-lock.mjs";
import { BACKUP_STATE, readRecoveryBase, RECOVERY_POINT, recoveryArchivePrefix, recoveryObjectReader,
  recoveryWalNames, verifyRecoveryArchive } from "./successor-evidence.mjs";
import { readRootEvidence, SUCCESSOR_CONFIG } from "./successor-adapter.mjs";

export const baseRecordPath = `${BACKUP_STATE}/last-base.json`;
const cluster = "lash-her-production-postgres";
const archiveCommand = "/usr/local/libexec/lash-her/production-postgres-archive-wal %p %f";
const run = promisify(execFile);
const require = (condition, message) => { if (!condition) throw new Error(message); };

export async function recordRecoveryPoint({ readBase, query, ack, archive, now = Date.now, wait = delay,
  nonce = () => randomBytes(12).toString("hex"), verifyLock, publish }) {
  const record = readBase();
  const base = await readRecoveryBase(record, { ...archive, object: recoveryObjectReader(archive.headObject, now()) });
  verifyLock();
  const state = await query(`SELECT json_build_object('systemIdentifier', system_identifier::text,
    'major', current_setting('server_version_num')::int / 10000, 'ssl', current_setting('ssl'),
    'recovery', pg_is_in_recovery(), 'archive', current_setting('archive_mode'),
    'archiveCommand', current_setting('archive_command'), 'walSegmentBytes', pg_size_bytes(current_setting('wal_segment_size')))
    FROM pg_control_system()`);
  require(state.systemIdentifier === PRODUCTION_CLUSTER && state.major === 18 && state.ssl === "on" &&
    state.recovery === false && state.archive === "on" && state.archiveCommand === archiveCommand &&
    state.walSegmentBytes === 16 * 1024 ** 2, "Production archive source identity refused");
  const unique = nonce();
  require(/^[a-f0-9]{24}$/u.test(unique), "Unique recovery point required");
  const name = `lash_release_${unique}`;
  const createdAt = new Date(Math.floor(now() / 1000) * 1000).toISOString();
  const point = await query(`WITH point AS MATERIALIZED (SELECT pg_create_restore_point('${name}') AS lsn)
    SELECT json_build_object('lsn', lsn::text, 'segment', pg_walfile_name(lsn)) FROM point`);
  require(/^[0-9A-F]{24}$/u.test(point.segment), "Recovery point has no exact WAL marker");
  const checkpoint = { version: 1, systemIdentifier: PRODUCTION_CLUSTER, name, createdAt,
    timeline: Number.parseInt(point.segment.slice(0, 8), 16), lsn: point.lsn, base: record };
  const names = recoveryWalNames(base.range, checkpoint, state.walSegmentBytes);
  require(names.at(-1) === point.segment, "Recorded recovery point disagrees with PostgreSQL WAL marker");
  verifyLock();
  await query("SELECT json_build_object('switched', pg_switch_wal()::text)");
  // The existing local WAL uploader still owns writes and archive acknowledgements.
  // Wait for that uploader to acknowledge the terminal record, then check every object using the read role.
  const deadline = now() + 120_000;
  let terminalAck;
  for (let attempt = 0; attempt < 60 && now() < deadline; attempt++) {
    verifyLock();
    terminalAck = await ack(point.segment);
    if (terminalAck !== null) break;
    await wait(2000);
  }
  require(isDigest(terminalAck), "Named checkpoint archive acknowledgement unavailable");
  const object = recoveryObjectReader(archive.headObject, now());
  checkpoint.wal = [];
  for (const segment of names) {
    const digest = segment === point.segment ? terminalAck : await ack(segment);
    require(isDigest(digest), "An earlier WAL archive acknowledgement is missing");
    const row = await object({ key: `${recoveryArchivePrefix}/wal/${segment}/${digest}`,
      checksum: Buffer.from(digest, "hex").toString("base64"), bytes: state.walSegmentBytes });
    checkpoint.wal.push({ key: row.key, versionId: row.versionId, sha256Base64: row.checksum, encryption: "AES256" });
  }
  await verifyRecoveryArchive({ checkpoint, baseRecord: readBase(), ...archive, walSegmentBytes: state.walSegmentBytes, now: now() });
  require(same(readBase(), record), "Production backup base rotated during checkpoint verification");
  verifyLock();
  publish(checkpoint);
  return checkpoint;
}

export function writePrivateEvidence(path, value) {
  const parent = dirname(path);
  const dir = lstatSync(parent);
  require(dir.isDirectory() && dir.uid === 0 && (dir.mode & 0o022) === 0, "Root-owned evidence directory required");
  const temp = join(parent, `.${basename(path)}-${randomBytes(16).toString("hex")}`);
  const fd = openSync(temp, "wx", 0o600);
  let retained = false;
  try {
    writeFileSync(fd, stableJson(value) + "\n");
    fsyncSync(fd);
    renameSync(temp, path);
    retained = true;
    const directory = openSync(parent, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally {
    closeSync(fd);
    if (!retained) unlinkSync(temp);
  }
}

async function main() {
  require(process.argv.length === 2 && process.env.LASH_SUCCESSOR_RECOVERY_CHECKPOINT_ENABLED === "true" &&
    process.platform === "linux" && process.arch === "x64" && process.geteuid() === 0, "Production checkpoint is disabled");
  const settings = JSON.parse(readRootEvidence(SUCCESSOR_CONFIG));
  const machine = readRootEvidence("/etc/machine-id", "machine-id").toString("utf8").trim();
  require(createHash("sha256").update(machine).digest("hex") === settings.machineIdSha256, "Wrong production machine");
  const docker = async argv => (await run("/usr/bin/docker", ["--host", "unix:///var/run/docker.sock", "exec", "-u",
    "postgres", cluster, ...argv], { env: { PATH: "/usr/bin:/bin", HOME: "/root", LANG: "C" },
    maxBuffer: 8192, timeout: 8000 })).stdout.trim();
  const query = async sql => JSON.parse(await docker(["psql", "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c",
    `SET statement_timeout='5s'; ${sql}`]));
  const ack = async segment => {
    if (!/^[0-9A-F]{24}$/u.test(segment)) throw new Error("Unknown WAL acknowledgement path");
    try { return await docker(["/bin/cat", `/var/lib/postgresql/lash-backup/ack/${segment}`]); }
    catch { return null; }
  };
  let publish = value => writePrivateEvidence(RECOVERY_POINT, value);
  if (process.env.LASH_SUCCESSOR_RECOVERY_SPOOL_ENABLED === "true") {
    const { checkpointSpoolPublisher, installedRecoverySpool } = await import("./recovery-spool-service.mjs");
    const { spool, authority } = installedRecoverySpool("source");
    publish = checkpointSpoolPublisher(spool, authority, createPrivateKey(process.env.PRODUCTION_CHECKPOINT_SIGNING_KEY));
  }
  await withProductionReleaseLock(lock => recordRecoveryPoint({ readBase: () => JSON.parse(readRootEvidence(baseRecordPath)),
    query, ack, archive: recoveryArchive(), verifyLock: lock.verify, publish }));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch { process.stderr.write("Recovery checkpoint disabled or unverified\n"); process.exitCode = 1; }
}
