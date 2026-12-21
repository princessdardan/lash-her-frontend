import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactHash } from "../../ops/platform/artifact-build-inputs.mjs";
import { PRIVATE_FRONTEND_WORKFLOW, SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";
import { migrationImageSelectionBytes } from "./migration-image-selection.mjs";

test("migration-image selection binds current source, original producer and exact digest without making a new build claim", () => {
  const original = {repository: SOURCE_REPOSITORIES.frontend, path: PRIVATE_FRONTEND_WORKFLOW, ref: "refs/heads/main",
    commit: "1".repeat(40), runId: "231", attempt: "1", event: "workflow_run"};
  const current = {...original, commit: "2".repeat(40), sourceCommit: "3".repeat(40), runId: "232"};
  const proof = {current, original, image: "ghcr.io/princessdardan/lash-her-platform-frontend-migration@" + artifactHash("published image"),
    inputsSha256: artifactHash("reviewed input closure"), schemaReceiptSha256: artifactHash("signed schema proof"),
    currentFixtureInputsSha256: artifactHash("current fixture inputs"), originalFixtureInputsSha256: artifactHash("origin fixture inputs")};
  const selection = migrationImageSelectionBytes(proof);
  const decoded = JSON.parse(selection);
  assert.equal(decoded.selectedSourceCommit, current.sourceCommit);
  assert.equal(decoded.currentPublisher.commit, current.commit);
  assert.equal(decoded.originalSourceCommit, original.commit);
  assert.deepEqual(decoded.originalPublisher, original);
  assert.notEqual(artifactHash(migrationImageSelectionBytes({...proof, inputsSha256: artifactHash("other inputs")})), artifactHash(selection));
  for (const key of ["schemaReceiptSha256", "currentFixtureInputsSha256", "originalFixtureInputsSha256"]) {
    assert.notEqual(artifactHash(migrationImageSelectionBytes({...proof, [key]: artifactHash("changed")})), artifactHash(selection));
    assert.throws(() => migrationImageSelectionBytes({...proof, [key]: undefined}));
  }
  for (const mutate of [
    item => { item.current.runId = item.original.runId; },
    item => { item.original.attempt = "2"; },
    item => { item.current.path = ".github/workflows/ci.yml"; },
    item => { item.current.sourceCommit = item.original.commit; },
    item => { item.image = item.image.replace("frontend-migration", "gateway"); },
  ]) {
    const bad = structuredClone(proof);
    mutate(bad);
    assert.throws(() => migrationImageSelectionBytes(bad));
  }
});
