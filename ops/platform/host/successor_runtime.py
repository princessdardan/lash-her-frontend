"""Apply a verified production API runtime or restore its retained predecessor."""

import hashlib
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import migrate
import release
import successor_bundle_check
from successor_migration import ROOT, retained_lock


RELEASE_ID = re.compile(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}")
IMAGE_NAMES = ("gateway", "courseRuntime", "communityRuntime")
demand = migrate.demand


def exact_images(selected):
    return {key: selected["artifacts"][key]["image"] for key in IMAGE_NAMES}


def read_setup(directory, expected_host, binding=None, expected_plan=None):
    for path in (directory, directory / "bundle", directory / "configuration"):
        migrate.private_directory(path)
    bundle = directory / "bundle"
    options = {}
    if binding is not None or (bundle / "binding.json").exists():
        state = directory.parent.parent / directory.name
        commit = migrate.read_json(state, "commitment.json")
        if binding is None:
            binding = migrate.read_json(bundle, "binding.json")["binding"]
        installed = migrate.read_json(state, "native-bundle-installed.json") if commit.get("nativeAuthority") else {}
        native = successor_bundle_check.committed_native_bundle(directory, binding, commit, installed)
        if native is not None:
            found = successor_bundle_check.check(binding, expected_host, directory, native_bundle=native)
            demand(found["planSha256"] == installed["bundlePlanSha256"] and
                   (expected_plan is None or found["planSha256"] == expected_plan), "SUCCESSOR_COMMITTED_RUNTIME_INPUTS_CHANGED")
            options["native_successor_binding"] = binding
    selected, jobs, plan, compose = release.make_plan(bundle, directory / "configuration", directory / "compose.yaml", **options)
    demand(selected["environment"] == "production" and directory.name == selected["releaseId"] and
           plan["hostMachineId"] == expected_host, "SUCCESSOR_RUNTIME_HOST_OR_RELEASE_DIFFERS")
    return selected, jobs, plan, compose


def closed_gateway_configuration(snapshot, selected):
    gateway = migrate.read_json(snapshot, "gateway.json")
    admission = gateway.get("admission")
    demand(gateway.get("maintenance") is True and gateway.get("appEnv") == "production" and
           gateway.get("environment") == "production" and gateway.get("projectId") == selected["workload"]["projectId"] and
           not any(gateway.get(key) is not None for key in ("ephemeralAcceptance", "ephemeralCourseSlug", "ephemeralClientCaFile"))
           and isinstance(admission, dict) and admission.get("file") == "/admission/state.json"
           and admission.get("releaseId") == selected["releaseId"] and
           re.fullmatch(r"[a-f0-9]{64}", admission.get("candidateSha256", "")), "SUCCESSOR_RESTRICTED_GATEWAY_REQUIRED")
    custody = selected.get("successorInputs")
    if custody:
        demand(admission["candidateSha256"] == custody["candidateSha256"], "SUCCESSOR_GATEWAY_CANDIDATE_CHANGED")
    migrate.write_json(snapshot / "admission", "state.json", {
        "version": 1, "environment": "production", "releaseId": selected["releaseId"], "actionId": "successor-release-hold",
        "candidateSha256": admission["candidateSha256"], "newWork": False, "recovery": False})
    (snapshot / "admission" / "state.json").chmod(0o644)


def overlay_bytes(source, selected, baseline=None):
    overlay = migrate.read_input(source, "compose.production-postgres.yaml", 16_384)
    expected = selected["runtime"].get("productionPostgresComposeSha256")
    if expected is None:
        # Enroll only the reviewed pre-overlay immutable predecessor. This is
        # separate host setup evidence, not a fallback for a missing new pin.
        demand(selected["releaseId"] == "p1-49943092182-1" and isinstance(baseline, dict) and
               baseline.get("releaseId") == selected["releaseId"] and baseline.get("apiImages") == exact_images(selected) and
               baseline.get("gatewayConfigSha256") == migrate.file_hash(migrate.read_input(source / "configuration", "gateway.json")),
               "SUCCESSOR_REVIEWED_PREDECESSOR_OVERLAY_REQUIRED")
        expected = baseline.get("productionPostgresComposeSha256")
    demand(expected == "sha256:" + migrate.file_hash(overlay),
           "SUCCESSOR_PINNED_PRODUCTION_POSTGRES_OVERLAY_REQUIRED")
    return overlay


