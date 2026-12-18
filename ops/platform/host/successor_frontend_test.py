from datetime import datetime, timedelta, timezone
import hashlib
import json
import unittest
from unittest.mock import patch

from successor_frontend import (FLAGS, HOST, PROJECT, promoted_relay_owners, runtime_environment,
                                select_standby_relay_proof, stage_frontend, standby_relay_lane, verify_staged_probe, vercel)


class SuccessorFrontendTest(unittest.TestCase):
    def test_relay_lane_alternates_across_successful_promotions(self):
        a, b = "a" * 64, "b" * 64
        ah, bh = (hashlib.sha256(proof.encode()).hexdigest() for proof in (a, b))
        expires = (datetime.now(timezone.utc) + timedelta(hours=3)).isoformat()
        entries = [{"sha256": digest, "expiresAt": expires} for digest in (ah, bh)]
        runtime = {"serving": {"id": "dpl_first"}, "standby": {"id": "dpl_old"}}
        owners = {"serving": {"deploymentId": "dpl_first", "proofSha256": ah},
                  "standby": {"deploymentId": "dpl_old", "proofSha256": bh}}
        self.assertEqual(standby_relay_lane(entries, owners, runtime, b), bh)
        self.assertEqual(select_standby_relay_proof(entries, owners, runtime, [a, b]), b)
        incoming = {"id": "dpl_next"}
        updated = promoted_relay_owners(owners, runtime["serving"], incoming)
        after = {"serving": incoming, "standby": runtime["serving"]}
        self.assertEqual(standby_relay_lane(entries, updated, after, a), ah)
        self.assertEqual(select_standby_relay_proof(entries, updated, after, [a, b]), a)
        with self.assertRaisesRegex(ValueError, "INSTALLED_RELAY_LANE"):
            select_standby_relay_proof(entries, updated, after, [b, b])
        with self.assertRaisesRegex(ValueError, "STANDBY_RELAY_LANE"):
            standby_relay_lane(entries, updated, after, b)
        with self.assertRaisesRegex(ValueError, "CURRENT_RELAY_LANE"):
            standby_relay_lane(entries, owners, after, a)

    def test_probe_requires_anonymous_denial_runtime_feature_controls_and_fresh_challenge(self):
        commit, proof, secret = "c" * 40, "a" * 64, "b" * 64
        dsn = f"postgresql://lash_her_frontend_production_runtime:owned-fake@{HOST}:5432/lash_her_frontend_production?sslmode=verify-full&channel_binding=require"
        values, target, producer = runtime_environment(commit, "d" * 64, dsn, proof, "-----BEGIN CERTIFICATE-----\nfixture", secret, 12)
        self.assertTrue(all(values[flag] == "false" for flag in FLAGS))
        with self.assertRaisesRegex(ValueError, "RUNTIME_BINDINGS"):
            runtime_environment(commit, "d" * 64, dsn.replace(HOST, "wrong.invalid"), proof,
                                "-----BEGIN CERTIFICATE-----\nfixture", secret, 12)
        identity = {"producerSha256": producer, "url": "https://owned-release.vercel.app", "commit": commit}
        binding = {"sources": {"frontend": {"commit": commit}}}
        missing, bypassed = False, False

        def fetch(url, headers):
            if url.endswith("/"):
                self.assertEqual(headers, {})
                return (200 if bypassed else 401), b""
            self.assertEqual(headers["Authorization"], "Bearer " + secret)
            self.assertEqual(headers["x-vercel-protection-bypass"], "owned")
            return 200, json.dumps({"version": 1, "status": "FRONTEND_PRODUCTION_SUCCESSOR_READY",
                "challenge": "wrong" if missing else headers["x-lash-release-challenge"], "environment": "production",
                "projectId": PROJECT, "sourceCommit": commit, "featureControls": dict.fromkeys(FLAGS, False),
                "writerAdmissionBinding": {"mode": "enforce", "targetSha256": target["targetSha256"],
                    "producerSha256": producer, "sourceCommit": commit, "roleName": target["user"]}}).encode()

        verify_staged_probe(identity, binding, target, secret, "owned", fetch)
        missing = True
        with self.assertRaisesRegex(ValueError, "RUNTIME_PROBE"):
            verify_staged_probe(identity, binding, target, secret, "owned", fetch)
        bypassed = True
        with self.assertRaisesRegex(ValueError, "IS_PUBLIC"):
            verify_staged_probe(identity, binding, target, secret, "owned", fetch)

    def test_adopts_exact_qualified_deployment_with_get_only_and_refuses_substitutions(self):
        commit, producer, release = "c" * 40, "a" * 64, "p1-16-1"
        prior = {"id": "dpl_prior", "commit": "b" * 40, "producerSha256": "b" * 64}
        standby = {"id": "dpl_standby", "commit": "a" * 40, "producerSha256": "c" * 64}
        candidate = {"id": "dpl_exact", "commit": commit, "producerSha256": producer}
        routes = {"lashher.com": prior["id"], "lash-her-frontend.vercel.app": prior["id"]}
        runtime = {"serving": prior, "standby": standby, "aliases": routes, "epoch": 11}
        environment = {"APP_ENV": "production", "LASH_RELEASE_PROBE_SECRET": "synthetic-only"}
        config = hashlib.sha256(json.dumps(environment, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

        def artifact(identity, original_release):
            return {"deployment": identity, "releaseId": original_release, "immutableExecutableSha256": "d" * 64,
                    "buildAttestationSha256": "e" * 64, "runtimeConfigSha256": config}

        qualified = {"current": artifact(candidate, release), "predecessor": artifact(prior, "p1-11-1")}
        provider = {}
        for row in [*qualified.values(), artifact(standby, "p1-10-1")]:
            deployment = row["deployment"]
            provider[deployment["id"]] = {"id": deployment["id"], "projectId": PROJECT, "ownerId": vercel.TEAM,
                "target": "production", "readyState": "READY", "readySubstate": "STAGED", "aliasAssigned": False,
                "url": "owned-release.vercel.app", "alias": [], "public": False, "gitSource": {
                    "type": "github", "repoId": vercel.REPOSITORY_ID, "sha": deployment["commit"]},
                "meta": {"lashReleaseId": row["releaseId"], "lashExecutableSha256": row["immutableExecutableSha256"],
                         "lashBuildAttestationSha256": row["buildAttestationSha256"], "lashRuntimeConfigSha256": config}}

        class Client:
            def request(self, method, path):
                if method != "GET":
                    raise AssertionError(method)
                return provider[path.split("/")[3].split("?")[0]]

        writer = {"bound": True, "epoch": 11, "active": [prior["producerSha256"]], "incomingEnabled": False}
        plan = {"runtime": runtime, "frontendExecutables": qualified}
        binding = {"releaseId": release, "sources": {"frontend": {"commit": commit}}}
        saved = []

        def adopt(env=environment):
            return stage_frontend(Client(), None, binding, plan, env,
                {"targetSha256": "f" * 64, "database": "owned"}, producer, "owned", "owned", lambda: None,
                observe=lambda *_: json.dumps(writer), save=lambda _, name, value: saved.append((name, value)))

        with patch("successor_frontend.vercel.promotion_state", return_value={
                "productionDeploymentId": prior["id"], "cronsEnabled": True, "aliasJob": None}), \
             patch("successor_frontend.vercel._project", return_value={
                 "ssoProtection": {"deploymentType": "all"}, "oidcTokenConfig": {"enabled": True, "issuerMode": "team"}}), \
             patch("successor_frontend.aliases", return_value=routes), patch("successor_frontend.verify_staged_probe") as probe:
            self.assertEqual(adopt()["incoming"], candidate)
            self.assertEqual(probe.call_args.args[0]["id"], candidate["id"])
            with self.assertRaisesRegex(ValueError, "FRONTEND_CONFIGURATION"):
                adopt({**environment, "APP_ENV": "staging"})
            provider[candidate["id"]]["readySubstate"] = "PROMOTED"
            with self.assertRaisesRegex(ValueError, "EXECUTABLE_DIFFERS"):
                adopt()
            provider[candidate["id"]]["readySubstate"] = "STAGED"
            provider[prior["id"]]["meta"]["lashExecutableSha256"] = "f" * 64
            with self.assertRaisesRegex(ValueError, "EXECUTABLE_DIFFERS"):
                adopt()
            self.assertEqual(len(saved), 1)


if __name__ == "__main__":
    unittest.main()
