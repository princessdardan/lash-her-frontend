import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const documentationPaths = new Set([
  "README.md",
  "AGENTS.md",
  "API-INTEGRATION-EXECUTION.md",
  "API-INTEGRATION-PLAN.md",
  "docs/ci-scope-measurement.md",
  "docs/api-integration/README.md",
  "docs/course-community-enrollment-runbook.md",
]);
const revision = value => typeof value === "string" && /^(?!0{40}$)[a-f0-9]{40}$/u.test(value);
const ordinary = "100644";
const missing = "000000";

export function isDocumentationPath(path) {
  return documentationPaths.has(path);
}

// Both local Git and remote tree readers normalize their file changes to this
// shape. An executable, symlink, submodule or uncertain mode is runtime input.
export function documentationOnlyChanges(changes) {
  return Array.isArray(changes) && changes.length > 0 && changes.length <= 300 &&
    changes.every(change => change && isDocumentationPath(change.path) &&
      ((change.before === ordinary && (change.after === ordinary || change.after === missing)) ||
        (change.before === missing && change.after === ordinary))) &&
    new Set(changes.map(change => change.path)).size === changes.length;
}

export function documentationOnlyEvent(eventName, event, cwd = process.cwd()) {
  const pr = eventName === "pull_request";
  const push = eventName === "push" && ["refs/heads/main", "refs/heads/staging"].includes(event?.ref) &&
    event.forced === false && event.deleted === false && event.created === false;
  if (!pr && !push) return false;
  const base = pr ? event?.pull_request?.base?.sha : event.before;
  const head = pr ? event?.pull_request?.head?.sha : event.after;
  if (!revision(base) || !revision(head) || head === base) return false;
  const git = (...args) => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd, encoding: "utf8", timeout: 10_000, maxBuffer: 1_000_000, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const actual = git("rev-parse", "HEAD").trim();
    const parents = git("show", "-s", "--format=%P", "HEAD").trim();
    if (pr) {
      if (actual === head) {
        if (git("merge-base", base, head).trim() !== base) return false;
      } else if (parents !== `${base} ${head}`) return false;
    } else if (actual !== head || parents.split(" ")[0] !== base) return false;
    const records = git("diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff",
      "--no-textconv", "-z", base, "HEAD", "--").split("\0");
    if (records.pop() !== "" || records.length % 2 !== 0) return false;
    const changes = [];
    for (let index = 0; index < records.length; index += 2) {
      const metadata = /^:([0-7]{6}) ([0-7]{6}) [a-f0-9]{40} [a-f0-9]{40} [AMD]$/u.exec(records[index]);
      if (!metadata) return false;
      changes.push({ path: records[index + 1], before: metadata[1], after: metadata[2] });
    }
    return documentationOnlyChanges(changes);
  } catch {
    return false;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let event;
  try { event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")); } catch { /* Unknown event. */ }
  const selected = documentationOnlyEvent(process.env.GITHUB_EVENT_NAME, event);
  appendFileSync(process.env.GITHUB_OUTPUT, `documentation_only=${selected}\n`);
  const summary = selected
    ? "Only allowlisted documentation changed. Application, database, image and release workloads are out of scope."
    : "Documentation-only scope was not established. The ordinary change checks apply.";
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
  console.log(summary);
}
