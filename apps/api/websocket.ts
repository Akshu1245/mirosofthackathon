/**
 * WebSocket Manager for real-time updates
 * Broadcasts cost updates, kill switch events, and scan results to connected clients
 */

import { Server as HttpServer } from "http";
import { Server as SocketIOServer, Socket } from "socket.io";
import { verifyAccessToken } from "./_core/tokens";
import * as db from "./db";
import { logger } from "./_core/logger";
import { ENV } from "./_core/env";

type EventType = "cost_update" | "kill_switch" | "scan_complete" | "security_event";

interface BroadcastMessage {
  type: EventType;
  data: any;
  userId?: number; // If provided, only send to this user
}

/** How often every open socket's server-side session is re-checked. */
const SESSION_RECHECK_MS = Number(process.env.WS_SESSION_RECHECK_MS || 60_000);
/** setTimeout cannot hold more than ~24.8 days. */
const MAX_TIMER_MS = 2_147_483_647;

export interface SocketAuthDeps {
  verifyAccessToken: typeof verifyAccessToken;
  getActiveUserSessionById: (sessionId: string) => Promise<{ userId: number } | null>;
  getUserById: (
    userId: number,
  ) => Promise<{ id: number; role?: string | null; lockedUntil?: Date | string | null } | null>;
  now?: () => number;
}

export interface SocketAuth {
  userId: number;
  sessionId: string;
  /** Epoch milliseconds when the access token stops being valid. */
  expiresAt: number;
}

const defaultDeps: SocketAuthDeps = {
  verifyAccessToken,
  getActiveUserSessionById: (id) => db.getActiveUserSessionById(id),
  getUserById: (id) => db.getUserById(id),
};

/**
 * Pull the access token from the handshake. Order: Socket.IO `auth.token`,
 * `?token=` query param, then the `access_token` cookie.
 *
 * The old unsigned `rakshex_session` cookie is deliberately NOT accepted any
 * more: it was base64 JSON with no signature, so anyone could forge
 * `{"userId":1,"expiresAt":<future>}` and connect as another user.
 */
