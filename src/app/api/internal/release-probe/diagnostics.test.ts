import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import pg from "pg";
import { VERCEL_PROJECT_BINDINGS } from "@/lib/env/application-environment.mjs";
import { RELEASE_FEATURE_CONTROL_NAMES } from "@/lib/api-integration/release-feature-controls";
import { closePrivateDbPool } from "@/lib/private-db/client";
import { readFrontendDatabaseUrl } from "@/lib/env/frontend-postgres-url";
import { readProductionPostgresPool } from "@/lib/private-db/production-postgres-pool";
import { RELEASE_FEATURE_CONTROL_NAMES as controlNames } from "@/lib/api-integration/release-feature-controls";
import { validateBackupValidationConfig } from "@/lib/backup-validation/config";
import { authenticateP600Diagnostics, runP600Diagnostics } from "@/lib/private-db/p600-probe-diagnostics";

import { createPostgresRelayStream } from "@/lib/private-db/postgres-relay-stream";

const secret = "a".repeat(64);
const challenge = "c".repeat(64);
const hostname = "postgres.production.lashher.internal";
const database = "lash_her_frontend_production";
const user = database + "_runtime";
const url = `postgresql://${user}:synthetic-private-password@${hostname}/${database}?sslmode=verify-full&channel_binding=require`;
const inherited = "postgresql://neon_reader:synthetic-inherited@ep-legacy.example.invalid/neondb?sslmode=require";
const env = {
  ...Object.fromEntries(RELEASE_FEATURE_CONTROL_NAMES.map(name => [name, "false"])),
  NODE_ENV: "test" as const, APP_ENV: "production", VERCEL: "1", VERCEL_ENV: "production", VERCEL_TARGET_ENV: "production",
  APP_VERCEL_TEAM_ID: VERCEL_PROJECT_BINDINGS.teamId, VERCEL_PROJECT_ID: VERCEL_PROJECT_BINDINGS.productionProjectId,
  VERCEL_GIT_COMMIT_SHA: "d".repeat(40), LASH_RELEASE_PROBE_SECRET: secret,
  LASH_RELEASE_PROBE_DIAGNOSTICS: "p600-v1", PRODUCTION_POSTGRES_RELAY_PROOF: "b".repeat(64),
  PRODUCTION_POSTGRES_CA_PEM: "-----BEGIN CERTIFICATE-----\nsynthetic",
  API_GATEWAY_PRODUCTION_ORIGIN: "https://api.lashher.com", DATABASE_URL: inherited,
  PRODUCTION_POSTGRES_DATABASE_URL: url,
  FRONTEND_WRITER_ADMISSION_MODE: "enforce", FRONTEND_WRITER_ADMISSION_DATABASE_URL: url,
  FRONTEND_WRITER_PRODUCER_SHA256: "e".repeat(64),
  FRONTEND_WRITER_ADMISSION_TARGET_JSON: JSON.stringify({
    environment: "production", host: hostname, database, user, port: 5432, serverMajor: 18, targetSha256: "f".repeat(64),
  }),
};

function request(overrides: Record<string, string> = {}, method = "GET") {
  return new Request("https://protected.invalid/release-probe", { method, headers: {
    "authorization": `Bearer ${secret}`, "x-lash-release-challenge": challenge, "x-lash-release-diagnostics": "p600-v1",
    "x-lash-release-mode": "p600-production-postgres",
    ...overrides,
  } });
}

test("diagnostic authorization requires deployment opt-in, GET, bounded expiry, exact bearer and challenge", () => {
  const now = Date.now();
  const valid = { ...env, LASH_RELEASE_PROBE_EXPIRES_AT: String(now + 50_000) };
  assert.equal(authenticateP600Diagnostics(request(), valid, now), challenge);
  for (const invalid of [
    request({ authorization: "" }), request({ authorization: `Bearer ${"2".repeat(64)}` }),
    request({ "x-lash-release-diagnostics": "" }), request({ "x-lash-release-challenge": "invalid" }), request({}, "HEAD"),
  ]) assert.equal(authenticateP600Diagnostics(invalid, valid, now), null);
  for (const invalid of [
    { LASH_RELEASE_PROBE_DIAGNOSTICS: "" }, { LASH_RELEASE_PROBE_EXPIRES_AT: String(now) },
    { LASH_RELEASE_PROBE_EXPIRES_AT: String(now + 3_600_001) },
  ]) assert.equal(authenticateP600Diagnostics(request(), { ...valid, ...invalid }, now), null);
});

