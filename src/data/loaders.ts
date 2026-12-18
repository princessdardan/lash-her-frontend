import { withFreshaBookingLinks } from "@/lib/booking/fresha";
import { client } from "@/sanity/lib/client";
import { stegaClean } from "@sanity/client/stega";
import { draftMode } from "next/headers";
import { groq, type QueryParams, type SanityClient } from "next-sanity";
import { getSanityApiReadToken } from "@/sanity/env";
import type { BookingSettings } from "@/lib/booking/types";
import { normalizeProductVariantModel } from "@/lib/commerce/product-variant-model";
import { getCommerceE2eCatalogFixture } from "./commerce-e2e-catalog-fixture";
import type {
  THomePage,
  TContactPage,
  TGalleryPage,
  TTrainingPage,
  TTrainingProgramsPage,
  TTrainingProgram,
  TGlobalSettings,
  TMainMenu,
  TMetaData,
  TProduct,
  TProductsPage,
  TProductsGroupedCatalog,
  TPolicyPage,
  TLandingPage,
  TPromotionCode,
  TService,
  TServiceEditorial,
  TServicesPage,
  TTrainingProgramCatalogItem,
  TShortCourse,
  TShortCourseSummary,
} from "@/types";

const isVercelPreview = process.env.VERCEL_ENV === "preview";
const STUDIO_URL = "/studio";
const SHARED_CONTENT_REVALIDATE_SECONDS = 300;
const LANDING_SIGNUP_REVALIDATE_SECONDS = 60;

type SanityFetchOptions = {
  mode?: "auto" | "published";
  stega?: boolean;
  revalidate?: number;
};

const CONTROL_STRING_KEYS = new Set([
  "_id",
  "_key",
  "_ref",
  "_type",
  "aspectRatio",
  "currency",
  "heroSize",
  "layout",
  "orientation",
  "playbackId",
  "sku",
  "value",
]);

export type ProductSort = "default" | "titleAsc" | "priceAsc" | "priceDesc";

export interface ContactPopupSignupOfferConfigSource {
  signupOfferEnabled?: unknown;
  signupPromotionReferenceId?: unknown;
  signupOfferLabel?: unknown;
  signupOfferTerms?: unknown;
  signupOfferCtaLabel?: unknown;
  signupOfferCtaUrl?: unknown;
  promotion?: {
    _id?: unknown;
    _rev?: unknown;
    code?: unknown;
    isEnabled?: unknown;
    discountType?: unknown;
    amount?: unknown;
    appliesTo?: unknown;
    matchingPromotionIds: string[];
  } | null;
}

const PRODUCT_COLLECTION_PROJECTION = groq`{
  _id,
  _key,
  title,
  "slug": slug.current,
  description,
  displayOrder
}`;

const PRODUCT_PROJECTION = groq`{
  _id,
  title,
  description,
  shortDescription,
  cardSubtitle,
  badgeLabel,
  "slug": slug.current,
  price,
  discountPrice,
  sku,
  currency,
  collections[]{
    _key,
    "_id": @->_id,
    "title": @->title,
    "slug": @->slug.current,
    "description": @->description,
    "displayOrder": @->displayOrder
  },
  options[]{ _key, name, values },
  variantOverrides[]{ _key, select[]{ _key, name, value }, image{ asset, hotspot, crop, alt }, price, discountPrice, sku, isAvailable, availabilityLabel, stockQuantity, shipping },
  isAvailable,
  availabilityLabel,
  stockQuantity,
  fulfillmentNote,
  shipping,
  displayOrder,
  image{ asset, hotspot, crop, alt },
  gallery[]{ asset, hotspot, crop, alt },
  detailSections[]{ _key, heading, content, body[]{ ..., _key } },
  seo{ title, description, image{ asset, hotspot, crop, alt } }
}`;

const SERVICE_PROJECTION = groq`{
  _id,
  title,
  description,
  shortDescription,
  "slug": slug.current,
  image{ asset, hotspot, crop, alt },
  gallery[]{ asset, hotspot, crop, alt },
  detailSections[]{ _key, heading, content },
  seo{ title, description, image{ asset, hotspot, crop, alt } }
}`;

const LEGACY_SERVICE_PROJECTION = groq`{
  _id,
  title,
  description,
  shortDescription,
  "slug": slug.current,
  showDetailPage,
  durationMinutes,
  fullPrice,
  depositAmount,
  addOns[]{ _key, name, description, price, image{ asset, hotspot, crop, alt } },
  currency,
  isAvailable,
  displayOrder,
  image{ asset, hotspot, crop, alt },
  gallery[]{ asset, hotspot, crop, alt },
  detailSections[]{ _key, heading, content },
  seo{ title, description, image{ asset, hotspot, crop, alt } }
}`;

const TRAINING_PROGRAM_CATALOG_PROJECTION = groq`{
  _id,
  title,
  description,
  "slug": slug.current,
  checkoutEnabled,
  price,
  discountPrice,
  "currency": "CAD",
  isAvailable,
  availabilityLabel,
  fulfillmentNote,
  displayOrder,
  image{ asset, hotspot, crop, alt },
  checkoutCtaLabel,
  seo{ title, description, image{ asset, hotspot, crop, alt } }
}`;

