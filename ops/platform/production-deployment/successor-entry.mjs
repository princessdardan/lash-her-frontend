#!/usr/bin/env node
import { createPrivateKey } from "node:crypto";
import { chmodSync, chownSync, lstatSync } from "node:fs";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createProductionOperatorService } from "./host-service.mjs";
import { PRODUCTION_ORIGIN } from "./policy.mjs";
import { createSuccessorAdapter, readRootEvidence, SUCCESSOR_CONFIG } from "./successor-adapter.mjs";

const socket = "/run/lash-her-automatic-production/operator.sock";
const ledger = "/var/lib/lash-her/automatic-production";
const evidence = `${ledger}/authority`;

function privateDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o777) !== 0o700) {
    throw new Error("Protected operator installation required");
  }
}

export function startSuccessor(env = process.env) {
  if (env.LASH_SUCCESSOR_PRODUCTION_OPERATOR_ENABLED !== "true") throw new Error("Successor production operator is disabled");
  if (process.platform !== "linux" || process.arch !== "x64" || process.geteuid() !== 0) {
    throw new Error("Reviewed AMD64 successor host required");
  }
  privateDirectory(ledger);
  privateDirectory(evidence);
  const settings = JSON.parse(readRootEvidence(SUCCESSOR_CONFIG));
  const ingress = lstatSync(dirname(socket));
  if (!Number.isSafeInteger(settings.ingressGroupId) || settings.ingressGroupId < 1 ||
    !ingress.isDirectory() || ingress.uid !== 0 || ingress.gid !== settings.ingressGroupId ||
    (ingress.mode & 0o777) !== 0o750) throw new Error("Reviewed production ingress socket group required");
  const host = createSuccessorAdapter(settings, { env });
  const handle = createProductionOperatorService({ enabled: true, host, ledger,
    signingKey: createPrivateKey(env.PRODUCTION_OPERATOR_SIGNING_KEY),
    authorityOptions: { expectedEnvironmentId: settings.environmentId, privateDirectory: evidence },
  });
  const service = createServer({ requestTimeout: 15_000, headersTimeout: 8000, maxHeaderSize: 16_384 }, async (incoming, output) => {
    try {
      const url = new URL(incoming.url, PRODUCTION_ORIGIN);
      const keys = incoming.rawHeaders.filter((_value, index) => index % 2 === 0).map(name => name.toLowerCase());
      if (url.origin !== PRODUCTION_ORIGIN || !["GET", "POST"].includes(incoming.method) ||
        keys.filter(name => name === "authorization").length !== 1) {
        output.writeHead(404).end();
        return;
      }
      const request = new Request(url, { method: incoming.method, headers: [...new Headers(incoming.headers)],
        ...(incoming.method === "POST" ? { body: Readable.toWeb(incoming), duplex: "half" } : {}) });
      const result = await handle(request);
      const bytes = Buffer.from(await result.arrayBuffer());
      output.writeHead(result.status, { "content-type": "application/json", "cache-control": "no-store" }).end(bytes);
    } catch {
      output.writeHead(503, { "cache-control": "no-store" }).end();
    }
  });
  service.on("error", () => {
    process.stderr.write("Successor production operator listener unavailable\n");
    process.exitCode = 1;
  });
  service.listen(socket, () => {
    try {
      chmodSync(socket, 0o600);
      chownSync(socket, 0, settings.ingressGroupId);
      chmodSync(socket, 0o660);
    } catch {
      service.close();
      process.stderr.write("Successor production operator socket permissions failed\n");
      process.exitCode = 1;
    }
  });
  return service;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "--serve") throw new Error("Fixed service entry required");
    startSuccessor();
  } catch {
    process.stderr.write("Successor production operator disabled or installation incomplete\n");
    process.exitCode = 1;
  }
}
