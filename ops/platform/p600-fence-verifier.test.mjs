import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Client } from "pg";
import { FRONTEND_MIGRATION_LOCK } from "./frontend-migration.mjs";
import { readP600FenceState, readP600MaintenanceState } from "./p600-fence-observer.mjs";
import { P600_PROVIDER_FAMILIES, verifyP600FenceEvidence } from "./p600-fence-verifier.mjs";

const artifacts = new Map();
function sha(value) {
  const raw = Buffer.from(value);
  const digest = createHash("sha256").update(raw).digest("hex");
  artifacts.set("receipt-" + digest + ".json", raw);
  return digest;
}
const bytes = value => Buffer.from(JSON.stringify(value));
const timestamp = seconds => new Date(Date.UTC(2026, 10, 29, 12, 0, seconds)).toISOString();
const required = new Set(["square.payments", "square.refunds", "resend.emails"]);
const databaseName = "p600_fence_fixture";
const sourceTarget = sha("fixture-source-target");

function fixture() {
  const root = { version: 1, environment: "staging", profile: "isolated-fixture", action: sha("fixture-action") };
  const scopes = P600_PROVIDER_FAMILIES.map(family => {
    const enabled = required.has(family);
    return { id: sha(family), family, kind: enabled ? "inventory" : "excluded",
      accountSha256: enabled ? sha(family.split(".")[0]) : null, authoritySha256: sha("authority/" + family),
      controls: enabled ? [{ id: sha("control/" + family), kind: "credential" }] : [] };
  });
  const review = { ...root, source: { endpointId: "p600-socket-fixture", database: databaseName, oid: "12345",
    systemIdentifier: "1234567890", admissionTargetSha256: sourceTarget, epoch: "5" },
  windowStart: timestamp(0), windowEnd: timestamp(30), historyFrom: timestamp(-30), observerRoleOid: "10", maintenanceAdminOids: ["10"],
  adminAuthoritySha256: sha("admin"), ingressAuthoritySha256: sha("ingress"), scopeInventorySha256: sha("scope"),
  scopes, evidenceSha256: {} };
  const observation = (seconds, pid) => ({
    state: { observedAt: timestamp(seconds), database: databaseName, databaseOid: "12345",
      systemIdentifier: "1234567890", serverMajor: 18, allowConnections: false, observerPid: 100, observerRoleOid: "10", observerStartedAt: timestamp(-10),
      transactionStartedAt: timestamp(seconds - 1),
      readOnly: true, migrationLockHeld: true, otherBackends: 0, preparedTransactions: 0, enabledSubscriptions: 0,
      maintenanceAdminOids: ["10"], admission: { environment: "staging", targetSha256: sourceTarget,
        epoch: "5", newWork: false, recovery: false, active: 0, uncertain: 0 } },
    maintenance: { database: "postgres", sourceDatabase: databaseName, databaseOid: "12345", systemIdentifier: "1234567890",
      pid, roleOid: "10", observedAt: timestamp(seconds - 1), allowConnections: false, readOnly: true,
      otherBackends: 0, preparedTransactions: 0 },
    snapshotSha256: sha("post-drain-business-snapshot"), witnessSha256: sha(String(pid)),
  });
  const database = { ...root, fencedAt: timestamp(4), adminAuthoritySha256: review.adminAuthoritySha256,
    observations: [observation(7, 101), observation(24, 102)],
    connectionProbes: [{ route: "socket", endpointId: review.source.endpointId, databaseOid: review.source.oid,
      observedAt: timestamp(9), outcome: "database-admission-denied", receiptSha256: sha("negative-probe") }],
    intents: [{ scopeId: sha("square.payments"), effectId: sha("payment"), outcome: "completed", receiptSha256: sha("db-payment") }] };
  const ingress = { ...root, authoritySha256: review.ingressAuthoritySha256,
    surfaces: ["historical-deployments", "direct-callers", "scheduled-jobs", "workers", "provider-callbacks"]
      .map(kind => ({ kind, state: "fenced", active: 0, uncertain: 0, observedAt: timestamp(10), receiptSha256: sha("ingress/" + kind) })) };
  const providers = { ...root, scopeInventorySha256: review.scopeInventorySha256, scopes: scopes.map(scope => {
    const base = { id: scope.id, accountSha256: scope.accountSha256, authoritySha256: scope.authoritySha256,
      from: timestamp(-35), through: timestamp(15), observedAt: timestamp(17), receiptSha256: sha("provider/" + scope.family) };
    if (scope.kind === "excluded") return { ...base, disposition: "no-capability-and-no-accepted-effects" };
    const pages = scope.family === "square.payments" ? [
      { cursor: null, next: sha("page-2"), receiptSha256: sha("payment-page-1"),
        effects: [{ id: sha("payment"), outcome: "completed", disposition: "matched-db-intent",
          receiptSha256: sha("provider-payment"), reconciliationSha256: null }] },
      { cursor: sha("page-2"), next: null, receiptSha256: sha("payment-page-2"), effects: [] },
    ] : [{ cursor: null, next: null, receiptSha256: sha("empty-page/" + scope.family), effects: [] }];
    return { ...base, active: 0, uncertain: 0, controls: scope.controls.map(control => ({
      id: control.id, outcome: "denied", observedAt: timestamp(12), receiptSha256: sha("readback/" + control.id),
    })), pages };
  }) };
  return { review, database, ingress, providers };
}

