import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { cpSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildPrivateVercel, publishPrivateVercel } from "./private-staging-vercel.mjs";
import { exchangePrivateVercelToken, exchangeVercelToken } from "../../ops/platform/ephemeral-staging/vercel-oidc.mjs";
import { runtimeNames, buildNames } from "../../ops/platform/ephemeral-staging/vercel-system-names.mjs";
import { assertAnonymousDenied, deployStagedPrebuilt } from "../../ops/platform/ephemeral-staging/vercel.mjs";
import { buildStagingFrontend, frontendProfile, stagingProjectLink } from "../../ops/platform/ephemeral-staging/frontend-build.mjs";
import { deployVerifiedEc2Prebuilt, materializePrivateEc2Build, prebuiltEc2Digest, prepareEc2VercelSource, stageIdentity } from "./private-ec2-vercel.mjs";

const settings={vercelTarget:"dedicated-synthetic",vercelTeamId:"team_2Hrn5eMZyZxfAWdmYvyKi9t3",
  vercelProjectId:"prj_g0158c5rJJcTIkzxLefwE4oXBp6z",vercelTeamSlug:"dardan-demiris-projects",
  vercelProjectSlug:"lash-her-ephemeral-synthetic",vercelFunctionRegion:"iad1"};
const sha=bytes=>"sha256:"+createHash("sha256").update(bytes).digest("hex");

const version = bin => ({ stdout: bin === "node" ? "v24.18.0" : "66.2.0" });
const empty = { count: 0, next: null, prev: null };
const trace = "node_modules/pkg/index.js";
const config = ".vercel/output/functions/api.func/.vc-config.json";
const rustFlag = "USE_RUST_LAYER_LATEST";
const regionFlag = "VERCEL_ENABLE_FUNCTION_REGION_RESOLUTION";
const ociFlag = "VERCEL_CONTAINER_OCI_LAYOUT";
const withoutRustAndRegion = buildNames.filter(name => name !== rustFlag && name !== regionFlag);
const withOciLayout = [...buildNames.filter(name => name !== regionFlag), ociFlag];

async function fixture(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"p5-ec2-vercel-test-")));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const openssl=(parts)=>execFileSync("openssl",parts,{cwd:root,stdio:"ignore",timeout:10_000});
  openssl(["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=p1-123-1","-keyout","ca.key","-out","ca.pem"]);
  openssl(["req","-newkey","rsa:2048","-nodes","-subj","/CN=" + "a".repeat(32),"-keyout","client.key","-out","client.csr"]);
  writeFileSync(join(root, "client.ext"), "extendedKeyUsage=critical,clientAuth\n");
  openssl(["x509","-extfile","client.ext","-req","-days","1","-in","client.csr","-CA","ca.pem","-CAkey","ca.key","-CAcreateserial","-out","client.pem"]);
  const ca=readFileSync(join(root,"ca.pem"),"utf8"),clientCert=readFileSync(join(root,"client.pem"),"utf8");
  const expiresAt=new Date(new X509Certificate(clientCert).validTo).toISOString();
  const releaseId="p1-123-1",launchNonce="a".repeat(32),frontendCommit="b".repeat(40);
  const candidateBytes=Buffer.from(JSON.stringify({version:4,releaseId,sources:{frontend:{commit:frontendCommit}}}));
  const candidateSha256=sha(candidateBytes).slice(7),gatewayIp="192.0.2.1",slug="fixture-00000000-0000-4000-8000-000000000001";
  const host={gatewayIp,stackId:"fixture-stack",instanceId:"fixture-instance"};
  const hostResult={state:"owned-private-ec2-host-verified",liveProductionAuthorized:false,host,
    plan:{releaseId,launchNonce,candidateSha256,expiresAt},clientKeyFile:join(root,"client.key"),
    hosted:{gatewayIp,launchNonce,expiresAt,slug,ca,clientCert,privateRollback:{state:"private-ec2-forward-historical-restore-passed"},
      acceptance:{courseId:"00000000-0000-4000-8000-000000000001",userId:"00000000-0000-4000-8000-000000000002"}},
    acceptanceSigning:{learner:"d".repeat(64),member:"e".repeat(64)}};
  const compiler = join(root, "build"), directory = join(root, "upload"), receiptFile = join(root, "receipt");
  const identity = stageIdentity(hostResult, candidateBytes);
  const cli = "/isolated/vercel";
  for (const path of [".vercel/output/functions/api.func", ".next/server", "src/lib/env", "node_modules/pkg"]) {
    mkdirSync(join(compiler, path), { recursive: true });
  }
  const json = (path, data) => writeFileSync(join(compiler, path), JSON.stringify(data));
  json(".vercel/output/config.json", { version: 3 });
  json(".vercel/project.json", stagingProjectLink(settings));
  json(".next/server/app-paths-manifest.json", { "/courses/[slug]/page": "", "/api/internal/ephemeral-staging/route": "",
    "/api/internal/ephemeral-staging/probe/route": "" });
  json("src/lib/env/ephemeral-frontend.json", frontendProfile(identity, settings));
  json(config, { filePathMap: { "pkg/index.js": trace, "duplicate.js": trace } });
  writeFileSync(join(compiler, trace), "fixture");
  writeFileSync(join(compiler, "node_modules/pkg/unused.js"), "unused");
  await buildStagingFrontend({ directory: compiler, settings, cli, execute: async (bin, args, { env }) => {
    assert.equal(env.VERCEL_PROJECT_ID, settings.vercelProjectId);
    for (const name of ["VERCEL_TOKEN", "EPHEMERAL_TLS_CLIENT_KEY", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) assert.equal(env[name], undefined);
    if (args[0] === "--version") return version(bin);
    assert.deepEqual(args, ["build", "--prod"]);
    return {};
  } });
  const { receiptSha256 } = materializePrivateEc2Build({ compiler, upload: directory, identity, settings, receiptFile });
  const buildReceipt = readFileSync(receiptFile);
  assert.equal(receiptSha256, sha(buildReceipt));
  return { root, compiler, hostResult, candidateBytes, directory, settings, cli, identity, buildReceipt,
    acceptanceKey: "f".repeat(64), acceptanceSigning: hostResult.acceptanceSigning,
    clientKey: readFileSync(hostResult.clientKeyFile).toString("base64"), expectedBuildReceiptSha256: receiptSha256,
    verifyCurrent:async()=>({candidateSha256:sha(candidateBytes),stackId:host.stackId,instanceId:host.instanceId,launchNonce})};
}

