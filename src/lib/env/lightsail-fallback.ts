import "server-only";

import { RELEASE_FEATURE_CONTROL_NAMES } from "@/lib/api-integration/release-feature-controls";
import { VERCEL_PROJECT_BINDINGS } from "./application-environment.mjs";

type Environment = Readonly<Record<string, string | undefined>>;

export function isHostedLightsailFallback(env: Environment): boolean {
  if (env.APP_ENV === "production" || env.VERCEL_PROJECT_ID === VERCEL_PROJECT_BINDINGS.productionProjectId) return true;
  const hosted = env.VERCEL === "1" || env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview";
  return hosted && !(env.APP_ENV === "staging" && env.VERCEL_PROJECT_ID === VERCEL_PROJECT_BINDINGS.stagingProjectId);
}

/** The post-effect fallback may use only the same Lightsail authority as forward. */
export function requireLightsailFallbackBindings(env: Environment): void {
  if (!isHostedLightsailFallback(env)) return;
  if (env.APP_ENV !== "production" || env.VERCEL !== "1" ||
      env.VERCEL_ENV !== "production" || env.VERCEL_TARGET_ENV !== "production" ||
      env.VERCEL_PROJECT_ID !== VERCEL_PROJECT_BINDINGS.productionProjectId ||
      env.APP_VERCEL_TEAM_ID !== VERCEL_PROJECT_BINDINGS.teamId ||
      env.FRONTEND_WRITER_ADMISSION_MODE !== "enforce" || !env.PRODUCTION_POSTGRES_DATABASE_URL ||
      !env.PRODUCTION_POSTGRES_RELAY_PROOF || !env.PRODUCTION_POSTGRES_CA_PEM ||
      RELEASE_FEATURE_CONTROL_NAMES.some(name => env[name] !== "false")) {
    throw new Error("Writable Lightsail fallback bindings refused");
  }
}
