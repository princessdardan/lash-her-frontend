// Synthetic owned fixtures only. These keys are generated per invocation and
// never loaded from deployed configuration or reused across trust profiles.
export const phase2Workers = Object.freeze(["course-media", "course-export-cleanup"]);

export function disabledCourseWorkerEnvironment(databaseUrl, worker) {
  if (worker !== "course-media" && worker !== "course-export-cleanup") throw new Error("Unknown Course worker fixture");
  return { DATABASE_TARGET: "staging", STAGING_DATABASE_URL: databaseUrl,
    ...(worker === "course-media" ? { MUX_MEDIA_RECOVERY_ENABLED: "false", MUX_MEDIA_CLEANUP_ENABLED: "false" }
      : { COURSE_ACCOUNT_EXPORT_CLEANUP_ENABLED: "false" }) };
}

export function courseHarnessAuth(phase, { frontendSecret, adminSecret, learnerSecret }) {
  if (phase !== "p1" && phase !== "p2") throw new Error("Explicit harness contract phase required");
  return {
    INTERNAL_SERVICE_JWT_SECRET: frontendSecret,
    INTERNAL_SERVICE_JWT_ISSUER: "lash-her-frontend", INTERNAL_SERVICE_JWT_AUDIENCE: "lash-her-course-api",
    INTERNAL_SERVICE_JWT_ALLOWED_SUBJECTS: phase === "p2" ? "frontend" : "lash-her-frontend",
    ...(phase === "p2" ? { COURSE_ADMIN_JWT_CURRENT_SECRET: adminSecret, COURSE_LEARNER_JWT_CURRENT_SECRET: learnerSecret }
      : { FIRST_PARTY_AUTH_SECRET: adminSecret }),
  };
}

const fixtureUuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const fixtureDigest = /^[a-f0-9]{64}$/u;
const carriedKinds = new Set(["expired-lease", "scheduled-retry"]);

export async function waitForCarriedPublisherRecovery(events, readRows, waitFor) {
  const timestamp = value => typeof value === "string" ? Date.parse(value) : NaN;
  if (!Array.isArray(events) || events.length !== carriedKinds.size || events.some(event =>
    typeof event?.eventId !== "string" || !fixtureUuid.test(event.eventId) ||
    typeof event.canonicalDigest !== "string" || !fixtureDigest.test(event.canonicalDigest) ||
    !carriedKinds.has(event.kind) || !Number.isFinite(timestamp(event.notBefore))) ||
    new Set(events.map(event => event.eventId)).size !== events.length ||
    new Set(events.map(event => event.kind)).size !== carriedKinds.size) {
    throw new Error("Durable carried work receipt invalid");
  }
  const ids = events.map(event => event.eventId);
  let recovered;
  await waitFor("carried publisher lease and retry recovery", () => {
    recovered = readRows(ids);
    if (!Array.isArray(recovered) || recovered.length !== events.length) throw new Error("Durable carried work rows changed");
    let complete = true;
    for (const event of events) {
      const row = recovered.find(row => row?.event_id === event.eventId);
      if (!row || row.canonical_digest !== event.canonicalDigest) throw new Error("Durable carried work rows changed");
      const leaseCleared = row.lease_owner === null && row.lease_expires_at === null;
      const leased = typeof row.lease_owner === "string" && row.lease_owner.length > 0 &&
        Number.isFinite(timestamp(row.lease_expires_at));
      if (!Number.isSafeInteger(row.attempts_in_cycle) || row.attempts_in_cycle < (event.kind === "scheduled-retry" ? 1 : 0)) {
        throw new Error("Durable lease/retry recovery failed");
      }
      if (row.state === "pending" && row.delivered_at === null && (leaseCleared || leased)) {
        complete = false;
        continue;
      }
      const deliveredAt = timestamp(row.delivered_at);
      if (row.state !== "delivered" || !leaseCleared || !Number.isFinite(deliveredAt) ||
          deliveredAt < timestamp(event.notBefore)) throw new Error("Durable lease/retry recovery failed");
    }
    return complete;
  }, 90_000);
  return recovered;
}

export const recoveryRounds = Object.freeze(["current", "compatible-rollback", "restore-current"]);
const recoveryCheckpoints = new Set([
  "fixture-setup", "database-migrations", "service-start", "grant-publication",
  "worker-restart", "application-results", "carried-work", "data-preservation",
  "gateway-readiness", "retain-work", "graceful-stop", "cleanup",
]);

export function recoveryHarnessFailureCheckpoint(receipt) {
  if (!["PUBLISHED_RECOVERY_HARNESS_FAILED", "PUBLISHED_RECOVERY_HARNESS_CLEANUP_REQUIRES_REVIEW"].includes(receipt?.status)) return null;
  const { round, checkpoint } = receipt.failedCheckpoint ?? {};
  return (round === "setup" || recoveryRounds.includes(round)) && recoveryCheckpoints.has(checkpoint)
    ? `${round}/${checkpoint}` : null;
}
