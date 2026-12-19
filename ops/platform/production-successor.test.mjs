import assert from "node:assert/strict";
import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import test from "node:test";
import { createProductionOperatorService } from "./production-deployment/host-service.mjs";
import { frontendMigrationArtifact } from "./frontend-migration.mjs";
import { executionRequest, PRODUCTION_CLUSTER, PRODUCTION_DATABASE_HOST, PRODUCTION_HOST, PRODUCTION_ORIGIN, PRODUCTION_PROJECT,
  sha256, stableJson, verifyOperatorEnvelope, verifyPreflight } from "./production-deployment/policy.mjs";
import { createSuccessorAdapter, SUCCESSOR_BUNDLE_CHECK, SUCCESSOR_DRIVER,
  verifyExecutableDeployment } from "./production-deployment/successor-adapter.mjs";
import { runSuccessorDriver } from "./production-deployment/successor-release-driver.mjs";
import { recordRecoveryPoint } from "./production-deployment/recovery-checkpoint.mjs";
import { produceRestoreProof } from "./production-deployment/recovery-restore.mjs";
import { openCheckpointCustody, sealCheckpointCustody } from "./production-deployment/recovery-custody.mjs";
import { acceptLocalRestore, observeAcceptedLocalRestore, privateRecoverySpools, queueRecoveryCheckpoint,
  receiveLocalCheckpoint, runLocalRestore } from "./production-deployment/recovery-spool.mjs";
import { moveSquareReplay } from "./production-deployment/replay-ownership.mjs";
import { checkpointSpoolPublisher, observeSpoolSelection, recoverySpoolAuthority, restoreSpoolSelection } from "./production-deployment/recovery-spool-service.mjs";
import { postMailboxReceipt, privateRecoveryAddress, receiveMailboxCheckpoint, recoveryMailboxClient,
  serveRecoveryMailbox } from "./production-deployment/recovery-mailbox.mjs";
import { getNativeOperatorEvidence, putNativeOperatorEvidence } from "./ephemeral-staging/native-operator-custody.mjs";
import { nativeOperatorStorage } from "./ephemeral-staging/native-operator-storage.mjs";
import { VerifiedInventoryMismatch, verifyProductionInventory } from "./production-deployment/production-inventory.mjs";
import { BACKUP_STATE, observeMigrationReceipts, observeRecovery, RECOVERY_POINT, RESTORE_EVIDENCE,
  SCHEDULED_RECOVERY_EVIDENCE } from "./production-deployment/successor-evidence.mjs";
import { VERCEL_PROJECT_BINDINGS } from "../../src/lib/env/application-environment.mjs";

const now = Date.parse("2026-12-17T12:00:00.000Z");
const stamp = offset => new Date(now + offset).toISOString();
const clock = () => now;
const dbs = ["frontend", "course", "community"];
const encoding = bytes => Buffer.from(sha256(bytes), "hex").toString("base64");
const signing = generateKeyPairSync("ed25519");
const pem = signing.publicKey.export({ format: "pem", type: "spki" });
const pgSegmentBytes = 16 * 1024 ** 2;
const backupRoot = `production/lightsail-postgres/${PRODUCTION_CLUSTER}`;
const baseId = "20261217T110000Z-c3f2662a-30bf-4a4d-939c-35874da5932c";

function signed(kind, payload) {
  return { version: 1, kind, payload, signature: sign(null, Buffer.from(stableJson([1, kind, payload])),
    signing.privateKey).toString("base64url") };
}

function recoveryFixture() {
  const objects = new Map(), files = new Map();
  function remote(path, bytes, modified, size = bytes.length) {
    const record = { key: `${path}/${sha256(bytes)}`, versionId: `version-${objects.size}`, encryption: "AES256",
      sha256Base64: encoding(bytes) };
    objects.set(record.key, { VersionId: record.versionId, ChecksumSHA256: record.sha256Base64, ContentLength: size,
      ServerSideEncryption: "AES256", LastModified: stamp(modified) });
    return record;
  }
  const partBytes = Buffer.from("fixture archive part");
  const part = remote(`${backupRoot}/base/${baseId}/part-00000`, partBytes, -180_000);
  const manifest = Buffer.from(JSON.stringify({ format: 1, archiveFormat: "tar.gz", id: baseId,
    systemIdentifier: PRODUCTION_CLUSTER, walRanges: [{ Timeline: 1, "Start-LSN": "0/1000010", "End-LSN": "0/2000020" }],
    parts: [{ name: "part-00000", key: part.key, bytes: partBytes.length, sha256: sha256(partBytes) }] }));
  const base = remote(`${backupRoot}/base/${baseId}/manifest`, manifest, -120_000);
  const wal = [1, 2, 3].map(number => remote(`${backupRoot}/wal/0000000100000000${String(number).padStart(8, "0")}`,
    Buffer.from(`fixture WAL ${number}`), number === 3 ? -30_000 : -90_000, pgSegmentBytes));
  const checkpoint = { version: 1, systemIdentifier: PRODUCTION_CLUSTER, name: "lash_release_fixture_1", createdAt: stamp(-60_000),
    timeline: 1, lsn: "0/3000040", base, wal };
  const describe = record => ({ key: record.key, versionId: record.versionId, checksum: record.sha256Base64,
    bytes: objects.get(record.key).ContentLength, lastModified: objects.get(record.key).LastModified });
  const restore = { version: 1, systemIdentifier: PRODUCTION_CLUSTER, completedAt: stamp(-10_000), recoveryPoint: checkpoint.name,
    recoveryLsn: checkpoint.lsn, base, archiveSnapshotSha256: sha256(stableJson({ base: describe(base),
      parts: [describe(part)], wal: wal.map(describe), name: checkpoint.name, lsn: checkpoint.lsn })),
    databases: Object.fromEntries(dbs.map(name => [name, {
      state: "restore-verified", receiptSha256: sha256(name),
    }])) };
  function save(path, value) { files.set(path, Buffer.from(JSON.stringify(value))); }
  save(`${BACKUP_STATE}/last-base.json`, base);
  save(RECOVERY_POINT, checkpoint);
  save(RESTORE_EVIDENCE, signed("production-restore-drill", restore));
  return { files, objects, manifest, base, checkpoint, restore, save, part, wal,
    observe: () => observeRecovery({ now, read: path => files.get(path),
      headObject: async row => objects.get(row.key), getManifest: async () => manifest,
      restoreEvidencePublicKey: pem, walSegmentBytes: pgSegmentBytes }) };
}

test("independent recovery verification requires every backup part and a gap-free versioned WAL range to the restored point", async () => {
  const f = recoveryFixture();
  const proof = await f.observe();
  assert.equal(proof.archiveObservedAt, stamp(-30_000));
  for (const corrupt of [
    fixture => { fixture.objects.delete(fixture.part.key); },
    fixture => { fixture.objects.get(fixture.wal[1].key).VersionId = "changed"; },
    fixture => { fixture.checkpoint.wal.splice(1, 1); fixture.save(RECOVERY_POINT, fixture.checkpoint); },
    fixture => { fixture.checkpoint.wal.reverse(); fixture.save(RECOVERY_POINT, fixture.checkpoint); },
    fixture => { fixture.checkpoint.createdAt = stamp(-16 * 60_000); fixture.save(RECOVERY_POINT, fixture.checkpoint); },
    fixture => { fixture.restore.recoveryPoint = "lash_release_other"; fixture.save(RESTORE_EVIDENCE, signed("production-restore-drill", fixture.restore)); },
    fixture => { fixture.manifest[0] ^= 1; },
  ]) {
    const changed = recoveryFixture();
    corrupt(changed);
    await assert.rejects(changed.observe());
  }
});

