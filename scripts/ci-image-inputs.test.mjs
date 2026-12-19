import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  for (const name of ["frontend-operator-migrations", "gateway-and-platform"]) {
    assert.equal(ci.jobs[name].if, "${{ github.event_name == 'push' || github.event_name == 'workflow_dispatch' }}");
    assert(ci.jobs.browser.needs.includes(name));
  }
  assert.equal(ci.jobs.browser.if, "${{ !cancelled() }}");
  const steps = ci.jobs["frontend-operator-migrations"].steps;
  const preflight = steps.findIndex(step => step.id === "image-preflight");
  const install = steps.findIndex(step => step.run === "npm ci");
  const selector = steps.findIndex(step => step.id === "image-inputs");
  assert.ok(preflight >= 0 && preflight < install && install < selector);
  assert.equal(steps[preflight].run, "node scripts/ci-image-inputs.mjs frontend --preflight");
  assert.equal(steps[install].if, "${{ steps.image-preflight.outputs.changed != 'false' }}");
  assert.equal(steps[selector].run, "node scripts/ci-image-inputs.mjs frontend");
  const summary = steps.find(step => step.with?.name === "frontend-operator-schema-summary");
  assert.equal(summary.if, "${{ steps.image-inputs.outputs.changed == 'true' }}");
  assert.match(summary.with.path, /frontend-schema-summary\.json/u);
  assert.equal(summary.with["if-no-files-found"], "error");
  const rehearsal = ci.jobs["quality-and-unit"].steps.find(step => step.run === "python3 ops/platform/host/frontend_transfer_test.py --pull");
  assert.ok(rehearsal && !rehearsal.if && !ci.jobs["quality-and-unit"].if);
  const gate = ci.jobs.browser.steps.find(step => step.name === "Require expected CI dependency results");
  assert.match(ci.jobs["application-scope"].outputs.required,
    /github\.ref == 'refs\/heads\/main' \|\| github\.event_name == 'workflow_dispatch'/u);
  assert.equal(gate.env.EXPECTED_PLATFORM_RESULT, "${{ github.event_name == 'pull_request' && 'skipped' || 'success' }}");
  for (const job of [ci.jobs.build, ci.jobs["browser-tests"]]) {
    assert.equal(job.needs, "application-scope");
    assert.equal(job.if, "${{ needs.application-scope.outputs.required != 'false' }}");
  }
  assert.ok(ci.jobs.browser.needs.includes("application-scope"));
  assert.match(gate.env.DEPENDENCIES_PASSED, /needs\.application-scope\.result == 'success'/u);
  assert.equal(ci.jobs.browser.env.EXPECTED_APP_RESULT, "${{ needs.application-scope.outputs.required == 'false' && 'skipped' || 'success' }}");
  const check = (expected, migration, platform, dependencies = "true", app = "success", build = app, browsers = app) =>
    spawnSync("bash", ["-e", "-c", gate.run], { env: {
      ...process.env,
      DEPENDENCIES_PASSED: dependencies,
      EXPECTED_APP_RESULT: app,
      BUILD_RESULT: build,
      BROWSER_RESULT: browsers,
      EXPECTED_PLATFORM_RESULT: expected,
      MIGRATION_RESULT: migration,
      PLATFORM_RESULT: platform,
    } }).status;
  assert.equal(check("skipped", "skipped", "skipped"), 0);
  assert.equal(check("skipped", "skipped", "skipped", "true", "skipped"), 0);
  assert.equal(check("skipped", "skipped", "skipped", "true", "skipped", "failure"), 1);
  assert.equal(check("skipped", "skipped", "skipped", "true", "success", "success", "skipped"), 1);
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
  assert.doesNotMatch(workflow, /npm run (?:test:unit(?:[ \n]|$)|test:coverage:critical|test:security-deps)/u);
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
  const check = (type, event, expected, install = expected[0], app = true) => {
    const eventPath = join(cwd, "event.json"), output = join(cwd, "output");
    writeFileSync(eventPath, JSON.stringify(event));
    const results = [[standalone, "frontend", "--preflight"], [script, "frontend"], [script, "gateway"], [standalone, "application"]].map(args => {
      writeFileSync(output, "");
      execFileSync(process.execPath, args, {
        cwd, env: { ...process.env, GITHUB_EVENT_NAME: type, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output },
      });
      return readFileSync(output, "utf8").trim();
    });
    assert.deepEqual(results, [install, ...expected, app].map(changed => `changed=${changed}`));
  };
  const push = (before, after, expected, install, app) => check("push", { before, after, ref: "refs/heads/staging" }, expected, install, app);

  git("init", "-q");
  try {
    const initial = commit(workflowPath, workflow);
    const documentation = commit("API-INTEGRATION-EXECUTION.md", "Documentation only\n");
    push(initial, documentation, [false, false], false, false);
    check("push", { before: initial, after: documentation, ref: "refs/heads/main" }, [true, false]);
    const ui = commit("src/app/page.tsx", "export default function Page() { return null; }\n");
    push(documentation, ui, [false, false]);
    const transfer = commit("ops/platform/host/frontend_transfer.py", "# transfer\n");
    const rehearsal = commit("ops/platform/host/frontend_transfer_test.py", "# rehearsal\n");
    const guide = commit("ops/platform/source-gate.md", "Guide\n");
    push(ui, transfer, [false, false], false, false);
    push(transfer, rehearsal, [false, false], false, false);
    push(ui, guide, [false, false], false, false);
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
    const pr = (base, head, app, images = [false, false]) =>
      check("pull_request", { pull_request: { base: { sha: base }, head: { sha: head } } }, images, images[0], app);
    pr(scanConfig, prHead, false);
    pr(ui, guide, false);
    pr(initial, guide, true);
    pr(guide, ledger, true, [true, false]);
    pr(ui, ui, true);
    pr("a".repeat(40), prHead, true, [true, true]);
    const browser = commit("tests/checkout.spec.ts", "browser test\n");
    pr(ui, browser, true);
    git("rm", "src/app/page.tsx");
    const deletion = commit("docs/guide.md", "Updated\n");
    pr(browser, deletion, true);
    push("0".repeat(40), prHead, [true, true]);
    check("workflow_dispatch", {}, [true, true]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
