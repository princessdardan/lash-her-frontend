import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { validatePlatformRelease } from "./release.mjs";
import { privateTlsPolicies, databaseConnectionBudgets } from "./configuration.mjs";

const model = parse(readFileSync(new URL("./compose.yaml", import.meta.url), "utf8"), { merge: true });

test("isolated Mux override declares only the fixed gateway spool without changing the default layout", () => {
  const override = parse(readFileSync(new URL("./compose.p2q-mux.yaml", import.meta.url), "utf8"));
  assert.deepEqual(Object.keys(override), ["services"]);
  assert.deepEqual(Object.keys(override.services), ["gateway"]);
  assert.deepEqual(Object.keys(override.services.gateway), ["volumes"]);
  assert.deepEqual(override.services.gateway.volumes, [{
    type: "bind", source: "/run/lash-her-p2q-mux-private/capture-root", target: "/mux-capture",
    read_only: false, bind: { create_host_path: false, propagation: "rprivate" },
  }]);
  assert.equal(model.services.gateway.read_only, true);
  assert.deepEqual(model.services.gateway.volumes, [
    "${RELEASE_DIR:?select protected release directory}/gateway.json:/config/gateway.json:ro",
    "${RELEASE_DIR}/admission:/admission:ro", "${RELEASE_DIR}/tls/gateway:/tls:ro",
  ]);
  // This source-model check does not prove Compose merge semantics, actual
  // mount/UID/fsync behavior or an authorized launcher. Those remain gates.
});

for (const templateName of ["lightsail-host", "lightsail-access-recovery"]) {
test(`${templateName}: Lightsail-prefixed user data runs under POSIX sh and emits valid SSH lines`, () => {
  const template = JSON.parse(readFileSync(new URL(`../aws/${templateName}.cfn.json`, import.meta.url), "utf8"));
  const lines = template.Resources.ApiHost.Properties.UserData["Fn::Join"][1];
  const rendered = lines.map((line) => typeof line === "string" ? line : line["Fn::Sub"].replaceAll("${OperatorIpv4Cidr}", "192.0.2.1/32")).join("\n");
  // Some development /bin/sh implementations accept this extension, unlike
  // the actual Ubuntu 24.04 host. Keep the known incompatible option out even
  // when the test runner's newer shell happens to support it.
  assert.doesNotMatch(rendered, /^\s*set[^\n]*\bpipefail\b/mu);
  assert.equal(spawnSync("sh", ["-n"], { input: rendered, encoding: "utf8" }).status, 0);
  // Actual Lightsail prepends its initialization under /bin/sh. An inner Bash
  // shebang cannot select Bash, and `set -o pipefail` fails before any setup.
  const header = spawnSync("sh", ["-c", `true\n${lines.slice(0, 3).join("\n")}\nprintf ready`], { encoding: "utf8" });
  assert.equal(header.status, 0, header.stderr);
  assert.equal(header.stdout, "ready");
  const sshCommand = lines.find((line) => typeof line === "string" && line.includes("PasswordAuthentication no"));
  const print = spawnSync("sh", ["-c", sshCommand.split(" > ")[0]], { encoding: "utf8" });
  assert.equal(print.status, 0, print.stderr);
  assert.equal(print.stdout, "PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n");
});
}

test("monitoring is deferred outside the default runtime and release gate", () => {
  assert.equal(model.services.collector, undefined);
  assert.equal(model.services["node-exporter"], undefined);
  const source = readFileSync(new URL("./compose.yaml", import.meta.url), "utf8");
  assert.ok(!source.includes("PROMETHEUS_IMAGE") && !source.includes("NODE_EXPORTER_IMAGE"));
  const prepared = parse(readFileSync(new URL("./compose.monitoring.yaml", import.meta.url), "utf8"), { merge: true });
  assert.equal(prepared.services.collector.ports, undefined);
  assert.equal(prepared.services["node-exporter"].ports, undefined);
  const candidate = JSON.parse(readFileSync(new URL("./release.candidate.json", import.meta.url), "utf8"));
  assert.equal(candidate.operator.name, "Dardan");
  assert.equal(candidate.operator.mode, "sole-operator");
  assert.equal(candidate.monitoring.state, "deferred");
  const failures = validatePlatformRelease(candidate);
  assert.ok(!failures.some((value) => /collector|hostExporter|Off-host monitoring/u.test(value)));
  assert.ok(failures.includes("Operator approval for this release and environment required"));
});

