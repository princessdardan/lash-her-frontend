// Offline verifier for the P6-00 staging database and provider boundaries.
// The independently reviewed packet digest is the trust root. No release calls this.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { readFrontendReleaseEvidence } from "./frontend-release-receipts.mjs";
import { decodeQualificationTargetJson } from "./qualification-target-profile.mjs";

const SOURCE_ENDPOINT = "ep-lingering-meadow-bc80gyj9";
export const P600_PROVIDER_FAMILIES = Object.freeze([
  "chitchats.drafts", "chitchats.postage", "chitchats.refunds", "chitchats.tracking",
  "google.calendar", "google.identity", "google.oauth", "helcim.historical-payment-recovery",
  "highlevel.contacts", "highlevel.conversations", "highlevel.messages", "highlevel.oauth",
  "highlevel.opportunities", "highlevel.tasks", "highlevel.webhooks", "highlevel.workflows",
  "mux.course-media", "mux.studio", "resend.automations", "resend.broadcasts", "resend.contacts",
  "resend.emails", "resend.events", "resend.segments", "resend.templates", "resend.topics", "resend.webhooks",
  "sanity.callbacks", "sanity.editorial", "square.cards", "square.checkout", "square.customers",
  "square.invoices", "square.orders", "square.payments", "square.refunds", "square.webhooks",
]);
const REQUIRED_INVENTORIES = ["square.payments", "square.refunds", "resend.emails"];
const INGRESS = ["historical-deployments", "direct-callers", "scheduled-jobs", "workers", "provider-callbacks"];
const CONTROLS = { credential: "denied", callback: "disabled", scheduler: "disabled", worker: "stopped" };
const TERMINAL = new Set(["completed", "canceled", "rejected-before-effect"]);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const digest = value => typeof value === "string" && /^(?!0+$)[a-f0-9]{64}$/u.test(value);
const natural = value => typeof value === "string" && /^[1-9][0-9]{0,19}$/u.test(value);
const oid = value => natural(value) && Number(value) <= 4_294_967_295;
const backendPid = value => Number.isSafeInteger(value) && value > 0;
const exactKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const unique = values => new Set(values).size === values.length;
const sameSet = (a, b) => unique(a) && a.length === b.length && a.every(value => b.includes(value));
const require = (ok, reason) => { if (!ok) throw new Error("P600_FENCE_" + reason); };

function instant(value, reason) {
  require(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value), reason);
  const ms = Date.parse(value);
  require(Number.isFinite(ms) && new Date(ms).toISOString() === value, reason);
  return ms;
}

function readPinned(read, name, sha, reason) {
  require(digest(sha), reason);
  const bytes = read(name);
  require(Buffer.isBuffer(bytes) && hash(bytes) === sha, reason);
  try { return decodeQualificationTargetJson(bytes, "carrier"); }
  catch { throw new Error("P600_FENCE_" + reason); }
}