test("native evidence storage reads only exact attested ciphertext and refuses alternate storage metadata or launch", async () => {
  const settings = { bucket: "lash-her-ephemeral-stage-owned39", account: "123456789012", region: "us-east-1" };
  const identity = { releaseId: "p1-480-1", candidateSha256: sha256("candidate"), launchNonce: "a".repeat(32) };
  const originals = Object.fromEntries(dbs.map(name => [name, Object.fromEntries(["database", "terminal", "schema"]
    .map(field => [field, Buffer.from(`private fixture ${name} ${field}`)]))]));
  const index = Object.fromEntries(dbs.map(name => [name, { version: 1, databaseSha256: sha256(originals[name].database),
    terminalSha256: sha256(originals[name].terminal), schemaBaselineSha256: sha256(originals[name].schema) }]));
  const recipient = generateKeyPairSync("x25519");
  let pinnedName, encrypted, metadata, actionLog = [], failure;
  const command = async (file, args, { env }) => {
    const action = args[args.indexOf("s3api") + 1];
    actionLog.push(action);
    assert.equal(file, "/usr/local/bin/aws");
    assert.equal(args[args.indexOf("--region") + 1], settings.region);
    assert.equal(args[args.indexOf("--expected-bucket-owner") + 1], settings.account);
    assert.equal(args[args.indexOf("--bucket") + 1], settings.bucket);
    const name = args[args.indexOf("--key") + 1];
    if (action === "put-object") {
      assert.equal(args[args.indexOf("--if-none-match") + 1], "*");
      encrypted = readFileSync(args[args.indexOf("--body") + 1]);
      assert.ok(!encrypted.includes(originals.community.schema));
      pinnedName = name;
      metadata = { VersionId: "opaque-version", ServerSideEncryption: "AES256", ContentLength: encrypted.length,
        ChecksumSHA256: args[args.indexOf("--checksum-sha256") + 1] };
    } else {
      assert.equal(env.AWS_EC2_METADATA_DISABLED, "true");
      assert.equal(args[args.indexOf("--version-id") + 1], metadata.VersionId);
      assert.ok(name.startsWith(`operator-evidence/${identity.releaseId}/`));
      if (name !== pinnedName) throw new Error("object belongs to another launch");
      if (action === "get-object") writeFileSync(args.at(-1), failure === "contents" ? Buffer.alloc(encrypted.length) : encrypted);
    }
    return { stdout: JSON.stringify(failure === "metadata" ? { ...metadata, ContentLength: metadata.ContentLength + 1 } : metadata) };
  };
  const reference = await putNativeOperatorEvidence({ identity, index, originals,
    recipient: recipient.publicKey.export({ format: "pem", type: "spki" }), put: nativeOperatorStorage(settings, "write", command).put });
  const read = nativeOperatorStorage(settings, "read", command).read;
  const request = { identity, index, reference, recipient: recipient.privateKey, read };
  assert.deepEqual(await getNativeOperatorEvidence(request), originals);
  assert.deepEqual(actionLog, ["put-object", "head-object", "get-object"]);
  failure = "metadata";
  actionLog = [];
  await assert.rejects(getNativeOperatorEvidence(request), /metadata differs/u);
  assert.deepEqual(actionLog, ["head-object"]);
  failure = "contents";
  await assert.rejects(getNativeOperatorEvidence(request), /bytes differ/u);
  failure = undefined;
  await assert.rejects(getNativeOperatorEvidence({ ...request, identity: { ...identity, launchNonce: "b".repeat(32) } }), /request refused/u);
  await assert.rejects(getNativeOperatorEvidence({ ...request, identity: { ...identity, candidateSha256: sha256("other") } }));
  await assert.rejects(getNativeOperatorEvidence({ ...request, recipient: generateKeyPairSync("x25519").privateKey }));
});

test("the successor checkpoint producer archives one exact named point and refuses an incomplete chain", async () => {
  for (const failure of [null, "missing-segment", "cluster", "base-changed"]) {
    const f = recoveryFixture(), calls = [];
    let time = Date.parse(f.checkpoint.createdAt), published;
    const nonTerminal = f.wal[0].key.split("/").at(-2);
    const useBase = () => failure === "base-changed" && time === now ? { ...f.base, versionId: "different" } : f.base;
    const record = () => recordRecoveryPoint({ readBase: useBase, now: () => time, nonce: () => "a".repeat(24),
      verifyLock: () => {}, publish: value => { published = value; },
      archive: { headObject: async row => f.objects.get(row.key), getManifest: async () => f.manifest },
      ack: async segment => failure === "missing-segment" && segment === nonTerminal ? null :
        f.wal.find(row => row.key.split("/").at(-2) === segment).key.split("/").at(-1),
      query: async sql => {
        if (sql.includes("pg_control_system")) return { systemIdentifier: failure === "cluster" ? "1" : PRODUCTION_CLUSTER,
          major: 18, ssl: "on", recovery: false, archive: "on", walSegmentBytes: pgSegmentBytes,
          archiveCommand: "/usr/local/libexec/lash-her/production-postgres-archive-wal %p %f" };
        if (sql.includes("pg_create_restore_point")) {
          calls.push(sql);
          return { lsn: f.checkpoint.lsn, segment: f.wal.at(-1).key.split("/").at(-2) };
        }
        assert.match(sql, /pg_switch_wal/u);
        time = now;
        return {};
      },
    });
    if (failure) {
      await assert.rejects(record());
      assert.equal(published, undefined);
      assert.equal(calls.length, failure === "cluster" ? 0 : 1);
    } else {
      assert.equal(await record(), published);
      assert.equal(published.name, `lash_release_${"a".repeat(24)}`);
      assert.deepEqual(published.wal, f.wal);
    }
  }
});

test("independent restore proof is signed only after read-only observations at the exact WAL point", async () => {
  const f = recoveryFixture();
  const tableNames = { frontend: ["order_payment_obligations", "training_enrollments"], course: ["courses", "users"],
    community: ["community_spaces"] };
  for (const failure of [null, "wrong-lsn", "login-open", "no-observation", "cleanup"]) {
    let persisted, checks = 0;
    const operation = () => produceRestoreProof({
      checkpoint: f.checkpoint, baseRecord: f.base, signingKey: signing.privateKey, now: clock,
      archive: { headObject: async row => f.objects.get(row.key), getManifest: async () => f.manifest },
      publish: envelope => { persisted = envelope; },
      restore: async (inventory, _checkpoint, verify) => {
        assert.deepEqual(inventory.wal.map(row => row.versionId), f.wal.map(row => row.versionId));
        if (failure === "no-observation") return { recorded: true };
        await verify(async (name, query) => {
          checks++;
          if (name === "postgres") return { systemIdentifier: PRODUCTION_CLUSTER, major: 18, inRecovery: true,
            target: f.checkpoint.name, lsn: failure === "wrong-lsn" ? "0/3000041" : f.checkpoint.lsn,
            paused: "paused", readOnly: "on", noTcp: true };
          assert.match(query, /NOT rolcanlogin/u);
          const service = name.split("_")[2];
          return { database: name, readOnly: "on", roles: failure === "login-open" ? 1 : 2,
            tables: tableNames[service], journal: [[sha256("restored"), "1700000000000"]] };
        });
        if (failure === "cleanup") throw new Error("Unknown container cleanup");
      },
    });
    if (failure) {
      await assert.rejects(operation());
      assert.equal(persisted, undefined);
    } else {
      assert.equal(await operation(), persisted);
      assert.equal(checks, 5);
      const proof = verifyOperatorEnvelope(persisted, pem, "production-restore-drill");
      assert.equal(proof.archiveSnapshotSha256, f.restore.archiveSnapshotSha256);
      f.save(RESTORE_EVIDENCE, persisted);
      assert.equal((await f.observe()).snapshotSha256, proof.archiveSnapshotSha256);
    }
  }
});

