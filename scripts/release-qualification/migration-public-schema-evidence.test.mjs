import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectPublicMigrationSchemaArchive } from "./collect-tested-migration-schema.mjs";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { publicMigrationSchemaBytes, readPublicMigrationSchema } from "./migration-public-schema-evidence.mjs";

test("the public migration proof binds the exact tested image, complete fixture identity and original CI without exporting schema data", () => {
  const source = {commit: "1".repeat(40), ciRunId: "23", ciEvent: "push", ciAttempt: 1};
  const imageDigest = artifactHash("baseline image");
  const image = "ghcr.io/princessdardan/lash-her-platform-frontend-migration@" + imageDigest;
  const artifact = {sqlArtifactSha256: "2".repeat(64), contractManifestSha256: artifactHash("contract"),
    phase2ContractManifestSha256: artifactHash("p2 contract"), contractPhase: "p2"};
  const summary = {...artifact, status: "FRONTEND_MIGRATION_OWNED_POSTGRES_PASS", postgresMajor: 18,
    providerTouched: false, sourceCommit: source.commit, packagedCliVerified: true, migrationImageDigest: imageDigest,
    schemaBaselineSha256: "3".repeat(64), schemaBaseline: {discard: "fixture marker"}, privateEvidence: {discard: "private marker"},
    checks: ["fresh-apply", "already-current", "data-bearing-upgrade", "lock-contention", "pending-chain-refusal",
      "lineage-refusal", "schema-refusal", "runtime-privilege-refusal", "tls-certificate-refusal",
      "exact-artifact-production-promotion", "additional-test-check"]};
  const imageInputsSha256 = artifactHash("image inputs"), fixtureInputsSha256 = artifactHash("fixture inputs");
  const observed = {migrationImageDigest:imageDigest,fixtureImageDigest:artifactHash("fixture image"),
    installedDependenciesSha256:artifactHash("installed dependencies"),sourceProjection:"tracked-source-without-css-v1"};
  const evidence = publicMigrationSchemaBytes({source,image,imageInputsSha256,fixtureInputsSha256,observed,artifact,summary});
  assert.doesNotMatch(evidence.toString(), /fixture marker|private marker|additional-test-check/u);
  const expected = {sourceCommit: source.commit,ciRunId: source.ciRunId,image,imageInputsSha256,fixtureInputsSha256};
  const checked = readPublicMigrationSchema(evidence, expected);
  assert.equal(checked.receipt.schemaBaselineSha256, summary.schemaBaselineSha256);
  assert.equal(checked.digest, artifactHash(evidence));
  assert.throws(() => readPublicMigrationSchema(evidence, {...expected, fixtureInputsSha256: artifactHash("different inputs")}));
  assert.throws(() => readPublicMigrationSchema(evidence, {...expected, ciRunId: "45"}));
  assert.throws(() => readPublicMigrationSchema(Buffer.from(JSON.stringify({...checked.receipt, injected: true}) + "\n"), expected));
  assert.throws(() => publicMigrationSchemaBytes({source,image,imageInputsSha256,fixtureInputsSha256,observed,artifact,
    summary: {...summary, migrationImageDigest: artifactHash("foreign migration index")}}));
  assert.throws(() => publicMigrationSchemaBytes({source,image,imageInputsSha256,fixtureInputsSha256,observed,artifact,
    summary: {...summary, checks: summary.checks.filter(name => name !== "schema-refusal")}}));
});

test("the schema archive must belong to the exact tested owner run", () => {
  const source = {commit: "1".repeat(40), ciRunId: "23"};
  const archive = {id: 27, name: "frontend-migration-public-schema", digest: artifactHash("archive"), size_in_bytes: 690,
    expired: false, workflow_run: {id: 23, head_sha: source.commit, head_branch: "main",
      repository_id: 1114139712, head_repository_id: 1114139712}};
  const listing = {total_count: 1, artifacts: [archive]};
  assert.equal(selectPublicMigrationSchemaArchive(source, listing), archive);
  assert.equal(selectPublicMigrationSchemaArchive(source, {total_count: 0, artifacts: []}), null);
  assert.equal(selectPublicMigrationSchemaArchive(source, {total_count: 1, artifacts: [{...archive, expired: true}]}), null);
  for (const changes of [
    {digest: null}, {size_in_bytes: 131_073}, {workflow_run: {...archive.workflow_run, id: 24}},
    {workflow_run: {...archive.workflow_run, head_repository_id: 123}}, {name: "different-artifact"},
  ]) {
    assert.throws(() => selectPublicMigrationSchemaArchive(source, {...listing, artifacts:[{...archive, ...changes}]}));
  }
  assert.throws(() => selectPublicMigrationSchemaArchive(source, {total_count: 2, artifacts: [archive, archive]}));
});

test("the production ZIP reader rejects tampering, unexpected paths, duplicate entries and overwrite", t => {
  const root = mkdtempSync(join(tmpdir(), "public-migration-schema-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const script = fileURLToPath(new URL("./unpack-public-migration-schema.py", import.meta.url));
  const receipt = "frontend-migration-public-schema.json";
  function make(name, entries) {
    const path = join(root, name + ".zip");
    execFileSync("python3", ["-B", "-c",
      'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1], "w"); [z.writestr(name, b"{}\\n") for name in sys.argv[2:]]; z.close()',
      path, ...entries], {stdio: "ignore", timeout: 5_000});
    return path;
  }
  function read(path, output, digest = artifactHash(readFileSync(path))) {
    return spawnSync("python3", ["-B", script, path, digest, output], {timeout: 5_000, encoding: "utf8"});
  }
  const output = join(root, "receipt.json");
  const valid = make("valid", [receipt]);
  assert.equal(read(valid, output).status, 0);
  assert.equal(readFileSync(output, "utf8"), "{}\n");
  assert.equal(read(valid, output).status, 1);
  assert.equal(read(valid, join(root, "mismatch.json"), artifactHash("wrong")).status, 1);
  for (const [name, entries] of [["unexpected", ["../" + receipt]], ["duplicates", [receipt, receipt]]]) {
    assert.equal(read(make(name, entries), join(root, name + ".json")).status, 1);
  }
});
