import { execFileSync } from "node:child_process";
import test from "node:test";

const helperScript = String.raw`
  import assert from "node:assert/strict";

  import {
    createSquarePaymentsClient,
    createSquareSplitOrdersClient,
    createSquareCardOnFilePayment,
    createSquareCourseOrder,
  } from "./src/lib/payments/square/payments-client.ts";

  function createPaymentRequest() {
    return {
      idempotency_key: "payment-key-1",
      source_id: "card_123",
      customer_id: "customer_123",
      amount_money: { amount: 5000, currency: "CAD" },
      autocomplete: true,
      reference_id: "no-show-1",
      note: "No-show charge",
    };
  }
`;

test("createSquareCourseOrder itemizes HST and refuses a different Square total", () => {
  runPaymentsClientScenario(`
    const price = { amount: 10_000, currency: "CAD" };
    const tax = { amount: 1_300, currency: "CAD" };
    const total = { amount: 11_300, currency: "CAD" };
    const reference = "co-fixture";
    let totalMoney = total;
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "https://connect.squareupsandbox.com/v2/orders");
      assert.equal(init.method, "POST");
      const { idempotency_key, order } = JSON.parse(init.body);
      assert.equal(idempotency_key, reference);
      assert.equal(order.reference_id, reference);
      assert.deepEqual(order.line_items, [{ name: "Fixture Course", quantity: "1", base_price_money: price }]);
      assert.deepEqual(order.taxes, [{ uid: "tax1", name: "HST", percentage: "13", type: "ADDITIVE", scope: "ORDER" }]);
      return Response.json({ order: {
        ...order, id: "square-order", total_money: totalMoney,
        total_tax_money: tax, taxes: order.taxes.map((line) => ({ ...line, applied_money: tax })),
      } });
    };
    const env = { environment: "sandbox", accessToken: "synthetic", locationId: "square-location" };
    const order = {
      reference, title: "Fixture Course", priceCents: 10_000, taxCents: 1_300,
      totalCents: 11_300, taxBehavior: "exclusive",
      components: [{ taxCode: "hst", label: "HST", amount: 1_300, ratePartsPerMillion: 130_000 }],
    };
    assert.equal(await createSquareCourseOrder(env, order), "square-order");
    totalMoney = { amount: 11_299, currency: "CAD" };
    await assert.rejects(createSquareCourseOrder(env, order), /does not match the accepted quote/);
  `);
});

test("createSquareCourseOrder preserves half-cent Ontario HST via inclusive Square itemization", () => {
  runPaymentsClientScenario(`
    const env = { environment: "sandbox", accessToken: "synthetic", locationId: "square-location" };
    const tax = { amount: 1_307, currency: "CAD" };
    const total = { amount: 11_357, currency: "CAD" };
    globalThis.fetch = async (_url, init) => {
      const { order } = JSON.parse(init.body);
      assert.deepEqual(order.line_items[0].base_price_money, total);
      assert.equal(order.taxes[0].type, "INCLUSIVE");
      assert.equal(order.taxes[0].percentage, "13");
      return Response.json({ order: {
        ...order, id: "square-order", total_money: total,
        total_tax_money: tax, taxes: [{ ...order.taxes[0], applied_money: tax }],
      } });
    };
    assert.equal(await createSquareCourseOrder(env, {
      reference: "co-half-cent", title: "Fixture Course", priceCents: 10_050, taxCents: 1_307,
      totalCents: 11_357, taxBehavior: "exclusive",
      components: [{ taxCode: "hst", label: "HST", amount: 1_307, ratePartsPerMillion: 130_000 }],
    }), "square-order");
  `);
});