const POLICY_PAGE_PROJECTION = groq`{
  _id,
  _updatedAt,
  title,
  "slug": slug.current,
  pageType,
  summary,
  body[]{ ..., _key },
  "seo": {
    "title": coalesce(seo.title, title),
    "description": coalesce(seo.description, summary, ""),
    "noIndex": seo.noIndex == true
  }
}`;

function sanityFetchOptions(tags: string[], revalidate?: number) {
  if (isVercelPreview) {
    return { cache: "no-store" as const };
  }

  return { next: { tags, revalidate } };
}

async function sanityFetch<T>(
  query: string,
  params: QueryParams,
  tags: string[],
  options: SanityFetchOptions = {},
): Promise<T> {
  if (options.mode === "published") {
    return client
      .fetch<T>(query, params, sanityFetchOptions(tags, options.revalidate))
      .then(withFreshaBookingLinks);
  }

  const { isEnabled } = await draftMode();

  if (isEnabled) {
    const stegaEnabled = options.stega !== false;
    const data = await client
      .withConfig({
        useCdn: false,
        perspective: "drafts",
        token: getSanityApiReadToken(),
        stega: stegaEnabled
          ? { enabled: true, studioUrl: STUDIO_URL }
          : { enabled: false },
      })
      .fetch<T>(query, params, {
        cache: "no-store",
        tag: "lashher.draft-preview",
      });

    return withFreshaBookingLinks(
      stegaEnabled ? cleanStegaControlStrings(data) : data,
    );
  }

  return client
    .fetch<T>(query, params, sanityFetchOptions(tags, options.revalidate))
    .then(withFreshaBookingLinks);
}

function cleanStegaControlStrings<T>(value: T): T {
  return cleanStegaControlValue(value, "") as T;
}

function cleanStegaControlValue(value: unknown, key: string): unknown {
  if (typeof value === "string") {
    return isControlStringKey(key) ? stegaClean(value) : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => cleanStegaControlValue(item, key));
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(
      ([entryKey, entryValue]) => [
        entryKey,
        cleanStegaControlValue(entryValue, entryKey),
      ],
    ),
  );
}

function isControlStringKey(key: string): boolean {
  const normalizedKey = key.toLowerCase();

  return (
    CONTROL_STRING_KEYS.has(key) ||
    normalizedKey.endsWith("href") ||
    normalizedKey.endsWith("mode") ||
    normalizedKey.endsWith("slug") ||
    normalizedKey.endsWith("type") ||
    normalizedKey.endsWith("url")
  );
}

function sanityStaticFetch<T>(
  query: string,
  params: QueryParams,
  tags: string[],
): Promise<T> {
  return client
    .fetch<T>(query, params, sanityFetchOptions(tags))
    .then(withFreshaBookingLinks);
}

async function getHomePageData(): Promise<THomePage | null> {
  const query = groq`*[_type == "homePage"][0]{
    title,
    description,
    blocks[]{
      _type,
      _key,
      heading,
      subHeading,
      description,
      onHomepage,
      heroSize,
      autoRotate,
      rotationIntervalMs,
      slides[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link[]{ _key, href, label, isExternal } },
      image{ asset, hotspot, crop, alt },
      link[]{ _key, href, label, isExternal },
      title,
      layout,
      enableCarousel,
      carouselIntervalMs,
      items[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link{ href, label, isExternal }, product->{ _id, title, "slug": slug.current, shortDescription, description, cardSubtitle, image{ asset, hotspot, crop, alt } } },
      _type == "homeTrainingProgramsSection" => {
        trainingProgramsPage->{
          title,
          description,
          trainingPrograms[]->{
            _id,
            title,
            description,
            "slug": slug.current,
            heroImage{ asset, hotspot, crop, alt },
            detailItems[]{ _key, eyelash, title, description },
            factList,
            primaryCta{ label, href },
            checkoutEnabled,
            availabilityLabel,
            image{ asset, hotspot, crop, alt },
            checkoutCtaLabel,
            seo{ image{ asset, hotspot, crop, alt } },
            blocks[]{
              _type,
              _key,
              heading,
              subHeading,
              description,
              onHomepage,
              heroSize,
              autoRotate,
              rotationIntervalMs,
              slides[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link[]{ _key, href, label, isExternal } },
              image{ asset, hotspot, crop, alt },
              link[]{ _key, href, label, isExternal },
              info,
              name,
              email,
              phone,
              location,
              instagram,
              experience,
              interest,
              clients
            }
          }
        }
      }
    }
  }`;
  return sanityFetch<THomePage | null>(query, {}, [
    "homePage",
    "trainingProgramsPage",
    "trainingProgram",
  ]);
}

async function getContactPageData(): Promise<TContactPage | null> {
  const query = groq`*[_type == "contactPage"][0]{
    title,
    subTitle,
    description,
    blocks[]{
      _type,
      _key,
      heading,
      subHeading,
      hours[]{ _key, days, times },
      contact[]{ _key, phone, email, location },
      name,
      email,
      phone,
      location,
      instagram,
      experience,
      interest,
      clients,
      info,
      message
    }
  }`;
  return sanityFetch<TContactPage | null>(query, {}, ["contactPage"]);
}

