import unittest
from types import SimpleNamespace

import automatic_production_promotion as promotion
from automatic_production_promotion_test import OwnedArbiter
from successor_transfer import orchestrate


SCHEDULES = [f"owned-{i}" for i in range(9)]


def actor(index):
    return {"id": f"dpl_fixture{index}", "commit": str(index) * 40, "producerSha256": str(index) * 64}


def carrier(index, release_id):
    return {"version": 2, "releaseId": release_id, "environment": "production",
            "workload": {"projectId": promotion.PROJECT, "environment": "production"},
            "sources": {"frontend": {"commit": actor(index)["commit"], "requiredChecks": "passed",
                                      "repository": "https://github.com/princessdardan/lash-her-frontend.git"}}}


class LocalVercel:
    def __init__(self, events):
        self.events = events
        self.active, self.destination, self.operation, self.poll = 1, None, 50, 0
        self.posted = 0
        self.deployments = {index: {"id": actor(index)["id"], "projectId": promotion.PROJECT, "ownerId": promotion.vercel.TEAM,
                                  "readyState": "READY", "target": "production", "public": False,
                                  "url": f"owned-fixture{index}.vercel.app", "aliasAssigned": False, "alias": [],
                                  "meta": {"lashReleaseId": f"p1-{100 + index * 10}-1"},
                                  "gitSource": {"type": "github", "repoId": promotion.vercel.REPOSITORY_ID, "sha": actor(index)["commit"]}}
                            for index in range(1, 6)}

    def request(self, method, path, body=None):
        if method == "POST":
            assert path.startswith(f"/v10/projects/{promotion.PROJECT}/promote/dpl_fixture") and body == {}
            self.destination = int(path[-1])
            self.poll = 0
            self.operation += 1
            self.posted += 1
            self.events.append(f"post-{self.destination}")
            raise ValueError("owned ambiguous POST acknowledgment")
        if path.startswith("/v9/projects/"):
            if self.destination is not None:
                self.poll += 1
                if self.poll >= 3:
                    self.active = self.destination
            settled = self.destination is None or self.active == self.destination
            return {"id": promotion.PROJECT, "accountId": promotion.vercel.TEAM, "targets": {"production": {"id": actor(self.active)["id"]}},
                    "link": {"type": "github", "repoId": promotion.vercel.REPOSITORY_ID}, "crons": {},
                    "ssoProtection": {"deploymentType": "allExceptCustomDomains"}, "oidcTokenConfig": {"enabled": True, "issuerMode": "team"},
                    "lastAliasRequest": {"jobStatus": "succeeded" if settled else "pending", "requestedAt": self.operation,
                                         "toDeploymentId": actor(self.destination or self.active)["id"], "type": "promote"}}
        if path.startswith("/v4/aliases/"):
            name = path.split("/")[3].split("?")[0]
            return {"projectId": promotion.PROJECT, "alias": name, "deploymentId": actor(self.active)["id"]}
        if path.startswith("/v13/deployments/"):
            index = int(path.split("?")[0][-1])
            return {**self.deployments[index], "readySubstate": "PROMOTED" if index == 1 else "STAGED"}
        if path.startswith("/v1/schedules?"):
            return {"cursor": None, "data": [{"name": name, "projectId": promotion.PROJECT, "ownerId": promotion.vercel.TEAM,
                                              "state": "active"} for name in SCHEDULES]}
        raise AssertionError(path)


class SuccessorTransferTest(unittest.TestCase):
    def test_forward_api_only_predecessor_reverse_and_later_lanes(self):
        events = []
        client = LocalVercel(events)
        relay = {"serving": {"deploymentId": actor(1)["id"], "proofSha256": "a" * 64},
                 "standby": {"deploymentId": actor(2)["id"], "proofSha256": "b" * 64}}
        original = relay

        def transfer(previous, incoming, standby, epoch, release_id, rollback=False, failure=None):
            nonlocal relay
            op = OwnedArbiter()
            op.transfer = SimpleNamespace(environment="production", prior=(actor(previous)["producerSha256"], actor(previous)["commit"]),
                incoming=(actor(incoming)["producerSha256"], actor(incoming)["commit"]), epoch=epoch, install=lambda: "owned ledger installation")
            op.epoch = epoch
            times = iter(n / 4 for n in range(40))

            def replay(action, inputs):
                events.append(action)
                self.assertEqual(inputs["from"]["deployment"], actor(previous)["id"])
                self.assertEqual(inputs["to"]["deployment"], actor(incoming)["id"])
                if action == "plan":
                    return {"originalSha256": "1" * 64, "plannedSha256": "2" * 64}
                self.assertTrue(op.armed)
                if failure:
                    raise ValueError("owned unverified replay handoff")
                return {"managedIntake": True, "replayOwners": [actor(incoming)["id"]], "unsettled": 0}

            def publish(owners):
                nonlocal relay
                events.append("relay")
                relay = owners

            fallback_index = incoming if rollback else previous
            call = lambda: orchestrate("reverse" if rollback else "forward", client=client, arbiter=op,
                release_carrier=carrier(previous if rollback else incoming, release_id), pair={"fallback": actor(previous), "incoming": actor(incoming)},
                standby=actor(standby), lock=SimpleNamespace(verify=lambda: None), read_relay=lambda: relay, publish_relay=publish,
                original_relay=original if rollback else relay, replay=replay, journal=lambda name, value: events.append(name),
                schedule_names=SCHEDULES, fallback_identity={"id": actor(fallback_index)["id"], "releaseId": f"p1-{100 + fallback_index * 10}-1"},
                restore_apis=lambda: events.append("api-restore"), monotonic=lambda: next(times), sleep=lambda _: None)
            if failure:
                with self.assertRaisesRegex(ValueError, "unverified replay"):
                    call()
                self.assertTrue(op.armed)
                return None
            result = call()
            self.assertFalse(op.armed)
            return result

        forward = transfer(1, 3, 2, 11, "p1-130-1")
        self.assertEqual(forward["epoch"], 13)
        self.assertEqual(relay["serving"], {"deploymentId": actor(3)["id"], "proofSha256": "b" * 64})
        # The API-only predecessor carries the original frontend commit, but its own deployment release ID.
        api_predecessor = carrier(1, "p1-120-1")
        self.assertEqual(api_predecessor["sources"]["frontend"]["commit"], client.deployments[1]["gitSource"]["sha"])
        self.assertNotEqual(api_predecessor["releaseId"], client.deployments[1]["meta"]["lashReleaseId"])
        returned = transfer(3, 1, 2, 13, "p1-130-1", rollback=True)
        self.assertEqual(returned["epoch"], 15)
        self.assertEqual(returned["standby"], actor(2))
        self.assertLess(events.index("api-restore"), events.index("post-1"))
        self.assertEqual(relay, original)
        self.assertEqual(transfer(1, 4, 2, 15, "p1-140-1")["epoch"], 17)
        self.assertEqual(transfer(4, 5, 1, 17, "p1-150-1")["epoch"], 19)
        self.assertEqual(relay["serving"]["proofSha256"], "a" * 64)
        self.assertEqual(client.posted, 4)
        before = list(events)
        before_relay = relay
        transfer(5, 3, 4, 19, "p1-130-1", failure=True)
        self.assertNotIn("relay", events[len(before):])
        self.assertIs(relay, before_relay)
        self.assertEqual(client.posted, 5)


if __name__ == "__main__":
    unittest.main()