test("independent recovery spools only admit a current verified restore and fence interrupted attempts", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lash-recovery-spools-")));
  try {
    const source = join(root, "source"), destination = join(root, "restore");
    mkdirSync(source, { mode: 0o700 });
    mkdirSync(destination, { mode: 0o700 });
    symlinkSync(destination, join(root, "link"));
    assert.throws(() => privateRecoverySpools({ source, restore: source }), /separate/u);
    assert.throws(() => privateRecoverySpools({ source, restore: join(root, "link") }), /Exact/u);
    chmodSync(destination, 0o755);
    assert.throws(() => privateRecoverySpools({ source, restore: destination }), /Private/u);
    chmodSync(destination, 0o700);
    const spool = privateRecoverySpools({ source, restore: destination });
    const trust = { publicKey: pem, source: sha256("source"), destination: sha256("restore") };
    const restoreKeys = generateKeyPairSync("ed25519");
    const restoreKey = restoreKeys.publicKey.export({ format: "pem", type: "spki" });
    const f = recoveryFixture();
    const archive = { headObject: async row => f.objects.get(row.key), getManifest: async () => f.manifest };
    const current = { checkpoint: f.checkpoint, baseRecord: f.base };
    const id = queueRecoveryCheckpoint(spool, { ...trust, checkpoint: f.checkpoint, base: f.base }, signing.privateKey, now);
    assert.throws(() => receiveLocalCheckpoint(spool, id, { ...trust, destination: sha256("wrong") }, now), /identities/u);
    receiveLocalCheckpoint(spool, id, trust, now);
    assert.throws(() => receiveLocalCheckpoint(spool, id, trust, now), { code: "EEXIST" });
    const tables = { frontend: ["order_payment_obligations", "training_enrollments"], course: ["courses", "users"],
      community: ["community_spaces"] };
    const restore = async (_verified, _checkpoint, verify) => verify(async name => name === "postgres"
      ? { systemIdentifier: PRODUCTION_CLUSTER, major: 18, inRecovery: true, target: f.checkpoint.name, lsn: f.checkpoint.lsn,
        paused: "paused", readOnly: "on", noTcp: true }
      : { database: name, readOnly: "on", roles: 2, tables: tables[name.split("_")[2]], journal: [[sha256(name), "1700000000000"]] });
    await runLocalRestore(spool, id, trust, restoreKeys.privateKey, { archive, restore, now: clock });
    const options = { current, archive, walSegmentBytes: pgSegmentBytes, now };
    await assert.rejects(observeAcceptedLocalRestore(spool, id, trust, restoreKey, options), { code: "ENOENT" });
    await assert.rejects(acceptLocalRestore(spool, id, trust, pem, options), /signature refused/u);
    await assert.rejects(acceptLocalRestore(spool, id, trust, restoreKey, { ...options, current: {} }), /superseded/u);
    assert.equal((await acceptLocalRestore(spool, id, trust, restoreKey, options)).snapshotSha256, f.restore.archiveSnapshotSha256);
    assert.equal((await observeAcceptedLocalRestore(spool, id, trust, restoreKey, options)).snapshotSha256, f.restore.archiveSnapshotSha256);
    await assert.rejects(acceptLocalRestore(spool, id, trust, restoreKey, options), { code: "EEXIST" });
    await assert.rejects(observeAcceptedLocalRestore(spool, id, trust, restoreKey, { ...options, now: now + 900_000 }), /recent/u);
    const next = { ...f.checkpoint, name: "lash_release_failure" };
    const failed = queueRecoveryCheckpoint(spool, { ...trust, checkpoint: next, base: f.base }, signing.privateKey, now);
    receiveLocalCheckpoint(spool, failed, trust, now);
    await assert.rejects(runLocalRestore(spool, failed, trust, restoreKeys.privateKey, { archive, restore: async () => {}, now: clock }),
      /verification did not execute/u);
    await assert.rejects(runLocalRestore(spool, failed, trust, restoreKeys.privateKey, { archive, restore, now: clock }), { code: "EEXIST" });
    await assert.rejects(acceptLocalRestore(spool, failed, trust, restoreKey, { ...options, current: { ...current, checkpoint: next } }),
      { code: "ENOENT" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scheduled local recovery retains the previous verified snapshot until the newly selected restore completes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lash-scheduled-recovery-")));
  try {
    const source = join(root, "source"), restore = join(root, "restore");
    mkdirSync(source, { mode: 0o700 });
    mkdirSync(restore, { mode: 0o700 });
    const spool = privateRecoverySpools({ source, restore });
    const restoreKeys = generateKeyPairSync("ed25519");
    const settings = { version: 1, sourceMachineIdSha256: sha256("source"), restoreMachineIdSha256: sha256("restore"),
      checkpointPublicKey: pem, restorePublicKey: restoreKeys.publicKey.export({ format: "pem", type: "spki" }) };
    const from = recoverySpoolAuthority(settings, settings.sourceMachineIdSha256, "source");
    const to = recoverySpoolAuthority(settings, settings.restoreMachineIdSha256, "restore");
    assert.throws(() => recoverySpoolAuthority(settings, settings.sourceMachineIdSha256, "restore"), /machine role/u);
    assert.throws(() => checkpointSpoolPublisher(spool, from, restoreKeys.privateKey), /signing key/u);
    const fixture = recoveryFixture();
    const archive = { headObject: async row => fixture.objects.get(row.key), getManifest: async () => fixture.manifest };
    const tables = { frontend: ["order_payment_obligations", "training_enrollments"], course: ["courses", "users"], community: ["community_spaces"] };
    let restores = 0;
    const options = { archive, now: clock, async restore(_inventory, point, verify) {
      restores++;
      await verify(async name => name === "postgres" ? { systemIdentifier: PRODUCTION_CLUSTER, major: 18,
        inRecovery: true, paused: "paused", target: point.name, lsn: point.lsn, readOnly: "on", noTcp: true }
        : { database: name, readOnly: "on", roles: 2, tables: tables[name.split("_")[2]], journal: [[sha256(name), "1700000000000"]] });
    } };
    let published, currentBase = fixture.base;
    const accept = () => observeSpoolSelection(spool, from, { archive, now: clock, readBase: () => currentBase,
      publish: snapshot => { published = snapshot; }, withLock: work => work({ verify() {} }) });
    const read = at => observeRecovery({ ...archive, scheduled: true, walSegmentBytes: pgSegmentBytes, now: at,
      restoreEvidencePublicKey: settings.restorePublicKey, read(path) {
        assert.equal(path, SCHEDULED_RECOVERY_EVIDENCE);
        return Buffer.from(stableJson(published));
      } });
    const queue = checkpointSpoolPublisher(spool, from, signing.privateKey, clock);
    queue(fixture.checkpoint);
    await assert.rejects(accept(), { code: "ENOENT" });
    assert.equal(await restoreSpoolSelection(spool, to, restoreKeys.privateKey, options), "restored");
    assert.equal(await restoreSpoolSelection(spool, to, restoreKeys.privateKey, options), "retained");
    assert.equal(restores, 1);
    await accept();
    const old = await read(now);
    queue({ ...fixture.checkpoint, name: "lash_release_next_scheduled" });
    await assert.rejects(accept(), { code: "ENOENT" });
    assert.deepEqual(await read(now), old);
    await assert.rejects(read(now + 15 * 60_000), /fresh named/iu);
    assert.equal(await restoreSpoolSelection(spool, to, restoreKeys.privateKey, options), "restored");
    currentBase = { ...fixture.base, versionId: "rotated" };
    await assert.rejects(accept(), /superseded base/u);
    assert.deepEqual(await read(now), old);
    currentBase = fixture.base;
    await accept();
    assert.notEqual((await read(now)).restoreDrillSha256, old.restoreDrillSha256);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("scheduled recovery units require their own local activation markers", () => {
  for (const mode of ["restore", "accept"]) {
    const prefix = `lash-successor-${mode}-spool`;
    const read = suffix => readFileSync(new URL(`./production-deployment/systemd/${prefix}.${suffix}`, import.meta.url), "utf8");
    const flag = `ConditionPathExists=/etc/lash-her/automatic-production/${mode}-spool.enabled`;
    assert.ok(read("timer").includes(flag) && read("service").includes(flag));
    assert.ok(read("timer").includes(`Unit=${prefix}.service`));
    assert.ok(read("service").includes(`recovery-spool-service.mjs ${mode}`));
  }
});

test("the recovery mailbox delivers signed requests and receipts between separate spools over pinned mTLS", async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lash-recovery-mailbox-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const machineSpool = name => {
    const directories = Object.fromEntries(["source", "restore"].map(role => [role, join(root, `${name}-${role}`)]));
    for (const directory of Object.values(directories)) mkdirSync(directory, { mode: 0o700 });
    return privateRecoverySpools(directories);
  };
  const generate = (name, certName) => {
    const key = join(root, `${name}.key`), cert = join(root, `${name}.pem`);
    execFileSync("openssl", ["req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${certName}`,
      "-days", "1", "-keyout", key, "-out", cert], { stdio: "ignore" });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  };
  const sourceTls = generate("source", "recovery.internal"), restoreTls = generate("restore", "restore.internal");
  const fingerprint = ({ cert }) => sha256(new X509Certificate(cert).raw);
  const source = machineSpool("producer"), restore = machineSpool("consumer"), fixture = recoveryFixture();
  const restoreKeys = generateKeyPairSync("ed25519");
  const trust = { publicKey: pem, source: sha256("mailbox-source"), destination: sha256("mailbox-restore") };
  const authority = { trust, restorePublicKey: restoreKeys.publicKey.export({ format: "pem", type: "spki" }) };
  const queue = checkpointSpoolPublisher(source, authority, signing.privateKey, clock);
  queue(fixture.checkpoint);
  const first = source.selected();
  const server = serveRecoveryMailbox({ spool: source, authority, now: clock, peerSha256: fingerprint(restoreTls),
    tls: { ...sourceTls, ca: restoreTls.cert } });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const options = { host: "127.0.0.1", servername: "recovery.internal", port: server.address().port,
    peerSha256: fingerprint(sourceTls), tls: { ...restoreTls, ca: sourceTls.cert } };
  assert.equal(privateRecoveryAddress("127.0.0.1"), false);
  assert.equal(privateRecoveryAddress("172.31.122.42"), true);
  const client = recoveryMailboxClient(options);
  await assert.rejects(recoveryMailboxClient({ ...options, tls: { ca: sourceTls.cert } }).read());
  await assert.rejects(recoveryMailboxClient({ ...options, peerSha256: sha256("incorrect certificate") }).read(), /TLS peer/u);
  await assert.rejects(receiveMailboxCheckpoint(restore, client, { ...trust, destination: sha256("wrong") }, now), /identities/u);
  assert.equal(await receiveMailboxCheckpoint(restore, client, trust, now), first);
  await assert.rejects(client.send({ signature: "wrong" }), /refused custody/u);
  assert.throws(() => source.read(source.restore, first, "receipt"), { code: "ENOENT" });
  const archive = { headObject: async row => fixture.objects.get(row.key), getManifest: async () => fixture.manifest };
  const tables = { frontend: ["order_payment_obligations", "training_enrollments"], course: ["courses", "users"], community: ["community_spaces"] };
  const result = await restoreSpoolSelection(restore, authority, restoreKeys.privateKey, { archive, now: clock,
    restore: async (_inventory, point, verify) => verify(async name => name === "postgres"
      ? { systemIdentifier: PRODUCTION_CLUSTER, major: 18, inRecovery: true, paused: "paused",
        target: point.name, lsn: point.lsn, readOnly: "on", noTcp: true }
      : { database: name, readOnly: "on", roles: 2, tables: tables[name.split("_")[2]], journal: [[sha256(name), "1700000000000"]] }) });
  assert.equal(result, "restored");
  await postMailboxReceipt(restore, client, authority, first, now);
  await postMailboxReceipt(restore, client, authority, first, now);
  let accepted;
  await observeSpoolSelection(source, authority, { archive, now: clock, readBase: () => fixture.base,
    publish: value => { accepted = value; }, withLock: work => work({ verify() {} }) });
  assert.equal(accepted.checkpoint.name, fixture.checkpoint.name);
  const older = await client.read();
  queue({ ...fixture.checkpoint, name: "lash_release_mailbox_second", createdAt: stamp(-1000) });
  await assert.rejects(postMailboxReceipt(restore, client, authority, first, now), /refused custody/u);
  assert.equal(await receiveMailboxCheckpoint(restore, client, trust, now), source.selected());
  await assert.rejects(receiveMailboxCheckpoint(restore, { read: async () => older }, trust, now), /stale recovery/iu);
});

test("checkpoint custody rejects altered, expired and wrong-machine envelopes", () => {
  const f = recoveryFixture(), source = sha256("source-machine"), destination = sha256("restore-machine");
  const context = { publicKey: pem, source, destination };
  const signedCheckpoint = sealCheckpointCustody({ checkpoint: f.checkpoint, base: f.base, source, destination }, signing.privateKey, now);
  assert.deepEqual(openCheckpointCustody(signedCheckpoint, context, now), { checkpoint: f.checkpoint, baseRecord: f.base });
  assert.throws(() => openCheckpointCustody(signedCheckpoint, { ...context, destination: source }, now), /identities/iu);
  assert.throws(() => openCheckpointCustody(signedCheckpoint, context, now + 15 * 60_000), /recent/iu);
  const modified = structuredClone(signedCheckpoint);
  modified.payload.checkpoint.lsn = "0/5000010";
  assert.throws(() => openCheckpointCustody(modified, context, now), /signature/iu);
});

test("reviewed Square worker ownership advances and reverses under both locks without retiring receipt history", async () => {
  const unit = "lash-her-square-holding-replay.service", machine = sha256("owned machine");
  const row = index => ({ authority: "lightsail", deployment: `dpl_owned${index}`, source: index.toString(16).repeat(40),
    host: `owned${index}.vercel.app` });
  const historicalFence = { ...row(9), authority: "neon" };
  const contractData = { version: 1, service: unit, machine, expiresAt: stamp(60_000), unitSha256: sha256("unit"),
    workerSha256: sha256("worker"), managedIntakeSha256: sha256("intake"), controlFileSha256: sha256("control"),
    flockIdentitySha256: sha256("flock identity"), historyCapacity: 16, historicalFence };
  for (const failure of [null, "wrong-machine", "unsettled", "worker-differs", "no-flock", "lost-acknowledgment", "resume-uncertain",
    "overflow", "dual-owner", "wrong-historical", "historical-as-target"]) {
    const to = failure === "historical-as-target" ? historicalFence : row(2), from = row(1);
    const previous = [...(failure === "overflow" ? [3, 4, 5] : [3, 4, 5, 6, 7, 8]).map(row),
      failure === "wrong-historical" ? { ...historicalFence, source: "b".repeat(40) } : historicalFence];
    let control = { writeAuthority: "lightsail", active: from, previous }, running = true, generation = 1, withLock = false;
    let intent, sealed = false, replaced = 0;
    const acknowledgments = sha256("all prior settled acknowledgments");
    const controls = {
      async observe() {
        return { control: structuredClone(control), worker: { unit, unitSha256: contractData.unitSha256, generation,
          workerSha256: failure === "worker-differs" ? sha256("wrong") : contractData.workerSha256,
          flockIdentitySha256: contractData.flockIdentitySha256, controlFileSha256: contractData.controlFileSha256,
          state: running ? "running" : "drained", owners: running
            ? [control.active.deployment, ...(failure === "dual-owner" ? [row(10).deployment] : [])] : [] },
        intake: { configSha256: contractData.managedIntakeSha256, state: "open", service: unit, writer: control.active.deployment },
        effects: { activeClaims: 0, unsettled: failure === "unsettled" ? 1 : 0,
          acknowledgmentsSha256: !running && failure === "lost-acknowledgment" ? sha256("lost") : acknowledgments } };
      },
      async drain(service, expectedGeneration) {
        assert.equal(service, unit);
        assert.equal(expectedGeneration, generation);
        running = false;
      },
      async withWorkerFlock(identity, callback) {
        assert.equal(identity, contractData.flockIdentitySha256);
        if (failure === "no-flock") throw new Error("worker flock busy");
        withLock = true;
        try { await callback({ verify() { assert.ok(withLock); } }); }
        finally { withLock = false; }
      },
      async replaceUnderFlock(oldSha256, next) {
        assert.ok(withLock);
        assert.equal(sha256(stableJson(control)), oldSha256);
        control = structuredClone(next);
        replaced++;
      },
      async resume(service, id) {
        assert.equal(service, unit);
        assert.equal(id, control.active.deployment);
        if (failure === "resume-uncertain") throw new Error("ambiguous service restart");
        running = true;
        generation++;
      },
    };
    const options = { contract: signed("production-square-replay-contract", { ...contractData,
      historyCapacity: failure === "overflow" ? 4 : contractData.historyCapacity }), publicKey: pem,
      machine: failure === "wrong-machine" ? sha256("other") : machine, controls, now: clock, releaseLock: { verify() {} },
      async recordIntent(record) {
        assert.equal(intent, undefined);
        intent = record;
        return record;
      },
      async sealIntent(record, result) {
        assert.equal(record, intent);
        assert.equal(record.acknowledgmentsSha256, result.acknowledgmentsSha256);
        sealed = true;
      } };
    if (failure) {
      await assert.rejects(moveSquareReplay({ ...options, from, to }));
      assert.equal(sealed, false);
      assert.equal(replaced, failure === "resume-uncertain" ? 1 : 0);
      assert.equal(Boolean(intent), ["no-flock", "lost-acknowledgment", "resume-uncertain"].includes(failure));
    } else {
      assert.deepEqual(await moveSquareReplay({ ...options, from, to }), { managedIntake: true, replayOwners: [to.deployment], unsettled: 0 });
      assert.deepEqual(control.previous, [from, ...previous]);
      assert.ok(sealed);
      sealed = false;
      intent = undefined;
      await moveSquareReplay({ ...options, from: to, to: from });
      assert.deepEqual(control, { writeAuthority: "lightsail", active: from, previous: [to, ...previous] });
      assert.ok(sealed);
    }
  }
});

test("production stock smoke requires independently rendered catalog and detail quantities at both aliases", async () => {
  const rows = [{ productId: "product-a", variantKey: "variant-one", available: 3 },
    { productId: "product-b", variantKey: null, available: 0 }];
  const a = { _id: "product-a", slug: "product-a", isAvailable: true, variants: [
    { _key: "variant-one", isAvailable: true, availableQuantity: 3 },
  ] };
  const b = { _id: "product-b", slug: { current: "product-b" }, isAvailable: false, availableQuantity: 0 };
  for (const failure of [null, "sold-out", "stale-detail", "drift"]) {
    const requests = [];
    let reads = 0;
    const readStock = async () => ++reads === 2 && failure === "drift" ? rows.slice(1) : rows;
    const fetch = async value => {
      const url = new URL(value);
      requests.push(url.href);
      const products = url.pathname === "/products" ? [a, b] : url.pathname.endsWith("product-a") ? [
        failure === "stale-detail" && url.hostname === "lashher.com" ?
          { ...a, variants: [{ ...a.variants[0], availableQuantity: undefined }] } : a,
      ] : [failure === "sold-out" ? { ...b, isAvailable: true } : b];
      const flight = "3:" + JSON.stringify({ products }) + "\n";
      return new Response(`<head></head><script>self.__next_f.push(${JSON.stringify([1, flight])})</script>`,
        { headers: { "content-type": "text/html" } });
    };
    if (failure === "sold-out") await assert.rejects(verifyProductionInventory(readStock, fetch), VerifiedInventoryMismatch);
    else if (failure) await assert.rejects(verifyProductionInventory(readStock, fetch), error =>
      !(error instanceof VerifiedInventoryMismatch) && /inventory/iu.test(error.message));
    else {
      await verifyProductionInventory(readStock, fetch);
      assert.equal(reads, 2);
      assert.equal(requests.length, 6);
      assert.ok(requests.includes("https://lashher.com/products/product-b"));
      assert.ok(requests.includes("https://lash-her-frontend.vercel.app/products/product-a"));
    }
  }
});

test("the source-backed driver reads only verified cached SQL and refuses unavailable mutations", () => {
  const sources = Object.fromEntries(dbs.map(service => [service, { commit: "a".repeat(40) }]));
  const images = Object.fromEntries(dbs.map(service => [`${service}Migration`,
    `ghcr.io/princessdardan/lash-her-platform-${service}-migration@sha256:${sha256(service)}`]));
  const binding = { releaseId: "p1-14-1", launchNonce: "b".repeat(32), sources, images,
    candidateSha256: sha256("candidate"), acceptanceSha256: sha256("acceptance") };
  const staging = { ...binding, version: 1, kind: "accepted-staging-bundle-inputs", stagingReceiptSha256: sha256("stage"),
    syntheticMigrations: Object.fromEntries(dbs.map(service => [service, { image: images[`${service}Migration`], applied: 12 }])) };
  const never = () => assert.fail("Inspect must never call Docker");
  assert.deepEqual(runSuccessorDriver("inspect", { binding, staging }, never).capabilities,
    ["inspect", "read-migration-sql", "migrate", "install-api-runtime", "rollback-apis", "stage-pair", "stage-qualified-executable"]);
  assert.throws(() => runSuccessorDriver("inspect", { binding, staging: { ...staging, launchNonce: "c".repeat(32) } }, never),
    /verified staging/iu);
  for (const service of ["course", "community"]) {
    const image = `ghcr.io/princessdardan/lash-her-platform-${service}-migration@sha256:${sha256("pinned-image")}`;
    const input = { service, image, tag: "0011_optional_field", sourceCommit: "a".repeat(40) };
    const sql = Buffer.from("ALTER TABLE courses ADD COLUMN optional_field text;");
    const id = `sha256:${sha256("image-config")}`;
    let calls = 0, source = input.sourceCommit, repository = `https://github.com/princessdardan/lash-her-${service}-api.git`;
    const docker = args => {
      calls++;
      if (args[0] === "image") return Buffer.from(JSON.stringify([{ Id: id, RepoDigests: [image], Architecture: "amd64", Os: "linux",
        Config: { Labels: { "com.lashher.source.revision": source, "com.lashher.source.repository": repository } } }]));
      assert.ok(args.includes("--network=none") && args.includes("--pull=never") && args.includes("--read-only") && args.includes(id));
      assert.equal(args.at(-1), input.tag);
      return sql;
    };
    assert.deepEqual(Buffer.from(runSuccessorDriver("read-migration-sql", input, docker).bytesBase64, "base64"), sql);
    assert.equal(calls, 2);
    assert.throws(() => runSuccessorDriver("migrate", input, docker), /unavailable/iu);
    assert.throws(() => runSuccessorDriver("read-migration-sql", { ...input, tag: "../../job" }, docker), /exact API migration/iu);
    assert.equal(calls, 2);
    source = "b".repeat(40);
    assert.throws(() => runSuccessorDriver("read-migration-sql", input, docker), /producer differs/iu);
    source = input.sourceCommit;
    repository = `princessdardan/lash-her-${service}-api`;
    assert.throws(() => runSuccessorDriver("read-migration-sql", input, docker), /producer differs/iu);
    assert.equal(calls, 4);
  }
});

const vercelId = VERCEL_PROJECT_BINDINGS.teamId;
const aliasMap = { "lashher.com": "dpl_serving", "lash-her-frontend.vercel.app": "dpl_serving" };
const serving = { id: "dpl_serving", commit: "a".repeat(40), producerSha256: sha256("active") };
const standby = { id: "dpl_standby", commit: "b".repeat(40), producerSha256: sha256("standby") };
const candidateFrontend = { id: "dpl_incoming", commit: "c".repeat(40), producerSha256: sha256("incoming") };
const executable = (deployment, releaseId) => ({ deployment, releaseId, immutableExecutableSha256: sha256(deployment.id),
  buildAttestationSha256: sha256(deployment.commit), runtimeConfigSha256: sha256(deployment.producerSha256) });
const providerDeployment = ({ deployment, releaseId, immutableExecutableSha256, buildAttestationSha256, runtimeConfigSha256 }) => ({
  id: deployment.id, projectId: PRODUCTION_PROJECT, ownerId: vercelId, target: "production", readyState: "READY",
  readySubstate: "STAGED", alias: [], aliasAssigned: false, public: false,
  gitSource: { type: "github", repoId: "1114139712", sha: deployment.commit },
  meta: { lashReleaseId: releaseId, lashExecutableSha256: immutableExecutableSha256,
    lashBuildAttestationSha256: buildAttestationSha256, lashRuntimeConfigSha256: runtimeConfigSha256 },
});

test("provider readback refuses same-source executable and deployment substitutions", () => {
  const reviewed = executable(candidateFrontend, "p1-16-1"), row = providerDeployment(reviewed);
  verifyExecutableDeployment(row, reviewed, true);
  for (const change of [{ id: "dpl_other" }, { readySubstate: "ROLLING" }, { alias: ["unexpected.example"] }, { public: true },
    { meta: { ...row.meta, lashExecutableSha256: sha256("new build, same exact source") } },
    { meta: { ...row.meta, lashReleaseId: "p1-17-1" } }, { meta: { ...row.meta, lashRuntimeConfigSha256: sha256("wrong runtime") } }]) {
    assert.throws(() => verifyExecutableDeployment({ ...row, ...change }, reviewed, true), /signed executable rehearsal/u);
  }
});

test("driver subprocesses inherit only the credentials selected for their fixed action", async () => {
  const binary = Buffer.from("owned fixture binary"), machine = Buffer.from("owned-machine\n");
  const migrateSecrets = ["FRONTEND_PROD_MIGRATION_DATABASE_URL", "COURSE_PROD_DATABASE_URL", "COMMUNITY_PROD_DATABASE_URL"];
  const stageSecrets = ["PRODUCTION_SUCCESSOR_FRONTEND_DATABASE_URL", "PRODUCTION_SUCCESSOR_RELAY_LANE_A_PROOF",
    "PRODUCTION_SUCCESSOR_RELAY_LANE_B_PROOF", "PRODUCTION_VERCEL_READ_TOKEN", "PRODUCTION_SUCCESSOR_VERCEL_BYPASS"];
  const env = Object.fromEntries([...migrateSecrets, ...stageSecrets, "PRODUCTION_SUCCESSOR_VERCEL_TOKEN", "PRODUCTION_SOURCE_READ_TOKEN", "GH_TOKEN", "AWS_SESSION_TOKEN"]
    .map(key => [key, "synthetic value"]));
  env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED = "true";
  env.LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED = "true";
  const commands = new Map(), block = new Error("fixture stops at OS boundary");
  const scheduleNames = Array.from({ length: 9 }, (_, index) => `owned-${index}`);
  const releaseId = "p1-89-1";
  const frontendExecutables = { current: executable(candidateFrontend, releaseId), predecessor: executable(serving, "p1-44-1") };
  const adapter = createSuccessorAdapter({ version: 1, machineIdSha256: sha256(machine.toString().trim()), driverSha256: sha256(binary),
    writerTargetSha256: sha256("writer target"), squareConfigSha256: sha256("square"), restoreEvidencePublicKey: pem,
    scheduleNames }, { env,
    read: path => path === SUCCESSOR_DRIVER ? binary : machine,
    async fetch(input, options) {
      const url = new URL(input);
      assert.equal(url.origin, "https://api.vercel.com");
      assert.equal(options.method, undefined);
      if (url.pathname.startsWith("/v9/projects")) return Response.json({ id: PRODUCTION_PROJECT, accountId: vercelId,
        link: { repoId: 1114139712 }, targets: { production: { id: serving.id } }, ssoProtection: { deploymentType: "all" },
        oidcTokenConfig: { enabled: true, issuerMode: "team" } });
      const last = url.pathname.split("/").at(-1);
      if (url.pathname.startsWith("/v4/aliases")) return Response.json({ alias: last, projectId: PRODUCTION_PROJECT, deploymentId: serving.id });
      if (url.pathname.startsWith("/v1/schedules")) return Response.json({ cursor: null, data: scheduleNames.map(name =>
        ({ name, projectId: PRODUCTION_PROJECT, ownerId: vercelId, state: "active" })) });
      return Response.json(providerDeployment(last === serving.id ? frontendExecutables.predecessor :
        last === standby.id ? executable(standby, "p1-41-1") : frontendExecutables.current));
    },
    run(path, [action], options) {
      assert.equal(path, SUCCESSOR_DRIVER);
      commands.set(action, options);
      throw block;
    } });
  const binding = { releaseId, sources: { frontend: { commit: candidateFrontend.commit } } };
  const plan = { operation: {}, runtime: { serving, standby, aliases: aliasMap }, frontendExecutables };
  const lock = { fd: 9, verify() {} };
  assert.throws(() => adapter.readMigrationSql({}), error => error === block);
  assert.throws(() => adapter.observePayments("dpl_owned"), error => error === block);
  await assert.rejects(adapter.migrate(binding, {}, "owned", lock, plan), error => error === block);
  await assert.rejects(adapter.stageFrontendPair(binding, plan, lock), error => error === block);
  await assert.rejects(adapter.transferAndPromote({ incoming: candidateFrontend }, plan, lock, binding), error => error === block);
  await assert.rejects(adapter.rollbackOnce({}, {}, plan, lock, binding), error => error === block);
  const common = ["PATH", "HOME", "LANG", "LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED", "LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED",
    "LASH_SUCCESSOR_DRIVER_SHA256"];
  const actions = { "read-migration-sql": [], "payment-state": [], migrate: migrateSecrets, "stage-pair": stageSecrets,
    "transfer-and-promote": ["PRODUCTION_SUCCESSOR_VERCEL_TOKEN"], rollback: ["PRODUCTION_SUCCESSOR_VERCEL_TOKEN"] };
  for (const [action, keys] of Object.entries(actions)) {
    const options = commands.get(action);
    assert.deepEqual(Object.keys(options.env).sort(), [...common, ...keys].sort());
    assert.deepEqual(options.stdio, ["pipe", "pipe", "ignore", ...(["read-migration-sql", "payment-state"].includes(action) ? [] : [9])]);
  }
});

test("the actual successor adapter serves a signed preflight through the service and refuses missing host mechanisms", async t => {
  const recovery = recoveryFixture();
  const ledger = mkdtempSync(join(tmpdir(), "lash-successor-adapter-"));
  t.after(() => rmSync(ledger, { recursive: true, force: true }));
  const machine = "a".repeat(32);
  const driver = Buffer.from("reviewed offline driver fixture");
  const square = { applicationId: "owned-app", locationId: "owned-location" };
  const squareDigest = sha256(stableJson(square));
  const settings = { version: 1, machineIdSha256: sha256(machine), driverSha256: sha256(driver), writerTargetSha256: sha256("writer"),
    squareConfigSha256: squareDigest, restoreEvidencePublicKey: pem, scheduleNames: Array.from({ length: 9 }, (_, i) => `job-${i}`) };
  const gatewayPin = `ghcr.io/princessdardan/lash-her-platform-gateway@sha256:${sha256("gateway")}`;
  const binding = { sources: { frontend: { commit: serving.commit } }, images: { gateway: gatewayPin }, releaseId: "p1-14-1" };
  const staging = { stagingReceiptSha256: sha256("staging receipt") };
  const entries = [[sha256("previous migration"), "1700000000000"]];
  const proof = { bindingSha256: sha256(stableJson(binding)), observedAt: stamp(0),
    target: { host: PRODUCTION_HOST, databaseHost: PRODUCTION_DATABASE_HOST, cluster: PRODUCTION_CLUSTER, project: PRODUCTION_PROJECT },
    migration: Object.fromEntries(dbs.map(name => [name, {
      database: `lash_her_${name}_production`, journalSha256: sha256(stableJson(entries)), schemaBaselineSha256: sha256(`schema-${name}`), pending: [],
    }])),
    runtime: { serving, standby, aliases: aliasMap, activeWriters: 1, epoch: 11, managedSquareIntake: true, squareReplayOwner: serving.id,
      unsettledPayments: 0, schedules: 9, configurationSha256: sha256("config"), squareConfigSha256: squareDigest,
      apiImages: Object.fromEntries(["gateway", "course-runtime", "community-runtime"].map((key, i) =>
        [["gateway", "courseRuntime", "communityRuntime"][i], `ghcr.io/princessdardan/lash-her-platform-${key}@sha256:${sha256(key)}`])),
    },
    operation: { planSha256: sha256("local bundle"), compatibilitySha256: sha256("compatibility"), rollbackSha256: sha256("rollback") },
  };
  const services = ["gateway", "course-tls", "community-tls", "course-api", "course-publisher", "course-snapshot",
    "course-media", "course-export-cleanup", "community-api", "community-worker"];
  const ids = services.map((_, i) => i.toString(16).padStart(12, "0"));
  const imageIdFor = service => {
    const key = service === "gateway" || service.endsWith("-tls") ? "gateway"
      : service.startsWith("course-") ? "courseRuntime" : "communityRuntime";
    return proof.runtime.apiImages[key].split("@")[1];
  };
  let missingDriver = false, wrongEpoch = false, wrongImage = false, squareBlocked = false, squareReads = 0, mutates = 0;
  const read = path => {
    if (path === "/etc/machine-id") return Buffer.from(machine + "\n");
    if (path === SUCCESSOR_DRIVER) {
      if (missingDriver) throw new Error("not installed");
      return driver;
    }
    assert.ok(recovery.files.has(path), path);
    return recovery.files.get(path);
  };
  const run = (file, args, options) => {
    const encode = value => Buffer.from(JSON.stringify(value));
    if (file === SUCCESSOR_DRIVER) {
      if (args[0] === "inspect") return encode({ proof, recoveryPolicy: "application-only",
        capabilities: ["inspect", "read-migration-sql", "migrate", "install-api-runtime", "payment-state", "production-smoke",
          "rollback-readiness", "rollback-apis", "stage-pair", "transfer-and-promote", "rollback"],
        restrictedFeatures: { customerSignIn: false, academy: false, paidCourseCheckout: false, community: false } });
      if (args[0] === "payment-state") return encode({ managedIntake: true, unsettled: 0, replayOwners: [serving.id] });
      mutates++;
      assert.fail("Preflight must never execute an operator mutation");
    }
    if (file === "/usr/bin/python3") {
      assert.deepEqual(args, ["-I", SUCCESSOR_BUNDLE_CHECK]);
      return encode({ planSha256: proof.operation.planSha256, pending: Object.fromEntries(dbs.map(name => [name, []])),
        stagingReceiptSha256: staging.stagingReceiptSha256,
        schemaBaselines: Object.fromEntries(dbs.map(name => [name, proof.migration[name].schemaBaselineSha256])) });
    }
    if (file === "/usr/local/bin/aws") {
      assert.ok(["head-object", "get-object"].includes(args[3]));
      assert.ok(args.includes("--expected-bucket-owner") && args.includes("--checksum-mode"));
      const object = recovery.objects.get(args[args.indexOf("--key") + 1]);
      if (args[3] === "get-object") writeFileSync(args.at(-1), recovery.manifest);
      return encode(object);
    }
    assert.equal(file, "/usr/bin/docker");
    if (args[2] === "ps") return Buffer.from(services.map((name, i) => `${ids[i]} ${name}`).join("\n"));
    if (args[2] === "image") {
      assert.ok(Object.values(proof.runtime.apiImages).includes(args.at(-1)));
      return Buffer.from(args.at(-1).split("@")[1]);
    }
    if (args[2] === "inspect") {
      const service = services[ids.indexOf(args.at(-1))];
      const imageId = wrongImage && service === "course-api" ? `sha256:${sha256("different")}` : imageIdFor(service);
      return Buffer.from(`${imageId}|true|${service.endsWith("-tls") ? "none" : "healthy"}|lash-her-production|${service}`);
    }
    assert.match(args.at(-1), /BEGIN READ ONLY/u);
    if (args.at(-1).includes("pg_control_system")) return encode({ id: PRODUCTION_CLUSTER, major: 18, ssl: "on",
      archive: "on", recovery: false, walSegmentBytes: pgSegmentBytes });
    if (args.at(-1).includes("drizzle.__drizzle_migrations")) return encode(entries);
    if (args.at(-1).includes("processor_control")) return encode({ admitted: true, activeClaims: 0, requiresReconciliation: 0 });
    assert.match(args.at(-1), /FROM frontend_admission.control/u);
    return encode({ epoch: wrongEpoch ? 13 : 11, target: settings.writerTargetSha256, environment: "production",
      newWork: true, recovery: true, unresolved: 0, producers: [
        { ...serving, enabled: true }, { ...standby, enabled: false },
      ] });
  };
  const fetch = async (input, options) => {
    const url = new URL(input);
    if (Object.hasOwn(aliasMap, url.hostname)) {
      assert.equal(options.method, "GET");
      assert.equal(options.headers, undefined);
      if (url.pathname === "/") return new Response("Skip to main content /_next/", { headers: { "content-type": "text/html" } });
      assert.equal(url.pathname, "/api/checkout/square/config");
      squareReads++;
      if (squareBlocked) return new Response("rate limited", { status: 429, headers: { "content-type": "text/html" } });
      return Response.json({ ...square, environment: "production", scriptUrl: "https://web.squarecdn.com/v1/square.js" });
    }
    assert.equal(url.origin, "https://api.vercel.com");
    if (url.pathname.startsWith("/v9/projects")) return Response.json({ id: PRODUCTION_PROJECT, accountId: vercelId,
      link: { repoId: 1114139712 }, targets: { production: { id: serving.id } } });
    if (url.pathname.startsWith("/v4/aliases")) return Response.json({ alias: url.pathname.split("/").at(-1),
      projectId: PRODUCTION_PROJECT, deploymentId: serving.id });
    if (url.pathname.startsWith("/v1/schedules")) return Response.json({ cursor: null, data: settings.scheduleNames.map(name =>
      ({ name, projectId: PRODUCTION_PROJECT, ownerId: vercelId, state: "active" })) });
    const id = url.pathname.split("/").at(-1), lane = id === serving.id ? serving : standby;
    return Response.json({ id, ownerId: vercelId, projectId: PRODUCTION_PROJECT,
      target: "production", readyState: "READY", public: false, alias: [],
      gitSource: { type: "github", repoId: 1114139712, sha: lane.commit } });
  };
  const host = createSuccessorAdapter(settings, { read, run, fetch, now: clock, env: { PRODUCTION_VERCEL_READ_TOKEN: "offline" } });
  let approved;
  const service = createProductionOperatorService({ enabled: true, host, ledger, signingKey: signing.privateKey, now: clock,
    preflightAuthority: async ({ binding }) => ({ binding, staging }), withReleaseLock: async work => work(),
    verifyToken: async () => {},
    executionAuthority: async ({ request }) => ({ request, plan: approved, staging, key: sha256(stableJson(request)), recheck: async () => {} }),
  });
  const request = (path = "preflight", body = binding) => new Request(`${PRODUCTION_ORIGIN}/v1/production/${path}`, {
    method: body ? "POST" : "GET", headers: { authorization: "Bearer offline", "content-type": "application/json" },
    ...(body ? { body: stableJson(body) } : {}),
  });
  const verified = await service(request());
  assert.equal(verified.status, 200);
  approved = verifyPreflight(verifyOperatorEnvelope(await verified.json(), pem, "production-preflight"), binding, { now: clock() });
  assert.equal(approved.runtime.epoch, 11);
  await assert.rejects(host.preflight({ ...binding, sources: { frontend: { commit: "c".repeat(40) } } }, staging),
    /exact rehearsed frontend deployment/iu);
  wrongEpoch = true;
  assert.equal((await service(request())).status, 409);
  wrongEpoch = false;
  wrongImage = true;
  assert.equal((await service(request())).status, 409);
  wrongImage = false;
  const restore = recovery.files.get(RESTORE_EVIDENCE);
  recovery.files.delete(RESTORE_EVIDENCE);
  assert.equal((await service(request())).status, 409);
  recovery.files.set(RESTORE_EVIDENCE, restore);
  missingDriver = true;
  assert.equal((await service(request())).status, 409);
  missingDriver = false;
  assert.equal(squareReads, 2);
  proof.runtime.squareConfigSha256 = sha256("different approved Square config");
  assert.equal((await service(request())).status, 409);
  assert.equal(squareReads, 2);
  proof.runtime.squareConfigSha256 = squareDigest;
  squareBlocked = true;
  assert.equal((await service(request())).status, 409);
  assert.equal(squareReads, 3);
  const ticket = executionRequest(binding, approved, sha256("offline-approval"), clock());
  const start = await service(request("executions", ticket));
  assert.equal(verifyOperatorEnvelope(await start.json(), pem, "production-execution").state, "running");
  let state = "running";
  const deadline = performance.now() + 5000;
  while (state === "running" && performance.now() < deadline) {
    await pause(20);
    const observed = await service(request(`executions/${sha256(stableJson(ticket))}`, null));
    state = verifyOperatorEnvelope(await observed.json(), pem, "production-execution").state;
  }
  assert.equal(state, "held");
  assert.equal(squareReads, 4);
  assert.equal(mutates, 0);
  assert.equal(readdirSync(ledger).includes(binding.releaseId), false);
});

test("the installed entrypoint refuses serving with no explicit enablement", () => {
  for (const [entry, ...args] of [["successor-entry.mjs", "--serve"], ["successor-release-driver.mjs", "inspect"],
    ["recovery-checkpoint.mjs"], ["recovery-restore.mjs"]]) {
    assert.throws(() => execFileSync(process.execPath, [`ops/platform/production-deployment/${entry}`, ...args], {
      env: {}, stdio: "pipe",
    }), { status: 1 });
  }
});

test("real-shaped API terminal and database receipts join on full authoritative production identity and live journals", async () => {
  for (const forward of [false, true]) {
    const hash = sha256("pinned SQL");
    const prior = [[sha256("old migration"), "1700000000000"]];
    const pending = forward ? [{ tag: "0123_optional", sqlSha256: hash, compatibility: "backward-compatible" }] : [];
    const binding = { releaseId: "p1-900-1", phase2ContractSha256: `sha256:${sha256("p2")}`, contractSha256: `sha256:${sha256("v1")}`,
      sources: Object.fromEntries(dbs.map(name => [name, { commit: "a".repeat(40) }])),
      images: Object.fromEntries(["courseMigration", "courseRuntime", "communityMigration", "communityRuntime", "frontendMigration"]
        .map(name => [name, `ghcr.io/princessdardan/lash-her-platform-x@sha256:${sha256(name)}`])),
    };
    const migration = Object.fromEntries(dbs.map(name => [name, {
      database: `lash_her_${name}_production`, journalSha256: sha256(stableJson(prior)),
      schemaBaselineSha256: sha256(`schema-${name}`), pending: name === "course" ? pending : [],
    }]));
    const root = `/var/lib/lash-her/automatic-production/releases/${binding.releaseId}/results/${binding.releaseId}`;
    const phase = { contractPhase: "p2", phase2ContractManifestSha256: binding.phase2ContractSha256 };
    const outcome = { ...phase, environment: "production", releaseId: binding.releaseId, trafficAuthorized: false,
      status: "DATABASES_VERIFIED", phase: "completed", databaseReceiptSha256: {} };
    const files = new Map(), encode = value => Buffer.from(JSON.stringify(value));
    const frontendSql = frontendMigrationArtifact().sqlArtifactSha256;
    const candidate = encode({ releaseId: binding.releaseId, environment: "production",
      contractManifestSha256: binding.contractSha256, phase2ContractManifestSha256: binding.phase2ContractSha256,
      sources: binding.sources, frontendMigration: { sqlArtifactSha256: frontendSql },
      artifacts: Object.fromEntries(Object.entries(binding.images).map(([name, image]) => [name, { image }])) });
    files.set(`${root}/candidate.json`, candidate);
    outcome.candidateSha256 = sha256(candidate);
    for (const name of dbs) {
      const row = migration[name], apply = row.pending.length > 0;
      const target = { database: row.database, host: PRODUCTION_DATABASE_HOST, port: 5432, serverMajor: 18,
        user: `lash_her_${name}_production_migration` };
      const item = { ...phase, status: "DATABASE_VERIFIED", environment: "production", releaseId: binding.releaseId,
        service: name === "frontend" ? "frontend" : `lash-her-${name}-api`, operator: "Dardan", target, trafficAuthorized: false,
        sourceCommit: binding.sources[name].commit, migrationImageDigest: binding.images[`${name}Migration`].split("@")[1],
        schemaBaselineSha256: row.schemaBaselineSha256,
        ...(name === "frontend"
          ? { applied: [], migrationMode: "verify-current-only", contractManifestSha256: binding.contractSha256,
            sqlArtifactSha256: frontendSql, recoveryRef: "recovery/frontend",
            readOnlyVerified: true, schemaVerified: true, runtimeRoleVerified: true }
          : { failureCode: null, contractSha256: binding.contractSha256.slice(7),
            runtimeImageDigest: binding.images[`${name}Runtime`].split("@")[1], preAppliedCount: 1, postAppliedCount: apply ? 2 : 1,
            applyStarted: apply, applyCompleted: apply, schemaChecks: ["exact-schema-catalog", "runtime-journal-isolation"] }),
      };
      const databaseBytes = encode(item);
      const terminal = name === "frontend" ? { ...item, phase: "database-receipt" }
        : { ...phase, status: "DATABASE_VERIFIED", trafficAuthorized: false };
      files.set(`${root}/${name}/database-receipt.json`, databaseBytes);
      files.set(`${root}/${name}/job-outcome.json`, encode(terminal));
      outcome.databaseReceiptSha256[name] = sha256(databaseBytes);
    }
    files.set(`${root}/migration-outcome.json`, encode(outcome));
    const read = (path, ownership) => {
      assert.equal(ownership, /\/(database-receipt|job-outcome)\.json$/u.test(path) ? "container-receipt" : undefined);
      return files.get(path);
    };
    const query = async database => database === "postgres" ? { roles: 3, sessions: 0 } :
      database === migration.course.database && forward ? [...prior, [hash, "1700000000010"]] : prior;
    const observed = await observeMigrationReceipts({ binding, migration, read, query });
    assert.deepEqual(observed.course.applied, pending);
    assert.equal(observed.frontend.migrationLoginClosed, true);
    const frontendTerminal = `${root}/frontend/job-outcome.json`;
    const terminalBytes = files.get(frontendTerminal);
    for (const wrong of [{ migrationMode: "apply-forward" }, { phase: "completed" }, { sqlArtifactSha256: `sha256:${frontendSql}` }]) {
      files.set(frontendTerminal, encode({ ...JSON.parse(terminalBytes), ...wrong }));
      await assert.rejects(observeMigrationReceipts({ binding, migration, read, query }), /frontend migration verification/iu);
    }
    files.set(frontendTerminal, terminalBytes);
    files.set(`${root}/candidate.json`, encode({ ...JSON.parse(candidate), releaseId: "p1-901-1" }));
    await assert.rejects(observeMigrationReceipts({ binding, migration, read, query }), /locked operator migration outcome/iu);
    files.set(`${root}/candidate.json`, candidate);
    const target = `${root}/course/database-receipt.json`;
    const forged = JSON.parse(files.get(target));
    forged.target.database = "unexpected_database";
    files.set(target, encode(forged));
    outcome.databaseReceiptSha256.course = sha256(files.get(target));
    files.set(`${root}/migration-outcome.json`, encode(outcome));
    await assert.rejects(observeMigrationReceipts({ binding, migration, read, query }), /receipt identity/iu);
  }
});