def relay_bytes(source):
    raw = migrate.read_input(source / "configuration", "postgres-relay-proofs.json", 4096)
    entries = json.loads(raw)
    now = datetime.now(timezone.utc)
    demand(isinstance(entries, list) and len(entries) == 2 and all(isinstance(entry, dict) and
           set(entry) == {"sha256", "expiresAt"} and re.fullmatch(r"[a-f0-9]{64}", entry["sha256"]) and
           datetime.fromisoformat(entry["expiresAt"].replace("Z", "+00:00")) > now + timedelta(minutes=40) for entry in entries)
           and entries[0]["sha256"] != entries[1]["sha256"], "SUCCESSOR_TWO_PROTECTED_RELAY_LANES_REQUIRED")
    return raw


def prepare_overlay(snapshot, overlay, raw):
    migrate.write_exact_bytes(snapshot, "compose.production-postgres.yaml", overlay)
    migrate.write_exact_bytes(snapshot, "postgres-relay-proofs.json", raw)
    os.chown(snapshot / "postgres-relay-proofs.json", 65532, 65532)


def verify_snapshot_bytes(snapshot, expected):
    for name in successor_bundle_check.RUNTIME_FILES:
        retained = name.removeprefix("configuration/")
        demand(migrate.file_hash(migrate.read_input(snapshot, retained)) == expected[name],
               "SUCCESSOR_RETAINED_RUNTIME_BYTES_CHANGED")


def review_upgrade(selected, source, old, previous, baseline=None):
    successor_overlay = overlay_bytes(source, selected)
    predecessor_overlay = overlay_bytes(previous, old, baseline)
    successor_relay, predecessor_relay = relay_bytes(source), relay_bytes(previous)
    demand(exact_images(selected)["gateway"] == exact_images(old)["gateway"] and
           successor_overlay == predecessor_overlay and json.loads(successor_relay) == json.loads(predecessor_relay),
           "SUCCESSOR_LIVE_GATEWAY_OR_RELAY_CHANGE_REQUIRES_SEPARATE_REVIEW")
    gateway = migrate.read_json(source / "configuration", "gateway.json")
    prior_gateway = migrate.read_json(previous / "configuration", "gateway.json")
    for configuration in (gateway, prior_gateway):
        identity = configuration.pop("admission", {})
        demand(configuration.get("maintenance") is True and identity.get("file") == "/admission/state.json",
               "SUCCESSOR_CLOSED_GATEWAY_REQUIRED")
    demand(gateway == prior_gateway, "SUCCESSOR_RUNNING_GATEWAY_CONFIGURATION_CHANGED")
    for name in ("course-tls.json", "community-tls.json", "tls/ca.pem", "tls/course/cert.pem",
                 "tls/course/key.pem", "tls/community/cert.pem", "tls/community/key.pem"):
        demand(migrate.read_input(source / "configuration", name) == migrate.read_input(previous / "configuration", name),
               "SUCCESSOR_RUNNING_TLS_PROXY_BINDING_CHANGED")
    return successor_overlay, successor_relay


def changed_api_stages(selected, old, source, previous):
    services = {name for name in release.ENV_FILES if
                selected["artifacts"][release.IMAGE_KEYS[name]]["image"] != old["artifacts"][release.IMAGE_KEYS[name]]["image"] or
                migrate.read_input(source / "configuration", f"{name}.env") != migrate.read_input(previous / "configuration", f"{name}.env")}
    return tuple(tuple(name for name in stage if name in services) for stage in release.STAGES if services.intersection(stage))


def verify_running_relay(expected, *, command=release.command):
    ids = command(["docker", "ps", "--quiet", "--filter", "label=com.docker.compose.project=lash-her-production",
                   "--filter", "label=com.docker.compose.service=gateway"], release.SAFE_ENV, 10).split()
    demand(len(ids) == 1 and re.fullmatch(r"[a-f0-9]{12,64}", ids[0]), "SUCCESSOR_RUNNING_RELAY_ID_REQUIRED")
    mounts = json.loads(command(["docker", "inspect", "--format", "{{json .Mounts}}", ids[0]], release.SAFE_ENV, 10))
    proof = [row for row in mounts if row.get("Destination") == "/config/postgres-relay-proofs.json"]
    demand(len(proof) == 1 and proof[0].get("Type") == "bind" and proof[0].get("RW") is False,
           "SUCCESSOR_RUNNING_RELAY_PROOF_MOUNT_REQUIRED")
    source = Path(proof[0].get("Source", ""))
    demand(source.is_absolute() and source.is_relative_to(Path("/var/lib/lash-her")) and ".." not in source.parts,
           "SUCCESSOR_RUNNING_RELAY_PROOF_PATH_REQUIRED")
    demand(json.loads(migrate.read_input(source.parent, source.name, 4096)) == json.loads(expected),
           "SUCCESSOR_RUNNING_SERVING_OR_STANDBY_RELAY_CHANGED")
    return ids[0]


