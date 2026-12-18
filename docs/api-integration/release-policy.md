# Single-operator release policy

Accepted November 1, 2026 and updated November 20 for staging-first delivery. Dardan is the sole developer and operator. This policy supersedes the external signed source gate, separate external migration executor and October 29 Course bootstrap signing requirement. Earlier evidence remains historical.

For new releases, use the [source publication workflow](../../ops/platform/source-gate.md) from `main` and pin the passing GitHub `main` revision of each repository. Build the frontend from the exact pinned Git revision with a clean checkout. Do not upload a development directory or substitute a branch tip. Retain the original sources and attestations of already deployed versions for rollback.

Feature development uses the existing local and staging test paths. Use the normal CI, deployment and migration output directly. A standalone evidence packet, manually assembled manifest or additional receipt is unnecessary. Keep the previous deployable versions and settings available for rollback.

### CI image checks

See [CI triggers and required checks](ci-scope.md) for the frontend and both APIs. A successful PR run cannot replace the checks for a release revision.

Pull requests and branch pushes run the isolated PostgreSQL 18 writer transfer rehearsal. On pushes to `main` or `staging`, CI compares the previous and new branch tips for scoped image work. Every main push qualifies the frontend migration image to produce the exact revision's PostgreSQL 18 schema summary. On staging, the [image selector](../../scripts/ci-image-inputs.mjs) skips migration dependencies for clearly unrelated changes. Workflow edits require the install so CI can compare build and scan configuration. A mixed change still runs all checks for every affected image.

Migration inputs trigger the frontend image and PostgreSQL fixtures. Shared runtime changes trigger both images. An unavailable comparison or an explicit manual **CI** run selects both images. A manual **CI** run on the exact `main` revision can refresh release evidence. See the [automatic candidate setup](automatic-release-coordination-setup.md) for Phase 1 qualification from successful main push CI.

## Staging: review, release, verify

