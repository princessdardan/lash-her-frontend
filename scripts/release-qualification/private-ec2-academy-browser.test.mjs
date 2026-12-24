import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { academyArchive, academyChecks, academyFilePin, checkAcademyHostReceipt, runOwnedAcademyBrowser, selectAcademySources } from "./private-ec2-academy-browser.mjs";

const revisions = { community: "a".repeat(40), course: "b".repeat(40), frontend: "c".repeat(40) };
const candidate = { sources: Object.fromEntries(Object.entries(revisions).map(([key, commit]) => [key, { commit }])) };
const phase2ContractManifestSha256 = `sha256:${"d".repeat(64)}`;
const gatewayRoutesSha256 = "e".repeat(64);
const communityMigrationSha256 = "f".repeat(64);
const image = `sha256:${"2".repeat(64)}`;
const pin = { version: 1, candidateSha256: "1".repeat(64), revisions,
  phase2ContractManifestSha256, gatewayRoutesSha256, communityMigrationSha256 };
const receipt = { version: 1, profile: "isolated-academy", evidence: "source-browser", revisions, phase2ContractManifestSha256,
  gatewayRoutesSha256, communityMigrationSha256, browserReportSha256: "3".repeat(64), checks: academyChecks };

test("Academy is opt-in and can select only the exact qualified tuple", () => {
  assert.equal(selectAcademySources("", candidate), undefined);
  assert.deepEqual(selectAcademySources(JSON.stringify(revisions), candidate), revisions);
  assert.throws(() => selectAcademySources(JSON.stringify({ frontend: revisions.frontend }), candidate));
  assert.throws(() => selectAcademySources(JSON.stringify({ ...revisions, course: "4".repeat(40) }), candidate));
});

test("Academy evidence requires every result and the exact released contract, route and migration pins", () => {
  checkAcademyHostReceipt(receipt, pin);
  for (const key of ["phase2ContractManifestSha256", "gatewayRoutesSha256", "communityMigrationSha256", "browserReportSha256"]) {
    assert.throws(() => checkAcademyHostReceipt({ ...receipt, [key]: "wrong" }, pin));
  }
  assert.throws(() => checkAcademyHostReceipt({ ...receipt, checks: academyChecks.slice(0, -1) }, pin));
});

test("the owned host verifies the archive and isolates the browser even after a Docker timeout", async t => {
  const base = mkdtempSync(join(tmpdir(), "academy-container-test-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const path = join(base, academyArchive);
  writeFileSync(path, "fixture archive");
  const launchNonce = "4".repeat(32);
  const previousNonce = process.env.SSM_LaunchNonce;
  process.env.SSM_LaunchNonce = launchNonce;
  t.after(() => {
    if (previousNonce === undefined) delete process.env.SSM_LaunchNonce;
    else process.env.SSM_LaunchNonce = previousNonce;
  });
  const input = { launchNonce, releaseId: "p1-10-1", expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(), frontendCommit: revisions.frontend,
    candidateSha256: pin.candidateSha256, academyBrowser: { ...pin, archive: await academyFilePin(path) } };
  const calls = [];
  const phases = [];
  let browserOutput;
  let cleanupError;
  const docker = (command, args, options) => {
    assert.equal(command, "docker");
    calls.push(args);
    if (args[0] === "load") assert.equal(options.timeout, 360_000);
    if (args[0] === "image" && args[1] === "inspect") return `${image} linux amd64\n`;
    if (args[0] === "run") {
      assert.equal(args[args.indexOf("--network") + 1], "none");
      assert.equal(args[args.indexOf("--pull") + 1], "never");
      assert.equal(args[args.indexOf("--user") + 1], "postgres");
      assert.ok(!["--env", "--volume", "--mount", "--privileged"].some(flag => args.includes(flag)));
      if (browserOutput !== undefined) return browserOutput;
      throw Object.assign(new Error("simulated Docker timeout"), { code: "ETIMEDOUT" });
    }
    if (args[0] === "ps") return `lash-academy-${launchNonce}\n`;
    if (args[0] === "image" && args[1] === "rm" && cleanupError) throw cleanupError;
    return "";
  };
  await assert.rejects(runOwnedAcademyBrowser({ base, input, run: docker, checkpoint: phase => phases.push(phase) }), /simulated Docker timeout/u);
  assert.deepEqual(phases, ["academy-archive", "academy-image-load", "academy-image-check", "academy-browser", "academy-browser-timeout"]);
  assert.deepEqual(calls.slice(-2), [["rm", "--force", `lash-academy-${launchNonce}`], ["image", "rm", "lash-academy-browser:p1-10-1"]]);
  browserOutput = "invalid JSON";
  await assert.rejects(runOwnedAcademyBrowser({ base, input, run: docker, checkpoint: phase => phases.push(phase) }), SyntaxError);
  assert.equal(phases.at(-1), "academy-receipt");
  browserOutput = JSON.stringify(receipt);
  cleanupError = new Error("simulated cleanup failure");
  await assert.rejects(runOwnedAcademyBrowser({ base, input, run: docker, checkpoint: phase => phases.push(phase) }), cleanupError);
  assert.equal(phases.at(-1), "academy-browser-cleanup");
  calls.length = 0;
  writeFileSync(path, "changed archive");
  await assert.rejects(runOwnedAcademyBrowser({ base, input, run: docker }));
  assert.deepEqual(calls, []);
});
