# Course and Community launch plan

**Decision · December 7, 2026.** Deliver one launch scope covering Academy, Community and paid recorded courses. Paid checkout serves all ten Canadian provinces in CAD through Square, with card and eligible Course Afterpay. Provider-backed dispute testing is part of delivery. The territories and international sales are outside this release. Production activation is a separate operator action.

## What is finished

Carry forward the recorded passes for the Free Mini Course migration (G3), Ontario card purchase through refund and revocation (G4), Community including moderation and account lifecycle (G5), build selection (P6-01) and protected staging acceptance (P6-02). The learning runs covered sign-in, enrollment, playback, progress, graded attempts, owner publication and manual revocation. Close already demonstrated flows. Reopen one only for a named missing launch behavior or a regression caused by the new work. [Accepted staging revision](https://github.com/princessdardan/lash-her-frontend/blob/5f969086/API-INTEGRATION-EXECUTION.md#phase-6--launch-certification-and-production-rollout)

**December 7 checkout handoff.** The ten-province tax table and the Québec agreement are implemented in the checkout code. The order stores the seller, tax components, accepted agreement version and language. The checkout session reported 50 focused local tests passing, including postal mismatches, Square order rounding and partial refunds. For a C$100.10 Québec fixture, the saved taxes were C$5.01 GST and C$9.98 QST. Square responses in those tests were fixtures. Deployment and live provider acceptance remain pending.

## What still ships

| Deliverable | Finish line |
| --- | --- |
| Canadian Course checkout | A signed-in buyer can quote and pay for one published paid course using their billing province. The tax table drives the quote, Square order, receipt and refund. Québec has the applicable French checkout and written agreement. |
| Course Afterpay | Eligible buyers can complete a single Afterpay purchase through the configured Square location. Square checks availability and the server enforces the final CAD total. Card remains available. Capture, grant, refund and revocation recognize the actual tender. |
| Provider-backed disputes | One Square Sandbox win and one loss exercise signed events through the real handler. Verify purchase-specific revocation, eligible regrant and duplicate handling. |
| Production infrastructure | Production Course, Community and frontend private PostgreSQL databases on Lightsail, working service connections, pending migrations, encrypted off-host backups, one demonstrated restore of launch data, and a usable cutover and rollback procedure. |
| Release and retirement | Sync final course content, preserve existing learner URLs and data, activate the approved production flows and their workers in an authorized window. Retire staging after production is stable and independent of it. |

**Removed from the launch gate.** The permanent shared staging frontend database move, separate Phase 2 certification, full mixed-load suite, latency percentile targets, timed disaster-recovery exercise, separate operator rehearsal and repeated evidence packs. Existing normal CI, a focused check for a changed flow, the two Sandbox dispute outcomes, and one untimed restore remain. Preserve the ability to stop new sales while reconciling accepted payments. The 90-day legacy course compatibility period starts at actual production course cutover. Neon has its own database rollback and retention period.

## Provincial tax inputs

Use the existing versioned Course sales policy and tax component snapshots. Markets are approved in scope. Store the rates separately from the seller's tax registrations and the treatment of the course being sold. Apply only the provincial components collectible on that offering. The physical-product checkout has its own tax policy.

| Billing province | GST or HST on a federally taxable course | Separate general provincial rate where applicable |
| --- | --- | --- |
| Alberta (AB) | 5% GST | None |
| British Columbia (BC) | 5% GST | 7% PST |
| Manitoba (MB) | 5% GST | 7% RST |
| New Brunswick (NB) | 15% HST | None |
| Newfoundland and Labrador (NL) | 15% HST | None |
| Nova Scotia (NS) | 14% HST | None |
| Ontario (ON) | 13% HST | None |
| Prince Edward Island (PE) | 15% HST | None |
| Québec (QC) | 5% GST | 9.975% QST |
| Saskatchewan (SK) | 5% GST | 6% PST |

Use the [ten-province policy template](course-ca-provinces-v1.template.json) as the server-only `COURSE_SALES_POLICY`. The template applies the listed domestic rates to the recorded-course classification. Registration numbers can be supplied separately in deployment configuration for document snapshots. The policy supports an explicit `product_exempt`, `zero_rated` or `not_collectible` treatment where it applies. Manitoba’s guidance, for example, exempts certain recordings supplied exclusively to participants in instructional programs. Preserve the amounts charged for subsequent refunds. [CRA rate table](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate.html) · [Manitoba Finance bulletin](https://www.gov.mb.ca/finance/taxation/pubs/bulletins/064.pdf)

Square Online automatically generates taxes from its domestic enrolment settings. The custom Course checkout sends explicit components from its accepted quote to the Orders API. Catalog tax automation in Orders API is a separate mechanism and can add taxes on top of explicit components. [Square Orders API tax settings](https://developer.squareup.com/docs/orders-api/apply-taxes-and-discounts/auto-apply-taxes)

The seller’s international rate is 0%. To enable an international market in a later release, configure `international.countries`, `international.classifications`, and `international.disclosure`. The launch template has no international destinations. The effective timestamp remains a deployment setting. Ontario-only policies remain valid.

### Québec agreement comparison

The French agreement translates the existing recorded-course agreement. EduQuébec likewise explains when access starts and how to get help, with a six-month access period. EFPHQ explains payment, email confirmation, and cancellation conditions in its enrolment terms. The translation preserves Lash Her’s one-time CAD payment, access without expiry, withdrawal terms, and consumer rights. The written confirmation includes the buyer’s billing details and the terms version. [EduQuébec terms](https://formations.eduquebec.ca/terms) · [EFPHQ enrolment terms](https://efphq.com/wp-content/uploads/2022/06/Conditions-generales.pdf) · [Office de la protection du consommateur](https://www.opc.gouv.qc.ca/commercant/pratique-commerce/contrats-distance/contenu/)

## Remaining execution prompts

Run these in order on the current frontend staging source. Use GPT-6.2 Sol for each chat. Prompt 3 can run against the existing Ontario card path while the earlier changes are being integrated. Reuse existing CI and the accepted learner, Community and restore results.

### 1. Finish the French buyer journey · medium

```text
Continue the Québec checkout from staging. The ten-province policy, postal checks, saved tax components, fr-CA agreement, acceptance control and written terms are implemented. Localize the remaining billing labels and validation, payment and order status, sale confirmation and refund or credit-note text. Use the saved language for later delivery and preserve historical English orders. Keep Square tender disclosures accurate in both languages. Exercise one changed Québec purchase-to-refund presentation flow. Deliver the change to staging.
```

**Your input:** Only unresolved business wording or provincial treatment exceptions. The ten launch markets are already selected.

### 2. Integrate the existing Afterpay implementation · high

```text
Port the completed Course Afterpay work from the main frontend workspace onto current staging. Preserve the existing card path, Québec agreement, order itemization, dispute handling and receipt recovery. The local tender migration is numbered 0084 and staging already uses 0084 for disputes. Generate the next migration from the staging journal and keep historical card orders compatible. Carry the saved tender through capture, authoritative reads, refunds, recovery and receipt delivery. Retain the server-only COURSE_AFTERPAY_ENABLED switch and final CAD amount checks. Integrate the existing eligible purchase, amount rejection, tender mismatch and refund replay tests. Run one focused provider smoke with the dedicated Sandbox binding if available. Record actual provider coverage separately from fixture coverage. Deliver the integrated change to staging.
```

**Your input:** Restore access to the dedicated Sandbox binding if unavailable. Supply any seller-specific Square conditions already communicated to Lash Her. Production activation remains a release-window decision.

### 3. Complete two Square Sandbox disputes · medium

```text
Use the dedicated Canadian Square Sandbox seller, an isolated Course order for each case and the existing signed dispute handler. Verify the app can read disputes, submit evidence and receive dispute.created and dispute.state.updated. Exercise one won and one lost dispute on the existing card path. Check purchase-only revocation, one eligible regrant after a win, continued revocation after a loss, independent access and replay. Close out the two orders and temporary callback. If access is still insufficient, identify the exact missing scope once and continue with release preparation. Skip latency sampling.
```

**Your input:** If the previous permission gap persists, authorize the Sandbox seller's dispute read and evidence submission permissions and access to its signed subscription. [Square Sandbox procedure](https://developer.squareup.com/docs/disputes-api/sandbox-testing)

### 4. Finish the production database release bundle · high

```text
Continue P6-00 from the production database handoff in the main frontend workspace under docs/api-integration/lightsail-postgres-coordination/p600-production-database-release.md. Use the checked-in private network and backup assets, forward/fallback source patches and December 7 frontend restore receipt. Port the held cutover coordinator, copy tool and migration hooks to the current staging runner without removing its existing staging safeguards. Integrate the release with the actual checkout migration chain, including the new tender migration. The restore proved the 82-entry applied prefix and the seven pending migrations at the time. Compare that applied prefix and review the new pending list separately, so the old receipt cannot authorize extra SQL.

Prepare the exact protected forward and rollback builds, current host/disk readback, independent durable Square intake and the executable release and rollback steps. Reuse the 4,736-row restore. No production apply is authorized by this prompt. Report the exact actions for the approved window.
```

**Your input:** Renew the AWS session for the read-only host and disk check if still expired. Review any additional infrastructure spend only if a required resource is missing. [Restore receipt](evidence/2026-12-07-p600-launch-restore.json)

### 5. Launch in the approved production window · high

```text
Assemble the integrated release and present the exact production targets, release builds, capabilities, current backup and rollback point. Confirm the published paid offer and price, configured provincial policy and agreements, matching Square binding, dispute results and running recovery workers. Use one authorized production window. Preserve callback intake, fence and drain source writers, sync final course content and business data, apply reviewed migrations and verify TLS from the actual callers. Take a data-bearing off-host base backup and WAL checkpoint, reconcile callbacks and payments, then switch traffic and enable the approved flows. Preserve learner URLs, grants, consent and financial history. Run a focused smoke of the changed paths, record the cutover time, and keep Lightsail authoritative after it accepts writes.
```

**Your input:** Confirm the offer, CAD price, activation date and any missing seller configuration. Explicitly approve the production window and capabilities. A real charge needs separate approval if selected for the smoke.

### 6. Retire staging · low

```text
Once production is stable, confirm it has independent bindings and working backups. Inventory staging-only deployments, Lightsail resources, provider callbacks, jobs and storage. Reconcile outstanding test payments or callbacks. Present the exact deletion list and shared resources to retain. After approval, remove the named staging resources and check production routing. Preserve learner compatibility for 90 days from actual course cutover. Retire Neon separately after its rollback window and dependency check.
```

**Your input:** Approve the exact staging deletion list. Neon retirement requires its own retention decision.