function readReview(read, reviewSha256) {
  const review = readPinned(read, "review.json", reviewSha256, "REVIEW_REFUSED");
  require(exactKeys(review, ["version", "environment", "profile", "action", "source", "windowStart", "windowEnd",
    "historyFrom", "observerRoleOid", "maintenanceAdminOids", "adminAuthoritySha256", "ingressAuthoritySha256",
    "scopeInventorySha256", "scopes", "evidenceSha256"]) && review.version === 1 &&
    review.environment === "staging" && digest(review.action), "REVIEW_REFUSED");
  const { source } = review;
  require(exactKeys(source, ["endpointId", "database", "oid", "systemIdentifier", "admissionTargetSha256", "epoch"]) &&
    oid(source.oid) && natural(source.systemIdentifier) && digest(source.admissionTargetSha256) &&
    natural(source.epoch), "SOURCE_REFUSED");
  require((review.profile === "staging-source" && source.endpointId === SOURCE_ENDPOINT &&
    source.database === "neondb" && source.oid === "16397") ||
    (review.profile === "isolated-fixture" && source.endpointId === "p600-socket-fixture" &&
    source.database === "p600_fence_fixture"), "SOURCE_REFUSED");

  const start = instant(review.windowStart, "WINDOW_REFUSED");
  const end = instant(review.windowEnd, "WINDOW_REFUSED");
  const history = instant(review.historyFrom, "WINDOW_REFUSED");
  require(history < start && start < end, "WINDOW_REFUSED");
  require(Array.isArray(review.maintenanceAdminOids) && review.maintenanceAdminOids.length > 0 &&
    unique(review.maintenanceAdminOids) && review.maintenanceAdminOids.every(oid) && oid(review.observerRoleOid) &&
    [review.adminAuthoritySha256, review.ingressAuthoritySha256, review.scopeInventorySha256].every(digest) &&
    exactKeys(review.evidenceSha256, ["database", "ingress", "providers"]), "AUTHORITY_REFUSED");

  require(Array.isArray(review.scopes) && unique(review.scopes.map(scope => scope?.id)), "SCOPE_REFUSED");
  for (const scope of review.scopes) {
    require(exactKeys(scope, ["id", "family", "kind", "accountSha256", "authoritySha256", "controls"]) &&
      digest(scope.id) && P600_PROVIDER_FAMILIES.includes(scope.family) && digest(scope.authoritySha256) &&
      Array.isArray(scope.controls), "SCOPE_REFUSED");
    if (scope.kind === "excluded") {
      require(scope.accountSha256 === null && scope.controls.length === 0, "SCOPE_REFUSED");
    } else {
      require(scope.kind === "inventory" && digest(scope.accountSha256) && scope.controls.length > 0 &&
        unique(scope.controls.map(control => control?.id)) && scope.controls.every(control =>
          exactKeys(control, ["id", "kind"]) && digest(control.id) && Object.hasOwn(CONTROLS, control.kind)), "SCOPE_REFUSED");
    }
  }
  for (const family of P600_PROVIDER_FAMILIES) {
    const scopes = review.scopes.filter(scope => scope.family === family);
    const allInventoried = scopes.length > 0 && scopes.every(scope => scope.kind === "inventory") &&
      unique(scopes.map(scope => scope.accountSha256));
    require(allInventoried || (!REQUIRED_INVENTORIES.includes(family) &&
      scopes.length === 1 && scopes[0].kind === "excluded"), "FAMILY_COVERAGE_REFUSED");
  }
  return { review, start, end, history };
}

function bound(packet, review, fields, reason) {
  require(exactKeys(packet, ["version", "environment", "profile", "action", ...fields]) &&
    packet.version === 1 && packet.environment === "staging" && packet.profile === review.profile &&
    packet.action === review.action, reason);
}

