import "server-only";

import { readFrontendDatabaseUrl } from "@/lib/env/frontend-postgres-url";
import { requireLightsailFallbackBindings } from "@/lib/env/lightsail-fallback";
import { resolveApplicationEnvironment } from "@/lib/env/application-environment.mjs";
import {
  hasP506PostgresRelayBinding,
  readPostgresRelay,
} from "@/lib/private-db/postgres-relay";
import { selectsProductionPostgresRelay } from "@/lib/private-db/production-postgres-pool";
import { selectsP600Relay } from "@/lib/private-db/p600-postgres-relay.mjs";
import stagingRelease from "../../../ops/staging/first-release.json" with { type: "json" };

export class WriterAdmissionError extends Error {
  readonly code: "configuration" | "unavailable" | "outcome";
  constructor(code: "configuration" | "unavailable" | "outcome") {
    super(`Writer admission ${code}`);
    this.name = "WriterAdmissionError";
    this.code = code;
  }
}
export type WriterAdmissionTarget = {
  environment: "staging" | "production";
  host: string;
  port: number;
  database: string;
  user: string;
  serverMajor: 16 | 18;
  targetSha256: string;
};
export type WriterAdmissionConfiguration = {
  target: WriterAdmissionTarget;
  producerSha256: string;
  sourceSha: string;
  retryAdmissionLock?: true;
  connection: {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string;
    ssl: { rejectUnauthorized: true; ca?: string; servername?: string };
    enableChannelBinding: true;
    connectionTimeoutMillis: number;
    statement_timeout: number;
    lock_timeout: number;
    application_name: string;
    stream?: NonNullable<ReturnType<typeof readPostgresRelay>>["stream"];
  };
};
const digest = (value: unknown, length: number): value is string =>
  typeof value === "string" &&
  new RegExp(`^[a-f0-9]{${length}}$`, "u").test(value) &&
  !/^0+$/u.test(value);
const name = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z_][a-zA-Z0-9_-]{0,62}$/u.test(value);

export function resolveWriterAdmissionConfiguration(
  env: Record<string, string | undefined>,
): WriterAdmissionConfiguration | null {
  try {
    requireLightsailFallbackBindings(env);
  } catch {
    throw new WriterAdmissionError("configuration");
  }
  if (
    env.FRONTEND_WRITER_ADMISSION_MODE === undefined ||
    env.FRONTEND_WRITER_ADMISSION_MODE === "off"
  ) {
    if (
      selectsProductionPostgresRelay(env.DATABASE_URL, env) ||
      selectsProductionPostgresRelay(env.FRONTEND_WRITER_ADMISSION_DATABASE_URL, env) ||
      hasP506PostgresRelayBinding(env) ||
      selectsP600Relay(env.DATABASE_URL, env) ||
      selectsP600Relay(env.FRONTEND_WRITER_ADMISSION_DATABASE_URL, env)
    )
      throw new WriterAdmissionError("configuration");
    return null;
  }
  try {
    if (
      env.FRONTEND_WRITER_ADMISSION_MODE !== "enforce" ||
      env.VERCEL_ENV !== "production" ||
      env.VERCEL_TARGET_ENV !== "production"
    )
      throw new Error();
    const environment = resolveApplicationEnvironment(env);
    if (environment === "local") throw new Error();
    const value: unknown = JSON.parse(
      env.FRONTEND_WRITER_ADMISSION_TARGET_JSON ?? "",
    );
    if (!value || typeof value !== "object") throw new Error();
    const target = value as WriterAdmissionTarget;
    if (
      target.environment !== environment ||
      typeof target.host !== "string" ||
      !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(target.host) ||
      /pooler|pgbouncer/u.test(target.host) ||
      !Number.isInteger(target.port) ||
      target.port < 1 ||
      target.port > 65535 ||
      !name(target.database) ||
      !name(target.user) ||
      ![16, 18].includes(target.serverMajor) ||
      !digest(target.targetSha256, 64) ||
      !digest(env.FRONTEND_WRITER_PRODUCER_SHA256, 64) ||
      !digest(env.VERCEL_GIT_COMMIT_SHA, 40)
    )
      throw new Error();
    const url = new URL(env.FRONTEND_WRITER_ADMISSION_DATABASE_URL ?? "");
    const relay = readPostgresRelay(url.href, env);
    const isP506 = relay?.qualification === "P5-06";
    const requiresRelay = isP506 || relay?.qualification === "P6-00" || relay?.qualification === "production";
    requireTargetUrl(url, target, requiresRelay);
    // Business writes use DATABASE_URL through getPrivateDb(), not this ledger
    // connection. Both must belong to the exact admitted database and login.
    const stagingDb = stagingRelease.frontendDatabase;
    const usesReviewedStagingTarget =
      environment === "staging" &&
      target.host === stagingDb.directHost &&
      target.port === 5432 &&
      target.database === stagingDb.database &&
      target.user === stagingDb.runtimeRole &&
      target.serverMajor === 18;
    const businessUrl = new URL(readFrontendDatabaseUrl(env) ?? "");
    if (
      usesReviewedStagingTarget &&
      businessUrl.hostname === stagingDb.pooledHost
    ) {
      requireTargetUrl(
        businessUrl,
        { ...target, host: stagingDb.pooledHost },
        true,
      );
    } else {
      requireTargetUrl(businessUrl, target, requiresRelay);
    }
    if (requiresRelay) readPostgresRelay(businessUrl.href, env);
    return {
      target: {
        environment,
        host: target.host,
        port: target.port,
        database: target.database,
        user: target.user,
        serverMajor: target.serverMajor,
        targetSha256: target.targetSha256,
      },
      producerSha256: env.FRONTEND_WRITER_PRODUCER_SHA256,
      sourceSha: env.VERCEL_GIT_COMMIT_SHA,
      // The ledger retries only a rejected begin_operation (55P03), before
      // effects. Keep the same operation ID, epoch and producer on each try.
      ...((isP506 || relay?.qualification === "production") && {
        retryAdmissionLock: true as const,
      }),
      connection: {
        host: target.host,
        port: target.port,
        database: target.database,
        user: target.user,
        password: decodeURIComponent(url.password),
        ssl:
          relay?.qualification === "P6-00" || relay?.qualification === "production"
            ? relay.connection.ssl
            : { rejectUnauthorized: true },
        enableChannelBinding: true,
        connectionTimeoutMillis: 5_000,
        statement_timeout: 10_000,
        lock_timeout: 1_000,
        application_name: "lash-her-frontend-writer-admission",
        ...(relay && { stream: relay.stream }),
      },
    };
  } catch {
    throw new WriterAdmissionError("configuration");
  }
}

function requireTargetUrl(
  url: URL,
  target: WriterAdmissionTarget,
  allowChannelBinding = false,
): void {
  const keys = [...url.searchParams.keys()];
  const validTls =
    url.searchParams.getAll("sslmode").length === 1 &&
    url.searchParams.get("sslmode") === "verify-full";
  const channelBinding = url.searchParams.getAll("channel_binding");
  const validOptions =
    keys.length === 1 ||
    (allowChannelBinding &&
      keys.length === 2 &&
      channelBinding.length === 1 &&
      ["require", "prefer"].includes(channelBinding[0]));
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    url.hostname !== target.host ||
    Number(url.port || 5432) !== target.port ||
    decodeURIComponent(url.pathname) !== `/${target.database}` ||
    decodeURIComponent(url.username) !== target.user ||
    !url.password ||
    url.hash ||
    !validTls ||
    !validOptions
  )
    throw new Error();
}
