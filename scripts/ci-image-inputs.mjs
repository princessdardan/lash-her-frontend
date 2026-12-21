import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { frontendNonInputs, isApplicationTestIndependentPath, isBroadPlatformIndependentPath, isMigrationVerifierDependency, isRollbackHarnessPath, isSiteLayoutPath } from "./ci-application-scope.mjs";

const workflowPath = ".github/workflows/ci.yml";
const jobNames = { frontend: "frontend-operator-migrations", gateway: "gateway-and-platform", application: "application checks" };
const guard = "${{ steps.image-inputs.outputs.changed == 'true' }}";
const retainGuard = "${{ !cancelled() && steps.image-inputs.outputs.changed == 'true' }}";
const installGuard = "${{ steps.image-preflight.outputs.changed != 'false' }}";
const platformOrImageGuard = "${{ needs.application-scope.outputs.broad_platform != 'false' || steps.image-inputs.outputs.changed == 'true' }}";
// Keep the exceptions exact. Some host tests and runbooks are themselves
// referenced by PostgreSQL recovery fixtures and must still trigger CI.
const frontendDirectories = ["ops/platform/", "ops/staging/", "ops/gateway/runtime/", "drizzle/", "contracts/api-integration/", "vendor/"];
const frontendFiles = new Set([
  ".dockerignore", "package.json", "package-lock.json", "tsconfig.json",
  "src/lib/private-db/migration-lineage.ts",
  "scripts/api-contract-tools.mjs", "scripts/api-contract-compatibility-review.mjs", "scripts/register-server-only-test.mjs",
  // Gateway inputs mounted by the frontend PostgreSQL fixtures.
  "ops/gateway/routes.json", "ops/gateway/assessment-attempt.mjs", "ops/gateway/lesson-resume-position.mjs",
  "ops/gateway/staging-owner-authoring.mjs", "ops/gateway/staging-owner-authoring-fixture.json",
  "ops/gateway/staging-review-community.mjs", "ops/gateway/staging-review-notifications.mjs",
]);

const gatewayPublisherInputs = new Set([
  ".github/workflows/frontend-release-images.yml",
  "ops/platform/frontend-migration-deps/package.json",
  "ops/platform/frontend-migration-deps/package-lock.json",
  "scripts/ci-image-inputs.mjs",
  "scripts/ci-image-inputs.test.mjs",
  "scripts/release-qualification/tested-frontend-image.mjs",
  "scripts/release-qualification/unpack-tested-frontend-image.py",
]);

