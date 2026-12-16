# Historical Ontario Course commerce preflight

The November scope below predates the [December launch decision](reduced-launch-plan.md). Use the ten-province policy and eligible Afterpay scope for release planning. Retain the original binding checks and approval evidence as dated observations.

**Opened November 22, 2026.** Dardan owns the launch payment-method decision and TAX-01 through TAX-06 approvals. FE and Ops verify the production binding and behavior against those approvals. The [execution tracker](../../API-INTEGRATION-EXECUTION.md#active-staging-work) owns status and records the November 21–22 production readbacks. P4-07 owns isolated Square Sandbox certification. Production sales require the separate P6-06 release decision.

## Payment scope

**November 23, 2026. Dardan approved card-only checkout for the first paid Course release and deferred Afterpay.** P4-07 closed for held staging, with provider-backed disputes and latency verification deferred. P4-08 verifies the protected Ontario build, migration receipt, Square permissions and integration behavior. The owner deferred GST/HST registration verification to a separate follow-up. Production checkout remains held pending P6-06. [P4-07 closeout](archive-retrieval.md#historical-scope-and-evidence)

**November 23 production binding readback.** The public Square SDK configuration reported production application `sq0idp-GyGJYjACk5Z0l8_ocez9NQ`, location `LQQ03QFFGB0BC`, and `en-CA`. The signed-in Square Developer Console showed the Lash Her application's main location with that same ID. Square token introspection and Retrieve Location, using the existing local production credential, both returned HTTP 200. The credential's application matched the public application, and its merchant matched the owner of the same location. Square reported country `CA`, currency `CAD`, `ACTIVE` status and `CREDIT_CARD_PROCESSING`. This verifies the intended public binding and provider location. The future production Course candidate still needs a readback of its own deployment binding and approved policy digest. [Live checkout configuration](https://lashher.com/api/checkout/square/config) · [Square token introspection](https://developer.squareup.com/reference/square/oauth-api/retrieve-token-status) · [Square Retrieve Location](https://developer.squareup.com/reference/square/locations-api/retrieve-location)

The live Square account showed Afterpay Active for Online, and the public Square SDK configuration reported production, a populated application and location, and `en-CA`. The Course checkout probe returned HTTP 404. Square documents a Canadian range of C$1–C$2,000 and says individual seller limits apply to the checkout amount. Sandbox skips eligibility checks. [Square payment limits](https://developer.squareup.com/docs/payment-minimums) · [Web Payments SDK](https://developer.squareup.com/docs/web-payments/add-afterpay)

The November 23 preflight exercised the card-only scope. The reduced launch plan includes Course Afterpay. The current checkout verifies Square's reported tender before capture and during recovery. Activation uses the server-side `COURSE_AFTERPAY_ENABLED` switch and the matching production Square binding. [Reduced launch plan](reduced-launch-plan.md) · [Payment flow](../../src/lib/course-purchases/checkout.ts) · [Ledger](../../src/lib/course-purchases/store.ts)

## Tax and disclosure approvals

Use the [TAX-01 through TAX-06 decision table](p4-08-tax-approval-package.md) for the owner-approved inputs and production enforcement checks.

The [prerequisite register](external-prerequisites.md#business-decisions-required-before-paid-course-sales) defines the decisions. Record the approver, policy version, effective date, supported offering and market scope. Use the rates, treatment, buyer-evidence rules and receipt fields in the owner-approved policy to verify candidate behavior.

| Input  | Approval needed                                                                                                                                                                                                                                                                                                                                                                         | Candidate mapping and verification                                                                                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TAX-01 | The business manages registrations, adviser determinations and filings. Registration verification is a separate follow-up. [Owner decision](p4-08-tax-approval-package.md#tax-01-owner-decision-and-engineering-scope)                                                                                                                                                                  | Use a synthetic registration in isolated functionality checks and verify the intended Square location.                                                                                                |
| TAX-02 | Confirmed November 23. All courses are self-paced and sold as taxable digital products at the applicable destination rate.                                                                                                                                                                                                                                                              | Map the shared treatment to the internal `taxClassification`. Verify that each allowed market applies the correct rate to all paid Course offers.                                                     |
| TAX-03 | **Ontario-first launch approved.** Apply 13% HST from the first authorized paid Ontario sale. Québec is deferred. [Launch decisions](p4-08-tax-approval-package.md#approved-first-launch-decisions)                                                                                                                                                                                     | Bind and qualify Ontario. Verify denial for Québec, other unlisted destinations and an unmapped product key.                                                                                          |
| TAX-04 | Confirmed. Show tax-exclusive CAD prices and round exact GST and QST components independently.                                                                                                                                                                                                                                                                                          | The component policy calculates each tax from the original subtotal. Verify the quote, payment, receipt and cumulative refunds against approved fixtures.                                             |
| TAX-05 | **E1 approved.** Use billing and postal-region checks, allow correction before payment, and block unresolved cases.                                                                                                                                                                                                                                                                     | Verify Ontario postal consistency and correction behavior.                                                                                                                                            |
| TAX-06 | **G1, T1 and R1 approved.** Full paid-course refunds revoke the purchase grant. Require checkbox acceptance and send one email for any confirmed refund, with a credit note where required. Nataliea handles permanent withdrawal manually. [Terms details](p4-08-tax-06-purchase-terms-draft.md#details-still-needed) · [Refund document draft](p4-08-tax-06-refund-document-draft.md) | Qualify that a full refund revokes only the purchase grant. Verify the accepted terms and delivery of the sale receipt, refund confirmation and any required credit note against the approved policy. |

[Policy parser and tax calculation](../../src/lib/course-purchases/tax.ts) · [Quote and policy snapshot](../../src/lib/course-purchases/checkout.ts) · [Checkout display](../../src/components/courses/course-purchase-form.tsx) · [Receipt delivery](../../src/lib/course-purchases/recovery.ts)

### Versioned policy and receipt preparation

`COURSE_SALES_POLICY` format 2 binds the approved business `version` and UTC `effectiveAt` to one Square environment, application and location. Runtime verifies the binding before serving new Course quotes and stores the resolved policy digest on each quote. An edit to the policy or offer requires a fresh quote. Publish only the currently approved version. Keep previous approved configurations and evidence in the restricted release record. The initial format covers Canadian provinces and territories under the confirmed billing-evidence model. For Ontario, use one HST component with `ratePartsPerMillion: 130000`, the applicable seller registration field, and an `effectiveAt` at or before authorized checkout activation. [CRA rates](https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses/charge-collect-which-rate/calculator.html)

The P4-08 qualification checkout based on `192636de` accepts Ontario in a production rate-table policy. Québec stays closed for the first release. Production Ontario markets require a `terms` object with the approved `version` and full plain-text `text`. The quote snapshots that agreement, and the charge reservation records the accepted version's timestamp before contacting Square. The sale receipt includes the accepted agreement. Set `seller.phone` to the confirmed business number **(416)-580-3068** when binding the approved production policy. Verify that checkout and the sale receipt display it. The candidate requires the number for covered Ontario quotes over C$50. [Ontario Regulation 17/05, sections 31–32](https://www.ontario.ca/laws/regulation/r05017) · [Québec pre-purchase disclosures](https://www.opc.gouv.qc.ca/commercant/pratique-commerce/contrats-distance/renseignement-avant-contrat/)

The following shape is an illustrative Sandbox fixture. `ratePartsPerMillion` is an integer, with `50000` representing 5% and `99750` representing 9.975%. A positive rate includes the applicable registration number. A zero rate requires a supported `zeroReason`. Use the Course API's actual shared `taxClassification` key in the reviewed policy. [Revenu Québec calculation rules](https://www.revenuquebec.ca/en/businesses/consumption-taxes/gsthst-and-qst/collecting-gst-and-qst/calculating-the-taxes/) · [Canada Post postal regions](https://www.canadapost-postescanada.ca/cpc/en/support/articles/addressing-guidelines/postal-codes.page)

```json
{
  "formatVersion": 2,
  "version": "synthetic-p408-v1",
  "effectiveAt": "2026-11-23T00:00:00Z",
  "square": {
    "environment": "sandbox",
    "applicationId": "sandbox-fixture-app",
    "locationId": "fixture-location"
  },
  "seller": {
    "name": "Fixture seller",
    "address": "100 Test Street",
    "email": "seller@example.test",
    "phone": "(416)-555-0100"
  },
  "markets": [
    {
      "country": "CA",
      "region": "QC",
      "behavior": "exclusive",
      "disclosure": "Synthetic fixture disclosure.",
      "terms": {
        "version": "synthetic-terms-v1",
        "text": "Synthetic fixture agreement."
      },
      "classifications": {
        "fixture-course": {
          "taxCode": "qc-course",
          "components": [
            {
              "taxCode": "gst",
              "label": "GST",
              "ratePartsPerMillion": 50000,
              "registrationNumber": "fixture-gst"
            },
            {
              "taxCode": "qst",
              "label": "QST",
              "ratePartsPerMillion": 99750,
              "registrationNumber": "fixture-qst"
            }
          ]
        }
      }
    }
  ]
}
```

The protected `192636de` candidate already uses migration `0084_course_purchase_disputes`. Its local P4-08 successor in `.worktrees/p4-08-launch-qualification` uses additive migration `0085_p408_course_launch_terms` for the seller and agreement snapshots, acceptance timestamp, and refund confirmation job. Use `0085` for this lineage. It supersedes the earlier local `0083_p408_course_receipt_seller` proposal. The quote stores component amounts and registration numbers for the sale receipt. Fixed-rate refunds reconcile each component cumulatively and exactly at full refund. R1 queues one refund document after the corresponding tax adjustment commits. [Approved refund draft](p4-08-tax-06-refund-document-draft.md)

## Acceptance evidence

- Verify that the production candidate's paid offering and Square account, application, location and CAD binding match the approved scope. Record the policy version and the digest of the resolved policy. The versioned production `COURSE_SALES_POLICY` must cover the shared launch offering in every approved destination with the reviewed rates, price behavior and disclosure. Record how any future effective-date changes will be applied.
- In the isolated candidate, compare expected quote, amount captured, order tax, receipt fields and cumulative refund tax for representative allowed cases. Exercise denied cases before payment. Verify that a changed policy or course offer invalidates the previous quote. Use the independent P4-07 provider evidence for Sandbox payment and recovery behavior.
- Close P4-08 after the payment disposition, TAX-01 through TAX-06 approvals, production binding verification and P4-07 evidence are recorded. The production preflight uses read-only checks and the reviewed candidate evidence.

**November 23 local qualification.** Twenty-one focused Course and qualification tests passed, along with TypeScript and ESLint checks. In disposable PostgreSQL 17, the protected checkout's migration sequence advanced from `0084` to `0085`, preserved a legacy paid order, rejected missing or stale agreement versions, kept the accepted timestamp stable on retry, and queued one refund document after settlement despite replay. [Local fixture instructions](../../tests/support/README.md)

**November 23 business telephone check.** The local Ontario checkout rejected a C$113.00 fixture quote with a missing phone. With the confirmed phone, the checkout response and rendered sale receipt preserved its exact formatting. The receipt kept the original number after the fixture policy changed. Twenty-two focused tests, TypeScript and ESLint passed. This check used disposable PostgreSQL and a simulated Course offer, with outbound requests disabled.

### Protected Ontario sale qualification

On November 23, 2026, protected Vercel deployment `dpl_7gLVFQXsKxd7fg75AyjK2yAhVZ3K`, release `p4-08-terms-bf892bba`, pinned Frontend `bf892bba9589bdc3b8108bbbfb96a23af7d4255c` and Course `3bb1aad6d87ab5063d76d65de526a15b62b27ea2`. The separate staging database had 86 Frontend migrations through `0085_p408_course_launch_terms` and 24 Course migrations, verified with read-only receipt SHA-256 digests `56479f2f7c14f871d15b50b853b92f202bd8a4b5a54fba9f82cb43c8aec1b053` and `d7df0ae538462ab93769d2247e6575e7bff56c9fc3972849c6ed7a282b58b17c`. Vercel's branch check required the existing isolated qualification branch, which was fast-forwarded to the exact reviewed candidate commit.

- Mobile Chrome rejected a mismatched Ontario postal code with HTTP 422 and confirmed no order existed after the rejection. A keyboard quote then showed C$100.00 subtotal, C$13.00 HST, C$113.00 total, the confirmed seller phone, and the complete synthetic agreement `p408-staging-on-v1`. The first runner stopped while the Square SDK was loading, before any charge request. The retry loaded the same authenticated saved quote, confirmed the checkbox enabled payment only while checked, and submitted one embedded Square Sandbox charge for order `92f27c7b-748e-4f8d-b641-e16ed671ce2b`. No second order was created.
- The paid order recorded the terms version and acceptance time before capture. The database confirmed tax-exclusive pricing, the matching HST component, and the exact resolved staging policy SHA-256 `87f9021e63035b9ce146fff3134decc1ed0fec59d894a19a29e399314e0c67b2`. Checkout closed before exact-order recovery completed all three jobs. The buyer opened and read the private lesson after recovery.
- The order had one completed sale receipt job. Resend returned `delivered` for its provider message ID and the sole `delivered@resend.dev` recipient. The returned body exactly matched the receipt rendered from the stored order, including seller contact, order and purchase date, subtotal, HST, total, and the accepted terms version and text. The receipt used the staging tax registration placeholder and synthetic agreement. [Resend test delivery](https://resend.com/changelog/sending-test-emails)
- Candidate checkout and recovery returned to closed at epoch 4 with zero unsettled operations. The prior ingress was restored, shared staging checkout and recovery were read back closed, and the active shared Vercel deployment remained `dpl_EkCXZmcWhoBq2KsPN22AAgmXAVjp`. The candidate had zero aliases. Staging and production schedules remained paused.

**November 23 approved Ontario copy check.** The isolated successor `85f97820` fills in the course title from the server-owned quote and uses the approved subject and receipt wording. A disposable PostgreSQL run verified the Ontario-only policy template, rejection of an incomplete or mismatched policy and missing or stale acceptance, the C$113.00 order, and one C$13.00 HST refund adjustment with a fixture registration. The source unit suite passed with one skipped test. The source uses the separate protected staging branch because the working checkout contains other unpublished integration changes.

### Protected Ontario refund qualification

On November 23, 2026, protected Vercel deployment `dpl_3eWnz1wTCKdZEWaKLCGhaiDbRfgH`, release `p4-08-refund-85f97820`, used Frontend `85f9782044ddfc200e6efc77353be56fd8b6223c` and Course `3bb1aad6d87ab5063d76d65de526a15b62b27ea2`. The fresh isolated database matched the candidate's 86 Frontend and 24 Course migrations. The read-only receipt SHA-256 digests were `176fb5f4af70bd1de69af462b9ecb1c02dd3c42a1e160bec7c07e068af204f05` and `b2d69686d2c5e595d98023fe3c496cd564019504f2b25aaac09a544e271159de`.

- Mobile Chrome rejected an Ontario postal-code mismatch before quoting. Keyboard checkout displayed the approved Ontario disclosure and agreement `course-terms-ca-on-v1`, the resolved course title, C$100.00 subtotal, C$13.00 HST and C$113.00 total. One embedded Square Sandbox payment captured for order `f5ab9e22-8787-4560-9e41-2b7972f0c129`. The stored acceptance preceded capture. Three exact-order recovery jobs completed, and the buyer opened the private lesson.
- Square confirmed one completed full C$113.00 refund on the same payment. Exact-order recovery completed three refund jobs and replay completed zero. The order recorded one C$13.00 HST credit adjustment, one revoked purchase grant and one completed refund receipt. The buyer saw the refunded status and received HTTP 403 when requesting the private lesson.
- Resend reported `delivered` to the single Sandbox delivery simulator. The returned subject and HTML matched the refund confirmation and credit note rendered from the stored order, using the staging registration placeholder. The prior protected sale run supplied sale receipt delivery evidence. [Resend test delivery](https://resend.com/changelog/sending-test-emails)
- Candidate checkout and recovery closed at epoch 4 with zero unsettled operations. The prior ingress was restored, shared staging admission remained closed, and both shared Vercel deployments were unchanged with schedules paused. The candidate had zero aliases.

### Square sale receipts

Dardan chose Square as the sale receipt source for new Ontario Course purchases and directed the release to rely on Square for receipt contents and delivery. The successor source in `codex/p4-08-square-receipts` creates an itemized Square order and ties the card payment to it. The buyer confirmation carries the Square receipt link, the accepted agreement and Academy access instructions. Existing queued sale documents preserve their prior content. The Course refund email still provides the HST credit note, since the Square Payments refund object has no credit-note link. [Square payment receipt field](https://developer.squareup.com/reference/square/objects/Payment) · [Square refund reference](https://developer.squareup.com/reference/square/objects/PaymentRefund)

Use additive HST on the Square order for ordinary prices. For a single tax on an exact half-cent that Square would round down, pass the same gross price with HST included on the Square order. Square Sandbox calculated C$13.07 HST and a C$113.57 total for the C$100.50 tie case in that representation. The buyer still sees the approved tax-exclusive quote. The local database fixture confirmed a matching Square order is required before capture, purchase retry preserves the order binding, and the rendered agreement uses the Square receipt link for the exact payment. [Square rounding behavior](https://developer.squareup.com/docs/orders-api/price-adjustments)

Migration `0086_p408_square_course_order` adds the private Square order reference. Protected Vercel deployment `dpl_ESpX2xymKGStSWcabcDkc8k3PVeo` for release `p4-08-square-receipts-1c459407` built from `1c4594070627a838072cf5945700a430f229a643`. Its isolated database passed all 87 Frontend and 24 Course migrations. The read-only Frontend and Course receipt SHA-256 digests were `4cc03b85df6e7084521db582815ba831e4978ee27b65b8822aa9bee0440d1b43` and `99fb1ac52f3df4a3b144f2a4631b12d2ff8c28b91b7873ee6717ae232c721875`. The Frontend migration image index was `sha256:0a53341f9747348d3ba893dcfb1bb49ff8f9fe511d1b6346a5e122b931fc7d26`.

**November 23 Sandbox checkout blocked on Square Orders access.** The protected mobile and keyboard checkout reached the C$113.57 quote for order `4925bc1b-48e7-4648-9b7e-fa2e35cc7083`. One browser submission returned a failure. The order stayed quoted, with no accepted agreement timestamp and no Square order or payment binding. An idempotent Square Sandbox order-only diagnostic for the same reference returned HTTP 403 `INSUFFICIENT_SCOPES`. Supply an approved Sandbox binding for the same CAD app and location, with `ORDERS_WRITE`, `ORDERS_READ` for readback, and the existing payment permissions. The candidate closed at epoch 3 with one unsettled admission operation retained for audit. The prior ingress was restored, shared staging and production deployments stayed held, and both schedules were verified paused. The new candidate has zero aliases. The older terms cohort was parked to free memory and its paid-order and migration evidence was preserved. [Square Orders permissions](https://developer.squareup.com/docs/oauth-api/square-permissions#orders)

The original OAuth credential for the dedicated Course Sandbox account returned HTTP 403 `INSUFFICIENT_SCOPES` for CreateOrder. Dardan reauthorized the dedicated test account, and the new credential passed the itemized order check for the same CAD Sandbox location. [Square Sandbox authorizations](https://developer.squareup.com/docs/devtools/sandbox/overview#authorize-a-sandbox-test-account)

### Protected Square Orders checkout passed

On November 23, 2026, deployment `dpl_AMctMKqh8kBuEWtdQgm1o1yskn4S`, release `p4-08-square-orders-1c459407`, used the renewed candidate-only Sandbox credential and pinned Frontend `1c4594070627a838072cf5945700a430f229a643` and Course `3bb1aad6d87ab5063d76d65de526a15b62b27ea2`. The new isolated database matched all 87 Frontend and 24 Course migrations. The read-only receipt SHA-256 digests were `cb7e5080dda1d9bbb6d09f9df100575ce6edf1ab88e564a1c5e14363c9fcdb05` and `564055db75e07e9d73ee5f498d7be47371771d21ba04be51170bca215e8d38bd`.

- Mobile Chrome rejected a mismatched postal code before quoting. Keyboard checkout showed C$100.50 subtotal, C$13.07 Ontario HST, and C$113.57 total. The approved agreement checkbox gated payment and its accepted version and timestamp were recorded before capture. The browser submitted exactly one Sandbox card payment for order `ae286c78-f043-4531-a133-1b42a467c984`.
- The Square Payments and Orders APIs confirmed both records were `COMPLETED` and the C$113.57 payment was linked to the itemized Course order at the expected CAD location. Square recorded exactly C$13.07 HST. The buyer initially saw payment received with access pending. Exact-order recovery completed all three jobs, and the buyer opened the private lesson and saw its contents.
- Candidate checkout and recovery closed at epoch 4 with zero unsettled operations. The prior ingress was restored. Shared staging and production kept their existing deployments and paused schedules, and the retry deployment had zero aliases. The earlier failed attempt remains preserved for audit.

## Owner decisions for production

### Ontario production policy

Dardan selected **1A, 2A and 3A**. Ontario can launch first, subject to P6-06. Dardan approved the Ontario checkout disclosure, purchase agreement and confirmation copy, and policy `course-ca-on-v1` effective for the first separately authorized paid sale. Dardan subsequently deferred verification of the existing GST/HST registration. [Approved Ontario copy](p4-08-tax-06-purchase-terms-draft.md)

The Ontario policy template contains the approved copy and pins the reviewed Square application and CAD location. Use an isolated fixture registration and effective time for functionality checks. Record the resolved qualification policy digest separately from the first-sale policy, which uses the production offer classification and an authorized `effectiveAt`. The Lash Her credit note uses the policy registration. Square reads its own receipt registration from the location's receipt settings. [Ontario policy template](archive-retrieval.md#historical-scope-and-evidence) · [Square receipt tax ID settings](https://squareup.com/help/ca/en/article/5447-tax-id-disclosure-requirements-for-digital-receipts-and-invoices)

### November 23 held production qualification

- Two existing Square customer receipts from the selling location at 646 Oakwood Avenue showed HST. One explicitly displayed 13%. Neither receipt displayed a GST/HST number, and the location's GST/HST number field in Square Receipt settings was blank. The owner deferred registration verification.
- Vercel reported the same shared staging and production deployments, `dpl_EkCXZmcWhoBq2KsPN22AAgmXAVjp` and `dpl_9Dw3FRq5TmPXTq2WZcfUFkmogEhv`, with both native schedules paused. The shared staging admission readback showed checkout and recovery closed. The active production source `8783d4fc640db38069c362f9653e6a981a063490` has no paid Course checkout route and the production project has no `COURSE_SALES_POLICY` binding. The public HTTP probe returned 429 in this pass. The protected Sandbox candidate was `READY` at the exact `1c459407` source, had zero aliases and remained closed at epoch 4 with zero unsettled operations.
- The approved Ontario template was rehearsed on disposable PostgreSQL 17 with migration `0086`, a synthetic registration and simulated Square responses. It passed the itemized order and idempotent payment retry, C$113.00 capture, exact Square receipt link, accepted agreement and C$13.00 HST credit adjustment.

### Protected Ontario production candidate

The production Vercel project staged `dpl_BmFio31zEmRtBUgTKF2qmnCziDjY` from the exact protected Sandbox source `1c4594070627a838072cf5945700a430f229a643`, with custom-domain assignment disabled. The qualification runtime uses inert database and Square write credentials, closed checkout and recovery controls, and a future-dated Ontario policy fixture. The matching read-only migration receipts qualify the same source on the isolated Lightsail database. Frontend had all 87 applied entries through `0086_p408_square_course_order`, and Course had all 24 entries. A fresh read-only query matched the Frontend journal to its receipt and verified the Course journal count and both receipt digests.

The Vercel build used the existing sensitive production Square binding for two read-only checks inside Vercel. Token status and Retrieve Location both returned HTTP 200. The production application and merchant matched the intended active Canadian CAD card-processing location. The token granted all four required scopes, `ORDERS_READ`, `ORDERS_WRITE`, `PAYMENTS_READ` and `PAYMENTS_WRITE`. The build recorded only the permission and identity match results. [Square token status](https://developer.squareup.com/reference/square/oauth-api/retrieve-token-status) · [Square OAuth permissions](https://developer.squareup.com/docs/oauth-api/square-permissions)

The production candidate reached `READY` with zero aliases. An anonymous Course checkout request returned Vercel Authentication HTTP 401. With the existing deployment authentication, Course checkout returned HTTP 404 `feature_disabled` and the general Square configuration returned HTTP 404. The shared staging and production deployment IDs and paused schedules were unchanged. Shared staging checkout and recovery remained closed. The isolated Sandbox cohort remained closed at epoch 4 with zero unsettled operations.

The exact source passed the protected Sandbox card capture, itemized Square order, Ontario HST amount and pending-to-active Course recovery. Twenty focused tax, refund, receipt and qualification tests passed. P4-08 functional qualification is complete under the checkout holds. Production database deployment, offer mapping and activation remain separate P6-06 work. GST/HST registration verification is deferred.

### Québec rate check and scope

The published Québec rates for standard taxable sales are **5% GST and 9.975% QST** where both apply. Each tax is calculated and rounded separately on the pre-tax price. A C$100.00 sale gives C$5.00 GST and C$9.98 QST for a C$114.98 total. The seller’s QST collection status and effective date remain unverified. [Revenu Québec calculation rules](https://www.revenuquebec.ca/en/businesses/consumption-taxes/gsthst-and-qst/collecting-gst-and-qst/calculating-the-taxes/) · [Suppliers outside Québec](https://www.revenuquebec.ca/en/businesses/consumption-taxes/gsthst-and-qst/special-cases-gsthst-and-qst/suppliers-outside-quebec/)

Québec remains closed. French checkout and agreements are outside the launch scope. For online contracts covered by section 55, the merchant must provide the French version or applicable French standard clauses. A buyer’s browser translation does not supply the merchant’s French version. [Charter of the French language, section 55](https://www.legisquebec.gouv.qc.ca/en/document/cs/C-11#se:55) · [OQLF guidance for online agreements](https://www.oqlf.gouv.qc.ca/francisation/entreprises/contrats-adhesion.html)

The owner has approved card-only scope, taxable self-paced Course products, tax-exclusive CAD prices and component rounding, terms acceptance, and the sale and refund document policy. Engineering verifies the approved policy and provider bindings on the candidate. Production activation requires separate P6-06 approval. [Approved decisions](p4-08-tax-approval-package.md#approved-first-launch-decisions)

**November 22 local evidence.** Two tax tests and four qualification-runner tests passed. A one-off synthetic check accepted a mapped destination and refused an absent or malformed policy, unlisted destination or class, malformed Canadian postal code, duplicate destination at quote time, and a blank disclosure. The duplicate destination passed the initial readiness check and then failed the quote. Check uniqueness in the reviewed production matrix. These runs used synthetic policy only.
