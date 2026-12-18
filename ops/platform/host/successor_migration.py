"""Run the reviewed migration images on the active successor under its retained release lock."""

from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import time
from urllib.parse import unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import migrate
import release
import successor_bundle_check


ROOT = Path("/var/lib/lash-her/automatic-production")
LOCK = Path("/run/lock/lash-her-release.lock")
CERTIFICATE = Path("/etc/lash-her/production-postgres/tls/ca.pem")
SERVICES = ("frontend", "course", "community")
CLUSTER = "7711592703488815152"
HOST = "postgres.production.lashher.internal"
ROLE_PATTERN = "^lash_her_(frontend|course|community)_production_"
demand = migrate.demand


def retained_lock(fd, location=LOCK):
    own = os.fstat(fd)
    live = location.lstat()
    demand(own.st_uid == live.st_uid == 0 and live.st_nlink == 1 and stat.S_ISREG(live.st_mode)
           and not live.st_mode & 0o022 and (own.st_dev, own.st_ino) == (live.st_dev, live.st_ino),
           "SUCCESSOR_RETAINED_LOCK_IDENTITY_REQUIRED")
    independent = os.open(location, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        try:
            fcntl.flock(independent, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        else:
            raise ValueError("SUCCESSOR_EXISTING_EXCLUSIVE_LOCK_REQUIRED")
    finally:
        os.close(independent)


def query(database, sql):
    return release.command(["docker", "exec", "-u", "postgres", "lash-her-production-postgres", "psql",
                            "-XAtq", "-v", "ON_ERROR_STOP=1", "-d", database, "-c", sql], release.SAFE_ENV, 15)


class SuccessorMigrationScope:
    def __init__(self, descriptor, directory, binding, planned, runtime, compatibility, bundle_plan, ca_sha256,
                 *, read_database=query, verify_lock=retained_lock, certificate=CERTIFICATE, monotonic=time.monotonic):
        self.descriptor = descriptor
        self.directory = directory
        self.binding = binding
        self.planned = planned
        self.runtime = runtime
        self.compatibility = compatibility
        self.bundle_plan = bundle_plan
        self.certificate = certificate
        self.ca_sha256 = ca_sha256
        self._query = read_database
        self._verify_lock = verify_lock
        self._monotonic = monotonic
        self.deadline = monotonic() + 225
        self.armed = False

    def verify(self):
        self._verify_lock(self.descriptor)
        demand(not self.certificate.is_symlink() and self.certificate.is_file()
               and hashlib.sha256(self.certificate.read_bytes()).hexdigest() == self.ca_sha256,
               "SUCCESSOR_PRIVATE_POSTGRES_CA_CHANGED")

    def run(self, argv, *, timeout, **options):
        self.verify()
        budget = self.deadline - self._monotonic()
        if budget <= 0:
            raise TimeoutError("Successor migration work deadline reached")
        return subprocess.run(argv, timeout=min(timeout, budget), **options)

    def cleanup(self, container, environment):
        # Deliberately outside the work budget. Only the exact disposable
        # migration container may be removed while the inherited lock is held.
        self._verify_lock(self.descriptor)
        migrate.cleanup_migration_container(subprocess.run, container, environment)

    def verify_cached_image(self, image):
        result = self.run(["docker", "image", "inspect", "--platform", "linux/amd64", image],
                          timeout=8, check=True, capture_output=True, text=True, env=release.SAFE_ENV)
        records = json.loads(result.stdout)
        demand(len(records) == 1 and image in records[0].get("RepoDigests", []) and
               records[0].get("Os") == "linux" and records[0].get("Architecture") == "amd64",
               "SUCCESSOR_CACHED_MIGRATION_IMAGE_REQUIRED")

    def validate_release(self, selected, jobs):
        self.verify()
        demand(selected["environment"] == "production" and selected["releaseId"] == self.binding["releaseId"]
               and set(jobs) == set(self.planned) == set(SERVICES) and self.planned["frontend"]["pending"] == [],
               "SUCCESSOR_READ_ONLY_FRONTEND_SCOPE_REQUIRED")
        for name, info in jobs.items():
            target = info["job"]["target"]
            planned = self.planned[name]
            demand(target["host"] == HOST and target["database"] == planned["database"] == f"lash_her_{name}_production"
                   and target["port"] == 5432 and target["serverMajor"] == 18 and target["allowEmptyBootstrap"] is False
                   and target["user"] == f"lash_her_{name}_production_migration"
                   and info["image"] == self.binding["images"][f"{name}Migration"]
                   and info["job"]["sourceCommit"] == self.binding["sources"][name]["commit"]
                   and info["job"]["schemaBaselineSha256"] == planned["schemaBaselineSha256"]
                   and target["approvedPendingTags"] == [item["tag"] for item in planned["pending"]]
                   and all(item["compatibility"] == "backward-compatible" for item in planned["pending"]),
                   "SUCCESSOR_MIGRATION_EXACT_TARGET_SCOPE_REQUIRED")
        state = self.directory.parent.parent / self.binding["releaseId"]
        commitment = migrate.read_json(state, "commitment.json")
        installed = migrate.read_json(state, "native-bundle-installed.json") if commitment.get("nativeAuthority") else {}
        native = successor_bundle_check.committed_native_bundle(self.directory, self.binding, commitment, installed)
        if native is not None:
            demand(installed["bundlePlanSha256"] == self.bundle_plan and self.compatibility == migrate.file_hash(
                migrate.read_input(self.directory, "forward-compatibility.json")), "SUCCESSOR_NATIVE_COMPATIBILITY_CHANGED")
        demand(successor_bundle_check.check(self.binding, (Path("/etc/machine-id").read_text().strip()), self.directory, native_bundle=native)
               ["planSha256"] == self.bundle_plan, "SUCCESSOR_REVIEWED_BUNDLE_CHANGED")

    def check_active(self, *, expect_closed):
        self.verify()
        result = json.loads(self._query("postgres", f"""BEGIN READ ONLY; SET LOCAL statement_timeout = '5s';
            SELECT json_build_object('id', (SELECT system_identifier::text FROM pg_control_system()),
              'major', current_setting('server_version_num')::int / 10000, 'ssl', current_setting('ssl'),
              'inRecovery', pg_is_in_recovery(), 'runtime', (SELECT count(*) FROM pg_roles
                WHERE rolname ~ '{ROLE_PATTERN}runtime$' AND rolcanlogin AND NOT (rolsuper OR rolbypassrls)),
              'migration', (SELECT count(*) FROM pg_authid WHERE rolname ~ '{ROLE_PATTERN}migration$'
                AND rolcanlogin = {str(not expect_closed).lower()} AND NOT
                (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
                AND rolpassword LIKE 'SCRAM-SHA-256$%'),
              'sessions', (SELECT count(*) FROM pg_stat_activity WHERE usename ~ '{ROLE_PATTERN}migration$'));
            COMMIT;"""))
        demand(result == {"id": CLUSTER, "major": 18, "ssl": "on", "inRecovery": False, "runtime": 3, "migration": 3, "sessions": 0},
               "SUCCESSOR_ACTIVE_PRODUCTION_DATABASE_SCOPE_REFUSED")
        current = json.loads(self._query("lash_her_frontend_production", """BEGIN READ ONLY;
            SELECT json_build_object('epoch',c.epoch,'newWork',c.new_work,'recovery',c.recovery,
             'writers',(SELECT json_agg(json_build_array(p.producer_sha256,p.source_sha)) FROM frontend_admission.producers p WHERE p.enabled))
             FROM frontend_admission.control c WHERE c.singleton; COMMIT;"""))
        demand(current == {"epoch": self.runtime["epoch"], "newWork": True, "recovery": True,
                           "writers": [[self.runtime["serving"]["producerSha256"], self.runtime["serving"]["commit"]]]},
               "SUCCESSOR_FRONTEND_WRITER_CHANGED")

    def arm(self, credentials):
        self.check_active(expect_closed=True)
        for name, value in credentials.items():
            target = urlsplit(value)
            demand(target.scheme in ("postgresql", "postgres") and target.hostname == HOST and (target.port or 5432) == 5432
                   and unquote(target.path) == f"/lash_her_{name}_production"
                   and unquote(target.username or "") == f"lash_her_{name}_production_migration"
                   and target.password and not target.fragment and target.query == "sslmode=verify-full",
                   "SUCCESSOR_SCOPED_PRODUCTION_CREDENTIAL_REQUIRED")
        demand(set(credentials) == set(SERVICES), "SUCCESSOR_THREE_MIGRATION_CREDENTIALS_REQUIRED")
        self.armed = True  # Also close on an ambiguous server response.
        expires = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(timespec="seconds")
        edits = " ".join(f"ALTER ROLE lash_her_{name}_production_migration LOGIN CONNECTION LIMIT 1 VALID UNTIL '{expires}';"
                         for name in SERVICES)
        self._query("postgres", "BEGIN; SET LOCAL lock_timeout = '3s'; " + edits + " COMMIT;")
        self.check_active(expect_closed=False)

    def close(self):
        if not self.armed:
            return
        # Deny new connections before checking existing sessions. Even after a
        # lost response, the retained ticket remains held and cannot be replayed.
        self._verify_lock(self.descriptor)
        edits = " ".join(f"ALTER ROLE lash_her_{name}_production_migration NOLOGIN;" for name in SERVICES)
        self._query("postgres", "BEGIN; SET LOCAL lock_timeout = '3s'; " + edits + " COMMIT;")
        self.check_active(expect_closed=True)
        self.armed = False


def execute(binding, migration, runtime, compatibility, bundle_plan):
    release_id = binding["releaseId"]
    demand(re.fullmatch(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}", release_id) and
           all(re.fullmatch(r"[a-f0-9]{64}", value) for value in (compatibility, bundle_plan)),
           "SUCCESSOR_EXACT_APPROVED_MIGRATION_REQUIRED")
    directory = ROOT / "releases" / release_id
    for path in (ROOT, directory.parent, directory, directory / "bundle", directory / "results"):
        migrate.private_directory(path)
    intent = migrate.read_json(ROOT / release_id, "migrations-intent.json")
    commitment = migrate.read_json(ROOT / release_id, "commitment.json")
    demand(intent["releaseId"] == commitment["releaseId"] == release_id and
           intent["requestSha256"] == commitment["requestSha256"] and
           re.fullmatch(r"[a-f0-9]{64}", intent["requestSha256"]), "SUCCESSOR_DURABLE_MIGRATION_INTENT_REQUIRED")
    config = migrate.read_json(Path("/etc/lash-her/automatic-production"), "operator.json")
    machine = Path("/etc/machine-id").read_text().strip()
    demand(config["machineIdSha256"] == hashlib.sha256(machine.encode()).hexdigest(),
           "SUCCESSOR_MACHINE_ID_CHANGED")
    scope = SuccessorMigrationScope(3, directory, binding, migration, runtime, compatibility, bundle_plan, config["postgresCaSha256"])
    scope.verify()
    release.assert_host({"hostMachineId": machine})
    return migrate.execute(directory / "bundle", directory / "results", True, f"production/{release_id}",
                           docker_env=release.SAFE_ENV, _successor_scope=scope)


if __name__ == "__main__":
    try:
        demand(sys.argv[1:] == [] and os.geteuid() == 0 and
               os.environ.get("LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED") == "true", "SUCCESSOR_MIGRATIONS_DISABLED")
        raw = sys.stdin.buffer.read(96_001)
        demand(len(raw) < 96_001, "SUCCESSOR_MIGRATION_REQUEST_TOO_LARGE")
        values = json.loads(raw)
        def interrupted(signum, _frame):
            raise SystemExit(130 if signum == signal.SIGINT else 143)
        signal.signal(signal.SIGINT, interrupted)
        signal.signal(signal.SIGTERM, interrupted)
        signal.signal(signal.SIGHUP, interrupted)
        from successor_migration import execute as run
        print(json.dumps(run(values["binding"], values["migration"], values["runtime"],
                             values["compatibility"], values["bundlePlan"]), separators=(",", ":")))
    except Exception:
        print("Scoped successor migration refused or requires reconciliation", file=sys.stderr)
        raise SystemExit(1) from None
