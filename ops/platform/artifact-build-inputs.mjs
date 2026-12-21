import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRevision, SOURCE_REPOSITORIES, SOURCE_WORKFLOW } from "./source-policy.mjs";

export const ARTIFACT_COMPONENTS = Object.freeze([
  { key: "gateway", env: "GATEWAY", source: "frontend", local: "gateway" },
  { key: "frontendMigration", env: "FRONTEND_MIGRATION", source: "frontend", local: "frontend-migration", sourceBound: true },
  { key: "courseRuntime", env: "COURSE_RUNTIME", source: "course", local: "course-runtime" },
  { key: "courseMigration", env: "COURSE_MIGRATION", source: "course", local: "course-migration", sourceBound: true },
  { key: "communityRuntime", env: "COMMUNITY_RUNTIME", source: "community", local: "community-runtime" },
  { key: "communityMigration", env: "COMMUNITY_MIGRATION", source: "community", local: "community-migration", sourceBound: true },
].map(component => Object.freeze({ ...component, image: `lash-her-platform-${component.local}` })));

export const artifactHash = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
export const isArtifactDigest = value => typeof value === "string" && /^sha256:[0-9a-f]{64}$/u.test(value) && !/^sha256:0+$/u.test(value);
export const artifactRepository = component => `ghcr.io/princessdardan/${component.image}`;
export const sourceDirectory = (root, name) => join(root, SOURCE_REPOSITORIES[name].split("/")[1]);
export const ARTIFACT_PLATFORM = "linux/amd64";

// These exact recipes have been reviewed for their COPY/RUN inputs. A recipe
// change builds normally until its input closure is reviewed and registered.
const apiRecipe = {
  course: "cd66454f80a62c01bbea11a346483020cad798f50b5802a96c71749c270f5db2",
  community: "bedaaafabcf91faf7558c0331223e50c722124edec900748296b9ec33fc1bc4a",
};
const apiShared = ["Dockerfile", "package.json", "package-lock.json", "tsconfig.json", "ops/runtime"];
const frontendMigration = [
  "ops/platform/Dockerfile.frontend-migration", "ops/platform/frontend-migration-deps",
  "ops/platform/frontend-migration.mjs", "ops/platform/frontend-schema.mjs", "ops/platform/frontend-image.mjs",
  "ops/platform/frontend-image-source.mjs", "ops/platform/source-checkout.mjs", "ops/platform/release-inputs.mjs",
  "ops/platform/source-policy.mjs", "ops/platform/release.mjs", "ops/platform/qualification-target-profile.mjs",
  "ops/platform/qualification-target-profiles.json", "ops/platform/p2-profiled-current-probe.mjs",
  "ops/platform/p2-recovery-current-probe.mjs", "ops/platform/p2-frontend-replacement-probe.mjs",
  "ops/platform/frontend-admission-bootstrap.mjs", "ops/platform/p2-frontend-replacement-abort.mjs",
  "ops/platform/p2-frontend-replacement-written.mjs", "ops/platform/p2-frontend-replacement-closed.mjs",
  "ops/platform/p600-offline-rehearsal.mjs", "ops/platform/frontend-managed-neon-catalog.mjs",
  "ops/platform/managed-neon-replacement-catalog.json", "ops/platform/p407-frontend-bootstrap.mjs",
  "ops/platform/p506-frontend-bootstrap.mjs", "src/lib/private-db/migration-lineage.ts",
  "scripts/api-contract-tools.mjs", "scripts/api-contract-compatibility-review.mjs",
  "contracts/api-integration/v1/manifest.json", "contracts/api-integration/p2-candidate",
  "drizzle", "ops/gateway/runtime",
];
const apiMigration = [
  "tsconfig.migration-build.json", "src/config/database-url.ts", "src/db/client.ts", "src/db/schema.ts",
  "src/db/operator-migration.ts", "src/db/migration-lineage.ts", "src/db/migration-release.ts",
  "src/db/migration-schema.ts", "src/db/qualification-target-profile.ts",
  "scripts/run-operator-migration.ts", "scripts/check-migration-lineage.ts", "drizzle",
];
const courseMigration = ["src/courses/content.ts", "src/quizzes/quiz-document.ts",
  "src/legacy-courses/plan.ts", "src/legacy-courses/import.ts", "scripts/run-lightsail-synthetic-import.ts"];