test("createSquareCardOnFilePayment posts to /v2/payments with card-on-file source and customer", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "payment_123",
          status: "COMPLETED",
          order_id: "order_123",
          amount_money: { amount: 5000, currency: "CAD" },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    const request = createPaymentRequest();
    const response = await client.createCardOnFilePayment(request);

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments");
    assert.equal(requests[0].init.method, "POST");
    assert.equal(requests[0].init.headers.authorization, "Bearer square-secret-token");
    assert.equal(requests[0].init.headers["square-version"], "2026-05-20");

    const body = JSON.parse(requests[0].init.body);
    assert.equal(body.source_id, "card_123");
    assert.equal(body.customer_id, "customer_123");
    assert.equal(body.amount_money.amount, 5000);
    assert.equal(body.amount_money.currency, "CAD");
    assert.deepEqual(body, request);

    assert.equal(response.payment.id, "payment_123");
    assert.equal(response.payment.status, "COMPLETED");
    assert.equal(response.payment.order_id, "order_123");
    assert.equal(response.payment.amount_money.amount, 5000);
    assert.equal(response.payment.amount_money.currency, "CAD");
  `);
});

test("createSquareCardOnFilePayment convenience helper posts to /v2/payments", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "payment_456",
          status: "COMPLETED",
          amount_money: { amount: 7500, currency: "CAD" },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const request = createPaymentRequest();
    request.amount_money = { amount: 7500, currency: "CAD" };
    const response = await createSquareCardOnFilePayment(
      { environment: "sandbox", accessToken: "square-secret-token" },
      request,
    );

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments");
    assert.deepEqual(JSON.parse(requests[0].init.body), request);
    assert.equal(response.payment.id, "payment_456");
    assert.equal(response.payment.amount_money.amount, 7500);
  `);
});

test("Square payments client uses production base URL when configured", () => {
  runPaymentsClientScenario(`
    let requestedUrl = "";
    globalThis.fetch = async (url) => {
      requestedUrl = String(url);
      return new Response(JSON.stringify({
        payment: { id: "payment_123", status: "COMPLETED", amount_money: { amount: 5000, currency: "CAD" } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "production", accessToken: "square-secret-token" });
    await client.createCardOnFilePayment(createPaymentRequest());

    assert.equal(requestedUrl, "https://connect.squareup.com/v2/payments");
  `);
});

test("createCardOnFilePayment posts verification_token, autocomplete false, and source_id", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "payment-id",
          status: "COMPLETED",
          amount_money: { amount: 5000, currency: "CAD" },
          card_details: { card: { id: "ccof:test" } },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    const response = await client.createCardOnFilePayment({
      idempotency_key: "payment-key-1",
      source_id: "cnon:test",
      customer_id: "customer_123",
      amount_money: { amount: 5000, currency: "CAD" },
      autocomplete: false,
      verification_token: "verf:test",
      reference_id: "ref-1",
      note: "Test payment",
    });

    const body = JSON.parse(requests[0].init.body);
    assert.equal(body.autocomplete, false);
    assert.equal(body.verification_token, "verf:test");
    assert.equal(body.source_id, "cnon:test");

    assert.equal(response.payment.id, "payment-id");
    assert.equal(response.payment.status, "COMPLETED");
    assert.equal(response.payment.amount_money.amount, 5000);
    assert.equal(response.payment.card_details.card.id, "ccof:test");
  `);
});

test("completePayment posts to /v2/payments/{id}/complete", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "payment-id",
          status: "COMPLETED",
          amount_money: { amount: 5000, currency: "CAD" },
          card_details: { card: { id: "ccof:test" } },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    const response = await client.completePayment("payment-id", "version-token-1");

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments/payment-id/complete?version_token=version-token-1");
    assert.equal(requests[0].init.method, "POST");
    assert.deepEqual(JSON.parse(requests[0].init.body), {});

    assert.equal(response.payment.id, "payment-id");
    assert.equal(response.payment.status, "COMPLETED");
  `);
});

test("completePayment posts without version_token query when omitted", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "payment-id",
          status: "COMPLETED",
          amount_money: { amount: 5000, currency: "CAD" },
          card_details: { card: { id: "ccof:test" } },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    await client.completePayment("payment-id");

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments/payment-id/complete");
  `);
});

test("cancelPayment posts to /v2/payments/{id}/cancel", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "payment-id",
          status: "CANCELED",
          amount_money: { amount: 5000, currency: "CAD" },
          card_details: { card: { id: "ccof:test" } },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    const response = await client.cancelPayment("payment-id");

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments/payment-id/cancel");
    assert.equal(requests[0].init.method, "POST");
    assert.deepEqual(JSON.parse(requests[0].init.body), {});

    assert.equal(response.payment.id, "payment-id");
    assert.equal(response.payment.status, "CANCELED");
  `);
});

