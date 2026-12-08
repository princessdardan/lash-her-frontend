import assert from "node:assert/strict";
import test from "node:test";
import template from "../../../docs/api-integration/course-ca-provinces-v1.template.json" with { type: "json" };
import type { CourseOrder } from "./store";

test("signed-in course quotes use the configured production province and saved tax components", async (t) => {
  const actor = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "buyer@example.test",
    name: "Fixture buyer",
  };
  const courseId = "00000000-0000-4000-8000-000000000002";
  const offer = {
    userId: actor.id, courseId, hasAccess: false, slug: "test-course",
    title: "Fixture Course", revision: 1, priceCents: 10_010,
    currency: "CAD", taxClassification: "self-paced-course",
  };
  const registration = "fixture-federal-registration";
  const fixture = {
    ...template,
    effectiveAt: "2026-01-01T00:00:00Z",
    square: { environment: "production", applicationId: "fixture-app", locationId: "fixture-location" },
    registrations: { gstHst: registration, BC: "fixture-bc", MB: "fixture-mb", QC: "fixture-qc", SK: "fixture-sk" },
  };
  const env = {
    COURSE_SALES_POLICY: JSON.stringify(fixture),
    SQUARE_ENVIRONMENT: fixture.square.environment,
    SQUARE_APPLICATION_ID: fixture.square.applicationId,
    SQUARE_LOCATION_ID: fixture.square.locationId,
    SQUARE_ACCESS_TOKEN: "fixture-token",
    SQUARE_WEBHOOK_SIGNATURE_KEY: "fixture-signature-key",
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const saved: CourseOrder[] = [];
  t.mock.module(new URL("../private-db/client.ts", import.meta.url), {
    namedExports: {
      getPrivateDb: () => ({
        select: (projection?: object) => ({
          from: () => ({
            where: () => projection ? { limit: async () => [] } : saved.slice(-1),
          }),
        }),
        insert: () => ({
          values: (input: CourseOrder) => ({
            returning: async () => {
              const snapshot = { ...input, status: "quoted" } as const;
              saved.push(snapshot);
              return [snapshot];
            },
          }),
        }),
      }),
    },
  });
  t.mock.module(new URL("../api-integration/gateway-transport.ts", import.meta.url), {
    namedExports: {
      getGatewayTransport: () => async ({ path }: { path: string }) => {
        const url = new URL(path, "https://gateway.example.test");
        assert.equal(url.pathname, "/v1/internal/checkout-offer");
        assert.equal(url.searchParams.get("userId"), actor.id);
        assert.equal(url.searchParams.get("courseId"), courseId);
        return Response.json(offer);
      },
    },
  });
  t.mock.module(new URL("./token.ts", import.meta.url), {
    namedExports: { mintCourseEntitlementToken: () => "fixture-service-token" },
  });
  const { quoteCourse, payForCourse, publicCourseOrder } = await import("./checkout");
  const { formatRateTableRefundReceipt, orderReference } = await import("./store");
  const { renderCourseAgreement } = await import("./receipt");
  const { readCourseTaxComponents } = await import("./tax");
  const { createSquareCourseOrder } = await import("../payments/square/payments-client");

  const billing = {
    name: "Fixture buyer", line1: "123 Test Street", city: "Fixture city",
    country: "CA", region: "QC", postalCode: "H2Y 1C6",
  };
  const provinces = [
    ["AB", "T2P 1J9", [["gst", 501]]],
    ["BC", "V6B 1A1", [["gst", 501], ["pst", 701]]],
    ["MB", "R3C 0V8", [["gst", 501], ["rst", 701]]],
    ["NB", "E3B 1B5", [["hst", 1502]]],
    ["NL", "A1C 1A1", [["hst", 1502]]],
    ["NS", "B3J 2K9", [["hst", 1401]]],
    ["ON", "M5V 1A1", [["hst", 1301]]],
    ["PE", "C1A 1A1", [["hst", 1502]]],
    ["QC", "H2Y 1C6", [["gst", 501], ["qst", 998]]],
    ["SK", "S4P 3Y2", [["gst", 501], ["pst", 601]]],
  ] as const;
  const squareRequests = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected provider call");
  });
  for (const [region, postalCode, expected] of provinces) {
    const order = await quoteCourse(actor, courseId, { ...billing, region, postalCode });
    const quote = publicCourseOrder(order);
    assert.equal(quote.currency, "CAD", region);
    assert.equal(quote.totalCents, offer.priceCents + expected.reduce((sum, [, amount]) => sum + amount, 0), region);
    assert.deepEqual(quote.taxComponents.map(({ taxCode, amount }) => [taxCode, amount]), expected, region);
    assert.equal(order.customerId, actor.id);
    assert.equal(order.policyVersion, template.version);
    assert.ok(order.purchaseTerms);
    assert.ok(order.purchaseTerms.text.includes(offer.title));
    assert.ok(!order.purchaseTerms.text.includes("[course title]"));
    assert.match(order.purchaseTerms.text, region === "QC"
      ? /utiliser Afterpay si cette option est offerte au moment du paiement/
      : /use Afterpay if it is offered at checkout/);
    if (region === "QC") assert.equal(order.purchaseTerms.language, "fr-CA");
    assert.equal(readCourseTaxComponents(order.taxBreakdown)[0].registrationNumber, registration);
  }
  for (const [destination, message] of [
    [{ ...billing, region: "NT", postalCode: "X1A 2N4" }, /unavailable/],
    [{ ...billing, country: "US", region: "NY", postalCode: "10001" }, /unavailable/],
    [{ ...billing, postalCode: "M5V 1A1" }, /postal code matches/],
  ] as const) {
    await assert.rejects(quoteCourse(actor, courseId, destination), { status: 422, message });
  }
  assert.equal(saved.length, 10);
  assert.equal(squareRequests.mock.callCount(), 0);

  const order = await quoteCourse(actor, courseId, billing);
  const components = readCourseTaxComponents(order.taxBreakdown);
  assert.deepEqual(components.map(({ ratePartsPerMillion }) => ratePartsPerMillion), [50_000, 99_750]);
  const agreement = renderCourseAgreement({
    ...order, chargedAt: new Date("2026-12-07T15:00:01Z"), termsAcceptedAt: new Date("2026-12-07T15:00:00Z"),
  }, null);
  assert.match(agreement, /<div lang="fr-CA"><h2>Conditions d’achat du cours/);
  assert.match(agreement, /course-terms-ca-qc-fr-v2/);
  assert.match(agreement, /utiliser Afterpay si cette option est offerte au moment du paiement/);
  assert.match(agreement, /« Fixture Course »/);

  // Model the provider's documented half-even rounding from the actual
  // request. At C$100.10, GST ties downward and QST is just below a tie.
  const roundHalfEven = (value: number) => {
    const floor = Math.floor(value);
    return value - floor === 0.5 ? floor + floor % 2 : Math.round(value);
  };
  assert.equal(roundHalfEven(offer.priceCents * 5 / 100), 500);
  squareRequests.mock.mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(url, "https://connect.squareup.com/v2/orders");
    const request = JSON.parse(String(init?.body));
    const sent = request.order;
    assert.equal(request.idempotency_key, orderReference(order.id));
    assert.deepEqual(sent.line_items, [{
      name: offer.title, quantity: "1", base_price_money: { amount: 10_010, currency: "CAD" },
    }]);
    const taxes = sent.taxes.map((tax: { percentage: string; type: string }) => {
      assert.equal(tax.type, "ADDITIVE");
      assert.ok(tax.percentage.length <= 10);
      return {
        ...tax,
        applied_money: { amount: roundHalfEven(10_010 * Number(tax.percentage) / 100), currency: "CAD" },
      };
    });
    const taxCents = taxes.reduce((sum: number, tax: { applied_money: { amount: number } }) =>
      sum + tax.applied_money.amount, 0);
    return Response.json({ order: {
      ...sent, taxes, id: "fixture-square-order",
      total_tax_money: { amount: taxCents, currency: "CAD" },
      total_money: { amount: 10_010 + taxCents, currency: "CAD" },
    } });
  });
  assert.equal(await createSquareCourseOrder(
    { environment: "production", locationId: fixture.square.locationId, accessToken: env.SQUARE_ACCESS_TOKEN },
    { ...order, title: order.courseTitle, reference: orderReference(order.id), components },
  ), "fixture-square-order");

  // Remove the Québec decision after quoting. The saved order cannot charge
  // against the incomplete policy. Its tax history remains usable for refunds.
  const configureQuebec = (treatment?: string, includeRegistration = true) => {
    process.env.COURSE_SALES_POLICY = JSON.stringify({
      ...fixture,
      registrations: { ...fixture.registrations, QC: includeRegistration ? fixture.registrations.QC : undefined },
      markets: fixture.markets.map((market) => market.region !== "QC" ? market : {
        ...market,
        classifications: {
          "self-paced-course": { ...market.classifications["self-paced-course"], provincialTreatment: treatment },
        },
      }),
    });
  };
  configureQuebec();
  const unavailable = { status: 422, message: /tax treatment is unavailable/i };
  await assert.rejects(quoteCourse(actor, courseId, billing), unavailable);
  await assert.rejects(payForCourse(actor, {
    orderId: order.id, sourceId: "fixture-card", acceptedTermsVersion: order.purchaseTerms?.version,
  }), unavailable);
  assert.equal(saved.length, 11);
  assert.equal(squareRequests.mock.callCount(), 1);
  configureQuebec("collect", false);
  const withoutProvincialRegistration = await quoteCourse(actor, courseId, billing);
  assert.equal(withoutProvincialRegistration.totalCents, 11_509);
  assert.equal(readCourseTaxComponents(withoutProvincialRegistration.taxBreakdown)[1].registrationNumber, undefined);
  configureQuebec("not_collectible", false);
  const gstOnly = await quoteCourse(actor, courseId, billing);
  assert.equal(gstOnly.totalCents, 10_511);
  assert.equal((gstOnly.taxBreakdown[1] as { taxability_reason: string }).taxability_reason, "not_collectible");

  const first = JSON.parse(formatRateTableRefundReceipt(order, "refund-1", 0, 5_000));
  const last = JSON.parse(formatRateTableRefundReceipt(order, "refund-2", 5_000, 6_509));
  assert.deepEqual(first.components, [{ taxCode: "gst", taxCents: 218 }, { taxCode: "qst", taxCents: 433 }]);
  assert.deepEqual(last.components, [{ taxCode: "gst", taxCents: 283 }, { taxCode: "qst", taxCents: 565 }]);
  assert.equal(last.fullyRefunded, true);

  process.env.COURSE_SALES_POLICY = JSON.stringify({
    ...fixture,
    registrations: undefined,
    international: {
      countries: ["US"], classifications: [offer.taxClassification],
      disclosure: "Fixture international sales tax policy.",
    },
  });
  const domestic = await quoteCourse(actor, courseId, billing);
  assert.equal(domestic.taxCents, 1_499);
  assert.ok(readCourseTaxComponents(domestic.taxBreakdown).every(({ registrationNumber }) => registrationNumber === undefined));
  const international = await quoteCourse(actor, courseId, { ...billing, country: "US", region: "NY", postalCode: "10001" });
  assert.equal(international.taxCents, 0);
  assert.equal(international.totalCents, offer.priceCents);
  await assert.rejects(quoteCourse(actor, courseId, { ...billing, country: "GB", region: "LND", postalCode: "SW1A 1AA" }), { status: 422 });

  squareRequests.mock.mockImplementation(async (_url, init) => {
    const { order: sent } = JSON.parse(String(init?.body));
    assert.deepEqual(sent.taxes, []);
    return Response.json({ order: {
      ...sent, id: "fixture-international-order", total_money: sent.line_items[0].base_price_money,
    } });
  });
  assert.equal(await createSquareCourseOrder(
    { environment: "production", locationId: fixture.square.locationId, accessToken: env.SQUARE_ACCESS_TOKEN },
    { ...international, title: international.courseTitle, reference: orderReference(international.id),
      components: readCourseTaxComponents(international.taxBreakdown) },
  ), "fixture-international-order");
});
