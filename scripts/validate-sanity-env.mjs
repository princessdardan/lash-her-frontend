import nextEnv from "@next/env";
import { selectsP600Relay } from "../src/lib/private-db/p600-postgres-relay.mjs";
import {
  checkStagingRelease,
  hasP506BuildBindings,
  loadStagingReleaseManifest,
  P4_07_SANITY_CLONE_PROJECT_ID,
  P602_OFFER_SANITY_PROJECT_ID,
} from "./validate-staging-release.mjs";
import { resolveApplicationEnvironment, SANITY_PROJECT_BINDINGS } from "../src/lib/env/application-environment.mjs";

const { loadEnvConfig } = nextEnv;

loadEnvConfig(process.cwd());

const expectedDatasets = {
  production: "production",
  staging: "staging-2026-05-10",
};

const publicSanityEnvVars = [
  "NEXT_PUBLIC_SANITY_PROJECT_ID",
  "NEXT_PUBLIC_SANITY_DATASET",
  "NEXT_PUBLIC_SANITY_API_VERSION",
];

const launchEnvVars = [
  "SANITY_API_READ_TOKEN",
  "SANITY_WEBHOOK_SECRET",
  "AUTH_SECRET",
  "AUTH_GOOGLE_ID",
  "AUTH_GOOGLE_SECRET",
  "ADMIN_OWNER_EMAILS",
  "RESEND_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "RESEND_SEGMENT_MARKETING_ID",
  "FROM_EMAIL",
  "ADMIN_EMAIL",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REDIRECT_URI",
  "BOOKING_ADMIN_SETUP_SECRET",
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "CHECKOUT_SECRET_ENCRYPTION_KEY",
  "BOOKING_CALENDAR_CREDENTIAL_ENCRYPTION_KEY",
  "SERVICE_BOOKING_MODEL_MODE",
  "PAYMENT_RECONCILIATION_CRON_SECRET",
  "CRON_SECRET",
  "BACKUP_RETENTION_DAYS",
  "NEXT_PUBLIC_SITE_URL",
];

const squareLaunchEnvVars = [
  "SQUARE_ENVIRONMENT",
  "SQUARE_ACCESS_TOKEN",
  "SQUARE_LOCATION_ID",
  "SQUARE_WEBHOOK_SIGNATURE_KEY",
  "SQUARE_SERVICE_BOOKING_RETURN_URL",
  "SQUARE_SERVICE_BOOKING_WEBHOOK_URL",
];

// Product and primary-training checkout use SQUARE_COMMERCE_ENABLED, a different
// flag from service booking. It needs the shared Square credentials plus the
// public-safe SQUARE_APPLICATION_ID for the Web Payments SDK config route, and it
// reuses the single Square webhook endpoint (SQUARE_SERVICE_BOOKING_WEBHOOK_URL).
// It does NOT require SQUARE_SERVICE_BOOKING_RETURN_URL.
const squareCommerceLaunchEnvVars = [
  "SQUARE_ENVIRONMENT",
  "SQUARE_ACCESS_TOKEN",
  "SQUARE_LOCATION_ID",
  "SQUARE_WEBHOOK_SIGNATURE_KEY",
  "SQUARE_APPLICATION_ID",
  "SQUARE_SERVICE_BOOKING_WEBHOOK_URL",
];

const chitchatsLaunchEnvVars = [
  "CHITCHATS_ENVIRONMENT",
  "CHITCHATS_CLIENT_ID",
  "CHITCHATS_REGION",
  "CHITCHATS_ACCESS_TOKEN",
  "CHITCHATS_QUOTE_SIGNING_SECRET",
  "CHITCHATS_WORKER_CRON_SECRET",
  "CHECKOUT_PII_ENCRYPTION_KEY",
  "SHIPPING_DECISION_TOKEN_SECRET",
  "ADDRESS_CHANGE_TOKEN_SECRET",
];

// Keep synchronized with CHITCHATS_REGIONS in src/lib/shipping/config.ts.
const chitchatsRegions = [
  "british_columbia",
  "alberta_saskatchewan",
  "ontario_manitoba",
  "quebec",
  "atlantic",
];

const urlEnvVars = [
  "GOOGLE_REDIRECT_URI",
  "KV_REST_API_URL",
  "NEXT_PUBLIC_SITE_URL",
];

const emailEnvVars = ["FROM_EMAIL", "ADMIN_EMAIL"];

