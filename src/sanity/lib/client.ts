import { createClient } from "next-sanity";

import { apiVersion, dataset, projectId } from "../env";
import { ephemeralFrontend } from "@/lib/env/ephemeral-frontend.mjs";
import { readEphemeralEditorialFixture } from "@/data/ephemeral-editorial-fixture";

const configuredClient = createClient({
  projectId,
  dataset,
  apiVersion,
  perspective: "published",
  useCdn: ephemeralFrontend ? false : process.env.VERCEL_ENV !== "preview",
  ...(ephemeralFrontend ? { apiHost: "https://synthetic-cms.invalid", useProjectHostname: false } : {}),
});

export const client = ephemeralFrontend ? new Proxy(configuredClient, {
  get(target, field, receiver) {
    if (field === "fetch") return async (query: string) => readEphemeralEditorialFixture(query);
    if (field === "withConfig" || field === "clone") return () => receiver;
    // Only the read interface is available on the synthetic deployment.
    if (field === "config") return () => target.config();
    return undefined;
  },
}) : configuredClient;
