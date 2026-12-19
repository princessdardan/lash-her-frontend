"""Stage one exact protected production frontend under the successor's retained lock."""

from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import sys
import time
import urllib.error
import urllib.request
from urllib.parse import parse_qsl, unquote, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import migrate
import vercel
from automatic_production_promotion import aliases
from successor_migration import CERTIFICATE, HOST, ROOT, retained_lock, query


PROJECT = vercel.PROJECTS["production"]
FLAGS = (
    "INTEGRATION_CUSTOMER_ACCESS_ENABLED", "INTEGRATION_COURSE_READS_ENABLED", "INTEGRATION_CHECKOUT_ENABLED",
    "INTEGRATION_ENTITLEMENT_RECOVERY_ENABLED", "INTEGRATION_COMMUNITY_READS_ENABLED", "INTEGRATION_COMMUNITY_WRITES_ENABLED",
    "INTEGRATION_LEARNING_ROUTES_ENABLED", "CUSTOMER_AUTH_ENABLED", "CUSTOMER_ACCOUNT_LIFECYCLE_ENABLED",
    "CUSTOMER_ACCOUNT_LIFECYCLE_RECOVERY_ENABLED",
)
GATEWAY = "https://api.lashher.com"
demand = migrate.demand


def raw_request(url, headers):
    demand(re.fullmatch(r"https://[a-z0-9-]+\.vercel\.app/(?:api/internal/release-probe)?", url),
           "SUCCESSOR_EXACT_PROTECTED_DEPLOYMENT_HOST_REQUIRED")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), vercel.NoRedirect(),
                                         urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    try:
        with opener.open(urllib.request.Request(url, headers=headers), timeout=12) as response:
            return response.status, response.read(16_385)
    except urllib.error.HTTPError as error:
        error.close()
        return error.code, b""


def verify_staged_probe(identity, binding, target, probe, access, fetch=raw_request):
    url = identity["url"]
    demand(re.fullmatch(r"https://[a-z0-9-]+\.vercel\.app", url), "SUCCESSOR_PROTECTED_DEPLOYMENT_URL_REQUIRED")
    status, _ = fetch(url + "/", {})
    demand(status in (401, 403), "SUCCESSOR_UNALIASED_DEPLOYMENT_IS_PUBLIC")
    challenge = secrets.token_hex(32)
    status, raw = fetch(url + "/api/internal/release-probe", {
        "Authorization": "Bearer " + probe, "x-vercel-protection-bypass": access,
        "x-lash-release-challenge": challenge, "x-lash-release-mode": "production-successor-readiness",
    })
    value = json.loads(raw) if status == 200 and 0 < len(raw) <= 16_384 else {}
    demand(value == {"version": 1, "status": "FRONTEND_PRODUCTION_SUCCESSOR_READY", "challenge": challenge,
                     "environment": "production", "projectId": PROJECT, "sourceCommit": binding["sources"]["frontend"]["commit"],
                     "featureControls": dict.fromkeys(FLAGS, False), "writerAdmissionBinding": {
                         "mode": "enforce", "targetSha256": target["targetSha256"], "producerSha256": identity["producerSha256"],
                         "sourceCommit": identity["commit"], "roleName": target["user"]}},
           "SUCCESSOR_PROTECTED_FRONTEND_RUNTIME_PROBE_REQUIRED")


