# Historical P6-00 production database release

**The storefront switched on December 15.** Use the [current checkpoint](../current-state.md) for the running host, backup and rollback pair. The original host and copy steps below describe the preparation window. Do not repeat them.

The original release through 0087 used the [December 8 release packet](../archive-retrieval.md#cutover-evidence). It records the successor source pair, separate migration-chain control and updated AWS/Vercel readbacks. The Ontario inputs below explain the original December 7 preparation.

The held target is `lash-her-api-production-host` in `us-east-1`, with the retained `lash-her-api-production-postgres-data` disk and PostgreSQL system identifier `7711592703488815152`. Keep the existing three databases. The source of record for the frontend is Neon project `ancient-wave-93726207`, branch `br-rough-frost-aqtdtxln`, direct endpoint `ep-morning-shadow-aqyf179j`, database `neondb` and database OID `16391`. Confirm the serving alias, callback and any other production bindings again at the window. A current Lightsail API readback requires renewed AWS authentication.

## Launch restore

The December 7 production read-only snapshot restored once into a disposable PostgreSQL 17 cluster with only a private Unix socket. The source used verified TLS. All 4,736 rows and 70 tables and sequences matched, including a transaction joined to its obligation and order, and a checkout access record linked to a provider payment. The restored 82-entry journal was an exact prefix of the Ontario chain. The production source predates Course purchases, so the access record was legacy checkout access. The scratch cluster was removed. [Launch restore receipt](../evidence/2026-12-07-p600-launch-restore.json)

Use the same receipt in the private release bundle for this launch. Set `recovery.json` frontend `restoreRehearsalRef` to `p600-launch-restore:1b7f580e3eecc1be0203eb18bdb1a8c0e837a66bf94b40a2acd04e85be359649`. The prior off-host restore covered all three held Lightsail databases, but those stores were empty. After the live copy and migrations, take one fresh encrypted base and archived WAL checkpoint and verify off-host object versions. The December 7 data witness and the earlier S3 WAL replay cover distinct checks. [Existing physical PITR receipt](../archive-retrieval.md#historical-scope-and-evidence) · [Backup operations](../archive-retrieval.md#backup-and-scheduled-handover)

## Runtime and prepared artifacts

| Callers                                                                                  | Database                        | Runtime role                            |
| ---------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------- |
| Production Vercel request, cron and callback code, including its writer-admission client | `lash_her_frontend_production`  | `lash_her_frontend_production_runtime`  |
| Course API, enrollment publisher and snapshot worker                                     | `lash_her_course_production`    | `lash_her_course_production_runtime`    |
| Community API and enrollment worker                                                      | `lash_her_community_production` | `lash_her_community_production_runtime` |

Each database has a distinct `_migration` owner and no public connect grant. Migration roles are held except during the reviewed migration command. Data-bearing copies restore objects under the corresponding destination owner and use its reviewed default runtime grants. Explicitly review any extension, security definer, custom policy or role from the source before restoring it. Do not import managed-provider roles or database credentials from the dump. For Course and Community, the November held-target record alone cannot establish whether any other database has since served production. Inspect application bindings and durable stores. Supply a reviewed direct production source for any existing history. Supply a separate provider inventory receipt before using an empty bootstrap. Shared staging is outside this transfer.

The internal Docker network has no published PostgreSQL port. The database server certificate must name `postgres.production.lashher.internal`. Course and Community URLs use that host with `sslmode=verify-full`, the production database selector and its runtime role. The Vercel deployment uses the same database hostname with `sslmode=verify-full&channel_binding=require` inside a WSS tunnel to `api.lashher.com`. The gateway verifies the production Vercel workload identity and a deployment-specific proof. Keep one proof for each protected forward and fallback build. Give the gateway only the SHA-256 digests and expirations in `postgres-relay-proofs.json`. Bind the raw proofs and the reviewed public CA to the appropriate protected Vercel runtimes. Migration containers use their own private IP and CA mount. Never publish TCP 5432 or widen the private HBA rules to a subnet-wide allow. [Application Compose overlay](../../../ops/platform/compose.production-postgres.yaml) · [Database Compose](../../../ops/platform/host/compose.production-postgres.yaml) · [PostgreSQL HBA](../../../ops/platform/host/production-postgres.pg_hba.conf)

Use the exact Ontario integration source `0882a1eb3ec7eb37d97cec2a00ea31bb923694a9` with the production binding patch and the normal image and Vercel release pipeline. Use the previously exercised serving-source fallback `032830faf24b312deeb9256708bf82ccb43358f7` with the separate compatibility patch. Build both with production identity, no automatic domain assignment and the same migrated Lightsail target. The patches have local source checks and do not constitute a hosted rollback receipt. Use exact protected artifact evidence from the selected release pipeline. Shared staging must remain on its existing database. [Ontario binding patch](p600-ontario-lightsail.patch) · [Fallback binding patch](p6-06-rollback-candidate/p600-production-postgres.patch)

## Authorized production apply

Use the exact host, host machine ID, reviewed release ID and approved UTC window. Use private directories outside the Git checkout for the inputs and receipts. Use the existing three-job bundle with its immutable sources and image digests, ordered migration chains, engine-specific schema baselines, staging artifact evidence and recovery references. The staging evidence may come from the existing isolated candidate. A shared staging database move is unnecessary.

1. Confirm the existing disk mount, system identifier and S3 writer and restore access. The existing CloudFormation disk and backup stacks are reused. If any required resource is missing, stop and obtain authorization for the precise production resource and spend. Install the reviewed TLS certificate, key, CA, HBA and peer map on the approved host. Keep both production database timers active. Apply the private network configuration while the runtime roles are held. Provision the six role passwords as SCRAM verifiers using the protected operator binding. PostgreSQL's interactive `\password ROLE` over `docker exec -it --user postgres lash-her-production-postgres psql -X -d postgres` avoids embedding passwords in shell arguments or migration SQL. Keep all six roles in `NOLOGIN` until the relevant release stage.

   ```bash
   sudo bash ops/platform/host/production-postgres-private.sh \
     production/lash-her-api-production-host/postgres-private "$P600_HOST_MACHINE_ID"
   ```

2. Establish the existing [Square continuity handover](../archive-retrieval.md#cutover-evidence). Before fencing, verify the independent intake endpoint against the actual subscription, signing URL and merchant. Require durable receipt storage, retryable non-success when intake cannot commit, replay deduplication and a retained watermark. Keep settlement claims closed; distinguish accepted callbacks from completed financial effects. Pause Vercel native schedules and other schedulers, close historical deployment ingress and source-side work admission, and stop new worker claims. Drain every already-admitted operation, including Square capture/refund/return, training invoice legs, booking and shipping reconciliation, outboxes and access-delivery work. Match provider state by original keys before retrying an in-flight effect. Keep unresolved effects held until disposition is recorded. A disabled schedule or expired lease alone does not settle an external operation.

3. Retain the original source ACL and compensating restore procedure. With the protected transfer login already able to read the entire database and sequences, commit the reviewed source database connection fence for frontend Neon from the verified direct `postgres` maintenance session. The original `production-source-fence.sql` backend TLS check refuses the current Neon endpoint. Use the approved client-TLS CONNECT fence and inverse revision `dafa5b562fcca066c668af8226596fbbea34ea5e` only in a separately approved execution window. [Neon source fence and recovery qualification](../archive-retrieval.md#cutover-evidence) Use the equivalent reviewed control on any data-bearing API source. Verify that identities used by old deployments fail on both direct and pooled ingress. Drain already-open connections before copying. Terminate only reviewed idle sessions after provider-side effects are accounted for. Preserve the legacy source, keep the production gateway held and retain the destination's separate runtime and migration logins in `NOLOGIN`.

4. Populate `cutover.json` with `environment`, `releaseId`, `host`, `hostMachineId`, `windowStartUtc`, `windowEndUtc`, `postgresCaSha256`, `restoreWitnessSha256` and `sources`. A `copy` source needs its reviewed direct `host`, `port`, `database`, transfer `user`, `oid` and engine `major`. Use the verified private frontend source fragment for `lash_her_frontend_p600_transfer` and load its URI only for the copy process. [Frontend transfer qualification](../archive-retrieval.md#cutover-evidence) A private source CA also needs `caSha256` and the matching `source-SERVICE-ca.pem`. An `empty-bootstrap` source needs `evidenceSha256` for `empty-SERVICE.json`. Copy the recorded witness to `launch-restore.json`. Put the authoritative ingress, intake, financial drain, worker drain, recovery and rollback receipts in `historicalIngress.json`, `callbackIntake.json`, `paymentDrain.json`, `workerDrain.json`, `recovery.json` and `rollback.json`. Bind their hashes in `drain.json` along with the matching `releaseId`, `environment`, current `productionDeploymentId`, `observedAtUtc`, zero `activeOperations` and `uncertainOperations`, and verified `intakeDurable` and `settlementHeld`. These external facts come from the actual controlling systems. The coordinator independently checks Vercel schedule state and the PostgreSQL login, session, prepared-transaction, subscription, lease and lineage state.

5. The exact held database apply is below. Use a host with PostgreSQL 18 client tools and the qualified frontend operator checkout dependencies. Supply the named source and migration URLs and Vercel token through the protected operator runtime. Enter credentials before the apply without putting them in command arguments or receipts. The command stages no frontend domains. It stops API runtime, streams the final copy into held destinations, checks all copied rows, sequences and ordered journals, and calls the existing immutable migration images for the exact pending SQL. It closes migration logins on success or failure.

   ```bash
   sudo --preserve-env=VERCEL_TOKEN,P600_FRONTEND_SOURCE_DATABASE_URL,P600_COURSE_SOURCE_DATABASE_URL,P600_COMMUNITY_SOURCE_DATABASE_URL,FRONTEND_PROD_MIGRATION_DATABASE_URL,COURSE_PROD_DATABASE_URL,COMMUNITY_PROD_DATABASE_URL \
     python3 ops/platform/host/production_cutover.py \
     "$P600_BUNDLE" "$P600_CONTROL" "$P600_SOURCE_CHECKOUTS" "$P600_RECEIPTS" \
     --apply --confirm "production/$P600_RELEASE_ID"
   ```

   Run without `--apply` for the credential-free plan. Checkout paths beneath `P600_SOURCE_CHECKOUTS` are `frontend`, `course` and `community`. Apply refuses a changed migration prefix or incompatible catalog or grants. A failed copy or lost receipt leaves the writer fence in place. A completed destination must be reconciled against the retained receipts before a retry. Do not empty a data-bearing target as an automatic retry.

6. While roles remain held, capture the data-bearing PITR checkpoint. Confirm the base version and WAL key are readable off-host with separate operator access and that the archived WAL version is encrypted. Reuse the one launch-data restore result. A new restore drill is unnecessary for this release scope.

   ```bash
   sudo bash ops/platform/host/production-postgres-checkpoint.sh \
     production/lash-her-api-production-host/postgres-checkpoint "$P600_RESTORE_POINT"
   ```

7. Within the same authorized window, make Lightsail's ownership explicit before enabling any new runtime writers. Bind the pinned images and protected release directory through the reviewed Compose environment. Keep the gateway admission and worker claims closed. With the same release lock, enable the runtime roles and read the target through each caller image using the exact service configuration.

   ```bash
   sudo flock -n /run/lock/lash-her-release.lock docker exec -i --user postgres \
     lash-her-production-postgres psql -X -v ON_ERROR_STOP=1 -d postgres \
     < ops/platform/host/production-postgres-runtime-roles.sql
   for caller in course-api course-publisher course-snapshot community-api community-worker; do
     sudo docker compose --project-name lash-her-production --env-file "$P600_RUNTIME_ENV" \
       -f ops/platform/compose.yaml -f ops/platform/compose.production-postgres.yaml \
       run --rm --no-deps -T "$caller" node --input-type=module - "$caller" \
       < ops/platform/host/production-db-caller-probe.mjs || exit
   done
   ```

   The isolated caller runs must use the specified service IPs. Confirm role, database, verified TLS and a read-only SQL roundtrip. Test that wrong host or CA, cross-database login and plaintext are refused. Start the exact held runtime once the checks pass. Probe the actual protected Vercel deployment using the expiring release probe with `x-lash-release-mode: p600-production-postgres`. Verify a normal Vercel request and the selected callback and scheduler paths before changing aliases. Keep the held Square intake available. Switch the approved Vercel domains to the verified production deployment through the existing protected promotion path, verify the authoritative bindings, and replay or reconcile the receipt watermark through a single settlement owner. Restore only eligible schedules and admission after callback, refund, payment and linked access readbacks pass.

## Rollback and writes accepted on Lightsail

Before Lightsail accepts writes, an authorized abort can restore the previous database binding only after both runtime admissions are closed and the intake watermark is accounted for. Retain the Lightsail copy and its recovery receipt. Observe the source fence and re-enable only the exact previous principals and provider paths.

After Lightsail accepts any write, roll back the application against Lightsail. Keep the three migrated stores, the retained receipt intake and the elected settlement owner authoritative. Use the protected, compatible fallback rather than the old deployment that still points to Neon. If reversal to Neon is separately required, freeze and drain Lightsail, capture a fresh encrypted checkpoint and both receipt and business watermarks, then apply an explicitly reviewed reverse transfer to an isolated destination. Prove every later payment, refund, checkout, booking, outbox and entitlement change is present and reconcile provider state before reopening the old source. Never restore a pre-switch image over later writes or reactivate the frozen source while Lightsail can still accept them.

Shared staging database migration, full load qualification, duplicate restore drills and operator rehearsal are excluded here. Production application artifacts, live caller TLS, callback continuity, writer fence and production apply remain window actions.
