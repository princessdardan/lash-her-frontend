import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGateway } from "../gateway/server.mjs";
import { ephemeralGatewayFetch } from "../../src/lib/api-integration/ephemeral-gateway.mjs";

test("release gateway rejects a missing client certificate and requires workload OIDC over real mutual TLS", async t => {
  const directory = mkdtempSync(join(tmpdir(), "lash-test-mtls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = name => join(directory, name);
  const ssl = (...args) => execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=offline-test-ca");
  for (const [name, extensions] of [["server", "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n"],
    ["client", "extendedKeyUsage=clientAuth\n"]]) {
    ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`, "-out", `${name}.csr`, "-subj", `/CN=offline-${name}`);
    writeFileSync(file(`${name}.ext`), extensions);
    ssl("x509", "-req", "-in", `${name}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
      "-out", `${name}.pem`, "-days", "1", "-extfile", `${name}.ext`);
  }
  const ca = readFileSync(file("ca.pem"), "utf8");
  const slug = "fixture-00000000-aaaa-bbbb-cccc-000000000000";
  const upstream = createServer({ key: readFileSync(file("server.key")), cert: readFileSync(file("server.pem")) }, (req, res) => {
    assert.equal(req.url, `/v1/courses/${slug}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ course: { slug } }));
  });
  const port = async server => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.closeAllConnections(); server.close(); });
    return server.address().port;
  };
  const upstreamPort = await port(upstream);
  const { server } = createGateway({
    issuer: "https://oidc.vercel.com/test-team", audience: "https://vercel.com/test-team",
    subject: "owner:test-team:project:test-project:environment:production", ownerId: "team_synthetic", projectId: "prj_synthetic",
    environment: "production", appEnv: "staging", publicHost: "127.0.0.1",
    courseOrigin: `https://127.0.0.1:${upstreamPort}`, tlsKeyFile: file("server.key"), tlsCertFile: file("server.pem"),
    upstreamCaFile: file("ca.pem"), ephemeralClientCaFile: file("ca.pem"), ephemeralCourseSlug: slug,
    admission: { file: file("admission.json"), releaseId: "p1-3100-2", candidateSha256: "a".repeat(64) },
  }, { verify: async token => {
    if (token !== "test-oidc-token") throw new Error("Invalid mocked workload claim");
    return { projectId: "prj_synthetic" };
  } });
  const gatewayPort = await port(server);
  const path = `/course/v1/courses/${slug}`;
  await assert.rejects(new Promise((resolve, reject) => {
    const call = request({ hostname: "127.0.0.1", port: gatewayPort, ca, path, headers: { host: "127.0.0.1" } }, resolve);
    call.on("error", reject);
    call.end();
  }), /certificate required|socket hang up|alert handshake failure/iu);
  const send = ephemeralGatewayFetch({ gatewayIp: "127.0.0.1", slug, ca, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    clientCert: readFileSync(file("client.pem"), "utf8") }, readFileSync(file("client.key")).toString("base64"),
  (options, callback) => request({ ...options, port: gatewayPort, headers: { ...options.headers, host: "127.0.0.1" } }, callback));
  const url = `https://127.0.0.1${path}`;
  assert.equal((await send(url)).status, 401);
  const response = await send(url, { headers: { "x-lash-workload-token": "test-oidc-token" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { course: { slug } });
  await assert.rejects(send(`${url}/checkout`), /route refused/u);
});
