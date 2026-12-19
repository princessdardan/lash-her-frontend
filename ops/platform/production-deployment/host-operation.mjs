import { closeSync, constants, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, fstatSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { verifyAutomaticForwardSql } from "./migration-compatibility.mjs";
import { verifyPublicCommerce } from "./public-smoke.mjs";
import { frontendChanges, RELEASE_OPERATION_MS, RELEASE_RECOVERY_MS, sha256, same, stableJson, verifyExecutionReceipt,
  verifyPaymentState, verifyPreflight, verifyRoutedWriter } from "./policy.mjs";

const immutableRuntime = images => Object.fromEntries(["gateway", "courseRuntime", "communityRuntime"].map(name => [name, images[name]]));
const deployment = value => typeof value === "string" && /^dpl_[A-Za-z0-9]+$/u.test(value);
const require = (condition, message) => { if (!condition) throw new Error(message); };
const releasePattern = /^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u;

function readJournal(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    require(stat.isFile() && stat.nlink === 1 && stat.uid === process.geteuid() &&
      (stat.mode & 0o777) === 0o600 && stat.size <= 96_000, "Invalid retained production release journal");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

// Durable intents are exclusive. Even a timeout before a response consumes
// this release ID until an operator reconciles the retained attempt.
export function openProductionJournal(root, authority) {
  const { request, key, custody, staging } = authority;
  require(releasePattern.test(request.binding.releaseId) &&
    key === sha256(stableJson(request)), "Reviewed release journal identity required");
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!releasePattern.test(entry.name)) continue;
    require(entry.isDirectory(), "Unexpected production release journal path");
    if (entry.name === request.binding.releaseId) throw new Error("Existing production release intent requires reconciliation");
    const previous = join(root, entry.name);
    try {
      const commitment = readJournal(join(previous, "commitment.json"));
      const outcome = readJournal(join(previous, "outcome.json"));
      require(outcome.releaseId === entry.name && commitment.releaseId === entry.name &&
        outcome.requestSha256 === commitment.requestSha256 && isDigest(commitment.requestSha256) &&
        ["deployed", "rolled-back"].includes(outcome.state), "Earlier release requires reconciliation");
    } catch { throw new Error("Earlier production release requires reconciliation"); }
  }
  let nativeAuthority;
  if (staging?.operatorEvidence) {
    const authorityDirectory = custody && basename(custody.directory);
    require(/^authority-[A-Za-z0-9]{6}$/u.test(authorityDirectory ?? "") &&
      sha256(custody.candidateBytes) === request.binding.candidateSha256 &&
      sha256(custody.stageBytes) === staging.stagingReceiptSha256 && sha256(custody.acceptanceBytes) === request.binding.acceptanceSha256,
    "Exact rechecked native authority required before commitment");
    nativeAuthority = { authorityDirectory, candidateSha256: request.binding.candidateSha256,
      stagingReceiptSha256: staging.stagingReceiptSha256, acceptanceSha256: request.binding.acceptanceSha256 };
  }
  const directory = join(root, request.binding.releaseId);
  mkdirSync(directory, { mode: 0o700 });
  const syncDirectory = path => {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  };
  syncDirectory(root);
  const record = (step, fields = {}) => {
    require(/^[a-z0-9-]{1,48}$/u.test(step), "Release journal phase refused");
    const file = openSync(join(directory, `${step}.json`), "wx", 0o600);
    try {
      writeFileSync(file, stableJson({ ...fields, releaseId: request.binding.releaseId, requestSha256: key }) + "\n");
      fsyncSync(file);
    } finally { closeSync(file); }
    syncDirectory(directory);
  };
  record("commitment", { planSha256: request.planSha256, ...(nativeAuthority ? { nativeAuthority } : {}) });
  return record;
}

function migrationReceipts(observation, plan) {
  return Object.fromEntries(Object.entries(plan.migration).map(([name, item]) => {
    const current = observation?.[name];
    require(current?.state === "verified" && current.database === item.database &&
      current.previousJournalSha256 === item.journalSha256 && same(current.applied, item.pending) &&
      isDigest(current.receiptSha256) && current.migrationLoginClosed === true, "Production migration outcome requires reconciliation");
    return [name, current.receiptSha256];
  }));
}

