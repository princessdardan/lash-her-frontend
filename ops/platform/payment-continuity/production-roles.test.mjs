import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import test from "node:test";
import pg from "pg";
import { createPostgresReceiptStore, createRestrictedPaymentProcessor } from "./processor.mjs";
import { createReceiptService } from "./receipt-service.mjs";
import { createSquareSettlementWorker } from "./settlement-worker.mjs";

const host = "127.0.0.1";
const database = "p606_payment_rehearsal";
const env = { PATH: process.env.PATH, LC_ALL: "C" };
const sql = (file) => readFileSync(join(import.meta.dirname, file), "utf8");
const binaries = process.env.P606_TEST_PG_BIN;
const predecessor = process.env.P606_TEST_PREDECESSOR_SQL;

test("held receipt store accepts intake, fences claims, and drains a previously authorized settlement", {
  skip: !binaries && "Set P606_TEST_PG_BIN to PostgreSQL 17 binaries",
}, async () => {
  const server = createServer().listen(0, host);
  await once(server, "listening");
  const { port } = server.address();
  const closed = once(server, "close");
  server.close();
  await closed;

  const work = mkdtempSync(join(tmpdir(), "p606-square-role-"));
  const path = join(work, "pg");
  const pgTool = (name, ...args) => execFileSync(join(binaries, name), args, {
    cwd: work, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  const clients = [];
  let started = false;
  let receiptServer;
  const base = { host, port, user: "p606_fixture_owner", connectionTimeoutMillis: 2500, statement_timeout: 5000 };
  const connect = async (databaseName, user = base.user) => {
    const client = new pg.Client({ ...base, database: databaseName, user });
    clients.push(client);
    client.on("error", () => {});
    await client.connect();
    return client;
  };
  const asRole = (client) => ({
    query: client.query.bind(client),
    async connect() { return { query: client.query.bind(client), release() {} }; },
  });

  try {
    assert.match(pgTool("postgres", "--version"), /\b17\./);
    pgTool("initdb", "-D", path, "-A", "trust", "-U", base.user, "--no-locale");
    pgTool("pg_ctl", "-D", path, "-l", join(work, "postgres.log"), "-w", "start",
      "-o", `-h ${host} -p ${port} -c unix_socket_directories=''`);
    started = true;
    const clusterOwner = await connect("postgres");
    await assert.rejects(clusterOwner.query(sql("fixture-target.sql")), /requires the owned loopback fixture/);
    await clusterOwner.query(`CREATE DATABASE ${database}`);
    const owner = await connect(database);
    const journal = async () => (await owner.query(`SELECT count(*)::int AS entries,
      md5(string_agg(hash,',' ORDER BY created_at,id)) AS fingerprint FROM drizzle.__drizzle_migrations`)).rows[0];
    if (predecessor) {
      pgTool("psql", "-X", "-q", "-h", host, "-p", String(port), "-U", base.user, "-d", database,
        "--set", "ON_ERROR_STOP=1", "--file", predecessor);
      assert.deepEqual(await journal(), { entries: 82, fingerprint: "49c6bac691c3806392c20bff99a1ed8e" });
    } else {
      await owner.query(`
        CREATE TABLE public.product_order_refunds(id uuid PRIMARY KEY);
        CREATE TABLE public.checkout_orders(
          order_id text PRIMARY KEY, status text NOT NULL, purpose text NOT NULL,
          payment_provider text, provider_order_id text, provider_payment_id text, provider_status text,
          amount_cents integer NOT NULL, currency text NOT NULL, customer_name text NOT NULL,
          customer_email text NOT NULL, line_items jsonb NOT NULL, updated_at timestamptz,
          fulfillment_quarantined_at timestamptz
        );
      `);
    }
    const insertOrder = (orderRef, providerOrder, payment, purpose = "training") => owner.query(`
      INSERT INTO public.checkout_orders (order_id,status,purpose,payment_provider,provider_order_id,
        provider_payment_id,provider_status,amount_cents,currency,customer_name,customer_email,line_items)
      VALUES ($1,'paid',$4,'square',$2,$3,'APPROVED',100,'CAD','Fixture','fixture@example.invalid','[]')
    `, [orderRef, providerOrder, payment, purpose]);
    await insertOrder("order-1", "sq-order-1", "payment-1");
    await owner.query(["fixture-target.sql", "schema.sql", "production-roles.sql", "settlement-capture.sql", "settlement-refund.sql"].map(sql).join("\n"));

    const roleFlags = (await owner.query(`SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
      FROM pg_roles WHERE rolname IN ('lash_her_square_prod_intake','lash_her_square_prod_processor') ORDER BY rolname`)).rows;
    assert.equal(roleFlags.length, 2);
    for (const flags of roleFlags) assert.ok(Object.values(flags).every((flag) => flag === false));
    const intakeRole = await connect(database);
    const processorRole = await connect(database);
    await intakeRole.query("SET ROLE lash_her_square_prod_intake");
    await processorRole.query("SET ROLE lash_her_square_prod_processor");
    await assert.rejects(intakeRole.query("SELECT merchant_id FROM payment_continuity.receipts"), { code: "42501" });
    await assert.rejects(processorRole.query("SELECT * FROM public.checkout_orders"), { code: "42501" });
    await assert.rejects(processorRole.query("UPDATE payment_continuity.processor_control SET admitted=true"), { code: "42501" });

    const rawEvent = JSON.stringify({
      merchant_id: "merchant-1", event_id: "event-1", type: "payment.updated",
      data: { id: "payment-1", object: { payment: { id: "payment-1", order_id: "sq-order-1" } } },
    });
    const event = { eventId: "event-1", eventType: "payment.updated", merchantId: "merchant-1", kind: "capture",
      paymentId: "payment-1", subjectId: "payment-1", providerOrderId: "sq-order-1", providerLocationId: null,
      bodySha256: createHash("sha256").update(rawEvent).digest("hex") };
    const notificationUrl = "https://p606-fixture.invalid/api/webhooks/square";
    const signingKey = "test-only-signing-key";
    receiptServer = createReceiptService({ notificationUrl, signingKey, merchantId: "merchant-1", pool: asRole(intakeRole) });
    receiptServer.listen(0, host);
    await once(receiptServer, "listening");
    const origin = `http://${host}:${receiptServer.address().port}`;
    const notify = async (body, signed = true) => {
      const signature = createHmac("sha256", signingKey).update(notificationUrl).update(body).digest("base64");
      const response = await fetch(origin + "/api/webhooks/square", {
        method: "POST", body, headers: signed ? { "x-square-hmacsha256-signature": signature } : {},
        redirect: "error", signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel();
      return response.status;
    };
    assert.equal(await notify(rawEvent, false), 401);
    assert.equal((await fetch(origin + "/missing", { signal: AbortSignal.timeout(5000) })).status, 404);
    assert.equal(await notify(rawEvent), 204);
    assert.equal(await notify(rawEvent), 204);
    assert.equal(await notify(rawEvent + "\n"), 409);
    await owner.query(`
      CREATE FUNCTION payment_continuity.fixture_reject_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Fixture interrupted before commit';
      END
      $$;
      CREATE CONSTRAINT TRIGGER fixture_reject_commit
        AFTER INSERT ON payment_continuity.receipts DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW WHEN (NEW.event_id = 'event-rollback')
        EXECUTE FUNCTION payment_continuity.fixture_reject_commit();
    `);
    assert.equal(await notify(rawEvent.replace('"event-1"', '"event-rollback"')), 503);
    assert.deepEqual((await owner.query("SELECT body_sha256, state FROM payment_continuity.receipts")).rows,
      [{ body_sha256: event.bodySha256, state: "pending" }]);
    const intake = createPostgresReceiptStore(asRole(intakeRole));
    assert.equal(await intake(event), "duplicate");
    assert.equal(await intake({ ...event, bodySha256: "c".repeat(64) }), "conflict");
    await owner.query(`INSERT INTO payment_continuity.approvals
      (operation_id,merchant_id,location_id,kind,payment_id,subject_id,provider_order_id,local_order_id,amount_cents,currency)
      VALUES('op-1','merchant-1','location-1','capture','payment-1','payment-1','sq-order-1','order-1',100,'CAD')`);
    await assert.rejects(processorRole.query(`INSERT INTO payment_continuity.settlements
      (operation_id,event_id,provider_status) VALUES ('op-1','event-1','COMPLETED')`), { code: "42501" });
    await assert.rejects(owner.query("UPDATE payment_continuity.processor_control SET admitted=true"), { code: "23514" });

    await clusterOwner.query("CREATE ROLE p606_fixture_legacy_writer LOGIN NOINHERIT");
    await owner.query("GRANT SELECT,UPDATE ON public.checkout_orders TO p606_fixture_legacy_writer");
    const legacy = await connect(database, "p606_fixture_legacy_writer");
    await legacy.query("BEGIN");
    await legacy.query("UPDATE public.checkout_orders SET provider_status='COMPLETED' WHERE order_id='order-1'");

    let providerReads = 0;
    let applied = 0;
    let enteredProvider;
    const reading = new Promise((resolve) => { enteredProvider = resolve; });
    let releaseProvider;
    const pause = new Promise((resolve) => { releaseProvider = resolve; });
    const processNext = createRestrictedPaymentProcessor({
      pool: asRole(processorRole),
      async observe() {
        if (++providerReads === 1) { enteredProvider(); await pause; }
        return { kind: "capture", merchantId: "merchant-1", locationId: "location-1", paymentId: "payment-1",
          subjectId: "payment-1", orderId: "sq-order-1", amountCents: 100, currency: "CAD", status: "COMPLETED" };
      },
      async applyCapture() { applied++; },
    });
    assert.equal(await processNext(), "idle");
    assert.equal(providerReads, 0);

    await clusterOwner.query("ALTER ROLE p606_fixture_legacy_writer NOLOGIN");
    const ended = await clusterOwner.query(`SELECT pg_terminate_backend(pid, 5000) AS terminated
      FROM pg_stat_activity WHERE datname=$1 AND usename='p606_fixture_legacy_writer'`, [database]);
    assert.deepEqual(ended.rows, [{ terminated: true }]);
    await assert.rejects(legacy.query("SELECT 1"));
    await assert.rejects(connect(database, "p606_fixture_legacy_writer"), { code: "28000" });
    assert.deepEqual((await owner.query("SELECT provider_status FROM public.checkout_orders")).rows, [{ provider_status: "APPROVED" }]);

    const admit = () => owner.query("UPDATE payment_continuity.processor_control SET admitted=true, drain_receipt_sha256=$1", ["a".repeat(64)]);
    await admit();
    const outstanding = processNext();
    try {
      await Promise.race([reading, outstanding.then(() => { throw new Error("Processor did not claim the receipt"); })]);
      assert.deepEqual((await owner.query("SELECT state FROM payment_continuity.receipts")).rows, [{ state: "claimed" }]);
      await owner.query("UPDATE payment_continuity.processor_control SET admitted=false");
    } finally {
      releaseProvider();
    }
    assert.equal(await outstanding, "stale_claim");
    assert.equal(applied, 0);
    assert.equal(await processNext(), "idle");
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM payment_continuity.settlements")).rows[0].count, 0);

    await admit();
    await owner.query("UPDATE payment_continuity.receipts SET lease_until=clock_timestamp() WHERE event_id='event-1'");
    assert.equal(await processNext(), "settled");
    assert.equal(applied, 1);
    assert.equal(await processNext(), "idle");
    assert.equal(await intake(event), "duplicate");

    // Closing the gate must wait for a transaction already holding the shared
    // processor lock before any subsequent worker can be treated as drained.
    await processorRole.query("BEGIN");
    assert.equal((await processorRole.query("SELECT payment_continuity.processor_admitted() AS open")).rows[0].open, true);
    const { rows: [{ pid }] } = await owner.query("SELECT pg_backend_pid() AS pid");
    const closeGate = owner.query("UPDATE payment_continuity.processor_control SET admitted=false");
    let closeWaitingForWriter = false;
    try {
      for (let attempt = 0; attempt < 25; attempt++) {
        const { rows: [{ blocked }] } = await clusterOwner.query(
          "SELECT EXISTS (SELECT FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted) AS blocked",
          [pid],
        );
        if (blocked) { closeWaitingForWriter = true; break; }
        await setTimeout(20);
      }
      assert.equal(closeWaitingForWriter, true);
    } finally {
      await processorRole.query("COMMIT");
    }
    await closeGate;
    assert.equal((await processorRole.query("SELECT payment_continuity.processor_admitted() AS open")).rows[0].open, false);

    await owner.query(`
      CREATE ROLE p606_fixture_processor_login LOGIN NOINHERIT;
      GRANT lash_her_square_prod_processor TO p606_fixture_processor_login WITH INHERIT FALSE;
    `);
    const workerLogin = await connect(database, "p606_fixture_processor_login");
    await workerLogin.query("SET ROLE lash_her_square_prod_processor");
    await assert.rejects(workerLogin.query("UPDATE public.checkout_orders SET provider_status='COMPLETED'"), { code: "42501" });
    await assert.rejects(intakeRole.query("SELECT payment_continuity.project_capture('op-1','event-1',gen_random_uuid())"), { code: "42501" });

    await insertOrder("order-direct", "sq-order-direct", "payment-direct", "product");
    await insertOrder("order-unbound", null, "payment-unbound");
    for (const suffix of ["direct", "unbound"]) {
      await owner.query(`INSERT INTO payment_continuity.approvals
        (operation_id,merchant_id,location_id,kind,payment_id,subject_id,provider_order_id,local_order_id,amount_cents,currency)
        VALUES($1,'merchant-1','location-1','capture',$2,$2,$3,$4,100,'CAD')`,
      ["op-" + suffix, "payment-" + suffix, "sq-order-" + suffix, "order-" + suffix]);
      assert.equal(await intake({ ...event, eventId: "event-" + suffix, paymentId: "payment-" + suffix,
        subjectId: "payment-" + suffix, providerOrderId: "sq-order-" + suffix }), "stored");
    }
    const providerRequests = [];
    const squareBinding = {
      accessToken: "fixture-only", merchantId: "merchant-1", locationId: "location-1",
      async fetch(url, options) {
        assert.equal(options.method, "GET");
        assert.equal(new URL(url).origin, "https://connect.squareup.com");
        const path = new URL(url).pathname;
        providerRequests.push(path);
        if (path === "/v2/locations/location-1") {
          return Response.json({ location: { id: "location-1", merchant_id: "merchant-1", status: "ACTIVE" } });
        }
        if (path === "/v2/refunds/p606-refund" || path === "/v2/refunds/p606-full-refund") {
          const id = path.split("/").at(-1);
          return Response.json({ refund: { id, payment_id: id.replace("p606-", "pay-"), location_id: "location-1",
            status: "COMPLETED", amount_money: { amount: id === "p606-refund" ? 250 : 1000, currency: "CAD" } } });
        }
        if (path === "/v2/payments/pay-refund" || path === "/v2/payments/pay-full-refund") {
          const id = path.split("/").at(-1);
          const suffix = id.slice(4);
          return Response.json({ payment: { id, location_id: "location-1", order_id: "sq-order-" + suffix,
            status: "COMPLETED", total_money: { amount: 1000, currency: "CAD" }, refund_ids: ["p606-" + suffix] } });
        }
        assert.match(path, /^\/v2\/payments\/payment-(direct|unbound)$/);
        const suffix = path.split("-").at(-1);
        return Response.json({ payment: { id: "payment-" + suffix, location_id: "location-1",
          order_id: "sq-order-" + suffix, status: "COMPLETED", total_money: { amount: 100, currency: "CAD" } } });
      },
    };
    await assert.rejects(createSquareSettlementWorker({ pool: asRole(processorRole), ...squareBinding }), /scope refused/);
    const settleNext = await createSquareSettlementWorker({ pool: asRole(workerLogin), ...squareBinding });
    assert.equal(await settleNext(), "idle");
    assert.deepEqual(providerRequests, ["/v2/locations/location-1"]);
    await admit();
    assert.equal(await settleNext(), "settled");
    assert.equal(await settleNext(), "local_projection_mismatch");
    assert.equal(await settleNext(), "idle");
    assert.deepEqual((await owner.query(`SELECT order_id,provider_status FROM public.checkout_orders
      WHERE order_id IN ('order-direct','order-unbound') ORDER BY order_id`)).rows, [
      { order_id: "order-direct", provider_status: "COMPLETED" },
      { order_id: "order-unbound", provider_status: "APPROVED" },
    ]);
    assert.deepEqual((await owner.query(`SELECT operation_id FROM payment_continuity.settlements
      WHERE operation_id IN ('op-direct','op-unbound') ORDER BY operation_id`)).rows, [{ operation_id: "op-direct" }]);
    assert.equal(await intake({ ...event, eventId: "event-direct-replay", paymentId: "payment-direct",
      subjectId: "payment-direct", providerOrderId: "sq-order-direct" }), "stored");
    assert.equal(await settleNext(), "duplicate_operation");
    assert.deepEqual(providerRequests, ["/v2/locations/location-1", "/v2/payments/payment-direct", "/v2/payments/payment-unbound"]);
    assert.equal((await workerLogin.query(`SELECT payment_continuity.project_capture(
      'op-direct','event-direct',gen_random_uuid()) AS projected`)).rows[0].projected, false);
    if (predecessor) {
      await owner.query("CREATE ROLE p606_callback_refunds NOLOGIN");
      await owner.query(readFileSync(join(import.meta.dirname,
        "../../../docs/api-integration/lightsail-postgres-coordination/p6-06-rollback-candidate/callback-refund-fixture.sql"), "utf8"));
      await owner.query("UPDATE payment_continuity.approvals SET merchant_id='merchant-1', location_id='location-1' WHERE kind='refund'");
      await owner.query("UPDATE public.product_order_refunds SET lease_expires_at=clock_timestamp() WHERE lease_owner='historical-claim'");
      const ledger = async () => (await owner.query(`
        SELECT checkout.order_id, checkout.status AS checkout_status, obligation.status AS obligation_status,
          refund.status AS refund_status, adjustment.status AS adjustment_status, refund.state_version AS version
        FROM public.product_order_refunds AS refund
        JOIN public.checkout_orders AS checkout ON checkout.id=refund.order_id
        JOIN public.order_payment_transactions AS capture ON capture.id=refund.payment_transaction_id
        JOIN public.order_payment_obligations AS obligation ON obligation.id=capture.obligation_id
        JOIN public.product_order_adjustments AS adjustment ON adjustment.id=refund.adjustment_id
        ORDER BY checkout.order_id
      `)).rows;
      const beforeRefunds = await ledger();
      await owner.query(`
        CREATE FUNCTION payment_continuity.fixture_reject_refund_commit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF current_setting('p606.fail_refund_commit', true) = 'yes' THEN RAISE EXCEPTION 'Fixture interrupted refund'; END IF;
          RETURN NEW;
        END $$;
        CREATE CONSTRAINT TRIGGER fixture_reject_refund_commit
          AFTER UPDATE ON public.product_order_refunds DEFERRABLE INITIALLY DEFERRED
          FOR EACH ROW EXECUTE FUNCTION payment_continuity.fixture_reject_refund_commit();
      `);
      for (const suffix of ["refund", "full-refund"]) {
        assert.equal(await intake({ ...event, eventId: "refund-event-" + suffix, eventType: "refund.updated", kind: "refund",
          paymentId: "pay-" + suffix, subjectId: "p606-" + suffix, providerOrderId: null }), "stored");
        if (suffix === "refund") {
          await workerLogin.query("SET p606.fail_refund_commit='yes'");
          await assert.rejects(settleNext(), /Fixture interrupted refund/);
          assert.deepEqual(await ledger(), beforeRefunds);
          assert.equal((await owner.query("SELECT count(*)::int AS count FROM payment_continuity.settlements WHERE operation_id='op-refund'")).rows[0].count, 0);
          await workerLogin.query("RESET p606.fail_refund_commit");
          await owner.query("UPDATE payment_continuity.receipts SET lease_until=clock_timestamp() WHERE event_id='refund-event-refund'");
        }
        assert.equal(await settleNext(), "settled");
      }
      const settledRefunds = await ledger();
      assert.deepEqual(settledRefunds.map(({ order_id, checkout_status, obligation_status, refund_status, adjustment_status }) =>
        [order_id, checkout_status, obligation_status, refund_status, adjustment_status]), [
        ["p606-callback-full-refund", "refunded", "refunded", "succeeded", "succeeded"],
        ["p606-callback-refund", "paid", "paid", "succeeded", "succeeded"],
      ]);
      assert.equal(await intake({ ...event, eventId: "refund-event-replay", eventType: "refund.updated", kind: "refund",
        paymentId: "pay-refund", subjectId: "p606-refund", providerOrderId: null }), "stored");
      assert.equal(await settleNext(), "duplicate_operation");
      assert.deepEqual(await ledger(), settledRefunds);
      assert.deepEqual(await journal(), { entries: 82, fingerprint: "49c6bac691c3806392c20bff99a1ed8e" });
    }
  } finally {
    if (receiptServer) {
      const serverClosed = once(receiptServer, "close");
      receiptServer.close();
      receiptServer.closeAllConnections();
      await serverClosed;
    }
    await Promise.allSettled(clients.map((client) => client.end()));
    if (started) pgTool("pg_ctl", "-D", path, "-m", "fast", "-w", "stop");
    rmSync(work, { recursive: true, force: true });
  }
});