const vercelEnv = process.env.VERCEL_ENV;
const errors = [];
let appEnv;
try {
  appEnv = resolveApplicationEnvironment(process.env);
} catch (error) {
  errors.push(error.message);
}
const expectedDataset = expectedDatasets[appEnv];
const isLaunchEnvironment =
  vercelEnv === "production" ||
  vercelEnv === "preview" ||
  process.env.VERCEL === "1";
// A P5-06 build uses fixture-only inputs. It must first pass the same
// source, migration, target, and provider isolation checks as the Vercel build.
const p506Build = hasP506BuildBindings(process.env);
if (p506Build || selectsP600Relay(process.env.DATABASE_URL, process.env)) {
  try {
    errors.push(...checkStagingRelease(process.env, loadStagingReleaseManifest()));
  } catch {
    errors.push("Unable to verify the staging database release configuration");
  }
}
const requiresLaunchCredentials = isLaunchEnvironment && !p506Build;
// Mirror the runtime's binding selection. A partial production binding must
// fail closed even when an inherited preview/Neon URL is still present.
const dedicatedProductionBinding = [
  "PRODUCTION_POSTGRES_DATABASE_URL",
  "PRODUCTION_POSTGRES_RELAY_PROOF",
  "PRODUCTION_POSTGRES_CA_PEM",
].some((name) => process.env[name] !== undefined);
const productionBuildTarget = process.env.PRODUCTION_POSTGRES_BUILD_TARGET;
const lightsailBuild = productionBuildTarget === "lightsail";
if (productionBuildTarget !== undefined && !lightsailBuild) {
  errors.push("Invalid PRODUCTION_POSTGRES_BUILD_TARGET");
}
const databaseUrlName = dedicatedProductionBinding
  ? "PRODUCTION_POSTGRES_DATABASE_URL" : "DATABASE_URL";
if ((dedicatedProductionBinding || lightsailBuild) && (appEnv !== "production" || vercelEnv !== "production")) {
  errors.push("Dedicated production PostgreSQL binding requires the production target");
}
const paymentGatewayMode = process.env.PAYMENT_GATEWAY_MODE ?? "live";
const isPaymentMockMode = paymentGatewayMode === "mock";
const serviceBookingSquareEnabled = process.env.SERVICE_BOOKING_SQUARE_ENABLED;
const serviceBookingModelMode =
  process.env.SERVICE_BOOKING_MODEL_MODE ?? "dual";
const isSquareServiceBookingEnabled = serviceBookingSquareEnabled === "true";
const squareCommerceEnabled = process.env.SQUARE_COMMERCE_ENABLED;
const isSquareCommerceEnabled = squareCommerceEnabled === "true";
const chitchatsShippingEnabled = process.env.CHITCHATS_SHIPPING_ENABLED;
const chitchatsCheckoutEnabled = process.env.CHITCHATS_CHECKOUT_ENABLED;
const chitchatsUsShippingEnabled = process.env.CHITCHATS_US_SHIPPING_ENABLED;
const manualProductCheckoutEnabled =
  process.env.MANUAL_PRODUCT_CHECKOUT_ENABLED;
const isChitchatsShippingEnabled = chitchatsShippingEnabled === "true";
const requiredEnvVars = requiresLaunchCredentials
  ? [
      ...publicSanityEnvVars,
      ...launchEnvVars,
      ...(vercelEnv === "production" ? ["SANITY_WRITE_TOKEN"] : []),
      ...(!lightsailBuild || dedicatedProductionBinding ? [databaseUrlName] : []),
      ...(isSquareServiceBookingEnabled && !isPaymentMockMode
        ? squareLaunchEnvVars
        : []),
      ...(isSquareCommerceEnabled && !isPaymentMockMode
        ? squareCommerceLaunchEnvVars
        : []),
      ...(isChitchatsShippingEnabled ? chitchatsLaunchEnvVars : []),
    ]
  : publicSanityEnvVars;

for (const name of new Set(requiredEnvVars)) {
  if (!hasValue(process.env[name])) {
    errors.push(`Missing env var: ${name}`);
  }
}

if (hasValue(process.env.NEXT_PUBLIC_SANITY_PROJECT_ID)) {
  validateProjectId(process.env.NEXT_PUBLIC_SANITY_PROJECT_ID);
}

if (hasValue(process.env.NEXT_PUBLIC_SANITY_API_VERSION)) {
  validateApiVersion(process.env.NEXT_PUBLIC_SANITY_API_VERSION);
}

