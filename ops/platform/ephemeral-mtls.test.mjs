import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createGateway } from "../gateway/server.mjs";
import { ephemeralGatewayFetch } from "../../src/lib/api-integration/ephemeral-gateway.mjs";
import { validateEphemeralFrontend } from "../../src/lib/env/ephemeral-frontend.mjs";
import { writeFrontendProfile } from "./ephemeral-staging/frontend-build.mjs";

for (const existingHost of [false, true]) test(
  `${existingHost ? "existing-host SNI" : "legacy IPv4"} gateway requires mutual TLS and workload OIDC`,
  async t => {
  const directory = mkdtempSync(join(tmpdir(), "lash-test-mtls-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = name => join(directory, name);
  const ssl = (...args) => execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
  const launchNonce = "c".repeat(32);
  const name = `p5-${launchNonce}.invalid`;
  ssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=offline-test-ca");
  for (const [certificate, extensions] of [["server", "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n"],
    ...(existingHost ? [["gateway", `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\n`]] : []),
    ["client", "extendedKeyUsage=clientAuth\n"]]) {
    ssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", `${certificate}.key`, "-out", `${certificate}.csr`, "-subj", `/CN=offline-${certificate}`);
    writeFileSync(file(`${certificate}.ext`), extensions);
    ssl("x509", "-req", "-in", `${certificate}.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
      "-out", `${certificate}.pem`, "-days", "1", "-extfile", `${certificate}.ext`);
  }
  const ca = readFileSync(file("ca.pem"), "utf8");
  const slug = "fixture-00000000-aaaa-bbbb-cccc-000000000000";
  const courseId = "e24b85c9-b905-4369-85ea-68cb8598bf72";
  const userId = "a02abfb0-3a67-4eb9-95ab-bd96f381cf45";
  const learnerKey = "a".repeat(64), memberKey = "b".repeat(64);
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const releaseId = existingHost ? "p1-3100-1" : "p1-3100-2", candidateSha256 = "a".repeat(64);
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
  const team = existingHost ? "dardan-demiris-projects" : "test-team";
  const project = existingHost ? "lash-her-ephemeral-synthetic" : "test-project";
  const ownerId = existingHost ? "team_2Hrn5eMZyZxfAWdmYvyKi9t3" : "team_synthetic";
  const projectId = existingHost ? "prj_g0158c5rJJcTIkzxLefwE4oXBp6z" : "prj_synthetic";
  const gateway = existingHost ? "gateway" : "server";
  const config = {
    issuer: `https://oidc.vercel.com/${team}`, audience: `https://vercel.com/${team}`,
    subject: `owner:${team}:project:${project}:environment:production`, ownerId, projectId,
    environment: "production", appEnv: "staging", publicHost: existingHost ? name : "127.0.0.1",
    ...(existingHost ? { ephemeralExistingHost: true } : {}),
    courseOrigin: `https://127.0.0.1:${upstreamPort}`, communityOrigin: `https://127.0.0.1:${upstreamPort}`,
    tlsKeyFile: file(`${gateway}.key`), tlsCertFile: file(`${gateway}.pem`),
    upstreamCaFile: file("ca.pem"), ephemeralClientCaFile: file("ca.pem"), ephemeralCourseSlug: slug,
    admission: { file: admissionPath, releaseId, candidateSha256 },
    ephemeralAcceptance: { courseId, userId, learnerKey, memberKey, launchNonce, expiresAt },
  };
  const { server } = createGateway(config, { verify: async token => {
    if (token !== "test-oidc-token") throw new Error("Invalid mocked workload claim");
    return { projectId };
  } });
  const gatewayPort = await port(server);
  const path = `/course/v1/courses/${slug}`;
  await assert.rejects(new Promise((resolve, reject) => {
    const call = request({ hostname: "127.0.0.1", port: gatewayPort, ca, path,
      ...(existingHost ? { servername: name } : {}), headers: { host: config.publicHost } }, resolve);
    call.on("error", reject);
    call.end();
  }), /certificate required|socket hang up|alert handshake failure/iu);
  const clientCert = readFileSync(file("client.pem"), "utf8");
  const clientKey = readFileSync(file("client.key"));
  const pinnedIp = existingHost ? "93.184.216.34" : "127.0.0.1";
  const profile = { gatewayIp: pinnedIp, slug, ca, expiresAt, acceptance: true, clientCert,
    ...(existingHost ? { version: 2, releaseId, launchNonce, candidateSha256, frontendCommit: "e".repeat(40),
      teamId: ownerId, projectId, acceptance: { userId, courseId } } : {}) };
  const send = ephemeralGatewayFetch(profile, clientKey.toString("base64"), (options, callback) => {
    assert.equal(options.hostname, pinnedIp);
    assert.equal(options.servername, existingHost ? name : undefined);
    assert.equal(options.port, existingHost ? 443 : undefined);
    if (existingHost) assert.equal(options.headers.host, name);
    return request({ ...options, hostname: "127.0.0.1", port: gatewayPort, headers: { ...options.headers, host: config.publicHost } }, callback);
  });
  const url = `https://${pinnedIp}${path}`;
  assert.equal((await send(url)).status, 401);
  const response = await send(url, { headers: { "x-lash-workload-token": "test-oidc-token" } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { course: { slug } });
  await assert.rejects(send(`${url}/checkout`), /route refused/u);
  const acceptance = `https://${pinnedIp}/ephemeral/acceptance`;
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
  if (existingHost) {
    assert.throws(() => validateEphemeralFrontend({ ...profile, projectId: "prj_other" }), /synthetic frontend/u);
    assert.throws(() => validateEphemeralFrontend({ ...profile, releaseId: "p1-3100-2" }), /synthetic frontend/u);
    for (const gatewayIp of ["127.0.0.1", "172.16.34.50", "169.254.169.254", "100.64.1.2", "0.0.0.0", "192.0.2.5", "224.0.0.1"]) {
      assert.throws(() => validateEphemeralFrontend({ ...profile, gatewayIp }), /synthetic frontend/u);
    }
    assert.throws(() => createGateway({ ...config, tlsKeyFile: file("server.key"), tlsCertFile: file("server.pem") }), /certificate SAN/u);
    assert.throws(() => createGateway({ ...config, ownerId: "team_other" }), /synthetic gateway scope/u);
    await assert.rejects(send(`https://${name}${path}`), /route refused/u);
    const raw = options => new Promise((resolve, reject) => {
      const call = request({ hostname: "127.0.0.1", port: gatewayPort, ca, path, servername: name, cert: clientCert, key: clientKey,
        agent: false, headers: { host: name, "x-lash-workload-token": "test-oidc-token" }, ...options }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      call.on("error", reject);
      call.end();
    });
    assert.equal(await raw({ headers: { host: "wrong.invalid" } }), 421);
    assert.equal(await raw({ servername: "", checkServerIdentity: () => undefined }), 421);
    assert.equal(await raw({ servername: "wrong.invalid", checkServerIdentity: () => undefined }), 421);
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(expiresAt) });
    assert.equal(await raw({}), 403);
    await assert.rejects(send(url), /route refused/u);
  }
});

test("existing-host build requires the operator's exact reviewed IP and cannot downgrade to an ordinary profile", t => {
  const directory = mkdtempSync(join(tmpdir(), "lash-existing-host-build-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "src/lib/env"), { recursive: true });
  mkdirSync(join(directory, "ops/platform/ephemeral-staging"), { recursive: true });
  writeFileSync(join(directory, "ops/platform/ephemeral-staging/next-proxy.ts"), "// fixture\n");
  const output = join(directory, "src/lib/env/ephemeral-frontend.json");
  const settings = { vercelTarget: "dedicated-synthetic", vercelTeamId: "team_2Hrn5eMZyZxfAWdmYvyKi9t3",
    vercelTeamSlug: "dardan-demiris-projects", vercelProjectId: "prj_g0158c5rJJcTIkzxLefwE4oXBp6z",
    vercelProjectSlug: "lash-her-ephemeral-synthetic", vercelFunctionRegion: "iad1", existingHostGatewayIp: "93.184.216.34" };
  const fixtureCert = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
  const identity = { existingHost: true, releaseId: "p1-3100-1", launchNonce: "b".repeat(32), candidateSha256: "a".repeat(64),
    frontendCommit: "e".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString(), gatewayIp: settings.existingHostGatewayIp,
    slug: "fixture-00000000-aaaa-bbbb-cccc-000000000000", ca: fixtureCert, clientCert: fixtureCert, acceptance: true,
    acceptanceFixture: { courseId: "e24b85c9-b905-4369-85ea-68cb8598bf72", userId: "a02abfb0-3a67-4eb9-95ab-bd96f381cf45" } };
  for (const update of [{ existingHost: false }, { existingHost: "true" }, { existingHost: undefined },
    { gatewayIp: "1.1.1.1" }, { acceptance: false }]) {
    assert.throws(() => writeFrontendProfile(directory, { ...identity, ...update }, settings));
    assert.equal(existsSync(output), false);
  }
  assert.throws(() => writeFrontendProfile(directory, identity, { ...settings, vercelTarget: "reviewed-staging" }));
  assert.throws(() => writeFrontendProfile(directory, identity, { ...settings, existingHostGatewayIp: undefined }));
  const profile = writeFrontendProfile(directory, identity, settings);
  assert.equal(profile.version, 2);
  assert.equal(profile.gatewayIp, settings.existingHostGatewayIp);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), profile);
});
