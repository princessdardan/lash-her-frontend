# Current integration checkpoint

**December 17, 2026 · Toronto.** The storefront serves from Vercel with private PostgreSQL on `lash-her-api-production-successor-p600`. The predecessor host is stopped. The [production audit](production-audit-2026-12-15.md) separates live observations from dated evidence.

## Production and rollback

| Path               | December 17 state                                                                                                                                                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Serving frontend   | `5eab6842` on `dpl_A4HfVt8KvPN8TLSsBpARBUxTAAeX`. Sole writer at epoch 11 with new work and recovery open. Managed Square intake, one replay owner and nine schedules.                                                   |
| Protected rollback | `002e2196` on `dpl_961GN4TbguwWWKhHidkAhUmmzwvT`. Registered with admission disabled. See the [proposed writer transfer procedure](https://github.com/princessdardan/lash-her-frontend/blob/227fd67e0ee497167ed8a136abe8ad99d0fe1bbb/docs/api-integration/frontend-writer-transfer.md) in either direction.                                              |
| Recovery           | Follow [backup and scheduled handover](archive-retrieval.md#backup-and-scheduled-handover). Keep Neon fenced through January 14, 2027, Toronto time. January 15 is a review date. Deletion requires a separate decision. |

The [terminal record](archive-retrieval.md#cutover-evidence) supersedes the held-host preparation instructions. Keep the legacy free course accessible. The storefront database switch did not start the 90-day learner compatibility period.

## Paired rebuilds

Build new release candidates from the three [reviewed main revisions](../../ops/platform/source-gate.md). The December 17 deployment record below identifies the existing pair. The transfer tooling in [PR #149](https://github.com/princessdardan/lash-her-frontend/pull/149) requires separate review before use.

Use the [deployed revisions and producer identities](https://github.com/princessdardan/lash-her-frontend/blob/227fd67e0ee497167ed8a136abe8ad99d0fe1bbb/docs/api-integration/frontend-writer-transfer.md#deployed-pair) as the baseline. The signed forward release is `p1-49943092182-1`. Its direct-child rollback has a separate source statement and retains its own producer checks and feature restrictions. Branch tips and the December 16 preparation inputs do not identify the live pair.

Install each lockfile independently with Node 24 and `npm ci`. Run `npm run test:unit` and use the checked-in Vercel command `node scripts/build-frontend.mjs`. On the reviewed production target it selects Lightsail and delegates to the normal build. Omit generic database bindings, passwords, writer URL, dedicated database URL, relay proof and CA from build inputs. Supply dedicated bindings only at runtime.

Before any traffic change, verify both deployed targets, TLS, writer admission and their separate producer identities. Preserve the current pair, single Lightsail writer, Square intake, replay ownership, nine schedules and Neon fence. Review the [proposed handover procedure](https://github.com/princessdardan/lash-her-frontend/blob/227fd67e0ee497167ed8a136abe8ad99d0fe1bbb/docs/api-integration/frontend-writer-transfer.md) for either direction.

## Staging handoff

Course and Community use the existing protected staging Lightsail host. The shared frontend staging database move remains deferred. Check the actual deployed revisions and scoped access before running a smoke test. Refer to the [execution tracker](../../API-INTEGRATION-EXECUTION.md#active-staging-work) for active work and the [launch plan](reduced-launch-plan.md) for completed acceptance and pending inputs.

## November 20 Lightsail staging update

The protected learner and owner checks were historical staging observations. Later staging acceptance and isolated Square qualification supersede the old work queue. No temporary identity grant, callback binding or operator session from those checks authorizes a new run.

## Launch capacity scope

The [capacity decision](decisions/2026-11-10-launch-capacity.md) assumes 50–100 registered users and 5–10 concurrent learners. The larger scale exercise remains deferred.

## Retained history

[Earlier qualification records](baselines/) · [Decisions](decisions/) · [Documentation history](archive-retrieval.md#historical-scope-and-evidence) · [Production audit](production-audit-2026-12-15.md)
