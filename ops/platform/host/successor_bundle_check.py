"""Read-only successor plan check using the existing production operator.

The fixed on-host layout contains genuine operator receipts and private
configuration. This entrypoint cannot execute a migration or a container.
"""

from hashlib import sha256
from pathlib import Path
import fcntl
import json
import os
import re
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import migrate
import release
from qualification_target_profile import STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE


ROOT = Path("/var/lib/lash-her/automatic-production/releases")
AUTHORITY = ROOT.parent / "authority"
SERVICES = ("frontend", "course", "community")
IMAGES = ("gateway", "courseRuntime", "courseMigration", "communityRuntime", "communityMigration", "frontendMigration")
POSTGRES = "postgres.production.lashher.internal"
VERCEL = "prj_wvBLVsXzC1XMZ11hSIfBi2bHXsyy"
RUNTIME_FILES = ("compose.yaml", "compose.production-postgres.yaml", "configuration/runtime.json",
                 "configuration/postgres-relay-proofs.json", *(f"configuration/{name}" for name in (*release.CONFIG_FILES, *release.TLS_FILES)),
                 *(f"configuration/{name}.env" for name in release.ENV_FILES))


def runtime_bindings(directory, plan):
    predecessor = plan["previousReleaseRef"]
    migrate.demand(re.fullmatch(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}", predecessor) and predecessor != plan["releaseId"],
                   "SUCCESSOR_REVIEWED_PREDECESSOR_REQUIRED")
    prior = directory.parent / predecessor
    for path in (directory, directory / "configuration", prior, prior / "configuration", prior / "bundle"):
        migrate.private_directory(path)
    prior_paths = ["bundle/release.candidate.json", "bundle/staging/acceptance.json"]
    for name in SERVICES:
        prior_paths.extend((f"bundle/jobs/{name}.json", f"bundle/schema/{name}.json",
                            f"bundle/staging/{name}/database-receipt.json", f"bundle/staging/{name}/job-outcome.json"))
    if (prior / "bundle/binding.json").exists():
        prior_paths.extend(("bundle/binding.json", "bundle/build.candidate.json", "bundle/staging/phase3.json",
                            "bundle/independent-recovery.json", "bundle/rollback-compatibility.json"))
    else:
        prior_paths.append("bundle/recovery.json")
    return {"candidate": {name: sha256(migrate.read_input(directory, name)).hexdigest() for name in RUNTIME_FILES},
            "predecessor": {name: sha256(migrate.read_input(prior, name)).hexdigest() for name in (*RUNTIME_FILES, *prior_paths)}}


