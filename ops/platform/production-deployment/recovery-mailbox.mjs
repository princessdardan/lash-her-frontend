import { createServer, request } from "node:https";
import { isIPv4 } from "node:net";
import { isDigest } from "../ephemeral-staging/policy.mjs";
import { openCheckpointCustody } from "./recovery-custody.mjs";
import { verifyRestoreCustody } from "./recovery-spool.mjs";
import { same, sha256, stableJson } from "./policy.mjs";

const path = "/v1/recovery-custody";
const maximum = 96_000;
const require = (condition, message) => { if (!condition) throw new Error(message); };
const identify = envelope => sha256(stableJson(envelope));

export function privateRecoveryAddress(address) {
  return isIPv4(address) && /^(?:10\.|172\.(?:1[6-9]|2[0-9]|3[01])\.|192\.168\.)/u.test(address);
}

function authenticate(socket, fingerprint) {
  const peer = socket.getPeerCertificate();
  require(socket.authorized === true && peer?.raw && sha256(peer.raw) === fingerprint,
    "Exact recovery mailbox TLS peer required");
}

async function json(stream) {
  require(stream.headers["content-type"] === "application/json", "Expected recovery custody JSON");
  let bytes = 0;
  const chunks = [];
  for await (const chunk of stream) {
    bytes += chunk.length;
    require(bytes <= maximum, "Recovery mailbox record exceeds bounds");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const value = JSON.parse(raw);
  require(stableJson(value) === raw, "Canonical recovery mailbox record required");
  return value;
}

function checkpoint(envelope, trust, now) {
  const id = identify(envelope);
  return { id, ...openCheckpointCustody(envelope, trust, now) };
}

function retain(spool, directory, id, phase, value) {
  try { spool.publish(directory, id, phase, value); }
  catch (error) {
    if (error.code !== "EEXIST" || !same(value, spool.read(directory, id, phase))) throw error;
  }
}

export function serveRecoveryMailbox({ spool, authority, tls, peerSha256, now = Date.now }) {
  require(isDigest(peerSha256), "Pinned restore client certificate required");
  return createServer({ ...tls, minVersion: "TLSv1.3", requestCert: true, rejectUnauthorized: true,
    headersTimeout: 5000, requestTimeout: 10_000, keepAliveTimeout: 1000, maxHeaderSize: 4096 }, async (req, res) => {
    try {
      authenticate(req.socket, peerSha256);
      require(req.url === path && ["GET", "POST"].includes(req.method), "Unknown recovery mailbox operation");
      const receipt = req.method === "POST" ? await json(req) : null;
      const id = spool.selected();
      const selected = spool.read(spool.source, id, "checkpoint");
      const current = checkpoint(selected, authority.trust, now());
      require(id === current.id, "Exact selected recovery checkpoint required");
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(stableJson(selected));
        return;
      }
      verifyRestoreCustody(receipt, id, current.checkpoint, authority.trust, authority.restorePublicKey);
      retain(spool, spool.restore, id, "receipt", receipt);
      res.writeHead(204).end();
    } catch {
      res.writeHead(409, { connection: "close" }).end();
    }
  });
}

export function recoveryMailboxClient({ host, servername, port, tls, peerSha256 }) {
  require(isDigest(peerSha256), "Pinned source server certificate required");
  function exchange(method, value) {
    const body = value === undefined ? undefined : stableJson(value);
    require(body === undefined || Buffer.byteLength(body) <= maximum, "Recovery mailbox record exceeds bounds");
    return new Promise((resolve, reject) => {
      const req = request({ ...tls, host, servername, port, path, method, minVersion: "TLSv1.3",
        rejectUnauthorized: true, agent: false, signal: AbortSignal.timeout(10_000),
        headers: body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, async res => {
        try {
          authenticate(res.socket, peerSha256);
          require(res.statusCode === (method === "GET" ? 200 : 204), "Recovery mailbox refused custody exchange");
          if (method === "POST") res.resume();
          resolve(method === "GET" ? await json(res) : undefined);
        } catch (error) { res.destroy(); reject(error); }
      });
      req.on("error", reject);
      // Authenticate the pinned source certificate before writing any custody bytes.
      req.on("socket", socket => socket.once("secureConnect", () => {
        try { authenticate(socket, peerSha256); req.end(body); }
        catch (error) { req.destroy(error); }
      }));
    });
  }
  return { read: () => exchange("GET"), send: envelope => exchange("POST", envelope) };
}

export async function receiveMailboxCheckpoint(spool, transport, trust, now = Date.now()) {
  const envelope = await transport.read();
  const next = checkpoint(envelope, trust, now);
  let previousId;
  try { previousId = spool.selected(); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (previousId === next.id) {
    require(same(envelope, spool.read(spool.source, previousId, "checkpoint")), "Retained checkpoint bytes differ");
    return next.id;
  }
  if (previousId) {
    const previous = spool.read(spool.source, previousId, "checkpoint");
    const previousAt = Date.parse(previous.payload?.checkpoint?.createdAt);
    require(identify(previous) === previousId && Number.isFinite(previousAt) &&
      Date.parse(next.checkpoint.createdAt) > previousAt, "Stale recovery mailbox checkpoint");
  }
  retain(spool, spool.source, next.id, "checkpoint", envelope);
  spool.select(next.id);
  return next.id;
}

export async function postMailboxReceipt(spool, transport, authority, id, now = Date.now()) {
  const current = checkpoint(spool.read(spool.source, id, "checkpoint"), authority.trust, now);
  require(current.id === id && spool.selected() === id, "Selected restore checkpoint changed");
  const receipt = spool.read(spool.restore, id, "receipt");
  verifyRestoreCustody(receipt, id, current.checkpoint, authority.trust, authority.restorePublicKey);
  await transport.send(receipt);
}
