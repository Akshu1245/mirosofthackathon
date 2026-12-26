/**
 * Single shared Postgres connection pool for the API and worker processes.
 *
 * Before this module the API opened up to three independent `pg.Pool`s
 * (apps/api/db.ts, apps/api/db/index.ts, @rakshex/database createDb), each
 * hard-coded to 20 connections. On a small managed Postgres (Render free /
 * starter plans allow only a few dozen connections) two processes could ask
 * for 80+ connections and exhaust the server.
 *
 * Limits are configurable per process:
 *   DB_POOL_MAX                  max open connections        (default 10, 1-100)
 *   DB_POOL_IDLE_TIMEOUT_MS      close idle clients after    (default 30000)
 *   DB_POOL_CONNECT_TIMEOUT_MS   wait for a free connection  (default 5000)
 *   DB_STATEMENT_TIMEOUT_MS      server-side query timeout   (default 30000, 0 = off)
 */
import { Pool, type PoolConfig } from "pg";
import { logger } from "./logger";

function intFromEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    logger.warn({ name, raw }, "[DB Pool] Ignoring non-numeric setting");
    return fallback;
  }
  return Math.min(max, Math.max(min, n));
}

export function resolvePoolConfig(connectionString: string): PoolConfig {
  const statementTimeout = intFromEnv("DB_STATEMENT_TIMEOUT_MS", 30_000, 0, 600_000);
  return {
    connectionString,
    max: intFromEnv("DB_POOL_MAX", 10, 1, 100),
    idleTimeoutMillis: intFromEnv("DB_POOL_IDLE_TIMEOUT_MS", 30_000, 1_000, 600_000),
    connectionTimeoutMillis: intFromEnv("DB_POOL_CONNECT_TIMEOUT_MS", 5_000, 500, 60_000),
    ...(statementTimeout > 0 ? { statement_timeout: statementTimeout } : {}),
    application_name: process.env.DB_APPLICATION_NAME || "rakshex-api",
  };
}

let pool: Pool | null = null;

/** Returns the process-wide pool, or null when DATABASE_URL is not set. */
export function getPool(): Pool | null {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) return null;
  const config = resolvePoolConfig(url);
  pool = new Pool(config);
  // An idle client losing its connection emits 'error' on the pool. Without a
  // listener Node treats it as an unhandled 'error' event and crashes.
  pool.on("error", (err) => {
    logger.error({ err }, "[DB Pool] Idle client error");
  });
  logger.info(
    {
      max: config.max,
      idleTimeoutMillis: config.idleTimeoutMillis,
      connectionTimeoutMillis: config.connectionTimeoutMillis,
      statementTimeoutMs: config.statement_timeout ?? 0,
    },
    "[DB Pool] Created",
  );
  return pool;
}

/** Drain and close the pool. Safe to call more than once. */
export async function closePool(): Promise<void> {
  const p = pool;
  pool = null;
  if (!p) return;
  try {
    await p.end();
    logger.info("[DB Pool] Closed");
  } catch (err) {
    logger.warn({ err }, "[DB Pool] Error while closing");
  }
}