function verifyDatabase(database, { review, start, end }) {
  const reason = "DATABASE_DRAIN_REFUSED";
  const { source } = review;
  bound(database, review, ["fencedAt", "adminAuthoritySha256", "observations", "connectionProbes", "intents"], reason);
  const fence = instant(database.fencedAt, reason);
  require(start <= fence && fence < end && database.adminAuthoritySha256 === review.adminAuthoritySha256 &&
    Array.isArray(database.observations) && database.observations.length === 2, reason);
  const [first, last] = database.observations;
  let previous = fence;
  for (const row of database.observations) {
    require(exactKeys(row, ["state", "maintenance", "snapshotSha256", "witnessSha256"]), reason);
    const { state, maintenance } = row;
    require(exactKeys(state, ["observedAt", "database", "databaseOid", "systemIdentifier", "serverMajor", "allowConnections",
      "observerPid", "observerRoleOid", "observerStartedAt", "transactionStartedAt", "readOnly", "migrationLockHeld", "otherBackends",
      "preparedTransactions", "enabledSubscriptions", "maintenanceAdminOids", "admission"]), reason);
    const observed = instant(state.observedAt, reason);
    require(previous <= observed && observed <= end && state.database === source.database &&
      state.databaseOid === source.oid && state.systemIdentifier === source.systemIdentifier &&
      (review.profile === "staging-source" ? state.serverMajor === 18 : [17, 18].includes(state.serverMajor)) &&
      state.allowConnections === false && state.readOnly === true && state.migrationLockHeld === true &&
      backendPid(state.observerPid) && state.observerRoleOid === review.observerRoleOid &&
      instant(state.observerStartedAt, reason) < fence &&
      state.otherBackends === 0 && state.preparedTransactions === 0 && state.enabledSubscriptions === 0 &&
      Array.isArray(state.maintenanceAdminOids) && sameSet(state.maintenanceAdminOids, review.maintenanceAdminOids) &&
      digest(row.snapshotSha256) && digest(row.witnessSha256), reason);
    const { admission } = state;
    require(exactKeys(admission, ["environment", "targetSha256", "epoch", "newWork", "recovery", "active", "uncertain"]) &&
      admission.environment === "staging" && admission.targetSha256 === source.admissionTargetSha256 &&
      admission.epoch === source.epoch && admission.newWork === false && admission.recovery === false &&
      admission.active === 0 && admission.uncertain === 0, reason);
    require(exactKeys(maintenance, ["database", "sourceDatabase", "databaseOid", "systemIdentifier",
      "pid", "roleOid", "observedAt", "allowConnections", "readOnly", "otherBackends", "preparedTransactions"]) &&
      maintenance.database === "postgres" && maintenance.sourceDatabase === source.database &&
      maintenance.databaseOid === source.oid && maintenance.systemIdentifier === source.systemIdentifier &&
      backendPid(maintenance.pid) && maintenance.pid !== state.observerPid &&
      review.maintenanceAdminOids.includes(maintenance.roleOid) && maintenance.readOnly === true &&
      maintenance.allowConnections === false && maintenance.otherBackends === 0 && maintenance.preparedTransactions === 0,
    reason);
    const maintenanceObserved = instant(maintenance.observedAt, reason);
    const transactionStarted = instant(state.transactionStartedAt, reason);
    require(previous <= maintenanceObserved && maintenanceObserved <= transactionStarted && transactionStarted <= observed, reason);
    previous = observed;
  }
  const final = previous;
  const lastIndependentRead = instant(last.maintenance.observedAt, reason);
  require(instant(first.state.observedAt, reason) < instant(last.state.transactionStartedAt, reason) &&
    first.state.observerPid === last.state.observerPid && first.state.observerStartedAt === last.state.observerStartedAt &&
    first.maintenance.pid !== last.maintenance.pid && first.witnessSha256 !== last.witnessSha256 &&
    first.snapshotSha256 === last.snapshotSha256, reason);

  const routes = review.profile === "staging-source" ? ["direct", "pooled"] : ["socket"];
  require(Array.isArray(database.connectionProbes) &&
    sameSet(database.connectionProbes.map(probe => probe?.route), routes), "CONNECTION_FENCE_REFUSED");
  for (const probe of database.connectionProbes) {
    require(exactKeys(probe, ["route", "endpointId", "databaseOid", "observedAt", "outcome", "receiptSha256"]) &&
      probe.endpointId === source.endpointId && probe.databaseOid === source.oid &&
      probe.outcome === "database-admission-denied" && digest(probe.receiptSha256) &&
      fence <= instant(probe.observedAt, "CONNECTION_FENCE_REFUSED") &&
      instant(probe.observedAt, "CONNECTION_FENCE_REFUSED") <= lastIndependentRead, "CONNECTION_FENCE_REFUSED");
  }
  require(Array.isArray(database.intents), "INTENT_REFUSED");
  const intents = new Map(review.scopes.filter(scope => scope.kind === "inventory").map(scope => [scope.id, new Map()]));
  for (const row of database.intents) {
    require(exactKeys(row, ["scopeId", "effectId", "outcome", "receiptSha256"]) && intents.has(row.scopeId) &&
      digest(row.effectId) && TERMINAL.has(row.outcome) && digest(row.receiptSha256) &&
      !intents.get(row.scopeId).has(row.effectId), "INTENT_REFUSED");
    intents.get(row.scopeId).set(row.effectId, row.outcome);
  }
  return { fence, final, lastIndependentRead, intents };
}

