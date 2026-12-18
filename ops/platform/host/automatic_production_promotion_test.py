import unittest

import automatic_production_promotion as promotion


PROJECT = promotion.PROJECT
PREVIOUS, TARGET = "dpl_Previous", "dpl_Target"
PRIOR = {"id": PREVIOUS, "commit": "a" * 40, "producerSha256": "b" * 64}
INCOMING = {"id": TARGET, "commit": "c" * 40, "producerSha256": "d" * 64}
PAIR = {"fallback": PRIOR, "incoming": INCOMING}
RELEASE = {"version": 2, "releaseId": "p1-500-1", "environment": "production",
           "workload": {"environment": "production", "projectId": PROJECT},
           "sources": {"frontend": {"repository": "https://github.com/princessdardan/lash-her-frontend.git",
                                    "commit": INCOMING["commit"], "requiredChecks": "passed"}}}


class OwnedVercel:
    def __init__(self, *, lost=False, stuck=False, drift=False):
        self.posts = []
        self.lost, self.stuck, self.drift = lost, stuck, drift
        self.poll = 0

    def request(self, method, path, body=None):
        if method == "POST":
            assert path == f"/v10/projects/{PROJECT}/promote/{TARGET}"
            assert body == {}
            self.posts.append(path)
            if self.lost:
                raise ValueError("lost response")
            return {}
        if path.startswith("/v9/projects/"):
            if self.posts:
                self.poll += 1
            finished = self.poll >= 3 and not self.stuck
            return {"id": PROJECT, "accountId": promotion.vercel.TEAM,
                    "link": {"type": "github", "repoId": promotion.vercel.REPOSITORY_ID},
                    "crons": {}, "targets": {"production": {"id": TARGET if finished else PREVIOUS}},
                    "lastAliasRequest": ({"jobStatus": "succeeded" if finished else "pending",
                                          "requestedAt": 30, "toDeploymentId": TARGET, "type": "promote"} if self.posts else None)}
        if path.startswith("/v13/deployments/"):
            return {"id": TARGET, "projectId": PROJECT, "ownerId": promotion.vercel.TEAM,
                    "alias": [], "aliasAssigned": False, "public": False,
                    "target": "production", "readyState": "READY", "readySubstate": "STAGED", "url": "test.vercel.app",
                    "meta": {"lashReleaseId": RELEASE["releaseId"]},
                    "gitSource": {"type": "github", "repoId": promotion.vercel.REPOSITORY_ID, "sha": INCOMING["commit"]}}
        if path.startswith("/v4/aliases/"):
            name = path.split("/")[3].split("?")[0]
            selected = TARGET if self.poll >= 3 or self.poll == 2 and name == promotion.ALIASES[0] else PREVIOUS
            return {"alias": name, "projectId": PROJECT, "deploymentId": "dpl_Other" if self.drift else selected}
        raise AssertionError(path)


class Lease:
    def verify(self):
        return True


class OwnedTransfer:
    environment = "production"
    prior = (PRIOR["producerSha256"], PRIOR["commit"])
    incoming = (INCOMING["producerSha256"], INCOMING["commit"])
    epoch = 11

    def install(self):
        return "owned ledger installation"


class OwnedArbiter:
    transfer = OwnedTransfer()

    def __init__(self):
        self.locked = False
        self.armed = False
        self.lane, self.epoch = 1, 11

    def acquire(self):
        self.locked = True

    def verify(self, armed):
        assert self.locked and self.armed is armed

    def state(self):
        return self.lane, self.epoch, 0, 0

    def query(self, sql):
        assert self.locked and sql == self.transfer.install()
        self.armed = True
        return []

    def step(self, preferred=None, finish=False):
        assert self.armed
        if preferred is None:
            return False
        if preferred != self.lane:
            self.lane = preferred
            self.epoch += 2
        if finish:
            self.armed = False
        return True


class AutomaticProductionPromotionTest(unittest.TestCase):
    def run_fixture(self, client, arbiter, events, replay=None, pair_verified=True):
        times = iter(x / 4 for x in range(100))
        return promotion.promote_with_writer_transfer(
            client, arbiter, RELEASE, PAIR, Lease(),
            lambda step, value: events.append(step),
            lambda *args: pair_verified,
            lambda observed: events.append(f"writer-{observed[0]}-{observed[1]}"),
            replay or (lambda target: {"managedSquareIntake": True, "squareReplayOwner": target,
                                       "unsettledPayments": 0, "schedules": 9}),
            seconds=3, monotonic=lambda: next(times), sleep=lambda seconds: None)

    def test_lost_promotion_response_is_observed_once_and_replay_handoff_precedes_settlement(self):
        client, arbiter, events = OwnedVercel(lost=True), OwnedArbiter(), []
        def on_replay(target):
            self.assertTrue(arbiter.armed)
            self.assertEqual((arbiter.lane, arbiter.epoch), (2, 13))
            return {"managedSquareIntake": True, "squareReplayOwner": target, "unsettledPayments": 0, "schedules": 9}
        result = self.run_fixture(client, arbiter, events, on_replay)
        self.assertEqual(len(client.posts), 1)
        self.assertEqual(result["aliases"], {alias: TARGET for alias in promotion.ALIASES})
        self.assertEqual(result["epoch"], 13)
        self.assertEqual(events[:2], ["writer-guard-intent", "vercel-promotion-intent"])
        self.assertIn("square-replay-handoff-intent", events)
        self.assertFalse(arbiter.armed)

    def test_unverified_pair_or_alias_drift_never_requests_promotion(self):
        for client, verified in [(OwnedVercel(drift=True), True), (OwnedVercel(), False)]:
            with self.assertRaises(ValueError):
                self.run_fixture(client, OwnedArbiter(), [], pair_verified=verified)
            self.assertEqual(client.posts, [])

    def test_partial_aliases_or_uncertain_payment_leave_owned_guard_for_reconciliation(self):
        client, arbiter = OwnedVercel(stuck=True), OwnedArbiter()
        with self.assertRaisesRegex(ValueError, "UNCERTAIN"):
            self.run_fixture(client, arbiter, [])
        self.assertEqual(len(client.posts), 1)
        self.assertTrue(arbiter.armed)
        client, arbiter = OwnedVercel(), OwnedArbiter()
        with self.assertRaisesRegex(ValueError, "SQUARE_HANDOFF"):
            self.run_fixture(client, arbiter, [], lambda target: {"unsettledPayments": 1})
        self.assertEqual(len(client.posts), 1)
        self.assertTrue(arbiter.armed)


if __name__ == "__main__":
    unittest.main()
