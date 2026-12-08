# P6-00 database fence and provider drain verifier

This optional offline diagnostic checks database and provider evidence for the exact historical P6-00 staging source when original Vercel deployment records are unavailable. The shared staging database move is deferred. A passing packet records an observation and is independent of feature delivery and production infrastructure preparation. Both result types set `migrationAuthorized` and `trafficAuthorized` to `false`. Any shared pending SQL still uses its existing P2-00 operator path.

## Evidence capture

Only a separately reviewed operator window can supply live staging evidence. Use the database and provider authorities to establish the scope first. The signed release, existing staging controls, and normal recovery procedures govern any live action.

1. Identify the exact direct and pooled routes to the reviewed Neon branch and database OID. Record the allowed maintenance roles, their memberships and credential custody, and the Neon management principals who can reopen the fence. The database role catalog and independently reviewed control-plane receipt both matter.
2. Preserve the reviewed recovery route and retire or fence the affected historical deployment ingress, direct callers, schedules, workers and provider callbacks. Keep the evidence for accepted callbacks and asynchronous work that still needs resolution. Record the scope and actual readbacks from the controlling authorities.
3. After the database connection fence commits, verify the direct and pooled refusals against the exact staging source. Keep one trusted source observer with the usual session-level migration advisory lock. From separate read-only sessions in `postgres`, verify the committed connection flag, physical identity, remaining backends and prepared transactions. Take an initial closed snapshot and a final one using fresh read-only, repeatable-read transactions on that retained source session. The final independent witness and snapshot follow the provider, ingress and connection-probe readbacks. Both snapshot digests cover the same canonical business and intent inventory.
4. For each provider family, anchor the earliest possible historical effect and enumerate every affected staging account or tenant from authoritative records. Observe the actual controls and paginate the affected effect inventory over the full reviewed period through the committed fence. Normalize each effect with the source-owned collector or a reviewed adapter and retain the receipt behind it. Match the database intent and provider effect by the same nonsecret canonical identity and terminal outcome. A provider-side effect without a matching database intent needs a separate reconciliation receipt explaining its disposition. Keep unclassified, pending, missing and unknown effects unresolved.
5. Independently review the actual source, scope, raw evidence and coverage before approving the packet digest. In particular, the presence of an account listing or end cursor only covers that account, query and retention period. An exclusion needs positive evidence that the relevant writer capability and accepted effects are absent. A gap in lifetime coverage, an unknown reachable tenant or a production-shared scope without an independent staging boundary prevents a pass.

The read-only collector exports `readP600FenceState(client)` for the retained source session and `readP600MaintenanceState(client, sourceDatabase, retainedObserverPid)` for each maintenance witness. Both expect an established operator connection and an active read-only transaction. Acquire the existing migration lock on the retained source session as part of the approved operator procedure. The collector verifies lock ownership and reads the effective database facts from PostgreSQL. The operator captures business fingerprints, control-plane evidence, connection refusals and provider observations separately.

## Run the verifier

Place the exact packet files in a private absolute directory outside Git, owned by the running user. All input files use owner-only permissions. The separately approved SHA-256 of `review.json` is the trust root. Retain each referenced receipt as `receipt-<sha256>.json` with its exact reviewed bytes.

| File | Contents |
| --- | --- |
| `review.json` | Staging source identity, action and observation window, approved authority evidence, the complete account and family scope, and the digest of each normalized evidence file. |
| `database.json` | Committed fence timestamp, both source and maintenance observations, direct and pooled denials, stable fingerprints and the terminal local intent inventory. The isolated fixture substitutes a private socket denial. |
| `ingress.json` | Actual fenced ingress and zero active and uncertain work for deployment URLs, direct callers, schedules, workers and provider callbacks. |
| `providers.json` | One record for each reviewed scope, complete page and effect receipts, terminal outcomes, and any positive exclusion evidence. |

The verifier authenticates the packet against the approved digest, checks cited receipt bytes and validates normalized joins and timing. It does not establish the authenticity or exhaustiveness of provider exports independently of that review. Keep credentials and private runtime inputs out of the packet. Store per-effect references and cursor identifiers as opaque digests. The fixture in [the test](../../ops/platform/p600-fence-verifier.test.mjs) shows the full normalized shape.

```sh
node ops/platform/p600-fence-verifier.mjs "$private_evidence_dir" "$approved_review_sha256"
```

Exit status 0 prints an evidence receipt. Exit status 1 emits a sanitized refusal and no success receipt. Missing raw attachments, incomplete paging or history, a missing intent join, an unsettled effect, or database or ingress drift causes refusal. An isolated fixture emits `P600_ISOLATED_FIXTURE_VERIFIED`. A staging packet pins the existing Neon source and requires evidence for both direct and pooled transport.

## Isolated tests

Run the focused test suite with the repository's Node version. Set `P600_PG_BIN` to the absolute bin directory of PostgreSQL 17 or 18 to include the real socket-only drill. It initializes its own throwaway database cluster, closes database admission, verifies that a prepared transaction and an old database owner still prevent acceptance, and verifies the repaired state and clean shutdown. Provider inputs are synthetic.

```sh
P600_PG_BIN=/absolute/path/to/postgresql/bin node --test \
  ops/platform/p600-fence-verifier.test.mjs \
  ops/platform/p600-source-fence-preflight.test.mjs \
  ops/platform/p600-offline-rehearsal.test.mjs \
  ops/platform/frontend-provider-fence-join.test.mjs
```
