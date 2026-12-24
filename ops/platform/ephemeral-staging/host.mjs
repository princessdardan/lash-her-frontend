import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync, chownSync, copyFileSync, closeSync, constants, fstatSync, openSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { privateTlsPolicies } from "../configuration.mjs";
import { courseHarnessAuth, disabledCourseWorkerEnvironment, phase2Workers } from "../phase2-harness-profile.mjs";
import { nativeRecipient, putNativeOperatorEvidence } from "./native-operator-custody.mjs";
import { nativeOperatorStorage } from "./native-operator-storage.mjs";
import { importPrivateImagePins, validatePrivateImagePins } from "./private-oci-intake.mjs";
import { observePrivateEc2Workers, privateEc2WorkerRestart, runPrivateEc2HostRollback } from "../../../scripts/release-qualification/private-ec2-host-rollback.mjs";

const platforms = ["course", "community", "frontend"];
const workers = ["course-api", "course-publisher", "course-snapshot", ...phase2Workers, "community-api", "community-worker"];
const liveServices = ["gateway", "course-tls", "community-tls", ...workers];
const acceptanceWorkers = ["course-publisher", "course-snapshot", ...phase2Workers, "community-worker"];
export const imageVariables = {
  gateway: "GATEWAY_IMAGE", courseRuntime: "COURSE_RUNTIME_IMAGE", courseMigration: "COURSE_MIGRATION_IMAGE",
  communityRuntime: "COMMUNITY_RUNTIME_IMAGE", communityMigration: "COMMUNITY_MIGRATION_IMAGE", frontendMigration: "FRONTEND_MIGRATION_IMAGE",
};
const imagePattern = /^ghcr\.io\/princessdardan\/lash-her-platform-[a-z-]+@sha256:[a-f0-9]{64}$/u;
const postgresImage = "docker.io/library/postgres@sha256:edb0c08dc33befd0262ab3b5cf1c4f3f8cfd8b09e88c05b45adee29d6761ddb6";
const externalNetworks = ["course_api_egress", "publisher_egress", "snapshot_egress", "course_media_egress",
  "course_export_cleanup_egress", "community_api_egress", "community_worker_egress"];
const secret = () => randomBytes(32).toString("hex");
const databaseName = name => `lash_her_${name}_p1_test`;

export function composeOverride(nativeOperators = false) {
  const services = Object.fromEntries(workers.map(name => {
    const platform = name.split("-")[0];
    return [name, { environment: { NODE_ENV: "development" }, networks: { [`${platform}_database`]: {} } }];
  }));
  for (const name of platforms) {
    services[`${name}-db`] = {
      image: postgresImage, user: "999:999", cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"],
      tmpfs: ["/var/lib/postgresql:rw,uid=999,gid=999"], mem_limit: "640m",
      env_file: [{ path: `\${RELEASE_DIR}/${name}-db.env`, format: "raw" }],
      networks: { [`${name}_database`]: { aliases: ["postgres", ...(nativeOperators ? ["postgres.fixture.internal"] : [])] } },
      ...(nativeOperators ? { command: ["postgres", "-c", "ssl=on", "-c", "ssl_cert_file=/owned/tls/cert.pem",
        "-c", "ssl_key_file=/owned/tls/key.pem"], volumes: [`\${RELEASE_DIR}/tls/${name}-db:/owned/tls:ro`] } : {}),
      healthcheck: { test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres", "-d", databaseName(name)],
        interval: "3s", timeout: "3s", retries: 40 },
    };
  }
  return { services, networks: Object.fromEntries([...externalNetworks, ...platforms.map(name => `${name}_database`)]
    .map(name => [name, { internal: true }])) };
}