test("cancelPaymentByIdempotencyKey posts to the Square unknown-outcome endpoint", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    await client.cancelPaymentByIdempotencyKey("provider-request-key");

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments/cancel");
    assert.equal(requests[0].init.method, "POST");
    assert.deepEqual(JSON.parse(requests[0].init.body), {
      idempotency_key: "provider-request-key",
    });
  `);
});

test("Square payments client errors are sanitized for non-2xx responses", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({ errors: [{ detail: "square-secret-token leaked" }] }), { status: 401 });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message, "Square API request failed with status 401");
        assert.equal(error.message.includes("square-secret-token"), false);
        return true;
      },
    );
  `);
});

test("Square payments client errors are sanitized for network failures", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => {
      throw new Error("network failed with square-secret-token");
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message, "Square API request failed before receiving a response");
        assert.equal(error.message.includes("square-secret-token"), false);
        return true;
      },
    );
  `);
});

test("Square payments client throws for malformed response", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({ payment: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("Square payments client errors are sanitized for non-JSON 2xx responses", () => {
  runPaymentsClientScenario(`
    const sensitiveBody = "fake-access-token-secret: this is not json {{";
    globalThis.fetch = async () => new Response(sensitiveBody, { status: 200 });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message.includes("fake-access-token-secret"), false);
        assert.equal(error.message.includes(sensitiveBody), false);
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment returns amount, currency, customer, card, and order fields", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({
        payment: {
          id: "pay-1",
          status: "COMPLETED",
          order_id: "order-1",
          customer_id: "cust-1",
          source_type: "CARD",
          card_details: { card: { id: "ccof-1" } },
          amount_money: { amount: 12500, currency: "CAD" },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });
    const result = await client.getPayment("pay-1");

    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/payments/pay-1");
    assert.equal(requests[0].init.method, "GET");
    assert.equal(result.payment.customer_id, "cust-1");
    assert.equal(result.payment.card_details?.card?.id, "ccof-1");
    assert.equal(result.payment.amount_money?.amount, 12500);
    assert.equal(result.payment.amount_money?.currency, "CAD");
  `);
});

test("getSquarePayment errors are sanitized for non-2xx responses", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({ errors: [{ detail: "square-secret-token leaked" }] }), { status: 404 });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API request failed with status 404");
        assert.equal(error.message.includes("square-secret-token"), false);
        return true;
      },
    );
  `);
});

