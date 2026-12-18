import { createPrivateKey, X509Certificate } from "node:crypto";
import { request } from "node:https";
import { ephemeralFrontend, ephemeralFrontendActive, ephemeralVercelIdentity } from "../env/ephemeral-frontend.mjs";

export function ephemeralGatewayFetch(profile, clientKey, connect = request) {
  const path = `/course/v1/courses/${profile.slug}`;
  const key = Buffer.from(clientKey ?? "", "base64");
  if (!new X509Certificate(profile.clientCert).checkPrivateKey(createPrivateKey(key))) throw new Error("Ephemeral gateway client identity refused");
  return (input, options = {}) => new Promise((resolve, reject) => {
    const url = input instanceof URL ? input.href : input;
    if (!ephemeralFrontendActive(profile) || url !== `https://${profile.gatewayIp}${path}` ||
      (options.method ?? "GET") !== "GET" || options.body) throw new Error("Ephemeral gateway route refused");
    const headers = new Headers(options.headers);
    const outbound = { accept: "application/json" };
    for (const name of ["x-lash-workload-token", "x-request-id"]) {
      if (headers.has(name)) outbound[name] = headers.get(name);
    }
    const req = connect({ hostname: profile.gatewayIp, path, method: "GET", ca: profile.ca, cert: profile.clientCert, key,
      rejectUnauthorized: true, agent: false, headers: outbound,
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    }, res => {
      const chunks = [];
      let size = 0;
      res.on("data", chunk => {
        size += chunk.length;
        if (size > 131_072) {
          res.destroy(new Error("Ephemeral upstream reply refused"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", reject);
      res.on("end", () => {
        try {
          const responseHeaders = new Headers();
          for (const name of ["content-type", "x-request-id", "retry-after"]) {
            if (typeof res.headers[name] === "string") responseHeaders.set(name, res.headers[name]);
          }
          resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: responseHeaders }));
        } catch (err) { reject(err); }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

export function selectedEphemeralGateway(env = process.env) {
  if (!ephemeralFrontendActive() || !ephemeralVercelIdentity(env)) throw new Error("Ephemeral frontend runtime identity refused");
  return ephemeralGatewayFetch(ephemeralFrontend, env.EPHEMERAL_TLS_CLIENT_KEY);
}
