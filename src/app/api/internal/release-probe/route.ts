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
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const phase2 = (origin: string) => runPhase2GatewaySmoke(createGatewayTransport({ origin }));
const dayTwoWorkload = createPhase2DayTwoWorkloadHandler({ configuration: mode => readPhase2DayTwoWorkloadConfiguration(process.env, mode), phase2 });
const releaseProbe = createReleaseProbeHandler({
  configuration: () => readReleaseProbeConfiguration(process.env),
  run: (origin) => runGatewaySmoke(createGatewayTransport({ origin })),
  phase2,
  admission: runFrontendBootstrapProbe,
  p407PostgresRelay: runP407PostgresRelayProbe,
  resend: runFrontendResendBindingProbe,
  square: runFrontendSquareBindingProbe,
  google: runFrontendGoogleBindingProbe,
  ...(process.env.PRODUCTION_POSTGRES_RELAY_PROOF ? {
    async verifyProductionDatabase() {
      await getPrivateDb().transaction(async (tx) => {
        const { rows: [connection] } = await tx.execute(sql`
          SELECT current_database() = 'lash_her_frontend_production'
            AND current_user = 'lash_her_frontend_production_runtime'
            AND current_setting('server_version_num')::int / 10000 = 18
            AND current_setting('transaction_read_only') = 'on'
            AND inet_client_addr() = '172.29.60.10'::inet
            AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS verified
        `);
        if (connection?.verified !== true) throw new Error("Production PostgreSQL binding refused");
        await tx.execute(sql`SELECT id FROM public.checkout_orders LIMIT 1`);
      }, { accessMode: "read only" });
    },
  } : {}),
});

export function GET(request: Request) {
  const mode = request.headers.get("x-lash-release-mode");
  return mode === PHASE2_DAY_TWO_WORKLOAD_MODE || mode === PHASE2_DAY_TWO_CANONICAL_WORKLOAD_MODE ? dayTwoWorkload(request) : releaseProbe(request);
}

// Framework-generated HEAD would otherwise execute the upstream GET probe.
export function HEAD() {
  return new Response(null, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
}