function seal(facts) {
  const { review, ...evidence } = facts;
  const files = new Map(Object.entries(evidence).map(([name, value]) => [name + ".json", bytes(value)]));
  const evidenceSha256 = Object.fromEntries(Object.keys(evidence).map(name => [name, sha(files.get(name + ".json"))]));
  files.set("review.json", bytes({ ...review, evidenceSha256 }));
  const reviewSha256 = sha(files.get("review.json"));
  return { files: new Map([...artifacts, ...files]), reviewSha256 };
}

const verifySealed = ({ files, reviewSha256 }) => verifyP600FenceEvidence(name => files.get(name), reviewSha256);
const verify = facts => verifySealed(seal(facts));
const payment = facts => facts.providers.scopes.find(scope => scope.id === sha("square.payments"));

test("valid isolated packet returns evidence only", () => {
  const result = verify(fixture());
  assert.equal(result.status, "P600_ISOLATED_FIXTURE_VERIFIED");
  assert.equal(result.providerEffects, 1);
  assert.equal(result.migrationAuthorized, false);
  assert.equal(result.trafficAuthorized, false);
});

test("fixed family coverage includes all reviewed historical source families", () => {
  const folder = new URL("./profiles/frontend-historical-sources/", import.meta.url);
  for (const name of readdirSync(folder)) {
    const { providerFamilies } = JSON.parse(readFileSync(new URL(name, folder)));
    for (const { familyId } of providerFamilies) assert.ok(P600_PROVIDER_FAMILIES.includes(familyId), familyId);
  }
});

test("staging profile requires the exact reviewed source and both direct and pooled denials", () => {
  const facts = fixture();
  for (const packet of Object.values(facts)) packet.profile = "staging-source";
  assert.throws(() => verify(facts), /SOURCE_REFUSED/u);
  Object.assign(facts.review.source, { endpointId: "ep-lingering-meadow-bc80gyj9", database: "neondb", oid: "16397" });
  for (const { state, maintenance } of facts.database.observations) {
    Object.assign(state, { database: "neondb", databaseOid: "16397" });
    Object.assign(maintenance, { sourceDatabase: "neondb", databaseOid: "16397" });
  }
  const probe = { ...facts.database.connectionProbes[0], endpointId: facts.review.source.endpointId, databaseOid: "16397" };
  facts.database.connectionProbes = [{ ...probe, route: "direct" }];
  assert.throws(() => verify(facts), /CONNECTION_FENCE_REFUSED/u);
  facts.database.connectionProbes.push({ ...probe, route: "pooled", receiptSha256: sha("pooled-denial") });
  const result = verify(facts);
  assert.equal(result.status, "P600_STAGING_FENCE_EVIDENCE_VERIFIED");
  assert.equal(result.migrationAuthorized, false);
});

