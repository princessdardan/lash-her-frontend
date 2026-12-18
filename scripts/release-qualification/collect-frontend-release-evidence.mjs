import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { readPrivateBuildkitEvidence } from "./private-buildkit-evidence.mjs";
import { verifyFrontendImageIndexEvidence } from "./private-image-evidence.mjs";
import { isGithubId, isRevision, PRIVATE_FRONTEND_WORKFLOW, SOURCE_REPOSITORIES } from "../../ops/platform/source-policy.mjs";

function execute(program, args, directory, token) {
  return execFileSync(program, args, { cwd: directory, timeout: 60_000, maxBuffer: 16_000_000, stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, HOME: directory, DOCKER_CONFIG: directory, GH_CONFIG_DIR: directory, GH_PROMPT_DISABLED: "1",
      ...(token ? { GH_TOKEN: token } : {}) } });
}

export function collectFrontendReleaseEvidence({ workflow, evidence, trust, publicAttestationToken }) {
  const repository = SOURCE_REPOSITORIES.frontend;
  assert.deepEqual(workflow, { repository, path: PRIVATE_FRONTEND_WORKFLOW, ref: "refs/heads/main",
    commit: workflow.commit, runId: workflow.runId, attempt: "1" });
  assert.ok(isRevision(workflow.commit) && isGithubId(workflow.runId));
  assert.ok(publicAttestationToken);
  const directory = mkdtempSync(join(tmpdir(), "frontend-release-attestations-"));
  try {
    const records = [];
    for (const component of ARTIFACT_COMPONENTS.filter(item => item.source === "frontend")) {
      const image = artifactRepository(component);
      const tag = `${image}:frontend-ci-${workflow.runId}-1-${workflow.commit}`;
      const fetch = (type, reference) => execute("oras", [type, "fetch", "--output", "-", reference], directory);
      const index = fetch("manifest", tag);
      const digest = artifactHash(index), reference = `${image}@${digest}`;
      assert.deepEqual(fetch("manifest", reference), index);
      const file = join(directory, `${component.local}.index`);
      writeFileSync(file, index, { flag: "wx", mode: 0o600 });
      execute("gh", ["attestation", "download", file, "--repo", repository, "--predicate-type", "https://slsa.dev/provenance/v1", "--limit", "12"],
        directory, publicAttestationToken);
      const downloaded = readArtifactEvidence(join(directory, `${digest}.jsonl`));
      const lines = downloaded.toString("utf8").trim().split("\n");
      assert.ok(lines.length < 12);
      const signed = [];
      for (const line of lines) {
        const bundle = Buffer.from(line + "\n");
        let verification;
        try { verification = verifyFrontendImageIndexEvidence({ component, workflow, index, bundle, digest, trust }); }
        catch { continue; } // The registry subject may have unrelated historical attestations.
        signed.push({ bundle, verification });
      }
      assert.equal(signed.length, 1, "Exactly one verified frontend producer invocation required");
      const buildkit = readPrivateBuildkitEvidence(index, { repository, kind: component.local, commit: workflow.commit },
        digest => fetch("manifest", `${image}@${digest}`), digest => fetch("blob", `${image}@${digest}`));
      assert.deepEqual(fetch("manifest", tag), index);
      records.push({ component, reference, files: { index, "buildkit-manifest": buildkit.manifest,
        "buildkit-provenance": buildkit.provenance, sbom: buildkit.sbom, ...signed[0] } });
    }
    for (const { component, files } of records) {
      for (const [kind, bytes] of Object.entries(files)) {
        writeFileSync(join(evidence, `${component.local}-${kind}.json`), bytes,
          { flag: "wx", mode: 0o600 });
      }
    }
    return Object.fromEntries(records.map(({ component, reference }) => [component.key, reference]));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
