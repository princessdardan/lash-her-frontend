import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { parseVerifiedSquareWebhook, verifySquareWebhookSignature } from "../../../src/lib/booking/square-webhook.ts";
import { createPostgresReceiptStore } from "./processor.mjs";
import { createSquareCallbackReceiver } from "./receiver.mjs";

const callbackPath = "/api/webhooks/square";

export function createReceiptService(config) {
  if (new URL(config.notificationUrl).pathname !== callbackPath) {
    throw new Error("Square receipt path does not match the configured notification URL");
  }
  const receive = createSquareCallbackReceiver({
    notificationUrl: config.notificationUrl, signingKey: config.signingKey, merchantId: config.merchantId,
    verifySignature: verifySquareWebhookSignature, parseEvent: parseVerifiedSquareWebhook,
    recordReceipt: createPostgresReceiptStore(config.pool),
  });
  const server = createServer({ requestTimeout: 8000, headersTimeout: 3000 }, async (request, response) => {
    try {
      if (request.url?.split("?", 1)[0] !== callbackPath) {
        response.writeHead(404, { "cache-control": "no-store" }).end();
        return;
      }
      const method = request.method ?? "GET";
      const body = method === "POST" ? Readable.toWeb(request) : undefined;
      const init = {
        method, headers: request.headers, ...(body ? { body, duplex: "half" } : {}),
      };
      const result = await receive(new Request("http://127.0.0.1" + callbackPath, init));
      response.writeHead(result.status, Object.fromEntries(result.headers)).end();
    } catch {
      response.writeHead(503, { "cache-control": "no-store", "retry-after": "30" }).end();
    }
  });
  return server;
}

async function start() {
  const {
    SQUARE_RECEIPT_DATABASE_URL, SQUARE_RECEIPT_DATABASE_HOST, SQUARE_RECEIPT_DATABASE_NAME,
    SQUARE_SERVICE_BOOKING_WEBHOOK_URL, SQUARE_WEBHOOK_SIGNATURE_KEY, SQUARE_RECEIPT_MERCHANT_ID,
    SQUARE_RECEIPT_PORT,
  } = process.env;
  const port = Number(SQUARE_RECEIPT_PORT ?? "3087");
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid Square receipt service port");
  if (!SQUARE_RECEIPT_DATABASE_URL || !SQUARE_RECEIPT_DATABASE_HOST || !SQUARE_RECEIPT_DATABASE_NAME ||
      !SQUARE_SERVICE_BOOKING_WEBHOOK_URL || !SQUARE_WEBHOOK_SIGNATURE_KEY || !SQUARE_RECEIPT_MERCHANT_ID) {
    throw new Error("Missing Square receipt service binding");
  }
  const url = new URL(SQUARE_RECEIPT_DATABASE_URL);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.hostname !== SQUARE_RECEIPT_DATABASE_HOST ||
      decodeURIComponent(url.pathname.slice(1)) !== SQUARE_RECEIPT_DATABASE_NAME ||
      url.searchParams.get("sslmode") !== "verify-full" || !url.username || !url.password) {
    throw new Error("Square receipt database binding does not match the verified target");
  }
  const pool = new pg.Pool({
    host: url.hostname, port: Number(url.port || 5432), database: SQUARE_RECEIPT_DATABASE_NAME,
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true }, max: 4, connectionTimeoutMillis: 2500, statement_timeout: 4000,
    options: "-c role=lash_her_square_prod_intake -c lock_timeout=1000",
    application_name: "square_receipt_intake",
  });
  pool.on("error", () => console.error("Square receipt pool connection failed"));
  try {
    const { rows: [check] } = await pool.query(`
      SELECT current_user='lash_her_square_prod_intake' AS intake_role,
        EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=session_user
          AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
          AS session_login_restricted,
        NOT has_table_privilege(session_user,'public.checkout_orders','UPDATE') AS session_checkout_updates_denied,
        has_column_privilege(current_user,'payment_continuity.receipts','event_id','INSERT') AS receipt_insert,
        NOT has_table_privilege(current_user,'payment_continuity.receipts','UPDATE') AS receipt_updates_denied,
        NOT has_table_privilege(current_user,'payment_continuity.approvals','SELECT') AS approvals_denied,
        NOT has_table_privilege(current_user,'public.checkout_orders','UPDATE') AS checkout_updates_denied
    `);
    if (!check || Object.values(check).some((allowed) => allowed !== true)) {
      throw new Error("Square receipt database role is outside its scope");
    }
    const server = createReceiptService({
      pool, notificationUrl: SQUARE_SERVICE_BOOKING_WEBHOOK_URL,
      signingKey: SQUARE_WEBHOOK_SIGNATURE_KEY, merchantId: SQUARE_RECEIPT_MERCHANT_ID,
    });
    server.on("error", () => {
      console.error("Square receipt listener failed");
      process.exitCode = 1;
      void pool.end();
    });
    server.listen(port, "127.0.0.1");
    const stop = () => server.close(() => { void pool.end(); });
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (error) {
    await pool.end();
    throw error;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  start().catch(() => {
    console.error("Square receipt service refused startup");
    process.exitCode = 1;
  });
}
