import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ARTIFACT_COMPONENTS, artifactHash, artifactRepository, isArtifactDigest } from "../../ops/platform/artifact-build-inputs.mjs";
import { SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES, SOURCE_REPOSITORY_IDS, isRevision } from "../../ops/platform/source-policy.mjs";
import { verifyAutomaticFrontendPublisher } from "./automatic-frontend-publisher.mjs";
import { frontendProducerWorkflow } from "./automatic-private-release.mjs";
import { fetchPublicRegistry, readPublicFrontendBundles } from "./collect-frontend-release-evidence.mjs";
import { migrationImageInputFingerprint } from "./migration-image-inputs.mjs";
import { migrationImageSelectionBytes } from "./migration-image-selection.mjs";
import { privateQualificationSourceApi, readCanonicalMain, requireReleaseOwner, requireReleaseRepository, verifyReviewedMerge } from "./release-source-authority.mjs";
import { verifyMigrationOrigin } from "./verify-migration-image-source.mjs";

const component = ARTIFACT_COMPONENTS.find(value => value.key === "frontendMigration");
const repository = SOURCE_REPOSITORIES.frontend;
const base = "/repos/" + repository;
const imageRepository = artifactRepository(component);

async function readOrigin({ api, sourceRoot, revision, original, fetch, trust, verify }) {
  assert.deepEqual(original, frontendProducerWorkflow(original.commit,String(original.runId),"workflow_run"));
  const tag = imageRepository + ":frontend-ci-" + original.runId + "-1-" + original.commit;
  const index = fetch("manifest", tag, 262_144);
  const digest = artifactHash(index);
  assert.deepEqual(fetch("manifest", imageRepository + "@" + digest, 262_144), index);
  const matches = [];
  for (const bundle of readPublicFrontendBundles({ component, index, fetch })) {
    try {
      const result = await verify({ api, sourceRoot, revisions: {frontend: revision}, original, index, bundle, trust,
        fetchManifest: key => fetch("manifest", imageRepository + (isArtifactDigest(key) ? "@" : ":") + key, 262_144),
        fetchBlob: key => fetch("blob", imageRepository + "@" + key, 16_000_000) });
      matches.push(result);
    } catch { /* Unrelated evidence is never sufficient to select the image. */ }
  }
  assert.equal(matches.length, 1);
  assert.deepEqual(fetch("manifest", tag, 262_144), index);
  return matches[0];
}

export async function selectMigrationReuse({ api, sourceRoot, revision, fetch, trust, verify = verifyMigrationOrigin, expected }) {
  const request = { api, sourceRoot, revision, fetch, trust, verify };
  if (expected) {
    const selection = await readOrigin({ ...request, original: expected.original });
    assert.deepEqual(selection, expected);
    return selection;
  }
  const history = await api(base + "/actions/workflows/frontend-release-images.yml/runs?event=workflow_run&branch=main&status=success&per_page=4");
  assert.ok(Array.isArray(history.workflow_runs) && history.workflow_runs.length <= 4);
  const currentInputs = migrationImageInputFingerprint(sourceRoot, component.key, {frontend: revision});
  for (const run of history.workflow_runs) {
    if (run.head_sha === revision) continue;
    try {
      const original = frontendProducerWorkflow(run.head_sha, String(run.id), "workflow_run");
      if (migrationImageInputFingerprint(sourceRoot, component.key, {frontend: original.commit}) !== currentInputs) continue;
      return await readOrigin({ ...request, original });
    } catch { /* An unavailable origin is a cold build in CI. */ }
  }
  return null;
}

