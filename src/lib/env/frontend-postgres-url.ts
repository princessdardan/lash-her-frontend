import "server-only";

import { VERCEL_PROJECT_BINDINGS } from "./application-environment.mjs";

type Environment = Readonly<Record<string, string | undefined>>;

export function hasProductionPostgresRuntimeBinding(env: Environment): boolean {
  return env.PRODUCTION_POSTGRES_DATABASE_URL !== undefined ||
    env.PRODUCTION_POSTGRES_RELAY_PROOF !== undefined ||
    env.PRODUCTION_POSTGRES_CA_PEM !== undefined;
}

export function readFrontendDatabaseUrl(env: Environment = process.env): string | undefined {
  const productionTarget = env.VERCEL_PROJECT_ID === VERCEL_PROJECT_BINDINGS.productionProjectId
    && env.VERCEL_ENV === "production";
  if (!productionTarget && !hasProductionPostgresRuntimeBinding(env)) return env.DATABASE_URL;

  // The production project and target require Lightsail even if all dedicated
  // runtime bindings are missing and a generic preview URL is inherited.
  const scoped = env.PRODUCTION_POSTGRES_DATABASE_URL;
  if (!scoped) throw new Error("Production PostgreSQL database binding required");
  return scoped;
}