async function getGalleryPageData(): Promise<TGalleryPage | null> {
  const query = groq`*[_type == "galleryPage"][0]{
    title,
    description,
    blocks[]{
      _type,
      _key,
      heading,
      subHeading,
      description,
      onHomepage,
      heroSize,
      autoRotate,
      rotationIntervalMs,
      slides[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link[]{ _key, href, label, isExternal } },
      image{ asset, hotspot, crop, alt },
      link[]{ _key, href, label, isExternal },
      images[]{ asset, hotspot, crop, alt }
    }
  }`;
  return sanityFetch<TGalleryPage | null>(query, {}, ["galleryPage"]);
}

async function getTrainingsPageData(): Promise<TTrainingPage | null> {
  const query = groq`*[_type == "trainingPage"][0]{
    title,
    description,
    blocks[]{
      _type,
      _key,
      heading,
      subHeading,
      description,
      image{ asset, hotspot, crop, alt },
      orientation,
      perks,
      features[]{ _key, format, image{ asset, hotspot, crop, alt }, heading, subHeading, location, tier, features, link{ href, label, isExternal }, icon, mostPopular }
    }
  }`;
  return sanityFetch<TTrainingPage | null>(query, {}, ["trainingPage"]);
}

async function getGlobalData(): Promise<TGlobalSettings | null> {
  const query = groq`*[_id == "globalSettings" && _type == "globalSettings"][0]{
    title,
    description,
    header{
      logoText{ href, label, isExternal },
      ctaButton[]{ _key, href, label, isExternal }
    },
    footer{
      logoText{ href, label, isExternal },
      text,
      socialLink[]{ _key, href, label, isExternal },
      navigationMenus[]{
        _key,
        heading,
        items[]{ _key, title, url, linkType }
      }
    },
    contactPopup{
      enabled,
      variant,
      heading,
      description,
      privacyText,
      privacyLinkLabel,
      privacyLinkHref,
      reopenLabel,
      submitLabel,
      successMessage,
      cookieExpiryDays
    }
  }`;
  return sanityFetch<TGlobalSettings | null>(query, {}, ["global"], {
    revalidate: SHARED_CONTENT_REVALIDATE_SECONDS,
  });
}

/**
 * Loads the published signup offer outside the public global-settings DTO.
 * This path deliberately bypasses both Sanity's CDN and Next's data cache. The
 * configuration, promotion, and code matches share one query snapshot so a
 * form submission never validates values observed across separate publishes.
 */
async function getContactPopupSignupOfferConfig(): Promise<ContactPopupSignupOfferConfigSource | null> {
  const publishedClient = client.withConfig({
    useCdn: false,
    perspective: "published",
  });
  const query = groq`*[_id == "globalSettings" && _type == "globalSettings"][0]{
    "signupOfferEnabled": contactPopup.signupOfferEnabled,
    "signupPromotionReferenceId": contactPopup.signupPromotion._ref,
    "signupOfferLabel": contactPopup.signupOfferLabel,
    "signupOfferTerms": contactPopup.signupOfferTerms,
    "signupOfferCtaLabel": contactPopup.signupOfferCtaLabel,
    "signupOfferCtaUrl": contactPopup.signupOfferCtaUrl,
    "promotion": contactPopup.signupPromotion->{
      _id,
      _rev,
      code,
      isEnabled,
      discountType,
      amount,
      appliesTo,
      "matchingPromotionIds": *[
        _type == "promotionCode" && code == ^.code
      ]._id
    }
  }`;
  return publishedClient.fetch<ContactPopupSignupOfferConfigSource | null>(
    query,
    {},
    { cache: "no-store", tag: "lashher.signup-offer" },
  );
}

async function getMainMenuData(): Promise<TMainMenu | null> {
  const query = groq`*[_type == "mainMenu"][0]{
    items[]{
      _type,
      _key,
      title,
      url,
      sections[]{ _key, heading, links[]{ _key, name, url } }
    }
  }`;
  return sanityFetch<TMainMenu | null>(query, {}, ["menu"], {
    revalidate: SHARED_CONTENT_REVALIDATE_SECONDS,
  });
}

async function getMetaData(): Promise<TMetaData | null> {
  const query = groq`*[_type == "globalSettings"][0]{
    title,
    description,
    "ogImageUrl": ogImage.asset->url
  }`;
  return sanityFetch<TMetaData | null>(query, {}, ["global"], {
    stega: false,
    revalidate: SHARED_CONTENT_REVALIDATE_SECONDS,
  });
}

async function getProductsPageData(): Promise<TProductsPage | null> {
  // The commerce E2E catalog fixture drives a deterministic storefront that must
  // not depend on live Sanity editorial content. Mirror the other catalog
  // loaders (getProducts / getProductBySlug / getAllProductSlugs) by bypassing
  // Sanity: returning null renders the shell's built-in "Catalog" fallback
  // heading, keeping the catalog specs stable against editorial title drift.
  if (getCommerceE2eCatalogFixture()) return null;
  const query = groq`*[_type == "productsPage"][0]{
    title,
    eyebrow,
    description,
    heroImage{ asset, hotspot, crop, alt },
    featuredCollections[]->${PRODUCT_COLLECTION_PROJECTION},
    emptyStateTitle,
    emptyStateDescription
  }`;
  return sanityFetch<TProductsPage | null>(query, {}, [
    "productsPage",
    "productCollection",
  ]);
}

