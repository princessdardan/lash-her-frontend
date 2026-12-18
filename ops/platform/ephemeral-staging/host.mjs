import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID, generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync, chownSync, copyFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { privateTlsPolicies } from "../configuration.mjs";
import { courseHarnessAuth, disabledCourseWorkerEnvironment, phase2Workers } from "../phase2-harness-profile.mjs";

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

export function composeOverride() {
  const services = Object.fromEntries(workers.map(name => {
    const platform = name.split("-")[0];
    return [name, { environment: { NODE_ENV: "development" }, networks: { [`${platform}_database`]: {} } }];
  }));
  for (const name of platforms) {
    services[`${name}-db`] = {
      image: postgresImage, user: "999:999", cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"],
      tmpfs: ["/var/lib/postgresql:rw,uid=999,gid=999"], mem_limit: "640m",
      env_file: [{ path: `\${RELEASE_DIR}/${name}-db.env`, format: "raw" }],
      networks: { [`${name}_database`]: { aliases: ["postgres"] } },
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

export function startHost(base, input, { execute = run, setOwner = chownSync } = {}) {
  const { releaseId, launchNonce, candidateSha256, gatewayIp, expiresAt, settings, artifacts, frontendCommit, clientRequest } = input;
  const acceptance = input.acceptance === true;
  const signing = input.acceptanceSigning;
  const images = Object.fromEntries(Object.entries(artifacts).map(([key, artifact]) => [key, artifact.image]));
  if (!/^p1-[1-9][0-9]{0,19}-[1-9][0-9]{0,19}$/u.test(releaseId) || !/^[a-f0-9]{64}$/u.test(candidateSha256) ||
    !/^[a-f0-9]{40}$/u.test(frontendCommit) || !isIPv4(gatewayIp) || !(Date.parse(expiresAt) > Date.now() + 120_000) ||
    typeof clientRequest !== "string" || !/^-----BEGIN CERTIFICATE REQUEST-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE REQUEST-----\n?$/u.test(clientRequest) ||
    clientRequest.length > 4096 || (acceptance && (!/^[a-f0-9]{32}$/u.test(launchNonce ?? "") ||
      ![signing?.learner, signing?.member].every(key => typeof key === "string" && /^[a-f0-9]{64}$/u.test(key)) ||
      signing.learner === signing.member)) ||
    Object.keys(images).length !== Object.keys(imageVariables).length ||
    !Object.keys(imageVariables).every(key => imagePattern.test(images[key]) &&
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
  const compose = (...args) => execute("docker", ["compose", "--project-name", project, "--env-file", join(directory, "compose.env"),
    "-f", join(archive, "compose.yaml"), "-f", join(directory, "compose.override.json"), "--profile", "migration-inspection", ...args], { env });
  const openssl = (...args) => execute("openssl", args, { cwd: directory });
  write("compose.env", "");
  write("compose.override.json", composeOverride());
  mkdirSync(join(directory, "admission"));
  chmodSync(join(directory, "admission"), 0o755);
  for (const name of ["gateway", "course", "community"]) {
    const path = join(directory, "tls", name);
    mkdirSync(path, { recursive: true });
    chmodSync(path, 0o755);
  }
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", "tls/ca-key.pem", "-out", "tls/ca.pem",
    "-subj", `/CN=${releaseId}`, "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign");
  chmodSync(join(directory, "tls/ca.pem"), 0o644);
  for (const [name, host] of [["gateway", gatewayIp], ["course", "course-tls"], ["community", "community-tls"]]) {
    const path = `tls/${name}`;
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${path}/key.pem`, "-out", `${path}/request.csr`, "-subj", `/CN=${host}`);
    write(`${path}/extensions.cnf`, `subjectAltName=${name === "gateway" ? "IP" : "DNS"}:${host}\nextendedKeyUsage=serverAuth\n`);
    openssl("x509", "-req", "-in", `${path}/request.csr`, "-CA", "tls/ca.pem", "-CAkey", "tls/ca-key.pem", "-CAcreateserial",
      "-days", "1", "-out", `${path}/cert.pem`, "-extfile", `${path}/extensions.cnf`);
    setOwner(join(directory, path, "key.pem"), 65532, 65532);
    chmodSync(join(directory, path, "cert.pem"), 0o644);
  }
  copyFileSync(join(directory, "tls/ca.pem"), join(directory, "tls/gateway/ca.pem"));
  chmodSync(join(directory, "tls/gateway/ca.pem"), 0o644);
  copyFileSync(join(directory, "tls/ca.pem"), join(directory, "tls/gateway/client-ca.pem"));
  chmodSync(join(directory, "tls/gateway/client-ca.pem"), 0o644);
  write("tls/client.csr", clientRequest, 0o600);
  write("tls/client.ext", "extendedKeyUsage=critical,clientAuth\nkeyUsage=critical,digitalSignature\n", 0o600);
  openssl("x509", "-req", "-in", "tls/client.csr", "-CA", "tls/ca.pem", "-CAkey", "tls/ca-key.pem", "-CAcreateserial",
    "-days", "1", "-out", "tls/client.pem", "-extfile", "tls/client.ext");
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
  const passwords = Object.fromEntries(platforms.map(name => [name, { admin: secret(), runtime: secret() }]));
  for (const name of platforms) envFile(`${name}-db.env`, { POSTGRES_PASSWORD: passwords[name].admin, POSTGRES_DB: databaseName(name) });
  const database = (name, role) => `postgresql://${role === "admin" ? "postgres" : "fixture_runtime"}:${passwords[name][role]}@postgres:5432/${databaseName(name)}?sslmode=disable`;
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
  for (const { image, source, sourceRepository } of Object.values(artifacts)) {
    execute("docker", ["pull", "--platform", "linux/amd64", image], { env });
    const [loaded] = JSON.parse(execute("docker", ["image", "inspect", image], { env }));
    if (loaded?.Os !== "linux" || loaded.Architecture !== "amd64" || !loaded.RepoDigests?.includes(image) ||
      loaded.Config?.Labels?.["com.lashher.source.repository"] !== sourceRepository ||
      loaded.Config?.Labels?.["com.lashher.source.revision"] !== source) throw new Error("Pinned artifact producer identity refused");
  }
  execute("docker", ["pull", "--platform", "linux/amd64", postgresImage], { env });
  compose("up", "--pull", "never", "-d", "--wait", "--wait-timeout", "130", ...platforms.map(name => `${name}-db`));
  const sql = (name, statement) => compose("exec", "-T", `${name}-db`, "psql", "-U", "postgres", "-d", databaseName(name),
    "-v", "ON_ERROR_STOP=1", "-Atc", statement);
  const migrations = {};
  for (const [name, component] of [["course", "courseMigration"], ["community", "communityMigration"], ["frontend", "frontendMigration"]]) {
    const migrationEnv = `${name}-migration.env`;
    envFile(migrationEnv, { NODE_ENV: "test", OWNED_RECOVERY_FIXTURE: "1", TEST_DATABASE_URL: database(name, "admin"),
      EPHEMERAL_FRONTEND_COMMIT: frontendCommit });
    const script = name === "frontend" ? "ephemeral-staging/frontend-fixture.mjs" : "harness/owned-image-migrate.mjs";
    const result = JSON.parse(execute("docker", ["run", "--rm", "--pull=never", "--network", `${project}_${name}_database`,
      "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges:true", "--env-file", join(directory, migrationEnv),
      "--mount", `type=bind,source=${join(archive, script)},target=/app/fixture.mjs,readonly`, images[component], "node", "/app/fixture.mjs"], { env }));
    if (result.status !== "OWNED_PUBLISHED_SQL_APPLIED_ONCE" || result.database !== databaseName(name) ||
      !Number.isSafeInteger(result.applied) || result.applied < 1) throw new Error("Synthetic migration receipt refused");
    migrations[name] = { image: images[component], applied: result.applied };
    if (name !== "frontend") sql(name, `CREATE ROLE fixture_runtime LOGIN PASSWORD '${passwords[name].runtime}';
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
  try {
    compose("up", "--pull", "never", "-d", "--wait", "--wait-timeout", "160", ...liveServices);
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
  return { releaseId, candidateSha256, gatewayIp, slug, ca: readFileSync(join(directory, "tls/ca.pem"), "utf8"),
    clientCert: readFileSync(join(directory, "tls/client.pem"), "utf8"),
    ...(acceptance ? { acceptance: { courseId, userId, migrations, workers: acceptanceWorkers } } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const base = "/var/lib/lash-her-ephemeral";
    if (process.getuid() !== 0 || process.argv.length !== 2) throw new Error("Owned AWS bootstrap required");
    const value = startHost(base, JSON.parse(readFileSync(join(base, "host-input.json"), "utf8")));
    process.stdout.write(JSON.stringify(value) + "\n");
  } catch {
    process.stderr.write("Ephemeral host bootstrap failed\n");
    process.exitCode = 1;
  }
}