test("topology publishes only gateway HTTPS; runtime and migration security boundaries cannot regress", () => {
  for (const [name, service] of Object.entries(model.services)) {
    assert.equal(service.read_only, true, name);
    assert.deepEqual(service.cap_drop, ["ALL"], name);
    assert.deepEqual(service.security_opt, ["no-new-privileges:true"], name);
    assert.ok(service.mem_limit && service.cpus && service.pids_limit, name);
    assert.ok(!service.privileged && service.network_mode !== "host", name);
    assert.ok(!(service.volumes ?? []).some((value) => /docker\.sock/u.test(value)), name);
    if (name === "gateway") assert.deepEqual(service.ports, ["0.0.0.0:443:8443"]);
    else assert.equal(service.ports, undefined, name);
    if (name.endsWith("-migration")) {
      assert.deepEqual(service.profiles, ["migration-inspection"]);
      assert.equal(service.restart, "no");
      assert.ok(service.command.includes("--manifest-only"));
      assert.equal(service.env_file, undefined);
    }
  }
  assert.equal(model.networks.mesh.internal, true);
  assert.equal(model.networks.course_backend.internal, true);
  assert.equal(model.networks.community_backend.internal, true);
  assert.equal(model.services["course-api"].environment.HTTP_BIND_ADDRESS, "172.29.20.10");
  assert.equal(model.services["community-api"].environment.HTTP_BIND_ADDRESS, "172.29.30.10");
  assert.equal(model.services["course-api"].environment.INTERNAL_SERVICE_TRUSTED_PROXY_CIDRS, "172.29.20.11/32");
  assert.equal(model.services["community-api"].environment.INTERNAL_TRUSTED_PROXY_CIDRS, "172.29.30.11/32");
});