function imageInput(target, path) {
  if (path === "ops/platform/prewarm-candidate-runtime.mjs") return true;
  if (target === "frontend") {
    if (frontendNonInputs.has(path)) return false;
    return frontendFiles.has(path) || frontendDirectories.some(directory => path.startsWith(directory));
  }
  return gatewayPublisherInputs.has(path) ||
    (path.startsWith("ops/gateway/") && path !== "ops/gateway/README.md" && !/^ops\/gateway\/[^/]+\.test\.mjs$/u.test(path));
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function changedPaths(eventName, event) {
  const pr = eventName === "pull_request";
  const base = pr ? event?.pull_request?.base?.sha : event?.before;
  const head = pr ? event?.pull_request?.head?.sha : event?.after;
  const revision = value => /^[0-9a-f]{40}$/u.test(value ?? "") && !/^0+$/u.test(value);
  if (!revision(base) || !revision(head)) return null;
  try {
    // PRs compare the submitted changes with their merge base. Pushes compare
    // the two branch states, including multi-commit pushes and merge commits.
    const start = pr ? git("merge-base", "--all", base, head).trim() : base;
    if (!revision(start)) return null;
    const paths = git("diff", "--name-only", "--no-renames", "-z", start, head, "--").split("\0").filter(Boolean);
    return { start, head, paths };
  } catch {
    return null;
  }
}

function imageConfiguration(target, revision) {
  // Most pushes can be classified with just Git and Node, before npm ci.
  const { parse } = createRequire(import.meta.url)("yaml");
  const workflow = parse(git("show", `${revision}:${workflowPath}`));
  const { steps, ...job } = workflow.jobs[jobNames[target]];
  const buildx = steps.findIndex(step => step.uses?.startsWith("docker/setup-buildx-action@"));
  if (buildx < 0) throw new Error("Expected image build setup in CI");
  const imageSteps = steps.filter((step, index) =>
    index >= buildx && step.id !== "image-inputs" && step.id !== "image-preflight" ||
    step.uses?.startsWith("docker/setup-docker-action@") ||
    step.uses?.startsWith("actions/setup-node@") || step.run === "npm ci");
  const { defaults, env, permissions } = workflow;
  return { defaults, env, permissions, job, steps: imageSteps.map(step => {
    // Selection guards do not change the build or scan configuration.
    const { if: condition, ...definition } = step;
    if (!condition || condition === guard || condition === platformOrImageGuard || (step.run === "npm ci" && condition === installGuard)) return definition;
    return { ...definition, if: condition === retainGuard ? "${{ !cancelled() }}" : condition };
  }) };
}

function presentationCandidate(eventName, event, diff) {
  if (!diff?.paths.length || diff.paths.length > 16 || !diff.paths.every(isSiteLayoutPath)) return false;
  try {
    const parent = eventName === "pull_request" ? event.pull_request.base.sha : git("rev-parse", diff.head + "^").trim();
    return parent === diff.start && git("rev-parse", "HEAD").trim() === diff.head &&
      diff.paths.every(path => [diff.start, diff.head].every(revision =>
        git("--no-replace-objects", "--literal-pathspecs", "ls-tree", "-z", revision, "--", path).startsWith("100644 blob ")));
  } catch {
    return false;
  }
}

async function verifiedPresentationComments(diff) {
  try {
    const compiler = createRequire(new URL("../tools/api-contract-toolchain/package.json", import.meta.url))("./node_modules/typescript");
    if (compiler.version !== "5.9.3") return false;
    const { omitStandaloneJsxComments } = await import("./release-qualification/presentation-comments.mjs");
    const normalized = (revision, path) => omitStandaloneJsxComments(compiler, path,
      execFileSync("git", ["--no-replace-objects", "show", revision + ":" + path], {
        encoding: "utf8", timeout: 10_000, maxBuffer: 262_144, stdio: ["ignore", "pipe", "pipe"],
      }), { ordinaryOnly: true });
    return diff.paths.every(path => normalized(diff.start, path) === normalized(diff.head, path));
  } catch {
    return false;
  }
}

async function applicationScope(eventName, event, preflight) {
  const full = reason => ({ reason, build: true, platform: true, ownedMigration: true, rollback: true });
  if (eventName === "workflow_dispatch") return preflight ? false : full("Explicit release qualification");
  if (eventName !== "pull_request" &&
      !(eventName === "push" && ["refs/heads/main", "refs/heads/staging"].includes(event?.ref) &&
        event.forced !== true && event.deleted !== true)) return preflight ? false : full("Application scope unavailable");
  const diff = changedPaths(eventName, event);
  const candidate = presentationCandidate(eventName, event, diff);
  if (preflight) return candidate;
  if (!diff?.paths.length) return full("Change range unavailable");
  const verifiedComments = candidate && process.env.CI_PRESENTATION_COMPILER_READY === "true" && await verifiedPresentationComments(diff);
  const application = !verifiedComments && !diff.paths.every(isApplicationTestIndependentPath);
  const platform = !diff.paths.every(isBroadPlatformIndependentPath);
  return {
    reason: application ? "Application inputs cannot be excluded" : null,
    build: application,
    platform,
    ownedMigration: platform || diff.paths.some(isMigrationVerifierDependency),
    rollback: diff.paths.some(isRollbackHarnessPath),
    verifiedComments,
  };
}

function qualificationReason(target, eventName, event, preflight) {
  if (eventName === "workflow_dispatch") return "Explicit release qualification";
  if (target === "frontend" && eventName === "push" && event?.ref === "refs/heads/main") {
    return "Main pushes require a source-bound PostgreSQL schema summary";
  }
  const diff = changedPaths(eventName, event);
  if (!diff) return "Change range unavailable";
  if (diff.paths.some(path => imageInput(target, path))) return "Image or qualification fixture inputs changed";
  if (diff.paths.includes(workflowPath)) {
    if (preflight) return "Workflow comparison requires installed dependencies";
    try {
      if (!isDeepStrictEqual(imageConfiguration(target, diff.start), imageConfiguration(target, diff.head))) {
        return "Image qualification configuration changed";
      }
    } catch {
      return "Prior image qualification configuration unavailable";
    }
  }
  return null;
}

const target = process.argv[2];
if (!Object.hasOwn(jobNames, target)) throw new Error("Expected frontend, gateway or application target");
const eventName = process.env.GITHUB_EVENT_NAME;
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
if (target === "application" && process.argv[3] === "--presentation-preflight") {
  console.log(await applicationScope(eventName, event, true));
} else {
  const scope = target === "application" ? await applicationScope(eventName, event, false) : undefined;
  const reason = scope ? scope.reason : qualificationReason(target, eventName, event, process.argv[3] === "--preflight");
  const build = scope ? `build_changed=${scope.build}\nbroad_platform=${scope.platform}\nowned_migration=${scope.ownedMigration}\nrollback_inputs=${scope.rollback}\n` : "";
  appendFileSync(process.env.GITHUB_OUTPUT, `changed=${Boolean(reason)}\n${build}`);
  console.log(scope?.verifiedComments
    ? "Application checks: the reviewed compiler verified standalone JSX comments only."
    : reason ? `${jobNames[target]}: ${reason}.` : `${jobNames[target]}: skipped because its inputs did not change.`);
  if (scope) console.log(scope.platform
    ? "Platform fixtures: their inputs cannot be excluded."
    : "Platform fixtures: skipped because their inputs did not change.");
}
