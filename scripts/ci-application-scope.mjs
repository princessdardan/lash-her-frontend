export const frontendNonInputs = new Set([
  "ops/platform/host/frontend_transfer.py",
  "ops/platform/host/frontend_transfer_test.py",
  "ops/platform/README.md", "ops/platform/source-gate.md",
  "ops/staging/README.md", "ops/staging/pending-configuration.md",
  "ops/staging/providers.md", "ops/staging/release-store.md", "ops/staging/webhook-ingress.md",
]);
// These files exercise the release coordinator and owned rollback fixture.
// They are outside the application and browser scope, but can still affect
// platform qualification inputs.
const rollbackHarnessPaths = new Set([
  "ops/platform/phase2-harness-profile.mjs",
  "ops/platform/published-recovery-harness.mjs",
]);
const platformDiagnosticTests = new Set([
  "ops/platform/p2-known-ack-interrupted-restoration.test.mjs",
  "ops/platform/prepare-p2-identity-probe-fixtures.test.mjs",
]);
const qualificationOnlyPaths = new Set([
  ...rollbackHarnessPaths,
  "scripts/release-qualification/run-private-qualification.mjs",
  "scripts/release-qualification/rollback-recovery.test.mjs",
]);

// These inputs belong to release artifact transfer and private qualification.
const migrationVerifierDependencies = new Set([
  "ops/platform/frontend-migration-deps/package.json",
  "ops/platform/frontend-migration-deps/package-lock.json",
]);
const publisherOnlyPaths = new Set([
  ".github/workflows/frontend-release-images.yml",
  "ops/gateway/README.md",
  "scripts/ci-image-inputs.mjs",
  "scripts/ci-image-inputs.test.mjs",
]);

// The private EC2 release controls and their owned tests do not exercise
// application routes, PostgreSQL schemas or the legacy platform fixtures.
const privateStagingInfrastructurePaths = new Set([
  "infra/ephemeral-staging/private-ec2-activation.cfn.json",
  "infra/ephemeral-staging/private-ec2-bootstrap.ssm.json",
  "infra/ephemeral-staging/private-ec2-toolchain.sh",
  "ops/platform/ephemeral-expiry.test.mjs",
  "ops/platform/ephemeral-staging.test.mjs",
]);

export function isApplicationIndependentPath(path) {
  return typeof path === "string" && (frontendNonInputs.has(path) ||
    /^(?:README|AGENTS|API-INTEGRATION-EXECUTION|docs\/.+)\.md$/u.test(path));
}

export function isApplicationTestIndependentPath(path) {
  // This directory owns publisher, signing, custody and qualification tools.
  // Application, schema and browser fixtures live outside this boundary.
  const qualificationModule = /^scripts\/release-qualification\/[a-z0-9_-]+(?:\.test)?\.(?:mjs|py|sh)$/u;
  return isApplicationIndependentPath(path) || publisherOnlyPaths.has(path) || qualificationOnlyPaths.has(path) ||
    migrationVerifierDependencies.has(path) || platformDiagnosticTests.has(path) ||
    privateStagingInfrastructurePaths.has(path) || qualificationModule.test(path);
}

export function isSiteLayoutPath(path) {
  return /^src\/app\/\(site\)\/(?:[^/]+\/)*layout\.tsx$/u.test(path);
}

export function isBroadPlatformIndependentPath(path) {
  // Presentational route layouts and styles still run application CI. The
  // isolated platform programs and container contexts do not consume them.
  return (isApplicationTestIndependentPath(path) && !platformDiagnosticTests.has(path) &&
    !["ops/platform/host/frontend_transfer.py", "ops/platform/host/frontend_transfer_test.py"].includes(path)) ||
    isSiteLayoutPath(path) || /^src\/app\/\(site\)\/(?:[^/]+\/)*[^/]+\.module\.css$/u.test(path);
}

export function isRollbackHarnessPath(path) {
  return rollbackHarnessPaths.has(path);
}

export function isMigrationVerifierDependency(path) {
  return migrationVerifierDependencies.has(path);
}