test("the actual probe keeps ordinary responses and reports only its last authenticated diagnostic stage", async t => {
  const runtimeEnv: NodeJS.ProcessEnv = { ...env, LASH_RELEASE_PROBE_EXPIRES_AT: String(Date.now() + 50_000) };
  t.mock.property(process, "env", runtimeEnv);
  const leaked = "fixture-do-not-emit-dsn-key-or-relay-message";
  let fail: "connect" | "target" | "ledger" | null = null;
  const queries: string[] = [];
  const connect = t.mock.method(pg.Pool.prototype, "connect", async function (this: pg.Pool) {
    const poolOptions = this as unknown as { options: { host: string; database: string; user: string } };
    assert.equal(poolOptions.options.host, hostname);
    assert.equal(poolOptions.options.database, database);
    assert.equal(poolOptions.options.user, user);
    if (fail === "connect") throw new Error(leaked);
    const client = {
      async query(config: { text: string } | string) {
        const sql = typeof config === "string" ? config : config.text;
        queries.push(sql);
        if (sql.includes("AS verified")) return { rows: [{ verified: fail !== "target" }] };
        if (sql.includes("FROM public.checkout_orders") && fail === "ledger") throw new Error(leaked);
        return { rows: [] };
      },
      release() {},
    };
    return client;
  });
  const { GET, HEAD } = await import("./route");
  try {
    assert.equal(HEAD().status, 405);
    assert.deepEqual(await (await GET(request({ authorization: `Bearer ${"2".repeat(64)}` }))).json(),
      { error: "Unauthorized" });
    assert.deepEqual(await (await GET(request({ "x-lash-release-challenge": "" }))).json(),
      { error: "Invalid challenge" });
    const cases: Array<[Partial<NodeJS.ProcessEnv>, string]> = [
      [{ VERCEL_TARGET_ENV: "" }, "CONNECTOR_DATABASE_URL"],
      [{ API_GATEWAY_PRODUCTION_ORIGIN: "https://other.invalid/path" }, "GATEWAY_ORIGIN"],
      [{ FRONTEND_WRITER_ADMISSION_DATABASE_URL: "https://wrong.invalid" }, "WRITER_BINDING"],
      [{ PRODUCTION_POSTGRES_CA_PEM: "-----BEGIN CERTIFICATE-----\\nsynthetic" }, "CONNECTOR_CA"],
      [{ PRODUCTION_POSTGRES_DATABASE_URL: url + "&sslmode=verify-full" }, "CONNECTOR_DATABASE_URL"],
      [{ PRODUCTION_POSTGRES_DATABASE_URL: inherited }, "CONNECTOR_DATABASE_URL"],
      [{ PRODUCTION_POSTGRES_DATABASE_URL: "" }, "CONNECTOR_DATABASE_URL"],
      [{ PRODUCTION_POSTGRES_RELAY_PROOF: "" }, "CONNECTOR_DATABASE_URL"],
      [{ VERCEL: "" }, "CONNECTOR_DATABASE_URL"],
    ];
    const report = async (response: Response, stage: string, ok = false) => {
      assert.equal(response.status, ok ? 200 : 503);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const contents = await response.text();
      assert.ok(!contents.includes(leaked) && !contents.includes(secret) && !contents.includes(url));
      assert.deepEqual(JSON.parse(contents), {
        version: 1, status: "P600_PROBE_DIAGNOSTIC", stage, ok,
        challengeSha256: createHash("sha256").update(challenge).digest("hex"),
      });
    };
    for (const [replace, stage] of cases) {
      Object.assign(runtimeEnv, replace);
      await report(await GET(request()), stage);
      Object.assign(runtimeEnv, env);
    }
    assert.equal(connect.mock.callCount(), 0);

    fail = "connect";
    await report(await GET(request()), "CONNECT_OR_BEGIN");
    fail = "target";
    await report(await GET(request()), "READONLY_TARGET");
    fail = "ledger";
    await report(await GET(request()), "LEDGER_READ");
    assert.ok(queries.some(sql => /^begin read only/i.test(sql)));
    assert.ok(queries.some(sql => /rollback/i.test(sql)));
    fail = null;
    await report(await GET(request()), "COMPLETE", true);

    const normal = await GET(request({ "x-lash-release-diagnostics": "" }));
    assert.equal(normal.status, 200);
    assert.equal((await normal.json()).status, "FRONTEND_PRODUCTION_POSTGRES_PROBE_PASS");
    fail = "connect";
    runtimeEnv.LASH_RELEASE_PROBE_DIAGNOSTICS = "";
    const disabled = await GET(request());
    assert.equal(disabled.status, 503);
    assert.deepEqual(await disabled.json(), { error: "Release probe failed" });
  } finally {
    await closePrivateDbPool();
  }
});