The [active execution queue](../../API-INTEGRATION-EXECUTION.md#active-staging-work) selects routine protected staging updates. Brief staging downtime is acceptable. Both admission gates stay off. Keep learner access, legacy import, new business schedules and feature activation on hold. Preserve the existing storefront, Lightsail writer and production schedules.

1. **Review the changed components.** Pin their source or image digests, reuse passing required CI, and confirm the staging target and compatible running dependencies. Keep the previous working release available.
2. **Deploy to protected staging.** Use the existing approved staging deployment path and staging-only bindings. Apply required forward SQL through the reviewed migration path before deploying dependent code. Pending frontend SQL on a shared database invokes P2-00. Publishing a candidate is a build action. Dardan's deployment approval defines the live scope.
3. **Check the result.** Check readiness for affected services and smoke-test the changed flow with the protected test account or sandbox provider. Record the deployment, result or blocker in the tracker. Use a compatible rollback or a reviewed forward fix if needed.

Disposable staging may be recreated after its producers are suspended. Tests that create or drop schemas use disposable local databases, never the staging database.

## Production: promote the tested candidate

Use the same procedure with these checks included in the production action:

1. **Staging passed.** Promote the exact staging-tested API, gateway and migration image digests and source revisions. Changed artifacts return through staging. Build the frontend from that source with production configuration and verify the deployment before assigning production domains.
2. **Recovery is available.** Confirm a usable backup/PITR point for affected databases and retain the previous compatible application/configuration release. Review pending SQL and any required maintenance window.
3. **Production is explicit.** Display the production target identities and recovery reference before Dardan starts the production action. This is the production approval; staging approval does not carry over.

Prefer backward-compatible forward migrations. Pause affected writers when a migration or backfill requires it. If a release fails, stop dependent traffic and inspect actual state; use a compatible application rollback or a reviewed forward fix. Destructive/data-loss migrations need a specific reviewed plan. Database restores require reconciliation of subsequent payments/events and are incident recovery, not routine deployment rollback.

## Initial qualification versus routine releases

Initial P1 staging qualification covered real workload OIDC/TLS, host isolation, native scheduling/cancellation, recreation, recovery and compatible rollback for its recorded scope. Those results remain available as evidence. P2 staging certification stays held.

Routine releases reuse passing checks where the behavior and environment are unchanged. Rerun affected CI and targeted tests. Rehearse restoration when the recovery path changes. Separate qualification, evidence packaging and repeated unchanged recovery or load drills are outside the routine staging workflow.

## Automatic safeguards

The tooling displays the release ID, images, host/project and database host/name before apply. It owns exact environment/target checks, artifact/contract verification, native provenance/SBOM/image scans, TLS, complete migration lineage, database advisory locks and the host release/watchdog lock. It uses environment-scoped runtime credentials, keeps migration and application roles separate, and stops on failure. CI tests have no staging/production database access. Application startup, tests, seeds, schema push and ad hoc SQL are prohibited migration paths for staging/production.

Keep the deployable versions and previous configuration accessible through existing tooling and storage. Use the standard CI, deploy and migration history for operations and recovery.

## Setup and maintenance

- All Git-triggered frontend deployments are disabled by the literal `git.deploymentEnabled: false` in `vercel.json`, including feature branches. Reviewed API/CLI deployment and promotion remain explicit release actions. This setting does not cancel builds already running or suspend native schedules. See [Vercel Git configuration](https://vercel.com/docs/project-configuration/git-configuration).
- Keep the current GitHub plan and private API repositories. Use normal authenticated accounts/MFA and branch protection where available. Unavailable protection is recorded; it does not require a subscription upgrade.
- Reuse the existing secret store. The [source publication runbook](../../ops/platform/source-gate.md) documents the single read-only cross-repository credential and its three storage locations. Registry publication uses the workflow's repository-scoped token. Before publication, that token must be able to read private visibility metadata for the existing Course and Community runtime and migration packages. Missing, inaccessible or nonprivate packages stop the candidate before publishing images. Keep deployment and database access scoped to the selected environment and resolve AWS-held values privately at runtime through `asm-exec` references.
- The GitHub App in the automatic candidate setup is for API notifications. Manual publication and the current operator deployment paths remain available. The automatic production workflow uses GitHub's dedicated `release-production` environment for Dardan's single approval. Changed artifacts, targets or migration plans require a fresh review.

### Private API registry migration

The four historical Course and Community runtime and migration package names are public. The candidate preflight reads each exact package and requires private visibility. GitHub does not support making a public package private again. Keep historical digests, attestations and rollback references at their original names. Future API publication requires separately reviewed private package names. [GitHub Packages access and visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)

Seed each new name with a harmless artifact and verify its private visibility before copying any API image. Keep public repository workflows and their automatic tokens out of the private package access grants. GitHub documents that granting a public repository access may allow its forks to read the packages. Use an isolated private publisher for exact trusted main inputs and separately scoped read-only access for the qualified hosts. Verify the publisher's attestation capability, private scan and SBOM custody, and the absence of access from a fork PR before enablement. Bind the new namespace and signer in a reviewed release policy, then qualify all six images and application rollback with historic digest references still verifiable. [GitHub Packages permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages)
- Billing access, spending reports and budget-headroom evidence remain excluded. Affordability guides design; Dardan manages the US$50 monthly target. Monitoring and alerting remain deferred until after the integration plan.

This policy trusts Dardan's authenticated account and reviewed tooling. It provides no independent human review or protection against compromise of that account.

## Implementation boundary

The [current checkpoint](current-state.md) identifies the serving deployment and fallback. Verify the deployed revisions and original migration receipts before operating on staging. Successful component execution does not establish complete staging or production acceptance.

The [initial staging coordinator](operator-staging-qualification.md) joins an already-current frontend database check, API migrations/startup, expiring workload probe, frontend build and domain promotion while retaining maintenance and disabled schedules. Pending frontend SQL still refuses until P2-00 implements real writer/scheduler draining and compatible deployment. P1-09 owns final staging acceptance/admission and eligible producer/maintenance restoration. P6-00 owns the production coordinator/rehearsal; G6/P6-06 remain required before production activation. See the [release brief](briefs/release-coordination.md) and [tracker](../../API-INTEGRATION-EXECUTION.md).

Live scope comes from the current operator instruction. Retired signing prototypes remain disabled. The release coordinators apply to their respective admission, migration and production operations. Unsupported paths continue to refuse safely until their tasks are implemented and verified.
