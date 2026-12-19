#!/usr/bin/env python3
"""Explicit operator migration execution; no source builds or traffic activation."""
import argparse
from datetime import datetime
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
import tempfile
from uuid import uuid4

SERVICES = {
    "course": ("lash-her-course-api", "courseMigration", "courseRuntime"),
    "community": ("lash-her-community-api", "communityMigration", "communityRuntime"),
}
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
COMMIT = re.compile(r"[a-f0-9]{40}")


def demand(ok, code):
    if not ok:
        raise ValueError(code)


def digest(value):
    return isinstance(value, str) and DIGEST.fullmatch(value) and value != "sha256:" + "0" * 64


def contract_identity(value):
    """Additive P2 identity; absence preserves the original P1 contract schema."""
    demand(isinstance(value, dict), "CONTRACT_IDENTITY_REFUSED")
    keys = ("contractPhase", "phase2ContractManifestSha256")
    if not any(key in value for key in keys):
        return {}
    demand(all(key in value for key in keys) and value["contractPhase"] == "p2" and
           digest(value["phase2ContractManifestSha256"]), "P2_CONTRACT_IDENTITY_REQUIRED")
    return {key: value[key] for key in keys}


def require_contract_identity(expected, *actual, code="P2_CONTRACT_BINDING_MISMATCH"):
    selected = contract_identity(expected)
    demand(all(contract_identity(value) == selected for value in actual), code)
    return selected


def source_commit(value):
    return isinstance(value, str) and COMMIT.fullmatch(value) and value != "0" * 40