export function extractHandshakeToken(handshake: {
  auth?: Record<string, unknown>;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
}): string | undefined {
  const authToken = handshake.auth?.token;
  if (typeof authToken === "string" && authToken.length > 0) return authToken;

  const queryToken = handshake.query?.token;
  if (typeof queryToken === "string" && queryToken.length > 0) return queryToken;

  const cookieHeader = handshake.headers?.cookie;
  if (typeof cookieHeader === "string") {
    const match = cookieHeader.match(/(?:^|;\s*)access_token=([^;]+)/);
    if (match) {
      try {
        return decodeURIComponent(match[1]);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * Verify a WebSocket access token the same way HTTP requests are verified:
 * signature + expiry (JWT), the server-side session must still be active
 * (so logout / revoke cuts the socket), and the account must not be locked.
 * Returns null on any failure.
 */
export async function authenticateSocketToken(
  token: string,
  deps: SocketAuthDeps = defaultDeps,
): Promise<SocketAuth | null> {
  const now = deps.now?.() ?? Date.now();
  let payload: Awaited<ReturnType<typeof verifyAccessToken>>;
  try {
    payload = await deps.verifyAccessToken(token);
  } catch {
    return null;
  }
  if (typeof payload.exp !== "number") return null; // never accept a token without expiry
  const expiresAt = payload.exp * 1000;
  if (expiresAt <= now) return null;

  const session = await deps.getActiveUserSessionById(payload.sessionId);
  if (!session || session.userId !== payload.userId) return null;

  const user = await deps.getUserById(payload.userId);
  if (!user) return null;
  if (user.lockedUntil && new Date(user.lockedUntil).getTime() > now) return null;

  return { userId: payload.userId, sessionId: payload.sessionId, expiresAt };
}

class WebSocketManager {
  private io: SocketIOServer | null = null;
  private connectedUsers = new Map<number, Set<string>>();
  private expiryTimers = new Map<string, NodeJS.Timeout>();
  private recheckTimer: NodeJS.Timeout | null = null;
  private deps: SocketAuthDeps = defaultDeps;

  initialize(server: HttpServer, deps: SocketAuthDeps = defaultDeps) {
    this.deps = deps;
    this.io = new SocketIOServer(server, {
      cors: {
        origin: ENV.frontendUrl,
        credentials: true,
      },
      path: "/ws",
    });

    // Validate on the handshake — reject unauthenticated connections before
    // they can emit or receive any events.
    this.io.use(async (socket, next) => {
      try {
        const token = extractHandshakeToken(socket.handshake);
        if (!token) return next(new Error("Authentication required"));
        const auth = await authenticateSocketToken(token, this.deps);
        if (!auth) return next(new Error("Invalid or expired token"));
        socket.data.userId = auth.userId;
        socket.data.sessionId = auth.sessionId;
        socket.data.expiresAt = auth.expiresAt;
        next();
      } catch {
        next(new Error("Invalid or expired token"));
      }
    });

    this.io.on("connection", (socket: Socket) => {
      const userId = socket.data.userId as number;
      this.trackSocket(userId, socket);
      this.scheduleExpiry(socket);
      logger.info(`[WebSocket] User ${userId} connected: ${socket.id}`);

      // Kept for older clients: the identity is already bound at handshake,
      // so this only acknowledges it (a client-supplied userId is ignored).
      socket.on("authenticate", (_payload, ack?: (resp: unknown) => void) => {
        ack?.({ success: true, userId, expiresAt: socket.data.expiresAt });
      });

      // Clients refresh their access token over HTTP every ~15 minutes and can
      // hand the new one to the open socket instead of reconnecting.
      socket.on("reauthenticate", async (payload, ack?: (resp: unknown) => void) => {
        const token =
          payload && typeof payload === "object" && typeof payload.token === "string"
            ? payload.token
            : undefined;
        const auth = token ? await authenticateSocketToken(token, this.deps) : null;
        if (!auth || auth.userId !== userId) {
          ack?.({ success: false, error: "Invalid or expired token" });
          return;
        }
        socket.data.sessionId = auth.sessionId;
        socket.data.expiresAt = auth.expiresAt;
        this.scheduleExpiry(socket);
        ack?.({ success: true, userId, expiresAt: auth.expiresAt });
      });

      socket.on("disconnect", () => {
        this.clearExpiry(socket.id);
        const ids = this.connectedUsers.get(userId);
        if (ids) {
          ids.delete(socket.id);
          if (ids.size === 0) this.connectedUsers.delete(userId);
        }
        logger.info(`[WebSocket] User ${userId} disconnected: ${socket.id}`);
      });
    });

    // Periodically re-check every socket's server-side session so a logout,
    // revoke or account lock disconnects sockets well before token expiry.
    this.recheckTimer = setInterval(() => {
      void this.recheckSessions();
    }, SESSION_RECHECK_MS);
    this.recheckTimer.unref?.();

    logger.info("[WebSocket] Server initialized");
  }

  private trackSocket(userId: number, socket: Socket) {
    if (!this.connectedUsers.has(userId)) this.connectedUsers.set(userId, new Set());
    this.connectedUsers.get(userId)!.add(socket.id);
    socket.join(`user:${userId}`);
  }

  private clearExpiry(socketId: string) {
    const t = this.expiryTimers.get(socketId);
    if (t) clearTimeout(t);
    this.expiryTimers.delete(socketId);
  }

  /** Disconnect the socket exactly when its access token expires. */
  private scheduleExpiry(socket: Socket) {
    this.clearExpiry(socket.id);
    const expiresAt = Number(socket.data.expiresAt);
    const delay = Math.min(Math.max(0, expiresAt - Date.now()), MAX_TIMER_MS);
    const timer = setTimeout(() => {
      this.expiryTimers.delete(socket.id);
      logger.info({ socketId: socket.id }, "[WebSocket] Access token expired; disconnecting");
      socket.emit("auth_expired");
      socket.disconnect(true);
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(socket.id, timer);
  }

  private async recheckSessions() {
    if (!this.io) return;
    const sockets = Array.from(this.io.sockets.sockets.values());
    for (const socket of sockets) {
      try {
        const { userId, sessionId, expiresAt } = socket.data as Partial<SocketAuth>;
        if (!userId || !sessionId || !expiresAt || expiresAt <= Date.now()) {
          socket.disconnect(true);
          continue;
        }
        const session = await this.deps.getActiveUserSessionById(sessionId);
        const user =
          session && session.userId === userId ? await this.deps.getUserById(userId) : null;
        const locked = user?.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now();
        if (!user || locked) {
          logger.info({ socketId: socket.id }, "[WebSocket] Session revoked; disconnecting");
          socket.emit("auth_expired");
          socket.disconnect(true);
        }
      } catch (err) {
        // A DB blip should not mass-disconnect everyone; expiry timers still apply.
        logger.warn({ err, socketId: socket.id }, "[WebSocket] Session re-check failed");
      }
    }
  }

  /** Stop timers and close every socket. Used by graceful shutdown. */
  async close(): Promise<void> {
    if (this.recheckTimer) clearInterval(this.recheckTimer);
    this.recheckTimer = null;
    for (const t of this.expiryTimers.values()) clearTimeout(t);
    this.expiryTimers.clear();
    const io = this.io;
    this.io = null;
    this.connectedUsers.clear();
    if (!io) return;
    io.disconnectSockets(true);
    // io.close() would also close the attached HTTP server, which the caller
    // owns, so only close the Engine.IO layer (drops polling/upgrade clients).
    io.engine.close();
    logger.info("[WebSocket] Closed");
  }

  broadcast(message: BroadcastMessage) {
    if (!this.io) return;

    if (message.userId) {
      // Send to specific user
      this.io.to(`user:${message.userId}`).emit("message", message);
    } else {
      // Broadcast to all
      this.io.emit("message", message);
    }
  }

  // Convenience methods for common events
  broadcastCostUpdate(userId: number, cost: number, model: string, anomaly: boolean) {
    this.broadcast({
      type: "cost_update",
      data: {
        userId,
        cost,
        model,
        anomaly,
        timestamp: new Date().toISOString(),
      },
      userId,
    });
  }

  broadcastKillSwitch(userId: number, reason: string, isActive: boolean) {
    this.broadcast({
      type: "kill_switch",
      data: { userId, reason, isActive, timestamp: new Date().toISOString() },
      userId,
    });
  }

  broadcastScanStarted(userId: number, data: { scanId: string; collectionId: string }) {
    this.broadcast({
      type: "scan_complete", // Using scan_complete type with status 'started'
      data: {
        ...data,
        userId,
        status: "started",
        timestamp: new Date().toISOString(),
      },
      userId,
    });
  }

  broadcastScanComplete(
    userId: number,
    data: {
      scanId: string;
      collectionId: string;
      findingsCount: number;
      criticalCount: number;
      highCount: number;
    },
  ) {
    this.broadcast({
      type: "scan_complete",
      data: {
        ...data,
        userId,
        status: "completed",
        timestamp: new Date().toISOString(),
      },
      userId,
    });
  }

  broadcastSecurityEvent(userId: number, eventType: string, severity: string, details: string) {
    this.broadcast({
      type: "security_event",
      data: {
        userId,
        eventType,
        severity,
        details,
        timestamp: new Date().toISOString(),
      },
      userId,
    });
  }
}

export const wsManager = new WebSocketManager();
