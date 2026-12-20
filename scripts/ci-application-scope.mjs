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
const qualificationOnlyPaths = new Set([
  "ops/platform/phase2-harness-profile.mjs",
  "ops/platform/published-recovery-harness.mjs",
  "scripts/release-qualification/run-private-qualification.mjs",
  "scripts/release-qualification/rollback-recovery.test.mjs",
]);

export function isApplicationIndependentPath(path) {
  return typeof path === "string" && (frontendNonInputs.has(path) ||
    /^(?:README|AGENTS|API-INTEGRATION-EXECUTION|docs\/.+)\.md$/u.test(path));
}

export function isApplicationTestIndependentPath(path) {
  return isApplicationIndependentPath(path) || qualificationOnlyPaths.has(path);
}
