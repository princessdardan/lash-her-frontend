# Retrieving historical integration records

The [current checkpoint](current-state.md) identifies the production and rollback builds. The December 13 review packages below are historical qualification inputs. They do not authorize a release.

## Private operator records

A fresh clone contains the [checkpoint](current-state.md), [production audit](production-audit-2026-12-15.md) and [scheduled job runbook](../scheduled-jobs-runbook.md). The records below stay in the operator workspace. Paths are relative to `docs/api-integration/`. Use the verified private copy and its manifests before acting. Stop if required evidence, custody or target identity cannot be established.

### Release and fallback

Keep the serving and fallback deployments available. The deployment IDs and current writer are in the [checkpoint](current-state.md#production-and-rollback). Before switching, hold and drain producers, verify the intended deployment's TLS and writer admission, preserve managed Square intake and one replay owner, and reconcile accepted writes. Application rollback keeps Lightsail authoritative. Database restoration requires a separate incident decision.

For a fresh build, use the reviewed pair below as the starting point. Each revision adds the Lightsail build path to its respective parent. Qualify both builds with independent locked installs, the reviewed production target and the correct runtime identities before promotion. Keep generic Neon bindings out of production.

| Role     | Existing deployment source | Build candidate                            |
| -------- | -------------------------- | ------------------------------------------ |
| Forward  | `05849293`                 | `21e2bbdb00221358d79d721a7535fa8a4f83267d` |
| Fallback | `e05a0136`                 | `76ae59f27b02c88d84d4f45cc123ffc3847eb5ad` |

The build results and refusal matrix are in `lightsail-postgres-coordination/neon-job-retirement-2026-12-15/` under `future-build-verification/README.md` and `relay-and-preview/prebuild-matrix.json`.

### Backup and scheduled handover

Use `lightsail-postgres-coordination/production-backup-operations.md` for the physical backup procedure. Confirm a verified base, consecutive archived WAL and a named recovery point. Restore in isolation and check the cluster identity, databases and role boundaries before any traffic decision.

The schedule and relay decision is in `lightsail-postgres-coordination/neon-job-retirement-2026-12-15/README.md`. Preserve all nine jobs until the natural weekly Lightsail restore and independent failure and missed-run alerts are verified. The December 20 check is scheduled for 9:55 p.m. Toronto time. A manual run cannot substitute. Any approved handover affects only `backup-validation`. Verify the other eight schedules and the next occurrence. Carry the final schedule state into both release paths.

Verify relay continuity on both paths by January 6, 2027. Keep Neon fenced through January 14 Toronto time. January 15 is a review date. Deletion requires separate approval.

### Cutover evidence

The private directory `lightsail-postgres-coordination/p600-2026-12-08/` contains the original release README, `neon-frontend-transfer-qualification.json`, `neon-source-fence-recovery.md` and `cutover-preparation-2026-12-13/`. The earlier payment continuity instructions are in `lightsail-postgres-coordination/p6-06-production-payment-continuity.md`. These are historical inputs.

Under cutover preparation, use `staging-05849293-release/planned-outage/square-qualified/post-effect-recovery/` for the terminal record. Read its README, `noon-serving/terminal-receipt.json`, the health summary and job runs in `post-cutover-health-2026-12-15/`, and the relay README and `FINAL.json` in `neon-retirement-preparation-2026-12-15/dependency-resolution/relay-renewal/reboot-persistence/`.

### Historical scope and evidence

- `history/README.md` indexes historical snapshots. The local briefs in `briefs/` include `commerce-and-entitlements.md`, `community-media.md` and `recovery-and-certification.md`. Use the [launch plan](reduced-launch-plan.md) for current scope.
- `evidence/2026-11-23-p407-course-acceptance/` contains `certification.md`, `summary.json` and `provider-backed-checkout.json`. The Ontario-only `p4-08-ontario-course-sales-policy.template.json` predates the current plan. The November rehearsal is in `evidence/2026-11-24-p606-unattended-backup.json`.

## Operator bundles

Seven expanded Git bundles were removed after checking the sealed archive, manifest and every member, comparing each extracted bundle byte for byte, and reading its Git heads. The original README files inside these packages link to members by their original filenames. Open them in a fully extracted copy. The production and fallback bundles, active recovery inputs and all paths listed in the 23 cutover checksum files remain in place.

The packages are local files under [cutover preparation](archive-retrieval.md#cutover-evidence). They are ignored by Git. Keep the archives, adjacent `seal.json` files and manifests together in private storage. A fresh Git checkout alone cannot reproduce this evidence.

| Directory under cutover preparation                             | Archive                                       | Member                                     |
| --------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------ |
| Root                                                            | `p600-cutover-review.tar.gz`                  | `p600-cutover-isolated-operator.bundle`    |
| `production-readiness-review`                                   | `p600-production-readiness-review.tar.gz`     | `operator-baseline.bundle`                 |
| `held-qualification`                                            | `p600-held-cutover-review.tar.gz`             | `p600-held-pair-controller.bundle`         |
| `controller-qualification`                                      | `p600-controller-qualification-review.tar.gz` | `p600-cutover-controller-qualified.bundle` |
| `staging-05849293-release/launcher-qualification`               | `p600-launcher-qualification.tar.gz`          | `operator-launcher.bundle`                 |
| `staging-05849293-release/readiness-bridge-qualification`       | `p600-readiness-bridge-qualification.tar.gz`  | `operator-readiness.bundle`                |
| `staging-05849293-release/closed-bindings-and-execution-review` | `p600-cutover-execution-review.tar.gz`        | `operator-review.bundle`                   |

Run the following in a listed directory with Python 3.12 or later. It checks the local seal, extracts into a new private temporary directory and verifies every file declared by the manifest. It leaves the original directory unchanged.

```sh
python3 - <<'PY'
from hashlib import sha256
import json
from pathlib import Path
import tarfile
import tempfile

def check(data, expected):
    if sha256(data).hexdigest() != expected:
        raise SystemExit("Digest mismatch")

seal = json.loads(Path("seal.json").read_bytes())
archive = Path(seal.get("archive", "p600-controller-qualification-review.tar.gz"))
check(archive.read_bytes(), seal.get("archiveSha256", seal.get("sha256")))
with tarfile.open(archive) as package:
    manifest = package.extractfile("manifest.json").read()
    check(manifest, seal["manifestSha256"])
    entries = json.loads(manifest)
    target = Path(tempfile.mkdtemp(prefix="lash-review-"))
    package.extractall(target, filter="data")
for name, entry in entries.get("files", entries.get("members")).items():
    check((target / name).read_bytes(), entry["sha256"] if isinstance(entry, dict) else entry)
print(target)
PY
```

## Local cleanup history

The original tracker, checkpoint, staging handoffs, launch prompts and retired owner extension are in the private local snapshot `.backups/api-cleanup-2026-12-15/pre-cleanup.tar.gz`. Verify it with `shasum -a 256 -c pre-cleanup.sha256` from that directory. The three removed staging documents also exist at frontend commit `0fa2320d`. Consult the [pre-existing history](archive-retrieval.md#historical-scope-and-evidence) for earlier snapshots.

The same private directory contains `worktrees.jsonl` from the first cleanup and Git metadata from three retired standalone checkouts. Earlier reflog-only commits remain under `refs/archive/integration-cleanup-20261215/`.

### Worktree and branch recovery

The second review retired 39 linked checkouts, two standalone P2 operator checkouts and 293 local branches across the three main repositories. The private recovery directory is `.backups/api-cleanup-2026-12-15/worktree-review/` in the frontend. Run `shasum -a 256 -c SHA256SUMS` there. Use its `README.md` for the tested recovery procedure and `review.json` for branch names, original paths, commit IDs and retention decisions.

Each repository has an independent Git bundle. The frontend bundle also contains the P2 operator histories under `refs/worktree-review/p2-staging-operator-219f71ad/` and `refs/worktree-review/p2-staging-operator-8bd53f83/`, including the local migration guard and training writer receipts. These histories no longer require the shared object directories. The primary repositories retain additional local commits under `refs/archive/worktree-review-20261215/`.

The draft archive contains the modified and untracked source files from the retired checkouts, the Fresha production service-description backup and the earlier versions of the updated documents. Recover drafts against their original bases in isolation. Follow the [current checkpoint](current-state.md) for operations. The local archive refs and ignored backup directory do not travel with a normal clone.

### Frontend checkout recovery

The [production checkpoint](current-state.md) describes the serving release. The local reconciliation starts at `05849293` and keeps the published application, migration chain, platform tooling and nine schedules. Historical operator packets may reference supplemental files from the previous working directory.

Use the private directory `.backups/api-cleanup-2026-12-15/frontend-upstream/` for the original working files and their checksums. Its `workspace.tar.gz` contains the tracked and untracked source snapshot, including the prior operations tree, the alternate Course migrations and the scheduler draft. The `operator-source/` directory holds the previous operations files for local review. Never apply the old migration numbers to the serving database. The local deployment evidence and recovery archives do not accompany a normal clone.
