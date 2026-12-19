# Course and Community execution tracker

**December 15, 2026.** The storefront database cutover is complete. Lightsail is authoritative. Customer sign-in, Academy, paid Course checkout and Community remain disabled in production. Keep the legacy free course and existing Square flows available.

[Production checkpoint](docs/api-integration/current-state.md) · [Scope](API-INTEGRATION-PLAN.md) · [Launch requirements](docs/api-integration/reduced-launch-plan.md) · [Operating references](docs/api-integration/README.md)

## Active staging work

**December 18, 2026.** [Protected staging release p1-50416182576-1](https://github.com/princessdardan/lash-her-frontend/actions/runs/50416182576) passed focused Community checks with frontend `9aa95716`, Course `2e4015d4` and Community `ea2c9c71`. Applied only `0016_course_chat` to an isolated Lightsail copy and retained the prior recovery source. The [protected Vercel deployment](https://lash-her-frontend-staging-94w7bg66c-dardan-demiris-projects.vercel.app) passed workload identity and catalog checks. A private browser run of the same frontend revision on Lightsail verified global reply isolation, course chat, editor posts, comments, private images, enrollment discovery and revocation. The staging media issuer now uses a dedicated Docker bridge. Scheduled renewal passed. The temporary browser and probe routes are closed. Recreate or renew the isolated environment before reuse after December 26 at 00:37 UTC. Public aliases, shared databases and production admission are unchanged.

**December 18, 2026.** Reopen Community for the [course chat, editor posts and global thread changes](docs/api-integration/course-community.md). Course `2e4015d4` and Community `ea2c9c71` require a matching gateway and frontend. Apply Community 0016 only to the isolated staging target with a retained recovery point. The owner confirmed the unused forum can be reset. Keep production admission closed.

Carry forward the protected staging acceptance for G3, Ontario G4, G5, P6-01 and P6-02 and the [isolated Square results](docs/api-integration/reduced-launch-plan.md#isolated-square-sandbox-qualification). Reopen a flow for a specific defect or change. Use the [staging release policy](docs/api-integration/release-policy.md#staging-review-release-verify), confirm the target and binding scope, retain a compatible fallback and record the result of a focused check. Historical grants and deployment approvals have expired or apply only to their recorded operation.

The permanent shared staging database move, P2 certification, P6-03 load and latency suite, P6-04 timed disaster exercise and P6-05 rehearsal remain deferred. Keep launch recovery and integrity checks in scope.

## Phase 6 — launch certification and production rollout

| Work                        | Remaining action                                                                                                                                                                                                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P6-00 · recovery            | Follow the [scheduled handover](docs/api-integration/archive-retrieval.md#backup-and-scheduled-handover). Verify the first natural Lightsail restore and alert delivery before retiring the legacy Neon report. Preserve the eight other schedules, managed Square intake and one replay owner.     |
| P6-00 · next release        | Qualify the Lightsail-compatible forward and fallback pair. Confirm source-specific writer admission and TLS from both callers. Check relay continuity by January 6, 2027. Keep Neon fenced.                                                                                                        |
| P4-08 · commerce            | Confirm the paid offer, CAD price, seller and provincial policy, Québec agreements, Square location, eligible Afterpay and recovery workers. Preserve the signed dispute outcomes and separate recovery controls.                                                                                   |
| G6 / P6-06 · feature launch | Obtain approval for the specific capabilities and production window. Check current content, learner mappings, backup point, pending migrations and rollback. Verify grants, consent, playback, Community access and payment recovery for the enabled paths. Record the actual learner cutover time. |
| POST-01–03 · retirement     | Monitor accepted payments, callbacks and scheduled work. Retain learner compatibility for at least 90 days after the actual Course launch. Review staging dependencies and obtain approval before removing resources. Neon has its own retention decision.                                          |

## Change discipline

Dardan is the sole release operator. Use the [migration policy](docs/api-integration/migration-policy.md) for SQL changes. Record a changed decision, blocker or result here with its source revision or evidence link. Preserve earlier decisions and recovery records. The [historical register](https://github.com/princessdardan/lash-her-frontend/blob/5f969086/API-INTEGRATION-EXECUTION.md) describes earlier phases. The December 15 checkpoint supersedes its deployment instructions.
