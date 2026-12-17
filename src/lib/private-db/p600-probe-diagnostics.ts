import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual } from "node:crypto";

export type P600ProbeStage =
  | "WORKLOAD_ENVIRONMENT"
  | "GATEWAY_ORIGIN"
  | "WRITER_BINDING"
  | "FEATURE_CONTROLS"
  | "ROUTE_BINDING"
  | "CONNECTOR_ENV"
  | "CONNECTOR_DATABASE_URL"
  | "CONNECTOR_PROOF"
  | "CONNECTOR_CA"
  | "CONNECT_OR_BEGIN"
  | "WORKLOAD_IDENTITY"
  | "RELAY_UPGRADE"
  | "PG_NEGOTIATION_OR_BEGIN"
  | "READONLY_TARGET"
  | "LEDGER_READ";

type RelayStage = "WORKLOAD_IDENTITY" | "RELAY_UPGRADE" | "PG_NEGOTIATION_OR_BEGIN";
const relayObservation = new AsyncLocalStorage<(stage: P600ProbeStage) => void>();

export function observeP600RelayStage(stage: RelayStage) {
  relayObservation.getStore()?.(stage);
}

type DiagnosticEnvironment = Record<string, string | undefined>;

export function authenticateP600Diagnostics(
  request: Request,
  env: DiagnosticEnvironment,
  now = Date.now(),
): string | null {
  if (request.method !== "GET" ||
    request.headers.get("x-lash-release-diagnostics") !== "p600-v1" ||
    env.LASH_RELEASE_PROBE_DIAGNOSTICS !== "p600-v1") return null;

  const secret = env.LASH_RELEASE_PROBE_SECRET;
  const expires = Number(env.LASH_RELEASE_PROBE_EXPIRES_AT);
  if (!secret || !/^[a-f0-9]{64}$/u.test(secret) || !Number.isSafeInteger(expires) ||
    expires <= now || expires > now + 3_600_000) return null;

  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${secret}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  const challenge = request.headers.get("x-lash-release-challenge") ?? "";
  return /^[a-f0-9]{64}$/u.test(challenge) ? challenge : null;
}

export async function runP600Diagnostics(
  challenge: string,
  verify: (advance: (next: P600ProbeStage) => void) => Promise<void>,
) {
  let stage: P600ProbeStage | "COMPLETE" = "WORKLOAD_ENVIRONMENT";
  let ok = false;
  try {
    const advance = (next: P600ProbeStage) => { stage = next; };
    await relayObservation.run(advance, () => verify(advance));
    stage = "COMPLETE";
    ok = true;
  } catch {
    // The last entered stage is the entire failure report. Error messages,
    // environment values, and transport replies never enter the response.
  }
  return Response.json({
    version: 1,
    status: "P600_PROBE_DIAGNOSTIC",
    stage,
    ok,
    challengeSha256: createHash("sha256").update(challenge).digest("hex"),
  }, { status: ok ? 200 : 503, headers: { "cache-control": "private, no-store" } });
}
