import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertSourceCheckout } from "../../ops/platform/source-checkout.mjs";
import { phase2ContractManifestBinding } from "../../ops/platform/release.mjs";
import { SOURCE_REPOSITORIES, isRevision } from "../../ops/platform/source-policy.mjs";
import { verifyPublishedPhase2Contracts } from "../api-contract-compatibility-review.mjs";

const academyTitle = "Academy launches the course and owner workspaces with enrollment-gated Global chat and notifications";
const requiredSteps = ["Community migration 0017", "Course authoring", "Learner Academy", "Community moderation", "Enrollment support"];
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

export function checkAcademyBrowserReport(report) {
  const specs = suites => suites.flatMap(suite => [...(suite.specs ?? []), ...specs(suite.suites ?? [])]);
  assert.equal(report.errors?.length, 0, "Academy browser run reported errors");
  assert.equal(report.stats?.expected, 1, "One Academy test must pass");
  assert.equal(report.stats?.unexpected, 0, "Unexpected Academy browser result");
  assert.equal(report.stats?.flaky, 0, "A retry cannot qualify the Academy run");
  assert.equal(report.stats?.skipped, 0, "Skipped Academy checks cannot qualify");
  const [spec, extra] = specs(report.suites ?? []);
  assert.equal(extra, undefined);
  assert.equal(spec?.title, academyTitle);
  assert.equal(spec.tests.length, 1);
  assert.equal(spec.tests[0].results.length, 1);
  const [result] = spec.tests[0].results;
  assert.equal(result.status, "passed");
  assert.equal(result.retry, 0);
  assert.deepEqual(result.steps?.map(step => step.title), requiredSteps);
  assert.ok(result.steps.every(step => step.error === undefined && Number.isFinite(step.duration) && step.duration >= 0));
  return [...requiredSteps];
}

function verifySources(root, pins) {
  const names = Object.keys(SOURCE_REPOSITORIES).sort();
  assert.deepEqual(Object.keys(pins).sort(), names);
  const sources = Object.fromEntries(names.map(service => [service, join(root, SOURCE_REPOSITORIES[service].split("/")[1])]));
  for (const service of names) {
    assert.ok(isRevision(pins[service]), "Exact Academy source revisions required");
    assertSourceCheckout(sources[service], pins[service]);
  }
  const frontend = sources.frontend;
  const binding = phase2ContractManifestBinding(frontend, { requireReleased: true });
  verifyPublishedPhase2Contracts(frontend, pins.frontend);
  const contract = JSON.parse(readFileSync(join(frontend, "contracts/api-integration/p2-candidate/manifest.json")));
  for (const [name, artifact] of Object.entries(contract.artifacts)) {
    const service = name === "enrollmentEvent" ? "community" : name;
    const git = args => execFileSync("git", args, { cwd: sources[service], timeout: 10_000 });
    git(["merge-base", "--is-ancestor", artifact.revision, pins[service]]);
    assert.equal(hash(git(["show", `${pins[service]}:${artifact.sourcePath}`])), artifact.sha256, `Source contract mismatch for ${name}`);
  }
  return { sources, binding };
}

// The orchestration layer verifies the signed release and the disposable EC2
// host separately. This runner attests no host, image, or production approval.
export function runAcademyBrowser({ sourceRoot, pinsFile, receiptFile }) {
  assert.equal(process.versions.node.split(".")[0], "24");
  const root = realpathSync(sourceRoot);
  const pins = JSON.parse(readFileSync(pinsFile, "utf8"));
  const { sources, binding } = verifySources(root, pins);
  const scratch = mkdtempSync(join(tmpdir(), "academy-browser-profile-"));
  try {
    const reportFile = join(scratch, "browser.json");
    execFileSync("sh", ["tests/support/community-browser.sh", "--grep", academyTitle, "--retries=0", "--reporter=list,json"], {
      cwd: sources.frontend,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LC_ALL: "C",
        COMMUNITY_E2E_COURSE_ROOT: sources.course,
        COMMUNITY_E2E_COMMUNITY_ROOT: sources.community,
        COMMUNITY_E2E_PINNED_CHROMIUM: process.env.COMMUNITY_E2E_PINNED_CHROMIUM,
        COMMUNITY_E2E_ACADEMY_PROFILE: "1",
        PLAYWRIGHT_JSON_OUTPUT_FILE: reportFile,
        NEXT_TELEMETRY_DISABLED: "1",
      },
      timeout: 860_000,
      stdio: "inherit",
    });
    assert.ok(statSync(reportFile).size <= 1_048_576);
    const report = readFileSync(reportFile);
    const receipt = {
      version: 1,
      profile: "isolated-academy",
      evidence: "source-browser",
      revisions: pins,
      phase2ContractManifestSha256: binding.phase2ContractManifestSha256,
      gatewayRoutesSha256: hash(readFileSync(join(sources.frontend, "ops/gateway/routes.json"))),
      communityMigrationSha256: hash(readFileSync(join(sources.community, "drizzle/0017_academy_notifications.sql"))),
      browserReportSha256: hash(report),
      checks: checkAcademyBrowserReport(JSON.parse(report)),
    };
    writeFileSync(receiptFile, JSON.stringify(receipt, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  assert.equal(process.argv.length, 5, "Pass SOURCE_ROOT PINS_JSON NEW_RECEIPT_JSON");
  const [, , sourceRoot, pinsFile, receiptFile] = process.argv;
  runAcademyBrowser({ sourceRoot, pinsFile, receiptFile });
}
