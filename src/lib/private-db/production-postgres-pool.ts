import "server-only";

import { resolveApplicationEnvironment } from "@/lib/env/application-environment.mjs";
import { createPostgresRelayStream } from "./production-postgres-relay-stream";

const host = "postgres.production.lashher.internal";
const database = "lash_her_frontend_production";
const user = "lash_her_frontend_production_runtime";
const endpoint = "wss://api.lashher.com/internal/p6-00/postgres";

export function readProductionPostgresPool(connectionString: string, env: Record<string, string | undefined> = process.env) {
  const url = URL.canParse(connectionString) ? new URL(connectionString) : null;
  const proof = env.PRODUCTION_POSTGRES_RELAY_PROOF;
  const ca = env.PRODUCTION_POSTGRES_CA_PEM;
  if (proof === undefined && ca === undefined &&
    url?.hostname !== host && !url?.searchParams.getAll("host").includes(host) &&
    url?.pathname !== `/${database}` && url?.username !== user) return null;

  if (!url || !["postgres:", "postgresql:"].includes(url.protocol) ||
    env.VERCEL !== "1" || env.VERCEL_ENV !== "production" || resolveApplicationEnvironment(env) !== "production" ||
    url.hostname !== host || (url.port && url.port !== "5432") || decodeURIComponent(url.pathname) !== `/${database}` ||
    decodeURIComponent(url.username) !== user || !url.password || url.hash ||
    [...url.searchParams].length !== 2 || url.searchParams.get("sslmode") !== "verify-full" ||
    url.searchParams.get("channel_binding") !== "require" ||
    !proof || !/^[a-f0-9]{64}$/u.test(proof) || /^0+$/u.test(proof) ||
    !ca?.startsWith("-----BEGIN CERTIFICATE-----\n")) {
    throw new Error("Production PostgreSQL relay binding refused");
  }
  return {
    host, port: 5432, database, user, password: decodeURIComponent(url.password),
    ssl: { ca, rejectUnauthorized: true as const, servername: host },
    enableChannelBinding: true as const,
    stream: () => createPostgresRelayStream({ endpoint, proof, host, port: 5432 }),
    max: 2,
    maxLifetimeSeconds: 120,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 20_000,
    allowExitOnIdle: true,
  };
}
