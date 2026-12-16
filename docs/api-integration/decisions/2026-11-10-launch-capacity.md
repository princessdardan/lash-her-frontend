# Launch capacity and separate growth tests

Effective November 10, 2026 (America/Toronto), by Dardan's explicit instruction to update all three integration plans for 50–100 registered users and 5–10 concurrent learners, revise the other load targets, and separate larger stress/recovery tests from launch requirements.

## Decision and assumptions

Use **50–100 registered users and 5–10 concurrent learners** as the launch planning baseline. These are the user-supplied planning figures, not a measurement of current accounts, traffic or sales. Recurring subscriptions remain excluded; free/paid enrollment mix is unspecified.

The [scope plan](../../../API-INTEGRATION-PLAN.md#deferred-launch-workload-and-capacity-measurements) retains this profile for deferred qualification. The December 7 decision removed the full exercise from the launch gate. The following allowances implement this instruction and may be revised with measured demand or a changed release/import population:

- 1–3 concurrent Community writers within the learner population, rounding up approximately one writer per four active learners.
- 1 unique effective enrollment access-change event/minute, with a five-minute 10/minute burst. This is a conservative enrollment/import test allowance, not an average-demand forecast. Delivery attempts/retries are separate.
- At least 1,000 customer–course streams, or the full release/import population if larger. The fixture allows up to ten pairs per account at the upper population, including revoked/historical states, without assuming ten course purchases per learner. Full reconciliation must finish within five minutes at 10 learners/3 writers.
- A separate 100-unique-event backlog recovery drill with retries/duplicates, drained and verified within five minutes after dependencies recover and recovery workers are admitted, at 10 learners/3 writers. This is a bounded fault-recovery allowance, not routine throughput.

The interactive run remains 30 minutes: 15 minutes at 5 learners/1 writer, then 15 minutes at 10 learners/3 writers; the event burst occurs during the upper stage. The [measurement/recovery brief](../archive-retrieval.md#historical-scope-and-evidence) defines clocks, counts, isolation and evidence. These lower workload targets do not change application quotas, immutable wire contracts or infrastructure automatically.

## Launch and growth boundary

P6-03 owns the launch workload and bounded fault/backlog tests; P4-07/P5-07 retain their applicable latency and correctness evidence. P6-04 still requires actual isolated three-database restore/consistency, compatible rollback, replacement-host recovery and RPO ≤15 minutes/RTO ≤4 hours. Payment-to-access and Course-to-Community propagation retain P95 <60 seconds and P99 <5 minutes. Small samples must be reported honestly; recovery catch-up is measured separately from normal propagation.

SCALE-01 retains **100 concurrent learners, 25 concurrent Community writers, 600 enrollment events/minute and one million reconciled streams**, plus larger backlogs/outages and recovery at that scale. It is separate non-blocking growth work, not a prerequisite for P6-03, G6, production activation or completion of the launch integration plan. Define its duration, workload, overlap, reconciliation/recovery time and resource envelope before execution. Existing isolated large-profile CI benchmarks may continue independently; their defaults do not define launch acceptance or forecast demand.

The [shared tracker](../../../API-INTEGRATION-EXECUTION.md) maps these requirements without adding SCALE-01 to launch dependencies. Reassess affected evidence before expansion beyond the launch baseline or when retained/imported data exceeds the qualified population. No unmeasured larger capacity is claimed.

## Supersession and execution limits

This decision supersedes the former load paragraph in all three scope copies, P6-03 and the recovery brief, the 300-events/minute initial assumption/twice-rate pre-launch requirement in the Course and Community enrollment references, and the older decision register's statement that the larger targets remain launch requirements. Keep dated reviews, immutable contracts, historical snapshots and original receipts unchanged; they retain their original context and do not reinstate the superseded load gate.

The initial amendment changed documentation and qualification scope only; it did not execute or certify a load test. Required source/CI checks, authorization, ordering/idempotency, financial recovery, provider evidence and protected release controls remain in force.

## Load automation follow-up

Dardan subsequently requested updating scripts and workflows to default to launch targets, with larger stress/recovery tests separate and opt-in. The [Community command guide](https://github.com/princessdardan/lash-her-community-api/blob/main/README.md#commands) and [current checkpoint](../current-state.md#launch-capacity-scope) record that implementation and its local component evidence. The `test:load` command and weekly/manual launch CI use the revised enrollment/reconciliation defaults; `test:load:stress` and a separate manual-only workflow select the larger profile. This supersedes the earlier observation that workflow defaults were unchanged. Configured production quotas, production data/infrastructure and deployed state remain unchanged. Component smoke results do not certify the full launch workload or the larger SCALE-01 profile.
