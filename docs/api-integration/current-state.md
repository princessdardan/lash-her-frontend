# Current integration checkpoint

**December 15, 2026 · Toronto.** The storefront serves from Vercel with private PostgreSQL on `lash-her-api-production-successor-p600`. The predecessor host is stopped. The [production audit](production-audit-2026-12-15.md) separates live observations from dated evidence.

## Production and rollback

| Path              | December 15 state                                                                                                                                                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Serving frontend  | `05849293` on `dpl_CKsYFUZX1iMCVTqwijexztXw6Z4f`. The closeout recorded one writer at epoch 3, managed Square intake, one replay owner and nine schedules.                                                                                                                                            |
| Existing fallback | `e05a0136` on `dpl_jhQwU4RfQ7Hsd8a2JgxWtz1vyWye`. Keep this deployment available. A rollback must preserve Lightsail authority and reconcile accepted writes.                                                                                                                                         |
| Next build        | See the [paired rebuild instructions](#paired-rebuilds) for the patched forward and fallback candidates.                                                                                                                                                                                              |
| Recovery          | Follow the [backup operations](archive-retrieval.md#backup-and-scheduled-handover) and [retirement decision](archive-retrieval.md#backup-and-scheduled-handover). Keep Neon fenced through all of January 14, 2027, Toronto time. January 15 is a review date. Deletion requires a separate decision. |

The [terminal record](archive-retrieval.md#cutover-evidence) supersedes the held-host preparation instructions. Keep the legacy free course accessible. The storefront database switch did not start the 90-day learner compatibility period.

## Paired rebuilds

The December 16 rebuilds combine the dependency fixes on staging `3e8e76e8` with the [reviewed build sources](archive-retrieval.md#release-and-fallback). Use `codex/lightsail-rebuild-forward` for the forward build (input `21e2bbdb`) and `codex/lightsail-rebuild-rollback` for rollback (input `76ae59f2`). Pin each tested commit before release. The rollback source keeps its own producer checks and feature restrictions.

Install each lockfile independently with Node 24 and `npm ci`. Run `npm run test:unit` and use the checked-in Vercel command `node scripts/build-frontend.mjs`. On the reviewed production target it selects Lightsail and delegates to the normal build. Omit generic database bindings, passwords, writer URL, dedicated database URL, relay proof and CA from build inputs. Supply dedicated bindings only at runtime.

Before any traffic change, verify both deployed targets, TLS, writer admission and their separate producer identities. Preserve the current pair, single Lightsail writer, Square intake, replay ownership, nine schedules and Neon fence. Follow the [handover procedure](archive-retrieval.md#release-and-fallback) for either direction.

## Staging handoff

Course and Community use the existing protected staging Lightsail host. The shared frontend staging database move remains deferred. Check the actual deployed revisions and scoped access before running a smoke test. Refer to the [execution tracker](../../API-INTEGRATION-EXECUTION.md#active-staging-work) for active work and the [launch plan](reduced-launch-plan.md) for completed acceptance and pending inputs.

## November 20 Lightsail staging update

The protected learner and owner checks were historical staging observations. Later staging acceptance and isolated Square qualification supersede the old work queue. No temporary identity grant, callback binding or operator session from those checks authorizes a new run.

## Launch capacity scope

The [capacity decision](decisions/2026-11-10-launch-capacity.md) assumes 50–100 registered users and 5–10 concurrent learners. The larger scale exercise remains deferred.

## Retained history

[Earlier qualification records](baselines/) · [Decisions](decisions/) · [Documentation history](archive-retrieval.md#historical-scope-and-evidence) · [Production audit](production-audit-2026-12-15.md)
