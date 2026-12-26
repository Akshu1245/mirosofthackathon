import { afterEach, describe, expect, it } from "vitest";
import { resolvePoolConfig } from "./dbPool";

const KEYS = [
  "DB_POOL_MAX",
  "DB_POOL_IDLE_TIMEOUT_MS",
  "DB_POOL_CONNECT_TIMEOUT_MS",
  "DB_STATEMENT_TIMEOUT_MS",
];

afterEach(() => {
  for (const k of KEYS) delete process.env[k];
});

describe("resolvePoolConfig", () => {
  it("uses bounded defaults", () => {
    const c = resolvePoolConfig("postgres://x");
    expect(c.max).toBe(10);
    expect(c.idleTimeoutMillis).toBe(30_000);
    expect(c.connectionTimeoutMillis).toBe(5_000);
    expect(c.statement_timeout).toBe(30_000);
  });

  it("honours and clamps DB_POOL_MAX", () => {
    process.env.DB_POOL_MAX = "4";
    expect(resolvePoolConfig("postgres://x").max).toBe(4);
    process.env.DB_POOL_MAX = "5000";
    expect(resolvePoolConfig("postgres://x").max).toBe(100);
    process.env.DB_POOL_MAX = "0";
    expect(resolvePoolConfig("postgres://x").max).toBe(1);
    process.env.DB_POOL_MAX = "lots";
    expect(resolvePoolConfig("postgres://x").max).toBe(10);
  });

  it("lets DB_STATEMENT_TIMEOUT_MS=0 switch the server timeout off", () => {
    process.env.DB_STATEMENT_TIMEOUT_MS = "0";
    expect(resolvePoolConfig("postgres://x").statement_timeout).toBeUndefined();
  });
});
