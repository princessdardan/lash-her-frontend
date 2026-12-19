import { sign } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorizeWorkflowToken, verifyGithubPreflightAuthority, verifyGithubProductionAuthority } from "./github-authority.mjs";
import { openProductionJournal, runProductionOperation } from "./host-operation.mjs";
import { withProductionReleaseLock } from "./release-lock.mjs";
import { same, sha256, stableJson, verifyExecutionReceipt, verifyPreflight } from "./policy.mjs";

const limit = 96_000;
const fail = (status, error) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
const operations = ["preflight", "stageFrontendPair", "readMigrationSql", "migrate", "deployApis", "observePayments",
  "transferAndPromote", "observeUnchangedFrontend", "smoke", "verifyRollback", "rollbackOnce", "rollbackApis"];

function checkedDirectory(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o700) {
    throw new Error("Private operator ledger required");
  }
}

function readRecord(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.geteuid() || (stat.mode & 0o777) !== 0o600 || stat.size > limit ||
      stat.nlink !== 1) throw new Error("Private bounded ledger record required");
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

function appendRecord(directory, filename, value) {
  const fd = openSync(join(directory, filename), "wx", 0o600);
  try {
    writeFileSync(fd, stableJson(value) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  const parent = openSync(directory, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function assertPriorExecutionsResolved(ledger, ownIntent) {
  for (const file of readdirSync(ledger)) {
    if (!/^[a-f0-9]{64}-intent\.json$/u.test(file) || file === ownIntent) continue;
    const key = file.slice(0, 64);
    const prior = readRecord(join(ledger, file));
    const terminal = readRecord(join(ledger, `${key}-result.json`));
    if (sha256(stableJson(prior)) !== key || terminal.requestSha256 !== key ||
      terminal.planSha256 !== prior.planSha256 || !["deployed", "rolled-back"].includes(terminal.state)) {
      throw new Error("An earlier production execution requires reconciliation");
    }
  }
}

async function boundedBody(request) {
  const reader = request.body?.getReader();
  if (!reader || request.headers.get("content-type") !== "application/json") throw new Error("Typed request required");
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new Error("Request body too large");
      parts.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)));
  } finally { await reader.cancel(); }
}

/** Fixed production protocol behind the separately reviewed TLS ingress.
 * Host operations and authority options are local process configuration. No
 * request selects a command, adapter, secret path, database or host. */
export function createProductionOperatorService({ enabled = false, host, signingKey, ledger, authorityOptions,
  preflightAuthority = verifyGithubPreflightAuthority, executionAuthority = verifyGithubProductionAuthority,
  verifyToken = authorizeWorkflowToken, now = Date.now, withReleaseLock = withProductionReleaseLock }) {
  if (enabled !== true) return async () => fail(404, "Production automation disabled");
  checkedDirectory(ledger);
  if (signingKey?.asymmetricKeyType !== "ed25519" || operations.some(name => typeof host?.[name] !== "function")) {
    throw new Error("Reviewed production operator installation required");
  }
  const active = new Map();
  function signed(kind, payload, status = 200) {
    const signature = sign(null, Buffer.from(stableJson([1, kind, payload])), signingKey).toString("base64url");
    return Response.json({ version: 1, kind, payload, signature }, { status, headers: { "cache-control": "no-store" } });
  }
  function current(request, key) {
    let value;
    try { value = readRecord(join(ledger, `${key}-result.json`)); }
    catch (error) {
      if (error?.code !== "ENOENT") throw error;
      value = { requestSha256: key, planSha256: request.planSha256, observedAt: new Date(now()).toISOString(),
        state: active.has(key) ? "running" : "held", reason: active.has(key) ? null : "scope-lost", result: null };
    }
    return signed("production-execution", value);
  }
  return async request => {
    const url = new URL(request.url);
    if (url.search || url.hash) return fail(404, "Unknown operation");
    const match = /^\/v1\/production\/executions\/([a-f0-9]{64})$/u.exec(url.pathname);
    const authorization = request.headers.get("authorization");
    if (!authorization?.startsWith("Bearer ")) return fail(401, "Production workflow identity required");
    const token = authorization.slice(7);
    try {
      if (request.method === "POST" && url.pathname === "/v1/production/preflight") {
        const { binding, staging, custody } = await preflightAuthority({ ...authorityOptions, binding: await boundedBody(request), token });
        assertPriorExecutionsResolved(ledger);
        const proof = await host.preflight(binding, staging, custody);
        verifyPreflight(proof, binding, { now: now() });
        return signed("production-preflight", proof);
      }
      if (request.method === "POST" && url.pathname === "/v1/production/executions") {
        const requestBody = await boundedBody(request);
        const authority = await executionAuthority({ ...authorityOptions, request: requestBody, token });
        const { request: exact, plan, key } = authority;
        if (key !== sha256(stableJson(exact))) throw new Error("Operator request identity differs");
        const intent = `${key}-intent.json`;
        assertPriorExecutionsResolved(ledger, intent);
        try { appendRecord(ledger, intent, exact); }
        catch (error) {
          if (error?.code !== "EEXIST" || !same(readRecord(join(ledger, intent)), exact)) throw error;
          return current(exact, key);
        }
        const action = Promise.resolve().then(async () => {
          let result;
          try { result = await runProductionOperation(authority, host, value => openProductionJournal(ledger, value), now, withReleaseLock); }
          catch {
            result = { requestSha256: key, planSha256: exact.planSha256, observedAt: new Date(now()).toISOString(),
              state: "held", reason: "scope-lost", result: null };
          }
          verifyExecutionReceipt(result, exact, plan, now());
          appendRecord(ledger, `${key}-result.json`, result);
        }).catch(() => {}).finally(() => active.delete(key));
        active.set(key, action);
        return current(exact, key);
      }
      if (request.method === "GET" && match) {
        const key = match[1];
        const exact = readRecord(join(ledger, `${key}-intent.json`));
        await verifyToken(token, "execute", exact.binding);
        if (key !== sha256(stableJson(exact))) throw new Error("Wrong execution record");
        return current(exact, key);
      }
      return fail(404, "Unknown operation");
    } catch { return fail(409, "Production operation refused or requires reconciliation"); }
  };
}
