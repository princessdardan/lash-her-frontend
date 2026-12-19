import { isDigest } from "../ephemeral-staging/policy.mjs";
import { PRODUCTION_CLUSTER, PRODUCTION_DATABASE_HOST, SELECTED_SERVICES, same, sha256, stableJson, verifyOperatorEnvelope } from "./policy.mjs";

export const BACKUP_STATE = "/var/lib/lash-her/production-postgres/backup-state";
export const RECOVERY_POINT = `${BACKUP_STATE}/automatic-recovery-point.json`;
export const RESTORE_EVIDENCE = "/etc/lash-her/automatic-production/restore-evidence.json";
export const SCHEDULED_RECOVERY_EVIDENCE = "/etc/lash-her/automatic-production/recovery-evidence-set.json";
export const recoveryArchivePrefix = `production/lightsail-postgres/${PRODUCTION_CLUSTER}`;
const bodySha = /^[A-Za-z0-9+/]{43}=$/u;
const version = /^[A-Za-z0-9._+/=-]{1,1024}$/u;
const baseSuffix = /^\/base\/[0-9]{8}T[0-9]{6}Z-[a-f0-9-]{36}\/manifest\/([a-f0-9]{64})$/u;
const walSuffix = /^\/wal\/[A-F0-9]{24}\/([a-f0-9]{64})$/u;
const partSuffix = /^\/base\/[0-9]{8}T[0-9]{6}Z-[a-f0-9-]{36}\/part-[0-9]{5}\/([a-f0-9]{64})$/u;
const require = (condition, message) => { if (!condition) throw new Error(message); };
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value));

function backupRecord(row, pattern, allowNoVersion = false) {
  const suffix = typeof row?.key === "string" && row.key.startsWith(recoveryArchivePrefix) &&
    pattern.exec(row.key.slice(recoveryArchivePrefix.length));
  const checksum = suffix && Buffer.from(suffix[1], "hex").toString("base64");
  require(checksum && row.sha256Base64 === checksum && bodySha.test(checksum) &&
    ((typeof row.versionId === "string" && version.test(row.versionId) && row.versionId !== "null" && row.encryption === "AES256") ||
      (allowNoVersion && row.alreadyStored === true && row.versionId === undefined)),
  "Retained recovery object receipt invalid");
  return { key: row.key, checksum, ...(row.versionId ? { versionId: row.versionId } : {}) };
}

function lsn(value) {
  require(typeof value === "string" && /^[A-F0-9]{1,8}\/[A-F0-9]{1,8}$/u.test(value), "Invalid recovery LSN");
  const [high, low] = value.split("/").map(part => BigInt(`0x${part}`));
  return (high << 32n) + low;
}

async function mapBounded(rows, map) {
  const results = [];
  for (let offset = 0; offset < rows.length; offset += 4) {
    results.push(...await Promise.all(rows.slice(offset, offset + 4).map(map)));
  }
  return results;
}

export function recoveryObjectReader(headObject, now) {
  return async row => {
    const observed = await headObject(row);
    require(typeof observed?.VersionId === "string" && version.test(observed.VersionId) && observed.VersionId !== "null" &&
      (!row.versionId || observed.VersionId === row.versionId) && observed.ChecksumSHA256 === row.checksum &&
      observed.ServerSideEncryption === "AES256" && timestamp(observed.LastModified) && Date.parse(observed.LastModified) <= now &&
      Number.isSafeInteger(observed.ContentLength) && observed.ContentLength > 0 &&
      (row.bytes === undefined || row.bytes === observed.ContentLength),
    "Independent archive object verification failed");
    return { key: row.key, versionId: observed.VersionId, checksum: row.checksum, bytes: observed.ContentLength,
      lastModified: new Date(observed.LastModified).toISOString() };
  };
}