test("EC2 prebuilt upload requires the reviewed CLI and passes launch secrets only in the scoped deploy environment", async t => {
  const options = await fixture(t);
  const { root, hostResult, identity } = options;
  await assert.rejects(deployVerifiedEc2Prebuilt({...options,execute:async (bin,args)=>{
    if (bin === 'node') return version(bin);
    assert.deepEqual(args,["--version"]);
    return {stdout:"50.39.0\n"};
  }}),/Reviewed protected deployment CLI version required/u);
  await assert.rejects(deployVerifiedEc2Prebuilt({...options,expectedBuildReceiptSha256:"sha256:"+"0".repeat(64),
    execute:async()=>assert.fail("Bad build receipt reached the CLI")}));
  const uploads=[];
  await assert.rejects(deployVerifiedEc2Prebuilt({...options,execute:async (bin,args,{env})=>{
    if(args[0]==="--version") return version(bin);
    if(args[0]==="api") {
      assert.equal(env.EPHEMERAL_TLS_CLIENT_KEY,undefined);
      const path=args[1].split("?")[0];
      const data=path==="/v4/aliases"?{aliases:[],pagination:empty}:path==="/v6/deployments"?{deployments:[],pagination:empty}:path==="/v1/env"?{data:[],pagination:{count:0,next:null,prev:null}}:
        path.endsWith("/env")?{envs:[],hiddenProductionEnvCount:0}:
        {id:settings.vercelProjectId,accountId:settings.vercelTeamId,name:settings.vercelProjectSlug,
          autoAssignCustomDomains:false,autoExposeSystemEnvs:true,oidcTokenConfig:{enabled:true,issuerMode:"team"},
          targets:{production:{id:"dpl_prior"}},ssoProtection:{deploymentType:"all"}};
      return {stdout:JSON.stringify(data)};
    }
    uploads.push({args,env});
    throw new Error("Simulated ambiguous provider response");
  }}),/requires reconciliation before retry/u);
  assert.equal(uploads.length,1);
  const [{args,env}]=uploads;
  assert.equal(args[0],"deploy");
  assert.ok(["--prebuilt","--skip-domain","--prod"].every(flag=>args.includes(flag)));
  assert.ok(!args.includes("--project"));
  assert.equal(env.VERCEL_PROJECT_ID,settings.vercelProjectId);
  assert.equal(args[args.indexOf("--regions")+1],"iad1");
  assert.deepEqual(args.filter((_,i)=>args[i-1]==="--env"),
    ["EPHEMERAL_TLS_CLIENT_KEY","EPHEMERAL_ACCEPTANCE_KEY","EPHEMERAL_ACCEPTANCE_SIGNING"]);
  assert.ok(Buffer.from(env.EPHEMERAL_TLS_CLIENT_KEY,"base64").equals(readFileSync(hostResult.clientKeyFile)));
  assert.ok(!args.some(value=>value.includes("PRIVATE KEY") || value.includes(env.EPHEMERAL_ACCEPTANCE_KEY)));
  assert.ok(readFileSync(join(root, "vercel-intent-" + identity.releaseId + "-" + identity.launchNonce + ".json")).length>0);
});

test("the EC2 compiler source archive omits only the root environment example", async t => {
  const { root, identity } = await fixture(t);
  const checkout = join(root, "checkout");
  mkdirSync(join(checkout, "src/lib/env"), { recursive: true });
  mkdirSync(join(checkout, "ops/platform/ephemeral-staging"), { recursive: true });
  writeFileSync(join(checkout, "ops/platform/ephemeral-staging/next-proxy.ts"), "export {};\n");
  writeFileSync(join(checkout, "src/lib/env/.env.local.example"), "nested example\n");
  writeFileSync(join(checkout, ".env.local.example"), "developer example\n");
  writeFileSync(join(checkout, ".env.local"), "unexpected environment file\n");
  const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args], { env, encoding: "utf8" });
  git("init", "--quiet");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "Reviewed source");
  const frontendCommit = git("rev-parse", "HEAD").trim();
  const source = join(root, "compiler-source");
  const archive = join(root, "compiler-source.tar");
  prepareEc2VercelSource({ identity: { ...identity, frontendCommit }, settings, checkout, source, archive });

  assert.equal(existsSync(join(source, ".env.local.example")), false);
  assert.equal(readFileSync(join(checkout, ".env.local.example"), "utf8"), "developer example\n");
  assert.equal(readFileSync(join(source, "src/lib/env/.env.local.example"), "utf8"), "nested example\n");
  assert.equal(readFileSync(join(source, ".env.local"), "utf8"), "unexpected environment file\n");
  assert.equal(git("rev-parse", "HEAD").trim(), frontendCommit);
});