def profile_context(expected_profile=None):
    """Resolve an explicit source argument; never derive policy from input JSON."""
    if expected_profile is None:
        return None
    from qualification_target_profile import parse_qualification_target_profile_ref, STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE
    selected = dict(parse_qualification_target_profile_ref(expected_profile))
    demand(selected == dict(STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE), "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    return selected


def require_profile(expected_profile, *carriers):
    expected = profile_context(expected_profile)
    if expected is None:
        demand(all(value is None or isinstance(value, dict) and "qualificationTargetProfile" not in value
                   for value in carriers), "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    else:
        from qualification_target_profile import require_qualification_target_profile
        require_qualification_target_profile(expected, *carriers)
    return expected


def candidate_profile(release, expected_profile=None):
    expected = profile_context(expected_profile)
    sources = release.get("sources", {})
    carriers = [release, release.get("sourceApproval"), release.get("integration"),
                *(sources.get(name) for name in ("frontend", "course", "community")),
                release.get("workload"), release.get("approval")]
    if "frontendMigration" in release:
        carriers.append(release["frontendMigration"])
    require_profile(expected, *carriers)
    if expected is None:
        # Some legacy copy/inventory helpers intentionally receive a partial
        # runtime selector. Full candidate parsing still requires version2;
        # these helpers must not silently accept the new candidate3 form.
        demand(release.get("version") != 3, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    if expected is not None:
        from qualification_target_profile import resolve_qualification_target_profile
        definition = resolve_qualification_target_profile(expected)
        demand(type(release.get("version")) is int and release["version"] == 3 and
               release.get("environment") == definition["environment"] and
               release.get("workload", {}).get("projectId") == definition["frontend"]["projectId"] and
               release.get("workload", {}).get("environment") == definition["frontend"]["workloadEnvironment"],
               "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    return expected


def require_receipt_profile(expected_profile, service, receipt, terminal):
    """Join the selected images' actual, intentionally different CLI schemas."""
    expected = require_profile(expected_profile, receipt, terminal)
    if expected is None:
        field = "version" if service == "frontend" else "schemaVersion"
        demand(receipt.get(field) != 2 and terminal.get(field) != 2, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
        return
    if service == "frontend":
        demand(type(receipt.get("version")) is int and receipt["version"] == 2 and
               type(terminal.get("version")) is int and terminal["version"] == 2,
               "QUALIFICATION_TARGET_PROFILE_REQUIRED")
    else:
        demand(type(receipt.get("schemaVersion")) is int and receipt["schemaVersion"] == 2,
               "QUALIFICATION_TARGET_PROFILE_REQUIRED")
        if service == "lash-her-community-api":
            demand(type(terminal.get("schemaVersion")) is int and terminal["schemaVersion"] == 2,
                   "QUALIFICATION_TARGET_PROFILE_REQUIRED")
        else:
            demand(service == "lash-her-course-api" and "schemaVersion" not in terminal,
                   "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")


def require_job_profile(expected_profile, job, *, frontend=False):
    expected = require_profile(expected_profile, job, job.get("target"))
    if expected is None:
        demand(job.get("target", {}).get("schemaVersion") != 2, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    if job.get("stagingVerification") is not None:
        require_profile(expected, job["stagingVerification"])
    field = "version" if frontend else "schemaVersion"
    demand(job.get(field) == (1 if expected is None else 2), "QUALIFICATION_TARGET_PROFILE_REQUIRED")
    if expected is not None:
        demand(type(job.get(field)) is int and (frontend or
               type(job["target"].get("schemaVersion")) is int and job["target"]["schemaVersion"] == 2),
               "QUALIFICATION_TARGET_PROFILE_REQUIRED")
    return expected


def read_input(root, relative, maximum=2_000_000):
    parts = Path(relative).parts
    demand(parts and not Path(relative).is_absolute() and ".." not in parts, "INPUT_PATH_REFUSED")
    file = root
    for part in parts:
        file = file / part
        demand(not file.is_symlink(), "INPUT_SYMLINK_REFUSED")
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        demand(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= maximum, "INPUT_FILE_REFUSED")
        chunks, count = [], 0
        while count <= maximum:
            chunk = os.read(fd, min(65536, maximum + 1 - count))
            if not chunk:
                break
            chunks.append(chunk)
            count += len(chunk)
        demand(count <= maximum, "INPUT_FILE_REFUSED")
        return b"".join(chunks)
    finally:
        os.close(fd)


def read_json(root, relative, *, expected_profile=None):
    expected = profile_context(expected_profile)
    raw = read_input(root, relative)
    if expected is not None:
        from qualification_target_profile import decode_qualification_target_json
        return decode_qualification_target_json(raw, "carrier")
    return json.loads(raw)


def file_hash(value):
    return hashlib.sha256(value).hexdigest()


def private_directory(directory):
    info = directory.lstat()
    demand(stat.S_ISDIR(info.st_mode) and not directory.is_symlink() and info.st_uid == os.getuid()
           and info.st_mode & 0o077 == 0, "PRIVATE_DIRECTORY_REQUIRED")


def write_json(directory, name, value):
    # Publish only complete, fsynced bytes and retain exclusive/no-overwrite
    # semantics. A failed directory sync must not leave our success file visible.
    fd, temporary = tempfile.mkstemp(prefix=f".{name}.", dir=directory)
    temporary = Path(temporary)
    linked = False
    try:
        with os.fdopen(fd, "w", closefd=False) as output:
            json.dump(value, output)
            output.write("\n")
            output.flush()
            os.fsync(fd)
        os.link(temporary, directory / name, follow_symlinks=False)
        linked = True
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except BaseException:
        if linked:
            # Only remove this invocation's inode, never a pre-existing record.
            try:
                if (directory / name).lstat().st_ino == os.fstat(fd).st_ino:
                    (directory / name).unlink()
            except OSError:
                pass
        raise
    finally:
        os.close(fd)
        try:
            temporary.unlink(missing_ok=True)
        except OSError:
            pass  # A private temporary-file cleanup failure cannot revoke durable output.


def write_exact_bytes(directory, name, raw):
    """Retain reviewed or producer-owned bytes; never restamp parsed receipts."""
    private_directory(directory)
    demand(isinstance(raw, bytes) and 0 < len(raw) <= 2_000_000
           and isinstance(name, str) and re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,180}", name),
           "EXACT_RECEIPT_BYTES_REFUSED")
    fd, temporary_name = tempfile.mkstemp(prefix=".exact-", dir=directory)
    temporary = Path(temporary_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as output:
            output.write(raw)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, directory / name, follow_symlinks=False)
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        # If directory fsync was uncertain, leave the actual original link
        # available for deliberate reconciliation; never overwrite it on retry.
        temporary.unlink(missing_ok=True)


def has_source_ci_receipt(release):
    approval = release.get("sourceApproval", {})
    if not isinstance(approval, dict):
        return False
    if approval.get("mode") == "single-operator-dispatch":
        return approval.get("operatorGithubUserId") == "8996309"
    revisions = release.get("phase2ContractRevisions")
    if (approval.get("mode") != "trusted-main-ci" or "operatorGithubUserId" in approval
            or release.get("contractPhase") != "p2" or not isinstance(revisions, dict)
            or set(revisions) != {"course", "community", "enrollmentEvent"}
            or not all(source_commit(sha) for sha in revisions.values())
            or revisions["enrollmentEvent"] != revisions["community"]):
        return False
    run_id, attempt, verified_at = (approval.get(field) for field in ("runId", "runAttempt", "verifiedAt"))
    if (not isinstance(run_id, str) or not re.fullmatch(r"[1-9][0-9]{0,19}", run_id)
            or type(attempt) is not int or not 1 <= attempt <= 9007199254740991
            or not isinstance(verified_at, str)
            or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", verified_at)):
        return False
    try:
        datetime.fromisoformat(verified_at.replace("Z", "+00:00"))
    except ValueError:
        return False
    sources, workflow = release.get("sources"), release.get("buildWorkflow")
    if not isinstance(sources, dict) or not isinstance(workflow, dict) or not isinstance(sources.get("frontend"), dict):
        return False
    if (workflow.get("repository") != "princessdardan/lash-her-frontend" or workflow.get("ref") != "refs/heads/main"
            or not source_commit(workflow.get("commit")) or workflow["commit"] != sources["frontend"].get("commit")
            or workflow.get("runId") != run_id or workflow.get("attempt") != str(attempt)):
        return False
    trigger = approval.get("trigger")
    if not isinstance(trigger, dict) or trigger.get("source") not in ("frontend", "course", "community"):
        return False
    name = trigger["source"]
    source = sources.get(name)
    return (isinstance(source, dict) and trigger.get("event") == ("workflow_run" if name == "frontend" else "repository_dispatch")
            and isinstance(trigger.get("actorGithubUserId"), str)
            and re.fullmatch(r"[1-9][0-9]{0,19}", trigger["actorGithubUserId"]) is not None
            and source_commit(trigger.get("commit")) and trigger["commit"] == source.get("commit")
            and isinstance(trigger.get("ciRunId"), str)
            and re.fullmatch(r"[1-9][0-9]{0,19}", trigger["ciRunId"]) is not None
            and trigger["ciRunId"] == source.get("ciRunId")
            and type(trigger.get("ciAttempt")) is int and trigger["ciAttempt"] > 0
            and trigger["ciAttempt"] == source.get("ciAttempt") and source.get("ciEvent") == "push")


def make_plan(bundle, *, expected_profile=None, native_successor_binding=None):
    expected = profile_context(expected_profile)
    demand(native_successor_binding is None or expected is None, "NATIVE_SUCCESSOR_PROFILE_REFUSED")
    demand(bundle.is_dir() and not bundle.is_symlink(), "BUNDLE_DIRECTORY_REQUIRED")
    release = read_json(bundle, "release.candidate.json", expected_profile=expected)
    candidate_profile(release, expected)
    environment, release_id = release.get("environment"), release.get("releaseId")
    demand(release.get("version") == (2 if expected is None else 3) and environment in ("staging", "production")
           and isinstance(release_id, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", release_id), "RELEASE_IDENTITY_REFUSED")
    demand(digest(release.get("contractManifestSha256")) and release.get("integration", {}).get("state") == "passed", "QUALIFIED_CANDIDATE_REQUIRED")
    contract_identity(release)
    demand(has_source_ci_receipt(release), "SOURCE_CI_RECEIPT_REQUIRED")
    for name, repository in (("frontend", "lash-her-frontend"), ("course", "lash-her-course-api"), ("community", "lash-her-community-api")):
        source = release.get("sources", {}).get(name, {})
        demand(source.get("repository") == f"https://github.com/princessdardan/{repository}.git"
               and source_commit(source.get("commit")) and source.get("requiredChecks") == "passed", "EXACT_PASSING_SOURCES_REQUIRED")
    jobs = {}
    for name, (service, migration_key, runtime_key) in SERVICES.items():
        job = read_json(bundle, f"jobs/{name}.json", expected_profile=expected)
        # Existing image preflight remains the complete API schema validator.
        # The host adds a context/version join, independently of image choice.
        if expected is not None:
            require_job_profile(expected, job)
        else:
            require_profile(expected, job, job.get("target"), job.get("stagingVerification"))
            demand(job.get("target", {}).get("schemaVersion") != 2, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
        require_contract_identity(release, job)
        images = {}
        for key, suffix in ((migration_key, "migration"), (runtime_key, "runtime")):
            artifact = release.get("artifacts", {}).get(key, {})
            image = artifact.get("image", "")
            prefix = f"ghcr.io/princessdardan/lash-her-platform-{name}-{suffix}@"
            demand(isinstance(image, str) and image.startswith(prefix) and digest(image[len(prefix):])
                   and artifact.get("scan") == "passed" and digest(artifact.get("sbomSha256"))
                   and digest(artifact.get("provenanceSha256")), "VERIFIED_IMMUTABLE_IMAGES_REQUIRED")
            images[suffix] = image
        target = job.get("target", {})
        demand(job.get("kind") == "operator-migration" and job.get("schemaVersion") == (1 if expected is None else 2) and job.get("operator") == "Dardan"
               and job.get("environment") == environment and job.get("releaseId") == release_id
               and target.get("service") == service and target.get("environment") == environment
               and job.get("sourceCommit") == release["sources"][name]["commit"]
               and job.get("migrationImageDigest") == images["migration"].split("@")[1]
               and job.get("runtimeImageDigest") == images["runtime"].split("@")[1]
               and job.get("contractSha256") == release["contractManifestSha256"].removeprefix("sha256:"), "JOB_CANDIDATE_MISMATCH")
        demand(isinstance(target.get("host"), str) and re.fullmatch(r"[a-z0-9.-]+", target["host"])
               and "-pooler" not in target["host"] and all(isinstance(target.get(key), str)
               and re.fullmatch(r"[A-Za-z0-9_-]+", target[key]) for key in ("database", "user"))
               and isinstance(target.get("approvedPendingTags"), list) and all(isinstance(tag, str)
               and re.fullmatch(r"[0-9]{4}_[a-z0-9_]+", tag) for tag in target["approvedPendingTags"]), "SAFE_TARGET_IDENTITY_REQUIRED")
        schema = read_input(bundle, f"schema/{name}.json")
        demand(file_hash(schema) == job.get("schemaBaselineSha256"), "SCHEMA_BASELINE_HASH_MISMATCH")
        if environment == "production":
            staging = job.get("stagingVerification", {})
            demand(isinstance(staging, dict) and staging.get("receiptRef") == f"staging/{name}", "STAGING_RECEIPT_REQUIRED")
            previous = read_json(bundle, f"staging/{name}/database-receipt.json")
            outcome = read_json(bundle, f"staging/{name}/job-outcome.json")
            require_receipt_profile(expected, service, previous, outcome)
            require_contract_identity(release, previous, outcome)
            demand(previous.get("status") == "DATABASE_VERIFIED" and previous.get("environment") == "staging"
                   and previous.get("service") == service and previous.get("failureCode") is None
                   and outcome.get("status") == "DATABASE_VERIFIED", "PASSING_STAGING_MIGRATION_REQUIRED")
            for key in ("sourceCommit", "migrationImageDigest", "runtimeImageDigest", "contractSha256"):
                demand(previous.get(key) == staging.get(key) == job.get(key), "STAGING_ARTIFACT_MISMATCH")
            demand(previous.get("artifactSha256") == staging.get("artifactSha256") == target.get("artifactSha256"), "STAGING_SQL_ARTIFACT_MISMATCH")
        jobs[name] = {"job": job, "schema": schema, "image": images["migration"], "service": service}
    if "frontendMigration" in release.get("artifacts", {}) or (bundle / "jobs/frontend.json").exists():
        jobs["frontend"] = frontend_plan(bundle, release, expected_profile=expected)
    if environment == "production" and native_successor_binding is not None:
        from successor_bundle_check import verify_native
        verify_native(bundle, release, jobs, native_successor_binding)
    elif environment == "production":
        acceptance = read_json(bundle, "staging/acceptance.json")
        require_contract_identity(release, acceptance)
        demand(acceptance.get("status") == "STAGING_VERIFIED" and acceptance.get("environment") == "staging"
               and acceptance.get("contractManifestSha256") == release["contractManifestSha256"], "STAGING_ACCEPTANCE_REQUIRED")
        for name in ("frontend", "course", "community"):
            demand(acceptance.get("sources", {}).get(name, {}).get("commit") == release["sources"][name]["commit"], "STAGING_SOURCE_MISMATCH")
        for key in ("gateway", "courseMigration", "courseRuntime", "communityMigration", "communityRuntime", *(("frontendMigration",) if "frontend" in jobs else ())):
            demand(acceptance.get("artifacts", {}).get(key, {}).get("image") == release.get("artifacts", {}).get(key, {}).get("image")
                   and isinstance(release.get("artifacts", {}).get(key, {}).get("image"), str), "STAGING_IMAGE_MISMATCH")
        demand(all(acceptance.get("checks", {}).get(name) == "passed" for name in
                   ("application-smoke", "workload-oidc", "worker-recovery", "database-lineage")), "STAGING_APPLICATION_CHECKS_REQUIRED")
        recovery = read_json(bundle, "recovery.json")
        demand(recovery.get("environment") == "production" and recovery.get("operator") == "Dardan", "PRODUCTION_RECOVERY_REVIEW_REQUIRED")
        for name, info in jobs.items():
            item = recovery.get("databases", {}).get(name, {})
            demand(item.get("host") == info["job"]["target"].get("host") and item.get("database") == info["job"]["target"].get("database")
                   and isinstance(item.get("backupRef"), str) and item["backupRef"]
                   and isinstance(item.get("restoreRehearsalRef"), str) and item["restoreRehearsalRef"], "PRODUCTION_RECOVERY_TARGET_MISMATCH")
    return release, jobs


def frontend_plan(bundle, release, *, expected_profile=None):
    expected = profile_context(expected_profile)
    candidate_profile(release, expected)
    job = read_json(bundle, "jobs/frontend.json", expected_profile=expected)
    artifact = release["artifacts"].get("frontendMigration", {})
    image, prefix = artifact.get("image", ""), "ghcr.io/princessdardan/lash-her-platform-frontend-migration@"
    demand(isinstance(image, str) and image.startswith(prefix) and digest(image[len(prefix):])
           and artifact.get("scan") == "passed" and digest(artifact.get("sbomSha256")) and digest(artifact.get("provenanceSha256")), "VERIFIED_FRONTEND_IMAGE_REQUIRED")
    target, source = job.get("target", {}), release.get("frontendMigration", {})
    require_profile(expected, job, target, source)
    if expected is not None:
        require_job_profile(expected, job, frontend=True)
    else:
        require_profile(expected, job.get("stagingVerification"))
    require_contract_identity(release, source, job)
    demand(job.get("version") == (1 if expected is None else 2) and job.get("operator") == "Dardan" and job.get("environment") == release["environment"]
           and job.get("releaseId") == release["releaseId"] and job.get("sourceCommit") == source.get("sourceCommit") == release["sources"]["frontend"]["commit"]
           and job.get("migrationImageDigest") == image.split("@")[1] and job.get("contractManifestSha256") == source.get("contractManifestSha256") == release["contractManifestSha256"]
           and isinstance(job.get("sqlArtifactSha256"), str) and re.fullmatch(r"[a-f0-9]{64}", job["sqlArtifactSha256"])
           and job["sqlArtifactSha256"] == source.get("sqlArtifactSha256"), "FRONTEND_JOB_CANDIDATE_MISMATCH")
    if expected is not None:
        demand(type(job.get("version")) is int, "QUALIFICATION_TARGET_PROFILE_REQUIRED")
    demand(isinstance(target.get("host"), str) and re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)+", target["host"]) and "-pooler" not in target["host"]
           and all(isinstance(target.get(key), str) and re.fullmatch(r"[A-Za-z0-9_-]{1,63}", target[key]) for key in ("database", "user", "runtimeRole"))
           and target["user"] != target["runtimeRole"] and target.get("serverMajor") in (16, 18)
           and isinstance(target.get("port"), int) and 0 < target["port"] < 65536
           and isinstance(target.get("allowEmptyBootstrap"), bool) and isinstance(target.get("approvedPendingTags"), list)
           and all(isinstance(tag, str) and re.fullmatch(r"[0-9]{4}_[a-z0-9_]+", tag) for tag in target["approvedPendingTags"]), "FRONTEND_TARGET_MISMATCH")
    schema = read_input(bundle, "schema/frontend.json")
    baseline = json.loads(schema)
    canonical = json.dumps(baseline, separators=(",", ":"), ensure_ascii=False).encode("utf8")
    demand(file_hash(canonical) == job.get("schemaBaselineSha256") == source.get("schemaBaselines", {}).get(str(target["serverMajor"]))
           and baseline.get("version") == 1 and baseline.get("serverMajor") == target["serverMajor"]
           and baseline.get("sqlArtifactSha256") == job["sqlArtifactSha256"], "FRONTEND_SCHEMA_BINDING_REFUSED")
    # The packaged CLI independently checks the full schema and production
    # receipt bindings during network-disabled preflight before any credential.
    return {"job": job, "schema": schema, "image": image, "service": "frontend", "frontend": True}


def credential_names(name, environment):
    if name == "frontend":
        key = "FRONTEND_STAGING_MIGRATION_DATABASE_URL" if environment == "staging" else "FRONTEND_PROD_MIGRATION_DATABASE_URL"
        return key, key
    key = "STAGING_DATABASE_URL" if environment == "staging" else "PROD_DATABASE_URL"
    return f"{name.upper()}_{key}", key


def docker_arguments(image, input_directory, receipt_directory, environment, release_id, user, name,
                     checking=False, frontend=False, *, expected_profile=None, production_postgres_ca=None):
    expected = profile_context(expected_profile)
    mode = "--check" if checking else "--execute"
    if expected is not None:
        mode += "-profiled-current"
    private = not checking and production_postgres_ca is not None
    if private:
        demand(environment == "production" and expected is None, "PRODUCTION_MIGRATION_NETWORK_REQUIRED")
    network = "none" if checking else "lash-her-production-postgres" if private else "bridge"
    args = ["docker", "run", "--rm", "--name", name, "--network", network,
            "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--user", user,
            "--memory", "256m", "--cpus", "0.5", "--pids-limit", "128", "--tmpfs", "/tmp:size=32m,mode=1777",
            "--mount", f"type=bind,src={input_directory},dst=/run/release-input,readonly"]
    if not checking:
        args += ["--mount", f"type=bind,src={receipt_directory},dst=/run/release-receipts"]
        if private:
            args += ["--ip", "172.29.60.20",
                     "--mount", f"type=bind,src={production_postgres_ca},dst=/run/lash-postgres-ca.pem,readonly",
                     "--env", "NODE_EXTRA_CA_CERTS=/run/lash-postgres-ca.pem"]
        if frontend:
            args += ["--env", credential_names("frontend", environment)[1]]
        else:
            args += ["--env", "DATABASE_TARGET", "--env", credential_names("course", environment)[1]]
    args += ["--entrypoint", "node", image, "ops/platform/frontend-image.mjs" if frontend else "dist-migration/scripts/run-operator-migration.js",
             mode]
    if frontend:
        args += ["/run/release-input/candidate.json"]
    args += ["/run/release-input/job.json", "/run/release-input/schema.json"]
    if not checking:
        args += ["--confirm", f"{environment}/{release_id}", "/run/release-receipts"]
    return args


def suspend_runtime(environment, env, *, _runner=None):
    runner = subprocess.run if _runner is None else _runner
    project = f"lash-her-{environment}"
    inventory = runner(["docker", "ps", "--filter", f"label=com.docker.compose.project={project}",
                                "--format", '{{.ID}} {{.Label "com.docker.compose.service"}}'],
                               check=True, capture_output=True, text=True, env=env, timeout=30)
    allowed = {"gateway", "course-api", "course-tls", "course-publisher", "course-snapshot", "community-api", "community-tls", "community-worker", "course-media", "course-export-cleanup"}
    ids = []
    long_grace = False
    lines = inventory.stdout.splitlines()
    demand(len(lines) <= 32, "RUNTIME_INVENTORY_REFUSED")
    for line in lines:
        parts = line.split()
        demand(len(parts) == 2 and re.fullmatch(r"[a-f0-9]{12,64}", parts[0]) and parts[1] in allowed, "RUNTIME_INVENTORY_REFUSED")
        ids.append(parts[0])
        long_grace = long_grace or parts[1] in ("course-media", "course-export-cleanup")
    if ids:
        grace = 60 if long_grace else 30
        runner(["docker", "stop", "--timeout", str(grace), *ids], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=grace + 30)
    remaining = runner(["docker", "ps", "-q", "--filter", f"label=com.docker.compose.project={project}"],
                               check=True, capture_output=True, text=True, env=env, timeout=30)
    demand(not remaining.stdout.strip(), "WRITERS_NOT_SUSPENDED")
    return ids


def cleanup_migration_container(runner, name, env):
    runner(["docker", "rm", "--force", name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, timeout=30)
    inventory = runner(["docker", "container", "ls", "--all", "--filter", f"name=^/{name}$", "--format", "{{.ID}}"],
                       check=True, capture_output=True, text=True, env=env, timeout=30)
    demand(not inventory.stdout.strip(), "MIGRATION_CONTAINER_CLEANUP_UNVERIFIED")


def profiled_current_action_id(scope, selected):
    """Fixed source scope selects only a canonical action identity, never a path."""
    from p2_profiled_current_scope import P2ProfiledCurrentScope, P2ProfiledReplacementScope
    demand(type(scope) in (P2ProfiledCurrentScope, P2ProfiledReplacementScope), "PROFILED_CURRENT_PROCESS_LOCAL_SCOPE_REQUIRED")
    recovery = scope.recovery_action_id
    if recovery is None:
        return selected["releaseId"]
    demand(isinstance(recovery, str) and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", recovery)
           and recovery != selected["releaseId"], "PROFILED_CURRENT_RECOVERY_ACTION_REQUIRED")
    return recovery


def profiled_current_job_hashes(bundle):
    """Bind reviewed API pending chains to the actual raw host job files."""
    return {name: file_hash(read_input(bundle, f"jobs/{name}.json")) for name in SERVICES}


def profiled_current_attempt(scope, results, selected, kind):
    action = profiled_current_action_id(scope, selected)
    demand(kind in ("migration", "runtime"), "PROFILED_CURRENT_ATTEMPT_KIND_REFUSED")
    from p2_profiled_current_scope import P2ProfiledReplacementScope
    if type(scope) is P2ProfiledReplacementScope:
        return results / (kind + "-profiled-frontend-replacement-" + action)
    if scope.recovery_action_id is not None:
        return results / (kind + "-profiled-current-recovery-" + action)
    return results / (("runtime-" if kind == "runtime" else "") + action)


def execute(bundle, results, apply=False, confirmation=None, lock_path=Path("/run/lock/lash-her-release.lock"), after_migrations=None, docker_env=None, before_frontend_migration=None, _p2_scope=None, *, expected_profile=None, _profiled_current_scope=None, _profiled_replacement_scope=None,
            production_postgres_ca=None, close_production_migration_logins=None, _successor_scope=None):
    expected = profile_context(expected_profile)
    replacement = _profiled_replacement_scope is not None
    demand(not replacement or _profiled_current_scope is None, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    profiled_scope = _profiled_replacement_scope if replacement else _profiled_current_scope
    if _p2_scope is not None:
        from p2_profiled_current_scope import P2ProfiledReplacementScope
        demand(type(_p2_scope) is not P2ProfiledReplacementScope, "PROFILED_REPLACEMENT_PROCESS_LOCAL_SCOPE_REQUIRED")
    # Only the fixed host parent can supply this actual process-local scope.
    # Public profiled CLI apply and JSON/callback lookalikes still refuse before I/O.
    demand(profiled_scope is None or apply and expected is not None and _p2_scope is None
           and before_frontend_migration is None, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
    if apply and expected is not None:
        demand(profiled_scope is not None and _p2_scope is None
               and before_frontend_migration is None, "QUALIFICATION_TARGET_PROFILE_POLICY_REFUSED")
        from p2_profiled_current_scope import P2ProfiledCurrentScope, P2ProfiledReplacementScope
        demand(type(profiled_scope) is (P2ProfiledReplacementScope if replacement else P2ProfiledCurrentScope),
               "PROFILED_CURRENT_PROCESS_LOCAL_SCOPE_REQUIRED")
        import release as runtime
        demand(after_migrations is not None and
               runtime.profiled_current_migration_continuation(profiled_scope) is after_migrations,
               "PROFILED_CURRENT_FIXED_RUNTIME_CONTINUATION_REQUIRED")
        profiled_scope.verify()
    active_scope = profiled_scope if profiled_scope is not None else _p2_scope
    native_successor_binding = None
    if _successor_scope is not None:
        from successor_migration import SuccessorMigrationScope
        demand(type(_successor_scope) is SuccessorMigrationScope, "SUCCESSOR_READ_ONLY_FRONTEND_SCOPE_REQUIRED")
        if (bundle / "binding.json").exists():
            native_successor_binding = _successor_scope.binding
    release, jobs = make_plan(bundle, expected_profile=expected, native_successor_binding=native_successor_binding)
    environment, release_id = release["environment"], release["releaseId"]
    frontend_read_only = "frontend" in jobs and jobs["frontend"]["job"]["target"]["approvedPendingTags"] == []
    if _successor_scope is not None:
        demand(apply and environment == "production"
               and active_scope is None and expected is None and frontend_read_only
               and before_frontend_migration is None and production_postgres_ca is None
               and close_production_migration_logins is None and after_migrations is None,
               "SUCCESSOR_READ_ONLY_FRONTEND_SCOPE_REQUIRED")
        _successor_scope.validate_release(release, jobs)
        production_postgres_ca = _successor_scope.certificate
        close_production_migration_logins = _successor_scope.close
    plan = {"releaseId": release_id, "environment": environment, "operator": "Dardan", "operation": "migrations-only",
            "targets": {name: {"host": info["job"]["target"].get("host"), "database": info["job"]["target"].get("database"),
                               "pendingTags": info["job"]["target"].get("approvedPendingTags"), "image": info["image"]} for name, info in jobs.items()},
            "trafficAuthorized": False, "credentialsRead": False, "maintenanceRequired": True}
    plan.update(contract_identity(release))
    if expected is not None:
        plan.update(version=2, qualificationTargetProfile=expected)
    if "frontend" in jobs:
        plan.update(frontendMigrationMode="verify-current-only" if frontend_read_only else "apply-forward",
                    frontendProducerSuspensionRequired=not frontend_read_only)
    if not apply:
        return plan
    demand(confirmation == f"{environment}/{release_id}", "EXPLICIT_OPERATOR_CONFIRMATION_REQUIRED")
    private_postgres = any(info["job"]["target"]["host"] == "postgres.production.lashher.internal" for info in jobs.values())
    if private_postgres:
        demand(environment == "production" and active_scope is None and expected is None
               and production_postgres_ca is not None and (callable(before_frontend_migration) or _successor_scope is not None)
               and callable(close_production_migration_logins) and set(jobs) == {"frontend", "course", "community"}
               and all(info["job"]["target"]["host"] == "postgres.production.lashher.internal" for info in jobs.values()),
               "PRODUCTION_POSTGRES_COORDINATOR_REQUIRED")
    else:
        demand(production_postgres_ca is None and close_production_migration_logins is None,
               "PRODUCTION_MIGRATION_NETWORK_REQUIRED")
    private_directory(results)
    for directory in (results.resolve(), bundle.resolve()):
        demand(not any((parent / ".git").exists() for parent in (directory, *directory.parents)), "RELEASE_ARTIFACTS_OUTSIDE_CHECKOUT_REQUIRED")
    demand("," not in str(results.resolve()) and "," not in str(bundle.resolve()), "MOUNT_PATH_REFUSED")
    # Only the fixed P2 broker can pass a process-local scope retaining its real
    # flock and live frontend PostgreSQL observer. The public CLI has no option.
    if active_scope is not None:
        from p2_release_scope import P2ReleaseScope
        demand(isinstance(active_scope, P2ReleaseScope) and "frontend" in jobs
               and before_frontend_migration is None, "P2_PROCESS_LOCAL_SCOPE_REQUIRED")
        if profiled_scope is not None:
            demand(frontend_read_only is not replacement and release.get("contractPhase") == "p2",
                   "PROFILED_REPLACEMENT_FRONTEND_APPLY_FORWARD_REQUIRED" if replacement else
                   "PROFILED_CURRENT_FRONTEND_CURRENT_ONLY_REQUIRED")
        active_scope.require_release(release, jobs)
        active_scope.require_frontend(release, jobs["frontend"])
    inherited = _successor_scope if _successor_scope is not None else active_scope
    lock_fd = (inherited.descriptor if inherited is not None else
               os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600))
    try:
        demand(stat.S_ISREG(os.fstat(lock_fd).st_mode) and os.fstat(lock_fd).st_uid == os.getuid(), "RELEASE_LOCK_REFUSED")
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        attempt = (profiled_current_attempt(profiled_scope, results, release, "migration")
                   if profiled_scope is not None else results / release_id)
        attempt.mkdir(mode=0o700)  # Existing/uncertain attempts never overwrite or retry.
        write_json(attempt, "started.json", plan)
        if profiled_scope is None:
            write_json(attempt, "candidate.json", release)
        else:
            original_candidate = read_input(bundle, "release.candidate.json")
            demand(file_hash(original_candidate) == active_scope.candidate_sha256,
                   "PROFILED_CURRENT_ORIGINAL_CANDIDATE_CHANGED")
            write_exact_bytes(attempt, "candidate.json", original_candidate)
        outcome = {"status": "FAILED_REQUIRES_REVIEW", "releaseId": release_id, "environment": environment, "trafficAuthorized": False}
        outcome.update(contract_identity(release))
        if profiled_scope is not None:
            outcome.update(version=2, qualificationTargetProfile=expected,
                           frontendSqlApplied=replacement, historicalProviderClosureClaimed=False,
                           oldP200Qualified=False, nativeSchedulesEnabled=False, releaseAccepted=False)
        base_env = dict(docker_env) if docker_env is not None else {
            key: os.environ[key] for key in ("PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG") if key in os.environ}
        uid, gid = (65532, 65532) if os.getuid() == 0 else (os.getuid(), os.getgid())
        prepared = []
        try:
            if replacement:
                # The original source already applied FE SQL while retaining
                # its advisory lock. Preserve its bytes without ever preparing
                # or starting a frontend migration container.
                outcome["phase"] = "retain-replacement-frontend-proof"
                original_database, original_started, postflight = active_scope.frontend_replacement_receipt_bytes()
                frontend_receipts = attempt / "frontend"
                frontend_receipts.mkdir(mode=0o700)
                for name, raw in (("database-receipt.json", original_database),
                                  ("frontend-continuation-started.json", original_started),
                                  ("frontend-replacement-written-observation.json", postflight)):
                    write_exact_bytes(frontend_receipts, name, raw)
                write_json(frontend_receipts, "frontend-continuation-open.json", {
                    "version": 2, "qualificationTargetProfile": expected, "status": "FRONTEND_CONTINUATION_STILL_OPEN",
                    "environment": environment, "releaseId": release_id, "frontendSqlApplied": True,
                    "sqlReplayed": False, "trafficAuthorized": False})
                outcome.update(frontendMigrationMode="apply-forward", frontendReadOnlyVerified=False,
                               frontendSqlReplayed=False, frontendReplacementReadbackSha256=file_hash(postflight),
                               frontendContinuationStartedSha256=file_hash(original_started))
            for name, info in jobs.items():
                if replacement and name == "frontend":
                    continue
                if active_scope is not None:
                    active_scope.verify()
                outcome["phase"] = f"image-preflight-{name}"
                inputs, receipts = attempt / f"{name}-input", attempt / name
                inputs.mkdir(mode=0o700); receipts.mkdir(mode=0o700)
                if profiled_scope is None:
                    write_json(inputs, "job.json", info["job"])
                    if info.get("frontend"):
                        write_json(inputs, "candidate.json", release)
                elif name == "frontend":
                    write_exact_bytes(inputs, "job.json", read_input(bundle, "jobs/frontend.json"))
                    write_exact_bytes(inputs, "candidate.json", original_candidate)
                else:
                    raw_job = active_scope.api_job_bytes(name)
                    demand(raw_job == read_input(bundle, f"jobs/{name}.json"),
                           "PROFILED_CURRENT_API_JOB_BYTES_CHANGED")
                    write_exact_bytes(inputs, "job.json", raw_job)
                (inputs / "schema.json").write_bytes(info["schema"])
                for file in inputs.iterdir():
                    file.chmod(0o400)
                    if os.getuid() == 0:
                        os.chown(file, uid, gid)
                if os.getuid() == 0:
                    os.chown(inputs, uid, gid)
                    if profiled_scope is None or name != "frontend":
                        os.chown(receipts, uid, gid)
                prepared.append((name, info, inputs, receipts))
                runner = inherited.run if inherited is not None else subprocess.run
                if _successor_scope is not None:
                    _successor_scope.verify_cached_image(info["image"])
                else:
                    runner(["docker", "pull", info["image"]], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=base_env, timeout=180)
                preflight_name = (f"lash-p2-profiled-current-image-check-{uuid4().hex}"
                                  if profiled_scope is not None else f"lash-check-{name}-{release_id}")
                args = docker_arguments(info["image"], inputs.resolve(), receipts.resolve(), environment, release_id, f"{uid}:{gid}", preflight_name, True, info.get("frontend", False), expected_profile=expected)
                if profiled_scope is not None or _successor_scope is not None:
                    args[2:2] = ["--pull", "never", "--platform", "linux/amd64"]
                if replacement:
                    args[2:2] = ["--label", active_scope.runtime_cleanup_label]
                try:
                    runner(args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=base_env, timeout=30)
                finally:
                    if _successor_scope is not None:
                        _successor_scope.cleanup(preflight_name, base_env)
                    elif replacement:
                        active_scope.cleanup_runtime_helper(preflight_name, base_env)
                    elif profiled_scope is not None:
                        cleanup_migration_container(runner, preflight_name, base_env)
            # Validate every job in its exact migration image before database credentials are read.
            outcome["phase"] = "credential-validation"
            credentials = {name: os.environ.get(credential_names(name, environment)[0]) for name in jobs
                           if name != "frontend" or active_scope is None}
            demand(all(credentials.values()), "NAMED_MIGRATION_CREDENTIAL_REQUIRED")
            if active_scope is not None:
                active_scope.require_frontend(release, jobs["frontend"])
            elif "frontend" in jobs and (not frontend_read_only or before_frontend_migration is not None):
                outcome["phase"] = "frontend-producer-suspension"
                # Vercel writers/schedules are outside Docker. Only the reviewed
                # full release coordinator can suspend/drain and verify them;
                # no JSON flag, shell hook or standalone CLI can assert this.
                demand(before_frontend_migration is not None, "FRONTEND_QUIESCENCE_COORDINATOR_REQUIRED")
                quiescence = before_frontend_migration(release, attempt)
                demand(isinstance(quiescence, dict) and quiescence.get("status") == "FRONTEND_PRODUCERS_SUSPENDED"
                       and quiescence.get("environment") == environment
                       and isinstance(release.get("workload", {}).get("projectId"), str)
                       and re.fullmatch(r"prj_[A-Za-z0-9]+", release["workload"]["projectId"])
                       and quiescence.get("projectId") == release.get("workload", {}).get("projectId"), "FRONTEND_QUIESCENCE_IDENTITY_REFUSED")
                # Keep provider responses/credentials out of the common receipt.
                write_json(attempt, "frontend-quiescence.json", {key: quiescence[key] for key in ("status", "environment", "projectId")})
            if frontend_read_only:
                # A current frontend must prove schema/lineage/roles through its
                # read-only image session before any API database is changed.
                # An empty reviewed list alone never establishes a no-op.
                prepared.sort(key=lambda item: item[0] != "frontend")
            outcome["phase"] = "suspend-runtime"
            if _successor_scope is not None:
                outcome["phase"] = "open-successor-migration-logins"
                _successor_scope.arm(credentials)
                outcome["stoppedRuntimeContainers"] = []
            elif profiled_scope is not None:
                outcome["stoppedRuntimeContainers"] = active_scope.suspend_api_runtime(environment, base_env)
            else:
                if active_scope is not None:
                    active_scope.before_api_suspension()
                outcome["stoppedRuntimeContainers"] = suspend_runtime(environment, base_env)
                if active_scope is not None:
                    active_scope.after_api_suspension()
            outcome["runtimeResumed"] = False
            for name, info, inputs, receipts in prepared:
                if _successor_scope is not None:
                    _successor_scope.verify()
                if active_scope is not None:
                    active_scope.verify()
                    if name == "frontend":
                        # SQL already committed in the still-held Node session.
                        # Preserve that original stage; do not fabricate its
                        # terminal receipt, invoke SQL again or reacquire PG.
                        receipt = active_scope.require_frontend(release, info)
                        if profiled_scope is None:
                            write_json(receipts, "database-receipt.json", receipt)
                        else:
                            original_database, original_started = active_scope.frontend_current_receipt_bytes()
                            from qualification_target_profile import decode_qualification_target_json
                            demand(decode_qualification_target_json(original_database, "carrier") == receipt,
                                   "PROFILED_CURRENT_ORIGINAL_FRONTEND_RECEIPT_CHANGED")
                            started = decode_qualification_target_json(original_started, "carrier")
                            require_receipt_profile(expected, "frontend", receipt, started)
                            require_contract_identity(release, receipt, started)
                            demand(started.get("status") == "FRONTEND_CONTINUATION_STARTED"
                                   and started.get("releaseId") == release_id
                                   and started.get("sourceCommit") == receipt.get("sourceCommit")
                                   and started.get("databaseVerified") is True,
                                   "PROFILED_CURRENT_ORIGINAL_FRONTEND_CONTINUATION_REQUIRED")
                            write_exact_bytes(receipts, "database-receipt.json", original_database)
                            write_exact_bytes(receipts, "frontend-continuation-started.json", original_started)
                        continuation = {
                            "status": "FRONTEND_CONTINUATION_STILL_OPEN", "environment": environment,
                            "releaseId": release_id, "sqlReplayed": False, "trafficAuthorized": False}
                        if profiled_scope is not None:
                            continuation.update(version=2, qualificationTargetProfile=expected,
                                                frontendSqlApplied=False)
                            outcome.update(frontendMigrationMode="verify-current-only", frontendReadOnlyVerified=True)
                        write_json(receipts, "frontend-continuation-open.json", continuation)
                        continue
                outcome["phase"] = f"apply-{name}"
                if profiled_scope is not None:
                    demand(read_input(inputs, "job.json") == active_scope.api_job_bytes(name),
                           "PROFILED_CURRENT_API_JOB_BYTES_CHANGED")
                env = {**base_env, credential_names(name, environment)[1]: credentials[name],
                       **({} if info.get("frontend") else {"DATABASE_TARGET": environment})}
                action = profiled_current_action_id(profiled_scope, release) if profiled_scope is not None else release_id
                container_name = f"lash-migrate-{name}-{action}"
                args = docker_arguments(info["image"], inputs.resolve(), receipts.resolve(), environment, release_id, f"{uid}:{gid}", container_name, frontend=info.get("frontend", False), expected_profile=expected, production_postgres_ca=production_postgres_ca)
                if profiled_scope is not None or _successor_scope is not None:
                    args[2:2] = ["--pull", "never", "--platform", "linux/amd64"]
                if replacement:
                    args[2:2] = ["--label", active_scope.runtime_cleanup_label]
                log_fd = os.open(receipts / "container.log", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                try:
                    runner = inherited.run if inherited is not None else subprocess.run
                    runner(args, check=True, stdout=log_fd, stderr=log_fd, env=env, timeout=1260)
                finally:
                    os.close(log_fd)
                    # Also cleans up a container left running by a timed-out/interrupted Docker CLI.
                    if _successor_scope is not None:
                        _successor_scope.cleanup(container_name, base_env)
                    elif replacement:
                        active_scope.cleanup_runtime_helper(container_name, base_env)
                    else:
                        cleanup = active_scope.run if profiled_scope is not None else subprocess.run
                        cleanup_migration_container(cleanup, container_name, base_env)
                receipt = read_json(receipts, "database-receipt.json", expected_profile=expected)
                terminal = read_json(receipts, "job-outcome.json", expected_profile=expected)
                require_receipt_profile(expected, info["service"], receipt, terminal)
                require_contract_identity(release, info["job"], receipt, terminal)
                demand(receipt.get("status") == "DATABASE_VERIFIED" and terminal.get("status") == "DATABASE_VERIFIED"
                       and receipt.get("environment") == environment and receipt.get("releaseId") == release_id
                       and receipt.get("service") == info["service"] and receipt.get("failureCode") is None and terminal.get("failureCode") is None, "MIGRATION_OUTCOME_REFUSED")
                fields = ("sourceCommit", "migrationImageDigest", "sqlArtifactSha256", "contractManifestSha256", "schemaBaselineSha256") if info.get("frontend") else (
                    "sourceCommit", "migrationImageDigest", "runtimeImageDigest", "contractSha256", "schemaBaselineSha256")
                for field in fields:
                    demand(receipt.get(field) == info["job"].get(field), "MIGRATION_RECEIPT_BINDING_REFUSED")
                    if info.get("frontend"):
                        demand(terminal.get(field) == receipt.get(field), "FRONTEND_TERMINAL_BINDING_REFUSED")
                if info.get("frontend"):
                    demand(receipt.get("schemaVerified") is True and receipt.get("runtimeRoleVerified") is True
                           and terminal.get("environment") == environment and terminal.get("releaseId") == release_id
                           and terminal.get("service") == "frontend" and terminal.get("target") == receipt.get("target"), "FRONTEND_POSTFLIGHT_REQUIRED")
                    if frontend_read_only:
                        demand(receipt.get("migrationMode") == terminal.get("migrationMode") == "verify-current-only"
                               and receipt.get("readOnlyVerified") is True and terminal.get("readOnlyVerified") is True
                               and receipt.get("applied") == [], "FRONTEND_READ_ONLY_VERIFICATION_REQUIRED")
                        outcome["frontendMigrationMode"] = "verify-current-only"
                        outcome["frontendReadOnlyVerified"] = True
            if close_production_migration_logins is not None:
                outcome["phase"] = "close-production-migration-logins"
                close_production_migration_logins()
            outcome["status"] = ("API_DATABASES_VERIFIED_FRONTEND_CONTINUATION_OPEN" if active_scope is not None
                                 else "DATABASES_VERIFIED")
            outcome["phase"] = "completed"
            outcome["candidateSha256"] = file_hash(read_input(attempt, "candidate.json"))
            outcome["databaseReceiptSha256"] = {name: file_hash(read_input(receipts, "database-receipt.json")) for name, _info, _inputs, receipts in prepared}
            if replacement:
                current_frontend_bytes = active_scope.frontend_replacement_receipt_bytes()
                demand(current_frontend_bytes == (original_database, original_started, postflight)
                       and tuple(read_input(frontend_receipts, name) for name in (
                           "database-receipt.json", "frontend-continuation-started.json", "frontend-replacement-written-observation.json"))
                           == current_frontend_bytes, "P2_REPLACEMENT_RETAINED_BYTES_CHANGED")
                outcome["databaseReceiptSha256"]["frontend"] = file_hash(original_database)
        except BaseException as error:
            outcome["status"] = "FAILED_REQUIRES_REVIEW"
            code = str(error)
            outcome["failureCode"] = code if isinstance(error, ValueError) and re.fullmatch(r"[A-Z_]{1,80}", code) else "EXECUTION_OR_INPUT_FAILURE"
            raise
        finally:
            try:
                if close_production_migration_logins is not None:
                    close_production_migration_logins()
            finally:
                write_json(attempt, "migration-outcome.json", outcome)
        # A reviewed in-process runtime coordinator may continue only after the
        # database stage's terminal receipt is durable, while this flock remains
        # held. There is no command/JSON/environment hook or CLI bypass.
        if after_migrations is not None:
            return after_migrations(attempt, release, outcome)
        return outcome
    finally:
        if inherited is None:
            os.close(lock_fd)


def main():
    # The fixed installed file also supports Python's isolated (-I) entry.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("results", type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--confirm")
    parser.add_argument("--profiled-current", action="store_true")
    args = parser.parse_args()
    expected = None
    if args.profiled_current:
        from qualification_target_profile import STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE
        expected = profile_context(STAGING_CURRENT_QUALIFICATION_TARGET_PROFILE)
    def interrupted(signum, _frame):
        raise SystemExit(130 if signum == signal.SIGINT else 143)
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    lock = Path(tempfile.gettempdir()) / f"lash-her-release-{os.getuid()}.lock" if sys.platform == "darwin" else Path("/run/lock/lash-her-release.lock")
    try:
        print(json.dumps(execute(args.bundle, args.results, args.apply, args.confirm, lock, expected_profile=expected)))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        print(json.dumps({"status": "MIGRATION_RELEASE_REFUSED", "reviewRequired": True, "trafficAuthorized": False}), file=sys.stderr)
        raise SystemExit(1)


if __name__ == "__main__":
    main()