export async function readRecoveryBase(record, { object, getManifest }) {
  const base = await object(backupRecord(record, baseSuffix));
  require(base.bytes <= 512_000, "Production backup manifest unavailable");
  const rawManifest = await getManifest(base);
  require(Buffer.isBuffer(rawManifest) && rawManifest.length === base.bytes &&
    Buffer.from(sha256(rawManifest), "hex").toString("base64") === base.checksum, "Backup manifest bytes differ");
  const manifest = JSON.parse(rawManifest);
  const basePrefix = base.key.split("/manifest/")[0];
  require(manifest.format === 1 && manifest.archiveFormat === "tar.gz" && manifest.systemIdentifier === PRODUCTION_CLUSTER &&
    basePrefix === `${recoveryArchivePrefix}/base/${manifest.id}` && Array.isArray(manifest.parts) && manifest.parts.length > 0 &&
    manifest.parts.length <= 256 && Array.isArray(manifest.walRanges) && manifest.walRanges.length === 1,
  "Unsupported or ambiguous production recovery base manifest");
  const parts = await mapBounded(manifest.parts, (part, i) => {
    const name = `part-${String(i).padStart(5, "0")}`;
    require(part.name === name && isDigest(part.sha256) && part.key === `${basePrefix}/${name}/${part.sha256}` &&
      Number.isSafeInteger(part.bytes) && part.bytes > 0 && part.bytes <= 512 * 1024 ** 2, "Recovery base part inventory differs");
    const checked = backupRecord({ key: part.key, sha256Base64: Buffer.from(part.sha256, "hex").toString("base64"),
      alreadyStored: true }, partSuffix, true);
    return object({ ...checked, bytes: part.bytes });
  });
  return { base, parts, range: manifest.walRanges[0] };
}

export function recoveryWalNames(range, checkpoint, walSegmentBytes) {
  require(Number.isSafeInteger(walSegmentBytes) && walSegmentBytes >= 1024 * 1024 &&
    walSegmentBytes <= 1024 ** 3 && (2 ** 32) % walSegmentBytes === 0, "Invalid recovery WAL segment size");
  const start = lsn(range?.["Start-LSN"]), end = lsn(range?.["End-LSN"]), stop = lsn(checkpoint.lsn);
  const segment = BigInt(walSegmentBytes), perLog = 0x100000000n / segment;
  const first = start / segment, last = stop / segment;
  require(Number.isSafeInteger(range.Timeline) && range.Timeline > 0 && range.Timeline <= 0xFFFFFFFF &&
    checkpoint.timeline === range.Timeline && stop >= end && end >= start && last - first < 256n,
  "Recovery WAL range is incomplete or changed timeline");
  const hex = value => value.toString(16).toUpperCase().padStart(8, "0");
  return Array.from({ length: Number(last - first + 1n) }, (_, i) => {
    const number = first + BigInt(i);
    return hex(range.Timeline) + hex(number / perLog) + hex(number % perLog);
  });
}

/** Independently obtain every immutable archive object needed for this point. */
export async function verifyRecoveryArchive({ checkpoint, baseRecord, headObject, getManifest, walSegmentBytes, now = Date.now() }) {
  const savedBase = backupRecord(baseRecord, baseSuffix);
  require(checkpoint.version === 1 && checkpoint.systemIdentifier === PRODUCTION_CLUSTER &&
    /^lash_release_[a-z0-9_]{1,46}$/u.test(checkpoint.name ?? "") && timestamp(checkpoint.createdAt) &&
    Date.parse(checkpoint.createdAt) <= now && now - Date.parse(checkpoint.createdAt) <= 15 * 60_000 &&
    same(backupRecord(checkpoint.base, baseSuffix), savedBase),
  "Fresh named recovery point on the reviewed production base required");
  const object = recoveryObjectReader(headObject, now);
  const { base, parts, range } = await readRecoveryBase(baseRecord, { object, getManifest });
  require(Date.parse(base.lastModified) <= Date.parse(checkpoint.createdAt), "Recovery base postdates the named point");
  const names = recoveryWalNames(range, checkpoint, walSegmentBytes);
  require(Array.isArray(checkpoint.wal) && checkpoint.wal.length === names.length, "Recovery WAL range has missing entries");
  const wal = await mapBounded(checkpoint.wal, (row, i) => {
    const bound = backupRecord(row, walSuffix);
    require(bound.key.split("/").at(-2) === names[i], "Archived WAL range has a gap or mismatched segment");
    return object({ ...bound, bytes: walSegmentBytes });
  });
  const terminal = wal.at(-1);
  require(Date.parse(terminal.lastModified) >= Date.parse(checkpoint.createdAt), "Named checkpoint WAL is stale");
  return { base, parts, wal, timeline: range.Timeline, terminal,
    snapshotSha256: sha256(stableJson({ base, parts, wal, name: checkpoint.name, lsn: checkpoint.lsn })) };
}