async function getLandingPageBySlug(
  slug: string,
  options: SanityFetchOptions = {},
): Promise<TLandingPage | null> {
  const query = groq`*[_type == "landingPage" && slug.current == $slug][0]{
    _id, title, "slug": slug.current, eyebrow, heading, description,
    heroImage{ asset, hotspot, crop, alt },
    "heroVideo": heroVideo.asset->{
      "isReady": _type == "mux.videoAsset" && status == "ready",
      "playbackId": data.playback_ids[policy == "public"][0].id,
      thumbTime,
      "aspectRatio": data.aspect_ratio
    },
    body[]{ ..., _key },
    signup{ heading, description, submitLabel, mobileDockLabel, successMessage, "privacyPolicySlug": privacyPolicy->slug.current },
    seo{ title, description, noIndex }
  }`;
  return sanityFetch<TLandingPage | null>(
    query,
    { slug },
    ["landingPage", "policyPage", "landingPageVideo"],
    options,
  );
}

async function getAllLandingPageSlugs(): Promise<Array<{ slug: string }>> {
  const query = groq`*[_type == "landingPage" && defined(slug.current)]{ "slug": slug.current }`;
  return sanityFetch<Array<{ slug: string }>>(query, {}, ["landingPage"], {
    stega: false,
    revalidate: SHARED_CONTENT_REVALIDATE_SECONDS,
  });
}

async function getLandingPageSignupDetails(
  slug: string,
): Promise<Pick<TLandingPage, "_id" | "title" | "slug"> | null> {
  const query = groq`*[_type == "landingPage" && slug.current == $slug][0]{ _id, title, "slug": slug.current }`;
  return client.fetch(
    query,
    { slug },
    {
      perspective: "published",
      next: {
        tags: ["landingPage"],
        revalidate: LANDING_SIGNUP_REVALIDATE_SECONDS,
      },
    },
  );
}

async function getPolicyPageBySlug(
  slug: string,
  options: SanityFetchOptions = {},
): Promise<TPolicyPage | null> {
  const query = groq`*[_type == "policyPage" && slug.current == $slug][0]${POLICY_PAGE_PROJECTION}`;
  return sanityFetch<TPolicyPage | null>(
    query,
    { slug },
    ["policyPage"],
    options,
  );
}

async function getTrainingProgramBySlug(
  slug: string,
  options: SanityFetchOptions = {},
): Promise<TTrainingProgram | null> {
  const query = groq`*[_type == "trainingProgram" && slug.current == $slug][0]{
    _id,
    title,
    description,
    "slug": slug.current,
    heroSubtitle,
    heroImage{ asset, hotspot, crop, alt },
    heroBadges,
    "previewVideo": previewVideo.asset->{
      "isReady": _type == "mux.videoAsset" && status == "ready",
      "playbackId": data.playback_ids[policy == "public"][0].id,
      thumbTime
    },
    detailHeading,
    detailEyebrow,
    detailDescription,
    detailItems[]{ _key, eyelash, title, description },
    factList,
    primaryCta{ label, href },
    secondaryCta{ label, href },
    enrollmentTitle,
    enrollmentDescription,
    enrollmentBackgroundImage{ asset, hotspot, crop, alt },
    checkoutEnabled,
    price,
    discountPrice,
    "currency": "CAD",
    isAvailable,
    availabilityLabel,
    fulfillmentNote,
    displayOrder,
    image{ asset, hotspot, crop, alt },
    checkoutCtaLabel,
    checkoutDisabledBookingCta{ label, href },
    postPurchaseInstructions,
    introCallAppointmentScheduleUrl,
    "introCallAppointmentScheduleEmbedMode": coalesce(introCallAppointmentScheduleEmbedMode, "link"),
    introCallSchedulingInstructions,
    trainingContact{
      _type,
      enabled,
      heading,
      subHeading,
      name,
      email,
      phone,
      location,
      instagram,
      submitLabel,
      successMessage,
      privacyPolicyText[]{ ..., _key }
    },
    seo{ title, description, image{ asset, hotspot, crop, alt } },
    blocks[]{
      _type,
      _key,
      heading,
      subHeading,
      description,
      onHomepage,
      heroSize,
      autoRotate,
      rotationIntervalMs,
      slides[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link[]{ _key, href, label, isExternal } },
      image{ asset, hotspot, crop, alt },
      link[]{ _key, href, label, isExternal },
      info,
      name,
      email,
      phone,
      location,
      instagram,
      experience,
      interest,
      clients
    }
  }`;
  return sanityFetch<TTrainingProgram | null>(
    query,
    { slug },
    ["trainingProgram", "trainingProgramPreviewVideo"],
    options,
  );
}

