# Course and Community integration

Start with the [current checkpoint](current-state.md) for production and rollback, and the [execution tracker](../../API-INTEGRATION-EXECUTION.md) for open work. December 15 completed the storefront database cutover. Public Course and Community activation remains separate.

Use the [Academy product design](academy-design.md) for the agreed learner and owner experience at `/academy`.

## Operating references

| Work                    | References                                                                                                                                                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Production and recovery | [Audit](production-audit-2026-12-15.md), [backup and Neon handover](archive-retrieval.md#backup-and-scheduled-handover), [next build pair](archive-retrieval.md#release-and-fallback), [backup operations](archive-retrieval.md#backup-and-scheduled-handover) |
| Releases                | [Release policy](release-policy.md), [environment map](p1-environments.md), [source gate](../../ops/platform/source-gate.md), [platform tooling](../../ops/platform/README.md), [scheduled jobs](../scheduled-jobs-runbook.md)                                 |
| Database changes        | [Migration policy](migration-policy.md), [operator migrations](operator-migrations.md), [frontend migrations](operator-frontend-migrations.md)                                                                                                                 |
| Features                | [Academy product design](academy-design.md), [scope](../../API-INTEGRATION-PLAN.md), [Community integration](course-community.md), [launch requirements](reduced-launch-plan.md), [contracts](../../contracts/api-integration/v1/README.md), [task briefs](briefs/README.md) |
| Historical records      | [Decisions](decisions/), [baselines](baselines/), [original snapshots](archive-retrieval.md#historical-scope-and-evidence), [archive retrieval](archive-retrieval.md)                                                                                          |

Older release packets describe their own deployment and time window. Do not replay a completed migration, switch, role handoff or approval. Confirm the current topology and writer before operating on a shared target.

See the [automatic candidate setup](automatic-release-coordination-setup.md) for GitHub settings and activation order, [ephemeral staging](ephemeral-staging.md) for the temporary environment, and [staging acceptance](staging-acceptance.md) for the protected browser checks and production review request.

See [automatic production deployment](automatic-production-deployment.md) for the disabled production coordinator and its successor-host activation dependencies.

## Change and handoff discipline

Keep the execution tracker in the frontend and the product scope synchronized across the three repositories. The local LaunchAgent runs the [sync script](../../scripts/sync-api-integration-docs.py) each minute. Its state, log and pending conflicts live under `~/Library/Application Support/Lash Her API Docs/`. Preserve unresolved edits until they are reconciled. For a new workspace, initialize the script with the frontend plan and tracker in place and a dedicated state directory.
