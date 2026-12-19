"""The committed writer transfer joins the existing database arbiter, Vercel operation and local replay worker."""

from hashlib import sha256
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import automatic_production_promotion as promotion
import frontend_transfer
import migrate
import release
import successor_bundle_check
from successor_frontend import promoted_relay_owners, qualified_metadata
from successor_migration import ROOT, retained_lock
import successor_runtime
import vercel


INSTALL = Path("/usr/local/libexec/lash-her/automatic-production")
CLUSTER = "7711592703488815152"
DB = "lash_her_frontend_production"
DB_ROLE = DB + "_runtime"
RELEASE_ID = re.compile(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}")
demand = migrate.demand


def hash_json(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


class ReleaseLock:
    def verify(self):
        retained_lock(3)


def deployment_identity(client, selected):
    deployment = selected["id"]
    demand(re.fullmatch(r"dpl_[A-Za-z0-9]+", deployment), "SUCCESSOR_TRANSFER_DEPLOYMENT_ID_REQUIRED")
    response = client.request("GET", f"/v13/deployments/{deployment}?withGitRepoInfo=true")
    source = response.get("gitSource") or {}
    demand(response.get("id") == deployment and response.get("projectId") == promotion.PROJECT and
           response.get("ownerId") == vercel.TEAM and response.get("target") == "production" and response.get("readyState") == "READY" and
           response.get("deletedAt") is None and source.get("type") == "github" and str(source.get("repoId")) == vercel.REPOSITORY_ID and
           source.get("sha") == selected["commit"] and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}\.vercel\.app", response.get("url", "")),
           "SUCCESSOR_REVIEWED_VERCEL_DEPLOYMENT_REQUIRED")
    return response


def replay_binding(selected, provider):
    return {"authority": "lightsail", "deployment": selected["id"], "source": selected["commit"], "host": provider["url"]}


def revert_relay_owners(owners, original, incoming, fallback):
    demand(owners == promoted_relay_owners(original, fallback, incoming), "SUCCESSOR_REVERSE_RELAY_LANES_CHANGED")
    return original


def verify_schedules(client, expected):
    page = client.request("GET", f"/v1/schedules?projectId={promotion.PROJECT}&env=production&namespace=default&limit=100")
    schedules = page.get("data")
    demand(len(expected) == len(set(expected)) == 9 and page.get("cursor", "missing") is None and isinstance(schedules, list) and
           sorted(item.get("name") for item in schedules) == sorted(expected) and
           all(item.get("state") == "active" and item.get("projectId") == promotion.PROJECT and item.get("ownerId") == vercel.TEAM
               for item in schedules), "SUCCESSOR_EXACT_ACTIVE_SCHEDULES_REQUIRED")
    return len(schedules)


