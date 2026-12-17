"use client";

import Link from "next/link";
import * as v from "valibot";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { Button } from "@/components/ui/button";
import {
  SquareCommerceCardForm,
  type SquareCommerceCardFormHandle,
} from "@/components/commerce/square-commerce-card-form";
import { SquareAfterpayButton } from "@/components/payments/square-afterpay-button";
import type { SquareCheckoutPayment } from "@/lib/payments/square/afterpay-policy";
import type { publicCourseOrder } from "@/lib/course-purchases/checkout";
import type { CourseBilling } from "@/lib/course-purchases/schema";
import { courseBillingSchema } from "@/lib/course-purchases/billing";
import {
  coursePurchaseLanguage,
  coursePurchaseMoney,
  courseTaxLabel,
  frenchCourseCheckoutError,
  type CoursePurchaseLanguage,
} from "@/lib/course-purchases/presentation";

const academyCourseHref = (courseId: string) => `/academy/courses/${courseId}`;

type Purchase = ReturnType<typeof publicCourseOrder>;
const path = "/api/checkout/course";
const subscribeHydration = () => () => {};
const clientHydrated = () => true;
const serverHydrated = () => false;
const copy = {
  "en-CA": {
    title: (title: string) => `${title} checkout`,
    billing: "Billing address",
    name: "Full name",
    line1: "Street address",
    city: "City",
    region: "Province or state code",
    postalCode: "Postal code",
    country: "Country code",
    calculate: "Calculate total",
    invalidField: (label: string) => `Check this billing field: ${label}.`,
    summary: "Order summary",
    course: "Course",
    tax: "Tax",
    taxIncluded: "Tax included",
    total: "Total",
    refunded: "Refunded",
    reference: "Order reference:",
    billingDetails: "Billing details",
    terms: "Course Purchase Terms",
    accept: "I agree to the Course Purchase Terms.",
    tender: "Card payment in Canadian dollars, processed by Square.",
    pay: (total: string) => `Pay ${total}`,
    edit: "Edit billing address",
    declined: "The payment was declined. Recalculate the total to try again.",
    charging: "Payment is awaiting confirmation.",
    revoked: "Course access has been removed.",
    revocationPending: "Course access removal is pending.",
    paid: "Payment received. Course access is being prepared.",
    open: "Open course in Academy",
    refundedPending: "Refund confirmed. Access removal is pending.",
    refundedStatus: "This purchase was refunded.",
    check: "Check order status",
    retry: "Retry payment confirmation",
    quoteError: "The total could not be calculated.",
    chargeError: "The payment result is unavailable.",
    refreshError: "Payment status cannot be checked yet.",
    cardError: "The card could not be prepared. Check the payment details.",
  },
  "fr-CA": {
    title: (title: string) => `Paiement pour ${title}`,
    billing: "Adresse de facturation",
    name: "Nom complet",
    line1: "Adresse municipale",
    city: "Ville",
    region: "Code de la province ou de l’État",
    postalCode: "Code postal",
    country: "Code du pays",
    calculate: "Calculer le total",
    invalidField: (label: string) => `Vérifiez ce champ de facturation : ${label}.`,
    summary: "Résumé de la commande",
    course: "Cours",
    tax: "Taxes",
    taxIncluded: "Taxes incluses",
    total: "Total",
    refunded: "Montant remboursé",
    reference: "Référence de la commande :",
    billingDetails: "Coordonnées de facturation",
    terms: "Conditions d’achat du cours",
    accept: "J’accepte les conditions d’achat du cours.",
    tender: "Paiement par carte en dollars canadiens, traité par Square.",
    pay: (total: string) => `Payer ${total}`,
    edit: "Modifier l’adresse de facturation",
    declined: "Le paiement a été refusé. Calculez le total de nouveau pour réessayer.",
    charging: "Le paiement est en attente de confirmation.",
    revoked: "L’accès au cours a été retiré.",
    revocationPending: "Le retrait de l’accès au cours est en attente.",
    paid: "Paiement reçu. Votre accès au cours est en cours de préparation.",
    open: "Ouvrir le cours dans Lash Her Academy",
    refundedPending: "Remboursement confirmé. Le retrait de l’accès est en attente.",
    refundedStatus: "Cet achat a été remboursé.",
    check: "Vérifier l’état de la commande",
    retry: "Réessayer de confirmer le paiement",
    quoteError: "Le total n’a pas pu être calculé.",
    chargeError: "Le résultat du paiement est indisponible.",
    refreshError: "L’état du paiement ne peut pas encore être vérifié.",
    cardError: "La carte n’a pas pu être préparée. Vérifiez les renseignements de paiement.",
  },
};