def check(binding, machine, directory, reader=release.make_plan, bundle_name="bundle", *, native_bundle=None):
    bundle = native_bundle if native_bundle is not None else directory / bundle_name
    options = {"native_successor_binding": binding} if native_bundle else {}
    selected, jobs, plan, compose = reader(bundle, directory / "configuration", directory / "compose.yaml", **options)
    require = migrate.demand
    require(selected["environment"] == "production" and selected["releaseId"] == binding["releaseId"]
            and selected["workload"] == {"projectId": VERCEL, "environment": "production"}
            and plan["hostMachineId"] == machine and set(jobs) == set(SERVICES), "SUCCESSOR_PRODUCTION_OPERATOR_TARGET_REFUSED")
    require(selected["contractManifestSha256"] == binding["contractSha256"]
            and selected.get("phase2ContractManifestSha256") == binding["phase2ContractSha256"]
            and all(selected["sources"][name]["commit"] == binding["sources"][name]["commit"] for name in SERVICES)
            and all(selected["artifacts"][key]["image"] == binding["images"][key] for key in IMAGES),
            "SUCCESSOR_PRODUCTION_OPERATOR_CANDIDATE_REFUSED")
    custody = selected.get("successorInputs", {})
    require(set(custody) == {"candidateSha256", "stagingReceiptSha256", "acceptanceSha256", "launchNonce"}
            and all(custody[field] == binding[field] for field in ("candidateSha256", "acceptanceSha256", "launchNonce"))
            and re.fullmatch(r"[a-f0-9]{64}", custody["stagingReceiptSha256"]), "SUCCESSOR_STAGING_CUSTODY_REFUSED")
    pending = {}
    for name in SERVICES:
        target = jobs[name]["job"]["target"]
        require(target["host"] == POSTGRES and target["database"] == f"lash_her_{name}_production"
                and target["user"] == f"lash_her_{name}_production_migration"
                and target["serverMajor"] == 18 and target["port"] == 5432 and target["allowEmptyBootstrap"] is False,
                "SUCCESSOR_PRODUCTION_OPERATOR_DATABASE_REFUSED")
        pending[name] = target["approvedPendingTags"]
    # The retained production profiles only permit an already-current frontend
    # while its remote writer and schedules stay open.
    require(pending["frontend"] == [], "SUCCESSOR_PENDING_FRONTEND_SQL_REQUIRES_REVIEWED_WRITER_FENCE")
    frontend = jobs["frontend"]["job"]
    prior = migrate.read_json(bundle, "staging/frontend/database-receipt.json")
    terminal = migrate.read_json(bundle, "staging/frontend/job-outcome.json")
    migrate.require_contract_identity(selected, prior, terminal)
    require(frontend.get("stagingVerification") == {"database": prior, "terminal": terminal}
            and prior.get("schemaVerified") is True and prior.get("runtimeRoleVerified") is True
            and all(item.get("status") == "DATABASE_VERIFIED" and item.get("environment") == "staging"
                    and item.get("service") == "frontend" and item.get("releaseId") == binding["releaseId"]
                    and item.get("trafficAuthorized") is False and item.get("failureCode") is None
                    and all(item.get(key) == frontend[key] for key in ("sourceCommit", "sqlArtifactSha256",
                            "contractManifestSha256", "migrationImageDigest", "schemaBaselineSha256"))
                    for item in (prior, terminal))
            and prior.get("target") == terminal.get("target"), "SUCCESSOR_FRONTEND_NATIVE_STAGING_RECEIPT_REQUIRED")
    summaries = {name: {key: jobs[name]["job"][key] for key in ("schemaBaselineSha256", "recoveryRef")} for name in SERVICES}
    identity = {"release": selected, "operatorPlan": plan, "summaries": summaries,
                "composeSha256": sha256(compose).hexdigest()}
    runtime_sha = None
    if native_bundle is not None:
        runtime = runtime_bindings(directory, plan)
        runtime_sha = sha256(json.dumps(runtime, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        identity.update(jobs={name: entry["job"] for name, entry in jobs.items()}, runtimeBindingsSha256=runtime_sha)
    encoded = json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()
    result = {"planSha256": sha256(encoded).hexdigest(), "pending": pending, "stagingReceiptSha256": custody["stagingReceiptSha256"],
              "schemaBaselines": {name: summaries[name]["schemaBaselineSha256"] for name in SERVICES}}
    if runtime_sha is not None:
        result["runtimeConfigurationSha256"] = runtime_sha
    return result


def verify_native(bundle, selected, jobs, binding):
    """Join materialized files to the exact authenticated native authority.

    The dedicated CLI obtains this binding from the authenticated, root-owned
    GitHub authority directory. Manual operator validation has its own format.
    """
    require = migrate.demand
    packet = migrate.read_json(bundle, "binding.json")
    require(packet["binding"] == binding, "SUCCESSOR_NATIVE_BUNDLE_BINDING_REFUSED")
    def hashed(file):
        raw = migrate.read_input(bundle, file)
        return json.loads(raw), sha256(raw).hexdigest()
    candidate, candidate_sha = hashed("build.candidate.json")
    stage, stage_sha = hashed("staging/phase3.json")
    acceptance, accepted_sha = hashed("staging/acceptance.json")
    migrate.candidate_profile(candidate, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE)
    require(candidate_sha == binding["candidateSha256"] == stage["candidateSha256"] == acceptance["candidateSha256"]
            and stage_sha == packet["stagingReceiptSha256"] == acceptance["stagedReceiptSha256"]
            and accepted_sha == binding["acceptanceSha256"] and candidate["artifacts"] == selected["artifacts"]
            and all(candidate["sources"][name]["commit"] == binding["sources"][name]["commit"] for name in SERVICES)
            and stage["releaseId"] == acceptance["releaseId"] == binding["releaseId"]
            and stage["launchNonce"] == acceptance["launchNonce"] == binding["launchNonce"]
            and candidate["version"] == stage["version"] == 3 and candidate["environment"] == "staging"
            and stage["profile"] == "ephemeral-staging-synthetic" and stage["state"] == "passed"
            and acceptance["version"] == 1 and acceptance["state"] == "accepted"
            and stage["candidateRun"] == acceptance["candidateRun"] == binding["candidateRun"]
            and stage["stagingRun"] == acceptance["stagingRun"] == binding["stagingRun"]
            and stage["deployment"] == acceptance["deployment"] and acceptance["stagingExpiresAt"] == stage["expiresAt"]
            and stage["verifiedAt"] <= acceptance["checkedAt"] < stage["expiresAt"], "SUCCESSOR_NATIVE_STAGE_AUTHORITY_REFUSED")
    browser, square = acceptance["browser"], acceptance["square"]
    require(browser["state"] == "browser-verified" and browser["deploymentId"] == stage["deployment"]["id"]
            and browser["launchNonce"] == binding["launchNonce"]
            and all(browser[key] is True for key in ("storefront", "authentication", "newEnrollment", "communityProjection"))
            and square["state"] == "authorized-then-canceled" and square["provider"] == "square-sandbox"
            and square["amount"] == 100 and square["currency"] == "CAD"
            and stage["hostChecks"]["workerRestartVerified"] is True, "SUCCESSOR_NATIVE_ACCEPTANCE_CHECKS_REQUIRED")
    for name, info in jobs.items():
        proof = stage["hostChecks"]["migrations"][name]
        native = proof["native"]
        index = proof["operatorReceipts"]
        target = info["job"]["target"]
        receipt, receipt_sha = hashed(f"staging/{name}/database-receipt.json")
        outcome, outcome_sha = hashed(f"staging/{name}/job-outcome.json")
        schema = migrate.read_input(bundle, f"schema/{name}.json")
        require(proof["image"] == info["image"] and int(proof["applied"]) > 0 and index["version"] == native["version"] == 1
                and native["status"] == "native-disposable-verified" and native["serverMajor"] == 18
                and all(native[key] is True for key in ("migrationLoginClosed", "runtimeRoleVerified", "readOnlyPostflight"))
                and receipt["trafficAuthorized"] is False and outcome["trafficAuthorized"] is False
                and receipt["releaseId"] == binding["releaseId"] and receipt["target"]["database"] == f"lash_her_{name}_p1_test"
                and index["databaseSha256"] == receipt_sha and index["terminalSha256"] == outcome_sha
                and sha256(schema).hexdigest() == index["schemaBaselineSha256"] == native["schemaBaselineSha256"]
                == info["job"]["schemaBaselineSha256"] and target["runtimeRole" if name == "frontend" else "user"].startswith(f"lash_her_{name}_production_"),
                "SUCCESSOR_NATIVE_ORIGINAL_RECEIPTS_REQUIRED")
    recovery, _ = hashed("independent-recovery.json")
    _, compatibility_sha = hashed("rollback-compatibility.json")
    require(set(recovery) == {"baseVersionSha256", "archiveHeadSha256", "restoreDrillSha256", "archiveObservedAt", "snapshotSha256"}
            and all(re.fullmatch(r"[a-f0-9]{64}", recovery[key]) for key in
                    ("baseVersionSha256", "archiveHeadSha256", "restoreDrillSha256", "snapshotSha256"))
            and recovery["snapshotSha256"] == packet["recoverySnapshotSha256"]
            and compatibility_sha == packet["compatibilitySha256"], "SUCCESSOR_NATIVE_RECOVERY_COMPATIBILITY_REQUIRED")


def native_inputs(directory):
    """Preserve actual operator artifacts. Counts from ephemeral acceptance
    cannot satisfy the same-target schema, lineage and role proof contract."""
    files = ["staging/acceptance.json", "recovery.json"]
    for name in SERVICES:
        files += [f"jobs/{name}.json", f"schema/{name}.json", f"staging/{name}/database-receipt.json",
                  f"staging/{name}/job-outcome.json"]
    return {file: migrate.read_input(directory, file) for file in files}


def install_native(binding, machine, directory, prepared, plan_sha):
    """Install the same read-only checked inputs after the committed lock gate."""
    require = migrate.demand
    output = directory / "bundle"
    require(not output.exists() and not output.is_symlink(), "SUCCESSOR_EXCLUSIVE_BUNDLE_REQUIRED")
    original = check(binding, machine, directory, native_bundle=prepared)
    require(original["planSha256"] == plan_sha, "SUCCESSOR_NATIVE_PLAN_CHANGED")
    files = ["binding.json", "build.candidate.json", "release.candidate.json", "independent-recovery.json",
             "rollback-compatibility.json", "staging/phase3.json", "staging/acceptance.json"]
    for name in SERVICES:
        files += [f"jobs/{name}.json", f"schema/{name}.json", f"staging/{name}/database-receipt.json",
                  f"staging/{name}/job-outcome.json"]
    with tempfile.TemporaryDirectory(prefix=".native-successor-", dir=directory) as temporary:
        bundle = Path(temporary)
        for file in files:
            target = bundle / file
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            migrate.write_exact_bytes(target.parent, target.name, migrate.read_input(prepared, file))
        copied = check(binding, machine, directory, native_bundle=bundle)
        require(copied == original, "SUCCESSOR_NATIVE_PLAN_CHANGED")
        bundle.rename(output)
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return copied


def committed_native_bundle(directory, binding, commit, installed):
    """Check local durable authority before any successor mutation consumes the bundle."""
    bundle = directory / "bundle"
    authority = commit.get("nativeAuthority")
    if authority is None:
        migrate.demand(not (bundle / "binding.json").exists(), "SUCCESSOR_NATIVE_COMMITMENT_REQUIRED")
        return None
    packet = migrate.read_json(bundle, "binding.json")
    migrate.demand(packet["binding"] == binding and commit["releaseId"] == binding["releaseId"] == installed["releaseId"] and
                   commit["requestSha256"] == installed["requestSha256"] and
                   all(authority[key] == binding[key] for key in ("candidateSha256", "acceptanceSha256")) and
                   authority["stagingReceiptSha256"] == packet["stagingReceiptSha256"] and
                   re.fullmatch(r"authority-[A-Za-z0-9]{6}", authority["authorityDirectory"]) and
                   re.fullmatch(r"[a-f0-9]{64}", installed["bundlePlanSha256"]), "SUCCESSOR_NATIVE_COMMITMENT_REQUIRED")
    return bundle


def materialize(binding, machine, directory, candidate_bytes, staging, inputs, reader=release.make_plan):
    require = migrate.demand
    candidate = json.loads(candidate_bytes)
    require(sha256(candidate_bytes).hexdigest() == binding["candidateSha256"] == staging["candidateSha256"]
            and staging["kind"] == "accepted-staging-bundle-inputs" and staging["version"] == 1
            and candidate["version"] == 3 and candidate["environment"] == "staging"
            and candidate["releaseId"] == staging["releaseId"] == binding["releaseId"]
            and staging["acceptanceSha256"] == binding["acceptanceSha256"]
            and staging["launchNonce"] == binding["launchNonce"]
            and candidate["approval"]["state"] == "pending" and candidate["approval"]["approvedAt"] is None,
            "SUCCESSOR_ATTESTED_STAGING_CANDIDATE_REQUIRED")
    migrate.candidate_profile(candidate, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE)
    carriers = native_inputs(inputs)
    # Preserve the original staging evidence and create a distinct production
    # plan carrier for the unprofiled production operator. The digest retains
    # the attested staging profile and none of the native carrier bytes change.
    fields = ("sourceApproval", "integration", "workload", "approval", "frontendMigration")
    for field in (candidate, *(candidate[name] for name in fields), *candidate["sources"].values()):
        del field["qualificationTargetProfile"]
    candidate["version"] = 2
    candidate["environment"] = "production"
    candidate["workload"] = {"projectId": VERCEL, "environment": "production"}
    candidate["approval"]["environment"] = "production"
    candidate["successorInputs"] = {key: staging[key] for key in
                                    ("candidateSha256", "stagingReceiptSha256", "acceptanceSha256", "launchNonce")}
    output = directory / "bundle"
    require(not output.exists() and not output.is_symlink(), "SUCCESSOR_EXCLUSIVE_BUNDLE_REQUIRED")
    with tempfile.TemporaryDirectory(prefix=".operator-input-", dir=directory) as scratch:
        temporary = Path(scratch)
        migrate.write_json(temporary, "release.candidate.json", candidate)
        for file, raw in carriers.items():
            destination = temporary / file
            destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            migrate.write_exact_bytes(destination.parent, destination.name, raw)
        plan = check(binding, machine, directory, reader=reader, bundle_name=temporary.name)
        temporary.rename(output)
    return plan


def main():
    mode = sys.argv[1:]
    if (mode not in ([], ["--materialize"], ["--check-native"], ["--install-native"]) or os.geteuid() != 0
            or mode == ["--materialize"] and os.environ.get("LASH_SUCCESSOR_BUNDLE_MATERIALIZE_ENABLED") != "true"
            or mode in (["--check-native"], ["--install-native"]) and os.environ.get("LASH_SUCCESSOR_NATIVE_INPUTS_ENABLED") != "true"):
        raise ValueError("SUCCESSOR_LOCAL_READ_ONLY_COMMAND_REQUIRED")
    raw = sys.stdin.buffer.read(96_001)
    os.umask(0o077)
    migrate.demand(len(raw) <= 96_000, "SUCCESSOR_OPERATOR_INPUT_TOO_LARGE")
    packet = json.loads(raw)
    if mode:
        selector = packet.get("authorityDirectory")
        fields = {"authorityDirectory", "requestSha256", "approvedPlanSha256", "bundlePlanSha256"} if mode == ["--install-native"] else {"authorityDirectory"}
        migrate.demand(set(packet) == fields and isinstance(selector, str) and
                       re.fullmatch(r"authority-[A-Za-z0-9]{6}", selector), "SUCCESSOR_AUTHORITY_DIRECTORY_REQUIRED")
        install_request = packet
        for path in (AUTHORITY, AUTHORITY / selector):
            migrate.private_directory(path)
        authority = AUTHORITY / selector
        packet = migrate.read_json(authority, "bundle-inputs.json")
    binding = packet["binding"] if mode else packet
    release_id = binding.get("releaseId", "")
    migrate.demand(isinstance(release_id, str) and re.fullmatch(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}", release_id),
                   "SUCCESSOR_EXACT_RELEASE_REQUIRED")
    directory = ROOT / release_id
    for path in (ROOT, directory, directory / "configuration"):
        migrate.private_directory(path)
        migrate.demand(path.stat().st_uid == 0, "SUCCESSOR_OPERATOR_PRIVATE_OWNER_REQUIRED")
    machine = Path("/etc/machine-id").read_text().strip()
    if mode in (["--check-native"], ["--install-native"]):
        native = authority / "checked-native-inputs"
        migrate.private_directory(native)
        if mode == ["--install-native"]:
            from successor_migration import retained_lock
            retained_lock(3)
            for field in ("requestSha256", "approvedPlanSha256", "bundlePlanSha256"):
                migrate.demand(re.fullmatch(r"[a-f0-9]{64}", install_request[field]), "SUCCESSOR_NATIVE_COMMITMENT_REQUIRED")
            committed = migrate.read_json(ROOT.parent / release_id, "commitment.json")
            intent = migrate.read_json(ROOT.parent / release_id, "native-bundle-intent.json")
            native_identity = {"authorityDirectory": selector, "candidateSha256": binding["candidateSha256"],
                               "stagingReceiptSha256": packet["staging"]["stagingReceiptSha256"], "acceptanceSha256": binding["acceptanceSha256"]}
            migrate.demand(committed == {"releaseId": release_id, "requestSha256": install_request["requestSha256"],
                                        "planSha256": install_request["approvedPlanSha256"], "nativeAuthority": native_identity}
                           and intent == {"releaseId": release_id, "requestSha256": install_request["requestSha256"],
                                          "bundlePlanSha256": install_request["bundlePlanSha256"]}, "SUCCESSOR_NATIVE_COMMITMENT_REQUIRED")
            result = install_native(binding, machine, directory, native, install_request["bundlePlanSha256"])
        else:
            result = check(binding, machine, directory, native_bundle=native)
    elif mode == ["--materialize"]:
        inputs = directory / "native-operator-inputs"
        migrate.private_directory(inputs)
        selected = migrate.read_input(authority, "release.candidate.json")
        fd = os.open(directory / ".bundle-materialize.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = materialize(binding, machine, directory, selected, packet["staging"], inputs)
        finally:
            os.close(fd)
    else:
        migrate.private_directory(directory / "bundle")
        result = check(binding, machine, directory)
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, IndexError, TypeError, ValueError, OSError):
        print("Successor operator bundle refused", file=sys.stderr)
        sys.exit(1)
