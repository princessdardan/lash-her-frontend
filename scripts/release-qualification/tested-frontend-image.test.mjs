import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { hasTestedMigrationReuse, selectTestedFrontendImage } from "./tested-frontend-image.mjs";

const commit = "a".repeat(40), ciRunId = "321", repoId = 1114139712;
const ok = name => ({ name, status: "completed", conclusion: "success" });
function proofFixture(component) {
  const migration = component === "frontend-migration";
  return {
    component, proof: { commit, ciRunId },
    jobs: [{ name: migration ? "frontend-operator-migrations" : "gateway-and-platform",
      run_id: 321, run_attempt: 1, head_branch: "main", head_sha: commit, status: "completed", conclusion: "success",
      steps: [ok(migration ? "Build the immutable frontend migration image without publishing" : "Build gateway and private TLS artifact"),
        ok("Transfer the exact tested public image")] }],
    listing: { total_count: 1, artifacts: [{ id: 532, name: "tested-" + component + "-321-1", expired: false,
      digest: artifactHash("ZIP"), size_in_bytes: 8192, workflow_run: { id: 321, head_branch: "main",
        head_sha: commit, repository_id: repoId, head_repository_id: repoId } }] },
  };
}

test("handoff requires the unique, transferred first-attempt archive from the exact CI run", () => {
  for (const component of ["gateway", "frontend-migration"]) {
    const setup = () => proofFixture(component);
    assert.deepEqual(selectTestedFrontendImage(setup()), { id: "532", checksum: artifactHash("ZIP"), bytes: 8192 });
    for (const invalidate of [
      v => { v.jobs[0].run_attempt = 2; },
      v => { v.jobs[0].steps[1].conclusion = "skipped"; },
      v => { v.jobs[0].steps.push(v.jobs[0].steps[1]); },
      v => { v.listing.artifacts[0].workflow_run.id = 322; },
      v => { v.listing.artifacts[0].workflow_run.head_sha = "b".repeat(40); },
      v => { v.listing.artifacts[0].workflow_run.head_repository_id = 222; },
      v => { v.listing.artifacts[0].name += "-2"; },
      v => { v.listing.artifacts[0].expired = true; },
      v => { delete v.listing.artifacts[0].digest; },
      v => { v.listing.artifacts[0].size_in_bytes = 1024 ** 3; },
      v => { v.listing.artifacts = []; v.listing.total_count = 0; },
      v => { v.listing.artifacts.push(v.listing.artifacts[0]); v.listing.total_count = 2; },
    ]) {
      const options = setup();
      invalidate(options);
      assert.throws(() => selectTestedFrontendImage(options));
    }
  }
});

test("only an explicitly skipped gateway build keeps the existing build path", () => {
  for (const component of ["gateway", "frontend-migration"]) {
    const input = proofFixture(component);
    const listing = input.listing;
    input.listing = { total_count: 0, artifacts: [] };
    for (const step of input.jobs[0].steps) step.conclusion = "skipped";
    if (component === "gateway") assert.equal(selectTestedFrontendImage(input), null);
    else assert.throws(() => selectTestedFrontendImage(input));
    input.listing = listing;
    assert.throws(() => selectTestedFrontendImage(input));
  }
});

test("upstream successful migration reuse is readable by both publisher handoffs without a build archive", () => {
  function reuse() {
    const fixture = proofFixture("frontend-migration");
    fixture.listing={total_count:0,artifacts:[]};
    for (const step of fixture.jobs[0].steps) step.conclusion="skipped";
    for (const name of ["Select a signed migration image and retained schema proof","Load the verified historical migration index",
      "Verify migration-only image boundaries offline","Scan frontend migration image against verified backport evidence",
      "Transfer the selected migration proof to its publisher"]) fixture.jobs[0].steps.push(ok(name));
    return fixture;
  }
  const selected = reuse();
  assert.equal(selectTestedFrontendImage(selected),null);
  assert.ok(hasTestedMigrationReuse(selected.proof,selected.jobs));
  for (const mutate of [
    value=>{value.listing=proofFixture("frontend-migration").listing;},
    value=>{value.jobs[0].steps[0].conclusion="success";},
    value=>{value.jobs[0].steps.pop();},
    value=>{value.jobs[0].steps.find(step=>step.name==="Scan frontend migration image against verified backport evidence").conclusion="skipped";},
    value=>{value.jobs[0].steps.push(ok("Transfer the selected migration proof to its publisher"));},
  ]) {
    const malformed = reuse(); mutate(malformed);
    assert.throws(()=>selectTestedFrontendImage(malformed));
  }
});

test("only an exact, bounded GitHub archive containing one regular image tar unpacks", t => {
  const dir = mkdtempSync(join(tmpdir(), "tested-frontend-zip-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const script = fileURLToPath(new URL("./unpack-tested-frontend-image.py", import.meta.url));
  for (const [index, member, extra] of [[0, "image.tar", false], [1, "../image.tar", false], [2, "image.tar", true]]) {
    const path = join(dir, index + ".zip");
    execFileSync("python3", ["-c", 'from zipfile import ZipFile; import sys\nwith ZipFile(sys.argv[1], "w") as z:\n z.writestr(sys.argv[2], b"synthetic tar")\n if sys.argv[3] == "true": z.writestr("extra", b"unwanted")',
      path, member, String(extra)]);
    const checksum = artifactHash(readFileSync(path)), size = String(statSync(path).size);
    const unpack = (output, hash, bytes) => execFileSync("python3", [script, path, join(dir, output), hash, bytes],
      { stdio: ["ignore", "pipe", "pipe"] });
    if (index === 0) {
      assert.throws(() => unpack("bad-hash", artifactHash("other"), size));
      assert.throws(() => unpack("bad-length", checksum, "42"));
      unpack("restored", checksum, size);
      assert.equal(readFileSync(join(dir, "restored"), "utf8"), "synthetic tar");
      assert.throws(() => unpack("restored", checksum, size));
    } else assert.throws(() => unpack("extra-" + index, checksum, size));
  }
});
