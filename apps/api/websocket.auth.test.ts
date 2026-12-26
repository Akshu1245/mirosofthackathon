import { describe, expect, it, vi } from "vitest";
import { authenticateSocketToken, extractHandshakeToken, type SocketAuthDeps } from "./websocket";

const NOW = 1_800_000_000_000;

function deps(overrides: Partial<SocketAuthDeps> = {}): SocketAuthDeps {
  return {
    now: () => NOW,
    verifyAccessToken: vi.fn(async (token: string) => {
      if (token !== "good") throw new Error("bad signature");
      return { userId: 7, sessionId: "s1", type: "access" as const, exp: NOW / 1000 + 900 };
    }),
    getActiveUserSessionById: vi.fn(async (id: string) => (id === "s1" ? { userId: 7 } : null)),
    getUserById: vi.fn(async (id: number) => ({ id, role: "user", lockedUntil: null })),
    ...overrides,
  };
}

describe("extractHandshakeToken", () => {
  it("prefers auth.token, then query, then access_token cookie", () => {
    expect(extractHandshakeToken({ auth: { token: "a" }, query: { token: "q" } })).toBe("a");
    expect(extractHandshakeToken({ query: { token: "q" } })).toBe("q");
    expect(extractHandshakeToken({ headers: { cookie: "x=1; access_token=c%2Bd" } })).toBe("c+d");
  });

  it("does not match a cookie whose name only ends in access_token", () => {
    expect(extractHandshakeToken({ headers: { cookie: "evil_access_token=zzz" } })).toBeUndefined();
  });

  it("ignores the unsigned legacy rakshex_session cookie", () => {
    const forged = Buffer.from(JSON.stringify({ userId: 1, expiresAt: NOW * 2 })).toString(
      "base64",
    );
    expect(extractHandshakeToken({ headers: { cookie: `rakshex_session=${forged}` } })).toBe(
      undefined,
    );
  });
});

describe("authenticateSocketToken", () => {
  it("accepts a valid token with an active session and returns its expiry", async () => {
    await expect(authenticateSocketToken("good", deps())).resolves.toEqual({
      userId: 7,
      sessionId: "s1",
      expiresAt: NOW + 900_000,
    });
  });

  it("rejects a token that fails verification", async () => {
    await expect(authenticateSocketToken("forged", deps())).resolves.toBeNull();
  });

  it("rejects a token with no exp claim", async () => {
    const d = deps({
      verifyAccessToken: vi.fn(async () => ({
        userId: 7,
        sessionId: "s1",
        type: "access" as const,
      })),
    });
    await expect(authenticateSocketToken("good", d)).resolves.toBeNull();
  });

  it("rejects an expired token even if the verifier let it through", async () => {
    const d = deps({
      verifyAccessToken: vi.fn(async () => ({
        userId: 7,
        sessionId: "s1",
        type: "access" as const,
        exp: NOW / 1000 - 1,
      })),
    });
    await expect(authenticateSocketToken("good", d)).resolves.toBeNull();
  });

  it("rejects a revoked session", async () => {
    const d = deps({ getActiveUserSessionById: vi.fn(async () => null) });
    await expect(authenticateSocketToken("good", d)).resolves.toBeNull();
  });

  it("rejects a session that belongs to another user", async () => {
    const d = deps({ getActiveUserSessionById: vi.fn(async () => ({ userId: 8 })) });
    await expect(authenticateSocketToken("good", d)).resolves.toBeNull();
  });

  it("rejects a locked account", async () => {
    const d = deps({
      getUserById: vi.fn(async (id: number) => ({ id, lockedUntil: new Date(NOW + 60_000) })),
    });
    await expect(authenticateSocketToken("good", d)).resolves.toBeNull();
  });
});
