import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { ephemeralFrontend } from "../src/lib/env/ephemeral-frontend.mjs";

if (!ephemeralFrontend || readdirSync(".").some(name => /^\.env(?:\.|$)/u.test(name) && name !== ".env.local.example")) {
  throw new Error("Exact synthetic frontend source and a clean build environment required");
}
// Keep the layout and normal Next.js routes in the build. The generated
// synthetic source profile and proxy supply the fixture and execution scope.
const env = {
  PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
  NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  NODE_OPTIONS: "--max-old-space-size=3072",
  NEXT_PUBLIC_SANITY_PROJECT_ID: "syntheticfixture",
  NEXT_PUBLIC_SANITY_DATASET: "ephemeral-fixture",
  NEXT_PUBLIC_SITE_URL: "https://staging-fixture.invalid",
  ...Object.fromEntries(["VERCEL", "VERCEL_ENV", "VERCEL_PROJECT_ID", "VERCEL_REGION"].map(key => [key, process.env[key]])),
};
const build = spawnSync(process.execPath, ["node_modules/next/dist/bin/next", "build", "--webpack"], {
  env, stdio: "inherit",
});
if (build.error) throw build.error;
process.exitCode = build.status ?? 1;