test("getSquarePayment errors are sanitized for network failures", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => {
      throw new Error("network failed with square-secret-token");
    };

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API request failed before receiving a response");
        assert.equal(error.message.includes("square-secret-token"), false);
        return true;
      },
    );
  `);
});

test("getSquarePayment throws for malformed response", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({ payment: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment errors are sanitized for non-JSON 2xx responses", () => {
  runPaymentsClientScenario(`
    const sensitiveBody = "fake-access-token-secret: this is not json {{";
    globalThis.fetch = async () => new Response(sensitiveBody, { status: 200 });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message.includes("fake-access-token-secret"), false);
        assert.equal(error.message.includes(sensitiveBody), false);
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when amount_money is missing", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "pay-1", status: "COMPLETED" },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when amount_money.amount is not a number", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "pay-1", status: "COMPLETED", amount_money: { amount: "12500", currency: "CAD" } },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when amount_money.currency is not a string", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "pay-1", status: "COMPLETED", amount_money: { amount: 12500, currency: 124 } },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when customer_id is present but not a string", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "pay-1", status: "COMPLETED", amount_money: { amount: 12500, currency: "CAD" }, customer_id: 123 },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when order_id is present but not a string", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "pay-1", status: "COMPLETED", amount_money: { amount: 12500, currency: "CAD" }, order_id: true },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when source_type is present but not a string", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "pay-1", status: "COMPLETED", amount_money: { amount: 12500, currency: "CAD" }, source_type: ["CARD"] },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("getSquarePayment throws when card_details.card.id is present but not a string", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: {
        id: "pay-1",
        status: "COMPLETED",
        amount_money: { amount: 12500, currency: "CAD" },
        card_details: { card: { id: 999 } },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.getPayment("pay-1"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("createCardOnFilePayment throws when amount_money is missing", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "payment_123", status: "COMPLETED" },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("createCardOnFilePayment throws when amount_money.amount is not a number", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "payment_123", status: "COMPLETED", amount_money: { amount: "5000", currency: "CAD" } },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("createCardOnFilePayment throws when amount_money.currency is not a string", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "payment_123", status: "COMPLETED", amount_money: { amount: 5000, currency: 124 } },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.createCardOnFilePayment(createPaymentRequest()),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("completePayment throws when amount_money is missing", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "payment-id", status: "COMPLETED" },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.completePayment("payment-id"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

test("cancelPayment throws when amount_money is missing", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async () => new Response(JSON.stringify({
      payment: { id: "payment-id", status: "CANCELED" },
    }), { status: 200, headers: { "content-type": "application/json" } });

    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "square-secret-token" });

    await assert.rejects(
      () => client.cancelPayment("payment-id"),
      (error) => {
        assert.equal(error.message, "Square API response was malformed");
        return true;
      },
    );
  `);
});

function runPaymentsClientScenario(assertions: string): void {
  const scenario = `${helperScript}\nvoid (async () => {\n${assertions}\n})()`;

  execFileSync(
    process.execPath,
    ["--conditions=react-server", "--import", "tsx", "--input-type=module", "--eval", scenario],
    {
      cwd: process.cwd(),
      stdio: "pipe",
    },
  );
}

test("one-time payments use the configured location checked by the Web Payments SDK", () => {
  runPaymentsClientScenario(`
    let body;
    globalThis.fetch = async (_url, init) => {
      body = JSON.parse(init.body);
      return Response.json({ payment: { id: "bnpl-1", status: "APPROVED", source_type: "BUY_NOW_PAY_LATER", amount_money: body.amount_money } });
    };
    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "test-token", locationId: "LOC-ELIGIBLE" });
    await client.createCardOnFilePayment({ ...createPaymentRequest(), source_id: "afterpay-token", location_id: "untrusted-location", autocomplete: false });
    assert.equal(body.location_id, "LOC-ELIGIBLE");
  `);
});

test("payment listing uses the configured location on every page", () => {
  runPaymentsClientScenario(`
    const urls = [];
    globalThis.fetch = async (url) => {
      urls.push(new URL(url));
      return Response.json({ payments: [], cursor: "next-page" });
    };
    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "test-token", locationId: "LOC+SECONDARY" });
    const page = await client.listPayments({ beginTime: "2026-09-22T00:00:00Z", sortOrder: "ASC", limit: 100 });
    await client.listPayments({ cursor: page.cursor });
    assert.ok(urls.every(url => url.searchParams.get("location_id") === "LOC+SECONDARY"));
    assert.equal(urls[0].searchParams.get("begin_time"), "2026-09-22T00:00:00Z");
    assert.equal(urls[1].searchParams.get("cursor"), "next-page");
  `);
});

test("payment listing retains the default location when none is configured", () => {
  runPaymentsClientScenario(`
    globalThis.fetch = async (url) => {
      assert.equal(new URL(url).searchParams.has("location_id"), false);
      return Response.json({ payments: [] });
    };
    const client = createSquarePaymentsClient({ environment: "sandbox", accessToken: "test-token" });
    assert.deepEqual(await client.listPayments({}), { payments: [] });
  `);
});

test("split orders bind both authorized payments to the trusted full total", () => {
  runPaymentsClientScenario(`
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return Response.json({ order: { id: "sq-order", reference_id: "lh-reference", state: "COMPLETED", tenders: [{ payment_id: "card-payment" }, { payment_id: "afterpay-payment" }], total_money: { amount: 395500, currency: "CAD" } } });
    };
    const client = createSquareSplitOrdersClient({ environment: "sandbox", accessToken: "test", locationId: "location" });
    assert.equal(await client.create("lh-reference", 395500, "order-key"), "sq-order");
    await client.pay("sq-order", ["card-payment", "afterpay-payment"], "pay-key");
    assert.equal(requests[0].url, "https://connect.squareupsandbox.com/v2/orders");
    assert.equal(requests[0].body.order.location_id, "location");
    assert.equal(requests[0].body.order.line_items[0].base_price_money.amount, 395500);
    assert.deepEqual(requests[1].body, { idempotency_key: "pay-key", payment_ids: ["card-payment", "afterpay-payment"] });
    assert.equal(requests[1].url, "https://connect.squareupsandbox.com/v2/orders/sq-order/pay");
    await assert.rejects(() => client.create("different-reference", 395500, "order-key"));
    await assert.rejects(() => client.create("lh-reference", 200000, "order-key"));
  `);
});
