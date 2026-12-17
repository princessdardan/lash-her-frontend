import "server-only";

import { requireLightsailFallbackBindings } from "./lightsail-fallback";

type Environment = Readonly<Record<string, string | undefined>>;

export function hasProductionPostgresRuntimeBinding(env: Environment): boolean {
  return env.PRODUCTION_POSTGRES_DATABASE_URL !== undefined ||
    env.PRODUCTION_POSTGRES_RELAY_PROOF !== undefined ||
    env.PRODUCTION_POSTGRES_CA_PEM !== undefined;
}

export function readFrontendDatabaseUrl(env: Environment = process.env): string | undefined {
  requireLightsailFallbackBindings(env);
  if (!hasProductionPostgresRuntimeBinding(env)) return env.DATABASE_URL;

  // Production-target builds also inherit the serving project's Neon URL.
  // A relay deployment must use its own binding or fail before connecting.
  const scoped = env.PRODUCTION_POSTGRES_DATABASE_URL;
  if (!scoped) throw new Error("Production PostgreSQL database binding required");
  return scoped;
}
