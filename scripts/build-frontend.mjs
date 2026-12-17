import { spawnSync } from "node:child_process";

import { resolveApplicationEnvironment } from "../src/lib/env/application-environment.mjs";

const environment = { ...process.env };
if (resolveApplicationEnvironment(environment) === "production") {
  for (const key of [
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
    "POSTGRES_URL",
    "POSTGRES_PRISMA_URL",
    "POSTGRES_URL_NO_SSL",
    "POSTGRES_URL_NON_POOLING",
    "POSTGRES_PASSWORD",
    "PGPASSWORD",
    "FRONTEND_WRITER_ADMISSION_DATABASE_URL",
    "PRODUCTION_POSTGRES_DATABASE_URL",
    "PRODUCTION_POSTGRES_RELAY_PROOF",
    "PRODUCTION_POSTGRES_CA_PEM",
  ]) {
    if (environment[key]?.trim()) {
      throw new Error(`Production build must omit ${key}`);
    }
    delete environment[key];
  }

  const marker = environment.PRODUCTION_POSTGRES_BUILD_TARGET;
  if (marker !== undefined && marker !== "lightsail") {
    throw new Error("Production build target must be lightsail");
  }
  environment.PRODUCTION_POSTGRES_BUILD_TARGET = "lightsail";
}

const build = spawnSync("npm", ["run", "build"], {
  env: environment,
  stdio: "inherit",
});
if (build.error) throw build.error;
process.exitCode = build.status ?? 1;
