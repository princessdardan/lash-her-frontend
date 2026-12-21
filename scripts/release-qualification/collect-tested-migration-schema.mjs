import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactRepository, ARTIFACT_COMPONENTS, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { frontendMigrationArtifact } from "../../ops/platform/frontend-migration.mjs";
import { isGithubId, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS } from "../../ops/platform/source-policy.mjs";
import { verifyAutomaticFrontendPublisher } from "./automatic-frontend-publisher.mjs";
import { migrationImageInputFingerprint, publicFrontendMigrationFixtureInputs } from "./migration-image-inputs.mjs";
import { readPublicMigrationSchema } from "./migration-public-schema-evidence.mjs";
import { hasTestedMigrationReuse } from "./tested-frontend-image.mjs";
import { privateQualificationSourceApi } from "./release-source-authority.mjs";

const name = "frontend-migration-public-schema";
const repository = SOURCE_REPOSITORIES.frontend;
const repositoryId = Number(SOURCE_REPOSITORY_IDS.frontend);

export function selectPublicMigrationSchemaArchive(source, listing, expectedName = name) {
  assert.ok([name, "frontend-migration-reuse"].includes(expectedName));
  assert.ok(listing.total_count === listing.artifacts?.length && listing.total_count <= 1);
  const archive = listing.artifacts[0];
  if (!archive || archive.expired === true) return null;
  const origin = archive.workflow_run;
  assert.ok(isGithubId(String(archive.id)) && archive.name === expectedName && archive.expired === false &&
    isArtifactDigest(archive.digest) && Number.isSafeInteger(archive.size_in_bytes) &&
    archive.size_in_bytes > 0 && archive.size_in_bytes <= 131_072 && String(origin.id) === source.ciRunId &&
    origin.head_branch === "main" && origin.head_sha === source.commit &&
    origin.repository_id === repositoryId && origin.head_repository_id === repositoryId,
  "Public schema archive must be from the exact reviewed CI invocation");
  return archive;
}

async function main() {
  try {
    const env = process.env;
    const testedDigest = env.TESTED_MIGRATION_DIGEST;
    const reuse = process.argv[2] === "--reuse";
    assert.ok(reuse || isArtifactDigest(testedDigest));
    const api = privateQualificationSourceApi(env.GH_TOKEN);
    const source = await verifyAutomaticFrontendPublisher({api,environment:env,payload:JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,"utf8"))});
    const archiveName = reuse ? "frontend-migration-reuse" : name;
    const archives = await api(`/repos/${repository}/actions/runs/${source.ciRunId}/artifacts?per_page=2&name=${archiveName}`);
    const selected = selectPublicMigrationSchemaArchive(source,archives,archiveName);
    if (reuse) {
      const jobs = await api(`/repos/${repository}/actions/runs/${source.ciRunId}/attempts/1/jobs?per_page=30`);
      assert.equal(jobs.total_count,jobs.jobs.length);
      assert.equal(Boolean(selected),hasTestedMigrationReuse(source,jobs.jobs),
        "The signed CI branch and retained migration selection must agree");
    }
    if (selected) {
      const workspace = process.cwd();
      const owned = mkdtempSync(join(env.RUNNER_TEMP,"frontend-migration-schema-"));
      try {
        const archive = join(owned,"artifact.zip");
        const filename = archiveName + ".json";
        const output = resolve(env.RUNNER_TEMP, filename);
        execFileSync("bash", ["-c", 'umask 077; set -o noclobber; ulimit -f 256; exec gh api "$1" > "$2"',
          "fetch", `repos/${repository}/actions/artifacts/${selected.id}/zip`, archive],
        {timeout:30_000,stdio:["ignore","ignore","ignore"]});
        execFileSync("python3",["-B","scripts/release-qualification/unpack-public-migration-schema.py",archive,selected.digest,output,filename],
          {timeout:10_000,stdio:["ignore","ignore","ignore"]});
        if (reuse) {
          appendFileSync(env.GITHUB_OUTPUT, "present=true\n");
          return;
        }
        const bytes = readFileSync(output);
        const { observed } = JSON.parse(bytes);
        const component = ARTIFACT_COMPONENTS.find(item=>item.key==="frontendMigration");
        const checked = readPublicMigrationSchema(bytes,{sourceCommit:source.commit,ciRunId:source.ciRunId,
          image:artifactRepository(component)+"@"+testedDigest,
          imageInputsSha256:migrationImageInputFingerprint(dirname(workspace),component.key,{frontend:source.commit}),
          fixtureInputsSha256:publicFrontendMigrationFixtureInputs(workspace,source.commit,observed)});
        const artifact = frontendMigrationArtifact(workspace);
        for (const key of ["sqlArtifactSha256","contractManifestSha256","phase2ContractManifestSha256"]) {
          assert.equal(checked.receipt[key],artifact[key]);
        }
        appendFileSync(env.GITHUB_OUTPUT,"digest="+checked.digest+"\n");
      } finally { rmSync(owned,{recursive:true,force:true}); }
    }
  } catch {
    console.error("Public migration fixture receipt refused; it cannot authorize reuse");
    process.exitCode=1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
