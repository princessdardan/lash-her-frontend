import assert from "node:assert/strict";
import { test } from "node:test";
import { VERCEL_PROJECT_BINDINGS } from "@/lib/env/application-environment.mjs";
import { courseAfterpayAvailable } from "./afterpay";

const order = {
  squareLocationId: "fixture-location",
  totalCents: 11300,
  billing: {
    name: "Fixture buyer", line1: "100 Test Street", city: "Toronto",
    country: "CA", region: "ON", postalCode: "M4B 1B3",
  },
};
const sandbox = {
  COURSE_AFTERPAY_ENABLED: "true",
  SQUARE_ENVIRONMENT: "sandbox",
  SQUARE_APPLICATION_ID: "fixture-application",
  SQUARE_LOCATION_ID: order.squareLocationId,
};

test("Course Afterpay gates the final Canadian total and Square location", () => {
  for (const [totalCents, expected] of [[99, false], [100, true], [200000, true], [200001, false]] as const) {
    assert.equal(courseAfterpayAvailable({ ...order, totalCents }, sandbox), expected);
  }
  assert.equal(courseAfterpayAvailable({ ...order, billing: { ...order.billing, country: "US" } }, sandbox), false);
  assert.equal(courseAfterpayAvailable({ ...order, squareLocationId: "elsewhere" }, sandbox), false);
  assert.equal(courseAfterpayAvailable(order, { ...sandbox, COURSE_AFTERPAY_ENABLED: "false" }), false);
});

test("production Course Afterpay requires the server switch and a production Square binding", () => {
  const production = {
    ...sandbox,
    APP_ENV: "production",
    VERCEL: "1",
    VERCEL_ENV: "production",
    VERCEL_TARGET_ENV: "production",
    APP_VERCEL_TEAM_ID: VERCEL_PROJECT_BINDINGS.teamId,
    VERCEL_PROJECT_ID: VERCEL_PROJECT_BINDINGS.productionProjectId,
    SQUARE_ENVIRONMENT: "production",
  };
  assert.equal(courseAfterpayAvailable(order, production), true);
  assert.equal(courseAfterpayAvailable(order, { ...production, COURSE_AFTERPAY_ENABLED: undefined }), false);
  assert.equal(courseAfterpayAvailable(order, { ...production, SQUARE_ENVIRONMENT: "sandbox" }), false);
  assert.equal(courseAfterpayAvailable(order, { ...production, SQUARE_APPLICATION_ID: undefined }), false);
  assert.equal(courseAfterpayAvailable(order, { ...production, SQUARE_LOCATION_ID: "elsewhere" }), false);
  assert.equal(courseAfterpayAvailable(order, { ...sandbox, SQUARE_ENVIRONMENT: "production" }), false);
});
