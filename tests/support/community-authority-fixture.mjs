import assert from "node:assert/strict";
import { createServer, request as requestCourse } from "node:http";
import { pipeline } from "node:stream/promises";

let outage = false;
function reportAuthorityTiming(start, status) {
  if (process.env.COMMUNITY_E2E_ACADEMY_PROFILE !== "1") return;
  const elapsedMs = Math.round(performance.now() - start);
  if (status >= 500 || elapsedMs >= 750) console.error(JSON.stringify({ phase: "course-entitlement-relay", status, elapsedMs }));
}
const server = createServer(async (request, response) => {
  const start = performance.now();
  try {
    if (
      request.method === "PUT" &&
      ["/fixture/online", "/fixture/offline"].includes(request.url)
    ) {
      outage = request.url.endsWith("/offline");
      response.writeHead(204).end();
      return;
    }
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/v1/internal/community/entitlements/check");
    assert.match(
      request.headers.authorization ?? "",
      /^Bearer [A-Za-z0-9._-]+$/u,
    );
    if (outage) {
      // Let Community hit its own 1.5-second deadline.
      request.resume();
      const timer = setTimeout(() => response.writeHead(503).end(), 5_000);
      response.once("close", () => clearTimeout(timer));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = await new Promise((resolve, reject) => {
      const requestId = request.headers["x-request-id"];
      const upstream = requestCourse("http://127.0.0.1:4107" + request.url, {
        method: "POST",
        headers: {
          authorization: request.headers.authorization,
          "content-type": "application/json",
          ...(requestId ? { "x-request-id": requestId } : {}),
        },
        signal: AbortSignal.timeout(2_000),
      }, resolve);
      upstream.once("error", reject);
      upstream.end(Buffer.concat(chunks));
    });
    const status = result.statusCode ?? 502;
    response.writeHead(status, {
      "content-type": result.headers["content-type"] ?? "application/json",
    });
    await pipeline(result, response);
    reportAuthorityTiming(start, status);
  } catch {
    if (!response.headersSent && !response.destroyed) response.writeHead(502).end();
    else response.destroy();
    reportAuthorityTiming(start, 502);
  }
});
server.listen(4109, "127.0.0.1", () =>
  console.log("Community authority fixture on 127.0.0.1:4109"),
);