test("private policies isolate workload, publisher, authority and operational peers", () => {
  const { course, community } = privateTlsPolicies();
  const workload = course.peers.find((peer) => peer.address === "172.29.10.10");
  assert.ok(!workload.routes.some((route) => route.path.startsWith("/v1/internal/community/") || route.path === "/metrics"));
  assert.equal(community.peers.length, 3);
  assert.deepEqual(community.peers[0].routes, [{ method: "POST", path: "/v1/internal/course/enrollment-events" }]);
  assert.deepEqual(community.peers.find(peer => peer.address === "172.29.10.10").routes, [
    { method: "POST", path: "/v1/internal/accounts/commands" },
    { method: "GET", path: "/v1/internal/accounts/exports/{commandId}" },
    { method: "GET", path: "/v1/internal/accounts/academy-exports/{commandId}" },
    { method: "GET", path: "/v1/spaces" },
    { method: "GET", path: "/v1/spaces/{courseId}/posts" },
    { method: "GET", path: "/v1/discussions/{postId}/media" },
    { method: "GET", path: "/v1/media/{mediaId}/view" },
    { method: "GET", path: "/v1/discussions/{postId}" },
    { method: "POST", path: "/v1/discussions/{postId}/comments" },
    { method: "PATCH", path: "/v1/content/{contentId}" },
    { method: "DELETE", path: "/v1/content/{contentId}" },
    { method: "PUT", path: "/v1/discussions/{postId}/reaction" },
    { method: "GET", path: "/v1/profile" },
    { method: "PUT", path: "/v1/profile" },
    { method: "GET", path: "/v1/notifications" },
    { method: "PUT", path: "/v1/notifications/{notificationId}/read" },
    { method: "POST", path: "/v1/content/{contentId}/reports" },
    { method: "POST", path: "/v1/moderation/actions" },
    { method: "GET", path: "/v1/moderation/reports" },
    { method: "PUT", path: "/v1/moderation/spaces/{courseId}" },
    { method: "GET", path: "/v1/notifications/preferences" },
    { method: "PUT", path: "/v1/notifications/preferences" },
    { method: "GET", path: "/v1/notifications/unread" },
    { method: "GET", path: "/v1/spaces/{courseId}/members" },
    { method: "GET", path: "/v1/spaces/{courseId}/members/{memberId}" },
    { method: "GET", path: "/v1/global/threads" },
    { method: "GET", path: "/v1/admin/global/threads" },
    { method: "POST", path: "/v1/admin/global/threads" },
    { method: "DELETE", path: "/v1/admin/content/{contentId}" },
    { method: "DELETE", path: "/v1/admin/media/{mediaId}" },
    { method: "GET", path: "/v1/admin/discussions/{postId}" },
    { method: "GET", path: "/v1/admin/discussions/{postId}/media" },
    { method: "GET", path: "/v1/admin/media/{mediaId}/view" },
    { method: "GET", path: "/v1/admin/spaces" },
    { method: "GET", path: "/v1/admin/spaces/{courseId}/chat" },
    { method: "GET", path: "/v1/admin/spaces/{courseId}/posts" },
    { method: "GET", path: "/v1/spaces/{courseId}/chat" },
    { method: "PATCH", path: "/v1/admin/content/{contentId}" },
    { method: "PATCH", path: "/v1/admin/discussions/{postId}" },
    { method: "POST", path: "/v1/admin/discussions/{postId}/comments" },
    { method: "POST", path: "/v1/admin/discussions/{postId}/media" },
    { method: "POST", path: "/v1/admin/media/{mediaId}/complete" },
    { method: "POST", path: "/v1/admin/spaces/{courseId}/chat" },
    { method: "POST", path: "/v1/admin/spaces/{courseId}/posts" },
    { method: "POST", path: "/v1/spaces/{courseId}/chat" },
    { method: "GET", path: "/v1/academy/notifications" },
    { method: "GET", path: "/v1/academy/notifications/preferences" },
    { method: "PUT", path: "/v1/academy/notifications/preferences" },
    { method: "GET", path: "/v1/academy/global/threads/{postId}/mute" },
    { method: "PUT", path: "/v1/academy/global/threads/{postId}/mute" },
    { method: "POST", path: "/v1/academy/global/threads/{postId}/replies" },
    { method: "POST", path: "/v1/admin/academy/spaces/{courseId}/announcements" },
  ]);
  assert.equal(course.peers.find((peer) => peer.address === "172.29.10.31").routes.length, 1);
  for (const budget of Object.values(databaseConnectionBudgets)) {
    assert.equal(budget.runtimeMaximum, budget.runtimeProcesses * 11);
    assert.ok(budget.runtimeMaximum + budget.migrationMaximum < budget.requiredLimit);
  }
});

test("unfilled release candidate refuses and structural validation does not infer approvals", () => {
  const candidate = JSON.parse(readFileSync(new URL("./release.candidate.json", import.meta.url), "utf8"));
  const failures = validatePlatformRelease(candidate);
  assert.ok(failures.includes("Exact frontend source pin required"));
  assert.ok(failures.includes("Operator approval for this release and environment required"));
  assert.ok(failures.includes("Locked migration/lineage receipts required"));
  assert.ok(validatePlatformRelease(null).length);
});