test("only function trace dependencies are copied, with digest and path confinement", async t => {
  const options = await fixture(t);
  const { compiler, directory, buildReceipt } = options;
  assert.equal(readFileSync(join(directory, trace), "utf8"), "fixture");
  assert.equal(existsSync(join(directory, "node_modules/pkg/unused.js")), false);
  assert.equal(prebuiltEc2Digest(directory, settings), JSON.parse(buildReceipt).outputSha256);
  writeFileSync(join(directory, trace), "tampered");
  assert.notEqual(prebuiltEc2Digest(directory, settings), JSON.parse(buildReceipt).outputSha256);
  await assert.rejects(deployStagedPrebuilt({ ...options, ...provider(options).options }), /Build receipt/u);
  writeFileSync(join(directory, "extra"), "unexpected");
  assert.throws(() => prebuiltEc2Digest(directory, settings), /Unexpected upload/u);
  const inspect = () => prebuiltEc2Digest(compiler, settings, { compiler: true });
  for (const filePathMap of [[], null, {}, { file: 123 }, { "../escape": trace }, ...[
    "../client.key", "/tmp/file", "a\\b", ".git/config", ".env.local", ".env.local.example", "a/../b", ".vercel/project.json",
    "missing", "node_modules/pkg", "C:/Users/user",
  ].map(path => ({ file: path }))]) {
    writeFileSync(join(compiler, config), JSON.stringify({ filePathMap }));
    assert.throws(inspect);
  }
  symlinkSync(join(compiler, "node_modules"), join(compiler, "linked"));
  writeFileSync(join(compiler, config), JSON.stringify({ filePathMap: { file: "linked/pkg/index.js" } }));
  assert.throws(inspect, /symlink/u);
});

test("caller-supplied prebuild environment and deploy configuration fail before provider access", async t => {
  const options = await fixture(t);
  const { compiler, directory } = options;
  const { options: mocks, state } = provider(options);
  const functionConfig = join(directory, config);
  const originalFunction = readFileSync(functionConfig, "utf8");
  const cliConfig = join(directory, ".vercel/project.json");
  const originalLink = readFileSync(cliConfig, "utf8");
  const outputConfig = join(directory, ".vercel/output/config.json");
  const originalOutput = readFileSync(outputConfig, "utf8");
  for (const environment of [{ [ociFlag]: "fixture" }, [], null]) {
    writeFileSync(functionConfig, JSON.stringify({ ...JSON.parse(originalFunction), environment }));
    await assert.rejects(deployStagedPrebuilt({ ...options, ...mocks }), /Unexpected prebuilt function environment/u);
  }
  writeFileSync(functionConfig, originalFunction);
  const linkWithoutSettings = JSON.parse(originalLink);
  delete linkWithoutSettings.settings;
  writeFileSync(cliConfig, JSON.stringify(linkWithoutSettings));
  await assert.rejects(deployStagedPrebuilt({ ...options, ...mocks }), /Unexpected upload project configuration/u);
  writeFileSync(cliConfig, JSON.stringify({ ...JSON.parse(originalLink), settings: { build: { env: { [ociFlag]: "fixture" } } } }));
  await assert.rejects(deployStagedPrebuilt({ ...options, ...mocks }), /Unexpected upload project configuration/u);
  writeFileSync(cliConfig, originalLink);
  writeFileSync(outputConfig, JSON.stringify({ ...JSON.parse(originalOutput), build: { env: { [ociFlag]: "fixture" } } }));
  await assert.rejects(deployStagedPrebuilt({ ...options, ...mocks }), /Unexpected prebuilt deployment environment/u);
  writeFileSync(outputConfig, originalOutput);
  const rootOverride = "vercel.ts";
  writeFileSync(join(compiler, rootOverride), "fixture");
  writeFileSync(join(compiler, config), JSON.stringify({ filePathMap: { "fixture.js": rootOverride } }));
  assert.throws(() => prebuiltEc2Digest(compiler, settings, { compiler: true }), /Deployment configuration cannot be a function trace/u);
  await assert.rejects(buildStagingFrontend({ ...options, directory: compiler,
    execute: async () => assert.fail("Root configuration reached the compiler CLI") }), /Unexpected root staging configuration/u);
  assert.equal(state.checks, 0);
  assert.equal(state.uploads, 0);
  assert.equal(state.reads, 0);
});

