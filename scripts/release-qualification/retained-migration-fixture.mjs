import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { artifactHash, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { readArtifactEvidence } from "../../ops/platform/artifact-reuse.mjs";
import { SOURCE_REPOSITORIES, isGithubId, isRevision } from "../../ops/platform/source-policy.mjs";
import { verifySealedMigrationFixtureOffline, verifySealedMigrationFixtureReuse } from "./migration-fixture-reuse.mjs";

const registry = "ghcr.io/princessdardan/lash-her-private-course-migration";
const course = SOURCE_REPOSITORIES.course;
const maxArchive = 48 * 1024 * 1024;
export const retainedFixtureDir = "frontend-migration-origin";

function originEvidence(directory, trust) {
  const expectedHash = readArtifactEvidence(join(directory,"candidate-sha256")).toString().trim();
  assert.ok(isArtifactDigest(expectedHash));
  return {
    manifest:{file:join(directory,"release.candidate.json"),bundle:join(directory,"manifest-bundle.json"),expectedHash,trust},
    rehearsal:JSON.parse(readArtifactEvidence(join(directory,"frontend-migration-rehearsal.json"))),
  };
}

export async function verifyRetainedPrivateFixture({directory,trust,...input}) {
  const evidence = originEvidence(directory,trust);
  const result = input.api ? await verifySealedMigrationFixtureReuse({...input,...evidence}) : verifySealedMigrationFixtureOffline({...input,...evidence});
  return {...result,rehearsal:evidence.rehearsal};
}

export function verifyRetainedPrivateFixtureOffline({directory,trust,...input}) {
  const evidence = originEvidence(directory,trust);
  return {...verifySealedMigrationFixtureOffline({...input,...evidence}),rehearsal:evidence.rehearsal};
}

// Only the existing owning Course registry session reads this carrier. The
// runner reports the selected immutable inputs separately from the old result.
export async function restoreReusablePrivateFixture({api, registryRead, evidence, frontend, currentRunId, trust, ...input}) {
  const listing = await api(`/repos/${course}/actions/workflows/private-release-qualification.yml/runs?branch=main&status=success&per_page=4`);
  assert.ok(Array.isArray(listing.workflow_runs) && listing.workflow_runs.length<=4);
  for (const run of listing.workflow_runs) {
    if (!isGithubId(String(run.id)) || String(run.id)===currentRunId || run.run_attempt!==1 || !isRevision(run.head_sha)) continue;
    const tmp = mkdtempSync(join(dirname(evidence),"qualified-migration-fixture-"));
    try {
      const tag = registry + `:qualification-sealed-${run.id}-1-${run.head_sha}`;
      const manifestDigest = registryRead("oras",["resolve",tag],8192).toString().trim();
      assert.ok(isArtifactDigest(manifestDigest));
      const raw = registryRead("oras",["manifest","fetch","--output","-",registry+"@"+manifestDigest],32768);
      assert.equal(artifactHash(raw),manifestDigest);
      const carrier = JSON.parse(raw);
      assert.ok(carrier.schemaVersion===2 && carrier.mediaType==="application/vnd.oci.image.manifest.v1+json" &&
        carrier.artifactType==="application/vnd.lashher.private-qualification.v1" && carrier.layers?.length===1);
      const [layer] = carrier.layers;
      assert.ok(layer.mediaType==="application/gzip" && !layer.urls && layer.annotations?.["org.opencontainers.image.title"]==="evidence.tar.gz" &&
        isArtifactDigest(layer.digest) && Number.isSafeInteger(layer.size) && layer.size>0 && layer.size<=maxArchive);
      const archive = join(tmp,"evidence.tar.gz"), extracted = join(tmp,"restored");
      const blob = registryRead("oras",["blob","fetch","--output","-",registry+"@"+layer.digest],layer.size);
      assert.ok(blob.length===layer.size && artifactHash(blob)===layer.digest);
      writeFileSync(archive,blob,{flag:"wx",mode:0o600});
      execFileSync("python3",["-B",join(frontend,"scripts/release-qualification/private-qualification-custody.py"),archive,extracted],
        {timeout:45_000,stdio:["ignore","ignore","ignore"],env:{PATH:process.env.PATH}});
      const candidateDir = join(extracted,"sealed");
      const previousRehearsal = join(extracted,"evidence","frontend-migration-rehearsal.json");
      copyFileSync(previousRehearsal,join(candidateDir,"frontend-migration-rehearsal.json"));
      const verified = await verifyRetainedPrivateFixture({directory:candidateDir,trust,api,...input});
      assert.equal(verified.fixtureProof.origin.runId,String(run.id));
      const { tuple } = verified.fixtureProof.origin;
      assert.ok(isArtifactDigest(tuple));
      for (const ref of [tag,registry+":qualification-auto-"+tuple.slice(7)]) {
        assert.equal(registryRead("oras",["resolve",ref],8192).toString().trim(),manifestDigest);
      }
      const output = resolve(evidence,retainedFixtureDir), staged = join(tmp,"verified");
      mkdirSync(staged,{mode:0o700});
      for (const file of ["candidate-sha256","release.candidate.json","manifest-bundle.json","frontend-migration-rehearsal.json"]) {
        copyFileSync(join(candidateDir,file),join(staged,file));
      }
      renameSync(staged,output);
      return verified;
    } catch { /* Insufficient prior proof uses a fresh owned fixture. */ }
    finally { rmSync(tmp,{recursive:true,force:true}); }
  }
  return null;
}