test("release completeness needs no billing access, forecast or verified spending controls", () => {
  const now = new Date("2026-11-01T12:00:00Z");
  const source = (name) => ({
    repository: `https://github.com/princessdardan/lash-her-${name}.git`,
    commit: "1".repeat(40),
    requiredChecks: "passed",
  });
  const artifact = (name, digit) => ({
    image: `ghcr.io/princessdardan/lash-her-${name}@sha256:${digit.repeat(64)}`,
    sbomSha256: `sha256:${"a".repeat(64)}`,
    provenanceSha256: `sha256:${"b".repeat(64)}`,
    scan: "passed",
  });
  const release = {
    version: 2,
    releaseId: "staging-fixture",
    environment: "staging",
    sources: { frontend: source("frontend"), course: source("course-api"), community: source("community-api") },
    contractManifestSha256: `sha256:${"c".repeat(64)}`,
    sourceApproval: { mode: "single-operator-dispatch", operatorGithubUserId: "8996309",
      runId: "12345", runAttempt: 1, verifiedAt: "2026-11-01T11:30:00Z" },
    artifacts: {
      courseRuntime: artifact("course-runtime", "1"),
      courseMigration: artifact("course-migration", "2"),
      communityRuntime: artifact("community-runtime", "3"),
      communityMigration: artifact("community-migration", "4"),
      gateway: artifact("gateway", "5"),
      frontendMigration: artifact("frontend-migration", "6"),
    },
    approval: { state: "approved", operator: "Dardan", environment: "staging", releaseId: "staging-fixture", approvedAt: "2026-11-01T11:30:00Z" },
    migrations: { frontend: { state: "verified" }, course: { state: "verified" }, community: { state: "verified" } },
    recovery: { state: "verified" },
    workload: { environment: "production", projectId: "prj_fixture" },
    scheduler: { state: "verified", cancellation: "verified" },
  };
  assert.deepEqual(validatePlatformRelease(release, now), []);
  const missingFrontend = structuredClone(release); delete missingFrontend.migrations.frontend;
  assert.ok(validatePlatformRelease(missingFrontend, now).includes("Frontend migration/lineage receipt required"));
  const production = { ...structuredClone(release), environment: "production",
    approval: { ...release.approval, environment: "production" },
    staging: { state: "passed", releaseId: release.releaseId, verifiedAt: "2026-11-01T11:45:00Z", receiptRef: "staging/run-1",
      sources: structuredClone(release.sources), artifacts: structuredClone(release.artifacts), contractManifestSha256: release.contractManifestSha256 } };
  assert.deepEqual(validatePlatformRelease(production, now), []);
  production.artifacts.courseRuntime.image = `ghcr.io/princessdardan/lash-her-course-runtime@sha256:${"8".repeat(64)}`;
  assert.ok(validatePlatformRelease(production, now).includes("Production requires the exact staging-tested source and artifact digests"));
  assert.ok(validatePlatformRelease({ ...release, approval: { ...release.approval, environment: "production" } }, now)
    .includes("Operator approval for this release and environment required"));
  const legacy = { ...release, costs: { currency: "USD", monthlyCeiling: 50, forecastTotal: null, controlsVerified: false } };
  assert.deepEqual(validatePlatformRelease(legacy, now), []);
  assert.ok(validatePlatformRelease({ ...release, sourceApproval: undefined }, now).includes("Operator dispatch and CI evidence required"));
  const held = validatePlatformRelease({ ...legacy, approval: { state: "pending" }, migrations: {}, recovery: {}, scheduler: {} }, now);
  for (const failure of [
    "Operator approval for this release and environment required",
    "Locked migration/lineage receipts required",
    "Compatible recovery/rollback evidence required",
    "Qualified scheduler and strict cancellation required",
  ]) assert.ok(held.includes(failure), failure);
});

test("host watchdog uses the stock Python runtime and a bounded hardened systemd unit", () => {
  const unit = readFileSync(new URL("./lash-her-watchdog.service", import.meta.url), "utf8");
  const source = readFileSync(new URL("./host/watchdog.py", import.meta.url), "utf8");
  assert.ok(unit.includes("ExecStart=/usr/bin/python3 "));
  assert.ok(unit.includes("TimeoutStartSec=240"));
  assert.ok(unit.includes("ProtectSystem=strict"));
  assert.ok(source.includes('fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)'));
  assert.ok(source.includes('"/run/lock/lash-her-release.lock"'));
});

