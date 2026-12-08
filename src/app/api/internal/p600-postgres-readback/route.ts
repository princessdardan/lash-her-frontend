import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { getPrivateDb } from "@/lib/private-db/client";
import { resolveApplicationEnvironment } from "@/lib/env/application-environment.mjs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function respond(status: number, value: object) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export async function GET(request: Request) {
  try {
    const env = process.env;
    const secret = env.LASH_RELEASE_PROBE_SECRET;
    const expiresAt = Number(env.LASH_RELEASE_PROBE_EXPIRES_AT);
    const now = Date.now();
    if (!env.PRODUCTION_POSTGRES_RELAY_PROOF || !secret || !/^[a-f0-9]{64}$/u.test(secret)
        || !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + 3_600_000
        || resolveApplicationEnvironment(env) !== "production"
        || !/^[a-f0-9]{40}$/u.test(env.VERCEL_GIT_COMMIT_SHA ?? "")) {
      return respond(404, { error: "Not found" });
    }
    const provided = Buffer.from(request.headers.get("authorization") ?? "");
    const expected = Buffer.from(`Bearer ${secret}`);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return respond(401, { error: "Unauthorized" });
    }
    const challenge = request.headers.get("x-lash-release-challenge");
    if (!challenge || !/^[a-f0-9]{64}$/u.test(challenge)) return respond(400, { error: "Invalid challenge" });

    await getPrivateDb().transaction(async (tx) => {
      const { rows: [result] } = await tx.execute(sql`
        SELECT current_database() = 'lash_her_frontend_production'
          AND current_user = 'lash_her_frontend_production_runtime'
          AND current_setting('server_version_num')::int / 10000 = 18
          AND current_setting('transaction_read_only') = 'on'
          AND inet_client_addr() = '172.29.60.10'::inet
          AND (SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()) AS verified
      `);
      if (result?.verified !== true) throw new Error();
      await tx.execute(sql`SELECT id FROM public.checkout_orders LIMIT 1`);
    }, { accessMode: "read only" });
    return respond(200, { status: "P600_ROLLBACK_POSTGRES_TLS_VERIFIED", challenge,
      projectId: env.VERCEL_PROJECT_ID, sourceCommit: env.VERCEL_GIT_COMMIT_SHA });
  } catch {
    return respond(503, { error: "Release probe failed" });
  }
}

export function HEAD() {
  return new Response(null, { status: 405, headers: { allow: "GET", "cache-control": "no-store" } });
}