def runtime_environment(commit, target_sha256, database, proof, ca, probe, expires_at):
    target = {"environment": "production", "host": HOST, "port": 5432,
              "database": "lash_her_frontend_production", "user": "lash_her_frontend_production_runtime",
              "serverMajor": 18, "targetSha256": target_sha256}
    url = urlsplit(database)
    demand(re.fullmatch(r"[a-f0-9]{40}", commit) and re.fullmatch(r"[a-f0-9]{64}", target_sha256) and
           all(re.fullmatch(r"[a-f0-9]{64}", value) and int(value, 16) for value in (proof, probe)) and
           url.scheme in ("postgresql", "postgres") and url.hostname == HOST and (url.port or 5432) == 5432 and
           unquote(url.path) == "/" + target["database"] and unquote(url.username or "") == target["user"] and
           url.password and not url.fragment and sorted(parse_qsl(url.query)) ==
           [("channel_binding", "require"), ("sslmode", "verify-full")] and ca.startswith("-----BEGIN CERTIFICATE-----\n"),
           "SUCCESSOR_EXACT_FRONTEND_RUNTIME_BINDINGS_REQUIRED")
    producer = hashlib.sha256(f"lash-her:production-successor:v1\n{commit}\n{target_sha256}".encode()).hexdigest()
    values = {**dict.fromkeys(FLAGS, "false"), "INTEGRATION_COMMUNITY_MEDIA_ENABLED": "false", "APP_ENV": "production",
              "API_GATEWAY_PRODUCTION_ORIGIN": GATEWAY, "FRONTEND_WRITER_ADMISSION_MODE": "enforce",
              "FRONTEND_WRITER_ADMISSION_TARGET_JSON": json.dumps(target, separators=(",", ":")),
              "FRONTEND_WRITER_PRODUCER_SHA256": producer, "PRODUCTION_POSTGRES_DATABASE_URL": database,
              "FRONTEND_WRITER_ADMISSION_DATABASE_URL": database, "PRODUCTION_POSTGRES_CA_PEM": ca,
              "PRODUCTION_POSTGRES_RELAY_PROOF": proof, "LASH_RELEASE_PROBE_SECRET": probe,
              "LASH_RELEASE_PROBE_EXPIRES_AT": str(expires_at)}
    return values, target, producer


def standby_relay_lane(entries, owners, runtime, proof, now=None):
    now = now or datetime.now(timezone.utc)
    demand(isinstance(entries, list) and len(entries) == 2 and set(owners) == {"serving", "standby"} and
           all(owners[key].get("deploymentId") == runtime[key]["id"] for key in owners) and
           all(re.fullmatch(r"[a-f0-9]{64}", owners[key].get("proofSha256", "")) for key in owners),
           "SUCCESSOR_CURRENT_RELAY_LANE_IDENTITIES_REQUIRED")
    by_digest = {entry.get("sha256"): entry for entry in entries}
    expected = {owner["proofSha256"] for owner in owners.values()}
    demand(set(by_digest) == expected and len(expected) == 2 and re.fullmatch(r"[a-f0-9]{64}", proof) and
           hashlib.sha256(proof.encode("ascii")).hexdigest() == owners["standby"]["proofSha256"] and all(
               datetime.fromisoformat(item["expiresAt"].replace("Z", "+00:00")) > now + timedelta(hours=1) for item in entries),
           "SUCCESSOR_REVIEWED_STANDBY_RELAY_LANE_REQUIRED")
    return owners["standby"]["proofSha256"]


def select_standby_relay_proof(entries, owners, runtime, installed_proofs, now=None):
    demand(len(installed_proofs) == 2 and all(re.fullmatch(r"[a-f0-9]{64}", proof or "") for proof in installed_proofs),
           "SUCCESSOR_TWO_INSTALLED_RELAY_PROOFS_REQUIRED")
    by_hash = {hashlib.sha256(proof.encode("ascii")).hexdigest(): proof for proof in installed_proofs}
    demand(set(owners) == {"serving", "standby"} and len(by_hash) == 2 and
           set(by_hash) == {value.get("proofSha256") for value in owners.values()}, "SUCCESSOR_INSTALLED_RELAY_LANES_CHANGED")
    proof = by_hash[owners["standby"]["proofSha256"]]
    standby_relay_lane(entries, owners, runtime, proof, now)
    return proof


def promoted_relay_owners(owners, prior, incoming):
    demand(owners["serving"]["deploymentId"] == prior["id"] and
           incoming["id"] not in (prior["id"], owners["standby"]["deploymentId"]),
           "SUCCESSOR_RELAY_HANDOFF_PAIR_CHANGED")
    return {"serving": {"deploymentId": incoming["id"], "proofSha256": owners["standby"]["proofSha256"]},
            "standby": {"deploymentId": prior["id"], "proofSha256": owners["serving"]["proofSha256"]}}


def qualified_metadata(client, qualified, staged):
    deployment = qualified["deployment"]
    item = client.request("GET", f'/v13/deployments/{deployment["id"]}?withGitRepoInfo=true')
    source, metadata = item.get("gitSource") or {}, item.get("meta") or {}
    demand(item.get("id") == deployment["id"] and item.get("projectId") == PROJECT and item.get("ownerId") == vercel.TEAM and
           item.get("target") == "production" and item.get("readyState") == "READY" and item.get("public") is False and
           item.get("deletedAt") is None and source.get("type") == "github" and str(source.get("repoId")) == vercel.REPOSITORY_ID and
           source.get("sha") == deployment["commit"] and metadata.get("lashReleaseId") == qualified["releaseId"] and
           metadata.get("lashQualification") is None and metadata.get("lashExecutableSha256") == qualified["immutableExecutableSha256"] and
           metadata.get("lashBuildAttestationSha256") == qualified["buildAttestationSha256"] and
           metadata.get("lashRuntimeConfigSha256") == qualified["runtimeConfigSha256"] and
           (not staged or (item.get("readySubstate") == "STAGED" and item.get("aliasAssigned") is False and item.get("alias") == [])),
           "SUCCESSOR_SIGNED_FRONTEND_EXECUTABLE_DIFFERS")
    return item