export function checkCompose(config, images) {
  const byService = { gateway: images.gateway, "course-tls": images.gateway, "community-tls": images.gateway,
    "course-migration": images.courseMigration, "community-migration": images.communityMigration,
    ...Object.fromEntries(workers.map(name => [name, name.startsWith("course-") ? images.courseRuntime : images.communityRuntime])),
    ...Object.fromEntries(platforms.map(name => [`${name}-db`, postgresImage])) };
  if (Object.keys(config.services).length !== Object.keys(byService).length ||
    Object.entries(config.services).some(([name, value]) => value.image !== byService[name] ||
      value.network_mode || value.privileged || value.cap_add?.length || (name !== "gateway" && value.ports?.length)) ||
    config.services.gateway.ports?.length !== 1 || Number(config.services.gateway.ports[0].published) !== 443 ||
    config.services.gateway.ports[0].target !== 8443 ||
    Object.entries(config.services).some(([name, service]) => Object.keys(service.networks ?? {}).some(network =>
      network === "gateway_egress" ? name !== "gateway" : config.networks[network]?.internal !== true)) ||
    platforms.some(name => Object.entries(config.services).some(([service, specification]) =>
      Object.hasOwn(specification.networks ?? {}, `${name}_database`) &&
      service !== `${name}-db` && !workers.some(worker => worker === service && worker.startsWith(`${name}-`))))) {
    throw new Error("Ephemeral Compose network or image plan refused");
  }
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, { encoding: "utf8", timeout: 240_000, maxBuffer: 2_000_000,
      stdio: ["ignore", "pipe", "ignore"], ...options });
  } catch {
    // Command output and environment files may contain synthetic credentials.
    throw new Error(`Ephemeral host command failed (${command} ${args[0] ?? ""})`);
  }
}

function privateOperatorBytes(path, size) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== 65532 || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
      stat.size < 1 || stat.size > size) throw new Error("Private original operator output required");
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error("Native operator output changed while reading");
    return bytes;
  } finally { closeSync(fd); }
}

async function retainNativeOperatorEvidence(base, input, value) {
  const { recipient, bucket, account, region } = input.operatorDelivery;
  if (bucket !== process.env.SSM_Bucket || account !== process.env.SSM_Account || region !== process.env.SSM_Region ||
    input.releaseId !== process.env.SSM_ReleaseId) throw new Error("Native evidence storage differs from the owned launch");
  const index = Object.fromEntries(platforms.map(name => [name, value.acceptance.migrations[name].operatorReceipts]));
  const originals = Object.fromEntries(platforms.map(name => {
    const directory = join(base, "state", "native-operators", name, "output", "native");
    return [name, { schema: privateOperatorBytes(join(directory, "schema.json"), 2_000_000),
      database: privateOperatorBytes(join(directory, "receipts/database-receipt.json"), 96_000),
      terminal: privateOperatorBytes(join(directory, "receipts/job-outcome.json"), 96_000) }];
  }));
  return putNativeOperatorEvidence({ identity: input, index, originals, recipient,
    put: nativeOperatorStorage({ bucket, account, region }, "write").put });
}

