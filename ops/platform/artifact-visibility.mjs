import { ARTIFACT_COMPONENTS } from "./artifact-build-inputs.mjs";
import { readBoundedJson } from "./release-inputs.mjs";
import { SOURCE_OPERATOR_ID, SOURCE_REPOSITORIES } from "./source-policy.mjs";

export async function verifyPrivateApiPackages(token, fetch = globalThis.fetch) {
  if (!token) throw new Error("Coordinator package read access required");
  const owner = SOURCE_REPOSITORIES.frontend.split("/")[0];
  const expected = ARTIFACT_COMPONENTS.filter(component => component.source !== "frontend").map(component => component.image);
  await Promise.all(expected.map(async name => {
    const url = `https://api.github.com/users/${owner}/packages/container/${name}`;
    const packageInfo = await readBoundedJson(await fetch(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10" },
      redirect: "error", signal: AbortSignal.timeout(10_000),
    }));
    if (packageInfo?.name !== name || packageInfo.package_type !== "container" ||
        packageInfo.owner?.login !== owner || String(packageInfo.owner.id) !== SOURCE_OPERATOR_ID) {
      throw new Error("Exact API package identity required before publication");
    }
    if (packageInfo.visibility !== "private") throw new Error("All four API packages must be private before publication");
  }));
}
