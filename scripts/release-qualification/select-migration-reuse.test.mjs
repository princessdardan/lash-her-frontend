import assert from "node:assert/strict";
import { test } from "node:test";
import { ARTIFACT_COMPONENTS,artifactHash,artifactRepository } from "../../ops/platform/artifact-build-inputs.mjs";
import { frontendProducerWorkflow } from "./automatic-private-release.mjs";
import { selectMigrationReuse } from "./select-migration-reuse.mjs";

test("publisher repeats the exact migration selection from successful CI and refuses substitution", async () => {
  const image = artifactRepository(ARTIFACT_COMPONENTS.find(item=>item.key==="frontendMigration"));
  const original = frontendProducerWorkflow("a".repeat(40),"123","workflow_run");
  const revision = "b".repeat(40);
  const indexMedia = "application/vnd.oci.image.index.v1+json";
  const manifestMedia = "application/vnd.oci.image.manifest.v1+json";
  const bundleType = "application/vnd.dev.sigstore.bundle.v0.3+json";
  const json = value=>Buffer.from(JSON.stringify(value));
  const descriptor = (bytes,mediaType)=>({mediaType,digest:artifactHash(bytes),size:bytes.length});
  const index = json({schemaVersion:2,mediaType:indexMedia,manifests:[]});
  const digest = artifactHash(index);
  const bundle = json({mediaType:bundleType});
  const attestation = json({schemaVersion:2,mediaType:manifestMedia,artifactType:bundleType,
    subject:descriptor(index,indexMedia),layers:[descriptor(bundle,bundleType)]});
  const fallback = json({schemaVersion:2,mediaType:indexMedia,
    manifests:[{...descriptor(attestation,manifestMedia),artifactType:bundleType}]});
  const tag = image+":frontend-ci-123-1-"+original.commit;
  const fixtures = new Map([[tag,index],[image+"@"+digest,index],[image+":"+digest.replace(":","-"),fallback],
    [image+"@"+artifactHash(attestation),attestation],[image+"@"+artifactHash(bundle),bundle]]);
  const plan = {original,image:image+"@"+digest,inputsSha256:artifactHash("inputs"),schemaReceiptSha256:artifactHash("schema"),
    currentFixtureInputsSha256:artifactHash("current"),originalFixtureInputsSha256:artifactHash("original")};
  let verified = 0;
  const input = {api:()=>{throw new Error("Unexpected attempt to choose a different origin");},sourceRoot:"/fixture",
    revision,expected:plan,fetch:(_type,reference)=>fixtures.get(reference),
    verify:async options=>{verified++;assert.equal(options.revisions.frontend,revision);
      assert.deepEqual(options.original,original);assert.deepEqual(options.bundle,bundle);return plan;}};
  assert.deepEqual(await selectMigrationReuse(input),plan);
  assert.equal(verified,1);
  await assert.rejects(selectMigrationReuse({...input,expected:{...plan,schemaReceiptSha256:artifactHash("other proof")}}));
  fixtures.set(image+"@"+digest,json({tampered:true}));
  await assert.rejects(selectMigrationReuse(input));
});