def orchestrate(direction, *, client, arbiter, release_carrier, pair, standby, lock, read_relay, publish_relay,
                original_relay, replay, journal, schedule_names, fallback_identity, restore_apis=None, monotonic=None, sleep=None):
    """Route the exact pair and settle replay before removing the writer bridge."""
    reverse = direction == "reverse"
    demand(direction in ("forward", "reverse"), "SUCCESSOR_TRANSFER_DIRECTION_REQUIRED")
    lock.verify()
    prior = deployment_identity(client, pair["fallback"])
    incoming = deployment_identity(client, pair["incoming"])
    retained = deployment_identity(client, standby)
    project = vercel._project(client, promotion.PROJECT)
    oidc = project.get("oidcTokenConfig") or {}
    fallback = incoming if reverse else prior
    demand((project.get("ssoProtection") or {}).get("deploymentType") in ("all", "allExceptCustomDomains") and
           oidc.get("enabled") is True and oidc.get("issuerMode") == "team" and
           fallback_identity["id"] == fallback["id"] and (fallback.get("meta") or {}).get("lashReleaseId") == fallback_identity["releaseId"] and
           re.fullmatch(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}", fallback_identity["releaseId"]) and fallback.get("public") is False and
           retained.get("alias") == [] and retained.get("public") is False and
           incoming.get("alias") == [] and promotion.aliases(client) == {name: prior["id"] for name in promotion.ALIASES},
           "SUCCESSOR_PROTECTED_TRANSFER_PAIR_REQUIRED")
    owners = read_relay()
    if reverse:
        next_owners = revert_relay_owners(owners, original_relay, pair["fallback"], pair["incoming"])
    else:
        demand(owners == original_relay and owners["standby"]["deploymentId"] == standby["id"], "SUCCESSOR_FORWARD_RELAY_LANES_CHANGED")
        next_owners = promoted_relay_owners(owners, pair["fallback"], pair["incoming"])
    inputs = {"from": replay_binding(pair["fallback"], prior), "to": replay_binding(pair["incoming"], incoming)}
    planned = replay("plan", inputs)
    demand(set(planned) == {"originalSha256", "plannedSha256"} and all(re.fullmatch(r"[a-f0-9]{64}", value) for value in planned.values()),
           "SUCCESSOR_AUTHENTICATED_REPLAY_PLAN_REQUIRED")
    verify_schedules(client, schedule_names)
    if reverse:
        lock.verify()
        restore_apis()

    def verify_pair(_release, observed_pair, state):
        return (observed_pair == pair and state["url"] == "https://" + incoming["url"] and
                deployment_identity(client, pair["incoming"])["url"] == incoming["url"] and read_relay() == owners)

    def handoff(target):
        lock.verify()
        demand(target == pair["incoming"]["id"] and read_relay() == owners, "SUCCESSOR_REPLAY_OR_RELAY_RECONCILIATION_REQUIRED")
        result = replay("handoff", {**inputs, **planned})
        demand(result == {"managedIntake": True, "replayOwners": [target], "unsettled": 0}, "SUCCESSOR_REPLAY_HANDOFF_READBACK_REQUIRED")
        return {"managedSquareIntake": True, "squareReplayOwner": target, "unsettledPayments": 0,
                "schedules": verify_schedules(client, schedule_names)}

    timings = {}
    if monotonic is not None:
        timings["monotonic"] = monotonic
    if sleep is not None:
        timings["sleep"] = sleep
    result = promotion.promote_with_writer_transfer(client, arbiter, release_carrier, pair, lock, journal, verify_pair,
        lambda observed: lock.verify(), handoff, reverse_target=fallback_identity if reverse else None, seconds=95, **timings)
    lock.verify()
    demand(read_relay() == owners and promotion.aliases(client) == result["aliases"], "SUCCESSOR_FINAL_RELAY_HANDOFF_REQUIRED")
    publish_relay(next_owners)
    demand(read_relay() == next_owners, "SUCCESSOR_RELAY_HANDOFF_READBACK_REQUIRED")
    return {**result, "standby": standby if reverse else pair["fallback"]}


