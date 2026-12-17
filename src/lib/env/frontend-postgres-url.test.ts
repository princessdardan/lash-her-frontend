import assert from "node:assert/strict";
import test from "node:test";

import { VERCEL_PROJECT_BINDINGS } from "./application-environment.mjs";
import { readFrontendDatabaseUrl } from "./frontend-postgres-url";

const generic = "postgresql://fixture@legacy.example.invalid/fixture";
const lightsail = "postgresql://fixture@lightsail.example.invalid/fixture";
const production = { DATABASE_URL: generic, VERCEL_PROJECT_ID: VERCEL_PROJECT_BINDINGS.productionProjectId,
  VERCEL_ENV: "production" };

test("production cannot use an inherited database if every dedicated runtime binding is absent", () => {
  assert.throws(() => readFrontendDatabaseUrl(production), /Production PostgreSQL database binding required/);
  assert.equal(readFrontendDatabaseUrl({ ...production, PRODUCTION_POSTGRES_DATABASE_URL: lightsail }), lightsail);
});

test("shared-project preview, independent staging, and local topology retain their own database selection", () => {
  assert.equal(readFrontendDatabaseUrl({ ...production, VERCEL_ENV: "preview" }), generic);
  assert.equal(readFrontendDatabaseUrl({ ...production, VERCEL_PROJECT_ID: VERCEL_PROJECT_BINDINGS.stagingProjectId }), generic);
  assert.equal(readFrontendDatabaseUrl({ DATABASE_URL: generic }), generic);
});

test("incomplete explicit Lightsail bindings still fail closed everywhere", () => {
  assert.throws(() => readFrontendDatabaseUrl({ DATABASE_URL: generic, PRODUCTION_POSTGRES_CA_PEM: "fixture" }),
    /Production PostgreSQL database binding required/);
});
