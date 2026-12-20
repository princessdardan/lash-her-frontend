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
  "scripts/release-qualification/gateway-reuse-binding.mjs",
  "scripts/release-qualification/gateway-reuse.test.mjs",
  "scripts/release-qualification/private-candidate-qualification.test.mjs",
  "scripts/release-qualification/tested-frontend-image.mjs",
  "scripts/release-qualification/unpack-tested-frontend-image.py",
]);

export function isApplicationIndependentPath(path) {
  return typeof path === "string" && (frontendNonInputs.has(path) ||
    /^(?:README|AGENTS|API-INTEGRATION-EXECUTION|docs\/.+)\.md$/u.test(path));
}

export function isApplicationTestIndependentPath(path) {
  return isApplicationIndependentPath(path) || publisherOnlyPaths.has(path) || qualificationOnlyPaths.has(path) ||
    migrationVerifierDependencies.has(path);
}

export function isBroadPlatformIndependentPath(path) {
  // Presentational route layouts and styles still run application CI. The
  // isolated platform programs and container contexts do not consume them.
  return (isApplicationTestIndependentPath(path) &&
    !["ops/platform/host/frontend_transfer.py", "ops/platform/host/frontend_transfer_test.py"].includes(path)) ||
    /^src\/app\/\(site\)\/(?:[^/]+\/)*(?:layout\.tsx|[^/]+\.module\.css)$/u.test(path);
}

export function isRollbackHarnessPath(path) {
  return rollbackHarnessPaths.has(path);
}

export function isMigrationVerifierDependency(path) {
  return migrationVerifierDependencies.has(path);
}