test("multiple independently scoped accounts may satisfy a family", () => {
  const facts = fixture();
  const original = facts.review.scopes.find(scope => scope.id === sha("square.refunds"));
  const added = { ...original, id: sha("second refund scope"), accountSha256: sha("second sandbox seller") };
  facts.review.scopes.push(added);
  facts.providers.scopes.push({ ...facts.providers.scopes.find(scope => scope.id === original.id),
    id: added.id, accountSha256: added.accountSha256 });
  assert.equal(verify(facts).status, "P600_ISOLATED_FIXTURE_VERIFIED");
});

for (const [name, mutate, reason] of [
  ["production", facts => { facts.review.environment = "production"; }, "REVIEW_REFUSED"],
  ["wrong physical system", facts => { facts.database.observations[1].state.systemIdentifier = "987654321"; }, "DATABASE_DRAIN_REFUSED"],
  ["connection gate reopened", facts => { facts.database.observations[1].maintenance.allowConnections = true; }, "DATABASE_DRAIN_REFUSED"],
  ["one live backend", facts => { facts.database.observations[0].state.otherBackends = 1; }, "DATABASE_DRAIN_REFUSED"],
  ["prepared transaction", facts => { facts.database.observations[1].state.preparedTransactions = 1; }, "DATABASE_DRAIN_REFUSED"],
  ["enabled subscription", facts => { facts.database.observations[1].state.enabledSubscriptions = 1; }, "DATABASE_DRAIN_REFUSED"],
  ["unknown maintenance administrator", facts => { facts.database.observations[1].state.maintenanceAdminOids.push("999"); }, "DATABASE_DRAIN_REFUSED"],
  ["unexpected retained observer role", facts => { facts.database.observations[0].state.observerRoleOid = "999"; }, "DATABASE_DRAIN_REFUSED"],
  ["observer restarted after fence", facts => { facts.database.observations[1].state.observerStartedAt = timestamp(11); }, "DATABASE_DRAIN_REFUSED"],
  ["stale final transaction", facts => { facts.database.observations[1].state.transactionStartedAt = timestamp(6); }, "DATABASE_DRAIN_REFUSED"],
  ["independent witness missing", facts => { facts.database.observations[1].maintenance.pid = 101; }, "DATABASE_DRAIN_REFUSED"],
  ["changed business snapshot", facts => { facts.database.observations[1].snapshotSha256 = sha("new data"); }, "DATABASE_DRAIN_REFUSED"],
  ["uncertain native recovery", facts => { facts.database.observations[0].state.admission.uncertain = 1; }, "DATABASE_DRAIN_REFUSED"],
  ["live historical worker", facts => { facts.ingress.surfaces[3].active = 1; }, "INGRESS_REFUSED"],
  ["omitted family even with a new review hash", facts => { facts.review.scopes = facts.review.scopes.slice(1); }, "FAMILY_COVERAGE_REFUSED"],
  ["omitted provider record", facts => { facts.providers.scopes.pop(); }, "PROVIDER_COVERAGE_REFUSED"],
  ["incorrect account", facts => { payment(facts).accountSha256 = sha("other seller"); }, "PROVIDER_COVERAGE_REFUSED"],
  ["truncated time coverage", facts => { payment(facts).from = timestamp(-1); }, "PROVIDER_COVERAGE_REFUSED"],
  ["provider observation after final readback", facts => { payment(facts).observedAt = timestamp(25); }, "PROVIDER_COVERAGE_REFUSED"],
  ["provider denial predates the source fence", facts => { payment(facts).controls[0].observedAt = timestamp(3); }, "PROVIDER_INVENTORY_REFUSED"],
  ["provider still enabled", facts => { payment(facts).controls[0].outcome = "enabled"; }, "PROVIDER_INVENTORY_REFUSED"],
  ["truncated cursor chain", facts => { payment(facts).pages.pop(); }, "PROVIDER_INVENTORY_REFUSED"],
  ["reused provider page receipt", facts => { payment(facts).pages[1].receiptSha256 = payment(facts).pages[0].receiptSha256; },
    "PROVIDER_INVENTORY_REFUSED"],
  ["missing cursor predecessor", facts => { payment(facts).pages[1].cursor = sha("unrelated cursor"); }, "PROVIDER_INVENTORY_REFUSED"],
  ["missing database intent match", facts => { payment(facts).pages[0].effects = []; }, "PROVIDER_EFFECT_JOIN_REFUSED"],
  ["different terminal provider outcome", facts => { payment(facts).pages[0].effects[0].outcome = "canceled"; }, "PROVIDER_EFFECT_JOIN_REFUSED"],
  ["pending accepted payment", facts => { payment(facts).pages[0].effects[0].outcome = "pending"; }, "PROVIDER_EFFECT_UNRESOLVED"],
  ["unresolved callback outside page counts", facts => { payment(facts).uncertain = 1; }, "PROVIDER_INVENTORY_REFUSED"],
  ["duplicate provider effect", facts => { payment(facts).pages[1].effects.push(payment(facts).pages[0].effects[0]); }, "PROVIDER_EFFECT_UNRESOLVED"],
  ["provider-only effect without a reconciliation receipt", facts => { facts.database.intents = [];
    payment(facts).pages[0].effects[0].disposition = "provider-only-reconciled"; }, "PROVIDER_EFFECT_JOIN_REFUSED"],
  ["unproven exclusion", facts => { facts.providers.scopes[0].disposition = "unknown"; }, "PROVIDER_COVERAGE_REFUSED"],
]) {
  test("refuses " + name, () => {
    const facts = fixture();
    mutate(facts);
    assert.throws(() => verify(facts), new RegExp("P600_FENCE_" + reason, "u"));
  });
}