function provider({ identity }) {
  const state = { uploads: 0, records: new Map(), reads: 0, checks: 0 };
  const deployment = { id: "dpl_123", url: "fixture.vercel.app", projectId: settings.vercelProjectId,
    ownerId: settings.vercelTeamId, name: settings.vercelProjectSlug, target: "production", readyState: "READY",
    readySubstate: "STAGED", source: "cli", public: false, regions: ["iad1"], alias: [], aliasAssigned: true,
    oidcTokenClaims: { owner_id: settings.vercelTeamId, owner: settings.vercelTeamSlug, project_id: settings.vercelProjectId,
      project: settings.vercelProjectSlug, deployment_id: "dpl_123", environment: "production",
      iss: "https://oidc.vercel.com/dardan-demiris-projects", aud: "https://vercel.com/dardan-demiris-projects",
      sub: "owner:dardan-demiris-projects:project:lash-her-ephemeral-synthetic:environment:production" },
    build: { env: [...buildNames].reverse() },
    env: ["EPHEMERAL_TLS_CLIENT_KEY", "EPHEMERAL_ACCEPTANCE_KEY", "EPHEMERAL_ACCEPTANCE_SIGNING", ...runtimeNames] };
  const intentStore = {
    async read(key) {
      assert.equal(key, "vercel-intent/" + identity.releaseId + "/" + identity.launchNonce + ".json");
      return structuredClone(state.records.get(key) ?? null);
    },
    async create(key, record) {
      assert.ok(JSON.stringify(record).length <= 4096);
      if (state.records.has(key)) return false;
      state.records.set(key, structuredClone(record));
      return true;
    },
  };
  const options = {
    intentStore, accessToken: async () => "fixture-token", fresh: async () => { state.checks++; }, bypass: "fixture-bypass",
    async execute(bin, args, { env }) {
      if (args[0] === "--version") return version(bin);
      assert.equal(args[0], "deploy");
      state.uploads++;
      state.args = args;
      state.env = env;
      deployment.createdAt = Date.now();
      deployment.meta = Object.fromEntries(args.filter((_, i) => args[i - 1] === "--meta").map(s => s.split("=")));
      state.matches = [{ uid: deployment.id, url: deployment.url, createdAt: deployment.createdAt,
        ownerId: deployment.ownerId, projectId: deployment.projectId, meta: deployment.meta }];
      if (state.interrupted) throw new Error("simulated interruption");
      return { stdout: state.reported ?? "https://" + deployment.url };
    },
    async fetch(input, init) {
      const url = new URL(input);
      const fault = state.fault;
      if (url.hostname === "api.vercel.com") {
        assert.equal(init.headers.authorization, "Bearer fixture-token");
        assert.equal(url.searchParams.get("teamId"), settings.vercelTeamId);
        const path = url.pathname;
        if (path === "/v1/env") return Response.json(fault === "shared-injection"
          ? { data: [{ key: ociFlag }], pagination: { ...empty, count: 1 } } : { data: [], pagination: empty });
        if (path.endsWith("/env")) return Response.json(fault === "project-injection"
          ? { envs: [{ key: ociFlag }], hiddenProductionEnvCount: 0 } : { envs: [], hiddenProductionEnvCount: 0 });
        if (path.startsWith("/v9/projects/")) return Response.json({ id: settings.vercelProjectId,
          name: settings.vercelProjectSlug, accountId: settings.vercelTeamId, autoAssignCustomDomains: false,
          autoExposeSystemEnvs: true, oidcTokenConfig: { enabled: true, issuerMode: "team" }, ssoProtection: { deploymentType: "all" },
          targets: fault === "missing-target" ? undefined : fault === "malformed-target" ? { production: null } :
            fault === "target" ? { production: { id: deployment.id } } : fault === "other-target" ? { production: { id: "dpl_prior" } } : {} });
        if (path === "/v6/deployments") {
          assert.equal(url.searchParams.get("projectId"), settings.vercelProjectId);
          assert.equal(url.searchParams.has("meta-ephemeralLaunch"), false);
          assert.equal(url.searchParams.get("limit"), "100");
          const prior = { uid: "dpl_old", url: "old.vercel.app", createdAt: 123, projectId: settings.vercelProjectId,
            ownerId: settings.vercelTeamId, meta: { ephemeralLaunch: "b".repeat(32) } };
          const deployments = [...state.matches ?? [], prior];
          if (fault === "duplicate") prior.meta.ephemeralLaunch = identity.launchNonce;
          if (fault === "missing-meta") delete prior.meta;
          if (fault === "foreign") prior.projectId = "prj_other";
          return Response.json({ deployments, pagination: { count: deployments.length,
            prev: fault === "wrong-prev" ? 7 : deployments[0].createdAt, next: fault === "partial" ? 1 : null } });
        }
        if (path === "/v4/aliases") {
          assert.equal(url.searchParams.get("projectId"), settings.vercelProjectId);
          return Response.json({ aliases: fault === "project-alias" ? ["test"] : [],
            pagination: fault === "partial-alias" ? { ...empty, next: 1 } : empty });
        }
        if (path === "/v2/deployments/" + deployment.id + "/aliases") {
          return Response.json({ aliases: fault === "assigned" ? ["test"] : [] });
        }
        assert.ok([deployment.url, deployment.id].some(name => path === "/v13/deployments/" + name));
        const environment = state.finished && state.buildAfterProbe !== undefined ? state.buildAfterProbe :
          (path.endsWith(deployment.url) ? state.hostBuildEnvironment : undefined) ??
          (Object.hasOwn(state, "buildEnvironment") ? state.buildEnvironment : deployment.build.env);
        return Response.json({ ...deployment, build: { env: environment },
          ...(fault === "unknown" ? { env: [...deployment.env, "VERCEL_UNKNOWN"] } : {}),
          ...(fault === "duplicate-name" ? { env: [...deployment.env, "VERCEL_ENV"] } : {}),
          ...(fault === "build-env" ? { build: { env: ["DATABASE_URL"] } } : {}),
          ...(fault === "missing-build" ? { build: {} } : {}),
          ...(fault === "missing-runtime" ? { env: deployment.env.slice(0, -1) } : {}),
          ...(fault === "scope-swap" ? { build: { env: ["EPHEMERAL_TLS_CLIENT_KEY", ...buildNames.slice(1)] } } : {}),
          ...(fault === "unknown-build" ? { build: { env: ["VERCEL_EXTRA", ...buildNames.slice(1)] } } : {}),
          ...(fault === "missing-claims" ? { oidcTokenClaims: undefined } : {}),
          ...(fault === "wrong-claims" ? { oidcTokenClaims: { ...deployment.oidcTokenClaims, deployment_id: "dpl_old" } } : {}),
          ...(fault === "unprotected" ? { ssoProtection: null } : {}),
          ...(fault === "owner" ? { ownerId: "team_wrong" } : {}),
          ...(fault === "wrong-host" && path.endsWith(deployment.url) ? { id: "dpl_other" } : {}),
          ...(fault === "different-alias-status" && path.endsWith(deployment.url) ? { aliasAssigned: false } : {}),
          ...(fault === "different-protection" && path.endsWith(deployment.url) ? { ssoProtection: { deploymentType: "all" } } : {}),
          ...(fault === "wrong-trace" ? { meta: { ...deployment.meta, traceSha256: "other" } } : {}),
          ...(fault === "changed-after-read" && state.finished ? { alias: ["live"] } : {}),
        });
      }
      assert.equal(url.hostname, deployment.url);
      if (!init.headers) return new Response(null, { status: 403 });
      assert.equal(init.headers["x-vercel-protection-bypass"], "fixture-bypass");
      state.reads++;
      if (url.pathname === "/") return new Response("Skip to main content");
      if (url.pathname.startsWith("/courses/")) return new Response("<h1>Ephemeral course " + identity.releaseId + "</h1>");
      if (url.pathname.endsWith("/probe")) {
        state.finished = true;
        return Response.json({ status: "gateway-probe-passed", releaseId: identity.releaseId, launchNonce: identity.launchNonce });
      }
      return Response.json({ status: "app-read-passed", ...identity, deploymentId: deployment.id });
    },
  };
  return { state, options };
}

