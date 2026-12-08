#!/usr/bin/env python3
"""Apply the held P6-00 database stage under the existing release lock."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

import migrate
import release
import vercel

HOST = "lash-her-api-production-host"
DB_HOST = "postgres.production.lashher.internal"
SYSTEM_ID = "7711592703488815152"
CLUSTER = "lash-her-production-postgres"
SERVICES = ("frontend", "course", "community")
AUTHORITY_EVIDENCE = ("historicalIngress", "callbackIntake", "paymentDrain", "workerDrain", "recovery", "rollback")
CA = Path("/etc/lash-her/production-postgres/tls/ca.pem")
ROOT = Path(__file__).resolve().parents[3]
demand = migrate.demand


def digest(data):
    return hashlib.sha256(data).hexdigest()


def timestamp(value):
    demand(isinstance(value, str) and value.endswith("Z"), "UTC_WINDOW_REQUIRED")
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def plan(bundle, control):
    candidate, jobs = migrate.make_plan(bundle)
    config = migrate.read_json(control, "cutover.json")
    demand(candidate["environment"] == "production" and set(jobs) == set(SERVICES)
           and config.get("environment") == "production" and config.get("host") == HOST
           and config.get("releaseId") == candidate["releaseId"]
           and re.fullmatch(r"[a-f0-9]{32}", config.get("hostMachineId", ""))
           and config["hostMachineId"] != "0" * 32, "P600_PRODUCTION_TARGET_REQUIRED")
    demand(vercel.release_identity(candidate)[0:2] == ("production", vercel.PROJECTS["production"]), "P600_PROJECT_REQUIRED")
    demand(timestamp(config["windowStartUtc"]) < timestamp(config["windowEndUtc"]), "P600_WINDOW_REFUSED")
    witness_raw = migrate.read_input(control, "launch-restore.json")
    witness = json.loads(witness_raw)
    demand(digest(witness_raw) == config["restoreWitnessSha256"] and witness.get("status") == "PRODUCTION_LAUNCH_DATA_RESTORED"
           and witness.get("service") == "frontend" and witness.get("sourceOid") == "16391"
           and witness.get("financialRecordMatched") is True and witness.get("linkedCheckoutAccessMatched") is True,
           "P600_LAUNCH_RESTORE_WITNESS_REQUIRED")
    for service in SERVICES:
        job = jobs[service]["job"]
        target = job["target"]
        prefix = f"lash_her_{service}_production"
        demand(target["host"] == DB_HOST and target["port"] == 5432 and target["serverMajor"] == 18
               and target["database"] == prefix and target["user"] == prefix + "_migration"
               and (target.get("runtimeRole") if service == "frontend" else job.get("runtimeRole")) == prefix + "_runtime",
               "P600_EXACT_DATABASE_ROLE_REQUIRED")
        source = config["sources"].get(service, {})
        demand(source.get("mode") == "copy" or
               (service != "frontend" and source.get("mode") == "empty-bootstrap" and target["allowEmptyBootstrap"]
                and re.fullmatch(r"[0-9a-f]{64}", source.get("evidenceSha256", ""))
                and digest(migrate.read_input(control, f"empty-{service}.json")) == source["evidenceSha256"]),
               "P600_SOURCE_COPY_OR_PROVEN_EMPTY_REQUIRED")
        if source["mode"] == "copy":
            demand(target["allowEmptyBootstrap"] is False and isinstance(source.get("oid"), str)
                   and source["oid"].isdigit(), "P600_EXISTING_HISTORY_COPY_REQUIRED")
    chain_bytes = migrate.read_input(control, "frontend-chain.json")
    chain = json.loads(chain_bytes)
    demand(digest(chain_bytes) == config["frontendChainSha256"], "P600_FRONTEND_CHAIN_DIGEST_MISMATCH")
    verify_frontend_chain(chain, jobs["frontend"]["job"], witness)
    recovery = migrate.read_json(bundle, "recovery.json")["databases"]["frontend"]
    demand(recovery["restoreRehearsalRef"] == "p600-launch-restore:" + config["restoreWitnessSha256"],
           "P600_RELEASE_RESTORE_REFERENCE_MISMATCH")
    return candidate, jobs, config, witness


def verify_frontend_chain(chain, job, witness):
    lineage = witness["lineage"]
    manifest = chain["manifest"]
    entries = manifest["entries"]
    tags = [entry["tag"] for entry in entries]
    pending = job["target"]["approvedPendingTags"]
    historical_pending = lineage["pending"]
    demand(chain.get("sourceCommit") == job["sourceCommit"]
           and chain.get("restorePrefix") == {key: lineage[key] for key in ("count", "digest")}
           and chain.get("pending") == pending and chain.get("sqlArtifactSha256") == job["sqlArtifactSha256"]
           and digest(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode()) == job["sqlArtifactSha256"],
           "P600_FRONTEND_CHAIN_IDENTITY_MISMATCH")
    demand(len(tags) == len(set(tags)) and len(pending) >= len(historical_pending) > 0
           and tags[-len(pending):] == pending and pending[:len(historical_pending)] == historical_pending
           and all(re.fullmatch(r"[0-9a-f]{64}", entry["hash"]) and type(entry["folderMillis"]) is int for entry in entries)
           and all(left["folderMillis"] < right["folderMillis"] for left, right in zip(entries, entries[1:])),
           "P600_PENDING_FRONTEND_LINEAGE_CHANGED")


def verify_restored_prefix(actual, witness):
    return all(actual.get(key) == witness["lineage"][key] for key in ("count", "digest"))


def pg(sql):
    return release.command(["docker", "exec", "--user", "postgres", CLUSTER, "psql",
                            "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", sql], release.SAFE_ENV)


def require_window(config):
    demand(timestamp(config["windowStartUtc"]) <= datetime.now(timezone.utc) < timestamp(config["windowEndUtc"]),
           "P600_OUTSIDE_AUTHORIZED_WINDOW")


def verify_drain(control, config, project_state):
    drain = migrate.read_json(control, "drain.json")
    demand(drain.get("releaseId") == config["releaseId"] and drain.get("environment") == "production"
           and drain.get("productionDeploymentId") == project_state["productionDeploymentId"]
           and vercel.schedules_paused(project_state)
           and type(drain.get("activeOperations")) is int and drain["activeOperations"] == 0
           and type(drain.get("uncertainOperations")) is int and drain["uncertainOperations"] == 0
           and drain.get("intakeDurable") is True and drain.get("settlementHeld") is True, "P600_DRAIN_NOT_VERIFIED")
    observed = timestamp(drain["observedAtUtc"])
    demand(timestamp(config["windowStartUtc"]) <= observed <= datetime.now(timezone.utc), "P600_DRAIN_WINDOW_MISMATCH")
    for name in AUTHORITY_EVIDENCE:
        raw = migrate.read_input(control, f"{name}.json")
        demand(drain.get("evidence", {}).get(name) == digest(raw), "P600_DRAIN_EVIDENCE_MISMATCH")
    return drain


def run(args):
    candidate, jobs, config, witness = plan(args.bundle, args.control)
    migration_plan = migrate.execute(args.bundle, args.results)
    if not args.apply:
        return {"status": "P600_HELD_PLAN", "host": HOST, "migration": migration_plan,
                "sources": {name: config["sources"][name]["mode"] for name in SERVICES},
                "restoreWitnessSha256": config["restoreWitnessSha256"], "frontendChainSha256": config["frontendChainSha256"]}
    demand(args.confirm == f'production/{candidate["releaseId"]}', "EXPLICIT_OPERATOR_CONFIRMATION_REQUIRED")
    require_window(config)
    release.assert_host(config)
    migrate.private_directory(args.control)
    demand(CA.is_file() and not CA.is_symlink() and digest(CA.read_bytes()) == config["postgresCaSha256"],
           "P600_POSTGRES_CA_MISMATCH")
    demand(pg("select system_identifier from pg_control_system()") == SYSTEM_ID, "P600_POSTGRES_SYSTEM_MISMATCH")
    demand(pg("select (current_setting('ssl')='on' and current_setting('archive_mode')='on' and not pg_is_in_recovery())::int") == "1",
           "P600_POSTGRES_TLS_OR_ARCHIVE_DISABLED")
    role_names = {name: f"lash_her_{name}_production_migration" for name in SERVICES}
    armed = False

    def suspended(selected, attempt):
        nonlocal armed
        require_window(config)
        demand(selected == candidate and migrate.make_plan(args.bundle) == (candidate, jobs), "P600_RELEASE_BUNDLE_CHANGED")
        provider = vercel.Client(os.environ.get("VERCEL_TOKEN"))
        project_id = vercel.PROJECTS["production"]
        scheduler = vercel.project_state(provider, project_id)
        drain = verify_drain(args.control, config, scheduler)
        migrate.write_json(attempt, "p600-drain.json", {
            "observedAtUtc": drain["observedAtUtc"], "evidence": drain["evidence"],
            "productionDeploymentId": scheduler["productionDeploymentId"],
        })
        migrate.suspend_runtime("production", release.SAFE_ENV)
        held = pg("select count(*) from pg_roles where not rolcanlogin and rolname "
                  "~ '^lash_her_(frontend|course|community)_production_(runtime|migration)$'")
        demand(held == "6", "P600_DESTINATION_ROLES_NOT_HELD")
        for service in SERVICES:
            require_window(config)
            if config["sources"][service]["mode"] == "empty-bootstrap":
                continue  # The existing migration image independently verifies schema and journal emptiness.
            source = args.sources / service
            head = release.command(["git", "-C", str(source), "rev-parse", "HEAD"], release.SAFE_ENV)
            demand(head == selected["sources"][service]["commit"], "P600_SOURCE_CHECKOUT_MISMATCH")
            dirty = release.command(["git", "-C", str(source), "status", "--porcelain", "--", "drizzle"], release.SAFE_ENV)
            demand(not dirty, "P600_MIGRATION_SOURCE_DIRTY")
            names = {**release.SAFE_ENV, "P600_SOURCE_DATABASE_URL": os.environ.get(f"P600_{service.upper()}_SOURCE_DATABASE_URL", "")}
            if "caSha256" in config["sources"][service]:
                ca_name = f"source-{service}-ca.pem"
                demand(digest(migrate.read_input(args.control, ca_name)) == config["sources"][service]["caSha256"],
                       "P600_SOURCE_CA_MISMATCH")
                names["P600_SOURCE_CA_FILE"] = str((args.control / ca_name).resolve())
            result = json.loads(release.command(["node", str(ROOT / "ops/platform/production-db-copy.mjs"), "--final-copy",
                                                 service, str(source), str(args.control / "cutover.json"), args.confirm],
                                                names, timeout=1800))
            demand(result.get("status") == "PRODUCTION_FINAL_COPY_VERIFIED_HELD" and result.get("service") == service
                   and result.get("writersResumed") is False, "P600_FINAL_COPY_RESULT_REQUIRED")
            demand(result["lineage"]["pending"] == jobs[service]["job"]["target"]["approvedPendingTags"],
                   "P600_FINAL_COPY_PENDING_CHAIN_CHANGED")
            if service == "frontend":
                demand(verify_restored_prefix(result["lineage"], witness), "P600_SOURCE_JOURNAL_CHANGED_SINCE_RESTORE")
            migrate.write_json(attempt, f"p600-final-copy-{service}.json", result)
        require_window(config)
        demand(vercel.project_state(provider, project_id) == scheduler, "P600_VERCEL_SCHEDULE_CHANGED")
        # Mark before the single server-side transaction in case the client
        # loses its response after commit. Cleanup runs under the release lock.
        armed = True
        pg("BEGIN; " + " ".join(f"ALTER ROLE {role} LOGIN CONNECTION LIMIT 1;" for role in role_names.values()) + " COMMIT")
        return {"status": "FRONTEND_PRODUCERS_SUSPENDED", "environment": "production", "projectId": project_id}

    def disarm():
        nonlocal armed
        if armed:
            pg("BEGIN; " + " ".join(f"ALTER ROLE {role} NOLOGIN;" for role in role_names.values()) + " COMMIT")
            armed = False
            demand(pg("select count(*) from pg_stat_activity where usename "
                      "~ '^lash_her_(frontend|course|community)_production_migration$'") == "0",
                   "P600_MIGRATION_SESSION_STILL_ACTIVE")

    result = migrate.execute(args.bundle, args.results, True, args.confirm, docker_env=release.SAFE_ENV,
                             before_frontend_migration=suspended, production_postgres_ca=CA,
                             close_production_migration_logins=disarm)
    return {"status": "P600_PRODUCTION_DATABASES_VERIFIED_HELD", "migration": result, "trafficAuthorized": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bundle", "control", "sources", "results"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm")
    args = parser.parse_args()
    try:
        print(json.dumps(run(args), indent=2))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        message = str(error)
        print(message if re.fullmatch(r"[A-Z0-9_]{1,90}", message) else "P600_STOPPED_REVIEW_PRIVATE_RECEIPTS",
              file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