test("accepts a reconciled provider-only effect with a separate retained receipt", () => {
  const facts = fixture();
  facts.database.intents = [];
  const effect = payment(facts).pages[0].effects[0];
  effect.disposition = "provider-only-reconciled";
  effect.reconciliationSha256 = sha("independent provider-only disposition");
  assert.equal(verify(facts).providerEffects, 1);
});

test("refuses changed evidence bytes and duplicate decoded keys", () => {
  const sealed = seal(fixture());
  sealed.files.set("providers.json", bytes({ sensitive: "SHOULD_NOT_APPEAR" }));
  assert.throws(() => verifySealed(sealed), /^Error: P600_FENCE_PROVIDER_EVIDENCE_REFUSED$/u);
  const wrongReview = Buffer.from('{"profile":"production","profil\\u0065":"staging-source"}');
  sealed.files.set("review.json", wrongReview);
  sealed.reviewSha256 = sha(wrongReview);
  assert.throws(() => verifySealed(sealed), /P600_FENCE_REVIEW_REFUSED/u);
});

test("refuses missing or altered underlying provider receipts even when normalized evidence matches", () => {
  const facts = fixture();
  const receipt = "receipt-" + payment(facts).pages[1].receiptSha256 + ".json";
  const sealed = seal(facts);
  sealed.files.delete(receipt);
  assert.throws(() => verifySealed(sealed), /PROVIDER_ATTACHMENT_REFUSED/u);
  sealed.files.set(receipt, Buffer.from("wrong bytes"));
  assert.throws(() => verifySealed(sealed), /PROVIDER_ATTACHMENT_REFUSED/u);
});

