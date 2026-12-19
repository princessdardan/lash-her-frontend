"""Production-only continuation for a verified, locked successor release.

The parent retains the existing release/watchdog flock and supplies the
release-scoped PostgreSQL operator session. There is no remote command entry.
"""

import re
import time

import frontend_transfer
import vercel


ALIASES = ("lashher.com", "lash-her-frontend.vercel.app")
PROJECT = vercel.PROJECTS["production"]


def aliases(client):
    targets = {}
    for name in ALIASES:
        value = client.request("GET", f"/v4/aliases/{name}?projectId={PROJECT}")
        selected = value.get("deploymentId")
        vercel.demand(value.get("alias") == name and value.get("projectId") == PROJECT
                      and value.get("deletedAt") is None and value.get("redirect") in (None, "")
                      and value.get("redirectStatusCode") is None and value.get("microfrontends") is None
                      and isinstance(selected, str) and re.fullmatch(r"dpl_[A-Za-z0-9]+", selected),
                      "PRODUCTION_ALIAS_IDENTITY_REFUSED")
        targets[name] = selected
    return targets


def promote_with_writer_transfer(client, arbiter, release, pair, lock, journal, verify_pair, sync_writer,
                                 handoff_replay, seconds=180, monotonic=time.monotonic, sleep=time.sleep, *, reverse_target=None):
    """Request one promotion and reconcile the actual result under the flock."""
    demand = vercel.demand
    demand(type(seconds) is int and 1 <= seconds <= 360, "PRODUCTION_TRANSFER_TIMEOUT_REFUSED")
    lock.verify()
    target = pair["incoming"]["id"]
    previous = pair["fallback"]["id"]
    demand(previous != target and release.get("environment") == "production", "PRODUCTION_TRANSFER_TARGET_REFUSED")
    project = vercel.release_identity(release)
    reverse = reverse_target is not None
    if reverse:
        demand(project == ("production", PROJECT, pair["fallback"]["commit"]) and
               reverse_target["id"] == target and re.fullmatch(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}", reverse_target["releaseId"]),
               "PRODUCTION_RETAINED_FALLBACK_SOURCE_REFUSED")
    else:
        demand(project == ("production", PROJECT, pair["incoming"]["commit"]), "PRODUCTION_TRANSFER_SOURCE_REFUSED")
    expected = arbiter.transfer
    demand(expected.environment == "production"
           and expected.prior == (pair["fallback"]["producerSha256"], pair["fallback"]["commit"])
           and expected.incoming == (pair["incoming"]["producerSha256"], pair["incoming"]["commit"]),
           "PRODUCTION_TRANSFER_PRODUCER_REFUSED")
    before = vercel.promotion_state(client, PROJECT)
    prior = before["aliasJob"]
    demand(before["cronsEnabled"] and before["productionDeploymentId"] == previous
           and set(aliases(client).values()) == {previous}
           and (prior is None or prior["jobStatus"] in ("succeeded", "failed", "skipped")),
           "PRODUCTION_PROMOTION_BASELINE_REFUSED")
    target_release = reverse_target["releaseId"] if reverse else release["releaseId"]
    state = vercel.deployment_state(client, target, PROJECT, pair["incoming"]["commit"], target_release)
    provider = client.request("GET", f"/v13/deployments/{target}")
    demand(state["readyState"] == "READY" and provider.get("id") == target and provider.get("projectId") == PROJECT
           and provider.get("ownerId") == vercel.TEAM and provider.get("readyState") == "READY"
           and (reverse and provider.get("readySubstate") in ("STAGED", "PROMOTED") and provider.get("alias") == [] and provider.get("public") is False
                or not reverse and provider.get("readySubstate") == "STAGED" and provider.get("public") is False
                and provider.get("alias") == [] and provider.get("aliasAssigned") is False)
           and provider.get("deletedAt") is None and verify_pair(release, pair, state) is True
           and vercel.promotion_state(client, PROJECT) == before and set(aliases(client).values()) == {previous},
           "PRODUCTION_STAGED_PAIR_VERIFICATION_REFUSED")
    arbiter.acquire()
    arbiter.verify(False)
    demand(arbiter.state() == (1, expected.epoch, 0, 0), "PRODUCTION_TRANSFER_NOT_IDLE")
    journal("writer-guard-intent", {"previous": previous, "target": target})
    demand(not arbiter.query(expected.install()), "PRODUCTION_TRANSFER_INSTALL_REFUSED")
    arbiter.verify(True)
    watermark = 0 if prior is None else prior["requestedAt"]
    lock.verify()
    demand(vercel.promotion_state(client, PROJECT) == before and set(aliases(client).values()) == {previous},
           "PRODUCTION_ROUTE_MOVED_BEFORE_PROMOTION")
    journal("vercel-promotion-intent", {"previous": previous, "target": target, "watermark": watermark})
    try:
        client.request("POST", f"/v10/projects/{PROJECT}/promote/{target}", {})
    except (ValueError, OSError):
        # An ambiguous response cannot justify a second POST or immediate rollback.
        pass
    deadline = monotonic() + seconds
    replay = None
    settled = None
    while monotonic() <= deadline:
        lock.verify()
        observed = vercel.promotion_state(client, PROJECT)
        routes = aliases(client)
        demand(observed["cronsEnabled"], "PRODUCTION_SCHEDULER_CHANGED")
        selected = frontend_transfer.routed_lane(previous, target, watermark, observed, routes)
        demand(settled is None or selected == settled, "PRODUCTION_ROUTE_CHANGED_DURING_SETTLEMENT")
        if selected is None:
            if arbiter.step():
                sync_writer(arbiter.state())
        else:
            settled = selected
            lane, epoch, pending, demand_lane = arbiter.state()
            if pending == 0 and demand_lane in (0, selected) and lane != selected:
                if arbiter.step(preferred=selected):
                    sync_writer(arbiter.state())
            elif pending == 0 and demand_lane in (0, selected):
                if selected == 2 and replay is None:
                    journal("square-replay-handoff-intent", {"deploymentId": target})
                    replay = handoff_replay(target)
                    demand(replay.get("managedSquareIntake") is True and replay.get("squareReplayOwner") == target
                           and replay.get("unsettledPayments") == 0 and replay.get("schedules") == 9,
                           "PRODUCTION_SQUARE_HANDOFF_REFUSED")
                    continue
                if arbiter.step(preferred=selected, finish=True):
                    sync_writer(arbiter.state())
                    arbiter.verify(False)
                    final = vercel.promotion_state(client, PROJECT)
                    routes = aliases(client)
                    demand(final["cronsEnabled"] and selected == frontend_transfer.routed_lane(previous, target, watermark, final, routes),
                           "PRODUCTION_FINAL_ROUTING_REFUSED")
                    if selected == 1:
                        raise ValueError("PRODUCTION_PROMOTION_FAILED_WITH_PRIOR_WRITER")
                    return {"verifiedComplete": True, "current": pair["incoming"], "epoch": arbiter.state()[1],
                            "activeWriters": 1, "aliases": routes, "paymentHandoff": replay}
        sleep(min(0.25, max(0, deadline - monotonic())))
    raise ValueError("PRODUCTION_PROMOTION_UNCERTAIN_REQUIRES_RECONCILIATION")