export async function observeRecovery({ read, headObject, getManifest, restoreEvidencePublicKey, walSegmentBytes,
  scheduled = false, now = Date.now() }) {
  let baseRecord, checkpoint, restoreBytes;
  if (scheduled) {
    const snapshot = JSON.parse(read(SCHEDULED_RECOVERY_EVIDENCE));
    require(snapshot.version === 1 && Object.keys(snapshot).length === 4 && snapshot.baseRecord && snapshot.checkpoint && snapshot.proof,
      "Complete scheduled recovery evidence set required");
    ({ baseRecord, checkpoint } = snapshot);
    restoreBytes = Buffer.from(stableJson(snapshot.proof) + "\n");
  } else {
    baseRecord = JSON.parse(read(`${BACKUP_STATE}/last-base.json`));
    checkpoint = JSON.parse(read(RECOVERY_POINT));
    restoreBytes = read(RESTORE_EVIDENCE);
  }
  const restoreDrillSha256 = sha256(restoreBytes);
  const restore = verifyOperatorEnvelope(JSON.parse(restoreBytes), restoreEvidencePublicKey, "production-restore-drill");
  require(restore.version === 1 && restore.systemIdentifier === PRODUCTION_CLUSTER &&
    timestamp(restore.completedAt) && Date.parse(restore.completedAt) <= now &&
    Date.parse(restore.completedAt) >= Date.parse(checkpoint.createdAt) &&
    restore.recoveryPoint === checkpoint.name && restore.recoveryLsn === checkpoint.lsn &&
    same(Object.keys(restore.databases ?? {}).sort(), [...SELECTED_SERVICES].sort()) &&
    SELECTED_SERVICES.every(name => restore.databases[name]?.state === "restore-verified" && isDigest(restore.databases[name]?.receiptSha256)),
  "Restore drill did not verify the three production databases");
  const { base, terminal, snapshotSha256 } = await verifyRecoveryArchive({ checkpoint, baseRecord,
    headObject, getManifest, walSegmentBytes, now });
  require(same(backupRecord(restore.base, baseSuffix), backupRecord(baseRecord, baseSuffix)) &&
    restore.archiveSnapshotSha256 === snapshotSha256 &&
    Date.parse(restore.completedAt) >= Date.parse(terminal.lastModified), "Restore used different or stale archive versions");
  return { baseVersionSha256: sha256(stableJson(base)), archiveHeadSha256: sha256(stableJson(terminal)),
    restoreDrillSha256, archiveObservedAt: terminal.lastModified, snapshotSha256 };
}

const writerQuery = `SELECT json_build_object(
  'epoch', c.epoch, 'newWork', c.new_work, 'recovery', c.recovery,
  'target', c.target_sha256, 'environment', c.environment,
  'producers', (SELECT json_agg(json_build_object('producerSha256',p.producer_sha256,'commit',p.source_sha,'enabled',p.enabled))
                FROM frontend_admission.producers p),
  'unresolved', (SELECT count(*) FROM frontend_admission.operations WHERE state <> 'completed'))
  FROM frontend_admission.control c WHERE c.singleton`;
const journalQuery = `SELECT coalesce(json_agg(json_build_array(hash,created_at::text) ORDER BY id),'[]'::json)
  FROM drizzle.__drizzle_migrations`;

