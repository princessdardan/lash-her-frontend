import { isGithubId, isRevision } from "../source-policy.mjs";
import { ACCEPTANCE_MAX_AGE } from "./evidence.mjs";

export function formatAcceptanceSummary(candidate, stage, evidence, { productionPreflight = false } = {}) {
  const lines = [
    "## Staging acceptance for production review", "",
    `Release \`${stage.releaseId}\` · launch \`${stage.launchNonce}\` · candidate SHA-256 \`${stage.candidateSha256}\``,
    `[Protected staging deployment](${stage.deployment.url}) · \`${stage.deployment.id}\``,
    `Accepted ${evidence.checkedAt} · staging expires ${stage.expiresAt} · review deadline ${new Date(Date.parse(evidence.checkedAt) + ACCEPTANCE_MAX_AGE).toISOString()}`, "",
    "| Component | Main commit | CI run / attempt | Required checks | Migrations applied in disposable DB |",
    "| --- | --- | --- | --- | ---: |",
  ];
  for (const component of ["frontend", "course", "community"]) {
    const row = candidate.sources[component];
    const applied = stage.hostChecks.migrations[component].applied;
    if (!isRevision(row.commit) || !isGithubId(row.ciRunId) || !Number.isSafeInteger(row.ciAttempt) || row.ciAttempt < 1 ||
      row.requiredChecks !== "passed" || !Number.isSafeInteger(applied) || applied < 1) throw new Error("Verified summary evidence required");
    lines.push(`| ${component} | \`${row.commit}\` | ${row.ciRunId} / ${row.ciAttempt} | Passed | ${applied} |`);
  }
  const trigger = candidate.sourceApproval?.trigger;
  const origin = ["frontend", "course", "community"].includes(trigger?.source) ? `${trigger.source} main CI` : "operator dispatch";
  const reused = Object.values(candidate.artifacts).filter(row => row.buildMode === "reused").length;
  lines.push("", `Candidate triggered by ${origin}. The signed candidate qualified six immutable images, ${reused} reused.`, "",
    "- Protected browser storefront, synthetic session, new Course enrollment, and Community projection passed.",
    "- Mutual TLS, workload OIDC, and expected worker readiness passed. Square Sandbox authorization and cancellation passed.",
    productionPreflight
      ? "- Production scope is governed by the separately signed preflight below. Customer sign-in, Academy, paid Course checkout and Community stay disabled."
      : "- Production is review-only. Migration execution, production smoke checks and recovery are outside this request.", "");
  return lines.join("\n");
}