test("isolated qualification requires a bounded fixture CA, closed producer and matching source", async t => {
  const targetSha256 = createHash("sha256").update("isolated-p600-v1\n" + env.PRODUCTION_POSTGRES_CA_PEM).digest("hex");
  const runtime: NodeJS.ProcessEnv = {
    ...env, ...Object.fromEntries(controlNames.map(name => [name, "false"])),
    INTEGRATION_COMMUNITY_MEDIA_ENABLED: "false", P600_POSTGRES_ISOLATED_QUALIFICATION: "true",
    API_GATEWAY_PRODUCTION_ORIGIN: "https://api-p600.lashher.com",
    FRONTEND_WRITER_ADMISSION_TARGET_JSON: JSON.stringify({ ...JSON.parse(env.FRONTEND_WRITER_ADMISSION_TARGET_JSON), targetSha256 }),
    LASH_RELEASE_PROBE_EXPIRES_AT: String(Date.now() + 50_000),
  };
  assert.ok(readProductionPostgresPool(url, runtime));
  for (const override of [
    { API_GATEWAY_PRODUCTION_ORIGIN: env.API_GATEWAY_PRODUCTION_ORIGIN },
    { P600_POSTGRES_ISOLATED_QUALIFICATION: undefined }, { P600_POSTGRES_ISOLATED_QUALIFICATION: "false" },
    { PRODUCTION_POSTGRES_CA_PEM: env.PRODUCTION_POSTGRES_CA_PEM + "wrong" },
    { FRONTEND_WRITER_ADMISSION_TARGET_JSON: env.FRONTEND_WRITER_ADMISSION_TARGET_JSON },
    { FRONTEND_WRITER_ADMISSION_MODE: "off" }, { FRONTEND_WRITER_ADMISSION_DATABASE_URL: inherited },
    { INTEGRATION_COMMUNITY_MEDIA_ENABLED: "true" }, { INTEGRATION_CHECKOUT_ENABLED: "true" },
    { LASH_RELEASE_PROBE_EXPIRES_AT: "0" }, { LASH_RELEASE_PROBE_EXPIRES_AT: String(Date.now() + 4_000_000) },
  ]) assert.throws(() => readProductionPostgresPool(url, { ...runtime, ...override }));

  t.mock.property(process, "env", runtime);
  let matched = false;
  const statements: string[] = [];
  t.mock.method(pg.Pool.prototype, "connect", async () => ({
    async query(config: { text: string } | string, values?: unknown[]) {
      const text = typeof config === "string" ? config : config.text;
      statements.push(text);
      if (text.includes("AS verified")) return { rows: [{ verified: true }] };
      if (text.includes("isolated_admission_inventory")) {
        assert.deepEqual(values, [env.FRONTEND_WRITER_PRODUCER_SHA256, env.VERCEL_GIT_COMMIT_SHA, targetSha256]);
        return { rows: [{ matched }] };
      }
      return { rows: [] };
    },
    release() {},
  }));
  const { GET } = await import("./route");
  try {
    const probe = () => GET(request({ "x-lash-release-diagnostics": "" }));
    assert.equal((await probe()).status, 503);
    assert.ok(!statements.some(s => s.includes("checkout_orders")));
    matched = true;
    const response = await probe();
    assert.equal(response.status, 200);
    assert.ok(!(await response.text()).includes(env.FRONTEND_WRITER_PRODUCER_SHA256));
    assert.ok(statements.some(s => /NOT enabled AND NOT new_work AND NOT recovery/.test(s)));
    assert.ok(statements.some(s => /^begin read only/i.test(s)));
    assert.ok(!statements.some(s => /begin_operation|finish_operation/i.test(s)));
  } finally { await closePrivateDbPool(); }
});