export async function observeMigrationReceipts({ binding, migration, query, read }) {
  require(/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(binding.releaseId), "Exact migration attempt required");
  const root = `/var/lib/lash-her/automatic-production/releases/${binding.releaseId}/results/${binding.releaseId}`;
  const outcome = JSON.parse(read(`${root}/migration-outcome.json`));
  const candidateBytes = read(`${root}/candidate.json`);
  const candidate = JSON.parse(candidateBytes);
  require(outcome.status === "DATABASES_VERIFIED" && outcome.phase === "completed" &&
    outcome.environment === "production" && outcome.releaseId === binding.releaseId &&
    outcome.trafficAuthorized === false && outcome.contractPhase === "p2" &&
    outcome.phase2ContractManifestSha256 === binding.phase2ContractSha256 &&
    outcome.candidateSha256 === sha256(candidateBytes) &&
    same(Object.keys(outcome.databaseReceiptSha256 ?? {}).sort(), [...SELECTED_SERVICES].sort()) &&
    candidate.releaseId === binding.releaseId && candidate.environment === "production" &&
    candidate.contractManifestSha256 === binding.contractSha256 &&
    candidate.phase2ContractManifestSha256 === binding.phase2ContractSha256 &&
    SELECTED_SERVICES.every(name => candidate.sources?.[name]?.commit === binding.sources[name].commit) &&
    Object.entries(binding.images).every(([name, image]) => candidate.artifacts?.[name]?.image === image),
  "Real locked operator migration outcome required");
  const rows = {};
  for (const name of SELECTED_SERVICES) {
    const planned = migration[name];
    const bytes = read(`${root}/${name}/database-receipt.json`, "container-receipt");
    const item = JSON.parse(bytes);
    const terminal = JSON.parse(read(`${root}/${name}/job-outcome.json`, "container-receipt"));
    const imageDigest = binding.images[`${name}Migration`].split("@")[1];
    const expectedService = name === "frontend" ? "frontend" : `lash-her-${name}-api`;
    const identity = { service: expectedService, releaseId: binding.releaseId, environment: "production",
      sourceCommit: binding.sources[name].commit, migrationImageDigest: imageDigest,
      phase2ContractManifestSha256: binding.phase2ContractSha256, schemaBaselineSha256: planned.schemaBaselineSha256,
      status: "DATABASE_VERIFIED" };
    // Course and Community job-outcome.json carry contract fields and status.
    // Their full bound identity is in database-receipt.json.
    const terminalIdentity = name === "frontend" ? identity : { status: "DATABASE_VERIFIED",
      contractPhase: "p2", phase2ContractManifestSha256: binding.phase2ContractSha256, trafficAuthorized: false };
    require(outcome.databaseReceiptSha256?.[name] === sha256(bytes) && isDigest(item.schemaBaselineSha256) &&
      item.operator === "Dardan" && item.contractPhase === "p2" && item.trafficAuthorized === false &&
      item.failureCode == null && terminal.failureCode == null &&
      Object.entries(identity).every(([key, value]) => item[key] === value) &&
      Object.entries(terminalIdentity).every(([key, value]) => terminal[key] === value) &&
      item.target?.host === PRODUCTION_DATABASE_HOST && item.target?.database === planned.database &&
      item.target?.port === 5432 && item.target?.serverMajor === 18 &&
      item.target?.user === `lash_her_${name}_production_migration`,
    "Production migration receipt identity or outcome differs");
    const database = planned.database;
    const entries = await query(database, journalQuery);
    require(Array.isArray(entries) && entries.length >= planned.pending.length &&
      entries.every(row => Array.isArray(row) && row.length === 2 && isDigest(row[0]) && /^[0-9]{1,20}$/u.test(row[1])),
    "Production migration journal unavailable");
    const prior = entries.slice(0, entries.length - planned.pending.length);
    const applied = entries.slice(prior.length);
    require(sha256(stableJson(prior)) === planned.journalSha256 &&
      same(applied.map(entry => entry[0]), planned.pending.map(row => row.sqlSha256)), "Production migration application differs");
    if (name === "frontend") {
      require([item, terminal].every(value => value.operator === "Dardan" && value.contractPhase === "p2" &&
        value.trafficAuthorized === false && value.migrationMode === "verify-current-only" && value.readOnlyVerified === true &&
        value.contractManifestSha256 === binding.contractSha256 && value.sqlArtifactSha256 === item.sqlArtifactSha256 &&
        value.recoveryRef === item.recoveryRef && same(value.target, item.target)) &&
        isDigest(item.sqlArtifactSha256) &&
        item.sqlArtifactSha256 === candidate.frontendMigration?.sqlArtifactSha256 &&
        typeof item.recoveryRef === "string" && item.recoveryRef.length > 0 && terminal.phase === "database-receipt" &&
        item.schemaVerified === true && item.runtimeRoleVerified === true &&
        same(item.applied, []) && planned.pending.length === 0, "Production frontend migration verification differs");
    } else {
      require(item.contractSha256 === binding.contractSha256.slice(7) &&
        item.runtimeImageDigest === binding.images[`${name}Runtime`].split("@")[1] &&
        item.preAppliedCount === prior.length && item.postAppliedCount === entries.length &&
        item.applyStarted === (applied.length > 0) && item.applyCompleted === (applied.length > 0) &&
        Array.isArray(item.schemaChecks) && item.schemaChecks.includes("exact-schema-catalog"),
      "Production API migration outcome differs");
    }
    rows[name] = { state: "verified", database, previousJournalSha256: planned.journalSha256,
      applied: planned.pending, receiptSha256: sha256(bytes), migrationLoginClosed: true };
  }
  const login = await query("postgres", `SELECT json_build_object('roles',
    (SELECT count(*) FROM pg_roles WHERE rolname ~ '^lash_her_(frontend|course|community)_production_migration$' AND NOT rolcanlogin),
    'sessions', (SELECT count(*) FROM pg_stat_activity WHERE usename ~ '^lash_her_(frontend|course|community)_production_migration$'))`);
  require(login.roles === 3 && login.sessions === 0, "Production migration logins or sessions still active");
  return rows;
}

