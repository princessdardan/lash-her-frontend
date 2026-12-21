import assert from "node:assert/strict";
import { artifactRepository, ARTIFACT_COMPONENTS, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { isGithubId, isRevision, PRIVATE_FRONTEND_WORKFLOW, SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";

const component = ARTIFACT_COMPONENTS.find(item => item.key === "frontendMigration");

function publisherSource(workflow) {
  assert.ok(isRevision(workflow.commit) && isGithubId(workflow.runId));
  const core = { repository: SOURCE_REPOSITORIES.frontend, path: PRIVATE_FRONTEND_WORKFLOW, ref: "refs/heads/main",
    commit: workflow.commit, event: "workflow_run", attempt: "1", runId: workflow.runId };
  const source = workflow.sourceCommit ?? workflow.commit;
  assert.ok(isRevision(source));
  assert.deepEqual(workflow, { ...core, ...(source === workflow.commit ? {} : { sourceCommit: source }) });
  return source;
}

// The selected source and producer stay distinct. This is a signed selection
// subject for an existing index. It is not a build attestation.
export function migrationImageSelectionBytes({ current, original, image, inputsSha256, schemaReceiptSha256,
  currentFixtureInputsSha256, originalFixtureInputsSha256 }) {
  const selected = publisherSource(current), origin = publisherSource(original);
  const name = artifactRepository(component) + "@";
  assert.ok(typeof image === "string" && image.startsWith(name) && isArtifactDigest(image.slice(name.length)));
  assert.ok([inputsSha256, schemaReceiptSha256, currentFixtureInputsSha256, originalFixtureInputsSha256].every(isArtifactDigest));
  assert.ok(selected !== origin && current.runId !== original.runId);
  return Buffer.from(JSON.stringify({version: 1, component: component.key, image, inputsSha256,
    selectedSourceCommit: selected, currentPublisher: current, originalSourceCommit: origin, originalPublisher: original,
    schemaReceiptSha256, currentFixtureInputsSha256, originalFixtureInputsSha256}) + "\n");
}