function verifyIngress(ingress, { review }, { fence, lastIndependentRead }) {
  const reason = "INGRESS_REFUSED";
  bound(ingress, review, ["authoritySha256", "surfaces"], reason);
  require(ingress.authoritySha256 === review.ingressAuthoritySha256 && Array.isArray(ingress.surfaces) &&
    sameSet(ingress.surfaces.map(row => row?.kind), INGRESS), reason);
  for (const row of ingress.surfaces) {
    require(exactKeys(row, ["kind", "state", "active", "uncertain", "observedAt", "receiptSha256"]) &&
      row.state === "fenced" && row.active === 0 && row.uncertain === 0 && digest(row.receiptSha256), reason);
    const ms = instant(row.observedAt, reason);
    require(fence <= ms && ms <= lastIndependentRead, reason);
  }
}

function verifyInventory(scope, record, intents, fence, through) {
  const reason = "PROVIDER_INVENTORY_REFUSED";
  require(record.active === 0 && record.uncertain === 0 && Array.isArray(record.controls) &&
    sameSet(record.controls.map(control => control?.id), scope.controls.map(control => control.id)), reason);
  for (const control of record.controls) {
    const expected = scope.controls.find(row => row.id === control.id);
    require(exactKeys(control, ["id", "outcome", "observedAt", "receiptSha256"]) &&
      control.outcome === CONTROLS[expected.kind] && digest(control.receiptSha256), reason);
    const observed = instant(control.observedAt, reason);
    require(fence <= observed && observed <= through, reason);
  }
  require(Array.isArray(record.pages) && record.pages.length > 0, reason);
  const cursors = new Set();
  const pageReceipts = new Set();
  const seen = new Set();
  const joined = new Set();
  let expectedCursor = null;
  for (const [index, page] of record.pages.entries()) {
    require(exactKeys(page, ["cursor", "next", "receiptSha256", "effects"]) && page.cursor === expectedCursor &&
      !cursors.has(page.cursor) && digest(page.receiptSha256) && !pageReceipts.has(page.receiptSha256) &&
      Array.isArray(page.effects) &&
      (index === record.pages.length - 1 ? page.next === null : digest(page.next)), reason);
    cursors.add(page.cursor);
    pageReceipts.add(page.receiptSha256);
    expectedCursor = page.next;
    for (const effect of page.effects) {
      require(exactKeys(effect, ["id", "outcome", "disposition", "receiptSha256", "reconciliationSha256"]) && digest(effect.id) &&
        !seen.has(effect.id) && TERMINAL.has(effect.outcome) && digest(effect.receiptSha256), "PROVIDER_EFFECT_UNRESOLVED");
      seen.add(effect.id);
      if (intents.has(effect.id)) {
        require(effect.disposition === "matched-db-intent" && effect.reconciliationSha256 === null &&
          intents.get(effect.id) === effect.outcome,
          "PROVIDER_EFFECT_JOIN_REFUSED");
        joined.add(effect.id);
      } else {
        require(effect.disposition === "provider-only-reconciled" && digest(effect.reconciliationSha256) &&
          effect.reconciliationSha256 !== effect.receiptSha256, "PROVIDER_EFFECT_JOIN_REFUSED");
      }
    }
  }
  require(joined.size === intents.size, "PROVIDER_EFFECT_JOIN_REFUSED");
  return seen.size;
}

function verifyProviders(providers, { review, history }, { fence, lastIndependentRead, intents }) {
  const reason = "PROVIDER_COVERAGE_REFUSED";
  bound(providers, review, ["scopeInventorySha256", "scopes"], reason);
  require(providers.scopeInventorySha256 === review.scopeInventorySha256 && Array.isArray(providers.scopes) &&
    sameSet(providers.scopes.map(row => row?.id), review.scopes.map(scope => scope.id)), reason);
  let effects = 0;
  for (const scope of review.scopes) {
    const record = providers.scopes.find(row => row.id === scope.id);
    const fields = ["id", "accountSha256", "authoritySha256", "from", "through", "observedAt", "receiptSha256"];
    require(exactKeys(record, scope.kind === "excluded" ? [...fields, "disposition"] : [...fields, "controls", "pages", "active", "uncertain"]) &&
      record.accountSha256 === scope.accountSha256 && record.authoritySha256 === scope.authoritySha256 &&
      digest(record.receiptSha256), reason);
    const from = instant(record.from, reason);
    const through = instant(record.through, reason);
    const observed = instant(record.observedAt, reason);
    require(from <= history && fence <= through && through <= observed && observed <= lastIndependentRead, reason);
    if (scope.kind === "excluded") {
      require(record.disposition === "no-capability-and-no-accepted-effects", reason);
    } else {
      effects += verifyInventory(scope, record, intents.get(scope.id), fence, through);
    }
  }
  return effects;
}

