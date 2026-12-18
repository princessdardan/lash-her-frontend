import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { appendFile, chmod, chown, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { PRODUCTION_CLUSTER, SELECTED_SERVICES, same, sha256, stableJson } from "./policy.mjs";
import { recoveryArchive } from "./recovery-archive.mjs";
import { BACKUP_STATE, RECOVERY_POINT, RESTORE_EVIDENCE, verifyRecoveryArchive } from "./successor-evidence.mjs";
import { readRootEvidence } from "./successor-adapter.mjs";

const image = "postgres@sha256:194e55feb2597b1465dbee81cc9fd8d204566cd2eb42c8d22fd6c931a38781b1";
const walSegmentBytes = 16 * 1024 ** 2;
const restoreSettings = "/etc/lash-her/automatic-production/restore-runner.json";
const restoreRoot = "/var/lib/lash-her/independent-restore";
const unpacker = fileURLToPath(new URL("../host/successor_restore_unpack.py", import.meta.url));
const run = promisify(execFile);
const require = (condition, message) => { if (!condition) throw new Error(message); };
const keyName = service => `lash_her_${service}_production`;
const tables = { frontend: ["training_enrollments", "order_payment_obligations"],
  course: ["courses", "users"], community: ["community_spaces"] };

const pausedQuery = `SELECT json_build_object('systemIdentifier', system_identifier::text,
  'major', current_setting('server_version_num')::int / 10000, 'inRecovery', pg_is_in_recovery(),
  'target', current_setting('recovery_target_name'), 'lsn', pg_last_wal_replay_lsn()::text,
  'paused', pg_get_wal_replay_pause_state(), 'readOnly', current_setting('transaction_read_only'),
  'noTcp', current_setting('listen_addresses') = '') FROM pg_control_system()`;
const isolatedDatabaseQuery = service => `SELECT json_build_object(
  'database', current_database(), 'readOnly', current_setting('transaction_read_only'),
  'journal', (SELECT json_agg(json_build_array(hash,created_at::text) ORDER BY id) FROM drizzle.__drizzle_migrations),
  'tables', (SELECT json_agg(tablename ORDER BY tablename) FROM pg_tables WHERE schemaname='public'
    AND tablename IN (${tables[service].map(name => `'${name}'`).join(",")})),
  'roles', (SELECT count(*) FROM pg_roles WHERE rolname IN ('${keyName(service)}_runtime', '${keyName(service)}_migration')
    AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
    AND (rolname != '${keyName(service)}_migration' OR NOT rolcanlogin)))`;

export async function produceRestoreProof({ checkpoint, baseRecord, archive, restore, signingKey, publish, now = Date.now }) {
  require(signingKey?.asymmetricKeyType === "ed25519", "Independent restore signing key required");
  const verified = await verifyRecoveryArchive({ checkpoint, baseRecord, ...archive, walSegmentBytes, now: now() });
  let databases;
  await restore(verified, checkpoint, async query => {
    const exactPoint = row => row?.systemIdentifier === PRODUCTION_CLUSTER && row.major === 18 && row.inRecovery === true &&
      row.paused === "paused" && row.target === checkpoint.name && row.lsn === checkpoint.lsn &&
      row.readOnly === "on" && row.noTcp === true;
    require(exactPoint(await query("postgres", pausedQuery)), "Restored PostgreSQL did not stop at the exact named point");
    const receipts = {};
    for (const service of SELECTED_SERVICES) {
      const database = keyName(service);
      const row = await query(database, isolatedDatabaseQuery(service));
      require(row.database === database && row.readOnly === "on" && row.roles === 2 &&
        same(row.tables, [...tables[service]].sort()) && Array.isArray(row.journal) && row.journal.length > 0 &&
        row.journal.every(entry => Array.isArray(entry) && entry.length === 2 && isDigest(entry[0]) && /^[0-9]{1,20}$/u.test(entry[1])),
      "Restored database, journal or role boundary differs");
      receipts[service] = { state: "restore-verified", receiptSha256: sha256(stableJson(row)) };
    }
    require(exactPoint(await query("postgres", pausedQuery)), "Isolated restore moved while verifying the databases");
    databases = receipts;
  });
  require(databases, "Independent restore database verification did not execute");
  const completedAt = new Date(now()).toISOString();
  require(Date.parse(completedAt) >= Date.parse(verified.terminal.lastModified) &&
    Date.parse(completedAt) - Date.parse(checkpoint.createdAt) <= 15 * 60_000, "Restore point expired during the drill");
  const kind = "production-restore-drill";
  const payload = { version: 1, systemIdentifier: PRODUCTION_CLUSTER, completedAt, recoveryPoint: checkpoint.name,
    recoveryLsn: checkpoint.lsn, base: baseRecord, archiveSnapshotSha256: verified.snapshotSha256, databases };
  const envelope = { version: 1, kind, payload,
    signature: sign(null, Buffer.from(stableJson([1, kind, payload])), signingKey).toString("base64url") };
  publish(envelope);
  return envelope;
}

const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/root", LANG: "C" };
async function fixedCommand(file, argv, timeout) {
  return (await run(file, argv, { env, timeout, maxBuffer: 2_000_000 })).stdout.trim();
}

/** Recover only inside an offline container with no routes, host socket
 * mounts, production environment variables or source volumes. */
export function isolatedRestore(archive, { command = fixedCommand, workRoot = restoreRoot, wait = delay } = {}) {
  const docker = (args, timeout = 15_000) => command("/usr/bin/docker", ["--host", "unix:///var/run/docker.sock", ...args], timeout);
  return async (inventory, checkpoint, verify) => {
    require(/^lash_release_[a-z0-9_]{1,46}$/u.test(checkpoint.name) && Number.isSafeInteger(inventory.timeline),
      "Invalid restore target");
    require(inventory.parts.reduce((total, part) => total + part.bytes, 0) <= 16 * 1024 ** 3, "Restore exceeds the drill budget");
    const work = await mkdtemp(join(workRoot, "recovery-"));
    const wal = join(work, "wal"), data = join(work, "data"), tar = join(work, "base.tar.gz");
    const config = join(work, "config"), container = `lash-pitr-${randomBytes(16).toString("hex")}`;
    let containerId;
    try {
      await mkdir(wal, { mode: 0o755 });
      await mkdir(config, { mode: 0o755 });
      await writeFile(tar, "", { mode: 0o600, flag: "wx" });
      for (const part of inventory.parts) {
        const file = join(work, "part");
        await archive.download(part, file);
        for await (const bytes of createReadStream(file)) await appendFile(tar, bytes);
        await rm(file);
      }
      for (const object of inventory.wal) {
        const segment = object.key.split("/").at(-2);
        require(/^[0-9A-F]{24}$/u.test(segment), "Invalid restore WAL filename");
        const file = join(wal, segment);
        await archive.download(object, file);
        await chmod(file, 0o644);
      }
      await command("/usr/bin/python3", ["-I", unpacker, tar, data], 180_000);
      const sandbox = ["--pull=never", "--platform=linux/amd64", "--network=none", "--read-only",
        "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--user=999:999",
        "--memory=1g", "--pids-limit=64", "--log-driver=none"];
      const mount = path => `type=bind,source=${path},target=/restore/${path.split("/").at(-1)}`;
      await docker(["run", "--rm", ...sandbox, "--entrypoint=pg_verifybackup",
        "--mount", mount(data) + ",readonly", image, "/restore/data"], 180_000);
      // This file replaces the archived config. Clear overrides PostgreSQL
      // reads from data after config_file, before allowing it to run.
      await writeFile(join(data, "postgresql.auto.conf"), "", { mode: 0o600, flag: "w" });
      await writeFile(join(data, "recovery.signal"), "", { mode: 0o600, flag: "wx" });
      await chown(join(data, "postgresql.auto.conf"), 999, 999);
      await chown(join(data, "recovery.signal"), 999, 999);
      await writeFile(join(config, "pg_hba.conf"), "local all postgres trust\n", { mode: 0o644, flag: "wx" });
      await writeFile(join(config, "postgresql.conf"), [
        "listen_addresses = ''", "unix_socket_directories = '/tmp'", "ssl = off", "archive_mode = off",
        "hba_file = '/restore/config/pg_hba.conf'", "shared_preload_libraries = ''", "hot_standby = on",
        "restore_command = 'cp /restore/wal/%f %p'", `recovery_target_name = '${checkpoint.name}'`,
        `recovery_target_timeline = '${inventory.timeline}'`, "recovery_target_action = 'pause'",
        "max_connections = 100", "max_prepared_transactions = 0", "default_transaction_read_only = on", "",
      ].join("\n"), { mode: 0o644, flag: "wx" });
      for (const path of [wal, config]) await chmod(path, 0o755);
      for (const name of ["pg_hba.conf", "postgresql.conf"]) await chmod(join(config, name), 0o644);
      const created = await docker(["create", ...sandbox, "--name", container, "--label", "lash-her.isolated-restore=true",
        "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777", "--entrypoint=postgres",
        "--mount", mount(data), "--mount", mount(wal) + ",readonly", "--mount", mount(config) + ",readonly",
        image, "-D", "/restore/data", "-c", "config_file=/restore/config/postgresql.conf"]);
      require(/^[a-f0-9]{64}$/u.test(created), "Exact isolated restore container identity required");
      containerId = created;
      require(await docker(["start", containerId]) === containerId, "Isolated restore did not start cleanly");
      const query = async (database, sql) => JSON.parse(await docker(["exec", containerId, "psql", "-XAtq", "-h", "/tmp", "-U", "postgres",
        "-v", "ON_ERROR_STOP=1", "-d", database, "-c", `BEGIN READ ONLY; SET LOCAL statement_timeout='5s'; ${sql}; COMMIT`]));
      for (let attempt = 0; attempt < 60; attempt++) {
        let state;
        try { state = await query("postgres", pausedQuery); } catch { /* Server may still be replaying. */ }
        if (state?.paused === "paused") return await verify(query);
        await wait(1000);
      }
      throw new Error("Isolated restore did not reach the named point");
    } finally {
      if (containerId) require(await docker(["rm", "--force", containerId]) === containerId, "Isolated restore cleanup unverified");
      await rm(work, { recursive: true, force: true });
    }
  };
}

export async function installedIndependentRestore(archive) {
  const work = await lstat(restoreRoot);
  require(work.isDirectory() && work.uid === 0 && (work.mode & 0o777) === 0o700, "Private independent restore work directory required");
  return isolatedRestore(archive);
}

async function main() {
  require(process.argv.length === 2 && process.env.LASH_SUCCESSOR_INDEPENDENT_RESTORE_ENABLED === "true" &&
    process.platform === "linux" && process.arch === "x64" && process.geteuid() === 0, "Independent restore is disabled");
  const settings = JSON.parse(readRootEvidence(restoreSettings));
  const machine = sha256(readRootEvidence("/etc/machine-id", "machine-id").toString("utf8").trim());
  require(settings.version === 1 && isDigest(settings.sourceMachineIdSha256) &&
    settings.restoreMachineIdSha256 === machine && machine !== settings.sourceMachineIdSha256,
  "Separate reviewed restore machine required");
  const signingKey = createPrivateKey(process.env.PRODUCTION_RESTORE_SIGNING_KEY);
  const baseRecord = JSON.parse(readRootEvidence(`${BACKUP_STATE}/last-base.json`));
  const checkpoint = JSON.parse(readRootEvidence(RECOVERY_POINT));
  const archive = recoveryArchive();
  const { writePrivateEvidence } = await import("./recovery-checkpoint.mjs");
  await produceRestoreProof({ checkpoint, baseRecord, archive, restore: await installedIndependentRestore(archive), signingKey,
    publish: value => writePrivateEvidence(RESTORE_EVIDENCE, value) });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await main(); }
  catch { process.stderr.write("Independent restore disabled or unverified\n"); process.exitCode = 1; }
}
