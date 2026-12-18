import { executionRequest, RELEASE_OPERATION_MS, RELEASE_RECOVERY_MS, RELEASE_TICKET_MS, sha256, stableJson,
  verifyExecutionReceipt, verifyPreflight } from "./policy.mjs";

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

export function formatProductionPreflight(proof) {
  const lines = ["", "### Production preflight", "",
    `One verified production writer at epoch ${proof.runtime.epoch} and one protected standby.`,
    `Versioned backup and restore rehearsal verified. Archived WAL observed ${proof.recovery.archiveObservedAt}.`,
    `Reviewed plan SHA-256 \`${proof.operation.planSha256}\` · compatible recovery SHA-256 \`${proof.operation.rollbackSha256}\``,
    "", "| Database | Pending production migrations |", "| --- | --- |"];
  for (const [name, row] of Object.entries(proof.migration)) {
    lines.push(`| ${name} | ${row.pending.length} |`);
  }
  lines.push("", "One writer, one Square replay owner and nine schedules verified. No unsettled payment effects observed.",
    "Both public storefronts and their pinned Square checkout configuration passed read-only verification.",
    "Automatic rollback restores compatible application versions only. Unknown writer, routing or payment effects require reconciliation.",
    "The operator will recheck the reviewed plan and recovery readiness immediately before execution.", "");
  return lines.join("\n");
}

/** Submit at most once. An uncertain write is observed by the same request
 * digest. No retry, restore or second promotion may follow an ambiguous reply. */
export async function deployApprovedProduction({ operator, binding, approvedProof, approvalBytes, reviewDeadline, recheck,
  now = Date.now, wait = pause, report = () => {} }) {
  const approved = verifyPreflight(approvedProof, binding, { now: now(), maxAgeMinutes: 24 * 60 });
  const fresh = await operator.preflight(binding);
  verifyPreflight(fresh, binding, { now: now(), approvedPlan: approved });
  await recheck();
  if (!(Date.parse(reviewDeadline) > now())) throw new Error("Production review expired before execution");
  const request = executionRequest(binding, approved, sha256(approvalBytes), now());
  report({ requestSha256: sha256(stableJson(request)), state: "submitting" });
  let response;
  try { response = await operator.submit(request); }
  catch { /* The operator may have accepted the one request. Observe only. */ }
  const interval = 10_000;
  const observationBudget = RELEASE_TICKET_MS + RELEASE_OPERATION_MS + RELEASE_RECOVERY_MS + 5 * 60_000;
  const observationDeadline = now() + observationBudget;
  for (let attempt = 0; attempt <= observationBudget / interval && now() <= observationDeadline; attempt++) {
    if (response) {
      const state = verifyExecutionReceipt(response, request, approved, now());
      if (state !== "running") {
        report({ requestSha256: response.requestSha256, state, reason: response.reason });
        if (state !== "deployed") throw new Error("Production release stopped with a retained operator outcome");
        return response;
      }
    }
    await wait(interval);
    response = undefined;
    try { response = await operator.observe(request); }
    catch { /* A missing or unavailable observation is not success. */ }
  }
  throw new Error("Production execution outcome is unknown");
}