async function getTrainingProgramsPageData(): Promise<TTrainingProgramsPage | null> {
  const query = groq`*[_type == "trainingProgramsPage"][0]{
    title,
    description,
    trainingPrograms[]->{
      _id,
      title,
      description,
      "slug": slug.current,
      heroSubtitle,
      heroImage{ asset, hotspot, crop, alt },
      heroBadges,
      detailHeading,
      detailEyebrow,
      detailDescription,
    detailItems[]{ _key, eyelash, title, description },
    factList,
    primaryCta{ label, href },
    secondaryCta{ label, href },
    enrollmentTitle,
    enrollmentDescription,
    enrollmentBackgroundImage{ asset, hotspot, crop, alt },
      checkoutEnabled,
      price,
      discountPrice,
      "currency": "CAD",
      isAvailable,
      availabilityLabel,
      fulfillmentNote,
      displayOrder,
      image{ asset, hotspot, crop, alt },
      checkoutCtaLabel,
      checkoutDisabledBookingCta{ label, href },
      postPurchaseInstructions,
      introCallAppointmentScheduleUrl,
      "introCallAppointmentScheduleEmbedMode": coalesce(introCallAppointmentScheduleEmbedMode, "link"),
      introCallSchedulingInstructions,
    trainingContact{
      _type,
      enabled,
      heading,
      subHeading,
      name,
      email,
      phone,
      location,
      instagram,
      submitLabel,
      successMessage,
      privacyPolicyText[]{ ..., _key }
    },
      seo{ title, description, image{ asset, hotspot, crop, alt } },
      blocks[]{
        _type,
        _key,
        heading,
        subHeading,
        description,
        onHomepage,
        heroSize,
        autoRotate,
        rotationIntervalMs,
        slides[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link[]{ _key, href, label, isExternal } },
        image{ asset, hotspot, crop, alt },
        link[]{ _key, href, label, isExternal },
        info,
        name,
        email,
        phone,
        location,
        instagram,
        experience,
        interest,
        clients
      }
    }
  }`;
  return sanityFetch<TTrainingProgramsPage | null>(query, {}, [
    "trainingProgramsPage",
    "trainingProgram",
  ]);
}

async function getAllTrainingPrograms(): Promise<TTrainingProgram[]> {
  const query = groq`*[_type == "trainingProgram"]{
    _id,
    title,
    description,
    "slug": slug.current,
    heroSubtitle,
    heroImage{ asset, hotspot, crop, alt },
    heroBadges,
    detailHeading,
    detailEyebrow,
    detailDescription,
    detailItems[]{ _key, eyelash, title, description },
    factList,
    primaryCta{ label, href },
    secondaryCta{ label, href },
    enrollmentTitle,
    enrollmentDescription,
    enrollmentBackgroundImage{ asset, hotspot, crop, alt },
    checkoutEnabled,
    price,
    discountPrice,
    "currency": "CAD",
    isAvailable,
    availabilityLabel,
    fulfillmentNote,
    displayOrder,
    image{ asset, hotspot, crop, alt },
    checkoutCtaLabel,
    checkoutDisabledBookingCta{ label, href },
    postPurchaseInstructions,
    introCallAppointmentScheduleUrl,
    "introCallAppointmentScheduleEmbedMode": coalesce(introCallAppointmentScheduleEmbedMode, "link"),
    introCallSchedulingInstructions,
    trainingContact{
      _type,
      enabled,
      heading,
      subHeading,
      name,
      email,
      phone,
      location,
      instagram,
      submitLabel,
      successMessage,
      privacyPolicyText[]{ ..., _key }
    },
    seo{ title, description, image{ asset, hotspot, crop, alt } },
    blocks[]{
      _type,
      _key,
      heading,
      subHeading,
      description,
      onHomepage,
      heroSize,
      autoRotate,
      rotationIntervalMs,
      slides[]{ _key, image{ asset, hotspot, crop, alt }, heading, subHeading, description, link[]{ _key, href, label, isExternal } },
      image{ asset, hotspot, crop, alt },
      link[]{ _key, href, label, isExternal },
      info,
      name,
      email,
      phone,
      location,
      instagram,
      experience,
      interest,
      clients
    }
  }`;
  return sanityFetch<TTrainingProgram[]>(query, {}, ["trainingProgram"]);
}

async function getAllTrainingProgramSlugs(): Promise<Array<{ slug: string }>> {
  const query = groq`*[_type == "trainingProgram"]{
    "slug": slug.current
  }`;
  return sanityStaticFetch<Array<{ slug: string }>>(query, {}, [
    "trainingProgram",
  ]);
}

async function getAllPolicyPageSlugs(): Promise<Array<{ slug: string }>> {
  const query = groq`*[_type == "policyPage" && defined(slug.current)]{ "slug": slug.current }`;
  return sanityFetch<Array<{ slug: string }>>(query, {}, ["policyPage"], {
    mode: "published",
    stega: false,
  });
}

