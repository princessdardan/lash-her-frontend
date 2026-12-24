import assert from "node:assert/strict";
import { test } from "node:test";
import { privateQualificationSourceApi, privateSourceFailureCategory, privateSourceFailureDiagnostic } from "./release-source-authority.mjs";

const base = "/repos/princessdardan/lash-her-frontend";
const main = base + "/branches/main";
const tree = base + "/git/trees/" + "1".repeat(40);
const workflow = base + "/contents/.github/workflows/ci.yml?ref=" + "2".repeat(40);
const ci = base + "/actions/runs/123/attempts/1/jobs?per_page=20";
const available = () => Response.json({ok: true});
const status = (code, headers) => new Response("example server response", {status:code,headers});

function transport(responses) {
  const calls = [], pauses = [];
  const now = 1_900_000_000_000;
  const api = privateQualificationSourceApi("synthetic", async (url, request) => {
    assert.equal(request.method,"GET");
    assert.equal(request.redirect,"error");
    assert.equal(new URL(url).origin,"https://api.github.com");
    assert.ok(request.signal instanceof AbortSignal);
    calls.push(url);
    const reply = responses.shift();
    if (reply instanceof Error) throw reply;
    assert.ok(reply,"Unexpected GitHub request");
    return reply;
  }, {now: () => now, pause: async delay => pauses.push(delay)});
  return {api,calls,pauses};
}

test("private source GET retries recognized transport errors and explicit transient HTTP statuses within one budget", async () => {
  const lostConnection = new TypeError("private fixture details", {cause:{code:"ECONNRESET"}});
  const {api,calls,pauses} = transport([lostConnection,status(503),available()]);
  assert.deepEqual(await api(main),{ok:true});
  assert.equal(calls.length,3);
  assert.deepEqual(pauses,[500,1000]);
  const exhausted = transport([status(502),status(504),status(500)]);
  await assert.rejects(exhausted.api(main), error => privateSourceFailureCategory(error)==="service-unavailable" &&
    privateSourceFailureDiagnostic(error)==="service-unavailable, HTTP 500" && !error.message.includes("example server response"));
  assert.equal(exhausted.calls.length,3);
});

test("rate waits use bounded provider timing and ordinary permission failures never retry", async () => {
  for (const code of [403,429]) {
    const limited = transport([status(code,{"retry-after":"2"}),available()]);
    await limited.api(main);
    assert.deepEqual(limited.pauses,[2000]);
  }
  const reset = transport([status(403,{"x-ratelimit-remaining":"0","x-ratelimit-reset":"1900000003","retry-after":"1"}),available()]);
  await reset.api(main);
  assert.deepEqual(reset.pauses,[3000]);
  for (const response of [status(429),status(429,{"retry-after":"60"}),status(429,{"retry-after":"invalid"}),
    status(403,{"x-ratelimit-remaining":"0","x-ratelimit-reset":"1900000060","retry-after":"2"})]) {
    const limited = transport([response]);
    await assert.rejects(limited.api(main),error=>privateSourceFailureCategory(error)==="rate-limit");
    assert.equal(limited.calls.length,1);
    assert.deepEqual(limited.pauses,[]);
  }
  for (const code of [301,401,403,404]) {
    const denied = transport([status(code)]);
    await assert.rejects(denied.api(main),error=>privateSourceFailureCategory(error)==="http-status" &&
      privateSourceFailureDiagnostic(error)===`http-status, HTTP ${code}`);
    assert.equal(denied.calls.length,1);
  }
});

test("invalid response, validation and TLS evidence failures are never retried", async () => {
  for (const response of [new Response("not JSON"),new Response("x".repeat(2 * 1024 * 1024 + 1))]) {
    const {api,calls} = transport([response]);
    await assert.rejects(api(main),error=>privateSourceFailureCategory(error)==="invalid-response");
    assert.equal(calls.length,1);
  }
  const tls = transport([new TypeError("fixture transport error",{cause:{code:"CERT_HAS_EXPIRED"}})]);
  await assert.rejects(tls.api(main),error=>privateSourceFailureCategory(error)==="transport");
  assert.equal(tls.calls.length,1);
  assert.equal(privateSourceFailureCategory(new Error("private validation failure")),"validation");
  assert.equal(privateSourceFailureDiagnostic(new Error("private validation failure")),"validation");
});

test("qualified immutable reads are shared, while main, run and approval reads stay fresh", async () => {
  const pr = base + "/pulls/88";
  const {api,calls} = transport([
    Response.json({tree:[]}),Response.json({sha:"immutable"}),
    Response.json({sha:"old"}),Response.json({sha:"new"}),Response.json({attempt:1}),Response.json({attempt:2}),
    Response.json({merged:true}),Response.json({merged:false}),
  ]);
  const [first, second] = await Promise.all([api(tree),api(tree)]);
  first.tree.push("mutation");
  assert.deepEqual(second.tree,[]);
  assert.deepEqual((await api(tree)).tree,[]);
  assert.deepEqual(await api(workflow),await api(workflow));
  assert.notDeepEqual(await api(main),await api(main));
  assert.notDeepEqual(await api(ci),await api(ci));
  assert.notDeepEqual(await api(pr),await api(pr));
  assert.equal(calls.length,8);
  await assert.rejects(api(base + "/../lash-her-other/branches/main"),error=>privateSourceFailureCategory(error)==="request-scope");
  assert.equal(calls.length,8);
});
