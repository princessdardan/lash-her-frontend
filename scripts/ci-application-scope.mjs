export const frontendNonInputs = new Set([
  "ops/platform/host/frontend_transfer.py",
  "ops/platform/host/frontend_transfer_test.py",
  "ops/platform/README.md", "ops/platform/source-gate.md",
  "ops/staging/README.md", "ops/staging/pending-configuration.md",
  "ops/staging/providers.md", "ops/staging/release-store.md", "ops/staging/webhook-ingress.md",
]);
export function isApplicationIndependentPath(path) {
  return typeof path === "string" && (frontendNonInputs.has(path) ||
    /^(?:README|AGENTS|API-INTEGRATION-EXECUTION|docs\/.+)\.md$/u.test(path));
}
