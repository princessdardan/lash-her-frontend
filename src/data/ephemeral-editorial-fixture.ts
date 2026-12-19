import { ephemeralFrontend } from "@/lib/env/ephemeral-frontend.mjs";

export function readEphemeralEditorialFixture<T>(query: string): T {
  if (!ephemeralFrontend) throw new Error("Synthetic editorial fixture requires an ephemeral release");
  const expression = query.trim();
  // The storefront and its layout run against in-process synthetic publications.
  if (/^\*\[_type\s*==\s*"homePage"\]\[0\]/u.test(expression)) {
    return { title: "Synthetic storefront", description: "Ephemeral staging fixture", blocks: [] } as T;
  }
  if (/^\*\[_type\s*==\s*"global"\]\[0\]/u.test(expression)) return null as T;
  if (/^\*\[/u.test(expression) && !/^\*\[[^\n]*?\]\[0\]/u.test(expression)) return [] as T;
  return null as T;
}