def activate_runtime(selected, snapshot, stages, verify, *, command=release.command, read_containers=release.check_containers):
    prefix = [*release.compose_command(snapshot, "production"), "-f", str(snapshot / "compose.production-postgres.yaml")]
    env = release.runtime_environment(selected, snapshot)
    model = json.loads(command([*prefix, "config", "--no-env-resolution", "--format", "json"], env, 15))
    nodes = {"gateway": 10, "course-api": 11, "course-publisher": 12, "course-snapshot": 13, "community-api": 14, "community-worker": 15}
    demand(set(model["services"]) == set(release.SERVICES) and
           model["networks"]["production_db"]["name"] == "lash-her-production-postgres" and
           model["networks"]["production_db"].get("external") is True and
           {name: service["networks"]["production_db"].get("ipv4_address") for name, service in model["services"].items()
            if "production_db" in service.get("networks", {})} == {name: f"172.29.60.{number}" for name, number in nodes.items()} and
           model["services"]["gateway"]["environment"].get("PRODUCTION_POSTGRES_RELAY_PROOFS_FILE") == "/config/postgres-relay-proofs.json",
           "SUCCESSOR_PRODUCTION_PRIVATE_NETWORK_DRIFT")
    for stage in stages:
        verify()
        command([*prefix, "up", "--detach", "--no-deps", "--pull", "never", "--force-recreate",
                 "--wait", "--wait-timeout", "55", *stage], env, 75)
    verify()
    probe = json.loads(command([*prefix, "exec", "-T", "gateway", "node", "release-probe.mjs"], env, 30))
    demand(probe.get("status") == "API_RUNTIME_BOUNDARIES_PASS" and
           len(probe.get("checks", [])) == len(release.PROBE_CHECKS) and set(probe["checks"]) == release.PROBE_CHECKS,
           "SUCCESSOR_PRODUCTION_API_BOUNDARIES_REQUIRED")
    result = read_containers(selected, snapshot)
    verify()
    return result


def native_outcome(directory, release_id):
    attempt = directory / "results" / release_id
    raw = migrate.read_input(attempt, "migration-outcome.json")
    outcome = json.loads(raw)
    demand(outcome.get("status") == "DATABASES_VERIFIED" and outcome.get("releaseId") == release_id and
           outcome.get("environment") == "production" and outcome.get("trafficAuthorized") is False and
           outcome.get("frontendReadOnlyVerified") is True and outcome.get("stoppedRuntimeContainers") == [] and
           set(outcome.get("databaseReceiptSha256", {})) == {"course", "community", "frontend"},
           "SUCCESSOR_NATIVE_MIGRATION_OUTCOME_REQUIRED")
    for name, digest in outcome["databaseReceiptSha256"].items():
        demand(migrate.file_hash(migrate.read_input(attempt, f"{name}/database-receipt.json")) == digest,
               "SUCCESSOR_MIGRATION_RECEIPT_CHANGED")
    return hashlib.sha256(raw).hexdigest()