async function verifyActiveOwnerPush(api, env) {
  assert.ok(env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/main" && env.GITHUB_RUN_ATTEMPT === "1" &&
    env.GITHUB_REPOSITORY === repository && env.GITHUB_REPOSITORY_ID === SOURCE_REPOSITORY_IDS.frontend &&
    env.GITHUB_REPOSITORY_OWNER_ID === SOURCE_OPERATOR_ID && env.GITHUB_ACTOR_ID === SOURCE_OPERATOR_ID &&
    env.GITHUB_TRIGGERING_ACTOR === "princessdardan" && isRevision(env.GITHUB_SHA));
  const [head, run, registration] = await Promise.all([readCanonicalMain(api, "frontend"),
    api(base + "/actions/runs/" + env.GITHUB_RUN_ID), api(base + "/actions/workflows/ci.yml")]);
  assert.ok(head.protected === true && head.commit.sha === env.GITHUB_SHA && String(run.id) === env.GITHUB_RUN_ID &&
    run.path === ".github/workflows/ci.yml" && registration.path === run.path && registration.state === "active" &&
    registration.id === run.workflow_id && run.status === "in_progress" && run.conclusion === null && run.run_attempt === 1 &&
    run.head_sha === env.GITHUB_SHA && run.head_branch === "main" && run.event === "push");
  for (const actor of [run.actor, run.triggering_actor]) requireReleaseOwner(actor);
  for (const repo of [run.repository, run.head_repository]) requireReleaseRepository(repo, "frontend");
  await verifyReviewedMerge({api, service:"frontend", commit:env.GITHUB_SHA, workflowId:String(registration.id), run});
}

async function main() {
  const [mode, temporary] = process.argv.slice(2);
  assert.ok(["ci", "publish"].includes(mode) && temporary === process.env.RUNNER_TEMP);
  const env = process.env;
  const fetchSource = (url, options) => {
    // GITHUB_TOKEN is public repo scoped. CI can use the public API if this
    // read-only job's token has no Actions or PR endpoint permission.
    if (mode === "publish") return fetch(url, options);
    const { authorization, ...publicHeaders } = options.headers;
    return fetch(url, {...options, headers:publicHeaders});
  };
  const api = privateQualificationSourceApi(env.GH_TOKEN || "anonymous", fetchSource);
  const current = mode === "publish" ? await verifyAutomaticFrontendPublisher({api,environment:env,
    payload:JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,"utf8"))}) : null;
  if (mode === "ci") await verifyActiveOwnerPush(api, env);
  const revision = current?.commit ?? env.GITHUB_SHA;
  const checkpoint = join(temporary, "frontend-migration-reuse.json");
  const expected = mode === "publish" ? JSON.parse(readFileSync(checkpoint)) : null;
  if (mode === "publish") assert.ok(expected?.original && isArtifactDigest(expected.schemaReceiptSha256));
  const directory = mkdtempSync(join(temporary, "frontend-migration-origin-"));
  try {
    const root = execFileSync("gh", ["attestation","trusted-root","--hostname","github.com"], {
      timeout:20_000,maxBuffer:2_000_000,stdio:["ignore","pipe","ignore"],
      env:{PATH:env.PATH,HOME:directory,GH_CONFIG_DIR:directory,GH_TOKEN:env.GH_TOKEN,GH_NO_UPDATE_NOTIFIER:"1"},
    });
    const fetch = (type, reference, maximum) => fetchPublicRegistry(type,reference,directory,maximum);
    const result = await selectMigrationReuse({api,sourceRoot:dirname(env.GITHUB_WORKSPACE),revision,fetch,
      trust:{public:{bytes:root,sha256:artifactHash(root)}},expected});
    if (!result) return;
    const digest = result.image.split("@")[1];
    if (mode === "publish") {
      await verifyAutomaticFrontendPublisher({api,environment:env,payload:JSON.parse(readFileSync(env.GITHUB_EVENT_PATH,"utf8"))});
      const workflow = frontendProducerWorkflow(env.GITHUB_SHA,env.GITHUB_RUN_ID,"workflow_run",revision);
      const selection = migrationImageSelectionBytes({current:workflow,...result});
      appendFileSync(env.GITHUB_OUTPUT, `digest=${digest}\nsource=${result.original.commit}\nselection_sha256=${artifactHash(selection)}\n`);
    } else {
      const head = await readCanonicalMain(api, "frontend");
      assert.ok(head.protected && head.commit.sha === revision);
      writeFileSync(checkpoint,JSON.stringify(result)+"\n",{flag:"wx",mode:0o600});
      appendFileSync(env.GITHUB_OUTPUT, `digest=${digest}\nsource=${result.original.commit}\n`);
    }
  } finally { rmSync(directory,{force:true,recursive:true}); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(); }
  catch {
    console.error("Verified frontend migration reuse unavailable");
    if (process.argv[2] === "publish") process.exitCode=1;
  }
}