test("candidate publication accepts only trusted automatic or operator events and never deploys", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/platform-artifacts.yml", import.meta.url), "utf8"));
  assert.deepEqual(workflow.on.workflow_run, { workflows: ["CI"], types: ["completed"], branches: ["main"] });
  assert.deepEqual(workflow.on.repository_dispatch, { types: ["source-ci-passed"] });
  const job = workflow.jobs.candidate;
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.equal(job.environment, undefined);
  assert.equal(workflow.concurrency, undefined);
  assert.deepEqual(job.concurrency, { group: "platform-artifacts-main", queue: "max" });
  assert.match(job.if, /vars\.RELEASE_AUTO_ENABLED == 'true'/u);
  assert.match(job.if, /github\.actor_id == vars\.RELEASE_DISPATCH_BOT_USER_ID/u);
  assert.match(job.if, /github\.event\.workflow_run\.head_sha == github\.sha/u);
  assert.ok(job.if.includes("github.actor_id == '8996309'"));
  assert.deepEqual(job.permissions, { contents: "read", actions: "read", packages: "write", "id-token": "write", attestations: "write" });
  const steps = job.steps;
  assert.equal(steps[0].with.ref, "${{ github.sha }}");
  const verifyIndex = steps.findIndex((step) => step.run?.includes('platform-evidence/source-checks.json'));
  assert.ok(verifyIndex > 0);
  assert.equal(steps[verifyIndex].env.SOURCE_READ_TOKEN, "${{ secrets.PLATFORM_SOURCE_READ_TOKEN }}");
  assert.ok(!JSON.stringify(workflow).includes("PLATFORM_SOURCE_APPROVAL"));
  assert.ok(!JSON.stringify(workflow).includes("create-github-app-token"));
  for (const step of steps.filter((step) => step.uses)) assert.match(step.uses, /@[0-9a-f]{40}$/u);
  const builds = steps.filter((step) => step.id?.startsWith("build-"));
  const imagePlan = steps.find(step => step.id === "image-plan");
  assert.ok(imagePlan && steps.indexOf(imagePlan) < steps.indexOf(builds[0]));
  assert.equal(imagePlan.env.FORCE_IMAGE_REBUILD, "${{ inputs.full_rebuild }}");
  const crossContractIndex = steps.findIndex((step) => step.run?.includes("check-vendored-course-contract.mjs"));
  assert.ok(crossContractIndex < steps.indexOf(builds[0]));
  assert.match(steps[crossContractIndex].run, /--release/u);
  const phase2Index = steps.findIndex(step => step.run?.includes("source-checkout.mjs --phase2"));
  assert.ok(phase2Index > verifyIndex && phase2Index < crossContractIndex);
  for (const name of ["course", "community"]) {
    const checkout = steps.find(step => step.with?.path === `sources/lash-her-${name}-api`);
    assert.equal(checkout.with["fetch-depth"], 0);
    assert.equal(checkout.with.ref, "${{ steps.source.outputs." + name + "_revision }}");
  }
  for (const step of steps.slice(verifyIndex + 1)) assert.match(step.if, /steps\.source\.outputs\.build == 'true'/u);
  assert.equal(steps.at(-1).with.name, "${{ steps.source.outputs.tuple_artifact }}");
  assert.equal(builds.length, 6);
  const previousCache = {
    "course-runtime": "frontend-migration",
    "course-migration": "course-runtime",
    "community-runtime": "course-runtime",
    "community-migration": "community-runtime",
  };
  for (const build of builds) {
    assert.ok(steps.indexOf(build) > verifyIndex);
    assert.match(build.with.context, /^https:\/\/github\.com\/princessdardan\/lash-her-/u);
    assert.equal(build.with.platforms, "linux/amd64");
    assert.equal(build.with.sbom, true);
    assert.equal(build.with.provenance, "mode=max");
    assert.equal(build.with.push, true);
    assert.equal(build.with.secrets, "GIT_AUTH_TOKEN=${{ secrets.PLATFORM_SOURCE_READ_TOKEN }}");
    const component = build.id.slice("build-".length);
    const publisher = steps[steps.indexOf(build) - 1];
    assert.equal(publisher.id, "publisher-" + component);
    assert.ok(publisher.uses.startsWith("docker/setup-buildx-action@"));
    assert.equal(publisher.with.use, false);
    assert.equal(build.with.builder, "${{ steps.publisher-" + component + ".outputs.name }}");
    const reuseOutput = "steps.image-plan.outputs." + component.replaceAll("-", "_") + "_digest";
    assert.ok(build.if.includes(reuseOutput + " == ''"));
    assert.equal(publisher.if, build.if);
    const attest = steps.find(step => step.id === "attest-" + component);
    assert.equal(attest.if, build.if);
    assert.equal(attest.with["subject-digest"], "${{ steps.build-" + component + ".outputs.digest }}");
    const seed = previousCache[component];
    if (seed) {
      assert.ok(build.with["cache-from"].includes("steps.verify-" + seed + ".outputs.node_reference_cache"));
      assert.ok(build.with["cache-from"].includes("steps.verify-" + seed + ".outputs.zlib_build_cache"));
      assert.ok(build.with["cache-from"].includes("type=local,src={0}/platform-" + seed + "-reference-cache"));
    } else assert.match(build.with["cache-from"], /^type=gha,scope=/u);
    assert.equal(build.with.target, ({
      "course-runtime": "runtime",
      "course-migration": "migration",
      "community-runtime": "runtime",
      "community-migration": "migration",
    })[component]);
    assert.equal(build.with["cache-to"], "type=local,dest=${{ runner.temp }}/platform-" + component + "-reference-cache,mode=max");
    assert.equal(build["continue-on-error"], undefined);
    const source = component.startsWith("course-") ? "course" : component.startsWith("community-") ? "community" : "frontend";
    const revision = "${{ steps.source.outputs." + source + "_revision }}";
    const repo = source === "frontend" ? "lash-her-frontend" : "lash-her-" + source + "-api";
    assert.equal(build.with.context, `https://github.com/princessdardan/${repo}.git#${revision}${component === "gateway" ? ":ops/gateway" : ""}`);
    assert.ok(build.with.labels.includes(`com.lashher.source.revision=${revision}`));
  }
  const frontendCacheCleanup = steps.indexOf(steps.find((step) => step.name === "Discard the used frontend-migration build cache"));
  const courseRuntimeBuild = steps.indexOf(steps.find((step) => step.id === "build-course-runtime"));
  assert.equal(frontendCacheCleanup, courseRuntimeBuild + 1);
  assert.equal(steps[frontendCacheCleanup].if, "${{ steps.source.outputs.build == 'true' && always() }}");
  assert.equal(steps[frontendCacheCleanup].run, 'rm -rf -- "$RUNNER_TEMP/platform-frontend-migration-reference-cache"');
  const scans = steps.filter((step) => step.uses?.startsWith("aquasecurity/trivy-action@"));
  assert.equal(scans.length, 6);
  for (const scan of scans) {
    assert.ok(scan.with["image-ref"].includes("@${{"));
    assert.ok(scan.with.output.endsWith("-raw-scan.json"));
    assert.equal(scan.with["exit-code"], "0");
    assert.equal(scan.with.severity, undefined);
    assert.equal(scan.env.TRIVY_LIST_ALL_PKGS, "true");
    const index = steps.indexOf(scan), next = steps[index + 1], retain = steps[index + 2];
    const prefix = scan.with.output.split("/").at(-1).replace("-raw-scan.json", "");
    const reuseOutput = "steps.image-plan.outputs." + prefix.replaceAll("-", "_") + "_digest";
    assert.equal(scan.if, "${{ steps.source.outputs.build == 'true' }}");
    assert.equal(next.if, scan.if);
    assert.ok(scan.with["image-ref"].includes("steps.build-" + prefix + ".outputs.digest || " + reuseOutput));
    assert.ok(next.env.SHARED_NATIVE_CACHE_ROOT.includes("steps.image-plan.outputs.reuse_enabled"));
    const source = prefix.startsWith("course-") ? "course" : prefix.startsWith("community-") ? "community" : "frontend";
    const checkout = "sources/lash-her-" + source + (source === "frontend" ? "" : "-api");
    const kind = prefix === "frontend-migration" ? "migration" : prefix === "gateway" ? "gateway" : "api";
    const prewarm = next.run.indexOf(`bash control/ops/platform/qualify-isolated-runtime.sh ${kind} ${checkout} "$SOURCE_COMMIT" "$reference_cache"`);
    const verify = next.run.indexOf(`node ${checkout}/ops/${source === "frontend" ? "gateway/" : ""}runtime/verify.mjs`);
    assert.ok(prewarm >= 0 && verify > prewarm);
    assert.ok(next.run.includes("$RUNNER_TEMP/platform-" + prefix + "-reference-cache"));
    const keepsSeed = ["frontend-migration", "course-runtime", "community-runtime"].includes(prefix);
    assert.ok(next.run.includes(keepsSeed
      ? `trap 'if [[ $cache_qualified == false ]]; then rm -rf -- "$reference_cache"; fi' EXIT`
      : `trap 'rm -rf -- "$reference_cache"' EXIT`));
    if (keepsSeed) assert.ok(next.run.indexOf("cache_qualified=true") > verify);
    if (prefix === "course-migration") assert.ok(!next.run.includes('rm -rf -- "$RUNNER_TEMP/platform-course-runtime-reference-cache"'));
    if (prefix === "community-runtime") assert.ok(next.run.includes('rm -rf -- "$RUNNER_TEMP/platform-course-runtime-reference-cache"'));
    if (prefix === "community-migration") assert.ok(next.run.includes('rm -rf -- "$RUNNER_TEMP/platform-community-runtime-reference-cache"'));
    assert.equal(next.env?.P506_PUBLISHER_BUILDER, "${{ steps.publisher-" + prefix + ".outputs.name }}");
    assert.ok(!next.run.includes("GIT_AUTH_TOKEN"));
    assert.equal(next.env?.GIT_AUTH_TOKEN, undefined);
    assert.equal(next.env?.BUILDX_BUILDER, undefined);
    assert.equal(next.env?.FRONTEND_RUNTIME_IMAGE, kind === "migration" ? "migration" : undefined);
    assert.equal(next.env?.SOURCE_COMMIT, "${{ steps.source.outputs." + source + "_revision }}");
    assert.ok(next.run.includes(scan.with["image-ref"]));
    assert.ok(next.run.includes(`"$RUNNER_TEMP/platform-evidence/${prefix}-raw-scan.json"`));
    assert.match(next.run, /cp .*runtime\/scan\.json.*-scan\.json/u);
    assert.equal(next["continue-on-error"], undefined);
    assert.equal(retain.if, "${{ steps.source.outputs.build == 'true' && !cancelled() }}");
    assert.ok(retain.uses.startsWith("actions/upload-artifact@"));
    assert.ok(retain.with.path.includes(`${prefix}-raw-scan.json`));
    assert.ok(retain.with.path.includes(`${prefix}-runtime/`));
    assert.equal(retain.with["if-no-files-found"], "error");
    assert.equal(scan.with.version, "v0.76.1");
  }
  assert.ok(steps.some((step) => step.run?.includes("artifact-candidate.mjs --harness")));
  const collectors = steps.filter((step) => step.run?.includes("artifact-candidate.mjs"));
  assert.equal(collectors.length, 7);
  for (const step of collectors) assert.match(step.run, /^node sources\/lash-her-frontend\/ops\/platform\/artifact-candidate\.mjs/mu);
  const registryVisibility = steps.findIndex(step => step.run?.endsWith("--verify-private-packages"));
  assert.ok(registryVisibility >= 0 && registryVisibility < steps.indexOf(builds[0]));
  assert.ok(registryVisibility < steps.findIndex(step => step.name === "Log in to coordinator-owned candidate registry"));
  assert.equal(steps[registryVisibility].if, "${{ steps.source.outputs.build == 'true' }}");
  assert.deepEqual(steps[registryVisibility].env, { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" });
  const schemaLookup = steps.findIndex(step => step.run?.includes("--prepare-frontend-schema"));
  const rehearsal = steps.findIndex(step => step.run?.includes("--verify-frontend-rehearsal"));
  assert.ok(schemaLookup < steps.indexOf(builds[0]));
  assert.equal(builds[0].id, "build-frontend-migration");
  assert.ok(steps.indexOf(builds[0]) < rehearsal && rehearsal < steps.indexOf(builds[1]));
  assert.match(steps[rehearsal].run, /docker pull --platform linux\/amd64 "\$image"/u);
  assert.match(steps[rehearsal].run, /--network none --read-only/u);
  const harnessIndex = steps.findIndex((step) => step.run?.includes("local-harness.mjs"));
  assert.ok(steps[harnessIndex].run.includes("local-harness.mjs --phase p2"));
  assert.ok(steps.some(step => step.run?.includes("contracts/api-integration/p2-candidate,dst=/source/contracts/api-integration/p2-candidate,readonly")));
  const finalCheckIndex = steps.findIndex((step) => step.run?.includes("source-checks.final.json"));
  const qualificationIndex = steps.findIndex((step) => step.run?.includes("artifact-candidate.mjs --harness"));
  assert.ok(harnessIndex > verifyIndex && finalCheckIndex > harnessIndex && qualificationIndex > finalCheckIndex);
  const retainCatalog = steps.findIndex(step => step.with?.name?.startsWith("platform-reuse-"));
  assert.ok(retainCatalog > steps.findIndex(step => step.name === "Verify manifest attestation") && retainCatalog < steps.length - 1);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.full_rebuild.default, false);
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.source_branch.options, ["main"]);
  assert.equal(workflow.on.workflow_dispatch.inputs.source_branch.default, "main");
  assert.ok(job.if.includes("github.ref == 'refs/heads/main'") && job.if.includes("inputs.source_branch == 'main'"));
  assert.ok(!workflow.jobs.candidate.if.includes("refs/heads/staging"));
  assert.ok(!JSON.stringify(workflow).includes("aws-actions/"));
});

