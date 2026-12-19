# Single-operator release policy

Accepted November 1, 2026 and updated November 20 for staging-first delivery. Dardan is the sole developer and operator. This policy supersedes the external signed source gate, separate external migration executor and October 29 Course bootstrap signing requirement. Earlier evidence remains historical.

Fresh candidate publication is on hold pending the private registry migration below. Do not dispatch the historical `Platform artifact candidate` workflow from the current `main`. It predates the private-package guard and can push API images to public packages. Once a reviewed private publication route is qualified, use its [source gate](../../ops/platform/source-gate.md) to pin the passing GitHub `main` revision of each repository. Build the frontend from the exact pinned Git revision in a clean checkout. Retain the original sources and attestations of already deployed versions for rollback.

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
- Reuse the existing secret store. The [source publication runbook](../../ops/platform/source-gate.md) documents the read-only cross-repository source credential and its storage locations. Future registry metadata checks and publishing must use the authorized private publisher identity. Keep deployment and database access scoped to the selected environment and resolve AWS-held values privately at runtime through `asm-exec` references.
- The GitHub App in the automatic candidate setup is for API notifications. Keep the current operator paths for previously qualified releases. The automatic production workflow uses GitHub's dedicated `release-production` environment for Dardan's single approval. Changed artifacts, targets or migration plans require a fresh review.
- Billing access, spending reports and budget-headroom evidence remain excluded. Affordability guides design. Dardan manages the US$50 monthly target. Monitoring and alerting remain deferred until after the integration plan.

### Private API registry migration

The four historical Course and Community runtime and migration package names are public. The proposed candidate guard reads each exact package and blocks all four. GitHub does not support making a public package private again. Keep historical digests, attestations and rollback references at their original names. Future API publication requires separately reviewed private package names. [GitHub Packages access and visibility](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)

The draft private API workflows seed new names with a scratch marker in each owning private repository. The seed runs only on `refs/heads/codex/phase5-private-seed` under Dardan's initial manual dispatch. It uses that job's `GITHUB_TOKEN` to verify exact private visibility and authenticated digest retrieval, then checks anonymous access through the registry and a fresh Docker configuration. The production image path requires a successful, reviewed seed SHA and run ID, new verification of private package access and seed provenance, the exact signed and reviewed main revision, and successful native scans plus the packaged PostgreSQL 18 migration rehearsal. Its publisher uses job-scoped package credentials in the trusted main job. PR and staging container checks have read-only contents permissions and no package or signing capabilities. Leave `PRIVATE_PLATFORM_IMAGES_ENABLED` unset until full qualification.

The signer uses GitHub's private Sigstore service and stores each signed bundle as one bounded raw OCI blob in the owning private package. The Actions run retains the origin identity without relying on Actions artifact storage. Consumers resolve the bundle tag to an immutable digest before retrieval, verify the bundle and image subject, then recheck the tag against that digest. Both private repositories passed the hosted marker, bundle signing, authenticated digest retrieval and anonymous denial checks. Verification binds the full repository, workflow, ref, source SHA, run, attempt and image index digest. Record the verified bundle digests with durable release evidence. Unavailable seed evidence blocks publisher admission until marker qualification is refreshed. Keep public repositories, forks and their workflow tokens out of the private package access grants. [GitHub Packages permissions](https://docs.github.com/en/packages/learn-github-packages/about-permissions-for-github-packages) · [GitHub signing toolkit](https://github.com/actions/toolkit/blob/main/packages/attest/README.md)

GitHub currently reports no protected main branch on either private API repository. The draft publisher applies a release-time gate on this plan. Dardan selects GitHub's **Create a merge commit** after reviewing the PR. Publication requires a GitHub-verified, GitHub-signed commit for that merged PR, Dardan's numeric account as both merger and push actor, the actual previous main SHA as first parent, and the tested PR head as second parent. The exact first-attempt push and its active CI must be canonical. The latest PR CI for the exact head must have passed before the merge. A skipped PR container job is allowed only when the complete PR file list supports the existing scope rule. The signed merged revision always passes full main container qualification before publication.

The publisher rechecks current main and the signed merge authority immediately before each private image push. The separate signer requires the original publication step to have succeeded, and checks authority before signing and storing each bundle. Direct pushes, stale or duplicate push runs, forced pushes, reruns, alternate merge methods and missing evidence fail closed. The application publisher remains disabled pending independent qualification. This gate operates inside the reviewed workflow and does not enforce branch protection or prevent a repository administrator from changing workflow source or settings.

The offline validator in `scripts/release-qualification/private-image-evidence.mjs` accepts only manifest version 4 with image evidence version 2 and profile `private-api-v1`. Gateway and frontend migration retain their canonical frontend names. Each API image uses its exact private namespace and the first-attempt CI run from its owning API repository. Verification requires source-bound contract and Compose bytes, OCI index digests, runtime scan receipts, SBOM and builder evidence, and local Sigstore bundles from the exact workflow, source and invocation. Provide separately reviewed public and private-only trust roots. Existing release consumers refuse this profile.

The offline mixed-namespace rollback check verifies the signed historical predecessor with its original public references, then verifies the signed compatibility proof bound to both manifest digests. It uses the existing owned recovery checks and also requires the exact stopped container identities to match the running set in each round. Historical two-subject attestations require the original signed media pair. The offline check accepts the same gateway digest for both sides when the API runtime digests differ.

