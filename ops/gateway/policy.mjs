import routes from "./routes.json" with { type: "json" };
import { validEphemeralAcceptance } from "./ephemeral-acceptance.mjs";

export const COMMUNITY_APPLICATION_HEADER = "x-lash-community-application";

// Raw request targets are checked before URL parsing can normalize dot segments.
export function matchRoute(method, target, communityApplication = false) {
  if (typeof target !== "string" || target.length > 4096 ||
      !/^\/(?:course|community)\/[A-Za-z0-9/_-]+(?:\?[^#\s\\]*)?$/u.test(target)) return null;
  const [pathname] = target.split("?", 1);
  if (pathname.includes("//")) return null;
  const service = pathname.split("/", 3)[1];
  const path = pathname.slice(service.length + 1);
  return routes.find((route) => (route.service ?? "course") === service && route.method === method &&
    (route.communityApplication === true) === communityApplication &&
    new RegExp(`^${route.path.replace(/\{[^}]+\}/gu, "[A-Za-z0-9_-]+")}$`, "u").test(path)) ?? null;
}

export function validateConfig(config) {
  if (config === null || typeof config !== "object") throw new Error("Gateway configuration required");
  if (!validEphemeralAcceptance(config)) throw new Error("Invalid ephemeral acceptance scope");
  if (config.ephemeralExistingHost !== undefined && (config.ephemeralExistingHost !== true ||
    !config.ephemeralAcceptance || /^0+$/u.test(config.ephemeralAcceptance.launchNonce) ||
    !/^p1-[1-9][0-9]{0,19}-1$/u.test(config.admission?.releaseId ?? "") ||
    Date.parse(config.ephemeralAcceptance.expiresAt) > Date.now() + 2 * 3_600_000 ||
    config.publicHost !== `p5-${config.ephemeralAcceptance.launchNonce}.invalid` ||
    config.ownerId !== "team_2Hrn5eMZyZxfAWdmYvyKi9t3" || config.projectId !== "prj_g0158c5rJJcTIkzxLefwE4oXBp6z" ||
    config.issuer !== "https://oidc.vercel.com/dardan-demiris-projects" ||
    config.audience !== "https://vercel.com/dardan-demiris-projects" ||
    config.subject !== "owner:dardan-demiris-projects:project:lash-her-ephemeral-synthetic:environment:production")) {
    throw new Error("Invalid existing-host synthetic gateway scope");
  }
  if ((config.ephemeralClientCaFile !== undefined || config.ephemeralCourseSlug !== undefined) && (config.appEnv !== "staging" ||
    (!config.ephemeralExistingHost && !/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(config.publicHost ?? "")) ||
    typeof config.ephemeralClientCaFile !== "string" || !config.ephemeralClientCaFile.startsWith("/") ||
    !/^fixture-[a-f0-9-]{36}$/u.test(config.ephemeralCourseSlug ?? "") || !config.admission ||
    !/^p1-[1-9][0-9]*-[1-9][0-9]*$/u.test(config.admission.releaseId ?? ""))) throw new Error("Invalid ephemeral gateway client CA");
  if (config.maintenance !== undefined && typeof config.maintenance !== "boolean") throw new Error("Invalid gateway maintenance mode");
  if (config.admission !== undefined && (config.admission === null ||
      typeof config.admission.file !== "string" || !config.admission.file.startsWith("/") ||
      !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(config.admission.releaseId ?? "") ||
      !/^[a-f0-9]{64}$/u.test(config.admission.candidateSha256 ?? ""))) throw new Error("Invalid gateway admission binding");
  const { issuer, audience, subject, ownerId, projectId, environment, publicHost, courseOrigin } = config;
  if (typeof issuer !== "string" || !/^https:\/\/oidc\.vercel\.com(?:\/[a-z0-9-]+)?$/u.test(issuer) ||
      typeof audience !== "string" || !/^https:\/\/vercel\.com\/[a-z0-9-]+$/u.test(audience) ||
      typeof subject !== "string" || !/^owner:[a-z0-9-]+:project:[a-z0-9-]+:environment:production$/u.test(subject) ||
      typeof ownerId !== "string" || !/^team_[A-Za-z0-9]+$/u.test(ownerId) ||
      typeof projectId !== "string" || !/^prj_[A-Za-z0-9]+$/u.test(projectId) || environment !== "production" ||
      !["staging", "production"].includes(config.appEnv) ||
      typeof publicHost !== "string" || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::[0-9]+)?$/u.test(publicHost) ||
      typeof courseOrigin !== "string") throw new Error("Invalid gateway identity or origin configuration");
  const upstream = new URL(courseOrigin);
  if (upstream.protocol !== "https:" || upstream.username || upstream.password ||
      upstream.pathname !== "/" || upstream.search || upstream.hash) throw new Error("Private upstream must be an HTTPS origin");
  if (config.communityOrigin !== undefined) {
    const community = new URL(config.communityOrigin);
    if (community.protocol !== "https:" || community.username || community.password || community.pathname !== "/" || community.search || community.hash) throw new Error("Private upstream must be an HTTPS origin");
  }
  for (const field of ["tlsKeyFile", "tlsCertFile", "upstreamCaFile"]) {
    if (typeof config[field] !== "string" || !config[field].startsWith("/")) throw new Error("TLS files must use absolute paths");
  }
  return Object.freeze({ ...config });
}

export class MinuteBudget {
  #windows = new Map();
  constructor(limits, now = Date.now) {
    this.limits = limits;
    this.now = now;
  }
  consume(key) {
    if (!Object.hasOwn(this.limits, key)) throw new Error("Unknown budget");
    const now = this.now();
    let entry = this.#windows.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + 60_000 };
      this.#windows.set(key, entry);
    }
    entry.count++;
    return entry.count <= this.limits[key] ? 0 : Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
  }
}