function verifyPair(pair, binding, plan) {
  require(deployment(pair?.incoming?.id) && pair.incoming.commit === binding.sources.frontend.commit &&
    isDigest(pair.incoming.producerSha256) && pair.incoming.producerSha256 !== plan.runtime.serving.producerSha256 &&
    pair.incoming.producerSha256 !== plan.runtime.standby.producerSha256 && pair.protected === true && pair.unaliased === true &&
    pair.exactProductionConfiguration === true && pair.writerDenied === true &&
    same(pair.fallback, plan.runtime.serving) && same(pair.retainedStandby, plan.runtime.standby) && deployment(pair.fallback.id) &&
    pair.incoming.id !== pair.fallback.id && pair.incoming.id !== pair.retainedStandby.id &&
    (!plan.frontendExecutables || same(pair.incoming, plan.frontendExecutables.current.deployment)),
  "Verified production-configured frontend pair required");
  return pair;
}

/** The trusted successor-host process implements these narrow operations with
 * its existing operator libraries. No operation is selected by network input.
 * All checks and mutations run inside the existing release/watchdog lock. */
export async function runProductionOperation(authority, host, openJournal, now = Date.now, withReleaseLock = host.withReleaseLock) {
  const { request, plan, key, recheck, staging, custody } = authority;
  return withReleaseLock(async lock => {
    lock?.verify();
    const transfer = frontendChanges(request.binding, plan);
    verifyPreflight(await host.preflight(request.binding, staging, custody), request.binding, { now: now(), approvedPlan: plan });
    await verifyAutomaticForwardSql(request.binding, plan.migration, input => host.readMigrationSql(input, lock));
    await recheck();
    lock?.verify();
    const leaseEnd = now() + RELEASE_OPERATION_MS, recoveryEnd = leaseEnd + RELEASE_RECOVERY_MS;
    function verifyLease(recovering = false) {
      lock?.verify();
      if (now() >= (recovering ? recoveryEnd : leaseEnd)) throw new Error("Production operation lease expired");
    }
    verifyLease();
    const record = openJournal(authority);
    const outcome = (state, reason, result) => {
      const receipt = { requestSha256: key, planSha256: request.planSha256, observedAt: new Date(now()).toISOString(), state, reason, result };
      verifyExecutionReceipt(receipt, request, plan, now());
      record("outcome", receipt);
      return receipt;
    };
    let hold = "qualification-missing";
    try {
      if (staging?.operatorEvidence) {
        require(typeof host.commitNativeBundle === "function" && custody, "Committed native migration input installation required");
        record("native-bundle-intent", { bundlePlanSha256: plan.operation.planSha256 });
        require(await host.commitNativeBundle({ request, key, custody, plan }, lock) === plan.operation.planSha256,
          "Installed native migration plan differs from the reviewed plan");
        record("native-bundle-installed", { bundlePlanSha256: plan.operation.planSha256 });
      }
      let pair = { incoming: plan.runtime.serving, fallback: plan.runtime.serving, retainedStandby: plan.runtime.standby };
      if (transfer) {
        record("stage-frontend-intent");
        pair = verifyPair(await host.stageFrontendPair(request.binding, plan, lock), request.binding, plan);
        record("stage-frontend-verified", { incoming: pair.incoming.id, fallback: pair.fallback.id });
      }
      verifyLease();
      hold = "migration-partial";
      record("migrations-intent");
      const receipts = migrationReceipts(await host.migrate(request.binding, plan.migration, plan.operation.compatibilitySha256, lock, plan), plan);
      record("migrations-verified", receipts);
      hold = "qualification-missing";
      const images = immutableRuntime(request.binding.images);
      verifyLease();
      record("api-runtime-intent");
      const runtime = await host.deployApis(images, plan, lock, request.binding);
      require(same(runtime?.images, images) && runtime.ready === true && runtime.predecessorRetained === true,
        "Exact production runtime readiness required");
      record("api-runtime-verified", { images });

      verifyLease();
      hold = "payment-uncertain";
      const payment = await host.observePayments(plan.runtime.serving.id);
      require(payment?.managedIntake === true && payment.unsettled === 0 && payment.replayOwners?.length === 1 &&
        payment.replayOwners[0] === plan.runtime.serving.id, "Square continuity requires reconciliation");
      hold = "writer-uncertain";
      if (transfer) record("writer-and-promotion-intent", { prior: pair.fallback.id, incoming: pair.incoming.id });
      const promoted = transfer ? await host.transferAndPromote(pair, plan, lock, request.binding) : await host.observeUnchangedFrontend(plan, lock);
      verifyRoutedWriter(promoted, pair.incoming, plan.runtime.epoch, { transferred: transfer });
      require(transfer ? promoted.verifiedComplete === true : same(promoted.standby, pair.retainedStandby),
        "Verified production frontend pair required");
      record("writer-and-promotion-verified", { deployment: promoted.current.id, epoch: promoted.epoch });
      hold = "payment-uncertain";
      // The trusted transfer continuation hands off the replay consumer after
      // routing converges and before restoring the ordinary writer routines.
      const paymentHandoff = promoted.paymentHandoff;
      verifyPaymentState(paymentHandoff, promoted.current.id);
      const paymentState = Object.fromEntries(["managedSquareIntake", "squareReplayOwner", "unsettledPayments", "schedules"]
        .map(key => [key, paymentHandoff[key]]));
      record("payment-handoff-verified", paymentState);
      hold = "smoke-failed";
      const publicChecks = await verifyPublicCommerce(plan.runtime.squareConfigSha256, host.publicFetch);
      const smoke = await host.smoke(promoted.current.id, { current: promoted.current, images });
      const forward = { current: promoted.current, epoch: promoted.epoch };
      const result = { current: promoted.current, standby: transfer ? pair.fallback : pair.retainedStandby,
        forward, aliases: promoted.aliases, epoch: promoted.epoch,
        activeWriters: promoted.activeWriters, migrationReceipts: receipts, apiImages: images,
        databaseCompatibilitySha256: plan.operation.compatibilitySha256, ...paymentState,
        smoke: { ...smoke?.checks, ...publicChecks } };
      if (smoke?.state === "passed") return outcome("deployed", null, result);

      // A rollback is eligible only after a conclusive, non-payment smoke
      // failure with freshly observed state. Successful SQL stays applied.
      if (smoke?.state !== "known-non-payment-failure") throw new Error("Production smoke requires reconciliation");
      const rollback = await host.verifyRollback(pair, result, plan.operation.rollbackSha256, { binding: request.binding, plan, lock });
      require(rollback?.compatible === true && rollback.productionJournalUnchanged === true &&
        rollback.writerStateCertain === true && rollback.paymentStateCertain === true &&
        rollback.completedOperationsReconciled === true && rollback.databaseRestore === false &&
        same(rollback.target, pair.fallback), "Proven compatible application rollback required");
      hold = "routing-uncertain";
      verifyLease(true);
      record("rollback-intent", { target: pair.fallback.id });
      const recovered = transfer ? await host.rollbackOnce(pair, rollback, plan, lock, request.binding) :
        await host.rollbackApis(plan, rollback, lock, request.binding);
      verifyRoutedWriter(recovered, plan.runtime.serving, forward.epoch, { transferred: transfer });
      verifyPaymentState(recovered, plan.runtime.serving.id);
      require(same(recovered.standby, plan.runtime.standby) && same(recovered.apiImages, plan.runtime.apiImages),
        "Recovered runtime pair differs from reviewed fallback");
      return outcome("rolled-back", null, { ...recovered, forward, migrationReceipts: receipts,
        databaseCompatibilitySha256: plan.operation.rollbackSha256,
        smoke: { ...recovered?.smoke, ...await verifyPublicCommerce(plan.runtime.squareConfigSha256, host.publicFetch) } });
    } catch {
      return outcome("held", hold, null);
    }
  });
}
