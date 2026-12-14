import assert from "node:assert/strict";
import test from "node:test";
import { createGatewayTransport } from "@/lib/api-integration/gateway-transport";
import { RELEASE_FEATURE_CONTROL_NAMES } from "@/lib/api-integration/release-feature-controls";
import { isIntegrationFeatureEnabled, withIntegrationFeature } from "@/lib/api-integration/rollout-flags";
import { VERCEL_PROJECT_BINDINGS } from "@/lib/env/application-environment.mjs";
import { readFrontendDatabaseUrl } from "@/lib/env/frontend-postgres-url";
import { resolveWriterAdmissionConfiguration, WriterAdmissionError } from "@/lib/writer-admission/config";
import { createWriterAdmissionRunner } from "@/lib/writer-admission/runtime";

const inherited = "postgresql://neon:owned-fixture@neon.invalid/neondb";
const host = "postgres.production.lashher.internal";
const database = "lash_her_frontend_production";
const user = "lash_her_frontend_production_runtime";
const connection = `postgresql://${user}:owned-fixture@${host}/${database}?sslmode=verify-full&channel_binding=require`;
const source = "a".repeat(40);
const producer = "b".repeat(64);
const target = "c".repeat(64);
const bindings = {
  ...Object.fromEntries(RELEASE_FEATURE_CONTROL_NAMES.map(name => [name, "false"])),
  APP_ENV: "production", VERCEL: "1", VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production",
  APP_VERCEL_TEAM_ID: VERCEL_PROJECT_BINDINGS.teamId, VERCEL_PROJECT_ID: VERCEL_PROJECT_BINDINGS.productionProjectId,
  VERCEL_GIT_COMMIT_SHA: source, FRONTEND_WRITER_PRODUCER_SHA256: producer,
  FRONTEND_WRITER_ADMISSION_MODE: "enforce", DATABASE_URL: inherited,
  FRONTEND_WRITER_ADMISSION_DATABASE_URL: connection, PRODUCTION_POSTGRES_DATABASE_URL: connection,
  PRODUCTION_POSTGRES_RELAY_PROOF: "d".repeat(64), PRODUCTION_POSTGRES_CA_PEM: "-----BEGIN CERTIFICATE-----\nowned fixture",
  FRONTEND_WRITER_ADMISSION_TARGET_JSON: JSON.stringify({ environment: "production", host, database, user, port: 5432, serverMajor: 18, targetSha256: target }),
};

test("the fallback uses its dedicated Lightsail URL and exact writer identity", () => {
  assert.equal(readFrontendDatabaseUrl(bindings), connection);
  const configuration = resolveWriterAdmissionConfiguration(bindings);
  assert.ok(configuration?.connection.stream);
  assert.equal(configuration.connection.host, host);
  assert.equal(configuration.connection.ssl.rejectUnauthorized, true);
  assert.equal(configuration.connection.enableChannelBinding, true);
  assert.equal(configuration.sourceSha, source);
  assert.equal(configuration.producerSha256, producer);
  assert.equal(configuration.target.targetSha256, target);
  assert.equal(readFrontendDatabaseUrl({ DATABASE_URL: inherited }), inherited);
  assert.throws(() => readFrontendDatabaseUrl({ VERCEL: "1", DATABASE_URL: inherited }), /fallback bindings refused/);
});

test("missing bindings, unmanaged writer and non-explicit capability holds refuse before connecting", async () => {
  for (const overlay of [
    { PRODUCTION_POSTGRES_DATABASE_URL: undefined }, { PRODUCTION_POSTGRES_RELAY_PROOF: undefined },
    { PRODUCTION_POSTGRES_CA_PEM: undefined }, { FRONTEND_WRITER_ADMISSION_MODE: "off" },
    { VERCEL_TARGET_ENV: "preview" }, { APP_ENV: undefined },
    ...RELEASE_FEATURE_CONTROL_NAMES.flatMap(name => [{ [name]: undefined }, { [name]: "true" }]),
  ]) {
    const env = { ...bindings, ...overlay };
    assert.throws(() => readFrontendDatabaseUrl(env), /fallback bindings refused/);
    const run = createWriterAdmissionRunner({
      getConfiguration: () => resolveWriterAdmissionConfiguration(env),
      createClient: () => assert.fail("connected with invalid fallback settings"),
    });
    await assert.rejects(run("new-work", () => assert.fail("bypassed admission")), WriterAdmissionError);
    await assert.rejects(run("recovery", () => assert.fail("bypassed admission")), WriterAdmissionError);
  }
  for (const overlay of [{ PRODUCTION_POSTGRES_DATABASE_URL: inherited }, { FRONTEND_WRITER_ADMISSION_DATABASE_URL: inherited }]) {
    assert.throws(() => resolveWriterAdmissionConfiguration({ ...bindings, ...overlay }), WriterAdmissionError);
  }
});

test("hosted fallback refuses every Course and Community gateway call before tokens or HTTP", async t => {
  const saved = process.env;
  process.env = {
    ...saved, ...bindings, INTEGRATION_COURSE_READS_ENABLED: "true", INTEGRATION_CHECKOUT_ENABLED: "true",
    INTEGRATION_ENTITLEMENT_RECOVERY_ENABLED: "true", INTEGRATION_COMMUNITY_WRITES_ENABLED: "true",
  };
  t.after(() => { process.env = saved; });
  assert.equal(isIntegrationFeatureEnabled("courseReads"), false);
  await assert.rejects(withIntegrationFeature("checkout", () => assert.fail("processed Course checkout")));
  assert.equal(isIntegrationFeatureEnabled("entitlementRecovery"), false);
  assert.equal(isIntegrationFeatureEnabled("communityWrites"), false);
  const send = createGatewayTransport({
    origin: "https://gateway.example.test", getWorkloadToken: async () => assert.fail("read API token"),
    fetch: async () => assert.fail("called a held API"),
  });
  for (const service of ["course", "community"] as const) {
    await assert.rejects(send({ service, method: "GET", path: "/v1/courses" }), { code: "authorization" });
  }
});