def execute(action, binding, plan, images, rollback=None):
    demand(action in ("install-api-runtime", "rollback-apis") and RELEASE_ID.fullmatch(binding["releaseId"]),
           "SUCCESSOR_EXACT_RUNTIME_ACTION_REQUIRED")
    verify = lambda: retained_lock(3)
    verify()
    release_id = binding["releaseId"]
    directory = ROOT / "releases" / release_id
    for path in (ROOT, directory.parent, directory):
        migrate.private_directory(path)
    attempt = ROOT / release_id
    phase = "api-runtime-intent" if action == "install-api-runtime" else "rollback-intent"
    intent = migrate.read_json(attempt, f"{phase}.json")
    commit = migrate.read_json(attempt, "commitment.json")
    supplied_plan = hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()
    demand(intent["releaseId"] == commit["releaseId"] == release_id and
           intent["requestSha256"] == commit["requestSha256"] and commit["planSha256"] == supplied_plan,
           "SUCCESSOR_LOCKED_RUNTIME_INTENT_REQUIRED")
    host = Path("/etc/machine-id").read_text().strip()
    release.assert_host({"hostMachineId": host})
    native_plan = plan["operation"]["planSha256"] if commit.get("nativeAuthority") else None
    selected, jobs, runtime, compose = read_setup(directory, host, binding, native_plan)
    predecessor_id = runtime["previousReleaseRef"]
    demand(RELEASE_ID.fullmatch(predecessor_id) and predecessor_id != release_id, "SUCCESSOR_REVIEWED_PREDECESSOR_REQUIRED")
    previous = ROOT / "releases" / predecessor_id
    old, old_jobs, _, old_compose = read_setup(previous, host)
    demand(exact_images(old) == plan["runtime"]["apiImages"] and
           exact_images(selected) == {key: binding["images"][key] for key in IMAGE_NAMES},
           "SUCCESSOR_RUNTIME_OR_FALLBACK_IMAGE_CHANGED")
    migration_sha256 = native_outcome(directory, release_id)
    pinned_runtime = None
    if native_plan is not None:
        demand(migrate.file_hash(migrate.read_input(directory, "forward-compatibility.json")) == plan["operation"]["compatibilitySha256"]
               and migrate.file_hash(migrate.read_input(directory / "bundle", "rollback-compatibility.json")) == plan["operation"]["rollbackSha256"],
               "SUCCESSOR_RUNTIME_COMPATIBILITY_CHANGED")
        pinned_runtime = successor_bundle_check.runtime_bindings(directory, runtime)
        pinned_sha256 = hashlib.sha256(json.dumps(pinned_runtime, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        demand(pinned_sha256 == plan["runtime"]["configurationSha256"], "SUCCESSOR_REVIEWED_RUNTIME_CONFIGURATION_CHANGED")
    baseline = migrate.read_json(Path("/etc/lash-her/automatic-production"), "operator.json").get("predecessorBaseline")
    overlay, relay = review_upgrade(selected, directory, old, previous, baseline)
    retained_gateway = verify_running_relay(relay)
    stages = changed_api_stages(selected, old, directory, previous)
    if action == "rollback-apis":
        demand(rollback and rollback["compatible"] is True and rollback["productionJournalUnchanged"] is True
               and rollback["writerStateCertain"] is True and rollback["paymentStateCertain"] is True and
               rollback["completedOperationsReconciled"] is True and rollback["databaseRestore"] is False
               and rollback["target"] == plan["runtime"]["serving"] and images == exact_images(old),
               "SUCCESSOR_COMPATIBLE_API_ROLLBACK_REQUIRED")
        source, subject, selected_jobs, selected_compose = previous, old, old_jobs, old_compose
    else:
        demand(images == exact_images(selected), "SUCCESSOR_APPROVED_RUNTIME_IMAGES_REQUIRED")
        source, subject, selected_jobs, selected_compose = directory, selected, jobs, compose
    snapshots = directory / "runtime"
    migrate.private_directory(snapshots)
    if action == "install-api-runtime":
        fallback = snapshots / "predecessor"
        current = snapshots / "candidate"
        release.snapshot_configuration(previous / "configuration", fallback, old, old_jobs, old_compose)
        closed_gateway_configuration(fallback, old)
        prepare_overlay(fallback, overlay, relay_bytes(previous) if pinned_runtime is not None else relay)
        if pinned_runtime is not None:
            verify_snapshot_bytes(fallback, pinned_runtime["predecessor"])
        release.preflight(old, fallback, old_jobs, pull=False)
        release.check_containers(old, fallback)
    else:
        current = snapshots / "rollback"
    release.snapshot_configuration(source / "configuration", current, subject, selected_jobs, selected_compose)
    closed_gateway_configuration(current, subject)
    prepare_overlay(current, overlay, relay_bytes(previous) if pinned_runtime is not None and action == "rollback-apis" else relay)
    if pinned_runtime is not None:
        verify_snapshot_bytes(current, pinned_runtime["candidate" if action == "install-api-runtime" else "predecessor"])
    release.preflight(subject, current, selected_jobs, pull=False)
    def verify_committed_inputs():
        verify()
        if native_plan is not None:
            demand(successor_bundle_check.check(binding, host, directory, native_bundle=directory / "bundle")["planSha256"] == native_plan,
                   "SUCCESSOR_COMMITTED_RUNTIME_INPUTS_CHANGED")
    observed = activate_runtime(subject, current, stages, verify_committed_inputs)
    demand(verify_running_relay(relay) == retained_gateway, "SUCCESSOR_RUNNING_GATEWAY_WAS_REPLACED")
    migrate.write_json(snapshots, f"{action}.json", {"releaseId": release_id, "action": action,
        "migrationOutcomeSha256": migration_sha256, "images": images, "containers": observed})
    return {"ready": True, "images": images, "predecessorRetained": True}


if __name__ == "__main__":
    try:
        demand(len(sys.argv) == 2 and os.geteuid() == 0 and os.environ.get("LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED") == "true",
               "SUCCESSOR_RUNTIME_DISABLED")
        raw = sys.stdin.buffer.read(96_001)
        demand(len(raw) < 96_001, "SUCCESSOR_RUNTIME_REQUEST_TOO_LARGE")
        request = json.loads(raw)
        result = execute(sys.argv[1], request["binding"], request["plan"], request["images"], request.get("rollback"))
        print(json.dumps(result, separators=(",", ":")))
    except Exception:
        print("Successor API runtime refused or requires reconciliation", file=sys.stderr)
        raise SystemExit(1) from None