if (
  expectedDataset &&
  process.env.NEXT_PUBLIC_SANITY_DATASET !== expectedDataset
) {
  errors.push(
    `Invalid env var: NEXT_PUBLIC_SANITY_DATASET for Vercel ${vercelEnv}; expected ${expectedDataset}`,
  );
}

if (paymentGatewayMode !== "live" && paymentGatewayMode !== "mock") {
  errors.push("Malformed env var: PAYMENT_GATEWAY_MODE must be live or mock");
}

if (
  serviceBookingModelMode !== "legacy" &&
  serviceBookingModelMode !== "dual" &&
  serviceBookingModelMode !== "operational"
) {
  errors.push(
    "Malformed env var: SERVICE_BOOKING_MODEL_MODE must be legacy, dual, or operational",
  );
}

if (
  serviceBookingSquareEnabled !== undefined &&
  serviceBookingSquareEnabled !== "true" &&
  serviceBookingSquareEnabled !== "false"
) {
  errors.push(
    "Malformed env var: SERVICE_BOOKING_SQUARE_ENABLED must be true or false",
  );
}

for (const [name, value] of [
  ["SQUARE_COMMERCE_ENABLED", squareCommerceEnabled],
  ["CHITCHATS_SHIPPING_ENABLED", chitchatsShippingEnabled],
  ["CHITCHATS_CHECKOUT_ENABLED", chitchatsCheckoutEnabled],
  ["CHITCHATS_US_SHIPPING_ENABLED", chitchatsUsShippingEnabled],
  ["MANUAL_PRODUCT_CHECKOUT_ENABLED", manualProductCheckoutEnabled],
]) {
  if (value !== undefined && value !== "true" && value !== "false") {
    errors.push(`Malformed env var: ${name} must be true or false`);
  }
}

if (chitchatsCheckoutEnabled === "true" && !isChitchatsShippingEnabled) {
  errors.push(
    "Invalid env vars: CHITCHATS_CHECKOUT_ENABLED requires CHITCHATS_SHIPPING_ENABLED=true",
  );
}

if (
  isPaymentMockMode &&
  (process.env.NODE_ENV === "production" || vercelEnv === "production")
) {
  errors.push("Payment mock mode is not allowed in production");
}

