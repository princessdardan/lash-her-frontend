from hashlib import sha256
import json
import unittest

from qualification_target_profile import resolve_qualification_target_profile, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE
import release_test
from successor_bundle_check import check, materialize, IMAGES, POSTGRES, SERVICES, VERCEL


class SuccessorBundleTest(unittest.TestCase):
    def setUp(self):
        fixture = release_test.RuntimeReleaseTests()
        fixture.setUp()
        self.addCleanup(fixture.tearDown)
        self.root, self.inputs, self.machine = fixture.root, fixture.bundle, "1" * 32
        self.candidate = fixture.fixture.release
        fixture.fixture.add_frontend()
        fixture.configuration.rename(self.root / "configuration")
        self.candidate["releaseId"] = "p1-101-1"
        self.candidate["approval"] = {"state": "pending", "approvedAt": None, "operator": "Dardan",
                                      "environment": "staging", "releaseId": "p1-101-1"}
        jobs = fixture.fixture.jobs
        phase = {"contractPhase": "p2", "phase2ContractManifestSha256": "sha256:" + "2" * 64}
        self.candidate.update(phase)
        self.candidate["frontendMigration"].update(phase)
        self.binding = {"releaseId": "p1-101-1", "contractSha256": self.candidate["contractManifestSha256"],
                        "phase2ContractSha256": phase["phase2ContractManifestSha256"],
                        "sources": self.candidate["sources"], "images": {name: self.candidate["artifacts"][name]["image"] for name in IMAGES},
                        "launchNonce": "4" * 32, "acceptanceSha256": "5" * 64}
        self.native = {}
        for name in SERVICES:
            job = jobs[name]
            job.update(**phase, environment="production", releaseId="p1-101-1", recoveryRef=f"verified/{name}")
            job["target"].update(environment="production", host=POSTGRES, database=f"lash_her_{name}_production",
                                 user=f"lash_her_{name}_production_migration", serverMajor=18, allowEmptyBootstrap=False)
            receipt = {**phase, **{key: job[key] for key in ("sourceCommit", "migrationImageDigest", "schemaBaselineSha256")},
                       "status": "DATABASE_VERIFIED", "environment": "staging", "releaseId": "p1-101-1",
                       "trafficAuthorized": False}
            if name == "frontend":
                job["target"]["approvedPendingTags"] = []
                receipt.update(service="frontend", sqlArtifactSha256=job["sqlArtifactSha256"], target={"host": "staging.example.invalid"},
                               contractManifestSha256=job["contractManifestSha256"], schemaVerified=True, runtimeRoleVerified=True)
                terminal = {**receipt, "phase": "database-receipt"}
                job["stagingVerification"] = {"database": receipt, "terminal": terminal}
            else:
                receipt.update(service=job["target"]["service"], runtimeImageDigest=job["runtimeImageDigest"],
                               contractSha256=job["contractSha256"], artifactSha256=job["target"]["artifactSha256"])
                terminal = {**phase, "status": "DATABASE_VERIFIED", "trafficAuthorized": False}
                job["stagingVerification"] = {**phase, "receiptRef": f"staging/{name}", **{key: receipt[key] for key in
                    ("sourceCommit", "migrationImageDigest", "runtimeImageDigest", "contractSha256", "artifactSha256")}}
            self.add(f"staging/{name}/database-receipt.json", receipt)
            self.add(f"staging/{name}/job-outcome.json", terminal)
        fixture.fixture.save()
        self.add("staging/acceptance.json", {**phase, "status": "STAGING_VERIFIED", "environment": "staging",
            "contractManifestSha256": self.binding["contractSha256"], "sources": self.candidate["sources"], "artifacts": self.candidate["artifacts"],
            "checks": dict.fromkeys(("application-smoke", "workload-oidc", "worker-recovery", "database-lineage"), "passed")})
        self.add("recovery.json", {"environment": "production", "operator": "Dardan", "databases": {name: {
            "host": POSTGRES, "database": f"lash_her_{name}_production", "backupRef": "verified/fixture",
            "restoreRehearsalRef": "restored/fixture"} for name in SERVICES}})
        for name, updates in (("runtime.json", {"environment": "production", "releaseId": "p1-101-1"}),
                              ("gateway.json", {"appEnv": "production", "projectId": VERCEL})):
            file = self.root / "configuration" / name
            file.write_text(json.dumps({**json.loads(file.read_bytes()), **updates}))
        profile = dict(STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE)
        self.candidate["version"] = 3
        self.candidate["workload"] = {"projectId": resolve_qualification_target_profile(profile)["frontend"]["projectId"],
                                      "environment": "production"}
        for record in (self.candidate, *(self.candidate[name] for name in
                ("sourceApproval", "integration", "workload", "approval", "frontendMigration")), *self.candidate["sources"].values()):
            record["qualificationTargetProfile"] = profile
        self.candidate_bytes = json.dumps(self.candidate).encode()
        self.binding["candidateSha256"] = sha256(self.candidate_bytes).hexdigest()
        self.staging = {"kind": "accepted-staging-bundle-inputs", "version": 1, "releaseId": "p1-101-1",
                        "stagingReceiptSha256": "6" * 64, **{key: self.binding[key] for key in
                            ("candidateSha256", "acceptanceSha256", "launchNonce")}}
        self.inputs.rename(self.root / "native-operator-inputs")
        self.inputs = self.root / "native-operator-inputs"

    def add(self, name, value):
        raw = (json.dumps(value, indent=2) + "\n").encode()
        path = self.inputs / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        self.native[name] = raw

    def assemble(self):
        return materialize(self.binding, self.machine, self.root, self.candidate_bytes, self.staging, self.inputs)

    def test_exact_plan_uses_existing_operator_validator_and_native_receipts(self):
        plan = self.assemble()
        self.assertEqual(plan, check(self.binding, self.machine, self.root))
        self.assertEqual(plan["pending"]["frontend"], [])
        bundle = self.root / "bundle"
        self.assertTrue(all((bundle / name).read_bytes() == raw for name, raw in self.native.items()))
        carrier = json.loads((bundle / "release.candidate.json").read_bytes())
        self.assertEqual(carrier["approval"]["state"], "pending")
        self.assertEqual(carrier["successorInputs"]["candidateSha256"], self.binding["candidateSha256"])
        self.assertEqual(json.loads(self.candidate_bytes)["qualificationTargetProfile"], dict(STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE))
        with self.assertRaisesRegex(ValueError, "EXCLUSIVE_BUNDLE"):
            self.assemble()

    def test_synthetic_migration_receipts_cannot_materialize_a_bundle(self):
        self.add("staging/course/database-receipt.json", {"applied": 24, "image": self.binding["images"]["courseMigration"]})
        with self.assertRaises(ValueError):
            self.assemble()
        self.assertFalse((self.root / "bundle").exists())

    def test_frontend_terminal_mismatch_preserves_no_bundle(self):
        original = json.loads((self.inputs / "staging/frontend/job-outcome.json").read_bytes())
        self.add("staging/frontend/job-outcome.json", {**original, "sourceCommit": "b" * 40})
        with self.assertRaisesRegex(ValueError, "FRONTEND_NATIVE_STAGING_RECEIPT"):
            self.assemble()
        self.assertFalse((self.root / "bundle").exists())


if __name__ == "__main__":
    unittest.main()
