import "server-only";

import { hasProductionPostgresRuntimeBinding } from "@/lib/env/frontend-postgres-url";
import type { P600ProbeStage } from "./p600-probe-diagnostics";
import { resolveApplicationEnvironment } from "@/lib/env/application-environment.mjs";
import { createPostgresRelayStream } from "./postgres-relay-stream";

const host = "postgres.production.lashher.internal";
const database = "lash_her_frontend_production";
const user = "lash_her_frontend_production_runtime";
const endpoint = "wss://api.lashher.com/internal/p6-00/postgres";

export function readProductionPostgresPool(
  connectionString: string,
  env: Record<string, string | undefined> = process.env,
  advance?: (next: P600ProbeStage) => void,
) {
  const url = URL.canParse(connectionString) ? new URL(connectionString) : null;
  if (!selectsProductionPostgresRelay(connectionString, env)) return null;
  const proof = env.PRODUCTION_POSTGRES_RELAY_PROOF;
  const ca = env.PRODUCTION_POSTGRES_CA_PEM;
  const refused = () => new Error("Production PostgreSQL relay binding refused");
  advance?.("CONNECTOR_ENV");
  if (env.VERCEL !== "1" || env.VERCEL_ENV !== "production" || resolveApplicationEnvironment(env) !== "production") {
    throw refused();
  }
  advance?.("CONNECTOR_DATABASE_URL");
  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== host || (url.port && url.port !== "5432") || decodeURIComponent(url.pathname) !== `/${database}` ||
    decodeURIComponent(url.username) !== user || !url.password || url.hash ||
    [...url.searchParams].length !== 2 || url.searchParams.get("sslmode") !== "verify-full" ||
    url.searchParams.get("channel_binding") !== "require") throw refused();
  advance?.("CONNECTOR_PROOF");
  if (!proof || !/^[a-f0-9]{64}$/u.test(proof) || /^0+$/u.test(proof)) throw refused();
  advance?.("CONNECTOR_CA");
  if (!ca?.startsWith("-----BEGIN CERTIFICATE-----\n")) throw refused();
  return {
    host, port: 5432, database, user, password: decodeURIComponent(url.password),
    ssl: { ca, rejectUnauthorized: true as const, servername: host },
    enableChannelBinding: true as const,
    stream: () => createPostgresRelayStream({ endpoint, proof, host, port: 5432 }, "production"),
    max: 2,
    maxLifetimeSeconds: 120,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 20_000,
    allowExitOnIdle: true,
  };
}

export function selectsProductionPostgresRelay(connectionString: string | undefined, env: Record<string, string | undefined>) {
  if (hasProductionPostgresRuntimeBinding(env)) return true;
  const url = connectionString && URL.canParse(connectionString) ? new URL(connectionString) : null;
  return url?.hostname === host || url?.searchParams.getAll("host").includes(host) ||
    url?.pathname === `/${database}` || url?.username === user;
}