if (requiresLaunchCredentials) {
  if (
    vercelEnv === "production" &&
    (appEnv === "staging" || appEnv === "production")
  ) {
    const expectedOrigin =
      appEnv === "production"
        ? "https://lashher.com"
        : "https://staging.lashher.com";
    if (process.env.NEXT_PUBLIC_SITE_URL !== expectedOrigin) {
      errors.push(
        `Invalid env var: ${appEnv} Production target requires NEXT_PUBLIC_SITE_URL=${expectedOrigin}`,
      );
    }
  }
  for (const name of [...urlEnvVars, databaseUrlName]) {
    if (hasValue(process.env[name])) {
      validateUrl(name, process.env[name]);
    }
  }

  for (const name of emailEnvVars) {
    if (hasValue(process.env[name])) {
      validateEmail(name, process.env[name]);
    }
  }

  if (hasValue(process.env.CHECKOUT_SECRET_ENCRYPTION_KEY)) {
    validateBase64EncryptionKey(
      "CHECKOUT_SECRET_ENCRYPTION_KEY",
      process.env.CHECKOUT_SECRET_ENCRYPTION_KEY,
    );
  }

  if (hasValue(process.env.CHECKOUT_PII_ENCRYPTION_KEY)) {
    validateBase64EncryptionKey(
      "CHECKOUT_PII_ENCRYPTION_KEY",
      process.env.CHECKOUT_PII_ENCRYPTION_KEY,
    );
  }

  if (
    hasValue(process.env.BACKUP_RETENTION_DAYS) &&
    (!/^\d+$/.test(process.env.BACKUP_RETENTION_DAYS) ||
      Number(process.env.BACKUP_RETENTION_DAYS) > 30)
  ) {
    errors.push(
      "Malformed env var: BACKUP_RETENTION_DAYS must be an integer from 0 through 30",
    );
  }

  if (hasValue(process.env.BOOKING_CALENDAR_CREDENTIAL_ENCRYPTION_KEY)) {
    validateBase64EncryptionKey(
      "BOOKING_CALENDAR_CREDENTIAL_ENCRYPTION_KEY",
      process.env.BOOKING_CALENDAR_CREDENTIAL_ENCRYPTION_KEY,
    );
  }

  if (hasValue(process.env.ADMIN_OWNER_EMAILS)) {
    validateEmailList("ADMIN_OWNER_EMAILS", process.env.ADMIN_OWNER_EMAILS);
  }

  if (
    hasValue(process.env.AUTH_SECRET) &&
    !isStrongOperationalSecret(process.env.AUTH_SECRET)
  ) {
    errors.push(
      "Malformed env var: AUTH_SECRET must be at least 32 bytes with at least 12 distinct characters",
    );
  }

  if (isSquareServiceBookingEnabled || isSquareCommerceEnabled) {
    validateSquareEnvironment(process.env.SQUARE_ENVIRONMENT);

    // A production deployment must not silently point the live card flow at
    // Square sandbox. Preview/staging may still use sandbox.
    if (
      !isPaymentMockMode &&
      appEnv &&
      appEnv !== "local" &&
      process.env.SQUARE_ENVIRONMENT !==
        (appEnv === "production" ? "production" : "sandbox")
    ) {
      errors.push(
        `Invalid env var: ${appEnv} deployment requires SQUARE_ENVIRONMENT=${appEnv === "production" ? "production" : "sandbox"}`,
      );
    }
  }

  if (isSquareServiceBookingEnabled) {
    for (const name of [
      "SQUARE_SERVICE_BOOKING_RETURN_URL",
      "SQUARE_SERVICE_BOOKING_WEBHOOK_URL",
    ]) {
      if (hasValue(process.env[name])) {
        validateHttpsUrl(name, process.env[name]);
      }
    }
  }

  if (
    isSquareCommerceEnabled &&
    hasValue(process.env.SQUARE_SERVICE_BOOKING_WEBHOOK_URL)
  ) {
    validateHttpsUrl(
      "SQUARE_SERVICE_BOOKING_WEBHOOK_URL",
      process.env.SQUARE_SERVICE_BOOKING_WEBHOOK_URL,
    );
  }

  if (isChitchatsShippingEnabled) {
    if (
      process.env.CHITCHATS_ENVIRONMENT !== "staging" &&
      process.env.CHITCHATS_ENVIRONMENT !== "production"
    ) {
      errors.push(
        "Malformed env var: CHITCHATS_ENVIRONMENT must be staging or production",
      );
    }
    if (
      appEnv &&
      appEnv !== "local" &&
      process.env.CHITCHATS_ENVIRONMENT !== appEnv
    ) {
      errors.push(
        `Invalid env var: ${appEnv} deployment requires CHITCHATS_ENVIRONMENT=${appEnv}`,
      );
    }
    if (
      hasValue(process.env.CHITCHATS_REGION) &&
      !chitchatsRegions.includes(process.env.CHITCHATS_REGION.trim())
    ) {
      errors.push(
        `Malformed env var: CHITCHATS_REGION must be one of ${chitchatsRegions.join(", ")}`,
      );
    }
    if (
      hasValue(process.env.CHITCHATS_QUOTE_SIGNING_SECRET) &&
      !isStrongOperationalSecret(process.env.CHITCHATS_QUOTE_SIGNING_SECRET)
    ) {
      errors.push(
        "Malformed env var: CHITCHATS_QUOTE_SIGNING_SECRET must be at least 32 random bytes",
      );
    }
    for (const name of [
      "SHIPPING_DECISION_TOKEN_SECRET",
      "ADDRESS_CHANGE_TOKEN_SECRET",
    ]) {
      if (
        hasValue(process.env[name]) &&
        !isStrongOperationalSecret(process.env[name])
      ) {
        errors.push(
          `Malformed env var: ${name} must be at least 32 random bytes`,
        );
      }
    }
    if (
      hasValue(process.env.CHITCHATS_WORKER_CRON_SECRET) &&
      !isStrongOperationalSecret(process.env.CHITCHATS_WORKER_CRON_SECRET)
    ) {
      errors.push(
        "Malformed env var: CHITCHATS_WORKER_CRON_SECRET must be at least 32 random bytes",
      );
    }
    if (
      chitchatsCheckoutEnabled === "true" &&
      hasValue(process.env.NEXT_PUBLIC_SITE_URL)
    ) {
      validateCanonicalHttpsOrigin(
        "NEXT_PUBLIC_SITE_URL",
        process.env.NEXT_PUBLIC_SITE_URL,
      );
    }
  }
}

if (errors.length > 0) {
  console.error(
    `[sanity-env] Environment validation failed:\n${errors.join("\n")}`,
  );
  process.exit(1);
}

console.log(
  vercelEnv
    ? `[sanity-env] Vercel ${vercelEnv} environment validated`
    : "[sanity-env] Local environment validated",
);

