import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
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
  const courseId = "e24b85c9-b905-4369-85ea-68cb8598bf72";
  const userId = "a02abfb0-3a67-4eb9-95ab-bd96f381cf45";
  const learnerKey = "a".repeat(64), memberKey = "b".repeat(64), launchNonce = "c".repeat(32);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const releaseId = "p1-3100-2", candidateSha256 = "a".repeat(64);
  const admissionPath = file("admission.json");
  const admission = { version: 1, environment: "staging", releaseId, candidateSha256,
    actionId: "ephemeral-test", newWork: false, recovery: false };
  writeFileSync(admissionPath, JSON.stringify(admission));
  let enrolled = false;
  const seen = [];
  const upstream = createServer({ key: readFileSync(file("server.key")), cert: readFileSync(file("server.pem")) }, async (req, res) => {
    const respond = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.url === `/v1/courses/${slug}`) return respond(200, { course: { slug } });
    seen.push(`${req.method} ${req.url}`);
    const [header, claims, signature] = req.headers.authorization.slice(7).split(".");
    const community = req.url === "/v1/spaces";
    const profile = JSON.parse(Buffer.from(claims, "base64url"));
    assert.equal(profile.sub, userId);
    assert.equal(profile.aud, community ? "lash-her-community-api:member" : "lash-her-course-api:learner");
    assert.equal(signature, createHmac("sha256", community ? memberKey : learnerKey).update(`${header}.${claims}`).digest("base64url"));
    if (community) return respond(200, { spaces: enrolled ? [{ courseId }] : [], next: null });
    if (req.method === "POST") {
      assert.equal(req.url, `/v1/student/courses/${courseId}/enrollments`);
      const key = `acceptance-${launchNonce}`;
      assert.equal(req.headers["x-idempotency-key"], key);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { idempotencyKey: key });
      respond(enrolled ? 200 : 201, { courseId, source: "free", status: "active", enrollmentId: "test", idempotentReplay: enrolled });
      enrolled = true;
      return;
    }
    assert.equal(req.url, `/v1/student/courses/${courseId}`);
    if (!enrolled) return respond(403, { error: { code: "ACTIVE_ENROLLMENT_REQUIRED" } });
    return respond(200, { course: { id: courseId } });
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
    courseOrigin: `https://127.0.0.1:${upstreamPort}`, communityOrigin: `https://127.0.0.1:${upstreamPort}`,
    tlsKeyFile: file("server.key"), tlsCertFile: file("server.pem"),
    upstreamCaFile: file("ca.pem"), ephemeralClientCaFile: file("ca.pem"), ephemeralCourseSlug: slug,
    admission: { file: admissionPath, releaseId, candidateSha256 },
    ephemeralAcceptance: { courseId, userId, learnerKey, memberKey, launchNonce, expiresAt },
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
  const send = ephemeralGatewayFetch({ gatewayIp: "127.0.0.1", slug, ca, expiresAt, acceptance: true,
    clientCert: readFileSync(file("client.pem"), "utf8") }, readFileSync(file("client.key")).toString("base64"),
  (options, callback) => request({ ...options, port: gatewayPort, headers: { ...options.headers, host: "127.0.0.1" } }, callback));
  const url = `https://127.0.0.1${path}`;
  assert.equal((await send(url)).status, 401);
  const response = await send(url, { headers: { "x-lash-workload-token": "test-oidc-token" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { course: { slug } });
  await assert.rejects(send(`${url}/checkout`), /route refused/u);
  const acceptance = "https://127.0.0.1/ephemeral/acceptance";
  const { tsImport } = await import("tsx/esm/api");
  await import("../../scripts/register-server-only-test.mjs");
  const { createApplicationTokenIssuer } = await tsImport("../../src/lib/api-integration/application-jwt.ts", import.meta.url);
  const issue = createApplicationTokenIssuer({ getEnvironment: () => ({
    COURSE_LEARNER_JWT_CURRENT_SECRET: learnerKey, COMMUNITY_MEMBER_JWT_CURRENT_SECRET: memberKey,
  }) });
  const headers = (profile, customerId = userId) => ({ "x-lash-workload-token": "test-oidc-token",
    authorization: `Bearer ${issue({ profile, customerId })}` });
  assert.equal((await send(`${acceptance}/course`)).status, 401);
  assert.equal((await send(`${acceptance}/course`, { headers: headers("community-member") })).status, 403);
  assert.equal((await send(`${acceptance}/course`, { headers: headers("course-learner", courseId) })).status, 403);
  assert.deepEqual(seen, []);
  async function step(path, status, body, method = "GET") {
    const response = await send(`${acceptance}/${path}`, { headers: headers(path === "community" ? "community-member" : "course-learner"), method });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("x-lash-ephemeral-launch"), launchNonce);
    assert.deepEqual(await response.json(), body);
  }
  const enrollment = { courseId, source: "free", status: "active", enrollmentId: "test" };
  await step("course", 403, { error: { code: "ACTIVE_ENROLLMENT_REQUIRED" } });
  await step("community", 200, { spaces: [], next: null });
  await step("enroll", 201, { ...enrollment, idempotentReplay: false }, "POST");
  await step("course", 200, { course: { id: courseId } });
  await step("community", 200, { spaces: [{ courseId }], next: null });
  await step("enroll", 200, { ...enrollment, idempotentReplay: true }, "POST");
  const count = seen.length;
  writeFileSync(admissionPath, JSON.stringify({ ...admission, newWork: true }));
  const write = { headers: headers("course-learner"), method: "POST" };
  assert.equal((await send(`${acceptance}/enroll`, write)).status, 403);
  await assert.rejects(send(`${acceptance}/enroll?course=other`, write), /route refused/u);
  assert.equal(seen.length, count);
});
