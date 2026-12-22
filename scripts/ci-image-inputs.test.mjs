import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const script = fileURLToPath(new URL("./ci-image-inputs.mjs", import.meta.url));
const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const workflowPath = ".github/workflows/ci.yml";

test("pull requests skip platform jobs and release CI requires them to pass", () => {
  const ci = parse(workflow);
  assert.deepEqual(ci.on.push.branches, ["main", "staging"]);
  assert(Object.hasOwn(ci.on, "workflow_dispatch"));
  const notDocs = "needs.application-scope.outputs.documentation_only != 'true'";
  assert.equal(ci.concurrency.group, "ci-${{ github.workflow }}-${{ github.ref }}-${{ github.event_name == 'pull_request' && 'pr' || github.run_id }}");
  assert.equal(ci.concurrency["cancel-in-progress"], true);
  assert.equal(ci.jobs["application-scope"].outputs.documentation_only,
    "${{ steps.documentation-scope.outputs.documentation_only }}");
  for (const job of ["quality-and-unit", "database", "audit", "build", "browser-tests"]) {
    assert.equal(ci.jobs[job].if, "${{ " + notDocs + " }}");
  }
  for (const name of ["frontend-operator-migrations", "gateway-and-platform"]) {
    assert.equal(ci.jobs[name].if, "${{ " + notDocs + " && (github.event_name == 'push' || github.event_name == 'workflow_dispatch') }}");
    assert(ci.jobs.browser.needs.includes(name));
  }
  assert.equal(ci.jobs.browser.if, "${{ !cancelled() && " + notDocs + " }}");
  const steps = ci.jobs["frontend-operator-migrations"].steps;
  const preflight = steps.findIndex(step => step.id === "image-preflight");
  const install = steps.findIndex(step => step.run === "npm ci");
  const selector = steps.findIndex(step => step.id === "image-inputs");
  assert.ok(preflight >= 0 && preflight < install && install < selector);
  assert.equal(steps[preflight].run, "node scripts/ci-image-inputs.mjs frontend --preflight");
  assert.equal(steps[install].if, "${{ steps.image-preflight.outputs.changed != 'false' }}");
  assert.equal(steps[selector].run, "node scripts/ci-image-inputs.mjs frontend");
  const summary = steps.find(step => step.with?.name === "frontend-operator-schema-summary");
  assert.equal(summary.if, "steps.image-inputs.outputs.changed == 'true' && steps.migration-reuse.outputs.digest == ''");
  assert.match(summary.with.path, /frontend-schema-summary\.json/u);
  assert.equal(summary.with["if-no-files-found"], "error");
  const select = steps.find(step=>step.id==="migration-reuse");
  assert.match(select.if,/env\.TESTED_OCI == 'true'/u);
  assert.match(select.if,/owned_migration == 'false'/u);
  for (const expected of ["Build the immutable frontend migration image without publishing","Build owned frontend PostgreSQL 18 fixture",
    "Exercise the operator CLI without provider access","Transfer the exact tested public image"]) {
    assert.match(steps.find(step=>step.name===expected).if,/steps\.migration-reuse\.outputs\.digest == ''/u);
  }
  assert.match(steps.find(step=>step.name==="Load the verified historical migration index").if,/steps\.migration-reuse\.outputs\.digest != ''/u);
  assert.match(steps.find(step=>step.name==="Scan frontend migration image against verified backport evidence").if,
    /steps\.image-inputs\.outputs\.changed == 'true'/u);
  const broad = "needs.application-scope.outputs.broad_platform != 'false'";
  const ownedMigration = "needs.application-scope.outputs.owned_migration != 'false'";
  const image = "steps.image-inputs.outputs.changed == 'true'";
  const rehearsal = ci.jobs["quality-and-unit"].steps.find(step => step.run === "python3 ops/platform/host/frontend_transfer_test.py --pull");
  assert.equal(rehearsal.if, "${{ " + broad + " }}");
  const pullRequestControls = ci.jobs["quality-and-unit"].steps.find(step => step.name === "Verify release controls with synthetic inputs on pull requests");
  assert.equal(pullRequestControls.if, "${{ github.event_name == 'pull_request' && " + broad + " }}");
  assert.match(pullRequestControls.run, /npm ci --ignore-scripts --prefix ops\/gateway\nnode --test --test-name-pattern/u);
  assert.match(pullRequestControls.run, /node --test --test-name-pattern '\^\(actual failing original child reaches\|generated C child diagnostic survives\)'[^\n]*\n\s*ops\/platform\/\{p2-known-ack-interrupted-restoration,prepare-p2-identity-probe-fixtures\}\.test\.mjs/u);
  assert.equal(ci.jobs["quality-and-unit"].if, "${{ " + notDocs + " }}");
  for (const name of ["Qualify Phase 2 roles, release failure and certification scopes on owned PostgreSQL 18",
    "Prepare the reviewed P2 source for owned HTTP fixtures",
    "Exercise exact identity, recovery, lifecycle and interrupted-restoration fixtures on owned PostgreSQL 18",
    "Verify initial Course logins on owned PostgreSQL 18", "Verify Community runtime credential handoff on owned PostgreSQL 18"]) {
    assert.equal(steps.find(step => step.name === name).if, "${{ " + image + " && " + ownedMigration + " }}");
  }
  for (const name of ["Verify migration-only image boundaries offline",
    "Scan frontend migration image against verified backport evidence"]) {
    assert.equal(steps.find(step => step.name === name).if, "${{ " + image + " }}");
  }
  const gateway = ci.jobs["gateway-and-platform"].steps;
  const selectors = ["image-preflight", "image-inputs"].map(id => gateway.findIndex(step => step.id === id));
  const gatewayInstall = gateway.findIndex(step => step.run === "npm ci");
  assert.ok(0 <= selectors[0] && selectors[0] < gatewayInstall && gatewayInstall < selectors[1]);
  const gatewayBuildSetup = gateway.findIndex(step => step.id === "runtime-builder");
  assert.ok(selectors[1] < gatewayBuildSetup);
  for (const step of gateway.slice(selectors[1] + 1, gatewayBuildSetup)) {
    const guard = step.uses?.startsWith("docker/setup-docker-action@") ? broad + " || " + image : broad;
    assert.equal(step.if, "${{ " + guard + " }}", step.name ?? step.uses ?? step.run);
  }
  const gate = ci.jobs.browser.steps.find(step => step.name === "Require expected CI dependency results");
  const scope = ci.jobs["application-scope"].steps.find(step => step.id === "scope");
  assert.match(scope.run, /application --presentation-preflight/u);
  assert.match(scope.run, /npm ci --ignore-scripts --prefix tools\/api-contract-toolchain/u);
  assert.equal(scope.if, "steps.documentation-scope.outputs.documentation_only != 'true'");
  assert.equal(ci.jobs["application-scope"].outputs.required,
    "${{ github.event_name == 'workflow_dispatch' && 'true' || steps.scope.outputs.changed }}");
  assert.equal(ci.jobs["application-scope"].outputs.build_required,
    "${{ github.event_name == 'workflow_dispatch' && 'true' || steps.scope.outputs.build_changed }}");
  assert.equal(ci.jobs["application-scope"].outputs.broad_platform,
    "${{ github.event_name == 'workflow_dispatch' && 'true' || steps.scope.outputs.broad_platform }}");
  assert.equal(gate.env.EXPECTED_PLATFORM_RESULT, "${{ github.event_name == 'pull_request' && 'skipped' || 'success' }}");
  assert.equal(ci.jobs.build.needs, "application-scope");
  assert.equal(ci.jobs.build.if, "${{ " + notDocs + " }}");
  const [buildDecision, ...buildSteps] = ci.jobs.build.steps;
  assert.equal(buildDecision.if, "${{ env.APPLICATION_BUILD_REQUIRED == 'false' }}");
  assert.match(buildDecision.run, /was skipped.*GITHUB_STEP_SUMMARY/u);
  for (const step of buildSteps) assert.equal(step.if, "${{ env.APPLICATION_BUILD_REQUIRED == 'true' }}");
  // The exact check names stay present on both protected main and PRs.
  assert.equal(ci.jobs["browser-tests"].name, "browser (${{ matrix.browser }})");
  assert.deepEqual(ci.jobs["browser-tests"].strategy.matrix.browser, ["chromium", "firefox", "webkit"]);
  for (const name of ["database", "browser-tests"]) {
    const job = ci.jobs[name];
    assert.equal(job.needs, "application-scope");
    assert.equal(job.if, "${{ " + notDocs + " }}");
    const browserScope = "needs.application-scope.outputs.required != 'false'";
    const databaseScope = "(github.event_name == 'push' && github.ref == 'refs/heads/staging') || " + browserScope;
    const scope = name === "database" ? databaseScope : browserScope;
    assert.equal(job.env.APPLICATION_TESTS_REQUIRED, "${{ " + scope + " }}");
    assert.deepEqual(Object.keys(job.services), ["postgres"]);
    const serviceScope = name === "database" ? "(" + scope + ")" : scope;
    assert.equal(job.services.postgres.image, "${{ " + serviceScope + " && 'postgres:16' || '' }}");
    const [decision, ...work] = job.steps;
    assert.equal(decision.if, "${{ env.APPLICATION_TESTS_REQUIRED == 'false' }}");
    assert.match(decision.run, /were skipped.*GITHUB_STEP_SUMMARY/u);
    for (const step of work) {
      const guarded = "env.APPLICATION_TESTS_REQUIRED == 'true'";
      const guard = step.name === "Upload browser report" ? "!cancelled() && " + guarded
        : step.name === "Run isolated tracking consent coverage" ? guarded + " && matrix.browser == 'chromium'" : guarded;
      assert.equal(step.if, "${{ " + guard + " }}", step.name ?? step.uses ?? step.run);
    }
  }
  assert.ok(ci.jobs.browser.needs.includes("application-scope"));
  assert.match(gate.env.DEPENDENCIES_PASSED, /needs\.application-scope\.result == 'success'/u);
  assert.equal(ci.jobs.browser.env.BROWSER_TESTS_REQUIRED, "${{ needs.application-scope.outputs.required != 'false' }}");
  assert.equal(ci.jobs.browser.env.EXPECTED_BUILD_RESULT, "success");
  for (const step of ci.jobs.browser.steps) {
    if (step === gate) continue;
    if (step.name === "Record browser coverage out of scope") {
      assert.equal(step.if, "${{ env.BROWSER_TESTS_REQUIRED == 'false' }}");
      assert.match(step.run, /was skipped.*GITHUB_STEP_SUMMARY/u);
      continue;
    }
    const guard = step.name === "Upload merged browser report"
      ? "!cancelled() && env.BROWSER_TESTS_REQUIRED == 'true'" : "env.BROWSER_TESTS_REQUIRED == 'true'";
    assert.equal(step.if, "${{ " + guard + " }}", step.name ?? step.uses ?? step.run);
  }
  const browserCoverage = ci.jobs.browser.steps.find(step => step.run === "npm run test:browser:verify");
  assert.equal(browserCoverage.if, "${{ env.BROWSER_TESTS_REQUIRED == 'true' }}");
  const check = (expected, migration, platform, dependencies = "true", build = "success", browsers = "success") =>
    spawnSync("bash", ["-e", "-c", gate.run], { env: {
      ...process.env,
      DEPENDENCIES_PASSED: dependencies,
      EXPECTED_BUILD_RESULT: "success",
      BUILD_RESULT: build,
      BROWSER_RESULT: browsers,
      EXPECTED_PLATFORM_RESULT: expected,
      MIGRATION_RESULT: migration,
      PLATFORM_RESULT: platform,
    } }).status;
  assert.equal(check("skipped", "skipped", "skipped"), 0);
  assert.equal(check("skipped", "skipped", "skipped", "true", "skipped"), 1);
  assert.equal(check("skipped", "skipped", "skipped", "true", "failure"), 1);
  assert.equal(check("skipped", "skipped", "skipped", "true", "success", "skipped"), 1);
  assert.equal(check("success", "success", "success", "true", "success", "skipped"), 1);
  assert.equal(check("skipped", "skipped", "skipped", "false"), 1);
  assert.equal(check("success", "success", "success"), 0);
  assert.equal(check("success", "skipped", "success"), 1);
  assert.equal(check("success", "success", "failure"), 1);
});