def stage_frontend(client, directory, binding, plan, deployment_env, target, producer, probe, bypass, verify,
                   *, observe=query, fetch=raw_request, save=migrate.write_json):
    commit = binding["sources"]["frontend"]["commit"]
    runtime = plan["runtime"]
    selected = plan["frontendExecutables"]
    current, predecessor = selected["current"], selected["predecessor"]
    incoming = current["deployment"]
    qualified_config = hashlib.sha256(json.dumps(deployment_env, separators=(",", ":"), sort_keys=True).encode("ascii")).hexdigest()
    demand(predecessor["deployment"] == runtime["serving"] and incoming["commit"] == commit and
           incoming["producerSha256"] == producer and current["releaseId"] == binding["releaseId"] and
           re.fullmatch(r"dpl_[A-Za-z0-9]+", incoming["id"]) and incoming["id"] not in (runtime["serving"]["id"], runtime["standby"]["id"]) and
           qualified_config == current["runtimeConfigSha256"], "SUCCESSOR_EXACT_QUALIFIED_FRONTEND_CONFIGURATION_REQUIRED")
    verify()
    initial = vercel.promotion_state(client, PROJECT)
    routes = runtime["aliases"]
    project = vercel._project(client, PROJECT)
    protected = (project.get("ssoProtection") or {}).get("deploymentType")
    oidc = project.get("oidcTokenConfig") or {}
    demand(protected in ("all", "allExceptCustomDomains") and oidc.get("enabled") is True and oidc.get("issuerMode") == "team"
           and initial["cronsEnabled"] and initial["productionDeploymentId"] == runtime["serving"]["id"]
           and aliases(client) == routes and (initial["aliasJob"] is None or initial["aliasJob"]["jobStatus"] in ("succeeded", "failed", "skipped")),
           "SUCCESSOR_REVIEWED_PRODUCTION_FRONTEND_BASELINE_REQUIRED")
    deployed = runtime["standby"]
    standby = client.request("GET", f'/v13/deployments/{deployed["id"]}?withGitRepoInfo=true')
    source = standby.get("gitSource") or {}
    demand(standby.get("id") == deployed["id"] and standby.get("projectId") == PROJECT and standby.get("ownerId") == vercel.TEAM and
           standby.get("readyState") == "READY" and standby.get("target") == "production" and
           standby.get("alias") == [] and standby.get("public") is False and source.get("sha") == deployed["commit"] and
           str(source.get("repoId")) == vercel.REPOSITORY_ID, "SUCCESSOR_STANDBY_DEPLOYMENT_CHANGED")
    verify()
    qualified_metadata(client, predecessor, False)
    staged = qualified_metadata(client, current, True)
    verify_staged_probe({**incoming, "url": "https://" + staged["url"]}, binding, target, probe, bypass, fetch=fetch)
    # A new producer remains unregistered here. The retained writer transfer
    # installs it disabled under its advisory lock. Either state denies work.
    writer = json.loads(observe(target["database"], f"""BEGIN READ ONLY;
       SELECT json_build_object('bound',target_sha256='{target["targetSha256"]}', 'epoch',epoch,
         'active', (SELECT json_agg(producer_sha256) FROM frontend_admission.producers WHERE enabled),
         'incomingEnabled', EXISTS (SELECT FROM frontend_admission.producers WHERE enabled AND producer_sha256='{producer}'))
         FROM frontend_admission.control WHERE singleton; COMMIT;"""))
    demand(writer == {"bound": True, "epoch": runtime["epoch"], "active": [runtime["serving"]["producerSha256"]], "incomingEnabled": False}
           and vercel.promotion_state(client, PROJECT) == initial and aliases(client) == routes,
           "SUCCESSOR_PRODUCTION_WRITER_CHANGED_DURING_STAGE")
    verify()
    qualified_metadata(client, current, True)
    pair = {"incoming": incoming, "fallback": runtime["serving"], "retainedStandby": deployed,
            "protected": True, "unaliased": True, "exactProductionConfiguration": True, "writerDenied": True}
    save(directory, "successor-vercel-stage-verified.json", pair)
    return pair


