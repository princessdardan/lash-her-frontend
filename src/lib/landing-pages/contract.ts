import type { CampaignAttribution } from "@/lib/highlevel/attribution";

// Keep aligned with top-level app routes and next.config.ts redirects.
export const RESERVED_LANDING_PAGE_SLUGS = new Set([
  "academy",
  "account",
  "admin",
  "api",
  "booking",
  "checkout",
  "community",
  "contact",
  "courses",
  "gallery",
  "homepage",
  "policies",
  "products",
  "services",
  "sign-in",
  "staging-review",
  "studio",
  "training",
  "training-programs",
]);

export function validateLandingPageSlug(value: unknown): true | string {
  if (
    typeof value !== "string" ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) ||
    value.length > 96
  ) {
    return "Use 1–96 lowercase letters, numbers, and single hyphens between words.";
  }
  return RESERVED_LANDING_PAGE_SLUGS.has(value)
    ? "This URL is reserved for an existing website section. Choose another slug."
    : true;
}

export const LANDING_PAGE_NAME_MAX_LENGTH = 200;
export const LANDING_PAGE_PHONE_MAX_LENGTH = 40;

export interface LandingPageSignupInput {
  slug: string;
  name: string;
  email: string;
  phone: string;
  marketingConsent: boolean;
  company?: string;
  attribution?: CampaignAttribution;
}

export interface LandingPageSignupResult {
  success: boolean;
  error?: string;
  fieldErrors?: Record<string, string>;
}