function hasValue(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function validateProjectId(value) {
  // The P5-06 release check above requires the exact offer pin and dataset.
  if (value === P602_OFFER_SANITY_PROJECT_ID && p506Build) return;
  if (value === P4_07_SANITY_CLONE_PROJECT_ID && process.env.P4_07_SANITY_CLONE === "1") {
    const isolatedCi = appEnv === "local" && !isLaunchEnvironment &&
      process.env.GITHUB_ACTIONS === "true" &&
      process.env.GITHUB_REF === `refs/tags/p4-07-isolated-sanity-${P4_07_SANITY_CLONE_PROJECT_ID}` &&
      ["push", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME);
    const isolatedDeployment = appEnv === "staging" && vercelEnv === "production" &&
      process.env.SQUARE_ENVIRONMENT === "sandbox" &&
      process.env.LASH_RELEASE_SCHEDULER_PROFILE === "off" &&
      /^[a-f0-9]{40}$/u.test(process.env.STAGING_RELEASE_COMMIT ?? "") &&
      process.env.VERCEL_GIT_COMMIT_SHA === process.env.STAGING_RELEASE_COMMIT;
    if (isolatedCi || isolatedDeployment) {
      if (process.env.NEXT_PUBLIC_SANITY_DATASET !== expectedDatasets.staging) {
        errors.push("Invalid env var: NEXT_PUBLIC_SANITY_DATASET for P4-07 Sanity clone");
      }
      return;
    }
  }

  // Non-hosted builds may read the reviewed staging CMS without claiming a
  // hosted application environment or a Vercel/gateway identity.
  if (
    appEnv === "local" &&
    !isLaunchEnvironment &&
    value === SANITY_PROJECT_BINDINGS.stagingProjectId
  ) {
    if (process.env.NEXT_PUBLIC_SANITY_DATASET !== expectedDatasets.staging) {
      errors.push(
        "Invalid env var: NEXT_PUBLIC_SANITY_DATASET for local staging Sanity project; expected staging-2026-05-10",
      );
    }
    return;
  }

  const expectedProject = appEnv === "staging"
    ? SANITY_PROJECT_BINDINGS.stagingProjectId
    : SANITY_PROJECT_BINDINGS.productionProjectId;
  if (value !== expectedProject) {
    errors.push(
      "Malformed env var: NEXT_PUBLIC_SANITY_PROJECT_ID must match launch project ID",
    );
  }
}

function validateApiVersion(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    errors.push(
      "Malformed env var: NEXT_PUBLIC_SANITY_API_VERSION must use YYYY-MM-DD",
    );
  }
}

function validateUrl(name, value) {
  try {
    new URL(value);
  } catch {
    errors.push(`Malformed env var: ${name} must be a valid URL`);
  }
}

function validateCanonicalHttpsOrigin(name, value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "/" && url.pathname !== "")
    ) {
      throw new Error("not canonical");
    }
  } catch {
    errors.push(`Malformed env var: ${name} must be a canonical HTTPS origin`);
  }
}

function isStrongOperationalSecret(value) {
  const normalized = value.trim();
  return Buffer.byteLength(normalized) >= 32 && new Set(normalized).size >= 12;
}

function validateEmail(name, value) {
  if (!value.includes("@")) {
    errors.push(`Malformed env var: ${name} must include @`);
  }
}

function validateBase64EncryptionKey(name, value) {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    errors.push(`Malformed env var: ${name} must be base64-encoded 32 bytes`);
    return;
  }

  const key = Buffer.from(value, "base64");

  if (key.length !== 32 || key.toString("base64") !== value) {
    errors.push(`Malformed env var: ${name} must be base64-encoded 32 bytes`);
  }
}

function validateEmailList(name, value) {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  if (entries.length === 0 || entries.some((entry) => !entry.includes("@"))) {
    errors.push(
      `Malformed env var: ${name} must be a comma-separated email list`,
    );
  }
}

function validateSquareEnvironment(value) {
  if (value !== "sandbox" && value !== "production") {
    errors.push(
      "Malformed env var: SQUARE_ENVIRONMENT must be sandbox or production",
    );
  }
}

function validateHttpsUrl(name, value) {
  validateUrl(name, value);

  try {
    const parsed = new URL(value);

    if (parsed.protocol !== "https:") {
      errors.push(`Malformed env var: ${name} must use https`);
    }
  } catch {
    // validateUrl already records the error.
  }
}