The draft [private qualification runbook](private-release-qualification.md) describes the frontend-only producer, private proof and credential-free OCI delivery. Completing the migration requires an installed private qualification workflow, scoped package reads, a signed compatibility proof and an isolated staging rehearsal. The historical public workflow stays blocked for new API publication.

### Native libc runtime scope

The runtime recipes retain the pinned Debian package and its package metadata. They remove the optional CP1255 and CP1258 conversion modules from the running filesystem. The final nonroot image must independently match the reviewed probe executable, lack imported locale data and loader overrides, reject both legacy encodings in both directions, and pass ordinary UTF-8 and CP1252 conversions. Keep runtime deployments free of custom locale or dynamic loader overrides and mounts that add converter or locale data. [Debian advisory](https://security-tracker.debian.org/tracker/CVE-2026-146838)

The raw finding and installed package version remain in scan evidence. The verifier permits a digest- and package-bound OpenVEX statement for CVE-2026-146838 only after the observed runtime passes that check. It requires a matching scanner modification of the raw finding. Every unrelated unresolved HIGH or CRITICAL finding still stops qualification. Debian's distro package remains listed as vulnerable.

This policy trusts Dardan's authenticated account and reviewed tooling. It provides no independent human review or protection against compromise of that account.

## Implementation boundary

The [current checkpoint](current-state.md) identifies the serving deployment and fallback. Verify the deployed revisions and original migration receipts before operating on staging. Successful component execution does not establish complete staging or production acceptance.

The [initial staging coordinator](operator-staging-qualification.md) joins an already-current frontend database check, API migrations/startup, expiring workload probe, frontend build and domain promotion while retaining maintenance and disabled schedules. Pending frontend SQL still refuses until P2-00 implements real writer/scheduler draining and compatible deployment. P1-09 owns final staging acceptance/admission and eligible producer/maintenance restoration. P6-00 owns the production coordinator/rehearsal; G6/P6-06 remain required before production activation. See the [release brief](briefs/release-coordination.md) and [tracker](../../API-INTEGRATION-EXECUTION.md).

Live scope comes from the current operator instruction. Retired signing prototypes remain disabled. The release coordinators apply to their respective admission, migration and production operations. Unsupported paths continue to refuse safely until their tasks are implemented and verified.
## Shared patched Node runtime

All four native build recipes use the same public Node inputs. CI can import a shared `linux/amd64` Node stage by immutable digest. The signed receipt binds the normalized stage recipe, pinned compiler and runtime bases, lock and every patch byte to the packaged Node executable and OCI descriptor. Each consuming build still verifies the executable against its own Node reference and runs its existing libc, zlib, package, SBOM, scan and provenance checks. The historical six-image operator workflow and the standalone private qualification runner retain their existing isolated reference paths.

Rollout requires a separately reviewed producer and public trust-key commit. On a trusted builder using a reviewed frontend checkout, run `node scripts/release-qualification/seal-shared-node.mjs <ed25519-private-key-file> <new-pin-file> <new-oci-directory>`. The tool builds only the reviewed public stage in a fresh local Buildx builder, checks its OCI descriptor chain and installed payload, and signs that result. It has no signing mode for a supplied layout. Keep the private key in the operator's signing custody outside the repositories and build context.

Publish the exact OCI layout to `ghcr.io/princessdardan/lash-her-patched-node-runtime` only after review. Confirm the advertised digest matches the receipt and that the package is publicly readable without registry credentials. Review the canonical Ed25519 SPKI public key as `shared-node-authority.pub` independently of the generated `shared-node.pin.json`. Track both files alongside the runtime inputs in each repository. Missing pins, signed input mismatches, unsupported architectures and unavailable immutable references use the source build. A malformed pin or invalid signature fails the job.

The initial pin selects Node 24.22.3 for `linux/amd64` at `sha256:7f8af4a60245d295170f992381d5ab6043e7118601b42110ada899cb13733d57`. The reviewed producer ran from frontend revision `097c97cbe8266373b0397d6e6489cc0994de49ed`. The Ed25519 SPKI SHA-256 fingerprint is `a7d53ad02f2a37e2dd1ebfa51f1a2078c0edf95ce49a1a6b88c95a7316e9a36a`. The signed pin records the exact recipe and Node executable digests.

The read-only draft verification workflow runs on standard GitHub-hosted Linux amd64 runners when the reviewed rollout draft changes the trust key or pin. It invokes the normal CI selector with an empty Docker credential configuration, requires the exact signed context, and uses Buildx to extract and verify the binary and receipt through that context. The frontend job covers both recipes. The regular API CI container jobs also require the signed context on the owner rollout drafts and retain their existing image, scan and provenance checks.

Private API pull requests may cache cold builds under their own GitHub merge ref. Canonical-main builds cannot read pull request caches. Both revisions still run the checks required by the signed publication policy. Automatic coordinator workflows subscribe to main CI completions. Frontend build and browser jobs also skip changes in the explicit documentation-only set on staging pushes. Main and manual runs always execute those jobs. Unknown source ranges take the full path.