test("CLI accepts a private evidence directory and rejects symlinked evidence", () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "p600-evidence-"));
  try {
    const sealed = seal(fixture());
    for (const [name, raw] of sealed.files) writeFileSync(join(directory, name), raw, { mode: 0o600 });
    const script = new URL("./p600-fence-verifier.mjs", import.meta.url);
    const invoke = () => spawnSync(process.execPath, [script.pathname, directory, sealed.reviewSha256], { encoding: "utf8" });
    const valid = invoke();
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(JSON.parse(valid.stdout).status, "P600_ISOLATED_FIXTURE_VERIFIED");
    rmSync(join(directory, "providers.json"));
    writeFileSync(join(directory, "redirect.json"), sealed.files.get("providers.json"), { mode: 0o600 });
    symlinkSync(join(directory, "redirect.json"), join(directory, "providers.json"));
    const refused = invoke();
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, "");
    assert.ok(refused.stderr.includes("P600_FENCE_INPUT_REFUSED"));
  } finally { rmSync(directory, { recursive: true }); }
});

const bin = process.env.P600_PG_BIN;
test("observes a real socket-only fence and refuses the surviving prepared transaction and old owner",
  { skip: !bin, timeout: 30_000 }, async () => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "p600-pg-"));
    const data = join(directory, "db");
    const clients = new Set();
    const run = (command, ...args) => execFileSync(join(resolve(bin), command), args, { stdio: "pipe" });
    let started = false;
    async function connect(database, user = "fixture_admin") {
      const client = new Client({ database, user, host: directory, connectionTimeoutMillis: 2000 });
      clients.add(client);
      await client.connect();
      return client;
    }
    async function observe(client, runRead) {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      try { return await runRead(); } finally { await client.query("ROLLBACK"); }
    }
    const close = async client => { await client.end(); clients.delete(client); };
    try {
      run("initdb", "-D", data, "-A", "trust", "-U", "fixture_admin", "--no-locale");
      run("pg_ctl", "-D", data, "-l", join(directory, "postgres.log"), "-o",
        "-c listen_addresses='' -c unix_socket_directories='" + directory + "' -c max_prepared_transactions=4", "-w", "start");
      started = true;
      const operator = await connect("postgres");
      await operator.query("CREATE ROLE old_owner LOGIN; CREATE ROLE old_writer LOGIN; CREATE ROLE fence_owner NOLOGIN");
      await operator.query("CREATE DATABASE " + databaseName + " OWNER old_owner");
      const source = await connect(databaseName);
      await source.query(readFileSync(new URL("./frontend-admission.sql", import.meta.url), "utf8"));
      await source.query("INSERT INTO frontend_admission.control(environment,target_sha256,epoch) VALUES ('staging',$1,5)", [sourceTarget]);
      await source.query("CREATE TABLE fixture_effect(id int PRIMARY KEY); GRANT INSERT ON fixture_effect TO old_writer");
      await source.query("SELECT pg_advisory_lock(hashtext($1))", [FRONTEND_MIGRATION_LOCK]);
      await assert.rejects(readP600FenceState(source), /P600_FENCE_OBSERVATION_REFUSED/u);
      const ownerState = await observe(source, () => readP600FenceState(source));
      assert.equal(ownerState.maintenanceAdminOids.length, 2);
      const writer = await connect(databaseName, "old_writer");
      await writer.query("BEGIN; INSERT INTO fixture_effect VALUES(1); PREPARE TRANSACTION 'old_effect'");
      await close(writer);
      await delay(10);
      await operator.query("ALTER DATABASE " + databaseName + " ALLOW_CONNECTIONS false");
      const fenceAt = new Date().toISOString();
      await assert.rejects(connect(databaseName, "old_writer"), { code: "55000" });
      const probeAt = new Date().toISOString();
      const blocked = await observe(source, () => readP600FenceState(source));
      assert.equal(blocked.otherBackends, 0);
      assert.equal(blocked.preparedTransactions, 1);
      assert.equal(blocked.allowConnections, false);
      assert.equal(blocked.migrationLockHeld, true);
      assert.deepEqual(blocked.maintenanceAdminOids, ownerState.maintenanceAdminOids);

      const oldOwner = await connect("postgres", "old_owner");
      await oldOwner.query("ALTER DATABASE " + databaseName + " ALLOW_CONNECTIONS true");
      await operator.query("BEGIN; ALTER DATABASE " + databaseName + " OWNER TO fence_owner; ALTER DATABASE " +
        databaseName + " ALLOW_CONNECTIONS false; COMMIT");
      await assert.rejects(oldOwner.query("ALTER DATABASE " + databaseName + " ALLOW_CONNECTIONS true"), { code: "42501" });
      await close(oldOwner);
      await source.query("COMMIT PREPARED 'old_effect'");
      const finalFenceAt = new Date().toISOString();
      await assert.rejects(connect(databaseName, "old_writer"), { code: "55000" });
      const finalProbeAt = new Date().toISOString();

      async function readPair() {
        const maintenance = await connect("postgres");
        try {
          const witness = await observe(maintenance, () => readP600MaintenanceState(maintenance, databaseName, blocked.observerPid));
          const snapshot = await observe(source, async () => {
            const state = await readP600FenceState(source);
            const { rows } = await source.query("SELECT id FROM fixture_effect ORDER BY id");
            assert.deepEqual(rows, [{ id: 1 }]);
            return { state, snapshotSha256: sha(bytes(rows)) };
          });
          return { ...snapshot, maintenance: witness, witnessSha256: sha(bytes(witness)) };
        } finally { await close(maintenance); }
      }
      const first = await readPair();
      await delay(10);
      const last = await readPair();
      assert.notEqual(first.maintenance.pid, last.maintenance.pid);
      assert.equal(first.state.maintenanceAdminOids.length, 1);
      const facts = fixture();
      Object.assign(facts.review.source, { oid: first.state.databaseOid, systemIdentifier: first.state.systemIdentifier });
      facts.review.windowStart = new Date(Date.parse(fenceAt) - 1000).toISOString();
      facts.review.windowEnd = new Date(Date.parse(last.state.observedAt) + 1000).toISOString();
      facts.review.maintenanceAdminOids = first.state.maintenanceAdminOids;
      facts.review.observerRoleOid = first.state.observerRoleOid;
      facts.database.fencedAt = finalFenceAt;
      facts.database.observations = [first, last];
      Object.assign(facts.database.connectionProbes[0], {
        databaseOid: first.state.databaseOid, observedAt: finalProbeAt, receiptSha256: sha("actual SQLSTATE 55000 fixture denial"),
      });
      for (const row of facts.ingress.surfaces) row.observedAt = finalFenceAt;
      for (const record of facts.providers.scopes) {
        record.through = finalFenceAt;
        record.observedAt = finalFenceAt;
        for (const control of record.controls ?? []) control.observedAt = finalFenceAt;
      }
      assert.equal(verify(facts).status, "P600_ISOLATED_FIXTURE_VERIFIED");
      facts.database.observations[0].state.preparedTransactions = blocked.preparedTransactions;
      assert.throws(() => verify(facts), /DATABASE_DRAIN_REFUSED/u);
      facts.database.observations[0].state.preparedTransactions = 0;
      facts.database.observations[0].state.maintenanceAdminOids = ownerState.maintenanceAdminOids;
      assert.throws(() => verify(facts), /DATABASE_DRAIN_REFUSED/u);
      assert.ok(probeAt <= finalProbeAt);
    } finally {
      for (const client of clients) await client.end().catch(() => {});
      if (started) run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop");
      rmSync(directory, { recursive: true });
    }
  });