export async function observeDatabasePlan({ query, plan, targetSha256, currentJournals = true }) {
  const status = await query("postgres", `SELECT json_build_object('id', system_identifier::text,
    'major',current_setting('server_version_num')::int / 10000, 'ssl',current_setting('ssl'),
    'archive',current_setting('archive_mode'), 'recovery',pg_is_in_recovery(),
    'walSegmentBytes',pg_size_bytes(current_setting('wal_segment_size'))) FROM pg_control_system()`);
  require(status.id === PRODUCTION_CLUSTER && status.major === 18 && status.ssl === "on" &&
    status.archive === "on" && status.recovery === false, "Live production PostgreSQL identity refused");
  for (const service of currentJournals ? SELECTED_SERVICES : []) {
    const entries = await query(`lash_her_${service}_production`, journalQuery);
    require(Array.isArray(entries) && entries.length > 0 && entries.every(row => Array.isArray(row) && row.length === 2 &&
      isDigest(row[0]) && /^[0-9]{1,20}$/u.test(row[1])) &&
      sha256(stableJson(entries)) === plan.migration[service].journalSha256, "Production migration journal drift");
  }
  const writer = await query("lash_her_frontend_production", writerQuery);
  const selected = [plan.runtime.serving, plan.runtime.standby];
  require(isDigest(targetSha256) && writer.target === targetSha256 && writer.environment === "production" &&
    writer.newWork === true && writer.recovery === true && writer.epoch === plan.runtime.epoch && writer.unresolved === 0 &&
    Array.isArray(writer.producers) && writer.producers.filter(item => item.enabled).length === 1 &&
    selected.every((row, index) => writer.producers.some(item => item.commit === row.commit &&
      item.producerSha256 === row.producerSha256 && item.enabled === (index === 0))), "Production writer and pending operations failed readback");
  return { ...writer, walSegmentBytes: status.walSegmentBytes };
}