test("lost upload response recovers exactly once with a durable intent and independent provider proof", async t => {
  const fixtureOptions = await fixture(t);
  const { options, state } = provider(fixtureOptions);
  const input = { ...fixtureOptions, ...options };
  state.interrupted = true;
  const first = await deployStagedPrebuilt(input);
  assert.deepEqual(first, { id: "dpl_123", url: "https://fixture.vercel.app", teamId: settings.vercelTeamId, projectId: settings.vercelProjectId });
  assert.equal(state.env.VERCEL_TOKEN, "fixture-token");
  assert.equal(state.env.VERCEL_PROJECT_ID, settings.vercelProjectId);
  assert.equal(state.args.includes("--project"), false);
  assert.equal(state.args[state.args.indexOf("--scope") + 1], settings.vercelTeamSlug);
  assert.ok(state.checks >= 4);
  assert.equal(state.reads, 4);
  assert.deepEqual(await deployStagedPrebuilt(input), first);
  for (const privateValue of [input.clientKey, input.acceptanceKey, input.acceptanceSigning.member, input.bypass, state.env.VERCEL_TOKEN]) {
    assert.ok(!JSON.stringify([...state.records, state.args, input.buildReceipt.toString()]).includes(privateValue));
  }
  await assert.rejects(deployStagedPrebuilt({ ...input, acceptanceKey: "1".repeat(64) }), /intent/u);
  assert.equal(runtimeNames.length, 34);
  assert.equal(buildNames.length, 145);
  state.fault = "other-target";
  assert.deepEqual(await deployStagedPrebuilt(input), first);
  for (state.fault of ["missing-meta", "foreign", "wrong-prev", "missing-build", "missing-runtime", "malformed-target",
    "scope-swap", "unknown-build", "missing-claims", "wrong-claims", "duplicate", "partial", "partial-alias", "target", "missing-target", "assigned", "project-alias",
    "owner", "unknown", "build-env", "duplicate-name", "unprotected", "wrong-host", "wrong-trace", "changed-after-read"]) {
    state.finished = false;
    await assert.rejects(deployStagedPrebuilt(input), undefined, state.fault);
  }
  state.fault = undefined;
  state.records.clear();
  await assert.rejects(deployStagedPrebuilt(input), /without matching/u);
  assert.equal(state.uploads, 1);
});

test("only the three independently reviewed build configurations reach protected acceptance", async t => {
  const fixtureOptions = await fixture(t);
  const { options, state } = provider(fixtureOptions);
  const input = { ...fixtureOptions, ...options, scopeWithTeamSlug: false };
  assert.equal(withoutRustAndRegion.length, 143);
  assert.equal(withOciLayout.length, 145);
  const declared = process.env[ociFlag];
  t.after(() => {
    if (declared === undefined) delete process.env[ociFlag];
    else process.env[ociFlag] = declared;
  });
  process.env[ociFlag] = "untrusted-caller";
  for (const inventory of [buildNames, withoutRustAndRegion, withOciLayout]) {
    state.buildEnvironment = inventory;
    const before = state.reads;
    assert.equal((await deployStagedPrebuilt(input)).id, "dpl_123");
    assert.equal(state.reads, before + 4);
  }
  assert.equal(state.env[ociFlag], undefined);
  assert.equal(state.args.includes("--build-env"), false);
  assert.equal(state.args.includes("-b"), false);

  for (const inventory of [
    [...withoutRustAndRegion, rustFlag], [...withoutRustAndRegion, regionFlag], [...withoutRustAndRegion, ociFlag],
    [...withoutRustAndRegion, regionFlag, ociFlag], [...withOciLayout, regionFlag],
    [...withOciLayout, "VERCEL_UNREVIEWED_FLAG"], withOciLayout.filter(name => name !== "VERCEL_ENV"),
    [...withOciLayout.filter(name => name !== "VERCEL_ENV"), "DATABASE_URL"],
    [...withOciLayout.filter(name => name !== "VERCEL_ENV"), ociFlag],
    null, {}, "malformed", [...withOciLayout, null], [...withOciLayout, { name: ociFlag }],
  ]) {
    state.buildEnvironment = inventory;
    const before = state.reads;
    await assert.rejects(deployStagedPrebuilt(input), /Exact protected, staged and unaliased Vercel deployment required/u);
    assert.equal(state.reads, before);
  }
  assert.equal(state.uploads, 1);
});