test("both source scopes contribute to coverage and script security checks still run", () => {
  const { jobs } = parse(workflow);
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts;
  const commands = name => jobs[name].steps.map(step => step.run).join("\n");
  const db = commands("database");
  assert.match(db, /c8 --config scripts\/critical-coverage.config.json bash -e/u);
  assert.match(db, /env -u DATABASE_URL -u TEST_DATABASE_URL[^]*npm run test:unit:src\s+npm run test:unit:db[^]*node scripts\/verify-critical-source-coverage.mjs/u);
  assert.match(commands("quality-and-unit"), /npm run test:unit:scripts/u);
  assert.match(scripts["test:unit:scripts"], /npm run test:security-deps/u);
  assert.match(commands("audit"), /npm run audit:ci/u);
  const quality = jobs["quality-and-unit"].steps;
  assert.match(quality.find(step => step.run === "npm run test:security-deps").if,
    /broad_platform == 'false' && needs\.application-scope\.outputs\.required == 'false'/u);
  assert.ok(quality.find(step => step.name === "Verify the changed rollback harness without provider access"));
  const privateStaging = quality.find(step => step.name === "Verify private staging and expiry controls");
  assert.equal(privateStaging.if, "${{ github.event_name == 'pull_request' || needs.application-scope.outputs.broad_platform == 'false' }}");
  assert.equal(privateStaging.run, "node --test ops/platform/{ephemeral-expiry,ephemeral-staging}.test.mjs");
  assert.ok(quality.some(step => step.run === "node --test scripts/release-qualification/*.test.mjs"));
  assert.doesNotMatch(workflow, /npm run (?:test:unit(?:[ \n]|$)|test:coverage:critical)/u);
});

