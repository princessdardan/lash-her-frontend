// Use a fake npm executable so test runs never start Next.js or use deployment credentials.
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { VERCEL_PROJECT_BINDINGS as ids } from "../src/lib/env/application-environment.mjs";

const dir = mkdtempSync(join(tmpdir(), "lightsail-build-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const privateNames = [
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
];
writeFileSync(
  join(dir, "npm"),
  `#!${process.execPath}
const present = ${JSON.stringify(privateNames)}.filter(key => Object.hasOwn(process.env, key));
console.log(JSON.stringify({
  argv: process.argv.slice(2),
  marker: process.env.PRODUCTION_POSTGRES_BUILD_TARGET,
  present,
}));
process.exitCode = Number(process.env.FIXTURE_EXIT || 0);
`,
  { mode: 0o700 },
);

const prod = {
  VERCEL: "1",
  APP_ENV: "production",
  APP_VERCEL_TEAM_ID: ids.teamId,
  VERCEL_PROJECT_ID: ids.productionProjectId,
  VERCEL_ENV: "production",
  VERCEL_TARGET_ENV: "production",
};
const marker = "lightsail";

function run(values, expected = 0) {
  const cmd = JSON.parse(readFileSync("vercel.json", "utf8")).buildCommand;
  assert.equal(cmd, "node scripts/build-frontend.mjs");
  const result = spawnSync(process.execPath, [cmd.split(" ")[1]], {
    encoding: "utf8",
    env: { ...values, PATH: dir },
  });
  assert.equal(result.status, expected);
  assert.doesNotMatch(
    result.stdout + result.stderr,
    /private-fixture-do-not-echo/,
  );
  if (expected === 1) {
    assert.equal(result.stdout, "");
    return;
  }
  const { argv, ...observed } = JSON.parse(result.stdout);
  assert.deepEqual(argv, ["run", "build"]);
  return observed;
}
test("automatic selection", () =>
  assert.deepEqual(run(prod), { marker, present: [] }));
test("explicit selection", () =>
  assert.deepEqual(run({ ...prod, PRODUCTION_POSTGRES_BUILD_TARGET: marker }), {
    marker,
    present: [],
  }));
test("blank bindings removed", () =>
  assert.deepEqual(
    run({ ...prod, ...Object.fromEntries(privateNames.map((k) => [k, ""])) }),
    { marker, present: [] },
  ));
test("child failures reach Vercel", () =>
  run({ ...prod, FIXTURE_EXIT: "42" }, 42));
for (const key of [
  ...privateNames,
  "PRODUCTION_POSTGRES_BUILD_TARGET",
  "VERCEL_TARGET_ENV",
  "APP_VERCEL_TEAM_ID",
  "APP_ENV",
  "VERCEL_PROJECT_ID",
]) {
  test("reject and redact " + key, () =>
    run({ ...prod, [key]: "private-fixture-do-not-echo" }, 1),
  );
}
test("Preview receives its own binding", () =>
  assert.deepEqual(
    run({
      ...prod,
      VERCEL_ENV: "preview",
      VERCEL_TARGET_ENV: "preview",
      APP_ENV: "staging",
      DATABASE_URL: "postgresql://isolated.invalid/test",
    }),
    { present: ["DATABASE_URL"] },
  ));
test("dedicated staging bypasses production selector", () =>
  assert.deepEqual(
    run({
      ...prod,
      VERCEL_PROJECT_ID: ids.stagingProjectId,
      APP_ENV: "staging",
      DATABASE_URL: "postgresql://isolated.invalid/test",
    }),
    { present: ["DATABASE_URL"] },
  ));
test("local bypasses production selector", () =>
  assert.deepEqual(run({}), { present: [] }));