const fingerprintPolicyFiles = [SOURCE_WORKFLOW, "ops/platform/artifact-build-inputs.mjs",
  "ops/platform/artifact-reuse.mjs", "ops/platform/artifact-candidate.mjs",
  "ops/platform/qualify-isolated-runtime.sh", "ops/platform/prewarm-candidate-runtime.mjs",
  "ops/platform/release.mjs", "ops/platform/source-policy.mjs"];

function recipe(component) {
  if (component.key === "gateway") return {
    file: "ops/gateway/Dockerfile", sha: "dea248ef220d320133212c8f5e62f341e19a1f68e76effb84ef55c2135b5f0a3",
    ignore: "ops/gateway/.dockerignore", inputs: ["ops/gateway"],
  };
  if (component.key === "frontendMigration") return {
    file: "ops/platform/Dockerfile.frontend-migration", sha: "6847d494273146d3996579e0f083eecc052465f773b5a00272bbe317325f75c1",
    ignore: ".dockerignore", inputs: frontendMigration,
  };
  const inputs = component.sourceBound
    ? [...apiMigration, ...(component.source === "course" ? courseMigration : [])]
    : ["tsconfig.build.json", "src"];
  return { file: "Dockerfile", sha: apiRecipe[component.source], ignore: ".dockerignore", inputs: [...apiShared, ...inputs] };
}

// The separate migration equivalence check uses the same reviewed recipe
// closure. Existing release fingerprints continue binding the literal SHA.
export function migrationImageRecipe(key) {
  const component = ARTIFACT_COMPONENTS.find(item => item.key === key && item.sourceBound);
  if (!component) throw new Error("Reviewed migration component required");
  const specification = recipe(component);
  return { source: component.source, ...specification, inputs: [...specification.inputs] };
}

export function isReviewedNativeRecipe(kind, bytes) {
  const sha = artifactHash(bytes).slice(7);
  if (kind === "api") return Object.values(apiRecipe).includes(sha);
  const component = ARTIFACT_COMPONENTS.find(item => item.key === (kind === "gateway" ? "gateway" : "frontendMigration"));
  return sha === recipe(component).sha;
}

function fileFingerprint(root, path) {
  const file = join(root, path), stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 32_000_000) throw new Error("Unsupported image input");
  return artifactHash(readFileSync(file));
}

// A clean, pinned checkout is required by the caller. Use the Git tree for
// file membership and mode, then hash the actual bytes used by the recipe.
function sourceFiles(root, revision, spec) {
  const paths = [...spec.inputs, spec.ignore, `${spec.file}.dockerignore`];
  const tree = execFileSync("git", ["-C", root, "ls-tree", "-r", "-z", revision, "--", ...paths],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 8_000_000, stdio: ["ignore", "pipe", "pipe"] });
  return tree.split("\0").filter(Boolean).map(entry => {
    const match = /^(100644|100755) blob [a-f0-9]{40}\t([A-Za-z0-9_./@+()[\],=-]+)$/u.exec(entry);
    if (!match) throw new Error("Unsupported image input tree");
    const [, mode, path] = match;
    return { path, mode, sha256: fileFingerprint(root, path) };
  });
}

export function artifactBuildInputs(root, proof) {
  const frontend = sourceDirectory(root, "frontend");
  const policy = fingerprintPolicyFiles.map(path => [path, fileFingerprint(frontend, path)]);
  return Object.fromEntries(ARTIFACT_COMPONENTS.map(component => {
    try {
      const revision = proof.sources[component.source].commit;
      if (!isRevision(revision)) throw new Error("Exact image input revision required");
      const source = sourceDirectory(root, component.source), spec = recipe(component);
      const files = sourceFiles(source, revision, spec);
      if (files.find(file => file.path === spec.file)?.sha256 !== `sha256:${spec.sha}` ||
          !files.some(file => file.path.endsWith("package-lock.json"))) return [component.key, null];
      return [component.key, artifactHash(JSON.stringify({
        version: 1, component: component.key, platform: ARTIFACT_PLATFORM, policy, files,
        contract: [proof.contractManifestSha256, proof.phase2ContractManifestSha256],
        // The frontend image embeds this SHA. All migration image labels
        // must also agree with the selected migration-job source identity.
        ...(component.sourceBound ? { sourceCommit: revision } : {}),
      }))];
    } catch {
      return [component.key, null];
    }
  }));
}
