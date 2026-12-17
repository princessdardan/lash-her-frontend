import { createPhase2DayTwoWorkloadHandler, createReleaseProbeHandler, PHASE2_DAY_TWO_CANONICAL_WORKLOAD_MODE, PHASE2_DAY_TWO_WORKLOAD_MODE,
  readPhase2DayTwoWorkloadConfiguration, readReleaseProbeConfiguration } from "./handler";
import { runGatewaySmoke } from "@/lib/api-integration/gateway-smoke";
import { runPhase2GatewaySmoke } from "@/lib/api-integration/phase2-gateway-smoke";
import { createGatewayTransport } from "@/lib/api-integration/gateway-transport";
import { runP407PostgresRelayProbe } from "@/lib/private-db/p407-postgres-relay-probe";
import { runFrontendBootstrapProbe } from "@/lib/writer-admission/bootstrap-probe";
import { runFrontendSquareBindingProbe } from "@/lib/writer-admission/square-binding-probe";
import { runFrontendResendBindingProbe } from "@/lib/writer-admission/resend-binding-probe";
import { runFrontendGoogleBindingProbe } from "@/lib/writer-admission/google-binding-probe";

import { getPrivateDb } from "@/lib/private-db/client";
import { readFrontendDatabaseUrl } from "@/lib/env/frontend-postgres-url";
import { readProductionPostgresPool } from "@/lib/private-db/production-postgres-pool";
import { authenticateP600Diagnostics, runP600Diagnostics, type P600ProbeStage } from "@/lib/private-db/p600-probe-diagnostics";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const phase2 = (origin: string) => runPhase2GatewaySmoke(createGatewayTransport({ origin }));
const dayTwoWorkload = createPhase2DayTwoWorkloadHandler({ configuration: mode => readPhase2DayTwoWorkloadConfiguration(process.env, mode), phase2 });
const routeHasProductionProbe = Boolean(process.env.PRODUCTION_POSTGRES_RELAY_PROOF);

async function verifyProductionDatabase(advance?: (next: P600ProbeStage) => void) {
  const isolatedQualification = process.env.P600_POSTGRES_ISOLATED_QUALIFICATION === "true";
  const postgresCallerAddress = isolatedQualification ? "10.233.238.10" : "172.29.60.10";
  advance?.("CONNECT_OR_BEGIN");
  await getPrivateDb().transaction(async (tx) => {
    advance?.("READONLY_TARGET");
    const { rows: [connection] } = await tx.execute(sql`
      SELECT current_database() = 'lash_her_frontend_production'
        AND current_user = 'lash_her_frontend_production_runtime'
        AND current_setting('server_version_num')::int / 10000 = 18
        AND current_setting('transaction_read_only') = 'on'
        AND inet_client_addr() = ${postgresCallerAddress}::inet
        AND (NOT ${isolatedQualification} OR COALESCE(current_setting('p600.isolated_qualification', true) = 'true', false))
        AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS verified
    `);
    if (connection?.verified !== true) throw new Error("Production PostgreSQL binding refused");
    advance?.("LEDGER_READ");
    if (isolatedQualification) {
      // Only the disposable database exposes this read-only view. Never
      // open a writer or return producer material in the probe response.
      const binding = readReleaseProbeConfiguration(process.env)?.writerAdmissionBinding;
      if (!binding) throw new Error("Missing isolated writer binding");
      const { rows: [identity] } = await tx.execute(sql`
        SELECT EXISTS (
          SELECT FROM public.isolated_admission_inventory
          WHERE producer_sha256 = ${binding.producerSha256} AND source_sha = ${binding.sourceCommit}
            AND target_sha256 = ${binding.targetSha256} AND database_role = current_user::regrole::oid
            AND NOT enabled AND NOT new_work AND NOT recovery
        ) AND (SELECT version = 'TLSv1.3' FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS matched
      `);
      if (identity?.matched !== true) throw new Error("Isolated writer binding refused");
    }
    await tx.execute(sql`SELECT id FROM public.checkout_orders LIMIT 1`);
  }, { accessMode: "read only" });
}

const releaseProbe = createReleaseProbeHandler({
  configuration: () => readReleaseProbeConfiguration(process.env),
  run: (origin) => runGatewaySmoke(createGatewayTransport({ origin })),
  phase2,
  admission: runFrontendBootstrapProbe,
  p407PostgresRelay: runP407PostgresRelayProbe,
  resend: runFrontendResendBindingProbe,
  square: runFrontendSquareBindingProbe,
  google: runFrontendGoogleBindingProbe,
  ...(routeHasProductionProbe ? { verifyProductionDatabase } : {}),
});

export function GET(request: Request) {
  const mode = request.headers.get("x-lash-release-mode");
  if (mode === "p600-production-postgres") {
    const challenge = authenticateP600Diagnostics(request, process.env);
    if (challenge) return runP600Diagnostics(challenge, async advance => {
      advance("CONNECTOR_DATABASE_URL");
      if (!readProductionPostgresPool(readFrontendDatabaseUrl() ?? "", process.env, advance)) throw new Error();
      const config = readReleaseProbeConfiguration(process.env, Date.now(), advance);
      if (!config) throw new Error();
      advance("ROUTE_BINDING");
      if (config.environment !== "production" || !routeHasProductionProbe) throw new Error();
      await verifyProductionDatabase(advance);
    });
  }
  return mode === PHASE2_DAY_TWO_WORKLOAD_MODE || mode === PHASE2_DAY_TWO_CANONICAL_WORKLOAD_MODE ? dayTwoWorkload(request) : releaseProbe(request);
}

// Framework-generated HEAD would otherwise execute the upstream GET probe.
export function HEAD() {
  return new Response(null, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
}