async function getBookingSettings(
  options: SanityFetchOptions = {},
): Promise<BookingSettings | null> {
  const query = groq`*[_type == "bookingSettings" && !(_id in path("drafts.**"))]{
    "singletonPriority": select(_id == "bookingSettings" => 0, 1),
    calendarId,
    bookingHorizonDays,
    minimumLeadTimeHours,
    timezone,
    bufferMinutes,
    slotIntervalMinutes,
    hoursOfOperation[]{ _key, day, isOpen, opensAt, closesAt },
    "intakeQuestions": coalesce(intakeQuestions[]{ _key, id, label, inputType, required, options }, []),
    marketingOptInLabel
  } | order(singletonPriority asc, _updatedAt desc)[0]{
    calendarId,
    bookingHorizonDays,
    minimumLeadTimeHours,
    timezone,
    bufferMinutes,
    slotIntervalMinutes,
    hoursOfOperation[]{ _key, day, isOpen, opensAt, closesAt },
    intakeQuestions,
    marketingOptInLabel
  }`;
  return sanityFetch<BookingSettings | null>(query, {}, ["bookingSettings"], {
    ...options,
    stega: false,
  });
}

async function getBookableServices(
  options: SanityFetchOptions = {},
): Promise<TService[]> {
  const query = groq`*[_type == "service" && isAvailable == true] | order(displayOrder asc, title asc) ${LEGACY_SERVICE_PROJECTION}`;
  const services = await sanityFetch<TService[]>(
    query,
    {},
    ["service"],
    options,
  );
  return services.filter(isPaymentConfiguredService).sort(compareServices);
}

async function getBookableServiceBySlug(
  slug: string,
  options: SanityFetchOptions = {},
): Promise<TService | null> {
  const query = groq`*[_type == "service" && slug.current == $slug && isAvailable == true][0] ${LEGACY_SERVICE_PROJECTION}`;
  const service = await sanityFetch<TService | null>(
    query,
    { slug },
    ["service"],
    options,
  );
  return service !== null && isPaymentConfiguredService(service)
    ? service
    : null;
}

function isPaymentConfiguredService(service: TService): boolean {
  return (
    isPositiveAmount(service.depositAmount) &&
    isPositiveAmount(service.fullPrice) &&
    service.depositAmount < service.fullPrice
  );
}

function isPositiveAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function compareServices(first: TService, second: TService): number {
  const firstOrder = first.displayOrder ?? Number.MAX_SAFE_INTEGER;
  const secondOrder = second.displayOrder ?? Number.MAX_SAFE_INTEGER;

  if (firstOrder !== secondOrder) {
    return firstOrder - secondOrder;
  }

  return first.title.localeCompare(second.title);
}

function getProductOrder(sort: ProductSort | undefined): string {
  switch (sort) {
    case "titleAsc":
      return "title asc";
    case "priceAsc":
      return "price asc, title asc";
    case "priceDesc":
      return "price desc, title asc";
    default:
      return "displayOrder asc, title asc";
  }
}

async function getProducts(sort: ProductSort = "default"): Promise<TProduct[]> {
  const fixture = getCommerceE2eCatalogFixture();
  if (fixture) return sortProducts(fixture, sort);
  const order = getProductOrder(sort);
  const query = groq`*[
    _type == "product" &&
    isAvailable == true
  ] | order(${order}) ${PRODUCT_PROJECTION}`;

  const products = await sanityFetch<TProduct[]>(query, {}, [
    "product",
    "productCollection",
  ]);

  return products.map(normalizeProductVariantModel);
}

async function getProductsByIds(ids: string[]): Promise<TProduct[]> {
  const fixture = getCommerceE2eCatalogFixture();
  if (fixture) {
    const requested = new Set(ids);
    return fixture.filter((product) => requested.has(product._id));
  }
  const query = groq`*[_type == "product" && _id in $ids] ${PRODUCT_PROJECTION}`;
  const products = await sanityFetch<TProduct[]>(query, { ids }, ["product"], {
    mode: "published",
    stega: false,
  });

  return products.map(normalizeProductVariantModel);
}

// Stock sync must see every product, including ones hidden from the storefront
// (isAvailable == false), so it can seed/untrack their Postgres inventory.
async function getProductForStockSync(id: string): Promise<TProduct | null> {
  const publishedId = id.replace(/^drafts\./, "");
  const query = groq`*[_type == "product" && _id == $id][0] ${PRODUCT_PROJECTION}`;
  const product = await sanityFetch<TProduct | null>(
    query,
    { id: publishedId },
    ["product"],
    { mode: "published", stega: false },
  );
  return product ? normalizeProductVariantModel(product) : null;
}

async function getAllProductsForStockSync(): Promise<TProduct[]> {
  const query = groq`*[_type == "product"] ${PRODUCT_PROJECTION}`;
  const products = await sanityFetch<TProduct[]>(query, {}, ["product"], {
    mode: "published",
    stega: false,
  });
  return products.map(normalizeProductVariantModel);
}

async function getPromotionCode(code: string): Promise<TPromotionCode | null> {
  const query = groq`*[_type == "promotionCode" && code == $code][0]{
    _id,
    title,
    code,
    isEnabled,
    discountType,
    amount,
    appliesTo,
    products[]->{ _id },
    trainingPrograms[]->{ _id },
    services[]->{ _id }
  }`;
  return sanityFetch<TPromotionCode | null>(
    query,
    { code },
    ["promotionCode", "product", "trainingProgram", "service"],
    { mode: "published", stega: false },
  );
}

async function getServicesPageData(): Promise<TServicesPage | null> {
  const query = groq`*[_type == "servicesPage" && _id == "servicesPage"][0]{
    redirectToFresha
  }`;
  return sanityFetch<TServicesPage | null>(query, {}, ["servicesPage"]);
}