test("relay diagnostics distinguish workload acquisition, WebSocket upgrade and PostgreSQL negotiation", async t => {
  const server = createServer();
  const ws = new WebSocketServer({ noServer: true });
  let accept = false;
  server.on("upgrade", (req, socket, head) => {
    if (accept) {
      ws.handleUpgrade(req, socket, head, () => {});
    } else {
      socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    for (const client of ws.clients) client.terminate();
    ws.close();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = `ws://127.0.0.1:${address.port}/isolated`;
  const run = (token: () => Promise<string>) => runP600Diagnostics(challenge, () =>
    new Promise<void>((_resolve, reject) => {
      const stream = createPostgresRelayStream({ endpoint, proof: "b".repeat(64), host: hostname, port: 5432 }, "production", token);
      stream.once("error", reject);
      stream.once("connect", () => stream.destroy(new Error("isolated private PostgreSQL error")));
      stream.connect(5432, hostname);
    }));
  const workload = await run(async () => { throw new Error("isolated private workload error"); });
  const denied = await run(async () => "isolated.workload.token");
  accept = true;
  const postUpgrade = await run(async () => "isolated.workload.token");
  for (const [response, stage] of [
    [workload, "WORKLOAD_IDENTITY"], [denied, "RELAY_UPGRADE"], [postUpgrade, "PG_NEGOTIATION_OR_BEGIN"],
  ] as const) {
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.stage, stage);
    assert.ok(!JSON.stringify(body).includes("isolated"));
  }
});


test("relay mode rejects an absent dedicated URL and backup validation excludes both serving databases", () => {
  assert.equal(readFrontendDatabaseUrl({ DATABASE_URL: inherited }), inherited);
  assert.equal(readFrontendDatabaseUrl(env), url);
  assert.throws(() => readFrontendDatabaseUrl({ ...env, PRODUCTION_POSTGRES_DATABASE_URL: undefined }),
    /Writable Lightsail fallback bindings refused/);
  const verificationEnv = { DATABASE_URL: readFrontendDatabaseUrl(env), INHERITED_DATABASE_URL: inherited };
  for (const target of [url, inherited, `postgresql://different:synthetic@${hostname}.:5432/${database}?sslmode=require`]) {
    const result = validateBackupValidationConfig({ enabled: true, gcsBucketUri: "gs://fixture-bucket",
      restoreDatabaseUrl: target, expectedRestoreDbName: "isolated_restore" }, verificationEnv);
    assert.ok(result.errors.some(error => error.code === "RESTORE_URL_MATCHES_PRODUCTION"));
  }
  const isolated = validateBackupValidationConfig({ enabled: true, gcsBucketUri: "gs://fixture-bucket",
    restoreDatabaseUrl: "postgresql://isolated:synthetic@restore.example.invalid/isolated_restore",
    expectedRestoreDbName: "isolated_restore" }, verificationEnv);
  assert.equal(isolated.valid, true);
});
