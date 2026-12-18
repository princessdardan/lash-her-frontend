import { ARTIFACT_COMPONENTS } from "./artifact-build-inputs.mjs";
import { readBoundedJson } from "./release-inputs.mjs";
import { SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES } from "./source-policy.mjs";

export async function verifyPrivateApiPackages(token, fetch = globalThis.fetch) {
  if (!token) throw new Error("Coordinator package read access required");
  const owner = SOURCE_REPOSITORIES.frontend.split("/")[0];
  const expected = new Set(ARTIFACT_COMPONENTS.filter(component => component.source !== "frontend").map(component => component.image));
  const verified = new Set();
  for (let page = 1; page <= 5; page++) {
    const url = `https://api.github.com/users/${owner}/packages?package_type=container&visibility=private&per_page=100&page=${page}`;
    const rows = await readBoundedJson(await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    }));
    if (!Array.isArray(rows) || rows.length > 100) throw new Error("Package visibility inventory unavailable");
    for (const row of rows) {
      if (!expected.has(row?.name)) continue;
      if (verified.has(row.name) || row.visibility !== "private" || row.package_type !== "container" ||
        row.owner?.login !== owner || String(row.owner.id) !== SOURCE_OPERATOR_ID) {
        throw new Error("Exact private API package required before publication");
      }
      verified.add(row.name);
    }
    if (verified.size === expected.size) return;
    if (rows.length < 100) break;
  }
  throw new Error("All four existing API packages must be visible as private before publication");
}