test("project or shared build input injection fails even when the deployment inventory is reviewed", async t => {
  const fixtureOptions = await fixture(t);
  const { options, state } = provider(fixtureOptions);
  state.buildEnvironment = withOciLayout;
  for (const fault of ["project-injection", "shared-injection"]) {
    state.fault = fault;
    await assert.rejects(deployStagedPrebuilt({ ...fixtureOptions, ...options }), /inherited environment values/u);
  }
  assert.equal(state.uploads, 0);
  assert.equal(state.reads, 0);
});

test("contradictory or changing provider readbacks cannot complete acceptance", async t => {
  const fixtureOptions = await fixture(t);
  const { options, state } = provider(fixtureOptions);
  const input = { ...fixtureOptions, ...options };
  state.buildEnvironment = withOciLayout;
  state.hostBuildEnvironment = buildNames;
  await assert.rejects(deployStagedPrebuilt(input), /Deployment readbacks disagree/u);
  assert.equal(state.reads, 0);
  delete state.hostBuildEnvironment;
  for (const fault of ["different-alias-status", "different-protection"]) {
    state.fault = fault;
    await assert.rejects(deployStagedPrebuilt(input), /Deployment readbacks disagree/u);
    assert.equal(state.reads, 0);
  }
  state.fault = undefined;
  state.buildAfterProbe = withoutRustAndRegion;
  await assert.rejects(deployStagedPrebuilt(input), /Deployment readbacks disagree/u);
  assert.equal(state.reads, 4);
  assert.equal(state.uploads, 1);
});

test("missing intent proof, uncertain ownership, stale source, and mismatched output fail closed", async t => {
  const input = await fixture(t);
  const { state, options } = provider(input);
  const checkpoints = [];
  const run = overrides => deployStagedPrebuilt({ ...input, ...options, checkpoint: step => checkpoints.push(step), ...overrides });
  await assert.rejects(run({ intentStore: undefined }), /durable/u);
  await assert.rejects(run({ fresh: async () => { throw new Error("stale"); } }), /stale/u);
  await assert.rejects(run({ execute: async () => ({ stdout: "v20.0.0" }) }), /Node version/u);
  await assert.rejects(run({ intentStore: { read: async () => null, create: async () => true } }), /readback/u);
  await assert.rejects(run({ intentStore: { read: async () => undefined, create: async () => true } }), /intent/u);
  await assert.rejects(run({ intentStore: { read: options.intentStore.read, create: async (...args) => {
    await options.intentStore.create(...args);
    throw new Error("lost create acknowledgement");
  } } }), /reconciliation/u);
  await assert.rejects(run({}), /reconciliation/u);
  assert.equal(checkpoints.at(-1), "reconcile-vercel-upload");
  assert.equal(state.uploads, 0);
  const other = provider(input);
  other.state.reported = "https://other.vercel.app";
  await assert.rejects(run(other.options), /differs from inventory/u);
  assert.equal(other.state.uploads, 1);
});

test("anonymous denial accepts only direct denial or a canonical exact Vercel SSO return URL", async () => {
  const url = "https://fixture.vercel.app";
  const location = "https://vercel.com/sso-api?url=" + encodeURIComponent(url + "/");
  const check = (target, status = 307) => assertAnonymousDenied(url, async (input, init) => {
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers, undefined);
    assert.equal(input.href, url + "/");
    return new Response(null, { status, headers: { location: target } });
  });
  await check(location);
  await check(location + "&nonce=" + "a".repeat(32), 302);
  for (const bad of [location + "&url=other", location + "&extra=x", location + "#x", location + "&nonce=",
    location.replace("fixture", "other"), location.replace("vercel.com", "vercel.com.attacker.invalid"),
    location.replace("https:", "http:"), location.replace("sso-api", "sso-api/"), location.replace("vercel.com", "user@vercel.com"),
    location.replace("vercel.com", "vercel.com:443"), location.replace("%2F", "%252F")]) await assert.rejects(check(bad), /Anonymous/u);
  await assert.rejects(check(location, 200), /Anonymous/u);
});

test("concurrent workers cannot both upload and a changed package cannot pass the final check", async t => {
  const input = await fixture(t);
  const { options, state } = provider(input);
  const run = () => deployStagedPrebuilt({ ...input, ...options });
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(state.uploads, 1);
  assert.ok(results.some(result => result.status === "fulfilled" && result.value.id === "dpl_123"));
  for (const result of results) {
    if (result.status === "rejected") assert.match(result.reason.message, /reconciliation/u);
  }
  const second = provider(input);
  const { create } = second.options.intentStore;
  second.options.intentStore.create = async (...args) => {
    writeFileSync(join(input.directory, trace), "replaced");
    return create(...args);
  };
  await assert.rejects(deployStagedPrebuilt({ ...input, ...second.options }), /Build receipt/u);
  assert.equal(second.state.uploads, 0);
});

