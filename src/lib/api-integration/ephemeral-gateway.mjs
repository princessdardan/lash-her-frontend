import { createPrivateKey, X509Certificate } from "node:crypto";
import { request } from "node:https";
import { ephemeralFrontend, ephemeralFrontendActive, ephemeralVercelIdentity, validateEphemeralFrontend } from "../env/ephemeral-frontend.mjs";

export function ephemeralGatewayFetch(profile, clientKey, connect = request) {
  const name = profile.version === 2 ? `p5-${validateEphemeralFrontend(profile).launchNonce}.invalid` : undefined;
  const fixturePath = `/course/v1/courses/${profile.slug}`;
  const routes = new Set([`GET ${fixturePath}`]);
  if (profile.acceptance) {
    routes.add("POST /ephemeral/acceptance/enroll");
    routes.add("GET /ephemeral/acceptance/course");
    routes.add("GET /ephemeral/acceptance/community");
  }
  const key = Buffer.from(clientKey ?? "", "base64");
  if (!new X509Certificate(profile.clientCert).checkPrivateKey(createPrivateKey(key))) throw new Error("Ephemeral gateway client identity refused");
  return (input, options = {}) => new Promise((resolve, reject) => {
    const url = new URL(input);
    const method = options.method ?? "GET", path = url.pathname;
    if (!ephemeralFrontendActive(profile) || url.href !== `https://${profile.gatewayIp}${path}` ||
      !routes.has(`${method} ${path}`) || options.body) throw new Error("Ephemeral gateway route refused");
    const headers = new Headers(options.headers);
    const outbound = { accept: "application/json" };
    if (name) outbound.host = name;
    for (const name of ["x-lash-workload-token", "x-request-id"]) {
      if (headers.has(name)) outbound[name] = headers.get(name);
    }
    if (path !== fixturePath && headers.has("authorization")) outbound.authorization = headers.get("authorization");
    // The synthetic hostname is sent only in SNI and Host. The TCP dial still
    // uses the exact IPv4 address in the immutable release profile.
    const req = connect({ hostname: profile.gatewayIp, ...(name ? { servername: name, port: 443 } : {}),
      path, method, ca: profile.ca, cert: profile.clientCert, key,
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
          for (const name of ["content-type", "x-request-id", "retry-after", "x-lash-ephemeral-launch"]) {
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
