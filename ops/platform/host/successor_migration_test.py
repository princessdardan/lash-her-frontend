import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import migrate
import successor_bundle_check_test
from successor_migration import CLUSTER, HOST, SERVICES, SuccessorMigrationScope


class SuccessorMigrationTest(unittest.TestCase):
    def test_interruption_cleans_exact_container_and_closes_logins_in_the_retained_attempt(self):
        fixture = successor_bundle_check_test.SuccessorBundleTest()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        fixture.assemble()
        root = fixture.root
        cert = root / "ca.pem"
        cert.write_bytes(b"owned fixture ca")
        for exception in (subprocess.TimeoutExpired("owned docker fixture", 1), SystemExit(143)):
            results = Path(tempfile.mkdtemp(prefix="scope-results-", dir=root))
            descriptor = os.open(root / "scope.lock", os.O_CREAT | os.O_RDWR, 0o600)
            login, commands, ended = False, [], []
            writer = {"epoch": 11, "serving": {"producerSha256": "1" * 64, "commit": "a" * 40}}

            def query(database, sql):
                nonlocal login
                if "ALTER ROLE" in sql:
                    login = " LOGIN " in sql
                    commands.append("open" if login else "close")
                    return ""
                if database == "postgres":
                    return json.dumps({"id": CLUSTER, "major": 18, "ssl": "on", "inRecovery": False,
                                       "runtime": 3, "migration": 3, "sessions": 0})
                return json.dumps({"epoch": 11, "newWork": True, "recovery": True, "writers": [["1" * 64, "a" * 40]]})

            scope = SuccessorMigrationScope(descriptor, root, fixture.binding, {}, writer, "a" * 64, "b" * 64,
                    hashlib.sha256(cert.read_bytes()).hexdigest(), read_database=query, verify_lock=lambda fd: self.assertEqual(fd, descriptor),
                    certificate=cert)
            credentials = {migrate.credential_names(name, "production")[0]:
                f"postgresql://lash_her_{name}_production_migration:only-owned-test@{HOST}:5432/lash_her_{name}_production?sslmode=verify-full"
                for name in SERVICES}

            def docker(argv, **_options):
                if "--execute" in argv:
                    self.assertTrue(login)
                    self.assertIn("--pull", argv)
                    self.assertIn("172.29.60.20", argv)
                    raise exception
                return subprocess.CompletedProcess(argv, 0)

            try:
                with (
                    patch.dict(os.environ, credentials),
                    patch.object(scope, "validate_release"),
                    patch.object(scope, "verify_cached_image"),
                    patch.object(scope, "run", side_effect=docker),
                    patch.object(migrate, "cleanup_migration_container", side_effect=lambda _runner, name, _env: ended.append(name)),
                    patch.object(migrate, "suspend_runtime", side_effect=AssertionError("must keep current runtime live")),
                ):
                    with self.assertRaises(type(exception)):
                        migrate.execute(root / "bundle", results, True, "production/p1-101-1", _successor_scope=scope)
                self.assertFalse(login)
                self.assertEqual(commands, ["open", "close"])
                self.assertIn("lash-migrate-frontend-p1-101-1", ended)
                outcome = json.loads((results / "p1-101-1" / "migration-outcome.json").read_text())
                self.assertEqual(outcome["status"], "FAILED_REQUIRES_REVIEW")
                self.assertEqual(outcome["stoppedRuntimeContainers"], [])
                os.fstat(descriptor)
            finally:
                os.close(descriptor)

    def test_work_budget_never_grants_unbounded_container_time(self):
        seconds = [0]
        scope = SuccessorMigrationScope(3, None, {}, {}, {}, "", "", "", monotonic=lambda: seconds[0])
        with patch.object(scope, "verify"), patch("successor_migration.subprocess.run") as subprocess_run:
            seconds[0] = 220
            scope.run(["docker", "owned-fixture"], timeout=1260)
            self.assertEqual(subprocess_run.call_args.kwargs["timeout"], 5)
            seconds[0] = 225
            with self.assertRaises(TimeoutError):
                scope.run(["docker", "owned-fixture"], timeout=1260)
            self.assertEqual(subprocess_run.call_count, 1)


if __name__ == "__main__":
    unittest.main()