test("image qualification follows the changed inputs and full release dispatch", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-image-inputs-"));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (path, contents) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    git("add", "--", path);
    git("-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "-qm", "Test input");
    return git("rev-parse", "HEAD");
  };
  // Copy outside the project's dependency tree. The preflight must work
  // before npm ci, even on a runner that has never installed yaml.
  const standalone = join(cwd, "preflight.mjs");
  writeFileSync(standalone, readFileSync(script));
  writeFileSync(join(cwd, "ci-application-scope.mjs"), readFileSync(new URL("./ci-application-scope.mjs", import.meta.url)));
  const check = (type, event, expected, install = expected[0], app = true, broad = app, rollback = false, ownedMigration = broad) => {
    const eventPath = join(cwd, "event.json"), output = join(cwd, "output");
    writeFileSync(eventPath, JSON.stringify(event));
    const results = [[standalone, "frontend", "--preflight"], [script, "frontend"], [script, "gateway"], [standalone, "application"]].map(args => {
      writeFileSync(output, "");
      execFileSync(process.execPath, args, {
        cwd, env: { ...process.env, GITHUB_EVENT_NAME: type, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output },
      });
      return readFileSync(output, "utf8").trim();
    });
    assert.deepEqual(results, [...[install, ...expected].map(changed => `changed=${changed}`),
      `changed=${app}\nbuild_changed=${app}\nbroad_platform=${broad}\nowned_migration=${ownedMigration}\nrollback_inputs=${rollback}`]);
  };
  const push = (before, after, expected, install, app, broad) => check("push", { before, after, ref: "refs/heads/staging" }, expected, install, app, broad);

  git("init", "-q");
  try {
    const initial = commit(workflowPath, workflow);
    const documentation = commit("API-INTEGRATION-EXECUTION.md", "Documentation only\n");
    push(initial, documentation, [false, false], false, false);
    check("push", { before: initial, after: documentation, ref: "refs/heads/main" }, [true, false], true, false);
    check("push", { before: initial, after: documentation, ref: "refs/heads/main", forced: true }, [true, false], true, true, true, true);
    // Paths from frontend #163, exercised together as one diff.
    let qualification = documentation;
    for (const name of ["ops/platform/phase2-harness-profile.mjs", "ops/platform/published-recovery-harness.mjs",
      "scripts/release-qualification/run-private-qualification.mjs", "scripts/release-qualification/rollback-recovery.test.mjs"]) {
      qualification = commit(name, "// Scope fixture\n");
    }
    check("push", { before: documentation, after: qualification, ref: "refs/heads/main" }, [true, false], true, false, false, true);
    check("pull_request", { pull_request: { base: { sha: documentation }, head: { sha: qualification } } }, [true, false], true, false, false, true);
    const mixed = commit("src/app/page.tsx", "export default function Page() { return null; }\n");
    check("push", { before: documentation, after: mixed, ref: "refs/heads/main" }, [true, false], true, true, true, true);
    check("pull_request", { pull_request: { base: { sha: documentation }, head: { sha: mixed } } }, [true, false], true, true, true, true);

    git("checkout", "--detach", documentation);
    const ui = commit("src/app/page.tsx", "export default function Page() { return null; }\n");
    push(documentation, ui, [false, false]);
    let publisherBase = ui;
    for (const path of [".github/workflows/frontend-release-images.yml",
      "scripts/release-qualification/tested-frontend-image.mjs", "scripts/release-qualification/unpack-tested-frontend-image.py",
      "ops/platform/frontend-migration-deps/package.json", "ops/platform/frontend-migration-deps/package-lock.json"]) {
      const publisherHead = commit(path, "new publisher verification input\n");
      check("push", { before: publisherBase, after: publisherHead, ref: "refs/heads/main" }, [true, true], true, false, false, false,
        path.startsWith("ops/platform/frontend-migration-deps/"));
      publisherBase = publisherHead;
    }
    git("checkout", "--detach", ui);
    const layout = commit("src/app/(site)/layout.tsx", "{/* Keep the jump target aligned with MainWrapper. */}\n");
    check("push", { before: ui, after: layout, ref: "refs/heads/main" }, [true, false], true, true, false);
    check("pull_request", { pull_request: { base: { sha: ui }, head: { sha: layout } } }, [false, false], false, true, false);

    const style = commit("src/app/(site)/training/courses.module.css", ".link { color: inherit; }\n");
    check("push", { before: ui, after: style, ref: "refs/heads/main" }, [true, false], true, true, false);

    // Real changed-path shape of #169. Edits to the selectors run their
    // test matrix and trigger gateway image validation.
    let publisherFix = style;
    for (const path of [".github/workflows/frontend-release-images.yml", "scripts/ci-image-inputs.mjs", "scripts/ci-image-inputs.test.mjs",
      "scripts/release-qualification/gateway-reuse-binding.mjs", "scripts/release-qualification/gateway-reuse.test.mjs",
      "scripts/release-qualification/private-candidate-qualification.test.mjs", "scripts/release-qualification/run-private-qualification.mjs"]) {
      publisherFix = commit(path, "// Publisher correction fixture\n");
    }
    check("push", { before: style, after: publisherFix, ref: "refs/heads/main" }, [true, true], true, false);
    check("pull_request", { pull_request: { base: { sha: style }, head: { sha: publisherFix } } }, [false, true], false, false);
    // Exact #173 path shape: source authority tools and their regression tests.
    git("checkout", "--detach", style);
    let authorityFix = style;
    for (const file of ["automatic-frontend-publisher.mjs", "automatic-private-release.mjs", "private-registry-evidence.test.mjs",
      "private-source-read.test.mjs", "release-source-authority.mjs", "verify-automatic-completion.mjs"]) {
      authorityFix = commit("scripts/release-qualification/" + file, "// Release authority fixture\n");
    }
    check("push", { before: style, after: authorityFix, ref: "refs/heads/main" }, [true, false], true, false);
    check("pull_request", { pull_request: { base: { sha: style }, head: { sha: authorityFix } } }, [false, false], false, false);
    const uncertain = commit("scripts/release-qualification/unreviewed/config.json", "{}\n");
    check("pull_request", { pull_request: { base: { sha: style }, head: { sha: uncertain } } }, [false, false], false, true, true);

    // Frontend #182 changed these seven paths and no application inputs.
    git("checkout", "--detach", style);
    let infrastructure = style;
    for (const path of ["ops/platform/ephemeral-expiry.test.mjs",
      "scripts/release-qualification/private-ec2-control.mjs", "scripts/release-qualification/private-ec2-control.test.mjs",
      "scripts/release-qualification/private-ec2-launch.mjs", "scripts/release-qualification/private-ec2-provider.mjs",
      "scripts/release-qualification/private-ec2-provider.test.mjs", "scripts/release-qualification/private-staging-run.mjs"]) {
      infrastructure = commit(path, "// Private staging infrastructure fixture\n");
    }
    const privateStagingScope = (before, after, frontendImage, app = false) => {
      check("push", { before, after, ref: "refs/heads/main" }, [true, false], true, app, app);
      check("pull_request", { pull_request: { base: { sha: before }, head: { sha: after } } },
        [frontendImage, false], frontendImage, app, app);
    };
    privateStagingScope(style, infrastructure, true);
    commit("infra/ephemeral-staging/private-ec2-activation.cfn.json", "{}\n");
    commit("infra/ephemeral-staging/private-ec2-bootstrap.ssm.json", "{}\n");
    const toolchain = commit("infra/ephemeral-staging/private-ec2-toolchain.sh", "# Private staging toolchain fixture\n");
    privateStagingScope(infrastructure, toolchain, false);
    const stagingTest = commit("ops/platform/ephemeral-staging.test.mjs", "// Private staging test\n");
    privateStagingScope(toolchain, stagingTest, true);
    const mixedApp = commit("src/app/page.tsx", "export default function Page() { return 'changed'; }\n");
    privateStagingScope(style, mixedApp, true, true);
    git("checkout", "--detach", infrastructure);
    const mixedDatabase = commit("drizzle/0001_fixture.sql", "-- schema change\n");
    privateStagingScope(style, mixedDatabase, true, true);
    git("checkout", "--detach", infrastructure);
    const unknownInfrastructure = commit("infra/ephemeral-staging/new-toolchain.sh", "# scopes not audited\n");
    privateStagingScope(style, unknownInfrastructure, true, true);

    git("checkout", "--detach", style);
    let diagnosticTests = style;
    for (const path of ["ops/platform/p2-known-ack-interrupted-restoration.test.mjs",
      "ops/platform/prepare-p2-identity-probe-fixtures.test.mjs"]) {
      diagnosticTests = commit(path, "// Owned platform diagnostic test only\n");
    }
    check("pull_request", { pull_request: { base: { sha: style }, head: { sha: diagnosticTests } } }, [true, false], true, false, true);
    check("push", { before: style, after: diagnosticTests, ref: "refs/heads/main" }, [true, false], true, false, true);
    git("checkout", "--detach", publisherFix);
    const alteredScope = commit("scripts/ci-application-scope.mjs", "// Scope policy change\n");
    check("push", { before: style, after: alteredScope, ref: "refs/heads/main" }, [true, true]);
    const mixedPublisher = commit("package-lock.json", "{}\n");
    check("push", { before: style, after: mixedPublisher, ref: "refs/heads/main" }, [true, true]);

    git("checkout", "--detach", ui);
    const transfer = commit("ops/platform/host/frontend_transfer.py", "# transfer\n");
    const rehearsal = commit("ops/platform/host/frontend_transfer_test.py", "# rehearsal\n");
    const guide = commit("ops/platform/source-gate.md", "Guide\n");
    push(ui, transfer, [false, false], false, false, true);
    push(transfer, rehearsal, [false, false], false, false, true);
    push(rehearsal, guide, [false, false], false, false);
    push(ui, guide, [false, false], false, false, true);
    const ledger = commit("ops/platform/frontend-admission.sql", "-- ledger\n");
    push(ui, ledger, [true, false]);
    const fixture = commit("ops/platform/host/p2_rotation_owned_rehearsal_test.py", "# fixture\n");
    push(ledger, fixture, [true, false]);
    const prewarm = commit("ops/platform/prewarm-candidate-runtime.mjs", "// runtime verifier\n");
    push(fixture, prewarm, [true, true]);
    const gateway = commit("ops/gateway/server.mjs", "// gateway\n");
    push(prewarm, gateway, [false, true]);
    const migration = commit("drizzle/0001_fixture.sql", "-- migration\n");
    push(gateway, migration, [true, false]);
    check("push", { before: gateway, after: migration, ref: "refs/heads/main" }, [true, false]);
    check("pull_request", { pull_request: { base: { sha: gateway }, head: { sha: migration } } }, [true, false]);
    const runtime = commit("ops/gateway/runtime/node-inputs.lock.json", "{}\n");
    push(migration, runtime, [true, true]);
    const workflowComment = commit(workflowPath, workflow + "\n# CI routing comment\n");
    push(runtime, workflowComment, [false, false], true);
    const scanConfig = commit(workflowPath, workflow.replace("tags: lash-her-gateway:ci", "tags: lash-her-gateway:ci-next"));
    push(workflowComment, scanConfig, [false, true], true);
    const both = commit(workflowPath, workflow.replace("tags: lash-her-frontend-migration:ci", "tags: lash-her-frontend-migration:ci-next"));
    push(scanConfig, both, [true, true]);
    const migrationTest = commit("ops/platform/Dockerfile.frontend-migration-test", "FROM scratch\n");
    push(both, migrationTest, [true, false]);
    git("rm", "ops/platform/frontend-admission.sql");
    const removal = commit("ops/platform/host/frontend_transfer.py", "# revised transfer\n");
    push(migrationTest, removal, [true, false]);

    git("checkout", "--detach", ui);
    const prHead = commit("docs/guide.md", "A PR based on an earlier commit\n");
    const pr = (base, head, app, images = [false, false], broad = app, rollback = false) =>
      check("pull_request", { pull_request: { base: { sha: base }, head: { sha: head } } }, images, images[0], app, broad, rollback);
    pr(scanConfig, prHead, false);
    pr(ui, guide, false, [false, false], true);
    pr(initial, guide, true);
    pr(guide, ledger, true, [true, false]);
    pr(ui, ui, true, [false, false], true, true);
    pr("a".repeat(40), prHead, true, [true, true], true, true);
    const browser = commit("tests/checkout.spec.ts", "browser test\n");
    pr(ui, browser, true);
    git("rm", "src/app/page.tsx");
    const deletion = commit("docs/guide.md", "Updated\n");
    pr(browser, deletion, true);
    check("push", { before: "0".repeat(40), after: prHead, ref: "refs/heads/staging" }, [true, true], true, true, true, true);
    check("push", { before: "a".repeat(40), after: prHead, ref: "refs/heads/main" }, [true, true], true, true, true, true);
    check("push", { after: prHead, ref: "refs/heads/main" }, [true, true], true, true, true, true);
    check("pull_request", null, [true, true], true, true, true, true);
    // Both sides of renames count, including a deleted application path.
    git("checkout", "--detach", ui);
    mkdirSync(join(cwd, "docs"), { recursive: true });
    git("mv", "src/app/page.tsx", "docs/moved-page.md");
    const moved = commit("docs/moved-page.md", "export default function Page() { return null; }\n");
    check("push", { before: ui, after: moved, ref: "refs/heads/main" }, [true, false]);
    pr(ui, moved, true);
    mkdirSync(join(cwd, "src/app"), { recursive: true });
    git("mv", "docs/moved-page.md", "src/app/page.tsx");
    const movedBack = commit("src/app/page.tsx", "export default function Page() { return null; }\n");
    check("push", { before: moved, after: movedBack, ref: "refs/heads/main" }, [true, false]);
    pr(moved, movedBack, true);

    git("checkout", "--detach", initial);
    const otherDoc = commit("docs/other.md", "Independent docs branch\n");
    const mergeTree = (selected, parent1, parent2) =>
      git("-c", "user.name=CI Test", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false",
        "commit-tree", git("rev-parse", selected + "^{tree}"), "-p", parent1, "-p", parent2, "-m", "Ambiguous base fixture");
    pr(mergeTree(documentation, documentation, otherDoc), mergeTree(otherDoc, otherDoc, documentation), true, [true, true], true, true);

    check("workflow_dispatch", {}, [true, true], true, true, true, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("only compiler-proven standalone JSX comments suppress application workloads", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-presentation-scope-"));
  const location = "src/app/(site)/layout.tsx";
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const put = (file, bytes) => {
    mkdirSync(dirname(join(cwd,file)), {recursive:true});
    writeFileSync(join(cwd,file),bytes);
  };
  const commit = (file, bytes) => {
    put(file,bytes);
    git("add", "--", file);
    git("-c","user.name=CI Test","-c","user.email=ci@example.invalid","-c","commit.gpgsign=false",
      "-c","core.hooksPath=/dev/null","commit","-qm","Test exact presentation source");
    return git("rev-parse","HEAD");
  };
  const layout = comment => [
    "export default function Layout() { return (<>",
    "  {/* " + comment + " */}",
    "  <a href='#main-content'>Skip to main content</a>",
    "</>); }\n",
  ].join("\n");
  const local = join(cwd,"scripts/ci-image-inputs.mjs");
  const eventPath=join(cwd,"event.json"), output=join(cwd,"output");
  const scope = (type,event,{compiler=true,preflight=false}={}) => {
    writeFileSync(eventPath,JSON.stringify(event));
    writeFileSync(output,"");
    const result=execFileSync(process.execPath,[local,"application",...(preflight?["--presentation-preflight"]:[])],{
      cwd,encoding:"utf8",env:{...process.env,GITHUB_EVENT_NAME:type,GITHUB_EVENT_PATH:eventPath,GITHUB_OUTPUT:output,
        CI_PRESENTATION_COMPILER_READY:String(compiler)},
    });
    return preflight ? result.trim() : Object.fromEntries(readFileSync(output,"utf8").trim().split("\n").map(row=>row.split("=")));
  };
  const pr=(base,head)=>({pull_request:{base:{sha:base},head:{sha:head}}});
  try {
    git("init","-q");
    for(const name of ["ci-image-inputs.mjs","ci-application-scope.mjs","release-qualification/presentation-comments.mjs"]){
      put("scripts/"+name,readFileSync(new URL("./"+name,import.meta.url)));
    }
    const modules=join(cwd,"tools/api-contract-toolchain/node_modules");
    const require=createRequire(import.meta.url);
    mkdirSync(modules,{recursive:true});
    symlinkSync(dirname(require.resolve("typescript/package.json")),join(modules,"typescript"),"dir");
    const base=commit(location,layout("Original clarification."));
    const inert=commit(location,layout("Revised clarification."));
    const eligible=pr(base,inert);
    const lightweight={changed:"false",build_changed:"false",broad_platform:"false",owned_migration:"false",rollback_inputs:"false"};
    assert.equal(scope("pull_request",eligible,{preflight:true}),"true");
    assert.deepEqual(scope("pull_request",eligible),lightweight);
    assert.deepEqual(scope("push",{before:base,after:inert,ref:"refs/heads/main"}),lightweight);
    assert.equal(scope("pull_request",eligible,{compiler:false}).changed,"true");
    assert.equal(scope("workflow_dispatch",{}).changed,"true");
    for (const directive of ["@ts-expect-error", "@ts-ignore", "@jsxImportSource test", "eslint-disable", "eslint-enable",
      "global demo", "prettier-ignore", "istanbul ignore next", "#__PURE__"]) {
      git("checkout", "--detach", inert);
      const withDirective = commit(location, layout(directive));
      assert.equal(scope("pull_request",pr(inert,withDirective)).changed,"true",directive);
      const removed = commit(location, layout("Ordinary explanatory comment."));
      assert.equal(scope("pull_request",pr(withDirective,removed)).changed,"true",directive);
    }
    git("checkout", "--detach", inert);
    const rendered=commit(location,layout("Another clarification.").replace("#main-content","#different"));
    assert.equal(scope("pull_request",pr(inert,rendered)).changed,"true");
    assert.equal(scope("pull_request",eligible).changed,"true");
    git("checkout","--detach",inert);
    const mixed=commit("src/lib/private-db/schema.ts","// Database change\n");
    assert.equal(scope("pull_request",pr(base,mixed),{preflight:true}),"false");
    assert.equal(scope("pull_request",pr(base,mixed)).owned_migration,"true");
    git("checkout","--detach",base);
    const mode=commit(location,layout("Alternate clarification."));
    git("update-index","--chmod=+x",location);
    git("-c","user.name=CI Test","-c","user.email=ci@example.invalid","-c","commit.gpgsign=false","commit","-qm","Change mode");
    const executable=git("rev-parse","HEAD");
    assert.equal(scope("pull_request",pr(mode,executable),{preflight:true}),"false");
    assert.equal(scope("pull_request",pr(base,executable)).changed,"true");
  } finally {rmSync(cwd,{recursive:true,force:true});}
});