/** Administrative copy migration: include drafts/releases so the script can refuse conflicts. */
export async function getServiceDescriptionMaintenanceDocuments(
  maintenanceClient: SanityClient,
): Promise<
  Array<{
    _id: string;
    _rev: string;
    title: string;
    slug: string | null;
    description: string | null;
    shortDescription: string | null;
  }>
> {
  return maintenanceClient
    .withConfig({ useCdn: false, perspective: "raw", stega: false })
    .fetch(
      groq`*[_type == "service"]{
        _id, _rev, title, "slug": slug.current, description, shortDescription
      }`,
      {},
      { cache: "no-store" },
    );
}

async function getServices(
  options: SanityFetchOptions = {},
): Promise<TServiceEditorial[]> {
  const query = groq`*[_type == "service"] | order(title asc) ${SERVICE_PROJECTION}`;
  return sanityFetch<TServiceEditorial[]>(query, {}, ["service"], options);
}

async function getServiceListings(): Promise<TServiceEditorial[]> {
  const query = groq`*[_type == "service" && hideFromListing != true && defined(slug.current)] | order(coalesce(displayOrder, 2147483647) asc, title asc, _id asc) ${SERVICE_PROJECTION}`;
  return sanityFetch<TServiceEditorial[]>(query, {}, ["service"]);
}

async function getTrainingProgramCatalogItems(): Promise<
  TTrainingProgramCatalogItem[]
> {
  const query = groq`*[_type == "trainingProgram" && checkoutEnabled == true] | order(displayOrder asc, title asc) ${TRAINING_PROGRAM_CATALOG_PROJECTION}`;
  return sanityFetch<TTrainingProgramCatalogItem[]>(query, {}, [
    "trainingProgram",
  ]);
}

async function getProductsGroupedCatalog(): Promise<TProductsGroupedCatalog> {
  const [products, trainingPrograms, services] = await Promise.all([
    getProducts(),
    getTrainingProgramCatalogItems(),
    getServices(),
  ]);

  return { products, trainingPrograms, services };
}

async function getProductBySlug(slug: string): Promise<TProduct | null> {
  const fixture = getCommerceE2eCatalogFixture();
  if (fixture) return fixture.find((product) => product.slug === slug) ?? null;
  const query = groq`*[_type == "product" && slug.current == $slug && isAvailable == true][0] ${PRODUCT_PROJECTION}`;
  const product = await sanityFetch<TProduct | null>(query, { slug }, [
    "product",
  ]);

  return product ? normalizeProductVariantModel(product) : null;
}

async function getAllProductSlugs(): Promise<Array<{ slug: string }>> {
  const fixture = getCommerceE2eCatalogFixture();
  if (fixture) return fixture.map(({ slug }) => ({ slug }));
  const query = groq`*[_type == "product" && isAvailable == true]{
    "slug": slug.current
  }`;
  return sanityStaticFetch<Array<{ slug: string }>>(query, {}, ["product"]);
}

function sortProducts(products: TProduct[], sort: ProductSort): TProduct[] {
  return products.sort((left, right) => {
    if (sort === "titleAsc") return left.title.localeCompare(right.title);
    if (sort === "priceAsc" || sort === "priceDesc") {
      const difference = left.price - right.price;
      if (difference !== 0)
        return sort === "priceAsc" ? difference : -difference;
      return left.title.localeCompare(right.title);
    }
    const order =
      (left.displayOrder ?? Number.MAX_SAFE_INTEGER) -
      (right.displayOrder ?? Number.MAX_SAFE_INTEGER);
    return order || left.title.localeCompare(right.title);
  });
}

async function getServiceBySlug(
  slug: string,
  options: SanityFetchOptions = {},
): Promise<TServiceEditorial | null> {
  const query = groq`*[_type == "service" && slug.current == $slug][0] ${SERVICE_PROJECTION}`;
  return sanityFetch<TServiceEditorial | null>(
    query,
    { slug },
    ["service"],
    options,
  );
}

async function getAllServiceSlugs(): Promise<Array<{ slug: string }>> {
  const query = groq`*[_type == "service" && defined(slug.current)]{
    "slug": slug.current
  }`;
  return sanityStaticFetch<Array<{ slug: string }>>(query, {}, ["service"]);
}

const COURSE_SUMMARY_PROJECTION = groq`{
  _id, title, "slug": slug.current, introduction,
  coverImage{asset, hotspot, crop, alt}, seo{title, description, noIndex},
  modules[]{_key, title}
}`;
const PUBLISHED_COURSE_FILTER = groq`_type == "shortCourse" && !(_id in path("drafts.**")) && !(_id in path("versions.**"))`;

async function getLegacyShortCourseSlugs(): Promise<
  Array<{ slug: string; noIndex: boolean | null }>
> {
  return sanityStaticFetch(
    groq`*[${PUBLISHED_COURSE_FILTER} && defined(slug.current)] | order(slug.current asc){
    "slug": slug.current, "noIndex": seo.noIndex
  }`,
    {},
    ["shortCourse"],
  );
}