export function startHost(base, input, { execute = run, setOwner = chownSync } = {}) {
  const { releaseId, launchNonce, candidateSha256, gatewayIp, expiresAt, settings, artifacts, frontendCommit, clientRequest } = input;
  const acceptance = input.acceptance === true;
  const nativeMigrations = input.nativeMigrations === true;
  const nativeOperators = input.nativeOperators === true;
  const signing = input.acceptanceSigning;
  const images = Object.fromEntries(Object.entries(artifacts).map(([key, artifact]) => [key, artifact.image]));
  const privateOci = input.privateOci;
  if (privateOci !== undefined) {
    if (!acceptance || !nativeMigrations || nativeOperators ||
        !/^[a-f0-9]{64}$/u.test(input.privateNativeFrontend?.sqlArtifactSha256 ?? "") ||
        !/^[a-f0-9]{64}$/u.test(input.privateNativeFrontend?.schemaBaselineSha256 ?? "")) {
      throw new Error("Exact private EC2 native migration and browser evidence required");
    }
    if (process.env.SSM_ReleaseId !== releaseId || process.env.SSM_LaunchNonce !== launchNonce ||
        !/^[a-f0-9]{64}$/u.test(process.env.SSM_PacketSha256 ?? "")) {
      throw new Error("Private image intake requires the exact owned EC2 bootstrap document context");
    }
    validatePrivateImagePins(privateOci, input, artifacts);
  }
  if (!/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(releaseId) || !/^[a-f0-9]{64}$/u.test(candidateSha256) ||
    !/^[a-f0-9]{40}$/u.test(frontendCommit) || !isIPv4(gatewayIp) || !(Date.parse(expiresAt) > Date.now() + 120_000) ||
    typeof clientRequest !== "string" || !/^-----BEGIN CERTIFICATE REQUEST-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE REQUEST-----\n?$/u.test(clientRequest) ||
    clientRequest.length > 4096 || (nativeMigrations && !acceptance) ||
    (nativeOperators && (!nativeMigrations || input.operatorContext?.releaseId !== releaseId ||
      input.operatorContext?.sources?.frontend?.commit !== frontendCommit)) ||
    (acceptance && (!/^[a-f0-9]{32}$/u.test(launchNonce ?? "") ||
      ![signing?.learner, signing?.member].every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)) ||
      signing.learner === signing.member)) ||
    Object.keys(images).length !== Object.keys(imageVariables).length ||
    !Object.keys(imageVariables).every(key => (privateOci !== undefined || imagePattern.test(images[key])) &&
      /^[a-f0-9]{40}$/u.test(artifacts[key].source) &&
      /^https:\/\/github\.com\/princessdardan\/lash-her-(?:frontend|course-api|community-api)\.git$/u.test(artifacts[key].sourceRepository))) {
    throw new Error("Ephemeral host identity required");
  }
  const directory = join(base, "state"), archive = join(base, "source/ops/platform");
  const slug = `fixture-${randomUUID()}`;
  mkdirSync(directory, { mode: 0o700 });
  function write(name, value, mode = 0o644) {
    const target = join(directory, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, typeof value === "string" ? value : JSON.stringify(value), { mode, flag: "wx" });
    chmodSync(target, mode);
  }
  const envFile = (name, values) => write(name, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(""), 0o600);
  const env = { PATH: process.env.PATH, HOME: "/root", APP_ENV: "staging", RELEASE_DIR: directory,
    ...Object.fromEntries(Object.entries(imageVariables).map(([key, variable]) => [variable, images[key]])) };
  const project = `lash-ephemeral-${releaseId}`;
  const composeWith = (environment, args) => execute("docker", ["compose", "--project-name", project, "--env-file", join(directory, "compose.env"),
    "-f", join(archive, "compose.yaml"), "-f", join(directory, "compose.override.json"), "--profile", "migration-inspection", ...args], { env: environment });
  const compose = (...args) => composeWith(env, args);
  const openssl = (...args) => execute("openssl", args, { cwd: directory });
  write("compose.env", "");
  write("compose.override.json", composeOverride(nativeOperators));
  mkdirSync(join(directory, "admission"));
  chmodSync(join(directory, "admission"), 0o755);
  const databaseCerts = nativeOperators ? platforms.map(name => [`${name}-db`, "postgres.fixture.internal"]) : [];
  for (const name of ["gateway", "course", "community", ...databaseCerts.map(([name]) => name)]) {
    const path = join(directory, "tls", name);
    mkdirSync(path, { recursive: true });
    chmodSync(path, 0o755);
  }
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", "tls/ca-key.pem", "-out", "tls/ca.pem",
    "-subj", `/CN=${releaseId}`, "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  chmodSync(join(directory, "tls/ca.pem"), 0o644);
  if (privateOci !== undefined) {
    mkdirSync(join(directory,"tls/issued"),{mode:0o700});
    write("tls/index","");
    write("tls/serial","1000\n");
    write("tls/issuing.cnf",`[ ca ]
default_ca = launch
[ launch ]
database = tls/index
new_certs_dir = tls/issued
certificate = tls/ca.pem
private_key = tls/ca-key.pem
serial = tls/serial
default_md = sha256
policy = launch_name
unique_subject = no
copy_extensions = none
[ launch_name ]
commonName = supplied
`,0o600);
  }
  const issue = (request, certificate, extensions) => {
    if (privateOci === undefined) {
      openssl("x509","-req","-in",request,"-CA","tls/ca.pem","-CAkey","tls/ca-key.pem","-CAcreateserial",
        "-days","1","-out",certificate,"-extfile",extensions);
    } else {
      const expiry=new Date(Date.parse(expiresAt)).toISOString().slice(2,19).replace(/[-T:]/gu,"")+"Z";
      openssl("ca","-batch","-notext","-config","tls/issuing.cnf","-in",request,"-out",certificate,
        "-extensions","launch_leaf","-extfile",extensions,"-enddate",expiry);
    }
  };
  const leafExtensions = (body) => privateOci === undefined ? body :
    "[launch_leaf]\nbasicConstraints=critical,CA:FALSE\n"+body;
  for (const [name, host] of [["gateway", gatewayIp], ["course", "course-tls"], ["community", "community-tls"], ...databaseCerts]) {
    const path = `tls/${name}`;
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${path}/key.pem`, "-out", `${path}/request.csr`, "-subj", `/CN=${host}`);
    write(`${path}/extensions.cnf`, leafExtensions(`subjectAltName=${name === "gateway" ? "IP" : "DNS"}:${host}\nextendedKeyUsage=serverAuth\n`));
    issue(`${path}/request.csr`,`${path}/cert.pem`,`${path}/extensions.cnf`);
    const owner = name.endsWith("-db") ? 999 : 65532;
    setOwner(join(directory, path, "key.pem"), owner, owner);
    chmodSync(join(directory, path, "cert.pem"), 0o644);
  }
  copyFileSync(join(directory, "tls/ca.pem"), join(directory, "tls/gateway/ca.pem"));
  chmodSync(join(directory, "tls/gateway/ca.pem"), 0o644);
  copyFileSync(join(directory, "tls/ca.pem"), join(directory, "tls/gateway/client-ca.pem"));
  chmodSync(join(directory, "tls/gateway/client-ca.pem"), 0o644);
  write("tls/client.csr", clientRequest, 0o600);
  write("tls/client.ext", leafExtensions("extendedKeyUsage=critical,clientAuth\nkeyUsage=critical,digitalSignature\n"), 0o600);
  issue("tls/client.csr","tls/client.pem","tls/client.ext");
  const { vercelTeamSlug: team, vercelProjectSlug: vercelProject, vercelTeamId: ownerId, vercelProjectId: projectId } = settings;
  const courseId = randomUUID(), userId = randomUUID();
  const learnerKey = acceptance ? signing.learner : secret(), memberKey = signing?.member;
  write("gateway.json", { issuer: `https://oidc.vercel.com/${team}`, audience: `https://vercel.com/${team}`,
    subject: `owner:${team}:project:${vercelProject}:environment:production`, ownerId, projectId, environment: "production",
    appEnv: "staging", publicHost: gatewayIp, courseOrigin: "https://course-tls:8443", communityOrigin: "https://community-tls:8443",
    tlsKeyFile: "/tls/key.pem", tlsCertFile: "/tls/cert.pem", upstreamCaFile: "/tls/ca.pem", ephemeralClientCaFile: "/tls/client-ca.pem",
    ephemeralCourseSlug: slug,
    ...(acceptance ? { ephemeralAcceptance: { courseId, userId, learnerKey, memberKey, expiresAt, launchNonce } } : {}),
    admission: { file: "/admission/state.json", releaseId, candidateSha256 } }, acceptance ? 0o640 : 0o644);
  if (acceptance) setOwner(join(directory, "gateway.json"), 0, 65532);
  write("admission/state.json", { version: 1, environment: "staging", releaseId, candidateSha256,
    actionId: "ephemeral-synthetic-read-only", newWork: false, recovery: false });
  const policies = privateTlsPolicies();
  write("course-tls.json", policies.course);
  write("community-tls.json", policies.community);
  const passwords = Object.fromEntries(platforms.map(name => [name, { admin: secret(), runtime: secret(), migration: secret() }]));
  for (const name of platforms) envFile(`${name}-db.env`, { POSTGRES_PASSWORD: passwords[name].admin, POSTGRES_DB: databaseName(name) });
  const roles = { admin: "postgres", runtime: "fixture_runtime", migration: "fixture_migration" };
  const database = (name, role) => `postgresql://${roles[role]}:${passwords[name][role]}@postgres:5432/${databaseName(name)}?sslmode=disable`;
  const dbEnv = name => ({ DATABASE_TARGET: "test", TEST_DATABASE_URL: database(name, "runtime") });
  const publisher = secret(), reader = secret();
  const muxKey = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" } }).privateKey;
  envFile("course-api.env", { ...dbEnv("course"), ...courseHarnessAuth("p2", { frontendSecret: secret(), adminSecret: secret(), learnerSecret: learnerKey }),
    COURSE_COMMUNITY_READ_JWT_CURRENT_SECRET: reader, MUX_ENVIRONMENT_ID: "owned-fixture", MUX_CORS_ORIGIN: `https://${gatewayIp}`,
    MUX_TOKEN_ID: "isolated-fixture", MUX_TOKEN_SECRET: secret(), MUX_WEBHOOK_SECRET: secret(),
    MUX_SIGNING_KEY_ID: "isolated-fixture", MUX_SIGNING_PRIVATE_KEY: Buffer.from(muxKey).toString("base64") });
  envFile("course-publisher.env", { ...dbEnv("course"), COMMUNITY_ENROLLMENT_PUBLISHER_JWT_CURRENT_SECRET: publisher });
  envFile("course-snapshot.env", dbEnv("course"));
  for (const name of phase2Workers) envFile(`${name}.env`, disabledCourseWorkerEnvironment(database("course", "runtime"), name));
  envFile("community-api.env", { ...dbEnv("community"), COURSE_PUBLISHER_JWT_CURRENT_SECRET: publisher, COMMUNITY_READER_JWT_CURRENT_SECRET: reader,
    ...(acceptance ? { COMMUNITY_MEMBER_JWT_CURRENT_SECRET: memberKey } : {}) });
  envFile("community-worker.env", { ...dbEnv("community"), COMMUNITY_READER_JWT_CURRENT_SECRET: reader });
  checkCompose(JSON.parse(compose("config", "--format", "json")), images);
  if (privateOci !== undefined) {
    const imports = join(directory, "private-imports");
    mkdirSync(imports, { mode: 0o700 });
    importPrivateImagePins({ receipt: privateOci, plan: input, directory: imports, artifacts, execute,
      settings: { account: process.env.SSM_Account, region: process.env.SSM_Region, bucket: process.env.SSM_Bucket } });
  }
  for (const { image, source, sourceRepository } of Object.values(artifacts)) {
    if (privateOci === undefined) execute("docker", ["pull", "--platform", "linux/amd64", image], { env });
    const [loaded] = JSON.parse(execute("docker", ["image", "inspect", image], { env }));
    if (loaded?.Os !== "linux" || loaded.Architecture !== "amd64" || !loaded.RepoDigests?.includes(image) ||
      loaded.Config?.Labels?.["com.lashher.source.repository"] !== sourceRepository ||
      loaded.Config?.Labels?.["com.lashher.source.revision"] !== source) throw new Error("Pinned artifact producer identity refused");
  }
  execute("docker", ["pull", "--platform", "linux/amd64", postgresImage], { env });
  compose("up", "--pull", "never", "-d", "--wait", "--wait-timeout", "130", ...platforms.map(name => `${name}-db`));
  const sql = (name, statement, target = databaseName(name)) => compose("exec", "-T", `${name}-db`, "psql", "-U", "postgres", "-d", target,
    "-v", "ON_ERROR_STOP=1", "-Atc", statement);
  const migrations = {};
  for (const [name, component] of [["course", "courseMigration"], ["community", "communityMigration"], ["frontend", "frontendMigration"]]) {
    const migrationEnv = `${name}-migration.env`;
    const reference = `lash_her_${name}_p1_native_ref`, marker = randomBytes(16).toString("hex");
    if (nativeMigrations) {
      sql(name, `CREATE ROLE fixture_migration LOGIN NOINHERIT PASSWORD '${passwords[name].migration}';
        CREATE ROLE fixture_runtime LOGIN NOINHERIT PASSWORD '${passwords[name].runtime}';`);
      if (nativeOperators) sql(name, `CREATE DATABASE ${reference}`);
      for (const db of [databaseName(name), ...(nativeOperators ? [reference] : [])]) sql(name, `
        ${nativeOperators ? `COMMENT ON DATABASE ${db} IS 'lash-owned-native:${marker}';` : ""}
        GRANT CONNECT,CREATE ON DATABASE ${db} TO fixture_migration;
        GRANT CONNECT ON DATABASE ${db} TO fixture_runtime;
        GRANT USAGE,CREATE ON SCHEMA public TO fixture_migration; GRANT USAGE ON SCHEMA public TO fixture_runtime;
        ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migration IN SCHEMA public GRANT SELECT,INSERT,UPDATE,DELETE ON TABLES TO fixture_runtime;
        ALTER DEFAULT PRIVILEGES FOR ROLE fixture_migration IN SCHEMA public GRANT SELECT,USAGE ON SEQUENCES TO fixture_runtime;`, db);
    }
    let result;
    if (nativeOperators) {
      const credential = db => `postgresql://fixture_migration:${passwords[name].migration}@postgres.fixture.internal:5432/${db}?sslmode=verify-full`;
      const scope = `native-operators/${name}`;
      envFile(migrationEnv, { EPHEMERAL_NATIVE_OPERATOR: "1", EPHEMERAL_OPERATOR_TARGET_URL: credential(databaseName(name)),
        EPHEMERAL_OPERATOR_REFERENCE_URL: credential(reference) });
      write(`${scope}/input/operator.json`, { service: name, context: input.operatorContext, images, marker }, 0o400);
      setOwner(join(directory, scope, "input"), 65532, 65532);
      setOwner(join(directory, scope, "input/operator.json"), 65532, 65532);
      write(`${scope}/input/postgres-ca.pem`, readFileSync(join(directory, "tls/ca.pem"), "utf8"));
      mkdirSync(join(directory, scope, "output"), { mode: 0o700 });
      setOwner(join(directory, scope, "output"), 65532, 65532);
      result = JSON.parse(execute("docker", ["run", "--rm", "--pull=never", "--network", `${project}_${name}_database`,
        "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--user", "65532:65532",
        "--env-file", join(directory, migrationEnv),
        "--mount", `type=bind,source=${archive},target=/app/operator-src,readonly`,
        "--mount", `type=bind,source=${join(directory, scope, "input")},target=/owned/input,readonly`,
        "--mount", `type=bind,source=${join(directory, scope, "output")},target=/owned/output`,
        images[component], "node", "/app/operator-src/ephemeral-staging/native-operator-runner.mjs"], { env, timeout: 310_000 }));
      if (result.operatorReceipts?.version !== 1 ||
        !["databaseSha256", "terminalSha256", "schemaBaselineSha256"].every(field => /^[a-f0-9]{64}$/u.test(result.operatorReceipts[field])) ||
        result.operatorReceipts.schemaBaselineSha256 !== result.native?.schemaBaselineSha256) {
        throw new Error("Original native operator receipt digests required");
      }
    } else {
      envFile(migrationEnv, { NODE_ENV: "test", OWNED_RECOVERY_FIXTURE: "1",
        TEST_DATABASE_URL: database(name, nativeMigrations ? "migration" : "admin"), EPHEMERAL_FRONTEND_COMMIT: frontendCommit,
        ...(nativeMigrations ? { EPHEMERAL_NATIVE_MIGRATION_SERVICE: name } : {}) });
      const script = nativeMigrations ? "ephemeral-staging/native-migration.mjs" :
        name === "frontend" ? "ephemeral-staging/frontend-fixture.mjs" : "harness/owned-image-migrate.mjs";
      result = JSON.parse(execute("docker", ["run", "--rm", "--pull=never", "--network", `${project}_${name}_database`,
        "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--env-file", join(directory, migrationEnv),
        "--mount", `type=bind,source=${join(archive, script)},target=/app/fixture.mjs,readonly`, images[component], "node", "/app/fixture.mjs"], { env }));
    }
    if (result.status !== "OWNED_PUBLISHED_SQL_APPLIED_ONCE" || result.database !== databaseName(name) ||
      !Number.isSafeInteger(result.applied) || result.applied < 1) throw new Error("Synthetic migration receipt refused");
    if (nativeMigrations) {
      if (result.native?.status !== "native-disposable-verified") throw new Error("Native migration evidence missing");
      if (privateOci !== undefined && name === "frontend" &&
        (result.native.artifactSha256 !== input.privateNativeFrontend.sqlArtifactSha256 ||
         result.native.schemaBaselineSha256 !== input.privateNativeFrontend.schemaBaselineSha256)) {
        throw new Error("Frontend native proof differs from signed qualification");
      }
      sql(name, "ALTER ROLE fixture_migration NOLOGIN");
      if (sql(name, "SELECT (NOT rolcanlogin AND NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE usename='fixture_migration'))::int FROM pg_roles WHERE rolname='fixture_migration'").trim() !== "1") {
        throw new Error("Disposable migration login did not close");
      }
    }
    migrations[name] = { image: images[component], applied: result.applied, ...(nativeMigrations ?
      { native: { ...result.native, migrationLoginClosed: true } } : {}),
      ...(nativeOperators ? { operatorReceipts: result.operatorReceipts } : {}) };
    if (!nativeMigrations && name !== "frontend") sql(name, `CREATE ROLE fixture_runtime LOGIN PASSWORD '${passwords[name].runtime}';
      REVOKE CREATE ON SCHEMA public FROM PUBLIC; GRANT USAGE ON SCHEMA public TO fixture_runtime;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO fixture_runtime;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO fixture_runtime;`);
  }
  sql("course", `INSERT INTO courses(id,slug,title,status,price_cents,currency) VALUES('${courseId}','${slug}','Ephemeral course ${releaseId}','published',0,'CAD');`);
  if (acceptance) {
    sql("course", `INSERT INTO users(id) VALUES('${userId}');`);
    sql("community", `INSERT INTO community_spaces(course_id,title) VALUES('${courseId}','Ephemeral community ${releaseId}');`);
  }
  for (const name of ["frontend", "community"]) {
    sql(name, `CREATE SCHEMA ephemeral_fixture; CREATE TABLE ephemeral_fixture.release(id text PRIMARY KEY);
      INSERT INTO ephemeral_fixture.release VALUES ('${releaseId}');`);
  }
  let privateRollback, privateWorkerRestart;
  try {
    compose("up", "--pull", "never", "-d", "--wait", "--wait-timeout", "160", ...liveServices);
    if (privateOci !== undefined) {
      const priorEnv = {...env,...Object.fromEntries(Object.entries(privateOci.historical)
        .map(([key,value]) => [imageVariables[key],value.image]))};
      const historical = (...args) => composeWith(priorEnv,args);
      const readFixture = () => {
        const rows = [
          sql("course", `SELECT id::text||':'||slug||':'||status FROM courses WHERE id='${courseId}';`).trim(),
          sql("community", `SELECT course_id::text||':'||title FROM community_spaces WHERE course_id='${courseId}';`).trim(),
          sql("frontend", "SELECT id FROM ephemeral_fixture.release;").trim(),
        ];
        if (rows[0] !== `${courseId}:${slug}:published` || rows[1] !== `${courseId}:Ephemeral community ${releaseId}` ||
            rows[2] !== releaseId) throw new Error("Owned synthetic data failed rollback readback");
        return "sha256:" + createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      };
      privateRollback = runPrivateEc2HostRollback({scope:project,receipt:privateOci,execute,current:compose,historical,
        services:liveServices,readFixture});
    }
    const observeWorkers = () => observePrivateEc2Workers({project,images:privateOci.current,compose,execute});
    const beforeWorkers = privateOci === undefined ? undefined : observeWorkers();
    if (nativeMigrations) compose("up", "--pull", "never", "-d", "--no-deps", "--force-recreate",
      "--wait", "--wait-timeout", "100", ...acceptanceWorkers);
    if (beforeWorkers) privateWorkerRestart = privateEc2WorkerRestart(beforeWorkers,observeWorkers());
    if (acceptance) {
      for (const service of acceptanceWorkers) {
        compose("exec", "-T", service, "node", "-e",
          "fetch('http://127.0.0.1:'+process.env.PORT+'/ready',{signal:AbortSignal.timeout(3000)}).then(r=>{if(!r.ok)process.exitCode=1},()=>{process.exitCode=1})");
      }
    }
  } catch (error) {
    compose("stop", ...liveServices);
    throw error;
  }
  return { releaseId, candidateSha256, gatewayIp, slug, ...(privateRollback ? {launchNonce,expiresAt,privateRollback} : {}), ca: readFileSync(join(directory, "tls/ca.pem"), "utf8"),
    clientCert: readFileSync(join(directory, "tls/client.pem"), "utf8"),
    ...(acceptance ? { acceptance: { courseId, userId, migrations, workers: acceptanceWorkers,
      ...(nativeMigrations ? { workerRestartVerified: true } : {}),
      ...(privateWorkerRestart ? { privateWorkerRestart } : {}) } } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let phase;
  try {
    const base = "/var/lib/lash-her-ephemeral";
    if (process.getuid() !== 0 || process.argv.length !== 2) throw new Error("Owned AWS bootstrap required");
    const input = JSON.parse(readFileSync(join(base, "host-input.json"), "utf8"));
    if (input.nativeOperators === true) {
      if (!/^[a-f0-9]{64}$/u.test(input.operatorDelivery?.recipientSha256 ?? "")) throw new Error("Exact native operator recipient required");
      nativeRecipient(input.operatorDelivery.recipient, input.operatorDelivery.recipientSha256);
      nativeOperatorStorage(input.operatorDelivery, "write");
    }
    let academyBrowser;
    if (input.academyBrowser !== undefined) {
      phase = "academy-host-admission";
      if (!input.privateOci || input.releaseId !== process.env.SSM_ReleaseId ||
          !/^[a-f0-9]{64}$/u.test(process.env.SSM_PacketSha256 ?? "")) throw new Error("Owned private Academy bootstrap required");
      const { runOwnedAcademyBrowser } = await import("../../../scripts/release-qualification/private-ec2-academy-browser.mjs");
      academyBrowser = await runOwnedAcademyBrowser({ base, input, checkpoint: value => { phase = value; } });
      phase = "academy-release-runtime";
    }
    const value = startHost(base, input);
    if (academyBrowser) value.academyBrowser = academyBrowser;
    if (input.nativeOperators === true) value.acceptance.operatorEvidence = await retainNativeOperatorEvidence(base, input, value);
    const carrier = JSON.stringify(value) + "\n";
    if (input.privateOci && Buffer.byteLength(carrier) >= 24_000) throw new Error("SSM host receipt exceeds carrier bounds");
    process.stdout.write(carrier);
  } catch {
    process.stderr.write(`Ephemeral host bootstrap failed${phase ? ` (${phase})` : ""}\n`);
    process.exitCode = 1;
  }
}