def execute(binding, plan, env):
    demand(re.fullmatch(r"p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}", binding["releaseId"]), "SUCCESSOR_STAGED_FRONTEND_SCOPE_REQUIRED")
    directory = ROOT / "releases" / binding["releaseId"]
    migrate.private_directory(directory)
    protected = ROOT / binding["releaseId"]
    intent = migrate.read_json(protected, "stage-frontend-intent.json")
    commitment = migrate.read_json(protected, "commitment.json")
    demand(intent["releaseId"] == commitment["releaseId"] == binding["releaseId"] and intent["requestSha256"] == commitment["requestSha256"],
           "SUCCESSOR_DURABLE_BUILD_INTENT_REQUIRED")
    canonical = json.dumps(plan, sort_keys=True, separators=(",", ":")).encode("ascii")
    demand(hashlib.sha256(canonical).hexdigest() == commitment["planSha256"], "SUCCESSOR_QUALIFIED_FRONTEND_PLAN_CHANGED")
    settings = migrate.read_json(Path("/etc/lash-her/automatic-production"), "operator.json")
    ca = migrate.read_input(CERTIFICATE.parent, CERTIFICATE.name, 16_384)
    demand(hashlib.sha256(ca).hexdigest() == settings["postgresCaSha256"], "SUCCESSOR_FRONTEND_CA_CHANGED")
    relay = migrate.read_json(directory / "configuration", "postgres-relay-proofs.json")
    # The production relay admits two lanes. Stage beside the protected
    # standby in that lane and retain the separately bound serving lane.
    owners = migrate.read_json(ROOT, "relay-owners.json")
    proof = select_standby_relay_proof(relay, owners, plan["runtime"],
        [env.get("PRODUCTION_SUCCESSOR_RELAY_LANE_A_PROOF"), env.get("PRODUCTION_SUCCESSOR_RELAY_LANE_B_PROOF")])
    bypass = env.get("PRODUCTION_SUCCESSOR_VERCEL_BYPASS", "")
    demand(0 < len(bypass) <= 8192 and all(32 < ord(char) < 127 for char in bypass), "SUCCESSOR_SCOPED_VERCEL_PROBE_REQUIRED")
    deployment = plan["frontendExecutables"]["current"]["deployment"]["id"]
    demand(re.fullmatch(r"dpl_[A-Za-z0-9]+", deployment), "SUCCESSOR_EXACT_QUALIFIED_PROBE_SCOPE_REQUIRED")
    approved_probe = migrate.read_json(Path("/etc/lash-her/automatic-production/frontend-probes"), deployment + ".json")
    demand(set(approved_probe) == {"secret", "expiresAt"} and type(approved_probe["expiresAt"]) is int and
           approved_probe["expiresAt"] > int(time.time() * 1000) + 120_000, "SUCCESSOR_EXACT_QUALIFIED_PROBE_EXPIRED")
    probe = approved_probe["secret"]
    variables, target, producer = runtime_environment(binding["sources"]["frontend"]["commit"], settings["writerTargetSha256"],
        env.get("PRODUCTION_SUCCESSOR_FRONTEND_DATABASE_URL", ""), proof, ca.decode("ascii"), probe, approved_probe["expiresAt"])
    return stage_frontend(vercel.Client(env.get("PRODUCTION_VERCEL_READ_TOKEN")), directory, binding, plan,
        variables, target, producer, probe, bypass, lambda: retained_lock(3))


if __name__ == "__main__":
    try:
        demand(sys.argv[1:] == [] and os.geteuid() == 0 and
               os.environ.get("LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED") == "true", "SUCCESSOR_STAGE_PAIR_DISABLED")
        raw = sys.stdin.buffer.read(96_001)
        demand(len(raw) < 96_001, "SUCCESSOR_STAGE_PAIR_REQUEST_TOO_LARGE")
        request = json.loads(raw)
        retained_lock(3)
        print(json.dumps(execute(request["binding"], request["plan"], os.environ), separators=(",", ":")))
    except Exception:
        print("Successor frontend build refused or requires reconciliation", file=sys.stderr)
        raise SystemExit(1) from None
