import type { CoursePurchaseTerms } from "./schema";

export type CoursePurchaseLanguage = NonNullable<CoursePurchaseTerms["language"]>;

export function coursePurchaseLanguage(terms: CoursePurchaseTerms | null | undefined): CoursePurchaseLanguage {
  return terms?.language === "fr-CA" ? "fr-CA" : "en-CA";
}

export function coursePurchaseMoney(language: CoursePurchaseLanguage) {
  const format = new Intl.NumberFormat(language, {
    style: "currency",
    currency: "CAD",
    currencyDisplay: "code",
  });
  return (cents: number) => format.format(cents / 100);
}

const frenchTaxLabels: Record<string, string> = {
  gst: "TPS",
  hst: "TVH",
  qst: "TVQ",
  pst: "TVP",
  rst: "TVD",
  "international-tax": "Taxe",
};

export function courseTaxLabel(language: CoursePurchaseLanguage, taxCode: string, label: string) {
  return language === "fr-CA" && Object.hasOwn(frenchTaxLabels, taxCode)
    ? frenchTaxLabels[taxCode]
    : label;
}

const errors = {
  existing_order: "Une commande existe déjà pour cette transaction.",
  existing_access: "Vous avez déjà accès à ce cours ou l’avez déjà acheté.",
  destination_unavailable: "Le paiement est indisponible pour cette adresse de facturation ou ce cours.",
  invalid_postal: "Saisissez un code postal de facturation valide.",
  postal_mismatch: "Vérifiez que le code postal correspond à votre province ou territoire de facturation.",
  tax_unavailable: "Le calcul des taxes est indisponible pour cette adresse de facturation ou ce cours.",
  quote_expired: "Le montant calculé n’est plus valide. Calculez le total de nouveau.",
  quote_changed: "Le cours ou les taxes ont changé. Calculez le total de nouveau.",
  afterpay_total: "Vérifiez le total en dollars canadiens et réessayez avec Afterpay.",
  afterpay_unavailable: "Afterpay est indisponible pour cet achat.",
  payment_method_changed: "Un autre mode de paiement est déjà utilisé pour cette commande.",
  terms_required: "Acceptez les conditions d’achat du cours avant de payer.",
  sign_in_required: "Connectez-vous pour continuer.",
  invalid_request: "Vérifiez les renseignements saisis et réessayez.",
  not_found: "Cette commande est indisponible.",
  forbidden: "Cette opération est interdite.",
  rate_limited: "Patientez un moment avant de réessayer.",
  conflict: "Actualisez la page et réessayez.",
  feature_disabled: "Le paiement du cours est indisponible.",
};

export type CourseCheckoutErrorCode = keyof typeof errors;

export function frenchCourseCheckoutError(code: string | undefined) {
  return code && Object.hasOwn(errors, code) ? errors[code as CourseCheckoutErrorCode] : undefined;
}
