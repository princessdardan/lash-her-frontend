import { randomBytes } from "node:crypto";

const acceptancePath = "/api/internal/ephemeral-staging/acceptance";

export async function verifyBrowserAcceptance({ browser, stage, slug, bypass, acceptanceKey, now = Date.now }) {
  const origin = stage.deployment.url;
  if (!/^https:\/\/[a-z0-9-]+\.vercel\.app$/u.test(origin) || !bypass || !/^[a-f0-9]{64}$/u.test(acceptanceKey) ||
    !/^fixture-[a-f0-9-]{36}$/u.test(slug)) throw new Error("Exact protected staging browser target required");
  const challenge = randomBytes(16).toString("hex");
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  try {
    await context.route("**/*", async route => {
      if (new URL(route.request().url()).origin !== origin) return route.abort();
      // Never send the bypass header through a redirect or to another origin.
      const response = await route.fetch({ maxRedirects: 0, timeout: 12_000,
        headers: { ...route.request().headers(), "x-vercel-protection-bypass": bypass } });
      if (response.status() >= 300 && response.status() < 400) return route.abort();
      await route.fulfill({ response });
    });
    const page = await context.newPage();
    const result = await page.goto(origin + "/", { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (!result?.ok() || await page.getByText("Skip to main content", { exact: true }).count() !== 1) {
      throw new Error("Protected Next.js browser storefront did not render");
    }
    const course = await page.goto(`${origin}/courses/${slug}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (!course?.ok()) throw new Error("Protected browser Course did not render");
    await page.getByRole("heading", { name: `Ephemeral course ${stage.releaseId}`, level: 1 }).waitFor({ timeout: 10_000 });
    function api(method, query = "", input, csrf = true) {
      return page.evaluate(async ({ path, method, input, csrf }) => {
        const response = await fetch(path, { method, redirect: "error", cache: "no-store",
          ...(input ? { headers: { "content-type": "application/json", ...(csrf ? { "x-lash-csrf": "1" } : {}) },
            body: JSON.stringify(input) } : {}) });
        return { status: response.status, value: response.headers.get("content-type")?.includes("application/json") ? await response.json() : null };
      }, { path: acceptancePath + query, method, input, csrf });
    }
    async function check(result, expected) {
      const { status, value } = await result;
      if (status !== 200 || value?.state !== expected || value.challenge !== challenge ||
        value.launchNonce !== stage.launchNonce || value.deploymentId !== stage.deployment.id) {
        throw new Error(`Protected browser did not observe ${expected}`);
      }
    }
    if ((await api("GET", "?check=session")).status !== 401) throw new Error("Browser session was accepted without synthetic authentication");
    if ((await api("POST", "", { operation: "sign-in", proof: acceptanceKey, challenge }, false)).status !== 403) {
      throw new Error("Browser mutation without CSRF header was accepted");
    }
    if ((await api("POST", "", { operation: "sign-in", proof: "0".repeat(64), challenge })).status !== 401) {
      throw new Error("Browser accepted an invalid synthetic login");
    }
    if ((await api("POST", "", { operation: "sign-in", proof: acceptanceKey, challenge })).value?.state !== "signed-in") {
      throw new Error("Synthetic browser login failed");
    }
    await check(api("GET", "?check=session"), "authenticated");
    await check(api("GET", "?check=course"), "not-enrolled");
    await check(api("GET", "?check=community"), "not-projected");
    await check(api("POST", "", { operation: "enroll" }), "enrolled");
    await check(api("GET", "?check=course"), "course-visible");
    const deadline = Math.min(now() + 90_000, Date.parse(stage.expiresAt) - 60_000);
    for (;;) {
      const current = await api("GET", "?check=community");
      if (current.value?.state === "community-visible") {
        await check(current, "community-visible");
        break;
      }
      await check(current, "not-projected");
      if (now() >= deadline) throw new Error("Community worker did not project the new enrollment");
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    if ((await api("POST", "", { operation: "sign-out" })).status !== 204 ||
      (await api("GET", "?check=session")).status !== 401) throw new Error("Synthetic browser logout did not invalidate its session");
    return { state: "browser-verified", deploymentId: stage.deployment.id, launchNonce: stage.launchNonce, challenge,
      storefront: true, authentication: true, newEnrollment: true, communityProjection: true };
  } finally {
    await context.close();
  }
}
