# Course and Community launch plan

**Decision · December 7, 2026.** Deliver one launch scope covering Academy, Community and paid recorded courses. Paid checkout serves all ten Canadian provinces in CAD through Square, with card and eligible Course Afterpay. Provider-backed dispute testing is part of delivery. The territories and international sales are outside this release. Production activation is a separate operator action.

The [Academy product design](academy-design.md) defines the first release's learner experience and Manage Academy sections. Verify that they work together before Academy activation.

## What is finished

Carry forward the recorded passes for the Free Mini Course migration (G3), Ontario card purchase through refund and revocation (G4), Community including moderation and account lifecycle (G5), build selection (P6-01) and protected staging acceptance (P6-02). The learning runs covered sign-in, enrollment, playback, progress, graded attempts, owner publication and manual revocation. Close already demonstrated flows. Reopen one only for a named missing launch behavior or a regression caused by the new work. [Accepted staging revision](https://github.com/princessdardan/lash-her-frontend/blob/5f969086/API-INTEGRATION-EXECUTION.md#phase-6--launch-certification-and-production-rollout)

**December 7 checkout handoff.** The ten-province tax table and the Québec agreement are implemented in the checkout code. The order stores the seller, tax components, accepted agreement version and language. The checkout session reported 50 focused local tests passing, including postal mismatches, Square order rounding and partial refunds. For a C$100.10 Québec fixture, the saved taxes were C$5.01 GST and C$9.98 QST. Square responses in those tests were fixtures. The Ontario provider results are recorded below. Production activation remains pending.

**Québec checkout source delivery.** The French buyer journey, sale confirmation, refund confirmation and credit notes landed on staging at `3627e442`. Communications use the saved agreement language and tax amounts, with English preserved for historical orders. The implementation session reported 57 passing focused tests using simulated Square. At handoff the protected staging hostname still served `e506ee9e`. Verify the checkout schema and smoke the changed flow on the integrated operator release. [Source commit](https://github.com/princessdardan/lash-her-frontend/commit/3627e4424eb9b72cbcbeb3a3d7e5a4961afd7f18)

### Isolated Square Sandbox qualification

Completed December 9, 2026.

| Case                | Provider result and Course access                                                                                                                                                                         |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ontario card · WON  | Square confirmed WON on a C$88.06 purchase. Opening the dispute revoked only the purchase grant. The win restored it exactly once. The completed C$88.06 cleanup refund revoked it again.                 |
| Ontario card · LOST | Square confirmed LOST on a separate C$88.06 purchase. Opening the dispute revoked only the purchase grant. It stayed revoked after the loss. The operator reconciled the order without issuing a refund.  |
| Course Afterpay     | Square captured one C$11.30 payment including C$1.30 HST. The signed relay readback verified the tender, and recovery confirmed exactly one active purchase grant. The dispute runs preserved this order. |

Both Ontario buyers accepted the versioned terms before payment. Square opened the first dispute before the second purchase. Payment-linked signed events and Square Disputes API readbacks established both outcomes. In each case, both independent grants stayed active and duplicate and out-of-order signed replays left access unchanged. [Dispute operator record](codex://threads/01a2538c-f1c0-7992-a388-6925ed2379c1)

The Afterpay port merged at `2d339cd2`. Migration `0087_course_afterpay_tender` was applied and verified current in the separate isolated database. The protected Afterpay deployment `dpl_8VAjUdyGzzR9ubVEwn3NZpjqRphC` ran source `c23c90ee`. Its operator closed both writer gates, revoked temporary access, parked the runtime and released the seller and relay. [Afterpay operator record](codex://threads/01a2538c-6387-7493-bef0-a80d8990d478) · [PR #144](https://github.com/princessdardan/lash-her-frontend/pull/144) · [CI remediation](https://github.com/princessdardan/lash-her-frontend/pull/145)

At dispute closeout the operator restored the original four-event subscription, parked both dispute runtimes and recorded zero unsettled operations. The Afterpay operator independently confirmed that the dedicated callback relay was detached and the shared staging alias was unchanged. Production activation remains a separate release step.

**Sandbox credential closeout.** The dispute operator verified that the Afterpay payment was `COMPLETED` before revocation. Square confirmed that it revoked only the exposed OAuth access token for the dedicated Canadian Sandbox seller. After revocation, both the OAuth token-status request and the dedicated CAD location read returned HTTP 401 using that same token. The dedicated callback relay was already detached. The operator reported no changes to payments, refunds, callbacks or shared staging during revocation.

## What still ships

| Deliverable               | Finish line                                                                                                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Canadian Course checkout  | A signed-in buyer can quote and pay for one published paid course using their billing province. The tax table drives the quote, Square order, receipt and refund. Québec has the applicable French checkout and written agreement. |
| Course Afterpay           | Bind the approved production Square location and enable eligible Course Afterpay in the authorized release window.                                                                                                                 |
| Production infrastructure | The storefront database cutover is complete. Verify ongoing restore, caller TLS, worker health and rollback before feature activation.                                                                                             |
| Release and retirement    | Sync final course content, preserve existing learner URLs and data, activate the approved production flows and their workers in an authorized window. Retire staging after production is stable and independent of it.             |

**Removed from the launch gate.** The permanent shared staging frontend database move, separate Phase 2 certification, full mixed-load suite, latency percentile targets, timed disaster-recovery exercise, separate operator rehearsal and repeated evidence packs. Reuse the completed Sandbox cases and untimed restore. Run normal release CI and a focused check of changed production paths. Preserve the ability to stop new sales while reconciling accepted payments. The 90-day legacy course compatibility period starts at actual production course cutover. Neon has its own database rollback and retention period.

## Provincial tax inputs

Use the existing versioned Course sales policy and tax component snapshots. Markets are approved in scope. Store the rates separately from the seller's tax registrations and the treatment of the course being sold. Apply only the provincial components collectible on that offering. The physical-product checkout has its own tax policy.

| Billing province               | GST or HST on a federally taxable course | Separate general provincial rate where applicable |
| ------------------------------ | ---------------------------------------- | ------------------------------------------------- |
| Alberta (AB)                   | 5% GST                                   | None                                              |
| British Columbia (BC)          | 5% GST                                   | 7% PST                                            |
| Manitoba (MB)                  | 5% GST                                   | 7% RST                                            |
| New Brunswick (NB)             | 15% HST                                  | None                                              |
| Newfoundland and Labrador (NL) | 15% HST                                  | None                                              |
| Nova Scotia (NS)               | 14% HST                                  | None                                              |
| Ontario (ON)                   | 13% HST                                  | None                                              |
| Prince Edward Island (PE)      | 15% HST                                  | None                                              |
| Québec (QC)                    | 5% GST                                   | 9.975% QST                                        |
| Saskatchewan (SK)              | 5% GST                                   | 6% PST                                            |

Use the [ten-province policy template](course-ca-provinces-v1.template.json) as the server-only `COURSE_SALES_POLICY`. The template applies the listed domestic rates to the recorded-course classification. Registration numbers can be supplied separately in deployment configuration for document snapshots. The policy supports an explicit `product_exempt`, `zero_rated` or `not_collectible` treatment where it applies. Manitoba’s guidance, for example, exempts certain recordings supplied exclusively to participants in instructional programs. Preserve the amounts charged for subsequent refunds. [CRA rate table](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate.html) · [Manitoba Finance bulletin](https://www.gov.mb.ca/finance/taxation/pubs/bulletins/064.pdf)

Square Online automatically generates taxes from its domestic enrolment settings. The custom Course checkout sends explicit components from its accepted quote to the Orders API. Catalog tax automation in Orders API is a separate mechanism and can add taxes on top of explicit components. [Square Orders API tax settings](https://developer.squareup.com/docs/orders-api/apply-taxes-and-discounts/auto-apply-taxes)

The seller’s international rate is 0%. To enable an international market in a later release, configure `international.countries`, `international.classifications`, and `international.disclosure`. The launch template has no international destinations. The effective timestamp remains a deployment setting. Ontario-only policies remain valid.

### Québec agreement comparison

The French agreement translates the existing recorded-course agreement. EduQuébec likewise explains when access starts and how to get help, with a six-month access period. EFPHQ explains payment, email confirmation, and cancellation conditions in its enrolment terms. The translation preserves Lash Her’s one-time CAD payment, access without expiry, withdrawal terms, and consumer rights. The written confirmation includes the buyer’s billing details and the terms version. [EduQuébec terms](https://formations.eduquebec.ca/terms) · [EFPHQ enrolment terms](https://efphq.com/wp-content/uploads/2022/06/Conditions-generales.pdf) · [Office de la protection du consommateur](https://www.opc.gouv.qc.ca/commercant/pratique-commerce/contrats-distance/contenu/)

## Production activation

Use the [current deployment and rollback record](current-state.md) and [release policy](release-policy.md). Confirm the paid offer, CAD price, seller settings, activation date, tax and agreement versions, production Square binding and recovery workers. Obtain approval for the exact production window and capabilities. A live charge requires separate approval.

Preserve callback intake, reconcile accepted payments, verify the current backup and rollback pair, and apply only reviewed pending migrations. Sync final course content and preserve learner URLs, grants, consent and financial history. Verify enabled flows and record the actual Course launch time.

Retire staging only after checking shared dependencies, providers, outstanding payments, callbacks, jobs and storage. Obtain approval for the exact resources. Follow the separate [Neon retention decision](archive-retrieval.md#backup-and-scheduled-handover).