test("native qualification uses the explicit supported Ubuntu baseline without altering its verifier", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"));
  for (const key of ["frontend-operator-migrations", "gateway-and-platform", "browser-tests"]) assert.equal(workflow.jobs[key]["runs-on"], "ubuntu-24.04");
  for (const [job, component, scope, image] of [
    ["frontend-operator-migrations", "frontend-migration", "frontend-migration", "lash-her-frontend-migration:ci"],
    ["gateway-and-platform", "gateway", "ci-platform-gateway", "lash-her-gateway:ci"],
  ]) {
    const steps = workflow.jobs[job].steps;
    const build = steps.find(step => step.with?.tags === image);
    const verifier = steps.find(step => step.run?.includes("ops/platform/prewarm-candidate-runtime.mjs"));
    assert.equal(build.with.platforms, "linux/amd64");
    assert.equal(build.with.sbom, true);
    assert.equal(build.with.provenance, "mode=max");
    assert.ok(build.with["cache-to"].includes("type=local,dest=${{ runner.temp }}/" + scope + "-reference-cache,mode=max"));
    const kind = component === "frontend-migration" ? "migration" : "gateway";
    assert.ok(verifier.run.includes("prewarm-candidate-runtime.mjs " + kind + " ."));
    assert.ok(verifier.run.includes("$RUNNER_TEMP/" + scope + "-reference-cache"));
    assert.ok(verifier.run.indexOf("node ops/gateway/runtime/verify.mjs ") > verifier.run.indexOf("prewarm-candidate-runtime.mjs "));
    assert.equal(verifier.env.BUILDX_BUILDER, "${{ steps.runtime-builder.outputs.name }}");
    assert.equal(verifier["continue-on-error"], undefined);
  }
});