def replace_relay(owners):
    descriptor, scratch = tempfile.mkstemp(dir=ROOT, prefix=".relay-owners-")
    try:
        with os.fdopen(descriptor, "wb") as file:
            file.write(json.dumps(owners, sort_keys=True, separators=(",", ":")).encode() + b"\n")
            file.flush()
            os.fsync(file.fileno())
        os.replace(scratch, ROOT / "relay-owners.json")
        parent = os.open(ROOT, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(scratch).unlink(missing_ok=True)


def execute(direction, binding, plan, original_pair, rollback, token):
    lock = ReleaseLock()
    lock.verify()
    release_id = binding["releaseId"]
    demand(RELEASE_ID.fullmatch(release_id), "SUCCESSOR_TRANSFER_RELEASE_REQUIRED")
    state, directory = ROOT / release_id, ROOT / "releases" / release_id
    for path in (ROOT, state, directory):
        migrate.private_directory(path)
    commitment = migrate.read_json(state, "commitment.json")
    installed = migrate.read_json(state, "native-bundle-installed.json")
    native = successor_bundle_check.committed_native_bundle(directory, binding, commitment, installed)
    demand(commitment["planSha256"] == hash_json(plan) and native is not None, "SUCCESSOR_TRANSFER_COMMITMENT_REQUIRED")
    machine = Path("/etc/machine-id").read_text().strip()
    result = successor_bundle_check.check(binding, machine, directory, native_bundle=native)
    demand(result["planSha256"] == installed["bundlePlanSha256"] == plan["operation"]["planSha256"], "SUCCESSOR_TRANSFER_PLAN_CHANGED")
    staged = migrate.read_json(directory, "successor-vercel-stage-verified.json")
    demand(staged == original_pair and staged["fallback"] == plan["runtime"]["serving"] and
           staged["retainedStandby"] == plan["runtime"]["standby"], "SUCCESSOR_STAGED_TRANSFER_PAIR_CHANGED")
    selected = migrate.read_json(native, "release.candidate.json")
    forward_bytes = migrate.read_input(directory, "forward-compatibility.json")
    demand(sha256(forward_bytes).hexdigest() == plan["operation"]["compatibilitySha256"], "SUCCESSOR_FRONTEND_LINEAGE_PROOF_CHANGED")
    lineage = json.loads(forward_bytes)["payload"]
    deployed_frontends = lineage["frontendDeployments"]
    executable = plan["frontendExecutables"]
    demand(lineage["frontendExecutables"] == executable and executable["current"]["deployment"] == staged["incoming"] and
           executable["predecessor"]["deployment"] == staged["fallback"], "SUCCESSOR_FRONTEND_EXECUTABLE_PLAN_CHANGED")
    fallback_identity = deployed_frontends["serving"]
    demand(fallback_identity["id"] == staged["fallback"]["id"] and deployed_frontends["standby"]["id"] == staged["retainedStandby"]["id"],
           "SUCCESSOR_FRONTEND_LINEAGE_IDENTITY_CHANGED")
    settings = migrate.read_json(Path("/etc/lash-her/automatic-production"), "operator.json")
    demand(settings["machineIdSha256"] == sha256(machine.encode()).hexdigest() and
           re.fullmatch(r"[a-z_]{1,63}", settings["admissionOwnerRole"]), "SUCCESSOR_TRANSFER_HOST_AUTHORITY_CHANGED")
    relay = lambda: migrate.read_json(ROOT, "relay-owners.json")
    reverse = direction == "reverse"
    client = vercel.Client(token)
    qualified_metadata(client, executable["current"], not reverse)
    qualified_metadata(client, executable["predecessor"], False)
    if reverse:
        accepted = migrate.read_json(state, "writer-and-promotion-verified.json")
        journal = migrate.read_json(state, "rollback-intent.json")
        demand(accepted["requestSha256"] == journal["requestSha256"] == commitment["requestSha256"] and
               accepted["deployment"] == staged["incoming"]["id"] and journal["target"] == staged["fallback"]["id"] and
               rollback["target"] == staged["fallback"] and accepted["epoch"] > plan["runtime"]["epoch"], "SUCCESSOR_REVERSE_INTENT_REQUIRED")
        epoch = accepted["epoch"]
        pair = {"incoming": staged["fallback"], "fallback": staged["incoming"]}
        original_relay = migrate.read_json(state, "square-forward-relay-baseline.json")
    else:
        journal = migrate.read_json(state, "writer-and-promotion-intent.json")
        demand(journal["requestSha256"] == commitment["requestSha256"] and journal["prior"] == staged["fallback"]["id"] and
               journal["incoming"] == staged["incoming"]["id"], "SUCCESSOR_FORWARD_INTENT_REQUIRED")
        epoch, pair, original_relay = plan["runtime"]["epoch"], staged, relay()
        migrate.write_json(state, "square-forward-relay-baseline.json", original_relay)

    argv = ["docker", "exec", "-i", "-u", "postgres", "lash-her-production-postgres", "psql", "-XAtq", "-d", DB]
    identity = json.loads(release.command([*argv, "-c", f"""BEGIN READ ONLY;
        SELECT json_build_object('cluster', system_identifier::text, 'database', current_database(), 'major', current_setting('server_version_num')::int / 10000,
        'live', NOT pg_is_in_recovery(), 'owner', (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname='frontend_admission'),
        'role', (SELECT oid FROM pg_roles WHERE rolname='{DB_ROLE}' AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication)))
        FROM pg_control_system(); COMMIT;"""], release.SAFE_ENV, 10))
    demand(identity["cluster"] == CLUSTER and identity["database"] == DB and identity["major"] == 18 and identity["live"] is True and
           identity["owner"] == settings["admissionOwnerRole"] and type(identity["role"]) is int, "SUCCESSOR_LIVE_ADMISSION_LEDGER_REQUIRED")
    from_identity = (pair["fallback"]["producerSha256"], pair["fallback"]["commit"])
    to_identity = (pair["incoming"]["producerSha256"], pair["incoming"]["commit"])
    ledger = migrate.read_input(INSTALL, "frontend-admission.sql", 128_000).decode("utf-8")
    arbiter = frontend_transfer.Arbiter(frontend_transfer.Transfer(from_identity, to_identity, settings["writerTargetSha256"],
        identity["role"], epoch, identity["owner"], ledger), argv)

    def replay(action, payload):
        lock.verify()
        return json.loads(subprocess.run(["/usr/local/bin/node", str(INSTALL / "production-deployment/square-replay-entry.mjs"), action],
            input=json.dumps({**payload, "releaseId": release_id, "direction": direction, "requestSha256": commitment["requestSha256"]}),
            env={**release.SAFE_ENV, "LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED": "true"}, pass_fds=(3,), text=True,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=25, check=True).stdout)

    def restore_apis():
        lock.verify()
        qualified_metadata(client, executable["predecessor"], False)
        pins = plan["runtime"]["apiImages"]
        restored = successor_runtime.execute("rollback-apis", binding, plan, pins, rollback)
        demand(restored["ready"] is True and restored["images"] == pins, "SUCCESSOR_REVERSE_API_READBACK_REQUIRED")

    try:
        lock.verify()
        qualified_metadata(client, executable["current"], not reverse)
        qualified_metadata(client, executable["predecessor"], False)
        reply = orchestrate(direction, client=client, arbiter=arbiter, release_carrier=selected,
            pair=pair, standby=staged["retainedStandby"], lock=lock, read_relay=relay, publish_relay=replace_relay,
            original_relay=original_relay, replay=replay, journal=lambda name, facts: migrate.write_json(state, f"{direction}-{name}", facts),
            schedule_names=settings["scheduleNames"], fallback_identity=fallback_identity, restore_apis=restore_apis if reverse else None)
        if reverse:
            reply.update(reply.pop("paymentHandoff"), apiImages=plan["runtime"]["apiImages"])
        return reply
    finally:
        arbiter.close()


if __name__ == "__main__":
    try:
        demand(len(sys.argv) == 2 and sys.argv[1] in ("forward", "reverse") and os.geteuid() == 0 and
               os.environ.get("LASH_SUCCESSOR_SQUARE_REPLAY_ENABLED") == "true", "SUCCESSOR_TRANSFER_DISABLED")
        raw = sys.stdin.buffer.read(96_001)
        demand(len(raw) < 96_001, "SUCCESSOR_TRANSFER_REQUEST_TOO_LARGE")
        def interrupted(signum, _frame):
            raise SystemExit(128 + signum)
        signal.signal(signal.SIGTERM, interrupted)
        signal.signal(signal.SIGINT, interrupted)
        value = json.loads(raw)
        print(json.dumps(execute(sys.argv[1], value["binding"], value["plan"], value["pair"], value.get("rollback"),
            os.environ.get("PRODUCTION_SUCCESSOR_VERCEL_TOKEN")), separators=(",", ":")))
    except Exception:
        print("Successor writer and replay transition refused or requires reconciliation", file=sys.stderr)
        raise SystemExit(1) from None
