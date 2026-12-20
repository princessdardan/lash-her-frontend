import assert from "node:assert/strict";
import { test } from "node:test";
import { recoveryHarnessFailureCheckpoint, waitForCarriedPublisherRecovery } from "../../ops/platform/phase2-harness-profile.mjs";

const expired = { eventId: "43398154-43b1-48e0-b234-d5bf1cbb2410", canonicalDigest: "a".repeat(64),
  kind: "expired-lease", notBefore: "2030-01-01T00:00:30.000Z" };
const retry = { eventId: "96e278bc-36d3-4900-a607-07d091cfe5d7", canonicalDigest: "b".repeat(64),
  kind: "scheduled-retry", notBefore: "2030-01-01T00:00:15.000Z" };
const events = [expired, retry];
function delivered(event) {
  return { event_id: event.eventId, canonical_digest: event.canonicalDigest, state: "delivered", lease_owner: null,
    lease_expires_at: null, delivered_at: event.notBefore, attempts_in_cycle: event.kind === "scheduled-retry" ? 1 : 0 };
}
const leased = { ...delivered(expired), state: "pending", lease_owner: "exited-fixture",
  lease_expires_at: expired.notBefore, delivered_at: null };

function fixture(polls) {
  let reads = 0;
  const readRows = ids => {
    assert.deepEqual(ids, events.map(event => event.eventId));
    return polls[reads++];
  };
  const waitFor = async (name, check, timeoutMs) => {
    assert.equal(name, "carried publisher lease and retry recovery");
    assert.equal(timeoutMs, 90_000);
    for (let index = 0; index < polls.length; index++) if (check()) return;
    throw new Error("Fixture wait exhausted");
  };
  return { run: (expected = events) => waitForCarriedPublisherRecovery(expected, readRows, waitFor), reads: () => reads };
}

test("the first course can finish the 15-second retry while the other event still holds its 30-second lease", async () => {
  const shortRetryOnly = [delivered(retry), leased];
  const both = [delivered(retry), delivered(expired)];
  const f = fixture([shortRetryOnly, both]);
  assert.deepEqual(await f.run(), both);
  assert.equal(f.reads(), 2);
});

test("pending work cannot pass when the bounded wait expires", async () => {
  const pending = [leased, { ...delivered(retry), state: "pending", delivered_at: null }];
  const f = fixture([pending, pending]);
  await assert.rejects(f.run(), /Fixture wait exhausted/u);
  assert.equal(f.reads(), 2);
});

test("both distinct event kinds and valid unique fixture UUIDs are required before building a query", async () => {
  for (const invalid of [[expired], [expired, expired], [expired, { ...retry, kind: expired.kind }],
    [expired, { ...retry, eventId: "incorrect" }], [expired, { ...retry, eventId: [retry.eventId] }],
    [expired, { ...retry, canonicalDigest: "incorrect" }],
    [expired, { ...retry, notBefore: "incorrect" }]]) {
    const f = fixture([]);
    await assert.rejects(f.run(invalid), /Durable carried work receipt invalid/u);
    assert.equal(f.reads(), 0);
  }
});

test("missing, substituted or inconsistent rows fail instead of being retried", async () => {
  const [leaseComplete, retryComplete] = events.map(delivered);
  for (const invalid of [null, [leaseComplete], [leaseComplete, leaseComplete],
    [{ ...leaseComplete, canonical_digest: "c".repeat(64) }, retryComplete],
    [{ ...leased, state: "dead_letter" }, retryComplete],
    [{ ...leased, lease_expires_at: null }, retryComplete],
    [{ ...leased, delivered_at: expired.notBefore }, retryComplete],
    [{ ...leaseComplete, delivered_at: "2030-01-01T00:00:29.999Z" }, retryComplete],
    [{ ...leaseComplete, delivered_at: "invalid" }, retryComplete],
    [leaseComplete, { ...retryComplete, attempts_in_cycle: 0 }],
    [leaseComplete, { ...retryComplete, lease_owner: "exited-fixture" }]]) {
    const f = fixture([invalid, [leaseComplete, retryComplete]]);
    await assert.rejects(f.run(), /Durable/u);
    assert.equal(f.reads(), 1);
  }
});

test("failed rollback receipts expose only fixed round and checkpoint labels", () => {
  const status = "PUBLISHED_RECOVERY_HARNESS_FAILED";
  const failedCheckpoint = { round: "compatible-rollback", checkpoint: "carried-work" };
  assert.equal(recoveryHarnessFailureCheckpoint({ status, failedCheckpoint, reason: "untrusted text", fixtureDirectory: "/private/test" }),
    "compatible-rollback/carried-work");
  assert.equal(recoveryHarnessFailureCheckpoint({ status: "PUBLISHED_RECOVERY_HARNESS_CLEANUP_REQUIRES_REVIEW",
    failedCheckpoint: { round: "restore-current", checkpoint: "cleanup" } }), "restore-current/cleanup");
  assert.equal(recoveryHarnessFailureCheckpoint({ status, failedCheckpoint: { ...failedCheckpoint, checkpoint: "carried-work\nleak" } }), null);
  assert.equal(recoveryHarnessFailureCheckpoint({ status, failedCheckpoint: { ...failedCheckpoint, round: ["compatible-rollback"] } }), null);
  assert.equal(recoveryHarnessFailureCheckpoint({ status: "PUBLISHED_APPLICATION_ROLLBACK_AND_DURABLE_RECOVERY_PASS", failedCheckpoint }), null);
  assert.equal(recoveryHarnessFailureCheckpoint({ status }), null);
  assert.equal(recoveryHarnessFailureCheckpoint(null), null);
});