const billingFields = [
  ["name", "name"],
  ["line1", "address-line1"],
  ["city", "address-level2"],
  ["region", "address-level1"],
  ["postalCode", "postal-code"],
  ["country", "country"],
] as const;

async function requestCourseOrder(
  language: CoursePurchaseLanguage,
  fallback: string,
  body?: object,
  id?: string,
): Promise<Purchase> {
  const response = await fetch(id ? `${path}?orderId=${id}` : path, {
    cache: "no-store",
    ...(body
      ? {
          method: "POST",
          headers: { "content-type": "application/json", "x-lash-csrf": "1" },
          body: JSON.stringify(body),
        }
      : {}),
  }).catch(() => {
    throw new Error(fallback);
  });
  const result = (await response.json().catch(() => null)) as {
    order?: Purchase;
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok || !result?.order)
    throw new Error(
      (language === "fr-CA"
        ? frenchCourseCheckoutError(result?.error?.code)
        : result?.error?.message) ?? fallback,
    );
  return result.order;
}

export function CoursePurchaseForm({
  title,
  courseId,
  email,
  prefilledName,
  initialOrder,
  salesOpen,
}: {
  title: string;
  courseId: string;
  email: string;
  prefilledName: string;
  initialOrder?: Purchase;
  salesOpen: boolean;
}) {
  const [order, setOrder] = useState(initialOrder);
  const [billing, setBilling] = useState<CourseBilling>();
  const [billingLanguage, setBillingLanguage] = useState(coursePurchaseLanguage(initialOrder?.purchaseTerms));
  const language = order ? coursePurchaseLanguage(order.purchaseTerms) : billingLanguage;
  const labels = copy[language];
  const billingLabels = copy[billingLanguage];
  const money = coursePurchaseMoney(language);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [ready, setReady] = useState(false);
  const [checking, setChecking] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const [acceptedTermsOrderId, setAcceptedTermsOrderId] = useState<string>();
  const hydrated = useSyncExternalStore(
    subscribeHydration,
    clientHydrated,
    serverHydrated,
  );
  const billingHeading = useRef<HTMLHeadingElement>(null);
  const summaryHeading = useRef<HTMLHeadingElement>(null);
  const focusAfterBillingChange = useRef(false);
  const card = useRef<SquareCommerceCardFormHandle>(null);
  const pendingToken = useRef<SquareCheckoutPayment | null>(null);
  const paymentBusy = useRef(false);
  const showError = useCallback((message: string) => setError(message), []);
  const showCardUnavailable = useCallback(() => setError(labels.cardError), [labels.cardError]);

  function startPayment() {
    if (paymentBusy.current) return false;
    paymentBusy.current = true;
    setBusy(true);
    setError(undefined);
    return true;
  }

  function endPayment() {
    paymentBusy.current = false;
    setBusy(false);
  }

  async function quote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => String(fields.get(name) ?? "").trim();
    const contact = {
      name: field("name"),
      line1: field("line1"),
      city: field("city"),
      region: field("region").toUpperCase(),
      postalCode: field("postalCode"),
      country: field("country").toUpperCase(),
    };
    const quoteLanguage = contact.region === "QC" ? "fr-CA" : "en-CA";
    const quoteLabels = copy[quoteLanguage];
    setBillingLanguage(quoteLanguage);
    const validated = v.safeParse(courseBillingSchema, contact);
    if (!validated.success) {
      const issueKey = validated.issues[0].path?.[0].key;
      const field = billingFields.find(([key]) => issueKey === key)?.[0];
      setError(field ? quoteLabels.invalidField(quoteLabels[field]) : quoteLabels.quoteError);
      const input = field && event.currentTarget.elements.namedItem(field);
      if (input instanceof HTMLInputElement) input.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const next = await requestCourseOrder(quoteLanguage, quoteLabels.quoteError, {
        operation: "quote",
        courseId,
        billing: validated.output,
      });
      focusAfterBillingChange.current = true;
      setBilling(validated.output);
      setBillingLanguage(coursePurchaseLanguage(next.purchaseTerms));
      setOrder(next);
      window.history.replaceState(null, "", `?order=${next.id}`);
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : quoteLabels.quoteError,
      );
    } finally {
      setBusy(false);
    }
  }

  async function charge(token: SquareCheckoutPayment) {
    if (!order) return;
    pendingToken.current = token;
    try {
      const next = await requestCourseOrder(language, labels.chargeError, {
        operation: "charge",
        orderId: order.id,
        acceptedTermsVersion: acceptedTermsOrderId === order.id ? order.purchaseTerms?.version : undefined,
        ...token,
      });
      setOrder(next);
      setChecking(false);
      setCanRetry(next.paymentRetryAvailable);
      if (!next.paymentRetryAvailable) pendingToken.current = null;
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : labels.chargeError,
      );
      // Check status before preparing a different payment token.
      setChecking(true);
    }
  }

  async function refresh() {
    if (!order) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await requestCourseOrder(language, labels.refreshError, undefined, order.id);
      setOrder(next);
      if (!next.paymentRetryAvailable) pendingToken.current = null;
      setCanRetry(pendingToken.current !== null);
      setChecking(false);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : labels.refreshError,
      );
    } finally {
      setBusy(false);
    }
  }

  const termsRequired = Boolean(order?.purchaseTerms && acceptedTermsOrderId !== order.id);
  const quoteForm =
    salesOpen &&
    (!order ||
      order.status === "failed" ||
      (order.status === "quoted" && !billing));

  useEffect(() => {
    if (!focusAfterBillingChange.current) return;
    focusAfterBillingChange.current = false;
    (quoteForm ? billingHeading : summaryHeading).current?.focus();
  }, [quoteForm]);

  return (
    <section lang={quoteForm ? billingLanguage : language} className="mx-auto max-w-2xl space-y-6 px-6 py-14">
      <h1 className="font-heading text-4xl">{(quoteForm ? billingLabels : labels).title(title)}</h1>
      {error && <p role="alert">{error}</p>}
      {order?.status === "failed" && (
        <p lang={language} role="status">
          {labels.declined}
        </p>
      )}
      {quoteForm && (
        <form method="post" onSubmit={quote} noValidate className="space-y-4">
          <h2 ref={billingHeading} tabIndex={-1} className="font-heading text-2xl">
            {billingLabels.billing}
          </h2>
          <fieldset
            disabled={busy || !hydrated}
            className="grid gap-4 sm:grid-cols-2"
          >
            {billingFields.map(([name, autocomplete]) => (
              <label key={name} className="grid gap-1">
                <span>{billingLabels[name]}</span>
                <input
                  required
                  name={name}
                  defaultValue={name === "name" ? prefilledName : name === "region" && language === "fr-CA" && Boolean(order) ? "QC" : ""}
                  onChange={name === "region" ? (event) => {
                    setBillingLanguage(event.target.value.trim().toUpperCase() === "QC" ? "fr-CA" : "en-CA");
                    setError(undefined);
                  } : undefined}
                  autoComplete={autocomplete}
                  className="rounded-md border px-3 py-2"
                />
              </label>
            ))}
          </fieldset>
          <Button type="submit" disabled={busy || !hydrated}>
            {billingLabels.calculate}
          </Button>
        </form>
      )}
      {order && order.status !== "failed" && (
        <div lang={language} className="space-y-4 rounded-md border p-5">
          <h2 ref={summaryHeading} tabIndex={-1} className="font-heading text-2xl">
            {labels.summary}
          </h2>
          <dl className="space-y-2">
            <div className="flex justify-between">
              <dt>{labels.course}</dt>
              <dd>{money(order.priceCents)}</dd>
            </div>
            {order.taxComponents?.length ? (
              order.taxComponents.map(({ taxCode, label, amount }) => (
                <div key={taxCode} className="flex justify-between">
                  <dt>{courseTaxLabel(language, taxCode, label)}</dt>
                  <dd>{money(amount)}</dd>
                </div>
              ))
            ) : (
              <div className="flex justify-between">
                <dt>{order.taxBehavior === "inclusive" ? labels.taxIncluded : labels.tax}</dt>
                <dd>{money(order.taxCents)}</dd>
              </div>
            )}
            <div className="flex justify-between font-semibold">
              <dt>{labels.total}</dt>
              <dd>{money(order.totalCents)}</dd>
            </div>
            {order.refundedCents > 0 && (
              <div className="flex justify-between">
                <dt>{labels.refunded}</dt>
                <dd>{money(order.refundedCents)}</dd>
              </div>
            )}
          </dl>
          <p className="break-all text-sm">{labels.reference} {order.id}</p>
          <p lang={order.purchaseTerms?.language}>{order.disclosure}</p>
          {salesOpen && order.status === "quoted" && billing && !checking && (
            <>
              {order.purchaseTerms && (
                <section aria-labelledby="course-purchase-terms" className="space-y-3" lang={order.purchaseTerms.language}>
                  <dl>
                    <dt className="font-medium">{labels.billingDetails}</dt>
                    <dd>{billing.name}</dd>
                    <dd>{billing.line1}</dd>
                    <dd>{billing.city}, {billing.region} {billing.postalCode}, {billing.country}</dd>
                    <dd>{email}</dd>
                  </dl>
                  <h3 id="course-purchase-terms" className="font-heading text-xl">
                    {labels.terms}
                  </h3>
                  {order.seller && (
                    <p>
                      {order.seller.name} · {order.seller.address} · {order.seller.email}
                      {order.seller.phone ? ` · ${order.seller.phone}` : ""}
                    </p>
                  )}
                  <p className="whitespace-pre-line">{order.purchaseTerms.text}</p>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      aria-required="true"
                      className="mt-1"
                      checked={acceptedTermsOrderId === order.id}
                      disabled={busy}
                      onChange={(event) => setAcceptedTermsOrderId(event.target.checked ? order.id : undefined)}
                    />
                    {labels.accept}
                  </label>
                </section>
              )}
              <p>{labels.tender}</p>
              <SquareCommerceCardForm
                key={order.id}
                locale={language}
                onConfigUnavailable={showCardUnavailable}
                configUrl={`${path}?config=square`}
                ref={card}
                buyer={{
                  fullName: billing.name,
                  email,
                  amountCents: order.totalCents,
                  ...billing,
                }}
                disabled={false}
                onError={showError}
                onReadyChange={setReady}
                onTokenized={charge}
              />
              <Button
                type="button"
                disabled={busy || !ready || termsRequired}
                onClick={async () => {
                  if (termsRequired || !startPayment()) return;
                  try {
                    await card.current?.tokenize();
                  } catch {
                    setError(labels.cardError);
                  } finally {
                    endPayment();
                  }
                }}
              >
                {labels.pay(money(order.totalCents))}
              </Button>
              {order.afterpayAvailable && (
                <SquareAfterpayButton
                  key={`afterpay-${order.id}`}
                  amountCents={order.totalCents}
                  configUrl={`${path}?config=square`}
                  locale={language}
                  disabled={busy || termsRequired}
                  onStart={() => !termsRequired && startPayment()}
                  onEnd={endPayment}
                  onError={showError}
                  onTokenized={async (payment) => {
                    try {
                      await charge(payment);
                    } finally {
                      endPayment();
                    }
                  }}
                />
              )}
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (paymentBusy.current) return;
                  pendingToken.current = null;
                  focusAfterBillingChange.current = true;
                  setBilling(undefined);
                  setReady(false);
                }}
              >
                {labels.edit}
              </Button>
            </>
          )}
          {order.status === "charging" && (
            <p role="status">{labels.charging}</p>
          )}
          {salesOpen && order.paymentRetryAvailable && canRetry && !checking && (
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={async () => {
                const token = pendingToken.current;
                if (!token || !startPayment()) return;
                try {
                  await charge(token);
                } finally {
                  endPayment();
                }
              }}
            >
              {labels.retry}
            </Button>
          )}
          {order.status === "paid" && order.access !== "active" && (
            <p role="status">
              {order.access === "revoked"
                ? labels.revoked
                : order.access === "revocation_pending"
                  ? labels.revocationPending
                  : labels.paid}
            </p>
          )}
          {order.status === "paid" && order.access === "active" && (
            <Button asChild>
              <Link href={academyCourseHref(order.courseId)}>
                {labels.open}
              </Link>
            </Button>
          )}
          {order.status === "refunded" && (
            <p role="status">
              {order.access === "revocation_pending"
                ? labels.refundedPending
                : labels.refundedStatus}
            </p>
          )}
          {(checking ||
            order.status === "charging" ||
            order.status === "paid" ||
            order.status === "refunded") && (
            <Button
              type="button"
              variant="outline"
              disabled={busy || !hydrated}
              onClick={refresh}
            >
              {labels.check}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