function verifyAttachments(read, groups) {
  const checked = new Set();
  for (const [reason, digests] of groups) {
    for (const sha of digests) {
      require(digest(sha), reason);
      if (checked.has(sha)) continue;
      let bytes;
      try { bytes = read("receipt-" + sha + ".json"); } catch { /* refuse below with the affected evidence class */ }
      require(Buffer.isBuffer(bytes) && bytes.length > 0 && hash(bytes) === sha, reason);
      checked.add(sha);
    }
  }
}

/** Verify normalized, independently reviewed evidence bytes. Never authorizes SQL or traffic. */
export function verifyP600FenceEvidence(read, reviewSha256) {
  const context = readReview(read, reviewSha256);
  const { review } = context;
  const databasePacket = readPinned(read, "database.json", review.evidenceSha256.database, "DATABASE_EVIDENCE_REFUSED");
  const ingress = readPinned(read, "ingress.json", review.evidenceSha256.ingress, "INGRESS_EVIDENCE_REFUSED");
  const providers = readPinned(read, "providers.json", review.evidenceSha256.providers, "PROVIDER_EVIDENCE_REFUSED");
  const database = verifyDatabase(databasePacket, context);
  verifyIngress(ingress, context, database);
  const effects = verifyProviders(providers, context, database);
  verifyAttachments(read, [
    ["DATABASE_ATTACHMENT_REFUSED", [review.adminAuthoritySha256,
      ...databasePacket.observations.flatMap(row => [row.witnessSha256, row.snapshotSha256]),
      ...databasePacket.connectionProbes.map(row => row.receiptSha256),
      ...databasePacket.intents.map(row => row.receiptSha256)]],
    ["INGRESS_ATTACHMENT_REFUSED", [review.ingressAuthoritySha256, ...ingress.surfaces.map(row => row.receiptSha256)]],
    ["PROVIDER_ATTACHMENT_REFUSED", [review.scopeInventorySha256, ...providers.scopes.flatMap(record => [
      record.authoritySha256, record.receiptSha256, ...(record.controls ?? []).map(row => row.receiptSha256),
      ...(record.pages ?? []).flatMap(page => [page.receiptSha256, ...page.effects.flatMap(effect =>
        effect.reconciliationSha256 === null ? [effect.receiptSha256] : [effect.receiptSha256, effect.reconciliationSha256])]),
    ])]],
  ]);
  return { status: review.profile === "isolated-fixture" ? "P600_ISOLATED_FIXTURE_VERIFIED" : "P600_STAGING_FENCE_EVIDENCE_VERIFIED",
    reviewSha256, environment: "staging", profile: review.profile, observedThrough: new Date(database.final).toISOString(),
    providerFamilies: P600_PROVIDER_FAMILIES.length, providerEffects: effects, migrationAuthorized: false, trafficAuthorized: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    require(process.argv.length === 4, "USAGE");
    const [, , directory, reviewSha256] = process.argv;
    console.log(JSON.stringify(verifyP600FenceEvidence(name => readFrontendReleaseEvidence(directory, name), reviewSha256)));
  } catch (error) {
    const message = typeof error?.message === "string" && /^P600_FENCE_[A-Z_]+$/u.test(error.message)
      ? error.message : "P600_FENCE_INPUT_REFUSED";
    console.error(message);
    process.exitCode = 1;
  }
}