async function getShortCourseSummary(
  slug: string,
): Promise<TShortCourseSummary | null> {
  return sanityFetch<TShortCourseSummary | null>(
    groq`*[${PUBLISHED_COURSE_FILTER} && slug.current == $slug][0]${COURSE_SUMMARY_PROJECTION}`,
    { slug },
    ["shortCourse"],
    { mode: "published" },
  );
}

async function getShortCourseSignupDetails(
  courseId: string,
): Promise<TShortCourseSummary | null> {
  return sanityFetch<TShortCourseSummary | null>(
    groq`*[${PUBLISHED_COURSE_FILTER} && _id == $courseId][0]${COURSE_SUMMARY_PROJECTION}`,
    { courseId },
    ["shortCourse"],
    { mode: "published" },
  );
}

// Cache editorial data only. Call after checking the request's access cookie.
async function getShortCourseContent(
  courseId: string,
): Promise<TShortCourse | null> {
  return sanityFetch<TShortCourse | null>(
    groq`*[${PUBLISHED_COURSE_FILTER} && _id == $courseId][0]{
      _id, title, "slug": slug.current, introduction,
      modules[]{_key, title, lesson[],
        "video": select(defined(muxVideo.asset._ref) => {
          "provider": "mux",
          "id": muxVideo.asset._ref,
          "playbackId": muxVideo.asset->data.playback_ids[policy == "public"][0].id,
          "status": muxVideo.asset->status,
          "thumbTime": muxVideo.asset->thumbTime
        }, {
          "provider": "sanity",
          "id": coalesce(video.asset._ref, ""),
          "url": video.asset->url
        }),
        "posterUrl": poster.asset->url, "captionsUrl": captions.asset->url, transcript,
        quiz[]{_key, prompt, explanation, options[]{_key, text, isCorrect}}
      }
    }`,
    { courseId },
    ["shortCourse"],
    { mode: "published" },
  );
}

// Keep the export independent of draft mode, caching, and presentation transforms.
async function getLegacyShortCourseMigrationExport() {
  if (
    client.config().projectId !== "7o23yrvk" ||
    client.config().dataset !== "staging-2026-05-10"
  ) {
    throw new Error(
      "Legacy course export requires the reviewed staging Sanity binding",
    );
  }
  const result = await client
    .withConfig({
      apiVersion: "2026-03-24",
      useCdn: false,
      perspective: "published",
      stega: false,
    })
    .fetch<{ count: number; courses: unknown[] }>(
      groq`{
      "count": count(*[${PUBLISHED_COURSE_FILTER}]),
      "courses": *[${PUBLISHED_COURSE_FILTER}] | order(_id asc)[0...200]{
        _id, _rev, title, "slug": slug.current, introduction,
        "cover": select(defined(coverImage.asset._ref) => coverImage{
          "id": asset._ref, "url": asset->url, crop, hotspot, alt
        }),
        seo{title, description, noIndex},
        modules[]{_key, title, lesson, transcript,
          quiz[]{_key, prompt, explanation, options[]{_key, text, isCorrect}},
          "mux": select(defined(muxVideo.asset._ref) => muxVideo{
            "id": asset._ref, "assetId": asset->assetId,
            "publicPlaybackId": asset->data.playback_ids[policy == "public"][0].id,
            "status": asset->status, "thumbTime": asset->thumbTime
          }),
          "video": select(defined(video.asset._ref) => video{"id": asset._ref, "url": asset->url}),
          "poster": select(defined(poster.asset._ref) => poster{"id": asset._ref, "url": asset->url, crop, hotspot}),
          "captions": select(defined(captions.asset._ref) => captions{"id": asset._ref, "url": asset->url})
        }
      }
    }`,
      {},
      { cache: "no-store" },
    );
  if (
    !Number.isSafeInteger(result.count) ||
    result.count !== result.courses.length
  ) {
    throw new Error("Legacy course export is incomplete");
  }
  return {
    version: 1,
    source: {
      projectId: "7o23yrvk",
      dataset: "staging-2026-05-10",
      perspective: "published",
    },
    ...result,
  };
}

export const loaders = {
  getLegacyShortCourseMigrationExport,
  getLegacyShortCourseSlugs,
  getLandingPageBySlug,
  getAllLandingPageSlugs,
  getLandingPageSignupDetails,
  getShortCourseSummary,
  getShortCourseSignupDetails,
  getShortCourseContent,
  getHomePageData,
  getContactPageData,
  getGalleryPageData,
  getTrainingsPageData,
  getGlobalData,
  getContactPopupSignupOfferConfig,
  getMainMenuData,
  getMetaData,
  getProductsPageData,
  getPolicyPageBySlug,
  getTrainingProgramBySlug,
  getTrainingProgramsPageData,
  getAllTrainingPrograms,
  getAllTrainingProgramSlugs,
  getAllPolicyPageSlugs,
  getBookingSettings,
  getBookableServices,
  getBookableServiceBySlug,
  getProducts,
  getProductsByIds,
  getPromotionCode,
  getServices,
  getServiceListings,
  getServicesPageData,
  getTrainingProgramCatalogItems,
  getProductsGroupedCatalog,
  getProductBySlug,
  getAllProductSlugs,
  getProductForStockSync,
  getAllProductsForStockSync,
  getServiceBySlug,
  getAllServiceSlugs,
};