function courseOidc() {
  const repo = "princessdardan/lash-her-course-api", ref = "refs/heads/main";
  const workflow = repo + "/.github/workflows/private-ephemeral-staging.yml@" + ref;
  const environment = "private-ephemeral-staging", revision = "1".repeat(40);
  const env = { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: repo, GITHUB_REPOSITORY_ID: "1296925924",
    GITHUB_REPOSITORY_OWNER_ID: "8996309", GITHUB_REF: ref, GITHUB_WORKFLOW_REF: workflow, GITHUB_EVENT_NAME: "workflow_run",
    GITHUB_RUN_ID: "321", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "publish", GITHUB_SHA: revision,
    GITHUB_WORKFLOW_SHA: revision, RUNNER_ENVIRONMENT: "github-hosted", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture-request-token",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://pipeline.actions.githubusercontent.com/oidctoken?api-version=2.0" };
  const claims = { iss: "https://token.actions.githubusercontent.com", aud: "https://github.com/princessdardan",
    repository: repo, repository_id: env.GITHUB_REPOSITORY_ID, repository_owner_id: env.GITHUB_REPOSITORY_OWNER_ID,
    ref, workflow_ref: workflow, workflow_sha: revision, sha: revision, environment, run_id: "321", run_attempt: "1",
    event_name: "workflow_run", ref_type: "branch", runner_environment: "github-hosted", repository_visibility: "private",
    sub: "repo:" + repo + ":environment:" + environment, exp: Math.floor(Date.now()/1000) + 300 };
  const masked = [];
  const fetch = async (input, init) => {
    const url = new URL(input);
    assert.equal(init.redirect, "error");
    if (url.hostname === "pipeline.actions.githubusercontent.com") {
      assert.equal(init.headers.authorization, "Bearer fixture-request-token");
      return Response.json({ value: "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".fixture" });
    }
    assert.equal(url.href, "https://api.vercel.com/login/oauth/token");
    assert.equal(init.body.get("team_id_or_slug"), settings.vercelTeamId);
    assert.equal(init.body.get("subject_token"), masked.at(-1));
    return Response.json({ access_token: "fixture-token", token_type: "Bearer", expires_in: 600 });
  };
  return { options: { env, settings, fetch, mask: value => masked.push(value) }, claims, masked };
}

test("only first-attempt Course publishing may exchange the private staging workflow identity", async () => {
  const { options, masked } = courseOidc();
  assert.equal(await exchangePrivateVercelToken(options), "fixture-token");
  assert.equal(masked.length, 2);
  await assert.rejects(exchangeVercelToken({ ...options, purpose: "deploy" }));
  for (const change of [{ GITHUB_JOB: "provision" }, { GITHUB_JOB: "build" }, { GITHUB_RUN_ATTEMPT: "2" },
    { GITHUB_REPOSITORY: "princessdardan/lash-her-frontend" }, { GITHUB_WORKFLOW_SHA: "2".repeat(40) },
    { GITHUB_EVENT_NAME: "workflow_dispatch" }, { RUNNER_ENVIRONMENT: "self-hosted" }]) {
    await assert.rejects(exchangePrivateVercelToken({ ...options, env: { ...options.env, ...change } }));
  }
  for (const change of [{ environment: "ephemeral-staging-vercel" }, { run_attempt: "2" }, { repository_id: "1114139712" },
    { ref: "refs/heads/other" }, { event_name: "push" }, { runner_environment: "self-hosted" }, { job_workflow_ref: "other" },
    { workflow_sha: "9".repeat(40) }, { repository_visibility: "public" }, { aud: "other" }, { exp: 0 }]) {
    const invalid = courseOidc();
    Object.assign(invalid.claims, change);
    await assert.rejects(exchangePrivateVercelToken(invalid.options), /identity exchange refused/u);
    assert.equal(invalid.masked.length, 0);
  }
});

function syntheticStore(scope) {
  const key = "vercel-intent/" + scope.releaseId + "/" + scope.launchNonce + ".json";
  const ETag = '"' + "0".repeat(32) + '"';
  const store = { puts: 0 };
  store.aws = async (service, operation, args) => {
    const arg = name => args[args.indexOf(name) + 1];
    assert.equal(service, "s3api");
    if (operation === "list-objects-v2") {
      assert.equal(arg("--prefix"), key);
      return { IsTruncated: false, KeyCount: store.data ? 1 : 0,
        Contents: store.data ? [{ Key: key, Size: store.data.length, ETag }] : [] };
    }
    assert.equal(arg("--key"), key);
    if (operation === "put-object") {
      assert.equal(arg("--if-none-match"), "*");
      store.puts++;
      store.data = readFileSync(arg("--body"));
      store.meta = { VersionId: "fixture-v1", ServerSideEncryption: "AES256", ChecksumSHA256: arg("--checksum-sha256") };
      return store.meta;
    }
    assert.equal(operation, "get-object");
    writeFileSync(args.at(-1), store.data);
    return { ...store.meta, ContentLength: store.data.length, ETag };
  };
  return store;
}

test("isolated build and protected Course publish verify a transferable prebuild and never reissue an upload", async t => {
  const input = await fixture(t);
  const { root, cli, clientKey, acceptanceKey, acceptanceSigning } = input;
  const checkout = realpathSync(join(import.meta.dirname, "../.."));
  const frontendCommit = execFileSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const identity = { ...input.identity, frontendCommit };
  const directory = join(root, "job"), archive = join(directory, "prebuilt.tar");
  mkdirSync(directory, { mode: 0o700 });
  const execute = async (bin, args, { cwd, env }) => {
    assert.deepEqual(Object.keys(env).sort(), ["CI", "HOME", "PATH", "VERCEL_ORG_ID", "VERCEL_PROJECT_ID",
      "VERCEL_TELEMETRY_DISABLED", "__VERCEL_NATIVE_DOWNLOAD"].sort());
    if (args[0] === "--version") return version(bin);
    assert.deepEqual(args, ["build", "--prod"]);
    assert.equal(JSON.parse(readFileSync(join(cwd, "src/lib/env/ephemeral-frontend.json"))).frontendCommit, frontendCommit);
    for (const name of [".vercel/output", ".next", "node_modules"]) cpSync(join(input.compiler, name), join(cwd, name), { recursive: true });
    symlinkSync("api.func", join(cwd, ".vercel/output/functions/another.func"));
    return {};
  };
  const hashes = await buildPrivateVercel({ identity, settings, checkout, directory, cli, archive, execute });
  assert.deepEqual(readdirSync(directory), ["prebuilt.tar"]);
  const bytes = readFileSync(archive);
  assert.equal(hashes.archiveSha256, sha(bytes));
  assert.ok(!bytes.includes("PRIVATE KEY") && !bytes.includes(acceptanceKey) && !bytes.includes(clientKey));
  const fake = provider({ identity }), auth = courseOidc(), store = syntheticStore(identity);
  const host = { gatewayIp: identity.gatewayIp, instanceId: "i-" + "1".repeat(17),
    stackId: "arn:aws:cloudformation:us-east-1:123456789012:stack/lash-her-ephemeral-" +
      identity.releaseId + "-" + identity.launchNonce + "/12345678-1234-1234-1234-123456789012" };
  const verifyCurrent = async () => ({ ...host, launchNonce: identity.launchNonce, candidateSha256: "sha256:" + identity.candidateSha256 });
  const options = { ...hashes, identity, host, directory, archive, cli, clientKey, acceptanceKey, acceptanceSigning, verifyCurrent,
    env: auth.options.env, mask: auth.options.mask, bypass: fake.options.bypass, aws: store.aws, execute: fake.options.execute,
    settings: { ...settings, region: "us-east-1", account: "123456789012", bucket: "lash-her-ephemeral-stage-fixture" },
    fetch: (url, init) => ["pipeline.actions.githubusercontent.com", "api.vercel.com"].includes(new URL(url).hostname) &&
      new URL(url).pathname.includes("token") ? auth.options.fetch(url, init) : fake.options.fetch(url, init) };
  for (const change of [{ archiveSha256: sha("x") }, { receiptSha256: sha("x") }, { verifyCurrent: async () => ({}) },
    { clientKey: "bad-key" }, { host: { ...host, gatewayIp: "192.0.2.2" } }, { env: { ...options.env, GITHUB_JOB: "provision" } }]) {
    await assert.rejects(publishPrivateVercel({ ...options, ...change }));
  }
  assert.equal(auth.masked.length, 0);
  assert.equal(store.puts, 0);
  fake.state.interrupted = true;
  const deployed = await publishPrivateVercel(options);
  assert.equal(deployed.id, "dpl_123");
  assert.deepEqual(await publishPrivateVercel(options), deployed);
  assert.equal(fake.state.uploads, 1);
  assert.equal(store.puts, 1);
  assert.equal(fake.state.env.VERCEL_TOKEN, "fixture-token");
  assert.equal(fake.state.env.VERCEL_ORG_ID, settings.vercelTeamId);
  assert.equal(fake.state.env.VERCEL_PROJECT_ID, settings.vercelProjectId);
  assert.equal(fake.state.args.includes("--scope"), false);
  assert.equal(fake.state.args.includes("--project"), false);
  assert.equal(fake.state.env.EPHEMERAL_TLS_CLIENT_KEY, clientKey);
  for (const value of [clientKey, acceptanceKey, acceptanceSigning.learner, "fixture-token"]) assert.ok(!store.data.includes(value));
  assert.deepEqual(readdirSync(directory), ["prebuilt.tar"]);
});

test("prebuild transfer rejects traversal, hard links, special entries, duplicate paths and escaping symlinks", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vercel-transfer-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const transport = join(import.meta.dirname, "private-staging-vercel.py");
  const make = [
    "import tarfile,sys,io",
    "with tarfile.open(sys.argv[1], 'x') as tar:",
    "    for name in ['upload','upload/.vercel','upload/.vercel/output']:",
    "        entry = tarfile.TarInfo(name); entry.type = tarfile.DIRTYPE; entry.mode = 0o700; tar.addfile(entry)",
    "    receipt=tarfile.TarInfo('receipt.json'); receipt.size=2; tar.addfile(receipt,io.BytesIO(b'{}'))",
    "    entry=tarfile.TarInfo(sys.argv[2]); entry.type=sys.argv[3].encode(); entry.linkname=sys.argv[4]; tar.addfile(entry)",
  ].join("\n");
  for (const [index, [path, type, link]] of [
    ["upload/../../escaped", "0", ""], ["upload/.vercel/output/link", "2", "../../../outside"],
    ["upload/file", "1", "receipt.json"], ["upload/file", "6", ""], ["receipt.json", "0", ""],
    ["upload/.vercel/output/link", "2", "/etc"], ["upload/../other", "0", ""],
  ].entries()) {
    const dir = join(root, String(index)), archive = dir + ".tar";
    mkdirSync(dir, { mode: 0o700 });
    execFileSync("python3", ["-I", "-B", "-c", make, archive, path, type, link], { env: { PATH: "/usr/bin:/bin" } });
    assert.throws(() => execFileSync("python3", ["-I", "-B", transport, "unpack", dir, archive, sha(readFileSync(archive))],
      { env: { PATH: "/usr/bin:/bin" }, stdio: "ignore" }));
    assert.equal(existsSync(join(root, "escaped")), false);
  }
});
